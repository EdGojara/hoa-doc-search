-- ============================================================================
-- 628_lopf_quail_ridge_native_interest.sql  (Ed 2026-12-01)
-- ----------------------------------------------------------------------------
-- Lakes of Pine Forest and Quail Ridge: trustEd-native late interest from the 8/1/2026 cutover
-- (no interest policy row existed for either, so no interest has been calculated since then).
--
-- Authority, Ed Gojara 2026-12-01: "For LOPF, prepare the interest runs using the historically
-- established 10% annual rate with no grace period. For Quail Ridge, prepare the interest runs at the
-- documented 12% annual rate beginning August 1, 2026."
--   Lakes of Pine Forest  10% per annum (1000 bps), grace 0 days.
--   Quail Ridge           12% per annum (1200 bps), grace 30 days (First Amendment (1995) 5(h)),
--                         from 8/1/2026 (the GL cutover; recorded as effective_from).
-- Both: assessment principal only, income GL 4030, principal and receipts as of the prior month-end
-- (calc_cutoff prior_month_end), the default receipt-gap guard (max_receipt_gap_days not set: 5 days).
--
-- ORDERING: apply this only AFTER the interest pause (PR #628: interest never posts under standing
-- authority; lib/authorization/standing_rules PAUSED) is merged and live on /version. With the pause
-- live, these rows let Kat PREPARE interest runs; every run stays prepared for the owner's own approval.
-- auto_post stays false (no posting path reads it).
--
-- Quail Ridge has no bank_reconciliation automation row: its interest runs are blocked
-- (payment_history_unverified) until one is configured, so interest is never charged on an
-- unverified payment history. Lakes of Pine Forest's bank reconciliation row already exists.
--
-- Changes no journal entry, ledger row or balance. Record ownership: workpaper (Bedrock configuration).
-- ============================================================================
BEGIN;

INSERT INTO community_accounting_automation (community_id, process, enabled, auto_post, settings, updated_by)
SELECT p.community_id::uuid, 'interest', true, false, p.settings::jsonb, 'Migration 628 (Ed 2026-12-01)'
  FROM (VALUES
    ('a0000000-0000-4000-8000-000000000002', '{"rate_bps": 1000, "grace_days": 0, "due_offset_days": 0, "income_account_number": "4030", "calc_cutoff": "prior_month_end", "authority": "Ed Gojara 2026-12-01: \"For LOPF, prepare the interest runs using the historically established 10% annual rate with no grace period.\""}'),
    ('a0000000-0000-4000-8000-000000000005', '{"rate_bps": 1200, "grace_days": 30, "due_offset_days": 0, "income_account_number": "4030", "calc_cutoff": "prior_month_end", "effective_from": "2026-08-01", "authority": "Ed Gojara 2026-12-01: \"For Quail Ridge, prepare the interest runs at the documented 12% annual rate beginning August 1, 2026.\" Grace 30 days: First Amendment (1995) 5(h)."}')
  ) AS p(community_id, settings)
ON CONFLICT (community_id, process) DO NOTHING;

COMMIT;
