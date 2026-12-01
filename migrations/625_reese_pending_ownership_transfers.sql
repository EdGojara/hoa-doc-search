-- ============================================================================
-- 625_reese_pending_ownership_transfers.sql  (Ed Gojara 2026-12-01)
-- ----------------------------------------------------------------------------
-- Ed 2026-12-01: "If Reese cannot prepare pending ownership transfers through
-- the normal workflow, that is a functional deficiency we need to address.
-- Reese is responsible for ownership transfers and should have the authority to
-- prepare them without employee intervention. ... I should be approving the
-- work, not performing the administrative work myself." And: "Do not grant
-- unrestricted production permissions or bypass existing controls."
--
-- Requires 617 (issue #572: audit_events names an AI teammate and the
-- authority it acted under, never an employee). 617 is the file from PR #579,
-- byte-identical; apply 617 first.
--
-- What this adds:
--   1) Attribution on ownership_change_proposals, written once and never
--      overwritten (approval writes decision_notes, not these):
--        created_by_principal     'ai-team:<persona>', 'user:<uuid>' or 'system:<name>'
--        created_authority_id     the standing authority it was prepared under (596)
--        created_authority_basis  the authority in words, when there is no record
--        preparation_notes        the preparer's notes and evidence summary
--        evidence                 the structured evidence (deed, packet, notice)
--        review_flags             what the approver must look at (seller not the
--                                 owner of record, buyer not the grantee, ...)
--        idempotency_key          a retried preparation creates one proposal
--      An AI teammate can only create a PENDING proposal.
--   2) source gains 'county_deed' and 'appraisal_district' (the evidence the
--      proposal rests on; who prepared it is created_by_principal).
--   3) Reese's standing authority, version 1, persona reese, action class
--      ownership_transfer_proposal: prepare PENDING proposals only. No approval,
--      no ledger, no GL, no contact or ownership change. Activated by applying
--      this migration in the owner-only Approve & Apply panel.
--   4) ownership_proposal_prepare_ai(): the one controlled path. It checks the
--      authority, the lot and its current tenure, the deed or settlement date
--      (never in the future, after the seller's start), the evidence (packet,
--      county deed or appraisal-district record, title company notice), the
--      seller against the owner of record (flagged, not refused, on a
--      mismatch), and duplicates (refused). It inserts the pending proposal and
--      one audit_events row under Reese's own identity and authority.
--      EXECUTE: service_role only.
--   5) Approval guard: a proposal an AI teammate prepared is approved only
--      after a person's recorded authorization of exactly that proposal
--      (authorization_events: event 'authorized', action ownership_transfer,
--      target = the proposal, fingerprint = the row as shown, within 30
--      minutes): in_app (the signed-in owner in Ownership Review) or request
--      (an owner_authorizations row of scope ownership_transfers, authorized
--      by verified email reply or verified chat). The approval records which
--      authorization it relied on (approval_authorization_event_id,
--      approval_authorization_id), set by the guard, never by the caller. An
--      AI teammate cannot approve its own work. approve_ownership_proposal
--      itself is unchanged.
--   6) Verified chat authorization as an approval source (Ed 2026-12-01): the
--      scope ownership_transfers on the existing Owner Authorization Service,
--      with owner_authorization_request_ownership_transfers() building the
--      exact items and per-proposal fingerprints. Only the existing recorder
--      (owner_authorization_record_chat, 596) or the owner's email reply can
--      authorize it; its verification rules are unchanged.
--   7) v_ownership_proposals_queue shows the attribution columns and the
--      proposal's fingerprint (appended), so a reviewer authorizes what was shown.
--   8) Attribution backfill of the five Waterview proposals prepared on
--      2026-12-01 by the Claude Code session acting as Reese under Ed's chat
--      instruction (their text sits in source_filename). created_by_principal
--      becomes ai-team:reese, preparation_notes copies source_filename, and
--      created_authority_basis says it was a chat instruction, not a recorded
--      authorization. source_filename, status, source and every other existing
--      column stay exactly as they are (checked below). No audit event is
--      invented for them after the fact.
--
-- Record ownership: association_record (transfer evidence for the
-- association's member roster). No ledger, GL, balance, ownership, tenure,
-- contact or payment row is created or changed.
-- Rollback: code first. The new columns are nullable (review_flags defaults to
-- an empty list); the guard only blocks an AI-prepared approval without a
-- person's authorization, and the authority can be revoked with
-- delegated_authority_revoke().
-- ============================================================================
BEGIN;

-- 0) Snapshot of the existing proposal rows (every column but updated_at), to prove
--    the backfill writes only the new attribution columns.
CREATE TEMP TABLE _m625_before ON COMMIT DROP AS
SELECT id, md5((to_jsonb(p) - 'updated_at')::text) AS h FROM ownership_change_proposals p;

-- 1) Attribution columns -------------------------------------------------------
ALTER TABLE ownership_change_proposals ADD COLUMN IF NOT EXISTS created_by_principal    text;
ALTER TABLE ownership_change_proposals ADD COLUMN IF NOT EXISTS created_authority_id    uuid;
ALTER TABLE ownership_change_proposals ADD COLUMN IF NOT EXISTS created_authority_basis text;
ALTER TABLE ownership_change_proposals ADD COLUMN IF NOT EXISTS preparation_notes       text;
ALTER TABLE ownership_change_proposals ADD COLUMN IF NOT EXISTS evidence                jsonb;
ALTER TABLE ownership_change_proposals ADD COLUMN IF NOT EXISTS review_flags            text[] NOT NULL DEFAULT '{}';
ALTER TABLE ownership_change_proposals ADD COLUMN IF NOT EXISTS idempotency_key         text;
ALTER TABLE ownership_change_proposals ADD COLUMN IF NOT EXISTS approval_authorization_event_id uuid;
ALTER TABLE ownership_change_proposals ADD COLUMN IF NOT EXISTS approval_authorization_id       uuid;

DO $c$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ownership_change_proposals_approval_authorization_event_id_fkey') THEN
    ALTER TABLE ownership_change_proposals ADD CONSTRAINT ownership_change_proposals_approval_authorization_event_id_fkey
      FOREIGN KEY (approval_authorization_event_id) REFERENCES authorization_events(id) ON DELETE RESTRICT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ownership_change_proposals_approval_authorization_id_fkey') THEN
    ALTER TABLE ownership_change_proposals ADD CONSTRAINT ownership_change_proposals_approval_authorization_id_fkey
      FOREIGN KEY (approval_authorization_id) REFERENCES owner_authorizations(id) ON DELETE RESTRICT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ownership_change_proposals_created_authority_id_fkey') THEN
    ALTER TABLE ownership_change_proposals ADD CONSTRAINT ownership_change_proposals_created_authority_id_fkey
      FOREIGN KEY (created_authority_id) REFERENCES delegated_authorities(id) ON DELETE RESTRICT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ownership_change_proposals_principal_shape') THEN
    ALTER TABLE ownership_change_proposals ADD CONSTRAINT ownership_change_proposals_principal_shape CHECK (created_by_principal IS NULL
      OR created_by_principal ~ '^(ai-team:[a-z]+|user:[0-9a-f-]{36}|system:[a-z0-9_.-]+)$');
  END IF;
  -- An AI teammate always names the authority it acted under: a record, or the basis in words.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ownership_change_proposals_ai_authority') THEN
    ALTER TABLE ownership_change_proposals ADD CONSTRAINT ownership_change_proposals_ai_authority CHECK (created_by_principal IS NULL
      OR created_by_principal NOT LIKE 'ai-team:%' OR created_authority_id IS NOT NULL OR length(btrim(coalesce(created_authority_basis, ''))) >= 20);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ownership_change_proposals_evidence_shape') THEN
    ALTER TABLE ownership_change_proposals ADD CONSTRAINT ownership_change_proposals_evidence_shape CHECK (evidence IS NULL OR jsonb_typeof(evidence) = 'object');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ownership_change_proposals_review_flags_check') THEN
    ALTER TABLE ownership_change_proposals ADD CONSTRAINT ownership_change_proposals_review_flags_check CHECK (review_flags <@ ARRAY[
      'seller_not_owner_of_record', 'seller_not_stated', 'buyer_not_grantee', 'buyer_matches_owner_of_record']::text[]);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ownership_change_proposals_idempotency_key_shape') THEN
    ALTER TABLE ownership_change_proposals ADD CONSTRAINT ownership_change_proposals_idempotency_key_shape CHECK (idempotency_key IS NULL
      OR length(btrim(idempotency_key)) BETWEEN 8 AND 250);
  END IF;
END $c$;
CREATE UNIQUE INDEX IF NOT EXISTS uq_ownership_proposals_idempotency_key ON ownership_change_proposals (idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ownership_proposals_principal ON ownership_change_proposals (created_by_principal, created_at DESC) WHERE created_by_principal IS NOT NULL;

COMMENT ON COLUMN ownership_change_proposals.created_by_principal IS 'Who prepared the proposal: ai-team:<persona>, user:<uuid> or system:<name> (migration 625). Set once; NULL on rows from before 625.';
COMMENT ON COLUMN ownership_change_proposals.created_authority_id IS 'The standing delegated authority (596) an AI teammate prepared the proposal under (migration 625).';
COMMENT ON COLUMN ownership_change_proposals.created_authority_basis IS 'The authority in words when there is no authority record (migration 625).';
COMMENT ON COLUMN ownership_change_proposals.preparation_notes IS 'The preparer''s notes. Set once; approval writes decision_notes, never this (migration 625).';
COMMENT ON COLUMN ownership_change_proposals.evidence IS 'The evidence the proposal rests on: closing packet, county deed, appraisal-district record or title company notice (migration 625).';
COMMENT ON COLUMN ownership_change_proposals.review_flags IS 'What the approver must look at, set when the proposal is prepared (migration 625).';
COMMENT ON COLUMN ownership_change_proposals.idempotency_key IS 'A retried preparation creates one proposal (unique when present, migration 625).';
COMMENT ON COLUMN ownership_change_proposals.approval_authorization_event_id IS 'The person''s authorization event (authorization_events, event authorized) the approval relied on; set by the guard at approval, never by the caller (migration 625).';
COMMENT ON COLUMN ownership_change_proposals.approval_authorization_id IS 'The owner authorization (owner_authorizations, scope ownership_transfers) when the approval came by verified reply or chat (migration 625).';

-- 2) source: the evidence kinds ------------------------------------------------
ALTER TABLE ownership_change_proposals DROP CONSTRAINT IF EXISTS ownership_change_proposals_source_check;
ALTER TABLE ownership_change_proposals ADD CONSTRAINT ownership_change_proposals_source_check
  CHECK (source IN ('vantaca_import', 'manual_entry', 'title_company', 'estoppel_response', 'county_deed', 'appraisal_district'));

-- 3) The fingerprint of a proposal: what the approver saw. A change after it was shown
--    (buyer, date, seller, evidence, flags) means it must be shown again.
CREATE OR REPLACE FUNCTION ownership_proposal_fingerprint(o ownership_change_proposals) RETURNS text LANGUAGE sql STABLE AS $fn$
  SELECT conversion_sha256_jsonb(jsonb_build_object(
    'id', o.id, 'property_id', o.property_id, 'community_id', o.community_id, 'status', o.status,
    'current_contact_id', o.current_contact_id, 'proposed_owner_name', o.proposed_owner_name, 'proposed_owner_email', o.proposed_owner_email,
    'proposed_owner_phone', o.proposed_owner_phone, 'proposed_mailing_address', o.proposed_mailing_address, 'vantaca_account_id', o.vantaca_account_id,
    'effective_start_date', o.effective_start_date, 'home_sale_id', o.home_sale_id, 'created_by_principal', o.created_by_principal,
    'evidence', o.evidence, 'review_flags', to_jsonb(o.review_flags)));
$fn$;

-- 4) Guard: attribution is written once; an AI teammate prepares only; a person approves,
--    and the approval names the authorization it relied on.
CREATE OR REPLACE FUNCTION ownership_change_proposals_attribution_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE fp text; ev record;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.created_by_principal LIKE 'ai-team:%' AND NEW.status <> 'pending' THEN
      RAISE EXCEPTION 'an AI teammate prepares a pending ownership proposal only; a person approves it' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.approval_authorization_event_id IS NOT NULL OR NEW.approval_authorization_id IS NOT NULL THEN
      RAISE EXCEPTION 'the approval''s authorization is recorded when the proposal is approved' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF (OLD.created_by_principal IS NOT NULL AND NEW.created_by_principal IS DISTINCT FROM OLD.created_by_principal)
     OR (OLD.created_authority_id IS NOT NULL AND NEW.created_authority_id IS DISTINCT FROM OLD.created_authority_id)
     OR (OLD.created_authority_basis IS NOT NULL AND NEW.created_authority_basis IS DISTINCT FROM OLD.created_authority_basis)
     OR (OLD.preparation_notes IS NOT NULL AND NEW.preparation_notes IS DISTINCT FROM OLD.preparation_notes)
     OR (OLD.evidence IS NOT NULL AND NEW.evidence IS DISTINCT FROM OLD.evidence)
     OR (OLD.idempotency_key IS NOT NULL AND NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key)
     OR NEW.review_flags IS DISTINCT FROM OLD.review_flags THEN
    RAISE EXCEPTION 'a proposal''s preparation record (who prepared it, under what authority, notes, evidence, flags) is written once' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'pending' AND NEW.status = 'approved' THEN
    -- The authorization of exactly what was shown (the fingerprint of the row before approval), by a person.
    fp := ownership_proposal_fingerprint(OLD);
    SELECT e.id, e.authorization_id INTO ev FROM authorization_events e
     WHERE e.action_type = 'ownership_transfer' AND e.target_id = NEW.id::text AND e.event = 'authorized' AND e.fingerprint = fp
       AND length(btrim(coalesce(e.authorized_by_email, ''))) > 0 AND e.authorized_by_email NOT LIKE 'ai-team:%'
       AND e.occurred_at >= now() - interval '30 minutes'
       AND ((e.authority_kind = 'in_app' AND e.authorized_by_user_id IS NOT NULL)
         OR (e.authority_kind = 'request' AND EXISTS (
              SELECT 1 FROM owner_authorizations a
               WHERE a.id = e.authorization_id AND a.scope = 'ownership_transfers' AND a.status IN ('authorized', 'executed')
                 AND EXISTS (SELECT 1 FROM jsonb_array_elements(a.items) y WHERE y->>'proposal_id' = NEW.id::text AND y->>'fingerprint' = fp))))
     ORDER BY e.occurred_at DESC LIMIT 1;
    IF FOUND THEN
      NEW.approval_authorization_event_id := ev.id;
      NEW.approval_authorization_id := ev.authorization_id;
    ELSIF NEW.created_by_principal LIKE 'ai-team:%' THEN
      RAISE EXCEPTION 'this transfer was prepared by %; a person must authorize exactly this proposal (Ownership Review or a verified owner authorization) before it is approved', NEW.created_by_principal USING ERRCODE = 'check_violation';
    END IF;
  ELSIF (NEW.approval_authorization_event_id, NEW.approval_authorization_id) IS DISTINCT FROM (OLD.approval_authorization_event_id, OLD.approval_authorization_id) THEN
    RAISE EXCEPTION 'the approval''s authorization is recorded once, when the proposal is approved' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$fn$;
DROP TRIGGER IF EXISTS trg_ownership_change_proposals_attribution_guard ON ownership_change_proposals;
CREATE TRIGGER trg_ownership_change_proposals_attribution_guard BEFORE INSERT OR UPDATE ON ownership_change_proposals
  FOR EACH ROW EXECUTE FUNCTION ownership_change_proposals_attribution_guard();

-- 5) Verified owner authorization (email reply or chat) of ownership transfers ----------
-- Ed 2026-12-01: "Recognize verified chat authorization as an approval source, retaining the
-- original authorization, identity, timestamp and exact scope." The Owner Authorization Service
-- already does this for other scopes: a request with exact items and per-item fingerprints built
-- here, authorized ONLY by owner_authorization_record_chat (596: the recorder script's verified
-- transcript line, quote, session and message ids, hashes, age) or the owner's email reply. The
-- owner_authorizations guard refuses any other status change, so the server cannot forge one.
DO $s$
DECLARE def text; list text;
BEGIN
  SELECT pg_get_constraintdef(c.oid) INTO def FROM pg_constraint c WHERE c.conrelid = 'owner_authorizations'::regclass AND c.conname = 'owner_authorizations_scope_check';
  IF def IS NULL THEN RAISE EXCEPTION 'owner_authorizations_scope_check not found'; END IF;
  list := substring(def FROM 'ARRAY\[(.*)\]');
  IF list IS NULL THEN RAISE EXCEPTION 'unexpected scope constraint shape: %', def; END IF;
  IF position('''ownership_transfers''' IN def) = 0 THEN
    EXECUTE 'ALTER TABLE owner_authorizations DROP CONSTRAINT owner_authorizations_scope_check';
    list := list || ', ''ownership_transfers''::text';
    EXECUTE format('ALTER TABLE owner_authorizations ADD CONSTRAINT owner_authorizations_scope_check CHECK (scope = ANY (ARRAY[%s]))', list);
  END IF;
END $s$;

CREATE OR REPLACE FUNCTION owner_authorization_request_ownership_transfers(p_subject text, p_summary text, p_proposal_ids jsonb, p_owner_email text, p_requested_by text, p_hours integer DEFAULT 24)
RETURNS jsonb LANGUAGE plpgsql AS $fn$
DECLARE items jsonb := '[]'::jsonb; pid text; o ownership_change_proposals%ROWTYPE; n int := 0; new_id uuid; addr text; seen text[] := '{}';
BEGIN
  IF p_hours IS NULL OR p_hours < 1 OR p_hours > 168 THEN RAISE EXCEPTION 'an authorization request expires within 1 to 168 hours' USING ERRCODE = 'check_violation'; END IF;
  IF length(btrim(coalesce(p_owner_email, ''))) < 3 THEN RAISE EXCEPTION 'the owner email is required' USING ERRCODE = 'check_violation'; END IF;
  IF coalesce(p_subject, '') !~ '^Owner authorization [0-9A-F]{8}\M' THEN RAISE EXCEPTION 'the subject starts with "Owner authorization <CODE>"' USING ERRCODE = 'check_violation'; END IF;
  IF p_proposal_ids IS NULL OR jsonb_typeof(p_proposal_ids) <> 'array' OR jsonb_array_length(p_proposal_ids) NOT BETWEEN 1 AND 25 THEN
    RAISE EXCEPTION 'an ownership transfer authorization names 1 to 25 proposals' USING ERRCODE = 'check_violation';
  END IF;
  FOR pid IN SELECT x.v FROM jsonb_array_elements_text(p_proposal_ids) WITH ORDINALITY AS x(v, i) ORDER BY x.i LOOP
    IF pid !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN RAISE EXCEPTION 'proposal id % is not an id', pid USING ERRCODE = 'check_violation'; END IF;
    IF lower(pid) = ANY (seen) THEN RAISE EXCEPTION 'proposal % is listed twice', pid USING ERRCODE = 'check_violation'; END IF;
    seen := seen || lower(pid);
    SELECT * INTO o FROM ownership_change_proposals WHERE id = pid::uuid;
    IF NOT FOUND THEN RAISE EXCEPTION 'proposal % not found', pid USING ERRCODE = 'check_violation'; END IF;
    IF o.status <> 'pending' THEN RAISE EXCEPTION 'proposal % is %, not pending', pid, o.status USING ERRCODE = 'check_violation'; END IF;
    IF o.effective_start_date IS NULL THEN RAISE EXCEPTION 'proposal % has no settlement date', pid USING ERRCODE = 'check_violation'; END IF;
    IF EXISTS (SELECT 1 FROM owner_authorizations a WHERE a.scope = 'ownership_transfers' AND a.status IN ('requested', 'authorized') AND now() <= a.expires_at
               AND EXISTS (SELECT 1 FROM jsonb_array_elements(a.items) y WHERE y->>'proposal_id' = o.id::text)) THEN
      RAISE EXCEPTION 'an open request already covers proposal %', pid USING ERRCODE = 'check_violation';
    END IF;
    SELECT street_address INTO addr FROM properties WHERE id = o.property_id;
    n := n + 1;
    items := items || jsonb_build_array(jsonb_build_object('n', n, 'object_type', 'ownership_transfer', 'proposal_id', o.id::text,
      'community_id', o.community_id::text, 'property_id', o.property_id::text, 'address', addr, 'settlement_date', o.effective_start_date,
      'buyer', o.proposed_owner_name, 'seller', o.current_owner_name, 'prepared_by', o.created_by_principal, 'source', o.source,
      'review_flags', to_jsonb(o.review_flags), 'fingerprint', ownership_proposal_fingerprint(o)));
  END LOOP;
  INSERT INTO owner_authorizations (scope, subject, summary, items, items_sha256, owner_email, requested_by, expires_at, coordinator, sensitivity_tier)
  VALUES ('ownership_transfers', btrim(p_subject), p_summary, items, conversion_sha256_jsonb(items), lower(btrim(p_owner_email)), p_requested_by,
    now() + make_interval(hours => p_hours), 'ai-team:amanda', 1)
  RETURNING id INTO new_id;
  RETURN jsonb_build_object('id', new_id, 'items', items, 'items_sha256', conversion_sha256_jsonb(items));
END $fn$;
REVOKE ALL ON FUNCTION ownership_proposal_fingerprint(ownership_change_proposals), owner_authorization_request_ownership_transfers(text, text, jsonb, text, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION ownership_proposal_fingerprint(ownership_change_proposals), owner_authorization_request_ownership_transfers(text, text, jsonb, text, text, integer) TO service_role;

-- 6) Reese's standing authority: prepare pending proposals, nothing else ------------
INSERT INTO delegated_authorities (persona, action_class, version, description, executes, per_transaction_cents, per_day_cents, conditions, escalate_if, granted_by, granted_evidence, granted_via)
SELECT 'reese', 'ownership_transfer_proposal', 1,
  'Prepare PENDING ownership transfer proposals from a closing packet, a county deed or appraisal-district record, or a title company notice (ownership_proposal_prepare_ai). Never approves or applies a transfer; writes no ledger, GL, contact or ownership row. The owner approves in Ownership Review.',
  true, NULL, NULL,
  '{"creates":"pending_ownership_proposal","approves":false,"ledger_writes":false,"requires_evidence":true,"requires_idempotency_key":true,"evidence_kinds":["closing_packet","county_deed","appraisal_district","title_notice"]}'::jsonb,
  '["seller_not_owner_of_record","seller_not_stated","buyer_not_grantee","buyer_matches_owner_of_record"]'::jsonb,
  'Ed Gojara (owner)',
  'Ed Gojara 2026-12-01 instruction: Reese prepares pending ownership transfers without employee intervention; Ed approves them. Activated by applying migration 625 in the owner-only Approve & Apply panel.',
  '625_reese_pending_ownership_transfers.sql'
WHERE NOT EXISTS (SELECT 1 FROM delegated_authorities d WHERE d.persona = 'reese' AND d.action_class = 'ownership_transfer_proposal');

-- 7) Name words for the seller check (the same rule as lib/home_sales/closing_sale.js nameWords)
CREATE OR REPLACE FUNCTION ownership_name_words(p text) RETURNS text[] LANGUAGE sql IMMUTABLE AS $fn$
  SELECT coalesce(array_agg(w), '{}'::text[])
    FROM regexp_split_to_table(regexp_replace(lower(coalesce(p, '')), '[^a-z0-9 ]+', ' ', 'g'), '\s+') AS w
   WHERE length(w) >= 2 AND w <> ALL (ARRAY['llc', 'inc', 'co', 'corp', 'company', 'ltd', 'lp', 'llp', 'homes', 'home', 'trust', 'trustee', 'trustees',
     'revocable', 'living', 'family', 'estate', 'the', 'and', 'of', 'et', 'al', 'ux', 'mr', 'mrs', 'ms', 'jr', 'sr']);
$fn$;

-- 8) The one controlled path: a pending proposal under Reese's authority ----------
CREATE OR REPLACE FUNCTION ownership_proposal_prepare_ai(
  p_authority       uuid,
  p_persona         text,
  p_property_id     uuid,
  p_settlement_date date,
  p_buyer           jsonb,
  p_evidence        jsonb,
  p_idempotency_key text,
  p_reason          text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE
  da         delegated_authorities%ROWTYPE;
  prop       properties%ROWTYPE;
  ten        ownership_tenures%ROWTYPE;
  comm       record;
  own        record;
  prior      record;
  n          int;
  k          text := btrim(coalesce(p_idempotency_key, ''));
  ev_kind    text := coalesce(p_evidence->>'kind', '');
  today      date := (now() AT TIME ZONE 'America/Chicago')::date;
  buyer_name text := btrim(coalesce(p_buyer->>'name', ''));
  buyer_mail text := nullif(btrim(coalesce(p_buyer->>'email', '')), '');
  seller     text;
  src        text;
  rec_date   date;
  doc_id     text;
  flags      text[] := '{}';
  new_id     uuid;
BEGIN
  IF length(k) NOT BETWEEN 8 AND 250 THEN RAISE EXCEPTION 'an idempotency key (8 to 250 characters) is required' USING ERRCODE = 'check_violation'; END IF;
  SELECT id, status, property_id INTO prior FROM ownership_change_proposals WHERE idempotency_key = k;
  IF FOUND THEN
    IF prior.property_id <> p_property_id THEN RAISE EXCEPTION 'this idempotency key was already used for another lot' USING ERRCODE = 'check_violation'; END IF;
    RETURN jsonb_build_object('action', 'already', 'proposal_id', prior.id, 'status', prior.status);
  END IF;

  -- Authority: active, this persona, this class. Nothing else is granted here.
  SELECT * INTO da FROM delegated_authorities WHERE id = p_authority;
  IF NOT FOUND OR da.persona IS DISTINCT FROM p_persona OR da.action_class <> 'ownership_transfer_proposal' OR da.revoked_at IS NOT NULL OR da.superseded_at IS NOT NULL THEN
    RAISE EXCEPTION 'no active ownership_transfer_proposal authority for %', coalesce(p_persona, '(none)') USING ERRCODE = 'check_violation';
  END IF;
  IF length(btrim(coalesce(p_reason, ''))) < 10 THEN RAISE EXCEPTION 'a reason (10+ characters) is required' USING ERRCODE = 'check_violation'; END IF;

  -- The lot, in a managed community within the authority's scope.
  SELECT * INTO prop FROM properties WHERE id = p_property_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'lot % not found', p_property_id USING ERRCODE = 'check_violation'; END IF;
  SELECT id, name, management_status INTO comm FROM communities WHERE id = prop.community_id;
  IF comm.management_status NOT IN ('active', 'onboarding') OR comm.name ~* 'eaglewood' THEN
    RAISE EXCEPTION 'the lot is not in a community under management' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT da.scope_all_communities AND NOT (prop.community_id = ANY (da.scope_community_ids)) THEN
    RAISE EXCEPTION 'the authority does not cover this community' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('ownership_proposal:' || prop.id::text, 0));

  -- Buyer and the deed / settlement date.
  IF buyer_name = '' OR length(buyer_name) > 200 THEN RAISE EXCEPTION 'the buyer''s name is required' USING ERRCODE = 'check_violation'; END IF;
  IF buyer_mail IS NOT NULL AND buyer_mail !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN RAISE EXCEPTION 'the buyer email is not an email address' USING ERRCODE = 'check_violation'; END IF;
  IF p_settlement_date IS NULL THEN RAISE EXCEPTION 'the deed or settlement date is required' USING ERRCODE = 'check_violation'; END IF;
  IF p_settlement_date > today THEN RAISE EXCEPTION 'the deed or settlement date % is in the future', p_settlement_date USING ERRCODE = 'check_violation'; END IF;
  IF p_settlement_date < DATE '1990-01-01' THEN RAISE EXCEPTION 'the deed or settlement date % is not plausible', p_settlement_date USING ERRCODE = 'check_violation'; END IF;

  -- Evidence.
  IF p_evidence IS NULL OR jsonb_typeof(p_evidence) <> 'object' THEN RAISE EXCEPTION 'evidence is required' USING ERRCODE = 'check_violation'; END IF;
  IF ev_kind = 'closing_packet' THEN
    doc_id := p_evidence->>'document_id';
    IF doc_id IS NULL OR doc_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR NOT EXISTS (SELECT 1 FROM library_documents d WHERE d.id = doc_id::uuid AND d.community_id = prop.community_id) THEN
      RAISE EXCEPTION 'the closing packet must be a document on file for this community' USING ERRCODE = 'check_violation';
    END IF;
    src := 'title_company'; seller := p_evidence->>'seller_name';
  ELSIF ev_kind IN ('county_deed', 'appraisal_district') THEN
    IF length(btrim(coalesce(p_evidence->>'instrument_number', ''))) NOT BETWEEN 3 AND 60 THEN RAISE EXCEPTION 'the deed instrument number is required' USING ERRCODE = 'check_violation'; END IF;
    IF coalesce(p_evidence->>'recording_date', '') !~ '^\d{4}-\d{2}-\d{2}$' THEN RAISE EXCEPTION 'the recording date (YYYY-MM-DD) is required' USING ERRCODE = 'check_violation'; END IF;
    BEGIN rec_date := (p_evidence->>'recording_date')::date;
    EXCEPTION WHEN others THEN RAISE EXCEPTION 'the recording date is not a date' USING ERRCODE = 'check_violation'; END;
    IF rec_date > today THEN RAISE EXCEPTION 'the recording date % is in the future', rec_date USING ERRCODE = 'check_violation'; END IF;
    IF p_settlement_date > rec_date THEN RAISE EXCEPTION 'the deed date % is after its recording date %', p_settlement_date, rec_date USING ERRCODE = 'check_violation'; END IF;
    IF length(btrim(coalesce(p_evidence->>'grantor', ''))) = 0 OR length(btrim(coalesce(p_evidence->>'grantee', ''))) = 0 THEN
      RAISE EXCEPTION 'the deed grantor and grantee are required' USING ERRCODE = 'check_violation';
    END IF;
    IF NOT (ownership_name_words(p_evidence->>'grantee') && ownership_name_words(buyer_name)) THEN flags := flags || 'buyer_not_grantee'::text; END IF;
    src := ev_kind; seller := p_evidence->>'grantor';
  ELSIF ev_kind = 'title_notice' THEN
    IF length(btrim(coalesce(p_evidence->>'title_company', ''))) = 0 THEN RAISE EXCEPTION 'the title company is required' USING ERRCODE = 'check_violation'; END IF;
    doc_id := p_evidence->>'document_id';
    IF doc_id IS NOT NULL THEN
      IF doc_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
         OR NOT EXISTS (SELECT 1 FROM library_documents d WHERE d.id = doc_id::uuid AND d.community_id = prop.community_id) THEN
        RAISE EXCEPTION 'the title notice document must be on file for this community' USING ERRCODE = 'check_violation';
      END IF;
    ELSIF coalesce(p_evidence->>'email_message_id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR NOT EXISTS (SELECT 1 FROM email_messages m WHERE m.id = (p_evidence->>'email_message_id')::uuid) THEN
      RAISE EXCEPTION 'the title notice must be a document or an email on file' USING ERRCODE = 'check_violation';
    END IF;
    src := 'title_company'; seller := p_evidence->>'seller_name';
  ELSE
    RAISE EXCEPTION 'evidence kind must be closing_packet, county_deed, appraisal_district or title_notice' USING ERRCODE = 'check_violation';
  END IF;

  -- The current tenure and the owner of record.
  SELECT count(*) INTO n FROM ownership_tenures WHERE property_id = prop.id AND kind = 'owner' AND end_date IS NULL;
  IF n <> 1 THEN RAISE EXCEPTION 'the lot has % current ownership tenures; exactly one is required', n USING ERRCODE = 'check_violation'; END IF;
  SELECT * INTO ten FROM ownership_tenures WHERE property_id = prop.id AND kind = 'owner' AND end_date IS NULL;
  IF ten.start_date IS NOT NULL AND p_settlement_date <= ten.start_date THEN
    RAISE EXCEPTION 'the deed date % is not after the current owner''s start date %; if the lot sold more than once, record the earlier sale first', p_settlement_date, ten.start_date USING ERRCODE = 'check_violation';
  END IF;
  SELECT owner_contact_id, owner_name, owner_email INTO own FROM v_current_property_owners WHERE property_id = prop.id;
  IF own.owner_contact_id IS NULL THEN RAISE EXCEPTION 'no current owner on file; record the seller first' USING ERRCODE = 'check_violation'; END IF;
  IF length(btrim(coalesce(seller, ''))) = 0 THEN
    flags := flags || 'seller_not_stated'::text;
  ELSIF NOT EXISTS (SELECT 1 FROM property_ownerships po JOIN contacts c ON c.id = po.contact_id
                     WHERE po.property_id = prop.id AND po.end_date IS NULL AND ownership_name_words(c.full_name) && ownership_name_words(seller)) THEN
    flags := flags || 'seller_not_owner_of_record'::text;
  END IF;
  IF EXISTS (SELECT 1 FROM property_ownerships po JOIN contacts c ON c.id = po.contact_id
              WHERE po.property_id = prop.id AND po.end_date IS NULL AND ownership_name_words(c.full_name) @> ownership_name_words(buyer_name)
                AND cardinality(ownership_name_words(buyer_name)) > 0) THEN
    flags := flags || 'buyer_matches_owner_of_record'::text;
  END IF;

  -- Duplicates.
  SELECT id, effective_start_date INTO prior FROM ownership_change_proposals WHERE property_id = prop.id AND status = 'pending' ORDER BY created_at LIMIT 1;
  IF FOUND THEN RAISE EXCEPTION 'a transfer is already pending for this lot (proposal %, %)', prior.id, coalesce(prior.effective_start_date::text, 'no date') USING ERRCODE = 'check_violation'; END IF;
  IF EXISTS (SELECT 1 FROM ownership_change_proposals WHERE property_id = prop.id AND status = 'approved' AND effective_start_date = p_settlement_date) THEN
    RAISE EXCEPTION 'a transfer for this lot on % is already recorded', p_settlement_date USING ERRCODE = 'check_violation';
  END IF;

  INSERT INTO ownership_change_proposals (property_id, community_id, current_contact_id, current_owner_name, current_owner_email,
      proposed_owner_name, proposed_owner_email, proposed_owner_phone, proposed_mailing_address, source, status, effective_start_date,
      created_by_principal, created_authority_id, preparation_notes, evidence, review_flags, idempotency_key)
  VALUES (prop.id, prop.community_id, own.owner_contact_id, own.owner_name, own.owner_email,
      buyer_name, buyer_mail, nullif(btrim(coalesce(p_buyer->>'phone', '')), ''), nullif(btrim(coalesce(p_buyer->>'mailing_address', '')), ''),
      src, 'pending', p_settlement_date,
      'ai-team:' || p_persona, da.id, btrim(p_reason), p_evidence, flags, k)
  RETURNING id INTO new_id;

  INSERT INTO audit_events (community_id, actor_user_id, actor_name, actor_persona, delegated_authority_id, entity_type, entity_id, action, field,
      previous_value, new_value, reason, route, record_ownership, evidence, idempotency_key)
  VALUES (prop.community_id, NULL, initcap(p_persona) || ' (AI teammate)', p_persona, da.id, 'ownership_change_proposal', new_id::text,
      'ownership_proposal.prepared', 'status', NULL,
      jsonb_build_object('status', 'pending', 'property_id', prop.id, 'settlement_date', p_settlement_date, 'source', src,
        'seller_tenure_id', ten.id, 'review_flags', to_jsonb(flags)),
      btrim(p_reason), 'db:ownership_proposal_prepare_ai', 'association_record', p_evidence, 'ownership_proposal_prepare:' || k);

  RETURN jsonb_build_object('action', 'created', 'proposal_id', new_id, 'source', src, 'review_flags', to_jsonb(flags),
    'seller_tenure_id', ten.id, 'settlement_date', p_settlement_date);
END;
$fn$;
REVOKE ALL ON FUNCTION ownership_proposal_prepare_ai(uuid, text, uuid, date, jsonb, jsonb, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION ownership_proposal_prepare_ai(uuid, text, uuid, date, jsonb, jsonb, text, text) TO service_role;

-- 9) The review queue shows the attribution (columns appended) -----------------
CREATE OR REPLACE VIEW v_ownership_proposals_queue AS
SELECT
  p.id,
  p.community_id,
  (SELECT name FROM communities WHERE id = p.community_id) AS community_name,
  p.property_id,
  prop.street_address,
  prop.unit,
  p.current_owner_name,
  p.current_owner_email,
  p.proposed_owner_name,
  p.proposed_owner_email,
  p.proposed_mailing_address,
  p.source,
  p.source_filename,
  p.vantaca_account_id,
  p.status,
  p.created_at,
  p.reviewed_at,
  p.reviewed_by,
  p.decision_notes,
  EXTRACT(EPOCH FROM (NOW() - p.created_at)) / 86400.0 AS age_days,
  p.current_contact_id,
  p.effective_start_date,
  p.effective_end_date_prior,
  p.home_sale_id,
  p.seller_tenure_id,
  p.buyer_tenure_id,
  p.transfer_exceptions,
  p.created_by_principal,
  p.created_authority_id,
  p.created_authority_basis,
  p.preparation_notes,
  p.evidence,
  p.review_flags,
  p.approval_authorization_event_id,
  p.approval_authorization_id,
  ownership_proposal_fingerprint(p) AS fingerprint
FROM ownership_change_proposals p
LEFT JOIN properties prop ON prop.id = p.property_id;
GRANT SELECT ON v_ownership_proposals_queue TO service_role, authenticated;

-- 10) Attribution backfill: the five proposals prepared 2026-12-01 ---------------
UPDATE ownership_change_proposals
   SET created_by_principal = 'ai-team:reese',
       created_authority_basis = 'Ed Gojara chat instruction 2026-12-01 to a Claude Code session acting as Reese (not a recorded owner authorization; the instruction is quoted in preparation_notes)',
       preparation_notes = source_filename
 WHERE created_by_principal IS NULL
   AND source = 'manual_entry'
   AND created_at >= TIMESTAMPTZ '2026-12-01 00:00:00-06' AND created_at < TIMESTAMPTZ '2026-12-03 00:00:00-06'
   AND source_filename LIKE 'Prepared by Claude Code acting as Reese under Ed Gojara''s chat authorization 12/1/2026.%';

-- 11) Guards ---------------------------------------------------------------------
DO $g$
DECLARE n bigint;
BEGIN
  SELECT count(*) INTO n FROM ownership_change_proposals WHERE created_by_principal = 'ai-team:reese' AND created_authority_id IS NULL;
  IF n <> 5 THEN RAISE EXCEPTION 'guard: % proposals backfilled; expected the 5 prepared 2026-12-01', n; END IF;
  SELECT count(*) INTO n FROM ownership_change_proposals p JOIN _m625_before b ON b.id = p.id
   WHERE md5((to_jsonb(p) - 'updated_at' - 'created_by_principal' - 'created_authority_id' - 'created_authority_basis' - 'preparation_notes'
              - 'evidence' - 'review_flags' - 'idempotency_key' - 'approval_authorization_event_id' - 'approval_authorization_id')::text) <> b.h;
  IF n <> 0 THEN RAISE EXCEPTION 'guard: % existing proposals changed outside the attribution columns', n; END IF;
  SELECT count(*) INTO n FROM ownership_change_proposals;
  IF n <> (SELECT count(*) FROM _m625_before) THEN RAISE EXCEPTION 'guard: proposal row count changed'; END IF;
  SELECT count(*) INTO n FROM delegated_authorities WHERE persona = 'reese' AND action_class = 'ownership_transfer_proposal' AND revoked_at IS NULL AND superseded_at IS NULL;
  IF n <> 1 THEN RAISE EXCEPTION 'guard: % active Reese proposal authorities', n; END IF;
END $g$;

COMMIT;
