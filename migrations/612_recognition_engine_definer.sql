-- ============================================================================
-- 612_recognition_engine_definer.sql
-- ----------------------------------------------------------------------------
-- Record ownership: association_record (the association's books). No row changes.
--
-- WHY (Kat's subledger rollout, 2026-11-29): recognition on a REGISTERED prepaid-expense account failed with
-- "permission denied for table gl_subledger_details" (LOPF run dcfb1723), blocking all amortization on
-- registered prepaids. Migration 609 taught post_recognition_period() and reverse_recognition_posting() to
-- write the schedule's subsidiary detail (gl_subledger_details, kinds prepaid_recognition / reversal) when the
-- balance account is a registered prepaid control account. gl_subledger_details is written only by the
-- engine: service_role holds SELECT only (599). Every other engine writer is SECURITY DEFINER; these two
-- (466's functions, re-created by 609) were not, so they ran as the caller (service_role) and the detail
-- insert was refused. The e2e world runs as the owner, so it never saw it.
--
-- FIX: both functions run as their owner (SECURITY DEFINER), as every engine writer does. Their search_path is
-- already pinned (SET search_path = public); EXECUTE stays service_role only. Nothing else changes: the
-- bodies, the engine flag (trusted.gl_subledger_writer) and every guard are unchanged.
-- scripts/check_definer_writers.js now fails the build on any engine-table writer that is not SECURITY DEFINER.
-- ============================================================================
BEGIN;

ALTER FUNCTION post_recognition_period(uuid, date, text, date) SECURITY DEFINER;
ALTER FUNCTION reverse_recognition_posting(uuid, text, text, date) SECURITY DEFINER;

REVOKE ALL ON FUNCTION post_recognition_period(uuid, date, text, date) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION reverse_recognition_posting(uuid, text, text, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION post_recognition_period(uuid, date, text, date) TO service_role;
GRANT EXECUTE ON FUNCTION reverse_recognition_posting(uuid, text, text, date) TO service_role;

COMMIT;
