#!/usr/bin/env node
// ============================================================================
// Bank rec (2026-11-28): reversals and corrections posted through accounting runs pair off.
// Kat's journal-entry runs post with source_reference KATJE:<community>:<item> and no
// reverses_je_id (a cash-only correction is not a full reversal). The rec paired offsetting
// entries only by reverses_je_id, so every month it showed them as an open in/out pair:
// Canyon Gate +/-$1,509.40 (JE-2026-00707 / JE-2026-00784), LOPF +/-$119.23, and the reversals
// of the duplicate MUD auto-drafts (JE-2026-00490 / JE-2026-00906 ...). Shapes mirror those.
// ============================================================================
const { reconcileAccountMonth, offsetsReferenceOf } = require('../lib/banking/monthly_rec');
let pass = 0, fail = 0;
const check = (name, ok, info) => { if (ok) { pass++; console.log('  ✓ ' + name); } else { fail++; console.log('  ✗ ' + name + (info ? ' :: ' + info : '')); } };

const account = { id: 'ba1', label: 'Operating', gl_account_number: '1000' };
const opening = { as_of_date: '2026-07-31', bank_balance_cents: 100000, book_balance_cents: 100000, outstanding_checks: [], deposits_in_transit: [], opening_book_refs: ['JE-OPEN'] };
const settings = { bank_fee_account: '5010', stale_check_days: 90, stale_deposit_days: 10, match_window_days: 45 };
const KAT = (id) => `KATJE:cg:${id}`;
let n = 0;
const gl = (date, amt, desc, ref, extra = {}) => ({ id: `g${++n}`, je_id: extra.je_id || `je-${ref}`, reference: ref, posting_date: date, amount_cents: amt, memo: desc, description: desc,
  source_module: extra.source_module || 'manual', reverses_je_id: extra.reverses_je_id || null, source_reference: extra.source_reference || null });

const glLines = [
  gl('2026-07-31', 100000, 'Opening balance', 'JE-OPEN', { source_module: 'opening_entry' }),
  // CG: closing payoff posted to 1000 by Home Sales; Kat's run moves it to 1020 (cash-only correction)
  gl('2026-08-04', 150940, 'Closing payoff: check 104701 applied to seller account', 'JE-2026-00707', { source_module: 'payment_intake' }),
  gl('2026-08-04', -150940, 'Correct JE-2026-00707: closing payoff check #104701 held in Undeposited Funds', 'JE-2026-00784', { source_reference: KAT('cg-707') }),
  // Waterview: duplicate auto-draft posted from the email, reversed by Kat's run
  gl('2026-08-09', -595200, 'Auto: Payment Success', 'JE-2026-00490', { source_reference: 'email:AAMk-1' }),
  gl('2026-08-09', 595200, 'Reverse JE-2026-00490 (Auto: Payment Success, $5,952.00): duplicate of the MUD invoice', 'JE-2026-00906', { source_reference: KAT('wv-490') }),
  // NOT a pair: a run entry citing an entry whose amount does not offset it
  gl('2026-08-15', 11923, 'Payment received', 'JE-2026-00234', { source_module: 'payment_intake' }),
  gl('2026-08-15', -10000, 'Correct JE-2026-00234: partial', 'JE-2026-00426', { source_reference: KAT('lopf-234') }),
  // NOT a pair: an ordinary (non-run) entry whose description happens to say "Reverse JE-..."
  gl('2026-08-20', -2500, 'Vendor check', 'JE-2026-00500', { source_module: 'ap' }),
  gl('2026-08-20', 2500, 'Reverse JE-2026-00500 typed by hand', 'JE-2026-00501', { source_module: 'manual' }),
];
const s8 = { id: 'imp8', statement_period_start: '2026-08-01', statement_period_end: '2026-08-31', beginning_balance_cents: 100000, ending_balance_cents: 100000 };
const r = reconcileAccountMonth({ account, period_start: '2026-08-01', period_end: '2026-08-31', opening, statements: [s8], bankTxns: [], glLines, otherBankTxns: [], homeownerPayments: [], settings });
const open = (ref) => (r.items || []).some((i) => i.ref === ref || i.reference === ref || (i.refs || []).includes(ref) || JSON.stringify(i).includes(`"${ref}"`));

console.log('run reversals pair off');
check('offsetsReferenceOf reads the run item\'s cited entry', offsetsReferenceOf({ source_reference: KAT('x'), description: 'Reverse JE-2026-00490 (Auto...)' }) === 'JE-2026-00490'
  && offsetsReferenceOf({ source_reference: KAT('y'), description: 'Correct JE-2026-00707: payoff' }) === 'JE-2026-00707');
check('only run postings are read that way', offsetsReferenceOf({ source_reference: null, description: 'Reverse JE-2026-00500' }) === null && offsetsReferenceOf({ source_reference: 'email:1', description: 'Reverse JE-2026-00500' }) === null);
check('CG +/-$1,509.40 (payoff and its run correction) is internal, not open', !open('JE-2026-00707') && !open('JE-2026-00784'), JSON.stringify(r.items));
check('Waterview duplicate auto-draft and its run reversal are internal, not open', !open('JE-2026-00490') && !open('JE-2026-00906'));
check('a run entry that does not exactly offset what it cites stays open for a person', open('JE-2026-00234') && open('JE-2026-00426'));
check('a hand-typed "Reverse JE-..." outside a run is not paired', open('JE-2026-00500') && open('JE-2026-00501'));
check('internal pairs count both run pairs', r.totals && r.totals.internal_pairs === 2, JSON.stringify(r.totals));

console.log(`\nbank rec run reversals: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
