// tests/test_portal_pay_access.js  (Ed 2026-12-04)
// One permission check for the homeowner Pay page and the Make a Payment button:
// lib/payments/homeowner_checkout.paymentAccess -> 'pay' | 'preview' | 'none'.
//   * owners (homeowner / board_member on their own lot) pay
//   * a manager with a lot in scope, or a staff "view as homeowner" session, gets a
//     PREVIEW: /pay/setup answers (no publishable key, preview:true), /pay/quote and
//     /pay/confirm refuse, server-side
//   * every refusal is shown in homeowner words, never as a code
// Pure: no database, no Stripe. Route wiring is checked by reading the source.
// Run: node tests/test_portal_pay_access.js
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const HC = require('../lib/payments/homeowner_checkout');
const { paymentAccess, friendlyPaymentMessage, paymentButtonLabel, accessForClient, authorizeHomeownerPayment, PREVIEW_NOTICE, GENERIC_MESSAGE } = HC;

let failed = 0;
const t = (name, fn) => { try { fn(); console.log('PASS ', name); } catch (e) { failed++; console.log('FAIL ', name, '\n   ', e.message); } };
const src = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8').replace(/\r\n/g, '\n');

const LOT_A = 'aaaaaaaa-0000-4000-8000-000000000001';  // 100 Example Lane
const LOT_B = 'bbbbbbbb-0000-4000-8000-000000000002';  // 102 Example Lane
const owner = (role) => ({ id: 'u-1', role });
const ownScope = (...ids) => ({ property: ids[0] ? { id: ids[0] } : null, allProperties: ids.map((id) => ({ id })), isManager: false });
const mgrScope = (id, extra = {}) => ({ property: id ? { id } : null, allProperties: [], isManager: true, ...extra });
const MIMIC = { portal_user_id: 'u-1', staff_email: 'staff@example.com' };

// ---------------------------------------------------------------- truth table
t('homeowner on own lot -> pay', () => {
  const a = paymentAccess({ user: owner('homeowner'), mimic: null, scoped: ownScope(LOT_A), propertyId: LOT_A });
  assert.strictEqual(a.mode, 'pay'); assert.strictEqual(a.propertyId, LOT_A);
});
t('homeowner, single lot, no property id -> pay that lot', () => {
  assert.strictEqual(paymentAccess({ user: owner('homeowner'), scoped: ownScope(LOT_A) }).propertyId, LOT_A);
});
t('board member who owns the lot pays it; another lot is not theirs', () => {
  const mine = paymentAccess({ user: owner('board_member'), mimic: null, scoped: ownScope(LOT_A), propertyId: LOT_A });
  assert.strictEqual(mine.mode, 'pay'); assert.strictEqual(mine.propertyId, LOT_A);
  const other = paymentAccess({ user: owner('board_member'), mimic: null, scoped: ownScope(LOT_A), propertyId: LOT_B });
  assert.strictEqual(other.mode, 'none'); assert.strictEqual(other.reason, 'property_not_yours');
  assert.strictEqual(other.message, "This property isn't on your account.");
});
t('board member with no linked lot -> none / no_property', () => {
  const a = paymentAccess({ user: owner('board_member'), scoped: ownScope() });
  assert.strictEqual(a.mode, 'none'); assert.strictEqual(a.reason, 'no_property');
});
t('owner of two lots without a choice -> none / property_required', () => {
  const a = paymentAccess({ user: owner('homeowner'), scoped: ownScope(LOT_A, LOT_B) });
  assert.strictEqual(a.mode, 'none'); assert.strictEqual(a.reason, 'property_required');
  assert.strictEqual(a.message, 'Choose which property to pay.');
});
t('renter -> none with the owner-only message', () => {
  const a = paymentAccess({ user: owner('renter'), scoped: ownScope(LOT_A), propertyId: LOT_A });
  assert.strictEqual(a.mode, 'none'); assert.strictEqual(a.reason, 'role_cannot_pay');
  assert.strictEqual(a.message, 'Online payment is available to the property owner. If you own this property, please contact our office.');
});
t('staff/admin role on the owner path -> none (cannot pay)', () => {
  for (const role of ['staff', 'admin']) assert.strictEqual(paymentAccess({ user: owner(role), scoped: ownScope(LOT_A), propertyId: LOT_A }).mode, 'none', role);
});
t('manager with a lot in scope -> preview of that lot, never pay', () => {
  const a = paymentAccess({ user: owner('manager'), mimic: null, scoped: mgrScope(LOT_A), propertyId: LOT_A });
  assert.strictEqual(a.mode, 'preview'); assert.strictEqual(a.propertyId, LOT_A); assert.strictEqual(a.message, PREVIEW_NOTICE);
});
t('manager without a lot selected -> none / property_required', () => {
  assert.strictEqual(paymentAccess({ user: owner('manager'), scoped: mgrScope(null) }).reason, 'property_required');
});
t('manager, lot outside scope -> none / property_not_yours', () => {
  const a = paymentAccess({ user: owner('manager'), scoped: mgrScope(null, { error: 'property_outside_manager_scope' }), propertyId: LOT_B });
  assert.strictEqual(a.mode, 'none'); assert.strictEqual(a.reason, 'property_not_yours');
});
t('manager, asked lot differs from the scoped lot -> none', () => {
  assert.strictEqual(paymentAccess({ user: owner('manager'), scoped: mgrScope(LOT_A), propertyId: LOT_B }).mode, 'none');
});
t('mimic of a homeowner on their lot -> preview, never pay', () => {
  const a = paymentAccess({ user: owner('homeowner'), mimic: MIMIC, scoped: ownScope(LOT_A), propertyId: LOT_A });
  assert.strictEqual(a.mode, 'preview'); assert.strictEqual(a.reason, 'staff_view_cannot_pay'); assert.strictEqual(a.propertyId, LOT_A);
});
t('mimic of a board member on a lot they do not own -> none', () => {
  assert.strictEqual(paymentAccess({ user: owner('board_member'), mimic: MIMIC, scoped: ownScope(LOT_A), propertyId: LOT_B }).mode, 'none');
});
t('mimic of a renter -> none', () => {
  assert.strictEqual(paymentAccess({ user: owner('renter'), mimic: MIMIC, scoped: ownScope(LOT_A), propertyId: LOT_A }).mode, 'none');
});
t('not signed in -> none / Please sign in again.', () => {
  const a = paymentAccess({ user: null });
  assert.strictEqual(a.mode, 'none'); assert.strictEqual(a.message, 'Please sign in again.'); assert.strictEqual(a.status, 401);
});
t('the legacy charge gate still refuses every non-pay session', () => {
  assert.strictEqual(authorizeHomeownerPayment({ user: owner('homeowner'), mimic: MIMIC, scoped: ownScope(LOT_A) }).error, 'staff_view_cannot_pay');
  assert.strictEqual(authorizeHomeownerPayment({ user: owner('manager'), mimic: null, scoped: mgrScope(LOT_A) }).error, 'role_cannot_pay');
  assert.strictEqual(authorizeHomeownerPayment({ user: owner('board_member'), mimic: null, scoped: ownScope(LOT_A), requestedPropertyId: LOT_A }).ok, true);
});

// ---------------------------------------------------------------- button labels
t('button: pay -> Make a Payment, preview -> Preview payment page, none -> no button', () => {
  assert.strictEqual(paymentButtonLabel({ mode: 'pay' }), 'Make a Payment');
  assert.strictEqual(paymentButtonLabel({ mode: 'preview' }), 'Preview payment page');
  assert.strictEqual(paymentButtonLabel({ mode: 'none' }), null);
  const c = accessForClient(paymentAccess({ user: owner('manager'), scoped: mgrScope(LOT_A), propertyId: LOT_A }));
  assert.deepStrictEqual(Object.keys(c).sort(), ['button_label', 'message', 'mode', 'reason']);
});

// ---------------------------------------------------------------- friendly messages
t('friendly messages for every listed code; generic otherwise', () => {
  const NOT_YET = "Online payment isn't available for your association yet. You can pay by check using the coupon on your statement.";
  assert.strictEqual(friendlyPaymentMessage('staff_view_cannot_pay'), PREVIEW_NOTICE);
  assert.strictEqual(friendlyPaymentMessage('no_property'), "We couldn't find a property on your account. Please contact our office.");
  assert.strictEqual(friendlyPaymentMessage('community_not_taking_payments'), NOT_YET);
  assert.strictEqual(friendlyPaymentMessage('online_payments_not_enabled', 'Please contact management to pay.'), NOT_YET);
  assert.strictEqual(friendlyPaymentMessage('nothing_due', 'Account balance is zero.'), 'Account balance is zero.');
  assert.strictEqual(friendlyPaymentMessage('publishable_key_not_configured', 'Online card and bank payment is not set up on this server yet.'), GENERIC_MESSAGE);
  assert.strictEqual(friendlyPaymentMessage('something_new'), GENERIC_MESSAGE);
  assert.strictEqual(friendlyPaymentMessage(undefined), GENERIC_MESSAGE);
  // In-flow (quote / confirm) hints are already homeowner words.
  assert.strictEqual(friendlyPaymentMessage('amount_exceeds_balance', 'You can pay up to $10.00.', { allowHint: true }), 'You can pay up to $10.00.');
  // No message ever contains an underscore code or a phone number.
  for (const m of Object.values(HC.MESSAGES).concat([GENERIC_MESSAGE])) { assert.ok(!/[a-z]+_[a-z]+/.test(m), m); assert.ok(!/\d{3}\D?\d{4}/.test(m), m); }
});

// ---------------------------------------------------------------- route wiring
const portal = src('api/portal.js');
const block = (route) => { const i = portal.indexOf(`router.post('${route}'`); assert.ok(i > 0, route); return portal.slice(i, portal.indexOf('\nrouter.', i + 10)); };
t('/pay/setup is the only route that admits a preview, and withholds the publishable key', () => {
  const setup = block('/pay/setup');
  assert.ok(/authorizeIntentPayment\(req, res, \{ allowPreview: true \}\)/.test(setup));
  assert.ok(/if \(a\.preview\)/.test(setup) && /publishable_key: _pk/.test(setup) && /preview: true/.test(setup));
  // The preview answers before anything else runs; setupAssessmentPayment itself only reads.
  assert.ok(!/\.insert\(|\.update\(|\.upsert\(|paymentIntents/.test(setup));
});
t('/pay/quote and /pay/confirm refuse a preview session (no allowPreview)', () => {
  for (const r of ['/pay/quote', '/pay/confirm']) {
    const b = block(r);
    assert.ok(/authorizeIntentPayment\(req, res\);/.test(b), r);
    assert.ok(!/allowPreview/.test(b), r);
  }
  const fn = portal.slice(portal.indexOf('async function authorizeIntentPayment'), portal.indexOf('const intentDeps'));
  assert.ok(/allowPreview = false/.test(fn));
  assert.ok(/access\.mode === 'preview' && !allowPreview\) return refuse\(403, 'preview_only'\)/.test(fn));
  assert.ok(/access\.mode === 'none'\) return refuse/.test(fn));
  assert.ok(/HC\.paymentAccess\(/.test(fn));
});
t('setupAssessmentPayment writes nothing and creates no Stripe object', () => {
  const ai = src('lib/payments/assessment_intent.js');
  const i = ai.indexOf('async function setupAssessmentPayment');
  const body = ai.slice(i, ai.indexOf('\n}\n', i));
  assert.ok(!/\.insert\(|\.update\(|\.upsert\(|\.delete\(|\.rpc\(|paymentIntents|\.create\(/.test(body));
});
t('the button payloads use the same check (/me, /balance, /account)', () => {
  assert.ok(/payment_access: await paymentAccessForLot\(user, mimic, prop\.id\)/.test(portal));
  assert.ok(/payment_access: await paymentAccessForLot\(roleCheck\.user, roleCheck\.mimic, prop\.id\)/.test(portal));
  assert.ok(/payAccess: paymentAccessForLot \? await paymentAccessForLot\(s\.user, s\.mimic, prop\.id\)/.test(src('api/portal_account.js')));
  assert.ok(/HC\.paymentAccess\(\{ user, mimic, scoped, propertyId \}\)/.test(portal));
});
t('Pay page: preview mode never starts Stripe and never shows a code', () => {
  const html = src('public/portal-pay.html');
  assert.ok(/previewMode = setup\.preview === true/.test(html));
  assert.ok(/if \(previewMode\) return;\s+\/\/ preview/.test(html));
  assert.ok(/if \(!previewMode\) \{\s+\$\('btnReview'\)\.addEventListener/.test(html));
  assert.ok(!/r\.j\.hint \|\| r\.j\.error/.test(html) && !/fail\(r\.j\.hint \|\| r\.j\.detail \|\| r\.j\.error\)/.test(html));
  assert.ok(/setAttribute\('data-code'/.test(html));
});
t('My Account: none shows the message, preview shows the preview label', () => {
  const html = src('public/portal-account.html');
  assert.ok(/acc\.mode === 'none'/.test(html) && /acc\.button_label \|\| 'Preview payment page'/.test(html));
  assert.ok(/data-code="' \+ esc\(acc\.reason/.test(html));
});

console.log(failed ? `\n${failed} FAILED` : '\nall portal pay access checks passed');
process.exitCode = failed ? 1 : 0;
