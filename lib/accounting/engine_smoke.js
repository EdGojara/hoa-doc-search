// ============================================================================
// lib/accounting/engine_smoke.js  (control accounts, 2026-11-29)
// ----------------------------------------------------------------------------
// Kat's post-deploy check of the accounting engine against production's real constraints. Runs every module's
// payload through gl_post_entry with a final step the engine refuses, so the database rolls each call back:
// nothing is written (scripts/smoke_engine_paths.js). Any path that fails opens ONE critical exception for
// Amanda (per deployed commit); Kat does not resume posting a failed path until it passes. Sends nothing.
//   on demand:     POST /api/admin/accounting/engine-smoke (owner), or `npm run smoke:engine`
//   after deploys: KAT_ENGINE_SMOKE_ON_DEPLOY=on runs it once, a minute after the server starts
// ============================================================================
async function runAll(supabase, { commit = null, logger = console, open = true } = {}) {
  const S = require('../../scripts/smoke_engine_paths');
  const { data, error } = await supabase.from('gl_control_accounts').select('community_id').limit(2000);
  if (error) return { skipped: 'control accounts are not registered (migration 599 not applied)' };
  const ids = [...new Set((data || []).map((r) => r.community_id))];
  const results = [];
  for (const cid of ids) {
    try { for (const r of await S.run(supabase, cid)) results.push({ community_id: cid, ...r }); }
    catch (e) { results.push({ community_id: cid, path: 'setup', ok: false, error: e.message }); }
  }
  const failed = results.filter((r) => !r.ok);
  if (failed.length) logger.error(`[engine_smoke] ${failed.length} engine path(s) refused: ${failed.slice(0, 5).map((f) => `${f.community_id.slice(-4)} ${f.path}: ${f.error}`).join('; ')}`);
  if (failed.length && open) {
    const R = require('../amanda/request');
    const t = await R.attachOrOpen(supabase, { subjectKey: `engine_smoke:${commit || new Date().toISOString().slice(0, 10)}`, community: null, domain: 'accounting', priority: 'critical',
      title: `CRITICAL: accounting engine path refused after deploy (${failed.length})`.slice(0, 140),
      nextAction: `Kat's post-deploy engine check: ${failed.slice(0, 4).map((f) => `${f.path}: ${f.error}`).join('; ')}`.slice(0, 500),
      refs: { engine_smoke: { commit, failed: failed.slice(0, 50), checked: results.length, at: new Date().toISOString() } }, ownerPersona: 'amanda', accountablePersona: 'amanda', wakeReason: 'agent_followup' });
    if (!t.obj) logger.error('[engine_smoke] the critical exception could not be opened', t.reason);
  }
  return { checked: results.length, failed: failed.length, results };
}

module.exports = { runAll };
