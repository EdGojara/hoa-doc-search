-- ============================================================================
-- 618_closing_notice_intakes.sql  (Ed 2026-11-29)
-- ----------------------------------------------------------------------------
-- Closing notices and settlement statements emailed by title companies (mail
-- routed to Reese) now enter the EXISTING closing pipeline
-- (lib/home_sales/closing_notice_ingest.js): read with the Home Sales scan
-- reading, filed as a closing packet (library_documents, closing_packets.js),
-- and a PENDING ownership change proposal made with
-- closing_sale.proposeFromPacket. Nothing is approved here.
--
-- closing_notice_intakes is the idempotency ledger for that ingestion:
--   * one row per (email, document): document_key = sha256(internet message id
--     | attachment sha256) is UNIQUE, so a re-run of the same email and
--     attachment never files or proposes twice;
--   * one PRIMARY row per closing: closing_key = property | settlement date |
--     buyer name words is UNIQUE among role = 'primary', so a second notice of
--     the same closing (the same notice re-sent, a settlement statement after
--     the notice) is a 'duplicate' row attached to the first one's packet and
--     proposal, never a second packet, proposal, transfer, charge or receipt;
--   * exceptions (unreadable attachment, lot not matched, a buyer conflicting
--     with a pending proposal) carry the work_items row opened for Reese.
-- derivations records any field completed from another record (the buyer's
-- city/state/ZIP from the property record when the buyer's mailing address is
-- the lot). hoa_amounts holds HOA amounts a settlement statement shows paid at
-- closing, as DATA for Reese and Kat to verify against the owner ledger; no
-- receipt is created or posted from it.
--
-- Record ownership: workpaper (Bedrock's intake tracking; the filed packet in
-- library_documents is the association record). Community FK present for the
-- termination export. No existing rows change.
-- ============================================================================
BEGIN;

CREATE TABLE IF NOT EXISTS closing_notice_intakes (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_key        text NOT NULL UNIQUE,
  email_message_id    uuid REFERENCES email_messages(id) ON DELETE SET NULL,
  internet_message_id text NOT NULL,
  attachment_name     text,
  attachment_sha256   text NOT NULL,
  document_kind       text NOT NULL CHECK (document_kind IN ('closing_notice', 'settlement_statement')),
  community_id        uuid REFERENCES communities(id) ON DELETE RESTRICT,
  property_id         uuid REFERENCES properties(id) ON DELETE RESTRICT,
  closing_date        date,
  buyer_name          text,
  closing_key         text,
  role                text NOT NULL CHECK (role IN ('primary', 'duplicate', 'exception')),
  status              text NOT NULL DEFAULT 'claimed' CHECK (status IN ('claimed', 'done')),
  outcome             text,
  reason              text,
  packet_document_id  uuid REFERENCES library_documents(id) ON DELETE RESTRICT,
  proposal_id         uuid REFERENCES ownership_change_proposals(id) ON DELETE RESTRICT,
  primary_intake_id   uuid REFERENCES closing_notice_intakes(id) ON DELETE RESTRICT,
  work_item_id        uuid REFERENCES work_items(id) ON DELETE SET NULL,
  derivations         jsonb NOT NULL DEFAULT '[]'::jsonb,
  hoa_amounts         jsonb NOT NULL DEFAULT '[]'::jsonb,
  extracted           jsonb,
  record_ownership    text NOT NULL DEFAULT 'workpaper' CHECK (record_ownership = 'workpaper'),
  created_by          text NOT NULL DEFAULT 'reese (closing notice intake)',
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CHECK (role <> 'primary' OR closing_key IS NOT NULL)
);
COMMENT ON TABLE closing_notice_intakes IS 'workpaper: idempotency ledger of title-company closing notices / settlement statements emailed to Reese and filed into the closing pipeline (lib/home_sales/closing_notice_ingest.js). One row per email + document; one primary per closing (mig 618).';

CREATE UNIQUE INDEX IF NOT EXISTS ux_closing_notice_intakes_primary_closing
  ON closing_notice_intakes (closing_key) WHERE role = 'primary';
CREATE INDEX IF NOT EXISTS ix_closing_notice_intakes_email ON closing_notice_intakes (email_message_id);
CREATE INDEX IF NOT EXISTS ix_closing_notice_intakes_property ON closing_notice_intakes (property_id, closing_date);
CREATE INDEX IF NOT EXISTS ix_closing_notice_intakes_packet ON closing_notice_intakes (packet_document_id);
CREATE INDEX IF NOT EXISTS ix_closing_notice_intakes_proposal ON closing_notice_intakes (proposal_id);

DROP TRIGGER IF EXISTS trg_closing_notice_intakes_updated_at ON closing_notice_intakes;
CREATE TRIGGER trg_closing_notice_intakes_updated_at BEFORE UPDATE ON closing_notice_intakes
  FOR EACH ROW EXECUTE FUNCTION trusted_set_updated_at();

REVOKE ALL ON closing_notice_intakes FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON closing_notice_intakes TO service_role;

COMMIT;
