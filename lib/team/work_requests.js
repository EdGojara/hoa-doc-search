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
// ============================================================================

const STATES = ['received', 'prepared', 'awaiting_authorization', 'executed', 'verified', 'confirmed', 'blocked', 'cannot_complete'];
const NEXT = {
  received: ['prepared', 'awaiting_authorization', 'executed', 'blocked', 'cannot_complete'],
  prepared: ['awaiting_authorization', 'executed', 'blocked', 'cannot_complete'],
  awaiting_authorization: ['executed', 'blocked', 'cannot_complete'],
  executed: ['verified', 'blocked'],
  verified: ['confirmed'],
  blocked: ['received', 'prepared', 'awaiting_authorization', 'executed', 'cannot_complete'],
  confirmed: [],
  cannot_complete: [],
};
const OBJECTIVE_STATUS = { received: 'open', prepared: 'open', awaiting_authorization: 'waiting_human', executed: 'open', verified: 'open', confirmed: 'resolved', blocked: 'waiting_third_party', cannot_complete: 'closed' };
const TERMINAL = ['confirmed', 'cannot_complete'];
const INTERNAL = /@bedrocktx\.com$/i;
const STALL_HOURS = 48;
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
  const { data: cur, error } = await supabase.from('objectives').select('id, title, status, subject_refs').eq('id', t.obj.id).maybeSingle();
  if (error || !cur) return { error: `request read failed: ${error ? error.message : 'missing'}` };
  if (!requestOf(cur)) {
    const request = { state: 'received', owner, requester, cc: cc.filter((a) => INTERNAL.test(a)), channel, summary: short(summary, 600),
      thread: thread ? { mailbox: thread.mailbox || null, inbound_id: thread.id || null, internet_message_id: thread.internet_message_id || null, conversation_id: thread.conversation_id || null, subject: thread.subject || null } : null,
      records: { ...records }, blocker: null, history: [{ state: 'received', at: new Date().toISOString() }], notified: {} };
    const up = await supabase.from('objectives').update({ subject_refs: { ...(cur.subject_refs || {}), request }, updated_at: new Date().toISOString() }).eq('id', cur.id);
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
async function transition(supabase, objectiveId, to, { records = null, blocker = null, detail = null, actor = null, from: expected = null } = {}) {
  const { data: o, error } = await supabase.from('objectives').select('id, title, status, owner_persona, community_id, subject_refs').eq('id', objectiveId).maybeSingle();
  if (error) return { ok: false, error: `read failed: ${error.message}` };
  const req = requestOf(o);
  if (!req) return { ok: false, error: 'not a tracked work request' };
  const from = req.state;
  if (expected && from !== expected) return { ok: false, error: `state is ${from}, not ${expected}`, from };
  if (from === to) return { ok: true, unchanged: true, from, to, objective: o };
  if (!canTransition(from, to)) return { ok: false, error: `a request cannot go from ${from} to ${to}`, from };
  const now = new Date().toISOString();
  const next = { ...req, state: to, records: { ...(req.records || {}), ...(records || {}) }, blocker: to === 'blocked' || to === 'cannot_complete' ? blocker : null, history: [...(req.history || []), { state: to, at: now, detail: detail ? short(detail, 300) : undefined }].slice(-30) };
  const patch = { subject_refs: { ...(o.subject_refs || {}), request: next }, status: OBJECTIVE_STATUS[to], updated_at: now, last_activity_at: now,
    next_action: TERMINAL.includes(to) ? null : to === 'blocked' ? short(`Blocked: ${blocker && blocker.needs ? blocker.needs : 'see the blocker'}`, 500) : short(`${o.owner_persona || 'owner'}: ${({ received: 'carry out the request', prepared: 'send for authorization or execute', awaiting_authorization: 'waiting for the owner authorization', executed: 'verify the result in the records', verified: 'confirm to the requester' })[to]}`, 500) };
  if (TERMINAL.includes(to)) { patch.closed_at = now; patch.closed_reason = short(`${to}: ${detail || ''}`, 500); }
  // Compare-and-set: only if the state is still what we read.
  const up = await supabase.from('objectives').update(patch).eq('id', o.id).eq('subject_refs->request->>state', from).select('id').maybeSingle();
  if (up.error) return { ok: false, error: `update failed: ${up.error.message}` };
  if (!up.data) return { ok: false, error: 'the request changed state concurrently', from };
  await event(supabase, o.id, actor || o.owner_persona || 'system', 'status_change', `request: ${from} -> ${to}${detail ? `: ${short(detail, 600)}` : ''}${blocker ? ` (blocked: ${[blocker.what, blocker.why, blocker.needs].filter(Boolean).join('; ')})` : ''}`);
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

async function verify(supabase, req, deps = {}) {
  const r = req.records || {};
  const parts = [];
  if ((r.closing_document_ids || []).length) parts.push(await VERIFIERS.closings(supabase, r.closing_document_ids, deps));
  if ((r.receipt_ids || []).length) parts.push(await VERIFIERS.receipts(supabase, r.receipt_ids));
  if ((r.ap_invoice_ids || []).length) parts.push(await VERIFIERS.bills(supabase, r.ap_invoice_ids));
  if (!parts.length) return { ok: false, facts: [], problem: 'no records are linked to this request to verify' };
  return { ok: parts.every((p) => p.ok), facts: parts.flatMap((p) => p.facts), problem: parts.map((p) => p.problem).filter(Boolean).join('; ') || null };
}

// ---- replies in the original thread ---------------------------------------------------------
/** PURE: the reply text for a state. */
function replyText(req, state, { facts = [], treatment = null } = {}) {
  const first = String((req.requester && req.requester.name) || '').trim().split(/\s+/)[0] || 'there';
  const what = short(req.summary, 300);
  if (state === 'confirmed') return `Hi ${first},\n\nThis is done: ${what}.\n\n${facts.map((f) => `- ${f}`).join('\n')}${treatment ? `\n\n${treatment}` : ''}\n\nI checked it in the records after it was carried out.`;
  if (state === 'blocked') { const b = req.blocker || {}; return `Hi ${first},\n\nAn update on ${what}: it is not finished yet.\n\nWhat is outstanding: ${b.what || 'part of the request'}.\nWhy: ${b.why || 'see below'}.\nWhat is needed: ${b.needs || 'a decision from the team'}.\n\nI am keeping it open and will reply here when it is complete.`; }
  if (state === 'cannot_complete') { const b = req.blocker || {}; return `Hi ${first},\n\nI could not complete ${what}.\n\nWhat is outstanding: ${b.what || 'the request'}.\nWhy: ${b.why || 'see below'}.\nWhat would resolve it: ${b.needs || 'a person on the team'}.`; }
  return null;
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
      try {
        const req2 = deps.requestAutodraft || (async (its) => { const g = require('../email/graph_send'); const OA = require('../onboarding/owner_authorization'); const rpc = async (n, a) => { const { data: d, error: e } = await supabase.rpc(n, a); if (e) throw new Error(`${n}: ${e.message}`); return d; };
          return AD.requestAuthorization({ supabase, rpc, items: its, ownerEmail: g.ED_MAILBOX, fromMailbox: g.TESSA_MAILBOX, summary: `Automatic draft(s) cleared the bank; recording requested by Emma for ${short(req.summary, 200)}`, send: (m) => OA.graphSendTracked(g, m) }); });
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
  for (const { o, r } of open) (outstanding[o.owner_persona || 'unassigned'] = outstanding[o.owner_persona || 'unassigned'] || []).push({ id: o.id, request: short(r.summary || o.title, 160), state: r.state, age_hours: hours(o.created_at), requester: r.requester && (r.requester.name || r.requester.email), community: o.community && o.community.name, blocker: r.blocker ? [r.blocker.what, r.blocker.needs].filter(Boolean).join(': ') : null });
  const delayed = open.filter(({ o }) => hours(o.last_activity_at || o.updated_at) >= STALL_HOURS).map(({ o, r }) => ({ id: o.id, teammate: o.owner_persona, request: short(r.summary || o.title, 160), state: r.state, quiet_hours: hours(o.last_activity_at || o.updated_at) }));
  const completed = rows.filter((x) => x.r.state === 'confirmed' && x.o.closed_at && now - new Date(x.o.closed_at).getTime() < 7 * 864e5).map(({ o, r }) => ({ teammate: o.owner_persona, request: short(r.summary || o.title, 160), confirmed: String(o.closed_at).slice(0, 10) }));
  return { ok: true, outstanding, outstanding_count: open.length, delayed, completed_last_7_days: completed, stall_hours: STALL_HOURS };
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

module.exports = { onRecordsCompleted, onBankActivityImported, STATES, NEXT, OBJECTIVE_STATUS, TERMINAL, canTransition, requestOf, openRequest, transition, linkRecords, requestsFor, verify, VERIFIERS, replyText, notify, complete, onAuthorizationExecuted, onPaymentRecorded, adopt, requestStatus, STALL_HOURS };
