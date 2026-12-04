// Portal launch controls (Ed 2026-11-21, LOPF rollout).
const assert = require('assert');
const { renderInviteEmail } = require('../lib/email/portal_invite');
const fa = require('../lib/portal/financial_access');

// Invites promise only what the association shows. Fail-closed by default.
const line = (o) => renderInviteEmail({ toName: 'Pat Lee', communityName: 'Sample', magicLink: 'https://x/y', role: 'homeowner', ...o }).text;
assert.ok(!/balance|payment/i.test(line({})), 'no balance or payment promise by default');
assert.ok(/account balance/.test(line({ balance: true })) && !/pay your annual assessment/.test(line({ balance: true })));
assert.ok(/pay your annual assessment/.test(line({ balance: true, payments: true })));
assert.ok(!/pay your annual assessment/.test(line({ payments: true })), 'payments are never promised without balances');

// The stamp cannot be forged or wiped by an ordinary config write.
const stamped = { balance: { status: 'live' }, homeowner_financials: { verified_at: '2026-11-21T00:00:00Z', verified_by: 'owner@example.com' } };
let next = fa.carryFinancialStamp(stamped, { balance: { status: 'live' }, compliance: { status: 'live' } });
assert.deepStrictEqual(next.homeowner_financials, stamped.homeowner_financials, 'a full replace keeps the stamp');
next = fa.carryFinancialStamp({ balance: { status: 'live' } }, { balance: { status: 'live' }, homeowner_financials: { verified_at: 'x', verified_by: 'forged' } });
assert.strictEqual(next.homeowner_financials, undefined, 'a tile edit cannot forge a stamp');
assert.strictEqual(fa.decideFinancialAccess({ portal_module_config: next }).balance, false);

// The owner switch: balances on with payments still off; off removes both.
const on = fa.balancesOnConfig({ compliance: { status: 'live' } }, { verifiedBy: 'owner@example.com', note: 'AR tied', at: '2026-11-21T00:00:00Z' });
let d = fa.decideFinancialAccess({ portal_module_config: on, stripe_connected_account_id: 'acct_1', stripe_onboarding_status: 'enabled' });
assert.deepStrictEqual([d.balance, d.payments, d.reason], [true, false, 'payments_off'], 'balances on never turns payments on');
assert.strictEqual(on.compliance.status, 'live', 'other tiles untouched');
const off = fa.balancesOffConfig(on);
d = fa.decideFinancialAccess({ portal_module_config: off });
assert.deepStrictEqual([d.balance, d.payments], [false, false]);
assert.strictEqual(off.homeowner_financials, undefined);

console.log('test_portal_launch: ok');

// Server-side portal gate: only lots in an open association; fail-closed.
(async () => {
  const { isOpenCommunity, openPropertyIds } = require('../lib/portal/portal_open');
  assert.ok(isOpenCommunity({ portal_active: true }) && isOpenCommunity({ is_demo: true }));
  assert.ok(!isOpenCommunity({ portal_active: false }) && !isOpenCommunity(null));
  const fake = (rows, error = null) => ({ from: () => ({ select: () => ({ in: async () => ({ data: rows, error }) }) }) });
  const open = await openPropertyIds(fake([
    { id: 'lopf-lot', communities: { portal_active: false, is_demo: false } },
    { id: 'wv-lot', communities: { portal_active: true, is_demo: false } },
  ]), ['lopf-lot', 'wv-lot']);
  assert.deepStrictEqual([...open], ['wv-lot'], 'a closed association serves nothing');
  assert.strictEqual((await openPropertyIds(fake(null, { message: 'down' }), ['wv-lot'])).size, 0, 'lookup failure = closed');
  const fs = require('fs');
  const portal = fs.readFileSync(require('path').join(__dirname, '..', 'api', 'portal.js'), 'utf8');
  assert.ok(portal.includes("const openProps = linked.filter((p) => isOpenCommunity(p.communities, user.id));"), 'every data route via resolveScopedProperty is gated');
  // Messages: unrevoked grants, open association and current ownership, one shared helper (Ed 2026-12-01).
  assert.ok(portal.includes("propertyIds = await require('../lib/portal/owner_access').portalPropertyIds(supabase, user);"), 'messages use the shared access check');
  const oa = fs.readFileSync(require('path').join(__dirname, '..', 'lib', 'portal', 'owner_access.js'), 'utf8');
  assert.ok(/\.eq\('portal_user_id', u\.id\)\.is\('revoked_at', null\)/.test(oa) && oa.includes('openPropertyIds(supabase, linked, u.id)'), 'messages ignore revoked access and closed associations');
  assert.ok(portal.includes("openPropertyIds(supabase, props.map((p) => p.id), user.id)"), '/me gates with the signed-in user (pilot)');
  assert.ok(portal.includes("isPilotUser(community, user.id)"), '/me opens the portal for a pilot user only');
  // The homeowner (messages) scope gates in lib/portal/owner_access.js portalPropertyIds, with the signed-in user (pilot).
  assert.ok(oa.includes('openPropertyIds(supabase, linked, u.id)'), 'homeowner scope gates with the signed-in user (pilot)');
  console.log('test_portal_launch (server gate): ok');
})().catch((e) => { console.error(e); process.exit(1); });
