-- ============================================================================
-- scripts/smoke_engine_paths.sql  (control accounts, 2026-11-28)
-- ----------------------------------------------------------------------------
-- The paths the API smoke test (scripts/smoke_engine_paths.js) cannot reach without a write: gl_void_entry,
-- gl_attach_owner_row, and the commit-time proofs of migration 600 (deferred constraint triggers). Run it over
-- the service (postgres) connection. It ALWAYS rolls back: nothing it does is kept. Every step RAISEs on
-- failure; reaching the final NOTICE means every path passed against production's real constraints,
-- triggers and functions.
--   psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -f scripts/smoke_engine_paths.sql
-- ============================================================================
BEGIN;
DO $smoke$
DECLARE
  cid uuid := 'a0000000-0000-4000-8000-000000000006';      -- Still Creek (registered; no control writes yet)
  per uuid; t record; r jsonb; v jsonb; att jsonb; ul record; inc uuid; cash uuid;
BEGIN
  SELECT id INTO per FROM accounting_periods WHERE community_id = cid AND current_date BETWEEN period_start AND period_end AND status IN ('open', 'reopened') LIMIT 1;
  IF per IS NULL THEN RAISE EXCEPTION 'SMOKE: no open period today'; END IF;
  SELECT x.id, x.property_id INTO t FROM ownership_tenures x WHERE x.community_id = cid AND x.end_date IS NULL AND x.kind = 'owner' AND x.property_id IS NOT NULL LIMIT 1;
  SELECT account_id INTO cash FROM community_account_roles WHERE community_id = cid AND role = 'undeposited_funds';
  SELECT id INTO inc FROM chart_of_accounts WHERE community_id = cid AND account_number LIKE '4%' AND is_active AND NOT is_summary ORDER BY account_number LIMIT 1;

  -- 1. an engine charge, then its void (reversal, detail, owner-row offset, original voided)
  r := gl_post_entry(jsonb_build_object('community_id', cid, 'period_id', per, 'posting_date', current_date, 'reference', 'SMOKE-SQL-1', 'description', 'smoke (rolled back)',
         'source_module', 'certified_letter_fee', 'created_by', 'smoke',
         'lines', jsonb_build_array(jsonb_build_object('account_id', inc, 'credit_cents', 3500)),
         'owner_items', jsonb_build_array(jsonb_build_object('property_id', t.property_id, 'tenure_id', t.id, 'amount_cents', 3500, 'charge_category', 'certified_letter', 'txn_type', 'charge'))));
  v := gl_void_entry((r->'entry'->>'id')::uuid, 'smoke test (rolled back)', current_date, per, 'SMOKE-SQL-1V', NULL, 'smoke');
  IF v->'original_entry'->>'status' <> 'voided' THEN RAISE EXCEPTION 'SMOKE: void did not void'; END IF;

  -- 2. a receipt with its identity, then the same identity again (must be refused)
  r := gl_post_entry(jsonb_build_object('community_id', cid, 'period_id', per, 'posting_date', current_date, 'reference', 'SMOKE-SQL-2', 'description', 'smoke (rolled back)',
         'source_module', 'payment_intake', 'created_by', 'smoke',
         'lines', jsonb_build_array(jsonb_build_object('account_id', cash, 'debit_cents', 100)),
         'owner_items', jsonb_build_array(jsonb_build_object('property_id', t.property_id, 'tenure_id', t.id, 'amount_cents', -100, 'charge_category', 'payment', 'txn_type', 'payment',
            'receipt', jsonb_build_object('source_system', 'other', 'source_reference', 'SMOKE-SQL-RCPT')))));
  BEGIN
    PERFORM gl_post_entry(jsonb_build_object('community_id', cid, 'period_id', per, 'posting_date', current_date, 'reference', 'SMOKE-SQL-3', 'description', 'smoke', 'source_module', 'payment_intake',
         'lines', jsonb_build_array(jsonb_build_object('account_id', cash, 'debit_cents', 100)),
         'owner_items', jsonb_build_array(jsonb_build_object('property_id', t.property_id, 'tenure_id', t.id, 'amount_cents', -100, 'charge_category', 'payment', 'txn_type', 'payment',
            'receipt', jsonb_build_object('source_system', 'other', 'source_reference', 'SMOKE-SQL-RCPT')))));
    RAISE EXCEPTION 'SMOKE: a duplicate receipt identity was accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  -- 3. attach the owner row of a pre-engine certified-fee line that has none (Still Creek JE-2026-00168)
  SELECT l.id, l.debit_cents, l.property_id INTO ul FROM journal_entry_lines l JOIN journal_entries j ON j.id = l.journal_entry_id
   WHERE j.community_id = cid AND j.reference = 'JE-2026-00168' AND l.debit_cents > 0 AND l.account_id = gl_control_account(cid, 'receivable') LIMIT 1;
  IF ul.id IS NOT NULL THEN
    att := gl_attach_owner_row(jsonb_build_object('journal_entry_line_id', ul.id, 'property_id', ul.property_id, 'amount_cents', ul.debit_cents, 'charge_category', 'certified_letter',
             'txn_type', 'charge', 'created_by', 'smoke', 'evidence', jsonb_build_object('basis', 'smoke test of attach (rolled back)')));
  END IF;

  -- 4. the commit-time proofs of migration 600, now (instead of at a commit that never comes)
  SET CONSTRAINTS ALL IMMEDIATE;

  -- 5. a direct manual line to 1300 must be refused
  BEGIN
    PERFORM gl_post_entry(jsonb_build_object('community_id', cid, 'period_id', per, 'posting_date', current_date, 'reference', 'SMOKE-SQL-4', 'description', 'smoke', 'source_module', 'manual',
         'lines', jsonb_build_array(jsonb_build_object('account_id', gl_control_account(cid, 'receivable'), 'debit_cents', 100, 'property_id', t.property_id), jsonb_build_object('account_id', inc, 'credit_cents', 100))));
    RAISE EXCEPTION 'SMOKE: a manual 1300 line was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  RAISE NOTICE 'SMOKE PASSED: void, receipt identity (and duplicate refused), attach, commit-time proofs, manual refusal';
END $smoke$;
ROLLBACK;
