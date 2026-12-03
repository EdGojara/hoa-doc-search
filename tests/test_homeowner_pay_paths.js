// tests/test_homeowner_pay_paths.js  (Ed 2026-12-01)
// ----------------------------------------------------------------------------
// "All homeowner payment paths should use the same centralized checkout and
// configurable fee schedule. Do not hardcode fees separately on different
// screens." Every homeowner pay entry point (portal home Pay now, the balance
// page Pay online, the emailed /pay/:token link) goes to /portal/pay, the
// setup / quote / confirm flow (lib/payments/assessment_intent.js), whose fee
// comes only from the association's saved schedule through
// lib/payments/fee_quote.js, fail-closed. The old Stripe Checkout path (no ACH
// fee, a hardcoded 2.9% + $0.30 card gross-up, no review step) is closed to
// homeowners.
//
// The fee schedule below is Ed's PROPOSED schedule, used as a TEST FIXTURE only
// (card 3.5%; ACH $2.95 up to and including $350, $5.95 above). Nothing here
// writes fees to any association; the final fees are Ed's to approve.
// Pure: fakes for Supabase and Stripe; nothing leaves the process.
// Run: node tests/test_homeowner_pay_paths.js
'use strict';
const TERMS_FX = require('./helpers/payment_terms_fixture');  // a published Payment Terms row (fixture)
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
process.env.PORTAL_COOKIE_SECRET = process.env.PORTAL_COOKIE_SECRET || 'test-secret-for-quote-tokens';

// payment_store posts through lib/accounting/posting; stub it so this file stays offline.
const journal = [];
require.cache[require.resolve('../lib/accounting/posting')] = { id: 'posting-stub', loaded: true, exports: {
  async postJournalEntry(e) { journal.push(e); return { entry: { id: `je-${journal.length}` } }; },
} };

const AC = require('../lib/payments/assessment_checkout');
const AI = require('../lib/payments/assessment_intent');
const FQ = require('../lib/payments/fee_quote');
const { createPaymentStore } = require('../lib/payments/payment_store');

const ROOT = path.join(__dirname, '..');
const src = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let failed = 0;
const results = [];
const t = (name, fn) => results.push((async () => {
  try { await fn(); console.log('PASS ', name); } catch (e) { failed++; console.log('FAIL ', name, '\n   ', e.stack || e.message); }
})());

// ---------------------------------------------------------------- fakes
function fakeSupabase(tables) {
  const db = JSON.parse(JSON.stringify(tables));
  db.payments = db.payments || [];
  let seq = 0;
  function builder(table) {
    const filters = []; let op = 'select'; let payload = null; let limitN = null; let single = null;
    const run = () => {
      const rows = db[table] || [];
      const match = rows.filter((r) => filters.every((f) => f(r)));
      if (op === 'insert') {
        const list = (Array.isArray(payload) ? payload : [payload]).map((r) => ({ id: `row${++seq}`, created_at: new Date(Date.now() + seq).toISOString(), ...r }));
        db[table] = rows.concat(list);
        return { data: list, error: null };
      }
      if (op === 'update') { match.forEach((r) => Object.assign(r, payload)); return { data: match, error: null }; }
      const out = limitN != null ? match.slice(0, limitN) : match;
      if (single === 'maybe') return { data: out[0] || null, error: null };
      if (single === 'one') return out.length === 1 ? { data: out[0], error: null } : { data: null, error: { message: 'not single' } };
      return { data: out, error: null };
    };
    const b = {
      select() { return b; }, order() { return b; },
      eq(c, v) { filters.push((r) => String(r[c]) === String(v)); return b; },
      is(c, v) { filters.push((r) => (r[c] == null) === (v == null)); return b; },
      in(c, vs) { filters.push((r) => vs.map(String).includes(String(r[c]))); return b; },
      not(c) { filters.push((r) => r[c] != null); return b; },
      limit(n) { limitN = n; return b; },
      maybeSingle() { single = 'maybe'; return b; },
      single() { single = 'one'; return b; },
      insert(rows) { op = 'insert'; payload = rows; return b; },
      update(patch) { op = 'update'; payload = patch; return b; },
      then(res, rej) { try { res(run()); } catch (e) { rej(e); } },
    };
    return b;
  }
  return { from: builder, _db: db };
}

const P1 = 'prop-1', C = 'comm-1', TEN = 'ten-1';
// Ed's proposed schedule, TEST FIXTURE ONLY.
const ED_PROPOSED = { card_fee_bps: 350, debit_card_fee_bps: null, ach_fee_cents: 295, ach_tier_threshold_cents: 35000, ach_fee_above_cents: 595 };
// v2 with cards ON (a v1 schedule keeps cards off, Ed 2026-12-03).
const V2ON = ({ card = 350, debit = card, achFixed = 295 } = {}) => ({ version: 2,
  ach: { enabled: true, percent_bps: 0, fixed_cents: achFixed, min_cents: null, max_cents: null },
  credit_card: { enabled: true, percent_bps: card, fixed_cents: 0, min_cents: null, max_cents: null },
  debit_card: { enabled: true, percent_bps: debit, fixed_cents: 0, min_cents: null, max_cents: null } });
function world({ balance = 25000, fees = ED_PROPOSED, sandbox = false, communityId = C } = {}) {
  const cfg = { balance: { status: 'live' }, homeowner_financials: { verified_at: '2026-11-01', verified_by: 'owner', payments: true } };
  if (fees !== undefined) cfg.payment_fees = fees;
  return fakeSupabase({
    payment_terms_versions: [TERMS_FX.PUBLISHED_TERMS], payment_terms_acceptances: [],
    properties: [{ id: P1, community_id: communityId, street_address: '1 Test Ct', trusted_account_number: 'T-TEST-1', payment_sandbox: sandbox }],
    communities: [{ id: communityId, name: sandbox ? 'Drama Creek Estates' : 'Test Association', slug: 'test', hoa_legal_name: 'Test Association, Inc.',
      stripe_connected_account_id: 'acct_test_1', gl_cutover_date: '2026-08-01', is_demo: sandbox, stripe_onboarding_status: 'enabled', portal_module_config: cfg }],
    ownership_tenures: [{ id: TEN, community_id: communityId, property_id: P1, kind: 'owner', end_date: null, start_date: '2026-01-01' }],
    property_ownerships: [{ tenure_id: TEN, contact_id: 'contact-1', is_primary: true, start_date: '2026-01-01' }],
    v_current_owner_balance: [{ tenure_id: TEN, balance_cents: balance }],
  });
}
const PMS = {
  pm_credit_visa: { id: 'pm_credit_visa', type: 'card', card: { brand: 'visa', funding: 'credit', last4: '4242' } },
  pm_debit_visa: { id: 'pm_debit_visa', type: 'card', card: { brand: 'visa', funding: 'debit', last4: '5556' } },
  pm_bank_ach: { id: 'pm_bank_ach', type: 'us_bank_account', us_bank_account: { bank_name: 'STRIPE TEST BANK', last4: '6789' } },
};
function fakeStripe() {
  const created = []; const sessions = []; const intents = {};
  return {
    created, sessions,
    isConfigured: () => true,
    async retrieveAccountRequirements() { return { ok: true, charges_enabled: true, payouts_enabled: true, details_submitted: true }; },
    async retrievePaymentMethod(id) { return PMS[id] ? { ok: true, payment_method: PMS[id] } : { ok: false, error: 'No such PaymentMethod' }; },
    async retrievePaymentIntent(id) { return intents[id] ? { ok: true, payment_intent: intents[id] } : { ok: false, error: 'no such pi' }; },
    async cancelPaymentIntent() { return { ok: true }; },
    async createAssessmentPaymentIntent(opts) {
      created.push(opts);
      const id = `pi_${created.length}`;
      intents[id] = { id, status: 'succeeded', client_secret: `${id}_secret_x`, metadata: opts.metadata };
      return { ok: true, payment_intent: intents[id] };
    },
    async createCheckoutSession(opts) { sessions.push(opts); return { ok: true, session_id: `cs_test_${sessions.length}`, checkout_url: 'https://checkout.stripe.test/x' }; },
  };
}
const LIVE = 'sk_live_x', TEST = 'sk_test_x';
const deps = (sb, st, key = LIVE) => ({ supabase: sb, stripeLib: st, key });
const base = { propertyId: P1, initiatedBy: 'homeowner_portal', acceptedTermsVersionId: TERMS_FX.TERMS_ID };
const urls = { successUrl: 'https://app/ok', cancelUrl: 'https://app/no' };

async function quoteAndConfirm(sb, st, pm) {
  const q = await AI.quoteAssessmentPayment(deps(sb, st), { ...base, paymentMethodId: pm });
  assert.ok(q.ok, JSON.stringify(q));
  const r = await AI.confirmAssessmentPayment(deps(sb, st), { ...base, paymentMethodId: pm, quoteToken: q.quote_token });
  assert.ok(r.ok, JSON.stringify(r));
  return { q, r };
}

// ============================================================ 1. every entry point -> /portal/pay
t('balance page "Pay online" goes to /portal/pay for the lot (the fee_quote flow), never /api/portal/pay/checkout', () => {
  const html = src('public/portal-balance.html');
  const m = html.match(/function payOnline\(btn\) \{[\s\S]*?\r?\n\}\r?\n/);   // CRLF on Windows checkouts
  assert.ok(m, 'payOnline found');
  const loc = { href: '' };
  const btn = { getAttribute: (k) => (k === 'data-property' ? 'lot 7/a' : 'c1'), style: {} };
  vm.runInNewContext(m[0] + '\npayOnline(btn);', { btn, location: loc, document: { getElementById: () => null } });
  assert.strictEqual(loc.href, '/portal/pay?property_id=' + encodeURIComponent('lot 7/a'));
  assert.ok(!/fetch\(/.test(m[0]), 'no API call from the button: the pay page does setup / quote / confirm');
});
t('home "Pay now" and the balance page use the same destination', () => {
  assert.ok(src('public/portal.html').includes("location.href = '/portal/pay?property_id=' + encodeURIComponent(c.property_id);"));
  assert.ok(src('public/portal-balance.html').includes("location.href = '/portal/pay?property_id=' + encodeURIComponent(pid);"));
});
t('no page anywhere under public/ calls /api/portal/pay/checkout', () => {
  const hits = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(html|js)$/.test(e.name) && fs.readFileSync(p, 'utf8').includes('/pay/checkout')) hits.push(path.relative(ROOT, p));
    }
  };
  walk(path.join(ROOT, 'public'));
  assert.deepStrictEqual(hits, []);
});
t('emailed /pay/:token link hands off to /portal/pay; server.js never opens a Checkout', () => {
  const s = src('server.js');
  const route = s.slice(s.indexOf("app.get('/pay/:token'"), s.indexOf("app.get('/pay/:token'") + 4000);
  assert.ok(route.includes("return res.redirect(302, '/portal/pay?property_id=' + encodeURIComponent(v.property_id));"));
  assert.ok(route.indexOf('cur[0].id !== v.tenure_id') < route.indexOf("'/portal/pay?property_id='"), 'the owner-bound check still runs first');
  assert.ok(!s.includes('createAssessmentCheckout'), 'server.js has no Checkout call');
});

// ============================================================ 2. /pay/checkout cannot charge a homeowner
// node:http, not fetch: undici's keep-alive handles trip a libuv assertion at exit on Windows.
function post(port, urlPath, body) {
  const http = require('http');
  const data = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method: 'POST', agent: false,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), cookie: 'portal_session=anything' } }, (res) => {
      let buf = ''; res.on('data', (c) => { buf += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(buf); } catch (_) { /* not json */ } resolve({ status: res.statusCode, json }); });
    });
    req.on('error', reject); req.end(data);
  });
}
t('POST /api/portal/pay/checkout is retired: 410, for card and bank, signed in or not', async () => {
  process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://127.0.0.1:9';
  process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'offline-test-key';
  const express = require('express');
  const { router } = require('../api/portal');
  const app = express(); app.use('/api/portal', router);
  const server = await new Promise((res) => { const s = app.listen(0, '127.0.0.1', () => res(s)); });
  try {
    for (const body of [{ payment_method: 'card' }, { payment_method: 'ach', property_id: P1 }]) {
      const r = await post(server.address().port, '/api/portal/pay/checkout', body);
      assert.strictEqual(r.status, 410);
      const j = r.json;
      assert.strictEqual(j.error, 'endpoint_retired'); assert.strictEqual(j.pay_url, '/portal/pay');
    }
  } finally { server.closeAllConnections(); await new Promise((res) => server.close(res)); }
  const portal = src('api/portal.js');
  const route = portal.slice(portal.indexOf("router.post('/pay/checkout'"), portal.indexOf("router.post('/pay/checkout'") + 600);
  assert.ok(!/createAssessmentCheckout|supabase|resolveUserWithRole/.test(route.slice(0, route.indexOf('});'))), 'the retired route reads nothing and charges nothing');
});
t('Checkout refuses every homeowner initiator before any gate, row or Stripe call', async () => {
  for (const initiatedBy of ['homeowner_portal', 'payment_link', 'autopay', 'live_verification', undefined, '']) {
    const sb = world(); const st = fakeStripe();
    const r = await AC.createAssessmentCheckout(deps(sb, st), { propertyId: P1, paymentMethod: 'card', initiatedBy, ...urls });
    assert.strictEqual(r.ok, false, String(initiatedBy)); assert.strictEqual(r.error, 'homeowner_checkout_retired', String(initiatedBy));
    assert.strictEqual(r.status, 410);
    assert.strictEqual(sb._db.payments.length + st.sessions.length + st.created.length, 0, `${initiatedBy}: nothing written or sent`);
  }
  assert.deepStrictEqual([...AC.CHECKOUT_INITIATORS], ['staff_test']);
});
t('no hardcoded fee left: the 2.9% + $0.30 gross-up is gone from every payment path', () => {
  assert.ok(!('cardConvenienceFee' in AC), 'cardConvenienceFee no longer exported');
  for (const f of ['lib/payments/assessment_checkout.js', 'lib/payments/assessment_intent.js', 'lib/payments/autopay.js', 'api/portal.js', 'api/payments.js', 'server.js', 'public/portal-pay.html', 'public/portal-balance.html', 'public/portal.html']) {
    const s = src(f);
    assert.ok(!/cardConvenienceFee|0\.029\b|2\.9\s*%/.test(s), `${f} carries no hardcoded card fee`);
  }
});
t('the staff test Checkout charges only from the saved schedule (fail-closed), never a built-in fee', async () => {
  const sb = world({ sandbox: true, fees: V2ON() }); const st = fakeStripe();
  const r = await AC.createAssessmentCheckout(deps(sb, st, TEST), { propertyId: P1, paymentMethod: 'card', initiatedBy: 'staff_test', testAmountCents: 10000, ...urls });
  assert.ok(r.ok, JSON.stringify(r));
  assert.strictEqual(r.fee_cents, 350); assert.strictEqual(r.total_cents, 10350);
  const feeLine = st.sessions[0].fees.find((f) => f.payee === 'management_company');
  assert.strictEqual(feeLine.amount_cents, 350); assert.strictEqual(feeLine.fee_type, 'card_fee');
  const none = world({ sandbox: true, fees: null }); const st2 = fakeStripe();
  const r2 = await AC.createAssessmentCheckout(deps(none, st2, TEST), { propertyId: P1, paymentMethod: 'ach', initiatedBy: 'staff_test', testAmountCents: 10000, ...urls });
  assert.strictEqual(r2.error, 'payment_fees_not_configured');
  assert.strictEqual(none._db.payments.length + st2.sessions.length, 0);
  // A debit-specific rate cannot be honoured by Checkout (funding unknown up front): refused, not guessed.
  const split = world({ sandbox: true, fees: V2ON({ debit: 100 }) }); const st3 = fakeStripe();
  const r3 = await AC.createAssessmentCheckout(deps(split, st3, TEST), { propertyId: P1, paymentMethod: 'card', initiatedBy: 'staff_test', testAmountCents: 10000, ...urls });
  assert.strictEqual(r3.error, 'card_fee_depends_on_funding'); assert.strictEqual(st3.sessions.length, 0);
});

// ============================================================ 3. no fee configuration -> payment refused
t('no fee schedule (missing, empty or malformed): setup, quote and confirm all refuse; nothing written, nothing charged', async () => {
  for (const fees of [null, {}, { card_fee_bps: '350', ach_fee_cents: 295 }, { card_fee_bps: 350, ach_fee_cents: 295, ach_tier_threshold_cents: 35000 }]) {
    const sb = world({ fees }); const st = fakeStripe();
    const s = await AI.setupAssessmentPayment(deps(sb, st), { ...base, env: { STRIPE_PUBLISHABLE_KEY: 'pk_live_x' } });
    assert.strictEqual(s.error, 'payment_fees_not_configured', JSON.stringify(fees)); assert.strictEqual(s.hint, FQ.NOT_CONFIGURED_HINT);
    const q = await AI.quoteAssessmentPayment(deps(sb, st), { ...base, paymentMethodId: 'pm_credit_visa' });
    assert.strictEqual(q.error, 'payment_fees_not_configured');
    assert.strictEqual(sb._db.payments.length + st.created.length, 0);
  }
  // A quote made while a schedule existed cannot be confirmed after it is removed.
  const sb = world(); const st = fakeStripe();
  const q = await AI.quoteAssessmentPayment(deps(sb, st), { ...base, paymentMethodId: 'pm_bank_ach' });
  delete sb._db.communities[0].portal_module_config.payment_fees;
  const r = await AI.confirmAssessmentPayment(deps(sb, st), { ...base, paymentMethodId: 'pm_bank_ach', quoteToken: q.quote_token });
  assert.strictEqual(r.error, 'payment_fees_not_configured'); assert.strictEqual(sb._db.payments.length + st.created.length, 0);
});

// ============================================================ 4. with a schedule, card and ACH fees match it
t('card 3.5% (credit and debit) and ACH $2.95 up to AND INCLUDING $350.00, $5.95 above: quoted and charged exactly', async () => {
  const cases = [
    [25000, 'pm_credit_visa', 875], [25000, 'pm_debit_visa', 875], [71900, 'pm_credit_visa', 2517],
    [2500, 'pm_bank_ach', 295], [34999, 'pm_bank_ach', 295], [35000, 'pm_bank_ach', 295], [35001, 'pm_bank_ach', 595], [150000, 'pm_bank_ach', 595],
  ];
  for (const [balance, pm, fee] of cases) {
    // Cards need a v2 schedule with cards on; the v1 schedule (bank on) carries the ACH tier.
    const sb = world({ balance, fees: pm === 'pm_bank_ach' ? ED_PROPOSED : V2ON() }); const st = fakeStripe();
    const { q } = await quoteAndConfirm(sb, st, pm);
    assert.strictEqual(q.fee_cents, fee, `${pm} on ${balance}`);
    assert.strictEqual(st.created[0].amountCents, balance + fee, `${pm} on ${balance}: charged total`);
    assert.strictEqual(st.created[0].applicationFeeCents, fee, `${pm} on ${balance}: Bedrock application fee`);
  }
});
t('the schedule is per association: two associations, two schedules, two fees', async () => {
  const a = world({ communityId: 'comm-a' }); const b = world({ communityId: 'comm-b', fees: V2ON({ card: 300, achFixed: 150 }) });
  const qa = await AI.quoteAssessmentPayment(deps(a, fakeStripe()), { ...base, paymentMethodId: 'pm_bank_ach' });
  const qb = await AI.quoteAssessmentPayment(deps(b, fakeStripe()), { ...base, paymentMethodId: 'pm_bank_ach' });
  assert.strictEqual(qa.fee_cents, 295); assert.strictEqual(qb.fee_cents, 150);
  const ca = await AI.quoteAssessmentPayment(deps(b, fakeStripe()), { ...base, paymentMethodId: 'pm_credit_visa' });
  assert.strictEqual(ca.fee_cents, 750);
});

// ============================================================ 5. shown before authorizing; confirm charges the quote
t('the quote the homeowner reviews carries assessment, processing fee and total; confirm charges exactly that total', async () => {
  const sb = world({ balance: 35000 }); const st = fakeStripe();
  const { q, r } = await quoteAndConfirm(sb, st, 'pm_bank_ach');
  assert.strictEqual(q.assessment_cents, 35000); assert.strictEqual(q.fee_cents, 295); assert.strictEqual(q.total_cents, 35295);
  assert.ok(q.fee_label && q.disclosure, 'fee is labelled and disclosed');
  assert.strictEqual(r.quote.total_cents, q.total_cents);
  assert.strictEqual(st.created[0].amountCents, q.total_cents);
  // The pay page renders all three before the Pay button, and confirm sends only the signed quote.
  const page = src('public/portal-pay.html');
  for (const id of ['rvAssess', 'rvFee', 'rvTotal']) assert.ok(page.includes(`$('${id}').textContent`), `${id} rendered`);
  assert.ok(page.includes("$('btnPay').textContent = 'Pay ' + usd(q.total_cents);"), 'the Pay button names the total');
  assert.ok(/quote_token/.test(page), 'confirm sends the signed quote');
});

// ============================================================ 6. accounting: fee kept apart from the homeowner ledger
t('the fee is its own row (Bedrock, application fee); only the assessment reaches the homeowner ledger and AR', async () => {
  const sb = world({ balance: 25000, fees: V2ON() }); const st = fakeStripe();
  const { q, r } = await quoteAndConfirm(sb, st, 'pm_credit_visa');
  const group = sb._db.payments.filter((p) => p.payment_group_id === r.group_id);
  const a = group.find((p) => p.fee_type === 'assessment'); const f = group.find((p) => p.fee_type === 'card_fee');
  assert.strictEqual(a.amount_cents, 25000); assert.strictEqual(a.payee, 'community_association'); assert.strictEqual(a.connected_account_id, 'acct_test_1');
  assert.strictEqual(f.amount_cents, q.fee_cents); assert.strictEqual(f.payee, 'management_company'); assert.strictEqual(f.connected_account_id, null);
  assert.strictEqual(st.created[0].applicationFeeCents, f.amount_cents, 'fee = Stripe application_fee_amount');

  // Settlement anchors on the assessment row (migration 469 payment_settle /
  // post_stripe_tenure_payment refuse any other line); post it through the real store.
  for (const p of group) p.settlement_state = 'settled';
  const C2 = a.community_id;
  sb._db.community_account_roles = [{ community_id: C2, role: 'stripe_clearing', account_id: 'acct-clear' }, { community_id: C2, role: 'homeowner_ar', account_id: 'acct-ar' }];
  sb._db.chart_of_accounts = [{ id: 'acct-clear', community_id: C2, is_active: true, is_summary: false }, { id: 'acct-ar', community_id: C2, is_active: true, is_summary: false }];
  sb._db.journal_entries = [];
  const calls = [];
  sb.rpc = async (fn, args) => {
    calls.push({ fn, args });
    if (fn === 'post_stripe_tenure_payment') return { data: { payment_txn_id: 'txn-1', applied_cents: 25000, unapplied_cents: 0, batch_status: 'draft' }, error: null };
    if (fn === 'payment_commit_posting') return { data: { homeowner_txn_id: 'txn-1' }, error: null };
    return { data: null, error: null };
  };
  const before = journal.length;
  const store = createPaymentStore({ supabase: sb, log: { error() {}, warn() {}, log() {} }, notifier: { async onSettled() {} } });
  const posted = await store.postPayment(a.id, { paymentDate: '2026-12-01' });
  assert.strictEqual(posted.posting, 'posted');
  const je = journal.slice(before);
  assert.strictEqual(je.length, 1);
  const arLine = je[0].lines.find((l) => l.account_id === 'acct-ar');
  assert.strictEqual(arLine.credit_cents, 25000, 'AR drops by the assessment only');
  assert.strictEqual(25000 - arLine.credit_cents, 0, 'balance after = balance before - assessment (fee never touches it)');
  assert.ok(je[0].lines.every((l) => l.debit_cents + l.credit_cents === 25000), 'no line carries the fee or the total');
  assert.deepStrictEqual(calls.filter((c) => c.fn === 'post_stripe_tenure_payment').map((c) => c.args.p_payment_id), [a.id], 'only the assessment row posts to the homeowner ledger');

  const mig = src('migrations/469_payments_safe_foundation.sql');
  assert.ok(mig.includes("p.fee_type <> 'assessment' THEN RAISE EXCEPTION 'payment % is not an assessment line'"), 'the database refuses to post a fee row to the homeowner ledger');
});

Promise.all(results).then(() => {
  if (failed) { console.log(`\n${failed} homeowner pay path check(s) FAILED`); process.exit(1); }
  console.log('\nall homeowner pay path checks passed');
  process.exit(0);
});
