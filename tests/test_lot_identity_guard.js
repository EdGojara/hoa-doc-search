#!/usr/bin/env node
// ============================================================================
// tests/test_lot_identity_guard.js  (Ed 2026-12-01)
// ----------------------------------------------------------------------------
// Ed: "Require accounting and ownership investigations to verify the association,
// unique lot ID and homeowner account number before drawing conclusions. Never rely
// on a house number alone."
//
// Proves the ONE lot-identity rule (lib/lookups/lot_identity.js) and the lookups that
// use it (find_property, find_homeowner): a bare house number is refused, a full
// address resolves to exactly one lot with its identifiers, a partial or ambiguous
// address lists candidates and picks none, and every lot named carries its
// association, property_id and account number. Synthetic data only.
// ============================================================================
const assert = require('assert');
const LI = require('../lib/lookups/lot_identity');
const AP = require('../lib/lookups/account_position');
const L = require('../lib/lookups');
const P = require('../lib/lookups/principal');

const C1 = '11111111-1111-4111-8111-111111111111';
const C2 = '22222222-2222-4222-8222-222222222222';
const C3 = '33333333-3333-4333-8333-333333333333';
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const comm = { [C1]: 'Example Ridge', [C2]: 'Sample Hollow', [C3]: 'Hidden Test Lakes' };
const lot = (n, street, cid, acct, vantaca) => ({ id: id(n), street_address: street, unit: null, community_id: cid, trusted_account_number: acct, vantaca_account_id: vantaca || null, communities: { name: comm[cid] } });
const PROPERTIES = [
  // Same house number, two different streets, one association (the scar's shape).
  lot(1, '4100 Example Pebble Court', C1, '900001', '7000001'),
  lot(2, '4100 Example Morgan Court', C1, '900002', '7000002'),
  // The same address in two associations.
  lot(3, '250 Sample Oak Drive', C1, '900003'),
  lot(4, '250 Sample Oak Dr.', C2, '900004'),
  // A street name ending in a suffix word.
  lot(5, '88 Test Heron Bend Lane', C2, '900005'),
  lot(6, '4100 Unrelated Way', C2, '900006'),
  // Outside the restricted principal's associations.
  lot(7, '4100 Example Pebble Court', C3, '900007'),
];
const OWNERSHIPS = [
  { property_id: id(1), contact_id: 'c-1', is_primary: true, end_date: null, contacts: { id: 'c-1', full_name: 'Test Owner One' } },
  { property_id: id(2), contact_id: 'c-2', is_primary: true, end_date: null, contacts: { id: 'c-2', full_name: 'Test Owner Two' } },
];

function memDb(tables) {
  const get = (r, c) => c.split('.').reduce((o, k) => (o == null ? o : o[k]), r);
  return { from(name) {
    const f = []; let lim = null; let single = false; const b = {};
    const add = (fn) => { f.push(fn); return b; };
    b.select = () => b; b.order = () => b;
    b.limit = (n) => { lim = n; return b; };
    b.eq = (c, v) => add((r) => String(get(r, c)) === String(v));
    b.is = (c, v) => add((r) => (v === null ? get(r, c) == null : get(r, c) === v));
    b.in = (c, vs) => add((r) => vs.map(String).includes(String(get(r, c))));
    b.or = (expr) => add((r) => String(expr).split(',').some((part) => { const [c, op, ...v] = part.split('.'); return op === 'eq' && String(r[c]) === v.join('.'); }));
    b.ilike = (c, v) => { const re = new RegExp('^' + String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*') + '$', 'i'); return add((r) => re.test(String(get(r, c) || ''))); };
    b.maybeSingle = () => { single = true; return b; };
    b.then = (res, rej) => {
      let rows = (tables[name] || []).filter((r) => f.every((fn) => fn(r)));
      if (lim != null) rows = rows.slice(0, lim);
      return Promise.resolve({ data: single ? (rows[0] || null) : rows, error: null }).then(res, rej);
    };
    return b;
  } };
}

const db = memDb({ properties: PROPERTIES, property_ownerships: OWNERSHIPS });
const staff = P.staffPrincipal({ user_id: 'u-test', verified: true });
const restricted = { ...staff, communities: [C1, C2] };
const IDENT_KEYS = ['property_id', 'association', 'community_id', 'account_number', 'lot_identity'];
function assertIdentified(x, label) {
  for (const k of IDENT_KEYS) assert.ok(x && Object.prototype.hasOwnProperty.call(x, k), `${label}: missing ${k} in ${JSON.stringify(x)}`);
  assert.ok(x.association && x.community_id && x.property_id, `${label}: association / community_id / property_id must be filled`);
  assert.ok(/property_id /.test(x.lot_identity) && /account /.test(x.lot_identity) && x.lot_identity.includes(x.association), `${label}: lot_identity line names all three`);
}

const tests = [];
const check = (name, fn) => tests.push({ name, fn });

check('parse: normalizes Court/Ct, Drive/Dr, case and punctuation; moves a trailing house number', () => {
  assert.strictEqual(LI.parseAddress('4100 EXAMPLE PEBBLE CT.').canonical, '4100 example pebble court');
  assert.strictEqual(LI.parseAddress('250 Sample Oak Dr., Houston, TX').canonical, '250 sample oak drive');
  assert.strictEqual(LI.parseAddress('Example Pebble Court 4100').canonical, '4100 example pebble court');
  assert.strictEqual(LI.parseAddress('4100').name.length, 0);
  assert.strictEqual(LI.parseAddress('').canonical, null);
  assert.strictEqual(LI.parseAddress(null).canonical, null);
});

check('a bare house number is refused, never a lot, and the lots with that number are listed with identifiers', async () => {
  const r = await LI.resolveLot(db, { address: '4100' });
  assert.strictEqual(r.status, 'refused'); assert.strictEqual(r.reason, 'bare_house_number'); assert.strictEqual(r.lot, null);
  assert.strictEqual(r.candidate_count, 4, 'every visible lot numbered 4100, across streets and associations');
  r.candidates.forEach((c, i) => assertIdentified(c, `bare candidate ${i}`));
  const f = await AP.findProperty(staff, { address: '4100' }, { supabase: db });
  assert.strictEqual(f.ok, false); assert.strictEqual(f.error, 'bare_house_number_refused'); assert.strictEqual(f.unique, false);
  assert.deepStrictEqual(f.matches, []);
  // Also refused with the number dressed up ("#4100", "4100,").
  for (const t of ['#4100', '4100,', ' 4100 ']) assert.strictEqual((await LI.resolveLot(db, { address: t })).status, 'refused', t);
});

check('a full address resolves to exactly one lot, with association, property_id and account number', async () => {
  for (const text of ['4100 Example Pebble Court', '4100 example pebble ct', '4100 EXAMPLE PEBBLE CT.', 'Example Pebble Ct 4100', '4100 Example Pebble']) {
    const f = await AP.findProperty(restricted, { address: text }, { supabase: db });
    assert.strictEqual(f.status, 'resolved', `${text}: ${JSON.stringify(f)}`); assert.strictEqual(f.unique, true);
    assert.strictEqual(f.matches.length, 1); assert.strictEqual(f.matches[0].property_id, id(1));
    assert.strictEqual(f.matches[0].association, 'Example Ridge'); assert.strictEqual(f.matches[0].community_id, C1);
    assert.strictEqual(f.matches[0].account_number, '900001'); assert.strictEqual(f.matches[0].vantaca_account_id, '7000001');
    assertIdentified(f.matches[0], text);
  }
  const other = await AP.findProperty(restricted, { address: '4100 Example Morgan Ct' }, { supabase: db });
  assert.strictEqual(other.matches[0].property_id, id(2), 'the other street is the other lot');
  const heron = await AP.findProperty(staff, { address: '88 Test Heron Bend' }, { supabase: db });
  assert.strictEqual(heron.status, 'resolved', 'a street name ending in a suffix word, written without its street type');
});

check('the same address in two associations is an ambiguity listing both, none picked', async () => {
  const f = await AP.findProperty(staff, { address: '250 Sample Oak Drive' }, { supabase: db });
  assert.strictEqual(f.status, 'ambiguous'); assert.strictEqual(f.unique, false); assert.deepStrictEqual(f.matches, []);
  assert.strictEqual(f.count, 2);
  assert.deepStrictEqual(f.candidates.map((c) => c.association).sort(), ['Example Ridge', 'Sample Hollow']);
  f.candidates.forEach((c, i) => assertIdentified(c, `two-association candidate ${i}`));
  // Naming the association resolves it.
  const one = await LI.resolveLot(db, { address: '250 Sample Oak Drive', communityId: C2 });
  assert.strictEqual(one.status, 'resolved'); assert.strictEqual(one.lot.account_number, '900004');
});

check('a partial street name that fits more than one street lists the candidates and picks none', async () => {
  for (const text of ['4100 Example', '4100 Example Ct', '4100 Court']) {
    const f = await AP.findProperty(restricted, { address: text }, { supabase: db });
    assert.notStrictEqual(f.status, 'resolved', text); assert.strictEqual(f.unique, false, text); assert.deepStrictEqual(f.matches, [], text);
    assert.ok(f.candidates.length >= 2, `${text}: ${JSON.stringify(f)}`);
    f.candidates.forEach((c, i) => assertIdentified(c, `${text} candidate ${i}`));
  }
  // Part of a street name that fits one street is still not a match: shown to verify, never picked.
  const p = await LI.resolveLot(db, { address: '4100 Pebble', canCommunity: (c) => c !== C3 });
  assert.strictEqual(p.status, 'ambiguous'); assert.strictEqual(p.reason, 'partial_street_name'); assert.strictEqual(p.lot, null);
  // A street type that disagrees is never assumed.
  const s = await LI.resolveLot(db, { address: '4100 Example Pebble Drive', canCommunity: (c) => c !== C3 });
  assert.strictEqual(s.status, 'ambiguous'); assert.strictEqual(s.reason, 'street_suffix_differs'); assert.strictEqual(s.lot, null);
  const none = await LI.resolveLot(db, { address: '4100 Nowhere Lane' });
  assert.strictEqual(none.status, 'not_found'); assert.strictEqual(none.lot, null);
});

check('account numbers: exact account resolves; an address and account that disagree pick nothing', async () => {
  const a = await AP.findProperty(staff, { account: '900002' }, { supabase: db });
  assert.strictEqual(a.status, 'resolved'); assert.strictEqual(a.matched_by, 'account number'); assertIdentified(a.matches[0], 'account');
  const both = await AP.findProperty(staff, { address: '250 Sample Oak Drive', account: '900004' }, { supabase: db });
  assert.strictEqual(both.status, 'resolved', 'the account disambiguates when its lot is a candidate'); assert.strictEqual(both.matches[0].association, 'Sample Hollow');
  const clash = await AP.findProperty(restricted, { address: '4100 Example Pebble Court', account: '900002' }, { supabase: db });
  assert.strictEqual(clash.status, 'ambiguous'); assert.strictEqual(clash.reason, 'account_conflict'); assert.deepStrictEqual(clash.matches, []);
  assert.strictEqual(clash.candidates.length, 2);
});

check('access: a lot outside the asker\'s associations is never returned or listed', async () => {
  const f = await AP.findProperty(restricted, { address: '4100' }, { supabase: db });
  assert.ok(!f.candidates.some((c) => c.community_id === C3));
  const g = await AP.findProperty(staff, { address: '4100 Example Pebble Court' }, { supabase: db });
  assert.strictEqual(g.status, 'ambiguous', 'with both associations visible the same address is two lots');
});

check('find_homeowner: a bare number or ambiguous address names no homeowner; a full address names the lot\'s owners with identifiers', async () => {
  L._setClientForTests(db);
  assert.strictEqual(L.homeownerQueryKind('4100'), 'number');
  assert.strictEqual(L.homeownerQueryKind('4100 Example'), 'address');
  assert.strictEqual(L.homeownerQueryKind('Test Owner'), 'text');
  assert.strictEqual(L.homeownerQueryKind('713-555-0100'), 'text');
  assert.strictEqual(L.homeownerQueryKind('owner4100@example.com'), 'text');
  const bare = await L.findHomeowner(restricted, { query: '4100' });
  assert.strictEqual(bare.ok, false); assert.strictEqual(bare.error, 'bare_house_number_refused'); assert.deepStrictEqual(bare.matches, []);
  bare.candidates.forEach((c, i) => assertIdentified(c, `find_homeowner bare ${i}`));
  const part = await L.findHomeowner(restricted, { query: '4100 Example Ct' });
  assert.strictEqual(part.status, 'ambiguous'); assert.deepStrictEqual(part.matches, []);
  const full = await L.findHomeowner(restricted, { query: '4100 Example Morgan Court' });
  assert.strictEqual(full.status, 'resolved'); assert.strictEqual(full.matches.length, 1);
  assert.strictEqual(full.matches[0].name, 'Test Owner Two', 'the owner of THAT lot, not the same-number neighbor');
  assertIdentified(full.property, 'find_homeowner property'); assertIdentified(full.matches[0].properties[0], 'find_homeowner match property');
  assert.strictEqual(full.property.account_number, '900002');
  const byAcct = await L.findHomeowner(restricted, { query: '900001' });
  assert.strictEqual(byAcct.status, 'resolved'); assert.strictEqual(byAcct.matches[0].name, 'Test Owner One');
});

check('identity is always present: identityOf and identifyProperties', async () => {
  const m = await LI.identifyProperties(db, [id(1), id(4), id(1)]);
  assert.strictEqual(m.size, 2);
  for (const v of m.values()) assertIdentified(v, 'identifyProperties');
  const bare = LI.identityOf({ id: id(9), street_address: '1 Example Way', community_id: C1 }, 'Example Ridge');
  assert.ok(/account not on file/.test(bare.lot_identity), 'a missing account number is said, never omitted');
  const w = LI.withIdentity({ property_id: id(1), balance: 1 }, m.get(id(1)));
  assertIdentified(w, 'withIdentity'); assert.strictEqual(w.balance, 1);
  // A failed read is an error, never "no lot".
  const broken = { from: () => { const b = {}; b.select = b.in = b.ilike = b.eq = b.limit = b.or = () => b; b.then = (res) => Promise.resolve({ data: null, error: { message: 'boom' } }).then(res); return b; } };
  await assert.rejects(() => LI.resolveLot(broken, { address: '4100 Example Pebble Court' }), /boom/);
  await assert.rejects(() => LI.identifyProperties(broken, [id(1)]), /boom/);
});

(async () => {
  let failed = 0;
  for (const t of tests) {
    try { await t.fn(); console.log(`  ok  ${t.name}`); } catch (e) { failed++; console.error(`  FAIL ${t.name}\n       ${e.stack || e.message}`); }
  }
  console.log(`\nlot identity guard: ${tests.length - failed}/${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
