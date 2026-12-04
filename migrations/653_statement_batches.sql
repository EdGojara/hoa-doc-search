-- ============================================================================
-- 653_statement_batches.sql  (Ed 2026-12-04)
-- ----------------------------------------------------------------------------
-- Ed: "I want to consider releasing the assessment mailings in batches rather than waiting for all homeowner
-- accounting issues to be resolved ... The system needs to permanently track each property by batch, preserve its
-- exact issued statement, track printing and mailing separately, and prevent duplicate inclusion in subsequent
-- batches." Then: "Yes, build batches".
--
--   statement_runs.batch_number   every final run is a numbered batch of one association-year. One OPEN final run per
--                                 batch (was: per association-year); approved batches stay alongside the next one.
--   statement_run_lots            one row per lot per built run: issued / held / exception, its place in the PDF, the
--                                 amount billed. A lot is ISSUED in at most one live batch per association-year
--                                 (unique index), so a later batch can never include it again. Rows are never deleted;
--                                 a superseded, failed or blocked run's rows are retired (active = false), which frees
--                                 the lots for the next batch; an APPROVED batch's lots are never retired, even if
--                                 it is later superseded, so they can never be issued again. The exact statement
--                                 stays in the run's files (629).
--   printed / mailed              recorded separately on the run, once each, in order: released (handed to print) ->
--                                 printed -> mailed.
-- Idempotent.
-- ============================================================================

BEGIN;

ALTER TABLE statement_runs ADD COLUMN IF NOT EXISTS batch_number integer NOT NULL DEFAULT 1;
ALTER TABLE statement_runs ADD COLUMN IF NOT EXISTS printed_at timestamptz;
ALTER TABLE statement_runs ADD COLUMN IF NOT EXISTS printed_by text;
ALTER TABLE statement_runs ADD COLUMN IF NOT EXISTS printed_provenance work_provenance;
ALTER TABLE statement_runs ADD COLUMN IF NOT EXISTS print_note text;
ALTER TABLE statement_runs ADD COLUMN IF NOT EXISTS mailed_at timestamptz;
ALTER TABLE statement_runs ADD COLUMN IF NOT EXISTS mailed_by text;
ALTER TABLE statement_runs ADD COLUMN IF NOT EXISTS mailed_provenance work_provenance;
ALTER TABLE statement_runs ADD COLUMN IF NOT EXISTS mail_note text;

DO $$ BEGIN
  ALTER TABLE statement_runs ADD CONSTRAINT statement_runs_batch_positive CHECK (batch_number >= 1);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE statement_runs ADD CONSTRAINT statement_runs_printed_shape CHECK ((printed_at IS NULL) = (printed_by IS NULL) AND (printed_at IS NULL OR status = 'released'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE statement_runs ADD CONSTRAINT statement_runs_mailed_shape CHECK ((mailed_at IS NULL) = (mailed_by IS NULL) AND (mailed_at IS NULL OR printed_at IS NOT NULL));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- One open final run per BATCH (approved batches no longer block the next batch).
DROP INDEX IF EXISTS uq_statement_runs_one_open_final;
CREATE UNIQUE INDEX IF NOT EXISTS uq_statement_runs_one_open_final_batch ON statement_runs (community_id, fiscal_year, batch_number)
  WHERE mode = 'final' AND status IN ('requested', 'building', 'built', 'approved');

-- The batch number is an input (never changes); printed and mailed are recorded once each, in order.
CREATE OR REPLACE FUNCTION statement_runs_batch_guard() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF NEW.batch_number IS DISTINCT FROM OLD.batch_number THEN
    RAISE EXCEPTION 'statement_runs: a run''s batch number never changes' USING ERRCODE = 'check_violation'; END IF;
  IF OLD.printed_at IS NOT NULL AND (NEW.printed_at, NEW.printed_by, NEW.printed_provenance, NEW.print_note) IS DISTINCT FROM (OLD.printed_at, OLD.printed_by, OLD.printed_provenance, OLD.print_note) THEN
    RAISE EXCEPTION 'statement_runs: printing is recorded once' USING ERRCODE = 'check_violation'; END IF;
  IF OLD.mailed_at IS NOT NULL AND (NEW.mailed_at, NEW.mailed_by, NEW.mailed_provenance, NEW.mail_note) IS DISTINCT FROM (OLD.mailed_at, OLD.mailed_by, OLD.mailed_provenance, OLD.mail_note) THEN
    RAISE EXCEPTION 'statement_runs: mailing is recorded once' USING ERRCODE = 'check_violation'; END IF;
  IF OLD.printed_at IS NULL AND NEW.printed_at IS NOT NULL THEN
    IF OLD.status <> 'released' THEN RAISE EXCEPTION 'statement_runs: only a run released for mailing is printed' USING ERRCODE = 'check_violation'; END IF;
    IF NEW.printed_provenance IS NULL AND NEW.printed_by !~ '^[^@\s]+@[^@\s]+$' THEN RAISE EXCEPTION 'statement_runs: printing names a signed-in person or carries a provenance' USING ERRCODE = 'check_violation'; END IF;
    NEW.printed_at := now();
  END IF;
  IF OLD.mailed_at IS NULL AND NEW.mailed_at IS NOT NULL THEN
    IF OLD.printed_at IS NULL THEN RAISE EXCEPTION 'statement_runs: record printing before mailing' USING ERRCODE = 'check_violation'; END IF;
    IF NEW.mailed_provenance IS NULL AND NEW.mailed_by !~ '^[^@\s]+@[^@\s]+$' THEN RAISE EXCEPTION 'statement_runs: mailing names a signed-in person or carries a provenance' USING ERRCODE = 'check_violation'; END IF;
    NEW.mailed_at := now();
  END IF;
  RETURN NEW;
END $fn$;
DROP TRIGGER IF EXISTS trg_statement_runs_batch_guard ON statement_runs;
CREATE TRIGGER trg_statement_runs_batch_guard BEFORE UPDATE ON statement_runs FOR EACH ROW EXECUTE FUNCTION statement_runs_batch_guard();

-- The owner's approval (629's guard, unchanged except one line): for a BATCH, only a mailing hold on one of the batch's
-- own lots that changed after the build requires a rebuild; holds on other lots (Kat resolving exceptions for later
-- batches) do not hold up the batch the owner is reviewing.
CREATE OR REPLACE FUNCTION statement_runs_guard() RETURNS trigger
LANGUAGE plpgsql AS $fn$
DECLARE owner_ok boolean; changed integer;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'statement_runs: never deleted' USING ERRCODE = 'check_violation'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'requested' OR NEW.approved_at IS NOT NULL OR NEW.released_at IS NOT NULL OR NEW.built_at IS NOT NULL THEN
      RAISE EXCEPTION 'statement_runs: a run starts as requested' USING ERRCODE = 'check_violation'; END IF;
    RETURN NEW;
  END IF;
  -- Identity and inputs never change.
  IF (NEW.community_id, NEW.fiscal_year, NEW.mode, NEW.balance_cutoff, NEW.config_id, NEW.params, NEW.requested_by, NEW.provenance, NEW.executor, NEW.created_at)
     IS DISTINCT FROM (OLD.community_id, OLD.fiscal_year, OLD.mode, OLD.balance_cutoff, OLD.config_id, OLD.params, OLD.requested_by, OLD.provenance, OLD.executor, OLD.created_at) THEN
    RAISE EXCEPTION 'statement_runs: a run''s inputs never change; request a new run' USING ERRCODE = 'check_violation'; END IF;
  -- Built results never change once built.
  IF OLD.status IN ('built', 'approved', 'released', 'superseded') AND OLD.built_at IS NOT NULL AND
     (NEW.summary, NEW.verification, NEW.files, NEW.manifest_sha256, NEW.holds_snapshot, NEW.built_at) IS DISTINCT FROM (OLD.summary, OLD.verification, OLD.files, OLD.manifest_sha256, OLD.holds_snapshot, OLD.built_at) THEN
    RAISE EXCEPTION 'statement_runs: built results never change' USING ERRCODE = 'check_violation'; END IF;
  IF NEW.status = OLD.status THEN RETURN NEW; END IF;
  -- Allowed transitions.
  IF NOT (
       (OLD.status = 'requested' AND NEW.status IN ('building', 'failed', 'superseded'))
    OR (OLD.status = 'building' AND NEW.status IN ('built', 'blocked', 'failed'))
    OR (OLD.status = 'built' AND NEW.status IN ('approved', 'superseded'))
    OR (OLD.status = 'approved' AND NEW.status IN ('released', 'superseded'))
  ) THEN RAISE EXCEPTION 'statement_runs: % to % is not allowed', OLD.status, NEW.status USING ERRCODE = 'check_violation'; END IF;
  IF NEW.status = 'approved' THEN
    IF OLD.mode <> 'final' THEN RAISE EXCEPTION 'statement_runs: a preview is never approved for mailing' USING ERRCODE = 'check_violation'; END IF;
    SELECT EXISTS (SELECT 1 FROM user_profiles p WHERE p.id = NEW.approved_by_user_id AND p.is_active IS NOT FALSE AND lower(p.email) = statement_run_owner_email())
      INTO owner_ok;
    IF NOT owner_ok OR lower(coalesce(NEW.approved_by_email, '')) <> statement_run_owner_email() THEN
      RAISE EXCEPTION 'statement_runs: only the account owner approves a statement run, from his own signed-in account' USING ERRCODE = '42501'; END IF;
    IF NEW.approved_manifest_sha256 IS DISTINCT FROM OLD.manifest_sha256 THEN
      RAISE EXCEPTION 'statement_runs: the approval is for a different build (manifest SHA-256 differs)' USING ERRCODE = '42501'; END IF;
    SELECT count(*) INTO changed FROM statement_mail_holds h
      WHERE h.community_id = OLD.community_id AND (h.fiscal_year IS NULL OR h.fiscal_year = OLD.fiscal_year)
        AND (h.created_at > OLD.built_at OR h.released_at > OLD.built_at)
        -- A batch (653): only a hold on one of the batch's own lots changes what this build should have been.
        AND (OLD.params->'batch' IS NULL OR h.property_id::text IN (SELECT jsonb_array_elements_text(OLD.params->'batch'->'property_ids')));
    IF changed > 0 THEN
      RAISE EXCEPTION 'statement_runs: % mailing hold(s) changed after this run was built; rebuild before approving', changed USING ERRCODE = 'check_violation'; END IF;
    NEW.approved_at := now();
  END IF;
  IF NEW.status = 'released' THEN NEW.released_at := now(); END IF;
  IF NEW.status = 'superseded' THEN NEW.superseded_at := now(); END IF;
  RETURN NEW;
END $fn$;

-- ---------------------------------------------------------------- statement_run_lots
CREATE TABLE IF NOT EXISTS statement_run_lots (
  id                  uuid NOT NULL DEFAULT gen_random_uuid() CONSTRAINT statement_run_lots_pkey PRIMARY KEY,
  run_id              uuid NOT NULL REFERENCES statement_runs(id) ON DELETE RESTRICT,
  community_id        uuid NOT NULL REFERENCES communities(id) ON DELETE RESTRICT,
  fiscal_year         integer NOT NULL,
  batch_number        integer NOT NULL,
  property_id         uuid NOT NULL,
  account_number      text,
  status              text NOT NULL,
  reason              text,
  seq                 integer,
  pdf_first_page      integer,
  pdf_last_page       integer,
  prior_balance_cents bigint,
  assessment_cents    bigint,
  pay_this_amount_cents bigint,
  active              boolean NOT NULL DEFAULT true,
  retired_at          timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT statement_run_lots_status_check CHECK (status IN ('issued', 'held', 'exception')),
  CONSTRAINT statement_run_lots_issued_shape CHECK (status <> 'issued' OR (seq IS NOT NULL AND pdf_first_page IS NOT NULL AND pdf_last_page IS NOT NULL)),
  CONSTRAINT statement_run_lots_retired_shape CHECK (active = (retired_at IS NULL)),
  CONSTRAINT statement_run_lots_one_per_run UNIQUE (run_id, property_id)
);
COMMENT ON TABLE statement_run_lots IS 'workpaper: each lot of each built final statement run (batch): issued, held or exception, with its PDF pages and amounts (migration 653). A lot is issued in at most one live batch per association-year. Never deleted; a superseded, failed or blocked run''s rows are retired.';
CREATE INDEX IF NOT EXISTS idx_statement_run_lots_property ON statement_run_lots (property_id, fiscal_year);
CREATE INDEX IF NOT EXISTS idx_statement_run_lots_run ON statement_run_lots (run_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_statement_run_lots_issued_once ON statement_run_lots (community_id, fiscal_year, property_id)
  WHERE active AND status = 'issued';
ALTER TABLE statement_run_lots ENABLE ROW LEVEL SECURITY;

-- Rows are written while their run is building, are never deleted, and change only to be retired (with their run).
CREATE OR REPLACE FUNCTION statement_run_lots_guard() RETURNS trigger
LANGUAGE plpgsql AS $fn$
DECLARE r statement_runs%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'statement_run_lots: never deleted' USING ERRCODE = 'check_violation'; END IF;
  SELECT * INTO r FROM statement_runs WHERE id = NEW.run_id;
  IF TG_OP = 'INSERT' THEN
    IF r.id IS NULL OR r.status <> 'building' OR r.mode <> 'final' THEN
      RAISE EXCEPTION 'statement_run_lots: lots are recorded only for a final run while it is building' USING ERRCODE = 'check_violation'; END IF;
    IF (NEW.community_id, NEW.fiscal_year, NEW.batch_number) IS DISTINCT FROM (r.community_id, r.fiscal_year, r.batch_number) THEN
      RAISE EXCEPTION 'statement_run_lots: association, year and batch must be the run''s' USING ERRCODE = 'check_violation'; END IF;
    IF NOT NEW.active THEN RAISE EXCEPTION 'statement_run_lots: a lot is recorded active' USING ERRCODE = 'check_violation'; END IF;
    RETURN NEW;
  END IF;
  IF (to_jsonb(NEW) - 'active' - 'retired_at') IS DISTINCT FROM (to_jsonb(OLD) - 'active' - 'retired_at') THEN
    RAISE EXCEPTION 'statement_run_lots: a recorded lot never changes' USING ERRCODE = 'check_violation'; END IF;
  IF NEW.active AND NOT OLD.active THEN RAISE EXCEPTION 'statement_run_lots: a retired lot stays retired' USING ERRCODE = 'check_violation'; END IF;
  IF OLD.active AND NOT NEW.active THEN
    IF r.status NOT IN ('building', 'superseded', 'failed', 'blocked') THEN
      RAISE EXCEPTION 'statement_run_lots: lots of a % run are not retired', r.status USING ERRCODE = 'check_violation'; END IF;
    -- Ed 2026-12-04: a lot in an APPROVED batch is never included in a later batch, mailed or not, even if that
    -- batch is later superseded.
    IF r.approved_at IS NOT NULL THEN
      RAISE EXCEPTION 'statement_run_lots: lots of an approved batch stay issued' USING ERRCODE = 'check_violation'; END IF;
    NEW.retired_at := now();
  END IF;
  RETURN NEW;
END $fn$;
DROP TRIGGER IF EXISTS trg_statement_run_lots_guard ON statement_run_lots;
CREATE TRIGGER trg_statement_run_lots_guard BEFORE INSERT OR UPDATE OR DELETE ON statement_run_lots FOR EACH ROW EXECUTE FUNCTION statement_run_lots_guard();

-- A run that is superseded, fails or is blocked retires its lots (they become available to the next batch).
CREATE OR REPLACE FUNCTION statement_runs_retire_lots() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF NEW.status IN ('superseded', 'failed', 'blocked') AND OLD.status IS DISTINCT FROM NEW.status AND OLD.approved_at IS NULL THEN
    UPDATE statement_run_lots SET active = false WHERE run_id = NEW.id AND active;
  END IF;
  RETURN NULL;
END $fn$;
DROP TRIGGER IF EXISTS trg_statement_runs_retire_lots ON statement_runs;
CREATE TRIGGER trg_statement_runs_retire_lots AFTER UPDATE OF status ON statement_runs FOR EACH ROW EXECUTE FUNCTION statement_runs_retire_lots();

-- Each property's statement history by batch, with the run's approval, print and mail state.
CREATE OR REPLACE VIEW v_statement_lot_history WITH (security_invoker = true) AS
SELECT l.property_id, l.account_number, l.community_id, l.fiscal_year, l.batch_number, l.status AS lot_status, l.reason, l.active,
       l.seq, l.pdf_first_page, l.pdf_last_page, l.prior_balance_cents, l.assessment_cents, l.pay_this_amount_cents,
       r.id AS run_id, r.status AS run_status, r.balance_cutoff, r.manifest_sha256, r.built_at, r.approved_at, r.approved_by_email,
       r.released_at, r.printed_at, r.printed_by, r.mailed_at, r.mailed_by
FROM statement_run_lots l JOIN statement_runs r ON r.id = l.run_id;

COMMIT;
