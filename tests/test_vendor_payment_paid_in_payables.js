#!/usr/bin/env node
// ============================================================================
// CONTROL (2026-11-28): a vendor "Payment Success" email for a payment Payables already
// recorded must never post again. Every MUD auto-draft was booked twice (Waterview
// JE-2026-00275, -00427/428/430, -00487..00490; LOPF Barker Cypress MUD JE-2026-00193,
// -00322..00326; Still Creek SI Environmental JE-2026-00162, -00163, -00183): the ACH was
// recorded in Payables (Dr AP / Cr Cash) and the confirmation email then posted Dr expense /
// Cr Cash for the same draft. This test drives the REAL recordVendorPaymentToGL with the
// database, classifier and poster stubbed, and fails if the email can post.
// ============================================================================
const assert = require('assert');
const Module = require('module');

const COMM = 'c-waterview', MUD = 'v-fbmud143', OTHER = 'v-other';
let db = null; const posted = [];

// In-memory PostgREST-shaped fake: eq/neq/in filters apply; range filters are ignored.
function fakeClient() {
  return {
    from(table) {
      const f = [];
      const api = {
        select() { return api; }, limit() { return api; }, order() { return api; }, gte() { return api; }, lte() { return api; },
        eq(c, v) { f.push((r) => r[c] === v); return api; }, neq(c, v) { f.push((r) => r[c] !== v); return api; },
        in(c, vs) { f.push((r) => vs.includes(r[c])); return api; },
        update() { return { eq: async () => ({ data: null, error: null }) }; },
        then(res, rej) { return Promise.resolve({ data: (db[table] || []).filter((r) => f.every((p) => p(r))), error: null }).then(res, rej); },
      };
      return api;
    },
  };
}
const realLoad = Module._load;
Module._load = function (req, parent, isMain) {
  if (req === '@supabase/supabase-js') return { createClient: () => fakeClient() };
  if (req === './posting') return { postJournalEntry: async (je) => { posted.push(je); return { entry: { id: 'je-new' } }; } };
  if (req === './gl_classifier') return { suggestClassification: async ({ isPaymentLeg }) => ({ account_id: isPaymentLeg ? 'acct-1000' : 'acct-5120', reason: 'test' }) };
  if (req === './ownership') return { accountingStatusFor: async () => ({ enabled: true }) };
  return realLoad.apply(this, arguments);
};
const RV = require('../lib/accounting/record_vendor_payment');
// The interception stays on: record_vendor_payment requires ./ownership at call time.

const reset = (seed = {}) => { db = { journal_entries: [], journal_entry_lines: [], ap_payments: [], ap_invoices: [], ...seed }; posted.length = 0; };
// JE-2026-00490: FBMUD 143 auto-draft $5,952.00 on 11/9; Payables recorded the ACH for 11/9.
const email = (extra = {}) => ({ communityId: COMM, amountCents: 595200, glAccountId: 'acct-5120', vendorId: MUD, vendorName: 'Fort Bend County MUD No. 143',
  description: 'Auto: Payment Success', postingDate: '2026-11-09', sourceRef: 'email:AAMk-1', ...extra });
const achPayment = (extra = {}) => ({ id: 'pay-1', community_id: COMM, vendor_id: MUD, payment_date: '2026-11-09', amount_cents: 595200, payment_method: 'ach', status: 'completed', posting_journal_entry_id: 'je-ap', ...extra });

const tests = [];
const check = (name, fn) => tests.push([name, fn]);

check('the email for a draft Payables already recorded is LINKED to that payment and posts nothing', async () => {
  reset({ ap_payments: [achPayment()] });
  const r = await RV.recordVendorPaymentToGL(email());
  assert.strictEqual(posted.length, 0, 'no second journal entry');
  assert.deepStrictEqual([r.ok, r.linked, r.ap_payment_id, r.je_id], [true, true, 'pay-1', 'je-ap']);
});

check('"confirm duplicate" does not bypass it', async () => {
  reset({ ap_payments: [achPayment()] });
  const r = await RV.recordVendorPaymentToGL(email({ allowDuplicate: true }));
  assert.strictEqual(posted.length, 0); assert.strictEqual(r.linked, true);
});

check('the ACH recorded a few days ahead of the draft date still matches (the Oct 7 entries for Oct 9-19 drafts)', async () => {
  reset({ ap_payments: [achPayment({ payment_date: '2026-11-05' })] });
  const r = await RV.recordVendorPaymentToGL(email());
  assert.strictEqual(posted.length, 0); assert.strictEqual(r.linked, true);
});

check('a matching payment to a DIFFERENT vendor is held for a person, never posted (SI Environmental bills for the MUD)', async () => {
  reset({ ap_payments: [achPayment({ vendor_id: OTHER })] });
  const r = await RV.recordVendorPaymentToGL(email());
  assert.strictEqual(posted.length, 0);
  assert.strictEqual(r.error, 'paid_in_payables');
});

check('a bill marked paid for that amount in the window is held, never posted', async () => {
  reset({ ap_invoices: [{ id: 'inv-1', community_id: COMM, vendor_id: MUD, status: 'paid', total_cents: 595200, paid_at: '2026-11-16T17:48:00Z', invoice_date: '2026-10-16' }] });
  const r = await RV.recordVendorPaymentToGL(email());
  assert.strictEqual(posted.length, 0);
  assert.strictEqual(r.error, 'paid_in_payables');
});

check('a voided Payables payment does not count; nothing in Payables -> the email posts as before', async () => {
  reset({ ap_payments: [achPayment({ status: 'voided' })] });
  const r = await RV.recordVendorPaymentToGL(email());
  assert.strictEqual(posted.length, 1); assert.strictEqual(r.ok, true); assert.ok(!r.linked);
});

check('pure matcher: exact amount and a date within the window only', () => {
  const pays = [achPayment(), achPayment({ id: 'far', payment_date: '2026-10-09' }), achPayment({ id: 'amt', amount_cents: 595201 })];
  const m = RV.matchRecordedPayables({ payments: pays }, { amountCents: 595200, postingDate: '2026-11-09', vendorId: MUD });
  assert.deepStrictEqual([m.action, m.payment.id, m.payments.length], ['link', 'pay-1', 1]);
  assert.strictEqual(RV.matchRecordedPayables({ payments: pays }, { amountCents: 595200, postingDate: '2026-11-09', vendorId: null }).action, 'review', 'unknown vendor -> a person');
  assert.strictEqual(RV.matchRecordedPayables({ payments: [] }, { amountCents: 595200, postingDate: '2026-11-09', vendorId: MUD }).action, 'none');
});

check('the Payables check runs before any posting', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'lib/accounting/record_vendor_payment.js'), 'utf8');
  const i = src.indexOf("return { error: 'paid_in_payables'"), p = src.indexOf('const je = await postJournalEntry');
  assert.ok(i > 0 && i < p);
  assert.ok(!/if \(!allowDuplicate\) \{\s*const recorded/.test(src), 'never inside the allowDuplicate branch');
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) { try { await fn(); console.log('PASS  ' + name); } catch (e) { failed++; console.log('FAIL  ' + name + '\n      ' + e.message); } }
  console.log(failed ? `\n${failed} failure(s)` : '\nall passed');
  process.exitCode = failed ? 1 : 0;
})();
