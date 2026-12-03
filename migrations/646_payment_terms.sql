-- ============================================================================
-- 646_payment_terms.sql  (Ed Gojara 2026-12-03)
-- ----------------------------------------------------------------------------
-- Versioned Payment Terms and the homeowner's acceptance of them.
--
-- Ed, 12/3: homeowners must affirmatively accept the Payment Terms (unchecked box
-- plus a link to read them) before authorizing a one-time assessment payment and
-- before enrolling in AutoPay. Terms 11.3: consent to electronic delivery
-- (E-SIGN) is captured with the acceptance.
--
-- 1. payment_terms_versions: every version ever written, kept forever.
--    status draft -> published -> retired (a draft may also be retired unused).
--    Exactly ONE published version at a time (partial unique index). Once a row
--    leaves draft its text, consent wording, E-SIGN wording and hash can never
--    change (trigger); no row is ever deleted. Publishing goes through
--    payment_terms_publish(), which retires the current version and publishes
--    the draft in one transaction. Called only by the owner-only route
--    (api/portal_admin.js); nothing publishes from a script or a migration.
--    This migration seeds NOTHING: until the owner publishes a version, homeowner
--    online payment refuses (lib/payments/terms.js, fail-closed).
--
-- 2. payment_terms_acceptances: one row per acceptance, APPEND-ONLY (UPDATE,
--    DELETE and TRUNCATE are rejected). Who (property, owner tenure, contact,
--    portal user), when (server timestamp), which version (id + content hash +
--    label), the exact consent and E-SIGN wording shown, the authorization it
--    belongs to (payment group for a one-time payment, enrollment for AutoPay)
--    and a snapshot of the fee schedule and the exact fee and total quoted.
--
-- Record ownership:
--   payment_terms_versions   workpaper. Bedrock's own document (it is Bedrock's
--                            payment service), not the association's record.
--   payment_terms_acceptances association_record. Evidence of a homeowner's
--                            authorization of a payment to the association. Each
--                            row carries the accepted version's label and content
--                            hash, and the export joins the version text, so the
--                            exact terms accepted travel with the record.
-- community_id is on every acceptance (termination export).
-- No existing row changes.
-- ============================================================================
BEGIN;

-- ------------------------------------------------------------------ 1. versions
CREATE TABLE IF NOT EXISTS payment_terms_versions (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  version_label          text NOT NULL,
  body                   text NOT NULL,
  one_time_consent_text  text NOT NULL,
  autopay_consent_text   text NOT NULL,
  esign_consent_text     text NOT NULL,
  content_sha256         text NOT NULL,
  status                 text NOT NULL DEFAULT 'draft',
  effective_date         date,
  created_at             timestamptz NOT NULL DEFAULT now(),
  created_by             text NOT NULL,
  published_at           timestamptz,
  published_by           text,
  retired_at             timestamptz,
  retired_by             text,
  CONSTRAINT payment_terms_versions_label_check CHECK (length(btrim(version_label)) BETWEEN 1 AND 60),
  CONSTRAINT payment_terms_versions_body_check CHECK (length(btrim(body)) >= 200),
  CONSTRAINT payment_terms_versions_consent_check CHECK (length(btrim(one_time_consent_text)) >= 20 AND length(btrim(autopay_consent_text)) >= 20 AND length(btrim(esign_consent_text)) >= 20),
  CONSTRAINT payment_terms_versions_sha_check CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT payment_terms_versions_status_check CHECK (status IN ('draft', 'published', 'retired')),
  CONSTRAINT payment_terms_versions_published_shape CHECK (
    (status = 'draft' AND published_at IS NULL)
    OR (status = 'published' AND published_at IS NOT NULL AND published_by IS NOT NULL AND effective_date IS NOT NULL AND retired_at IS NULL)
    OR (status = 'retired' AND retired_at IS NOT NULL AND retired_by IS NOT NULL))
);
COMMENT ON TABLE payment_terms_versions IS 'workpaper: Bedrock Payment Terms versions (migration 646). Kept forever; text frozen once out of draft; one published at a time; published only through payment_terms_publish() from the owner route.';

CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_terms_versions_label ON payment_terms_versions (lower(btrim(version_label)));
CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_terms_versions_one_published ON payment_terms_versions ((true)) WHERE status = 'published';

CREATE OR REPLACE FUNCTION payment_terms_versions_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF TG_OP = 'DELETE' OR TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'payment_terms_versions are kept forever: retire a version instead' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status <> 'draft' AND (NEW.version_label IS DISTINCT FROM OLD.version_label OR NEW.body IS DISTINCT FROM OLD.body
      OR NEW.one_time_consent_text IS DISTINCT FROM OLD.one_time_consent_text OR NEW.autopay_consent_text IS DISTINCT FROM OLD.autopay_consent_text
      OR NEW.esign_consent_text IS DISTINCT FROM OLD.esign_consent_text OR NEW.content_sha256 IS DISTINCT FROM OLD.content_sha256
      OR NEW.effective_date IS DISTINCT FROM OLD.effective_date OR NEW.created_at IS DISTINCT FROM OLD.created_at
      OR NEW.created_by IS DISTINCT FROM OLD.created_by OR NEW.published_at IS DISTINCT FROM OLD.published_at
      OR NEW.published_by IS DISTINCT FROM OLD.published_by) THEN
    RAISE EXCEPTION 'payment terms version % is no longer a draft: its text cannot change; write a new version', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  IF NOT ((OLD.status = NEW.status) OR (OLD.status = 'draft' AND NEW.status IN ('published', 'retired')) OR (OLD.status = 'published' AND NEW.status = 'retired')) THEN
    RAISE EXCEPTION 'payment terms version % cannot go from % to %', OLD.id, OLD.status, NEW.status USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'retired' AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'payment terms version % is retired and cannot change', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_payment_terms_versions_guard ON payment_terms_versions;
CREATE TRIGGER trg_payment_terms_versions_guard BEFORE UPDATE OR DELETE ON payment_terms_versions
  FOR EACH ROW EXECUTE FUNCTION payment_terms_versions_guard();
DROP TRIGGER IF EXISTS trg_payment_terms_versions_no_truncate ON payment_terms_versions;
CREATE TRIGGER trg_payment_terms_versions_no_truncate BEFORE TRUNCATE ON payment_terms_versions
  FOR EACH STATEMENT EXECUTE FUNCTION payment_terms_versions_guard();
REVOKE ALL ON FUNCTION payment_terms_versions_guard() FROM PUBLIC, anon, authenticated;

-- Publish one draft: retire the current published version and publish the draft,
-- one transaction. -> jsonb { published, retired }.
CREATE OR REPLACE FUNCTION payment_terms_publish(p_id uuid, p_by text, p_effective date) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE d payment_terms_versions%ROWTYPE; old_id uuid;
BEGIN
  IF p_by IS NULL OR length(btrim(p_by)) = 0 THEN RAISE EXCEPTION 'publisher required' USING ERRCODE = 'check_violation'; END IF;
  IF p_effective IS NULL THEN RAISE EXCEPTION 'effective date required' USING ERRCODE = 'check_violation'; END IF;
  SELECT * INTO d FROM payment_terms_versions WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'payment terms version % not found', p_id USING ERRCODE = 'no_data_found'; END IF;
  IF d.status <> 'draft' THEN RAISE EXCEPTION 'payment terms version % is %, not a draft', p_id, d.status USING ERRCODE = 'check_violation'; END IF;
  SELECT id INTO old_id FROM payment_terms_versions WHERE status = 'published' FOR UPDATE;
  IF old_id IS NOT NULL THEN
    UPDATE payment_terms_versions SET status = 'retired', retired_at = now(), retired_by = p_by WHERE id = old_id;
  END IF;
  UPDATE payment_terms_versions SET effective_date = p_effective WHERE id = p_id;
  UPDATE payment_terms_versions SET status = 'published', published_at = now(), published_by = p_by WHERE id = p_id;
  RETURN jsonb_build_object('published', p_id, 'retired', old_id);
END $$;
REVOKE ALL ON FUNCTION payment_terms_publish(uuid, text, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION payment_terms_publish(uuid, text, date) TO service_role;

ALTER TABLE payment_terms_versions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON payment_terms_versions FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON payment_terms_versions TO service_role;

-- ------------------------------------------------------------------ 2. acceptances
CREATE TABLE IF NOT EXISTS payment_terms_acceptances (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind                 text NOT NULL,
  terms_version_id     uuid NOT NULL REFERENCES payment_terms_versions(id) ON DELETE RESTRICT,
  content_sha256       text NOT NULL,
  version_label        text NOT NULL,
  consent_text         text NOT NULL,
  esign_consent_text   text NOT NULL,
  community_id         uuid NOT NULL REFERENCES communities(id) ON DELETE RESTRICT,
  property_id          uuid NOT NULL REFERENCES properties(id) ON DELETE RESTRICT,
  tenure_id            uuid NOT NULL REFERENCES ownership_tenures(id) ON DELETE RESTRICT,
  contact_id           uuid,
  portal_user_id       uuid,
  payment_group_id     uuid,
  autopay_id           uuid REFERENCES assessment_autopay(id) ON DELETE RESTRICT,
  fee_snapshot         jsonb NOT NULL,
  accepted_at          timestamptz NOT NULL DEFAULT now(),
  ip_address           text,
  user_agent           text,
  recorded_by          text NOT NULL,
  CONSTRAINT payment_terms_acceptances_kind_check CHECK (kind IN ('one_time', 'autopay')),
  CONSTRAINT payment_terms_acceptances_link_check CHECK (
    (kind = 'one_time' AND payment_group_id IS NOT NULL AND autopay_id IS NULL)
    OR (kind = 'autopay' AND autopay_id IS NOT NULL)),
  CONSTRAINT payment_terms_acceptances_sha_check CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT payment_terms_acceptances_fee_check CHECK (jsonb_typeof(fee_snapshot) = 'object'),
  CONSTRAINT payment_terms_acceptances_text_check CHECK (length(btrim(consent_text)) > 0 AND length(btrim(esign_consent_text)) > 0),
  CONSTRAINT payment_terms_acceptances_recorded_by_check CHECK (length(btrim(recorded_by)) > 0)
);
COMMENT ON TABLE payment_terms_acceptances IS 'association_record: append-only homeowner acceptances of the Payment Terms (one-time payment or AutoPay enrollment), with the consent and E-SIGN wording shown and the fee snapshot (migration 646).';

CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_terms_acceptances_group ON payment_terms_acceptances (payment_group_id) WHERE kind = 'one_time';
CREATE INDEX IF NOT EXISTS idx_payment_terms_acceptances_property ON payment_terms_acceptances (property_id, accepted_at DESC);
CREATE INDEX IF NOT EXISTS idx_payment_terms_acceptances_version ON payment_terms_acceptances (terms_version_id);
CREATE INDEX IF NOT EXISTS idx_payment_terms_acceptances_community ON payment_terms_acceptances (community_id);
CREATE INDEX IF NOT EXISTS idx_payment_terms_acceptances_autopay ON payment_terms_acceptances (autopay_id) WHERE autopay_id IS NOT NULL;

-- The acceptance must match the version it names (hash and label), and only a
-- PUBLISHED version can be accepted.
CREATE OR REPLACE FUNCTION payment_terms_acceptances_check() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
DECLARE v payment_terms_versions%ROWTYPE;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'payment_terms_acceptances is append-only' USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO v FROM payment_terms_versions WHERE id = NEW.terms_version_id;
  IF NOT FOUND OR v.status <> 'published' THEN
    RAISE EXCEPTION 'only the published payment terms version can be accepted' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.content_sha256 <> v.content_sha256 OR NEW.version_label <> v.version_label OR NEW.esign_consent_text <> v.esign_consent_text
     OR NEW.consent_text <> (CASE NEW.kind WHEN 'one_time' THEN v.one_time_consent_text ELSE v.autopay_consent_text END) THEN
    RAISE EXCEPTION 'acceptance does not match payment terms version %', v.version_label USING ERRCODE = 'check_violation';
  END IF;
  NEW.accepted_at := now();
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_payment_terms_acceptances_check ON payment_terms_acceptances;
CREATE TRIGGER trg_payment_terms_acceptances_check BEFORE INSERT OR UPDATE OR DELETE ON payment_terms_acceptances
  FOR EACH ROW EXECUTE FUNCTION payment_terms_acceptances_check();
DROP TRIGGER IF EXISTS trg_payment_terms_acceptances_no_truncate ON payment_terms_acceptances;
CREATE TRIGGER trg_payment_terms_acceptances_no_truncate BEFORE TRUNCATE ON payment_terms_acceptances
  FOR EACH STATEMENT EXECUTE FUNCTION payment_terms_acceptances_check();
REVOKE ALL ON FUNCTION payment_terms_acceptances_check() FROM PUBLIC, anon, authenticated;

ALTER TABLE payment_terms_acceptances ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON payment_terms_acceptances FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON payment_terms_acceptances TO service_role;

COMMIT;
