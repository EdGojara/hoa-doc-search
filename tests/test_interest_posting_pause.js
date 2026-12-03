#!/usr/bin/env node
// tests/test_interest_posting_pause.js  (Ed 2026-12-01; the pause lifted under hard gates 2026-12-02)
// Ed 2026-12-02: "Interest should be a standard automated accounting function, not an approval workflow ... Remove the
// temporary approval restrictions ... without removing the underlying accounting safeguards ... Exclude Eaglewood."
// This file now proves the gates that replace the pause: interest executes under Kat's standing authority only for a
// managed association (never Eaglewood) whose configured rate and grace match the documented decision; a credit or
// waiver stays restricted; the executor re-checks the gate; the payment-history guard is untouched.
// The original 12/1 header follows.
// "Pause automatic interest posting across all associations, but keep the scheduler running and preparing
// proposed interest runs. All historical catch-up and correction runs require my approval."
// Synthetic only: no production data. Proves, for each of the four paths that hand a prepared run to
// standing authority (the scheduler tick, the staff prepare API, interest corrections, the catch-up script),
// that an interest run stays PREPARED: standing.afterPrepared escalates it to the owner and never calls the
// executor, and the executor itself (monthly_runs.approveAndPost, channel standing_authority) refuses
// interest work. Other standing authority (journal entries, recognition) is unchanged, and the owner's own
// channels still reach the run. Also: the January timing (a 1/1 due date with 30 days' grace is charged on
// 2/1 under prior_month_end) and the scheduler's configuration rows (closing_fees) are not monthly runs.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const SR = require('../lib/authorization/standing_rules');
const SA = require('../lib/authorization/standing');
const I = require('../lib/ar/monthly_interest');

const tests = []; const check = (n, fn) => tests.push([n, fn]);
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

// ---- a small in-memory PostgREST stand-in (as tests/test_delegated_authority.js) ----------------
function fakeDb(tables = {}, { rpc = {} } = {}) {
  const T = JSON.parse(JSON.stringify(tables)); const calls = { rpc: [], inserts: [], updates: [] };
  const from = (table) => {
    const st = { f: [], op: 'select', row: null, single: false, head: false, range: null, limit: null };
    const get = (r, k) => k.split('->>').reduce((o, p) => (o == null ? o : o[p.replace(/^.*->/, '')]), r);
    const ok = (r) => st.f.every((fn) => fn(r));
    const exec = () => {
      if (!(table in T)) return { data: null, error: { message: `relation "${table}" does not exist` } };
      const rows = T[table];
      if (st.op === 'insert') { const ins = (Array.isArray(st.row) ? st.row : [st.row]).map((r, i) => ({ id: `${table}-${rows.length + i + 1}`, ...r })); rows.push(...ins); calls.inserts.push({ table, rows: ins }); return { data: st.single ? ins[0] : ins, error: null }; }
      if (st.op === 'update') { const hit = rows.filter(ok); hit.forEach((r) => Object.assign(r, st.row)); calls.updates.push({ table, row: st.row, n: hit.length }); return { data: st.single ? hit[0] || null : hit, error: null }; }
      let hit = rows.filter(ok);
      if (st.range) hit = hit.slice(st.range[0], st.range[1] + 1);
      if (st.limit != null) hit = hit.slice(0, st.limit);
      if (st.head) return { data: null, count: hit.length, error: null };
      return { data: st.single ? hit[0] || null : hit, error: null };
    };
    const q = {
      select(_c, o) { if (o && o.head) st.head = true; return q; },
      insert(r) { st.op = 'insert'; st.row = r; return q; }, update(p) { st.op = 'update'; st.row = p; return q; },
      eq(k, v) { st.f.push((r) => get(r, k) === v); return q; }, neq(k, v) { st.f.push((r) => get(r, k) !== v); return q; },
      in(k, v) { st.f.push((r) => v.includes(get(r, k))); return q; }, is(k, v) { st.f.push((r) => (get(r, k) == null) === (v == null)); return q; },
      gte(k, v) { st.f.push((r) => String(get(r, k)) >= String(v)); return q; }, lte(k, v) { st.f.push((r) => String(get(r, k)) <= String(v)); return q; },
      like(k, v) { const re = new RegExp('^' + v.replace(/%/g, '.*') + '$'); st.f.push((r) => re.test(String(get(r, k) || ''))); return q; },
      contains() { return q; }, or() { return q; }, order() { return q; }, limit(n) { st.limit = n; return q; }, range(a, b) { st.range = [a, b]; return q; },
      single() { st.single = true; return q; }, maybeSingle() { st.single = true; return q; },
      then(res, rej) { return Promise.resolve(exec()).then(res, rej); },
    };
    return q;
  };
  return { from, T, calls, rpc: async (name, args) => { calls.rpc.push({ name, args }); const f = rpc[name]; return f ? f(args, T) : { data: null, error: null }; } };
}

const CID = 'c0000000-0000-4000-8000-000000000001';
// The recorded policy as production has it on 2026-12-01: Kat holds interest, journal entry, correction,
// assessment charge and recognition authority, all communities, no limits that matter here.
const auth = (cls, n) => ({ id: `a000000${n}-0000-4000-8000-000000000000`, persona: 'kat', action_class: cls, version: 1, scope_all_communities: true, executes: true, per_transaction_cents: null, per_day_cents: null, conditions: {}, revoked_at: null, superseded_at: null });
const POLICY = [auth('interest', 1), auth('journal_entry', 2), auth('correction', 3), auth('assessment_charge', 4), auth('recognition', 5)];

// The four shapes the four paths hand to standing.afterPrepared.
const interestRun = (id = 'run-int') => ({ id, community_id: CID, process: 'interest', status: 'prepared', run_date: '2026-12-01', period_month: '2026-12-01', exceptions: [],
  preview: { items: [{ tenure_id: 't1', address: '1 A St', interest_cents: 1188, eligible_principal_cents: 142500 }, { tenure_id: 't2', address: '2 B St', interest_cents: 771, eligible_principal_cents: 92500 }] } });
const ownerItem = (id, extra) => ({ id, label: id, amount_cents: 500, evidence: { basis: 'Interest under the configured policy', source: 'policy:community_accounting_automation.interest' },
  entries: [{ posting_date: '2026-12-01', source_reference: `KATJE:${id}`, lines: [{ account_number: '1300', debit_cents: 500 }, { account_number: '4030', credit_cents: 500 }] }], ...extra });
const correctionRun = (id = 'run-corr') => ({ id, community_id: CID, process: 'journal_entry', status: 'prepared', period_month: '2026-12-01', exceptions: [],
  preview: { submitted: [{ id: 'intcorr-t1-2026-10-1' }], items: [ownerItem('intcorr-t1-2026-10-1', { homeowner: { property_id: 'p1', charge_category: 'interest', kind: 'credit', corrects_month: '2026-10', tenure_id: 't1' } })] } });
const catchUpRun = (id = 'run-catch') => ({ id, community_id: CID, process: 'journal_entry', status: 'prepared', period_month: '2026-11-01', exceptions: [],
  preview: { submitted: [{ id: 'wv-int-2026-09-t1' }], items: [ownerItem('wv-int-2026-09-t1', { homeowner: { property_id: 'p1', charge_category: 'interest', kind: 'charge', corrects_month: '2026-09', tenure_id: 't1' } })] } });
const plainJeRun = (id = 'run-je') => ({ id, community_id: CID, process: 'journal_entry', status: 'prepared', period_month: '2026-11-01', exceptions: [],
  preview: { items: [{ id: 'i1', label: 'Accrue the landscaping invoice', amount_cents: 50000, evidence: { basis: 'Accrue the November landscaping invoice', source: 'invoice:abc', invoice_id: 'abc' },
    entries: [{ posting_date: '2026-11-20', source_reference: 'KATJE:i1', lines: [{ account_number: '6100', debit_cents: 50000 }, { account_number: '2100', credit_cents: 50000 }] }] }] } });

const db = (runs, { code = '1008', policy = { rate_bps: 1000, grace_days: 30, calc_cutoff: 'prior_month_end' } } = {}) => fakeDb({ delegated_authorities: POLICY, accounting_runs: runs,
  communities: [{ id: CID, name: 'Example Estates', account_code: code, management_status: code === '1003' ? 'archived' : 'active' }],
  community_accounting_automation: policy ? [{ community_id: CID, process: 'interest', enabled: true, settings: policy }] : [], journal_entries: [], journal_entry_lines: [{ account_id: 'a6100' }, { account_id: 'a2100' }, { account_id: 'a1300' }, { account_id: 'a4030' }], authorization_events: [], objectives: [], objective_events: [],
  accounting_periods: [{ community_id: CID, period_start: '2026-11-01', period_end: '2026-11-30', status: 'open' }, { community_id: CID, period_start: '2026-12-01', period_end: '2026-12-31', status: 'open' }],
  chart_of_accounts: [{ id: 'a1300', community_id: CID, account_number: '1300', account_type: 'asset' }, { id: 'a4030', community_id: CID, account_number: '4030', account_type: 'revenue' }, { id: 'a6100', community_id: CID, account_number: '6100', account_type: 'expense' }, { id: 'a2100', community_id: CID, account_number: '2100', account_type: 'liability' }] });
// The executor stand-in: records every call (a paused run must never reach it).
const executor = () => { const calls = []; return { calls, approveAndPost: async (_s, a) => { calls.push(a); return { status: 'posted', result: { posted: [] } }; } }; };

// ---- the switch ------------------------------------------------------------------------------
check('the switch is a code constant: nothing is paused now (12/2), and no setting or environment flag reads it', () => {
  assert.deepStrictEqual([...SR.PAUSED], []);
  assert.ok(!SR.isPaused('interest'));
  const src = read('lib/authorization/standing_rules.js');
  assert.ok(/const PAUSED = new Set\(\[\]\);/.test(src));
  assert.ok(!/process\.env/.test(src), 'no environment flag changes it');
});
check('the hard gates: Eaglewood refused; no policy refused; a policy that differs from the documented decision refused; a compliant one passes', () => {
  const IR = require('../lib/accounting/interest_review');
  const g = (code, settings, status = 'active') => SR.interestGateProblems({ community: { name: 'X', account_code: code, management_status: status }, policyCheck: IR.policyCheck(code, settings) });
  assert.ok(g('1003', { rate_bps: 1000, grace_days: 30 }, 'archived').some((x) => /excluded/.test(x)), 'Eaglewood');
  assert.ok(g('1007', null).length, 'AM has no policy row: held');
  assert.ok(g('1004', { rate_bps: 1000, grace_days: 30 }).length, 'LOPF grace must be 0');
  assert.ok(g('1005', { rate_bps: 1200, grace_days: 30 }).length, 'QR at 12% is not the decided 10%');
  assert.deepStrictEqual(g('1008', { rate_bps: 1000, grace_days: 30 }), []);
  assert.deepStrictEqual(g('1004', { rate_bps: 1000, grace_days: 0 }), []);
});
check('decide: interest executes under an interest authority; a credit or waiver is restricted', () => {
  assert.strictEqual(SR.decide({ authority: POLICY[0], classes: ['interest'], covered: () => true }).decision, 'execute');
  assert.strictEqual(SR.itemClass('journal_entry', { homeowner: { kind: 'credit', charge_category: 'interest', corrects_month: '2026-10' } }), 'homeowner_credit');
  assert.strictEqual(SR.decide({ authority: POLICY[0], classes: ['interest', 'homeowner_credit'], covered: () => true }).decision, 'escalate');
});
check('isInterestWork: interest runs, interest corrections and catch-ups are interest work; an ordinary entry is not', () => {
  assert.ok(SR.isInterestWork(interestRun())); assert.ok(SR.isInterestWork(correctionRun())); assert.ok(SR.isInterestWork(catchUpRun()));
  assert.ok(SR.isInterestWork({ process: 'journal_entry', preview: { submitted: [{ id: 'intcorr-x-2026-10-1' }] } }), 'an intcorr- id alone is enough');
  assert.ok(!SR.isInterestWork(plainJeRun()));
  assert.ok(!SR.isInterestWork({ process: 'recognition', preview: { items: [] } }));
});
check('covers / assertRequestAllowed: interest is covered, so a request to Ed for routine interest is refused (no approval emails)', async () => {
  const d = db([]);
  assert.ok(await SA.covers(d, 'kat', 'interest', CID));
  await assert.rejects(SA.assertRequestAllowed(d, { scope: 'accounting_runs', classes: ['interest'], communityIds: [CID], persona: 'kat' }), (e) => e.code === 'standing_authority_applies');
});
check('authorize: Eaglewood and an association with no policy are refused before anything executes', async () => {
  for (const opt of [{ code: '1003' }, { code: '1007', policy: null }]) {
    const run = interestRun(); const d = db([run], opt); const ex = executor();
    const r = await SA.authorize({ supabase: d, persona: 'kat', action_class: 'interest', items: [{ run_id: run.id }], ctx: { monthlyRuns: ex } });
    assert.strictEqual(r.decision, 'refuse', JSON.stringify(r)); assert.strictEqual(ex.calls.length, 0);
  }
});

// ---- the four paths: a compliant interest run posts under standing authority; a credit correction does not ----
const paths = [
  ['the scheduler tick (kat_monthly_accounting: a monthly interest run)', interestRun, {}, 'execute'],
  ['the staff prepare API (api/accounting_runs: an interest run)', () => interestRun('run-int-staff'), { evidence: { explanation: 'Prepared at the request of staff@example.com', source: 'staff_request:staff@example.com' } }, 'execute'],
  ['interest corrections that CREDIT the owner (a waiver-shaped credit)', correctionRun, { evidence: { explanation: 'Interest corrections under the configured interest policy: the ledger changed', source: 'policy:community_accounting_automation.interest' } }, 'escalate'],
  ['the catch-up (interest charges from 8/1)', catchUpRun, { evidence: { explanation: 'Interest catch-up under the configured policy through 2026-11', source: 'policy:community_accounting_automation.interest' } }, 'execute'],
];
for (const [name, mk, opts, want] of paths) {
  check(`${name}: afterPrepared -> ${want}`, async () => {
    const run = mk(); const d = db([run]); const ex = executor();
    const quiet = { warn() {}, error() {}, log() {} };
    const out = await SA.afterPrepared(d, run, { ...opts, logger: quiet, ctx: { monthlyRuns: ex } });
    assert.strictEqual(out.decision, want, JSON.stringify(out));
    assert.strictEqual(ex.calls.length, want === 'execute' ? 1 : 0);
    if (want === 'execute') assert.strictEqual(ex.calls[0].approval.channel, 'standing_authority');
  });
}
check('control: an ordinary journal entry still executes under Kat\'s standing authority (other authority unchanged)', async () => {
  const run = plainJeRun(); const d = db([run]); const ex = executor();
  const out = await SA.afterPrepared(d, run, { logger: { warn() {}, error() {} }, ctx: { monthlyRuns: ex } });
  assert.strictEqual(out.decision, 'execute', JSON.stringify(out)); assert.strictEqual(ex.calls.length, 1);
  assert.strictEqual(ex.calls[0].approval.channel, 'standing_authority');
});
check('Amanda clearing the review cannot post it either: a reviewed interest run still escalates', async () => {
  const run = correctionRun(); const d = db([run]); const ex = executor();
  const out = await SA.authorize({ supabase: d, persona: 'kat', action_class: 'journal_entry', items: [{ run_id: run.id }], reviewed: { by: 'ai-team:amanda' }, ctx: { monthlyRuns: ex } });
  assert.strictEqual(out.decision, 'escalate'); assert.strictEqual(ex.calls.length, 0);
});

// ---- the executor refuses interest work under standing authority -------------------------------
check('monthly_runs.approveAndPost re-checks the gate: standing interest for Eaglewood is refused before any write', async () => {
  const M = require('../lib/accounting/monthly_runs');
  for (const run of [interestRun(), catchUpRun()]) {
    const d = db([run], { code: '1003' });
    await assert.rejects(M.approveAndPost(d, { run_id: run.id, approval: { channel: 'standing_authority', authority_id: POLICY[0].id, persona: 'kat', evidence: {} } }), (e) => e.code === 'interest_gate', run.id);
    assert.strictEqual(d.T.accounting_runs[0].status, 'prepared'); assert.ok(!d.calls.updates.length && !d.calls.inserts.length);
  }
});
check('the owner\'s own channels are not paused: an in-app approval of an interest run passes the pause (and goes on to its usual checks)', async () => {
  const M = require('../lib/accounting/monthly_runs');
  const d = db([interestRun()]);
  let err = null;
  try { await M.approveAndPost(d, { run_id: 'run-int', approval: { channel: 'in_app', user_id: 'u', email: 'owner@example.com' } }); } catch (e) { err = e; }
  assert.ok(!err || err.code !== 'interest_posting_paused', 'the pause applies to standing authority only');
});
check('every path that posts under standing authority goes through afterPrepared (the pause sees all four)', () => {
  const tick = read('lib/accounting/monthly_runs.js'); const t = tick.slice(tick.indexOf('async function dailyTick'), tick.indexOf('async function bankTick'));
  assert.ok(/standing'\)\.afterPrepared\(/.test(t) && !/approveAndPost\(/.test(t), 'the scheduler tick');
  assert.ok(/standing'\)\.afterPrepared\(/.test(read('api/accounting_runs.js')), 'the staff prepare API');
  const ic = read('lib/accounting/interest_corrections.js'); assert.ok(/standing'\)\.afterPrepared\(/.test(ic) && !/approveAndPost\(/.test(ic), 'interest corrections');
  // Ed 2026-12-01: the catch-up (the script and Kat's own prepareInterestCatchUp) is preparation only: it never hands the
  // run to standing authority or the executor; the owner approves it.
  const cu = read('scripts/prepare_interest_catchup.js'); assert.ok(!/afterPrepared\(/.test(cu) && !/approveAndPost\(/.test(cu), 'the catch-up script');
  const mr = read('lib/accounting/monthly_runs.js'); const at = mr.indexOf('async function prepareInterestCatchUp'); const kc = mr.slice(at, at + 4000);
  assert.ok(at > 0 && !/afterPrepared\(|approveAndPost\(/.test(kc), 'Kat catch-up');
  assert.ok(/approval: \{ channel: 'standing_authority'/.test(read('lib/authorization/standing.js')), 'the one standing executor');
});
check('the bank reconciliation and receipt guards are untouched (paymentHistoryGate still blocks an interest run)', () => {
  const src = read('lib/accounting/monthly_runs.js');
  assert.ok(src.includes("code: 'payment_history_incomplete', severity: 'blocking'") && src.includes("code: 'bank_not_reconciled', severity: 'blocking'") && src.includes('paymentHistoryGate(supabase, { community_id, run_date: rd'));
});

// ---- the scheduler: configuration rows are not monthly runs ------------------------------------
check('the tick schedules interest, recognition and the reconciliations only; closing_fees is configuration, not a run', () => {
  const M = require('../lib/accounting/monthly_runs');
  assert.deepStrictEqual([...M.SCHEDULED].sort(), ['account_reconciliation', 'bank_reconciliation', 'interest', 'recognition']);
  assert.ok(!M.SCHEDULED.has('closing_fees') && !M.PROCESSES.has('closing_fees'));
  const src = read('lib/accounting/monthly_runs.js'); const t = src.slice(src.indexOf('async function dailyTick'), src.indexOf('async function bankTick'));
  assert.ok(/if \(!SCHEDULED\.has\(a\.process\)\) continue;/.test(t));
});
check('prepare refuses an unknown process up front (it never falls through to the interest engine)', async () => {
  const M = require('../lib/accounting/monthly_runs');
  const d = fakeDb({});
  await assert.rejects(M.prepare(d, { community_id: CID, process: 'closing_fees', period_month: '2026-12-01' }), (e) => e.code === 'invalid_input' && /closing_fees/.test(e.message));
  assert.ok(!d.calls.inserts.length, 'no failed run row is written');
});

// ---- the January timing --------------------------------------------------------------------
const props = [{ id: 'p1', street_address: '1 A St' }];
const ten = [{ id: 't1', property_id: 'p1', kind: 'owner', start_date: '2020-01-01', end_date: null }];
const asmt = (date, extra = {}) => ({ id: `a-${date}`, tenure_id: 't1', property_id: 'p1', transaction_date: date, txn_type: 'charge', charge_category: 'assessment', amount_cents: 142500, ...extra });
const pay = (date, cents) => ({ id: `pay-${date}`, tenure_id: 't1', property_id: 'p1', transaction_date: date, txn_type: 'payment', charge_category: 'payment', amount_cents: -cents });
const WV = { rate_bps: 1000, grace_days: 30, due_offset_days: 0, calc_cutoff: 'prior_month_end' };
const CG = { rate_bps: 1000, grace_days: 30, due_offset_days: 0 };
const run = (rows, settings, runDate) => {
  const r = I.computeInterest({ rows, tenures: ten, properties: props, runDate, asOfDate: I.cutoffFor(settings, runDate), cutoverDate: '2026-08-01', settings });
  const it = r.items.find((x) => x.tenure_id === 't1');
  return { principal: it ? it.eligible_principal_cents : 0, interest: it ? it.interest_cents : 0, cutoff: r.as_of_date };
};
check('WV (prior_month_end, 30 days): a 1/1/2027 assessment is charged on the 2/1/2027 run (cutoff 1/31), not first on 3/1', () => {
  const r = run([asmt('2027-01-01')], WV, '2027-02-01');
  assert.strictEqual(r.cutoff, '2027-01-31'); assert.strictEqual(r.principal, 142500); assert.strictEqual(r.interest, 1188);
  assert.strictEqual(run([asmt('2027-01-01')], WV, '2027-03-01').principal, 142500, 'and still on 3/1');
  assert.strictEqual(run([asmt('2027-01-01')], WV, '2027-01-01').principal, 0, 'not on 1/1 (cutoff 12/31: not yet billed)');
});
check('WV edges: a 1/2 due date (grace ends 2/1, after the 1/31 cutoff) waits for 3/1; a 12/1 charge is charged on 1/1; Feb has 28 days', () => {
  assert.strictEqual(run([asmt('2027-01-02')], WV, '2027-02-01').principal, 0);
  assert.strictEqual(run([asmt('2027-01-02')], WV, '2027-03-01').principal, 142500);
  assert.strictEqual(run([asmt('2026-12-01')], WV, '2027-01-01').principal, 142500, '12/1 + 30 = 12/31, the cutoff of the 1/1 run');
  assert.strictEqual(run([asmt('2027-02-01')], WV, '2027-03-01').principal, 0, '2/1 + 30 = 3/3, after the 2/28 cutoff');
  assert.strictEqual(run([asmt('2027-02-01')], WV, '2027-04-01').principal, 142500);
});
check('WV receipts: a payment dated on the cutoff (1/31) counts; one dated 2/1 does not reduce the 2/1 run', () => {
  assert.strictEqual(run([asmt('2027-01-01'), pay('2027-01-31', 142500)], WV, '2027-02-01').principal, 0);
  assert.strictEqual(run([asmt('2027-01-01'), pay('2027-01-31', 42500)], WV, '2027-02-01').principal, 100000);
  assert.strictEqual(run([asmt('2027-01-01'), pay('2027-02-01', 142500)], WV, '2027-02-01').principal, 142500);
});
check('CG (standard prior-month-end cutoff, 30 days): Sections 1-7 due 1/15 (recorded due date) are first charged 3/1; Section 8 due 1/1 on 2/1', () => {
  assert.strictEqual(run([asmt('2027-01-01', { due_date: '2027-01-15' })], CG, '2027-02-01').principal, 0, 'grace ends 2/14');
  assert.strictEqual(run([asmt('2027-01-01', { due_date: '2027-01-15' })], CG, '2027-03-01').principal, 142500);
  assert.strictEqual(run([asmt('2027-01-01')], CG, '2027-02-01').principal, 142500, 'Section 8: grace ends 1/31, before the 2/1 run');
  assert.strictEqual(run([asmt('2027-01-15')], { ...CG, due_offset_days: 0 }, '2027-02-01').principal, 0, 'billed on 1/15 with no due date: the same answer');
});
check('explicit run_date mode (no association uses it): grace ending ON the run date is not yet charged', () => {
  const RD = { ...CG, calc_cutoff: 'run_date' };
  assert.strictEqual(run([asmt('2027-01-02')], RD, '2027-02-01').principal, 0);
  assert.strictEqual(run([asmt('2027-01-01')], RD, '2027-01-31').principal, 0);
  assert.strictEqual(run([asmt('2027-01-01')], RD, '2027-02-01').principal, 142500);
});
check('the standard (Ed 2026-12-01): a policy without calc_cutoff uses the prior month-end; 12/1 interest is calculated at 11/30', () => {
  assert.strictEqual(I.cutoffFor({ rate_bps: 1000, grace_days: 30 }, '2026-12-01'), '2026-11-30');
  assert.strictEqual(I.cutoffFor({}, '2026-12-01'), '2026-11-30');
  assert.strictEqual(I.cutoffFor(WV, '2026-12-01'), '2026-11-30');
  assert.strictEqual(I.cutoffFor(CG, '2026-12-15'), '2026-11-30', 'regardless of the execution date');
  assert.strictEqual(I.cutoffFor({ calc_cutoff: 'run_date' }, '2026-12-01'), null);
  const r = run([asmt('2026-11-15'), pay('2026-12-01', 142500)], CG, '2026-12-01');
  assert.strictEqual(r.cutoff, '2026-11-30'); assert.strictEqual(r.principal, 0, 'a 11/15 charge is not past due at 11/30; a 12/1 receipt is after the cutoff');
});

(async () => {
  let passed = 0; let failed = 0;
  for (const [n, fn] of tests) { try { await fn(); passed++; console.log('  ok  ', n); } catch (e) { failed++; console.log('  FAIL', n, '\n       ', e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n        ') : e); } }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
