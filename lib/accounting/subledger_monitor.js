// ============================================================================
// lib/accounting/subledger_monitor.js  (Ed 2026-11-28: control accounts)
// ----------------------------------------------------------------------------
// Ed: "Kat should continuously verify subsidiary ledger integrity, and Amanda should treat any
// discrepancy as a critical system exception."
//
// Kat verifies the dated invariant (lib/accounting/subledger_control) for every association whose books
// trustEd keeps:
//   - after every run she posts (monthly_runs.approveAndPost calls checkAfterPosting for that association), and
//   - once a day (scheduler job kat_subledger_integrity), as of today and as of the last month end,
// and also reads gl_control_observations (a write to a control account that did not come through the
// engine, recorded by migration 599 until migration 600 refuses them).
// Any difference, any control line without subsidiary detail, any owner in the wrong position or any write
// outside the engine opens (or refreshes) ONE critical exception for Amanda per association and date, in her
// existing review queue (objectives, priority critical, owner Amanda). Nothing posts here; nothing is sent.
// Corrections go through the subsidiary-ledger procedures Kat prepares (scripts/prepare_subledger_corrections.js).
// ============================================================================
const SC = require('./subledger_control');

const day = (d) => String(d || '').slice(0, 10);
const centralToday = (now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(now);
const lastMonthEnd = (d) => { const x = new Date(`${day(d)}T00:00:00Z`); x.setUTCDate(0); return x.toISOString().slice(0, 10); };

/** The associations with registered control accounts (migration 599), or [] before it. */
async function registeredCommunities(supabase) {
  const { data, error } = await supabase.from('gl_control_accounts').select('community_id').limit(2000);
  if (error) return [];
  return [...new Set((data || []).map((r) => r.community_id))];
}

/** PURE: is this invariant result a discrepancy, and how is it described. */
function finding(r, observations = 0) {
  const bad = !r.ok || observations > 0;
  return { bad, text: `${SC.summarize(r)}${observations ? `; ${observations} write(s) to a control account outside the posting engine in the last 24 hours` : ''}` };
}

async function openCritical(supabase, { communityId, asOf, text, result, observations }) {
  const R = require('../amanda/request');
  const key = `subledger_integrity:${communityId}:${asOf}`;
  const t = await R.attachOrOpen(supabase, { subjectKey: key, community: { id: communityId }, domain: 'accounting', priority: 'critical',
    title: `CRITICAL: subsidiary ledger does not tie the GL control accounts (${asOf})`.slice(0, 140),
    nextAction: `Critical system exception (Kat's integrity check). ${text}`.slice(0, 500),
    refs: { subledger_integrity: { as_of: asOf, ar: result.ar, prepaid: result.prepaid, former: result.former, ap: result.ap || null, unsupported: result.unsupported_lines.slice(0, 50),
      classification_moves: result.classification_moves.length, owner_differences: result.owner_exceptions.filter((e) => e.owner_difference_cents).length, observations, checked_at: new Date().toISOString() } },
    ownerPersona: 'amanda', accountablePersona: 'amanda', wakeReason: 'agent_followup' });
  if (!t.obj) console.error('[subledger_monitor] CRITICAL exception could not be opened', JSON.stringify({ communityId, asOf, reason: t.reason }));
  return t.obj ? { objective_id: t.obj.id, created: !!t.obj.created } : { error: t.reason };
}

/** Verify one association as of the given dates; open Amanda's critical exception for each discrepancy. */
async function verifyCommunity(supabase, communityId, { dates = null, logger = console, open = true } = {}) {
  const today = centralToday();
  const asOfs = dates || [...new Set([lastMonthEnd(today), today])];
  const since = new Date(Date.now() - 24 * 3600e3).toISOString();
  const { data: obs, error: oe } = await supabase.from('gl_control_observations').select('id').eq('community_id', communityId).gte('observed_at', since).limit(500);
  const observations = oe ? 0 : (obs || []).length;
  const facts = await SC.loadFacts(supabase, communityId);
  const out = [];
  for (const d of asOfs) {
    const r = await SC.invariant(supabase, communityId, d, { facts });
    const f = finding(r, d === today ? observations : 0);
    const row = { community_id: communityId, as_of: d, ok: !f.bad, text: f.text };
    if (f.bad && open) row.exception = await openCritical(supabase, { communityId, asOf: d, text: f.text, result: r, observations: d === today ? observations : 0 });
    if (f.bad) logger.warn(`[subledger_monitor] ${communityId} ${d}: ${f.text}`);
    out.push(row);
  }
  return out;
}

/** The daily job: every registered association. Throws (so the scheduler records a failure) only on an error, never on a finding. */
async function dailyTick({ supabase, logger = console } = {}) {
  const ids = await registeredCommunities(supabase);
  const results = []; const errors = [];
  for (const id of ids) {
    try { results.push(...await verifyCommunity(supabase, id, { logger })); }
    catch (e) { errors.push({ community_id: id, error: e.message }); logger.error(`[subledger_monitor] ${id}: ${e.message}`); }
  }
  const summary = { communities: ids.length, checks: results.length, discrepancies: results.filter((r) => !r.ok).length, results, errors };
  if (errors.length) throw Object.assign(new Error(`kat_subledger_integrity: ${errors.length} association(s) could not be verified`), { summary });
  return summary;
}

/** After Kat posts a run: verify that association now (never throws; a failure is logged). */
async function checkAfterPosting(supabase, communityId, { logger = console } = {}) {
  try {
    const ids = await registeredCommunities(supabase);
    if (!ids.includes(communityId)) return { skipped: 'not registered' };
    return { results: await verifyCommunity(supabase, communityId, { dates: [centralToday()], logger }) };
  } catch (e) { logger.error(`[subledger_monitor] after posting ${communityId}: ${e.message}`); return { error: e.message }; }
}

module.exports = { verifyCommunity, dailyTick, checkAfterPosting, finding, registeredCommunities, lastMonthEnd };
