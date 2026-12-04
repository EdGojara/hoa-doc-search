-- ============================================================================
-- 642_idle_in_transaction_timeouts.sql  (Ed 2026-12-02: prepared, NOT for application until Ed approves)
-- ----------------------------------------------------------------------------
-- Ed: "I also authorize preparing the idle-transaction timeout change, but do not apply it yet. First verify its
-- effect on our existing accounting, migration and bulk-processing transactions."
--
-- A session that opens a transaction and then stops sending statements holds its locks and snapshot until it is
-- killed. idle_in_transaction_session_timeout ends such a session after the limit. It never cancels a running
-- statement (that is statement_timeout, not changed here).
--
-- Who opens transactions (from the code, 12/2):
--   * PostgREST (anon, authenticated, service_role via authenticator): one transaction per HTTP request, executed at
--     once; never idle inside a transaction. Every supabase-js call in the app, Kat's jobs, bulk imports (Vantaca GL,
--     receipts) and the statement build/posting (posting RPCs) run this way.
--   * The DATABASE_URL user (postgres): lib/migrations/apply_one.js (one transaction: catalog, fingerprints, the
--     migration, verify, record; consecutive statements, no external call inside), lib/migrations_runner.js
--     (BEGIN, file, COMMIT), lib/payments/payment_sandbox_provision.js (BEGIN ... COMMIT/ROLLBACK, consecutive).
--     The idle gaps between their statements are milliseconds.
-- Values: 60s for the API roles; 5min for postgres (margin for an operator's SQL session and the migration tool).
-- Settings apply to NEW sessions: PostgREST picks them up as its pool reconnects (or on a restart).
-- ============================================================================

BEGIN;

ALTER ROLE authenticator SET idle_in_transaction_session_timeout = '60s';
ALTER ROLE anon SET idle_in_transaction_session_timeout = '60s';
ALTER ROLE authenticated SET idle_in_transaction_session_timeout = '60s';
ALTER ROLE service_role SET idle_in_transaction_session_timeout = '60s';
ALTER ROLE postgres SET idle_in_transaction_session_timeout = '5min';

COMMIT;
