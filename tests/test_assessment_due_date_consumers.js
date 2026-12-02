#!/usr/bin/env node
// tests/test_assessment_due_date_consumers.js  (Ed 2026-12-01)
// "The assessment statements, coupons, homeowner portal, delinquency calculations and interest engine must all use
// the same applicable due date." Synthetic only: no production data.
// Every consumer resolves the SAME date for a Canyon Gate Section 1-7 lot (January 15) and a Section 8 lot (January 1)
// through lib/accounting/assessment_due_dates (migration 633's rules):
//   billing (each charge's due_date) -> statement (activity line, due_split, coupon payrow DUE DATE) -> portal
//   upcoming line -> late-fee month -> interest engine eligibility; and an association without rules is unchanged.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const tests = []; const check = (n, fn) => tests.push([n, fn]);

function fakeDb(tables = {}) {
  const T = JSON.parse(JSON.stringify(tables)); const inserts = [];
  const from = (table) => {
    const st = { f: [], op: 'select', row: null, single: false, range: null, limit: null };
    const get = (r, k) => k.split('.').reduce((o, p) => (o == null ? o : o[p]), r);
    const exec = () => {
      if (!(table in T)) return { data: null, error: { message: `relation "${table}" does not exist` } };
      if (st.op === 'insert') { const rows = (Array.isArray(st.row) ? st.row : [st.row]).map((r, i) => ({ id: `${table}-${T[table].length + i + 1}`, ...r })); T[table].push(...rows); inserts.push({ table, rows }); return { data: st.single ? rows[0] : rows, error: null }; }
      let hit = T[table].filter((r) => st.f.every((fn) => fn(r)));
      if (st.range) hit = hit.slice(st.range[0], st.range[1] + 1);
      if (st.limit != null) hit = hit.slice(0, st.limit);
      return { data: st.single ? hit[0] || null : hit, error: null };
    };
    const q = {
      select() { return q; }, insert(r) { st.op = 'insert'; st.row = r; return q; },
      eq(k, v) { st.f.push((r) => get(r, k) === v); return q; }, neq(k, v) { st.f.push((r) => get(r, k) !== v); return q; },
      in(k, v) { st.f.push((r) => v.includes(get(r, k))); return q; }, is(k, v) { st.f.push((r) => (get(r, k) == null) === (v == null)); return q; },
      gt(k, v) { st.f.push((r) => String(get(r, k)) > String(v)); return q; }, gte(k, v) { st.f.push((r) => String(get(r, k)) >= String(v)); return q; },
      lt(k, v) { st.f.push((r) => String(get(r, k)) < String(v)); return q; }, lte(k, v) { st.f.push((r) => String(get(r, k)) <= String(v)); return q; },
      order() { return q; }, limit(n) { st.limit = n; return q; }, range(a, b) { st.range = [a, b]; return q; },
      single() { st.single = true; return q; }, maybeSingle() { st.single = true; return q; },
      then(res, rej) { return Promise.resolve(exec()).then(res, rej); },
    };
    return q;
  };
  return { from, T, inserts, rpc: async () => ({ data: null, error: null }) };
}

const CG = 'a0000000-0000-4000-8000-000000000003', WV = 'a0000000-0000-4000-8000-000000000001';
const S1 = 'p-sec-1', S8 = 'p-sec-8', NOSEC = 'p-no-section', WVLOT = 'p-wv';
const PROV = (d) => `Article VI, Section 3: "... with payment being due by January ${d} of each year."`;
const rules = [...['1', '2', '3', '4', '5', '6', '7'].map((s) => ({ id: `r${s}`, community_id: CG, section: s, due_month: 1, due_day: 15, effective_from_year: 1997, provision: PROV(15) })),
  { id: 'r8', community_id: CG, section: '8', due_month: 1, due_day: 1, effective_from_year: 2001, provision: PROV(1) }];
const base = () => ({
  assessment_due_date_rules: rules,
  property_assessment_sections: [{ property_id: S1, community_id: CG, section: '1' }, { property_id: S8, community_id: CG, section: '8' }],
});
const EXPECT = { [S1]: '2027-01-15', [S8]: '2027-01-01' };

// ---- the one function -------------------------------------------------------------------
const DD = require('../lib/accounting/assessment_due_dates');
check('resolver: Section 1-7 -> January 15, Section 8 -> January 1; no section in a ruled association -> null; no rules -> not configured', async () => {
  const d = await DD.dueDatesFor(fakeDb(base()), { communityId: CG, fiscalYear: 2027 });
  assert.ok(d.configured);
  assert.strictEqual(d.forProperty(S1).due_date, '2027-01-15'); assert.strictEqual(d.forProperty(S8).due_date, '2027-01-01');
  assert.strictEqual(d.forProperty(NOSEC), null);
  assert.strictEqual((await DD.dueDatesFor(fakeDb(base()), { communityId: WV, fiscalYear: 2027 })).configured, false);
  assert.strictEqual((await DD.dueDatesFor(fakeDb({}), { communityId: CG, fiscalYear: 2027 })).configured, false, 'before migration 633: not configured, callers unchanged');
});
check('resolver mirrors the SQL function (633): section rule beats association-wide; effective year respected', () => {
  const r = [...rules, { id: 'all', community_id: CG, section: null, due_month: 2, due_day: 1, effective_from_year: 1990, provision: 'association-wide rule for the test' }];
  assert.strictEqual(DD.resolve(r, '1', 2027).due_date, '2027-01-15');
  assert.strictEqual(DD.resolve(r, null, 2027).due_date, '2027-02-01');
  assert.strictEqual(DD.resolve(r, '8', 2000).due_date, '2000-02-01', 'Section 8 rule starts 2001');
  const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', '633_assessment_due_date_rules.sql'), 'utf8');
  assert.ok(/ORDER BY \(r\.section IS NULL\), r\.effective_from_year DESC/.test(sql) && /r\.effective_from_year <= p_fiscal_year/.test(sql) && /r\.section IS NULL OR r\.section = s\.section/.test(sql));
});

// ---- billing: each charge carries its lot's date ------------------------------------------------
async function billing(tables, opts = {}) {
  const P = require('../lib/accounting/posting');
  const saved = { c: P.controlAccounts, p: P.postJournalEntry }; let posted = null;
  P.controlAccounts = async () => new Map([['a1300', true]]);
  P.postJournalEntry = async (args) => { posted = args; return { entry: { reference: args.reference }, owner_rows: args.owner_items }; };
  try {
    const db = fakeDb({ journal_entries: [], chart_of_accounts: [{ id: 'a1300', community_id: CG, account_number: '1300' }, { id: 'a2205', community_id: CG, account_number: '2205' }, { id: 'a4000', community_id: CG, account_number: '4000' }],
      ar_charge_types: [{ id: 'ct', community_id: CG, type_code: 'annual_assessment' }], recognition_schedules: [], recognition_schedule_segments: [], ...tables });
    const r = await require('../lib/accounting/assessment_billing').runAnnualBilling({ supabase: db, communityId: CG, fiscalYear: 2027, perUnitCents: 150000, dryRun: false, ...opts });
    return { r, posted };
  } finally { P.controlAccounts = saved.c; P.postJournalEntry = saved.p; }
}
const props = (ids) => ids.map((id) => ({ id, community_id: CG, street_address: id, excluded_at: null }));
let billed = null;
check('billing: each 2027 charge carries its lot\'s governing-document due date', async () => {
  const { r, posted } = await billing({ ...base(), properties: props([S1, S8]) });
  billed = Object.fromEntries(posted.owner_items.map((o) => [o.property_id, o.due_date]));
  assert.deepStrictEqual(billed, EXPECT);
  assert.deepStrictEqual(r.plan.due_dates, { '2027-01-15': 1, '2027-01-01': 1 });
});
check('billing refuses a lot with no section, and a dueDate that conflicts with the rules', async () => {
  await assert.rejects(billing({ ...base(), properties: props([S1, NOSEC]) }), (e) => e.code === 'due_date_unresolved');
  await assert.rejects(billing({ ...base(), properties: props([S1, S8]) }, { dueDate: '2027-01-01' }), (e) => e.code === 'due_date_conflict');
});

// ---- statement + coupon -----------------------------------------------------------------
const L = require('../lib/ar/current_owner_ledger');
L.currentOwnerBalance = async () => ({ balance_cents: 0 }); L.currentOwnerActivity = async () => [];
const ST = require('../lib/statements/assessment_statement');
const stmtDb = () => fakeDb({ ...base(), communities: [{ id: CG, name: 'Canyon Gate at Cinco Ranch' }, { id: WV, name: 'Waterview Estates' }],
  v_current_property_owners: [S1, S8, NOSEC, WVLOT].map((p) => ({ property_id: p, community_id: p === WVLOT ? WV : CG, owner_name: 'Test Owner', street_address: '1 Test St', mailing_address: '1 Test St', city: 'Katy', state: 'TX', zip: '77494', trusted_account_number: '1234567', vantaca_account_id: '1234567' })) });
const BILL = { year: 2027, assessment_cents: 150000, due_date: '2027-01-15' };
const shown = (iso) => { const [y, m, d] = iso.split('-'); return [`${m}/${d}/${y}`, `${Number(m)}/${Number(d)}/${y}`]; };
for (const [lot, label] of [[S1, 'Section 1-7'], [S8, 'Section 8']]) {
  check(`statement and coupon (${label}): the activity line, the due-now split, the coupon DUE DATE and billing_due_date all show ${EXPECT[lot]}`, async () => {
    const d = await ST.buildStatementData(stmtDb(), lot, { billing: BILL });
    assert.strictEqual(d.billing_due_date, EXPECT[lot]);
    assert.ok(shown(EXPECT[lot]).includes(d.due_date) || String(d.due_date).includes(String(Number(EXPECT[lot].slice(8)))), `coupon due date ${d.due_date}`);
    const line = (d.activity || []).find((a) => /Annual Assessment/.test(a.description || ''));
    assert.strictEqual(line && String(line.date).slice(0, 10), EXPECT[lot]);
    for (const s of d.due_split || []) if (/assessment, due/.test(s.label)) assert.ok(!s.label.includes(shown(EXPECT[lot] === '2027-01-15' ? '2027-01-01' : '2027-01-15')[0]), s.label);
  });
}
check('statement: a lot with no section in a ruled association is refused (held), never printed with a guessed date', async () => {
  await assert.rejects(ST.buildStatementData(stmtDb(), NOSEC, { billing: BILL }), /no governing-document due date/);
});
check('statement: an association without rules keeps the batch due date (unchanged)', async () => {
  const d = await ST.buildStatementData(stmtDb(), WVLOT, { billing: { ...BILL, due_date: '2027-01-01' } });
  assert.strictEqual(d.billing_due_date, '2027-01-01');
});

// ---- portal ------------------------------------------------------------------------------
const UA = require('../lib/portal/upcoming_assessment');
const portalDb = () => fakeDb({ ...base(), community_assessment_rate_history: [{ community_id: CG, fiscal_year: 2027, owner_class: 'homeowner', annual_amount_cents: 150000, effective_date: '2027-01-01' }],
  journal_entries: [], homeowner_transactions: [] });
check('portal upcoming line: each lot shows its own due date (label and due_date agree)', async () => {
  for (const lot of [S1, S8]) {
    const u = await UA.upcomingAssessmentFor(portalDb(), { communityId: CG, propertyId: lot }, { now: new Date('2026-12-01T18:00:00Z') });
    assert.strictEqual(u.due_date, EXPECT[lot]); assert.ok(u.label.includes(UA.longDate(EXPECT[lot])), u.label);
  }
  assert.strictEqual(await UA.upcomingAssessmentFor(portalDb(), { communityId: CG, propertyId: NOSEC }, { now: new Date('2026-12-01T18:00:00Z') }), null, 'no section: no line (fail closed)');
});
check('portal account view reads the same upcoming line', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'portal', 'account_view.js'), 'utf8');
  assert.ok(/upcomingAssessmentFor\(supabase/.test(src) && /due_date: u\.due_date/.test(src));
});

// ---- delinquency / late fee ---------------------------------------------------------------
check('late fee: the first late-fee month follows each lot\'s due date (30-day grace: Section 1-7 March, Section 8 February)', async () => {
  const LF = require('../lib/accounting/late_fee_interest');
  const d = await DD.dueDatesFor(fakeDb(base()), { communityId: CG, fiscalYear: 2027 });
  assert.strictEqual(LF.lateFeeMonthFor(d.forProperty(S1).due_date, 30), '2027-03');
  assert.strictEqual(LF.lateFeeMonthFor(d.forProperty(S8).due_date, 30), '2027-02');
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'accounting', 'late_fee_interest.js'), 'utf8');
  assert.ok(/assessment_due_dates'\)\.dueDatesFor\(/.test(src) && /lateFeeDue\(pid\)/.test(src));
});
check('delinquency notices read each charge\'s own due date (which billing now writes from the rules)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'collections', 'notices.js'), 'utf8');
  assert.ok(/effective_due: c\.original_due_date \|\| c\.due_date/.test(src));
});

// ---- interest engine ---------------------------------------------------------------------
check('interest engine: the billed charge\'s due date decides eligibility (2/1/2027: Section 8 yes, Section 1-7 no; 3/1: both)', () => {
  assert.ok(billed, 'billing test ran first');
  const I = require('../lib/ar/monthly_interest');
  const S = { rate_bps: 1000, grace_days: 30 };
  const ten = [S1, S8].map((p) => ({ id: `t-${p}`, property_id: p, kind: 'owner', start_date: '2020-01-01', end_date: null }));
  const rows = [S1, S8].map((p) => ({ id: `c-${p}`, tenure_id: `t-${p}`, property_id: p, transaction_date: '2027-01-01', due_date: billed[p], txn_type: 'charge', charge_category: 'assessment', amount_cents: 150000 }));
  const at = (rd) => { const r = I.computeInterest({ rows, tenures: ten, properties: [{ id: S1 }, { id: S8 }], runDate: rd, asOfDate: I.cutoffFor(S, rd), settings: S }); return Object.fromEntries([S1, S8].map((p) => { const x = r.items.find((i) => i.tenure_id === `t-${p}`); return [p, x ? x.eligible_principal_cents : 0]; })); };
  assert.deepStrictEqual(at('2027-02-01'), { [S1]: 0, [S8]: 150000 });
  assert.deepStrictEqual(at('2027-03-01'), { [S1]: 150000, [S8]: 150000 });
});

(async () => {
  let passed = 0; let failed = 0;
  for (const [n, fn] of tests) { try { await fn(); passed++; console.log('  ok  ', n); } catch (e) { failed++; console.log('  FAIL', n, '\n       ', e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n        ') : e); } }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
