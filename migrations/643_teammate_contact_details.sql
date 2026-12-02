-- 643_teammate_contact_details.sql  (Ed Gojara 2026-12-02)
-- ----------------------------------------------------------------------------
-- Ed (12/2, historical conversion correction): "Update the homeowner's contact information and communication
-- preferences as previously provided." Approved gap: Reese updates the contact email and phone, the general and
-- billing communication preferences and the mailing address of the owner of record named by an APPROVED ownership
-- transfer or an APPLIED owner-of-record correction. Mailing changes today require an employee
-- (set_contact_mailing_address, migration 549); this adds the teammate path with the same controls.
--
-- WHAT
--   1. contacts: general_delivery_preference and billing_delivery_preference ('paper' | 'email' | 'both'), the
--      canonical place for the owner's communication preferences (no reader changes; NULL = not stated).
--      mailing_address_source may also be 'teammate' (an AI teammate entered it under an approved basis); the
--      contacts guard protects a teammate-entered address from imports and syncs exactly as a staff-entered one.
--   2. contact_mailing_address_changes: kinds 'teammate_change' and 'teammate_confirmed', and changed_by_persona.
--      A teammate row names its persona (never a user id); a staff row still needs its employee.
--   3. set_contact_details_teammate(): the ONE teammate write path. Refused unless
--        * the persona is 'reese' (the closing and transfer specialist),
--        * the basis is an approved ownership_change_proposals row or an applied owner_of_record_corrections row,
--        * the contact holds an OPEN ownership row on that basis's lot on its CURRENT owner period (the owner of
--          record after the approval),
--        * the provenance is stated.
--      It writes the contact (email, phone, preferences, mailing address), the mailing history row, the same letter
--      flags and mail holds set_contact_mailing_address() places (unmailed violation letters and open collection
--      notices for that person), and one audit_events row naming the teammate, its authority class and the
--      provenance. No ownership, tenure, property, ledger or letter content changes.
--
-- Record ownership: association_record (the HOA's member roster and notice history), as migration 549.
-- ----------------------------------------------------------------------------
BEGIN;

-- 1. contacts -------------------------------------------------------------------------------
ALTER TABLE contacts
  ADD COLUMN IF NOT EXISTS general_delivery_preference TEXT,
  ADD COLUMN IF NOT EXISTS billing_delivery_preference TEXT;
DO $c$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'contacts_general_delivery_preference_check') THEN
    ALTER TABLE contacts ADD CONSTRAINT contacts_general_delivery_preference_check CHECK (general_delivery_preference IS NULL OR general_delivery_preference IN ('paper', 'email', 'both'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'contacts_billing_delivery_preference_check') THEN
    ALTER TABLE contacts ADD CONSTRAINT contacts_billing_delivery_preference_check CHECK (billing_delivery_preference IS NULL OR billing_delivery_preference IN ('paper', 'email', 'both'));
  END IF;
  ALTER TABLE contacts DROP CONSTRAINT IF EXISTS contacts_mailing_address_source_check;
  ALTER TABLE contacts ADD CONSTRAINT contacts_mailing_address_source_check CHECK (mailing_address_source IS NULL OR mailing_address_source IN ('staff', 'teammate'));
END $c$;
COMMENT ON COLUMN contacts.general_delivery_preference IS 'How the owner wants general correspondence: paper, email or both (mig 643). NULL = not stated.';
COMMENT ON COLUMN contacts.billing_delivery_preference IS 'How the owner wants billing (statements, invoices): paper, email or both (mig 643). NULL = not stated.';
COMMENT ON COLUMN contacts.mailing_address_source IS 'staff = an employee entered this mailing address (set_contact_mailing_address); teammate = an AI teammate entered it under an approved transfer or correction (set_contact_details_teammate, mig 643). Imports and syncs cannot replace either. NULL = imported or legacy.';

-- 2. history ----------------------------------------------------------------------------------
ALTER TABLE contact_mailing_address_changes ADD COLUMN IF NOT EXISTS changed_by_persona TEXT;
DO $c$ DECLARE r RECORD; BEGIN
  -- The 549 inline checks (kind list; who changed it) are replaced by named ones that also accept the teammate kinds.
  FOR r IN SELECT conname FROM pg_constraint WHERE conrelid = 'contact_mailing_address_changes'::regclass AND contype = 'c'
             AND (pg_get_constraintdef(oid) LIKE '%staff_change%' OR pg_get_constraintdef(oid) LIKE '%changed_by_user_id IS NOT NULL%') LOOP
    EXECUTE format('ALTER TABLE contact_mailing_address_changes DROP CONSTRAINT %I', r.conname);
  END LOOP;
  ALTER TABLE contact_mailing_address_changes ADD CONSTRAINT contact_mailing_address_changes_kind_check
    CHECK (kind IN ('staff_change', 'staff_confirmed', 'sync_blocked', 'teammate_change', 'teammate_confirmed'));
  ALTER TABLE contact_mailing_address_changes ADD CONSTRAINT contact_mailing_address_changes_actor_check
    CHECK (kind = 'sync_blocked'
        OR (kind IN ('staff_change', 'staff_confirmed') AND changed_by_user_id IS NOT NULL)
        OR (kind IN ('teammate_change', 'teammate_confirmed') AND changed_by_user_id IS NULL AND length(btrim(coalesce(changed_by_persona, ''))) > 0));
END $c$;
COMMENT ON COLUMN contact_mailing_address_changes.changed_by_persona IS 'The AI teammate that made a teammate_change / teammate_confirmed (mig 643). Never set with a user id.';

-- 3. the contacts guard: a teammate-entered address is protected like a staff-entered one -------------
CREATE OR REPLACE FUNCTION contacts_mailing_address_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $fn$
DECLARE
  v_staff   BOOLEAN := coalesce(current_setting('trusted.mailing_address_writer', true), '') = 'staff';
  v_struct  BOOLEAN;
  v_text    BOOLEAN;
  v_parts   TEXT[];
  v_n       INT;
  v_last    TEXT;
  v_m       TEXT[];
  v_comm    UUID;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    v_struct := (NEW.mailing_street, NEW.mailing_unit, NEW.mailing_city, NEW.mailing_state, NEW.mailing_zip, NEW.mailing_country)
                IS DISTINCT FROM (OLD.mailing_street, OLD.mailing_unit, OLD.mailing_city, OLD.mailing_state, OLD.mailing_zip, OLD.mailing_country);
    v_text := NEW.mailing_address IS DISTINCT FROM OLD.mailing_address;
    IF NOT v_staff THEN
      -- Only the two write functions stamp who entered an address.
      NEW.mailing_address_source := OLD.mailing_address_source;
      NEW.mailing_address_updated_at := OLD.mailing_address_updated_at;
      NEW.mailing_address_updated_by := OLD.mailing_address_updated_by;
      IF OLD.mailing_address_source IN ('staff', 'teammate') AND (v_struct OR v_text) THEN
        -- An import or sync may not replace what an employee or a teammate entered: keep it, and record the attempt.
        SELECT p.community_id INTO v_comm FROM property_ownerships o JOIN properties p ON p.id = o.property_id
         WHERE o.contact_id = OLD.id AND o.end_date IS NULL ORDER BY o.is_primary DESC NULLS LAST, o.start_date NULLS LAST, o.id LIMIT 1;
        INSERT INTO contact_mailing_address_changes (contact_id, community_id, kind, previous_address, new_address, reason, writer)
        VALUES (OLD.id, v_comm, 'sync_blocked',
                mailing_address_json(OLD.mailing_street, OLD.mailing_unit, OLD.mailing_city, OLD.mailing_state, OLD.mailing_zip, OLD.mailing_country, OLD.mailing_address),
                mailing_address_json(CASE WHEN v_struct THEN NEW.mailing_street END, CASE WHEN v_struct THEN NEW.mailing_unit END,
                                     CASE WHEN v_struct THEN NEW.mailing_city END, CASE WHEN v_struct THEN NEW.mailing_state END,
                                     CASE WHEN v_struct THEN NEW.mailing_zip END, CASE WHEN v_struct THEN NEW.mailing_country END,
                                     CASE WHEN v_text THEN NEW.mailing_address END),
                'An import or sync tried to replace the mailing address an employee or teammate entered. That address was kept.',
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
    END IF;
    v_struct := nullif(btrim(coalesce(NEW.mailing_street, '')), '') IS NOT NULL;
    v_text := NOT v_struct AND NEW.mailing_address IS NOT NULL;
  END IF;

  IF v_staff THEN RETURN NEW; END IF; -- the write functions write both forms themselves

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

-- 4. the teammate write path ---------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION set_contact_details_teammate(
  p_contact_id UUID, p_basis_kind TEXT, p_basis_id UUID,
  p_street TEXT, p_unit TEXT, p_city TEXT, p_state TEXT, p_zip TEXT, p_country TEXT,
  p_email TEXT, p_phone TEXT, p_general_preference TEXT, p_billing_preference TEXT,
  p_reason TEXT, p_persona TEXT, p_provenance TEXT, p_route TEXT DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql SET search_path = public, pg_temp AS $fn$
DECLARE
  v_persona  TEXT := lower(btrim(coalesce(p_persona, '')));
  v_name     TEXT;
  v_reason   TEXT := nullif(btrim(coalesce(p_reason, '')), '');
  v_prop     UUID;
  v_c        contacts%ROWTYPE;
  v_street   TEXT := nullif(regexp_replace(btrim(coalesce(p_street, '')), '\s+', ' ', 'g'), '');
  v_unit     TEXT := nullif(regexp_replace(btrim(coalesce(p_unit, '')), '\s+', ' ', 'g'), '');
  v_city     TEXT := nullif(regexp_replace(btrim(coalesce(p_city, '')), '\s+', ' ', 'g'), '');
  v_state    TEXT := nullif(btrim(coalesce(p_state, '')), '');
  v_zip      TEXT := nullif(btrim(coalesce(p_zip, '')), '');
  v_country  TEXT := upper(nullif(btrim(coalesce(p_country, '')), ''));
  v_email    TEXT := lower(nullif(btrim(coalesce(p_email, '')), ''));
  v_phone    TEXT := nullif(btrim(coalesce(p_phone, '')), '');
  v_gen      TEXT := lower(nullif(btrim(coalesce(p_general_preference, '')), ''));
  v_bill     TEXT := lower(nullif(btrim(coalesce(p_billing_preference, '')), ''));
  v_text     TEXT;
  v_prev     JSONB;
  v_new      JSONB;
  v_kind     TEXT := NULL;
  v_change   UUID := NULL;
  v_comm     UUID;
  v_flagged  INT := 0;
  v_hold     UUID;
  v_hold_reason TEXT;
  v_before   JSONB;
  v_after    JSONB;
  r          RECORD;
BEGIN
  IF v_persona <> 'reese' THEN RAISE EXCEPTION 'contact_details: only Reese (the closing and transfer specialist) uses this path' USING ERRCODE = '42501'; END IF;
  IF coalesce(p_provenance, '') NOT IN ('teammate_independent', 'teammate_with_human_approval', 'claude_code_assisted', 'claude_code_direct') THEN
    RAISE EXCEPTION 'contact_details: state who performed this (provenance)' USING ERRCODE = '22023'; END IF;
  IF v_reason IS NULL OR length(v_reason) < 10 THEN RAISE EXCEPTION 'contact_details: a reason is required' USING ERRCODE = '22023'; END IF;
  v_name := initcap(v_persona) || ' (AI teammate)';

  -- The basis: an approved transfer or an applied correction, and its lot.
  IF p_basis_kind = 'ownership_transfer' THEN
    SELECT property_id INTO v_prop FROM ownership_change_proposals WHERE id = p_basis_id AND status = 'approved';
  ELSIF p_basis_kind = 'owner_of_record_correction' THEN
    SELECT property_id INTO v_prop FROM owner_of_record_corrections WHERE id = p_basis_id AND status = 'applied';
  ELSE
    RAISE EXCEPTION 'contact_details: the basis is an ownership_transfer or an owner_of_record_correction' USING ERRCODE = '22023';
  END IF;
  IF v_prop IS NULL THEN RAISE EXCEPTION 'contact_details: the basis is not an approved transfer or an applied correction' USING ERRCODE = '42501'; END IF;
  -- The contact is the owner of record of that lot now: an open ownership row on the lot's current owner period.
  IF NOT EXISTS (SELECT 1 FROM property_ownerships o JOIN ownership_tenures t ON t.id = o.tenure_id
                  WHERE o.property_id = v_prop AND o.contact_id = p_contact_id AND o.end_date IS NULL AND t.kind = 'owner' AND t.end_date IS NULL) THEN
    RAISE EXCEPTION 'contact_details: this contact is not the owner of record of the lot the basis names' USING ERRCODE = '42501';
  END IF;
  SELECT community_id INTO v_comm FROM properties WHERE id = v_prop;

  IF v_email IS NOT NULL AND v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN RAISE EXCEPTION 'contact_details: the email is not an email address' USING ERRCODE = '22023'; END IF;
  IF v_phone IS NOT NULL AND (length(v_phone) > 40 OR v_phone ~ '[\r\n\t]') THEN RAISE EXCEPTION 'contact_details: the phone is not valid' USING ERRCODE = '22023'; END IF;
  IF (v_gen IS NOT NULL AND v_gen NOT IN ('paper', 'email', 'both')) OR (v_bill IS NOT NULL AND v_bill NOT IN ('paper', 'email', 'both')) THEN
    RAISE EXCEPTION 'contact_details: a preference is paper, email or both' USING ERRCODE = '22023'; END IF;

  SELECT * INTO v_c FROM contacts WHERE id = p_contact_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'contact_details: contact not found' USING ERRCODE = 'P0002'; END IF;
  v_before := jsonb_build_object('email', v_c.primary_email, 'phone', v_c.primary_phone, 'general_preference', v_c.general_delivery_preference, 'billing_preference', v_c.billing_delivery_preference);
  v_prev := mailing_address_json(v_c.mailing_street, v_c.mailing_unit, v_c.mailing_city, v_c.mailing_state, v_c.mailing_zip, v_c.mailing_country, v_c.mailing_address);
  v_new := v_prev;

  -- The mailing address, with the same validation and the same letter controls as set_contact_mailing_address().
  IF v_street IS NOT NULL OR v_city IS NOT NULL THEN
    IF v_country IS NULL OR v_country IN ('USA', 'UNITED STATES', 'UNITED STATES OF AMERICA', 'U.S.', 'U.S.A.') THEN v_country := 'US'; END IF;
    IF v_street IS NULL OR v_city IS NULL THEN RAISE EXCEPTION 'mailing_address: street and city are required' USING ERRCODE = '22023'; END IF;
    IF concat(p_street, p_unit, p_city, p_state, p_zip, p_country) ~ '[\r\n\t]' THEN RAISE EXCEPTION 'mailing_address: an address field cannot contain line breaks' USING ERRCODE = '22023'; END IF;
    IF length(v_street) > 200 OR length(coalesce(v_unit, '')) > 60 OR length(v_city) > 100 OR length(coalesce(v_state, '')) > 60 OR length(coalesce(v_zip, '')) > 20 OR length(v_country) > 60 THEN
      RAISE EXCEPTION 'mailing_address: a field is too long' USING ERRCODE = '22023'; END IF;
    IF v_country = 'US' THEN
      v_state := upper(v_state);
      IF v_state IS NULL OR v_state !~ '^[A-Z]{2}$' THEN RAISE EXCEPTION 'mailing_address: state must be the 2-letter code' USING ERRCODE = '22023'; END IF;
      IF v_zip IS NULL OR v_zip !~ '^\d{5}(-\d{4})?$' THEN RAISE EXCEPTION 'mailing_address: ZIP must be 5 digits (or ZIP+4)' USING ERRCODE = '22023'; END IF;
    END IF;
    v_text := mailing_address_compose(v_street, v_unit, v_city, v_state, v_zip, v_country);
    v_new := mailing_address_json(v_street, v_unit, v_city, v_state, v_zip, v_country, v_text);
    IF (v_c.mailing_street, v_c.mailing_unit, v_c.mailing_city, v_c.mailing_state, v_c.mailing_zip, coalesce(v_c.mailing_country, 'US'), v_c.mailing_address)
       IS NOT DISTINCT FROM (v_street, v_unit, v_city, v_state, v_zip, v_country, v_text) THEN
      v_kind := CASE WHEN v_c.mailing_address_source IN ('staff', 'teammate') THEN NULL ELSE 'teammate_confirmed' END;
    ELSE
      v_kind := 'teammate_change';
    END IF;
  END IF;

  PERFORM set_config('trusted.mailing_address_writer', 'staff', true);
  UPDATE contacts SET
    primary_email = coalesce(v_email, primary_email), primary_phone = coalesce(v_phone, primary_phone),
    general_delivery_preference = coalesce(v_gen, general_delivery_preference), billing_delivery_preference = coalesce(v_bill, billing_delivery_preference),
    mailing_street = CASE WHEN v_kind IS NOT NULL THEN v_street ELSE mailing_street END, mailing_unit = CASE WHEN v_kind IS NOT NULL THEN v_unit ELSE mailing_unit END,
    mailing_city = CASE WHEN v_kind IS NOT NULL THEN v_city ELSE mailing_city END, mailing_state = CASE WHEN v_kind IS NOT NULL THEN v_state ELSE mailing_state END,
    mailing_zip = CASE WHEN v_kind IS NOT NULL THEN v_zip ELSE mailing_zip END, mailing_country = CASE WHEN v_kind IS NOT NULL THEN v_country ELSE mailing_country END,
    mailing_address = CASE WHEN v_kind IS NOT NULL THEN v_text ELSE mailing_address END,
    mailing_address_source = CASE WHEN v_kind IS NOT NULL THEN 'teammate' ELSE mailing_address_source END,
    mailing_address_updated_at = CASE WHEN v_kind IS NOT NULL THEN now() ELSE mailing_address_updated_at END,
    mailing_address_updated_by = CASE WHEN v_kind IS NOT NULL THEN NULL ELSE mailing_address_updated_by END
   WHERE id = v_c.id;
  PERFORM set_config('trusted.mailing_address_writer', '', true);
  SELECT jsonb_build_object('email', primary_email, 'phone', primary_phone, 'general_preference', general_delivery_preference, 'billing_preference', billing_delivery_preference)
    INTO v_after FROM contacts WHERE id = v_c.id;

  IF v_kind IS NOT NULL THEN
    INSERT INTO contact_mailing_address_changes (contact_id, community_id, kind, previous_address, new_address, reason, changed_by_user_id, changed_by_name, changed_by_persona, writer)
    VALUES (v_c.id, v_comm, v_kind, v_prev, v_new, v_reason, NULL, v_name, v_persona, left(coalesce(p_route, 'rpc set_contact_details_teammate'), 200))
    RETURNING id INTO v_change;
  END IF;

  IF v_kind = 'teammate_change' THEN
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

  INSERT INTO audit_events (community_id, actor_user_id, actor_name, actor_persona, authority_class, entity_type, entity_id, action, field, previous_value, new_value, reason, route, record_ownership, evidence, provenance)
  VALUES (v_comm, NULL, v_name, v_persona, 'closing_coordination', 'contact', v_c.id::text, 'contact_details.teammate_update', 'contact',
          v_before || jsonb_build_object('mailing_address', v_prev),
          v_after || jsonb_build_object('mailing_address', v_new, 'mailing_change', v_kind, 'letters_flagged', v_flagged, 'change_id', v_change),
          v_reason, left(coalesce(p_route, 'rpc set_contact_details_teammate'), 300), 'association_record',
          jsonb_build_object('basis_kind', p_basis_kind, 'basis_id', p_basis_id, 'property_id', v_prop, 'provenance', p_provenance), p_provenance::work_provenance);

  RETURN jsonb_build_object('status', 'updated', 'contact_id', v_c.id, 'property_id', v_prop, 'mailing_change', v_kind, 'change_id', v_change,
                            'letters_flagged', v_flagged, 'before', v_before, 'after', v_after, 'address', v_new);
END;
$fn$;

REVOKE ALL ON FUNCTION set_contact_details_teammate(UUID, TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;
DO $g$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION set_contact_details_teammate(UUID, TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) FROM anon, authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION set_contact_details_teammate(UUID, TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) TO service_role';
  END IF;
END $g$;

COMMIT;
