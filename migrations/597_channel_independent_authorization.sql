-- ============================================================================
-- 597_channel_independent_authorization.sql  (Ed 2026-11-28)
-- ----------------------------------------------------------------------------
-- Ed: "I want authorization requests to be channel-independent. If Tessa sends me an email, I should
-- still be able to approve that same request through authenticated chat or the owner panel. ... Separate
-- the request delivery channel from the authorization channel. Preserve the original request ID, scope,
-- audit trail, expiration, authentication requirements and duplicate execution controls."
--
-- The request (id, scope, items, fingerprints, expiry, and the email that delivered it) is unchanged. How
-- it is AUTHORIZED is a separate fact, recorded in its evidence, by exactly one of:
--   email      the owner's reply to the request email (migration 555, unchanged)
--   owner_chat the owner's own words in his Claude Code session (596; no longer limited to unsent requests)
--   in_app     the signed-in owner in the owner panel (new: owner_authorization_record_in_app)
-- Duplicate execution: whichever channel authorizes first moves the request requested -> authorized
-- (the guard allows that once); any later reply, chat line or click finds it no longer 'requested' and
-- is refused. Each authorizing function re-checks status, expiry and the named owner.
-- Stronger requirements for restricted work stay in code: tier 3 (movement of money) is never executable
-- through these channels, and the chat recorder and panel accept tier 1 and 2 scopes only.
-- No rows change.
-- ============================================================================
BEGIN;

ALTER TABLE owner_authorizations DROP CONSTRAINT IF EXISTS owner_authorizations_authorized_shape;
ALTER TABLE owner_authorizations ADD CONSTRAINT owner_authorizations_authorized_shape CHECK (status IN ('requested', 'expired', 'revoked', 'superseded') OR (
  -- owner_chat: the owner's own words in his Claude Code session, verified line by line (delivery channel irrelevant).
  authorized_by_user_id IS NOT NULL AND authorized_by_email IS NOT NULL AND authorized_at IS NOT NULL
  AND evidence->>'channel' = 'owner_chat' AND evidence->>'source' = 'claude_code' AND evidence ? 'session_id' AND evidence ? 'message_uuid'
  AND evidence ? 'message_timestamp' AND length(coalesce(evidence->>'instruction_text', '')) > 0 AND length(coalesce(evidence->>'quote', '')) > 0
  AND position(evidence->>'quote' IN evidence->>'instruction_text') > 0 AND coalesce(evidence->>'line_sha256', '') ~ '^[0-9a-f]{64}$'
) OR (
  -- in_app: the signed-in owner in the owner panel.
  authorized_by_user_id IS NOT NULL AND authorized_by_email IS NOT NULL AND authorized_at IS NOT NULL
  AND evidence->>'channel' = 'in_app' AND evidence->>'source' = 'owner_panel' AND evidence ? 'user_id' AND evidence ? 'authorized_at'
  AND evidence->>'user_id' = authorized_by_user_id
) OR (
  -- email: the owner's reply to the request email (555).
  authorized_by_user_id IS NOT NULL AND authorized_by_email IS NOT NULL AND authorized_at IS NOT NULL
  AND request_message_id IS NOT NULL AND request_conversation_id IS NOT NULL
  AND evidence ? 'internet_message_id' AND evidence->>'auth_as' = 'Internal' AND evidence ? 'auth_source' AND evidence ? 'auth_mechanism'
  AND evidence->>'conversation_id' = request_conversation_id
  AND (evidence->>'in_reply_to' = request_message_id OR position(request_message_id IN coalesce(evidence->>'references', '')) > 0)));

-- owner_chat: as 596, without refusing a request that was delivered by email.
CREATE OR REPLACE FUNCTION owner_authorization_record_chat(p_id uuid, p_user_id text, p_email text, p_evidence jsonb, p_max_age_hours integer DEFAULT 24)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE a owner_authorizations%ROWTYPE; e jsonb := coalesce(p_evidence, '{}'::jsonb); ts timestamptz;
BEGIN
  IF p_max_age_hours IS NULL OR p_max_age_hours < 1 OR p_max_age_hours > 72 THEN RAISE EXCEPTION 'the chat age limit is 1 to 72 hours' USING ERRCODE = 'check_violation'; END IF;
  SELECT * INTO a FROM owner_authorizations WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'no such owner authorization' USING ERRCODE = 'check_violation'; END IF;
  IF a.status <> 'requested' THEN RAISE EXCEPTION 'this authorization is already %', a.status USING ERRCODE = 'check_violation'; END IF;
  IF now() > a.expires_at THEN RAISE EXCEPTION 'this authorization request expired at %', a.expires_at USING ERRCODE = 'check_violation'; END IF;
  IF lower(btrim(coalesce(p_email, ''))) <> a.owner_email THEN RAISE EXCEPTION 'only the owner the request names can authorize it' USING ERRCODE = 'check_violation'; END IF;
  IF length(btrim(coalesce(p_user_id, ''))) = 0 THEN RAISE EXCEPTION 'the owner''s user id is required' USING ERRCODE = 'check_violation'; END IF;
  IF e->>'channel' IS DISTINCT FROM 'owner_chat' OR e->>'source' IS DISTINCT FROM 'claude_code' THEN RAISE EXCEPTION 'owner_chat evidence is required' USING ERRCODE = 'check_violation'; END IF;
  IF coalesce(e->>'message_uuid', '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' OR length(btrim(coalesce(e->>'session_id', ''))) < 8 THEN
    RAISE EXCEPTION 'the chat message uuid and session id are required' USING ERRCODE = 'check_violation';
  END IF;
  IF coalesce(e->>'line_sha256', '') !~ '^[0-9a-f]{64}$' OR coalesce(e->>'prev_line_sha256', '') !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION 'the line and previous-line hashes are required' USING ERRCODE = 'check_violation'; END IF;
  IF length(btrim(coalesce(e->>'quote', ''))) < 2 OR position(e->>'quote' IN coalesce(e->>'instruction_text', '')) = 0 THEN
    RAISE EXCEPTION 'the quoted authorization must appear verbatim in the owner''s instruction' USING ERRCODE = 'check_violation';
  END IF;
  BEGIN ts := (e->>'message_timestamp')::timestamptz; EXCEPTION WHEN others THEN RAISE EXCEPTION 'the message timestamp is not a timestamp' USING ERRCODE = 'check_violation'; END;
  IF ts > now() + interval '5 minutes' OR ts < now() - make_interval(hours => p_max_age_hours) THEN
    RAISE EXCEPTION 'the owner''s message is % old; the limit is % hours', now() - ts, p_max_age_hours USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM owner_authorizations o WHERE o.id <> a.id AND o.scope = a.scope AND o.status IN ('authorized', 'executed')
             AND o.evidence->>'channel' = 'owner_chat' AND o.evidence->>'message_uuid' = e->>'message_uuid') THEN
    RAISE EXCEPTION 'this chat message is already recorded as the owner''s authorization of % work', a.scope USING ERRCODE = 'check_violation';
  END IF;
  PERFORM set_config('trusted.owner_authorization_writer', 'on', true);
  UPDATE owner_authorizations SET status = 'authorized', authorized_by_user_id = p_user_id, authorized_by_email = lower(btrim(p_email)), authorized_at = now(),
    evidence = e || jsonb_build_object('delivered_by', CASE WHEN a.request_message_id IS NULL THEN 'none' ELSE 'email' END)
   WHERE id = p_id;
  PERFORM set_config('trusted.owner_authorization_writer', 'off', true);
  RETURN jsonb_build_object('id', p_id, 'status', 'authorized', 'channel', 'owner_chat');
END;
$fn$;

-- in_app: the signed-in owner approves the request in the owner panel (the API passes the authenticated
-- owner's user id and email from the session; this function re-checks them against the request).
CREATE OR REPLACE FUNCTION owner_authorization_record_in_app(p_id uuid, p_user_id text, p_email text, p_evidence jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE a owner_authorizations%ROWTYPE; e jsonb := coalesce(p_evidence, '{}'::jsonb);
BEGIN
  SELECT * INTO a FROM owner_authorizations WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'no such owner authorization' USING ERRCODE = 'check_violation'; END IF;
  IF a.status <> 'requested' THEN RAISE EXCEPTION 'this authorization is already %', a.status USING ERRCODE = 'check_violation'; END IF;
  IF now() > a.expires_at THEN RAISE EXCEPTION 'this authorization request expired at %', a.expires_at USING ERRCODE = 'check_violation'; END IF;
  IF lower(btrim(coalesce(p_email, ''))) <> a.owner_email THEN RAISE EXCEPTION 'only the owner the request names can authorize it' USING ERRCODE = 'check_violation'; END IF;
  IF length(btrim(coalesce(p_user_id, ''))) = 0 THEN RAISE EXCEPTION 'the owner''s user id is required' USING ERRCODE = 'check_violation'; END IF;
  IF e->>'channel' IS DISTINCT FROM 'in_app' OR e->>'source' IS DISTINCT FROM 'owner_panel' OR e->>'user_id' IS DISTINCT FROM p_user_id THEN
    RAISE EXCEPTION 'in_app evidence from the signed-in owner is required' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM set_config('trusted.owner_authorization_writer', 'on', true);
  UPDATE owner_authorizations SET status = 'authorized', authorized_by_user_id = p_user_id, authorized_by_email = lower(btrim(p_email)), authorized_at = now(),
    evidence = e || jsonb_build_object('authorized_at', now(), 'delivered_by', CASE WHEN a.request_message_id IS NULL THEN 'none' ELSE 'email' END)
   WHERE id = p_id;
  PERFORM set_config('trusted.owner_authorization_writer', 'off', true);
  RETURN jsonb_build_object('id', p_id, 'status', 'authorized', 'channel', 'in_app');
END;
$fn$;

REVOKE ALL ON FUNCTION owner_authorization_record_chat(uuid, text, text, jsonb, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION owner_authorization_record_in_app(uuid, text, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION owner_authorization_record_chat(uuid, text, text, jsonb, integer), owner_authorization_record_in_app(uuid, text, text, jsonb) TO service_role;

COMMIT;
