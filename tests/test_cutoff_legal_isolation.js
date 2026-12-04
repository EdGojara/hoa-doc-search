// Ed 2026-12-03: "Isolate individual bankruptcy and legal exceptions rather than holding the entire association."
'use strict';
const assert = require('assert');
const BC = require('../lib/accounting/balance_cutoff');

const ch13 = { id: 'r-1', status: 'exception', property_id: 'p-1', check_number: '6007012', received_date: '2026-11-25',
  exception_reason: 'Bankruptcy review: Chapter 13 trustee payment on an account in bankruptcy.' };
const atty = { id: 'r-2', status: 'exception', property_id: 'p-2', check_number: '9', received_date: '2026-11-20', exception_reason: 'Account is with the attorney; legal hold.' };
const amount = { id: 'r-3', status: 'exception', property_id: 'p-3', check_number: '132', received_date: '2026-11-20', exception_reason: 'The numeric and written amounts disagree.' };
const noLot = { id: 'r-4', status: 'exception', property_id: null, check_number: '7', received_date: '2026-11-20', exception_reason: 'Chapter 13 trustee payment; lot unknown.' };
const matched = { id: 'r-5', status: 'matched', property_id: 'p-5', check_number: '12929', received_date: '2026-11-30', exception_reason: null };

// bankruptcy and legal exceptions on a known lot are held on that account only
let ev = BC.evaluate({ cutoff_date: '2026-12-03', runs: [], openReceipts: [ch13, atty], latestReceipt: '2026-11-30' });
assert.strictEqual(ev.state, 'confirmed');
assert.deepStrictEqual(ev.isolated_accounts.map((x) => x.receipt_id), ['r-1', 'r-2']);
assert.strictEqual(ev.open_items.length, 0);

// every other open receipt still holds the cutoff (a data problem, an unknown lot, an unrecorded match)
for (const r of [amount, noLot, matched]) {
  ev = BC.evaluate({ cutoff_date: '2026-12-03', runs: [], openReceipts: [ch13, r], latestReceipt: '2026-11-30' });
  assert.strictEqual(ev.state, 'not_ready', r.id);
  assert.deepStrictEqual(ev.open_items.map((x) => x.receipt_id), [r.id]);
}
assert.strictEqual(BC.isLegalIsolated({ ...ch13, status: 'matched' }), false, 'only receipts held in exception');
console.log('test_cutoff_legal_isolation: ok');
