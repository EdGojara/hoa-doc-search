-- 592: Pre-cutover builder closings in the owner closing package (Ed 2026-11-28)
--
-- The closing package (lib/home_sales/transfer_package, migration 583) now carries a builder closing
-- settled BEFORE the GL cutover whose packet is on file. The proration engine blocks it
-- (settlement_before_conversion_baseline): the builder's days were billed in the legacy books and
-- that billing stands, and the buyer's share (the engine's own homeowner_due_cents) is a Kat
-- journal entry of the package, dated the first open date (never before the cutover).
--
-- accounting_run_approve_closing_package approved only capitalization-fee entries ('capfee-<id>').
-- It now also approves a buyer-share entry ('clospro-<id>'), under the SAME checks plus one more:
--   * the owner authorized that transfer, and its item says it is a pre-cutover closing whose buyer
--     share is a package entry (accounting_path = 'package_entry');
--   * the entry's amount is exactly the authorized buyer share (proration_entry_cents, which equals
--     the item's homeowner_due_cents) and charges the authorized lot;
--   * the transfer has been completed.
-- Nothing else changes: any other entry id is still refused; a capitalization entry is checked
-- exactly as before. No guard is weakened.
--
-- closing_package_entries_supported(): the application asks it before offering the pre-cutover
-- path, so the path never appears before this migration is applied.
--
-- Record ownership: association_record (the owner's authorization of the association's receivables).
BEGIN;

CREATE OR REPLACE FUNCTION closing_package_entries_supported() RETURNS boolean
LANGUAGE sql IMMUTABLE AS $fn$ SELECT true $fn$;

CREATE OR REPLACE FUNCTION accounting_run_approve_closing_package(p_authorization uuid, p_run_id uuid, p_agent_id text, p_agent_label text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE a owner_authorizations%ROWTYPE; r accounting_runs%ROWTYPE; e jsonb; item jsonb; pid text; st text; lbl text; inc jsonb := '[]'::jsonb; kind text;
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
    IF coalesce(e->>'id', '') ~ '^capfee-' THEN kind := 'capfee'; pid := substr(e->>'id', 8);
    ELSIF coalesce(e->>'id', '') ~ '^clospro-' THEN kind := 'clospro'; pid := substr(e->>'id', 9);
    ELSE RAISE EXCEPTION 'entry % is not a capitalization fee or a pre-cutover buyer share of this package', e->>'id' USING ERRCODE = 'check_violation';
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
REVOKE ALL ON FUNCTION closing_package_entries_supported() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION accounting_run_approve_closing_package(uuid, uuid, text, text), closing_package_entries_supported() TO service_role;

COMMIT;
