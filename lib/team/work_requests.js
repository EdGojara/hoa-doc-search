// ============================================================================
// lib/team/work_requests.js  (Ed 2026-11-28: a work request is owned through completion)
// ----------------------------------------------------------------------------
// Ed: "the employee must own it through completion and automatically reply to the
// requester in the original email thread once the work is completed ... An
// acknowledgment is not completion. Preparing a transaction is not completion.
// Receiving authorization is not completion. Completion means the requested work
// has actually been performed and verified."
//
// THE REQUEST LEDGER lives on objectives (no new table): one objective per work
// request, owner_persona = the teammate, accountable_persona = 'amanda', and the
// request itself in objectives.subject_refs.request (JSONB, so nothing waits on a
// migration):
//
//   { state, requester: { email, name, kind }, cc: [..], channel,
//     thread: { mailbox, inbound_id, internet_message_id, conversation_id, subject },
//     records: { receipt_ids, authorization_id, ap_invoice_ids }, blocker, history }
//
// STATES   received -> prepared -> awaiting_authorization -> executed -> verified -> confirmed
//          plus blocked (what / why / needs) and cannot_complete. Every transition is an
//          objective_events row (kind 'status_change'); the objective's own status follows
//          (OBJECTIVE_STATUS), so Today, the manager sweep and Amanda's team status see it.
//          A transition is a compare-and-set on the prior state: two triggers cannot both
//          advance it.
//
// EVENT-DRIVEN, never polled:
//   onAuthorizationExecuted  called by the Owner Authorization Service's executor
//                            (lib/authorization/actions.executeAuthorized) after it runs
//   onPaymentRecorded        called by Payables when a payment is recorded against a bill
//                            (lib/accounting/ap_engine.recordPayment: e.g. an autopay draft
//                            matched when it clears the bank)
//   then VERIFY the result in the records (VERIFIERS), then CONFIRM in the original thread.
//
// REPLIES go out in the original thread as the teammate, with their signature, through
// the existing receipt machinery (lib/amanda/auto_reply, parameterized by mailbox and
// persona; claimed once per objective + state, so there is never a duplicate). Internal
// requesters only (every recipient @bedrocktx.com); otherwise the reply waits for a person.
// A blocked or cannot-complete state is told once per state change.
//
// WAITING ON THE SENDER (Ed 2026-11-28, every teammate): a request that cannot proceed because an
// attachment is missing, unreadable or incomplete, or required information is absent. The engine
// reports work.status 'needs_info' with work.missing [{ item, why }] after it looked in the records
// and the thread; lib/team/inbox_answer re-checks the records itself (findInRecords: Check Receipts,
// Mail Scan) and drops anything already there (guardMissing) before asking. The ask goes out ONCE in
// the original thread as the teammate, through the internal-send gate (lib/amanda/internal_replies).
// The request keeps its owner and records what was asked:
//   asked: { items: [{ item, why, asked_at }], asked_at, message_id, followups, last_followup_at, watch }
// RESUME  a reply in the same conversation from the requester or a cc'd internal person
//         (waitingRequestFor, from graph_ingest), or the record itself appearing (onRecordAppeared,
//         from Check Receipts and Mail Scan intake) re-runs the engine on the request; never a second
//         request, never a second ask for an item already asked.
// FOLLOW UP  followUpWaiting, from Amanda's existing oversight sweep (scheduler builder_arc_deadlines,
//         business days): 1 business day without the information -> one follow-up in the thread; 2
//         further business days -> a second follow-up and Amanda flagged (objective note, her
//         briefing). Each follow-up is claimed once (asked.followups compare-and-set, and the receipt
//         suffix request:<id>:followup:<n>). Ed is not notified for routine missing information.
// ============================================================================

const STATES = ['received', 'prepared', 'awaiting_authorization', 'executed', 'verified', 'confirmed', 'blocked', 'waiting_on_sender', 'cannot_complete'];
const NEXT = {
  received: ['prepared', 'awaiting_authorization', 'executed', 'blocked', 'waiting_on_sender', 'cannot_complete'],
  prepared: ['awaiting_authorization', 'executed', 'blocked', 'waiting_on_sender', 'cannot_complete'],
  awaiting_authorization: ['executed', 'blocked', 'cannot_complete'],
  executed: ['verified', 'blocked'],
  verified: ['confirmed'],
  blocked: ['received', 'prepared', 'awaiting_authorization', 'executed', 'waiting_on_sender', 'cannot_complete'],
  waiting_on_sender: ['received', 'prepared', 'awaiting_authorization', 'executed', 'blocked', 'cannot_complete'],
  confirmed: [],
  cannot_complete: [],
};
const OBJECTIVE_STATUS = { received: 'open', prepared: 'open', awaiting_authorization: 'waiting_human', executed: 'open', verified: 'open', confirmed: 'resolved', blocked: 'waiting_third_party', waiting_on_sender: 'waiting_third_party', cannot_complete: 'closed' };
// Follow-up calendar (business days, lib/team/business_days): the first follow-up 1 business day after
// the ask, the second (Amanda flagged) 2 further business days after the first. No third email.
const FOLLOWUP_BUSINESS_DAYS = [1, 2];
const TERMINAL = ['confirmed', 'cannot_complete'];
const INTERNAL = /@bedrocktx\.com$/i;
const STALL_HOURS = 48;
// The due date of a request's next step, by state (business days, Ed 2026-12-02: no open request or engineering item
// without one). Awaiting the owner gets two business days before Amanda's oversight raises it; everything else one.
const DUE_BUSINESS_DAYS = { received: 1, prepared: 1, awaiting_authorization: 2, executed: 1, verified: 1, blocked: 1 };
function dueFor(state, now = new Date()) { const n = DUE_BUSINESS_DAYS[state]; return n ? require('./business_days').addBusinessDays(new Date(now).toISOString(), n) : null; }
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const usd = (c) => '$' + (Math.round(Number(c) || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** PURE: may a request move from `from` to `to`? */
function canTransition(from, to) { return STATES.includes(to) && (NEXT[from] || []).includes(to); }

/** PURE: the request block of an objective (or null). */
function requestOf(o) { return o && o.subject_refs && typeof o.subject_refs === 'object' && o.subject_refs.request ? o.subject_refs.request : null; }

/**
 * Open (or attach to) the tracked request for an inbound work request. -> { objective, created } | { error }
 * thread: the inbound email row (id, mailbox, internet_message_id, conversation_id, subject, cc).
 */
async function openRequest(supabase, { owner, requester, cc = [], channel = 'email', thread = null, community = null, summary, records = {}, dryRun = false }) {
  if (dryRun) return { dry_run: true, objective: null };
  const R = require('../amanda/request');
  const Cap = require('./capabilities');
  const subjectKey = `request:${owner}:${(thread && (thread.internet_message_id || thread.id)) || require('crypto').createHash('sha256').update(String(summary)).digest('hex').slice(0, 16)}`;
  const t = await R.attachOrOpen(supabase, { subjectKey, community, domain: (Cap.profile(owner) || {}).domain_key || 'ops', title: `Request for ${(Cap.personaFor(owner) || {}).name || owner}: ${short(summary, 110)}`, nextAction: `${owner} to carry out the request`, refs: null, ownerPersona: owner, accountablePersona: 'amanda', wakeReason: 'human_request' });
  if (!t.obj) return { error: t.reason || 'could not open the request' };
  const { data: cur, error } = await supabase.from('objectives').select('id, title, status, subject_refs, next_action_due').eq('id', t.obj.id).maybeSingle();
  if (error || !cur) return { error: `request read failed: ${error ? error.message : 'missing'}` };
  if (!requestOf(cur)) {
    const request = { state: 'received', owner, requester, cc: cc.filter((a) => INTERNAL.test(a)), channel, summary: short(summary, 600),
      thread: thread ? { mailbox: thread.mailbox || null, inbound_id: thread.id || null, internet_message_id: thread.internet_message_id || null, conversation_id: thread.conversation_id || null, subject: thread.subject || null } : null,
      records: { ...records }, blocker: null, history: [{ state: 'received', at: new Date().toISOString() }], notified: {} };
    // Every request carries a due date (Ed 2026-12-02): the owner's next step is due the next business day.
    const up = await supabase.from('objectives').update({ subject_refs: { ...(cur.subject_refs || {}), request }, updated_at: new Date().toISOString(), ...(cur.next_action_due ? {} : { next_action_due: dueFor('received') }) }).eq('id', cur.id);
    if (up.error) return { error: `request write failed: ${up.error.message}` };
    await event(supabase, cur.id, owner, 'note', `Work request from ${requester && (requester.name || requester.email) || 'someone'} by ${channel}: ${short(summary, 800)}`, thread && thread.id);
    return { objective: { ...cur, subject_refs: { ...(cur.subject_refs || {}), request } }, created: !!t.obj.created };
  }
  return { objective: cur, created: false };
}

async function event(supabase, objectiveId, actor, kind, summary, refMessageId = null) {
  const row = { objective_id: objectiveId, actor, kind, summary: String(summary || '').slice(0, 2000) };
  if (refMessageId && /^[0-9a-f-]{36}$/i.test(String(refMessageId))) row.ref_message_id = refMessageId;
  const { error } = await supabase.from('objective_events').insert(row);
  if (error) console.warn('[work_requests] event failed', JSON.stringify({ objective_id: objectiveId, error: error.message }));
}

/**
 * Move a request to `to` (compare-and-set on its current state). patch: { records, blocker, detail, actor }.
 * -> { ok, from, to, objective } | { ok:false, error }
 */
async function transition(supabase, objectiveId, to, { records = null, blocker = null, detail = null, actor = null, from: expected = null, asked = null } = {}) {
  const { data: o, error } = await supabase.from('objectives').select('id, title, status, owner_persona, community_id, subject_refs').eq('id', objectiveId).maybeSingle();
  if (error) return { ok: false, error: `read failed: ${error.message}` };
  const req = requestOf(o);
  if (!req) return { ok: false, error: 'not a tracked work request' };
  const from = req.state;
  if (expected && from !== expected) return { ok: false, error: `state is ${from}, not ${expected}`, from };
  if (from === to) return { ok: true, unchanged: true, from, to, objective: o };
  if (!canTransition(from, to)) return { ok: false, error: `a request cannot go from ${from} to ${to}`, from };
  // "Awaiting authorization" is a fact only with a real authorization on the request (Ed 2026-12-01): five of
  // Celina's 12/1 requests showed it with none ever requested.
  if (to === 'awaiting_authorization' && !((records && records.authorization_id) || (req.records && req.records.authorization_id))) return { ok: false, error: 'awaiting_authorization needs a real authorization id (none was requested)', from };
  const now = new Date().toISOString();
  // What was asked of the sender stays on the request after it resumes (so an item is never asked twice).
  let nextAsked = req.asked || null;
  if (to === 'waiting_on_sender') nextAsked = asked || req.asked || null;
  else if (from === 'waiting_on_sender' && nextAsked) nextAsked = { ...nextAsked, answered_at: now };
  const next = { ...req, state: to, records: { ...(req.records || {}), ...(records || {}) }, blocker: ['blocked', 'cannot_complete', 'waiting_on_sender'].includes(to) ? blocker : null, ...(nextAsked ? { asked: nextAsked } : {}), history: [...(req.history || []), { state: to, at: now, detail: detail ? short(detail, 300) : undefined }].slice(-30) };
  const patch = { subject_refs: { ...(o.subject_refs || {}), request: next }, status: OBJECTIVE_STATUS[to], updated_at: now, last_activity_at: now,
    next_action: TERMINAL.includes(to) ? null : to === 'blocked' ? short(`Blocked: ${blocker && blocker.needs ? blocker.needs : 'see the blocker'}`, 500) : to === 'waiting_on_sender' ? waitingAction(req, nextAsked) : short(`${o.owner_persona || 'owner'}: ${({ received: 'carry out the request', prepared: 'send for authorization or execute', awaiting_authorization: 'waiting for the owner authorization', executed: 'verify the result in the records', verified: 'confirm to the requester' })[to]}`, 500) };
  // The follow-up clock rides on the objective's next_action_due (Today, the manager sweep and Amanda see it).
  if (to === 'waiting_on_sender') patch.next_action_due = followupDue(nextAsked);
  else patch.next_action_due = TERMINAL.includes(to) ? null : dueFor(to);
  if (TERMINAL.includes(to)) { patch.closed_at = now; patch.closed_reason = short(`${to}: ${detail || ''}`, 500); }
  // Compare-and-set: only if the state is still what we read.
  const up = await supabase.from('objectives').update(patch).eq('id', o.id).eq('subject_refs->request->>state', from).select('id').maybeSingle();
  if (up.error) return { ok: false, error: `update failed: ${up.error.message}` };
  if (!up.data) return { ok: false, error: 'the request changed state concurrently', from };
  await event(supabase, o.id, actor || o.owner_persona || 'system', 'status_change', `request: ${from} -> ${to}${detail ? `: ${short(detail, 600)}` : ''}${to === 'waiting_on_sender' && nextAsked ? ` (asked the sender for: ${(nextAsked.items || []).map((i) => i.item).join('; ')})` : blocker ? ` (blocked: ${[blocker.what, blocker.why, blocker.needs].filter(Boolean).join('; ')})` : ''}`);
  return { ok: true, from, to, objective: { ...o, ...patch } };
}

/** Link records (authorization, receipts, bills) to a request so its completion fires on the event. */
async function linkRecords(supabase, objectiveId, records) {
  const { data: o, error } = await supabase.from('objectives').select('id, subject_refs').eq('id', objectiveId).maybeSingle();
  if (error || !o || !requestOf(o)) return { ok: false, error: error ? error.message : 'not a tracked work request' };
  const req = requestOf(o);
  const merged = { ...(req.records || {}) };
  for (const [k, v] of Object.entries(records || {})) merged[k] = Array.isArray(v) ? [...new Set([...(merged[k] || []), ...v])] : v;
  const up = await supabase.from('objectives').update({ subject_refs: { ...o.subject_refs, request: { ...req, records: merged } }, updated_at: new Date().toISOString() }).eq('id', o.id);
  return up.error ? { ok: false, error: up.error.message } : { ok: true, records: merged };
}

/** Open requests whose records include this authorization / receipt / bill. */
async function requestsFor(supabase, { authorizationId = null, receiptIds = [], apInvoiceIds = [] }) {
  const found = new Map();
  const add = (rows) => { for (const r of rows || []) if (requestOf(r) && !TERMINAL.includes(requestOf(r).state)) found.set(r.id, r); };
  const sel = 'id, title, status, owner_persona, community_id, subject_refs';
  if (authorizationId) { const { data, error } = await supabase.from('objectives').select(sel).eq('subject_refs->request->records->>authorization_id', authorizationId).limit(10); if (error) throw new Error(`requests by authorization: ${error.message}`); add(data); }
  for (const id of receiptIds.slice(0, 20)) { const { data, error } = await supabase.from('objectives').select(sel).contains('subject_refs', { request: { records: { receipt_ids: [id] } } }).limit(10); if (error) throw new Error(`requests by receipt: ${error.message}`); add(data); }
  for (const id of apInvoiceIds.slice(0, 20)) { const { data, error } = await supabase.from('objectives').select(sel).contains('subject_refs', { request: { records: { ap_invoice_ids: [id] } } }).limit(10); if (error) throw new Error(`requests by bill: ${error.message}`); add(data); }
  return [...found.values()];
}

// ---- verification: the work actually happened, read back from the records -------------------
const VERIFIERS = {
  async receipts(supabase, ids) {
    const { data, error } = await supabase.from('homeowner_check_receipts').select('id, status, check_number, amount_cents, journal_entry_id, property_id, properties(street_address)').in('id', ids);
    if (error) throw new Error(`receipts: ${error.message}`);
    const CR = require('../payments/check_receipts');
    const rows = data || [];
    const bad = rows.filter((r) => !CR.RECORDED.includes(r.status));
    let jes = [];
    const jeIds = rows.map((r) => r.journal_entry_id).filter(Boolean);
    if (jeIds.length) { const j = await supabase.from('journal_entries').select('id, reference, status').in('id', jeIds); if (j.error) throw new Error(`journal entries: ${j.error.message}`); jes = j.data || []; }
    const posted = (id) => jes.find((j) => j.id === id && j.status === 'posted');
    const unposted = rows.filter((r) => r.journal_entry_id && !posted(r.journal_entry_id));
    const ok = rows.length === ids.length && !bad.length && !unposted.length;
    // Recorded is not deposited: say which (the deposit is recorded when the bank confirms it).
    const dep = (r) => (['deposited', 'reconciled'].includes(r.status) ? 'deposited' : 'not deposited yet (the deposit is recorded when the bank confirms it)');
    return { ok, facts: rows.map((r) => `check #${r.check_number} for ${usd(r.amount_cents)} on ${(r.properties && r.properties.street_address) || 'the owner account'}: ${r.status}${posted(r.journal_entry_id) ? `, ${posted(r.journal_entry_id).reference}` : ''}; ${dep(r)}`), problem: ok ? null : [rows.length !== ids.length ? 'a receipt is missing' : null, bad.length ? `${bad.length} receipt(s) not recorded` : null, unposted.length ? 'a journal entry is not posted' : null].filter(Boolean).join('; ') };
  },
  async bills(supabase, ids) {
    const { data, error } = await supabase.from('ap_invoices').select('id, vendor_invoice_number, total_cents, amount_paid_cents, status, is_ach_autopay, vendors(name)').in('id', ids);
    if (error) throw new Error(`bills: ${error.message}`);
    const rows = data || [];
    const paid = rows.filter((r) => r.status === 'paid' && Number(r.amount_paid_cents) >= Number(r.total_cents));
    const ok = rows.length === ids.length && paid.length === rows.length;
    return { ok, facts: rows.map((r) => `${(r.vendors && r.vendors.name) || 'vendor'} bill ${r.vendor_invoice_number || ''} ${usd(r.total_cents)}: ${r.status}${r.is_ach_autopay ? ' (automatic draft)' : ''}, paid ${usd(r.amount_paid_cents || 0)}`), problem: ok ? null : `${rows.length - paid.length} bill(s) not yet paid in full` };
  },
};

// Teammate-owned completions that live in their own module (Ed 2026-11-28): a scanned closing packet is
// Reese's (lib/home_sales/closing_completion advance(supabase, documentId) -> { stage, done, blocked_reason,
// notice }, built on fix/closing-packets-complete). A request whose records carry closing_document_ids is
// verified by that function and its `notice` is the completion text to staff. Until the module exists the
// request stays blocked with that reason (never a false completion).
VERIFIERS.closings = async function closings(supabase, ids, deps = {}) {
  let CC = deps.closingCompletion || null;
  if (!CC) { try { CC = require('../home_sales/closing_completion'); } catch (_) { CC = null; } }
  if (!CC || typeof CC.advance !== 'function') return { ok: false, facts: [], problem: 'closing completion (lib/home_sales/closing_completion) is not deployed yet' };
  const outs = [];
  for (const id of ids) outs.push(await CC.advance(supabase, id));
  const ok = outs.every((o) => o && o.done);
  return { ok, facts: outs.map((o) => (o && o.notice) || `closing ${o && o.stage}`), problem: ok ? null : outs.filter((o) => !o || !o.done).map((o) => (o && o.blocked_reason) || 'closing not complete').join('; ') };
};

// Owner charges (Ed 2026-12-02, lib/team/kat_charge_requests): each asked charge is done only when its entry is posted
// and its owner-ledger row exists (or, for an ask the owner declined or the ledger already carried, it says so).
VERIFIERS.charges = async function charges(supabase, list) {
  const facts = []; const problems = [];
  for (const c of list || []) {
    const what = `${c.text || c.type} ${c.date}${c.amount_cents != null ? ` ${usd(c.amount_cents)}` : ''}`;
    if (c.status === 'already_on_ledger') { facts.push(`${what}: already on the owner ledger (row ${c.owner_row_id || 'on file'})`); continue; }
    if (c.status !== 'posted') { problems.push(`${what} is ${c.status || 'not done'}`); continue; }
    const je = c.journal_entry_id ? (await supabase.from('journal_entries').select('id, reference, status').eq('id', c.journal_entry_id).maybeSingle()).data : null;
    const row = c.owner_row_id ? (await supabase.from('homeowner_transactions').select('id, amount_cents').eq('id', c.owner_row_id).maybeSingle()).data : null;
    if (!je || je.status !== 'posted') { problems.push(`${what}: entry ${c.je_ref || c.journal_entry_id || '?'} is not posted`); continue; }
    if (!row) { problems.push(`${what}: the owner-ledger row is not found`); continue; }
    facts.push(`${what}: posted as ${je.reference} (run ${String(c.run_id || '').slice(0, 8)}), owner-ledger row ${row.id}`);
  }
  return { ok: !problems.length && facts.length > 0, facts, problem: problems.join('; ') || null };
};

async function verify(supabase, req, deps = {}) {
  const r = req.records || {};
  const parts = [];
  if ((r.charges || []).length) parts.push(await VERIFIERS.charges(supabase, r.charges));
  if ((r.closing_document_ids || []).length) parts.push(await VERIFIERS.closings(supabase, r.closing_document_ids, deps));
  if ((r.receipt_ids || []).length) parts.push(await VERIFIERS.receipts(supabase, r.receipt_ids));
  if ((r.ap_invoice_ids || []).length) parts.push(await VERIFIERS.bills(supabase, r.ap_invoice_ids));
  if (!parts.length) return { ok: false, facts: [], problem: 'no records are linked to this request to verify' };
  return { ok: parts.every((p) => p.ok), facts: parts.flatMap((p) => p.facts), problem: parts.map((p) => p.problem).filter(Boolean).join('; ') || null };
}

// ---- replies in the original thread ---------------------------------------------------------
/** PURE: the reply text for a state. */
function replyText(req, state, { facts = [], treatment = null, items = null, followup = 0 } = {}) {
  const first = require('../email/salutation').firstKnownName([req.requester && req.requester.name]) || 'there';
  const what = short(req.summary, 300);
  if (state === 'confirmed') return `Hi ${first},\n\nThis is done: ${what}.\n\n${facts.map((f) => `- ${f}`).join('\n')}${treatment ? `\n\n${treatment}` : ''}\n\nI checked it in the records after it was carried out.`;
  if (state === 'blocked') { const b = req.blocker || {}; return `Hi ${first},\n\nAn update on ${what}: it is not finished yet.\n\nWhat is outstanding: ${b.what || 'part of the request'}.\nWhy: ${b.why || 'see below'}.\nWhat is needed: ${b.needs || 'a decision from the team'}.\n\nI am keeping it open and will reply here when it is complete.`; }
  if (state === 'cannot_complete') { const b = req.blocker || {}; return `Hi ${first},\n\nI could not complete ${what}.\n\nWhat is outstanding: ${b.what || 'the request'}.\nWhy: ${b.why || 'see below'}.\nWhat would resolve it: ${b.needs || 'a person on the team'}.`; }
  if (state === 'waiting_on_sender') {
    // The ask: specific about each item, why it is needed, and what happens when it arrives. Only `items`
    // (the newly asked ones) are listed, so a resumed request never repeats an item already asked.
    // Short and human (Ed 2026-11-28): name the item and why, never quote the request back at the sender.
    const its = items || ((req.asked && req.asked.items) || []);
    if (!its.length) return null;
    const topic = topicOf(req);
    const close = 'Once you reply here I will finish it and confirm in this thread.';
    if (its.length === 1) return `Hi ${first},\n\n${askLine(its[0], topic)}\n\n${close}`;
    return `Hi ${first},\n\nA couple of things on ${topic} before I can finish it:\n\n${its.map((i) => `- ${isQuestion(i.item) ? sentence(i.item) : clean(i.item)}${i.why ? ` (${clean(i.why)})` : ''}`).join('\n')}\n\n${close}`;
  }
  if (state === 'followup') {
    const a = req.asked || {};
    const its = (a.items || []).filter((i) => !i.received);
    if (!its.length) return null;
    const when = a.asked_at ? new Date(a.asked_at).toLocaleDateString('en-US', { timeZone: 'America/Chicago', month: 'long', day: 'numeric' }) : 'earlier';
    return `Hi ${first},\n\nFollowing up on my note of ${when} about ${what}. I still need:\n\n${its.map((i) => `- ${clean(i.item)}`).join('\n')}\n\nAs soon as ${its.length === 1 ? 'it arrives' : 'they arrive'} in this thread I will finish it.${followup >= 2 ? ' If someone else should send it, just tell me who and I will ask them directly.' : ''}`;
  }
  return null;
}
const clean = (t) => short(String(t || '').replace(/[.\s]+$/, ''), 300);
const isQuestion = (t) => /\?\s*$/.test(String(t || ''));
const sentence = (t) => { const c = clean(t); return c ? `${c.charAt(0).toUpperCase()}${c.slice(1)}${/[.?!]$/.test(c) ? '' : '.'}` : ''; };
/** PURE: what the request is about, in a few words ("100 Example Creek Ln, Example Estates"), from its topic or subject. */
function topicOf(req) {
  const raw = (req && (req.topic || (req.thread && req.thread.subject))) || String((req && req.summary) || '').split(':')[0];
  const t = short(String(raw || '').replace(/^\s*(?:re|fw|fwd)\s*:\s*/i, '').replace(/\s*\|\s*/g, ', ').replace(/[,\s]+$/, ''), 120);
  return t || 'your request';
}
/** PURE: one ask as a sentence or two: a question is asked as itself (its reason first); a thing is asked for, with why. */
function askLine(i, topic) {
  if (isQuestion(i.item)) return `Quick question on ${topic}. ${i.why ? `${sentence(i.why)} ` : ''}${sentence(i.item)}`;
  return `To finish ${topic} I need ${clean(i.item)}${i.why ? `, because ${clean(i.why).replace(/^because\s+/i, '')}` : ''}. Could you send it?`;
}

/**
 * Send the reply for the request's current state in its original thread, as its teammate. Claimed
 * once per objective + state + transition count (auto_reply's unique receipt key). deps.send for tests.
 */
async function notify(supabase, objective, { facts = [], treatment = null, deps = {} } = {}) {
  const req = requestOf(objective);
  if (!req || !req.thread || !req.thread.internet_message_id) return { sent: false, reason: 'no original thread on the request' };
  const text = replyText(req, req.state, { facts, treatment });
  if (!text) return { sent: false, reason: `no reply for state ${req.state}` };
  const recipients = [req.requester && req.requester.email, ...(req.cc || [])].filter(Boolean);
  if (!recipients.length || !recipients.every((a) => INTERNAL.test(a))) {
    await event(supabase, objective.id, objective.owner_persona || 'system', 'note', `Reply for ${req.state} needs a person to send (the requester is not internal): ${short(text, 600)}`);
    return { sent: false, reason: 'external requester: the reply waits for a person' };
  }
  const persona = objective.owner_persona || req.owner;
  // The internal-send gate's roster of teammates that never send automatically applies here too.
  if (require('../amanda/internal_replies').NEVER_SENDS.includes(String(persona || '').toLowerCase())) {
    await event(supabase, objective.id, persona || 'system', 'note', `Reply for ${req.state} needs a person to send (${persona} keeps its own send rules): ${short(text, 600)}`);
    return { sent: false, reason: `${persona} keeps its own send rules` };
  }
  const suffix = `request:${objective.id}:${req.state}:${(req.history || []).length}`;
  const { data: inbound, error } = await supabase.from('email_messages').select('id, mailbox, internet_message_id, conversation_id, subject, sender_email, sender_name, graph_id').eq('internet_message_id', req.thread.internet_message_id).eq('direction', 'inbound').limit(1);
  if (error || !(inbound || [])[0]) return { sent: false, reason: `original message not found${error ? `: ${error.message}` : ''}` };
  const send = deps.send || (async (args) => {
    const gs = require('../email/graph_send');
    const ar = require('../amanda/auto_reply').createAutoReply({ supabase, mailbox: gs.personaMailbox ? gs.personaMailbox(persona) || req.thread.mailbox : req.thread.mailbox, persona, replyAll: (req.cc || []).length > 0, buildEmail: (t, c) => require('../email/persona_signature').buildPersonaEmail(persona, t, c, '') });
    return ar.execute(args);
  });
  const result = await send({ inbound: inbound[0], draft: { body: text, persona }, decision: { class: 'EXECUTE', reasons: [], policy_version: 'work_request_reply.v1', standing_authority: 'Ed 2026-11-28 work requests owned through completion' }, contract: { objective: { id: objective.id } }, communityName: null, claimSuffix: suffix });
  const sent = !!result && !result.skipped;
  await event(supabase, objective.id, persona, sent ? 'message_out' : 'note', sent ? `Replied in the original thread (${req.state}).` : `Reply for ${req.state} not sent (${result && result.skipped}).`);
  return { sent, result };
}

// ---- the event hooks ------------------------------------------------------------------------
async function complete(supabase, objective, { treatment = null, deps = {} } = {}) {
  const req = requestOf(objective);
  const v = await verify(supabase, req, deps);
  if (!v.ok) {
    const t = await transition(supabase, objective.id, 'blocked', { blocker: { what: 'confirming the result in the records', why: v.problem || 'the records do not show it done yet', needs: 'the result to appear in the records (it is re-checked when it does)' }, detail: v.problem });
    if (t.ok && !t.unchanged) await notify(supabase, t.objective, { deps });
    return { ok: false, state: 'blocked', problem: v.problem };
  }
  const t1 = await transition(supabase, objective.id, 'verified', { detail: v.facts.join('; ') });
  if (!t1.ok) return { ok: false, error: t1.error };
  const t2 = await transition(supabase, objective.id, 'confirmed', { from: 'verified', detail: 'completion confirmed to the requester' });
  if (!t2.ok) return { ok: false, error: t2.error };   // someone else confirmed it: no second reply
  const n = await notify(supabase, t2.objective, { facts: v.facts, treatment: treatment || (req.records && req.records.treatment) || null, deps });
  return { ok: true, state: 'confirmed', sent: n.sent };
}

/** Owner Authorization Service executor hook: the authorization ran; advance, verify, confirm. Never throws. */
async function onAuthorizationExecuted(supabase, authorization, out, deps = {}) {
  try {
    if (!supabase || !authorization) return { handled: 0 };
    const receiptIds = (authorization.items || []).map((i) => i.receipt_id).filter(Boolean);
    const reqs = await requestsFor(supabase, { authorizationId: authorization.id, receiptIds });
    const results = [];
    for (const o of reqs) {
      const ok = out && out.ok !== false;
      const t = await transition(supabase, o.id, ok ? 'executed' : 'blocked', ok ? { records: { authorization_id: authorization.id }, detail: `authorization ${String(authorization.id).slice(0, 8)} executed` } : { blocker: { what: 'carrying out the authorized work', why: (out && out.summary) || 'the execution failed', needs: 'the failure fixed and the work re-run' } });
      if (!t.ok) { results.push({ objective_id: o.id, error: t.error }); continue; }
      if (!ok) { await notify(supabase, t.objective, { deps }); results.push({ objective_id: o.id, state: 'blocked' }); continue; }
      results.push({ objective_id: o.id, ...(await complete(supabase, t.objective, { deps })) });
    }
    return { handled: results.length, results };
  } catch (e) { console.warn('[work_requests] authorization hook failed', e.message); return { handled: 0, error: e.message }; }
}

/** Payables hook: a payment was recorded against these bills (e.g. an autopay draft matched as it cleared). Never throws. */
async function onPaymentRecorded(supabase, { invoiceIds = [] } = {}, deps = {}) {
  try {
    if (!supabase || !invoiceIds.length) return { handled: 0 };
    const reqs = await requestsFor(supabase, { apInvoiceIds: invoiceIds });
    const results = [];
    for (const o of reqs) {
      const req = requestOf(o);
      const t = req.state === 'executed' ? { ok: true, objective: o } : await transition(supabase, o.id, 'executed', { detail: 'payment recorded against the bill' });
      if (!t.ok) { results.push({ objective_id: o.id, error: t.error }); continue; }
      results.push({ objective_id: o.id, ...(await complete(supabase, t.objective, { deps })) });
    }
    return { handled: results.length, results };
  } catch (e) { console.warn('[work_requests] payment hook failed', e.message); return { handled: 0, error: e.message }; }
}

/**
 * Bank activity hook: a statement was imported. Requests waiting on a bank clearing (an automatic-draft
 * bill set up and waiting, state 'prepared') whose bill now has a matching bank debit get the recording
 * requested through the Owner Authorization Service (lib/authorization/ap_autodrafts). Never throws.
 */
async function onBankActivityImported(supabase, { communityId = null } = {}, deps = {}) {
  try {
    if (!supabase) return { handled: 0 };
    let q = supabase.from('objectives').select('id, title, status, owner_persona, community_id, subject_refs').eq('subject_refs->request->>state', 'prepared');
    if (communityId) q = q.eq('community_id', communityId);
    const { data, error } = await q.limit(50);
    if (error) throw new Error(error.message);
    const AD = require('../authorization/ap_autodrafts');
    const results = [];
    for (const o of data || []) {
      const req = requestOf(o);
      const ids = (req && req.records && req.records.ap_invoice_ids) || [];
      if (!ids.length) continue;
      const { data: bills, error: be } = await supabase.from('ap_invoices').select('*').in('id', ids);
      if (be) { results.push({ objective_id: o.id, error: be.message }); continue; }
      if ((bills || []).every((b) => b.status === 'paid')) { results.push({ objective_id: o.id, ...(await onPaymentRecorded(supabase, { invoiceIds: ids }, deps)) }); continue; }
      const items = [];
      for (const b of bills || []) { if (b.status === 'paid') continue; const lines = await AD.clearingLines(supabase, b); if (lines.length === 1) items.push({ invoice_id: b.id, bank_transaction_id: lines[0].id }); }
      if (!items.length) { results.push({ objective_id: o.id, waiting: 'no clearing bank line yet' }); continue; }
      // Standing authority first (migration 596): Emma records a cleared draft herself; only an escalation goes to Ed.
      let escalation = null;
      if (!deps.requestAutodraft) {
        try {
          const sa = await require('../authorization/standing').authorize({ supabase, persona: 'emma', action_class: 'ap_autodraft_record', items, evidence: { explanation: `Automatic draft cleared the bank for ${short(req.summary, 200)}`, source: 'bank statement' } });
          if (sa.decision === 'execute') { results.push({ objective_id: o.id, ...(await onPaymentRecorded(supabase, { invoiceIds: ids }, deps)), standing_authority: true }); continue; }
          if (sa.decision === 'review') { results.push({ objective_id: o.id, review: sa.review && sa.review.objective_id }); continue; }
          if (sa.decision === 'escalate') escalation = sa.escalation;
        } catch (e) { console.warn('[work_requests] standing authority check failed; using the request path', e.message); }
      }
      try {
        const req2 = deps.requestAutodraft || (async (its) => { const g = require('../email/graph_send'); const OA = require('../onboarding/owner_authorization'); const rpc = async (n, a) => { const { data: d, error: e } = await supabase.rpc(n, a); if (e) throw new Error(`${n}: ${e.message}`); return d; };
          return AD.requestAuthorization({ supabase, rpc, items: its, ownerEmail: g.ED_MAILBOX, fromMailbox: g.TESSA_MAILBOX, summary: `Automatic draft(s) cleared the bank; recording requested by Emma for ${short(req.summary, 200)}`, send: (m) => OA.graphSendTracked(g, m), escalation }); });
        const a = await req2(items);
        await linkRecords(supabase, o.id, { authorization_id: a.id });
        const t = await transition(supabase, o.id, 'awaiting_authorization', { records: { authorization_id: a.id }, detail: `the draft cleared the bank; recording requested (authorization ${String(a.id).slice(0, 8)})` });
        results.push({ objective_id: o.id, state: t.ok ? 'awaiting_authorization' : t.error, authorization_id: a.id });
      } catch (e) {
        const noPath = /owner_authorization_request_ap_autodrafts|function .* does not exist|PGRST202/i.test(String(e.message));
        const t = await transition(supabase, o.id, 'blocked', { blocker: noPath ? { what: 'recording the cleared automatic draft as paid', why: 'that is the staff "Record autodraft" step in Payables, and the owner-authorization path for it (migration 590) is not applied yet', needs: 'a signed-in staff member to record the autodraft on the bill in Payables (or Ed to apply migration 590)' } : { what: 'recording the cleared automatic draft', why: e.message, needs: 'the problem fixed' } });
        if (t.ok && !t.unchanged) await notify(supabase, t.objective, { deps });
        results.push({ objective_id: o.id, state: 'blocked', error: e.message });
      }
    }
    return { handled: results.length, results };
  } catch (e) { console.warn('[work_requests] bank activity hook failed', e.message); return { handled: 0, error: e.message }; }
}

/**
 * Adopt an already-open piece of work (prepared before this module existed) as a tracked request
 * on its original email, linked to its authorization / receipts / bills, so completion fires on the
 * event. dryRun: say what would be linked.
 */
async function adopt(supabase, { inboundMessageId, owner, summary, records = {}, state = 'awaiting_authorization', treatment = null, objectiveId = null, dryRun = false }) {
  const { data: m, error } = await supabase.from('email_messages').select('id, mailbox, graph_id, internet_message_id, conversation_id, subject, sender_email, sender_name, community_id').eq('id', inboundMessageId).maybeSingle();
  if (error || !m) return { ok: false, error: error ? error.message : 'message not found' };
  const cc = await require('./inbox_answer').ccRecipients(m);   // to + cc from the message itself, internal only
  if (dryRun) return { ok: true, dry_run: true, would: { owner, objective: objectiveId || 'new', thread: m.internet_message_id ? 'original thread found' : 'NO thread id', requester: m.sender_email, cc, records, state } };
  // An objective the teammate already opened for this work carries the request (no second objective).
  if (objectiveId) {
    const { data: ex, error: xe } = await supabase.from('objectives').select('id, subject_refs').eq('id', objectiveId).maybeSingle();
    if (xe || !ex) return { ok: false, error: xe ? xe.message : 'objective not found' };
    if (!requestOf(ex)) {
      const request = { state: 'received', owner, requester: { email: m.sender_email, name: m.sender_name, kind: 'staff' }, cc: cc.filter((x) => INTERNAL.test(x)), channel: 'email', summary: short(summary || m.subject, 600), thread: { mailbox: m.mailbox, inbound_id: m.id, internet_message_id: m.internet_message_id, conversation_id: m.conversation_id, subject: m.subject }, records: { ...records, ...(treatment ? { treatment } : {}) }, blocker: null, history: [{ state: 'received', at: new Date().toISOString(), detail: 'adopted' }], notified: {} };
      const up = await supabase.from('objectives').update({ subject_refs: { ...(ex.subject_refs || {}), request }, owner_persona: owner, accountable_persona: 'amanda', updated_at: new Date().toISOString() }).eq('id', ex.id);
      if (up.error) return { ok: false, error: up.error.message };
    }
    await linkRecords(supabase, ex.id, { ...records, ...(treatment ? { treatment } : {}) });
    const steps0 = { prepared: ['prepared'], awaiting_authorization: ['prepared', 'awaiting_authorization'], executed: ['prepared', 'awaiting_authorization', 'executed'] }[state] || [];
    for (const st of steps0) { const t = await transition(supabase, ex.id, st, { detail: 'adopted existing work' }); if (!t.ok && !/cannot go from/.test(t.error)) return { ok: false, error: t.error, objective_id: ex.id }; }
    return { ok: true, objective_id: ex.id, adopted: true };
  }
  const o = await openRequest(supabase, { owner, requester: { email: m.sender_email, name: m.sender_name, kind: 'staff' }, cc, thread: m, community: m.community_id ? { id: m.community_id } : null, summary: summary || m.subject, records: { ...records, treatment } });
  if (o.error) return { ok: false, error: o.error };
  await linkRecords(supabase, o.objective.id, { ...records, ...(treatment ? { treatment } : {}) });
  const steps = { prepared: ['prepared'], awaiting_authorization: ['prepared', 'awaiting_authorization'], executed: ['prepared', 'awaiting_authorization', 'executed'] }[state] || [];
  for (const s of steps) { const t = await transition(supabase, o.objective.id, s, { detail: 'adopted existing work' }); if (!t.ok && !/cannot go from/.test(t.error)) return { ok: false, error: t.error, objective_id: o.objective.id }; }
  return { ok: true, objective_id: o.objective.id };
}

// ---- waiting on the sender (Ed 2026-11-28) ---------------------------------------------------
const BD = require('./business_days');
const STOP = new Set(['the', 'a', 'an', 'of', 'for', 'to', 'and', 'or', 'on', 'in', 'it', 'its', 'this', 'that', 'your', 'my', 'our', 'their', 'with', 'from', 'please', 'copy', 'needed', 'need', 'missing', 'information', 'info']);
const words = (t) => [...new Set(String(t || '').toLowerCase().replace(/[^a-z0-9$ ]+/g, ' ').split(/\s+/).filter((w) => w.length > 1 && !STOP.has(w)).map((w) => w.replace(/s$/, '')))];

/** PURE: are two asked-for items the same thing ("the check image" ~ "a scan of the check")? */
function sameItem(a, b) {
  const A = words(a); const B = words(b);
  if (!A.length || !B.length) return false;
  const inter = A.filter((w) => B.includes(w)).length;
  const syn = (x) => (['image', 'scan', 'photo', 'picture', 'pdf'].includes(x) ? 'image' : x);
  const As = new Set(A.map(syn)); const Bs = new Set(B.map(syn));
  const interS = [...As].filter((w) => Bs.has(w)).length;
  return Math.max(inter, interS) / Math.min(As.size, Bs.size) >= 0.6;
}
/** PURE: the items in `missing` not already asked (asked = request.asked). */
function newItems(missing, asked) {
  const prior = ((asked && asked.items) || []).map((i) => i.item);
  return (missing || []).filter((m) => m && m.item && !prior.some((p) => sameItem(p, m.item)));
}

/** PURE: when the next follow-up is due for this ask (null when no more are owed). */
function followupDue(asked) {
  if (!asked || !asked.asked_at) return null;
  const n = Number(asked.followups || 0);
  if (n >= FOLLOWUP_BUSINESS_DAYS.length) return null;
  return BD.addBusinessDays(n === 0 ? asked.asked_at : (asked.last_followup_at || asked.asked_at), FOLLOWUP_BUSINESS_DAYS[n]);
}
function waitingAction(req, asked) {
  return short(`Waiting on ${(req.requester && (req.requester.name || req.requester.email)) || 'the sender'}: ${((asked && asked.items) || []).map((i) => i.item).join('; ') || 'the missing information'}`, 500);
}
/** PURE: the asked block for a new ask (prior: the request's earlier asked block, kept and extended). */
function askedBlock(items, { messageId = null, watch = null, now = new Date().toISOString(), prior = null } = {}) {
  const fresh = (items || []).map((i) => ({ item: short(i.item, 200), why: short(i.why || '', 300), asked_at: now }));
  return { items: [...((prior && prior.items) || []), ...fresh].slice(-12), asked_at: now, message_id: messageId, followups: 0, last_followup_at: null, watch: watch || (prior && prior.watch) || null };
}

// Addresses: "100 Example Creek Lane" in free text, compared on the canonical form (entity_resolution).
const SUFFIX = 'lane|ln|drive|dr|street|st|court|ct|road|rd|way|circle|cir|trail|trl|boulevard|blvd|avenue|ave|place|pl|parkway|pkwy|loop|bend|cove|cv|path|run|ridge|hollow|terrace|ter|crossing|xing|point|pt|glen|meadow|meadows|landing|grove|hill|hills|park|row|square|sq|view|vista|walk';
const ADDR_RE = new RegExp(`\\b\\d{2,6}\\s+(?:[nsew]\\.?\\s+)?[a-z][a-z'.]*(?:\\s+[a-z][a-z'.]*){0,3}?\\s+(?:${SUFFIX})\\b\\.?`, 'gi');
/** PURE: the canonical street addresses mentioned in a text. */
// A street name can itself end in a suffix word ("Heron Bend Lane", "Quail Run Drive"): the shortest match
// stops at "Bend", so a suffix word right after the match belongs to the same address.
const TRAILING_SUFFIX = new RegExp(`^\\s+(?:${SUFFIX})\\b\\.?`, 'i');
function addressesIn(text) {
  const { normalizeAddress } = require('../entity_resolution');
  const s = String(text || ''); const out = [];
  for (const m of s.matchAll(ADDR_RE)) {
    let a = m[0]; let end = m.index + a.length;
    for (let i = 0; i < 2; i++) { const t = s.slice(end).match(TRAILING_SUFFIX); if (!t) break; a += t[0]; end += t[0].length; }
    out.push(a);
  }
  return [...new Set(out.map((a) => normalizeAddress(a).canonical).filter(Boolean))];
}
/** PURE: does `text` mention this street address? */
function addressMentioned(text, streetAddress) {
  const c = require('../entity_resolution').normalizeAddress(streetAddress).canonical;
  return !!c && addressesIn(text).includes(c);
}

// Bill numbers in free text ("INV-RS-BK-1180", "#10697"): tokens with a digit, never an amount or a date.
/** PURE: the candidate bill numbers a text names (at most 8). */
function billNumbersIn(text) {
  const WT = require('./work_tools');
  const out = [];
  for (const m of String(text || '').matchAll(/(^|[^\w$.\/-])#?([A-Za-z0-9]+(?:[-\/][A-Za-z0-9]+)*)/g)) {
    const tok = m[2];
    if (!/\d/.test(tok) || /^\d{1,2}\/\d{1,2}(?:\/\d{2,4})?$/.test(tok) || /^\d{4}-\d{2}-\d{2}$/.test(tok)) continue;
    if (WT.billNo(tok).length < 3 || out.some((x) => WT.billNo(x) === WT.billNo(tok))) continue;
    out.push(tok);
    if (out.length >= 8) break;
  }
  return out;
}
/** The association's bills that the text names by INVOICE number (an account number names every month's bill, so it never counts here). */
async function billsReferenced(supabase, communityId, text) {
  const WT = require('./work_tools');
  const found = [];
  for (const n of billNumbersIn(text)) {
    for (const b of await WT.billsByNumber(supabase, communityId, n)) {
      if (b.matched_on !== 'invoice_number' || found.some((x) => x.invoice_id === b.id)) continue;
      found.push({ invoice_id: b.id, invoice_number: b.vendor_invoice_number, key: WT.billNo(b.vendor_invoice_number), vendor: b.vendors && b.vendors.name, total_cents: b.total_cents, status: b.status, voided_reason: b.voided_reason || null, due_date: b.due_date || null });
    }
  }
  return found;
}
/** PURE: the found bill an asked-for item names by its number, or null. */
function billNamedIn(text, bills) {
  if (!(bills || []).length) return null;
  const WT = require('./work_tools');
  const keys = billNumbersIn(text).map(WT.billNo);
  return bills.find((b) => keys.includes(b.key)) || null;
}

// Guards on what the engine asks for (Ed 2026-11-28: ask only for what is truly absent).
const KIND_RE = {
  document: /\b(attach\w*|scan\w*|image|photo\w*|picture|copy|pdf|document|file|invoice|statement|front|back)\b/i,
  check_document: /\b(check|cheque)\b/i,
  amount: /\b(amount|how much|total|dollar\w*|price|cost)\b/i,
  property: /\b(address|property|lot|account number|owner|homeowner|association|community)\b/i,
};
const UNREADABLE = /\b(unreadable|illegible|blurr?y|blurred|cut off|cropped|incomplete|partial|missing (?:a |the )?(?:page|back|front)|only the (?:front|back)|both sides|wrong (?:file|document|check)|corrupt\w*|cannot be opened|could not (?:be )?open\w*|password|does not match|doesn'?t match|differ\w*|disagree\w*)\b/i;
const AMBIGUOUS = /\b(which|more than one|several|multiple|ambiguous|two (?:owners|properties|accounts)|no match|not match\w*|differ\w*|conflict\w*)\b/i;
const MONEY = /\$\s?\d[\d,]*(?:\.\d{2})?/g;
const CHECK_DATE = /\b(?:date|dated)\b/i;
const ACCOUNTISH = /\b(?:address|property|lot|account|owner|homeowner)\b/i;
const CONFIRM_IDENTIFIED = /\b(?:confirm\w*|verif\w*)\b[^?]{0,160}\b(?:is|are|as)\s+(?:the\s+)?(?:correct|right|intended)\b|\bconfirmation that\b/i;
const SAME_ITEM = /\b(?:(?:the )?same (?:item|payment|check|money order|instrument|deposit)|duplicates? of|(?:a |the )?duplicate (?:payment|check|money order|item)|already (?:counted|included|recorded) (?:as|in) (?:the )?other)\b/i;
const CHECKISH = /\b(check|cheque|money order|payment|deposit|receipt|instrument)\b/i;
const OTHER_DATE = /\b(due|closing|settlement|meeting|hearing|deadline|move-?in|move-?out|lease|sale|transfer|inspection|service|invoice)\b/i;
/**
 * PURE: keep only the missing items that are truly absent.
 *   text         the message and the conversation so far (and the request summary)
 *   attachments  how many attachments the engine was shown (this message and earlier ones in the thread)
 *   corpus       what the engine's tools returned (JSON text)
 *   found        findInRecords(...) { receipts:[], scans:[] }
 *   resolvedProperty  the one property an address with no association resolved to (find_property)
 * -> { kept: [{item, why}], dropped: [{item, why, reason}] }
 */
function guardMissing(missing, { text = '', attachments = 0, corpus = '', found = {}, resolvedProperty = null } = {}) {
  const kept = []; const dropped = [];
  const t = String(text || ''); const cp = String(corpus || '');
  for (const m of missing || []) {
    if (!m || !String(m.item || '').trim()) continue;
    const blob = `${m.item} ${m.why || ''}`;
    const problem = UNREADABLE.test(blob);
    let reason = null;
    // A bill the item names by its invoice number is already in Payables (any status, voided included): its vendor,
    // amount and status come from the record, never from the requester (Ed 2026-12-01).
    // A missing TOOL or executor ("who will execute the manual charge posting") is never missing information: it
    // is the teammate's capability gap, kept as her own blocker and raised as an engineering item (Ed 2026-12-01,
    // lib/team/capability_gaps). Never asked of the requester.
    if (require('./capability_gaps').isCapabilityItem(m)) { dropped.push({ item: m.item, why: m.why || '', reason: 'capability_gap: a missing tool or executor is the teammate\'s own blocker, never a question for staff', capability: true }); continue; }
    const bill = billNamedIn(blob, found.bills);
    if (bill) reason = `the bill is in Payables: ${bill.vendor || 'vendor'} invoice ${bill.invoice_number}, ${usd(bill.total_cents)}, ${bill.status}`;
    // A check or money-order date that cannot be read is never asked for: the check is recorded as of the
    // day it was received, which is its posting date in any case (Ed 2026-11-28).
    if (!reason && CHECK_DATE.test(m.item) && !OTHER_DATE.test(blob) && CHECKISH.test(blob) && !KIND_RE.amount.test(m.item)) reason = 'an unreadable check date is recorded as the received date (the posting date); it is never asked for';
    // "Is this the same item as ...?" is Check Receipts' duplicate control to decide (same image, same
    // serial), never a question for the sender: distinct serials are distinct payments (Ed 2026-11-28).
    // "Confirm that account X / <address> is the correct account" when the records already identified it: that
    // is resolved in Check Receipts with the evidence (confirmMatch), never asked of a person.
    if (!reason && CONFIRM_IDENTIFIED.test(m.item) && ACCOUNTISH.test(m.item) && !/\b(which|conflict\w*|two|more than one|differ\w*)\b/i.test(blob)
      && (resolvedProperty || /"property_id"\s*:\s*"[0-9a-f-]{36}"/i.test(cp) || ((found.receipts || []).some((x) => x.property_id)) || addressesIn(m.item).length)) reason = 'the account is already identified from the evidence; it is confirmed in Check Receipts, never asked of a person';
    if (!reason && SAME_ITEM.test(blob)) reason = 'whether two checks or money orders are the same item is decided by Check Receipts (same image or same serial); distinct serials are distinct payments';
    if (!reason && KIND_RE.document.test(m.item) && !problem && attachments > 0) reason = 'an attachment was provided and nothing says it is unreadable';
    if (!reason && KIND_RE.check_document.test(m.item) && !problem && ((found.receipts || []).length || /"receipt_id"\s*:\s*"[0-9a-f-]{8,}/i.test(cp))) reason = 'the check is already in Check Receipts';
    if (!reason && KIND_RE.document.test(m.item) && !problem && (found.scans || []).length) reason = 'it is already in Mail Scan';
    if (!reason && KIND_RE.amount.test(m.item) && !problem && !AMBIGUOUS.test(blob)) {
      const subject = words(m.item).filter((w) => !['amount', 'much', 'total', 'dollar', 'how', 'price', 'cost', 'exact', 'is', 'was'].includes(w));
      const lc = t.toLowerCase();
      let hit = false; let mm; MONEY.lastIndex = 0;
      while (!hit && (mm = MONEY.exec(lc))) { const win = lc.slice(Math.max(0, mm.index - 80), mm.index + 80); hit = !subject.length || subject.some((w) => win.includes(w)); }
      if (!hit && KIND_RE.check_document.test(m.item) && (found.receipts || []).some((r) => r.amount_cents)) hit = true;
      if (hit) reason = 'the amount is in the message, the thread or the records';
    }
    if (!reason && resolvedProperty && KIND_RE.property.test(m.item) && !KIND_RE.amount.test(m.item)) reason = `the address resolves to one property (${resolvedProperty.community || 'its association'})`;
    if (!reason && KIND_RE.property.test(m.item) && !KIND_RE.amount.test(m.item) && !AMBIGUOUS.test(blob) && (addressesIn(t).length || /"property_id"\s*:\s*"[0-9a-f-]{36}"/i.test(cp))) reason = 'the property is identified in the message or the records';
    (reason ? dropped : kept).push(reason ? { item: m.item, why: m.why || '', reason } : { item: short(m.item, 200), why: short(m.why || '', 300) });
  }
  return { kept, dropped };
}

/**
 * Before asking the sender: is it already in trustEd? Check Receipts (checks scanned in the last 60 days for
 * a property the request mentions) and Mail Scan (scanned mail in the last 30 days naming it). Bounded.
 * -> { receipts: [...], scans: [...], addresses, error? }   (a failed read is reported, never "nothing there")
 */
async function findInRecords(supabase, { communityId = null, text = '', numbersText = '', now = Date.now() } = {}) {
  const addrs = addressesIn(text);
  const out = { receipts: [], scans: [], bills: [], addresses: addrs };
  // Payables: the bills the asked-for items name by invoice number (Ed 2026-12-01).
  if (communityId && numbersText) { try { out.bills = await billsReferenced(supabase, communityId, numbersText); } catch (e) { out.error = `payables: ${e.message}`; } }
  if (!communityId || !addrs.length) return out;
  const since = (d) => new Date(now - d * 864e5).toISOString();
  const r = await supabase.from('homeowner_check_receipts').select('id, status, check_number, amount_cents, check_date, received_date, property_id, created_at, properties(street_address)').eq('community_id', communityId).gte('created_at', since(60)).limit(500);
  if (r.error) out.error = [out.error, `check receipts: ${r.error.message}`].filter(Boolean).join('; ');
  else out.receipts = (r.data || []).filter((x) => x.status !== 'voided' && x.properties && addrs.includes(require('../entity_resolution').normalizeAddress(x.properties.street_address).canonical)).slice(0, 10);
  const d = await supabase.from('library_documents').select('id, title, uploaded_at, extraction_notes').eq('category', 'scanned_mail').eq('community_id', communityId).gte('uploaded_at', since(30)).limit(500);
  if (d.error) out.error = [out.error, `mail scan: ${d.error.message}`].filter(Boolean).join('; ');
  else out.scans = (d.data || []).filter((x) => addressesIn(`${x.title || ''} ${String(x.extraction_notes || '').slice(0, 4000)}`).some((a) => addrs.includes(a))).map((x) => ({ id: x.id, title: x.title, uploaded_at: x.uploaded_at })).slice(0, 10);
  return out;
}
/** PURE: the found records as lines for the engine and the send check. */
function foundText(found) {
  const lines = [];
  for (const r of (found && found.receipts) || []) lines.push(`Check Receipts: check #${r.check_number || '?'} for ${r.amount_cents ? usd(r.amount_cents) : 'an unread amount'} on ${(r.properties && r.properties.street_address) || 'the account'}, status ${r.status}, scanned ${String(r.created_at || '').slice(0, 10)} (receipt_id ${r.id})`);
  for (const b of (found && found.bills) || []) lines.push(`Payables: ${b.vendor || 'vendor'} invoice ${b.invoice_number}, ${usd(b.total_cents)}, status ${b.status}${b.status === 'voided' && b.voided_reason ? ` (voided: ${short(b.voided_reason, 120)})` : ''}, due ${b.due_date || 'n/a'} (invoice_id ${b.invoice_id})`);
  for (const s of (found && found.scans) || []) lines.push(`Mail Scan: "${s.title}" filed ${String(s.uploaded_at || '').slice(0, 10)} (document ${s.id})`);
  return lines.join('\n');
}

const SEL = 'id, title, status, owner_persona, community_id, created_at, updated_at, last_activity_at, next_action_due, subject_refs';
/** The open waiting_on_sender request this inbound message answers (same conversation, from the requester or a cc'd internal person, to the owner's mailbox), or null. */
async function waitingRequestFor(supabase, email) {
  if (!supabase || !email || !email.conversation_id || email.direction === 'outbound') return null;
  const from = String(email.sender_email || '').trim().toLowerCase();
  if (!INTERNAL.test(from)) return null;
  if (require('../amanda/internal_replies').AUTO_SUBJECT.test(String(email.subject || '').trim())) return null;   // an out-of-office never resumes work
  const { data, error } = await supabase.from('objectives').select(SEL).eq('subject_refs->request->>state', 'waiting_on_sender').eq('subject_refs->request->thread->>conversation_id', email.conversation_id).limit(5);
  if (error) { console.warn('[work_requests] waiting lookup failed', JSON.stringify({ conversation_id: email.conversation_id, error: error.message })); return null; }
  for (const o of data || []) {
    const r = requestOf(o);
    if (!r || !r.thread) continue;
    if (r.thread.inbound_id && email.id && r.thread.inbound_id === email.id) continue;   // the original message itself
    if (email.mailbox && r.thread.mailbox && String(email.mailbox).toLowerCase() !== String(r.thread.mailbox).toLowerCase()) continue;
    const who = [r.requester && r.requester.email, ...(r.cc || [])].map((a) => String(a || '').toLowerCase());
    if (who.includes(from)) return o;
  }
  return null;
}

/**
 * The OPEN request this message belongs to, for its owner teammate (Ed 2026-12-03: "every assignment must have an owner,
 * execution, follow-up, a verified result and closure"): the request whose thread IS this message (a hand-off, keyed
 * request:<owner>:<internet message id>), or an open request in the same conversation in the owner's mailbox. Any
 * non-terminal state. -> { objective, original } | null. Such mail always goes to the owner's working engine as work.
 */
async function openRequestForEmail(supabase, email, owner) {
  if (!supabase || !email || !owner || email.direction === 'outbound') return null;
  if (require('../amanda/internal_replies').AUTO_SUBJECT.test(String(email.subject || '').trim())) return null;
  const live = (o) => { const r = requestOf(o); return r && !TERMINAL.includes(r.state) && o.owner_persona === owner ? o : null; };
  if (email.internet_message_id) {
    const { data, error } = await supabase.from('objectives').select(SEL).eq('subject_key', `request:${owner}:${email.internet_message_id}`).limit(1);
    if (error) console.warn('[work_requests] open-request lookup failed', JSON.stringify({ id: email.id, error: error.message }));
    const o = live((data || [])[0]);
    if (o) return { objective: o, original: true };
  }
  if (!email.conversation_id) return null;
  // Graph conversation ids differ per mailbox: a hand-off records the SENDER's conversation id, so a reply is matched
  // through the messages of this conversation in THIS mailbox (their Internet message ids are the request keys).
  if (email.mailbox) {
    const { data: conv, error: ce } = await supabase.from('email_messages').select('internet_message_id').eq('mailbox', email.mailbox).eq('conversation_id', email.conversation_id).not('internet_message_id', 'is', null).limit(25);
    if (ce) console.warn('[work_requests] conversation lookup failed', JSON.stringify({ conversation_id: email.conversation_id, error: ce.message }));
    const keys = [...new Set((conv || []).map((m) => m.internet_message_id).filter((x) => x && x !== email.internet_message_id))].map((x) => `request:${owner}:${x}`);
    if (keys.length) {
      const { data: hit, error: he } = await supabase.from('objectives').select(SEL).in('subject_key', keys).limit(5);
      if (he) console.warn('[work_requests] request lookup failed', JSON.stringify({ error: he.message }));
      const o = (hit || []).map(live).find(Boolean);
      if (o) return { objective: o, original: false };
    }
  }
  const { data, error } = await supabase.from('objectives').select(SEL).eq('owner_persona', owner).eq('subject_refs->request->thread->>conversation_id', email.conversation_id).limit(5);
  if (error) { console.warn('[work_requests] open-request lookup failed', JSON.stringify({ conversation_id: email.conversation_id, error: error.message })); return null; }
  for (const o of data || []) {
    const r = requestOf(o);
    if (!live(o)) continue;
    if (email.mailbox && r.thread && r.thread.mailbox && String(email.mailbox).toLowerCase() !== String(r.thread.mailbox).toLowerCase()) continue;
    return { objective: o, original: false };
  }
  return null;
}

/** PURE: what the engine is told when a waiting request resumes. */
function resumePrompt(req, newText, { trigger = 'reply', record = null } = {}) {
  const asked = (req.asked && req.asked.items) || [];
  const ids = ((req.records && req.records.receipt_ids) || []).filter(Boolean);
  return `THIS CONTINUES AN OPEN REQUEST YOU OWN (from ${(req.requester && (req.requester.name || req.requester.email)) || 'the requester'}): ${req.summary || ''}
You asked them for: ${asked.map((i) => i.item).join('; ') || 'the missing information'}.
${ids.length ? `ALREADY ON THIS REQUEST: Check Receipts receipt_id ${ids.join(', ')}. Use it: do not scan the check again; apply what the sender said with confirm_check_match, then continue to authorization.\n` : ''}${trigger === 'record' ? `THE RECORD HAS NOW APPEARED IN TRUSTED:\n${record || ''}` : `THEIR NEW MESSAGE (read it with its attachments and the earlier messages' attachments):\n${newText || ''}`}
Carry the request forward with what is now available: the sender's answer settles what they were asked. Ask again only for something still truly absent, and never ask a teammate what the records answer.`;
}

/**
 * Follow-ups on requests waiting on the sender. Called by Amanda's existing oversight sweep (scheduler
 * builder_arc_deadlines, business days 8/12/16 Central); never its own timer. Each follow-up is claimed
 * once (compare-and-set on asked.followups, then the receipt suffix request:<id>:followup:<n>) and goes
 * through the internal-send gate as the teammate. The second one flags Amanda (objective note + her
 * briefing). Ed is not notified. deps: { handleInternal, now }.
 */
async function followUpWaiting(supabase, { now = new Date(), deps = {} } = {}) {
  const tally = { checked: 0, followups_sent: 0, held: 0, amanda_flagged: 0, not_due: 0, exhausted: 0, records_found: 0, errors: [] };
  if (!supabase) return tally;
  if (!BD.isBusinessDay(now)) return { ...tally, skipped: 'not a business day' };
  const { data, error } = await supabase.from('objectives').select(SEL).eq('subject_refs->request->>state', 'waiting_on_sender').limit(200);
  if (error) return { ...tally, errors: [`waiting requests: ${error.message}`] };
  const nowIso = new Date(now).toISOString();
  for (const o of data || []) {
    const req = requestOf(o); const a = req && req.asked;
    if (!a || !a.asked_at) continue;
    tally.checked++;
    const n = Number(a.followups || 0);
    const due = followupDue(a);
    if (!due) { tally.exhausted++; continue; }
    if (new Date(due).getTime() > new Date(now).getTime()) { tally.not_due++; continue; }
    // A CAPABILITY GAP IS NEVER FOLLOWED UP (Ed 2026-12-01): an asked item that is really a missing tool or executor
    // ("who will execute the manual charge posting") is not re-asked. It becomes the teammate's own blocker and an
    // engineering item on Ed's attention queue (lib/team/capability_gaps); the requester is not chased.
    const CG = require('./capability_gaps');
    const open = (a.items || []).filter((i) => !i.received);
    const caps = open.filter((i) => CG.isCapabilityItem(i));
    if (caps.length) {
      const owner = o.owner_persona || req.owner;
      const gap = await CG.recordGap(supabase, { persona: owner, capability: caps.map((i) => CG.stepOf(i)).join('; '), request: req.summary || o.title, workObjectiveId: o.id, communityId: o.community_id });
      if (caps.length === open.length) {
        await transition(supabase, o.id, 'blocked', { from: 'waiting_on_sender', blocker: { what: caps.map((i) => CG.stepOf(i)).join('; '), why: `${owner} has no tool for this step yet`, needs: `engineering item${gap.objective_id ? ` ${String(gap.objective_id).slice(0, 8)}` : ''} on Ed's attention queue; ${owner} keeps the work` }, detail: 'follow-up not sent: what was asked is a capability gap, not information the requester holds' });
        tally.capability_gaps = (tally.capability_gaps || 0) + 1;
        continue;
      }
      a.items = (a.items || []).filter((i) => !caps.includes(i));
    }
    // ALREADY IN THE RECORDS? (Ed 2026-12-01) Look again before following up: a bill an asked-for item names by its
    // invoice number that is in Payables now answers the ask, so no follow-up goes out. The request resumes from the
    // records (the teammate finishes or confirms it in the thread) or goes back to the teammate's own open work.
    let have = [];
    if (o.community_id) {
      try { have = await (deps.billsReferenced || billsReferenced)(supabase, o.community_id, (a.items || []).filter((i) => !i.received).map((i) => `${i.item} ${i.why || ''}`).join('\n')); }
      catch (e) { tally.errors.push(`${o.id}: payables check: ${e.message}`); continue; }   // never follow up on an unchecked ask
    }
    if (have.length) {
      tally.records_found++;
      const record = foundText({ bills: have });
      await event(supabase, o.id, o.owner_persona || req.owner, 'note', `Follow-up not sent: the records already hold what was asked.\n${record}`);
      const run = deps.resume || ((args) => require('./inbox_answer').resumeOnRecord(args));
      const res = await run({ supabase, objective: o, record: `${record}\nThe requester was asked about these bills; the records hold them. Compare what the request asked for with their CURRENT status: if it is already done, confirm it; never ask the requester again.`, deps: deps.resumeDeps || {} });
      if (!res || !res.resumed) await transition(supabase, o.id, 'received', { from: 'waiting_on_sender', detail: `the records hold what was asked (${have.map((b) => b.invoice_number).join(', ')}); ${o.owner_persona || 'the owner'} finishes it from the records${res && res.reason ? ` (resume: ${res.reason})` : ''}` });
      continue;
    }
    const k = n + 1;
    const nextAsked = { ...a, followups: k, last_followup_at: nowIso, ...(k >= FOLLOWUP_BUSINESS_DAYS.length ? { amanda_flagged_at: nowIso } : {}) };
    const nextReq = { ...req, asked: nextAsked };
    const nextDue = followupDue(nextAsked) || BD.addBusinessDays(nowIso, 2);
    const claim = await supabase.from('objectives').update({ subject_refs: { ...(o.subject_refs || {}), request: nextReq }, next_action_due: nextDue, last_activity_at: nowIso, updated_at: nowIso, ...(k >= FOLLOWUP_BUSINESS_DAYS.length ? { next_action: short(`Amanda: ${req.requester && (req.requester.name || req.requester.email)} has not sent ${a.items.map((i) => i.item).join('; ')} after two follow-ups; step in`, 500) } : {}) })
      .eq('id', o.id).eq('subject_refs->request->>state', 'waiting_on_sender').eq('subject_refs->request->asked->>followups', String(n)).select('id').maybeSingle();
    if (claim.error) { tally.errors.push(`${o.id}: ${claim.error.message}`); continue; }
    if (!claim.data) continue;   // another sweep claimed this follow-up
    const sent = await sendInThread(supabase, { ...o, subject_refs: { ...(o.subject_refs || {}), request: nextReq } }, { text: replyText(nextReq, 'followup', { followup: k }), suffix: `request:${o.id}:followup:${k}`, evidence: `- ${o.owner_persona} asked ${req.requester && (req.requester.name || req.requester.email)} in this thread on ${String(a.asked_at).slice(0, 10)} for: ${a.items.map((i) => i.item).join('; ')}\n- no message with it has arrived in the thread since, and it is not in the records\n- this is follow-up ${k} of ${FOLLOWUP_BUSINESS_DAYS.length}`, label: `follow-up ${k}`, deps });
    if (sent.sent) tally.followups_sent++; else tally.held++;
    if (k >= FOLLOWUP_BUSINESS_DAYS.length) {
      tally.amanda_flagged++;
      await event(supabase, o.id, 'amanda', 'note', `Amanda: ${o.owner_persona}'s request has waited ${FOLLOWUP_BUSINESS_DAYS.reduce((x, y) => x + y, 0)} business days on ${req.requester && (req.requester.name || req.requester.email)} for ${a.items.map((i) => i.item).join('; ')} (asked ${String(a.asked_at).slice(0, 10)}, two follow-ups). I am overseeing it: I will look for the information elsewhere in trustEd and reach the requester or the right person directly. Routine missing information; Ed is not involved.`);
    }
  }
  return tally;
}

/**
 * Send a template reply for a request in its original thread, as its teammate, through the internal-send
 * gate (lib/amanda/internal_replies.handleInternal: sender, restricted-topic screen, send check, NEVER_SENDS),
 * claimed once under `suffix`. Internal recipients only. Never throws.
 */
async function sendInThread(supabase, objective, { text, suffix, evidence = '', label = 'reply', deps = {} } = {}) {
  try {
    const req = requestOf(objective);
    const persona = String(objective.owner_persona || (req && req.owner) || '').toLowerCase();
    const IR = require('../amanda/internal_replies');
    if (!text) return { sent: false, reason: 'nothing to send' };
    const recipients = [req.requester && req.requester.email, ...(req.cc || [])].filter(Boolean);
    if (!recipients.length || !recipients.every((x) => INTERNAL.test(x))) { await event(supabase, objective.id, persona || 'system', 'note', `${label} needs a person to send (the requester is not internal): ${short(text, 600)}`); return { sent: false, reason: 'external requester' }; }
    if (IR.NEVER_SENDS.includes(persona)) { await event(supabase, objective.id, persona || 'system', 'note', `${label} needs a person to send (${persona} keeps its own send rules): ${short(text, 600)}`); return { sent: false, reason: 'never_sends' }; }
    const id = req.thread && req.thread.inbound_id;
    const q = id ? supabase.from('email_messages').select('*').eq('id', id).maybeSingle() : supabase.from('email_messages').select('*').eq('internet_message_id', req.thread && req.thread.internet_message_id).eq('direction', 'inbound').limit(1).maybeSingle();
    const { data: inbound, error } = await q;
    if (error || !inbound) { await event(supabase, objective.id, persona, 'note', `${label} not sent: the original message was not found${error ? ` (${error.message})` : ''}.`); return { sent: false, reason: 'original message not found' }; }
    // Historical (backlog) mail is never answered automatically: the text becomes a held draft (lib/team/reese_backlog).
    const held = await require('./reese_backlog').holdIfBacklog(supabase, inbound, { body: text, persona, cc: req.cc || [], evidence }, deps.backlogDeps || {});
    if (held) { await event(supabase, objective.id, persona, 'note', `${label} held (historical mail): draft ${held.draft_queue_id || '(not queued)'}; it goes only after the teammate's review and Amanda's verification.`); return { sent: false, reason: 'backlog_hold', draft_queue_id: held.draft_queue_id || null }; }
    const r = await (deps.handleInternal || IR.handleInternal)({ supabase, inbound, draft: { body: text, persona, careful: false, cc: req.cc || [], work_report: true, evidence }, claimSuffix: suffix, deps: deps.gateDeps || {} });
    const sent = r && r.action === 'sent';
    await event(supabase, objective.id, persona, sent ? 'message_out' : 'note', sent ? `${label} sent in the original thread.` : `${label} not sent (${r && r.action}: ${((r && r.reasons) || []).join('; ').slice(0, 300)}); it waits for a person: ${short(text, 400)}`);
    return { sent, result: r };
  } catch (e) { console.warn('[work_requests] send in thread failed', e.message); return { sent: false, reason: e.message }; }
}

/**
 * Record-intake hook (Check Receipts scan, Mail Scan filing): a record a waiting request asked for may have
 * arrived. Requests waiting in that association whose property matches resume through the shared engine
 * (lib/team/inbox_answer.resumeOnRecord). Never throws. Same shape as onRecordsCompleted.
 */
async function onRecordAppeared(supabase, { kind, communityId = null, propertyId = null, receiptId = null, documentId = null, text = '' } = {}, deps = {}) {
  try {
    if (!supabase || !communityId) return { handled: 0 };
    const { data, error } = await supabase.from('objectives').select(SEL).eq('subject_refs->request->>state', 'waiting_on_sender').eq('community_id', communityId).limit(50);
    if (error) throw new Error(error.message);
    if (!(data || []).length) return { handled: 0 };
    let street = null;
    if (propertyId) { const p = await supabase.from('properties').select('street_address').eq('id', propertyId).maybeSingle(); if (p.error) throw new Error(p.error.message); street = p.data && p.data.street_address; }
    const recAddrs = street ? [require('../entity_resolution').normalizeAddress(street).canonical] : addressesIn(text);
    const results = [];
    for (const o of data) {
      const req = requestOf(o);
      const watch = (req.asked && req.asked.watch) || {};
      const reqText = `${req.summary || ''} ${(req.thread && req.thread.subject) || ''}`;
      const match = (propertyId && watch.property_id === propertyId) || recAddrs.some((a) => a && addressesIn(reqText).includes(a));
      if (!match) continue;
      const record = kind === 'check_receipt' ? `A check was just scanned into Check Receipts for ${street || 'the property'} (receipt_id ${receiptId}).` : `A scan was just filed in Mail Scan: ${short(text, 300)} (document ${documentId}).`;
      const run = deps.resume || ((args) => require('./inbox_answer').resumeOnRecord(args));
      results.push({ objective_id: o.id, ...(await run({ supabase, objective: o, record, deps: deps.resumeDeps || {} })) });
    }
    return { handled: results.length, results };
  } catch (e) { console.warn('[work_requests] record hook failed', e.message); return { handled: 0, error: e.message }; }
}

/** A waiting request asks for NEW items only (a reply that left something else missing): the asked block is
 *  extended, the follow-up clock restarts. Compare-and-set on the state. -> { ok, asked } */
async function reAsk(supabase, objective, items, { messageId = null } = {}) {
  const req = requestOf(objective);
  if (!req || req.state !== 'waiting_on_sender') return { ok: false, error: 'not waiting on the sender' };
  const asked = askedBlock(items, { messageId, prior: req.asked });
  const now = new Date().toISOString();
  const up = await supabase.from('objectives').update({ subject_refs: { ...(objective.subject_refs || {}), request: { ...req, asked } }, next_action: waitingAction(req, asked), next_action_due: followupDue(asked), updated_at: now, last_activity_at: now }).eq('id', objective.id).eq('subject_refs->request->>state', 'waiting_on_sender').select('id').maybeSingle();
  if (up.error) return { ok: false, error: up.error.message };
  if (!up.data) return { ok: false, error: 'the request changed state concurrently' };
  await event(supabase, objective.id, objective.owner_persona || req.owner, 'note', `Asked the sender for more: ${items.map((i) => i.item).join('; ')}`);
  return { ok: true, asked };
}

/** PURE: the waiting-on-sender block of Amanda's briefing (from requestStatus().waiting_on_sender). */
function waitingBriefing(items) {
  if (!(items || []).length) return '';
  return `REQUESTS WAITING ON THE SENDER (the teammate asked for missing information; routine, you oversee them, Ed is not involved):\n${items.map((w) => `- ${w.teammate}: ${w.request} (from ${w.requester || 'staff'}, ${w.age_business_days} business day(s)); asked for ${w.asked.join('; ')}; ${w.followups} follow-up(s)${w.overdue ? ', OVERDUE' : ''}${w.amanda_flagged ? ', flagged to you: step in' : ''}`).join('\n')}`;
}

/**
 * Convert a request BLOCKED on information from its own sender (from before waiting_on_sender existed)
 * into waiting_on_sender, without re-sending the ask: the ask already went out in the thread (the
 * 'Replied in the original thread (blocked)' event), so asked_at is that send and followups start at 0.
 * Reports any reply from the requester already in the thread after the ask (resume then processes it).
 * dryRun: say what would change, write nothing.
 */
async function adoptBlockedAsWaiting(supabase, objectiveId, { dryRun = true } = {}) {
  const { data: o, error } = await supabase.from('objectives').select(SEL).eq('id', objectiveId).maybeSingle();
  if (error || !o) return { ok: false, error: error ? error.message : 'objective not found' };
  const req = requestOf(o);
  if (!req) return { ok: false, error: 'not a tracked work request' };
  if (req.state !== 'blocked') return { ok: false, error: `state is ${req.state}, not blocked` };
  const b = req.blocker || {};
  if (!/\b(scan|send|reply here|photo|attach|forward|provide|let me know|tell me|confirm)\b/i.test(`${b.needs || ''}`)) return { ok: false, error: 'the blocker does not ask the sender for information' };
  const ev = await supabase.from('objective_events').select('at, kind, summary').eq('objective_id', o.id).order('at', { ascending: true }).limit(200);
  if (ev.error) return { ok: false, error: `events: ${ev.error.message}` };
  const told = (ev.data || []).filter((e) => e.kind === 'message_out' && /\(blocked\)/.test(e.summary || '')).pop();
  if (!told) return { ok: false, error: 'no record that the ask was sent in the thread; not adopted (the ask would have to go out first)' };
  const asked = { items: [{ item: short(b.what || 'the missing information', 200), why: short(b.why || '', 300), asked_at: told.at }], asked_at: told.at, message_id: (req.thread && req.thread.inbound_id) || null, followups: 0, last_followup_at: null, watch: { community_id: o.community_id || null }, adopted_from: 'blocked' };
  let replies = [];
  if (req.thread && req.thread.conversation_id) {
    const m = await supabase.from('email_messages').select('id, sender_email, received_at, has_attachments, mailbox').eq('conversation_id', req.thread.conversation_id).eq('direction', 'inbound').gt('received_at', told.at).order('received_at', { ascending: true }).limit(10);
    if (m.error) return { ok: false, error: `thread: ${m.error.message}` };
    const who = [req.requester && req.requester.email, ...(req.cc || [])].map((x) => String(x || '').toLowerCase());
    replies = (m.data || []).filter((x) => who.includes(String(x.sender_email || '').toLowerCase())).map((x) => ({ id: x.id, from: x.sender_email, at: x.received_at, has_attachments: !!x.has_attachments }));
  }
  const would = { objective_id: o.id, from: 'blocked', to: 'waiting_on_sender', asked, next_followup_due: followupDue(asked), ask_resent: false, replies_after_ask: replies, on_adoption: replies.length ? `resume on the requester's reply ${replies[replies.length - 1].id} (inbox_answer.answerInbound with the request; scripts/adopt_waiting_on_sender.js --apply --resume)` : 'wait; follow-ups from the oversight sweep' };
  if (dryRun) return { ok: true, dry_run: true, would };
  const t = await transition(supabase, o.id, 'waiting_on_sender', { from: 'blocked', asked, blocker: b, detail: 'adopted: the ask already went out in the thread; not re-sent' });
  return t.ok ? { ok: true, ...would } : { ok: false, error: t.error };
}

// ---- Amanda's visibility --------------------------------------------------------------------
/** Outstanding requests by teammate (age, state, blocker), delays, and recently completed. */
async function requestStatus(supabase, { now = Date.now(), teammate = null } = {}) {
  let q = supabase.from('objectives').select('id, title, status, owner_persona, created_at, updated_at, last_activity_at, closed_at, subject_refs, community:community_id(name)').not('subject_refs->request', 'is', null);
  if (teammate) q = q.eq('owner_persona', teammate);
  const { data, error } = await q.order('last_activity_at', { ascending: false }).limit(200);
  if (error) return { ok: false, error: error.message };
  const hours = (t) => Math.round((now - new Date(t).getTime()) / 36e5);
  const rows = (data || []).map((o) => ({ o, r: requestOf(o) })).filter((x) => x.r);
  const open = rows.filter((x) => !TERMINAL.includes(x.r.state));
  const outstanding = {};
  for (const { o, r } of open) (outstanding[o.owner_persona || 'unassigned'] = outstanding[o.owner_persona || 'unassigned'] || []).push({ id: o.id, request: short(r.summary || o.title, 160), state: r.state, age_hours: hours(o.created_at), requester: r.requester && (r.requester.name || r.requester.email), community: o.community && o.community.name, blocker: r.blocker ? [r.blocker.what, r.blocker.needs].filter(Boolean).join(': ') : null, waiting_on: r.state === 'waiting_on_sender' && r.asked ? (r.asked.items || []).map((i) => i.item) : undefined });
  const delayed = open.filter(({ o }) => hours(o.last_activity_at || o.updated_at) >= STALL_HOURS).map(({ o, r }) => ({ id: o.id, teammate: o.owner_persona, request: short(r.summary || o.title, 160), state: r.state, quiet_hours: hours(o.last_activity_at || o.updated_at) }));
  const completed = rows.filter((x) => x.r.state === 'confirmed' && x.o.closed_at && now - new Date(x.o.closed_at).getTime() < 7 * 864e5).map(({ o, r }) => ({ teammate: o.owner_persona, request: short(r.summary || o.title, 160), confirmed: String(o.closed_at).slice(0, 10) }));
  // Waiting on the sender: what was asked, when, follow-ups sent, and whether a follow-up is overdue.
  const bdays = (from) => { let k = 0; const d = new Date(from); while (d.getTime() + 864e5 <= now) { d.setTime(d.getTime() + 864e5); if (BD.isBusinessDay(d)) k++; } return k; };
  const waiting = open.filter(({ r }) => r.state === 'waiting_on_sender').map(({ o, r }) => { const a = r.asked || {}; const due = followupDue(a); return { id: o.id, teammate: o.owner_persona, request: short(r.summary || o.title, 160), requester: r.requester && (r.requester.name || r.requester.email), community: o.community && o.community.name, asked: (a.items || []).map((i) => i.item), asked_at: a.asked_at || null, age_business_days: a.asked_at ? bdays(a.asked_at) : null, followups: Number(a.followups || 0), last_followup_at: a.last_followup_at || null, next_followup_due: due, overdue: !!(due && new Date(due).getTime() < now - 3 * 36e5) || !!a.amanda_flagged_at, amanda_flagged: !!a.amanda_flagged_at }; });
  return { ok: true, outstanding, outstanding_count: open.length, delayed, completed_last_7_days: completed, waiting_on_sender: waiting, stall_hours: STALL_HOURS };
}

/** Generic completion hook: something a teammate owns finished elsewhere (e.g. a closing packet recorded).
 *  Finds the open requests carrying these records and runs verify -> confirm exactly as for an authorization. */
async function onRecordsCompleted(supabase, { closingDocumentIds = [] } = {}, deps = {}) {
  try {
    const found = [];
    for (const id of closingDocumentIds.slice(0, 20)) { const { data, error } = await supabase.from('objectives').select('id, title, status, owner_persona, community_id, subject_refs').contains('subject_refs', { request: { records: { closing_document_ids: [id] } } }).limit(10); if (error) throw new Error(error.message); for (const o of data || []) if (requestOf(o) && !TERMINAL.includes(requestOf(o).state)) found.push(o); }
    const results = [];
    for (const o of found) { const t = requestOf(o).state === 'executed' ? { ok: true, objective: o } : await transition(supabase, o.id, 'executed', { detail: 'completed by its workflow' }); if (!t.ok) { results.push({ objective_id: o.id, error: t.error }); continue; } results.push({ objective_id: o.id, ...(await complete(supabase, t.objective, { deps })) }); }
    return { handled: results.length, results };
  } catch (e) { console.warn('[work_requests] completion hook failed', e.message); return { handled: 0, error: e.message }; }
}

module.exports = { openRequestForEmail, dueFor, DUE_BUSINESS_DAYS, billNumbersIn, billsReferenced, billNamedIn, reAsk, event, sameItem, newItems, followupDue, askedBlock, addressesIn, addressMentioned, guardMissing, findInRecords, foundText, waitingRequestFor, resumePrompt, followUpWaiting, sendInThread, onRecordAppeared, waitingBriefing, adoptBlockedAsWaiting, FOLLOWUP_BUSINESS_DAYS, onRecordsCompleted, onBankActivityImported, STATES, NEXT, OBJECTIVE_STATUS, TERMINAL, canTransition, requestOf, openRequest, transition, linkRecords, requestsFor, verify, VERIFIERS, replyText, notify, complete, onAuthorizationExecuted, onPaymentRecorded, adopt, requestStatus, STALL_HOURS };
