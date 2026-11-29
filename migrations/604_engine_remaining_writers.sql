-- ============================================================================
-- 604_engine_remaining_writers.sql  (2026-11-29, control accounts)
-- ----------------------------------------------------------------------------
-- Moves the remaining writers onto the accounting engine without weakening any control-account protection.
--
-- 1. gl_post_entry: a draft owner-ledger row committed by an entry, whose draft batch also holds rows of OTHER
--    entries (a staged multi-period builder accrual), moves into the entry's own committed batch instead of
--    the whole draft batch being committed (which would count the other rows without their GL). Otherwise
--    unchanged from 603 (the 1 / 1 draft header placeholder stays).
-- 2. gl_control_guard: committing or reverting an EMPTY owner-ledger batch is not refused; it carries no
--    amount. Every other check is unchanged.
-- 3. builder_accrual_finish (501): commits its staged batch only once every row has been posted with its
--    entry (the batch is then empty: its rows moved with their entries).
-- 4. gl_ap_reconcile_invoice: an AP invoice's paid amount and status, recomputed from its live payment
--    applications and its posting entry (never a value the caller chooses); voiding it requires nothing paid
--    and its accrual voided. Used by check voids, invoice voids and early prepayments.
-- 5. gl_control_register executable by service_role: a newly converted association is registered after its
--    conversion ties (onboarding), so its control accounts are enforced from then on.
-- No rows change.
-- ============================================================================
BEGIN;

CREATE OR REPLACE FUNCTION gl_post_entry(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE
  cid uuid := (p->>'community_id')::uuid; pdate date := (p->>'posting_date')::date; who text := coalesce(nullif(p->>'created_by', ''), 'engine');
  je_id uuid; lno integer := 0; ln jsonb; it jsonb; cl jsonb; x jsonb; lid uuid; pos text; acct uuid;
  dr bigint := 0; cr bigint := 0; amt bigint; t ownership_tenures%ROWTYPE; due bigint; notdue bigint; former boolean;
  rec_pos text; pre_pos text; rec_acct uuid; pre_acct uuid; part_rec bigint; part_pre bigint; d date;
  batch_id uuid; mc uuid; hidx integer := 0; hid uuid; prop properties%ROWTYPE; contact uuid; v_type text; v_raw jsonb;
  out_lines jsonb := '[]'::jsonb; owner_rows jsonb := '[]'::jsonb; remaining bigint; ap_inv uuid; committed_batches uuid[] := '{}'; stray uuid;
  draft_ids uuid[] := ARRAY(SELECT (oi.e->>'homeowner_transaction_id')::uuid FROM jsonb_array_elements(coalesce(p->'owner_items', '[]'::jsonb)) AS oi(e) WHERE nullif(oi.e->>'homeowner_transaction_id', '') IS NOT NULL);
BEGIN
  IF cid IS NULL OR pdate IS NULL OR (p->>'period_id') IS NULL OR coalesce(btrim(p->>'reference'), '') = '' OR coalesce(btrim(p->>'description'), '') = '' THEN
    RAISE EXCEPTION 'community, period, posting date, reference and description are required' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM set_config('trusted.gl_subledger_writer', 'on', true);

  -- Apply the AP inserts first (an invoice must exist before a line can name it).
  FOR x IN SELECT * FROM jsonb_array_elements(coalesce(p->'ap'->'inserts', '[]'::jsonb)) LOOP
    PERFORM gl_jsonb_insert(x->>'table', x->'row');
  END LOOP;

  INSERT INTO journal_entries (community_id, period_id, posting_date, reference, description, source_module, source_reference,
                               total_debits_cents, total_credits_cents, reverses_je_id, status, posted_by_user_id, notes)
  VALUES (cid, (p->>'period_id')::uuid, pdate, btrim(p->>'reference'), p->>'description', coalesce(p->>'source_module', 'manual'), nullif(p->>'source_reference', ''),
          1, 1, nullif(p->>'reverses_je_id', '')::uuid, 'draft', nullif(p->>'posted_by_user_id', '')::uuid, nullif(p->>'notes', ''))
  RETURNING id INTO je_id;

  -- Ordinary lines. A homeowner control account is never a line: owner amounts are business events (owner_items).
  FOR ln IN SELECT * FROM jsonb_array_elements(coalesce(p->'lines', '[]'::jsonb)) LOOP
    pos := gl_control_position((ln->>'account_id')::uuid);
    -- A direct line to a control account: a manual entry (a person or an AI employee) is refused now; a module
    -- not yet moved onto the engine is RECORDED until migration 600, whose commit-time proof refuses any control
    -- line without its subsidiary detail (so production keeps posting between 599 and 600, and 600 cannot be
    -- applied while any module still writes this way).
    IF pos IS NOT NULL AND nullif(ln->>'corrects_line_id', '') IS NULL AND ((pos <> 'payable') OR nullif(ln->>'ap_invoice_id', '') IS NULL) THEN
      IF coalesce(p->>'source_module', 'manual') = 'manual' THEN
        IF pos = 'payable' THEN
          RAISE EXCEPTION 'control_account: accounts payable is supported by the AP subsidiary ledger; the line must name its invoice' USING ERRCODE = 'check_violation';
        END IF;
        RAISE EXCEPTION 'control_account: % is supported by the homeowner subsidiary ledger; no direct journal entry is permitted. Post the owner activity (receipt, charge, credit, refund, transfer) instead of a journal line', (SELECT account_number FROM chart_of_accounts WHERE id = (ln->>'account_id')::uuid)
          USING ERRCODE = 'check_violation';
      END IF;
      INSERT INTO gl_control_observations (mode, table_name, op, community_id, row_id, detail)
      VALUES ('observe', 'gl_post_entry', 'INSERT', cid, je_id, jsonb_build_object('why', 'a module posted a direct control-account line without subsidiary detail', 'source_module', p->>'source_module', 'source_reference', p->>'source_reference', 'position', pos));
    END IF;
    lno := lno + 1;
    INSERT INTO journal_entry_lines (journal_entry_id, line_number, account_id, fund_id, debit_cents, credit_cents, memo, property_id, vendor_id, bank_account_id)
    VALUES (je_id, lno, (ln->>'account_id')::uuid, nullif(ln->>'fund_id', '')::uuid, coalesce((ln->>'debit_cents')::bigint, 0), coalesce((ln->>'credit_cents')::bigint, 0),
            nullif(ln->>'memo', ''), nullif(ln->>'property_id', '')::uuid, nullif(ln->>'vendor_id', '')::uuid, nullif(ln->>'bank_account_id', '')::uuid)
    RETURNING id INTO lid;
    dr := dr + coalesce((ln->>'debit_cents')::bigint, 0); cr := cr + coalesce((ln->>'credit_cents')::bigint, 0);
    amt := coalesce((ln->>'debit_cents')::bigint, 0) - coalesce((ln->>'credit_cents')::bigint, 0);
    IF pos IS NOT NULL AND nullif(ln->>'corrects_line_id', '') IS NOT NULL THEN
      -- Removes an amount that a pre-engine control line carries without any subsidiary detail (e.g. a receipt
      -- with no owner credited to prepaid). Only the line's unsupported remainder can be corrected, in the opposite direction.
      SELECT coalesce((SELECT l.debit_cents - l.credit_cents FROM journal_entry_lines l WHERE l.id = (ln->>'corrects_line_id')::uuid AND l.account_id = (ln->>'account_id')::uuid), NULL)
           - coalesce((SELECT sum(g.amount_cents) FROM gl_subledger_details g WHERE g.journal_entry_line_id = (ln->>'corrects_line_id')::uuid), 0)
           + coalesce((SELECT sum(g.amount_cents) FROM gl_subledger_details g WHERE g.corrects_line_id = (ln->>'corrects_line_id')::uuid AND g.kind = 'unsupported_correction'), 0)
        INTO remaining;
      IF remaining IS NULL THEN RAISE EXCEPTION 'the corrected line is not a line on this account' USING ERRCODE = 'check_violation'; END IF;
      IF remaining = 0 OR sign(amt) = sign(remaining) OR abs(amt) > abs(remaining) THEN
        RAISE EXCEPTION 'the corrected line has % cents without subsidiary detail; this correction (% cents) does not reduce it', remaining, amt USING ERRCODE = 'check_violation';
      END IF;
      INSERT INTO gl_subledger_details (community_id, journal_entry_id, journal_entry_line_id, account_id, position, kind, corrects_line_id, amount_cents, evidence, created_by)
      VALUES (cid, je_id, lid, (ln->>'account_id')::uuid, pos, 'unsupported_correction', (ln->>'corrects_line_id')::uuid, amt, ln->'evidence', who);
    ELSIF pos = 'payable' AND nullif(ln->>'ap_invoice_id', '') IS NOT NULL THEN
      INSERT INTO gl_subledger_details (community_id, journal_entry_id, journal_entry_line_id, account_id, position, kind, ap_invoice_id, amount_cents, created_by)
      VALUES (cid, je_id, lid, (ln->>'account_id')::uuid, 'payable', CASE WHEN amt < 0 THEN 'ap_invoice' ELSE 'ap_payment' END, (ln->>'ap_invoice_id')::uuid, amt, who);
    END IF;
    out_lines := out_lines || jsonb_build_object('id', lid, 'line_number', lno, 'account_id', ln->>'account_id');
  END LOOP;

  -- Owner activity, classified at the owner level as of the posting date.
  FOR it IN SELECT * FROM jsonb_array_elements(coalesce(p->'owner_items', '[]'::jsonb)) LOOP
    amt := (it->>'amount_cents')::bigint;
    IF amt IS NULL OR amt = 0 THEN RAISE EXCEPTION 'an owner item needs a non-zero amount' USING ERRCODE = 'check_violation'; END IF;
    SELECT * INTO prop FROM properties WHERE id = (it->>'property_id')::uuid AND community_id = cid;
    IF NOT FOUND THEN RAISE EXCEPTION 'the owner item''s property is not in this community' USING ERRCODE = 'check_violation'; END IF;
    SELECT * INTO t FROM ownership_tenures WHERE id = coalesce(nullif(it->>'tenure_id', '')::uuid, gl_owner_tenure(prop.id, pdate)) AND property_id = prop.id;
    IF NOT FOUND THEN RAISE EXCEPTION 'no owner account (tenure) for property % on %', prop.id, pdate USING ERRCODE = 'check_violation'; END IF;
    former := t.end_date IS NOT NULL AND t.end_date < pdate;
    rec_pos := CASE WHEN former AND gl_control_account(cid, 'former_receivable') IS NOT NULL THEN 'former_receivable' ELSE 'receivable' END;
    pre_pos := CASE WHEN former AND gl_control_account(cid, 'former_payable') IS NOT NULL THEN 'former_payable' ELSE 'prepaid' END;
    rec_acct := gl_control_account(cid, rec_pos); pre_acct := gl_control_account(cid, pre_pos);
    IF rec_acct IS NULL THEN RAISE EXCEPTION 'this community has no homeowner receivable control account' USING ERRCODE = 'check_violation'; END IF;
    IF pre_acct IS NULL THEN pre_pos := rec_pos; pre_acct := rec_acct; END IF;
    SELECT op.due_cents, op.notdue_cents INTO due, notdue FROM gl_owner_position(t.id, pdate) op;
    -- an existing draft row this entry commits counts once: it is already in the draft batch, not in the position
    d := coalesce(nullif(it->>'due_date', '')::date, pdate);
    IF amt > 0 THEN
      IF d > pdate THEN part_pre := 0;                                      -- billed, not yet due: receivable until its due date
      ELSE part_pre := least(amt, greatest(0, -due)); END IF;               -- due now: the owner's prepaid is applied first
      part_rec := amt - part_pre;
    ELSE
      part_rec := -least(-amt, greatest(0, due));                           -- a reduction pays the due receivable first
      part_pre := amt - part_rec;                                           -- the rest is prepaid (or former-owner payable)
    END IF;

    -- the owner-ledger row (one per business event)
    IF nullif(it->>'homeowner_transaction_id', '') IS NOT NULL THEN
      SELECT h.id INTO hid FROM homeowner_transactions h JOIN transaction_upload_batches b ON b.id = h.source_batch_id
       WHERE h.id = (it->>'homeowner_transaction_id')::uuid AND h.community_id = cid AND b.status = 'draft' AND h.amount_cents = amt
         AND coalesce(h.tenure_id, t.id) = t.id;
      IF hid IS NULL THEN RAISE EXCEPTION 'the owner-ledger row to commit is not a draft row of this owner for this amount' USING ERRCODE = 'check_violation'; END IF;
      UPDATE homeowner_transactions SET journal_entry_id = je_id, tenure_id = coalesce(tenure_id, t.id) WHERE id = hid;
      -- The draft batch holds only rows of this entry: it is committed with it. It also holds rows of later
      -- entries (a staged multi-period accrual): this row moves into the entry's own committed batch, so no
      -- other row becomes counted without its GL.
      IF EXISTS (SELECT 1 FROM homeowner_transactions o WHERE o.source_batch_id = (SELECT source_batch_id FROM homeowner_transactions WHERE id = hid)
                   AND NOT (o.id = ANY (draft_ids))) THEN
        IF batch_id IS NULL THEN
          SELECT management_company_id INTO mc FROM communities WHERE id = cid;
          INSERT INTO transaction_upload_batches (management_company_id, community_id, period_label, as_of_date, source_format, status, row_count, account_count,
                                                  total_charges_cents, total_payments_cents, min_transaction_date, max_transaction_date, uploaded_by, committed_at, notes)
          VALUES (mc, cid, left(p->>'description', 60), pdate, 'manual', 'committed', 0, 0, 0, 0, pdate, pdate, 'gl_post_entry', now(), 'Posted by the accounting engine with ' || btrim(p->>'reference'))
          RETURNING id INTO batch_id;
        END IF;
        UPDATE homeowner_transactions SET source_batch_id = batch_id, source_row_index = hidx WHERE id = hid;
        hidx := hidx + 1;
      ELSE
        committed_batches := committed_batches || (SELECT source_batch_id FROM homeowner_transactions WHERE id = hid);
        UPDATE transaction_upload_batches SET status = 'committed', committed_at = now() WHERE id = (SELECT source_batch_id FROM homeowner_transactions WHERE id = hid) AND status = 'draft';
      END IF;
    ELSE
      IF batch_id IS NULL THEN
        SELECT management_company_id INTO mc FROM communities WHERE id = cid;
        INSERT INTO transaction_upload_batches (management_company_id, community_id, period_label, as_of_date, source_format, status, row_count, account_count,
                                                total_charges_cents, total_payments_cents, min_transaction_date, max_transaction_date, uploaded_by, committed_at, notes)
        VALUES (mc, cid, left(p->>'description', 60), pdate, 'manual', 'committed', 0, 0, 0, 0, pdate, pdate, 'gl_post_entry', now(), 'Posted by the accounting engine with ' || btrim(p->>'reference'))
        RETURNING id INTO batch_id;
      END IF;
      SELECT contact_id INTO contact FROM property_ownerships WHERE tenure_id = t.id ORDER BY is_primary DESC, start_date, id LIMIT 1;
      v_type := coalesce(nullif(it->>'txn_type', ''), CASE WHEN amt > 0 THEN 'charge' ELSE 'adjustment' END);
      v_raw := coalesce(it->'raw', '{}'::jsonb) || jsonb_build_object('journal_entry_id', je_id, 'journal_entry_reference', btrim(p->>'reference'), 'source', coalesce(it->'raw'->>'source', 'gl_post_entry'),
                 'receivable_cents', part_rec, 'prepaid_cents', part_pre, 'position_basis', jsonb_build_object('due_cents', due, 'notdue_cents', notdue, 'as_of', pdate));
      INSERT INTO homeowner_transactions (source_batch_id, source_row_index, community_id, vantaca_account_id, trusted_account_number, property_id, contact_id, tenure_id,
                                          transaction_date, due_date, description, txn_type, charge_category, amount_cents, reduction_source, reverses_txn_id,
                                          is_operator_override, raw_row_jsonb, notes, journal_entry_id)
      VALUES (batch_id, hidx, cid, coalesce(t.vantaca_account_id, prop.trusted_account_number, prop.id::text), prop.trusted_account_number, prop.id, contact, t.id,
              pdate, nullif(it->>'due_date', '')::date, coalesce(nullif(it->>'description', ''), p->>'description'), v_type, nullif(it->>'charge_category', ''), amt,
              CASE WHEN amt < 0 THEN nullif(it->>'reduction_source', '') END, nullif(it->>'reverses_txn_id', '')::uuid, true, v_raw, nullif(it->>'notes', ''), je_id)
      RETURNING id INTO hid;
      hidx := hidx + 1;
    END IF;
    IF nullif(it->>'ar_charge_id', '') IS NOT NULL THEN
      UPDATE ar_charges SET ledger_txn_id = hid WHERE id = (it->>'ar_charge_id')::uuid AND community_id = cid AND ledger_txn_id IS NULL;
    END IF;
    -- A receipt carries its source identity; the same identity can never post twice (unique constraint).
    IF amt < 0 AND (coalesce(nullif(it->>'txn_type', ''), (SELECT txn_type FROM homeowner_transactions WHERE id = hid)) = 'payment') THEN
      IF coalesce(btrim(it->'receipt'->>'source_system'), '') = '' OR coalesce(btrim(it->'receipt'->>'source_reference'), '') = '' THEN
        RAISE EXCEPTION 'receipt_identity_required: a homeowner receipt needs its source identity (source system and source reference)' USING ERRCODE = 'check_violation';
      END IF;
      BEGIN
        INSERT INTO homeowner_receipt_identities (community_id, source_system, source_reference, payment_date, amount_cents, account_ref, homeowner_transaction_id, journal_entry_id, origin, evidence, created_by)
        VALUES (cid, it->'receipt'->>'source_system', btrim(it->'receipt'->>'source_reference'), coalesce(nullif(it->'receipt'->>'payment_date', '')::date, pdate), -amt,
                coalesce(nullif(it->'receipt'->>'account_ref', ''), t.vantaca_account_id), hid, je_id, 'posting', it->'receipt', who);
      EXCEPTION WHEN unique_violation THEN
        RAISE EXCEPTION 'duplicate_receipt: % receipt % is already posted', it->'receipt'->>'source_system', it->'receipt'->>'source_reference' USING ERRCODE = 'unique_violation';
      END;
    END IF;

    -- the GL lines and their detail: receivable portion, then prepaid portion
    FOR x IN SELECT * FROM (VALUES (jsonb_build_object('pos', rec_pos, 'acct', rec_acct, 'amt', part_rec)), (jsonb_build_object('pos', pre_pos, 'acct', pre_acct, 'amt', part_pre))) v(j) LOOP
      CONTINUE WHEN (x->>'amt')::bigint = 0;
      lno := lno + 1;
      INSERT INTO journal_entry_lines (journal_entry_id, line_number, account_id, fund_id, debit_cents, credit_cents, memo, property_id)
      VALUES (je_id, lno, (x->>'acct')::uuid, (SELECT fund_id FROM chart_of_accounts WHERE id = (x->>'acct')::uuid),
              greatest((x->>'amt')::bigint, 0), greatest(-(x->>'amt')::bigint, 0), coalesce(nullif(it->>'memo', ''), left(coalesce(nullif(it->>'description', ''), p->>'description'), 200)), prop.id)
      RETURNING id INTO lid;
      dr := dr + greatest((x->>'amt')::bigint, 0); cr := cr + greatest(-(x->>'amt')::bigint, 0);
      INSERT INTO gl_subledger_details (community_id, journal_entry_id, journal_entry_line_id, account_id, position, kind, tenure_id, property_id, homeowner_transaction_id, ar_charge_id, amount_cents, created_by)
      VALUES (cid, je_id, lid, (x->>'acct')::uuid, x->>'pos', 'owner_activity', t.id, prop.id, hid, nullif(it->>'ar_charge_id', '')::uuid, (x->>'amt')::bigint, who);
      UPDATE homeowner_transactions SET journal_entry_line_id = coalesce(journal_entry_line_id, lid) WHERE id = hid;
      out_lines := out_lines || jsonb_build_object('id', lid, 'line_number', lno, 'account_id', x->>'acct', 'position', x->>'pos', 'homeowner_transaction_id', hid);
    END LOOP;
    owner_rows := owner_rows || jsonb_build_object('homeowner_transaction_id', hid, 'tenure_id', t.id, 'property_id', prop.id, 'amount_cents', amt,
                                                   'receivable_cents', part_rec, 'prepaid_cents', part_pre, 'receivable_position', rec_pos, 'prepaid_position', pre_pos);
  END LOOP;
  -- A draft batch this entry committed must hold only rows this entry carries: no owner row becomes counted without its GL.
  SELECT h.id INTO stray FROM homeowner_transactions h
   WHERE h.source_batch_id = ANY (committed_batches) AND NOT EXISTS (SELECT 1 FROM gl_subledger_details g WHERE g.homeowner_transaction_id = h.id AND g.journal_entry_id = je_id) LIMIT 1;
  IF stray IS NOT NULL THEN RAISE EXCEPTION 'owner-ledger row % is in a batch this entry commits but is not part of the entry; post each row with its own entry or all of them in one', stray USING ERRCODE = 'check_violation'; END IF;
  IF batch_id IS NOT NULL THEN
    UPDATE transaction_upload_batches SET row_count = hidx, account_count = hidx,
           total_charges_cents = (SELECT coalesce(sum(amount_cents), 0) FROM homeowner_transactions WHERE source_batch_id = batch_id AND amount_cents > 0),
           total_payments_cents = (SELECT coalesce(-sum(amount_cents), 0) FROM homeowner_transactions WHERE source_batch_id = batch_id AND amount_cents < 0)
     WHERE id = batch_id;
  END IF;

  -- Classification between an owner's positions (no change to the owner's balance): applying prepaid when a charge
  -- becomes due, an owner's credit moved out of receivable, a sale moving the seller to the former-owner accounts.
  FOR cl IN SELECT * FROM jsonb_array_elements(coalesce(p->'classifications', '[]'::jsonb)) LOOP
    amt := (cl->>'amount_cents')::bigint;
    IF amt IS NULL OR amt <= 0 THEN RAISE EXCEPTION 'a classification needs a positive amount' USING ERRCODE = 'check_violation'; END IF;
    SELECT * INTO t FROM ownership_tenures WHERE id = (cl->>'tenure_id')::uuid AND community_id = cid;
    IF NOT FOUND THEN RAISE EXCEPTION 'the classification''s owner account is not in this community' USING ERRCODE = 'check_violation'; END IF;
    IF (cl->>'debit_position') = (cl->>'credit_position') THEN RAISE EXCEPTION 'a classification moves between two positions' USING ERRCODE = 'check_violation'; END IF;
    FOR x IN SELECT * FROM (VALUES (jsonb_build_object('pos', cl->>'debit_position', 'amt', amt)), (jsonb_build_object('pos', cl->>'credit_position', 'amt', -amt))) v(j) LOOP
      acct := gl_control_account(cid, x->>'pos');
      IF acct IS NULL OR (x->>'pos') = 'payable' THEN RAISE EXCEPTION 'position % is not a homeowner control account of this community', x->>'pos' USING ERRCODE = 'check_violation'; END IF;
      lno := lno + 1;
      INSERT INTO journal_entry_lines (journal_entry_id, line_number, account_id, fund_id, debit_cents, credit_cents, memo, property_id)
      VALUES (je_id, lno, acct, (SELECT fund_id FROM chart_of_accounts WHERE id = acct), greatest((x->>'amt')::bigint, 0), greatest(-(x->>'amt')::bigint, 0),
              coalesce(nullif(cl->>'memo', ''), 'Owner balance classification'), t.property_id)
      RETURNING id INTO lid;
      dr := dr + greatest((x->>'amt')::bigint, 0); cr := cr + greatest(-(x->>'amt')::bigint, 0);
      INSERT INTO gl_subledger_details (community_id, journal_entry_id, journal_entry_line_id, account_id, position, kind, tenure_id, property_id, amount_cents, evidence, created_by)
      VALUES (cid, je_id, lid, acct, x->>'pos', 'classification', t.id, t.property_id, (x->>'amt')::bigint, cl->'evidence', who);
      out_lines := out_lines || jsonb_build_object('id', lid, 'line_number', lno, 'account_id', acct, 'position', x->>'pos', 'tenure_id', t.id);
    END LOOP;
  END LOOP;

  IF lno < 2 THEN RAISE EXCEPTION 'an entry needs at least two lines' USING ERRCODE = 'check_violation'; END IF;
  IF dr <> cr OR dr = 0 THEN RAISE EXCEPTION 'unbalanced: debits % credits %', dr, cr USING ERRCODE = 'check_violation'; END IF;
  UPDATE journal_entries SET total_debits_cents = dr, total_credits_cents = cr, status = 'posted', posted_at = now() WHERE id = je_id;

  -- AP subledger effects of this entry: payments applied to invoices, then explicit updates.
  FOR x IN SELECT * FROM jsonb_array_elements(coalesce(p->'ap'->'apply', '[]'::jsonb)) LOOP
    UPDATE ap_invoices SET amount_paid_cents = coalesce(amount_paid_cents, 0) + (x->>'applied_cents')::bigint,
           status = CASE WHEN coalesce(amount_paid_cents, 0) + (x->>'applied_cents')::bigint >= total_cents THEN 'paid' ELSE 'partially_paid' END,
           paid_at = CASE WHEN coalesce(amount_paid_cents, 0) + (x->>'applied_cents')::bigint >= total_cents THEN now() ELSE paid_at END
     WHERE id = (x->>'invoice_id')::uuid AND community_id = cid;
    IF NOT FOUND THEN RAISE EXCEPTION 'AP invoice % is not in this community', x->>'invoice_id' USING ERRCODE = 'check_violation'; END IF;
  END LOOP;
  FOR x IN SELECT * FROM jsonb_array_elements(coalesce(p->'ap'->'updates', '[]'::jsonb)) LOOP
    PERFORM gl_jsonb_update(x->>'table', (x->>'id')::uuid, replace((x->'set')::text, '"$JE"', to_jsonb(je_id)::text)::jsonb);
  END LOOP;
  FOR x IN SELECT * FROM jsonb_array_elements(coalesce(p->'ap'->'after_inserts', '[]'::jsonb)) LOOP
    PERFORM gl_jsonb_insert(x->>'table', replace((x->'row')::text, '"$JE"', to_jsonb(je_id)::text)::jsonb);
  END LOOP;

  PERFORM set_config('trusted.gl_subledger_writer', 'off', true);
  RETURN jsonb_build_object('entry', (SELECT to_jsonb(j) FROM journal_entries j WHERE j.id = je_id),
                            'lines', (SELECT jsonb_agg(to_jsonb(l) ORDER BY l.line_number) FROM journal_entry_lines l WHERE l.journal_entry_id = je_id),
                            'owner_rows', owner_rows, 'ledger_batch_id', batch_id);
END $fn$;

CREATE OR REPLACE FUNCTION gl_control_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE mode text := TG_ARGV[0]; inside boolean := coalesce(current_setting('trusted.gl_subledger_writer', true), '') = 'on';
  cid uuid; why text; rid uuid; st text; je journal_entries%ROWTYPE;
BEGIN
  IF inside THEN IF TG_OP = 'DELETE' THEN RETURN OLD; END IF; RETURN NEW; END IF;
  IF TG_TABLE_NAME = 'journal_entry_lines' THEN
    IF TG_OP = 'INSERT' AND gl_control_position(NEW.account_id) IS NOT NULL THEN
      SELECT * INTO je FROM journal_entries WHERE id = NEW.journal_entry_id;
      IF je.status <> 'draft' THEN cid := je.community_id; rid := NEW.journal_entry_id; why := 'a line on a control account written outside the posting engine'; END IF;
    END IF;
  ELSIF TG_TABLE_NAME = 'journal_entries' THEN
    IF TG_OP = 'UPDATE' AND NEW.status IS DISTINCT FROM OLD.status
       AND NOT (OLD.status = 'posted' AND NEW.status = 'voided' AND EXISTS (SELECT 1 FROM gl_subledger_details g WHERE g.journal_entry_id = NEW.void_reversal_je_id) )
       AND EXISTS (SELECT 1 FROM journal_entry_lines l JOIN gl_control_accounts g ON g.account_id = l.account_id WHERE l.journal_entry_id = NEW.id) THEN
      cid := NEW.community_id; rid := NEW.id; why := format('an entry with control-account lines changed status %s -> %s outside the posting engine', OLD.status, NEW.status);
    END IF;
  ELSIF TG_TABLE_NAME = 'homeowner_transactions' THEN
    cid := CASE WHEN TG_OP = 'DELETE' THEN OLD.community_id ELSE NEW.community_id END;
    IF EXISTS (SELECT 1 FROM gl_control_accounts WHERE community_id = cid AND subledger = 'homeowner') THEN
      SELECT status INTO st FROM transaction_upload_batches WHERE id = CASE WHEN TG_OP = 'DELETE' THEN OLD.source_batch_id ELSE NEW.source_batch_id END;
      IF st = 'committed' AND (TG_OP <> 'UPDATE' OR (NEW.amount_cents, NEW.tenure_id, NEW.property_id, NEW.source_batch_id, NEW.transaction_date, NEW.due_date, NEW.journal_entry_id, NEW.journal_entry_line_id)
                                                  IS DISTINCT FROM (OLD.amount_cents, OLD.tenure_id, OLD.property_id, OLD.source_batch_id, OLD.transaction_date, OLD.due_date, OLD.journal_entry_id, OLD.journal_entry_line_id)) THEN
        rid := CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END; why := format('an owner-ledger row (%s) changed outside the posting engine', TG_OP);
      END IF;
    ELSE cid := NULL;
    END IF;
  ELSIF TG_TABLE_NAME = 'transaction_upload_batches' THEN
    cid := CASE WHEN TG_OP = 'DELETE' THEN OLD.community_id ELSE NEW.community_id END;
    IF EXISTS (SELECT 1 FROM gl_control_accounts WHERE community_id = cid AND subledger = 'homeowner')
       AND ((TG_OP = 'UPDATE' AND NEW.status IS DISTINCT FROM OLD.status AND 'committed' IN (NEW.status, OLD.status)
              AND EXISTS (SELECT 1 FROM homeowner_transactions h WHERE h.source_batch_id = NEW.id))   -- an EMPTY batch carries no amount
            OR (TG_OP = 'INSERT' AND NEW.status = 'committed') OR (TG_OP = 'DELETE' AND OLD.status = 'committed')) THEN
      rid := CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END; why := 'an owner-ledger batch was committed or reverted outside the posting engine';
    ELSE cid := NULL;
    END IF;
  ELSIF TG_TABLE_NAME = 'ar_charges' THEN
    cid := CASE WHEN TG_OP = 'DELETE' THEN OLD.community_id ELSE NEW.community_id END;
    IF EXISTS (SELECT 1 FROM gl_control_accounts WHERE community_id = cid AND subledger = 'homeowner')
       AND (TG_OP <> 'UPDATE' OR (NEW.original_amount_cents, NEW.balance_remaining_cents, NEW.status, NEW.property_id, NEW.posting_journal_entry_id)
                                 IS DISTINCT FROM (OLD.original_amount_cents, OLD.balance_remaining_cents, OLD.status, OLD.property_id, OLD.posting_journal_entry_id)) THEN
      rid := CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END; why := format('a native charge (%s) changed outside the posting engine; the owner ledger is the one subsidiary ledger', TG_OP);
    ELSE cid := NULL;
    END IF;
  ELSIF TG_TABLE_NAME = 'ap_invoices' THEN
    cid := CASE WHEN TG_OP = 'DELETE' THEN OLD.community_id ELSE NEW.community_id END;
    IF EXISTS (SELECT 1 FROM gl_control_accounts WHERE community_id = cid AND subledger = 'ap')
       AND ((TG_OP = 'UPDATE' AND (NEW.total_cents, NEW.amount_paid_cents, NEW.posting_journal_entry_id, NEW.status IN ('paid', 'partially_paid', 'voided'))
                                  IS DISTINCT FROM (OLD.total_cents, OLD.amount_paid_cents, OLD.posting_journal_entry_id, OLD.status IN ('paid', 'partially_paid', 'voided'))
             AND (OLD.posting_journal_entry_id IS NOT NULL OR NEW.posting_journal_entry_id IS NOT NULL))
            OR (TG_OP = 'INSERT' AND NEW.posting_journal_entry_id IS NOT NULL)
            OR (TG_OP = 'DELETE' AND OLD.posting_journal_entry_id IS NOT NULL)) THEN
      rid := CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END; why := format('an AP invoice''s posting, amount or payment (%s) changed outside the posting engine', TG_OP);
    ELSE cid := NULL;
    END IF;
  END IF;
  IF why IS NOT NULL THEN
    IF mode = 'enforce' THEN
      RAISE EXCEPTION 'control_account: %. GL accounts supported by a subsidiary ledger accept entries only through the subsidiary ledger (the posting engine); standing authority does not override this.', why
        USING ERRCODE = 'check_violation';
    END IF;
    INSERT INTO gl_control_observations (mode, table_name, op, community_id, row_id, detail)
    VALUES (mode, TG_TABLE_NAME, TG_OP, cid, rid, jsonb_build_object('why', why, 'application_name', current_setting('application_name', true)));
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $fn$;

CREATE OR REPLACE FUNCTION builder_accrual_finish(p_run uuid, p_period_end date, p_je uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE run builder_accrual_runs%ROWTYPE; j journal_entries%ROWTYPE; want bigint; got bigint; n int;
BEGIN
  SELECT * INTO run FROM builder_accrual_runs WHERE id = p_run FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'accrual run % not found', p_run; END IF;
  SELECT * INTO j FROM journal_entries WHERE id = p_je;
  IF NOT FOUND OR j.community_id <> run.community_id OR j.status <> 'posted' THEN RAISE EXCEPTION 'journal entry % is not a posted entry of this community', p_je; END IF;
  SELECT coalesce(sum(amount_cents), 0), count(*) INTO want, n FROM builder_assessment_coverage
   WHERE accrual_run_id = p_run AND status = 'pending' AND covered_through = p_period_end;
  IF n > 0 THEN
    SELECT coalesce(sum(jl.debit_cents - jl.credit_cents), 0) INTO got FROM journal_entry_lines jl
     WHERE jl.journal_entry_id = p_je AND jl.property_id IS NOT NULL;
    IF got <> want THEN RAISE EXCEPTION 'journal entry % debits AR %, the period''s coverage is %', j.reference, got, want; END IF;
    UPDATE builder_assessment_coverage SET status = 'posted', journal_entry_id = p_je, journal_entry_reference = j.reference
     WHERE accrual_run_id = p_run AND status = 'pending' AND covered_through = p_period_end;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM builder_assessment_coverage WHERE accrual_run_id = p_run AND status = 'pending') AND run.status = 'staged' THEN
    -- control accounts (mig 604): each period's rows were committed with their entry by the engine; the staged batch is committed
    -- only once it is empty (it then carries no amount).
    UPDATE transaction_upload_batches SET status = 'committed', committed_at = now() WHERE id = run.batch_id AND status = 'draft'
       AND NOT EXISTS (SELECT 1 FROM homeowner_transactions h WHERE h.source_batch_id = run.batch_id AND h.journal_entry_id IS NULL);
    UPDATE builder_accrual_runs SET status = 'posted', posted_at = now() WHERE id = p_run;
  END IF;
  RETURN builder_accrual_run_view(p_run);
END;
$fn$;

-- AP invoice paid amount and status from the subsidiary ledger itself.
CREATE OR REPLACE FUNCTION gl_ap_reconcile_invoice(p_invoice uuid, p_void boolean DEFAULT false, p_reason text DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE i ap_invoices%ROWTYPE; paid bigint; je_status text; st text;
BEGIN
  SELECT * INTO i FROM ap_invoices WHERE id = p_invoice FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'AP invoice % not found', p_invoice USING ERRCODE = 'check_violation'; END IF;
  SELECT coalesce(sum(a.applied_cents), 0) INTO paid FROM ap_payment_applications a JOIN ap_payments p ON p.id = a.payment_id
   WHERE a.invoice_id = i.id AND coalesce(p.status, '') <> 'voided';
  SELECT status INTO je_status FROM journal_entries WHERE id = i.posting_journal_entry_id;
  IF p_void THEN
    IF paid > 0 THEN RAISE EXCEPTION 'AP invoice % has % cents paid; void the payment first', i.id, paid USING ERRCODE = 'check_violation'; END IF;
    IF i.posting_journal_entry_id IS NOT NULL AND je_status IS DISTINCT FROM 'voided' THEN RAISE EXCEPTION 'AP invoice %: void its accrual first', i.id USING ERRCODE = 'check_violation'; END IF;
    st := 'voided';
  ELSIF i.status = 'voided' AND je_status IS DISTINCT FROM 'posted' THEN st := 'voided';   -- a voided invoice stays voided unless a live posting replaced its accrual
  ELSIF paid >= i.total_cents AND i.total_cents > 0 THEN st := 'paid';
  ELSIF paid > 0 THEN st := 'partially_paid';
  ELSIF i.status IN ('paid', 'partially_paid') THEN st := 'approved';
  ELSE st := i.status;
  END IF;
  PERFORM set_config('trusted.gl_subledger_writer', 'on', true);
  UPDATE ap_invoices SET amount_paid_cents = paid, status = st,
         paid_at = CASE WHEN st = 'paid' THEN coalesce(paid_at, now()) ELSE NULL END,
         voided_at = CASE WHEN st = 'voided' THEN coalesce(voided_at, now()) ELSE NULL END,
         voided_reason = CASE WHEN st = 'voided' THEN coalesce(nullif(p_reason, ''), voided_reason) ELSE NULL END
   WHERE id = i.id;
  PERFORM set_config('trusted.gl_subledger_writer', 'off', true);
  RETURN jsonb_build_object('invoice_id', i.id, 'amount_paid_cents', paid, 'status', st);
END $fn$;
REVOKE ALL ON FUNCTION gl_ap_reconcile_invoice(uuid, boolean, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION gl_ap_reconcile_invoice(uuid, boolean, text) TO service_role;
GRANT EXECUTE ON FUNCTION gl_control_register(uuid) TO service_role;

COMMIT;
