#!/usr/bin/env node
// tests/test_cutoff_2420_receipts.js  (Ed 2026-12-04)
// A payout Kat posted straight to unidentified receipts (2420) by journal entry explains its deposit in the balance
// cutoff check; a voided or reversed one does not, and a debit to 2420 is not a receipt. No database.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const assert = require('assert');
const P = require('../lib/accounting/payment_intake_check');

function fakeDb(tables) {
  return { from(table) {
    const f = [];
    const q = { select() { return q; }, eq(c, v) { f.push((r) => r[c] === v); return q; }, neq(c, v) { f.push((r) => r[c] !== v); return q; },
      is(c, v) { f.push((r) => (r[c] ?? null) === v); return q; }, gte(c, v) { f.push((r) => String(r[c]) >= v); return q; }, lte(c, v) { f.push((r) => String(r[c]) <= v); return q; },
      in(c, vs) { f.push((r) => vs.includes(r[c])); return q; }, limit() { return q; },
      then(a, b) { return Promise.resolve({ data: (tables[table] || []).filter((r) => f.every((g) => g(r))), error: null }).then(a, b); } };
    return q;
  } };
}
const C = 'c1';
const db = fakeDb({
  chart_of_accounts: [{ id: 'a2420', community_id: C, account_number: '2420' }],
  journal_entries: [
    { id: 'j1', community_id: C, status: 'posted', voided_at: null, posting_date: '2026-11-24', description: 'Unidentified receipt: Vantaca Pay payout ST-1, $1,356.30' },
    { id: 'j2', community_id: C, status: 'posted', voided_at: null, posting_date: '2026-11-25', description: 'Unidentified receipt: reversed later' },
    { id: 'j3', community_id: C, status: 'posted', voided_at: null, posting_date: '2026-11-26', description: 'reversal of j2', reverses_je_id: 'j2' },
    { id: 'j4', community_id: C, status: 'voided', voided_at: '2026-11-27', posting_date: '2026-11-25', description: 'voided' },
    { id: 'j5', community_id: C, status: 'posted', voided_at: null, posting_date: '2026-11-25', description: 'applied out of 2420' },
  ],
  journal_entry_lines: [
    { id: 'l1', journal_entry_id: 'j1', account_id: 'a2420', credit_cents: 135630, debit_cents: 0 },
    { id: 'l2', journal_entry_id: 'j2', account_id: 'a2420', credit_cents: 15019, debit_cents: 0 },
    { id: 'l4', journal_entry_id: 'j4', account_id: 'a2420', credit_cents: 999, debit_cents: 0 },
    { id: 'l5', journal_entry_id: 'j5', account_id: 'a2420', credit_cents: 0, debit_cents: 500 },
  ],
});

(async () => {
  const r = await P.unidentifiedJournalReceipts(db, { community_id: C, from: '2026-10-01', to: '2026-12-02' });
  assert.deepStrictEqual(r.map((x) => x.id), ['je2420:l1'], 'only the posted, unreversed 2420 credit counts');
  assert.strictEqual(r[0].amount_cents, 135630);
  const items = P.depositItems({ cutoff_date: '2026-12-02', lines: [{ id: 'b1', posting_date: '2026-11-24', amount_cents: 135630, description: 'VANTACA PAY PAYOUT' }], payouts: [], receipts: r });
  assert.deepStrictEqual(items, [], 'the payout posted to 2420 is explained');
  const none = P.depositItems({ cutoff_date: '2026-12-02', lines: [{ id: 'b1', posting_date: '2026-11-24', amount_cents: 135630, description: 'VANTACA PAY PAYOUT' }], payouts: [], receipts: [] });
  assert.strictEqual(none.length, 1, 'without it the payout is still open');
  console.log('test_cutoff_2420_receipts: ok');
})().catch((e) => { console.error(e); process.exit(1); });
