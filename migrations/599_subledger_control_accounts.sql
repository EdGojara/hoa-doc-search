-- ============================================================================
-- 599_subledger_control_accounts.sql  (Ed 2026-11-28)
-- ----------------------------------------------------------------------------
-- Ed: "GL accounts supported by subsidiary ledgers are system-controlled accounts. No direct journal
-- entries are permitted to these accounts, whether initiated by a human, an AI employee, an import or
-- an automated process. All transactions affecting these accounts must originate through the
-- corresponding subsidiary ledger, which automatically generates the appropriate GL entries within the
-- same atomic database transaction. ... Enforce this at the database level."
-- Ed: "TrustEd must have one authoritative accounting system that every module and AI employee uses."
--
-- This is migration A of two. It ADDS the control-account registry, the subledger link records and the
-- one atomic posting function of the existing engine (lib/accounting/posting.js calls it; it is not a
-- second engine). It refuses nothing that production writes today: writes to a control account that do
-- not come through the function are RECORDED (gl_control_observations) so the cutover can be proven
-- clean before migration 600 turns the same checks into refusals.
--
-- 1. gl_control_accounts: per community, which GL accounts a subsidiary ledger supports. Seeded from the
--    account roles (homeowner_ar, prepaid_assessments) and the chart (1310 former-owner receivable, 2410
--    former-owner refunds payable, 20100 or else 2000 accounts payable) for every community whose books
--    trustEd keeps (gl_cutover_date set, financials active). 2420 Unidentified Receipts has no subsidiary
--    ledger (an unidentified receipt has no owner yet), so it is a suspense account, not a control account.
-- 2. One homeowner subsidiary ledger: homeowner_transactions. New link columns journal_entry_id,
--    journal_entry_line_id and due_date (when a charge becomes due; prepaid is applied on that date).
--    ar_charges stops being a balance source: a new status 'superseded' (with superseded_at/_reason) and
--    ledger_txn_id (the owner-ledger row a native charge is mirrored by). Quail Ridge's 'vantaca_migration'
--    charges are superseded by its conversion batch, the ledger that ties GL 1300 at conversion
--    (ids only; no amounts here).
-- 3. gl_subledger_details: the auditable record of WHICH subsidiary-ledger detail supports each control
--    line (owner account = tenure, or AP invoice), with its position (receivable / prepaid / former
--    receivable / former payable / payable). Append-only. Written only by the functions below.
-- 4. gl_post_entry(jsonb): the atomic write underneath the engine. It inserts the header, the lines, the
--    owner-ledger rows, the AP rows and the detail records in ONE transaction. Owner amounts arrive as
--    business events (owner_items), never as 1300/2400 lines: the function classifies each at the owner
--    level as of the posting date (a receipt beyond the owner's due receivable credits prepaid; a charge
--    that is due draws the owner's prepaid down first; a charge not yet due stays receivable until its
--    due date; a former owner posts to the former-owner accounts where the community has them).
--    gl_void_entry(...) reverses an entry and its subledger detail in the same transaction.
--    gl_attach_owner_row(jsonb) gives an EXISTING control line that has no owner detail its owner-ledger
--    row (the GL is already right; the subledger was missing). gl_record_history_links(jsonb) records the
--    owner detail of lines posted before this engine, never changing a posted entry.
-- 5. gl_owner_position(tenure, date): the owner's due balance and not-yet-due charges, from the ledger.
-- 5b. homeowner_receipt_identities: every homeowner receipt carries its source identity (source system,
--    source reference, payment date, amount, account). UNIQUE (community, source system, source reference):
--    a second posting of the same receipt is impossible. gl_post_entry requires it on every receipt
--    (owner item of type payment) and writes it in the same transaction; gl_record_receipt_identities backfills
--    existing receipt rows only where the match is exact (same account, amount, date) and unique (one
--    candidate row, no identity yet), with its evidence.
-- 6. Observation triggers (gl_control_guard, mode 'observe').
--
-- Record ownership: gl_control_accounts, gl_subledger_details = association_record (they are part of the
-- books). gl_control_observations = workpaper.
-- Rows: gl_control_accounts seeded (count in the checks file); ar_charges updated (status, no count change).
-- ============================================================================
BEGIN;

-- ------------------------------------------------------------------ 1. registry
CREATE TABLE IF NOT EXISTS gl_control_accounts (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  community_id uuid NOT NULL REFERENCES communities(id) ON DELETE RESTRICT,
  account_id   uuid NOT NULL REFERENCES chart_of_accounts(id) ON DELETE RESTRICT,
  subledger    text NOT NULL CHECK (subledger IN ('homeowner', 'ap')),
  position     text NOT NULL CHECK (position IN ('receivable', 'prepaid', 'former_receivable', 'former_payable', 'payable')),
  source       text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT gl_control_accounts_account_unique UNIQUE (account_id),
  CONSTRAINT gl_control_accounts_position_unique UNIQUE (community_id, position),
  CONSTRAINT gl_control_accounts_kind CHECK ((subledger = 'ap') = (position = 'payable'))
);
COMMENT ON TABLE gl_control_accounts IS 'association_record: GL accounts supported by a subsidiary ledger (system-controlled; no direct journal entries). Written only by gl_control_register (mig 599).';

CREATE OR REPLACE FUNCTION gl_control_accounts_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF coalesce(current_setting('trusted.gl_control_registry', true), '') <> 'on' THEN
    RAISE EXCEPTION 'control accounts are registered only by gl_control_register' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $fn$;
DROP TRIGGER IF EXISTS trg_gl_control_accounts_guard ON gl_control_accounts;
CREATE TRIGGER trg_gl_control_accounts_guard BEFORE INSERT OR UPDATE OR DELETE ON gl_control_accounts FOR EACH ROW EXECUTE FUNCTION gl_control_accounts_guard();

-- Register a community's control accounts from its roles and chart. Idempotent (adds only what is missing).
CREATE OR REPLACE FUNCTION gl_control_register(p_community uuid) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE n integer := 0; k integer;
BEGIN
  PERFORM set_config('trusted.gl_control_registry', 'on', true);
  INSERT INTO gl_control_accounts (community_id, account_id, subledger, position, source)
  SELECT r.community_id, r.account_id, 'homeowner', CASE r.role WHEN 'homeowner_ar' THEN 'receivable' ELSE 'prepaid' END, 'role:' || r.role
    FROM community_account_roles r JOIN chart_of_accounts a ON a.id = r.account_id AND a.community_id = r.community_id
   WHERE r.community_id = p_community AND r.role IN ('homeowner_ar', 'prepaid_assessments')
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS k = ROW_COUNT; n := n + k;
  INSERT INTO gl_control_accounts (community_id, account_id, subledger, position, source)
  SELECT a.community_id, a.id, 'homeowner', CASE a.account_number WHEN '1310' THEN 'former_receivable' ELSE 'former_payable' END, 'chart:' || a.account_number
    FROM chart_of_accounts a WHERE a.community_id = p_community AND a.account_number IN ('1310', '2410') AND NOT a.is_summary
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS k = ROW_COUNT; n := n + k;
  INSERT INTO gl_control_accounts (community_id, account_id, subledger, position, source)
  SELECT a.community_id, a.id, 'ap', 'payable', 'chart:' || a.account_number
    FROM chart_of_accounts a WHERE a.community_id = p_community AND NOT a.is_summary
     AND a.account_number = (SELECT x.account_number FROM chart_of_accounts x WHERE x.community_id = p_community AND x.account_number IN ('20100', '2000') AND NOT x.is_summary
                             ORDER BY (x.account_number = '20100') DESC LIMIT 1)
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS k = ROW_COUNT; n := n + k;
  PERFORM set_config('trusted.gl_control_registry', 'off', true);
  RETURN n;
END $fn$;

SELECT gl_control_register(c.id) FROM communities c WHERE c.gl_cutover_date IS NOT NULL AND c.financials_active IS TRUE ORDER BY c.id;

-- ------------------------------------------------------------------ 2. one homeowner subsidiary ledger
ALTER TABLE homeowner_transactions ADD COLUMN IF NOT EXISTS journal_entry_id uuid REFERENCES journal_entries(id) ON DELETE RESTRICT;
ALTER TABLE homeowner_transactions ADD COLUMN IF NOT EXISTS journal_entry_line_id uuid REFERENCES journal_entry_lines(id) ON DELETE RESTRICT;
ALTER TABLE homeowner_transactions ADD COLUMN IF NOT EXISTS due_date date;
CREATE INDEX IF NOT EXISTS idx_homeowner_transactions_journal_entry ON homeowner_transactions (journal_entry_id) WHERE journal_entry_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_homeowner_transactions_tenure_date ON homeowner_transactions (tenure_id, transaction_date) WHERE tenure_id IS NOT NULL;

ALTER TABLE ar_charges ADD COLUMN IF NOT EXISTS superseded_at timestamptz;
ALTER TABLE ar_charges ADD COLUMN IF NOT EXISTS superseded_reason text;
ALTER TABLE ar_charges ADD COLUMN IF NOT EXISTS ledger_txn_id uuid REFERENCES homeowner_transactions(id) ON DELETE RESTRICT;
DO $$ DECLARE c text; BEGIN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'ar_charges'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%written_off%' AND pg_get_constraintdef(oid) LIKE '%status%' LOOP
    EXECUTE format('ALTER TABLE ar_charges DROP CONSTRAINT %I', c);
  END LOOP;
END $$;
ALTER TABLE ar_charges ADD CONSTRAINT ar_charges_status_check CHECK (status IN ('open', 'paid', 'voided', 'written_off', 'superseded'));
ALTER TABLE ar_charges ADD CONSTRAINT ar_charges_superseded_shape CHECK (status <> 'superseded' OR (superseded_at IS NOT NULL AND length(coalesce(superseded_reason, '')) > 0));

-- Quail Ridge: the conversion batch (homeowner_transactions) is the subsidiary ledger of record; it ties
-- GL 1300 at conversion. The migrated open-item charges are superseded by it (kept, never deleted).
UPDATE ar_charges SET status = 'superseded', superseded_at = now(),
       superseded_reason = 'Superseded by the conversion batch (homeowner_transactions), the one homeowner subsidiary ledger that ties the GL (mig 599).'
 WHERE community_id = 'a0000000-0000-4000-8000-000000000005' AND source_module = 'vantaca_migration' AND status = 'open';

-- ------------------------------------------------------------------ 3. detail records
CREATE TABLE IF NOT EXISTS gl_subledger_details (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  community_id             uuid NOT NULL REFERENCES communities(id) ON DELETE RESTRICT,
  journal_entry_id         uuid NOT NULL REFERENCES journal_entries(id) ON DELETE RESTRICT,
  journal_entry_line_id    uuid NOT NULL REFERENCES journal_entry_lines(id) ON DELETE RESTRICT,
  account_id               uuid NOT NULL REFERENCES chart_of_accounts(id) ON DELETE RESTRICT,
  position                 text NOT NULL CHECK (position IN ('receivable', 'prepaid', 'former_receivable', 'former_payable', 'payable')),
  kind                     text NOT NULL CHECK (kind IN ('owner_activity', 'classification', 'attached', 'history_link', 'conversion_support', 'unsupported_correction', 'ap_invoice', 'ap_payment', 'reversal')),
  tenure_id                uuid REFERENCES ownership_tenures(id) ON DELETE RESTRICT,
  property_id              uuid REFERENCES properties(id) ON DELETE RESTRICT,
  homeowner_transaction_id uuid REFERENCES homeowner_transactions(id) ON DELETE RESTRICT,
  ar_charge_id             uuid REFERENCES ar_charges(id) ON DELETE RESTRICT,
  ap_invoice_id            uuid REFERENCES ap_invoices(id) ON DELETE RESTRICT,
  corrects_line_id         uuid REFERENCES journal_entry_lines(id) ON DELETE RESTRICT,
  amount_cents             bigint NOT NULL CHECK (amount_cents <> 0),   -- debit positive, credit negative
  evidence                 jsonb,
  created_by               text NOT NULL,
  created_at               timestamptz NOT NULL DEFAULT now(),
  -- the owner account: a tenure, or (a prior owner the conversion carried without a lot or dates) the owner-ledger row itself
  CONSTRAINT gl_subledger_details_owner_shape CHECK (position = 'payable' OR kind = 'unsupported_correction' OR tenure_id IS NOT NULL OR homeowner_transaction_id IS NOT NULL),
  CONSTRAINT gl_subledger_details_ap_shape CHECK (position <> 'payable' OR kind = 'unsupported_correction' OR ap_invoice_id IS NOT NULL),
  CONSTRAINT gl_subledger_details_correction_shape CHECK (kind <> 'unsupported_correction' OR corrects_line_id IS NOT NULL)
);
COMMENT ON TABLE gl_subledger_details IS 'association_record: which subsidiary-ledger detail (owner tenure or AP invoice) supports each control-account line, by position. Append-only; written only by gl_post_entry, gl_void_entry, gl_attach_owner_row and gl_record_history_links (mig 599).';
CREATE INDEX IF NOT EXISTS idx_gl_subledger_details_line ON gl_subledger_details (journal_entry_line_id);
CREATE INDEX IF NOT EXISTS idx_gl_subledger_details_entry ON gl_subledger_details (journal_entry_id);
CREATE INDEX IF NOT EXISTS idx_gl_subledger_details_tenure ON gl_subledger_details (tenure_id) WHERE tenure_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_gl_subledger_details_invoice ON gl_subledger_details (ap_invoice_id) WHERE ap_invoice_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_gl_subledger_details_corrects ON gl_subledger_details (corrects_line_id) WHERE corrects_line_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_gl_subledger_details_owner_row ON gl_subledger_details (homeowner_transaction_id) WHERE homeowner_transaction_id IS NOT NULL;

CREATE OR REPLACE FUNCTION gl_subledger_details_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'subsidiary-ledger detail is permanent; post a reversal instead' USING ERRCODE = 'check_violation'; END IF;
  IF coalesce(current_setting('trusted.gl_subledger_writer', true), '') <> 'on' THEN
    RAISE EXCEPTION 'subsidiary-ledger detail is written only by the posting engine (gl_post_entry)' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $fn$;
DROP TRIGGER IF EXISTS trg_gl_subledger_details_guard ON gl_subledger_details;
CREATE TRIGGER trg_gl_subledger_details_guard BEFORE INSERT OR UPDATE OR DELETE ON gl_subledger_details FOR EACH ROW EXECUTE FUNCTION gl_subledger_details_guard();

CREATE TABLE IF NOT EXISTS gl_control_observations (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  observed_at   timestamptz NOT NULL DEFAULT now(),
  mode          text NOT NULL,
  table_name    text NOT NULL,
  op            text NOT NULL,
  community_id  uuid,
  row_id        uuid,
  detail        jsonb,
  db_user       text NOT NULL DEFAULT session_user
);
COMMENT ON TABLE gl_control_observations IS 'workpaper: writes to a subsidiary-ledger control account (or its subledger) that did not come through the posting engine (mig 599 observe mode). Migration 600 refuses them.';
CREATE INDEX IF NOT EXISTS idx_gl_control_observations_at ON gl_control_observations (observed_at DESC);

-- ------------------------------------------------------------------ helpers
-- SECURITY DEFINER: the registry is read the same way whoever writes (row security never hides a control account).
CREATE OR REPLACE FUNCTION gl_control_position(p_account uuid) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $f$
  SELECT position FROM gl_control_accounts WHERE account_id = p_account
$f$;

CREATE OR REPLACE FUNCTION gl_control_account(p_community uuid, p_position text) RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $f$
  SELECT account_id FROM gl_control_accounts WHERE community_id = p_community AND position = p_position
$f$;

-- The owner account of a property on a date: the tenure that covers the date (start <= date, open or ending on/after it).
CREATE OR REPLACE FUNCTION gl_owner_tenure(p_property uuid, p_date date) RETURNS uuid LANGUAGE sql STABLE AS $f$
  SELECT t.id FROM ownership_tenures t
   WHERE t.property_id = p_property AND t.start_date <= p_date AND (t.end_date IS NULL OR t.end_date >= p_date)
   ORDER BY t.start_date DESC, t.id LIMIT 1
$f$;

-- The owner account of an owner-ledger row: its tenure stamp, else the tenure that owned its property on its date.
CREATE OR REPLACE FUNCTION gl_row_owner(p_tenure uuid, p_property uuid, p_date date) RETURNS uuid LANGUAGE sql STABLE AS $f$
  SELECT coalesce(p_tenure, CASE WHEN p_property IS NOT NULL THEN gl_owner_tenure(p_property, p_date) END)
$f$;

-- The owner's position on a date from the one subsidiary ledger (committed rows dated on or before it):
-- due_cents = balance of everything due (positive = owes; negative = in credit);
-- notdue_cents = charges posted but not yet due (due_date after the date).
CREATE OR REPLACE FUNCTION gl_owner_position(p_tenure uuid, p_as_of date, OUT due_cents bigint, OUT notdue_cents bigint) LANGUAGE sql STABLE AS $f$
  WITH t AS (SELECT id, property_id FROM ownership_tenures WHERE id = p_tenure)
  SELECT coalesce(sum(h.amount_cents) FILTER (WHERE NOT (h.amount_cents > 0 AND coalesce(h.due_date, h.transaction_date) > p_as_of)), 0)::bigint,
         coalesce(sum(h.amount_cents) FILTER (WHERE h.amount_cents > 0 AND coalesce(h.due_date, h.transaction_date) > p_as_of), 0)::bigint
    FROM t JOIN homeowner_transactions h
      ON (h.tenure_id = t.id OR (h.tenure_id IS NULL AND h.property_id = t.property_id AND gl_owner_tenure(h.property_id, h.transaction_date) = t.id))
    JOIN transaction_upload_batches b ON b.id = h.source_batch_id AND b.status = 'committed'
   WHERE h.transaction_date <= p_as_of
$f$;


-- ------------------------------------------------------------------ 5b. receipt identities
CREATE TABLE IF NOT EXISTS homeowner_receipt_identities (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  community_id             uuid NOT NULL REFERENCES communities(id) ON DELETE RESTRICT,
  source_system            text NOT NULL CHECK (source_system IN ('vantaca', 'check', 'bank', 'stripe', 'iremit', 'lockbox', 'closing', 'other')),
  source_reference         text NOT NULL CHECK (length(btrim(source_reference)) > 0),
  payment_date             date NOT NULL,
  amount_cents             bigint NOT NULL CHECK (amount_cents > 0),
  account_ref              text,                       -- the Vantaca / trustEd owner account the source names
  homeowner_transaction_id uuid NOT NULL REFERENCES homeowner_transactions(id) ON DELETE RESTRICT,
  journal_entry_id         uuid REFERENCES journal_entries(id) ON DELETE RESTRICT,
  origin                   text NOT NULL CHECK (origin IN ('posting', 'backfill')),
  evidence                 jsonb,
  created_by               text NOT NULL,
  created_at               timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT homeowner_receipt_identities_unique UNIQUE (community_id, source_system, source_reference),
  CONSTRAINT homeowner_receipt_identities_row_unique UNIQUE (homeowner_transaction_id)
);
COMMENT ON TABLE homeowner_receipt_identities IS 'association_record: the source identity of every homeowner receipt (one per receipt, one per owner-ledger row). Append-only; written by gl_post_entry and gl_record_receipt_identities (mig 599).';
CREATE OR REPLACE FUNCTION homeowner_receipt_identities_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'a receipt identity is permanent' USING ERRCODE = 'check_violation'; END IF;
  IF coalesce(current_setting('trusted.gl_subledger_writer', true), '') <> 'on' THEN RAISE EXCEPTION 'receipt identities are written only by the posting engine' USING ERRCODE = 'check_violation'; END IF;
  RETURN NEW;
END $fn$;
DROP TRIGGER IF EXISTS trg_homeowner_receipt_identities_guard ON homeowner_receipt_identities;
CREATE TRIGGER trg_homeowner_receipt_identities_guard BEFORE INSERT OR UPDATE OR DELETE ON homeowner_receipt_identities FOR EACH ROW EXECUTE FUNCTION homeowner_receipt_identities_guard();

-- Backfill: p = { created_by, links: [{ homeowner_transaction_id, source_system, source_reference, payment_date, amount_cents, account_ref, basis }] }.
-- Exact: the row is a committed receipt of this amount (negative) on this date for this account. Unique: no
-- other committed receipt row of the community has the same account, amount and date without an identity.
-- A row that already has an identity, or an identity already used, is refused (never re-pointed).
CREATE OR REPLACE FUNCTION gl_record_receipt_identities(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE x jsonb; h homeowner_transactions%ROWTYPE; n integer := 0; skipped integer := 0; others integer; acct text;
BEGIN
  PERFORM set_config('trusted.gl_subledger_writer', 'on', true);
  FOR x IN SELECT * FROM jsonb_array_elements(coalesce(p->'links', '[]'::jsonb)) LOOP
    SELECT h2.* INTO h FROM homeowner_transactions h2 JOIN transaction_upload_batches b ON b.id = h2.source_batch_id AND b.status = 'committed'
     WHERE h2.id = (x->>'homeowner_transaction_id')::uuid;
    IF NOT FOUND THEN RAISE EXCEPTION 'receipt row % is not a committed owner-ledger row', x->>'homeowner_transaction_id' USING ERRCODE = 'check_violation'; END IF;
    acct := coalesce(nullif(x->>'account_ref', ''), h.vantaca_account_id);
    IF EXISTS (SELECT 1 FROM homeowner_receipt_identities WHERE homeowner_transaction_id = h.id AND source_system = x->>'source_system' AND source_reference = x->>'source_reference') THEN skipped := skipped + 1; CONTINUE; END IF;
    IF h.amount_cents >= 0 OR -h.amount_cents <> (x->>'amount_cents')::bigint OR h.transaction_date <> (x->>'payment_date')::date OR acct NOT IN (h.vantaca_account_id, coalesce(h.trusted_account_number, '')) THEN
      RAISE EXCEPTION 'receipt row % does not match the source exactly (account, amount, date)', h.id USING ERRCODE = 'check_violation';
    END IF;
    SELECT count(*) INTO others FROM homeowner_transactions o JOIN transaction_upload_batches b ON b.id = o.source_batch_id AND b.status = 'committed'
     WHERE o.community_id = h.community_id AND o.id <> h.id AND o.amount_cents = h.amount_cents AND o.transaction_date = h.transaction_date
       AND (o.vantaca_account_id = h.vantaca_account_id) AND NOT EXISTS (SELECT 1 FROM homeowner_receipt_identities i WHERE i.homeowner_transaction_id = o.id);
    IF others > 0 THEN RAISE EXCEPTION 'receipt row % is not the only candidate (% other rows with the same account, amount and date); not linked', h.id, others USING ERRCODE = 'check_violation'; END IF;
    INSERT INTO homeowner_receipt_identities (community_id, source_system, source_reference, payment_date, amount_cents, account_ref, homeowner_transaction_id, journal_entry_id, origin, evidence, created_by)
    VALUES (h.community_id, x->>'source_system', btrim(x->>'source_reference'), h.transaction_date, -h.amount_cents, acct, h.id, h.journal_entry_id, 'backfill',
            jsonb_build_object('basis', x->>'basis'), coalesce(nullif(p->>'created_by', ''), 'engine'));
    n := n + 1;
  END LOOP;
  PERFORM set_config('trusted.gl_subledger_writer', 'off', true);
  RETURN jsonb_build_object('linked', n, 'already_linked', skipped);
END $fn$;

-- ------------------------------------------------------------------ 4. the atomic posting function
-- p: { community_id, period_id, posting_date, reference, description, source_module, source_reference,
--      posted_by_user_id, notes, reverses_je_id, created_by,
--      lines:        [{ account_id, debit_cents, credit_cents, memo, property_id, vendor_id, bank_account_id, fund_id,
--                       ap_invoice_id, corrects_line_id }]   -- a non-homeowner line; an AP control line names its invoice
--      owner_items:  [{ property_id, tenure_id, amount_cents (signed: + adds to the owner's balance), txn_type, charge_category,
--                       description, due_date, reduction_source, reverses_txn_id, raw, notes, ar_charge_id, memo,
--                       homeowner_transaction_id (an existing DRAFT row this entry commits) }]
--      classifications: [{ tenure_id, property_id, debit_position, credit_position, amount_cents, memo }]
--      corrections:  [{ corrects_line_id, amount_cents (signed), memo }]   -- removes an amount a pre-engine control line carries with no detail
--      ap: { inserts: [{ table, row }], apply: [{ invoice_id, applied_cents }], updates: [{ table, id, set }] } }
CREATE OR REPLACE FUNCTION gl_jsonb_insert(p_table text, p_row jsonb) RETURNS uuid LANGUAGE plpgsql AS $fn$
DECLARE cols text; rid uuid;
BEGIN
  IF p_table NOT IN ('ap_invoices', 'ap_invoice_lines', 'ap_payments', 'ap_payment_applications', 'ap_invoice_approvals') THEN
    RAISE EXCEPTION 'the engine does not write %', p_table USING ERRCODE = 'check_violation';
  END IF;
  SELECT string_agg(quote_ident(k), ', ') INTO cols FROM jsonb_object_keys(p_row) k;
  EXECUTE format('INSERT INTO %I (%s) SELECT %s FROM jsonb_populate_record(NULL::%I, $1) RETURNING id', p_table, cols, cols, p_table) USING p_row INTO rid;
  RETURN rid;
END $fn$;

CREATE OR REPLACE FUNCTION gl_jsonb_update(p_table text, p_id uuid, p_set jsonb) RETURNS void LANGUAGE plpgsql AS $fn$
DECLARE cols text; n integer;
BEGIN
  IF p_table NOT IN ('ap_invoices', 'ap_payments') THEN RAISE EXCEPTION 'the engine does not update %', p_table USING ERRCODE = 'check_violation'; END IF;
  IF p_set ? 'id' THEN RAISE EXCEPTION 'an id is never changed' USING ERRCODE = 'check_violation'; END IF;
  SELECT string_agg(quote_ident(k), ', ') INTO cols FROM jsonb_object_keys(p_set) k;
  EXECUTE format('UPDATE %I SET (%s) = (SELECT %s FROM jsonb_populate_record(NULL::%I, $1)) WHERE id = $2', p_table, cols, cols, p_table) USING p_set, p_id;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION '% % not found', p_table, p_id USING ERRCODE = 'check_violation'; END IF;
END $fn$;

CREATE OR REPLACE FUNCTION gl_post_entry(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE
  cid uuid := (p->>'community_id')::uuid; pdate date := (p->>'posting_date')::date; who text := coalesce(nullif(p->>'created_by', ''), 'engine');
  je_id uuid; lno integer := 0; ln jsonb; it jsonb; cl jsonb; x jsonb; lid uuid; pos text; acct uuid;
  dr bigint := 0; cr bigint := 0; amt bigint; t ownership_tenures%ROWTYPE; due bigint; notdue bigint; former boolean;
  rec_pos text; pre_pos text; rec_acct uuid; pre_acct uuid; part_rec bigint; part_pre bigint; d date;
  batch_id uuid; mc uuid; hidx integer := 0; hid uuid; prop properties%ROWTYPE; contact uuid; v_type text; v_raw jsonb;
  out_lines jsonb := '[]'::jsonb; owner_rows jsonb := '[]'::jsonb; remaining bigint; ap_inv uuid; committed_batches uuid[] := '{}'; stray uuid;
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
          0, 0, nullif(p->>'reverses_je_id', '')::uuid, 'draft', nullif(p->>'posted_by_user_id', '')::uuid, nullif(p->>'notes', ''))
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
      committed_batches := committed_batches || (SELECT source_batch_id FROM homeowner_transactions WHERE id = hid);
      UPDATE transaction_upload_batches SET status = 'committed', committed_at = now() WHERE id = (SELECT source_batch_id FROM homeowner_transactions WHERE id = hid) AND status = 'draft';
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

-- Void a posted entry: a reversal dated p_date (lines and subsidiary detail mirrored, owner-ledger rows offset
-- with reverses_txn_id), and the original marked voided naming it. One transaction.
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
                                      ar_charge_id, ap_invoice_id, corrects_line_id, amount_cents, evidence, created_by)
    VALUES (gd.community_id, rid, (map->>gd.journal_entry_line_id::text)::uuid, gd.account_id, gd.position, CASE WHEN gd.kind = 'unsupported_correction' THEN gd.kind ELSE 'reversal' END,
            gd.tenure_id, gd.property_id, coalesce((hmap->>gd.homeowner_transaction_id::text)::uuid, gd.homeowner_transaction_id), gd.ar_charge_id, gd.ap_invoice_id, gd.corrects_line_id,
            -gd.amount_cents, jsonb_build_object('reverses_detail_id', gd.id), p_created_by);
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

-- An EXISTING control line (posted before this engine) whose owner detail is missing gets its owner-ledger row:
-- the GL is already right, the subsidiary ledger was not. Only the line's unsupported remainder, same sign.
-- p: { journal_entry_line_id, property_id, tenure_id, amount_cents (signed, = the GL effect), txn_type, charge_category,
--      description, transaction_date, ar_charge_id, raw, created_by, evidence }
CREATE OR REPLACE FUNCTION gl_attach_owner_row(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE l journal_entry_lines%ROWTYPE; j journal_entries%ROWTYPE; pos text; remaining bigint; amt bigint := (p->>'amount_cents')::bigint; t ownership_tenures%ROWTYPE;
  prop properties%ROWTYPE; batch_id uuid; mc uuid; hid uuid; contact uuid; tdate date;
BEGIN
  SELECT * INTO l FROM journal_entry_lines WHERE id = (p->>'journal_entry_line_id')::uuid;
  IF NOT FOUND THEN RAISE EXCEPTION 'line not found' USING ERRCODE = 'check_violation'; END IF;
  SELECT * INTO j FROM journal_entries WHERE id = l.journal_entry_id;
  IF NOT (j.status = 'posted' OR (j.status = 'voided' AND j.void_reversal_je_id IS NOT NULL)) THEN RAISE EXCEPTION '% does not count in the GL', j.reference USING ERRCODE = 'check_violation'; END IF;
  pos := gl_control_position(l.account_id);
  IF pos IS NULL OR pos = 'payable' THEN RAISE EXCEPTION 'the line is not on a homeowner control account' USING ERRCODE = 'check_violation'; END IF;
  remaining := (l.debit_cents - l.credit_cents) - coalesce((SELECT sum(amount_cents) FROM gl_subledger_details WHERE journal_entry_line_id = l.id), 0)
             + coalesce((SELECT sum(amount_cents) FROM gl_subledger_details WHERE corrects_line_id = l.id AND kind = 'unsupported_correction'), 0);
  IF amt IS NULL OR amt = 0 OR sign(amt) <> sign(remaining) OR abs(amt) > abs(remaining) THEN
    RAISE EXCEPTION '% carries % cents without owner detail; % cents cannot be attached to it', j.reference, remaining, amt USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO prop FROM properties WHERE id = (p->>'property_id')::uuid AND community_id = j.community_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'the property is not in this community' USING ERRCODE = 'check_violation'; END IF;
  tdate := coalesce(nullif(p->>'transaction_date', '')::date, j.posting_date);
  SELECT * INTO t FROM ownership_tenures WHERE id = coalesce(nullif(p->>'tenure_id', '')::uuid, gl_owner_tenure(prop.id, tdate)) AND property_id = prop.id;
  IF NOT FOUND THEN RAISE EXCEPTION 'no owner account for the property on %', tdate USING ERRCODE = 'check_violation'; END IF;
  IF length(coalesce(p->'evidence'->>'basis', '')) < 10 THEN RAISE EXCEPTION 'the evidence (why the owner ledger is missing this row) is required' USING ERRCODE = 'check_violation'; END IF;
  PERFORM set_config('trusted.gl_subledger_writer', 'on', true);
  SELECT management_company_id INTO mc FROM communities WHERE id = j.community_id;
  INSERT INTO transaction_upload_batches (management_company_id, community_id, period_label, as_of_date, source_format, status, row_count, account_count,
                                          total_charges_cents, total_payments_cents, min_transaction_date, max_transaction_date, uploaded_by, committed_at, notes)
  VALUES (mc, j.community_id, left('Owner detail for ' || j.reference, 60), tdate, 'manual', 'committed', 1, 1, greatest(amt, 0), greatest(-amt, 0), tdate, tdate,
          'gl_attach_owner_row', now(), 'Owner-ledger row for ' || j.reference || ' (already in the GL)')
  RETURNING id INTO batch_id;
  SELECT contact_id INTO contact FROM property_ownerships WHERE tenure_id = t.id ORDER BY is_primary DESC, start_date, id LIMIT 1;
  INSERT INTO homeowner_transactions (source_batch_id, source_row_index, community_id, vantaca_account_id, trusted_account_number, property_id, contact_id, tenure_id,
                                      transaction_date, description, txn_type, charge_category, amount_cents, reduction_source, is_operator_override, raw_row_jsonb,
                                      journal_entry_id, journal_entry_line_id)
  VALUES (batch_id, 0, j.community_id, coalesce(t.vantaca_account_id, prop.trusted_account_number, prop.id::text), prop.trusted_account_number, prop.id, contact, t.id, tdate,
          coalesce(nullif(p->>'description', ''), j.description, 'Owner-ledger row for ' || j.reference), coalesce(nullif(p->>'txn_type', ''), CASE WHEN amt > 0 THEN 'charge' ELSE 'payment' END), nullif(p->>'charge_category', ''), amt,
          CASE WHEN amt < 0 THEN coalesce(nullif(p->>'reduction_source', ''), 'cash_payment') END, true,
          coalesce(p->'raw', '{}'::jsonb) || jsonb_build_object('source', 'gl_attach_owner_row', 'journal_entry_id', j.id, 'journal_entry_reference', j.reference, 'ledger_only', true),
          j.id, l.id)
  RETURNING id INTO hid;
  INSERT INTO gl_subledger_details (community_id, journal_entry_id, journal_entry_line_id, account_id, position, kind, tenure_id, property_id, homeowner_transaction_id, ar_charge_id, amount_cents, evidence, created_by)
  VALUES (j.community_id, j.id, l.id, l.account_id, pos, 'attached', t.id, prop.id, hid, nullif(p->>'ar_charge_id', '')::uuid, amt, p->'evidence', coalesce(nullif(p->>'created_by', ''), 'engine'));
  IF nullif(p->>'ar_charge_id', '') IS NOT NULL THEN UPDATE ar_charges SET ledger_txn_id = hid WHERE id = (p->>'ar_charge_id')::uuid AND ledger_txn_id IS NULL; END IF;
  PERFORM set_config('trusted.gl_subledger_writer', 'off', true);
  RETURN jsonb_build_object('homeowner_transaction_id', hid, 'batch_id', batch_id, 'tenure_id', t.id, 'position', pos);
END $fn$;

-- Record the owner detail of lines posted before this engine (history). Never changes a posted entry or an
-- owner-ledger row. Each link names an existing committed owner row (a conversion lump is supported by the
-- conversion rows it summarizes), or, for a reversal of a line that never had owner detail, the line it
-- reverses (kind unsupported_correction: the pair carries no owner amount). Bounds, checked when the call
-- ends: a line's detail stays between zero and the line (in its direction); an owner row is never linked
-- beyond its own amount. Idempotent: the same link again is skipped.
-- p: { created_by, links: [{ journal_entry_line_id, homeowner_transaction_id | corrects_line_id, tenure_id, amount_cents, kind, basis }] }
CREATE OR REPLACE FUNCTION gl_record_history_links(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE x jsonb; l journal_entry_lines%ROWTYPE; j journal_entries%ROWTYPE; h homeowner_transactions%ROWTYPE; o journal_entry_lines%ROWTYPE; oj journal_entries%ROWTYPE;
  pos text; n integer := 0; skipped integer := 0; touched uuid[] := '{}'; rows_touched uuid[] := '{}'; bad record; amt bigint;
BEGIN
  PERFORM set_config('trusted.gl_subledger_writer', 'on', true);
  FOR x IN SELECT * FROM jsonb_array_elements(coalesce(p->'links', '[]'::jsonb)) LOOP
    IF (x->>'kind') NOT IN ('history_link', 'conversion_support', 'unsupported_correction') THEN RAISE EXCEPTION 'a history link is history_link, conversion_support or unsupported_correction' USING ERRCODE = 'check_violation'; END IF;
    amt := (x->>'amount_cents')::bigint;
    IF amt IS NULL OR amt = 0 THEN RAISE EXCEPTION 'a link needs an amount' USING ERRCODE = 'check_violation'; END IF;
    SELECT * INTO l FROM journal_entry_lines WHERE id = (x->>'journal_entry_line_id')::uuid;
    IF NOT FOUND THEN RAISE EXCEPTION 'line % not found', x->>'journal_entry_line_id' USING ERRCODE = 'check_violation'; END IF;
    SELECT * INTO j FROM journal_entries WHERE id = l.journal_entry_id;
    IF NOT (j.status = 'posted' OR (j.status = 'voided' AND j.void_reversal_je_id IS NOT NULL)) THEN RAISE EXCEPTION '% does not count in the GL', j.reference USING ERRCODE = 'check_violation'; END IF;
    pos := gl_control_position(l.account_id);
    IF pos IS NULL OR pos = 'payable' THEN RAISE EXCEPTION 'line % is not on a homeowner control account', l.id USING ERRCODE = 'check_violation'; END IF;
    IF (x->>'kind') = 'unsupported_correction' THEN
      SELECT * INTO o FROM journal_entry_lines WHERE id = (x->>'corrects_line_id')::uuid;
      SELECT * INTO oj FROM journal_entries WHERE id = o.journal_entry_id;
      IF o.id IS NULL OR j.reverses_je_id IS DISTINCT FROM oj.id OR o.account_id <> l.account_id OR amt <> -(o.debit_cents - o.credit_cents) OR amt <> (l.debit_cents - l.credit_cents) THEN
        RAISE EXCEPTION 'an unsupported correction is a reversal line that mirrors the line it reverses' USING ERRCODE = 'check_violation';
      END IF;
      IF EXISTS (SELECT 1 FROM gl_subledger_details WHERE journal_entry_line_id = l.id) OR EXISTS (SELECT 1 FROM gl_subledger_details WHERE journal_entry_line_id = o.id) THEN skipped := skipped + 1; CONTINUE; END IF;
      INSERT INTO gl_subledger_details (community_id, journal_entry_id, journal_entry_line_id, account_id, position, kind, corrects_line_id, property_id, amount_cents, evidence, created_by)
      VALUES (j.community_id, j.id, l.id, l.account_id, pos, 'unsupported_correction', o.id, l.property_id, amt, jsonb_build_object('basis', x->>'basis'), coalesce(nullif(p->>'created_by', ''), 'engine'));
      n := n + 1; CONTINUE;
    END IF;
    SELECT h2.* INTO h FROM homeowner_transactions h2 JOIN transaction_upload_batches b ON b.id = h2.source_batch_id AND b.status = 'committed'
     WHERE h2.id = (x->>'homeowner_transaction_id')::uuid AND h2.community_id = j.community_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'owner row % is not a committed row of this community', x->>'homeowner_transaction_id' USING ERRCODE = 'check_violation'; END IF;
    IF EXISTS (SELECT 1 FROM gl_subledger_details WHERE homeowner_transaction_id = h.id AND journal_entry_line_id = l.id) THEN skipped := skipped + 1; CONTINUE; END IF;
    IF (x->>'kind') = 'history_link' AND sign(amt) <> sign(l.debit_cents - l.credit_cents) THEN RAISE EXCEPTION 'a history link has its line''s direction' USING ERRCODE = 'check_violation'; END IF;
    IF sign(amt) <> sign(h.amount_cents) THEN RAISE EXCEPTION 'a link has its owner row''s direction' USING ERRCODE = 'check_violation'; END IF;
    INSERT INTO gl_subledger_details (community_id, journal_entry_id, journal_entry_line_id, account_id, position, kind, tenure_id, property_id, homeowner_transaction_id, amount_cents, evidence, created_by)
    VALUES (j.community_id, j.id, l.id, l.account_id, pos, x->>'kind', coalesce(nullif(x->>'tenure_id', '')::uuid, h.tenure_id), h.property_id, h.id, amt,
            jsonb_build_object('basis', x->>'basis'), coalesce(nullif(p->>'created_by', ''), 'engine'));
    touched := touched || l.id; rows_touched := rows_touched || h.id;
    n := n + 1;
  END LOOP;
  -- bounds, once every link of the call is in
  SELECT l2.id, j2.reference INTO bad FROM journal_entry_lines l2 JOIN journal_entries j2 ON j2.id = l2.journal_entry_id
   WHERE l2.id = ANY (touched)
     AND (coalesce((SELECT sum(amount_cents) FROM gl_subledger_details g WHERE g.journal_entry_line_id = l2.id), 0) * sign(l2.debit_cents - l2.credit_cents) < 0
          OR abs(coalesce((SELECT sum(amount_cents) FROM gl_subledger_details g WHERE g.journal_entry_line_id = l2.id), 0)) > abs(l2.debit_cents - l2.credit_cents))
   LIMIT 1;
  IF FOUND THEN RAISE EXCEPTION 'the links would exceed line % of %', bad.id, bad.reference USING ERRCODE = 'check_violation'; END IF;
  SELECT h3.id INTO bad FROM homeowner_transactions h3
   WHERE h3.id = ANY (rows_touched)
     AND abs(coalesce((SELECT sum(amount_cents) FROM gl_subledger_details g WHERE g.homeowner_transaction_id = h3.id AND g.kind IN ('history_link', 'conversion_support', 'attached', 'owner_activity')), 0)) > abs(h3.amount_cents)
   LIMIT 1;
  IF FOUND THEN RAISE EXCEPTION 'owner row % would be linked beyond its own amount', bad.id USING ERRCODE = 'check_violation'; END IF;
  PERFORM set_config('trusted.gl_subledger_writer', 'off', true);
  RETURN jsonb_build_object('linked', n, 'already_linked', skipped);
END $fn$;

-- ------------------------------------------------------------------ 6. the control check (observe here; enforce in 600)
-- TG_ARGV[0] = 'observe' records the write; 'enforce' refuses it. Writes made inside the engine
-- (trusted.gl_subledger_writer = 'on', set only by the SECURITY DEFINER functions above) pass. Neither
-- service_role nor standing authority sets the flag: no API path can.
-- SECURITY DEFINER so that row security on the registry can never hide a control account from the check.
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
       AND ((TG_OP = 'UPDATE' AND NEW.status IS DISTINCT FROM OLD.status AND 'committed' IN (NEW.status, OLD.status))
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

DROP TRIGGER IF EXISTS trg_gl_control_jel ON journal_entry_lines;
CREATE TRIGGER trg_gl_control_jel AFTER INSERT ON journal_entry_lines FOR EACH ROW EXECUTE FUNCTION gl_control_guard('observe');
DROP TRIGGER IF EXISTS trg_gl_control_je ON journal_entries;
CREATE TRIGGER trg_gl_control_je AFTER UPDATE OF status ON journal_entries FOR EACH ROW EXECUTE FUNCTION gl_control_guard('observe');
DROP TRIGGER IF EXISTS trg_gl_control_ht ON homeowner_transactions;
CREATE TRIGGER trg_gl_control_ht AFTER INSERT OR UPDATE OR DELETE ON homeowner_transactions FOR EACH ROW EXECUTE FUNCTION gl_control_guard('observe');
DROP TRIGGER IF EXISTS trg_gl_control_tub ON transaction_upload_batches;
CREATE TRIGGER trg_gl_control_tub AFTER INSERT OR UPDATE OR DELETE ON transaction_upload_batches FOR EACH ROW EXECUTE FUNCTION gl_control_guard('observe');
DROP TRIGGER IF EXISTS trg_gl_control_arc ON ar_charges;
CREATE TRIGGER trg_gl_control_arc AFTER INSERT OR UPDATE OR DELETE ON ar_charges FOR EACH ROW EXECUTE FUNCTION gl_control_guard('observe');
DROP TRIGGER IF EXISTS trg_gl_control_api ON ap_invoices;
CREATE TRIGGER trg_gl_control_api AFTER INSERT OR UPDATE OR DELETE ON ap_invoices FOR EACH ROW EXECUTE FUNCTION gl_control_guard('observe');

-- ------------------------------------------------------------------ grants
ALTER TABLE gl_control_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE gl_subledger_details ENABLE ROW LEVEL SECURITY;
ALTER TABLE gl_control_observations ENABLE ROW LEVEL SECURITY;
ALTER TABLE homeowner_receipt_identities ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON homeowner_receipt_identities FROM PUBLIC, anon, authenticated;
GRANT SELECT ON homeowner_receipt_identities TO service_role;
REVOKE ALL ON gl_control_accounts, gl_subledger_details, gl_control_observations FROM PUBLIC, anon, authenticated;
GRANT SELECT ON gl_control_accounts, gl_subledger_details, gl_control_observations TO service_role;
REVOKE ALL ON FUNCTION gl_post_entry(jsonb), gl_void_entry(uuid, text, date, uuid, text, uuid, text), gl_attach_owner_row(jsonb), gl_record_history_links(jsonb),
  gl_control_register(uuid), gl_jsonb_insert(text, jsonb), gl_jsonb_update(text, uuid, jsonb), gl_record_receipt_identities(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION gl_record_receipt_identities(jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION gl_post_entry(jsonb), gl_void_entry(uuid, text, date, uuid, text, uuid, text), gl_attach_owner_row(jsonb), gl_record_history_links(jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION gl_owner_position(uuid, date), gl_owner_tenure(uuid, date), gl_row_owner(uuid, uuid, date), gl_control_position(uuid), gl_control_account(uuid, text) TO service_role;

COMMIT;
