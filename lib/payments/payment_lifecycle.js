// ============================================================================
// lib/payments/payment_lifecycle.js  (Ed 2026-09-27)
// ----------------------------------------------------------------------------
// What each Stripe event does to a payment. Pure orchestration over a `store`
// (lib/payments/payment_store.js in production, a fake in tests), so every rule
// below is testable without Stripe or a database.
//
// Rules:
//   * Every event is claimed once in stripe_events. Already processed -> 200 and
//     nothing happens. Being processed right now -> 409 so Stripe retries later.
//   * A handler error marks the event failed and returns 500, so Stripe retries.
//     A retry re-enters the same idempotent steps and can never credit twice.
//   * Card: credited only when the session reports payment_status 'paid'.
//   * ACH: a completed-but-unpaid session only moves to 'processing'. Credit
//     happens on checkout.session.async_payment_succeeded, never before.
//     async_payment_failed marks it failed; nothing was ever credited.
//   * A declined card inside Checkout is only an attempt: the homeowner can
//     retry on the same page, so payment_intent.payment_failed changes nothing.
//   * Refunds and disputes reverse through one controlled path: a separate
//     dated reversal row (refund / chargeback); the original payment stays on
//     the ledger. Only a FULL reversal is automatic; partials are flagged.
//   * Funding-aware flow (lib/payments/assessment_intent.js, PaymentIntents with
//     metadata.payment_flow 'payment_element', or 'autopay' for an automatic
//     payment, no Checkout session):
//       payment_intent.succeeded  -> settle + post, by metadata.payment_group_id
//       payment_intent.processing -> processing (ACH); nothing credited
//       payment_intent.payment_failed on a bank (ACH) payment -> failed (terminal)
//       payment_intent.payment_failed on a card -> only an attempt (as above)
//       payment_intent.canceled   -> failed
//     A Checkout-created PaymentIntent has no payment_flow and settles ONLY
//     through its checkout.session.* events, so its payment_intent.* events never
//     settle it a second time.
//   * An event whose livemode does not match the server's key is ignored loudly.
//   * Homeowner emails (lib/payments/payment_receipts.js, Ed 2026-11-27): a receipt
//     after a payment settles (card at once, ACH when it clears); a "bank payment
//     submitted" email when an ACH payment starts processing. Each is claimed once
//     on the payment row, so a replayed or duplicated event sends nothing. Refunds,
//     disputes, failures and payouts never send one. An email problem never fails
//     the event: the ledger does not wait on mail.
//   * payout.paid / payout.failed on an association's connected account stage the
//     payout's components in bank_rec_payouts for the monthly bank reconciliation
//     (lib/payments/stripe_payouts.js). Nothing is posted from a webhook: the
//     payout entry is proposed by Kat's run and posted on the owner's approval.
//   * SUBMISSION vs SETTLEMENT (Ed 2026-12-03): "Record the payment submission date and settlement
//     date separately. Once a payment successfully clears, use the original submission date as the
//     effective payment date for homeowner accounting and delinquency calculations."
//       payments.submitted_at = when the homeowner authorized it: the first event that shows it
//         (ACH: checkout.session.completed unpaid / payment_intent.processing; card: the paid event),
//         recorded once (store.recordSubmitted, migration 646). payments.settled_at = when Stripe
//         reported it succeeded (payment_settle).
//       Nothing is credited before it clears (unchanged). When it clears, the owner-ledger receipt
//       (homeowner_transactions.transaction_date, the 209.0063 application date, the receipt identity)
//       is the SUBMISSION date in Central time (effectivePaymentDate), and the GL entry
//       (journal_entries.posting_date, Dr Stripe clearing / Cr homeowner AR through the engine) is the
//       SETTLEMENT date, so Stripe clearing and the later payout (Dr cash / Cr clearing, at the bank
//       deposit) tie to the bank. Failed / returned payments are never credited.
//   * Exceptions that need judgment (an ACH return, a dispute and its close, a payout that does not
//     tie, a settled payment that is not on the books) become ONE objective owned by Kat per event
//     (store.routeException -> lib/payments/payment_exceptions.js); Amanda's oversight sweep raises
//     an overdue one. Routing never blocks the ledger.
// ============================================================================

function centralDate(epochSeconds) {
  const d = epochSeconds ? new Date(epochSeconds * 1000) : new Date();
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

const isoDay = (d) => String(d || '').slice(0, 10);
// PURE. The effective date of a cleared payment on the owner ledger: the Central date it was submitted,
// never after the settlement date (a missing or later submission falls back to settlement), and never
// before the community's GL cutover (the converted balance is certified through the day before it).
function effectivePaymentDate({ submittedAt = null, settlementDate, cutoverDate = null }) {
  const settle = isoDay(settlementDate);
  const t = submittedAt ? new Date(submittedAt).getTime() : NaN;
  let eff = Number.isFinite(t) ? centralDate(Math.floor(t / 1000)) : settle;
  if (!eff || (settle && eff > settle)) eff = settle;
  const cut = cutoverDate ? isoDay(cutoverDate) : null;
  if (cut && eff < cut) eff = cut;
  return eff;
}

const meta = (o) => (o && o.metadata) || {};
const groupOf = (o) => meta(o).payment_group_id || null;
// A PaymentIntent we created server-side (not from Checkout): the one-time
// funding-aware flow ('payment_element') or an autopay charge ('autopay'). Both
// settle and post the same way.
const DIRECT_FLOWS = ['payment_element', 'autopay'];
const isDirectAssessment = (pi) => meta(pi).product_type === 'assessment_payment' && DIRECT_FLOWS.includes(meta(pi).payment_flow);
const piIsBank = (pi) => (pi.payment_method_types || []).includes('us_bank_account')
  || !!(pi.last_payment_error && pi.last_payment_error.payment_method && pi.last_payment_error.payment_method.type === 'us_bank_account');
const ref = (session) => ({ group: groupOf(session), session: session.id, paymentIntent: session.payment_intent || null, charge: null });

// The homeowner email for this payment, if the store sends them. Never throws.
async function notice(store, paymentId, kind, log) {
  if (!paymentId || typeof store.notifyPayment !== 'function') return null;
  try { return await store.notifyPayment(paymentId, kind); }
  catch (e) { log.error(`[payments] ${kind} email for payment ${paymentId} failed: ${e.message}`); return { action: 'error', error: e.message }; }
}
// The homeowner's authorization time, recorded once on the payment (the earliest event wins). Never throws.
async function submitted(store, args, submittedAt, log) {
  if (typeof store.recordSubmitted !== 'function' || !submittedAt) return null;
  try { return await store.recordSubmitted({ ...args, submittedAt }); }
  catch (e) { log.error(`[payments] submission time not recorded (${args.group || args.paymentIntent || args.session}): ${e.message}`); return null; }
}
// One Kat objective per exception event. Never throws: the ledger does not wait on routing.
async function route(store, ev, log) {
  if (typeof store.routeException !== 'function') return null;
  try { return await store.routeException(ev); }
  catch (e) { log.error(`[payments] ${ev.kind} exception not routed to Kat (${ev.ref}): ${e.message}`); return { action: 'error', error: e.message }; }
}
async function processing(store, args, log, submittedAt = null) {
  await submitted(store, args, submittedAt, log);
  const r = await store.markProcessing(args);
  if (r && r.payment_id && (r.action === 'processing' || r.action === 'done')) {
    const n = await notice(store, r.payment_id, 'submitted', log);
    if (n) return { ...r, notice: n };
  }
  return r;
}

// Handle one verified event. Returns an outcome object; throws on error.
async function handleStripeEvent(event, { store, mode, log = console }) {
  const obj = (event.data && event.data.object) || {};
  const expectLive = mode === 'live';
  if (typeof event.livemode === 'boolean' && event.livemode !== expectLive) {
    log.error(`[payments] ${event.type} ${event.id}: livemode=${event.livemode} but server key is ${mode}; ignored`);
    return { status: 'ignored', outcome: { reason: 'livemode_mismatch' } };
  }
  const paymentDate = centralDate(event.created);
  const eventAt = Number(event.created) > 0 ? new Date(Number(event.created) * 1000).toISOString() : null;

  switch (event.type) {
    case 'checkout.session.completed': {
      if (meta(obj).product_type !== 'assessment_payment') {
        await store.legacyCheckoutCompleted(obj, event.id);
        return { status: 'processed', outcome: { legacy: meta(obj).product_type || 'unknown' } };
      }
      if (obj.payment_status === 'paid') return settleAndPost(store, ref(obj), paymentDate, log, eventAt);
      if (obj.payment_status === 'unpaid') {
        const r = await processing(store, { group: groupOf(obj), session: obj.id, paymentIntent: obj.payment_intent || null }, log, eventAt);
        return { status: 'processed', outcome: r };
      }
      return { status: 'ignored', outcome: { reason: `payment_status ${obj.payment_status}` } };
    }
    case 'checkout.session.async_payment_succeeded':
      if (meta(obj).product_type !== 'assessment_payment') return { status: 'ignored', outcome: { reason: 'not an assessment' } };
      return settleAndPost(store, ref(obj), paymentDate, log, eventAt);
    case 'checkout.session.async_payment_failed': {
      if (meta(obj).product_type !== 'assessment_payment') return { status: 'ignored', outcome: { reason: 'not an assessment' } };
      const r = await store.markFailed({ group: groupOf(obj), session: obj.id, paymentIntent: obj.payment_intent || null, terminal: 'failed', reason: 'bank payment failed' });
      return { status: 'processed', outcome: await afterFailure(store, r, { ref: obj.payment_intent || obj.id, reason: 'bank payment failed (Checkout reported the bank debit did not complete)' }, log) };
    }
    case 'checkout.session.expired': {
      if (meta(obj).product_type !== 'assessment_payment') return { status: 'ignored', outcome: { reason: 'not an assessment' } };
      const r = await store.markFailed({ group: groupOf(obj), session: obj.id, paymentIntent: null, terminal: 'expired', reason: 'checkout expired' });
      return { status: 'processed', outcome: r };
    }
    case 'payment_intent.succeeded': {
      if (!isDirectAssessment(obj)) return { status: 'ignored', outcome: { reason: meta(obj).product_type === 'assessment_payment' ? 'checkout payment settles on its session events' : 'not a direct assessment payment' } };
      const r = await settleAndPost(store, { group: groupOf(obj), session: null, paymentIntent: obj.id, charge: obj.latest_charge || null }, paymentDate, log, eventAt);
      // Owner's live $1 verification: settled and posted like any payment, then
      // refunded at once through the normal refund path (charge.refunded then
      // reverses the ledger). Runs on a redelivery too; the store is idempotent.
      if (meta(obj).initiated_by === 'live_verification') {
        const refund = await store.refundLiveVerification({ group: groupOf(obj), paymentIntent: obj.id });
        return { ...r, outcome: { ...(r.outcome || {}), verification_refund: refund } };
      }
      return r;
    }
    case 'payment_intent.processing': {
      if (!isDirectAssessment(obj)) return { status: 'ignored', outcome: { reason: 'not a direct assessment payment' } };
      const r = await processing(store, { group: groupOf(obj), session: null, paymentIntent: obj.id }, log, eventAt);
      return { status: 'processed', outcome: r };
    }
    case 'payment_intent.canceled': {
      if (!isDirectAssessment(obj)) return { status: 'ignored', outcome: { reason: 'not a direct assessment payment' } };
      const r = await store.markFailed({ group: groupOf(obj), session: null, paymentIntent: obj.id, terminal: 'failed', reason: `payment cancelled (${obj.cancellation_reason || 'no reason'})` });
      return { status: 'processed', outcome: r };
    }
    case 'payment_intent.payment_failed': {
      // Funding-aware flow, bank payment: an ACH debit that fails after
      // processing is terminal (the money did not arrive).
      if (isDirectAssessment(obj) && piIsBank(obj)) {
        const lpe = obj.last_payment_error || {};
        const r = await store.markFailed({ group: groupOf(obj), session: null, paymentIntent: obj.id, terminal: 'failed',
          reason: lpe.message || 'bank payment failed' });
        return { status: 'processed', outcome: await afterFailure(store, r, { ref: obj.id, reason: lpe.message || 'bank payment failed', code: lpe.code || lpe.decline_code || null }, log) };
      }
      // A declined attempt inside Stripe Checkout is not the end of the payment:
      // the homeowner can try another card on the same page. Terminal outcomes
      // for an assessment come only from the session (expired, async failed).
      // Marking the group failed here sent a successful retry to review (G1,
      // Ed 2026-11-21). The decline reason stays on the event's outcome.
      if (meta(obj).product_type === 'assessment_payment') {
        return { status: 'processed', outcome: { action: 'attempt_failed', group: groupOf(obj),
          reason: (obj.last_payment_error && obj.last_payment_error.message) || 'payment failed' } };
      }
      const r = await store.markFailed({ group: groupOf(obj), session: null, paymentIntent: obj.id, terminal: 'failed',
        reason: (obj.last_payment_error && obj.last_payment_error.message) || 'payment failed' });
      if (r.action === 'unknown' || r.action === 'legacy') await store.legacyPaymentFailed(obj, event.id);
      return { status: 'processed', outcome: r };
    }
    case 'charge.refunded': {
      const payment = await store.findAssessmentByIntent(obj.payment_intent);
      if (!payment) { await store.legacyChargeRefunded(obj, event.id); return { status: 'processed', outcome: { legacy: true } }; }
      // A refund of everything but Bedrock's application fee is the whole assessment
      // (a homeowner-requested refund keeps the fee, refund_payment.js, Ed 2026-12-03).
      const feeKept = Number(obj.application_fee_amount) > 0 && Number(obj.amount_refunded) === Number(obj.amount) - Number(obj.application_fee_amount);
      const full = (obj.refunded === true && Number(obj.amount_refunded) === Number(obj.amount)) || feeKept;
      if (!full) {
        await store.flagReview(payment.id, `Partial refund ${obj.amount_refunded} of ${obj.amount} cents on ${obj.id}; not reversed automatically`);
        return { status: 'processed', outcome: { action: 'review', payment_id: payment.id } };
      }
      const r = await store.reversePayment(payment.id, { kind: 'refund', reason: `refund ${obj.id}`, reversalDate: paymentDate });
      if (r && (r.action === 'reversal_blocked' || r.action === 'review')) {
        await route(store, { kind: 'posting_failed', ref: `rev:${payment.id}`, payment_id: payment.id, reason: `Stripe refunded the payment (${obj.id}) but the ledger reversal did not post${r.reason ? `: ${r.reason}` : ''}` }, log);
      }
      return { status: 'processed', outcome: r };
    }
    case 'charge.dispute.created': {
      const payment = await store.findAssessmentByIntent(obj.payment_intent);
      if (!payment) return { status: 'ignored', outcome: { reason: 'no assessment payment for this dispute' } };
      const disputeEv = { kind: 'dispute', phase: 'opened', ref: obj.id, dispute_id: obj.id, payment_id: payment.id, amount_cents: Number(obj.amount),
        reason: obj.reason || null, due_by: (obj.evidence_details && obj.evidence_details.due_by) || null };
      if (Number(obj.amount) !== Number(payment.group_total_cents)) {
        await store.flagReview(payment.id, `Dispute ${obj.id} for ${obj.amount} cents (payment total ${payment.group_total_cents}); not reversed automatically`);
        const k = await route(store, { ...disputeEv, outcome: { reversal: `not reversed automatically: the dispute is ${obj.amount} cents of a ${payment.group_total_cents} cent payment` } }, log);
        return { status: 'processed', outcome: { action: 'review', payment_id: payment.id, kat: k } };
      }
      const r = await store.reversePayment(payment.id, { kind: 'chargeback', reason: `dispute ${obj.id}`, reversalDate: paymentDate });
      const recovery = await store.recoverDisputedFunds(payment.id, { chargeId: obj.charge, disputeId: obj.id });
      const k = await route(store, { ...disputeEv, outcome: { reversal: r && r.action, recovery: recovery && recovery.action } }, log);
      return { status: 'processed', outcome: { ...r, recovery, kat: k } };
    }
    case 'charge.dispute.closed': {
      const payment = await store.findAssessmentByIntent(obj.payment_intent);
      if (!payment) return { status: 'ignored', outcome: { reason: 'no assessment payment for this dispute' } };
      const closed = { kind: 'dispute', ref: obj.id, dispute_id: obj.id, payment_id: payment.id, amount_cents: Number(obj.amount), reason: obj.reason || null };
      if (obj.status === 'won') {
        await store.flagReview(payment.id, `Dispute ${obj.id} won: funds returned; Kat re-credits the homeowner (her objective for this dispute)`);
        const k = await route(store, { ...closed, phase: 'won' }, log);
        return { status: 'processed', outcome: { action: 'review', payment_id: payment.id, kat: k } };
      }
      if (obj.status === 'lost') {
        const k = await route(store, { ...closed, phase: 'lost' }, log);
        return { status: 'processed', outcome: { action: 'none', dispute_status: obj.status, kat: k } };
      }
      return { status: 'processed', outcome: { action: 'none', dispute_status: obj.status } };
    }
    case 'payout.paid':
    case 'payout.failed': {
      // Only an association's own payout (a connected-account delivery) is staged;
      // Bedrock's platform payouts are not association money.
      if (!event.account) return { status: 'ignored', outcome: { reason: 'platform payout, not an association account' } };
      if (typeof store.stagePayout !== 'function') return { status: 'ignored', outcome: { reason: 'payout staging not available' } };
      const r = event.type === 'payout.paid' ? await store.stagePayout(obj, event.account) : await store.failPayout(obj, event.account);
      const problem = payoutProblem(event.type, obj, r);
      if (problem) {
        const k = await route(store, { kind: 'payout_mismatch', ref: obj.id, payout_id: obj.id, community_id: r.community_id || null, amount_cents: Number(obj.amount), detail: problem }, log);
        return { status: 'processed', outcome: { ...r, kat: k } };
      }
      return { status: 'processed', outcome: r };
    }
    case 'account.updated':
      await store.accountUpdated(obj);
      return { status: 'processed', outcome: { account: obj.id } };
    default:
      return { status: 'ignored', outcome: { reason: 'unhandled event type' } };
  }
}

// PURE. Why a payout needs Kat, or null when it tied.
function payoutProblem(type, payout, r) {
  if (!r) return null;
  if (type === 'payout.failed') return r.action === 'failed' ? `the payout failed (${payout.failure_code || 'no code'}: ${payout.failure_message || 'no reason given'}); ${r.rows || 0} staged component(s) marked failed` : null;
  if (r.action !== 'staged') return r.action === 'unknown_account' ? `the payout's Stripe account matches ${r.communities} associations, so it was not staged` : null;
  const parts = [];
  if (r.ties === false) parts.push(`its components net ${r.net_cents} cents but the payout is ${r.payout_amount_cents} cents`);
  if (r.unresolved > 0) parts.push(`${r.unresolved} of ${r.components} component(s) do not tie to one of our payments or full reversals`);
  return parts.length ? parts.join('; ') : null;
}

// A failed bank payment: an ACH return (never credited) is Kat's to confirm; a failure Stripe reports
// after we settled is a payment on the books that may not be real money.
async function afterFailure(store, r, { ref, reason, code = null }, log) {
  if (!r || !r.payment_id) return r;
  if (r.action === 'failed') return { ...r, kat: await route(store, { kind: 'ach_return', ref, payment_id: r.payment_id, reason, code }, log) };
  if (r.action === 'settled_needs_review') return { ...r, kat: await route(store, { kind: 'posting_failed', ref: `fail:${r.payment_id}`, payment_id: r.payment_id, reason: `Stripe reported the payment failed after it settled and posted (${reason}); the credit may not be backed by money` }, log) };
  return r;
}

async function settleAndPost(store, { group, session, paymentIntent, charge }, paymentDate, log = console, submittedAt = null) {
  await submitted(store, { group, session, paymentIntent }, submittedAt, log);
  const s = await store.settle({ group, session, paymentIntent, charge });
  if (s.action === 'review' && s.payment_id) {
    const k = await route(store, { kind: 'posting_failed', ref: `review:${s.payment_id}`, payment_id: s.payment_id, reason: `Stripe reported the payment succeeded after it was recorded ${s.state || 'failed'}; it was held for review, not credited` }, log);
    return { status: 'processed', outcome: { ...s, kat: k } };
  }
  if (s.action !== 'post') {
    // 'done' = already settled (a replay or a second event for the same payment): the
    // receipt claim makes this a no-op if it was sent; it finishes one that was not.
    const n = s.action === 'done' ? await notice(store, s.payment_id, 'receipt', log) : null;
    return { status: 'processed', outcome: n ? { ...s, receipt: n } : s };
  }
  const posted = await store.postPayment(s.payment_id, { paymentDate });
  const k = posted && posted.posting === 'blocked'
    ? await route(store, { kind: 'posting_failed', ref: `post:${s.payment_id}`, payment_id: s.payment_id, reason: `posting blocked: ${posted.reason || posted.role || 'see the payment'}` }, log) : null;
  const n = await notice(store, s.payment_id, 'receipt', log);
  return { status: 'processed', outcome: { ...s, posting: posted, ...(n ? { receipt: n } : {}), ...(k ? { kat: k } : {}) } };
}

// Claim -> handle -> finish. Returns { http, body } for the webhook route.
async function processWebhookEvent(event, { store, mode, log = console }) {
  const claim = await store.claimEvent(event);
  if (claim === 'done') return { http: 200, body: { received: true, duplicate: true } };
  if (claim === 'busy') return { http: 409, body: { error: 'event_in_progress' } };
  try {
    const r = await handleStripeEvent(event, { store, mode, log });
    await store.finishEvent(event.id, r.status, null, r.outcome || null);
    return { http: 200, body: { received: true } };
  } catch (e) {
    log.error(`[payments] webhook ${event.type} ${event.id} failed:`, e.message);
    try { await store.finishEvent(event.id, 'failed', String(e.message || e).slice(0, 1000), null); }
    catch (fe) { log.error('[payments] could not record event failure:', fe.message); }
    return { http: 500, body: { error: 'handler_failed' } };
  }
}

module.exports = { handleStripeEvent, processWebhookEvent, centralDate, effectivePaymentDate, payoutProblem };
