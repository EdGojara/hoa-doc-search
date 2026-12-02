// ============================================================================
// lib/team/statement_prep_request.js  (Ed Gojara 2026-12-02: Amanda prepares the 2027 statement settings)
// ----------------------------------------------------------------------------
// Ed: "Use the $615, $719 and $1,500 rates for statement preparation and sample testing ... Continue
// preparing everything for printing, but do not generate final statement packages until I authorize them."
// And (12/2), approving the recommended settings: activity from August 1, 2026 with the balance forward;
// the due dates subject to the governing documents; Canyon Gate's notice referencing the due date shown
// on the individual statement; the CLMA disclosure retained.
//
// ONE request per association (an objective owned by Amanda, accountable Amanda), recorded by whoever
// relayed the owner's instruction (requestedBy, trigger provenance; "Claude Code on owner instruction"
// with his words verbatim). Picked up ONCE by Amanda's pipeline (claimed 'requested' -> 'working'),
// from her business-day oversight sweep (scheduler builder_arc_deadlines) and once after a server start:
//   1. she records the association's batch inputs (statement_runs.saveConfig, the same call as her
//      record_statement_batch_config tool), WITHOUT rate_approval and WITHOUT the insert approval
//      (both stay pending: final runs are refused until they are recorded);
//   2. she requests ONE sample preview of a few lots (statement_runs.requestRun, mode preview: never
//      approvable, never a full package). While the server has no licensed OCR-A font the sample waits
//      to be rendered locally (scripts/render_statement_run_local.js) through the same run.
// Nothing is approved, released, posted or mailed. Final runs remain the owner's own action.
// ============================================================================
'use strict';
const crypto = require('crypto');

const KIND = 'statement_prep';
const OPEN = ['open', 'waiting_resident', 'waiting_third_party', 'waiting_human'];
const PARAM_KEYS = ['rate_cents', 'due_date', 'activity_from', 'notice_text', 'disclosure', 'disclosure_approved', 'office_remit'];
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ''));

/** Record one preparation request. Never builds anything itself. -> { objective_id, created } | { error } */
async function requestPrep(supabase, { community_id, fiscal_year, params, sample_count = 5, balance_cutoff, requestedBy, ownerWords, triggerProvenance = 'claude_code_assisted' }) {
  const P = require('../provenance');
  if (!P.isProvenance(triggerProvenance)) return { error: `unknown provenance: ${triggerProvenance}` };
  if (!String(requestedBy || '').trim() || !String(ownerWords || '').trim()) return { error: 'requestedBy and the owner\'s words are required' };
  const clean = Object.fromEntries(Object.entries(params || {}).filter(([k]) => PARAM_KEYS.includes(k)));
  if (!(Number(clean.rate_cents) > 0) || !isDate(clean.due_date) || !String(clean.notice_text || '').trim()) return { error: 'rate_cents, due_date and notice_text are required' };
  if (clean.activity_from && !isDate(clean.activity_from)) return { error: 'activity_from must be YYYY-MM-DD' };
  if (!isDate(balance_cutoff)) return { error: 'balance_cutoff (YYYY-MM-DD) for the sample is required' };
  const n = Math.max(1, Math.min(25, Number(sample_count) || 5));
  const { data: c, error } = await supabase.from('communities').select('id, name').eq('id', community_id).maybeSingle();
  if (error || !c) return { error: error ? error.message : 'association not found' };
  // The rate must be the confirmed rate (rate history); the request never carries another number.
  const { data: rh, error: re } = await supabase.from('community_assessment_rate_history').select('annual_amount_cents').eq('community_id', c.id).eq('fiscal_year', Number(fiscal_year)).eq('owner_class', 'homeowner');
  if (re) return { error: re.message };
  if (!(rh || []).length || Number(rh[0].annual_amount_cents) !== Number(clean.rate_cents)) return { error: `rate ${clean.rate_cents} is not the confirmed ${fiscal_year} rate for ${c.name}` };
  const subjectKey = `${KIND}:${c.id}:${fiscal_year}:${crypto.createHash('sha256').update(JSON.stringify([clean, n, balance_cutoff])).digest('hex').slice(0, 16)}`;
  const refs = { kind: KIND, prep: { state: 'requested', community_id: c.id, community: c.name, fiscal_year: Number(fiscal_year), params: clean, sample_count: n, balance_cutoff,
    requested_by: requestedBy, owner_words: ownerWords, trigger_provenance: triggerProvenance, requested_at: new Date().toISOString(), history: [] } };
  const r = await require('../amanda/request').attachOrOpen(supabase, { subjectKey, community: { id: c.id }, domain: 'accounting',
    title: `Amanda: record the ${fiscal_year} statement settings for ${c.name} and request a ${n}-lot sample`,
    nextAction: `Amanda records the batch settings (rate approval and insert approval stay pending) and requests one ${n}-lot sample preview; no final run.`,
    ownerPersona: 'amanda', accountablePersona: 'amanda', wakeReason: 'human_request', refs });
  if (!r.obj) return { error: r.reason || 'not opened' };
  if (r.obj.created) await supabase.from('objective_events').insert({ objective_id: r.obj.id, actor: 'amanda', kind: 'note', summary: short(`Requested by ${requestedBy}. The owner's words: "${ownerWords}"`, 2000) });
  return { objective_id: r.obj.id, created: !!r.obj.created };
}

async function setPrep(supabase, o, patch, { fromState = null, status = null, closedReason = null } = {}) {
  const prev = (o.subject_refs || {}).prep || {};
  const next = { ...prev, ...patch, history: [...(prev.history || []), { at: new Date().toISOString(), state: patch.state || prev.state, note: patch.note || null }].slice(-20) };
  let q = supabase.from('objectives').update({ subject_refs: { ...(o.subject_refs || {}), prep: next }, last_activity_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    ...(status ? { status } : {}), ...(closedReason ? { closed_at: new Date().toISOString(), closed_reason: short(closedReason, 500) } : {}) }).eq('id', o.id);
  if (fromState) q = q.eq('subject_refs->prep->>state', fromState);
  const { data, error } = await q.select('id, subject_refs');
  if (error) throw new Error(`prep state: ${error.message}`);
  if (!data || !data.length) return null;
  o.subject_refs = data[0].subject_refs;
  return o;
}

/** Amanda carries out ONE claimed request. -> { state, config_id?, run_id?, error? } */
async function carryOut(supabase, o, deps = {}) {
  const SR = deps.statementRuns || require('../statements/statement_runs');
  const p = o.subject_refs.prep;
  // Amanda's own attribution (a teammate never carries Claude Code's name; who relayed the request is on the request).
  const by = { who: 'Amanda (AI COO), on owner instruction', provenance: 'teammate_with_human_approval', executor: 'teammate:amanda' };
  let configId = null;
  try {
    const r = await SR.saveConfig(supabase, { community_id: p.community_id, fiscal_year: p.fiscal_year, params: p.params, note: short(`Owner instruction 12/2 (relayed by ${p.requested_by}): "${p.owner_words}". Rate approval and insert approval pending.`, 1000), by });
    configId = r.config.id;
  } catch (e) {
    await setPrep(supabase, o, { state: 'held', note: `settings not recorded: ${e.message}` }, { status: 'waiting_human' });
    return { state: 'held', error: e.message };
  }
  let runId = null; let runNote = null;
  try {
    const r = await SR.requestRun(supabase, { community_id: p.community_id, fiscal_year: p.fiscal_year, mode: 'preview', balance_cutoff: p.balance_cutoff, by, sample: { count: p.sample_count } });
    runId = r.run ? r.run.id : r.run_id;
    if (r.run) {
      const font = await SR.fontAvailable(supabase);
      if (font) setImmediate(() => SR.executeRun(supabase, r.run.id).catch((e) => console.error('[statement_prep] sample build failed:', e.message)));
      runNote = font ? 'building on the server' : 'waiting to be rendered locally (server font license pending)';
    }
  } catch (e) { runNote = `sample not requested: ${e.message}`; }
  await setPrep(supabase, o, { state: 'done', config_id: configId, sample_run_id: runId, note: `settings ${configId}; sample ${runId || 'none'} (${runNote})` }, { status: 'resolved', closedReason: `Settings recorded (config ${configId}); sample preview ${runId || 'not requested'}: ${runNote}.` });
  try { await supabase.from('objective_events').insert({ objective_id: o.id, actor: 'amanda', kind: 'closed', summary: short(`Recorded the settings (config ${configId}; rate approval and insert approval pending) and requested sample ${runId || 'none'}: ${runNote}.`, 2000) }); } catch (_) { /* the state is recorded */ }
  try { require('../statements/readiness').refreshSoon(supabase, 'statement prep'); } catch (_) { /* the sweep refreshes it */ }
  return { state: 'done', config_id: configId, run_id: runId, note: runNote };
}

/** Amanda's pickup: every open request, each claimed once. */
async function runPending(supabase, deps = {}) {
  const out = { checked: 0, done: 0, held: 0, errors: [] };
  try {
    const { data, error } = await supabase.from('objectives').select('id, subject_refs, status').like('subject_key', `${KIND}:%`).in('status', OPEN).order('created_at', { ascending: true }).limit(20);
    if (error) throw new Error(error.message);
    for (const o of data || []) {
      if ((((o.subject_refs || {}).prep) || {}).state !== 'requested') continue;
      out.checked++;
      try {
        if (!(await setPrep(supabase, o, { state: 'working', note: 'claimed by Amanda' }, { fromState: 'requested' }))) continue;
        const r = await carryOut(supabase, o, deps);
        if (r.state === 'done') out.done++; else out.held++;
      } catch (e) { out.errors.push(`${o.id}: ${e.message}`); }
    }
  } catch (e) { out.errors.push(e.message); console.warn('[statement_prep] pickup failed', e.message); }
  return out;
}

/** Put a HELD request back in Amanda's queue after its cause is fixed (only from 'held'; the history keeps why). */
async function requeue(supabase, objectiveId, { why }) {
  if (String(why || '').trim().length < 8) return { error: 'say why it is requeued' };
  const { data: o, error } = await supabase.from('objectives').select('id, subject_refs, status').eq('id', objectiveId).maybeSingle();
  if (error || !o) return { error: error ? error.message : 'request not found' };
  const r = await setPrep(supabase, o, { state: 'requested', note: `requeued: ${short(why, 300)}` }, { fromState: 'held', status: 'open' });
  return r ? { objective_id: o.id, state: 'requested' } : { error: 'only a held request is requeued' };
}

function startStatementPrepPickup(supabase) {
  const t = setTimeout(() => { runPending(supabase).then((r) => { if (r.checked) console.log('[statement_prep] boot pickup', JSON.stringify(r)); }).catch((e) => console.warn('[statement_prep] boot pickup threw:', e.message)); }, 25000);
  if (t.unref) t.unref();
}

module.exports = { KIND, requeue, requestPrep, carryOut, runPending, startStatementPrepPickup, PARAM_KEYS };
