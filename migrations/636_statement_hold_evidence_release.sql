-- ============================================================================
-- 636_statement_hold_evidence_release.sql  (Ed 2026-12-01)
-- ----------------------------------------------------------------------------
-- Ed 12/1: "A hold cannot be released merely by entering a reason. There must be
-- supporting evidence that the underlying issue has been resolved. Counsel holds,
-- owner-of-record corrections and matters specifically reserved for my decision must
-- retain their existing approval requirements. ... Do not require a second approval
-- for a hold resolved through an accounting or ownership correction I have already
-- approved." And: Amanda reviews open holds, assigns responsibility, sets deadlines and
-- follows up.
--
-- 1) statement_mail_holds gains: reserved_for_owner (a hold Ed reserved for his own
--    decision), assigned_to / follow_up_due / objective_id / last_reviewed_at (Amanda's
--    review), release_evidence (the evidence the release rests on, as validated) and
--    release_authorization_id (the owner authorization, when that is the evidence).
-- 2) statement_hold_release(): the ONLY way a hold is released. It validates the
--    evidence exists and relates to that lot:
--      email            email_messages: resolved to the lot, or naming its account or street
--      audit_event      audit_events: on the lot or its owner contact, or naming it
--      document         documents: metadata naming the lot, account or street
--      owner_of_record_correction / owner_of_record_correction_set: applied, for this lot
--      ownership_transfer   ownership_change_proposals: approved, for this lot
--      accounting_run   accounting_runs: posted, in this community, naming this lot
--      owner_authorization  owner_authorizations: authorized or executed by the owner,
--                           naming this lot
--    RESTRICTED holds (categories legal, counsel_review, ownership, owner_decision, or
--    reserved_for_owner) release only on evidence the OWNER approved: his owner
--    authorization, an applied owner-of-record correction or set, a transfer he
--    approved, or an accounting run posted on his approval. No second approval is
--    needed when that evidence exists. Routine holds release on any valid evidence.
--    owner_in_app: the owner releasing it himself from his signed-in account (the route is
--    owner-gated; the database checks his account) is his approval.
--    A teammate or Claude Code states its provenance; a NULL provenance is a signed-in
--    person named by email.
-- 3) The guard: a release happens only inside statement_hold_release; on an active hold
--    only the review fields may change (and reserved_for_owner only from false to true).
--
-- No other table changes. Existing holds keep every value; none is released.
-- ============================================================================
BEGIN;

ALTER TABLE statement_mail_holds ADD COLUMN IF NOT EXISTS reserved_for_owner boolean NOT NULL DEFAULT false;
ALTER TABLE statement_mail_holds ADD COLUMN IF NOT EXISTS assigned_to text;
ALTER TABLE statement_mail_holds ADD COLUMN IF NOT EXISTS follow_up_due date;
ALTER TABLE statement_mail_holds ADD COLUMN IF NOT EXISTS objective_id uuid;
ALTER TABLE statement_mail_holds ADD COLUMN IF NOT EXISTS last_reviewed_at timestamptz;
ALTER TABLE statement_mail_holds ADD COLUMN IF NOT EXISTS release_evidence jsonb;
ALTER TABLE statement_mail_holds ADD COLUMN IF NOT EXISTS release_authorization_id uuid;
ALTER TABLE statement_mail_holds ADD CONSTRAINT statement_mail_holds_release_evidence CHECK (status <> 'released' OR (release_evidence IS NOT NULL AND jsonb_typeof(release_evidence) = 'object'));

CREATE OR REPLACE FUNCTION statement_hold_is_restricted(p_category text, p_reserved boolean) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $fn$ SELECT p_category IN ('legal', 'counsel_review', 'ownership', 'owner_decision') OR coalesce(p_reserved, false) $fn$;

-- Does the evidence exist and relate to the hold's lot? Returns NULL when it does, else why not.
-- owner_ok is set when the OWNER approved the evidence (what a restricted hold needs).
CREATE OR REPLACE FUNCTION statement_hold_evidence_check(p_hold uuid, p_type text, p_id text, OUT problem text, OUT owner_ok boolean, OUT authorization_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $fn$
DECLARE h statement_mail_holds%ROWTYPE; street text; pat text[]; owner text := statement_run_owner_email(); hit boolean := false; uid uuid;
BEGIN
  owner_ok := false; authorization_id := NULL;
  SELECT * INTO h FROM statement_mail_holds WHERE id = p_hold;
  IF NOT FOUND THEN problem := 'no such hold'; RETURN; END IF;
  IF coalesce(btrim(p_id), '') = '' THEN problem := 'an evidence id is required'; RETURN; END IF;
  SELECT lower(street_address) INTO street FROM properties WHERE id = h.property_id;
  pat := ARRAY['%' || h.account_number || '%', '%' || coalesce(h.property_id::text, h.account_number) || '%', '%' || coalesce(nullif(street, ''), h.account_number) || '%'];
  IF p_type IN ('email', 'audit_event', 'owner_of_record_correction', 'owner_of_record_correction_set', 'ownership_transfer', 'accounting_run', 'owner_authorization') THEN
    BEGIN uid := p_id::uuid; EXCEPTION WHEN others THEN problem := 'the evidence id is not a valid id'; RETURN; END;
  END IF;
  IF p_type = 'email' THEN
    SELECT true INTO hit FROM email_messages e WHERE e.id = uid
      AND (e.resolved_property_id = h.property_id OR lower(coalesce(e.subject, '') || ' ' || coalesce(e.body_full, e.body_preview, '')) LIKE ANY (pat));
  ELSIF p_type = 'audit_event' THEN
    SELECT true INTO hit FROM audit_events a WHERE a.id = uid
      AND (a.entity_id = h.property_id::text OR a.entity_id IN (SELECT po.contact_id::text FROM property_ownerships po WHERE po.property_id = h.property_id)
           OR lower(coalesce(a.reason, '') || ' ' || coalesce(a.new_value::text, '') || ' ' || coalesce(a.evidence::text, '')) LIKE ANY (pat));
  ELSIF p_type = 'document' THEN
    SELECT true INTO hit FROM documents d WHERE d.id::text = btrim(p_id) AND lower(coalesce(d.metadata::text, '')) LIKE ANY (pat);
  ELSIF p_type = 'owner_of_record_correction' THEN
    SELECT true, c.authorization_id INTO hit, authorization_id FROM owner_of_record_corrections c WHERE c.id = uid AND c.status = 'applied' AND c.property_id = h.property_id;
    owner_ok := coalesce(hit, false);
  ELSIF p_type = 'owner_of_record_correction_set' THEN
    SELECT true, s.authorization_id INTO hit, authorization_id FROM owner_of_record_correction_sets s WHERE s.id = uid AND s.status = 'applied'
      AND EXISTS (SELECT 1 FROM owner_of_record_corrections c WHERE c.id = ANY (s.correction_ids) AND c.property_id = h.property_id);
    owner_ok := coalesce(hit, false);
  ELSIF p_type = 'ownership_transfer' THEN
    SELECT true, (lower(coalesce(p.reviewed_by, '')) LIKE '%' || owner || '%' OR p.approval_authorization_id IS NOT NULL) INTO hit, owner_ok
      FROM ownership_change_proposals p WHERE p.id = uid AND p.status = 'approved' AND p.property_id = h.property_id;
  ELSIF p_type = 'accounting_run' THEN
    SELECT true, lower(coalesce(r.approved_by, '')) LIKE '%' || owner || '%' INTO hit, owner_ok
      FROM accounting_runs r WHERE r.id = uid AND r.status = 'posted' AND r.community_id = h.community_id
      AND (r.preview::text || ' ' || coalesce(r.result::text, '')) LIKE '%' || h.property_id::text || '%';
  ELSIF p_type = 'owner_authorization' THEN
    SELECT true, true, a.id INTO hit, owner_ok, authorization_id FROM owner_authorizations a WHERE a.id = uid AND a.status IN ('authorized', 'executed')
      AND lower(coalesce(a.authorized_by_email, '')) = owner
      AND lower(coalesce(a.items::text, '') || ' ' || coalesce(a.summary, '') || ' ' || coalesce(a.subject, '')) LIKE ANY (pat);
  ELSE
    problem := 'evidence type must be email, audit_event, document, owner_of_record_correction, owner_of_record_correction_set, ownership_transfer, accounting_run or owner_authorization'; RETURN;
  END IF;
  IF NOT coalesce(hit, false) THEN problem := format('%s %s does not exist, is not final, or does not relate to account %s', p_type, p_id, h.account_number); owner_ok := false; RETURN; END IF;
  owner_ok := coalesce(owner_ok, false);
  problem := NULL;
END $fn$;

-- The only release path.
CREATE OR REPLACE FUNCTION statement_hold_release(p_hold uuid, p_evidence_type text, p_evidence_id text, p_released_by text, p_provenance work_provenance, p_reason text)
RETURNS statement_mail_holds
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE h statement_mail_holds%ROWTYPE; chk record; restricted boolean;
BEGIN
  SELECT * INTO h FROM statement_mail_holds WHERE id = p_hold FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'no such hold' USING ERRCODE = 'no_data_found'; END IF;
  IF h.status <> 'active' THEN RAISE EXCEPTION 'this hold is already released' USING ERRCODE = 'check_violation'; END IF;
  IF length(btrim(coalesce(p_reason, ''))) < 8 THEN RAISE EXCEPTION 'say how the issue was resolved (8 characters or more)' USING ERRCODE = 'check_violation'; END IF;
  IF length(btrim(coalesce(p_released_by, ''))) = 0 THEN RAISE EXCEPTION 'who is releasing the hold is required' USING ERRCODE = 'check_violation'; END IF;
  IF p_provenance IS NULL AND p_released_by !~ '^[^@\s]+@[^@\s]+$' THEN RAISE EXCEPTION 'an AI teammate or Claude Code must state its provenance' USING ERRCODE = 'check_violation'; END IF;
  IF (p_released_by ~* 'claude') <> (p_provenance IS NOT NULL AND p_provenance::text LIKE 'claude_code%') THEN
    RAISE EXCEPTION 'Claude Code work must carry a claude_code provenance, and only Claude Code work may' USING ERRCODE = 'check_violation'; END IF;
  IF p_evidence_type = 'owner_in_app' THEN
    -- The owner releasing it himself from his signed-in account (the route is owner-gated; the database checks the
    -- account): the release IS his approval. Evidence id = his user id.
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
    release_evidence = jsonb_build_object('type', p_evidence_type, 'id', btrim(p_evidence_id), 'owner_approved', chk.owner_ok, 'restricted', restricted, 'validated_at', now()),
    release_authorization_id = chk.authorization_id
   WHERE id = p_hold RETURNING * INTO h;
  PERFORM set_config('trusted.statement_hold_release', 'off', true);
  RETURN h;
END $fn$;
REVOKE ALL ON FUNCTION statement_hold_release(uuid, text, text, text, work_provenance, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION statement_hold_release(uuid, text, text, text, work_provenance, text) TO service_role;
REVOKE ALL ON FUNCTION statement_hold_evidence_check(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION statement_hold_evidence_check(uuid, text, text) TO service_role;

-- The guard (replaces 629's): releases only through statement_hold_release; on an active hold only Amanda's review
-- fields change, and a hold can be reserved for the owner but never un-reserved.
CREATE OR REPLACE FUNCTION statement_mail_holds_guard() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'statement_mail_holds: a hold is never deleted; release it with evidence' USING ERRCODE = 'check_violation'; END IF;
  IF (NEW.community_id, NEW.property_id, NEW.account_number, NEW.fiscal_year, NEW.reason_category, NEW.reason, NEW.resolution_owner, NEW.source, NEW.source_file, NEW.source_sha256, NEW.import_batch_id, NEW.created_by, NEW.created_provenance, NEW.created_at)
     IS DISTINCT FROM (OLD.community_id, OLD.property_id, OLD.account_number, OLD.fiscal_year, OLD.reason_category, OLD.reason, OLD.resolution_owner, OLD.source, OLD.source_file, OLD.source_sha256, OLD.import_batch_id, OLD.created_by, OLD.created_provenance, OLD.created_at) THEN
    RAISE EXCEPTION 'statement_mail_holds: a hold''s record is never edited; release it and record a new one' USING ERRCODE = 'check_violation';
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
