// PUBLIC LAUNCH HOLD on every invitation and sign-in-link path (Ed 2026-12-01).
// "Ensure individual invitation buttons cannot bypass the launch hold."
// The hold is ON by default per association (portal_module_config.invitation_release
// absent), portal_active is not a release, only the owner releases it, and every
// route that would create or send a homeowner/renter link refuses while it is on.
'use strict';
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://127.0.0.1:9';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const assert = require('assert');
const path = require('path');
const { makeFake, portalJoins } = require('./fixtures/fake_supabase_portal');

const MGMT = require('../lib/company').BEDROCK_MGMT_CO_ID;
const db = {
  communities: [
    { id: 'c-wv', name: 'Open Not Released', slug: 'open-held', portal_active: true, is_demo: false, portal_module_config: {} },
    { id: 'c-rel', name: 'Released', slug: 'released', portal_active: true, is_demo: false,
      portal_module_config: { invitation_release: { released: true, released_by: 'owner@example.com', released_at: '2026-12-01T00:00:00Z' } } },
    { id: 'c-off', name: 'Off', slug: 'off', portal_active: false, is_demo: false, portal_module_config: {} },
    { id: 'c-demo', name: 'Demo', slug: 'demo', portal_active: true, is_demo: true, portal_module_config: {} },
  ],
  properties: [
    { id: 'p-held', community_id: 'c-wv', street_address: '1 Held St' },
    { id: 'p-rel', community_id: 'c-rel', street_address: '2 Released St' },
    { id: 'p-demo', community_id: 'c-demo', street_address: 'DC-1' },
  ],
  portal_users: [
    { id: 'u-held', email: 'held@example.com', role: 'homeowner', status: 'invited', management_company_id: MGMT, full_name: 'Held Owner' },
    { id: 'u-rel', email: 'rel@example.com', role: 'homeowner', status: 'invited', management_company_id: MGMT, full_name: 'Released Owner' },
    { id: 'u-board', email: 'board@example.com', role: 'board_member', status: 'active', management_company_id: MGMT, full_name: 'Board Member' },
    { id: 'u-none', email: 'none@example.com', role: 'homeowner', status: 'invited', management_company_id: MGMT, full_name: 'No Lot' },
    { id: 'u-demo', email: 'qa@example.com', role: 'homeowner', status: 'active', management_company_id: MGMT, full_name: 'Demo QA' },
    { id: 'u-mixed', email: 'mixed@example.com', role: 'homeowner', status: 'active', management_company_id: MGMT, full_name: 'Demo And Real' },
  ],
  portal_user_properties: [
    { portal_user_id: 'u-held', property_id: 'p-held', revoked_at: null, granted_at: '2026-11-01' },
    { portal_user_id: 'u-rel', property_id: 'p-rel', revoked_at: null, granted_at: '2026-11-01' },
    { portal_user_id: 'u-demo', property_id: 'p-demo', revoked_at: null, granted_at: '2026-11-01' },
    { portal_user_id: 'u-mixed', property_id: 'p-demo', revoked_at: null, granted_at: '2026-11-01' },
    { portal_user_id: 'u-mixed', property_id: 'p-held', revoked_at: null, granted_at: '2026-11-01' },
  ],
  portal_user_communities: [],
  portal_user_residencies: [],
  portal_magic_links: [],
  portal_audit_log: [],
  authorization_events: [],
  contacts: [],
};
const fake = makeFake(db, { joins: portalJoins() });
const sbPath = require.resolve('@supabase/supabase-js');
require.cache[sbPath] = { id: sbPath, filename: sbPath, loaded: true, exports: { createClient: () => fake } };
const sent = [];
const emailPath = require.resolve(path.join(__dirname, '..', 'lib/notifications/email.js'));
require.cache[emailPath] = { id: emailPath, filename: emailPath, loaded: true, exports: { sendEmail: async (m) => { sent.push(m.to); return { ok: true, vendor_message_id: 'm1' }; }, isConfigured: () => true } };
// Identity: header x-test-as = owner | staff | (none)
const OWNER = { user: { id: 'owner-1', email: 'owner@example.com' }, role: 'admin', email: 'owner@example.com', full_name: 'Owner' };
const STAFF = { user: { id: 'staff-1', email: 'staff@example.com' }, role: 'staff', email: 'staff@example.com', full_name: 'Staffer' };
const who = (req) => ({ owner: OWNER, staff: STAFF }[req.headers['x-test-as']] || null);
const adminPath = require.resolve(path.join(__dirname, '..', 'api/_require_admin.js'));
require.cache[adminPath] = { id: adminPath, filename: adminPath, loaded: true, exports: {
  getAuthedUser: async (req) => who(req),
  requireOwner: async (req, res) => { const u = who(req); if (u !== OWNER) { res.status(403).json({ error: 'owner_only' }); return null; } return u; },
  requireStaff: async (req, res) => { const u = who(req); if (!u) { res.status(403).json({ error: 'sign_in_required' }); return null; } return u; },
  requireAdmin: async (req, res) => { const u = who(req); if (u !== OWNER) { res.status(403).json({ error: 'admin_only' }); return null; } return u; },
  isOwnerIdentity: (u) => u === OWNER, OWNER_EMAIL: 'owner@example.com',
} };
// The bulk roster: one owner on the held association, hash 'h1'.
const rosterPath = require.resolve(path.join(__dirname, '..', 'lib/portal/invite_roster.js'));
require.cache[rosterPath] = { id: rosterPath, filename: rosterPath, loaded: true, exports: {
  SILENT_CREATE_MARK: 'portal-silent-create',
  loadInviteRoster: async (sb, communityId) => ({
    community: db.communities.find((c) => c.id === communityId),
    roster: { invite: [{ contact_id: 'k1', email: 'held@example.com', name: 'Held Owner', portal_user_id: 'u-held', action: 'email_existing', properties: [] }], skipped: [], counts: { invite: 1 } },
    cross_check: { ok: true }, hash: 'h1',
  }),
} };

const LH = require('../lib/portal/launch_hold');
const FA = require('../lib/portal/financial_access');

(async () => {
  // ---- pure rules ----
  assert.strictEqual(LH.isReleased({ portal_module_config: {} }), false, 'absent = held');
  assert.strictEqual(LH.isReleased({ portal_module_config: { invitation_release: { released: true } } }), false, 'a release must name who and when');
  assert.strictEqual(LH.isReleased({ portal_module_config: { invitation_release: { released: 'true', released_by: 'x', released_at: 'y' } } }), false, 'only boolean true');
  assert.strictEqual(LH.isReleased(db.communities[1]), true);
  assert.strictEqual(LH.isReleased({ portal_active: true, portal_module_config: null }), false, 'portal_active is not a release');
  // A tile edit can neither forge nor wipe the release.
  const forged = FA.carryFinancialStamp({}, { balance: { status: 'live' }, invitation_release: { released: true, released_by: 'x', released_at: 'y' } });
  assert.ok(!forged.invitation_release, 'a staff config write cannot set the release');
  const kept = FA.carryFinancialStamp(db.communities[1].portal_module_config, { balance: { status: 'live' } });
  assert.deepStrictEqual(kept.invitation_release, db.communities[1].portal_module_config.invitation_release, 'and cannot wipe it');
  assert.ok(!('invitation_release' in FA.presentedModuleConfig(db.communities[1].portal_module_config, { balance: false })), 'never sent to a homeowner browser');
  assert.ok(require('../lib/authorization/actions').ACTIONS.portal_invitation_release.tier === 3, 'release is a tier-3 signed-in owner action');

  // ---- library checks ----
  assert.deepStrictEqual(await LH.checkUserLinkAllowed(fake, { id: 'u-held' }), { ok: false, reason: 'launch_hold', held_community_ids: ['c-wv'] });
  assert.deepStrictEqual(await LH.checkUserLinkAllowed(fake, { id: 'u-rel' }), { ok: true });
  assert.deepStrictEqual(await LH.checkUserLinkAllowed(fake, { id: 'u-board' }), { ok: true }, 'board invitations are not homeowner invitations');
  assert.strictEqual((await LH.checkUserLinkAllowed(fake, { id: 'u-none' })).ok, false, 'a homeowner with no association is refused');
  assert.deepStrictEqual(await LH.checkUserLinkAllowed(fake, { id: 'u-demo' }), { ok: true }, 'a demo-only homeowner (fictional lot) is not held');
  assert.deepStrictEqual(await LH.checkUserLinkAllowed(fake, { id: 'u-mixed' }), { ok: false, reason: 'launch_hold', held_community_ids: ['c-wv'] }, 'a demo lot never frees a real held lot');
  assert.strictEqual((await LH.checkUserLinkAllowed(fake, { role: 'renter' }, { extraPropertyIds: ['p-held'] })).ok, false, 'renter grant on a held lot');
  assert.strictEqual((await LH.checkUserLinkAllowed(fake, { role: 'renter' }, { extraPropertyIds: ['p-missing'] })).ok, false, 'an unknown lot fails closed');
  db.__fail = { communities: 'boom' };
  assert.strictEqual((await LH.checkUserLinkAllowed(fake, { id: 'u-rel' })).ok, false, 'a lookup error fails closed');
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
  const links = () => db.portal_magic_links.length;
  try {
    // 1. Create + invite (the single "Invite" button): refused before anything is written.
    const usersBefore = db.portal_users.length;
    let r = await call('POST', '/api/portal-admin/users', { email: 'new@example.com', role: 'homeowner', property_ids: ['p-held'], send_invite: true, email_invite: true });
    assert.strictEqual(r.status, 409); assert.strictEqual(r.body.error, 'launch_hold');
    assert.strictEqual(db.portal_users.length, usersBefore, 'no account written'); assert.strictEqual(links(), 0); assert.deepStrictEqual(sent, []);
    // Silent create (no link) is still allowed under the hold.
    r = await call('POST', '/api/portal-admin/users', { email: 'silent@example.com', role: 'homeowner', property_ids: ['p-held'] });
    assert.strictEqual(r.status, 200); assert.strictEqual(r.body.magic_link, null); assert.strictEqual(links(), 0);
    // Board invitation unaffected.
    r = await call('POST', '/api/portal-admin/users', { email: 'board2@example.com', role: 'board_member', community_ids: ['c-wv'], send_invite: true });
    assert.strictEqual(r.status, 200); assert.ok(r.body.magic_link, 'board link issued');
    const boardLinks = links();

    // 2. Magic link button (copy or email), any purpose.
    r = await call('POST', '/api/portal-admin/users/u-held/magic-link', { purpose: 'login', email: true });
    assert.strictEqual(r.status, 409); assert.strictEqual(links(), boardLinks); assert.ok(!sent.includes('held@example.com'));
    r = await call('POST', '/api/portal-admin/users/u-held/magic-link', { purpose: 'invite' });
    assert.strictEqual(r.status, 409);

    // 3. Resend invite.
    r = await call('POST', '/api/portal-admin/users/u-held/resend-invite', { invited_by: 'test' });
    assert.strictEqual(r.status, 409); assert.strictEqual(links(), boardLinks); assert.ok(!sent.includes('held@example.com'));

    // 4. Bulk send, even by the owner and even with the portal ON.
    r = await call('POST', '/api/portal-admin/community/c-wv/bulk-invite', { dry_run: true });
    assert.strictEqual(r.status, 200); assert.strictEqual(r.body.community.launch_hold, true, 'the preview says the hold is on');
    r = await call('POST', '/api/portal-admin/community/c-wv/bulk-invite', { mode: 'send', preview_hash: 'h1' }, 'owner');
    assert.strictEqual(r.status, 409); assert.strictEqual(r.body.error, 'launch_hold'); assert.strictEqual(links(), boardLinks); assert.deepStrictEqual(sent, []);

    // 5. The homeowner's own sign-in request (portal on, not released): no email.
    r = await call('POST', '/api/portal/request-link', { email: 'held@example.com' });
    assert.deepStrictEqual(r, { status: 200, body: { ok: true } }); assert.ok(!sent.includes('held@example.com'));

    // 6. Released association: the same buttons work.
    r = await call('POST', '/api/portal-admin/users/u-rel/magic-link', { purpose: 'login' });
    assert.strictEqual(r.status, 200); assert.ok(r.body.magic_link);
    r = await call('POST', '/api/portal/request-link', { email: 'rel@example.com' });
    assert.ok(sent.includes('rel@example.com'), 'released association: sign-in link emailed');

    // 7. Release is owner-only; staff may only put the hold back on.
    r = await call('POST', '/api/portal-admin/community/c-wv/invitation-release', { release: true }, 'staff');
    assert.strictEqual(r.status, 403); assert.strictEqual(LH.isReleased(db.communities[0]), false);
    r = await call('POST', '/api/portal-admin/community/c-wv/invitation-release', { release: true });
    assert.strictEqual(r.status, 403, 'not signed in');
    r = await call('GET', '/api/portal-admin/community/c-wv/invitation-release');
    assert.strictEqual(r.body.held, true);
    r = await call('POST', '/api/portal-admin/community/c-wv/invitation-release', { release: true, note: 'checked' }, 'owner');
    assert.strictEqual(r.status, 200); assert.strictEqual(r.body.held, false);
    assert.strictEqual(LH.isReleased(db.communities[0]), true);
    assert.ok(db.authorization_events.some((e) => e.action_type === 'portal_invitation_release' && e.event === 'authorized' && e.authorized_by_email === 'owner@example.com' && e.authority_kind === 'in_app'), 'recorded in the owner authorization ledger');
    assert.ok(db.portal_audit_log.some((a) => a.action === 'invitation_hold_released'));
    assert.deepStrictEqual(sent.filter((t) => t === 'held@example.com'), [], 'releasing sends nothing');
    r = await call('POST', '/api/portal-admin/users/u-held/magic-link', { purpose: 'login' });
    assert.strictEqual(r.status, 200, 'released: the link is allowed');
    // A staff tile edit cannot wipe the release.
    r = await call('PATCH', '/api/portal-admin/community/c-wv/module-config', { module_config: { balance: { status: 'hidden' } } });
    assert.strictEqual(r.status, 200); assert.strictEqual(LH.isReleased(db.communities[0]), true);
    // Staff put it back on (emergency stop); links refused again.
    r = await call('POST', '/api/portal-admin/community/c-wv/invitation-release', { release: false }, 'staff');
    assert.strictEqual(r.status, 200); assert.strictEqual(r.body.held, true);
    r = await call('POST', '/api/portal-admin/users/u-held/resend-invite', {});
    assert.strictEqual(r.status, 409);
    console.log('test_portal_launch_hold: ok');
  } finally { server.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
