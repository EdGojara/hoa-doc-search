// Homeowner balances and online payment are fail-closed, per association (Ed 2026-11-16):
// off until an association's balances are verified and payments are switched on; a
// connected Stripe account alone never enables Pay. lib/portal/financial_access.js.
'use strict';
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost:1';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const fs = require('fs');
const path = require('path');
let pass = 0, fail = 0;
const check = (name, ok, info) => { if (ok) { pass++; console.log('  ✓ ' + name); } else { fail++; console.log('  ✗ ' + name + (info ? ' :: ' + info : '')); } };
const FA = require('../lib/portal/financial_access');
const src = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8').split(String.fromCharCode(13)).join('');

const verified = { verified_at: '2026-12-01T00:00:00Z', verified_by: 'Ed Gojara' };
const base = { id: 'c', is_demo: false, stripe_connected_account_id: 'acct_x', stripe_onboarding_status: 'enabled' };
const d = (cfg, over = {}) => FA.decideFinancialAccess({ ...base, ...over, portal_module_config: cfg });

console.log('decision');
check('a connected, enabled Stripe account alone: no balance, no Pay', !d({}).balance && !d({}).payments);
check('a missing or malformed config: off', !d(null).balance && !d('x').payments && !FA.decideFinancialAccess(null).balance);
check('Waterview today (balance tile live, nothing verified): no balance, no Pay', (() => { const r = d({ balance: { status: 'live' } }); return !r.balance && !r.payments && r.reason === 'balances_not_verified'; })());
check('a verification stamp without the balance tile switched on: off', !d({ homeowner_financials: { ...verified, payments: true } }).balance);
check('a half stamp (no verified_by) is not verification', !d({ balance: { status: 'live' }, homeowner_financials: { verified_at: '2026-12-01' } }).balance);
check('verified balances, payments not switched on: balance yes, Pay no', (() => { const r = d({ balance: { status: 'live' }, homeowner_financials: verified }); return r.balance && !r.payments; })());
check('payments switched on but Stripe onboarding not enabled: no Pay', !d({ balance: { status: 'live' }, homeowner_financials: { ...verified, payments: true } }, { stripe_onboarding_status: 'in_progress' }).payments);
check('payments switched on, no connected account: no Pay', !d({ balance: { status: 'live' }, homeowner_financials: { ...verified, payments: true } }, { stripe_connected_account_id: null }).payments);
// Ed's schedule (v2): bank account on, cards off.
const FEES_ACH_ONLY = { version: 2, ach: { enabled: true, percent_bps: 100, fixed_cents: 195, min_cents: 299, max_cents: 1195 }, credit_card: { enabled: false, percent_bps: 375, fixed_cents: 0, min_cents: null, max_cents: null }, debit_card: { enabled: false, percent_bps: 375, fixed_cents: 0, min_cents: null, max_cents: null } };
const ALL_OFF = { ...FEES_ACH_ONLY, ach: { ...FEES_ACH_ONLY.ach, enabled: false } };
const ON = { balance: { status: 'live' }, homeowner_financials: { ...verified, payments: true } };
check('everything explicit: balance and Pay', (() => { const r = d({ ...ON, payment_fees: FEES_ACH_ONLY }); return r.balance && r.payments; })());
check('bank account on, cards off: Pay (online payment is available)', (() => { const r = d({ ...ON, payment_fees: FEES_ACH_ONLY }); return r.payments === true && r.reason === 'enabled'; })());
check('every method off: no Pay, balance still shown', (() => { const r = d({ ...ON, payment_fees: ALL_OFF }); return r.balance && !r.payments && r.reason === 'no_payment_methods'; })());
check('no valid fee schedule: no Pay', (() => { const r = d(ON); return r.balance && !r.payments && r.reason === 'payment_fees_not_configured'; })());
check('AutoPay card only when enrollment is offered or the homeowner has one; never "coming soon"', (() => { const h = src('public/portal-account.html'); return !/coming soon/i.test(h) && h.includes('} else if (online && en.available) {') && !src('public/portal.html').includes('payments, AutoPay, history'); })());
check('homeowner "not available" copy never promises a future launch (no "yet")', ['public/portal-account.html', 'public/portal-balance.html', 'lib/portal/financial_access.js', 'lib/payments/fee_quote.js', 'lib/payments/terms.js', 'lib/payments/assessment_checkout.js', 'lib/payments/autopay.js', 'api/portal.js']
  .every((f) => !/payments?[^'"`<]{0,30}not available[^'"`<]{0,40}yet/i.test(src(f))));
check('payments must be literally true (a string is not a switch)', !d({ balance: { status: 'live' }, homeowner_financials: { ...verified, payments: 'yes' } }).payments);
check('the demo community keeps its sample balance', FA.decideFinancialAccess({ is_demo: true, stripe_connected_account_id: 'acct_demo' }).balance);

console.log('ledger complete through (Ed 2026-11-27 balance review)');
{
  const on = FA.balancesOnConfig({}, { verifiedBy: 'owner@example.com', note: null, at: '2026-12-02T00:00:00Z', ledgerThrough: '2026-11-30' });
  check('the balances switch records the ledger-through date', on.homeowner_financials.ledger_through === '2026-11-30');
  check('the decision carries it to homeowner surfaces', d(on).ledger_through === '2026-11-30');
  check('a bad date is never claimed', FA.balancesOnConfig({}, { verifiedBy: 'x', at: 'y', ledgerThrough: '2026-02-30' }).homeowner_financials.ledger_through === null
    && FA.isIsoDate('2026-11-30') && !FA.isIsoDate('11/30/2026') && !FA.isIsoDate(null));
  check('an older stamp without the date still shows balances, with no date claimed', d({ balance: { status: 'live' }, homeowner_financials: verified }).ledger_through === null);
  const portal = src('api/portal.js');
  const tx = portal.slice(portal.indexOf("router.get('/transactions'"), portal.indexOf("router.get('/chamber'"));
  check('transactions never send an import batch label to homeowners', !tx.includes('period_label') && !tx.includes('v_community_transaction_freshness'));
  check('the running balance is computed from the owner ledger, not the imported column', tx.includes('runningAfter') && !tx.includes('running_balance_cents: t.running_balance_cents'));
  check('a lot with no activity shows $0.00 only on a verified ledger, as of a date', portal.includes('function noActivityZeroBalance(prop, access)')
    && /if \(!access \|\| !access\.balance \|\| !asOf\) return null;/.test(portal)
    && /if \(!prop \|\| !prop\.vantaca_account_id\) return null;/.test(portal));
  // The real function, lifted from the route file (Ed 2026-11-29 launch review: "no data"
  // instead of $0.00 for a lot with no ledger rows).
  const fnSrc = portal.slice(portal.indexOf('function noActivityZeroBalance(prop, access)'), portal.indexOf('async function resolveScopedProperty'));
  const zero = new Function(fnSrc + '; return noActivityZeroBalance;')();
  const lot = { vantaca_account_id: 'WV-1' };
  const old = d({ balance: { status: 'live' }, homeowner_financials: verified });
  check('an older stamp without ledger_through: $0.00 as of the verification day (not "no data")', (() => { const z = zero(lot, old); return z && z.as_of === '2026-12-01' && old.ledger_through === null && old.balance_as_of === '2026-12-01'; })());
  check('a stated ledger-through date wins over the verification day', zero(lot, d(on)).as_of === '2026-11-30');
  check('nothing verified: no $0.00 (fail-closed)', zero(lot, d({ balance: { status: 'live' } })) === null && zero(lot, d({ balance: { status: 'live' }, homeowner_financials: { verified_by: 'x' } })) === null);
  check('a lot not on the ledger (no account): no $0.00', zero({ vantaca_account_id: null }, old) === null);
  const demo = FA.decideFinancialAccess({ is_demo: true, stripe_connected_account_id: 'acct_demo' });
  check('demo communities carry a date, so a no-activity demo lot shows $0.00', FA.isIsoDate(demo.ledger_through) && !!zero(lot, demo) && zero(lot, demo).as_of === demo.ledger_through);
  const home = src('public/portal.html');
  check('the home tile shows $0.00, never the word Current, for a zero balance', home.includes('balVal.textContent = dollars(bal.amount_cents ?? 0);') && !home.includes("balVal.textContent = 'Current';"));
  check('the homeowner portal has no Sign out (Ed 2026-06-11)', !/>\s*Sign out\s*</.test(home) && !home.includes("$('logoutBtn')") && !home.includes('pickerLogoutBtn'));
  const bp = src('public/portal-balance.html');
  check('balance page: Pay online only when the server says payments are enabled', bp.includes('ctx.community.payments_enabled === true') && bp.includes("!canPay ? 'style=\"display:none;\"' : ''"));
  check('balance page: an empty history says "No transactions yet."', bp.includes('No transactions yet.') && !bp.includes('if (!j.transactions || !j.transactions.length) return;'));
  const bal = portal.slice(portal.indexOf("router.get('/balance'"), portal.indexOf("router.get('/transactions'"));
  check('GET /balance tells the page whether online payment is enabled', /payments_enabled:/.test(bal));
  const admin = src('api/portal_admin.js');
  check('turning balances on requires the ledger-through date', admin.includes("error: 'ledger_through_required'"));
}

console.log('presentation');
{
  const p = FA.presentedModuleConfig({ balance: { status: 'live' }, arc: { status: 'live' }, homeowner_financials: verified }, { balance: false });
  check('the browser gets the balance tile hidden and every other tile unchanged', p.balance.status === 'hidden' && p.arc.status === 'live');
  check('the verification stamp never reaches the browser', !('homeowner_financials' in p));
}

console.log('lookup');
(async () => {
  const fakeErr = { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: { message: 'boom' } }) }) }) }) };
  const r = await FA.financialAccessFor(fakeErr, 'c');
  check('a lookup failure refuses (never a pass)', !r.balance && !r.payments && r.reason === 'lookup_failed');
  const r2 = await FA.financialAccessFor(fakeErr, null);
  check('no association: refuses', !r2.balance && !r2.payments);

  console.log('wiring');
  const portal = src('api/portal.js');
  check('portal home: no balance sent unless allowed', portal.includes("if (!financialAccess.balance) balance = { status: 'hidden', amount_cents: null, as_of: null };"));
  check('portal home: Pay follows the gate, not the connected account', portal.includes('payments_enabled: financialAccess.payments,') && !portal.includes('payments_enabled: !!community.stripe_connected_account_id'));
  check('portal home: the tile config sent to the browser is the gated one', portal.includes("portal_module_config: require('../lib/portal/financial_access').presentedModuleConfig(community.portal_module_config, financialAccess),"));
  const guards = portal.match(/if \(!access\.balance\) return res\.status\(403\)\.json\(\{ error: 'balance_not_available'/g) || [];
  check('GET /balance and GET /transactions refuse (403) when balances are off', guards.length === 2
    && portal.indexOf("router.get('/balance'") < portal.indexOf("error: 'balance_not_available'")
    && portal.lastIndexOf("error: 'balance_not_available'") > portal.indexOf("router.get('/transactions'"));
  const ck = src('lib/payments/assessment_checkout.js');
  check('every assessment payment (portal Pay, autopay, checkout) is refused server-side unless payments are allowed', ck.includes("return { ok: false, status: 403, error: 'online_payments_not_enabled'")
    && ck.indexOf("error: 'online_payments_not_enabled'") < ck.indexOf('let amount = liveVerification'));
  // Only the demo payment-sandbox lot and the owner's live $1 verification
  // (owner-only route, fixed $1.00, refunded automatically; Ed 2026-11-27) skip
  // the association switch. The verification is keyed on the server-set initiator only.
  check('only the demo payment-sandbox lot and the owner live verification skip the association gate',
    ck.includes('if (identity.property.payment_sandbox !== true && !liveVerification) {')
    && ck.includes('const liveVerification = initiatedBy === LIVE_VERIFICATION_INITIATOR;')
    && ck.includes("const LIVE_VERIFICATION_INITIATOR = 'live_verification';"));
  // The pay link no longer opens its own checkout (Ed 2026-12-01): it hands off to
  // /portal/pay, whose setup refuses with the same online_payments_not_enabled gate.
  check('the pay link hands off to /portal/pay, which applies the payments gate', src('server.js').includes("return res.redirect(302, '/portal/pay?property_id=' + encodeURIComponent(v.property_id));")
    && src('lib/payments/assessment_intent.js').includes('const pr = await resolvePayableAssessment(deps, { propertyId, initiatedBy, testAmountCents });'));
  check('the portal hides the balance stat when the server hides the balance', src('public/portal.html').includes("balVal.closest('.stat').style.display = bal.status === 'hidden' ? 'none' : '';"));

  // Claire (phone and portal) quotes a balance only through the same decision.
  const vt = src('lib/voice/tools.js');
  check('Claire balance lookup refuses unless the association shows balances', vt.includes('financialAccessFor(supabase, communityRow.id)')
    && vt.indexOf('if (!access.balance)') > -1 && vt.indexOf('if (!access.balance)') < vt.indexOf('resolveCurrentAR(supabase'));
  const cc = src('lib/claire/caller_context.js');
  check('Claire caller context loads a balance only when balances are on', cc.includes('const bal = (!includeBalance || !access.balance) ? null :'));

  console.log(`\nportal financials fail-closed: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
