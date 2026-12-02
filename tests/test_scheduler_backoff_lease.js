#!/usr/bin/env node
// Scheduler load controls (Ed 2026-12-02, DB workload recs 1 and 2):
//   1. A genuine failure backs off (15 min, 1 h, 4 h, then the next window) instead of re-firing every tick; a known
//      accounting blocker is open work with an owner and follow-up, not a failure and not complete.
//   2. Every job runs on ONE instance by default (lease, migration 640), renewed while it runs, taken over safely when
//      the holder dies (an expired lease is available).
// Synthetic only: an in-memory cron_runs and lease table; no database.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost:1';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'x';
const assert = require('assert');
const S = require('../lib/scheduler');
const M = require('../lib/accounting/monthly_runs');

const tests = [];
const check = (name, fn) => tests.push([name, fn]);
const quiet = { log() {}, warn() {}, error() {} };
const settle = (ms = 20) => new Promise((r) => setTimeout(r, ms));

// One shared database for every "instance": cron_runs + scheduler_job_leases with the 640 semantics.
function sharedDb(clock = { now: () => Date.now() }) {
  const T = { cron_runs: [], leases: new Map() }; let n = 0; const calls = [];
  const from = (table) => {
    const st = { f: [], op: 'select', row: null, patch: null, single: false, lim: null };
    const ok = (r) => st.f.every(([k, v]) => r[k] === v);
    const exec = () => {
      const rows = T[table] = T[table] || [];
      if (st.op === 'insert') { const r = { id: `r${++n}`, ok: null, finished_at: null, ...st.row }; rows.push(r); return { data: st.single ? r : [r], error: null }; }
      if (st.op === 'update') { rows.filter(ok).forEach((r) => Object.assign(r, st.patch)); return { data: null, error: null }; }
      let out = rows.filter(ok).sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)));
      if (st.lim) out = out.slice(0, st.lim);
      return { data: out, error: null };
    };
    const q = { select() { return q; }, eq(k, v) { st.f.push([k, v]); return q; }, gte() { return q; }, order() { return q; }, limit(l) { st.lim = l; return q; },
      insert(r) { st.op = 'insert'; st.row = r; return q; }, update(p) { st.op = 'update'; st.patch = p; return q; }, single() { st.single = true; return q; },
      then(res, rej) { return Promise.resolve(exec()).then(res, rej); } };
    return q;
  };
  const rpc = async (fn, a) => {
    calls.push([fn, a]);
    if (fn === 'scheduler_try_lease') {
      const cur = T.leases.get(a.p_job); const now = clock.now();
      if (!cur || cur.expires < now || cur.holder === a.p_holder) { T.leases.set(a.p_job, { holder: a.p_holder, expires: now + a.p_ttl_seconds * 1000 }); return { data: true, error: null }; }
      return { data: false, error: null };
    }
    if (fn === 'scheduler_release_lease') { const cur = T.leases.get(a.p_job); if (cur && cur.holder === a.p_holder) T.leases.delete(a.p_job); return { data: null, error: null }; }
    return { data: null, error: { message: 'unknown rpc' } };
  };
  return { from, rpc, T, calls };
}
// Two "instances": two Scheduler objects with different lease holders over the same database.
function instance(db, holder) {
  const sc = new S.Scheduler({ supabase: { from: db.from, rpc: (fn, a) => db.rpc(fn, { ...a, ...(a && a.p_holder ? { p_holder: holder } : {}) }) }, logger: quiet });
  return sc;
}
const dailyJob = (name, run, extra = {}) => ({ name, targetHour: 0, run, lease: undefined, ...extra });

check('backoff: 15 min, then 1 h, then 4 h after the last attempt; then the job waits for its next window', () => {
  const now = new Date('2026-12-02T15:00:00Z'); const ago = (m) => new Date(now - m * 60000).toISOString();
  const f = (m) => ({ ok: false, started_at: ago(m), finished_at: ago(m) });
  assert.deepStrictEqual(S.backoffGate([f(5)], { now, lookbackIso: ago(600) }).skip, true);
  assert.strictEqual(S.backoffGate([f(16)], { now, lookbackIso: ago(600) }).skip, false);
  assert.strictEqual(S.backoffGate([f(30), f(50)], { now, lookbackIso: ago(600) }).skip, true);
  assert.strictEqual(S.backoffGate([f(61), f(80)], { now, lookbackIso: ago(600) }).skip, false);
  assert.strictEqual(S.backoffGate([f(200), f(300), f(330)], { now, lookbackIso: ago(600) }).skip, true);
  assert.strictEqual(S.backoffGate([f(241), f(300), f(330)], { now, lookbackIso: ago(600) }).skip, false);
  assert.strictEqual(S.backoffGate([f(500), f(510), f(520), f(530)], { now, lookbackIso: ago(600) }).reason, 'failed_out_for_window');
  assert.strictEqual(S.backoffGate([f(500), f(510), f(520), f(530)], { now, lookbackIso: ago(400) }).skip, false, 'a new window starts fresh');
});
check('a run in flight (no finish, younger than its lease) blocks; an older open run is a dead instance\'s and is retried', () => {
  const now = new Date('2026-12-02T15:00:00Z');
  assert.strictEqual(S.backoffGate([{ ok: null, started_at: new Date(now - 5 * 60000).toISOString() }], { now, leaseTtlSec: 1800 }).reason, 'running');
  assert.strictEqual(S.backoffGate([{ ok: null, started_at: new Date(now - 90 * 60000).toISOString() }], { now, leaseTtlSec: 1800 }).skip, false);
});
check('every job takes a lease by default; opting out is explicit', () => {
  assert.strictEqual(S.leaseTtlFor({}), 1800); assert.strictEqual(S.leaseTtlFor({ minIntervalMin: 120 }), 7200); assert.strictEqual(S.leaseTtlFor({ minIntervalMin: 5 }), 900);
  assert.strictEqual(S.leaseTtlFor({ lease: 3600 }), 3600); assert.strictEqual(S.leaseTtlFor({ lease: false }), 0);
});
check('two instances, one job: only one runs', async () => {
  const db = sharedDb(); let runs = 0;
  const job = dailyJob('dual', async () => { runs += 1; await settle(30); return { ok: 1 }; });
  const a = instance(db, 'A'); const b = instance(db, 'B'); a.jobs.push({ ...job }); b.jobs.push({ ...job });
  await Promise.all([a.tick(), b.tick()]); await settle(80);
  await Promise.all([a.tick(), b.tick()]); await settle(40);
  assert.strictEqual(runs, 1);
  assert.strictEqual(db.T.cron_runs.filter((r) => r.job_name === 'dual').length, 1);
});
check('a stale read cannot double-run: the job is re-checked under the lease', async () => {
  const db = sharedDb(); let runs = 0;
  const job = dailyJob('race', async () => { runs += 1; return {}; });
  const a = instance(db, 'A'); a.jobs.push({ ...job });
  await a.tick(); await settle(40);   // A ran it, recorded ok, released the lease
  // B read cron_runs before A's row existed (stale), then got the free lease.
  let first = true;
  const bdb = { from: (t) => { const q = db.from(t); if (t === 'cron_runs' && first) { first = false; return { select() { return this; }, eq() { return this; }, order() { return this; }, limit: async () => ({ data: [], error: null }) }; } return q; }, rpc: (fn, x) => db.rpc(fn, { ...x, ...(x && x.p_holder ? { p_holder: 'B' } : {}) }) };
  const b = new S.Scheduler({ supabase: bdb, logger: quiet }); b.jobs.push({ ...job });
  await b.tick(); await settle(40);
  assert.strictEqual(runs, 1);
  assert.ok(!db.T.leases.has('race'), 'B released the lease it did not need');
});
check('the holder dies mid-run: its lease expires and the other instance takes the job over', async () => {
  let t = Date.now(); const clock = { now: () => t };
  const db = sharedDb(clock); let runs = 0;
  // Instance A started an hour ago and died: its cron_runs row never finished; its lease (30 min) has expired.
  db.T.cron_runs.push({ id: 'dead', job_name: 'takeover', ok: null, finished_at: null, started_at: new Date(Date.now() - 60 * 60000).toISOString() });
  db.T.leases.set('takeover', { holder: 'A', expires: t - 1 });
  const b = instance(db, 'B'); b.jobs.push(dailyJob('takeover', async () => { runs += 1; return {}; }));
  await b.tick(); await settle(40);
  assert.strictEqual(runs, 1, 'B took over the expired lease and ran it');
  // While a live holder still has it, the other instance never runs it.
  const db2 = sharedDb(clock); db2.T.leases.set('held', { holder: 'A', expires: t + 600000 });
  const c = instance(db2, 'C'); let r2 = 0; c.jobs.push(dailyJob('held', async () => { r2 += 1; return {}; }));
  await c.tick(); await settle(20);
  assert.strictEqual(r2, 0);
});
check('a long job renews its lease while it runs (heartbeat every third of the TTL)', async () => {
  const db = sharedDb();
  const a = instance(db, 'A'); a.jobs.push(dailyJob('long', async () => { await settle(2500); return {}; }, { lease: 3 }));
  await a.tick(); await settle(2700);
  const renewals = db.calls.filter(([fn, x]) => fn === 'scheduler_try_lease' && x.p_job === 'long').length;
  assert.ok(renewals >= 2, `expected the first lease plus renewals, got ${renewals}`);
});
check('a failing job does not re-fire every tick: it backs off', async () => {
  const db = sharedDb(); let runs = 0;
  const a = instance(db, 'A'); a.jobs.push(dailyJob('flaky', async () => { runs += 1; throw new Error('boom'); }));
  await a.tick(); await settle(30);
  await a.tick(); await settle(30); await a.tick(); await settle(30);
  assert.strictEqual(runs, 1, 'retried only after the 15-minute backoff');
  assert.strictEqual(db.T.cron_runs[0].ok, false);
});
check('Kat: a known blocker becomes open work with an owner and a follow-up, and escalates to Amanda when overdue', async () => {
  const objectives = []; const opened = []; const advanced = [];
  const db = { from: () => { const q = { _f: {}, select() { return q; }, eq(k, v) { q._f[k] = v; return q; }, in() { return q; }, limit() { return Promise.resolve({ data: objectives.filter((o) => o.subject_key === q._f.subject_key), error: null }); },
    update(p) { return { eq: async (_k, id) => { Object.assign(objectives.find((o) => o.id === id) || {}, p); return { error: null }; } }; } }; return q; } };
  const deps = { objectives: { openObjective: async (_s, o) => { const row = { id: `o${opened.length + 1}`, ...o, next_action_due: o.nextActionDue, accountable_persona: null }; objectives.push(row); opened.push(o); return row; }, advanceObjective: async (_s, id, o) => { advanced.push([id, o]); return null; } } };
  const item = { community_id: 'c1', process: 'interest', period_month: '2026-12-01', run_id: 'run1', blocking: ['bank_not_reconciled'] };
  const r1 = await M.trackBlockers(db, [item], { today: new Date('2026-12-02T14:00:00Z'), deps });
  assert.strictEqual(r1.opened, 1); assert.strictEqual(opened[0].ownerPersona, 'kat'); assert.strictEqual(opened[0].nextActionDue, '2026-12-03');
  const r2 = await M.trackBlockers(db, [item], { today: new Date('2026-12-02T20:00:00Z'), deps });
  assert.strictEqual(r2.unchanged, 1, 'the same block is not opened twice');
  const r3 = await M.trackBlockers(db, [item], { today: new Date('2026-12-07T14:00:00Z'), deps });
  assert.strictEqual(r3.escalated, 1); assert.strictEqual(objectives[0].accountable_persona, 'amanda'); assert.ok(/ESCALATED/.test(advanced[0][1].nextAction));
});
check('Positive Pay: an alert is claimed once; a second run (another instance, a retry) never texts Ed again', async () => {
  const keys = new Map();
  const db = { from: () => {
    let row = null; let key = null;
    const q = { insert(r) { row = r; return q; }, select() { return q; }, eq(_k, v) { key = v; return q; },
      single: async () => (keys.has(row.idempotency_key) ? { data: null, error: { code: '23505', message: 'duplicate key' } } : (keys.set(row.idempotency_key, { id: `a${keys.size}`, created_at: 'now' }), { data: keys.get(row.idempotency_key), error: null })),
      limit: async () => ({ data: keys.has(key) ? [keys.get(key)] : [], error: null }) };
    return q;
  } };
  const PP = require('../lib/banking/positive_pay_watch');
  const m = { id: 'msg1', community_id: 'c1' };
  assert.strictEqual(await PP.claimAlert(db, m, 'exception', quiet), 'claimed');
  assert.strictEqual(await PP.claimAlert(db, m, 'exception', quiet), 'taken');
  assert.strictEqual(await PP.claimAlert(db, m, 'cutoff_passed_unconfirmed', quiet), 'claimed', 'a different alert kind is its own claim');
});
check('wired: Kat\'s tick records blocked runs as open work and fails only on genuine failures', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'lib/accounting/monthly_runs.js'), 'utf8');
  assert.ok(/const blockers = out\.filter\(\(r\) => Array\.isArray\(r\.blocking\) && r\.blocking\.length\);[\s\S]{0,300}trackBlockers\(supabase, blockers/.test(src));
  assert.ok(/result\.work_complete = blockers\.length === 0/.test(src));
  assert.ok(/const failed = out\.filter\(\(r\) => r\.status === 'failed'\)/.test(src));
});

(async () => {
  let pass = 0, fail = 0;
  for (const [name, fn] of tests) { try { await fn(); pass++; console.log('  ✓ ' + name); } catch (e) { fail++; console.log('  ✗ ' + name + ' :: ' + e.message); } }
  console.log(`scheduler backoff and lease: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
