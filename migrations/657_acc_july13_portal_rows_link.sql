-- ============================================================================
-- 657: link three legacy ARC intake rows to the ACC cases they became
-- ----------------------------------------------------------------------------
-- Record ownership: association_record (ARC application records). Data only:
-- no schema change. Ed 2026-12-04: "Reconcile the four July 13 duplicate
-- applications against Annie's actual cases. Once verified, link them to the
-- correct cases and preserve their history."
--
-- What these rows are: on 2026-07-12/13 the EMAIL door still wrote each emailed
-- application to community_applications (application_data.source = 'email').
-- The same emails were then filed again onto acc_decisions when the email door
-- moved to the one ACC queue, and those email cases were archived as duplicates
-- of the cases staff had already decided. The community_applications rows were
-- never linked, so the old status record still reads pending_review.
--
-- Verified 2026-12-04 (read-only), each row against its case:
--   * the row's intake_source_ref is the SAME email (Graph id) as the archived
--     email case, and that email case is duplicate_of_id the decided case;
--   * same lot (canonical address), same project (description, materials,
--     colors), decided approved_with_conditions.
--     LAK row e5c96718 -> decided case 3082584c (shed, 2026-07-14)
--     WAT row 5e148df9 -> decided case f8a8bf0e (roof, 2026-07-08)
--     QUA row 57cc1c81 -> decided case 66891662 (roof, 2026-07-06)
-- The fourth row (EAG d2c61b8b) is NOT linked here: its email case is still open
-- and a different contact's case at the lot was decided on 2026-07-01; which
-- case is correct is reported for a decision.
--
-- Preserves history: nothing is deleted; the prior status is written to
-- internal_notes and to application_state_log. Each UPDATE is guarded on the row
-- still being unlinked and still carrying the verified email, so a re-run or a
-- changed row is a no-op. No email, no homeowner contact, no case changes.
-- ============================================================================
BEGIN;

WITH links(app_id, case_id, src) AS (VALUES
  ('e5c96718-27cf-433a-a803-45890c0f8e6d'::uuid, '3082584c-95b5-4d56-a282-4810f3110bf4'::uuid, 'email:AAMkADljMGE4OTRmLWMzOGItNDYyNi1hZWFiLTQwZmExNDBlMmI0ZQBGAAAAAABgXo1lFDfAQZtDOT_0yyR4BwD4G31WiDasRrVN4RRSRTeNAASXvQGvAAD4G31WiDasRrVN4RRSRTeNAASXvQW0AAA='),
  ('5e148df9-118c-4052-b3ab-b1b4a5219f17'::uuid, 'f8a8bf0e-aa64-4ce2-93b4-e4a85e2898b9'::uuid, 'email:AAMkADljMGE4OTRmLWMzOGItNDYyNi1hZWFiLTQwZmExNDBlMmI0ZQBGAAAAAABgXo1lFDfAQZtDOT_0yyR4BwD4G31WiDasRrVN4RRSRTeNAAKSofCQAAD4G31WiDasRrVN4RRSRTeNAASVGGN3AAA='),
  ('57cc1c81-fee8-42a2-b797-3aacb4d6c4a5'::uuid, '66891662-f5df-4b46-8282-dc05e0831ea4'::uuid, 'email:AAMkADljMGE4OTRmLWMzOGItNDYyNi1hZWFiLTQwZmExNDBlMmI0ZQBGAAAAAABgXo1lFDfAQZtDOT_0yyR4BwD4G31WiDasRrVN4RRSRTeNAAKSofCUAAD4G31WiDasRrVN4RRSRTeNAASQXDheAAA=')
),
ok AS (
  SELECT l.app_id, l.case_id, ca.final_status AS prior_status, d.decided_at
    FROM links l
    JOIN community_applications ca ON ca.id = l.app_id AND ca.acc_decision_id IS NULL AND ca.intake_source_ref = l.src
    JOIN acc_decisions d ON d.id = l.case_id AND d.status = 'decided' AND d.decision_type IN ('approved', 'approved_with_conditions')
),
logged AS (
  INSERT INTO application_state_log (application_id, from_status, to_status, actor_kind, actor_display_name, reason, metadata)
  SELECT app_id, prior_status, 'approved', 'system', 'migration 657',
         'linked to the decided ACC case it became (same email; reconciled 2026-12-04 per Ed)',
         jsonb_build_object('acc_decision_id', case_id, 'prior_status', prior_status, 'migration', '657')
    FROM ok
  RETURNING application_id
)
UPDATE community_applications ca
   SET acc_decision_id  = ok.case_id,
       final_status     = 'approved',
       final_decided_at = COALESCE(ca.final_decided_at, ok.decided_at),
       internal_notes   = concat_ws(E'\n', ca.internal_notes,
                           format('[migration 657 2026-12-04] linked to decided ACC case %s (same email as its archived email twin); prior status %s', ok.case_id, ok.prior_status)),
       updated_at       = now()
  FROM ok
 WHERE ca.id = ok.app_id AND ca.id IN (SELECT application_id FROM logged);

COMMIT;
