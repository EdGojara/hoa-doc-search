-- ============================================================================
-- 621_journal_entry_corrections_vendor_change.sql  (2026-12-01)
-- ----------------------------------------------------------------------------
-- A posted AP bill booked to the wrong vendor is corrected the way a re-code is:
-- the live accrual is reversed (gl_void_entry, never deleted) and a replacement
-- with the SAME lines, accounts and amounts is posted naming the right vendor, in
-- the engine, with the bill's status kept. The link (bill, original entry,
-- reversal, replacement, actor, reason) is recorded as data in
-- journal_entry_corrections, which only accepted re-code and run kinds. This adds
-- the kind 'ap_vendor_change' so that correction can be recorded truthfully.
--
-- The case that needs it: an Amazon order booked to its marketplace seller (a
-- vendor created in error from the "Sold by" line). The bill's vendor is Amazon;
-- its posted lines still name the seller.
--
-- Only the CHECK constraint's allowed list changes (601's five kinds + the new
-- one). No row changes; existing rows all satisfy the new list.
-- Record ownership: association_record (unchanged).
-- ============================================================================
BEGIN;

ALTER TABLE journal_entry_corrections DROP CONSTRAINT IF EXISTS journal_entry_corrections_kind_check;
ALTER TABLE journal_entry_corrections ADD CONSTRAINT journal_entry_corrections_kind_check
  CHECK (kind IN ('ap_recode', 'ap_line_recode', 'ap_hold_prior_periods', 'run_correction', 'recorded_correction_link', 'ap_vendor_change'));

COMMENT ON CONSTRAINT journal_entry_corrections_kind_check ON journal_entry_corrections IS
  'Correction kinds: invoice and line re-codes, held prior periods, accounting-run corrections, recorded correction links (601), and ap_vendor_change (621: a posted bill moved to the right vendor by reversal and replacement with the same lines).';

COMMIT;
