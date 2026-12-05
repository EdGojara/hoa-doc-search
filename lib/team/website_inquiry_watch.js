// ============================================================================
// lib/team/website_inquiry_watch.js  (Ed 2026-12-05: website inquiries are owned until resolved; Amanda monitors)
// ----------------------------------------------------------------------------
// Ed 2026-12-05: "Going forward, Amanda should monitor website inquiries and ensure they are addressed promptly. The
// assigned team member should remain responsible until the inquiry is resolved." / "If the assigned team member does
// not know the answer, they should check with me, Martha or the appropriate person and follow up." / "Do not respond
// to any inquiry more than seven days old." / "Do not mark them as having been answered unless there is evidence of a
// response."
//
// Found 12/5: 13 verified website inquiries (Oct 23 to Dec 1) sat in Communications with a draft and no release and
// no follow-up owner. Routing was right (lib/email/website_inquiry assignOwner); nothing kept the owner on the hook.
//
//   open      on ingest (lib/email/graph_ingest, event-driven): ONE objective per verified inquiry, owned by the
//             assigned teammate (row.persona: Claire, Maggie, Reese, Emma or a language face), accountable Amanda,
//             subject_key website_inquiry:<email_messages id> (the open-subject unique index makes it idempotent).
//             Never for: an unverified claim, an internal/test submission, a vendor solicitation, an inquiry older
//             than seven days, one already answered or closed with a recorded reason, or a former client
//             (lib/community/lifecycle canDo('correspondence'); an unresolved inquiry naming an ended community counts).
//   close     ONLY on evidence: extracted.response (a sent receipt or an outbound email to the submitter after the
//             inquiry arrived) or extracted.no_response (a recorded reason). The Communications send records the
//             response at once; Amanda's sweep finds any other sent reply (an owner-instructed message, a reply sent
//             another way that is on record) and records it.
//   monitor   inside Amanda's existing oversight sweep (lib/team/oversight, business days 8/12/16 Central; no new
//             timer): an inquiry unanswered past one business day is raised ONCE as her item with the owner, the age
//             and the next action (reply, or acknowledge and ask Ed, Martha or the right person). One missed at ingest
//             (a deploy, a failure) is opened by the same sweep.
//   waiting   (Ed 2026-12-05: "Make sure this includes tracking internal requests for information so that inquiries do
//             not get forgotten while waiting for an answer from another team member. Amanda should oversee this
//             process without requiring me to manage each individual inquiry.") When the owner asks a staff member
//             (Martha, Ed) or a teammate for what she needs, recordInfoRequest puts it on the inquiry's objective:
//             who, what, when, how (subject_refs.info_requests; the open ones in depends_on). The objective waits
//             (waiting_human), never resolves. The answer is recorded when it arrives: an inbound email from the
//             person asked in the owner's mailbox or the request's conversation (on ingest, and Amanda's sweep as the
//             backstop), the teammate's tracked question resolving, or recordInfoAnswer. The objective then returns
//             to the owner with "respond to the homeowner now". A reply sent while a request is still open is an
//             ACKNOWLEDGMENT (recorded, the inquiry stays open); only a reply after every answer resolves it.
//             Amanda's sweep raises a request unanswered past one business day ONCE, naming who it waits on, so she
//             follows up with that person; Ed is never asked to track individual inquiries.
//   never     sends anything. Replies stay under the existing controls (Communications release; a new outside message
//             needs the owner's named instruction, lib/team/initiate_external).
// ============================================================================

const KEY_PREFIX = 'website_inquiry:';
const MAX_AGE_DAYS = 7;
const OPEN = ['open', 'waiting_resident', 'waiting_third_party', 'waiting_human'];
const PERSONA_NAMES = { claire: 'Claire', maggie: 'Maggie', reese: 'Reese', emma: 'Emma', annie: 'Annie', kat: 'Kat', isabella: 'Isabella', mei: 'Mei', priya: 'Priya' };
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const norm = (s) => String(s || '').trim().toLowerCase();
const must = async (q, w) => { const { data, error } = await q; if (error) throw new Error(`${w}: ${error.message}`); return data; };
const subjectKeyFor = (emailId) => `${KEY_PREFIX}${emailId}`;
const nameOf = (p) => PERSONA_NAMES[norm(p)] || (p ? String(p).charAt(0).toUpperCase() + String(p).slice(1) : 'the assigned teammate');

/** PURE: may this email row carry an owned website-inquiry objective at `now`? -> { ok, reason } */
function eligible(row, { now = new Date() } = {}) {
  const x = (row && row.extracted) || {};
  const w = x.website_inquiry;
  if (!w || !w.claimed) return { ok: false, reason: 'not_website_inquiry' };
  if (!w.verified) return { ok: false, reason: 'unverified' };
  if (!w.email || /@bedrocktx(ai)?\.com$/i.test(w.email) || /^test\b/i.test(String(w.name || ''))) return { ok: false, reason: 'internal_or_test' };
  if (w.intent === 'vendor_solicitation') return { ok: false, reason: 'vendor_solicitation' };
  if (x.response) return { ok: false, reason: 'answered' };
  if (x.no_response) return { ok: false, reason: 'closed_with_reason' };
  const at = new Date(row.received_at || row.created_at || 0).getTime();
  if (!at || (new Date(now).getTime() - at) > MAX_AGE_DAYS * 864e5) return { ok: false, reason: 'older_than_seven_days' };
  return { ok: true, reason: null };
}

/** Is Bedrock still managing the community this inquiry is about? Resolved community first; otherwise the name typed. */
async function managedFor(supabase, row, deps = {}) {
  const LC = deps.lifecycle || require('../community/lifecycle');
  if (row.community_id) return LC.canDo('correspondence', row.community_id);
  const typed = short(row.extracted && row.extracted.website_inquiry && row.extracted.website_inquiry.community, 120);
  if (!typed || typed.length < 4) return { allowed: true, reason: null };
  const rows = await must(supabase.from('communities').select('id, name, management_status, management_end_date').ilike('name', `%${typed.replace(/[%_,()]/g, ' ').trim()}%`).limit(5), 'community by name');
  const ended = (rows || []).find((c) => LC.isEnded(c));
  return ended ? { allowed: false, reason: `Bedrock no longer manages ${ended.name}` } : { allowed: true, reason: null };
}

/** PURE: the objective's working text. */
function describe(row) {
  const w = row.extracted.website_inquiry;
  const who = nameOf(row.persona || w.owner);
  const first = short(String(w.name || '').split(/\s+/)[0], 40) || 'the sender';
  const kind = w.purpose === 'prospective' ? 'prospective client' : (w.purpose || 'general');
  return {
    title: short(`Website inquiry (${kind}) from ${first}${w.community ? `, ${w.community}` : ''}`, 200),
    nextAction: short(`${who}: answer ${first}'s website inquiry at the address on the form. If you do not have the answer, acknowledge it now and ask Ed, Martha or the right person, then follow up. You stay responsible until it is resolved.`, 500),
  };
}

/** Open the ONE objective for a verified inquiry (idempotent). -> { opened, objective_id, reason } */
async function openFor(supabase, row, { now = new Date(), deps = {} } = {}) {
  const e = eligible(row, { now });
  if (!e.ok) return { opened: false, reason: e.reason };
  const life = await managedFor(supabase, row, deps);
  if (!life.allowed) return { opened: false, reason: 'former_client', detail: life.reason };
  const w = row.extracted.website_inquiry;
  const owner = norm(row.persona) && norm(row.persona) !== 'general' ? norm(row.persona) : norm(w.owner);
  if (!owner) return { opened: false, reason: 'no_owner' };
  const d = describe({ ...row, persona: owner });
  const R = deps.request || require('../amanda/request');
  const t = await R.attachOrOpen(supabase, { subjectKey: subjectKeyFor(row.id), community: row.community_id ? { id: row.community_id } : null, domain: 'communications',
    title: d.title, nextAction: d.nextAction, ownerPersona: owner, accountablePersona: 'amanda', wakeReason: 'agent_followup', priority: 'high',
    refs: { kind: 'website_inquiry', email_message_id: row.id, purpose: w.purpose || null, intent: w.intent || null, owner, received_at: row.received_at || null } });
  if (!t.obj) return { opened: false, reason: t.reason || 'not_opened' };
  if (t.obj.created) {
    const BD = deps.businessDays || require('./business_days');
    await supabase.from('objectives').update({ next_action_due: BD.addBusinessDays(new Date(row.received_at || now).toISOString(), 1) }).eq('id', t.obj.id);
  }
  return { opened: !!t.obj.created, objective_id: t.obj.id, reason: t.obj.created ? null : 'already_open' };
}

/** Evidence of a reply to the submitter sent after `since` (default: when the inquiry arrived). -> evidence | null */
async function evidenceFor(supabase, row, { since = null } = {}) {
  const w = (row.extracted && row.extracted.website_inquiry) || {};
  if (!w.email) return null;
  const from = since || row.received_at || row.created_at;
  const out = await must(supabase.from('email_messages').select('id, mailbox, sent_at, received_at, internet_message_id').eq('direction', 'outbound')
    .contains('recipients', JSON.stringify([norm(w.email)])).gt('received_at', from).order('received_at', { ascending: true }).limit(1), 'outbound to submitter');
  if (out && out[0]) return { kind: 'outbound_email', email_message_id: out[0].id, sent_at: out[0].sent_at || out[0].received_at, from: out[0].mailbox, internet_message_id: out[0].internet_message_id || null };
  const rc = await must(supabase.from('outbound_email_drafts').select('id, sent_at, sent_from, sent_internet_message_id, objective_id').ilike('to_email', norm(w.email)).eq('status', 'sent').gt('sent_at', from).order('sent_at', { ascending: true }).limit(1), 'receipt to submitter');
  if (rc && rc[0]) return { kind: 'receipt', receipt_id: rc[0].id, sent_at: rc[0].sent_at, from: rc[0].sent_from, internet_message_id: rc[0].sent_internet_message_id || null, objective_id: rc[0].objective_id || null };
  return null;
}

const OBJ_COLS = 'id, title, status, owner_persona, community_id, subject_key, subject_refs, depends_on, next_action, next_action_due, created_at';
async function openObjectiveOf(supabase, emailId) {
  return (await must(supabase.from('objectives').select(OBJ_COLS).eq('subject_key', subjectKeyFor(emailId)).in('status', OPEN).limit(1), 'open inquiry objective'))[0] || null;
}
async function logEvent(supabase, objectiveId, actor, kind, summary) {
  const { error } = await supabase.from('objective_events').insert({ objective_id: objectiveId, actor: actor || 'system', kind, summary: short(summary, 1000) });
  if (error) console.warn('[website_inquiry_watch] event not recorded', JSON.stringify({ objective_id: objectiveId, kind, error: error.message }));
}

/** PURE: the information requests of an objective, and the open ones. */
function requestsOf(o) {
  const all = ((o && o.subject_refs && o.subject_refs.info_requests) || []).filter(Boolean);
  return { all, open: all.filter((r) => !r.answered_at) };
}
/** PURE: the latest moment that counts for a final reply (the last answer, else the arrival). */
function finalReplySince(o, receivedAt) {
  const answered = requestsOf(o).all.map((r) => r.answered_at).filter(Boolean).sort();
  return answered.length ? answered[answered.length - 1] : receivedAt;
}
const waitingOnLabel = (r) => short(r.asked_name || r.asked_persona || r.asked_email || 'the person asked', 80);

async function closeOpen(supabase, emailId, reason) {
  const rows = await must(supabase.from('objectives').select('id').eq('subject_key', subjectKeyFor(emailId)).in('status', OPEN).limit(5), 'open inquiry objective');
  const O = require('./objectives');
  for (const o of rows || []) await O.closeObjective(supabase, o.id, { reason, actor: 'amanda' });
  return (rows || []).length;
}

/**
 * Record a reply (with its evidence). With an information request still open it is an ACKNOWLEDGMENT: recorded on the
 * inquiry and the objective, which stays open. Otherwise it resolves the inquiry and closes the objective. Never
 * without evidence.
 */
async function recordResponse(supabase, emailId, evidence, { by = 'system' } = {}) {
  if (!evidence || !(evidence.email_message_id || evidence.receipt_id)) throw new Error('a response is recorded only with evidence (an outbound email or a sent receipt)');
  const cur = (await must(supabase.from('email_messages').select('id, extracted, triage_status').eq('id', emailId).limit(1), 'inquiry'))[0];
  if (!cur) return { recorded: false, reason: 'not_found' };
  const o = await openObjectiveOf(supabase, emailId);
  const stamp = { ...evidence, recorded_by: by, recorded_at: new Date().toISOString() };
  if (o && requestsOf(o).open.length) {
    const ex = cur.extracted || {};
    const acks = [...(ex.acknowledgments || []).filter((a) => (a.email_message_id || a.receipt_id) !== (evidence.email_message_id || evidence.receipt_id)), stamp];
    const up = await supabase.from('email_messages').update({ extracted: { ...ex, acknowledgments: acks.slice(-10) } }).eq('id', emailId);
    if (up.error) throw new Error(`record acknowledgment: ${up.error.message}`);
    const refs = { ...(o.subject_refs || {}), acknowledged: { at: evidence.sent_at || stamp.recorded_at, ref: evidence.email_message_id || evidence.receipt_id } };
    await supabase.from('objectives').update({ subject_refs: refs, last_activity_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq('id', o.id);
    await logEvent(supabase, o.id, by, 'note', `Acknowledged to the sender; still waiting on ${requestsOf(o).open.map(waitingOnLabel).join(', ')}`);
    return { recorded: true, acknowledgment: true, closed: 0 };
  }
  if (!(cur.extracted && cur.extracted.response)) {
    const up = await supabase.from('email_messages').update({ extracted: { ...(cur.extracted || {}), response: stamp }, triage_status: 'handled' }).eq('id', emailId);
    if (up.error) throw new Error(`record response: ${up.error.message}`);
  }
  const closed = await closeOpen(supabase, emailId, `answered: ${evidence.kind} ${evidence.email_message_id || evidence.receipt_id}`);
  return { recorded: true, acknowledgment: false, closed };
}

/** Record why no reply is sent (a reason is required) and close its objective. Never marks it answered. */
async function recordNoResponse(supabase, emailId, { reason, rule = null, by = 'system' } = {}) {
  if (!short(reason, 200)) throw new Error('a reason is required');
  const cur = (await must(supabase.from('email_messages').select('id, extracted').eq('id', emailId).limit(1), 'inquiry'))[0];
  if (!cur) return { recorded: false, reason: 'not_found' };
  if (cur.extracted && cur.extracted.response) return { recorded: false, reason: 'already_answered' };
  const up = await supabase.from('email_messages').update({ extracted: { ...(cur.extracted || {}), no_response: { reason: short(reason, 500), rule: rule ? short(rule, 1000) : null, answered: false, recorded_by: by, recorded_at: new Date().toISOString() } }, triage_status: 'dismissed' }).eq('id', emailId);
  if (up.error) throw new Error(`record no response: ${up.error.message}`);
  const closed = await closeOpen(supabase, emailId, `no response: ${short(reason, 200)}`);
  return { recorded: true, closed };
}

/** PURE: validate an information request. */
function validateInfoRequest(req) {
  const r = req || {};
  if (!short(r.question, 2000)) throw new Error('question: what was asked is required');
  if (!short(r.askedName, 120) && !short(r.askedEmail, 200) && !short(r.askedPersona, 40)) throw new Error('asked: who was asked is required (askedName, askedEmail or askedPersona)');
  if (r.askedEmail && !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(String(r.askedEmail).trim())) throw new Error('askedEmail is not an email address');
  if (!short(r.askedBy, 40)) throw new Error('askedBy: the teammate who asked is required');
}

/**
 * The owner asked someone (staff or a teammate) for what she needs to answer. Recorded on the inquiry's objective
 * (opened if missing); the objective waits on that person. A recorded reply becomes an acknowledgment (the inquiry is
 * not resolved until the answer comes back and the owner responds). -> { objective_id, request_id }
 */
async function recordInfoRequest(supabase, emailId, req, { now = new Date(), deps = {} } = {}) {
  validateInfoRequest(req);
  const row = (await must(supabase.from('email_messages').select('id, received_at, created_at, persona, community_id, extracted').eq('id', emailId).limit(1), 'inquiry'))[0];
  if (!row || !(row.extracted && row.extracted.website_inquiry && row.extracted.website_inquiry.verified)) throw new Error('not a verified website inquiry');
  const life = await managedFor(supabase, row, deps);
  if (!life.allowed) throw new Error(`former client: ${life.reason}`);
  if (row.extracted.no_response) throw new Error('this inquiry was closed with a recorded reason; it is not being answered');
  let o = await openObjectiveOf(supabase, emailId);
  if (!o) {
    // Answered earlier (an acknowledgment recorded as the response) or never opened: the inquiry is still unresolved.
    if (row.extracted.response) {
      const ex = { ...row.extracted, acknowledgments: [...(row.extracted.acknowledgments || []), row.extracted.response].slice(-10) };
      delete ex.response;
      const up = await supabase.from('email_messages').update({ extracted: ex, triage_status: 'needs_review' }).eq('id', emailId);
      if (up.error) throw new Error(`reopen inquiry: ${up.error.message}`);
      row.extracted = ex;
    }
    const w = row.extracted.website_inquiry;
    const owner = norm(row.persona) && norm(row.persona) !== 'general' ? norm(row.persona) : norm(w.owner);
    const d = describe({ ...row, persona: owner });
    const R = deps.request || require('../amanda/request');
    const t = await R.attachOrOpen(supabase, { subjectKey: subjectKeyFor(emailId), community: row.community_id ? { id: row.community_id } : null, domain: 'communications', title: d.title, nextAction: d.nextAction,
      ownerPersona: owner, accountablePersona: 'amanda', wakeReason: 'agent_followup', priority: 'high', refs: { kind: 'website_inquiry', email_message_id: emailId, purpose: w.purpose || null, intent: w.intent || null, owner, received_at: row.received_at || null } });
    if (!t.obj) throw new Error(`objective not opened: ${t.reason || 'unknown'}`);
    o = await openObjectiveOf(supabase, emailId);
    if (!o) throw new Error('objective opened but not readable');
  }
  const at = new Date(req.at || now).toISOString();
  const id = `ir_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const entry = { id, asked_name: short(req.askedName, 120) || null, asked_email: req.askedEmail ? norm(req.askedEmail) : null, asked_persona: req.askedPersona ? norm(req.askedPersona) : null,
    question: short(req.question, 2000), asked_by: norm(req.askedBy), asked_at: at, via: short(req.via || 'email', 40),
    conversation_id: req.conversationId || null, subject: short(req.subject, 200) || null, internet_message_id: req.internetMessageId || null, teammate_objective_id: req.teammateObjectiveId || null, answered_at: null };
  const all = [...requestsOf(o).all, entry];
  const BD = deps.businessDays || require('./business_days');
  const openReqs = all.filter((r) => !r.answered_at);
  const who = openReqs.map(waitingOnLabel).join(', ');
  const owner = nameOf(o.owner_persona);
  const patch = { subject_refs: { ...(o.subject_refs || {}), info_requests: all }, depends_on: openReqs.map((r) => ({ kind: 'info_request', id: r.id, waiting_on: waitingOnLabel(r), email: r.asked_email, conversation_id: r.conversation_id, teammate_objective_id: r.teammate_objective_id })),
    status: 'waiting_human', blocked_reason: short(`waiting on ${who} for information`, 300), next_action: short(`${owner}: waiting on ${who} (${short(entry.question, 160)}). When the answer arrives, respond to the sender. If it has not been acknowledged yet, acknowledge it now.`, 500),
    next_action_due: BD.addBusinessDays(at, 1), last_activity_at: new Date().toISOString(), updated_at: new Date().toISOString() };
  const up = await supabase.from('objectives').update(patch).eq('id', o.id);
  if (up.error) throw new Error(`record request: ${up.error.message}`);
  await logEvent(supabase, o.id, entry.asked_by, 'note', `Asked ${waitingOnLabel(entry)} (${entry.via}): ${entry.question}`);
  return { objective_id: o.id, request_id: id };
}

/** The answer to an information request arrived. The objective returns to the owner: respond to the sender now. */
async function recordInfoAnswer(supabase, emailId, { requestId = null, answerRef = null, summary = null, by = 'system', at = null, deps = {} } = {}) {
  const o = await openObjectiveOf(supabase, emailId);
  if (!o) return { recorded: false, reason: 'no_open_objective' };
  const all = requestsOf(o).all.map((r) => ({ ...r }));
  const target = requestId ? all.find((r) => r.id === requestId && !r.answered_at) : all.find((r) => !r.answered_at);
  if (!target) return { recorded: false, reason: 'no_open_request' };
  target.answered_at = new Date(at || Date.now()).toISOString(); target.answer_ref = answerRef || null; target.answer_summary = summary ? short(summary, 500) : null;
  const openReqs = all.filter((r) => !r.answered_at);
  const owner = nameOf(o.owner_persona);
  const BD = deps.businessDays || require('./business_days');
  const patch = { subject_refs: { ...(o.subject_refs || {}), info_requests: all },
    depends_on: openReqs.map((r) => ({ kind: 'info_request', id: r.id, waiting_on: waitingOnLabel(r), email: r.asked_email, conversation_id: r.conversation_id, teammate_objective_id: r.teammate_objective_id })),
    status: openReqs.length ? 'waiting_human' : 'open', blocked_reason: openReqs.length ? short(`waiting on ${openReqs.map(waitingOnLabel).join(', ')} for information`, 300) : null,
    next_action: openReqs.length ? o.next_action : short(`${owner}: ${waitingOnLabel(target)} answered${target.answer_summary ? ` (${target.answer_summary})` : ''}. Respond to the sender now with the answer.`, 500),
    next_action_due: openReqs.length ? o.next_action_due : BD.addBusinessDays(new Date().toISOString(), 1), last_activity_at: new Date().toISOString(), updated_at: new Date().toISOString() };
  const up = await supabase.from('objectives').update(patch).eq('id', o.id);
  if (up.error) throw new Error(`record answer: ${up.error.message}`);
  await logEvent(supabase, o.id, by, 'note', `${waitingOnLabel(target)} answered${answerRef ? ` (${answerRef})` : ''}${openReqs.length ? `; still waiting on ${openReqs.map(waitingOnLabel).join(', ')}` : `; ${owner} responds to the sender`}`);
  return { recorded: true, objective_id: o.id, request_id: target.id, still_waiting: openReqs.length };
}

/** PURE: does this inbound email answer this request? (from the person asked, after the ask; same conversation, or the owner's mailbox) */
function answersRequest(r, email, { ownerMailbox = null } = {}) {
  if (!r || r.answered_at || !email || email.direction !== 'inbound') return false;
  const when = email.received_at || email.created_at;
  if (!when || String(when) <= String(r.asked_at)) return false;
  // Ed 2026-12-05: "make sure her answer is correctly associated with Hamilton's inquiry, not an unrelated conversation."
  // The answer must come from the person asked, into the owner's mailbox, AND belong to the question's own thread: the
  // same conversation when it is known, otherwise a reply to the question's subject. Any other mail from that person
  // (an unrelated conversation) is never taken as the answer; an unanswered request is raised by Amanda's sweep instead.
  if (r.asked_email && norm(email.sender_email) !== r.asked_email) return false;
  if (!ownerMailbox || norm(email.mailbox) !== norm(ownerMailbox)) return false;
  if (r.conversation_id) return !!email.conversation_id && r.conversation_id === email.conversation_id;
  const bare = (s) => String(s || '').replace(/^\s*((re|fw|fwd|aw)\s*:\s*)+/i, '').trim().toLowerCase();
  return !!(r.subject && email.subject && bare(email.subject) === bare(r.subject));
}

/**
 * On ingest of an inbound email: does it answer an open information request on a website inquiry? (event-driven;
 * bounded: only objectives waiting on a request from this sender or in this conversation)
 */
async function onInbound(supabase, email, deps = {}) {
  if (!email || email.direction !== 'inbound' || !email.sender_email) return { answered: 0 };
  const gs = deps.graphSend || require('../email/graph_send');
  const waiting = await must(supabase.from('objectives').select(OBJ_COLS).like('subject_key', `${KEY_PREFIX}%`).eq('status', 'waiting_human').limit(100), 'waiting inquiries');
  let answered = 0;
  for (const o of waiting || []) {
    for (const r of requestsOf(o).open) {
      if (!answersRequest(r, email, { ownerMailbox: gs.personaMailbox(o.owner_persona) })) continue;
      const emailId = String(o.subject_key).slice(KEY_PREFIX.length);
      const res = await recordInfoAnswer(supabase, emailId, { requestId: r.id, answerRef: email.id || null, summary: email.subject ? `reply "${short(email.subject, 120)}"` : null, by: 'amanda (inbound answer)', at: email.received_at || null, deps });
      if (res.recorded) answered++;
    }
  }
  return { answered };
}

/** PURE: the oversight condition for one open inquiry objective at `now`. */
function conditionOf(o, { now, oneBusinessDayAgo, receivedAt }) {
  const since = receivedAt || o.created_at;
  if (!since || String(since) >= String(oneBusinessDayAgo)) return null;
  const days = Math.max(1, Math.floor((new Date(now).getTime() - new Date(since).getTime()) / 864e5));
  const who = nameOf(o.owner_persona);
  const acknowledged = !!(o.subject_refs && o.subject_refs.acknowledged);
  if (requestsOf(o).open.length && acknowledged) return null;   // acknowledged and waiting: the request itself is watched
  const stale = days > MAX_AGE_DAYS;
  return { cond: 'unanswered_inquiry', key: o.id,
    detail: stale
      ? `website inquiry received ${String(since).slice(0, 10)} (${days} days) has no reply on record and is past seven days: do not reply now; confirm with ${who} whether it was answered another way and record the evidence or the reason`
      : requestsOf(o).open.length
        ? `website inquiry received ${String(since).slice(0, 10)} (${days} day${days === 1 ? '' : 's'}) is waiting on ${requestsOf(o).open.map(waitingOnLabel).join(', ')} and has not been acknowledged; owner ${who}: acknowledge it to the sender now`
        : `website inquiry received ${String(since).slice(0, 10)} (${days} day${days === 1 ? '' : 's'}) is still unanswered; owner ${who}: reply, or acknowledge it and ask Ed, Martha or the right person for the answer` };
}

/** PURE: open information requests waiting past one business day (Amanda follows up with the person asked). */
function staleRequestsOf(o, { now, oneBusinessDayAgo }) {
  return requestsOf(o).open.filter((r) => String(r.asked_at) < String(oneBusinessDayAgo)).map((r) => {
    const days = Math.max(1, Math.floor((new Date(now).getTime() - new Date(r.asked_at).getTime()) / 864e5));
    return { cond: 'info_request_waiting', key: `${o.id}:${r.id}`,
      detail: `${nameOf(r.asked_by)} asked ${waitingOnLabel(r)} on ${String(r.asked_at).slice(0, 10)} (${days} day${days === 1 ? '' : 's'}) for: ${short(r.question, 200)}. No answer yet; follow up with ${waitingOnLabel(r)} so ${nameOf(o.owner_persona)} can respond to the sender` };
  });
}

/**
 * Amanda's sweep step (called from lib/team/oversight): open any verified inquiry of the last seven days that has no
 * objective, record answers and replies that arrived, close resolved ones on evidence, and return the conditions to
 * raise (unanswered inquiries, information requests still waiting). Bounded.
 */
async function reconcile(supabase, { now = new Date(), oneBusinessDayAgo, deps = {} } = {}) {
  const out = { opened: 0, answered: 0, acknowledged: 0, info_answers: 0, closed_with_reason: 0, open: 0, waiting: 0, conditions: [], errors: [] };
  const since = new Date(new Date(now).getTime() - MAX_AGE_DAYS * 864e5).toISOString();
  const recent = await must(supabase.from('email_messages').select('id, received_at, created_at, persona, community_id, triage_status, extracted')
    .eq('direction', 'inbound').not('extracted->website_inquiry', 'is', null).gte('received_at', since).order('received_at', { ascending: true }).limit(200), 'recent inquiries');
  for (const row of recent || []) {
    try {
      if (!eligible(row, { now }).ok) continue;
      if (await openObjectiveOf(supabase, row.id)) continue;   // worked below
      const ev = await evidenceFor(supabase, row);
      if (ev) { await recordResponse(supabase, row.id, ev, { by: 'amanda (website inquiry sweep)' }); out.answered++; continue; }
      const r = await openFor(supabase, row, { now, deps });
      if (r.opened) out.opened++;
    } catch (e) { out.errors.push(`${row.id}: ${e.message}`); }
  }
  const gs = deps.graphSend || require('../email/graph_send');
  const open = await must(supabase.from('objectives').select(OBJ_COLS).like('subject_key', `${KEY_PREFIX}%`).in('status', OPEN).order('created_at', { ascending: true }).limit(200), 'open inquiry objectives');
  for (let o of open || []) {
    try {
      const emailId = String(o.subject_key).slice(KEY_PREFIX.length);
      const row = (await must(supabase.from('email_messages').select('id, received_at, created_at, extracted').eq('id', emailId).limit(1), 'inquiry'))[0];
      if (!row) continue;
      if (row.extracted && row.extracted.no_response) { await closeOpen(supabase, emailId, `no response: ${short(row.extracted.no_response.reason, 200)}`); out.closed_with_reason++; continue; }
      // Answers that arrived (backstop for ingest): a reply from the person asked, or the teammate's tracked question resolved.
      for (const r of requestsOf(o).open) {
        let ans = null;
        if (r.teammate_objective_id) {
          const t = (await must(supabase.from('objectives').select('id, status, closed_at').eq('id', r.teammate_objective_id).limit(1), 'teammate question'))[0];
          if (t && !OPEN.includes(t.status)) ans = { answerRef: `objective:${t.id}`, at: t.closed_at || null, summary: 'the teammate answered' };
        }
        if (!ans && r.asked_email) {
          let q = supabase.from('email_messages').select('id, direction, sender_email, mailbox, conversation_id, received_at, subject').eq('direction', 'inbound').ilike('sender_email', r.asked_email).gt('received_at', r.asked_at).order('received_at', { ascending: true }).limit(5);
          const hits = await must(q, 'answer from the person asked');
          const hit = (hits || []).find((e) => answersRequest(r, e, { ownerMailbox: gs.personaMailbox(o.owner_persona) }));
          if (hit) ans = { answerRef: hit.id, at: hit.received_at, summary: hit.subject ? `reply "${short(hit.subject, 120)}"` : null };
        }
        if (ans) { const res = await recordInfoAnswer(supabase, emailId, { requestId: r.id, ...ans, by: 'amanda (website inquiry sweep)', deps }); if (res.recorded) out.info_answers++; }
      }
      if (out.info_answers) o = (await openObjectiveOf(supabase, emailId)) || o;
      const reqs = requestsOf(o);
      if (reqs.open.length) {
        if (!(o.subject_refs && o.subject_refs.acknowledged)) {
          const ack = await evidenceFor(supabase, row);
          if (ack) { await recordResponse(supabase, emailId, ack, { by: 'amanda (website inquiry sweep)' }); out.acknowledged++; o = (await openObjectiveOf(supabase, emailId)) || o; }
        }
      } else {
        const ev = await evidenceFor(supabase, row, { since: finalReplySince(o, row.received_at) });
        if (ev) { await recordResponse(supabase, emailId, ev, { by: 'amanda (website inquiry sweep)' }); out.answered++; continue; }
      }
      if (requestsOf(o).open.length) out.waiting++; else out.open++;
      const nowIso = new Date(now).toISOString();
      const c = conditionOf(o, { now: nowIso, oneBusinessDayAgo, receivedAt: row.received_at });
      if (c) out.conditions.push({ ...c, o });
      for (const s of staleRequestsOf(o, { now: nowIso, oneBusinessDayAgo })) out.conditions.push({ ...s, o });
    } catch (e) { out.errors.push(`${o.id}: ${e.message}`); }
  }
  return out;
}

module.exports = { KEY_PREFIX, MAX_AGE_DAYS, subjectKeyFor, eligible, managedFor, describe, openFor, evidenceFor, recordResponse, recordNoResponse,
  validateInfoRequest, recordInfoRequest, recordInfoAnswer, answersRequest, onInbound, requestsOf, finalReplySince, conditionOf, staleRequestsOf, reconcile };
