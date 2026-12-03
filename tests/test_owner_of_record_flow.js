// tests/test_owner_of_record_flow.js - the owner's approval of an owner-of-record correction executes at once
// (Ed 2026-12-01: "Once I approve, the system should execute the approved transactions without further
// administrative involvement from me"), always through the database apply function with Reese as executor, and
// every proposal states who prepared it (a terminal run is never a teammate's own work).
// The database refusals themselves are proved by tests/sql/626, 630 and 635 e2e. Run: node tests/test_owner_of_record_flow.js
const assert = require('assert');
const OOR = require('../lib/home_sales/owner_of_record');
const AC = require('../lib/authorization/actions');
const P = require('../lib/authorization/policy');
const REC = require('../scripts/record_owner_chat_authorization');

let pass = 0, fail = 0;
const tests = [];
const t = (name, fn) => tests.push([name, fn]);

const C1 = '11111111-1111-4111-8111-111111111111', S1 = '22222222-2222-4222-8222-222222222222', A1 = '33333333-3333-4333-8333-333333333333';
const FP = 'a'.repeat(64);
function fake({ auth = null, rpcFail = null } = {}) {
  const calls = [];
  let row = auth ? { ...auth } : null;
  const supabase = {
    calls,
    rpc: async (name, args) => {
      calls.push({ name, args });
      if (rpcFail && rpcFail === name) return { data: null, error: { message: `${name} refused: the lot's records changed after the owner authorized this correction` } };
      if (name === 'owner_authorization_record_in_app') { row = { ...row, status: 'authorized', authorized_by_user_id: args.p_user_id, authorized_by_email: args.p_email, evidence: args.p_evidence }; return { data: { status: 'authorized' }, error: null }; }
      if (/_apply$/.test(name)) return { data: { status: 'applied', no_op: false }, error: null };
      return { data: { id: 'new', items: [] }, error: null };
    },
    from: () => {
      const q = { select: () => q, eq: () => q, in: () => q, order: () => q, limit: () => q,
        maybeSingle: async () => ({ data: row, error: null }), single: async () => ({ data: row, error: null }) };
      return q;
    },
  };
  return supabase;
}
const events = () => { const rec = []; return { rec, recordEvents: async (_s, evs) => { rec.push(...evs); return evs; } }; };
const authOf = (item, extra = {}) => ({ id: A1, scope: 'owner_of_record_corrections', status: 'requested', items: [item], requested_by: 'ai-team:reese', coordinator: 'ai-team:amanda', subject: 'Owner authorization ABCD1234: x', ...extra });

t('targetOf: a set request and a single request are told apart; anything else is refused', () => {
  assert.deepStrictEqual(OOR.targetOf(authOf({ set_id: S1, fingerprint: FP })).kind, 'set');
  assert.deepStrictEqual(OOR.targetOf(authOf({ correction_id: C1, fingerprint: FP })).kind, 'correction');
  assert.throws(() => OOR.targetOf(authOf({ proposal_id: C1 })), /names no correction/);
  assert.throws(() => OOR.targetOf({ scope: 'ownership_transfers', items: [{ correction_id: C1 }] }), /not an owner-of-record/);
  assert.throws(() => OOR.targetOf({ scope: 'owner_of_record_corrections', items: [{ correction_id: C1 }, { correction_id: S1 }] }), /not an owner-of-record/);
});

t('executeAuthorized: a set runs the set apply with Reese as executor and records the owner\'s authorization first', async () => {
  const sb = fake(); const ev = events();
  const out = await OOR.executeAuthorized({ supabase: sb }, authOf({ set_id: S1, fingerprint: FP }, { status: 'authorized', evidence: { channel: 'owner_chat' }, authorized_by_email: 'o@x' }), { events: ev });
  assert.strictEqual(out.ok, true);
  assert.deepStrictEqual(sb.calls.map((c) => c.name), ['owner_of_record_correction_set_apply']);
  assert.deepStrictEqual(sb.calls[0].args, { p_set: S1, p_authorization: A1, p_executed_by: 'ai-team:reese' });
  assert.strictEqual(ev.rec[0].event, 'authorized'); assert.strictEqual(ev.rec[0].channel, 'owner_chat');
});

t('executeAuthorized: a single correction runs the single apply', async () => {
  const sb = fake(); const ev = events();
  const out = await OOR.executeAuthorized({ supabase: sb }, authOf({ correction_id: C1, fingerprint: FP }, { status: 'authorized', evidence: { channel: 'in_app' }, authorized_by_email: 'o@x' }), { events: ev });
  assert.strictEqual(out.ok, true);
  assert.deepStrictEqual(sb.calls[0], { name: 'owner_of_record_correction_apply', args: { p_correction: C1, p_authorization: A1, p_executed_by: 'ai-team:reese' } });
});

t('executeAuthorized: a database refusal is recorded as execution_failed and reported, never retried', async () => {
  const sb = fake({ rpcFail: 'owner_of_record_correction_apply' }); const ev = events();
  const out = await OOR.executeAuthorized({ supabase: sb }, authOf({ correction_id: C1, fingerprint: FP }, { status: 'authorized', evidence: { channel: 'in_app' }, authorized_by_email: 'o@x' }), { events: ev });
  assert.strictEqual(out.ok, false); assert.match(out.error, /changed after the owner authorized/);
  assert.strictEqual(sb.calls.length, 1);
  assert.deepStrictEqual(ev.rec.map((e) => e.event), ['authorized', 'execution_failed']);
  assert.strictEqual(ev.rec[1].executed_by, 'ai-team:reese');
});

t('executeAuthorized: nothing runs without the owner\'s authorization', async () => {
  const sb = fake();
  await assert.rejects(OOR.executeAuthorized({ supabase: sb }, authOf({ correction_id: C1, fingerprint: FP })), /has not authorized/);
  assert.strictEqual(sb.calls.length, 0);
});

t('approveInApp: the signed-in owner approves exactly what was shown, then it applies at once', async () => {
  const sb = fake({ auth: authOf({ correction_id: C1, fingerprint: FP }) }); const ev = events();
  const out = await OOR.approveInApp(sb, { authorizationId: A1, fingerprint: FP, owner: { user_id: 'u-owner', email: 'owner@x' } }, { events: ev });
  assert.strictEqual(out.ok, true);
  assert.deepStrictEqual(sb.calls.map((c) => c.name), ['owner_authorization_record_in_app', 'owner_of_record_correction_apply']);
  assert.deepStrictEqual(sb.calls[0].args.p_evidence.channel, 'in_app');
  assert.strictEqual(sb.calls[0].args.p_evidence.user_id, 'u-owner');
  assert.strictEqual(sb.calls[0].args.p_user_id, 'u-owner');
});

t('approveInApp: a request changed since it was shown is refused before anything is recorded', async () => {
  const sb = fake({ auth: authOf({ correction_id: C1, fingerprint: FP }) });
  await assert.rejects(OOR.approveInApp(sb, { authorizationId: A1, fingerprint: 'b'.repeat(64), owner: { user_id: 'u', email: 'e' } }), /changed since it was shown/);
  assert.strictEqual(sb.calls.length, 0);
});

t('approveInApp: an already-approved request, another scope, or no signed-in owner is refused', async () => {
  await assert.rejects(OOR.approveInApp(fake({ auth: authOf({ correction_id: C1, fingerprint: FP }, { status: 'executed' }) }), { authorizationId: A1, fingerprint: FP, owner: { user_id: 'u', email: 'e' } }), /already executed/);
  await assert.rejects(OOR.approveInApp(fake({ auth: authOf({ correction_id: C1, fingerprint: FP }, { scope: 'ownership_transfers' }) }), { authorizationId: A1, fingerprint: FP, owner: { user_id: 'u', email: 'e' } }), /no such owner-of-record/);
  await assert.rejects(OOR.approveInApp(fake({ auth: authOf({ correction_id: C1, fingerprint: FP }) }), { authorizationId: A1, fingerprint: FP, owner: null }), /signed-in owner/);
});

t('propose: an AI principal must state who prepared it; a terminal run can never claim the teammate', async () => {
  const base = { propertyId: C1, operation: 'repoint_ownership', spec: {}, evidence: {}, reason: 'r', proposedBy: 'ai-team:reese' };
  await assert.rejects(OOR.propose(fake(), { ...base, via: 'cli' }), /states who prepared it/);
  await assert.rejects(OOR.propose(fake(), { ...base, via: 'cli', provenance: 'teammate_independent' }), /not the teammate's own work/);
  await assert.rejects(OOR.propose(fake(), { ...base, provenance: 'claude_code_direct' }), /say where the proposal comes from/);
  const sb = fake();
  await OOR.propose(sb, { ...base, via: 'cli', provenance: 'claude_code_direct' });
  assert.strictEqual(sb.calls[0].name, 'owner_of_record_correction_propose');
  assert.strictEqual(sb.calls[0].args.p_provenance, 'claude_code_direct');
  const sb2 = fake();
  await OOR.propose(sb2, { set: true, members: [], reason: 'r', proposedBy: 'ai-team:reese', via: 'server', provenance: 'teammate_independent' });
  assert.strictEqual(sb2.calls[0].name, 'owner_of_record_correction_set_propose');
});

t('the action registry: scope owner_of_record_corrections, executed by Reese, tier 2, in the app or verified chat', () => {
  const a = AC.actionForScope('owner_of_record_corrections');
  assert.ok(a && a.executable && a.recordsOwnExecution);
  assert.strictEqual(a.executor, 'ai-team:reese');
  assert.strictEqual(a.tier, 2);
  assert.ok(P.channelAllowed(2, 'owner_chat') && P.channelAllowed(2, 'in_app'));
  assert.strictEqual(a.targetOf({ set_id: S1 }), S1);
});

t('listPending: a request whose correction was withdrawn (the duplicate) is not shown, so the owner never approves the same correction twice', async () => {
  const C2 = '66666666-6666-4666-8666-666666666666', A2 = '77777777-7777-4777-8777-777777777777';
  const req = (id, cid, code) => ({ id, scope: 'owner_of_record_corrections', subject: `Owner authorization ${code}: owner-of-record correction`, summary: 's', status: 'requested',
    requested_at: '2026-12-01T00:00:00Z', expires_at: '2099-01-01T00:00:00Z', requested_by: 'ai-team:reese', items: [{ correction_id: cid, fingerprint: FP, address: '1 Test Lane' }] });
  const corr = (id, status) => ({ id, status, operation: 'reassign_tenure_owner', reason: 'r', evidence: {}, provenance: null, planned: { before: { ownerships: [] }, after: { ownerships: [] }, writes: [] } });
  const tables = { owner_authorizations: [req(A1, C1, 'AAAA1111'), req(A2, C2, 'BBBB2222')], owner_of_record_corrections: [corr(C1, 'proposed'), corr(C2, 'withdrawn')] };
  const sb = { rpc: async () => ({ data: null, error: null }), from: (tb) => { const q = { select: () => q, eq: () => q, in: () => q, order: () => q, limit: () => q,
    then: (res, rej) => Promise.resolve({ data: tables[tb] || [], error: null }).then(res, rej) }; return q; } };
  const out = await OOR.listPending(sb);
  assert.deepStrictEqual(out.map((r) => r.code), ['AAAA1111']);
  // Sets: the set itself and every member must still be proposed.
  const tSet = { kind: 'set', id: 'S' };
  assert.strictEqual(OOR.isLive(tSet, [corr(C1, 'proposed'), corr(C2, 'proposed')], [C1, C2], { id: 'S', status: 'proposed' }), true);
  assert.strictEqual(OOR.isLive(tSet, [corr(C1, 'proposed'), corr(C2, 'proposed')], [C1, C2], { id: 'S', status: 'withdrawn' }), false);
  assert.strictEqual(OOR.isLive(tSet, [corr(C1, 'proposed'), corr(C2, 'applied')], [C1, C2], { id: 'S', status: 'proposed' }), false);
  assert.strictEqual(OOR.isLive({ kind: 'correction', id: C1 }, [], [C1]), false, 'a correction that cannot be read is not shown');
});

t('listPending: an open request is listed with who is named now and after (a new contact by its planned name), and whether it is current', async () => {
  // Scar 2026-12-02: the request query left out `scope`, so every request was skipped and Ownership Review showed none.
  const K = '44444444-4444-4444-8444-444444444444', N = '55555555-5555-4555-8555-555555555555';
  const tables = {
    owner_authorizations: [{ id: A1, scope: 'owner_of_record_corrections', subject: 'Owner authorization ABCD1234: owner-of-record correction', summary: 's', status: 'requested',
      requested_at: '2026-12-01T00:00:00Z', expires_at: '2099-01-01T00:00:00Z', requested_by: 'ai-team:reese', items: [{ correction_id: C1, fingerprint: FP, address: '1 Test Lane' }] }],
    owner_of_record_corrections: [{ id: C1, status: 'proposed', operation: 'reassign_tenure_owner', reason: 'r', evidence: { deed_instrument: 'X' }, provenance: null, planned: {
      before: { ownerships: [{ contact_id: K, tenure_id: 't' }], balances: { t: 100 }, ledger: [{ id: 'h1' }] }, after: { ownerships: [{ contact_id: K, tenure_id: 'p', end_date: '2022-03-28' }, { contact_id: N, tenure_id: 't', start_date: '2022-03-29' }], balances: { t: 100 }, ledger: [{ id: 'h1', resolved_owner: 't' }] },
      writes: [{ table: 'contacts', op: 'insert', id: N, full_name: 'Buyer Person' }, { table: 'homeowner_transactions', op: 'restamp' }] } }],
    contacts: [{ id: K, full_name: 'Seller Person' }],
    record_provenance_notes: [{ subject_id: C1, provenance: 'claude_code_direct', note: 'n' }],
    homeowner_transactions: [{ id: 'h0', transaction_date: '2026-01-01', amount_cents: 50, description: 'old import', tenure_id: 't', source_batch_id: 'b0' },
      { id: 'h1', transaction_date: '2026-07-31', amount_cents: 100, description: 'opening', tenure_id: 't', source_batch_id: 'b1' }],
    transaction_upload_batches: [{ id: 'b0', status: 'reverted', period_label: 'old' }, { id: 'b1', status: 'committed', period_label: 'conversion' }],
  };
  const selects = []; const rpcs = [];
  const sb = {
    rpc: async (name) => { rpcs.push(name); return { data: FP, error: null }; },
    from: (tb) => { const q = { select: (cols) => { selects.push([tb, cols]); return q; }, eq: () => q, in: () => q, order: () => q, limit: () => q,
      then: (res, rej) => Promise.resolve({ data: tables[tb] || [], error: null }).then(res, rej) }; return q; },
  };
  const out = await OOR.listPending(sb);
  assert.strictEqual(out.length, 1, 'the open request is listed');
  assert.ok(/\bscope\b/.test(selects.find((s) => s[0] === 'owner_authorizations')[1]), 'the request query reads scope');
  const r = out[0];
  assert.strictEqual(r.code, 'ABCD1234'); assert.strictEqual(r.current, null);
  // Page load reads stored data only (2026-12-02 incident): no dry run, no fingerprint function, no RPC at all.
  assert.deepStrictEqual(rpcs, []);
  assert.deepStrictEqual(r.lots[0].before.map((x) => x.name), ['Seller Person']);
  assert.deepStrictEqual(r.lots[0].after.map((x) => x.name), ['Seller Person', 'Buyer Person (new contact)']);
  assert.strictEqual(r.lots[0].restamps, 1); assert.strictEqual(r.provenance_notes.length, 1);
  // Every row on the lot is shown: the ledger of record with whose period it is after, and superseded history marked.
  assert.deepStrictEqual(r.lots[0].ledger.map((x) => [x.id, x.in_ledger, x.owner_after]), [['h0', false, null], ['h1', true, 'Buyer Person (new contact)']]);
  assert.strictEqual(r.lots[0].history_rows, 1);
  assert.deepStrictEqual(r.lots[0].balance_owners_before, [{ period: 't', owners: 'Seller Person', cents: 100 }]);
  assert.deepStrictEqual(r.lots[0].balance_owners_after, [{ period: 't', owners: 'Buyer Person (new contact)', cents: 100 }]);
});

t('the chat recorder: the scope executes once recorded; one correction or one set per request', async () => {
  assert.ok(REC.SCOPES.includes('owner_of_record_corrections'));
  assert.deepStrictEqual(REC.refsOf('owner_of_record_corrections', [{ set_id: S1 }]), [S1]);
  assert.deepStrictEqual(REC.refsOf('owner_of_record_corrections', [C1]), [C1]);
  const called = [];
  const rpc = async (n, a) => { called.push([n, a]); return { id: 'x' }; };
  await REC.createRequest(null, rpc, 'owner_of_record_corrections', [{ set_id: S1 }], { subject: 's', summary: 'm', ownerEmail: 'o', requestedBy: 'r', hours: 24 });
  await REC.createRequest(null, rpc, 'owner_of_record_corrections', [C1], { subject: 's', summary: 'm', ownerEmail: 'o', requestedBy: 'r', hours: 24 });
  assert.deepStrictEqual(called.map((c) => c[0]), ['owner_authorization_request_owner_of_record_correction_set', 'owner_authorization_request_owner_of_record_correction']);
  await assert.rejects(REC.createRequest(null, rpc, 'owner_of_record_corrections', [C1, S1], { subject: 's' }), /exactly one/);
  const src = require('fs').readFileSync(require.resolve('../scripts/record_owner_chat_authorization.js'), 'utf8');
  assert.ok(/\['ownership_transfers', 'owner_of_record_corrections'\]\.includes\(a\.scope\)\) a\.execute = true/.test(src), 'auto-execute on record');
});

(async () => {
  for (const [name, fn] of tests) { try { await fn(); pass++; console.log('PASS ', name); } catch (e) { fail++; console.log('FAIL ', name, '-', e.message); } }
  console.log(`\nowner-of-record flow: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
