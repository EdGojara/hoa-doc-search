-- ============================================================================
-- 638_statement_hold_release_requirements.sql  (Ed 2026-12-01)
-- ----------------------------------------------------------------------------
-- Ed 12/1, the two Sanchez properties: "require database-level enforcement of the release
-- conditions. Neither the applied ownership correction nor the corrected mailing addresses
-- alone is sufficient. ... Keep both holds active until all required corrections are
-- verified and I authorize release."
--
-- Generic, for any hold: statement_hold_requirements is a per-hold set of required evidence.
-- statement_hold_release() (replaced) refuses a hold that has requirements unless EVERY
-- requirement is satisfied by evidence validated against that lot (re-checked at release
-- time) AND the release itself is the owner's own authorization (his signed-in release or
-- his owner authorization naming the lot). An applied correction can never stand in for
-- the release authorization of a hold with requirements.
--
--   statement_hold_requirements  hold_id, label, spec (what evidence satisfies it):
--       types         allowed evidence types (email, audit_event, document,
--                     owner_of_record_correction, owner_of_record_correction_set,
--                     ownership_transfer, accounting_run, owner_authorization, statement_run)
--       id            the exact record required (optional)
--       contact_id    audit_event: on exactly this contact (optional)
--       field_like    audit_event: field or action matching this (optional, e.g. %address%)
--       actor_persona audit_event: recorded by this teammate (optional, e.g. kat)
--     status open -> satisfied (with the evidence, who, provenance, when) or waived (owner only).
--   statement_hold_requirement_add()      adds a requirement (stricter: anyone accountable).
--   statement_hold_requirement_satisfy()  records evidence for one requirement, validated.
--   statement_hold_requirement_waive()    the OWNER only (his active account), with a reason.
-- The requirement set can never be weakened except by the owner: no delete; no edit of
-- label or spec; satisfying only with validated evidence; waiving only by the owner.
--
-- No existing hold changes.
-- ============================================================================
BEGIN;

CREATE TABLE IF NOT EXISTS statement_hold_requirements (
  id                    uuid NOT NULL DEFAULT gen_random_uuid() CONSTRAINT statement_hold_requirements_pkey PRIMARY KEY,
  hold_id               uuid NOT NULL REFERENCES statement_mail_holds(id) ON DELETE RESTRICT,
  label                 text NOT NULL,
  spec                  jsonb NOT NULL,
  status                text NOT NULL DEFAULT 'open',
  created_by            text NOT NULL,
  created_provenance    work_provenance,
  created_at            timestamptz NOT NULL DEFAULT now(),
  satisfied_evidence    jsonb,
  satisfied_by          text,
  satisfied_provenance  work_provenance,
  satisfied_at          timestamptz,
  waived_by_user_id     uuid,
  waived_reason         text,
  waived_at             timestamptz,
  CONSTRAINT statement_hold_requirements_status_check CHECK (status IN ('open', 'satisfied', 'waived')),
  CONSTRAINT statement_hold_requirements_label_check CHECK (length(btrim(label)) >= 4),
  CONSTRAINT statement_hold_requirements_spec_check CHECK (jsonb_typeof(spec) = 'object' AND jsonb_typeof(spec->'types') = 'array' AND jsonb_array_length(spec->'types') > 0),
  CONSTRAINT statement_hold_requirements_satisfied_shape CHECK ((status = 'satisfied') = (satisfied_evidence IS NOT NULL AND satisfied_by IS NOT NULL AND satisfied_at IS NOT NULL)),
  CONSTRAINT statement_hold_requirements_waived_shape CHECK ((status = 'waived') = (waived_by_user_id IS NOT NULL AND waived_at IS NOT NULL AND length(btrim(coalesce(waived_reason, ''))) >= 8)),
  CONSTRAINT statement_hold_requirements_actor_shape CHECK (created_provenance IS NOT NULL OR created_by ~ '^[^@\s]+@[^@\s]+$')
);
COMMENT ON TABLE statement_hold_requirements IS 'association_record: the evidence a statement mailing hold needs before the owner can release it (migration 638). Never deleted; label and spec never edited; satisfied only with validated evidence; waived only by the owner.';
CREATE INDEX IF NOT EXISTS idx_statement_hold_requirements_hold ON statement_hold_requirements (hold_id);
ALTER TABLE statement_hold_requirements ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON statement_hold_requirements TO service_role;

CREATE OR REPLACE FUNCTION statement_hold_requirements_guard() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'statement_hold_requirements: a requirement is never deleted (only the owner can waive one)' USING ERRCODE = 'check_violation'; END IF;
  IF coalesce(current_setting('trusted.statement_hold_requirement', true), 'off') <> 'on' THEN
    RAISE EXCEPTION 'statement_hold_requirements: written only by statement_hold_requirement_add / _satisfy / _waive' USING ERRCODE = 'check_violation'; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.hold_id, NEW.label, NEW.spec, NEW.created_by, NEW.created_provenance, NEW.created_at) IS DISTINCT FROM (OLD.hold_id, OLD.label, OLD.spec, OLD.created_by, OLD.created_provenance, OLD.created_at) THEN
      RAISE EXCEPTION 'statement_hold_requirements: a requirement is never edited' USING ERRCODE = 'check_violation'; END IF;
    IF OLD.status <> 'open' THEN RAISE EXCEPTION 'statement_hold_requirements: a satisfied or waived requirement never changes' USING ERRCODE = 'check_violation'; END IF;
  END IF;
  RETURN NEW;
END $fn$;
DROP TRIGGER IF EXISTS trg_statement_hold_requirements_guard ON statement_hold_requirements;
CREATE TRIGGER trg_statement_hold_requirements_guard BEFORE INSERT OR UPDATE OR DELETE ON statement_hold_requirements
  FOR EACH ROW EXECUTE FUNCTION statement_hold_requirements_guard();

-- Does this evidence satisfy this requirement for this hold's lot? NULL = yes, else why not.
CREATE OR REPLACE FUNCTION statement_hold_requirement_check(p_req uuid, p_type text, p_id text) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $fn$
DECLARE r statement_hold_requirements%ROWTYPE; h statement_mail_holds%ROWTYPE; chk record; uid uuid; ok boolean;
BEGIN
  SELECT * INTO r FROM statement_hold_requirements WHERE id = p_req;
  IF NOT FOUND THEN RETURN 'no such requirement'; END IF;
  SELECT * INTO h FROM statement_mail_holds WHERE id = r.hold_id;
  IF NOT (r.spec->'types') ? p_type THEN RETURN format('%s is not an accepted kind of evidence for "%s"', p_type, r.label); END IF;
  IF r.spec ? 'id' AND lower(r.spec->>'id') <> lower(btrim(coalesce(p_id, ''))) THEN RETURN format('"%s" needs record %s', r.label, r.spec->>'id'); END IF;
  IF p_type = 'statement_run' THEN
    BEGIN uid := p_id::uuid; EXCEPTION WHEN others THEN RETURN 'the evidence id is not a valid id'; END;
    SELECT true INTO ok FROM statement_runs s WHERE s.id = uid AND s.community_id = h.community_id AND s.status IN ('built', 'approved', 'released') AND s.built_at > h.created_at;
    IF NOT coalesce(ok, false) THEN RETURN 'the statement run does not exist, is not built, is for another association, or predates the hold'; END IF;
    RETURN NULL;
  END IF;
  SELECT * INTO chk FROM statement_hold_evidence_check(h.id, p_type, p_id);
  IF chk.problem IS NOT NULL THEN RETURN chk.problem; END IF;
  IF p_type = 'audit_event' AND (r.spec ? 'contact_id' OR r.spec ? 'field_like' OR r.spec ? 'actor_persona') THEN
    uid := p_id::uuid;
    SELECT true INTO ok FROM audit_events a WHERE a.id = uid
      AND (NOT r.spec ? 'contact_id' OR a.entity_id = r.spec->>'contact_id')
      AND (NOT r.spec ? 'field_like' OR coalesce(a.field, '') ILIKE r.spec->>'field_like' OR coalesce(a.action, '') ILIKE r.spec->>'field_like')
      AND (NOT r.spec ? 'actor_persona' OR a.actor_persona = r.spec->>'actor_persona');
    IF NOT coalesce(ok, false) THEN RETURN format('the audit event does not match "%s" (contact, field or teammate)', r.label); END IF;
  END IF;
  RETURN NULL;
END $fn$;

CREATE OR REPLACE FUNCTION statement_hold_requirement_add(p_hold uuid, p_label text, p_spec jsonb, p_by text, p_provenance work_provenance)
RETURNS statement_hold_requirements
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE h statement_mail_holds%ROWTYPE; r statement_hold_requirements%ROWTYPE; t text;
BEGIN
  SELECT * INTO h FROM statement_mail_holds WHERE id = p_hold FOR UPDATE;
  IF NOT FOUND OR h.status <> 'active' THEN RAISE EXCEPTION 'requirements are added only to an active hold' USING ERRCODE = 'check_violation'; END IF;
  IF p_provenance IS NULL AND p_by !~ '^[^@\s]+@[^@\s]+$' THEN RAISE EXCEPTION 'an AI teammate or Claude Code must state its provenance' USING ERRCODE = 'check_violation'; END IF;
  IF (p_by ~* 'claude') <> (p_provenance IS NOT NULL AND p_provenance::text LIKE 'claude_code%') THEN RAISE EXCEPTION 'Claude Code work must carry a claude_code provenance, and only Claude Code work may' USING ERRCODE = 'check_violation'; END IF;
  FOR t IN SELECT jsonb_array_elements_text(coalesce(p_spec->'types', '[]'::jsonb)) LOOP
    IF t NOT IN ('email', 'audit_event', 'document', 'owner_of_record_correction', 'owner_of_record_correction_set', 'ownership_transfer', 'accounting_run', 'owner_authorization', 'statement_run') THEN
      RAISE EXCEPTION 'unknown evidence type % in the requirement', t USING ERRCODE = 'check_violation'; END IF;
  END LOOP;
  PERFORM set_config('trusted.statement_hold_requirement', 'on', true);
  INSERT INTO statement_hold_requirements (hold_id, label, spec, created_by, created_provenance) VALUES (p_hold, btrim(p_label), p_spec, btrim(p_by), p_provenance) RETURNING * INTO r;
  PERFORM set_config('trusted.statement_hold_requirement', 'off', true);
  RETURN r;
END $fn$;

CREATE OR REPLACE FUNCTION statement_hold_requirement_satisfy(p_req uuid, p_type text, p_id text, p_by text, p_provenance work_provenance)
RETURNS statement_hold_requirements
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE r statement_hold_requirements%ROWTYPE; why text;
BEGIN
  SELECT * INTO r FROM statement_hold_requirements WHERE id = p_req FOR UPDATE;
  IF NOT FOUND OR r.status <> 'open' THEN RAISE EXCEPTION 'only an open requirement is satisfied' USING ERRCODE = 'check_violation'; END IF;
  IF p_provenance IS NULL AND p_by !~ '^[^@\s]+@[^@\s]+$' THEN RAISE EXCEPTION 'an AI teammate or Claude Code must state its provenance' USING ERRCODE = 'check_violation'; END IF;
  IF (p_by ~* 'claude') <> (p_provenance IS NOT NULL AND p_provenance::text LIKE 'claude_code%') THEN RAISE EXCEPTION 'Claude Code work must carry a claude_code provenance, and only Claude Code work may' USING ERRCODE = 'check_violation'; END IF;
  why := statement_hold_requirement_check(p_req, p_type, p_id);
  IF why IS NOT NULL THEN RAISE EXCEPTION 'requirement not satisfied: %', why USING ERRCODE = 'check_violation'; END IF;
  PERFORM set_config('trusted.statement_hold_requirement', 'on', true);
  UPDATE statement_hold_requirements SET status = 'satisfied', satisfied_evidence = jsonb_build_object('type', p_type, 'id', btrim(p_id), 'validated_at', now()),
    satisfied_by = btrim(p_by), satisfied_provenance = p_provenance, satisfied_at = now() WHERE id = p_req RETURNING * INTO r;
  PERFORM set_config('trusted.statement_hold_requirement', 'off', true);
  RETURN r;
END $fn$;

-- Only the owner weakens a requirement set: he waives one requirement, from his active account, with a reason.
CREATE OR REPLACE FUNCTION statement_hold_requirement_waive(p_req uuid, p_owner_user_id uuid, p_reason text)
RETURNS statement_hold_requirements
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE r statement_hold_requirements%ROWTYPE;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM user_profiles u WHERE u.id = p_owner_user_id AND u.is_active IS NOT FALSE AND lower(u.email) = statement_run_owner_email()) THEN
    RAISE EXCEPTION 'only the account owner waives a hold requirement' USING ERRCODE = '42501'; END IF;
  SELECT * INTO r FROM statement_hold_requirements WHERE id = p_req FOR UPDATE;
  IF NOT FOUND OR r.status <> 'open' THEN RAISE EXCEPTION 'only an open requirement is waived' USING ERRCODE = 'check_violation'; END IF;
  PERFORM set_config('trusted.statement_hold_requirement', 'on', true);
  UPDATE statement_hold_requirements SET status = 'waived', waived_by_user_id = p_owner_user_id, waived_reason = btrim(p_reason), waived_at = now() WHERE id = p_req RETURNING * INTO r;
  PERFORM set_config('trusted.statement_hold_requirement', 'off', true);
  RETURN r;
END $fn$;

-- The release (replaces 636's): as before, plus a hold with requirements releases only when every requirement is
-- satisfied (its evidence re-checked now) or waived by the owner, AND the release is the owner's own authorization.
CREATE OR REPLACE FUNCTION statement_hold_release(p_hold uuid, p_evidence_type text, p_evidence_id text, p_released_by text, p_provenance work_provenance, p_reason text)
RETURNS statement_mail_holds
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE h statement_mail_holds%ROWTYPE; chk record; restricted boolean; req record; why text; n_req int; open_list text := '';
BEGIN
  SELECT * INTO h FROM statement_mail_holds WHERE id = p_hold FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'no such hold' USING ERRCODE = 'no_data_found'; END IF;
  IF h.status <> 'active' THEN RAISE EXCEPTION 'this hold is already released' USING ERRCODE = 'check_violation'; END IF;
  IF length(btrim(coalesce(p_reason, ''))) < 8 THEN RAISE EXCEPTION 'say how the issue was resolved (8 characters or more)' USING ERRCODE = 'check_violation'; END IF;
  IF length(btrim(coalesce(p_released_by, ''))) = 0 THEN RAISE EXCEPTION 'who is releasing the hold is required' USING ERRCODE = 'check_violation'; END IF;
  IF p_provenance IS NULL AND p_released_by !~ '^[^@\s]+@[^@\s]+$' THEN RAISE EXCEPTION 'an AI teammate or Claude Code must state its provenance' USING ERRCODE = 'check_violation'; END IF;
  IF (p_released_by ~* 'claude') <> (p_provenance IS NOT NULL AND p_provenance::text LIKE 'claude_code%') THEN
    RAISE EXCEPTION 'Claude Code work must carry a claude_code provenance, and only Claude Code work may' USING ERRCODE = 'check_violation'; END IF;
  -- Release requirements (638): every one satisfied (evidence still valid) or waived by the owner.
  SELECT count(*) INTO n_req FROM statement_hold_requirements WHERE hold_id = h.id;
  IF n_req > 0 THEN
    FOR req IN SELECT * FROM statement_hold_requirements WHERE hold_id = h.id ORDER BY created_at LOOP
      IF req.status = 'waived' THEN CONTINUE; END IF;
      IF req.status = 'open' THEN open_list := open_list || '; ' || req.label; CONTINUE; END IF;
      why := statement_hold_requirement_check(req.id, req.satisfied_evidence->>'type', req.satisfied_evidence->>'id');
      IF why IS NOT NULL THEN open_list := open_list || '; ' || req.label || ' (evidence no longer valid: ' || why || ')'; END IF;
    END LOOP;
    IF open_list <> '' THEN RAISE EXCEPTION 'release refused: required items not yet verified: %', substr(open_list, 3) USING ERRCODE = '42501'; END IF;
    IF p_evidence_type NOT IN ('owner_in_app', 'owner_authorization') THEN
      RAISE EXCEPTION 'release refused: this hold has release requirements, so the release must be the owner''s own authorization (his signed-in release or his owner authorization)' USING ERRCODE = '42501'; END IF;
  END IF;
  IF p_evidence_type = 'owner_in_app' THEN
    IF p_provenance IS NOT NULL OR lower(btrim(p_released_by)) <> statement_run_owner_email()
       OR NOT EXISTS (SELECT 1 FROM user_profiles u WHERE u.id::text = btrim(p_evidence_id) AND u.is_active IS NOT FALSE AND lower(u.email) = statement_run_owner_email()) THEN
      RAISE EXCEPTION 'release refused: owner_in_app is the owner''s own release from his signed-in account' USING ERRCODE = '42501'; END IF;
    SELECT NULL::text AS problem, true AS owner_ok, NULL::uuid AS authorization_id INTO chk;
  ELSE
    SELECT * INTO chk FROM statement_hold_evidence_check(p_hold, p_evidence_type, p_evidence_id);
  END IF;
  IF chk.problem IS NOT NULL THEN RAISE EXCEPTION 'release refused: %', chk.problem USING ERRCODE = 'check_violation'; END IF;
  restricted := statement_hold_is_restricted(h.reason_category, h.reserved_for_owner);
  IF restricted AND NOT chk.owner_ok THEN
    RAISE EXCEPTION 'release refused: a % hold% is released only on the owner''s approval (his owner authorization, an applied owner-of-record correction, a transfer he approved or an accounting run posted on his approval)',
      replace(h.reason_category, '_', ' '), CASE WHEN h.reserved_for_owner THEN ' reserved for the owner' ELSE '' END USING ERRCODE = '42501'; END IF;
  PERFORM set_config('trusted.statement_hold_release', 'on', true);
  UPDATE statement_mail_holds SET status = 'released', released_at = now(), released_by = btrim(p_released_by), release_reason = btrim(p_reason), released_provenance = p_provenance,
    release_evidence = jsonb_build_object('type', p_evidence_type, 'id', btrim(p_evidence_id), 'owner_approved', chk.owner_ok, 'restricted', restricted, 'validated_at', now(),
      'requirements', (SELECT coalesce(jsonb_agg(jsonb_build_object('label', q.label, 'status', q.status, 'evidence', q.satisfied_evidence, 'satisfied_by', q.satisfied_by, 'waived_reason', q.waived_reason) ORDER BY q.created_at), '[]'::jsonb) FROM statement_hold_requirements q WHERE q.hold_id = h.id)),
    release_authorization_id = chk.authorization_id
   WHERE id = p_hold RETURNING * INTO h;
  PERFORM set_config('trusted.statement_hold_release', 'off', true);
  RETURN h;
END $fn$;

REVOKE ALL ON FUNCTION statement_hold_requirement_check(uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION statement_hold_requirement_add(uuid, text, jsonb, text, work_provenance) FROM PUBLIC;
REVOKE ALL ON FUNCTION statement_hold_requirement_satisfy(uuid, text, text, text, work_provenance) FROM PUBLIC;
REVOKE ALL ON FUNCTION statement_hold_requirement_waive(uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION statement_hold_requirement_check(uuid, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION statement_hold_requirement_add(uuid, text, jsonb, text, work_provenance) TO service_role;
GRANT EXECUTE ON FUNCTION statement_hold_requirement_satisfy(uuid, text, text, text, work_provenance) TO service_role;
GRANT EXECUTE ON FUNCTION statement_hold_requirement_waive(uuid, uuid, text) TO service_role;

COMMIT;
