-- ============================================================================
-- 655_statement_reissues.sql  (Ed 2026-12-04)
-- ----------------------------------------------------------------------------
-- Ed: "Each lot should receive exactly one original 2027 assessment statement, regardless of how many batches we
-- generate ... Any necessary reprint or corrected statement should be separately identified and tracked. Use the
-- batch infrastructure we just built."
--
-- A reprint or a corrected statement is never a second original: it is a row here, tied to the lot's ORIGINAL issued
-- statement (statement_run_lots, migration 653), with its kind, reason and who asked, and its own printed and mailed
-- record (each once, in order). A corrected statement names the run that rebuilt it once one exists. Rows are never
-- deleted; the original's row is untouched, so the one-original-per-lot index and the master mailing register
-- (lib/statements/mailing_register.js) keep counting originals only.
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS statement_reissues (
  id                uuid NOT NULL DEFAULT gen_random_uuid() CONSTRAINT statement_reissues_pkey PRIMARY KEY,
  original_lot_id   uuid NOT NULL REFERENCES statement_run_lots(id) ON DELETE RESTRICT,
  community_id      uuid NOT NULL REFERENCES communities(id) ON DELETE RESTRICT,
  fiscal_year       integer NOT NULL,
  property_id       uuid NOT NULL,
  account_number    text,
  kind              text NOT NULL,
  reason            text NOT NULL,
  requested_by      text NOT NULL,
  requested_provenance text,
  corrected_run_id  uuid REFERENCES statement_runs(id) ON DELETE RESTRICT,
  printed_at        timestamptz,
  printed_by        text,
  mailed_at         timestamptz,
  mailed_by         text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT statement_reissues_kind_check CHECK (kind IN ('reprint', 'corrected')),
  CONSTRAINT statement_reissues_reason_check CHECK (length(btrim(reason)) >= 8),
  CONSTRAINT statement_reissues_printed_shape CHECK ((printed_at IS NULL) = (printed_by IS NULL)),
  CONSTRAINT statement_reissues_mailed_shape CHECK ((mailed_at IS NULL) = (mailed_by IS NULL)),
  CONSTRAINT statement_reissues_mail_after_print CHECK (mailed_at IS NULL OR printed_at IS NOT NULL)
);
COMMENT ON TABLE statement_reissues IS 'workpaper: reprints and corrected assessment statements, each tied to the lot''s original issued statement (statement_run_lots); never a second original (migration 655).';
CREATE INDEX IF NOT EXISTS idx_statement_reissues_lot ON statement_reissues (original_lot_id);
CREATE INDEX IF NOT EXISTS idx_statement_reissues_assoc ON statement_reissues (community_id, fiscal_year);
ALTER TABLE statement_reissues ENABLE ROW LEVEL SECURITY;

-- A reissue is of an original that was actually issued (an active issued lot of an approved batch), for that lot; it is
-- never deleted; what it is and why never change; printed and mailed are recorded once each, in order; a corrected
-- statement may name its rebuilding run once.
CREATE OR REPLACE FUNCTION statement_reissues_guard() RETURNS trigger
LANGUAGE plpgsql AS $fn$
DECLARE l statement_run_lots%ROWTYPE; r statement_runs%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'statement_reissues: never deleted' USING ERRCODE = 'check_violation'; END IF;
  IF TG_OP = 'INSERT' THEN
    SELECT * INTO l FROM statement_run_lots WHERE id = NEW.original_lot_id;
    IF l.id IS NULL OR l.status <> 'issued' OR NOT l.active THEN
      RAISE EXCEPTION 'statement_reissues: the original must be an issued statement' USING ERRCODE = 'check_violation'; END IF;
    SELECT * INTO r FROM statement_runs WHERE id = l.run_id;
    IF r.approved_at IS NULL THEN
      RAISE EXCEPTION 'statement_reissues: the original''s batch is not approved yet' USING ERRCODE = 'check_violation'; END IF;
    IF (NEW.community_id, NEW.fiscal_year, NEW.property_id) IS DISTINCT FROM (l.community_id, l.fiscal_year, l.property_id) THEN
      RAISE EXCEPTION 'statement_reissues: association, year and lot must be the original''s' USING ERRCODE = 'check_violation'; END IF;
    IF NEW.printed_at IS NOT NULL OR NEW.mailed_at IS NOT NULL OR NEW.corrected_run_id IS NOT NULL THEN
      RAISE EXCEPTION 'statement_reissues: a reissue is recorded before it is rebuilt, printed or mailed' USING ERRCODE = 'check_violation'; END IF;
    RETURN NEW;
  END IF;
  IF (to_jsonb(NEW) - 'corrected_run_id' - 'printed_at' - 'printed_by' - 'mailed_at' - 'mailed_by')
     IS DISTINCT FROM (to_jsonb(OLD) - 'corrected_run_id' - 'printed_at' - 'printed_by' - 'mailed_at' - 'mailed_by') THEN
    RAISE EXCEPTION 'statement_reissues: what a reissue is and why never change' USING ERRCODE = 'check_violation'; END IF;
  IF OLD.corrected_run_id IS NOT NULL AND NEW.corrected_run_id IS DISTINCT FROM OLD.corrected_run_id THEN
    RAISE EXCEPTION 'statement_reissues: the corrected run is recorded once' USING ERRCODE = 'check_violation'; END IF;
  IF NEW.corrected_run_id IS NOT NULL AND NEW.kind <> 'corrected' THEN
    RAISE EXCEPTION 'statement_reissues: only a corrected statement names a rebuilding run' USING ERRCODE = 'check_violation'; END IF;
  IF OLD.printed_at IS NOT NULL AND (NEW.printed_at, NEW.printed_by) IS DISTINCT FROM (OLD.printed_at, OLD.printed_by) THEN
    RAISE EXCEPTION 'statement_reissues: printed is recorded once' USING ERRCODE = 'check_violation'; END IF;
  IF OLD.mailed_at IS NOT NULL AND (NEW.mailed_at, NEW.mailed_by) IS DISTINCT FROM (OLD.mailed_at, OLD.mailed_by) THEN
    RAISE EXCEPTION 'statement_reissues: mailed is recorded once' USING ERRCODE = 'check_violation'; END IF;
  RETURN NEW;
END $fn$;
DROP TRIGGER IF EXISTS trg_statement_reissues_guard ON statement_reissues;
CREATE TRIGGER trg_statement_reissues_guard BEFORE INSERT OR UPDATE OR DELETE ON statement_reissues FOR EACH ROW EXECUTE FUNCTION statement_reissues_guard();

GRANT SELECT, INSERT, UPDATE ON statement_reissues TO service_role;

COMMIT;
