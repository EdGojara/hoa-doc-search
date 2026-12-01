-- ============================================================================
-- 630_owner_of_record_correction_sets.sql  (Ed Gojara 2026-12-01)
-- ----------------------------------------------------------------------------
-- Extends migration 626 (owner-of-record corrections) to corrections that
-- span more than one lot and must happen together, e.g. two households
-- recorded on each other's lots (a swap). Applied one lot at a time, the
-- second correction would always be refused: the first one changes the
-- records the second was approved against (the contacts' other lots are part
-- of each lot's fingerprint), and in between one person would be recorded on
-- both lots. A swap is therefore ONE correction set:
--
--   owner_of_record_correction_set_propose()   2 to 10 member corrections on
--       distinct lots of one association, each proposed through the 626
--       propose function (same evidence and principal rules), then dry-run
--       TOGETHER in order (every member's writes and invariants, rolled back).
--   owner_authorization_request_owner_of_record_correction_set()   one owner
--       authorization request (scope owner_of_record_corrections) for the
--       whole set, with one fingerprint over every member.
--   owner_of_record_correction_set_apply()   only with the owner's in-app or
--       verified-chat authorization of exactly that set and fingerprint: every
--       member is applied through the 626 execute function in ONE
--       transaction, in order, each proving its own invariants; any failure
--       rolls back the whole set. A second apply is a no-op.
--   owner_of_record_correction_set_dry_run() / _set_withdraw().
--
-- Ledger rows are NOT moved between lots or owners by a set, exactly as in 626:
-- re-attributing an owner-ledger row to another owner changes the subsidiary
-- detail and can change the 1300 / 2400 classification, so it is an accounting
-- entry through the posting engine (gl_post_entry), authorized separately.
--
-- 626's single-correction request function is replaced (changed) only to
-- refuse a correction that belongs to a live set (so a member cannot be
-- applied alone); everything else in 626 is unchanged.
-- Record ownership: association_record. No rows change.
-- ============================================================================
BEGIN;

CREATE TABLE IF NOT EXISTS owner_of_record_correction_sets (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  community_id      uuid NOT NULL REFERENCES communities(id) ON DELETE RESTRICT,
  correction_ids    uuid[] NOT NULL,
  reason            text NOT NULL,
  proposed_by_kind  text NOT NULL,
  proposed_by       text NOT NULL,
  proposed_by_name  text NOT NULL,
  proposed_at       timestamptz NOT NULL DEFAULT now(),
  planned           jsonb NOT NULL,
  idempotency_key   text NOT NULL,
  status            text NOT NULL DEFAULT 'proposed',
  authorization_id  uuid REFERENCES owner_authorizations(id) ON DELETE RESTRICT,
  applied_at        timestamptz,
  applied_by        text,
  withdrawn_at      timestamptz,
  withdrawn_by      text,
  withdrawn_reason  text,
  CONSTRAINT oor_sets_idempotency UNIQUE (idempotency_key),
  CONSTRAINT oor_sets_members_check CHECK (cardinality(correction_ids) BETWEEN 2 AND 10),
  CONSTRAINT oor_sets_reason_check CHECK (length(btrim(reason)) BETWEEN 10 AND 2000),
  CONSTRAINT oor_sets_proposed_by_kind_check CHECK (proposed_by_kind IN ('ai', 'staff')),
  CONSTRAINT oor_sets_status_check CHECK (status IN ('proposed', 'applied', 'withdrawn')),
  CONSTRAINT oor_sets_applied_shape CHECK ((status = 'applied') = (applied_at IS NOT NULL AND applied_by IS NOT NULL AND authorization_id IS NOT NULL)),
  CONSTRAINT oor_sets_withdrawn_shape CHECK ((status = 'withdrawn') = (withdrawn_at IS NOT NULL AND withdrawn_by IS NOT NULL AND length(btrim(coalesce(withdrawn_reason, ''))) > 0))
);
CREATE INDEX IF NOT EXISTS idx_oor_sets_members ON owner_of_record_correction_sets USING gin (correction_ids);
COMMENT ON TABLE owner_of_record_correction_sets IS
  'association_record: owner-of-record corrections on several lots that are applied together under one owner authorization (migration 630), e.g. a swap. Never deleted; only the status moves forward once.';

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
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.community_id, NEW.correction_ids, NEW.reason, NEW.proposed_by_kind, NEW.proposed_by, NEW.proposed_by_name, NEW.proposed_at, NEW.planned, NEW.idempotency_key)
     IS DISTINCT FROM (OLD.id, OLD.community_id, OLD.correction_ids, OLD.reason, OLD.proposed_by_kind, OLD.proposed_by, OLD.proposed_by_name, OLD.proposed_at, OLD.planned, OLD.idempotency_key) THEN
    RAISE EXCEPTION 'a proposed correction set is fixed; withdraw it and propose again' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT (OLD.status = 'proposed' AND NEW.status IN ('applied', 'withdrawn')) THEN
    RAISE EXCEPTION 'a correction set cannot move from % to %', OLD.status, NEW.status USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $fn$;
DROP TRIGGER IF EXISTS trg_owner_of_record_correction_sets_guard ON owner_of_record_correction_sets;
CREATE TRIGGER trg_owner_of_record_correction_sets_guard BEFORE INSERT OR UPDATE OR DELETE ON owner_of_record_correction_sets
  FOR EACH ROW EXECUTE FUNCTION owner_of_record_correction_sets_guard();

ALTER TABLE owner_of_record_correction_sets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON owner_of_record_correction_sets FROM PUBLIC;
DO $g$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'REVOKE ALL ON owner_of_record_correction_sets FROM anon, authenticated'; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN EXECUTE 'GRANT SELECT ON owner_of_record_correction_sets TO service_role'; END IF;
END $g$;

-- What the owner authorizes for a set: these members, in this order, each against its lot's records as they are now.
CREATE OR REPLACE FUNCTION owner_of_record_correction_set_sha256(p_set uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $fn$
  SELECT conversion_sha256_jsonb(jsonb_build_object('set_id', s.id, 'members',
    (SELECT jsonb_agg(jsonb_build_object('correction_id', m.id, 'fingerprint', owner_of_record_correction_sha256(m.id)) ORDER BY m.ord)
       FROM unnest(s.correction_ids) WITH ORDINALITY AS m(id, ord))))
  FROM owner_of_record_correction_sets s WHERE s.id = p_set
$fn$;

-- The members run together, in order, then everything is rolled back. Internal.
CREATE OR REPLACE FUNCTION owner_of_record_correction_set_preview(p_ids uuid[]) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE res jsonb := '[]'::jsonb; c owner_of_record_corrections%ROWTYPE; k uuid; out jsonb;
BEGIN
  BEGIN
    FOREACH k IN ARRAY p_ids LOOP
      SELECT * INTO c FROM owner_of_record_corrections WHERE id = k;
      res := res || jsonb_build_array(owner_of_record_correction_execute(c.property_id, c.operation, c.spec, c.restamp_row_ids, c.id) || jsonb_build_object('correction_id', c.id));
    END LOOP;
    out := jsonb_build_object('ok', true, 'members', res);
    RAISE EXCEPTION 'owner_of_record set dry run: rolled back' USING ERRCODE = 'OR630';
  EXCEPTION
    WHEN SQLSTATE 'OR630' THEN NULL;
    WHEN OTHERS THEN out := jsonb_build_object('ok', false, 'error', SQLERRM, 'members', res);
  END;
  RETURN out || jsonb_build_object('dry_run', true, 'rolled_back', true);
END $fn$;

-- p_members: [{ property_id, operation, spec, restamp_row_ids?, evidence, reason? }, ...] in the order they apply.
CREATE OR REPLACE FUNCTION owner_of_record_correction_set_propose(p_members jsonb, p_reason text, p_proposed_by text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE who jsonb; x jsonb; r jsonb; ids uuid[] := '{}'; comm uuid; c owner_of_record_corrections%ROWTYPE; plan jsonb; key text; ex owner_of_record_correction_sets%ROWTYPE; new_id uuid; n int := 0;
BEGIN
  who := owner_of_record_principal(p_proposed_by);
  IF length(btrim(coalesce(p_reason, ''))) NOT BETWEEN 10 AND 2000 THEN RAISE EXCEPTION 'owner_of_record: say why these corrections belong together (10 to 2000 characters)' USING ERRCODE = 'check_violation'; END IF;
  IF p_members IS NULL OR jsonb_typeof(p_members) <> 'array' OR jsonb_array_length(p_members) NOT BETWEEN 2 AND 10 THEN
    RAISE EXCEPTION 'owner_of_record: a correction set has 2 to 10 members' USING ERRCODE = 'check_violation'; END IF;
  FOR x IN SELECT * FROM jsonb_array_elements(p_members) LOOP
    n := n + 1;
    r := owner_of_record_correction_propose((x->>'property_id')::uuid, x->>'operation', x->'spec',
           ARRAY(SELECT jsonb_array_elements_text(coalesce(x->'restamp_row_ids', '[]'::jsonb))::uuid), x->'evidence', coalesce(x->>'reason', p_reason), p_proposed_by);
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
  INSERT INTO owner_of_record_correction_sets (community_id, correction_ids, reason, proposed_by_kind, proposed_by, proposed_by_name, planned, idempotency_key)
  VALUES (comm, ids, btrim(p_reason), who->>'kind', who->>'id', who->>'name', plan, key)
  RETURNING id INTO new_id;
  PERFORM set_config('trusted.owner_of_record_correction_writer', 'off', true);
  RETURN jsonb_build_object('id', new_id, 'status', 'proposed', 'existing', false, 'correction_ids', to_jsonb(ids), 'fingerprint', owner_of_record_correction_set_sha256(new_id), 'planned', plan);
END $fn$;

CREATE OR REPLACE FUNCTION owner_of_record_correction_set_dry_run(p_set uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE s owner_of_record_correction_sets%ROWTYPE;
BEGIN
  SELECT * INTO s FROM owner_of_record_correction_sets WHERE id = p_set;
  IF NOT FOUND THEN RAISE EXCEPTION 'owner_of_record: no such correction set' USING ERRCODE = 'check_violation'; END IF;
  IF s.status <> 'proposed' THEN RETURN jsonb_build_object('ok', false, 'set_id', s.id, 'status', s.status, 'error', 'this set is ' || s.status); END IF;
  RETURN owner_of_record_correction_set_preview(s.correction_ids) || jsonb_build_object('set_id', s.id, 'status', s.status, 'fingerprint', owner_of_record_correction_set_sha256(s.id));
END $fn$;

-- 626's request, unchanged, plus: a member of a live set is put to the owner only as part of its set.
CREATE OR REPLACE FUNCTION owner_authorization_request_owner_of_record_correction(p_correction uuid, p_subject text, p_owner_email text, p_requested_by text, p_hours integer DEFAULT 72)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE c owner_of_record_corrections%ROWTYPE; items jsonb; new_id uuid; addr text; summ text;
BEGIN
  IF p_hours IS NULL OR p_hours < 1 OR p_hours > 168 THEN RAISE EXCEPTION 'an authorization request expires within 1 to 168 hours' USING ERRCODE = 'check_violation'; END IF;
  IF lower(btrim(coalesce(p_owner_email, ''))) <> owner_of_record_owner_email() THEN
    RAISE EXCEPTION 'owner_of_record: only the owner authorizes an owner-of-record correction' USING ERRCODE = 'check_violation'; END IF;
  PERFORM owner_of_record_principal(p_requested_by);
  SELECT * INTO c FROM owner_of_record_corrections WHERE id = p_correction FOR UPDATE;
  IF NOT FOUND OR c.status <> 'proposed' THEN RAISE EXCEPTION 'owner_of_record: only a proposed correction can be put to the owner' USING ERRCODE = 'check_violation'; END IF;
  IF EXISTS (SELECT 1 FROM owner_of_record_correction_sets s WHERE s.status = 'proposed' AND c.id = ANY (s.correction_ids)) THEN
    RAISE EXCEPTION 'owner_of_record: this correction belongs to a correction set; put the set to the owner' USING ERRCODE = 'check_violation'; END IF;
  IF EXISTS (SELECT 1 FROM owner_authorizations a WHERE a.scope = 'owner_of_record_corrections' AND a.status IN ('requested', 'authorized') AND now() <= a.expires_at
              AND a.items->0->>'correction_id' = c.id::text) THEN
    RAISE EXCEPTION 'owner_of_record: this correction is already waiting for the owner' USING ERRCODE = 'check_violation'; END IF;
  SELECT street_address INTO addr FROM properties WHERE id = c.property_id;
  summ := CASE c.operation WHEN 'reassign_tenure_owner' THEN 'Correct the owner of record of ' || addr || ' effective ' || (c.spec->>'effective_date') || '; the prior owner keeps a closed period ending the day before. No ledger row, balance or GL changes.'
                           ELSE 'Point the ownership of ' || addr || ' (only this lot) at the correct owner contact. Other lots sharing the original contact are untouched. No ledger row, balance or GL changes.' END;
  items := jsonb_build_array(jsonb_build_object('n', 1, 'object_type', 'owner_of_record_correction', 'correction_id', c.id::text, 'property_id', c.property_id::text,
    'address', addr, 'operation', c.operation, 'spec', c.spec, 'restamp_row_ids', to_jsonb(c.restamp_row_ids), 'evidence', c.evidence,
    'before_balances', c.planned->'before'->'balances', 'after_balances', c.planned->'after'->'balances', 'fingerprint', owner_of_record_correction_sha256(c.id)));
  INSERT INTO owner_authorizations (scope, subject, summary, items, items_sha256, owner_email, requested_by, expires_at, coordinator, executor, sensitivity_tier)
  VALUES ('owner_of_record_corrections', btrim(p_subject), summ, items, conversion_sha256_jsonb(items), owner_of_record_owner_email(), btrim(p_requested_by),
    now() + make_interval(hours => p_hours), 'ai-team:amanda', 'ai-team:reese', 2)
  RETURNING id INTO new_id;
  RETURN jsonb_build_object('id', new_id, 'items', items, 'items_sha256', conversion_sha256_jsonb(items));
END $fn$;

-- Ask the owner once for the whole set.
CREATE OR REPLACE FUNCTION owner_authorization_request_owner_of_record_correction_set(p_set uuid, p_subject text, p_owner_email text, p_requested_by text, p_hours integer DEFAULT 72)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE s owner_of_record_correction_sets%ROWTYPE; members jsonb; items jsonb; new_id uuid;
BEGIN
  IF p_hours IS NULL OR p_hours < 1 OR p_hours > 168 THEN RAISE EXCEPTION 'an authorization request expires within 1 to 168 hours' USING ERRCODE = 'check_violation'; END IF;
  IF lower(btrim(coalesce(p_owner_email, ''))) <> owner_of_record_owner_email() THEN
    RAISE EXCEPTION 'owner_of_record: only the owner authorizes an owner-of-record correction' USING ERRCODE = 'check_violation'; END IF;
  PERFORM owner_of_record_principal(p_requested_by);
  SELECT * INTO s FROM owner_of_record_correction_sets WHERE id = p_set FOR UPDATE;
  IF NOT FOUND OR s.status <> 'proposed' THEN RAISE EXCEPTION 'owner_of_record: only a proposed correction set can be put to the owner' USING ERRCODE = 'check_violation'; END IF;
  IF EXISTS (SELECT 1 FROM owner_authorizations a WHERE a.scope = 'owner_of_record_corrections' AND a.status IN ('requested', 'authorized') AND now() <= a.expires_at
              AND a.items->0->>'set_id' = s.id::text) THEN
    RAISE EXCEPTION 'owner_of_record: this correction set is already waiting for the owner' USING ERRCODE = 'check_violation'; END IF;
  SELECT jsonb_agg(jsonb_build_object('correction_id', c.id::text, 'property_id', c.property_id::text, 'address', p.street_address, 'operation', c.operation, 'spec', c.spec,
           'restamp_row_ids', to_jsonb(c.restamp_row_ids), 'evidence', c.evidence) ORDER BY m.ord)
    INTO members FROM unnest(s.correction_ids) WITH ORDINALITY AS m(id, ord) JOIN owner_of_record_corrections c ON c.id = m.id JOIN properties p ON p.id = c.property_id;
  items := jsonb_build_array(jsonb_build_object('n', 1, 'object_type', 'owner_of_record_correction_set', 'set_id', s.id::text, 'members', members,
    'fingerprint', owner_of_record_correction_set_sha256(s.id)));
  INSERT INTO owner_authorizations (scope, subject, summary, items, items_sha256, owner_email, requested_by, expires_at, coordinator, executor, sensitivity_tier)
  VALUES ('owner_of_record_corrections', btrim(p_subject),
    'Correct the owner of record of ' || jsonb_array_length(members) || ' lots together (' || (SELECT string_agg(x->>'address', '; ') FROM jsonb_array_elements(members) x)
      || '). Each lot''s ownership row points at its correct owner; no ledger row, balance or GL changes.',
    items, conversion_sha256_jsonb(items), owner_of_record_owner_email(), btrim(p_requested_by), now() + make_interval(hours => p_hours), 'ai-team:amanda', 'ai-team:reese', 2)
  RETURNING id INTO new_id;
  RETURN jsonb_build_object('id', new_id, 'items', items, 'items_sha256', conversion_sha256_jsonb(items));
END $fn$;

-- Apply the set: only with the owner's authorization of exactly this set; all members or none.
CREATE OR REPLACE FUNCTION owner_of_record_correction_set_apply(p_set uuid, p_authorization uuid, p_executed_by text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE s owner_of_record_correction_sets%ROWTYPE; a owner_authorizations%ROWTYPE; c owner_of_record_corrections%ROWTYPE; who jsonb; fp text; mfp text; res jsonb;
  app_id uuid; ch text; owner_uid uuid; k uuid; out jsonb := '[]'::jsonb; fps jsonb := '{}'::jsonb;
BEGIN
  SELECT * INTO s FROM owner_of_record_correction_sets WHERE id = p_set FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'owner_of_record: no such correction set' USING ERRCODE = 'check_violation'; END IF;
  IF s.status = 'applied' THEN RETURN jsonb_build_object('set_id', s.id, 'status', 'applied', 'no_op', true, 'applied_at', s.applied_at); END IF;
  IF s.status <> 'proposed' THEN RAISE EXCEPTION 'owner_of_record: this correction set is %', s.status USING ERRCODE = 'check_violation'; END IF;
  who := owner_of_record_principal(p_executed_by);

  SELECT * INTO a FROM owner_authorizations WHERE id = p_authorization FOR UPDATE;
  IF NOT FOUND OR a.scope <> 'owner_of_record_corrections' THEN RAISE EXCEPTION 'owner_of_record: the owner has not authorized this correction set (no such authorization in this scope)' USING ERRCODE = '42501'; END IF;
  IF a.status <> 'authorized' THEN RAISE EXCEPTION 'owner_of_record: the owner authorization is %, not authorized', a.status USING ERRCODE = '42501'; END IF;
  IF now() > a.expires_at THEN RAISE EXCEPTION 'owner_of_record: the owner authorization expired at %', a.expires_at USING ERRCODE = '42501'; END IF;
  ch := a.evidence->>'channel';
  IF ch IS NULL OR ch NOT IN ('in_app', 'owner_chat') THEN
    RAISE EXCEPTION 'owner_of_record: a correction is authorized only by the owner in the app or in his verified chat (not %)', coalesce(ch, 'unknown') USING ERRCODE = '42501'; END IF;
  IF lower(coalesce(a.authorized_by_email, '')) <> owner_of_record_owner_email() OR a.owner_email <> owner_of_record_owner_email() THEN
    RAISE EXCEPTION 'owner_of_record: only the owner''s authorization applies a correction' USING ERRCODE = '42501'; END IF;
  SELECT id INTO owner_uid FROM user_profiles WHERE lower(email) = owner_of_record_owner_email() AND is_active ORDER BY created_at LIMIT 1;
  IF owner_uid IS NOT NULL AND a.authorized_by_user_id IS DISTINCT FROM owner_uid::text THEN
    RAISE EXCEPTION 'owner_of_record: the authorization was not given from the owner''s account' USING ERRCODE = '42501'; END IF;
  IF jsonb_array_length(a.items) <> 1 OR a.items->0->>'set_id' IS DISTINCT FROM s.id::text THEN
    RAISE EXCEPTION 'owner_of_record: the owner''s authorization is for another correction or set' USING ERRCODE = '42501'; END IF;
  -- Every member's fingerprint is taken BEFORE any member is applied: the owner approved the records as they were.
  fp := owner_of_record_correction_set_sha256(s.id);
  IF a.items->0->>'fingerprint' IS DISTINCT FROM fp THEN
    RAISE EXCEPTION 'owner_of_record: the lots'' records changed after the owner authorized this set; prepare it again' USING ERRCODE = 'check_violation'; END IF;
  FOREACH k IN ARRAY s.correction_ids LOOP fps := fps || jsonb_build_object(k::text, owner_of_record_correction_sha256(k)); END LOOP;

  FOREACH k IN ARRAY s.correction_ids LOOP
    SELECT * INTO c FROM owner_of_record_corrections WHERE id = k FOR UPDATE;
    IF c.status <> 'proposed' THEN RAISE EXCEPTION 'owner_of_record: set member % is %', k, c.status USING ERRCODE = 'check_violation'; END IF;
    res := owner_of_record_correction_execute(c.property_id, c.operation, c.spec, c.restamp_row_ids, c.id);
    mfp := fps->>k::text;
    PERFORM set_config('trusted.owner_of_record_correction_writer', 'on', true);
    INSERT INTO owner_of_record_correction_applications (correction_id, community_id, property_id, operation, authorization_id, authorized_by_email, authorization_channel,
      state_sha256, executed_by_kind, executed_by, executed_by_name, before_state, after_state, writes, invariants)
    VALUES (c.id, c.community_id, c.property_id, c.operation, a.id, a.authorized_by_email, ch, mfp, who->>'kind', who->>'id', who->>'name',
      res->'before', res->'after', res->'writes', res->'invariants')
    RETURNING id INTO app_id;
    UPDATE owner_of_record_corrections SET status = 'applied', authorization_id = a.id, applied_at = now(), applied_by = who->>'id' WHERE id = c.id;
    PERFORM set_config('trusted.owner_of_record_correction_writer', 'off', true);
    INSERT INTO authorization_events (community_id, authority_kind, authorization_id, action_type, target_id, fingerprint, event, channel, requested_by, coordinator,
      authorized_by_user_id, authorized_by_email, executed_by, evidence, result, note)
    VALUES (c.community_id, 'request', a.id, 'owner_of_record_correction', c.id::text, mfp, 'executed', ch, a.requested_by, a.coordinator,
      a.authorized_by_user_id, a.authorized_by_email, who->>'id', jsonb_build_object('evidence', c.evidence, 'set_id', s.id),
      jsonb_build_object('application_id', app_id, 'writes', res->'writes'), 'Owner-of-record correction applied as part of set ' || s.id || ' (migration 630).');
    out := out || jsonb_build_array(jsonb_build_object('correction_id', c.id, 'application_id', app_id, 'writes', res->'writes'));
  END LOOP;

  PERFORM set_config('trusted.owner_of_record_correction_writer', 'on', true);
  UPDATE owner_of_record_correction_sets SET status = 'applied', authorization_id = a.id, applied_at = now(), applied_by = who->>'id' WHERE id = s.id;
  PERFORM set_config('trusted.owner_of_record_correction_writer', 'off', true);
  PERFORM set_config('trusted.owner_authorization_writer', 'on', true);
  UPDATE owner_authorizations SET status = 'executed', executed_at = now(), execution = jsonb_build_object('set_id', s.id, 'members', out, 'executed_by', who->>'id')
   WHERE id = a.id AND status = 'authorized';
  PERFORM set_config('trusted.owner_authorization_writer', 'off', true);
  RETURN jsonb_build_object('set_id', s.id, 'status', 'applied', 'no_op', false, 'members', out);
END $fn$;

CREATE OR REPLACE FUNCTION owner_of_record_correction_set_withdraw(p_set uuid, p_by text, p_reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE s owner_of_record_correction_sets%ROWTYPE; who jsonb;
BEGIN
  who := owner_of_record_principal(p_by);
  IF length(btrim(coalesce(p_reason, ''))) < 5 THEN RAISE EXCEPTION 'owner_of_record: say why it is withdrawn' USING ERRCODE = 'check_violation'; END IF;
  SELECT * INTO s FROM owner_of_record_correction_sets WHERE id = p_set FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'owner_of_record: no such correction set' USING ERRCODE = 'check_violation'; END IF;
  IF s.status = 'withdrawn' THEN RETURN jsonb_build_object('id', s.id, 'status', 'withdrawn', 'no_op', true); END IF;
  IF s.status <> 'proposed' THEN RAISE EXCEPTION 'owner_of_record: an applied correction set is permanent' USING ERRCODE = 'check_violation'; END IF;
  PERFORM set_config('trusted.owner_of_record_correction_writer', 'on', true);
  UPDATE owner_of_record_correction_sets SET status = 'withdrawn', withdrawn_at = now(), withdrawn_by = who->>'id', withdrawn_reason = btrim(p_reason) WHERE id = s.id;
  PERFORM set_config('trusted.owner_of_record_correction_writer', 'off', true);
  RETURN jsonb_build_object('id', s.id, 'status', 'withdrawn', 'no_op', false);
END $fn$;

REVOKE ALL ON FUNCTION owner_of_record_correction_set_sha256(uuid), owner_of_record_correction_set_preview(uuid[]), owner_of_record_correction_set_propose(jsonb, text, text),
  owner_of_record_correction_set_dry_run(uuid), owner_authorization_request_owner_of_record_correction_set(uuid, text, text, text, integer),
  owner_of_record_correction_set_apply(uuid, uuid, text), owner_of_record_correction_set_withdraw(uuid, text, text) FROM PUBLIC;
DO $g$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION owner_of_record_correction_set_sha256(uuid), owner_of_record_correction_set_preview(uuid[]), owner_of_record_correction_set_propose(jsonb, text, text),
      owner_of_record_correction_set_dry_run(uuid), owner_authorization_request_owner_of_record_correction_set(uuid, text, text, text, integer),
      owner_of_record_correction_set_apply(uuid, uuid, text), owner_of_record_correction_set_withdraw(uuid, text, text) FROM anon, authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    -- The set preview stays internal.
    EXECUTE 'GRANT EXECUTE ON FUNCTION owner_of_record_correction_set_sha256(uuid), owner_of_record_correction_set_propose(jsonb, text, text), owner_of_record_correction_set_dry_run(uuid),
      owner_authorization_request_owner_of_record_correction_set(uuid, text, text, text, integer),
      owner_of_record_correction_set_apply(uuid, uuid, text), owner_of_record_correction_set_withdraw(uuid, text, text) TO service_role';
  END IF;
END $g$;

COMMIT;
