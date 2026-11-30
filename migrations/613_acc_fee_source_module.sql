-- ============================================================================
-- 613_acc_fee_source_module.sql  (2026-11-29)
-- ----------------------------------------------------------------------------
-- The ACC processing fee could never post. The ACC send path posts the homeowner fee
-- with journal_entries.source_module = 'acc_decision', which
-- journal_entries_source_module_check (last set by migration 466) does not allow. The
-- database refused every fee and the send path only logged it, so no association that
-- bills its homeowners an ACC fee was ever charged one (lib/acc/fee.js now records a
-- failure on the case and opens an Amanda exception, and checks the posting with a
-- rolled-back dry run before a decision is sent).
--
-- This adds 'acc_decision' to the allowed values, keeping every value the live
-- constraint already allows (read from the catalog, so nothing another change added is
-- lost). No rows change. Past decisions are not charged by this migration.
-- ============================================================================
BEGIN;

DO $$
DECLARE vals text[];
BEGIN
  SELECT array_agg(DISTINCT m[1] ORDER BY m[1]) INTO vals
    FROM pg_constraint c, LATERAL regexp_matches(pg_get_constraintdef(c.oid), '''([^'']+)''', 'g') AS m
   WHERE c.conname = 'journal_entries_source_module_check' AND c.conrelid = 'journal_entries'::regclass;
  IF vals IS NULL THEN
    RAISE EXCEPTION 'journal_entries_source_module_check not found; expected the constraint from migration 466';
  END IF;
  IF NOT ('acc_decision' = ANY (vals)) THEN
    vals := array_append(vals, 'acc_decision');
    ALTER TABLE journal_entries DROP CONSTRAINT journal_entries_source_module_check;
    EXECUTE format('ALTER TABLE journal_entries ADD CONSTRAINT journal_entries_source_module_check CHECK (source_module = ANY (%L::text[]))', vals);
  END IF;
END $$;

COMMIT;
