#!/usr/bin/env node
// Statement hold rules (Ed 2026-12-01, migration 636): a release needs evidence; counsel, legal, ownership and
// owner-decision holds release only on the owner's approval (no second approval when he already approved the
// correction); Amanda reviews the open holds each business day. Synthetic only: no production data.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const R = require('../lib/statements/hold_review');
const SR = require('../lib/statements/statement_runs');
const src = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

const tests = [];
const check = (name, fn) => tests.push([name, fn]);

function fakeDb(T) {
  const from = (table) => {
    const st = { f: [], op: 'select', patch: null };
    const ok = (r) => st.f.every(([k, op, v]) => (op === 'eq' ? r[k] === v : op === 'gt' ? String(r[k]) > String(v) : true));
    const exec = () => {
      const rows = T[table] || [];
      if (st.op === 'update') { const hit = rows.filter(ok); hit.forEach((r) => Object.assign(r, st.patch)); return { data: hit, error: null }; }
      return { data: rows.filter(ok), error: null };
    };
    const q = { select() { return q; }, order() { return q; }, limit() { return q; }, or() { return q; }, eq(k, v) { st.f.push([k, 'eq', v]); return q; }, gt(k, v) { st.f.push([k, 'gt', v]); return q; },
      update(p) { st.op = 'update'; st.patch = p; return q; }, then(res, rej) { return Promise.resolve(exec()).then(res, rej); } };
    return q;
  };
  return { from };
}

check('restricted categories: counsel, legal, ownership, owner decision, or reserved for the owner', () => {
  for (const c of ['legal', 'counsel_review', 'ownership', 'owner_decision']) assert.ok(R.isRestricted({ reason_category: c }), c);
  assert.ok(!R.isRestricted({ reason_category: 'address' }) && R.isRestricted({ reason_category: 'address', reserved_for_owner: true }));
});
check('deadlines count business days', () => { assert.strictEqual(R.addBusinessDays('2026-12-04', 3), '2026-12-09'); });
check('a release without evidence is refused before it reaches the database', async () => {
  await assert.rejects(SR.releaseHold({ rpc: () => { throw new Error('should not be called'); } }, { hold_id: 'h', reason: 'resolved by email', by: { who: 'a@b.com', provenance: null } }), (e) => e.code === 'evidence_required');
});
check('the release goes through the database function with the evidence (which validates it against the lot)', async () => {
  let call = null;
  const r = await SR.releaseHold({ rpc: async (fn, args) => { call = { fn, args }; return { data: { id: 'h', status: 'released' }, error: null }; } }, { hold_id: 'h', reason: 'address entered by staff', evidence_type: 'audit_event', evidence_id: 'a1', by: { who: 'Amanda (AI COO)', provenance: 'teammate_independent' } });
  assert.strictEqual(call.fn, 'statement_hold_release'); assert.strictEqual(call.args.p_evidence_type, 'audit_event'); assert.strictEqual(r.hold.status, 'released');
});
check('the database refusal of a restricted hold comes back as owner approval required', async () => {
  await assert.rejects(SR.releaseHold({ rpc: async () => ({ data: null, error: { code: '42501', message: 'release refused: a counsel review hold is released only on the owner\'s approval' } }) }, { hold_id: 'h', reason: 'counsel says ok', evidence_type: 'email', evidence_id: 'e', by: { who: 'Amanda (AI COO)', provenance: 'teammate_independent' } }), (e) => e.code === 'owner_approval_required');
});
check('Amanda\'s review: a hold the owner already resolved is released automatically, citing his approval (no second approval)', async () => {
  const hold = { id: 'h1', community_id: 'c', property_id: 'p1', account_number: '10516749', reason_category: 'ownership', reason: 'ownership mapping under review', status: 'active', created_at: '2026-12-01T00:00:00Z' };
  const db = fakeDb({ statement_mail_holds: [hold], owner_of_record_corrections: [{ id: 'corr-0001-aaaa', property_id: 'p1', status: 'applied', applied_at: '2026-12-02T00:00:00Z' }], ownership_change_proposals: [] });
  const released = []; const audits = [];
  const out = await R.reviewHolds(db, { today: new Date('2026-12-03T14:00:00Z'), logger: { error() {} }, deps: {
    statementRuns: { releaseHold: async (_s, a) => { released.push(a); return { hold: { id: a.hold_id } }; } },
    audit: { recordAiAuditEvent: async (_s, e) => { audits.push(e); return { id: 'x' }; } },
    objectives: { openObjective: async () => ({ id: 'o' }), advanceObjective: async () => null, closeObjective: async () => null } } });
  assert.strictEqual(out.auto_released.length, 1);
  assert.deepStrictEqual([released[0].evidence_type, released[0].evidence_id], ['owner_of_record_correction', 'corr-0001-aaaa']);
  assert.strictEqual(released[0].by.provenance, 'teammate_independent');
  assert.ok(audits.every((e) => e.actor_persona === 'amanda' && e.authority_class === 'statement_hold_review'));
});
check('Amanda\'s review: an open routine hold is assigned, given a deadline and a follow-up objective; an overdue one is escalated', async () => {
  const a = { id: 'h2', community_id: 'c', property_id: 'p2', account_number: '10110599', reason_category: 'address', reason: 'held pending address entry', status: 'active', created_at: '2026-12-01T00:00:00Z' };
  const b = { id: 'h3', community_id: 'c', property_id: 'p3', account_number: '10110380', reason_category: 'data_correction', reason: 'needs a document', status: 'active', created_at: '2026-11-20T00:00:00Z', assigned_to: 'reese', follow_up_due: '2026-12-01', objective_id: 'o3' };
  const db = fakeDb({ statement_mail_holds: [a, b], owner_of_record_corrections: [], ownership_change_proposals: [] });
  const opened = []; const advanced = [];
  const out = await R.reviewHolds(db, { today: new Date('2026-12-03T14:00:00Z'), logger: { error() {} }, deps: {
    statementRuns: { releaseHold: async () => { throw new Error('no release expected'); } }, audit: { recordAiAuditEvent: async () => ({ id: 'x' }) },
    objectives: { openObjective: async (_s, o) => { opened.push(o); return { id: 'o2' }; }, advanceObjective: async (_s, id, o) => { advanced.push([id, o]); return null; }, closeObjective: async () => null } } });
  assert.strictEqual(a.assigned_to, 'reese'); assert.strictEqual(a.follow_up_due, '2026-12-08'); assert.strictEqual(a.objective_id, 'o2');
  assert.strictEqual(opened[0].ownerPersona, 'reese'); assert.ok(/Release with evidence/.test(opened[0].nextAction));
  assert.deepStrictEqual(out.overdue.map((x) => x.hold_id), ['h3']); assert.ok(/OVERDUE since 2026-12-01/.test(advanced[0][1].nextAction));
});
check('a hold is reserved for the owner through the production path, attributed (provenance note for AI or Claude Code)', async () => {
  const notes = []; const updates = [];
  const db = { from: (t) => { const q = { update(p) { updates.push(p); return q; }, eq() { return q; }, select() { return Promise.resolve({ data: [{ id: 'h', account_number: '10110577', reason_category: 'address', reserved_for_owner: true }], error: null }); },
    insert(row) { notes.push([t, row]); return { select: () => ({ single: async () => ({ data: { id: 'n' }, error: null }) }) }; } }; return q; } };
  const r = await SR.reserveHoldForOwner(db, { hold_id: 'h', why: 'Ed 12/1: ownership correction requiring my approval', by: { who: 'Claude Code (engineering), per Ed 12/1', provenance: 'claude_code_direct' } });
  assert.deepStrictEqual(updates[0], { reserved_for_owner: true }); assert.ok(r.hold.reserved_for_owner);
  assert.strictEqual(notes[0][0], 'record_provenance_notes'); assert.strictEqual(notes[0][1].provenance, 'claude_code_direct');
});
check('a reclassification goes through statement_hold_reclassify (stricter only, enforced by the database)', async () => {
  let call = null;
  await SR.reclassifyHold({ rpc: async (fn, a) => { call = [fn, a]; return { data: { id: 'h' }, error: null }; } }, { hold_id: 'h', category: 'ownership', reserved_for_owner: true, resolution_owner: 'Ed', why: 'ownership correction requiring the owner', by: { who: 'Claude Code (engineering)', provenance: 'claude_code_direct' } });
  assert.strictEqual(call[0], 'statement_hold_reclassify'); assert.strictEqual(call[1].p_reserved_for_owner, true);
  await assert.rejects(SR.reclassifyHold({ rpc: async () => ({ data: null, error: { code: '42501', message: 'a restricted hold is never reclassified to a routine one' } }) }, { hold_id: 'h', category: 'address', resolution_owner: 'staff', why: 'make it routine again', by: { who: 'Amanda (AI COO)', provenance: 'teammate_independent' } }), (e) => e.code === 'stricter_only');
});
check('a hold reserved for the owner is never released automatically, even when a correction he approved applies', async () => {
  const db = fakeDb({ owner_of_record_corrections: [{ id: 'set-applied', property_id: 'p9', status: 'applied', applied_at: '2026-12-02T00:00:00Z' }], ownership_change_proposals: [] });
  assert.strictEqual(await R.ownerApprovedResolution(db, { reason_category: 'ownership', property_id: 'p9', created_at: '2026-12-01T00:00:00Z', reserved_for_owner: true }), null);
  assert.ok(await R.ownerApprovedResolution(db, { reason_category: 'ownership', property_id: 'p9', created_at: '2026-12-01T00:00:00Z', reserved_for_owner: false }));
});
check('the owner\'s own release of a reserved hold needs supporting evidence, each checked against the lot', async () => {
  const reserved = { from: () => ({ select() { return this; }, eq() { return this; }, maybeSingle: async () => ({ data: { id: 'h', reserved_for_owner: true }, error: null }) }), rpc: async () => { throw new Error('should not release'); } };
  await assert.rejects(SR.releaseHold(reserved, { hold_id: 'h', reason: 'ownership and addresses fixed', evidence_type: 'owner_in_app', evidence_id: 'u', by: { who: 'egojara@bedrocktx.com', provenance: null } }), (e) => e.code === 'evidence_required');
  const calls = [];
  const ok = { rpc: async (fn, a) => { calls.push([fn, a]); return fn === 'statement_hold_evidence_check' ? { data: [{ problem: null, owner_ok: true }], error: null } : { data: { id: 'h', status: 'released' }, error: null }; } };
  await SR.releaseHold(ok, { hold_id: 'h', reason: 'ownership and addresses fixed', evidence_type: 'owner_in_app', evidence_id: 'u', by: { who: 'egojara@bedrocktx.com', provenance: null }, supporting: [{ type: 'owner_of_record_correction_set', id: 'set' }, { type: 'audit_event', id: 'addr' }] });
  assert.deepStrictEqual(calls.map((c) => c[0]), ['statement_hold_evidence_check', 'statement_hold_evidence_check', 'statement_hold_release']);
  assert.ok(/evidence: owner_of_record_correction_set set; audit_event addr/.test(calls[2][1].p_reason));
});
check('wired: the review is a business-day scheduler job, amanda_statement_hold_review', () => {
  assert.ok(/name: 'amanda_statement_hold_review',\s*targetHour: 8,\s*businessDaysOnly: true,/.test(src('lib/scheduler.js')));
});
check('the owner release route is owner-gated and the staff route never accepts owner_in_app', () => {
  const api = src('api/statement_runs.js');
  assert.ok(/holds\/:id\/owner-release'[\s\S]{0,200}requireOwner\(req, res\)/.test(api) && /owner_in_app is the owner release route/.test(api));
});
check('migration 636: the only release path validates evidence and keeps the owner\'s approval for restricted holds', () => {
  const m = src('migrations/636_statement_hold_evidence_release.sql');
  assert.ok(/a hold is released only through statement_hold_release/.test(m) && /IF restricted AND NOT chk\.owner_ok THEN/.test(m) && /statement_hold_evidence_check/.test(m));
});

(async () => {
  let pass = 0, fail = 0;
  for (const [name, fn] of tests) { try { await fn(); pass++; console.log('  ✓ ' + name); } catch (e) { fail++; console.log('  ✗ ' + name + ' :: ' + e.message); } }
  console.log(`statement hold review: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
