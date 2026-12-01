-- ============================================================================
-- 623_recognition_scheduled_date.sql  (Ed 2026-12-01)
-- ----------------------------------------------------------------------------
-- Ed: "The prepaid process needs to distinguish between: Approval of a prepaid expense schedule. The scheduled
-- recognition date. Actual expense recognition." and "Recognition must follow the actual service period and approved
-- recognition schedule."
--
-- The defect: approving a cutoff deferral recognized the schedule's months at once, dated the 1st of each month (a
-- 12/05 event expensed on 12/01, before it happened), and the monthly run dated prepaid amortization on the 1st.
-- post_recognition_period() only checked that the date fell in the month and the period was open; it accepted a
-- date before the service and a date in the future. The code no longer posts at approval (lib/accounting/
-- cutoff_adjustments) and dates every month by recognition_engine.postingDateFor; this makes the database refuse
-- anything else.
--
-- recognition_scheduled_date(schedule_type, period_start, period_end, month) (immutable, read only): the scheduled
-- date of a month's recognition, the mirror of recognition_engine.postingDateFor:
--   deferred_revenue  the 1st of the month, or the covered period's start date in the month it starts in (unchanged:
--                     a prorated charge is never released before it exists);
--   prepaid_expense   the last day of service in the month (accrual close policy, CUT-03: recognized in the period
--                     incurred, never early): the month end for a monthly service or in-force coverage, the service
--                     date for a one-time event, the coverage end date in the final partial month.
-- recognition_today(): today in the associations' time zone (America/Chicago).
--
-- post_recognition_period() is re-created from 609 (+ 612's SECURITY DEFINER) with three added refusals, after the
-- existing schedule / month / duplicate / total checks: a posting date before the scheduled date, a month whose
-- scheduled date has not arrived, and a posting date in the future. With no posting date it now defaults to the
-- scheduled date (was the 1st). Every other check and the posting itself are unchanged.
--
-- Record ownership: association_record. No rows change; no posted journal entry is touched (Canyon Gate's December
-- entries posted 12/01 are decided separately). Not applied by the PR.
-- ============================================================================
BEGIN;

CREATE OR REPLACE FUNCTION recognition_today()
RETURNS date
LANGUAGE sql
STABLE
SET search_path = public
AS $$ SELECT (now() AT TIME ZONE 'America/Chicago')::date $$;

CREATE OR REPLACE FUNCTION recognition_scheduled_date(p_schedule_type text, p_period_start date, p_period_end date, p_month date)
RETURNS date
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT CASE
    WHEN p_schedule_type = 'prepaid_expense' THEN
      CASE WHEN p_period_end IS NOT NULL AND p_period_end >= x.m AND p_period_end < x.e THEN p_period_end ELSE x.e END
    ELSE
      CASE WHEN p_period_start IS NOT NULL AND date_trunc('month', p_period_start)::date = x.m AND p_period_start > x.m THEN p_period_start ELSE x.m END
  END
  FROM (SELECT date_trunc('month', p_month)::date AS m, (date_trunc('month', p_month) + interval '1 month - 1 day')::date AS e) x
$$;

CREATE OR REPLACE FUNCTION post_recognition_period(p_schedule_id uuid, p_period_month date, p_actor text, p_posting_date date DEFAULT NULL)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  s recognition_schedules%ROWTYPE; m date := date_trunc('month', p_period_month)::date; amt bigint; done bigint; pd date;
  per record; bal record; is_rev boolean; seq int; srcref text; ref text; je_id uuid; pid uuid;
  accts uuid[] := '{}'; amts bigint[] := '{}'; labels text[] := '{}'; seg record; segsum bigint := 0; i int; a record; ln int := 0; remaining_after bigint;
  ctl_pos text; bal_line uuid; sd date; today date := recognition_today();
BEGIN
  IF coalesce(btrim(p_actor), '') = '' THEN RAISE EXCEPTION 'recognition posting needs who is posting it'; END IF;
  SELECT * INTO s FROM recognition_schedules WHERE id = p_schedule_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'schedule % not found', p_schedule_id; END IF;
  IF s.status <> 'active' THEN RAISE EXCEPTION 'schedule is % (only an active schedule posts)', s.status; END IF;
  SELECT scheduled_cents INTO amt FROM recognition_schedule_periods WHERE schedule_id = s.id AND period_month = m;
  IF amt IS NULL THEN RAISE EXCEPTION 'month % is not in this schedule', to_char(m, 'YYYY-MM'); END IF;
  IF amt = 0 THEN RAISE EXCEPTION 'nothing is scheduled for %', to_char(m, 'YYYY-MM'); END IF;
  IF EXISTS (SELECT 1 FROM recognition_postings WHERE schedule_id = s.id AND period_month = m AND kind = 'recognition' AND reversed_by_posting_id IS NULL) THEN
    RAISE EXCEPTION 'already recognized: % for %', s.description, to_char(m, 'YYYY-MM');
  END IF;
  SELECT coalesce(sum(amount_cents), 0) INTO done FROM recognition_postings WHERE schedule_id = s.id;
  IF done + amt > s.recognize_amount_cents THEN RAISE EXCEPTION 'recognition would exceed the schedule total'; END IF;
  -- 623: the scheduled date of the month (recognition_scheduled_date), and only once it has arrived.
  sd := recognition_scheduled_date(s.schedule_type, s.period_start, s.period_end, m);
  pd := coalesce(p_posting_date, sd);
  IF date_trunc('month', pd)::date <> m THEN RAISE EXCEPTION 'the posting date must fall in the recognition month %', to_char(m, 'YYYY-MM'); END IF;
  IF pd < sd THEN RAISE EXCEPTION 'the posting date % is before the scheduled recognition date % of % for % (recognized in the period incurred, never early)', pd, sd, s.description, to_char(m, 'YYYY-MM'); END IF;
  IF today < sd THEN RAISE EXCEPTION 'not yet due: % for % is recognized on or after % (today is %)', s.description, to_char(m, 'YYYY-MM'), sd, today; END IF;
  IF pd > today THEN RAISE EXCEPTION 'the posting date % is in the future (today is %)', pd, today; END IF;
  SELECT id, fiscal_year INTO per FROM accounting_periods
   WHERE community_id = s.community_id AND period_start <= pd AND period_end >= pd AND status IN ('open', 'reopened')
   ORDER BY period_start LIMIT 1;
  IF per IS NULL THEN RAISE EXCEPTION 'no open accounting period for % (closed periods take an adjusting entry)', pd; END IF;
  SELECT id, account_number, fund_id, is_active, is_summary INTO bal FROM chart_of_accounts WHERE id = s.balance_account_id;
  IF NOT coalesce(bal.is_active, false) OR coalesce(bal.is_summary, false) THEN RAISE EXCEPTION 'balance-sheet account % cannot take postings', bal.account_number; END IF;
  is_rev := s.schedule_type = 'deferred_revenue';

  -- Income-statement side: segments (rounding/stub absorbed by the largest), else the recognition account.
  FOR seg IN SELECT g.income_account_number, g.label, g.monthly_amount_cents FROM recognition_schedule_segments g WHERE g.schedule_id = s.id
             ORDER BY g.monthly_amount_cents DESC, g.id LOOP
    SELECT id INTO a FROM chart_of_accounts WHERE community_id = s.community_id AND account_number = seg.income_account_number;
    IF a IS NULL THEN RAISE EXCEPTION 'segment account % not in this community', seg.income_account_number; END IF;
    accts := accts || a.id; amts := amts || seg.monthly_amount_cents; labels := labels || coalesce(seg.label, seg.income_account_number);
    segsum := segsum + seg.monthly_amount_cents;
  END LOOP;
  IF array_length(accts, 1) IS NULL THEN
    IF s.recognition_account_id IS NULL THEN RAISE EXCEPTION 'schedule has no income-statement account'; END IF;
    accts := ARRAY[s.recognition_account_id]; amts := ARRAY[amt]; labels := ARRAY['recognition'];
  ELSE
    amts[1] := amts[1] + (amt - segsum);
    IF amts[1] < 0 THEN RAISE EXCEPTION 'segment split cannot absorb this month''s amount'; END IF;
  END IF;
  FOR i IN 1 .. array_length(accts, 1) LOOP
    SELECT community_id, account_number, account_type, fund_id, is_active, is_summary INTO a FROM chart_of_accounts WHERE id = accts[i];
    IF a.community_id <> s.community_id OR NOT coalesce(a.is_active, false) OR coalesce(a.is_summary, false) THEN RAISE EXCEPTION 'income-statement account % cannot take postings', a.account_number; END IF;
    IF a.account_type <> (CASE WHEN is_rev THEN 'revenue' ELSE 'expense' END) THEN RAISE EXCEPTION 'account % is not a % account', a.account_number, (CASE WHEN is_rev THEN 'revenue' ELSE 'expense' END); END IF;
    IF a.fund_id IS DISTINCT FROM bal.fund_id THEN RAISE EXCEPTION 'cross-fund recognition (% vs %) needs an interfund bridge; not posted', a.account_number, bal.account_number; END IF;
  END LOOP;

  -- Migration 609: when the balance account is a prepaid-expense control account, the posting goes in as the engine
  -- (the balance line carries its schedule as subsidiary detail, proven at commit).
  ctl_pos := gl_control_position(s.balance_account_id);
  IF ctl_pos = 'prepaid_expense' THEN PERFORM set_config('trusted.gl_subledger_writer', 'on', true); END IF;
  SELECT count(*) + 1 INTO seq FROM recognition_postings WHERE schedule_id = s.id AND period_month = m AND kind = 'recognition';
  srcref := 'recognition:' || s.id || ':' || to_char(m, 'YYYY-MM') || ':' || seq;
  ref := next_je_reference(s.community_id, per.fiscal_year);
  INSERT INTO journal_entries (community_id, period_id, posting_date, reference, description, source_module, source_reference,
                               total_debits_cents, total_credits_cents, status, notes)
  VALUES (s.community_id, per.id, pd, ref,
          s.description || ' — ' || CASE WHEN is_rev THEN 'revenue recognition' ELSE 'amortization' END || ' (' || to_char(m, 'YYYY-MM') || ')',
          'recognition', srcref, amt, amt, 'posted', 'Recognition schedule ' || s.id || '; posted by ' || btrim(p_actor))
  RETURNING id INTO je_id;
  FOR i IN 1 .. array_length(accts, 1) LOOP
    CONTINUE WHEN amts[i] = 0;
    ln := ln + 1;
    INSERT INTO journal_entry_lines (journal_entry_id, line_number, account_id, fund_id, debit_cents, credit_cents, memo)
    SELECT je_id, ln, accts[i], c.fund_id, CASE WHEN is_rev THEN 0 ELSE amts[i] END, CASE WHEN is_rev THEN amts[i] ELSE 0 END,
           s.description || ' — ' || labels[i]
    FROM chart_of_accounts c WHERE c.id = accts[i];
  END LOOP;
  INSERT INTO journal_entry_lines (journal_entry_id, line_number, account_id, fund_id, debit_cents, credit_cents, memo)
  VALUES (je_id, ln + 1, bal.id, bal.fund_id, CASE WHEN is_rev THEN amt ELSE 0 END, CASE WHEN is_rev THEN 0 ELSE amt END,
          s.description || ' — ' || CASE WHEN is_rev THEN 'unearned recognized' ELSE 'prepaid drawdown' END)
  RETURNING id INTO bal_line;
  IF ctl_pos = 'prepaid_expense' THEN
    INSERT INTO gl_subledger_details (community_id, journal_entry_id, journal_entry_line_id, account_id, position, kind, recognition_schedule_id, amount_cents, evidence, created_by)
    VALUES (s.community_id, je_id, bal_line, bal.id, 'prepaid_expense', 'prepaid_recognition', s.id, -amt, jsonb_build_object('period_month', m, 'source_reference', srcref), btrim(p_actor));
    PERFORM set_config('trusted.gl_subledger_writer', 'off', true);
  END IF;

  PERFORM set_config('trusted.recognition_post', 'on', true);
  INSERT INTO recognition_postings (schedule_id, period_month, journal_entry_id, amount_cents, kind, source_reference, actor)
  VALUES (s.id, m, je_id, amt, 'recognition', srcref, btrim(p_actor)) RETURNING id INTO pid;
  PERFORM set_config('trusted.recognition_post', 'off', true);
  INSERT INTO recognition_events (schedule_id, community_id, event, period_month, posting_id, journal_entry_id, amount_cents, detail, actor)
  VALUES (s.id, s.community_id, 'posted', m, pid, je_id, amt, jsonb_build_object('reference', ref, 'source_reference', srcref), btrim(p_actor));

  SELECT s.recognize_amount_cents - coalesce(sum(amount_cents), 0) INTO remaining_after FROM recognition_postings WHERE schedule_id = s.id;
  IF remaining_after = 0 THEN
    PERFORM set_config('trusted.recognition_unlock', 'on', true);
    UPDATE recognition_schedules SET status = 'fully_recognized' WHERE id = s.id;
    PERFORM set_config('trusted.recognition_unlock', 'off', true);
  END IF;
  RETURN pid;
END;
$$;

REVOKE ALL ON FUNCTION recognition_today() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION recognition_scheduled_date(text, date, date, date) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION post_recognition_period(uuid, date, text, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION recognition_today() TO service_role;
GRANT EXECUTE ON FUNCTION recognition_scheduled_date(text, date, date, date) TO service_role;
GRANT EXECUTE ON FUNCTION post_recognition_period(uuid, date, text, date) TO service_role;
COMMENT ON FUNCTION recognition_scheduled_date(text, date, date, date) IS 'The scheduled date of a month''s recognition: deferred revenue the 1st (or the covered period''s start in its first month); a prepaid expense the last day of service in the month. Mirrors recognition_engine.postingDateFor. Migration 623.';

COMMIT;
