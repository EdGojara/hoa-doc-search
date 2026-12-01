-- 624_portal_lot_identity_decisions.sql  (Ed 2026-12-01: verify multi-property ownership)
-- ---------------------------------------------------------------------------
-- Ed: "Verify multi-property ownership before granting access to multiple
-- properties."
--
-- A portal account that holds grants on two or more lots shows the second and
-- later lots only when a verified identity link backs them (lib/portal/
-- multi_lot_access.js). Existing evidence counts (the contact's verified owner
-- record, the lot's own Vantaca account email, a staff same-person decision in
-- identity_verifications); a name match alone never does. This table records the
-- remaining kind: a signed-in staff member's decision, after reviewing the
-- evidence, that the person on a contact record IS (or is NOT) the owner of
-- record on one specific lot.
--
-- Keyed on (contact, lot), not on a portal account, so a grouping can be
-- confirmed before the account exists (the roster gives one account every lot
-- of a contact). One live decision per pair; a new decision supersedes the old
-- one, which is kept. Rows are never deleted and only the supersede stamp may
-- be written after insert. Nothing here changes a grant, a contact or an
-- ownership row.
--
-- Record ownership: workpaper (internal identity-resolution decision).
-- ---------------------------------------------------------------------------
BEGIN;

CREATE TABLE IF NOT EXISTS portal_lot_identity_decisions (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  contact_id          uuid NOT NULL REFERENCES contacts(id) ON DELETE RESTRICT,
  property_id         uuid NOT NULL REFERENCES properties(id) ON DELETE RESTRICT,
  result              text NOT NULL CHECK (result IN ('same_person', 'not_same_person')),
  basis               text NOT NULL CHECK (length(btrim(basis)) >= 10),
  decided_by_user_id  uuid REFERENCES user_profiles(id) ON DELETE RESTRICT,
  decided_by_name     text NOT NULL CHECK (btrim(decided_by_name) <> ''),
  decided_at          timestamptz NOT NULL DEFAULT now(),
  superseded_at       timestamptz,
  superseded_by_id    uuid REFERENCES portal_lot_identity_decisions(id) ON DELETE RESTRICT
);

COMMENT ON TABLE portal_lot_identity_decisions IS 'workpaper: a staff decision that the person on a contact is (or is not) the owner of record on one lot. Backs a multi-lot portal grant (lib/portal/multi_lot_access.js). Append-only; a new decision supersedes the prior one.';

CREATE UNIQUE INDEX IF NOT EXISTS uq_portal_lot_identity_decisions_live
  ON portal_lot_identity_decisions (contact_id, property_id) WHERE superseded_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_portal_lot_identity_decisions_property
  ON portal_lot_identity_decisions (property_id);

-- Append-only: no delete; after insert only the supersede stamp may be set, once.
CREATE OR REPLACE FUNCTION portal_lot_identity_decisions_guard() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'portal lot identity decisions are permanent (decision %)', OLD.id;
  END IF;
  IF OLD.superseded_at IS NOT NULL THEN
    RAISE EXCEPTION 'decision % is already superseded', OLD.id;
  END IF;
  IF NEW.superseded_at IS NULL
     OR NEW.id IS DISTINCT FROM OLD.id OR NEW.contact_id IS DISTINCT FROM OLD.contact_id
     OR NEW.property_id IS DISTINCT FROM OLD.property_id OR NEW.result IS DISTINCT FROM OLD.result
     OR NEW.basis IS DISTINCT FROM OLD.basis OR NEW.decided_by_user_id IS DISTINCT FROM OLD.decided_by_user_id
     OR NEW.decided_by_name IS DISTINCT FROM OLD.decided_by_name OR NEW.decided_at IS DISTINCT FROM OLD.decided_at THEN
    RAISE EXCEPTION 'only the supersede stamp of decision % may change', OLD.id;
  END IF;
  RETURN NEW;
END;
$fn$;

DROP TRIGGER IF EXISTS trg_portal_lot_identity_decisions_guard ON portal_lot_identity_decisions;
CREATE TRIGGER trg_portal_lot_identity_decisions_guard
  BEFORE UPDATE OR DELETE ON portal_lot_identity_decisions
  FOR EACH ROW EXECUTE FUNCTION portal_lot_identity_decisions_guard();

ALTER TABLE portal_lot_identity_decisions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON portal_lot_identity_decisions FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON portal_lot_identity_decisions TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
