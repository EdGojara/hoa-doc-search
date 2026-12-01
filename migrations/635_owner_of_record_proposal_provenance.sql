-- ============================================================================
-- 635_owner_of_record_proposal_provenance.sql  (Ed Gojara 2026-12-01)
-- ----------------------------------------------------------------------------
-- Ed: "Do not represent Claude Code preparation as production Kat or Amanda
-- activity" (and so Reese). The owner-of-record proposals of 626 / 630 named
-- only the principal (ai-team:reese), so a Claude Code session calling the
-- functions with Reese's principal was recorded as Reese's work. The first
-- five such rows were corrected with append-only notes in
-- record_provenance_notes (migration 631); this migration makes it impossible
-- to happen again:
--   * owner_of_record_corrections and owner_of_record_correction_sets gain
--     provenance (work_provenance, migration 631). Existing rows stay NULL
--     (their correcting notes stand); the column never defaults.
--   * The propose functions are REPLACED by versions with a REQUIRED
--     p_provenance argument (no default; the old signatures are dropped, so a
--     caller cannot omit it). An AI principal must state teammate_independent,
--     teammate_with_human_approval, claude_code_assisted or claude_code_direct;
--     an employee's proposal can never claim a teammate provenance.
--   * The guards refuse an AI principal's row without provenance and keep
--     provenance fixed once written.
-- Not changed: apply, execute, requests, the corrections already proposed.
-- Record ownership: association_record. No rows change.
-- ============================================================================
BEGIN;

ALTER TABLE owner_of_record_corrections ADD COLUMN IF NOT EXISTS provenance work_provenance;
ALTER TABLE owner_of_record_correction_sets ADD COLUMN IF NOT EXISTS provenance work_provenance;
COMMENT ON COLUMN owner_of_record_corrections.provenance IS 'Who actually prepared this proposal (migration 635). Required for an AI principal; NULL only on rows before 635, whose corrections live in record_provenance_notes.';
COMMENT ON COLUMN owner_of_record_correction_sets.provenance IS 'Who actually prepared this set (migration 635). Required for an AI principal; NULL only on rows before 635, whose corrections live in record_provenance_notes.';

-- The guards of 626 / 630, plus provenance (required for an AI principal, fixed once written).
CREATE OR REPLACE FUNCTION owner_of_record_corrections_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'owner-of-record corrections are permanent' USING ERRCODE = 'check_violation'; END IF;
  IF coalesce(current_setting('trusted.owner_of_record_correction_writer', true), '') <> 'on' THEN
    RAISE EXCEPTION 'owner-of-record corrections are written only by their functions' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'proposed' OR NEW.authorization_id IS NOT NULL OR NEW.applied_at IS NOT NULL OR NEW.withdrawn_at IS NOT NULL THEN
      RAISE EXCEPTION 'an owner-of-record correction is created as a proposal' USING ERRCODE = 'check_violation';
    END IF;
    -- 635: an AI principal's proposal states who actually prepared it; never the teammate's name alone.
    IF NEW.proposed_by_kind = 'ai' AND (NEW.provenance IS NULL OR NEW.provenance = 'unknown_external_to_pipeline') THEN
      RAISE EXCEPTION 'owner-of-record correction: an AI principal''s proposal must state its provenance (teammate_* or claude_code_*)' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.community_id, NEW.property_id, NEW.operation, NEW.spec, NEW.restamp_row_ids, NEW.evidence, NEW.reason, NEW.proposed_by_kind, NEW.proposed_by,
      NEW.proposed_by_name, NEW.proposed_at, NEW.state_sha256, NEW.before_state, NEW.planned, NEW.idempotency_key, NEW.provenance)
     IS DISTINCT FROM (OLD.id, OLD.community_id, OLD.property_id, OLD.operation, OLD.spec, OLD.restamp_row_ids, OLD.evidence, OLD.reason, OLD.proposed_by_kind, OLD.proposed_by,
      OLD.proposed_by_name, OLD.proposed_at, OLD.state_sha256, OLD.before_state, OLD.planned, OLD.idempotency_key, OLD.provenance) THEN
    RAISE EXCEPTION 'a proposed owner-of-record correction is fixed; withdraw it and propose again' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT (OLD.status = 'proposed' AND NEW.status IN ('applied', 'withdrawn')) THEN
    RAISE EXCEPTION 'an owner-of-record correction cannot move from % to %', OLD.status, NEW.status USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $fn$;

CREATE OR REPLACE FUNCTION owner_of_record_correction_sets_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'owner-of-record correction sets are permanent' USING ERRCODE = 'check_violation'; END IF;
  IF coalesce(current_setting('trusted.owner_of_record_correction_writer', true), '') <> 'on' THEN
    RAISE EXCEPTION 'owner-of-record correction sets are written only by their functions' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'proposed' OR NEW.authorization_id IS NOT NULL OR NEW.applied_at IS NOT NULL OR NEW.withdrawn_at IS NOT NULL THEN
      RAISE EXCEPTION 'an owner-of-record correction set is created as a proposal' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.proposed_by_kind = 'ai' AND (NEW.provenance IS NULL OR NEW.provenance = 'unknown_external_to_pipeline') THEN
      RAISE EXCEPTION 'owner-of-record correction set: an AI principal''s proposal must state its provenance (teammate_* or claude_code_*)' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.community_id, NEW.correction_ids, NEW.reason, NEW.proposed_by_kind, NEW.proposed_by, NEW.proposed_by_name, NEW.proposed_at, NEW.planned, NEW.idempotency_key, NEW.provenance)
     IS DISTINCT FROM (OLD.id, OLD.community_id, OLD.correction_ids, OLD.reason, OLD.proposed_by_kind, OLD.proposed_by, OLD.proposed_by_name, OLD.proposed_at, OLD.planned, OLD.idempotency_key, OLD.provenance) THEN
    RAISE EXCEPTION 'a proposed correction set is fixed; withdraw it and propose again' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT (OLD.status = 'proposed' AND NEW.status IN ('applied', 'withdrawn')) THEN
    RAISE EXCEPTION 'a correction set cannot move from % to %', OLD.status, NEW.status USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $fn$;

-- Propose: the 626 / 630 functions with a REQUIRED provenance argument. The old signatures are dropped.
DROP FUNCTION IF EXISTS owner_of_record_correction_set_propose(jsonb, text, text);
DROP FUNCTION IF EXISTS owner_of_record_correction_propose(uuid, text, jsonb, uuid[], jsonb, text, text);
CREATE OR REPLACE FUNCTION owner_of_record_correction_propose(p_property uuid, p_operation text, p_spec jsonb, p_restamp_row_ids uuid[], p_evidence jsonb, p_reason text, p_proposed_by text, p_provenance work_provenance)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE who jsonb; prop properties%ROWTYPE; spec jsonb; ev jsonb := coalesce(p_evidence, '{}'::jsonb); restamp uuid[]; key text; ex owner_of_record_corrections%ROWTYPE;
  plan jsonb; st jsonb; new_id uuid; extra uuid[];
BEGIN
  who := owner_of_record_principal(p_proposed_by);
  -- 635: who actually prepared this. An AI principal (Reese) always states it; a Claude Code session records claude_code_*.
  IF who->>'kind' = 'ai' AND (p_provenance IS NULL OR p_provenance = 'unknown_external_to_pipeline') THEN
    RAISE EXCEPTION 'owner_of_record: state who prepared this proposal (p_provenance: teammate_independent, teammate_with_human_approval, claude_code_assisted or claude_code_direct)' USING ERRCODE = 'check_violation'; END IF;
  IF who->>'kind' = 'staff' AND p_provenance IN ('teammate_independent', 'teammate_with_human_approval') THEN
    RAISE EXCEPTION 'owner_of_record: an employee''s proposal is not a teammate''s' USING ERRCODE = 'check_violation'; END IF;
  SELECT * INTO prop FROM properties WHERE id = p_property;
  IF NOT FOUND THEN RAISE EXCEPTION 'owner_of_record: no such lot' USING ERRCODE = 'check_violation'; END IF;
  IF length(btrim(coalesce(p_reason, ''))) NOT BETWEEN 10 AND 2000 THEN RAISE EXCEPTION 'owner_of_record: say why (10 to 2000 characters)' USING ERRCODE = 'check_violation'; END IF;
  IF jsonb_typeof(ev) <> 'object' OR length(btrim(coalesce(ev->>'basis', ''))) < 10
     OR NOT (ev ?| ARRAY['deed_instrument', 'appraisal_record', 'resale_certificate', 'county_roll', 'document_id']) THEN
    RAISE EXCEPTION 'owner_of_record: evidence needs a basis and at least one record (deed_instrument, appraisal_record, resale_certificate, county_roll or document_id)' USING ERRCODE = 'check_violation'; END IF;
  -- Only the keys each operation knows; ids and dates in canonical form.
  IF p_operation = 'reassign_tenure_owner' THEN
    IF length(btrim(coalesce(ev->>'effective_date_basis', ''))) < 5 THEN RAISE EXCEPTION 'owner_of_record: evidence must say what fixes the effective date (effective_date_basis)' USING ERRCODE = 'check_violation'; END IF;
    spec := jsonb_strip_nulls(jsonb_build_object('tenure_id', (p_spec->>'tenure_id')::uuid, 'effective_date', (p_spec->>'effective_date')::date,
      'prior_start_date', (p_spec->>'prior_start_date')::date, 'vesting', nullif(btrim(coalesce(p_spec->>'vesting', '')), ''),
      'new_owner', CASE WHEN p_spec->'new_owner' ? 'contact_id' THEN jsonb_build_object('contact_id', (p_spec->'new_owner'->>'contact_id')::uuid)
                        ELSE jsonb_strip_nulls(jsonb_build_object('full_name', btrim(p_spec->'new_owner'->>'full_name'), 'mailing_address', nullif(btrim(coalesce(p_spec->'new_owner'->>'mailing_address', '')), ''))) END));
  ELSIF p_operation = 'repoint_ownership' THEN
    spec := jsonb_build_object('ownership_id', (p_spec->>'ownership_id')::uuid, 'from_contact_id', (p_spec->>'from_contact_id')::uuid,
      'to', CASE WHEN p_spec->'to' ? 'contact_id' THEN jsonb_build_object('contact_id', (p_spec->'to'->>'contact_id')::uuid)
                 ELSE jsonb_strip_nulls(jsonb_build_object('full_name', btrim(p_spec->'to'->>'full_name'), 'mailing_address', nullif(btrim(coalesce(p_spec->'to'->>'mailing_address', '')), ''))) END);
  ELSE
    RAISE EXCEPTION 'owner_of_record: unknown operation %', p_operation USING ERRCODE = 'check_violation';
  END IF;
  restamp := ARRAY(SELECT DISTINCT x FROM unnest(coalesce(p_restamp_row_ids, '{}'::uuid[])) x ORDER BY x);
  extra := ARRAY(SELECT x::uuid FROM (VALUES (spec->'new_owner'->>'contact_id'), (spec->'to'->>'contact_id')) v(x) WHERE x IS NOT NULL);
  st := owner_of_record_lot_state(p_property, extra);
  key := conversion_sha256_jsonb(jsonb_build_object('property_id', p_property, 'operation', p_operation, 'spec', spec, 'restamp', to_jsonb(restamp), 'state', st));
  -- Idempotent: the same correction against the same records is one proposal.
  SELECT * INTO ex FROM owner_of_record_corrections WHERE idempotency_key = key;
  IF FOUND THEN RETURN jsonb_build_object('id', ex.id, 'status', ex.status, 'existing', true, 'provenance', ex.provenance, 'planned', ex.planned); END IF;
  plan := owner_of_record_correction_preview(p_property, p_operation, spec, restamp, NULL);
  IF NOT coalesce((plan->>'ok')::boolean, false) THEN
    RAISE EXCEPTION 'owner_of_record: the dry run refused this correction: %', plan->>'error' USING ERRCODE = 'check_violation'; END IF;
  PERFORM set_config('trusted.owner_of_record_correction_writer', 'on', true);
  INSERT INTO owner_of_record_corrections (community_id, property_id, operation, spec, restamp_row_ids, evidence, reason, proposed_by_kind, proposed_by, proposed_by_name,
    state_sha256, before_state, planned, idempotency_key, provenance)
  VALUES (prop.community_id, p_property, p_operation, spec, restamp, ev, btrim(p_reason), who->>'kind', who->>'id', who->>'name',
    conversion_sha256_jsonb(st), st, plan, key, p_provenance)
  RETURNING id INTO new_id;
  PERFORM set_config('trusted.owner_of_record_correction_writer', 'off', true);
  RETURN jsonb_build_object('id', new_id, 'status', 'proposed', 'existing', false, 'provenance', p_provenance, 'fingerprint', owner_of_record_correction_sha256(new_id), 'planned', plan);
END $fn$;

CREATE OR REPLACE FUNCTION owner_of_record_correction_set_propose(p_members jsonb, p_reason text, p_proposed_by text, p_provenance work_provenance)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE who jsonb; x jsonb; r jsonb; ids uuid[] := '{}'; comm uuid; c owner_of_record_corrections%ROWTYPE; plan jsonb; key text; ex owner_of_record_correction_sets%ROWTYPE; new_id uuid; n int := 0;
BEGIN
  who := owner_of_record_principal(p_proposed_by);
  -- 635: who actually prepared this. An AI principal (Reese) always states it; a Claude Code session records claude_code_*.
  IF who->>'kind' = 'ai' AND (p_provenance IS NULL OR p_provenance = 'unknown_external_to_pipeline') THEN
    RAISE EXCEPTION 'owner_of_record: state who prepared this proposal (p_provenance: teammate_independent, teammate_with_human_approval, claude_code_assisted or claude_code_direct)' USING ERRCODE = 'check_violation'; END IF;
  IF who->>'kind' = 'staff' AND p_provenance IN ('teammate_independent', 'teammate_with_human_approval') THEN
    RAISE EXCEPTION 'owner_of_record: an employee''s proposal is not a teammate''s' USING ERRCODE = 'check_violation'; END IF;
  IF length(btrim(coalesce(p_reason, ''))) NOT BETWEEN 10 AND 2000 THEN RAISE EXCEPTION 'owner_of_record: say why these corrections belong together (10 to 2000 characters)' USING ERRCODE = 'check_violation'; END IF;
  IF p_members IS NULL OR jsonb_typeof(p_members) <> 'array' OR jsonb_array_length(p_members) NOT BETWEEN 2 AND 10 THEN
    RAISE EXCEPTION 'owner_of_record: a correction set has 2 to 10 members' USING ERRCODE = 'check_violation'; END IF;
  FOR x IN SELECT * FROM jsonb_array_elements(p_members) LOOP
    n := n + 1;
    r := owner_of_record_correction_propose((x->>'property_id')::uuid, x->>'operation', x->'spec',
           ARRAY(SELECT jsonb_array_elements_text(coalesce(x->'restamp_row_ids', '[]'::jsonb))::uuid), x->'evidence', coalesce(x->>'reason', p_reason), p_proposed_by, p_provenance);
    SELECT * INTO c FROM owner_of_record_corrections WHERE id = (r->>'id')::uuid;
    IF c.status <> 'proposed' THEN RAISE EXCEPTION 'owner_of_record: member % is already %', n, c.status USING ERRCODE = 'check_violation'; END IF;
    IF comm IS NULL THEN comm := c.community_id; ELSIF comm <> c.community_id THEN RAISE EXCEPTION 'owner_of_record: a correction set stays within one association' USING ERRCODE = 'check_violation'; END IF;
    IF EXISTS (SELECT 1 FROM owner_of_record_corrections o WHERE o.id = ANY (ids) AND o.property_id = c.property_id) THEN
      RAISE EXCEPTION 'owner_of_record: a correction set corrects each lot once' USING ERRCODE = 'check_violation'; END IF;
    ids := ids || c.id;
  END LOOP;
  key := conversion_sha256_jsonb(jsonb_build_object('members', to_jsonb(ids)));
  SELECT * INTO ex FROM owner_of_record_correction_sets WHERE idempotency_key = key;
  IF FOUND THEN RETURN jsonb_build_object('id', ex.id, 'status', ex.status, 'existing', true, 'planned', ex.planned); END IF;
  IF EXISTS (SELECT 1 FROM owner_of_record_correction_sets s WHERE s.status = 'proposed' AND s.correction_ids && ids) THEN
    RAISE EXCEPTION 'owner_of_record: a member already belongs to another proposed set' USING ERRCODE = 'check_violation'; END IF;
  IF EXISTS (SELECT 1 FROM owner_authorizations a WHERE a.scope = 'owner_of_record_corrections' AND a.status IN ('requested', 'authorized') AND now() <= a.expires_at
              AND (a.items->0->>'correction_id')::uuid = ANY (ids)) THEN
    RAISE EXCEPTION 'owner_of_record: a member is already waiting for the owner on its own; let that request expire first' USING ERRCODE = 'check_violation'; END IF;
  plan := owner_of_record_correction_set_preview(ids);
  IF NOT coalesce((plan->>'ok')::boolean, false) THEN
    RAISE EXCEPTION 'owner_of_record: the set dry run refused these corrections together: %', plan->>'error' USING ERRCODE = 'check_violation'; END IF;
  PERFORM set_config('trusted.owner_of_record_correction_writer', 'on', true);
  INSERT INTO owner_of_record_correction_sets (community_id, correction_ids, reason, proposed_by_kind, proposed_by, proposed_by_name, planned, idempotency_key, provenance)
  VALUES (comm, ids, btrim(p_reason), who->>'kind', who->>'id', who->>'name', plan, key, p_provenance)
  RETURNING id INTO new_id;
  PERFORM set_config('trusted.owner_of_record_correction_writer', 'off', true);
  RETURN jsonb_build_object('id', new_id, 'status', 'proposed', 'existing', false, 'provenance', p_provenance, 'correction_ids', to_jsonb(ids), 'fingerprint', owner_of_record_correction_set_sha256(new_id), 'planned', plan);
END $fn$;

REVOKE ALL ON FUNCTION owner_of_record_correction_propose(uuid, text, jsonb, uuid[], jsonb, text, text, work_provenance),
  owner_of_record_correction_set_propose(jsonb, text, text, work_provenance) FROM PUBLIC;
DO $g$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION owner_of_record_correction_propose(uuid, text, jsonb, uuid[], jsonb, text, text, work_provenance),
      owner_of_record_correction_set_propose(jsonb, text, text, work_provenance) FROM anon, authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION owner_of_record_correction_propose(uuid, text, jsonb, uuid[], jsonb, text, text, work_provenance),
      owner_of_record_correction_set_propose(jsonb, text, text, work_provenance) TO service_role';
  END IF;
END $g$;

COMMIT;
