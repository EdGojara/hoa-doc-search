#!/usr/bin/env node
// ============================================================================
// scripts/request_homeowner_record_authority.js  (Ed 2026-11-29)
// ----------------------------------------------------------------------------
// Creates the OWNER POLICY REQUEST that grants Amanda, Reese and Claire the standing
// class homeowner_record_update (mailing address and contact methods only, from a
// verified source document, no money effect). Nothing is granted by this script: the
// owner approves the request (owner_authorization_request_policy, migration 596), and
// only then delegated_authority_apply_authorized() inserts the three rows.
//
// Run ONLY after migrations 617 and 619 are applied and the code is deployed: it
// refuses otherwise (the record functions must exist).
//
//   node scripts/request_homeowner_record_authority.js --dry     print the exact items; writes nothing
//   node scripts/request_homeowner_record_authority.js --create  create the request; prints its code and id
// ============================================================================
const crypto = require('crypto');

const DESCRIPTION = "Routine homeowner record maintenance: a homeowner's mailing address and contact methods (email, phone, SMS opt-in and opt-out), only from a verified source (a document on file, the homeowner's email or a document path) with its basis; no money effect. Every change is recorded under the teammate's own identity and this authority with its source (audit_events, migration 617) through the migration 619 record functions. An address an employee entered changes only after Amanda's independent review and with newer evidence; a different primary email or phone needs the homeowner's own message or review; an opt-out is always honoured; an opt-in needs the homeowner's own message; an owner at legal, in bankruptcy, with an attorney or in foreclosure escalates to the owner.";
const CONDITIONS = { requires_evidence: true, requires_source: true, scope: ['mailing_address', 'contact_methods'], money_effect: false,
  staff_entered_rule: 'review_and_newer_evidence', opt_out: 'always_honoured', opt_in: 'homeowner_own_message', unmet_condition_route: 'review' };
const ESCALATE_IF = ['conflict_with_staff_entered_value', 'owner_at_legal_or_counsel', 'restricted_class'];

/** PURE: the exact policy items (one grant per persona). */
function policyItems() {
  return ['amanda', 'reese', 'claire'].map((persona) => ({ op: 'grant', persona, action_class: 'homeowner_record_update', description: DESCRIPTION, executes: true,
    scope_all_communities: true, scope_community_ids: [], per_transaction_cents: null, per_day_cents: null, conditions: CONDITIONS, escalate_if: ESCALATE_IF }));
}
function requestText(code) {
  return {
    subject: `Owner authorization ${code}: Amanda, Reese and Claire - standing authority for routine homeowner record maintenance`,
    summary: "Grants Amanda, Reese and Claire the homeowner_record_update class: they update a homeowner's mailing address and contact methods from a verified source document or the homeowner's own email, recorded under their own identity and this authority with the source (no employee login, no impersonation). Staff-entered addresses go to Amanda's independent review and change only with newer evidence; opt-outs are always honoured; opt-ins need the homeowner's own message; an owner at legal or with counsel escalates to you. No money effect. Revocable at any time.",
  };
}

async function main() {
  const args = process.argv.slice(2);
  const items = policyItems();
  if (!args.includes('--create')) { console.log(JSON.stringify({ dry_run: true, ...requestText('DRYRUN00'), items }, null, 2)); return; }
  require('dotenv').config();
  const { createClient } = require('@supabase/supabase-js');
  const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, { auth: { persistSession: false } });
  // The record path must be installed first (619): the grant would otherwise authorize nothing that exists.
  const { error: e619 } = await sb.from('contact_info_ai_changes').select('id', { count: 'exact', head: true });
  if (e619) { console.error(`refused: migration 619 is not applied (${e619.message})`); process.exit(2); }
  const { error: e617 } = await sb.from('audit_events').select('actor_persona', { head: true }).limit(1);
  if (e617) { console.error(`refused: migration 617 is not applied (${e617.message})`); process.exit(2); }
  const { data: open, error: eo } = await sb.from('owner_authorizations').select('id, subject').eq('scope', 'delegated_authority_policy').in('status', ['requested', 'authorized']).ilike('subject', '%routine homeowner record maintenance%').limit(5);
  if (eo) throw new Error(eo.message);
  if ((open || []).length) { console.log(JSON.stringify({ already_open: open }, null, 2)); return; }
  const code = crypto.randomBytes(4).toString('hex').toUpperCase();
  const t = requestText(code);
  const g = require('../lib/email/graph_send');
  const { data, error } = await sb.rpc('owner_authorization_request_policy', { p_subject: t.subject, p_summary: t.summary, p_items: items, p_owner_email: g.ED_MAILBOX, p_requested_by: 'ai-team:amanda', p_hours: 72 });
  if (error) { console.error('ERR', error.message); process.exit(1); }
  console.log(JSON.stringify({ code, id: data.id, subject: t.subject, items_sha256: data.items_sha256 }, null, 2));
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
module.exports = { policyItems, requestText, DESCRIPTION, CONDITIONS };
