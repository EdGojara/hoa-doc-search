-- ============================================================================
-- 588_journal_entry_corrections.sql  (2026-11-28)
-- ----------------------------------------------------------------------------
-- Extends journal_entry_corrections (migration 503, the one record of "entry B
-- corrects entry A") to corrections made through an owner-authorized
-- accounting run.
--
-- Why: an error corrected through an ordinary owner-authorized journal entry
-- run (Kat prepares, the owner approves, lib/accounting/journal_entry_runs
-- posts) is a NEW entry with no reverses_je_id (that is the void/reversal chain
-- only), and nothing recorded the link as data. The monthly bank
-- reconciliation (lib/banking/monthly_rec) then showed the original's cash line
-- as a stale deposit in transit and the correction's opposite cash line as an
-- outstanding item, every month, though the two net to $0.00. With the link
-- the reconciliation treats the pair as internal when, on the cash account
-- being reconciled, the two entries are opposite and equal. Never on amount
-- alone.
--
--   kind 'run_correction'   written ONLY by journal_entry_runs.postApproved on
--                           the owner's approval of the run item: either right
--                           after the correcting entry posts (item
--                           corrects_journal_entry_id), or, for two entries
--                           already in the GL, a link-only item
--                           (link_correction; nothing posts). original_je_id =
--                           corrected_je_id = the corrected entry;
--                           correcting_je_id = the correction; the row cites
--                           the accounting run and item.
--
-- Posted journal entries are never edited (mig 529 guards them). The table
-- stays append-only (503's trigger), one row per correcting entry (503's
-- partial unique index).
--
-- Adds nullable columns accounting_run_id (FK accounting_runs, RESTRICT) and
-- run_item_id; widens the kind check; a run_correction row must cite its run
-- and item and name its correcting entry; an insert guard checks both entries
-- belong to the row's community and are not drafts. The 34 existing AP rows
-- are unchanged (ADD COLUMN fires no row trigger).
-- Record ownership: association_record (unchanged).
-- ============================================================================
BEGIN;

ALTER TABLE journal_entry_corrections ADD COLUMN IF NOT EXISTS accounting_run_id uuid;
ALTER TABLE journal_entry_corrections ADD COLUMN IF NOT EXISTS run_item_id text;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'journal_entry_corrections_run_fk') THEN
    ALTER TABLE journal_entry_corrections ADD CONSTRAINT journal_entry_corrections_run_fk
      FOREIGN KEY (accounting_run_id) REFERENCES accounting_runs(id) ON DELETE RESTRICT;
  END IF;
END $$;

ALTER TABLE journal_entry_corrections DROP CONSTRAINT IF EXISTS journal_entry_corrections_kind_check;
ALTER TABLE journal_entry_corrections ADD CONSTRAINT journal_entry_corrections_kind_check
  CHECK (kind IN ('ap_recode', 'ap_line_recode', 'ap_hold_prior_periods', 'run_correction'));

ALTER TABLE journal_entry_corrections DROP CONSTRAINT IF EXISTS journal_entry_corrections_run_check;
ALTER TABLE journal_entry_corrections ADD CONSTRAINT journal_entry_corrections_run_check
  CHECK (kind <> 'run_correction' OR (accounting_run_id IS NOT NULL AND run_item_id IS NOT NULL AND correcting_je_id IS NOT NULL AND correcting_je_id <> corrected_je_id));

CREATE INDEX IF NOT EXISTS idx_journal_entry_corrections_run ON journal_entry_corrections (accounting_run_id) WHERE accounting_run_id IS NOT NULL;

-- A run correction links two entries of the row's community, neither a draft.
CREATE OR REPLACE FUNCTION journal_entry_corrections_run_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE a record; b record;
BEGIN
  IF NEW.kind <> 'run_correction' THEN RETURN NEW; END IF;
  SELECT community_id, status INTO a FROM journal_entries WHERE id = NEW.corrected_je_id;
  SELECT community_id, status INTO b FROM journal_entries WHERE id = NEW.correcting_je_id;
  IF a.community_id IS DISTINCT FROM NEW.community_id OR b.community_id IS DISTINCT FROM NEW.community_id THEN
    RAISE EXCEPTION 'journal_entry_corrections: both entries must belong to community %', NEW.community_id;
  END IF;
  IF a.status = 'draft' OR b.status = 'draft' THEN
    RAISE EXCEPTION 'journal_entry_corrections: a draft entry cannot be linked';
  END IF;
  RETURN NEW;
END;
$fn$;

DROP TRIGGER IF EXISTS trg_journal_entry_corrections_run_guard ON journal_entry_corrections;
CREATE TRIGGER trg_journal_entry_corrections_run_guard BEFORE INSERT ON journal_entry_corrections
  FOR EACH ROW EXECUTE FUNCTION journal_entry_corrections_run_guard();

GRANT SELECT, INSERT ON journal_entry_corrections TO service_role;
GRANT SELECT         ON journal_entry_corrections TO authenticated;

COMMENT ON TABLE journal_entry_corrections IS 'association_record: one row per correction of a posted journal entry (invoice, original entry, entry corrected, correcting entry, replacement, actor, time, reason). kind run_correction: an owner-authorized accounting run item (accounting_run_id, run_item_id); the bank reconciliation pairs the correcting and corrected entries as internal when opposite and equal on the cash account. Append-only (migrations 503, 588).';

COMMIT;
