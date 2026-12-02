#!/usr/bin/env node
// Reese's historical (pre-conversion) ownership correction (Ed 2026-12-02, lib/team/historical_corrections). Synthetic
// data only: no real names, addresses or account numbers. No network: the database functions are stubbed.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const tests = [];
const check = (name, fn) => tests.push([name, fn]);
const HC = require('../lib/team/historical_corrections');

const C = '00000000-0000-4000-8000-0000000000c1';
const P = '00000000-0000-4000-8000-0000000000a1';
const T = '00000000-0000-4000-8000-0000000000d1';
const CORR = '00000000-0000-4000-8000-0000000000e1';

function fakeDb(tables) {
  let seq = 0;
  const get = (r, k) => k.split('->').map((p) => p.replace(/^>/, '')).reduce((o, p) => (o == null ? undefined : o[p]), r);
  const from = (table) => {
    const st = { f: [], op: 'select', row: null, patch: null, lim: null };
    const ok = (r) => st.f.every(([k, op, v]) => { const x = get(r, k); if (op === 'eq') return String(x) === String(v); if (op === 'is') return x == null; if (op === 'in') return v.includes(x); if (op === 'like') return new RegExp('^' + String(v).split('%').map((y) => y.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$').test(String(x || '')); return true; });
    const exec = (one) => {
      const t = (tables[table] = tables[table] || []);
      if (st.op === 'insert') { const row = { id: `${table}-${++seq}`, ...st.row }; t.push(row); return { data: one ? row : [row], error: null }; }
      if (st.op === 'update') { const hit = t.filter(ok); hit.forEach((r) => Object.assign(r, JSON.parse(JSON.stringify(st.patch)))); return { data: one ? hit[0] || null : hit, error: null }; }
      let rows = t.filter(ok); if (st.lim != null) rows = rows.slice(0, st.lim); return { data: one ? rows[0] || null : rows, error: null };
    };
    const q = { select() { return q; }, order() { return q; }, limit(n) { st.lim = n; return q; },
      eq(k, v) { st.f.push([k, 'eq', v]); return q; }, is(k) { st.f.push([k, 'is']); return q; }, in(k, v) { st.f.push([k, 'in', v]); return q; }, like(k, v) { st.f.push([k, 'like', v]); return q; },
      insert(row) { st.op = 'insert'; st.row = row; return q; }, update(p) { st.op = 'update'; st.patch = p; return q; },
      single() { return Promise.resolve(exec(true)); }, maybeSingle() { return Promise.resolve(exec(true)); }, then(res, rej) { return Promise.resolve(exec(false)).then(res, rej); } };
    return q;
  };
  return { from, tables };
}

const request = (o = {}) => ({ instruction: 'Approved. Have Reese record the historical ownership change for this lot effective on the stated date.', instruction_source: 'owner chat (synthetic)',
  property_id: P, effective_date: '2099-05-28', new_owner: { full_name: 'Alex Example', mailing_address: '100 Example Creek Ln' },
  contact_updates: { email: 'alex@example.test', mailing_address: '100 Example Creek Ln', phone: null, preferences: { general: 'paper', billing: 'paper' } }, vantaca_account_id: '99000002',
  evidence: { basis: 'County appraisal roll names the new owner from the stated date', county_roll: 'synthetic-roll-1', effective_date_basis: 'deed date on the roll' }, relayed_by: 'coordinator (synthetic)', relay_provenance: 'claude_code_assisted', ...o });

function world() {
  const tables = { properties: [{ id: P, street_address: '100 Example Creek Ln', community_id: C, trusted_account_number: '9900000001', vantaca_account_id: '99000001', communities: { name: 'Example Creek' } }],
    v_current_property_owners: [{ property_id: P, owner_contact_id: 'k-old', owner_name: 'Sam Former', tenure_id: T }],
    objectives: [], objective_events: [], audit_events: [], owner_of_record_corrections: [] };
  const db = fakeDb(tables);
  const calls = { propose: [], request: [], apply: 0, tools: [] };
  const opened = new Map();
  const deps = {
    attachOrOpen: async (_s, a) => { const created = !opened.has(a.subjectKey); if (created) { opened.set(a.subjectKey, `obj-${opened.size + 1}`); tables.objectives.push({ id: opened.get(a.subjectKey), subject_key: a.subjectKey, owner_persona: a.ownerPersona, accountable_persona: a.accountablePersona, status: 'open', community_id: C, subject_refs: a.refs || null }); } return { obj: { id: opened.get(a.subjectKey), created } }; },
    ownerOfRecord: {
      propose: async (_s, a) => { calls.propose.push(a); tables.owner_of_record_corrections.push({ id: CORR, status: 'proposed' }); return { id: CORR, status: 'proposed', fingerprint: 'fp' }; },
      requestApproval: async (_s, a) => { calls.request.push(a); return { id: 'auth-1', code: 'ABCD1234', subject: 'Owner authorization ABCD1234' }; },
      executeAuthorized: async () => { calls.apply++; }, approveInApp: async () => { calls.apply++; },
    },
    audit: async (row) => { require('../lib/audit/record_event').buildAiAuditEvent((({ provenance, ...r }) => r)(row)); tables.audit_events.push(row); return `ae-${tables.audit_events.length}`; },
    runWorkTool: async (name, _ctx, input) => { calls.tools.push([name, input]); return { ok: true, revoked: [{ portal_user_id: 'u-former' }], kept: [] }; },
    postCorrection: { updateOwnerContact: async (_s, a) => { calls.contact = a; return { ok: true, contact_id: 'k-new', result: { mailing_change: 'teammate_change', letters_flagged: 0 } }; }, flagResidencies: async () => [{ id: 'res-1', residency_type: 'renter' }], payorDraft: async () => ({ line: ',"0001",NEW OWNER,,,,,,,,"020",,,,,,', lockbox_verified: true }), statementPreview: async (_s, a) => { calls.preview = a; return { ok: true, run_id: 'run-1' }; } },
  };
  return { db, tables, calls, deps };
}

check('a request is refused without the owner\'s words, the lot, the date, the new owner or the evidence', () => {
  assert.ok(HC.requestProblems(request({ instruction: '' })).length);
  assert.ok(HC.requestProblems(request({ evidence: { basis: 'short' } })).length);
  assert.ok(HC.requestProblems(request({ effective_date: 'May 28' })).length);
  assert.deepStrictEqual(HC.requestProblems(request()), []);
});

check('Reese proposes the reassign correction (seller ends the day before, ledger stays) and requests the owner\'s approval; nothing is applied', async () => {
  const w = world();
  const o = await HC.openRequest(w.db, request(), { deps: w.deps });
  assert.ok(o.ok, JSON.stringify(o));
  const obj = w.tables.objectives[0];
  assert.deepStrictEqual([obj.owner_persona, obj.accountable_persona], ['reese', 'amanda']);
  assert.strictEqual(obj.subject_refs.provenance, 'claude_code_assisted'); assert.strictEqual(obj.subject_refs.prior_end_date, '2099-05-27');
  const r = await HC.runRequest(w.db, o.objective_id, { provenance: 'claude_code_assisted', via: 'cli', deps: w.deps });
  assert.strictEqual(r.stage, 'awaiting_owner'); assert.strictEqual(r.code, 'ABCD1234');
  const p = w.calls.propose[0];
  assert.deepStrictEqual([p.operation, p.spec.tenure_id, p.spec.effective_date, p.proposedBy, p.provenance, p.via], ['reassign_tenure_owner', T, '2099-05-28', 'ai-team:reese', 'claude_code_assisted', 'cli']);
  assert.strictEqual(w.calls.apply, 0, 'never approved or applied here');
  assert.ok(w.tables.audit_events.some((e) => e.action === 'historical_correction.proposed' && e.actor_persona === 'reese'));
  // Idempotent: a second run proposes and requests nothing again.
  const again = await HC.runRequest(w.db, o.objective_id, { deps: w.deps });
  assert.strictEqual(again.stage, 'awaiting_owner'); assert.strictEqual(w.calls.propose.length, 1); assert.strictEqual(w.calls.request.length, 1);
  assert.strictEqual(w.calls.tools.length, 0, 'no follow-through before the owner approved');
});

check('after the owner approved and the correction is applied: revoke former-owner access, Kat verifies, Amanda verifies, once', async () => {
  const w = world();
  const o = await HC.openRequest(w.db, request(), { deps: w.deps });
  await HC.runRequest(w.db, o.objective_id, { deps: w.deps });
  w.tables.owner_of_record_corrections[0].status = 'applied';
  const r = await HC.runRequest(w.db, o.objective_id, { deps: w.deps });
  assert.deepStrictEqual(r.done, ['portal_access', 'kat_balance', 'contact_details', 'residency_review', 'payor_review', 'vantaca_reference', 'amanda_verification']);
  assert.deepStrictEqual([w.calls.contact.basisKind, w.calls.contact.updates.email, w.calls.contact.updates.preferences.billing], ['owner_of_record_correction', 'alex@example.test', 'paper']);
  assert.ok(w.calls.preview && w.calls.preview.communityId === C, 'a statement preview through the statement runs');
  const payor = w.tables.objectives.find((x) => x.subject_key.endsWith(':payor_review'));
  assert.ok(payor, 'the payor row is a draft on an owned item, never sent');
  assert.deepStrictEqual(w.calls.tools, [['revoke_former_owner_access', { property_id: P }]]);
  const items = w.tables.objectives.filter((x) => x.subject_key.includes(':kat_balance') || x.subject_key.includes(':amanda_verification'));
  assert.deepStrictEqual(items.map((x) => x.owner_persona).sort(), ['amanda', 'kat']);
  const again = await HC.runRequest(w.db, o.objective_id, { deps: w.deps });
  assert.deepStrictEqual(again.done, []); assert.strictEqual(w.calls.tools.length, 1);
});

check('the correction path never reaches a transfer, fee, proration, capitalization, welcome packet or closing correspondence', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'team', 'historical_corrections.js'), 'utf8').split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');   // code, not the header
  for (const forbidden of ['approve_ownership_proposal', 'approveOne', 'transfer_proration', 'closing_statement', 'capitalization_fee', 'welcome_packet', 'transfer_package', 'closing_completion', 'executeAuthorized', 'approveInApp', 'journal_entries', 'homeowner_transactions\').insert', 'sendAs', 'handleInternal', 'handleExternal']) {
    assert.ok(!src.includes(forbidden), `the historical correction never touches ${forbidden}`);
  }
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
