-- ============================================================================
-- 656_statement_run_withdraw_unprinted.sql  (Ed Gojara 2026-12-04)
-- ----------------------------------------------------------------------------
-- Ed approved and released Waterview batch 1 (801 statements), then a fold test showed the account box through the
-- envelope window. He approved a corrected layout and asked to "rebuild 801". Nothing of batch 1 was printed or mailed.
-- 653 never lets an approved run leave (released -> superseded is not a transition) and never retires an approved
-- batch's lots, so the corrected build could not be made.
--
-- One narrow exception, nothing else changes:
--   * the OWNER (his own signed-in account, statement_run_owner_email(), as for approval) may withdraw an approved or
--     released run with a stated reason, ONLY while it has no printed and no mailed record;
--   * the withdrawal (who, when, why) is recorded on the run once and never changes;
--   * a withdrawn run's lots retire, so the same batch can be built again; it then needs the owner's approval again;
--   * a run recorded as printed or mailed is never withdrawn (a reprint or corrected statement, 655, covers those).
-- No existing row changes.
-- ============================================================================
BEGIN;

ALTER TABLE statement_runs ADD COLUMN IF NOT EXISTS withdrawn_at timestamptz;
ALTER TABLE statement_runs ADD COLUMN IF NOT EXISTS withdrawn_by_user_id uuid;
ALTER TABLE statement_runs ADD COLUMN IF NOT EXISTS withdrawn_by_email text;
ALTER TABLE statement_runs ADD COLUMN IF NOT EXISTS withdraw_reason text;
-- A released run keeps its release record when the owner withdraws it (the history stays); otherwise unchanged.
ALTER TABLE statement_runs DROP CONSTRAINT IF EXISTS statement_runs_released_shape;
ALTER TABLE statement_runs ADD CONSTRAINT statement_runs_released_shape CHECK (
  (status <> 'released' OR (released_at IS NOT NULL AND released_by IS NOT NULL))
  AND (released_at IS NULL OR status = 'released' OR (status = 'superseded' AND withdrawn_at IS NOT NULL))
  AND ((released_at IS NULL) = (released_by IS NULL)));
DO $$ BEGIN
  ALTER TABLE statement_runs ADD CONSTRAINT statement_runs_withdrawn_shape CHECK (
    (withdrawn_at IS NULL) = (withdrawn_by_user_id IS NULL) AND (withdrawn_at IS NULL) = (withdrawn_by_email IS NULL)
    AND (withdrawn_at IS NULL OR (status = 'superseded' AND approved_at IS NOT NULL AND printed_at IS NULL AND mailed_at IS NULL)));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
COMMENT ON COLUMN statement_runs.withdrawn_at IS 'when the owner withdrew this approved run before anything of it was printed or mailed (migration 656)';

CREATE OR REPLACE FUNCTION statement_runs_guard() RETURNS trigger
LANGUAGE plpgsql AS $fn$
DECLARE owner_ok boolean; changed integer; wd_ok boolean;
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
  -- 656: the withdrawal record is written once, only with the withdrawal itself, and never changes.
  IF OLD.withdrawn_at IS NOT NULL AND (NEW.withdrawn_at, NEW.withdrawn_by_user_id, NEW.withdrawn_by_email, NEW.withdraw_reason)
     IS DISTINCT FROM (OLD.withdrawn_at, OLD.withdrawn_by_user_id, OLD.withdrawn_by_email, OLD.withdraw_reason) THEN
    RAISE EXCEPTION 'statement_runs: a withdrawal is recorded once' USING ERRCODE = 'check_violation'; END IF;
  IF OLD.withdrawn_at IS NULL AND (NEW.withdrawn_by_user_id IS NOT NULL OR NEW.withdrawn_by_email IS NOT NULL OR NEW.withdraw_reason IS NOT NULL OR NEW.withdrawn_at IS NOT NULL)
     AND NOT (OLD.status IN ('approved', 'released') AND NEW.status = 'superseded') THEN
    RAISE EXCEPTION 'statement_runs: a withdrawal is recorded only when the owner withdraws an approved run' USING ERRCODE = 'check_violation'; END IF;
  IF NEW.status = OLD.status THEN RETURN NEW; END IF;
  -- Allowed transitions.
  IF NOT (
       (OLD.status = 'requested' AND NEW.status IN ('building', 'failed', 'superseded'))
    OR (OLD.status = 'building' AND NEW.status IN ('built', 'blocked', 'failed'))
    OR (OLD.status = 'built' AND NEW.status IN ('approved', 'superseded'))
    OR (OLD.status = 'approved' AND NEW.status IN ('released', 'superseded'))
    OR (OLD.status = 'released' AND NEW.status = 'superseded')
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
  -- 656 (Ed 2026-12-04): an APPROVED run leaves only by the owner's withdrawal, from his own signed-in account, with a
  -- reason, and only while nothing of it was printed or mailed. Its lots then retire (it never reached a homeowner).
  IF NEW.status = 'superseded' AND OLD.approved_at IS NOT NULL THEN
    IF OLD.printed_at IS NOT NULL OR OLD.mailed_at IS NOT NULL OR NEW.printed_at IS NOT NULL OR NEW.mailed_at IS NOT NULL THEN
      RAISE EXCEPTION 'statement_runs: a run recorded as printed or mailed is never withdrawn; use a reprint or corrected statement' USING ERRCODE = 'check_violation'; END IF;
    SELECT EXISTS (SELECT 1 FROM user_profiles p WHERE p.id = NEW.withdrawn_by_user_id AND p.is_active IS NOT FALSE AND lower(p.email) = statement_run_owner_email())
      INTO wd_ok;
    IF NOT wd_ok OR lower(coalesce(NEW.withdrawn_by_email, '')) <> statement_run_owner_email() THEN
      RAISE EXCEPTION 'statement_runs: only the account owner withdraws an approved statement run, from his own signed-in account' USING ERRCODE = '42501'; END IF;
    IF length(btrim(coalesce(NEW.withdraw_reason, ''))) < 5 THEN
      RAISE EXCEPTION 'statement_runs: a withdrawal states its reason' USING ERRCODE = 'check_violation'; END IF;
    NEW.withdrawn_at := now();
  END IF;
  IF NEW.status = 'superseded' THEN NEW.superseded_at := now(); END IF;
  RETURN NEW;
END $fn$;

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
    -- 656: except a batch the owner withdrew before anything of it was printed or mailed (it never reached anyone).
    IF r.approved_at IS NOT NULL AND NOT (r.withdrawn_at IS NOT NULL AND r.printed_at IS NULL AND r.mailed_at IS NULL) THEN
      RAISE EXCEPTION 'statement_run_lots: lots of an approved batch stay issued' USING ERRCODE = 'check_violation'; END IF;
    NEW.retired_at := now();
  END IF;
  RETURN NEW;
END $fn$;

CREATE OR REPLACE FUNCTION statement_runs_retire_lots() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF NEW.status IN ('superseded', 'failed', 'blocked') AND OLD.status IS DISTINCT FROM NEW.status AND (OLD.approved_at IS NULL OR (NEW.withdrawn_at IS NOT NULL AND NEW.printed_at IS NULL AND NEW.mailed_at IS NULL)) THEN
    UPDATE statement_run_lots SET active = false WHERE run_id = NEW.id AND active;
  END IF;
  RETURN NULL;
END $fn$;

COMMIT;
