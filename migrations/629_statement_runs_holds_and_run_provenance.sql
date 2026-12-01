-- ============================================================================
-- 629_statement_runs_holds_and_run_provenance.sql  (Ed 2026-12-01)
-- ----------------------------------------------------------------------------
-- Ed 12/1: "Finalize the 2027 assessment statements using verified balances ...
-- Keep unresolved ownership, address, legal and other exception accounts held
-- individually ... Have production Amanda coordinate the final mailing through the
-- authorized workflow ... Do not mail until I approve the final package." And:
-- "the system must distinguish between work performed independently by a production
-- AI teammate, with human approval, initiated or assisted by Claude Code, and
-- performed directly by Claude Code."
--
-- Until now the annual statement batch existed only as a command-line script with
-- per-lot holds in local files and no approval record. This migration gives trustEd:
--
-- 1) statement_mail_holds (association_record): one row per lot held out of an
--    assessment mailing, with the reason, its category, who must resolve it, where
--    it came from (a staff entry, a teammate, or an import of a named file with its
--    SHA-256) and the provenance of whoever recorded it. A hold is never deleted or
--    edited; it is released once, with who released it and why.
-- 2) statement_batch_configs (association_record): the approved inputs of an
--    association's statement batch for a year (confirmed rate, due date, notice and
--    disclosure wording, the insert page, counsel lists). Versioned: a change is a
--    new row; the older one is superseded, never edited.
-- 3) statement_runs (workpaper): one row per statement build. It names the balance
--    cutoff printed on every statement, the inputs, the built files (storage paths
--    and SHA-256), the summary, the exceptions and the verification. A run is
--    APPROVED only by the account owner from his signed-in account, only while it is
--    the current built final run and only if no hold for the association changed
--    after it was built; it is RELEASED for mailing only after that approval. Built
--    results never change.
-- 4) accounting_runs.provenance (work_provenance, migration 631) and
--    accounting_runs.prepared_executor: who actually prepared a run. From this
--    migration on every new run must state it, and a run whose prepared_by text names
--    Claude cannot be recorded as a teammate's work. Existing rows stay NULL
--    (never backfilled); corrections go to record_provenance_notes (631).
-- 5) The private storage bucket statement-runs for the built files.
--
-- No ledger, GL, balance, payment, interest, ownership or contact row changes. No
-- existing accounting_runs row changes.
-- ============================================================================
BEGIN;

-- 4) accounting run provenance --------------------------------------------------
ALTER TABLE accounting_runs ADD COLUMN IF NOT EXISTS provenance work_provenance;
ALTER TABLE accounting_runs ADD COLUMN IF NOT EXISTS prepared_executor text;
COMMENT ON COLUMN accounting_runs.provenance IS 'Who actually prepared this run (migration 629, work_provenance from 631). NULL on rows before 629; corrections for those live in record_provenance_notes.';
COMMENT ON COLUMN accounting_runs.prepared_executor IS 'The code path that prepared the run (migration 629): kat_tick, kat_event, staff_request:<email>, teammate:<persona>, claude_code:<script>.';

CREATE OR REPLACE FUNCTION accounting_runs_provenance_guard() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF NEW.provenance IS NULL OR length(btrim(coalesce(NEW.prepared_executor, ''))) = 0 THEN
    RAISE EXCEPTION 'accounting_runs: a new run must state its provenance and prepared_executor (migration 629)' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.prepared_by ~* 'claude' OR NEW.prepared_executor ~* '^claude_code') AND NEW.provenance NOT IN ('claude_code_assisted', 'claude_code_direct') THEN
    RAISE EXCEPTION 'accounting_runs: work by Claude Code cannot be recorded as a teammate''s (provenance %)', NEW.provenance USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.prepared_executor ~* '^claude_code' AND NEW.prepared_by !~* 'claude' THEN
    RAISE EXCEPTION 'accounting_runs: a run Claude Code prepared must say so in prepared_by' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $fn$;
DROP TRIGGER IF EXISTS trg_accounting_runs_provenance ON accounting_runs;
CREATE TRIGGER trg_accounting_runs_provenance BEFORE INSERT ON accounting_runs
  FOR EACH ROW EXECUTE FUNCTION accounting_runs_provenance_guard();

-- The account owner (lib/auth/owner_email.js). Only this person approves a statement run.
CREATE OR REPLACE FUNCTION statement_run_owner_email() RETURNS text LANGUAGE sql IMMUTABLE AS $fn$ SELECT 'egojara@bedrocktx.com'::text $fn$;

-- 1) per-lot mailing holds -------------------------------------------------------
CREATE TABLE IF NOT EXISTS statement_mail_holds (
  id                   uuid NOT NULL DEFAULT gen_random_uuid() CONSTRAINT statement_mail_holds_pkey PRIMARY KEY,
  community_id         uuid NOT NULL REFERENCES communities(id) ON DELETE RESTRICT,
  property_id          uuid REFERENCES properties(id) ON DELETE RESTRICT,
  account_number       text NOT NULL,
  fiscal_year          integer,
  reason_category      text NOT NULL,
  reason               text NOT NULL,
  resolution_owner     text NOT NULL,
  status               text NOT NULL DEFAULT 'active',
  source               text NOT NULL,
  source_file          text,
  source_sha256        text,
  import_batch_id      uuid,
  created_by           text NOT NULL,
  created_provenance   work_provenance,
  created_at           timestamptz NOT NULL DEFAULT now(),
  released_at          timestamptz,
  released_by          text,
  release_reason       text,
  released_provenance  work_provenance,
  CONSTRAINT statement_mail_holds_category_check CHECK (reason_category IN ('ownership', 'address', 'legal', 'counsel_review', 'owner_decision', 'data_correction', 'other')),
  CONSTRAINT statement_mail_holds_status_check CHECK (status IN ('active', 'released')),
  CONSTRAINT statement_mail_holds_source_check CHECK (source IN ('staff', 'teammate', 'import')),
  CONSTRAINT statement_mail_holds_reason_check CHECK (length(btrim(reason)) >= 8 AND length(btrim(resolution_owner)) > 0 AND length(btrim(account_number)) > 0),
  CONSTRAINT statement_mail_holds_import_shape CHECK (source <> 'import' OR (length(btrim(coalesce(source_file, ''))) > 0 AND source_sha256 ~ '^[0-9a-f]{64}$' AND import_batch_id IS NOT NULL)),
  CONSTRAINT statement_mail_holds_released_shape CHECK ((status = 'released') = (released_at IS NOT NULL AND released_by IS NOT NULL AND length(btrim(coalesce(release_reason, ''))) >= 8)),
  -- A NULL provenance means a signed-in person did it (named by email); an AI teammate or Claude Code always states one.
  CONSTRAINT statement_mail_holds_actor_shape CHECK ((created_provenance IS NOT NULL OR created_by ~ '^[^@\s]+@[^@\s]+$') AND (status <> 'released' OR released_provenance IS NOT NULL OR released_by ~ '^[^@\s]+@[^@\s]+$'))
);
COMMENT ON TABLE statement_mail_holds IS 'association_record: lots held out of an assessment statement mailing (migration 629): reason, category, who resolves it, where the hold came from and who recorded it. Never deleted or edited; released once.';
CREATE UNIQUE INDEX IF NOT EXISTS uq_statement_mail_holds_active ON statement_mail_holds (community_id, account_number, coalesce(fiscal_year, 0)) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_statement_mail_holds_community ON statement_mail_holds (community_id, status);

CREATE OR REPLACE FUNCTION statement_mail_holds_guard() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'statement_mail_holds: a hold is never deleted; release it with a reason' USING ERRCODE = 'check_violation'; END IF;
  IF OLD.status <> 'active' OR NEW.status <> 'released' THEN
    RAISE EXCEPTION 'statement_mail_holds: the only change is releasing an active hold' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.community_id, NEW.property_id, NEW.account_number, NEW.fiscal_year, NEW.reason_category, NEW.reason, NEW.resolution_owner, NEW.source, NEW.source_file, NEW.source_sha256, NEW.import_batch_id, NEW.created_by, NEW.created_provenance, NEW.created_at)
     IS DISTINCT FROM (OLD.community_id, OLD.property_id, OLD.account_number, OLD.fiscal_year, OLD.reason_category, OLD.reason, OLD.resolution_owner, OLD.source, OLD.source_file, OLD.source_sha256, OLD.import_batch_id, OLD.created_by, OLD.created_provenance, OLD.created_at) THEN
    RAISE EXCEPTION 'statement_mail_holds: a hold''s record is never edited; release it and record a new one' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $fn$;
DROP TRIGGER IF EXISTS trg_statement_mail_holds_guard ON statement_mail_holds;
CREATE TRIGGER trg_statement_mail_holds_guard BEFORE UPDATE OR DELETE ON statement_mail_holds
  FOR EACH ROW EXECUTE FUNCTION statement_mail_holds_guard();

-- 2) batch inputs -----------------------------------------------------------------
CREATE TABLE IF NOT EXISTS statement_batch_configs (
  id               uuid NOT NULL DEFAULT gen_random_uuid() CONSTRAINT statement_batch_configs_pkey PRIMARY KEY,
  community_id     uuid NOT NULL REFERENCES communities(id) ON DELETE RESTRICT,
  fiscal_year      integer NOT NULL,
  params           jsonb NOT NULL,
  status           text NOT NULL DEFAULT 'active',
  note             text,
  created_by       text NOT NULL,
  provenance       work_provenance,
  created_at       timestamptz NOT NULL DEFAULT now(),
  superseded_at    timestamptz,
  superseded_by_id uuid,
  CONSTRAINT statement_batch_configs_status_check CHECK (status IN ('active', 'superseded')),
  CONSTRAINT statement_batch_configs_params_check CHECK (jsonb_typeof(params) = 'object'),
  CONSTRAINT statement_batch_configs_actor_shape CHECK (provenance IS NOT NULL OR created_by ~ '^[^@\s]+@[^@\s]+$'),
  CONSTRAINT statement_batch_configs_superseded_shape CHECK ((status = 'superseded') = (superseded_at IS NOT NULL AND superseded_by_id IS NOT NULL))
);
COMMENT ON TABLE statement_batch_configs IS 'association_record: the inputs of an association''s assessment statement batch for a year (migration 629): confirmed rate, due date, notice and disclosure wording, insert page, counsel lists. A change is a new row; the older row is superseded, never edited.';
CREATE UNIQUE INDEX IF NOT EXISTS uq_statement_batch_configs_active ON statement_batch_configs (community_id, fiscal_year) WHERE status = 'active';

CREATE OR REPLACE FUNCTION statement_batch_configs_guard() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'statement_batch_configs: never deleted' USING ERRCODE = 'check_violation'; END IF;
  IF OLD.status <> 'active' OR NEW.status <> 'superseded'
     OR (NEW.community_id, NEW.fiscal_year, NEW.params, NEW.note, NEW.created_by, NEW.provenance, NEW.created_at) IS DISTINCT FROM (OLD.community_id, OLD.fiscal_year, OLD.params, OLD.note, OLD.created_by, OLD.provenance, OLD.created_at) THEN
    RAISE EXCEPTION 'statement_batch_configs: the only change is superseding the active row with a new one' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $fn$;
DROP TRIGGER IF EXISTS trg_statement_batch_configs_guard ON statement_batch_configs;
CREATE TRIGGER trg_statement_batch_configs_guard BEFORE UPDATE OR DELETE ON statement_batch_configs
  FOR EACH ROW EXECUTE FUNCTION statement_batch_configs_guard();

-- 3) statement runs -----------------------------------------------------------------
CREATE TABLE IF NOT EXISTS statement_runs (
  id                        uuid NOT NULL DEFAULT gen_random_uuid() CONSTRAINT statement_runs_pkey PRIMARY KEY,
  community_id              uuid NOT NULL REFERENCES communities(id) ON DELETE RESTRICT,
  fiscal_year               integer NOT NULL,
  mode                      text NOT NULL,
  balance_cutoff            date NOT NULL,
  config_id                 uuid REFERENCES statement_batch_configs(id) ON DELETE RESTRICT,
  params                    jsonb NOT NULL DEFAULT '{}'::jsonb,
  status                    text NOT NULL DEFAULT 'requested',
  requested_by              text NOT NULL,
  provenance                work_provenance,
  executor                  text NOT NULL,
  holds_snapshot            jsonb,
  summary                   jsonb,
  verification              jsonb,
  files                     jsonb,
  manifest_sha256           text,
  error                     text,
  created_at                timestamptz NOT NULL DEFAULT now(),
  started_at                timestamptz,
  built_at                  timestamptz,
  superseded_at             timestamptz,
  approved_at               timestamptz,
  approved_by_user_id       uuid,
  approved_by_email         text,
  approved_manifest_sha256  text,
  approval_note             text,
  released_at               timestamptz,
  released_by               text,
  released_provenance       work_provenance,
  release_note              text,
  CONSTRAINT statement_runs_mode_check CHECK (mode IN ('final', 'preview')),
  CONSTRAINT statement_runs_status_check CHECK (status IN ('requested', 'building', 'built', 'blocked', 'failed', 'superseded', 'approved', 'released')),
  CONSTRAINT statement_runs_built_shape CHECK (status NOT IN ('built', 'approved', 'released') OR (built_at IS NOT NULL AND summary IS NOT NULL AND files IS NOT NULL AND manifest_sha256 ~ '^[0-9a-f]{64}$')),
  CONSTRAINT statement_runs_failed_shape CHECK (status NOT IN ('failed', 'blocked') OR length(btrim(coalesce(error, ''))) > 0),
  CONSTRAINT statement_runs_approved_shape CHECK (status NOT IN ('approved', 'released') OR (approved_at IS NOT NULL AND approved_by_user_id IS NOT NULL AND approved_by_email IS NOT NULL AND approved_manifest_sha256 = manifest_sha256)),
  CONSTRAINT statement_runs_released_shape CHECK ((status = 'released') = (released_at IS NOT NULL AND released_by IS NOT NULL)),
  CONSTRAINT statement_runs_actor_shape CHECK ((provenance IS NOT NULL OR requested_by ~ '^[^@\s]+@[^@\s]+$') AND (status <> 'released' OR released_provenance IS NOT NULL OR released_by ~ '^[^@\s]+@[^@\s]+$'))
);
COMMENT ON TABLE statement_runs IS 'workpaper: one assessment statement build (migration 629): balance cutoff, inputs, built files with SHA-256, summary, exceptions, verification. Approved only by the account owner from his signed-in account; released for mailing only after that. Built results never change.';
CREATE INDEX IF NOT EXISTS idx_statement_runs_community_year ON statement_runs (community_id, fiscal_year, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS uq_statement_runs_one_open_final ON statement_runs (community_id, fiscal_year) WHERE mode = 'final' AND status IN ('requested', 'building', 'built', 'approved');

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
        AND (h.created_at > OLD.built_at OR h.released_at > OLD.built_at);
    IF changed > 0 THEN
      RAISE EXCEPTION 'statement_runs: % mailing hold(s) changed after this run was built; rebuild before approving', changed USING ERRCODE = 'check_violation'; END IF;
    NEW.approved_at := now();
  END IF;
  IF NEW.status = 'released' THEN NEW.released_at := now(); END IF;
  IF NEW.status = 'superseded' THEN NEW.superseded_at := now(); END IF;
  RETURN NEW;
END $fn$;
DROP TRIGGER IF EXISTS trg_statement_runs_guard ON statement_runs;
CREATE TRIGGER trg_statement_runs_guard BEFORE INSERT OR UPDATE OR DELETE ON statement_runs
  FOR EACH ROW EXECUTE FUNCTION statement_runs_guard();

ALTER TABLE statement_mail_holds ENABLE ROW LEVEL SECURITY;
ALTER TABLE statement_batch_configs ENABLE ROW LEVEL SECURITY;
ALTER TABLE statement_runs ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE ON statement_mail_holds TO service_role;
GRANT SELECT, INSERT, UPDATE ON statement_batch_configs TO service_role;
GRANT SELECT, INSERT, UPDATE ON statement_runs TO service_role;

-- 5) private bucket for the built files (signed URLs only)
INSERT INTO storage.buckets (id, name, public)
VALUES ('statement-runs', 'statement-runs', false)
ON CONFLICT (id) DO NOTHING;

COMMIT;
