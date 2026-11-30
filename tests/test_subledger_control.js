// tests/test_subledger_control.js — the owner-level rules shared by the engine (gl_post_entry mirrors them),
// the close controls and Kat's integrity check (lib/accounting/subledger_control). Offline.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost'; process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const SC = require('../lib/accounting/subledger_control');
const P = require('../lib/accounting/posting');
let pass = 0, fail = 0;
const check = (n, c, x = '') => { if (c) { pass++; console.log('  ok  ', n); } else { fail++; console.log('  FAIL', n, x); } };

const c = (o) => SC.classify(o);
check('receipt beyond the receivable: the rest is prepaid', JSON.stringify(c({ amount_cents: -15000, due_cents: 10000, posting_date: '2026-09-05' })) === JSON.stringify({ receivable_cents: -10000, prepaid_cents: -5000 }));
check('receipt by an owner already in credit: all prepaid', c({ amount_cents: -5000, due_cents: -200, posting_date: '2026-09-05' }).prepaid_cents === -5000);
check('charge due for an owner in credit: prepaid applied first', JSON.stringify(c({ amount_cents: 10000, due_cents: -5000, posting_date: '2026-10-01' })) === JSON.stringify({ receivable_cents: 5000, prepaid_cents: 5000 }));
check('charge not yet due: receivable until its due date', c({ amount_cents: 14250, due_cents: -20000, due_date: '2027-01-01', posting_date: '2026-11-15' }).prepaid_cents === 0);
check('refund of a credit draws prepaid down', c({ amount_cents: 3000, due_cents: -3000, posting_date: '2026-09-20' }).prepaid_cents === 3000);

const reg = { receivable: 'a', prepaid: 'b', former_receivable: 'c', former_payable: 'd' };
const rows = [{ transaction_date: '2026-07-31', amount_cents: 10000 }, { transaction_date: '2026-08-05', amount_cents: -15000 }, { transaction_date: '2026-12-01', amount_cents: 14250, due_date: '2027-01-01' }];
const t = SC.ownerTargets(rows, { end_date: null }, '2026-08-31', reg);
check('owner targets: credit balance is prepaid (negative), nothing receivable', t.targets.prepaid === -5000 && !t.targets.receivable);
const tf = SC.ownerTargets(rows, { end_date: '2026-08-10' }, '2026-08-31', reg);
check('ended tenure: the credit sits in the former-owner payable', tf.targets.former_payable === -5000 && tf.former);
const tn = SC.ownerTargets([{ transaction_date: '2026-11-15', amount_cents: 14250, due_date: '2027-01-01' }, { transaction_date: '2026-11-01', amount_cents: -20000 }], { end_date: null }, '2026-11-30', reg);
check('billed, not due: receivable and prepaid both shown (not netted)', tn.targets.receivable === 14250 && tn.targets.prepaid === -20000);
check('no tenure record (a prior owner the conversion carried): former position', SC.positionsFor(null, '2026-07-31', reg).former === true);

const mv = SC.classificationMoves({ prepaid: -5000 }, { receivable: -5000 });
check('an owner credit sitting in receivable: one move Dr receivable / Cr prepaid', mv.moves.length === 1 && mv.moves[0].debit_position === 'receivable' && mv.moves[0].credit_position === 'prepaid' && mv.moves[0].amount_cents === 5000 && mv.owner_difference_cents === 0);
const od = SC.classificationMoves({ receivable: 10000 }, { receivable: 7000 });
check('owner detail that does not equal the owner balance is reported, never moved', od.moves.length === 0 && od.owner_difference_cents === 3000);

const x = P.ownerLinesToItems({ lines: [{ account_id: 'ar', debit_cents: 0, credit_cents: 500, property_id: 'p', owner: { charge_category: 'payment', homeowner_transaction_id: 'h' } }, { account_id: 'cash', debit_cents: 500, credit_cents: 0 }] });
check('a receivable line tagged with its owner becomes an owner item (signed), never a journal line', x.lines.length === 1 && x.owner_items.length === 1 && x.owner_items[0].amount_cents === -500 && x.owner_items[0].homeowner_transaction_id === 'h');

check('a payout-sourced receipt identity defaults to its payout-contents line', P.receiptIdentity({ payout_id: 'po1' }).source_reference === 'vantaca_payout:po1' && P.receiptIdentity({ payout_id: 'po1' }).source_system === 'vantaca'
  && P.receiptIdentity({ source_system: 'check', source_reference: 'x' }).source_reference === 'x');
const MR = require('fs').readFileSync(require.resolve('../lib/accounting/monthly_runs'), 'utf8');
check('refresh of a bank reconciliation prepares the follow-up run (never hands back the posted run)', /follow_up: FOLLOW_UP\.has\(run\.process\)/.test(MR));
const J = require('../lib/accounting/journal_entry_runs');
const facts = { community_id: 'c', cutover_date: '2026-08-01', accounts: { 2400: { id: 'pp', is_active: true }, 1000: { id: 'cash', is_active: true } }, posted_refs: new Set(), control: { pp: 'prepaid' }, controlInstalled: false };
const pre = J.buildProposals(facts, [{ id: 'x', posting_date: '2026-11-28', description: 'move prepaid', evidence: { basis: 'an AI-prepared manual entry' }, lines: [{ account_number: '2400', debit_cents: 100 }, { account_number: '1000', credit_cents: 100 }] }]);
check('before migration 599 a Kat entry with a direct 2400 line is refused at preparation (derived control accounts)', pre.exceptions.length === 1 && /control account/.test(pre.exceptions[0].text));
const fs = require('fs');
const jr = fs.readFileSync(require.resolve('../lib/accounting/journal_entry_runs'), 'utf8');
check('Kat runs refuse a direct control-account line, with the redirect, before anything posts', /is a control account supported by the homeowner subsidiary ledger; no direct journal entry is permitted \(standing authority does not override this\)/.test(jr));
const sql = fs.readFileSync(require.resolve('../migrations/599_subledger_control_accounts.sql'), 'utf8');
check('the engine mirrors the rules (receivable first; prepaid applied when due; not-yet-due stays receivable)', /part_rec := -least\(-amt, greatest\(0, due\)\)/.test(sql) && /part_pre := least\(amt, greatest\(0, -due\)\)/.test(sql) && /IF d > pdate THEN part_pre := 0/.test(sql));

// Accrued / prepaid expense control lines (migration 609) are not AP lines: a manual entry naming its
// recognition schedule or accrual item passes the pre-check; one naming neither is refused with the right ledger.
{
  const E = P.expenseControlLineError;
  check('manual prepaid line naming its schedule passes', E('prepaid_expense', { prepaid: { schedule_id: 's1', kind: 'prepaid_recognition' } }, true, '1410') === null);
  const e1 = E('prepaid_expense', { ap_invoice_id: 'inv' }, true, '1410');
  check('manual prepaid line without a schedule is refused, naming the prepaid ledger', !!e1 && e1.code === 'control_account' && /prepaid-expense subsidiary ledger/.test(e1.message) && !/AP subsidiary/.test(e1.message));
  check('manual accrual line naming its item passes', E('accrual', { accrual: { item_id: 'i1', kind: 'accrual_adjustment' } }, true, '2100') === null);
  const e2 = E('accrual', {}, true, '2100');
  check('manual accrual line without an item is refused, naming the accrual ledger', !!e2 && /accrued-expense subsidiary ledger/.test(e2.message));
  check('module postings are left to the engine', E('prepaid_expense', {}, false, '1410') === null);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
