// tests/test_transfer_batch.js: batch approval of pending ownership transfers (lib/home_sales/transfer_batch) and
// Reese's preparation path (lib/home_sales/reese_prepare). Synthetic data, an in-memory fake database; no network.
// The database-side rules (Reese cannot approve, deed validation, duplicates, the guard) are proven end to end in
// tests/sql/627_reese_pending_transfers_e2e.mjs. Here:
//   - batch approval applies EACH proposal through approve_ownership_proposal and records ONE authorization record
//     per proposal (event 'authorized', in_app, the owner, that proposal's fingerprint) BEFORE its approval;
//   - a failure in one proposal is reported and the others still complete;
//   - a batch that changed since it was shown applies nothing; no owner, no approval;
//   - a non-owner cannot reach batch approval (the routes check the signed-in owner first);
//   - a verified owner authorization applies exactly its items, skips a changed proposal and a prorating lot;
//   - Reese's module calls only the preparation function, with her authority, and never an approval.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const B = require('../lib/home_sales/transfer_batch');
const R = require('../lib/home_sales/reese_prepare');

let pass = 0, fail = 0;
async function t(name, fn) { try { await fn(); pass++; console.log('PASS ', name); } catch (e) { fail++; console.log('FAIL ', name, '\n   ', e.message); } }

const ID = (n) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
const OWNER = { user_id: '11111111-1111-4111-8111-111111111111', email: 'owner@example.test' };

function world({ n = 3, failIds = [], prorate = [] } = {}) {
  const s = { props: new Map(), events: [], approveCalls: [], marked: [] };
  for (let i = 1; i <= n; i++) {
    s.props.set(ID(i), { id: ID(i), community_id: 'c1', community_name: 'Synthetic', property_id: `lot-${i}`, street_address: `${i} Synthetic Way`, unit: null,
      current_owner_name: `Seller ${i}`, proposed_owner_name: `Buyer ${i}`, source: 'county_deed', status: 'pending', effective_start_date: '2025-06-01',
      created_at: '2026-12-01T22:00:00Z', created_by_principal: 'ai-team:reese', review_flags: [], evidence: { kind: 'county_deed' }, fingerprint: 'f'.repeat(63) + i });
  }
  const TP = {
    previewTransferProration: async (_sb, { propertyId }) => (prorate.includes(propertyId) ? { applies: true, blocked: false, builder_adjustment_cents: 100, homeowner_due_cents: 200 } : { applies: false }),
    gateTransferProration: async () => ({ proceed: true, plan: { applies: false } }),
    afterTransfer: async () => null,
  };
  const SALE = { ensureSaleForTransfer: async () => ({ action: 'created', sale_id: 'sale-1' }) };
  const handle = (q) => {
    const f = (op, k) => q.f.filter((x) => x[0] === op && x[1] === k).map((x) => x[2]);
    if (q.table === 'v_ownership_proposals_queue') {
      const ids = f('in', 'id')[0] || f('eq', 'id');
      const rows = ids.map((id) => s.props.get(id)).filter(Boolean).map((p) => ({ ...p }));
      return q.single ? { data: rows[0] || null, error: null } : { data: rows, error: null };
    }
    if (q.table === 'ownership_tenures') return { data: [{ id: 'ten-' + f('eq', 'property_id')[0], start_date: '2020-01-01', origin: 'import' }], error: null };
    if (['v_current_owner_ledger', 'ar_charges', 'ar_payments'].includes(q.table) && q.head) return { count: 0, error: null };
    if (q.table === 'property_ownerships') return { data: [], error: null };
    if (q.table === 'authorization_events' && q.op === 'insert') {
      const rows = (Array.isArray(q.row) ? q.row : [q.row]).map((r, i) => ({ ...r, id: `ev-${s.events.length + i + 1}` }));
      s.events.push(...rows);
      return q.single ? { data: { id: rows[0].id }, error: null } : { data: rows, error: null };
    }
    return { data: null, error: { message: `fake: ${q.table} not modelled` } };
  };
  const from = (table) => {
    const q = { table, f: [], op: 'select' };
    const api = {
      select(_c, opts) { if (opts && opts.head) q.head = true; return api; },
      insert(row) { q.op = 'insert'; q.row = row; return api; },
      eq(k, v) { q.f.push(['eq', k, v]); return api; }, is(k, v) { q.f.push(['is', k, v]); return api; }, in(k, v) { q.f.push(['in', k, v]); return api; },
      gte(k, v) { q.f.push(['gte', k, v]); return api; }, or(v) { q.f.push(['or', v]); return api; }, limit() { return api; }, order() { return api; },
      maybeSingle() { q.single = 'maybe'; return api; }, single() { q.single = 'one'; return api; },
      then(res, rej) { return Promise.resolve(handle(q)).then(res, rej); },
    };
    return api;
  };
  const rpc = async (name, args) => {
    if (name !== 'approve_ownership_proposal') return { data: null, error: { message: `fake rpc ${name}` } };
    s.approveCalls.push(args);
    const p = s.props.get(args.p_proposal_id);
    // The 627 guard, modelled: an AI-prepared proposal needs a person's authorization of exactly this fingerprint.
    const authed = s.events.some((e) => e.event === 'authorized' && e.target_id === p.id && e.fingerprint === p.fingerprint && e.authorized_by_email && !String(e.authorized_by_email).startsWith('ai-team:'));
    if (!authed) return { data: null, error: { message: 'a person must authorize exactly this proposal', code: '23514' } };
    if (failIds.includes(p.id)) return { data: null, error: { message: 'seller_changed: the seller on this proposal is no longer the current owner', code: 'P0001' } };
    p.status = 'approved';
    return { data: { ok: true, seller_end_date: '2025-05-31', buyer_tenure_id: 'bt', seller_rows_attributed: 0, transfer_exceptions: [], home_sale_id: null }, error: null };
  };
  return { s, supabase: { from, rpc }, deps: { TP, SALE } };
}

(async () => {
  await t('summary: one row per proposal with its fingerprint, seller end, buyer start, GL none', async () => {
    const w = world();
    const sum = await B.summarize(w.supabase, [ID(1), ID(2)], w.deps);
    assert.strictEqual(sum.ready, 2);
    const r = sum.rows[0];
    assert.strictEqual(r.fingerprint, 'f'.repeat(63) + 1);
    assert.strictEqual(r.seller_end, '2025-05-31'); assert.strictEqual(r.buyer_start, '2025-06-01');
    assert.strictEqual(r.gl, 'none'); assert.strictEqual(r.transfer_exceptions, 0); assert.strictEqual(r.grants_affected, 0);
    assert.deepStrictEqual(r.rows_restamped, { ledger: 0, ar_charges: 0, ar_payments: 0 });
    assert.ok(/^[0-9a-f]{64}$/.test(sum.batch_fingerprint));
  });

  await t('batch approval applies each proposal and records one authorization record per proposal, before its approval', async () => {
    const w = world();
    const ids = [ID(1), ID(2), ID(3)];
    const sum = await B.summarize(w.supabase, ids, w.deps);
    const out = await B.approveBatch(w.supabase, { ids, batchFingerprint: sum.batch_fingerprint, owner: OWNER, deps: w.deps });
    assert.strictEqual(out.approved, 3); assert.strictEqual(out.failed, 0);
    assert.strictEqual(w.s.approveCalls.length, 3, 'each proposal through approve_ownership_proposal');
    const authorized = w.s.events.filter((e) => e.event === 'authorized');
    assert.strictEqual(authorized.length, 3);
    for (const id of ids) {
      const a = authorized.filter((e) => e.target_id === id);
      assert.strictEqual(a.length, 1, 'exactly one approval record for ' + id);
      assert.strictEqual(a[0].authority_kind, 'in_app'); assert.strictEqual(a[0].authorized_by_user_id, OWNER.user_id); assert.strictEqual(a[0].authorized_by_email, OWNER.email);
      assert.strictEqual(a[0].fingerprint, w.s.props.get(id).fingerprint); assert.strictEqual(a[0].action_type, 'ownership_transfer');
      assert.strictEqual(a[0].evidence.batch_id, out.batch_id);
    }
    assert.strictEqual(w.s.events.filter((e) => e.event === 'executed').length, 3);
    assert.ok(w.s.approveCalls.every((c) => /owner@example\.test \(owner, Ownership Review batch/.test(c.p_reviewed_by)), 'the reviewer is the signed-in owner');
  });

  await t('a failure in one proposal is reported and the others still complete', async () => {
    const w = world({ failIds: [ID(2)] });
    const ids = [ID(1), ID(2), ID(3)];
    const sum = await B.summarize(w.supabase, ids, w.deps);
    const out = await B.approveBatch(w.supabase, { ids, batchFingerprint: sum.batch_fingerprint, owner: OWNER, deps: w.deps });
    assert.strictEqual(out.approved, 2); assert.strictEqual(out.failed, 1);
    const bad = out.results.find((r) => r.proposal_id === ID(2));
    assert.ok(!bad.ok && /seller_changed/.test(bad.error));
    assert.strictEqual(w.s.props.get(ID(1)).status, 'approved'); assert.strictEqual(w.s.props.get(ID(3)).status, 'approved'); assert.strictEqual(w.s.props.get(ID(2)).status, 'pending');
    assert.strictEqual(w.s.events.filter((e) => e.event === 'execution_failed' && e.target_id === ID(2)).length, 1);
  });

  await t('a batch that changed since it was shown applies nothing', async () => {
    const w = world();
    const sum = await B.summarize(w.supabase, [ID(1), ID(2)], w.deps);
    w.s.props.get(ID(2)).fingerprint = 'e'.repeat(64);
    await assert.rejects(B.approveBatch(w.supabase, { ids: [ID(1), ID(2)], batchFingerprint: sum.batch_fingerprint, owner: OWNER, deps: w.deps }), (e) => e.code === 'stale_batch');
    assert.strictEqual(w.s.approveCalls.length, 0); assert.strictEqual(w.s.events.length, 0);
  });

  await t('no signed-in owner, no approval', async () => {
    const w = world();
    await assert.rejects(B.approveBatch(w.supabase, { ids: [ID(1)], batchFingerprint: 'x', owner: null, deps: w.deps }), (e) => e.code === 'approval_required');
    await assert.rejects(B.approveBatch(w.supabase, { ids: [ID(1)], batchFingerprint: 'x', owner: { email: 'ai-team:reese' }, deps: w.deps }), (e) => e.code === 'approval_required');
    assert.strictEqual(w.s.approveCalls.length, 0);
  });

  await t('a non-owner cannot batch approve: both batch routes check the signed-in owner first, and are registered before /:id', async () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'api', 'ownership_proposals.js'), 'utf8');
    for (const route of ['/batch/summary', '/batch/approve']) {
      const at = src.indexOf(`router.post('${route}'`);
      assert.ok(at > 0, route + ' registered');
      const body = src.slice(at, src.indexOf('router.', at + 10));
      assert.ok(/requireOwner\(req, res\)/.test(body.split('BATCH.')[0]), route + ' checks the owner before any work');
    }
    assert.ok(src.indexOf("router.post('/batch/approve'") < src.indexOf("router.post('/:id/approve'"), "'batch' is never read as a proposal id");
    // An AI-prepared proposal approved one at a time also needs the owner.
    const single = src.slice(src.indexOf("router.post('/:id/approve'"), src.indexOf("router.post('/:id/reject'"));
    assert.ok(/startsWith\('ai-team:'\)\) \{\s*const u = await requireOwner\(req, res\)/.test(single));
  });

  await t('a verified owner authorization applies its items; a changed proposal and a prorating lot are left out', async () => {
    const w = world({ prorate: ['lot-3'] });
    const marked = [];
    const authorization = { id: 'auth-1', scope: 'ownership_transfers', status: 'authorized', authorized_by_email: OWNER.email, authorized_by_user_id: OWNER.user_id,
      evidence: { channel: 'owner_chat', message_timestamp: '2026-12-01T22:00:00Z', message_uuid: 'm-1' },
      items: [1, 2, 3].map((i) => ({ proposal_id: ID(i), fingerprint: 'f'.repeat(63) + i })) };
    w.s.props.get(ID(2)).fingerprint = 'd'.repeat(64);   // changed after the owner authorized it
    // The generic executor records the 'authorized' events from the authorization before running the action.
    for (const it of authorization.items) w.s.events.push({ event: 'authorized', authority_kind: 'request', target_id: it.proposal_id, fingerprint: it.fingerprint, authorized_by_email: OWNER.email });
    const out = await B.executeAuthorized({ supabase: w.supabase, rpc: async (n, a) => { marked.push([n, a]); return {}; } }, authorization, w.deps);
    assert.strictEqual(out.approved, 1, JSON.stringify(out.results)); assert.strictEqual(out.failed, 2);
    assert.ok(/changed after the owner authorized/.test(out.results.find((r) => r.proposal_id === ID(2)).error));
    assert.ok(/prorates assessments/.test(out.results.find((r) => r.proposal_id === ID(3)).error));
    assert.strictEqual(w.s.approveCalls.length, 1); assert.ok(/authorized in chat/.test(w.s.approveCalls[0].p_reviewed_by));
    assert.strictEqual(marked.length, 0, 'not marked executed while items remain');
    assert.ok(!w.s.events.some((e) => e.event === 'authorized' && e.authority_kind === 'in_app'), 'no in_app record is invented for a chat authorization');
  });

  await t('an AI identity can never authorize: approveOne refuses without exactly one authority', async () => {
    const w = world();
    const sum = await B.summarize(w.supabase, [ID(1)], w.deps);
    const out = await B.approveOne(w.supabase, { row: sum.rows[0], deps: w.deps });
    assert.ok(!out.ok && /exactly one authority/.test(out.error)); assert.strictEqual(w.s.approveCalls.length, 0);
  });

  await t('Reese prepares through her authority only: one function, her persona, never an approval', async () => {
    const calls = [];
    const sb = {
      from: () => { const api = { select: () => api, eq: () => api, is: () => api, limit: () => Promise.resolve({ data: [{ id: 'auth-r', persona: 'reese', action_class: 'ownership_transfer_proposal' }], error: null }) }; return api; },
      rpc: async (name, args) => { calls.push([name, args]); return { data: { action: 'created', proposal_id: 'p-1', review_flags: [] }, error: null }; },
    };
    const req = { propertyId: ID(9), settlementDate: '2025-06-01', buyer: { name: 'Pat Buyer' }, evidence: { kind: 'county_deed', instrument_number: '2025000001', recording_date: '2025-06-02', grantor: 'A', grantee: 'Pat Buyer' }, reason: 'Recorded deed in the county record', idempotencyKey: 'reese-test-0001' };
    const out = await R.prepareTransfer(sb, req);
    assert.strictEqual(out.action, 'created');
    assert.deepStrictEqual(calls.map((c) => c[0]), ['ownership_proposal_prepare_ai']);
    assert.strictEqual(calls[0][1].p_authority, 'auth-r'); assert.strictEqual(calls[0][1].p_persona, 'reese');
    const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'home_sales', 'reese_prepare.js'), 'utf8').replace(/\/\/[^\n]*/g, '');
    assert.ok(!/approve_ownership_proposal|authorization_events|\.update\(|\.insert\(/.test(src), 'the module cannot approve or write anything else');
    assert.ok(!/employee|user_id/.test(src), 'no employee path');
  });

  await t('Reese: a bad request is refused before the database; a database refusal is reported, not thrown', async () => {
    assert.ok(R.requestProblems({}).length >= 5);
    assert.ok(R.requestProblems({ propertyId: ID(1), settlementDate: '2025-06-01', buyer: { name: 'X' }, evidence: { kind: 'rumor' }, reason: 'long enough reason', idempotencyKey: 'key-00001' }).some((p) => /evidence.kind/.test(p)));
    const sb = {
      from: () => { const api = { select: () => api, eq: () => api, is: () => api, limit: () => Promise.resolve({ data: [{ id: 'auth-r' }], error: null }) }; return api; },
      rpc: async () => ({ data: null, error: { code: '23514', message: 'a transfer is already pending for this lot' } }),
    };
    const out = await R.prepareTransfer(sb, { propertyId: ID(1), settlementDate: '2025-06-01', buyer: { name: 'Pat' }, evidence: { kind: 'county_deed' }, reason: 'Recorded deed in county', idempotencyKey: 'reese-test-0002' });
    assert.strictEqual(out.action, 'refused'); assert.ok(/already pending/.test(out.reason));
    const none = { from: () => { const api = { select: () => api, eq: () => api, is: () => api, limit: () => Promise.resolve({ data: [], error: null }) }; return api; }, rpc: async () => { throw new Error('must not be called'); } };
    assert.strictEqual((await R.prepareTransfer(none, { propertyId: ID(1), settlementDate: '2025-06-01', buyer: { name: 'Pat' }, evidence: { kind: 'county_deed' }, reason: 'Recorded deed in county', idempotencyKey: 'reese-test-0003' })).action, 'refused');
  });

  await t('the chat recorder and the action registry know the ownership_transfers scope', async () => {
    const rec = require('../scripts/record_owner_chat_authorization.js');
    assert.ok(rec.SCOPES.includes('ownership_transfers'));
    assert.deepStrictEqual(rec.refsOf('ownership_transfers', [ID(1), { proposal_id: ID(2) }]), [ID(1), ID(2)]);
    const a = require('../lib/authorization/actions').actionForScope('ownership_transfers');
    assert.ok(a && a.executable && a.type === 'ownership_transfer' && a.recordsOwnExecution && a.executor === 'ai-team:reese' && a.tier === 1);
    // Ed 2026-12-01: once he approves, it executes with no further step (the chat recorder executes on record).
    const recSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'record_owner_chat_authorization.js'), 'utf8');
    // (the owner-of-record corrections scope shares the same rule since 2026-12-01)
    assert.ok(/if \(a\.scope === 'ownership_transfers'\) a\.execute = true;/.test(recSrc) || /\['ownership_transfers', [^\]]*\]\.includes\(a\.scope\)\) a\.execute = true;/.test(recSrc));
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
