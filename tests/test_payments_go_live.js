// tests/test_payments_go_live.js — per-association go-live gates (Ed 2026-12-02).
// Pure: synthetic communities, a fake Supabase. Run: node tests/test_payments_go_live.js
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const GL = require('../lib/payments/go_live');

let failed = 0;
function t(name, fn) {
  return Promise.resolve().then(fn).then(() => console.log('  ok  ', name))
    .catch((e) => { failed++; console.log('  FAIL', name, '\n       ', e.message); });
}

const FEES = { card_fee_bps: 350, debit_card_fee_bps: null, ach_fee_cents: 295, ach_tier_threshold_cents: 35000, ach_fee_above_cents: 595 };
const TERMS = { version_id: 't1', version_label: '2026-12 v1', effective_date: '2026-12-07' };
const ROLES = ['stripe_clearing', 'homeowner_ar'];
function community(over = {}) {
  return { id: 'c1', name: 'Synthetic HOA', gl_cutover_date: '2026-08-01', stripe_connected_account_id: 'acct_live_x',
    stripe_onboarding_status: 'enabled', portal_module_config: {}, ...over };
}
const LIVE_OK = { ok: true, exists: true, charges_enabled: true };
const FULL_CFG = { balance: { status: 'live' }, payment_fees: FEES,
  homeowner_financials: { verified_at: '2026-12-01T00:00:00Z', verified_by: 'owner@example.com', payments: true },
  invitation_release: { released: true, released_by: 'owner@example.com', released_at: '2026-12-05T00:00:00Z' } };

(async () => {
  console.log('go-live gates');

  await t('today (test mode, nothing switched on): first gate is the live account, nothing done but books', () => {
    const g = GL.goLiveChecklist({ community: community(), mode: 'test', accountCheck: { ok: true, exists: true, charges_enabled: true }, roles: ROLES });
    assert.strictEqual(g.next_gate, 'live_account');
    assert.ok(/test mode/.test(g.gates.live_account.detail));
    assert.strictEqual(g.gates.kyc.done, false);
    assert.strictEqual(g.gates.books.done, true);
    assert.strictEqual(g.payable, false);
    assert.strictEqual(g.launched, false);
  });

  await t('live mode, sandbox account stored: Set up again', () => {
    const g = GL.goLiveChecklist({ community: community(), mode: 'live', accountCheck: { ok: true, exists: false }, roles: ROLES });
    assert.ok(/sandbox/.test(g.gates.live_account.detail));
  });

  await t('live mode, Stripe lookup failed: not done (fail-closed)', () => {
    const g = GL.goLiveChecklist({ community: community(), mode: 'live', accountCheck: { ok: false }, roles: ROLES });
    assert.strictEqual(g.gates.live_account.done, false);
    assert.strictEqual(g.gates.kyc.done, false);
  });

  await t('live account but charges not enabled: KYC is the next gate', () => {
    const g = GL.goLiveChecklist({ community: community(), mode: 'live', accountCheck: { ok: true, exists: true, charges_enabled: false }, roles: ROLES });
    assert.strictEqual(g.next_gate, 'kyc');
  });

  await t('books: no cutover, or a missing role, is not done and is named', () => {
    const a = GL.goLiveChecklist({ community: community({ gl_cutover_date: null }), mode: 'live', accountCheck: LIVE_OK, roles: ROLES });
    assert.ok(/cutover/.test(a.gates.books.detail));
    const b = GL.goLiveChecklist({ community: community(), mode: 'live', accountCheck: LIVE_OK, roles: [] });
    assert.ok(/stripe_clearing, homeowner_ar/.test(b.gates.books.detail));
    assert.strictEqual(b.next_gate, 'books');
  });

  await t('malformed fee schedule is not done', () => {
    const g = GL.goLiveChecklist({ community: community({ portal_module_config: { payment_fees: { card_fee_bps: 'x' } } }), mode: 'live', accountCheck: LIVE_OK, roles: ROLES });
    assert.strictEqual(g.gates.fee_schedule.done, false);
  });

  await t('every gate before verification done: payable, not launched; verification is next', () => {
    const cfg = { ...FULL_CFG }; delete cfg.invitation_release;
    const g = GL.goLiveChecklist({ community: community({ portal_module_config: cfg }), mode: 'live', accountCheck: LIVE_OK, roles: ROLES, terms: TERMS });
    assert.strictEqual(g.payable, true);
    assert.strictEqual(g.launched, false);
    assert.strictEqual(g.next_gate, 'verification');
  });

  await t('verified live but the Vantaca cutover plan is not ready: not launched, cutover is next', () => {
    const g = GL.goLiveChecklist({ community: community({ portal_module_config: FULL_CFG }), mode: 'live', accountCheck: LIVE_OK, roles: ROLES,
      verification: { at: '2026-12-04T15:00:00Z', payment_id: 'p1' }, cutoverPlan: { resolved: false }, terms: TERMS });
    assert.strictEqual(g.launched, false);
    assert.strictEqual(g.next_gate, 'vantaca_cutover');
    assert.ok(g.order.indexOf('verification') < g.order.indexOf('vantaca_cutover'), 'live verification must come before the Vantaca cutover');
  });

  await t('all gates, live verification posted, cutover plan ready: launched', () => {
    const g = GL.goLiveChecklist({ community: community({ portal_module_config: FULL_CFG }), mode: 'live', accountCheck: LIVE_OK, roles: ROLES,
      verification: { at: '2026-12-04T15:00:00Z', payment_id: 'p1' }, cutoverPlan: { resolved: true, at: '2026-12-05' }, terms: TERMS });
    assert.strictEqual(g.launched, true);
    assert.strictEqual(g.next_gate, null);
  });

  await t('Payment Terms not published: not payable, payment_terms is the next gate (after the fee schedule)', () => {
    const cfg = { ...FULL_CFG }; delete cfg.invitation_release;
    const g = GL.goLiveChecklist({ community: community({ portal_module_config: cfg }), mode: 'live', accountCheck: LIVE_OK, roles: ROLES });
    assert.strictEqual(g.gates.payment_terms.done, false);
    assert.strictEqual(g.labels.payment_terms, 'Payment terms published');
    assert.strictEqual(g.payable, false);
    assert.strictEqual(g.next_gate, 'payment_terms');
    assert.strictEqual(g.order.indexOf('payment_terms'), g.order.indexOf('fee_schedule') + 1);
  });

  await t('verification never counts in test mode', () => {
    const g = GL.goLiveChecklist({ community: community({ portal_module_config: FULL_CFG }), mode: 'test', accountCheck: LIVE_OK, roles: ROLES,
      verification: { at: '2026-12-04', payment_id: 'p1' } });
    assert.strictEqual(g.gates.verification.done, false);
  });

  await t('a demo flag on the input never skips the balances gate', () => {
    const g = GL.goLiveChecklist({ community: community({ is_demo: true }), mode: 'live', accountCheck: LIVE_OK, roles: ROLES });
    assert.strictEqual(g.gates.balances_verified.done, false);
  });

  await t('empty / null input does not throw and is all not done', () => {
    const g = GL.goLiveChecklist({ community: null, mode: 'unconfigured' });
    assert.ok(g.order.every((k) => g.gates[k].done === false));
  });

  // Fake Supabase for loadGoLiveInputs.
  function fakeDb(tables) {
    return { from(name) {
      const rows = tables[name] || [];
      const filters = [];
      const q = {
        select() { return q; }, order() { return q; }, limit() { return q; },
        in(col, vals) { filters.push((r) => vals.includes(r[col])); return q; },
        eq(col, v) { filters.push((r) => r[col] === v); return q; },
        then(res, rej) { return Promise.resolve({ data: rows.filter((r) => filters.every((f) => f(r))), error: null }).then(res, rej); },
      };
      return q;
    } };
  }

  await t('loadGoLiveInputs: only active, postable accounts of the same community count; latest posted verification', async () => {
    const db = fakeDb({
      community_account_roles: [
        { community_id: 'a', role: 'stripe_clearing', account_id: 'x1' }, { community_id: 'a', role: 'homeowner_ar', account_id: 'x2' },
        { community_id: 'b', role: 'stripe_clearing', account_id: 'y1' }, { community_id: 'b', role: 'homeowner_ar', account_id: 'x1' }],
      chart_of_accounts: [
        { id: 'x1', community_id: 'a', is_active: true, is_summary: false }, { id: 'x2', community_id: 'a', is_active: true, is_summary: false },
        { id: 'y1', community_id: 'b', is_active: false, is_summary: false }],
      payments: [
        { id: 'v1', community_id: 'a', product_type: 'assessment_payment', fee_type: 'assessment', initiated_by: 'live_verification', posting_state: 'reversed', created_at: '2026-12-04' },
        { id: 'v2', community_id: 'b', product_type: 'assessment_payment', fee_type: 'assessment', initiated_by: 'live_verification', posting_state: 'blocked', created_at: '2026-12-04' }],
      objectives: [
        { id: 'o1', subject_key: 'vantaca_cutover:a', status: 'resolved', closed_at: '2026-12-05', updated_at: '2026-12-05' },
        { id: 'o2', subject_key: 'vantaca_cutover:b', status: 'open', closed_at: null, updated_at: '2026-12-03' }],
    });
    const out = await GL.loadGoLiveInputs(db, ['a', 'b']);
    assert.strictEqual(out.a.terms, null, 'no published terms: gate not done (fail-closed)');
    assert.deepStrictEqual(out.a.roles.sort(), ['homeowner_ar', 'stripe_clearing']);
    assert.deepStrictEqual(out.b.roles, []);  // inactive account; another community's account
    assert.strictEqual(out.a.verification.payment_id, 'v1');
    assert.strictEqual(out.b.verification, null);  // blocked posting is not a verification
    assert.strictEqual(out.a.cutoverPlan.resolved, true);
    assert.strictEqual(out.b.cutoverPlan.resolved, false);
  });

  await t('pay page: bank account (ACH) listed first and preselected', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'portal-pay.html'), 'utf8');
    assert.ok(html.indexOf('id="chBank"') < html.indexOf('id="chCard"'), 'ACH is not listed first');
    assert.ok(/const first = types\.includes\('us_bank_account'\) \? 'us_bank_account' : types\[0\];[\s\S]{0,200}choose\(first\)/.test(html), 'ACH is not preselected');
  });

  await t('payments switch refuses when the books gate is not done', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'api', 'portal_admin.js'), 'utf8');
    const i = src.indexOf("router.post('/community/:communityId/homeowner-payments'");
    const block = src.slice(i, i + 2500);
    assert.ok(/books_not_ready/.test(block) && block.indexOf('books_not_ready') < block.indexOf('paymentsSwitchConfig'), 'books gate missing or after the switch');
  });

  if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
  console.log('\nall passed');
})();
