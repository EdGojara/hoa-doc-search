// Refund execution is the owner's (Ed 2026-12-03): a refund moves money out.
// POST /api/payments/:id/refund uses the same owner check as the fee schedule
// save (requireOwner, api/_require_admin.js). Staff and AI teammates may prepare
// and recommend a refund on their objective, never execute it. The owner's live
// $1 verification refunds itself from the webhook (payment_store), not this route.
'use strict';
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://127.0.0.1:9';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'test-key';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8').split(String.fromCharCode(13)).join('');
let failed = 0;
const results = [];
const t = (name, fn) => results.push(Promise.resolve().then(fn).then(() => console.log('PASS  ' + name), (e) => { failed++; console.log('FAIL  ' + name + '\n    ' + (e && e.stack || e)); }));

const src = read('api/payments.js');
const i = src.indexOf("router.post('/:id/refund'");
const block = src.slice(i, src.indexOf('\n});', i));

t('route: the owner check runs first, before the payment is read or anything is refunded', () => {
  const owner = block.indexOf("require('./_require_admin').requireOwner(req, res)");
  assert.ok(owner > 0, 'requireOwner on the refund route');
  assert.ok(/if \(!actor\) return;/.test(block));
  assert.ok(owner < block.indexOf(".from('payments')") && owner < block.indexOf('refundPaymentRow('));
  assert.ok(!/getAuthedUser\(req\)/.test(block), 'no softer staff lookup on the refund route');
});
t('same owner check as the fee schedule save', () => {
  const pa = read('api/portal_admin.js');
  const j = pa.indexOf("router.post('/community/:communityId/payment-fees'");
  assert.ok(j > 0 && pa.slice(j, j + 400).includes("const owner = await requireOwner(req, res);"));
});
t('owner identity: only the owner; staff, other admins and teammates are refused', () => {
  const { isOwnerIdentity, OWNER_EMAIL } = require('../api/_require_admin');
  assert.strictEqual(isOwnerIdentity({ role: 'admin', email: OWNER_EMAIL, user: { email: OWNER_EMAIL } }), true);
  for (const u of [null, { role: 'staff', email: OWNER_EMAIL, user: { email: OWNER_EMAIL } },
    { role: 'admin', email: 'kat@bedrocktx.com', user: { email: 'kat@bedrocktx.com' } },
    { role: 'admin', email: OWNER_EMAIL, user: { email: 'someone@bedrocktx.com' } }]) assert.strictEqual(isOwnerIdentity(u), false, JSON.stringify(u));
});
t('live $1 verification refund does not go through the route (webhook path, still automatic)', () => {
  const ps = read('lib/payments/payment_store.js');
  assert.ok(ps.includes('async refundLiveVerification({ group })') && ps.includes("idempotencyKey: `live-verify-refund-${group}`"));
  assert.ok(read('lib/payments/payment_lifecycle.js').includes('refundLiveVerification'));
});
t('the refund route stays behind the staff gate (never on the public allowlist)', () => {
  const s = read('server.js');
  const a = s.indexOf('const _STAFF_GATE_PUBLIC = ['); const b = s.indexOf('];', a);
  // eslint-disable-next-line no-eval
  const pats = [...s.slice(a, b).matchAll(/^\s*(\/\^.*?\/[a-z]*)\s*,/gm)].map((m) => eval(m[1]));
  assert.ok(!pats.some((r) => r.test('/api/payments/00000000-0000-0000-0000-000000000000/refund')));
});
t('Kat\'s payment-problem objective recommends; a refund stays Ed\'s decision', () => {
  assert.ok(read('lib/payments/payment_exceptions.js').includes('a refund is Ed\'s decision'));
});
t('live: a caller without the owner sign-in gets 403 owner_only and nothing is read', async () => {
  const { router } = require('../api/payments');
  const app = express(); app.use('/api/payments', router);
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, r));
  const port = server.address().port;
  const post = (headers) => new Promise((resolve, reject) => {
    const req = http.request({ port, method: 'POST', path: '/api/payments/abc/refund', headers: { 'Content-Type': 'application/json', ...headers } }, (res) => {
      let body = ''; res.on('data', (c) => { body += c; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body || '{}') }));
    });
    req.on('error', reject); req.end(JSON.stringify({ refund_reason: 'our_error', note: 'x' }));
  });
  try {
    for (const h of [{}, { Authorization: 'Bearer not-a-real-token' }]) {
      const r = await post(h);
      assert.strictEqual(r.status, 403); assert.strictEqual(r.body.error, 'owner_only');
    }
  } finally { server.close(); }
});

Promise.all(results).then(() => {
  if (failed) { console.log(`\n${failed} refund owner-only check(s) failed`); process.exit(1); }
  console.log('\nall refund owner-only checks passed');
  process.exit(0);
});
