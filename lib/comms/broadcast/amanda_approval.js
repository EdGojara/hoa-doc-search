// ============================================================================
// lib/comms/broadcast/amanda_approval.js  (Ed 2026-12-05)
// ----------------------------------------------------------------------------
// Ed: "Build Amanda's broadcast approval capability using our existing delegated
// authority framework, but leave that authority disabled until I grant it. I do
// not want a separate authority system or another development project when I
// decide to delegate."
//
// The authority is the standard delegated_authorities row (migration 596):
// persona 'amanda', action class 'broadcast_approval'. No active row = not
// granted = this module does nothing and every broadcast waits for a person.
// Granting is the framework's normal grant (an owner-applied data migration, the
// same shape as 631 and 658); revoking is setting revoked_at. No code change
// either way. Scope (all associations or a list) and limits come from the row:
//
//   conditions.notice_classes         classes she may approve
//                                     (default ['optional','essential_association'])
//   conditions.max_email_recipients   at most this many emails (default no cap)
//   conditions.allow_all_communities  a portfolio-wide broadcast (default false)
//
// Never, whatever the row says: a notice required by law or the governing
// documents, a broadcast Amanda prepared herself, an association the release
// switch does not allow, a stale preview, a failed roster cross-check, or
// wording problems (lib/comms/broadcast/approve, the one approval path).
//
// Event-driven: it runs once when a broadcast is submitted. No poller.
// ============================================================================
const ACTION_CLASS = 'broadcast_approval';
const PERSONA = 'amanda';
const DEFAULT_CLASSES = ['optional', 'essential_association'];

/** PURE: is this broadcast inside Amanda's granted authority? -> { ok, reasons[] } */
function withinAuthority(campaign, preview, authority) {
  const reasons = [];
  if (!authority) return { ok: false, reasons: ['not_granted'] };
  const cond = (authority && authority.conditions) || {};
  const classes = Array.isArray(cond.notice_classes) && cond.notice_classes.length ? cond.notice_classes : DEFAULT_CLASSES;
  if (campaign.notice_class === 'essential_statutory') reasons.push('statutory_notice_needs_a_person');
  else if (!classes.includes(campaign.notice_class)) reasons.push(`notice_class_not_delegated:${campaign.notice_class}`);
  if (String(campaign.prepared_by_persona || '').toLowerCase() === PERSONA) reasons.push('prepared_by_amanda');
  if (campaign.scope === 'all_communities' && cond.allow_all_communities !== true) reasons.push('portfolio_wide_not_delegated');
  const n = preview && preview.counts && preview.counts.email ? preview.counts.email.will_send : 0;
  if (Number.isFinite(cond.max_email_recipients) && n > cond.max_email_recipients) reasons.push(`over_delegated_limit:${n}>${cond.max_email_recipients}`);
  return { ok: reasons.length === 0, reasons };
}

/** The active authority for this broadcast's association, or null (not granted, revoked, out of scope, 596 missing). */
async function authorityFor(supabase, campaign) {
  const standing = require('../../authorization/standing');
  return standing.covers(supabase, PERSONA, ACTION_CLASS, campaign.target_community_id || null);
}

/**
 * Run once when a broadcast is submitted. deps: { previewOf(campaign) -> preview, send (send.js) }.
 * -> { skipped } | { held, reasons } | { approved, status }
 */
async function reviewSubmitted(supabase, campaign, { previewOf, send }) {
  if (!campaign || campaign.status !== 'pending_approval') return { skipped: 'not_pending' };
  const authority = await authorityFor(supabase, campaign);
  if (!authority) return { skipped: 'not_granted' };
  const preview = await previewOf(campaign);
  const scope = withinAuthority(campaign, preview, authority);
  if (!scope.ok) {
    if (campaign.objective_id) {
      await require('../../team/objectives').advanceObjective(supabase, campaign.objective_id, {
        nextAction: 'Needs a person to approve (outside Amanda\'s broadcast authority)', actor: 'amanda', note: scope.reasons.join(', ') }).catch(() => {});
    }
    return { held: true, reasons: scope.reasons };
  }
  const RULES = require('../../authorization/standing_rules');
  const { recordAiAuditEvent } = require('../../audit/record_event');
  const approver = { kind: 'persona', persona: PERSONA, authority, label: RULES.approverLabel(PERSONA, authority) };
  const audit = (c, actor, action, reason, extra = {}) => recordAiAuditEvent(supabase, {
    community_id: c.target_community_id || null, actor_persona: PERSONA, actor_name: approver.label, delegated_authority_id: authority.id,
    entity_type: 'email_campaign', entity_id: c.id, action, reason, record_ownership: 'association_record',
    evidence: { ...(extra.new_value || {}), authority_version: authority.version || 1 }, idempotency_key: `broadcast_approval:${c.id}:${preview.preview_hash}`,
  });
  const out = await require('./approve').approve(campaign, approver, preview.preview_hash, { supabase, preview, audit, send });
  return out.ok ? { approved: true, status: out.status } : { held: true, reasons: [out.error] };
}

module.exports = { ACTION_CLASS, PERSONA, DEFAULT_CLASSES, withinAuthority, authorityFor, reviewSubmitted };
