#!/usr/bin/env node
// tests/test_kat_authority_expansion.js  (Ed 2026-12-03: accounting authority vs disbursement authority)
// Synthetic only. Ed: "Kat should have broad authority to prepare, post, correct and reverse routine, properly supported
// accounting entries ... Maintain the existing restrictions on closed periods, interest runs, write-offs and other
// specifically reserved decisions." Covers, against the policy Ed approved on 12/3 (owner authorization BBDFDFBC):
//   1 no backdate window in open periods; entries dated on or before delivered statements go to Amanda
//   2 the existing evidence fields are recognized (an entry still needs an explanation and a record)
//   3 receipt applications are their own class ($10,000 per entry); any other owner credit stays restricted
//   4 $100,000 per entry, Amanda over $25,000, no splitting around the limit
//   5 bank-matched transfers and routine scheduled entries are not unusual
//   6 a write-off in substance goes to Ed; a linked correction or reversal does not
// plus the daily record (8) and the delivered-statements reader.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const assert = require('assert');
const SR = require('../lib/authorization/standing_rules');
const SA = require('../lib/authorization/standing');
const SEED = require('../lib/authorization/standing_seed');
const SD = require('../lib/accounting/statements_delivered');
const DAILY = require('../lib/accounting/standing_daily');

const tests = []; const check = (n, fn) => tests.push([n, fn]);

function fakeDb(tables = {}, { rpc = {} } = {}) {
  const T = JSON.parse(JSON.stringify(tables)); const calls = { rpc: [], inserts: [] };
  const from = (table) => {
    const st = { f: [], op: 'select', row: null, single: false, head: false, limit: null };
    const get = (r, k) => k.split('->>').reduce((o, p) => (o == null ? o : o[p.replace(/^.*->/, '')]), r);
    const ok = (r) => st.f.every((fn) => fn(r));
    const exec = () => {
      if (!(table in T)) return { data: null, error: { message: `relation "${table}" does not exist` } };
      const rows = T[table];
      if (st.op === 'insert') { const ins = (Array.isArray(st.row) ? st.row : [st.row]).map((r, i) => ({ id: `${table}-${rows.length + i + 1}`, ...r })); rows.push(...ins); calls.inserts.push({ table, rows: ins }); return { data: st.single ? ins[0] : ins, error: null }; }
      if (st.op === 'update') { const hit = rows.filter(ok); hit.forEach((r) => Object.assign(r, st.row)); return { data: st.single ? hit[0] || null : hit, error: null }; }
      let hit = rows.filter(ok);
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
      lt(k, v) { st.f.push((r) => String(get(r, k)) < String(v)); return q; },
      like(k, v) { const re = new RegExp('^' + v.replace(/%/g, '.*') + '$'); st.f.push((r) => re.test(String(get(r, k) || ''))); return q; },
      contains() { return q; }, or() { return q; }, order() { return q; }, limit(n) { st.limit = n; return q; },
      single() { st.single = true; return q; }, maybeSingle() { st.single = true; return q; },
      then(res, rej) { return Promise.resolve(exec()).then(res, rej); },
    };
    return q;
  };
  return { from, T, calls, rpc: async (name, args) => { calls.rpc.push({ name, args }); const f = rpc[name]; return f ? f(args, T) : { data: null, error: { message: `function ${name} does not exist` } }; } };
}

const CID = 'c0000000-0000-4000-8000-000000000001';
// The policy after Ed's 12/3 approval (the 7 rows of BBDFDFBC replace their versions; everything else as seeded).
const base = (proc, extra = {}) => ({ processes: [proc], requires_evidence: true, requires_validation: true, period_open: true, statements_delivered_review: true, split_aggregation: true, ...extra });
const NEW = {
  journal_entry: { per_transaction_cents: 10000000, conditions: base('journal_entry', { materiality_cents: 2500000 }) },
  correction: { per_transaction_cents: 10000000, conditions: base('journal_entry', { materiality_cents: 2500000, linked_correction_required: true }) },
  reclassification: { per_transaction_cents: 10000000, conditions: base('reclassification', { materiality_cents: 2500000 }) },
  accrual: { per_transaction_cents: 10000000, conditions: base('cutoff_adjustment', { materiality_cents: 2500000 }) },
  recognition: { per_transaction_cents: 25000000, conditions: { processes: ['recognition'], requires_validation: true, period_open: true, statements_delivered_review: true, materiality_cents: 25000000 } },
  bank_reconciliation: { per_transaction_cents: 2500000, conditions: base('bank_reconciliation', { materiality_cents: 1000000 }) },
  receipt_application: { per_transaction_cents: 1000000, conditions: base('journal_entry', { materiality_cents: 500000, requires_receipt_identity: true, duplicate_checks: true }) },
};
const policyRows = () => {
  const rows = SEED.seedPolicy().authorities.map((a, i) => ({ ...a, id: `d${String(i).padStart(7, '0')}-0000-4000-8000-000000000000` }));
  const out = rows.map((r) => (r.persona === 'kat' && NEW[r.action_class] ? { ...r, ...NEW[r.action_class], per_day_cents: null, version: 2 } : r));
  out.push({ id: 'e0000000-0000-4000-8000-000000000000', persona: 'kat', action_class: 'receipt_application', version: 1, executes: true, scope_all_communities: true, scope_community_ids: [], per_day_cents: null, ...NEW.receipt_application });
  return out;
};
const ACCTS = [
  ['6100', 'expense', 'Landscaping'], ['2100', 'liability', 'Accrued expenses'], ['1000', 'asset', 'Operating cash', 'cash'], ['1100', 'asset', 'Reserve cash', 'cash'],
  ['1300', 'asset', 'Assessments receivable'], ['1310', 'asset', 'Former owner receivable'], ['2420', 'liability', 'Unidentified receipts'], ['3050', 'equity', 'Prior period adjustments'],
  ['5105', 'expense', 'Electricity'], ['5115', 'expense', 'Electricity - total'], ['4070', 'revenue', 'Other income'],
];
function world({ runs = [], objectives = [], postedRuns = [], bankLines = [] } = {}) {
  return fakeDb({ delegated_authorities: policyRows(), accounting_runs: [...runs, ...postedRuns], journal_entries: [], authorization_events: [],
    journal_entry_lines: ACCTS.map(([n]) => ({ account_id: `a${n}` })),
    accounting_periods: [{ community_id: CID, period_start: '2026-07-01', period_end: '2026-07-31', status: 'closed' }, { community_id: CID, period_start: '2026-08-01', period_end: '2026-12-31', status: 'open' }],
    chart_of_accounts: ACCTS.map(([n, t, name, sub]) => ({ id: `a${n}`, community_id: CID, account_number: n, account_type: t, account_name: name, account_subtype: sub || null, is_active: true })),
    communities: [{ id: CID, name: 'Test Estates' }], objectives,
    gl_control_accounts: [{ community_id: CID, position: 'receivable', chart_of_accounts: { account_number: '1300' } }, { community_id: CID, position: 'former_receivable', chart_of_accounts: { account_number: '1310' } }],
    bank_accounts: [{ id: 'ba-op', community_id: CID, gl_account_number: '1000' }, { id: 'ba-res', community_id: CID, gl_account_number: '1100' }],
    bank_statement_imports: [{ id: 'imp-op', bank_account_id: 'ba-op' }, { id: 'imp-res', bank_account_id: 'ba-res' }], bank_statement_transactions: bankLines },
  { rpc: { close_closed_through: () => ({ data: null, error: null }) } });
}
const jeRun = (id, items, process = 'journal_entry') => ({ id, community_id: CID, process, status: 'prepared', exceptions: [], period_month: '2026-11-01', preview: { items } });
const item = (id, amount, lines, o = {}) => ({ id, label: id, amount_cents: amount, evidence: { basis: 'Supported routine entry for the month', source: 'invoice:abc', invoice_id: 'abc' }, entries: [{ posting_date: o.pd || '2026-11-20', source_reference: `KATJE:${id}`, lines }], ...o.extra });
const dec = async (db, run, cls = SR.PROCESS_CLASS[run.process], extra = {}) => (await SA.authorize({ supabase: db, persona: 'kat', action_class: cls, items: [{ run_id: run.id }], dryRun: true, today: '2026-12-03', ...extra })).results[0];

// ---- 1 the backdate window is gone; delivered statements go to Amanda -------------------------
check('an August entry in an open period, statements not delivered: routine, executes (no 45-day window)', async () => {
  const r = jeRun('r1', [item('i1', 50000, [{ account_number: '6100', debit_cents: 50000 }, { account_number: '2100', credit_cents: 50000 }], { pd: '2026-08-15' })]);
  const d = await dec(world({ runs: [r] }), r); assert.strictEqual(d.decision, 'execute', JSON.stringify(d.reasons));
});
check('an entry dated on or before delivered statements goes to Amanda; after them it executes; a closed month still refuses', async () => {
  const delivered = [{ id: 'o1', title: 'Kat: deliver Test Estates: DRAFT October 31, 2026 financial statements', community_id: null, created_at: '2026-12-01T03:00:00Z', subject_key: 'report_delivery:x', subject_refs: { delivery: { state: 'verified', title: 'Test Estates: DRAFT October 31, 2026 financial statements' } } }];
  const oct = jeRun('r2', [item('i2', 50000, [{ account_number: '6100', debit_cents: 50000 }, { account_number: '2100', credit_cents: 50000 }], { pd: '2026-10-15' })]);
  const nov = jeRun('r3', [item('i3', 50000, [{ account_number: '6100', debit_cents: 50000 }, { account_number: '2100', credit_cents: 50000 }], { pd: '2026-11-30' })]);
  const jul = jeRun('r4', [item('i4', 50000, [{ account_number: '6100', debit_cents: 50000 }, { account_number: '2100', credit_cents: 50000 }], { pd: '2026-07-15' })]);
  const db = world({ runs: [oct, nov, jul], objectives: delivered });
  const d1 = await dec(db, oct); assert.strictEqual(d1.decision, 'review'); assert.ok(d1.reasons.some((x) => x.code === 'statements_delivered' && /2026-10-31/.test(x.text)));
  assert.strictEqual((await dec(db, nov)).decision, 'execute');
  const d3 = await dec(db, jul); assert.strictEqual(d3.decision, 'refuse'); assert.ok(d3.reasons.some((x) => /closed/.test(x.text)), 'the closed-period lock is unchanged');
  const cleared = await dec(db, oct, 'journal_entry', { reviewed: { by: 'ai-team:amanda', note: 'checked against the delivered October statements' }, dryRun: true });
  assert.strictEqual(cleared.decision, 'execute', 'Amanda clears a delivered-month entry');
});
check('delivered statements: the reader takes the period end from the delivery and ignores undelivered or undated ones', () => {
  assert.strictEqual(SD.periodEndOf('DRAFT October 31, 2026 financial statements'), '2026-10-31');
  assert.strictEqual(SD.periodEndOf('corrected 10/31 financial statements', '2026'), '2026-10-31');
  assert.strictEqual(SD.periodEndOf('no date here'), null);
  const o = (state, title, extra = {}) => ({ title, created_at: '2026-12-01', subject_refs: { delivery: { state, title, ...extra } } });
  assert.strictEqual(SD.deliveredThroughOf([o('verified', 'September 30, 2026 statements'), o('verified', 'October 31, 2026 statements'), o('held', 'November 30, 2026 statements'), o('superseded', 'December 31, 2026')]), '2026-10-31');
  assert.strictEqual(SD.deliveredThroughOf([o('verified', 'statements', { period_end: '2026-09-30' })]), '2026-09-30');
  assert.ok(SD.concerns({ title: 'Kat: deliver Waterview Estates: ...' }, { id: 'x', name: 'Waterview Estates' }) && !SD.concerns({ title: 'Kat: deliver Still Creek Ranch' }, { id: 'x', name: 'Waterview Estates' }));
});
check('fail closed: when the delivery records cannot be read, the entry waits for Amanda', async () => {
  const r = jeRun('r5', [item('i5', 50000, [{ account_number: '6100', debit_cents: 50000 }, { account_number: '2100', credit_cents: 50000 }])]);
  const db = world({ runs: [r] }); delete db.T.objectives;
  const d = await dec(db, r); assert.strictEqual(d.decision, 'review'); assert.ok(d.reasons.some((x) => x.code === 'statements_unknown'));
});

// ---- 2 evidence --------------------------------------------------------------------------------
check('the existing evidence fields are recognized: a posted entry, a payables bill, an insurance program, a budget', () => {
  for (const k of ['source_reference', 'ap_invoice_id', 'journal_entry_id', 'program_id', 'budget_id']) assert.ok(SR.hasDocument({ [k]: 'x1' }), k);
  assert.deepStrictEqual(SR.evidenceProblems({ basis: 'NRG invoice line is electricity total', ap_invoice_id: 'inv-1' }), []);
  assert.ok(SR.evidenceProblems({ basis: 'free text only, no record named' }).length, 'free text alone is still unsupported');
  assert.ok(SR.evidenceProblems({ ap_invoice_id: 'inv-1' }).length, 'a record without an explanation is still unsupported');
});
check('a statement-review reclass citing its payables bill executes; one citing nothing goes to Amanda (and a review cannot supply evidence)', async () => {
  const ok = jeRun('r6', [{ id: 'FSR:MAP:JE-1:5105>5115', label: 'map', amount_cents: 239700, evidence: { basis: 'NRG invoice TDSP line is budgeted in 5115', ap_invoice_id: 'inv-1', review: 'fsr-1 2026-08-31' }, entries: [{ posting_date: '2026-08-12', source_reference: 'KATJE:fsr1', lines: [{ account_number: '5115', debit_cents: 239700 }, { account_number: '5105', credit_cents: 239700 }] }] }]);
  const bad = jeRun('r7', [{ id: 'FSR:X', label: 'x', amount_cents: 1000, evidence: { basis: 'No bill is recorded this month for 6100' }, entries: [{ posting_date: '2026-11-30', source_reference: 'KATJE:fsr2', lines: [{ account_number: '6100', debit_cents: 1000 }, { account_number: '2100', credit_cents: 1000 }] }] }]);
  const db = world({ runs: [ok, bad] });
  assert.strictEqual((await dec(db, ok)).decision, 'execute');
  assert.strictEqual((await dec(db, bad)).decision, 'review');
  assert.strictEqual((await dec(db, bad, 'journal_entry', { reviewed: { by: 'ai-team:amanda', note: 'looked at it, still no record named' } })).decision, 'refuse');
});

// ---- 3 receipt applications --------------------------------------------------------------------
const receipt = (id, amt, o = {}) => ({ id, label: id, amount_cents: amt, evidence: { basis: 'iRemit e-payment from the remittance account recorded on this lot', source: 'iRemit download files; JE-2026-00944' },
  homeowner: { kind: 'credit', property_id: o.prop || 'p1', charge_category: o.cat || 'payment', receipt: o.noReceipt ? undefined : { source_system: 'newfirst_iremit', source_reference: `2026-10-02:${id}` } },
  entries: [{ posting_date: '2026-10-02', source_reference: `KATJE:${id}`, lines: o.lines || [{ account_number: '2420', debit_cents: amt }, { account_number: '1300', credit_cents: amt }] }] });
check('itemClass: a credit carrying its receipt and moving 2420 (or cash) onto 1300 is a receipt application; anything else stays a restricted homeowner credit', () => {
  assert.strictEqual(SR.itemClass('journal_entry', receipt('a', 5500)), 'receipt_application');
  assert.strictEqual(SR.itemClass('journal_entry', receipt('b', 5500, { lines: [{ account_number: '1000', debit_cents: 5500 }, { account_number: '1300', credit_cents: 5500 }] })), 'receipt_application');
  assert.strictEqual(SR.itemClass('journal_entry', receipt('c', 5500, { noReceipt: true })), 'homeowner_credit', 'no receipt identity');
  assert.strictEqual(SR.itemClass('journal_entry', receipt('d', 5500, { lines: [{ account_number: '4070', debit_cents: 5500 }, { account_number: '1300', credit_cents: 5500 }] })), 'homeowner_credit', 'a credit against income is a waiver');
  assert.strictEqual(SR.itemClass('journal_entry', receipt('e', 5500, { cat: 'interest' })), 'homeowner_credit', 'an interest credit stays restricted');
  assert.strictEqual(SR.itemClass('journal_entry', receipt('f', 5500, { lines: [{ account_number: '2420', debit_cents: 5500 }, { account_number: '1300', credit_cents: 5000 }, { account_number: '4070', credit_cents: 500 }] })), 'homeowner_credit', 'only a plain receipt-to-receivable move');
  assert.ok(SR.isRestricted('homeowner_credit') && !SR.isRestricted('receipt_application'));
});
check('a run of receipt applications executes under Kat\'s authority; one over $10,000 goes to Ed; a non-receipt credit in the run goes to Ed', async () => {
  const small = jeRun('r8', [receipt('u1', 5500), receipt('u2', 3000, { prop: 'p2' })]);
  const big = jeRun('r9', [receipt('u3', 1200000)]);
  const mixed = jeRun('r10', [receipt('u4', 5500), receipt('u5', 2000, { noReceipt: true, prop: 'p3' })]);
  const db = world({ runs: [small, big, mixed] });
  assert.strictEqual((await dec(db, small)).decision, 'execute');
  const b = await dec(db, big); assert.strictEqual(b.decision, 'escalate'); assert.ok(b.reasons.some((x) => x.code === 'over_limit' && /receipt_application/.test(x.text)), JSON.stringify(b.reasons));
  const m = await dec(db, mixed); assert.strictEqual(m.decision, 'escalate'); assert.ok(m.reasons.some((x) => x.code === 'restricted_class'));
});

// ---- 4 limits and anti-splitting ----------------------------------------------------------------
check('$100,000 per entry: $60,000 goes to Amanda (over $25,000), $120,000 goes to Ed', async () => {
  const mid = jeRun('r11', [item('m1', 6000000, [{ account_number: '6100', debit_cents: 6000000 }, { account_number: '2100', credit_cents: 6000000 }])]);
  const high = jeRun('r12', [item('m2', 12000000, [{ account_number: '6100', debit_cents: 12000000 }, { account_number: '2100', credit_cents: 12000000 }])]);
  const db = world({ runs: [mid, high] });
  const a = await dec(db, mid); assert.strictEqual(a.decision, 'review'); assert.ok(a.reasons.some((x) => x.code === 'over_materiality'));
  const b = await dec(db, high); assert.strictEqual(b.decision, 'escalate'); assert.ok(b.reasons.some((x) => x.code === 'over_limit'));
});
check('splitting: two $60,000 pieces of one purpose in one run go to Amanda as one transaction; two different purposes do not', async () => {
  const L = (a) => [{ account_number: '6100', debit_cents: a }, { account_number: '2100', credit_cents: a }];
  const split = jeRun('r13', [item('s1', 6000000, L(6000000)), item('s2', 6000000, L(6000000))]);
  const two = jeRun('r14', [item('s3', 2000000, L(2000000)), item('s4', 2000000, [{ account_number: '5105', debit_cents: 2000000 }, { account_number: '2100', credit_cents: 2000000 }])]);
  const db = world({ runs: [split, two] });
  const a = await dec(db, split); assert.ok(a.reasons.some((x) => x.code === 'split_transaction'), JSON.stringify(a.reasons));
  assert.strictEqual((await dec(db, two)).decision, 'execute');
});
check('splitting across the day: a piece posted earlier today under standing authority counts toward the limit', async () => {
  const L = (a) => [{ account_number: '6100', debit_cents: a }, { account_number: '2100', credit_cents: a }];
  const earlier = { ...jeRun('p1', [item('e1', 9000000, L(9000000))]), status: 'posted', posted_at: new Date().toISOString(), approved_by: 'Kat Reed (AI accounting manager) under standing authority x (journal_entry v2)' };
  const now = jeRun('r15', [item('e2', 2000000, L(2000000))]);
  const d = await dec(world({ runs: [now], postedRuns: [earlier] }), now);
  assert.strictEqual(d.decision, 'review'); assert.ok(d.reasons.some((x) => x.code === 'split_transaction'));
  assert.deepStrictEqual(SR.splitGroups([{ cls: 'bank_reconciliation', amount_cents: 9e6, entries: [] }, { cls: 'bank_reconciliation', amount_cents: 9e6, entries: [] }], [], () => 1), [], 'bank lines are separate transactions');
  assert.strictEqual(SR.splitKey({ evidence: { vendor_id: 'V1' } }), 'party:v1');
});

// ---- 5 bank-matched transfers, routine scheduled entries -----------------------------------------
check('a transfer the bank shows on both accounts is not unusual; an unmatched one still goes to Amanda', async () => {
  const prop = (id, line) => ({ id, posting_date: '2026-11-10', amount_cents: 500000, description: 'Transfer to reserve', source_reference: `bankrec:${line}`, lines: [{ account_number: '1100', debit_cents: 500000 }, { account_number: '1000', credit_cents: 500000 }] });
  const run = (id, p) => ({ id, community_id: CID, process: 'bank_reconciliation', status: 'prepared', exceptions: [], period_month: '2026-11-01', preview: { proposals: [p] } });
  const matched = run('b1', prop('p1', 'l-op')); const unmatched = run('b2', prop('p2', 'l-op2'));
  const bankLines = [{ id: 'l-op', bank_statement_import_id: 'imp-op', posting_date: '2026-11-10', amount_cents: -500000 }, { id: 'l-res', bank_statement_import_id: 'imp-res', posting_date: '2026-11-11', amount_cents: 500000 },
    { id: 'l-op2', bank_statement_import_id: 'imp-op', posting_date: '2026-11-20', amount_cents: -500000 }];
  const db = world({ runs: [matched, unmatched], bankLines });
  assert.strictEqual((await dec(db, matched)).decision, 'execute');
  const u = await dec(db, { ...unmatched, preview: { proposals: [{ ...prop('p2', 'l-op2'), posting_date: '2026-11-20' }] } });
  assert.ok(u.reasons.some((x) => x.code === 'cash_between_accounts'), JSON.stringify(u.reasons));
});
check('a recognition catch-up of an approved schedule is routine (no catch-up flag)', async () => {
  const run = { id: 'g1', community_id: CID, process: 'recognition', status: 'prepared', period_month: '2026-11-01', exceptions: [{ code: 'catch_up', text: '4 entries are for months before 2026-11 (catch-up); confirm before approving.' }],
    preview: { items: [{ schedule_id: 's1', schedule: 'Insurance', month: '2026-09-01', posting_date: '2026-09-30', amount_cents: 100000, catch_up: true }] } };
  const d = await dec(world({ runs: [run] }), run); assert.strictEqual(d.decision, 'execute', JSON.stringify(d.reasons));
});

// ---- 6 write-offs by substance ----------------------------------------------------------------
check('CG-1310-PPA (Dr 3050 / Cr 1310, no receipt) is a write-off in substance and goes to Ed; Amanda cannot clear it', async () => {
  const ppa = jeRun('w1', [{ id: 'CG-1310-PPA', label: 'remove unsupported prior-management receivable', amount_cents: 162970, evidence: { basis: 'Unsupported remainder of conversion line, per the 2025 audit adjustment', source: 'document:cox-2025-aje' },
    entries: [{ posting_date: '2026-12-01', source_reference: 'KATJE:ppa', lines: [{ account_number: '3050', debit_cents: 162970 }, { account_number: '1310', credit_cents: 162970, corrects_line_id: '31dbf0f2' }] }] }]);
  const db = world({ runs: [ppa] });
  const d = await dec(db, ppa); assert.strictEqual(d.decision, 'escalate'); assert.ok(d.reasons.some((x) => x.code === 'write_off_substance'));
  assert.strictEqual((await dec(db, ppa, 'journal_entry', { reviewed: { by: 'ai-team:amanda', note: 'reviewed the conversion support for it' } })).decision, 'escalate');
});
check('not write-offs: a linked correction reversing an original entry, a receipt, owner activity, an expense credited back', () => {
  const lines = [{ account_number: '6100', debit_cents: 1000 }, { account_number: '1300', credit_cents: 1000 }];
  const flags = (f) => SR.detectUnusual({ amount_cents: 1000, entries: [{ posting_date: '2026-11-20', lines }], accounts: {}, ...f }, {}).map((x) => x.code);
  assert.ok(flags({}).includes('write_off_substance'));
  assert.ok(!flags({ linked: true }).includes('write_off_substance'), 'a validated linked correction');
  assert.ok(!flags({ ownerActivity: true }).includes('write_off_substance'), 'owner activity is classified on its own');
  assert.ok(!SR.detectUnusual({ amount_cents: 1000, entries: [{ posting_date: '2026-11-20', lines: [{ account_number: '2420', debit_cents: 1000 }, { account_number: '1300', credit_cents: 1000 }] }], accounts: {} }, {}).some((x) => x.code === 'write_off_substance'), 'a receipt');
  assert.ok(!SR.detectUnusual({ amount_cents: 1000, entries: [{ posting_date: '2026-11-20', lines: [{ account_number: '1305', debit_cents: 0, credit_cents: 1000 }, { account_number: '6100', debit_cents: 1000 }] }], accounts: {} }, {}).some((x) => x.code === 'write_off_substance'), 'the allowance is not a receivable');
  assert.ok(SR.detectUnusual({ amount_cents: 1000, entries: [{ posting_date: '2026-11-20', lines }], accounts: {}, receivables: ['1300', '1310'] }, {}).some((x) => x.code === 'write_off_substance'), 'with the community control accounts');
  assert.ok(!SR.detectUnusual({ amount_cents: 1000, entries: [{ posting_date: '2026-11-20', lines }], accounts: {}, receivables: ['1310'] }, {}).some((x) => x.code === 'write_off_substance'), 'an account not registered as a receivable');
});
check('kept: restricted classes, closed periods and no backdate flag unless a policy still records the window', () => {
  for (const c of ['write_off', 'waiver', 'homeowner_credit', 'payment_release', 'check_run', 'disbursement', 'period_close', 'period_reopen', 'legal_posting_reversal']) assert.ok(SR.isRestricted(c), c);
  const f = (cond) => SR.detectUnusual({ amount_cents: 1, today: '2026-12-03', entries: [{ posting_date: '2026-08-01', lines: [] }], accounts: {} }, cond).map((x) => x.code);
  assert.ok(!f({}).includes('backdated')); assert.ok(f({ backdate_days: 45 }).includes('backdated'), 'assessment charges keep their recorded window');
});

// ---- 8 the daily record -----------------------------------------------------------------------
check('daily record: net effect by account; one entry carries what, why, evidence and effect', () => {
  const rows = [{ journal_entry_id: 'j1', reference: 'JE-1', posting_date: '2026-11-30', posted_at: '2026-12-03T15:00:00Z', description: 'Accrue 5810', amount_cents: 410200, explanation: 'No November bill; billed $4,102 each month',
    documents: [{ kind: 'source', text: 'ledger:JE-2026-00256' }, { kind: 'accounting_run', id: 'run1' }], lines: [{ account_number: '5810', debit_cents: 410200, credit_cents: 0 }, { account_number: '2110', debit_cents: 0, credit_cents: 410200 }], authority_label: 'Kat Reed (AI accounting manager) under standing authority x', corrections: [] }];
  assert.deepStrictEqual(DAILY.netEffect(rows).map((x) => [x.account_number, x.net_cents]), [['2110', -410200], ['5810', 410200]]);
  const e = DAILY.entryOf(rows[0]);
  assert.ok(e.why && e.evidence.includes('ledger:JE-2026-00256') && e.effect.join(' ').includes('5810 Dr $4,102.00') && /standing authority/.test(e.authority));
  const txt = DAILY.summaryText({ date: '2026-12-03', entry_count: 1, debits_cents: 410200, associations: [{ name: 'Test Estates', entry_count: 1, debits_cents: 410200, net_effect: DAILY.netEffect(rows) }], view: '/admin/journal-register' });
  assert.ok(/Kat posted 1 entry/.test(txt) && /Test Estates/.test(txt) && !/@/.test(txt));
});
check('daily record: pending days run from the day after the last record through yesterday, at most a week', async () => {
  const db = fakeDb({ objectives: [{ subject_key: 'kat_daily_postings:2026-11-27' }] });
  assert.deepStrictEqual(await DAILY.pendingDays(db, { today: '2026-11-30' }), ['2026-11-28', '2026-11-29']);
  assert.deepStrictEqual(await DAILY.pendingDays(fakeDb({ objectives: [] }), { today: '2026-11-30' }), ['2026-11-29']);
});
check('daily record: nothing is emailed; it is an objective Amanda owns, in her existing 8 AM sweep', () => {
  const src = require('fs').readFileSync(require.resolve('../lib/accounting/standing_daily'), 'utf8');
  assert.ok(!/graph_send|sendMail|notifyEd|send\(/.test(src)); assert.ok(/ownerPersona: 'amanda'/.test(src));
  const sch = require('fs').readFileSync(require.resolve('../lib/scheduler'), 'utf8');
  const sweep = sch.slice(sch.indexOf("name: 'builder_arc_deadlines'"), sch.indexOf("name: 'builder_assessment_accrual'"));
  assert.ok(/standing_daily'\)\.sweep\(supabase\)/.test(sweep));
});

(async () => {
  let pass = 0, fail = 0;
  for (const [n, fn] of tests) {
    try { await fn(); pass++; console.log(`  ok   ${n}`); } catch (e) { fail++; console.log(`  FAIL ${n}\n        ${e.stack ? e.stack.split('\n').slice(0, 3).join('\n        ') : e}`); }
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
