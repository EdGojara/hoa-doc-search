-- ============================================================================
-- 593_still_creek_native_interest.sql  (Ed 2026-11-28)
-- ----------------------------------------------------------------------------
-- Still Creek Ranch: trustEd-native late interest from the 8/1/2026 cutover (no policy row existed,
-- so no interest has been calculated since then).
--
-- Authority: Ed Gojara 2026-11-28 confirmed 10% per annum. Declaration Art. XIV.E.2: an Assessment
-- not paid within thirty (30) days after the due date bears interest from the due date at the lesser
-- of 18% or the maximum non-usurious rate; the Collection Policy applies the Declaration rate.
-- Settings follow the backtest of the legacy (Vantaca) 2026 history: 10%/12 on unpaid assessment
-- principal only, receipts applied to delinquent assessments first, 30-day grace from the due date,
-- principal and receipts as of the RUN date (no prior-month-end cutoff: the legacy system charged
-- the 1/1 annual assessment on 2/1 and counted receipts dated on the 1st), rounded to the cent.
--
-- Rows (Kat prepares; nothing posts without the owner's in-app approval; auto_post stays false):
--   interest             enabled, the settings above (lib/ar/monthly_interest.js). closing_charge_sources:
--                        the builder share billed at conversion and the prorations billed at a builder
--                        closing are collected by the title company at settlement; past due, they make
--                        the owner an exception for review, never a clean charge (the legacy system
--                        never charged interest on builder lots).
--   bank_reconciliation  enabled for Operating Checking (GL 1000), the association's only bank account:
--                        the interest run is blocked until the prior month's reconciliation is complete,
--                        so interest is never charged on an unverified payment history (same as 562).
--
-- Changes no journal entry, ledger row or balance. Record ownership: workpaper (Bedrock configuration).
-- ============================================================================
BEGIN;

INSERT INTO community_accounting_automation (community_id, process, enabled, auto_post, settings, updated_by)
SELECT 'a0000000-0000-4000-8000-000000000006', p.process, true, false, p.settings::jsonb, 'Migration 593 (Ed 2026-11-28)'
  FROM (VALUES
    ('interest', '{"rate_bps": 1000, "grace_days": 30, "due_offset_days": 0, "income_account_number": "4030", "closing_charge_sources": ["conversion_builder", "transfer_proration"], "authority": "Ed Gojara 2026-11-28: 10% per annum confirmed (Vantaca history: monthly 10%/12 on assessment principal). Declaration Art. XIV.E.2: Assessments unpaid 30 days after the due date bear interest from the due date at the lesser of 18% or the maximum non-usurious rate"}'),
    ('bank_reconciliation', '{"bank_account_ids": ["52cf2b77-4277-4b11-9e3f-60177f419f5f"], "bank_fee_account": "5010"}')
  ) AS p(process, settings)
ON CONFLICT (community_id, process) DO NOTHING;

COMMIT;
