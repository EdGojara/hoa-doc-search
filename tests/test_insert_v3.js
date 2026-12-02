#!/usr/bin/env node
// Statement insert v3, portal access and registration (Ed 2026-12-02). Synthetic data only. The coupon is unchanged.
const assert = require('assert');
const S = require('../lib/statements/assessment_statement');

const tests = [];
const check = (name, fn) => tests.push([name, fn]);
const community = { name: 'Example Estates', portal_module_config: {} };
const raw = (over = {}) => ({ schema: 'trusted.statement_announcement.v3', community: 'Example Estates', year: 2027, notice_text: 'Your 2027 annual assessment is due January 1, 2027.',
  support: { email: 'info@example.com', phone: '(555) 555-0100' }, portal_url: S.publicPortal(), no_email_steps: ['Call us.', 'We confirm your identity.'], ...over });
const d = { association: { name: 'Example Estates' }, mgmt: { name: 'Example Management', line1: '1 Main St', city: 'Town, TX' }, account_number: '99900001', remit: { name: 'Example Estates', block: 'PO Box 1\nTown, TX 00000' } };

check('v3 resolves with the permanent public portal address and verified no-email steps', () => {
  const r = S.resolveAnnouncement(raw(), { community, year: 2027 });
  assert.ok(r.ok, r.errors.join('; '));
  assert.strictEqual(r.ann.portal, 'portal.bedrocktxai.com', 'Ed 12/2: the official homeowner address');
  assert.ok(!S.resolveAnnouncement(raw({ portal_url: 'app.bedrocktxai.com/portal' }), { community }).ok, 'an internal host is never printed');
  assert.strictEqual(S.publicPortal({ PORTAL_PUBLIC_ADDRESS: 'https://portal.example.com/' }), 'portal.example.com', 'one config value');
  assert.strictEqual(r.ann.kind, 'transition', 'same coupon wording as the transition insert');
});
check('v3 refuses another portal address, dates, fees, a dash, and a placeholder outside a preview', () => {
  assert.ok(!S.resolveAnnouncement(raw({ portal_url: 'app.example.com/portal' }), { community }).ok);
  assert.ok(!S.resolveAnnouncement(raw({ switch_date: '2027-01-15' }), { community }).ok);
  assert.ok(!S.resolveAnnouncement(raw({ notice_text: 'Due January 1 — thanks' }), { community }).ok);
  const ph = raw({ no_email_steps: '[[steps pending]]' });
  assert.ok(!S.resolveAnnouncement(ph, { community }).ok, 'final: refused');
  const pv = S.resolveAnnouncement(ph, { community, preview: true });
  assert.ok(pv.ok && pv.warnings.length, 'preview: allowed and flagged');
});
check('the page says the portal opens on the transition date, pays by check for now, and promises nothing about Vantaca autopay ending', () => {
  const ann = S.resolveAnnouncement(raw(), { community, year: 2027 }).ann;
  const html = S.portalAccessPage(d, ann);
  for (const t of [S.publicPortal(), 'beginning on your association', 'transition date', 'Send sign-in link', 'More than one property', 'pay by check', '99900001', 'we will contact you about them before your association', 'Call us.'])
    assert.ok(html.includes(t), t);
  assert.ok(!/terminat|cancel|end automatically|stop automatically|Vantaca/i.test(html), 'no promise about existing automatic payments ending');
  assert.ok(!/[–—]/.test(html), 'no dashes');
  assert.strictEqual(S.couponInstructions(d, ann), S.couponInstructions(d, S.resolveAnnouncement({ ...raw(), schema: 'trusted.statement_announcement.v2', portal_url: undefined, no_email_steps: undefined }, { community }).ann || ann), 'coupon wording unchanged');
});

check('v4: warm welcome, common name in running text, legal name only where checks are payable, Vantaca retired, date by mail or email, ownership verified', () => {
  const r4 = { ...raw(), schema: 'trusted.statement_announcement.v4', common_name: 'Example', registration_steps: ['Go to the portal.', 'Open the welcome email and select the secure sign-in link.'] };
  delete r4.no_email_steps;
  const res = S.resolveAnnouncement(r4, { community, year: 2027 });
  assert.ok(res.ok, res.errors.join('; '));
  const d4 = { ...d, remit: { name: 'Example Estates Owners Association, Inc.', block: 'PO Box 1' } };
  const html = S.portalWelcomePage(d4, res.ann);
  for (const t of ['Welcome to your new homeowner portal', 'class="portal">' + S.publicPortal(), 'old homeowner portal (Vantaca) will be retired', 'by mail or email', 'Once we verify your ownership', 'To pay by check:', "Example's transition date", 'open the welcome email'.replace('open', 'Open'), 'ann v4'])
    assert.ok(html.includes(t), t);
  assert.strictEqual((html.match(/Example Estates Owners Association, Inc\./g) || []).length, 1, 'legal name only in the payment instruction (the remit block is separate)');
  assert.ok(!/For now/.test(html) && !/terminat|cancel|end automatically/i.test(html) && !/[–—]/.test(html));
  assert.ok(!S.resolveAnnouncement({ ...r4, common_name: '' }, { community }).ok, 'common name required');
  assert.ok(!S.resolveAnnouncement({ ...r4, registration_steps: '[[pending]]' }, { community }).ok, 'placeholder refused outside a preview');
});

(async () => {
  let fail = 0;
  for (const [name, fn] of tests) { try { await fn(); console.log(`  ok  ${name}`); } catch (e) { fail += 1; console.log(`  FAIL ${name}\n       ${String(e.stack).split('\n').slice(0, 3).join('\n       ')}`); } }
  console.log(`\ninsert v3: ${tests.length - fail}/${tests.length} passed`);
  process.exit(fail ? 1 : 0);
})();
