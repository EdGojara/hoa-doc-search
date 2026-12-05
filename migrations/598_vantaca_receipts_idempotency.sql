-- ============================================================================
-- 598_vantaca_receipts_idempotency.sql  (Ed 2026-10-31; reconcile-first rework Ed 2026-12-03)
-- ----------------------------------------------------------------------------
-- Ed 2026-12-03: "First reconcile each proposed receipt against trustEd homeowner ledgers, Vantaca receipt IDs,
-- deposit registers, bank settlements and existing GL entries. ... Preserve idempotency, association-specific fund
-- accounting, transaction dates, audit trails and closed-period protections. Do not manufacture bank deposits or
-- duplicate GL postings."
--
-- lib/ar/vantaca_receipts.js reconciles every Vantaca receipt into one bucket (a already in trustEd, b missing,
-- c duplicate in the Vantaca data, d unmatched deposit, e incomplete evidence) and posts only bucket b, through
-- the accounting engine (gl_post_entry, migration 599), one GL entry per receipt. This migration adds:
--   1. uq_journal_entries_vantaca_receipt_ref: one GL entry per Vantaca receipt (source_reference 'VRCPT:...').
--      The receipt identity (homeowner_receipt_identities, source 'vantaca', reference 'vantaca_receipt:<ref>',
--      unique since 599) is the second, owner-level guard.
--   2. vantaca_receipt_reconciliation_runs / _items: the reconciliation as a workpaper. One run per execution
--      (dry run recorded on request, every posting run always), one item per receipt line, per further copy of a
--      line, and per bank deposit with no receipt detail, with its bucket, reason and evidence. Kat verifies a
--      posting run from these rows and investigates c, d and e from them. Append-only: a later run is a new run.
--   3. Two report types on vantaca_imports (the original files are kept there, association_record).
--
-- Additive only. No existing row qualifies for the index (no 'VRCPT:' references); no row changes.
-- Record ownership: runs and items = workpaper.
-- ============================================================================
BEGIN;

CREATE UNIQUE INDEX IF NOT EXISTS uq_journal_entries_vantaca_receipt_ref
  ON journal_entries (community_id, source_reference)
  WHERE source_reference LIKE 'VRCPT:%';

CREATE TABLE IF NOT EXISTS vantaca_receipt_reconciliation_runs (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  community_id  uuid        NOT NULL REFERENCES communities(id) ON DELETE RESTRICT,
  mode          text        NOT NULL CHECK (mode IN ('dry_run', 'post')),
  window_from   date        NOT NULL,
  window_to     date        NOT NULL,
  run_by        text        NOT NULL CHECK (length(btrim(run_by)) > 0),
  sources       jsonb       NOT NULL DEFAULT '[]'::jsonb,
  totals        jsonb       NOT NULL,
  balance_effect jsonb      NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT vantaca_receipt_runs_window CHECK (window_from <= window_to)
);
CREATE INDEX IF NOT EXISTS ix_vantaca_receipt_runs_community ON vantaca_receipt_reconciliation_runs (community_id, created_at DESC);
COMMENT ON TABLE vantaca_receipt_reconciliation_runs IS 'workpaper: one Vantaca homeowner receipts reconciliation (dry run or posting run), its sources, bucket totals and effect on owner balances (mig 598). Append-only.';

CREATE TABLE IF NOT EXISTS vantaca_receipt_reconciliation_items (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id           uuid        NOT NULL REFERENCES vantaca_receipt_reconciliation_runs(id) ON DELETE RESTRICT,
  community_id     uuid        NOT NULL REFERENCES communities(id) ON DELETE RESTRICT,
  vantaca_ref      text        NOT NULL CHECK (length(btrim(vantaca_ref)) > 0),
  bucket           text        NOT NULL CHECK (bucket IN ('already_in_trusted', 'missing', 'duplicate_in_source', 'unmatched_deposit', 'incomplete_evidence',
                                                          'before_cutover', 'outside_window', 'not_homeowner_receipt')),
  reason           text,
  category         text        NOT NULL CHECK (category IN ('payment', 'returned_payment', 'owner_refund', 'processor_fee', 'unreadable', 'bank_deposit')),
  source_report    text        CHECK (source_report IS NULL OR source_report IN ('vantaca_pay_payouts', 'deposit_register', 'bank_statement')),
  vantaca_account  text,
  property_id      uuid        REFERENCES properties(id) ON DELETE RESTRICT,
  transaction_date date        NOT NULL,
  settlement_date  date,
  amount_cents     bigint      NOT NULL,
  check_number     text,
  evidence         jsonb       NOT NULL DEFAULT '{}'::jsonb,
  posting_status   text        CHECK (posting_status IS NULL OR posting_status IN ('posted', 'already_posted', 'refused_closed_period', 'failed')),
  journal_entry_id uuid        REFERENCES journal_entries(id) ON DELETE RESTRICT,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT vantaca_receipt_items_posting CHECK (posting_status IS NULL OR bucket = 'missing'),
  CONSTRAINT vantaca_receipt_items_posted_entry CHECK (posting_status IS DISTINCT FROM 'posted' OR journal_entry_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS ix_vantaca_receipt_items_run ON vantaca_receipt_reconciliation_items (run_id, bucket);
CREATE INDEX IF NOT EXISTS ix_vantaca_receipt_items_ref ON vantaca_receipt_reconciliation_items (community_id, vantaca_ref);
COMMENT ON TABLE vantaca_receipt_reconciliation_items IS 'workpaper: one Vantaca receipt line (or bank deposit without receipt detail) of a reconciliation run, its bucket (a-e or out of scope), reason, evidence and posting result (mig 598). Append-only.';

CREATE OR REPLACE FUNCTION vantaca_receipt_reconciliation_append_only() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  RAISE EXCEPTION 'a Vantaca receipt reconciliation is append-only; record a new run instead' USING ERRCODE = 'check_violation';
END $fn$;
DROP TRIGGER IF EXISTS trg_vantaca_receipt_runs_append_only ON vantaca_receipt_reconciliation_runs;
CREATE TRIGGER trg_vantaca_receipt_runs_append_only BEFORE UPDATE OR DELETE ON vantaca_receipt_reconciliation_runs FOR EACH ROW EXECUTE FUNCTION vantaca_receipt_reconciliation_append_only();
DROP TRIGGER IF EXISTS trg_vantaca_receipt_items_append_only ON vantaca_receipt_reconciliation_items;
CREATE TRIGGER trg_vantaca_receipt_items_append_only BEFORE UPDATE OR DELETE ON vantaca_receipt_reconciliation_items FOR EACH ROW EXECUTE FUNCTION vantaca_receipt_reconciliation_append_only();

ALTER TABLE vantaca_receipt_reconciliation_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE vantaca_receipt_reconciliation_items ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON vantaca_receipt_reconciliation_runs FROM anon, authenticated;
REVOKE ALL ON vantaca_receipt_reconciliation_items FROM anon, authenticated;
GRANT SELECT, INSERT ON vantaca_receipt_reconciliation_runs TO service_role;
GRANT SELECT, INSERT ON vantaca_receipt_reconciliation_items TO service_role;

ALTER TABLE vantaca_imports DROP CONSTRAINT IF EXISTS vantaca_imports_report_type_check;
ALTER TABLE vantaca_imports
  ADD CONSTRAINT vantaca_imports_report_type_check
  CHECK (report_type IS NULL OR report_type IN (
    'ar_aging',
    'gl_export',
    'ap_ledger',
    'bank_reconciliation',
    'check_register',
    'owner_statement',
    'transaction_history',
    'trial_balance',
    'vendor_history',
    'budget_actual',
    'unknown',
    'vantaca_pay_payouts',   -- this migration
    'deposit_register'       -- this migration
  ));

NOTIFY pgrst, 'reload schema';

COMMIT;
