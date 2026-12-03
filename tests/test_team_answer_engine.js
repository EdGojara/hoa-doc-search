// tests/test_team_answer_engine.js  (Ed 2026-11-28)
// The AI team's shared question / work-request capability: search_ledger, the answer engine, the
// persona registry, ask_teammate (tracked, depth-guarded), thread context, the inbox door, the work
// request ledger (state machine, executor hook, verify then confirm exactly once, blocked messaging),
// the shared internal-send gate, and the owner-authorization adapters for staff-only steps.
// Synthetic data only. Offline: no network, no model, no database.
const assert = require('assert');
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost:1';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'test';

const P = require('../lib/lookups/principal');
const L = require('../lib/lookups');
const Ledger = require('../lib/lookups/ledger');
const Cap = require('../lib/team/capabilities');
const E = require('../lib/team/answer_engine');
const AT = require('../lib/team/ask_teammate');
const TC = require('../lib/team/thread_context');
const IA = require('../lib/team/inbox_answer');
const WR = require('../lib/team/work_requests');
const IR = require('../lib/amanda/internal_replies');
const AD = require('../lib/authorization/ap_autodrafts');
const AZ = require('../lib/authorization/actions');

let passed = 0; let failed = 0; const queue = [];
const check = (name, fn) => queue.push([name, fn]);

// ---- an in-memory Supabase: filters eq / in / neq / is / ilike / gte / lte / lt / json paths / contains --
function getPath(row, col) {
  if (!col.includes('->')) return col.includes('.') ? col.split('.').reduce((o, k) => (o == null ? o : o[k]), row) : row[col];
  const parts = col.split(/->>?/);
  let v = row[parts[0]];
  for (const k of parts.slice(1)) v = v == null ? v : v[k];
  return v == null ? null : (col.includes('->>') ? String(v) : v);
}
const contains = (a, b) => { if (b == null || typeof b !== 'object') return a === b; if (Array.isArray(b)) return Array.isArray(a) && b.every((x) => a.includes(x)); return a && typeof a === 'object' && Object.keys(b).every((k) => contains(a[k], b[k])); };
function memDb(tables = {}) {
  const t = (n) => (tables[n] = tables[n] || []);
  const log = [];
  let seq = 0;
  function from(name) {
    const filters = []; let op = 'select'; let payload = null; let single = null; let lim = null;
    const b = {};
    const add = (f) => { filters.push(f); return b; };
    b.select = () => b; b.order = () => b; b.range = () => b;
    b.limit = (n) => { lim = n; return b; };
    b.eq = (c, v) => add((r) => String(getPath(r, c)) === String(v));
    b.neq = (c, v) => add((r) => String(getPath(r, c)) !== String(v));
    b.in = (c, vs) => add((r) => vs.map(String).includes(String(getPath(r, c))));
    b.is = (c, v) => add((r) => (v === null ? getPath(r, c) == null : getPath(r, c) === v));
    b.not = (c, o, v) => add((r) => (o === 'is' && v === null ? getPath(r, c) != null : true));
    b.ilike = (c, v) => { const re = new RegExp('^' + String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*') + '$', 'i'); return add((r) => re.test(String(getPath(r, c) || ''))); };
    b.gte = (c, v) => add((r) => String(getPath(r, c)) >= String(v));
    b.lte = (c, v) => add((r) => String(getPath(r, c)) <= String(v));
    b.lt = (c, v) => add((r) => String(getPath(r, c)) < String(v));
    b.or = () => b;
    b.contains = (c, v) => add((r) => contains(r[c], v));
    b.insert = (row) => { op = 'insert'; payload = row; return b; };
    b.update = (row) => { op = 'update'; payload = row; return b; };
    b.single = () => { single = 'one'; return b; };
    b.maybeSingle = () => { single = 'maybe'; return b; };
    b.then = (res, rej) => {
      log.push({ name, op, payload });
      let out;
      if (op === 'insert') {
        const rows = (Array.isArray(payload) ? payload : [payload]).map((r) => ({ id: r.id || `id-${name}-${++seq}`, ...r }));
        t(name).push(...rows);
        out = { data: single ? rows[0] : rows, error: null };
      } else {
        let rows = t(name).filter((r) => filters.every((f) => f(r)));
        if (op === 'update') { for (const r of rows) Object.assign(r, payload); }
        if (lim != null) rows = rows.slice(0, lim);
        out = { data: single ? (rows[0] || null) : rows, error: single === 'one' && !rows[0] ? { message: 'not found' } : null };
      }
      return Promise.resolve(out).then(res, rej);
    };
    return b;
  }
  return { from, tables, log, rpc: async () => ({ data: null, error: { message: 'no rpc' } }) };
}

const CID = '11111111-1111-4111-8111-111111111111';
const staff = P.staffPrincipal({ user_id: 'u-staff', name: 'Staff', verified: true });
const homeowner = P.homeownerPrincipal({ portalUserId: 'p1', communityId: CID, propertyIds: ['44444444-4444-4444-8444-444444444444'] });

// ---- search_ledger ----------------------------------------------------------------------------
check('search_ledger: word-start matching (irs never matches "first" or "repairs"), synonyms, stems, own name dropped', () => {
  const { groups, words } = Ledger.searchTerms('Did Alpha Estates make a payment to the IRS for their taxes?', { communityName: 'Alpha Estates' });
  assert.ok(words.includes('irs') && words.includes('treasury') && words.includes('usataxpymt') && words.includes('tax'));
  assert.ok(!words.includes('alpha') && !words.includes('payment') && !words.includes('did'));
  assert.strictEqual(Ledger.matchScore('Direct Payment to First National Bank', groups), 0);
  assert.strictEqual(Ledger.matchScore('Check #10 - Ace Roof Repairs', groups), 0);
  assert.ok(Ledger.matchScore('IRS USATAXPYMT 000', groups) >= 1);
  assert.ok(Ledger.matchScore('2024 Tax - United States Treasury', groups) >= 2);
  assert.strictEqual(Ledger.parseCriteria({}).error.includes('at least one'), true);
  assert.strictEqual(Ledger.parseCriteria({ amount: '$1,234.50' }).criteria.amount_cents, 123450);
});

function ledgerDb() {
  const je = (id, ref, date, status, desc, extra = {}) => ({ id, community_id: CID, reference: ref, posting_date: date, status, description: desc, source_module: 'manual', source_reference: null, notes: null, ...extra });
  const jes = [je('je1', 'JE-2026-00001', '2026-10-16', 'posted', 'IRS USATAXPYMT 999 (Operating 0001)', { source_reference: 'bankrec:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }), je('je2', 'JE-D-20260415', '2026-04-15', 'superseded', 'Daily activity (migrated)'), je('je3', 'JE-2026-00002', '2026-09-01', 'draft', 'IRS draft entry')];
  const acct = (n, nm) => ({ account_number: n, account_name: nm });
  const line = (id, j, n, d, c, memo, a) => ({ id, journal_entry_id: j.id, line_number: n, debit_cents: d, credit_cents: c, memo, vendor_id: null, account_id: a.account_number, chart_of_accounts: a, journal_entries: j });
  const A5 = acct('5881', 'Federal Income Tax'); const A1 = acct('1000', 'Operating Cash');
  return memDb({
    communities: [{ id: CID, name: 'Alpha Estates', gl_cutover_date: '2026-08-01' }],
    journal_entries: jes,
    journal_entry_lines: [line('l1', jes[0], 1, 50000, 0, 'IRS USATAXPYMT 999', A5), line('l2', jes[0], 2, 0, 50000, 'Operating IRS USATAXPYMT', A1), line('l3', jes[1], 22, 0, 90000, '2025 Tax - United States Treasury / 1120-H', A1), line('l4', jes[2], 1, 1000, 0, 'IRS draft', A5)],
    bank_statement_imports: [{ id: 'imp1', community_id: CID, bank_account_id: 'ba1', status: 'completed' }],
    bank_accounts: [{ id: 'ba1', community_id: CID, account_nickname: 'Operating' }],
    bank_statement_transactions: [{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', bank_statement_import_id: 'imp1', posting_date: '2026-10-16', amount_cents: -50000, description: 'IRS USATAXPYMT 999', transaction_type: 'ach_out' }, { id: 'b2', bank_statement_import_id: 'imp1', posting_date: '2026-10-20', amount_cents: -1200, description: 'Direct Payment to First Bank', transaction_type: 'ach_out' }],
    vendors: [], chart_of_accounts: [{ id: '5881', community_id: CID, account_number: '5881', account_name: 'Federal Income Tax' }],
  });
}

check('search_ledger: finds the posted line and its bank line by text and by amount; drafts never appear', async () => {
  const db = ledgerDb();
  const r = await Ledger.searchLedger(db, { id: CID, name: 'Alpha Estates' }, { text: 'IRS tax', include_history: false });
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(r.posted_entries.map((e) => e.reference), ['JE-2026-00001']);
  assert.strictEqual(r.posted_entries[0].bank_line.amount, -500);
  assert.deepStrictEqual(r.bank_lines.map((b) => b.description), ['IRS USATAXPYMT 999'], '"First Bank" is not an IRS line');
  assert.strictEqual(r.bank_lines[0].booked_as.reference, 'JE-2026-00001');
  assert.strictEqual(r.history, undefined);
  const byAmount = await Ledger.searchLedger(db, { id: CID, name: 'Alpha Estates' }, { amount: 500 });
  assert.deepStrictEqual(byAmount.posted_entries.map((e) => e.reference), ['JE-2026-00001']);
});

check('search_ledger: superseded pre-conversion detail comes back only as labeled history, never as a posted entry', async () => {
  const r = await Ledger.searchLedger(ledgerDb(), { id: CID, name: 'Alpha Estates' }, { text: 'treasury tax' });
  assert.ok(!r.posted_entries.some((e) => e.reference.startsWith('JE-D-')));
  assert.strictEqual(r.history.length, 1);
  assert.strictEqual(r.history[0].status, 'pre-conversion history');
  assert.ok(r.notes.some((n) => /never add it to posted amounts or balances/.test(n)));
});

check('search_ledger: a homeowner principal is refused before anything is read; board and staff hold it', async () => {
  const before = (L._setClientForTests(memDb()), 0);
  const r = await L.runLookup('search_ledger', homeowner, { community: 'Alpha', text: 'irs' });
  assert.strictEqual(r.error, 'forbidden');
  assert.ok(!L.toolsFor(homeowner).some((t) => t.name === 'search_ledger' || t.name === 'books_status'));
  assert.ok(L.toolsFor(staff).some((t) => t.name === 'search_ledger'));
  assert.ok(L.toolsFor(P.boardPrincipal({ kind: 'board', communityIds: [CID] })).some((t) => t.name === 'search_ledger'));
  L._setClientForTests(null); void before;
});

check('search_ledger: a failed read is lookup_failed, never "nothing found"', async () => {
  const db = ledgerDb(); const orig = db.from;
  db.from = (n) => { const b = orig(n); if (n === 'journal_entry_lines') { b.then = (res) => Promise.resolve({ data: null, error: { message: 'column x does not exist' } }).then(res); } return b; };
  L._setClientForTests(db);
  const r = await L.runLookup('search_ledger', staff, { community: 'Alpha Estates', text: 'irs' });
  assert.strictEqual(r.ok, false); assert.strictEqual(r.error, 'lookup_failed');
  L._setClientForTests(null);
});

// ---- registry -----------------------------------------------------------------------------------
check('registry: identity from the roster, read-only tools per role, Claire homeowner-scoped and not askable, inbox by mailbox', () => {
  const kat = Cap.personaFor('kat');
  assert.strictEqual(kat.name, require('../lib/team/roster').get('kat').name);
  assert.ok(kat.tools.includes('search_ledger') && kat.work_tools.includes('prepare_check_receipt'));
  assert.deepStrictEqual(Cap.personaFor('claire').tools.sort(), ['community_calendar', 'governing_documents', 'my_account']);
  assert.ok(!Cap.askableTeammates('amanda').some((t) => t.persona === 'claire'));
  assert.strictEqual(Cap.inboxPersona(require('../lib/email/graph_send').KAT_MAILBOX), 'kat');
  assert.strictEqual(Cap.inboxPersona(require('../lib/email/graph_send').REESE_MAILBOX), 'reese', 'Reese answers her own mailbox (Ed 2026-12-02)');
  assert.strictEqual(Cap.inboxPersona('nobody@bedrocktx.com'), null, 'a mailbox with no teammate is not answered automatically');
  assert.ok(/owner authorization/i.test(Cap.routeFor('posting')) && Cap.routeFor('nonsense') === Cap.ACTION_ROUTES.other);
  // A homeowner never gets the team tools or ask_teammate, whatever the persona.
  const names = E.toolsFor(Cap.personaFor('amanda'), homeowner, { canAsk: true }).map((t) => t.name);
  assert.ok(!names.includes('ask_teammate') && !names.includes('find_anything') && !names.includes('search_ledger'));
});

// ---- the engine -----------------------------------------------------------------------------------
function fakeModel(script) {
  let i = 0; const calls = [];
  return { calls, messages: { create: async (req) => { calls.push(req); const s = script[Math.min(i++, script.length - 1)]; if (s instanceof Error) throw s; return s; } } };
}
const toolUse = (name, input, id = 't1') => ({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name, input }] });
const final = (obj) => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(obj) }] });

check('engine: cites evidence the tools returned; a fabricated JE reference is dropped; unsettled -> resolved=false with needs', async () => {
  const model = fakeModel([toolUse('search_ledger', { community: 'Alpha Estates', text: 'irs' }), final({ answer: 'Yes, JE-2026-00001 on 2026-10-16 for $500, Federal Income Tax. EIN 12-3456789.', evidence: [{ reference: 'JE-2026-00001', date: '2026-10-16', amount: 500, source: 'posted' }, { reference: 'JE-2026-09999', amount: 7, source: 'posted' }], resolved: false, needs: ['the EFTPS confirmation for the tax year'], kind: 'question' })]);
  const runLookup = async () => ({ ok: true, posted_entries: [{ reference: 'JE-2026-00001', debit: 500 }] });
  const r = await E.answer({ supabase: memDb(), anthropic: model, persona: 'kat', principal: staff, question: 'Did they pay the IRS?', deps: { runLookup } });
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(r.evidence.map((e) => e.reference), ['JE-2026-00001']);
  assert.strictEqual(r.dropped_evidence.length, 1);
  assert.strictEqual(r.resolved, false); assert.deepStrictEqual(r.needs, ['the EFTPS confirmation for the tax year']);
  assert.ok(!/12-3456789/.test(r.answer), 'tax IDs are never repeated');
  assert.ok(model.calls[0].model.includes('team.answer_engine'), 'routed workflow, never a model id');
});

check('engine: resolved with no surviving evidence is not resolved; a failed lookup forces resolved=false', async () => {
  const m1 = fakeModel([toolUse('search_ledger', { community: 'x' }), final({ answer: 'Paid: JE-2026-77777.', evidence: [{ reference: 'JE-2026-77777' }], resolved: true, needs: [] })]);
  const r1 = await E.answer({ supabase: memDb(), anthropic: m1, persona: 'kat', principal: staff, question: 'q', deps: { runLookup: async () => ({ ok: true, posted_entries: [] }) } });
  assert.strictEqual(r1.resolved, false);
  const m2 = fakeModel([toolUse('search_ledger', { community: 'x' }), final({ answer: 'Could not check.', evidence: [], resolved: true, needs: [] })]);
  const r2 = await E.answer({ supabase: memDb(), anthropic: m2, persona: 'kat', principal: staff, question: 'q', deps: { runLookup: async () => ({ ok: false, error: 'lookup_failed', detail: 'boom' }) } });
  assert.strictEqual(r2.resolved, false); assert.ok(r2.needs.some((n) => /search_ledger could not be checked/.test(n)));
});

check('engine (12/3): an input the model got wrong (property_id_required, address_required) is not a failed lookup when the records were read; with nothing read it still is', async () => {
  const m1 = fakeModel([toolUse('find_property', { address: '' }), toolUse('search_ledger', { community: 'x' }), final({ answer: 'There is no discrepancy: JE-2026-77777 matches.', evidence: [{ reference: 'JE-2026-77777' }], resolved: true, needs: [] })]);
  let n = 0;
  const r1 = await E.answer({ supabase: memDb(), anthropic: m1, persona: 'kat', principal: staff, question: 'q', deps: { runLookup: async () => (n++ === 0 ? { ok: false, error: 'address_required' } : { ok: true, posted_entries: [{ entry_number: 'JE-2026-77777' }] }) } });
  assert.strictEqual(r1.lookup_failures, undefined, JSON.stringify(r1.lookup_failures));
  const m2 = fakeModel([toolUse('account_position', {}), final({ answer: 'There is no record of it.', evidence: [], resolved: false, needs: [] })]);
  const r2 = await E.answer({ supabase: memDb(), anthropic: m2, persona: 'kat', principal: staff, question: 'q', deps: { runLookup: async () => ({ ok: false, error: 'property_id_required' }) } });
  assert.ok((r2.lookup_failures || []).some((f) => f.tool === 'account_position'), 'nothing was read: the input error still counts');
});

check('reply guard (12/3): "unreconciled" is related to a request about reconciliations or to the work\'s own blocker; still flagged when unrelated', () => {
  assert.deepStrictEqual(E.replyIssues({ answer: 'Two months are unreconciled.', context: 'the 3170 reconciliations for October and November' }), []);
  assert.deepStrictEqual(E.replyIssues({ answer: 'The account is unreconciled.', context: 'Please add late interest.\nblocked: the run waits on the bank account being reconciled' }), []);
  assert.ok(E.replyIssues({ answer: 'The account is unreconciled.', context: 'What is the balance on lot 5?' }).some((i) => /unrelated/.test(i)));
});

check('engine: answer vs action: a request to change records is a proposed action with its route, never executed; "completed" without an executed step is downgraded', async () => {
  const m = fakeModel([final({ answer: 'That needs an entry.', evidence: [], resolved: false, needs: [], proposed_actions: [{ kind: 'posting', description: 'reclassify the IRS debit' }], kind: 'work_request', work: { status: 'completed', done: ['said so'] } })]);
  const r = await E.answer({ supabase: memDb(), anthropic: m, persona: 'kat', principal: staff, question: 'Please reclassify it' });
  assert.strictEqual(r.proposed_actions[0].executed, false);
  assert.ok(/owner authorization/i.test(r.proposed_actions[0].route));
  assert.strictEqual(r.work.status, 'prepared', 'the model alone can never report work as completed');
  assert.strictEqual(r.resolved, false);
});

check('engine: a model failure returns ok:false with needs (an honest failure, never a false "nothing found")', async () => {
  const r = await E.answer({ supabase: memDb(), anthropic: fakeModel([new Error('overloaded')]), persona: 'kat', principal: staff, question: 'q' });
  assert.strictEqual(r.ok, false); assert.ok(/engine_failed/.test(r.error)); assert.ok(r.needs.length);
});

check('engine: the conversation so far is part of the message (follow-ups), and attachments ride along', async () => {
  const m = fakeModel([final({ answer: 'For 2024 ...', evidence: [], resolved: false, needs: ['x'] })]);
  await E.answer({ supabase: memDb(), anthropic: m, persona: 'amanda', principal: staff, question: 'What about 2024?', thread: [{ from: 'staff', text: 'Did they pay the IRS for 2025?' }], attachments: [{ type: 'text', text: 'ATTACHED' }] });
  const first = m.calls[0].messages[0].content;
  const text = Array.isArray(first) ? first.map((b) => b.text || '').join(' ') : first;
  assert.ok(/Did they pay the IRS for 2025\?/.test(text) && /What about 2024\?/.test(text) && /ATTACHED/.test(text));
});

check('scrub: tax IDs, trace and account numbers are removed from an answer', () => {
  const s = E.scrubIdentifiers('debit (USATAXPYMT, trace ending 409760), EIN 12-3456789, line IRS USATAXPYMT 123456789012');
  assert.ok(!/409760|12-3456789|123456789012/.test(s));
});

// ---- ask_teammate -----------------------------------------------------------------------------------
check('ask_teammate: depth and loop guard (no A -> B -> A; at most two hops; not Claire; not yourself)', () => {
  assert.strictEqual(AT.guard({ from: 'amanda', to: 'kat', chain: [] }), null);
  assert.ok(/already working/.test(AT.guard({ from: 'kat', to: 'amanda', chain: ['amanda', 'kat'] })));
  assert.ok(/passed/.test(AT.guard({ from: 'emma', to: 'reese', chain: ['amanda', 'kat', 'emma'] })));
  assert.ok(AT.guard({ from: 'amanda', to: 'claire', chain: [] }));
  assert.ok(AT.guard({ from: 'kat', to: 'kat', chain: [] }));
  assert.ok(AT.guard({ from: 'kat', to: 'nobody', chain: [] }));
});

check('ask_teammate: opens a tracked objective (owner = asked, accountable = asker) and CLOSES it when answered', async () => {
  const db = memDb();
  const r = await AT.askTeammate({ supabase: db, anthropic: {}, from: 'amanda', to: 'kat', question: 'Did they pay the IRS?', principal: staff, deps: { answer: async () => ({ ok: true, answer: 'Yes, JE-2026-00001.', evidence: [{ reference: 'JE-2026-00001' }], resolved: true, needs: [] }) } });
  assert.strictEqual(r.tracked, true); assert.strictEqual(r.objective.status, 'resolved');
  const o = db.tables.objectives[0];
  assert.strictEqual(o.owner_persona, 'kat'); assert.strictEqual(o.accountable_persona, 'amanda'); assert.strictEqual(o.status, 'resolved');
  assert.ok(db.tables.objective_events.some((e) => e.actor === 'kat' && /findings \(resolved\)/.test(e.summary)));
});

check('ask_teammate: unresolved stays OPEN with the next action; a dry run writes nothing', async () => {
  const db = memDb();
  const ans = async () => ({ ok: true, answer: 'The bank line does not show the tax year.', evidence: [], resolved: false, needs: ['the EFTPS confirmation'] });
  const r = await AT.askTeammate({ supabase: db, anthropic: {}, from: 'amanda', to: 'kat', question: 'Which tax year?', principal: staff, deps: { answer: ans } });
  assert.strictEqual(r.objective.status, 'open');
  assert.ok(/EFTPS/.test(db.tables.objectives[0].next_action));
  const dry = memDb();
  const d = await AT.askTeammate({ supabase: dry, anthropic: {}, from: 'amanda', to: 'kat', question: 'Which tax year?', principal: staff, deps: { answer: ans, dryRun: true } });
  assert.strictEqual(d.tracked, false); assert.strictEqual(d.dry_run, true);
  assert.strictEqual(dry.log.filter((x) => x.op !== 'select').length, 0, 'nothing written in a dry run');
});

// ---- thread context ---------------------------------------------------------------------------------
check('thread context: earlier messages of the conversation, oldest first, quoted history and notices cut', async () => {
  assert.strictEqual(TC.newText('What about 2024?\n\nFrom: someone\nold text'), 'What about 2024?');
  assert.strictEqual(TC.newText('Hi\nConfidentiality Notice: secret'), 'Hi');
  const db = memDb({ email_messages: [
    { id: 'm1', conversation_id: 'c', direction: 'inbound', mailbox: 'amandaalbright@bedrocktx.com', sender_name: 'A', body_full: 'Did they pay the IRS for 2025?', received_at: '2026-11-01T00:00:00Z' },
    { id: 'm2', conversation_id: 'c', direction: 'outbound', mailbox: 'amandaalbright@bedrocktx.com', body_full: 'Yes, $500.', received_at: '2026-11-01T01:00:00Z' },
    { id: 'm3', conversation_id: 'c', direction: 'inbound', sender_name: 'A', body_full: 'What about 2024?', received_at: '2026-11-02T00:00:00Z' }] });
  const t = await TC.loadThread(db, { id: 'm3', conversation_id: 'c', received_at: '2026-11-02T00:00:00Z' });
  assert.deepStrictEqual(t.messages.map((m) => m.text), ['Did they pay the IRS for 2025?', 'Yes, $500.']);
});

// ---- the inbox door ---------------------------------------------------------------------------------
const mail = (over = {}) => ({ id: 'e1', sender_email: 'cm@bedrocktx.com', sender_name: 'Casey Manager', subject: 'IRS payment', body_full: 'Hi Amanda,\n\nDid the association pay the IRS for 2025?\n\nCasey Manager\nConfidentiality Notice: any unauthorized review is prohibited.', has_attachments: false, ...over });

check('inbox door: a staff question goes to the engine; "draft a reply" and "review my work" keep their paths; a signature never reads as a request', () => {
  const SA = require('../lib/community/amanda_staff_assist');
  const t = SA.requestTextFrom(mail());
  assert.strictEqual(t, 'Did the association pay the IRS for 2025?', 'the signature and the confidentiality notice are not the request');
  assert.strictEqual(IA.isQuestion(mail(), t), true);
  assert.strictEqual(IA.isQuestion(mail(), 'Please draft a reply to the board about the pool'), false);
  assert.strictEqual(IA.isQuestion(mail(), 'Can you review my letter before I send it'), false);
  assert.strictEqual(IA.isQuestion(mail({ sender_email: 'someone@gmail.com' }), t), false);
  assert.strictEqual(IA.isQuestion(mail(), 'Can you check whether the IRS was paid?'), true, 'an inquiry phrased as a request is answered');
  assert.strictEqual(IA.isEngineMail(mail({ has_attachments: true }), 'This is set to auto draft', 'emma'), true, 'a teammate with workflows reads attachments');
  assert.strictEqual(IA.isEngineMail(mail({ has_attachments: true }), 'see attached', 'annie'), false);
  // An out-of-office or other automatic reply from an internal sender is never a question or a request.
  const ooo = 'The office is closed in observance of the holiday. I will respond when I return. Can you check whether the IRS was paid?';
  for (const subject of ['Automatic reply: Payment', 'Auto-Reply: Payment', 'Out of Office: Payment', 'Undeliverable: Payment']) {
    assert.strictEqual(IA.isEngineMail(mail({ subject }), ooo, 'kat'), false, `"${subject}" opens no request`);
    assert.strictEqual(IA.isQuestion(mail({ subject }), ooo), false, `"${subject}" is not a question`);
  }
  assert.strictEqual(IA.isEngineMail(mail({ subject: 'RE: Payment' }), 'Can you check whether the IRS was paid?', 'kat'), true, 'an ordinary reply still reaches the engine');
  // "check" as a noun is a payment, not "review my work" (a payment request fell through to the generic drafter).
  for (const t of ['Please process this payment for 123 Example Lane. Please process with a date of 11/03/2026 (the date of the check) per Ed.',
    'Please record check #1042 for $615 on the owner account.', 'We received a check for the 2027 assessment, please post it.']) {
    assert.notStrictEqual(SA.classifyAsk({ subject: 'Payment', body_full: t }), 'review_my_work', `payment, not a review: ${t}`);
    assert.strictEqual(IA.isEngineMail(mail({ subject: 'Payment' }), t, 'kat'), true, `reaches Kat's engine: ${t}`);
  }
  for (const t of ['Can you check my draft before I send it?', 'Please check this letter to the owner', 'Could you review my response?'])
    assert.strictEqual(SA.classifyAsk({ subject: 'Draft', body_full: t }) === 'review_my_work' || SA.classifyAsk({ subject: 'Draft', body_full: t }) === 'draft_a_reply', true, `still a review: ${t}`);
});

function staffDb(extra = {}) { return memDb({ user_profiles: [{ id: 'u-1', email: 'cm@bedrocktx.com', role: 'staff', is_active: true, full_name: 'Casey Manager' }], ...extra }); }

check('inbox door: the answer is a draft in the usual shape, with the evidence for the send check; unresolved is tracked', async () => {
  const db = staffDb();
  const d = await IA.answerInbound({ supabase: db, persona: 'amanda', email: mail(), deps: { anthropic: {}, thread: { messages: [] }, recipients: async () => ({ to: [], cc: [] }), answer: async () => ({ ok: true, answer: 'Yes: JE-2026-00001, $500 on 2026-10-16. The tax year is not on the bank record; I have asked Kat to confirm it.', evidence: [{ reference: 'JE-2026-00001', amount: 500, source: 'posted' }], resolved: false, needs: ['tax year'], handoffs: [], proposed_actions: [], tool_calls: 2, kind: 'question' }) } });
  assert.strictEqual(d.draftable, true); assert.ok(/^Hi Casey,/.test(d.body)); assert.ok(/JE-2026-00001/.test(d.evidence));
  assert.ok(d.answer_engine.tracking.tracked, 'the unresolved question is owned as open work');
  assert.strictEqual(db.tables.objectives[0].owner_persona, 'amanda');
});

check('inbox door: a model or tool failure degrades to an honest draft that is HELD, never a false "nothing found"', async () => {
  const d = await IA.answerInbound({ supabase: staffDb(), persona: 'amanda', email: mail(), deps: { anthropic: {}, dryRun: true, thread: { messages: [] }, recipients: async () => ({ to: [], cc: [] }), answer: async () => ({ ok: false, error: 'engine_failed: overloaded', needs: [] }) } });
  assert.ok(d.hold); assert.ok(/could not finish checking the records/.test(d.body)); assert.ok(!/no record|nothing/i.test(d.body));
  const d2 = await IA.answerInbound({ supabase: staffDb(), persona: 'amanda', email: mail(), deps: { anthropic: {}, dryRun: true, thread: { messages: [] }, recipients: async () => ({ to: [], cc: [] }), answer: async () => ({ ok: true, answer: 'There is no record of a payment.', evidence: [], resolved: false, needs: [], lookup_failures: [{ tool: 'search_ledger' }], tool_calls: 1 }) } });
  assert.ok(d2.hold, 'a failed lookup plus "no record" is held for a person');
});

check('inbox door: an outside sender or inactive account is not answered here (the existing path runs)', async () => {
  assert.strictEqual(await IA.answerInbound({ supabase: staffDb(), persona: 'amanda', email: mail({ sender_email: 'x@gmail.com' }), deps: { anthropic: {} } }), null);
  const db = memDb({ user_profiles: [{ id: 'u-1', email: 'cm@bedrocktx.com', role: 'staff', is_active: false }] });
  assert.strictEqual(await IA.answerInbound({ supabase: db, persona: 'amanda', email: mail(), deps: { anthropic: {} } }), null);
});

check('Amanda staff assist: a question goes through the engine; a "draft a reply" ask never reaches it', async () => {
  const SA = require('../lib/community/amanda_staff_assist');
  let engineCalls = 0;
  const deps = { anthropic: {}, dryRun: true, thread: { messages: [] }, recipients: async () => ({ to: [], cc: [] }), answer: async () => { engineCalls++; return { ok: true, answer: 'From the records: JE-2026-00001.', evidence: [], resolved: true, needs: [], tool_calls: 1 }; } };
  const d = await SA.draftAmandaStaffAssist({ email: mail(), contract: { supabase: staffDb(), deps } });
  assert.strictEqual(engineCalls, 1); assert.ok(d.answer_engine);
  const key = process.env.ANTHROPIC_API_KEY; delete process.env.ANTHROPIC_API_KEY;
  const d2 = await SA.draftAmandaStaffAssist({ email: mail({ body_full: 'Hi Amanda,\nPlease help me draft a response to the board about the pool hours, they asked twice already and I want to get it right.' }), contract: { supabase: staffDb(), deps } });
  if (key) process.env.ANTHROPIC_API_KEY = key;
  assert.strictEqual(engineCalls, 1, 'drafting asks keep the staff-assist path'); assert.strictEqual(d2.reason, 'no_api_key');
});

// ---- the work request ledger ----------------------------------------------------------------------
check('work requests: the state machine allows only forward steps, blocked, and cannot_complete', () => {
  assert.ok(WR.canTransition('received', 'prepared') && WR.canTransition('prepared', 'awaiting_authorization') && WR.canTransition('awaiting_authorization', 'executed') && WR.canTransition('executed', 'verified') && WR.canTransition('verified', 'confirmed'));
  assert.ok(!WR.canTransition('received', 'confirmed'), 'never straight to confirmed');
  assert.ok(!WR.canTransition('awaiting_authorization', 'verified'), 'authorization is not completion');
  assert.ok(!WR.canTransition('confirmed', 'prepared') && !WR.canTransition('cannot_complete', 'prepared'));
  assert.ok(WR.canTransition('blocked', 'awaiting_authorization'));
});

async function openedRequest(db, records) {
  db.tables.email_messages = [{ id: 'in1', mailbox: 'kat@bedrocktx.com', internet_message_id: '<imid-1>', conversation_id: 'conv', subject: 'Payment', direction: 'inbound', sender_email: 'cm@bedrocktx.com', sender_name: 'Casey Manager' }];
  const o = await WR.openRequest(db, { owner: 'kat', requester: { email: 'cm@bedrocktx.com', name: 'Casey Manager', kind: 'staff' }, cc: ['other@bedrocktx.com'], thread: db.tables.email_messages[0], summary: 'record the prepayment check', records });
  await WR.transition(db, o.objective.id, 'prepared'); await WR.transition(db, o.objective.id, 'awaiting_authorization');
  return o.objective.id;
}

check('work requests: the executor hook advances, VERIFIES in the records, then confirms in the original thread exactly once', async () => {
  const db = memDb({ homeowner_check_receipts: [{ id: 'r1', status: 'recorded', check_number: '100', amount_cents: 40000, journal_entry_id: 'je9', properties: { street_address: '1 Test Lane' } }], journal_entries: [{ id: 'je9', reference: 'JE-2026-00900', status: 'posted' }] });
  const id = await openedRequest(db, { receipt_ids: ['r1'], authorization_id: 'auth-1', treatment: '2027 assessment prepayment: prepaid credit' });
  const sent = [];
  const deps = { send: async (a) => { sent.push(a); return { status: 'sent' }; } };
  const r = await WR.onAuthorizationExecuted(db, { id: 'auth-1', items: [{ receipt_id: 'r1' }] }, { ok: true }, deps);
  assert.strictEqual(r.handled, 1); assert.strictEqual(r.results[0].state, 'confirmed');
  const o = db.tables.objectives.find((x) => x.id === id);
  assert.strictEqual(o.status, 'resolved'); assert.strictEqual(o.subject_refs.request.state, 'confirmed');
  assert.deepStrictEqual(o.subject_refs.request.history.map((h) => h.state), ['received', 'prepared', 'awaiting_authorization', 'executed', 'verified', 'confirmed']);
  assert.strictEqual(sent.length, 1);
  assert.ok(/This is done/.test(sent[0].draft.body) && /JE-2026-00900/.test(sent[0].draft.body) && /not deposited yet/.test(sent[0].draft.body) && /prepaid credit/.test(sent[0].draft.body));
  assert.ok(/^request:/.test(sent[0].claimSuffix), 'claimed per objective + state');
  // The same execution delivered again never confirms twice.
  const again = await WR.onAuthorizationExecuted(db, { id: 'auth-1', items: [{ receipt_id: 'r1' }] }, { ok: true }, deps);
  assert.strictEqual(again.handled, 0); assert.strictEqual(sent.length, 1);
});

check('work requests: when the records do not show it done, the request is BLOCKED and the requester told once (what, why, what is needed)', async () => {
  const db = memDb({ homeowner_check_receipts: [{ id: 'r1', status: 'matched', check_number: '100', amount_cents: 40000, journal_entry_id: null }], journal_entries: [] });
  const id = await openedRequest(db, { receipt_ids: ['r1'], authorization_id: 'auth-2' });
  const sent = [];
  await WR.onAuthorizationExecuted(db, { id: 'auth-2', items: [] }, { ok: true }, { send: async (a) => { sent.push(a); return { status: 'sent' }; } });
  const o = db.tables.objectives.find((x) => x.id === id);
  assert.strictEqual(o.subject_refs.request.state, 'blocked');
  assert.strictEqual(sent.length, 1);
  assert.ok(/What is outstanding/.test(sent[0].draft.body) && /Why/.test(sent[0].draft.body) && /What is needed/.test(sent[0].draft.body));
});

check('work requests: an external requester is never emailed automatically', async () => {
  const db = memDb();
  db.tables.email_messages = [{ id: 'in1', internet_message_id: '<x>', direction: 'inbound' }];
  const o = await WR.openRequest(db, { owner: 'kat', requester: { email: 'owner@gmail.com' }, thread: db.tables.email_messages[0], summary: 's' });
  await WR.transition(db, o.objective.id, 'blocked', { blocker: { what: 'a', why: 'b', needs: 'c' } });
  let sends = 0;
  const n = await WR.notify(db, db.tables.objectives[0], { deps: { send: async () => { sends++; return {}; } } });
  assert.strictEqual(n.sent, false); assert.strictEqual(sends, 0);
});

check('work requests: Amanda sees outstanding requests by teammate (state, age, blocker), delays and completions', async () => {
  const now = Date.parse('2026-11-28T12:00:00Z');
  const mk = (id, owner, state, created, last, extra = {}) => ({ id, owner_persona: owner, created_at: created, last_activity_at: last, updated_at: last, subject_refs: { request: { state, summary: `req ${id}`, requester: { name: 'Casey' }, blocker: state === 'blocked' ? { what: 'Record', needs: 'staff Record' } : null } }, ...extra });
  const db = memDb({ objectives: [mk('a', 'kat', 'awaiting_authorization', '2026-11-27T12:00:00Z', '2026-11-27T12:00:00Z'), mk('b', 'emma', 'blocked', '2026-11-20T12:00:00Z', '2026-11-21T12:00:00Z'), mk('c', 'kat', 'confirmed', '2026-11-26T12:00:00Z', '2026-11-27T12:00:00Z', { closed_at: '2026-11-27T12:00:00Z' })] });
  const s = await WR.requestStatus(db, { now });
  assert.strictEqual(s.outstanding_count, 2);
  assert.strictEqual(s.outstanding.kat[0].age_hours, 24);
  assert.ok(/staff Record/.test(s.outstanding.emma[0].blocker));
  assert.deepStrictEqual(s.delayed.map((d) => d.id), ['b']);
  assert.strictEqual(s.completed_last_7_days.length, 1);
});

// ---- the shared internal-send gate -----------------------------------------------------------------
check('send gate: one gate for every teammate; the front office and Tessa never send through it; a held answer stays a draft', async () => {
  for (const p of ['claire', 'isabella', 'tessa']) assert.ok(IR.NEVER_SENDS.includes(p));
  const gs = require('../lib/email/graph_send');
  const inbound = { id: 'in1', mailbox: gs.EMMA_MAILBOX, direction: 'inbound', classification: 'internal', sender_email: 'cm@bedrocktx.com', subject: 'Auto draft' };
  const r = await IR.handleInternal({ supabase: staffDb(), inbound, draft: { body: 'Hi', persona: 'claire' }, deps: { dryRun: true } });
  assert.strictEqual(r.action, 'skipped');
  const held = await IR.handleInternal({ supabase: staffDb(), inbound, draft: { body: 'Hi', persona: 'emma', hold: 'records check did not finish' }, deps: { dryRun: true } });
  assert.strictEqual(held.action, 'review');
  const generic = await IR.handleInternal({ supabase: staffDb(), inbound, draft: { body: 'Hi', persona: 'emma', generic_drafter: true }, deps: { dryRun: true } });
  assert.strictEqual(generic.action, 'review');
  const ok = await IR.handleInternal({ supabase: staffDb(), inbound, draft: { body: 'Hi Casey, the bill is recorded as an automatic draft; it is not paid until it clears.', persona: 'emma', cc: ['other@bedrocktx.com'], evidence: 'AP invoice record 1a2b3c4d-1111-2222-3333-444455556666 status recorded (automatic draft, unpaid)' }, deps: { dryRun: true, sendCheck: async () => ({ ok: true, needs_reply: true, issues: [] }) } });
  assert.strictEqual(ok.action, 'would_send'); assert.strictEqual(ok.persona, 'emma'); assert.strictEqual(ok.reply_all, true);
});

// ---- owner-authorization adapters for staff-only steps ----------------------------------------------
check('staff-only steps have owner-authorization adapters at tier 1 (check recording, cleared autodrafts); payment release stays tier 3', () => {
  const cr = AZ.actionForScope('check_receipt_records'); const ap = AZ.actionForScope('ap_autodraft_records');
  assert.ok(cr && cr.executable && cr.tier === 1 && cr.type === 'check_receipt_record');
  assert.ok(ap && ap.executable && ap.tier === 1 && ap.type === 'ap_autodraft_record');
  assert.strictEqual(AZ.ACTIONS.payment_release.tier, 3); assert.strictEqual(AZ.ACTIONS.payment_release.executable, false);
});

check('autodraft: a bank line clears a bill only for the exact open amount, as a debit, near the due date', () => {
  const bill = { total_cents: 123456, amount_paid_cents: 0, due_date: '2026-11-30' };
  assert.ok(AD.clears(bill, { amount_cents: -123456, posting_date: '2026-12-01' }));
  assert.ok(!AD.clears(bill, { amount_cents: 123456, posting_date: '2026-12-01' }), 'a deposit is not a draft');
  assert.ok(!AD.clears(bill, { amount_cents: -123450, posting_date: '2026-12-01' }), 'not the exact amount');
  assert.ok(!AD.clears(bill, { amount_cents: -123456, posting_date: '2027-02-01' }), 'too far from the due date');
  assert.ok(!AD.clears({ ...bill, amount_paid_cents: 123456 }, { amount_cents: -123456, posting_date: '2026-12-01' }), 'already paid');
});

check('executors refuse anything changed after the owner authorized it, and anything not authorized', async () => {
  const CRec = require('../lib/authorization/check_records');
  await assert.rejects(() => CRec.executeAuthorized({ supabase: memDb() }, { status: 'requested', scope: 'check_receipt_records' }), /no authorized/);
  const db = memDb(); db.rpc = async () => ({ data: 'different', error: null });
  let recorded = 0;
  const out = await CRec.executeAuthorized({ supabase: db, recordReceipt: async () => { recorded++; return { status: 'recorded' }; } }, { id: 'a1', status: 'authorized', scope: 'check_receipt_records', authorized_by_email: 'owner@example.com', items: [{ receipt_id: 'r1', fingerprint: 'f' }] });
  assert.strictEqual(out.ok, false); assert.strictEqual(recorded, 0); assert.ok(/changed after the owner authorized/.test(out.results[0].error));
  const out2 = await AD.executeAuthorized({ supabase: db, recordPayment: async () => { recorded++; } }, { id: 'a2', status: 'authorized', scope: 'ap_autodraft_records', authorized_by_email: 'owner@example.com', items: [{ invoice_id: 'i1', bank_transaction_id: 't1', fingerprint: 'f' }] });
  assert.strictEqual(out2.ok, false); assert.strictEqual(recorded, 0);
});

check('wiring: one question branch for every teammate mailbox; the executor and Payables hooks; no new timers', () => {
  const fs = require('fs'); const path = require('path'); const ROOT = path.join(__dirname, '..');
  const gi = fs.readFileSync(path.join(ROOT, 'lib/email/graph_ingest.js'), 'utf8');
  assert.strictEqual((gi.match(/inboxPersona\(mailbox\)/g) || []).length, 1, 'one registry-driven branch');
  assert.ok(/onAuthorizationExecuted/.test(fs.readFileSync(path.join(ROOT, 'lib/authorization/actions.js'), 'utf8')));
  assert.ok(/onPaymentRecorded/.test(fs.readFileSync(path.join(ROOT, 'lib/accounting/ap_engine.js'), 'utf8')));
  assert.ok(/onBankActivityImported/.test(fs.readFileSync(path.join(ROOT, 'lib/banking/statement_versions.js'), 'utf8')));
  for (const f of ['lib/team/answer_engine.js', 'lib/team/work_requests.js', 'lib/team/ask_teammate.js', 'lib/team/inbox_answer.js', 'lib/team/work_tools.js']) assert.ok(!/setInterval/.test(fs.readFileSync(path.join(ROOT, f), 'utf8')), f);
  const conv = fs.readFileSync(path.join(ROOT, 'lib/amanda/conversation.js'), 'utf8');
  assert.ok(/ask_teammate/.test(conv) && !/owner_authorizations/.test(conv));
});

check('work requests: a teammate-owned completion from its own module (closing packets) confirms with that module\'s notice; missing module = blocked', async () => {
  const db = memDb();
  db.tables.email_messages = [{ id: 'in1', mailbox: 'reese@bedrocktx.com', internet_message_id: '<c1>', direction: 'inbound', sender_email: 'cm@bedrocktx.com', sender_name: 'Casey Manager' }];
  const o = await WR.openRequest(db, { owner: 'reese', requester: { email: 'cm@bedrocktx.com', name: 'Casey Manager' }, thread: db.tables.email_messages[0], summary: 'record the scanned closing packet', records: { closing_document_ids: ['doc-1'] } });
  await WR.transition(db, o.objective.id, 'prepared');
  const sent = [];
  const deps = { send: async (a) => { sent.push(a); return { status: 'sent' }; }, closingCompletion: { advance: async () => ({ stage: 'recorded', done: true, blocked_reason: null, notice: 'The closing for the test lot is recorded.' }) } };
  const r = await WR.onRecordsCompleted(db, { closingDocumentIds: ['doc-1'] }, deps);
  assert.strictEqual(r.results[0].state, 'confirmed'); assert.ok(/closing for the test lot is recorded/.test(sent[0].draft.body));
  const v = await WR.verify(db, { records: { closing_document_ids: ['doc-2'] } }, {});
  assert.strictEqual(v.ok, false);
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log(`  ok  ${name}`); }
    catch (e) { failed++; console.log(`  FAIL ${name}: ${e.message}`); }
  }
  console.log(failed ? `\n${failed} failed` : `\nall ${passed} passed`);
  process.exit(failed ? 1 : 0);
})();
