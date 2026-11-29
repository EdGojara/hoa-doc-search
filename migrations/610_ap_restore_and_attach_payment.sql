-- ============================================================================
-- 610_ap_restore_and_attach_payment.sql  (2026-11-29, from Amanda's close)
-- ----------------------------------------------------------------------------
-- Two AP paths through the engine, both auditable:
--
-- 1) RESTORE A BILL VOIDED IN ERROR. A bill voided as "duplicate" whose original never existed is still owed
--    (e.g. the vendor sent a past-due notice). The SAME invoice row (its vendor invoice number is unique) is
--    re-posted through the engine: a new accrual entry (Dr its expense / Cr AP naming the invoice), the invoice
--    back to its approved state with the new posting, all in one transaction with an ap_invoice_restorations
--    record: the void it reverses (when, why, the voided entry), who, why and the evidence. The original voided
--    entry is never changed. A bill dated before the books' cutover posts at the cutover, flagged
--    prior_period_through the day before (its service period), so the AP subsidiary ledger and its control
--    account stay tied without touching the converted months.
--    gl_post_entry (609's version) now records prior_period_through (migration 509's column); gl_jsonb_insert
--    accepts ap_invoice_restorations. The record's insert guard checks the invoice is restored by that very
--    entry: posted, crediting AP by the invoice total for the invoice, the invoice unpaid and no longer voided.
--
-- 2) ATTACH A PAYMENT ALREADY IN THE GL. A payment posted straight to AP before the engine (e.g. a bank
--    reconciliation entry Dr AP / Cr cash) left the bills it paid open. gl_ap_attach_payment links that existing
--    posted entry to an ap_payments row and its applications, and gives its AP line the AP subsidiary detail
--    (one ap_payment detail per bill), posting NOTHING new: the AP line must be a debit with no detail, equal to
--    the applications in total, the bills of the same community and vendor, posted and open for at least what is
--    applied; evidence is required. ap_payment_attachments records who, why and the evidence.
--
-- Record ownership: association_record. No existing rows change.
-- ============================================================================
BEGIN;

CREATE TABLE IF NOT EXISTS ap_invoice_restorations (
  id                          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  community_id                uuid NOT NULL REFERENCES communities(id) ON DELETE RESTRICT,
  invoice_id                  uuid NOT NULL REFERENCES ap_invoices(id) ON DELETE RESTRICT,
  restoring_journal_entry_id  uuid NOT NULL REFERENCES journal_entries(id) ON DELETE RESTRICT,
  voided_journal_entry_id     uuid REFERENCES journal_entries(id) ON DELETE RESTRICT,
  voided_at                   timestamptz,
  voided_reason               text,
  actor                       text NOT NULL CHECK (length(btrim(actor)) > 0),
  reason                      text NOT NULL CHECK (length(btrim(reason)) >= 10),
  evidence                    jsonb NOT NULL CHECK (jsonb_typeof(evidence) = 'object' AND evidence <> '{}'::jsonb),
  created_at                  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ap_invoice_restorations_entry_unique ON ap_invoice_restorations (restoring_journal_entry_id);
CREATE INDEX IF NOT EXISTS idx_ap_invoice_restorations_invoice ON ap_invoice_restorations (invoice_id);
COMMENT ON TABLE ap_invoice_restorations IS 'association_record: a bill voided in error and restored through the engine: the void it reverses (when, why, the voided entry, kept as is), the restoring entry, who, why and the evidence. Append-only. Migration 610.';

CREATE OR REPLACE FUNCTION ap_invoice_restorations_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE i record; j record; ap bigint; paid bigint;
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'a restoration is permanent; void the restoring entry to undo it' USING ERRCODE = 'check_violation'; END IF;
  IF coalesce(current_setting('trusted.gl_subledger_writer', true), '') <> 'on' THEN
    RAISE EXCEPTION 'a bill is restored only through the posting engine' USING ERRCODE = 'check_violation';
  END IF;
  SELECT id, community_id, status, total_cents, posting_journal_entry_id INTO i FROM ap_invoices WHERE id = NEW.invoice_id;
  IF i.id IS NULL OR i.community_id <> NEW.community_id THEN RAISE EXCEPTION 'the restored bill is not an invoice of this community' USING ERRCODE = 'check_violation'; END IF;
  IF i.status = 'voided' OR i.posting_journal_entry_id IS DISTINCT FROM NEW.restoring_journal_entry_id THEN
    RAISE EXCEPTION 'the bill is restored by its new posting (status and posting entry set by the same entry)' USING ERRCODE = 'check_violation';
  END IF;
  SELECT id, community_id, status INTO j FROM journal_entries WHERE id = NEW.restoring_journal_entry_id;
  IF j.id IS NULL OR j.community_id <> NEW.community_id OR j.status <> 'posted' THEN RAISE EXCEPTION 'the restoring entry is a posted entry of this community' USING ERRCODE = 'check_violation'; END IF;
  SELECT -coalesce(sum(amount_cents), 0) INTO ap FROM gl_subledger_details WHERE journal_entry_id = j.id AND ap_invoice_id = i.id AND position = 'payable';
  IF ap <> i.total_cents THEN RAISE EXCEPTION 'the restoring entry credits AP % cents for the bill, not its total %', ap, i.total_cents USING ERRCODE = 'check_violation'; END IF;
  SELECT coalesce(sum(a.applied_cents), 0) INTO paid FROM ap_payment_applications a JOIN ap_payments p ON p.id = a.payment_id WHERE a.invoice_id = i.id AND coalesce(p.status, '') <> 'voided';
  IF paid <> 0 THEN RAISE EXCEPTION 'a paid bill is not restored' USING ERRCODE = 'check_violation'; END IF;
  IF NEW.voided_journal_entry_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM journal_entries WHERE id = NEW.voided_journal_entry_id AND status = 'voided') THEN
    RAISE EXCEPTION 'the void a restoration names is a voided entry' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $fn$;
DROP TRIGGER IF EXISTS trg_ap_invoice_restorations_guard ON ap_invoice_restorations;
CREATE TRIGGER trg_ap_invoice_restorations_guard BEFORE INSERT OR UPDATE OR DELETE ON ap_invoice_restorations FOR EACH ROW EXECUTE FUNCTION ap_invoice_restorations_guard();
ALTER TABLE ap_invoice_restorations ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON ap_invoice_restorations TO service_role;

CREATE TABLE IF NOT EXISTS ap_payment_attachments (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  community_id           uuid NOT NULL REFERENCES communities(id) ON DELETE RESTRICT,
  payment_id             uuid NOT NULL REFERENCES ap_payments(id) ON DELETE RESTRICT,
  journal_entry_id       uuid NOT NULL REFERENCES journal_entries(id) ON DELETE RESTRICT,
  journal_entry_line_id  uuid NOT NULL REFERENCES journal_entry_lines(id) ON DELETE RESTRICT,
  applications           jsonb NOT NULL,
  actor                  text NOT NULL CHECK (length(btrim(actor)) > 0),
  reason                 text NOT NULL CHECK (length(btrim(reason)) >= 10),
  evidence               jsonb NOT NULL CHECK (jsonb_typeof(evidence) = 'object' AND evidence <> '{}'::jsonb),
  created_at             timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ap_payment_attachments_line_unique ON ap_payment_attachments (journal_entry_line_id);
COMMENT ON TABLE ap_payment_attachments IS 'association_record: a payment already in the GL (posted before the engine) attached to its ap_payments row and the bills it paid, posting nothing: who, why, the evidence. Append-only. Migration 610.';
CREATE OR REPLACE FUNCTION ap_payment_attachments_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'an attachment is permanent; void the payment to undo it' USING ERRCODE = 'check_violation'; END IF;
  IF coalesce(current_setting('trusted.gl_subledger_writer', true), '') <> 'on' THEN RAISE EXCEPTION 'a payment is attached only by gl_ap_attach_payment' USING ERRCODE = 'check_violation'; END IF;
  RETURN NEW;
END $fn$;
DROP TRIGGER IF EXISTS trg_ap_payment_attachments_guard ON ap_payment_attachments;
CREATE TRIGGER trg_ap_payment_attachments_guard BEFORE INSERT OR UPDATE OR DELETE ON ap_payment_attachments FOR EACH ROW EXECUTE FUNCTION ap_payment_attachments_guard();
ALTER TABLE ap_payment_attachments ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON ap_payment_attachments TO service_role;

CREATE OR REPLACE FUNCTION gl_post_entry(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE
  cid uuid := (p->>'community_id')::uuid; pdate date := (p->>'posting_date')::date; who text := coalesce(nullif(p->>'created_by', ''), 'engine');
  je_id uuid; lno integer := 0; ln jsonb; it jsonb; cl jsonb; x jsonb; lid uuid; pos text; acct uuid;
  dr bigint := 0; cr bigint := 0; amt bigint; t ownership_tenures%ROWTYPE; due bigint; notdue bigint; former boolean;
  rec_pos text; pre_pos text; rec_acct uuid; pre_acct uuid; part_rec bigint; part_pre bigint; d date;
  batch_id uuid; mc uuid; hidx integer := 0; hid uuid; prop properties%ROWTYPE; contact uuid; v_type text; v_raw jsonb;
  out_lines jsonb := '[]'::jsonb; owner_rows jsonb := '[]'::jsonb; remaining bigint; ap_inv uuid; committed_batches uuid[] := '{}'; stray uuid;
  acc jsonb; pre jsonb; item uuid; sid uuid; sch recognition_schedules%ROWTYPE; ea record; k text;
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

  -- prior_period_through (migration 509; written by the engine since 610): the entry records activity of a period
  -- that ended on that date, posted later (a bill restored after a void in error, a conversion re-post). It is
  -- never a date on or after the entry's own posting date.
  IF nullif(p->>'prior_period_through', '') IS NOT NULL AND (p->>'prior_period_through')::date >= pdate THEN
    RAISE EXCEPTION 'prior_period_through % is not before the posting date %', p->>'prior_period_through', pdate USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO journal_entries (community_id, period_id, posting_date, reference, description, source_module, source_reference,
                               total_debits_cents, total_credits_cents, reverses_je_id, status, posted_by_user_id, notes, prior_period_through)
  VALUES (cid, (p->>'period_id')::uuid, pdate, btrim(p->>'reference'), p->>'description', coalesce(p->>'source_module', 'manual'), nullif(p->>'source_reference', ''),
          1, 1, nullif(p->>'reverses_je_id', '')::uuid, 'draft', nullif(p->>'posted_by_user_id', '')::uuid, nullif(p->>'notes', ''), nullif(p->>'prior_period_through', '')::date)
  RETURNING id INTO je_id;

  -- Ordinary lines. A homeowner control account is never a line: owner amounts are business events (owner_items).
  FOR ln IN SELECT * FROM jsonb_array_elements(coalesce(p->'lines', '[]'::jsonb)) LOOP
    pos := gl_control_position((ln->>'account_id')::uuid); item := NULL; sid := NULL;
    -- A direct line to a control account: a manual entry (a person or an AI employee) is refused now; a module
    -- not yet moved onto the engine is RECORDED until migration 600, whose commit-time proof refuses any control
    -- line without its subsidiary detail (so production keeps posting between 599 and 600, and 600 cannot be
    -- applied while any module still writes this way).
    IF pos IS NOT NULL AND nullif(ln->>'corrects_line_id', '') IS NULL AND NOT ((pos = 'payable' AND nullif(ln->>'ap_invoice_id', '') IS NOT NULL)
        OR (pos = 'accrued_expense' AND coalesce(jsonb_typeof(ln->'accrual'), '') = 'object') OR (pos = 'prepaid_expense' AND coalesce(jsonb_typeof(ln->'prepaid'), '') = 'object')) THEN
      IF coalesce(p->>'source_module', 'manual') = 'manual' THEN
        IF pos = 'accrued_expense' THEN
          RAISE EXCEPTION 'control_account: accrued expenses are supported by the accrual subsidiary ledger; the line must name its accrual item (accrue, clear against an invoice or payment, adjust)' USING ERRCODE = 'check_violation';
        END IF;
        IF pos = 'prepaid_expense' THEN
          RAISE EXCEPTION 'control_account: prepaid expenses are supported by their recognition schedules; the line must name its schedule' USING ERRCODE = 'check_violation';
        END IF;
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
    ELSIF pos = 'accrued_expense' THEN
      -- Accrued expenses (migration 609): every line names its accrual item. A new item is a credit (the accrual);
      -- an existing item is cleared against an invoice or a direct payment, or adjusted / reversed.
      acc := ln->'accrual';
      k := coalesce(nullif(acc->>'kind', ''), CASE WHEN acc ? 'new' THEN 'accrual' END);
      IF k IS NULL OR k NOT IN ('accrual', 'accrual_invoice', 'accrual_payment', 'accrual_adjustment') THEN
        RAISE EXCEPTION 'an accrued-expense line is an accrual, a clearing against an invoice or a payment, or an adjustment' USING ERRCODE = 'check_violation';
      END IF;
      IF acc ? 'new' THEN
        IF k <> 'accrual' OR amt >= 0 THEN RAISE EXCEPTION 'a new accrual item is a credit to the accrued-expense account' USING ERRCODE = 'check_violation'; END IF;
        SELECT id, account_type, community_id, fund_id INTO ea FROM chart_of_accounts WHERE id = nullif(acc->'new'->>'expense_account_id', '')::uuid;
        IF ea.id IS NULL OR ea.community_id <> cid OR ea.account_type <> 'expense' THEN
          RAISE EXCEPTION 'an accrual item names an expense account of this community' USING ERRCODE = 'check_violation';
        END IF;
        IF nullif(acc->'new'->>'vendor_id', '') IS NULL OR nullif(acc->'new'->>'service_period_start', '') IS NULL OR nullif(acc->'new'->>'service_period_end', '') IS NULL
           OR (acc->'new'->>'service_period_end')::date < (acc->'new'->>'service_period_start')::date THEN
          RAISE EXCEPTION 'an accrual item names its vendor and service period' USING ERRCODE = 'check_violation';
        END IF;
        IF jsonb_typeof(acc->'new'->'basis') IS DISTINCT FROM 'object' OR coalesce(btrim(acc->'new'->'basis'->>'method'), '') = '' THEN
          RAISE EXCEPTION 'an accrual item states its basis (the method and its support)' USING ERRCODE = 'check_violation';
        END IF;
        INSERT INTO accrued_expense_items (community_id, account_id, vendor_id, expense_account_id, fund_id, service_period_start, service_period_end, original_amount_cents,
                                           basis, source_type, source_reference, stale_after_days, created_journal_entry_id, created_by)
        VALUES (cid, (ln->>'account_id')::uuid, (acc->'new'->>'vendor_id')::uuid, ea.id, coalesce(nullif(acc->'new'->>'fund_id', '')::uuid, nullif(ln->>'fund_id', '')::uuid, ea.fund_id),
                (acc->'new'->>'service_period_start')::date, (acc->'new'->>'service_period_end')::date, -amt, acc->'new'->'basis',
                coalesce(nullif(acc->'new'->>'source_type', ''), coalesce(p->>'source_module', 'manual')), nullif(p->>'source_reference', ''),
                coalesce(nullif(acc->'new'->>'stale_after_days', '')::integer, 60), je_id, who)
        RETURNING id INTO item;
      ELSE
        SELECT id INTO item FROM accrued_expense_items WHERE id = nullif(acc->>'item_id', '')::uuid AND community_id = cid AND account_id = (ln->>'account_id')::uuid;
        IF item IS NULL THEN RAISE EXCEPTION 'the accrual item is not an item of this accrued-expense account' USING ERRCODE = 'check_violation'; END IF;
        IF k = 'accrual' THEN RAISE EXCEPTION 'an accrual item is created once; a change to it is an adjustment' USING ERRCODE = 'check_violation'; END IF;
        IF k = 'accrual_invoice' AND nullif(acc->>'ap_invoice_id', '') IS NULL THEN RAISE EXCEPTION 'clearing an accrual against an invoice names the invoice' USING ERRCODE = 'check_violation'; END IF;
      END IF;
      INSERT INTO gl_subledger_details (community_id, journal_entry_id, journal_entry_line_id, account_id, position, kind, accrued_expense_item_id, ap_invoice_id, amount_cents, evidence, created_by)
      VALUES (cid, je_id, lid, (ln->>'account_id')::uuid, 'accrued_expense', k, item, nullif(acc->>'ap_invoice_id', '')::uuid, amt, acc->'evidence', who);
    ELSIF pos = 'prepaid_expense' THEN
      -- Prepaid expenses (migration 609): every line names the recognition schedule that is its subsidiary record.
      pre := ln->'prepaid';
      k := coalesce(nullif(pre->>'kind', ''), CASE WHEN amt > 0 THEN 'prepaid_expenditure' ELSE 'prepaid_recognition' END);
      IF k NOT IN ('prepaid_expenditure', 'prepaid_recognition', 'prepaid_adjustment') THEN
        RAISE EXCEPTION 'a prepaid-expense line is an expenditure, a recognition or an adjustment' USING ERRCODE = 'check_violation';
      END IF;
      SELECT * INTO sch FROM recognition_schedules WHERE id = nullif(pre->>'schedule_id', '')::uuid AND community_id = cid;
      IF sch.id IS NULL OR sch.schedule_type <> 'prepaid_expense' OR sch.balance_account_id IS DISTINCT FROM (ln->>'account_id')::uuid THEN
        RAISE EXCEPTION 'a prepaid-expense line names a prepaid recognition schedule of this account' USING ERRCODE = 'check_violation';
      END IF;
      IF sch.status = 'cancelled' AND k = 'prepaid_expenditure' THEN RAISE EXCEPTION 'the recognition schedule is cancelled' USING ERRCODE = 'check_violation'; END IF;
      sid := sch.id;
      INSERT INTO gl_subledger_details (community_id, journal_entry_id, journal_entry_line_id, account_id, position, kind, recognition_schedule_id, amount_cents, evidence, created_by)
      VALUES (cid, je_id, lid, (ln->>'account_id')::uuid, 'prepaid_expense', k, sid, amt, pre->'evidence', who);
    END IF;
    out_lines := out_lines || jsonb_build_object('id', lid, 'line_number', lno, 'account_id', ln->>'account_id', 'accrued_expense_item_id', item, 'recognition_schedule_id', sid);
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

CREATE OR REPLACE FUNCTION gl_jsonb_insert(p_table text, p_row jsonb) RETURNS uuid LANGUAGE plpgsql AS $fn$
DECLARE cols text; rid uuid;
BEGIN
  IF p_table NOT IN ('ap_invoices', 'ap_invoice_lines', 'ap_payments', 'ap_payment_applications', 'ap_invoice_approvals', 'ap_invoice_restorations') THEN
    RAISE EXCEPTION 'the engine does not write %', p_table USING ERRCODE = 'check_violation';
  END IF;
  SELECT string_agg(quote_ident(k), ', ') INTO cols FROM jsonb_object_keys(p_row) k;
  EXECUTE format('INSERT INTO %I (%s) SELECT %s FROM jsonb_populate_record(NULL::%I, $1) RETURNING id', p_table, cols, cols, p_table) USING p_row INTO rid;
  RETURN rid;
END $fn$;

-- p: { community_id, journal_entry_line_id, payment: { payment_method, check_number, bank_account_id, payment_date },
--      applications: [{ invoice_id, applied_cents }], actor, reason, evidence }
CREATE OR REPLACE FUNCTION gl_ap_attach_payment(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE cid uuid := (p->>'community_id')::uuid; l record; a jsonb; inv record; tot bigint := 0; left_c bigint; vend uuid; pid uuid; paid bigint; out jsonb := '[]'::jsonb; method text;
BEGIN
  IF coalesce(btrim(p->>'actor'), '') = '' THEN RAISE EXCEPTION 'who attaches the payment is required' USING ERRCODE = 'check_violation'; END IF;
  IF length(btrim(coalesce(p->>'reason', ''))) < 10 THEN RAISE EXCEPTION 'the reason is required' USING ERRCODE = 'check_violation'; END IF;
  IF jsonb_typeof(p->'evidence') IS DISTINCT FROM 'object' OR p->'evidence' = '{}'::jsonb THEN RAISE EXCEPTION 'the evidence is required (an object naming the bank line, check and bills)' USING ERRCODE = 'check_violation'; END IF;
  IF jsonb_typeof(p->'applications') IS DISTINCT FROM 'array' OR jsonb_array_length(p->'applications') = 0 THEN RAISE EXCEPTION 'name the bills the payment paid' USING ERRCODE = 'check_violation'; END IF;
  SELECT jl.id, jl.journal_entry_id, jl.account_id, jl.debit_cents, jl.credit_cents, je.community_id, je.status, je.posting_date, je.reference INTO l
    FROM journal_entry_lines jl JOIN journal_entries je ON je.id = jl.journal_entry_id WHERE jl.id = (p->>'journal_entry_line_id')::uuid;
  IF l.id IS NULL OR l.community_id <> cid OR l.status <> 'posted' THEN RAISE EXCEPTION 'the payment line is not a line of a posted entry of this community' USING ERRCODE = 'check_violation'; END IF;
  IF gl_control_position(l.account_id) IS DISTINCT FROM 'payable' THEN RAISE EXCEPTION 'the line is not on the accounts payable control account' USING ERRCODE = 'check_violation'; END IF;
  IF l.debit_cents <= 0 OR l.credit_cents <> 0 THEN RAISE EXCEPTION 'a payment line is a debit to accounts payable' USING ERRCODE = 'check_violation'; END IF;
  left_c := l.debit_cents - coalesce((SELECT sum(amount_cents) FROM gl_subledger_details WHERE journal_entry_line_id = l.id), 0);
  IF left_c <> l.debit_cents THEN RAISE EXCEPTION 'the payment line already carries AP detail (% of % cents)', l.debit_cents - left_c, l.debit_cents USING ERRCODE = 'check_violation'; END IF;
  IF EXISTS (SELECT 1 FROM ap_payments WHERE posting_journal_entry_id = l.journal_entry_id AND coalesce(status, '') <> 'voided') THEN
    RAISE EXCEPTION '% is already the entry of a payment', l.reference USING ERRCODE = 'check_violation';
  END IF;
  FOR a IN SELECT * FROM jsonb_array_elements(p->'applications') LOOP
    SELECT id, community_id, vendor_id, total_cents, status, posting_journal_entry_id INTO inv FROM ap_invoices WHERE id = (a->>'invoice_id')::uuid;
    IF inv.id IS NULL OR inv.community_id <> cid THEN RAISE EXCEPTION 'bill % is not an invoice of this community', a->>'invoice_id' USING ERRCODE = 'check_violation'; END IF;
    IF inv.status = 'voided' OR inv.posting_journal_entry_id IS NULL THEN RAISE EXCEPTION 'bill % is not a posted, open bill', inv.id USING ERRCODE = 'check_violation'; END IF;
    IF vend IS NULL THEN vend := inv.vendor_id; ELSIF vend IS DISTINCT FROM inv.vendor_id THEN RAISE EXCEPTION 'the bills of one payment are of one vendor' USING ERRCODE = 'check_violation'; END IF;
    IF coalesce((a->>'applied_cents')::bigint, 0) <= 0 THEN RAISE EXCEPTION 'each application has a positive amount' USING ERRCODE = 'check_violation'; END IF;
    SELECT coalesce(sum(x.applied_cents), 0) INTO paid FROM ap_payment_applications x JOIN ap_payments y ON y.id = x.payment_id WHERE x.invoice_id = inv.id AND coalesce(y.status, '') <> 'voided';
    IF paid + (a->>'applied_cents')::bigint > inv.total_cents THEN RAISE EXCEPTION 'bill % has % cents open; % cannot be applied', inv.id, inv.total_cents - paid, a->>'applied_cents' USING ERRCODE = 'check_violation'; END IF;
    tot := tot + (a->>'applied_cents')::bigint;
  END LOOP;
  IF tot <> l.debit_cents THEN RAISE EXCEPTION 'the applications total % cents; the payment line is % cents (they must be equal)', tot, l.debit_cents USING ERRCODE = 'check_violation'; END IF;
  method := coalesce(nullif(p->'payment'->>'payment_method', ''), 'check');
  PERFORM set_config('trusted.gl_subledger_writer', 'on', true);
  INSERT INTO ap_payments (community_id, vendor_id, payment_date, amount_cents, payment_method, check_number, bank_account_id, posting_journal_entry_id, status, notes)
  VALUES (cid, vend, coalesce(nullif(p->'payment'->>'payment_date', '')::date, l.posting_date), tot, method, nullif(p->'payment'->>'check_number', ''), nullif(p->'payment'->>'bank_account_id', '')::uuid,
          l.journal_entry_id, 'completed', left(format('Attached to %s (posted before the engine; nothing re-posted): %s', l.reference, btrim(p->>'reason')), 1000))
  RETURNING id INTO pid;
  FOR a IN SELECT * FROM jsonb_array_elements(p->'applications') LOOP
    INSERT INTO ap_payment_applications (payment_id, invoice_id, applied_cents) VALUES (pid, (a->>'invoice_id')::uuid, (a->>'applied_cents')::bigint);
    INSERT INTO gl_subledger_details (community_id, journal_entry_id, journal_entry_line_id, account_id, position, kind, ap_invoice_id, amount_cents, evidence, created_by)
    VALUES (cid, l.journal_entry_id, l.id, l.account_id, 'payable', 'ap_payment', (a->>'invoice_id')::uuid, (a->>'applied_cents')::bigint, p->'evidence' || jsonb_build_object('attached', true), btrim(p->>'actor'));
    out := out || jsonb_build_object('invoice_id', a->>'invoice_id', 'applied_cents', (a->>'applied_cents')::bigint);
  END LOOP;
  INSERT INTO ap_payment_attachments (community_id, payment_id, journal_entry_id, journal_entry_line_id, applications, actor, reason, evidence)
  VALUES (cid, pid, l.journal_entry_id, l.id, out, btrim(p->>'actor'), btrim(p->>'reason'), p->'evidence');
  PERFORM set_config('trusted.gl_subledger_writer', 'off', true);
  -- each bill's paid amount and status from the subsidiary ledger itself (604)
  FOR a IN SELECT * FROM jsonb_array_elements(p->'applications') LOOP PERFORM gl_ap_reconcile_invoice((a->>'invoice_id')::uuid); END LOOP;
  RETURN jsonb_build_object('payment_id', pid, 'journal_entry', l.reference, 'applications', out, 'posted', false);
END $fn$;
REVOKE ALL ON FUNCTION gl_ap_attach_payment(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION gl_ap_attach_payment(jsonb) TO service_role;

COMMIT;
