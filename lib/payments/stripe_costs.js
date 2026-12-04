// ============================================================================
// lib/payments/stripe_costs.js  (Ed 2026-12-03)
// ----------------------------------------------------------------------------
// Stripe's STANDARD LIST PRICES, in one place, for the owner's fee preview on
// the portal adoption screen. An ESTIMATE only: Bedrock's real Stripe costs
// come from Stripe's balance transactions and payout reports, never from here.
// Nothing here changes what a homeowner is charged (lib/payments/fee_quote.js
// alone decides that).
//   card (credit, debit, prepaid)  2.9% + 30 cents of the amount charged
//   ACH Direct Debit               0.8% of the amount charged, capped at $5.00
//   Connect payout                 0.25% + 25 cents per payout. Payouts are
//                                  batched in practice; the preview assumes one
//                                  payout per payment (worst case).
//   Connect active account         $2 per connected account per month with a
//                                  payout, shown separately (not per payment).
// ============================================================================
'use strict';
const FQ = require('./fee_quote');

const STRIPE_LIST_PRICES = Object.freeze({
  card_bps: 290, card_fixed_cents: 30,
  ach_bps: 80, ach_cap_cents: 500,
  payout_bps: 25, payout_fixed_cents: 25,
  active_account_monthly_cents: 200,
  label: 'estimate at Stripe standard pricing',
});
const SAMPLE_AMOUNTS_CENTS = Object.freeze([100, 30000, 61500, 71900, 150000]);
const CREDIT_CARD_WARN_BPS = 300;

// Stripe's processing cost on the amount charged (assessment + fee).
function processingCostCents(method, chargedCents, p = STRIPE_LIST_PRICES) {
  if (method === 'ach') return Math.min(Math.round((chargedCents * p.ach_bps) / 10000), p.ach_cap_cents);
  return Math.round((chargedCents * p.card_bps) / 10000) + p.card_fixed_cents;
}
// Worst case: the association's share paid out on its own.
function payoutCostCents(payoutCents, p = STRIPE_LIST_PRICES) {
  return Math.round((payoutCents * p.payout_bps) / 10000) + p.payout_fixed_cents;
}

// The owner screen's preview for a (validated, normalized) fee config.
// -> { prices, samples, rows: [{ method, label, amount_cents, fee_cents, total_cents,
//      stripe_processing_cents, stripe_payout_cents, stripe_cost_cents, bedrock_net_cents }],
//      lines, warnings }
function feePreview(config, { amounts = SAMPLE_AMOUNTS_CENTS, prices = STRIPE_LIST_PRICES } = {}) {
  const rows = [];
  const on = FQ.enabledMethods(config);
  for (const method of FQ.METHODS) {
    for (const amount of amounts) {
      const fee = FQ.feeForRule(config[method], amount);
      const total = amount + fee;
      const processing = processingCostCents(method, total, prices);
      const payout = payoutCostCents(amount, prices);
      rows.push({ method, enabled: on.includes(method), label: FQ.METHOD_LABELS[method], amount_cents: amount, fee_cents: fee, total_cents: total,
        stripe_processing_cents: processing, stripe_payout_cents: payout, stripe_cost_cents: processing + payout,
        bedrock_net_cents: fee - processing - payout });
    }
  }
  return { prices, samples: amounts.slice(), rows, lines: FQ.feeScheduleLines(config), warnings: feeWarnings(config, rows) };
}

// Warnings shown before save, for the methods that are ON (a method that is
// off charges nobody). Never a block: the owner decides.
function feeWarnings(config, rows) {
  const w = [];
  const on = FQ.enabledMethods(config);
  rows = rows.filter((r) => on.includes(r.method));
  if (on.includes('credit_card') && config.credit_card.percent_bps > CREDIT_CARD_WARN_BPS) {
    w.push(`Credit card percent is ${FQ.pctText(config.credit_card.percent_bps)}%, above 3%. Card network rules and some states limit certain card fees; how they apply to this payment service fee is pending confirmation from Stripe.`);
  }
  if (rows.some((r) => r.method === 'debit_card' && r.fee_cents > 0)) {
    w.push('A fee is set on debit and prepaid cards. Card network rules treat debit and prepaid cards differently from credit cards; how they apply to this payment service fee is pending confirmation from Stripe.');
  }
  for (const method of on) {
    const neg = rows.filter((r) => r.method === method && r.bedrock_net_cents < 0);
    if (neg.length) {
      w.push(`${FQ.METHOD_LABELS[method]}: Bedrock net is negative at ${neg.map((r) => FQ.usd(r.amount_cents)).join(', ')} (estimate at Stripe standard pricing).`);
    }
  }
  return w;
}

// Shown (and acknowledged) before the owner turns a card method ON. The owner
// decides; the acknowledgement is recorded in the audit log.
// Ed 2026-12-03: factual and neutral; it does not characterize Bedrock's payment service fee as a merchant surcharge.
// Owner screen only, never shown to homeowners.
const CARD_ENABLE_WARNING = "Card network rules and Stripe's terms can limit fees on card payments, and they treat credit, debit and prepaid cards differently. How they apply to Bedrock's payment service fee, charged through Stripe Connect on behalf of the associations, is pending confirmation from Stripe.";

module.exports = { CARD_ENABLE_WARNING, STRIPE_LIST_PRICES, SAMPLE_AMOUNTS_CENTS, processingCostCents, payoutCostCents, feePreview, feeWarnings };
