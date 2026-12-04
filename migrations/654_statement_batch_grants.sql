-- ============================================================================
-- 654_statement_batch_grants.sql  (Ed 2026-12-04)
-- ----------------------------------------------------------------------------
-- Migration 653 created statement_run_lots and v_statement_lot_history without granting them to the server's role,
-- so the server could not read them or record a batch's lots (every final batch build would fail). Same grants as
-- 629 gives its tables. No DELETE: a recorded lot is never deleted (653's guard refuses it as well).
-- ============================================================================

BEGIN;

GRANT SELECT, INSERT, UPDATE ON statement_run_lots TO service_role;
GRANT SELECT ON v_statement_lot_history TO service_role;

COMMIT;
