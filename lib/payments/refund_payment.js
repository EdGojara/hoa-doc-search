// ============================================================================
// lib/payments/refund_payment.js
// ----------------------------------------------------------------------------
// The ONE refund path for a Stripe-collected payment row. Used by the staff
// refund route (POST /api/payments/:id/refund) and by the live $1 verification
// (lib/payments/live_verification.js via payment_store), so a verification
// refund behaves exactly like any other refund.
//
// ASSESSMENT PAYMENTS (Ed 2026-12-03, Payment Terms 4.7): the refund reason is
// required and decides whether Bedrock's payment service fee comes back.
//   our_error, duplicate   the whole charge is refunded: the transfer comes back
//                          from the association and the application fee is
//                          refunded (the association nets zero, PR #399).
//   homeowner_request      the homeowner asked for their money back: ONLY the
//                          assessment is refunded. Bedrock keeps its fee
//                          (refund_application_fee not set), and exactly the
//                          assessment is pulled back from the association by an
//                          explicit transfer reversal (a refund with
//                          reverse_transfer reverses only in proportion, which
//                          would leave Bedrock funding part of it).
// The owner's live $1 verification always refunds everything, fee included.
// Either way the homeowner ledger reverses the whole assessment (charge.refunded
// in payment_lifecycle.js treats "everything but the application fee" as a full
// assessment refund).
//
// -> { ok:true, refund_id, amount_cents, status, fee_retained_cents } | { ok:false, status, error }
// ============================================================================
'use strict';

const REFUND_REASONS = {
  homeowner_request: { label: 'Homeowner requested a refund', refundsFee: false },
  our_error: { label: 'Error by Bedrock or its payment services', refundsFee: true },
  duplicate: { label: 'Duplicate transaction', refundsFee: true },
};
// Stripe's own reason field (Stripe accepts only these).
const STRIPE_REASON = { homeowner_request: 'requested_by_customer', our_error: 'requested_by_customer', duplicate: 'duplicate' };

// PURE: which refund an assessment payment gets.
// -> { ok:true, fullCharge:boolean, category } | { ok:false, status, error, hint }
function assessmentRefundPlan(payment, { category, note } = {}) {
  if (payment.initiated_by === 'live_verification') return { ok: true, fullCharge: true, category: 'live_verification' };
  if (!REFUND_REASONS[category]) {
    return { ok: false, status: 400, error: 'refund_reason_required',
      hint: 'Choose why this payment is refunded: homeowner_request (Bedrock keeps its fee), our_error or duplicate (the fee is refunded too).' };
  }
  if (!String(note || '').trim()) return { ok: false, status: 400, error: 'refund_note_required', hint: 'Add a short note explaining the refund.' };
  return { ok: true, fullCharge: REFUND_REASONS[category].refundsFee, category };
}

async function groupFeeCents(supabase, payment) {
  if (!payment.payment_group_id) return 0;
  const { data, error } = await supabase.from('payments').select('id, fee_type, amount_cents').eq('payment_group_id', payment.payment_group_id);
  if (error) throw new Error(`fee rows: ${error.message}`);
  return (data || []).filter((r) => r.id !== payment.id && r.fee_type !== 'assessment').reduce((s, r) => s + Math.abs(Number(r.amount_cents) || 0), 0);
}

async function refundPaymentRow({ supabase, stripeLib }, payment, opts = {}) {
  const { amountCents, reason, reverseTransfer, refundApplicationFee, idempotencyKey, category, note } = opts;
  if (!payment) return { ok: false, status: 404, error: 'payment not found' };
  if (payment.status !== 'succeeded' && payment.status !== 'partially_refunded') {
    return { ok: false, status: 409, error: `cannot refund payment in status ${payment.status}` };
  }
  if (!payment.processor_payment_id) {
    return { ok: false, status: 400, error: 'no processor_payment_id on record (was this a paper payment?)' };
  }
  const isAssessment = payment.product_type === 'assessment_payment';
  // Assessment payments refund the whole assessment only (Ed 2026-11-27, PR #489):
  // the ledger reverses only a whole refund automatically.
  if (isAssessment && amountCents) {
    return { ok: false, status: 400, error: 'assessment_refunds_are_full',
      hint: 'An online assessment payment is refunded in full. For a partial credit, refund in full and have the homeowner pay the right amount.' };
  }
  if (isAssessment && payment.fee_type !== 'assessment') {
    return { ok: false, status: 400, error: 'refund_the_assessment_row', hint: 'Refund the assessment payment, not the fee line.' };
  }

  let plan = null;
  let feeCents = 0;
  if (isAssessment) {
    plan = assessmentRefundPlan(payment, { category, note });
    if (!plan.ok) return plan;
    feeCents = await groupFeeCents(supabase, payment);
  }
  const recordedReason = isAssessment && plan.category !== 'live_verification'
    ? `${plan.category}: ${String(note).trim()}`.slice(0, 500) : (reason || null);

  let refund;
  let reversal = null;
  const keepFee = isAssessment && !plan.fullCharge && feeCents > 0;
  if (keepFee) {
    // Assessment only, from the platform; Bedrock keeps its fee.
    const assessmentCents = Math.abs(Number(payment.amount_cents) || 0);
    refund = await stripeLib.refund({
      paymentIntentId: payment.processor_payment_id, amountCents: assessmentCents,
      reason: STRIPE_REASON[plan.category], reverseTransfer: false, refundApplicationFee: false,
      // no connectedAccountId: the platform refunds, with no proportional transfer reversal
      idempotencyKey: idempotencyKey || `asmt-refund-${payment.id}`,
    });
    if (!refund.ok) return { ok: false, status: refund.skipped ? 503 : 500, error: refund.error || 'refund_failed' };
    // Then exactly the assessment comes back from the association.
    reversal = await stripeLib.reverseChargeTransfer({ paymentIntentId: payment.processor_payment_id, amountCents: assessmentCents,
      idempotencyKey: `asmt-refund-reversal-${payment.id}`, metadata: { payment_id: payment.id, reason: plan.category } });
  } else {
    // The whole charge. For an assessment the application fee always comes back
    // too, or the association's own funds would pay for refunding Bedrock's fee.
    refund = await stripeLib.refund({
      paymentIntentId: payment.processor_payment_id,
      amountCents: amountCents || undefined,
      connectedAccountId: payment.connected_account_id || undefined,
      reason: isAssessment ? (STRIPE_REASON[plan.category] || 'requested_by_customer') : (reason || 'requested_by_customer'),
      reverseTransfer: isAssessment || !!reverseTransfer,
      refundApplicationFee: isAssessment || refundApplicationFee === true,
      idempotencyKey,
    });
    if (!refund.ok) return { ok: false, status: refund.skipped ? 503 : 500, error: refund.error || 'refund_failed' };
  }

  // The webhook (charge.refunded) reconciles shortly; reflect it now.
  const refundedNow = keepFee ? Math.abs(Number(payment.amount_cents) || 0) : (refund.amount_cents || payment.amount_cents);
  const newRefundedTotal = (payment.refunded_amount_cents || 0) + refundedNow;
  const { error: upErr } = await supabase.from('payments').update({
    status: newRefundedTotal >= Math.abs(Number(payment.amount_cents) || 0) ? 'refunded' : 'partially_refunded',
    refunded_amount_cents: newRefundedTotal,
    refunded_at: new Date().toISOString(),
    refund_reason: recordedReason,
  }).eq('id', payment.id);
  if (upErr) console.error(`[refund_payment] refund ${refund.refund_id} issued but payment ${payment.id} not updated: ${upErr.message}`);

  if (reversal && !reversal.ok) {
    // The homeowner has the refund; the association's share did not come back.
    console.error(`[refund_payment] refund ${refund.refund_id} issued; transfer reversal FAILED for payment ${payment.id}: ${reversal.error}`);
    if (typeof supabase.rpc === 'function') {
      const { error: fe } = await supabase.rpc('payment_flag_review', { p_payment_id: payment.id,
        p_reason: `Refund ${refund.refund_id} (assessment only, fee kept) was issued but the ${Math.abs(Number(payment.amount_cents))} cent transfer reversal from the association failed (${reversal.error}). Reverse it in Stripe.` });
      if (fe) console.error(`[refund_payment] could not flag payment ${payment.id}: ${fe.message}`);
    }
    return { ok: false, status: 502, error: 'transfer_reversal_failed', refund_id: refund.refund_id,
      hint: 'The homeowner was refunded, but the amount could not be pulled back from the association. The payment is flagged for review.' };
  }

  return { ok: true, refund_id: refund.refund_id, amount_cents: refund.amount_cents, status: refund.status,
    category: plan ? plan.category : null, fee_retained_cents: keepFee ? feeCents : 0,
    transfer_reversal_id: reversal ? reversal.reversal_id : null };
}

module.exports = { refundPaymentRow, assessmentRefundPlan, REFUND_REASONS };
