#!/usr/bin/env node
// Portal Chamber access (Ed 2026-12-02): "Verify that homeowners cannot retrieve private meeting titles, agendas or video
// room links, even through direct API requests." Homeowners see open meetings only ('broadcast' / 'webinar', not an
// executive agenda, not canceled), in their own association; never a two-way room link; view links only while live and
// not in executive session. Synthetic only: an in-memory database behind the real api/chamber.js and api/portal.js.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost:1';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
process.env.PORTAL_COOKIE_SECRET = 'test-portal-secret-0123456789abcdef';
const assert = require('assert');
const path = require('path');
const fs = require('fs');

const C1 = 'c1'; const C2 = 'c2';
const T = {
  meeting_agendas: [
    { id: 'ag-open', meeting_type: 'regular', title: 'Regular board meeting', items: ['Budget', 'Pool'] },
    { id: 'ag-exec', meeting_type: 'executive', title: 'SECRET executive agenda', items: ['Collections: lot 12', 'Litigation'] },
  ],
  meeting_broadcasts: [],
  meeting_broadcast_viewers: [], meeting_speak_requests: [],
};
function fakeClient() {
  const from = (table) => {
    const st = { f: [], ins: null, op: 'select', count: false };
    const rows = () => (T[table] || []).filter((r) => st.f.every(([k, op, v]) => (op === 'eq' ? r[k] === v : op === 'in' ? v.includes(r[k]) : op === 'notin' ? true : op === 'gte' ? String(r[k]) >= String(v) : true)));
    const q = {
      select(_c, o) { if (o && o.count) st.count = true; return q; }, eq(k, v) { st.f.push([k, 'eq', v]); return q; }, in(k, v) { st.f.push([k, 'in', v]); return q; },
      not() { return q; }, is() { return q; }, gte(k, v) { st.f.push([k, 'gte', v]); return q; }, order() { return q; }, limit() { return q; },
      maybeSingle: async () => ({ data: rows()[0] || null, error: null }), single: async () => ({ data: st.ins || rows()[0] || null, error: st.ins || rows()[0] ? null : { message: 'not found' } }),
      insert(r) { st.ins = { id: 'new', ...r }; (T[table] = T[table] || []).push(st.ins); return q; },
      upsert: async (r) => { (T[table] = T[table] || []).push(r); return { error: null }; },
      then(res, rej) { return Promise.resolve(st.count ? { count: rows().length, error: null } : { data: rows(), error: null }).then(res, rej); },
    };
    return q;
  };
  return { from, rpc: async () => ({ data: null, error: null }), auth: { getUser: async () => ({ data: {}, error: null }) }, storage: { from: () => ({}) } };
}
const SB = require.resolve('@supabase/supabase-js');
require.cache[SB] = { id: SB, filename: SB, loaded: true, exports: { createClient: () => fakeClient() } };
const stub = (rel, exp) => { const p = require.resolve(rel); require.cache[p] = { id: p, filename: p, loaded: true, exports: exp }; };
stub('../lib/portal/multi_lot_access', { dropInertGrants: async () => {} });
stub('../lib/portal/portal_open', { isOpenCommunity: () => true });
stub('../lib/portal/owner_access', { authorizedPropertyIds: async (_s, _u, ids) => new Set(ids.map(String)) });
const CH = require('../api/chamber');

const tests = [];
const check = (name, fn) => tests.push([name, fn]);
const set = (list) => { T.meeting_broadcasts = list; T.meeting_speak_requests = []; T.meeting_broadcast_viewers = []; };
const bc = (o) => ({ community_id: C1, status: 'live', mode: 'broadcast', exec_session: false, player_embed_url: 'https://player/open', hls_url: 'https://hls/open', room_url: 'https://room/open', title: 'Open meeting', meeting_agenda_id: 'ag-open', started_at: '2026-12-02T18:00:00Z', ...o });
const leaks = (j) => JSON.stringify(j).match(/SECRET|Litigation|Collections: lot 12|room\/|board work|https:\/\/room/g);

check('an open live meeting: title and agenda, view-only links, never the room link', async () => {
  set([bc({ id: 'b-open' })]);
  const j = await CH.getLivePayload({ community_id: C1, contact_id: 'o1', audience: 'homeowner' });
  assert.strictEqual(j.broadcast.id, 'b-open'); assert.strictEqual(j.broadcast.player_embed_url, 'https://player/open');
  assert.strictEqual(j.broadcast.room_url, null); assert.deepStrictEqual(j.items.map((i) => i.topic), ['Budget', 'Pool']);
});
check('a live board work session (meeting mode) is never returned to a homeowner: no title, no agenda, no room link', async () => {
  set([bc({ id: 'b-work', mode: 'meeting', title: 'board work session SECRET', room_url: 'https://room/secret' })]);
  const j = await CH.getLivePayload({ community_id: C1, contact_id: 'o1', audience: 'homeowner' });
  assert.deepStrictEqual(j, { broadcast: null }); assert.strictEqual(leaks(j), null);
});
check('an executive-type meeting is never returned (live or scheduled)', async () => {
  set([bc({ id: 'b-exec', meeting_agenda_id: 'ag-exec', title: 'SECRET exec' }), bc({ id: 'b-exec2', status: 'scheduled', meeting_agenda_id: 'ag-exec', title: 'SECRET exec later', scheduled_at: '2026-12-20T18:00:00Z' })]);
  const j = await CH.getLivePayload({ community_id: C1, contact_id: 'o1', audience: 'homeowner' });
  assert.deepStrictEqual(j, { broadcast: null }); assert.strictEqual(leaks(j), null);
});
check('a private meeting does not hide the open one: the homeowner gets the open meeting only', async () => {
  set([bc({ id: 'b-work', mode: 'meeting', title: 'SECRET work' }), bc({ id: 'b-open', status: 'scheduled', scheduled_at: '2026-12-09T18:00:00Z' })]);
  const j = await CH.getLivePayload({ community_id: C1, contact_id: 'o1', audience: 'homeowner' });
  assert.strictEqual(j.broadcast.id, 'b-open'); assert.strictEqual(j.broadcast.player_embed_url, null, 'no view link before it is live'); assert.strictEqual(leaks(j), null);
});
check('executive session: the open meeting shows, but no view link', async () => {
  set([bc({ id: 'b-open', exec_session: true })]);
  const j = await CH.getLivePayload({ community_id: C1, contact_id: 'o1', audience: 'homeowner' });
  assert.strictEqual(j.broadcast.player_embed_url, null); assert.strictEqual(j.broadcast.hls_url, null); assert.strictEqual(j.broadcast.room_url, null);
});
check('a canceled meeting is not returned', async () => {
  set([bc({ id: 'b-can', status: 'canceled' })]);
  assert.deepStrictEqual(await CH.getLivePayload({ community_id: C1, audience: 'homeowner' }), { broadcast: null });
});
check('direct API by id: speak and heartbeat on a private meeting, or another association\'s, are refused as not found', async () => {
  set([bc({ id: 'b-work', mode: 'meeting' }), bc({ id: 'b-exec', meeting_agenda_id: 'ag-exec' }), bc({ id: 'b-other', community_id: C2 }), bc({ id: 'b-open' })]);
  for (const id of ['b-work', 'b-exec', 'b-other', 'nope']) {
    await assert.rejects(CH.submitSpeak({ broadcast_id: id, contact_id: 'o1', display_name: 'Lot', topic: 'x', audience: 'homeowner', community_id: C1 }), (e) => e.code === 'notfound', id);
    await assert.rejects(CH.heartbeat({ broadcast_id: id, contact_id: 'o1', display_name: 'Lot', audience: 'homeowner', community_id: C1 }), (e) => e.code === 'notfound', id);
  }
  const ok = await CH.submitSpeak({ broadcast_id: 'b-open', contact_id: 'o1', display_name: 'Lot', topic: 'Pool', audience: 'homeowner', community_id: C1 });
  assert.ok(ok.request); assert.strictEqual(T.meeting_speak_requests.length, 1, 'no request was written for the refused ones');
});
check('staff (the moderator console) still see every meeting, including the room link', async () => {
  set([bc({ id: 'b-work', mode: 'meeting', room_url: 'https://room/secret' })]);
  const j = await CH.getLivePayload({ community_id: C1 });
  assert.strictEqual(j.broadcast.id, 'b-work'); assert.strictEqual(j.broadcast.room_url, 'https://room/secret');
});
// ---- Direct HTTP requests with a real owner session cookie (the actual portal router) ----
check('HTTP: an owner session gets only the open meeting; asking by id or parameter for a private one returns nothing', async () => {
  const express = require('express');
  const portal = require('../api/portal');
  T.portal_users = [{ id: 'pu1', email: 'owner@example.com', role: 'homeowner', status: 'active', full_name: 'Owner', contact_id: 'k1' }];
  T.portal_user_properties = [{ portal_user_id: 'pu1', property_id: 'p1', revoked_at: null, properties: { id: 'p1', street_address: '1 Open Way', community_id: C1, communities: { id: C1, name: 'Test HOA', portal_active: true } } }];
  set([bc({ id: 'b-work', mode: 'meeting', title: 'SECRET work session', room_url: 'https://room/secret' }), bc({ id: 'b-exec', meeting_agenda_id: 'ag-exec', title: 'SECRET exec' }), bc({ id: 'b-open', status: 'scheduled', scheduled_at: '2026-12-09T18:00:00Z' }), bc({ id: 'b-other', community_id: C2, title: 'SECRET other HOA' })]);
  const app = express(); app.use('/api/portal', portal.router);
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}/api/portal`;
  const crypto = require('crypto'); const ts = Date.now().toString();
  const cookie = `TRUSTED_PORTAL=${encodeURIComponent(`pu1.${ts}.${crypto.createHmac('sha256', process.env.PORTAL_COOKIE_SECRET).update(`pu1.${ts}`).digest('hex')}`)}`;
  const call = async (p, method = 'GET', body) => { const r = await fetch(base + p, { method, headers: { cookie, 'content-type': 'application/json', connection: 'close' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, text: await r.text() }; };
  try {
    const anon = await fetch(base + '/chamber', { headers: { connection: 'close' } }); assert.strictEqual(anon.status, 401, 'anonymous: 401');
    const g = await call('/chamber'); assert.strictEqual(g.status, 200); assert.ok(/"id":"b-open"/.test(g.text), g.text.slice(0, 200));
    assert.strictEqual(leaks(g.text), null, 'no private title, agenda or room link in the response');
    for (const q of ['?broadcast_id=b-work', '?id=b-exec', '?community_id=c2', '?property_id=other']) { const r = await call('/chamber' + q); assert.strictEqual(leaks(r.text), null, q); assert.ok(!/b-work|b-exec|b-other/.test(r.text), q); }
    for (const id of ['b-work', 'b-exec', 'b-other']) {
      for (const a of ['speak', 'viewer']) { const r = await call(`/chamber/${id}/${a}`, 'POST', { topic: 'x' }); assert.strictEqual(r.status, 404, `${a} ${id}: ${r.status} ${r.text}`); assert.strictEqual(leaks(r.text), null); }
    }
    const ok = await call('/chamber/b-open/viewer', 'POST', {}); assert.strictEqual(ok.status, 200);
  } finally { if (srv.closeAllConnections) srv.closeAllConnections(); await new Promise((r) => srv.close(r)); }
});
check('wired: every portal chamber endpoint uses the homeowner rules with the owner\'s own association', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'api/portal.js'), 'utf8');
  assert.ok(/chamberLive\(\{ community_id: s\.community_id, contact_id: s\.user\.id, audience: 'homeowner' \}\)/.test(src));
  assert.ok(/chamberSpeak\(\{[^\n]*audience: 'homeowner', community_id: s\.community_id \}\)/.test(src));
  assert.ok(/chamberHeartbeat\(\{[^\n]*audience: 'homeowner', community_id: s\.community_id \}\)/.test(src));
  assert.ok(/router\.get\('\/chamber', async[\s\S]{0,200}_portalChamberScope\(req, res\)/.test(src), 'owner session required (renters refused)');
});
check('the homeowner page is served under /portal/ and the banner links there; the staff preview stays', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.ok(/app\.get\('\/portal\/chamber',[^\n]*portal-chamber\.html/.test(server));
  const portal = fs.readFileSync(path.join(__dirname, '..', 'public/portal.html'), 'utf8');
  assert.ok(/href="\/portal\/chamber\$\{qs\}"/.test(portal) && !/href="\/portal-chamber\.html/.test(portal));
  assert.ok(/href="\/portal-chamber\.html"/.test(fs.readFileSync(path.join(__dirname, '..', 'public/chamber-console.html'), 'utf8')));
});

(async () => {
  let pass = 0, fail = 0;
  for (const [name, fn] of tests) { try { await fn(); pass++; console.log('  ✓ ' + name); } catch (e) { fail++; console.log('  ✗ ' + name + ' :: ' + e.message); } }
  console.log(`portal chamber access: ${pass} passed, ${fail} failed`);
  process.exitCode = fail ? 1 : 0;
  setTimeout(() => process.exit(process.exitCode), 50).unref();
})();
