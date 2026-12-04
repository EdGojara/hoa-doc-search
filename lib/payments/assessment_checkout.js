// ============================================================================
// lib/payments/assessment_checkout.js  (Ed 2026-09-27)
// ----------------------------------------------------------------------------
// Two things live here: resolvePayableAssessment, the gates EVERY assessment
// payment passes (the homeowner /portal/pay flow in assessment_intent.js,
// autopay, the owner's live verification), and the Stripe Checkout surface,
// which since 2026-12-01 is staff test only (CHECKOUT_INITIATORS below);
// homeowners never reach Checkout. Callers pass ONLY a property they have
// already authorized. Everything else is decided here, server-side:
//   * owner = the lot's current tenure (lib/payments/payment_identity.js)
//   * amount = that tenure's balance (a caller cannot supply an amount; only a
//     test-mode route may request a fixed test amount)
//   * mode gate: a Stripe TEST key only ever opens a session for the single
//     payment-sandbox lot; real homeowners need a LIVE key (checkoutModeGate)
//   * the payment group id is written to our ledger BEFORE the Stripe session
//     exists and travels in Stripe metadata, so every webhook finds its rows.
// Nothing is credited here. Crediting happens only when Stripe confirms the
// money (lib/payments/payment_lifecycle.js).
// ============================================================================
const crypto = require('crypto');
const { stripeMode } = require('./stripe_mode');
const { resolvePaymentIdentity } = require('./payment_identity');
const { newConfirmationNumber } = require('./confirmation_number');

// Mode gate (Ed 2026-09-27). Which lots may open a Stripe session, by the
// server's key:
//   test key -> ONLY the single payment_sandbox lot in a demo community. Real
//               homeowners (portal, pay link, staff test route) are refused, so a
//               test deployment can never open a session for a real owner.
//   live key -> real communities only; a sandbox/demo lot is refused.
// Runs before any payment row is written or any Stripe call is made.
function checkoutModeGate(mode, identity) {
  const sandbox = identity.property.payment_sandbox === true && identity.community.is_demo === true;
  if (mode === 'test' && !sandbox) {
    return { ok: false, status: 403, error: 'test_mode_sandbox_only', hint: 'Stripe is in test mode: online payment runs only on the designated payment sandbox lot.' };
  }
  if (mode === 'live' && (identity.property.payment_sandbox === true || identity.community.is_demo === true)) {
    return { ok: false, status: 403, error: 'sandbox_not_payable_live', hint: 'The payment sandbox and demo communities never take live payments.' };
  }
  if (mode !== 'test' && mode !== 'live') return { ok: false, status: 503, error: 'payment_not_configured' };
  return { ok: true };
}

// Who may still open a Stripe Checkout session (Ed 2026-12-01). Homeowners
// never do: every homeowner payment (portal Pay now, the balance page, the
// emailed /pay/:token link) runs through /portal/pay, the funding-aware
// setup / quote / confirm flow in lib/payments/assessment_intent.js, where the
// homeowner sees the assessment, the processing fee and the total before
// authorizing. The only remaining Checkout caller is the staff test route
// (POST /api/payments/test/assessment-checkout, Stripe TEST mode only, sandbox
// lot only). Allow-list, so a new caller is refused until it is reviewed.
const CHECKOUT_INITIATORS = new Set(['staff_test']);

// There is no hardcoded fee here. The processing fee comes only from the
// association's saved schedule (communities.portal_module_config.payment_fees)
// through lib/payments/fee_quote.js, fail-closed: no schedule, no payment.
// Checkout cannot see a card's funding type before payment, so a card checkout
// is refused when the schedule prices debit cards differently from credit.
async function checkoutFee(supabase, community, method, amountCents) {
  const FQ = require('./fee_quote');
  const { data, error } = await supabase.from('communities').select('id, portal_module_config').eq('id', community.id).maybeSingle();
  if (error) throw new Error(`[checkout] fee config lookup failed: ${error.message}`);
  const fc = FQ.feeConfigFromCommunity({ portal_module_config: data && data.portal_module_config });
  if (!fc.ok) {
    console.warn(`[checkout] refused: ${fc.error} (${fc.detail}) community=${community.id}`);
    return { ok: false, status: 409, error: 'payment_fees_not_configured', hint: FQ.NOT_CONFIGURED_HINT };
  }
  const c = fc.config;
  // Method on/off (Ed 2026-12-03). Checkout cannot see a card's funding before
  // payment, so a card checkout needs BOTH card methods on.
  const on = FQ.enabledMethods(c);
  if (method === 'card' && !(on.includes('credit_card') && on.includes('debit_card'))) {
    return { ok: false, status: 409, error: 'payment_method_not_enabled', hint: FQ.CARDS_OFF_HINT };
  }
  if (method === 'us_bank_account' && !on.includes('ach')) {
    return { ok: false, status: 409, error: 'payment_method_not_enabled', hint: 'Bank account payments are not available for this association.' };
  }
  if (method === 'card' && JSON.stringify(c.debit_card) !== JSON.stringify(c.credit_card)) {
    return { ok: false, status: 409, error: 'card_fee_depends_on_funding', hint: 'Card payments for this association are priced by card type; use the funding-aware payment page.' };
  }
  return { ok: true, fee: FQ.computeFee({ assessmentCents: amountCents, config: c, methodKind: method, funding: method === 'card' ? 'credit' : null }) };
}

// The owner's live $1 verification (lib/payments/live_verification.js).
const LIVE_VERIFICATION_INITIATOR = 'live_verification';
const LIVE_VERIFICATION_CENTS = 100;

// The gates every assessment payment passes, whichever Stripe surface collects
// it (Checkout here, the funding-aware Payment Element flow in
// lib/payments/assessment_intent.js). One function, so the two can never drift.
// -> { ok:true, mode, identity, community, amount } | { ok:false, status, error, hint }
// allowZeroBalance: autopay ENROLLMENT only (a standing authorisation can be set up
// while nothing is owed); every charge path leaves it false.
// requestedCents (Ed 2026-12-03, partial online payments; Payment Terms 2.1): a
// homeowner may pay less than the full balance, never more, and at least
// PARTIAL_MIN_CENTS unless the whole balance is smaller. Only the homeowner Pay
// flow passes it; null = the full balance (every other path).
const PARTIAL_MIN_CENTS = 100;
const PARTIAL_INITIATORS = new Set(['homeowner_portal']);
const usdc = (c) => '$' + (c / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
// PURE. -> { ok:true, amount } | { ok:false, status, error, hint }
function partialAmount({ requestedCents, balanceCents, initiatedBy }) {
  if (requestedCents == null || requestedCents === '') return { ok: true, amount: balanceCents };
  if (!PARTIAL_INITIATORS.has(initiatedBy)) return { ok: false, status: 400, error: 'amount_not_allowed', hint: 'This payment is for a fixed amount.' };
  const r = Number(requestedCents);
  if (!Number.isInteger(r) || r <= 0) return { ok: false, status: 400, error: 'amount_invalid', hint: 'Enter the amount to pay in dollars and cents.' };
  if (r > balanceCents) return { ok: false, status: 400, error: 'amount_exceeds_balance', hint: `You can pay up to ${usdc(balanceCents)}.` };
  if (r < PARTIAL_MIN_CENTS && r !== balanceCents) return { ok: false, status: 400, error: 'amount_below_minimum', hint: `The smallest online payment is ${usdc(PARTIAL_MIN_CENTS)}.` };
  return { ok: true, amount: r };
}

async function resolvePayableAssessment(deps, { propertyId, initiatedBy, testAmountCents = null, allowZeroBalance = false, requestedCents = null }) {
  const { supabase, stripeLib, key } = deps;
  const mode = stripeMode(key);
  if (!stripeLib.isConfigured() || mode === 'unconfigured') {
    return { ok: false, status: 503, error: 'payment_not_configured' };
  }
  if (testAmountCents != null && mode !== 'test') {
    return { ok: false, status: 403, error: 'test_amount_requires_test_mode' };
  }
  // Live $1 verification (Ed 2026-11-27, lib/payments/live_verification.js):
  // owner-only route, fixed amount, every gate below except the homeowner
  // payments switch, which it exists to be run BEFORE.
  const liveVerification = initiatedBy === LIVE_VERIFICATION_INITIATOR;
  if (liveVerification && testAmountCents != null) return { ok: false, status: 400, error: 'verification_amount_is_fixed' };
  const idr = await resolvePaymentIdentity(supabase, propertyId);
  if (!idr.ok) return idr;
  const { identity } = idr;
  const { community } = identity;
  // Accounts at legal (Ed 2026-11-22): no online payment of any kind; the
  // homeowner is sent to counsel. Checked first so the homeowner always gets the
  // counsel message, and fail-closed if the status cannot be read.
  const LH = require('./legal_hold');
  const lh = await LH.legalHoldFor(supabase, identity.property.id);
  if (!lh.ok) return { ok: false, status: 503, error: 'legal_status_unavailable', hint: 'Online payment is temporarily unavailable. Please try again later or contact management.' };
  if (lh.hold) {
    console.warn(`[checkout] refused: account with counsel (state=${lh.hold.state}, property=${identity.property.id}, initiated_by=${initiatedBy})`);
    return LH.legalHoldRefusal(lh.hold);
  }
  const gate = checkoutModeGate(mode, identity);
  if (!gate.ok) {
    console.warn(`[checkout] refused by mode gate: ${gate.error} (mode=${mode}, property=${identity.property.id}, initiated_by=${initiatedBy})`);
    return gate;
  }
  // Per-association, fail-closed (Ed 2026-11-16): a real lot pays online only when its
  // association's balances are verified AND payments are switched on (lib/portal/
  // financial_access). A connected Stripe account alone is never enough.
  if (identity.property.payment_sandbox !== true && !liveVerification) {
    const access = await require('../portal/financial_access').financialAccessFor(supabase, community.id);
    if (!access.payments) {
      console.warn(`[checkout] refused: online payments not enabled (${access.reason}) community=${community.id} initiated_by=${initiatedBy}`);
      return { ok: false, status: 403, error: 'online_payments_not_enabled', hint: 'Online payment is not available for this association. Please contact management to pay.' };
    }
  }
  if (!community.stripe_connected_account_id) {
    return { ok: false, status: 503, error: 'community_stripe_not_onboarded', hint: `${community.hoa_legal_name || community.name} hasn't completed Stripe onboarding.` };
  }
  // The stored account must exist IN THIS MODE and take charges (E1, Ed
  // 2026-11-27). A test account stored as 'enabled' does not exist under a
  // live key; without this check the charge would be attempted against it.
  const CAC = require('./connected_account_check');
  const acct = await CAC.checkConnectedAccount(stripeLib, community.stripe_connected_account_id, { mode });
  const acctRefusal = CAC.paymentRefusalFor(acct, community);
  if (acctRefusal) {
    console.warn(`[checkout] refused: connected account ${community.stripe_connected_account_id} not usable in ${mode} mode (${acctRefusal.error}) community=${community.id} initiated_by=${initiatedBy}`);
    return acctRefusal;
  }
  // Pay the upcoming assessment now (Ed 2026-12-04): for the homeowner's own Pay, the full amount is the
  // current balance plus the coming year's not-yet-billed assessment, net of credits (lib/portal/
  // upcoming_assessment, the annual statement's "pay this amount"); partial payments up to it. Nothing is
  // billed early: posting credits the receivable first and the rest to Prepaid Assessments (migration 599).
  // Every other path (autopay, verification, staff tests) stays on the current balance.
  // Payments already made and not yet on the ledger (an ACH still processing, or settled and not yet posted) are
  // netted out, so the homeowner is never asked to pay the same amount twice (Ed 2026-12-04). Fail-closed: a read
  // error throws (the route answers 500, nothing is charged).
  let upcoming = null; let pendingCents = 0;
  if (PARTIAL_INITIATORS.has(initiatedBy) && !liveVerification && testAmountCents == null) {
    const UA = require('../portal/upcoming_assessment');
    upcoming = await UA.upcomingAssessmentFor(supabase, { communityId: community.id, propertyId: identity.property.id });
    pendingCents = await UA.pendingPaymentsCents(supabase, identity.property.id);
  }
  // One formula for the amount to pay (Ed 2026-12-04: the portal summary, the Pay page and the amount charged agree):
  // lib/portal/balance_summary.summarize, on the same ledger balance (the current owner's committed lines), the same
  // upcoming line and the same payments in process. Never below zero.
  // Other paths (autopay, verification, staff tests) keep the plain current balance, unchanged.
  const homeownerPay = PARTIAL_INITIATORS.has(initiatedBy) && !liveVerification && testAmountCents == null;
  const payableCents = homeownerPay
    ? require('../portal/balance_summary').payableCents({ balanceCents: identity.balance_cents, upcoming, pendingCents })
    : identity.balance_cents;
  let amount = liveVerification ? LIVE_VERIFICATION_CENTS
    : testAmountCents != null ? Math.round(Number(testAmountCents)) : payableCents;
  if (!allowZeroBalance && !(amount > 0)) return { ok: false, status: 400, error: 'nothing_due', hint: pendingCents > 0 ? `Nothing more is due. Your payment of ${usdc(pendingCents)} is being processed.` : upcoming ? `Nothing is due. Your credit on account covers the ${upcoming.fiscal_year} assessment.` : 'Account balance is zero.' };
  // Partial payment: only against the real balance (never a test or verification amount).
  if (requestedCents != null && requestedCents !== '') {
    if (liveVerification || testAmountCents != null) return { ok: false, status: 400, error: 'amount_not_allowed', hint: 'This payment is for a fixed amount.' };
    const pa = partialAmount({ requestedCents, balanceCents: payableCents, initiatedBy });
    if (!pa.ok) return pa;
    amount = pa.amount;
  }
  return { ok: true, mode, identity, community, amount, balance_cents: identity.balance_cents, pending_payments_cents: pendingCents, payable_cents: payableCents, upcoming };
}

async function createAssessmentCheckout(deps, opts) {
  const { supabase, stripeLib } = deps;
  const { propertyId, paymentMethod, initiatedBy, successUrl, cancelUrl, payer = {}, portalUserId = null, testAmountCents = null } = opts;
  if (!successUrl || !cancelUrl) {
    const mode0 = stripeMode(deps.key);
    if (!stripeLib.isConfigured() || mode0 === 'unconfigured') return { ok: false, status: 503, error: 'payment_not_configured' };
    return { ok: false, status: 400, error: 'success_url_and_cancel_url_required' };
  }
  if (!CHECKOUT_INITIATORS.has(initiatedBy)) {
    console.warn(`[checkout] refused: Checkout is not a homeowner payment path (initiated_by=${initiatedBy}); homeowners pay at /portal/pay`);
    return { ok: false, status: 410, error: 'homeowner_checkout_retired', hint: 'Please pay from your homeowner portal (Pay now), where you can review the amount, the payment service fee and the total before you pay.' };
  }
  const method = paymentMethod === 'card' ? 'card' : 'us_bank_account'; // ACH is the default rail
  const pr = await resolvePayableAssessment(deps, { propertyId, initiatedBy, testAmountCents });
  if (!pr.ok) return pr;
  const { mode, identity, community, amount } = pr;
  const cf = await checkoutFee(supabase, community, method, amount);
  if (!cf.ok) return cf;
  const { fee } = cf;

  const groupId = crypto.randomUUID();
  const confirmationNumber = newConfirmationNumber();
  const common = {
    community_id: community.id, product_type: 'assessment_payment', product_id: identity.property.id,
    method: 'stripe_checkout', processor: 'stripe', status: 'pending', initiated_by: initiatedBy,
    payment_group_id: groupId, property_id: identity.property.id, tenure_id: identity.tenure.id,
    contact_id: identity.contact_id, trusted_account_number: identity.property.trusted_account_number,
    portal_user_id: portalUserId, payment_method_type: method, livemode: mode === 'live',
    settlement_state: 'awaiting_payment', posting_state: 'not_posted',
    confirmation_number: confirmationNumber,
  };
  const fees = [{ label: `Assessment payment — ${community.name}`, amount_cents: amount, payee: 'community_association', fee_type: 'assessment' }];
  // Bedrock's processing fee: its own row (management_company), Stripe's
  // application fee. Never part of the assessment and never on the homeowner ledger.
  if (fee.fee_cents > 0) fees.push({ label: fee.fee_label, amount_cents: fee.fee_cents, payee: 'management_company', fee_type: fee.fee_kind });
  const rows = fees.map((f) => ({
    ...common, fee_type: f.fee_type, payee: f.payee, amount_cents: f.amount_cents,
    payee_display_name: f.payee === 'community_association' ? (community.hoa_legal_name || community.name) : 'Bedrock Association Management',
    connected_account_id: f.payee === 'community_association' ? community.stripe_connected_account_id : null,
  }));
  const { error: insErr } = await supabase.from('payments').insert(rows);
  if (insErr) {
    console.error('[checkout] payment ledger insert failed:', insErr.message);
    return { ok: false, status: 500, error: 'payment_ledger_insert_failed' };
  }

  const session = await stripeLib.createCheckoutSession({
    fees,
    connectedAccountId: community.stripe_connected_account_id,
    customer: { email: payer.email || undefined, name: payer.name || undefined },
    reference: `ASMT-${identity.property.trusted_account_number}`,
    productType: 'assessment_payment',
    productId: identity.property.id,
    successUrl, cancelUrl,
    communityName: community.name,
    communityId: community.id,
    statementDescriptor: (community.slug || community.name || 'BEDROCK').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 22),
    paymentMethodTypes: [method],
    extraMetadata: {
      payment_group_id: groupId,
      tenure_id: identity.tenure.id,
      property_id: identity.property.id,
      trusted_account_number: identity.property.trusted_account_number,
      initiated_by: initiatedBy,
      confirmation_number: confirmationNumber,
    },
  });
  if (!session.ok) {
    const { error: cfErr } = await supabase.from('payments')
      .update({ settlement_state: 'checkout_failed', status: 'cancelled', failure_reason: String(session.error || 'checkout_failed').slice(0, 300) })
      .eq('payment_group_id', groupId);
    if (cfErr) console.error('[checkout] could not mark failed checkout:', cfErr.message);
    return { ok: false, status: session.skipped ? 503 : 502, error: 'checkout_failed', stripeCode: session.stripeCode };
  }
  const { error: sidErr } = await supabase.from('payments').update({ processor_session_id: session.session_id }).eq('payment_group_id', groupId);
  if (sidErr) console.error('[checkout] session id not recorded (webhook will still match by group id):', sidErr.message);

  return { ok: true, checkout_url: session.checkout_url, session_id: session.session_id, payment_group_id: groupId, confirmation_number: confirmationNumber,
    amount_cents: amount, fee_cents: fee.fee_cents, total_cents: amount + fee.fee_cents, method };
}

module.exports = { createAssessmentCheckout, resolvePayableAssessment, partialAmount, PARTIAL_MIN_CENTS, PARTIAL_INITIATORS, checkoutModeGate, CHECKOUT_INITIATORS, LIVE_VERIFICATION_INITIATOR, LIVE_VERIFICATION_CENTS };
