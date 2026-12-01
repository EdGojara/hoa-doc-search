-- ============================================================================
-- 628_lopf_quail_ridge_native_interest.sql  (Ed 2026-12-01)
-- ----------------------------------------------------------------------------
-- (1) Interest policy rows for Lakes of Pine Forest and Quail Ridge; (2) the standard calculation cutoff
-- (prior_month_end) recorded on Canyon Gate's and Still Creek's existing rows.
--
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
-- Every interest run stays blocked until each account that receives homeowner payments (decided from
-- evidence, lib/banking/homeowner_receiving_accounts) is reconciled for the prior month-end. For Quail Ridge
-- those are its Operating account and QR CAP RSV (homeowner checks are deposited there); neither is set up
-- for Kat's reconciliation yet (it has no bank_reconciliation automation row).
--
-- Standard cutoff, Ed Gojara 2026-12-01: "Standardize the interest calculation methodology across all
-- associations using eligible outstanding assessment principal as of the preceding month-end, regardless
-- of the actual execution date. Preserve each association's authorized interest rate and grace period.
-- For December 1 interest, the calculation cutoff is November 30." Canyon Gate and Still Creek were the
-- only rows calculating at the run date; they get calc_cutoff prior_month_end and nothing else changes
-- (rate, grace, due offset, income account, closing sources and authority are kept). Waterview already
-- has it. The engine also defaults to prior_month_end (lib/ar/monthly_interest cutoffFor), so a policy
-- without calc_cutoff cannot silently differ; this records the standard on the rows themselves.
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

UPDATE community_accounting_automation
   SET settings = settings || '{"calc_cutoff": "prior_month_end", "calc_cutoff_authority": "Ed Gojara 2026-12-01: standardize on eligible assessment principal as of the preceding month-end, regardless of the execution date; rate and grace unchanged"}'::jsonb,
       updated_by = 'Migration 628 (Ed 2026-12-01)'
 WHERE community_id IN ('a0000000-0000-4000-8000-000000000003', 'a0000000-0000-4000-8000-000000000006')
   AND process = 'interest'
   AND settings->>'calc_cutoff' IS DISTINCT FROM 'prior_month_end';

COMMIT;
