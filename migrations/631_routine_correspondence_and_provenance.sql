-- ============================================================================
-- 631_routine_correspondence_and_provenance.sql  (Ed Gojara 2026-12-01)
-- ----------------------------------------------------------------------------
-- Two things Ed decided on 2026-12-01, recorded as data. Applying this migration
-- in the owner-only Approve & Apply panel is the authenticated owner act that
-- activates them; a chat message never is.
--
-- A) STANDING AUTHORITY FOR ROUTINE BUSINESS CORRESPONDENCE (every teammate, within role)
--    Ed, 12/1: "Amanda needs standing authority to independently send routine
--    business correspondence from her own mailbox, including acknowledgments,
--    status updates, information requests, follow-ups and vendor coordination.
--    She does not need my approval to tell someone we are still working on their
--    request. Financial commitments, sensitive disclosures, bank stop files,
--    contractual commitments and other consequential actions still require the
--    appropriate approval. Do not confuse authority to communicate with authority
--    to execute a transaction. Apply this distinction across all AI teammates
--    within their respective roles. Preserve mailbox restrictions, quality checks
--    and audit attribution." And: "Proceed with the standing authority for
--    routine external correspondence."
--
--    One row per teammate, action_class 'routine_correspondence', version 1. The
--    role scope (which inbound classifications are in role) is in conditions and
--    mirrored by lib/team/correspondence_authority.js (a test keeps them equal).
--    What stays with a person is decided deterministically before any send by the
--    restricted-content screen (lib/amanda/internal_replies restrictedTopics,
--    external mode): financial commitments, contractual commitments, sensitive
--    disclosures, bank files and attachments, credentials, legal or enforcement
--    notices, and anything that executes a transaction. A held reply goes to the
--    Draft Queue with its reasons. The send check (team.amanda_internal_send_check)
--    is unchanged and still applies.
--
--    Not granted here: Claire and the language faces (the homeowner front office
--    keeps its own send rules and the public launch hold), Miranda (enforcement),
--    Paige (board correspondence), Maggie and the rest of the roster. Amanda's
--    internal_correspondence authority (596) is unchanged.
--    Off switch: TEAM_ROUTINE_CORRESPONDENCE=off (every teammate), or
--    delegated_authority_revoke() on one row (one teammate).
--
-- B) ONE PROVENANCE MODEL FOR WORK RECORDS
--    Ed, 12/1: "Going forward, the system must distinguish between: Work
--    performed independently by a production AI teammate. Work performed by a
--    production AI teammate with human approval. Work initiated or assisted by
--    Claude Code. Work performed directly by Claude Code. Sending from Amanda's
--    mailbox does not establish that Amanda performed the work." And: "append a
--    correcting note to the mislabeled November 27 send record. Preserve the
--    original record ... Do not rewrite historical audit records."
--
--    work_provenance (ENUM, the one definition; lib/provenance.js mirrors it):
--      teammate_independent          a production teammate under standing authority
--      teammate_with_human_approval  a production teammate, a person approved it
--      claude_code_assisted          started, written or steered by Claude Code,
--                                    carried out through a production path
--      claude_code_direct            done directly by Claude Code (e.g. a Graph call)
--      unknown_external_to_pipeline  no record shows the path (e.g. a Sent Items
--                                    message with no gate receipt)
--    outbound_email_drafts.provenance and audit_events.provenance: nullable, set
--    by code on new rows; existing rows are never backfilled or changed.
--    record_provenance_notes: generic, append-only correcting notes (subject_table +
--    subject_id; 'graph_sent_item' + internetMessageId for a mailbox message with no
--    row). Insert-only; a trigger rejects UPDATE, DELETE and TRUNCATE.
--
-- Record ownership: workpaper (provenance and authority evidence). No email is
-- sent, no ledger, GL, balance, payment or existing row is created or changed
-- other than the delegated_authorities rows added here.
-- Rollback: code first (revert the PR); revoke the rows with
-- delegated_authority_revoke(). The columns are nullable and unused by old code.
-- ============================================================================
BEGIN;

-- 1) The provenance type --------------------------------------------------------
DO $t$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'work_provenance') THEN
    CREATE TYPE work_provenance AS ENUM ('teammate_independent', 'teammate_with_human_approval', 'claude_code_assisted', 'claude_code_direct', 'unknown_external_to_pipeline');
  END IF;
END $t$;
COMMENT ON TYPE work_provenance IS 'Who actually performed a piece of work (Ed 2026-12-01, migration 631). One definition; lib/provenance.js mirrors it. Sending from a teammate mailbox does not establish that the teammate performed the work.';

ALTER TABLE outbound_email_drafts ADD COLUMN IF NOT EXISTS provenance work_provenance;
ALTER TABLE audit_events          ADD COLUMN IF NOT EXISTS provenance work_provenance;
COMMENT ON COLUMN outbound_email_drafts.provenance IS 'Who performed this send (migration 631). NULL on rows before 631; corrections live in record_provenance_notes.';
COMMENT ON COLUMN audit_events.provenance IS 'Who performed the audited act (migration 631). NULL on rows before 631; corrections live in record_provenance_notes.';

-- 2) Append-only correcting notes ---------------------------------------------------
CREATE TABLE IF NOT EXISTS record_provenance_notes (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_table        text NOT NULL CHECK (subject_table ~ '^[a-z_]+$'),
  subject_id           text NOT NULL CHECK (length(btrim(subject_id)) > 0),
  mailbox              text,
  provenance           work_provenance NOT NULL,
  recorded_provenance  text,
  note                 text NOT NULL CHECK (length(btrim(note)) >= 20),
  evidence             jsonb NOT NULL CHECK (jsonb_typeof(evidence) = 'object'),
  author               text NOT NULL CHECK (length(btrim(author)) > 0),
  created_at           timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT record_provenance_notes_mailbox_shape CHECK (subject_table <> 'graph_sent_item' OR length(btrim(coalesce(mailbox, ''))) > 0)
);
COMMENT ON TABLE record_provenance_notes IS 'workpaper: append-only correcting notes on who performed a recorded piece of work (migration 631). The original record is never edited.';
CREATE UNIQUE INDEX IF NOT EXISTS uq_record_provenance_notes_once ON record_provenance_notes (subject_table, subject_id, provenance, md5(note));
CREATE INDEX IF NOT EXISTS idx_record_provenance_notes_subject ON record_provenance_notes (subject_table, subject_id);

CREATE OR REPLACE FUNCTION record_provenance_notes_append_only() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  RAISE EXCEPTION 'record_provenance_notes is append-only: add a new note instead' USING ERRCODE = 'check_violation';
END
$fn$;
DROP TRIGGER IF EXISTS trg_record_provenance_notes_append_only ON record_provenance_notes;
CREATE TRIGGER trg_record_provenance_notes_append_only BEFORE UPDATE OR DELETE ON record_provenance_notes
  FOR EACH ROW EXECUTE FUNCTION record_provenance_notes_append_only();
DROP TRIGGER IF EXISTS trg_record_provenance_notes_no_truncate ON record_provenance_notes;
CREATE TRIGGER trg_record_provenance_notes_no_truncate BEFORE TRUNCATE ON record_provenance_notes
  FOR EACH STATEMENT EXECUTE FUNCTION record_provenance_notes_append_only();

ALTER TABLE record_provenance_notes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON record_provenance_notes FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON record_provenance_notes TO service_role;

-- 3) Routine correspondence authority, one row per teammate -----------------------
INSERT INTO delegated_authorities (persona, action_class, version, description, executes, per_transaction_cents, per_day_cents, conditions, escalate_if, granted_by, granted_evidence, granted_via)
SELECT s.persona, 'routine_correspondence', 1, s.description, true, NULL, NULL, s.conditions::jsonb,
  '["financial_commitment","contractual_commitment","sensitive_disclosure","bank_file","attachment","credentials","legal_notice","authorizes_or_executes","legal_position","sensitive_data","out_of_role","send_check"]'::jsonb,
  'Ed Gojara (owner)',
  'Ed Gojara 2026-12-01 (chat): "Amanda needs standing authority to independently send routine business correspondence from her own mailbox, including acknowledgments, status updates, information requests, follow-ups and vendor coordination ... Do not confuse authority to communicate with authority to execute a transaction. Apply this distinction across all AI teammates within their respective roles." and "Proceed with the standing authority for routine external correspondence." Activated by applying migration 631 in the owner-only Approve & Apply panel.',
  '631_routine_correspondence_and_provenance.sql'
FROM (VALUES
  ('amanda', 'Routine business correspondence from Amanda''s own mailbox, internal or external, within operations and vendor coordination (banks and vendors included): acknowledgments, status updates, information and document requests, follow-ups, scheduling, answers from existing records. Communicating, never executing: restricted content stays a Draft Queue item.',
    '{"mailbox":"own","classifications":["internal","vendor_general","vendor_financial"],"screen":"restrictedTopics external","send_check":"team.amanda_internal_send_check","switch":"TEAM_ROUTINE_CORRESPONDENCE"}'),
  ('kat', 'Routine accounting correspondence from Kat''s own mailbox with banks, vendors and staff: acknowledgments, status updates, information and document requests, follow-ups. Never a bank file, payment instruction or commitment.',
    '{"mailbox":"own","classifications":["internal","vendor_financial","vendor_general"],"screen":"restrictedTopics external","send_check":"team.amanda_internal_send_check","switch":"TEAM_ROUTINE_CORRESPONDENCE"}'),
  ('emma', 'Routine accounts payable vendor correspondence from Emma''s own mailbox: acknowledgments, invoice status, W-9 and document requests, follow-ups. Never a payment promise or commitment.',
    '{"mailbox":"own","classifications":["internal","vendor_financial","vendor_general"],"screen":"restrictedTopics external","send_check":"team.amanda_internal_send_check","switch":"TEAM_ROUTINE_CORRESPONDENCE"}'),
  ('annie', 'Routine ACC correspondence from Annie''s own mailbox: acknowledgments, status updates, information requests and follow-ups on applications. Decisions keep their own ACC path.',
    '{"mailbox":"own","classifications":["internal","acc_request","vendor_general"],"screen":"restrictedTopics external","send_check":"team.amanda_internal_send_check","switch":"TEAM_ROUTINE_CORRESPONDENCE"}'),
  ('reese', 'Routine closings and title correspondence from Reese''s own mailbox: acknowledgments, status updates, document requests and follow-ups with title companies. Never a payoff, resale certificate figure or commitment.',
    '{"mailbox":"own","classifications":["internal","vendor_general","vendor_financial"],"screen":"restrictedTopics external","send_check":"team.amanda_internal_send_check","switch":"TEAM_ROUTINE_CORRESPONDENCE"}'),
  ('tessa', 'Routine scheduling correspondence from Tessa''s own mailbox: acknowledgments, availability and scheduling. Only mail about scheduling is in role.',
    '{"mailbox":"own","classifications":["internal","vendor_general"],"topic":"scheduling","screen":"restrictedTopics external","send_check":"team.amanda_internal_send_check","switch":"TEAM_ROUTINE_CORRESPONDENCE"}')
) AS s(persona, description, conditions)
WHERE NOT EXISTS (SELECT 1 FROM delegated_authorities d WHERE d.persona = s.persona AND d.action_class = 'routine_correspondence');

COMMIT;
