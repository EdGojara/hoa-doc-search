-- ============================================================================
-- 620_ap_recode_status_repair.sql  (2026-11-30)
-- ----------------------------------------------------------------------------
-- A re-code left an unpaid bill VOIDED although its books are right. The AP re-code routes reverse the bill's
-- accrual (gl_void_entry) and post a replacement. gl_void_entry also voids an unpaid bill whose posting it
-- reverses (609), and the routes never put the bill's status back, so the bill sat voided with a live, correct
-- replacement accrual: staff could not approve or pay it. The routes are fixed in code (the replacement
-- accrual restores the bill's prior status in the same engine transaction); this migration repairs the bills
-- already left that way.
--
--   gl_ap_restore_recoded_status(p_invoice, p_actor, p_reason, p_evidence, p_dry_run)
--     Puts ONE such bill back to awaiting approval (voided_at / voided_reason cleared; the header account set to
--     the posting's expense account when the posting has exactly one expense line) and records the repair in
--     ap_invoice_restorations (610) with the actor, reason and evidence. It POSTS NOTHING: no journal entry, no
--     line, no subsidiary detail. Refused unless every one of these holds:
--       - the bill is voided and its void reason is a re-code's ('Re-coded ...' from the invoice re-code, or
--         'Line N re-coded ...' from the line re-code);
--       - its current posting is a POSTED ap_invoice entry that names the bill (source_reference), is not itself
--         a reversal and is not reversed;
--       - that entry is the bill's ONLY live accrual: every other ap_invoice entry naming the bill is voided by a
--         posted reversal;
--       - the entry credits AP for the bill by exactly the bill's total (payable detail) and its total equals the
--         bill's total;
--       - the bill is unpaid (no paid amount, no paid date, no live payment application).
--     p_dry_run (default true) runs every check and returns what it would do, writing nothing.
--
-- Record ownership: association_record (ap_invoice_restorations, 610). No existing rows change on apply.
-- ============================================================================
BEGIN;

CREATE OR REPLACE FUNCTION gl_ap_restore_recoded_status(p_invoice uuid, p_actor text, p_reason text, p_evidence jsonb, p_dry_run boolean DEFAULT true)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE i ap_invoices%ROWTYPE; j journal_entries%ROWTYPE; payable bigint; live integer; unreversed integer; paid bigint;
  voided_je uuid; reversal_je uuid; expense_acct uuid; expense_lines integer; rid uuid; ev jsonb;
BEGIN
  IF coalesce(btrim(p_actor), '') = '' THEN RAISE EXCEPTION 'who repairs the bill is required' USING ERRCODE = 'check_violation'; END IF;
  IF length(btrim(coalesce(p_reason, ''))) < 10 THEN RAISE EXCEPTION 'a reason (10+ characters) is required' USING ERRCODE = 'check_violation'; END IF;
  IF p_evidence IS NULL OR jsonb_typeof(p_evidence) <> 'object' OR p_evidence = '{}'::jsonb THEN RAISE EXCEPTION 'the evidence is required' USING ERRCODE = 'check_violation'; END IF;

  SELECT * INTO i FROM ap_invoices WHERE id = p_invoice FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'bill % not found', p_invoice USING ERRCODE = 'check_violation'; END IF;
  IF i.status <> 'voided' THEN RAISE EXCEPTION 'not_voided: the bill is %, not voided', i.status USING ERRCODE = 'check_violation'; END IF;
  IF NOT (coalesce(i.voided_reason, '') LIKE 'Re-coded %' OR coalesce(i.voided_reason, '') ~ '^Line [0-9]+ re-coded ') THEN
    RAISE EXCEPTION 'not_a_recode: the bill was not voided by a re-code (%); restore it another way', left(coalesce(i.voided_reason, '(no reason)'), 60) USING ERRCODE = 'check_violation';
  END IF;
  IF coalesce(i.amount_paid_cents, 0) <> 0 OR i.paid_at IS NOT NULL THEN RAISE EXCEPTION 'paid: a paid bill is not repaired here' USING ERRCODE = 'check_violation'; END IF;
  SELECT coalesce(sum(a.applied_cents), 0) INTO paid FROM ap_payment_applications a JOIN ap_payments p ON p.id = a.payment_id WHERE a.invoice_id = i.id AND coalesce(p.status, '') <> 'voided';
  IF paid <> 0 THEN RAISE EXCEPTION 'paid: payments are applied to the bill' USING ERRCODE = 'check_violation'; END IF;

  IF i.posting_journal_entry_id IS NULL THEN RAISE EXCEPTION 'no_posting: the bill has no posting entry' USING ERRCODE = 'check_violation'; END IF;
  SELECT * INTO j FROM journal_entries WHERE id = i.posting_journal_entry_id;
  IF j.id IS NULL OR j.community_id <> i.community_id OR j.status <> 'posted' THEN
    RAISE EXCEPTION 'posting_not_live: the bill''s posting entry is %, not a posted entry of its community', coalesce(j.status, 'missing') USING ERRCODE = 'check_violation';
  END IF;
  IF j.source_module <> 'ap_invoice' OR coalesce(j.source_reference, '') <> i.id::text OR j.reverses_je_id IS NOT NULL THEN
    RAISE EXCEPTION 'posting_not_the_bill: % is not an accrual entry naming this bill', j.reference USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM journal_entries r WHERE r.reverses_je_id = j.id AND r.status = 'posted') THEN
    RAISE EXCEPTION 'posting_reversed: % is reversed', j.reference USING ERRCODE = 'check_violation';
  END IF;
  IF j.total_credits_cents <> i.total_cents OR j.total_debits_cents <> i.total_cents THEN
    RAISE EXCEPTION 'amount_mismatch: % totals %, the bill %', j.reference, j.total_credits_cents, i.total_cents USING ERRCODE = 'check_violation';
  END IF;
  SELECT -coalesce(sum(amount_cents), 0) INTO payable FROM gl_subledger_details WHERE journal_entry_id = j.id AND ap_invoice_id = i.id AND position = 'payable';
  IF payable <> i.total_cents THEN
    RAISE EXCEPTION 'amount_mismatch: % credits AP % cents for the bill, not its total %', j.reference, payable, i.total_cents USING ERRCODE = 'check_violation';
  END IF;
  -- exactly one live accrual: every other accrual naming the bill is voided by a posted reversal
  SELECT count(*) INTO live FROM journal_entries e WHERE e.community_id = i.community_id AND e.source_module = 'ap_invoice' AND e.source_reference = i.id::text AND e.status = 'posted';
  SELECT count(*) INTO unreversed FROM journal_entries e WHERE e.community_id = i.community_id AND e.source_module = 'ap_invoice' AND e.source_reference = i.id::text AND e.id <> j.id
     AND NOT (e.status = 'voided' AND EXISTS (SELECT 1 FROM journal_entries r WHERE r.id = e.void_reversal_je_id AND r.reverses_je_id = e.id AND r.status = 'posted'))
     AND e.status <> 'draft';
  IF live <> 1 OR unreversed <> 0 THEN
    RAISE EXCEPTION 'not_one_accrual: the bill has % live accrual(s) and % other entr(ies) not voided by a reversal', live, unreversed USING ERRCODE = 'check_violation';
  END IF;
  SELECT e.id, e.void_reversal_je_id INTO voided_je, reversal_je FROM journal_entries e
   WHERE e.community_id = i.community_id AND e.source_module = 'ap_invoice' AND e.source_reference = i.id::text AND e.status = 'voided'
   ORDER BY e.voided_at DESC NULLS LAST LIMIT 1;
  IF EXISTS (SELECT 1 FROM ap_invoice_restorations WHERE restoring_journal_entry_id = j.id) THEN
    RAISE EXCEPTION 'already_recorded: a restoration already names %', j.reference USING ERRCODE = 'check_violation';
  END IF;
  -- the header account follows the posting when the posting has one expense line
  SELECT count(*), min(l.account_id::text)::uuid INTO expense_lines, expense_acct FROM journal_entry_lines l
   WHERE l.journal_entry_id = j.id AND l.debit_cents > 0 AND gl_control_position(l.account_id) IS NULL;
  IF expense_lines <> 1 THEN expense_acct := NULL; END IF;

  ev := p_evidence || jsonb_build_object('kind', 'recode_status_repair', 'posts_nothing', true, 'posting_entry', j.reference, 'posting_entry_id', j.id,
          'voided_entry_id', voided_je, 'reversal_entry_id', reversal_je, 'payable_cents', payable, 'prior_status', i.status,
          'prior_voided_at', i.voided_at, 'prior_voided_reason', i.voided_reason, 'prior_coded_gl_account_id', i.coded_gl_account_id, 'coded_gl_account_id', coalesce(expense_acct, i.coded_gl_account_id));
  IF p_dry_run THEN
    RETURN jsonb_build_object('dry_run', true, 'ok', true, 'invoice_id', i.id, 'would_set', jsonb_build_object('status', 'awaiting_approval', 'voided_at', NULL, 'voided_reason', NULL,
             'coded_gl_account_id', coalesce(expense_acct, i.coded_gl_account_id)), 'evidence', ev);
  END IF;

  PERFORM set_config('trusted.gl_subledger_writer', 'on', true);
  UPDATE ap_invoices SET status = 'awaiting_approval', voided_at = NULL, voided_reason = NULL,
         coded_gl_account_id = coalesce(expense_acct, coded_gl_account_id), updated_at = now()
   WHERE id = i.id;
  INSERT INTO ap_invoice_restorations (community_id, invoice_id, restoring_journal_entry_id, voided_journal_entry_id, voided_at, voided_reason, actor, reason, evidence)
  VALUES (i.community_id, i.id, j.id, voided_je, i.voided_at, i.voided_reason, btrim(p_actor), btrim(p_reason), ev)
  RETURNING id INTO rid;
  PERFORM set_config('trusted.gl_subledger_writer', 'off', true);
  RETURN jsonb_build_object('dry_run', false, 'ok', true, 'invoice_id', i.id, 'restoration_id', rid, 'status', 'awaiting_approval', 'posting_entry', j.reference, 'evidence', ev);
END $fn$;

REVOKE ALL ON FUNCTION gl_ap_restore_recoded_status(uuid, text, text, jsonb, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION gl_ap_restore_recoded_status(uuid, text, text, jsonb, boolean) TO service_role;

COMMIT;
