// Interest catch-up (lib/ar/interest_catchup) and closing-settled assessments (monthly_interest
// settings.closing_charge_sources): pure tests on synthetic data.
const { buildCatchUp, runItems, monthsBetween } = require('../lib/ar/interest_catchup');
const { computeInterest } = require('../lib/ar/monthly_interest');
let pass = 0, fail = 0;
const check = (name, ok, info) => { if (ok) { pass++; console.log('  ✓ ' + name); } else { fail++; console.log('  ✗ ' + name + (info ? ' :: ' + info : '')); } };

const properties = [1, 2, 3, 4, 5].map((n) => ({ id: `0000000${n}-aaaa`, street_address: `${n} Test Way` }));
const P = (n) => `0000000${n}-aaaa`;
const tenures = [
  { id: 't1', property_id: P(1), kind: 'owner', start_date: '2020-01-01', end_date: null },
  { id: 't2', property_id: P(2), kind: 'owner', start_date: '2020-01-01', end_date: null },
  { id: 't3b', property_id: P(3), kind: 'owner', start_date: '2025-01-01', end_date: '2026-09-15' },   // builder, sold 9/16
  { id: 't3', property_id: P(3), kind: 'owner', start_date: '2026-09-16', end_date: null },
  { id: 't4', property_id: P(4), kind: 'owner', start_date: '2020-01-01', end_date: null },
  { id: 't5', property_id: P(5), kind: 'owner', start_date: '2025-01-01', end_date: null },            // builder, unsold
];
const bf = (tid, pid, cat, cents) => ({ id: `${tid}-${cat}`, tenure_id: tid, property_id: pid, transaction_date: '2026-07-31', txn_type: 'balance_brought_forward', charge_category: cat, amount_cents: cents });
const rows = [
  bf('t1', P(1), 'assessment', 49500), bf('t1', P(1), 'interest', 2478),
  bf('t2', P(2), 'assessment', 144000),
  { id: 'int2', tenure_id: 't2', property_id: P(2), transaction_date: '2026-08-01', txn_type: 'charge', charge_category: 'interest', amount_cents: 1200, interest_source: 'kat_journal_entry' },
  { id: 'b3', tenure_id: 't3b', property_id: P(3), transaction_date: '2026-08-01', txn_type: 'charge', charge_category: 'assessment', amount_cents: 14375, interest_source: 'conversion_builder' },
  { id: 'p3', tenure_id: 't3', property_id: P(3), transaction_date: '2026-09-16', txn_type: 'charge', charge_category: 'assessment', amount_cents: 14511, interest_source: 'transfer_proration' },
  bf('t4', P(4), 'assessment', 49500),
  { id: 'pay4', tenure_id: 't4', property_id: P(4), transaction_date: '2026-09-10', txn_type: 'payment', charge_category: 'payment', amount_cents: -49500 },
  { id: 'b5', tenure_id: 't5', property_id: P(5), transaction_date: '2026-08-01', txn_type: 'charge', charge_category: 'assessment', amount_cents: 14375, interest_source: 'conversion_builder' },
];
const settings = { rate_bps: 1000, grace_days: 30, due_offset_days: 0, income_account_number: '4030', closing_charge_sources: ['conversion_builder', 'transfer_proration'] };
const inp = { rows, tenures, properties, collections: [], plans: [], enforcement: [], community: { gl_cutover_date: '2026-08-01' } };

console.log('interest catch-up');
check('months from the cutover through the last due month', JSON.stringify(monthsBetween('2026-08', '2026-11')) === JSON.stringify(['2026-08-01', '2026-09-01', '2026-10-01', '2026-11-01']));
const plan = buildCatchUp(inp, { settings, runDates: monthsBetween('2026-08', '2026-11'), prefix: 'tst-int' });
const ids = plan.items.map((i) => i.id);
check('one item per owner-month, stable id <prefix>-<property8>-<yyyy-mm>', ids.includes('tst-int-00000001-2026-08') && ids.includes('tst-int-00000001-2026-11') && new Set(ids).size === ids.length);
check('a month already charged (any source) is skipped, never prepared again', !ids.includes('tst-int-00000002-2026-08') && ids.includes('tst-int-00000002-2026-09') && plan.skipped.some((s) => s.month === '2026-08' && s.property_id === P(2)));
check('receipts count from their effective date: paid 9/10, charged 8/1 and 9/1 only',
  ids.includes('tst-int-00000004-2026-08') && ids.includes('tst-int-00000004-2026-09') && !ids.includes('tst-int-00000004-2026-10'));
const it1 = plan.items.find((i) => i.id === 'tst-int-00000001-2026-09');
check('Dr 1300 / Cr income on the run date, 10%/12 of $495 = $4.13, tagged with its month and owner',
  it1.posting_date === '2026-09-01' && it1.lines[0].account_number === '1300' && it1.lines[0].debit_cents === 413 && it1.lines[1].account_number === '4030' && it1.lines[1].credit_cents === 413
  && it1.homeowner.charge_category === 'interest' && it1.homeowner.corrects_month === '2026-09' && it1.homeowner.tenure_id === 't1' && it1.evidence.basis.length > 10);
check('closing-settled assessments (builder share, closing proration) are held, never prepared',
  !ids.some((i) => i.includes('00000003') || i.includes('00000005')) && plan.held.some((h) => h.property_id === P(5) && h.codes.includes('closing_settlement')) && plan.held.some((h) => h.property_id === P(3) && h.month === '2026-11'));
check('the former builder is never charged after the sale', !plan.held.some((h) => h.tenure_id === 't3b' && h.month >= '2026-10'));
check('run items carry no plan-only fields', runItems(plan).every((i) => !('_interest_cents' in i)));
const noSrc = computeInterest({ ...inp, cutoverDate: '2026-08-01', settings: { ...settings, closing_charge_sources: undefined }, runDate: '2026-10-01' });
check('without closing_charge_sources configured the engine is unchanged (the builder charge is ordinary principal)', noSrc.items.some((i) => i.tenure_id === 't5' && !i.exception && i.interest_cents === 120));
{
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'lib/ar/interest_catchup.js'), 'utf8');
  check('the catch-up refuses an incomplete or unverified payment history (the monthly run\'s own gate)', src.includes('paymentHistoryGate') && src.includes("severity === 'blocking'"));
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
