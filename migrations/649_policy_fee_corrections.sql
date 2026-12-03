-- ============================================================================
-- 649_policy_fee_corrections.sql  (Ed 2026-12-03)
-- ----------------------------------------------------------------------------
-- Ed: "Extend Kat's existing accounting correction authority to include documented policy-based fee corrections.
-- These are corrections of improperly assessed charges, not discretionary waivers. Require supporting evidence, the
-- original transaction, the applicable policy, the calculated correction and an open accounting period. Preserve the
-- existing audit trail and approval controls."
--
-- Reuses the correction log (journal_entry_corrections, migrations 503, 588, 601, 621) instead of a new table. A policy fee
-- correction (lib/accounting/policy_fee_corrections, posted through Kat's journal-entry run) is recorded as
--   kind 'policy_fee_correction'  original_je_id = corrected_je_id = the original fee's posted entry;
--                                 correcting_je_id = the correction; the run and item it came from; and NEW columns:
--                                 property_id, original_txn_id (the owner-ledger charge), policy_document_id (the
--                                 association's library document), policy_section, original_amount_cents,
--                                 policy_cap_cents, correction_cents, instrument.
-- Enforced here, whatever writes the row:
--   - the shape: every policy column present; correction_cents = original_amount_cents - policy_cap_cents > 0; the
--     instrument is one of check / ach / not_applicable;
--   - ONE policy correction per original charge (unique index), so a charge is never corrected twice;
--   - an insert guard: the policy document belongs to the row's association, the original charge is that association's
--     charge on that lot, its amount is original_amount_cents and its entry is the corrected entry; the correcting entry
--     is a posted entry of the association whose receivable credit is exactly correction_cents.
-- The kind list keeps 621's six kinds and adds policy_fee_correction. No rows are added, removed or changed. The table stays append-only (503's trigger) and keeps its grants.
-- Record ownership: association_record (unchanged).
-- ============================================================================
BEGIN;

ALTER TABLE journal_entry_corrections ADD COLUMN IF NOT EXISTS property_id uuid;
ALTER TABLE journal_entry_corrections ADD COLUMN IF NOT EXISTS original_txn_id uuid;
ALTER TABLE journal_entry_corrections ADD COLUMN IF NOT EXISTS policy_document_id uuid;
ALTER TABLE journal_entry_corrections ADD COLUMN IF NOT EXISTS policy_section text;
ALTER TABLE journal_entry_corrections ADD COLUMN IF NOT EXISTS original_amount_cents bigint;
ALTER TABLE journal_entry_corrections ADD COLUMN IF NOT EXISTS policy_cap_cents bigint;
ALTER TABLE journal_entry_corrections ADD COLUMN IF NOT EXISTS correction_cents bigint;
ALTER TABLE journal_entry_corrections ADD COLUMN IF NOT EXISTS instrument text;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'journal_entry_corrections_property_fk') THEN
    ALTER TABLE journal_entry_corrections ADD CONSTRAINT journal_entry_corrections_property_fk FOREIGN KEY (property_id) REFERENCES properties(id) ON DELETE RESTRICT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'journal_entry_corrections_original_txn_fk') THEN
    ALTER TABLE journal_entry_corrections ADD CONSTRAINT journal_entry_corrections_original_txn_fk FOREIGN KEY (original_txn_id) REFERENCES homeowner_transactions(id) ON DELETE RESTRICT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'journal_entry_corrections_policy_document_fk') THEN
    ALTER TABLE journal_entry_corrections ADD CONSTRAINT journal_entry_corrections_policy_document_fk FOREIGN KEY (policy_document_id) REFERENCES library_documents(id) ON DELETE RESTRICT;
  END IF;
END $$;

ALTER TABLE journal_entry_corrections DROP CONSTRAINT IF EXISTS journal_entry_corrections_kind_check;
ALTER TABLE journal_entry_corrections ADD CONSTRAINT journal_entry_corrections_kind_check
  CHECK (kind IN ('ap_recode', 'ap_line_recode', 'ap_hold_prior_periods', 'run_correction', 'recorded_correction_link', 'ap_vendor_change', 'policy_fee_correction'));

ALTER TABLE journal_entry_corrections DROP CONSTRAINT IF EXISTS journal_entry_corrections_policy_check;
ALTER TABLE journal_entry_corrections ADD CONSTRAINT journal_entry_corrections_policy_check
  CHECK (kind <> 'policy_fee_correction' OR (
    accounting_run_id IS NOT NULL AND run_item_id IS NOT NULL AND correcting_je_id IS NOT NULL AND correcting_je_id <> corrected_je_id
    AND original_je_id = corrected_je_id AND property_id IS NOT NULL AND original_txn_id IS NOT NULL AND policy_document_id IS NOT NULL
    AND length(btrim(coalesce(policy_section, ''))) > 0 AND original_amount_cents > 0 AND policy_cap_cents >= 0
    AND correction_cents > 0 AND correction_cents = original_amount_cents - policy_cap_cents
    AND instrument IN ('check', 'ach', 'not_applicable')));

CREATE UNIQUE INDEX IF NOT EXISTS uq_journal_entry_corrections_policy_original
  ON journal_entry_corrections (original_txn_id) WHERE kind = 'policy_fee_correction';

CREATE OR REPLACE FUNCTION journal_entry_corrections_policy_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE d record; t record; o record; c record; ar_credit bigint;
BEGIN
  IF NEW.kind <> 'policy_fee_correction' THEN RETURN NEW; END IF;
  SELECT community_id INTO d FROM library_documents WHERE id = NEW.policy_document_id;
  IF NOT FOUND OR d.community_id IS DISTINCT FROM NEW.community_id THEN
    RAISE EXCEPTION 'journal_entry_corrections: the policy document must belong to community %', NEW.community_id USING ERRCODE = 'check_violation';
  END IF;
  SELECT community_id, property_id, amount_cents, txn_type, coalesce(journal_entry_id::text, raw_row_jsonb->>'journal_entry_id') AS je INTO t FROM homeowner_transactions WHERE id = NEW.original_txn_id;
  IF NOT FOUND OR t.community_id IS DISTINCT FROM NEW.community_id OR t.property_id IS DISTINCT FROM NEW.property_id OR t.txn_type <> 'charge' THEN
    RAISE EXCEPTION 'journal_entry_corrections: the original must be a charge of community % on lot %', NEW.community_id, NEW.property_id USING ERRCODE = 'check_violation';
  END IF;
  IF t.amount_cents IS DISTINCT FROM NEW.original_amount_cents THEN
    RAISE EXCEPTION 'journal_entry_corrections: the original charge is % cents, not %', t.amount_cents, NEW.original_amount_cents USING ERRCODE = 'check_violation';
  END IF;
  IF t.je IS DISTINCT FROM NEW.corrected_je_id::text THEN
    RAISE EXCEPTION 'journal_entry_corrections: the corrected entry is not the original charge''s entry' USING ERRCODE = 'check_violation';
  END IF;
  SELECT community_id, status INTO o FROM journal_entries WHERE id = NEW.corrected_je_id;
  SELECT community_id, status INTO c FROM journal_entries WHERE id = NEW.correcting_je_id;
  IF o.community_id IS DISTINCT FROM NEW.community_id OR c.community_id IS DISTINCT FROM NEW.community_id OR o.status <> 'posted' OR c.status <> 'posted' THEN
    RAISE EXCEPTION 'journal_entry_corrections: both entries must be posted entries of community %', NEW.community_id USING ERRCODE = 'check_violation';
  END IF;
  SELECT coalesce(sum(l.credit_cents) - sum(l.debit_cents), 0) INTO ar_credit FROM journal_entry_lines l JOIN chart_of_accounts a ON a.id = l.account_id
   WHERE l.journal_entry_id = NEW.correcting_je_id AND a.account_number = '1300';
  IF ar_credit IS DISTINCT FROM NEW.correction_cents THEN
    RAISE EXCEPTION 'journal_entry_corrections: the correcting entry credits the receivable % cents, not the computed %', ar_credit, NEW.correction_cents USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$fn$;

DROP TRIGGER IF EXISTS trg_journal_entry_corrections_policy_guard ON journal_entry_corrections;
CREATE TRIGGER trg_journal_entry_corrections_policy_guard BEFORE INSERT ON journal_entry_corrections
  FOR EACH ROW EXECUTE FUNCTION journal_entry_corrections_policy_guard();

GRANT SELECT, INSERT ON journal_entry_corrections TO service_role;
GRANT SELECT         ON journal_entry_corrections TO authenticated;

COMMENT ON TABLE journal_entry_corrections IS 'association_record: one row per correction of a posted journal entry (invoice, original entry, entry corrected, correcting entry, replacement, actor, time, reason). kind run_correction: an owner-authorized accounting run item (accounting_run_id, run_item_id). kind policy_fee_correction: a fee charged above the association''s documented policy amount, corrected down to it (original owner-ledger charge, policy document and section, computed amounts, instrument); one per charge. Append-only (migrations 503, 588, 601, 621, 649).';

COMMIT;
