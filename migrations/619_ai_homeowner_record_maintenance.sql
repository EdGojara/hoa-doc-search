-- ============================================================================
-- 619_ai_homeowner_record_maintenance.sql  (Ed Gojara 2026-11-29)
-- ----------------------------------------------------------------------------
-- Ed: "Routine homeowner record maintenance supported by verified documentation
-- should not require human intervention. Appropriate controls, source
-- documentation and audit trails should exist, but we should not require a
-- human login to perform routine management functions."
--
-- The AI path for a homeowner's MAILING ADDRESS and CONTACT METHODS, beside the
-- staff paths, which are not changed (set_contact_mailing_address() of 549 and
-- the Homeowner 360 / contacts routes stay exactly as they are). Nothing here
-- grants authority: each call names an ACTIVE delegated authority of class
-- homeowner_record_update for that persona (migration 596 table). That class is
-- granted only by the owner's authorization of a policy request
-- (owner_authorization_request_policy -> delegated_authority_apply_authorized);
-- until he approves it, both functions refuse every call.
--
-- 1. contacts
--    mailing_address_source may also be 'ai_verified_document' (an AI teammate
--    set it from a verified source document under standing authority);
--    mailing_address_updated_by_persona records which teammate (beside the
--    employee FK mailing_address_updated_by, which stays NULL for an AI write:
--    no AI teammate has an employee account).
--    contacts_mailing_address_guard (549) is re-created: the AI function writes
--    like the staff function (writer 'ai'); an import or sync can replace
--    neither a staff-entered nor an AI-verified address (kept, recorded).
-- 2. contact_mailing_address_changes (549 history) gains the AI actor beside
--    changed_by_user_id: changed_by_persona, delegated_authority_id, evidence,
--    idempotency_key; kinds ai_change / ai_confirmed. A row names exactly one
--    actor kind (CHECK).
-- 3. set_contact_mailing_address_ai(): the AI write path. Requires the active
--    authority (persona, class, community scope), source evidence (a library
--    document, an email message or a document path, plus the basis) and an
--    idempotency key (a retry returns the first result, writes nothing).
--    THE STAFF-ENTERED RULE: an AI change to an address an employee entered is
--    NOT applied. It returns review_required (the caller routes it to Amanda's
--    independent review). It is applied only when (a) that review cleared it
--    (p_review names an open standing_review objective and Amanda) AND (b) the
--    evidence is NEWER than the employee's entry (its date, the email's
--    received time or the document's filing time is after
--    mailing_address_updated_at). Otherwise the staff address stands.
--    Writes the contact, the history row, the unmailed-letter flags and holds
--    (same rules as 549) and one AI audit event (migration 617), atomically.
-- 4. contact_info_ai_changes: append-only history of AI contact-method changes.
--    contact_info_ai_update(): add an email / phone (optionally primary), an
--    opt-out (sms or email) or an SMS opt-in, with the same authority, evidence
--    and idempotency rules. OPT-OUT is always honoured (no review, no conflict
--    rule). OPT-IN requires the homeowner's own message: an inbound email from
--    an address on file for that contact; with an opt-out on file it goes to
--    review. Changing the primary email or phone to a different value needs the
--    homeowner's own message, or else goes to review.
--
-- Record ownership: association_record (the HOA member roster and its history).
-- Both history tables carry a community FK. Server-only: RLS on, no client
-- access; the functions are executable by service_role only.
-- No existing row changes.
-- ============================================================================
BEGIN;

-- 1. contacts -----------------------------------------------------------------
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS mailing_address_updated_by_persona text;
DO $c$ BEGIN
  ALTER TABLE contacts DROP CONSTRAINT IF EXISTS contacts_mailing_address_source_check;
  ALTER TABLE contacts ADD CONSTRAINT contacts_mailing_address_source_check
    CHECK (mailing_address_source IS NULL OR mailing_address_source IN ('staff', 'ai_verified_document'));
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'contacts_mailing_updated_by_persona_check') THEN
    ALTER TABLE contacts ADD CONSTRAINT contacts_mailing_updated_by_persona_check
      CHECK (mailing_address_updated_by_persona IS NULL OR mailing_address_updated_by_persona IN ('amanda', 'reese', 'claire'));
  END IF;
END $c$;
COMMENT ON COLUMN contacts.mailing_address_source IS 'staff = an employee entered this mailing address (set_contact_mailing_address); ai_verified_document = an AI teammate set it from a verified source document under standing authority (set_contact_mailing_address_ai, mig 619). Imports and syncs replace neither. NULL = imported or legacy.';
COMMENT ON COLUMN contacts.mailing_address_updated_by_persona IS 'The AI teammate that last set the mailing address (mig 619). mailing_address_updated_by (an employee) is NULL on an AI write.';

CREATE OR REPLACE FUNCTION contacts_mailing_address_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $fn$
DECLARE
  v_writer  TEXT := coalesce(current_setting('trusted.mailing_address_writer', true), '');
  v_staff   BOOLEAN;
  v_struct  BOOLEAN;
  v_text    BOOLEAN;
  v_parts   TEXT[];
  v_n       INT;
  v_last    TEXT;
  v_m       TEXT[];
  v_comm    UUID;
BEGIN
  -- The two record functions (staff 549, AI 619) write both address forms and their provenance themselves.
  v_staff := v_writer IN ('staff', 'ai');
  IF TG_OP = 'UPDATE' THEN
    v_struct := (NEW.mailing_street, NEW.mailing_unit, NEW.mailing_city, NEW.mailing_state, NEW.mailing_zip, NEW.mailing_country)
                IS DISTINCT FROM (OLD.mailing_street, OLD.mailing_unit, OLD.mailing_city, OLD.mailing_state, OLD.mailing_zip, OLD.mailing_country);
    v_text := NEW.mailing_address IS DISTINCT FROM OLD.mailing_address;
    IF NOT v_staff THEN
      -- Only the record functions stamp who entered an address.
      NEW.mailing_address_source := OLD.mailing_address_source;
      NEW.mailing_address_updated_at := OLD.mailing_address_updated_at;
      NEW.mailing_address_updated_by := OLD.mailing_address_updated_by;
      NEW.mailing_address_updated_by_persona := OLD.mailing_address_updated_by_persona;
      IF OLD.mailing_address_source IN ('staff', 'ai_verified_document') AND (v_struct OR v_text) THEN
        -- An import or sync may not replace a recorded address: keep it, and record the attempt.
        SELECT p.community_id INTO v_comm FROM property_ownerships o JOIN properties p ON p.id = o.property_id
         WHERE o.contact_id = OLD.id AND o.end_date IS NULL ORDER BY o.is_primary DESC NULLS LAST, o.start_date NULLS LAST, o.id LIMIT 1;
        INSERT INTO contact_mailing_address_changes (contact_id, community_id, kind, previous_address, new_address, reason, writer)
        VALUES (OLD.id, v_comm, 'sync_blocked',
                mailing_address_json(OLD.mailing_street, OLD.mailing_unit, OLD.mailing_city, OLD.mailing_state, OLD.mailing_zip, OLD.mailing_country, OLD.mailing_address),
                mailing_address_json(CASE WHEN v_struct THEN NEW.mailing_street END, CASE WHEN v_struct THEN NEW.mailing_unit END,
                                     CASE WHEN v_struct THEN NEW.mailing_city END, CASE WHEN v_struct THEN NEW.mailing_state END,
                                     CASE WHEN v_struct THEN NEW.mailing_zip END, CASE WHEN v_struct THEN NEW.mailing_country END,
                                     CASE WHEN v_text THEN NEW.mailing_address END),
                CASE WHEN OLD.mailing_address_source = 'staff'
                     THEN 'An import or sync tried to replace the mailing address an employee entered. The employee''s address was kept.'
                     ELSE 'An import or sync tried to replace the mailing address verified from a source document. The verified address was kept.' END,
                left(coalesce(nullif(current_setting('application_name', true), ''), session_user::text), 200));
        NEW.mailing_street := OLD.mailing_street; NEW.mailing_unit := OLD.mailing_unit; NEW.mailing_city := OLD.mailing_city;
        NEW.mailing_state := OLD.mailing_state; NEW.mailing_zip := OLD.mailing_zip; NEW.mailing_country := OLD.mailing_country;
        NEW.mailing_address := OLD.mailing_address;
        RETURN NEW;
      END IF;
    END IF;
  ELSE
    IF NOT v_staff THEN
      NEW.mailing_address_source := NULL; NEW.mailing_address_updated_at := NULL; NEW.mailing_address_updated_by := NULL;
      NEW.mailing_address_updated_by_persona := NULL;
    END IF;
    v_struct := nullif(btrim(coalesce(NEW.mailing_street, '')), '') IS NOT NULL;
    v_text := NOT v_struct AND NEW.mailing_address IS NOT NULL;
  END IF;

  IF v_staff THEN RETURN NEW; END IF;

  -- Keep the one-line and structured forms in agreement: the last one written wins.
  IF v_struct THEN
    IF nullif(btrim(coalesce(NEW.mailing_street, '')), '') IS NOT NULL THEN
      NEW.mailing_address := mailing_address_compose(NEW.mailing_street, NEW.mailing_unit, NEW.mailing_city, NEW.mailing_state, NEW.mailing_zip, NEW.mailing_country);
    ELSIF NOT v_text THEN
      NEW.mailing_address := NULL;
    END IF;
  ELSIF v_text THEN
    NEW.mailing_street := NULL; NEW.mailing_unit := NULL; NEW.mailing_city := NULL; NEW.mailing_zip := NULL; NEW.mailing_country := NULL;
    IF nullif(btrim(coalesce(NEW.mailing_address, '')), '') IS NOT NULL THEN
      v_parts := ARRAY(SELECT btrim(x) FROM unnest(regexp_split_to_array(btrim(NEW.mailing_address), CASE WHEN position(E'\n' IN NEW.mailing_address) > 0 THEN E'\\s*\\n\\s*' ELSE ',' END)) x WHERE btrim(x) <> '');
      v_n := coalesce(array_length(v_parts, 1), 0);
      v_last := CASE WHEN v_n > 0 THEN v_parts[v_n] END;
      IF v_n >= 3 AND v_last ~* '^[a-z]{2}\s+\d{5}(-\d{4})?$' THEN
        v_m := regexp_match(v_last, '^([A-Za-z]{2})\s+(\d{5}(-\d{4})?)$');
        NEW.mailing_street := array_to_string(v_parts[1:v_n - 2], ', ');
        NEW.mailing_city := v_parts[v_n - 1];
        NEW.mailing_state := upper(v_m[1]); NEW.mailing_zip := v_m[2];
      ELSIF v_n >= 2 AND v_last ~* '^.+\s+[a-z]{2}\s+\d{5}(-\d{4})?$' THEN
        v_m := regexp_match(v_last, '^(.+?)\s+([A-Za-z]{2})\s+(\d{5}(-\d{4})?)$');
        NEW.mailing_street := array_to_string(v_parts[1:v_n - 1], ', ');
        NEW.mailing_city := v_m[1];
        NEW.mailing_state := upper(v_m[2]); NEW.mailing_zip := v_m[3];
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$fn$;

-- 2. mailing history: the AI actor beside the employee ---------------------------
ALTER TABLE contact_mailing_address_changes ADD COLUMN IF NOT EXISTS changed_by_persona     text;
ALTER TABLE contact_mailing_address_changes ADD COLUMN IF NOT EXISTS delegated_authority_id uuid;
ALTER TABLE contact_mailing_address_changes ADD COLUMN IF NOT EXISTS evidence               jsonb;
ALTER TABLE contact_mailing_address_changes ADD COLUMN IF NOT EXISTS idempotency_key        text;
DO $c$ BEGIN
  ALTER TABLE contact_mailing_address_changes DROP CONSTRAINT IF EXISTS contact_mailing_address_changes_kind_check;
  ALTER TABLE contact_mailing_address_changes ADD CONSTRAINT contact_mailing_address_changes_kind_check
    CHECK (kind IN ('staff_change', 'staff_confirmed', 'sync_blocked', 'ai_change', 'ai_confirmed'));
  -- 549's "a staff row names its employee", now: exactly one actor kind per row.
  ALTER TABLE contact_mailing_address_changes DROP CONSTRAINT IF EXISTS contact_mailing_address_changes_check;
  ALTER TABLE contact_mailing_address_changes ADD CONSTRAINT contact_mailing_address_changes_actor_kind CHECK (
    (kind = 'sync_blocked' AND changed_by_persona IS NULL)
    OR (kind IN ('staff_change', 'staff_confirmed') AND changed_by_user_id IS NOT NULL AND changed_by_persona IS NULL)
    OR (kind IN ('ai_change', 'ai_confirmed') AND changed_by_user_id IS NULL AND changed_by_persona IN ('amanda', 'reese', 'claire')
        AND delegated_authority_id IS NOT NULL AND jsonb_typeof(evidence) = 'object' AND idempotency_key IS NOT NULL));
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'contact_mailing_address_changes_authority_fkey') THEN
    ALTER TABLE contact_mailing_address_changes ADD CONSTRAINT contact_mailing_address_changes_authority_fkey
      FOREIGN KEY (delegated_authority_id) REFERENCES delegated_authorities(id) ON DELETE RESTRICT;
  END IF;
END $c$;
CREATE UNIQUE INDEX IF NOT EXISTS uq_contact_mailing_changes_idempotency ON contact_mailing_address_changes (idempotency_key) WHERE idempotency_key IS NOT NULL;
COMMENT ON COLUMN contact_mailing_address_changes.changed_by_persona IS 'AI change (mig 619): the teammate, under delegated_authority_id, with its source evidence. Never set with changed_by_user_id.';

-- 3. shared checks of the AI record path -------------------------------------------
-- The active homeowner_record_update authority of this persona that covers this community. Raises otherwise.
CREATE OR REPLACE FUNCTION homeowner_record_authority(p_authority uuid, p_persona text, p_community uuid)
RETURNS delegated_authorities LANGUAGE plpgsql STABLE SET search_path = public, pg_temp AS $fn$
DECLARE d delegated_authorities%ROWTYPE;
BEGIN
  IF p_persona IS NULL OR p_persona NOT IN ('amanda', 'reese', 'claire') THEN
    RAISE EXCEPTION 'homeowner_record: % is not an AI teammate that maintains homeowner records', coalesce(p_persona, '(none)') USING ERRCODE = '42501';
  END IF;
  SELECT * INTO d FROM delegated_authorities WHERE id = p_authority;
  IF NOT FOUND THEN RAISE EXCEPTION 'homeowner_record: no such delegated authority' USING ERRCODE = '42501'; END IF;
  IF d.revoked_at IS NOT NULL OR d.superseded_at IS NOT NULL THEN RAISE EXCEPTION 'homeowner_record: delegated authority % is no longer active', d.id USING ERRCODE = '42501'; END IF;
  IF d.action_class <> 'homeowner_record_update' OR NOT d.executes THEN RAISE EXCEPTION 'homeowner_record: authority % does not cover homeowner record updates', d.id USING ERRCODE = '42501'; END IF;
  IF d.persona <> p_persona THEN RAISE EXCEPTION 'homeowner_record: authority % belongs to %, not %', d.id, d.persona, p_persona USING ERRCODE = '42501'; END IF;
  IF NOT (d.scope_all_communities OR (p_community IS NOT NULL AND p_community = ANY (d.scope_community_ids))) THEN
    RAISE EXCEPTION 'homeowner_record: this homeowner is outside authority % communities', d.id USING ERRCODE = '42501';
  END IF;
  RETURN d;
END;
$fn$;

-- The source evidence: a basis (10+ characters) and at least one verifiable source.
-- Returns the evidence's date (its stated date, else the email's received time, else the document's filing time).
CREATE OR REPLACE FUNCTION homeowner_record_evidence(p_evidence jsonb)
RETURNS timestamptz LANGUAGE plpgsql STABLE SET search_path = public, pg_temp AS $fn$
DECLARE v_at timestamptz; v_doc uuid; v_msg uuid; v_n int := 0; v_t timestamptz;
BEGIN
  IF p_evidence IS NULL OR jsonb_typeof(p_evidence) <> 'object' THEN RAISE EXCEPTION 'homeowner_record: source evidence is required' USING ERRCODE = '22023'; END IF;
  IF length(btrim(coalesce(p_evidence->>'basis', ''))) < 10 THEN RAISE EXCEPTION 'homeowner_record: the evidence needs its basis (10+ characters)' USING ERRCODE = '22023'; END IF;
  BEGIN
    v_doc := nullif(p_evidence->>'document_id', '')::uuid;
    v_msg := nullif(p_evidence->>'email_message_id', '')::uuid;
    v_at := nullif(p_evidence->>'dated_at', '')::timestamptz;
  EXCEPTION WHEN others THEN RAISE EXCEPTION 'homeowner_record: document_id / email_message_id must be ids and dated_at a timestamp' USING ERRCODE = '22023';
  END;
  IF v_doc IS NOT NULL THEN
    SELECT uploaded_at INTO v_t FROM library_documents WHERE id = v_doc;
    IF NOT FOUND THEN RAISE EXCEPTION 'homeowner_record: source document % is not on file', v_doc USING ERRCODE = '22023'; END IF;
    v_at := coalesce(v_at, v_t); v_n := v_n + 1;
  END IF;
  IF v_msg IS NOT NULL THEN
    SELECT coalesce(received_at, sent_at, created_at) INTO v_t FROM email_messages WHERE id = v_msg;
    IF NOT FOUND THEN RAISE EXCEPTION 'homeowner_record: source email % is not on file', v_msg USING ERRCODE = '22023'; END IF;
    v_at := coalesce(v_at, v_t); v_n := v_n + 1;
  END IF;
  IF length(btrim(coalesce(p_evidence->>'document_path', ''))) > 0 THEN v_n := v_n + 1; END IF;
  IF v_n = 0 THEN RAISE EXCEPTION 'homeowner_record: name the source (a document, an email message or a document path)' USING ERRCODE = '22023'; END IF;
  IF v_at > now() + interval '1 day' THEN RAISE EXCEPTION 'homeowner_record: the source is dated in the future (%)', v_at USING ERRCODE = '22023'; END IF;
  RETURN v_at;
END;
$fn$;

-- Amanda's independent review cleared this change (an open standing_review objective).
CREATE OR REPLACE FUNCTION homeowner_record_review_cleared(p_review jsonb)
RETURNS boolean LANGUAGE sql STABLE SET search_path = public, pg_temp AS $fn$
  SELECT p_review IS NOT NULL AND jsonb_typeof(p_review) = 'object' AND p_review->>'by' = 'ai-team:amanda'
     AND length(btrim(coalesce(p_review->>'note', ''))) >= 20
     AND EXISTS (SELECT 1 FROM objectives o WHERE o.id::text = p_review->>'objective_id' AND o.subject_key LIKE 'standing_review:%' AND o.status IN ('open', 'waiting_human'))
$fn$;

CREATE OR REPLACE FUNCTION homeowner_record_contact_community(p_contact uuid)
RETURNS uuid LANGUAGE sql STABLE SET search_path = public, pg_temp AS $fn$
  SELECT p.community_id FROM property_ownerships o JOIN properties p ON p.id = o.property_id
   WHERE o.contact_id = p_contact AND o.end_date IS NULL ORDER BY o.is_primary DESC NULLS LAST, o.start_date NULLS LAST, o.id LIMIT 1
$fn$;

-- 4. the AI mailing-address path --------------------------------------------------
CREATE OR REPLACE FUNCTION set_contact_mailing_address_ai(
  p_contact_id UUID, p_street TEXT, p_unit TEXT, p_city TEXT, p_state TEXT, p_zip TEXT, p_country TEXT,
  p_reason TEXT, p_persona TEXT, p_authority UUID, p_evidence JSONB, p_idempotency_key TEXT,
  p_review JSONB DEFAULT NULL, p_route TEXT DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql SET search_path = public, pg_temp AS $fn$
DECLARE
  v_auth     delegated_authorities%ROWTYPE;
  v_name     TEXT;
  v_c        contacts%ROWTYPE;
  v_street   TEXT := nullif(regexp_replace(btrim(coalesce(p_street, '')), '\s+', ' ', 'g'), '');
  v_unit     TEXT := nullif(regexp_replace(btrim(coalesce(p_unit, '')), '\s+', ' ', 'g'), '');
  v_city     TEXT := nullif(regexp_replace(btrim(coalesce(p_city, '')), '\s+', ' ', 'g'), '');
  v_state    TEXT := nullif(btrim(coalesce(p_state, '')), '');
  v_zip      TEXT := nullif(btrim(coalesce(p_zip, '')), '');
  v_country  TEXT := upper(nullif(btrim(coalesce(p_country, '')), ''));
  v_reason   TEXT := nullif(btrim(coalesce(p_reason, '')), '');
  v_key      TEXT := nullif(btrim(coalesce(p_idempotency_key, '')), '');
  v_route    TEXT := left(coalesce(p_route, 'rpc set_contact_mailing_address_ai'), 300);
  v_ev_at    TIMESTAMPTZ;
  v_text     TEXT;
  v_prev     JSONB;
  v_new      JSONB;
  v_kind     TEXT;
  v_change   UUID;
  v_comm     UUID;
  v_flagged  INT := 0;
  v_hold     UUID;
  v_hold_reason TEXT;
  v_dup      contact_mailing_address_changes%ROWTYPE;
  r          RECORD;
BEGIN
  IF v_key IS NULL OR length(v_key) < 8 OR length(v_key) > 200 THEN RAISE EXCEPTION 'mailing_address: an idempotency key (8 to 200 characters) is required' USING ERRCODE = '22023'; END IF;
  -- A retry of the same work returns the first result and writes nothing.
  SELECT * INTO v_dup FROM contact_mailing_address_changes WHERE idempotency_key = v_key;
  IF FOUND THEN
    RETURN jsonb_build_object('status', 'duplicate', 'contact_id', v_dup.contact_id, 'change_id', v_dup.id, 'address', v_dup.new_address);
  END IF;
  IF v_reason IS NULL THEN RAISE EXCEPTION 'mailing_address: a reason is required' USING ERRCODE = '22023'; END IF;

  SELECT * INTO v_c FROM contacts WHERE id = p_contact_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'mailing_address: homeowner not found' USING ERRCODE = 'P0002'; END IF;
  v_comm := homeowner_record_contact_community(v_c.id);
  SELECT * INTO v_auth FROM homeowner_record_authority(p_authority, p_persona, v_comm);
  v_name := left(initcap(p_persona) || ' (AI teammate) under standing authority ' || v_auth.id::text, 200);
  v_ev_at := homeowner_record_evidence(p_evidence);

  IF v_country IS NULL OR v_country IN ('USA', 'UNITED STATES', 'UNITED STATES OF AMERICA', 'U.S.', 'U.S.A.') THEN v_country := 'US'; END IF;
  IF v_street IS NULL OR v_city IS NULL THEN RAISE EXCEPTION 'mailing_address: street and city are required' USING ERRCODE = '22023'; END IF;
  IF concat(p_street, p_unit, p_city, p_state, p_zip, p_country) ~ '[\r\n\t]' THEN
    RAISE EXCEPTION 'mailing_address: an address field cannot contain line breaks' USING ERRCODE = '22023';
  END IF;
  IF length(v_street) > 200 OR length(coalesce(v_unit, '')) > 60 OR length(v_city) > 100 OR length(coalesce(v_state, '')) > 60
     OR length(coalesce(v_zip, '')) > 20 OR length(v_country) > 60 THEN
    RAISE EXCEPTION 'mailing_address: a field is too long' USING ERRCODE = '22023';
  END IF;
  IF v_country = 'US' THEN
    v_state := upper(v_state);
    IF v_state IS NULL OR v_state !~ '^[A-Z]{2}$' THEN RAISE EXCEPTION 'mailing_address: state must be the 2-letter code' USING ERRCODE = '22023'; END IF;
    IF v_zip IS NULL OR v_zip !~ '^\d{5}(-\d{4})?$' THEN RAISE EXCEPTION 'mailing_address: ZIP must be 5 digits (or ZIP+4)' USING ERRCODE = '22023'; END IF;
  END IF;

  v_text := mailing_address_compose(v_street, v_unit, v_city, v_state, v_zip, v_country);
  v_prev := mailing_address_json(v_c.mailing_street, v_c.mailing_unit, v_c.mailing_city, v_c.mailing_state, v_c.mailing_zip, v_c.mailing_country, v_c.mailing_address);
  v_new  := mailing_address_json(v_street, v_unit, v_city, v_state, v_zip, v_country, v_text);

  IF (v_c.mailing_street, v_c.mailing_unit, v_c.mailing_city, v_c.mailing_state, v_c.mailing_zip, coalesce(v_c.mailing_country, 'US'), v_c.mailing_address)
     IS NOT DISTINCT FROM (v_street, v_unit, v_city, v_state, v_zip, v_country, v_text) THEN
    IF v_c.mailing_address_source IN ('staff', 'ai_verified_document') THEN
      RETURN jsonb_build_object('status', 'unchanged', 'contact_id', v_c.id, 'address', v_new);
    END IF;
    v_kind := 'ai_confirmed';
  ELSE
    v_kind := 'ai_change';
    -- The staff-entered rule: an employee's address is replaced only after Amanda's review AND with newer evidence.
    IF v_c.mailing_address_source = 'staff' AND NOT (homeowner_record_review_cleared(p_review) AND v_ev_at IS NOT NULL AND v_ev_at > v_c.mailing_address_updated_at) THEN
      INSERT INTO audit_events (community_id, actor_persona, actor_name, delegated_authority_id, entity_type, entity_id, action, field, previous_value, new_value, reason, route, record_ownership, evidence, idempotency_key)
      VALUES (v_comm, p_persona, v_name, v_auth.id, 'contact', v_c.id::text, 'mailing_address.ai_review_required', 'mailing_address', v_prev, v_new,
              'Not applied: the current address was entered by an employee; ' || v_reason, v_route, 'association_record', p_evidence, v_key || ':review')
      ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;
      RETURN jsonb_build_object('status', 'review_required', 'reason', 'staff_entered', 'contact_id', v_c.id, 'previous', v_prev, 'address', v_new,
        'staff_entered_at', v_c.mailing_address_updated_at, 'evidence_at', v_ev_at,
        'detail', CASE WHEN homeowner_record_review_cleared(p_review) THEN 'the evidence is not newer than the employee''s entry' ELSE 'an employee entered the current address; it changes only after an independent review' END);
    END IF;
  END IF;

  PERFORM set_config('trusted.mailing_address_writer', 'ai', true);
  UPDATE contacts SET mailing_street = v_street, mailing_unit = v_unit, mailing_city = v_city, mailing_state = v_state,
         mailing_zip = v_zip, mailing_country = v_country, mailing_address = v_text,
         mailing_address_source = 'ai_verified_document', mailing_address_updated_at = now(), mailing_address_updated_by = NULL,
         mailing_address_updated_by_persona = p_persona
   WHERE id = v_c.id;
  PERFORM set_config('trusted.mailing_address_writer', '', true);

  INSERT INTO contact_mailing_address_changes (contact_id, community_id, kind, previous_address, new_address, reason, changed_by_user_id, changed_by_name, writer,
                                               changed_by_persona, delegated_authority_id, evidence, idempotency_key)
  VALUES (v_c.id, v_comm, v_kind, v_prev, v_new, v_reason, NULL, v_name, left(v_route, 200), p_persona, v_auth.id, p_evidence, v_key)
  RETURNING id INTO v_change;

  IF v_kind = 'ai_change' THEN
    v_hold_reason := format('Mailing address changed on %s by %s after this letter was generated. Verify the envelope goes to the current mailing address before mailing.',
                            to_char(now() AT TIME ZONE 'America/Chicago', 'MM/DD/YYYY'), v_name);
    FOR r IN
      SELECT i.id, i.community_id, i.property_id,
             CASE WHEN i.printed_at IS NOT NULL THEN 'printed_not_mailed' ELSE coalesce(i.status, 'draft') END AS state
        FROM interactions i
       WHERE (i.contact_id = v_c.id OR i.property_id IN (SELECT property_id FROM v_current_property_owners WHERE owner_contact_id = v_c.id))
         AND i.property_id IS NOT NULL AND i.community_id IS NOT NULL
         AND i.delivery_method IS NOT NULL AND i.delivery_method NOT IN ('email', 'sms', 'portal')
         AND i.mailed_at IS NULL
         AND coalesce(i.status, 'draft') NOT IN ('sent', 'rejected', 'failed', 'cancelled', 'error', 'superseded', 'voided')
         AND (i.printed_at IS NOT NULL OR coalesce(i.status, 'draft') IN ('draft', 'approved', 'pending_review'))
         AND NOT EXISTS (SELECT 1 FROM letter_mailing_evidence e WHERE e.interaction_id = i.id AND e.outcome = 'mailed')
         AND NOT EXISTS (SELECT 1 FROM mailing_address_letter_reviews x WHERE x.interaction_id = i.id AND x.resolved_at IS NULL)
       ORDER BY i.created_at, i.id
    LOOP
      v_hold := NULL;
      IF NOT EXISTS (SELECT 1 FROM letter_mail_holds h WHERE h.interaction_id = r.id AND h.released_at IS NULL) THEN
        INSERT INTO letter_mail_holds (interaction_id, community_id, reason, directed_by)
        VALUES (r.id, r.community_id, v_hold_reason, v_name) RETURNING id INTO v_hold;
      END IF;
      INSERT INTO mailing_address_letter_reviews (change_id, contact_id, community_id, property_id, letter_kind, interaction_id, letter_state, mail_hold_id, previous_address, new_address)
      VALUES (v_change, v_c.id, r.community_id, r.property_id, 'violation_letter', r.id, r.state, v_hold, v_prev, v_new);
      v_flagged := v_flagged + 1;
    END LOOP;
    FOR r IN
      SELECT n.id, n.community_id, n.property_id, n.status
        FROM collection_notices n
       WHERE n.property_id IN (SELECT property_id FROM v_current_property_owners WHERE owner_contact_id = v_c.id)
         AND n.status IN ('draft', 'approved', 'printed')
         AND NOT EXISTS (SELECT 1 FROM mailing_address_letter_reviews x WHERE x.collection_notice_id = n.id AND x.resolved_at IS NULL)
       ORDER BY n.created_at, n.id
    LOOP
      INSERT INTO mailing_address_letter_reviews (change_id, contact_id, community_id, property_id, letter_kind, collection_notice_id, letter_state, previous_address, new_address)
      VALUES (v_change, v_c.id, r.community_id, r.property_id, 'collection_notice', r.id, r.status, v_prev, v_new);
      v_flagged := v_flagged + 1;
    END LOOP;
  END IF;

  INSERT INTO audit_events (community_id, actor_persona, actor_name, delegated_authority_id, entity_type, entity_id, action, field, previous_value, new_value, reason, route, record_ownership, evidence, idempotency_key)
  VALUES (v_comm, p_persona, v_name, v_auth.id, 'contact', v_c.id::text,
          CASE WHEN v_kind = 'ai_change' THEN 'mailing_address.changed' ELSE 'mailing_address.confirmed' END,
          'mailing_address', v_prev, v_new || jsonb_build_object('letters_flagged', v_flagged, 'change_id', v_change, 'reviewed', homeowner_record_review_cleared(p_review)),
          v_reason, v_route, 'association_record', p_evidence || CASE WHEN p_review IS NOT NULL THEN jsonb_build_object('review', p_review) ELSE '{}'::jsonb END, v_key);

  RETURN jsonb_build_object('status', CASE WHEN v_kind = 'ai_change' THEN 'changed' ELSE 'confirmed' END,
                            'contact_id', v_c.id, 'change_id', v_change, 'previous', v_prev, 'address', v_new,
                            'letters_flagged', v_flagged, 'authority_id', v_auth.id);
END;
$fn$;

-- 5. contact methods: history + the AI path ------------------------------------------
CREATE TABLE IF NOT EXISTS contact_info_ai_changes (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  contact_id             uuid NOT NULL REFERENCES contacts(id) ON DELETE RESTRICT,
  community_id           uuid NULL REFERENCES communities(id) ON DELETE RESTRICT,
  kind                   text NOT NULL CHECK (kind IN ('email_added', 'phone_added', 'primary_email_set', 'primary_phone_set', 'sms_opt_out', 'email_opt_out', 'sms_opt_in')),
  method_id              uuid NULL REFERENCES contact_methods(id) ON DELETE RESTRICT,
  previous_value         jsonb NOT NULL,
  new_value              jsonb NOT NULL,
  reason                 text NOT NULL CHECK (length(btrim(reason)) > 0),
  changed_by_persona     text NOT NULL CHECK (changed_by_persona IN ('amanda', 'reese', 'claire')),
  delegated_authority_id uuid NOT NULL REFERENCES delegated_authorities(id) ON DELETE RESTRICT,
  evidence               jsonb NOT NULL CHECK (jsonb_typeof(evidence) = 'object'),
  idempotency_key        text NOT NULL UNIQUE CHECK (length(btrim(idempotency_key)) BETWEEN 8 AND 200),
  created_at             timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE contact_info_ai_changes IS 'association_record: every contact-method change an AI teammate made under standing authority (who, which authority, the source evidence, previous and new value). Append-only (mig 619).';
CREATE INDEX IF NOT EXISTS idx_contact_info_ai_changes_contact ON contact_info_ai_changes (contact_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_contact_info_ai_changes_community ON contact_info_ai_changes (community_id, created_at DESC) WHERE community_id IS NOT NULL;
CREATE OR REPLACE FUNCTION contact_info_ai_changes_append_only() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  RAISE EXCEPTION 'contact information history is permanent (%); record a new change instead', OLD.id;
END;
$fn$;
DROP TRIGGER IF EXISTS trg_contact_info_ai_changes_append_only ON contact_info_ai_changes;
CREATE TRIGGER trg_contact_info_ai_changes_append_only BEFORE UPDATE OR DELETE ON contact_info_ai_changes
  FOR EACH ROW EXECUTE FUNCTION contact_info_ai_changes_append_only();

-- The homeowner's own message: an inbound email from an address on file for this contact
-- (or from p_also, the address being added, when triage resolved the message to this contact).
CREATE OR REPLACE FUNCTION homeowner_record_own_message(p_contact uuid, p_evidence jsonb, p_also text DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql STABLE SET search_path = public, pg_temp AS $fn$
DECLARE m email_messages%ROWTYPE; v_from text;
BEGIN
  IF p_evidence IS NULL OR coalesce(p_evidence->>'email_message_id', '') !~ '^[0-9a-fA-F-]{36}$' THEN RETURN false; END IF;
  SELECT * INTO m FROM email_messages WHERE id = (p_evidence->>'email_message_id')::uuid;
  IF NOT FOUND OR m.direction <> 'inbound' THEN RETURN false; END IF;
  v_from := lower(btrim(coalesce(m.sender_email, '')));
  IF v_from = '' THEN RETURN false; END IF;
  IF EXISTS (SELECT 1 FROM contacts c WHERE c.id = p_contact AND v_from IN (lower(btrim(coalesce(c.primary_email, ''))), lower(btrim(coalesce(c.secondary_email, ''))))) THEN RETURN true; END IF;
  IF EXISTS (SELECT 1 FROM contact_methods x WHERE x.contact_id = p_contact AND x.method_type = 'email' AND lower(btrim(x.value)) = v_from) THEN RETURN true; END IF;
  RETURN p_also IS NOT NULL AND lower(btrim(p_also)) = v_from AND m.resolved_contact_id = p_contact;
END;
$fn$;

CREATE OR REPLACE FUNCTION contact_info_ai_update(
  p_contact_id UUID, p_change JSONB, p_reason TEXT, p_persona TEXT, p_authority UUID, p_evidence JSONB, p_idempotency_key TEXT,
  p_review JSONB DEFAULT NULL, p_route TEXT DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql SET search_path = public, pg_temp AS $fn$
DECLARE
  v_auth    delegated_authorities%ROWTYPE;
  v_c       contacts%ROWTYPE;
  v_name    TEXT;
  v_comm    UUID;
  v_op      TEXT := coalesce(p_change->>'op', '');
  v_channel TEXT := lower(coalesce(p_change->>'channel', ''));
  v_raw     TEXT := btrim(coalesce(p_change->>'value', ''));
  v_primary BOOLEAN := coalesce((p_change->>'make_primary')::boolean, false);
  v_type    TEXT;
  v_value   TEXT;
  v_digits  TEXT;
  v_key     TEXT := nullif(btrim(coalesce(p_idempotency_key, '')), '');
  v_reason  TEXT := nullif(btrim(coalesce(p_reason, '')), '');
  v_route   TEXT := left(coalesce(p_route, 'rpc contact_info_ai_update'), 300);
  v_own     BOOLEAN;
  v_cleared BOOLEAN := homeowner_record_review_cleared(p_review);
  v_method  UUID;
  v_cur     TEXT;
  v_kind    TEXT;
  v_prev    JSONB;
  v_new     JSONB;
  v_change  UUID;
  v_dup     contact_info_ai_changes%ROWTYPE;
BEGIN
  IF v_key IS NULL OR length(v_key) < 8 OR length(v_key) > 200 THEN RAISE EXCEPTION 'contact_info: an idempotency key (8 to 200 characters) is required' USING ERRCODE = '22023'; END IF;
  SELECT * INTO v_dup FROM contact_info_ai_changes WHERE idempotency_key = v_key;
  IF FOUND THEN RETURN jsonb_build_object('status', 'duplicate', 'contact_id', v_dup.contact_id, 'change_id', v_dup.id, 'kind', v_dup.kind); END IF;
  IF v_reason IS NULL THEN RAISE EXCEPTION 'contact_info: a reason is required' USING ERRCODE = '22023'; END IF;
  IF v_op NOT IN ('add_email', 'add_phone', 'opt_out', 'opt_in') THEN RAISE EXCEPTION 'contact_info: op is add_email, add_phone, opt_out or opt_in' USING ERRCODE = '22023'; END IF;

  SELECT * INTO v_c FROM contacts WHERE id = p_contact_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'contact_info: homeowner not found' USING ERRCODE = 'P0002'; END IF;
  v_comm := homeowner_record_contact_community(v_c.id);
  SELECT * INTO v_auth FROM homeowner_record_authority(p_authority, p_persona, v_comm);
  v_name := left(initcap(p_persona) || ' (AI teammate) under standing authority ' || v_auth.id::text, 200);
  PERFORM homeowner_record_evidence(p_evidence);

  IF v_op = 'opt_out' THEN
    -- Always honoured: no review, no conflict rule.
    IF v_channel NOT IN ('sms', 'email') THEN RAISE EXCEPTION 'contact_info: opt_out channel is sms or email' USING ERRCODE = '22023'; END IF;
    IF (v_channel = 'sms' AND v_c.sms_opt_out) OR (v_channel = 'email' AND v_c.email_opt_out) THEN
      RETURN jsonb_build_object('status', 'unchanged', 'contact_id', v_c.id, 'detail', 'already opted out');
    END IF;
    v_kind := v_channel || '_opt_out';
    v_prev := jsonb_build_object('sms_opt_in', v_c.sms_opt_in, 'sms_opt_out', v_c.sms_opt_out, 'email_opt_out', v_c.email_opt_out);
    IF v_channel = 'sms' THEN
      UPDATE contacts SET sms_opt_out = true, sms_opt_out_at = now(), sms_opt_in = false, updated_at = now() WHERE id = v_c.id;
      v_new := jsonb_build_object('sms_opt_in', false, 'sms_opt_out', true);
    ELSE
      UPDATE contacts SET email_opt_out = true, email_opt_out_at = now(), updated_at = now() WHERE id = v_c.id;
      v_new := jsonb_build_object('email_opt_out', true);
    END IF;
  ELSIF v_op = 'opt_in' THEN
    IF v_channel <> 'sms' THEN RAISE EXCEPTION 'contact_info: only an SMS opt-in is recorded here' USING ERRCODE = '22023'; END IF;
    -- Never without the homeowner's own message.
    IF NOT homeowner_record_own_message(v_c.id, p_evidence) THEN
      RAISE EXCEPTION 'contact_info: an opt-in needs the homeowner''s own message (an inbound email from an address on file)' USING ERRCODE = '42501';
    END IF;
    IF v_c.sms_opt_in AND NOT v_c.sms_opt_out THEN RETURN jsonb_build_object('status', 'unchanged', 'contact_id', v_c.id, 'detail', 'already opted in'); END IF;
    IF v_c.sms_opt_out AND NOT v_cleared THEN
      RETURN jsonb_build_object('status', 'review_required', 'reason', 'opt_out_on_file', 'contact_id', v_c.id, 'detail', 'an opt-out is on file; reversing it needs an independent review');
    END IF;
    v_kind := 'sms_opt_in';
    v_prev := jsonb_build_object('sms_opt_in', v_c.sms_opt_in, 'sms_opt_out', v_c.sms_opt_out);
    UPDATE contacts SET sms_opt_in = true, sms_opt_in_at = now(), sms_opt_in_source = 'homeowner_message', sms_opt_out = false, updated_at = now() WHERE id = v_c.id;
    v_new := jsonb_build_object('sms_opt_in', true, 'sms_opt_out', false, 'sms_opt_in_source', 'homeowner_message');
  ELSE
    v_type := CASE v_op WHEN 'add_email' THEN 'email' ELSE 'phone' END;
    IF v_raw = '' OR v_raw ~ '[\r\n\t]' OR length(v_raw) > 254 THEN RAISE EXCEPTION 'contact_info: a value is required' USING ERRCODE = '22023'; END IF;
    IF v_type = 'email' THEN
      v_value := lower(v_raw);
      IF v_value !~ '^[^\s@;,]+@[^\s@;,]+\.[a-z]{2,}$' THEN RAISE EXCEPTION 'contact_info: % is not one email address', v_raw USING ERRCODE = '22023'; END IF;
    ELSE
      v_digits := regexp_replace(v_raw, '\D', '', 'g');
      IF length(v_digits) = 11 AND left(v_digits, 1) = '1' THEN v_digits := substr(v_digits, 2); END IF;
      IF length(v_digits) <> 10 THEN RAISE EXCEPTION 'contact_info: % is not a 10-digit phone number', v_raw USING ERRCODE = '22023'; END IF;
      v_value := format('(%s) %s-%s', substr(v_digits, 1, 3), substr(v_digits, 4, 3), substr(v_digits, 7, 4));
    END IF;
    v_cur := CASE v_type WHEN 'email' THEN v_c.primary_email ELSE v_c.primary_phone END;
    SELECT id INTO v_method FROM contact_methods
     WHERE contact_id = v_c.id AND method_type = v_type
       AND (CASE WHEN v_type = 'email' THEN lower(btrim(value)) = v_value ELSE regexp_replace(value, '\D', '', 'g') IN (v_digits, '1' || v_digits) END)
     ORDER BY is_primary DESC, created_at LIMIT 1;
    IF v_primary AND coalesce(btrim(v_cur), '') <> ''
       AND (CASE WHEN v_type = 'email' THEN lower(btrim(v_cur)) <> v_value ELSE regexp_replace(v_cur, '\D', '', 'g') NOT IN (v_digits, '1' || v_digits) END) THEN
      -- Replacing a different primary value on file needs the homeowner's own message (or an independent review).
      v_own := homeowner_record_own_message(v_c.id, p_evidence, CASE WHEN v_type = 'email' THEN v_value END);
      IF NOT v_own AND NOT v_cleared THEN
        RETURN jsonb_build_object('status', 'review_required', 'reason', 'conflicts_with_value_on_file', 'contact_id', v_c.id, 'current', v_cur, 'proposed', v_value,
          'detail', 'a different primary value is on file; changing it needs the homeowner''s own message or an independent review');
      END IF;
    END IF;
    IF v_method IS NOT NULL AND (NOT v_primary OR EXISTS (SELECT 1 FROM contact_methods WHERE id = v_method AND is_primary)) THEN
      RETURN jsonb_build_object('status', 'unchanged', 'contact_id', v_c.id, 'method_id', v_method, 'detail', 'already on file');
    END IF;
    v_prev := jsonb_build_object('primary', v_cur, 'method_id', v_method);
    IF v_primary THEN
      UPDATE contact_methods SET is_primary = false, updated_at = now() WHERE contact_id = v_c.id AND method_type = v_type AND is_primary AND id IS DISTINCT FROM v_method;
    END IF;
    IF v_method IS NULL THEN
      INSERT INTO contact_methods (contact_id, method_type, value, label, is_primary, notes)
      VALUES (v_c.id, v_type, v_value, nullif(left(btrim(coalesce(p_change->>'label', '')), 80), ''), v_primary,
              left('Added by ' || v_name || ': ' || coalesce(p_evidence->>'basis', ''), 500))
      RETURNING id INTO v_method;
    ELSE
      UPDATE contact_methods SET is_primary = true, updated_at = now() WHERE id = v_method;
    END IF;
    IF v_primary THEN
      IF v_type = 'email' THEN UPDATE contacts SET primary_email = v_value, updated_at = now() WHERE id = v_c.id;
      ELSE UPDATE contacts SET primary_phone = v_value, updated_at = now() WHERE id = v_c.id; END IF;
      v_kind := 'primary_' || v_type || '_set';
    ELSE
      v_kind := v_type || '_added';
    END IF;
    v_new := jsonb_build_object('value', v_value, 'primary', v_primary, 'method_id', v_method);
  END IF;

  INSERT INTO contact_info_ai_changes (contact_id, community_id, kind, method_id, previous_value, new_value, reason, changed_by_persona, delegated_authority_id, evidence, idempotency_key)
  VALUES (v_c.id, v_comm, v_kind, v_method, v_prev, v_new, v_reason, p_persona, v_auth.id, p_evidence, v_key)
  RETURNING id INTO v_change;
  INSERT INTO audit_events (community_id, actor_persona, actor_name, delegated_authority_id, entity_type, entity_id, action, field, previous_value, new_value, reason, route, record_ownership, evidence, idempotency_key)
  VALUES (v_comm, p_persona, v_name, v_auth.id, 'contact', v_c.id::text, 'contact_info.' || v_kind, CASE WHEN v_op IN ('opt_out', 'opt_in') THEN v_channel || '_consent' ELSE v_type END,
          v_prev, v_new || jsonb_build_object('change_id', v_change), v_reason, v_route, 'association_record',
          p_evidence || CASE WHEN p_review IS NOT NULL THEN jsonb_build_object('review', p_review) ELSE '{}'::jsonb END, v_key);
  RETURN jsonb_build_object('status', 'changed', 'kind', v_kind, 'contact_id', v_c.id, 'change_id', v_change, 'method_id', v_method, 'previous', v_prev, 'new', v_new, 'authority_id', v_auth.id);
END;
$fn$;

-- 6. grants: the server only ------------------------------------------------------
ALTER TABLE contact_info_ai_changes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON contact_info_ai_changes FROM PUBLIC, anon, authenticated;
REVOKE ALL ON contact_info_ai_changes FROM service_role;
GRANT SELECT, INSERT ON contact_info_ai_changes TO service_role;
REVOKE ALL ON FUNCTION homeowner_record_authority(uuid, text, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION homeowner_record_evidence(jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION homeowner_record_review_cleared(jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION homeowner_record_contact_community(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION homeowner_record_own_message(uuid, jsonb, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION set_contact_mailing_address_ai(uuid, text, text, text, text, text, text, text, text, uuid, jsonb, text, jsonb, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION contact_info_ai_update(uuid, jsonb, text, text, uuid, jsonb, text, jsonb, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION homeowner_record_authority(uuid, text, uuid), homeowner_record_evidence(jsonb), homeowner_record_review_cleared(jsonb),
  homeowner_record_contact_community(uuid), homeowner_record_own_message(uuid, jsonb, text),
  set_contact_mailing_address_ai(uuid, text, text, text, text, text, text, text, text, uuid, jsonb, text, jsonb, text),
  contact_info_ai_update(uuid, jsonb, text, text, uuid, jsonb, text, jsonb, text) TO service_role;

COMMIT;
