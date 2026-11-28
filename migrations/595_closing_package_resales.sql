-- 595: supersedes 594 (identical content, one fix). 594 failed on apply with "syntax error at end of input":
-- in PL/pgSQL an IF condition is read up to the first THEN, so an unparenthesized CASE WHEN ... THEN
-- inside the condition cut it short. The CASE is now parenthesized. 594 was never applied (it rolled back)
-- and is not to be applied; migrations on main are immutable, so the fix is this new file.
--
-- (was 594) Resale closings in the owner closing package (Ed 2026-11-28)
--
-- Ed: "Reese completes the outstanding ownership transfers using the actual settlement dates. Kat
-- records all outstanding closing charges ... Where interest is necessary to settle a specific
-- closing or correctly allocate a payment, calculate it as part of that transaction."
--
-- The closing package (lib/home_sales/transfer_package, migrations 583 and 592) carried builder
-- closings only; a resale (non-builder) closing had no AI path. It now also carries a resale whose
-- scanned closing packet is on file, under the SAME owner authorization (scope closing_packages, one
-- approval for the community's package). Each authorization item now records its closing_kind
-- ('builder' or 'resale'). A resale has NO proration (builder prorations never apply to it).
--
-- accounting_run_approve_closing_package approved capitalization fees ('capfee-<id>') and pre-cutover
-- buyer shares ('clospro-<id>'). It now also approves, for an authorized RESALE item only:
--   'closfee-<proposal>-<code>'   a transfer fee the association configures (e.g. a buyer fee at
--       transfer): the item lists that fee code at exactly the entry's amount, on the authorized lot;
--   'closint-<proposal>-<YYYY-MM>' the interest that settles the closing for one month (a charge, or
--       a credit of interest charged to the seller for a month the buyer owned the lot): the item lists
--       that month at exactly the entry's amount and direction, on the authorized lot and the
--       authorized seller tenure, tagged with that month.
-- Every check of 583/592 stays (authorized, unexpired, same community, transfer completed). Any other
-- entry id is still refused. A capitalization fee and a pre-cutover buyer share are checked exactly
-- as before. No guard is weakened.
--
-- closing_package_resale_supported(): the application offers the resale path only after this migration.
--
-- Configuration: community_accounting_automation gains process 'closing_fees' (settings.fees =
-- [{ code, label, amount_cents, account_number, payable_by, applies_to, evidence }]). Seeded for
-- Waterview Estates: the Adopt A School Fund fee, $61.50 payable by the buyer at a resale, credited to
-- 4050 Adopt a School Income (the fee the prior books charged every buyer at transfer, "Adopt A School
-- Fund - RE: Ownership Transfer", and that the owner-authorized Kat run of 2026-11-28 charged on ten
-- resales). Only seeded when no closing_fees row exists.
--
-- Record ownership: association_record (the owner's authorization of the association's receivables,
-- and the association's fee configuration).
BEGIN;

CREATE OR REPLACE FUNCTION closing_package_resale_supported() RETURNS boolean
LANGUAGE sql IMMUTABLE AS $fn$ SELECT true $fn$;

ALTER TABLE community_accounting_automation DROP CONSTRAINT IF EXISTS community_accounting_automation_process_check;
ALTER TABLE community_accounting_automation ADD CONSTRAINT community_accounting_automation_process_check
  CHECK (process IN ('recognition', 'interest', 'bank_reconciliation', 'account_reconciliation', 'closing_fees'));

INSERT INTO community_accounting_automation (community_id, process, enabled, auto_post, settings, updated_by)
SELECT 'a0000000-0000-4000-8000-000000000001', 'closing_fees', true, false,
  jsonb_build_object('fees', jsonb_build_array(jsonb_build_object(
    'code', 'adopt_a_school', 'label', 'Adopt A School Fund', 'amount_cents', 6150, 'account_number', '4050',
    'payable_by', 'buyer', 'applies_to', jsonb_build_array('resale'),
    'evidence', 'Charged by the prior books to every buyer at transfer (Adopt A School Fund - RE: Ownership Transfer, $61.50); paid by the title companies at closing; charged on ten resales under the owner-authorized Kat run of 2026-11-28'))),
  'migration 595'
WHERE EXISTS (SELECT 1 FROM communities WHERE id = 'a0000000-0000-4000-8000-000000000001')
  AND NOT EXISTS (SELECT 1 FROM community_accounting_automation WHERE community_id = 'a0000000-0000-4000-8000-000000000001' AND process = 'closing_fees');

CREATE OR REPLACE FUNCTION accounting_run_approve_closing_package(p_authorization uuid, p_run_id uuid, p_agent_id text, p_agent_label text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE a owner_authorizations%ROWTYPE; r accounting_runs%ROWTYPE; e jsonb; item jsonb; pid text; st text; lbl text; inc jsonb := '[]'::jsonb; kind text;
  sub text; line jsonb;
BEGIN
  IF length(btrim(coalesce(p_agent_id, ''))) = 0 THEN RAISE EXCEPTION 'the executing agent is required' USING ERRCODE = 'check_violation'; END IF;
  SELECT * INTO a FROM owner_authorizations WHERE id = p_authorization FOR SHARE;
  IF NOT FOUND OR a.status <> 'authorized' OR a.scope <> 'closing_packages' THEN RAISE EXCEPTION 'no authorized owner authorization of a closing package %', p_authorization USING ERRCODE = 'check_violation'; END IF;
  IF now() > a.expires_at THEN RAISE EXCEPTION 'the owner authorization expired at %', a.expires_at USING ERRCODE = 'check_violation'; END IF;
  SELECT * INTO r FROM accounting_runs WHERE id = p_run_id FOR UPDATE;
  IF NOT FOUND OR r.status <> 'prepared' OR r.process <> 'journal_entry' THEN RAISE EXCEPTION 'run % is not a prepared journal-entry run', p_run_id USING ERRCODE = 'check_violation'; END IF;
  IF r.community_id::text IS DISTINCT FROM (a.items->0->>'community_id') THEN RAISE EXCEPTION 'run % is for another community', p_run_id USING ERRCODE = 'check_violation'; END IF;
  IF jsonb_array_length(coalesce(r.preview->'items', '[]'::jsonb)) = 0 THEN RAISE EXCEPTION 'run % has no entries', p_run_id USING ERRCODE = 'check_violation'; END IF;
  FOR e IN SELECT * FROM jsonb_array_elements(r.preview->'items') LOOP
    sub := NULL;
    IF coalesce(e->>'id', '') ~ '^capfee-' THEN kind := 'capfee'; pid := substr(e->>'id', 8);
    ELSIF coalesce(e->>'id', '') ~ '^clospro-' THEN kind := 'clospro'; pid := substr(e->>'id', 9);
    ELSIF coalesce(e->>'id', '') ~ '^closfee-[0-9a-f-]{36}-[a-z0-9_]{1,40}$' THEN kind := 'closfee'; pid := substr(e->>'id', 9, 36); sub := substr(e->>'id', 46);
    ELSIF coalesce(e->>'id', '') ~ '^closint-[0-9a-f-]{36}-[0-9]{4}-(0[1-9]|1[0-2])$' THEN kind := 'closint'; pid := substr(e->>'id', 9, 36); sub := substr(e->>'id', 46);
    ELSE RAISE EXCEPTION 'entry % is not a capitalization fee, a pre-cutover buyer share, a resale transfer fee or resale settlement interest of this package', e->>'id' USING ERRCODE = 'check_violation';
    END IF;
    item := NULL;
    SELECT x INTO item FROM jsonb_array_elements(a.items) x WHERE x->>'proposal_id' = pid;
    IF item IS NULL THEN RAISE EXCEPTION 'the owner did not authorize the transfer of entry %', e->>'id' USING ERRCODE = 'check_violation'; END IF;
    IF (e->'homeowner'->>'property_id') IS DISTINCT FROM (item->>'property_id') THEN
      RAISE EXCEPTION 'entry % differs from what the owner authorized', e->>'id' USING ERRCODE = 'check_violation'; END IF;
    IF kind = 'capfee' AND (e->>'amount_cents') IS DISTINCT FROM (item->>'capitalization_cents') THEN
      RAISE EXCEPTION 'entry % differs from what the owner authorized', e->>'id' USING ERRCODE = 'check_violation'; END IF;
    IF kind = 'clospro' AND (coalesce(item->>'accounting_path', '') <> 'package_entry'
        OR (e->>'amount_cents') IS DISTINCT FROM (item->>'proration_entry_cents')
        OR (item->>'proration_entry_cents') IS DISTINCT FROM (item->>'homeowner_due_cents')) THEN
      RAISE EXCEPTION 'entry % differs from what the owner authorized', e->>'id' USING ERRCODE = 'check_violation'; END IF;
    IF kind IN ('closfee', 'closint') AND coalesce(item->>'closing_kind', '') <> 'resale' THEN
      RAISE EXCEPTION 'entry % belongs to a resale, and the authorized transfer is not one', e->>'id' USING ERRCODE = 'check_violation'; END IF;
    IF kind = 'closfee' THEN
      line := NULL;
      SELECT f INTO line FROM jsonb_array_elements(coalesce(item->'fees', '[]'::jsonb)) f WHERE f->>'code' = sub;
      IF line IS NULL OR (e->>'amount_cents') IS DISTINCT FROM (line->>'amount_cents') OR coalesce(e->'homeowner'->>'kind', '') <> 'charge' THEN
        RAISE EXCEPTION 'entry % differs from what the owner authorized', e->>'id' USING ERRCODE = 'check_violation'; END IF;
    END IF;
    IF kind = 'closint' THEN
      line := NULL;
      SELECT x INTO line FROM jsonb_array_elements(coalesce(item->'settlement_interest', '[]'::jsonb)) x WHERE x->>'month' = sub;
      IF line IS NULL OR coalesce(line->>'cents', '') !~ '^-?[0-9]+$' OR (line->>'cents')::bigint = 0
          OR (e->>'amount_cents') IS DISTINCT FROM abs((line->>'cents')::bigint)::text
          OR coalesce(e->'homeowner'->>'kind', '') <> (CASE WHEN (line->>'cents')::bigint > 0 THEN 'charge' ELSE 'credit' END)
          OR (e->'homeowner'->>'corrects_month') IS DISTINCT FROM sub
          OR (e->'homeowner'->>'tenure_id') IS DISTINCT FROM (item->>'seller_tenure_id') THEN
        RAISE EXCEPTION 'entry % differs from what the owner authorized', e->>'id' USING ERRCODE = 'check_violation'; END IF;
    END IF;
    SELECT status INTO st FROM ownership_change_proposals WHERE id = pid::uuid;
    IF st IS DISTINCT FROM 'approved' THEN RAISE EXCEPTION 'the transfer of entry % is not completed', e->>'id' USING ERRCODE = 'check_violation'; END IF;
    inc := inc || jsonb_build_array(e->>'id');
  END LOOP;
  lbl := a.authorized_by_email || ' (authorized by email reply, owner authorization ' || a.id::text || '; executed by ' || coalesce(nullif(btrim(p_agent_label), ''), p_agent_id) || ')';
  UPDATE accounting_runs SET status = 'approved', approved_by = lbl, approved_at = now() WHERE id = p_run_id;
  INSERT INTO accounting_run_events (run_id, event, actor, detail)
  VALUES (p_run_id, 'approved', lbl, jsonb_build_object('channel', 'owner_authorization', 'authorization_id', a.id, 'scope', a.scope, 'authorized_by_user_id', a.authorized_by_user_id,
    'authorized_by_email', a.authorized_by_email, 'authorized_at', a.authorized_at, 'evidence_message_id', a.evidence->>'internet_message_id',
    'items_sha256', a.items_sha256, 'include', inc, 'executed_by', p_agent_id));
  RETURN jsonb_build_object('run_id', p_run_id, 'approver', lbl, 'include', inc, 'authorized_by_user_id', a.authorized_by_user_id,
    'authorized_by_email', a.authorized_by_email, 'authorization_id', a.id);
END;
$fn$;

REVOKE ALL ON FUNCTION accounting_run_approve_closing_package(uuid, uuid, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION closing_package_resale_supported() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION accounting_run_approve_closing_package(uuid, uuid, text, text), closing_package_resale_supported() TO service_role;

COMMIT;
