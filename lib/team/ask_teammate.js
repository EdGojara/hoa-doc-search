// ============================================================================
// lib/team/ask_teammate.js  (Ed 2026-11-28: teammates ask each other, and own the question)
// ----------------------------------------------------------------------------
// Ed: "If she needs Kat, she should ask Kat, track the request, receive the
// findings and respond to the person who asked the question." Generalized: any AI
// teammate asks any other, on every channel (email, chat, voice, phone).
//
//   askTeammate   opens or attaches ONE tracked objective (owner = the asked
//                 teammate, accountable = the asker; lib/amanda/request.attachOrOpen,
//                 the same objectives / objective_events the manager sweep and
//                 Today already read), records the question, who asked, the channel
//                 and the source message, runs the asked teammate's answer engine
//                 (lib/team/answer_engine.js) under the ORIGINAL asker's principal,
//                 records the findings as an event, and closes the objective when
//                 resolved or leaves it open with a next_action (the follow-through
//                 stays visible). Returns the findings to the asker.
//   trackQuestion the same tracking for a question a teammate could not fully
//                 answer on their own (no hand-off): an open objective they own.
//
// Guard: no A -> B -> A, and at most answer_engine.MAX_DEPTH hops.
// deps.dryRun: nothing is written (live tests on real mail); the result says so.
// No new table: objectives is the tracker.
// ============================================================================
const crypto = require('crypto');
const Cap = require('./capabilities');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);

/** PURE: the depth / loop guard. -> null when allowed, else the reason. */
function guard({ from, to, chain = [] }) {
  const { MAX_DEPTH } = require('./answer_engine');
  const target = Cap.profile(to);
  if (!target) return `there is no teammate "${to}" who answers questions`;
  if (!target.askable) return `${to} does not take questions from the team`;
  if (to === from) return 'a teammate cannot ask themselves';
  const path = chain.length && chain[chain.length - 1] === from ? chain : [...chain, from];
  if (path.includes(to)) return `${to} is already working this question further up (${path.join(' -> ')}); answer with what you have`;
  if (path.length > MAX_DEPTH) return `this question has already been passed ${path.length - 1} time(s); answer with what you have`;
  return null;
}

function subjectKey({ owner, communityId, question }) {
  const norm = String(question || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w.length > 2).sort().join(' ');
  return `question:${owner}:${communityId || 'portfolio'}:${crypto.createHash('sha256').update(norm).digest('hex').slice(0, 16)}`;
}

async function event(supabase, objectiveId, actor, kind, summary, refMessageId = null) {
  const row = { objective_id: objectiveId, actor, kind, summary: String(summary || '').slice(0, 2000) };
  if (refMessageId && UUID.test(String(refMessageId))) row.ref_message_id = refMessageId;
  const { error } = await supabase.from('objective_events').insert(row);
  if (error) { console.warn('[ask_teammate] event failed', JSON.stringify({ objective_id: objectiveId, kind, error: error.message })); return `the ${kind} entry was not recorded (${error.message})`; }
  return null;
}

/** PURE: one-line summary of findings for the objective's history. */
function findingsSummary(owner, r) {
  const ev = (r.evidence || []).slice(0, 6).map((e) => [e.reference, e.date, e.amount != null ? `$${e.amount}` : null, e.account].filter(Boolean).join(' ')).join('; ');
  return `${owner} findings (${r.resolved ? 'resolved' : 'not fully resolved'}): ${short(r.answer, 1200)}${ev ? ` Evidence: ${ev}.` : ''}${r.needs && r.needs.length ? ` Still needed: ${r.needs.join('; ')}.` : ''}${r.proposed_actions && r.proposed_actions.length ? ` Proposed (not done): ${r.proposed_actions.map((a) => `${a.description} [${a.route}]`).join('; ')}.` : ''}`;
}

/**
 * Track a question: open or attach the objective, log the question and the findings, then close
 * it (resolved) or leave it open with the next action. Never throws.
 * -> { tracked, objective: { id, title, created, status } | null, warnings[] }
 */
async function trackQuestion(supabase, { owner, accountable, question, asker, channel, community = null, sourceMessageId = null, findings, dryRun = false }) {
  const warnings = [];
  if (dryRun) return { tracked: false, dry_run: true, objective: null, warnings: ['dry run: nothing was recorded'] };
  if (!supabase) return { tracked: false, objective: null, warnings: ['no database client'] };
  const R = require('../amanda/request');
  const p = Cap.profile(owner) || {};
  const ownerName = (Cap.personaFor(owner) || {}).name || owner;
  const nextAction = findings.resolved ? null : `${ownerName} to settle: ${(findings.needs || []).join('; ') || 'confirm the open part of the answer'}`.slice(0, 600);
  let tracked;
  try {
    tracked = await R.attachOrOpen(supabase, { subjectKey: subjectKey({ owner, communityId: community && community.id, question }), community, domain: p.domain_key || 'ops', title: `Question for ${ownerName}: ${short(question, 110)}`, nextAction, refs: { kind: 'question', asked_by: asker ? (asker.persona || asker.email || asker.name || null) : null, channel, source_message_id: sourceMessageId || null }, ownerPersona: owner, accountablePersona: accountable, wakeReason: 'human_request', warnings });
  } catch (e) { return { tracked: false, objective: null, warnings: [`could not track the question: ${e.message}`] }; }
  if (!tracked.obj) return { tracked: false, objective: null, warnings: [tracked.reason || 'could not track the question'] };
  const o = tracked.obj;
  const who = asker ? (asker.persona ? `${asker.persona}` : `${asker.name || asker.email || 'a colleague'}${asker.kind ? ` (${asker.kind})` : ''}`) : 'someone';
  const w1 = await event(supabase, o.id, accountable, 'note', `Question from ${who} by ${channel}${sourceMessageId ? ` (message ${sourceMessageId})` : ''}: ${short(question, 1500)}`, sourceMessageId);
  const w2 = await event(supabase, o.id, owner, 'note', findingsSummary(ownerName, findings));
  for (const w of [w1, w2]) if (w) warnings.push(w);
  let status = 'open';
  if (findings.resolved) {
    const { error } = await supabase.from('objectives').update({ status: 'resolved', closed_at: new Date().toISOString(), closed_reason: short(`Answered: ${findings.answer}`, 500), next_action: null, updated_at: new Date().toISOString(), last_activity_at: new Date().toISOString() }).eq('id', o.id);
    if (error) warnings.push(`the answered question could not be closed (${error.message})`);
    else { status = 'resolved'; const w = await event(supabase, o.id, owner, 'closed', `Answered and returned to ${accountable}.`); if (w) warnings.push(w); }
  } else if (!o.created) {
    const { error } = await supabase.from('objectives').update({ next_action: nextAction, updated_at: new Date().toISOString(), last_activity_at: new Date().toISOString() }).eq('id', o.id);
    if (error) warnings.push(`the next step could not be recorded (${error.message})`);
    else { const w = await event(supabase, o.id, owner, 'next_action', nextAction); if (w) warnings.push(w); }
  }
  return { tracked: true, objective: { id: o.id, title: o.title, created: !!o.created, status }, warnings };
}

/**
 * One teammate asks another. principal = the ORIGINAL asker's principal (the person whose question
 * this is); the asked teammate reads under it, never more.
 */
async function askTeammate({ supabase, anthropic, from, to, question, community = null, asker = null, principal, channel = 'email', chain = [], sourceMessageId = null, deps = {} } = {}) {
  const toKey = String(to || '').toLowerCase().trim();
  const blocked = guard({ from, to: toKey, chain });
  if (blocked) return { ok: false, error: 'not_asked', detail: blocked, resolved: false, needs: [], tracked: false };
  const q = short(question, 2000);
  if (!q) return { ok: false, error: 'question_required', resolved: false, tracked: false };
  let com = null;
  if (community && principal) {
    try { const r = await require('../lookups').resolveCommunity(principal, community); com = r.community || null; } catch (_) { com = null; }
  }
  const Engine = require('./answer_engine');
  const path = chain.length && chain[chain.length - 1] === from ? chain : [...chain, from];
  const findings = await (deps.answer || Engine.answer)({ supabase, anthropic, persona: toKey, principal, question: q, community: com ? com.name : community, asker: { persona: from, name: (Cap.personaFor(from) || {}).name || from, on_behalf_of: asker ? (asker.name || asker.email || null) : null, user_id: asker && asker.user_id }, channel, chain: path, deps: { runLookup: deps.runLookup, askTeammate: deps.askTeammate, dryRun: deps.dryRun, sourceMessageId } });
  // A failed engine run is still tracked: the question is open with the asked teammate.
  const t = await trackQuestion(supabase, { owner: toKey, accountable: from, question: q, asker: { persona: from }, channel, community: com, sourceMessageId, findings, dryRun: !!deps.dryRun });
  return {
    ok: !!findings.ok, teammate: toKey, answer: findings.answer, evidence: findings.evidence, resolved: !!findings.resolved, needs: findings.needs || [],
    proposed_actions: findings.proposed_actions || [], handoffs: findings.handoffs || [], error: findings.ok ? undefined : findings.error,
    tracked: t.tracked, objective: t.objective, dry_run: t.dry_run || undefined, warnings: t.warnings.length ? t.warnings : undefined,
    note: findings.resolved ? `${toKey} answered; the question is closed.` : t.tracked ? `${toKey} has not fully settled it; it stays open with ${toKey} as tracked work.` : t.dry_run ? 'dry run: not tracked' : 'not settled, and it could not be tracked',
  };
}

module.exports = { askTeammate, trackQuestion, guard, subjectKey, findingsSummary };
