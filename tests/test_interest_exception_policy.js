// Ed 2026-12-02: "Interest should not automatically be excluded simply because an account is at collections
// counsel or on a payment plan ... Continue charging authorized interest unless there is a specific reason not to."
// The engine's exception policy (lib/ar/monthly_interest): attorney / at legal and a payment plan are noted, never
// held; a hold needs a recorded reason (plan terms that waive interest, or settings.interest_holds). Synthetic data.
const assert = require('assert');
const I = require('../lib/ar/monthly_interest');

let pass = 0, fail = 0;
const t = (name, fn) => { try { fn(); pass++; console.log(`  ok   ${name}`); } catch (e) { fail++; console.log(`  FAIL ${name}\n    ${e.message}`); } };
const S = { rate_bps: 1200, grace_days: 30 };
const tenures = [{ id: 't', property_id: 'p', kind: 'owner', start_date: '2020-01-01', end_date: null }];
const properties = [{ id: 'p', street_address: '100 Example Ln' }];
const open = [{ id: 'a', tenure_id: 't', property_id: 'p', transaction_date: '2026-07-31', txn_type: 'balance_brought_forward', charge_category: 'assessment', amount_cents: 100000 },
  { id: 'f', tenure_id: 't', property_id: 'p', transaction_date: '2026-07-31', txn_type: 'balance_brought_forward', charge_category: 'attorney_fee', amount_cents: 25000 }];
const run = (extra = {}, settings = S) => I.computeInterest({ rows: open, tenures, properties, runDate: '2026-10-01', asOfDate: '2026-09-30', cutoverDate: '2026-08-01', settings, ...extra }).items[0];
const has = (i, c) => i.flags.some((f) => f.code === c);

t('attorney fees on the account: noted and charged at the policy rate', () => { const i = run(); assert.ok(has(i, 'attorney') && !i.exception && i.interest_cents === 1000, JSON.stringify(i)); });
t('a payment plan with ordinary terms: noted and charged', () => { const i = run({ plans: [{ id: 'x', property_id: 'p', status: 'active', terms_summary: '6 monthly installments of $200' }] }); assert.ok(has(i, 'payment_plan') && !i.exception); });
t('a payment plan whose recorded terms waive interest: held with that reason', () => {
  for (const terms of ['No interest will accrue during the plan', 'Interest waived while payments are current', 'late interest is suspended']) {
    const i = run({ plans: [{ id: 'x', property_id: 'p', status: 'active', terms_summary: terms }] });
    assert.ok(i.exception && i.flags.some((f) => f.code === 'interest_hold' && f.reason_code === 'plan_waives_interest'), terms);
  }
  assert.ok(!run({ plans: [{ id: 'x', property_id: 'p', status: 'completed', terms_summary: 'No interest' }] }).exception, 'a completed plan holds nothing');
});
t("a recorded hold (counsel's written instruction, court order) holds the lot; an unknown reason does not", () => {
  const hold = (reason_code, until) => ({ ...S, interest_holds: [{ property_id: 'p', reason_code, reason: 'letter on file', recorded_by: 'Kat Reed', until }] });
  assert.ok(run({}, hold('counsel_instruction')).exception);
  assert.ok(run({}, hold('court_order')).exception);
  assert.ok(!run({}, hold('because')).exception, 'a hold needs a specific recorded reason');
  assert.ok(!run({}, hold('court_order', '2026-09-15')).exception, 'an expired hold no longer holds');
});
t('bankruptcy still holds', () => { const i = run({ collections: [{ property_id: 'p', collection_status: 'bankruptcy' }] }); assert.ok(i.exception && has(i, 'bankruptcy')); });
t('an association may set its own exception flags in the policy', () => { assert.ok(run({}, { ...S, exception_flags: ['attorney'] }).exception); });
t('the default flag list never contains attorney or payment_plan', () => { assert.ok(!I.EXCEPTION_FLAGS.includes('attorney') && !I.EXCEPTION_FLAGS.includes('payment_plan') && I.EXCEPTION_FLAGS.includes('interest_hold')); });

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
