-- ============================================================================
-- 626_owner_of_record_corrections.sql  (Ed Gojara 2026-12-01)
-- ----------------------------------------------------------------------------
-- Ed: "I also authorize building the owner-of-record correction function ...
-- This needs to be a reusable, controlled function, not a one-off database
-- correction. Preserve historical ownership, financial transactions and audit
-- records. Require my approval before applying either correction."
--
-- WHY: trustEd can record a sale (approve_ownership_proposal, mig 459/460), but
-- it has no controlled way to correct WHO the record names when the record was
-- wrong from the start (not a sale): a lot whose current owner period names the
-- seller although the buyer has owned it since an earlier deed, or a lot whose
-- ownership row points at a contact shared with lots owned by other entities.
-- Before this migration the only options were a fictitious transfer (which also
-- moves the ledger the wrong way) or a direct table edit.
--
-- WHAT: one reusable, two-step correction.
--   1. PROPOSE  owner_of_record_correction_propose(): a Reese (ai-team:reese)
--      or staff principal states the operation, the evidence (deed or county
--      appraisal record, instrument number, dates) and why. The function runs
--      the correction as a DRY RUN (every write and every invariant below, then
--      rolled back) and stores the before state, the planned after state and a
--      fingerprint of the lot's records. Nothing changes.
--   2. APPLY    owner_of_record_correction_apply(): only with an owner
--      authorization (Owner Authorization Service, scope
--      'owner_of_record_corrections') that the OWNER authorized in the app
--      (in_app) or in his own verified chat (owner_chat), for exactly this
--      correction and this fingerprint. Any other approver, an email reply, a
--      request still waiting, an expired or executed request, or records that
--      changed since the owner approved are refused. A second apply of an
--      applied correction is a no-op.
--   owner_of_record_correction_dry_run() shows exactly what would change, at
--   any time, and changes nothing.
--
-- OPERATIONS (generic, any lot):
--   reassign_tenure_owner  the open owner period keeps its ledger; the person
--                          on it changes, effective on a date. The prior
--                          owner's open ownership rows end the day before and
--                          move onto a NEW closed prior-owner period (origin
--                          'correction'); the new owner gets an ownership row
--                          on the existing period from the effective date.
--                          Refused if any ledger row of the period is dated
--                          before the effective date (a correction never
--                          moves ledger rows between owners).
--   repoint_ownership      one lot's open ownership row points at another
--                          contact (new, or an existing one). The original
--                          contact and every other lot that shares it are
--                          untouched.
--   restamp (optional)     an unstamped owner-ledger row may be stamped with
--                          the owner period it ALREADY resolves to, and only
--                          when its GL subsidiary detail already names that
--                          period. Amount, dates, entries, lines and GL stay
--                          identical. This is the only owner-ledger write and
--                          it runs inside the posting-engine flag for that
--                          one statement (the mig 600 control is not lifted
--                          for anything else).
--
-- CONTROLS
--   * History is preserved: no ownership row, period, ledger row, subsidiary
--     detail or audit record is deleted. Corrections and their applications
--     are append-only, with before and after snapshots.
--   * The tenure guard (ownership_tenures_transfer_only) and the ownership
--     guard (property_ownerships_transfer_guard) are extended narrowly under a
--     new transaction-local flag (trusted.owner_of_record_correction) that only
--     the SECURITY DEFINER execute function sets: it may insert a CLOSED
--     owner period of origin 'correction', swap the contact of an open
--     ownership row, or end an open row onto a closed correction period of the
--     same lot. The transfer flag and every other refusal are unchanged; an
--     origin 'correction' period can never be created any other way.
--   * Financial invariants are checked in the database before commit; any
--     difference aborts everything: every ledger row of the lot keeps its
--     amount, dates, entries and resolved owner; per-owner balances do not
--     move; the community's journal entries, lines, control-account totals
--     (1300 / 1310 / 2400 / 2410 and any other registered control account),
--     subsidiary detail, every other owner-ledger row and the three balance
--     views are unchanged; other lots sharing a contact, and the contacts
--     themselves, are unchanged.
--   * Per-lot advisory lock plus row locks; idempotent propose and apply.
--
-- Not changed: approve_ownership_proposal, ownership_change_proposals, the
-- posting engine, any existing row. No correction is proposed or applied by
-- this migration.
-- Record ownership: association_record (the roster and its audit trail).
-- ============================================================================
BEGIN;

-- 1) The new owner authorization scope and the new tenure origin (read the live constraint, append).
DO $c$
DECLARE def text; list text;
BEGIN
  SELECT pg_get_constraintdef(c.oid) INTO def FROM pg_constraint c
   WHERE c.conrelid = 'owner_authorizations'::regclass AND c.conname = 'owner_authorizations_scope_check';
  IF def IS NULL THEN RAISE EXCEPTION 'owner_authorizations_scope_check not found'; END IF;
  list := substring(def FROM 'ARRAY\[(.*)\]');
  IF list IS NULL THEN RAISE EXCEPTION 'unexpected scope constraint shape: %', def; END IF;
  IF position('''owner_of_record_corrections''' IN def) = 0 THEN
    EXECUTE 'ALTER TABLE owner_authorizations DROP CONSTRAINT owner_authorizations_scope_check';
    EXECUTE format('ALTER TABLE owner_authorizations ADD CONSTRAINT owner_authorizations_scope_check CHECK (scope = ANY (ARRAY[%s, %L::text]))', list, 'owner_of_record_corrections');
  END IF;

  SELECT pg_get_constraintdef(c.oid) INTO def FROM pg_constraint c
   WHERE c.conrelid = 'ownership_tenures'::regclass AND c.conname = 'ownership_tenures_origin_check';
  IF def IS NULL THEN RAISE EXCEPTION 'ownership_tenures_origin_check not found'; END IF;
  list := substring(def FROM 'ARRAY\[(.*)\]');
  IF list IS NULL THEN RAISE EXCEPTION 'unexpected origin constraint shape: %', def; END IF;
  IF position('''correction''' IN def) = 0 THEN
    EXECUTE 'ALTER TABLE ownership_tenures DROP CONSTRAINT ownership_tenures_origin_check';
    EXECUTE format('ALTER TABLE ownership_tenures ADD CONSTRAINT ownership_tenures_origin_check CHECK (origin = ANY (ARRAY[%s, %L::text]))', list, 'correction');
  END IF;
END $c$;

-- 2) The correction flag and the two guards, extended narrowly ------------------------------------
CREATE OR REPLACE FUNCTION owner_of_record_correction_in_progress() RETURNS boolean
LANGUAGE sql STABLE AS $fn$
  SELECT coalesce(current_setting('trusted.owner_of_record_correction', true), '') = 'on'
$fn$;

-- 536's guard, unchanged, plus: an origin 'correction' period is created only by the correction, closed.
CREATE OR REPLACE FUNCTION ownership_tenures_transfer_only() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_OP = 'INSERT' AND NEW.origin = 'correction' THEN
    IF NOT owner_of_record_correction_in_progress() THEN
      RAISE EXCEPTION 'a correction ownership period is created only by an owner-approved owner-of-record correction';
    END IF;
    IF NEW.kind = 'owner' AND NEW.property_id IS NOT NULL AND NEW.end_date IS NOT NULL AND NEW.vantaca_account_id IS NULL THEN RETURN NEW; END IF;
    RAISE EXCEPTION 'an owner-of-record correction creates only a closed prior-owner period on a lot';
  END IF;
  IF coalesce(current_setting('trusted.ownership_transfer', true), '') = 'on' THEN RETURN NEW; END IF;
  IF TG_OP = 'INSERT' AND coalesce(current_setting('trusted.onboarding_establish', true), '') = 'on' AND NEW.origin = 'conversion' THEN
    IF NEW.kind = 'legacy' AND NEW.property_id IS NULL AND NEW.end_date IS NULL THEN RETURN NEW; END IF;
    IF NEW.kind = 'owner' AND NEW.property_id IS NOT NULL AND NEW.end_date IS NULL
       AND NOT EXISTS (SELECT 1 FROM ownership_tenures t WHERE t.property_id = NEW.property_id AND t.kind = 'owner') THEN RETURN NEW; END IF;
    RAISE EXCEPTION 'a conversion creates only a legacy-owner record (no lot) or the first owner tenure of a lot that never had one';
  END IF;
  IF TG_OP = 'INSERT' THEN
    RAISE EXCEPTION 'ownership tenures are created only by an approved ownership transfer (Ownership Review / Home Sales)';
  END IF;
  IF NEW.end_date IS DISTINCT FROM OLD.end_date THEN
    RAISE EXCEPTION 'a tenure ends only through an approved ownership transfer (tenure %)', OLD.id;
  END IF;
  RETURN NEW;
END;
$fn$;

-- 459's guard, unchanged, plus the two correction shapes (only under the correction flag).
CREATE OR REPLACE FUNCTION property_ownerships_transfer_guard() RETURNS trigger
LANGUAGE plpgsql AS $fn$
DECLARE cur uuid; ct ownership_tenures%ROWTYPE;
BEGIN
  IF TG_OP = 'UPDATE' AND owner_of_record_correction_in_progress() AND NOT ownership_transfer_in_progress() THEN
    IF NEW.id <> OLD.id OR NEW.property_id IS DISTINCT FROM OLD.property_id OR OLD.end_date IS NOT NULL THEN
      RAISE EXCEPTION 'an owner-of-record correction changes only an open ownership on its own lot (ownership %)', OLD.id;
    END IF;
    IF NEW.end_date IS NULL THEN
      -- (i) the contact of an open row: nothing else may change.
      IF (NEW.tenure_id, NEW.start_date, NEW.is_primary, NEW.vesting) IS DISTINCT FROM (OLD.tenure_id, OLD.start_date, OLD.is_primary, OLD.vesting) THEN
        RAISE EXCEPTION 'an owner-of-record correction changes only the contact of an open ownership (ownership %)', OLD.id;
      END IF;
      RETURN NEW;
    END IF;
    -- (ii) the prior owner's open row ends onto a closed correction period of the same lot, same end date.
    SELECT * INTO ct FROM ownership_tenures WHERE id = NEW.tenure_id;
    IF NOT FOUND OR ct.origin <> 'correction' OR ct.property_id IS DISTINCT FROM NEW.property_id OR ct.end_date IS DISTINCT FROM NEW.end_date
       OR NEW.contact_id IS DISTINCT FROM OLD.contact_id OR (NEW.start_date, NEW.is_primary, NEW.vesting) IS DISTINCT FROM (OLD.start_date, OLD.is_primary, OLD.vesting) THEN
      RAISE EXCEPTION 'an owner-of-record correction ends an ownership only onto the closed prior-owner period it created (ownership %)', OLD.id;
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF OLD.end_date IS NULL AND NOT ownership_transfer_in_progress() THEN
      RAISE EXCEPTION 'a current ownership cannot be deleted; ownership changes go through Ownership Review (ownership %)', OLD.id;
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' AND NOT ownership_transfer_in_progress() THEN
    IF OLD.end_date IS NULL AND NEW.end_date IS NOT NULL THEN
      RAISE EXCEPTION 'ending a current ownership is a transfer; use Ownership Review (ownership %)', OLD.id;
    END IF;
    IF NEW.property_id IS DISTINCT FROM OLD.property_id THEN
      RAISE EXCEPTION 'an ownership cannot be moved to another lot (ownership %)', OLD.id;
    END IF;
  END IF;
  -- An open ownership belongs to the lot's current tenure (co-owners share it).
  IF NEW.end_date IS NULL THEN
    SELECT id INTO cur FROM ownership_tenures
     WHERE property_id = NEW.property_id AND kind = 'owner' AND end_date IS NULL;
    IF cur IS NOT NULL THEN
      IF NEW.tenure_id IS NULL THEN
        NEW.tenure_id := cur;
      ELSIF NEW.tenure_id <> cur THEN
        RAISE EXCEPTION 'an open ownership must be on the lot''s current tenure (ownership %, tenure %)', NEW.id, NEW.tenure_id;
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$fn$;

-- 3) The proposals and the applications (append-only) ---------------------------------------------
CREATE TABLE IF NOT EXISTS owner_of_record_corrections (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  community_id      uuid NOT NULL REFERENCES communities(id) ON DELETE RESTRICT,
  property_id       uuid NOT NULL REFERENCES properties(id) ON DELETE RESTRICT,
  operation         text NOT NULL CHECK (operation IN ('reassign_tenure_owner', 'repoint_ownership')),
  spec              jsonb NOT NULL CHECK (jsonb_typeof(spec) = 'object'),
  restamp_row_ids   uuid[] NOT NULL DEFAULT '{}',
  evidence          jsonb NOT NULL CHECK (jsonb_typeof(evidence) = 'object'),
  reason            text NOT NULL CHECK (length(btrim(reason)) BETWEEN 10 AND 2000),
  proposed_by_kind  text NOT NULL CHECK (proposed_by_kind IN ('ai', 'staff')),
  proposed_by       text NOT NULL CHECK (length(btrim(proposed_by)) > 0),
  proposed_by_name  text NOT NULL CHECK (length(btrim(proposed_by_name)) > 0),
  proposed_at       timestamptz NOT NULL DEFAULT now(),
  state_sha256      text NOT NULL CHECK (state_sha256 ~ '^[0-9a-f]{64}$'),
  before_state      jsonb NOT NULL,
  planned           jsonb NOT NULL,
  idempotency_key   text NOT NULL,
  status            text NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'applied', 'withdrawn')),
  authorization_id  uuid REFERENCES owner_authorizations(id) ON DELETE RESTRICT,
  applied_at        timestamptz,
  applied_by        text,
  withdrawn_at      timestamptz,
  withdrawn_by      text,
  withdrawn_reason  text,
  CONSTRAINT owner_of_record_corrections_idempotency UNIQUE (idempotency_key),
  CONSTRAINT owner_of_record_corrections_applied_shape CHECK ((status = 'applied') = (applied_at IS NOT NULL AND applied_by IS NOT NULL AND authorization_id IS NOT NULL)),
  CONSTRAINT owner_of_record_corrections_withdrawn_shape CHECK ((status = 'withdrawn') = (withdrawn_at IS NOT NULL AND withdrawn_by IS NOT NULL AND length(btrim(coalesce(withdrawn_reason, ''))) > 0))
);
CREATE INDEX IF NOT EXISTS idx_owner_of_record_corrections_property ON owner_of_record_corrections (property_id, proposed_at);
COMMENT ON TABLE owner_of_record_corrections IS
  'association_record: a proposed owner-of-record correction (migration 626): the operation, evidence, who proposed it, the lot''s records it was prepared against (fingerprint), and the dry run. Applied only with the owner''s authorization. Never deleted; only the status moves forward once.';

CREATE TABLE IF NOT EXISTS owner_of_record_correction_applications (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  correction_id          uuid NOT NULL REFERENCES owner_of_record_corrections(id) ON DELETE RESTRICT,
  community_id           uuid NOT NULL REFERENCES communities(id) ON DELETE RESTRICT,
  property_id            uuid NOT NULL REFERENCES properties(id) ON DELETE RESTRICT,
  operation              text NOT NULL,
  authorization_id       uuid NOT NULL REFERENCES owner_authorizations(id) ON DELETE RESTRICT,
  authorized_by_email    text NOT NULL,
  authorization_channel  text NOT NULL,
  state_sha256           text NOT NULL,
  executed_by_kind       text NOT NULL CHECK (executed_by_kind IN ('ai', 'staff')),
  executed_by            text NOT NULL,
  executed_by_name       text NOT NULL,
  before_state           jsonb NOT NULL,
  after_state            jsonb NOT NULL,
  writes                 jsonb NOT NULL,
  invariants             jsonb NOT NULL,
  created_at             timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT owner_of_record_correction_applications_once UNIQUE (correction_id),
  CONSTRAINT owner_of_record_applications_channel_check CHECK (authorization_channel IN ('in_app', 'owner_chat'))
);
CREATE INDEX IF NOT EXISTS idx_owner_of_record_correction_applications_property ON owner_of_record_correction_applications (property_id, created_at);
COMMENT ON TABLE owner_of_record_correction_applications IS
  'association_record: the permanent record of each applied owner-of-record correction (migration 626): the owner''s authorization, who executed it, the before and after snapshots of the lot, every write, and the invariants proved. Append-only.';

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
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.community_id, NEW.property_id, NEW.operation, NEW.spec, NEW.restamp_row_ids, NEW.evidence, NEW.reason, NEW.proposed_by_kind, NEW.proposed_by,
      NEW.proposed_by_name, NEW.proposed_at, NEW.state_sha256, NEW.before_state, NEW.planned, NEW.idempotency_key)
     IS DISTINCT FROM (OLD.id, OLD.community_id, OLD.property_id, OLD.operation, OLD.spec, OLD.restamp_row_ids, OLD.evidence, OLD.reason, OLD.proposed_by_kind, OLD.proposed_by,
      OLD.proposed_by_name, OLD.proposed_at, OLD.state_sha256, OLD.before_state, OLD.planned, OLD.idempotency_key) THEN
    RAISE EXCEPTION 'a proposed owner-of-record correction is fixed; withdraw it and propose again' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT (OLD.status = 'proposed' AND NEW.status IN ('applied', 'withdrawn')) THEN
    RAISE EXCEPTION 'an owner-of-record correction cannot move from % to %', OLD.status, NEW.status USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $fn$;
DROP TRIGGER IF EXISTS trg_owner_of_record_corrections_guard ON owner_of_record_corrections;
CREATE TRIGGER trg_owner_of_record_corrections_guard BEFORE INSERT OR UPDATE OR DELETE ON owner_of_record_corrections
  FOR EACH ROW EXECUTE FUNCTION owner_of_record_corrections_guard();

CREATE OR REPLACE FUNCTION owner_of_record_correction_applications_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'an applied owner-of-record correction is a permanent record' USING ERRCODE = 'check_violation'; END IF;
  IF coalesce(current_setting('trusted.owner_of_record_correction_writer', true), '') <> 'on' THEN
    RAISE EXCEPTION 'owner-of-record corrections are written only by their functions' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $fn$;
DROP TRIGGER IF EXISTS trg_owner_of_record_correction_applications_guard ON owner_of_record_correction_applications;
CREATE TRIGGER trg_owner_of_record_correction_applications_guard BEFORE INSERT OR UPDATE OR DELETE ON owner_of_record_correction_applications
  FOR EACH ROW EXECUTE FUNCTION owner_of_record_correction_applications_guard();

ALTER TABLE owner_of_record_corrections ENABLE ROW LEVEL SECURITY;
ALTER TABLE owner_of_record_correction_applications ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON owner_of_record_corrections, owner_of_record_correction_applications FROM PUBLIC;
DO $g$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON owner_of_record_corrections, owner_of_record_correction_applications FROM anon, authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT SELECT ON owner_of_record_corrections, owner_of_record_correction_applications TO service_role';
  END IF;
END $g$;

-- 4) Identity: the owner, and the principals who may propose and execute ---------------------------
-- The account owner (lib/auth/owner_email.js). Only this person's authorization applies a correction.
CREATE OR REPLACE FUNCTION owner_of_record_owner_email() RETURNS text LANGUAGE sql IMMUTABLE AS $fn$ SELECT 'egojara@bedrocktx.com'::text $fn$;

-- 'ai-team:reese' (Reese, AI resale and closings) or an active employee's user id. Never a name.
CREATE OR REPLACE FUNCTION owner_of_record_principal(p_principal text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $fn$
DECLARE u user_profiles%ROWTYPE; v text := btrim(coalesce(p_principal, ''));
BEGIN
  IF v = 'ai-team:reese' THEN RETURN jsonb_build_object('kind', 'ai', 'id', v, 'name', 'Reese (AI resale and closings)'); END IF;
  IF v ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    SELECT * INTO u FROM user_profiles WHERE id = v::uuid;
    IF FOUND AND u.is_active AND u.role IN ('admin', 'staff') THEN
      RETURN jsonb_build_object('kind', 'staff', 'id', u.id::text, 'name', left(coalesce(nullif(btrim(u.full_name), ''), u.email), 200));
    END IF;
  END IF;
  RAISE EXCEPTION 'owner_of_record: % is not Reese (ai-team:reese) or an active employee', coalesce(nullif(v, ''), 'nobody') USING ERRCODE = '42501';
END $fn$;

-- 5) The lot's records, as one snapshot (also what the fingerprint covers) --------------------------
CREATE OR REPLACE FUNCTION owner_of_record_lot_state(p_property uuid, p_extra_contacts uuid[] DEFAULT '{}') RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $fn$
  WITH p AS (SELECT * FROM properties WHERE id = p_property),
  ten AS (SELECT t.* FROM ownership_tenures t WHERE t.property_id = p_property),
  own AS (SELECT o.* FROM property_ownerships o WHERE o.property_id = p_property),
  cids AS (SELECT contact_id AS id FROM own UNION SELECT unnest(coalesce(p_extra_contacts, '{}'::uuid[]))),
  led AS (
    SELECT h.*, gl_row_owner(h.tenure_id, h.property_id, h.transaction_date) AS resolved_owner
      FROM homeowner_transactions h JOIN transaction_upload_batches b ON b.id = h.source_batch_id AND b.status = 'committed'
     WHERE h.property_id = p_property OR h.tenure_id IN (SELECT id FROM ten))
  SELECT jsonb_build_object(
    'property', (SELECT jsonb_build_object('id', p.id, 'community_id', p.community_id, 'street_address', p.street_address, 'trusted_account_number', p.trusted_account_number,
                  'vantaca_account_id', p.vantaca_account_id) FROM p),
    'tenures', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', t.id, 'kind', t.kind, 'start_date', t.start_date, 'end_date', t.end_date, 'vantaca_account_id', t.vantaca_account_id,
                  'origin', t.origin, 'start_date_basis', t.start_date_basis) ORDER BY t.start_date NULLS FIRST, t.end_date NULLS LAST, t.id), '[]'::jsonb) FROM ten t),
    'ownerships', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', o.id, 'contact_id', o.contact_id, 'tenure_id', o.tenure_id, 'start_date', o.start_date, 'end_date', o.end_date,
                  'is_primary', o.is_primary, 'vesting', o.vesting, 'source', o.source) ORDER BY o.end_date NULLS LAST, o.id), '[]'::jsonb) FROM own o),
    'contacts', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'full_name', c.full_name, 'mailing_address', c.mailing_address, 'primary_email', c.primary_email,
                  'other_lots', (SELECT coalesce(jsonb_agg(jsonb_build_object('ownership_id', x.id, 'property_id', x.property_id, 'end_date', x.end_date) ORDER BY x.id), '[]'::jsonb)
                                   FROM property_ownerships x WHERE x.contact_id = c.id AND x.property_id <> p_property)) ORDER BY c.id), '[]'::jsonb)
                  FROM contacts c WHERE c.id IN (SELECT id FROM cids)),
    'ledger', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', h.id, 'transaction_date', h.transaction_date, 'due_date', h.due_date, 'amount_cents', h.amount_cents,
                  'description', h.description, 'tenure_id', h.tenure_id, 'resolved_owner', h.resolved_owner, 'journal_entry_id', h.journal_entry_id,
                  'journal_entry_line_id', h.journal_entry_line_id, 'source_batch_id', h.source_batch_id,
                  'details', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', d.id, 'tenure_id', d.tenure_id, 'position', d.position, 'kind', d.kind, 'amount_cents', d.amount_cents) ORDER BY d.id), '[]'::jsonb)
                                FROM gl_subledger_details d WHERE d.homeowner_transaction_id = h.id))
                  ORDER BY h.transaction_date, h.id), '[]'::jsonb) FROM led h),
    'balances', (SELECT coalesce(jsonb_object_agg(r.owner, r.cents), '{}'::jsonb)
                   FROM (SELECT coalesce(resolved_owner::text, 'unresolved') AS owner, sum(amount_cents)::bigint AS cents FROM led GROUP BY 1) r))
$fn$;

-- What the owner authorizes: this correction, exactly as proposed, against the lot's records as they are now.
CREATE OR REPLACE FUNCTION owner_of_record_correction_sha256(p_correction uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $fn$
  SELECT conversion_sha256_jsonb(jsonb_build_object('correction_id', c.id, 'property_id', c.property_id, 'operation', c.operation, 'spec', c.spec,
    'restamp_row_ids', to_jsonb(c.restamp_row_ids), 'evidence', c.evidence,
    'state', owner_of_record_lot_state(c.property_id, ARRAY(SELECT x::uuid FROM (VALUES (c.spec->'new_owner'->>'contact_id'), (c.spec->'to'->>'contact_id')) v(x) WHERE x IS NOT NULL))))
  FROM owner_of_record_corrections c WHERE c.id = p_correction
$fn$;

-- The community's books and the other records a correction must never change (compared before / after).
CREATE OR REPLACE FUNCTION owner_of_record_community_fingerprint(p_community uuid, p_property uuid, p_restamp uuid[], p_contacts uuid[]) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $fn$
  SELECT jsonb_build_object(
    'journal_entries', (SELECT md5(coalesce(string_agg(j::text, '|' ORDER BY j.id), '')) FROM journal_entries j WHERE j.community_id = p_community),
    'journal_entry_lines', (SELECT md5(coalesce(string_agg(l::text, '|' ORDER BY l.id), '')) FROM journal_entry_lines l JOIN journal_entries j ON j.id = l.journal_entry_id WHERE j.community_id = p_community),
    'control_account_totals', (SELECT coalesce(jsonb_object_agg(x.account_number, x.net_cents), '{}'::jsonb) FROM (
        SELECT a.account_number || ' ' || g.position AS account_number, coalesce(sum(l.debit_cents - l.credit_cents) FILTER (WHERE j.status = 'posted'), 0)::bigint AS net_cents
          FROM gl_control_accounts g JOIN chart_of_accounts a ON a.id = g.account_id
          LEFT JOIN journal_entry_lines l ON l.account_id = g.account_id LEFT JOIN journal_entries j ON j.id = l.journal_entry_id
         WHERE g.community_id = p_community GROUP BY a.account_number, g.position) x),
    'subledger_details', (SELECT md5(coalesce(string_agg(d::text, '|' ORDER BY d.id), '')) FROM gl_subledger_details d WHERE d.community_id = p_community),
    'owner_ledger', (SELECT md5(coalesce(string_agg(CASE WHEN h.id = ANY (coalesce(p_restamp, '{}'::uuid[])) THEN (to_jsonb(h) - 'tenure_id' - 'updated_at')::text ELSE to_jsonb(h)::text END, '|' ORDER BY h.id), ''))
                       FROM homeowner_transactions h WHERE h.community_id = p_community),
    'current_owner_balances', (SELECT md5(coalesce(string_agg(v.property_id::text || '|' || v.tenure_id::text || '|' || v.balance_cents::text, ',' ORDER BY v.property_id, v.tenure_id), ''))
                                 FROM v_current_owner_balance v WHERE v.community_id = p_community),
    'former_owner_balances', (SELECT md5(coalesce(string_agg(coalesce(v.tenure_id::text, '') || '|' || coalesce(v.property_id::text, '') || '|' || coalesce(v.vantaca_account_id, '') || '|' || v.balance_cents::text, ','
                                 ORDER BY v.tenure_id, v.property_id, v.vantaca_account_id), '')) FROM v_former_owner_ledger_balances v WHERE v.community_id = p_community),
    'homeowner_balances', (SELECT md5(coalesce(string_agg(coalesce(v.vantaca_account_id, '') || '|' || coalesce(v.property_id::text, '') || '|' || coalesce(v.contact_id::text, '') || '|' || v.balance_cents::text, ','
                                 ORDER BY v.vantaca_account_id, v.property_id, v.contact_id), '')) FROM v_homeowner_current_balance v WHERE v.community_id = p_community),
    'other_lots_ownership_periods', (SELECT md5(coalesce(string_agg(t::text, '|' ORDER BY t.id), '')) FROM ownership_tenures t WHERE t.community_id = p_community AND t.property_id IS DISTINCT FROM p_property),
    'other_lots_sharing_contacts', (SELECT md5(coalesce(string_agg(o::text, '|' ORDER BY o.id), '')) FROM property_ownerships o
                                      WHERE o.contact_id = ANY (coalesce(p_contacts, '{}'::uuid[])) AND o.property_id <> p_property),
    'existing_contacts', (SELECT md5(coalesce(string_agg(c::text, '|' ORDER BY c.id), '')) FROM contacts c WHERE c.id = ANY (coalesce(p_contacts, '{}'::uuid[]))),
    'property', (SELECT md5(p::text) FROM properties p WHERE p.id = p_property))
$fn$;

-- 6) The one execution path (dry run and apply share it). Internal: no role may call it directly. ------
CREATE OR REPLACE FUNCTION owner_of_record_correction_execute(p_property uuid, p_operation text, p_spec jsonb, p_restamp uuid[], p_correction uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE
  prop properties%ROWTYPE; t ownership_tenures%ROWTYPE; o property_ownerships%ROWTYPE; h homeowner_transactions%ROWTYPE;
  eff date; prior_start date; prior_end date; new_tid uuid; new_cid uuid; new_oid uuid; target_tid uuid; from_cid uuid; to_cid uuid;
  involved uuid[]; restamp uuid[] := ARRAY(SELECT DISTINCT x FROM unnest(coalesce(p_restamp, '{}'::uuid[])) x ORDER BY x);
  before jsonb; after jsonb; fp_before jsonb; fp_after jsonb; writes jsonb := '[]'::jsonb; inv jsonb := '[]'::jsonb;
  k text; n int; r record; nm text; ok boolean; label text := coalesce(p_correction::text, 'dry run');
BEGIN
  -- Per-lot lock, then the lot's rows.
  PERFORM pg_advisory_xact_lock(hashtextextended('owner_of_record:' || p_property::text, 0));
  SELECT * INTO prop FROM properties WHERE id = p_property FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'owner_of_record: no such lot' USING ERRCODE = 'check_violation'; END IF;
  PERFORM 1 FROM ownership_tenures WHERE property_id = p_property FOR UPDATE;
  PERFORM 1 FROM property_ownerships WHERE property_id = p_property FOR UPDATE;
  IF p_operation NOT IN ('reassign_tenure_owner', 'repoint_ownership') THEN RAISE EXCEPTION 'owner_of_record: unknown operation %', p_operation USING ERRCODE = 'check_violation'; END IF;

  -- ---------------------------------------------------------------- validate (against the records as they are now)
  IF p_operation = 'reassign_tenure_owner' THEN
    SELECT * INTO t FROM ownership_tenures WHERE id = (p_spec->>'tenure_id')::uuid;
    IF NOT FOUND OR t.property_id IS DISTINCT FROM p_property OR t.kind <> 'owner' OR t.end_date IS NOT NULL THEN
      RAISE EXCEPTION 'owner_of_record: the owner period to correct must be this lot''s current owner period' USING ERRCODE = 'check_violation'; END IF;
    target_tid := t.id;
    eff := (p_spec->>'effective_date')::date;
    IF eff IS NULL OR eff > CURRENT_DATE THEN RAISE EXCEPTION 'owner_of_record: the effective date is required and cannot be in the future' USING ERRCODE = 'check_violation'; END IF;
    prior_end := eff - 1;
    prior_start := (p_spec->>'prior_start_date')::date;
    IF prior_start IS NOT NULL AND prior_start > prior_end THEN RAISE EXCEPTION 'owner_of_record: the prior owner''s start must be before the effective date' USING ERRCODE = 'check_violation'; END IF;
    IF t.start_date IS NOT NULL AND t.start_date <> eff THEN
      RAISE EXCEPTION 'owner_of_record: the owner period starts % (recorded); the new owner''s effective date % must equal it or the start must be unrecorded', t.start_date, eff USING ERRCODE = 'check_violation'; END IF;
    IF EXISTS (SELECT 1 FROM ownership_tenures x WHERE x.property_id = p_property AND x.id <> t.id AND x.kind = 'owner'
                AND (prior_start IS NULL OR x.end_date IS NULL OR x.end_date >= prior_start)) THEN
      RAISE EXCEPTION 'owner_of_record: the lot has another owner period; state the prior owner''s start date after it ends' USING ERRCODE = 'check_violation'; END IF;
    SELECT count(*) INTO n FROM property_ownerships WHERE tenure_id = t.id AND end_date IS NULL;
    IF n = 0 THEN RAISE EXCEPTION 'owner_of_record: the owner period has no open ownership to correct' USING ERRCODE = 'check_violation'; END IF;
    IF EXISTS (SELECT 1 FROM property_ownerships WHERE property_id = p_property AND end_date IS NULL AND tenure_id IS DISTINCT FROM t.id) THEN
      RAISE EXCEPTION 'owner_of_record: an open ownership of this lot is not on its current owner period' USING ERRCODE = 'check_violation'; END IF;
    -- A correction never moves ledger rows between owners: nothing of this period may be dated before the effective date.
    SELECT count(*) INTO n FROM homeowner_transactions hx JOIN transaction_upload_batches b ON b.id = hx.source_batch_id AND b.status = 'committed'
     WHERE (hx.property_id = p_property OR hx.tenure_id = t.id) AND gl_row_owner(hx.tenure_id, hx.property_id, hx.transaction_date) = t.id AND hx.transaction_date < eff;
    IF n > 0 THEN
      RAISE EXCEPTION 'owner_of_record: % ledger row(s) of this owner period are dated before %; they are the prior owner''s and a correction never moves ledger rows (use a transfer)', n, eff USING ERRCODE = 'check_violation'; END IF;
    IF p_spec->'new_owner' ? 'contact_id' THEN
      to_cid := (p_spec->'new_owner'->>'contact_id')::uuid;
      IF NOT EXISTS (SELECT 1 FROM contacts WHERE id = to_cid) THEN RAISE EXCEPTION 'owner_of_record: the new owner contact does not exist' USING ERRCODE = 'check_violation'; END IF;
      IF EXISTS (SELECT 1 FROM property_ownerships WHERE property_id = p_property AND contact_id = to_cid AND end_date IS NULL) THEN
        RAISE EXCEPTION 'owner_of_record: the new owner already has an open ownership of this lot' USING ERRCODE = 'check_violation'; END IF;
    ELSIF length(btrim(coalesce(p_spec->'new_owner'->>'full_name', ''))) NOT BETWEEN 2 AND 200 THEN
      RAISE EXCEPTION 'owner_of_record: name the new owner (an existing contact id, or a full name of 2 to 200 characters)' USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    SELECT * INTO o FROM property_ownerships WHERE id = (p_spec->>'ownership_id')::uuid;
    IF NOT FOUND OR o.property_id IS DISTINCT FROM p_property OR o.end_date IS NOT NULL THEN
      RAISE EXCEPTION 'owner_of_record: the ownership to repoint must be an open ownership of this lot' USING ERRCODE = 'check_violation'; END IF;
    from_cid := o.contact_id;
    IF from_cid IS DISTINCT FROM (p_spec->>'from_contact_id')::uuid THEN
      RAISE EXCEPTION 'owner_of_record: the ownership no longer points at the contact the proposal names' USING ERRCODE = 'check_violation'; END IF;
    target_tid := o.tenure_id;
    IF p_spec->'to' ? 'contact_id' THEN
      to_cid := (p_spec->'to'->>'contact_id')::uuid;
      IF NOT EXISTS (SELECT 1 FROM contacts WHERE id = to_cid) THEN RAISE EXCEPTION 'owner_of_record: the contact to point at does not exist' USING ERRCODE = 'check_violation'; END IF;
      IF to_cid = from_cid THEN RAISE EXCEPTION 'owner_of_record: the ownership already points at that contact' USING ERRCODE = 'check_violation'; END IF;
      IF EXISTS (SELECT 1 FROM property_ownerships WHERE property_id = p_property AND contact_id = to_cid AND end_date IS NULL) THEN
        RAISE EXCEPTION 'owner_of_record: that contact already has an open ownership of this lot' USING ERRCODE = 'check_violation'; END IF;
    ELSIF length(btrim(coalesce(p_spec->'to'->>'full_name', ''))) NOT BETWEEN 2 AND 200 THEN
      RAISE EXCEPTION 'owner_of_record: name the contact to point at (an existing contact id, or a full name of 2 to 200 characters)' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  -- Restamp: each row is this lot's committed, unstamped row that already resolves to the target period, and its GL detail already names it.
  FOREACH k IN ARRAY restamp::text[] LOOP
    SELECT * INTO h FROM homeowner_transactions WHERE id = k::uuid FOR UPDATE;
    IF NOT FOUND OR h.property_id IS DISTINCT FROM p_property THEN RAISE EXCEPTION 'owner_of_record: restamp row % is not this lot''s', k USING ERRCODE = 'check_violation'; END IF;
    IF NOT EXISTS (SELECT 1 FROM transaction_upload_batches b WHERE b.id = h.source_batch_id AND b.status = 'committed') THEN
      RAISE EXCEPTION 'owner_of_record: restamp row % is not a committed owner-ledger row', k USING ERRCODE = 'check_violation'; END IF;
    IF h.tenure_id IS NOT NULL THEN RAISE EXCEPTION 'owner_of_record: restamp row % already carries an owner period', k USING ERRCODE = 'check_violation'; END IF;
    IF gl_row_owner(NULL, h.property_id, h.transaction_date) IS DISTINCT FROM target_tid THEN
      RAISE EXCEPTION 'owner_of_record: restamp row % does not resolve to the corrected owner period; a correction never moves a row to another owner', k USING ERRCODE = 'check_violation'; END IF;
    IF EXISTS (SELECT 1 FROM gl_subledger_details d WHERE d.homeowner_transaction_id = h.id AND d.tenure_id IS DISTINCT FROM target_tid) THEN
      RAISE EXCEPTION 'owner_of_record: the GL detail of restamp row % names another owner period', k USING ERRCODE = 'check_violation'; END IF;
  END LOOP;

  -- ---------------------------------------------------------------- before
  involved := ARRAY(SELECT DISTINCT x FROM (SELECT contact_id AS x FROM property_ownerships WHERE property_id = p_property UNION ALL SELECT to_cid) s WHERE x IS NOT NULL);
  before := owner_of_record_lot_state(p_property, ARRAY(SELECT x FROM unnest(ARRAY[to_cid]) x WHERE x IS NOT NULL));
  fp_before := owner_of_record_community_fingerprint(prop.community_id, p_property, restamp, involved);

  -- ---------------------------------------------------------------- writes
  PERFORM set_config('trusted.owner_of_record_correction', 'on', true);
  IF to_cid IS NULL THEN
    nm := btrim(CASE WHEN p_operation = 'reassign_tenure_owner' THEN p_spec->'new_owner'->>'full_name' ELSE p_spec->'to'->>'full_name' END);
    INSERT INTO contacts (full_name, mailing_address, notes)
    VALUES (nm, nullif(btrim(coalesce(CASE WHEN p_operation = 'reassign_tenure_owner' THEN p_spec->'new_owner'->>'mailing_address' ELSE p_spec->'to'->>'mailing_address' END, '')), ''),
            'Created by owner-of-record correction ' || label || ' (migration 626).')
    RETURNING id INTO new_cid;
    to_cid := new_cid;
    writes := writes || jsonb_build_array(jsonb_build_object('table', 'contacts', 'op', 'insert', 'id', new_cid, 'full_name', nm));
  END IF;

  IF p_operation = 'reassign_tenure_owner' THEN
    INSERT INTO ownership_tenures (community_id, property_id, kind, start_date, end_date, vantaca_account_id, origin, notes, start_date_basis)
    VALUES (prop.community_id, p_property, 'owner', prior_start, prior_end, NULL, 'correction',
            'Prior owner period recorded by owner-of-record correction ' || label || ' (migration 626): the current owner period''s owner was corrected effective ' || eff || '.',
            CASE WHEN prior_start IS NULL THEN 'unknown' ELSE 'county_deed' END)
    RETURNING id INTO new_tid;
    writes := writes || jsonb_build_array(jsonb_build_object('table', 'ownership_tenures', 'op', 'insert', 'id', new_tid, 'start_date', prior_start, 'end_date', prior_end, 'origin', 'correction'));
    FOR r IN SELECT id, contact_id FROM property_ownerships WHERE tenure_id = t.id AND end_date IS NULL ORDER BY id LOOP
      UPDATE property_ownerships SET tenure_id = new_tid, end_date = prior_end, updated_at = now() WHERE id = r.id;
      writes := writes || jsonb_build_array(jsonb_build_object('table', 'property_ownerships', 'op', 'update', 'id', r.id, 'contact_id', r.contact_id,
        'before', jsonb_build_object('tenure_id', t.id, 'end_date', NULL), 'after', jsonb_build_object('tenure_id', new_tid, 'end_date', prior_end)));
    END LOOP;
    INSERT INTO property_ownerships (property_id, contact_id, start_date, end_date, vesting, is_primary, source, notes, tenure_id)
    VALUES (p_property, to_cid, eff, NULL, nullif(btrim(coalesce(p_spec->>'vesting', '')), ''), true, 'owner_of_record_correction',
            'Owner of record from ' || eff || ' (owner-of-record correction ' || label || ', migration 626).', t.id)
    RETURNING id INTO new_oid;
    writes := writes || jsonb_build_array(jsonb_build_object('table', 'property_ownerships', 'op', 'insert', 'id', new_oid, 'contact_id', to_cid, 'tenure_id', t.id, 'start_date', eff));
  ELSE
    UPDATE property_ownerships SET contact_id = to_cid, updated_at = now() WHERE id = o.id;
    writes := writes || jsonb_build_array(jsonb_build_object('table', 'property_ownerships', 'op', 'update', 'id', o.id,
      'before', jsonb_build_object('contact_id', from_cid), 'after', jsonb_build_object('contact_id', to_cid)));
  END IF;

  -- Restamp, inside the posting-engine flag for this one statement per row (the GL detail already names the period).
  FOREACH k IN ARRAY restamp::text[] LOOP
    PERFORM set_config('trusted.gl_subledger_writer', 'on', true);
    UPDATE homeowner_transactions SET tenure_id = target_tid WHERE id = k::uuid AND tenure_id IS NULL;
    GET DIAGNOSTICS n = ROW_COUNT;
    PERFORM set_config('trusted.gl_subledger_writer', 'off', true);
    IF n <> 1 THEN RAISE EXCEPTION 'owner_of_record: restamp row % changed under the correction', k USING ERRCODE = 'check_violation'; END IF;
    writes := writes || jsonb_build_array(jsonb_build_object('table', 'homeowner_transactions', 'op', 'restamp', 'id', k, 'before', jsonb_build_object('tenure_id', NULL),
      'after', jsonb_build_object('tenure_id', target_tid)));
  END LOOP;
  PERFORM set_config('trusted.owner_of_record_correction', 'off', true);

  -- ---------------------------------------------------------------- after + invariants (any failure aborts everything)
  after := owner_of_record_lot_state(p_property, ARRAY(SELECT x FROM unnest(ARRAY[to_cid]) x WHERE x IS NOT NULL));
  fp_after := owner_of_record_community_fingerprint(prop.community_id, p_property, restamp, involved);   -- the same existing contacts as before
  FOR k IN SELECT jsonb_object_keys(fp_before) LOOP
    ok := (fp_before->k) = (fp_after->k);
    inv := inv || jsonb_build_array(jsonb_build_object('check', k, 'ok', ok, 'before', fp_before->k, 'after', fp_after->k));
    IF NOT ok THEN RAISE EXCEPTION 'owner_of_record invariant: % changed (before %, after %)', k, fp_before->k, fp_after->k USING ERRCODE = 'check_violation'; END IF;
  END LOOP;
  -- Every ledger row of the lot: same row, same resolved owner; the stamp changes only for a restamp row, to its owner.
  SELECT count(*) INTO n
    FROM jsonb_array_elements(before->'ledger') b
    FULL JOIN jsonb_array_elements(after->'ledger') a ON a->>'id' = b->>'id'
   WHERE b IS NULL OR a IS NULL
      OR (b - 'tenure_id') IS DISTINCT FROM (a - 'tenure_id')
      OR ((b->>'tenure_id') IS DISTINCT FROM (a->>'tenure_id') AND NOT ((b->>'id')::uuid = ANY (restamp) AND b->>'tenure_id' IS NULL AND a->>'tenure_id' = target_tid::text));
  inv := inv || jsonb_build_array(jsonb_build_object('check', 'ledger_rows_unchanged_and_owned_by_the_same_period', 'ok', n = 0, 'rows', jsonb_array_length(before->'ledger')));
  IF n <> 0 THEN RAISE EXCEPTION 'owner_of_record invariant: % ledger row(s) of the lot changed or moved owner', n USING ERRCODE = 'check_violation'; END IF;
  -- Per-owner balances do not move: every owner keeps its balance; the new prior-owner period holds nothing.
  ok := (before->'balances') = (after->'balances');
  inv := inv || jsonb_build_array(jsonb_build_object('check', 'per_owner_balances_unchanged', 'ok', ok, 'before', before->'balances', 'after', after->'balances'));
  IF NOT ok THEN RAISE EXCEPTION 'owner_of_record invariant: per-owner balances moved (before %, after %)', before->'balances', after->'balances' USING ERRCODE = 'check_violation'; END IF;
  -- The operation did what it says, and only that.
  IF p_operation = 'reassign_tenure_owner' THEN
    SELECT count(*) INTO n FROM property_ownerships WHERE tenure_id = t.id AND end_date IS NULL;
    ok := n = 1 AND EXISTS (SELECT 1 FROM property_ownerships WHERE id = new_oid AND contact_id = to_cid AND tenure_id = t.id AND start_date = eff AND end_date IS NULL)
      AND EXISTS (SELECT 1 FROM ownership_tenures WHERE id = new_tid AND end_date = prior_end AND property_id = p_property)
      AND EXISTS (SELECT 1 FROM ownership_tenures WHERE id = t.id AND end_date IS NULL AND start_date IS NOT DISTINCT FROM t.start_date AND vantaca_account_id IS NOT DISTINCT FROM t.vantaca_account_id);
  ELSE
    ok := EXISTS (SELECT 1 FROM property_ownerships x WHERE x.id = o.id AND x.contact_id = to_cid AND x.tenure_id IS NOT DISTINCT FROM o.tenure_id AND x.end_date IS NULL
                   AND x.start_date IS NOT DISTINCT FROM o.start_date AND x.is_primary IS NOT DISTINCT FROM o.is_primary)
      AND (SELECT count(*) FROM ownership_tenures WHERE property_id = p_property) = jsonb_array_length(before->'tenures');
  END IF;
  inv := inv || jsonb_build_array(jsonb_build_object('check', 'operation_result', 'ok', ok));
  IF NOT ok THEN RAISE EXCEPTION 'owner_of_record invariant: the % result is not what was proposed', p_operation USING ERRCODE = 'check_violation'; END IF;

  RETURN jsonb_build_object('ok', true, 'operation', p_operation, 'property_id', p_property, 'community_id', prop.community_id,
    'new_tenure_id', new_tid, 'new_contact_id', new_cid, 'new_ownership_id', new_oid, 'target_tenure_id', target_tid,
    'before', before, 'after', after, 'writes', writes, 'invariants', inv);
END $fn$;

-- 7) Dry run: run the correction, prove the invariants, roll it back. Changes nothing. -------------
CREATE OR REPLACE FUNCTION owner_of_record_correction_preview(p_property uuid, p_operation text, p_spec jsonb, p_restamp uuid[], p_correction uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE res jsonb;
BEGIN
  BEGIN
    res := owner_of_record_correction_execute(p_property, p_operation, p_spec, p_restamp, p_correction);
    RAISE EXCEPTION 'owner_of_record dry run: rolled back' USING ERRCODE = 'OR626';
  EXCEPTION
    WHEN SQLSTATE 'OR626' THEN NULL;
    WHEN OTHERS THEN res := jsonb_build_object('ok', false, 'error', SQLERRM);
  END;
  RETURN res || jsonb_build_object('dry_run', true, 'rolled_back', true);
END $fn$;

CREATE OR REPLACE FUNCTION owner_of_record_correction_dry_run(p_correction uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE c owner_of_record_corrections%ROWTYPE; res jsonb;
BEGIN
  SELECT * INTO c FROM owner_of_record_corrections WHERE id = p_correction;
  IF NOT FOUND THEN RAISE EXCEPTION 'owner_of_record: no such correction' USING ERRCODE = 'check_violation'; END IF;
  IF c.status <> 'proposed' THEN RETURN jsonb_build_object('ok', false, 'correction_id', c.id, 'status', c.status, 'error', 'this correction is ' || c.status); END IF;
  res := owner_of_record_correction_preview(c.property_id, c.operation, c.spec, c.restamp_row_ids, c.id);
  RETURN res || jsonb_build_object('correction_id', c.id, 'status', c.status, 'fingerprint', owner_of_record_correction_sha256(c.id),
    'records_unchanged_since_proposal', owner_of_record_lot_state(c.property_id, ARRAY(SELECT x::uuid FROM (VALUES (c.spec->'new_owner'->>'contact_id'), (c.spec->'to'->>'contact_id')) v(x) WHERE x IS NOT NULL)) = c.before_state);
END $fn$;

-- 8) Propose --------------------------------------------------------------------------------------
-- p_spec, reassign_tenure_owner: { tenure_id, effective_date, prior_start_date?, vesting?,
--                                  new_owner: { contact_id } | { full_name, mailing_address? } }
-- p_spec, repoint_ownership:     { ownership_id, from_contact_id, to: { contact_id } | { full_name, mailing_address? } }
-- p_evidence: { basis (what the record shows), and at least one of deed_instrument, appraisal_record,
--               resale_certificate, county_roll, document_id; for a reassignment, effective_date_basis }
CREATE OR REPLACE FUNCTION owner_of_record_correction_propose(p_property uuid, p_operation text, p_spec jsonb, p_restamp_row_ids uuid[], p_evidence jsonb, p_reason text, p_proposed_by text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE who jsonb; prop properties%ROWTYPE; spec jsonb; ev jsonb := coalesce(p_evidence, '{}'::jsonb); restamp uuid[]; key text; ex owner_of_record_corrections%ROWTYPE;
  plan jsonb; st jsonb; new_id uuid; extra uuid[];
BEGIN
  who := owner_of_record_principal(p_proposed_by);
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
  IF FOUND THEN RETURN jsonb_build_object('id', ex.id, 'status', ex.status, 'existing', true, 'planned', ex.planned); END IF;
  plan := owner_of_record_correction_preview(p_property, p_operation, spec, restamp, NULL);
  IF NOT coalesce((plan->>'ok')::boolean, false) THEN
    RAISE EXCEPTION 'owner_of_record: the dry run refused this correction: %', plan->>'error' USING ERRCODE = 'check_violation'; END IF;
  PERFORM set_config('trusted.owner_of_record_correction_writer', 'on', true);
  INSERT INTO owner_of_record_corrections (community_id, property_id, operation, spec, restamp_row_ids, evidence, reason, proposed_by_kind, proposed_by, proposed_by_name,
    state_sha256, before_state, planned, idempotency_key)
  VALUES (prop.community_id, p_property, p_operation, spec, restamp, ev, btrim(p_reason), who->>'kind', who->>'id', who->>'name',
    conversion_sha256_jsonb(st), st, plan, key)
  RETURNING id INTO new_id;
  PERFORM set_config('trusted.owner_of_record_correction_writer', 'off', true);
  RETURN jsonb_build_object('id', new_id, 'status', 'proposed', 'existing', false, 'fingerprint', owner_of_record_correction_sha256(new_id), 'planned', plan);
END $fn$;

-- 9) Ask the owner: one request per correction (the owner panel or his verified chat authorizes it) -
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

-- 10) Apply: only with the owner's authorization of exactly this correction and these records ------
CREATE OR REPLACE FUNCTION owner_of_record_correction_apply(p_correction uuid, p_authorization uuid, p_executed_by text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE c owner_of_record_corrections%ROWTYPE; a owner_authorizations%ROWTYPE; who jsonb; fp text; res jsonb; app_id uuid; ch text; owner_uid uuid;
  prev owner_of_record_correction_applications%ROWTYPE;
BEGIN
  SELECT * INTO c FROM owner_of_record_corrections WHERE id = p_correction FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'owner_of_record: no such correction' USING ERRCODE = 'check_violation'; END IF;
  -- Idempotent: an applied correction is never applied twice.
  IF c.status = 'applied' THEN
    SELECT * INTO prev FROM owner_of_record_correction_applications WHERE correction_id = c.id;
    RETURN jsonb_build_object('correction_id', c.id, 'status', 'applied', 'no_op', true, 'application_id', prev.id, 'applied_at', c.applied_at);
  END IF;
  IF c.status <> 'proposed' THEN RAISE EXCEPTION 'owner_of_record: this correction is %', c.status USING ERRCODE = 'check_violation'; END IF;
  who := owner_of_record_principal(p_executed_by);

  -- The owner's authorization: this scope, authorized (not waiting, not used), in time, in the app or his verified chat, by the owner.
  SELECT * INTO a FROM owner_authorizations WHERE id = p_authorization FOR UPDATE;
  IF NOT FOUND OR a.scope <> 'owner_of_record_corrections' THEN RAISE EXCEPTION 'owner_of_record: the owner has not authorized this correction (no such authorization in this scope)' USING ERRCODE = '42501'; END IF;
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
  IF jsonb_array_length(a.items) <> 1 OR a.items->0->>'correction_id' IS DISTINCT FROM c.id::text THEN
    RAISE EXCEPTION 'owner_of_record: the owner''s authorization is for another correction' USING ERRCODE = '42501'; END IF;
  fp := owner_of_record_correction_sha256(c.id);
  IF a.items->0->>'fingerprint' IS DISTINCT FROM fp THEN
    RAISE EXCEPTION 'owner_of_record: the lot''s records changed after the owner authorized this correction; prepare it again' USING ERRCODE = 'check_violation'; END IF;

  res := owner_of_record_correction_execute(c.property_id, c.operation, c.spec, c.restamp_row_ids, c.id);

  PERFORM set_config('trusted.owner_of_record_correction_writer', 'on', true);
  INSERT INTO owner_of_record_correction_applications (correction_id, community_id, property_id, operation, authorization_id, authorized_by_email, authorization_channel,
    state_sha256, executed_by_kind, executed_by, executed_by_name, before_state, after_state, writes, invariants)
  VALUES (c.id, c.community_id, c.property_id, c.operation, a.id, a.authorized_by_email, ch, fp, who->>'kind', who->>'id', who->>'name',
    res->'before', res->'after', res->'writes', res->'invariants')
  RETURNING id INTO app_id;
  UPDATE owner_of_record_corrections SET status = 'applied', authorization_id = a.id, applied_at = now(), applied_by = who->>'id' WHERE id = c.id;
  PERFORM set_config('trusted.owner_of_record_correction_writer', 'off', true);

  PERFORM set_config('trusted.owner_authorization_writer', 'on', true);
  UPDATE owner_authorizations SET status = 'executed', executed_at = now(),
    execution = jsonb_build_object('correction_id', c.id, 'application_id', app_id, 'executed_by', who->>'id', 'new_tenure_id', res->'new_tenure_id', 'new_contact_id', res->'new_contact_id')
   WHERE id = a.id AND status = 'authorized';
  PERFORM set_config('trusted.owner_authorization_writer', 'off', true);
  INSERT INTO authorization_events (community_id, authority_kind, authorization_id, action_type, target_id, fingerprint, event, channel, requested_by, coordinator,
    authorized_by_user_id, authorized_by_email, executed_by, evidence, result, note)
  VALUES (c.community_id, 'request', a.id, 'owner_of_record_correction', c.id::text, fp, 'executed', ch, a.requested_by, a.coordinator,
    a.authorized_by_user_id, a.authorized_by_email, who->>'id', jsonb_build_object('evidence', c.evidence),
    jsonb_build_object('application_id', app_id, 'writes', res->'writes'), 'Owner-of-record correction applied (migration 626).');

  RETURN jsonb_build_object('correction_id', c.id, 'status', 'applied', 'no_op', false, 'application_id', app_id, 'result', res);
END $fn$;

-- 11) Withdraw a proposal that will not be applied (e.g. the option the owner did not choose) -------
CREATE OR REPLACE FUNCTION owner_of_record_correction_withdraw(p_correction uuid, p_by text, p_reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE c owner_of_record_corrections%ROWTYPE; who jsonb;
BEGIN
  who := owner_of_record_principal(p_by);
  IF length(btrim(coalesce(p_reason, ''))) < 5 THEN RAISE EXCEPTION 'owner_of_record: say why it is withdrawn' USING ERRCODE = 'check_violation'; END IF;
  SELECT * INTO c FROM owner_of_record_corrections WHERE id = p_correction FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'owner_of_record: no such correction' USING ERRCODE = 'check_violation'; END IF;
  IF c.status = 'withdrawn' THEN RETURN jsonb_build_object('id', c.id, 'status', 'withdrawn', 'no_op', true); END IF;
  IF c.status <> 'proposed' THEN RAISE EXCEPTION 'owner_of_record: an applied correction is permanent' USING ERRCODE = 'check_violation'; END IF;
  PERFORM set_config('trusted.owner_of_record_correction_writer', 'on', true);
  UPDATE owner_of_record_corrections SET status = 'withdrawn', withdrawn_at = now(), withdrawn_by = who->>'id', withdrawn_reason = btrim(p_reason) WHERE id = c.id;
  PERFORM set_config('trusted.owner_of_record_correction_writer', 'off', true);
  RETURN jsonb_build_object('id', c.id, 'status', 'withdrawn', 'no_op', false);
END $fn$;

-- 12) Who may call what ----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION owner_of_record_principal(text), owner_of_record_lot_state(uuid, uuid[]), owner_of_record_correction_sha256(uuid),
  owner_of_record_community_fingerprint(uuid, uuid, uuid[], uuid[]), owner_of_record_correction_execute(uuid, text, jsonb, uuid[], uuid),
  owner_of_record_correction_preview(uuid, text, jsonb, uuid[], uuid), owner_of_record_correction_dry_run(uuid),
  owner_of_record_correction_propose(uuid, text, jsonb, uuid[], jsonb, text, text),
  owner_authorization_request_owner_of_record_correction(uuid, text, text, text, integer),
  owner_of_record_correction_apply(uuid, uuid, text), owner_of_record_correction_withdraw(uuid, text, text) FROM PUBLIC;
DO $g$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION owner_of_record_principal(text), owner_of_record_lot_state(uuid, uuid[]), owner_of_record_correction_sha256(uuid),
      owner_of_record_community_fingerprint(uuid, uuid, uuid[], uuid[]), owner_of_record_correction_execute(uuid, text, jsonb, uuid[], uuid),
      owner_of_record_correction_preview(uuid, text, jsonb, uuid[], uuid), owner_of_record_correction_dry_run(uuid),
      owner_of_record_correction_propose(uuid, text, jsonb, uuid[], jsonb, text, text),
      owner_authorization_request_owner_of_record_correction(uuid, text, text, text, integer),
      owner_of_record_correction_apply(uuid, uuid, text), owner_of_record_correction_withdraw(uuid, text, text) FROM anon, authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    -- The execute and preview functions stay internal: only propose, dry run, request, apply and withdraw are callable.
    EXECUTE 'GRANT EXECUTE ON FUNCTION owner_of_record_lot_state(uuid, uuid[]), owner_of_record_correction_sha256(uuid), owner_of_record_correction_dry_run(uuid),
      owner_of_record_correction_propose(uuid, text, jsonb, uuid[], jsonb, text, text),
      owner_authorization_request_owner_of_record_correction(uuid, text, text, text, integer),
      owner_of_record_correction_apply(uuid, uuid, text), owner_of_record_correction_withdraw(uuid, text, text) TO service_role';
  END IF;
END $g$;

COMMIT;
