#!/usr/bin/env node
// tests/test_statement_review.js  (Ed 2026-12-01: Kat's financial statement review in the month-end close)
// Synthetic association "Test Meadows" (no real data). The review (lib/close/statement_review) is pure over its
// facts; the close controls FS-01..07 come from it; corrections are balanced journal-entry items Kat prepares and
// the journal-entry run validator accepts; nothing posts.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const SR = require('../lib/close/statement_review');
const C = require('../lib/close/controls');
const { buildReadiness } = require('../lib/close/readiness');

let pass = 0, fail = 0;
function check(name, fn) { try { fn(); pass++; console.log(`  ok   ${name}`); } catch (e) { fail++; console.log(`  FAIL ${name}\n       ${e.message}`); } }

// ------------------------------------------------------------------ synthetic books
const acct = (number, name, type, fund_code, subtype = null) => ({ id: `a-${number}`, number, name, type, subtype, fund_code, is_active: true });
const accounts = [
  acct('1000', 'Operating Cash', 'asset', 'OPR'), acct('1200', 'Reserve Cash', 'asset', 'RES'), acct('1250', 'Garden Club Cash', 'asset', 'GDN'),
  acct('1300', 'Accounts Receivable', 'asset', 'OPR'),
  acct('1800', 'Due from Operating to Reserve', 'asset', 'RES'), acct('1805', 'Due from Reserve to Operating', 'asset', 'OPR'),
  acct('1810', 'Due from Garden Club to Operating', 'asset', 'OPR'), acct('1815', 'Due from Operating to Garden Club', 'asset', 'GDN'),
  acct('2005', 'Owner RefundDue to Reserve from Operating', 'liability', 'OPR'),
  acct('2800', 'Due to Reserve from Operating', 'liability', 'OPR'), acct('2805', 'Due to Operating from Reserve', 'liability', 'RES'),
  acct('2810', 'Due to Garden Club from Operating', 'liability', 'OPR'), acct('2815', 'Due to Operating from Garden Club', 'liability', 'GDN'),
  acct('2200', 'Unearned Contribution', 'liability', 'OPR'), acct('2110', 'Accrued Expenses', 'liability', 'OPR'),
  acct('4000', 'Assessment Income', 'revenue', 'OPR'), acct('4010', 'Reserve Contribution', 'revenue', 'RES', 'interfund_transfer'),
  acct('4050', 'Garden Club Income', 'revenue', 'GDN'), acct('4070', 'Amenity Income', 'revenue', 'OPR'), acct('4120', 'Interest - Reserve', 'revenue', 'RES'),
  acct('4210', 'Miscellanous Income', 'revenue', 'OPR'),
  acct('5020', 'Office Supplies', 'expense', 'OPR'), acct('5440', 'Office Supplies', 'expense', 'OPR'),
  acct('5105', 'Electricity - Street Lights', 'expense', 'OPR'), acct('5115', 'Electricity - Total', 'expense', 'OPR'),
  acct('5340', 'Pool Tags', 'expense', 'OPR'), acct('5450', 'Fences/Walls Maintenance', 'expense', 'OPR'), acct('5700', 'Fence Repair & Maintenance', 'expense', 'OPR'),
  acct('5600', 'Insurance', 'expense', 'OPR'), acct('5605', 'Insurance - Directors & Officers', 'expense', 'OPR'), acct('5610', 'Insurance - General Liability', 'expense', 'OPR'),
  acct('5810', 'Management Fees', 'expense', 'OPR'), acct('5880', 'Accounting fees', 'expense', 'OPR'), acct('5900', 'Community Events', 'expense', 'OPR'),
  acct('5870', 'Legal Fees - Collections', 'expense', 'OPR'), acct('5905', 'Holiday Lights', 'expense', 'OPR'),
];
const row = (n, fund, o) => ({ account_number: n, fund_code: fund, account_name: (accounts.find((a) => a.number === n) || {}).name, account_type: (accounts.find((a) => a.number === n) || {}).type,
  account_subtype: (accounts.find((a) => a.number === n) || {}).subtype || null, mtd_actual_cents: 0, mtd_budget_cents: 0, ytd_actual_cents: 0, ytd_budget_cents: 0, annual_budget_cents: 0, ytd_carryforward_cents: 0, mtd_variance_cents: 0, ytd_variance_cents: 0, ...o });
const rows = [
  row('4000', 'OPR', { mtd_actual_cents: 5000000, mtd_budget_cents: 5000000, ytd_actual_cents: 50000000, ytd_budget_cents: 50000000, annual_budget_cents: 60000000 }),
  row('4050', 'OPR', { ytd_actual_cents: 120000, mtd_actual_cents: 10000, ytd_carryforward_cents: 100000 }),
  row('4120', 'OPR', { ytd_actual_cents: 5000, ytd_carryforward_cents: 5000 }),
  row('4010', 'OPR', { mtd_actual_cents: -1200000, ytd_actual_cents: -1200000 }),
  row('4010', 'RES', { mtd_actual_cents: 1200000, ytd_actual_cents: 1200000, mtd_budget_cents: -100000, ytd_budget_cents: -1000000, annual_budget_cents: -1200000 }),
  row('5020', 'OPR', { ytd_actual_cents: 5000, ytd_carryforward_cents: 5000 }),
  row('5440', 'OPR', { ytd_actual_cents: 90000, ytd_budget_cents: 100000, annual_budget_cents: 120000, mtd_budget_cents: 10000, mtd_actual_cents: 10000 }),
  row('5105', 'OPR', { ytd_budget_cents: 3000000, annual_budget_cents: 3600000, mtd_budget_cents: 300000, ytd_variance_cents: 3000000 }),
  row('5115', 'OPR', { mtd_actual_cents: 420000, mtd_budget_cents: 100000, ytd_actual_cents: 4200000, ytd_budget_cents: 1000000, annual_budget_cents: 1200000, ytd_carryforward_cents: 2800000, ytd_variance_cents: -3200000 }),
  row('5340', 'OPR', { ytd_actual_cents: -6000, ytd_carryforward_cents: -4000 }),
  row('5450', 'OPR', { ytd_budget_cents: 100000, annual_budget_cents: 120000 }),
  row('5700', 'OPR', { ytd_actual_cents: 50000, ytd_budget_cents: 100000, annual_budget_cents: 120000 }),
  row('5600', 'OPR', { mtd_actual_cents: 100000, ytd_actual_cents: 1000000, ytd_budget_cents: 300000, annual_budget_cents: 360000, ytd_carryforward_cents: 700000, ytd_variance_cents: -700000 }),
  row('5605', 'OPR', { ytd_budget_cents: 300000, annual_budget_cents: 360000, ytd_variance_cents: 300000 }),
  row('5610', 'OPR', { ytd_budget_cents: 400000, annual_budget_cents: 480000, ytd_variance_cents: 400000 }),
  row('5810', 'OPR', { mtd_actual_cents: 0, mtd_budget_cents: 400000, ytd_actual_cents: 3600000, ytd_budget_cents: 4000000, annual_budget_cents: 4800000, ytd_carryforward_cents: 2400000, ytd_variance_cents: 400000, mtd_variance_cents: 400000 }),
  row('5880', 'OPR', { ytd_actual_cents: 100000, ytd_budget_cents: 100000, annual_budget_cents: 120000 }),
  row('5900', 'OPR', { mtd_actual_cents: 600000, mtd_budget_cents: 100000, ytd_actual_cents: 2500000, ytd_budget_cents: 1000000, annual_budget_cents: 1200000, ytd_carryforward_cents: 1500000, ytd_variance_cents: -1500000, mtd_variance_cents: -500000 }),
  row('5870', 'OPR', { mtd_actual_cents: -30000, ytd_actual_cents: 20000, ytd_budget_cents: 50000, annual_budget_cents: 60000 }),
  row('5905', 'OPR', { ytd_budget_cents: 900000, annual_budget_cents: 1200000 }),
  row('4210', 'OPR', { ytd_budget_cents: 1000, annual_budget_cents: 1200 }),
];
const L = (o) => ({ je_id: o.je || o.reference, source_module: 'manual', source_reference: null, description: '', vendor: null, je_has_interfund: false, je_has_receivable: false, bank_fund_code: null, bank_label: null, void_reversal_date: null, is_void_pair: false, debit_cents: 0, credit_cents: 0, ...o });
const lines = [
  L({ reference: 'CONV-OPEN-OPR', posting_date: '2026-07-31', source_module: 'opening_entry', account_number: '4050', fund_code: 'OPR', credit_cents: 100000 }),
  L({ reference: 'JE-0101', posting_date: '2026-08-05', account_number: '4050', fund_code: 'OPR', credit_cents: 10000, je_has_receivable: true }),
  L({ reference: 'JE-0102', posting_date: '2026-10-07', account_number: '4050', fund_code: 'OPR', credit_cents: 10000, je_has_receivable: true }),
  L({ reference: 'CONV-OPEN-OPR', posting_date: '2026-07-31', source_module: 'opening_entry', account_number: '4120', fund_code: 'OPR', credit_cents: 5000 }),
  L({ reference: 'CONV-OPEN-OPR', posting_date: '2026-07-31', source_module: 'opening_entry', account_number: '5020', fund_code: 'OPR', debit_cents: 5000 }),
  L({ reference: 'JE-0200', je: 'je-200', posting_date: '2026-10-31', account_number: '4010', fund_code: 'RES', credit_cents: 1200000, description: '2026 reserve contribution', je_has_interfund: true }),
  L({ reference: 'JE-0200', je: 'je-200', posting_date: '2026-10-31', account_number: '4010', fund_code: 'OPR', debit_cents: 1200000, description: '2026 reserve contribution', je_has_interfund: true }),
  ...['08', '09', '10'].map((m) => L({ reference: `AP-ST-${m}`, je: `je-st-${m}`, posting_date: `2026-${m}-17`, source_module: 'ap_invoice', account_number: '5115', fund_code: 'OPR', debit_cents: 400000, vendor: 'Power Co' })),
  L({ reference: 'AP-CH-10', je: 'je-ch-10', posting_date: '2026-10-18', source_module: 'ap_invoice', account_number: '5115', fund_code: 'OPR', debit_cents: 20000, vendor: 'Power Co' }),
  L({ reference: 'JE-0300', posting_date: '2026-08-24', account_number: '5340', fund_code: 'OPR', credit_cents: 2000, je_has_receivable: true, description: 'Pool card' }),
  ...['08', '09', '10'].map((m) => L({ reference: `AMORT-${m}`, je: `je-am-${m}`, posting_date: `2026-${m}-${m === '09' ? '30' : '31'}`, source_module: 'recognition', account_number: '5600', fund_code: 'OPR', debit_cents: 100000 })),
  ...['07', '08', '09'].map((m) => L({ reference: `MGMT-${m}`, je: `je-mg-${m}`, posting_date: `2026-${m}-05`, source_module: 'ap_invoice', account_number: '5810', fund_code: 'OPR', debit_cents: 400000, vendor: 'Manager LLC', vendor_id: 'v-mgr' })),
  L({ reference: 'MGMT-08b', je: 'je-mg-08b', posting_date: '2026-08-06', source_module: 'ap_invoice', account_number: '5810', fund_code: 'OPR', debit_cents: 1, vendor: 'Manager LLC', vendor_id: 'v-mgr' }),
  L({ reference: 'JE-0400', posting_date: '2026-10-11', source_module: 'ap_billback', account_number: '5870', fund_code: 'OPR', credit_cents: 30000, void_reversal_date: '2026-11-28', is_void_pair: true }),
  L({ reference: 'EVT-1', je: 'je-evt-1', posting_date: '2026-10-12', source_module: 'ap_invoice', account_number: '5900', fund_code: 'OPR', debit_cents: 600000, vendor: 'Party Rentals', description: 'Fall festival' }),
];
const je_lines = {
  'je-200': [
    { account_number: '4010', account_name: 'Reserve Contribution', fund_code: 'RES', debit_cents: 0, credit_cents: 1200000, is_bank: false, is_interfund: false },
    { account_number: '4010', account_name: 'Reserve Contribution', fund_code: 'OPR', debit_cents: 1200000, credit_cents: 0, is_bank: false, is_interfund: false },
    { account_number: '1800', account_name: 'Due from Operating to Reserve', fund_code: 'RES', debit_cents: 1200000, credit_cents: 0, is_bank: false, is_interfund: true },
    { account_number: '2800', account_name: 'Due to Reserve from Operating', fund_code: 'OPR', debit_cents: 0, credit_cents: 1200000, is_bank: false, is_interfund: true },
  ],
};
const invoices = ['08', '09', '10'].map((m) => ({ id: `inv-st-${m}`, reference: `AP-ST-${m}`, posting_date: `2026-${m}-17`, vendor: 'Power Co', vendor_account: '77-1', invoice_number: `ST-${m}`, accounts: ['5115'],
  je_lines: [{ account_number: '5115', fund_code: 'OPR', debit_cents: 400000, credit_cents: 0 }], lines: ['Energy charge 9,000 kWh', 'Street Lighting Street Lighting 250 @ $12.00/EA'] }))
  .concat([{ id: 'inv-ch-10', reference: 'AP-CH-10', posting_date: '2026-10-18', vendor: 'Power Co', vendor_account: '77-2', invoice_number: 'CH-10', accounts: ['5115'], je_lines: [{ account_number: '5115', fund_code: 'OPR', debit_cents: 20000, credit_cents: 0 }], lines: ['Clubhouse meter 1,200 kWh'] }]);
const funds = [{ code: 'OPR', name: 'Operating', type: 'operating' }, { code: 'RES', name: 'Reserve', type: 'reserve' }, { code: 'GDN', name: 'Garden Club', type: 'other' }];
const facts = () => JSON.parse(JSON.stringify({
  community_id: 'c-test', period_start: '2026-10-01', period_end: '2026-10-31', fiscal_year_start: '2026-01-01', cutover_date: '2026-08-01', due: SR.reviewDue('2026-10-31'), operating_code: 'OPR',
  funds, accounts, rows, lines, je_lines, invoices,
  budget_monthly: { '4010|RES': Array(12).fill(-100000) },
  history: { 5905: [{ month: '2025-11', cents: 800000 }, { month: '2025-12', cents: 400000 }] }, history_months: 12,
  insurance: { id: 'prog-1', start: '2025-10-01', end: '2026-10-01', label: 'program prog-1', policies: [{ coverage_line: 'Property', premium_cents: 360000 }, { coverage_line: 'Directors & Officers', premium_cents: 360000 }, { coverage_line: 'General Liability', premium_cents: 480000 }] },
  schedules: [], categories: [{ label: 'Utilities', accounts: ['5105', '5115'] }], category_labels: [{ label: 'Utilities' }, { label: 'Operating Revenue: Assessments' }],
  carry_from: '2026-01-01', carry_through: '2026-07-31', projects: [], contracts: [],
}));
const review = SR.analyzeStatementReview(facts(), {});
const F = (code, pred = () => true) => review.findings.filter((x) => x.code === code && pred(x));
const balanced = (it) => { const by = {}; for (const l of it.lines) by[l.fund_code] = (by[l.fund_code] || 0) + l.debit_cents - l.credit_cents; return Object.values(by).every((v) => v === 0); };

console.log('FS-01 fund classification');
check('restricted-purpose income in Operating is an accounting error with its cause (conversion carry + entries without the interfund leg)', () => {
  const x = F('FS-01', (y) => y.accounts.includes('4050'))[0];
  assert.ok(x && x.classification === 'accounting_error');
  assert.ok(/conversion opening balances/.test(x.cause) && /JE-0101/.test(x.cause) && /without the interfund entry/.test(x.cause), x.cause);
});
check('the correction moves each source to the account\'s fund through the interfund pair; every fund balances', () => {
  const x = F('FS-01', (y) => y.accounts.includes('4050'))[0];
  assert.strictEqual(x.correction.items.length, 3);
  for (const it of x.correction.items) { assert.ok(balanced(it), JSON.stringify(it.lines)); assert.deepStrictEqual(it.lines.map((l) => l.account_number), ['4050', '2810', '1815', '4050']); }
  const carry = x.correction.items.find((i) => /CONV-OPEN-OPR/.test(i.id));
  // Ed 2026-12-02: January to July 2026 is the CURRENT fiscal year: dated at the cutover, never flagged prior period, memo names the months.
  assert.strictEqual(carry.posting_date, '2026-08-01'); assert.ok(!('prior_period_through' in carry), JSON.stringify(carry));
  assert.ok(carry.lines.every((l) => /January to July 2026/.test(l.memo)), JSON.stringify(carry.lines));
});
check('interest on reserve money in Operating moves to Reserve; the garbled "...RefundDue to Reserve" account is never picked over "Due to Reserve"', () => {
  const x = F('FS-01', (y) => y.accounts.includes('4120'))[0];
  assert.ok(x && x.correction.items[0].lines.some((l) => l.account_number === '2800') && !x.correction.items[0].lines.some((l) => l.account_number === '2005'));
});

console.log('FS-02 budget mapping');
check('actuals concentrated in the general account: bills whose own lines name the specific account are reclassified', () => {
  const x = F('FS-02', (y) => y.key === 'map:5115')[0];
  assert.ok(x && x.classification === 'accounting_error');
  assert.deepStrictEqual(x.correction.items.map((i) => i.id).sort(), ['FSR:MAP:AP-ST-08:5115>5105', 'FSR:MAP:AP-ST-09:5115>5105', 'FSR:MAP:AP-ST-10:5115>5105']);
  assert.ok(x.correction.items.every((i) => i.lines[0].account_number === '5105' && i.lines[0].debit_cents === 400000 && balanced(i)));
  assert.ok(/prior system's January to July total/.test(x.cause), 'the carry without bill detail stays and says so');
});
check('insurance: the program in force splits the premium by coverage; amortization after the program ended is not split', () => {
  const x = F('FS-02', (y) => y.key === 'map:5600')[0];
  assert.ok(x && x.correction);
  const ids = x.correction.items.map((i) => i.id);
  assert.ok(ids.includes('FSR:INS:AMORT-08:5600') && ids.includes('FSR:INS:AMORT-09:5600') && !ids.includes('FSR:INS:AMORT-10:5600'), ids.join());
  const aug = x.correction.items.find((i) => i.id === 'FSR:INS:AMORT-08:5600');
  assert.strictEqual(aug.lines.find((l) => l.account_number === '5605').debit_cents, 30000);
  assert.strictEqual(aug.lines.find((l) => l.account_number === '5610').debit_cents, 40000);
  assert.ok(balanced(aug));
  assert.ok(ids.some((i) => /CARRY/.test(i)), 'the January to July amortization in the program period is a prior-period item');
  assert.ok(/renewal's coverage premiums are not recorded/.test(x.cause));
});
check('the approved budget is never changed: no correction line is a budget', () => {
  for (const x of review.findings) for (const i of ((x.correction && x.correction.items) || [])) assert.ok(i.lines.every((l) => l.account_number && Number.isInteger(l.debit_cents)));
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib/close/statement_review.js'), 'utf8');
  assert.ok(!/from\('(community_budgets|budget_line_items)'\)\.(insert|update|upsert|delete)/.test(src), 'budgets are only read');
});

console.log('FS-03 chart hygiene');
check('duplicate accounts: the unbudgeted one is merged into the budgeted one (the conversion carry is current-year January to July)', () => {
  const x = F('FS-03', (y) => y.key.startsWith('dup:'))[0];
  assert.ok(x && x.accounts.includes('5020') && x.accounts.includes('5440'));
  const it = x.correction.items[0];
  assert.strictEqual(it.lines[0].account_number, '5440'); assert.ok(!it.prior_period_through); assert.strictEqual(it.posting_date, '2026-08-01'); assert.ok(balanced(it));
  assert.ok(/January to July 2026/.test(it.label) && !/prior period/i.test(it.label + it.description), it.label);
});
check('overlapping maintenance accounts are a reporting issue with no money moved', () => {
  const x = F('FS-03', (y) => y.key.startsWith('overlap:'))[0];
  assert.ok(x && x.classification === 'reporting_issue' && !x.correction && x.accounts.includes('5450') && x.accounts.includes('5700'));
});
check('negative expense from owner charges: income, reclassified (trustEd months and the conversion carry)', () => {
  const x = F('FS-03', (y) => y.key === 'neg:5340:OPR')[0];
  assert.ok(x && x.classification === 'accounting_error');
  assert.ok(x.correction.items.every((i) => i.lines[1].account_number === '4070' && balanced(i)), JSON.stringify(x.correction.items));
  assert.strictEqual(x.correction.items.reduce((t, i) => t + i.lines[0].debit_cents, 0), 6000);
});
check('a month made negative by a void reversed in a later month is a period error, with no journal entry on the control account', () => {
  const x = F('FS-03', (y) => y.key === 'neg:5870:OPR')[0];
  assert.ok(x && x.classification === 'accounting_error' && !x.correction && /reversal dated 2026-11-28/.test(x.cause), x && x.cause);
});

console.log('FS-04 gaps');
check('a seasonal account with no same-period history is underspending, not a missing bill', () => {
  const x = F('FS-04', (y) => y.accounts.includes('5905'))[0];
  assert.ok(x && x.classification === 'legitimate_variance', x && x.cause);
});
check('the specific account emptied by concentration is a reporting issue pointing at FS-02', () => {
  const x = F('FS-04', (y) => y.accounts.includes('5105'))[0];
  assert.ok(x && x.classification === 'reporting_issue' && /FS-02/.test(x.cause));
});

console.log('FS-05 unusual entries');
check('the annual reserve contribution in one month: allocation, not cash; re-phased to the approved monthly schedule', () => {
  const x = F('FS-05', (y) => y.key === 'lump:JE-0200')[0];
  assert.ok(x && x.classification === 'accounting_error');
  assert.ok(/fund allocation/.test(x.cause) && /not a cash transfer/.test(x.cause) && /\$1,000\.00 a month/.test(x.cause), x.cause);
  const ids = x.correction.items.map((i) => i.id);
  assert.deepStrictEqual(ids, ['FSR:PHASE:JE-0200:reverse', 'FSR:PHASE:JE-0200:2026-01..07', 'FSR:PHASE:JE-0200:2026-08', 'FSR:PHASE:JE-0200:2026-09', 'FSR:PHASE:JE-0200:2026-10']);
  for (const it of x.correction.items) assert.ok(balanced(it), it.id);
  const net = x.correction.items.reduce((t, i) => t + i.lines.filter((l) => l.account_number === '4010' && l.fund_code === 'RES').reduce((s, l) => s + l.credit_cents - l.debit_cents, 0), 0);
  assert.strictEqual(net, 1000000 - 1200000, 'Reserve ends at the budget through October');
});

console.log('FS-04 / FS-06 monthly gaps and variance explanations');
check('a recurring monthly cost missing this month is an accounting error to book or accrue (trustEd months only)', () => {
  assert.ok(!F('FS-04', (y) => y.key === 'gapm:5810:OPR').length, 'July is the prior system month: October is not judged on it');
  const f2 = facts(); f2.period_start = '2026-11-01'; f2.period_end = '2026-11-30'; f2.due = SR.reviewDue('2026-11-30');
  f2.lines = f2.lines.map((l) => (/^MGMT-07/.test(l.reference) ? { ...l, reference: 'MGMT-10', je_id: 'je-mg-10', posting_date: '2026-10-05' } : l));
  const x = SR.analyzeStatementReview(f2, {}).findings.find((y) => y.key === 'gapm:5810:OPR');
  assert.ok(x && x.classification === 'accounting_error' && /Manager LLC/.test(x.cause) && x.due === '2026-12-10', x && x.cause);
  // Kat accrues it from the vendor's history: the accrued-expense line creates its accrual item with vendor, period and basis.
  const it = x.correction.items[0];
  assert.strictEqual(it.id, 'FSR:ACCR:5810:OPR:2026-11'); assert.strictEqual(it.posting_date, '2026-11-30'); assert.ok(balanced(it));
  const ac = it.lines[1].accrual.new;
  assert.ok(it.lines[1].account_number === '2110' && ac.vendor_id === 'v-mgr' && ac.service_period_start === '2026-11-01' && ac.basis.method && ac.basis.support.length, JSON.stringify(it.lines[1]));
});
check('a miscoded bill voided and reversed in the window is not a second vendor: Kat still accrues from the real biller', () => {
  const f2 = facts(); f2.period_start = '2026-11-01'; f2.period_end = '2026-11-30'; f2.due = SR.reviewDue('2026-11-30');
  f2.lines = f2.lines.map((l) => (/^MGMT-07/.test(l.reference) ? { ...l, reference: 'MGMT-10', je_id: 'je-mg-10', posting_date: '2026-10-05' } : l));
  f2.lines.push(L({ reference: 'POOL-10', je: 'je-pool-10', posting_date: '2026-10-06', source_module: 'ap_invoice', account_number: '5810', fund_code: 'OPR', debit_cents: 155700, vendor: 'Pool Co', vendor_id: 'v-pool' }),
    L({ reference: 'POOL-10R', je: 'je-pool-10r', posting_date: '2026-10-06', source_module: 'manual', account_number: '5810', fund_code: 'OPR', credit_cents: 155700, vendor: 'Pool Co', vendor_id: 'v-pool' }));
  const x = SR.analyzeStatementReview(f2, {}).findings.find((y) => y.key === 'gapm:5810:OPR');
  const it = x && x.correction && x.correction.items[0];
  assert.ok(it && it.lines[1].accrual.new.vendor_id === 'v-mgr' && !/Pool Co/.test(it.description), JSON.stringify(x && (x.correction || x.cause)));
});
check('a material variance carries a sourced explanation (prior system vs trustEd, vendors, entries)', () => {
  const x = F('FS-06', (y) => y.accounts.includes('5900'))[0];
  assert.ok(x && x.classification === 'legitimate_variance' && /Party Rentals/.test(x.cause) && /prior system/.test(x.cause) && x.sources.some((s) => s.kind === 'journal_entry'), x && x.cause);
});

console.log('FS-07 presentation');
check('spelling, casing and section prefixes are found and print corrected', () => {
  const x = F('FS-07')[0];
  assert.ok(x && /Miscellanous/.test(x.cause) && /Accounting fees: inconsistent capitalization/.test(x.cause) && /section prefix/.test(x.cause) && /two words run together/.test(x.cause) && /prints twice/.test(x.cause), x && x.cause);
  assert.strictEqual(SR.cleanLabel('Operating Revenue: MUD Contributions'), 'MUD Contributions');
  assert.strictEqual(SR.cleanLabel('Water - OPR', { fundCodes: ['OPR'] }), 'Water');
  assert.strictEqual(SR.cleanLabel('Reserve Contribution (transfer to RES)', { fundCodes: ['RES'] }), 'Reserve Contribution (transfer to RES)');
  assert.strictEqual(SR.cleanLabel('Flag Pole Maintance'), 'Flag Pole Maintenance');
  assert.strictEqual(SR.cleanLabel('Accounting fees'), 'Accounting Fees');
  assert.strictEqual(SR.cleanLabel('Late fees & interest', { casing: false }), 'Late fees & interest');
});

console.log('classification and corrections');
check('every finding is classified as an accounting error, a reporting issue or a legitimate variance, with an owner and Kat\'s deadline', () => {
  for (const x of review.findings) { assert.ok(['accounting_error', 'reporting_issue', 'legitimate_variance'].includes(x.classification), x.key); assert.ok(x.owner && x.due === '2026-11-10', x.key); }
});
check('Ed 2026-12-02: January to July of the current fiscal year is current-year activity; only an earlier fiscal year is prior period', () => {
  const cd = SR._test.correctionDate, f = { cutover_date: '2026-08-01', fiscal_year_start: '2026-01-01' };
  assert.deepStrictEqual(cd(f, '2026-07-31'), { posting_date: '2026-08-01' });
  assert.deepStrictEqual(cd(f, '2026-03-15'), { posting_date: '2026-08-01' });
  assert.deepStrictEqual(cd(f, '2025-12-31'), { posting_date: '2026-08-01', prior_period_through: '2026-07-31' });
  assert.deepStrictEqual(cd(f, '2026-09-16'), { posting_date: '2026-09-16' });
  assert.strictEqual(SR._test.catchUpMonths(f), 'January to July 2026');
  const all = review.findings.flatMap((y) => (y.correction ? y.correction.items : []));
  assert.ok(all.length && all.every((i) => !i.prior_period_through && !/prior period|prior-period/i.test(`${i.label} ${i.description}`)), JSON.stringify(all.filter((i) => i.prior_period_through).map((i) => i.id)));
});
check('every correction item is balanced in every fund and carries its evidence', () => {
  for (const x of review.findings) for (const it of ((x.correction && x.correction.items) || [])) { assert.ok(balanced(it), it.id); assert.ok(it.evidence && it.evidence.basis.length > 20, it.id); assert.ok(/^FSR:/.test(it.id)); }
});
check('the journal-entry run validator accepts Kat\'s items (prepared, not posted)', () => {
  const JR = require('../lib/accounting/journal_entry_runs');
  const items = review.findings.flatMap((x) => (x.correction ? x.correction.items : []));
  const acc = Object.fromEntries(accounts.map((a) => [a.number, { id: a.id, account_number: a.number, account_type: a.type, is_active: true }]));
  const r = JR.buildProposals({ community_id: 'c-test', accounts: acc, funds: { OPR: {}, RES: {}, GDN: {} }, control: {}, posted_refs: new Set(), cutover_date: '2026-08-01' }, items);
  assert.strictEqual(r.exceptions.length, 0, JSON.stringify(r.exceptions.slice(0, 3)));
  assert.strictEqual(r.items.length, items.length);
});

console.log('close controls, readiness and escalation');
const ctl = C._test.statementReviewControls({ review }, { period_end: '2026-10-31' }, { trial: { href: '/accounting.html?community_id=c&view=trial' } });
check('FS-01..07 are close controls: accounting errors BLOCK, reporting issues and explanations WARN, each with owner and deadline', () => {
  assert.deepStrictEqual(ctl.map((r) => r.code), ['FS-01', 'FS-02', 'FS-03', 'FS-04', 'FS-05', 'FS-06', 'FS-07']);
  assert.strictEqual(ctl.find((r) => r.code === 'FS-01').status, 'BLOCK');
  assert.strictEqual(ctl.find((r) => r.code === 'FS-07').status, 'WARNING');
  assert.ok(ctl.every((r) => r.due === '2026-11-10' && r.owner && r.evidence_hash));
});
check('a failed read is never a clean review', () => {
  const bad = C._test.statementReviewControls({ error: 'boom' }, { period_end: '2026-10-31' }, { trial: { href: '/accounting.html?community_id=c&view=trial' } });
  assert.ok(bad.every((r) => r.status === 'BLOCK'));
});
check('readiness: not presented as clean while findings are open; past Kat\'s deadline they escalate to the owner', () => {
  const st = { period: { id: 'p', period_start: '2026-10-01', period_end: '2026-10-31', status: 'open' }, run: { id: 'r', run_at: '2026-11-02', run_by: 'Kat Reed (AI accounting manager)', engine_version: C.ENGINE_VERSION, summary: {} },
    results: ctl.map((r) => ({ ...r, override: null, accepted: false })), events: [] };
  const jeRuns = [{ id: 'run-1', status: 'prepared', preview: { submitted: [{ id: 'FSR:PHASE:JE-0200:reverse' }] } }];
  const before = buildReadiness({ community: { id: 'c', name: 'Test Meadows' }, st, jeRuns, today: new Date('2026-11-05T12:00:00Z') });
  assert.strictEqual(before.verdict, 'not_ready');
  assert.ok(before.blockers.some((b) => /financial statement review/.test(b)));
  const lump = before.statement_review.findings.find((x) => x.code === 'FS-05');
  assert.deepStrictEqual(lump.correction_runs, ['run-1']); assert.ok(/Ed/.test(lump.owner));
  assert.ok(!before.statement_review.findings.some((x) => x.escalation && x.escalation.escalated));
  const after = buildReadiness({ community: { id: 'c', name: 'Test Meadows' }, st, jeRuns, today: new Date('2026-11-12T12:00:00Z') });
  assert.ok(after.statement_review.escalated > 0 && after.statement_review.findings.every((x) => x.resolved || x.escalation.to === 'Ed'));
});

console.log('wiring');
check('the review is never scheduled (Ed 2026-12-02): on request only, and the checklist prepares corrections without posting', () => {
  const sched = fs.readFileSync(path.join(__dirname, '..', 'lib/scheduler.js'), 'utf8');
  assert.ok(!/name: 'kat_close_review'/.test(sched) && !/review_tick/.test(sched));
  const svc = fs.readFileSync(path.join(__dirname, '..', 'lib/close/service.js'), 'utf8');
  assert.ok(/prepareCorrections/.test(svc) && !/approveAndPost/.test(svc), 'the checklist prepares corrections and never posts them');
});
check('the statement package has no separate all-funds statement of revenues and expenses', () => {
  const ui = fs.readFileSync(path.join(__dirname, '..', 'public/accounting.html'), 'utf8');
  const api = fs.readFileSync(path.join(__dirname, '..', 'api/financial_statements.js'), 'utf8');
  assert.ok(!ui.includes('funds=active,all') && /if \(list\.length > 1\) list = list\.filter\(\(x\) => x !== 'all'\)/.test(api));
});

console.log('two instances (migration 640 claims)');
(async () => {
  // A shared claims table: the primary key lets exactly one insert win (ignoreDuplicates returns only new rows).
  const claims = new Map();
  const fake = { from: () => { let op = null; let rows = null; const api = {
    upsert(rs) { op = 'upsert'; rows = rs; return api; }, select() { return api; }, eq() { return api; }, in() { return api; }, is() { return api; }, update() { op = 'update'; return api; },
    then(res, rej) { let data = [];
      if (op === 'upsert') { for (const r of rows) { const k = `${r.community_id}|${r.process}|${r.item_id}`; if (!claims.has(k)) { claims.set(k, { ...r, run_id: null, claimed_at: new Date().toISOString() }); data.push({ item_id: r.item_id, claimed_by: r.claimed_by }); } } }
      else if (op === null) data = [...claims.values()].map((c) => ({ item_id: c.item_id, run_id: 'live-run', claimed_at: c.claimed_at }));
      return Promise.resolve({ data, error: null }).then(res, rej); } }; return api; } };
  const items = review.findings.flatMap((x) => (x.correction ? x.correction.items : []));
  const { claimItems } = SR._test;
  const [a, b] = await Promise.all([claimItems(fake, { community_id: 'c-test', period_month: '2026-10-01', items, holder: 'instance-a' }), claimItems(fake, { community_id: 'c-test', period_month: '2026-10-01', items, holder: 'instance-b' })]);
  check('two instances preparing the same review: every item is claimed exactly once', () => {
    assert.ok(a.ready && b.ready);
    for (const i of items) assert.strictEqual(Number(a.mine.has(i.id)) + Number(b.mine.has(i.id)), 1, i.id);
  });
  check('Kat\'s monthly accounting keeps its single-runner lease', () => {
    const sched = fs.readFileSync(path.join(__dirname, '..', 'lib/scheduler.js'), 'utf8');
    assert.ok(/name: 'kat_monthly_accounting',[\s\S]{0,80}lease: 3600/.test(sched) && /scheduler_try_lease/.test(sched));
  });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
