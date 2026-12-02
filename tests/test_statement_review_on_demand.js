#!/usr/bin/env node
// tests/test_statement_review_on_demand.js  (Ed 2026-12-02, after the 12/2 database incident)
// Kat's financial statement review runs ON DEMAND ONLY, for one association and one period, one at a time, with a
// bounded read. Synthetic data; no network. Proves:
//   * a request for two communities (or two periods, or no single id) is refused;
//   * a second request while one runs is refused (platform-wide lease); without migration 640 the review refuses to run;
//   * a read past its time budget aborts with a clear message, and nothing is recorded or prepared (no partial write);
//   * an ordinary checklist run (Mission Control refresh, staff close run) does not run the review;
//   * nothing schedules it.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
async function check(name, fn) { try { await fn(); pass++; console.log(`  ok   ${name}`); } catch (e) { fail++; console.log(`  FAIL ${name}\n       ${e && e.message}`); } }
const C1 = '00000000-0000-4000-8000-0000000000c1', C2 = '00000000-0000-4000-8000-0000000000c2', P1 = '00000000-0000-4000-8000-0000000000a1';

// A chainable fake: `tables` answers selects; `hang` names a table whose reads never answer; `rpc` answers RPCs.
function fake({ tables = {}, hang = null, rpc = {} } = {}) {
  const calls = [];
  return {
    calls,
    from(t) {
      calls.push(['from', t]);
      let signal = null;
      const api = new Proxy({}, { get(_, k) {
        if (k === 'abortSignal') return (s) => { signal = s; return api; };
        if (k === 'then') return (res, rej) => {
          if (t === hang) return new Promise((r, j) => { if (signal) signal.addEventListener('abort', () => j(Object.assign(new Error('AbortError: aborted'), { name: 'AbortError' }))); }).then(res, rej);
          const d = tables[t]; return Promise.resolve({ data: typeof d === 'function' ? d() : (d === undefined ? [] : d), error: null }).then(res, rej);
        };
        return () => api;
      } });
      return api;
    },
    async rpc(name, args) { calls.push(['rpc', name, args]); const f = rpc[name]; if (!f) return { data: null, error: { message: `Could not find the function public.${name} in the schema cache`, code: 'PGRST202' } }; return f(args); },
  };
}

(async () => {
  console.log('one association, one period');
  const R = require('../lib/close/statement_review_request');
  await check('a request for two communities at once is refused', async () => {
    await assert.rejects(R.requestReview(fake(), { community_id: [C1, C2], period_id: P1, requested_by: 'owner:ed' }), (e) => e.code === 'one_association_one_period');
    await assert.rejects(R.requestReview(fake(), { community_id: `${C1},${C2}`, period_id: P1, requested_by: 'owner:ed' }), (e) => e.code === 'one_association_one_period');
    await assert.rejects(R.requestReview(fake(), { community_id: C1, period_id: [P1, P1], requested_by: 'owner:ed' }), (e) => e.code === 'one_association_one_period');
    await assert.rejects(R.requestReview(fake(), { community_id: 'all', period_id: P1, requested_by: 'owner:ed' }), (e) => e.code === 'one_association_one_period');
  });
  await check('only the owner, Amanda or an explicit close start may request it', async () => {
    await assert.rejects(R.requestReview(fake(), { community_id: C1, period_id: P1, requested_by: 'scheduler' }), (e) => e.code === 'not_authorized');
    await assert.rejects(R.requestReview(fake(), { community_id: C1, period_id: P1, requested_by: 'staff:someone' }), (e) => e.code === 'not_authorized');
    await assert.rejects(R.requestReview(fake(), { community_id: C1, period_id: P1, requested_by: 'claude_code_on_owner_instruction:' }), (e) => e.code === 'not_authorized');
    assert.doesNotThrow(() => R.validate({ community_id: C1, period_id: P1, requested_by: 'claude_code_on_owner_instruction: Ed 12/1 "Prepare the November accruals now"' }));
  });
  const period = { id: P1, community_id: C1, period_type: 'monthly', period_start: '2026-10-01', period_end: '2026-10-31', status: 'open' };
  await check('without migration 640 (no lease function) the review refuses to run: no other platform-wide guarantee', async () => {
    await assert.rejects(R.requestReview(fake({ tables: { accounting_periods: period } }), { community_id: C1, period_id: P1, requested_by: 'owner:ed' }), (e) => e.code === 'single_runner_unavailable');
  });
  await check('one review at a time: two requests at once, the second is refused while the first runs', async () => {
    let holder = null;
    const rpc = { scheduler_try_lease: async ({ p_holder }) => { if (holder && holder !== p_holder) return { data: false, error: null }; holder = p_holder; return { data: true, error: null }; },
      scheduler_release_lease: async ({ p_holder }) => { if (holder === p_holder) holder = null; return { data: null, error: null }; } };
    const svcPath = require.resolve('../lib/close/service');
    const real = require.cache[svcPath];
    let release; const running = new Promise((r) => { release = r; });
    require.cache[svcPath] = { id: svcPath, filename: svcPath, loaded: true, exports: { runChecklist: async () => { await running; return { run_id: 'r1' }; } } };
    try {
      const sb = fake({ tables: { accounting_periods: period }, rpc });
      const first = R.requestReview(sb, { community_id: C1, period_id: P1, requested_by: 'owner:ed', holder: 'instance-a' });
      await new Promise((r) => setTimeout(r, 20));
      await assert.rejects(R.requestReview(sb, { community_id: C2, period_id: P1, requested_by: 'amanda', holder: 'instance-b' }), (e) => e.code === 'review_in_progress');
      release(); await first;
      assert.strictEqual(holder, null, 'the lease is released after the review');
    } finally { if (real) require.cache[svcPath] = real; else delete require.cache[svcPath]; }
  });

  console.log('bounded read: timeout aborts without a partial write');
  const SR = require('../lib/close/statement_review');
  const tables = {
    communities: { id: C1, name: 'Test Meadows', gl_cutover_date: '2026-08-01' }, account_funds: [{ id: 'f1', fund_code: 'OPR', fund_name: 'Operating', fund_type: 'operating', is_active: true }],
    chart_of_accounts: [], bank_accounts: [],
  };
  const bva = async () => ({ fiscal_year_start: '2026-01-01', rows: [], carryforward: { windows: [] } });
  await check('a read that hangs is cancelled at its deadline and the review aborts with a clear message', async () => {
    const t0 = Date.now();
    await assert.rejects(SR.gatherStatementReview(fake({ tables, hang: 'journal_entries' }), C1, period, { limits: { total_ms: 2000, query_ms: 300 }, budgetVsActual: bva }),
      (e) => e instanceof SR.ReviewAborted && /took longer than/.test(e.message) && /Nothing was recorded or prepared/.test(e.message));
    assert.ok(Date.now() - t0 < 2500, `stopped in ${Date.now() - t0} ms`);
  });
  await check('a read past its row budget aborts', async () => {
    const many = Array.from({ length: 1000 }, (_, i) => ({ id: `e${i}`, reference: `JE-${i}`, posting_date: '2026-10-01', status: 'posted' }));
    await assert.rejects(SR.gatherStatementReview(fake({ tables: { ...tables, journal_entries: many } }), C1, period, { limits: { max_rows: 1500, max_entries: 1500 }, budgetVsActual: bva }),
      (e) => e instanceof SR.ReviewAborted);
  });
  await check('no partial write: when the review aborts, the checklist run is not recorded and nothing is prepared', async () => {
    const gatherPath = require.resolve('../lib/close/gather');
    const svcPath = require.resolve('../lib/close/service');
    const realGather = require.cache[gatherPath]; const realSvc = require.cache[svcPath];
    delete require.cache[svcPath];
    require.cache[gatherPath] = { id: gatherPath, filename: gatherPath, loaded: true, exports: { gatherCloseInput: async (_s, _c, _p, o) => { assert.strictEqual(o.statementReview, true); throw new SR.ReviewAborted('Financial statement review stopped: reading journal entries took longer than 20 seconds. Nothing was recorded or prepared.'); }, _parts: {} } };
    try {
      const svc = require('../lib/close/service');
      const sb = fake();
      await assert.rejects(svc.runChecklist(sb, C1, P1, { name: 'Kat Reed (AI accounting manager)', role: 'staff' }, { statementReview: true, by: { provenance: 'teammate_independent', executor: 'test' } }), (e) => e.code === 'review_budget_exceeded');
      assert.ok(!sb.calls.some((c) => c[0] === 'rpc' && c[1] === 'close_record_run'), 'no close run recorded');
      assert.ok(!sb.calls.some((c) => c[0] === 'from' && ['accounting_runs', 'accounting_run_item_claims'].includes(c[1])), 'nothing prepared');
    } finally {
      if (realGather) require.cache[gatherPath] = realGather; else delete require.cache[gatherPath];
      if (realSvc) require.cache[svcPath] = realSvc; else delete require.cache[svcPath];
    }
  });

  console.log('never scheduled; ordinary checklist runs do not review');
  await check('nothing schedules the review; Mission Control refresh and the staff close run do not request it', async () => {
    const sched = fs.readFileSync(path.join(__dirname, '..', 'lib/scheduler.js'), 'utf8');
    assert.ok(!/kat_close_review/.test(sched) && !/review_tick/.test(sched));
    assert.ok(!fs.existsSync(path.join(__dirname, '..', 'lib/close/review_tick.js')));
    const gather = fs.readFileSync(path.join(__dirname, '..', 'lib/close/gather.js'), 'utf8');
    assert.ok(/statementReview = false/.test(gather), 'the checklist runs without the review unless asked');
    const mc = fs.readFileSync(path.join(__dirname, '..', 'lib/mission_control/operations.js'), 'utf8');
    assert.ok(!/statementReview: true/.test(mc));
    const api = fs.readFileSync(path.join(__dirname, '..', 'api/close.js'), 'utf8');
    assert.ok(/statement-review/.test(api) && /requireOwner/.test(api));
  });
  await check('a checklist without the review carries the last review while the books are unchanged, otherwise says it is not current', async () => {
    const { _parts } = require('../lib/close/gather');
    const per = { id: P1, period_end: '2026-10-31' };
    const fsRow = { code: 'FS-01', status: 'BLOCK', evidence_hash: 'h' };
    const same = await _parts.carriedStatementReview(fake({ tables: { period_close_runs: [{ id: 'r1', run_at: '2026-12-02', fingerprint: 'fp', results: [fsRow] }] } }), per, { gl_cutover_date: '2026-08-01' }, { fingerprint: 'fp' });
    assert.ok(same.carried && same.carried.results[0].code === 'FS-01');
    const changed = await _parts.carriedStatementReview(fake({ tables: { period_close_runs: [{ id: 'r1', run_at: '2026-12-02', fingerprint: 'old', results: [fsRow] }] } }), per, { gl_cutover_date: '2026-08-01' }, { fingerprint: 'fp' });
    assert.ok(changed.not_current && /books changed/.test(changed.not_current.reason));
    const C = require('../lib/close/controls');
    const ctl = C._test.statementReviewControls(changed, { period_end: '2026-10-31' }, { trial: { href: '/accounting.html?community_id=c&view=trial' } });
    assert.ok(ctl.length === 7 && ctl.every((r) => r.status === 'WARNING' && r.not_current));
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
