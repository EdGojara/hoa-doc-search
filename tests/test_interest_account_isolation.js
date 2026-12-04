#!/usr/bin/env node
// tests/test_interest_account_isolation.js  (Ed 2026-12-03)
// "Do not impose an association-wide hold where the risk can reasonably be isolated." and "Separate homeowner
// accounting readiness from monthly financial statement readiness."
// Synthetic only: no production data.
//   - an open unidentified receipt is narrowed to the lots that could have paid it (Kat's prepared application,
//     a named account, the amount on the ledger); only those lots' interest is held
//   - a receipt that names an account no owner holds is not this association's owners' payment
//   - a receipt that cannot be narrowed still holds the run (fail closed)
//   - the balance cutoff reads only owner-ledger runs; a GL-only run (interfund, non-AR) does not hold it
//   - Kat's queue works interest runs; a review held only for the retired 45-day backdate window is decided again
//   - Kat's prompt and tools say she posts routine interest under her authority and holds only individual accounts
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const U = require('../lib/ar/unidentified_receipts_gate');
const BC = require('../lib/accounting/balance_cutoff');
const KQ = require('../lib/accounting/kat_queue');
const M = require('../lib/accounting/monthly_runs');

const tests = []; const t = (n, fn) => tests.push([n, fn]);
const props = [{ id: 'p1', street_address: '1 A St', vantaca_account_id: '1001001' }, { id: 'p2', street_address: '2 B St', vantaca_account_id: '1001002' }, { id: 'p3', street_address: '3 C St' }];
const tenures = [{ property_id: 'p1', kind: 'owner', vantaca_account_id: '1001001', start_date: '2020-01-01' }, { property_id: 'p2', kind: 'owner', vantaca_account_id: '1001002', start_date: '2020-01-01' },
  { property_id: 'p3', kind: 'owner', vantaca_account_id: null, start_date: '2020-01-01' }];
const rows = [{ property_id: 'p1', transaction_date: '2026-10-01', amount_cents: 9280 }, { property_id: 'p2', transaction_date: '2026-10-01', amount_cents: 5000 }, { property_id: 'p2', transaction_date: '2026-09-01', amount_cents: -5000 }];

t('accountNumbersIn: reads an account number from the receipt text', () => {
  assert.deepStrictEqual(U.accountNumbersIn(['Deposit Account #: 1001002 remote', 'ACCOUNT NO. 77']), ['1001002']);
  assert.deepStrictEqual(U.accountNumbersIn(['REMOTE DEPOSIT 11/27']), []);
});
t('candidatesFor: a prepared application, a named account, the amount; never guesses', () => {
  const inp = { properties: props, tenures, rows };
  const applied = U.candidatesFor({ posting_date: '2026-11-01', open_cents: 5000, applications: [{ property_id: 'p2', amount_cents: 5000 }] }, inp);
  assert.strictEqual(applied.basis, 'applied'); assert.deepStrictEqual(applied.property_ids, ['p2']);
  const named = U.candidatesFor({ posting_date: '2026-11-01', open_cents: 1730, account_numbers: ['1001001'] }, inp);
  assert.strictEqual(named.basis, 'identity'); assert.deepStrictEqual(named.property_ids, ['p1']);
  const unmapped = U.candidatesFor({ posting_date: '2026-11-01', open_cents: 1730, account_numbers: ['9999999'] }, inp);
  assert.strictEqual(unmapped.basis, 'identity_unmapped'); assert.deepStrictEqual(unmapped.property_ids, ['p3'], 'only an owner with no account on record could hold an unknown account');
  const external = U.candidatesFor({ posting_date: '2026-11-01', open_cents: 1730, account_numbers: ['9999999'] }, { properties: props, tenures: tenures.slice(0, 2), rows });
  assert.strictEqual(external.basis, 'identity_external'); assert.deepStrictEqual(external.property_ids, []);
  const amount = U.candidatesFor({ posting_date: '2026-11-01', open_cents: 9280 }, inp);
  assert.strictEqual(amount.basis, 'amount'); assert.deepStrictEqual(amount.property_ids, ['p1']);
  const none = U.candidatesFor({ posting_date: '2026-11-01', open_cents: 92800 }, inp);
  assert.strictEqual(none.basis, 'none'); assert.deepStrictEqual(none.property_ids, []);
});
t('applyHolds: only the candidate lots are held, with the reason; the rest are charged', () => {
  const items = [{ property_id: 'p1', interest_cents: 120 }, { property_id: 'p2', interest_cents: 80 }, { property_id: 'p1', interest_cents: 0 }];
  const n = U.applyHolds(items, [{ property_id: 'p1', receipts: [{ reference: 'JE-2026-00888', date: '2026-10-15', amount_cents: 5000 }] }]);
  assert.strictEqual(n, 1);
  assert.strictEqual(items[0].exception, true); assert.ok(items[0].flags.some((f) => f.code === 'unidentified_receipt_candidate' && /JE-2026-00888/.test(f.text)));
  assert.ok(!items[1].exception, 'another lot is charged');
  assert.strictEqual(U.applyHolds(items, [{ property_id: 'p1', receipts: [{ reference: 'x', date: '2026-10-15', amount_cents: 1 }] }]), 0, 'never flagged twice');
});
t('receiptHoldLots / holdReceiptCandidates: the run keeps its other accounts; totals follow the holds', () => {
  assert.strictEqual(typeof M.receiptHoldLots, 'function'); assert.strictEqual(typeof M.holdReceiptCandidates, 'function'); assert.strictEqual(typeof M.receiptGateForItems, 'function');
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib/ar/unidentified_receipts_gate.js'), 'utf8');
  assert.ok(/fail closed/.test(src) && /return \{ blocking: \[gateException\(items, cutoff\)\]/.test(src), 'isolation that cannot read the ledger holds the run');
  assert.ok(/cannot_narrow = true/.test(src), 'a receipt that cannot be narrowed still blocks');
});
t('balance cutoff: homeowner-ledger facts only; a GL-only run does not hold it, an owner-ledger run does', () => {
  const gl = { id: 'gl-1', process: 'journal_entry', status: 'prepared', period_month: '2026-11-01', preview: { items: [{ id: 'interfund', entries: [{ lines: [{ account_number: '2810', debit_cents: 5 }] }] }] } };
  const owner = { id: 'ow-1', process: 'journal_entry', status: 'prepared', period_month: '2026-11-01', preview: { items: [{ id: 'unid-JE-2026-00888-p1', homeowner: { property_id: 'p1' } }] } };
  assert.strictEqual(BC.touchesOwnerLedger(gl), false); assert.strictEqual(BC.touchesOwnerLedger(owner), true);
  assert.strictEqual(BC.evaluate({ cutoff_date: '2026-11-30', runs: [gl], latestReceipt: '2026-11-29' }).state, 'confirmed', 'interfund / non-AR is the financial statements\' business');
  const held = BC.evaluate({ cutoff_date: '2026-11-30', runs: [gl, owner], latestReceipt: '2026-11-29' });
  assert.strictEqual(held.state, 'not_ready'); assert.deepStrictEqual(held.open_items.map((i) => i.run_id), ['ow-1']);
  const ir = BC.evaluate({ cutoff_date: '2026-11-30', runs: [{ id: 'i-1', process: 'interest', status: 'prepared', run_date: '2026-11-01' }] });
  assert.ok(/Kat's interest authority/.test(ir.open_items[0].text) && !/owner's approval/.test(ir.open_items[0].text));
});
t('Kat\'s queue: interest is worked; a review held only for the retired backdate window is decided again', () => {
  assert.strictEqual(KQ.skipReason({ id: 'i', process: 'interest', status: 'prepared' }), null);
  assert.strictEqual(KQ.retiredReview({ subject_refs: { standing_review: { reasons: [{ code: 'backdated' }] } } }), true);
  assert.strictEqual(KQ.retiredReview({ subject_refs: { standing_review: { reasons: [{ code: 'backdated' }, { code: 'interfund' }] } } }), false, 'any other reason keeps the review');
  assert.strictEqual(KQ.retiredReview({ subject_refs: { standing_review: { reasons: [] } } }), false);
  const kq = fs.readFileSync(path.join(__dirname, '..', 'lib/accounting/kat_queue.js'), 'utf8');
  assert.ok(/retiredByRun\.has\(run\.id\) && d\.decision !== 'execute'/.test(kq), 'acted on only if it now posts; never a second review');
  const st = fs.readFileSync(path.join(__dirname, '..', 'lib/authorization/standing.js'), 'utf8');
  assert.ok(/statements_delivered_review/.test(st), 'the delivered-statements review applies to interest only when its grant asks for it; other classes keep it');
});
t('Kat\'s prompt and tools: routine interest posts under her authority; only individual accounts are held', () => {
  const cap = fs.readFileSync(path.join(__dirname, '..', 'lib/team/capabilities.js'), 'utf8');
  assert.ok(!/interest posting is paused/.test(cap) && !/interest runs Ed approves/.test(cap));
  assert.ok(/post under your standing interest authority/.test(cap) && /individual accounts/.test(cap));
  const tools = fs.readFileSync(path.join(__dirname, '..', 'lib/team/kat_charge_tools.js'), 'utf8');
  assert.ok(!/Present prepared monthly interest runs to Ed for his approval/.test(tools) && /SA\.authorize\(\{ supabase: ctx\.supabase, persona: 'kat', action_class: 'interest'/.test(tools));
  const req = fs.readFileSync(path.join(__dirname, '..', 'lib/team/kat_charge_requests.js'), 'utf8');
  assert.ok(!/interest posting under standing authority is paused/.test(req));
});

t('the sweep re-checks the balance cutoffs even when the daily review already ran', () => {
  const ir = fs.readFileSync(path.join(__dirname, '..', 'lib/accounting/interest_review.js'), 'utf8');
  const fn = ir.slice(ir.indexOf('async function runIfDue'), ir.indexOf('async function confirmCutoffs'));
  assert.strictEqual((fn.match(/confirmCutoffs\(supabase/g) || []).length, 2, 'cutoffs re-checked on a reviewed day, and after a fresh review');
});

t('a run still held by a retired receipt-evidence exception is refreshed by the presentation', () => {
  const ip = fs.readFileSync(path.join(__dirname, '..', 'lib/accounting/interest_presentation.js'), 'utf8');
  assert.ok(/retiredHold = \(run\.exceptions \|\| \[\]\)\.some/.test(ip) && /POLICY_AT \|\| retiredHold/.test(ip));
});

(async () => {
  let pass = 0; let fail = 0;
  for (const [n, fn] of tests) { try { await fn(); pass++; console.log(`  ok   ${n}`); } catch (e) { fail++; console.log(`  FAIL ${n}\n        ${e.stack.split('\n').slice(0, 3).join('\n        ')}`); } }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
