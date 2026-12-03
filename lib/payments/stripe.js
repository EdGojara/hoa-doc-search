// ============================================================================
// lib/payments/stripe.js — Stripe Connect integration
// ----------------------------------------------------------------------------
// Bedrock-as-platform, each HOA as a connected Express account. Charges split
// at checkout: HOA-portion line items route to the HOA's connected account
// (settle to HOA bank), Bedrock-portion line items stay as platform fee (settle
// to Bedrock's bank). Anti-commingling per project_payment_rails.md — no
// shared float, no manual disbursement, no fiduciary exposure.
//
// Implementation uses raw fetch + crypto (same pattern as lib/notifications/email.js)
// — no npm install needed. If Stripe API surface grows beyond what's wrapped
// here, swap to the official stripe npm package at that point.
//
// Env vars expected:
//   STRIPE_SECRET_KEY       — platform account secret (sk_live_ or sk_test_)
//   STRIPE_WEBHOOK_SECRET   — webhook signing secret (whsec_)
//
// Safe-fallback: if not configured, every function returns {ok:false, skipped:true}.
// Calls are inert until env vars land in Render — same lifecycle pattern as Resend.
// ============================================================================

const crypto = require('crypto');

const STRIPE_API = 'https://api.stripe.com/v1';

// "Can we call the Stripe API?" — needs only the secret key. Onboarding,
// checkout, refunds, account lookups all work with just this. The webhook
// secret is a SEPARATE concern (webhookReady) used only to verify inbound
// webhooks, which Stripe doesn't send until we register an endpoint.
function isConfigured() {
  return !!process.env.STRIPE_SECRET_KEY;
}
function webhookReady() {
  return !!process.env.STRIPE_WEBHOOK_SECRET;
}

// ----------------------------------------------------------------------------
// Internal — POST to Stripe with optional Stripe-Account header (Connect)
// ----------------------------------------------------------------------------
async function stripePost(path, params, opts = {}) {
  const headers = {
    'Authorization': `Bearer ${process.env.STRIPE_SECRET_KEY}`,
    'Content-Type': 'application/x-www-form-urlencoded',
  };
  // Connect: act AS a connected account. Used for retrieving HOA-account info
  // and refunds that originate from the connected account.
  if (opts.stripeAccount) headers['Stripe-Account'] = opts.stripeAccount;
  if (opts.idempotencyKey) headers['Idempotency-Key'] = opts.idempotencyKey;

  const body = encodeStripeParams(params);
  const r = await fetch(`${STRIPE_API}${path}`, { method: 'POST', headers, body });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = data?.error?.message || `HTTP ${r.status}`;
    const err = new Error(msg);
    err.stripeCode = data?.error?.code;
    err.stripeType = data?.error?.type;
    // A declined confirm returns 402 with the PaymentIntent it left behind.
    err.paymentIntent = data?.error?.payment_intent || null;
    err.declineCode = data?.error?.decline_code || null;
    throw err;
  }
  return data;
}

async function stripeGet(path, opts = {}) {
  const headers = { 'Authorization': `Bearer ${process.env.STRIPE_SECRET_KEY}` };
  if (opts.stripeAccount) headers['Stripe-Account'] = opts.stripeAccount;
  const r = await fetch(`${STRIPE_API}${path}`, { headers });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const err = new Error(data?.error?.message || `HTTP ${r.status}`);
    err.stripeCode = data?.error?.code;
    err.stripeType = data?.error?.type;
    err.httpStatus = r.status;
    throw err;
  }
  return data;
}

// Stripe wants nested params flattened to form-urlencoded. e.g.,
// { line_items: [{ price_data: { product: 'X' }}] } → line_items[0][price_data][product]=X
function encodeStripeParams(obj, prefix) {
  const parts = [];
  for (const [key, value] of Object.entries(obj || {})) {
    if (value === null || value === undefined) continue;
    const k = prefix ? `${prefix}[${key}]` : key;
    if (Array.isArray(value)) {
      value.forEach((v, i) => {
        if (typeof v === 'object' && v !== null) {
          parts.push(encodeStripeParams(v, `${k}[${i}]`));
        } else {
          parts.push(`${encodeURIComponent(`${k}[${i}]`)}=${encodeURIComponent(v)}`);
        }
      });
    } else if (typeof value === 'object') {
      parts.push(encodeStripeParams(value, k));
    } else {
      parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(value)}`);
    }
  }
  return parts.filter(Boolean).join('&');
}

// ============================================================================
// createCheckoutSession
// ----------------------------------------------------------------------------
// Builds a Stripe Connect Checkout Session for a multi-fee transaction.
//
// Architecture: "destination charges with application fee."
//   - All line items charge the homeowner's card in ONE transaction
//   - The full amount lands in the HOA's connected account
//   - Bedrock's portion (sum of management_company line items) is automatically
//     transferred back to Bedrock's platform account via application_fee_amount
//   - Net effect: HOA bank gets HOA fees; Bedrock bank gets management fees;
//     no co-mingling at any point
//
// Args:
//   - fees: [{ label, amount_cents, payee, fee_type }]
//   - connectedAccountId: HOA's acct_xxx (required when any fee has payee=community_association)
//   - customer: { email, name }
//   - reference: rental reference number (used as Stripe metadata + descriptor)
//   - productType, productId: for webhook → DB matching
//   - successUrl, cancelUrl: where to redirect after Checkout
//   - communityName, communityId: for metadata
//
// Returns: { ok, session_id, checkout_url, ...} or { ok:false, skipped:true } if not configured
// ============================================================================
async function createCheckoutSession(opts) {
  // Demo isolation boundary FIRST: a demo-org money action never reaches Stripe.
  {
    // The payment-sandbox lot (test key only) is the one demo exception; see lib/payments/payment_sandbox.js.
    const _g = await require('../demo/outbound_guard').guardOutbound({ channel: 'stripe:checkout', communityId: (opts && opts.communityId) || null, to: (opts && opts.customer && opts.customer.email) || null, summary: (opts && (opts.reference || opts.productType)) || null,
      sandboxPropertyId: (opts && opts.productType === 'assessment_payment' && opts.productId) || null });
    if (_g.blocked) return { ok: false, suppressed: true, reason: _g.reason };
  }
  if (!isConfigured()) {
    return { ok: false, skipped: true, error: 'stripe_not_configured' };
  }
  const {
    fees = [],
    connectedAccountId,
    customer = {},
    reference,
    productType,
    productId,
    successUrl,
    cancelUrl,
    communityName,
    communityId,
    statementDescriptor,
  } = opts;

  if (!fees.length) return { ok: false, error: 'no fees to charge' };
  if (!successUrl || !cancelUrl) return { ok: false, error: 'success_url and cancel_url are required' };

  // Sum the management-company portion → application fee (kept by Bedrock)
  const platformFeeCents = fees
    .filter((f) => f.payee === 'management_company')
    .reduce((sum, f) => sum + f.amount_cents, 0);

  // If any HOA-side fee exists, connectedAccountId must be set
  const hasHoaFee = fees.some((f) => f.payee === 'community_association');
  if (hasHoaFee && !connectedAccountId) {
    return { ok: false, error: 'community has no connected Stripe account configured' };
  }

  // Build line items (one per fee)
  const lineItems = fees.map((f) => ({
    quantity: 1,
    price_data: {
      currency: 'usd',
      unit_amount: f.amount_cents,
      product_data: {
        name: f.label,
        description: f.fee_type === 'security_deposit'
          ? 'Refundable security deposit'
          : f.fee_type === 'av_equipment_deposit'
          ? 'Refundable AV equipment deposit'
          : undefined,
      },
    },
  }));

  // Checkout Session params
  const params = {
    mode: 'payment',
    success_url: successUrl,
    cancel_url: cancelUrl,
    line_items: lineItems,
    customer_email: customer.email || undefined,
    submit_type: 'pay',
    // Payment rails: default to card (Stripe's default). Callers can pass
    // ['us_bank_account'] for ACH or ['card','us_bank_account'] to offer both —
    // ACH is the low-cost rail for HOA assessments (0.8%, $5 cap).
    ...(opts.paymentMethodTypes && opts.paymentMethodTypes.length
      ? { payment_method_types: opts.paymentMethodTypes }
      : {}),
    payment_intent_data: {
      // Statement descriptor SUFFIX — what appears next to the merchant's name
      // on the homeowner's card statement.
      //
      // With on_behalf_of set below, the ASSOCIATION's name leads, so this
      // should say what the charge was FOR rather than repeat who it went to.
      // "WATERVIEW ESTATES* CLUBHOUSE" is readable three weeks later on a
      // statement; "WATERVIEW ESTATES* WATERVIEW" tells the homeowner nothing
      // they did not already know, on the one line they get to explain a
      // charge they may not recognise. (Ed 2026-08-21.)
      statement_descriptor_suffix: require('./brand').statementSuffix(
        opts.chargeFor || (productType === 'amenity_rental' ? 'AMENITY RENTAL' : statementDescriptor || 'PAYMENT'),
      ),
      metadata: {
        product_type: productType || '',
        product_id: productId || '',
        reference_number: reference || '',
        community_id: communityId || '',
        community_name: communityName || '',
        // Identity captured server-side at checkout (payment group, owner
        // tenure, Trusted account #): lets every webhook find its own rows.
        ...(opts.extraMetadata || {}),
      },
    },
    metadata: {
      product_type: productType || '',
      product_id: productId || '',
      reference_number: reference || '',
      community_id: communityId || '',
      ...(opts.extraMetadata || {}),
    },
  };

  // Stripe Connect routing: destination charge with application fee
  if (hasHoaFee) {
    params.payment_intent_data.transfer_data = { destination: connectedAccountId };
    if (platformFeeCents > 0) {
      params.payment_intent_data.application_fee_amount = platformFeeCents;
    }

    // The ASSOCIATION is the merchant, not Bedrock.
    //
    // Ed 2026-08-21, seeing the live sandbox checkout page: "why is that, why
    // can't we have payment going to the association." The money already went
    // to the association — transfer_data above sends it straight to their own
    // connected account and it never sits in a Bedrock balance. What was wrong
    // was whose NAME was on it.
    //
    // In a destination charge the charge is created on the PLATFORM account and
    // then transferred, so Stripe treats Bedrock as the merchant unless told
    // otherwise. The homeowner's checkout page read "Pay Bedrock Association
    // Management LLC" for a Waterview clubhouse rental, and their card statement
    // would have led with Bedrock too.
    //
    // on_behalf_of names the connected account as the settlement merchant:
    //   - the association's legal name on the checkout page and the statement
    //   - the association's account bears dispute liability
    //   - the association's country/currency settings govern the charge
    //
    // The second one is the substantive change, and it is the correct answer.
    // The rental agreement is between the renter and the ASSOCIATION; Bedrock
    // signs it as managing agent, in a representative capacity. A disputed $400
    // deposit should be defended by the party to that agreement, on their own
    // account, out of their own money — not by their agent. This is the same
    // distinction Ed draws when he signs a landscape contract "Bedrock, as
    // managing agent for..." rather than in his own name.
    params.payment_intent_data.on_behalf_of = connectedAccountId;
  }
  // If ONLY management-company fees (no HOA portion), don't set transfer_data —
  // the whole amount stays on the platform account.

  try {
    const session = await stripePost('/checkout/sessions', params);
    return {
      ok: true,
      session_id: session.id,
      checkout_url: session.url,
      payment_intent: session.payment_intent || null,
      platform_fee_cents: platformFeeCents,
      destination: hasHoaFee ? connectedAccountId : null,
    };
  } catch (err) {
    return { ok: false, error: err.message, stripeCode: err.stripeCode, stripeType: err.stripeType };
  }
}

// ============================================================================
// createConnectedAccount — one Express account per HOA (the per-association
// "sub-account" so funds route to that HOA's own bank, never pooled).
// Requests card + ACH + transfers capabilities. Returns { ok, account_id }.
// ============================================================================
async function createConnectedAccount(opts = {}) {
  if (!isConfigured()) return { ok: false, skipped: true };
  const { communityId, communityName, email } = opts;
  // Demo isolation boundary: never create a real Stripe account for a demo org.
  const _g = await require('../demo/outbound_guard').guardOutbound({ channel: 'stripe:account', communityId: communityId || null, to: email || null, summary: communityName || null });
  if (_g.blocked) return { ok: false, suppressed: true, reason: _g.reason };
  const params = {
    type: 'express',
    country: 'US',
    email: email || undefined,
    business_type: 'company',
    'capabilities[card_payments][requested]': 'true',
    'capabilities[transfers][requested]': 'true',
    'capabilities[us_bank_account_ach_payments][requested]': 'true',
    'business_profile[name]': communityName || undefined,
    'business_profile[mcc]': '6513', // real estate agents/managers — closest MCC for HOA dues
    'metadata[community_id]': communityId || '',
    'metadata[community_name]': communityName || '',
  };
  try {
    const acct = await stripePost('/accounts', params);
    return { ok: true, account_id: acct.id, details_submitted: !!acct.details_submitted, charges_enabled: !!acct.charges_enabled };
  } catch (err) {
    return { ok: false, error: err.message, stripeCode: err.stripeCode };
  }
}

// ============================================================================
// createAccountLink — the hosted onboarding URL the HOA board completes (bank +
// KYC). type=account_onboarding. Returns { ok, url } (single-use, expires).
// ============================================================================
async function createAccountLink(opts = {}) {
  if (!isConfigured()) return { ok: false, skipped: true };
  const { accountId, refreshUrl, returnUrl } = opts;
  if (!accountId || !refreshUrl || !returnUrl) return { ok: false, error: 'accountId, refreshUrl, returnUrl required' };
  try {
    const link = await stripePost('/account_links', {
      account: accountId, refresh_url: refreshUrl, return_url: returnUrl, type: 'account_onboarding',
    });
    return { ok: true, url: link.url, expires_at: link.expires_at };
  } catch (err) {
    return { ok: false, error: err.message, stripeCode: err.stripeCode };
  }
}

// ============================================================================
// retrieveAccount — current onboarding/capability status of a connected account.
// ============================================================================
async function retrieveAccount(accountId) {
  if (!isConfigured()) return { ok: false, skipped: true };
  try {
    const a = await stripeGet(`/accounts/${encodeURIComponent(accountId)}`);
    return {
      ok: true,
      account_id: a.id,
      details_submitted: !!a.details_submitted,
      charges_enabled: !!a.charges_enabled,
      payouts_enabled: !!a.payouts_enabled,
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// ============================================================================
// SANDBOX ONLY — prefill an Express account with Stripe's documented test KYC
// via the API, which accepts test values (e.g. SSN 000000000) the hosted form's
// client-side validation rejects. Enables charges without clicking the form.
// ============================================================================
async function updateAccount(accountId, params) {
  if (!isConfigured()) return { ok: false, skipped: true };
  try { return { ok: true, account: await stripePost(`/accounts/${encodeURIComponent(accountId)}`, params) }; }
  catch (err) { return { ok: false, error: err.message, stripeCode: err.stripeCode }; }
}
async function createPerson(accountId, params) {
  if (!isConfigured()) return { ok: false, skipped: true };
  try { return { ok: true, person: await stripePost(`/accounts/${encodeURIComponent(accountId)}/persons`, params) }; }
  catch (err) { return { ok: false, error: err.message, stripeCode: err.stripeCode }; }
}
async function createExternalAccount(accountId, params) {
  if (!isConfigured()) return { ok: false, skipped: true };
  try { return { ok: true, external_account: await stripePost(`/accounts/${encodeURIComponent(accountId)}/external_accounts`, params) }; }
  catch (err) { return { ok: false, error: err.message, stripeCode: err.stripeCode }; }
}
async function retrieveAccountRequirements(accountId) {
  if (!isConfigured()) return { ok: false };
  try {
    const a = await stripeGet(`/accounts/${encodeURIComponent(accountId)}`);
    return {
      ok: true,
      charges_enabled: !!a.charges_enabled,
      payouts_enabled: !!a.payouts_enabled,
      details_submitted: !!a.details_submitted,
      currently_due: (a.requirements && a.requirements.currently_due) || [],
      past_due: (a.requirements && a.requirements.past_due) || [],
      eventually_due: (a.requirements && a.requirements.eventually_due) || [],
      pending_verification: (a.requirements && a.requirements.pending_verification) || [],
      disabled_reason: a.requirements && a.requirements.disabled_reason,
    };
  } catch (err) {
    // missing: Stripe says this id does not exist for this key (e.g. a TEST
    // account read with a LIVE key). See lib/payments/connected_account_check.js.
    const missing = err.httpStatus === 404 || err.stripeCode === 'resource_missing' || err.stripeCode === 'account_invalid';
    return { ok: false, error: err.message, stripeCode: err.stripeCode, httpStatus: err.httpStatus, missing };
  }
}

// ============================================================================
// listExternalBankAccounts: the connected account's payout bank accounts, READ
// ONLY, for the payout bank check (lib/payments/payout_bank_check.js). Stripe
// returns only last4 / bank_name for an account; nothing else is kept.
// ============================================================================
async function listExternalBankAccounts(accountId) {
  if (!isConfigured() || !accountId) return { ok: false };
  try {
    const list = await stripeGet(`/accounts/${encodeURIComponent(accountId)}/external_accounts?object=bank_account&limit=10`);
    return { ok: true, data: (list.data || []).map((x) => ({ object: x.object, last4: x.last4, bank_name: x.bank_name || null,
      default_for_currency: x.default_for_currency === true, status: x.status || null, currency: x.currency || null })) };
  } catch (err) {
    return { ok: false, error: err.message, stripeCode: err.stripeCode, httpStatus: err.httpStatus };
  }
}

// ============================================================================
// findConnectedAccountByCommunity — recover an already-created account when our
// DB lost the link (e.g. a store failure). Matches on the metadata.community_id
// we stamp at creation, so re-running onboarding never makes a duplicate.
// ============================================================================
async function findConnectedAccountByCommunity(communityId) {
  if (!isConfigured() || !communityId) return { ok: false, account_id: null };
  try {
    const list = await stripeGet('/accounts?limit=100');
    const match = (list.data || []).find((a) => a.metadata && String(a.metadata.community_id) === String(communityId));
    return {
      ok: true,
      account_id: match ? match.id : null,
      details_submitted: match ? !!match.details_submitted : false,
      charges_enabled: match ? !!match.charges_enabled : false,
    };
  } catch (err) {
    return { ok: false, account_id: null, error: err.message };
  }
}

// ============================================================================
// retrieveSession — used by success_url page to confirm session completed
// ============================================================================
async function retrieveSession(sessionId) {
  if (!isConfigured()) return { ok: false, skipped: true };
  try {
    const session = await stripeGet(`/checkout/sessions/${encodeURIComponent(sessionId)}`);
    return { ok: true, session };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// ============================================================================
// refund
// ----------------------------------------------------------------------------
// Refund a payment (full or partial). For Stripe Connect destination charges,
// the refund originates from the connected account (where the money lives) —
// we must pass Stripe-Account header so Stripe knows to debit the HOA's balance
// (not Bedrock's platform balance) for that portion.
//
// Args:
//   - paymentIntentId: pi_xxx
//   - amountCents: amount to refund (omit for full refund)
//   - connectedAccountId: HOA acct_xxx (required if the original charge was HOA-side)
//   - reverseTransfer: true → also reverse the application fee back to the connected account
//                      false → Bedrock keeps the platform fee even on refund (default for cancellations)
//   - reason: 'requested_by_customer' | 'duplicate' | 'fraudulent' | string
// ============================================================================
/**
 * Refund a charge.
 *
 * DESTINATION CHARGES REFUND ON THE PLATFORM, NOT THE CONNECTED ACCOUNT.
 *
 * Found 2026-08-22, tracing the money on the first live-path booking. Every
 * clubhouse reservation carries a $400 refundable deposit, so this is the most
 * frequently exercised money path in the whole feature — and it had never run,
 * because no payment had ever completed.
 *
 * Two faults, both from treating a destination charge like a direct one:
 *
 *  1. The refund was created with stripeAccount = the ASSOCIATION's account.
 *     We create the charge on Bedrock's platform account and transfer onward,
 *     so the PaymentIntent belongs to the platform. The association's account
 *     has never heard of it, and Stripe answers "No such payment_intent" —
 *     a homeowner waiting on a $400 deposit, and an error naming an object
 *     nobody would think to look for.
 *
 *  2. reverse_transfer was never passed. Without it the refund is paid out of
 *     the PLATFORM balance while the association keeps the money it was
 *     transferred. Bedrock would fund a $400 refund of the association's own
 *     deposit, and nothing would say so.
 *
 * refundApplicationFee is a genuine judgement, so the caller must state it:
 *
 *   deposit returned after the event   the rental happened, Bedrock earned its
 *                                      management fee -> keep it (false)
 *   booking cancelled entirely         no service was rendered -> give it back
 *                                      (true), and Bedrock absorbs Stripe's
 *                                      processing fee, which Stripe keeps on
 *                                      refunds either way
 */
async function refund(opts = {}) {
  if (!isConfigured()) return { ok: false, skipped: true };
  const {
    paymentIntentId, amountCents, connectedAccountId, reason,
    reverseTransfer, refundApplicationFee, directCharge, idempotencyKey,
  } = opts;
  if (!paymentIntentId) return { ok: false, error: 'paymentIntentId required' };

  // Demo isolation boundary.
  const _g = await require('../demo/outbound_guard').guardOutbound({ channel: 'stripe:refund', communityId: opts.communityId || null, summary: reason || null });
  if (_g.blocked) return { ok: false, suppressed: true, reason: _g.reason };

  const params = {
    payment_intent: paymentIntentId,
  };
  if (amountCents) params.amount = amountCents;
  if (reason) params.reason = reason;

  // A destination charge (anything with a connected account that is not an
  // explicit direct charge) refunds on the platform and pulls the transfer back.
  const isDestination = !directCharge && !!connectedAccountId;
  if (isDestination || reverseTransfer) params.reverse_transfer = 'true';
  if (refundApplicationFee) params.refund_application_fee = 'true';

  try {
    const r = await stripePost('/refunds', params, {
      // Only a DIRECT charge lives on the connected account. Scoping a
      // destination-charge refund there is what broke this.
      stripeAccount: (directCharge && connectedAccountId) || undefined,
      idempotencyKey: idempotencyKey || undefined,
    });
    return {
      ok: true,
      refund_id: r.id,
      amount_cents: r.amount,
      status: r.status,
    };
  } catch (err) {
    return { ok: false, error: err.message, stripeCode: err.stripeCode };
  }
}

// ============================================================================
// verifyWebhookSignature
// ----------------------------------------------------------------------------
// Stripe signs every webhook with a timestamped HMAC-SHA256. Standard scheme:
//   header: 'Stripe-Signature: t=1490000000,v1=signature'
//   signed_payload = `${timestamp}.${raw_body}`
//   expected = HMAC-SHA256(STRIPE_WEBHOOK_SECRET, signed_payload)
//   verify v1 == expected
// Reject events older than 5 minutes (Stripe's recommended tolerance).
// ============================================================================
function verifyWebhookSignature(rawBody, sigHeader, secret) {
  if (!rawBody || !sigHeader || !secret) return { ok: false, error: 'missing inputs' };
  const parts = String(sigHeader).split(',').reduce((acc, p) => {
    const [k, v] = p.split('=');
    if (k && v) acc[k.trim()] = v.trim();
    return acc;
  }, {});
  const timestamp = parts.t;
  const sig = parts.v1;
  if (!timestamp || !sig) return { ok: false, error: 'bad signature header' };

  const age = Math.floor(Date.now() / 1000) - Number(timestamp);
  if (Number.isNaN(age) || age > 300) {
    return { ok: false, error: `signature timestamp too old (${age}s)` };
  }

  const signedPayload = `${timestamp}.${typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8')}`;
  const expected = crypto.createHmac('sha256', secret).update(signedPayload).digest('hex');
  try {
    const match = crypto.timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(expected, 'hex'));
    if (!match) return { ok: false, error: 'signature mismatch' };
    return { ok: true };
  } catch (_) {
    return { ok: false, error: 'signature length mismatch' };
  }
}

// ---------------------------------------------------------------------------
// Autopay: a stored payment method, then charges raised off-session for the
// real amount (Ed 2026-11-21).
//
// Everything here runs ON THE PLATFORM, the same Connect shape as every other
// assessment payment: the Customer and its saved PaymentMethod live on Bedrock's
// platform account, the SetupIntent is created with on_behalf_of = the
// association's connected account (so the card network and the ACH mandate name
// the association as the merchant), and each charge is a destination charge
// (createAssessmentPaymentIntent with offSession). The money still never lands
// in Bedrock's balance: transfer_data.destination sends it to the association,
// and only the disclosed processing fee stays as the application fee.
// ---------------------------------------------------------------------------

/** Customer on the platform account. */
async function createCustomer(opts = {}) {
  if (!isConfigured()) return { ok: false, skipped: true };
  const params = {};
  if (opts.email) params.email = opts.email;
  if (opts.name) params.name = opts.name;
  if (opts.metadata) params.metadata = opts.metadata;
  try {
    const c = await stripePost('/customers', params, { idempotencyKey: opts.idempotencyKey || undefined });
    return { ok: true, id: c.id };
  } catch (err) { return { ok: false, error: err.message, stripeCode: err.stripeCode }; }
}

/**
 * Checkout in SETUP mode on the platform: no money moves; the homeowner
 * authorises future debits. Stripe's page collects the ACH authorisation
 * wording NACHA requires (and the card's off-session consent), which is why the
 * mandate is collected through Stripe rather than a checkbox of our own.
 * on_behalf_of binds the saved method and mandate to the association.
 */
async function createSetupSession(opts = {}) {
  if (!isConfigured()) return { ok: false, skipped: true };
  if (!opts.onBehalfOf) return { ok: false, error: 'on_behalf_of (the association connected account) is required' };
  const types = Array.isArray(opts.paymentMethodTypes) && opts.paymentMethodTypes.length ? opts.paymentMethodTypes : ['card', 'us_bank_account'];
  const params = {
    mode: 'setup',
    currency: 'usd',
    customer: opts.customerId,
    success_url: opts.successUrl,
    cancel_url: opts.cancelUrl,
    payment_method_types: types,
    setup_intent_data: { on_behalf_of: opts.onBehalfOf, metadata: opts.metadata || undefined },
  };
  if (types.includes('us_bank_account')) params.payment_method_options = { us_bank_account: { verification_method: 'instant' } };
  if (opts.metadata) params.metadata = opts.metadata;
  try {
    const s = await stripePost('/checkout/sessions', params, { idempotencyKey: opts.idempotencyKey || undefined });
    return { ok: true, id: s.id, url: s.url };
  } catch (err) { return { ok: false, error: err.message, stripeCode: err.stripeCode }; }
}

/** Read back a completed setup session (platform): the SetupIntent and its PaymentMethod. */
async function retrieveSetupSession(sessionId) {
  if (!isConfigured()) return { ok: false, skipped: true };
  try {
    const s = await stripeGet(`/checkout/sessions/${encodeURIComponent(sessionId)}?expand[]=setup_intent&expand[]=setup_intent.payment_method`);
    const si = (s.setup_intent && typeof s.setup_intent === 'object') ? s.setup_intent : null;
    const pm = si && si.payment_method && typeof si.payment_method === 'object' ? si.payment_method : null;
    return { ok: true, session: { id: s.id, status: s.status, customer: s.customer || null, metadata: s.metadata || {} },
      setup_intent: si ? { id: si.id, status: si.status, on_behalf_of: si.on_behalf_of || null, mandate: si.mandate || null, customer: si.customer || null } : null,
      payment_method: pm };
  } catch (err) { return { ok: false, error: err.message, stripeCode: err.stripeCode }; }
}

// ============================================================================
// recoverDisputedTransfer — a dispute on a destination charge debits the
// PLATFORM. Pull the association's share back from its connected account by
// reversing part of the charge's transfer. Idempotent per dispute.
// ============================================================================
async function recoverDisputedTransfer({ chargeId, amountCents, disputeId }) {
  if (!isConfigured()) return { ok: false, skipped: true };
  if (!chargeId || !(amountCents > 0)) return { ok: false, error: 'charge and amount required' };
  try {
    const ch = await stripeGet(`/charges/${encodeURIComponent(chargeId)}`);
    const transfer = typeof ch.transfer === 'string' ? ch.transfer : (ch.transfer && ch.transfer.id);
    if (!transfer) return { ok: false, error: 'charge has no transfer to reverse' };
    const r = await stripePost(`/transfers/${encodeURIComponent(transfer)}/reversals`,
      { amount: amountCents, metadata: { dispute_id: disputeId || '', reason: 'chargeback' } },
      { idempotencyKey: `dispute-recover-${disputeId || chargeId}` });
    return { ok: true, transfer_id: transfer, reversal_id: r.id, amount_cents: r.amount };
  } catch (err) {
    return { ok: false, error: err.message, stripeCode: err.stripeCode };
  }
}


// ============================================================================
// reverseChargeTransfer: pull an exact amount of a destination charge's transfer
// back from the association's connected account (Ed 2026-12-03, refunds that
// keep Bedrock's fee). A refund with reverse_transfer reverses the transfer only
// in PROPORTION to the refund (refund / charge), so refunding just the
// assessment that way would leave part of it with the association and Bedrock
// would fund the rest. Idempotent per key.
// ============================================================================
async function reverseChargeTransfer({ paymentIntentId, amountCents, idempotencyKey, metadata = {} }) {
  if (!isConfigured()) return { ok: false, skipped: true };
  if (!paymentIntentId || !(amountCents > 0)) return { ok: false, error: 'payment intent and amount required' };
  try {
    const pi = await stripeGet(`/payment_intents/${encodeURIComponent(paymentIntentId)}?expand[]=latest_charge`);
    const ch = pi && pi.latest_charge && typeof pi.latest_charge === 'object' ? pi.latest_charge : null;
    const transfer = ch && (typeof ch.transfer === 'string' ? ch.transfer : (ch.transfer && ch.transfer.id));
    if (!transfer) return { ok: false, error: 'charge has no transfer to reverse' };
    const r = await stripePost(`/transfers/${encodeURIComponent(transfer)}/reversals`,
      { amount: amountCents, metadata }, { idempotencyKey: idempotencyKey || undefined });
    return { ok: true, transfer_id: transfer, reversal_id: r.id, amount_cents: r.amount };
  } catch (err) {
    return { ok: false, error: err.message, stripeCode: err.stripeCode };
  }
}

// ============================================================================
// Funding-aware assessment payments (Payment Element, server-side confirm).
// Same Connect shape as createCheckoutSession: a DESTINATION charge on the
// platform, on_behalf_of + transfer_data.destination = the association's
// connected account, Bedrock's fee = application_fee_amount. Used only by
// lib/payments/assessment_intent.js, which decides every amount.
// ============================================================================
async function retrievePaymentMethod(paymentMethodId) {
  if (!isConfigured()) return { ok: false, skipped: true };
  try {
    const pm = await stripeGet(`/payment_methods/${encodeURIComponent(paymentMethodId)}`);
    return { ok: true, payment_method: pm };
  } catch (err) { return { ok: false, error: err.message }; }
}

async function retrievePaymentIntent(paymentIntentId) {
  if (!isConfigured()) return { ok: false, skipped: true };
  try {
    return { ok: true, payment_intent: await stripeGet(`/payment_intents/${encodeURIComponent(paymentIntentId)}`) };
  } catch (err) { return { ok: false, error: err.message }; }
}

async function cancelPaymentIntent(paymentIntentId, reason = 'abandoned') {
  if (!isConfigured()) return { ok: false, skipped: true };
  try {
    const pi = await stripePost(`/payment_intents/${encodeURIComponent(paymentIntentId)}/cancel`, { cancellation_reason: reason });
    return { ok: true, payment_intent: pi };
  } catch (err) { return { ok: false, error: err.message, stripeCode: err.stripeCode }; }
}

// opts: { amountCents, applicationFeeCents, connectedAccountId, paymentMethodId,
//   methodKind: 'card'|'us_bank_account', chargeFor, description, metadata,
//   returnUrl, mandate: { ip, userAgent } (ACH), idempotencyKey, communityId, sandboxPropertyId,
//   offSession, customerId, mandateId (autopay: a saved method on the platform customer) }
// -> { ok:true, payment_intent } | { ok:false, declined?, error, payment_intent_id? }
async function createAssessmentPaymentIntent(opts = {}) {
  const _g = await require('../demo/outbound_guard').guardOutbound({ channel: 'stripe:payment_intent', communityId: opts.communityId || null,
    summary: opts.description || 'assessment payment', sandboxPropertyId: opts.sandboxPropertyId || null });
  if (_g.blocked) return { ok: false, suppressed: true, error: 'suppressed', reason: _g.reason };
  if (!isConfigured()) return { ok: false, skipped: true, error: 'stripe_not_configured' };
  if (!opts.connectedAccountId) return { ok: false, error: 'community has no connected Stripe account configured' };
  const params = {
    amount: opts.amountCents,
    currency: 'usd',
    payment_method: opts.paymentMethodId,
    payment_method_types: [opts.methodKind],
    confirm: 'true',
    on_behalf_of: opts.connectedAccountId,
    transfer_data: { destination: opts.connectedAccountId },
    statement_descriptor_suffix: require('./brand').statementSuffix(opts.chargeFor || 'ASSESSMENT'),
    description: opts.description || undefined,
    metadata: opts.metadata || {},
    return_url: opts.returnUrl || undefined,
  };
  if (opts.applicationFeeCents > 0) params.application_fee_amount = opts.applicationFeeCents;
  if (opts.offSession) {
    // Autopay: a method saved on the platform customer (SetupIntent with the
    // same on_behalf_of), charged with the homeowner not present. The stored
    // mandate covers ACH; no return_url, no fresh mandate_data.
    if (!opts.customerId) return { ok: false, error: 'customer required for an off-session charge' };
    params.customer = opts.customerId;
    params.off_session = 'true';
    params.return_url = undefined;
    if (opts.mandateId) params.mandate = opts.mandateId;
  } else if (opts.methodKind === 'us_bank_account') {
    // Instant (Financial Connections) verification only: no microdeposit
    // limbo where a PaymentIntent waits days on the homeowner.
    params.payment_method_options = { us_bank_account: { verification_method: 'instant' } };
    params.mandate_data = { customer_acceptance: { type: 'online', online: {
      ip_address: (opts.mandate && opts.mandate.ip) || '0.0.0.0', user_agent: (opts.mandate && opts.mandate.userAgent) || 'unknown' } } };
  }
  try {
    const pi = await stripePost('/payment_intents', params, { idempotencyKey: opts.idempotencyKey || undefined });
    return { ok: true, payment_intent: pi };
  } catch (err) {
    const pi = err.paymentIntent;
    return { ok: false, declined: err.stripeType === 'card_error', error: err.message, stripeCode: err.stripeCode,
      declineCode: err.declineCode, payment_intent_id: (pi && pi.id) || null, payment_intent: pi || null };
  }
}

// Stripe's own events for one object (e.g. a PaymentIntent), newest first. Used
// to recover an event that was never delivered (endpoint not subscribed at the
// time), so it can be processed through the normal webhook path.
async function listEventsForObject(objectId, types = []) {
  if (!isConfigured()) return { ok: false, skipped: true };
  try {
    const qs = new URLSearchParams({ limit: '100' });
    types.forEach((t) => qs.append('types[]', t));
    const r = await stripeGet(`/events?${qs.toString()}`);
    const events = (r.data || []).filter((e) => e && e.data && e.data.object && e.data.object.id === objectId);
    return { ok: true, events };
  } catch (err) { return { ok: false, error: err.message }; }
}

// ============================================================================
// Payout reconciliation (Ed 2026-11-27). The components of one AUTOMATIC payout
// on an association's connected account, each traced back to the platform charge
// (and its PaymentIntent + payment_group_id) where possible. Destination charges:
// the connected account's 'payment' (py_) came from a platform transfer whose
// source_transaction is the homeowner's charge. Refund / reversal components are
// traced through their py_ charge. Anything that cannot be traced is returned with
// resolved:false and is never guessed (the bank rec shows it as an exception).
// -> { ok:true, components:[{ balance_txn_id, type, amount_cents, fee_cents, created,
//        platform_charge_id, payment_intent_id, payment_group_id, resolved }] } | { ok:false, error }
// ============================================================================
function traceCharge(py) {
  const tr = py && typeof py === 'object' ? py.source_transfer : null;
  const ch = tr && typeof tr === 'object' ? tr.source_transaction : null;
  if (!ch || typeof ch !== 'object') return null;
  return { platform_charge_id: ch.id || null, payment_intent_id: (typeof ch.payment_intent === 'string' ? ch.payment_intent : ch.payment_intent && ch.payment_intent.id) || null,
    payment_group_id: (ch.metadata && ch.metadata.payment_group_id) || null };
}
async function listPayoutComponents(accountId, payoutId) {
  if (!isConfigured()) return { ok: false, skipped: true, error: 'stripe not configured' };
  if (!accountId || !payoutId) return { ok: false, error: 'account and payout required' };
  try {
    const out = [];
    let after = null;
    for (let page = 0; page < 200; page++) {
      const qs = new URLSearchParams({ payout: payoutId, limit: '100' });
      qs.append('expand[]', 'data.source.source_transfer.source_transaction');
      if (after) qs.set('starting_after', after);
      const r = await stripeGet(`/balance_transactions?${qs.toString()}`, { stripeAccount: accountId });
      const rows = r.data || [];
      for (const bt of rows) {
        if (bt.type === 'payout') continue;            // the payout itself
        let t = traceCharge(bt.source);
        if (!t && bt.source && typeof bt.source === 'object' && bt.source.charge) {
          // A refund or reversal: its source names the connected-account charge (py_).
          const pyId = typeof bt.source.charge === 'string' ? bt.source.charge : bt.source.charge.id;
          try {
            const py = await stripeGet(`/charges/${encodeURIComponent(pyId)}?expand[]=source_transfer.source_transaction`, { stripeAccount: accountId });
            t = traceCharge(py);
          } catch (e) { t = null; }
        }
        out.push({ balance_txn_id: bt.id, type: bt.type, amount_cents: Number(bt.net), fee_cents: Number(bt.fee || 0), created: bt.created,
          platform_charge_id: t ? t.platform_charge_id : null, payment_intent_id: t ? t.payment_intent_id : null,
          payment_group_id: t ? t.payment_group_id : null, resolved: !!(t && (t.payment_intent_id || t.payment_group_id)) });
      }
      if (!r.has_more || !rows.length) return { ok: true, components: out };
      after = rows[rows.length - 1].id;
    }
    return { ok: false, error: 'payout has more than 20,000 components' };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

module.exports = {
  listPayoutComponents,
  listEventsForObject,
  retrievePaymentMethod,
  retrievePaymentIntent,
  cancelPaymentIntent,
  createAssessmentPaymentIntent,
  recoverDisputedTransfer,
  reverseChargeTransfer,
  createCustomer,
  createSetupSession,
  retrieveSetupSession,
  isConfigured,
  webhookReady,
  createCheckoutSession,
  retrieveSession,
  refund,
  verifyWebhookSignature,
  createConnectedAccount,
  createAccountLink,
  retrieveAccount,
  findConnectedAccountByCommunity,
  updateAccount,
  createPerson,
  createExternalAccount,
  retrieveAccountRequirements,
  listExternalBankAccounts,
};
