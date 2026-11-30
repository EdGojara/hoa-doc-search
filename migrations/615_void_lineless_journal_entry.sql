-- ============================================================================
-- 615: void a posted journal-entry HEADER that has no lines (no GL effect)
-- ----------------------------------------------------------------------------
-- The zero-total-header defect (migration 529's scar) left posted journal_entries headers with NO
-- lines. Close check GL-02 rightly blocks a period on them (a counted entry with no lines), and its
-- rule does not change here: a lineless header keeps blocking until it is voided.
--
-- The ordinary void (gl_void_entry, 599/609) posts a REVERSAL; a header with no lines has nothing to
-- reverse, and 529's guard (journal_entries_posted_guard) refuses posted -> voided without a reversal.
-- This migration adds the ONE engine path for that case:
--
--   gl_lineless_void_blockers(p_je)  read only: why the entry cannot be voided this way (empty = it can)
--   gl_void_lineless_entry(...)      voids it: status 'voided', voided_at, voided_by_user_id, void_reason;
--                                    no reversal; one audit row in journal_entry_edits (actor + evidence)
--
-- Refused when the entry has any line, any gl_subledger_details row, any AP / AR / subsidiary link (a
-- row of another table that references it by foreign key, an owner-ledger row naming it, an entry that
-- names it as its void reversal), sits in a closed or locked period, or is not posted. Idempotent: an
-- entry already voided is a no-op. A reason (10+ characters), evidence (basis 10+ characters) and the
-- actor are required.
--
-- 529's guard is extended in place with exactly one permitted transition: posted -> voided with no
-- reversal, only inside gl_void_lineless_entry (transaction-local trusted.lineless_void = 'on') and only
-- while the entry has no lines (re-checked by the guard itself). Everything else in the guard is
-- unchanged. 502's close guard is unchanged (a closed month still refuses the flip).
--
-- A voided entry with no reversal is not counted (close_ledger_facts / je_status.countsInGl), so it
-- leaves GL-02; GL-07 lists it as a warning for its own month, by design.
--
-- Record ownership: no new table. journal_entry_edits rows are association_record (the books' audit).
-- Called by lib/accounting/posting.js voidLinelessJournalEntry, from a Kat journal-entry run item
-- (void_lineless_journal_entry_id: correction class, standing authority).
-- ============================================================================
BEGIN;

-- ---------------------------------------------------------------- 529's guard, one more transition
CREATE OR REPLACE FUNCTION journal_entries_posted_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.status IS DISTINCT FROM 'draft' THEN
    IF NEW.status = 'draft' THEN
      RAISE EXCEPTION 'posted_lines_immutable: % (%) cannot be turned back into a draft; post a correcting entry instead', OLD.reference, OLD.status
        USING ERRCODE = 'P0001';
    END IF;
    -- A void is final: its reversal is live, so un-voiding would count the entry twice.
    IF OLD.status = 'voided' AND (NEW.status IS DISTINCT FROM 'voided' OR NEW.void_reversal_je_id IS DISTINCT FROM OLD.void_reversal_je_id) THEN
      RAISE EXCEPTION 'posted_lines_immutable: % is voided; a void is final (post a new entry instead)', OLD.reference
        USING ERRCODE = 'P0001';
    END IF;
    -- Neither 'voided' without its reversal nor 'superseded' counts in balances
    -- (lib/accounting/je_status.js countsInGl), so a status flip alone must never
    -- take a posted entry off the books.
    -- posted -> voided: only with its reversal recorded (the same rule as 502), except an entry with NO lines
    -- voided by gl_void_lineless_entry (migration 615): it has no GL effect, so nothing leaves the books.
    IF OLD.status = 'posted' AND NEW.status = 'voided'
       AND NOT (NEW.void_reversal_je_id IS NOT NULL
                AND EXISTS (SELECT 1 FROM journal_entries r WHERE r.id = NEW.void_reversal_je_id AND r.reverses_je_id = NEW.id))
       AND NOT (NEW.void_reversal_je_id IS NULL
                AND coalesce(current_setting('trusted.lineless_void', true), '') = 'on'
                AND NOT EXISTS (SELECT 1 FROM journal_entry_lines l WHERE l.journal_entry_id = NEW.id)) THEN
      RAISE EXCEPTION 'posted_lines_immutable: % can only be voided by a reversal entry that is already posted (void_reversal_je_id must name an entry that reverses it)', OLD.reference
        USING ERRCODE = 'P0001';
    END IF;
    -- posted -> superseded: only by a conversion, which names itself.
    IF OLD.status = 'posted' AND NEW.status = 'superseded' AND nullif(btrim(coalesce(NEW.superseded_by_conversion, '')), '') IS NULL THEN
      RAISE EXCEPTION 'posted_lines_immutable: % can only be superseded by a conversion (superseded_by_conversion is required)', OLD.reference
        USING ERRCODE = 'P0001';
    END IF;
    -- superseded is final: restoring it would count it again beside the conversion's
    -- replacement entries. The one exception is a reviewed conversion rollback that
    -- sets the transaction-local flag trusted.conversion_restore = 'on' (no
    -- application writer does; only an owner-run, reviewed SQL transaction).
    IF OLD.status = 'superseded' AND NEW.status IS DISTINCT FROM 'superseded'
       AND NOT (NEW.status = 'posted' AND coalesce(current_setting('trusted.conversion_restore', true), '') = 'on') THEN
      RAISE EXCEPTION 'posted_lines_immutable: % is superseded by conversion %; it is not restored (a reviewed conversion rollback sets trusted.conversion_restore)', OLD.reference, OLD.superseded_by_conversion
        USING ERRCODE = 'P0001';
    END IF;
    IF (NEW.community_id, NEW.posting_date, NEW.period_id, NEW.total_debits_cents, NEW.total_credits_cents, NEW.reverses_je_id)
       IS DISTINCT FROM (OLD.community_id, OLD.posting_date, OLD.period_id, OLD.total_debits_cents, OLD.total_credits_cents, OLD.reverses_je_id) THEN
      RAISE EXCEPTION 'posted_lines_immutable: % (%) keeps its community, date, period, amounts and reversal link; post a correcting entry instead', OLD.reference, OLD.status
        USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION journal_entries_posted_guard() IS
  'A non-draft journal entry never returns to draft, a void is final, and its community, posting date, period, totals and reverses_je_id never change. Metadata, the void flip with its reversal, a conversion''s superseded flip, and (mig 615) the void of an entry with NO lines inside gl_void_lineless_entry are allowed; posted -> voided otherwise needs its reversal, posted -> superseded needs superseded_by_conversion, superseded is final unless trusted.conversion_restore is set. (migs 529, 615)';

-- ---------------------------------------------------------------- why an entry cannot be voided as lineless
-- Read only. Empty array = it can. One text per reason, plain English (shown to Kat / Amanda as is).
CREATE OR REPLACE FUNCTION gl_lineless_void_blockers(p_je uuid) RETURNS text[]
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $fn$
DECLARE o journal_entries%ROWTYPE; out text[] := '{}'; n bigint; r record; per text;
BEGIN
  SELECT * INTO o FROM journal_entries WHERE id = p_je;
  IF NOT FOUND THEN RETURN ARRAY['the entry does not exist']; END IF;
  IF o.status = 'voided' THEN RETURN '{}'; END IF;            -- already voided: the void is a no-op
  IF o.status <> 'posted' THEN out := out || format('%s is %s; only a posted entry is voided', o.reference, o.status); END IF;
  SELECT count(*) INTO n FROM journal_entry_lines WHERE journal_entry_id = o.id;
  IF n > 0 THEN out := out || format('%s has %s line(s), so it moves the GL; void it with its reversal (the ordinary void), not this path', o.reference, n); END IF;
  SELECT count(*) INTO n FROM gl_subledger_details WHERE journal_entry_id = o.id;
  IF n > 0 THEN out := out || format('%s carries %s subsidiary-ledger detail row(s)', o.reference, n); END IF;
  -- Every row of another table that references this entry by foreign key (AP / AR / receipts / recognition /
  -- corrections / bank rec ...), except an entry that merely REVERSES it (reverses_je_id: e.g. the conversion's
  -- neutralization of it, which stands on its own lines) and this void's own audit trail (journal_entry_edits).
  FOR r IN
    SELECT c.conrelid::regclass::text AS tbl, a.attname AS col
      FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
     WHERE c.contype = 'f' AND c.confrelid = 'public.journal_entries'::regclass AND array_length(c.conkey, 1) = 1
       AND NOT (c.conrelid = 'public.journal_entries'::regclass AND a.attname = 'reverses_je_id')
       AND NOT (c.conrelid = 'public.journal_entry_lines'::regclass)
       AND NOT (c.conrelid = 'public.gl_subledger_details'::regclass)
       AND c.conrelid::regclass::text NOT IN ('journal_entry_edits', 'public.journal_entry_edits')
  LOOP
    EXECUTE format('SELECT count(*) FROM %s WHERE %I = $1', r.tbl, r.col) INTO n USING o.id;
    IF n > 0 THEN out := out || format('%s is linked from %s.%s (%s row(s))', o.reference, r.tbl, r.col, n); END IF;
  END LOOP;
  -- An owner-ledger row naming the entry without the foreign key (pre-engine rows carry it in raw_row_jsonb).
  SELECT count(*) INTO n FROM homeowner_transactions WHERE community_id = o.community_id AND raw_row_jsonb->>'journal_entry_id' = o.id::text;
  IF n > 0 THEN out := out || format('%s is named by %s owner-ledger row(s)', o.reference, n); END IF;
  -- The period: a closed or locked month (or books closed through a later date) is never changed.
  IF close_is_locked(o.community_id, o.period_id, o.posting_date) THEN
    out := out || format('%s is dated %s in a closed period; it cannot be voided', o.reference, o.posting_date);
  ELSE
    SELECT status INTO per FROM accounting_periods WHERE community_id = o.community_id AND period_start <= o.posting_date AND period_end >= o.posting_date LIMIT 1;
    IF per IS NOT NULL AND per NOT IN ('open', 'reopened') THEN out := out || format('%s is dated %s in a %s period; it cannot be voided', o.reference, o.posting_date, per); END IF;
  END IF;
  IF community_books_closed_reason(o.community_id) IS NOT NULL THEN out := out || format('the books are closed: %s', community_books_closed_reason(o.community_id)); END IF;
  RETURN out;
END $fn$;

COMMENT ON FUNCTION gl_lineless_void_blockers(uuid) IS
  'Read only (mig 615): why a journal entry cannot be voided as a lineless header (lines, subsidiary detail, AP/AR or other links, closed period, not posted). Empty = it can; already voided = empty (no-op).';

-- ---------------------------------------------------------------- the void
CREATE OR REPLACE FUNCTION gl_void_lineless_entry(p_je uuid, p_community uuid, p_reason text, p_evidence jsonb, p_actor text, p_user uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE o journal_entries%ROWTYPE; why text[]; aid uuid;
BEGIN
  IF length(btrim(coalesce(p_reason, ''))) < 10 THEN RAISE EXCEPTION 'lineless_void: a void reason (10+ characters) is required' USING ERRCODE = 'check_violation'; END IF;
  IF p_evidence IS NULL OR jsonb_typeof(p_evidence) <> 'object' OR length(btrim(coalesce(p_evidence->>'basis', ''))) < 10 THEN
    RAISE EXCEPTION 'lineless_void: evidence with its basis (10+ characters) is required' USING ERRCODE = 'check_violation';
  END IF;
  IF length(btrim(coalesce(p_actor, ''))) < 3 THEN RAISE EXCEPTION 'lineless_void: the actor is required' USING ERRCODE = 'check_violation'; END IF;
  SELECT * INTO o FROM journal_entries WHERE id = p_je FOR UPDATE;
  IF NOT FOUND OR o.community_id IS DISTINCT FROM p_community THEN RAISE EXCEPTION 'lineless_void: entry % is not an entry of this community', p_je USING ERRCODE = 'check_violation'; END IF;
  IF o.status = 'voided' THEN
    RETURN jsonb_build_object('already', true, 'entry', to_jsonb(o));
  END IF;
  why := gl_lineless_void_blockers(o.id);
  IF coalesce(array_length(why, 1), 0) > 0 THEN
    RAISE EXCEPTION 'lineless_void: %', array_to_string(why, '; ') USING ERRCODE = 'check_violation';
  END IF;
  PERFORM set_config('trusted.lineless_void', 'on', true);
  UPDATE journal_entries SET status = 'voided', voided_at = now(), voided_by_user_id = p_user, void_reason = left(btrim(p_reason), 2000) WHERE id = o.id;
  PERFORM set_config('trusted.lineless_void', 'off', true);
  INSERT INTO journal_entry_edits (journal_entry_id, community_id, edited_by_user_id, edited_by_name, reason, changes)
  VALUES (o.id, o.community_id, p_user, left(btrim(p_actor), 300), left(btrim(p_reason), 2000),
          jsonb_build_object('kind', 'lineless_void', 'status', jsonb_build_object('before', o.status, 'after', 'voided'),
                             'lines', 0, 'gl_effect_cents', 0, 'reversal', NULL, 'header_debits_cents', o.total_debits_cents, 'header_credits_cents', o.total_credits_cents,
                             'evidence', p_evidence))
  RETURNING id INTO aid;
  RETURN jsonb_build_object('already', false, 'audit_id', aid, 'entry', (SELECT to_jsonb(j) FROM journal_entries j WHERE j.id = o.id));
END $fn$;

COMMENT ON FUNCTION gl_void_lineless_entry(uuid, uuid, text, jsonb, text, uuid) IS
  'Mig 615: void a POSTED journal entry that has NO lines (no GL effect): no reversal; voided_at, voided_by_user_id, void_reason set; actor and evidence in journal_entry_edits. Refused on any line, subsidiary detail, link or closed period (gl_lineless_void_blockers). Already voided = no-op.';

REVOKE ALL ON FUNCTION gl_lineless_void_blockers(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION gl_void_lineless_entry(uuid, uuid, text, jsonb, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION gl_lineless_void_blockers(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION gl_void_lineless_entry(uuid, uuid, text, jsonb, text, uuid) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
