// Kat's bank reconciliation (lib/banking/monthly_rec): ProPay transfer grouping.
// A NewFirst iRemit "PROPAY TRANSFER" credit settles several owner eCheck / card receipts as one
// bank line. On the operating cash account, the line clears the unique set of uncleared owner online
// receipts dated the bank date (else within 4 days before) that sums to it exactly. Two different
// sets = no match (left for a person). All ids, accounts, addresses and amounts are invented.
const B = require('../lib/banking/monthly_rec');
let pass = 0, fail = 0;
const check = (name, ok, info) => { if (ok) { pass++; console.log('  ✓ ' + name); } else { fail++; console.log('  ✗ ' + name + (info ? ' :: ' + info : '')); } };

const opening = { source: 'Synthetic 7/31 bank reconciliation (test fixture)', as_of_date: '2026-07-31', bank_balance_cents: 1000000, outstanding_checks: [], deposits_in_transit: [] };
const openGl = { id: 'g0', je_id: 'j0', reference: 'OPEN', posting_date: '2026-07-31', amount_cents: 1000000, memo: 'Opening', description: 'Opening', source_module: 'opening_entry' };
const rcpt = (id, date, cents, kind = 'eCheck - Payment', acct = '20000' + id) => ({ id, je_id: 'je-' + id, reference: 'JE-' + id, posting_date: date, amount_cents: cents,
  memo: `Vantaca ${date}: ${kind}`, description: `Payment ${date}, 100 Test Lane (Vantaca account ${acct}): ${kind}`, source_module: 'manual' });
const line = (id, date, cents, desc = 'PROPAY TRANSFER XXXXX0001') => ({ id, bank_statement_import_id: 'imp8', posting_date: date, amount_cents: cents, description: desc, check_number: null, transaction_type: 'ach_in' });
const run = ({ glLines, bankTxns, gl_account_number = '1000', operatingAccount }) => {
  const end = opening.bank_balance_cents + bankTxns.reduce((s, t) => s + t.amount_cents, 0);
  return B.reconcileAccountMonth({ account: { id: 'opr', label: 'Operating 0001', gl_account_number }, period_start: '2026-08-01', period_end: '2026-08-31', opening,
    statements: [{ id: 'imp8', statement_period_start: '2026-08-01', statement_period_end: '2026-08-31', beginning_balance_cents: opening.bank_balance_cents, ending_balance_cents: end }],
    bankTxns, glLines: [openGl, ...glLines], otherBankTxns: [], homeownerPayments: [], settings: {}, codings: [], operatingAccount });
};
const on = (r, id) => r.items.filter((i) => i.category === 'matched' && i.bank_transaction_id === id);
const grouped = (r) => r.items.some((i) => i.match_method === 'propay_group');

console.log('one ProPay line = two owner receipts of the same date');
{
  const r = run({ glLines: [rcpt('a', '2026-08-18', 5000), rcpt('b', '2026-08-18', 5125)], bankTxns: [line('p1', '2026-08-18', 10125)] });
  const m = on(r, 'p1');
  check('both receipts clear the $101.25 line as a ProPay group (high confidence)', m.length === 2 && m.every((i) => i.match_method === 'propay_group' && i.match_confidence === 'high'), JSON.stringify(m));
  check('reconciled, nothing in transit', r.status === 'reconciled' && !r.items.some((i) => i.category === 'deposit_in_transit'), JSON.stringify(r.totals));
}

console.log('four receipts (beyond the 3-line combined pass), card and eCheck mixed');
{
  const gl = [rcpt('a', '2026-08-18', 5000), rcpt('b', '2026-08-18', 5125, 'Credit Card - Payment'), rcpt('c', '2026-08-18', 7300), rcpt('d', '2026-08-18', 15000)];
  const r = run({ glLines: gl, bankTxns: [line('p1', '2026-08-18', 32425)] });
  check('all four clear the one line', on(r, 'p1').length === 4 && on(r, 'p1').every((i) => i.match_method === 'propay_group'), JSON.stringify(r.items));
}

console.log('within the tolerance window when nothing sums on the bank date');
{
  const r = run({ glLines: [rcpt('a', '2026-08-15', 5000), rcpt('b', '2026-08-16', 5125)], bankTxns: [line('p1', '2026-08-18', 10125)] });
  check('receipts 2-3 days before clear', on(r, 'p1').length === 2 && on(r, 'p1').every((i) => i.match_method === 'propay_group'), JSON.stringify(r.items));
  const r2 = run({ glLines: [rcpt('a', '2026-08-10', 5000), rcpt('b', '2026-08-11', 5125)], bankTxns: [line('p1', '2026-08-18', 10125)] });
  check('receipts a week before are not grouped', !grouped(r2), JSON.stringify(r2.items));
  const r3 = run({ glLines: [rcpt('a', '2026-08-19', 5000), rcpt('b', '2026-08-19', 5125)], bankTxns: [line('p1', '2026-08-18', 10125)] });
  check('receipts dated after the bank line are not grouped', !grouped(r3), JSON.stringify(r3.items));
}

console.log('ambiguity is refused');
{
  // $50.00 + $51.25 can be either of two $50.00 receipts: two different sets
  const r = run({ glLines: [rcpt('a', '2026-08-18', 5000), rcpt('b', '2026-08-18', 5000), rcpt('c', '2026-08-18', 5125)], bankTxns: [line('p1', '2026-08-18', 10125)] });
  check('two sets sum to the line: not grouped', !grouped(r), JSON.stringify(r.items));
  // a single receipt of the full amount and a pair: no group (the one-to-one pass decides)
  const r2 = run({ glLines: [rcpt('a', '2026-08-18', 10125), rcpt('b', '2026-08-18', 5000), rcpt('c', '2026-08-18', 5125)], bankTxns: [line('p1', '2026-08-18', 10125)] });
  check('single receipt vs a pair: no ProPay group', !grouped(r2), JSON.stringify(r2.items));
  // same-date ambiguity does not fall through to the wider window
  const r3 = run({ glLines: [rcpt('a', '2026-08-18', 5000), rcpt('b', '2026-08-18', 5000), rcpt('c', '2026-08-18', 5125), rcpt('d', '2026-08-16', 5125)], bankTxns: [line('p1', '2026-08-18', 10125)] });
  check('same-date ambiguity is not resolved by widening the window', !grouped(r3), JSON.stringify(r3.items));
}

console.log('only owner online receipts, never reused, operating cash only');
{
  const chk = { ...rcpt('c', '2026-08-18', 5125), memo: 'Vantaca 2026-08-18: Lockbox Check - Payment', description: 'Owner check #1234 (Vantaca account 2000099)' };
  const vp = rcpt('v', '2026-08-18', 5125, 'Credit Card (VP) 0101 - Recurring Payment');
  const r = run({ glLines: [rcpt('a', '2026-08-18', 5000), chk, vp], bankTxns: [line('p1', '2026-08-18', 10125)] });
  check('a check receipt and a Vantaca Pay receipt are not ProPay receipts', !grouped(r), JSON.stringify(r.items));
  const r2 = run({ glLines: [rcpt('a', '2026-08-18', 5000), rcpt('b', '2026-08-18', 5125)], bankTxns: [line('p1', '2026-08-18', 10125), line('p2', '2026-08-18', 10125, 'PROPAY TRANSFER XXXXX0002')] });
  check('a receipt already matched is never reused by a second line', on(r2, 'p1').length === 2 && on(r2, 'p2').length === 0, JSON.stringify(r2.items));
  const r3 = run({ glLines: [rcpt('a', '2026-08-18', 5000), rcpt('b', '2026-08-18', 5125)], bankTxns: [line('p1', '2026-08-18', 10125)], gl_account_number: '1010' });
  check('not grouped on a non-operating account', !grouped(r3), JSON.stringify(r3.items));
  const r4 = run({ glLines: [rcpt('a', '2026-08-18', 5000), rcpt('b', '2026-08-18', 5125)], bankTxns: [line('p1', '2026-08-18', 10125)], gl_account_number: '1005', operatingAccount: '1005' });
  check('grouped on the community operating_cash role account', on(r4, 'p1').length === 2 && on(r4, 'p1').every((i) => i.match_method === 'propay_group'), JSON.stringify(r4.items));
  const r5 = run({ glLines: [rcpt('a', '2026-08-18', 5000), rcpt('b', '2026-08-18', 5125)], bankTxns: [line('p1', '2026-08-18', 10125, 'REMOTE DEPOSIT')] });
  check('a non-ProPay line is not ProPay-grouped', !grouped(r5));
}

console.log('the search is bounded');
{
  const gl = Array.from({ length: 31 }, (_, i) => rcpt('z' + i, '2026-08-18', 1000 + i));
  const r = run({ glLines: gl, bankTxns: [line('p1', '2026-08-18', 2001)] });
  check('a pool over the cap is left for a person', !grouped(r));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
