// ============================================================================
// lib/team/held_replies.js  (Ed 2026-12-01: "Every held or failed draft must appear in an
// actionable queue with its reason, responsible teammate and follow-up requirement.
// Nothing should silently disappear.")
// ----------------------------------------------------------------------------
// Scar: on 12/1 the send check correctly held Amanda's reply to Ed's NewFirst email
// (action review, triage_status needs_review, the draft "pending" inside
// email_messages.extracted). No Draft Queue row, no objective, no alert: nobody saw it.
//
// Every reply an AI teammate does NOT send, for any reason, becomes ONE open item on
// the objectives spine (the attention queue Today, Team Status and Amanda's briefing
// already read), keyed per teammate and message so a re-run never doubles it:
//
//   kind        held      the internal-send gate held the draft (send check, restricted
//                         topic, degraded answer, loop guard ...)
//               failed    a drafter produced nothing (draft_unreadable, an exception)
//               external  the reply goes outside Bedrock and waits in the Draft Queue
//                         for approval (lib/team/reply_route)
//               refused   the gate refused the sender or the message
//   reason      the gate's reasons, verbatim
//   teammate    owner_persona (the teammate who owes the reply); Amanda accountable
//   follow-up   next_action (what must happen) and next_action_due (when)
//   links       subject_refs: email id, Internet message id, conversation, Draft Queue
//               row, the work-request objective
//
// sweep() (inside the existing business-day oversight job, no new timer):
//   settle   an item whose reply has since gone out (its Draft Queue row sent, or an
//            outbound reply in the conversation after the message) is closed;
//   overdue  an item past next_action_due is raised to high priority, noted on its
//            history and reported ONCE in one alert (compare-and-set on
//            subject_refs.overdue_alerted_at).
// ============================================================================
const crypto = require('crypto');
const BD = require('./business_days');

const OPEN = ['open', 'waiting_resident', 'waiting_third_party', 'waiting_human'];
const MAX_SWEEP = 200;
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const KINDS = ['held', 'failed', 'external', 'refused'];

/** PURE: the subject key of a held reply (one per teammate and message, stable across re-ingest). */
function keyOf(persona, email) {
  const ref = (email && (email.internet_message_id || email.id || email.graph_id)) || 'unknown';
  return `held_reply:${String(persona || 'teammate').toLowerCase()}:${crypto.createHash('sha256').update(String(ref)).digest('hex').slice(0, 20)}`;
}

/** PURE: the follow-up and its due time for a held reply. -> { next, due } */
function followUpFor({ kind, persona, route = null, reasons = [], now = new Date() }) {
  const name = teammateName(persona);
  const eod = (iso) => { const d = new Date(iso); d.setUTCHours(23, 0, 0, 0); return d.toISOString(); };   // 5 PM Central (6 PM in summer)
  const nextBiz = eod(BD.addBusinessDays(now.toISOString(), 1));
  if (kind === 'external') {
    const who = route && (route.to_people || []).length ? route.to_people.map((p) => p.name || p.address).join(' and ') : 'the external recipients';
    return { next: `Ed (or the person who owns this relationship) reviews ${name}'s reply to ${who} in the Draft Queue and sends, edits or discards it. External mail does not go out without that approval.`, due: nextBiz };
  }
  if (kind === 'failed') return { next: `${name} could not draft a reply (${short(reasons.join('; '), 200)}). ${name} re-drafts it, or a person replies from the message.`, due: new Date(now.getTime() + 4 * 3600e3).toISOString() };
  if (kind === 'refused') return { next: `A person decides whether this message needs a reply (the internal-send gate would not answer it: ${short(reasons.join('; '), 200)}).`, due: nextBiz };
  return { next: `${name}'s reply was held, not sent (${short(reasons.join('; '), 300)}). A person reviews the held draft on the message (or ${name} corrects it) and the reply goes out, or the message is closed with a reason.`, due: nextBiz };
}

function teammateName(persona) {
  try { const r = require('./roster').get(persona); if (r && r.name) return r.name.split(' ')[0]; } catch (_) {}
  const p = String(persona || 'the teammate'); return p.charAt(0).toUpperCase() + p.slice(1);
}

async function event(supabase, objectiveId, actor, kind, summary) {
  const { error } = await supabase.from('objective_events').insert({ objective_id: objectiveId, actor, kind, summary: short(summary, 2000) });
  if (error) console.warn('[held_replies] event failed', JSON.stringify({ objective_id: objectiveId, error: error.message }));
  return !error;
}

/**
 * Record one reply that was not sent. Never throws; returns { objective_id, created } or { error }.
 * email: the inbound row ({ id, internet_message_id, conversation_id, mailbox, subject, sender_email, community_id })
 */
async function recordHeld(supabase, { email, persona, kind = 'held', reasons = [], draftQueueId = null, workObjectiveId = null, route = null, now = new Date(), dryRun = false } = {}) {
  try {
    if (!supabase || !email) return { error: 'no email' };
    const k = KINDS.includes(kind) ? kind : 'held';
    const why = (Array.isArray(reasons) ? reasons : [reasons]).map((r) => short(r, 300)).filter(Boolean);
    const f = followUpFor({ kind: k, persona, route, reasons: why, now });
    const subjectKey = keyOf(persona, email);
    const refs = {
      kind: 'held_reply', held_kind: k, reasons: why, follow_up: f.next, due_at: f.due,
      email_id: email.id || null, internet_message_id: email.internet_message_id || null, conversation_id: email.conversation_id || null,
      mailbox: email.mailbox || null, sender: email.sender_email || null, subject: short(email.subject, 200),
      draft_queue_id: draftQueueId || null, work_objective_id: workObjectiveId || null,
      route: route ? { kind: route.kind, to: route.to, cc: route.cc, reason: route.reason } : null, recorded_at: now.toISOString(),
    };
    if (dryRun) return { dry_run: true, subject_key: subjectKey, refs, next_action: f.next, next_action_due: f.due };
    const label = { held: 'reply held', failed: 'reply not drafted', external: 'external reply awaiting approval', refused: 'reply not sent' }[k];
    const Cap = require('./capabilities');
    const t = await require('../amanda/request').attachOrOpen(supabase, {
      subjectKey, community: email.community_id ? { id: email.community_id } : null, domain: (Cap.profile(persona) || {}).domain_key || 'ops',
      title: `${teammateName(persona)}: ${label}: ${short(email.subject || '(no subject)', 120)}`, nextAction: f.next,
      ownerPersona: persona, accountablePersona: 'amanda', wakeReason: 'human_request', refs, priority: k === 'failed' ? 'high' : 'normal',
    });
    if (!t.obj) return { error: t.reason || 'not opened' };
    const { data: cur } = await supabase.from('objectives').select('subject_refs').eq('id', t.obj.id).maybeSingle();
    const prev = (cur && cur.subject_refs) || {};
    const up = await supabase.from('objectives').update({
      next_action: f.next, next_action_due: f.due, status: k === 'external' ? 'waiting_human' : 'open',
      subject_refs: { ...prev, ...refs, draft_queue_id: draftQueueId || prev.draft_queue_id || null, work_objective_id: workObjectiveId || prev.work_objective_id || null, first_recorded_at: prev.first_recorded_at || prev.recorded_at || refs.recorded_at, overdue_alerted_at: prev.overdue_alerted_at || null },
      last_activity_at: now.toISOString(), updated_at: now.toISOString(),
    }).eq('id', t.obj.id);
    if (up.error) console.warn('[held_replies] follow-up not stamped', JSON.stringify({ objective_id: t.obj.id, error: up.error.message }));
    if (!t.obj.created) await event(supabase, t.obj.id, persona, 'note', `Still not sent (${k}): ${why.join('; ')}`);
    else await event(supabase, t.obj.id, persona, 'note', `${label} (${k}). Reason: ${why.join('; ') || 'not given'}. Follow-up: ${f.next} Due ${f.due}.${email.id ? ` Message ${email.id}.` : ''}${draftQueueId ? ` Draft Queue ${draftQueueId}.` : ''}${workObjectiveId ? ` Work ${workObjectiveId}.` : ''}`);
    return { objective_id: t.obj.id, created: !!t.obj.created, next_action_due: f.due };
  } catch (e) { console.warn('[held_replies] record failed', e.message); return { error: e.message }; }
}

/** Close the held item for a message once its reply has gone out. Never throws. */
async function closeHeld(supabase, { email, persona, summary }) {
  try {
    const { data, error } = await supabase.from('objectives').select('id').eq('subject_key', keyOf(persona, email)).in('status', OPEN).limit(1);
    if (error || !data || !data[0]) return { closed: false };
    return closeById(supabase, data[0].id, persona, summary);
  } catch (e) { return { closed: false, error: e.message }; }
}

async function closeById(supabase, id, actor, summary) {
  const now = new Date().toISOString();
  const up = await supabase.from('objectives').update({ status: 'resolved', closed_at: now, closed_reason: short(summary, 500), last_activity_at: now, updated_at: now }).eq('id', id).in('status', OPEN).select('id');
  if (up.error) return { closed: false, error: up.error.message };
  await event(supabase, id, actor || 'amanda', 'closed', `Resolved: ${short(summary, 600)}`);
  return { closed: true, objective_id: id };
}

/** Has the reply gone out since? (Draft Queue row sent / discarded, or an outbound reply in the conversation.) -> string | null */
async function settledBy(supabase, refs) {
  if (refs.draft_queue_id) {
    const { data } = await supabase.from('outbound_email_drafts').select('status, sent_at, approved_by').eq('id', refs.draft_queue_id).maybeSingle();
    if (data && data.status === 'sent') return `the Draft Queue reply was sent${data.approved_by ? ` (approved by ${data.approved_by})` : ''}`;
    if (data && data.status === 'discarded') return 'the Draft Queue reply was discarded by a person';
  }
  if (refs.conversation_id && refs.mailbox && refs.recorded_at) {
    const { data } = await supabase.from('email_messages').select('id, received_at, sent_at, created_at').eq('conversation_id', refs.conversation_id).eq('direction', 'outbound').eq('mailbox', refs.mailbox).gte('created_at', refs.first_recorded_at || refs.recorded_at).limit(1);
    if (data && data[0]) return `a reply went out in the conversation (${data[0].id})`;
  }
  if (refs.email_id) {
    const { data } = await supabase.from('email_messages').select('triage_status, reviewed_by').eq('id', refs.email_id).maybeSingle();
    if (data && ['handled', 'dismissed'].includes(data.triage_status) && data.reviewed_by && !/^amanda|automatic/i.test(data.reviewed_by)) return `the message was closed by ${data.reviewed_by}`;
  }
  return null;
}

/**
 * The sweep: settle what has been answered; raise and report (once) what is past due.
 * send({ subject, text }) is the existing owner-alert channel (optional). Never throws.
 */
async function sweep(supabase, { now = new Date(), send = null } = {}) {
  const out = { checked: 0, settled: 0, overdue: 0, alerted: 0, errors: [] };
  try {
    const { data, error } = await supabase.from('objectives').select('id, title, owner_persona, next_action, next_action_due, subject_refs, priority').like('subject_key', 'held_reply:%').in('status', OPEN).order('next_action_due', { ascending: true }).limit(MAX_SWEEP);
    if (error) throw new Error(error.message);
    const late = [];
    for (const o of data || []) {
      out.checked++;
      const refs = o.subject_refs || {};
      let settled = null;
      try { settled = await settledBy(supabase, refs); } catch (e) { out.errors.push(e.message); }
      if (settled) { const c = await closeById(supabase, o.id, o.owner_persona, settled); if (c.closed) out.settled++; continue; }
      if (o.next_action_due && Date.parse(o.next_action_due) < now.getTime()) {
        out.overdue++;
        if (!refs.overdue_alerted_at) late.push(o);
      }
    }
    if (late.length) {
      const at = now.toISOString();
      let delivered = !send;
      if (send) {
        const lines = late.map((o) => `- ${o.title}\n  owner: ${teammateName(o.owner_persona)}; due ${String(o.next_action_due).slice(0, 16).replace('T', ' ')} UTC; reason: ${short((o.subject_refs || {}).reasons ? o.subject_refs.reasons.join('; ') : '', 220)}\n  next: ${short(o.next_action, 260)}`);
        try { const r = await send({ subject: `Teammate replies: ${late.length} held item(s) past due`, text: ['These AI-teammate replies were held or not drafted and are past their follow-up time. Each is an open item on Today (attention queue).', '', ...lines, '', 'Open trustEd: Today, or the Draft Queue for external replies.'].join('\n') }); delivered = !!(r && r.ok); }
        catch (e) { out.errors.push(`alert: ${e.message}`); }
      }
      for (const o of late) {
        await supabase.from('objectives').update({ priority: 'high', subject_refs: { ...(o.subject_refs || {}), overdue_alerted_at: delivered ? at : null, overdue_flagged_at: at }, last_activity_at: at }).eq('id', o.id);
        await event(supabase, o.id, 'amanda', 'escalated', `Past due (${String(o.next_action_due).slice(0, 16)}): ${short(o.next_action, 400)}${delivered && send ? ' Alert sent.' : ''}`);
        if (delivered && send) out.alerted++;
      }
    }
  } catch (e) { out.errors.push(e.message); console.warn('[held_replies] sweep failed', e.message); }
  return out;
}

/** For Amanda's briefing and team status: open held replies. -> { ok, open: [...] } */
async function heldStatus(supabase, { now = Date.now() } = {}) {
  const { data, error } = await supabase.from('objectives').select('id, title, owner_persona, next_action, next_action_due, subject_refs, status').like('subject_key', 'held_reply:%').in('status', OPEN).order('next_action_due', { ascending: true }).limit(100);
  if (error) return { ok: false, error: error.message };
  return { ok: true, open: (data || []).map((o) => ({ objective_id: o.id, title: o.title, owner: o.owner_persona, kind: (o.subject_refs || {}).held_kind, due: o.next_action_due, overdue: !!(o.next_action_due && Date.parse(o.next_action_due) < now), reasons: (o.subject_refs || {}).reasons || [], email_id: (o.subject_refs || {}).email_id || null, draft_queue_id: (o.subject_refs || {}).draft_queue_id || null })) };
}

module.exports = { keyOf, followUpFor, recordHeld, closeHeld, sweep, heldStatus, settledBy, KINDS };
