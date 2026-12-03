// ============================================================================
// lib/payments/connect_onboarding.js  (Ed 2026-12-03)
// ----------------------------------------------------------------------------
// The ONE "Set up online payments" function: ensure a community has a Stripe
// Connect Express account in the mode the server runs in, and return the
// Stripe-hosted onboarding link. Used by the staff screen (POST
// /api/payments/connect/onboard, Accounting > Setup > Online Payments) and by
// the verified-owner-chat entry point (POST /api/payments/connect/onboard-owner-chat).
//
// Ed 12/3: "Start live Stripe onboarding for the remaining associations
// tonight. Complete everything possible using our existing records and bring me
// only the missing information or identity verification that requires my
// participation."
//
// So a NEW account is prefilled from records we already hold, the same values
// Canyon Gate's live account carries: legal name, EIN, business address and
// phone (the association's address in care of Bedrock, as on Canyon Gate),
// MCC 6513, website or product description, support email/phone, statement
// descriptor from the community name. NEVER prefilled here, only entered by the
// owner in Stripe's hosted form: the representative's identity (name, DOB, SSN,
// ID document) and the payout bank account.
//
// Stale ids (E1, 2026-11-27): a stored id that Stripe says does not exist in
// this mode (a sandbox account read with the live key) is written to the audit
// log and replaced. Any other lookup failure refuses: a network blip never
// orphans a real account.
//
// Nothing here enables payments for homeowners, touches fees, terms or the
// launch hold: the community's status is set to 'in_progress' (truthful: the
// account cannot take a charge until Stripe enables it).
// ============================================================================
'use strict';

const PRODUCT_DESCRIPTION = 'Homeowners association. Collects assessments and association fees from the owners of homes in the community.';

const digits = (s) => String(s || '').replace(/\D/g, '');

/** "(832) 588-2485" -> "+18325882485"; null when not a 10-digit US number. */
function e164(phone) {
  const d = digits(phone);
  if (d.length === 10) return `+1${d}`;
  if (d.length === 11 && d[0] === '1') return `+${d}`;
  return null;
}

/** "1601 Industrial Blvd, Ste 2880, Sugar Land, TX 77478" -> Stripe address, or null. */
function parseUsAddress(s) {
  const parts = String(s || '').split(',').map((x) => x.trim()).filter(Boolean);
  if (parts.length < 3) return null;
  const m = parts[parts.length - 1].match(/^([A-Z]{2})\s+(\d{5})(?:-\d{4})?$/);
  if (!m) return null;
  const city = parts[parts.length - 2];
  const street = parts.slice(0, -2);
  return { line1: street[0], line2: street.slice(1).join(', ') || undefined, city, state: m[1], postal_code: m[2], country: 'US' };
}

/** Statement descriptor from the community name, Stripe's rules: 5-22 chars, a letter, no <>\'"*. */
function statementDescriptor(name) {
  const s = String(name || '').toUpperCase().replace(/[^A-Z0-9 &.,-]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 22).trim();
  return s.length >= 5 && /[A-Z]/.test(s) ? s : null;
}
function descriptorPrefix(desc) {
  const p = String(desc || '').slice(0, 10).trim();
  return p.length >= 2 ? p : null;
}

/**
 * PURE. The prefill for a new account from records we hold.
 * community: { name, hoa_legal_name, legal_name, ein, website_url }
 * mgmt:      { contact_email, contact_phone, address }  (Bedrock, the managing agent)
 * -> { groups: { business_profile, company, settings }, sources, missing }
 *    missing lists what our records do not have (Stripe's form will ask).
 */
function prefillFromRecords(community, mgmt) {
  const c = community || {};
  const m = mgmt || {};
  const missing = [];
  const legalName = c.hoa_legal_name || c.legal_name || null;
  if (!legalName) missing.push('legal name');
  const ein = digits(c.ein);
  if (ein.length !== 9) missing.push('EIN');
  const address = parseUsAddress(m.address);
  if (!address) missing.push('business address');
  const phone = e164(m.contact_phone);
  if (!phone) missing.push('business phone');
  const supportEmail = /@/.test(String(m.contact_email || '')) ? String(m.contact_email).trim() : null;
  const url = /^https?:\/\//i.test(String(c.website_url || '')) ? String(c.website_url).trim() : null;
  const desc = statementDescriptor(c.name || legalName);

  const business_profile = {
    mcc: '6513',
    name: legalName || c.name || undefined,
    ...(url ? { url } : {}),
    product_description: PRODUCT_DESCRIPTION,
    ...(supportEmail ? { support_email: supportEmail } : {}),
    ...(phone ? { support_phone: phone } : {}),
  };
  const company = {
    ...(legalName ? { name: legalName } : {}),
    ...(ein.length === 9 ? { tax_id: ein } : {}),
    ...(address ? { address } : {}),
    ...(phone ? { phone } : {}),
  };
  const settings = desc ? { payments: { statement_descriptor: desc }, card_payments: { statement_descriptor_prefix: descriptorPrefix(desc) } } : null;
  return {
    groups: { business_profile, company, ...(settings ? { settings } : {}) },
    sources: {
      legal_name: c.hoa_legal_name ? 'communities.hoa_legal_name' : (c.legal_name ? 'communities.legal_name' : null),
      ein: ein.length === 9 ? 'communities.ein (mig 415/416)' : null,
      address: address ? 'management_companies.address (care of Bedrock, as on Canyon Gate)' : null,
      phone: phone ? 'management_companies.contact_phone' : null,
      support_email: supportEmail ? 'management_companies.contact_email' : null,
      url: url ? 'communities.website_url' : null,
      statement_descriptor: desc,
    },
    missing,
  };
}

/** What Stripe still needs, split: the owner's own participation vs other. */
function splitRequirements(fields) {
  const ed = []; const other = [];
  for (const f of fields || []) {
    if (/^(representative|person_|owners|directors|executives|individual|relationship)/.test(f) || /verification|dob|ssn|id_number|first_name|last_name/.test(f)) ed.push(f);
    else if (/^external_account/.test(f) || /bank/.test(f)) ed.push(f);
    else if (/^tos_acceptance/.test(f)) ed.push(f);
    else other.push(f);
  }
  return { owner_must_provide: ed, other };
}

/**
 * Ensure the account and make the onboarding link.
 * opts: { supabase, stripeLib, communityId, returnBase, performedBy, mode, canDo? (tests) }
 * -> { ok:true, account_id, created, replaced_stale_id, prefill, onboarding_url, expires_at }
 *  | { ok:false, status, error, ... }
 */
async function startConnectOnboarding({ supabase, stripeLib, communityId, returnBase, performedBy, mode, canDo = null }) {
  if (!stripeLib.isConfigured()) return { ok: false, status: 503, error: 'payment_not_configured', hint: 'Set STRIPE_SECRET_KEY first.' };
  if (!communityId) return { ok: false, status: 400, error: 'community_id_required' };

  // Don't onboard a community we are winding down (Ed 2026-08-21, Eaglewood).
  const gate = await (canDo || require('../community/lifecycle').canDo)('payments', communityId);
  if (!gate.allowed) return { ok: false, status: 409, error: 'community_not_taking_payments', detail: gate.reason };

  const { data: community, error: cErr } = await supabase.from('communities')
    .select('id, name, legal_name, hoa_legal_name, ein, website_url, stripe_connected_account_id, stripe_onboarding_status')
    .eq('id', communityId).maybeSingle();
  if (cErr) throw cErr;
  if (!community) return { ok: false, status: 404, error: 'community_not_found' };

  let accountId = community.stripe_connected_account_id;
  let replacedStaleId = null;
  if (accountId) {
    const CAC = require('./connected_account_check');
    const chk = await CAC.checkConnectedAccount(stripeLib, accountId, { mode, useCache: false });
    if (!chk.ok) return { ok: false, status: 502, error: 'stripe_status_unavailable', hint: 'Could not confirm the stored Stripe account. Try again in a minute.' };
    if (!chk.exists) {
      const staleId = accountId;
      const { error: aErr } = await supabase.from('portal_audit_log').insert({
        action: 'stripe_connected_account_replaced', resource_type: 'community', resource_id: community.id,
        performed_by: performedBy || 'staff',
        notes: `stored account ${staleId} (status ${community.stripe_onboarding_status || 'none'}) does not exist in ${mode} mode; replaced by a new ${mode} account`,
      });
      if (aErr) {
        console.error('[connect_onboarding] audit of stale account failed, not replacing:', aErr.message);
        return { ok: false, status: 500, error: 'audit_failed' };
      }
      console.warn(`[connect_onboarding] ${community.name} stored account ${staleId} not found in ${mode} mode; starting a new one`);
      CAC.clearAccountCheck(staleId);
      replacedStaleId = staleId;
      accountId = null;
    }
  }

  let created = false;
  let prefill = null;
  if (!accountId) {
    // Recover an account we already created for this community (DB link may
    // have been lost on an earlier store failure) before making a new one.
    const existing = await stripeLib.findConnectedAccountByCommunity(community.id);
    if (existing.ok && existing.account_id) {
      accountId = existing.account_id;
    } else {
      const acct = await stripeLib.createConnectedAccount({ communityId: community.id, communityName: community.hoa_legal_name || community.legal_name || community.name });
      if (!acct.ok) return { ok: false, status: 500, error: acct.error || 'account_create_failed', stripeCode: acct.stripeCode };
      accountId = acct.account_id;
      created = true;
    }
    const { error: upErr } = await supabase.from('communities').update({ stripe_connected_account_id: accountId, stripe_onboarding_status: 'in_progress', stripe_onboarded_at: null }).eq('id', community.id);
    if (upErr) {
      console.error(`[connect_onboarding] account ${accountId} created but not stored for ${community.id}: ${upErr.message}`);
      return { ok: false, status: 500, error: 'account_link_store_failed' };
    }
    prefill = await applyPrefill({ supabase, stripeLib, accountId, community });
  }

  const base = returnBase;
  const link = await stripeLib.createAccountLink({
    accountId, refreshUrl: base,
    returnUrl: base + (base.includes('?') ? '&' : '?') + 'stripe_onboarded=1',
  });
  if (!link.ok) return { ok: false, status: 500, error: link.error || 'link_create_failed', account_id: accountId };
  return { ok: true, account_id: accountId, created, replaced_stale_id: replacedStaleId, prefill, onboarding_url: link.url, expires_at: link.expires_at || null };
}

/**
 * Prefill a new (not yet submitted) account from our records. Each group is
 * sent on its own so one field Stripe declines never drops the rest; a
 * declined group is reported, and Stripe's form asks for it instead.
 */
async function applyPrefill({ supabase, stripeLib, accountId, community }) {
  const { BEDROCK_MGMT_CO_ID } = require('../company');
  const { data: mgmt, error: mErr } = await supabase.from('management_companies')
    .select('contact_email, contact_phone, address').eq('id', BEDROCK_MGMT_CO_ID).maybeSingle();
  if (mErr) console.warn('[connect_onboarding] management company read failed:', mErr.message);
  const p = prefillFromRecords(community, mgmt || {});
  const applied = []; const declined = [];
  for (const [group, value] of Object.entries(p.groups)) {
    const r = await stripeLib.updateAccount(accountId, { [group]: value });
    if (r.ok) applied.push(group);
    else { declined.push({ group, error: r.error }); console.warn(`[connect_onboarding] prefill ${group} declined for ${accountId}: ${r.error}`); }
  }
  return { applied, declined, missing_from_records: p.missing, sources: p.sources };
}

module.exports = { startConnectOnboarding, applyPrefill, prefillFromRecords, splitRequirements, statementDescriptor, parseUsAddress, e164, PRODUCT_DESCRIPTION };
