-- ============================================================================
-- 591_prepaid_assessments_role_guard.sql  (2026-11-28)
-- ----------------------------------------------------------------------------
-- Migration 590 maps each association's Prepaid Assessments account (2400, a
-- credit-normal liability) to the new account role 'prepaid_assessments'. The
-- role guard (mig 469, last replaced by 524) accepts a credit-normal liability
-- only for 'unidentified_receipts' and requires a debit-normal asset for every
-- other role, so 590 failed ("role prepaid_assessments needs a debit-normal
-- asset account (2400 is liability/credit)") and rolled back.
--
-- This widens the liability branch to 'prepaid_assessments' too, exactly as 524
-- did for 'unidentified_receipts'. Every other role still needs a debit-normal
-- asset. Apply this BEFORE 590. It does not depend on 590: the guard only runs
-- on role rows, and no 'prepaid_assessments' row can exist until 590 adds the
-- role to the CHECK constraint. Body is 524's, only the role list widened.
-- No journal entries, balances, ledger rows or role rows change.
-- ============================================================================
BEGIN;

CREATE OR REPLACE FUNCTION community_account_roles_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
DECLARE a chart_of_accounts%ROWTYPE;
BEGIN
  SELECT * INTO a FROM chart_of_accounts WHERE id = NEW.account_id;
  IF NOT FOUND OR a.community_id <> NEW.community_id THEN RAISE EXCEPTION 'account % is not in community %', NEW.account_id, NEW.community_id; END IF;
  IF a.is_summary OR NOT a.is_active THEN RAISE EXCEPTION 'account % must be active and postable for role %', a.account_number, NEW.role; END IF;
  IF NEW.role IN ('unidentified_receipts', 'prepaid_assessments') THEN
    IF a.account_type <> 'liability' OR a.normal_balance <> 'credit' THEN
      RAISE EXCEPTION 'role % needs a credit-normal liability account (% is %/%)', NEW.role, a.account_number, a.account_type, a.normal_balance;
    END IF;
  ELSIF a.account_type <> 'asset' OR a.normal_balance <> 'debit' THEN
    RAISE EXCEPTION 'role % needs a debit-normal asset account (% is %/%)', NEW.role, a.account_number, a.account_type, a.normal_balance;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;

COMMIT;
