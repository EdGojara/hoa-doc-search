// tests/test_bank_rec_opening_links.js — a posted correcting book line explicitly linked to the opening
// reconciling item it closes (bank_rec_opening_item_links, migration 606) pairs with it as internal
// before matching, only when opposite and equal (2026-11-29). Offline.
// Shape: an operating account at a 7/31 cutover whose opening position carries an artificial $25.00
// opening difference (with its opening exception) and two $5.00 processor fees carried as checks; an
// 8/01 adjustment posts Dr cash 25.00 + 5.00 + 5.00 to close them.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost'; process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const B = require('../lib/banking/monthly_rec');
const R = require('../lib/banking/rec_records');
let pass = 0, fail = 0;
const check = (name, ok, info) => { if (ok) { pass++; console.log('  ok   ' + name); } else { fail++; console.log('  FAIL ' + name + (info ? ' :: ' + info : '')); } };

const opening = { source: 'Synthetic 7/31 bank reconciliation (test fixture)', as_of_date: '2026-07-31', bank_balance_cents: 1000000,
  opening_exceptions: [{ code: 'rec_book_vs_gl', text: 'Opening book exceeds GL by $25.00; cause not established', status: 'unresolved', amount_cents: 2500 }],
  outstanding_checks: [{ check_number: 'OPENING-DIFF-25', payee: 'UNRESOLVED opening difference', issue_date: '2026-07-31', amount_cents: 2500 },
    { check_number: '3162', payee: 'Processor fee (failed payment)', issue_date: '2026-04-10', amount_cents: 500 }, { check_number: '3162', payee: 'Processor fee (failed payment)', issue_date: '2026-05-11', amount_cents: 500 }],
  deposits_in_transit: [] };
// book at the cutover = bank - real outstanding checks (the artificial item is not a check): 1,000,000 - 1,000 (the two fees) - 2,500
const openGl = { id: 'g0', je_id: 'j0', reference: 'OPEN', posting_date: '2026-07-31', amount_cents: 1000000 - 1000 - 2500, memo: 'Opening', description: 'Opening', source_module: 'opening_entry' };
const adj = (id, cents, memo) => ({ id, je_id: 'jadj', reference: 'JE-2026-01035', posting_date: '2026-08-01', amount_cents: cents, memo, description: 'Prior-period adjustment: conversion differences', source_module: 'manual' });
const lines = [adj('L25', 2500, 'Opening difference'), adj('L5a', 500, 'Processor fee carried as check #3162 (4/10)'), adj('L5b', 500, 'Processor fee carried as check #3162 (5/11)')];
const links = [
  { id: 'k1', opening_item_key: 'opening:25:-2500:2026-07-31', journal_entry_line_id: 'L25', resolves_opening_exception: 'rec_book_vs_gl', actor_name: 'Kat', reason: 'closed by the authorized adjustment' },
  { id: 'k2', opening_item_key: 'opening:3162:-500:2026-04-10', journal_entry_line_id: 'L5a', actor_name: 'Kat', reason: 'fee, not a check' },
  { id: 'k3', opening_item_key: 'opening:3162:-500:2026-05-11', journal_entry_line_id: 'L5b', actor_name: 'Kat', reason: 'fee, not a check' },
];
const run = ({ glLines = lines, openingLinks = links, op = opening } = {}) => B.reconcileAccountMonth({ account: { id: 'opr', label: 'Operating', gl_account_number: '1000' }, period_start: '2026-08-01', period_end: '2026-08-31', opening: op,
  statements: [{ id: 'imp8', statement_period_start: '2026-08-01', statement_period_end: '2026-08-31', beginning_balance_cents: 1000000, ending_balance_cents: 1000000 }],
  bankTxns: [], glLines: [openGl, ...glLines], otherBankTxns: [], homeownerPayments: [], settings: {}, codings: [], openingLinks, prior: null });

console.log('without the links: the lines read as deposits in transit and the opening items stay');
{
  const r = run({ openingLinks: [] });
  check('the $25.00 stays unresolved', r.totals.unresolved_difference_cents === 2500 && r.status !== 'reconciled', JSON.stringify(r.totals));
  check('the three lines are deposits in transit', r.items.filter((i) => i.category === 'deposit_in_transit' && i.gl_ref === 'JE-2026-01035').length === 3);
  check('the opening exception is still open', r.exceptions.some((e) => e.code === 'opening_unsupported'));
}

console.log('with the links: each line closes its opening item');
{
  const r = run();
  check('the month reconciles: $0.00 difference and $0.00 unresolved', r.status === 'reconciled' && r.totals.difference_cents === 0 && r.totals.unresolved_difference_cents === 0, JSON.stringify({ s: r.status, t: r.totals, x: r.exceptions.filter((e) => e.severity !== 'info') }));
  check('no open items: nothing outstanding, in transit or to correct', !r.items.some((i) => ['outstanding_check', 'deposit_in_transit', 'gl_only', 'bank_only'].includes(i.category)), JSON.stringify(r.items));
  check('three pairs are reported, each naming its line and item', r.opening_pairs.length === 3 && r.opening_pairs.every((p) => p.gl_ref === 'JE-2026-01035' && /^opening:/.test(p.opening_item_key)));
  check('the opening exception the link names is resolved', !r.exceptions.some((e) => e.code === 'opening_unsupported'));
  check('each pair is in the report (info) with who linked it', r.exceptions.filter((e) => e.code === 'opening_item_corrected' && e.severity === 'info' && /linked by Kat/.test(e.text)).length === 3);
}

console.log('a closed opening item, and its link, carry into later months through the stored prior');
{
  const stored = (r) => ({ period_end: r.period_end, reconciled_balance_cents: r.totals.adjusted_bank_cents, difference_cents: r.totals.difference_cents, bank_ending_balance_cents: r.totals.bank_ending_cents,
    gl_ending_balance_cents: r.totals.gl_ending_cents, statement_period_end: r.statement.period_end, prepared_at: '2026-12-01T00:00:00Z',
    // as the table stores them (no item_key column)
    items: r.items.map(({ item_key, ...i }) => i) });
  const aug = run();
  const closed = aug.items.filter((i) => i.match_method === 'opening_item_link');
  check('August stores each closed opening item with its link (matched, opening_item_link)', closed.length === 3 && closed.every((i) => /closed by JE-2026-01035/.test(i.description) && /recorded link by Kat/.test(i.operator_notes)), JSON.stringify(closed));
  const month = (start, end, prior) => B.reconcileAccountMonth({ account: { id: 'opr', label: 'Operating', gl_account_number: '1000' }, period_start: start, period_end: end, opening,
    statements: [{ id: 'imp8', statement_period_start: '2026-08-01', statement_period_end: '2026-08-31', beginning_balance_cents: 1000000, ending_balance_cents: 1000000 },
      { id: 'imp9', statement_period_start: '2026-09-01', statement_period_end: '2026-09-30', beginning_balance_cents: 1000000, ending_balance_cents: 1000000 },
      { id: 'imp10', statement_period_start: '2026-10-01', statement_period_end: '2026-10-31', beginning_balance_cents: 1000000, ending_balance_cents: 1000000 }],
    bankTxns: [], glLines: [openGl, ...lines], otherBankTxns: [], homeownerPayments: [], settings: {}, codings: [], openingLinks: links, prior });
  const sep = month('2026-09-01', '2026-09-30', stored(aug));
  check('September: the opening exception August resolved stays resolved', !sep.exceptions.some((e) => e.code === 'opening_unsupported'), JSON.stringify(sep.exceptions.filter((e) => e.severity !== 'info')));
  check('September: reconciled, $0.00 unresolved, no open items', sep.status === 'reconciled' && sep.totals.unresolved_difference_cents === 0 && !sep.items.some((i) => i.category !== 'matched'), JSON.stringify({ s: sep.status, t: sep.totals, x: sep.exceptions.filter((e) => e.severity !== 'info') }));
  check('September carries the three closed items, naming the month they closed in', sep.items.filter((i) => i.match_method === 'opening_item_link' && /carried from 2026-08-31/.test(i.operator_notes)).length === 3);
  const oct = month('2026-10-01', '2026-10-31', stored(sep));
  check('October (carried from September): still resolved and reconciled', oct.status === 'reconciled' && !oct.exceptions.some((e) => e.code === 'opening_unsupported') && oct.items.filter((i) => i.match_method === 'opening_item_link').length === 3, JSON.stringify(oct.exceptions.filter((e) => e.severity !== 'info')));
  const noRow = stored(aug); noRow.items = noRow.items.filter((i) => i.match_method !== 'opening_item_link');
  const sep2 = month('2026-09-01', '2026-09-30', noRow);
  check('a stored month without the closed-item rows (stored before this change) still raises the exception: store August again', sep2.exceptions.some((e) => e.code === 'opening_unsupported'));
}

console.log('only when opposite and equal; never on amount alone');
{
  const wrong = run({ glLines: [adj('L25', 2400, 'Opening difference'), lines[1], lines[2]] });
  check('a linked line that does not offset its item does not pair (both stay)', wrong.opening_pairs.length === 2 && wrong.exceptions.some((e) => e.code === 'opening_link_not_offsetting') && wrong.status !== 'reconciled');
  check('...and the exception its link named is raised again', wrong.exceptions.some((e) => e.code === 'opening_unsupported'));
  const none = run({ openingLinks: [links[1]] });
  check('an equal and opposite line with NO link does not pair', none.opening_pairs.length === 1 && none.items.filter((i) => i.category === 'deposit_in_transit').length === 2);
  const sameAmt = run({ openingLinks: [{ ...links[1], journal_entry_line_id: 'L5b' }, { ...links[2], journal_entry_line_id: 'L5b' }] });
  check('one line closes one item (a second link to the same line does not pair)', sameAmt.opening_pairs.length === 1);
  const gone = run({ openingLinks: [{ ...links[0], journal_entry_line_id: 'nope' }] });
  check('a link to a line that is not a book line here: the item stays, named', gone.opening_pairs.length === 0 && gone.exceptions.some((e) => e.code === 'opening_link_unpaired'));
}

console.log('recording the link (rec_records.openingItemLinkRow)');
{
  const ba = { id: 'opr', community_id: 'c', gl_account_number: '1000', opening_position: opening };
  const je = { id: 'jadj', community_id: 'c', status: 'posted', reference: 'JE-2026-01035' };
  const line = { id: 'L25', journal_entry_id: 'jadj', debit_cents: 2500, credit_cents: 0, account_number: '1000' };
  const base = { community_id: 'c', bank_account: ba, je, line, opening_item_key: 'opening:25:-2500:2026-07-31', actor_name: 'Kat', reason: 'closed by the authorized adjustment', evidence: 'JE-2026-01035 line 1 and the authorization record', resolves_opening_exception: 'rec_book_vs_gl' };
  const row = R.openingItemLinkRow(base);
  check('a valid link: the row names item, line, amount (from the line), actor, reason, evidence', row.opening_amount_cents === -2500 && row.line_cash_cents === 2500 && row.journal_entry_line_id === 'L25' && row.opening_item_date === '2026-07-31' && row.resolves_opening_exception === 'rec_book_vs_gl');
  const refuse = (name, over, re) => { let e = null; try { R.openingItemLinkRow({ ...base, ...over }); } catch (x) { e = x; } check(name, e && e.code === 'invalid_input' && re.test(e.message), e && e.message); };
  refuse('refused: not opposite and equal', { line: { ...line, debit_cents: 2400 } }, /opposite and equal/);
  refuse('refused: a credit line on an outstanding check (same sign)', { line: { ...line, debit_cents: 0, credit_cents: 2500 } }, /opposite and equal/);
  refuse('refused: not on the cash account', { line: { ...line, account_number: '3050' } }, /cash account/);
  refuse('refused: an item the opening position does not have', { opening_item_key: 'opening:25:-2500:2026-07-30' }, /no item/);
  refuse('refused: a draft entry', { je: { ...je, status: 'draft' } }, /only a posted/);
  refuse('refused: another community\'s entry', { je: { ...je, community_id: 'x' } }, /this community/);
  refuse('refused: no evidence', { evidence: '' }, /evidence/);
  refuse('refused: no actor', { actor_name: ' ' }, /actor/);
  refuse('refused: an opening exception of another amount', { resolves_opening_exception: 'nope' }, /no exception/);
  refuse('refused: an investigation of another item', { investigation: { id: 'v', item_key: 'opening:3162:-500:2026-04-10' } }, /investigation/);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
