#!/usr/bin/env node
// ============================================================================
// tests/test_broadcast_controls.js  (Ed 2026-12-04, corrective release controls)
// ----------------------------------------------------------------------------
// No database, no network. Proves:
//   - the master switch (BROADCAST_RELEASE) is off by default and, while off,
//     only demo associations can be approved or released
//   - approval authority is configuration (BROADCAST_APPROVERS): owner by
//     default, delegable to staff or an AI persona, never self-approval
//   - legacy (old Email Blast) campaigns never resume or release on their own
//   - the scheduler is dormant while off or while the tables are missing,
//     and logs the missing tables once, not on every sweep
//   - an approval is bound to the exact content, recipients and channels
// ============================================================================
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost:54321';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'test-key';
delete process.env.BROADCAST_RELEASE;
delete process.env.BROADCAST_APPROVERS;
delete process.env.BROADCAST_APPROVAL_SCOPE;

const assert = require('assert');
const C = require('../lib/comms/broadcast/controls');
const Ap = require('../lib/comms/broadcast/approve');
const P = require('../lib/comms/broadcast/policy');
const S = require('../lib/comms/broadcast/send');
const { OWNER_EMAIL } = require('../lib/auth/owner_email');

let pass = 0, fail = 0;
const tests = [];
const check = (name, fn) => tests.push([name, fn]);

const REAL = { id: 'r1', name: 'Waterview', is_demo: false };
const DEMO = { id: 'dc100000-0000-4000-a000-000000000000', name: 'Drama Creek Estates', is_demo: true };
const OWNER = { kind: 'user', id: 'u-owner', name: 'Owner', email: OWNER_EMAIL, is_owner: true };
const STAFF = { kind: 'user', id: 'u-staff', name: 'Staff', email: 'staff.person@bedrocktx.com', is_owner: false };
const AUTH = { id: 'da-1', persona: 'amanda', action_class: 'broadcast_approval', version: 1, conditions: {} };
const AMANDA = { kind: 'persona', persona: 'amanda', authority: AUTH };
const AMANDA_NO_GRANT = { kind: 'persona', persona: 'amanda' };
const AA = require('../lib/comms/broadcast/amanda_approval');

// ---- release switch
check('switch: off by default (unset, blank, anything but "on")', () => {
  for (const v of [undefined, '', 'off', 'true', '1', 'yes']) assert.strictEqual(C.releaseMode({ BROADCAST_RELEASE: v }), 'off', String(v));
  assert.strictEqual(C.releaseMode({ BROADCAST_RELEASE: 'ON' }), 'on');
});
check('switch off: a real association is refused, a demo association is allowed', () => {
  assert.strictEqual(C.releaseAllowedFor(REAL, {}).allowed, false);
  assert.match(C.releaseAllowedFor(REAL, {}).reason, /not released/);
  assert.deepStrictEqual(C.releaseAllowedFor(DEMO, {}), { allowed: true, mode: 'demo_only', demo: true });
  assert.strictEqual(C.releaseAllowedFor(null, {}).allowed, false);
  assert.strictEqual(C.releaseAllowedFor({ ...REAL, is_demo: 'true' }, {}).allowed, false, 'only boolean true counts as demo');
});
check('switch on: a real association is allowed', () => {
  assert.strictEqual(C.releaseAllowedFor(REAL, { BROADCAST_RELEASE: 'on' }).allowed, true);
});

// ---- approvers
check('approvers: default is the owner only', () => {
  assert.deepStrictEqual(C.approverEntries({}), [OWNER_EMAIL]);
  assert.strictEqual(C.canApprove(OWNER, {}, {}).allowed, true);
  assert.strictEqual(C.canApprove(STAFF, {}, {}).reason, 'not_an_approver');
  assert.strictEqual(C.canApprove(AMANDA_NO_GRANT, {}, {}).reason, 'not_an_approver');
  assert.strictEqual(C.canApprove(null, {}, {}).allowed, false);
});
check('approvers: staff by configuration; Amanda only under an active delegated authority', () => {
  const env = { BROADCAST_APPROVERS: `${OWNER_EMAIL}, Staff.Person@bedrocktx.com ,persona:amanda` };
  assert.strictEqual(C.canApprove(STAFF, {}, env).allowed, true);
  assert.strictEqual(C.canApprove(AMANDA_NO_GRANT, {}, env).allowed, false, 'an env entry never grants an AI teammate');
  assert.strictEqual(C.canApprove(AMANDA, {}, {}).allowed, true, 'the delegated authority row grants');
  assert.strictEqual(C.canApprove({ ...AMANDA, authority: { ...AUTH, revoked_at: '2026-12-05' } }, {}, {}).allowed, false, 'revoked');
  assert.strictEqual(C.canApprove({ ...AMANDA, authority: { ...AUTH, action_class: 'routine_correspondence' } }, {}, {}).allowed, false, 'other class');
  assert.strictEqual(C.canApprove({ kind: 'persona', persona: 'claire', authority: AUTH }, {}, env).allowed, false);
  // delegating without the owner removes the owner (it is the list, nothing implicit)
  assert.strictEqual(C.canApprove(OWNER, {}, { BROADCAST_APPROVERS: 'staff.person@bedrocktx.com' }).allowed, false);
});
check('approvers: nobody approves their own broadcast, except the owner', () => {
  const env = { BROADCAST_APPROVERS: `${OWNER_EMAIL},staff.person@bedrocktx.com` };
  assert.strictEqual(C.canApprove(STAFF, { created_by_user_id: 'u-staff' }, env).reason, 'cannot_approve_own_broadcast');
  assert.strictEqual(C.canApprove(AMANDA, { prepared_by_persona: 'Amanda' }, env).reason, 'cannot_approve_own_broadcast');
  assert.strictEqual(C.canApprove(OWNER, { created_by_user_id: 'u-owner' }, env).allowed, true);
});
check('approval scope: every broadcast by default', () => {
  assert.strictEqual(C.approvalScope({}), 'all');
  assert.strictEqual(C.approvalScope({ BROADCAST_APPROVAL_SCOPE: 'policy' }), 'policy');
  assert.strictEqual(C.approvalScope({ BROADCAST_APPROVAL_SCOPE: 'none' }), 'all', 'unknown values fail closed');
});

// ---- legacy
check('legacy: unbound sending/scheduled/approved campaigns are legacy; bound ones and drafts are not', () => {
  for (const st of ['sending', 'scheduled', 'approved', 'partial_failure']) assert.strictEqual(C.isLegacy({ status: st }), true, st);
  assert.strictEqual(C.isLegacy({ status: 'sending', approved_preview_hash: 'h' }), false);
  assert.strictEqual(C.isLegacy({ status: 'scheduled', submitted_preview_hash: 'h' }), false);
  assert.strictEqual(C.isLegacy({ status: 'draft' }), false);
  assert.strictEqual(C.isLegacy(null), false);
});

// ---- dormancy
function throwingDb() { return { from() { throw new Error('the scheduler queried while it should be dormant'); } }; }
function fakeDb(result, calls) {
  const chain = { select() { return chain; }, in() { return chain; }, order() { return chain; }, limit() { calls.n++; return Promise.resolve(result); } };
  return { from() { return chain; } };
}
check('dormant: release off means rearm and sweep run no query at all', async () => {
  C._resetDormancy();
  const r = await S.rearm(throwingDb(), { env: {} });
  assert.deepStrictEqual(r, { skipped: 'release_off', dormant: true });
  const s = await S.sweep(throwingDb(), { env: {} });
  assert.strictEqual(s.dormant, true);
});
check('dormant: migration missing is logged once, then no queries until the recheck window', async () => {
  C._resetDormancy();
  const calls = { n: 0 }, warns = [];
  const orig = console.warn; console.warn = (m) => warns.push(m);
  try {
    const db = fakeDb({ data: null, error: { message: 'permission denied for table email_campaigns' } }, calls);
    const env = { BROADCAST_RELEASE: 'on' };
    assert.strictEqual((await S.rearm(db, { env })).skipped, 'tables_missing');
    for (let i = 0; i < 5; i++) assert.strictEqual((await S.rearm(db, { env })).skipped, 'tables_missing');
    assert.strictEqual(calls.n, 1, 'one query, then dormant');
    assert.strictEqual(warns.filter((w) => /tables not ready/.test(w)).length, 1, 'one log line');
    assert.strictEqual(C.tablesKnownMissing(Date.now() + 7 * 3600 * 1000), false, 'rechecks after 6h');
  } finally { console.warn = orig; C._resetDormancy(); }
});
check('legacy: the scheduler never resumes or arms a legacy campaign', async () => {
  C._resetDormancy();
  const calls = { n: 0 };
  const orig = console.warn; console.warn = () => {};
  try {
    const db = fakeDb({ data: [{ id: 'old1', status: 'sending' }, { id: 'old2', status: 'scheduled', scheduled_for: new Date().toISOString() }], error: null }, calls);
    const r = await S.rearm(db, { env: { BROADCAST_RELEASE: 'on' } });
    assert.deepStrictEqual(r, { armed: 0, resumed: 0, legacy: 2 });
  } finally { console.warn = orig; }
});

// ---- approval is bound to content, recipients and channels
const BASE = { id: 'c1', status: 'pending_approval', subject_template: 'Pool opens', body_html_template: '<p>Hi</p>', channels: ['email'],
  notice_class: 'optional', scope: 'single_community', target_community_id: DEMO.id, created_by_user_id: 'u-staff' };
const ROWS = [{ channel: 'email', contact_id: 'k1', property_id: 'p1', email: 'delivered@resend.dev', status: 'queued' }];
check('hash: changes with the message, the recipients, the channels and the portal presentation', () => {
  const h = P.previewHash(BASE, ROWS);
  assert.notStrictEqual(P.previewHash({ ...BASE, body_html_template: '<p>Hi!</p>' }, ROWS), h, 'body');
  assert.notStrictEqual(P.previewHash({ ...BASE, subject_template: 'Pool opens Monday' }, ROWS), h, 'subject');
  assert.notStrictEqual(P.previewHash(BASE, [...ROWS, { channel: 'email', contact_id: 'k2', property_id: 'p2', email: 'x@y.com', status: 'queued' }]), h, 'added recipient');
  assert.notStrictEqual(P.previewHash(BASE, [{ ...ROWS[0], email: 'other@y.com' }]), h, 'changed address');
  assert.notStrictEqual(P.previewHash(BASE, [{ ...ROWS[0], status: 'suppressed', suppression_reason: 'opted_out' }]), h, 'exclusion');
  assert.notStrictEqual(P.previewHash({ ...BASE, channels: ['email', 'portal'] }, ROWS), h, 'channels');
  assert.notStrictEqual(P.previewHash({ ...BASE, portal_pinned: true }, ROWS), h, 'pinned');
  assert.notStrictEqual(P.previewHash({ ...BASE, attachments: [{ storage_path: 'a', filename: 'f.pdf', sha256: '1' }] },
    ROWS), P.previewHash({ ...BASE, attachments: [{ storage_path: 'a', filename: 'f.pdf', sha256: '2' }] }, ROWS), 'attachment bytes');
  assert.strictEqual(P.previewHash({ ...BASE }, [...ROWS]), h, 'same content and recipients: same hash');
});

function previewFor(c, comms, rows = ROWS) {
  return { preview_hash: P.previewHash(c, rows), cross_check: { ok: true }, wording_problems: [], communities: comms, counts: { email: { will_send: rows.length }, portal: { lots: 0 } } };
}
check('approve: refused for a real association while the switch is off, even for the owner', () => {
  const p = previewFor({ ...BASE, target_community_id: 'r1' }, [REAL]);
  const r = Ap.checkApproval({ ...BASE, target_community_id: 'r1' }, OWNER, p, p.preview_hash, {});
  assert.strictEqual(r.error, 'broadcast_release_off');
});
check('approve: Drama Creek allowed while off; a stale preview hash is refused', () => {
  const p = previewFor(BASE, [DEMO]);
  assert.strictEqual(Ap.checkApproval(BASE, OWNER, p, p.preview_hash, {}).ok, true);
  assert.strictEqual(Ap.checkApproval(BASE, OWNER, p, 'stale', {}).error, 'preview_changed');
  assert.strictEqual(Ap.checkApproval(BASE, STAFF, p, p.preview_hash, {}).error, 'not_an_approver');
  assert.strictEqual(Ap.checkApproval({ ...BASE, status: 'draft' }, OWNER, p, p.preview_hash, {}).error, 'not_pending_approval');
  assert.strictEqual(Ap.checkApproval(BASE, OWNER, { ...p, cross_check: { ok: false } }, p.preview_hash, {}).error, 'roster_cross_check_failed');
  assert.strictEqual(Ap.checkApproval(BASE, OWNER, { ...p, communities: [] }, p.preview_hash, {}).error, 'broadcast_release_off', 'no communities fails closed');
});
check('approve: the written row records the exact hash and exactly one approver', async () => {
  const p = previewFor(BASE, [DEMO]);
  let written = null; const audits = []; const released = [];
  const chain = { update(x) { written = x; return chain; }, eq() { return chain; }, select() { return chain; }, single() { return Promise.resolve({ data: { ...BASE, ...written }, error: null }); } };
  const db = { from() { return chain; } };
  const out = await Ap.approve(BASE, AMANDA, p.preview_hash, { supabase: db, preview: p, audit: async (...a) => audits.push(a),
    send: { arm() {}, release: async (id) => released.push(id) }, env: {} });
  assert.strictEqual(out.ok, true);
  assert.strictEqual(written.approved_preview_hash, p.preview_hash);
  assert.strictEqual(written.approved_by_persona, 'amanda');
  assert.strictEqual(written.approved_by_user_id, null);
  assert.match(written.approved_by_name, /Amanda \(AI, standing authority\)/);
  assert.strictEqual(audits[0][2], 'broadcast_approved');
  await new Promise((r) => setImmediate(r));
  assert.deepStrictEqual(released, ['c1']);
});

// ---- Amanda's standing broadcast authority (delegated_authorities, disabled until granted)
check('amanda: not granted means nothing happens (no row)', async () => {
  const Mod = require('module'); const orig = Mod._load;
  Mod._load = function (req, parent, isMain) { if (String(req).endsWith('authorization/standing')) return { covers: async () => null }; return orig.apply(this, arguments); };
  try {
    const r = await AA.reviewSubmitted({}, { ...BASE }, { previewOf: () => { throw new Error('should not preview'); }, send: {} });
    assert.deepStrictEqual(r, { skipped: 'not_granted' });
  } finally { Mod._load = orig; }
});
check('amanda: never statutory, never her own, portfolio-wide and limits per the authority row', () => {
  const pv = { counts: { email: { will_send: 120 } } };
  assert.deepStrictEqual(AA.withinAuthority(BASE, pv, AUTH), { ok: true, reasons: [] });
  assert.ok(AA.withinAuthority({ ...BASE, notice_class: 'essential_statutory' }, pv, { ...AUTH, conditions: { notice_classes: ['essential_statutory'] } }).reasons.includes('statutory_notice_needs_a_person'));
  assert.ok(AA.withinAuthority({ ...BASE, prepared_by_persona: 'amanda' }, pv, AUTH).reasons.includes('prepared_by_amanda'));
  assert.ok(AA.withinAuthority({ ...BASE, scope: 'all_communities' }, pv, AUTH).reasons.includes('portfolio_wide_not_delegated'));
  assert.strictEqual(AA.withinAuthority({ ...BASE, scope: 'all_communities' }, pv, { ...AUTH, conditions: { allow_all_communities: true } }).ok, true);
  assert.ok(AA.withinAuthority(BASE, pv, { ...AUTH, conditions: { max_email_recipients: 100 } }).reasons[0].startsWith('over_delegated_limit'));
  assert.ok(AA.withinAuthority({ ...BASE, notice_class: 'essential_association' }, pv, { ...AUTH, conditions: { notice_classes: ['optional'] } }).reasons[0].startsWith('notice_class_not_delegated'));
  assert.deepStrictEqual(AA.withinAuthority(BASE, pv, null), { ok: false, reasons: ['not_granted'] });
});

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); pass++; console.log('  ✓ ' + name); } catch (e) { fail++; console.log('  ✗ ' + name + '\n      ' + e.message); }
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
