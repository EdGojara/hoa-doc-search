-- ============================================================================
-- 608_ap_fee_state_and_vendor_credits.sql  (2026-11-29)
-- ----------------------------------------------------------------------------
-- Two AP records, both structured so text never decides an accounting action.
--
-- 1) ap_invoices.convenience_fee_cents: the convenience fee a bill's total already
--    includes. The manual "add the fee" guard read the bill's notes for the words
--    "convenience fee", so a note saying "Convenience fee NOT applied" refused the
--    fee, and a note can be edited to pass. The guard now reads this column, or a
--    posted fee entry (source_reference convfee:<invoice id>). Rows that exist
--    before this migration stay NULL ("not tracked"): a person confirms, with the
--    evidence, before a fee is added to one of them. New rows default to 0; intake
--    and the AP engine write the amount when they fold a fee into the total. The
--    only backfill is from the posted fee entries themselves (structured): those
--    bills get the fee amount their convfee entries posted. No total changes.
--
-- 2) Vendor credits (credit memos) applied to a bill through the engine.
--    ap_vendor_credits: a credit the vendor gave the association (a credit memo or
--    a prior credit the vendor netted on a statement): vendor, amount, the account
--    the credit belongs to (never a control account), the vendor's reference, the
--    reason and the evidence, who recorded it. Append-only.
--    Applying it to a bill is an AP payment of method 'vendor_credit' naming the
--    credit (ap_payments.vendor_credit_id), posted through the engine in one
--    transaction (Dr AP naming the bill / Cr the credit's account; the bill's paid
--    amount moves with it), so gl_ap_reconcile_invoice and the payment void path
--    treat it like any other payment. The insert guard checks, in the database:
--    the credit is of the payment's community and vendor; the applications of a
--    credit never exceed it; the posting entry is posted, of the community, equal
--    to the amount, and credits the credit's account by exactly the amount. Its
--    credit and amount never change afterwards (it is voided, never edited).
--
-- Record ownership: association_record. Existing rows: only the convfee bills'
-- convenience_fee_cents is set; nothing else changes.
-- ============================================================================
BEGIN;

-- 1) the fee a bill's total includes -------------------------------------------------
ALTER TABLE ap_invoices ADD COLUMN IF NOT EXISTS convenience_fee_cents bigint;
ALTER TABLE ap_invoices ALTER COLUMN convenience_fee_cents SET DEFAULT 0;
ALTER TABLE ap_invoices DROP CONSTRAINT IF EXISTS ap_invoices_convenience_fee_cents_check;
ALTER TABLE ap_invoices ADD CONSTRAINT ap_invoices_convenience_fee_cents_check CHECK (convenience_fee_cents IS NULL OR convenience_fee_cents >= 0);
COMMENT ON COLUMN ap_invoices.convenience_fee_cents IS 'The convenience fee the bill total includes (0 = none). NULL = recorded before migration 608 (not tracked): a person confirms with evidence before a fee is added.';
UPDATE ap_invoices i SET convenience_fee_cents = f.fee
  FROM (SELECT substr(j.source_reference, 9)::uuid AS invoice_id, sum(j.total_debits_cents)::bigint AS fee
          FROM journal_entries j WHERE j.source_reference ~ '^convfee:[0-9a-f-]{36}$' AND j.status = 'posted'
         GROUP BY 1) f
 WHERE i.id = f.invoice_id AND i.convenience_fee_cents IS DISTINCT FROM f.fee;

-- 2) vendor credits ----------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ap_vendor_credits (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  community_id            uuid NOT NULL REFERENCES communities(id) ON DELETE RESTRICT,
  vendor_id               uuid NOT NULL REFERENCES vendors(id) ON DELETE RESTRICT,
  credit_reference        text NOT NULL CHECK (length(btrim(credit_reference)) > 0),
  credit_date             date NOT NULL,
  amount_cents            bigint NOT NULL CHECK (amount_cents > 0),
  credit_account_id       uuid NOT NULL REFERENCES chart_of_accounts(id) ON DELETE RESTRICT,
  reason                  text NOT NULL CHECK (length(btrim(reason)) >= 10),
  evidence                jsonb NOT NULL CHECK (jsonb_typeof(evidence) = 'object' AND evidence <> '{}'::jsonb),
  actor_name              text NOT NULL CHECK (length(btrim(actor_name)) > 0),
  actor_user_id           uuid,
  created_at              timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ap_vendor_credits_reference_unique ON ap_vendor_credits (community_id, vendor_id, credit_reference);

CREATE OR REPLACE FUNCTION ap_vendor_credits_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'ap_vendor_credits is append-only: a credit is never edited; void its applications instead'; END IF;
  IF NOT EXISTS (SELECT 1 FROM chart_of_accounts WHERE id = NEW.credit_account_id AND community_id = NEW.community_id) THEN
    RAISE EXCEPTION 'ap_vendor_credits: the credit account is not an account of community %', NEW.community_id;
  END IF;
  IF EXISTS (SELECT 1 FROM gl_control_accounts WHERE account_id = NEW.credit_account_id) THEN
    RAISE EXCEPTION 'ap_vendor_credits: a credit is never credited to a control account; name the account the credit belongs to';
  END IF;
  RETURN NEW;
END;
$fn$;
DROP TRIGGER IF EXISTS trg_ap_vendor_credits_guard ON ap_vendor_credits;
CREATE TRIGGER trg_ap_vendor_credits_guard BEFORE INSERT OR UPDATE OR DELETE ON ap_vendor_credits FOR EACH ROW EXECUTE FUNCTION ap_vendor_credits_guard();
ALTER TABLE ap_vendor_credits ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT ON ap_vendor_credits TO service_role;
COMMENT ON TABLE ap_vendor_credits IS 'association_record: a credit the vendor gave the association (credit memo or a prior credit netted on a statement), with the account it belongs to, reason, evidence and who recorded it. Applied to bills as ap_payments of method vendor_credit. Append-only. Migration 608.';

ALTER TABLE ap_payments ADD COLUMN IF NOT EXISTS vendor_credit_id uuid REFERENCES ap_vendor_credits(id) ON DELETE RESTRICT;
CREATE INDEX IF NOT EXISTS idx_ap_payments_vendor_credit ON ap_payments (vendor_credit_id) WHERE vendor_credit_id IS NOT NULL;
ALTER TABLE ap_payments DROP CONSTRAINT IF EXISTS ap_payments_payment_method_check;
ALTER TABLE ap_payments ADD CONSTRAINT ap_payments_payment_method_check CHECK (payment_method IN ('check', 'ach', 'wire', 'credit_card', 'cash', 'other', 'vendor_credit'));
ALTER TABLE ap_payments DROP CONSTRAINT IF EXISTS ap_payments_vendor_credit_check;
ALTER TABLE ap_payments ADD CONSTRAINT ap_payments_vendor_credit_check CHECK ((payment_method = 'vendor_credit') = (vendor_credit_id IS NOT NULL));

CREATE OR REPLACE FUNCTION ap_payments_vendor_credit_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE c ap_vendor_credits%ROWTYPE; used bigint; j record; moved bigint;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.payment_method = 'vendor_credit' AND (NEW.vendor_credit_id IS DISTINCT FROM OLD.vendor_credit_id OR NEW.amount_cents IS DISTINCT FROM OLD.amount_cents OR NEW.payment_method IS DISTINCT FROM OLD.payment_method) THEN
      RAISE EXCEPTION 'a vendor credit application is never edited; void it instead';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.payment_method IS DISTINCT FROM 'vendor_credit' THEN RETURN NEW; END IF;
  SELECT * INTO c FROM ap_vendor_credits WHERE id = NEW.vendor_credit_id;
  IF c.id IS NULL OR c.community_id IS DISTINCT FROM NEW.community_id OR c.vendor_id IS DISTINCT FROM NEW.vendor_id THEN
    RAISE EXCEPTION 'a vendor credit is applied only to a bill of the same community and vendor';
  END IF;
  IF coalesce(NEW.amount_cents, 0) <= 0 THEN RAISE EXCEPTION 'a vendor credit application has a positive amount'; END IF;
  SELECT coalesce(sum(amount_cents), 0) INTO used FROM ap_payments WHERE vendor_credit_id = c.id AND coalesce(status, '') <> 'voided';
  IF used + NEW.amount_cents > c.amount_cents THEN
    RAISE EXCEPTION 'vendor credit % has % cents left; % cents cannot be applied', c.credit_reference, c.amount_cents - used, NEW.amount_cents;
  END IF;
  SELECT id, community_id, status, total_debits_cents INTO j FROM journal_entries WHERE id = NEW.posting_journal_entry_id;
  IF j.id IS NULL OR j.community_id <> NEW.community_id OR j.status <> 'posted' OR j.total_debits_cents <> NEW.amount_cents THEN
    RAISE EXCEPTION 'a vendor credit application names its posted entry, equal to the amount';
  END IF;
  SELECT coalesce(sum(credit_cents - debit_cents), 0) INTO moved FROM journal_entry_lines WHERE journal_entry_id = j.id AND account_id = c.credit_account_id;
  IF moved <> NEW.amount_cents THEN RAISE EXCEPTION 'the entry does not credit the vendor credit''s account by the amount applied'; END IF;
  RETURN NEW;
END;
$fn$;
DROP TRIGGER IF EXISTS trg_ap_payments_vendor_credit_guard ON ap_payments;
CREATE TRIGGER trg_ap_payments_vendor_credit_guard BEFORE INSERT OR UPDATE ON ap_payments FOR EACH ROW EXECUTE FUNCTION ap_payments_vendor_credit_guard();

COMMIT;
