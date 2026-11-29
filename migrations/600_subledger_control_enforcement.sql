-- ============================================================================
-- 600_subledger_control_enforcement.sql  (Ed 2026-11-28)
-- ----------------------------------------------------------------------------
-- Migration B of two. Turns the control-account checks of 599 from OBSERVE into ENFORCE, and adds the
-- commit-time proof. Apply only after 599 is applied, the engine code is deployed, and
-- gl_control_observations has recorded no write since (the preflight requires a quiet day).
--
-- Ed: "No direct journal entries are permitted to these accounts, whether initiated by a human, an AI
-- employee, an import or an automated process ... Enforce this at the database level ... Standing
-- authority does not override this control."
--
-- 1. gl_control_guard('enforce') on journal_entry_lines, journal_entries (status), homeowner_transactions,
--    transaction_upload_batches (commit / revert), ar_charges and ap_invoices (posting columns): a write
--    that does not come through the posting engine is REFUSED. The flag the engine sets
--    (trusted.gl_subledger_writer) is set only inside its SECURITY DEFINER functions; service_role, the
--    owner panel and standing authority have no way to set it through the API. These triggers are BEFORE
--    triggers, so a refused write changes nothing.
-- 2. gl_entry_tie_check: a DEFERRABLE INITIALLY DEFERRED constraint trigger. At commit it proves, for every
--    control-account line written in the transaction, that the line equals its subsidiary detail, and for
--    every owner-ledger row the engine wrote, that its detail equals the row. A transaction that would
--    leave a control line without its subledger (or a subledger row without its GL) does not commit.
-- 3. The observation triggers of 599 are replaced by the enforcing ones (same function, mode 'enforce').
-- No rows change.
-- ============================================================================
BEGIN;

DROP TRIGGER IF EXISTS trg_gl_control_jel ON journal_entry_lines;
DROP TRIGGER IF EXISTS trg_gl_control_je ON journal_entries;
DROP TRIGGER IF EXISTS trg_gl_control_ht ON homeowner_transactions;
DROP TRIGGER IF EXISTS trg_gl_control_tub ON transaction_upload_batches;
DROP TRIGGER IF EXISTS trg_gl_control_arc ON ar_charges;
DROP TRIGGER IF EXISTS trg_gl_control_api ON ap_invoices;

CREATE TRIGGER trg_gl_control_jel BEFORE INSERT ON journal_entry_lines FOR EACH ROW EXECUTE FUNCTION gl_control_guard('enforce');
CREATE TRIGGER trg_gl_control_je BEFORE UPDATE OF status ON journal_entries FOR EACH ROW EXECUTE FUNCTION gl_control_guard('enforce');
CREATE TRIGGER trg_gl_control_ht BEFORE INSERT OR UPDATE OR DELETE ON homeowner_transactions FOR EACH ROW EXECUTE FUNCTION gl_control_guard('enforce');
CREATE TRIGGER trg_gl_control_tub BEFORE INSERT OR UPDATE OR DELETE ON transaction_upload_batches FOR EACH ROW EXECUTE FUNCTION gl_control_guard('enforce');
CREATE TRIGGER trg_gl_control_arc BEFORE INSERT OR UPDATE OR DELETE ON ar_charges FOR EACH ROW EXECUTE FUNCTION gl_control_guard('enforce');
CREATE TRIGGER trg_gl_control_api BEFORE INSERT OR UPDATE OR DELETE ON ap_invoices FOR EACH ROW EXECUTE FUNCTION gl_control_guard('enforce');

-- Commit-time proof. Fires once per written control line / owner row, after every statement of the transaction.
CREATE OR REPLACE FUNCTION gl_entry_tie_check() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE net bigint; det bigint; st text; ref text; pos text;
BEGIN
  IF TG_TABLE_NAME = 'journal_entry_lines' THEN
    pos := gl_control_position(NEW.account_id);
    IF pos IS NULL THEN RETURN NULL; END IF;
    SELECT status, reference INTO st, ref FROM journal_entries WHERE id = NEW.journal_entry_id;
    IF st = 'draft' THEN RETURN NULL; END IF;
    net := NEW.debit_cents - NEW.credit_cents;
    SELECT coalesce(sum(amount_cents), 0) INTO det FROM gl_subledger_details WHERE journal_entry_line_id = NEW.id;
    IF det <> net THEN
      RAISE EXCEPTION 'control_account_tie: line % of % on a control account is % cents; its subsidiary detail is % cents', NEW.line_number, ref, net, det USING ERRCODE = 'check_violation';
    END IF;
    IF pos <> 'payable' AND EXISTS (SELECT 1 FROM gl_subledger_details WHERE journal_entry_line_id = NEW.id AND kind <> 'unsupported_correction' AND tenure_id IS NULL) THEN
      RAISE EXCEPTION 'control_account_tie: line % of % has owner detail without an owner account', NEW.line_number, ref USING ERRCODE = 'check_violation';
    END IF;
  ELSIF TG_TABLE_NAME = 'homeowner_transactions' THEN
    IF NEW.journal_entry_id IS NULL THEN RETURN NULL; END IF;            -- an engine row always names its entry
    SELECT status INTO st FROM transaction_upload_batches WHERE id = NEW.source_batch_id;
    IF st <> 'committed' THEN RETURN NULL; END IF;
    SELECT coalesce(sum(amount_cents), 0) INTO det FROM gl_subledger_details
     WHERE homeowner_transaction_id = NEW.id AND kind IN ('owner_activity', 'attached', 'reversal');
    IF det <> NEW.amount_cents THEN
      RAISE EXCEPTION 'control_account_tie: owner-ledger row % is % cents; its GL detail is % cents', NEW.id, NEW.amount_cents, det USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NULL;
END $fn$;

DROP TRIGGER IF EXISTS trg_gl_entry_tie_jel ON journal_entry_lines;
CREATE CONSTRAINT TRIGGER trg_gl_entry_tie_jel AFTER INSERT ON journal_entry_lines DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION gl_entry_tie_check();
DROP TRIGGER IF EXISTS trg_gl_entry_tie_ht ON homeowner_transactions;
CREATE CONSTRAINT TRIGGER trg_gl_entry_tie_ht AFTER INSERT OR UPDATE ON homeowner_transactions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION gl_entry_tie_check();

COMMIT;
