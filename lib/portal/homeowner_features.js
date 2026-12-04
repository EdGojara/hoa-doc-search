// ============================================================================
// lib/portal/homeowner_features.js  (Ed 2026-12-04)
// ----------------------------------------------------------------------------
// Ed: "Make sure the features described are actually available to homeowners when their invitations are released."
//
// The ONE decision of what the statement insert and every homeowner portal email may promise for an association.
// FAIL-CLOSED: a feature is named only when the association's own configuration shows it to homeowners.
//   balance       account balance and transaction history   lib/portal/financial_access (balance)
//   payments      view and pay the annual assessment online  lib/portal/financial_access (payments)
//   methods       { bank, credit, debit } accepted online     the owner's fee rules (payment_fees), only when payments
//   compliance    property compliance notices               portal_module_config.compliance.status === 'live'
//   arc           architectural improvement requests        portal_module_config.arc.status === 'live'
//   community     community information and announcements   share_news or events live
// The community row needs portal_module_config, is_demo, stripe_connected_account_id and stripe_onboarding_status
// (financial_access COLUMNS); a row without the Stripe columns gets no payments, never a guess.
// ============================================================================
'use strict';

const LIVE = (cfg, k) => !!(cfg && cfg[k] && typeof cfg[k] === 'object' && cfg[k].status === 'live');

function homeownerFeatures(community) {
  const cfg = community && community.portal_module_config && typeof community.portal_module_config === 'object' ? community.portal_module_config : {};
  const fa = require('./financial_access').decideFinancialAccess(community || null);
  let methods = { bank: false, credit: false, debit: false };
  if (fa.payments) {
    const fc = require('../payments/fee_quote').feeConfigFromCommunity(community);
    const c = (fc.ok && fc.config) || {};
    methods = { bank: !!(c.ach && c.ach.enabled), credit: !!(c.credit_card && c.credit_card.enabled), debit: !!(c.debit_card && c.debit_card.enabled) };
  }
  return {
    balance: !!fa.balance,
    payments: !!(fa.balance && fa.payments),
    methods,
    compliance: LIVE(cfg, 'compliance'),
    arc: LIVE(cfg, 'arc'),
    community: LIVE(cfg, 'share_news') || LIVE(cfg, 'events'),
    reason: fa.reason || null,
  };
}

const NONE = Object.freeze({ balance: false, payments: false, methods: { bank: false, credit: false, debit: false }, compliance: false, arc: false, community: false });

/** The association's features from its row; any lookup failure names nothing (fail-closed). Never throws. */
async function homeownerFeaturesFor(supabase, communityId) {
  if (!communityId) return { ...NONE, reason: 'no_community' };
  try {
    const { data, error } = await supabase.from('communities').select(require('./financial_access').COLUMNS).eq('id', communityId).maybeSingle();
    if (error || !data) return { ...NONE, reason: 'lookup_failed' };
    return homeownerFeatures(data);
  } catch (e) {
    return { ...NONE, reason: 'lookup_failed' };
  }
}

/** PURE: "a, b and c" (no serial comma, Ed's style). */
function joinList(parts) {
  const p = parts.filter(Boolean);
  if (p.length <= 1) return p[0] || '';
  return `${p.slice(0, -1).join(', ')} and ${p[p.length - 1]}`;
}

/** PURE: "bank account, credit card or debit card" from the accepted methods. */
function methodList(m) {
  const p = [m && m.bank && 'bank account', m && m.credit && 'credit card', m && m.debit && 'debit card'].filter(Boolean);
  if (p.length <= 1) return p[0] || '';
  return `${p.slice(0, -1).join(', ')} or ${p[p.length - 1]}`;
}

module.exports = { homeownerFeatures, homeownerFeaturesFor, NONE, joinList, methodList, COLUMNS: require('./financial_access').COLUMNS };
