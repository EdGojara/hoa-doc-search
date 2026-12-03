-- ============================================================================
-- 645_disbursement_release_and_hold.sql  (Ed Gojara 2026-12-03)
-- ----------------------------------------------------------------------------
-- Ed, 12/3: "Implement the disbursement protections for Emma. The cleared-bank-draft exception remains authorized.
-- Emma can record a payment that has already cleared the bank, even if the invoice was on hold, provided the payment
-- is verified and cannot be duplicated. This does not authorize releasing funds or removing an existing hold on future
-- payments." ... "Preserve ... all cash disbursement controls."
--
-- 1. RELEASE IS ENFORCED IN THE DATABASE for an initiated payment (a check run or an outgoing ACH, payment_activity
--    'initiated', migration 622). Until now only the application refused an initiated payment on an unreleased bill.
--    A trigger on ap_payment_applications now refuses applying an initiated payment to a bill that has no RELEASE
--    record: an ap_invoice_approvals row with action 'released_for_payment' (the admin's release key), or a conversion
--    opening-AP clearance whose latest decision is 'cleared_for_payment' (504). approved_at alone is NOT a release:
--    approved and released are separate states (a manager's approval, or Emma approving a bill whose automatic draft
--    already cleared, never frees money). Recorded payments (money that already moved) are unaffected.
-- 2. THE HOLD IS KEPT. ap_invoices.payment_hold_kept_at: set when Emma records a verified cleared draft on a bill that
--    is ON HOLD (lib/authorization/ap_autodrafts, mode record_on_hold; the bill is never approved or released). If that
--    payment is ever voided, gl_ap_reconcile_invoice returns the bill to on_hold, never to awaiting_approval or approved.
--    The function is 622's, unchanged except that one branch.
--
-- 3. A VENDOR PAYMENT HOLD. ap_vendor_payment_holds: an open hold on one vendor in one association (a suspected duplicate
--    charge under investigation, e.g. NRG Business at Still Creek Ranch, 12/3). While it is open the database refuses
--    any new payment row for that vendor there, initiated or recorded (a check, an ACH, a recorded draft, a manual
--    mark-paid). A person releases it (released_at, released_by, release_reason); rows are never deleted.
--
-- Record ownership: association_record (ap_invoices, ap_payment_applications, ap_vendor_payment_holds). No rows change.
-- ============================================================================
BEGIN;

-- ------------------------------------------------------------------ 1. the hold is kept
ALTER TABLE ap_invoices ADD COLUMN IF NOT EXISTS payment_hold_kept_at timestamptz;
COMMENT ON COLUMN ap_invoices.payment_hold_kept_at IS 'Set when a verified, cleared automatic draft was recorded on this bill while it was ON HOLD (Ed 2026-12-03). The bill was not approved or released; a void of that payment returns it to on_hold. Migration 645.';

-- ------------------------------------------------------------------ 1b. a void of a payment recorded on hold returns the bill to on_hold
CREATE OR REPLACE FUNCTION gl_ap_reconcile_invoice(p_invoice uuid, p_void boolean DEFAULT false, p_reason text DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE i ap_invoices%ROWTYPE; paid bigint; je_status text; je_source text; st text; was_approved boolean;
BEGIN
  SELECT * INTO i FROM ap_invoices WHERE id = p_invoice FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'AP invoice % not found', p_invoice USING ERRCODE = 'check_violation'; END IF;
  SELECT coalesce(sum(a.applied_cents), 0) INTO paid FROM ap_payment_applications a JOIN ap_payments p ON p.id = a.payment_id
   WHERE a.invoice_id = i.id AND coalesce(p.status, '') <> 'voided';
  SELECT status, source_module INTO je_status, je_source FROM journal_entries WHERE id = i.posting_journal_entry_id;
  IF p_void THEN
    IF paid > 0 THEN RAISE EXCEPTION 'AP invoice % has % cents paid; void the payment first', i.id, paid USING ERRCODE = 'check_violation'; END IF;
    IF i.posting_journal_entry_id IS NOT NULL AND je_status IS DISTINCT FROM 'voided' THEN RAISE EXCEPTION 'AP invoice %: void its accrual first', i.id USING ERRCODE = 'check_violation'; END IF;
    st := 'voided';
  ELSIF i.status = 'voided' AND je_status IS DISTINCT FROM 'posted' THEN st := 'voided';   -- a voided invoice stays voided unless a live posting replaced its accrual
  ELSIF paid >= i.total_cents AND i.total_cents > 0 THEN st := 'paid';
  ELSIF paid > 0 THEN st := 'partially_paid';
  ELSIF i.status IN ('paid', 'partially_paid') THEN
    -- Reopened by a payment void: back to the approval state the bill actually had (migration 622). Never 'approved'
    -- without an approval: a void is not a retroactive approval.
    was_approved := i.approved_at IS NOT NULL OR i.approved_by_user_id IS NOT NULL
      OR EXISTS (SELECT 1 FROM ap_invoice_approvals x WHERE x.invoice_id = i.id AND x.action = 'released_for_payment');
    -- 645: a bill that was ON HOLD when its cleared draft was recorded goes back on hold (the hold is kept).
    st := CASE WHEN i.payment_hold_kept_at IS NOT NULL THEN 'on_hold' WHEN was_approved THEN 'approved' WHEN je_source = 'opening_entry' THEN 'conversion_review' ELSE 'awaiting_approval' END;
  ELSE st := i.status;
  END IF;
  PERFORM set_config('trusted.gl_subledger_writer', 'on', true);
  UPDATE ap_invoices SET amount_paid_cents = paid, status = st,
         paid_at = CASE WHEN st = 'paid' THEN coalesce(paid_at, now()) ELSE NULL END,
         voided_at = CASE WHEN st = 'voided' THEN coalesce(voided_at, now()) ELSE NULL END,
         voided_reason = CASE WHEN st = 'voided' THEN coalesce(nullif(p_reason, ''), voided_reason) ELSE NULL END
   WHERE id = i.id;
  PERFORM set_config('trusted.gl_subledger_writer', 'off', true);
  RETURN jsonb_build_object('invoice_id', i.id, 'amount_paid_cents', paid, 'status', st);
END $fn$;
REVOKE ALL ON FUNCTION gl_ap_reconcile_invoice(uuid, boolean, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION gl_ap_reconcile_invoice(uuid, boolean, text) TO service_role;


-- ------------------------------------------------------------------ 2. release enforced for initiated payments
CREATE OR REPLACE FUNCTION ap_payment_applications_release_check() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE act text; released boolean;
BEGIN
  SELECT payment_activity INTO act FROM ap_payments WHERE id = NEW.payment_id;
  IF act IS DISTINCT FROM 'initiated' THEN RETURN NEW; END IF;
  released := EXISTS (SELECT 1 FROM ap_invoice_approvals x WHERE x.invoice_id = NEW.invoice_id AND x.action = 'released_for_payment')
    OR coalesce((SELECT c.decision = 'cleared_for_payment' FROM opening_ap_payment_clearances c WHERE c.invoice_id = NEW.invoice_id ORDER BY c.created_at DESC LIMIT 1), false);
  IF NOT released THEN
    RAISE EXCEPTION 'bill_not_released: AP invoice % has no release for payment (released_for_payment or an opening-AP clearance); a check or outgoing ACH is initiated only for a released bill, and an approval is not a release', NEW.invoice_id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $fn$;
REVOKE ALL ON FUNCTION ap_payment_applications_release_check() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_ap_payment_applications_release_check ON ap_payment_applications;
CREATE TRIGGER trg_ap_payment_applications_release_check BEFORE INSERT OR UPDATE OF invoice_id, payment_id ON ap_payment_applications
  FOR EACH ROW EXECUTE FUNCTION ap_payment_applications_release_check();

-- ------------------------------------------------------------------ 3. vendor payment holds
CREATE TABLE IF NOT EXISTS ap_vendor_payment_holds (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  community_id    uuid NOT NULL REFERENCES communities(id) ON DELETE RESTRICT,
  vendor_id       uuid NOT NULL REFERENCES vendors(id) ON DELETE RESTRICT,
  reason          text NOT NULL CHECK (length(btrim(reason)) >= 10),
  evidence        jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(evidence) = 'object'),
  opened_by       text NOT NULL CHECK (length(btrim(opened_by)) > 0),
  opened_at       timestamptz NOT NULL DEFAULT now(),
  released_at     timestamptz,
  released_by     text,
  release_reason  text,
  CONSTRAINT ap_vendor_payment_holds_release_shape CHECK (released_at IS NULL OR (length(btrim(coalesce(released_by, ''))) > 0 AND length(btrim(coalesce(release_reason, ''))) >= 10))
);
CREATE INDEX IF NOT EXISTS idx_ap_vendor_payment_holds_open ON ap_vendor_payment_holds (community_id, vendor_id) WHERE released_at IS NULL;
COMMENT ON TABLE ap_vendor_payment_holds IS 'association_record: a payment hold on one vendor in one association. While open, no payment row (initiated or recorded) is accepted for that vendor there. Released by a person, never deleted. Migration 645.';
ALTER TABLE ap_vendor_payment_holds ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ap_vendor_payment_holds FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON ap_vendor_payment_holds TO service_role;

CREATE OR REPLACE FUNCTION ap_vendor_payment_holds_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'a vendor payment hold is never deleted; release it' USING ERRCODE = 'check_violation'; END IF;
  IF (NEW.id, NEW.community_id, NEW.vendor_id, NEW.reason, NEW.evidence, NEW.opened_by, NEW.opened_at) IS DISTINCT FROM (OLD.id, OLD.community_id, OLD.vendor_id, OLD.reason, OLD.evidence, OLD.opened_by, OLD.opened_at)
     OR OLD.released_at IS NOT NULL THEN
    RAISE EXCEPTION 'a vendor payment hold changes only by being released, once' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $fn$;
DROP TRIGGER IF EXISTS trg_ap_vendor_payment_holds_guard ON ap_vendor_payment_holds;
CREATE TRIGGER trg_ap_vendor_payment_holds_guard BEFORE UPDATE OR DELETE ON ap_vendor_payment_holds FOR EACH ROW EXECUTE FUNCTION ap_vendor_payment_holds_guard();

CREATE OR REPLACE FUNCTION ap_payments_vendor_hold_check() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE h ap_vendor_payment_holds%ROWTYPE;
BEGIN
  IF NEW.vendor_id IS NULL THEN RETURN NEW; END IF;
  SELECT * INTO h FROM ap_vendor_payment_holds WHERE community_id = NEW.community_id AND vendor_id = NEW.vendor_id AND released_at IS NULL ORDER BY opened_at LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'vendor_payment_hold: payments to this vendor in this association are on hold (%): %', h.id, h.reason USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $fn$;
REVOKE ALL ON FUNCTION ap_payments_vendor_hold_check() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_ap_payments_vendor_hold_check ON ap_payments;
CREATE TRIGGER trg_ap_payments_vendor_hold_check BEFORE INSERT ON ap_payments FOR EACH ROW EXECUTE FUNCTION ap_payments_vendor_hold_check();

COMMIT;
