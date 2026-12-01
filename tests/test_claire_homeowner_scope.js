// tests/test_claire_homeowner_scope.js  (Ed 2026-12-01)
// Claire in the homeowner portal is locked to the signed-in homeowner's OWN lots and
// association, on the server and at the tool layer, for every teammate who speaks in the
// visit (Claire, Isabella, Mei, Priya, any specialist handed the visit). Staff keep
// portfolio access. Everything here runs in-process against a fake database: the routes
// are the real api/claire.js router, the tools are the real lib/lookups.
const assert = require('assert');
const http = require('http');
const path = require('path');
// Never reach a real database from this test, whatever the runner's env holds.
process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_KEY = 'test';
delete process.env.HEYGEN_API_KEY;

// ---- fixtures (synthetic ids, no real data) -----------------------------------------
const CID_HOME = '11111111-1111-4111-8111-111111111111';
const CID_OTHER = '22222222-2222-4222-8222-222222222222';
const CID_THIRD = '77777777-7777-4777-8777-777777777777';
const LOT_MINE = '33333333-3333-4333-8333-333333333333';
const LOT_MINE_2 = '55555555-5555-4555-8555-555555555555';   // the multi-lot owner's second lot (other community)
const LOT_NEIGHBOR = '44444444-4444-4444-8444-444444444444';  // another homeowner, same community
const LOT_FOREIGN = '66666666-6666-4666-8666-666666666666';   // another homeowner, another community
const COMMS = {
  [CID_HOME]: { id: CID_HOME, name: 'Alpha Creek', is_demo: true },
  [CID_OTHER]: { id: CID_OTHER, name: 'Beta Ridge', is_demo: true },
  [CID_THIRD]: { id: CID_THIRD, name: 'Gamma Lake', is_demo: true },
};
const PROPS = {
  [LOT_MINE]: { id: LOT_MINE, street_address: '1 Test Way', community_id: CID_HOME, communities: { name: 'Alpha Creek' } },
  [LOT_MINE_2]: { id: LOT_MINE_2, street_address: '2 Test Way', community_id: CID_OTHER, communities: { name: 'Beta Ridge' } },
  [LOT_NEIGHBOR]: { id: LOT_NEIGHBOR, street_address: '3 Test Way', community_id: CID_HOME, communities: { name: 'Alpha Creek' } },
  [LOT_FOREIGN]: { id: LOT_FOREIGN, street_address: '4 Test Way', community_id: CID_THIRD, communities: { name: 'Gamma Lake' } },
};

// ---- fake Supabase: every client in the process gets it --------------------------------
const INSERTED = []; const READS = [];
function fakeClient() {
  const from = (table) => {
    const ops = []; const b = {};
    for (const m of ['select', 'eq', 'in', 'is', 'not', 'order', 'limit', 'ilike', 'or', 'gte', 'lte', 'lt', 'gt', 'range', 'neq', 'contains', 'match', 'filter']) b[m] = (...a) => { ops.push([m, ...a]); return b; };
    b.insert = (row) => { ops.push(['insert', row]); return b; };
    b.update = (row) => { ops.push(['update', row]); return b; };
    b.upsert = (row) => { ops.push(['upsert', row]); return b; };
    b.delete = () => { ops.push(['delete']); return b; };
    b.single = () => { ops.push(['single']); return b; };
    b.maybeSingle = () => { ops.push(['maybeSingle']); return b; };
    b.then = (res, rej) => Promise.resolve(resolve(table, ops)).then(res, rej);
    return b;
  };
  return { from, storage: { from: () => ({ getPublicUrl: () => ({ data: { publicUrl: 'https://example.test/x.webp' } }) }) }, rpc: async () => ({ data: null, error: null }), auth: { getUser: async () => ({ data: { user: null }, error: null }) } };
}
function resolve(table, ops) {
  const one = ops.some((o) => o[0] === 'single' || o[0] === 'maybeSingle');
  const eq = (col) => (ops.find((o) => o[0] === 'eq' && o[1] === col) || [])[2];
  const ins = ops.find((o) => o[0] === 'insert');
  READS.push({ table, eqId: eq('id'), in: (ops.find((o) => o[0] === 'in') || [])[2] });
  if (ins) {
    INSERTED.push({ table, row: ins[1] });
    if (table === 'claire_sessions') return { data: { id: 'sess-' + INSERTED.length, ...ins[1] }, error: null };
    return { data: null, error: null };
  }
  if (ops.some((o) => o[0] === 'select' && o[2] && o[2].head)) return { count: 0, data: null, error: null };
  if (table === 'communities') {
    const id = eq('id'); const ins2 = (ops.find((o) => o[0] === 'in') || [])[2];
    if (id) return { data: COMMS[id] || null, error: null };
    const all = Object.values(COMMS);
    return { data: ins2 ? all.filter((c) => ins2.includes(c.id)) : all, error: null };
  }
  if (table === 'properties') {
    const id = eq('id'); const ids = (ops.find((o) => o[0] === 'in') || [])[2];
    if (id) return { data: PROPS[id] || null, error: null };
    if (ids) return { data: ids.map((x) => PROPS[x]).filter(Boolean), error: null };
  }
  return { data: one ? null : [], error: null };
}
const sbPath = require.resolve('@supabase/supabase-js');
require.cache[sbPath] = { id: sbPath, filename: sbPath, loaded: true, exports: { createClient: () => fakeClient() } };

// ---- the visitor door is stubbed; everything after it is real --------------------------
let VISITOR = null;
const scopePath = require.resolve('../lib/claire/scope');
const Scope = require('../lib/claire/scope');
require.cache[scopePath].exports = { ...Scope, resolveVisitor: async () => VISITOR };

const P = require('../lib/lookups/principal');
const L = require('../lib/lookups');
const { router, _test } = require('../api/claire');
const express = require('express');
const app = express(); app.use('/api/claire', router);
let server; let base;

function call(method, url, body) {
  return new Promise((done, fail) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request(base + url, { method, headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {} }, (res) => {
      let t = ''; res.on('data', (c) => { t += c; }); res.on('end', () => { let j = null; try { j = JSON.parse(t); } catch (_) {} done({ status: res.statusCode, body: j }); });
    });
    r.on('error', fail); if (data) r.write(data); r.end();
  });
}

const lot = (id) => ({ id, community_id: PROPS[id].community_id, community_name: PROPS[id].communities.name, address: PROPS[id].street_address });
const homeowner = () => ({ role: 'homeowner', name: 'Pat Example', fullName: 'Pat Example', email: 'pat@example.test', communityIds: [CID_HOME], propertyId: LOT_MINE, properties: [lot(LOT_MINE)], contactId: 'contact-pat', portalUserId: 'pu-pat', portalRole: 'homeowner', secondsCap: 600 });
const multiOwner = () => ({ ...homeowner(), communityIds: [CID_HOME, CID_OTHER], properties: [lot(LOT_MINE), lot(LOT_MINE_2)] });
const staff = () => ({ role: 'staff', name: 'Staff Member', email: 'staff@example.test', communityIds: 'all', propertyId: null, properties: [], portalUserId: null, secondsCap: 1800 });

let passed = 0; let failed = 0; const queue = [];
function check(name, fn) { queue.push([name, fn]); }

// ---- the lobby ---------------------------------------------------------------------
check('lobby: a homeowner is shown their home and their association only, never a list of associations', async () => {
  VISITOR = homeowner();
  const r = await call('GET', '/api/claire/me');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body.communities, [{ id: CID_HOME, name: 'Alpha Creek' }]);
  assert.strictEqual(r.body.home.property_id, LOT_MINE);
  assert.strictEqual(r.body.home.community_name, 'Alpha Creek');
  assert.deepStrictEqual(r.body.properties.map((p) => p.id), [LOT_MINE]);
  assert.strictEqual(r.body.visitor.first_name, 'Pat');
});

check('lobby: ?community=<another association> cannot widen or swap a homeowner\'s home', async () => {
  VISITOR = homeowner();
  const r = await call('GET', `/api/claire/me?community=${CID_OTHER}`);
  assert.deepStrictEqual(r.body.communities.map((c) => c.id), [CID_HOME]);
  assert.strictEqual(r.body.home.property_id, LOT_MINE);
});

check('lobby: a multi-lot owner may choose among exactly their own lots', async () => {
  VISITOR = multiOwner();
  const r = await call('GET', '/api/claire/me');
  assert.deepStrictEqual(r.body.properties.map((p) => p.id).sort(), [LOT_MINE, LOT_MINE_2].sort());
  assert.strictEqual(r.body.communities.length, 1, 'still no association list');
  const pinned = await call('GET', `/api/claire/me?community=${CID_OTHER}`);
  assert.strictEqual(pinned.body.home.property_id, LOT_MINE_2, 'opened from the second lot\'s portal, that lot is preselected');
});

check('lobby: staff keep the portfolio-wide community list', async () => {
  VISITOR = staff();
  const r = await call('GET', '/api/claire/me');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body.communities.map((c) => c.id).sort(), Object.keys(COMMS).sort());
  assert.strictEqual(r.body.home, null);
});

check('the lobby page never renders the community picker for a homeowner', () => {
  const html = require('fs').readFileSync(path.join(__dirname, '..', 'public', 'claire.html'), 'utf8');
  assert.ok(/const many=!isOwner && ME\.communities\.length>1;/.test(html), 'community picker is for staff and board only');
  assert.ok(/id="p-pick"/.test(html) && /lots\.length>1/.test(html), 'homeowners get a property picker only with more than one lot');
  assert.ok(/community_id=isOwner\?undefined/.test(html), 'a homeowner page sends no community_id');
});

// ---- opening a visit (direct API) ----------------------------------------------------
check('start: a homeowner\'s visit is recorded against their contact, lot and association, greeted by first name and community', async () => {
  VISITOR = homeowner(); INSERTED.length = 0;
  const r = await call('POST', '/api/claire/session/start', {});
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  const row = INSERTED.find((x) => x.table === 'claire_sessions').row;
  assert.strictEqual(row.community_id, CID_HOME);
  assert.strictEqual(row.property_id, LOT_MINE);
  assert.strictEqual(row.portal_user_id, 'pu-pat');
  assert.strictEqual(row.metrics.contact_id, 'contact-pat');
  assert.ok(/^Hi, Pat\b/.test(r.body.opener) && r.body.opener.includes('Alpha Creek'), r.body.opener);
});

check('start: a forged community_id is refused with 403 (never swapped for their own)', async () => {
  VISITOR = homeowner(); INSERTED.length = 0;
  const r = await call('POST', '/api/claire/session/start', { community_id: CID_OTHER });
  assert.strictEqual(r.status, 403);
  assert.strictEqual(r.body.error, 'community_forbidden');
  assert.ok(!INSERTED.some((x) => x.table === 'claire_sessions'), 'no session written');
});

check('start: a forged property_id (a neighbor, or a lot in another association) is refused with 403', async () => {
  VISITOR = homeowner();
  for (const pid of [LOT_NEIGHBOR, LOT_FOREIGN, 'not-a-uuid']) {
    INSERTED.length = 0;
    const r = await call('POST', '/api/claire/session/start', { property_id: pid });
    assert.strictEqual(r.status, 403, pid);
    assert.strictEqual(r.body.error, 'property_forbidden');
    assert.ok(!INSERTED.some((x) => x.table === 'claire_sessions'));
  }
  const mismatch = await call('POST', '/api/claire/session/start', { property_id: LOT_MINE, community_id: CID_OTHER });
  assert.strictEqual(mismatch.status, 403, 'own lot paired with another association');
});

check('start: a multi-lot owner opens a visit on their second lot in that lot\'s association; a third lot is refused', async () => {
  VISITOR = multiOwner(); INSERTED.length = 0;
  const r = await call('POST', '/api/claire/session/start', { property_id: LOT_MINE_2 });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  const row = INSERTED.find((x) => x.table === 'claire_sessions').row;
  assert.strictEqual(row.property_id, LOT_MINE_2);
  assert.strictEqual(row.community_id, CID_OTHER);
  const bad = await call('POST', '/api/claire/session/start', { property_id: LOT_FOREIGN });
  assert.strictEqual(bad.status, 403);
});

check('start: staff open a visit for any association (portfolio access kept)', async () => {
  VISITOR = staff(); INSERTED.length = 0;
  const r = await call('POST', '/api/claire/session/start', { community_id: CID_THIRD });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  const row = INSERTED.find((x) => x.table === 'claire_sessions').row;
  assert.strictEqual(row.community_id, CID_THIRD);
  assert.strictEqual(row.property_id, null);
});

// ---- the tool layer (what a conversation can reach) --------------------------------------
const session = (over = {}) => ({ id: 's1', community_id: CID_HOME, property_id: LOT_MINE, active_persona: 'claire', ...over });

check('tools: the homeowner principal covers their one lot and one association, nothing staff-only', async () => {
  const acc = await _test.homeownerAccess(homeowner(), session());
  assert.ok(acc, 'access issued');
  assert.deepStrictEqual([...acc.principal.communities], [CID_HOME]);
  assert.deepStrictEqual([...acc.principal.properties], [LOT_MINE]);
  for (const c of ['homeowner_search', 'homeowner_record', 'collections', 'association_ar', 'association_financials', 'vendors', 'association_profile']) assert.ok(!acc.principal.capabilities.has(c), c);
  const names = acc.tools.map((t) => t.name);
  for (const n of ['find_homeowner', 'find_property', 'homeowner_record', 'account_position', 'association_receivables', 'governing_documents', 'search_ledger']) assert.ok(!names.includes(n), n);
});

check('conversation: asking for a neighbor\'s or another association\'s account reaches the tool as a forged id and is refused', async () => {
  const acc = await _test.homeownerAccess(homeowner(), session());
  for (const pid of [LOT_NEIGHBOR, LOT_FOREIGN]) {
    const a = await acc.handlers.my_account({ property_id: pid });
    assert.strictEqual(a.ok, false); assert.strictEqual(a.error, 'forbidden', pid);
    if (acc.handlers.homeowner_transactions) {
      const t = await acc.handlers.homeowner_transactions({ property_id: pid });
      assert.strictEqual(t.error, 'forbidden', pid);
    }
  }
  const cal = await acc.handlers.community_calendar({ community: 'Beta Ridge' });
  assert.strictEqual(cal.ok, false); assert.ok(/outside_access/.test(cal.error), cal.error);
  const own = await acc.handlers.my_account({});
  assert.strictEqual(own.ok, true, 'their own account still answers');
});

check('conversation: the staff-only lookups refuse a homeowner principal outright (balance, ledger, ACC, violations of anyone)', async () => {
  const hp = P.homeownerPrincipal({ portalUserId: 'pu-pat', communityId: CID_HOME, propertyIds: [LOT_MINE], financials: true });
  for (const [name, args] of [['homeowner_record', { property_id: LOT_NEIGHBOR }], ['find_homeowner', { query: 'Test' }], ['account_position', { property_id: LOT_NEIGHBOR }], ['association_receivables', { community: 'Alpha Creek' }], ['association_financials', { community: 'Alpha Creek' }], ['search_ledger', { community: 'Alpha Creek' }]]) {
    const r = await L.runLookup(name, hp, args);
    assert.strictEqual(r.error, 'forbidden', name);
  }
  const doc = await L.runLookup('governing_documents', hp, { community: 'Beta Ridge', question: 'fences' });
  assert.strictEqual(doc.ok, false); assert.ok(/outside_access/.test(doc.error), 'another association\'s documents are refused');
  const tx = await L.runLookup('homeowner_transactions', hp, { property_id: LOT_FOREIGN });
  assert.strictEqual(tx.error, 'forbidden');
});

check('tools: no access when the session lot is not one of the visitor\'s lots or sits in another association', async () => {
  assert.strictEqual(await _test.homeownerAccess(homeowner(), session({ property_id: LOT_NEIGHBOR })), null);
  assert.strictEqual(await _test.homeownerAccess(homeowner(), session({ community_id: CID_OTHER })), null);
  assert.strictEqual(await _test.homeownerAccess(staff(), session()), null, 'staff carry no homeowner lot');
});

check('handoff: Isabella, Mei, Priya or a specialist speaking inherits exactly the same principal', async () => {
  const base = await _test.homeownerAccess(homeowner(), session());
  for (const persona of ['isabella', 'mei', 'priya', 'annie', 'miranda', 'paige']) {
    const acc = await _test.homeownerAccess(homeowner(), session({ active_persona: persona }));
    assert.deepStrictEqual([...acc.principal.communities], [...base.principal.communities], persona);
    assert.deepStrictEqual([...acc.principal.properties], [...base.principal.properties], persona);
    assert.deepStrictEqual(acc.tools.map((t) => t.name), base.tools.map((t) => t.name), persona);
    const r = await acc.handlers.my_account({ property_id: LOT_FOREIGN });
    assert.strictEqual(r.error, 'forbidden', persona);
  }
  // The turn builds access from the session BEFORE the handoff swaps the speaker, and
  // passes the same tools whoever answers.
  const src = require('fs').readFileSync(path.join(__dirname, '..', 'api', 'claire.js'), 'utf8');
  const turn = src.slice(src.indexOf("router.post('/session/:id/turn'"), src.indexOf("router.post('/session/:id/speak'"));
  assert.ok(turn.indexOf('const account = await homeownerAccess(visitor, session);') < turn.indexOf('who = handoff.to;'), 'access is fixed before the handoff');
  assert.ok(/streamTurn\(\{[^}]*community,[^}]*\.\.\.\(account \? \{ tools: account\.tools, toolHandlers: account\.handlers \} : \{\}\)/.test(turn), 'tools are the session principal\'s, whatever persona');
  assert.ok(/const community = await communityById\(session\.community_id\);/.test(turn), 'document retrieval is the session\'s association, never one named in conversation');
});

check('scope: homeowners may name only their own associations; staff any', () => {
  const v = multiOwner();
  assert.strictEqual(Scope.resolveVisitCommunity(v, CID_OTHER), CID_OTHER);
  assert.strictEqual(Scope.resolveVisitCommunity(v, CID_THIRD), null);
  assert.strictEqual(Scope.resolveVisitCommunity(homeowner(), CID_OTHER), null);
  assert.strictEqual(Scope.resolveVisitCommunity(staff(), CID_THIRD), CID_THIRD);
  assert.strictEqual(Scope.resolveVisitProperty(staff(), { propertyId: LOT_MINE }), null, 'staff carry no lots');
  assert.strictEqual(Scope.greetingFirstName({ fullName: null, name: 'pat@example.test' }), null, 'never an email as a name');
  assert.strictEqual(Scope.greetingFirstName({ fullName: 'Example, Pat' }), 'Pat');
});

(async () => {
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  for (const [name, fn] of queue) {
    try { await fn(); passed += 1; console.log(`  PASS  ${name}`); }
    catch (e) { failed += 1; console.log(`  FAIL  ${name}\n        ${e.stack ? e.stack.split('\n').slice(0, 3).join('\n        ') : e.message}`); }
  }
  server.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
