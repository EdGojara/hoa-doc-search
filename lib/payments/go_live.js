// ============================================================================
// lib/payments/go_live.js  (Ed 2026-12-02: "an operational homeowner portal with
// online payments available as each association completes its Stripe requirements")
// ----------------------------------------------------------------------------
// One read-only answer, per association, to "what still stands between this
// association and homeowners paying online?" It decides nothing and changes
// nothing: every gate below is enforced where it already lives. This only reads
// them so the owner (Accounting > Online Payments, All communities) and the
// readiness report see the same list, in the order Ed works it.
//
// Gates, in order:
//   live_account      a connected account that exists in the server's Stripe
//                     mode, and the server is in LIVE mode
//   kyc               Stripe says the account can take charges
//                     (connected_account_check; stored status when unchecked)
//   books             a payment posts to the books: gl_cutover_date set and both
//                     payment account roles (stripe_clearing, homeowner_ar)
//                     assigned (lib/payments/payment_store.js postPayment)
//   fee_schedule      portal_module_config.payment_fees valid (fee_quote.js)
//   payment_terms     a Payment Terms version is published (one for every
//                     association, lib/payments/terms.js; Ed 2026-12-03).
//                     Homeowner payment refuses without it.
//   balances_verified the owner's verification stamp + balance tile live
//                     (financial_access.js)
//   payments_switch   homeowner_financials.payments === true
//   verification      the owner's live $1.00 verification settled and posted
//                     (live_verification.js), in live mode
//   vantaca_cutover   the Vantaca autopay cutover plan is ready: the objective
//                     subject_key 'vantaca_cutover:<community_id>' is resolved
//                     (Ed 2026-12-02: Vantaca and its automatic payments end on
//                     the association's switch date, only after trustEd payments
//                     are verified live, so no homeowner is charged twice)
//   launch_hold       invitations released by the owner (launch_hold.js)
//
// `payable` = every gate before verification passes (homeowners could pay).
// verification comes before vantaca_cutover on purpose: Vantaca processing stops
// only after trustEd payments are verified live for that association.
// `launched` = every gate passes. FAIL-CLOSED: unknown means not done.
// ============================================================================
'use strict';

const { decideFinancialAccess } = require('../portal/financial_access');
const { validateFeeConfig } = require('./fee_quote');
const { isReleased } = require('../portal/launch_hold');

const PAYMENT_ROLES = ['stripe_clearing', 'homeowner_ar'];

const GATES = [
  ['live_account', 'Live Stripe account'],
  ['kyc', 'Stripe KYC and bank (charges enabled)'],
  ['books', 'Payments post to the books'],
  ['fee_schedule', 'Fee schedule set'],
  ['payment_terms', 'Payment terms published'],
  ['balances_verified', 'Balances verified'],
  ['payments_switch', 'Payments switch on'],
  ['verification', 'Live $1.00 verification posted'],
  ['vantaca_cutover', 'Vantaca autopay cutover plan ready'],
  ['launch_hold', 'Launch hold released'],
];

// PURE.
//   community: id, name, gl_cutover_date, portal_module_config, is_demo,
//              stripe_connected_account_id, stripe_onboarding_status
//   mode: 'live' | 'test' | 'unconfigured'
//   accountCheck: connected_account_check result or null (not checked)
//   roles: array of role names assigned to active accounts for this community
//   verification: { at, payment_id } | null  (a posted live verification)
//   terms: { version_label, effective_date } of the published Payment Terms | null
function goLiveChecklist({ community, mode, accountCheck = null, roles = [], verification = null, cutoverPlan = null, terms = null }) {
  const c = community || {};
  const cfg = c.portal_module_config && typeof c.portal_module_config === 'object' ? c.portal_module_config : {};
  const hf = cfg.homeowner_financials && typeof cfg.homeowner_financials === 'object' ? cfg.homeowner_financials : {};
  const gates = {};
  const set = (key, done, detail) => { gates[key] = { done: !!done, detail: detail || null }; };

  const hasId = !!c.stripe_connected_account_id;
  const inMode = accountCheck && accountCheck.ok ? accountCheck.exists : null; // null = unknown
  if (mode !== 'live') set('live_account', false, `Stripe is in ${mode} mode on the server; live keys are not set`);
  else if (!hasId) set('live_account', false, 'No connected account: Set up online payments');
  else if (inMode === false) set('live_account', false, 'Stored account is from the sandbox: Set up again');
  else if (inMode === null) set('live_account', false, 'Could not confirm the account with Stripe');
  else set('live_account', true, null);

  const charges = accountCheck && accountCheck.ok && accountCheck.exists ? !!accountCheck.charges_enabled : null;
  if (!gates.live_account.done) set('kyc', false, 'Needs the live account first');
  else if (charges === true) set('kyc', true, null);
  else set('kyc', false, 'Stripe onboarding (KYC, bank) not complete');

  const cutover = c.gl_cutover_date ? String(c.gl_cutover_date).slice(0, 10) : null;
  const roleSet = new Set(roles || []);
  const missingRoles = PAYMENT_ROLES.filter((r) => !roleSet.has(r));
  if (!cutover) set('books', false, 'Not on the trustEd GL (no GL cutover date)');
  else if (missingRoles.length) set('books', false, `GL account role missing: ${missingRoles.join(', ')}`);
  else set('books', true, null);

  const fees = validateFeeConfig(cfg.payment_fees);
  set('fee_schedule', fees.ok, fees.ok ? null : 'Set the payment fee schedule');
  set('payment_terms', !!terms, terms ? `Version ${terms.version_label}, effective ${terms.effective_date || 'not set'}` : 'Publish the Payment Terms (owner)');

  const access = decideFinancialAccess({ ...c, is_demo: false });
  set('balances_verified', access.balance, access.balance ? null : 'Verify homeowner balances (owner switch)');
  set('payments_switch', hf.payments === true, hf.payments === true ? null : 'Turn homeowner payments on (owner switch)');

  if (mode !== 'live') set('verification', false, 'Runs in live mode only');
  else if (verification) set('verification', true, `Posted ${String(verification.at || '').slice(0, 10)}`);
  else set('verification', false, 'Run the live $1.00 verification on a lot');

  if (cutoverPlan && cutoverPlan.resolved) set('vantaca_cutover', true, `Plan ready ${String(cutoverPlan.at || '').slice(0, 10)}`);
  else set('vantaca_cutover', false, cutoverPlan ? 'Vantaca autopay cutover plan in progress' : 'Prepare the Vantaca autopay cutover plan (switch date, recurring payers)');

  const released = isReleased(c);
  set('launch_hold', released, released ? null : 'Launch hold on: release invitations when Ed authorizes');

  const order = GATES.map(([k]) => k);
  const payableKeys = order.slice(0, order.indexOf('verification'));
  const next = order.find((k) => !gates[k].done) || null;
  return {
    gates,
    order,
    labels: Object.fromEntries(GATES),
    payable: payableKeys.every((k) => gates[k].done),
    launched: order.every((k) => gates[k].done),
    next_gate: next,
    next_action: next ? gates[next].detail : null,
  };
}

// Loads what the checklist needs for many communities in three bounded queries.
// Returns { [community_id]: { roles:[...], verification:{at,payment_id}|null } }.
async function loadGoLiveInputs(supabase, communityIds) {
  const ids = [...new Set((communityIds || []).filter(Boolean))];
  const out = Object.fromEntries(ids.map((id) => [id, { roles: [], verification: null, cutoverPlan: null, terms: null }]));
  if (!ids.length) return out;
  // One published Payment Terms version for every association (fail-closed:
  // not installed or unreadable = not done).
  const pub = await require('./terms').publishedTerms(supabase);
  const terms = pub.ok ? { version_id: pub.terms.id, version_label: pub.terms.version_label, effective_date: pub.terms.effective_date } : null;
  for (const id of ids) out[id].terms = terms;
  const { data: roleRows, error: rErr } = await supabase.from('community_account_roles')
    .select('community_id, role, account_id').in('community_id', ids).in('role', PAYMENT_ROLES).limit(ids.length * PAYMENT_ROLES.length + 10);
  if (rErr) throw new Error(`account roles: ${rErr.message}`);
  const acctIds = [...new Set((roleRows || []).map((r) => r.account_id).filter(Boolean))];
  // Same rule as payment_store.accountsFor: the account belongs to this community,
  // is active and is postable (not a summary account).
  const usable = new Map();
  if (acctIds.length) {
    const { data: accts, error: aErr } = await supabase.from('chart_of_accounts').select('id, community_id, is_active, is_summary').in('id', acctIds).limit(acctIds.length);
    if (aErr) throw new Error(`role accounts: ${aErr.message}`);
    for (const a of accts || []) if (a.is_active && !a.is_summary) usable.set(a.id, a.community_id);
  }
  for (const r of roleRows || []) if (usable.get(r.account_id) === r.community_id && out[r.community_id]) out[r.community_id].roles.push(r.role);
  const { data: ver, error: vErr } = await supabase.from('payments')
    .select('id, community_id, posting_state, created_at')
    .in('community_id', ids).eq('product_type', 'assessment_payment').eq('fee_type', 'assessment')
    .eq('initiated_by', 'live_verification').in('posting_state', ['posted', 'reversed'])
    .order('created_at', { ascending: false }).limit(200);
  if (vErr) throw new Error(`verification payments: ${vErr.message}`);
  for (const p of ver || []) if (out[p.community_id] && !out[p.community_id].verification) out[p.community_id].verification = { at: p.created_at, payment_id: p.id };
  const { data: plans, error: oErr } = await supabase.from('objectives')
    .select('id, subject_key, status, closed_at, updated_at').in('subject_key', ids.map((id) => `vantaca_cutover:${id}`))
    .order('updated_at', { ascending: false }).limit(ids.length * 5);
  if (oErr) throw new Error(`cutover plans: ${oErr.message}`);
  for (const o of plans || []) {
    const cid = String(o.subject_key).slice('vantaca_cutover:'.length);
    if (out[cid] && !out[cid].cutoverPlan) out[cid].cutoverPlan = { objective_id: o.id, resolved: o.status === 'resolved', at: o.closed_at || o.updated_at };
  }
  return out;
}

// The read-only go-live state for the managed, real associations (or the given
// ids): what a readiness report reads. Server-side; no Stripe account ids or fee
// amounts are returned, only gate states. Never throws for one community's Stripe
// check (that gate shows not done); throws only if the database cannot be read.
async function goLiveState(supabase, stripeLib, { communityIds = null, key = process.env.STRIPE_SECRET_KEY } = {}) {
  const { stripeMode } = require('./stripe_mode');
  const CAC = require('./connected_account_check');
  const mode = stripeMode(key);
  let q = supabase.from('communities')
    .select('id, name, slug, is_demo, management_status, financials_active, gl_cutover_date, portal_active, portal_module_config, stripe_connected_account_id, stripe_onboarding_status')
    .order('name').limit(200);
  if (communityIds && communityIds.length) q = q.in('id', communityIds);
  const { data, error } = await q;
  if (error) throw new Error(`communities: ${error.message}`);
  const rows = (data || []).filter((c) => c.is_demo !== true && c.financials_active !== false
    && !['archived', 'terminating', 'terminated', 'prospect'].includes(c.management_status || 'active'));
  const inputs = await loadGoLiveInputs(supabase, rows.map((c) => c.id));
  const checks = {};
  if (mode !== 'unconfigured') {
    await Promise.all(rows.filter((c) => c.stripe_connected_account_id).map(async (c) => {
      try { checks[c.id] = await CAC.checkConnectedAccount(stripeLib, c.stripe_connected_account_id, { mode }); }
      catch (e) { checks[c.id] = { ok: false, error: e.message }; }
    }));
  }
  return {
    mode,
    as_of: new Date().toISOString(),
    communities: rows.map((c) => ({
      id: c.id, name: c.name, slug: c.slug, portal_active: c.portal_active === true,
      ...goLiveChecklist({ community: c, mode, accountCheck: checks[c.id] || null,
        roles: inputs[c.id].roles, verification: inputs[c.id].verification, cutoverPlan: inputs[c.id].cutoverPlan, terms: inputs[c.id].terms }),
    })),
  };
}

module.exports = { goLiveChecklist, loadGoLiveInputs, goLiveState, GATES, PAYMENT_ROLES };
