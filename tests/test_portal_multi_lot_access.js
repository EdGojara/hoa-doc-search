// Multi-property ownership verification (Ed 2026-12-01): "Verify multi-property
// ownership before granting access to multiple properties."
// A portal account's first lot is served as before; each second or later lot only
// with a verified identity link (the lot's own account email, a verified owner
// record, a staff same-person decision, or a recorded identity match). A name
// match alone never counts. Unverified lots are inert; nothing is changed.
'use strict';
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://127.0.0.1:9';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const assert = require('assert');
const { makeFake, portalJoins } = require('./fixtures/fake_supabase_portal');
const ML = require('../lib/portal/multi_lot_access');
const PO = require('../lib/portal/portal_open');

const open = { portal_active: true, is_demo: false, portal_module_config: {} };
function freshDb() {
  return {
    communities: [{ id: 'c1', name: 'Assoc', ...open }, { id: 'c-ew', name: 'Eaglewood', slug: 'eaglewood', ...open }],
    properties: ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'S'].map((x, i) => ({ id: 'p' + x, community_id: 'c1', street_address: `${i + 1} ${x} St`, vantaca_account_id: 'acct' + x })),
    portal_users: [
      { id: 'u1', email: 'one@example.com', full_name: 'Pat Same', role: 'homeowner', contact_id: 'k1', status: 'invited' },
      { id: 'u2', email: 'two@example.com', full_name: 'Verified Owner', role: 'homeowner', contact_id: 'k2', status: 'invited' },
      { id: 'u3', email: 'three@example.com', full_name: 'Matched Owner', role: 'homeowner', contact_id: 'k3', status: 'invited' },
      { id: 'u4', email: 'four@example.com', full_name: 'Single Lot', role: 'homeowner', contact_id: 'k4', status: 'invited' },
    ],
    portal_user_properties: [
      { portal_user_id: 'u1', property_id: 'pA', granted_at: '2026-11-01T00:00:00Z', revoked_at: null },
      { portal_user_id: 'u1', property_id: 'pB', granted_at: '2026-11-02T00:00:00Z', revoked_at: null },
      { portal_user_id: 'u1', property_id: 'pC', granted_at: '2026-11-02T00:00:00Z', revoked_at: null },
      { portal_user_id: 'u1', property_id: 'pD', granted_at: '2026-11-02T00:00:00Z', revoked_at: null },
      { portal_user_id: 'u1', property_id: 'pE', granted_at: '2026-11-02T00:00:00Z', revoked_at: null },
      { portal_user_id: 'u2', property_id: 'pF', granted_at: '2026-11-01T00:00:00Z', revoked_at: null },
      { portal_user_id: 'u2', property_id: 'pG', granted_at: '2026-11-02T00:00:00Z', revoked_at: null },
      { portal_user_id: 'u3', property_id: 'pH', granted_at: '2026-11-01T00:00:00Z', revoked_at: null },
      { portal_user_id: 'u3', property_id: 'pI', granted_at: '2026-11-02T00:00:00Z', revoked_at: null },
      { portal_user_id: 'u4', property_id: 'pS', granted_at: '2026-11-01T00:00:00Z', revoked_at: null },
    ],
    contacts: [
      { id: 'k1', full_name: 'Pat Same', primary_email: 'one@example.com', vantaca_account_id: null, data_verified_at: null },
      // Vantaca's own record for lot B carries the sign-in email.
      { id: 'kB', full_name: 'Pat Same', primary_email: 'ONE@example.com ', vantaca_account_id: 'acctB' },
      // Vantaca's record for lot D has another email: a name match only.
      { id: 'kD', full_name: 'Pat Same', primary_email: 'someone-else@example.com', vantaca_account_id: 'acctD' },
      { id: 'k2', full_name: 'Verified Owner', primary_email: 'two@example.com', data_verified_at: '2026-06-02T00:00:00Z', verified_source: 'template_import' },
      { id: 'k3', full_name: 'Matched Owner', primary_email: 'three@example.com' },
      { id: 'k3b', full_name: 'Matched Owner', primary_email: 'other3@example.com' },
      { id: 'k4', full_name: 'Single Lot', primary_email: 'four@example.com' },
    ],
    contact_methods: [],
    property_ownerships: [
      ...['A', 'B', 'C', 'D', 'E'].map((x) => ({ id: 'o1' + x, contact_id: 'k1', property_id: 'p' + x, end_date: null, source: 'import_canyon_gate', tenure_id: null })),
      { id: 'o2F', contact_id: 'k2', property_id: 'pF', end_date: null, source: 'import_waterview', tenure_id: null },
      { id: 'o2G', contact_id: 'k2', property_id: 'pG', end_date: null, source: 'import_waterview', tenure_id: null },
      { id: 'o3H', contact_id: 'k3', property_id: 'pH', end_date: null, source: 'import', tenure_id: null },
      { id: 'o3I', contact_id: 'k3b', property_id: 'pI', end_date: null, source: 'import', tenure_id: null },
      { id: 'o4S', contact_id: 'k4', property_id: 'pS', end_date: null, source: 'import', tenure_id: null },
    ],
    ownership_tenures: [],
    identity_verifications: [{ id: 'iv1', contact_id_1: 'k3b', contact_id_2: 'k3', result: 'same_person' }],
    portal_lot_identity_decisions: [
      { id: 'd1', contact_id: 'k1', property_id: 'pC', result: 'same_person', basis: 'deed names Pat Same on lot C', decided_by_name: 'Staffer', decided_at: '2026-12-01', superseded_at: null },
      { id: 'd2', contact_id: 'k1', property_id: 'pE', result: 'not_same_person', basis: 'deed names a different owner', decided_by_name: 'Staffer', decided_at: '2026-12-01', superseded_at: null },
      { id: 'd0', contact_id: 'k1', property_id: 'pD', result: 'same_person', basis: 'superseded earlier decision', decided_by_name: 'Staffer', decided_at: '2026-11-30', superseded_at: '2026-12-01' },
    ],
  };
}

(async () => {
  let db = freshDb(); let sb = makeFake(db, { joins: portalJoins() });

  // ---- one account, five lots ----
  const r1 = await ML.evaluateUser(sb, 'u1');
  const byId = Object.fromEntries(r1.grouping.lots.map((l) => [l.property_id, l]));
  // Primary = the lot whose own account email matches (B), ahead of the earliest grant (A).
  assert.strictEqual(r1.grouping.primary_property_id, 'pB', 'the lot with its own account email is the primary');
  assert.deepStrictEqual(byId.pB.basis, ['account_email']);
  assert.strictEqual(byId.pA.inert, true, 'A: same contact by import name only, no evidence: inert');
  assert.deepStrictEqual(byId.pC.basis, ['staff_decision']); assert.strictEqual(byId.pC.inert, false);
  assert.strictEqual(byId.pD.inert, true, 'D: Vantaca record for D has a different email; a superseded decision does not count');
  assert.strictEqual(byId.pE.inert, true); assert.strictEqual(byId.pE.refused, true, 'E: staff said not the same person');
  assert.deepStrictEqual([...r1.inert].sort(), ['pA', 'pD', 'pE']);

  // servableLotIds / openPropertyIds / dropInertGrants all agree.
  assert.deepStrictEqual([...(await ML.servableLotIds(sb, 'u1', ['pA', 'pB', 'pC', 'pD', 'pE']))].sort(), ['pB', 'pC']);
  assert.deepStrictEqual([...(await PO.openPropertyIds(sb, ['pA', 'pB', 'pC', 'pD', 'pE'], 'u1'))].sort(), ['pB', 'pC'], 'every route gate that asks portal_open drops inert lots');
  assert.deepStrictEqual([...(await PO.openPropertyIds(sb, ['pD'], 'u1'))], [], 'asking about one inert lot alone: still not open');
  const grantRows = [{ property_id: 'pA' }, { property_id: 'pB' }, { property_id: 'pC' }, { property_id: 'pD' }];
  await ML.dropInertGrants(sb, 'u1', grantRows);
  assert.deepStrictEqual(grantRows.map((g) => g.property_id), ['pB', 'pC'], 'resolveScopedProperty drops them in place');

  // Owner record verified (staff-verified contact) -> every lot of that contact is verified.
  const r2 = await ML.evaluateUser(sb, 'u2');
  assert.strictEqual(r2.inert.size, 0); assert.ok(r2.grouping.lots.find((l) => l.property_id === 'pG').basis.includes('owner_record'));
  // Identity match between two contact records (identity_verifications).
  const r3 = await ML.evaluateUser(sb, 'u3');
  assert.strictEqual(r3.grouping.primary_property_id, 'pH');
  assert.deepStrictEqual(r3.grouping.lots.find((l) => l.property_id === 'pI').basis, ['identity_match']);
  // Single lot: untouched, no grouping.
  const r4 = await ML.evaluateUser(sb, 'u4');
  assert.strictEqual(r4.grouping, null); assert.deepStrictEqual([...(await ML.servableLotIds(sb, 'u4', ['pS']))], ['pS']);

  // A demo community's persona lots are fictional: never held back.
  db.communities.push({ id: 'c-demo', name: 'Demo', is_demo: true, portal_active: true, portal_module_config: {} });
  db.properties.push({ id: 'pX', community_id: 'c-demo', street_address: '1 Demo', vantaca_account_id: null }, { id: 'pY', community_id: 'c-demo', street_address: '2 Demo', vantaca_account_id: null });
  db.portal_users.push({ id: 'u-demo', email: 'demo@example.com', role: 'homeowner', contact_id: null, status: 'active' });
  db.portal_user_properties.push({ portal_user_id: 'u-demo', property_id: 'pX', granted_at: '2026-01-01', revoked_at: null }, { portal_user_id: 'u-demo', property_id: 'pY', granted_at: '2026-01-02', revoked_at: null });
  assert.deepStrictEqual([...(await ML.servableLotIds(sb, 'u-demo', ['pX', 'pY']))].sort(), ['pX', 'pY'], 'demo personas keep both lots');

  // Nothing was written by any read.
  assert.ok(!sb.calls.some((c) => c.op !== 'select'), 'reads never write');

  // Earliest grant is the primary when no lot has its own account email.
  db.contacts = db.contacts.filter((c) => c.id !== 'kB');
  assert.strictEqual((await ML.evaluateUser(sb, 'u1')).grouping.primary_property_id, 'pA');

  // Before migration 624 (no decisions table): staff decisions simply do not exist; still fail-closed.
  db = freshDb(); delete db.portal_lot_identity_decisions; sb = makeFake(db, { joins: portalJoins() });
  assert.deepStrictEqual([...(await ML.servableLotIds(sb, 'u1', ['pA', 'pB', 'pC']))].sort(), ['pB'], 'pre-migration: only primary + account email');
  // A lookup error serves nothing.
  db.__fail = { contacts: 'boom' };
  assert.deepStrictEqual([...(await ML.servableLotIds(sb, 'u1', ['pA', 'pB']))], []);
  assert.deepStrictEqual([...(await PO.openPropertyIds(sb, ['pA', 'pB'], 'u1'))], []);
  const rowsErr = [{ property_id: 'pA' }, { property_id: 'pB' }];
  await ML.dropInertGrants(sb, 'u1', rowsErr); assert.deepStrictEqual(rowsErr, [], 'resolver: no lot on error');
  db.__fail = null;

  // ---- staff decisions ----
  db = freshDb(); sb = makeFake(db, { joins: portalJoins() });
  const actor = { id: 'staff-1', name: 'Staffer' };
  await assert.rejects(ML.recordDecision(sb, { contactId: 'k1', propertyId: 'pD', result: 'same_person', basis: 'same name', actor }), /at least 10/);
  await assert.rejects(ML.recordDecision(sb, { contactId: 'k1', propertyId: 'pD', result: 'maybe', basis: 'deed names them', actor }), /same_person or not_same_person/);
  await assert.rejects(ML.recordDecision(sb, { contactId: 'k1', propertyId: 'pD', result: 'same_person', basis: 'deed names Pat on lot D', actor: { id: null, name: '' } }), /signed-in/);
  await assert.rejects(ML.recordDecision(sb, { contactId: 'k4', propertyId: 'pD', result: 'same_person', basis: 'deed names them on D', actor }), /not an owner of record/);
  const out = await ML.recordDecision(sb, { contactId: 'k1', propertyId: 'pD', result: 'same_person', basis: 'deed and roll name Pat Same on lot D', actor });
  assert.strictEqual(out.decision.result, 'same_person');
  assert.ok((await ML.servableLotIds(sb, 'u1', ['pD'])).has('pD'), 'confirmed: the lot is served');
  // A new decision supersedes the live one, which is kept.
  const out2 = await ML.recordDecision(sb, { contactId: 'k1', propertyId: 'pD', result: 'not_same_person', basis: 'the deed was re-read: a different owner', actor });
  assert.strictEqual(out2.superseded_id, out.decision.id);
  assert.ok(db.portal_lot_identity_decisions.find((d) => d.id === out.decision.id).superseded_at, 'prior decision kept, superseded');
  assert.ok(!(await ML.servableLotIds(sb, 'u1', ['pD'])).has('pD'));
  assert.ok(!sb.calls.some((c) => ['portal_user_properties', 'contacts', 'property_ownerships', 'portal_users'].includes(c.table) && c.op !== 'select'), 'no grant, contact, ownership or account is changed');
  delete db.portal_lot_identity_decisions;
  await assert.rejects(ML.recordDecision(sb, { contactId: 'k1', propertyId: 'pA', result: 'same_person', basis: 'deed names Pat Same on A', actor }), (e) => e.code === 'migration_pending');

  // ---- staff report ----
  db = freshDb(); sb = makeFake(db, { joins: portalJoins() });
  const gs = await ML.listGroupings(sb, { excludeCommunityIds: ['c-ew'] });
  const g1 = gs.find((g) => g.portal_user_id === 'u1');
  assert.strictEqual(g1.status, 'unverified'); assert.strictEqual(g1.kind, 'portal_account');
  assert.strictEqual(gs.find((g) => g.portal_user_id === 'u2').status, 'verified');
  assert.ok(gs.every((g) => g.community === 'Assoc'));
  const only = await ML.listGroupings(sb, { onlyUnverified: true });
  assert.ok(only.every((g) => g.status === 'unverified'));
  // An owner contact on 2+ lots with no account yet is listed too (what an invitation would group).
  db.portal_user_properties = db.portal_user_properties.filter((g) => g.portal_user_id !== 'u2');
  db.portal_user_properties.push({ portal_user_id: 'u2', property_id: 'pF', granted_at: '2026-11-01', revoked_at: null });
  db.property_ownerships.push({ id: 'o9', contact_id: 'k4', property_id: 'pD', end_date: null, source: 'import' });
  const gs2 = await ML.listGroupings(sb, {});
  assert.ok(gs2.some((g) => g.kind === 'owner_contact' && g.contact_id === 'k4' && g.status === 'unverified'), 'contact with no multi-lot account yet is listed');
  assert.ok(gs2.some((g) => g.kind === 'owner_contact' && g.contact_id === 'k2' && g.status === 'verified'));

  // ---- invitation preview: unverified lots are named as not included ----
  db = freshDb(); sb = makeFake(db, { joins: portalJoins() });
  const roster = [
    { contact_id: 'k1', email: 'one@example.com', properties: ['pA', 'pB', 'pC', 'pD'].map((x) => ({ property_id: x, street_address: x })) },
    { contact_id: 'k4', email: 'four@example.com', properties: [{ property_id: 'pS', street_address: 'S' }] },
  ];
  await ML.annotateRosterRows(sb, roster);
  assert.deepStrictEqual(roster[0].lots_not_verified.sort(), ['pA', 'pD'], 'B is primary by its own account email, C staff-confirmed; A and D are not included');
  assert.ok(!('lots_not_verified' in roster[1]), 'single-lot rows untouched');

  console.log('test_portal_multi_lot_access: ok');
})().catch((e) => { console.error(e); process.exit(1); });
