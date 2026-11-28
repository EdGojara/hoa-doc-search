-- ============================================================================
-- 590_owner_authorized_check_record_and_autodraft.sql  (Ed 2026-11-28)
-- ----------------------------------------------------------------------------
-- Owner authorization for recording an ORDINARY (single-account) scanned check.
--
-- A teammate given a normal "process this payment" request could register the
-- check in Check Receipts but had no authorized path to finish: recording a
-- single-account check is the staff-only Record button, and the owner scope
-- check_receipt_allocations (migration 584) accepts only split allocations.
-- This adds the sibling scope check_receipt_records:
--
--   * owner_authorization_request_check_records(...)  builds the items from the
--     database (each receipt must be 'matched' to one owner account with no
--     prepared split allocation) with a fingerprint of exactly what the owner sees
--   * check_receipt_record_sha256(receipt)            that fingerprint, recomputed at
--     execution; a receipt that changed after the request is not recorded
--
-- The executor (lib/authorization/check_records.js) records each check through the
-- SAME function the staff Record button calls (lib/payments/check_receipts
-- recordReceipt -> post_check_receipt_payment), which re-runs every duplicate
-- check at execution. Recording never deposits or moves money.
--
-- And the sibling scope ap_autodraft_records: recording a CLEARED automatic (ACH) draft against
-- its Payables bill (the staff "Record autodraft" / mark-paid step), executed by Emma through the
-- same ap_engine.recordPayment (lib/authorization/ap_autodrafts.js):
--
--   * owner_authorization_request_ap_autodrafts(...)  each item = bill + the bank line showing the
--     draft cleared: the bill is an automatic draft, accrued (posted), open for exactly the bank debit
--   * ap_autodraft_sha256(bill, bank line)             recomputed at execution
--
-- The scope CHECK is EXTENDED in place (the current list is read from the live
-- constraint and this scope appended), so applying it before or after another
-- migration that adds a scope never drops one.
-- Code degrades safely before this is applied: the request RPC is missing, so the
-- teammate reports the work as blocked on the staff Record step instead.
-- ============================================================================
BEGIN;

DO $$
DECLARE def text; list text;
BEGIN
  SELECT pg_get_constraintdef(c.oid) INTO def FROM pg_constraint c
   WHERE c.conrelid = 'owner_authorizations'::regclass AND c.conname = 'owner_authorizations_scope_check';
  IF def IS NULL THEN RAISE EXCEPTION 'owner_authorizations_scope_check not found'; END IF;
  -- def looks like: CHECK ((scope = ANY (ARRAY['a'::text, 'b'::text])))
  list := substring(def FROM 'ARRAY\[(.*)\]');
  IF list IS NULL THEN RAISE EXCEPTION 'unexpected scope constraint shape: %', def; END IF;
  EXECUTE 'ALTER TABLE owner_authorizations DROP CONSTRAINT owner_authorizations_scope_check';
  IF position('check_receipt_records' IN def) = 0 THEN list := list || ', ''check_receipt_records''::text'; END IF;
  IF position('ap_autodraft_records' IN def) = 0 THEN list := list || ', ''ap_autodraft_records''::text'; END IF;
  EXECUTE format('ALTER TABLE owner_authorizations ADD CONSTRAINT owner_authorizations_scope_check CHECK (scope = ANY (ARRAY[%s]))', list);
END $$;

-- What the owner authorizes: this receipt, this amount, this owner account, this check, as matched.
CREATE OR REPLACE FUNCTION check_receipt_record_sha256(p_receipt_id uuid)
RETURNS text LANGUAGE sql STABLE AS $$
  SELECT conversion_sha256_jsonb(jsonb_build_object('id', r.id::text, 'amount_cents', r.amount_cents, 'property_id', r.property_id::text, 'tenure_id', r.tenure_id::text,
    'check_number', r.check_number, 'check_date', r.check_date, 'status', r.status, 'override_note', r.override_note))
  FROM homeowner_check_receipts r WHERE r.id = p_receipt_id;
$$;

-- p_receipts = [uuid, ...]; p_treatments = { "<receipt id>": "how it applies, in words" } (optional).
CREATE OR REPLACE FUNCTION owner_authorization_request_check_records(p_subject text, p_summary text, p_receipts jsonb, p_owner_email text, p_requested_by text, p_hours integer DEFAULT 72, p_treatments jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb LANGUAGE plpgsql AS $fn$
DECLARE x text; rc homeowner_check_receipts%ROWTYPE; items jsonb := '[]'::jsonb; n int := 0; new_id uuid;
BEGIN
  IF p_hours IS NULL OR p_hours < 1 OR p_hours > 168 THEN RAISE EXCEPTION 'an authorization request expires within 1 to 168 hours' USING ERRCODE = 'check_violation'; END IF;
  IF length(btrim(coalesce(p_owner_email, ''))) < 3 THEN RAISE EXCEPTION 'the owner email is required' USING ERRCODE = 'check_violation'; END IF;
  IF p_receipts IS NULL OR jsonb_typeof(p_receipts) <> 'array' OR jsonb_array_length(p_receipts) = 0 OR jsonb_array_length(p_receipts) > 50 THEN RAISE EXCEPTION 'list 1 to 50 checks' USING ERRCODE = 'check_violation'; END IF;
  FOR x IN SELECT * FROM jsonb_array_elements_text(p_receipts) LOOP
    n := n + 1;
    SELECT * INTO rc FROM homeowner_check_receipts WHERE id = x::uuid;
    IF NOT FOUND OR rc.status <> 'matched' OR rc.property_id IS NULL OR rc.tenure_id IS NULL THEN RAISE EXCEPTION 'check %: not a receipt matched to one owner account', n USING ERRCODE = 'check_violation'; END IF;
    IF EXISTS (SELECT 1 FROM homeowner_check_receipt_allocations WHERE receipt_id = rc.id AND status = 'prepared') THEN
      RAISE EXCEPTION 'check %: it has a split allocation; request it as a check allocation', n USING ERRCODE = 'check_violation'; END IF;
    items := items || jsonb_build_array(jsonb_build_object('n', n, 'object_type', 'check_receipt', 'receipt_id', rc.id::text, 'community_id', rc.community_id::text,
      'property_id', rc.property_id::text, 'check_number', rc.check_number, 'amount_cents', rc.amount_cents, 'payer_name', rc.payer_name,
      'treatment', coalesce(p_treatments->>(rc.id::text), null), 'fingerprint', check_receipt_record_sha256(rc.id)));
  END LOOP;
  IF (SELECT count(DISTINCT y->>'receipt_id') FROM jsonb_array_elements(items) y) <> n THEN RAISE EXCEPTION 'a check is listed twice' USING ERRCODE = 'check_violation'; END IF;
  INSERT INTO owner_authorizations (scope, subject, summary, items, items_sha256, owner_email, requested_by, expires_at, coordinator, sensitivity_tier)
  VALUES ('check_receipt_records', btrim(p_subject), p_summary, items, conversion_sha256_jsonb(items), lower(btrim(p_owner_email)), p_requested_by,
    now() + make_interval(hours => p_hours), 'ai-team:amanda', 1)
  RETURNING id INTO new_id;
  RETURN jsonb_build_object('id', new_id, 'items', items, 'items_sha256', conversion_sha256_jsonb(items));
END $fn$;

-- What the owner authorizes for a cleared automatic draft: this bill as it stands, this bank line.
CREATE OR REPLACE FUNCTION ap_autodraft_sha256(p_invoice_id uuid, p_bank_transaction_id uuid)
RETURNS text LANGUAGE sql STABLE AS $$
  SELECT conversion_sha256_jsonb(jsonb_build_object('invoice_id', i.id::text, 'total_cents', i.total_cents, 'amount_paid_cents', i.amount_paid_cents, 'status', i.status,
    'is_ach_autopay', i.is_ach_autopay, 'posting_journal_entry_id', i.posting_journal_entry_id::text, 'bank_transaction_id', t.id::text, 'bank_amount_cents', t.amount_cents, 'bank_date', t.posting_date))
  FROM ap_invoices i, bank_statement_transactions t WHERE i.id = p_invoice_id AND t.id = p_bank_transaction_id;
$$;

-- p_items = [{ "invoice_id": uuid, "bank_transaction_id": uuid }, ...]
CREATE OR REPLACE FUNCTION owner_authorization_request_ap_autodrafts(p_subject text, p_summary text, p_items jsonb, p_owner_email text, p_requested_by text, p_hours integer DEFAULT 72)
RETURNS jsonb LANGUAGE plpgsql AS $fn$
DECLARE it jsonb; inv ap_invoices%ROWTYPE; tx bank_statement_transactions%ROWTYPE; imp bank_statement_imports%ROWTYPE; items jsonb := '[]'::jsonb; n int := 0; new_id uuid; owed bigint;
BEGIN
  IF p_hours IS NULL OR p_hours < 1 OR p_hours > 168 THEN RAISE EXCEPTION 'an authorization request expires within 1 to 168 hours' USING ERRCODE = 'check_violation'; END IF;
  IF length(btrim(coalesce(p_owner_email, ''))) < 3 THEN RAISE EXCEPTION 'the owner email is required' USING ERRCODE = 'check_violation'; END IF;
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 OR jsonb_array_length(p_items) > 50 THEN RAISE EXCEPTION 'list 1 to 50 drafts' USING ERRCODE = 'check_violation'; END IF;
  FOR it IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    n := n + 1;
    SELECT * INTO inv FROM ap_invoices WHERE id = (it->>'invoice_id')::uuid;
    IF NOT FOUND OR inv.is_ach_autopay IS DISTINCT FROM true OR inv.posting_journal_entry_id IS NULL OR inv.status IN ('voided', 'paid') THEN
      RAISE EXCEPTION 'draft %: not an accrued, open automatic-draft bill', n USING ERRCODE = 'check_violation'; END IF;
    SELECT * INTO tx FROM bank_statement_transactions WHERE id = (it->>'bank_transaction_id')::uuid;
    IF NOT FOUND THEN RAISE EXCEPTION 'draft %: bank line not found', n USING ERRCODE = 'check_violation'; END IF;
    SELECT * INTO imp FROM bank_statement_imports WHERE id = tx.bank_statement_import_id;
    IF imp.community_id <> inv.community_id OR imp.status <> 'completed' THEN RAISE EXCEPTION 'draft %: the bank line is not on this association''s active statement', n USING ERRCODE = 'check_violation'; END IF;
    owed := coalesce(inv.total_cents, 0) - coalesce(inv.amount_paid_cents, 0);
    IF owed <= 0 OR tx.amount_cents <> -owed THEN RAISE EXCEPTION 'draft %: the bank debit does not equal the open amount', n USING ERRCODE = 'check_violation'; END IF;
    items := items || jsonb_build_array(jsonb_build_object('n', n, 'object_type', 'ap_invoice', 'invoice_id', inv.id::text, 'community_id', inv.community_id::text, 'vendor_id', inv.vendor_id::text,
      'vendor_invoice_number', inv.vendor_invoice_number, 'amount_cents', owed, 'bank_transaction_id', tx.id::text, 'posting_date', tx.posting_date, 'fingerprint', ap_autodraft_sha256(inv.id, tx.id)));
  END LOOP;
  IF (SELECT count(DISTINCT y->>'invoice_id') FROM jsonb_array_elements(items) y) <> n THEN RAISE EXCEPTION 'a bill is listed twice' USING ERRCODE = 'check_violation'; END IF;
  INSERT INTO owner_authorizations (scope, subject, summary, items, items_sha256, owner_email, requested_by, expires_at, coordinator, sensitivity_tier)
  VALUES ('ap_autodraft_records', btrim(p_subject), p_summary, items, conversion_sha256_jsonb(items), lower(btrim(p_owner_email)), p_requested_by,
    now() + make_interval(hours => p_hours), 'ai-team:amanda', 1)
  RETURNING id INTO new_id;
  RETURN jsonb_build_object('id', new_id, 'items', items, 'items_sha256', conversion_sha256_jsonb(items));
END $fn$;

REVOKE ALL ON FUNCTION ap_autodraft_sha256(uuid, uuid), owner_authorization_request_ap_autodrafts(text, text, jsonb, text, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION ap_autodraft_sha256(uuid, uuid), owner_authorization_request_ap_autodrafts(text, text, jsonb, text, text, integer) TO service_role;

REVOKE ALL ON FUNCTION check_receipt_record_sha256(uuid), owner_authorization_request_check_records(text, text, jsonb, text, text, integer, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION check_receipt_record_sha256(uuid), owner_authorization_request_check_records(text, text, jsonb, text, text, integer, jsonb) TO service_role;


-- Physical homeowner checks (Ed 2026-11-28, the standard workflow for every association): a check is
-- RECORDED when it is received, not when it is deposited: Dr Undeposited Funds; Cr Accounts Receivable for
-- what applies to open charges; Cr Prepaid Assessments for what is unapplied (a prepayment). The deposit
-- later moves it Dr Operating Cash / Cr Undeposited Funds (the existing Check Receipts deposit path).
-- This adds the account role 'prepaid_assessments' (lib/payments/check_receipts recordReceipt reads it;
-- without it the whole check credits Accounts Receivable, as before) and maps each association's
-- prepaid-assessment liability account to it. Role CHECK extended in place, like the scope above.
DO $$
DECLARE def text; list text;
BEGIN
  SELECT pg_get_constraintdef(c.oid) INTO def FROM pg_constraint c
   WHERE c.conrelid = 'community_account_roles'::regclass AND c.conname = 'community_account_roles_role_check';
  IF def IS NULL THEN RAISE EXCEPTION 'community_account_roles_role_check not found'; END IF;
  IF position('prepaid_assessments' IN def) > 0 THEN RETURN; END IF;
  list := substring(def FROM 'ARRAY\[(.*)\]');
  IF list IS NULL THEN RAISE EXCEPTION 'unexpected role constraint shape: %', def; END IF;
  EXECUTE 'ALTER TABLE community_account_roles DROP CONSTRAINT community_account_roles_role_check';
  EXECUTE format('ALTER TABLE community_account_roles ADD CONSTRAINT community_account_roles_role_check CHECK (role = ANY (ARRAY[%s, %L::text]))', list, 'prepaid_assessments');
END $$;

INSERT INTO community_account_roles (community_id, role, account_id, updated_by)
SELECT DISTINCT ON (a.community_id) a.community_id, 'prepaid_assessments', a.id, 'migration 590'
  FROM chart_of_accounts a
 WHERE a.account_name ILIKE '%prepaid%assess%' AND a.is_active AND NOT a.is_summary AND a.account_type = 'liability' AND a.normal_balance = 'credit'
 ORDER BY a.community_id, (a.account_number = '2400') DESC, a.account_number
ON CONFLICT (community_id, role) DO NOTHING;

COMMIT;
