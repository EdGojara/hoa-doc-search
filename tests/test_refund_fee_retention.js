// tests/test_refund_fee_retention.js  (Ed 2026-12-03, Payment Terms 4.7)
// ----------------------------------------------------------------------------
// Refunds of online assessment payments:
//   homeowner_request   only the assessment is refunded; Bedrock keeps its fee;
//                       exactly the assessment comes back from the association
//                       (explicit transfer reversal, not a proportional one)
//   our_error/duplicate the whole charge, fee included (transfer reversed,
//                       application fee refunded)
//   live verification   always everything, no reason needed
// A reason and a note are required for every other assessment refund; the
// webhook reverses the homeowner ledger for a fee-kept refund like a full one.
// Pure: fakes only.
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost:1';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'test';
const { refundPaymentRow, assessmentRefundPlan } = require('../lib/payments/refund_payment');
const { processWebhookEvent } = require('../lib/payments/payment_lifecycle');

let failed = 0;
const results = [];
const t = (name, fn) => results.push((async () => {
  try { await fn(); console.log('PASS ', name); } catch (e) { failed++; console.log('FAIL ', name, '\n   ', e.stack || e.message); }
})());
const quiet = { log() {}, warn() {}, error() {}, info() {} };

function fakeDb(rows) {
  const db = { payments: JSON.parse(JSON.stringify(rows)), _rpc: [] };
  return {
    _db: db,
    rpc: async (fn, args) => { db._rpc.push({ fn, args }); return { data: null, error: null }; },
    from(table) {
      const filters = []; let op = 'select'; let patch = null;
      const b = {
        select() { return b; }, eq(c, v) { filters.push((r) => String(r[c]) === String(v)); return b; },
        update(p) { op = 'update'; patch = p; return b; },
        then(res) {
          const match = (db[table] || []).filter((r) => filters.every((f) => f(r)));
          if (op === 'update') match.forEach((r) => Object.assign(r, patch));
          res({ data: match, error: null });
        },
      };
      return b;
    },
  };
}
function fakeStripe({ reversalFails = false } = {}) {
  const refunds = []; const reversals = [];
  return {
    refunds, reversals,
    async refund(o) { refunds.push(o); return { ok: true, refund_id: `re_${refunds.length}`, amount_cents: o.amountCents || 25445, status: 'succeeded' }; },
    async reverseChargeTransfer(o) { reversals.push(o); return reversalFails ? { ok: false, error: 'insufficient funds in the connected account' } : { ok: true, reversal_id: 'trr_1', amount_cents: o.amountCents }; },
  };
}
const A = (over = {}) => ({ id: 'pay-a', payment_group_id: 'grp-1', product_type: 'assessment_payment', fee_type: 'assessment', initiated_by: 'homeowner_portal',
  status: 'succeeded', amount_cents: 25000, processor_payment_id: 'pi_1', connected_account_id: 'acct_1', property_id: 'prop-1', ...over });
const F = { id: 'pay-f', payment_group_id: 'grp-1', product_type: 'assessment_payment', fee_type: 'ach_fee', payee: 'management_company', amount_cents: 445, status: 'succeeded' };

t('a reason and a note are required for an assessment refund (not for the live verification)', async () => {
  const sb = fakeDb([A(), F]); const st = fakeStripe();
  assert.strictEqual((await refundPaymentRow({ supabase: sb, stripeLib: st }, A(), {})).error, 'refund_reason_required');
  assert.strictEqual((await refundPaymentRow({ supabase: sb, stripeLib: st }, A(), { category: 'because' })).error, 'refund_reason_required');
  assert.strictEqual((await refundPaymentRow({ supabase: sb, stripeLib: st }, A(), { category: 'homeowner_request', note: '  ' })).error, 'refund_note_required');
  assert.strictEqual(st.refunds.length, 0);
  assert.deepStrictEqual(assessmentRefundPlan(A({ initiated_by: 'live_verification' }), {}), { ok: true, fullCharge: true, category: 'live_verification' });
  assert.strictEqual((await refundPaymentRow({ supabase: sb, stripeLib: st }, { ...F, processor_payment_id: 'pi_1' }, { category: 'our_error', note: 'x' })).error, 'refund_the_assessment_row');
});

t('homeowner request: refund the assessment only, keep the fee, reverse exactly the assessment from the association', async () => {
  const sb = fakeDb([A(), F]); const st = fakeStripe();
  const r = await refundPaymentRow({ supabase: sb, stripeLib: st }, A(), { category: 'homeowner_request', note: 'Paid twice by mistake at the bank; asked for this one back' });
  assert.ok(r.ok, JSON.stringify(r));
  assert.strictEqual(st.refunds.length, 1);
  const call = st.refunds[0];
  assert.strictEqual(call.amountCents, 25000, 'the assessment only, not the $254.45 total');
  assert.strictEqual(call.refundApplicationFee, false, 'Bedrock keeps its fee');
  assert.strictEqual(call.reverseTransfer, false, 'no proportional reversal');
  assert.strictEqual(call.connectedAccountId, undefined, 'refunded on the platform');
  assert.strictEqual(call.reason, 'requested_by_customer');
  assert.deepStrictEqual(st.reversals.map((x) => [x.paymentIntentId, x.amountCents]), [['pi_1', 25000]], 'exactly the assessment comes back from the association');
  assert.strictEqual(r.fee_retained_cents, 445);
  const row = sb._db.payments.find((p) => p.id === 'pay-a');
  assert.strictEqual(row.status, 'refunded'); assert.strictEqual(row.refunded_amount_cents, 25000);
  assert.match(row.refund_reason, /^homeowner_request: Paid twice/);
});

t('our error or a duplicate: the whole charge, fee included', async () => {
  for (const category of ['our_error', 'duplicate']) {
    const sb = fakeDb([A(), F]); const st = fakeStripe();
    const r = await refundPaymentRow({ supabase: sb, stripeLib: st }, A(), { category, note: 'charged the wrong lot' });
    assert.ok(r.ok);
    const call = st.refunds[0];
    assert.strictEqual(call.amountCents, undefined, 'whole charge');
    assert.strictEqual(call.refundApplicationFee, true); assert.strictEqual(call.reverseTransfer, true);
    assert.strictEqual(call.connectedAccountId, 'acct_1');
    assert.strictEqual(call.reason, category === 'duplicate' ? 'duplicate' : 'requested_by_customer');
    assert.strictEqual(st.reversals.length, 0); assert.strictEqual(r.fee_retained_cents, 0);
    assert.match(sb._db.payments[0].refund_reason, new RegExp(`^${category}: `));
  }
});

t('owner live $1 verification: still refunds everything, fee included, with no reason', async () => {
  const v = A({ initiated_by: 'live_verification', amount_cents: 100 });
  const sb = fakeDb([v, { ...F, amount_cents: 299 }]); const st = fakeStripe();
  const r = await refundPaymentRow({ supabase: sb, stripeLib: st }, v, { reason: 'requested_by_customer', idempotencyKey: 'live-verify-refund-grp-1' });
  assert.ok(r.ok);
  assert.strictEqual(st.refunds[0].refundApplicationFee, true); assert.strictEqual(st.refunds[0].amountCents, undefined);
  assert.strictEqual(st.reversals.length, 0);
});

t('homeowner request with no fee on the payment: a normal full refund', async () => {
  const sb = fakeDb([A()]); const st = fakeStripe();
  const r = await refundPaymentRow({ supabase: sb, stripeLib: st }, A(), { category: 'homeowner_request', note: 'asked' });
  assert.ok(r.ok); assert.strictEqual(st.refunds[0].refundApplicationFee, true); assert.strictEqual(st.reversals.length, 0);
});

t('the transfer reversal fails after the refund: flagged for review, reported, never silent', async () => {
  const sb = fakeDb([A(), F]); const st = fakeStripe({ reversalFails: true });
  const r = await refundPaymentRow({ supabase: sb, stripeLib: st }, A(), { category: 'homeowner_request', note: 'asked' });
  assert.strictEqual(r.ok, false); assert.strictEqual(r.error, 'transfer_reversal_failed'); assert.strictEqual(r.refund_id, 're_1');
  assert.ok(sb._db._rpc.some((c) => c.fn === 'payment_flag_review' && /transfer reversal from the association failed/.test(c.args.p_reason)));
  assert.strictEqual(sb._db.payments[0].status, 'refunded', 'the refund that happened is recorded');
});

t('webhook: a refund of everything but the application fee reverses the ledger like a full refund', async () => {
  const reversals = []; const flags = [];
  const store = {
    async claimEvent() { return 'process'; }, async finishEvent() {},
    async findAssessmentByIntent() { return { id: 'pay-a', group_total_cents: 25445 }; },
    async flagReview(id, why) { flags.push(why); },
    async reversePayment(id, o) { reversals.push({ id, ...o }); return { action: 'reversed' }; },
  };
  const ev = (id, obj) => ({ id, type: 'charge.refunded', livemode: false, created: 1790000000, data: { object: { id: 'ch_1', payment_intent: 'pi_1', ...obj } } });
  await processWebhookEvent(ev('evt_1', { refunded: false, amount: 25445, amount_refunded: 25000, application_fee_amount: 445 }), { store, mode: 'test', log: quiet });
  assert.strictEqual(reversals.length, 1); assert.strictEqual(reversals[0].kind, 'refund'); assert.strictEqual(flags.length, 0);
  // Any other partial refund is still flagged, not reversed.
  await processWebhookEvent(ev('evt_2', { refunded: false, amount: 25445, amount_refunded: 10000, application_fee_amount: 445 }), { store, mode: 'test', log: quiet });
  assert.strictEqual(reversals.length, 1); assert.strictEqual(flags.length, 1);
  await processWebhookEvent(ev('evt_3', { refunded: false, amount: 25000, amount_refunded: 25000 - 0, application_fee_amount: 0 }), { store, mode: 'test', log: quiet });
});

t('route: reason and note passed through, audit entry for every refund that moved money', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'api', 'payments.js'), 'utf8');
  const i = src.indexOf("router.post('/:id/refund'");
  const block = src.slice(i, i + 2600);
  assert.ok(/category = String\(req\.body\.refund_reason/.test(block));
  assert.ok(/category, note,/.test(block));
  assert.ok(/action: 'payment_refund'/.test(block) && /fee_retained_cents=/.test(block));
});

Promise.all(results).then(() => {
  if (failed) { console.log(`\n${failed} refund fee retention check(s) failed`); process.exit(1); }
  console.log('\nall refund fee retention checks passed');
});
