#!/usr/bin/env node
// Reese revokes a former owner's portal access (Ed 2026-12-02, lib/team/reese_tools revoke_former_owner_access, the one
// revoke path lib/portal/owner_access.revokePropertyGrant). Synthetic data only. No network.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const tests = [];
const check = (name, fn) => tests.push([name, fn]);
require('../lib/lookups/principal').assertCommunity = () => true;
const W = require('../lib/team/work_tools');

const C = '00000000-0000-4000-8000-0000000000c1';
const P = '00000000-0000-4000-8000-0000000000a1';
const U_OWNER = '00000000-0000-4000-8000-0000000000b1';
const U_FORMER = '00000000-0000-4000-8000-0000000000b2';
const U_INCOMING = '00000000-0000-4000-8000-0000000000b3';
const U_RENTER = '00000000-0000-4000-8000-0000000000b4';

function fakeDb(tables) {
  let seq = 0;
  const get = (r, k) => k.split('->').map((p) => p.replace(/^>/, '')).reduce((o, p) => (o == null ? undefined : o[p]), r);
  const from = (table) => {
    const st = { f: [], op: 'select', row: null, patch: null, lim: null };
    const ok = (r) => st.f.every(([k, op, v]) => { const x = get(r, k); if (op === 'eq') return String(x) === String(v); if (op === 'is') return x == null; if (op === 'in') return v.includes(x); if (op === 'like') return new RegExp('^' + String(v).split('%').map((y) => y.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i').test(String(x || '')); return true; });
    const exec = (one) => {
      const t = (tables[table] = tables[table] || []);
      if (st.op === 'insert') { const row = { id: `${table}-${++seq}`, ...st.row }; t.push(row); return { data: one ? row : [row], error: null }; }
      if (st.op === 'update') { const hit = t.filter(ok); hit.forEach((r) => Object.assign(r, st.patch)); return { data: one ? hit[0] || null : hit, error: null }; }
      let rows = t.filter(ok); if (st.lim != null) rows = rows.slice(0, st.lim); return { data: one ? rows[0] || null : rows, error: null };
    };
    const q = { select() { return q; }, order() { return q; }, limit(n) { st.lim = n; return q; }, or() { return q; },
      eq(k, v) { st.f.push([k, 'eq', v]); return q; }, neq() { return q; }, is(k) { st.f.push([k, 'is']); return q; }, in(k, v) { st.f.push([k, 'in', v]); return q; }, like(k, v) { st.f.push([k, 'like', v]); return q; }, ilike(k, v) { st.f.push([k, 'like', v]); return q; },
      insert(row) { st.op = 'insert'; st.row = row; return q; }, update(p) { st.op = 'update'; st.patch = p; return q; },
      single() { return Promise.resolve(exec(true)); }, maybeSingle() { return Promise.resolve(exec(true)); }, then(res, rej) { return Promise.resolve(exec(false)).then(res, rej); } };
    return q;
  };
  return { from, tables };
}

function world() {
  const tables = {
    properties: [{ id: P, street_address: '100 Example Creek Ln', community_id: C, trusted_account_number: '9900000001', communities: { name: 'Example Creek' } }],
    portal_user_properties: [U_OWNER, U_FORMER, U_INCOMING, U_RENTER].map((u) => ({ portal_user_id: u, property_id: P, revoked_at: null })),
    portal_users: [
      { id: U_OWNER, email: 'owner@example.test', full_name: 'Pat Current', role: 'homeowner', status: 'active', contact_id: 'k-owner' },
      { id: U_FORMER, email: 'former@example.test', full_name: 'Sam Former', role: 'homeowner', status: 'active', contact_id: 'k-former' },
      { id: U_INCOMING, email: 'buyer@example.test', full_name: 'Alex Buyer', role: 'homeowner', status: 'invited', contact_id: 'k-buyer' },
      { id: U_RENTER, email: 'renter@example.test', full_name: 'Robin Renter', role: 'renter', status: 'active', contact_id: 'k-renter' },
    ],
    v_current_property_owners: [{ property_id: P, owner_contact_id: 'k-owner', owner_name: 'Pat Current' }],
    property_ownerships: [{ contact_id: 'k-owner', property_id: P, tenure_id: null, end_date: null }, { contact_id: 'k-former', property_id: P, tenure_id: 't-old', end_date: '2099-01-01' }],
    ownership_change_proposals: [{ id: 'prop-1', property_id: P, status: 'pending', proposed_owner_name: 'Alex Buyer', proposed_owner_email: 'buyer@example.test' }],
    portal_audit_log: [], audit_events: [],
  };
  return { db: fakeDb(tables), tables };
}
const ctx = (db, o = {}) => ({ supabase: db, principal: { kind: 'staff', communities: 'all', properties: 'all', capabilities: new Set(['homeowner_search']) }, persona: 'reese', deps: {}, ...o });

check('the current owner\'s grant is refused; the incoming owner\'s grant is refused; a renter is left alone', async () => {
  const w = world();
  const r = await W.runWorkTool('revoke_former_owner_access', ctx(w.db), { property_id: P });
  assert.ok(r.ok, JSON.stringify(r));
  const kept = Object.fromEntries(r.kept.map((k) => [k.portal_user_id, k.reason]));
  assert.ok(/current owner/.test(kept[U_OWNER])); assert.ok(/incoming owner/.test(kept[U_INCOMING])); assert.ok(/renter/.test(kept[U_RENTER]));
  for (const u of [U_OWNER, U_INCOMING, U_RENTER]) assert.strictEqual(w.tables.portal_user_properties.find((g) => g.portal_user_id === u).revoked_at, null);
});

check('a former owner\'s grant is revoked through the one revoke path and audited as reese with the identity evidence', async () => {
  const w = world();
  const r = await W.runWorkTool('revoke_former_owner_access', ctx(w.db), { property_id: P });
  assert.deepStrictEqual(r.revoked.map((x) => x.portal_user_id), [U_FORMER]);
  const g = w.tables.portal_user_properties.find((x) => x.portal_user_id === U_FORMER);
  assert.ok(g.revoked_at); assert.ok(/ai-team:reese/.test(g.revoked_by));
  assert.ok(w.tables.portal_audit_log.some((a) => a.action === 'property_revoked' && a.portal_user_id === U_FORMER));
  const ev = w.tables.audit_events.find((a) => a.action === 'portal_access.former_owner_revoked');
  assert.deepStrictEqual([ev.actor_persona, ev.actor_user_id], ['reese', null]);
  for (const k of ['portal_user_id', 'portal_email', 'contact_id', 'owner_of_record', 'association', 'property_id', 'account_number']) assert.ok(ev.evidence[k] != null, k);
  assert.strictEqual(w.tables.portal_users.length, 4, 'nothing granted or invited');
  // A dry run revokes nothing.
  const w2 = world();
  const d = await W.runWorkTool('revoke_former_owner_access', ctx(w2.db, { dryRun: true }), { property_id: P });
  assert.ok(d.revoked[0].would); assert.strictEqual(w2.tables.portal_user_properties.find((x) => x.portal_user_id === U_FORMER).revoked_at, null);
});

const instr = (o = {}) => ({ id: '00000000-0000-4000-8000-0000000000f1', status: 'waiting_human', owner_persona: 'reese', subject_refs: { kind: 'historical_correction', lot: { property_id: P },
  instruction: 'Approved. Verify the identity of the existing portal account holder and revoke any former-owner access to this property.',
  evidence: { kind: 'appraisal_district', instrument_number: 'SYN-2099-1', recording_date: '2099-05-28', grantee: 'Alex Buyer', basis: 'county roll (synthetic)' }, ...o } });
async function preWorld(refs) {
  const w = world();
  w.tables.contacts = [{ id: 'k-owner', full_name: 'Pat Current' }, { id: 'k-former', full_name: 'Sam Former' }, { id: 'k-buyer', full_name: 'Alex Buyer' }];
  w.tables.objectives = [instr(refs)];
  return w;
}
check('before an approval: refused without an owner instruction naming the revoke, or without the recorded deed', async () => {
  const a = await preWorld({ instruction: 'Approved. Record the historical ownership change.' });
  const ra = await W.runWorkTool('revoke_former_owner_access', ctx(a.db), { property_id: P, instruction_objective_id: '00000000-0000-4000-8000-0000000000f1' });
  assert.strictEqual(ra.error, 'instruction_does_not_name_revoke');
  const b = await preWorld({ evidence: { kind: 'resale_certificate', basis: 'x' } });
  const rb = await W.runWorkTool('revoke_former_owner_access', ctx(b.db), { property_id: P, instruction_objective_id: '00000000-0000-4000-8000-0000000000f1' });
  assert.strictEqual(rb.error, 'no_recorded_deed');
  assert.ok(a.tables.portal_user_properties.every((g) => g.revoked_at === null) && b.tables.portal_user_properties.every((g) => g.revoked_at === null));
});
check('before an approval: the owner of record is kept when the record names them as the grantee', async () => {
  const w = await preWorld({ evidence: { kind: 'appraisal_district', instrument_number: 'SYN-2099-1', recording_date: '2099-05-28', grantee: 'Current Pat' } });
  const r = await W.runWorkTool('revoke_former_owner_access', ctx(w.db), { property_id: P, instruction_objective_id: '00000000-0000-4000-8000-0000000000f1' });
  assert.ok(r.kept.some((k) => k.portal_user_id === U_OWNER && /grantee/.test(k.reason)));
  assert.strictEqual(w.tables.portal_user_properties.find((g) => g.portal_user_id === U_OWNER).revoked_at, null);
});
check('before an approval, with the instruction and the record: the owner of record in trustEd is revoked and audited with both', async () => {
  const w = await preWorld();
  const r = await W.runWorkTool('revoke_former_owner_access', ctx(w.db), { property_id: P, instruction_objective_id: '00000000-0000-4000-8000-0000000000f1' });
  assert.ok(r.revoked.some((x) => x.portal_user_id === U_OWNER), JSON.stringify(r));
  assert.ok(r.kept.some((k) => k.portal_user_id === U_INCOMING && /incoming owner/.test(k.reason)), 'the grantee (incoming owner) keeps access');
  const ev = w.tables.audit_events.find((a) => a.action === 'portal_access.former_owner_revoked_by_record');
  assert.ok(ev && ev.actor_persona === 'reese' && /revoke any former-owner access/.test(ev.evidence.instruction_quote) && ev.evidence.record.instrument_number === 'SYN-2099-1');
  assert.strictEqual(w.tables.portal_users.length, 4, 'nothing granted');
});

check('the lot is never resolved by a house number alone', async () => {
  const w = world();
  const r = await W.runWorkTool('revoke_former_owner_access', ctx(w.db), { address: '100' });
  assert.strictEqual(r.error, 'bare_house_number');
  assert.ok(w.tables.portal_user_properties.every((g) => g.revoked_at === null));
});

check('the portal-admin route and the transfer follow-through use the same revoke function; the tool never grants', () => {
  const route = fs.readFileSync(path.join(__dirname, '..', 'api', 'portal_admin.js'), 'utf8');
  const block = route.slice(route.indexOf("router.post('/users/:id/revoke-property'"), route.indexOf("router.post('/users/:id/revoke-property'") + 800);
  assert.ok(/revokePropertyGrant\(/.test(block));
  const oa = fs.readFileSync(path.join(__dirname, '..', 'lib', 'portal', 'owner_access.js'), 'utf8');
  const seller = oa.slice(oa.indexOf('async function revokeSellerGrantsForTransfer'), oa.indexOf('async function revokeAfterTransfer'));
  assert.ok(/revokePropertyGrant\(/.test(seller));
  const tools = fs.readFileSync(path.join(__dirname, '..', 'lib', 'team', 'reese_tools.js'), 'utf8');
  const tool = tools.slice(tools.indexOf('revoke_former_owner_access: {'), tools.indexOf('review_backlog_reply: {'));
  assert.ok(!/\.insert\(|invite[A-Z_(]|grantProperty|portal_users'\)\.update/.test(tool), 'revoke only');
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
