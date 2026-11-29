-- ============================================================================
-- 601_bank_rec_completion_standard.sql  (2026-11-28)
-- ----------------------------------------------------------------------------
-- The bank reconciliation completion standard (Ed 2026-11-28, lib/banking/
-- monthly_rec.js). Two records the engine needs, both append-only:
--
-- 1) bank_rec_item_investigations: Kat's recorded investigation of a stale
--    reconciling item (an outstanding check or deposit in transit past its stale
--    threshold, or a carried bank item). One row per investigation: the item's
--    identity (item_key, stable from month to month: gl:<reference>:<amount>,
--    opening:<check>:<amount>:<date>, bank:<bank line id>:<amount>), the month,
--    the conclusion, the note and the evidence, who and when. A stale item with
--    no investigation keeps the month from being reconciled; the conclusion
--    'entry_to_correct' moves the item out of the outstanding list into "GL
--    entries to correct". Record ownership: association_record (support for the
--    association's reconciliation).
--
-- 2) journal_entry_corrections kind 'recorded_correction_link': the auditable
--    link of a correcting entry to the entry it corrects when the correcting
--    entry was posted OUTSIDE an accounting run (run_correction, migration 588,
--    requires the run and item). The row names the actor and the reason, and
--    must carry the evidence; an insert guard checks that both entries are
--    posted entries of the row's community, that the correcting entry is not a
--    reversal (the reversal chain links those), and that the two entries offset
--    (opposite and equal) on at least one account. Nothing is inferred from an
--    amount: a person names both entries. The bank reconciliation pairs the two
--    as internal only when they offset on the cash account it reconciles.
--    Adds nullable column evidence. The existing rows are unchanged.
--
-- No rows change. Posted journal entries are never edited.
-- ============================================================================
BEGIN;

-- 1) investigations ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS bank_rec_item_investigations (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  community_id             uuid NOT NULL REFERENCES communities(id) ON DELETE RESTRICT,
  bank_account_id          uuid NOT NULL REFERENCES bank_accounts(id) ON DELETE RESTRICT,
  item_key                 text NOT NULL CHECK (item_key ~ '^(gl|opening|bank):'),
  period_end               date NOT NULL,
  category                 text NOT NULL CHECK (category IN ('outstanding_check', 'deposit_in_transit', 'bank_only', 'gl_only')),
  amount_cents             bigint NOT NULL,
  item_date                date,
  gl_ref                   text,
  bank_transaction_id      uuid REFERENCES bank_statement_transactions(id) ON DELETE RESTRICT,
  conclusion               text NOT NULL CHECK (conclusion IN ('outstanding_confirmed', 'void_reissue_pending', 'escheat_pending', 'entry_to_correct', 'other')),
  note                     text NOT NULL CHECK (length(btrim(note)) >= 10),
  evidence                 text NOT NULL CHECK (length(btrim(evidence)) >= 5),
  investigated_by          text NOT NULL CHECK (length(btrim(investigated_by)) > 0),
  investigated_by_user_id  uuid,
  investigated_at          timestamptz NOT NULL DEFAULT now(),
  created_at               timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_bank_rec_item_investigations_item ON bank_rec_item_investigations (bank_account_id, item_key, investigated_at DESC);
CREATE INDEX IF NOT EXISTS idx_bank_rec_item_investigations_community ON bank_rec_item_investigations (community_id, period_end);

CREATE OR REPLACE FUNCTION bank_rec_item_investigations_append_only() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  RAISE EXCEPTION 'bank_rec_item_investigations is append-only: record a new investigation instead';
END;
$fn$;
DROP TRIGGER IF EXISTS trg_bank_rec_item_investigations_append_only ON bank_rec_item_investigations;
CREATE TRIGGER trg_bank_rec_item_investigations_append_only BEFORE UPDATE OR DELETE ON bank_rec_item_investigations
  FOR EACH ROW EXECUTE FUNCTION bank_rec_item_investigations_append_only();

-- the bank account belongs to the row's community
CREATE OR REPLACE FUNCTION bank_rec_item_investigations_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM bank_accounts WHERE id = NEW.bank_account_id AND community_id = NEW.community_id) THEN
    RAISE EXCEPTION 'bank_rec_item_investigations: bank account % is not in community %', NEW.bank_account_id, NEW.community_id;
  END IF;
  RETURN NEW;
END;
$fn$;
DROP TRIGGER IF EXISTS trg_bank_rec_item_investigations_guard ON bank_rec_item_investigations;
CREATE TRIGGER trg_bank_rec_item_investigations_guard BEFORE INSERT ON bank_rec_item_investigations
  FOR EACH ROW EXECUTE FUNCTION bank_rec_item_investigations_guard();

GRANT SELECT, INSERT ON bank_rec_item_investigations TO service_role;
GRANT SELECT         ON bank_rec_item_investigations TO authenticated;
COMMENT ON TABLE bank_rec_item_investigations IS 'association_record: Kat''s recorded investigation (note, evidence, conclusion) of a stale bank reconciliation item, keyed to the item''s identity (item_key). Required before a month with stale items is reconciled (lib/banking/monthly_rec, Ed 2026-11-28). Append-only (migration 601).';

-- 2) correction links recorded outside an accounting run -------------------------
ALTER TABLE journal_entry_corrections ADD COLUMN IF NOT EXISTS evidence text;

ALTER TABLE journal_entry_corrections DROP CONSTRAINT IF EXISTS journal_entry_corrections_kind_check;
ALTER TABLE journal_entry_corrections ADD CONSTRAINT journal_entry_corrections_kind_check
  CHECK (kind IN ('ap_recode', 'ap_line_recode', 'ap_hold_prior_periods', 'run_correction', 'recorded_correction_link'));

ALTER TABLE journal_entry_corrections DROP CONSTRAINT IF EXISTS journal_entry_corrections_recorded_link_check;
ALTER TABLE journal_entry_corrections ADD CONSTRAINT journal_entry_corrections_recorded_link_check
  CHECK (kind <> 'recorded_correction_link' OR (correcting_je_id IS NOT NULL AND correcting_je_id <> corrected_je_id AND original_je_id = corrected_je_id
    AND accounting_run_id IS NULL AND length(btrim(coalesce(evidence, ''))) >= 10 AND length(btrim(reason)) >= 10));

CREATE OR REPLACE FUNCTION journal_entry_corrections_recorded_link_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE a record; b record;
BEGIN
  IF NEW.kind <> 'recorded_correction_link' THEN RETURN NEW; END IF;
  SELECT community_id, status, reverses_je_id INTO a FROM journal_entries WHERE id = NEW.corrected_je_id;
  SELECT community_id, status, reverses_je_id INTO b FROM journal_entries WHERE id = NEW.correcting_je_id;
  IF a.community_id IS DISTINCT FROM NEW.community_id OR b.community_id IS DISTINCT FROM NEW.community_id THEN
    RAISE EXCEPTION 'journal_entry_corrections: both entries must belong to community %', NEW.community_id;
  END IF;
  IF a.status IS DISTINCT FROM 'posted' OR b.status IS DISTINCT FROM 'posted' THEN
    RAISE EXCEPTION 'journal_entry_corrections: only posted entries are linked';
  END IF;
  IF b.reverses_je_id IS NOT NULL THEN
    RAISE EXCEPTION 'journal_entry_corrections: the correcting entry is a reversal; the reversal chain already links it';
  END IF;
  IF NOT EXISTS (
    SELECT 1
      FROM (SELECT account_id, sum(debit_cents - credit_cents) AS n FROM journal_entry_lines WHERE journal_entry_id = NEW.corrected_je_id GROUP BY account_id) x
      JOIN (SELECT account_id, sum(debit_cents - credit_cents) AS n FROM journal_entry_lines WHERE journal_entry_id = NEW.correcting_je_id GROUP BY account_id) y USING (account_id)
     WHERE x.n <> 0 AND x.n = -y.n) THEN
    RAISE EXCEPTION 'journal_entry_corrections: the two entries do not offset (opposite and equal) on any account; not linked';
  END IF;
  RETURN NEW;
END;
$fn$;
DROP TRIGGER IF EXISTS trg_journal_entry_corrections_recorded_link_guard ON journal_entry_corrections;
CREATE TRIGGER trg_journal_entry_corrections_recorded_link_guard BEFORE INSERT ON journal_entry_corrections
  FOR EACH ROW EXECUTE FUNCTION journal_entry_corrections_recorded_link_guard();

COMMENT ON TABLE journal_entry_corrections IS 'association_record: one row per correction of a posted journal entry (invoice, original entry, entry corrected, correcting entry, replacement, actor, time, reason). kind run_correction: an owner-authorized accounting run item (accounting_run_id, run_item_id). kind recorded_correction_link: a correcting entry posted outside a run, linked by a named actor with the reason and the evidence (migration 601). The bank reconciliation pairs the correcting and corrected entries as internal when opposite and equal on the cash account. Append-only (migrations 503, 588, 601).';

COMMIT;
