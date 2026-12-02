// ============================================================================
// lib/close/review_tick.js  (Ed 2026-12-01: Kat runs her month-end review herself)
// ----------------------------------------------------------------------------
// Ed: "She should identify these issues before presenting financial statements to me."
//
// Kat's own close job, every association whose books trustEd keeps: for each month from
// the GL cutover through last month that is not closed, she runs the month-end checklist
// (her cutoff review plus the financial statement review, FS-01..07) when it has never
// run on the current engine or the books changed since her last run. Her correcting
// entries are PREPARED as journal-entry runs for the owner (lib/close/statement_review),
// never posted. Nothing is sent and nothing closes.
// Provenance: teammate_independent, executor kat_close_review.
// ============================================================================
const KAT_CLOSE_REVIEW = Object.freeze({ provenance: 'teammate_independent', executor: 'kat_close_review' });
const KAT_ACTOR = { name: 'Kat Reed (AI accounting manager)', user_id: null, role: 'staff' };

async function must(q, what) { const { data, error } = await q; if (error) throw new Error(`${what}: ${error.message}`); return data; }

// Months Kat reviews for one community: cutover month through the month before `today`, not closed.
async function monthsToReview(supabase, community, today) {
  const thisMonth = `${today.slice(0, 7)}-01`;
  const periods = await must(supabase.from('accounting_periods').select('id, period_start, period_end, status, period_type')
    .eq('community_id', community.id).gte('period_start', `${String(community.gl_cutover_date).slice(0, 7)}-01`).lt('period_start', thisMonth).order('period_start'), 'accounting_periods');
  return periods.filter((p) => (p.period_type || 'monthly') === 'monthly' && !['closed', 'locked'].includes(p.status));
}

async function needsRun(supabase, community_id, period, engine) {
  const last = await must(supabase.from('period_close_runs').select('id, engine_version, fingerprint, run_at').eq('period_id', period.id).order('run_at', { ascending: false }).limit(1), 'period_close_runs');
  if (!last.length) return 'never reviewed';
  if (last[0].engine_version !== engine) return `last review on ${last[0].engine_version}`;
  const facts = await must(supabase.rpc('close_ledger_facts', { p_community: community_id, p_period: period.id }), 'close_ledger_facts');
  if (facts && facts.fingerprint && facts.fingerprint !== last[0].fingerprint) return 'the books changed since the last review';
  return null;
}

async function tick({ supabase, today = new Date(), logger = console, only = null } = {}) {
  const { ENGINE_VERSION } = require('./controls');
  const svc = require('./service');
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(today);
  let demo = [];
  try { demo = await require('../demo/demo_guard').demoCommunityIds(); } catch (_) { demo = []; }
  let comms = await must(supabase.from('communities').select('id, name, gl_cutover_date').not('gl_cutover_date', 'is', null).limit(500), 'communities');
  comms = comms.filter((c) => !demo.includes(c.id) && (!only || only.includes(c.id)));
  const out = [];
  for (const c of comms) {
    // Kat works only for associations whose books trustEd keeps and Bedrock manages (archived, former clients excluded).
    try {
      const life = await require('../community/lifecycle').canDo('financials', c.id);
      if (!life.allowed) { out.push({ community: c.name, status: 'skipped', reason: life.reason }); continue; }
      const own = await require('../accounting/ownership').accountingStatusFor(supabase, c.id);
      if (!own.enabled) { out.push({ community: c.name, status: 'skipped', reason: own.reason }); continue; }
    } catch (e) { out.push({ community: c.name, status: 'failed', error: e.message }); continue; }
    let months;
    try { months = await monthsToReview(supabase, c, day); } catch (e) { out.push({ community: c.name, status: 'failed', error: e.message }); continue; }
    for (const p of months) {
      try {
        const why = await needsRun(supabase, c.id, p, ENGINE_VERSION);
        if (!why) { out.push({ community: c.name, month: p.period_start.slice(0, 7), status: 'current' }); continue; }
        const r = await svc.runChecklist(supabase, c.id, p.id, KAT_ACTOR, { by: KAT_CLOSE_REVIEW });
        out.push({ community: c.name, month: p.period_start.slice(0, 7), status: 'reviewed', why, run_id: r.run_id || r.id || null, summary: r.summary,
          statement_review: r.statement_review, corrections: Array.isArray(r.corrections) ? r.corrections.map((x) => ({ code: x.code, key: x.key, status: x.status, run_ids: x.run_ids })) : r.corrections });
      } catch (e) {
        logger.error(`[kat_close_review] ${c.name} ${p.period_start}: ${e.message}`);
        out.push({ community: c.name, month: String(p.period_start).slice(0, 7), status: 'failed', error: e.message });
      }
    }
  }
  const failed = out.filter((x) => x.status === 'failed');
  const result = { reviewed: out.filter((x) => x.status === 'reviewed').length, items: out };
  if (failed.length) throw Object.assign(new Error(`kat_close_review: ${failed.length} item(s) failed: ${failed.map((f) => `${f.community} ${f.month || ''}: ${f.error}`).join('; ').slice(0, 800)}`), { summary: result });
  return result;
}

module.exports = { tick, KAT_CLOSE_REVIEW, KAT_ACTOR, monthsToReview, needsRun };
