-- ============================================================================
-- 609_expense_subledgers.sql  (Ed 2026-11-29: accrued and prepaid expenses as subsidiary ledgers)
-- ----------------------------------------------------------------------------
-- Ed: "Accrued expenses and prepaid expenses must have their own subsidiary ledgers, with the same
-- fundamental integrity controls as AR and AP ... Both subsidiary ledgers must reconcile to their
-- respective GL control accounts at every month-end ... no unsupported plug numbers, unexplained
-- carryforward balances or accruals that remain outstanding indefinitely."
--
-- EXTENDS the control-account architecture of migrations 599-608; no parallel system:
--   * gl_control_accounts gains two subsidiary ledgers: 'accrual' (position accrued_expense) and
--     'prepaid_expense' (position prepaid_expense). An association may have several accounts of each
--     (2100 / 2110, 1410 / 1420): the one-per-position rule stays for the homeowner and AP positions.
--   * ACCRUED EXPENSES: accrued_expense_items is the item record: vendor, expense account, fund, service
--     period, original amount and its basis. Every line on an accrued-expense control account carries
--     gl_subledger_details naming its item, by kind:
--       accrual              the accrual (creates the item; a credit)
--       accrual_invoice      cleared when the invoice is booked (names the AP invoice; the invoice posts
--                            Dr accrual / Cr AP and only the difference to expense, never the expense twice)
--       accrual_payment      cleared against a direct payment or an automatic draft
--       accrual_adjustment   an estimate changed, written off or reversed
--       reversal             the engine's void of any of these
--     An item's open balance, applications and aging are its detail; it never goes past zero (proven at
--     commit). Items are append-only.
--   * PREPAID EXPENSES: the recognition schedule (466 / 607) is the subsidiary record: the original
--     expenditure and its document, the coverage period, the monthly recognition and the unamortized
--     balance. Every line on a prepaid-expense control account names its schedule
--     (prepaid_expenditure / prepaid_recognition / prepaid_adjustment / reversal); a schedule's
--     unamortized balance is never negative. post_recognition_period and reverse_recognition_posting
--     write that detail themselves when the balance account is a control account.
--   * gl_post_entry, gl_void_entry and gl_entry_tie_check (604 / 599 / 600) are extended in place.
--   * EXISTING BALANCES: gl_link_expense_history records, for a line posted before the account was a
--     control account, the item or schedule that supports it, only for the line's whole amount and only
--     with evidence; whatever cannot be supported stays visible as an exception, never plugged.
--   * REGISTRATION is explicit, per association and account (gl_control_register_expense), and is refused
--     while any line on the account lacks its subsidiary detail: an account becomes a control account only
--     when its subsidiary ledger already equals its GL. Nothing is registered by this migration, so no
--     posting path changes until each association is ready (sequencing with 600's enforcement).
--
-- Record ownership: association_record (the association's books). No existing rows change.
-- ============================================================================
BEGIN;

-- ------------------------------------------------------------------ 1. the registry
ALTER TABLE gl_control_accounts DROP CONSTRAINT IF EXISTS gl_control_accounts_subledger_check;
ALTER TABLE gl_control_accounts ADD CONSTRAINT gl_control_accounts_subledger_check CHECK (subledger IN ('homeowner', 'ap', 'accrual', 'prepaid_expense'));
ALTER TABLE gl_control_accounts DROP CONSTRAINT IF EXISTS gl_control_accounts_position_check;
ALTER TABLE gl_control_accounts ADD CONSTRAINT gl_control_accounts_position_check
  CHECK (position IN ('receivable', 'prepaid', 'former_receivable', 'former_payable', 'payable', 'accrued_expense', 'prepaid_expense'));
ALTER TABLE gl_control_accounts DROP CONSTRAINT IF EXISTS gl_control_accounts_kind;
ALTER TABLE gl_control_accounts ADD CONSTRAINT gl_control_accounts_kind
  CHECK ((subledger = 'ap') = (position = 'payable') AND (subledger = 'accrual') = (position = 'accrued_expense') AND (subledger = 'prepaid_expense') = (position = 'prepaid_expense'));
-- one account per homeowner / AP position (the engine resolves those by position); any number of accrued / prepaid accounts
ALTER TABLE gl_control_accounts DROP CONSTRAINT IF EXISTS gl_control_accounts_position_unique;
CREATE UNIQUE INDEX IF NOT EXISTS gl_control_accounts_position_unique ON gl_control_accounts (community_id, position) WHERE subledger IN ('homeowner', 'ap');

-- ------------------------------------------------------------------ 2. accrual items
CREATE TABLE IF NOT EXISTS accrued_expense_items (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  community_id              uuid NOT NULL REFERENCES communities(id) ON DELETE RESTRICT,
  account_id                uuid NOT NULL REFERENCES chart_of_accounts(id) ON DELETE RESTRICT,
  vendor_id                 uuid NOT NULL REFERENCES vendors(id) ON DELETE RESTRICT,
  expense_account_id        uuid NOT NULL REFERENCES chart_of_accounts(id) ON DELETE RESTRICT,
  fund_id                   uuid REFERENCES account_funds(id) ON DELETE RESTRICT,
  service_period_start      date NOT NULL,
  service_period_end        date NOT NULL,
  original_amount_cents     bigint NOT NULL CHECK (original_amount_cents > 0),
  basis                     jsonb NOT NULL CHECK (jsonb_typeof(basis) = 'object' AND coalesce(btrim(basis->>'method'), '') <> ''),
  source_type               text NOT NULL,
  source_reference          text,
  stale_after_days          integer NOT NULL DEFAULT 60 CHECK (stale_after_days BETWEEN 1 AND 730),
  created_journal_entry_id  uuid REFERENCES journal_entries(id) ON DELETE RESTRICT,
  created_by                text NOT NULL,
  created_at                timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT accrued_expense_items_period CHECK (service_period_end >= service_period_start)
);
CREATE INDEX IF NOT EXISTS idx_accrued_expense_items_open ON accrued_expense_items (community_id, vendor_id, service_period_start);
CREATE INDEX IF NOT EXISTS idx_accrued_expense_items_account ON accrued_expense_items (account_id);
COMMENT ON TABLE accrued_expense_items IS 'association_record: one accrued expense (vendor, expense account, fund, service period, original amount and basis). Its applications, open balance and aging are its gl_subledger_details. Append-only; written by gl_post_entry and gl_link_expense_history (migration 609).';
CREATE OR REPLACE FUNCTION accrued_expense_items_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'an accrual item is permanent; clear, adjust or reverse it through the posting engine' USING ERRCODE = 'check_violation'; END IF;
  IF coalesce(current_setting('trusted.gl_subledger_writer', true), '') <> 'on' THEN
    RAISE EXCEPTION 'accrual items are written only by the posting engine (gl_post_entry) or a history link' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM chart_of_accounts WHERE id = NEW.account_id AND community_id = NEW.community_id AND account_type = 'liability') THEN
    RAISE EXCEPTION 'an accrual item belongs to an accrued-expense (liability) account of its community' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $fn$;
DROP TRIGGER IF EXISTS trg_accrued_expense_items_guard ON accrued_expense_items;
CREATE TRIGGER trg_accrued_expense_items_guard BEFORE INSERT OR UPDATE OR DELETE ON accrued_expense_items FOR EACH ROW EXECUTE FUNCTION accrued_expense_items_guard();
ALTER TABLE accrued_expense_items ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON accrued_expense_items TO service_role;

-- ------------------------------------------------------------------ 3. detail: the item / schedule each line names
ALTER TABLE gl_subledger_details ADD COLUMN IF NOT EXISTS accrued_expense_item_id uuid REFERENCES accrued_expense_items(id) ON DELETE RESTRICT;
ALTER TABLE gl_subledger_details ADD COLUMN IF NOT EXISTS recognition_schedule_id uuid REFERENCES recognition_schedules(id) ON DELETE RESTRICT;
CREATE INDEX IF NOT EXISTS idx_gl_subledger_details_accrual_item ON gl_subledger_details (accrued_expense_item_id) WHERE accrued_expense_item_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_gl_subledger_details_schedule ON gl_subledger_details (recognition_schedule_id) WHERE recognition_schedule_id IS NOT NULL;
ALTER TABLE gl_subledger_details DROP CONSTRAINT IF EXISTS gl_subledger_details_position_check;
ALTER TABLE gl_subledger_details ADD CONSTRAINT gl_subledger_details_position_check
  CHECK (position IN ('receivable', 'prepaid', 'former_receivable', 'former_payable', 'payable', 'accrued_expense', 'prepaid_expense'));
ALTER TABLE gl_subledger_details DROP CONSTRAINT IF EXISTS gl_subledger_details_kind_check;
ALTER TABLE gl_subledger_details ADD CONSTRAINT gl_subledger_details_kind_check
  CHECK (kind IN ('owner_activity', 'classification', 'attached', 'history_link', 'conversion_support', 'unsupported_correction', 'ap_invoice', 'ap_payment', 'reversal',
                  'accrual', 'accrual_invoice', 'accrual_payment', 'accrual_adjustment', 'prepaid_expenditure', 'prepaid_recognition', 'prepaid_adjustment'));
ALTER TABLE gl_subledger_details DROP CONSTRAINT IF EXISTS gl_subledger_details_owner_shape;
ALTER TABLE gl_subledger_details ADD CONSTRAINT gl_subledger_details_owner_shape
  CHECK (position IN ('payable', 'accrued_expense', 'prepaid_expense') OR kind = 'unsupported_correction' OR tenure_id IS NOT NULL OR homeowner_transaction_id IS NOT NULL);
ALTER TABLE gl_subledger_details DROP CONSTRAINT IF EXISTS gl_subledger_details_accrual_shape;
ALTER TABLE gl_subledger_details ADD CONSTRAINT gl_subledger_details_accrual_shape
  CHECK (position <> 'accrued_expense' OR kind = 'unsupported_correction' OR accrued_expense_item_id IS NOT NULL);
ALTER TABLE gl_subledger_details DROP CONSTRAINT IF EXISTS gl_subledger_details_prepaid_expense_shape;
ALTER TABLE gl_subledger_details ADD CONSTRAINT gl_subledger_details_prepaid_expense_shape
  CHECK (position <> 'prepaid_expense' OR kind = 'unsupported_correction' OR recognition_schedule_id IS NOT NULL);

-- ------------------------------------------------------------------ 4. the engine (from 604 / 599 / 600 / 466, extended)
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

  INSERT INTO journal_entries (community_id, period_id, posting_date, reference, description, source_module, source_reference,
                               total_debits_cents, total_credits_cents, reverses_je_id, status, posted_by_user_id, notes)
  VALUES (cid, (p->>'period_id')::uuid, pdate, btrim(p->>'reference'), p->>'description', coalesce(p->>'source_module', 'manual'), nullif(p->>'source_reference', ''),
          1, 1, nullif(p->>'reverses_je_id', '')::uuid, 'draft', nullif(p->>'posted_by_user_id', '')::uuid, nullif(p->>'notes', ''))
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

CREATE OR REPLACE FUNCTION gl_void_entry(p_je uuid, p_reason text, p_date date, p_period uuid, p_reference text, p_user uuid DEFAULT NULL, p_created_by text DEFAULT 'engine')
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE o journal_entries%ROWTYPE; rid uuid; l record; nl uuid; gd record; batch_id uuid; mc uuid; hidx integer := 0; nh uuid; h homeowner_transactions%ROWTYPE;
  map jsonb := '{}'::jsonb; hmap jsonb := '{}'::jsonb;
BEGIN
  IF coalesce(btrim(p_reason), '') = '' THEN RAISE EXCEPTION 'a void reason is required' USING ERRCODE = 'check_violation'; END IF;
  SELECT * INTO o FROM journal_entries WHERE id = p_je FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'entry % not found', p_je USING ERRCODE = 'check_violation'; END IF;
  IF o.status <> 'posted' THEN RAISE EXCEPTION '% is %; only a posted entry is voided', o.reference, o.status USING ERRCODE = 'check_violation'; END IF;
  -- An owner-ledger row that names this entry but is not linked to it is linked first (gl_record_history_links), so the
  -- void offsets exactly the owner rows the entry carries.
  IF EXISTS (SELECT 1 FROM homeowner_transactions x WHERE x.community_id = o.community_id AND x.raw_row_jsonb->>'journal_entry_id' = o.id::text AND x.journal_entry_id IS NULL
               AND NOT EXISTS (SELECT 1 FROM gl_subledger_details g WHERE g.homeowner_transaction_id = x.id)) THEN
    RAISE EXCEPTION 'link_history_first: % has owner-ledger rows not yet linked to its lines; record the history links, then void', o.reference USING ERRCODE = 'check_violation';
  END IF;
  PERFORM set_config('trusted.gl_subledger_writer', 'on', true);
  INSERT INTO journal_entries (community_id, period_id, posting_date, reference, description, source_module, source_reference, total_debits_cents, total_credits_cents,
                               reverses_je_id, status, posted_by_user_id, notes)
  VALUES (o.community_id, p_period, p_date, p_reference, left('VOID: ' || o.reference || ' - ' || p_reason, 500), 'reversal', o.id::text, o.total_credits_cents, o.total_debits_cents,
          o.id, 'draft', p_user, 'Reverses ' || o.reference || ' posted ' || o.posting_date || '. Void reason: ' || p_reason)
  RETURNING id INTO rid;
  FOR l IN SELECT * FROM journal_entry_lines WHERE journal_entry_id = o.id ORDER BY line_number LOOP
    INSERT INTO journal_entry_lines (journal_entry_id, line_number, account_id, fund_id, debit_cents, credit_cents, memo, property_id, vendor_id, bank_account_id)
    VALUES (rid, l.line_number, l.account_id, l.fund_id, l.credit_cents, l.debit_cents, left('Reversal of ' || o.reference || ': ' || coalesce(l.memo, ''), 500), l.property_id, l.vendor_id, l.bank_account_id)
    RETURNING id INTO nl;
    map := map || jsonb_build_object(l.id::text, nl);
  END LOOP;
  -- the owner-ledger rows of the voided entry are offset (never deleted)
  FOR h IN SELECT DISTINCT ON (x.id) x.* FROM homeowner_transactions x
            WHERE x.journal_entry_id = o.id OR x.id IN (SELECT homeowner_transaction_id FROM gl_subledger_details WHERE journal_entry_id = o.id AND kind IN ('owner_activity', 'attached', 'history_link') AND homeowner_transaction_id IS NOT NULL) LOOP
    IF batch_id IS NULL THEN
      SELECT management_company_id INTO mc FROM communities WHERE id = o.community_id;
      INSERT INTO transaction_upload_batches (management_company_id, community_id, period_label, as_of_date, source_format, status, row_count, account_count,
                                              total_charges_cents, total_payments_cents, min_transaction_date, max_transaction_date, uploaded_by, committed_at, notes)
      VALUES (mc, o.community_id, left('Void ' || o.reference, 60), p_date, 'manual', 'committed', 0, 0, 0, 0, p_date, p_date, 'gl_void_entry', now(), 'Void of ' || o.reference || ': ' || p_reason)
      RETURNING id INTO batch_id;
    END IF;
    INSERT INTO homeowner_transactions (source_batch_id, source_row_index, community_id, vantaca_account_id, trusted_account_number, property_id, contact_id, tenure_id,
                                        transaction_date, description, txn_type, charge_category, amount_cents, reduction_source, reverses_txn_id, is_operator_override, raw_row_jsonb, journal_entry_id)
    VALUES (batch_id, hidx, h.community_id, h.vantaca_account_id, h.trusted_account_number, h.property_id, h.contact_id, h.tenure_id, p_date,
            left('Void ' || o.reference || ': ' || h.description, 500), 'adjustment', h.charge_category, -h.amount_cents,
            CASE WHEN h.amount_cents > 0 THEN 'correcting_adjustment' END, NULL, true,
            jsonb_build_object('source', 'gl_void_entry', 'voids_journal_entry_id', o.id, 'voids_ledger_row_id', h.id, 'journal_entry_id', rid), rid)
    RETURNING id INTO nh;
    hmap := hmap || jsonb_build_object(h.id::text, nh);
    hidx := hidx + 1;
  END LOOP;
  -- the detail of the voided entry, mirrored on the reversal's lines
  FOR gd IN SELECT * FROM gl_subledger_details WHERE journal_entry_id = o.id LOOP
    INSERT INTO gl_subledger_details (community_id, journal_entry_id, journal_entry_line_id, account_id, position, kind, tenure_id, property_id, homeowner_transaction_id,
                                      ar_charge_id, ap_invoice_id, corrects_line_id, accrued_expense_item_id, recognition_schedule_id, amount_cents, evidence, created_by)
    VALUES (gd.community_id, rid, (map->>gd.journal_entry_line_id::text)::uuid, gd.account_id, gd.position, CASE WHEN gd.kind = 'unsupported_correction' THEN gd.kind ELSE 'reversal' END,
            gd.tenure_id, gd.property_id, coalesce((hmap->>gd.homeowner_transaction_id::text)::uuid, gd.homeowner_transaction_id), gd.ar_charge_id, gd.ap_invoice_id, gd.corrects_line_id,
            gd.accrued_expense_item_id, gd.recognition_schedule_id, -gd.amount_cents, jsonb_build_object('reverses_detail_id', gd.id), p_created_by);
  END LOOP;
  -- a control line of the original with no subsidiary detail: its reversal removes exactly that unsupported amount
  INSERT INTO gl_subledger_details (community_id, journal_entry_id, journal_entry_line_id, account_id, position, kind, corrects_line_id, amount_cents, evidence, created_by)
  SELECT o.community_id, rid, (map->>l2.id::text)::uuid, l2.account_id, c.position, 'unsupported_correction', l2.id,
         -((l2.debit_cents - l2.credit_cents) - coalesce((SELECT sum(g.amount_cents) FROM gl_subledger_details g WHERE g.journal_entry_line_id = l2.id), 0)),
         jsonb_build_object('basis', 'Void of ' || o.reference || ': the line had no subsidiary detail'), p_created_by
    FROM journal_entry_lines l2 JOIN gl_control_accounts c ON c.account_id = l2.account_id
   WHERE l2.journal_entry_id = o.id
     AND (l2.debit_cents - l2.credit_cents) - coalesce((SELECT sum(g.amount_cents) FROM gl_subledger_details g WHERE g.journal_entry_line_id = l2.id), 0) <> 0;
  -- each offset row points at the reversal line that mirrors its original's line
  UPDATE homeowner_transactions n SET journal_entry_line_id = (map->>o2.journal_entry_line_id::text)::uuid
    FROM homeowner_transactions o2
   WHERE n.journal_entry_id = rid AND (n.raw_row_jsonb->>'voids_ledger_row_id')::uuid = o2.id AND o2.journal_entry_line_id IS NOT NULL;
  IF batch_id IS NOT NULL THEN UPDATE transaction_upload_batches SET row_count = hidx, account_count = hidx WHERE id = batch_id; END IF;
  UPDATE journal_entries SET status = 'posted', posted_at = now() WHERE id = rid;
  UPDATE journal_entries SET status = 'voided', voided_at = now(), voided_by_user_id = p_user, void_reason = p_reason, void_reversal_je_id = rid WHERE id = o.id;
  -- native charges this entry posted are voided with it (the owner ledger carries the offset above)
  UPDATE ar_charges SET status = 'voided', balance_remaining_cents = 0 WHERE posting_journal_entry_id = o.id AND status = 'open' AND balance_remaining_cents = original_amount_cents;
  -- a voided AP invoice posting: the invoice is voided with it
  UPDATE ap_invoices SET status = 'voided', voided_at = now(), voided_reason = coalesce(voided_reason, p_reason)
   WHERE posting_journal_entry_id = o.id AND status IN ('awaiting_approval', 'approved', 'on_hold', 'disputed', 'conversion_review') AND coalesce(amount_paid_cents, 0) = 0;
  PERFORM set_config('trusted.gl_subledger_writer', 'off', true);
  RETURN jsonb_build_object('original_entry', (SELECT to_jsonb(j) FROM journal_entries j WHERE j.id = o.id),
                            'reversal_entry', (SELECT to_jsonb(j) FROM journal_entries j WHERE j.id = rid),
                            'reversal_lines', (SELECT jsonb_agg(to_jsonb(x) ORDER BY x.line_number) FROM journal_entry_lines x WHERE x.journal_entry_id = rid),
                            'ledger_offsets', (SELECT coalesce(jsonb_agg(value), '[]'::jsonb) FROM jsonb_each(hmap)));
END $fn$;

CREATE OR REPLACE FUNCTION gl_entry_tie_check() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE net bigint; det bigint; st text; ref text; pos text; bad uuid;
BEGIN
  IF TG_TABLE_NAME = 'journal_entry_lines' THEN
    pos := gl_control_position(NEW.account_id);
    IF pos IS NULL THEN RETURN NULL; END IF;
    SELECT status, reference INTO st, ref FROM journal_entries WHERE id = NEW.journal_entry_id;
    IF st = 'draft' THEN RETURN NULL; END IF;
    net := NEW.debit_cents - NEW.credit_cents;
    SELECT coalesce(sum(amount_cents), 0) INTO det FROM gl_subledger_details WHERE journal_entry_line_id = NEW.id;
    IF det <> net THEN
      RAISE EXCEPTION 'control_account_tie: line % of % on a control account is % cents; its subsidiary detail is % cents', NEW.line_number, ref, net, det USING ERRCODE = 'check_violation';
    END IF;
    IF pos IN ('receivable', 'prepaid', 'former_receivable', 'former_payable')
       AND EXISTS (SELECT 1 FROM gl_subledger_details WHERE journal_entry_line_id = NEW.id AND kind <> 'unsupported_correction' AND tenure_id IS NULL) THEN
      RAISE EXCEPTION 'control_account_tie: line % of % has owner detail without an owner account', NEW.line_number, ref USING ERRCODE = 'check_violation';
    END IF;
    -- An accrual item is a credit balance: clearing or adjusting it never takes it past zero (migration 609).
    IF pos = 'accrued_expense' THEN
      SELECT g.accrued_expense_item_id INTO bad FROM gl_subledger_details g WHERE g.journal_entry_line_id = NEW.id AND g.accrued_expense_item_id IS NOT NULL
         AND (SELECT sum(x.amount_cents) FROM gl_subledger_details x WHERE x.accrued_expense_item_id = g.accrued_expense_item_id) > 0 LIMIT 1;
      IF bad IS NOT NULL THEN
        RAISE EXCEPTION 'control_account_tie: line % of % clears more than accrual item % holds; account for the difference in expense', NEW.line_number, ref, bad USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    -- A prepaid schedule's unamortized balance is never negative (migration 609).
    IF pos = 'prepaid_expense' THEN
      SELECT g.recognition_schedule_id INTO bad FROM gl_subledger_details g WHERE g.journal_entry_line_id = NEW.id AND g.recognition_schedule_id IS NOT NULL
         AND (SELECT sum(x.amount_cents) FROM gl_subledger_details x WHERE x.recognition_schedule_id = g.recognition_schedule_id) < 0 LIMIT 1;
      IF bad IS NOT NULL THEN
        RAISE EXCEPTION 'control_account_tie: line % of % recognizes more than prepaid schedule % holds', NEW.line_number, ref, bad USING ERRCODE = 'check_violation';
      END IF;
    END IF;
  ELSIF TG_TABLE_NAME = 'homeowner_transactions' THEN
    IF NEW.journal_entry_id IS NULL THEN RETURN NULL; END IF;            -- an engine row always names its entry
    SELECT status INTO st FROM transaction_upload_batches WHERE id = NEW.source_batch_id;
    IF st <> 'committed' THEN RETURN NULL; END IF;
    SELECT coalesce(sum(amount_cents), 0) INTO det FROM gl_subledger_details
     WHERE homeowner_transaction_id = NEW.id AND kind IN ('owner_activity', 'attached', 'reversal');
    IF det <> NEW.amount_cents THEN
      RAISE EXCEPTION 'control_account_tie: owner-ledger row % is % cents; its GL detail is % cents', NEW.id, NEW.amount_cents, det USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NULL;
END $fn$;

CREATE OR REPLACE FUNCTION post_recognition_period(p_schedule_id uuid, p_period_month date, p_actor text, p_posting_date date DEFAULT NULL)
RETURNS uuid
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  s recognition_schedules%ROWTYPE; m date := date_trunc('month', p_period_month)::date; amt bigint; done bigint; pd date;
  per record; bal record; is_rev boolean; seq int; srcref text; ref text; je_id uuid; pid uuid;
  accts uuid[] := '{}'; amts bigint[] := '{}'; labels text[] := '{}'; seg record; segsum bigint := 0; i int; a record; ln int := 0; remaining_after bigint;
  ctl_pos text; bal_line uuid;
BEGIN
  IF coalesce(btrim(p_actor), '') = '' THEN RAISE EXCEPTION 'recognition posting needs who is posting it'; END IF;
  SELECT * INTO s FROM recognition_schedules WHERE id = p_schedule_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'schedule % not found', p_schedule_id; END IF;
  IF s.status <> 'active' THEN RAISE EXCEPTION 'schedule is % (only an active schedule posts)', s.status; END IF;
  SELECT scheduled_cents INTO amt FROM recognition_schedule_periods WHERE schedule_id = s.id AND period_month = m;
  IF amt IS NULL THEN RAISE EXCEPTION 'month % is not in this schedule', to_char(m, 'YYYY-MM'); END IF;
  IF amt = 0 THEN RAISE EXCEPTION 'nothing is scheduled for %', to_char(m, 'YYYY-MM'); END IF;
  IF EXISTS (SELECT 1 FROM recognition_postings WHERE schedule_id = s.id AND period_month = m AND kind = 'recognition' AND reversed_by_posting_id IS NULL) THEN
    RAISE EXCEPTION 'already recognized: % for %', s.description, to_char(m, 'YYYY-MM');
  END IF;
  SELECT coalesce(sum(amount_cents), 0) INTO done FROM recognition_postings WHERE schedule_id = s.id;
  IF done + amt > s.recognize_amount_cents THEN RAISE EXCEPTION 'recognition would exceed the schedule total'; END IF;
  pd := coalesce(p_posting_date, m);
  IF date_trunc('month', pd)::date <> m THEN RAISE EXCEPTION 'the posting date must fall in the recognition month %', to_char(m, 'YYYY-MM'); END IF;
  SELECT id, fiscal_year INTO per FROM accounting_periods
   WHERE community_id = s.community_id AND period_start <= pd AND period_end >= pd AND status IN ('open', 'reopened')
   ORDER BY period_start LIMIT 1;
  IF per IS NULL THEN RAISE EXCEPTION 'no open accounting period for % (closed periods take an adjusting entry)', pd; END IF;
  SELECT id, account_number, fund_id, is_active, is_summary INTO bal FROM chart_of_accounts WHERE id = s.balance_account_id;
  IF NOT coalesce(bal.is_active, false) OR coalesce(bal.is_summary, false) THEN RAISE EXCEPTION 'balance-sheet account % cannot take postings', bal.account_number; END IF;
  is_rev := s.schedule_type = 'deferred_revenue';

  -- Income-statement side: segments (rounding/stub absorbed by the largest), else the recognition account.
  FOR seg IN SELECT g.income_account_number, g.label, g.monthly_amount_cents FROM recognition_schedule_segments g WHERE g.schedule_id = s.id
             ORDER BY g.monthly_amount_cents DESC, g.id LOOP
    SELECT id INTO a FROM chart_of_accounts WHERE community_id = s.community_id AND account_number = seg.income_account_number;
    IF a IS NULL THEN RAISE EXCEPTION 'segment account % not in this community', seg.income_account_number; END IF;
    accts := accts || a.id; amts := amts || seg.monthly_amount_cents; labels := labels || coalesce(seg.label, seg.income_account_number);
    segsum := segsum + seg.monthly_amount_cents;
  END LOOP;
  IF array_length(accts, 1) IS NULL THEN
    IF s.recognition_account_id IS NULL THEN RAISE EXCEPTION 'schedule has no income-statement account'; END IF;
    accts := ARRAY[s.recognition_account_id]; amts := ARRAY[amt]; labels := ARRAY['recognition'];
  ELSE
    amts[1] := amts[1] + (amt - segsum);
    IF amts[1] < 0 THEN RAISE EXCEPTION 'segment split cannot absorb this month''s amount'; END IF;
  END IF;
  FOR i IN 1 .. array_length(accts, 1) LOOP
    SELECT community_id, account_number, account_type, fund_id, is_active, is_summary INTO a FROM chart_of_accounts WHERE id = accts[i];
    IF a.community_id <> s.community_id OR NOT coalesce(a.is_active, false) OR coalesce(a.is_summary, false) THEN RAISE EXCEPTION 'income-statement account % cannot take postings', a.account_number; END IF;
    IF a.account_type <> (CASE WHEN is_rev THEN 'revenue' ELSE 'expense' END) THEN RAISE EXCEPTION 'account % is not a % account', a.account_number, (CASE WHEN is_rev THEN 'revenue' ELSE 'expense' END); END IF;
    IF a.fund_id IS DISTINCT FROM bal.fund_id THEN RAISE EXCEPTION 'cross-fund recognition (% vs %) needs an interfund bridge; not posted', a.account_number, bal.account_number; END IF;
  END LOOP;

  -- Migration 609: when the balance account is a prepaid-expense control account, the posting goes in as the engine
  -- (the balance line carries its schedule as subsidiary detail, proven at commit).
  ctl_pos := gl_control_position(s.balance_account_id);
  IF ctl_pos = 'prepaid_expense' THEN PERFORM set_config('trusted.gl_subledger_writer', 'on', true); END IF;
  SELECT count(*) + 1 INTO seq FROM recognition_postings WHERE schedule_id = s.id AND period_month = m AND kind = 'recognition';
  srcref := 'recognition:' || s.id || ':' || to_char(m, 'YYYY-MM') || ':' || seq;
  ref := next_je_reference(s.community_id, per.fiscal_year);
  INSERT INTO journal_entries (community_id, period_id, posting_date, reference, description, source_module, source_reference,
                               total_debits_cents, total_credits_cents, status, notes)
  VALUES (s.community_id, per.id, pd, ref,
          s.description || ' — ' || CASE WHEN is_rev THEN 'revenue recognition' ELSE 'amortization' END || ' (' || to_char(m, 'YYYY-MM') || ')',
          'recognition', srcref, amt, amt, 'posted', 'Recognition schedule ' || s.id || '; posted by ' || btrim(p_actor))
  RETURNING id INTO je_id;
  FOR i IN 1 .. array_length(accts, 1) LOOP
    CONTINUE WHEN amts[i] = 0;
    ln := ln + 1;
    INSERT INTO journal_entry_lines (journal_entry_id, line_number, account_id, fund_id, debit_cents, credit_cents, memo)
    SELECT je_id, ln, accts[i], c.fund_id, CASE WHEN is_rev THEN 0 ELSE amts[i] END, CASE WHEN is_rev THEN amts[i] ELSE 0 END,
           s.description || ' — ' || labels[i]
    FROM chart_of_accounts c WHERE c.id = accts[i];
  END LOOP;
  INSERT INTO journal_entry_lines (journal_entry_id, line_number, account_id, fund_id, debit_cents, credit_cents, memo)
  VALUES (je_id, ln + 1, bal.id, bal.fund_id, CASE WHEN is_rev THEN amt ELSE 0 END, CASE WHEN is_rev THEN 0 ELSE amt END,
          s.description || ' — ' || CASE WHEN is_rev THEN 'unearned recognized' ELSE 'prepaid drawdown' END)
  RETURNING id INTO bal_line;
  IF ctl_pos = 'prepaid_expense' THEN
    INSERT INTO gl_subledger_details (community_id, journal_entry_id, journal_entry_line_id, account_id, position, kind, recognition_schedule_id, amount_cents, evidence, created_by)
    VALUES (s.community_id, je_id, bal_line, bal.id, 'prepaid_expense', 'prepaid_recognition', s.id, -amt, jsonb_build_object('period_month', m, 'source_reference', srcref), btrim(p_actor));
    PERFORM set_config('trusted.gl_subledger_writer', 'off', true);
  END IF;

  PERFORM set_config('trusted.recognition_post', 'on', true);
  INSERT INTO recognition_postings (schedule_id, period_month, journal_entry_id, amount_cents, kind, source_reference, actor)
  VALUES (s.id, m, je_id, amt, 'recognition', srcref, btrim(p_actor)) RETURNING id INTO pid;
  PERFORM set_config('trusted.recognition_post', 'off', true);
  INSERT INTO recognition_events (schedule_id, community_id, event, period_month, posting_id, journal_entry_id, amount_cents, detail, actor)
  VALUES (s.id, s.community_id, 'posted', m, pid, je_id, amt, jsonb_build_object('reference', ref, 'source_reference', srcref), btrim(p_actor));

  SELECT s.recognize_amount_cents - coalesce(sum(amount_cents), 0) INTO remaining_after FROM recognition_postings WHERE schedule_id = s.id;
  IF remaining_after = 0 THEN
    PERFORM set_config('trusted.recognition_unlock', 'on', true);
    UPDATE recognition_schedules SET status = 'fully_recognized' WHERE id = s.id;
    PERFORM set_config('trusted.recognition_unlock', 'off', true);
  END IF;
  RETURN pid;
END;
$$;

CREATE OR REPLACE FUNCTION reverse_recognition_posting(p_posting_id uuid, p_reason text, p_actor text, p_reversal_date date DEFAULT NULL)
RETURNS uuid
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE p recognition_postings%ROWTYPE; s recognition_schedules%ROWTYPE; o journal_entries%ROWTYPE; rd date; per record; ref text; rev_id uuid; rid uuid; has_detail boolean;
BEGIN
  IF coalesce(btrim(p_reason), '') = '' THEN RAISE EXCEPTION 'a reversal needs a reason'; END IF;
  IF coalesce(btrim(p_actor), '') = '' THEN RAISE EXCEPTION 'a reversal needs who is reversing'; END IF;
  SELECT * INTO p FROM recognition_postings WHERE id = p_posting_id FOR UPDATE;
  IF NOT FOUND OR p.kind <> 'recognition' THEN RAISE EXCEPTION 'only a recognition posting can be reversed'; END IF;
  IF p.reversed_by_posting_id IS NOT NULL THEN RAISE EXCEPTION 'posting % is already reversed', p_posting_id; END IF;
  SELECT * INTO s FROM recognition_schedules WHERE id = p.schedule_id FOR UPDATE;
  SELECT * INTO o FROM journal_entries WHERE id = p.journal_entry_id FOR UPDATE;
  IF o.status <> 'posted' THEN RAISE EXCEPTION 'the original journal % is %', o.reference, o.status; END IF;
  rd := coalesce(p_reversal_date, current_date);
  SELECT id, fiscal_year INTO per FROM accounting_periods
   WHERE community_id = s.community_id AND period_start <= rd AND period_end >= rd AND status IN ('open', 'reopened') ORDER BY period_start LIMIT 1;
  IF per IS NULL THEN RAISE EXCEPTION 'no open accounting period for reversal date %', rd; END IF;
  ref := next_je_reference(s.community_id, per.fiscal_year);
  -- Migration 609: an original with subsidiary detail (a prepaid-expense control account) is reversed as the engine,
  -- its detail mirrored on the reversal's lines.
  has_detail := EXISTS (SELECT 1 FROM gl_subledger_details WHERE journal_entry_id = o.id);
  IF has_detail THEN PERFORM set_config('trusted.gl_subledger_writer', 'on', true); END IF;
  -- Same shape as voidJournalEntry(): offsetting entry + original flipped to voided.
  INSERT INTO journal_entries (community_id, period_id, posting_date, reference, description, source_module, source_reference,
                               total_debits_cents, total_credits_cents, reverses_je_id, status, notes)
  VALUES (s.community_id, per.id, rd, ref, 'VOID: ' || o.reference || ' — ' || btrim(p_reason), 'reversal', o.id::text,
          o.total_debits_cents, o.total_credits_cents, o.id, 'posted',
          'Reverses ' || o.reference || ' posted ' || o.posting_date || '. Recognition reversal by ' || btrim(p_actor) || ': ' || btrim(p_reason))
  RETURNING id INTO rev_id;
  INSERT INTO journal_entry_lines (journal_entry_id, line_number, account_id, fund_id, debit_cents, credit_cents, memo, property_id, vendor_id, bank_account_id)
  SELECT rev_id, l.line_number, l.account_id, l.fund_id, l.credit_cents, l.debit_cents, btrim('Reversal of ' || o.reference || ': ' || coalesce(l.memo, '')), l.property_id, l.vendor_id, l.bank_account_id
  FROM journal_entry_lines l WHERE l.journal_entry_id = o.id;
  IF has_detail THEN
    INSERT INTO gl_subledger_details (community_id, journal_entry_id, journal_entry_line_id, account_id, position, kind, tenure_id, property_id, homeowner_transaction_id,
                                      ar_charge_id, ap_invoice_id, corrects_line_id, accrued_expense_item_id, recognition_schedule_id, amount_cents, evidence, created_by)
    SELECT gd.community_id, rev_id, nl.id, gd.account_id, gd.position, CASE WHEN gd.kind = 'unsupported_correction' THEN gd.kind ELSE 'reversal' END, gd.tenure_id, gd.property_id,
           gd.homeowner_transaction_id, gd.ar_charge_id, gd.ap_invoice_id, gd.corrects_line_id, gd.accrued_expense_item_id, gd.recognition_schedule_id, -gd.amount_cents,
           jsonb_build_object('reverses_detail_id', gd.id), btrim(p_actor)
      FROM gl_subledger_details gd JOIN journal_entry_lines ol ON ol.id = gd.journal_entry_line_id
      JOIN journal_entry_lines nl ON nl.journal_entry_id = rev_id AND nl.line_number = ol.line_number
     WHERE gd.journal_entry_id = o.id;
  END IF;
  UPDATE journal_entries SET status = 'voided', voided_at = now(), void_reason = btrim(p_reason), void_reversal_je_id = rev_id WHERE id = o.id;
  IF has_detail THEN PERFORM set_config('trusted.gl_subledger_writer', 'off', true); END IF;

  PERFORM set_config('trusted.recognition_post', 'on', true);
  INSERT INTO recognition_postings (schedule_id, period_month, journal_entry_id, amount_cents, kind, reverses_posting_id, source_reference, reason, actor)
  VALUES (s.id, p.period_month, rev_id, -p.amount_cents, 'reversal', p.id, 'recognition-reversal:' || p.id, btrim(p_reason), btrim(p_actor))
  RETURNING id INTO rid;
  UPDATE recognition_postings SET reversed_by_posting_id = rid WHERE id = p.id;
  PERFORM set_config('trusted.recognition_post', 'off', true);
  INSERT INTO recognition_events (schedule_id, community_id, event, period_month, posting_id, journal_entry_id, amount_cents, detail, actor)
  VALUES (s.id, s.community_id, 'reversed', p.period_month, rid, rev_id, -p.amount_cents,
          jsonb_build_object('reverses_posting_id', p.id, 'original_journal', o.reference, 'reversal_journal', ref, 'reason', btrim(p_reason)), btrim(p_actor));
  IF s.status = 'fully_recognized' THEN
    PERFORM set_config('trusted.recognition_unlock', 'on', true);
    UPDATE recognition_schedules SET status = 'active' WHERE id = s.id;
    PERFORM set_config('trusted.recognition_unlock', 'off', true);
  END IF;
  RETURN rid;
END;
$$;
-- ------------------------------------------------------------------ 5. existing balances: exact history links
-- For lines posted before an account is a control account. p: { community_id, created_by, links: [ {
--   journal_entry_line_id, position ('accrued_expense' | 'prepaid_expense'), kind, amount_cents (signed, debit +),
--   accrued_expense_item_id | new_item: { key, vendor_id, expense_account_id, fund_id, service_period_start,
--   service_period_end, basis, source_type, stale_after_days } | item_key (a new_item of this call) |
--   recognition_schedule_id, evidence } ] }
-- Every line touched must end fully supported (its detail equal to its amount): a line is never partly linked.
CREATE OR REPLACE FUNCTION gl_link_expense_history(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE cid uuid := (p->>'community_id')::uuid; who text := coalesce(nullif(btrim(p->>'created_by'), ''), 'history_link');
  k jsonb; l record; a record; item uuid; keys jsonb := '{}'::jsonb; ea record; sch recognition_schedules%ROWTYPE; amt bigint; left_c bigint;
  touched uuid[] := '{}'; n integer := 0; bad record; cpos text;
BEGIN
  IF cid IS NULL THEN RAISE EXCEPTION 'community_id is required' USING ERRCODE = 'check_violation'; END IF;
  PERFORM set_config('trusted.gl_subledger_writer', 'on', true);
  FOR k IN SELECT * FROM jsonb_array_elements(coalesce(p->'links', '[]'::jsonb)) LOOP
    amt := (k->>'amount_cents')::bigint;
    IF amt IS NULL OR amt = 0 THEN RAISE EXCEPTION 'a history link has a non-zero amount' USING ERRCODE = 'check_violation'; END IF;
    IF jsonb_typeof(k->'evidence') IS DISTINCT FROM 'object' OR k->'evidence' = '{}'::jsonb THEN RAISE EXCEPTION 'a history link carries its evidence' USING ERRCODE = 'check_violation'; END IF;
    SELECT jl.id, jl.journal_entry_id, jl.account_id, jl.debit_cents - jl.credit_cents AS net, je.status, je.void_reversal_je_id, je.community_id INTO l
      FROM journal_entry_lines jl JOIN journal_entries je ON je.id = jl.journal_entry_id WHERE jl.id = (k->>'journal_entry_line_id')::uuid;
    IF l.id IS NULL OR l.community_id <> cid OR NOT (l.status = 'posted' OR (l.status = 'voided' AND l.void_reversal_je_id IS NOT NULL)) THEN
      RAISE EXCEPTION 'the line is not a counted line of this community' USING ERRCODE = 'check_violation';
    END IF;
    SELECT id, account_type INTO a FROM chart_of_accounts WHERE id = l.account_id;
    cpos := gl_control_position(l.account_id);
    IF (k->>'position') = 'accrued_expense' AND (a.account_type <> 'liability' OR coalesce(cpos, 'accrued_expense') <> 'accrued_expense') THEN
      RAISE EXCEPTION 'an accrued-expense link is on an accrued-expense (liability) account' USING ERRCODE = 'check_violation';
    ELSIF (k->>'position') = 'prepaid_expense' AND (a.account_type <> 'asset' OR coalesce(cpos, 'prepaid_expense') <> 'prepaid_expense') THEN
      RAISE EXCEPTION 'a prepaid-expense link is on a prepaid-expense (asset) account' USING ERRCODE = 'check_violation';
    ELSIF (k->>'position') NOT IN ('accrued_expense', 'prepaid_expense') THEN
      RAISE EXCEPTION 'a history link is for an accrued-expense or prepaid-expense line' USING ERRCODE = 'check_violation';
    END IF;
    left_c := l.net - coalesce((SELECT sum(amount_cents) FROM gl_subledger_details WHERE journal_entry_line_id = l.id), 0);
    IF left_c = 0 OR sign(amt) <> sign(left_c) OR abs(amt) > abs(left_c) THEN
      RAISE EXCEPTION 'line % has % cents without subsidiary detail; a link of % cents cannot support it', l.id, left_c, amt USING ERRCODE = 'check_violation';
    END IF;
    IF (k->>'position') = 'accrued_expense' THEN
      IF k ? 'new_item' THEN
        IF amt >= 0 THEN RAISE EXCEPTION 'a new accrual item is supported by a credit line' USING ERRCODE = 'check_violation'; END IF;
        SELECT id, community_id, account_type, fund_id INTO ea FROM chart_of_accounts WHERE id = nullif(k->'new_item'->>'expense_account_id', '')::uuid;
        IF ea.id IS NULL OR ea.community_id <> cid OR ea.account_type <> 'expense' THEN RAISE EXCEPTION 'an accrual item names an expense account of this community' USING ERRCODE = 'check_violation'; END IF;
        INSERT INTO accrued_expense_items (community_id, account_id, vendor_id, expense_account_id, fund_id, service_period_start, service_period_end, original_amount_cents,
                                           basis, source_type, source_reference, stale_after_days, created_journal_entry_id, created_by)
        VALUES (cid, l.account_id, (k->'new_item'->>'vendor_id')::uuid, ea.id, coalesce(nullif(k->'new_item'->>'fund_id', '')::uuid, ea.fund_id),
                (k->'new_item'->>'service_period_start')::date, (k->'new_item'->>'service_period_end')::date, -amt, k->'new_item'->'basis',
                coalesce(nullif(k->'new_item'->>'source_type', ''), 'history_link'), nullif(k->'new_item'->>'source_reference', ''),
                coalesce(nullif(k->'new_item'->>'stale_after_days', '')::integer, 60), l.journal_entry_id, who)
        RETURNING id INTO item;
        IF nullif(k->'new_item'->>'key', '') IS NOT NULL THEN keys := keys || jsonb_build_object(k->'new_item'->>'key', item); END IF;
      ELSE
        item := coalesce(nullif(k->>'accrued_expense_item_id', '')::uuid, nullif(keys->>(k->>'item_key'), '')::uuid);
        IF NOT EXISTS (SELECT 1 FROM accrued_expense_items WHERE id = item AND community_id = cid AND account_id = l.account_id) THEN
          RAISE EXCEPTION 'the accrual item is not an item of this account' USING ERRCODE = 'check_violation';
        END IF;
      END IF;
      IF coalesce(k->>'kind', '') NOT IN ('accrual', 'accrual_invoice', 'accrual_payment', 'accrual_adjustment', 'reversal') THEN
        RAISE EXCEPTION 'an accrued-expense link is an accrual, a clearing, an adjustment or a reversal' USING ERRCODE = 'check_violation';
      END IF;
      INSERT INTO gl_subledger_details (community_id, journal_entry_id, journal_entry_line_id, account_id, position, kind, accrued_expense_item_id, ap_invoice_id, amount_cents, evidence, created_by)
      VALUES (cid, l.journal_entry_id, l.id, l.account_id, 'accrued_expense', k->>'kind', item, nullif(k->>'ap_invoice_id', '')::uuid, amt,
              k->'evidence' || jsonb_build_object('history_link', true), who);
    ELSE
      SELECT * INTO sch FROM recognition_schedules WHERE id = nullif(k->>'recognition_schedule_id', '')::uuid AND community_id = cid;
      IF sch.id IS NULL OR sch.schedule_type <> 'prepaid_expense' OR sch.balance_account_id IS DISTINCT FROM l.account_id THEN
        RAISE EXCEPTION 'a prepaid-expense link names a prepaid schedule of this account' USING ERRCODE = 'check_violation';
      END IF;
      IF coalesce(k->>'kind', '') NOT IN ('prepaid_expenditure', 'prepaid_recognition', 'prepaid_adjustment', 'reversal') THEN
        RAISE EXCEPTION 'a prepaid-expense link is an expenditure, a recognition, an adjustment or a reversal' USING ERRCODE = 'check_violation';
      END IF;
      INSERT INTO gl_subledger_details (community_id, journal_entry_id, journal_entry_line_id, account_id, position, kind, recognition_schedule_id, amount_cents, evidence, created_by)
      VALUES (cid, l.journal_entry_id, l.id, l.account_id, 'prepaid_expense', k->>'kind', sch.id, amt, k->'evidence' || jsonb_build_object('history_link', true), who);
    END IF;
    touched := touched || l.id; n := n + 1;
  END LOOP;
  -- every line touched is now fully supported: never a partial link
  SELECT jl.id, jl.debit_cents - jl.credit_cents AS net, (SELECT sum(amount_cents) FROM gl_subledger_details g WHERE g.journal_entry_line_id = jl.id) AS det INTO bad
    FROM journal_entry_lines jl WHERE jl.id = ANY (touched) AND (jl.debit_cents - jl.credit_cents) <> coalesce((SELECT sum(amount_cents) FROM gl_subledger_details g WHERE g.journal_entry_line_id = jl.id), 0) LIMIT 1;
  IF bad.id IS NOT NULL THEN RAISE EXCEPTION 'line % is % cents; its links total % cents (a line is linked in full or not at all)', bad.id, bad.net, bad.det USING ERRCODE = 'check_violation'; END IF;
  -- no accrual item past zero, no prepaid schedule negative
  IF EXISTS (SELECT 1 FROM gl_subledger_details g WHERE g.journal_entry_line_id = ANY (touched) AND g.accrued_expense_item_id IS NOT NULL
               AND (SELECT sum(x.amount_cents) FROM gl_subledger_details x WHERE x.accrued_expense_item_id = g.accrued_expense_item_id) > 0) THEN
    RAISE EXCEPTION 'an accrual item would be cleared past zero' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM gl_subledger_details g WHERE g.journal_entry_line_id = ANY (touched) AND g.recognition_schedule_id IS NOT NULL
               AND (SELECT sum(x.amount_cents) FROM gl_subledger_details x WHERE x.recognition_schedule_id = g.recognition_schedule_id) < 0) THEN
    RAISE EXCEPTION 'a prepaid schedule would be recognized past zero' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM set_config('trusted.gl_subledger_writer', 'off', true);
  RETURN jsonb_build_object('linked', n, 'new_items', keys);
END $fn$;

-- ------------------------------------------------------------------ 6. registration, account by account, only when the subsidiary ledger already equals the GL
CREATE OR REPLACE FUNCTION gl_control_register_expense(p_community uuid, p_account uuid, p_actor text) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE a record; sub text; pos text; n_bad integer; c_bad bigint; refs text;
BEGIN
  IF coalesce(btrim(p_actor), '') = '' THEN RAISE EXCEPTION 'who registers the account is required' USING ERRCODE = 'check_violation'; END IF;
  SELECT id, community_id, account_number, account_type, is_summary INTO a FROM chart_of_accounts WHERE id = p_account;
  IF a.id IS NULL OR a.community_id <> p_community OR a.is_summary THEN RAISE EXCEPTION 'the account is not a posting account of this community' USING ERRCODE = 'check_violation'; END IF;
  IF gl_control_position(a.id) IS NOT NULL THEN RETURN jsonb_build_object('already', true, 'position', gl_control_position(a.id)); END IF;
  IF a.account_type = 'liability' THEN sub := 'accrual'; pos := 'accrued_expense';
  ELSIF a.account_type = 'asset' THEN sub := 'prepaid_expense'; pos := 'prepaid_expense';
  ELSE RAISE EXCEPTION 'an accrued-expense account is a liability and a prepaid-expense account is an asset' USING ERRCODE = 'check_violation'; END IF;
  SELECT count(*), coalesce(sum(x.left_c), 0), string_agg(x.reference, ', ' ORDER BY x.posting_date) FILTER (WHERE x.rn <= 5) INTO n_bad, c_bad, refs FROM (
    SELECT je.reference, je.posting_date, (jl.debit_cents - jl.credit_cents) - coalesce((SELECT sum(g.amount_cents) FROM gl_subledger_details g WHERE g.journal_entry_line_id = jl.id), 0) AS left_c,
           row_number() OVER (ORDER BY je.posting_date) AS rn
      FROM journal_entry_lines jl JOIN journal_entries je ON je.id = jl.journal_entry_id
     WHERE jl.account_id = a.id AND (je.status = 'posted' OR (je.status = 'voided' AND je.void_reversal_je_id IS NOT NULL))
       AND (jl.debit_cents - jl.credit_cents) <> coalesce((SELECT sum(g.amount_cents) FROM gl_subledger_details g WHERE g.journal_entry_line_id = jl.id), 0)) x;
  IF n_bad > 0 THEN
    RAISE EXCEPTION 'not registered: % line(s) on % (% cents) have no subsidiary detail (%); link them from evidence or resolve them first', n_bad, a.account_number, c_bad, refs USING ERRCODE = 'check_violation';
  END IF;
  PERFORM set_config('trusted.gl_control_registry', 'on', true);
  INSERT INTO gl_control_accounts (community_id, account_id, subledger, position, source) VALUES (p_community, a.id, sub, pos, 'registered:' || a.account_number || ' by ' || btrim(p_actor));
  PERFORM set_config('trusted.gl_control_registry', 'off', true);
  RETURN jsonb_build_object('registered', true, 'account_number', a.account_number, 'subledger', sub, 'position', pos);
END $fn$;

REVOKE ALL ON FUNCTION gl_link_expense_history(jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION gl_control_register_expense(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION gl_link_expense_history(jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION gl_control_register_expense(uuid, uuid, text) TO service_role;
REVOKE ALL ON FUNCTION post_recognition_period(uuid, date, text, date) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION reverse_recognition_posting(uuid, text, text, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION post_recognition_period(uuid, date, text, date) TO service_role;
GRANT EXECUTE ON FUNCTION reverse_recognition_posting(uuid, text, text, date) TO service_role;

COMMIT;
