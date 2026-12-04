-- ============================================================================
-- 650_bank_remittance_accounts.sql  (Ed 2026-11-23 design, from PR #427 574; 2026-12-04)
-- ----------------------------------------------------------------------------
-- Record ownership: association_record (which lot a bank payment account belongs to).
--
-- NewFirst's lockbox and e-payment files carry the account number the bank holds,
-- usually a number from before Vantaca (C3). A person confirms once, with evidence,
-- which lot it is; Kat's payment-file intake (lib/banking/payment_file_intake) uses CONFIRMED rows only.
--   proposed   suggested from a source (e.g. the C3 lot list); never used to match
--   confirmed  confirmed with evidence (confirmed_by + confirmed_at required). Ed 12/4: Kat confirms under her standing
--              authority when the records agree (the source's lot and owner name, the current owner, earlier receipts);
--              where they conflict (an ownership change, an ambiguous lot) the row stays proposed with review_reason set,
--              for Amanda's review. "Do not require individual manual approval of 2,535 mappings when the supporting
--              records agree."
--   retired    no longer valid; kept, never deleted (a lot sold, a number reused)
-- One live (proposed or confirmed) row per association code and bank account.
--
-- Additive only: one new, empty table. Nothing posts or changes because of it.
-- ============================================================================
BEGIN;

CREATE TABLE IF NOT EXISTS bank_remittance_accounts (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  community_id        UUID NOT NULL REFERENCES communities(id) ON DELETE RESTRICT,
  property_id         UUID NOT NULL REFERENCES properties(id) ON DELETE RESTRICT,
  bank                TEXT NOT NULL DEFAULT 'newfirst' CHECK (bank IN ('newfirst')),
  association_code    TEXT NOT NULL CHECK (association_code ~ '^[0-9]{3,6}$'),
  remittance_account  TEXT NOT NULL CHECK (remittance_account ~ '^[0-9A-Za-z]{1,16}$'),
  vantaca_account_id  TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'confirmed', 'retired')),
  evidence            TEXT NOT NULL CHECK (length(btrim(evidence)) >= 10),
  proposed_by         TEXT NOT NULL,
  -- What the source record says (the C3 report row), kept so the confirmation can be re-checked from the database alone.
  source_owner_name   TEXT,
  source_address      TEXT,
  source_status       TEXT,
  -- Kat's check: the last time she compared the row with the records, and why it is held (null when it agrees).
  checked_by          TEXT,
  checked_at          TIMESTAMPTZ,
  review_reason       TEXT,
  confirmed_by        TEXT,
  confirmed_at        TIMESTAMPTZ,
  confirmed_provenance TEXT CHECK (confirmed_provenance IS NULL OR confirmed_provenance IN ('teammate_independent', 'teammate_with_human_approval', 'claude_code_assisted', 'claude_code_direct')),
  retired_by          TEXT,
  retired_at          TIMESTAMPTZ,
  retired_reason      TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT bank_remittance_accounts_confirmed CHECK (status <> 'confirmed' OR (confirmed_by IS NOT NULL AND confirmed_at IS NOT NULL)),
  CONSTRAINT bank_remittance_accounts_retired CHECK (status <> 'retired' OR (retired_by IS NOT NULL AND retired_at IS NOT NULL AND retired_reason IS NOT NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_bank_remittance_accounts_live
  ON bank_remittance_accounts (bank, association_code, remittance_account) WHERE status <> 'retired';
CREATE INDEX IF NOT EXISTS idx_bank_remittance_accounts_community ON bank_remittance_accounts (community_id);
CREATE INDEX IF NOT EXISTS idx_bank_remittance_accounts_property ON bank_remittance_accounts (property_id);

CREATE OR REPLACE TRIGGER trg_bank_remittance_accounts_updated BEFORE UPDATE ON bank_remittance_accounts
  FOR EACH ROW EXECUTE FUNCTION trusted_set_updated_at();

ALTER TABLE bank_remittance_accounts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON bank_remittance_accounts FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON bank_remittance_accounts TO service_role;

COMMENT ON TABLE bank_remittance_accounts IS 'association_record. Bank payment-file account number -> lot. Only confirmed rows are used to match a payment; rows are retired, never deleted.';

COMMIT;
