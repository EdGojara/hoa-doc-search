#!/usr/bin/env node
// Historical conversion corrections on the transfer path (Ed 2026-12-02, option a: lib/home_sales/conversion,
// lib/team/historical_corrections). Synthetic data only: no real names, addresses or account numbers. No network.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const tests = [];
const check = (name, fn) => tests.push([name, fn]);
const CONV = require('../lib/home_sales/conversion');
const HC = require('../lib/team/historical_corrections');

const C = '00000000-0000-4000-8000-0000000000c1';
const P = '00000000-0000-4000-8000-0000000000a1';
const T = '00000000-0000-4000-8000-0000000000d1';
const PROP = '00000000-0000-4000-8000-0000000000e1';

function fakeDb(tables, rpcs = {}) {
  let seq = 0;
  const calls = [];
  const get = (r, k) => k.split('->').map((p) => p.replace(/^>/, '')).reduce((o, p) => (o == null ? undefined : o[p]), r);
  const from = (table) => {
    const st = { f: [], op: 'select', row: null, patch: null, lim: null, head: false };
    const ok = (r) => st.f.every(([k, op, v]) => { const x = get(r, k); if (op === 'eq') return String(x) === String(v); if (op === 'is') return x == null; if (op === 'in') return v.includes(x); if (op === 'like') return new RegExp('^' + String(v).split('%').map((y) => y.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$').test(String(x || '')); return true; });
    const exec = (one) => {
      const t = (tables[table] = tables[table] || []);
      if (st.op === 'insert') { const row = { id: `${table}-${++seq}`, ...st.row }; t.push(row); return { data: one ? row : [row], error: null }; }
      if (st.op === 'update') { const hit = t.filter(ok); hit.forEach((r) => Object.assign(r, JSON.parse(JSON.stringify(st.patch)))); calls.push(['update', table, st.patch]); return { data: one ? hit[0] || null : hit, error: null }; }
      let rows = t.filter(ok); if (st.lim != null) rows = rows.slice(0, st.lim);
      return st.head ? { data: null, count: rows.length, error: null } : { data: one ? rows[0] || null : rows, error: null };
    };
    const q = { select(_c, o) { if (o && o.head) st.head = true; return q; }, order() { return q; }, limit(n) { st.lim = n; return q; }, or() { return q; }, gte() { return q; }, lte() { return q; }, neq() { return q; },
      eq(k, v) { st.f.push([k, 'eq', v]); return q; }, is(k) { st.f.push([k, 'is']); return q; }, in(k, v) { st.f.push([k, 'in', v]); return q; }, like(k, v) { st.f.push([k, 'like', v]); return q; },
      insert(row) { st.op = 'insert'; st.row = row; return q; }, update(p) { st.op = 'update'; st.patch = p; return q; },
      single() { return Promise.resolve(exec(true)); }, maybeSingle() { return Promise.resolve(exec(true)); }, then(res, rej) { return Promise.resolve(exec(false)).then(res, rej); } };
    return q;
  };
  return { from, tables, calls, rpc: async (name, args) => { calls.push(['rpc', name, args]); return rpcs[name] ? rpcs[name](args) : { data: {}, error: null }; } };
}

const request = (o = {}) => ({ instruction: 'Approved. Record the historical ownership change for this lot effective on the stated date (synthetic).', instruction_source: 'owner chat (synthetic)',
  property_id: P, effective_date: '2099-05-28', new_owner: { full_name: 'Alex Example' }, vantaca_account_id: '99000002',
  contact_updates: { email: 'alex@example.test', mailing_address: '100 Example Creek Ln', phone: null, preferences: { general: 'paper', billing: 'paper' } },
  evidence: { kind: 'appraisal_district', instrument_number: 'SYN-001', recording_date: '2099-06-01', grantor: 'Sam Former', grantee: 'Alex Example', basis: 'County appraisal roll names the new owner from the stated date', effective_date_basis: 'deed date on the roll' },
  relayed_by: 'coordinator (synthetic)', relay_provenance: 'claude_code_assisted', ...o });

function world({ start = '2088-02-21' } = {}) {
  const tables = { properties: [{ id: P, street_address: '100 Example Creek Ln', community_id: C, trusted_account_number: '9900000001', vantaca_account_id: '99000001', communities: { name: 'Example Creek' } }],
    v_current_property_owners: [{ property_id: P, owner_contact_id: 'k-old', owner_name: 'Sam Former', tenure_id: T }],
    ownership_tenures: [{ id: T, property_id: P, kind: 'owner', end_date: null, start_date: start, vantaca_account_id: '99000001' }],
    ownership_change_proposals: [], objectives: [], objective_events: [], audit_events: [], owner_of_record_corrections: [] };
  const db = fakeDb(tables, { owner_authorization_request_ownership_transfers: (a) => ({ data: { id: 'auth-1', items: a.p_proposal_ids }, error: null }) });
  const calls = { prepare: [], propose: 0, tools: [] };
  const opened = new Map();
  const deps = {
    attachOrOpen: async (_s, a) => { const created = !opened.has(a.subjectKey); if (created) { opened.set(a.subjectKey, `obj-${opened.size + 1}`); tables.objectives.push({ id: opened.get(a.subjectKey), subject_key: a.subjectKey, owner_persona: a.ownerPersona, status: 'open', community_id: C, subject_refs: a.refs || null }); } return { obj: { id: opened.get(a.subjectKey), created } }; },
    reesePrepare: { EVIDENCE_KINDS: ['closing_packet', 'county_deed', 'appraisal_district', 'title_notice'], prepareTransfer: async (_s, req) => { calls.prepare.push(req); tables.ownership_change_proposals.push({ id: PROP, property_id: P, status: 'pending', evidence: req.evidence, vantaca_account_id: null }); return { action: 'created', proposal_id: PROP, review_flags: [] }; } },
    ownerOfRecord: { propose: async () => { calls.propose++; return { id: 'corr' }; }, requestApproval: async () => ({ id: 'a', code: 'X' }) },
    audit: async (row) => { tables.audit_events.push(row); return 'ae'; },
    runWorkTool: async (name, _c, input) => { calls.tools.push([name, input]); return { ok: true, revoked: [], kept: [] }; },
    postCorrection: { updateOwnerContact: async (_s, a) => { calls.contact = a; return { ok: true, contact_id: 'k-new', result: { mailing_change: 'teammate_change', letters_flagged: 0 } }; }, flagResidencies: async () => [{ id: 'res-1', residency_type: 'renter' }], payorDraft: async () => ({ line: ',"0001",NEW OWNER,,,,,,,,"020",,,,,,', lockbox_verified: true }), statementPreview: async (_s, a) => { calls.preview = a; return { ok: true, run_id: 'run-1' }; } },
  };
  return { db, tables, calls, deps };
}

check('a recorded start that differs from the effective date takes the transfer path, flagged as a conversion correction', async () => {
  const w = world();
  const o = await HC.openRequest(w.db, request(), { deps: w.deps });
  const r = await HC.runRequest(w.db, o.objective_id, { provenance: 'claude_code_assisted', via: 'cli', deps: w.deps });
  assert.strictEqual(r.path, 'transfer'); assert.strictEqual(r.stage, 'awaiting_owner'); assert.match(r.code, /^[0-9A-F]{8}$/);
  const req = w.calls.prepare[0];
  assert.strictEqual(req.settlementDate, '2099-05-28'); assert.strictEqual(req.evidence.conversion_correction, true);
  assert.deepStrictEqual([req.buyer.name, req.buyer.email, req.buyer.phone, req.buyer.mailing_address], ['Alex Example', 'alex@example.test', null, '100 Example Creek Ln']);
  assert.strictEqual(w.calls.propose, 0, 'not the 626 reassign');
  assert.strictEqual(w.tables.ownership_change_proposals[0].vantaca_account_id, '99000002', 'the new reference rides on the transfer; the prior period keeps 99000001');
  assert.strictEqual(w.tables.ownership_tenures[0].vantaca_account_id, '99000001');
  const rpc = w.db.calls.find((c) => c[0] === 'rpc' && c[1] === 'owner_authorization_request_ownership_transfers');
  assert.ok(rpc && /^Owner authorization [0-9A-F]{8}\b/.test(rpc[2].p_subject)); assert.deepStrictEqual(rpc[2].p_proposal_ids, [PROP]);
  assert.ok(!w.db.calls.some((c) => c[0] === 'rpc' && c[1] === 'approve_ownership_proposal'), 'never approved here');
  // Approved by the owner -> the follow-through, without a Vantaca item (the transfer moved it).
  w.tables.ownership_change_proposals[0].status = 'approved';
  const f = await HC.runRequest(w.db, o.objective_id, { deps: w.deps });
  assert.ok(f.done.includes('portal_access') && f.done.includes('kat_balance') && f.done.includes('amanda_verification') && f.done.includes('contact_details'));
  assert.deepStrictEqual([w.calls.contact.basisKind, w.calls.contact.basisId], ['ownership_transfer', PROP]);
  assert.ok(!f.done.includes('vantaca_reference'));
});

check('when the owner names the revoke and the request carries the recorded deed, Reese revokes before the approval, once (also on a request already waiting)', async () => {
  const w = world();
  const o = await HC.openRequest(w.db, request({ instruction: 'Approved. Verify the identity of the existing portal account holder and revoke any former-owner access to this property (synthetic).' }), { deps: w.deps });
  // A request already waiting for the owner (approval requested earlier, before this step existed).
  const obj = w.tables.objectives.find((x) => x.id === o.objective_id);
  obj.subject_refs.steps = { proposed: { path: 'transfer', proposal_id: PROP }, approval_requested: { code: 'ABCD1234', authorization_id: 'a' } };
  w.tables.ownership_change_proposals.push({ id: PROP, property_id: P, status: 'pending' });
  const r = await HC.runRequest(w.db, o.objective_id, { deps: w.deps });
  assert.strictEqual(r.stage, 'awaiting_owner');
  assert.deepStrictEqual(w.calls.tools, [['revoke_former_owner_access', { property_id: P, instruction_objective_id: o.objective_id }]]);
  await HC.runRequest(w.db, o.objective_id, { deps: w.deps });
  assert.strictEqual(w.calls.tools.length, 1, 'once');
});

check('an unrecorded start keeps the 626 owner-of-record correction', async () => {
  const w = world({ start: null });
  const o = await HC.openRequest(w.db, request(), { deps: w.deps });
  const r = await HC.runRequest(w.db, o.objective_id, { provenance: 'claude_code_assisted', via: 'cli', deps: w.deps });
  assert.strictEqual(r.path, 'correction'); assert.strictEqual(w.calls.propose, 1); assert.strictEqual(w.calls.prepare.length, 0);
});

// ---- every downstream path skips a conversion-flagged transfer -----------------------------------------------------------
const flagged = { id: PROP, property_id: P, community_id: C, status: 'pending', effective_start_date: '2099-05-28', evidence: { conversion_correction: true } };

check('Ownership Review / recorder (approveOne): no proration gate, no afterTransfer, no Home Sales row; the transfer itself runs', async () => {
  const BATCH = require('../lib/home_sales/transfer_batch');
  const db = fakeDb({ v_ownership_proposals_queue: [{ id: PROP, status: 'pending', fingerprint: 'fp' }], ownership_change_proposals: [flagged] }, { approve_ownership_proposal: () => ({ data: { seller_end_date: '2099-05-27', buyer_tenure_id: 'tb' }, error: null }) });
  const spy = { gate: 0, after: 0, sale: 0 };
  const TP = { gateTransferProration: async () => { spy.gate++; return { proceed: true }; }, afterTransfer: async () => { spy.after++; return { status: 'posted' }; } };
  const SALE = { ensureSaleForTransfer: async () => { spy.sale++; return { action: 'created' }; } };
  const out = await BATCH.approveOne(db, { row: { proposal_id: PROP, property_id: P, settlement_date: '2099-05-28', fingerprint: 'fp', conversion_correction: true, seller_tenure_id: T }, authorization: { id: 'auth-1', authorized_by_email: 'owner@example.test' }, deps: { TP, SALE } });
  assert.ok(out.ok, JSON.stringify(out)); assert.deepStrictEqual(spy, { gate: 0, after: 0, sale: 0 });
  assert.strictEqual(out.proration, 'skipped_conversion_correction'); assert.strictEqual(out.home_sale, 'skipped_conversion_correction');
  // An ordinary transfer still runs every step.
  const db2 = fakeDb({ v_ownership_proposals_queue: [{ id: PROP, status: 'pending', fingerprint: 'fp' }] }, { approve_ownership_proposal: () => ({ data: { seller_end_date: 'x' }, error: null }) });
  await BATCH.approveOne(db2, { row: { proposal_id: PROP, property_id: P, settlement_date: '2099-05-28', fingerprint: 'fp' }, authorization: { id: 'auth-1', authorized_by_email: 'owner@example.test' }, deps: { TP, SALE } });
  assert.deepStrictEqual(spy, { gate: 1, after: 1, sale: 1 });
});

check('the Ownership Review summary shows no proration for a conversion correction (the plan is never computed)', async () => {
  const BATCH = require('../lib/home_sales/transfer_batch');
  const db = fakeDb({ v_ownership_proposals_queue: [{ ...flagged, fingerprint: 'fp', proposed_owner_name: 'Alex Example' }], ownership_tenures: [{ id: T, property_id: P, kind: 'owner', end_date: null, start_date: '2088-02-21', origin: 'conversion' }], v_current_owner_ledger: [], ar_charges: [], ar_payments: [], portal_user_properties: [], v_current_property_owners: [] });
  let planned = 0;
  const sum = await BATCH.summarize(db, [PROP], { TP: { previewTransferProration: async () => { planned++; return { applies: true }; } } });
  const row = sum.rows[0];
  assert.ok(!row.blocked, JSON.stringify(row)); assert.strictEqual(row.conversion_correction, true); assert.strictEqual(row.proration.applies, false); assert.strictEqual(planned, 0);
});

check('the closing package (fees, capitalization, proration) never includes a conversion correction', async () => {
  const TPKG = require('../lib/home_sales/transfer_package');
  const db = fakeDb({ ownership_change_proposals: [{ ...flagged, properties: { street_address: '100 Example Creek Ln' }, proposed_owner_name: 'Alex Example' }] });
  const pkg = await TPKG.buildPackage(db, { communityId: C, deps: { cutover: async () => '2090-01-01', CS: { loadCapitalization: async () => ({ configured: true, amount_cents: 60000 }) }, TP: {}, SALE: {} } }).catch((e) => ({ error: e.message }));
  const excluded = pkg.excluded || [];
  assert.ok(excluded.some((x) => x.proposal_id === PROP && /conversion correction/.test(x.reason)), JSON.stringify(pkg).slice(0, 400));
  assert.ok(!(pkg.rows || []).some((r) => r.proposal_id === PROP));
});

check('capitalization: not applicable to a conversion correction, and it does not hold the closing open', async () => {
  const CC = require('../lib/home_sales/closing_completion');
  assert.deepStrictEqual(await CC.capitalizationStatus(fakeDb({}), { communityId: C, proposal: flagged }), { status: 'not_applicable' });
  const st = CC.stageOf({ notes: { property_id: P, checks: [] }, recorded: true, proposal: { id: PROP, status: 'approved' }, receipts: [], capitalization: { status: 'not_applicable' } });
  assert.strictEqual(st.done, true);
});

check('closing correspondence: no Home Sales row is written for a conversion correction (nothing to notify on); the reconciliation does not ask for one', async () => {
  const SALE = require('../lib/home_sales/closing_sale');
  const db = fakeDb({ ownership_change_proposals: [{ ...flagged, status: 'approved' }], home_sales: [] });
  const r = await SALE.ensureSaleForTransfer(db, { proposalId: PROP });
  assert.strictEqual(r.action, 'skipped'); assert.ok(/conversion correction/.test(r.reason)); assert.strictEqual(db.tables.home_sales.length, 0);
  assert.strictEqual(CONV.isConversionCorrection({ evidence: { conversion_correction: true } }), true);
  assert.strictEqual(CONV.isConversionCorrection({ evidence: { conversion_correction: 'yes' } }), false, 'only an explicit true');
});

check('welcome packet: no transfer path generates one (the welcome packet is staff-run), so a conversion correction never does', () => {
  const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
  for (const f of ['lib/home_sales/transfer_batch.js', 'lib/team/historical_corrections.js', 'api/ownership_proposals.js', 'lib/home_sales/closing_sale.js']) assert.ok(!/require\([^)]*welcome|welcome_packets|\/welcome\//.test(read(f)), `${f} never triggers a welcome packet`);
  for (const f of ['lib/welcome/assemble.js', 'lib/welcome/render.js', 'lib/welcome/sections.js', 'api/welcome_packets.js']) assert.ok(!/ownership_change_proposals|approve_ownership_proposal/.test(read(f)), `${f} has no transfer trigger`);
});

check('an opened request (relay only) is prepared by Reese herself on her wake pass, teammate_independent', async () => {
  const w = world();
  const o = await HC.openRequest(w.db, request(), { deps: w.deps });
  const due = await HC.dueRequests(w.db, { limit: 5 });
  assert.deepStrictEqual(due.map((x) => x.id), [o.objective_id], 'picked up with no run yet');
  const RB = require('../lib/team/reese_backlog');
  const ran = [];
  await RB.wakeDueClosings(w.db, { deps: { selfStart: async () => ({ started: 0 }), historicalCorrections: { dueRequests: HC.dueRequests, runRequest: async (_s, id, opts) => { ran.push([id, opts.provenance, opts.via]); return { stage: 'awaiting_owner' }; } } } });
  assert.deepStrictEqual(ran, [[o.objective_id, 'teammate_independent', 'server']]);
  const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'reese_historical_correction.js'), 'utf8');
  assert.ok(/if \(openOnly\) \{[^}]*return; \}/.test(src) && src.indexOf('if (openOnly)') < src.indexOf('HC.runRequest('), '--open-only returns before running her step');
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
