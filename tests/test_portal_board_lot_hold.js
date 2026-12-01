// Board-member homeowner invitation loophole (Ed 2026-12-01): "Fix the board-member
// homeowner invitation loophole before releasing any association's invitation hold."
// A board-role account that holds homeowner lot grants is held for those lots
// exactly like a homeowner on every path (create + invite, magic link, resend,
// request-link, bulk send, and every read gate). Board-only access keeps working;
// an invitation that grants both serves the board part and holds the lot part.
'use strict';
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://127.0.0.1:9';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const assert = require('assert');
const path = require('path');
const { makeFake, portalJoins } = require('./fixtures/fake_supabase_portal');

const MGMT = require('../lib/company').BEDROCK_MGMT_CO_ID;
const REL = { invitation_release: { released: true, released_by: 'owner@example.com', released_at: '2026-12-01T00:00:00Z' } };
const db = {
  communities: [
    { id: 'c-held', name: 'Held', slug: 'held', portal_active: true, is_demo: false, portal_module_config: {} },
    { id: 'c-rel', name: 'Released', slug: 'released', portal_active: true, is_demo: false, portal_module_config: { ...REL } },
    { id: 'c-demo', name: 'Demo', slug: 'demo', portal_active: true, is_demo: true, portal_module_config: {} },
  ],
  properties: [
    { id: 'p-held', community_id: 'c-held', street_address: '1 Held St' },
    { id: 'p-held2', community_id: 'c-held', street_address: '2 Held St' },
    { id: 'p-rel', community_id: 'c-rel', street_address: '3 Released St' },
    { id: 'p-demo', community_id: 'c-demo', street_address: '4 Demo St' },
  ],
  portal_users: [
    // board role, homeowner lot, NO board access: a homeowner in all but name
    { id: 'b-lotonly', email: 'lotonly@example.com', role: 'board_member', status: 'active', management_company_id: MGMT, full_name: 'Lot Only' },
    // board role with a board community grant AND a held lot
    { id: 'b-both', email: 'both@example.com', role: 'board_member', status: 'active', management_company_id: MGMT, full_name: 'Both Ways' },
    // board role whose board access is an active seat (by email), plus a held lot
    { id: 'b-seat', email: 'seat@example.com', role: 'board_member', status: 'active', management_company_id: MGMT, full_name: 'Seat Holder' },
    // board-only, no lots
    { id: 'b-only', email: 'boardonly@example.com', role: 'board_member', status: 'active', management_company_id: MGMT, full_name: 'Board Only' },
    // board role, lots in released + demo associations only
    { id: 'b-rel', email: 'rel@example.com', role: 'board_member', status: 'active', management_company_id: MGMT, full_name: 'Released Lots' },
    { id: 'm-1', email: 'mgr@example.com', role: 'manager', status: 'active', management_company_id: MGMT, full_name: 'Manager' },
  ],
  portal_user_properties: [
    { portal_user_id: 'b-lotonly', property_id: 'p-held', revoked_at: null, granted_at: '2026-11-01' },
    { portal_user_id: 'b-both', property_id: 'p-held2', revoked_at: null, granted_at: '2026-11-01' },
    { portal_user_id: 'b-seat', property_id: 'p-held', revoked_at: null, granted_at: '2026-11-01' },
    { portal_user_id: 'b-rel', property_id: 'p-rel', revoked_at: null, granted_at: '2026-11-01' },
    { portal_user_id: 'b-rel', property_id: 'p-demo', revoked_at: null, granted_at: '2026-11-02' },
  ],
  portal_user_communities: [
    { portal_user_id: 'b-both', community_id: 'c-held', revoked_at: null },
    { portal_user_id: 'b-only', community_id: 'c-held', revoked_at: null },
  ],
  board_members: [{ email: 'Seat@Example.com', community_id: 'c-held', is_active: true, name: 'Seat Holder', community_name: 'Held' }],
  portal_user_residencies: [],
  portal_magic_links: [],
  portal_audit_log: [],
  authorization_events: [],
  contacts: [], contact_methods: [], property_ownerships: [], ownership_tenures: [], identity_verifications: [], portal_lot_identity_decisions: [],
};
const fake = makeFake(db, { joins: portalJoins() });
const sbPath = require.resolve('@supabase/supabase-js');
require.cache[sbPath] = { id: sbPath, filename: sbPath, loaded: true, exports: { createClient: () => fake } };
const sent = [];
const emailPath = require.resolve(path.join(__dirname, '..', 'lib/notifications/email.js'));
require.cache[emailPath] = { id: emailPath, filename: emailPath, loaded: true, exports: { sendEmail: async (m) => { sent.push(m.to); return { ok: true, vendor_message_id: 'm1' }; }, isConfigured: () => true } };
const OWNER = { user: { id: 'owner-1', email: 'owner@example.com' }, role: 'admin', email: 'owner@example.com', full_name: 'Owner' };
const who = (req) => (req.headers['x-test-as'] === 'owner' ? OWNER : null);
const adminPath = require.resolve(path.join(__dirname, '..', 'api/_require_admin.js'));
require.cache[adminPath] = { id: adminPath, filename: adminPath, loaded: true, exports: {
  getAuthedUser: async (req) => who(req),
  requireOwner: async (req, res) => { const u = who(req); if (!u) { res.status(403).json({ error: 'owner_only' }); return null; } return u; },
  requireStaff: async (req, res) => { const u = who(req); if (!u) { res.status(403).json({ error: 'sign_in_required' }); return null; } return u; },
  requireAdmin: async (req, res) => { const u = who(req); if (!u) { res.status(403).json({ error: 'admin_only' }); return null; } return u; },
  isOwnerIdentity: (u) => u === OWNER, OWNER_EMAIL: 'owner@example.com',
} };
// Bulk roster: a board member who owns a lot is on the owner roster like anyone else.
const rosterPath = require.resolve(path.join(__dirname, '..', 'lib/portal/invite_roster.js'));
require.cache[rosterPath] = { id: rosterPath, filename: rosterPath, loaded: true, exports: {
  SILENT_CREATE_MARK: 'portal-silent-create',
  loadInviteRoster: async (sb, communityId) => ({
    community: db.communities.find((c) => c.id === communityId),
    roster: { invite: [{ contact_id: 'k1', email: 'both@example.com', name: 'Both Ways', portal_user_id: 'b-both', action: 'email_existing', properties: [{ property_id: 'p-held2', street_address: '2 Held St' }] }], skipped: [], counts: { invite: 1 } },
    cross_check: { ok: true }, hash: 'h1',
  }),
} };

const LH = require('../lib/portal/launch_hold');
const ML = require('../lib/portal/multi_lot_access');
const PO = require('../lib/portal/portal_open');

(async () => {
  // ---- the rule ----
  assert.deepStrictEqual(await LH.checkUserLinkAllowed(fake, { id: 'b-lotonly' }), { ok: false, reason: 'launch_hold', held_community_ids: ['c-held'] }, 'board role, homeowner lot only: held like a homeowner');
  assert.deepStrictEqual(await LH.checkUserLinkAllowed(fake, { id: 'b-both' }), { ok: true, homeowner_lots_held: true, held_community_ids: ['c-held'] }, 'board access allowed, lots held');
  assert.strictEqual((await LH.checkUserLinkAllowed(fake, { id: 'b-seat' })).homeowner_lots_held, true, 'an active board seat (by email, any case) is board access');
  assert.deepStrictEqual(await LH.checkUserLinkAllowed(fake, { id: 'b-only' }), { ok: true }, 'board-only: unaffected');
  assert.deepStrictEqual(await LH.checkUserLinkAllowed(fake, { id: 'b-rel' }), { ok: true }, 'lots only in released/demo associations: nothing held');
  assert.deepStrictEqual(await LH.checkUserLinkAllowed(fake, { id: 'm-1' }), { ok: true }, 'managers untouched');
  // Combined invitation for a new account: board community + held lot.
  assert.strictEqual((await LH.checkUserLinkAllowed(fake, { role: 'board_member', email: 'new@example.com' }, { extraCommunityIds: ['c-held'], extraPropertyIds: ['p-held'] })).homeowner_lots_held, true);
  assert.strictEqual((await LH.checkUserLinkAllowed(fake, { role: 'board_member', email: 'new@example.com' }, { extraPropertyIds: ['p-held'] })).ok, false, 'lot-only board invitation refused');
  db.__fail = { board_members: 'boom' };
  assert.strictEqual((await LH.checkUserLinkAllowed(fake, { id: 'b-seat' })).ok, false, 'lookup error: refused');
  db.__fail = null;

  // ---- read time: every gate drops the held lot for a board account ----
  assert.deepStrictEqual([...(await ML.servableLotIds(fake, 'b-both', ['p-held2']))], [], 'held lot not served');
  assert.deepStrictEqual([...(await PO.openPropertyIds(fake, ['p-held2'], 'b-both'))], [], '/me, messages, Claire, owner access, sign-in');
  const one = [{ property_id: 'p-held2' }];
  await ML.dropInertGrants(fake, 'b-both', one);
  assert.deepStrictEqual(one, [], 'resolveScopedProperty: a single held lot is dropped too');
  assert.deepStrictEqual([...(await ML.servableLotIds(fake, 'b-rel', ['p-rel', 'p-demo']))].sort(), ['p-demo', 'p-rel'], 'released and demo lots are served');
  // A pilot board member is the owner's controlled test: served.
  db.communities[0].portal_module_config = { portal_pilot: { user_ids: ['b-both'] } };
  assert.deepStrictEqual([...(await ML.servableLotIds(fake, 'b-both', ['p-held2']))], ['p-held2'], 'pilot: served');
  db.communities[0].portal_module_config = {};
  db.__fail = { portal_users: 'boom' };
  assert.deepStrictEqual([...(await ML.servableLotIds(fake, 'b-both', ['p-held2']))], [], 'lookup error: nothing served');
  db.__fail = null;

  // ---- the routes ----
  const express = require('express');
  const app = express();
  app.use('/api/portal-admin', require('../api/portal_admin').router);
  app.use('/api/portal', (require('../api/portal').router || require('../api/portal')));
  const server = app.listen(0); const port = server.address().port;
  const call = async (method, url, body, as) => {
    const r = await fetch(`http://127.0.0.1:${port}${url}`, { method, headers: { 'Content-Type': 'application/json', ...(as ? { 'x-test-as': as } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const linksFor = (id) => db.portal_magic_links.filter((l) => l.portal_user_id === id).length;
  try {
    // Lot-only board account: every link path refused, nothing written or sent.
    let r = await call('POST', '/api/portal-admin/users/b-lotonly/magic-link', { purpose: 'login', email: true });
    assert.strictEqual(r.status, 409); assert.strictEqual(r.body.error, 'launch_hold');
    r = await call('POST', '/api/portal-admin/users/b-lotonly/magic-link', { purpose: 'invite' });
    assert.strictEqual(r.status, 409);
    r = await call('POST', '/api/portal-admin/users/b-lotonly/resend-invite', {});
    assert.strictEqual(r.status, 409);
    r = await call('POST', '/api/portal-admin/users', { email: 'lotonly@example.com', role: 'board_member', send_invite: true, email_invite: true });
    assert.strictEqual(r.status, 409, 'create + invite (existing board account with a held lot)');
    r = await call('POST', '/api/portal-admin/users', { email: 'newlot@example.com', role: 'board_member', property_ids: ['p-held'], send_invite: true });
    assert.strictEqual(r.status, 409, 'create + invite: a board account whose only reach is a held lot');
    assert.ok(!db.portal_users.some((u) => u.email === 'newlot@example.com'), 'refused before anything is written');
    r = await call('POST', '/api/portal/request-link', { email: 'lotonly@example.com' });
    assert.deepStrictEqual(r, { status: 200, body: { ok: true } });
    assert.strictEqual(linksFor('b-lotonly'), 0); assert.ok(!sent.includes('lotonly@example.com'), 'request-link: no email');

    // Board + lot: the board link works and says which lots stay held; the lots stay inert.
    r = await call('POST', '/api/portal-admin/users/b-both/magic-link', { purpose: 'login' });
    assert.strictEqual(r.status, 200); assert.deepStrictEqual(r.body.homeowner_lots_held, ['c-held']);
    r = await call('POST', '/api/portal-admin/users/b-both/resend-invite', {});
    assert.strictEqual(r.status, 200); assert.deepStrictEqual(r.body.homeowner_lots_held, ['c-held']);
    r = await call('POST', '/api/portal/request-link', { email: 'both@example.com' });
    assert.ok(sent.includes('both@example.com'), 'board sign-in still works');
    // Combined new invitation: board community + held lot -> board part only.
    r = await call('POST', '/api/portal-admin/users', { email: 'combo@example.com', role: 'board_member', community_ids: ['c-held'], property_ids: ['p-held'], send_invite: true });
    assert.strictEqual(r.status, 200); assert.ok(r.body.magic_link); assert.deepStrictEqual(r.body.homeowner_lots_held, ['c-held']);
    const combo = db.portal_users.find((u) => u.email === 'combo@example.com');
    assert.deepStrictEqual([...(await PO.openPropertyIds(fake, ['p-held'], combo.id))], [], 'the combined invitation never opens the held lot');

    // Board-only: unchanged.
    r = await call('POST', '/api/portal-admin/users/b-only/magic-link', { purpose: 'login' });
    assert.strictEqual(r.status, 200); assert.ok(!('homeowner_lots_held' in r.body));
    r = await call('POST', '/api/portal-admin/users', { email: 'board3@example.com', role: 'board_member', community_ids: ['c-held'], send_invite: true });
    assert.strictEqual(r.status, 200); assert.ok(!('homeowner_lots_held' in r.body));

    // Bulk send: a board member who owns a lot is refused with everyone else.
    r = await call('POST', '/api/portal-admin/community/c-held/bulk-invite', { mode: 'send', preview_hash: 'h1' }, 'owner');
    assert.strictEqual(r.status, 409); assert.strictEqual(r.body.error, 'launch_hold');

    // Owner releases the association: the lots open for board accounts too.
    r = await call('POST', '/api/portal-admin/community/c-held/invitation-release', { release: true }, 'owner');
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual([...(await ML.servableLotIds(fake, 'b-both', ['p-held2']))], ['p-held2']);
    r = await call('POST', '/api/portal-admin/users/b-lotonly/magic-link', { purpose: 'login' });
    assert.strictEqual(r.status, 200, 'released: allowed');
    console.log('test_portal_board_lot_hold: ok');
  } finally { server.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
