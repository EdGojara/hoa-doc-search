#!/usr/bin/env node
// Kat's Check Receipts lookup by check number (find_check_receipt) and check_prior_posting by receipt id or check
// number (Ed 2026-12-03, lib/team/work_tools). Synthetic data only: no production records, names, accounts or amounts.
// No network: the database is a small in-memory fake.
const assert = require('assert');
const W = require('../lib/team/work_tools');
const L = require('../lib/lookups');

const C = '00000000-0000-4000-8000-0000000000c1';
const C2 = '00000000-0000-4000-8000-0000000000c2';
const P = '00000000-0000-4000-8000-0000000000a1';
const P2 = '00000000-0000-4000-8000-0000000000a2';
const R1 = '00000000-0000-4000-8000-0000000000b1';
const R2 = '00000000-0000-4000-8000-0000000000b2';
const R3 = '00000000-0000-4000-8000-0000000000b3';
const R4 = '00000000-0000-4000-8000-0000000000b4';

function fakeDb(tables) {
  const from = (table) => {
    const st = { f: [], lim: null };
    const ok = (r) => st.f.every(([k, op, v]) => {
      const x = r[k];
      if (op === 'eq') return x === v; if (op === 'neq') return x !== v; if (op === 'in') return v.includes(x);
      if (op === 'gte') return String(x) >= String(v); if (op === 'lte') return String(x) <= String(v); return true;
    });
    const exec = (one) => { let rows = (tables[table] || []).filter(ok); if (st.lim != null) rows = rows.slice(0, st.lim); return { data: one ? rows[0] || null : rows, error: null }; };
    const q = {
      select() { return q; }, order() { return q; }, limit(n) { st.lim = n; return q; },
      eq(k, v) { if (!k.includes('.')) st.f.push([k, 'eq', v]); return q; }, neq(k, v) { st.f.push([k, 'neq', v]); return q; }, in(k, v) { st.f.push([k, 'in', v]); return q; },
      gte(k, v) { st.f.push([k, 'gte', v]); return q; }, lte(k, v) { st.f.push([k, 'lte', v]); return q; },
      single() { return Promise.resolve(exec(true)); }, maybeSingle() { return Promise.resolve(exec(true)); },
      then(res, rej) { return Promise.resolve(exec(false)).then(res, rej); },
    };
    return q;
  };
  return { from };
}

function world() {
  const tables = {
    communities: [{ id: C, name: 'Example Creek' }, { id: C2, name: 'Sample Ridge' }],
    properties: [
      { id: P, street_address: '100 Example Creek Ln', unit: null, community_id: C, trusted_account_number: '9900000001', vantaca_account_id: null, communities: { name: 'Example Creek' } },
      { id: P2, street_address: '200 Example Creek Ln', unit: null, community_id: C, trusted_account_number: '9900000002', vantaca_account_id: null, communities: { name: 'Example Creek' } },
    ],
    homeowner_check_receipts: [
      // an exception: matched lot plus a weaker candidate
      { id: R1, community_id: C, status: 'exception', exception_reason: 'Payer is a third party; confirm the application', check_number: '7001001', amount_cents: 12345, check_date: '2026-10-31', received_date: '2026-11-02',
        payer_name: 'Sample Trustee', property_id: P, match_confidence: 'medium', duplicate_findings: [],
        match_candidates: [{ property_id: P, confidence: 'medium', evidence: [{ detail: 'Property address written on the check' }] }, { property_id: P2, confidence: 'low', evidence: [{ detail: 'Payer last name' }] }], created_at: '2026-11-02T10:00:00Z' },
      // matched, not posted
      { id: R2, community_id: C, status: 'matched', exception_reason: null, check_number: '12929', amount_cents: 40000, check_date: '2026-11-20', received_date: '2026-11-21', payer_name: 'Pat Example',
        property_id: P2, match_confidence: 'high', match_candidates: [], duplicate_findings: [], created_at: '2026-11-21T10:00:00Z' },
      // the same check number in another association: never returned for Example Creek
      { id: R3, community_id: C2, status: 'matched', check_number: '7001001', amount_cents: 999, property_id: null, match_candidates: [], created_at: '2026-11-03T10:00:00Z' },
      // not matched to any lot
      { id: R4, community_id: C, status: 'exception', exception_reason: 'No owner account matched', check_number: '5550001', amount_cents: 5000, property_id: null,
        match_candidates: [{ property_id: P2, confidence: 'low', evidence: [] }], created_at: '2026-11-04T10:00:00Z' },
    ],
    homeowner_transactions: [], ar_payments: [],
  };
  const db = fakeDb(tables);
  L._setClientForTests(db);
  const principal = { kind: 'staff', capabilities: new Set(['homeowner_search']), communities: 'all' };
  return { tables, ctx: { supabase: db, principal, persona: 'kat', asker: { email: 'staffer@bedrocktx.com' }, dryRun: false, deps: {} } };
}
const run = (name, ctx, input) => W.runWorkTool(name, ctx, input);

const tests = [
  ['find_check_receipt by check number: status, amount, payer, exception reason, lot identities', async () => {
    const { ctx } = world();
    const r = await run('find_check_receipt', ctx, { community: 'Example Creek', check_number: '#7001001' });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.count, 1, 'the same number in another association is not returned');
    const x = r.receipts[0];
    assert.strictEqual(x.receipt_id, R1); assert.strictEqual(x.status, 'exception'); assert.strictEqual(x.amount, 123.45);
    assert.strictEqual(x.payer, 'Sample Trustee'); assert.match(x.exception_reason, /third party/);
    assert.strictEqual(x.matched_lot.property_id, P); assert.strictEqual(x.matched_lot.account_number, '9900000001'); assert.strictEqual(x.matched_lot.community_id, C);
    assert.strictEqual(x.candidates.length, 2); assert.strictEqual(x.candidates[1].account_number, '9900000002'); assert.strictEqual(x.candidates[1].confidence, 'low');
    assert.deepStrictEqual(r.records.receipt_ids, [R1]);
  }],
  ['find_check_receipt matches a number given with leading zeros, and by receipt id', async () => {
    const { ctx } = world();
    const a = await run('find_check_receipt', ctx, { community: 'Example Creek', check_number: '12929' });
    assert.strictEqual(a.count, 1);
    const b = await run('find_check_receipt', ctx, { community: 'Example Creek', check_number: '012929' });
    assert.strictEqual(b.count, 1); assert.strictEqual(b.receipts[0].status, 'matched');
    const c = await run('find_check_receipt', ctx, { receipt_id: R2 });
    assert.strictEqual(c.ok, true); assert.strictEqual(c.community, 'Example Creek'); assert.strictEqual(c.receipts[0].receipt_id, R2);
  }],
  ['find_check_receipt input errors are input errors, not tool failures', async () => {
    const { ctx } = world();
    assert.strictEqual((await run('find_check_receipt', ctx, { community: 'Example Creek' })).error, 'check_number_or_receipt_id_required');
    assert.strictEqual((await run('find_check_receipt', ctx, { receipt_id: 'placeholder' })).error, 'receipt_id_invalid');
    assert.strictEqual((await run('find_check_receipt', ctx, { check_number: '1' , community: 'Nowhere Lake' })).error, 'community_not_found_or_outside_access');
    const none = await run('find_check_receipt', ctx, { community: 'Example Creek', check_number: '424242' });
    assert.strictEqual(none.ok, true); assert.strictEqual(none.count, 0);
    const wrong = await run('find_check_receipt', ctx, { community: 'Sample Ridge', receipt_id: R1 });
    assert.strictEqual(wrong.error, 'receipt_in_another_association');
  }],
  ['check_prior_posting by receipt id: the receipt supplies lot and amount and is not its own duplicate', async () => {
    const { ctx, tables } = world();
    const r = await run('check_prior_posting', ctx, { community: 'Example Creek', receipt_id: R1 });
    assert.strictEqual(r.ok, true, JSON.stringify(r)); assert.strictEqual(r.clear, true); assert.strictEqual(r.property_id, P); assert.strictEqual(r.amount, 123.45);
    // a second receipt for the same check is found
    tables.homeowner_check_receipts.push({ id: '00000000-0000-4000-8000-0000000000b9', community_id: C, status: 'recorded', check_number: '7001001', amount_cents: 12345, property_id: P });
    const d = await run('check_prior_posting', ctx, { community: 'Example Creek', receipt_id: R1 });
    assert.strictEqual(d.clear, false);
  }],
  ['check_prior_posting by check number alone; an unmatched receipt returns its candidates', async () => {
    const { ctx } = world();
    const r = await run('check_prior_posting', ctx, { community: 'Example Creek', check_number: '012929' });
    assert.strictEqual(r.ok, true, JSON.stringify(r)); assert.strictEqual(r.receipt_id, R2); assert.strictEqual(r.property_id, P2);
    const u = await run('check_prior_posting', ctx, { community: 'Example Creek', check_number: '5550001' });
    assert.strictEqual(u.error, 'receipt_not_matched'); assert.strictEqual(u.receipts[0].candidates[0].account_number, '9900000002');
  }],
  ['check_prior_posting with a lot still works, and without lot or receipt is an input error', async () => {
    const { ctx } = world();
    const r = await run('check_prior_posting', ctx, { community: 'Example Creek', property_id: P, amount: 10 });
    assert.strictEqual(r.ok, true); assert.strictEqual(r.clear, true);
    const e = await run('check_prior_posting', ctx, { community: 'Example Creek', amount: 10 });
    assert.strictEqual(e.error, 'property_id_required');
    const a = await run('check_prior_posting', ctx, { community: 'Example Creek', property_id: P });
    assert.strictEqual(a.error, 'amount_required');
  }],
  ['Kat has the lookup; it is read-only', async () => {
    const cap = require('../lib/team/capabilities');
    const src = require('fs').readFileSync(require.resolve('../lib/team/capabilities'), 'utf8');
    assert.match(src, /kat: \{[^\n]*'find_check_receipt', 'check_prior_posting'/);
    assert.strictEqual(W.TOOLS.find_check_receipt.write, false); assert.strictEqual(W.TOOLS.check_prior_posting.write, false);
    void cap;
  }],
];

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`  ok  ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n       ${e.stack.split('\n').slice(0, 3).join('\n       ')}`); }
  }
  console.log(`${tests.length - failed}/${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
