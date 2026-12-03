-- ============================================================================
-- 646_payment_submission_date.sql  (Ed 2026-12-03)
-- ----------------------------------------------------------------------------
-- Record ownership: payments is association_record (the HOA's receivable ledger).
--
-- Ed: "Record the payment submission date and settlement date separately. Once a payment
-- successfully clears, use the original submission date as the effective payment date for
-- homeowner accounting and delinquency calculations."
--
-- Adds:
--   * payments.submitted_at: when the homeowner authorized the payment (the first Stripe event
--     that shows it: an ACH Checkout completed unpaid / payment_intent.processing, or the paid
--     event for a card). payments.settled_at (migration 469) stays the settlement time.
--   * payment_record_submitted(group, session, payment_intent, at): records it ONCE for the
--     payment's group (row-locked; a later event never moves it; a time in the future is refused).
--
-- How the two dates are used is in code (lib/payments/payment_store.postPayment): the owner-ledger
-- receipt is dated the submission date (Central), the GL entry the settlement date. Nothing is
-- credited before settlement (469 unchanged). No existing row changes: settled payments keep the
-- dates they were posted with (a backfill, if any, is reported first and done separately).
-- ============================================================================
BEGIN;

ALTER TABLE payments ADD COLUMN IF NOT EXISTS submitted_at timestamptz;
COMMENT ON COLUMN payments.submitted_at IS 'When the homeowner authorized the payment (migration 646). Once it settles, its Central date is the effective date on the owner ledger (209.0063 application, aging, interest); the GL follows settled_at.';

CREATE OR REPLACE FUNCTION payment_record_submitted(p_group uuid, p_session text, p_payment_intent text, p_submitted_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE anchor uuid; p payments%ROWTYPE;
BEGIN
  IF p_submitted_at IS NULL THEN RAISE EXCEPTION 'submission time required'; END IF;
  IF p_submitted_at > now() + interval '5 minutes' THEN RAISE EXCEPTION 'submission time % is in the future', p_submitted_at; END IF;
  anchor := payment_group_anchor(p_group, p_session);
  IF anchor IS NULL AND p_payment_intent IS NOT NULL THEN
    SELECT id INTO anchor FROM payments WHERE processor_payment_id = p_payment_intent AND fee_type = 'assessment'
       AND product_type = 'assessment_payment' ORDER BY created_at DESC LIMIT 1;
  END IF;
  IF anchor IS NULL THEN RETURN jsonb_build_object('action', 'unknown'); END IF;
  SELECT * INTO p FROM payments WHERE id = anchor FOR UPDATE;
  IF p.payment_group_id IS NULL THEN RETURN jsonb_build_object('action', 'legacy', 'payment_id', p.id); END IF;
  IF p.submitted_at IS NOT NULL THEN
    RETURN jsonb_build_object('action', 'done', 'payment_id', p.id, 'submitted_at', p.submitted_at);
  END IF;
  UPDATE payments SET submitted_at = p_submitted_at, updated_at = now()
   WHERE payment_group_id = p.payment_group_id AND submitted_at IS NULL;
  RETURN jsonb_build_object('action', 'recorded', 'payment_id', p.id, 'submitted_at', p_submitted_at);
END $$;

REVOKE ALL ON FUNCTION payment_record_submitted(uuid, text, text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION payment_record_submitted(uuid, text, text, timestamptz) TO service_role;

COMMIT;
