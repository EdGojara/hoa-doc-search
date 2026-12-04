-- ============================================================================
-- 652_legal_partial_approval.sql  (Ed 2026-12-04)
-- ----------------------------------------------------------------------------
-- Ed: "why are we blocking entire invoices because of individual homeowner
-- exceptions? Post the verified, recoverable charges and hold only the
-- individual charges requiring further review."
--
-- Approve Treatment now posts the verified allocations of an invoice and HOLDS
-- the individual allocations that still need review (lib/legal/treatment.js
-- buildPlan `held`). The first approval needs nothing new. This migration lets a
-- held allocation be finished LATER without reversing and reposting everything:
--
--   1. legal_review_approve on an ALREADY approved review (same revision) now
--      adds claims for the postings it is given whose allocation has no live
--      posting (a held allocation resolved since), instead of adding none.
--      Allocations already claimed are skipped, never claimed twice (the 508
--      partial unique index stays the backstop). Returns added = n.
--   2. legal_review_resolve_held records the resolution of ONE held allocation
--      of an approved review in place (classification, charge category, an
--      appended evidence entry such as Kat's 'kat_bankruptcy_evaluation', and a
--      note), on the audit trail. Refused for an allocation with a live posting
--      or outside the approved revision. Draft reviews keep the normal draft save.
--   3. Event action 'held_resolved'.
--
-- Additive and safe to re-run. Posts nothing and changes no existing row.
-- NOT APPLIED by the change that wrote it: Ed applies it through the in-app
-- runner. Until then, a resolved held charge on an approved review reports
-- migration_pending and nothing posts (the first approval works without it).
-- ============================================================================
BEGIN;

ALTER TABLE legal_invoice_review_events DROP CONSTRAINT IF EXISTS legal_invoice_review_events_action_check;
ALTER TABLE legal_invoice_review_events ADD CONSTRAINT legal_invoice_review_events_action_check
  CHECK (action IN ('draft_saved', 'treatment_approved', 'posting_recorded', 'posting_reversed', 'posting_cancelled', 'review_reopened', 'held_resolved'));

CREATE OR REPLACE FUNCTION legal_review_approve(p_ap_invoice_id uuid, p_base_revision integer, p_actor text, p_summary jsonb, p_postings jsonb)
RETURNS jsonb LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  v_review legal_invoice_reviews%ROWTYPE;
  v_p jsonb;
  v_alloc legal_invoice_allocations%ROWTYPE;
  v_kind text;
  v_already boolean;
  v_added integer := 0;
BEGIN
  IF p_actor IS NULL OR btrim(p_actor) = '' THEN RAISE EXCEPTION 'legal_review_actor_required'; END IF;
  SELECT * INTO v_review FROM legal_invoice_reviews WHERE ap_invoice_id = p_ap_invoice_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'no_review'); END IF;
  IF v_review.revision <> p_base_revision THEN
    RETURN jsonb_build_object('ok', false, 'error', 'stale', 'revision', v_review.revision);
  END IF;
  IF jsonb_typeof(coalesce(p_postings, '[]'::jsonb)) IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'legal_review_postings_not_array'; END IF;
  v_already := v_review.status = 'approved';
  IF NOT v_already THEN
    UPDATE legal_invoice_reviews SET status = 'approved', approved_revision = revision, approved_by = p_actor,
           approved_at = now(), updated_by = p_actor WHERE id = v_review.id;
  END IF;
  FOR v_p IN SELECT value FROM jsonb_array_elements(coalesce(p_postings, '[]'::jsonb)) LOOP
    SELECT * INTO v_alloc FROM legal_invoice_allocations
     WHERE id = (v_p->>'allocation_id')::uuid AND review_id = v_review.id AND revision = v_review.revision AND is_active;
    IF NOT FOUND THEN RAISE EXCEPTION 'legal_review_posting_allocation_not_active'; END IF;
    -- Already claimed (live): a re-approval never claims it again.
    IF v_already AND EXISTS (SELECT 1 FROM legal_invoice_postings WHERE allocation_id = v_alloc.id AND status IN ('pending', 'posted')) THEN
      CONTINUE;
    END IF;
    v_kind := CASE v_alloc.classification WHEN 'homeowner_recoverable' THEN 'homeowner_chargeback' WHEN 'bedrock_corporate' THEN 'bedrock_recovery' END;
    IF v_kind IS NULL OR v_kind <> v_p->>'kind' THEN RAISE EXCEPTION 'legal_review_posting_kind_mismatch'; END IF;
    IF v_alloc.amount_cents <> (v_p->>'amount_cents')::bigint THEN RAISE EXCEPTION 'legal_review_posting_amount_mismatch'; END IF;
    IF v_kind = 'homeowner_chargeback' AND (v_alloc.property_id IS DISTINCT FROM (v_p->>'property_id')::uuid
        OR v_alloc.tenure_id IS DISTINCT FROM (v_p->>'tenure_id')::uuid) THEN
      RAISE EXCEPTION 'legal_review_posting_owner_mismatch';
    END IF;
    INSERT INTO legal_invoice_postings (review_id, allocation_id, item_id, ap_invoice_id, ap_invoice_line_ids, community_id, review_revision,
                                        kind, property_id, tenure_id, amount_cents, debit_account_id, credit_account_id, posting_date, status)
    VALUES (v_review.id, v_alloc.id, v_alloc.item_id, p_ap_invoice_id,
            ARRAY(SELECT jsonb_array_elements_text(v_p->'ap_invoice_line_ids'))::uuid[], v_review.community_id, v_review.revision,
            v_kind, v_alloc.property_id, v_alloc.tenure_id, v_alloc.amount_cents, (v_p->>'debit_account_id')::uuid,
            (v_p->>'credit_account_id')::uuid, (v_p->>'posting_date')::date, 'pending');
    v_added := v_added + 1;
  END LOOP;
  IF NOT v_already OR v_added > 0 THEN
    INSERT INTO legal_invoice_review_events (review_id, community_id, revision, action, actor, summary)
    VALUES (v_review.id, v_review.community_id, v_review.revision, 'treatment_approved', p_actor,
            coalesce(p_summary, '{}'::jsonb) || jsonb_build_object('claims_added', v_added, 'supplemental', v_already));
  END IF;
  RETURN jsonb_build_object('ok', true, 'already', v_already, 'added', v_added, 'review_id', v_review.id, 'revision', v_review.revision);
END $$;
REVOKE ALL ON FUNCTION legal_review_approve(uuid, integer, text, jsonb, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION legal_review_approve(uuid, integer, text, jsonb, jsonb) TO service_role;

CREATE OR REPLACE FUNCTION legal_review_resolve_held(p_ap_invoice_id uuid, p_allocation_id uuid, p_actor text, p_classification text,
                                                     p_charge_category text, p_evidence jsonb, p_note text)
RETURNS jsonb LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  v_review legal_invoice_reviews%ROWTYPE;
  v_alloc legal_invoice_allocations%ROWTYPE;
BEGIN
  IF p_actor IS NULL OR btrim(p_actor) = '' THEN RAISE EXCEPTION 'legal_review_actor_required'; END IF;
  IF p_classification NOT IN ('homeowner_recoverable', 'association_legal_expense', 'needs_review') THEN RAISE EXCEPTION 'legal_review_resolve_classification'; END IF;
  IF p_evidence IS NOT NULL AND jsonb_typeof(p_evidence) <> 'object' THEN RAISE EXCEPTION 'legal_review_resolve_evidence_not_object'; END IF;
  SELECT * INTO v_review FROM legal_invoice_reviews WHERE ap_invoice_id = p_ap_invoice_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'no_review'); END IF;
  IF v_review.status <> 'approved' THEN RETURN jsonb_build_object('ok', false, 'error', 'not_approved'); END IF;
  SELECT * INTO v_alloc FROM legal_invoice_allocations
   WHERE id = p_allocation_id AND review_id = v_review.id AND revision = v_review.revision AND is_active FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'allocation_not_active'); END IF;
  IF EXISTS (SELECT 1 FROM legal_invoice_postings WHERE allocation_id = v_alloc.id AND status IN ('pending', 'posted')) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'live_posting');
  END IF;
  IF p_classification = 'homeowner_recoverable' AND (v_alloc.property_id IS NULL OR v_alloc.tenure_id IS NULL OR p_charge_category IS NULL) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'owner_charge_incomplete');
  END IF;
  UPDATE legal_invoice_allocations
     SET classification = p_classification,
         charge_category = CASE WHEN p_classification = 'homeowner_recoverable' THEN p_charge_category ELSE NULL END,
         evidence = CASE WHEN p_evidence IS NULL THEN evidence ELSE coalesce(evidence, '[]'::jsonb) || jsonb_build_array(p_evidence) END,
         note = coalesce(nullif(btrim(p_note), ''), note)
   WHERE id = v_alloc.id;
  INSERT INTO legal_invoice_review_events (review_id, community_id, revision, action, actor, summary)
  VALUES (v_review.id, v_review.community_id, v_review.revision, 'held_resolved', p_actor,
          jsonb_build_object('allocation_id', v_alloc.id, 'from', v_alloc.classification, 'to', p_classification, 'evidence', p_evidence));
  RETURN jsonb_build_object('ok', true, 'allocation_id', v_alloc.id, 'review_id', v_review.id, 'revision', v_review.revision);
END $$;
REVOKE ALL ON FUNCTION legal_review_resolve_held(uuid, uuid, text, text, text, jsonb, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION legal_review_resolve_held(uuid, uuid, text, text, text, jsonb, text) TO service_role;

COMMIT;
