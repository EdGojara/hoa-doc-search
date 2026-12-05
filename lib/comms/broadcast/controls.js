// ============================================================================
// lib/comms/broadcast/controls.js  (Ed 2026-12-04, corrective release controls)
// ----------------------------------------------------------------------------
// Ed: "Add a master Broadcast Communications release switch, disabled by
// default, independent of whether migration 660 has been applied. Allow
// authorized Drama Creek testing while production homeowner broadcasts remain
// disabled. Require my approval for all broadcasts initially, but make approval
// authority configurable ... without another code change."
//
// Everything here is configuration read from the environment, so changing who
// approves, or turning broadcasts on, is a Render setting, not a code change:
//
//   BROADCAST_RELEASE            'on' releases to real associations. Anything
//                                else (default) = off: only demo associations
//                                (communities.is_demo) can be approved or sent,
//                                and their mail still passes the demo guard
//                                (only Resend test addresses are delivered).
//   BROADCAST_APPROVERS          comma list of staff emails (signed-in accounts)
//                                who may approve. Default: the owner only.
//   AI teammates never come from this list: Amanda approves only under an
//   active delegated_authorities row (persona 'amanda', class
//   'broadcast_approval'), the standing-authority framework of migration 596
//   (lib/comms/broadcast/amanda_approval). No row = not granted.
//   BROADCAST_APPROVAL_SCOPE     'all' (default): every broadcast needs an
//                                approver. 'policy': only community-wide,
//                                statutory, AI-prepared or over-threshold ones.
//
// No one approves a broadcast they prepared, except the owner.
// ============================================================================
const { OWNER_EMAIL } = require('../../auth/owner_email');

const lc = (s) => String(s || '').trim().toLowerCase();

function releaseMode(env = process.env) { return lc(env.BROADCAST_RELEASE) === 'on' ? 'on' : 'off'; }

/** May a broadcast for this community be approved or released right now? */
function releaseAllowedFor(community, env = process.env) {
  if (releaseMode(env) === 'on') return { allowed: true, mode: 'on' };
  if (community && community.is_demo === true) return { allowed: true, mode: 'demo_only', demo: true };
  return { allowed: false, mode: 'off', reason: 'Broadcast Communications is not released yet. Only demo associations can be tested (BROADCAST_RELEASE is off).' };
}

function approverEntries(env = process.env) {
  const raw = String(env.BROADCAST_APPROVERS || '').split(',').map(lc).filter(Boolean);
  return raw.length ? raw : [OWNER_EMAIL];
}

function approvalScope(env = process.env) { return lc(env.BROADCAST_APPROVAL_SCOPE) === 'policy' ? 'policy' : 'all'; }

/**
 * Who is approving: { kind: 'user', id, email, is_owner } or { kind: 'persona', persona }.
 * -> { allowed, reason? }
 */
function canApprove(approver, campaign = {}, env = process.env) {
  if (!approver) return { allowed: false, reason: 'not_signed_in' };
  const list = approverEntries(env);
  if (approver.kind === 'persona') {
    const p = lc(approver.persona);
    // Only an active standing authority for this persona and class (delegated_authorities, migration 596).
    const a = approver.authority;
    if (!p || !a || lc(a.persona) !== p || a.action_class !== 'broadcast_approval' || a.revoked_at || a.superseded_at) return { allowed: false, reason: 'not_an_approver' };
    if (lc(campaign.prepared_by_persona) === p) return { allowed: false, reason: 'cannot_approve_own_broadcast' };
    return { allowed: true };
  }
  const email = lc(approver.email);
  if (!email || !list.includes(email)) return { allowed: false, reason: 'not_an_approver' };
  if (!approver.is_owner && campaign.created_by_user_id && approver.id && campaign.created_by_user_id === approver.id) {
    return { allowed: false, reason: 'cannot_approve_own_broadcast' };
  }
  return { allowed: true };
}

/**
 * A campaign from before this engine (the old Email Blast): it was never
 * approved against a preview. It is never released or resumed automatically;
 * its history is kept, and it can only be closed or copied into a new
 * broadcast that goes through approval.
 */
function isLegacy(campaign) {
  return !!campaign && !campaign.approved_preview_hash && !campaign.submitted_preview_hash
    && ['sending', 'partial_failure', 'failed', 'sent', 'scheduled', 'approved'].includes(campaign.status);
}

// ---- Dormancy: the scheduler does nothing while the feature is off or the tables are missing.
const MISSING_RECHECK_MS = 6 * 3600 * 1000;
let _missingSince = 0;
function tablesMissingError(err) { return !!err && /permission denied for table email_campaign|column .* does not exist|relation .*email_campaign.* does not exist|schema cache/i.test(err.message || String(err)); }
/** Record that the broadcast tables are not ready (logs once per window). */
function markTablesMissing(err) {
  if (!_missingSince) console.warn(`[broadcast] tables not ready (migration 660 not applied?): ${err && err.message}. Broadcast scheduler dormant; rechecking in 6h.`);
  _missingSince = Date.now();
}
function tablesKnownMissing(nowMs = Date.now()) { return !!_missingSince && nowMs - _missingSince < MISSING_RECHECK_MS; }
function _resetDormancy() { _missingSince = 0; }

module.exports = { releaseMode, releaseAllowedFor, approverEntries, approvalScope, canApprove, isLegacy,
  tablesMissingError, markTablesMissing, tablesKnownMissing, _resetDormancy };
