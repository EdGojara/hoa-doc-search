-- ============================================================================
-- 637_statement_hold_reclassify.sql  (Ed 2026-12-01)
-- ----------------------------------------------------------------------------
-- Ed 12/1: "Correct Waterview's 20023 Juniper Berry hold classification to ownership
-- correction requiring my approval. An address update alone must not release it."
--
-- A hold's record is never edited (629, 636), so a misclassified hold had no correction
-- path. statement_hold_reclassify() is the one way to change a hold's category,
-- resolution owner or owner reservation, and only TOWARD STRICTER: a restricted hold
-- (legal, counsel_review, ownership, owner_decision, or reserved for the owner) stays
-- restricted; a reservation is never removed. The original reason is kept; the
-- correction is appended to it, and every reclassification is kept in
-- statement_mail_holds.reclassifications (who, provenance, when, from, to, why). The hold
-- stays active throughout (it is not a release).
--
-- No hold is changed by this migration.
-- ============================================================================
BEGIN;

ALTER TABLE statement_mail_holds ADD COLUMN IF NOT EXISTS reclassifications jsonb NOT NULL DEFAULT '[]'::jsonb;

CREATE OR REPLACE FUNCTION statement_hold_reclassify(p_hold uuid, p_category text, p_reserved_for_owner boolean, p_resolution_owner text, p_why text, p_by text, p_provenance work_provenance)
RETURNS statement_mail_holds
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE h statement_mail_holds%ROWTYPE; was_r boolean; now_r boolean; entry jsonb;
BEGIN
  SELECT * INTO h FROM statement_mail_holds WHERE id = p_hold FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'no such hold' USING ERRCODE = 'no_data_found'; END IF;
  IF h.status <> 'active' THEN RAISE EXCEPTION 'only an active hold is reclassified' USING ERRCODE = 'check_violation'; END IF;
  IF p_category NOT IN ('ownership', 'address', 'legal', 'counsel_review', 'owner_decision', 'data_correction', 'other') THEN RAISE EXCEPTION 'unknown category %', p_category USING ERRCODE = 'check_violation'; END IF;
  IF length(btrim(coalesce(p_why, ''))) < 8 OR length(btrim(coalesce(p_by, ''))) = 0 OR length(btrim(coalesce(p_resolution_owner, ''))) = 0 THEN
    RAISE EXCEPTION 'a reclassification needs why, who and the resolution owner' USING ERRCODE = 'check_violation'; END IF;
  IF p_provenance IS NULL AND p_by !~ '^[^@\s]+@[^@\s]+$' THEN RAISE EXCEPTION 'an AI teammate or Claude Code must state its provenance' USING ERRCODE = 'check_violation'; END IF;
  IF (p_by ~* 'claude') <> (p_provenance IS NOT NULL AND p_provenance::text LIKE 'claude_code%') THEN
    RAISE EXCEPTION 'Claude Code work must carry a claude_code provenance, and only Claude Code work may' USING ERRCODE = 'check_violation'; END IF;
  IF h.reserved_for_owner AND NOT coalesce(p_reserved_for_owner, false) THEN RAISE EXCEPTION 'a hold reserved for the owner stays reserved' USING ERRCODE = 'check_violation'; END IF;
  was_r := statement_hold_is_restricted(h.reason_category, h.reserved_for_owner);
  now_r := statement_hold_is_restricted(p_category, coalesce(p_reserved_for_owner, false));
  IF was_r AND NOT now_r THEN RAISE EXCEPTION 'a restricted hold is never reclassified to a routine one (it keeps the owner''s approval)' USING ERRCODE = '42501'; END IF;
  entry := jsonb_build_object('at', now(), 'by', btrim(p_by), 'provenance', p_provenance, 'why', btrim(p_why),
    'from', jsonb_build_object('category', h.reason_category, 'reserved_for_owner', h.reserved_for_owner, 'resolution_owner', h.resolution_owner),
    'to', jsonb_build_object('category', p_category, 'reserved_for_owner', coalesce(p_reserved_for_owner, false), 'resolution_owner', btrim(p_resolution_owner)));
  PERFORM set_config('trusted.statement_hold_reclassify', 'on', true);
  UPDATE statement_mail_holds SET reason_category = p_category, reserved_for_owner = coalesce(p_reserved_for_owner, false), resolution_owner = btrim(p_resolution_owner),
    reason = h.reason || ' | Reclassified ' || to_char(now() AT TIME ZONE 'America/Chicago', 'YYYY-MM-DD') || ' from ' || h.reason_category || ' to ' || p_category
             || CASE WHEN coalesce(p_reserved_for_owner, false) THEN ' (reserved for the owner)' ELSE '' END || ': ' || btrim(p_why),
    reclassifications = h.reclassifications || jsonb_build_array(entry)
   WHERE id = p_hold RETURNING * INTO h;
  PERFORM set_config('trusted.statement_hold_reclassify', 'off', true);
  RETURN h;
END $fn$;
REVOKE ALL ON FUNCTION statement_hold_reclassify(uuid, text, boolean, text, text, text, work_provenance) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION statement_hold_reclassify(uuid, text, boolean, text, text, text, work_provenance) TO service_role;

-- The guard (replaces 636's): as before, plus the reclassification fields change only inside statement_hold_reclassify.
CREATE OR REPLACE FUNCTION statement_mail_holds_guard() RETURNS trigger
LANGUAGE plpgsql AS $fn$
DECLARE reclass boolean := coalesce(current_setting('trusted.statement_hold_reclassify', true), 'off') = 'on';
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'statement_mail_holds: a hold is never deleted; release it with evidence' USING ERRCODE = 'check_violation'; END IF;
  IF (NEW.community_id, NEW.property_id, NEW.account_number, NEW.fiscal_year, NEW.source, NEW.source_file, NEW.source_sha256, NEW.import_batch_id, NEW.created_by, NEW.created_provenance, NEW.created_at)
     IS DISTINCT FROM (OLD.community_id, OLD.property_id, OLD.account_number, OLD.fiscal_year, OLD.source, OLD.source_file, OLD.source_sha256, OLD.import_batch_id, OLD.created_by, OLD.created_provenance, OLD.created_at) THEN
    RAISE EXCEPTION 'statement_mail_holds: a hold''s record is never edited; release it and record a new one' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT reclass AND (NEW.reason_category, NEW.reason, NEW.resolution_owner, NEW.reclassifications) IS DISTINCT FROM (OLD.reason_category, OLD.reason, OLD.resolution_owner, OLD.reclassifications) THEN
    RAISE EXCEPTION 'statement_mail_holds: a hold is reclassified only through statement_hold_reclassify' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.reserved_for_owner AND NOT NEW.reserved_for_owner THEN RAISE EXCEPTION 'statement_mail_holds: a hold reserved for the owner stays reserved' USING ERRCODE = 'check_violation'; END IF;
  IF OLD.status = 'released' THEN
    IF (NEW.*) IS DISTINCT FROM (OLD.*) THEN RAISE EXCEPTION 'statement_mail_holds: a released hold never changes' USING ERRCODE = 'check_violation'; END IF;
    RETURN NEW;
  END IF;
  IF NEW.status = 'released' THEN
    IF coalesce(current_setting('trusted.statement_hold_release', true), 'off') <> 'on' THEN
      RAISE EXCEPTION 'statement_mail_holds: a hold is released only through statement_hold_release (with evidence)' USING ERRCODE = 'check_violation'; END IF;
    RETURN NEW;
  END IF;
  IF (NEW.released_at, NEW.released_by, NEW.release_reason, NEW.released_provenance, NEW.release_evidence, NEW.release_authorization_id)
     IS DISTINCT FROM (OLD.released_at, OLD.released_by, OLD.release_reason, OLD.released_provenance, OLD.release_evidence, OLD.release_authorization_id) THEN
    RAISE EXCEPTION 'statement_mail_holds: release fields are written only by statement_hold_release' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $fn$;

COMMIT;
