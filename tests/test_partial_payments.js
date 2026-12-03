// tests/test_partial_payments.js  (Ed 2026-12-03)
// ----------------------------------------------------------------------------
// Partial online payments (Payment Terms 2.1): a homeowner may pay less than the
// full balance, never more, at least $1.00 (or the whole balance if smaller).
// The fee is computed on the amount paid; the quote binds the amount; accounts
// with counsel stay refused; live verification and staff tests stay fixed.
// Pure: fakes for Supabase and Stripe.
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
process.env.PORTAL_COOKIE_SECRET = process.env.PORTAL_COOKIE_SECRET || 'test-secret-for-quote-tokens';
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost:1';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'test';

const T = require('../lib/payments/terms');
const AI = require('../lib/payments/assessment_intent');
const AC = require('../lib/payments/assessment_checkout');
const FX = require('./helpers/payment_terms_fixture');
const ROOT = path.join(__dirname, '..');
const src = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
let failed = 0;
const results = [];
const t = (name, fn) => results.push((async () => {
  try { await fn(); console.log('PASS ', name); } catch (e) { failed++; console.log('FAIL ', name, '\n   ', e.stack || e.message); }
})());

// ---------------------------------------------------------------- fakes
function fakeSupabase(tables, { missing = [], failInsert = [] } = {}) {
  const db = JSON.parse(JSON.stringify(tables));
  db.payments = db.payments || [];
  let seq = 0;
  function builder(table) {
    const filters = []; let op = 'select'; let payload = null; let limitN = null; let single = null;
    const run = () => {
      if (missing.includes(table)) return { data: null, error: { code: 'PGRST205', message: `Could not find the table 'public.${table}' in the schema cache` } };
      if (op === 'insert' && failInsert.includes(table)) return { data: null, error: { message: 'insert refused' } };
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
      return { data: out, error: null };
    };
    const b = {
      select() { return b; }, order() { return b; },
      eq(c, v) { filters.push((r) => String(r[c]) === String(v)); return b; },
      is(c, v) { filters.push((r) => (r[c] == null) === (v == null)); return b; },
      in(c, vs) { filters.push((r) => vs.map(String).includes(String(r[c]))); return b; },
      limit(n) { limitN = n; return b; },
      maybeSingle() { single = 'maybe'; return b; },
      insert(rows) { op = 'insert'; payload = rows; return b; },
      update(patch) { op = 'update'; payload = patch; return b; },
      then(res, rej) { try { res(run()); } catch (e) { rej(e); } },
    };
    return b;
  }
  return { from: builder, _db: db };
}

const P1 = 'prop-1', C = 'comm-1', TEN = 'ten-1';
const ED = { version: 2,   // Ed's 2026-12-03 schedule (cards off)
  ach: { enabled: true, percent_bps: 100, fixed_cents: 195, min_cents: 299, max_cents: 1195 },
  credit_card: { enabled: false, percent_bps: 375, fixed_cents: 0, min_cents: null, max_cents: null },
  debit_card: { enabled: false, percent_bps: 375, fixed_cents: 0, min_cents: null, max_cents: null } };
function world({ terms = [FX.PUBLISHED_TERMS], sandbox = false, missing = [], failInsert = [] } = {}) {
  const cfg = { balance: { status: 'live' }, homeowner_financials: { verified_at: '2026-11-01', verified_by: 'owner', payments: true }, payment_fees: ED };
  return fakeSupabase({
    payment_terms_versions: terms, payment_terms_acceptances: [],
    properties: [{ id: P1, community_id: C, street_address: '1 Test Ct', trusted_account_number: 'T-TEST-1', payment_sandbox: sandbox }],
    communities: [{ id: C, name: 'Test Association', slug: 'test', hoa_legal_name: 'Test Association, Inc.', stripe_connected_account_id: 'acct_test_1',
      gl_cutover_date: '2026-08-01', is_demo: sandbox, stripe_onboarding_status: 'enabled', portal_module_config: cfg }],
    ownership_tenures: [{ id: TEN, community_id: C, property_id: P1, kind: 'owner', end_date: null, start_date: '2026-01-01' }],
    property_ownerships: [{ tenure_id: TEN, contact_id: 'contact-1', is_primary: true, start_date: '2026-01-01' }],
    v_current_owner_balance: [{ tenure_id: TEN, balance_cents: 25000 }],
  }, { missing, failInsert });
}
const PMS = { pm_bank_ach: { id: 'pm_bank_ach', type: 'us_bank_account', us_bank_account: { bank_name: 'STRIPE TEST BANK', last4: '6789' } },
  pm_credit_visa: { id: 'pm_credit_visa', type: 'card', card: { brand: 'visa', funding: 'credit', last4: '4242' } } };
function fakeStripe(sb) {
  const created = []; const intents = {};
  return {
    created,
    isConfigured: () => true,
    async retrieveAccountRequirements() { return { ok: true, charges_enabled: true, payouts_enabled: true, details_submitted: true }; },
    async retrievePaymentMethod(id) { return PMS[id] ? { ok: true, payment_method: PMS[id] } : { ok: false, error: 'No such PaymentMethod' }; },
    async retrievePaymentIntent(id) { return intents[id] ? { ok: true, payment_intent: intents[id] } : { ok: false, error: 'no such pi' }; },
    async cancelPaymentIntent() { return { ok: true }; },
    async createAssessmentPaymentIntent(opts) {
      // What was already recorded when money was about to move.
      created.push({ ...opts, acceptances_at_call: sb ? (sb._db.payment_terms_acceptances || []).length : null });
      const id = `pi_${created.length}`;
      intents[id] = { id, status: 'processing', client_secret: `${id}_secret`, metadata: opts.metadata };
      return { ok: true, payment_intent: intents[id] };
    },
  };
}
const LIVE = 'sk_live_x', TEST = 'sk_test_x';
const PK_LIVE = { STRIPE_PUBLISHABLE_KEY: 'pk_live_x' };
const deps = (sb, st, key = LIVE) => ({ supabase: sb, stripeLib: st, key });
const HOME = { propertyId: P1, initiatedBy: 'homeowner_portal' };
const MANDATE = { ip: '203.0.113.7', userAgent: 'test-agent' };
async function quoteAndConfirm(sb, st, extra = {}, initiatedBy = 'homeowner_portal', key = LIVE) {
  const q = await AI.quoteAssessmentPayment(deps(sb, st, key), { propertyId: P1, initiatedBy, paymentMethodId: 'pm_bank_ach' });
  assert.ok(q.ok, JSON.stringify(q));
  return AI.confirmAssessmentPayment(deps(sb, st, key), { propertyId: P1, initiatedBy, paymentMethodId: 'pm_bank_ach', quoteToken: q.quote_token,
    portalUserId: 'pu-1', mandate: MANDATE, ...extra });
}


const quote = (w, st, cents, initiatedBy = 'homeowner_portal') => AI.quoteAssessmentPayment(deps(w, st), { propertyId: P1, initiatedBy, paymentMethodId: 'pm_bank_ach', requestedCents: cents });

t('partialAmount: full by default; less than the balance; never more; $1.00 floor unless the balance is smaller', () => {
  const f = (requestedCents, balanceCents = 25000, initiatedBy = 'homeowner_portal') => AC.partialAmount({ requestedCents, balanceCents, initiatedBy });
  assert.deepStrictEqual(f(null), { ok: true, amount: 25000 });
  assert.deepStrictEqual(f(''), { ok: true, amount: 25000 });
  assert.deepStrictEqual(f(10000), { ok: true, amount: 10000 });
  assert.deepStrictEqual(f('10000'), { ok: true, amount: 10000 });
  assert.deepStrictEqual(f(25000), { ok: true, amount: 25000 });
  assert.deepStrictEqual(f(100), { ok: true, amount: 100 });
  assert.strictEqual(f(25001).error, 'amount_exceeds_balance');
  assert.match(f(25001).hint, /up to your balance of \$250\.00/);
  assert.strictEqual(f(99).error, 'amount_below_minimum');
  assert.deepStrictEqual(f(50, 50), { ok: true, amount: 50 }, 'a balance under $1.00 can be paid in full');
  for (const bad of [0, -100, 12.5, 'abc', '1e3x', NaN]) assert.strictEqual(f(bad).error, 'amount_invalid', String(bad));
  assert.strictEqual(f(10000, 25000, 'autopay').error, 'amount_not_allowed');
  assert.strictEqual(f(10000, 25000, 'live_verification').error, 'amount_not_allowed');
  assert.strictEqual(AC.PARTIAL_MIN_CENTS, 100);
});

t('quote: fee on the amount paid (Ed schedule: 1% + $1.95, min $2.99, max $11.95)', async () => {
  const w = world(); const st = fakeStripe(w);
  const q = await quote(w, st, 10000);
  assert.ok(q.ok, JSON.stringify(q));
  assert.strictEqual(q.assessment_cents, 10000); assert.strictEqual(q.fee_cents, 299); assert.strictEqual(q.total_cents, 10299);
  const full = await quote(w, st, null);
  assert.strictEqual(full.assessment_cents, 25000); assert.strictEqual(full.fee_cents, 445);
  assert.strictEqual((await quote(w, st, 30000)).error, 'amount_exceeds_balance');
  assert.strictEqual((await quote(w, st, 50)).error, 'amount_below_minimum');
});

t('confirm: charges and records the partial amount; the quote binds the amount', async () => {
  const w = world(); const st = fakeStripe(w);
  const q = await quote(w, st, 10000);
  const base = { propertyId: P1, initiatedBy: 'homeowner_portal', paymentMethodId: 'pm_bank_ach', quoteToken: q.quote_token, acceptedTermsVersionId: FX.TERMS_ID, portalUserId: 'pu-1', mandate: MANDATE };
  // A different amount than the one reviewed is not charged.
  const other = await AI.confirmAssessmentPayment(deps(w, st), { ...base, requestedCents: 12000 });
  assert.strictEqual(other.error, 'quote_changed'); assert.strictEqual(st.created.length, 0);
  const noAmt = await AI.confirmAssessmentPayment(deps(w, st), { ...base });
  assert.strictEqual(noAmt.error, 'quote_changed', 'confirm without the amount would charge the full balance: refused');
  const r = await AI.confirmAssessmentPayment(deps(w, st), { ...base, requestedCents: 10000 });
  assert.ok(r.ok, JSON.stringify(r));
  assert.strictEqual(st.created.length, 1);
  assert.strictEqual(st.created[0].amountCents, 10299); assert.strictEqual(st.created[0].applicationFeeCents, 299);
  const asmt = w._db.payments.find((p) => p.fee_type === 'assessment');
  assert.strictEqual(Math.abs(asmt.amount_cents), 10000);
  assert.strictEqual(w._db.payment_terms_acceptances[0].fee_snapshot.quote.assessment_cents, 10000);
});

t('balance dropped below the reviewed amount before confirm: refused, nothing charged', async () => {
  const w = world(); const st = fakeStripe(w);
  const q = await quote(w, st, 20000);
  w._db.v_current_owner_balance[0].balance_cents = 15000;
  const r = await AI.confirmAssessmentPayment(deps(w, st), { propertyId: P1, initiatedBy: 'homeowner_portal', paymentMethodId: 'pm_bank_ach', quoteToken: q.quote_token,
    acceptedTermsVersionId: FX.TERMS_ID, requestedCents: 20000 });
  assert.strictEqual(r.error, 'amount_exceeds_balance'); assert.strictEqual(st.created.length, 0);
});

t('account with counsel: refused whatever the amount', async () => {
  const w = world();
  w._db.property_enforcement_states = [{ id: 's1', property_id: P1, state: 'at_legal', attorney_firm: 'Firm LLP', attorney_phone: '713-000-0000', is_active: true, ended_at: null }];
  const st = fakeStripe(w);
  const r = await quote(w, st, 10000);
  assert.strictEqual(r.ok, false); assert.ok(r.legal_hold || /legal|counsel/.test(r.error), JSON.stringify(r));
});

t('setup offers partial payment to homeowners only; live verification and staff tests stay fixed', async () => {
  const w = world(); const st = fakeStripe(w);
  const s = await AI.setupAssessmentPayment(deps(w, st), { propertyId: P1, initiatedBy: 'homeowner_portal', env: PK_LIVE });
  assert.deepStrictEqual(s.partial, { allowed: true, min_cents: 100, max_cents: 25000 });
  const lv = await AI.setupAssessmentPayment(deps(w, st), { propertyId: P1, initiatedBy: 'live_verification', env: PK_LIVE });
  assert.deepStrictEqual(lv.partial, { allowed: false });
  assert.strictEqual((await quote(w, st, 50, 'live_verification')).error, 'amount_not_allowed');
});

t('Pay page and route: amount choice, client checks mirror the server, amount sent on quote AND confirm', () => {
  const html = src('public/portal-pay.html');
  assert.ok(/name="amt" value="full" checked/.test(html) && /name="amt" value="other"/.test(html));
  assert.ok(/Any unpaid balance remains due\./.test(html));
  assert.ok(/api\('quote', Object\.assign\(\{ payment_method_id: paymentMethodId \}, amountBody\(amountForQuote\)\)\)/.test(html));
  assert.ok(/amountBody\(amountForQuote\)\)\);/.test(html.slice(html.indexOf("api('confirm'"))));
  const portal = src('api/portal.js');
  assert.strictEqual((portal.match(/requestedCents(: requestedCentsOf\(| = )/g) || []).length >= 2, true);
});

Promise.all(results).then(() => {
  if (failed) { console.log(`\n${failed} partial payment check(s) failed`); process.exit(1); }
  console.log('\nall partial payment checks passed');
});
