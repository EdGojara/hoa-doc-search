// ============================================================================
// lib/payments/fee_quote.js  (Ed 2026-11-21)
// ----------------------------------------------------------------------------
// The ONE place a homeowner assessment payment's processing fee is decided.
// Nothing in the browser computes a fee; the portal shows what this returns.
//
// Model (Ed 2026-11-21, per-method schedule Ed 2026-12-03): Bedrock's
// electronic payment processing fee, collected as the Stripe Connect
// application fee, kept separate from the association's assessment proceeds and
// never posted to the homeowner ledger. One rule per payment method:
//   ach          bank account (us_bank_account)
//   credit_card  credit cards, and any card whose funding Stripe reports as unknown
//   debit_card   debit and prepaid cards
// Each rule: fee = round(amount * percent_bps / 10000) + fixed_cents, then
// clamped to [min_cents, max_cents] (either may be null = no bound).
// Disclosed with the amount and total before the homeowner authorizes payment.
//
// Per-association config, FAIL-CLOSED. communities.portal_module_config.payment_fees:
//   v2 (written by the owner screen):
//   { version: 2,
//     ach:         { enabled, percent_bps, fixed_cents, min_cents|null, max_cents|null },
//     credit_card: { ... same ... },
//     debit_card:  { ... same ... } }
//   enabled (Ed 2026-12-03), per method, FAIL-CLOSED FOR CARDS: credit_card and
//   debit_card are accepted only when enabled === true; ach is accepted unless
//   enabled === false. A config saved before the switch existed (or a v1 one)
//   therefore keeps bank payments working and cards off. A method that is off
//   is not offered by Stripe setup, is refused at quote and confirm, and is left
//   out of every disclosure (Pay page, autopay terms, printed statement).
//   v1 (legacy, READ ONLY, converted on read):
//   { card_fee_bps, debit_card_fee_bps|null, ach_fee_cents,
//     ach_tier_threshold_cents|null, ach_fee_above_cents|null }
//   The v1 two-tier ACH fee ($X up to and including a threshold, $Y above) has
//   no v2 equivalent, so it is carried as ach.legacy_tier on the read path only.
// Missing or malformed -> online payment refused with a clear message; never a
// default fee. MAX_FEE_BPS / MAX_FEE_CENTS are typo guards, not pricing decisions.
//
// The quote is bound to the payment method, lot, owner tenure and amounts by an
// HMAC-signed token. Confirm re-computes everything and refuses if anything
// moved; the client's numbers are never used.
// ============================================================================
'use strict';
const crypto = require('crypto');

const MAX_FEE_BPS = 1000;
const MAX_FEE_CENTS = 10000; // $100: typo guard for fixed, minimum and maximum
const QUOTE_TTL_SECONDS = 15 * 60;
const NOT_CONFIGURED_HINT = 'Online payment is not available for this association yet (payment fees have not been set up). Please contact management to pay.';
const METHODS = ['ach', 'credit_card', 'debit_card'];
const METHOD_LABELS = { ach: 'Bank account', credit_card: 'Credit card', debit_card: 'Debit or prepaid card' };

const isNonNegInt = (v) => Number.isInteger(v) && v >= 0;
const bpsOk = (v) => isNonNegInt(v) && v <= MAX_FEE_BPS;
const centsOk = (v) => isNonNegInt(v) && v <= MAX_FEE_CENTS;
const bad = (detail) => ({ ok: false, error: 'payment_fees_invalid', detail });
const rule = (percent_bps, fixed_cents, min_cents = null, max_cents = null, enabled = false) => ({ enabled, percent_bps, fixed_cents, min_cents, max_cents });
// The default when 'enabled' is absent: bank account on, cards off.
const DEFAULT_ENABLED = { ach: true, credit_card: false, debit_card: false };
const isEnabled = (method, v) => (DEFAULT_ENABLED[method] ? v !== false : v === true);

// One method's rule. -> { ok:true, rule } | { ok:false, ... }
function validateRule(method, r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return bad(`${method} fee rule is missing`);
  if (r.enabled != null && typeof r.enabled !== 'boolean') return bad(`${method}.enabled must be true or false`);
  const min = r.min_cents == null ? null : r.min_cents;
  const max = r.max_cents == null ? null : r.max_cents;
  if (!bpsOk(r.percent_bps)) return bad(`${method}.percent_bps must be whole basis points from 0 to ${MAX_FEE_BPS}`);
  if (!centsOk(r.fixed_cents)) return bad(`${method}.fixed_cents must be whole cents from 0 to ${MAX_FEE_CENTS}`);
  if (min !== null && !centsOk(min)) return bad(`${method}.min_cents must be empty or whole cents from 0 to ${MAX_FEE_CENTS}`);
  if (max !== null && !centsOk(max)) return bad(`${method}.max_cents must be empty or whole cents from 0 to ${MAX_FEE_CENTS}`);
  if (min !== null && max !== null && min > max) return bad(`${method} minimum is above its maximum`);
  return { ok: true, rule: rule(r.percent_bps, r.fixed_cents, min, max, isEnabled(method, r.enabled)) };
}

// v1 (legacy) -> normalized v2. Read path only; nothing writes v1 any more.
function fromLegacy(raw) {
  const { card_fee_bps: card, ach_fee_cents: ach } = raw;
  const debit = raw.debit_card_fee_bps == null ? null : raw.debit_card_fee_bps;
  const thr = raw.ach_tier_threshold_cents == null ? null : raw.ach_tier_threshold_cents;
  const above = raw.ach_fee_above_cents == null ? null : raw.ach_fee_above_cents;
  if (!bpsOk(card)) return bad(`card_fee_bps must be whole basis points from 0 to ${MAX_FEE_BPS}`);
  if (debit !== null && !bpsOk(debit)) return bad(`debit_card_fee_bps must be null or whole basis points from 0 to ${MAX_FEE_BPS}`);
  if (!isNonNegInt(ach)) return bad('ach_fee_cents must be whole cents >= 0');
  if ((thr === null) !== (above === null)) return bad('ach_tier_threshold_cents and ach_fee_above_cents must both be set or both be empty');
  if (thr !== null && (!Number.isInteger(thr) || thr <= 0)) return bad('ach_tier_threshold_cents must be whole cents > 0');
  if (above !== null && !isNonNegInt(above)) return bad('ach_fee_above_cents must be whole cents >= 0');
  const achRule = rule(0, ach, null, null, DEFAULT_ENABLED.ach);
  if (thr !== null) achRule.legacy_tier = { threshold_cents: thr, above_cents: above };
  // v1 had no on/off: the defaults apply (bank on, cards off).
  return { ok: true, config: { version: 2, legacy: true, ach: achRule,
    credit_card: rule(card, 0, null, null, DEFAULT_ENABLED.credit_card), debit_card: rule(debit == null ? card : debit, 0, null, null, DEFAULT_ENABLED.debit_card) } };
}

// -> { ok:true, config } | { ok:false, error, detail }. config is always the
// normalized v2 shape: { version:2, ach, credit_card, debit_card }.
function validateFeeConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'payment_fees_not_configured', detail: 'no payment_fees config' };
  if (raw.version == null) return fromLegacy(raw);
  if (raw.version !== 2) return bad(`unknown payment_fees version ${JSON.stringify(raw.version)}`);
  const config = { version: 2 };
  for (const m of METHODS) {
    const v = validateRule(m, raw[m]);
    if (!v.ok) return v;
    config[m] = v.rule;
  }
  return { ok: true, config };
}

function feeConfigFromCommunity(community) {
  const cfg = community && community.portal_module_config && typeof community.portal_module_config === 'object' ? community.portal_module_config : {};
  return validateFeeConfig(cfg.payment_fees);
}

const pctText = (bps) => (bps / 100).toFixed(2).replace(/\.?0+$/, '');

// What the payment method is, from Stripe's PaymentMethod object.
// -> { ok:true, method_kind, funding, display } | { ok:false, error }
function classifyPaymentMethod(pm) {
  if (!pm || typeof pm !== 'object' || !pm.id) return { ok: false, error: 'payment_method_not_found' };
  if (pm.type === 'card' && pm.card) {
    const f = String(pm.card.funding || '').toLowerCase();
    const funding = ['credit', 'debit', 'prepaid'].includes(f) ? f : 'unknown';
    const brand = pm.card.display_brand || pm.card.brand || 'card';
    return { ok: true, method_kind: 'card', funding, display: `${brand} ending ${pm.card.last4 || '----'}` };
  }
  if (pm.type === 'us_bank_account' && pm.us_bank_account) {
    return { ok: true, method_kind: 'us_bank_account', funding: null, display: `${pm.us_bank_account.bank_name || 'Bank account'} ending ${pm.us_bank_account.last4 || '----'}` };
  }
  return { ok: false, error: 'unsupported_payment_method' };
}

const usd = (c) => '$' + (c / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

// computeFee / feeScheduleLines take the normalized config; a raw stored
// config (v1 or v2) is normalized here, and an invalid one throws (callers
// validate first, so this is a programming error, never a default fee).
function normalized(config) {
  if (config && config.version === 2 && METHODS.every((m) => config[m] && typeof config[m] === 'object')) return config;
  const v = validateFeeConfig(config);
  if (!v.ok) throw new Error(`invalid payment fee config: ${v.detail}`);
  return v.config;
}

// Which schedule rule a payment uses. Unknown card funding is priced as credit.
function ruleFor(methodKind, funding) {
  if (methodKind === 'us_bank_account') return 'ach';
  if (methodKind === 'card') return funding === 'debit' || funding === 'prepaid' ? 'debit_card' : 'credit_card';
  throw new Error(`unsupported method kind ${methodKind}`);
}

// One rule applied to the payment amount (whole cents).
function feeForRule(r, amountCents) {
  if (r.legacy_tier && amountCents > r.legacy_tier.threshold_cents) return r.legacy_tier.above_cents;
  let fee = Math.round((amountCents * r.percent_bps) / 10000) + r.fixed_cents;
  if (r.min_cents != null && fee < r.min_cents) fee = r.min_cents;
  if (r.max_cents != null && fee > r.max_cents) fee = r.max_cents;
  return fee;
}

// Plain-language rule, e.g. "1% (minimum $2.95, maximum $9.95)",
// "3% + $0.30", "$2.95", "no fee".
function ruleText(r) {
  if (r.legacy_tier) {
    return `${usd(r.fixed_cents)} up to and including ${usd(r.legacy_tier.threshold_cents)}; ${usd(r.legacy_tier.above_cents)} above ${usd(r.legacy_tier.threshold_cents)}`;
  }
  if (r.max_cents === 0) return 'no fee';
  if (r.percent_bps === 0) {
    const flat = feeForRule(r, 0);
    return flat > 0 ? usd(flat) : 'no fee';
  }
  const base = `${pctText(r.percent_bps)}%${r.fixed_cents > 0 ? ` + ${usd(r.fixed_cents)}` : ''}`;
  const bounds = [];
  if (r.min_cents != null && r.min_cents > r.fixed_cents) bounds.push(`minimum ${usd(r.min_cents)}`);
  if (r.max_cents != null) bounds.push(`maximum ${usd(r.max_cents)}`);
  return bounds.length ? `${base} (${bounds.join(', ')})` : base;
}

// The whole plain-language schedule: portal Pay page, autopay enrollment and
// the printed statement announcement all show these same lines, in this order.
// -> { ach, credit_card, debit_card, list: [ach, credit_card, debit_card] }
// Only methods that are ON appear: a method that is off has no key and is not
// in list.
function feeScheduleLines(rawConfig) {
  const config = normalized(rawConfig);
  const out = {};
  const on = enabledMethods(config);
  for (const m of on) out[m] = `${METHOD_LABELS[m]}: ${ruleText(config[m])}`;
  out.list = on.map((m) => out[m]);
  return out;
}

// ---------------------------------------------------------------- on / off
// The methods that are ON, in schedule order. A normalized rule always carries
// a boolean; a raw stored rule falls back to the defaults (bank on, cards off).
function enabledMethods(rawConfig) {
  const config = normalized(rawConfig);
  return METHODS.filter((m) => (typeof config[m].enabled === 'boolean' ? config[m].enabled : DEFAULT_ENABLED[m]));
}

// Stripe paymentMethodTypes for an ASSESSMENT payment / setup: 'card' only when
// at least one card method is on, 'us_bank_account' only when ach is on.
function stripePaymentMethodTypes(rawConfig) {
  const on = enabledMethods(rawConfig);
  const types = [];
  if (on.includes('credit_card') || on.includes('debit_card')) types.push('card');
  if (on.includes('ach')) types.push('us_bank_account');
  return types;
}

const CARDS_OFF_HINT = 'Card payments are not available yet. Please pay by bank account.';
const NO_METHODS_HINT = 'Online payment is not available for this association yet. Please contact management to pay.';

// May this payment method be used? -> null when allowed, else a refusal
// { ok:false, status:400, error:'payment_method_not_enabled', fee_rule, hint }.
function methodRefusal(rawConfig, methodKind, funding) {
  const on = enabledMethods(rawConfig);
  const m = ruleFor(methodKind, funding);
  if (on.includes(m)) return null;
  const refuse = (hint) => ({ ok: false, status: 400, error: 'payment_method_not_enabled', fee_rule: m, hint });
  if (m === 'ach') {
    return refuse(on.length ? 'Bank account payments are not available. Please pay by card.' : NO_METHODS_HINT);
  }
  const cardsOn = on.filter((x) => x !== 'ach');
  if (!cardsOn.length) return refuse(on.includes('ach') ? CARDS_OFF_HINT : NO_METHODS_HINT);
  // One card type on, this card is the other type.
  const other = m === 'credit_card' ? 'Credit cards are not accepted. Please pay with a debit card' : 'Debit and prepaid cards are not accepted. Please pay with a credit card';
  return refuse(`${other}${on.includes('ach') ? ' or a bank account' : ''}.`);
}

const NOUNS = { ach: 'bank account', credit_card: 'credit card', debit_card: 'debit or prepaid card' };

// Pure fee computation. assessmentCents must be a positive integer.
function computeFee({ assessmentCents, config, methodKind, funding }) {
  const m = ruleFor(methodKind, funding);
  const r = normalized(config)[m];
  const fee = feeForRule(r, assessmentCents);
  const kind = m === 'ach' ? 'ach_fee' : 'card_fee';
  return {
    fee_cents: fee, fee_kind: fee > 0 ? kind : 'none', fee_rule: m, fee_bps: r.percent_bps,
    fee_label: fee > 0 ? `Processing fee (${NOUNS[m]})` : null,
    disclosure: fee > 0
      ? `A ${usd(fee)} processing fee is added to this ${NOUNS[m]} payment.`
      : `No processing fee for this ${NOUNS[m]} payment.`,
  };
}

// ---------------------------------------------------------------- quote token
function signingKey() {
  const base = process.env.PORTAL_COOKIE_SECRET || process.env.STAFF_PASSWORD || process.env.SUPABASE_KEY || '';
  if (!base) return null;
  return crypto.createHmac('sha256', base).update('trusted-pay-quote-v1').digest();
}
const b64 = (s) => Buffer.from(s).toString('base64url');

function signQuote(q, { now = Date.now(), key = signingKey() } = {}) {
  if (!key) throw new Error('quote signing key not configured');
  const body = b64(JSON.stringify({ ...q, exp: Math.floor(now / 1000) + QUOTE_TTL_SECONDS }));
  const sig = crypto.createHmac('sha256', key).update(body).digest('base64url');
  return `${body}.${sig}`;
}

// -> { ok:true, quote } | { ok:false, error }
function verifyQuote(token, { now = Date.now(), key = signingKey() } = {}) {
  if (!key) return { ok: false, error: 'quote_signing_not_configured' };
  const parts = String(token || '').split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return { ok: false, error: 'quote_invalid' };
  const expect = crypto.createHmac('sha256', key).update(parts[0]).digest();
  let got;
  try { got = Buffer.from(parts[1], 'base64url'); } catch (_) { return { ok: false, error: 'quote_invalid' }; }
  if (got.length !== expect.length || !crypto.timingSafeEqual(got, expect)) return { ok: false, error: 'quote_invalid' };
  let q;
  try { q = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')); } catch (_) { return { ok: false, error: 'quote_invalid' }; }
  if (!q || !(q.exp > Math.floor(now / 1000))) return { ok: false, error: 'quote_expired' };
  return { ok: true, quote: q };
}

module.exports = {
  validateFeeConfig, feeConfigFromCommunity, classifyPaymentMethod, computeFee,
  signQuote, verifyQuote, MAX_FEE_BPS, MAX_FEE_CENTS, METHODS, METHOD_LABELS, pctText, usd, ruleFor, feeForRule, ruleText, feeScheduleLines, QUOTE_TTL_SECONDS, NOT_CONFIGURED_HINT,
  DEFAULT_ENABLED, enabledMethods, stripePaymentMethodTypes, methodRefusal, CARDS_OFF_HINT, NO_METHODS_HINT,
};
