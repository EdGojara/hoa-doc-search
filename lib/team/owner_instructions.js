// ============================================================================
// lib/team/owner_instructions.js  (Ed 2026-12-02; general recorder Ed 2026-12-03)
// ----------------------------------------------------------------------------
// Ed 2026-12-03: "Establish a standard way for my instructions through Claude Code to become tracked assignments for
// any AI teammate. Preserve the original instruction and its source. Do not fabricate approvals in my name or bypass
// existing authorization requirements."
//
// An owner instruction is an objective (the existing task system; no parallel one):
//   subject_key   owner_instruction:<action>:<persona>:<target>   (one open assignment per persona, action and target;
//                 a later instruction on the same assignment attaches to it, with its own source)
//   owner         the teammate; accountable Amanda; next action and due date
//   subject_refs  { kind 'owner_instruction', action, persona, target_id, request, instruction (Ed's words, verbatim),
//                   source { channel 'owner_chat', session_id, message_uuid, message_timestamp, line_sha256,
//                   prev_line_sha256, quote }, instructions [every attached instruction with its source],
//                   provenance 'claude_code_assisted', recorded_by, constraints, state, attempts, result }
// An instruction is NOT an approval: no approver, authorized_by or approved_by field is ever written, and the work
// goes through the teammate's own code and the existing authorization (standing authority, owner requests).
// Recorded only through scripts/record_owner_instruction.js, which verifies Ed's line in the transcript first
// (lib/authorization/owner_chat.verifyLine: his genuine message, the quote verbatim, its age and chain).
//
// The teammate's own code carries the work out, under its own provenance, never Claude Code:
//   charge_correction            Kat's one correction in a charge request's thread (kat_charge_requests.correction)
//   portfolio_interest_review    Kat's portfolio interest review (lib/accounting/interest_review)
//   work_request                 ANY teammate: its answer engine (lib/team/answer_engine) with its normal tools and
//                                Ed's principal, given the request and Ed's words; the answer and steps are recorded
//                                as objective events; done only when the teammate resolves it with evidence
//   external_message             a NEW outside message from the teammate's own mailbox on Ed's instruction naming the
//                                recipient (lib/team/initiate_external: role, authority, screens, send check, audit)
//   thread_reply                 a REPLY, in its own thread, to an email already in the teammate's mailbox, on Ed's
//                                instruction naming its sender (lib/team/owner_thread_reply over lib/email/reply)
//   policy_fee_correction        Kat's documented policy fee corrections (lib/accounting/policy_fee_corrections): each
//                                charge through the gate, posted only under her standing authority; done when every
//                                charge is posted (verified in the correction log) or refused on a finding
// Bounded: at most MAX_ATTEMPTS runs per assignment; work that cannot finish (the same need twice, authority not granted,
// a migration not applied) waits with its reason and Amanda is told (an 'escalated' event, accountable_persona amanda).
// Waiting work is re-run only when its wake condition holds (a cheap check), and after the work it depends on is done.
// Picked up by Amanda's oversight sweep (builder_arc_deadlines, 640 lease) and once after a start: ONE indexed read,
// nothing done when nothing is pending; single runner through its own lease.
// ============================================================================
const crypto = require('crypto');

const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const must = async (q, w) => { const { data, error } = await q; if (error) throw new Error(`${w}: ${error.message}`); return data; };
const MAX_ATTEMPTS = 3;
const RECORDED_BY = "Claude Code recorded Ed's chat instruction";
// Never written by the recorder: an instruction is not an approval.
const APPROVER_FIELDS = ['approver', 'approved_by', 'authorized_by', 'authorised_by', 'approval', 'approved_at', 'authorized_at', 'authorization_id', 'reviewer'];
const DOMAINS = ['ap', 'legal', 'violations', 'acc', 'board', 'accounting', 'communications', 'ops'];
const PRIORITIES = ['critical', 'high', 'normal', 'low'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const fingerprint = (x) => crypto.createHash('sha256').update(JSON.stringify(x == null ? null : x)).digest('hex').slice(0, 16);
const subjectKey = (action, persona, target) => short(`owner_instruction:${action}:${persona}:${target}`, 200);

// Refusal reasons of a policy correction that a later run can clear (not a finding about the charge).
const TRANSIENT = /migration 649|accounting period|standing authority|not covered|not prepared|run is |no_standing_authority|class_not_covered|awaiting/i;

function engineClient(deps = {}) {
  if (deps.anthropic !== undefined) return deps.anthropic;
  return process.env.ANTHROPIC_API_KEY ? new (require('../ai/anthropic'))({ apiKey: process.env.ANTHROPIC_API_KEY }) : null;
}

async function ownerPrincipalFor(supabase, deps = {}) {
  if (deps.principal) return deps.principal;
  const id = await require('../amanda/context').ownerUserId(supabase);
  if (!id) throw new Error('the owner account was not found; the work runs under the owner principal');
  return require('../lookups/principal').ownerPrincipal({ user: { id }, full_name: 'Ed' });
}

/** The text the teammate is given: the request, Ed's words verbatim, and the standing constraints. */
function brief(ins) {
  if (ins.kind === 'delegation') return require('./delegations').brief(ins);
  const all = (ins.instructions && ins.instructions.length ? ins.instructions : [{ instruction: ins.instruction, source: ins.source }]);
  return [
    `Ed assigned you this work (recorded in trustEd from his own words; it is an instruction, not an approval: anything that needs his or the board's approval still goes through the normal approval).`,
    `THE WORK: ${ins.request || ins.title || ins.action}`,
    ...all.map((x, i) => `ED'S WORDS${all.length > 1 ? ` (${i + 1})` : ''}, ${String((x.source && x.source.message_timestamp) || '').slice(0, 16)}: "${x.instruction}"`),
    ...(ins.constraints && ins.constraints.length ? [`CONSTRAINTS (Ed's): ${ins.constraints.map((c) => `- ${c}`).join('\n')}`] : []),
    'Do the work with your own tools and records. Report what you found and what you did, with the record for each fact (ids, amounts, dates, documents). Say plainly what you could not verify and what is still needed, and from whom. Never contact a board or a homeowner about this unless the work says to.',
  ].join('\n\n');
}

const ACTIONS = {
  async charge_correction(supabase, ins) { return require('./kat_charge_requests').correction(supabase, ins.target_id, { instruction: ins.instruction }); },
  async portfolio_interest_review(supabase) {
    const IR = require('../accounting/interest_review');
    const r = await IR.runReview(supabase, { fiscal_year: 2027 });
    const cutoffs = await IR.confirmCutoffs(supabase, { fiscal_year: 2027, report: r.report });
    return { ok: true, objective_id: r.objective_id, associations: r.report.associations.map((a) => ({ code: a.code, status: a.status || 'reviewed', authorization_id: a.authorization_id || null, catch_up: a.catch_up && a.catch_up.run_id, runs: (a.runs || []).map((x) => x.run_id) })), cutoffs };
  },

  /** Any teammate's answer engine on the assignment. Done only when resolved with evidence (or completed work). */
  async work_request(supabase, ins, deps = {}) {
    const E = deps.engine || require('./answer_engine');
    const anthropic = engineClient(deps);
    if (!anthropic) return { ok: false, wait: 'no model client', retry: true };
    const principal = await ownerPrincipalFor(supabase, deps);
    const collect = [];
    const r = await E.answer({ supabase, anthropic, persona: ins.persona, principal, question: brief(ins), channel: 'app',
      asker: ins.kind === 'delegation' ? { persona: ins.delegated_by || 'amanda', name: 'Amanda (delegated work)' } : { kind: 'owner', name: 'Ed (his recorded instruction)' }, community: ins.community || null,
      deps: { dryRun: !!deps.dryRun, workDeps: { ...(deps.workDeps || {}), collect, ownerInstruction: ins.objective_id || null } } });
    const evidence = (r.evidence || []).slice(0, 20);
    const steps = (r.work_steps || []).map((s) => ({ tool: s.tool, ok: s.ok, error: s.error, blocked: s.blocked }));
    const completedWork = steps.some((s) => s.ok) && !(r.needs || []).length;
    let done = !!(r.ok !== false && ((r.resolved && evidence.length) || completedWork));
    // A delegation that names its expected posting is done only when that posting is on the homeowner ledger.
    let ledger = null;
    if (done && ins.kind === 'delegation' && ins.expect && !deps.dryRun) {
      ledger = await (deps.verifyPosted || require('./delegations').verifyPosted)(supabase, { expect: ins.expect, community_id: ins.community_id || null, opened_at: ins.opened_at || null });
      if (!ledger.posted) done = false;
    }
    if (ledger && !ledger.posted) return { ok: false, answer: short(r.answer, 6000), evidence, needs: (r.needs || []).slice(0, 10), steps, records: r.work_records || {}, ledger, wait: `not verified: ${ledger.reason}`, retry: true };
    return { ...(ledger ? { ledger } : {}), ok: done, answer: short(r.answer, 6000), evidence, needs: (r.needs || []).slice(0, 10), steps, records: r.work_records || {}, collected: collect.slice(0, 10),
      ...(done ? {} : { wait: (r.needs || []).length ? `needs: ${(r.needs || []).join('; ')}` : (r.error || 'not resolved with evidence'), retry: true }) };
  },

  /** A NEW outside message the owner instructed, from the teammate's own mailbox (lib/team/initiate_external). */
  async external_message(supabase, ins, deps = {}) { return require('./initiate_external').initiate(supabase, ins, deps); },

  /** ONE question to ONE named staff member for a website inquiry, tracked until answered (lib/team/internal_request, Ed 2026-12-05). */
  async internal_request(supabase, ins, deps = {}) { return require('./internal_request').request(supabase, ins, deps); },

  /** A REPLY in an existing thread of the teammate's own mailbox, on the owner's instruction (lib/team/owner_thread_reply). */
  async thread_reply(supabase, ins, deps = {}) { return require('./owner_thread_reply').reply(supabase, ins, { principal: await ownerPrincipalFor(supabase, deps), ...deps }); },

  /** Amanda tells the staff member who prints that the owner-released statement file is ready (lib/statements/print_handoff). */
  async statement_print_handoff(supabase, ins, deps = {}) { return require('../statements/print_handoff').handoff(supabase, ins, deps); },

  /** Kat's documented policy fee corrections: the gate, her standing authority, the correction log. */
  async policy_fee_correction(supabase, ins, deps = {}) {
    const PFC = deps.pfc || require('../accounting/policy_fee_corrections');
    const p = ins.params || {};
    const claims = (p.charges || []).map((c) => ({ ...c, section: p.policy_section, quote: p.policy_quote, policy_document_id: p.policy_document_id || null }));
    if (!p.community_id || !claims.length) return { ok: false, error: 'the assignment names no association or charges' };
    const ids = claims.map((c) => c.original_transaction_id);
    const before = await PFC.postedFor(supabase, ids);
    const todo = claims.filter((c) => !before.has(c.original_transaction_id));
    const prepared = todo.length ? await PFC.prepareCorrections(supabase, { community_id: p.community_id, claims: todo, by: { provenance: 'teammate_independent', executor: `owner_instruction:${String(ins.objective_id || '').slice(0, 8)}` }, deps }) : { corrections: [], run: null };
    const posted = await PFC.postedFor(supabase, ids);
    const per = ids.map((id) => {
      if (posted.has(id)) { const x = posted.get(id); return { original_transaction_id: id, outcome: 'posted', reference: x.reference, correction_cents: x.correction_cents, link_id: x.id }; }
      const c = (prepared.corrections || []).find((y) => y.original_transaction_id === id) || { outcome: 'not_run', reasons: [] };
      const reasons = c.reasons || [];
      const finding = c.outcome === 'refused' && reasons.length && reasons.every((t) => !TRANSIENT.test(t));
      return { original_transaction_id: id, outcome: finding ? 'not_corrected' : c.outcome, reasons, computed: c.computed || null };
    });
    const open = per.filter((x) => !['posted', 'not_corrected'].includes(x.outcome));
    const result = { ok: !open.length, charges: per, run: prepared.run || null };
    if (open.length) Object.assign(result, { wait: open.map((x) => `${x.original_transaction_id.slice(0, 8)} ${x.outcome}: ${(x.reasons || []).join('; ') || 'pending'}`).join(' | '), retry: false, wake: 'policy_ready' });
    return result;
  },
};

/** Cheap wake checks for waiting work (no engine, no posting). */
const WAKE = {
  async policy_ready(supabase, ins, deps = {}) {
    const p = ins.params || {};
    const { error } = await supabase.from('journal_entry_corrections').select('original_txn_id').eq('kind', 'policy_fee_correction').limit(1);
    if (error) return false;
    const SA = deps.standing || require('../authorization/standing');
    return !!(await SA.covers(supabase, 'kat', 'policy_fee_correction', p.community_id || null));
  },
};

/**
 * Record Ed's verified instruction as a tracked assignment (or attach it to the open one).
 * evidence: the owner_chat evidence from verifyLine (required; this function never verifies a transcript itself).
 */
async function record(supabase, spec = {}) {
  for (const k of Object.keys(spec)) if (APPROVER_FIELDS.includes(k)) throw new Error(`${k}: an instruction is not an approval; no approver field is recorded`);
  const { persona, action, target_id, title, request, evidence, community_id = null, domain = null, priority = 'normal', next_action, next_action_due = null,
    depends_on = [], constraints = [], params = null, related_objective_id = null } = spec;
  const Cap = require('./capabilities');
  if (!persona || !Cap.personaFor(persona)) throw new Error(`unknown teammate ${persona}`);
  if (!ACTIONS[action]) throw new Error(`unknown action ${action} (${Object.keys(ACTIONS).join(', ')})`);
  if (!target_id || String(target_id).length > 120) throw new Error('target_id is required (what the work is about)');
  if (!evidence || evidence.channel !== 'owner_chat' || !evidence.message_uuid || !evidence.session_id || !evidence.line_sha256 || !String(evidence.instruction_text || '').trim()) {
    throw new Error("the instruction's verified source is required (owner_chat evidence from verifyLine)");
  }
  if (domain && !DOMAINS.includes(domain)) throw new Error(`domain must be one of ${DOMAINS.join(', ')}`);
  if (!PRIORITIES.includes(priority)) throw new Error(`priority must be one of ${PRIORITIES.join(', ')}`);
  if (community_id && !UUID.test(community_id)) throw new Error('community_id must be a uuid');
  for (const d of depends_on) if (!UUID.test(String(d))) throw new Error('depends_on names objective ids');
  if (action === 'external_message') require('./initiate_external').validateSpec({ persona, params });
  if (action === 'thread_reply') require('./owner_thread_reply').validateSpec({ persona, params });
  if (action === 'internal_request') require('./internal_request').validateSpec({ persona, params });
  if (action === 'policy_fee_correction' && persona !== 'kat') throw new Error('policy fee corrections are Kat\'s class');
  const source = { channel: 'owner_chat', session_id: evidence.session_id, message_uuid: evidence.message_uuid, parent_uuid: evidence.parent_uuid || null, message_timestamp: evidence.message_timestamp,
    line_sha256: evidence.line_sha256, prev_line_sha256: evidence.prev_line_sha256 || null, line_index: evidence.line_index, quote: evidence.quote };
  const entry = { instruction: String(evidence.instruction_text), source, recorded_at: new Date().toISOString() };
  const key = subjectKey(action, persona, target_id);
  const open = await must(supabase.from('objectives').select('id, status, subject_refs').eq('subject_key', key).not('status', 'in', '(resolved,closed)').limit(1), 'open assignment');
  if (open.length) {
    const o = open[0]; const ins = o.subject_refs || {};
    const list = Array.isArray(ins.instructions) ? ins.instructions : [];
    if (list.some((x) => x.source && x.source.message_uuid === source.message_uuid) || (ins.source && ins.source.message_uuid === source.message_uuid)) return { id: o.id, attached: false, duplicate: true };
    const merged = [...new Set([...(ins.constraints || []), ...constraints.map((c) => short(c, 500))])];
    const next = { ...ins, instructions: [...list, entry], constraints: merged, ...(params ? { params } : {}), ...(request ? { request: short(request, 3000) } : {}),
      state: ins.state === 'running' ? 'running' : 'pending', attempts: ins.state === 'running' ? ins.attempts : 0 };
    await must(supabase.from('objectives').update({ subject_refs: next, status: 'open', blocked_reason: null, ...(next_action ? { next_action: short(next_action, 300), next_action_due } : {}), updated_at: new Date().toISOString() }).eq('id', o.id).select('id'), 'attach instruction');
    await require('./objectives').appendEvent(supabase, o.id, { actor: 'ed', kind: 'message_in', summary: short(`Ed's further instruction (${source.message_timestamp}, session ${source.session_id}, message ${source.message_uuid}): "${entry.instruction}". ${RECORDED_BY}.`, 4000) });
    return { id: o.id, attached: true };
  }
  const refs = { kind: 'owner_instruction', action, persona, target_id: String(target_id), title: short(title, 200), request: short(request, 3000), instruction: entry.instruction, source,
    instructions: [entry], provenance: 'claude_code_assisted', recorded_by: RECORDED_BY, constraints: constraints.map((c) => short(c, 500)), params: params || null,
    related_objective_id: related_objective_id || null, state: 'pending', attempts: 0 };
  const now = new Date().toISOString();
  const rows = await must(supabase.from('objectives').insert({ title: short(`Owner instruction: ${title || request || action}`, 200), goal: short(request || title, 500), objective_type: 'other', owner_persona: persona,
    accountable_persona: 'amanda', domain, priority, community_id, status: 'open', record_ownership: 'mixed', wake_reason: 'human_request', subject_key: key, subject_refs: refs,
    depends_on: depends_on.length ? depends_on : null, next_action: short(next_action || `${persona}: ${request || title}`, 300), next_action_due, opened_at: now, last_activity_at: now }).select('id'), 'record assignment');
  const id = rows[0].id;
  await require('./objectives').appendEvent(supabase, id, { actor: 'ed', kind: 'opened', summary: short(`Ed's instruction (${source.message_timestamp}, session ${source.session_id}, message ${source.message_uuid}, line sha256 ${source.line_sha256.slice(0, 16)}): "${entry.instruction}". Assigned to ${persona}; Amanda accountable. ${RECORDED_BY}; not an approval.`, 4000) });
  if (related_objective_id) await require('./objectives').appendEvent(supabase, related_objective_id, { actor: 'amanda', kind: 'note', summary: short(`Linked owner instruction ${id} (${persona}): ${request || title}`, 1000) });
  return { id, attached: false };
}

async function dependenciesDone(supabase, ids) {
  if (!ids || !ids.length) return true;
  const rows = await must(supabase.from('objectives').select('id, status').in('id', ids).limit(ids.length), 'dependencies');
  return rows.length === ids.length && rows.every((r) => ['resolved', 'closed'].includes(r.status));
}

// A stall on an error the code threw (not a need, a wait or a finding) is re-run once after a new deploy: the fix of that
// error is a changed blocker. At most CODE_RETRIES times per assignment; the same error again stalls it again.
const CODE_RETRIES = 2;
const deployedCommit = (deps = {}) => (deps.commit !== undefined ? deps.commit : process.env.RENDER_GIT_COMMIT || null);
function codeRetryDue(ins, commit) {
  const r = ins && ins.result;
  return !!(ins && ins.state === 'stalled' && commit && r && r.error && !(r.needs || []).length && !r.wake
    && ins.stalled_commit !== commit && Number(ins.code_retries || 0) < CODE_RETRIES);
}

// A run claimed by a server that stopped (a deploy or restart mid-run) stays 'running' with no one working it. After the
// runner's lease has expired it is taken up again, as one more attempt (bounded by MAX_ATTEMPTS like any other).
const STALE_RUNNING_MS = 1800 * 1000;
function staleRunning(ins, now = Date.now()) {
  return !!(ins && ins.state === 'running' && ins.started_at && now - Date.parse(ins.started_at) > STALE_RUNNING_MS);
}

async function runPending(supabase, { limit = 5, deps = {} } = {}) {
  const commit = deployedCommit(deps);
  const rows = await must(supabase.from('objectives').select('id, subject_refs, depends_on').or('subject_key.like.owner_instruction:%,subject_key.like.delegation:%').in('status', ['open', 'waiting_human', 'waiting_third_party']).order('created_at', { ascending: true }).limit(50), 'owner instructions');
  const cands = rows.filter((o) => o.subject_refs && ['owner_instruction', 'delegation'].includes(o.subject_refs.kind) && (['pending', 'waiting'].includes(o.subject_refs.state) || codeRetryDue(o.subject_refs, commit) || staleRunning(o.subject_refs, deps.now || Date.now())) && ACTIONS[o.subject_refs.action]);
  if (!cands.length) return { pending: 0 };
  const holder = `owner_instructions:${process.pid}:${crypto.randomUUID()}`;
  const lease = await supabase.rpc('scheduler_try_lease', { p_job: 'owner_instructions', p_holder: holder, p_ttl_seconds: 1800 });
  if (lease.error || lease.data !== true) return { pending: cands.length, skipped: 'another runner holds the lease' };
  const out = [];
  try {
    for (const o of cands) {
      if (out.length >= limit) break;
      const retryOnFix = o.subject_refs.state === 'stalled';
      const interrupted = o.subject_refs.state === 'running';
      const ins = retryOnFix ? { ...o.subject_refs, code_retries: Number(o.subject_refs.code_retries || 0) + 1, attempts: MAX_ATTEMPTS - 1 }
        : interrupted ? { ...o.subject_refs, attempts: Number(o.subject_refs.attempts || 0) + 1, history: [...(o.subject_refs.history || []), { at: new Date().toISOString(), attempt: Number(o.subject_refs.attempts || 0) + 1, ok: false, fp: 'interrupted' }].slice(-10) }
          : o.subject_refs;
      if (interrupted && ins.attempts >= MAX_ATTEMPTS) {
        await supabase.from('objectives').update({ subject_refs: { ...ins, state: 'stalled', result: { ok: false, error: 'interrupted: the server stopped while this ran' } }, status: 'waiting_human', blocked_reason: 'interrupted: the server stopped while this ran', next_action: `Amanda: ${ins.persona || 'kat'} could not finish (interrupted ${MAX_ATTEMPTS} times)`, updated_at: new Date().toISOString() }).eq('id', o.id).eq('subject_refs->>state', 'running');
        continue;
      }
      if (!(await dependenciesDone(supabase, Array.isArray(o.depends_on) ? o.depends_on : []))) continue;
      if (ins.state === 'waiting') {
        const w = ins.wake && WAKE[ins.wake];
        if (!w || !(await w(supabase, ins, deps))) continue;
      }
      // Claimed before it runs (compare-and-set on the state): never twice.
      const claim = await supabase.from('objectives').update({ subject_refs: { ...ins, state: 'running', started_at: new Date().toISOString() } }).eq('id', o.id).eq('subject_refs->>state', o.subject_refs.state).select('id');
      if (claim.error || !(claim.data || []).length) continue;
      const attempts = Number(ins.attempts || 0) + 1;
      let result;
      try { result = await ACTIONS[ins.action](supabase, { ...ins, objective_id: o.id }, deps); } catch (e) { result = { ok: false, error: short(e.message, 500), retry: true }; }
      const now = new Date().toISOString();
      const done = !!(result && result.ok !== false);
      const persona = ins.persona || 'kat';
      const history = [...(ins.history || []), { at: now, attempt: attempts, ok: done, fp: fingerprint(result && (result.wait || result.error || result.needs)) }].slice(-10);
      if (done) {
        await supabase.from('objectives').update({ subject_refs: { ...ins, state: 'done', attempts, history, finished_at: now, result }, status: 'resolved', closed_at: now, closed_reason: short(`done: ${ins.action}`, 200), next_action: null, next_action_due: null, blocked_reason: null, updated_at: now }).eq('id', o.id);
      } else {
        // Waiting (a wake condition), retried (bounded, and never on the same need twice), or handed to Amanda.
        const same = history.length >= 2 && history[history.length - 1].fp === history[history.length - 2].fp;
        const why = short((result && (result.wait || result.error)) || 'not finished', 500);
        let state; let status; let next;
        if (result && result.wake) { state = 'waiting'; status = 'waiting_human'; next = `waiting: ${why}`; }
        else if (result && result.retry && attempts < MAX_ATTEMPTS && !same) { state = 'pending'; status = 'open'; next = `retry ${attempts + 1}/${MAX_ATTEMPTS}: ${why}`; }
        else { state = 'stalled'; status = 'waiting_human'; next = `Amanda: ${persona} could not finish (${why})`; }
        await supabase.from('objectives').update({ subject_refs: { ...ins, state, wake: state === 'waiting' ? result.wake : null, attempts, history, finished_at: now, result, stalled_commit: state === 'stalled' ? commit : null }, status, blocked_reason: state === 'pending' ? null : why, next_action: short(next, 300), updated_at: now }).eq('id', o.id);
        if (state === 'stalled' || (state === 'waiting' && ins.state !== 'waiting')) {
          await supabase.from('objective_events').insert({ objective_id: o.id, actor: 'amanda', kind: 'escalated', summary: short(`${state === 'stalled' ? 'Stalled' : 'Waiting'} (attempt ${attempts}): ${why}`, 2000) });
        }
      }
      // The teammate's own report of the work, as its event (the answer, the evidence, the steps).
      const report = result && result.answer ? `${result.answer}${(result.evidence || []).length ? `\nEvidence: ${JSON.stringify(result.evidence).slice(0, 1500)}` : ''}` : JSON.stringify(result);
      await supabase.from('objective_events').insert({ objective_id: o.id, actor: persona, kind: done ? 'status_change' : 'note', summary: short(`${ins.action} ${done ? 'done' : 'not finished'}: ${report}`, 8000) });
      out.push({ id: o.id, action: ins.action, done, result });
    }
  } finally { try { await supabase.rpc('scheduler_release_lease', { p_job: 'owner_instructions', p_holder: holder }); } catch (_) { /* expires */ } }
  return { pending: cands.length, ran: out };
}

/** Once after a start: one read; nothing when nothing is pending. */
function startPending(supabase) {
  const t = setTimeout(() => { runPending(supabase).then((r) => { if (r.ran) console.log('[owner_instructions] after start', JSON.stringify(r.ran.map((x) => ({ id: x.id, action: x.action, done: x.done })))); }).catch((e) => console.warn('[owner_instructions] failed:', e.message)); }, 30000);
  if (t.unref) t.unref();
}

module.exports = { ACTIONS, WAKE, MAX_ATTEMPTS, CODE_RETRIES, codeRetryDue, staleRunning, RECORDED_BY, APPROVER_FIELDS, subjectKey, brief, record, runPending, startPending };
