// ============================================================================
// lib/team/amanda_manage.js  (Ed 2026-12-03: Amanda manages her team, not just tracks it)
// ----------------------------------------------------------------------------
// Ed: "Amanda must actively manage her team, not simply track outstanding assignments. She should intervene when
// work stalls, without creating endless retries or unnecessary processing." And: "Every assignment must have an owner,
// execution, follow-up, a verified result and closure."
//
// Inside Amanda's existing oversight sweep (lib/team/oversight, the builder_arc_deadlines job under its single-runner
// lease, migration 640), bounded, for EVERY teammate:
//   stalled request   a work request still received / prepared / blocked past one business day with no progress
//   never worked      a request still 'received' with nothing but its receipt in its history, an hour after it came in
//                     (12/3: Kat's hand-offs of 02:59Z sat untouched; "one business day" made them wait until 12/4)
//   follow-up         a request with a teammate's HELD reply in its thread (a follow-up that went unanswered). The held
//                     replies of one request are worked ONCE, together, as that request (12/3: Kat had 41 held replies
//                     on 9 requests; each would have been a separate re-run, and the 8-a-sweep limit went to older work)
//   held reply        any other held reply (held_reply:<persona>:...) on a message
// Amanda re-runs the OWNER's working engine (lib/team/inbox_answer.answerInbound) on the latest message of the thread,
// ONCE per state: the request's state, its records and its held replies are fingerprinted (not the reasons' wording,
// which varies run to run and would retry a correct hold forever, 2026-12-03), and an
// unchanged fingerprint is skipped (no endless retries). The held reasons (the send gate's own words) are fed in so the
// teammate corrects what was wrong. The result goes through the owner's internal send gate (internal_replies.
// handleInternal, the completion-evidence rule) and is recorded on the request; a reply that went out closes the held
// replies it answers. Order: never-worked and follow-up requests first, then stalled, then other held replies, the
// earliest due (then the oldest) first within each; at most `limit` re-runs and `budgetMs` a sweep, the rest counted as deferred to the next sweep. Only a re-run that
// fails, or work that is genuinely blocked, is escalated (the oversight monitor item, high priority). Nothing here posts
// or sends on its own: the teammate's engine and send gate decide.
// ============================================================================
const crypto = require('crypto');
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const STALL_STATES = ['received', 'prepared', 'blocked'];
const TERMINAL = ['confirmed', 'cannot_complete'];
const NEVER = new Set(['claire', 'isabella', 'mei', 'priya', 'tessa', 'general']);
const NEVER_WORKED_MINUTES = 60;
const RANK = { never_worked: 0, follow_up: 0, stalled: 1, held: 2 };

/** PURE: the fingerprint of what a re-run would act on. */
function fingerprintOf({ state = null, records = {}, reasons = [], historyLength = 0 } = {}) {
  return crypto.createHash('sha256').update(JSON.stringify([state, records || {}, [...(reasons || [])].sort(), historyLength])).digest('hex').slice(0, 16);
}

const lastActivity = (o) => String(o.last_activity_at || o.updated_at || o.created_at || '');
const blockerReasons = (req) => (req.blocker ? [`blocked: ${req.blocker.what || ''} ${req.blocker.why || ''}`.trim()] : []);
// What the send gate said the last time Amanda re-ran it: fed into the next re-run (it is not part of the fingerprint).
const lastGate = (refs) => ((refs && refs.amanda_rerun && refs.amanda_rerun.gate_reasons) || []).map((r) => `last re-run held: ${r}`);

/** PURE: is this objective a stalled or never-worked request, or a held reply Amanda should re-run, and with what? -> spec | null */
function candidateOf(o, { oneBusinessDayAgo, now = new Date() } = {}) {
  if (!o || NEVER.has(o.owner_persona)) return null;
  const refs = o.subject_refs || {};
  const req = refs.request;
  if (req && req.thread && !TERMINAL.includes(req.state)) {
    const last = lastActivity(o);
    const stalled = STALL_STATES.includes(req.state) && last < oneBusinessDayAgo;
    const hourAgo = new Date(new Date(now).getTime() - NEVER_WORKED_MINUTES * 60000).toISOString();
    const neverWorked = req.state === 'received' && (req.history || []).length <= 1 && last < hourAgo;
    if (stalled || neverWorked) {
      const reasons = [...blockerReasons(req), ...lastGate(refs)];
      return { kind: 'request', why: stalled ? 'stalled' : 'never_worked', objective: o, thread: req.thread, reasons, held: [],
        fp: fingerprintOf({ state: req.state, records: req.records, historyLength: (req.history || []).length }), last: refs.amanda_rerun || null };
    }
  }
  if (refs.kind === 'held_reply' && (refs.email_id || refs.internet_message_id) && !['external', 'backlog', 'tracked'].includes(refs.held_kind) && !refs.backlog_run) {   // a backlog item stays Reese's own work
    const reasons = [...(refs.reasons || []), ...lastGate(refs)];
    return { kind: 'held', why: 'held', objective: o, thread: { inbound_id: refs.email_id, internet_message_id: refs.internet_message_id }, reasons, held: [o],
      fp: fingerprintOf({ state: `held:${refs.held_kind}`, records: { draft_queue_id: refs.draft_queue_id || null } }), last: refs.amanda_rerun || null };
  }
  return null;
}

/**
 * PURE: a request with held replies in its thread, as ONE candidate: re-run on the latest held message, every held
 * reason fed in, fingerprinted with the held items (a new follow-up is a new state). held: [{ objective, email }].
 */
function followUpCandidate(o, held) {
  const refs = (o && o.subject_refs) || {};
  const req = refs.request;
  if (!o || !req || NEVER.has(o.owner_persona) || TERMINAL.includes(req.state) || !(held || []).length) return null;
  const sorted = [...held].sort((a, b) => String((a.email && a.email.received_at) || a.objective.created_at).localeCompare(String((b.email && b.email.received_at) || b.objective.created_at)));
  const latest = sorted[sorted.length - 1];
  const lr = latest.objective.subject_refs || {};
  const reasons = [...new Set([...blockerReasons(req), ...lastGate(refs), ...sorted.flatMap((h) => ((h.objective.subject_refs || {}).reasons || []).map((r) => short(r, 300)))])].slice(0, 8);
  const heldIds = sorted.map((h) => h.objective.id).sort();
  return { kind: 'request', why: 'follow_up', objective: o, thread: { inbound_id: (latest.email && latest.email.id) || lr.email_id || null, internet_message_id: (latest.email && latest.email.internet_message_id) || lr.internet_message_id || null },
    reasons, held: sorted.map((h) => h.objective), fp: fingerprintOf({ state: req.state, records: { ...(req.records || {}), held: heldIds }, historyLength: (req.history || []).length }), last: refs.amanda_rerun || null };
}

async function originalMessage(supabase, thread) {
  if (thread.inbound_id) { const { data, error } = await supabase.from('email_messages').select('*').eq('id', thread.inbound_id).maybeSingle(); if (error) throw new Error(error.message); if (data) return data; }
  if (!thread.internet_message_id) return null;
  const { data, error } = await supabase.from('email_messages').select('*').eq('internet_message_id', thread.internet_message_id).eq('direction', 'inbound').limit(1).maybeSingle();
  if (error) throw new Error(error.message);
  return data || null;
}

/** Re-run ONE candidate through its owner's engine and send gate. -> { objective_id, action, ... } */
async function rerunOne(supabase, c, deps = {}) {
  const o = c.objective; const persona = o.owner_persona;
  // A bank-statement or payment-file request is re-run through Kat's intake (deterministic, idempotent), never the answer engine.
  if (c.kind === 'request' && o.subject_refs && (o.subject_refs.bank_statements || o.subject_refs.payment_files)) {
    const { data: cur } = await supabase.from('objectives').select('subject_refs').eq('id', o.id).maybeSingle();
    await supabase.from('objectives').update({ subject_refs: { ...((cur && cur.subject_refs) || o.subject_refs), amanda_rerun: { fp: c.fp, at: new Date().toISOString(), outcome: 'statement_intake' } } }).eq('id', o.id);
    return (deps.statementIntake || require('../banking/statement_intake')).rerunForObjective(supabase, o);
  }
  const IA = deps.inboxAnswer || require('./inbox_answer');
  const WR = require('./work_requests');
  const stamp = async (outcome, gateReasons = null) => {
    const { data: cur } = await supabase.from('objectives').select('subject_refs').eq('id', o.id).maybeSingle();
    await supabase.from('objectives').update({ subject_refs: { ...((cur && cur.subject_refs) || o.subject_refs || {}), amanda_rerun: { fp: c.fp, at: new Date().toISOString(), outcome, why: c.why || null, held: (c.held || []).map((h) => h.id), gate_reasons: gateReasons ? gateReasons.filter(Boolean).map((x) => short(x, 300)).slice(0, 6) : undefined } } }).eq('id', o.id);
  };
  // Claim the fingerprint first: a crash mid-run is never retried on the same state.
  await stamp('started');
  const inbound = await originalMessage(supabase, c.thread);
  if (!inbound) { await stamp('no_message'); return { objective_id: o.id, why: c.why, action: 'escalate', reason: 'the original message is not on file' }; }
  const what = c.why === 'follow_up' ? `assignment with ${c.held.length} unanswered follow-up${c.held.length === 1 ? '' : 's'} (your earlier replies were held, not sent)` : c.why === 'never_worked' ? 'assignment that was received but never worked' : c.kind === 'held' ? 'held reply' : 'stalled assignment';
  const note = `AMANDA (your manager) is re-running this ${what}. ${c.reasons.length ? `What stopped it: ${c.reasons.join('; ')}. ` : ''}Do the work with your tools now and report only what the records show (exact ids). If a step has no tool, say so plainly: name the step and keep it open as blocked.`;
  const req = WR.requestOf(o);
  const d = await IA.answerInbound({ supabase, persona, email: inbound, text: `${req ? req.summary : ''}\n\n${note}`.trim(), deps: { ...(deps.answerDeps || {}), resume: req ? o : null, resumeTrigger: 'record', resumeRecord: note } });
  if (!d || !d.draftable || !String(d.body || '').trim()) { await stamp('engine_failed'); return { objective_id: o.id, why: c.why, action: 'escalate', reason: 'the engine produced nothing' }; }
  const draft = { subject: d.subject, body: d.body, careful: !!d.careful, status: 'pending', persona, review_hint: d.review_hint || null, ...IA.draftFields(d) };
  if (d.hold) { await stamp('held_again', [d.hold, ...((d.held_for_human || []))]); if (req) await WR.event(supabase, o.id, 'amanda', 'note', `Amanda re-ran ${persona}; still held (${short(d.hold, 200)}): ${short(d.body, 400)}`); return { objective_id: o.id, why: c.why, action: 'escalate', reason: `held again: ${d.hold}` }; }
  const r = await (deps.handleInternal || require('../amanda/internal_replies').handleInternal)({ supabase, inbound, draft, claimSuffix: `amanda_rerun:${o.id}:${c.fp.slice(0, 8)}`, deps: deps.gateDeps || {} });
  const sent = r && r.action === 'sent';
  await stamp(sent ? 'sent' : `gate_${(r && r.action) || 'unknown'}`, sent ? null : ((r && r.reasons) || []));
  if (req) await WR.event(supabase, o.id, 'amanda', sent ? 'message_out' : 'note', sent ? `Amanda re-ran ${persona}; the reply went out in the thread through the send gate.` : `Amanda re-ran ${persona}; the send gate did not send it (${(r && r.action) || '?'}: ${((r && r.reasons) || []).join('; ').slice(0, 200)}).`);
  // The reply that went out answers the held replies it was run for: they are closed (resolved), with the reason.
  let closed = 0;
  if (sent) {
    const HR = deps.heldReplies || require('./held_replies');
    for (const h of c.held || []) { try { const x = await HR.closeById(supabase, h.id, 'amanda', `answered: Amanda re-ran ${persona} on the ${c.kind === 'held' ? 'message' : `request ${o.id.slice(0, 8)}`} and the reply went out through the send gate`); if (x && x.closed) closed++; } catch (_) { /* best effort */ } }
  }
  return { objective_id: o.id, why: c.why, action: sent ? 'sent' : 'escalate', reason: sent ? null : `send gate: ${(r && r.action) || '?'}`, held_closed: closed, state: d.answer_engine && d.answer_engine.request && d.answer_engine.request.state };
}

/** The teammate's open request each held reply's message belongs to (lib/team/work_requests.openRequestForEmail). */
async function foldHeld(supabase, heldCands, deps = {}) {
  const WR = deps.workRequests || require('./work_requests');
  const ids = [...new Set(heldCands.map((c) => c.objective.subject_refs.email_id).filter(Boolean))];
  const emails = new Map();
  for (let i = 0; i < ids.length; i += 100) {
    const { data, error } = await supabase.from('email_messages').select('id, mailbox, direction, subject, internet_message_id, conversation_id, received_at').in('id', ids.slice(i, i + 100));
    if (error) throw new Error(`held messages: ${error.message}`);
    for (const m of data || []) emails.set(m.id, m);
  }
  const byRequest = new Map(); const standalone = [];
  for (const c of heldCands) {
    const email = emails.get(c.objective.subject_refs.email_id) || null;
    let hit = null;
    if (email) { try { hit = await WR.openRequestForEmail(supabase, email, c.objective.owner_persona); } catch (_) { hit = null; } }
    if (hit && hit.objective) {
      const e = byRequest.get(hit.objective.id) || { objective: hit.objective, held: [] };
      e.held.push({ objective: c.objective, email });
      byRequest.set(hit.objective.id, e);
    } else standalone.push(c);
  }
  return { byRequest, standalone };
}

/**
 * Amanda's intervention pass. rows: the sweep's open teammate objectives. dryRun: the ordered candidates only.
 * -> { checked, rerun, skipped_unchanged, deferred, folded, results, candidates? }
 */
async function intervene(supabase, { rows = [], oneBusinessDayAgo, now = new Date(), limit = 8, budgetMs = 30 * 60000, dryRun = false, deps = {} } = {}) {
  const started = Date.now();
  const out = { checked: 0, rerun: 0, skipped_unchanged: 0, deferred: 0, folded: 0, results: [] };
  let held = [];
  try {
    const { data, error } = await supabase.from('objectives').select('id, title, status, owner_persona, community_id, subject_key, subject_refs, next_action_due, created_at, updated_at, last_activity_at').like('subject_key', 'held_reply:%').in('status', ['open', 'waiting_human']).limit(200);
    if (error) throw new Error(error.message);
    held = data || [];
  } catch (e) { out.error = `held replies: ${e.message}`; }
  const heldCands = held.map((h) => candidateOf(h, { oneBusinessDayAgo, now })).filter(Boolean);
  let byRequest = new Map(); let standalone = heldCands;
  try { ({ byRequest, standalone } = await foldHeld(supabase, heldCands, deps)); } catch (e) { out.error = `${out.error ? `${out.error}; ` : ''}fold: ${e.message}`; }
  out.folded = [...byRequest.values()].reduce((n, e) => n + e.held.length, 0);
  const cands = []; const seen = new Set();
  for (const o of rows) {
    if (seen.has(o.id)) continue; seen.add(o.id);
    const e = byRequest.get(o.id);
    const c = (e && followUpCandidate(o, e.held)) || candidateOf(o, { oneBusinessDayAgo, now });
    if (c && c.kind === 'request') cands.push(c);
  }
  for (const [id, e] of byRequest) { if (seen.has(id)) continue; seen.add(id); const c = followUpCandidate(e.objective, e.held); if (c) cands.push(c); }
  for (const c of standalone) { if (seen.has(c.objective.id)) continue; seen.add(c.objective.id); cands.push(c); }
  // Within a rank, the earliest due first (the step's own due date), then the oldest.
  const dueOf = (c) => String(c.objective.next_action_due || '9999');
  cands.sort((a, b) => (RANK[a.why] - RANK[b.why]) || dueOf(a).localeCompare(dueOf(b)) || String(a.objective.created_at).localeCompare(String(b.objective.created_at)));
  if (dryRun) { out.candidates = cands.map((c) => ({ objective_id: c.objective.id, owner: c.objective.owner_persona, why: c.why, held: c.held.length, unchanged: !!(c.last && c.last.fp === c.fp) })); return out; }
  for (const c of cands) {
    out.checked++;
    if (c.last && c.last.fp === c.fp) { out.skipped_unchanged++; continue; }
    if (out.rerun >= limit || Date.now() - started > budgetMs) { out.deferred++; continue; }
    out.rerun++;
    try { out.results.push(await rerunOne(supabase, c, deps)); }
    catch (e) { out.results.push({ objective_id: c.objective.id, why: c.why, action: 'escalate', reason: e.message }); }
  }
  return out;
}

module.exports = { intervene, rerunOne, candidateOf, followUpCandidate, foldHeld, fingerprintOf, STALL_STATES, NEVER_WORKED_MINUTES };
