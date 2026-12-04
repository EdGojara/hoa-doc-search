// tests/test_payment_method_switch.js — per-method on/off and "apply to all
// associations" (Ed 2026-12-03).
//   lib/payments/fee_quote.js   enabled: cards OFF unless true, ACH ON unless false
//   lib/payments/fee_admin.js   owner writes: only payment_fees changes; apply-to-all
//                               targets managed, non-demo associations; one audit each
//   disclosures                 only enabled methods (schedule lines, autopay terms)
// Pure, no network. Run: node tests/test_payment_method_switch.js
'use strict';
// lib/community/lifecycle creates a client at load; nothing here reaches it.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost:54321';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'test-key';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const FQ = require('../lib/payments/fee_quote');
const SC = require('../lib/payments/stripe_costs');
const FA = require('../lib/payments/fee_admin');

let failed = 0;
const results = [];
const t = (name, fn) => results.push((async () => {
  try { await fn(); console.log('PASS ', name); } catch (e) { failed++; console.log('FAIL ', name, '\n   ', e.stack || e.message); }
})());

const R = (percent_bps, fixed_cents = 0, min_cents = null, max_cents = null, extra = {}) => ({ percent_bps, fixed_cents, min_cents, max_cents, ...extra });
// Ed's approved schedule (2026-12-03), as the owner screen sends it.
const ED = { version: 2, ach: R(100, 195, 299, 1195, { enabled: true }), credit_card: R(375, 0, null, null, { enabled: false }), debit_card: R(375, 0, null, null, { enabled: false }) };
const CARDS_OFF = 'Card payments are not accepted. Please pay by bank account.';

// ---------------------------------------------------------------- defaults + validation
t('enabled absent: ACH on, cards off (a config saved before the switch keeps ACH working)', () => {
  const v = FQ.validateFeeConfig({ version: 2, ach: R(100), credit_card: R(300), debit_card: R(0) });
  assert.ok(v.ok);
  assert.strictEqual(v.config.ach.enabled, true); assert.strictEqual(v.config.credit_card.enabled, false); assert.strictEqual(v.config.debit_card.enabled, false);
  assert.deepStrictEqual(FQ.enabledMethods(v.config), ['ach']);
});
t('fail-closed for cards: only enabled === true turns a card on; ACH only enabled === false turns it off', () => {
  const v = FQ.validateFeeConfig({ version: 2, ach: R(0, 0, null, null, { enabled: false }), credit_card: R(300, 0, null, null, { enabled: true }), debit_card: R(0, 0, null, null, { enabled: null }) });
  assert.ok(v.ok); assert.deepStrictEqual(FQ.enabledMethods(v.config), ['credit_card']);
  for (const bad of ['true', 1, 0, 'yes', {}]) {
    assert.strictEqual(FQ.validateFeeConfig({ ...ED, credit_card: { ...ED.credit_card, enabled: bad } }).ok, false, JSON.stringify(bad));
  }
});
t('legacy v1: bank on, cards off', () => {
  const v = FQ.validateFeeConfig({ card_fee_bps: 350, debit_card_fee_bps: null, ach_fee_cents: 295, ach_tier_threshold_cents: null, ach_fee_above_cents: null });
  assert.deepStrictEqual(FQ.enabledMethods(v.config), ['ach']);
  assert.deepStrictEqual(FQ.stripePaymentMethodTypes(v.config), ['us_bank_account']);
});
t('a raw stored config (normalize fast path) still applies the defaults', () => {
  const raw = { version: 2, ach: R(100), credit_card: R(300), debit_card: R(0) };
  assert.deepStrictEqual(FQ.enabledMethods(raw), ['ach']);
  assert.deepStrictEqual(FQ.feeScheduleLines(raw).list, ['Bank account: 1%']);
});

// ---------------------------------------------------------------- Stripe types + refusal
t('Stripe paymentMethodTypes follow the switches', () => {
  assert.deepStrictEqual(FQ.stripePaymentMethodTypes(ED), ['us_bank_account']);
  assert.deepStrictEqual(FQ.stripePaymentMethodTypes({ ...ED, debit_card: { ...ED.debit_card, enabled: true } }), ['card', 'us_bank_account']);
  assert.deepStrictEqual(FQ.stripePaymentMethodTypes({ ...ED, ach: { ...ED.ach, enabled: false }, credit_card: { ...ED.credit_card, enabled: true } }), ['card']);
  assert.deepStrictEqual(FQ.stripePaymentMethodTypes({ ...ED, ach: { ...ED.ach, enabled: false } }), []);
});
t('methodRefusal: cards off -> the homeowner message; ACH allowed; unknown funding is a credit card', () => {
  for (const funding of ['credit', 'debit', 'prepaid', 'unknown']) {
    const r = FQ.methodRefusal(ED, 'card', funding);
    assert.strictEqual(r.error, 'payment_method_not_enabled'); assert.strictEqual(r.hint, CARDS_OFF); assert.strictEqual(r.status, 400);
  }
  assert.strictEqual(FQ.methodRefusal(ED, 'us_bank_account', null), null);
  const creditOn = { ...ED, credit_card: { ...ED.credit_card, enabled: true } };
  assert.strictEqual(FQ.methodRefusal(creditOn, 'card', 'unknown'), null);
  assert.match(FQ.methodRefusal(creditOn, 'card', 'debit').hint, /^Debit and prepaid cards are not accepted/);
  const debitOn = { ...ED, debit_card: { ...ED.debit_card, enabled: true } };
  assert.match(FQ.methodRefusal(debitOn, 'card', 'credit').hint, /^Credit cards are not accepted\. Please pay with a debit card or a bank account\.$/);
  const achOff = { ...creditOn, ach: { ...ED.ach, enabled: false } };
  assert.match(FQ.methodRefusal(achOff, 'us_bank_account', null).hint, /^Bank account payments are not available\. Please pay by card\.$/);
  const none = { ...ED, ach: { ...ED.ach, enabled: false } };
  assert.strictEqual(FQ.methodRefusal(none, 'card', 'credit').hint, FQ.NO_METHODS_HINT);
});

// ---------------------------------------------------------------- disclosures
t('disclosures list only enabled methods, Ed schedule wording', () => {
  const L = FQ.feeScheduleLines(ED);
  assert.deepStrictEqual(L.list, ['Bank account: 1% + $1.95 (minimum $2.99, maximum $11.95)']);
  assert.ok(!('credit_card' in L) && !('debit_card' in L));
  const on = FQ.feeScheduleLines({ ...ED, credit_card: { ...ED.credit_card, enabled: true }, debit_card: { ...ED.debit_card, enabled: true } });
  assert.deepStrictEqual(on.list, ['Bank account: 1% + $1.95 (minimum $2.99, maximum $11.95)', 'Credit card: 3.75%', 'Debit or prepaid card: 3.75%']);
  for (const l of on.list) assert.ok(!/—/.test(l), 'no em-dashes');
});
t('Ed schedule fee amounts: ACH 1% + $1.95 held to $2.99..$11.95; card 3.75% (when on)', () => {
  const c = FQ.validateFeeConfig({ ...ED, credit_card: { ...ED.credit_card, enabled: true } }).config;
  const ach = (cents) => FQ.computeFee({ assessmentCents: cents, config: c, methodKind: 'us_bank_account' }).fee_cents;
  assert.strictEqual(ach(100), 299); assert.strictEqual(ach(5000), 299); assert.strictEqual(ach(10400), 299); assert.strictEqual(ach(10500), 300);
  assert.strictEqual(ach(61500), 810); assert.strictEqual(ach(1000000), 1195);
  assert.strictEqual(FQ.computeFee({ assessmentCents: 71900, config: c, methodKind: 'card', funding: 'credit' }).fee_cents, 2696);
});
t('autopay terms list only enabled methods (same lines as the Pay page)', () => {
  const AI = require('../lib/payments/assessment_intent');
  const terms = AI.autopayTerms(FQ.validateFeeConfig(ED).config, { associationName: 'Test Association' });
  assert.deepStrictEqual(terms.fee_schedule.list, ['Bank account: 1% + $1.95 (minimum $2.99, maximum $11.95)']);
  assert.ok(terms.disclosure.some((l) => /Current fee schedule: Bank account: 1% \+ \$1\.95 \(minimum \$2\.99, maximum \$11\.95\)\./.test(l)));
  assert.ok(!terms.disclosure.join(' ').includes('Credit card'));
});
t('owner preview: rows carry enabled; card warnings only for methods that are on', () => {
  const pv = SC.feePreview(FQ.validateFeeConfig(ED).config);
  assert.ok(pv.rows.filter((r) => r.method === 'ach').every((r) => r.enabled === true));
  assert.ok(pv.rows.filter((r) => r.method !== 'ach').every((r) => r.enabled === false));
  assert.ok(!pv.warnings.some((w) => /above 3%|debit/i.test(w)), pv.warnings.join(' | '));
  const on = SC.feePreview(FQ.validateFeeConfig({ ...ED, credit_card: { ...ED.credit_card, enabled: true }, debit_card: { ...ED.debit_card, enabled: true } }).config);
  assert.ok(on.warnings.some((w) => /Credit card percent is 3\.75%, above 3%/.test(w)));
  assert.ok(on.warnings.some((w) => /fee is set on debit and prepaid cards/.test(w)));
  assert.ok(/pending confirmation from Stripe/.test(SC.CARD_ENABLE_WARNING) && !/surcharg/i.test(SC.CARD_ENABLE_WARNING), 'neutral: not characterized as a surcharge (Ed 2026-12-03)');
  assert.ok(!/—/.test(SC.CARD_ENABLE_WARNING));
});

// ---------------------------------------------------------------- owner writes
t('feeBodyV2 passes enabled through only when sent', () => {
  assert.ok(!('enabled' in FA.feeBodyV2({ ach: R(1) }).ach));
  assert.strictEqual(FA.feeBodyV2({ ach: { ...R(1), enabled: false } }).ach.enabled, false);
  assert.strictEqual(FA.prepareFees({ ach: R(100), credit_card: { ...R(375), enabled: 'yes' }, debit_card: R(0) }).ok, false);
});
t('cardsTurnedOn: only card methods newly accepted', () => {
  const on = FQ.validateFeeConfig({ ...ED, credit_card: { ...ED.credit_card, enabled: true } }).config;
  assert.deepStrictEqual(FA.cardsTurnedOn(undefined, on), ['credit_card']);
  assert.deepStrictEqual(FA.cardsTurnedOn(ED, on), ['credit_card']);
  assert.deepStrictEqual(FA.cardsTurnedOn(on, on), []);
  assert.deepStrictEqual(FA.cardsTurnedOn({ card_fee_bps: 350, ach_fee_cents: 295 }, on), ['credit_card'], 'v1 had cards off');
  assert.deepStrictEqual(FA.cardsTurnedOn(on, FQ.validateFeeConfig(ED).config), []);
});
t('withFees changes payment_fees and nothing else', () => {
  const stored = { balance: { status: 'live' }, homeowner_financials: { verified_at: 'x', verified_by: 'y', payments: false }, portal_pilot: { ids: [1] }, payment_fees: { card_fee_bps: 1 } };
  const { cfg } = FA.withFees(stored, FQ.validateFeeConfig(ED).config, { by: 'owner@x', at: '2026-12-03T00:00:00Z' });
  for (const k of Object.keys(stored)) if (k !== 'payment_fees') assert.deepStrictEqual(cfg[k], stored[k], k);
  assert.deepStrictEqual(Object.keys(cfg).sort(), Object.keys(stored).sort());
  assert.strictEqual(cfg.payment_fees.set_by, 'owner@x'); assert.strictEqual(cfg.payment_fees.ach.enabled, true);
});
t('apply-to-all targets: managed, non-demo; demo, archived, terminated, past last day and prospects excluded', () => {
  const rows = [
    { id: 'a', name: 'Alpha', management_status: 'active' },
    { id: 'b', name: 'Beta', management_status: 'onboarding' },
    { id: 'c', name: 'Canyon', management_status: 'terminating', management_end_date: '2027-03-01' },
    { id: 'd', name: 'Drama Creek', management_status: 'active', is_demo: true },
    { id: 'e', name: 'Eaglewood', management_status: 'archived' },
    { id: 'f', name: 'Former', management_status: 'terminated' },
    { id: 'g', name: 'Gone', management_status: 'terminating', management_end_date: '2026-11-30' },
    { id: 'p', name: 'Prospect', management_status: 'prospect' },
    { id: 'n', name: 'NoStatus', management_status: null },
  ];
  const { targets, excluded } = FA.splitTargets(rows, { today: '2026-12-03' });
  assert.deepStrictEqual(targets.map((x) => x.id), ['a', 'b', 'c', 'n']);
  assert.deepStrictEqual(excluded.map((x) => `${x.id}:${x.reason}`), ['d:demo', 'e:not managed (archived or ended)', 'f:not managed (archived or ended)', 'g:not managed (archived or ended)', 'p:prospect']);
});

// A small fake of the supabase calls fee_admin makes.
function fakeDb(communities) {
  const db = { communities: JSON.parse(JSON.stringify(communities)), portal_audit_log: [], updates: [] };
  const q = (table) => {
    const st = { filters: [] };
    const run = () => {
      let rows = db[table].filter((r) => st.filters.every(([op, c, v]) => (op === 'eq' ? r[c] === v : v.includes(r[c]))));
      if (st.update) {
        rows.forEach((r) => { Object.assign(r, st.update); db.updates.push({ id: r.id, keys: Object.keys(st.update) }); });
        return { data: null, error: null };
      }
      return { data: rows.map((r) => JSON.parse(JSON.stringify(r))), error: null };
    };
    const api = {
      select() { return api; }, order() { return api; },
      eq(c, v) { st.filters.push(['eq', c, v]); return api; }, in(c, v) { st.filters.push(['in', c, v]); return api; },
      limit() { return Promise.resolve(run()); },
      maybeSingle() { const r = run(); return Promise.resolve({ data: r.data[0] || null, error: null }); },
      update(u) { st.update = u; return api; },
      insert(row) { db[table].push(row); return Promise.resolve({ error: null }); },
      then(res, rej) { return Promise.resolve(run()).then(res, rej); },
    };
    return api;
  };
  return { from: q, _db: db };
}
const ROSTER = [
  { id: 'a', name: 'Alpha', management_status: 'active', portal_module_config: { balance: { status: 'live' }, homeowner_financials: { verified_at: 'x', verified_by: 'y', payments: true } } },
  { id: 'b', name: 'Beta', management_status: 'active', portal_module_config: { payment_fees: { card_fee_bps: 350, ach_fee_cents: 295 } } },
  { id: 'd', name: 'Drama Creek', management_status: 'active', is_demo: true, portal_module_config: { keep: 1 } },
  { id: 'e', name: 'Eaglewood', management_status: 'archived', portal_module_config: { keep: 2 } },
];
t('apply-to-all: writes the identical schedule to each target, only payment_fees, one audit entry each; demo/archived untouched', async () => {
  const sb = fakeDb(ROSTER);
  const r = await FA.applyFeesToAll(sb, { body: { ...ED, community_ids: ['b', 'a'] }, by: 'owner@x' });
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepStrictEqual(r.results.map((x) => [x.community_id, x.ok, x.cards_turned_on.length]), [['a', true, 0], ['b', true, 0]]);
  const [a, b, d, e] = sb._db.communities;
  assert.deepStrictEqual(a.portal_module_config.homeowner_financials, ROSTER[0].portal_module_config.homeowner_financials, 'payments switch untouched');
  assert.deepStrictEqual(a.portal_module_config.balance, ROSTER[0].portal_module_config.balance, 'balances untouched');
  for (const c of [a, b]) {
    const { set_by, set_at, ...fees } = c.portal_module_config.payment_fees;
    assert.deepStrictEqual(fees, FQ.validateFeeConfig(ED).config); assert.strictEqual(set_by, 'owner@x');
  }
  assert.deepStrictEqual(d.portal_module_config, { keep: 1 }); assert.deepStrictEqual(e.portal_module_config, { keep: 2 });
  assert.ok(sb._db.updates.every((u) => u.keys.length === 1 && u.keys[0] === 'portal_module_config'), 'only portal_module_config is written');
  assert.deepStrictEqual(sb._db.updates.map((u) => u.id).sort(), ['a', 'b']);
  assert.strictEqual(sb._db.portal_audit_log.length, 2);
  assert.ok(sb._db.portal_audit_log.every((l) => l.action === 'payment_fees_set' && l.performed_by === 'owner@x' && /applied to all associations, batch /.test(l.notes) && /credit_card off/.test(l.notes)));
});
t('apply-to-all refuses when the confirmed list differs from the current targets; nothing written', async () => {
  for (const ids of [undefined, ['a'], ['a', 'b', 'd'], ['a', 'e']]) {
    const sb = fakeDb(ROSTER);
    const r = await FA.applyFeesToAll(sb, { body: { ...ED, community_ids: ids }, by: 'owner@x' });
    assert.strictEqual(r.error, 'targets_changed', JSON.stringify(ids)); assert.deepStrictEqual(r.targets.map((x) => x.id), ['a', 'b']);
    assert.strictEqual(sb._db.updates.length + sb._db.portal_audit_log.length, 0);
  }
});
t('apply-to-all turning a card on needs the acknowledgement; recorded in each audit entry', async () => {
  const body = { ...ED, credit_card: { ...ED.credit_card, enabled: true }, community_ids: ['a', 'b'] };
  const sb = fakeDb(ROSTER);
  const r = await FA.applyFeesToAll(sb, { body, by: 'owner@x' });
  assert.strictEqual(r.error, 'card_warning_ack_required'); assert.deepStrictEqual(r.methods, ['credit_card']);
  assert.strictEqual(sb._db.updates.length, 0);
  const ok = await FA.applyFeesToAll(sb, { body: { ...body, card_warning_acknowledged: true }, by: 'owner@x' });
  assert.ok(ok.ok);
  assert.ok(sb._db.portal_audit_log.every((l) => /Card methods turned ON: credit_card; owner acknowledged: Card network rules/.test(l.notes)));
});
t('apply-to-all refuses an invalid schedule before reading anything', async () => {
  const sb = fakeDb(ROSTER);
  const r = await FA.applyFeesToAll(sb, { body: { ...ED, ach: R(2000), community_ids: ['a', 'b'] }, by: 'owner@x' });
  assert.strictEqual(r.status, 400); assert.strictEqual(sb._db.updates.length, 0);
});

// ---------------------------------------------------------------- wiring (static)
const src = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
t('owner screen: Accept per row, off note on card rows, card confirm, apply-to-all with a confirm listing associations', () => {
  const html = src('public/portal-adoption.html');
  for (const m of ['ach', 'credit_card', 'debit_card']) assert.ok(new RegExp(`<tr data-m="${m}"><td[^>]*><input data-f="on" type="checkbox"`).test(html), m);
  assert.strictEqual((html.match(/Off until the Stripe fee arrangement is confirmed/g) || []).length, 2);
  assert.ok(html.includes('Apply this schedule to all associations'));
  assert.ok(html.includes('/api/portal-admin/payment-fees/apply-all/targets') && html.includes("tj.targets.map((c) => '- ' + c.name)"));
  assert.ok(html.includes('card_warning_acknowledged = true'));
});
t('API: owner-only routes; single save and apply-to-all share fee_admin; ack enforced server-side', () => {
  const s = src('api/portal_admin.js');
  for (const r of ["router.post('/community/:communityId/payment-fees'", "router.get('/payment-fees/apply-all/targets'", "router.post('/payment-fees/apply-all'"]) {
    const i = s.indexOf(r); assert.ok(i > 0, r);
    assert.ok(/requireOwner\(req, res\)/.test(s.slice(i, i + 400)), `${r} is owner-only`);
  }
  assert.ok(/card_warning_acknowledged !== true\) return cardAckRequired/.test(s));
  assert.ok(s.includes('FA_.writeFees(supabase, current'));
});
t('assessment flows use the switch: Element setup, autopay setup session, Checkout; amenity/ARC untouched', () => {
  assert.ok(src('lib/payments/assessment_intent.js').includes('paymentMethodTypes: FQ.stripePaymentMethodTypes(c)'));
  assert.ok(src('lib/payments/autopay.js').includes('paymentMethodTypes: FQ.stripePaymentMethodTypes(config)'));
  assert.ok(src('lib/payments/assessment_checkout.js').includes('FQ.enabledMethods(c)'));
  for (const f of ['api/amenities.js', 'api/payments.js']) assert.ok(!/stripePaymentMethodTypes|methodRefusal/.test(src(f)), `${f} not changed by the switch`);
});

Promise.all(results).then(() => {
  if (failed) { console.log(`\n${failed} payment method switch check(s) FAILED`); process.exit(1); }
  console.log('\nall payment method switch checks passed');
});
