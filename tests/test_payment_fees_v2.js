// tests/test_payment_fees_v2.js — per-method payment fee schedule (Ed 2026-12-03).
// lib/payments/fee_quote.js (v2 rules: percent + fixed, clamped to min/max, per
// ach / credit_card / debit_card; v1 legacy read path), its disclosure text, and
// lib/payments/stripe_costs.js (owner preview at Stripe list price + warnings).
// Pure, no network. Run: node tests/test_payment_fees_v2.js
'use strict';
const assert = require('assert');
const FQ = require('../lib/payments/fee_quote');
const SC = require('../lib/payments/stripe_costs');

let failed = 0;
const t = (name, fn) => { try { fn(); console.log('PASS ', name); } catch (e) { failed++; console.log('FAIL ', name, '\n   ', e.stack || e.message); } };

// Rules default to enabled: true here so the pricing checks see every method;
// the on/off checks below set enabled explicitly.
const R = (percent_bps, fixed_cents = 0, min_cents = null, max_cents = null, enabled = true) => ({ enabled, percent_bps, fixed_cents, min_cents, max_cents });
const V2 = (o = {}) => ({ version: 2, ach: R(100, 0, 295, 995), credit_card: R(300), debit_card: R(0), ...o });
const fee = (config, cents, methodKind, funding) => FQ.computeFee({ assessmentCents: cents, config, methodKind, funding }).fee_cents;

// ---------------------------------------------------------------- computation
t('percent + fixed: round(amount * bps / 10000) + fixed', () => {
  const c = FQ.validateFeeConfig(V2({ credit_card: R(290, 30) })).config;
  assert.strictEqual(fee(c, 30000, 'card', 'credit'), 900);   // 870 + 30
  assert.strictEqual(fee(c, 61550, 'card', 'credit'), 1815);  // 1784.95 -> 1785 + 30
  assert.strictEqual(fee(c, 100, 'card', 'credit'), 33);
});
t('minimum and maximum clamp the computed fee (ACH 1%, min $2.95, max $9.95)', () => {
  const c = FQ.validateFeeConfig(V2()).config;
  const cases = [[100, 295], [29500, 295], [30000, 300], [61500, 615], [71900, 719], [99500, 995], [150000, 995]];
  for (const [amt, want] of cases) assert.strictEqual(fee(c, amt, 'us_bank_account'), want, `ACH on ${amt}`);
});
t('a fixed-only rule with min/max still clamps; max 0 means no fee', () => {
  assert.strictEqual(FQ.feeForRule(R(0, 500, null, 300), 10000), 300);
  assert.strictEqual(FQ.feeForRule(R(0, 100, 250, null), 10000), 250);
  assert.strictEqual(FQ.feeForRule(R(500, 100, null, 0), 10000), 0);
});
t('debit and prepaid use debit_card; credit and unknown funding use credit_card', () => {
  const c = FQ.validateFeeConfig(V2({ credit_card: R(350), debit_card: R(0, 100) })).config;
  assert.strictEqual(fee(c, 20000, 'card', 'credit'), 700);
  assert.strictEqual(fee(c, 20000, 'card', 'unknown'), 700);
  assert.strictEqual(fee(c, 20000, 'card', undefined), 700);
  assert.strictEqual(fee(c, 20000, 'card', 'debit'), 100);
  assert.strictEqual(fee(c, 20000, 'card', 'prepaid'), 100);
  assert.strictEqual(FQ.classifyPaymentMethod({ id: 'pm_x', type: 'card', card: { funding: 'charge' } }).funding, 'unknown');
  assert.strictEqual(FQ.computeFee({ assessmentCents: 20000, config: c, methodKind: 'card', funding: 'unknown' }).fee_rule, 'credit_card');
});
t('result shape: kind, label, disclosure; zero fee is "none"', () => {
  const c = FQ.validateFeeConfig(V2()).config;
  const a = FQ.computeFee({ assessmentCents: 61500, config: c, methodKind: 'us_bank_account' });
  assert.strictEqual(a.fee_kind, 'ach_fee'); assert.strictEqual(a.fee_label, 'Payment service fee (bank account)');
  assert.strictEqual(a.disclosure, 'A $6.15 payment service fee is added to this bank account payment.');
  const d = FQ.computeFee({ assessmentCents: 61500, config: c, methodKind: 'card', funding: 'debit' });
  assert.strictEqual(d.fee_cents, 0); assert.strictEqual(d.fee_kind, 'none'); assert.strictEqual(d.fee_label, null);
  assert.strictEqual(d.disclosure, 'No payment service fee for this debit or prepaid card payment.');
  assert.throws(() => FQ.computeFee({ assessmentCents: 100, config: c, methodKind: 'paypal' }));
});

// ---------------------------------------------------------------- legacy (v1) read path
const V1 = { card_fee_bps: 350, debit_card_fee_bps: null, ach_fee_cents: 295, ach_tier_threshold_cents: 35000, ach_fee_above_cents: 595 };
t('legacy v1 converts: card % for credit and debit, ACH two tiers kept', () => {
  const v = FQ.validateFeeConfig(V1);
  assert.ok(v.ok); assert.strictEqual(v.config.version, 2);
  assert.deepStrictEqual(v.config.credit_card, R(350, 0, null, null, false)); assert.deepStrictEqual(v.config.debit_card, R(350, 0, null, null, false));
  assert.strictEqual(v.config.ach.enabled, true, 'v1 had no switch: bank on, cards off');
  assert.strictEqual(fee(v.config, 35000, 'us_bank_account'), 295);
  assert.strictEqual(fee(v.config, 35001, 'us_bank_account'), 595);
  assert.strictEqual(fee(v.config, 25000, 'card', 'debit'), 875);
  const d = FQ.validateFeeConfig({ ...V1, debit_card_fee_bps: 0, ach_tier_threshold_cents: null, ach_fee_above_cents: null }).config;
  assert.strictEqual(fee(d, 25000, 'card', 'debit'), 0); assert.strictEqual(fee(d, 25000, 'card', 'credit'), 875);
  assert.strictEqual(fee(d, 150000, 'us_bank_account'), 295);
  // computeFee accepts the raw stored shape too (normalized internally).
  assert.strictEqual(fee(V1, 150000, 'us_bank_account'), 595);
});
t('legacy v1 invalid shapes still fail closed', () => {
  for (const bad of [{ card_fee_bps: 350 }, { ...V1, card_fee_bps: '350' }, { ...V1, ach_fee_above_cents: null }, { ...V1, ach_tier_threshold_cents: 0 }, { ...V1, card_fee_bps: 1001 }]) {
    assert.strictEqual(FQ.validateFeeConfig(bad).ok, false, JSON.stringify(bad));
  }
});

// ---------------------------------------------------------------- validation (v2)
t('v2 validation: fail closed on missing, malformed or out-of-range values', () => {
  assert.strictEqual(FQ.validateFeeConfig(undefined).error, 'payment_fees_not_configured');
  assert.strictEqual(FQ.validateFeeConfig([]).error, 'payment_fees_not_configured');
  const bads = [
    { version: 3, ach: R(0), credit_card: R(0), debit_card: R(0) },
    V2({ ach: undefined }), V2({ debit_card: null }), V2({ credit_card: [] }),
    V2({ credit_card: R(1001) }), V2({ credit_card: R(-1) }), V2({ credit_card: R(2.5) }), V2({ credit_card: R('300') }),
    V2({ ach: R(0, -1) }), V2({ ach: R(0, 1.5) }), V2({ ach: R(0, 10001) }),
    V2({ ach: R(0, 0, -5) }), V2({ ach: R(0, 0, null, 10001) }),
    V2({ ach: R(100, 0, 1000, 500) }),
  ];
  for (const bad of bads) assert.strictEqual(FQ.validateFeeConfig(bad).ok, false, JSON.stringify(bad));
  assert.strictEqual(FQ.validateFeeConfig(V2({ credit_card: R(1000) })).ok, true);   // typo guard boundary
  assert.strictEqual(FQ.validateFeeConfig(V2({ ach: R(0, 0, 500, 500) })).ok, true); // min == max allowed
});
t('v2 validation keeps only known fields (set_by/set_at and extras ignored)', () => {
  const v = FQ.validateFeeConfig({ ...V2(), set_by: 'owner@x', set_at: '2026-12-03', ach: { ...R(100, 0, 295, 995), legacy_tier: { threshold_cents: 1, above_cents: 999 } } });
  assert.ok(v.ok);
  assert.deepStrictEqual(Object.keys(v.config).sort(), ['ach', 'credit_card', 'debit_card', 'version']);
  assert.ok(!('legacy_tier' in v.config.ach), 'a v2 config cannot smuggle a legacy tier');
  assert.strictEqual(fee(v.config, 150000, 'us_bank_account'), 995);
});

// ---------------------------------------------------------------- disclosure text
t('disclosure lines per method, plain language', () => {
  const L = FQ.feeScheduleLines(V2());
  assert.strictEqual(L.ach, 'Bank account: 1% (minimum $2.95, maximum $9.95)');
  assert.strictEqual(L.credit_card, 'Credit card: 3%');
  assert.strictEqual(L.debit_card, 'Debit or prepaid card: no fee');
  assert.deepStrictEqual(L.list, [L.ach, L.credit_card, L.debit_card]);
  assert.strictEqual(FQ.ruleText(R(290, 30)), '2.9% + $0.30');
  assert.strictEqual(FQ.ruleText(R(250, 0, null, 1500)), '2.5% (maximum $15.00)');
  assert.strictEqual(FQ.ruleText(R(250, 100, 50)), '2.5% + $1.00', 'a minimum below the fixed part never binds and is not shown');
  assert.strictEqual(FQ.ruleText(R(0, 295)), '$2.95');
  assert.strictEqual(FQ.ruleText(R(0, 0, 295)), '$2.95');
  assert.strictEqual(FQ.ruleText(R(0, 500, null, 300)), '$3.00');
  assert.strictEqual(FQ.ruleText(R(300, 0, null, 0)), 'no fee');
  assert.strictEqual(FQ.feeScheduleLines(V1).ach, 'Bank account: $2.95 up to and including $350.00; $5.95 above $350.00');
  for (const l of FQ.feeScheduleLines(V2({ credit_card: R(290, 30, 100, 2000) })).list) assert.ok(!/—/.test(l), 'no em-dashes');
  assert.throws(() => FQ.feeScheduleLines({ version: 2 }), /invalid payment fee config/);
});

// ---------------------------------------------------------------- owner preview
t('Stripe list prices live in one module: card 2.9% + 30c, ACH 0.8% cap $5, payout 0.25% + 25c, $2/month', () => {
  const p = SC.STRIPE_LIST_PRICES;
  assert.deepStrictEqual([p.card_bps, p.card_fixed_cents, p.ach_bps, p.ach_cap_cents, p.payout_bps, p.payout_fixed_cents, p.active_account_monthly_cents], [290, 30, 80, 500, 25, 25, 200]);
  assert.deepStrictEqual(SC.SAMPLE_AMOUNTS_CENTS.slice(), [100, 30000, 61500, 71900, 150000]);
  assert.strictEqual(SC.processingCostCents('ach', 100000), 500);
  assert.strictEqual(SC.processingCostCents('ach', 30300), 242);
  assert.strictEqual(SC.processingCostCents('credit_card', 30900), 926);
  assert.strictEqual(SC.payoutCostCents(30000), 100);
});
t('preview rows: fee and total from fee_quote, Stripe cost on the total, payout on the assessment, Bedrock net', () => {
  const pv = SC.feePreview(FQ.validateFeeConfig(V2()).config);
  assert.strictEqual(pv.rows.length, 15);
  const ach300 = pv.rows.find((r) => r.method === 'ach' && r.amount_cents === 30000);
  assert.deepStrictEqual([ach300.fee_cents, ach300.total_cents, ach300.stripe_processing_cents, ach300.stripe_payout_cents, ach300.bedrock_net_cents], [300, 30300, 242, 100, -42]);
  const cc300 = pv.rows.find((r) => r.method === 'credit_card' && r.amount_cents === 30000);
  assert.deepStrictEqual([cc300.fee_cents, cc300.total_cents, cc300.stripe_cost_cents, cc300.bedrock_net_cents], [900, 30900, 926 + 100, 900 - 1026]);
  assert.strictEqual(pv.lines.ach, 'Bank account: 1% (minimum $2.95, maximum $9.95)');
  assert.strictEqual(pv.prices.label, 'estimate at Stripe standard pricing');
});
t('warnings (never blocks): credit > 3%, any debit fee, negative net', () => {
  const ok = SC.feePreview(FQ.validateFeeConfig(V2({ ach: R(0, 995), credit_card: R(300, 100), debit_card: R(0) })).config);
  assert.ok(!ok.warnings.some((w) => /above 3%|debit/.test(w)), ok.warnings.join(' | '));
  const w = SC.feePreview(FQ.validateFeeConfig(V2({ credit_card: R(350), debit_card: R(0, 0, 100) })).config).warnings;
  assert.ok(w.some((x) => /Credit card percent is 3\.5%, above 3%/.test(x)));
  assert.ok(w.some((x) => /fee is set on debit and prepaid cards/.test(x)));
  assert.ok(w.some((x) => /^Bank account: Bedrock net is negative at /.test(x)));
  const neg = SC.feePreview(FQ.validateFeeConfig(V2({ debit_card: R(0) })).config).warnings;
  assert.ok(neg.some((x) => /^Debit or prepaid card: Bedrock net is negative at \$1\.00, \$300\.00, \$615\.00, \$719\.00, \$1,500\.00/.test(x)));
  for (const x of w.concat(neg)) assert.ok(!/—/.test(x), 'no em-dashes');
});

// ---------------------------------------------------------------- owner screen wiring (static)
t('owner screen: per-method table, preview from the server, no Stripe constants or fee math in the browser', () => {
  const html = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'portal-adoption.html'), 'utf8');
  for (const m of ['ach', 'credit_card', 'debit_card']) assert.ok(html.includes(`<tr data-m="${m}">`), m);
  assert.ok(html.includes('/payment-fees/preview'));
  assert.ok(!/\b290\b|0\.029|2\.9%/.test(html), 'Stripe list prices must come from the API, not the page');
  assert.ok(!/card_fee_bps:\s*Math/.test(html), 'the screen writes v2 only');
});

process.on('exit', () => { if (failed) { console.log(`\n${failed} payment fee v2 check(s) FAILED`); process.exitCode = 1; } else console.log('\nall payment fee v2 checks passed'); });
