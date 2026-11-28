#!/usr/bin/env node
// ============================================================================
// CONTROL (2026-11-28): recording a closing no longer posts money.
// Before: POST /api/home-sales/record-closing posted the seller payoff straight to the GL
// (Dr 1000 / Cr 1300) and the owner ledger with approver "home_sales": nobody approved it
// (JE-2026-00707, Canyon Gate, check 104701). Now the payoff is PREPARED as a Check Receipt
// matched to the SELLER tenure and posts only when it is recorded through Check Receipts.
// This test drives prepareClosingPayoff against an in-memory database and proves it writes a
// receipt and nothing else: no journal entry, no ledger row, no posting RPC.
// ============================================================================
const assert = require('assert');
const CR = require('../lib/payments/check_receipts');

let failed = 0;
const tests = [];
const check = (name, fn) => tests.push([name, fn]);

const COMM = 'c0000000-0000-0000-0000-000000000001';
const PROP = 'p0000000-0000-0000-0000-000000000001';
const SELLER = 't0000000-0000-0000-0000-00000000seller';
const OTHER = 't0000000-0000-0000-0000-000000000other';
const SALE = 's0000000-0000-0000-0000-000000000001';
const DOC = 'd0000000-0000-0000-0000-000000000001';

// Minimal PostgREST-shaped fake. Reads apply eq/in filters; range filters are ignored.
function fakeDb(seed = {}) {
  const tables = { ownership_tenures: [{ id: SELLER, property_id: PROP, community_id: COMM }, { id: OTHER, property_id: PROP, community_id: COMM }],
    homeowner_check_receipts: [], homeowner_check_receipt_allocations: [], homeowner_transactions: [], ar_payments: [], ...seed };
  const writes = []; const rpcs = [];
  let n = 0;
  function q(table) {
    const f = []; let op = 'select'; let payload = null;
    const api = {
      select() { return api; }, order() { return api; }, limit() { return api; }, gte() { return api; }, lte() { return api; }, neq() { return api; },
      eq(c, v) { f.push((r) => r[c] === v); return api; },
      in(c, vs) { f.push((r) => vs.includes(r[c])); return api; },
      is(c, v) { f.push((r) => (r[c] == null) === (v == null)); return api; },
      insert(row) { op = 'insert'; payload = row; return api; },
      update(row) { op = 'update'; payload = row; return api; },
      single() { return run(true); }, maybeSingle() { return run(true, true); },
      then(res, rej) { return run(false).then(res, rej); },
    };
    async function run(one, maybe) {
      const rows = tables[table] || (tables[table] = []);
      if (op === 'insert') { const r = { id: `rc-${++n}`, ...payload }; rows.push(r); writes.push({ table, op, row: r }); return { data: r, error: null }; }
      const hit = rows.filter((r) => f.every((p) => p(r)));
      if (op === 'update') { hit.forEach((r) => Object.assign(r, payload)); writes.push({ table, op, row: payload, count: hit.length }); return { data: one ? hit[0] || null : hit, error: one && !hit.length && !maybe ? { message: 'no rows' } : null }; }
      return { data: one ? hit[0] || null : hit, error: null };
    }
    return api;
  }
  return { from: q, rpc: async (name, args) => { rpcs.push({ name, args }); return { data: null, error: { message: 'no rpc in this test' } }; }, tables, writes, rpcs };
}

const PAYOFF = { check_number: '104701', amount_cents: 150940, check_date: '2026-07-20', payee: 'Canyon Gate at Cinco Ranch', memo: 'Current Balance Due' };
const args = (db, extra = {}) => ({ communityId: COMM, propertyId: PROP, sellerTenureId: SELLER, payoff: PAYOFF, documentId: DOC, saleId: SALE,
  proposalId: 'prop-1', titleCompany: 'InFocus Title, LLC', settlementDate: '2026-07-24', actor: 'Kat', gate: async () => {}, ...extra });

check('a payoff becomes ONE matched Check Receipt on the SELLER tenure, and nothing posts', async () => {
  const db = fakeDb();
  const r = await CR.prepareClosingPayoff(db, args(db));
  assert.strictEqual(r.status, 'prepared');
  assert.strictEqual(r.receipt_status, 'matched');
  const rc = db.tables.homeowner_check_receipts;
  assert.strictEqual(rc.length, 1);
  assert.strictEqual(rc[0].tenure_id, SELLER, 'seller tenure, never the buyer');
  assert.strictEqual(rc[0].amount_cents, 150940);
  assert.strictEqual(rc[0].homeowner_txn_id, undefined, 'no ledger row');
  assert.strictEqual(rc[0].journal_entry_id, undefined, 'no GL entry');
  const tablesWritten = [...new Set(db.writes.map((w) => w.table))];
  assert.deepStrictEqual(tablesWritten, ['homeowner_check_receipts'], 'only the receipt is written');
  assert.deepStrictEqual(db.rpcs, [], 'no posting RPC is called');
});

check('idempotent: preparing the same payoff twice is still one receipt', async () => {
  const db = fakeDb();
  const a = await CR.prepareClosingPayoff(db, args(db));
  const b = await CR.prepareClosingPayoff(db, args(db));
  assert.strictEqual(a.receipt_id, b.receipt_id);
  assert.strictEqual(db.tables.homeowner_check_receipts.length, 1);
});

check('the packet-intake receipt for the same check is reused (matched to the seller), not duplicated', async () => {
  const db = fakeDb({ homeowner_check_receipts: [{ id: 'pkt-1', community_id: COMM, status: 'scanned', front_sha256: CR.payoffKey({ documentId: DOC, saleId: SALE, checkNumber: '104701', amountCents: 150940 }),
    check_number: '104701', amount_cents: 150940, property_id: PROP, tenure_id: null, extracted: { source: 'closing_packet' } }] });
  const r = await CR.prepareClosingPayoff(db, args(db));
  assert.strictEqual(r.receipt_id, 'pkt-1');
  assert.strictEqual(db.tables.homeowner_check_receipts.length, 1);
  assert.strictEqual(db.tables.homeowner_check_receipts[0].tenure_id, SELLER);
  assert.strictEqual(db.tables.homeowner_check_receipts[0].status, 'matched');
});

check('a check already recorded in Check Receipts is reported, never posted again', async () => {
  const db = fakeDb({ homeowner_check_receipts: [{ id: 'done-1', community_id: COMM, status: 'recorded', check_number: '104701', amount_cents: 150940, tenure_id: SELLER, front_sha256: 'x' }] });
  const r = await CR.prepareClosingPayoff(db, args(db));
  assert.strictEqual(r.status, 'already_recorded');
  assert.strictEqual(db.writes.length, 0);
});

check('a check matched to a different account is refused', async () => {
  const db = fakeDb({ homeowner_check_receipts: [{ id: 'm-1', community_id: COMM, status: 'matched', check_number: '104701', amount_cents: 150940, tenure_id: OTHER, front_sha256: 'y' }] });
  await assert.rejects(() => CR.prepareClosingPayoff(db, args(db)), /different account/);
  assert.strictEqual(db.writes.length, 0);
});

check('a payoff already on the owner ledger is held for a person (possible duplicate), still not posted', async () => {
  const db = fakeDb({ homeowner_transactions: [{ id: 'tx-1', community_id: COMM, property_id: PROP, amount_cents: -150940, transaction_date: '2026-07-20',
    description: 'Closing payoff: check 104701', raw_row_jsonb: { source: 'closing_payoff' }, 'transaction_upload_batches.status': 'committed' }] });
  const r = await CR.prepareClosingPayoff(db, args(db));
  assert.ok(r.duplicate_findings.some((d) => d.kind === 'ledger_payment' && d.severity === 'possible'), 'flags the earlier ledger payment');
  assert.deepStrictEqual([...new Set(db.writes.map((w) => w.table))], ['homeowner_check_receipts']);
});

check('the seller tenure must be on this property', async () => {
  const db = fakeDb();
  await assert.rejects(() => CR.prepareClosingPayoff(db, args(db, { sellerTenureId: 'nope' })), /not on this property/);
});

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); console.log('PASS  ' + name); } catch (e) { failed++; console.log('FAIL  ' + name + '\n      ' + e.message); }
  }
  console.log(failed ? `\n${failed} failure(s)` : '\nall passed');
  process.exitCode = failed ? 1 : 0;
})();
