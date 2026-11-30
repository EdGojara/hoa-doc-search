-- ============================================================================
-- 596_delegated_authority.sql  (Ed Gojara 2026-11-28)
-- ----------------------------------------------------------------------------
-- Standing delegated authority for the AI team, as DATA. Ed's instruction of
-- 2026-11-28: "I am granting Kat standing authority to prepare and post journal
-- entries across all associations as part of her normal responsibilities as
-- Accounting Manager. I do not want to approve every journal entry or routine
-- accounting transaction ... All AI employees should have appropriate standing
-- authority to execute transactions within their assigned responsibilities and
-- established policies ... Retain my authorization for discretionary financial
-- decisions, policy changes, unauthorized movement of funds, refunds, write-offs
-- and other matters requiring executive judgment."
--
-- A chat instruction is never recorded as an authenticated owner approval. The
-- record of decision is that instruction; the AUTHENTICATED owner act that
-- activates it is applying THIS migration in the owner-only Review / Approve &
-- Apply panel. Until it is applied nothing here exists and every path keeps
-- working exactly as before (per-transaction requests through Tessa).
--
--   delegated_authorities                 one row per (persona, action class,
--                                         version): scope, limits, conditions,
--                                         escalation rules, grant evidence.
--                                         Append-only: a row is never edited or
--                                         deleted; it is superseded (a later
--                                         migration inserts version N+1) or
--                                         revoked, once each. service_role may
--                                         READ it and REVOKE a row (which only
--                                         narrows authority); it cannot insert
--                                         or widen one. Restricted classes can
--                                         never be granted (CHECK constraint).
--   delegated_authority_restricted_classes  the classes that always go to the
--                                         owner through Tessa (data, read-only).
--   accounting_run_approve_standing()     approves ONE prepared Kat run under an
--                                         active authority, atomically: persona,
--                                         community scope, covered process,
--                                         per-transaction and per-day limits,
--                                         evidence. The approver recorded is the
--                                         AI employee under authority <id>; it
--                                         is refused if it would name a person's
--                                         email (never the owner's identity).
--   owner_authorizations: status          'superseded' (append-only lifecycle):
--                                         a routine request retired because
--                                         standing authority now covers it, with
--                                         the authority id and what was done.
--   authorization_events.delegated_authority_id   the authority a standing
--                                         execution ran under.
--
-- Controls are unchanged and still enforced where they live: posted-entry
-- immutability (529), duplicate source references, closed-period protection
-- (528 books-closed guard), the owner-only period close (517), journal entry
-- corrections (588), tier-3 money movement never by reply (577).
--
-- Record ownership: association_record (authority evidence for the
-- association's books). Server-only: RLS on, service_role read grants.
-- No journal entry, ledger row, balance or payment is created or changed.
-- ============================================================================
BEGIN;

-- 1) Restricted classes: always the owner's decision, never standing authority --
CREATE TABLE IF NOT EXISTS delegated_authority_restricted_classes (
  action_class text PRIMARY KEY CHECK (action_class ~ '^[a-z_]+$'),
  reason       text NOT NULL CHECK (length(btrim(reason)) >= 10)
);
COMMENT ON TABLE delegated_authority_restricted_classes IS 'association_record: action classes that always escalate to the owner through Tessa (migration 596). Read-only for the server.';
INSERT INTO delegated_authority_restricted_classes (action_class, reason) VALUES
  ('refund', 'Refunds return money to a member or third party: executive decision.'),
  ('write_off', 'A write-off forgives an amount owed: executive decision.'),
  ('waiver', 'A waiver forgives a charge, fee or interest: executive decision.'),
  ('homeowner_credit', 'A discretionary credit to a member account reduces what is owed: treated as a waiver.'),
  ('legal_posting_reversal', 'Reversing a legal bill-back reduces a member balance: treated as a waiver (migration 585 path stays owner-authorized).'),
  ('cash_transfer', 'Movement of funds between bank accounts or funds.'),
  ('payment_release', 'Releasing a vendor payment moves money.'),
  ('check_run', 'A check run disburses money.'),
  ('payout', 'A payout moves money out of an association account.'),
  ('disbursement', 'Any disbursement not already approved moves money.'),
  ('vendor_bank_change', 'Changing vendor bank details redirects money.'),
  ('policy_change', 'Rates, fees, interest policy or accounting policy changes.'),
  ('rate_change', 'Assessment or fee rate changes are policy.'),
  ('chart_of_accounts_change', 'Chart of accounts changes are accounting policy.'),
  ('discretionary_decision', 'Matters requiring executive judgment.'),
  ('period_close', 'Only the owner closes an accounting period (migration 517).'),
  ('period_reopen', 'Reopening a closed period is an owner decision.')
ON CONFLICT (action_class) DO NOTHING;
ALTER TABLE delegated_authority_restricted_classes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON delegated_authority_restricted_classes FROM PUBLIC, anon, authenticated;
GRANT SELECT ON delegated_authority_restricted_classes TO service_role;

-- 2) The delegated authority policy ---------------------------------------------
CREATE TABLE IF NOT EXISTS delegated_authorities (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  persona                text NOT NULL CHECK (persona IN ('kat', 'emma', 'reese', 'amanda', 'annie', 'miranda', 'paige', 'tessa', 'claire')),
  action_class           text NOT NULL CHECK (action_class ~ '^[a-z_]+$'),
  version                integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  description            text NOT NULL CHECK (length(btrim(description)) >= 10),
  executes               boolean NOT NULL DEFAULT true,   -- false: maps an authority an existing module already exercises (no new execution path)
  scope_all_communities  boolean NOT NULL DEFAULT true,
  scope_community_ids    uuid[] NOT NULL DEFAULT '{}',
  per_transaction_cents  bigint CHECK (per_transaction_cents IS NULL OR per_transaction_cents > 0),
  per_day_cents          bigint CHECK (per_day_cents IS NULL OR per_day_cents > 0),
  conditions             jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(conditions) = 'object'),
  escalate_if            jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(escalate_if) = 'array'),
  granted_by             text NOT NULL CHECK (length(btrim(granted_by)) > 0),
  granted_evidence       text NOT NULL CHECK (length(btrim(granted_evidence)) >= 20),
  granted_at             timestamptz NOT NULL DEFAULT now(),
  granted_via            text NOT NULL CHECK (granted_via ~ '^([0-9]{3}_[a-z0-9_]+\.sql|owner_authorization:[0-9a-f-]{36})$'),
  superseded_at          timestamptz,
  superseded_by          uuid REFERENCES delegated_authorities(id) ON DELETE RESTRICT,
  revoked_at             timestamptz,
  revoked_by             text,
  revoke_reason          text,
  CONSTRAINT delegated_authorities_version_unique UNIQUE (persona, action_class, version),
  CONSTRAINT delegated_authorities_scope_shape CHECK (scope_all_communities OR cardinality(scope_community_ids) > 0),
  CONSTRAINT delegated_authorities_revoke_shape CHECK (revoked_at IS NULL OR (length(btrim(coalesce(revoked_by, ''))) > 0 AND length(btrim(coalesce(revoke_reason, ''))) >= 10)),
  -- A restricted class can never be granted standing authority, by any migration that keeps this check.
  CONSTRAINT delegated_authorities_not_restricted CHECK (action_class NOT IN ('refund', 'write_off', 'waiver', 'homeowner_credit', 'legal_posting_reversal',
    'cash_transfer', 'payment_release', 'check_run', 'payout', 'disbursement', 'vendor_bank_change', 'policy_change', 'rate_change',
    'chart_of_accounts_change', 'discretionary_decision', 'period_close', 'period_reopen'))
);
COMMENT ON TABLE delegated_authorities IS 'association_record: standing delegated authority of the AI team (migration 596). Append-only, versioned; superseded or revoked once, never edited or deleted. Inserted only by an owner-applied migration.';
CREATE UNIQUE INDEX IF NOT EXISTS uq_delegated_authorities_active ON delegated_authorities (persona, action_class) WHERE superseded_at IS NULL AND revoked_at IS NULL;

CREATE OR REPLACE FUNCTION delegated_authorities_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'a delegated authority is permanent; revoke it instead' USING ERRCODE = 'check_violation'; END IF;
  IF (NEW.id, NEW.persona, NEW.action_class, NEW.version, NEW.description, NEW.executes, NEW.scope_all_communities, NEW.scope_community_ids,
      NEW.per_transaction_cents, NEW.per_day_cents, NEW.conditions, NEW.escalate_if, NEW.granted_by, NEW.granted_evidence, NEW.granted_at, NEW.granted_via)
     IS DISTINCT FROM (OLD.id, OLD.persona, OLD.action_class, OLD.version, OLD.description, OLD.executes, OLD.scope_all_communities, OLD.scope_community_ids,
      OLD.per_transaction_cents, OLD.per_day_cents, OLD.conditions, OLD.escalate_if, OLD.granted_by, OLD.granted_evidence, OLD.granted_at, OLD.granted_via) THEN
    RAISE EXCEPTION 'a delegated authority cannot be changed; a migration supersedes it with a new version' USING ERRCODE = 'check_violation';
  END IF;
  -- Superseding (a later migration): set superseded_at, insert version N+1, then point superseded_by at it. Each once.
  IF OLD.superseded_at IS NOT NULL AND NEW.superseded_at IS DISTINCT FROM OLD.superseded_at THEN
    RAISE EXCEPTION 'a delegated authority is superseded once' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.superseded_by IS NOT NULL AND NEW.superseded_by IS DISTINCT FROM OLD.superseded_by THEN
    RAISE EXCEPTION 'a delegated authority names its successor once' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.superseded_by IS NOT NULL AND NEW.superseded_at IS NULL THEN RAISE EXCEPTION 'a successor is named only for a superseded authority' USING ERRCODE = 'check_violation'; END IF;
  IF OLD.revoked_at IS NOT NULL AND (NEW.revoked_at, NEW.revoked_by, NEW.revoke_reason) IS DISTINCT FROM (OLD.revoked_at, OLD.revoked_by, OLD.revoke_reason) THEN
    RAISE EXCEPTION 'a delegated authority is revoked once' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$fn$;
DROP TRIGGER IF EXISTS trg_delegated_authorities_guard ON delegated_authorities;
CREATE TRIGGER trg_delegated_authorities_guard BEFORE UPDATE OR DELETE ON delegated_authorities FOR EACH ROW EXECUTE FUNCTION delegated_authorities_guard();

ALTER TABLE delegated_authorities ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON delegated_authorities FROM PUBLIC, anon, authenticated;
GRANT SELECT ON delegated_authorities TO service_role;

-- Revoking only narrows authority, so the server may do it (with a written reason).
CREATE OR REPLACE FUNCTION delegated_authority_revoke(p_id uuid, p_by text, p_reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE d delegated_authorities%ROWTYPE;
BEGIN
  IF length(btrim(coalesce(p_by, ''))) = 0 OR length(btrim(coalesce(p_reason, ''))) < 10 THEN RAISE EXCEPTION 'who revokes and why (10+ characters) are required' USING ERRCODE = 'check_violation'; END IF;
  SELECT * INTO d FROM delegated_authorities WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'no such delegated authority' USING ERRCODE = 'check_violation'; END IF;
  IF d.revoked_at IS NOT NULL THEN RETURN jsonb_build_object('id', d.id, 'already_revoked', true); END IF;
  UPDATE delegated_authorities SET revoked_at = now(), revoked_by = btrim(p_by), revoke_reason = btrim(p_reason) WHERE id = p_id;
  RETURN jsonb_build_object('id', d.id, 'revoked', true);
END;
$fn$;
REVOKE ALL ON FUNCTION delegated_authority_revoke(uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION delegated_authority_revoke(uuid, text, text) TO service_role;

-- 3) Seed: Ed's 2026-11-28 standing authority (version 1) -----------------------
-- Limits: per_transaction_cents above which the item escalates to Ed; per_day_cents per
-- authority across all associations. conditions.materiality_cents: above it (and within the
-- limit) an item goes to Amanda's independent review instead of posting.
INSERT INTO delegated_authorities (persona, action_class, version, description, executes, per_transaction_cents, per_day_cents, conditions, escalate_if, granted_by, granted_evidence, granted_via)
SELECT s.persona, s.action_class, 1, s.description, s.executes, s.per_tx, s.per_day, s.conditions::jsonb, s.escalate_if::jsonb,
  'Ed Gojara (owner)', 'Ed Gojara 2026-11-28 instruction (chat), activated by applying migration 596 in the owner-only Approve & Apply panel', '596_delegated_authority.sql'
FROM (VALUES
  ('kat', 'journal_entry', 'Prepare and post ordinary journal entries (Kat journal-entry runs) within accounting controls.', true, 2500000::bigint, 10000000::bigint,
    '{"processes":["journal_entry"],"requires_evidence":true,"requires_validation":true,"period_open":true,"materiality_cents":1000000,"backdate_days":45}',
    '["unusual","unsupported","over_limit","restricted_class","restricted_account","closed_period"]'),
  ('kat', 'accrual', 'Cutoff accruals and their reversals, deferrals with prepaid schedules (cutoff adjustment runs).', true, 5000000, 20000000,
    '{"processes":["cutoff_adjustment"],"requires_evidence":true,"requires_validation":true,"period_open":true,"materiality_cents":2500000,"backdate_days":45}',
    '["unusual","unsupported","over_limit","restricted_class","restricted_account","closed_period"]'),
  ('kat', 'recognition', 'Amortization and recognition of approved recognition schedules (assessment revenue, prepaid insurance and similar).', true, 25000000, 100000000,
    '{"processes":["recognition"],"requires_validation":true,"period_open":true,"materiality_cents":25000000,"backdate_days":62}',
    '["over_limit","closed_period","balance_mismatch"]'),
  ('kat', 'reclassification', 'Evidence-backed reclassifications between accounts (reclassification runs).', true, 5000000, 20000000,
    '{"processes":["reclassification"],"requires_evidence":true,"requires_validation":true,"period_open":true,"materiality_cents":1000000,"backdate_days":45}',
    '["unusual","unsupported","over_limit","restricted_account","closed_period"]'),
  ('kat', 'correction', 'Corrections only by traceable adjusting or reversing entries, linked to the corrected entry (journal_entry_corrections), and voids of system-generated postings in an open period.', true, 2500000, 10000000,
    '{"processes":["journal_entry"],"requires_evidence":true,"requires_validation":true,"period_open":true,"materiality_cents":1000000,"backdate_days":45,"linked_correction_required":true}',
    '["unusual","unsupported","over_limit","restricted_class","closed_period"]'),
  ('kat', 'assessment_charge', 'Homeowner assessment, closing and capitalization charges posted to the owner ledger and GL under the governing documents and approved rates.', true, 500000, 10000000,
    '{"processes":["journal_entry"],"requires_evidence":true,"requires_validation":true,"period_open":true,"materiality_cents":300000,"backdate_days":45}',
    '["unusual","unsupported","over_limit","closed_period"]'),
  ('kat', 'interest', 'Late interest under the community''s configured interest policy (community_accounting_automation), including interest corrections on the policy.', true, 1500000, 5000000,
    '{"processes":["interest","journal_entry"],"requires_policy":"community_accounting_automation.interest","requires_validation":true,"period_open":true,"materiality_cents":500000}',
    '["over_limit","closed_period","stale_ledger","policy_missing"]'),
  ('kat', 'bank_reconciliation', 'Monthly bank reconciliations and the entries Kat proposes with bank evidence.', true, 2500000, 10000000,
    '{"processes":["bank_reconciliation"],"requires_evidence":true,"requires_validation":true,"period_open":true,"materiality_cents":1000000,"backdate_days":62}',
    '["unusual","unsupported","over_limit","restricted_account","closed_period"]'),
  ('kat', 'account_reconciliation', 'Read-only account reconciliations (GL 2300 control); recording the review posts nothing.', true, NULL, NULL,
    '{"processes":["account_reconciliation"],"posts_nothing":true}',
    '[]'),
  ('kat', 'check_receipt_record', 'Recording homeowner check receipts (one owner account) through Check Receipts, every duplicate check re-run. Recording moves no money.', true, 1000000, 10000000,
    '{"requires_evidence":true,"requires_validation":true,"period_open":true,"materiality_cents":500000,"duplicate_checks":true}',
    '["unusual","over_limit","possible_duplicate","closed_period"]'),
  ('kat', 'check_allocation', 'Recording split homeowner checks through Check Receipts allocations. Recording moves no money.', true, 1000000, 10000000,
    '{"requires_evidence":true,"requires_validation":true,"period_open":true,"materiality_cents":500000,"duplicate_checks":true}',
    '["unusual","over_limit","possible_duplicate","closed_period"]'),
  ('kat', 'closing_package_accounting', 'Closing-package accounting: buyer capitalization fees and pre-cutover buyer shares posted after Reese records the transfers.', true, 2500000, 10000000,
    '{"processes":["journal_entry"],"requires_evidence":true,"requires_validation":true,"period_open":true,"materiality_cents":1500000}',
    '["over_limit","closed_period"]'),
  ('reese', 'ownership_transfer', 'Ownership transfers from recorded settlement documents through the closing package path (Ownership Review), with the proration it posts.', true, NULL, NULL,
    '{"requires_settlement_document":true,"requires_validation":true,"max_transfers_per_package":25}',
    '["unsupported","package_changed","over_limit"]'),
  ('emma', 'ap_autodraft_record', 'Recording a cleared automatic (ACH) draft against its accrued Payables bill: the bank already moved the money.', true, 2500000, 15000000,
    '{"requires_evidence":true,"requires_validation":true,"period_open":true,"materiality_cents":1000000}',
    '["unusual","over_limit","closed_period"]'),
  ('emma', 'ap_bill_entry', 'AP bill entry and coding through AP intake (existing module controls: duplicate invoice, sales tax coding, holds). Mapped, not widened.', false, NULL, NULL,
    '{"existing_path":"lib/ap/intake"}', '[]'),
  ('amanda', 'independent_review', 'Independent review of unusual or unsupported transactions routed from standing authority: clear it to execute under the teammate''s authority, or escalate it to Ed as one executive decision.', true, NULL, NULL,
    '{"requires_note":true}', '["restricted_class","over_limit"]'),
  ('amanda', 'exception_routing', 'Oversight of the accounting function: significant exceptions are brought to Ed. Mapped, not widened.', false, NULL, NULL,
    '{"existing_path":"lib/amanda/context teamStatus"}', '[]'),
  ('amanda', 'internal_correspondence', 'Answering internal email from staff and AI teammates without Ed approval (standing 2026-11-28; restricted topics and external mail unchanged). Mapped, not widened.', false, NULL, NULL,
    '{"existing_path":"lib/amanda/internal_replies"}', '[]'),
  ('annie', 'acc_routine_decision', 'Routine ACC decisions including denials (migration 569); concrete additions and driveways stay with Ed. Mapped, not widened.', false, NULL, NULL,
    '{"existing_path":"migration 569 acc routine"}', '[]')
) AS s(persona, action_class, description, executes, per_tx, per_day, conditions, escalate_if)
WHERE NOT EXISTS (SELECT 1 FROM delegated_authorities d WHERE d.persona = s.persona AND d.action_class = s.action_class);

-- 4) Approve ONE Kat run under standing authority, atomically -----------------
CREATE OR REPLACE FUNCTION accounting_run_approve_standing(p_authority uuid, p_run_id uuid, p_persona text, p_amount_cents bigint, p_largest_cents bigint, p_include jsonb, p_evidence jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE d delegated_authorities%ROWTYPE; r accounting_runs%ROWTYPE; lbl text; used bigint; who text; day_start timestamptz;
BEGIN
  who := CASE p_persona WHEN 'kat' THEN 'Kat Reed (AI accounting manager)' WHEN 'emma' THEN 'Emma (AI accounts payable)' WHEN 'reese' THEN 'Reese (AI resale and closings)' WHEN 'amanda' THEN 'Amanda (AI community manager)' ELSE NULL END;
  IF who IS NULL THEN RAISE EXCEPTION 'standing authority executes only for an AI teammate' USING ERRCODE = 'check_violation'; END IF;
  SELECT * INTO d FROM delegated_authorities WHERE id = p_authority FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'no such delegated authority' USING ERRCODE = 'check_violation'; END IF;
  IF d.revoked_at IS NOT NULL THEN RAISE EXCEPTION 'delegated authority % was revoked at %', d.id, d.revoked_at USING ERRCODE = 'check_violation'; END IF;
  IF d.superseded_at IS NOT NULL THEN RAISE EXCEPTION 'delegated authority % was superseded', d.id USING ERRCODE = 'check_violation'; END IF;
  IF NOT d.executes THEN RAISE EXCEPTION 'delegated authority % maps an existing module and does not execute runs', d.id USING ERRCODE = 'check_violation'; END IF;
  IF d.persona <> p_persona THEN RAISE EXCEPTION 'delegated authority % belongs to %, not %', d.id, d.persona, p_persona USING ERRCODE = 'check_violation'; END IF;
  IF p_evidence IS NULL OR jsonb_typeof(p_evidence) <> 'object' OR length(btrim(coalesce(p_evidence->>'explanation', ''))) < 10 THEN
    RAISE EXCEPTION 'standing authority needs the explanation of the work (10+ characters)' USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO r FROM accounting_runs WHERE id = p_run_id FOR UPDATE;
  IF NOT FOUND OR r.status <> 'prepared' THEN RAISE EXCEPTION 'run % is not prepared', p_run_id USING ERRCODE = 'check_violation'; END IF;
  IF NOT (d.scope_all_communities OR r.community_id = ANY (d.scope_community_ids)) THEN RAISE EXCEPTION 'run % is outside the authority''s communities', p_run_id USING ERRCODE = 'check_violation'; END IF;
  IF NOT (d.conditions ? 'processes') OR NOT (r.process IN (SELECT jsonb_array_elements_text(d.conditions->'processes'))) THEN
    RAISE EXCEPTION 'delegated authority % does not cover % runs', d.id, r.process USING ERRCODE = 'check_violation';
  END IF;
  IF p_amount_cents IS NULL OR p_amount_cents < 0 OR p_largest_cents IS NULL OR p_largest_cents < 0 OR p_largest_cents > p_amount_cents THEN
    RAISE EXCEPTION 'the run total and its largest entry are required' USING ERRCODE = 'check_violation';
  END IF;
  -- Per transaction = each entry of the run; per day = the run total added to today's standing total.
  IF d.per_transaction_cents IS NOT NULL AND p_largest_cents > d.per_transaction_cents THEN
    RAISE EXCEPTION 'run % has an entry of % cents, over the standing limit of % cents; it goes to the owner', p_run_id, p_largest_cents, d.per_transaction_cents USING ERRCODE = 'check_violation';
  END IF;
  IF d.per_day_cents IS NOT NULL THEN
    day_start := (date_trunc('day', now() AT TIME ZONE 'America/Chicago')) AT TIME ZONE 'America/Chicago';
    SELECT coalesce(sum(coalesce((e.detail->>'amount_cents')::bigint, 0)), 0) INTO used FROM accounting_run_events e
     WHERE e.event = 'approved' AND e.detail->>'channel' = 'standing_authority' AND e.detail->>'authority_id' = d.id::text AND e.created_at >= day_start;
    IF used + p_amount_cents > d.per_day_cents THEN
      RAISE EXCEPTION 'the standing daily limit of % cents for this authority would be exceeded (% used today); it goes to the owner', d.per_day_cents, used USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  lbl := who || ' under standing authority ' || d.id::text || ' (' || d.action_class || ' v' || d.version || ')';
  IF position('@' IN lbl) > 0 THEN RAISE EXCEPTION 'a standing-authority approver is never a person''s identity' USING ERRCODE = 'check_violation'; END IF;
  UPDATE accounting_runs SET status = 'approved', approved_by = lbl, approved_at = now() WHERE id = p_run_id;
  INSERT INTO accounting_run_events (run_id, event, actor, detail)
  VALUES (p_run_id, 'approved', lbl, jsonb_build_object('channel', 'standing_authority', 'authority_id', d.id, 'authority_version', d.version, 'action_class', d.action_class,
    'persona', p_persona, 'amount_cents', p_amount_cents, 'largest_cents', p_largest_cents, 'include', coalesce(p_include, '[]'::jsonb), 'fingerprint', accounting_run_fingerprint(p_run_id),
    'evidence', p_evidence, 'granted_evidence', d.granted_evidence));
  RETURN jsonb_build_object('run_id', p_run_id, 'approver', lbl, 'authority_id', d.id, 'authority_version', d.version, 'action_class', d.action_class);
END;
$fn$;
REVOKE ALL ON FUNCTION accounting_run_approve_standing(uuid, uuid, text, bigint, bigint, jsonb, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION accounting_run_approve_standing(uuid, uuid, text, bigint, bigint, jsonb, jsonb) TO service_role;

-- 5) Owner authorizations: 'superseded' by standing authority (append-only) ----
ALTER TABLE owner_authorizations ADD COLUMN IF NOT EXISTS superseded_at timestamptz;
ALTER TABLE owner_authorizations ADD COLUMN IF NOT EXISTS superseded_by_authority_id uuid REFERENCES delegated_authorities(id) ON DELETE RESTRICT;
ALTER TABLE owner_authorizations DROP CONSTRAINT IF EXISTS owner_authorizations_status_check;
ALTER TABLE owner_authorizations ADD CONSTRAINT owner_authorizations_status_check CHECK (status IN ('requested', 'authorized', 'executed', 'expired', 'revoked', 'superseded'));
ALTER TABLE owner_authorizations DROP CONSTRAINT IF EXISTS owner_authorizations_superseded_shape;
ALTER TABLE owner_authorizations ADD CONSTRAINT owner_authorizations_superseded_shape CHECK (status <> 'superseded' OR (superseded_at IS NOT NULL AND superseded_by_authority_id IS NOT NULL));
-- The authorized-evidence shape (555) applies to authorized and executed requests; a superseded request may
-- have been retired from 'requested' (no reply ever recorded) or from 'authorized' (its evidence stays as it was).
ALTER TABLE owner_authorizations DROP CONSTRAINT IF EXISTS owner_authorizations_authorized_shape;
ALTER TABLE owner_authorizations ADD CONSTRAINT owner_authorizations_authorized_shape CHECK (status IN ('requested', 'expired', 'revoked', 'superseded') OR (
  -- owner_chat (section 7): the owner's own words in his Claude Code session, verified line by line.
  authorized_by_user_id IS NOT NULL AND authorized_by_email IS NOT NULL AND authorized_at IS NOT NULL
  AND evidence->>'channel' = 'owner_chat' AND evidence->>'source' = 'claude_code' AND evidence ? 'session_id' AND evidence ? 'message_uuid'
  AND evidence ? 'message_timestamp' AND length(coalesce(evidence->>'instruction_text', '')) > 0 AND length(coalesce(evidence->>'quote', '')) > 0
  AND position(evidence->>'quote' IN evidence->>'instruction_text') > 0 AND coalesce(evidence->>'line_sha256', '') ~ '^[0-9a-f]{64}$'
  AND request_message_id IS NULL
) OR (
  authorized_by_user_id IS NOT NULL AND authorized_by_email IS NOT NULL AND authorized_at IS NOT NULL
  AND request_message_id IS NOT NULL AND request_conversation_id IS NOT NULL
  AND evidence ? 'internet_message_id' AND evidence->>'auth_as' = 'Internal' AND evidence ? 'auth_source' AND evidence ? 'auth_mechanism'
  AND evidence->>'conversation_id' = request_conversation_id
  AND (evidence->>'in_reply_to' = request_message_id OR position(request_message_id IN coalesce(evidence->>'references', '')) > 0)));

-- The guard of migration 555, plus: requested|authorized -> superseded, and the supersession is written once.
CREATE OR REPLACE FUNCTION owner_authorizations_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'an owner authorization is permanent' USING ERRCODE = 'check_violation'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'requested' OR NEW.authorized_by_user_id IS NOT NULL OR NEW.authorized_at IS NOT NULL OR NEW.evidence IS NOT NULL OR NEW.executed_at IS NOT NULL
       OR NEW.request_message_id IS NOT NULL OR NEW.request_conversation_id IS NOT NULL OR NEW.request_sent_at IS NOT NULL
       OR NEW.superseded_at IS NOT NULL OR NEW.superseded_by_authority_id IS NOT NULL THEN
      RAISE EXCEPTION 'an owner authorization is created as an unsent request; only the owner''s reply authorizes it' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.items_sha256 IS DISTINCT FROM conversion_sha256_jsonb(NEW.items) THEN RAISE EXCEPTION 'items_sha256 must be the hash of the items' USING ERRCODE = 'check_violation'; END IF;
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.scope, NEW.subject, NEW.summary, NEW.items, NEW.items_sha256, NEW.owner_email, NEW.requested_by, NEW.requested_at, NEW.expires_at)
     IS DISTINCT FROM (OLD.id, OLD.scope, OLD.subject, OLD.summary, OLD.items, OLD.items_sha256, OLD.owner_email, OLD.requested_by, OLD.requested_at, OLD.expires_at) THEN
    RAISE EXCEPTION 'an owner authorization''s request is fixed' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.request_message_id IS NOT NULL AND (NEW.request_message_id, NEW.request_conversation_id, NEW.request_sent_at) IS DISTINCT FROM (OLD.request_message_id, OLD.request_conversation_id, OLD.request_sent_at) THEN
    RAISE EXCEPTION 'the request email''s identity is recorded once' USING ERRCODE = 'check_violation';
  END IF;
  IF coalesce(current_setting('trusted.owner_authorization_writer', true), 'off') <> 'on' THEN
    RAISE EXCEPTION 'owner authorizations change only through their functions' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT ((OLD.status = 'requested' AND NEW.status IN ('authorized', 'expired', 'revoked', 'superseded')) OR (OLD.status = 'authorized' AND NEW.status IN ('executed', 'revoked', 'superseded')) OR OLD.status = NEW.status) THEN
    RAISE EXCEPTION 'an owner authorization cannot move from % to %', OLD.status, NEW.status USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status <> 'requested' AND (NEW.authorized_by_user_id, NEW.authorized_by_email, NEW.authorized_at, NEW.evidence) IS DISTINCT FROM (OLD.authorized_by_user_id, OLD.authorized_by_email, OLD.authorized_at, OLD.evidence) THEN
    RAISE EXCEPTION 'an authorization and its evidence are permanent' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.superseded_at IS NOT NULL AND (NEW.superseded_at, NEW.superseded_by_authority_id) IS DISTINCT FROM (OLD.superseded_at, OLD.superseded_by_authority_id) THEN
    RAISE EXCEPTION 'a supersession is recorded once' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$fn$;

-- Retire ONE open request because standing authority now covers its class. The authority must be active
-- and executing; what was done (executed under standing, already done, no longer valid) is recorded.
CREATE OR REPLACE FUNCTION owner_authorization_supersede(p_id uuid, p_authority uuid, p_execution jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE a owner_authorizations%ROWTYPE; d delegated_authorities%ROWTYPE;
BEGIN
  SELECT * INTO d FROM delegated_authorities WHERE id = p_authority;
  IF NOT FOUND OR d.revoked_at IS NOT NULL OR d.superseded_at IS NOT NULL OR NOT d.executes THEN RAISE EXCEPTION 'no active executing delegated authority %', p_authority USING ERRCODE = 'check_violation'; END IF;
  IF p_execution IS NULL OR jsonb_typeof(p_execution) <> 'object' OR length(btrim(coalesce(p_execution->>'note', ''))) < 10 THEN RAISE EXCEPTION 'record what was done (note, 10+ characters)' USING ERRCODE = 'check_violation'; END IF;
  SELECT * INTO a FROM owner_authorizations WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'no such owner authorization' USING ERRCODE = 'check_violation'; END IF;
  IF a.status NOT IN ('requested', 'authorized') THEN RAISE EXCEPTION 'only an open request is superseded (this one is %)', a.status USING ERRCODE = 'check_violation'; END IF;
  PERFORM set_config('trusted.owner_authorization_writer', 'on', true);
  UPDATE owner_authorizations SET status = 'superseded', superseded_at = now(), superseded_by_authority_id = d.id,
    execution = coalesce(a.execution, '{}'::jsonb) || jsonb_build_object('superseded_by_standing_authority', d.id, 'authority_class', d.action_class, 'retired', p_execution)
   WHERE id = p_id;
  PERFORM set_config('trusted.owner_authorization_writer', 'off', true);
  RETURN jsonb_build_object('id', p_id, 'status', 'superseded', 'authority_id', d.id);
END;
$fn$;
REVOKE ALL ON FUNCTION owner_authorization_supersede(uuid, uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION owner_authorization_supersede(uuid, uuid, jsonb) TO service_role;

-- 6) The ledger names the authority a standing execution ran under -----------
ALTER TABLE authorization_events ADD COLUMN IF NOT EXISTS delegated_authority_id uuid REFERENCES delegated_authorities(id) ON DELETE RESTRICT;
CREATE INDEX IF NOT EXISTS idx_authorization_events_delegated ON authorization_events (delegated_authority_id, occurred_at) WHERE delegated_authority_id IS NOT NULL;


-- 7) owner_chat: the owner's explicit authorization in his authenticated chat session -------
-- Ed 2026-11-28: "Authenticated chat should be a valid channel for my executive instructions and
-- approvals ... AI-generated statements must never be treated as owner authorization." The source is the
-- Claude Code transcript on the owner's machine (the harness writes it; one JSON line per turn). A
-- recorder (scripts/record_owner_chat_authorization.js, lib/authorization/owner_chat.js) accepts ONLY a
-- genuine human turn (type user, not a sidechain, userType external, human text, not a tool result or a
-- system / agent / task notification), whose verbatim words contain the quote, within the age limit,
-- with its uuid chain intact; it hashes the line and the line before it. The request itself is created
-- by the module's own request function (exact items, fingerprints built in the database) and is then
-- authorized here instead of by an email reply; every executor runs unchanged (status authorized, scope,
-- fingerprints, revalidation). A chat-authorized request is never also sent by email.
ALTER TABLE authorization_events DROP CONSTRAINT IF EXISTS authorization_events_channel_check;
ALTER TABLE authorization_events ADD CONSTRAINT authorization_events_channel_check
  CHECK (channel IS NULL OR channel IN ('email', 'in_app', 'conversation', 'grant', 'standing', 'voice', 'integration', 'system', 'owner_chat'));

CREATE UNIQUE INDEX IF NOT EXISTS uq_owner_authorizations_chat_message_scope ON owner_authorizations ((evidence->>'message_uuid'), scope)
  WHERE evidence->>'channel' = 'owner_chat' AND status IN ('authorized', 'executed');

CREATE OR REPLACE FUNCTION owner_authorization_record_chat(p_id uuid, p_user_id text, p_email text, p_evidence jsonb, p_max_age_hours integer DEFAULT 24)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE a owner_authorizations%ROWTYPE; e jsonb := coalesce(p_evidence, '{}'::jsonb); ts timestamptz;
BEGIN
  IF p_max_age_hours IS NULL OR p_max_age_hours < 1 OR p_max_age_hours > 72 THEN RAISE EXCEPTION 'the chat age limit is 1 to 72 hours' USING ERRCODE = 'check_violation'; END IF;
  SELECT * INTO a FROM owner_authorizations WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'no such owner authorization' USING ERRCODE = 'check_violation'; END IF;
  IF a.status <> 'requested' THEN RAISE EXCEPTION 'this authorization is already %', a.status USING ERRCODE = 'check_violation'; END IF;
  IF now() > a.expires_at THEN RAISE EXCEPTION 'this authorization request expired at %', a.expires_at USING ERRCODE = 'check_violation'; END IF;
  IF a.request_message_id IS NOT NULL THEN RAISE EXCEPTION 'this request was sent by email; only the owner''s reply to it authorizes it' USING ERRCODE = 'check_violation'; END IF;
  IF lower(btrim(coalesce(p_email, ''))) <> a.owner_email THEN RAISE EXCEPTION 'only the owner the request names can authorize it' USING ERRCODE = 'check_violation'; END IF;
  IF length(btrim(coalesce(p_user_id, ''))) = 0 THEN RAISE EXCEPTION 'the owner''s user id is required' USING ERRCODE = 'check_violation'; END IF;
  IF e->>'channel' IS DISTINCT FROM 'owner_chat' OR e->>'source' IS DISTINCT FROM 'claude_code' THEN RAISE EXCEPTION 'owner_chat evidence is required' USING ERRCODE = 'check_violation'; END IF;
  IF coalesce(e->>'message_uuid', '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' OR length(btrim(coalesce(e->>'session_id', ''))) < 8 THEN
    RAISE EXCEPTION 'the chat message uuid and session id are required' USING ERRCODE = 'check_violation';
  END IF;
  IF coalesce(e->>'line_sha256', '') !~ '^[0-9a-f]{64}$' OR coalesce(e->>'prev_line_sha256', '') !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION 'the line and previous-line hashes are required' USING ERRCODE = 'check_violation'; END IF;
  IF length(btrim(coalesce(e->>'quote', ''))) < 2 OR position(e->>'quote' IN coalesce(e->>'instruction_text', '')) = 0 THEN
    RAISE EXCEPTION 'the quoted authorization must appear verbatim in the owner''s instruction' USING ERRCODE = 'check_violation';
  END IF;
  BEGIN ts := (e->>'message_timestamp')::timestamptz; EXCEPTION WHEN others THEN RAISE EXCEPTION 'the message timestamp is not a timestamp' USING ERRCODE = 'check_violation'; END;
  IF ts > now() + interval '5 minutes' OR ts < now() - make_interval(hours => p_max_age_hours) THEN
    RAISE EXCEPTION 'the owner''s message is % old; the limit is % hours', now() - ts, p_max_age_hours USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM owner_authorizations o WHERE o.id <> a.id AND o.scope = a.scope AND o.status IN ('authorized', 'executed')
             AND o.evidence->>'channel' = 'owner_chat' AND o.evidence->>'message_uuid' = e->>'message_uuid') THEN
    RAISE EXCEPTION 'this chat message is already recorded as the owner''s authorization of % work', a.scope USING ERRCODE = 'check_violation';
  END IF;
  PERFORM set_config('trusted.owner_authorization_writer', 'on', true);
  UPDATE owner_authorizations SET status = 'authorized', authorized_by_user_id = p_user_id, authorized_by_email = lower(btrim(p_email)), authorized_at = now(), evidence = e WHERE id = p_id;
  PERFORM set_config('trusted.owner_authorization_writer', 'off', true);
  RETURN jsonb_build_object('id', p_id, 'status', 'authorized', 'channel', 'owner_chat');
END;
$fn$;
REVOKE ALL ON FUNCTION owner_authorization_record_chat(uuid, text, text, jsonb, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION owner_authorization_record_chat(uuid, text, text, jsonb, integer) TO service_role;

-- 8) Delegated-authority policy changes the owner authorizes (chat or email) ------------------
-- After this migration, a new version of a policy row (or a revocation) is an owner authorization of
-- scope 'delegated_authority_policy': the exact row spec is the item, fingerprinted in the database.
-- delegated_authority_apply_authorized() applies ONLY an authorized, unexpired request, supersedes the
-- current version and inserts the next one. The restricted-class CHECK still applies: no authorization
-- can grant refunds, write-offs, waivers, movement of funds, policy changes or the period close.
DO $$
DECLARE def text; list text;
BEGIN
  SELECT pg_get_constraintdef(c.oid) INTO def FROM pg_constraint c WHERE c.conrelid = 'owner_authorizations'::regclass AND c.conname = 'owner_authorizations_scope_check';
  IF def IS NULL THEN RAISE EXCEPTION 'owner_authorizations_scope_check not found'; END IF;
  list := substring(def FROM 'ARRAY\[(.*)\]');
  IF list IS NULL THEN RAISE EXCEPTION 'unexpected scope constraint shape: %', def; END IF;
  IF position('delegated_authority_policy' IN def) = 0 THEN
    EXECUTE 'ALTER TABLE owner_authorizations DROP CONSTRAINT owner_authorizations_scope_check';
    list := list || ', ''delegated_authority_policy''::text';
    EXECUTE format('ALTER TABLE owner_authorizations ADD CONSTRAINT owner_authorizations_scope_check CHECK (scope = ANY (ARRAY[%s]))', list);
  END IF;
END $$;

-- The fingerprint of one policy change: the spec itself (its number and fingerprint fields excluded).
CREATE OR REPLACE FUNCTION delegated_authority_spec_sha256(p_spec jsonb) RETURNS text LANGUAGE sql STABLE AS $fn$
  SELECT conversion_sha256_jsonb(p_spec - 'fingerprint' - 'n')
$fn$;

CREATE OR REPLACE FUNCTION owner_authorization_request_policy(p_subject text, p_summary text, p_items jsonb, p_owner_email text, p_requested_by text, p_hours integer DEFAULT 72)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE it jsonb; spec jsonb; items jsonb := '[]'::jsonb; n int := 0; new_id uuid;
BEGIN
  IF p_hours IS NULL OR p_hours < 1 OR p_hours > 168 THEN RAISE EXCEPTION 'an authorization request expires within 1 to 168 hours' USING ERRCODE = 'check_violation'; END IF;
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN RAISE EXCEPTION 'list at least one policy change' USING ERRCODE = 'check_violation'; END IF;
  FOR it IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    n := n + 1;
    IF coalesce(it->>'op', '') NOT IN ('grant', 'revoke') THEN RAISE EXCEPTION 'policy change %: op is grant or revoke', n USING ERRCODE = 'check_violation'; END IF;
    IF length(btrim(coalesce(it->>'persona', ''))) = 0 OR length(btrim(coalesce(it->>'action_class', ''))) = 0 THEN RAISE EXCEPTION 'policy change %: persona and action_class are required', n USING ERRCODE = 'check_violation'; END IF;
    IF it->>'op' = 'grant' AND EXISTS (SELECT 1 FROM delegated_authority_restricted_classes r WHERE r.action_class = it->>'action_class') THEN
      RAISE EXCEPTION 'policy change %: % is a restricted class and cannot be delegated', n, it->>'action_class' USING ERRCODE = 'check_violation';
    END IF;
    spec := (it - 'fingerprint' - 'n') || jsonb_build_object('object_type', 'delegated_authority');
    items := items || jsonb_build_array(spec || jsonb_build_object('n', n, 'fingerprint', delegated_authority_spec_sha256(spec)));
  END LOOP;
  INSERT INTO owner_authorizations (scope, subject, summary, items, items_sha256, owner_email, requested_by, expires_at)
  VALUES ('delegated_authority_policy', btrim(p_subject), p_summary, items, conversion_sha256_jsonb(items), lower(btrim(p_owner_email)), p_requested_by, now() + make_interval(hours => p_hours))
  RETURNING id INTO new_id;
  RETURN jsonb_build_object('id', new_id, 'items', items, 'items_sha256', conversion_sha256_jsonb(items));
END;
$fn$;

CREATE OR REPLACE FUNCTION delegated_authority_apply_authorized(p_authorization uuid, p_agent text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE a owner_authorizations%ROWTYPE; it jsonb; cur_id uuid; nv int; new_id uuid; done jsonb := '[]'::jsonb; via text;
BEGIN
  IF length(btrim(coalesce(p_agent, ''))) = 0 THEN RAISE EXCEPTION 'the executing agent is required' USING ERRCODE = 'check_violation'; END IF;
  SELECT * INTO a FROM owner_authorizations WHERE id = p_authorization FOR UPDATE;
  IF NOT FOUND OR a.status <> 'authorized' OR a.scope <> 'delegated_authority_policy' THEN RAISE EXCEPTION 'no authorized policy change %', p_authorization USING ERRCODE = 'check_violation'; END IF;
  IF now() > a.expires_at THEN RAISE EXCEPTION 'the owner authorization expired at %', a.expires_at USING ERRCODE = 'check_violation'; END IF;
  via := 'owner_authorization:' || a.id::text;
  FOR it IN SELECT * FROM jsonb_array_elements(a.items) LOOP
    IF delegated_authority_spec_sha256(it) IS DISTINCT FROM it->>'fingerprint' THEN RAISE EXCEPTION 'policy change % does not match what the owner authorized', it->>'n' USING ERRCODE = 'check_violation'; END IF;
    cur_id := NULL;
    SELECT id INTO cur_id FROM delegated_authorities WHERE persona = it->>'persona' AND action_class = it->>'action_class' AND superseded_at IS NULL AND revoked_at IS NULL FOR UPDATE;
    IF it->>'op' = 'revoke' THEN
      IF cur_id IS NULL THEN RAISE EXCEPTION 'nothing active to revoke for % %', it->>'persona', it->>'action_class' USING ERRCODE = 'check_violation'; END IF;
      UPDATE delegated_authorities SET revoked_at = now(), revoked_by = a.authorized_by_email || ' (' || via || ')',
        revoke_reason = coalesce(nullif(btrim(it->>'reason'), ''), 'revoked by the owner''s authorization ' || a.id::text) WHERE id = cur_id;
      done := done || jsonb_build_array(jsonb_build_object('op', 'revoke', 'id', cur_id));
      CONTINUE;
    END IF;
    SELECT coalesce(max(version), 0) + 1 INTO nv FROM delegated_authorities WHERE persona = it->>'persona' AND action_class = it->>'action_class';
    IF cur_id IS NOT NULL THEN UPDATE delegated_authorities SET superseded_at = now() WHERE id = cur_id; END IF;
    INSERT INTO delegated_authorities (persona, action_class, version, description, executes, scope_all_communities, scope_community_ids, per_transaction_cents, per_day_cents,
      conditions, escalate_if, granted_by, granted_evidence, granted_via)
    VALUES (it->>'persona', it->>'action_class', nv, it->>'description', coalesce((it->>'executes')::boolean, true), coalesce((it->>'scope_all_communities')::boolean, true),
      coalesce((SELECT array_agg(x::uuid) FROM jsonb_array_elements_text(coalesce(it->'scope_community_ids', '[]'::jsonb)) x), '{}'::uuid[]),
      nullif(it->>'per_transaction_cents', '')::bigint, nullif(it->>'per_day_cents', '')::bigint, coalesce(it->'conditions', '{}'::jsonb), coalesce(it->'escalate_if', '[]'::jsonb),
      'Ed Gojara (owner)', 'Owner authorization ' || a.id::text || ' (' || coalesce(a.evidence->>'channel', 'email') || ', authorized ' || a.authorized_at::text || ')', via)
    RETURNING id INTO new_id;
    IF cur_id IS NOT NULL THEN UPDATE delegated_authorities SET superseded_by = new_id WHERE id = cur_id; END IF;
    done := done || jsonb_build_array(jsonb_build_object('op', 'grant', 'id', new_id, 'version', nv, 'supersedes', cur_id));
  END LOOP;
  PERFORM set_config('trusted.owner_authorization_writer', 'on', true);
  UPDATE owner_authorizations SET status = 'executed', executed_at = now(), execution = jsonb_build_object('applied', done, 'executed_by', p_agent) WHERE id = a.id;
  PERFORM set_config('trusted.owner_authorization_writer', 'off', true);
  RETURN jsonb_build_object('id', a.id, 'applied', done);
END;
$fn$;
REVOKE ALL ON FUNCTION delegated_authority_spec_sha256(jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION owner_authorization_request_policy(text, text, jsonb, text, text, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION delegated_authority_apply_authorized(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION delegated_authority_spec_sha256(jsonb), owner_authorization_request_policy(text, text, jsonb, text, text, integer), delegated_authority_apply_authorized(uuid, text) TO service_role;


-- 9) The approver recorded for an owner-authorized run names the channel truthfully -------------
-- email: "<owner> (authorized by email reply, owner authorization <id>; executed by <agent>)" (unchanged);
-- owner_chat: "<owner> (owner, authorized in chat <timestamp>, message <uuid>, owner authorization <id>; executed by <agent>)".
CREATE OR REPLACE FUNCTION owner_authorization_approver_label(p_authorization uuid, p_agent_id text, p_agent_label text)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $fn$
  SELECT CASE WHEN a.evidence->>'channel' = 'owner_chat'
    THEN a.authorized_by_email || ' (owner, authorized in chat ' || (a.evidence->>'message_timestamp') || ', message ' || (a.evidence->>'message_uuid') || ', owner authorization ' || a.id::text || '; executed by ' || coalesce(nullif(btrim(p_agent_label), ''), p_agent_id) || ')'
    ELSE a.authorized_by_email || ' (authorized by email reply, owner authorization ' || a.id::text || '; executed by ' || coalesce(nullif(btrim(p_agent_label), ''), p_agent_id) || ')' END
  FROM owner_authorizations a WHERE a.id = p_authorization
$fn$;
REVOKE ALL ON FUNCTION owner_authorization_approver_label(uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION owner_authorization_approver_label(uuid, text, text) TO service_role;

-- The two owner-authorized run approvals (566, and 595's closing package with resale entries), unchanged except the
-- approver label and the evidence id.
CREATE OR REPLACE FUNCTION accounting_run_approve_delegated(p_authorization uuid, p_run_id uuid, p_agent_id text, p_agent_label text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE a owner_authorizations%ROWTYPE; r accounting_runs%ROWTYPE; item jsonb; fp text; lbl text;
BEGIN
  IF length(btrim(coalesce(p_agent_id, ''))) = 0 THEN RAISE EXCEPTION 'the executing agent is required' USING ERRCODE = 'check_violation'; END IF;
  SELECT * INTO a FROM owner_authorizations WHERE id = p_authorization FOR SHARE;
  IF NOT FOUND OR a.status <> 'authorized' OR a.scope <> 'accounting_runs' THEN RAISE EXCEPTION 'no authorized owner authorization of accounting runs %', p_authorization USING ERRCODE = 'check_violation'; END IF;
  IF now() > a.expires_at THEN RAISE EXCEPTION 'the owner authorization expired at %', a.expires_at USING ERRCODE = 'check_violation'; END IF;
  SELECT x INTO item FROM jsonb_array_elements(a.items) x WHERE x->>'run_id' = p_run_id::text;
  IF item IS NULL THEN RAISE EXCEPTION 'the owner did not authorize run %', p_run_id USING ERRCODE = 'check_violation'; END IF;
  SELECT * INTO r FROM accounting_runs WHERE id = p_run_id FOR UPDATE;
  IF NOT FOUND OR r.status <> 'prepared' THEN RAISE EXCEPTION 'run % is not prepared', p_run_id USING ERRCODE = 'check_violation'; END IF;
  fp := accounting_run_fingerprint(p_run_id);
  IF fp IS DISTINCT FROM item->>'fingerprint' THEN RAISE EXCEPTION 'run % changed after the owner authorized it (fingerprint mismatch)', p_run_id USING ERRCODE = 'check_violation'; END IF;
  lbl := owner_authorization_approver_label(a.id, p_agent_id, p_agent_label);
  UPDATE accounting_runs SET status = 'approved', approved_by = lbl, approved_at = now() WHERE id = p_run_id;
  INSERT INTO accounting_run_events (run_id, event, actor, detail)
  VALUES (p_run_id, 'approved', lbl, jsonb_build_object('channel', 'owner_authorization', 'authorization_id', a.id, 'authorized_by_user_id', a.authorized_by_user_id,
    'authorized_by_email', a.authorized_by_email, 'authorized_at', a.authorized_at, 'channel_detail', coalesce(a.evidence->>'channel', 'email'), 'evidence_message_id', coalesce(a.evidence->>'internet_message_id', a.evidence->>'message_uuid'),
    'items_sha256', a.items_sha256, 'fingerprint', fp, 'include', item->'include', 'executed_by', p_agent_id));
  RETURN jsonb_build_object('run_id', p_run_id, 'approver', lbl, 'include', item->'include', 'authorized_by_user_id', a.authorized_by_user_id,
    'authorized_by_email', a.authorized_by_email, 'authorization_id', a.id);
END;
$fn$;

CREATE OR REPLACE FUNCTION accounting_run_approve_closing_package(p_authorization uuid, p_run_id uuid, p_agent_id text, p_agent_label text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE a owner_authorizations%ROWTYPE; r accounting_runs%ROWTYPE; e jsonb; item jsonb; pid text; st text; lbl text; inc jsonb := '[]'::jsonb; kind text;
  sub text; line jsonb;
BEGIN
  IF length(btrim(coalesce(p_agent_id, ''))) = 0 THEN RAISE EXCEPTION 'the executing agent is required' USING ERRCODE = 'check_violation'; END IF;
  SELECT * INTO a FROM owner_authorizations WHERE id = p_authorization FOR SHARE;
  IF NOT FOUND OR a.status <> 'authorized' OR a.scope <> 'closing_packages' THEN RAISE EXCEPTION 'no authorized owner authorization of a closing package %', p_authorization USING ERRCODE = 'check_violation'; END IF;
  IF now() > a.expires_at THEN RAISE EXCEPTION 'the owner authorization expired at %', a.expires_at USING ERRCODE = 'check_violation'; END IF;
  SELECT * INTO r FROM accounting_runs WHERE id = p_run_id FOR UPDATE;
  IF NOT FOUND OR r.status <> 'prepared' OR r.process <> 'journal_entry' THEN RAISE EXCEPTION 'run % is not a prepared journal-entry run', p_run_id USING ERRCODE = 'check_violation'; END IF;
  IF r.community_id::text IS DISTINCT FROM (a.items->0->>'community_id') THEN RAISE EXCEPTION 'run % is for another community', p_run_id USING ERRCODE = 'check_violation'; END IF;
  IF jsonb_array_length(coalesce(r.preview->'items', '[]'::jsonb)) = 0 THEN RAISE EXCEPTION 'run % has no entries', p_run_id USING ERRCODE = 'check_violation'; END IF;
  FOR e IN SELECT * FROM jsonb_array_elements(r.preview->'items') LOOP
    sub := NULL;
    IF coalesce(e->>'id', '') ~ '^capfee-' THEN kind := 'capfee'; pid := substr(e->>'id', 8);
    ELSIF coalesce(e->>'id', '') ~ '^clospro-' THEN kind := 'clospro'; pid := substr(e->>'id', 9);
    ELSIF coalesce(e->>'id', '') ~ '^closfee-[0-9a-f-]{36}-[a-z0-9_]{1,40}$' THEN kind := 'closfee'; pid := substr(e->>'id', 9, 36); sub := substr(e->>'id', 46);
    ELSIF coalesce(e->>'id', '') ~ '^closint-[0-9a-f-]{36}-[0-9]{4}-(0[1-9]|1[0-2])$' THEN kind := 'closint'; pid := substr(e->>'id', 9, 36); sub := substr(e->>'id', 46);
    ELSE RAISE EXCEPTION 'entry % is not a capitalization fee, a pre-cutover buyer share, a resale transfer fee or resale settlement interest of this package', e->>'id' USING ERRCODE = 'check_violation';
    END IF;
    item := NULL;
    SELECT x INTO item FROM jsonb_array_elements(a.items) x WHERE x->>'proposal_id' = pid;
    IF item IS NULL THEN RAISE EXCEPTION 'the owner did not authorize the transfer of entry %', e->>'id' USING ERRCODE = 'check_violation'; END IF;
    IF (e->'homeowner'->>'property_id') IS DISTINCT FROM (item->>'property_id') THEN
      RAISE EXCEPTION 'entry % differs from what the owner authorized', e->>'id' USING ERRCODE = 'check_violation'; END IF;
    IF kind = 'capfee' AND (e->>'amount_cents') IS DISTINCT FROM (item->>'capitalization_cents') THEN
      RAISE EXCEPTION 'entry % differs from what the owner authorized', e->>'id' USING ERRCODE = 'check_violation'; END IF;
    IF kind = 'clospro' AND (coalesce(item->>'accounting_path', '') <> 'package_entry'
        OR (e->>'amount_cents') IS DISTINCT FROM (item->>'proration_entry_cents')
        OR (item->>'proration_entry_cents') IS DISTINCT FROM (item->>'homeowner_due_cents')) THEN
      RAISE EXCEPTION 'entry % differs from what the owner authorized', e->>'id' USING ERRCODE = 'check_violation'; END IF;
    IF kind IN ('closfee', 'closint') AND coalesce(item->>'closing_kind', '') <> 'resale' THEN
      RAISE EXCEPTION 'entry % belongs to a resale, and the authorized transfer is not one', e->>'id' USING ERRCODE = 'check_violation'; END IF;
    IF kind = 'closfee' THEN
      line := NULL;
      SELECT f INTO line FROM jsonb_array_elements(coalesce(item->'fees', '[]'::jsonb)) f WHERE f->>'code' = sub;
      IF line IS NULL OR (e->>'amount_cents') IS DISTINCT FROM (line->>'amount_cents') OR coalesce(e->'homeowner'->>'kind', '') <> 'charge' THEN
        RAISE EXCEPTION 'entry % differs from what the owner authorized', e->>'id' USING ERRCODE = 'check_violation'; END IF;
    END IF;
    IF kind = 'closint' THEN
      line := NULL;
      SELECT x INTO line FROM jsonb_array_elements(coalesce(item->'settlement_interest', '[]'::jsonb)) x WHERE x->>'month' = sub;
      IF line IS NULL OR coalesce(line->>'cents', '') !~ '^-?[0-9]+$' OR (line->>'cents')::bigint = 0
          OR (e->>'amount_cents') IS DISTINCT FROM abs((line->>'cents')::bigint)::text
          OR coalesce(e->'homeowner'->>'kind', '') <> (CASE WHEN (line->>'cents')::bigint > 0 THEN 'charge' ELSE 'credit' END)
          OR (e->'homeowner'->>'corrects_month') IS DISTINCT FROM sub
          OR (e->'homeowner'->>'tenure_id') IS DISTINCT FROM (item->>'seller_tenure_id') THEN
        RAISE EXCEPTION 'entry % differs from what the owner authorized', e->>'id' USING ERRCODE = 'check_violation'; END IF;
    END IF;
    SELECT status INTO st FROM ownership_change_proposals WHERE id = pid::uuid;
    IF st IS DISTINCT FROM 'approved' THEN RAISE EXCEPTION 'the transfer of entry % is not completed', e->>'id' USING ERRCODE = 'check_violation'; END IF;
    inc := inc || jsonb_build_array(e->>'id');
  END LOOP;
  lbl := owner_authorization_approver_label(a.id, p_agent_id, p_agent_label);
  UPDATE accounting_runs SET status = 'approved', approved_by = lbl, approved_at = now() WHERE id = p_run_id;
  INSERT INTO accounting_run_events (run_id, event, actor, detail)
  VALUES (p_run_id, 'approved', lbl, jsonb_build_object('channel', 'owner_authorization', 'authorization_id', a.id, 'scope', a.scope, 'authorized_by_user_id', a.authorized_by_user_id,
    'authorized_by_email', a.authorized_by_email, 'authorized_at', a.authorized_at, 'channel_detail', coalesce(a.evidence->>'channel', 'email'), 'evidence_message_id', coalesce(a.evidence->>'internet_message_id', a.evidence->>'message_uuid'),
    'items_sha256', a.items_sha256, 'include', inc, 'executed_by', p_agent_id));
  RETURN jsonb_build_object('run_id', p_run_id, 'approver', lbl, 'include', inc, 'authorized_by_user_id', a.authorized_by_user_id,
    'authorized_by_email', a.authorized_by_email, 'authorization_id', a.id);
END;
$fn$;

COMMIT;
