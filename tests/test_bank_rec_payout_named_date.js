// tests/test_bank_rec_payout_named_date.js  (2026-11-28)
// A receipt that names its processor payout ("Vantaca Pay payout 2026-08-12") reaches the bank in
// THAT payout. It is never matched one-to-one, by amount and date alone, to another payout of the
// same amount; and when a stored month did exactly that, the next month gives both back to the
// payout contents (every payment found, nothing on amount alone) and names the stored month as wrong.
// Shape of the 8/12 and 9/11 payouts of one association; synthetic amounts and references.
const assert = require('assert');
const M = require('../lib/banking/monthly_rec');

const tests = []; const check = (n, fn) => tests.push([n, fn]);
let n = 0;
const gl = (date, amt, memo, ref, extra = {}) => ({ id: `g${++n}`, je_id: `je-${ref}`, reference: ref, posting_date: date, amount_cents: amt, memo, description: extra.description || memo, source_module: extra.source_module || 'manual', reverses_je_id: null, posted_at: extra.posted_at || null });
const bk = (imp, date, amt, desc) => ({ id: `b${++n}`, bank_statement_import_id: imp, posting_date: date, amount_cents: amt, description: desc, check_number: null, transaction_type: 'ach_in' });
const stmt = (id, start, end, begin, lines) => ({ id, statement_period_start: start, statement_period_end: end, beginning_balance_cents: begin, ending_balance_cents: begin + lines.reduce((t, x) => t + x.amount_cents, 0) });
const account = { id: 'ba1', label: 'Operating 0001', gl_account_number: '1000' };
const opening = { source: 'Synthetic 7/31 bank reconciliation', as_of_date: '2026-07-31', bank_balance_cents: 100000, outstanding_checks: [], deposits_in_transit: [] };
const settings = { stale_check_days: 90, stale_deposit_days: 10, match_window_days: 45 };

const OPEN = gl('2026-07-31', 100000, 'Opening balance', 'JE-OPEN', { source_module: 'opening_entry' });
const A = gl('2026-08-06', 3540, 'Vantaca Pay payout 2026-08-12', 'JE-A', { description: 'Payment - Vantaca Pay eCheck 2026-08-06 (settled 2026-08-12)' });
const B = gl('2026-08-10', 78093, 'Vantaca Pay payout 2026-08-12', 'JE-B', { description: 'Payment - Vantaca Pay Card 2026-08-10 (settled 2026-08-12)' });
const C = gl('2026-09-06', 3540, 'Vantaca Pay payout 2026-09-11', 'JE-C', { description: 'Payment - Vantaca Pay eCheck 2026-09-06 (settled 2026-09-11)' });
const P812 = bk('i8', '2026-08-12', 81633, 'Vantaca - Payout Vantaca - ST-AAA');
const P911 = bk('i9', '2026-09-11', 3540, 'Vantaca - Payout Vantaca - ST-BBB');
const s8 = stmt('i8', '2026-08-01', '2026-08-31', 100000, [P812]);
const s9 = stmt('i9', '2026-09-01', '2026-09-30', s8.ending_balance_cents, [P911]);
const s10 = stmt('i10', '2026-10-01', '2026-10-31', s9.ending_balance_cents, []);
const payouts = [
  { id: 'p1', trxn_date: '2026-08-06', payout_date: '2026-08-12', account_ref: 'A1', amount_cents: 3540 },
  { id: 'p2', trxn_date: '2026-08-10', payout_date: '2026-08-12', account_ref: 'A2', amount_cents: 78093 },
  { id: 'p3', trxn_date: '2026-09-06', payout_date: '2026-09-11', account_ref: 'A3', amount_cents: 3540 },
];
const base = { account, opening, settings, statements: [s8, s9, s10], bankTxns: [P812, P911], glLines: [OPEN, A, B, C] };
const cat = (r, c) => r.items.filter((i) => i.category === c);

check('a receipt naming the 8/12 payout never takes the 9/11 payout of the same amount one-to-one', () => {
  // no payout contents at all: only one-to-one matching is possible
  const r = M.reconcileAccountMonth({ ...base, period_start: '2026-09-01', period_end: '2026-09-30', glLines: [OPEN, A], statements: [s8, s9], bankTxns: [P812, P911] });
  assert.ok(!r.items.some((i) => i.category === 'matched' && i.gl_ref === 'JE-A' && i.bank_transaction_id === P911.id), 'JE-A is not matched to the 9/11 payout');
  assert.ok(cat(r, 'deposit_in_transit').some((i) => i.gl_ref === 'JE-A'));
  assert.ok(cat(r, 'bank_only').some((i) => i.bank_transaction_id === P911.id));
  // a receipt that names the 9/11 payout still matches it one-to-one
  const ok = M.reconcileAccountMonth({ ...base, period_start: '2026-09-01', period_end: '2026-09-30', glLines: [OPEN, C], statements: [stmt('i8', '2026-08-01', '2026-08-31', 100000, []), stmt('i9', '2026-09-01', '2026-09-30', 100000, [P911])], bankTxns: [P911] });
  assert.ok(ok.items.some((i) => i.category === 'matched' && i.gl_ref === 'JE-C'), JSON.stringify(ok.items));
});

check('with the payout contents each payment lands in its own payout (every payment found)', () => {
  const r = M.reconcileAccountMonth({ ...base, period_start: '2026-09-01', period_end: '2026-09-30', statements: [s8, s9], payouts });
  assert.deepStrictEqual(cat(r, 'deposit_in_transit'), []);
  assert.deepStrictEqual(cat(r, 'bank_only'), []);
});

// the stored September, as the old engine saved it: JE-A taken by the 9/11 payout by amount and date
const sepStored = { period_end: '2026-09-30', status: 'in_progress', bank_ending_balance_cents: s9.ending_balance_cents, gl_ending_balance_cents: 100000 + 3540 + 78093 + 3540,
  reconciled_balance_cents: s9.ending_balance_cents + 78093 + 3540, difference_cents: 0, prepared_at: '2026-10-05T12:00:00Z', statement_period_end: '2026-09-30',
  items: [
    { category: 'matched', amount_cents: 3540, date_ref: '2026-09-11', description: P911.description, bank_transaction_id: P911.id, gl_ref: 'JE-A', match_method: 'amount_date_proximity' },
    { category: 'deposit_in_transit', amount_cents: 78093, date_ref: '2026-08-10', description: B.memo, gl_ref: 'JE-B' },
    { category: 'deposit_in_transit', amount_cents: 3540, date_ref: '2026-09-06', description: C.memo, gl_ref: 'JE-C' },
    { category: 'bank_only', amount_cents: 81633, date_ref: '2026-08-12', description: P812.description, bank_transaction_id: P812.id },
  ] };
const oct = (over = {}) => M.reconcileAccountMonth({ ...base, period_start: '2026-10-01', period_end: '2026-10-31', prior: sepStored, payouts, ...over });

check('carried from that stored month, both payouts clear from their contents and the stored month is named', () => {
  const r = oct();
  assert.deepStrictEqual(cat(r, 'deposit_in_transit'), [], JSON.stringify(cat(r, 'deposit_in_transit')));
  assert.deepStrictEqual(cat(r, 'bank_only'), []);
  const m = r.items.filter((i) => i.category === 'matched').map((i) => [i.gl_ref, i.bank_transaction_id, i.match_method]).sort();
  assert.deepStrictEqual(m, [['JE-A', P812.id, 'payout_group'], ['JE-B', P812.id, 'payout_group'], ['JE-C', P911.id, 'payout_group']]);
  const e = r.exceptions.find((x) => x.code === 'prior_month_differs' && x.gl_ref === 'JE-A');
  assert.ok(e && e.severity === 'open' && /names the payout of 2026-08-12/.test(e.text), JSON.stringify(r.exceptions));
  assert.strictEqual(r.totals.unresolved_difference_cents, 0);
  assert.notStrictEqual(r.status, 'reconciled', 'the stored month must be stored again first');
});

check('the evidence rule holds: a payout whose contents are not all in the GL is not grouped', () => {
  const r = oct({ glLines: [OPEN, B, C] });   // JE-A missing from the GL
  assert.ok(cat(r, 'bank_only').some((i) => i.bank_transaction_id === P812.id), 'the 8/12 payout stays unrecorded');
  assert.ok(cat(r, 'deposit_in_transit').some((i) => i.gl_ref === 'JE-B'), 'its other payment is not cleared on amount alone');
});

check('a stored match by check number or by payout contents is never reopened', () => {
  const stored = { ...sepStored, items: sepStored.items.map((i) => (i.category === 'matched' ? { ...i, match_method: 'payout_group' } : i)) };
  const r = oct({ prior: stored });
  assert.ok(!r.exceptions.some((x) => x.code === 'prior_month_differs'));
});

let pass = 0, fail = 0;
for (const [name, fn] of tests) {
  try { fn(); pass++; console.log('  ✓ ' + name); } catch (e) { fail++; console.log('  ✗ ' + name + ' :: ' + e.message); }
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
