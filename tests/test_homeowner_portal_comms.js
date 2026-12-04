// ============================================================================
// tests/test_homeowner_portal_comms.js  (Ed 2026-12-04)
// The final homeowner portal communications: the per-association feature decision, the four emails (invitation,
// resend, welcome, sign-in) and the v5 statement insert. Offline; fictional data only (public repo).
// Run: node tests/test_homeowner_portal_comms.js
// ============================================================================
'use strict';
const assert = require('assert');
const HF = require('../lib/portal/homeowner_features');
const HPE = require('../lib/email/homeowner_portal_emails');
const AS = require('../lib/statements/assessment_statement');
const { renderInviteEmail } = require('../lib/email/portal_invite');

let failed = 0; let passed = 0;
const pending = [];
function t(name, fn) {
  const ok = () => { passed++; console.log(`  ok   ${name}`); };
  const no = (e) => { failed++; console.log(`  FAIL ${name}
       ${e.message}`); };
  try { const r = fn(); if (r && typeof r.then === 'function') pending.push(r.then(ok, no)); else ok(); } catch (e) { no(e); }
}

const FEES = { version: 2, ach: { enabled: true, percent_bps: 100, fixed_cents: 195, min_cents: 299, max_cents: 1195 },
  credit_card: { enabled: true, percent_bps: 375, fixed_cents: 0, min_cents: null, max_cents: null }, debit_card: { enabled: true, percent_bps: 375, fixed_cents: 0, min_cents: null, max_cents: null } };
const STAMP = { verified_at: '2026-11-21T00:00:00Z', verified_by: 'owner@example.com' };
const comm = ({ balance = true, payments = true, stripe = true, compliance = true, arc = true, news = true, fees = FEES } = {}) => ({
  id: 'c-1', name: 'Example Glen', is_demo: false,
  stripe_connected_account_id: stripe ? 'acct_example' : null, stripe_onboarding_status: stripe ? 'enabled' : null,
  portal_module_config: {
    balance: { status: balance ? 'live' : 'hidden' }, homeowner_financials: { ...STAMP, payments },
    compliance: { status: compliance ? 'live' : 'hidden' }, arc: { status: arc ? 'live' : 'hidden' }, share_news: { status: news ? 'live' : 'hidden' },
    ...(fees ? { payment_fees: fees } : {}),
  },
});
const ALL = HF.homeownerFeatures(comm());
const NO_DASH = /[–—]/;
const NO_AI = /claude|\bAI\b|anthropic|trustEd|vercel|supabase|resend/i;

console.log('\nFeatures (fail-closed)');
t('a configured association: every feature', () => {
  assert.deepStrictEqual({ ...ALL, reason: null }, { balance: true, payments: true, methods: { bank: true, credit: true, debit: true }, compliance: true, arc: true, community: true, reason: null });
});
t('no row, or a row without the Stripe columns: no payments', () => {
  const n = HF.homeownerFeatures(null);
  assert.ok(!n.balance && !n.payments && !n.compliance && !n.arc && !n.community);
  const c = comm(); delete c.stripe_connected_account_id; delete c.stripe_onboarding_status;
  assert.strictEqual(HF.homeownerFeatures(c).payments, false);
});
t('balances off: neither balance nor payments, other modules as configured', () => {
  const f = HF.homeownerFeatures(comm({ balance: false }));
  assert.ok(!f.balance && !f.payments && f.compliance && f.arc);
});
t('payments off: balance only; methods named only when payments are on', () => {
  const f = HF.homeownerFeatures(comm({ payments: false }));
  assert.ok(f.balance && !f.payments); assert.deepStrictEqual(f.methods, { bank: false, credit: false, debit: false });
});
t('methods follow the fee rules', () => {
  const f = HF.homeownerFeatures(comm({ fees: { ...FEES, credit_card: { ...FEES.credit_card, enabled: false }, debit_card: { ...FEES.debit_card, enabled: false } } }));
  assert.strictEqual(HF.methodList(f.methods), 'bank account');
  assert.strictEqual(HF.methodList(ALL.methods), 'bank account, credit card or debit card');
});
t('a lookup failure names nothing', async () => {
  const sb = { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: { message: 'down' } }) }) }) }) };
  const f = await HF.homeownerFeaturesFor(sb, 'c-1');
  assert.ok(!f.balance && !f.payments && !f.compliance && !f.arc);
});

console.log('\nEmails');
const LINK = 'https://portal.bedrocktxai.com/portal-login.html?token=abc';
t("invitation: Ed's text, every feature", () => {
  const m = HPE.invitation({ toName: 'Pat Example', associationName: 'Example Glen', link: LINK, features: ALL, env: {} });
  assert.strictEqual(m.subject, 'Welcome to Your Example Glen Homeowner Portal');
  const want = [
    'Hi Pat,',
    "We're pleased to introduce your new Example Glen Homeowner Portal.",
    'You can now view your account balance, review your transaction history, pay your annual assessment, view property compliance notices and submit architectural requests, all in one place.',
    `Access Your Homeowner Portal: ${LINK}`,
    'Your access link is personal to you and expires in seven days. No password is required.',
    'For future visits, simply go to portal.bedrocktxai.com, enter your email address and select "Send sign-in link."',
    'If you have any questions or need assistance, please contact our office at (832) 588-2485 or info@bedrocktx.com.',
    'Thank you,\nBedrock Association Management',
  ].join('\n\n');
  assert.strictEqual(m.text, want);
  assert.ok(m.html.includes('Access Your Homeowner Portal') && m.html.includes(LINK));
});
t('invitation names only the features the association shows', () => {
  const lpf = HPE.invitation({ toName: 'Pat', associationName: 'X', link: LINK, features: HF.homeownerFeatures(comm({ payments: false })), env: {} }).text;
  assert.ok(/view your account balance/.test(lpf) && !/pay your annual assessment/.test(lpf));
  const wv = HPE.invitation({ toName: 'Pat', associationName: 'X', link: LINK, features: HF.homeownerFeatures(comm({ balance: false })), env: {} }).text;
  assert.ok(!/balance|transaction|pay your/.test(wv) && /view property compliance notices and submit architectural requests, all in one place/.test(wv));
  const none = HPE.invitation({ toName: 'Pat', associationName: 'X', link: LINK, features: null, env: {} }).text;
  assert.ok(!/You can now/.test(none));
});
t('the legacy invite entry point uses the same email (homeowner)', () => {
  const r = renderInviteEmail({ toName: 'Pat Example', communityName: 'Example Glen', magicLink: LINK, role: 'homeowner', features: ALL });
  assert.strictEqual(r.subject, 'Welcome to Your Example Glen Homeowner Portal');
  const rs = renderInviteEmail({ toName: 'Pat Example', communityName: 'Example Glen', magicLink: LINK, role: 'homeowner', features: ALL, kind: 'resend' });
  assert.ok(/new personal link/.test(rs.text) && /no longer works/.test(rs.text));
});
t('resend, welcome and sign-in: same voice, real lifetimes, the portal address', () => {
  const rs = HPE.resend({ toName: 'Pat', associationName: 'Example Glen', link: LINK, features: ALL, env: {} });
  const w = HPE.welcome({ toName: 'Pat', associationName: 'Example Glen', link: LINK, features: ALL, env: {} });
  const s = HPE.signin({ toName: 'Pat', link: LINK, env: {} });
  for (const m of [rs, w]) assert.ok(/expires in seven days/.test(m.text) && /portal\.bedrocktxai\.com/.test(m.text) && /Homeowner Portal/.test(m.subject));
  assert.ok(/expires in 24 hours/.test(s.text) && /portal\.bedrocktxai\.com/.test(s.text) && s.subject === 'Your Homeowner Portal sign-in link');
  const b = HPE.signin({ toName: 'Pat', link: LINK, builder: true, env: {} });
  assert.ok(/Builder Portal/.test(b.subject) && !/portal\.bedrocktxai\.com/.test(b.text.replace(LINK, '')));
  assert.ok(/expires in 1 hour\./.test(HPE.signin({ toName: 'Pat', link: LINK, hours: 1, env: {} }).text));
});
t('no dashes, no vendor or AI names, a text part, escaped names', () => {
  for (const m of [HPE.invitation, HPE.resend, HPE.welcome].map((fn) => fn({ toName: 'Pat', associationName: 'A & B <Glen>', link: LINK, features: ALL, env: {} })).concat([HPE.signin({ toName: 'Pat', link: LINK, env: {} })])) {
    assert.ok(!NO_DASH.test(m.text + m.html + m.subject)); assert.ok(!NO_AI.test(m.text + m.html.replace(/https?:\/\/\S+/g, '')));
    assert.ok(m.text && m.text.length > 100); assert.ok(!m.html.includes('<Glen>'));
  }
});
t('the lifetimes in the emails match the code', () => {
  assert.strictEqual(HPE.INVITE_DAYS, 7); assert.strictEqual(HPE.SIGNIN_HOURS, 24);
});

console.log('\nStatement insert v5');
const v5 = (over = {}) => ({ schema: 'trusted.statement_announcement.v5', community: 'Example Glen', year: 2027, autopay_confirmed: true, ...over });
const stmt = () => ({
  asOf: new Date('2026-11-22T12:00:00Z'), association: { name: 'Example Glen Homeowners Association, Inc.' },
  mgmt: { name: 'Example Management LLC', line1: '1 Test Way', city: 'Testville, TX 77000', phone: '555-555-0100' },
  account_number: '9990001', due_date: '1/1/2027', balance_cents: 71900, prior_balance_cents: 0,
  addressee: { name: 'Pat Example', street: '100 Example Lane', cityline: 'Testville, TX 77000' }, property_label: '9990001 - 100 Example Lane', property_address: '100 Example Lane',
  notice: 'NOTICE FROM RUN', activity: [], remit: { name: 'Example Glen Homeowners Association, Inc.', block: 'Example Glen Homeowners Association, Inc.\nPO Box 1\nTestville, TX 77000' }, scanline: '000999000100071900',
});
t('resolves with the association features and the portal address', () => {
  const r = AS.resolveAnnouncement(v5(), { community: comm(), year: 2027 });
  assert.ok(r.ok, r.errors.join('; '));
  assert.strictEqual(r.ann.kind, 'transition'); assert.strictEqual(r.ann.version, 5); assert.strictEqual(r.ann.portal, 'portal.bedrocktxai.com');
  assert.strictEqual(r.ann.features.payments, true);
});
t('refused: unknown fields, wrong association or year, a row without the feature columns', () => {
  assert.ok(!AS.resolveAnnouncement(v5({ portal_url: 'x' }), { community: comm(), year: 2027 }).ok);
  assert.ok(!AS.resolveAnnouncement(v5({ community: 'Other' }), { community: comm(), year: 2027 }).ok);
  assert.ok(!AS.resolveAnnouncement(v5(), { community: comm(), year: 2028 }).ok);
  const bare = { name: 'Example Glen', portal_module_config: comm().portal_module_config };
  const r = AS.resolveAnnouncement(v5(), { community: bare, year: 2027 });
  assert.ok(!r.ok && /lacks/.test(r.errors.join(' ')));
});
t('autopay paragraph: pending until Ed confirms (preview only; a final run is refused)', () => {
  const fin = AS.resolveAnnouncement(v5({ autopay_confirmed: undefined }), { community: comm(), year: 2027 });
  assert.ok(!fin.ok && /pending/.test(fin.errors.join(' ')));
  const pv = AS.resolveAnnouncement(v5({ autopay_confirmed: undefined }), { community: comm(), year: 2027, preview: true });
  assert.ok(pv.ok && pv.ann.autopay_pending && /pending/.test(pv.warnings.join(' ')));
  const h = AS.renderStatementsHTML([stmt()], { announcement: pv.ann, sampleLabel: 'SAMPLE' });
  assert.ok(/PENDING ED&#39;S CONFIRMATION|PENDING ED'S CONFIRMATION/.test(h));
});
const page = (c) => { const r = AS.resolveAnnouncement(v5(), { community: c, year: 2027 }); assert.ok(r.ok, r.errors.join('; ')); return AS.renderStatementsHTML([stmt()], { announcement: r.ann }); };
t("Existing Automatic Payments: Ed's 12/4 text verbatim; no promise of direct notice", () => {
  const h = page(comm()).replace(/&#39;/g, "'");
  for (const s of ['Existing Automatic Payments',
    'If you have automatic payments set up through our previous homeowner portal (Vantaca), those arrangements do not automatically transfer to the new Homeowner Portal.',
    'Please do not establish a second recurring payment without first confirming the status of your existing arrangement. If you have questions about your automatic payments or your 2027 assessment, please contact our office.']) assert.ok(h.includes(s), s);
  assert.ok(!/contact you directly|before anything about them changes/i.test(h), 'no promise of direct notification');
});
t("Ed's text with every feature", () => {
  const h = page(comm());
  for (const s of ['Welcome to Your New Homeowner Portal', 'Bedrock Association Management is pleased to introduce your new Homeowner Portal, designed to make managing your HOA account easier and more convenient.',
    'portal.bedrocktxai.com', 'View your account balance and transaction history.', 'View and pay your annual assessment.', 'Make full or partial payments by bank account, credit card or debit card.',
    'View property compliance notices.', 'Submit architectural improvement requests.', 'Access community information and announcements.',
    'No password is required.', 'If you do not receive an invitation or need to update your email address, please contact our office.',
    'You may pay your assessment online through the Homeowner Portal or continue to pay by check using the enclosed payment coupon. Any applicable online payment fees will be displayed before you complete your payment.',
    'Need assistance?', '(832) 588-2485', 'info@bedrocktx.com', 'Example Glen Homeowners Association, Inc.']) assert.ok(h.includes(s.replace(/'/g, '&#39;')) || h.includes(s), s);
  assert.ok(!NO_DASH.test(h.replace(/<style>[\s\S]*?<\/style>/, '')));
});
t('without payments: no payment bullets and a check-only payment section', () => {
  const h = page(comm({ payments: false }));
  assert.ok(h.includes('View your account balance and transaction history.'));
  assert.ok(!/View and pay|full or partial|pay your assessment online|online payment fees/.test(h));
  assert.ok(h.includes('Please continue to pay your assessment by check using the enclosed payment coupon.'));
});
t('balances off: no balance bullet; modules as configured', () => {
  const h = page(comm({ balance: false, compliance: true }));
  assert.ok(!/account balance/.test(h) && h.includes('View property compliance notices.'));
  const h2 = page(comm({ compliance: false }));
  assert.ok(!/compliance notices/.test(h2));
});
t('the coupon is unchanged: the statement page is identical to the v2 insert run', () => {
  const v2 = AS.resolveAnnouncement({ schema: 'trusted.statement_announcement.v2', community: 'Example Glen', year: 2027, notice_text: 'NOTICE', support: { email: 'help@example.test', phone: '(555) 555-0100' } }, { community: comm(), year: 2027 });
  assert.ok(v2.ok, v2.errors.join('; '));
  const r5 = AS.resolveAnnouncement(v5(), { community: comm(), year: 2027 });
  const stmtPage = (h) => h.slice(h.lastIndexOf('<section class="page'));
  const a = stmtPage(AS.renderStatementsHTML([stmt()], { announcement: v2.ann }));
  const b = stmtPage(AS.renderStatementsHTML([stmt()], { announcement: r5.ann }));
  assert.ok(a.includes('coupon') || a.includes('scan'), 'the statement page carries the coupon');
  assert.strictEqual(b, a);
  assert.strictEqual(AS.couponInstructions(stmt(), r5.ann), AS.couponInstructions(stmt(), v2.ann));
});

Promise.all(pending).then(() => { console.log(`\nhomeowner portal comms: ${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0); });
