// ============================================================================
// Universal Payments API
// ----------------------------------------------------------------------------
// Mounted at /api/payments.
//
// Routes through ANY revenue surface (amenity rentals today; ARC fees,
// builder fees, key fobs tomorrow). Per project_payment_rails.md:
//   - Vantaca = assessments (separate rail)
//   - Stripe Connect = non-assessment revenue (this file)
//   - One `payments` table for the whole platform
//   - Anti-commingling: HOA fees route to HOA Connect account; Bedrock fees
//     stay on platform; never share an account
//
// Endpoints:
//   POST /api/payments/create-checkout-session    create Stripe Checkout for a product
//   POST /api/payments/webhook                    Stripe webhook (raw body, signature-verified)
//   GET  /api/payments/by-session/:session_id     used by success page (no PII surface)
//   POST /api/payments/:id/refund                 admin refund action
//   GET  /api/payments/:id                        admin view of a single payment row
//
// Stripe gracefully degrades when env vars aren't set — returns 503 with a clear
// "not configured" message instead of 500.
// ============================================================================

const express = require('express');
const { createClient } = require('@supabase/supabase-js');
const { safeErrorMessage } = require('./_safe_error');
const stripeLib = require('../lib/payments/stripe');
const { sendEmail } = require('../lib/notifications/email');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const { BEDROCK_MGMT_CO_ID } = require('../lib/company');

const router = express.Router();

// ----------------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------------

function dollars(cents) {
  return (Number(cents || 0) / 100).toLocaleString('en-US', {
    style: 'currency', currency: 'USD',
  });
}

// SANDBOX-ONLY webhook signature diagnostic. Returns enough to distinguish a
// wrong/whitespace-laden secret from an altered body, WITHOUT leaking the full
// secret or signatures (prefixes only). Computes the expected signature with
// both the raw and trimmed secret so a trailing-newline env var is obvious.
function _webhookSigDiag(rawBody, sigHeader, secret) {
  const crypto = require('crypto');
  const parts = String(sigHeader || '').split(',').reduce((a, p) => {
    const [k, v] = p.split('='); if (k && v) a[k.trim()] = v.trim(); return a;
  }, {});
  const t = parts.t, v1 = parts.v1 || '';
  const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || '');
  const sec = secret || '';
  const sign = (s) => (t ? crypto.createHmac('sha256', s).update(`${t}.${bodyStr}`).digest('hex') : '');
  const expRaw = sign(sec), expTrim = sign(sec.trim());
  return {
    body_len: bodyStr.length,
    body_is_buffer: Buffer.isBuffer(rawBody),
    body_head: bodyStr.slice(0, 24),
    body_tail: bodyStr.slice(-24),
    secret_present: !!secret,
    secret_len: sec.length,
    secret_prefix: sec.slice(0, 8),
    secret_has_whitespace: sec !== sec.trim(),
    ts: t || null,
    recv_v1_head: v1.slice(0, 12),
    expected_raw_head: expRaw.slice(0, 12),
    expected_trim_head: expTrim.slice(0, 12),
    matches_raw: !!v1 && v1 === expRaw,
    matches_trimmed: !!v1 && v1 === expTrim,
  };
}

async function fetchActiveFees(amenityId) {
  const { data, error } = await supabase
    .from('amenity_fee_schedule')
    .select('*')
    .eq('amenity_id', amenityId)
    .is('effective_to', null)
    .order('display_order');
  if (error) throw error;
  return data || [];
}

// Resolve the amenity + community + connected account for a rental
async function loadRentalContext(rentalId) {
  const { data: rental, error } = await supabase
    .from('amenity_rentals')
    .select(`
      *,
      amenity:amenities(id, name, amenity_type, community_id),
      community:communities(id, name, slug, hoa_legal_name, stripe_connected_account_id, amenity_bookings_active)
    `)
    .eq('id', rentalId)
    .maybeSingle();
  if (error) throw error;
  return rental;
}

// Can a real charge happen for THIS rental, right now?
//
// The preview's original gate was "are Stripe keys configured", which was wrong
// and made the whole thing dead on arrival in production: the keys ARE set on
// Render, so `stripeLib.isConfigured()` is true and the preview refused itself
// on the only environment Ed actually uses. (Found 2026-08-21 by walking the
// live site: stripe_configured true, stripe_ready false.)
//
// Keys are not the question. The question is whether this ASSOCIATION can be
// paid. Waterview has no connected account, so the live path 503s with
// community_stripe_not_onboarded no matter how good the keys are — there is no
// real checkout for the preview to shadow.
//
// That makes this gate safe by construction: the moment a community finishes
// Connect onboarding, a real charge becomes possible and the preview refuses.
async function chargeIsImpossible(body) {
  if (!stripeLib.isConfigured()) return true;
  const rental = await loadRentalContext(body.product_id);
  if (!rental) return false;                        // let the live path 404 properly
  return !rental.community.stripe_connected_account_id;
}

// Work out what checkout WOULD charge, without charging anything.
//
// Deliberately shares loadRentalContext / fetchActiveFees with the live path
// rather than reimplementing the arithmetic. A preview computed by different
// code is a preview of a different system, and the whole point is to see the
// real numbers and the real payee split before the money is switched on.
async function buildCheckoutPreview(body) {
  const { product_type, product_id, selected_addons } = body;
  if (product_type !== 'amenity_rental') return { error: 'unsupported product_type for v0 (only amenity_rental)', status: 400 };
  if (!product_id) return { error: 'product_id is required', status: 400 };

  const rental = await loadRentalContext(product_id);
  if (!rental) return { error: 'rental not found', status: 404 };

  const fees = await fetchActiveFees(rental.amenity_id);
  if (!fees.length) return { error: 'no active fee schedule for this amenity', status: 500 };

  const addons = selected_addons || rental.optional_addons || {};
  const applicable = fees.filter((f) => f.required || (f.fee_type === 'av_equipment_deposit' && addons.av_equipment === true));
  const chargeFees = applicable.filter((f) => f.amount_cents > 0 && f.payee_display_name);
  if (!chargeFees.length) return { error: 'no chargeable fees on schedule', status: 500 };

  const qs = new URLSearchParams({ rental: rental.id });
  if (addons.av_equipment === true) qs.set('av', '1');
  return { url: `/clubhouse/${rental.community.slug}/preview-checkout?${qs.toString()}` };
}

// ============================================================================
// GET /api/payments/preview/:rentalId — the numbers behind the preview page.
//
// Same loaders as the live path. Returns the line items, the payee split, and
// the exact argument object that would be handed to Stripe, because "show me
// where the Stripe payment goes" is answered by the payload, not by a mockup.
// Refuses once Stripe is configured — after that the real thing exists.
// ============================================================================
router.get('/preview/:rentalId', async (req, res) => {
  try {
    const rental = await loadRentalContext(req.params.rentalId);
    if (!rental) return res.status(404).json({ error: 'rental not found' });
    // Refuse only when a REAL charge is possible for this association — see
    // chargeIsImpossible. Gating on "are keys configured" killed the preview in
    // production, where the keys are set but no community is onboarded yet.
    if (stripeLib.isConfigured() && rental.community.stripe_connected_account_id) {
      return res.status(409).json({
        error: 'preview_disabled',
        hint: `${rental.community.name} can take real payments now, so checkout is live. The preview only exists before a community is onboarded.`,
      });
    }

    const fees = await fetchActiveFees(rental.amenity_id);
    const wantsAv = req.query.av === '1';
    const applicable = fees.filter((f) => f.required || (f.fee_type === 'av_equipment_deposit' && wantsAv));
    const chargeFees = applicable.filter((f) => f.amount_cents > 0 && f.payee_display_name);

    const totalCents = chargeFees.reduce((s, f) => s + f.amount_cents, 0);
    const split = {};
    for (const f of chargeFees) {
      const k = f.payee_display_name;
      split[k] = (split[k] || 0) + f.amount_cents;
    }

    const needsConnect = chargeFees.some((f) => f.payee === 'community_association');
    res.json({
      ok: true,
      preview: true,
      reference: rental.reference_number,
      community: { name: rental.community.name, slug: rental.community.slug },
      amenity: rental.amenity ? rental.amenity.name : null,
      event_date: rental.event_date,
      renter: { name: rental.renter_name },
      line_items: chargeFees.map((f) => ({
        label: f.label, amount_cents: f.amount_cents,
        fee_type: f.fee_type, payee: f.payee, payee_display_name: f.payee_display_name,
        refundable: !!f.refundable,
      })),
      total_cents: totalCents,
      payee_split: Object.entries(split).map(([name, cents]) => ({ payee_display_name: name, amount_cents: cents })),
      // What the live path would hand to Stripe. Shown so the hand-off is
      // inspectable before any key is set, rather than taken on trust.
      would_send_to_stripe: {
        mode: 'payment',
        connected_account: rental.community.stripe_connected_account_id || null,
        connect_ready: !!rental.community.stripe_connected_account_id,
        statement_descriptor: rental.community.slug?.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 22) || 'BEDROCK',
        customer_email: rental.renter_email ? '(the renter\'s email)' : null,
        line_items: chargeFees.map((f) => ({ name: f.label, amount_cents: f.amount_cents })),
        metadata: { product_type: 'amenity_rental', product_id: rental.id, reference: rental.reference_number },
      },
      blockers: [
        ...(stripeLib.isConfigured() ? [] : ['STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET are not set.']),
        ...(needsConnect && !rental.community.stripe_connected_account_id
          ? [`${rental.community.hoa_legal_name || rental.community.name} has not completed Stripe Connect onboarding, and ${dollars(split[chargeFees.find((f) => f.payee === 'community_association').payee_display_name] || 0)} of this is owed to the association.`]
          : []),
      ],
    });
  } catch (err) {
    console.error('[payments] preview failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ============================================================================
// POST /api/payments/create-checkout-session
// Body: {
//   product_type: 'amenity_rental',
//   product_id: <amenity_rentals.id>,
//   selected_addons?: { av_equipment: true },
//   success_url, cancel_url
// }
// Returns: { ok, checkout_url, session_id }
// ============================================================================
router.post('/create-checkout-session', express.json({ limit: '128kb' }), async (req, res) => {
  try {
    // PREVIEW. Ed 2026-08-21: "i want to be able to see everything including the
    // payment processing and stripe link, we will wire it after."
    //
    // Waterview stops at "Online payments coming soon" and demo mode pauses at
    // submit, so there has been no way to walk the checkout step at all — the
    // one part of the flow nobody has ever seen. This runs every piece of the
    // real logic (the rental, the active fee schedule, the payee split, the
    // Connect requirement) and stops exactly where the Stripe call would go,
    // handing back a page that shows what would have been sent.
    //
    // Three things keep it from ever being mistaken for money:
    //   - it ONLY exists while Stripe is unconfigured. The moment real keys are
    //     set this branch is unreachable, so it can never shadow a live payment.
    //   - it writes NO payment rows. Nothing lands in the payments table, so
    //     nothing can reach the GL or an AR balance.
    //   - the page it returns has no card field of any kind. A card-shaped box
    //     on a non-PCI page is an invitation to type a real card number into it.
    const wantsPreview = (req.body || {}).preview === true;
    if (wantsPreview && await chargeIsImpossible(req.body || {})) {
      const preview = await buildCheckoutPreview(req.body || {});
      if (preview.error) return res.status(preview.status || 400).json({ error: preview.error, hint: preview.hint });
      return res.json({ ok: true, preview: true, checkout_url: preview.url });
    }

    if (!stripeLib.isConfigured()) {
      return res.status(503).json({
        error: 'payment_not_configured',
        hint: 'Set STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET in Render env to enable online payments.',
      });
    }

    const { product_type, product_id, selected_addons, success_url, cancel_url } = req.body || {};
    if (product_type !== 'amenity_rental') {
      return res.status(400).json({ error: 'unsupported product_type for v0 (only amenity_rental)' });
    }
    if (!product_id) return res.status(400).json({ error: 'product_id is required' });
    if (!success_url || !cancel_url) return res.status(400).json({ error: 'success_url and cancel_url are required' });

    const rental = await loadRentalContext(product_id);
    if (!rental) return res.status(404).json({ error: 'rental not found' });
    if (!rental.community.amenity_bookings_active) {
      return res.status(403).json({ error: 'amenity bookings are not active for this community' });
    }
    // Never take money for a community we have stopped managing, or one whose
    // payments are switched off. The association would have to refund it, and
    // taking a homeowner's money on behalf of an association we no longer act
    // for is the kind of mistake that outlives the engagement. (Ed 2026-08-21.)
    {
      const { canDo } = require('../lib/community/lifecycle');
      const gate = await canDo('payments', rental.community.id);
      if (!gate.allowed) {
        return res.status(409).json({ error: 'community_not_taking_payments', detail: gate.reason });
      }
    }
    if (rental.status !== 'draft' && rental.status !== 'pending_payment') {
      return res.status(409).json({ error: `rental status is ${rental.status}; checkout no longer applies` });
    }

    // Load active fee schedule for the amenity
    const fees = await fetchActiveFees(rental.amenity_id);
    if (!fees.length) return res.status(500).json({ error: 'no active fee schedule for this amenity' });

    // Apply selected addons (currently just av_equipment_deposit)
    const addons = selected_addons || rental.optional_addons || {};
    const applicableFees = fees.filter((f) =>
      f.required || (f.fee_type === 'av_equipment_deposit' && addons.av_equipment === true)
    );

    // Cull any fee that has zero amount or no payee_display_name
    const chargeFees = applicableFees.filter((f) => f.amount_cents > 0 && f.payee_display_name);

    if (!chargeFees.length) return res.status(500).json({ error: 'no chargeable fees on schedule' });

    // Pre-flight: HOA-side fees require a connected account
    const needsConnect = chargeFees.some((f) => f.payee === 'community_association');
    if (needsConnect && !rental.community.stripe_connected_account_id) {
      return res.status(503).json({
        error: 'community_stripe_not_onboarded',
        hint: `${rental.community.hoa_legal_name || rental.community.name} has not completed Stripe Connect onboarding yet. Run Connect Express onboarding before accepting online payments.`,
      });
    }

    // Create Stripe Checkout Session
    const session = await stripeLib.createCheckoutSession({
      fees: chargeFees.map((f) => ({
        label: f.label,
        amount_cents: f.amount_cents,
        payee: f.payee,
        fee_type: f.fee_type,
      })),
      connectedAccountId: rental.community.stripe_connected_account_id,
      customer: {
        email: rental.renter_email,
        name: rental.renter_name,
      },
      reference: rental.reference_number,
      productType: 'amenity_rental',
      productId: rental.id,
      successUrl: success_url,
      cancelUrl: cancel_url,
      communityName: rental.community.name,
      communityId: rental.community.id,
      statementDescriptor: rental.community.slug?.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 22) || 'BEDROCK',
    });

    if (!session.ok) {
      return res.status(session.skipped ? 503 : 500).json({
        error: session.error || 'checkout session creation failed',
        stripeCode: session.stripeCode,
      });
    }

    // Insert one pending payment row per fee, all linked to the same checkout session
    const paymentInserts = chargeFees.map((f) => ({
      community_id: rental.community.id,
      product_type: 'amenity_rental',
      product_id: rental.id,
      fee_type: f.fee_type,
      payee: f.payee,
      payee_display_name: f.payee_display_name,
      connected_account_id: f.payee === 'community_association'
        ? rental.community.stripe_connected_account_id
        : null,
      amount_cents: f.amount_cents,
      refundable: f.refundable,
      method: 'stripe_checkout',
      processor: 'stripe',
      processor_session_id: session.session_id,
      status: 'pending',
      initiated_by: 'homeowner_portal',
    }));
    const { error: rentalLedgerErr } = await supabase.from('payments').insert(paymentInserts);
    if (rentalLedgerErr) {
      // Same class of bug as the assessment path — never swallow a ledger write.
      console.error('[payments] amenity ledger insert failed:', rentalLedgerErr.message);
      return res.status(500).json({ error: 'payment_ledger_insert_failed', detail: safeErrorMessage(rentalLedgerErr) });
    }

    // Bump rental status to pending_payment so we know they're at checkout
    await supabase
      .from('amenity_rentals')
      .update({
        status: 'pending_payment',
        optional_addons: addons,
      })
      .eq('id', rental.id);

    res.json({
      ok: true,
      checkout_url: session.checkout_url,
      session_id: session.session_id,
      reference_number: rental.reference_number,
    });
  } catch (err) {
    console.error('[payments] create-checkout-session failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ============================================================================
// Assessment checkout (homeowner portal, signed pay link, staff test route)
// ----------------------------------------------------------------------------
// Homeowner pays their assessment balance on the same Connect rails as amenity
// rentals: the FULL assessment routes to the community's connected account (HOA
// bank), never pooled. The processing fee comes only from the association's
// saved schedule (lib/payments/fee_quote.js, fail-closed) and is the platform
// application fee. Staff test route only: homeowners never reach Checkout
// (lib/payments/assessment_checkout.js CHECKOUT_INITIATORS). The management fee
// is never skimmed here. Crediting happens only in the webhook, after Stripe confirms the
// money (lib/payments/payment_lifecycle.js).
// ============================================================================
// Callers pass ONLY a property they have already authorized (portal session,
// signed pay link, test route). Owner, tenure, amount and identity are decided
// server-side in lib/payments/assessment_checkout.js; nothing from the browser
// is trusted beyond the payment-method choice.
async function createAssessmentCheckout({ property_id, payment_method, initiated_by, success_url, cancel_url, payer, portal_user_id = null, test_amount_cents = null }) {
  const core = require('../lib/payments/assessment_checkout');
  return core.createAssessmentCheckout({ supabase, stripeLib }, {
    propertyId: property_id, paymentMethod: payment_method, initiatedBy: initiated_by,
    successUrl: success_url, cancelUrl: cancel_url, payer: payer || {}, portalUserId: portal_user_id,
    testAmountCents: test_amount_cents,
  });
}

// Retired 2026-09-27: it trusted community/property/amount from the request body.
// Homeowners pay at /portal/pay (POST /api/portal/pay/setup|quote|confirm, fee
// from lib/payments/fee_quote.js); staff test via POST
// /api/payments/test/assessment-checkout (test mode only).
router.post('/assessment/create-checkout', (req, res) => {
  res.status(410).json({ error: 'endpoint_retired', detail: 'Homeowners pay from the portal; staff tests use /api/payments/test/assessment-checkout.' });
});

// POST /api/payments/test/assessment-checkout  { property_id, payment_method }  (staff, TEST MODE ONLY)
// A $1.00 sandbox checkout against a chosen lot. Refuses unless the server's
// Stripe key is a test key, so it can never become a real charge.
router.post('/test/assessment-checkout', express.json({ limit: '8kb' }), async (req, res) => {
  const { requireTestMode } = require('../lib/payments/stripe_mode');
  if (!requireTestMode(res)) return;
  try {
    const b = req.body || {};
    if (!b.property_id) return res.status(400).json({ error: 'property_id_required' });
    const origin = process.env.APP_BASE_URL || `${req.protocol}://${req.get('host')}`;
    const r = await createAssessmentCheckout({
      property_id: String(b.property_id), payment_method: b.payment_method, initiated_by: 'staff_test',
      success_url: `${origin}/admin/accounting?test_payment=success`, cancel_url: `${origin}/admin/accounting?test_payment=cancelled`,
      test_amount_cents: 100,
    });
    if (!r.ok) return res.status(r.status || 500).json({ error: r.error, hint: r.hint });
    res.json(r);
  } catch (err) {
    console.error('[payments] test checkout failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// POST /api/payments/test/assessment-intent/(setup|quote|confirm)  (staff, TEST MODE ONLY)
// The staff equivalent of /api/portal/pay/* for verifying the funding-aware flow
// end to end with Stripe test cards: a $1.00 assessment on a chosen lot (the mode
// gate still allows only the payment-sandbox lot under a test key). Same module,
// same fee rules, same gates. Open /portal/pay?staff_test=1&property_id=<lot>.
router.post('/test/assessment-intent/:step', express.json({ limit: '8kb' }), async (req, res) => {
  const { requireTestMode } = require('../lib/payments/stripe_mode');
  if (!requireTestMode(res)) return;
  try {
    const b = req.body || {};
    if (!b.property_id) return res.status(400).json({ error: 'property_id_required' });
    const AI = require('../lib/payments/assessment_intent');
    const deps = { supabase, stripeLib };
    // Optional test amount so staff can exercise fee tiers (e.g. the ACH threshold);
    // test mode only (requireTestMode above), whole cents between $0.50 and $5,000.
    const amt = b.test_amount_cents == null ? 100 : Number(b.test_amount_cents);
    if (!Number.isInteger(amt) || amt < 50 || amt > 500000) return res.status(400).json({ error: 'test_amount_cents_invalid' });
    const common = { propertyId: String(b.property_id), initiatedBy: 'staff_test', testAmountCents: amt };
    const origin = process.env.APP_BASE_URL || `${req.protocol}://${req.get('host')}`;
    let r;
    if (req.params.step === 'setup') r = await AI.setupAssessmentPayment(deps, common);
    else if (req.params.step === 'quote') r = await AI.quoteAssessmentPayment(deps, { ...common, paymentMethodId: String(b.payment_method_id || '') });
    else if (req.params.step === 'confirm') {
      r = await AI.confirmAssessmentPayment(deps, { ...common, paymentMethodId: String(b.payment_method_id || ''), quoteToken: String(b.quote_token || ''),
        returnUrl: `${origin}/portal/pay?staff_test=1&returned=1&property_id=${encodeURIComponent(String(b.property_id))}${b.test_amount_cents ? `&amount=${amt}` : ''}`,
        mandate: { ip: String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim(), userAgent: String(req.headers['user-agent'] || '').slice(0, 500) } });
    } else return res.status(404).json({ error: 'unknown_step' });
    if (!r.ok) return res.status(r.status || 500).json({ error: r.error, hint: r.hint, quote: r.quote });
    res.json(r);
  } catch (err) {
    console.error('[payments] test assessment-intent failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// POST /api/payments/live-verification/(setup|quote|confirm)   (OWNER ONLY)
// The owner's $1.00 verification payment on a lot he picks, before an
// association's online payments open to homeowners (Ed 2026-11-27, live
// activation E2). Same gates, fee rules, PaymentIntent and webhook posting as a
// homeowner payment (lib/payments/live_verification.js); the webhook refunds it
// automatically once Stripe confirms it. Live key: real lots only, never demo.
// Test key: the payment-sandbox lot only. Open
// /portal/pay?live_verify=1&property_id=<lot>, or the button on Online Payments.
router.post('/live-verification/:step', express.json({ limit: '8kb' }), async (req, res) => {
  try {
    const { requireOwner } = require('./_require_admin');
    const owner = await requireOwner(req, res);
    if (!owner) return;
    const b = req.body || {};
    const LV = require('../lib/payments/live_verification');
    const origin = process.env.APP_BASE_URL || `${req.protocol}://${req.get('host')}`;
    const r = await LV.runVerificationStep({ supabase, stripeLib }, req.params.step, {
      propertyId: b.property_id, paymentMethodId: b.payment_method_id, quoteToken: b.quote_token,
      ownerEmail: owner.email || owner.id,
      returnUrl: `${origin}/portal/pay?live_verify=1&returned=1&property_id=${encodeURIComponent(String(b.property_id || ''))}`,
      mandate: { ip: String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim(), userAgent: String(req.headers['user-agent'] || '').slice(0, 500) },
    });
    if (!r.ok) return res.status(r.status || 500).json({ error: r.error, hint: r.hint, quote: r.quote, legal_hold: r.legal_hold });
    res.json(r);
  } catch (err) {
    console.error('[payments] live verification failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// POST /api/payments/test/payment-sandbox  { action: plan | apply | plan_remove | remove }
// (admin, TEST MODE ONLY). Provisions or removes the Drama Creek payment-sandbox
// lot, in one transaction; the plan actions run everything and roll back.
// See lib/payments/payment_sandbox_provision.js for every row it touches.
router.post('/test/payment-sandbox', express.json({ limit: '4kb' }), async (req, res) => {
  const { requireTestMode } = require('../lib/payments/stripe_mode');
  if (!requireTestMode(res)) return;
  let client = null;
  try {
    const { resolveUserRole } = require('./users');
    const ctx = await resolveUserRole(req);
    if (!ctx.supabaseUserId || ctx.role !== 'admin') return res.status(403).json({ error: 'admin role required' });
    const action = String((req.body && req.body.action) || 'plan');
    if (!['plan', 'apply', 'plan_remove', 'remove'].includes(action)) return res.status(400).json({ error: 'action must be plan, apply, plan_remove or remove' });
    if (!process.env.DATABASE_URL) return res.status(503).json({ error: 'DATABASE_URL not set on the server' });
    const { Client } = require('pg');
    client = new Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
    await client.connect();
    const { runPaymentSandbox } = require('../lib/payments/payment_sandbox_provision');
    const r = await runPaymentSandbox(client, { action });
    console.log('[payments] payment sandbox', action, 'by', ctx.user && ctx.user.email, 'committed:', r.committed);
    res.json({ ok: true, ...r });
  } catch (err) {
    console.error('[payments] payment sandbox failed:', err.message);
    res.status(/^refused/.test(err.message) ? 409 : 500).json({ error: /^refused|migration 469/.test(err.message) ? err.message : safeErrorMessage(err) });
  } finally {
    if (client) client.end().catch(() => {});
  }
});

// POST /api/payments/recover-events  { payment_intent_id }   (admin)
// Recovers Stripe events that were never delivered to our webhook (e.g. the
// endpoint was not yet subscribed to payment_intent.*). Fetches Stripe's OWN
// events for that PaymentIntent and runs each through the exact webhook path
// (processWebhookEvent). Each event id is claimed once in stripe_events, so a
// repeat or a later real delivery is a no-op: nothing can post twice. Creates
// no charge. (Ed 2026-11-22.)
router.post('/recover-events', express.json({ limit: '4kb' }), async (req, res) => {
  try {
    const { resolveUserRole } = require('./users');
    const ctx = await resolveUserRole(req);
    if (!ctx.supabaseUserId || ctx.role !== 'admin') return res.status(403).json({ error: 'admin role required' });
    const pi = String((req.body || {}).payment_intent_id || '').trim();
    if (!/^pi_[A-Za-z0-9]+$/.test(pi)) return res.status(400).json({ error: 'payment_intent_id_required' });
    const list = await stripeLib.listEventsForObject(pi, ['payment_intent.processing', 'payment_intent.succeeded', 'payment_intent.payment_failed', 'payment_intent.canceled']);
    if (!list.ok) return res.status(502).json({ error: 'stripe_events_unavailable' });
    const { processWebhookEvent } = require('../lib/payments/payment_lifecycle');
    const { createPaymentStore } = require('../lib/payments/payment_store');
    const { stripeMode } = require('../lib/payments/stripe_mode');
    const results = [];
    for (const event of list.events.slice().sort((a, b) => a.created - b.created)) {
      const store = createPaymentStore({ supabase, stripeLib, legacy: {
        checkoutCompleted: handleCheckoutCompleted, paymentFailed: handlePaymentFailed,
        chargeRefunded: handleChargeRefunded, accountUpdated: (acct) => handleAccountUpdated(acct, event.id) } });
      const out = await processWebhookEvent(event, { store, mode: stripeMode() });
      results.push({ event_id: event.id, type: event.type, http: out.http, duplicate: !!(out.body && out.body.duplicate) });
    }
    console.log('[payments] recover-events', pi, 'by', ctx.user && ctx.user.email, JSON.stringify(results));
    res.json({ ok: true, payment_intent_id: pi, found: list.events.length, results });
  } catch (err) {
    console.error('[payments] recover-events failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// POST /api/payments/test/autopay-run  { step: 'notice'|'charge', today: 'YYYY-MM-DD' }  (admin, TEST mode)
// Runs the autopay notice or charge job as of a chosen day, so the 10-day notice
// and the off-session charge can be verified without waiting. Under a test key
// only demo communities are acted on (autopayAllowedFor). Ed 2026-11-22.
router.post('/test/autopay-run', express.json({ limit: '4kb' }), async (req, res) => {
  const { requireTestMode } = require('../lib/payments/stripe_mode');
  if (!requireTestMode(res)) return;
  try {
    const { resolveUserRole } = require('./users');
    const ctx = await resolveUserRole(req);
    if (!ctx.supabaseUserId || ctx.role !== 'admin') return res.status(403).json({ error: 'admin role required' });
    const b = req.body || {};
    const today = /^\d{4}-\d{2}-\d{2}$/.test(String(b.today || '')) ? String(b.today) : undefined;
    const AP = require('../lib/payments/autopay');
    const { sendNotice } = require('../lib/payments/autopay_jobs');
    let r;
    if (b.step === 'notice') r = await AP.sendDueNotices({ today, sendEmail: sendNotice });
    else if (b.step === 'charge') r = await AP.chargeDue({ today });
    else return res.status(400).json({ error: 'step must be notice or charge' });
    res.json({ ok: true, step: b.step, today: today || null, result: r });
  } catch (err) {
    console.error('[payments] test autopay-run failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// POST /api/payments/:id/retry-posting  (staff)
// Re-runs posting for a SETTLED payment that was blocked (closed period, missing
// account). Idempotent: it resumes where it stopped and can never post twice.
router.post('/:id/retry-posting', async (req, res) => {
  try {
    const { createPaymentStore } = require('../lib/payments/payment_store');
    const { centralDate } = require('../lib/payments/payment_lifecycle');
    const { data: p, error } = await supabase.from('payments').select('id, settlement_state, posting_state, settled_at, fee_type').eq('id', req.params.id).maybeSingle();
    if (error) throw error;
    if (!p || p.fee_type !== 'assessment') return res.status(404).json({ error: 'assessment_payment_not_found' });
    if (p.settlement_state !== 'settled') return res.status(409).json({ error: 'not_settled', settlement_state: p.settlement_state });
    const store = createPaymentStore({ supabase });
    const date = centralDate(p.settled_at ? Math.floor(new Date(p.settled_at).getTime() / 1000) : null);
    res.json({ ok: true, result: await store.postPayment(p.id, { paymentDate: date }) });
  } catch (err) {
    console.error('[payments] retry-posting failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// GET /api/payments/by-confirmation/:number  (staff)
// A homeowner quotes the Bedrock confirmation number from their receipt; staff
// find the payment. Typed loosely (case, O/0, I/1, missing dashes) and normalized.
router.get('/by-confirmation/:number', async (req, res) => {
  try {
    const { normalizeConfirmationNumber } = require('../lib/payments/confirmation_number');
    const n = normalizeConfirmationNumber(req.params.number);
    if (!n) return res.status(400).json({ error: 'confirmation_number_invalid', hint: 'A confirmation number looks like BP-7K3M-9QXA.' });
    const { data, error } = await supabase.from('payments')
      .select('id, community_id, property_id, payment_group_id, confirmation_number, fee_type, payee, amount_cents, payment_method_type, status, settlement_state, posting_state, posting_note, '
        + 'settled_at, created_at, receipt_email, receipt_sent_at, submitted_notice_sent_at, notice_error, needs_review, review_reason, journal_entry_id, homeowner_txn_id')
      .eq('confirmation_number', n).order('fee_type').limit(5);
    if (error) throw error;
    if (!data || !data.length) return res.status(404).json({ error: 'not_found', confirmation_number: n });
    res.json({ ok: true, confirmation_number: n, payment: data.find((r) => r.fee_type === 'assessment') || data[0], group: data });
  } catch (err) {
    console.error('[payments] by-confirmation failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// POST /api/payments/:id/send-receipt  (staff)
// Sends the receipt for a SETTLED assessment payment whose automatic receipt did
// not go out (notice_error on the payment record). Same once-only claim as the
// webhook: a receipt already sent is never sent again from here.
router.post('/:id/send-receipt', async (req, res) => {
  try {
    const { createPaymentNotifier } = require('../lib/payments/payment_receipts');
    const r = await createPaymentNotifier({ supabase, sendEmail }).notify(req.params.id, 'receipt');
    if (r.action === 'sent') return res.json({ ok: true, ...r });
    const status = r.action === 'already_sent' || r.action === 'already_claimed' ? 409 : r.action === 'error' ? 500 : 422;
    res.status(status).json({ error: r.action, reason: r.reason || null });
  } catch (err) {
    console.error('[payments] send-receipt failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// POST /api/payments/payment-link  { community_id, property_id }  (staff)
// Mint a STABLE, emailable pay link for a homeowner's balance. Does NOT require
// Stripe to be live to mint (staff can prepare), but reports readiness. The link
// resolves the balance + mints a fresh checkout only when clicked (/pay/:token).
router.post('/payment-link', express.json({ limit: '8kb' }), async (req, res) => {
  try {
    const b = req.body || {};
    if (!b.community_id || !b.property_id) return res.status(400).json({ error: 'community_id_and_property_id_required' });
    // Verify the property actually belongs to the community (never mint a link
    // that crosses communities).
    const { data: prop, error: pErr } = await supabase.from('properties')
      .select('id, community_id, street_address').eq('id', b.property_id).maybeSingle();
    if (pErr) throw pErr;
    if (!prop || prop.community_id !== b.community_id) return res.status(404).json({ error: 'property_not_in_community' });

    const { resolvePaymentIdentity } = require('../lib/payments/payment_identity');
    const idr = await resolvePaymentIdentity(supabase, b.property_id);
    if (!idr.ok) return res.status(idr.status || 409).json({ error: idr.error, hint: idr.hint });
    const { signPaymentToken, paymentLinkUrl } = require('../lib/payments/payment_link');
    const token = signPaymentToken({ community_id: b.community_id, property_id: b.property_id, tenure_id: idr.identity.tenure.id });
    // An emailed link MUST be absolute — fall back to the request origin when
    // APP_BASE_URL isn't set (dev), so staff never copy a relative /pay/... URL.
    const base = process.env.APP_BASE_URL || (req.protocol + '://' + req.get('host'));
    const url = paymentLinkUrl(token, base);
    res.json({
      ok: true, url, token,
      property_address: prop.street_address,
      stripe_ready: stripeLib.isConfigured(),
      note: stripeLib.isConfigured() ? null : 'Link is generated but Stripe is not configured yet — it will not charge until keys + Connect onboarding are live.',
    });
  } catch (err) {
    console.error('[payments] payment-link mint failed:', err.message);
    if (err.code === 'payment_link_not_configured') {
      return res.status(503).json({ error: 'payment_link_not_configured', hint: 'Payment links are disabled until PAYMENT_LINK_SECRET is set on the server.' });
    }
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ============================================================================
// POST /api/payments/connect/onboard   { community_id, return_url? }   (staff)
// Ensure the community has a connected account; return the hosted onboarding URL
// for the board to complete (bank + KYC). Idempotent — reuses an existing account.
// ============================================================================
router.post('/connect/onboard', express.json(), async (req, res) => {
  try {
    if (!stripeLib.isConfigured()) return res.status(503).json({ error: 'payment_not_configured', hint: 'Set STRIPE_SECRET_KEY first.' });
    const { community_id, return_url } = req.body || {};
    if (!community_id) return res.status(400).json({ error: 'community_id_required' });

    // Don't onboard a community we are winding down.
    //
    // Ed 2026-08-21: "we aren't going to onboard eaglewood, we are losing them
    // as a client." Connect onboarding creates a real Stripe account in the
    // ASSOCIATION's name and asks a board officer for their identity documents.
    // Starting that for a client we stop managing on 9/30 wastes their time and
    // leaves an orphaned account nobody closes.
    //
    // Enforced here rather than only in the UI, because the UI lists every
    // community and one wrong click is all it takes.
    const { canDo } = require('../lib/community/lifecycle');
    const gate = await canDo('payments', community_id);
    if (!gate.allowed) {
      return res.status(409).json({ error: 'community_not_taking_payments', detail: gate.reason });
    }

    const { data: community, error: cErr } = await supabase.from('communities')
      .select('id, name, hoa_legal_name, stripe_connected_account_id, stripe_onboarding_status').eq('id', community_id).maybeSingle();
    if (cErr) throw cErr;
    if (!community) return res.status(404).json({ error: 'community_not_found' });

    let accountId = community.stripe_connected_account_id;
    // E1 (Ed 2026-11-27): a stored account that does not exist in THIS Stripe
    // mode (a sandbox account read with the live key) is treated as missing: the
    // old id goes to the audit log and a fresh account is made. Only Stripe's
    // definite "no such account" does this; a lookup that fails for any other
    // reason refuses, so a network blip can never orphan a real account.
    if (accountId) {
      const { stripeMode } = require('../lib/payments/stripe_mode');
      const mode = stripeMode();
      const CAC = require('../lib/payments/connected_account_check');
      const chk = await CAC.checkConnectedAccount(stripeLib, accountId, { mode, useCache: false });
      if (!chk.ok) return res.status(502).json({ error: 'stripe_status_unavailable', hint: 'Could not confirm the stored Stripe account. Try again in a minute.' });
      if (!chk.exists) {
        const staleId = accountId;
        const actor = await require('./_require_admin').getAuthedUser(req).catch(() => null);
        const { error: aErr } = await supabase.from('portal_audit_log').insert({
          action: 'stripe_connected_account_replaced', resource_type: 'community', resource_id: community.id,
          performed_by: (actor && actor.email) || 'staff',
          notes: `stored account ${staleId} (status ${community.stripe_onboarding_status || 'none'}) does not exist in ${mode} mode; replaced by a new ${mode} account`,
        });
        if (aErr) {
          console.error('[payments] connect onboard: audit of stale account failed, not replacing:', aErr.message);
          return res.status(500).json({ error: 'audit_failed' });
        }
        console.warn(`[payments] connect onboard: ${community.name} stored account ${staleId} not found in ${mode} mode; starting a new one`);
        CAC.clearAccountCheck(staleId);
        accountId = null;
      }
    }
    if (!accountId) {
      // Recover an account we already created for this community (DB link may
      // have been lost on an earlier store failure) before making a new one.
      const existing = await stripeLib.findConnectedAccountByCommunity(community.id);
      if (existing.ok && existing.account_id) {
        accountId = existing.account_id;
      } else {
        const acct = await stripeLib.createConnectedAccount({ communityId: community.id, communityName: community.hoa_legal_name || community.name });
        if (!acct.ok) return res.status(500).json({ error: acct.error || 'account_create_failed', stripeCode: acct.stripeCode });
        accountId = acct.account_id;
      }
      const { error: upErr } = await supabase.from('communities').update({ stripe_connected_account_id: accountId, stripe_onboarding_status: 'in_progress', stripe_onboarded_at: null }).eq('id', community.id);
      if (upErr) {
        console.error(`[payments] connect onboard: account ${accountId} created but not stored for ${community.id}: ${upErr.message}`);
        return res.status(500).json({ error: 'account_link_store_failed' });
      }
    }
    const base = return_url || `${req.protocol}://${req.get('host')}/admin/accounting`;
    const link = await stripeLib.createAccountLink({
      accountId, refreshUrl: base,
      returnUrl: base + (base.includes('?') ? '&' : '?') + 'stripe_onboarded=1',
    });
    if (!link.ok) return res.status(500).json({ error: link.error || 'link_create_failed' });
    res.json({ ok: true, account_id: accountId, onboarding_url: link.url });
  } catch (err) {
    console.error('[payments] connect onboard failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// GET /api/payments/connect/status?community_id   (staff) — onboarding status
router.get('/connect/status', async (req, res) => {
  try {
    const { community_id } = req.query;
    if (!community_id) return res.status(400).json({ error: 'community_id_required' });
    const { data: community } = await supabase.from('communities')
      .select('id, name, stripe_connected_account_id, stripe_onboarding_status').eq('id', community_id).maybeSingle();
    if (!community) return res.status(404).json({ error: 'community_not_found' });
    if (!community.stripe_connected_account_id) return res.json({ ok: true, has_account: false, onboarded: false });
    if (!stripeLib.isConfigured()) return res.json({ ok: true, has_account: true, account_id: community.stripe_connected_account_id, onboarded: community.stripe_onboarding_status === 'enabled' });

    // Requirements too, so a restricted account says WHAT Stripe still needs
    // instead of a bare "restricted" (Ed 2026-11-21, Drama Creek sandbox).
    const st = await stripeLib.retrieveAccountRequirements(community.stripe_connected_account_id);
    // E1: the stored account does not exist in this Stripe mode (a sandbox
    // account under the live key). Say so; never count it as ready. Nothing is
    // written here: "Set up online payments" replaces it, with an audit entry.
    if (!st.ok && require('../lib/payments/connected_account_check').isMissingAccountResult(st)) {
      const m = require('../lib/payments/stripe_mode').stripeMode();
      return res.json({ ok: true, has_account: true, account_in_mode: false, account_id: community.stripe_connected_account_id, onboarded: false,
        status: 'not_in_current_mode', mode: m,
        hint: `The stored Stripe account does not exist in ${m} mode. Set up online payments again to create the ${m} account.` });
    }
    if (!st.ok) return res.status(502).json({ error: 'stripe_status_unavailable' });
    const onboarded = !!(st.ok && st.details_submitted && st.charges_enabled);
    const newStatus = onboarded ? 'enabled' : (st.details_submitted ? 'restricted' : 'in_progress');
    if (community.stripe_onboarding_status !== newStatus) {
      await supabase.from('communities').update({
        stripe_onboarding_status: newStatus,
        ...(onboarded ? { stripe_onboarded_at: new Date().toISOString() } : {}),
      }).eq('id', community.id);
    }
    // Payout bank check (Ed 2026-11-29), READ-ONLY: Stripe's payout bank last 4 against
    // the bank account mapped to operating cash, plus charges/payouts enabled. A
    // mismatch is flagged here; nothing is written and nothing in Stripe changes.
    let payout_bank;
    try {
      payout_bank = await require('../lib/payments/payout_bank_check').verifyPayoutBank({ supabase, stripeLib },
        { communityId: community.id, accountId: community.stripe_connected_account_id, chargesEnabled: st.charges_enabled, payoutsEnabled: st.payouts_enabled });
    } catch (e) {
      console.warn('[payments] payout bank check failed:', e.message);
      payout_bank = { status: 'unavailable', ok: false, reasons: ['The payout bank check could not run.'] };
    }
    res.json({ ok: true, has_account: true, account_in_mode: true, account_id: community.stripe_connected_account_id, onboarded, status: newStatus, details_submitted: st.details_submitted, charges_enabled: st.charges_enabled, payouts_enabled: st.payouts_enabled,
      currently_due: st.currently_due, past_due: st.past_due, disabled_reason: st.disabled_reason || null, payout_bank });
  } catch (err) {
    console.error('[payments] connect status failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ============================================================================
// GET /api/payments/connect/portfolio-status   (staff)
// One row per community so onboarding the whole book is a single screen. Uses
// STORED status (no per-community Stripe call) so it loads instantly; the
// per-community detail view refreshes live on open. Also reports the Stripe
// MODE (test vs live) so "we're still in sandbox" is impossible to miss.
// ============================================================================
router.get('/connect/portfolio-status', async (req, res) => {
  try {
    const key = process.env.STRIPE_SECRET_KEY || '';
    const mode = /^sk_live_/.test(key) ? 'live' : (/^sk_test_/.test(key) ? 'test' : 'unconfigured');
    const { data, error } = await supabase.from('communities')
      .select('id, name, stripe_connected_account_id, stripe_onboarding_status, portal_active, portal_module_config, is_demo, management_status, financials_active, gl_cutover_date')
      .order('name');
    if (error) return res.status(500).json({ error: error.message });
    // Go-live gates per association (lib/payments/go_live.js): read-only, the same
    // list the readiness report reads from GET /connect/go-live.
    const GL = require('../lib/payments/go_live');
    let goLiveInputs = {};
    try { goLiveInputs = await GL.loadGoLiveInputs(supabase, (data || []).map((c) => c.id)); }
    catch (e) { console.warn('[payments] go-live inputs failed (gates shown as not done):', e.message); }
    // E1: check each stored account exists IN THIS MODE (cached 2 minutes per
    // account, in parallel; a handful of communities). A sandbox account stored
    // as 'enabled' is not ready under the live key.
    const CAC = require('../lib/payments/connected_account_check');
    const checks = {};
    if (mode !== 'unconfigured') {
      await Promise.all((data || []).filter((c) => c.stripe_connected_account_id).map(async (c) => {
        checks[c.id] = await CAC.checkConnectedAccount(stripeLib, c.stripe_connected_account_id, { mode });
      }));
    }
    const communities = (data || []).map((c) => {
      const chk = checks[c.id] || null;
      // null = not checked or could not check right now (stored status shown);
      // false = the stored id does not exist in this mode: onboard again.
      const accountInMode = chk ? (chk.ok ? chk.exists : null) : null;
      const hasAccount = !!c.stripe_connected_account_id && accountInMode !== false;
      const balanceTile = ((c.portal_module_config || {}).balance || {}).status === 'live';
      const portalLive = c.portal_active === true;
      return {
        id: c.id,
        name: c.name,
        has_account: hasAccount,
        account_in_mode: accountInMode,
        onboarded: c.stripe_onboarding_status === 'enabled' && accountInMode !== false && !(chk && chk.ok && chk.exists && !chk.charges_enabled),
        status: accountInMode === false ? 'not_in_current_mode' : (c.stripe_onboarding_status || (hasAccount ? 'in_progress' : 'not_started')),
        portal_active: portalLive,
        balance_tile_live: balanceTile,
        // Cross-check, per the CLAUDE.md "preview must verify against truth"
        // rule: a community showing homeowners a balance while it cannot accept
        // a payment is a dead end the operator would otherwise never see. The
        // portal now hides the Pay-now button in this state, so without this
        // flag the gap is SILENT — owners simply have no way to pay and nobody
        // is told why.
        // Demo communities and communities we are winding down are excluded on
        // purpose. Drama Creek is fictional and will never have a Stripe
        // account, and Eaglewood's payments are switched off deliberately —
        // both would sit in this banner forever. An alert that is permanently
        // on is an alert nobody reads, and this one has to still mean something
        // the day a REAL community quietly loses its ability to take payment.
        // (Ed 2026-08-21, seeing Drama Creek flagged on the Online Payments
        // screen.)
        portal_live_without_payments: portalLive && balanceTile && !hasAccount
          && c.is_demo !== true
          && c.financials_active !== false
          && !['terminating', 'terminated'].includes(c.management_status || 'active'),
        // Real, managed associations only (demo, prospects, archived: none).
        go_live: (c.is_demo === true || c.financials_active === false
          || ['archived', 'terminating', 'terminated', 'prospect'].includes(c.management_status || 'active')) ? null
          : GL.goLiveChecklist({ community: c, mode, accountCheck: chk,
          roles: (goLiveInputs[c.id] || {}).roles || [], verification: (goLiveInputs[c.id] || {}).verification || null,
          cutoverPlan: (goLiveInputs[c.id] || {}).cutoverPlan || null, terms: (goLiveInputs[c.id] || {}).terms || null }),
      };
    });
    const summary = {
      total: communities.length,
      enabled: communities.filter((c) => c.onboarded).length,
      in_progress: communities.filter((c) => c.has_account && !c.onboarded).length,
      not_started: communities.filter((c) => !c.has_account).length,
      not_in_current_mode: communities.filter((c) => c.account_in_mode === false).length,
      portal_live_without_payments: communities.filter((c) => c.portal_live_without_payments).length,
    };
    res.json({ ok: true, mode, summary, communities });
  } catch (err) {
    console.error('[payments] portfolio status failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// GET /api/payments/connect/go-live[?community_id=]   (staff, read-only)
// Each managed association's go-live gates in order (lib/payments/go_live.js):
// live account, KYC, books, fee schedule, balances verified, payments switch,
// live $1 verification, launch hold. Gate states only; changes nothing.
router.get('/connect/go-live', async (req, res) => {
  try {
    const GL = require('../lib/payments/go_live');
    const ids = req.query.community_id ? [String(req.query.community_id)] : null;
    res.json({ ok: true, ...(await GL.goLiveState(supabase, stripeLib, { communityIds: ids })) });
  } catch (err) {
    console.error('[payments] go-live state failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ============================================================================
// POST /api/payments/connect/test-onboard   { community_id }   (SANDBOX ONLY)
// Prefills the connected account with Stripe's documented test KYC via the API
// (which accepts test values the hosted form's validation rejects, e.g. SSN
// 000000000) so the operator never has to click through the onboarding form.
// Refuses unless the key is sk_test_. Returns what's still needed, if anything.
// ============================================================================
router.post('/connect/test-onboard', express.json(), async (req, res) => {
  try {
    if (!stripeLib.isConfigured()) return res.status(503).json({ error: 'payment_not_configured' });
    if (!/^sk_test_/.test(process.env.STRIPE_SECRET_KEY || '')) {
      return res.status(403).json({ error: 'test_mode_only', hint: 'This shortcut only runs with a sk_test_ key.' });
    }
    const { community_id } = req.body || {};
    if (!community_id) return res.status(400).json({ error: 'community_id_required' });
    const { data: community } = await supabase.from('communities')
      .select('id, name, hoa_legal_name, stripe_connected_account_id').eq('id', community_id).maybeSingle();
    if (!community) return res.status(404).json({ error: 'community_not_found' });

    let accountId = community.stripe_connected_account_id;
    if (!accountId) {
      const existing = await stripeLib.findConnectedAccountByCommunity(community.id);
      accountId = existing.account_id;
      if (!accountId) {
        const acct = await stripeLib.createConnectedAccount({ communityId: community.id, communityName: community.hoa_legal_name || community.name });
        if (!acct.ok) return res.status(500).json({ error: acct.error || 'account_create_failed' });
        accountId = acct.account_id;
      }
      await supabase.from('communities').update({ stripe_connected_account_id: accountId, stripe_onboarding_status: 'in_progress' }).eq('id', community.id);
    }

    const name = community.hoa_legal_name || community.name || 'Test HOA';
    const addr = { line1: '123 Main St', city: 'Houston', state: 'TX', postal_code: '77001', country: 'US' };

    const u = await stripeLib.updateAccount(accountId, {
      business_profile: { mcc: '6513', url: 'https://bedrocktx.com', product_description: 'HOA assessment collection' },
      company: { name, tax_id: '000000000', phone: '+15125551234', address: addr, owners_provided: 'true', directors_provided: 'true', executives_provided: 'true' },
      tos_acceptance: { date: Math.floor(Date.now() / 1000), ip: '8.8.8.8' },
    });
    if (!u.ok) return res.status(500).json({ error: 'company_update_failed', detail: u.error });

    const p = await stripeLib.createPerson(accountId, {
      first_name: 'Jordan', last_name: 'Tester', email: 'test@bedrocktx.com', phone: '+15125551234',
      dob: { day: 1, month: 1, year: 1990 }, id_number: '000000000', ssn_last_4: '0000', address: addr,
      relationship: { representative: 'true', title: 'Manager', owner: 'true', percent_ownership: 100, executive: 'true', director: 'true' },
    });
    if (!p.ok) console.warn('[connect test-onboard] person:', p.error); // may already exist

    const e = await stripeLib.createExternalAccount(accountId, {
      external_account: { object: 'bank_account', country: 'US', currency: 'usd', routing_number: '110000000', account_number: '000123456789' },
    });
    if (!e.ok && !/already|external account/i.test(e.error || '')) console.warn('[connect test-onboard] bank:', e.error);

    const reqs = await stripeLib.retrieveAccountRequirements(accountId);
    const enabled = !!(reqs.ok && reqs.charges_enabled);
    await supabase.from('communities').update({
      stripe_onboarding_status: enabled ? 'enabled' : 'restricted',
      ...(enabled ? { stripe_onboarded_at: new Date().toISOString() } : {}),
    }).eq('id', community.id);

    res.json({ ok: true, account_id: accountId, charges_enabled: !!reqs.charges_enabled, payouts_enabled: !!reqs.payouts_enabled, still_needed: reqs.currently_due || [], disabled_reason: reqs.disabled_reason || null });
  } catch (err) {
    console.error('[payments] test-onboard failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ============================================================================
// POST /api/payments/webhook  (raw body required for signature verification)
// Stripe sends events here; lib/payments/payment_lifecycle.js decides what each
// does. Platform endpoint must subscribe to (scripts/stripe_preflight.js checks):
//   checkout.session.completed / async_payment_succeeded / async_payment_failed / expired
//   payment_intent.succeeded / processing / payment_failed / canceled
//   charge.refunded, charge.dispute.created, charge.dispute.closed
// Connected-accounts endpoint: account.updated.
//
// Stripe Connect: webhook events include `account` (the connected account id)
// when the event originated from a connected account. We log it but use
// metadata to find OUR row (we control metadata so it's reliable).
//
// Idempotency: each event has an id; we no-op if we've already processed it.
// ============================================================================
router.post('/webhook',
  express.raw({ type: 'application/json' }),
  async (req, res) => {
    try {
      // Platform deliveries verify with STRIPE_WEBHOOK_SECRET; connected-account
      // deliveries (top-level `account`) with STRIPE_CONNECT_WEBHOOK_SECRET.
      // Exactly one secret per delivery, no fallback, no unsigned path
      // (lib/payments/webhook_auth.js). A missing secret refuses only that
      // source, with 503 so Stripe retries once it is set.
      const sigHeader = req.headers['stripe-signature'];
      const { verifyStripeWebhook } = require('../lib/payments/webhook_auth');
      const verify = verifyStripeWebhook(req.body, sigHeader);
      if (!verify.ok) {
        console.warn(`[payments] webhook refused (${verify.source || 'unknown'} source): ${verify.error}`);
        if (verify.status === 503) return res.status(503).send(verify.error);
        // SANDBOX-ONLY diagnostic (visible in Stripe's delivery response view) to
        // pinpoint secret-vs-body. Never runs with a live key; leaks only prefixes.
        if (/^sk_test_/.test(process.env.STRIPE_SECRET_KEY || '') && verify.source) {
          const diagSecret = verify.source === 'connect' ? process.env.STRIPE_CONNECT_WEBHOOK_SECRET : process.env.STRIPE_WEBHOOK_SECRET;
          return res.status(400).json({ error: verify.error, source: verify.source, diag: _webhookSigDiag(req.body, sigHeader, diagSecret) });
        }
        return res.status(400).send(`signature verify failed: ${verify.error}`);
      }

      const event = verify.event;
      console.log(`[payments] webhook event: ${event.type} (${event.id})`);
      const { processWebhookEvent } = require('../lib/payments/payment_lifecycle');
      const { createPaymentStore } = require('../lib/payments/payment_store');
      const { stripeMode } = require('../lib/payments/stripe_mode');
      const store = createPaymentStore({
        supabase,
        stripeLib,
        legacy: {
          checkoutCompleted: handleCheckoutCompleted,
          paymentFailed: handlePaymentFailed,
          chargeRefunded: handleChargeRefunded,
          accountUpdated: (acct) => handleAccountUpdated(acct, event.id),
        },
      });
      const out = await processWebhookEvent(event, { store, mode: stripeMode() });
      return res.status(out.http).json(out.body);
    } catch (err) {
      // Return 500 so Stripe retries (rate-limited by Stripe itself)
      console.error('[payments] webhook handler failed:', err.message);
      res.status(500).send(safeErrorMessage(err));
    }
  }
);

async function handleCheckoutCompleted(session, eventId) {
  const sessionId = session.id;
  const paymentIntentId = session.payment_intent;

  // Mark all pending payments tied to this session as succeeded
  const { data: payments } = await supabase
    .from('payments')
    .update({
      status: 'succeeded',
      processor_payment_id: paymentIntentId,
      processor_metadata: { last_event_id: eventId, session_completed: true },
      paid_at: new Date().toISOString(),
    })
    .eq('processor_session_id', sessionId)
    .eq('status', 'pending')
    .select('id, product_id, product_type');

  if (!payments || !payments.length) return;

  // Find the rental tied to these payments + confirm it
  const rentalId = payments[0].product_id;
  const productType = payments[0].product_type;

  if (productType === 'amenity_rental') {
    await supabase
      .from('amenity_rentals')
      .update({
        status: 'confirmed',
        confirmed_at: new Date().toISOString(),
      })
      .eq('id', rentalId)
      .eq('status', 'pending_payment');

    // Fire confirmation email (best-effort; non-fatal on failure)
    try { await sendRentalConfirmationEmail(rentalId); }
    catch (e) { console.warn('[payments] confirmation email failed:', e.message); }
  }
  // Assessment payments never reach here: lib/payments/payment_lifecycle.js owns them.
}

async function handlePaymentFailed(intent, eventId) {
  const piId = intent.id;
  await supabase
    .from('payments')
    .update({
      status: 'failed',
      failure_reason: intent.last_payment_error?.message || 'payment failed',
      processor_metadata: { last_event_id: eventId },
    })
    .eq('processor_payment_id', piId)
    .eq('status', 'pending');
}

async function handleChargeRefunded(charge, eventId) {
  const piId = charge.payment_intent;
  // Update each related payment row's refunded total
  const refundedTotal = charge.amount_refunded || 0;
  const refundComplete = charge.refunded === true;

  await supabase
    .from('payments')
    .update({
      status: refundComplete ? 'refunded' : 'partially_refunded',
      refunded_amount_cents: refundedTotal,
      refunded_at: new Date().toISOString(),
      processor_metadata: { last_event_id: eventId, charge_id: charge.id },
    })
    .eq('processor_payment_id', piId);
}

async function handleAccountUpdated(account, eventId) {
  // A connected account's status changed (e.g., onboarding completed, requirements due).
  // Surface to communities table so admin UI can show the current state.
  const acctId = account.id;
  if (!acctId) return;
  require('../lib/payments/connected_account_check').clearAccountCheck(acctId);
  const newStatus = account.charges_enabled
    ? 'enabled'
    : account.requirements?.disabled_reason
      ? 'restricted'
      : 'in_progress';
  await supabase
    .from('communities')
    .update({
      stripe_onboarding_status: newStatus,
      stripe_onboarded_at: account.charges_enabled ? new Date().toISOString() : null,
    })
    .eq('stripe_connected_account_id', acctId);
}

// ============================================================================
// GET /api/payments/by-session/:session_id
// Used by the rental confirmation page (post-redirect from Stripe). Returns
// a thin status payload — reference number, status, no card details.
// ============================================================================
router.get('/by-session/:session_id', async (req, res) => {
  try {
    const { data: payments, error } = await supabase
      .from('payments')
      .select('id, product_type, product_id, status, amount_cents, fee_type')
      .eq('processor_session_id', req.params.session_id);
    if (error) throw error;
    if (!payments.length) return res.status(404).json({ error: 'session not recognized' });

    const productId = payments[0].product_id;
    const status = payments.every((p) => p.status === 'succeeded') ? 'succeeded'
                 : payments.some((p) => p.status === 'failed')     ? 'failed'
                 : 'pending';

    const { data: rental } = await supabase
      .from('amenity_rentals')
      .select('reference_number, status, event_date, arrival_time, departure_time, renter_name, community:communities(name)')
      .eq('id', productId)
      .maybeSingle();

    res.json({
      session_status: status,
      reference_number: rental?.reference_number,
      rental_status: rental?.status,
      community: rental?.community?.name,
      event_date: rental?.event_date,
      arrival_time: rental?.arrival_time,
      departure_time: rental?.departure_time,
      renter_name: rental?.renter_name,
      total_amount_cents: payments.reduce((s, p) => s + p.amount_cents, 0),
    });
  } catch (err) {
    console.error('[payments] by-session lookup failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ============================================================================
// POST /api/payments/:id/refund
// Admin action. Body: { amount_cents?, reason, reverse_transfer? }
// Online ASSESSMENT payments (Ed 2026-12-03): { refund_reason: 'homeowner_request'
//   (Bedrock keeps its fee) | 'our_error' | 'duplicate' (fee refunded too), note }
//   both required; recorded on the payment and in the audit log.
// Default refunds the full amount. amount_cents=N for partial.
// For HOA-side payments, the refund debits the HOA's Stripe Connect balance.
// For Bedrock-side payments (management fees), refund debits Bedrock's platform.
// ============================================================================
router.post('/:id/refund', express.json({ limit: '32kb' }), async (req, res) => {
  try {
    // OWNER ONLY (Ed 2026-12-03): a refund moves money out, so executing one is the
    // owner's decision (same check as the fee schedule save). Staff and AI teammates
    // prepare and recommend a refund through their objective; they never execute it.
    // The live $1 verification refunds itself from the webhook (payment_store), not here.
    const actor = await require('./_require_admin').requireOwner(req, res);
    if (!actor) return;
    const { amount_cents, reason, reverse_transfer } = req.body || {};

    const { data: payment, error } = await supabase
      .from('payments')
      .select('*')
      .eq('id', req.params.id)
      .single();
    if (error) throw error;
    if (!payment) return res.status(404).json({ error: 'payment not found' });

    // One refund path (lib/payments/refund_payment.js), shared with the live
    // $1 verification so the two can never behave differently.
    const { refundPaymentRow } = require('../lib/payments/refund_payment');
    const category = String(req.body.refund_reason || '').trim() || null;
    const note = String(req.body.note || reason || '').trim().slice(0, 400);
    const refund = await refundPaymentRow({ supabase, stripeLib }, payment, {
      amountCents: amount_cents, reason, reverseTransfer: reverse_transfer,
      refundApplicationFee: req.body.refund_application_fee === true,
      category, note,
    });
    if (refund.refund_id || refund.ok) {
      // Money moved: audit who, why and whether the fee was kept.
      const { error: aErr } = await supabase.from('portal_audit_log').insert({
        action: 'payment_refund', resource_type: 'property', resource_id: payment.property_id || null,
        performed_by: (actor && actor.email) || 'staff',
        notes: `payment ${payment.id} refund ${refund.refund_id || '?'} reason=${category || reason || 'none'}`
          + `${refund.ok ? ` fee_retained_cents=${refund.fee_retained_cents || 0}` : ` FAILED AFTER REFUND: ${refund.error}`}${note ? ` note: ${note}` : ''}`.slice(0, 1000),
      });
      if (aErr) console.error(`[payments] refund ${refund.refund_id} issued; audit entry failed: ${aErr.message}`);
    }
    if (!refund.ok) return res.status(refund.status || 500).json({ error: refund.error, ...(refund.hint ? { hint: refund.hint } : {}), ...(refund.refund_id ? { refund_id: refund.refund_id } : {}) });

    res.json({
      ok: true,
      refund_id: refund.refund_id,
      amount_cents: refund.amount_cents,
      status: refund.status,
      fee_retained_cents: refund.fee_retained_cents || 0,
    });
  } catch (err) {
    console.error('[payments] refund failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ============================================================================
// GET /api/payments/verify/:sessionId  (staff) — VERIFICATION HARNESS
// ----------------------------------------------------------------------------
// Prove the whole chain end-to-end for one payment, READ-ONLY: the ledger rows
// succeeded, the AR subledger recorded the payment, and the GL posted
// Dr Cash (1000) / Cr AR (1300), balanced to the amount. Run it after the first
// test payment so the money-hits-the-books chain isn't a leap of faith. Reports
// each link as pass/fail and explains expected non-posts (not-live-GL). (Ed 2026-08-08.)
// ============================================================================
router.get('/verify/:sessionId', async (req, res) => {
  try {
    const sessionId = req.params.sessionId;
    const { data: pays } = await supabase.from('payments')
      .select('fee_type, payee, amount_cents, status, paid_at, community_id, product_id, product_type')
      .eq('processor_session_id', sessionId);
    const payments = pays || [];
    const assessment = payments.find((p) => p.fee_type === 'assessment' && p.product_type === 'assessment_payment');
    const all_succeeded = payments.length > 0 && payments.every((p) => p.status === 'succeeded');

    let community = null, glEntry = null, subledger = null;
    const amt = assessment ? Math.abs(Number(assessment.amount_cents) || 0) : 0;

    if (assessment) {
      const { data: comm } = await supabase.from('communities')
        .select('id, name, gl_cutover_date').eq('id', assessment.community_id).maybeSingle();
      community = comm || null;

      // GL journal entry — keyed to source_module='payment_intake' + source_reference=<session>.
      const { data: je } = await supabase.from('journal_entries')
        .select('id, posting_date, reference, total_debits_cents, total_credits_cents, status')
        .eq('community_id', assessment.community_id).eq('source_module', 'payment_intake')
        .eq('source_reference', sessionId).maybeSingle();
      if (je) {
        const { data: lines } = await supabase.from('journal_entry_lines')
          .select('debit_cents, credit_cents, account_id').eq('journal_entry_id', je.id);
        const acctIds = [...new Set((lines || []).map((l) => l.account_id))];
        const { data: accts } = acctIds.length
          ? await supabase.from('chart_of_accounts').select('id, account_number, account_name').in('id', acctIds)
          : { data: [] };
        const byId = Object.fromEntries((accts || []).map((a) => [a.id, a]));
        glEntry = {
          id: je.id, posting_date: je.posting_date, reference: je.reference, status: je.status,
          total_debits_cents: je.total_debits_cents, total_credits_cents: je.total_credits_cents,
          lines: (lines || []).map((l) => ({
            account_number: byId[l.account_id] ? byId[l.account_id].account_number : null,
            account_name: byId[l.account_id] ? byId[l.account_id].account_name : null,
            debit_cents: l.debit_cents, credit_cents: l.credit_cents,
          })),
        };
      }

      // AR subledger — homeowner_transactions payment row keyed to the session.
      const { data: sub } = await supabase.from('homeowner_transactions')
        .select('id, transaction_date, amount_cents, description, txn_type')
        .contains('raw_row_jsonb', { stripe_session_id: sessionId }).limit(1).maybeSingle();
      subledger = sub || null;
    }

    const cutover = community && community.gl_cutover_date;
    const isLiveGL = !!cutover && String(cutover).slice(0, 10) <= new Date().toISOString().slice(0, 10);
    const drCash = glEntry && glEntry.lines.find((l) => l.account_number === '1000' && Number(l.debit_cents) > 0);
    const crAR = glEntry && glEntry.lines.find((l) => l.account_number === '1300' && Number(l.credit_cents) > 0);

    res.json({
      session_id: sessionId,
      found: payments.length > 0,
      amount_cents: amt,
      payments,
      checks: {
        payment_succeeded: all_succeeded,
        live_gl_community: isLiveGL,
        gl_posted: !!glEntry,
        gl_dr_cash_cr_ar: !!(drCash && crAR),
        gl_balanced: glEntry ? (Number(glEntry.total_debits_cents) === Number(glEntry.total_credits_cents) && Number(glEntry.total_debits_cents) === amt) : false,
        ar_subledger_posted: !!subledger,
      },
      gl_entry: glEntry,
      ar_subledger: subledger,
      community: community ? { id: community.id, name: community.name, gl_cutover_date: community.gl_cutover_date, is_live_gl: isLiveGL } : null,
      note: !assessment
        ? 'No assessment payment found for this session id.'
        : (!isLiveGL ? 'Community is not on live GL — the GL post is intentionally skipped (AR subledger still records it). This is expected, not a failure.' : null),
    });
  } catch (err) {
    console.error('[payments] verify failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ============================================================================
// GET /api/payments/:id  (admin)
// ============================================================================
router.get('/:id', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('payments')
      .select('*')
      .eq('id', req.params.id)
      .maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'not found' });
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ============================================================================
// Internal — confirmation email sender (called from webhook on payment success)
// ============================================================================
async function sendRentalConfirmationEmail(rentalId) {
  const { data: rental } = await supabase
    .from('amenity_rentals')
    .select(`
      *,
      amenity:amenities(name, amenity_type, street_address, rules_url),
      community:communities(name, slug, hoa_legal_name)
    `)
    .eq('id', rentalId)
    .maybeSingle();
  if (!rental) return;

  const { data: payments } = await supabase
    .from('payments')
    .select('fee_type, amount_cents, refundable, payee_display_name, status')
    .eq('product_type', 'amenity_rental')
    .eq('product_id', rentalId)
    .eq('status', 'succeeded');

  const totalPaid = (payments || []).reduce((s, p) => s + p.amount_cents, 0);
  const refundableTotal = (payments || []).filter((p) => p.refundable)
    .reduce((s, p) => s + p.amount_cents, 0);

  const feeRows = (payments || []).map((p) => `
    <tr>
      <td style="padding:6px 12px; font-size:13px;">${p.fee_type.replace(/_/g, ' ')}${p.refundable ? ' (refundable)' : ''}</td>
      <td style="padding:6px 12px; font-size:13px; text-align:right;">${dollars(p.amount_cents)}</td>
    </tr>`).join('');

  const html = `
    <p>Dear ${escapeHtml(rental.renter_name)},</p>
    <p>Your ${escapeHtml(rental.amenity.name)} rental at ${escapeHtml(rental.community.name)} is confirmed.</p>
    <table style="border-collapse:collapse; margin: 14px 0; font-family: Georgia, serif;">
      <tr><td style="padding:4px 12px; color:#666;">Reference</td><td style="padding:4px 12px; font-family: monospace;">${escapeHtml(rental.reference_number)}</td></tr>
      <tr><td style="padding:4px 12px; color:#666;">Date</td><td style="padding:4px 12px;">${escapeHtml(rental.event_date)}</td></tr>
      <tr><td style="padding:4px 12px; color:#666;">Time</td><td style="padding:4px 12px;">${escapeHtml(rental.arrival_time)} – ${escapeHtml(rental.departure_time)}</td></tr>
      <tr><td style="padding:4px 12px; color:#666;">Address</td><td style="padding:4px 12px;">${escapeHtml(rental.amenity.street_address || '')}</td></tr>
    </table>
    <h3 style="font-family: Georgia, serif; color: #1A3050;">Payment</h3>
    <table style="border-collapse:collapse;">${feeRows}
      <tr><td style="padding:6px 12px; border-top:1px solid #ccc;"><strong>Total paid</strong></td><td style="padding:6px 12px; text-align:right; border-top:1px solid #ccc;"><strong>${dollars(totalPaid)}</strong></td></tr>
      ${refundableTotal ? `<tr><td style="padding:4px 12px; color:#666; font-size:12px;">Refundable on successful inspection</td><td style="padding:4px 12px; text-align:right; color:#666; font-size:12px;">${dollars(refundableTotal)}</td></tr>` : ''}
    </table>
    <p style="margin-top:18px;">Please review the rental agreement you signed for the full list of expectations (cleaning, hours, prohibited activities). A reminder will be sent the day before your event.</p>
    <p>Questions: reply to this email or contact us at <a href="mailto:info@bedrocktx.com">info@bedrocktx.com</a> · (832) 588-2485.</p>
    <p style="color:#555; font-size:11px; margin-top:24px;">
      Sent on behalf of ${escapeHtml(rental.community.hoa_legal_name || rental.community.name)} by Bedrock Association Management.
    </p>
  `;

  await sendEmail({
    to: rental.renter_email,
    subject: `${rental.community.name} ${rental.amenity.name} — Reservation Confirmed (${rental.reference_number})`,
    html,
    tags: [
      { name: 'module', value: 'amenity_rental' },
      { name: 'community', value: rental.community.slug || 'unknown' },
      { name: 'amenity_type', value: rental.amenity.amenity_type || 'unknown' },
    ],
  });
}

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

module.exports = { router, createAssessmentCheckout };
