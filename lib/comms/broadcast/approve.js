// ============================================================================
// lib/comms/broadcast/approve.js  (Ed 2026-12-04, corrective release controls)
// ----------------------------------------------------------------------------
// The ONE approval path, for a signed-in approver (api/email_campaigns.js) and,
// when Ed grants it, Amanda under standing authority (lib/comms/broadcast/amanda_approval).
//
// An approval binds the exact preview: subject, body, attachments, channels,
// notice class, schedule, audience filter AND every recipient row (contact,
// lot, email, channel, status, exclusion reason). That is preview_hash
// (policy.previewHash). The approver sends the hash they saw; the server
// recomputes it and refuses on any difference, and release() recomputes it
// again before a single email goes out.
//
// Refused here, regardless of who approves:
//   - not an approver (controls.canApprove), or approving their own broadcast;
//   - Broadcast Communications not released for that association
//     (BROADCAST_RELEASE off: only demo associations);
//   - preview changed, roster cross-check failed, wording problems.
// ============================================================================
const C = require('./controls');

function approverLabel(a) { return a.kind === 'persona' ? (a.label || `${a.persona[0].toUpperCase()}${a.persona.slice(1)} (AI, standing authority)`) : a.name; }

/**
 * Validate an approval without writing. preview = previewOf(campaign) result
 * (needs preview_hash, cross_check, wording_problems, communities).
 * -> { ok: true } | { ok: false, status, error, detail? }
 */
function checkApproval(campaign, approver, preview, previewHash, env = process.env) {
  const who = C.canApprove(approver, campaign, env);
  if (!who.allowed) return { ok: false, status: 403, error: who.reason, detail: who.reason === 'not_an_approver' ? 'Only an authorized broadcast approver can approve.' : 'You cannot approve a broadcast you prepared.' };
  if (campaign.status !== 'pending_approval') return { ok: false, status: 409, error: 'not_pending_approval' };
  const blocked = (preview.communities || []).filter((c) => !C.releaseAllowedFor(c, env).allowed);
  if (!(preview.communities || []).length || blocked.length) {
    return { ok: false, status: 409, error: 'broadcast_release_off', detail: C.releaseAllowedFor({ is_demo: false }, env).reason };
  }
  if (!previewHash || previewHash !== preview.preview_hash) return { ok: false, status: 409, error: 'preview_changed', detail: 'The message, recipients or channels changed since this preview. Preview again before approving.', preview_hash: preview.preview_hash };
  if (!preview.cross_check || !preview.cross_check.ok) return { ok: false, status: 409, error: 'roster_cross_check_failed', cross_check: preview.cross_check };
  if ((preview.wording_problems || []).length) return { ok: false, status: 409, error: 'wording', problems: preview.wording_problems };
  return { ok: true };
}

/** The row update for an approval (user or persona), conditional on still pending. */
function approvalPatch(campaign, approver, previewHash, nowIso = new Date().toISOString()) {
  const sched = campaign.scheduled_for && Date.parse(campaign.scheduled_for) > Date.parse(nowIso) + 60000;
  return {
    status: sched ? 'scheduled' : 'approved', approved_at: nowIso, approved_preview_hash: previewHash,
    approved_by_user_id: approver.kind === 'user' ? approver.id : null,
    approved_by_persona: approver.kind === 'persona' ? String(approver.persona).toLowerCase() : null,
    approved_by_name: approverLabel(approver),
  };
}

/**
 * Approve: check, write (only if still pending), then arm or release.
 * deps: { supabase, preview, audit(campaign, actor, action, reason, extra), send (send.js) }
 */
async function approve(campaign, approver, previewHash, { supabase, preview, audit, send, env = process.env }) {
  const chk = checkApproval(campaign, approver, preview, previewHash, env);
  if (!chk.ok) return chk;
  const patch = approvalPatch(campaign, approver, previewHash);
  const { data: upd, error } = await supabase.from('email_campaigns').update(patch).eq('id', campaign.id).eq('status', 'pending_approval').select('*').single();
  if (error) throw error;
  const actor = { id: approver.kind === 'user' ? approver.id : null, name: patch.approved_by_name };
  const c = preview.counts || {};
  await audit(campaign, actor, 'broadcast_approved',
    `Approved ${c.email ? c.email.will_send : 0} emails, ${c.portal ? c.portal.lots : 0} portal lots${patch.status === 'scheduled' ? `, release ${campaign.scheduled_for}` : ', release now'} (preview ${previewHash.slice(0, 12)})`,
    { new_value: { preview_hash: previewHash, approver: patch.approved_by_name, release_mode: C.releaseMode(env) } });
  if (campaign.objective_id) {
    await require('../../team/objectives').advanceObjective(supabase, campaign.objective_id, {
      nextAction: patch.status === 'scheduled' ? `Scheduled release ${new Date(campaign.scheduled_for).toLocaleString('en-US', { timeZone: 'America/Chicago' })} Central` : 'Releasing now',
      actor: 'amanda', note: `approved by ${patch.approved_by_name}` });
  }
  if (patch.status === 'scheduled') send.arm(upd);
  else setImmediate(() => send.release(campaign.id).catch((e) => console.error(`[broadcast] release ${campaign.id}: ${e.message}`)));
  return { ok: true, status: upd.status, scheduled_for: upd.scheduled_for, campaign: upd };
}

module.exports = { checkApproval, approvalPatch, approve, approverLabel };
