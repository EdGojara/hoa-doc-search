#!/usr/bin/env node
// tests/test_recognition_scheduled_date.js  (Ed 2026-12-01)
// "The prepaid process needs to distinguish between: Approval of a prepaid expense schedule. The scheduled
// recognition date. Actual expense recognition." and "Recognition must follow the actual service period and approved
// recognition schedule." Synthetic data. Proves, in code (the database side is tests/sql/599_..._e2e.mjs, 623):
//   - approving a cutoff deferral posts only the DEFER entry and activates the schedule; it never recognizes;
//   - the scheduled date of each month (recognition_engine.postingDateFor): a one-time event on its service date,
//     a recurring monthly service and in-force insurance at the month end, deferred revenue on the 1st (unchanged);
//   - the monthly run posts a month only on or after that date: a future service date waits (listed, not blocking)
//     and is picked up by the next run with its scheduled date, not flagged as catch-up;
//   - a month already recognized is never posted again (duplicate recognition).
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const assert = require('assert');
const C = require('../lib/accounting/cutoff_adjustments');
const MR = require('../lib/accounting/monthly_runs');
const RE = require('../lib/accounting/recognition_engine');
const POSTING = require('../lib/accounting/posting');

let passed = 0; let failed = 0;
const t = async (name, fn) => { try { await fn(); passed++; console.log('  ok  ', name); } catch (e) { failed++; console.log('  FAIL', name, '\n       ', e.message); } };

// ---- schedules as the database holds them
const EVENT = { id: 'event', description: 'Holiday event 12/05', schedule_type: 'prepaid_expense', period_start: '2026-12-05', period_end: '2026-12-05' };
const GATE = { id: 'gate', description: 'Gate monitoring (monthly)', schedule_type: 'prepaid_expense', period_start: '2026-11-01', period_end: '2027-01-31' };
const INS = { id: 'ins', description: 'Insurance in force 6/15-6/14', schedule_type: 'prepaid_expense', period_start: '2026-06-15', period_end: '2027-06-14' };
const ASSESS = { id: 'assess', description: '2026 Annual Assessment revenue', schedule_type: 'deferred_revenue', period_start: '2026-01-01', period_end: '2026-12-31' };
const PRORATE = { id: 'prorate', description: 'New owner share from 9/15', schedule_type: 'deferred_revenue', period_start: '2026-09-15', period_end: '2026-12-31' };

// A read-only Supabase stand-in for the recognition tables; rpc records the call and the posting.
function fakeBooks(tables) {
  const calls = [];
  const sb = { calls, from(name) {
    const st = { f: {} };
    const rows = () => (tables[name] || []).filter((r) => Object.entries(st.f).every(([k, v]) => r[k] === undefined || r[k] === v));
    const q = { select() { return q; }, eq(k, v) { st.f[k] = v; return q; }, order() { return q; }, lte() { return q; }, gte() { return q; }, limit() { return q; },
      maybeSingle() { return Promise.resolve({ data: null, error: null }); },
      range(a, b) { return Promise.resolve({ data: rows().slice(a, b + 1), error: null }); },
      then(res, rej) { return Promise.resolve({ data: rows(), error: null }).then(res, rej); } };
    return q; },
  rpc(n, a) {
    calls.push([n, a]);
    if (n === 'post_recognition_period') {
      if ((tables.recognition_postings || []).some((p) => p.schedule_id === a.p_schedule_id && p.period_month === a.p_period_month && p.kind === 'recognition' && !p.reversed_by_posting_id)) return Promise.resolve({ data: null, error: { message: 'already recognized' } });
      (tables.recognition_postings = tables.recognition_postings || []).push({ schedule_id: a.p_schedule_id, period_month: a.p_period_month, kind: 'recognition', reversed_by_posting_id: null, posting_date: a.p_posting_date });
      return Promise.resolve({ data: `posting-${calls.length}`, error: null });
    }
    return Promise.resolve({ data: null, error: null });
  } };
  return sb;
}
const active = (s) => ({ ...s, community_id: 'c', status: 'active', balance_account_number: s.schedule_type === 'prepaid_expense' ? '1410' : '2205', balance_account_id: s.schedule_type === 'prepaid_expense' ? 'a1410' : 'a2205', recognition_account_id: 'r' });
const per = (sid, m, c) => ({ schedule_id: sid, period_month: m, scheduled_cents: c });
const done = (sid, m) => ({ schedule_id: sid, period_month: m, kind: 'recognition', reversed_by_posting_id: null });
const world = () => ({
  recognition_schedules: [active(EVENT), active(GATE), active(INS), active(ASSESS)],
  recognition_schedule_periods: [per('event', '2026-12-01', 250000), per('gate', '2026-11-01', 30000), per('gate', '2026-12-01', 30000), per('gate', '2027-01-01', 30000),
    per('ins', '2026-11-01', 10000), per('ins', '2026-12-01', 10000), per('ins', '2027-01-01', 10000), per('assess', '2026-11-01', 100000), per('assess', '2026-12-01', 100000)],
  recognition_postings: [done('gate', '2026-11-01'), done('ins', '2026-11-01'), done('assess', '2026-11-01')],
  journal_entry_lines: [],
});

(async () => {
  console.log('Recognition: approval, the scheduled date, and actual recognition');

  await t('the scheduled date: one-time event on its service date; monthly service and in-force insurance at the month end; final partial month on the coverage end; deferred revenue on the 1st (or the settlement date in its first month)', () => {
    assert.strictEqual(RE.postingDateFor(EVENT, '2026-12-01'), '2026-12-05');
    assert.strictEqual(RE.postingDateFor(GATE, '2026-11-01'), '2026-11-30');
    assert.strictEqual(RE.postingDateFor(GATE, '2026-12-01'), '2026-12-31');
    assert.strictEqual(RE.postingDateFor(INS, '2026-06-01'), '2026-06-30', 'coverage starting 6/15: the June share at the month end');
    assert.strictEqual(RE.postingDateFor(INS, '2027-02-01'), '2027-02-28');
    assert.strictEqual(RE.postingDateFor(INS, '2027-06-01'), '2027-06-14', 'coverage ending 6/14: the last day of service');
    assert.strictEqual(RE.postingDateFor(ASSESS, '2026-12-01'), '2026-12-01', 'deferred revenue keeps the 1st');
    assert.strictEqual(RE.postingDateFor(PRORATE, '2026-09-01'), '2026-09-15', 'never released before the charge exists');
    assert.strictEqual(RE.postingDateFor(PRORATE, '2026-10-01'), '2026-10-01');
    assert.strictEqual(RE.postingDateFor({ schedule_type: 'prepaid_expense' }, '2028-02-01'), '2028-02-29', 'no period end: the month end (leap year)');
  });

  await t('today is the Texas date (a 12/31 evening run in Houston is still 12/31)', () => {
    assert.strictEqual(RE.todayCentral(new Date('2027-01-01T03:00:00Z')), '2026-12-31');
    assert.strictEqual(RE.todayCentral(new Date('2027-01-01T07:00:00Z')), '2027-01-01');
  });

  await t('December run prepared 12/01: deferred revenue posts 12/01; the 12/05 event, the monthly service and insurance (12/31) wait, listed and not blocking', async () => {
    const W = world(); const sb = fakeBooks(W);
    const r = await MR.previewRecognition(sb, { community_id: 'c', period_month: '2026-12-01', today: '2026-12-01' });
    assert.deepStrictEqual(r.items.map((i) => [i.schedule_id, i.month, i.posting_date, i.catch_up]), [['assess', '2026-12-01', '2026-12-01', false]]);
    const w = r.exceptions.find((e) => e.code === 'not_yet_due');
    assert.ok(w && w.severity === 'info', 'listed as information');
    assert.deepStrictEqual(w.waiting.map((x) => [x.schedule_id, x.posting_date]).sort(), [['event', '2026-12-05'], ['gate', '2026-12-31'], ['ins', '2026-12-31']]);
    assert.ok(!r.exceptions.some((e) => e.code === 'catch_up'), 'nothing is catch-up');
    const out = await MR.postRecognition(sb, { preview: { items: r.items } }, 'Kat', { today: '2026-12-01' });
    assert.deepStrictEqual(sb.calls.map(([n, a]) => [n, a.p_schedule_id, a.p_posting_date]), [['post_recognition_period', 'assess', '2026-12-01']]);
    assert.strictEqual(out.posted, 1);
  });

  await t('future service date: a run on 12/04 still does not post the 12/05 event; on 12/05 it posts dated 12/05', async () => {
    const W = world();
    let r = await MR.previewRecognition(fakeBooks(W), { community_id: 'c', period_month: '2026-12-01', today: '2026-12-04' });
    assert.ok(!r.items.some((i) => i.schedule_id === 'event'));
    r = await MR.previewRecognition(fakeBooks(W), { community_id: 'c', period_month: '2026-12-01', today: '2026-12-05' });
    const ev = r.items.find((i) => i.schedule_id === 'event');
    assert.deepStrictEqual([ev.month, ev.posting_date, ev.catch_up], ['2026-12-01', '2026-12-05', false]);
    assert.ok(!r.items.some((i) => i.schedule_id === 'gate' || i.schedule_id === 'ins'), 'month-end items still wait on 12/05');
  });

  await t('January run prepared 1/1: December\'s monthly service and insurance post dated 12/31, not flagged catch-up; the event dated 12/05; a month due at the last run is catch-up', async () => {
    const W = world(); W.recognition_postings.push(done('assess', '2026-12-01'));
    W.recognition_schedule_periods.push(per('assess', '2027-01-01', 100000));
    W.recognition_postings = W.recognition_postings.filter((p) => !(p.schedule_id === 'ins' && p.period_month === '2026-11-01'));   // November insurance never posted
    const sb = fakeBooks(W);
    const r = await MR.previewRecognition(sb, { community_id: 'c', period_month: '2027-01-01', today: '2027-01-01' });
    const got = Object.fromEntries(r.items.map((i) => [`${i.schedule_id} ${i.month}`, [i.posting_date, i.catch_up]]));
    assert.deepStrictEqual(got['gate 2026-12-01'], ['2026-12-31', false]);
    assert.deepStrictEqual(got['event 2026-12-01'], ['2026-12-05', false]);
    assert.deepStrictEqual(got['ins 2026-11-01'], ['2026-11-30', true], 'November was due before the December run: catch-up');
    assert.deepStrictEqual(got['ins 2026-12-01'], ['2026-12-31', false]);
    assert.deepStrictEqual(got['assess 2027-01-01'], ['2027-01-01', false]);
    assert.ok(!got['gate 2027-01-01'] && !got['ins 2027-01-01'], 'January prepaid months wait for 1/31');
    assert.ok(r.exceptions.some((e) => e.code === 'catch_up' && /1 entry/.test(e.text)));
    await MR.postRecognition(sb, { preview: { items: r.items } }, 'Kat', { today: '2027-01-01' });
    assert.ok(sb.calls.every(([, a]) => a.p_posting_date <= '2027-01-01'), 'nothing posts dated after today');
    assert.deepStrictEqual(sb.calls.find(([, a]) => a.p_schedule_id === 'gate')[1].p_posting_date, '2026-12-31');
  });

  await t('insurance and in-force coverage: monthly amortization continues month by month at each month end', async () => {
    const W = world(); W.recognition_schedules = [active(INS)]; W.recognition_postings = [];
    W.recognition_schedule_periods = ['2026-06-01', '2026-07-01', '2026-08-01', '2026-09-01', '2026-10-01', '2026-11-01'].map((m) => per('ins', m, 10000));
    const sb = fakeBooks(W);
    const r = await MR.previewRecognition(sb, { community_id: 'c', period_month: '2026-12-01', today: '2026-12-01' });
    assert.deepStrictEqual(r.items.map((i) => i.posting_date), ['2026-06-30', '2026-07-31', '2026-08-31', '2026-09-30', '2026-10-31', '2026-11-30']);
  });

  await t('duplicate recognition: a posted month is never offered again, and a stale run item is refused, not posted twice', async () => {
    const W = world(); const sb = fakeBooks(W);
    const r = await MR.previewRecognition(sb, { community_id: 'c', period_month: '2026-12-01', today: '2027-01-02' });
    assert.ok(!r.items.some((i) => i.month === '2026-11-01'), 'November (posted) is not offered');
    await MR.postRecognition(sb, { preview: { items: r.items } }, 'Kat', { today: '2027-01-02' });
    const n = W.recognition_postings.length;
    await assert.rejects(MR.postRecognition(sb, { preview: { items: r.items.slice(0, 1) } }, 'Kat', { today: '2027-01-02' }), /already recognized/);
    assert.strictEqual(W.recognition_postings.length, n);
  });

  await t('a run item whose date has not arrived is never posted (a run prepared under the old rule, or approved early)', async () => {
    const sb = fakeBooks(world());
    const out = await MR.postRecognition(sb, { preview: { items: [{ schedule_id: 'event', schedule: 'Holiday event', month: '2026-12-01', posting_date: '2026-12-05', amount_cents: 250000 }] } }, 'Kat', { today: '2026-12-01' });
    assert.strictEqual(sb.calls.length, 0);
    assert.deepStrictEqual([out.posted, out.waiting, out.amount_cents], [0, 1, 0]);
  });

  await t('postDueRecognition (scripts): posts only months whose date has arrived, with that date', async () => {
    const W = world(); const sb = fakeBooks(W);
    const res = await RE.postDueRecognition({ supabase: sb, communityId: 'c', throughMonth: '2026-12-01', actor: 'test', today: '2026-12-01' });
    assert.deepStrictEqual(sb.calls.map(([, a]) => [a.p_schedule_id, a.p_posting_date]), [['assess', '2026-12-01']]);
    assert.deepStrictEqual(res.filter((x) => x.waiting_until).map((x) => [x.month, x.waiting_until]).sort(), [['2026-12-01', '2026-12-05'], ['2026-12-01', '2026-12-31'], ['2026-12-01', '2026-12-31']]);
  });

  // ---- approval of a cutoff deferral on a registered prepaid control account (migration 609): the 12/05 event case
  const ACCOUNTS = [['1410', 'Prepaid Expenses', 'asset'], ['2000', 'Accounts Payable', 'liability'], ['5200', 'Landscape', 'expense'], ['5205', 'Landscape (MUD)', 'expense'], ['6100', 'Social events', 'expense']]
    .map(([account_number, account_name, account_type]) => ({ account_number, account_name, account_type, fund_code: 'OPR', is_active: true }));
  const L = (n, type, d, c = 0) => ({ account_number: n, account_type: type, debit_cents: d, credit_cents: c });
  const NOV = { bs_categories: [{ id: 'cat-pre', name: 'Prepaid expenses', section: 'asset' }], period: { period_start: '2026-11-01', period_end: '2026-11-30' }, accounts: ACCOUNTS, already: new Set(), schedules_for: new Set(), late_bills: [],
    prepaid_bills: [{ id: 'bEvent', vendor: 'Event vendor (test)', invoice_number: 'E-1', invoice_date: '2026-11-20', service_period_start: '2026-12-05', service_period_end: '2026-12-05', total_cents: 250000, status: 'approved' },
      { id: 'bSplit', vendor: 'Landscaper (test)', invoice_number: 'L-1', invoice_date: '2026-11-20', service_period_start: '2026-12-01', service_period_end: '2026-12-31', total_cents: 600000, status: 'approved' }],
    invoices: { bEvent: { original: { id: 'jeE', reference: 'JE-T-1', posting_date: '2026-11-20', status: 'posted', lines: [L('6100', 'expense', 250000), L('2000', 'liability', 0, 250000)] } },
      bSplit: { original: { id: 'jeS', reference: 'JE-T-2', posting_date: '2026-11-20', status: 'posted', lines: [L('5200', 'expense', 500000), L('5205', 'expense', 100000), L('2000', 'liability', 0, 600000)] } } } };
  const nov = C.buildProposals(NOV);

  await t('approving a deferral posts only the DEFER and activates the schedule: no recognition at approval (one-time event and split one-month bill, control account)', async () => {
    assert.deepStrictEqual(nov.items.map((i) => i.id).sort(), ['defer:bEvent', 'defer:bSplit'], JSON.stringify(nov.holds));
    const db = { account_funds: [{ id: 'f', fund_code: 'OPR', community_id: 'c' }], chart_of_accounts: ACCOUNTS.map((a, i) => ({ id: `a${a.account_number}`, community_id: 'c', account_number: a.account_number, fund_id: 'f' })),
      gl_control_accounts: [{ community_id: 'c', account_id: 'a1410', position: 'prepaid_expense' }], journal_entries: [], recognition_schedules: [], recognition_schedule_segments: [], recognition_postings: [] };
    const calls = [];
    const q = (table) => { const st = { filters: [], op: 'select', row: null };
      const api = { select() { return api; }, eq(k, v) { st.filters.push((r) => r[k] === v); return api; }, in(k, v) { st.filters.push((r) => v.includes(r[k])); return api; }, limit() { return api; }, order() { return api; },
        insert(row) { st.op = 'insert'; st.row = row; return api; }, update(row) { st.op = 'update'; st.row = row; return api; }, single() { st.one = true; return api; },
        then(res, rej) { try {
          let out;
          if (st.op === 'insert') { const r = { id: `${table}-${db[table].length + 1}`, ...st.row }; db[table].push(r); calls.push(['insert', table, { ...r }]); out = st.one ? r : [r]; }
          else if (st.op === 'update') { const rs = db[table].filter((r) => st.filters.every((f) => f(r))); rs.forEach((r) => Object.assign(r, st.row)); calls.push(['update', table, st.row]); out = rs; }
          else { const rs = (db[table] || []).filter((r) => st.filters.every((f) => f(r))); out = st.one ? rs[0] : rs; }
          return Promise.resolve({ data: out, error: null }).then(res, rej);
        } catch (e) { return Promise.reject(e).then(res, rej); } } };
      return api; };
    const sb = { from: q, rpc: async (n, a) => { calls.push(['rpc', n, a]); return { data: null, error: null }; } };
    const orig = POSTING.postJournalEntry;
    POSTING.postJournalEntry = async (o) => { const e = { id: `je-${db.journal_entries.length + 1}`, reference: `JE-T-${db.journal_entries.length + 10}`, ...o }; db.journal_entries.push(e); calls.push(['je', o]); return { entry: e }; };
    try {
      const res = await C.postApproved(sb, { id: 'run-nov', community_id: 'c', preview: nov }, { include: ['defer:bEvent', 'defer:bSplit'], approver: 'owner@example.test (authenticated in-app approval)', approval: { channel: 'in_app', user_id: 'u', email: 'owner@example.test' }, actor: 'Kat; approved by owner' });
      const jes = calls.filter((c) => c[0] === 'je').map((c) => c[1]);
      assert.deepStrictEqual(jes.map((j) => [j.source_reference, j.posting_date]).sort(), [['cutoff:bEvent:defer', '2026-11-30'], ['cutoff:bSplit:defer', '2026-11-30']], 'only the two DEFER entries, at the November month end');
      assert.ok(!calls.some((c) => c[0] === 'rpc' && c[1] === 'post_recognition_period'), 'approval never calls post_recognition_period');
      assert.ok(!jes.some((j) => /reverse-defer/.test(j.source_reference)), 'the split bill\'s release is not posted at approval');
      assert.ok(db.recognition_schedules.length === 2 && db.recognition_schedules.every((s) => s.status === 'active' && s.approved_by === 'owner@example.test (authenticated in-app approval)'), 'both schedules approved (active)');
      const ev = db.recognition_schedules.find((s) => s.source_id === 'bEvent');
      assert.deepStrictEqual([ev.period_start, ev.period_end, RE.postingDateFor({ ...ev, schedule_type: 'prepaid_expense' }, '2026-12-01')], ['2026-12-05', '2026-12-05', '2026-12-05'], 'the event schedule carries its service date');
      assert.ok(res.posted.every((p) => !p.recognized && /not at approval/.test(p.recognition)));
    } finally { POSTING.postJournalEntry = orig; }
  });

  await t('no recognition loop remains in the approval path (source check)', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'lib', 'accounting', 'cutoff_adjustments.js'), 'utf8').replace(/\/\/[^\n]*/g, '');
    assert.ok(!/rpc\(\s*'post_recognition_period'/.test(src));
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
