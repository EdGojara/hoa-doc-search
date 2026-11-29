// tests/test_void_lineless_journal_entry.js — voiding a posted header with NO lines (migration 615).
// A lineless header has no GL effect; close check GL-02 blocks on it until it is voided, and the ordinary void
// has nothing to reverse. One engine path voids it with no reversal, through a Kat journal-entry run item
// (void_lineless_journal_entry_id, correction class). Synthetic ids and amounts only.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost'; process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const J = require('../lib/accounting/journal_entry_runs');
const P = require('../lib/accounting/posting');
const RULES = require('../lib/authorization/standing_rules');
const SA = require('../lib/authorization/standing');
const OR = require('../lib/accounting/owner_run_authorization');
const LV = require('../lib/accounting/lineless_voids');
const C = require('../lib/close/controls');

const tests = []; const check = (n, fn) => tests.push([n, fn]);
const CID = '00000000-0000-4000-8000-0000000000c1';
const JE = '00000000-0000-4000-8000-00000000e001';
const header = (over = {}) => ({ id: JE, community_id: CID, reference: 'JE-TEST-00001', posting_date: '2026-01-15', status: 'posted', source_module: 'ap_invoice', description: 'synthetic header', total_debits_cents: 12345, ...over });
const facts = (target, over = {}) => ({ community_id: CID, cutover_date: '2026-02-01', posted_refs: new Set(), accounts: {}, linelessTargets: target ? { [JE]: target } : {}, ...over });
const item = (over = {}) => ({ id: 'linelessvoid-JE-TEST-00001', void_lineless_journal_entry_id: JE, evidence: { basis: 'The header has no journal lines and never moved the GL.', source: `journal_entry:${JE}` }, ...over });

check('a posted header with no lines becomes one void proposal: nothing posts, no reversal, amount 0', () => {
  const r = J.buildProposals(facts({ je: header(), line_count: 0, blockers: [] }), [item()]);
  assert.deepStrictEqual(r.exceptions, []);
  assert.strictEqual(r.items.length, 1);
  const p = r.items[0];
  assert.deepStrictEqual(p.entries, []);
  assert.strictEqual(p.amount_cents, 0);
  assert.strictEqual(p.void_lineless.journal_entry_id, JE);
  assert.strictEqual(p.void_lineless.reference, 'JE-TEST-00001');
  assert.ok(/no reversal/.test(p.verification.text));
  assert.strictEqual(r.totals.proposals, 1);
  assert.strictEqual(r.totals.amount_cents, 0);
});

check('refused: any line, a database blocker (detail, AP/AR link, closed period), not posted, no evidence, not this community, not installed', () => {
  const cases = [
    [facts({ je: header(), line_count: 2, blockers: [] }), item(), /has 2 line\(s\)/],
    [facts({ je: header(), line_count: 0, blockers: ['JE-TEST-00001 carries 1 subsidiary-ledger detail row(s)'] }), item(), /subsidiary-ledger detail/],
    [facts({ je: header(), line_count: 0, blockers: ['JE-TEST-00001 is linked from ap_invoices.posting_journal_entry_id (1 row(s))'] }), item(), /ap_invoices/],
    [facts({ je: header(), line_count: 0, blockers: ['JE-TEST-00001 is dated 2026-01-15 in a closed period; it cannot be voided'] }), item(), /closed period/],
    [facts({ je: header({ status: 'draft' }), line_count: 0, blockers: [] }), item(), /is draft/],
    [facts({ je: header(), line_count: 0, blockers: [] }), item({ evidence: { basis: 'short' } }), /evidence/],
    [facts({ je: header(), line_count: 0, blockers: [] }), item({ evidence: null }), /evidence/],
    [facts(null), item(), /not in this community/],
    [facts({ je: header(), line_count: 0, blockers: [] }, { linelessReady: false }), item(), /migration 615/],
  ];
  for (const [f, it, re] of cases) {
    const r = J.buildProposals(f, [it]);
    assert.strictEqual(r.items.length, 0, `expected refusal for ${re}`);
    assert.strictEqual(r.exceptions.length, 1);
    assert.strictEqual(r.exceptions[0].severity, 'blocking');
    assert.ok(re.test(r.exceptions[0].text), `${r.exceptions[0].text} !~ ${re}`);
  }
});

check('idempotent: an already-voided header is marked already and not counted', () => {
  const r = J.buildProposals(facts({ je: header({ status: 'voided' }), line_count: 0, blockers: [] }), [item()]);
  assert.deepStrictEqual(r.exceptions, []);
  assert.strictEqual(r.items[0].already, true);
  assert.strictEqual(r.totals.proposals, 0);
  assert.strictEqual(r.totals.already_posted, 1);
});

check('authority: the item is a correction (Kat\'s journal-entry correction class), not a manual entry, and the run package verifies', () => {
  const p = J.buildProposals(facts({ je: header(), line_count: 0, blockers: [] }), [item()]).items[0];
  assert.strictEqual(RULES.itemClass('journal_entry', p), 'correction');
  const run = { id: 'run1', process: 'journal_entry', status: 'prepared', community_id: CID, exceptions: [], preview: { items: [p] } };
  const units = SA.runUnits(run);
  assert.strictEqual(units.length, 1);
  assert.strictEqual(units[0].cls, 'correction');
  assert.strictEqual(units[0].manual, false);
  assert.deepStrictEqual(RULES.evidenceProblems(units[0].evidence), []);
  const v = OR.verifyRun(run, [p.id]);
  assert.deepStrictEqual(v.problems, []);
});

// ---- the engine call ----------------------------------------------------------------------
function rpcClient(result) { const calls = []; return { calls, rpc: async (name, args) => { calls.push([name, args]); return typeof result === 'function' ? result(name, args) : result; } }; }
const opts = (over = {}) => ({ journal_entry_id: JE, community_id: CID, void_reason: 'Header with no lines, no GL effect.', evidence: { basis: 'The header has no journal lines and never moved the GL.' }, actor: 'Kat Reed (AI accounting manager)', ...over });

check('posting.voidLinelessJournalEntry: requires reason, evidence and actor before touching the database', async () => {
  for (const o of [opts({ journal_entry_id: null }), opts({ community_id: null }), opts({ void_reason: 'short' }), opts({ evidence: null }), opts({ evidence: { basis: 'x' } }), opts({ actor: '' })]) {
    const c = rpcClient({ data: null, error: null });
    await assert.rejects(() => P.voidLinelessJournalEntry({ ...o, client: c }), (e) => e.code === 'invalid_input');
    assert.strictEqual(c.calls.length, 0);
  }
});

check('posting.voidLinelessJournalEntry: calls the one engine function (no reversal) and passes the already-voided no-op through', async () => {
  const c = rpcClient({ data: { already: false, audit_id: 'aud1', entry: { id: JE, status: 'voided', void_reversal_je_id: null } }, error: null });
  const r = await P.voidLinelessJournalEntry({ ...opts(), posted_by_user_id: null, client: c });
  assert.strictEqual(c.calls.length, 1);
  assert.strictEqual(c.calls[0][0], 'gl_void_lineless_entry');
  assert.deepStrictEqual(Object.keys(c.calls[0][1]).sort(), ['p_actor', 'p_community', 'p_evidence', 'p_je', 'p_reason', 'p_user']);
  assert.strictEqual(r.already, false); assert.strictEqual(r.audit_id, 'aud1'); assert.strictEqual(r.entry.void_reversal_je_id, null);
  const again = await P.voidLinelessJournalEntry({ ...opts(), client: rpcClient({ data: { already: true, entry: { id: JE, status: 'voided' } }, error: null }) });
  assert.strictEqual(again.already, true);
});

check('posting.voidLinelessJournalEntry: database refusals surface with a code (blocked, period_closed, not installed)', async () => {
  const fail = (message) => rpcClient({ data: null, error: { message } });
  await assert.rejects(() => P.voidLinelessJournalEntry({ ...opts(), client: fail('lineless_void: JE-TEST-00001 has 3 line(s), so it moves the GL') }), (e) => e.code === 'blocked' && /3 line/.test(e.message));
  await assert.rejects(() => P.voidLinelessJournalEntry({ ...opts(), client: fail('lineless_void: JE-TEST-00001 is dated 2026-01-15 in a closed period; it cannot be voided') }), (e) => e.code === 'period_closed');
  await assert.rejects(() => P.voidLinelessJournalEntry({ ...opts(), client: fail('Could not find the function public.gl_void_lineless_entry(p_actor) in the schema cache') }), (e) => e.code === 'not_installed');
});

check('postApproved: a lineless item runs the engine void with the run, actor and evidence; an already-voided item is a no-op', async () => {
  // A minimal fake of the reads postApproved / loadFacts make for a lineless-only run.
  const state = { status: 'posted' };
  const fake = { from(table) {
    const q = { _t: table };
    for (const m of ['select', 'eq', 'in', 'neq', 'lte', 'gte', 'like', 'limit', 'order', 'contains', 'not', 'is', 'range']) q[m] = () => q;
    q.maybeSingle = () => q; q.single = () => q;
    q.then = (res) => {
      const t = q._t;
      if (t === 'journal_entries') return res({ data: [header({ status: state.status })], error: null });
      if (t === 'journal_entry_lines') return res({ data: [], error: null, count: 0 });
      if (t === 'communities') return res({ data: { gl_cutover_date: '2026-02-01' }, error: null });
      return res({ data: [], error: null });
    };
    return q;
  }, rpc: async (name) => (name === 'gl_lineless_void_blockers' ? { data: [], error: null } : { data: null, error: { message: `unexpected rpc ${name}` } }) };
  const submitted = [item()];
  const pv = { ...J.buildProposals(facts({ je: header(), line_count: 0, blockers: [] }), submitted), submitted };
  const run = { id: 'run-test-1', community_id: CID, preview: pv };
  const seen = []; const orig = P.voidLinelessJournalEntry;
  P.voidLinelessJournalEntry = async (o) => { seen.push(o); return { already: false, audit_id: 'aud1' }; };
  try {
    const out = await J.postApproved(fake, run, { include: [submitted[0].id], approver: 'Kat Reed (AI accounting manager) under standing authority sa1 (correction v1)', approval: { channel: 'standing_authority' } });
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].journal_entry_id, JE);
    assert.strictEqual(seen[0].community_id, CID);
    assert.ok(/run run-test-1/.test(seen[0].void_reason) && /under standing authority/.test(seen[0].void_reason));
    assert.ok(/Kat Reed/.test(seen[0].actor));
    assert.strictEqual(seen[0].evidence.run_id, 'run-test-1');
    assert.ok(seen[0].evidence.basis.length >= 10);
    assert.deepStrictEqual(out.posted.map((x) => [x.reference, x.voided, x.lineless, x.reversal_reference]), [['JE-TEST-00001', true, true, null]]);
    state.status = 'voided';
    const again = await J.postApproved(fake, run, { include: [submitted[0].id], approver: 'x', approval: { channel: 'standing_authority' } });
    assert.strictEqual(seen.length, 1, 'an already-voided header does not reach the engine again');
    assert.strictEqual(again.posted[0].already_voided, true);
  } finally { P.voidLinelessJournalEntry = orig; }
});

check('plan: the run item names the header, its evidence and the neutralization correction', () => {
  const it = LV.voidItem({ header: header(), neutralization: { id: 'n1', reference: 'CONV-TST-NEUT-JE-TEST-00001' }, correcting: { id: 'c1', reference: 'JE-TEST-00009' } });
  assert.strictEqual(it.void_lineless_journal_entry_id, JE);
  assert.ok(/no journal lines/.test(it.evidence.basis) && /JE-TEST-00009/.test(it.evidence.basis));
  assert.strictEqual(it.evidence.source, `journal_entry:${JE}`);
  assert.strictEqual(it.evidence.correcting_journal_entry_id, 'c1');
  assert.ok(it.void_reason.length >= 10);
  const r = J.buildProposals(facts({ je: header(), line_count: 0, blockers: [] }), [it]);
  assert.deepStrictEqual(r.exceptions, []);
});

check('GL-02 is unchanged: a lineless posted header still blocks the close', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'close', 'controls.js'), 'utf8');
  assert.ok(/control\('GL-02', 'General ledger', 'No broken journal entries', broken\.length \? BLOCK : PASS/.test(src));
  void C;
});

check('migration 615: one engine function, no reversal, refusals in the database, 529 guard extended only for a lineless entry', () => {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', '615_void_lineless_journal_entry.sql'), 'utf8');
  assert.ok(/^BEGIN;/m.test(sql) && /^COMMIT;/m.test(sql));
  const fn = sql.slice(sql.indexOf('CREATE OR REPLACE FUNCTION gl_void_lineless_entry'));
  assert.ok(!/INSERT INTO journal_entries\b/.test(fn) && !/INSERT INTO journal_entry_lines/.test(fn), 'writes no reversal');
  assert.ok(/IF o\.status = 'voided' THEN\s+RETURN jsonb_build_object\('already', true/.test(fn), 'already voided is a no-op');
  assert.ok(/gl_lineless_void_blockers\(o\.id\)/.test(fn));
  assert.ok(/voided_at = now\(\), voided_by_user_id = p_user, void_reason/.test(fn));
  assert.ok(/INSERT INTO journal_entry_edits/.test(fn), 'actor + evidence audited');
  const blk = sql.slice(sql.indexOf('CREATE OR REPLACE FUNCTION gl_lineless_void_blockers'), sql.indexOf('CREATE OR REPLACE FUNCTION gl_void_lineless_entry'));
  for (const re of [/FROM journal_entry_lines WHERE journal_entry_id = o\.id/, /FROM gl_subledger_details WHERE journal_entry_id = o\.id/, /confrelid = 'public\.journal_entries'::regclass/, /raw_row_jsonb->>'journal_entry_id'/, /close_is_locked\(/]) assert.ok(re.test(blk), `blockers check ${re}`);
  const guard = sql.slice(sql.indexOf('CREATE OR REPLACE FUNCTION journal_entries_posted_guard'), sql.indexOf('COMMENT ON FUNCTION journal_entries_posted_guard'));
  assert.ok(/current_setting\('trusted\.lineless_void', true\)/.test(guard) && /NOT EXISTS \(SELECT 1 FROM journal_entry_lines l WHERE l\.journal_entry_id = NEW\.id\)/.test(guard));
  assert.ok(/REVOKE ALL ON FUNCTION gl_void_lineless_entry[^;]*FROM PUBLIC, anon, authenticated/.test(sql) && /GRANT EXECUTE ON FUNCTION gl_void_lineless_entry[^;]*TO service_role/.test(sql));
});

(async () => {
  let failed = 0;
  for (const [n, fn] of tests) {
    try { await fn(); console.log(`  ok  ${n}`); } catch (e) { failed++; console.log(`  FAIL ${n}\n       ${e.stack || e.message}`); }
  }
  console.log(`\n${tests.length - failed}/${tests.length} passed`);
  if (failed) process.exit(1);
})();
