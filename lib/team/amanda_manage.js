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
//   held reply        a teammate's held reply (held_reply:<persona>:...) on a request or a message
// Amanda re-runs the OWNER's working engine (lib/team/inbox_answer.answerInbound) on the original message, ONCE per
// state: the request's state, its records and the held reasons are fingerprinted, and an unchanged fingerprint is
// skipped (no endless retries). The held reasons (the send gate's own words) are fed in so the teammate corrects
// what was wrong. The result goes through the owner's internal send gate (internal_replies.handleInternal, the
// completion-evidence rule) and is recorded on the request. Only a re-run that fails, or work that is genuinely
// blocked, is escalated (the oversight monitor item, high priority). Nothing here posts or sends on its own: the
// teammate's engine and send gate decide.
// ============================================================================
const crypto = require('crypto');
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const STALL_STATES = ['received', 'prepared', 'blocked'];
const NEVER = new Set(['claire', 'isabella', 'mei', 'priya', 'tessa', 'general']);

/** PURE: the fingerprint of what a re-run would act on. */
function fingerprintOf({ state = null, records = {}, reasons = [], historyLength = 0 } = {}) {
  return crypto.createHash('sha256').update(JSON.stringify([state, records || {}, [...(reasons || [])].sort(), historyLength])).digest('hex').slice(0, 16);
}

/** PURE: is this objective a stalled request or a held reply Amanda should re-run, and with what? -> spec | null */
function candidateOf(o, { oneBusinessDayAgo }) {
  if (!o || NEVER.has(o.owner_persona)) return null;
  const refs = o.subject_refs || {};
  const req = refs.request;
  if (req && STALL_STATES.includes(req.state) && String(o.last_activity_at || o.updated_at || o.created_at) < oneBusinessDayAgo && req.thread) {
    const reasons = req.blocker ? [`blocked: ${req.blocker.what || ''} ${req.blocker.why || ''}`.trim()] : [];
    return { kind: 'request', objective: o, thread: req.thread, reasons, fp: fingerprintOf({ state: req.state, records: req.records, reasons, historyLength: (req.history || []).length }), last: refs.amanda_rerun || null };
  }
  if (refs.kind === 'held_reply' && (refs.email_id || refs.internet_message_id) && !['external', 'backlog', 'tracked'].includes(refs.held_kind)) {
    const reasons = refs.reasons || [];
    return { kind: 'held', objective: o, thread: { inbound_id: refs.email_id, internet_message_id: refs.internet_message_id }, reasons, fp: fingerprintOf({ state: `held:${refs.held_kind}`, records: { draft_queue_id: refs.draft_queue_id || null }, reasons }), last: refs.amanda_rerun || null };
  }
  return null;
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
  // A bank-statement request is re-run through Kat's statement intake (deterministic, idempotent), never the answer engine.
  if (c.kind === 'request' && o.subject_refs && o.subject_refs.bank_statements) {
    const { data: cur } = await supabase.from('objectives').select('subject_refs').eq('id', o.id).maybeSingle();
    await supabase.from('objectives').update({ subject_refs: { ...((cur && cur.subject_refs) || o.subject_refs), amanda_rerun: { fp: c.fp, at: new Date().toISOString(), outcome: 'statement_intake' } } }).eq('id', o.id);
    return (deps.statementIntake || require('../banking/statement_intake')).rerunForObjective(supabase, o);
  }
  const IA = deps.inboxAnswer || require('./inbox_answer');
  const WR = require('./work_requests');
  const stamp = async (outcome) => {
    const { data: cur } = await supabase.from('objectives').select('subject_refs').eq('id', o.id).maybeSingle();
    await supabase.from('objectives').update({ subject_refs: { ...((cur && cur.subject_refs) || o.subject_refs || {}), amanda_rerun: { fp: c.fp, at: new Date().toISOString(), outcome } } }).eq('id', o.id);
  };
  // Claim the fingerprint first: a crash mid-run is never retried on the same state.
  await stamp('started');
  const inbound = await originalMessage(supabase, c.thread);
  if (!inbound) { await stamp('no_message'); return { objective_id: o.id, action: 'escalate', reason: 'the original message is not on file' }; }
  const note = `AMANDA (your manager) is re-running this ${c.kind === 'held' ? 'held reply' : 'stalled assignment'}. ${c.reasons.length ? `What stopped it: ${c.reasons.join('; ')}. ` : ''}Do the work with your tools now and report only what the records show (exact ids). If a step has no tool, say so plainly.`;
  const req = WR.requestOf(o);
  const d = await IA.answerInbound({ supabase, persona, email: inbound, text: `${req ? req.summary : ''}\n\n${note}`.trim(), deps: { ...(deps.answerDeps || {}), resume: req ? o : null, resumeTrigger: 'record', resumeRecord: note } });
  if (!d || !d.draftable || !String(d.body || '').trim()) { await stamp('engine_failed'); return { objective_id: o.id, action: 'escalate', reason: 'the engine produced nothing' }; }
  const draft = { subject: d.subject, body: d.body, careful: !!d.careful, status: 'pending', persona, review_hint: d.review_hint || null, ...IA.draftFields(d) };
  if (d.hold) { await stamp('held_again'); if (req) await WR.event(supabase, o.id, 'amanda', 'note', `Amanda re-ran ${persona}; still held (${short(d.hold, 200)}): ${short(d.body, 400)}`); return { objective_id: o.id, action: 'escalate', reason: `held again: ${d.hold}` }; }
  const r = await (deps.handleInternal || require('../amanda/internal_replies').handleInternal)({ supabase, inbound, draft, claimSuffix: `amanda_rerun:${o.id}:${c.fp.slice(0, 8)}`, deps: deps.gateDeps || {} });
  const sent = r && r.action === 'sent';
  await stamp(sent ? 'sent' : `gate_${(r && r.action) || 'unknown'}`);
  if (req) await WR.event(supabase, o.id, 'amanda', sent ? 'message_out' : 'note', sent ? `Amanda re-ran ${persona}; the reply went out in the thread through the send gate.` : `Amanda re-ran ${persona}; the send gate did not send it (${(r && r.action) || '?'}: ${((r && r.reasons) || []).join('; ').slice(0, 200)}).`);
  if (c.kind === 'held' && sent) { try { await require('./held_replies').closeHeld(supabase, o.id, 'sent after Amanda re-ran the teammate'); } catch (_) { /* best effort */ } }
  return { objective_id: o.id, action: sent ? 'sent' : 'escalate', reason: sent ? null : `send gate: ${(r && r.action) || '?'}`, state: d.answer_engine && d.answer_engine.request && d.answer_engine.request.state };
}

/** Amanda's intervention pass. rows: the sweep's open teammate objectives. -> { checked, rerun, skipped_unchanged, results } */
async function intervene(supabase, { rows = [], oneBusinessDayAgo, limit = 8, deps = {} } = {}) {
  const out = { checked: 0, rerun: 0, skipped_unchanged: 0, results: [] };
  let held = [];
  try {
    const { data, error } = await supabase.from('objectives').select('id, title, status, owner_persona, community_id, subject_key, subject_refs, next_action_due, created_at, updated_at, last_activity_at').like('subject_key', 'held_reply:%').in('status', ['open', 'waiting_human']).limit(100);
    if (error) throw new Error(error.message);
    held = data || [];
  } catch (e) { out.error = `held replies: ${e.message}`; }
  const seen = new Set();
  for (const o of [...rows, ...held]) {
    if (seen.has(o.id)) continue; seen.add(o.id);
    const c = candidateOf(o, { oneBusinessDayAgo });
    if (!c) continue;
    out.checked++;
    if (c.last && c.last.fp === c.fp) { out.skipped_unchanged++; continue; }
    if (out.rerun >= limit) break;
    out.rerun++;
    try { out.results.push(await rerunOne(supabase, c, deps)); }
    catch (e) { out.results.push({ objective_id: o.id, action: 'escalate', reason: e.message }); }
  }
  return out;
}

module.exports = { intervene, rerunOne, candidateOf, fingerprintOf, STALL_STATES };
