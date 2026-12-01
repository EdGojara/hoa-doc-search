-- ============================================================================
-- 632_quail_ridge_interest_ten_percent.sql  (Ed 2026-12-01)
-- ----------------------------------------------------------------------------
-- Quail Ridge late interest: 12% per annum (migration 628) becomes 10% per annum.
--
-- Authority, Ed Gojara 2026-12-01: "everyone should be 10%". Quail Ridge was the only
-- interest row not at 10% (1200 bps); every other association is already at 1000 bps.
--
-- Changes ONE row in place (community_accounting_automation, Quail Ridge, process interest):
--   settings.rate_bps            1200 -> 1000
--   settings.authority           Ed's words above, with the date
--   settings.previous_authority  the 628 authority text (12%), kept so the history is visible
-- Everything else is unchanged: grace_days 30, effective_from 2026-08-01, calc_cutoff
-- prior_month_end, due_offset_days 0, income account 4030, enabled, auto_post false. No Quail Ridge
-- interest run has been prepared or posted, so nothing is recalculated or corrected.
-- No row is added or removed. Changes no journal entry, ledger row or balance.
-- Record ownership: workpaper (Bedrock configuration).
-- ============================================================================
BEGIN;

UPDATE community_accounting_automation
   SET settings = settings
         || jsonb_build_object('rate_bps', 1000,
                               'authority', 'Ed Gojara 2026-12-01: "everyone should be 10%". Quail Ridge interest is 10% per annum (was 12%, migration 628).',
                               'previous_authority', settings->'authority'),
       updated_by = 'Migration 632 (Ed 2026-12-01)'
 WHERE community_id = 'a0000000-0000-4000-8000-000000000005'
   AND process = 'interest'
   AND (settings->>'rate_bps')::int = 1200;

COMMIT;
