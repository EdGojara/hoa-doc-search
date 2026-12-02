#!/usr/bin/env node
// Amanda's statement-preparation request (Ed 2026-12-02, lib/team/statement_prep_request): recorded on the owner's
// instruction, picked up once, settings recorded without rate or insert approval, one sample preview, never a final.
// Synthetic data only.
const assert = require('assert');
const SP = require('../lib/team/statement_prep_request');

const tests = [];
const check = (name, fn) => tests.push([name, fn]);

function db(T) {
  const from = (table) => {
    const st = { f: [], patch: null, ins: null };
    const ok = (r) => st.f.every(([k, v, op]) => (op === 'in' ? v.includes(r[k]) : op === 'like' ? String(r[k] || '').startsWith(v.replace('%', '')) : k.includes('->') ? ((r.subject_refs || {}).prep || {}).state === v : r[k] === v));
    const q = { select() { return q; }, order() { return q; }, limit() { return q; }, maybeSingle() { st.one = true; return q; },
      eq(k, v) { st.f.push([k, v]); return q; }, in(k, v) { st.f.push([k, v, 'in']); return q; }, like(k, v) { st.f.push([k, v, 'like']); return q; },
      update(p) { st.patch = p; return q; }, insert(r) { st.ins = r; return q; },
      then(res, rej) {
        T[table] = T[table] || [];
        if (st.ins) { T[table].push(st.ins); return Promise.resolve({ data: st.ins, error: null }).then(res, rej); }
        const hit = T[table].filter(ok);
        if (st.patch) hit.forEach((r) => Object.assign(r, st.patch));
        return Promise.resolve({ data: st.one ? hit[0] || null : hit, error: null }).then(res, rej);
      } };
    return q;
  };
  return { from };
}
const request = (T) => ({ attachOrOpen: async (_s, a) => { const o = { id: `obj-${T.objectives.length + 1}`, subject_key: a.subjectKey, status: 'open', owner_persona: a.ownerPersona, subject_refs: a.refs }; T.objectives.push(o); return { obj: { ...o, created: true } }; } });

const PARAMS = { rate_cents: 61500, due_date: '2027-01-01', activity_from: '2026-08-01', notice_text: 'Synthetic notice', rate_approval: { type: 'email', id: 'x' }, announcement_approved: { evidence: 'x' } };
function base() { return { communities: [{ id: 'c1', name: 'Example Estates' }], community_assessment_rate_history: [{ community_id: 'c1', fiscal_year: 2027, owner_class: 'homeowner', annual_amount_cents: 61500 }], objectives: [], objective_events: [] }; }

check('the request is refused without the owner\'s words, with a rate other than the confirmed one, or without a sample cutoff', async () => {
  const T = base(); const s = db(T);
  const orig = require('../lib/amanda/request').attachOrOpen;
  require('../lib/amanda/request').attachOrOpen = request(T).attachOrOpen;
  try {
    assert.ok((await SP.requestPrep(s, { community_id: 'c1', fiscal_year: 2027, params: PARAMS, balance_cutoff: '2026-12-02', requestedBy: 'Claude Code on owner instruction' })).error);
    assert.ok(/not the confirmed/.test((await SP.requestPrep(s, { community_id: 'c1', fiscal_year: 2027, params: { ...PARAMS, rate_cents: 60000 }, balance_cutoff: '2026-12-02', requestedBy: 'Claude Code', ownerWords: 'go' })).error));
    assert.ok((await SP.requestPrep(s, { community_id: 'c1', fiscal_year: 2027, params: PARAMS, requestedBy: 'Claude Code', ownerWords: 'go' })).error);
    const r = await SP.requestPrep(s, { community_id: 'c1', fiscal_year: 2027, params: PARAMS, balance_cutoff: '2026-12-02', requestedBy: 'Claude Code on owner instruction', ownerWords: 'Use the $615 rate for statement preparation and sample testing.' });
    assert.ok(r.objective_id && r.created);
    const p = T.objectives[0].subject_refs.prep;
    assert.strictEqual(T.objectives[0].owner_persona, 'amanda');
    assert.strictEqual(p.trigger_provenance, 'claude_code_assisted');
    assert.ok(!('rate_approval' in p.params) && !('announcement_approved' in p.params), 'rate and insert approvals are never carried by the request');
    assert.ok(/The owner's words: "Use the \$615 rate/.test(T.objective_events[0].summary));
  } finally { require('../lib/amanda/request').attachOrOpen = orig; }
});
check('the pickup claims once, records the settings and requests ONE sample preview (never final)', async () => {
  const T = base();
  T.objectives.push({ id: 'o1', subject_key: 'statement_prep:c1:2027:abc', status: 'open', subject_refs: { kind: 'statement_prep', prep: { state: 'requested', community_id: 'c1', fiscal_year: 2027, params: { rate_cents: 61500, due_date: '2027-01-01', notice_text: 'n' }, sample_count: 5, balance_cutoff: '2026-12-02', requested_by: 'Claude Code on owner instruction', owner_words: 'go', history: [] } } });
  const calls = [];
  const SR = { saveConfig: async (_s, a) => { calls.push(['config', a]); return { config: { id: 'cfg-1' } }; }, requestRun: async (_s, a) => { calls.push(['run', a]); return { run: { id: 'run-1' } }; }, fontAvailable: async () => false };
  const out = await SP.runPending(db(T), { statementRuns: SR });
  assert.strictEqual(out.done, 1);
  assert.deepStrictEqual(calls.map((c) => c[0]), ['config', 'run']);
  assert.strictEqual(calls[1][1].mode, 'preview');
  assert.deepStrictEqual(calls[1][1].sample, { count: 5 });
  assert.ok(/^Amanda \(AI COO\)/.test(calls[0][1].by.who) && calls[0][1].by.provenance === 'teammate_with_human_approval');
  assert.doesNotThrow(() => require('../lib/statements/statement_runs').assertBy(calls[0][1].by), 'the attribution passes the provenance check');
  assert.strictEqual(T.objectives[0].status, 'resolved');
  assert.strictEqual(T.objectives[0].subject_refs.prep.sample_run_id, 'run-1');
  const again = await SP.runPending(db(T), { statementRuns: SR });
  assert.strictEqual(again.checked, 0, 'never carried out twice');
  assert.strictEqual(calls.length, 2);
});
check('a settings failure holds the request for a person and requests no sample', async () => {
  const T = base();
  T.objectives.push({ id: 'o2', subject_key: 'statement_prep:c1:2027:def', status: 'open', subject_refs: { kind: 'statement_prep', prep: { state: 'requested', community_id: 'c1', fiscal_year: 2027, params: {}, sample_count: 5, balance_cutoff: '2026-12-02', requested_by: 'x', owner_words: 'go', history: [] } } });
  let runs = 0;
  const out = await SP.runPending(db(T), { statementRuns: { saveConfig: async () => { throw new Error('a batch config needs rate_cents and due_date'); }, requestRun: async () => { runs++; return {}; }, fontAvailable: async () => false } });
  assert.strictEqual(out.held, 1);
  assert.strictEqual(runs, 0);
  assert.strictEqual(T.objectives[0].status, 'waiting_human');
  const rq = await SP.requeue(db(T), 'o2', { why: 'attribution fixed in the pickup' });
  assert.strictEqual(rq.state, 'requested');
  assert.strictEqual(T.objectives[0].status, 'open');
  assert.ok((await SP.requeue(db(T), 'o2', { why: 'again, not held now' })).error, 'only a held request is requeued');
});

(async () => {
  let fail = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`  ok  ${name}`); } catch (e) { fail += 1; console.log(`  FAIL ${name}\n       ${String(e.stack).split('\n').slice(0, 3).join('\n       ')}`); }
  }
  console.log(`\nstatement prep request: ${tests.length - fail}/${tests.length} passed`);
  process.exit(fail ? 1 : 0);
})();
