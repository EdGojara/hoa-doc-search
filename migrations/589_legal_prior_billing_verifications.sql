-- 589: Legal Review prior billing verification (Ed 2026-11-28)
--
-- Before Legal Review bills an attorney invoice back to a homeowner, the shared
-- detector (lib/legal/prior_billing.js) checks whether the invoice was already
-- billed to that homeowner: a live Legal Review posting of the same invoice
-- number, a ledger charge carrying the number, legacy (pre-conversion) history
-- for the account, the conversion's stored source history, or an invoice dated
-- on or before the conversion cutoff. Any of those (or a detector error, or
-- legacy history that is unavailable for a pre-cutoff invoice) means the owner
-- must confirm, with a reason, before the charge posts. Verification, never a
-- block.
--
-- This table records each confirmation: who, when, the reason, the detector's
-- reasons and an evidence snapshot with its fingerprint (the server refuses a
-- confirmation whose fingerprint does not match the evidence it just computed).
-- Append-only: a confirmation is never edited or deleted.
--
-- Before this migration is applied, the code degrades safely: an invoice that
-- needs verification gets 409 (nothing posts) because the confirmation cannot
-- be recorded; an invoice with no prior billing evidence posts as before.
--
-- RECORD OWNERSHIP: association_record. It is the support for a charge on the
-- association's homeowner ledger (the reviewer's basis for billing the owner).
--
-- Changes no existing row.

BEGIN;

CREATE TABLE IF NOT EXISTS legal_prior_billing_verifications (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  community_id          uuid NOT NULL REFERENCES communities(id) ON DELETE RESTRICT,
  ap_invoice_id         uuid NOT NULL REFERENCES ap_invoices(id) ON DELETE RESTRICT,
  review_id             uuid NOT NULL REFERENCES legal_invoice_reviews(id) ON DELETE RESTRICT,
  review_revision       integer NOT NULL,
  property_ids          uuid[] NOT NULL DEFAULT '{}',
  invoice_number        text,
  invoice_date          date,
  detector_status       text NOT NULL CHECK (detector_status IN ('verify', 'error')),
  reasons               jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(reasons) = 'array'),
  evidence              jsonb NOT NULL CHECK (jsonb_typeof(evidence) = 'object'),
  evidence_fingerprint  text NOT NULL CHECK (evidence_fingerprint ~ '^[0-9a-f]{64}$'),
  confirmed_by          text NOT NULL CHECK (length(btrim(confirmed_by)) > 0),
  confirmed_by_user_id  uuid,
  confirmed_at          timestamptz NOT NULL DEFAULT now(),
  reason                text NOT NULL CHECK (length(btrim(reason)) >= 10)
);
COMMENT ON TABLE legal_prior_billing_verifications IS 'association_record: the reviewer confirmation that an attorney invoice flagged by the prior billing check (lib/legal/prior_billing.js) is not a repeat charge: who, when, the reason, the detector reasons and an evidence snapshot with its fingerprint. Append-only.';

CREATE INDEX IF NOT EXISTS idx_legal_prior_billing_verifications_invoice
  ON legal_prior_billing_verifications (ap_invoice_id, review_revision);
CREATE INDEX IF NOT EXISTS idx_legal_prior_billing_verifications_review
  ON legal_prior_billing_verifications (review_id);
CREATE INDEX IF NOT EXISTS idx_legal_prior_billing_verifications_community
  ON legal_prior_billing_verifications (community_id);

CREATE OR REPLACE FUNCTION legal_prior_billing_verifications_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  RAISE EXCEPTION 'prior billing confirmations are permanent' USING ERRCODE = 'check_violation';
END;
$fn$;
DROP TRIGGER IF EXISTS trg_legal_prior_billing_verifications_guard ON legal_prior_billing_verifications;
CREATE TRIGGER trg_legal_prior_billing_verifications_guard BEFORE UPDATE OR DELETE ON legal_prior_billing_verifications
  FOR EACH ROW EXECUTE FUNCTION legal_prior_billing_verifications_guard();

ALTER TABLE legal_prior_billing_verifications ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON legal_prior_billing_verifications FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON legal_prior_billing_verifications TO service_role;
REVOKE ALL ON FUNCTION legal_prior_billing_verifications_guard() FROM PUBLIC, anon, authenticated;

COMMIT;
