// tests/test_payment_terms.js  (Ed 2026-12-03)
// ----------------------------------------------------------------------------
// Versioned Payment Terms and the homeowner's acceptance (migration 647,
// lib/payments/terms.js, lib/payments/assessment_intent.js).
//   - no published version: homeowner Pay setup and confirm refuse (fail-closed),
//     also when the tables do not exist yet
//   - acceptance recorded with the fee snapshot, linked to the payment group,
//     BEFORE the PaymentIntent is created
//   - a version other than the published one is refused
//   - the owner's live $1 verification and staff tests work without terms
//   - append-only / never-deleted / never-seeded, enforced in the migration
//   - only the owner publishes (route), no fee amounts in the terms text
// Pure: fakes for Supabase and Stripe. The terms text is the v4 DRAFT fixture;
// nothing is published anywhere.
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
process.env.PORTAL_COOKIE_SECRET = process.env.PORTAL_COOKIE_SECRET || 'test-secret-for-quote-tokens';
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost:1';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'test';

const T = require('../lib/payments/terms');
const AI = require('../lib/payments/assessment_intent');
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

// ---------------------------------------------------------------- drafts
t('the v4 draft parses: one-time consent, AutoPay consent (with the recurring sentence), stable hash', () => {
  const p = T.prepareDraft({ version_label: 'x', body: FX.TERMS_TEXT, esign_consent_text: T.DEFAULT_ESIGN_TEXT });
  assert.ok(p.ok, JSON.stringify(p));
  assert.match(p.draft.one_time_consent_text, /^By accepting these Payment Terms and Conditions and authorizing payment/);
  assert.ok(!/For recurring payments/.test(p.draft.one_time_consent_text), 'one-time consent must not carry the recurring authorization');
  assert.ok(p.draft.autopay_consent_text.startsWith(p.draft.one_time_consent_text) && /For recurring payments, I separately authorize future payments/.test(p.draft.autopay_consent_text));
  assert.match(p.draft.content_sha256, /^[0-9a-f]{64}$/);
  assert.strictEqual(T.prepareDraft({ version_label: 'x', body: FX.TERMS_TEXT, esign_consent_text: T.DEFAULT_ESIGN_TEXT }).draft.content_sha256, p.draft.content_sha256);
  assert.notStrictEqual(T.prepareDraft({ version_label: 'y', body: FX.TERMS_TEXT, esign_consent_text: T.DEFAULT_ESIGN_TEXT }).draft.content_sha256, p.draft.content_sha256);
});

t('drafts refuse fee amounts, editing marks, a missing Payment Consent section and a missing E-SIGN consent', () => {
  const ok = { version_label: 'x', body: FX.TERMS_TEXT, esign_consent_text: T.DEFAULT_ESIGN_TEXT };
  assert.strictEqual(T.prepareDraft({ ...ok, body: FX.TERMS_TEXT + '\nA card fee of 3.75% applies.' }).error, 'fee_amount_in_terms');
  assert.strictEqual(T.prepareDraft({ ...ok, body: FX.TERMS_TEXT.replace('4.2. Fee Calculation.', '4.2. Fee Calculation. ACH costs $2.99 minimum.') }).error, 'fee_amount_in_terms');
  assert.strictEqual(T.prepareDraft({ ...ok, esign_consent_text: T.DEFAULT_ESIGN_TEXT + ' A $5 paper fee applies.' }).error, 'fee_amount_in_terms');
  assert.strictEqual(T.prepareDraft({ ...ok, body: '<!-- DRAFT -->\n' + FX.TERMS_TEXT }).error, 'terms_text_has_editing_marks');
  assert.strictEqual(T.prepareDraft({ ...ok, body: FX.TERMS_TEXT.replace('4.7. Refundability.', '[added] 4.7. Refundability.') }).error, 'terms_text_has_editing_marks');
  assert.strictEqual(T.prepareDraft({ ...ok, body: FX.TERMS_TEXT.replace(/Payment Consent[\s\S]*$/, 'Nothing here.') }).error, 'payment_consent_required');
  assert.strictEqual(T.prepareDraft({ ...ok, esign_consent_text: '' }).error, 'esign_consent_required');
  assert.strictEqual(T.prepareDraft({ ...ok, version_label: '' }).error, 'version_label_required');
  assert.strictEqual(T.prepareDraft(null).ok, false);
  assert.strictEqual(T.feeAmountIn(FX.TERMS_TEXT), null, 'the v4 draft has no fee amounts');
  assert.strictEqual(T.feeAmountIn(T.DEFAULT_ESIGN_TEXT), null);
});

// ---------------------------------------------------------------- fail-closed
t('no published version: homeowner setup and confirm refuse; nothing written, nothing charged', async () => {
  for (const w of [world({ terms: [] }), world({ missing: ['payment_terms_versions'] }),
    world({ terms: [{ ...FX.PUBLISHED_TERMS, status: 'draft' }] })]) {
    const st = fakeStripe(w);
    const s = await AI.setupAssessmentPayment(deps(w, st), { ...HOME, env: PK_LIVE });
    assert.strictEqual(s.ok, false); assert.strictEqual(s.error, 'payment_terms_not_published'); assert.strictEqual(s.status, 409);
    assert.match(s.hint, /not available/); assert.ok(!/yet/.test(s.hint), 'never suggests a future launch');
    const q = await AI.quoteAssessmentPayment(deps(w, st), { ...HOME, paymentMethodId: 'pm_bank_ach' });
    const c = await AI.confirmAssessmentPayment(deps(w, st), { ...HOME, paymentMethodId: 'pm_bank_ach', quoteToken: q.quote_token, acceptedTermsVersionId: FX.TERMS_ID });
    assert.strictEqual(c.error, 'payment_terms_not_published');
    assert.strictEqual(w._db.payments.length, 0); assert.strictEqual(st.created.length, 0);
  }
});

t('two published rows (should be impossible, DB index) also refuse', async () => {
  const w = world({ terms: [FX.PUBLISHED_TERMS, { ...FX.PUBLISHED_TERMS, id: 'other' }] });
  assert.strictEqual((await T.publishedTerms(w)).error, 'payment_terms_not_published');
});

t('published: setup returns the version, consent and E-SIGN text and the link, next to the fee schedule', async () => {
  const w = world(); const st = fakeStripe(w);
  const s = await AI.setupAssessmentPayment(deps(w, st), { ...HOME, env: PK_LIVE });
  assert.ok(s.ok, JSON.stringify(s));
  assert.strictEqual(s.terms.version_id, FX.TERMS_ID);
  assert.strictEqual(s.terms.consent_text, FX.PUBLISHED_TERMS.one_time_consent_text);
  assert.strictEqual(s.terms.esign_consent_text, FX.PUBLISHED_TERMS.esign_consent_text);
  assert.strictEqual(s.terms.url, '/portal/payment-terms');
  assert.ok(s.fee_schedule.ach && !s.fee_schedule.credit_card, 'only enabled methods are listed');
});

// ---------------------------------------------------------------- acceptance
t('confirm without acceptance, or with a different version: refused, nothing written, nothing charged', async () => {
  for (const [id, err, status] of [[undefined, 'payment_terms_not_accepted', 400], ['', 'payment_terms_not_accepted', 400],
    ['99999999-2222-4333-8444-555555555555', 'payment_terms_changed', 409]]) {
    const w = world(); const st = fakeStripe(w);
    const r = await quoteAndConfirm(w, st, { acceptedTermsVersionId: id });
    assert.strictEqual(r.ok, false); assert.strictEqual(r.error, err); assert.strictEqual(r.status, status);
    if (err === 'payment_terms_changed') assert.strictEqual(r.terms.version_id, FX.TERMS_ID, 'the client gets the current version to re-accept');
    assert.strictEqual(w._db.payments.length, 0); assert.strictEqual(w._db.payment_terms_acceptances.length, 0); assert.strictEqual(st.created.length, 0);
  }
});

t('accepted: one acceptance with the fee snapshot, linked to the payment group, recorded before the charge', async () => {
  const w = world(); const st = fakeStripe(w);
  const r = await quoteAndConfirm(w, st, { acceptedTermsVersionId: FX.TERMS_ID });
  assert.ok(r.ok, JSON.stringify(r));
  const acc = w._db.payment_terms_acceptances;
  assert.strictEqual(acc.length, 1);
  const a = acc[0];
  assert.strictEqual(a.kind, 'one_time');
  assert.strictEqual(a.terms_version_id, FX.TERMS_ID);
  assert.strictEqual(a.content_sha256, FX.PUBLISHED_TERMS.content_sha256);
  assert.strictEqual(a.version_label, FX.PUBLISHED_TERMS.version_label);
  assert.strictEqual(a.consent_text, FX.PUBLISHED_TERMS.one_time_consent_text);
  assert.strictEqual(a.esign_consent_text, FX.PUBLISHED_TERMS.esign_consent_text);
  assert.strictEqual(a.payment_group_id, r.group_id);
  assert.ok(w._db.payments.every((p) => p.payment_group_id === r.group_id));
  assert.strictEqual(a.autopay_id, null);
  assert.strictEqual(a.community_id, C); assert.strictEqual(a.property_id, P1); assert.strictEqual(a.tenure_id, TEN);
  assert.strictEqual(a.contact_id, 'contact-1'); assert.strictEqual(a.portal_user_id, 'pu-1');
  assert.strictEqual(a.ip_address, MANDATE.ip); assert.strictEqual(a.user_agent, MANDATE.userAgent);
  assert.match(a.recorded_by, /^portal:pu-1$/);
  // Fee snapshot: the association's config, the schedule lines and the exact quote.
  assert.deepStrictEqual(a.fee_snapshot.config, ED);
  assert.ok(a.fee_snapshot.schedule_lines.ach);
  assert.strictEqual(a.fee_snapshot.quote.assessment_cents, 25000);
  assert.strictEqual(a.fee_snapshot.quote.fee_cents, 445);   // 1% + $1.95 on $250 (Ed's schedule)
  assert.strictEqual(a.fee_snapshot.quote.total_cents, 25445);
  assert.strictEqual(a.fee_snapshot.quote.method_kind, 'us_bank_account');
  assert.strictEqual(st.created.length, 1);
  assert.strictEqual(st.created[0].acceptances_at_call, 1, 'acceptance must be recorded before the PaymentIntent');
  assert.strictEqual(st.created[0].amountCents, 25445);
});

t('acceptance cannot be recorded: the payment group fails and nothing is charged', async () => {
  const w = world({ failInsert: ['payment_terms_acceptances'] }); const st = fakeStripe(w);
  const r = await quoteAndConfirm(w, st, { acceptedTermsVersionId: FX.TERMS_ID });
  assert.strictEqual(r.ok, false); assert.strictEqual(r.error, 'payment_terms_acceptance_failed');
  assert.strictEqual(st.created.length, 0);
  assert.ok(w._db.payments.length > 0 && w._db.payments.every((p) => p.settlement_state === 'checkout_failed'));
});

t('owner live $1 verification works with no terms published and records no acceptance', async () => {
  for (const w of [world({ terms: [] }), world({ missing: ['payment_terms_versions', 'payment_terms_acceptances'] })]) {
    const st = fakeStripe(w);
    const s = await AI.setupAssessmentPayment(deps(w, st), { propertyId: P1, initiatedBy: 'live_verification', env: PK_LIVE });
    assert.ok(s.ok, JSON.stringify(s)); assert.strictEqual(s.terms, null);
    const r = await quoteAndConfirm(w, st, {}, 'live_verification');
    assert.ok(r.ok, JSON.stringify(r));
    assert.strictEqual(st.created.length, 1);
    assert.strictEqual(st.created[0].amountCents - st.created[0].applicationFeeCents, 100);
    assert.strictEqual((w._db.payment_terms_acceptances || []).length, 0);
  }
});

t('staff test (test mode, sandbox lot) works with no terms published', async () => {
  const w = world({ terms: [], sandbox: true }); const st = fakeStripe(w);
  const s = await AI.setupAssessmentPayment(deps(w, st, TEST), { propertyId: P1, initiatedBy: 'staff_test', env: { STRIPE_PUBLISHABLE_KEY: 'pk_test_x' } });
  assert.ok(s.ok, JSON.stringify(s)); assert.strictEqual(s.terms, null);
  assert.strictEqual(T.termsRequired('staff_test'), false);
  assert.strictEqual(T.termsRequired('live_verification'), false);
  assert.strictEqual(T.termsRequired('homeowner_portal'), true);
});

t('recordAcceptance validates its input (for the AutoPay flow too)', async () => {
  const w = world();
  const base = { terms: FX.PUBLISHED_TERMS, communityId: C, propertyId: P1, tenureId: TEN, feeSnapshot: T.feeSnapshot({ config: ED }) };
  assert.strictEqual((await T.recordAcceptance(w, { ...base, kind: 'other', paymentGroupId: 'g' })).error, 'acceptance_kind_invalid');
  assert.strictEqual((await T.recordAcceptance(w, { ...base, kind: 'one_time' })).error, 'acceptance_payment_group_required');
  assert.strictEqual((await T.recordAcceptance(w, { ...base, kind: 'autopay' })).error, 'acceptance_autopay_required');
  assert.strictEqual((await T.recordAcceptance(w, { ...base, kind: 'autopay', autopayId: 'a', feeSnapshot: null })).error, 'acceptance_fee_snapshot_required');
  assert.strictEqual((await T.recordAcceptance(w, { ...base, kind: 'autopay', autopayId: 'a', tenureId: null })).error, 'acceptance_tenureId_required');
  const ok = await T.recordAcceptance(w, { ...base, kind: 'autopay', autopayId: 'ap-1', recordedBy: 'portal:pu-1' });
  assert.ok(ok.ok);
  const row = w._db.payment_terms_acceptances[0];
  assert.strictEqual(row.consent_text, FX.PUBLISHED_TERMS.autopay_consent_text, 'AutoPay records the recurring authorization wording');
  assert.strictEqual(row.payment_group_id, null);
});

// ---------------------------------------------------------------- migration
t('migration 647: append-only acceptances, kept-forever versions, one published, nothing seeded, server-only', () => {
  const sql = src('migrations/647_payment_terms.sql');
  const code = sql.replace(/--[^\n]*/g, '');
  assert.ok(/CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_terms_versions_one_published ON payment_terms_versions \(\(true\)\) WHERE status = 'published'/.test(code));
  assert.ok(/BEFORE INSERT OR UPDATE OR DELETE ON payment_terms_acceptances/.test(code), 'acceptances: update and delete rejected');
  assert.ok(/BEFORE TRUNCATE ON payment_terms_acceptances/.test(code) && /BEFORE TRUNCATE ON payment_terms_versions/.test(code));
  assert.ok(/BEFORE UPDATE OR DELETE ON payment_terms_versions/.test(code), 'versions: text frozen, never deleted');
  assert.ok(/IF TG_OP <> 'INSERT' THEN\s+RAISE EXCEPTION 'payment_terms_acceptances is append-only'/.test(code));
  assert.ok(/v\.status <> 'published'/.test(code), 'only the published version can be accepted');
  assert.ok(/REVOKE ALL ON payment_terms_acceptances FROM PUBLIC, anon, authenticated, service_role;\s*GRANT SELECT, INSERT ON payment_terms_acceptances TO service_role;/.test(code));
  assert.ok(/REVOKE ALL ON payment_terms_versions FROM PUBLIC, anon, authenticated, service_role;\s*GRANT SELECT, INSERT, UPDATE ON payment_terms_versions TO service_role;/.test(code));
  assert.ok(/ENABLE ROW LEVEL SECURITY/.test(code));
  assert.ok(!/INSERT INTO payment_terms_versions/i.test(code), 'no version is seeded');
  assert.ok(!/payment_terms_publish\s*\(\s*'/.test(code) && !/SELECT\s+payment_terms_publish/i.test(code), 'nothing is published by the migration');
  for (const fk of ['REFERENCES communities(id) ON DELETE RESTRICT', 'REFERENCES properties(id) ON DELETE RESTRICT', 'REFERENCES ownership_tenures(id) ON DELETE RESTRICT', 'REFERENCES assessment_autopay(id) ON DELETE RESTRICT', 'REFERENCES payment_terms_versions(id) ON DELETE RESTRICT']) assert.ok(code.includes(fk), fk);
  assert.ok(/association_record/.test(sql) && /workpaper/.test(sql), 'record ownership noted');
  const checks = JSON.parse(src('migrations/checks/647_payment_terms.json'));
  assert.deepStrictEqual(checks.row_changes, { payment_terms_versions: 0, payment_terms_acceptances: 0 });
});

t('only the owner route publishes: no script or other module calls payment_terms_publish', () => {
  const hits = [];
  const walk = (dir) => {
    for (const n of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      if (['node_modules', '.git', 'migrations', 'tests'].includes(n.name)) continue;
      const rel = path.join(dir, n.name);
      if (n.isDirectory()) walk(rel);
      else if (/\.(js|html)$/.test(n.name) && /rpc\(\s*['"]payment_terms_publish/.test(fs.readFileSync(path.join(ROOT, rel), 'utf8'))) hits.push(rel.replace(/\\/g, '/'));
    }
  };
  for (const d of ['lib', 'api', 'scripts', 'public']) walk(d);
  assert.deepStrictEqual(hits, ['lib/payments/terms.js']);
  const admin = src('api/portal_admin.js');
  const i = admin.indexOf("router.post('/payment-terms/versions/:id/publish'");
  assert.ok(i > 0);
  const block = admin.slice(i, i + 900);
  assert.ok(/termsOwner\(req, res\)/.test(block) && /payment_terms_published/.test(block), 'publish is owner-only and audit-logged');
  assert.ok(/requireOwner/.test(admin.slice(admin.indexOf('async function termsOwner'), admin.indexOf('async function termsOwner') + 200)));
  for (const r of ["router.get('/payment-terms/versions'", "router.post('/payment-terms/versions'", "router.put('/payment-terms/versions/:id'", "router.post('/payment-terms/check'"]) {
    const j = admin.indexOf(r); assert.ok(j > 0, r);
    assert.ok(/termsOwner\(req, res\)|saveTermsDraft/.test(admin.slice(j, j + 300)), r + ' must be owner-only');
  }
});

t('publishVersion refuses a non-draft, a changed text and a missing effective date', async () => {
  const draft = { ...FX.PUBLISHED_TERMS, status: 'draft', id: 'd1' };
  const calls = [];
  const sb = { from: () => ({ select() { return this; }, eq() { return this; }, maybeSingle: async () => ({ data: draft, error: null }) }),
    rpc: async (fn, args) => { calls.push([fn, args]); return { data: { published: 'd1', retired: 'old' }, error: null }; } };
  assert.strictEqual((await T.publishVersion(sb, { id: 'd1', by: 'o', effectiveDate: '' })).error, 'effective_date_required');
  assert.strictEqual((await T.publishVersion(sb, { id: 'd1', by: 'o', effectiveDate: '2026-12-07', expectedSha256: 'x' })).error, 'version_changed');
  const ok = await T.publishVersion(sb, { id: 'd1', by: 'owner@x', effectiveDate: '2026-12-07', expectedSha256: draft.content_sha256 });
  assert.ok(ok.ok); assert.strictEqual(ok.retired, 'old');
  assert.deepStrictEqual(calls, [['payment_terms_publish', { p_id: 'd1', p_by: 'owner@x', p_effective: '2026-12-07' }]]);
  draft.status = 'published';
  assert.strictEqual((await T.publishVersion(sb, { id: 'd1', by: 'o', effectiveDate: '2026-12-07', expectedSha256: draft.content_sha256 })).error, 'version_not_draft');
});

// ---------------------------------------------------------------- pages
t('Pay page: unchecked acceptance box, link to the terms, fee lines beside it, accepted version sent on confirm', () => {
  const html = src('public/portal-pay.html');
  assert.ok(/<input type="checkbox" id="tmAccept">/.test(html), 'the box exists and is not pre-checked');
  assert.ok(/href="\/portal\/payment-terms"/.test(html));
  assert.ok(/id="tmFees"/.test(html) && html.indexOf('id="tmFees"') < html.indexOf('id="tmAccept"'));
  assert.ok(/accepted_terms_version_id: terms\.version_id/.test(html));
  assert.ok(/\$\('btnPay'\)\.disabled = !termsOk\(\)/.test(html), 'Pay stays disabled until the box is checked');
  assert.ok(/payment_terms_changed/.test(html));
  const portal = src('api/portal.js');
  assert.ok(/acceptedTermsVersionId: String\(b\.accepted_terms_version_id \|\| ''\)/.test(portal));
  assert.ok(/router\.get\('\/payment-terms'/.test(portal));
  const server = src('server.js');
  assert.ok(/app\.get\('\/portal\/payment-terms'/.test(server) && /\^\\\/api\\\/portal\\\/payment-terms\$/.test(server));
  assert.ok(fs.existsSync(path.join(ROOT, 'public', 'portal-terms.html')));
  assert.ok(!/\.innerHTML\s*=/.test(src('public/portal-terms.html')), 'terms text is rendered as text, never HTML');
  assert.ok(/footerTermsLink/.test(src('public/portal.html')));
});

t('default E-SIGN text is the wording Ed approved 12/3 (with the 7001(c)(1) hardware and software sentence); ONE checkbox covers terms and consent', () => {
  const approved = fs.readFileSync(path.join(__dirname, 'fixtures', 'payment-terms', 'esign_default_2026-12-03.txt'), 'utf8').trim();
  assert.strictEqual(T.DEFAULT_ESIGN_TEXT, approved);
  assert.ok(/internet-connected device with a current web browser, a valid email address, and the ability to save or print/.test(T.DEFAULT_ESIGN_TEXT), 'hardware and software requirements stated');
  assert.ok(/paper copy/.test(T.DEFAULT_ESIGN_TEXT) && /withdraw this consent/.test(T.DEFAULT_ESIGN_TEXT) && /at no charge/.test(T.DEFAULT_ESIGN_TEXT));
  assert.ok(T.prepareDraft({ version_label: 'x', body: FX.TERMS_TEXT, esign_consent_text: T.DEFAULT_ESIGN_TEXT }).ok);
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'portal-pay.html'), 'utf8');
  assert.strictEqual((html.match(/type="checkbox"/g) || []).length, 1, 'exactly one checkbox on the pay page');
  assert.ok(/id="tmAccept"[^]*Payment Terms[^]*electronic delivery/.test(html), 'the one box covers the terms and the electronic delivery consent');
});

Promise.all(results).then(() => {
  if (failed) { console.log(`\n${failed} payment terms check(s) failed`); process.exit(1); }
  console.log('\nall payment terms checks passed');
});
