// ============================================================================
// lib/statements/hold_review.js  (Ed 2026-12-01, migration 636)
// ----------------------------------------------------------------------------
// Amanda's proactive review of the statement mailing holds. Ed 12/1: "Amanda should
// proactively review outstanding holds, assign responsibility, establish deadlines and
// follow up without waiting for staff to initiate the review ... Do not require a second
// approval for a hold resolved through an accounting or ownership correction I have
// already approved."
//
// Each business day (scheduler job amanda_statement_hold_review), for every active hold:
//   1. AUTOMATIC RELEASE when the owner already approved what resolves it: an applied
//      owner-of-record correction (or set) or a transfer he approved, for that lot, after the
//      hold was recorded. The database validates the evidence (statement_hold_release).
//   2. ASSIGN the responsible teammate or role (by category) when unassigned.
//   3. DEADLINE: a follow-up date (3 business days routine, 5 restricted) when none is set.
//   4. FOLLOW-UP: one objective per hold (subject_key statement_hold:<id>), opened or updated.
//   5. ESCALATE an overdue hold: its objective says so and the run reports it.
// Audited as Amanda (teammate_independent): one AI audit event per run and one per
// automatic release. Never releases a restricted hold without the owner's approval.
// ============================================================================

const AMANDA = 'Amanda (AI COO)';
const AUTO_BY = { who: `${AMANDA}, automatic release on an approval the owner already gave`, provenance: 'teammate_independent' };
const RESTRICTED = new Set(['legal', 'counsel_review', 'ownership', 'owner_decision']);
const isRestricted = (h) => RESTRICTED.has(h.reason_category) || !!h.reserved_for_owner;
// Who resolves each kind of hold (Ed: "allow the responsible teammate to resolve routine exceptions within their authority").
const ASSIGNEE = { address: 'reese', data_correction: 'reese', ownership: 'reese (prepares) / Ed (approves)', owner_decision: 'Ed', legal: 'Ed (with counsel)', counsel_review: 'Ed (with counsel)', other: 'amanda' };
const PERSONA = { address: 'reese', data_correction: 'reese', ownership: 'reese', owner_decision: 'amanda', legal: 'amanda', counsel_review: 'amanda', other: 'amanda' };
const day = (d) => new Date(d).toISOString().slice(0, 10);
function addBusinessDays(fromIso, n) {
  const d = new Date(`${fromIso}T12:00:00Z`); let k = 0;
  while (k < n) { d.setUTCDate(d.getUTCDate() + 1); const w = d.getUTCDay(); if (w !== 0 && w !== 6) k++; }
  return d.toISOString().slice(0, 10);
}

// The owner-approved resolution already on record for this lot, after the hold was recorded (ownership holds only:
// the approvals that resolve an ownership question are corrections and transfers).
async function ownerApprovedResolution(supabase, h) {
  // A hold the owner RESERVED for his own decision is never released automatically, even when a correction he approved
  // applies (Ed 2026-12-01: "Keep both statement holds in place until the ownership and mailing information are
  // correct"): the correction may be only one of the things that resolve it. He releases it himself.
  if (h.reserved_for_owner) return null;
  if (!['ownership', 'owner_decision', 'data_correction'].includes(h.reason_category) || !h.property_id) return null;
  const { data: c } = await supabase.from('owner_of_record_corrections').select('id, applied_at').eq('property_id', h.property_id).eq('status', 'applied').gt('applied_at', h.created_at).order('applied_at', { ascending: false }).limit(1);
  if (c && c[0]) return { type: 'owner_of_record_correction', id: c[0].id, what: `owner-of-record correction ${c[0].id.slice(0, 8)} applied ${day(c[0].applied_at)}` };
  const { data: t } = await supabase.from('ownership_change_proposals').select('id, reviewed_at').eq('property_id', h.property_id).eq('status', 'approved').gt('reviewed_at', h.created_at)
    .or('reviewed_by.ilike.%egojara@bedrocktx.com%,approval_authorization_id.not.is.null').order('reviewed_at', { ascending: false }).limit(1);
  if (t && t[0]) return { type: 'ownership_transfer', id: t[0].id, what: `ownership transfer ${t[0].id.slice(0, 8)} approved ${day(t[0].reviewed_at)}` };
  return null;
}

async function reviewHolds(supabase, { today = new Date(), logger = console, deps = {} } = {}) {
  const O = deps.objectives || require('../team/objectives');
  const A = deps.audit || require('../audit/record_event');
  const SR = deps.statementRuns || require('./statement_runs');
  const t = day(today);
  const { data: holds, error } = await supabase.from('statement_mail_holds').select('*').eq('status', 'active').order('created_at').limit(2000);
  if (error) throw new Error(`holds: ${error.message}`);
  const out = { reviewed: 0, auto_released: [], assigned: 0, deadlines_set: 0, objectives_opened: 0, overdue: [], errors: [] };
  for (const h of holds || []) {
    try {
      out.reviewed += 1;
      const res = await ownerApprovedResolution(supabase, h);
      if (res) {
        try {
          await SR.releaseHold(supabase, { hold_id: h.id, evidence_type: res.type, evidence_id: res.id, reason: `Resolved by the owner's approval already on record: ${res.what}. No second approval needed (Ed 12/1).`, by: AUTO_BY });
          out.auto_released.push({ hold_id: h.id, account: h.account_number, evidence: res });
          await A.recordAiAuditEvent(supabase, { community_id: h.community_id, actor_persona: 'amanda', actor_name: AMANDA, authority_class: 'statement_hold_review', entity_type: 'statement_mail_hold', entity_id: h.id, action: 'released_on_owner_approval',
            reason: `Hold on account ${h.account_number} released: ${res.what}`, evidence: { evidence_type: res.type, evidence_id: res.id, provenance: 'teammate_independent' }, idempotency_key: `hold-release:${h.id}` });
          if (h.objective_id) await O.closeObjective(supabase, h.objective_id, { reason: `Hold released: ${res.what}`, actor: 'amanda' });
          continue;
        } catch (e) { out.errors.push({ hold_id: h.id, stage: 'auto_release', error: e.message }); }
      }
      const patch = { last_reviewed_at: new Date().toISOString() };
      if (!h.assigned_to) { patch.assigned_to = ASSIGNEE[h.reason_category] || 'amanda'; out.assigned += 1; }
      if (!h.follow_up_due) { patch.follow_up_due = addBusinessDays(t, isRestricted(h) ? 5 : 3); out.deadlines_set += 1; }
      const due = patch.follow_up_due || day(h.follow_up_due);
      const overdue = due < t;
      const who = patch.assigned_to || h.assigned_to;
      const next = `${overdue ? `OVERDUE since ${due}: ` : ''}Resolve the ${h.reason_category.replace(/_/g, ' ')} hold on account ${h.account_number} (${String(h.reason).slice(0, 160)}). ${isRestricted(h) ? 'Release needs the owner\'s approval (or a correction he already approved).' : 'Release with evidence that it is resolved (email, document, address-change audit).'} Responsible: ${who}.`;
      if (!h.objective_id) {
        const o = await O.openObjective(supabase, { communityId: h.community_id, title: `Statement hold: account ${h.account_number} (${h.reason_category.replace(/_/g, ' ')})`, goal: `Resolve and release the 2027 statement mailing hold: ${String(h.reason).slice(0, 300)}`,
          objectiveType: 'other', ownerPersona: PERSONA[h.reason_category] || 'amanda', propertyId: h.property_id, nextAction: next, nextActionDue: due });
        if (o) { patch.objective_id = o.id; out.objectives_opened += 1; }
      } else if (overdue) {
        await O.advanceObjective(supabase, h.objective_id, { nextAction: next, nextActionDue: due, actor: 'amanda', note: 'escalated: past its follow-up date' });
      }
      if (overdue) out.overdue.push({ hold_id: h.id, account: h.account_number, category: h.reason_category, due, assigned_to: who });
      const { error: ue } = await supabase.from('statement_mail_holds').update(patch).eq('id', h.id).eq('status', 'active');
      if (ue) out.errors.push({ hold_id: h.id, stage: 'update', error: ue.message });
    } catch (e) { out.errors.push({ hold_id: h.id, error: e.message }); }
  }
  try {
    await A.recordAiAuditEvent(supabase, { actor_persona: 'amanda', actor_name: AMANDA, authority_class: 'statement_hold_review', entity_type: 'statement_mail_holds', entity_id: `review:${t}`, action: 'reviewed',
      reason: `Reviewed ${out.reviewed} open statement holds: ${out.auto_released.length} released on the owner's prior approval, ${out.assigned} assigned, ${out.deadlines_set} deadlines set, ${out.objectives_opened} follow-ups opened, ${out.overdue.length} overdue.`,
      evidence: { provenance: 'teammate_independent', overdue: out.overdue.slice(0, 50), auto_released: out.auto_released.map((x) => x.hold_id), errors: out.errors.length }, idempotency_key: `hold-review:${t}:${Date.now()}` });
  } catch (e) { logger.error(`[hold_review] audit event failed: ${e.message}`); }
  if (out.errors.length) logger.error(`[hold_review] ${out.errors.length} hold(s) not reviewed: ${JSON.stringify(out.errors.slice(0, 5))}`);
  return out;
}

module.exports = { reviewHolds, ownerApprovedResolution, addBusinessDays, isRestricted, ASSIGNEE };
