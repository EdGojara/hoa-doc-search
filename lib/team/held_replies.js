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
//   overdue  an item past next_action_due is raised to high priority and its owning
//            teammate is notified on the item (subject_refs.owner_notified_at); still
//            open one business day later it goes to Ed's attention list in ONE alert
//            (subject_refs.overdue_alerted_at).
//
// queueForApproval(): the ONE door for a draft that needs a person's approval: the
// Draft Queue row (outbound_email_drafts, status 'draft', a threaded reply) plus the
// owned item with its due time. Idempotent per message; never sends.
// ============================================================================
const crypto = require('crypto');
const BD = require('./business_days');

const OPEN = ['open', 'waiting_resident', 'waiting_third_party', 'waiting_human'];
const MAX_SWEEP = 200;
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
// backlog: received before the mailbox was connected (reviewed, never auto-answered); tracked: addressed to this teammate
// (To), Amanda copied: her oversight item, owned by the To-teammate (Ed 2026-12-02).
const KINDS = ['held', 'failed', 'external', 'refused', 'backlog', 'tracked', 'portal'];
// A reviewed_by written by a teammate or an automatic step, never a person (the AI roster personas, "automatic", "ai-team:").
const AI_MARKER = /^(amanda|claire|isabella|mei|priya|emma|kat|annie|miranda|reese|darby|paige|phoebe|maggie|tessa)\b|^ai-team:|automatic/i;

const BACKLOG_HOOKS = [];
/** Register fn({ persona, email, objective_id }) for each NEW backlog review item. Idempotent per function. */
function onBacklogCreated(fn) { if (typeof fn === 'function' && !BACKLOG_HOOKS.includes(fn)) BACKLOG_HOOKS.push(fn); return BACKLOG_HOOKS.length; }

/** PURE: the subject key of a held reply (one per teammate and message, stable across re-ingest). */
function keyOf(persona, email) {
  const ref = (email && (email.internet_message_id || email.id || email.graph_id)) || 'unknown';
  return `held_reply:${String(persona || 'teammate').toLowerCase()}:${crypto.createHash('sha256').update(String(ref)).digest('hex').slice(0, 20)}`;
}

/** PURE: the follow-up and its due time for a held reply. -> { next, due } */
function followUpFor({ kind, persona, route = null, reasons = [], now = new Date(), queued = false }) {
  const name = teammateName(persona);
  const eod = (iso) => { const d = new Date(iso); d.setUTCHours(23, 0, 0, 0); return d.toISOString(); };   // 5 PM Central (6 PM in summer)
  const nextBiz = eod(BD.addBusinessDays(now.toISOString(), 1));
  if (kind === 'backlog') return { next: `${name} reviews this message (it arrived before trustEd was connected to the mailbox): do the work it asks or close it with a reason. Nothing was sent automatically.`, due: nextBiz };
  if (kind === 'portal') return { next: `${name} answers this homeowner's message (it came in through the homeowner portal or Claire's portal chat, not email): reply from the Communications hub, or hand it to the right teammate. Amanda tracks it until it is answered.`, due: nextBiz };
  if (kind === 'tracked') return { next: `${name} owns this message (addressed To ${name}); ${name} does the work and replies. Amanda was copied and tracks it; she does not answer it.`, due: nextBiz };
  if (kind === 'external') {
    const who = route && (route.to_people || []).length ? route.to_people.map((p) => p.name || p.address).join(' and ') : 'the external recipients';
    return { next: `Ed (or the person who owns this relationship) reviews ${name}'s reply to ${who} in the Draft Queue and sends, edits or discards it. External mail does not go out without that approval.`, due: nextBiz };
  }
  if (kind === 'failed') return { next: `${name} could not draft a reply (${short(reasons.join('; '), 200)}). ${name} re-drafts it, or a person replies from the message.`, due: new Date(now.getTime() + 4 * 3600e3).toISOString() };
  if (kind === 'refused') return { next: `A person decides whether this message needs a reply (the internal-send gate would not answer it: ${short(reasons.join('; '), 200)}).`, due: nextBiz };
  return { next: `${name}'s reply was held, not sent (${short(reasons.join('; '), 300)}). A person reviews the held draft ${queued ? 'in the Draft Queue' : 'on the message'} (or ${name} corrects it) and the reply goes out, or the message is closed with a reason.`, due: nextBiz };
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
    const f = followUpFor({ kind: k, persona, route, reasons: why, now, queued: !!draftQueueId });
    const subjectKey = keyOf(persona, email);
    const refs = {
      kind: 'held_reply', held_kind: k, reasons: why, follow_up: f.next, due_at: f.due,
      email_id: email.id || null, internet_message_id: email.internet_message_id || null, conversation_id: email.conversation_id || null,
      mailbox: email.mailbox || null, sender: email.sender_email || null, subject: short(email.subject, 200),
      draft_queue_id: draftQueueId || null, work_objective_id: workObjectiveId || null,
      route: route ? { kind: route.kind, to: route.to, cc: route.cc, reason: route.reason } : null, recorded_at: now.toISOString(),
    };
    if (dryRun) return { dry_run: true, subject_key: subjectKey, refs, next_action: f.next, next_action_due: f.due };
    const label = { held: 'reply held', failed: 'reply not drafted', external: 'external reply awaiting approval', refused: 'reply not sent', backlog: 'backlog to review', tracked: 'assigned (Amanda tracking)', portal: 'homeowner portal message to answer' }[k];
    const Cap = require('./capabilities');
    const t = await require('../amanda/request').attachOrOpen(supabase, {
      subjectKey, community: email.community_id ? { id: email.community_id } : null, domain: (Cap.profile(persona) || {}).domain_key || 'ops',
      title: `${teammateName(persona)}: ${label}: ${short(email.subject || '(no subject)', 120)}`, nextAction: f.next,
      ownerPersona: persona, accountablePersona: 'amanda', wakeReason: 'human_request', refs, priority: k === 'failed' ? 'high' : 'normal',
    });
    if (!t.obj) return { error: t.reason || 'not opened' };
    const { data: cur } = await supabase.from('objectives').select('subject_refs').eq('id', t.obj.id).maybeSingle();
    const prev = (cur && cur.subject_refs) || {};
    // A backlog review item stays a backlog item when its reviewed reply is held again (12/3, 8022: the send gate's hold
    // turned it into 'held' and its teammate's backlog pass never saw it again).
    if (prev.held_kind === 'backlog' && k === 'held') refs.held_kind = 'backlog';
    const up = await supabase.from('objectives').update({
      next_action: f.next, next_action_due: f.due, status: k === 'external' ? 'waiting_human' : 'open',
      subject_refs: { ...prev, ...refs, draft_queue_id: draftQueueId || prev.draft_queue_id || null, work_objective_id: workObjectiveId || prev.work_objective_id || null, first_recorded_at: prev.first_recorded_at || prev.recorded_at || refs.recorded_at, overdue_alerted_at: prev.overdue_alerted_at || null },
      last_activity_at: now.toISOString(), updated_at: now.toISOString(),
    }).eq('id', t.obj.id);
    if (up.error) console.warn('[held_replies] follow-up not stamped', JSON.stringify({ objective_id: t.obj.id, error: up.error.message }));
    // On demand (Ed 2026-12-02): a NEW backlog review item lets its teammate start on it (lib/team/reese_backlog registers
    // the hook with its scheduled job; nothing runs when the job is not enabled). Fire and forget; never blocks intake.
    if (t.obj.created && k === 'backlog') for (const fn of BACKLOG_HOOKS) setImmediate(() => Promise.resolve().then(() => fn({ persona, email, objective_id: t.obj.id })).catch((e) => console.warn('[held_replies] backlog hook failed', e.message)));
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
    // Only a PERSON closing the message settles a held reply. A teammate's own processing marker ("kat (bank statement
    // intake)", "amanda (no reply needed)", automatic steps) is not a decision about the held reply (12/3: Kat's statement
    // intake marked the CG email handled and the sweep closed her still-unsent reply as settled).
    if (data && ['handled', 'dismissed'].includes(data.triage_status) && data.reviewed_by && !AI_MARKER.test(String(data.reviewed_by).trim())) return `the message was closed by ${data.reviewed_by}`;
  }
  return null;
}

/**
 * The sweep: settle what has been answered; raise and report (once) what is past due.
 * send({ subject, text }) is the existing owner-alert channel (optional). Never throws.
 */
async function sweep(supabase, { now = new Date(), send = null } = {}) {
  const out = { checked: 0, settled: 0, overdue: 0, owner_notified: 0, alerted: 0, errors: [] };
  try {
    const { data, error } = await supabase.from('objectives').select('id, title, owner_persona, next_action, next_action_due, subject_refs, priority').like('subject_key', 'held_reply:%').in('status', OPEN).order('next_action_due', { ascending: true }).limit(MAX_SWEEP);
    if (error) throw new Error(error.message);
    const late = []; const owner = [];
    for (const o of data || []) {
      out.checked++;
      const refs = o.subject_refs || {};
      let settled = null;
      try { settled = await settledBy(supabase, refs); } catch (e) { out.errors.push(e.message); }
      if (settled) { const c = await closeById(supabase, o.id, o.owner_persona, settled); if (c.closed) out.settled++; continue; }
      if (o.next_action_due && Date.parse(o.next_action_due) < now.getTime()) {
        out.overdue++;
        // Escalation path (Ed 2026-12-01): past due -> the owning teammate is notified on the item (priority high,
        // Amanda overseeing); still open one business day after that -> Ed's attention list, in one alert.
        if (!refs.owner_notified_at) owner.push(o);
        else if (!refs.overdue_alerted_at && Date.parse(BD.addBusinessDays(refs.owner_notified_at, 1)) <= now.getTime()) late.push(o);
      }
    }
    const at = now.toISOString();
    for (const o of owner) {
      await supabase.from('objectives').update({ priority: 'high', subject_refs: { ...(o.subject_refs || {}), owner_notified_at: at }, last_activity_at: at }).eq('id', o.id);
      await event(supabase, o.id, o.owner_persona || 'amanda', 'escalated', `Past due (${String(o.next_action_due).slice(0, 16)}): ${teammateName(o.owner_persona)} notified to act now; Amanda overseeing. Still open in one business day, it goes to Ed's attention list. Next: ${short(o.next_action, 300)}`);
      out.owner_notified++;
    }
    if (late.length) {
      let delivered = !send;
      if (send) {
        const lines = late.map((o) => `- ${o.title}\n  owner: ${teammateName(o.owner_persona)}; due ${String(o.next_action_due).slice(0, 16).replace('T', ' ')} UTC; reason: ${short((o.subject_refs || {}).reasons ? o.subject_refs.reasons.join('; ') : '', 220)}\n  next: ${short(o.next_action, 260)}`);
        try { const r = await send({ subject: `Teammate replies: ${late.length} held item(s) past due`, text: ['These AI-teammate replies need approval or action and are past due; the owning teammate was notified a business day ago. Each is an open item on Today; replies awaiting approval are in the Draft Queue.', '', ...lines, '', 'Open trustEd: Today, or the Draft Queue.'].join('\n') }); delivered = !!(r && r.ok); }
        catch (e) { out.errors.push(`alert: ${e.message}`); }
      }
      for (const o of late) {
        await supabase.from('objectives').update({ priority: 'high', status: 'waiting_human', subject_refs: { ...(o.subject_refs || {}), overdue_alerted_at: delivered ? at : null, overdue_flagged_at: at }, last_activity_at: at }).eq('id', o.id);
        await event(supabase, o.id, 'amanda', 'escalated', `Still open a business day after ${teammateName(o.owner_persona)} was notified: on Ed's attention list.${delivered && send ? ' Alert sent.' : ''}`);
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

/**
 * Put a draft that needs approval in the Draft Queue and on the attention queue (one door, every teammate).
 * email: the inbound row with id; draft: { subject, body, persona, cc?, to? }; reasons: why it needs approval.
 * Idempotent: an open or sent Draft Queue reply for the message, or a reply already in the conversation, is
 * reused, never doubled. Never sends. -> { action: 'queued'|'exists'|'already_replied'|'would_queue'|'failed', ... }
 */
async function queueForApproval(supabase, { email, draft, persona, reasons = [], kind = 'external', now = new Date(), dryRun = false, createdBy = null } = {}) {
  try {
    if (!email || !email.id || !draft || !String(draft.body || '').trim()) return { action: 'failed', error: 'email and draft required' };
    const who = String(persona || draft.persona || 'amanda').toLowerCase();
    const R = require('../email/recipients');
    const gs = require('../email/graph_send');
    const mailbox = String(email.mailbox || '').toLowerCase();
    const { data: open } = await supabase.from('outbound_email_drafts').select('id, status').eq('source_email_ref', String(email.id)).in('status', ['draft', 'sent']).limit(1);
    if (open && open[0]) {
      if (!dryRun && open[0].status === 'draft') await recordHeld(supabase, { email, persona: who, kind, reasons, draftQueueId: open[0].id, now });
      return { action: open[0].status === 'sent' ? 'already_replied' : 'exists', draft_queue_id: open[0].id };
    }
    if (email.conversation_id && email.received_at) {
      const { data: out } = await supabase.from('email_messages').select('id').eq('conversation_id', email.conversation_id).eq('direction', 'outbound').eq('mailbox', email.mailbox).gte('received_at', email.received_at).limit(1);
      if (out && out[0]) return { action: 'already_replied', reply_id: out[0].id };
    }
    const to = String(draft.to || email.sender_email || '').toLowerCase();
    if (!to) return { action: 'failed', error: 'no recipient' };
    const rec = R.ofRow(email);
    // Only the REPLYING mailbox is left off the Cc (Amanda's two addresses only when Amanda replies). Another teammate's
    // reply-all keeps Amanda when she was on the original (2026-12-02: Reese's 8022 draft had dropped her).
    const own = new Set([mailbox, ...(who === 'amanda' || mailbox === String(gs.AMANDA_MAILBOX || '').toLowerCase() ? [String(gs.AMANDA_MAILBOX || '').toLowerCase(), 'amanda@bedrocktx.com'] : [])]);
    const canon = (a) => { const x = String(a || '').toLowerCase(); return x === 'amanda@bedrocktx.com' ? String(gs.AMANDA_MAILBOX || x).toLowerCase() : x; };
    const cc = [...new Set([...(draft.cc || []).map(canon), ...[...rec.to, ...rec.cc].map((p) => canon(p.address))])].filter((a) => a && a !== to && !own.has(a));
    const row = {
      persona: who, from_mailbox: email.mailbox || null, to_email: to, to_name: draft.to ? null : (email.sender_name || null), cc: cc.length ? cc.join(', ') : null,
      subject: draft.subject || (/^re:/i.test(String(email.subject || '')) ? email.subject : `Re: ${email.subject || ''}`), body_text: String(draft.body).trim(),
      draft_kind: who === 'amanda' ? 'amanda_reply' : 'agent_reply', related_type: 'email_triage', related_id: String(email.id), source_email_ref: String(email.id),
      inbound_email_id: email.id, conversation_id: email.conversation_id || null, community_id: email.community_id || null,
      ai_drafted: true, status: 'draft', created_by: createdBy || `${who} (AI teammate)`, disposition: 'needs_review',
      draft_reason: `Needs approval before it is sent: ${(reasons || []).join('; ') || 'external correspondence'}. Prepared by ${teammateName(who)}; review, edit or discard.`,
    };
    if (dryRun) return { action: 'would_queue', draft: row };
    let ins = await supabase.from('outbound_email_drafts').insert(row).select('id').single();
    if (ins.error && /column|schema cache/i.test(ins.error.message || '')) { const { inbound_email_id: _i, conversation_id: _c, disposition: _d, ...base } = row; ins = await supabase.from('outbound_email_drafts').insert(base).select('id').single(); }
    if (ins.error) {
      if (String(ins.error.code) === '23505') return { action: 'exists' };
      const h = await recordHeld(supabase, { email, persona: who, kind: 'failed', reasons: [`could not reach the Draft Queue: ${ins.error.message}`], now });
      return { action: 'failed', error: ins.error.message, objective_id: h.objective_id };
    }
    const h = await recordHeld(supabase, { email, persona: who, kind, reasons, draftQueueId: ins.data.id, now });
    return { action: 'queued', draft_queue_id: ins.data.id, objective_id: h.objective_id || null };
  } catch (e) { return { action: 'failed', error: e.message }; }
}

module.exports = { AI_MARKER, onBacklogCreated, queueForApproval, keyOf, followUpFor, recordHeld, closeHeld, closeById, sweep, heldStatus, settledBy, KINDS };
