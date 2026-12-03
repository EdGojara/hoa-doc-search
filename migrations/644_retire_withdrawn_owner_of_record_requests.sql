-- ============================================================================
-- 644_retire_withdrawn_owner_of_record_requests.sql  (Ed Gojara 2026-12-02)
-- ----------------------------------------------------------------------------
-- Ed: "For the ownership corrections, reconcile the duplicate ... requests so I don't approve the same correction
-- twice."
--
-- A withdrawn owner-of-record correction (626) or correction set (630) could not be applied (its apply refuses a
-- withdrawn proposal), but the owner authorization REQUEST that put it to the owner stayed 'requested': there was no
-- controlled way to retire it, so it still showed in Ownership Review next to the request that replaced it.
--
--   owner_authorization_retire_owner_of_record(p_id, p_by, p_record_event)   SECURITY DEFINER. Retires ONE open
--       request of scope owner_of_record_corrections whose correction or set is no longer 'proposed' (withdrawn or
--       applied under another request), or a set request with a member that is no longer 'proposed'. The request moves
--       requested -> revoked (the 596 guard's own transition, through the trusted.owner_authorization_writer setting),
--       with execution {retired: {reason, correction_id | set_id, target_status, retired_by, at}}, and one
--       authorization_events row (event 'revoked', channel 'system'). A request for a live proposal is refused.
--   owner_of_record_retire_open_requests()   AFTER UPDATE OF status trigger on owner_of_record_corrections and
--       owner_of_record_correction_sets: when a proposal leaves 'proposed', every open request naming it (and every
--       open set request that has it as a member) is retired through the function above. The withdraw and apply
--       functions are unchanged.
--   Backfill: the requests that are open today for a proposal that is no longer 'proposed' are retired once, with the
--       same execution record (no ledger row is added by the backfill, so the row count stays exact).
--
-- Record ownership: association_record (owner authorization records). Net row change: none (requests are updated in
-- place; nothing is inserted or deleted by this migration).
-- ============================================================================
BEGIN;

CREATE OR REPLACE FUNCTION owner_authorization_retire_owner_of_record(p_id uuid, p_by text, p_record_event boolean DEFAULT true)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE a owner_authorizations%ROWTYPE; it jsonb; cid uuid; sid uuid; st text; member_off text; comm uuid; why text;
BEGIN
  IF length(btrim(coalesce(p_by, ''))) < 3 THEN RAISE EXCEPTION 'owner_of_record: name who retires the request' USING ERRCODE = 'check_violation'; END IF;
  SELECT * INTO a FROM owner_authorizations WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'no such owner authorization' USING ERRCODE = 'check_violation'; END IF;
  IF a.scope <> 'owner_of_record_corrections' THEN RAISE EXCEPTION 'only an owner-of-record correction request is retired here' USING ERRCODE = 'check_violation'; END IF;
  IF a.status <> 'requested' THEN RETURN jsonb_build_object('id', a.id, 'status', a.status, 'no_op', true); END IF;
  IF jsonb_typeof(a.items) <> 'array' OR jsonb_array_length(a.items) <> 1 THEN RAISE EXCEPTION 'the request names no single correction or set' USING ERRCODE = 'check_violation'; END IF;
  it := a.items->0;
  IF it ? 'set_id' THEN
    sid := (it->>'set_id')::uuid;
    SELECT s.status, s.community_id INTO st, comm FROM owner_of_record_correction_sets s WHERE s.id = sid;
    IF NOT FOUND THEN RAISE EXCEPTION 'the request''s correction set does not exist' USING ERRCODE = 'check_violation'; END IF;
    SELECT string_agg(c.id::text || ' ' || c.status, ', ') INTO member_off FROM owner_of_record_corrections c
     WHERE c.id = ANY (SELECT (m->>'correction_id')::uuid FROM jsonb_array_elements(coalesce(it->'members', '[]'::jsonb)) m) AND c.status <> 'proposed';
    IF st = 'proposed' AND member_off IS NULL THEN RAISE EXCEPTION 'the correction set is still proposed: its request stays for the owner' USING ERRCODE = 'check_violation'; END IF;
    why := CASE WHEN st <> 'proposed' THEN 'the correction set is ' || st ELSE 'a member correction is no longer proposed (' || member_off || ')' END;
  ELSIF it ? 'correction_id' THEN
    cid := (it->>'correction_id')::uuid;
    SELECT c.status, c.community_id INTO st, comm FROM owner_of_record_corrections c WHERE c.id = cid;
    IF NOT FOUND THEN RAISE EXCEPTION 'the request''s correction does not exist' USING ERRCODE = 'check_violation'; END IF;
    IF st = 'proposed' THEN RAISE EXCEPTION 'the correction is still proposed: its request stays for the owner' USING ERRCODE = 'check_violation'; END IF;
    why := 'the correction is ' || st;
  ELSE
    RAISE EXCEPTION 'the request names no correction or set' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM set_config('trusted.owner_authorization_writer', 'on', true);
  UPDATE owner_authorizations SET status = 'revoked',
    execution = coalesce(a.execution, '{}'::jsonb) || jsonb_build_object('retired', jsonb_build_object('reason', why || '; the request can no longer be applied and is retired so the owner is not asked twice',
      'correction_id', cid, 'set_id', sid, 'target_status', st, 'retired_by', btrim(p_by), 'at', now()))
   WHERE id = a.id AND status = 'requested';
  PERFORM set_config('trusted.owner_authorization_writer', 'off', true);
  IF p_record_event THEN
    INSERT INTO authorization_events (community_id, authority_kind, authorization_id, action_type, target_id, fingerprint, event, channel, requested_by, coordinator, executed_by, result, note)
    VALUES (comm, 'request', a.id, CASE WHEN sid IS NOT NULL THEN 'owner_of_record_correction_set' ELSE 'owner_of_record_correction' END, coalesce(sid, cid)::text, it->>'fingerprint',
      'revoked', 'system', a.requested_by, a.coordinator, btrim(p_by), jsonb_build_object('target_status', st), 'Request retired: ' || why || ' (migration 644).');
  END IF;
  RETURN jsonb_build_object('id', a.id, 'status', 'revoked', 'no_op', false, 'reason', why);
END $fn$;

-- When a correction or set leaves 'proposed', every open request naming it is retired (and every open set request
-- that has the correction as a member).
CREATE OR REPLACE FUNCTION owner_of_record_retire_open_requests() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE r record;
BEGIN
  IF NEW.status = 'proposed' OR NEW.status IS NOT DISTINCT FROM OLD.status THEN RETURN NEW; END IF;
  FOR r IN SELECT a.id FROM owner_authorizations a
            WHERE a.scope = 'owner_of_record_corrections' AND a.status = 'requested'
              AND (a.items->0->>'correction_id' = NEW.id::text OR a.items->0->>'set_id' = NEW.id::text
                   OR (TG_TABLE_NAME = 'owner_of_record_corrections' AND EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(a.items->0->'members', '[]'::jsonb)) m WHERE m->>'correction_id' = NEW.id::text)))
            ORDER BY a.requested_at
  LOOP
    PERFORM owner_authorization_retire_owner_of_record(r.id, 'system:' || CASE WHEN NEW.status = 'withdrawn' THEN 'withdrawn ' ELSE 'applied ' END || TG_TABLE_NAME, true);
  END LOOP;
  RETURN NEW;
END $fn$;
DROP TRIGGER IF EXISTS trg_oor_corrections_retire_requests ON owner_of_record_corrections;
CREATE TRIGGER trg_oor_corrections_retire_requests AFTER UPDATE OF status ON owner_of_record_corrections FOR EACH ROW EXECUTE FUNCTION owner_of_record_retire_open_requests();
DROP TRIGGER IF EXISTS trg_oor_sets_retire_requests ON owner_of_record_correction_sets;
CREATE TRIGGER trg_oor_sets_retire_requests AFTER UPDATE OF status ON owner_of_record_correction_sets FOR EACH ROW EXECUTE FUNCTION owner_of_record_retire_open_requests();

-- Backfill: the open requests for proposals that are already withdrawn or applied (no ledger row, so the net row
-- count of this migration stays exact).
DO $b$ DECLARE r record; BEGIN
  FOR r IN SELECT a.id FROM owner_authorizations a
            WHERE a.scope = 'owner_of_record_corrections' AND a.status = 'requested' AND jsonb_typeof(a.items) = 'array' AND jsonb_array_length(a.items) = 1
              AND ((a.items->0 ? 'correction_id' AND EXISTS (SELECT 1 FROM owner_of_record_corrections c WHERE c.id::text = a.items->0->>'correction_id' AND c.status <> 'proposed'))
                OR (a.items->0 ? 'set_id' AND (EXISTS (SELECT 1 FROM owner_of_record_correction_sets s WHERE s.id::text = a.items->0->>'set_id' AND s.status <> 'proposed')
                     OR EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(a.items->0->'members', '[]'::jsonb)) m JOIN owner_of_record_corrections c ON c.id::text = m->>'correction_id' WHERE c.status <> 'proposed'))))
  LOOP
    PERFORM owner_authorization_retire_owner_of_record(r.id, 'migration 644 (reconcile duplicate requests)', false);
  END LOOP;
END $b$;

REVOKE ALL ON FUNCTION owner_authorization_retire_owner_of_record(uuid, text, boolean), owner_of_record_retire_open_requests() FROM PUBLIC;
DO $g$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION owner_authorization_retire_owner_of_record(uuid, text, boolean), owner_of_record_retire_open_requests() FROM anon, authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION owner_authorization_retire_owner_of_record(uuid, text, boolean) TO service_role';
  END IF;
END $g$;

COMMIT;
