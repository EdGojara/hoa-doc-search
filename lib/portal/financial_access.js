// ============================================================================
// lib/portal/financial_access.js  (Ed 2026-11-16)
// ----------------------------------------------------------------------------
// May homeowners in this association see their balance, and may they pay online?
// The ONE decision every homeowner surface uses: the portal home (balance stat,
// balance tile, Pay button), GET /api/portal/balance, GET /api/portal/transactions,
// and every assessment checkout a homeowner can start (portal Pay, emailed pay
// link) in lib/payments/assessment_checkout.js.
//
// FAIL-CLOSED and per association. Off unless the association's
// portal_module_config carries all of:
//   balance.status === 'live'                      the balance tile is switched on
//   homeowner_financials.verified_at + verified_by  a person recorded that its
//                                                   homeowner balances are verified
//                                                   (conversion done, payments
//                                                   imported and current)
// Payments additionally need homeowner_financials.payments === true AND a Stripe
// connected account whose onboarding is 'enabled'. A connected Stripe account
// alone never enables payments. Anything missing or malformed means off.
//
// Demo communities keep their sample balances (no real homeowner); their
// checkout is still bounded by the Stripe mode gate (test key: sandbox lot only).
// Staff screens are not affected.
// ============================================================================
'use strict';

const HIDDEN_REASON = 'Online balances and payments are not available for this association.';

function decideFinancialAccess(community) {
  if (!community || typeof community !== 'object') return { balance: false, payments: false, reason: 'no_community' };
  if (community.is_demo === true) {
    // Sample balances on a demo association: a lot with no activity shows $0.00 as of today.
    const today = new Date().toISOString().slice(0, 10);
    return { balance: true, payments: !!community.stripe_connected_account_id, reason: 'demo_community', ledger_through: today, balance_as_of: today };
  }
  const cfg = community.portal_module_config && typeof community.portal_module_config === 'object' ? community.portal_module_config : {};
  const tileLive = !!(cfg.balance && cfg.balance.status === 'live');
  const hf = cfg.homeowner_financials && typeof cfg.homeowner_financials === 'object' ? cfg.homeowner_financials : {};
  const verified = !!(String(hf.verified_at || '').trim() && String(hf.verified_by || '').trim());
  if (!tileLive) return { balance: false, payments: false, reason: 'balance_off' };
  if (!verified) return { balance: false, payments: false, reason: 'balances_not_verified' };
  // The date the owner stated the homeowner ledger is complete through (written
  // with the verification stamp). Homeowners see it as "shown through"; null when
  // the stamp predates the field, and then no date is claimed.
  const ledger_through = isIsoDate(hf.ledger_through) ? hf.ledger_through : null;
  // The date a balance is shown "as of" (Ed 2026-11-29 launch review): the stated
  // ledger-through date, else the day the owner verified the balances. It backs the
  // $0.00 shown for a lot with no ledger rows on a verified ledger, so an older stamp
  // without ledger_through no longer shows "no data". ledger_through itself stays the
  // owner's stated date only (null when not stated); a balance is never shown unverified.
  const verifiedDay = String(hf.verified_at || '').slice(0, 10);
  const balance_as_of = ledger_through || (isIsoDate(verifiedDay) ? verifiedDay : null);
  if (hf.payments !== true) return { balance: true, payments: false, reason: 'payments_off', ledger_through, balance_as_of };
  if (!community.stripe_connected_account_id || community.stripe_onboarding_status !== 'enabled') {
    return { balance: true, payments: false, reason: 'stripe_not_ready', ledger_through, balance_as_of };
  }
  // At least one payment method accepted under a valid fee schedule (Ed 2026-12-03). Every
  // method off (or no valid schedule) means no online payment: no Pay button, and the
  // homeowner sees the one "not available" line instead of a Pay page that refuses.
  // Bank account on with cards off is payable; nothing about cards is shown.
  const FQ = require('../payments/fee_quote');
  const fc = FQ.feeConfigFromCommunity(community);
  if (!fc.ok || !FQ.stripePaymentMethodTypes(fc.config).length) {
    return { balance: true, payments: false, reason: fc.ok ? 'no_payment_methods' : 'payment_fees_not_configured', ledger_through, balance_as_of };
  }
  return { balance: true, payments: true, reason: 'enabled', ledger_through, balance_as_of };
}

function isIsoDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T12:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

// The verification stamp is written ONLY by the owner's balances switch
// (POST /api/portal-admin/community/:id/homeowner-balances), and the payment fee
// rules (payment_fees, lib/payments/fee_quote.js) ONLY by the owner's fee endpoint
// (POST /api/portal-admin/community/:id/payment-fees). Every other config write
// carries both forward and ignores them in its input, so a tile edit can neither
// forge nor silently wipe them. (Ed 2026-11-21.)
// portal_pilot (the owner's pilot allowlist, POST .../pilot) is carried the same way,
// and so is invitation_release (the owner's release of the public launch hold,
// POST .../invitation-release; lib/portal/launch_hold.js). (Ed 2026-12-01.)
const OWNER_ONLY_KEYS = ['homeowner_financials', 'payment_fees', 'portal_pilot', 'invitation_release'];
function carryFinancialStamp(prevCfg, nextCfg) {
  const out = { ...(nextCfg || {}) };
  for (const k of OWNER_ONLY_KEYS) {
    delete out[k];
    const prev = prevCfg && prevCfg[k];
    if (prev && typeof prev === 'object') out[k] = prev;
  }
  return out;
}

// Balances on: the balance tile live + the stamp naming who verified and when.
// Payments are never switched on here; an existing payments flag is kept.
function balancesOnConfig(cfg, { verifiedBy, note, at, ledgerThrough }) {
  const prev = (cfg && cfg.homeowner_financials) || {};
  return { ...(cfg || {}), balance: { ...((cfg && cfg.balance) || {}), status: 'live' },
    homeowner_financials: { ...prev, verified_at: at, verified_by: verifiedBy, note: note || null,
      ledger_through: isIsoDate(ledgerThrough) ? ledgerThrough : null, payments: prev.payments === true } };
}
function balancesOffConfig(cfg) {
  const out = { ...(cfg || {}), balance: { ...((cfg && cfg.balance) || {}), status: 'hidden' } };
  delete out.homeowner_financials;
  return out;
}

// Payments on/off (owner switch, POST .../homeowner-payments). On needs balances
// verified (the stamp) and fee rules set; Stripe readiness is still checked by
// decideFinancialAccess at every payment. Returns { ok, cfg } or { ok:false, error }.
function paymentsSwitchConfig(cfg, { on, by, at }) {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  const hf = c.homeowner_financials && typeof c.homeowner_financials === 'object' ? c.homeowner_financials : null;
  if (!on) {
    if (!hf) return { ok: true, cfg: { ...c } };
    return { ok: true, cfg: { ...c, homeowner_financials: { ...hf, payments: false, payments_set_by: by, payments_set_at: at } } };
  }
  const verified = !!(hf && String(hf.verified_at || '').trim() && String(hf.verified_by || '').trim() && c.balance && c.balance.status === 'live');
  if (!verified) return { ok: false, error: 'balances_not_verified' };
  if (!c.payment_fees || typeof c.payment_fees !== 'object') return { ok: false, error: 'payment_fees_not_set' };
  return { ok: true, cfg: { ...c, homeowner_financials: { ...hf, payments: true, payments_set_by: by, payments_set_at: at } } };
}

const COLUMNS = 'id, name, is_demo, portal_module_config, stripe_connected_account_id, stripe_onboarding_status';

// Loads the association and decides. A lookup failure is a refusal, never a pass.
async function financialAccessFor(supabase, communityId) {
  if (!communityId) return { balance: false, payments: false, reason: 'no_community' };
  try {
    const { data, error } = await supabase.from('communities').select(COLUMNS).eq('id', communityId).maybeSingle();
    if (error || !data) {
      if (error) console.warn('[financial_access] lookup failed (refusing):', error.message);
      return { balance: false, payments: false, reason: 'lookup_failed' };
    }
    return decideFinancialAccess(data);
  } catch (e) {
    console.warn('[financial_access] lookup threw (refusing):', e.message);
    return { balance: false, payments: false, reason: 'lookup_failed' };
  }
}

// The portal_module_config the homeowner's browser receives: the balance tile is
// hidden whenever balances are not allowed, whatever the stored config says.
function presentedModuleConfig(cfg, access) {
  const out = { ...(cfg && typeof cfg === 'object' ? cfg : {}) };
  delete out.homeowner_financials;   // owner bookkeeping, not for the browser
  delete out.payment_fees;           // fee policy: the browser gets the server's quote, never the rules
  delete out.portal_pilot;           // the owner's pilot allowlist: never to a homeowner
  delete out.invitation_release;     // the owner's launch-hold release: owner bookkeeping
  if (!access.balance) out.balance = { ...(out.balance || {}), status: 'hidden' };
  return out;
}

module.exports = { isIsoDate, decideFinancialAccess, financialAccessFor, presentedModuleConfig, HIDDEN_REASON, COLUMNS, carryFinancialStamp, balancesOnConfig, balancesOffConfig, paymentsSwitchConfig };
