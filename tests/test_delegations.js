// Delegation (Ed 2026-12-04): "Amanda should be delegating accounting transactions to Kat and overseeing completion when
// she encounters a limitation. Lookup limits and permission restrictions cannot be where the work stops."
// lib/team/delegations (delegate, status, verifyPosted) and its run through lib/team/owner_instructions.runPending.
// Fictional associations, lots and people; an in-memory database only.
const assert = require('assert');
const crypto = require('crypto');
const D = require('../lib/team/delegations');
const OI = require('../lib/team/owner_instructions');
const Cap = require('../lib/team/capabilities');
const W = require('../lib/team/work_tools');

let failed = 0;
const tests = [];
const t = (name, fn) => tests.push([name, fn]);

const COM = 'c0000000-0000-4000-8000-000000000001';
const LOT = 'p0000000-0000-4000-8000-000000000001';
const EMAIL = 'e0000000-0000-4000-8000-000000000001';

function db(seed = {}) {
  const tables = { objectives: [], objective_events: [], properties: [{ id: LOT, community_id: COM, street_address: '100 Sample Lane' }], homeowner_transactions: [],
    email_messages: [{ id: EMAIL, sender_email: 'staffer@bedrocktx.com', sender_name: 'Sample Staffer', subject: 'Please post this fee', community_id: COM }], ...seed };
  const get = (o, k) => { if (k.includes('->>')) { const [a, b] = k.split('->>'); return o[a] && o[a][b] != null ? String(o[a][b]) : null; } return o[k]; };
  function q(table) {
    const f = []; let op = 'select'; let payload = null; let lim = null; let ret = false; let one = false;
    const api = {
      select() { ret = true; return api; }, order() { return api; }, limit(x) { lim = x; return api; },
      eq(k, v) { f.push((o) => get(o, k) === v); return api; }, gte(k, v) { f.push((o) => String(o[k]) >= String(v)); return api; },
      like(k, v) { const re = new RegExp('^' + v.replace(/%/g, '.*') + '$'); f.push((o) => re.test(String(o[k] || ''))); return api; },
      ilike(k, v) { const re = new RegExp('^' + v.replace(/%/g, '.*') + '$', 'i'); f.push((o) => re.test(String(o[k] || ''))); return api; },
      in(k, vs) { f.push((o) => vs.includes(get(o, k))); return api; },
      or(expr) { const alts = expr.split(',').map((c) => { const [k, , ...v] = c.split('.'); const re = new RegExp('^' + v.join('.').replace(/%/g, '.*') + '$'); return (o) => re.test(String(o[k] || '')); }); f.push((o) => alts.some((g) => g(o))); return api; },
      maybeSingle() { one = true; return api; }, single() { one = true; return api; },
      update(p) { op = 'update'; payload = p; return api; }, insert(p) { op = 'insert'; payload = p; return api; },
      then(res, rej) {
        const rows = tables[table] || (tables[table] = []);
        let data;
        if (op === 'insert') { const list = (Array.isArray(payload) ? payload : [payload]).map((r) => ({ id: crypto.randomUUID(), created_at: new Date().toISOString(), ...JSON.parse(JSON.stringify(r)) })); rows.push(...list); data = list; }
        else if (op === 'update') { data = rows.filter((o) => f.every((g) => g(o))); for (const o of data) Object.assign(o, JSON.parse(JSON.stringify(payload))); }
        else { data = rows.filter((o) => f.every((g) => g(o))); if (lim != null) data = data.slice(0, lim); }
        data = JSON.parse(JSON.stringify(data));
        return Promise.resolve({ data: one ? (data[0] || null) : (op === 'select' || ret ? data : null), error: null }).then(res, rej);
      },
    };
    return api;
  }
  return { tables, from: q, rpc: async () => ({ data: true, error: null }) };
}

const principal = { kind: 'owner', communities: 'all', properties: 'all', capabilities: new Set(['x']) };
const ctx = (sb, over = {}) => ({ supabase: sb, principal, persona: 'amanda', noKick: true, ...over });
// resolveCommunity is the real lookup; the tests pass no association name unless stubbed.
const withCommunity = (fn) => async () => {
  const L = require('../lib/lookups');
  const orig = L.resolveCommunity;
  L.resolveCommunity = async (_p, name) => (/sample/i.test(String(name)) ? { community: { id: COM, name: 'Sample Estates' } } : { community: null });
  try { await fn(); } finally { L.resolveCommunity = orig; }
};
const APPROVER_KEYS = /approv|authori[sz]ed_by|reviewer/i;
const walk = (x, out = []) => { if (x && typeof x === 'object') for (const [k, v] of Object.entries(x)) { out.push(k); walk(v, out); } return out; };

const engine = (reply) => { const e = { calls: [], answer: async (args) => { e.calls.push(args); return typeof reply === 'function' ? reply(args) : reply; } }; return e; };
const deps = (over = {}) => ({ anthropic: {}, principal, ...over });
const SPEC = { teammate: 'kat', community: 'Sample Estates', request: 'Post the $35.00 payment plan fee dated 2026-08-05 to 100 Sample Lane, as the staffer asked.', limitation: 'my tools do not post charges', source_email_id: EMAIL, expect_property: '100 Sample Lane', expect_amount: '35.00', expect_date: '2026-08-05' };

t('Amanda has the tools; Kat does not', () => {
  assert.ok(Cap.profile('amanda').work_tools.includes('delegate_to_teammate'));
  assert.ok(Cap.profile('amanda').work_tools.includes('delegation_status'));
  assert.ok(!Cap.profile('kat').work_tools.includes('delegate_to_teammate'));
  assert.ok(W.isWorkTool('delegate_to_teammate') && W.isWorkTool('delegation_status'));
});

t('expectOf: amount, date and lot; refuses a partial or bad expectation', () => {
  assert.deepStrictEqual(D.expectOf({}).expect, null);
  assert.deepStrictEqual(D.expectOf({ expect_amount: '$1,035.50', expect_property: '100 Sample Lane', expect_date: '2026-08-05' }).expect, { amount_cents: 103550, date: '2026-08-05', property: '100 Sample Lane' });
  assert.ok(D.expectOf({ expect_amount: '35' }).error);
  assert.ok(D.expectOf({ expect_amount: '-5', expect_property: 'x' }).error);
  assert.ok(D.expectOf({ expect_amount: '5', expect_property: 'x', expect_date: '8/5/2026' }).error);
});

t('delegate: opens one tracked assignment for Kat, Amanda accountable, with origin and expectation; no approver field', withCommunity(async () => {
  const sb = db();
  const r = await D.delegate(ctx(sb), SPEC);
  assert.ok(r.ok, r.error);
  const o = sb.tables.objectives.find((x) => x.id === r.delegation_id);
  assert.strictEqual(o.owner_persona, 'kat'); assert.strictEqual(o.accountable_persona, 'amanda');
  assert.ok(o.subject_key.startsWith('delegation:kat:'));
  const s = o.subject_refs;
  assert.strictEqual(s.kind, 'delegation'); assert.strictEqual(s.action, 'work_request'); assert.strictEqual(s.state, 'pending');
  assert.strictEqual(s.delegated_by, 'amanda'); assert.strictEqual(s.provenance, 'teammate_delegation');
  assert.deepStrictEqual(s.expect, { amount_cents: 3500, date: '2026-08-05', property: '100 Sample Lane' });
  assert.strictEqual(s.origin.email_id, EMAIL); assert.strictEqual(s.origin.requester.email, 'staffer@bedrocktx.com');
  assert.ok(!walk(o).some((k) => APPROVER_KEYS.test(k)), 'no approver field');
  // The same delegation again attaches; it never duplicates.
  const again = await D.delegate(ctx(sb), SPEC);
  assert.ok(again.attached); assert.strictEqual(again.delegation_id, r.delegation_id);
  assert.strictEqual(sb.tables.objectives.length, 1);
}));

t('delegate: refuses an unknown teammate, a thin request, an unknown lot, a missing email', withCommunity(async () => {
  const sb = db();
  assert.ok(!(await D.delegate(ctx(sb), { ...SPEC, teammate: 'reese' })).ok);
  assert.ok(!(await D.delegate(ctx(sb), { ...SPEC, request: 'post it' })).ok);
  assert.ok(!(await D.delegate(ctx(sb), { ...SPEC, expect_property: '999 Nowhere Road' })).ok);
  assert.ok(!(await D.delegate(ctx(sb), { ...SPEC, source_email_id: 'missing' })).ok);
  assert.ok(!(await D.delegate(ctx(sb), { ...SPEC, community: 'Unknown Glen' })).ok);
  assert.strictEqual(sb.tables.objectives.length, 0);
}));

t('runner: Kat works it as herself with Amanda as asker; done only when the posting is on the ledger', withCommunity(async () => {
  const sb = db();
  const r = await D.delegate(ctx(sb), SPEC);
  const e = engine({ ok: true, resolved: true, answer: 'Prepared and posted the $35 fee.', evidence: [{ source: 'accounting_runs', id: 'run1' }], needs: [], work_steps: [{ tool: 'prepare_owner_charge', ok: true }] });
  // Not on the ledger yet: not done, retried.
  let out = await OI.runPending(sb, { deps: deps({ engine: e }) });
  assert.strictEqual(out.ran[0].done, false);
  let o = sb.tables.objectives.find((x) => x.id === r.delegation_id);
  assert.strictEqual(o.subject_refs.state, 'pending'); assert.match(o.subject_refs.result.wait, /not on the homeowner ledger/);
  const call = e.calls[0];
  assert.strictEqual(call.persona, 'kat');
  assert.strictEqual(call.asker.persona, 'amanda');
  assert.ok(/Amanda delegated this work/.test(call.question) && call.question.includes('100 Sample Lane') && call.question.includes('35.00'));
  assert.ok(!/ED'S WORDS/.test(call.question), 'a delegation never presents itself as Ed\'s instruction');
  // The posting lands: the next run closes it with the ledger row as proof.
  sb.tables.homeowner_transactions.push({ id: 'ht1', property_id: LOT, transaction_date: '2026-08-05', amount_cents: 3500, description: 'Payment Plan fee', created_at: new Date(Date.now() + 1000).toISOString() });
  out = await OI.runPending(sb, { deps: deps({ engine: e }) });
  assert.strictEqual(out.ran[0].done, true);
  o = sb.tables.objectives.find((x) => x.id === r.delegation_id);
  assert.strictEqual(o.status, 'resolved'); assert.strictEqual(o.subject_refs.result.ledger.rows[0].id, 'ht1');
}));

t('verifyPosted: a matching posting already there before the delegation is reported as already posted, not as new', withCommunity(async () => {
  const sb = db();
  sb.tables.homeowner_transactions.push({ id: 'old', property_id: LOT, transaction_date: '2026-08-05', amount_cents: 3500, description: 'earlier', created_at: '2026-08-06T00:00:00Z' });
  const r = await D.delegate(ctx(sb), SPEC);
  const v = await D.verifyPosted(sb, { expect: { amount_cents: 3500, date: '2026-08-05', property: '100 Sample Lane' }, community_id: COM, opened_at: sb.tables.objectives.find((x) => x.id === r.delegation_id).subject_refs.opened_at });
  assert.strictEqual(v.posted, true); assert.strictEqual(v.already_posted, true); assert.strictEqual(v.rows[0].id, 'old');
  const none = await D.verifyPosted(sb, { expect: { amount_cents: 2500, date: '2026-08-05', property: '100 Sample Lane' }, community_id: COM });
  assert.strictEqual(none.posted, false);
}));

t('runner: Kat cannot finish -> bounded retries, then back to Amanda with the reason (never dropped)', withCommunity(async () => {
  const sb = db();
  const r = await D.delegate(ctx(sb), SPEC);
  const e = engine({ ok: true, resolved: false, answer: 'Blocked: the period is closed.', evidence: [], needs: ['the August period reopened'], work_steps: [] });
  await OI.runPending(sb, { deps: deps({ engine: e }) });
  await OI.runPending(sb, { deps: deps({ engine: e }) });
  const o = sb.tables.objectives.find((x) => x.id === r.delegation_id);
  assert.strictEqual(o.subject_refs.state, 'stalled'); assert.strictEqual(o.status, 'waiting_human');
  assert.ok(sb.tables.objective_events.some((x) => x.objective_id === r.delegation_id && x.actor === 'amanda' && x.kind === 'escalated'));
}));

t('status: lists the delegation with its state and ledger proof', withCommunity(async () => {
  const sb = db();
  const r = await D.delegate(ctx(sb), SPEC);
  let s = await D.status(ctx(sb), {});
  assert.strictEqual(s.delegations[0].delegation_id, r.delegation_id); assert.strictEqual(s.delegations[0].posted, false);
  sb.tables.homeowner_transactions.push({ id: 'ht2', property_id: LOT, transaction_date: '2026-08-05', amount_cents: 3500, description: 'fee', created_at: new Date(Date.now() + 1000).toISOString() });
  s = await D.status(ctx(sb), {});
  assert.strictEqual(s.delegations[0].posted, true);
}));

t('Amanda\'s engine is told to delegate instead of stopping, only when she has the tool', () => {
  const src = require('fs').readFileSync(require.resolve('../lib/team/answer_engine'), 'utf8');
  assert.ok(src.includes("workTools.includes('delegate_to_teammate')") && /DELEGATE, DO NOT STOP/.test(src));
});

(async () => {
  console.log('delegations');
  for (const [name, fn] of tests) { try { await fn(); console.log(`  ok  ${name}`); } catch (e) { failed++; console.error(`  FAIL ${name}: ${e.stack || e.message}`); } }
  if (failed) { console.error(`\n${failed} failed`); process.exit(1); }
  console.log('\nall passed');
})();
