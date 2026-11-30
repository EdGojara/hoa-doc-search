-- ============================================================================
-- 616_recognition_attach_cutoff_release.sql  (2026-11-29)
-- ----------------------------------------------------------------------------
-- A one-month cutoff deferral (Kat's cutoff corrections: Dr prepaid / Cr expense dated the month end, source
-- 'cutoff:<bill>:defer') is released the next month by the entry that reverses it ('cutoff:<bill>:reverse-defer',
-- reverses_je_id = the deferral). Kat registered a draft schedule for three of them at Lakes of Pine Forest
-- (High Tech Lawn, September, October and November 2026), but 607's attach refuses every reversal entry, so the
-- release could never be attached as the schedule's one recognition and the drafts could not be approved
-- (close check PPD-02).
--
-- recognition_is_cutoff_release(schedule, entry, month) (read only) is true exactly when the entry is the release of
-- THAT schedule's own one-month cutoff deferral:
--   * the schedule has one month, that month, and a source entry (recognition_schedules.source_journal_entry_id);
--   * the source entry is a posted cutoff deferral ('cutoff:%:defer') of the same community, dated before the
--     month, totalling the schedule's amount;
--   * the entry reverses that source entry (reverses_je_id), is posted, is not a recognition entry, and is dated in
--     the month.
-- recognition_attach_existing_postings() and recognition_postings_guard() are re-created from 607 with ONE change:
-- an entry that reverses another entry (or is a 'reversal' entry) is refused unless it is that release. Every other
-- 607 guard is unchanged and still applies to the release: the month is the schedule's and not yet recognized, the
-- total is never exceeded, the entry is posted, of the community, dated in the month, not itself reversed or
-- corrected, attached to no other posting, totals exactly the month's amount, moves the balance account by exactly
-- it in the schedule's direction, every other line is an expense / revenue account of the schedule's fund; a named
-- actor, a reason and evidence are required. Nothing is posted.
--
-- Record ownership: association_record. No existing rows change. Not applied by the PR: apply, then attach.
-- ============================================================================
BEGIN;

CREATE OR REPLACE FUNCTION recognition_is_cutoff_release(p_schedule_id uuid, p_journal_entry_id uuid, p_month date)
RETURNS boolean
LANGUAGE sql STABLE
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM recognition_schedules s
      JOIN journal_entries src ON src.id = s.source_journal_entry_id
      JOIN journal_entries rel ON rel.id = p_journal_entry_id
     WHERE s.id = p_schedule_id
       AND s.term_months = 1
       AND (SELECT count(*) FROM recognition_schedule_periods sp WHERE sp.schedule_id = s.id) = 1
       AND EXISTS (SELECT 1 FROM recognition_schedule_periods sp WHERE sp.schedule_id = s.id AND sp.period_month = date_trunc('month', p_month)::date AND sp.scheduled_cents = s.recognize_amount_cents)
       AND src.community_id = s.community_id AND src.status = 'posted'
       AND src.source_reference LIKE 'cutoff:%:defer'
       AND src.posting_date < date_trunc('month', p_month)::date
       AND src.total_debits_cents = s.recognize_amount_cents
       AND rel.community_id = s.community_id AND rel.status = 'posted'
       AND rel.reverses_je_id = src.id
       AND coalesce(rel.source_module, '') <> 'recognition'
       AND date_trunc('month', rel.posting_date)::date = date_trunc('month', p_month)::date
  );
$$;
REVOKE ALL ON FUNCTION recognition_is_cutoff_release(uuid, uuid, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION recognition_is_cutoff_release(uuid, uuid, date) TO service_role;
COMMENT ON FUNCTION recognition_is_cutoff_release(uuid, uuid, date) IS 'True when the entry is the release (the reversal, dated in the month) of the schedule''s own one-month cutoff deferral (cutoff:%:defer, dated before the month, equal to the schedule). Read only. Migration 616.';

CREATE OR REPLACE FUNCTION recognition_postings_guard() RETURNS trigger
LANGUAGE plpgsql AS $fn$
DECLARE s recognition_schedules%ROWTYPE; sched bigint; done bigint; j record; bal bigint; orig recognition_postings%ROWTYPE; attach boolean := recognition_flag('recognition_attach');
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'recognition postings are permanent; reverse instead (posting %)', OLD.id; END IF;
  IF NOT recognition_flag('recognition_post') THEN RAISE EXCEPTION 'recognition is posted only by post_recognition_period() / reverse_recognition_posting() / recognition_attach_existing_postings()'; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id <> OLD.id OR NEW.schedule_id <> OLD.schedule_id OR NEW.period_month <> OLD.period_month OR NEW.amount_cents <> OLD.amount_cents
       OR NEW.journal_entry_id <> OLD.journal_entry_id OR NEW.kind <> OLD.kind OR NEW.reverses_posting_id IS DISTINCT FROM OLD.reverses_posting_id
       OR OLD.reversed_by_posting_id IS NOT NULL OR NEW.reversed_by_posting_id IS NULL THEN
      RAISE EXCEPTION 'a posting is only ever marked once as reversed';
    END IF;
    RETURN NEW;
  END IF;
  SELECT * INTO s FROM recognition_schedules WHERE id = NEW.schedule_id;
  SELECT community_id, status, source_module, source_reference, total_debits_cents, reverses_je_id, reference INTO j FROM journal_entries WHERE id = NEW.journal_entry_id;
  IF j IS NULL OR j.community_id <> s.community_id OR j.status <> 'posted' THEN RAISE EXCEPTION 'posting must link a posted journal entry of the same community'; END IF;
  IF j.total_debits_cents <> abs(NEW.amount_cents) THEN RAISE EXCEPTION 'journal total % does not equal the posting %', j.total_debits_cents, abs(NEW.amount_cents); END IF;
  SELECT coalesce(sum(CASE WHEN (s.schedule_type = 'deferred_revenue') = (NEW.kind = 'recognition') THEN debit_cents ELSE credit_cents END), 0)
    INTO bal FROM journal_entry_lines WHERE journal_entry_id = NEW.journal_entry_id AND account_id = s.balance_account_id;
  IF bal <> abs(NEW.amount_cents) THEN RAISE EXCEPTION 'journal does not move the balance-sheet account by the posting amount'; END IF;
  SELECT coalesce(sum(amount_cents), 0) INTO done FROM recognition_postings WHERE schedule_id = NEW.schedule_id;
  IF NEW.kind = 'recognition' THEN
    IF s.status <> 'active' THEN RAISE EXCEPTION 'only an active schedule recognizes'; END IF;
    SELECT scheduled_cents INTO sched FROM recognition_schedule_periods WHERE schedule_id = NEW.schedule_id AND period_month = NEW.period_month;
    IF sched IS NULL THEN RAISE EXCEPTION 'month % is not in this schedule', NEW.period_month; END IF;
    IF NEW.amount_cents <> sched THEN RAISE EXCEPTION 'posting % differs from the scheduled % for %', NEW.amount_cents, sched, NEW.period_month; END IF;
    IF done + NEW.amount_cents > s.recognize_amount_cents THEN RAISE EXCEPTION 'recognition would exceed the schedule total (% + % > %)', done, NEW.amount_cents, s.recognize_amount_cents; END IF;
    IF attach THEN
      -- an existing entry attached by recognition_attach_existing_postings(): never a recognition or
      -- reversal entry, attached once, recorded with its reference and a reason
      -- 616: the one reversal that may attach is the release of the schedule's own one-month cutoff deferral
      IF j.source_module = 'recognition' OR ((j.source_module = 'reversal' OR j.reverses_je_id IS NOT NULL) AND NOT recognition_is_cutoff_release(NEW.schedule_id, NEW.journal_entry_id, NEW.period_month)) THEN
        RAISE EXCEPTION 'only an existing manual entry, or the release of the schedule''s own one-month cutoff deferral, is attached (% is a % entry)', j.reference, j.source_module;
      END IF;
      IF EXISTS (SELECT 1 FROM recognition_postings WHERE journal_entry_id = NEW.journal_entry_id) THEN RAISE EXCEPTION '% is already attached to a recognition posting', j.reference; END IF;
      IF NEW.source_reference IS DISTINCT FROM 'attached:' || j.reference OR coalesce(btrim(NEW.reason), '') = '' OR NEW.actor IS NULL THEN
        RAISE EXCEPTION 'an attached posting names its entry, the reason and the actor';
      END IF;
    ELSIF j.source_module <> 'recognition' OR j.source_reference NOT LIKE 'recognition:' || NEW.schedule_id || ':' || to_char(NEW.period_month, 'YYYY-MM') || ':%' THEN
      RAISE EXCEPTION 'journal is not the recognition entry for this schedule and month';
    END IF;
  ELSE
    SELECT * INTO orig FROM recognition_postings WHERE id = NEW.reverses_posting_id;
    IF orig.schedule_id <> NEW.schedule_id OR orig.period_month <> NEW.period_month OR orig.kind <> 'recognition' OR NEW.amount_cents <> -orig.amount_cents THEN
      RAISE EXCEPTION 'a reversal mirrors exactly one recognition posting';
    END IF;
    IF j.source_module <> 'reversal' OR j.reverses_je_id IS DISTINCT FROM orig.journal_entry_id THEN RAISE EXCEPTION 'reversal must link the journal that reverses the original'; END IF;
  END IF;
  RETURN NEW;
END;
$fn$;

CREATE OR REPLACE FUNCTION recognition_attach_existing_postings(p_schedule_id uuid, p_attachments jsonb, p_actor text, p_reason text, p_evidence jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  s recognition_schedules%ROWTYPE; a jsonb; m date; je_id uuid; je record; amt bigint; done bigint; moved bigint; bad int; pid uuid;
  approved boolean := false; out jsonb := '[]'::jsonb; is_rev boolean; remaining_after bigint;
BEGIN
  IF coalesce(btrim(p_actor), '') = '' THEN RAISE EXCEPTION 'attaching an existing posting needs who is attaching it'; END IF;
  IF length(btrim(coalesce(p_reason, ''))) < 10 THEN RAISE EXCEPTION 'the reason is required'; END IF;
  IF p_evidence IS NULL OR jsonb_typeof(p_evidence) <> 'object' OR p_evidence = '{}'::jsonb THEN RAISE EXCEPTION 'the evidence is required (a JSON object)'; END IF;
  IF p_attachments IS NULL OR jsonb_typeof(p_attachments) <> 'array' OR jsonb_array_length(p_attachments) = 0 THEN RAISE EXCEPTION 'name at least one month and its entry'; END IF;
  SELECT * INTO s FROM recognition_schedules WHERE id = p_schedule_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'schedule % not found', p_schedule_id; END IF;
  IF s.status = 'draft' THEN
    -- approved here, in the same transaction as the attachments: no run can post an attached month first
    UPDATE recognition_schedules SET status = 'active', approved_by = btrim(p_actor), approved_at = now() WHERE id = s.id;
    SELECT * INTO s FROM recognition_schedules WHERE id = p_schedule_id;
    approved := true;
  ELSIF s.status <> 'active' THEN
    RAISE EXCEPTION 'schedule is % (only a draft or active schedule takes attachments)', s.status;
  END IF;
  is_rev := s.schedule_type = 'deferred_revenue';
  FOR a IN SELECT value FROM jsonb_array_elements(p_attachments) LOOP
    m := date_trunc('month', (a->>'period_month')::date)::date;
    je_id := (a->>'journal_entry_id')::uuid;
    IF m IS NULL OR je_id IS NULL THEN RAISE EXCEPTION 'each attachment names period_month and journal_entry_id'; END IF;
    SELECT scheduled_cents INTO amt FROM recognition_schedule_periods WHERE schedule_id = s.id AND period_month = m;
    IF amt IS NULL OR amt = 0 THEN RAISE EXCEPTION 'nothing is scheduled for % in this schedule', to_char(m, 'YYYY-MM'); END IF;
    IF EXISTS (SELECT 1 FROM recognition_postings WHERE schedule_id = s.id AND period_month = m AND kind = 'recognition' AND reversed_by_posting_id IS NULL) THEN
      RAISE EXCEPTION 'already recognized: % for %', s.description, to_char(m, 'YYYY-MM');
    END IF;
    SELECT coalesce(sum(amount_cents), 0) INTO done FROM recognition_postings WHERE schedule_id = s.id;
    IF done + amt > s.recognize_amount_cents THEN RAISE EXCEPTION 'attaching % would exceed the schedule total', to_char(m, 'YYYY-MM'); END IF;
    SELECT id, community_id, status, reference, posting_date, source_module, reverses_je_id, total_debits_cents, total_credits_cents INTO je FROM journal_entries WHERE id = je_id;
    IF je.id IS NULL OR je.community_id <> s.community_id OR je.status <> 'posted' THEN RAISE EXCEPTION 'the entry for % must be a posted entry of this community', to_char(m, 'YYYY-MM'); END IF;
    IF date_trunc('month', je.posting_date)::date <> m THEN RAISE EXCEPTION '% is dated %, not in %', je.reference, je.posting_date, to_char(m, 'YYYY-MM'); END IF;
    IF je.source_module = 'recognition' OR ((je.source_module = 'reversal' OR je.reverses_je_id IS NOT NULL) AND NOT recognition_is_cutoff_release(s.id, je.id, m)) THEN
      RAISE EXCEPTION '% is a % entry that reverses another entry; only an existing manual entry, or the release of this schedule''s own one-month cutoff deferral, is attached', je.reference, coalesce(je.source_module, 'manual');
    END IF;
    IF EXISTS (SELECT 1 FROM journal_entries r WHERE r.reverses_je_id = je.id AND r.status = 'posted') THEN RAISE EXCEPTION '% has been reversed; not attached', je.reference; END IF;
    IF EXISTS (SELECT 1 FROM journal_entry_corrections c WHERE c.corrected_je_id = je.id) THEN RAISE EXCEPTION '% has a recorded correction; not attached', je.reference; END IF;
    IF EXISTS (SELECT 1 FROM recognition_postings WHERE journal_entry_id = je.id) THEN RAISE EXCEPTION '% is already attached to a recognition posting', je.reference; END IF;
    -- bounded: the whole entry is this month's amount, moved through the balance account in the schedule's direction
    IF je.total_debits_cents <> amt OR je.total_credits_cents <> amt THEN RAISE EXCEPTION '% totals %, but % is scheduled at % (the amounts must be equal)', je.reference, je.total_debits_cents, to_char(m, 'YYYY-MM'), amt; END IF;
    SELECT coalesce(sum(CASE WHEN is_rev THEN debit_cents - credit_cents ELSE credit_cents - debit_cents END), 0) INTO moved FROM journal_entry_lines WHERE journal_entry_id = je.id AND account_id = s.balance_account_id;
    IF moved <> amt THEN RAISE EXCEPTION '% moves the balance account by %, not the scheduled %', je.reference, moved, amt; END IF;
    SELECT count(*) INTO bad FROM journal_entry_lines l JOIN chart_of_accounts c ON c.id = l.account_id
     WHERE l.journal_entry_id = je.id AND l.account_id <> s.balance_account_id
       AND (c.account_type <> (CASE WHEN is_rev THEN 'revenue' ELSE 'expense' END) OR c.fund_id IS DISTINCT FROM s.fund_id);
    IF bad > 0 THEN RAISE EXCEPTION '% has a line that is not an % account of the schedule''s fund', je.reference, (CASE WHEN is_rev THEN 'revenue' ELSE 'expense' END); END IF;

    PERFORM set_config('trusted.recognition_post', 'on', true);
    PERFORM set_config('trusted.recognition_attach', 'on', true);
    INSERT INTO recognition_postings (schedule_id, period_month, journal_entry_id, amount_cents, kind, source_reference, reason, actor)
    VALUES (s.id, m, je.id, amt, 'recognition', 'attached:' || je.reference, btrim(p_reason), btrim(p_actor)) RETURNING id INTO pid;
    PERFORM set_config('trusted.recognition_attach', 'off', true);
    PERFORM set_config('trusted.recognition_post', 'off', true);
    INSERT INTO recognition_events (schedule_id, community_id, event, period_month, posting_id, journal_entry_id, amount_cents, detail, actor)
    VALUES (s.id, s.community_id, 'backfilled', m, pid, je.id, amt,
            jsonb_build_object('kind', 'attached_existing_posting', 'reference', je.reference, 'reason', btrim(p_reason), 'evidence', p_evidence, 'posted', false), btrim(p_actor));
    out := out || jsonb_build_object('period_month', m, 'posting_id', pid, 'journal_entry_id', je.id, 'reference', je.reference, 'amount_cents', amt);
  END LOOP;
  SELECT s.recognize_amount_cents - coalesce(sum(amount_cents), 0) INTO remaining_after FROM recognition_postings WHERE schedule_id = s.id;
  IF remaining_after = 0 THEN
    PERFORM set_config('trusted.recognition_unlock', 'on', true);
    UPDATE recognition_schedules SET status = 'fully_recognized' WHERE id = s.id;
    PERFORM set_config('trusted.recognition_unlock', 'off', true);
  END IF;
  RETURN jsonb_build_object('schedule_id', s.id, 'approved_here', approved, 'attached', out, 'remaining_cents', remaining_after, 'posted', false);
END;
$$;
REVOKE ALL ON FUNCTION recognition_attach_existing_postings(uuid, jsonb, text, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION recognition_attach_existing_postings(uuid, jsonb, text, text, jsonb) TO service_role;
COMMENT ON FUNCTION recognition_attach_existing_postings(uuid, jsonb, text, text, jsonb) IS 'Attaches existing manual entries to the months of a recognition schedule they already amortized (bounded: equal amounts, the balance account moved by exactly the month; evidence recorded); approves a draft in the same transaction; posts nothing. Migration 607; a one-month cutoff deferral''s own release may attach (migration 616).';

COMMIT;
