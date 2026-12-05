-- 658_two_way_homeowner_messaging.sql
--
-- Two-way homeowner messaging on the existing conversation model (Ed Gojara 2026-12-04).
-- ONE conversation = one homeowner_threads row; every message in either direction = one
-- messages row (migration 161). The Communications hub (email_messages), Homeowner 360 and
-- the portal all read these rows; nothing is copied.
--
-- Ed 2026-12-04, verbatim decisions this migration carries:
--   "Give Claire routine homeowner correspondence authority, consistent with her role and the
--    authority given to our other AI employees. I do not want to approve routine
--    correspondence."
--   "Maintain one authoritative communication record that is accessible through the
--    Communications Hub, Homeowner 360 and the portal. Do not duplicate records."
--   "Also incorporate Annie's architectural review correspondence into this same
--    infrastructure, linked to the specific application and her existing ARC workflow."
--
-- Changes (additive; no existing row is changed except none):
--   homeowner_threads
--     related_type / related_id  a conversation anchored to one record: an ACC case
--                                (acc_decision, Annie), a violation (Miranda), or an email
--                                campaign (a homeowner's reply to a broadcast). Both or neither.
--                                One OPEN thread per (anchor, homeowner contact).
--     assigned_persona           the AI teammate who owns the conversation (routing result).
--   messages
--     sender_type 'ai_teammate'  an AI teammate other than Claire wrote it; sender_persona names
--                                her. ('claire' stays valid for existing rows and Claire.)
--     sender_persona             the teammate key (claire, annie, kat, ...), for AI senders.
--     email_message_id           the email copy of this message (the notification we sent, a
--                                homeowner's emailed reply, or an ACC email): the link that lets
--                                every surface show the message once.
--     notice_mode                what the notification email carried: full text, a sign-in
--                                notice (sensitive content), or none.
--     the 161 status trigger      an AI teammate's message counts as Bedrock's response, the same
--                                as Claire's and staff's (first response, ball to the homeowner).
--     last_responder_type and thread_audit_log.actor_type accept 'ai_teammate' (the trigger copies
--                                sender_type into both, so without this an Annie message would fail).
--   email_messages
--     thread_id                  the portal conversation an email belongs to.
--   delegated_authorities
--     claire routine_correspondence v1 (homeowner_request), same shape as migration 631.
--
-- Record ownership: unchanged (161: message bodies association_record; routing workpaper).
-- Requires 161 (threads), 261 (email_messages), 631 (routine_correspondence authorities).

BEGIN;

ALTER TABLE homeowner_threads ADD COLUMN IF NOT EXISTS related_type text;
ALTER TABLE homeowner_threads ADD COLUMN IF NOT EXISTS related_id uuid;
ALTER TABLE homeowner_threads ADD COLUMN IF NOT EXISTS assigned_persona text;
ALTER TABLE homeowner_threads ADD CONSTRAINT homeowner_threads_related_pair CHECK ((related_type IS NULL) = (related_id IS NULL));
ALTER TABLE homeowner_threads ADD CONSTRAINT homeowner_threads_related_type_known CHECK (related_type IS NULL OR related_type IN ('acc_decision', 'violation', 'email_campaign'));
CREATE UNIQUE INDEX IF NOT EXISTS uq_homeowner_threads_open_anchor ON homeowner_threads (related_type, related_id, primary_contact_id)
  WHERE related_type IS NOT NULL AND next_action_status <> 'closed';
CREATE INDEX IF NOT EXISTS idx_homeowner_threads_contact ON homeowner_threads (primary_contact_id, last_message_at DESC);
COMMENT ON COLUMN homeowner_threads.related_type IS 'Migration 658: the record this conversation is about (acc_decision, violation, email_campaign); NULL for a general portal conversation.';
COMMENT ON COLUMN homeowner_threads.assigned_persona IS 'Migration 658: the AI teammate who owns the conversation (lib/comms routing). People take over through the hub.';

ALTER TABLE messages DROP CONSTRAINT IF EXISTS messages_sender_type_check;
ALTER TABLE messages ADD CONSTRAINT messages_sender_type_check CHECK (sender_type IN ('homeowner', 'staff', 'claire', 'ai_teammate', 'system'));
ALTER TABLE messages ADD COLUMN IF NOT EXISTS sender_persona text;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS email_message_id uuid;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS notice_mode text;
ALTER TABLE messages ADD CONSTRAINT messages_email_message_fkey FOREIGN KEY (email_message_id) REFERENCES email_messages(id) ON DELETE SET NULL;
ALTER TABLE messages ADD CONSTRAINT messages_notice_mode_known CHECK (notice_mode IS NULL OR notice_mode IN ('full', 'notice', 'none'));
ALTER TABLE messages ADD CONSTRAINT messages_ai_sender_named CHECK (sender_type <> 'ai_teammate' OR sender_persona IS NOT NULL);
ALTER TABLE homeowner_threads DROP CONSTRAINT IF EXISTS homeowner_threads_last_responder_type_check;
ALTER TABLE homeowner_threads ADD CONSTRAINT homeowner_threads_last_responder_type_check CHECK (last_responder_type IS NULL OR last_responder_type IN ('homeowner', 'staff', 'claire', 'ai_teammate', 'system'));
ALTER TABLE thread_audit_log DROP CONSTRAINT IF EXISTS thread_audit_log_actor_type_check;
ALTER TABLE thread_audit_log ADD CONSTRAINT thread_audit_log_actor_type_check CHECK (actor_type IS NULL OR actor_type IN ('homeowner', 'staff', 'claire', 'ai_teammate', 'system'));

-- 161's sync, unchanged except that an AI teammate's outbound message counts like Claire's.
CREATE OR REPLACE FUNCTION trusted_thread_activity_sync() RETURNS trigger AS $$
DECLARE
  v_thread homeowner_threads%ROWTYPE;
BEGIN
  SELECT * INTO v_thread FROM homeowner_threads WHERE id = NEW.thread_id;
  IF NOT FOUND THEN RETURN NEW; END IF;

  UPDATE homeowner_threads
  SET
    last_message_at = NEW.created_at,
    last_responder_type = NEW.sender_type,
    last_responder_id = NEW.sender_id,
    last_homeowner_message_at = CASE WHEN NEW.sender_type = 'homeowner' THEN NEW.created_at ELSE last_homeowner_message_at END,
    last_staff_message_at = CASE WHEN NEW.sender_type IN ('staff','claire','ai_teammate') THEN NEW.created_at ELSE last_staff_message_at END,
    first_responded_at = CASE
      WHEN first_responded_at IS NULL AND NEW.direction = 'outbound' AND NEW.sender_type IN ('staff','claire','ai_teammate')
      THEN NEW.created_at
      ELSE first_responded_at
    END,
    next_action_status = CASE
      WHEN NEW.sender_type = 'homeowner' AND v_thread.next_action_status IN ('awaiting_homeowner', 'closure_pending')
        THEN 'awaiting_staff_followup'
      WHEN NEW.sender_type = 'homeowner' AND v_thread.next_action_status = 'closed'
        THEN 'awaiting_staff_followup'
      WHEN NEW.direction = 'outbound' AND NEW.sender_type IN ('staff','claire','ai_teammate')
        AND v_thread.next_action_status IN ('awaiting_staff_first_response', 'awaiting_staff_followup')
        THEN 'awaiting_homeowner'
      ELSE next_action_status
    END,
    closure_proposed_at = CASE
      WHEN NEW.sender_type = 'homeowner' AND v_thread.next_action_status = 'closure_pending'
        THEN NULL
      ELSE closure_proposed_at
    END,
    closed_at = CASE
      WHEN NEW.sender_type = 'homeowner' AND v_thread.closed_at IS NOT NULL
        THEN NULL
      ELSE closed_at
    END,
    closed_reason = CASE
      WHEN NEW.sender_type = 'homeowner' AND v_thread.closed_at IS NOT NULL
        THEN 'reopened'
      ELSE closed_reason
    END
  WHERE id = NEW.thread_id;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE INDEX IF NOT EXISTS idx_messages_email_message ON messages (email_message_id) WHERE email_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_messages_external_event ON messages (external_event_id) WHERE external_event_id IS NOT NULL;
COMMENT ON COLUMN messages.email_message_id IS 'Migration 658: the email_messages row that is the email copy of this message. Surfaces show the message once.';

ALTER TABLE email_messages ADD COLUMN IF NOT EXISTS thread_id uuid;
ALTER TABLE email_messages ADD CONSTRAINT email_messages_thread_fkey FOREIGN KEY (thread_id) REFERENCES homeowner_threads(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_email_messages_thread ON email_messages (thread_id) WHERE thread_id IS NOT NULL;
COMMENT ON COLUMN email_messages.thread_id IS 'Migration 658: the homeowner portal conversation this email belongs to.';

INSERT INTO delegated_authorities (persona, action_class, version, description, executes, per_transaction_cents, per_day_cents, conditions, escalate_if, granted_by, granted_evidence, granted_via)
SELECT s.persona, 'routine_correspondence', 1, s.description, true, NULL, NULL, s.conditions::jsonb,
  '["financial_commitment","contractual_commitment","sensitive_disclosure","bank_file","attachment","credentials","legal_notice","authorizes_or_executes","legal_position","sensitive_data","out_of_role","send_check"]'::jsonb,
  'Ed Gojara (owner)',
  'Ed Gojara 2026-12-04 (chat): "Give Claire routine homeowner correspondence authority, consistent with her role and the authority given to our other AI employees. I do not want to approve routine correspondence." Activated by applying migration 658 in the owner-only Approve & Apply panel.',
  '658_two_way_homeowner_messaging.sql'
FROM (VALUES
  ('claire', 'Routine homeowner correspondence from Claire''s own mailbox and the homeowner portal: acknowledgments, answers from existing records and governing documents, status updates, information requests and follow-ups. Communicating, never executing: enforcement, legal, waivers, balances and anything the restricted-content screen catches stay with a person.',
    '{"mailbox":"own","classifications":["homeowner_request"],"screen":"restrictedTopics external","send_check":"team.amanda_internal_send_check","switch":"TEAM_ROUTINE_CORRESPONDENCE"}')
) AS s(persona, description, conditions)
WHERE NOT EXISTS (SELECT 1 FROM delegated_authorities d WHERE d.persona = s.persona AND d.action_class = 'routine_correspondence');

COMMIT;
