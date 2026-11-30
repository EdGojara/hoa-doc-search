-- ============================================================================
-- 617_ai_actor_audit_identity.sql  (Ed Gojara 2026-11-29, issue #572)
-- ----------------------------------------------------------------------------
-- Ed: "AI teammates must be able to record actions under their own identities,
-- including the authority under which they acted. They should never need to
-- impersonate a human staff member."
--
-- audit_events (migration 545) required a signed-in employee: actor_user_id
-- NOT NULL with a foreign key to user_profiles. An AI teammate had no honest
-- way to write the canonical trail. This migration adds the AI actor BESIDE
-- the human one. No employee account (user_profiles or auth.users) is created
-- for any AI teammate, and none is ever named on an AI event.
--
--   human event   actor_user_id set (exactly as before); the AI columns NULL.
--   AI event      actor_user_id NULL; actor_persona = the roster persona
--                 (lib/team/roster.js; the CHECK below is kept equal to it by
--                 tests/test_ai_audit_identity.js); and EXACTLY ONE authority
--                 reference: delegated_authority_id (standing authority, 596),
--                 owner_authorization_id (an owner authorization, 577), or
--                 authority_class (a mapped authority an existing module
--                 already exercises; never a restricted class).
--   CHECK audit_events_actor_kind guarantees exactly one actor kind per row.
--
-- idempotency_key (optional, unique when present): a retried AI write records
-- one event, never two. evidence (jsonb, optional): the source documents.
--
-- Every existing row is a human event and satisfies the new CHECK unchanged.
-- The append-only trigger, the insert-only grants and RLS are untouched.
-- Writers: lib/audit/record_event.js recordAuditEvent (human, unchanged) and
-- recordAiAuditEvent (AI). Record ownership: unchanged (per row).
--
-- Rollback: code first (revert the PR). The columns are nullable and unused by
-- old code; restoring NOT NULL on actor_user_id would need every AI event gone,
-- which the append-only rule forbids, so the schema stays.
-- ============================================================================
BEGIN;

ALTER TABLE audit_events ALTER COLUMN actor_user_id DROP NOT NULL;
ALTER TABLE audit_events ADD COLUMN IF NOT EXISTS actor_persona          text;
ALTER TABLE audit_events ADD COLUMN IF NOT EXISTS delegated_authority_id uuid;
ALTER TABLE audit_events ADD COLUMN IF NOT EXISTS owner_authorization_id uuid;
ALTER TABLE audit_events ADD COLUMN IF NOT EXISTS authority_class        text;
ALTER TABLE audit_events ADD COLUMN IF NOT EXISTS evidence               jsonb;
ALTER TABLE audit_events ADD COLUMN IF NOT EXISTS idempotency_key        text;

DO $c$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'audit_events_delegated_authority_id_fkey') THEN
    ALTER TABLE audit_events ADD CONSTRAINT audit_events_delegated_authority_id_fkey
      FOREIGN KEY (delegated_authority_id) REFERENCES delegated_authorities(id) ON DELETE RESTRICT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'audit_events_owner_authorization_id_fkey') THEN
    ALTER TABLE audit_events ADD CONSTRAINT audit_events_owner_authorization_id_fkey
      FOREIGN KEY (owner_authorization_id) REFERENCES owner_authorizations(id) ON DELETE RESTRICT;
  END IF;
  -- The AI teammates on the roster (lib/team/roster.js, without the 'general' desk).
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'audit_events_actor_persona_check') THEN
    ALTER TABLE audit_events ADD CONSTRAINT audit_events_actor_persona_check CHECK (actor_persona IS NULL OR actor_persona IN (
      'claire', 'isabella', 'mei', 'priya', 'emma', 'kat', 'annie', 'miranda', 'amanda', 'reese', 'darby', 'paige', 'phoebe', 'maggie', 'tessa'));
  END IF;
  -- A mapped authority class is never one the owner keeps for himself (the 596 restricted list).
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'audit_events_authority_class_check') THEN
    ALTER TABLE audit_events ADD CONSTRAINT audit_events_authority_class_check CHECK (authority_class IS NULL OR (authority_class ~ '^[a-z_]+$'
      AND authority_class NOT IN ('refund', 'write_off', 'waiver', 'homeowner_credit', 'legal_posting_reversal', 'cash_transfer', 'payment_release', 'check_run',
        'payout', 'disbursement', 'vendor_bank_change', 'policy_change', 'rate_change', 'chart_of_accounts_change', 'discretionary_decision', 'period_close', 'period_reopen')));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'audit_events_evidence_shape') THEN
    ALTER TABLE audit_events ADD CONSTRAINT audit_events_evidence_shape CHECK (evidence IS NULL OR jsonb_typeof(evidence) = 'object');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'audit_events_idempotency_key_shape') THEN
    ALTER TABLE audit_events ADD CONSTRAINT audit_events_idempotency_key_shape CHECK (idempotency_key IS NULL OR length(btrim(idempotency_key)) BETWEEN 8 AND 300);
  END IF;
  -- Exactly one actor kind: a signed-in employee, or an AI teammate under exactly one authority.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'audit_events_actor_kind') THEN
    ALTER TABLE audit_events ADD CONSTRAINT audit_events_actor_kind CHECK (
      (actor_user_id IS NOT NULL AND actor_persona IS NULL AND delegated_authority_id IS NULL AND owner_authorization_id IS NULL AND authority_class IS NULL)
      OR (actor_user_id IS NULL AND actor_persona IS NOT NULL AND num_nonnulls(delegated_authority_id, owner_authorization_id, authority_class) = 1));
  END IF;
END $c$;

COMMENT ON COLUMN audit_events.actor_user_id IS 'The signed-in employee (human events). NULL only on an AI event (migration 617), which names actor_persona and its authority instead.';
COMMENT ON COLUMN audit_events.actor_persona IS 'The AI teammate that acted (roster persona, migration 617). Never set together with actor_user_id: no impersonation.';
COMMENT ON COLUMN audit_events.delegated_authority_id IS 'AI event: the standing delegated authority (migration 596) the teammate acted under.';
COMMENT ON COLUMN audit_events.owner_authorization_id IS 'AI event: the owner authorization (migration 577) the teammate executed.';
COMMENT ON COLUMN audit_events.authority_class IS 'AI event: a mapped authority class an existing module exercises (never a restricted class).';
COMMENT ON COLUMN audit_events.evidence IS 'The source documents of the action (document, email message, basis). Migration 617.';
COMMENT ON COLUMN audit_events.idempotency_key IS 'A retried write records one event (unique when present). Migration 617.';

CREATE UNIQUE INDEX IF NOT EXISTS uq_audit_events_idempotency_key ON audit_events (idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_audit_events_persona ON audit_events (actor_persona, created_at DESC) WHERE actor_persona IS NOT NULL;

COMMENT ON TABLE audit_events IS 'Canonical append-only audit trail (migration 545). Insert-only; a trigger rejects UPDATE, DELETE and TRUNCATE. Each event names ONE actor: a signed-in employee (actor_user_id) or an AI teammate (actor_persona) with the authority it acted under (migration 617). Written by lib/audit/record_event.js, close_violation_with_audit() and the record functions of 549 / 619.';

COMMIT;
