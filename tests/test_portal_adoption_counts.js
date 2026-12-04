// Portal adoption counts (Ed 2026-12-04): one shared counting module, seven
// separate numbers, owners counted per distinct current owner contact, and an
// invitation counted only with proof it was sent. Offline, pure fixtures.
'use strict';
const assert = require('assert');
const A = require('../lib/portal/adoption_counts');

const NOW = Date.parse('2026-12-04T12:00:00Z');
const daysAgo = (n) => new Date(NOW - n * 86400000).toISOString();

// ---- 1) Proof of an invitation send ----------------------------------------
const proof = (action, notes) => A.isInvitationSendProof({ action, notes });
assert.strictEqual(proof('invite_emailed', 'to=a@b.com'), true);
assert.strictEqual(proof('magic_link_sent', 'purpose=invite via=bulk_invite community=lopf'), true, 'bulk send');
assert.strictEqual(proof('magic_link_sent', 'via=resend id=abc'), true, 'staff resend');
assert.strictEqual(proof('magic_link_sent', 'id=3a41d7ce'), false, 'a sign-in link the person asked for is not an invitation');
assert.strictEqual(proof('magic_link_sent', null), false);
assert.strictEqual(proof('welcome_email_sent', 'request=r1 state=sent id=x'), true);
assert.strictEqual(proof('welcome_email_resent', 'request=r1 state=failed error=x'), false, 'a failed welcome is not a send');
assert.strictEqual(proof('user_invited', 'role=homeowner'), false, 'account created is not an invitation');
assert.strictEqual(proof('bulk_silent_create', 'hash=x'), false);
assert.strictEqual(proof('magic_link_generated', 'purpose=invite'), false, 'a link made but not emailed is not an invitation');
assert.strictEqual(proof('magic_link_send_failed', 'purpose=invite'), false);

// ---- 2) Email status --------------------------------------------------------
assert.strictEqual(A.emailStatus('ann@gmail.com'), 'valid');
assert.strictEqual(A.emailStatus(''), 'no_email');
assert.strictEqual(A.emailStatus('a@x.com; b@x.com'), 'multiple_emails');
assert.strictEqual(A.emailStatus('not-an-email'), 'invalid_email');
assert.strictEqual(A.emailStatus('noemail@gmail.com'), 'placeholder');
assert.strictEqual(A.emailStatus('test@test.com'), 'placeholder');
assert.strictEqual(A.emailStatus('owner@example.com'), 'placeholder');
assert.strictEqual(A.emailStatus('office@somepm.com'), 'management_inbox');

// ---- 3) The counts ----------------------------------------------------------
// Lots p1..p6 live. p7 was excluded, so it is not passed in (loader filters it).
const properties = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'].map((id, i) => ({ id, street_address: `${i + 1} Oak` }));
const ownerships = [
  { property_id: 'p1', contact_id: 'cMulti' },  // multi-lot owner: p1 + p2
  { property_id: 'p2', contact_id: 'cMulti' },
  { property_id: 'p3', contact_id: 'cJoint1' }, // joint owners on p3, one household inbox
  { property_id: 'p3', contact_id: 'cJoint2' },
  { property_id: 'p4', contact_id: 'cShareA' }, // unrelated owners sharing one inbox
  { property_id: 'p5', contact_id: 'cShareB' },
  { property_id: 'p7', contact_id: 'cGone' },   // excluded lot: not counted
  // p6 has no current owner
];
const residencies = [
  { property_id: 'p1', contact_id: 'cMulti', residency_type: 'owner_occupied' },
  { property_id: 'p2', contact_id: 'cTenant', residency_type: 'renter' },
  { property_id: 'p5', contact_id: 'cShareB', residency_type: 'renter' }, // an owner is never a tenant
];
const contacts = [
  { id: 'cMulti', full_name: 'Mia Multi', primary_email: 'mia@gmail.com' },
  { id: 'cJoint1', full_name: 'Jo One', primary_email: 'home@gmail.com' },
  { id: 'cJoint2', full_name: 'Jo Two', primary_email: 'Home@Gmail.com ' },
  { id: 'cShareA', full_name: 'Sam A', primary_email: 'shared@gmail.com' },
  { id: 'cShareB', full_name: 'Sue B', primary_email: 'shared@gmail.com' },
  { id: 'cTenant', full_name: 'Tia Tenant', primary_email: 'tia@gmail.com' },
  { id: 'cGone', full_name: 'Gone', primary_email: 'gone@gmail.com' },
];
const portalUsers = [
  // Mia: silently created, signed in 3 days ago, never emailed an invitation.
  { id: 'uMulti', contact_id: 'cMulti', email: 'mia@gmail.com', status: 'active', first_login_at: daysAgo(40), last_login_at: daysAgo(3), login_count: 4 },
  // Jo One: invited by email (provider accepted), never signed in.
  { id: 'uJoint1', contact_id: 'cJoint1', email: 'home@gmail.com', status: 'invited' },
  // Sam A: account created silently, no email, never signed in.
  { id: 'uShareA', contact_id: 'cShareA', email: 'shared@gmail.com', status: 'invited', invited_at: daysAgo(5), invited_by: 'portal-silent-create' },
  // Sue B: account revoked.
  { id: 'uShareB', contact_id: 'cShareB', email: 'other@gmail.com', status: 'revoked', first_login_at: daysAgo(100), last_login_at: daysAgo(90) },
  // Tenant account, matched by email + a lot grant (no contact link).
  { id: 'uTenant', contact_id: null, email: 'TIA@gmail.com', status: 'active', first_login_at: daysAgo(10), last_login_at: daysAgo(10) },
  // A former owner still holding a grant on p4.
  { id: 'uFormer', contact_id: 'cFormer', email: 'former@gmail.com', status: 'active', last_login_at: daysAgo(200) },
];
const grants = [
  { portal_user_id: 'uMulti', property_id: 'p1' }, { portal_user_id: 'uMulti', property_id: 'p2' },
  { portal_user_id: 'uJoint1', property_id: 'p3' },
  { portal_user_id: 'uShareA', property_id: 'p4' },
  { portal_user_id: 'uTenant', property_id: 'p2' },
  { portal_user_id: 'uFormer', property_id: 'p4' },
  { portal_user_id: 'uShareB', property_id: 'p5' },
  { portal_user_id: 'uOther', property_id: 'pElsewhere' }, // a lot in another association
];
// Jo Two's account exists only in another association: not an account here.
portalUsers.push({ id: 'uOther', contact_id: 'cJoint2', email: 'home@gmail.com', status: 'active', last_login_at: daysAgo(1), first_login_at: daysAgo(1) });
// A board member reaching this association through membership, not a lot grant.
ownerships.push({ property_id: 'p6', contact_id: 'cBoard' });
contacts.push({ id: 'cBoard', full_name: 'Bea Board', primary_email: 'bea@gmail.com' });
portalUsers.push({ id: 'uBoard', contact_id: 'cBoard', email: 'bea@gmail.com', role: 'board_member', status: 'active' });
const members = [{ portal_user_id: 'uBoard' }];
const auditRows = [
  { portal_user_id: 'uJoint1', action: 'invite_emailed', notes: 'to=home@gmail.com', occurred_at: daysAgo(2) },
  { portal_user_id: 'uShareA', action: 'user_invited', notes: 'role=homeowner', occurred_at: daysAgo(5) },
  { portal_user_id: 'uMulti', action: 'magic_link_sent', notes: 'id=abc', occurred_at: daysAgo(3) }, // self-requested sign-in
];

const r = A.computeAdoption({ properties, ownerships, residencies, contacts, portalUsers, grants, members, auditRows }, { now: NOW });
assert.deepStrictEqual(r.summary, {
  total_properties: 6,
  current_owners: 6,        // Mia once (2 lots), Jo One + Jo Two (joint), Sam, Sue, Bea. Not the tenant, not the excluded lot.
  owners_valid_email: 4,    // Mia, both joint owners (household inbox), Bea; Sam and Sue share an inbox but are unrelated
  accounts_created: 4,      // Mia, Jo One, Sam, Bea (membership). Sue's is revoked; Jo Two's is in another association.
  invitations_sent: 1,      // only Jo One has proof; Sam's silent create and Mia's self-requested link do not count
  owners_logged_in: 1,      // Mia
  active_30d: 1,            // Mia (3 days ago)
}, 'seven separate counts');
assert.strictEqual(r.detail.multi_lot_owners, 1);
assert.strictEqual(r.detail.lots_with_joint_owners, 1);
assert.strictEqual(r.detail.lots_without_owner, 0);
assert.strictEqual(r.detail.email_status.shared_unrelated, 2);
assert.strictEqual(r.detail.accounts_created_not_invited, 3, 'Mia, Sam, Bea: account exists, no invitation sent');
assert.strictEqual(r.detail.owners_with_revoked_account_only, 1, 'Sue');
assert.strictEqual(r.detail.tenants, 1, 'Tia only; an owner with a renter row is still an owner');
assert.strictEqual(r.detail.tenants_with_account, 1, 'tenant matched by email + lot grant, case-insensitive');
assert.strictEqual(r.detail.accounts_not_current_owner, 1, 'the former owner');

const row = (cid) => r.rows.find((x) => x.contact_id === cid);
assert.strictEqual(r.rows.filter((x) => x.relationship === 'owner').length, 6, 'one row per owner, not per lot');
assert.deepStrictEqual(row('cMulti').lots.map((l) => l.property_id), ['p1', 'p2']);
assert.strictEqual(row('cMulti').invite_sent_at, null);
assert.strictEqual(row('cJoint1').invite_sent_at, daysAgo(2));
assert.strictEqual(row('cJoint2').portal_user_id, null, 'a joint owner does not inherit the other owner\'s account');
assert.strictEqual(row('cTenant').relationship, 'tenant');
assert.strictEqual(row('cGone'), undefined, 'owner of an excluded lot is not shown');

// Active window edge: exactly 30 days counts, 31 does not.
const edge = (d) => A.computeAdoption({
  properties: [{ id: 'p1' }], ownerships: [{ property_id: 'p1', contact_id: 'c' }], contacts: [{ id: 'c', primary_email: 'c@gmail.com' }],
  portalUsers: [{ id: 'u', contact_id: 'c', status: 'active', first_login_at: daysAgo(d), last_login_at: daysAgo(d) }],
  grants: [{ portal_user_id: 'u', property_id: 'p1' }],
}, { now: NOW }).summary.active_30d;
assert.strictEqual(edge(30), 1);
assert.strictEqual(edge(31), 0);

// A three-owner inbox where only two co-own is unrelated for all three.
const tri = A.computeAdoption({
  properties: [{ id: 'p1' }, { id: 'p2' }],
  ownerships: [{ property_id: 'p1', contact_id: 'a' }, { property_id: 'p1', contact_id: 'b' }, { property_id: 'p2', contact_id: 'c' }],
  contacts: ['a', 'b', 'c'].map((id) => ({ id, primary_email: 'x@gmail.com' })),
}, { now: NOW });
assert.strictEqual(tri.summary.owners_valid_email, 0);

// Empty association.
assert.deepStrictEqual(A.computeAdoption({}, { now: NOW }).summary,
  { total_properties: 0, current_owners: 0, owners_valid_email: 0, accounts_created: 0, invitations_sent: 0, owners_logged_in: 0, active_30d: 0 });

// ---- 4) One counting module: the adoption endpoint must use it ---------------
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'api', 'portal_admin.js'), 'utf8');
const route = src.slice(src.indexOf("'/community/:communityId/adoption'"), src.indexOf("'/community/:communityId/bulk-invite'"));
assert.ok(/adoption_counts/.test(route), 'the adoption endpoint reads lib/portal/adoption_counts');
assert.ok(!/logged_in_ever\s*\+\+|active_30d\s*\+\+|invited\s*\+\+/.test(route), 'the endpoint does not count on its own');

console.log('test_portal_adoption_counts: all assertions passed');
