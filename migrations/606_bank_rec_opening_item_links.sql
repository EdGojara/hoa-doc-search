-- ============================================================================
-- 606_bank_rec_opening_item_links.sql  (2026-11-29)
-- ----------------------------------------------------------------------------
-- A posted correcting book line can close an OPENING reconciling item.
--
-- The opening position of a bank account (bank_accounts.opening_position) carries
-- the cutover's reconciling items: outstanding checks, deposits in transit, and
-- artificial items such as an unexplained opening difference. Until now only an
-- entry could be linked to the entry it corrects (journal_entry_corrections), so a
-- book line posted to correct an opening item (e.g. a fee Vantaca carried as an
-- outstanding check, or an opening difference closed to fund balance under the
-- owner's authorization) read as a new deposit in transit, and the opening item
-- stayed open.
--
-- bank_rec_opening_item_links: one row per link of ONE posted journal entry line on
-- the bank account's cash account to ONE opening item, keyed to the item's
-- identity (opening:<check>:<amount>:<date>, monthly_rec.itemKey). A named actor,
-- the reason and the evidence are required; the investigation that concluded the
-- item was an entry to correct may be named. The insert guard checks, in the
-- database:
--   * the bank account is in the row's community;
--   * the entry is a posted entry of the community and the line is one of its lines;
--   * the line is on the bank account's cash account (chart account whose number is
--     bank_accounts.gl_account_number, in the community);
--   * the line and the opening item are OPPOSITE AND EQUAL (line debit - credit =
--     -item amount, non-zero; the amount is read from the line, never trusted);
--   * the item key's amount and date are the row's, and the opening position has
--     an item of that amount and date;
--   * a named opening exception (resolves_opening_exception) exists in the opening
--     position with the same absolute amount.
-- One link per opening item (per bank account) and one per line. Append-only.
-- The bank reconciliation pairs a linked line and its opening item as internal
-- before matching, again only when they are opposite and equal. Nothing is ever
-- linked or paired on an amount alone: a person names both sides.
--
-- Record ownership: association_record (support for the association's bank
-- reconciliation). No existing rows change; posted entries are never edited.
-- ============================================================================
BEGIN;

CREATE TABLE IF NOT EXISTS bank_rec_opening_item_links (
  id                          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  community_id                uuid NOT NULL REFERENCES communities(id) ON DELETE RESTRICT,
  bank_account_id             uuid NOT NULL REFERENCES bank_accounts(id) ON DELETE RESTRICT,
  opening_item_key            text NOT NULL CHECK (opening_item_key ~ '^opening:[0-9]*:-?[0-9]+:[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  opening_amount_cents        bigint NOT NULL CHECK (opening_amount_cents <> 0),
  opening_item_date           date NOT NULL,
  journal_entry_id            uuid NOT NULL REFERENCES journal_entries(id) ON DELETE RESTRICT,
  journal_entry_line_id       uuid NOT NULL REFERENCES journal_entry_lines(id) ON DELETE RESTRICT,
  line_cash_cents             bigint NOT NULL,
  resolves_opening_exception  text,
  investigation_id            uuid REFERENCES bank_rec_item_investigations(id) ON DELETE RESTRICT,
  actor_name                  text NOT NULL CHECK (length(btrim(actor_name)) > 0),
  actor_user_id               uuid,
  reason                      text NOT NULL CHECK (length(btrim(reason)) >= 10),
  evidence                    text NOT NULL CHECK (length(btrim(evidence)) >= 10),
  created_at                  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT bank_rec_opening_item_links_offsetting CHECK (line_cash_cents = -opening_amount_cents)
);
CREATE UNIQUE INDEX IF NOT EXISTS bank_rec_opening_item_links_item_unique ON bank_rec_opening_item_links (bank_account_id, opening_item_key);
CREATE UNIQUE INDEX IF NOT EXISTS bank_rec_opening_item_links_line_unique ON bank_rec_opening_item_links (journal_entry_line_id);
CREATE INDEX IF NOT EXISTS idx_bank_rec_opening_item_links_community ON bank_rec_opening_item_links (community_id);

CREATE OR REPLACE FUNCTION bank_rec_opening_item_links_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE ba record; je record; ln record; parts text[]; op jsonb; found boolean;
BEGIN
  SELECT id, community_id, gl_account_number, opening_position INTO ba FROM bank_accounts WHERE id = NEW.bank_account_id;
  IF ba.id IS NULL OR ba.community_id IS DISTINCT FROM NEW.community_id THEN
    RAISE EXCEPTION 'bank_rec_opening_item_links: bank account % is not in community %', NEW.bank_account_id, NEW.community_id;
  END IF;
  SELECT id, community_id, status INTO je FROM journal_entries WHERE id = NEW.journal_entry_id;
  IF je.id IS NULL OR je.community_id IS DISTINCT FROM NEW.community_id OR je.status IS DISTINCT FROM 'posted' THEN
    RAISE EXCEPTION 'bank_rec_opening_item_links: the entry must be a posted entry of community %', NEW.community_id;
  END IF;
  SELECT l.id, l.journal_entry_id, l.debit_cents, l.credit_cents, c.account_number, c.community_id AS coa_community INTO ln
    FROM journal_entry_lines l JOIN chart_of_accounts c ON c.id = l.account_id WHERE l.id = NEW.journal_entry_line_id;
  IF ln.id IS NULL OR ln.journal_entry_id IS DISTINCT FROM NEW.journal_entry_id THEN
    RAISE EXCEPTION 'bank_rec_opening_item_links: the line is not a line of the named entry';
  END IF;
  IF ln.coa_community IS DISTINCT FROM NEW.community_id OR ln.account_number IS DISTINCT FROM ba.gl_account_number THEN
    RAISE EXCEPTION 'bank_rec_opening_item_links: the line is not on the bank account''s cash account (%)', ba.gl_account_number;
  END IF;
  -- the line's cash amount is read from the line, never taken from the caller
  NEW.line_cash_cents := coalesce(ln.debit_cents, 0) - coalesce(ln.credit_cents, 0);
  IF NEW.line_cash_cents = 0 OR NEW.line_cash_cents <> -NEW.opening_amount_cents THEN
    RAISE EXCEPTION 'bank_rec_opening_item_links: the line (%) and the opening item (%) are not opposite and equal; not linked', NEW.line_cash_cents, NEW.opening_amount_cents;
  END IF;
  parts := string_to_array(NEW.opening_item_key, ':');
  IF parts[3]::bigint <> NEW.opening_amount_cents OR parts[4]::date <> NEW.opening_item_date THEN
    RAISE EXCEPTION 'bank_rec_opening_item_links: the item key % does not name the row''s amount and date', NEW.opening_item_key;
  END IF;
  op := coalesce(ba.opening_position, '{}'::jsonb);
  IF NEW.opening_amount_cents < 0 THEN
    SELECT EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(op->'outstanding_checks', '[]'::jsonb)) c
      WHERE abs((c->>'amount_cents')::bigint) = -NEW.opening_amount_cents AND coalesce(nullif(c->>'issue_date', ''), op->>'as_of_date')::date = NEW.opening_item_date) INTO found;
  ELSE
    SELECT EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(op->'deposits_in_transit', '[]'::jsonb)) d
      WHERE abs((d->>'amount_cents')::bigint) = NEW.opening_amount_cents AND coalesce(nullif(d->>'date', ''), op->>'as_of_date')::date = NEW.opening_item_date) INTO found;
  END IF;
  IF NOT found THEN
    RAISE EXCEPTION 'bank_rec_opening_item_links: the opening position of the bank account has no item %', NEW.opening_item_key;
  END IF;
  IF NEW.resolves_opening_exception IS NOT NULL AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(op->'opening_exceptions', '[]'::jsonb)) x
      WHERE x->>'code' = NEW.resolves_opening_exception AND abs((x->>'amount_cents')::bigint) = abs(NEW.opening_amount_cents)) THEN
    RAISE EXCEPTION 'bank_rec_opening_item_links: the opening position has no exception % of that amount', NEW.resolves_opening_exception;
  END IF;
  IF NEW.investigation_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM bank_rec_item_investigations v
      WHERE v.id = NEW.investigation_id AND v.bank_account_id = NEW.bank_account_id AND v.item_key = NEW.opening_item_key) THEN
    RAISE EXCEPTION 'bank_rec_opening_item_links: the named investigation is not of this opening item';
  END IF;
  RETURN NEW;
END;
$fn$;
DROP TRIGGER IF EXISTS trg_bank_rec_opening_item_links_guard ON bank_rec_opening_item_links;
CREATE TRIGGER trg_bank_rec_opening_item_links_guard BEFORE INSERT ON bank_rec_opening_item_links
  FOR EACH ROW EXECUTE FUNCTION bank_rec_opening_item_links_guard();

CREATE OR REPLACE FUNCTION bank_rec_opening_item_links_append_only() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  RAISE EXCEPTION 'bank_rec_opening_item_links is append-only: a link is permanent';
END;
$fn$;
DROP TRIGGER IF EXISTS trg_bank_rec_opening_item_links_append_only ON bank_rec_opening_item_links;
CREATE TRIGGER trg_bank_rec_opening_item_links_append_only BEFORE UPDATE OR DELETE ON bank_rec_opening_item_links
  FOR EACH ROW EXECUTE FUNCTION bank_rec_opening_item_links_append_only();

ALTER TABLE bank_rec_opening_item_links ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT ON bank_rec_opening_item_links TO service_role;
COMMENT ON TABLE bank_rec_opening_item_links IS 'association_record: the auditable link of a posted correcting journal entry line on a bank account''s cash account to the opening reconciling item it closes (opposite and equal, checked in the database), with actor, reason, evidence and the investigation. Append-only. Migration 606.';

COMMIT;
