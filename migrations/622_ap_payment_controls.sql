-- ============================================================================
-- 622_ap_payment_controls.sql  (Ed 2026-12-01)
-- ----------------------------------------------------------------------------
-- Payment controls across every association, on the existing AP rail (ap_payments, ap_engine.recordPayment,
-- gl_post_entry). No parallel payment system. Ed: "Every payment record must identify the authenticated person,
-- AI teammate or automated process responsible for recording it, along with the recording timestamp, actual
-- payment date, payment method, bank account and supporting evidence."
--
-- Three activities, kept separate:
--   (a) authorizing a purchase  = the bill's approval / release (ap_invoices.approved_at, ap_invoice_approvals);
--   (b) initiating a payment    = a check run or an outgoing ACH (payment_activity 'initiated'): only for a bill
--                                 that was released for payment (enforced in ap_engine.recordPayment);
--   (c) recording a payment that already happened = card, automatic draft, paid outside the system
--                                 (payment_activity 'recorded'): allowed on an unapproved bill, but it needs the
--                                 actor, the actual payment date (never in the future), the bank account and
--                                 evidence; an unapproved bill is flagged (recorded_on_unapproved_bill) and its
--                                 approval fields are never touched.
--
-- 1. ap_payments gains: actor_kind, actor_id, actor_name (who recorded it), recorded_at (server time, set by the
--    database on insert), payment_activity, recorded_via, the evidence (bank_transaction_id, receipt_document_id,
--    confirmation_ref; check_number already exists) and recorded_on_unapproved_bill.
--    Historical rows: actor_kind 'unrecorded_pre_control', actor_name 'unrecorded (pre-control)', payment_activity
--    'pre_control', recorded_at = created_at. No historical payment is attributed to anyone. Only these new columns
--    are written (the updated_at trigger is suspended for the marking so the existing columns stay as they are).
-- 2. trg_ap_payments_payment_control (BEFORE INSERT OR UPDATE): a new payment must name its actor and activity;
--    recorded_at is the database clock; a payment dated in the future (Central time) is refused; a recorded or
--    initiated payment names its bank account; a recorded payment names its evidence. The posting engine's own
--    inserts (vendor credits 608, attached pre-engine payments 610; trusted.gl_subledger_writer on) are stamped
--    'automation' / engine:<path> when the caller did not name an actor, and the application then names the person.
--    Once set, the actor is never changed (except replacing that engine stamp), and no new row may claim
--    'pre_control'. A writer that names neither actor nor activity (application code released before this
--    migration) is stamped actor_kind 'unattributed' and reported by close control AP-06 rather than refused, so
--    the order in which the code and this migration go live can never strand a posted entry.
-- 3. ap_invoices gains autodraft_scheduled_date / _by / _at: a scheduled automatic draft. Scheduling posts nothing
--    (no cash, no AP); the payment is recorded when the bank line shows the draft cleared, or on/after the draft
--    date with evidence.
-- 4. gl_ap_reconcile_invoice (604) no longer reopens a bill to 'approved' when its payment is voided unless the
--    bill was actually approved (approved_at / approved_by_user_id, or a released_for_payment approval record).
--    Otherwise it returns to 'conversion_review' (an opening-entry bill) or 'awaiting_approval'. A void is never a
--    retroactive approval.
-- 5. gl_ap_restore_unapproved_status(p_invoice, p_actor, p_reason, p_evidence, p_dry_run): repairs a bill the old
--    function already flipped. Posts nothing; writes ap_invoice_status_repairs (append-only). Refused unless the
--    bill is status 'approved' with approved_at and approved_by_user_id null, no approval record (approved,
--    released_for_payment), nothing paid, no live payment, and at least one VOIDED payment applied to it (the
--    trace of the defect). Dry run by default.
--
-- Record ownership: association_record (ap_payments, ap_invoices, ap_invoice_status_repairs).
-- ============================================================================
BEGIN;

-- ------------------------------------------------------------------ 1. ap_payments: actor, activity, evidence
ALTER TABLE ap_payments ADD COLUMN IF NOT EXISTS actor_kind text CHECK (actor_kind IN ('staff', 'ai_teammate', 'automation', 'unrecorded_pre_control', 'unattributed'));
ALTER TABLE ap_payments ADD COLUMN IF NOT EXISTS actor_id text;
ALTER TABLE ap_payments ADD COLUMN IF NOT EXISTS actor_name text;
ALTER TABLE ap_payments ADD COLUMN IF NOT EXISTS recorded_at timestamptz;
ALTER TABLE ap_payments ADD COLUMN IF NOT EXISTS payment_activity text CHECK (payment_activity IN ('initiated', 'recorded', 'vendor_credit', 'attached_existing', 'pre_control', 'unattributed'));
ALTER TABLE ap_payments ADD COLUMN IF NOT EXISTS recorded_via text;
ALTER TABLE ap_payments ADD COLUMN IF NOT EXISTS bank_transaction_id uuid;
ALTER TABLE ap_payments ADD COLUMN IF NOT EXISTS receipt_document_id uuid;
ALTER TABLE ap_payments ADD COLUMN IF NOT EXISTS confirmation_ref text;
ALTER TABLE ap_payments ADD COLUMN IF NOT EXISTS recorded_on_unapproved_bill boolean;

ALTER TABLE ap_payments DROP CONSTRAINT IF EXISTS ap_payments_actor_named;
ALTER TABLE ap_payments ADD CONSTRAINT ap_payments_actor_named CHECK (
  actor_kind IS NULL OR actor_kind IN ('unrecorded_pre_control', 'unattributed')
  OR (length(btrim(coalesce(actor_id, ''))) > 0
      AND (actor_kind <> 'staff' OR actor_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
      AND (actor_kind <> 'ai_teammate' OR actor_id ~ '^ai-team:[a-z][a-z0-9_-]*$')));

CREATE INDEX IF NOT EXISTS idx_ap_payments_bank_transaction ON ap_payments (bank_transaction_id) WHERE bank_transaction_id IS NOT NULL;

COMMENT ON COLUMN ap_payments.actor_kind IS 'Who recorded the payment: staff (actor_id = user id), ai_teammate (ai-team:<name>), automation (check-run, autodraft-sweep, engine:<path>), or unrecorded_pre_control for payments recorded before migration 622 (never attributed after the fact).';
COMMENT ON COLUMN ap_payments.recorded_at IS 'When the payment was recorded (database clock on insert). payment_date is when the money actually moved.';
COMMENT ON COLUMN ap_payments.payment_activity IS 'initiated (check run / outgoing ACH, requires a released bill) | recorded (a payment that already happened: card, draft, paid outside the system) | vendor_credit | attached_existing | pre_control.';
COMMENT ON COLUMN ap_payments.recorded_on_unapproved_bill IS 'True when a payment that already happened was recorded on a bill nobody had approved: escalated (close control AP-06), never approved retroactively.';

-- Mark the existing payments as recorded before this control. Only the new columns are written.
ALTER TABLE ap_payments DISABLE TRIGGER trg_ap_payments_updated_at;
UPDATE ap_payments SET actor_kind = 'unrecorded_pre_control', actor_name = 'unrecorded (pre-control)', payment_activity = 'pre_control', recorded_at = created_at
 WHERE actor_kind IS NULL;
ALTER TABLE ap_payments ENABLE TRIGGER trg_ap_payments_updated_at;

-- ------------------------------------------------------------------ 2. the payment control trigger
CREATE OR REPLACE FUNCTION ap_payments_payment_control() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE today date := (now() AT TIME ZONE 'America/Chicago')::date;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.actor_kind IS NOT NULL AND coalesce(OLD.actor_id, '') NOT LIKE 'engine:%'
       AND (NEW.actor_kind, NEW.actor_id, NEW.actor_name, NEW.recorded_at) IS DISTINCT FROM (OLD.actor_kind, OLD.actor_id, OLD.actor_name, OLD.recorded_at) THEN
      RAISE EXCEPTION 'payment_actor_immutable: who recorded a payment, and when, is never changed' USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.actor_kind IS NOT NULL AND NEW.actor_kind = 'unrecorded_pre_control' AND OLD.actor_kind <> 'unrecorded_pre_control' THEN
      RAISE EXCEPTION 'payment_actor_immutable: a recorded actor is never replaced by pre-control' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  NEW.recorded_at := now();
  IF NEW.actor_kind IN ('unrecorded_pre_control', 'unattributed') OR NEW.payment_activity IN ('pre_control', 'unattributed') THEN
    RAISE EXCEPTION 'payment_actor_required: pre-control and unattributed are set only by the database, never claimed by a writer' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.actor_kind IS NULL THEN
    IF current_setting('trusted.gl_subledger_writer', true) = 'on' THEN
      -- the posting engine's own inserts; the application names the person right after (engine stamp is replaceable)
      NEW.actor_kind := 'automation';
      NEW.actor_id := 'engine:' || CASE WHEN NEW.payment_method = 'vendor_credit' THEN 'vendor-credit' ELSE 'attach-existing' END;
      NEW.actor_name := coalesce(NEW.actor_name, 'posting engine');
      NEW.payment_activity := coalesce(NEW.payment_activity, CASE WHEN NEW.payment_method = 'vendor_credit' THEN 'vendor_credit' ELSE 'attached_existing' END);
    ELSIF NEW.payment_activity IS NULL THEN
      -- A writer that predates this control (the application code released before 622 was applied): stamped
      -- 'unattributed' and reported by close control AP-06. It is never refused here, because that code posts the
      -- journal entry before it inserts the payment, and a refusal would strand the entry. Control-aware code names
      -- its actor and activity and is held to every rule below.
      NEW.actor_kind := 'unattributed'; NEW.actor_name := 'unattributed (the writer named no actor)'; NEW.payment_activity := 'unattributed';
      RETURN NEW;
    ELSE
      RAISE EXCEPTION 'payment_actor_required: a payment names the staff member, AI teammate or automated process recording it' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NEW.payment_activity IS NULL THEN
    RAISE EXCEPTION 'payment_activity_required: initiated (check run / outgoing ACH) or recorded (a payment that already happened)' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.payment_date > today THEN
    RAISE EXCEPTION 'future_payment_date: % is after today (%); a payment is recorded when it happens', NEW.payment_date, today USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.payment_activity IN ('initiated', 'recorded') AND NEW.bank_account_id IS NULL THEN
    RAISE EXCEPTION 'bank_account_required: name the bank account the payment left' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.payment_activity = 'recorded' AND NEW.bank_transaction_id IS NULL AND NEW.receipt_document_id IS NULL
     AND coalesce(btrim(NEW.confirmation_ref), '') = '' AND coalesce(btrim(NEW.check_number), '') = '' THEN
    RAISE EXCEPTION 'payment_evidence_required: a bank line, receipt, confirmation number or check number' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $fn$;
DROP TRIGGER IF EXISTS trg_ap_payments_payment_control ON ap_payments;
CREATE TRIGGER trg_ap_payments_payment_control BEFORE INSERT OR UPDATE ON ap_payments FOR EACH ROW EXECUTE FUNCTION ap_payments_payment_control();

-- ------------------------------------------------------------------ 3. scheduled automatic drafts (no GL effect)
ALTER TABLE ap_invoices ADD COLUMN IF NOT EXISTS autodraft_scheduled_date date;
ALTER TABLE ap_invoices ADD COLUMN IF NOT EXISTS autodraft_scheduled_by text;
ALTER TABLE ap_invoices ADD COLUMN IF NOT EXISTS autodraft_scheduled_at timestamptz;
COMMENT ON COLUMN ap_invoices.autodraft_scheduled_date IS 'The date the vendor will draft this bill. Scheduled only: no cash or AP effect until the draft is recorded from its bank line (or on/after this date with evidence). Migration 622.';

-- ------------------------------------------------------------------ 4. a payment void never approves a bill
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
    st := CASE WHEN was_approved THEN 'approved' WHEN je_source = 'opening_entry' THEN 'conversion_review' ELSE 'awaiting_approval' END;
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

-- ------------------------------------------------------------------ 5. repair bills the old function flipped
CREATE TABLE IF NOT EXISTS ap_invoice_status_repairs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  community_id     uuid NOT NULL REFERENCES communities(id) ON DELETE RESTRICT,
  invoice_id       uuid NOT NULL REFERENCES ap_invoices(id) ON DELETE RESTRICT,
  prior_status     text NOT NULL,
  new_status       text NOT NULL,
  actor            text NOT NULL CHECK (length(btrim(actor)) > 0),
  reason           text NOT NULL CHECK (length(btrim(reason)) >= 10),
  evidence         jsonb NOT NULL CHECK (jsonb_typeof(evidence) = 'object' AND evidence <> '{}'::jsonb),
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ap_invoice_status_repairs_invoice ON ap_invoice_status_repairs (invoice_id);
COMMENT ON TABLE ap_invoice_status_repairs IS 'association_record: a bill whose approval state was repaired (a payment void had reopened it as approved without any approval): prior and new status, who, why and the evidence. Posts nothing. Append-only. Migration 622.';
ALTER TABLE ap_invoice_status_repairs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ap_invoice_status_repairs FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON ap_invoice_status_repairs TO service_role;

CREATE OR REPLACE FUNCTION ap_invoice_status_repairs_append_only() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  RAISE EXCEPTION 'ap_invoice_status_repairs is append-only' USING ERRCODE = 'check_violation';
END $fn$;
DROP TRIGGER IF EXISTS trg_ap_invoice_status_repairs_append_only ON ap_invoice_status_repairs;
CREATE TRIGGER trg_ap_invoice_status_repairs_append_only BEFORE UPDATE OR DELETE ON ap_invoice_status_repairs FOR EACH ROW EXECUTE FUNCTION ap_invoice_status_repairs_append_only();

CREATE OR REPLACE FUNCTION gl_ap_restore_unapproved_status(p_invoice uuid, p_actor text, p_reason text, p_evidence jsonb, p_dry_run boolean DEFAULT true)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE i ap_invoices%ROWTYPE; paid bigint; voided_pays integer; approvals integer; je_source text; st text; rid uuid; ev jsonb;
BEGIN
  IF coalesce(btrim(p_actor), '') = '' THEN RAISE EXCEPTION 'who repairs the bill is required' USING ERRCODE = 'check_violation'; END IF;
  IF length(btrim(coalesce(p_reason, ''))) < 10 THEN RAISE EXCEPTION 'a reason (10+ characters) is required' USING ERRCODE = 'check_violation'; END IF;
  IF p_evidence IS NULL OR jsonb_typeof(p_evidence) <> 'object' OR p_evidence = '{}'::jsonb THEN RAISE EXCEPTION 'the evidence is required' USING ERRCODE = 'check_violation'; END IF;

  SELECT * INTO i FROM ap_invoices WHERE id = p_invoice FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'bill % not found', p_invoice USING ERRCODE = 'check_violation'; END IF;
  IF i.status <> 'approved' THEN RAISE EXCEPTION 'not_approved: the bill is %, not approved', i.status USING ERRCODE = 'check_violation'; END IF;
  IF i.approved_at IS NOT NULL OR i.approved_by_user_id IS NOT NULL THEN
    RAISE EXCEPTION 'approved: the bill carries an approval (approved_at / approved_by); not repaired' USING ERRCODE = 'check_violation';
  END IF;
  SELECT count(*) INTO approvals FROM ap_invoice_approvals x WHERE x.invoice_id = i.id AND x.action IN ('approved', 'released_for_payment');
  IF approvals > 0 THEN RAISE EXCEPTION 'approval_recorded: % approval record(s) exist for the bill; not repaired', approvals USING ERRCODE = 'check_violation'; END IF;
  IF coalesce(i.amount_paid_cents, 0) <> 0 OR i.paid_at IS NOT NULL THEN RAISE EXCEPTION 'paid: a paid bill is not repaired here' USING ERRCODE = 'check_violation'; END IF;
  SELECT coalesce(sum(a.applied_cents), 0) INTO paid FROM ap_payment_applications a JOIN ap_payments p ON p.id = a.payment_id WHERE a.invoice_id = i.id AND coalesce(p.status, '') <> 'voided';
  IF paid <> 0 THEN RAISE EXCEPTION 'paid: live payments are applied to the bill' USING ERRCODE = 'check_violation'; END IF;
  SELECT count(*) INTO voided_pays FROM ap_payment_applications a JOIN ap_payments p ON p.id = a.payment_id WHERE a.invoice_id = i.id AND p.status = 'voided';
  IF voided_pays = 0 THEN RAISE EXCEPTION 'no_voided_payment: the bill was not reopened by a payment void; not this defect' USING ERRCODE = 'check_violation'; END IF;
  SELECT source_module INTO je_source FROM journal_entries WHERE id = i.posting_journal_entry_id;
  st := CASE WHEN je_source = 'opening_entry' THEN 'conversion_review' ELSE 'awaiting_approval' END;

  ev := p_evidence || jsonb_build_object('kind', 'unapproved_status_repair', 'posts_nothing', true, 'prior_status', i.status, 'new_status', st,
          'voided_payments', voided_pays, 'approval_records', 0, 'approved_at', NULL);
  IF p_dry_run THEN
    RETURN jsonb_build_object('dry_run', true, 'ok', true, 'invoice_id', i.id, 'community_id', i.community_id, 'would_set', jsonb_build_object('status', st), 'evidence', ev);
  END IF;
  UPDATE ap_invoices SET status = st, updated_at = now() WHERE id = i.id;
  INSERT INTO ap_invoice_status_repairs (community_id, invoice_id, prior_status, new_status, actor, reason, evidence)
  VALUES (i.community_id, i.id, i.status, st, btrim(p_actor), btrim(p_reason), ev)
  RETURNING id INTO rid;
  RETURN jsonb_build_object('dry_run', false, 'ok', true, 'invoice_id', i.id, 'community_id', i.community_id, 'repair_id', rid, 'status', st, 'evidence', ev);
END $fn$;
REVOKE ALL ON FUNCTION gl_ap_restore_unapproved_status(uuid, text, text, jsonb, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION gl_ap_restore_unapproved_status(uuid, text, text, jsonb, boolean) TO service_role;

COMMIT;
