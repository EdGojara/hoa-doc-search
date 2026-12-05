// =============================================================================
// tests/test_former_owner_portal_access.js  (Ed 2026-12-01)
// -----------------------------------------------------------------------------
// A portal grant is history, not ownership. When a sale is COMPLETED the seller
// loses the sold lot on every owner portal route (property, balance, ledger,
// compliance, documents, ARC, meetings, calendar, autopay, pay, messages, the
// messaging API and Claire), even with a live session cookie and even before
// the grant row is revoked. The buyer is unaffected. A PENDING closing changes
// nothing. A multi-lot owner keeps the lots they still own. A revoked portal
// user is refused everywhere, messages included. A forged property_id never
// reaches someone else's lot. Renters keep their residency path. The manual
// revoke endpoint still works. The source revoke (after a completed transfer)
// revokes only the seller's grant on the sold lot, with a system revoked_by and
// a portal_audit_log 'property_revoked' row.
//
// Synthetic data only, in-memory database. No network, no credentials.
// Run: node tests/test_former_owner_portal_access.js   (wired into npm test)
// =============================================================================
'use strict';
process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_KEY = 'test-key-not-a-secret';
process.env.PORTAL_COOKIE_SECRET = 'test-portal-cookie-secret-synthetic';
const assert = require('assert');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');

// ---------------------------------------------------------------- synthetic data
const C1 = 'comm-test-open';
const P_SOLD = 'prop-sold-0001', P_KEEP = 'prop-keep-0002', P_PEND = 'prop-pend-0003', P_RENT = 'prop-rent-0004', P_REV = 'prop-revk-0005';
const ADDR = { [P_SOLD]: '100 Soldmarker Lane', [P_KEEP]: '200 Keptmarker Lane', [P_PEND]: '300 Pendmarker Lane', [P_RENT]: '400 Rentmarker Lane', [P_REV]: '500 Revkmarker Lane' };
const U_SELLER = 'pu-seller', U_BUYER = 'pu-buyer', U_PEND = 'pu-pending-seller', U_REV = 'pu-revoked', U_RENT = 'pu-renter';
const PR_DONE = 'proposal-completed', PR_PEND = 'proposal-pending';

const db = {
  communities: [{ id: C1, name: 'Test Open Association', slug: 'test-open', hoa_legal_name: 'Test Open HOA', portal_active: true, is_demo: false, portal_module_config: {} }],
  properties: Object.keys(ADDR).map((id) => ({ id, street_address: ADDR[id], lot_number: id.slice(-1), vantaca_account_id: 'acct-' + id.slice(-4), community_id: C1 })),
  contacts: [{ id: 'c-seller', full_name: 'Sam Seller' }, { id: 'c-buyer', full_name: 'Bea Buyer' }, { id: 'c-pend', full_name: 'Pat Pending' }, { id: 'c-rev', full_name: 'Rae Revoked' }, { id: 'c-rent', full_name: 'Ren Renter' }],
  ownership_tenures: [
    { id: 't-sold-old', property_id: P_SOLD, kind: 'owner', start_date: '2020-01-01', end_date: '2026-11-29', community_id: C1 },
    { id: 't-sold-new', property_id: P_SOLD, kind: 'owner', start_date: '2026-11-30', end_date: null, community_id: C1 },
    { id: 't-keep', property_id: P_KEEP, kind: 'owner', start_date: '2019-01-01', end_date: null, community_id: C1 },
    { id: 't-pend', property_id: P_PEND, kind: 'owner', start_date: '2018-01-01', end_date: null, community_id: C1 },
    { id: 't-rev', property_id: P_REV, kind: 'owner', start_date: '2018-01-01', end_date: null, community_id: C1 },
  ],
  property_ownerships: [
    { id: 'o1', property_id: P_SOLD, contact_id: 'c-seller', tenure_id: 't-sold-old', start_date: '2020-01-01', end_date: '2026-11-29' },
    { id: 'o2', property_id: P_SOLD, contact_id: 'c-buyer', tenure_id: 't-sold-new', start_date: '2026-11-30', end_date: null },
    { id: 'o3', property_id: P_KEEP, contact_id: 'c-seller', tenure_id: 't-keep', start_date: '2019-01-01', end_date: null },
    { id: 'o4', property_id: P_PEND, contact_id: 'c-pend', tenure_id: 't-pend', start_date: '2018-01-01', end_date: null },
    { id: 'o5', property_id: P_REV, contact_id: 'c-rev', tenure_id: 't-rev', start_date: '2018-01-01', end_date: null },
  ],
  property_residencies: [{ id: 'r-rent', property_id: P_RENT, contact_id: 'c-rent', residency_type: 'renter', start_date: '2025-01-01', end_date: null, lease_end_date: null }],
  portal_users: [
    { id: U_SELLER, email: 'seller@example.test', full_name: 'Sam Seller', role: 'homeowner', status: 'active', contact_id: 'c-seller', management_company_id: '00000000-0000-0000-0000-000000000001' },
    { id: U_BUYER, email: 'buyer@example.test', full_name: 'Bea Buyer', role: 'homeowner', status: 'active', contact_id: 'c-buyer', management_company_id: '00000000-0000-0000-0000-000000000001' },
    { id: U_PEND, email: 'pending@example.test', full_name: 'Pat Pending', role: 'homeowner', status: 'active', contact_id: 'c-pend', management_company_id: '00000000-0000-0000-0000-000000000001' },
    { id: U_REV, email: 'revoked@example.test', full_name: 'Rae Revoked', role: 'homeowner', status: 'revoked', contact_id: 'c-rev', management_company_id: '00000000-0000-0000-0000-000000000001' },
    { id: U_RENT, email: 'renter@example.test', full_name: 'Ren Renter', role: 'renter', status: 'active', contact_id: 'c-rent', management_company_id: '00000000-0000-0000-0000-000000000001' },
  ],
  // Every grant unrevoked: the request-time check must hold on its own.
  portal_user_properties: [
    { portal_user_id: U_SELLER, property_id: P_SOLD, granted_at: '2025-01-01T00:00:00Z', revoked_at: null, revoked_by: null },
    { portal_user_id: U_SELLER, property_id: P_KEEP, granted_at: '2025-01-02T00:00:00Z', revoked_at: null, revoked_by: null },
    { portal_user_id: U_BUYER, property_id: P_SOLD, granted_at: '2026-11-30T00:00:00Z', revoked_at: null, revoked_by: null },
    { portal_user_id: U_PEND, property_id: P_PEND, granted_at: '2025-01-01T00:00:00Z', revoked_at: null, revoked_by: null },
    { portal_user_id: U_REV, property_id: P_REV, granted_at: '2025-01-01T00:00:00Z', revoked_at: null, revoked_by: null },
  ],
  portal_user_residencies: [{ portal_user_id: U_RENT, residency_id: 'r-rent', revoked_at: null }],
  ownership_change_proposals: [
    { id: PR_DONE, status: 'approved', property_id: P_SOLD, seller_tenure_id: 't-sold-old', buyer_tenure_id: 't-sold-new', community_id: C1 },
    { id: PR_PEND, status: 'pending', property_id: P_PEND, seller_tenure_id: null, buyer_tenure_id: null, community_id: C1 },
  ],
  // Each lot's conversation belongs to its homeowner of record; the sold lot also keeps the SELLER's conversation
  // from before the sale (Ed 2026-12-04: a prior owner's correspondence never shows to the buyer).
  homeowner_threads: [
    ...Object.keys(ADDR).map((pid) => ({ id: 'thread-' + pid, property_id: pid, primary_contact_id: { [P_SOLD]: 'c-buyer', [P_KEEP]: 'c-seller', [P_PEND]: 'c-pend', [P_RENT]: 'c-rent', [P_REV]: 'c-rev' }[pid], community_id: C1, subject: 'Thread on ' + ADDR[pid], next_action_status: 'open', last_message_at: '2026-11-01T00:00:00Z', created_at: '2026-11-01T00:00:00Z' })),
    { id: 'thread-seller-era', property_id: P_SOLD, primary_contact_id: 'c-seller', community_id: C1, subject: 'Sellerprivate payoff question', next_action_status: 'open', last_message_at: '2026-10-01T00:00:00Z', created_at: '2026-10-01T00:00:00Z' },
  ],
  messages: [],
  portal_audit_log: [],
  portal_magic_links: [],
};

// ---------------------------------------------------------------- in-memory PostgREST
const FK_TABLE = { property_id: 'properties', community_id: 'communities', tenure_id: 'ownership_tenures', residency_id: 'property_residencies', contact_id: 'contacts' };
function embeds(sel) {
  const out = []; const re = /(\w+)(?:!\w+)?\s*:\s*(\w+)(?:!\w+)?\s*\(/g; let m;
  while ((m = re.exec(sel))) {
    let depth = 1, i = re.lastIndex;
    for (; i < sel.length && depth; i++) { if (sel[i] === '(') depth++; else if (sel[i] === ')') depth--; }
    out.push({ alias: m[1], fk: m[2], inner: sel.slice(re.lastIndex, i - 1) });
    re.lastIndex = i;
  }
  return out;
}
function attach(row, sel) {
  if (!sel || !row) return row;
  const r = { ...row };
  for (const e of embeds(sel)) {
    const t = FK_TABLE[e.fk]; if (!t) continue;
    const hit = (db[t] || []).find((x) => x.id === row[e.fk]) || null;
    r[e.alias] = hit ? attach(hit, e.inner) : null;
  }
  return r;
}
function from(table) {
  const st = { op: 'select', filters: [], sel: '*', payload: null, one: null, ord: null, lim: null, returning: false };
  const val = (r, c) => r[c];
  const run = () => {
    db[table] = db[table] || [];
    const match = (r) => st.filters.every((f) => f(r));
    if (st.op === 'insert' || st.op === 'upsert') {
      const rows = (Array.isArray(st.payload) ? st.payload : [st.payload]).map((p) => ({ id: p.id || crypto.randomUUID(), created_at: new Date().toISOString(), ...p }));
      db[table].push(...rows);
      return finish(rows);
    }
    if (st.op === 'update') { const hit = db[table].filter(match); for (const r of hit) Object.assign(r, st.payload); return finish(hit); }
    if (st.op === 'delete') { const hit = db[table].filter(match); db[table] = db[table].filter((r) => !match(r)); return finish(hit); }
    let rows = db[table].filter(match);
    if (st.ord) rows = rows.slice().sort((a, b) => (String(a[st.ord.c]) < String(b[st.ord.c]) ? -1 : 1) * (st.ord.asc ? 1 : -1));
    if (st.lim != null) rows = rows.slice(0, st.lim);
    return finish(rows);
  };
  const finish = (rows) => {
    const shaped = rows.map((r) => attach(r, st.sel));
    if (st.one === 'single') return Promise.resolve(shaped.length === 1 ? { data: shaped[0], error: null } : { data: null, error: { message: 'not single', code: 'PGRST116' } });
    if (st.one === 'maybe') return Promise.resolve({ data: shaped[0] || null, error: null });
    return Promise.resolve({ data: shaped, error: null, count: shaped.length });
  };
  const q = new Proxy({}, {
    get(_, k) {
      if (k === 'then') return (ok, bad) => run().then(ok, bad);
      if (k === 'catch') return (bad) => run().catch(bad);
      if (k === 'select') return (s) => { if (st.op === 'select') st.sel = s || '*'; else st.sel = s || '*'; return q; };
      if (k === 'eq') return (c, v) => { st.filters.push((r) => String(val(r, c)) === String(v)); return q; };
      if (k === 'neq') return (c, v) => { st.filters.push((r) => String(val(r, c)) !== String(v)); return q; };
      if (k === 'is') return (c, v) => { st.filters.push((r) => (v === null ? val(r, c) == null : val(r, c) === v)); return q; };
      if (k === 'in') return (c, vs) => { const s = new Set((vs || []).map(String)); st.filters.push((r) => s.has(String(val(r, c)))); return q; };
      if (k === 'insert') return (p) => { st.op = 'insert'; st.payload = p; return q; };
      if (k === 'upsert') return (p) => { st.op = 'upsert'; st.payload = p; return q; };
      if (k === 'update') return (p) => { st.op = 'update'; st.payload = p; return q; };
      if (k === 'delete') return () => { st.op = 'delete'; return q; };
      if (k === 'order') return (c, o) => { st.ord = { c, asc: !o || o.ascending !== false }; return q; };
      if (k === 'limit') return (n) => { st.lim = n; return q; };
      if (k === 'range') return (a, b) => { st.lim = b - a + 1; return q; };
      if (k === 'single') return () => { st.one = 'single'; return run(); };
      if (k === 'maybeSingle') return () => { st.one = 'maybe'; return run(); };
      return () => q; // gte/lte/or/not/ilike/...: no-op filter
    },
  });
  return q;
}
const fake = { from, rpc: async () => ({ data: null, error: null }), storage: { from: () => ({ createSignedUrl: async () => ({ data: null, error: null }), upload: async () => ({ data: null, error: null }) }) }, auth: { getUser: async () => ({ data: { user: null }, error: { message: 'no' } }) } };
const sbPath = require.resolve('@supabase/supabase-js');
require.cache[sbPath] = { id: sbPath, filename: sbPath, loaded: true, exports: { createClient: () => fake } };
const emailPath = require.resolve(path.join(__dirname, '..', 'lib/notifications/email.js'));
require.cache[emailPath] = { id: emailPath, filename: emailPath, loaded: true, exports: { sendEmail: async () => ({ ok: true }), isConfigured: () => true } };

const express = require('express');
const OA = require('../lib/portal/owner_access');
const portal = require('../api/portal');
const messaging = require('../api/messaging');
const { router: portalAdmin } = require('../api/portal_admin');
const claireScope = require('../lib/claire/scope');

function cookieFor(uid) {
  const ts = Date.now().toString();
  const sig = crypto.createHmac('sha256', process.env.PORTAL_COOKIE_SECRET).update(`${uid}.${ts}`).digest('hex');
  return `TRUSTED_PORTAL=${encodeURIComponent(`${uid}.${ts}.${sig}`)}`;
}

let failures = 0;
async function check(name, fn) {
  try { await fn(); console.log(`  PASS  ${name}`); }
  catch (e) { failures += 1; console.log(`  FAIL  ${name}\n        ${e.message}`); }
}

(async () => {
  const app = express();
  app.use('/api/portal', portal.router);
  app.use('/api/messaging', messaging.router || messaging);
  app.use('/api/portal-admin', portalAdmin);
  const server = app.listen(0); const port = server.address().port;
  const call = async (uid, method, url, body) => {
    const r = await fetch(`http://127.0.0.1:${port}${url}`, { method, headers: { cookie: uid ? cookieFor(uid) : '', 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    return { status: r.status, text };
  };
  const has = (r, pid) => r.text.includes(pid) || r.text.includes(ADDR[pid]);
  const claireFor = async (uid) => claireScope.resolveVisitor({ headers: { cookie: cookieFor(uid) }, cookies: {}, query: {}, get: () => '' });

  // Every exposed owner GET route, with the sold lot forged as property_id.
  const GETS = ['/me', '/property', '/balance', '/transactions', '/compliance', '/documents', '/arc', '/meetings', '/community-calendar', '/autopay', '/messages'];

  try {
    console.log('\nFormer-owner portal access\n');

    console.log('Shared check (lib/portal/owner_access.js)');
    await check('completed sale: seller is no longer authorized for the sold lot, keeps the other lot', async () => {
      const ok = await OA.authorizedPropertyIds(fake, { id: U_SELLER }, [P_SOLD, P_KEEP]);
      assert.deepStrictEqual([...ok].sort(), [P_KEEP]);
    });
    await check('completed sale: buyer is authorized', async () => {
      assert.strictEqual(await OA.isAuthorizedForProperty(fake, { id: U_BUYER }, P_SOLD), true);
    });
    await check('pending sale: seller is still authorized', async () => {
      assert.strictEqual(await OA.isAuthorizedForProperty(fake, { id: U_PEND }, P_PEND), true);
    });
    await check('revoked portal user: no lot, even one they own', async () => {
      assert.strictEqual(await OA.isAuthorizedForProperty(fake, { id: U_REV }, P_REV), false);
      assert.deepStrictEqual(await OA.portalPropertyIds(fake, { id: U_REV }), []);
    });
    await check('no contact on the portal user: no owner access', async () => {
      assert.strictEqual((await OA.authorizedPropertyIds(fake, { id: 'x', role: 'homeowner', status: 'active', contact_id: null }, [P_KEEP])).size, 0);
    });
    await check('renter path passes through unchanged', async () => {
      assert.strictEqual(await OA.isAuthorizedForProperty(fake, { id: U_RENT }, P_RENT), true);
    });

    console.log('\nCompleted sale, grant still unrevoked: request-time refusal on every route');
    for (const route of GETS) {
      await check(`seller GET ${route}?property_id=<sold lot> never serves the sold lot`, async () => {
        const r = await call(U_SELLER, 'GET', `/api/portal${route}?property_id=${P_SOLD}`);
        assert.ok(!has(r, P_SOLD), `${route} served the sold lot (status ${r.status})`);
        assert.notStrictEqual(r.status, 500, `${route} errored: ${r.text.slice(0, 160)}`);
      });
    }
    await check('seller GET /messages/<sold-lot thread> is refused', async () => {
      const r = await call(U_SELLER, 'GET', `/api/portal/messages/thread-${P_SOLD}`);
      assert.ok(r.status === 403 || r.status === 404, `status ${r.status}`); assert.ok(!has(r, P_SOLD));
    });
    await check('seller POST /messages on the sold lot is refused', async () => {
      const r = await call(U_SELLER, 'POST', '/api/portal/messages', { property_id: P_SOLD, subject: 'x', body_text: 'y' });
      assert.strictEqual(r.status, 403, r.text);
    });
    await check('seller POST /messages/<sold-lot thread>/reply is refused', async () => {
      const r = await call(U_SELLER, 'POST', `/api/portal/messages/thread-${P_SOLD}/reply`, { body_text: 'y' });
      assert.ok(r.status === 403 || r.status === 404, `status ${r.status}`);
    });
    await check('seller POST /pay/checkout for the sold lot is refused', async () => {
      const r = await call(U_SELLER, 'POST', '/api/portal/pay/checkout', { property_id: P_SOLD, payment_method: 'ach' });
      assert.ok(r.status >= 400 && r.status < 500, `status ${r.status}: ${r.text.slice(0, 160)}`); assert.ok(!r.text.includes('checkout_url'));
    });
    await check('seller messaging API /portal/threads omits the sold lot', async () => {
      const r = await call(U_SELLER, 'GET', '/api/messaging/portal/threads');
      assert.strictEqual(r.status, 200); assert.ok(!has(r, P_SOLD)); assert.ok(has(r, P_KEEP), 'kept lot threads still listed');
    });
    await check('seller messaging API /portal/properties/<sold lot>/threads is refused', async () => {
      const r = await call(U_SELLER, 'GET', `/api/messaging/portal/properties/${P_SOLD}/threads`);
      assert.strictEqual(r.status, 403); assert.ok(!has(r, P_SOLD));
    });
    await check('seller Claire visit: sold lot not in scope, cannot be picked', async () => {
      const v = await claireFor(U_SELLER);
      assert.ok(v && v.role === 'homeowner');
      assert.deepStrictEqual(v.properties.map((p) => p.id), [P_KEEP]);
      assert.strictEqual(claireScope.resolveVisitProperty(v, { propertyId: P_SOLD }), null);
    });

    console.log('\nBuyer unaffected (positive control on the same routes)');
    await check('buyer /me, /property and /messages show the bought lot', async () => {
      for (const route of ['/me', '/property', '/messages']) {
        const r = await call(U_BUYER, 'GET', `/api/portal${route}`);
        assert.ok(has(r, P_SOLD), `${route} did not show the buyer's lot (status ${r.status}: ${r.text.slice(0, 160)})`);
      }
    });
    await check('buyer never sees the seller conversation about the lot they bought (list, detail, reply, messaging API)', async () => {
      const list = await call(U_BUYER, 'GET', '/api/portal/messages');
      assert.strictEqual(list.status, 200);
      assert.ok(list.text.includes('thread-' + P_SOLD), 'the buyer own conversation is listed');
      assert.ok(!list.text.includes('Sellerprivate') && !list.text.includes('thread-seller-era'), list.text.slice(0, 300));
      const det = await call(U_BUYER, 'GET', '/api/portal/messages/thread-seller-era');
      assert.strictEqual(det.status, 404, det.text.slice(0, 160));
      const rep = await call(U_BUYER, 'POST', '/api/portal/messages/thread-seller-era/reply', { body_text: 'hello' });
      assert.strictEqual(rep.status, 404, rep.text.slice(0, 160));
      for (const route of ['/api/messaging/portal/threads', `/api/messaging/portal/properties/${P_SOLD}/threads`]) {
        const r = await call(U_BUYER, 'GET', route);
        assert.strictEqual(r.status, 200); assert.ok(!r.text.includes('Sellerprivate'), `${route}: ${r.text.slice(0, 200)}`);
      }
    });
    await check('buyer messaging API and Claire see the lot', async () => {
      const r = await call(U_BUYER, 'GET', `/api/messaging/portal/properties/${P_SOLD}/threads`);
      assert.strictEqual(r.status, 200); assert.ok(has(r, P_SOLD));
      const v = await claireFor(U_BUYER);
      assert.deepStrictEqual(v.properties.map((p) => p.id), [P_SOLD]);
    });

    console.log('\nMulti-property owner keeps the lots still owned');
    await check('seller /me lists only the kept lot; /property?property_id=<kept> serves it', async () => {
      const me = await call(U_SELLER, 'GET', '/api/portal/me');
      assert.ok(has(me, P_KEEP) && !has(me, P_SOLD), me.text.slice(0, 200));
      const pr = await call(U_SELLER, 'GET', `/api/portal/property?property_id=${P_KEEP}`);
      assert.ok(has(pr, P_KEEP), pr.text.slice(0, 200));
    });

    console.log('\nPending sale: no revocation, access unchanged');
    await check('source revoke skips a pending transfer', async () => {
      const r = await OA.revokeSellerGrantsForTransfer(fake, { proposalId: PR_PEND });
      assert.strictEqual(r.skipped, 'transfer_not_completed'); assert.strictEqual(r.revoked.length, 0);
      assert.ok(db.portal_user_properties.find((g) => g.portal_user_id === U_PEND).revoked_at == null);
    });
    await check('pending seller still sees their lot on /me, /property, messages and Claire', async () => {
      for (const route of ['/me', '/property', '/messages']) {
        const r = await call(U_PEND, 'GET', `/api/portal${route}`);
        assert.ok(has(r, P_PEND), `${route}: ${r.text.slice(0, 160)}`);
      }
      const v = await claireFor(U_PEND);
      assert.deepStrictEqual(v.properties.map((p) => p.id), [P_PEND]);
    });

    console.log('\nRevoked portal user with a live cookie');
    await check('every owner route refuses, messages included', async () => {
      for (const route of GETS) {
        const r = await call(U_REV, 'GET', `/api/portal${route}?property_id=${P_REV}`);
        assert.ok(!has(r, P_REV), `${route} served a revoked user (status ${r.status})`);
      }
      const m = await call(U_REV, 'GET', '/api/portal/messages');
      assert.ok(m.status === 401 || m.status === 403, `messages status ${m.status}`);
      const t1 = await call(U_REV, 'GET', '/api/messaging/portal/threads');
      assert.strictEqual(t1.status, 401);
      const t2 = await call(U_REV, 'GET', `/api/messaging/portal/properties/${P_REV}/threads`);
      assert.strictEqual(t2.status, 401);
      assert.strictEqual(await claireFor(U_REV), null);
    });

    console.log('\nDirect API calls with a forged property_id');
    await check("an owner cannot reach another owner's lot by property_id", async () => {
      for (const route of ['/property', '/balance', '/transactions', '/compliance', '/autopay']) {
        const r = await call(U_PEND, 'GET', `/api/portal${route}?property_id=${P_KEEP}`);
        assert.ok(!has(r, P_KEEP), `${route} served a forged lot`);
      }
      const m = await call(U_PEND, 'POST', '/api/portal/messages', { property_id: P_KEEP, subject: 'x', body_text: 'y' });
      assert.strictEqual(m.status, 403);
      const t = await call(U_PEND, 'GET', `/api/messaging/portal/properties/${P_KEEP}/threads`);
      assert.strictEqual(t.status, 403);
      const pay = await call(U_PEND, 'POST', '/api/portal/pay/checkout', { property_id: P_KEEP });
      assert.ok(pay.status >= 400 && pay.status < 500 && !pay.text.includes('checkout_url'), `pay status ${pay.status}`);
    });

    console.log('\nRenter path unchanged');
    await check('renter /me shows the current residency lot', async () => {
      const r = await call(U_RENT, 'GET', '/api/portal/me');
      assert.ok(has(r, P_RENT), r.text.slice(0, 200));
    });
    await check('renter is still refused owner-class data (/balance)', async () => {
      const r = await call(U_RENT, 'GET', '/api/portal/balance');
      assert.strictEqual(r.status, 403);
    });

    console.log('\nRevocation at the source (completed transfer)');
    await check("revokes only the seller's grant on the sold lot, with system revoked_by and an audit row", async () => {
      const r = await OA.revokeSellerGrantsForTransfer(fake, { proposalId: PR_DONE });
      assert.deepStrictEqual(r.revoked, [U_SELLER]);
      const g = db.portal_user_properties.find((x) => x.portal_user_id === U_SELLER && x.property_id === P_SOLD);
      assert.ok(g.revoked_at, 'grant revoked'); assert.strictEqual(g.revoked_by, `system:ownership-transfer ${PR_DONE}`);
      assert.ok(db.portal_user_properties.find((x) => x.portal_user_id === U_SELLER && x.property_id === P_KEEP).revoked_at == null, 'kept lot untouched');
      assert.ok(db.portal_user_properties.find((x) => x.portal_user_id === U_BUYER).revoked_at == null, 'buyer untouched');
      const a = db.portal_audit_log.filter((x) => x.action === 'property_revoked' && x.portal_user_id === U_SELLER && x.resource_id === P_SOLD);
      assert.strictEqual(a.length, 1); assert.strictEqual(a[0].performed_by, `system:ownership-transfer ${PR_DONE}`);
    });
    await check('is idempotent (a second run revokes nothing, writes no audit row)', async () => {
      const r = await OA.revokeSellerGrantsForTransfer(fake, { proposalId: PR_DONE });
      assert.strictEqual(r.revoked.length, 0);
      assert.strictEqual(db.portal_audit_log.filter((x) => x.action === 'property_revoked' && x.resource_id === P_SOLD).length, 1);
    });
    await check('a seller who is also on the buyer tenure keeps access', async () => {
      db.property_ownerships.push({ id: 'o6', property_id: P_KEEP, contact_id: 'c-seller', tenure_id: 't-keep', start_date: '2019-01-01', end_date: null });
      db.ownership_change_proposals.push({ id: 'proposal-resale-to-self', status: 'approved', property_id: P_KEEP, seller_tenure_id: 't-keep', buyer_tenure_id: 't-keep' });
      const r = await OA.revokeSellerGrantsForTransfer(fake, { proposalId: 'proposal-resale-to-self' });
      assert.deepStrictEqual(r.revoked, []); assert.deepStrictEqual(r.kept, [U_SELLER]);
    });
    await check('every approve_ownership_proposal call site revokes the seller right after the transfer', async () => {
      const root = path.join(__dirname, '..');
      for (const f of ['api/ownership_proposals.js', 'api/home_sales.js', 'lib/home_sales/transfer_package.js']) {
        const src = fs.readFileSync(path.join(root, f), 'utf8');
        const rpc = src.indexOf("rpc('approve_ownership_proposal'");
        const rev = src.indexOf('revokeAfterTransfer(', rpc);
        assert.ok(rpc > 0 && rev > rpc, `${f}: no revokeAfterTransfer after the transfer`);
      }
      const all = require('child_process').execFileSync('git', ['grep', '-l', "rpc('approve_ownership_proposal'", '--', 'api', 'lib', 'scripts'], { cwd: root, encoding: 'utf8' }).trim().split('\n').filter(Boolean).map((s) => s.replace(/\\/g, '/'));
      assert.deepStrictEqual(all.sort(), ['api/home_sales.js', 'api/ownership_proposals.js', 'lib/home_sales/transfer_package.js'], 'a new transfer call site must also revoke');
    });

    console.log('\nManual revoke endpoint still works');
    await check('POST /api/portal-admin/users/:id/revoke-property revokes, audits, and the user is refused at once', async () => {
      const before = await call(U_PEND, 'GET', '/api/portal/property');
      assert.ok(has(before, P_PEND));
      const r = await fetch(`http://127.0.0.1:${port}/api/portal-admin/users/${U_PEND}/revoke-property`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ property_id: P_PEND, revoked_by: 'staff-test' }) });
      assert.strictEqual(r.status, 200);
      const g = db.portal_user_properties.find((x) => x.portal_user_id === U_PEND);
      assert.ok(g.revoked_at); assert.strictEqual(g.revoked_by, 'staff-test');
      assert.ok(db.portal_audit_log.some((x) => x.action === 'property_revoked' && x.portal_user_id === U_PEND && x.performed_by === 'staff-test'));
      const after = await call(U_PEND, 'GET', '/api/portal/property');
      assert.ok(!has(after, P_PEND), 'still served after manual revoke');
      const m = await call(U_PEND, 'GET', `/api/messaging/portal/properties/${P_PEND}/threads`);
      assert.strictEqual(m.status, 403);
    });
  } finally { server.close(); }

  console.log(failures ? `\n${failures} failure(s)\n` : '\nAll former-owner access checks pass\n');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
