// ============================================================================
// api/statement_runs.js  (Ed 2026-12-01, migration 629)
// ----------------------------------------------------------------------------
// Finance -> Statement Runs: per-lot mailing holds, batch configs, statement builds,
// the owner's approval package and approval, and the mailing release record.
// Staff (signed in) record holds, configs and run requests; ONLY the owner approves a
// run (requireOwner here, and the database checks his account again); a run is released
// for mailing only after his approval. Nothing here mails or sends anything.
// ============================================================================
const express = require('express');
const { createClient } = require('@supabase/supabase-js');
const { requireStaff, requireOwner } = require('./_require_admin');
const { safeErrorMessage } = require('./_safe_error');
const SR = require('../lib/statements/statement_runs');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const router = express.Router();
const UUID = /^[0-9a-f-]{36}$/i;
// A signed-in person acting in the app is a person, not an AI teammate: recorded under their email, with no AI provenance.
const staffBy = (u) => ({ who: u.email, provenance: null, executor: `staff:${u.email}`, user_id: u.user && u.user.id });
const fail = (res, what, err) => {
  const code = err && err.code;
  const status = code === 'invalid_input' || code === 'config_missing' || code === 'evidence_required' || code === 'release_refused' || code === 'reclassify_refused' || code === 'requirement_refused' ? 400 : code === 'not_found' ? 404 : ['invalid_state', 'approved_exists', 'batch_taken', 'batch_empty', 'not_approved', '23514', 'check_violation', 'final_gate', 'register_not_reconciled', 'reissue_refused', 'already_printed', 'withdrawn'].includes(code) ? 409 : code === '42501' || code === 'owner_only' || code === 'owner_approval_required' || code === 'stricter_only' || code === 'owner_only' ? 403 : 500;
  console.error(`[statement_runs] ${what} failed:`, err && err.message);
  res.status(status).json({ error: status === 500 ? safeErrorMessage(err) : err.message, code: code || null });
};
router.use(async (req, res, next) => {
  if (!(await SR.ready(supabase))) return res.status(503).json({ error: 'Statement runs need migration 629 (the owner applies it).', code: 'migration_629_not_applied' });
  next();
});

// Amanda's assessment readiness report (Ed 2026-12-02, lib/statements/readiness): a hold, config or run change refreshes
// it (debounced); reading it never computes it.
const RD = require('../lib/statements/readiness');
router.use((req, res, next) => {
  if (req.method === 'POST' && !/^\/readiness/.test(req.path)) res.on('finish', () => { if (res.statusCode < 400) RD.refreshSoon(supabase, `statement-runs ${req.path}`); });
  next();
});
router.get('/readiness', async (req, res) => {
  try {
    if (!(await requireStaff(req, res))) return;
    res.json(await RD.stored(supabase, { year: Number(req.query.year) || RD.YEAR }));
  } catch (err) { fail(res, 'readiness', err); }
});
let _lastManual = 0;
router.post('/readiness/refresh', async (req, res) => {
  try {
    if (!(await requireStaff(req, res))) return;
    if (Date.now() - _lastManual < 60000) return res.status(429).json({ error: 'The report was refreshed less than a minute ago.' });
    _lastManual = Date.now();
    const r = await RD.refresh(supabase, { year: Number((req.query || {}).year) || RD.YEAR });
    res.json({ ok: true, as_of: r.as_of, associations: r.associations.map((a) => ({ code: a.code, status: a.status, objective_id: a.objective_id })), portfolio_objective_id: r.portfolio && r.portfolio.objective_id });
  } catch (err) { fail(res, 'readiness refresh', err); }
});

router.get('/holds', async (req, res) => {
  try {
    if (!(await requireStaff(req, res))) return;
    if (!UUID.test(String(req.query.community_id || ''))) return res.status(400).json({ error: 'community_id is required' });
    res.json({ holds: await SR.activeHolds(supabase, req.query.community_id, req.query.year ? Number(req.query.year) : null) });
  } catch (err) { fail(res, 'holds', err); }
});
router.post('/holds', express.json(), async (req, res) => {
  try {
    const u = await requireStaff(req, res); if (!u) return;
    const b = req.body || {};
    if (!UUID.test(String(b.community_id || ''))) return res.status(400).json({ error: 'community_id is required' });
    res.json(await SR.addHold(supabase, { community_id: b.community_id, account_number: b.account_number, fiscal_year: b.fiscal_year ? Number(b.fiscal_year) : null, reason_category: b.reason_category, reason: b.reason, resolution_owner: b.resolution_owner, by: staffBy(u), source: 'staff' }));
  } catch (err) { fail(res, 'add hold', err); }
});
// Release with evidence (Ed 2026-12-01, migration 636). Staff: evidence_type + evidence_id; the database validates them
// against the lot and refuses a restricted hold without the owner's approval.
router.post('/holds/:id/release', express.json(), async (req, res) => {
  try {
    const u = await requireStaff(req, res); if (!u) return;
    if (!UUID.test(req.params.id)) return res.status(400).json({ error: 'hold id' });
    const b = req.body || {};
    if (b.evidence_type === 'owner_in_app') return res.status(400).json({ error: 'owner_in_app is the owner release route' });
    res.json(await SR.releaseHold(supabase, { hold_id: req.params.id, reason: b.reason, evidence_type: b.evidence_type, evidence_id: b.evidence_id, by: staffBy(u) }));
  } catch (err) { fail(res, 'release hold', err); }
});
// Reserve a hold for the owner's decision, or reclassify it toward stricter (Ed 2026-12-01, migrations 636 / 637).
router.post('/holds/:id/reserve', express.json(), async (req, res) => {
  try {
    const u = await requireStaff(req, res); if (!u) return;
    if (!UUID.test(req.params.id)) return res.status(400).json({ error: 'hold id' });
    res.json(await SR.reserveHoldForOwner(supabase, { hold_id: req.params.id, why: (req.body || {}).why, by: staffBy(u) }));
  } catch (err) { fail(res, 'reserve hold', err); }
});
router.post('/holds/:id/reclassify', express.json(), async (req, res) => {
  try {
    const u = await requireStaff(req, res); if (!u) return;
    if (!UUID.test(req.params.id)) return res.status(400).json({ error: 'hold id' });
    const b = req.body || {};
    res.json(await SR.reclassifyHold(supabase, { hold_id: req.params.id, category: b.category, reserved_for_owner: b.reserved_for_owner === true, resolution_owner: b.resolution_owner, why: b.why, by: staffBy(u) }));
  } catch (err) { fail(res, 'reclassify hold', err); }
});
// Release requirements (migration 638): staff add (stricter only) and satisfy with evidence; only the owner waives.
router.get('/holds/:id/requirements', async (req, res) => {
  try {
    if (!(await requireStaff(req, res))) return;
    res.json({ requirements: (await SR.requirementsFor(supabase, [req.params.id]))[req.params.id] || [] });
  } catch (err) { fail(res, 'requirements', err); }
});
router.post('/holds/:id/requirements', express.json(), async (req, res) => {
  try {
    const u = await requireStaff(req, res); if (!u) return;
    if (!UUID.test(req.params.id)) return res.status(400).json({ error: 'hold id' });
    const b = req.body || {};
    res.json(await SR.addRequirement(supabase, { hold_id: req.params.id, label: b.label, spec: b.spec, by: staffBy(u) }));
  } catch (err) { fail(res, 'add requirement', err); }
});
router.post('/requirements/:id/satisfy', express.json(), async (req, res) => {
  try {
    const u = await requireStaff(req, res); if (!u) return;
    if (!UUID.test(req.params.id)) return res.status(400).json({ error: 'requirement id' });
    const b = req.body || {};
    res.json(await SR.satisfyRequirement(supabase, { requirement_id: req.params.id, evidence_type: b.evidence_type, evidence_id: b.evidence_id, by: staffBy(u) }));
  } catch (err) { fail(res, 'satisfy requirement', err); }
});
router.post('/requirements/:id/waive', express.json(), async (req, res) => {
  try {
    const u = await requireOwner(req, res); if (!u) return;
    if (!UUID.test(req.params.id)) return res.status(400).json({ error: 'requirement id' });
    res.json(await SR.waiveRequirement(supabase, { requirement_id: req.params.id, owner_user_id: u.user && u.user.id, reason: (req.body || {}).reason }));
  } catch (err) { fail(res, 'waive requirement', err); }
});
// The owner releases a hold himself (counsel, ownership, his reserved decisions): his signed-in release is the approval.
router.post('/holds/:id/owner-release', express.json(), async (req, res) => {
  try {
    const u = await requireOwner(req, res); if (!u) return;
    if (!UUID.test(req.params.id)) return res.status(400).json({ error: 'hold id' });
    res.json(await SR.releaseHold(supabase, { hold_id: req.params.id, reason: (req.body || {}).reason, evidence_type: 'owner_in_app', evidence_id: u.user && u.user.id, by: { who: u.email, provenance: null }, supporting: Array.isArray((req.body || {}).supporting) ? req.body.supporting.slice(0, 10) : [] }));
  } catch (err) { fail(res, 'owner release hold', err); }
});
// Import an existing held list ("account,reason" per line), attributed to the signed-in person, with the file's SHA-256.
router.post('/holds/import', express.json({ limit: '1mb' }), async (req, res) => {
  try {
    const u = await requireStaff(req, res); if (!u) return;
    const b = req.body || {};
    if (!UUID.test(String(b.community_id || ''))) return res.status(400).json({ error: 'community_id is required' });
    res.json(await SR.importHolds(supabase, { community_id: b.community_id, fiscal_year: b.fiscal_year ? Number(b.fiscal_year) : null, text: String(b.text || ''), source_file: b.source_file, reason_category: b.reason_category || null, resolution_owner: b.resolution_owner || 'Ed', by: staffBy(u), categorize: b.reason_category ? null : SR.categorize }));
  } catch (err) { fail(res, 'import holds', err); }
});

router.get('/config', async (req, res) => {
  try {
    if (!(await requireStaff(req, res))) return;
    res.json({ config: await SR.activeConfig(supabase, req.query.community_id, Number(req.query.year)) });
  } catch (err) { fail(res, 'config', err); }
});
router.post('/config', express.json({ limit: '1mb' }), async (req, res) => {
  try {
    const u = await requireStaff(req, res); if (!u) return;
    const b = req.body || {};
    if (!UUID.test(String(b.community_id || '')) || !Number(b.fiscal_year)) return res.status(400).json({ error: 'community_id and fiscal_year are required' });
    res.json(await SR.saveConfig(supabase, { community_id: b.community_id, fiscal_year: Number(b.fiscal_year), params: b.params, note: b.note || null, by: staffBy(u) }));
  } catch (err) { fail(res, 'save config', err); }
});

router.post('/runs', express.json(), async (req, res) => {
  try {
    const u = await requireStaff(req, res); if (!u) return;
    const b = req.body || {};
    if (!UUID.test(String(b.community_id || '')) || !Number(b.fiscal_year)) return res.status(400).json({ error: 'community_id and fiscal_year are required' });
    const sample = b.mode === 'preview' ? { count: Number(b.sample_count) || 5, property_ids: Array.isArray(b.sample_property_ids) ? b.sample_property_ids : [] } : null;
    const batch = (b.mode || 'final') === 'final' && b.batch ? { rule: b.batch.rule || 'all_remaining', property_ids: Array.isArray(b.batch.property_ids) ? b.batch.property_ids : null, number: b.batch.number != null && b.batch.number !== '' ? Number(b.batch.number) : null } : null;
    const r = await SR.requestRun(supabase, { community_id: b.community_id, fiscal_year: Number(b.fiscal_year), mode: b.mode || 'final', balance_cutoff: b.balance_cutoff, by: staffBy(u), sample, batch });
    const font = r.run ? await SR.fontAvailable(supabase) : true;
    if (r.run && font) setImmediate(() => SR.executeRun(supabase, r.run.id).catch((e) => console.error('[statement_runs] background build failed:', e.message)));
    res.json(r.run ? { run_id: r.run.id, status: 'requested', batch: r.batch || null, note: font ? 'Building now; the package updates when it is built.' : 'Requested. The server has no licensed OCR-A font yet, so this run waits to be rendered locally through this same run (scripts/render_statement_run_local.js); it then appears here for approval.' } : r);
  } catch (err) { fail(res, 'request run', err); }
});
router.get('/runs/:id', async (req, res) => {
  try {
    if (!(await requireStaff(req, res))) return;
    const { data, error } = await supabase.from('statement_runs').select('*').eq('id', req.params.id).single();
    if (error) throw error;
    res.json({ run: data });
  } catch (err) { fail(res, 'run', err); }
});
router.get('/runs/:id/file', async (req, res) => {
  try {
    const u = await requireStaff(req, res); if (!u) return;
    const { isOwnerIdentity } = require('./_require_admin');
    res.json({ url: await SR.signedUrl(supabase, req.params.id, String(req.query.name || ''), { audit: req.query.audit === '1', owner: isOwnerIdentity(u) }) });
  } catch (err) { fail(res, 'file', err); }
});

// How many lots a batch would select now (Ed 2026-12-04): read-only, nothing is requested or built.
router.get('/batch-selection', async (req, res) => {
  try {
    if (!(await requireStaff(req, res))) return;
    const q = req.query || {};
    if (!UUID.test(String(q.community_id || '')) || !Number(q.year)) return res.status(400).json({ error: 'community_id and year are required' });
    const sel = await require('../lib/statements/batch_selection').selectLots(supabase, { community_id: q.community_id, fiscal_year: Number(q.year), cutoff: q.cutoff, rule: q.rule || 'zero_balance_clear' });
    res.json({ rule: sel.rule, cutoff: sel.cutoff, counts: sel.counts, already_issued: sel.already_issued, unidentified_unnarrowed: sel.unidentified_unnarrowed });
  } catch (err) { fail(res, 'batch selection', err); }
});

// The approval package for the owner (everyone on staff can read it; only the owner approves).
router.get('/package', async (req, res) => {
  try {
    if (!(await requireStaff(req, res))) return;
    res.json(await SR.approvalPackage(supabase, { fiscal_year: Number(req.query.year) || new Date().getFullYear() + 1 }));
  } catch (err) { fail(res, 'package', err); }
});
router.post('/runs/:id/approve', express.json(), async (req, res) => {
  try {
    const u = await requireOwner(req, res); if (!u) return;
    res.json(await SR.approveRun(supabase, { run_id: req.params.id, user_id: u.user && u.user.id, email: u.email, note: (req.body || {}).note || null }));
  } catch (err) { fail(res, 'approve', err); }
});
// The owner withdraws an approved, unprinted run and its document is reissued with the current layout: same lots,
// balances, cutoff, account numbers and manifest (migration 656, lib/statements/layout_reissue).
router.post('/runs/:id/withdraw-rebuild', express.json(), async (req, res) => {
  try {
    const u = await requireOwner(req, res); if (!u) return;
    const r = await SR.withdrawAndRebuild(supabase, { run_id: req.params.id, user_id: u.user && u.user.id, email: u.email, reason: (req.body || {}).reason });
    const font = r.run && r.run.status === 'requested' ? await SR.fontAvailable(supabase) : false;
    if (font) setImmediate(() => SR.executeRun(supabase, r.run.id).catch((e) => console.error('[statement_runs] layout reissue failed:', e.message)));
    res.json({ withdrawn_run_id: r.withdrawn.id, run_id: r.run && r.run.id, existing: r.existing, of_lots: r.of_lots,
      note: font ? 'Reissuing now with the current layout.' : 'Withdrawn. The reissue is rendered on the owner’s computer with the licensed font, checked page by page against the original, then appears here for approval.' });
  } catch (err) { fail(res, 'withdraw and rebuild', err); }
});
router.post('/runs/:id/release', express.json(), async (req, res) => {
  try {
    const u = await requireStaff(req, res); if (!u) return;
    res.json(await SR.releaseRun(supabase, { run_id: req.params.id, by: staffBy(u), note: (req.body || {}).note || null }));
  } catch (err) { fail(res, 'release', err); }
});

// Printing and mailing, recorded separately (Ed 2026-12-04; migration 653).
router.post('/runs/:id/printed', express.json(), async (req, res) => {
  try {
    const u = await requireStaff(req, res); if (!u) return;
    res.json(await SR.recordPrinted(supabase, { run_id: req.params.id, by: staffBy(u), note: (req.body || {}).note || null }));
  } catch (err) { fail(res, 'printed', err); }
});
router.post('/runs/:id/mailed', express.json(), async (req, res) => {
  try {
    const u = await requireStaff(req, res); if (!u) return;
    res.json(await SR.recordMailed(supabase, { run_id: req.params.id, by: staffBy(u), note: (req.body || {}).note || null }));
  } catch (err) { fail(res, 'mailed', err); }
});

// The master mailing register (Ed 2026-12-04, lib/statements/mailing_register): every lot of the association in one
// state, reconciled to the lot count; read from the batch records, never kept separately.
const MR = require('../lib/statements/mailing_register');
router.get('/register', async (req, res) => {
  try {
    if (!(await requireStaff(req, res))) return;
    const q = req.query || {};
    const year = Number(q.year);
    if (!year) return res.status(400).json({ error: 'year is required' });
    // One association, or every association with active statement inputs for the year.
    let ids;
    if (q.community_id) { if (!UUID.test(String(q.community_id))) return res.status(400).json({ error: 'bad community_id' }); ids = [q.community_id]; }
    else {
      const { data, error } = await supabase.from('statement_batch_configs').select('community_id').eq('fiscal_year', year).eq('status', 'active');
      if (error) throw error;
      ids = [...new Set((data || []).map((c) => c.community_id))];
    }
    const { data: comms } = await supabase.from('communities').select('id, name').in('id', ids.length ? ids : ['00000000-0000-0000-0000-000000000000']);
    const name = Object.fromEntries((comms || []).map((c) => [c.id, c.name]));
    const associations = [];
    for (const cid of ids) {
      const reg = await MR.register(supabase, { community_id: cid, fiscal_year: year, detail: q.detail === '1' });
      const rx = await MR.listReissues(supabase, { community_id: cid, fiscal_year: year });
      associations.push({ community: name[cid] || cid, ...reg, reissue_list: rx.reissues, reissues_ready: rx.ready });
    }
    associations.sort((a, b) => String(a.community).localeCompare(String(b.community)));
    res.json({ fiscal_year: year, associations });
  } catch (err) { fail(res, 'register', err); }
});
// Reprints and corrected statements (migration 655): tracked apart from originals.
router.post('/reissues', express.json(), async (req, res) => {
  try {
    const u = await requireStaff(req, res); if (!u) return;
    const b = req.body || {};
    if (!UUID.test(String(b.community_id || '')) || !Number(b.year)) return res.status(400).json({ error: 'community_id and year are required' });
    res.json(await MR.recordReissue(supabase, { community_id: b.community_id, fiscal_year: Number(b.year), account_number: b.account_number || null, kind: b.kind, reason: b.reason, by: staffBy(u) }));
  } catch (err) { fail(res, 'reissue', err); }
});
for (const step of ['printed', 'mailed']) {
  router.post(`/reissues/:id/${step}`, express.json(), async (req, res) => {
    try {
      const u = await requireStaff(req, res); if (!u) return;
      if (!UUID.test(req.params.id)) return res.status(400).json({ error: 'bad id' });
      res.json(await MR.recordReissueStep(supabase, { id: req.params.id, step, by: staffBy(u) }));
    } catch (err) { fail(res, `reissue ${step}`, err); }
  });
}

module.exports = router;
