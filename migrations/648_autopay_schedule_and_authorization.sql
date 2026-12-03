-- ============================================================================
-- 648 — AutoPay: chosen schedule, authorization copy, renewed authorization,
--       Nacha reinitiation limits, cancellation record and homeowner notices.
-- ----------------------------------------------------------------------------
-- Record ownership: association_record (same as 383/573). The enrollment is the
-- homeowner's standing authorization; every field added here is part of the
-- evidence of what they authorized, what they were told, and when they stopped it.
--
-- Ed 2026-12-03: every AutoPay commitment in the draft Payment Terms must be true
-- in the platform (2.2, 2.3, 4.5, 4.6, 5.2, 5.3, 5.4, 8.3, 9.1-9.5, 11.1, 11.2 and
-- the recurring sentence of the Payment Consent). AutoPay stays OFF
-- (AUTOPAY_CHARGES_ENABLED); this changes no balance, ledger or payment row.
--
-- assessment_autopay gains:
--   frequency 'semi_annual'          (the four frequencies the homeowner may choose)
--   charge_day_mode, anchor_month    'day_of_month' (day_of_month 1-28) or 'due_date';
--                                    quarterly/semi-annual/annual repeat from anchor_month
--   recurring_authorization_text     the separate recurring authorization the homeowner checked
--   authorized_fee_schedule_hash,    the fee schedule they authorized (hash + the normalized
--   authorized_fee_config            config, so a charge during a change-notice window never
--                                    costs more than what they authorized)
--   authorization_record             the copy of the authorization (terms 5.2), emailed and
--                                    shown in the portal
--   reauth_required_at, reauth_deadline, reauth_reason
--                                    terms or fees changed: notice sent, 21 days (11.1), then
--                                    charges pause until the homeowner accepts again (11.2)
--   last_charge_group_id             links a returned ACH debit back to this enrollment
--   ach_retry_of_date, ach_retry_amount_cents, ach_retry_fee_cents, ach_reinitiations,
--   last_return_code                 Nacha: R01/R09 only, at most twice, within 180 days,
--                                    same amount, each with its own 10-day notice (8.3)
--   cancel_request_received_at, cancel_channel, cancel_recorded_by, cancellation_confirmed_at
--                                    who asked to stop, how, when it was received (the
--                                    3-business-day rule, 5.4 / 9.1) and the confirmation (9.3)
--
-- assessment_autopay_notices: one row per homeowner email about an enrollment, unique per
-- (enrollment, dedupe key), so a re-run never sends twice and every notice is provable.
--
-- Production has one assessment_autopay row (the Drama Creek demo sandbox, verified
-- 2026-12-03). It has no fee-schedule hash, so it will be asked to authorize again: correct.
-- ============================================================================
BEGIN;

ALTER TABLE assessment_autopay DROP CONSTRAINT IF EXISTS assessment_autopay_frequency_check;
ALTER TABLE assessment_autopay ADD CONSTRAINT assessment_autopay_frequency_check
  CHECK (frequency IN ('on_due_date', 'monthly', 'quarterly', 'semi_annual', 'annually'));

ALTER TABLE assessment_autopay
  ADD COLUMN IF NOT EXISTS charge_day_mode TEXT CHECK (charge_day_mode IS NULL OR charge_day_mode IN ('day_of_month', 'due_date')),
  ADD COLUMN IF NOT EXISTS anchor_month SMALLINT CHECK (anchor_month IS NULL OR anchor_month BETWEEN 1 AND 12),
  ADD COLUMN IF NOT EXISTS recurring_authorization_text TEXT,
  ADD COLUMN IF NOT EXISTS authorized_fee_schedule_hash TEXT,
  ADD COLUMN IF NOT EXISTS authorized_fee_config JSONB,
  ADD COLUMN IF NOT EXISTS authorization_record JSONB,
  ADD COLUMN IF NOT EXISTS reauth_required_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reauth_deadline DATE,
  ADD COLUMN IF NOT EXISTS reauth_reason TEXT,
  ADD COLUMN IF NOT EXISTS last_charge_group_id UUID,
  ADD COLUMN IF NOT EXISTS ach_retry_of_date DATE,
  ADD COLUMN IF NOT EXISTS ach_retry_amount_cents INTEGER CHECK (ach_retry_amount_cents IS NULL OR ach_retry_amount_cents > 0),
  ADD COLUMN IF NOT EXISTS ach_retry_fee_cents INTEGER CHECK (ach_retry_fee_cents IS NULL OR ach_retry_fee_cents >= 0),
  ADD COLUMN IF NOT EXISTS ach_reinitiations SMALLINT NOT NULL DEFAULT 0 CHECK (ach_reinitiations BETWEEN 0 AND 2),
  ADD COLUMN IF NOT EXISTS last_return_code TEXT,
  ADD COLUMN IF NOT EXISTS cancel_request_received_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cancel_channel TEXT CHECK (cancel_channel IS NULL OR cancel_channel IN ('portal', 'email', 'phone', 'mail', 'in_person', 'system', 'ownership_transfer')),
  ADD COLUMN IF NOT EXISTS cancel_recorded_by TEXT,
  ADD COLUMN IF NOT EXISTS cancellation_confirmed_at TIMESTAMPTZ;

COMMENT ON COLUMN assessment_autopay.authorization_record IS
  'Terms 5.2: the copy of the recurring authorization (payer, property, method last 4, frequency, date, amount method, maximum, fee schedule, terms version, how to cancel, timestamp). Emailed at enrollment and shown in the portal.';
COMMENT ON COLUMN assessment_autopay.reauth_deadline IS
  'Terms 11.1/11.2: terms or fees changed after this authorization. Until this date charges continue on the authorized terms (never a higher fee); from it, charges pause until the homeowner accepts again.';
COMMENT ON COLUMN assessment_autopay.ach_reinitiations IS
  'Nacha: times the returned entry (ach_retry_of_date) has been presented again. R01/R09 only, at most 2, within 180 days.';
COMMENT ON COLUMN assessment_autopay.cancel_request_received_at IS
  'When the cancellation request was received (portal: the click; email or phone: as recorded by staff). Compared with the next payment date for the 3-business-day rule.';

CREATE INDEX IF NOT EXISTS assessment_autopay_last_group_idx
  ON assessment_autopay (last_charge_group_id) WHERE last_charge_group_id IS NOT NULL;

ALTER TABLE assessment_autopay_runs DROP CONSTRAINT IF EXISTS assessment_autopay_runs_outcome_check;
ALTER TABLE assessment_autopay_runs ADD CONSTRAINT assessment_autopay_runs_outcome_check
  CHECK (outcome IN ('noticed', 'charged', 'failed', 'skipped_zero_balance',
                     'skipped_over_cap', 'skipped_no_notice', 'skipped_paused',
                     'skipped_not_payable', 'skipped_fee_changed', 'skipped_in_flight',
                     'skipped_reauthorization', 'returned', 'retry_scheduled', 'settled',
                     'refunded', 'charged_back', 'cancelled', 'authorized'));

CREATE TABLE IF NOT EXISTS assessment_autopay_notices (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  autopay_id    UUID NOT NULL REFERENCES assessment_autopay(id) ON DELETE RESTRICT,
  kind          TEXT NOT NULL CHECK (kind IN ('authorization_copy', 'advance_notice', 'cancellation_confirmation',
                  'payment_failed', 'payment_returned', 'refund', 'suspended', 'paused_over_cap', 'skipped',
                  'ownership_terminated', 'reauthorization_required')),
  dedupe_key    TEXT NOT NULL,
  to_email      TEXT,
  subject       TEXT,
  status        TEXT NOT NULL DEFAULT 'claimed' CHECK (status IN ('claimed', 'sent', 'failed', 'skipped')),
  message_id    TEXT,
  error         TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at       TIMESTAMPTZ,
  UNIQUE (autopay_id, dedupe_key)
);
CREATE INDEX IF NOT EXISTS assessment_autopay_notices_kind_idx ON assessment_autopay_notices (kind, created_at DESC);

ALTER TABLE assessment_autopay_notices ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON assessment_autopay_notices FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON assessment_autopay_notices TO service_role;

COMMENT ON TABLE assessment_autopay_notices IS
  'association_record: every homeowner email about an AutoPay enrollment (authorization copy, advance notice, cancellation, failure, return, refund, suspension, pause, skip, ownership termination, renewed authorization). One per (enrollment, dedupe_key).';

COMMIT;
