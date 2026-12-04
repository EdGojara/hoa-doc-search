// Ed 2026-12-03: the interest engine's recalculation reversal is interest (Kat's authority), not a homeowner credit.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost'; process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'test';
const assert = require('assert');
const R = require('../lib/authorization/standing_rules');
const rev = { id: 'intcorr-abc-2026-10-2', homeowner: { property_id: 'p', charge_category: 'interest', corrects_month: '2026-10', tenure_id: 't' },
  entries: [{ lines: [{ debit_cents: 1, credit_cents: 0, account_number: '4030' }, { debit_cents: 0, credit_cents: 1, account_number: '1300' }] }] };
assert.strictEqual(R.isInterestReversal(rev), true);
assert.strictEqual(R.itemClass('journal_entry', rev), 'interest');
assert.strictEqual(R.isRestricted(R.itemClass('journal_entry', rev)), false);
// lines-only shape
assert.strictEqual(R.isInterestReversal({ ...rev, entries: undefined, lines: rev.entries[0].lines }), true);
// a waiver of a fee is not an interest reversal
assert.strictEqual(R.isInterestReversal({ ...rev, homeowner: { ...rev.homeowner, charge_category: 'late_fee' } }), false);
// not from the engine
assert.strictEqual(R.isInterestReversal({ ...rev, id: 'chg-x' }), false);
// credit offset to cash or 2420 (money out) is not a reversal
assert.strictEqual(R.isInterestReversal({ ...rev, entries: [{ lines: [{ debit_cents: 1, credit_cents: 0, account_number: '1000' }, { debit_cents: 0, credit_cents: 1, account_number: '1300' }] }] }), false);
// unbalanced
assert.strictEqual(R.isInterestReversal({ ...rev, entries: [{ lines: [{ debit_cents: 2, credit_cents: 0, account_number: '4030' }, { debit_cents: 0, credit_cents: 1, account_number: '1300' }] }] }), false);
console.log('test_interest_reversal_class: ok');
