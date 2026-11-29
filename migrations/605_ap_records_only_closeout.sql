-- ============================================================================
-- 605_ap_records_only_closeout.sql  (2026-11-29, control accounts follow-up)
-- ----------------------------------------------------------------------------
-- A bill and its payment whose GL effect a linked correcting entry has ALREADY fully reversed (e.g. a bill
-- entered at the wrong association, paid, then moved out by a correction entry) are closed out on the AP
-- subsidiary ledger WITHOUT a posting. A normal void through the engine would post fresh reversals and
-- unbalance cash again.
--
-- gl_ap_close_corrected(invoice, correcting entry, actor, reason, evidence):
--   allowed only when the bill's posting entry, its live payments' entries and the correcting entry net to
--   zero on EVERY account (checked here, in the database); posts nothing; marks the bill voided and each of its
--   payments voided ("corrected elsewhere by <reference>"), and records the close-out with its proof (the
--   per-account nets), the actor, the reason and the evidence. It runs inside the engine flag, so the
--   ap_invoices guard (migration 600) admits the status change: the proof stands in place of a posting.
-- ap_records_only_closeouts: the record (association_record; append-only; one per bill; a correcting entry
-- closes out one bill).
-- No existing rows change.
-- ============================================================================
BEGIN;

CREATE TABLE IF NOT EXISTS ap_records_only_closeouts (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  community_id       uuid NOT NULL REFERENCES communities(id) ON DELETE RESTRICT,
  invoice_id         uuid NOT NULL REFERENCES ap_invoices(id) ON DELETE RESTRICT,
  payment_ids        uuid[] NOT NULL DEFAULT '{}',
  correcting_je_id   uuid NOT NULL REFERENCES journal_entries(id) ON DELETE RESTRICT,
  journal_entry_ids  uuid[] NOT NULL,
  proof              jsonb NOT NULL,
  actor              text NOT NULL CHECK (length(btrim(actor)) > 0),
  reason             text NOT NULL CHECK (length(btrim(reason)) >= 10),
  evidence           jsonb NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ap_records_only_closeouts_invoice_unique UNIQUE (invoice_id),
  CONSTRAINT ap_records_only_closeouts_correcting_unique UNIQUE (correcting_je_id)
);
COMMENT ON TABLE ap_records_only_closeouts IS 'association_record: an AP bill and payment closed out without a posting because a linked correcting entry already reversed their whole GL effect (mig 605). Append-only.';

CREATE OR REPLACE FUNCTION ap_records_only_closeouts_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'a records-only close-out is permanent' USING ERRCODE = 'check_violation'; END IF;
  IF coalesce(current_setting('trusted.gl_subledger_writer', true), '') <> 'on' THEN RAISE EXCEPTION 'records-only close-outs are written only by gl_ap_close_corrected' USING ERRCODE = 'check_violation'; END IF;
  RETURN NEW;
END $fn$;
DROP TRIGGER IF EXISTS trg_ap_records_only_closeouts_guard ON ap_records_only_closeouts;
CREATE TRIGGER trg_ap_records_only_closeouts_guard BEFORE INSERT OR UPDATE OR DELETE ON ap_records_only_closeouts FOR EACH ROW EXECUTE FUNCTION ap_records_only_closeouts_guard();

CREATE OR REPLACE FUNCTION gl_ap_close_corrected(p_invoice uuid, p_correcting_je uuid, p_actor text, p_reason text, p_evidence jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE i ap_invoices%ROWTYPE; c journal_entries%ROWTYPE; pays uuid[]; jes uuid[]; nets jsonb; bad text; ref text;
BEGIN
  IF length(btrim(coalesce(p_actor, ''))) = 0 OR length(btrim(coalesce(p_reason, ''))) < 10 THEN RAISE EXCEPTION 'the actor and the reason are required' USING ERRCODE = 'check_violation'; END IF;
  IF p_evidence IS NULL OR length(coalesce(p_evidence->>'basis', '')) < 10 THEN RAISE EXCEPTION 'the evidence (basis) is required' USING ERRCODE = 'check_violation'; END IF;
  SELECT * INTO i FROM ap_invoices WHERE id = p_invoice FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'AP invoice % not found', p_invoice USING ERRCODE = 'check_violation'; END IF;
  IF i.status = 'voided' THEN RAISE EXCEPTION 'the bill is already voided' USING ERRCODE = 'check_violation'; END IF;
  IF i.posting_journal_entry_id IS NULL OR NOT EXISTS (SELECT 1 FROM journal_entries WHERE id = i.posting_journal_entry_id AND status = 'posted') THEN
    RAISE EXCEPTION 'the bill has no posted accrual; void it the ordinary way' USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO c FROM journal_entries WHERE id = p_correcting_je;
  IF NOT FOUND OR c.community_id <> i.community_id OR c.status <> 'posted' THEN RAISE EXCEPTION 'the correcting entry is not a posted entry of this association' USING ERRCODE = 'check_violation'; END IF;
  SELECT coalesce(array_agg(DISTINCT p.id), '{}') INTO pays FROM ap_payment_applications a JOIN ap_payments p ON p.id = a.payment_id
   WHERE a.invoice_id = i.id AND coalesce(p.status, '') <> 'voided';
  IF EXISTS (SELECT 1 FROM ap_payments p WHERE p.id = ANY (pays) AND (p.posting_journal_entry_id IS NULL OR NOT EXISTS (SELECT 1 FROM journal_entries j WHERE j.id = p.posting_journal_entry_id AND j.status = 'posted'))) THEN
    RAISE EXCEPTION 'a payment of the bill has no posted entry' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM ap_payment_applications a WHERE a.payment_id = ANY (pays) AND a.invoice_id <> i.id) THEN
    RAISE EXCEPTION 'a payment of the bill also pays other bills; it cannot be closed out with this bill alone' USING ERRCODE = 'check_violation';
  END IF;
  jes := ARRAY(SELECT DISTINCT x FROM unnest(ARRAY[i.posting_journal_entry_id, p_correcting_je] || ARRAY(SELECT posting_journal_entry_id FROM ap_payments WHERE id = ANY (pays))) x WHERE x IS NOT NULL);
  IF array_length(jes, 1) < 2 OR p_correcting_je = i.posting_journal_entry_id OR p_correcting_je IN (SELECT posting_journal_entry_id FROM ap_payments WHERE id = ANY (pays)) THEN
    RAISE EXCEPTION 'the correcting entry must be a separate entry' USING ERRCODE = 'check_violation';
  END IF;
  SELECT jsonb_object_agg(a.account_number, s.net) INTO nets FROM (
    SELECT l.account_id, sum(l.debit_cents - l.credit_cents) AS net FROM journal_entry_lines l WHERE l.journal_entry_id = ANY (jes) GROUP BY l.account_id) s
    JOIN chart_of_accounts a ON a.id = s.account_id;
  SELECT key INTO bad FROM jsonb_each_text(coalesce(nets, '{}'::jsonb)) WHERE value::bigint <> 0 LIMIT 1;
  IF bad IS NOT NULL OR nets IS NULL THEN
    RAISE EXCEPTION 'the bill, its payment and the correcting entry do not net to zero on every account (account %); void it through the engine instead', coalesce(bad, '(no lines)') USING ERRCODE = 'check_violation';
  END IF;
  ref := c.reference;
  PERFORM set_config('trusted.gl_subledger_writer', 'on', true);
  UPDATE ap_invoices SET status = 'voided', voided_at = now(), voided_reason = left(format('Corrected elsewhere by %s (records-only close-out, nothing posted): %s', ref, p_reason), 500) WHERE id = i.id;
  UPDATE ap_payments SET status = 'voided', voided_at = now(), voided_reason = left(format('Corrected elsewhere by %s (records-only close-out, nothing posted): %s', ref, p_reason), 500) WHERE id = ANY (pays);
  INSERT INTO ap_records_only_closeouts (community_id, invoice_id, payment_ids, correcting_je_id, journal_entry_ids, proof, actor, reason, evidence)
  VALUES (i.community_id, i.id, pays, p_correcting_je, jes, jsonb_build_object('nets', nets, 'checked_at', now()), btrim(p_actor), btrim(p_reason), p_evidence);
  PERFORM set_config('trusted.gl_subledger_writer', 'off', true);
  RETURN jsonb_build_object('invoice_id', i.id, 'payment_ids', to_jsonb(pays), 'correcting_reference', ref, 'nets', nets, 'posted', false);
END $fn$;

ALTER TABLE ap_records_only_closeouts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ap_records_only_closeouts FROM PUBLIC, anon, authenticated;
GRANT SELECT ON ap_records_only_closeouts TO service_role;
REVOKE ALL ON FUNCTION gl_ap_close_corrected(uuid, uuid, text, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION gl_ap_close_corrected(uuid, uuid, text, text, jsonb) TO service_role;

COMMIT;
