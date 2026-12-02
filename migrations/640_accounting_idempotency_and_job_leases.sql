-- ============================================================================
-- 640_accounting_idempotency_and_job_leases.sql  (Ed 2026-12-01)
-- ----------------------------------------------------------------------------
-- Ed: "implement a durable concurrency and idempotency control so multiple production instances cannot prepare
-- or post duplicate accounting entries."
--
-- Two app instances each ran Kat's close review on 12/2 (duplicate checklist runs). No correction was prepared twice:
-- a journal-entry run's subject is the hash of its item ids, and uq_accounting_runs_open (522) allows one open run
-- per subject. This migration makes every layer explicit in the database:
--   1. POSTING ONCE: a Kat journal-entry item posts at most one GL entry. Its source reference is
--      KATJE:<community>:<item id> (lib/accounting/journal_entry_runs); a unique index on it refuses a second one.
--   2. PREPARING ONCE: accounting_run_item_claims. Before Kat prepares an item it is claimed under
--      (community, process, item id) with its period and content hash; the primary key refuses a second claim.
--      A claim held by a superseded or failed run is released by re-claiming it (lib/close/statement_review).
--   3. ONE RUNNER: scheduler_job_leases + scheduler_try_lease / scheduler_release_lease. A scheduled job that asks
--      for a lease runs on one instance at a time; a lease expires (a crashed instance never blocks forever).
-- Changes no journal entry, run or balance.
-- ============================================================================

BEGIN;

CREATE UNIQUE INDEX IF NOT EXISTS uq_journal_entries_katje_ref ON journal_entries (community_id, source_reference)
  WHERE source_reference LIKE 'KATJE:%';

CREATE TABLE IF NOT EXISTS accounting_run_item_claims (
  community_id   uuid        NOT NULL,
  process        text        NOT NULL,
  item_id        text        NOT NULL,
  period_month   date        NOT NULL,
  content_sha256 text        NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  run_id         uuid,
  claimed_by     text        NOT NULL CHECK (length(btrim(claimed_by)) > 0),
  claimed_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (community_id, process, item_id)
);
CREATE INDEX IF NOT EXISTS ix_accounting_run_item_claims_run ON accounting_run_item_claims (run_id);
ALTER TABLE accounting_run_item_claims ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON accounting_run_item_claims FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON accounting_run_item_claims TO service_role;

CREATE TABLE IF NOT EXISTS scheduler_job_leases (
  job_name    text        PRIMARY KEY,
  holder      text        NOT NULL,
  acquired_at timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL
);
ALTER TABLE scheduler_job_leases ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON scheduler_job_leases FROM anon, authenticated;
GRANT SELECT ON scheduler_job_leases TO service_role;

-- Atomic: true only for the one caller that holds the lease (a new lease, an expired one taken over, or a renewal by
-- the same holder).
CREATE OR REPLACE FUNCTION scheduler_try_lease(p_job text, p_holder text, p_ttl_seconds integer) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE got text;
BEGIN
  IF coalesce(btrim(p_job), '') = '' OR coalesce(btrim(p_holder), '') = '' OR p_ttl_seconds IS NULL OR p_ttl_seconds < 1 THEN
    RAISE EXCEPTION 'lease_refused: job, holder and a positive ttl are required';
  END IF;
  INSERT INTO scheduler_job_leases AS l (job_name, holder, acquired_at, expires_at)
  VALUES (p_job, p_holder, now(), now() + make_interval(secs => p_ttl_seconds))
  ON CONFLICT (job_name) DO UPDATE SET holder = excluded.holder, acquired_at = now(), expires_at = excluded.expires_at
    WHERE l.expires_at < now() OR l.holder = excluded.holder
  RETURNING holder INTO got;
  RETURN got IS NOT DISTINCT FROM p_holder;
END $fn$;

CREATE OR REPLACE FUNCTION scheduler_release_lease(p_job text, p_holder text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $fn$
  DELETE FROM scheduler_job_leases WHERE job_name = p_job AND holder = p_holder;
$fn$;

REVOKE ALL ON FUNCTION scheduler_try_lease(text, text, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION scheduler_release_lease(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION scheduler_try_lease(text, text, integer) TO service_role;
GRANT EXECUTE ON FUNCTION scheduler_release_lease(text, text) TO service_role;

COMMIT;
