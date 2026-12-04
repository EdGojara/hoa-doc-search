// Owner instruction recorder (Ed 2026-12-03): "Establish a standard way for my instructions through Claude Code to
// become tracked assignments for any AI teammate. Preserve the original instruction and its source. Do not fabricate
// approvals in my name or bypass existing authorization requirements."
// scripts/record_owner_instruction.verify (transcript verification) and lib/team/owner_instructions (record, runPending).
// Synthetic transcript and an in-memory database only.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const REC = require('../scripts/record_owner_instruction');
const OI = require('../lib/team/owner_instructions');

let failed = 0;
const tests = [];
const t = (name, fn) => tests.push([name, fn]);

// ---- a synthetic Claude Code transcript --------------------------------------------------------------------------
const S = 'synthetic-oi-session-0001';
let n = 0;
const uid = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
function transcript(rows) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'oi-')), `${S}.jsonl`);
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return file;
}
const now = new Date();
const ts = (minAgo) => new Date(now.getTime() - minAgo * 60e3).toISOString();
const A1 = uid(); const U1 = uid(); const A2 = uid(); const UOLD = uid();
const ED = 'Yes, have Kat verify and correct the three Sample Estates returned-check fees from $35 to $25. Research the $62 Pine balance.';
const ROWS = [
  { type: 'user', uuid: UOLD, parentUuid: null, sessionId: S, isSidechain: false, timestamp: ts(60 * 30), userType: 'external', origin: { kind: 'human' }, message: { role: 'user', content: 'Old: have Kat research the Pine balance.' } },
  { type: 'assistant', uuid: A1, parentUuid: UOLD, sessionId: S, isSidechain: false, timestamp: ts(10), message: { role: 'assistant', content: [{ type: 'text', text: 'Should Kat correct the Sample Estates fees?' }] } },
  { type: 'user', uuid: U1, parentUuid: A1, sessionId: S, isSidechain: false, timestamp: ts(9), userType: 'external', origin: { kind: 'human' }, message: { role: 'user', content: ED } },
  { type: 'assistant', uuid: A2, parentUuid: U1, sessionId: S, isSidechain: false, timestamp: ts(8), message: { role: 'assistant', content: [{ type: 'text', text: 'I will have Kat correct the Sample Estates fees and post every credit now.' }] } },
];
const FILE = transcript(ROWS);
const base = { session: S, transcript: FILE, persona: 'kat', action: 'work_request', target: 'pine-62' };

t('verifies Ed\'s genuine line and keeps his words and source', async () => {
  const v = await REC.verify({ ...base, message: U1, quote: 'Research the $62 Pine balance.', names: 'Pine' }, { now });
  assert.ok(v.ok, (v.problems || []).join(' | '));
  assert.strictEqual(v.spec.evidence.channel, 'owner_chat');
  assert.strictEqual(v.spec.evidence.message_uuid, U1);
  assert.strictEqual(v.spec.evidence.instruction_text, ED);
  assert.ok(/^[0-9a-f]{64}$/.test(v.spec.evidence.line_sha256));
});
t('refuses a line that is not the owner\'s (an assistant line)', async () => {
  const v = await REC.verify({ ...base, message: A2, quote: 'post every credit now', names: 'Sample Estates' }, { now });
  assert.ok(!v.ok);
});
t('refuses a quote that is not verbatim in his message', async () => {
  const v = await REC.verify({ ...base, message: U1, quote: 'Research the $620 Pine balance and waive it.', names: 'Pine' }, { now });
  assert.ok(!v.ok); assert.ok(v.problems.some((p) => /quote/i.test(p)), v.problems.join(' | '));
});
t('refuses an old line (24-hour limit)', async () => {
  const v = await REC.verify({ ...base, message: UOLD, quote: 'have Kat research the Pine balance', names: 'Pine' }, { now });
  assert.ok(!v.ok); assert.ok(v.problems.some((p) => /hours old/.test(p)), v.problems.join(' | '));
});
t('refuses work his words do not name', async () => {
  const v = await REC.verify({ ...base, message: U1, quote: 'Research the $62 Pine balance.', names: 'Canyon Creek' }, { now });
  assert.ok(!v.ok); assert.ok(v.problems.some((p) => /not identifiable/.test(p)));
});
t('refuses any approver option', async () => {
  await assert.rejects(REC.verify({ ...base, message: U1, quote: 'Research the $62 Pine balance.', names: 'Pine', 'approved-by': 'ed' }, { now }), /not an approval/);
});

// ---- an in-memory database --------------------------------------------------------------------------------------
function db(seed = {}) {
  const tables = { objectives: [], objective_events: [], ...JSON.parse(JSON.stringify(seed)) };
  const get = (o, k) => { if (k.includes('->>')) { const [a, b] = k.split('->>'); return o[a] && o[a][b] != null ? String(o[a][b]) : null; } return o[k]; };
  function q(table) {
    const f = []; let op = 'select'; let payload = null; let lim = null; let ret = false;
    const api = {
      select() { ret = true; return api; }, order() { return api; }, limit(x) { lim = x; return api; },
      eq(k, v) { f.push((o) => get(o, k) === v); return api; }, like(k, v) { const re = new RegExp('^' + v.replace(/%/g, '.*') + '$'); f.push((o) => re.test(String(o[k] || ''))); return api; },
      in(k, vs) { f.push((o) => vs.includes(get(o, k))); return api; },
      or(expr) { const alts = expr.split(',').map((c) => { const [k, opx, ...v] = c.split('.'); const re = new RegExp('^' + v.join('.').replace(/%/g, '.*') + '$'); return (o) => opx === 'like' && re.test(String(o[k] || '')); }); f.push((o) => alts.some((g) => g(o))); return api; },
      not(k, opx, v) { const vs = v.replace(/[()]/g, '').split(','); f.push((o) => !vs.includes(o[k])); return api; },
      update(p) { op = 'update'; payload = p; return api; }, insert(p) { op = 'insert'; payload = p; return api; },
      then(res, rej) {
        try {
          const rows = tables[table] || (tables[table] = []);
          let data;
          if (op === 'insert') { const list = (Array.isArray(payload) ? payload : [payload]).map((r) => ({ id: crypto.randomUUID(), created_at: new Date().toISOString(), ...JSON.parse(JSON.stringify(r)) })); rows.push(...list); data = list; }
          else if (op === 'update') { data = rows.filter((o) => f.every((g) => g(o))); for (const o of data) Object.assign(o, JSON.parse(JSON.stringify(payload))); }
          else { data = rows.filter((o) => f.every((g) => g(o))); if (lim != null) data = data.slice(0, lim); }
          return Promise.resolve({ data: op === 'select' || ret ? JSON.parse(JSON.stringify(data)) : null, error: null }).then(res, rej);
        } catch (e) { return Promise.resolve({ data: null, error: { message: e.message } }).then(res, rej); }
      },
    };
    return api;
  }
  return { tables, from: q, rpc: async () => ({ data: true, error: null }) };
}

async function evidence(quote = 'Research the $62 Pine balance.', names = 'Pine', message = U1) {
  const v = await REC.verify({ ...base, message, quote, names }, { now });
  assert.ok(v.ok, (v.problems || []).join(' | '));
  return v.spec.evidence;
}
const APPROVER_KEYS = /approv|authori[sz]ed_by|reviewer/i;
const walk = (x, out = []) => { if (x && typeof x === 'object') for (const [k, v] of Object.entries(x)) { out.push(k); walk(v, out); } return out; };

t('records an assignment for the teammate, Amanda accountable, with his verbatim words, source and provenance; no approver', async () => {
  const sb = db();
  const r = await OI.record(sb, { persona: 'kat', action: 'work_request', target_id: 'pine-62', title: 'Pine $62', request: 'Research the $62 balance', evidence: await evidence(), domain: 'accounting', next_action_due: '2026-12-10' });
  const o = sb.tables.objectives.find((x) => x.id === r.id);
  assert.strictEqual(o.owner_persona, 'kat'); assert.strictEqual(o.accountable_persona, 'amanda');
  assert.strictEqual(o.subject_key, 'owner_instruction:work_request:kat:pine-62');
  assert.strictEqual(o.subject_refs.instruction, ED);
  assert.strictEqual(o.subject_refs.source.message_uuid, U1);
  assert.strictEqual(o.subject_refs.provenance, 'claude_code_assisted');
  assert.strictEqual(o.subject_refs.recorded_by, "Claude Code recorded Ed's chat instruction");
  assert.strictEqual(o.subject_refs.state, 'pending');
  assert.ok(!walk(o).some((k) => APPROVER_KEYS.test(k)), 'no approver field is written');
  assert.ok(sb.tables.objective_events.some((e) => e.objective_id === r.id && e.kind === 'opened' && e.summary.includes(ED.slice(0, 40))));
});
t('refuses approver fields and a missing verified source', async () => {
  const sb = db();
  await assert.rejects(OI.record(sb, { persona: 'kat', action: 'work_request', target_id: 'x', evidence: await evidence(), authorized_by: 'ed@x' }), /not an approval/);
  await assert.rejects(OI.record(sb, { persona: 'kat', action: 'work_request', target_id: 'x', evidence: { channel: 'owner_chat', instruction_text: 'do it' } }), /verified source/);
  await assert.rejects(OI.record(sb, { persona: 'nobody', action: 'work_request', target_id: 'x', evidence: await evidence() }), /unknown teammate/);
  await assert.rejects(OI.record(sb, { persona: 'emma', action: 'policy_fee_correction', target_id: 'x', evidence: await evidence() }), /Kat's class/);
});
t('dedupes on (persona, action, target): the same message is a duplicate; a new one attaches', async () => {
  const sb = db();
  const a = await OI.record(sb, { persona: 'kat', action: 'work_request', target_id: 'pine-62', request: 'r', evidence: await evidence() });
  const b = await OI.record(sb, { persona: 'kat', action: 'work_request', target_id: 'pine-62', request: 'r', evidence: await evidence() });
  assert.strictEqual(b.id, a.id); assert.ok(b.duplicate);
  const other = { ...(await evidence()), message_uuid: 'another-message', instruction_text: 'Also check the October statement.' };
  const c = await OI.record(sb, { persona: 'kat', action: 'work_request', target_id: 'pine-62', evidence: other, constraints: ['no board contact'] });
  assert.strictEqual(c.id, a.id); assert.ok(c.attached);
  const o = sb.tables.objectives.find((x) => x.id === a.id);
  assert.strictEqual(o.subject_refs.instructions.length, 2);
  assert.deepStrictEqual(o.subject_refs.constraints, ['no board contact']);
  const d = await OI.record(sb, { persona: 'emma', action: 'work_request', target_id: 'pine-62', evidence: await evidence() });
  assert.notStrictEqual(d.id, a.id);
});

// ---- carrying it out --------------------------------------------------------------------------------------------
const engine = (reply) => ({ answer: async (args) => { engine.calls.push(args); return typeof reply === 'function' ? reply(args) : reply; } });
engine.calls = [];
const deps = (over = {}) => ({ anthropic: {}, principal: { kind: 'owner', capabilities: new Set(['x']) }, ...over });

t('work_request: resolved with evidence closes it, the answer is the teammate\'s event', async () => {
  const sb = db();
  const r = await OI.record(sb, { persona: 'kat', action: 'work_request', target_id: 'pine-62', request: 'Research the $62', evidence: await evidence() });
  const e = engine({ ok: true, resolved: true, answer: 'The $62 is two $31 late fees.', evidence: [{ source: 'homeowner_transactions', id: 'abc' }], needs: [], work_steps: [] });
  const out = await OI.runPending(sb, { deps: deps({ engine: e }) });
  assert.strictEqual(out.ran[0].done, true);
  const o = sb.tables.objectives.find((x) => x.id === r.id);
  assert.strictEqual(o.status, 'resolved'); assert.strictEqual(o.subject_refs.state, 'done');
  assert.ok(sb.tables.objective_events.some((x) => x.objective_id === r.id && x.actor === 'kat' && x.summary.includes('two $31 late fees')));
  // The teammate ran as itself, under Ed's principal, with his words verbatim in the brief.
  const call = engine.calls[engine.calls.length - 1];
  assert.strictEqual(call.persona, 'kat'); assert.strictEqual(call.principal.kind, 'owner');
  assert.ok(call.question.includes(ED), 'his words are in the brief');
});
t('work_request: an unresolved answer is retried once, then the same need stalls to Amanda (bounded)', async () => {
  const sb = db();
  const r = await OI.record(sb, { persona: 'kat', action: 'work_request', target_id: 'sc-costs', request: 'Verify the bank costs', evidence: await evidence() });
  const e = engine({ ok: true, resolved: false, answer: 'I need the bank fee schedule.', evidence: [], needs: ['the bank fee schedule'], work_steps: [] });
  await OI.runPending(sb, { deps: deps({ engine: e }) });
  let o = sb.tables.objectives.find((x) => x.id === r.id);
  assert.strictEqual(o.subject_refs.state, 'pending'); assert.strictEqual(o.subject_refs.attempts, 1);
  await OI.runPending(sb, { deps: deps({ engine: e }) });
  o = sb.tables.objectives.find((x) => x.id === r.id);
  assert.strictEqual(o.subject_refs.state, 'stalled'); assert.strictEqual(o.status, 'waiting_human');
  assert.ok(sb.tables.objective_events.some((x) => x.objective_id === r.id && x.kind === 'escalated' && x.actor === 'amanda'));
  const before = sb.tables.objective_events.length;
  const again = await OI.runPending(sb, { deps: deps({ engine: e }) });
  assert.strictEqual(again.pending, 0); assert.strictEqual(sb.tables.objective_events.length, before, 'a stalled assignment is not re-run');
});
t('work waits for the work it depends on', async () => {
  const sb = db();
  const a = await OI.record(sb, { persona: 'kat', action: 'work_request', target_id: 'first', request: 'first', evidence: await evidence() });
  sb.tables.objectives.find((x) => x.id === a.id).subject_refs.state = 'held';
  const b = await OI.record(sb, { persona: 'emma', action: 'work_request', target_id: 'second', request: 'second', evidence: await evidence(), depends_on: [a.id] });
  const e = engine({ ok: true, resolved: true, answer: 'done', evidence: [{ id: 1 }], needs: [] });
  await OI.runPending(sb, { deps: deps({ engine: e }) });
  assert.strictEqual(sb.tables.objectives.find((x) => x.id === b.id).subject_refs.state, 'pending');
  sb.tables.objectives.find((x) => x.id === a.id).status = 'resolved';
  await OI.runPending(sb, { deps: deps({ engine: e }) });
  assert.strictEqual(sb.tables.objectives.find((x) => x.id === b.id).subject_refs.state, 'done');
});
t('policy_fee_correction: a finding is reported, the rest waits for its wake condition, then posts and closes', async () => {
  const sb = db();
  const params = { community_id: '00000000-0000-4000-8000-000000000001', policy_section: '1-E', policy_quote: 'q', charges: [{ original_transaction_id: 'aaaaaaaa-0000-4000-8000-000000000001' }, { original_transaction_id: 'bbbbbbbb-0000-4000-8000-000000000002' }] };
  const r = await OI.record(sb, { persona: 'kat', action: 'policy_fee_correction', target_id: 'fees', request: 'correct the fees', evidence: await evidence(), params });
  let posted = new Map(); let ready = false; let prepares = 0;
  const pfc = { postedFor: async () => posted, prepareCorrections: async (_s, a) => { prepares++; require('../lib/accounting/monthly_runs').assertProvenance(a.by, require('../lib/accounting/monthly_runs').KAT); assert.strictEqual(a.by.provenance, 'teammate_independent'); return { corrections: a.claims.map((c) => (c.original_transaction_id.startsWith('bbbb')
    ? { original_transaction_id: c.original_transaction_id, outcome: 'refused', reasons: ['the returned payment was an ACH payment; the cited provision covers checks only'] }
    : { original_transaction_id: c.original_transaction_id, outcome: ready ? 'posted' : 'held_awaiting_authority', reasons: ready ? [] : ['no standing authority'] })), run: { run_id: 'R' } }; } };
  const standing = { covers: async () => ready };
  await OI.runPending(sb, { deps: deps({ pfc, standing }) });
  let o = sb.tables.objectives.find((x) => x.id === r.id);
  assert.strictEqual(o.subject_refs.state, 'waiting'); assert.strictEqual(o.subject_refs.wake, 'policy_ready');
  const ach = o.subject_refs.result.charges.find((c) => c.original_transaction_id.startsWith('bbbb'));
  assert.strictEqual(ach.outcome, 'not_corrected');
  // Not ready: not re-run (no posting attempt).
  await OI.runPending(sb, { deps: deps({ pfc, standing }) });
  assert.strictEqual(prepares, 1);
  ready = true; posted = new Map([['aaaaaaaa-0000-4000-8000-000000000001', { id: 'L', reference: 'JE-9', correction_cents: 1000 }]]);
  await OI.runPending(sb, { deps: deps({ pfc, standing }) });
  o = sb.tables.objectives.find((x) => x.id === r.id);
  assert.strictEqual(o.subject_refs.state, 'done'); assert.strictEqual(o.status, 'resolved');
});

t('a stall on a code error is re-run once after a new deploy; a need or the same deploy never re-runs it', async () => {
  const sb = db();
  const params = { community_id: '00000000-0000-4000-8000-000000000001', policy_section: '1-E', policy_quote: 'q', charges: [{ original_transaction_id: 'aaaaaaaa-0000-4000-8000-000000000001' }] };
  const r = await OI.record(sb, { persona: 'kat', action: 'policy_fee_correction', target_id: 'fees2', request: 'correct the fees', evidence: await evidence(), params });
  let broken = true; let calls = 0; let posted = new Map();
  const pfc = { postedFor: async () => posted, prepareCorrections: async () => { calls++; if (broken) throw new Error('provenance_required: say who'); posted = new Map([['aaaaaaaa-0000-4000-8000-000000000001', { id: 'L', reference: 'JE-1', correction_cents: 1000 }]]); return { corrections: [], run: { run_id: 'R' } }; } };
  const standing = { covers: async () => true };
  await OI.runPending(sb, { deps: deps({ pfc, standing, commit: 'c1' }) });
  await OI.runPending(sb, { deps: deps({ pfc, standing, commit: 'c1' }) });
  let o = sb.tables.objectives.find((x) => x.id === r.id);
  assert.strictEqual(o.subject_refs.state, 'stalled'); assert.strictEqual(o.subject_refs.stalled_commit, 'c1'); assert.strictEqual(calls, 2);
  await OI.runPending(sb, { deps: deps({ pfc, standing, commit: 'c1' }) });
  assert.strictEqual(calls, 2, 'same deploy: not re-run');
  broken = false;
  await OI.runPending(sb, { deps: deps({ pfc, standing, commit: 'c2' }) });
  o = sb.tables.objectives.find((x) => x.id === r.id);
  assert.strictEqual(calls, 3); assert.strictEqual(o.subject_refs.state, 'done'); assert.strictEqual(o.status, 'resolved'); assert.strictEqual(o.subject_refs.code_retries, 1);
  assert.ok(!OI.codeRetryDue({ state: 'stalled', result: { error: 'x', needs: ['the bank fee schedule'] } }, 'c3'), 'a need is never re-run on a deploy');
  assert.ok(!OI.codeRetryDue({ state: 'stalled', result: { error: 'x' }, code_retries: OI.CODE_RETRIES }, 'c3'), 'bounded');
  assert.ok(!OI.codeRetryDue({ state: 'stalled', result: { error: 'x' } }, null), 'no deploy id, no re-run');
});

t('a run left running by a stopped server is taken up again after the lease expires, as one more bounded attempt', async () => {
  const sb = db();
  const params = { community_id: '00000000-0000-4000-8000-000000000001', policy_section: '1-E', policy_quote: 'q', charges: [{ original_transaction_id: 'aaaaaaaa-0000-4000-8000-000000000001' }] };
  const r = await OI.record(sb, { persona: 'kat', action: 'policy_fee_correction', target_id: 'fees3', request: 'correct the fees', evidence: await evidence(), params });
  const o = sb.tables.objectives.find((x) => x.id === r.id);
  const t0 = Date.parse('2026-12-03T23:25:00Z');
  o.subject_refs = { ...o.subject_refs, state: 'running', started_at: new Date(t0).toISOString(), attempts: 1 };
  let calls = 0; let posted = new Map();
  const pfc = { postedFor: async () => posted, prepareCorrections: async () => { calls++; posted = new Map([['aaaaaaaa-0000-4000-8000-000000000001', { id: 'L', reference: 'JE-2', correction_cents: 1000 }]]); return { corrections: [], run: { run_id: 'R' } }; } };
  const standing = { covers: async () => true };
  await OI.runPending(sb, { deps: deps({ pfc, standing, commit: null, now: t0 + 5 * 60000 }) });
  assert.strictEqual(calls, 0, 'still within the lease: someone may be working it');
  await OI.runPending(sb, { deps: deps({ pfc, standing, commit: null, now: t0 + 31 * 60000 }) });
  const after = sb.tables.objectives.find((x) => x.id === r.id);
  assert.strictEqual(calls, 1); assert.strictEqual(after.subject_refs.state, 'done'); assert.strictEqual(after.subject_refs.attempts, 3);
  assert.ok(!OI.staleRunning({ state: 'pending', started_at: '2026-01-01T00:00:00Z' }, t0));
});

(async () => {
  console.log('owner instruction recorder');
  for (const [name, fn] of tests) { try { await fn(); console.log(`  ok  ${name}`); } catch (e) { failed++; console.error(`  FAIL ${name}: ${e.stack || e.message}`); } }
  if (failed) { console.error(`\n${failed} failed`); process.exit(1); }
  console.log('\nall passed');
})();
