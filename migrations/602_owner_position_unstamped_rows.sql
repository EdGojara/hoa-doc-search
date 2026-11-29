-- ============================================================================
-- 602_owner_position_unstamped_rows.sql  (2026-11-28, control accounts follow-up)
-- ----------------------------------------------------------------------------
-- Fixes how 599's engine finds an owner's rows. Apply right after 599 (before any posting relies on it,
-- and before 600).
--
-- The defect: gl_owner_tenure required start_date <= the date, so a tenure with no recorded start (a
-- converted owner whose purchase date is unknown: about half of the tenures in Waterview, Canyon Gate,
-- Quail Ridge and Still Creek) never covered any date. gl_owner_position therefore left out every
-- owner-ledger row without a tenure stamp that belongs to such a tenure (Waterview 161 rows, Canyon Gate
-- 39), and an owner item for such a lot without an explicit tenure found no owner account. Rows without a
-- property but with a Vantaca account carried by exactly one tenure (Canyon Gate 17) were also left out.
-- The classification would have treated those owners as owing what they had already paid.
--
-- The rule (the same as lib/accounting/subledger_control loadOwnerRows, which the close controls, Kat's
-- check and the correction preparation use):
--   owner of a row = its tenure stamp; else the tenure that owned its property on its date (a tenure with no
--   recorded start covers every date up to its end; the latest start wins, ties by id); else the one tenure
--   of the community that carries its Vantaca account.
-- No rows change.
-- ============================================================================
BEGIN;

CREATE OR REPLACE FUNCTION gl_owner_tenure(p_property uuid, p_date date) RETURNS uuid LANGUAGE sql STABLE AS $f$
  SELECT t.id FROM ownership_tenures t
   WHERE t.property_id = p_property AND (t.start_date IS NULL OR t.start_date <= p_date) AND (t.end_date IS NULL OR t.end_date >= p_date)
   ORDER BY t.start_date DESC NULLS LAST, t.id LIMIT 1
$f$;

-- The owner of a row (see above). p_vantaca / p_community resolve a row the property cannot.
CREATE OR REPLACE FUNCTION gl_row_owner(p_tenure uuid, p_property uuid, p_date date, p_vantaca text, p_community uuid) RETURNS uuid LANGUAGE sql STABLE AS $f$
  SELECT coalesce(p_tenure,
    CASE WHEN p_property IS NOT NULL THEN gl_owner_tenure(p_property, p_date) END,
    (SELECT min(v.id::text)::uuid FROM ownership_tenures v WHERE v.community_id = p_community AND v.vantaca_account_id = p_vantaca
       HAVING count(*) = 1))
$f$;

CREATE OR REPLACE FUNCTION gl_row_owner(p_tenure uuid, p_property uuid, p_date date) RETURNS uuid LANGUAGE sql STABLE AS $f$
  SELECT coalesce(p_tenure, CASE WHEN p_property IS NOT NULL THEN gl_owner_tenure(p_property, p_date) END)
$f$;

CREATE OR REPLACE FUNCTION gl_owner_position(p_tenure uuid, p_as_of date, OUT due_cents bigint, OUT notdue_cents bigint) LANGUAGE sql STABLE AS $f$
  WITH t AS (SELECT id, property_id, community_id, vantaca_account_id FROM ownership_tenures WHERE id = p_tenure)
  SELECT coalesce(sum(h.amount_cents) FILTER (WHERE NOT (h.amount_cents > 0 AND coalesce(h.due_date, h.transaction_date) > p_as_of)), 0)::bigint,
         coalesce(sum(h.amount_cents) FILTER (WHERE h.amount_cents > 0 AND coalesce(h.due_date, h.transaction_date) > p_as_of), 0)::bigint
    FROM t JOIN homeowner_transactions h
      ON h.community_id = t.community_id
     AND (h.tenure_id = t.id
          OR (h.tenure_id IS NULL AND (h.property_id = t.property_id OR (t.vantaca_account_id IS NOT NULL AND h.vantaca_account_id = t.vantaca_account_id))
              AND gl_row_owner(NULL, h.property_id, h.transaction_date, h.vantaca_account_id, h.community_id) = t.id))
    JOIN transaction_upload_batches b ON b.id = h.source_batch_id AND b.status = 'committed'
   WHERE h.transaction_date <= p_as_of
$f$;

GRANT EXECUTE ON FUNCTION gl_row_owner(uuid, uuid, date, text, uuid) TO service_role;

COMMIT;
