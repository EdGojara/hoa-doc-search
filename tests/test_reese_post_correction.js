#!/usr/bin/env node
// Reese's follow-through after an approved historical correction (Ed 2026-12-02, lib/team/post_correction).
// Synthetic data only. No network. The database function itself is proven in tests/sql/643_teammate_contact_details_e2e.mjs.
const assert = require('assert');

const tests = [];
const check = (name, fn) => tests.push([name, fn]);
const PC = require('../lib/team/post_correction');
const P = '00000000-0000-4000-8000-0000000000a1';
const C = '00000000-0000-4000-8000-0000000000c1';

function fakeDb(tables, rpc) {
  const from = (table) => {
    const st = { f: [], lim: null };
    const ok = (r) => st.f.every(([k, op, v]) => (op === 'eq' ? String(r[k]) === String(v) : op === 'is' ? r[k] == null : op === 'notnull' ? r[k] != null : op === 'in' ? v.includes(r[k]) : true));
    const exec = (one) => { let rows = (tables[table] || []).filter(ok); if (st.lim != null) rows = rows.slice(0, st.lim); return { data: one ? rows[0] || null : rows, error: null }; };
    const q = { select() { return q; }, order() { return q; }, limit(n) { st.lim = n; return q; }, eq(k, v) { st.f.push([k, 'eq', v]); return q; }, is(k) { st.f.push([k, 'is']); return q; },
      not(k) { st.f.push([k, 'notnull']); return q; }, in(k, v) { st.f.push([k, 'in', v]); return q; }, maybeSingle() { return Promise.resolve(exec(true)); }, then(res, rej) { return Promise.resolve(exec(false)).then(res, rej); } };
    return q;
  };
  return { from, rpc };
}

check('the mailing address: structured, one line, or the lot\'s own address; refused when unreadable', () => {
  const lot = { street_address: '100 Example Creek Ln', city: 'Fulshear', state: 'TX', zip: '77441' };
  assert.deepStrictEqual(PC.mailingFrom('9 New Rd, Katy, TX 77494', lot), { street: '9 New Rd', city: 'Katy', state: 'TX', zip: '77494', unit: null, country: null });
  assert.strictEqual(PC.mailingFrom('100 Example Creek Ln', lot).zip, '77441', '"mailing = the lot address" takes the property\'s city, state and ZIP');
  assert.strictEqual(PC.mailingFrom({ street: '1 A St', city: 'Houston', state: 'TX', zip: '77001' }, lot).city, 'Houston');
  assert.strictEqual(PC.mailingFrom('somewhere vague', lot), null);
});

check('the contact update goes through set_contact_details_teammate as reese, for the single owner of record; refusals reported', async () => {
  let args = null;
  const db = fakeDb({ v_current_property_owners: [{ property_id: P, owner_contact_id: 'k-new', owner_name: 'Alex Example' }], properties: [{ id: P, street_address: '100 Example Creek Ln', city: 'Fulshear', state: 'TX', zip: '77441' }] },
    async (name, a) => { args = [name, a]; return { data: { status: 'updated', mailing_change: 'teammate_change' }, error: null }; });
  const r = await PC.updateOwnerContact(db, { basisKind: 'ownership_transfer', basisId: 'prop-1', propertyId: P, updates: { email: 'alex@example.test', phone: null, mailing_address: '100 Example Creek Ln', preferences: { general: 'paper', billing: 'paper' } }, reason: 'Owner instruction after the approved correction' });
  assert.ok(r.ok);
  assert.strictEqual(args[0], 'set_contact_details_teammate');
  assert.deepStrictEqual([args[1].p_contact_id, args[1].p_persona, args[1].p_provenance, args[1].p_email, args[1].p_phone, args[1].p_general_preference, args[1].p_billing_preference, args[1].p_zip], ['k-new', 'reese', 'teammate_independent', 'alex@example.test', null, 'paper', 'paper', '77441']);
  const missing = fakeDb({ v_current_property_owners: [{ property_id: P, owner_contact_id: 'k-new' }], properties: [{ id: P }] }, async () => ({ data: null, error: { message: 'function set_contact_details_teammate does not exist', code: '42883' } }));
  assert.strictEqual((await PC.updateOwnerContact(missing, { basisKind: 'ownership_transfer', basisId: 'x', propertyId: P, updates: { email: 'a@b.test' }, reason: 'x'.repeat(12) })).error, 'migration_643_not_applied');
  const two = fakeDb({ v_current_property_owners: [{ property_id: P, owner_contact_id: 'a' }, { property_id: P, owner_contact_id: 'b' }] }, async () => { throw new Error('must not be called'); });
  assert.strictEqual((await PC.updateOwnerContact(two, { basisKind: 'ownership_transfer', basisId: 'x', propertyId: P, updates: {}, reason: 'x'.repeat(12) })).error, 'owner_of_record_not_single');
});

check('a residency naming a FORMER owner is found for a person; the current owner\'s is not; nothing is ended', async () => {
  const db = fakeDb({ property_ownerships: [{ property_id: P, contact_id: 'k-old', end_date: '2099-05-27' }, { property_id: P, contact_id: 'k-new', end_date: null }],
    v_current_property_owners: [{ property_id: P, owner_contact_id: 'k-new' }],
    property_residencies: [{ id: 'r1', property_id: P, contact_id: 'k-old', residency_type: 'owner_occupied', end_date: null }, { id: 'r2', property_id: P, contact_id: 'k-new', residency_type: 'owner_occupied', end_date: null }] });
  assert.deepStrictEqual((await PC.flagResidencies(db, { propertyId: P })).map((x) => x.id), ['r1']);
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'lib', 'team', 'post_correction.js'), 'utf8');
  assert.ok(!/property_residencies'\)\.update|end_date:\s*new Date/.test(src), 'never ends a residency');
});

check('the payor row is built by the payor file\'s own line builder (a draft, never written to a file or sent)', async () => {
  const db = fakeDb({ communities: [{ id: C, name: 'Synthetic Community' }], v_current_property_owners: [{ property_id: P, owner_name: 'Alex Example', vantaca_account_id: '99000002', trusted_account_number: '9900000001' }] });
  const d = await PC.payorDraft(db, { propertyId: P, communityId: C });
  assert.strictEqual(d.line.split(',').length, 17); assert.ok(d.line.includes('"Alex Example"')); assert.strictEqual(d.lockbox_verified, false);
  assert.ok(d.line.includes('"PENDING"'), 'no verified lockbox: the association id stays PENDING');
});

check('the statement preview is a PREVIEW run through the statement runs, as reese with provenance; refusals reported', async () => {
  let req = null;
  const SR = { ready: async () => true, requestRun: async (_s, a) => { req = a; return { run: { id: 'run-1' } }; }, executeRun: async () => {} };
  const r = await PC.statementPreview({}, { communityId: C, fiscalYear: 2099, deps: { statementRuns: SR, noExecute: true } });
  assert.deepStrictEqual([r.ok, req.mode, req.fiscal_year, req.by.provenance], [true, 'preview', 2099, 'teammate_independent']);
  const noCfg = { ready: async () => true, requestRun: async () => { throw Object.assign(new Error('no 2099 statement batch config'), { code: 'config_missing' }); } };
  assert.strictEqual((await PC.statementPreview({}, { communityId: C, fiscalYear: 2099, deps: { statementRuns: noCfg } })).error, 'config_missing');
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`  ok  ${name}`); }
    catch (e) { failed++; console.error(`  FAIL ${name}\n       ${e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n       ') : e}`); }
  }
  console.log(`\n${tests.length - failed}/${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
