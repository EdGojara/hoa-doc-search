// Kat's bank-statement intake (Ed 2026-12-03, lib/banking/statement_intake). Synthetic fixtures only.
//   PURE: the activity export (parse, complete months, continuity), account identity (checking vs its ICS sweep by the
//         full number on earlier statements), the import plan (duplicate, corrected, contained, overlapping), the
//         delivery check, and Kat's reply (no system ids; every completion claim has a record).
//   THROUGH processEmail on an in-memory database: a statement is filed + imported once; the same message again imports
//         nothing (idempotent); a copy of the same PDF in a later message is a duplicate; an unknown account is an
//         exception for account setup, never a guess; a statement overlapping lines already imported adds only the new
//         lines; the work request is opened for Kat (accountable Amanda) and Kat replies through the internal gate.
const assert = require('assert');
const path = require('path');
const crypto = require('crypto');

// ---- in-memory database -----------------------------------------------------------------------------------------
let tables = {}; let leases = {}; let storage = {};
const getPath = (row, key) => {
  if (!key.includes('->')) return row[key];
  const parts = key.split(/->>?/); let v = row[parts[0]];
  for (const p of parts.slice(1)) v = v == null ? undefined : v[p];
  return v == null ? v : (key.includes('->>') ? String(v) : v);
};
function fakeClient() {
  return {
    rpc: async (name, args) => {
      if (name === 'scheduler_try_lease') { if (leases[args.p_job] && leases[args.p_job] !== args.p_holder) return { data: false, error: null }; leases[args.p_job] = args.p_holder; return { data: true, error: null }; }
      if (name === 'scheduler_release_lease') { if (leases[args.p_job] === args.p_holder) delete leases[args.p_job]; return { data: true, error: null }; }
      return { data: null, error: { message: `no rpc ${name}` } };
    },
    storage: { from: () => ({
      upload: async (p, buf) => { if (storage[p]) return { data: null, error: { message: 'The resource already exists' } }; storage[p] = buf; return { data: {}, error: null }; },
      download: async (p) => (storage[p] ? { data: { arrayBuffer: async () => storage[p] }, error: null } : { data: null, error: { message: 'not found' } }),
    }) },
    from(table) {
      const st = { op: 'select', f: [], from: 0, to: Infinity, payload: null, head: false, order: null };
      const match = (x) => st.f.every((fn) => fn(x));
      const run = () => {
        const all = tables[table] || (tables[table] = []);
        if (st.op === 'insert') {
          const list = (Array.isArray(st.payload) ? st.payload : [st.payload]).map((p) => ({ id: p.id || crypto.randomUUID(), created_at: new Date().toISOString(), ...JSON.parse(JSON.stringify(p)) }));
          all.push(...list);
          return { data: Array.isArray(st.payload) ? list : list[0], error: null };
        }
        if (st.op === 'update') { const hit = all.filter(match); hit.forEach((r) => Object.assign(r, JSON.parse(JSON.stringify(st.payload)))); return { data: hit, error: null }; }
        let rows = all.filter(match);
        if (st.order) rows = rows.slice().sort((a, b) => (String(a[st.order.k]) < String(b[st.order.k]) ? -1 : String(a[st.order.k]) > String(b[st.order.k]) ? 1 : 0) * (st.order.asc ? 1 : -1));
        if (st.head) return { data: null, count: rows.length, error: null };
        return { data: rows.slice(st.from, st.to + 1), error: null };
      };
      const q = {
        select(_c, o) { if (o && o.head) st.head = true; return q; },
        insert(p) { st.op = 'insert'; st.payload = p; return q; }, update(p) { st.op = 'update'; st.payload = p; return q; }, delete() { st.op = 'delete'; return q; },
        eq(k, v) { st.f.push((x) => getPath(x, k) === v); return q; }, neq(k, v) { st.f.push((x) => getPath(x, k) !== v); return q; },
        in(k, vs) { st.f.push((x) => vs.includes(getPath(x, k))); return q; }, is(k, v) { st.f.push((x) => (getPath(x, k) ?? null) === v); return q; },
        not(k, _op, v) { st.f.push((x) => (getPath(x, k) ?? null) !== v); return q; }, like(k, pat) { const re = new RegExp('^' + pat.replace(/%/g, '.*') + '$'); st.f.push((x) => re.test(String(getPath(x, k) || ''))); return q; },
        lte(k, v) { st.f.push((x) => getPath(x, k) != null && String(getPath(x, k)) <= String(v)); return q; }, gte(k, v) { st.f.push((x) => getPath(x, k) != null && String(getPath(x, k)) >= String(v)); return q; },
        lt(k, v) { st.f.push((x) => String(getPath(x, k)) < String(v)); return q; }, gt(k, v) { st.f.push((x) => getPath(x, k) != null && String(getPath(x, k)) > String(v)); return q; },
        order(k, o) { if (!st.order) st.order = { k, asc: !(o && o.ascending === false) }; return q; }, limit(n) { st.to = st.from + n - 1; return q; }, range(a, b) { st.from = a; st.to = b; return q; },
        single() { const r = run(); const d = Array.isArray(r.data) ? r.data[0] : r.data; return Promise.resolve({ data: d || null, error: r.error || (d ? null : { message: 'no rows' }) }); },
        maybeSingle() { const r = run(); return Promise.resolve({ data: (Array.isArray(r.data) ? r.data[0] : r.data) || null, error: r.error }); },
        then(res, rej) { return Promise.resolve(run()).then(res, rej); },
      };
      return q;
    },
  };
}
const stub = (rel, exports) => { const f = require.resolve(path.join(__dirname, '..', rel)); require.cache[f] = { id: f, filename: f, loaded: true, exports }; };
stub('lib/community/lifecycle.js', { canDo: async (_s, cid) => (cid === 'c-eagle' ? { allowed: false, reason: 'former client' } : { allowed: true }) });

const AE = require('../lib/banking/extractors/activity_export');
const SI = require('../lib/banking/statement_intake');
const CC = require('../lib/team/completion_claims');
const SR = require('../lib/email/staff_send_rules');

let failures = 0;
async function test(name, fn) { try { await fn(); console.log('  ok  ', name); } catch (e) { failures++; console.log('  FAIL', name, '\n      ', e.stack.split('\n').slice(0, 3).join('\n       ')); } }

// ---- synthetic files ----------------------------------------------------------------------------------------------
// A NewFirst-shaped activity export (newest first, running balance): ICS sweep 99000111.
const CSV = ['Account,ChkRef,Debit,Credit,Balance,Date,Description',
  '99000111,,500.00,,10512.34,12/1/2026,TRANSFER TO HOA BUS. ANALYSIS CK ACCOUNT 000111',
  '99000111,,,12.34,11012.34,11/30/2026,INTEREST POSTING FOR DDA 99000111',
  '99000111,,,1000.00,11000.00,11/12/2026,TRANSFER FROM HOA BUS. ANALYSIS CK ACCOUNT 000111',
  '99000111,,,500.00,10000.00,10/31/2026,TRANSFER FROM HOA BUS. ANALYSIS CK ACCOUNT 000111'].join('\n');

(async () => {
  console.log('PURE');
  await test('activity export: parsed oldest first with the running balance checked', () => {
    const p = AE.parse(Buffer.from(CSV));
    assert.strictEqual(p.account_number, '99000111');
    assert.deepStrictEqual(p.lines.map((l) => l.posting_date), ['2026-10-31', '2026-11-12', '2026-11-30', '2026-12-01']);
    assert.strictEqual(p.lines[2].transaction_type, 'interest');
    const broken = CSV.replace('11000.00,11/12', '11000.01,11/12');
    assert.ok(/running balance/.test(AE.parse(Buffer.from(broken)).error));
    assert.ok(/missing columns/.test(AE.parse(Buffer.from('a,b\n1,2')).error));
    assert.ok(AE.parse(Buffer.from('')).error);
  });
  await test('activity export: complete months only, after the prior statement, continuity enforced', () => {
    const p = AE.parse(Buffer.from(CSV));
    const m = AE.months(p, { after: '2026-10-30', priorEnding: 950000, today: '2026-12-03', cycleEnd: (ym) => (ym === '2026-11' ? '2026-11-30' : null) });
    assert.strictEqual(m.statements.length, 1);
    const s = m.statements[0];
    assert.deepStrictEqual([s.period_start, s.period_end, s.beginning_balance_cents, s.ending_balance_cents, s.lines.length], ['2026-10-31', '2026-11-30', 950000, 1101234, 3]);
    assert.strictEqual(s.total_interest_cents, 1234);
    assert.ok(m.notes.some((n) => /not ended/.test(n)), 'December activity waits for its month');
    const gap = AE.months(p, { after: '2026-10-30', priorEnding: 900000, today: '2026-12-03' });
    assert.strictEqual(gap.statements.length, 0); assert.ok(/activity is missing/.test(gap.problems[0]));
  });
  await test('file names carry the full account number', () => {
    assert.strictEqual(SI.fileAccountNumber('11_30_2026 - SAMPLE OWNERS ASSOCIATION INC - 000111.pdf'), '000111');
    assert.strictEqual(SI.fileAccountNumber('Transactions-99000111-2026-12-03 (1).csv'), '99000111');
    assert.strictEqual(SI.fileAccountNumber('statement (2).pdf'), null);
  });
  const accts = [
    { id: 'chk', community_id: 'c1', account_last4: '0111', account_nickname: 'Sample Operating Checking', community: { name: 'Sample Creek' }, prior_numbers: ['000111'] },
    { id: 'ics', community_id: 'c1', account_last4: '0111', account_nickname: 'Sample ICS Operating (sweep)', community: { name: 'Sample Creek' }, prior_numbers: ['99000111'] },
    { id: 'sav', community_id: 'c1', account_last4: '0222', account_nickname: 'Sample Savings', community: { name: 'Sample Creek' }, prior_numbers: ['000222'] },
  ];
  await test('account identity: checking and its ICS sweep share the last four; the full number decides', () => {
    assert.strictEqual(SI.resolveAccount({ last4: '0111', fullNumber: '000111', kind: 'pdf' }, accts).account.id, 'chk');
    assert.strictEqual(SI.resolveAccount({ last4: '0111', fullNumber: '99000111', kind: 'csv' }, accts).account.id, 'ics');
    // an export for a number none of the matching accounts has ever used is NOT put in the savings account
    assert.ok(/matches no account/.test(SI.resolveAccount({ last4: '0222', fullNumber: '99000222', kind: 'csv' }, accts).error));
    assert.ok(/no bank account ending 9999/.test(SI.resolveAccount({ last4: '9999', fullNumber: '009999' }, accts).error));
    assert.ok(/no account number/.test(SI.resolveAccount({ last4: null }, accts).error));
    const two = accts.slice(0, 2).map((a) => ({ ...a, prior_numbers: [] }));
    assert.strictEqual(SI.resolveAccount({ last4: '0111', kind: 'pdf' }, two).account.id, 'chk');
  });
  const L = (d, a, desc = 'DEPOSIT') => ({ posting_date: d, amount_cents: a, description: desc });
  await test('import plan: same statement is a duplicate; corrected supersedes; contained supersedes; overlap skips lines', () => {
    const stmt = { period_start: '2026-11-01', period_end: '2026-11-30', ending_balance_cents: 300, lines: [L('2026-11-02', 100), L('2026-11-20', 200)] };
    assert.deepStrictEqual(SI.planImport(stmt, [{ id: 'a', period_start: '2026-11-01', period_end: '2026-11-30', ending_balance_cents: 300, lines: [L('2026-11-20', 200), L('2026-11-02', 100)] }]), { action: 'duplicate', of: 'a' });
    const corr = SI.planImport(stmt, [{ id: 'a', period_start: '2026-11-01', period_end: '2026-11-30', ending_balance_cents: 250, lines: [L('2026-11-02', 100)] }]);
    assert.deepStrictEqual([corr.action, corr.supersede, corr.lines.length, corr.skipped], ['import', ['a'], 2, 0]);
    const inside = SI.planImport(stmt, [{ id: 'p', period_start: '2026-11-01', period_end: '2026-11-15', ending_balance_cents: 100, lines: [L('2026-11-02', 100)] }]);
    assert.deepStrictEqual([inside.supersede, inside.lines.length, inside.skipped], [['p'], 2, 0]);
    const overlap = SI.planImport(stmt, [{ id: 'o', period_start: '2026-10-15', period_end: '2026-11-10', ending_balance_cents: 1, lines: [L('2026-10-20', 5), L('2026-11-02', 100)] }]);
    assert.deepStrictEqual([overlap.supersede, overlap.partial, overlap.lines.length, overlap.skipped], [[], ['o'], 1, 1]);
    // two identical real lines on one statement are both kept when only one is already on file (multiset)
    const twin = SI.planImport({ ...stmt, lines: [L('2026-11-02', 100), L('2026-11-02', 100)] }, [{ id: 'o', period_start: '2026-10-15', period_end: '2026-11-05', ending_balance_cents: 1, lines: [L('2026-11-02', 100)] }]);
    assert.deepStrictEqual([twin.lines.length, twin.skipped], [1, 1]);
  });
  await test('delivery check: internal sender + account-named file or "statements" with a PDF', () => {
    const base = { direction: 'inbound', sender_email: 'staff@bedrocktx.com', subject: 'Here you go', body_preview: '' };
    const o = { mailbox: 'kat@bedrocktx.com', katMailbox: 'kat@bedrocktx.com', last4s: new Set(['0111']) };
    assert.ok(SI.looksLikeStatementDelivery(base, { ...o, names: ['11_30_2026 - SAMPLE - 000111.pdf'] }));
    assert.ok(SI.looksLikeStatementDelivery({ ...base, subject: 'Bank Statements' }, { ...o, names: ['scan.pdf'] }));
    assert.ok(!SI.looksLikeStatementDelivery(base, { ...o, names: ['Invoice 123456.pdf'] }), 'an invoice number is not an account');
    assert.ok(!SI.looksLikeStatementDelivery({ ...base, sender_email: 'x@lookalike-bedrock.com', subject: 'Bank Statements' }, { ...o, names: ['s.pdf'] }), 'outside senders are not imported');
    assert.ok(!SI.looksLikeStatementDelivery({ ...base, subject: 'Bank Statements' }, { ...o, mailbox: 'amanda@bedrocktx.com', names: ['s.pdf'] }));
  });

  console.log('THROUGH processEmail');
  const KAT = require('../lib/email/mailboxes').KAT_MAILBOX;
  const mk = (buf) => ({ buf, sha: crypto.createHash('sha256').update(buf).digest('hex') });
  const PDF1 = mk(Buffer.from('%PDF synthetic november operating'));
  const PDFX = mk(Buffer.from('%PDF synthetic unknown account'));
  const extractions = {
    [PDF1.sha]: { account_last4: '0111', account_holder_name: 'Sample Creek Owners Association', period_start: '2026-11-01', period_end: '2026-11-30', beginning_balance_cents: 1000, ending_balance_cents: 1350, transactions: [{ posting_date: '2026-11-03', amount_cents: 200, description: 'DEPOSIT' }, { posting_date: '2026-11-18', amount_cents: 150, description: 'ACH VANTACA PAY' }] },
    [PDFX.sha]: { account_last4: '5345', period_start: '2026-11-01', period_end: '2026-11-30', beginning_balance_cents: 0, ending_balance_cents: 0, transactions: [] },
  };
  const calls = { after: [], reply: [], prepared: [] };
  const deps = {
    extract: async (buf) => extractions[crypto.createHash('sha256').update(buf).digest('hex')],
    afterStatementImported: async (_s, a) => { calls.after.push(a); return { reconciliation: { status: 'checked' } }; },
    onBankReconciled: async () => ({ refreshed: [] }), afterPrepared: async (_s, run) => { calls.prepared.push(run.id); return { decision: 'execute' }; },
    unidentified: async () => [], handleInternal: async (a) => { calls.reply.push(a); return { action: 'sent', reasons: [] }; }, today: '2026-12-03',
  };
  function seed() {
    tables = { bank_accounts: accts.map(({ prior_numbers, community, ...a }) => ({ ...a, management_company_id: 'mc', community: { id: 'c1', name: 'Sample Creek', account_code: '9001' } })).concat([{ id: 'eag', community_id: 'c-eagle', account_last4: '7777', account_nickname: 'Former', management_company_id: 'mc' }]),
      communities: [{ id: 'c1', name: 'Sample Creek', account_code: '9001' }],
      bank_statement_imports: [
        { id: 'oct-chk', bank_account_id: 'chk', community_id: 'c1', status: 'completed', statement_period_start: '2026-10-01', statement_period_end: '2026-10-30', ending_balance_cents: 1000, source_filename: '10_30_2026 - SAMPLE - 000111.pdf', source_sha256: 'x1' },
        { id: 'oct-ics', bank_account_id: 'ics', community_id: 'c1', status: 'completed', statement_period_start: '2026-10-01', statement_period_end: '2026-10-30', ending_balance_cents: 950000, source_filename: 'Transactions-99000111-2026-11-26.csv', source_sha256: 'x2' },
        { id: 'oct-sav', bank_account_id: 'sav', community_id: 'c1', status: 'completed', statement_period_start: '2026-10-01', statement_period_end: '2026-10-30', ending_balance_cents: 5, source_filename: '10_30_2026 - SAMPLE - 000222.pdf', source_sha256: 'x3' },
        // a mid-month partial already imported for the checking account (overlaps the November statement)
        { id: 'nov-part', bank_account_id: 'chk', community_id: 'c1', status: 'completed', statement_period_start: '2026-10-31', statement_period_end: '2026-11-10', ending_balance_cents: 1200, source_filename: 'manual.pdf', source_sha256: 'x4' },
      ],
      bank_statement_transactions: [{ id: 't-part', bank_statement_import_id: 'nov-part', posting_date: '2026-11-03', amount_cents: 200, description: 'DEPOSIT' }, { id: 't-part2', bank_statement_import_id: 'nov-part', posting_date: '2026-10-31', amount_cents: 0, description: 'NOTE' }],
      community_accounting_automation: [{ community_id: 'c1', process: 'bank_reconciliation', enabled: true, settings: { bank_account_ids: ['chk', 'ics'] } }],
      accounting_runs: [{ id: 'run-chk', community_id: 'c1', process: 'bank_reconciliation', subject_id: 'chk', period_month: '2026-11-01', status: 'posted', exceptions: [] },
        { id: 'run-int', community_id: 'c1', process: 'interest', run_date: '2026-12-01', status: 'prepared', exceptions: [] }],
      bank_reconciliations: [{ id: 'rec-chk', bank_account_id: 'chk', period_end: '2026-11-30', status: 'reconciled', difference_cents: 0 }],
      library_documents: [], email_attachments: [], email_messages: [], objectives: [], objective_events: [],
    };
    leases = {}; storage = {};
  }
  function message(id, files, extra = {}) {
    tables.email_messages.push({ id, mailbox: KAT, direction: 'inbound', classification: 'internal', sender_email: 'staff@bedrocktx.com', sender_name: 'Pat Staff', subject: 'Bank Statements', body_preview: 'per Ed', has_attachments: true,
      internet_message_id: `<${id}@test>`, conversation_id: `conv-${id}`, received_at: '2026-12-03T16:30:00Z', recipients: [KAT], extracted: { attachment_names: files.map((f) => f.name) }, ...extra });
    for (const f of files) { const p = `email_attachments/${id}/${f.name}`; storage[p] = f.buf; tables.email_attachments.push({ id: crypto.randomUUID(), email_message_id: id, filename: f.name, mime: f.name.endsWith('.csv') ? 'text/csv' : 'application/pdf', storage_path: p }); }
  }
  seed();
  message('m1', [{ name: '11_30_2026 - SAMPLE CREEK OWNERS ASSOCIATION - 000111.pdf', buf: PDF1.buf }, { name: 'Transactions-99000111-2026-12-03.csv', buf: Buffer.from(CSV) }, { name: '11_30_2026 - SAMPLE CREEK - 805345.pdf', buf: PDFX.buf }]);
  let r1;
  await test('a statement message is filed, imported, reconciled, tracked and answered', async () => {
    r1 = await SI.processEmail(fakeClient(), 'm1', { deps });
    assert.strictEqual(r1.status, 'exceptions', JSON.stringify(r1.exceptions));
    const chk = r1.statements.find((s) => s.account_id === 'chk');
    assert.ok(chk && chk.library_document_id && chk.import_id && !chk.duplicate);
    assert.deepStrictEqual([chk.imported, chk.skipped], [1, 1], 'the deposit already on the partial statement is not imported again');
    const ics = r1.statements.find((s) => s.account_id === 'ics');
    assert.deepStrictEqual([ics.period_start, ics.period_end, ics.imported, ics.ending_balance_cents], ['2026-10-31', '2026-11-30', 3, 1101234], 'the export month follows the PDF cycle date');
    assert.strictEqual(tables.library_documents.filter((d) => d.category === 'bank_statement').length, 2);
    assert.ok(tables.library_documents.every((d) => d.community_id === 'c1'));
    assert.ok(r1.exceptions.some((e) => e.code === 'unknown_account' && /5345/.test(e.text) && /Ed/.test(e.owner)), 'unknown account goes to account setup');
    assert.ok(r1.exceptions.some((e) => e.code === 'overlap_lines_skipped'));
    assert.strictEqual(calls.after.length, 2, 'Kat\'s reconciliation event ran once per imported statement');
    assert.deepStrictEqual(calls.prepared, ['run-int'], 'the clean interest run goes to Kat\'s standing authority (the gate decides)');
    const req = tables.objectives.find((o) => o.subject_key === `request:kat:<m1@test>`);
    assert.ok(req && req.owner_persona === 'kat' && req.accountable_persona === 'amanda' && req.subject_refs.request.state === 'blocked' && req.subject_refs.bank_statements.email_id === 'm1');
    const rep = calls.reply[0];
    assert.ok(rep && rep.claimSuffix === 'bank_statements' && rep.draft.persona === 'kat' && rep.draft.work_report);
    assert.deepStrictEqual(SR.bodyIssues(rep.draft.body), [], rep.draft.body);
    assert.deepStrictEqual(CC.unverifiedClaims(rep.draft.body, rep.draft.evidence), []);
    assert.ok(/account ending 0111/.test(rep.draft.body) && /ending 5345/.test(rep.draft.body) && /Hi Pat/.test(rep.draft.body));
    assert.strictEqual(tables.email_messages.find((m) => m.id === 'm1').extracted.bank_statement_intake.status, 'exceptions');
  });
  await test('idempotent: the same message again (forced) files and imports nothing new', async () => {
    const before = [tables.library_documents.length, tables.bank_statement_imports.length, tables.bank_statement_transactions.length];
    const skip = await SI.processEmail(fakeClient(), 'm1', { deps });
    assert.strictEqual(skip.status, 'skipped');
    const again = await SI.processEmail(fakeClient(), 'm1', { force: true, deps });
    assert.ok(again.statements.filter((s) => s.import_id).every((s) => s.duplicate), JSON.stringify(again.statements));
    assert.deepStrictEqual([tables.library_documents.length, tables.bank_statement_imports.length, tables.bank_statement_transactions.length], before);
  });
  await test('a copy of the same PDF in a later message is a duplicate (and a second copy in one message is used once)', async () => {
    message('m2', [{ name: '11_30_2026 - SAMPLE CREEK - 000111.pdf', buf: PDF1.buf }, { name: '11_30_2026 - SAMPLE CREEK - 000111 (1).pdf', buf: PDF1.buf }]);
    const n = tables.bank_statement_transactions.length;
    const r = await SI.processEmail(fakeClient(), 'm2', { deps });
    assert.strictEqual(r.statements.filter((s) => s.copy_in_message).length, 1);
    assert.ok(r.statements.find((s) => s.account_id === 'chk').duplicate);
    assert.strictEqual(tables.bank_statement_transactions.length, n);
    assert.strictEqual(tables.library_documents.length, 2, 'filed once by hash');
  });
  await test('an unknown account alone imports nothing and leaves Kat an exception', async () => {
    message('m3', [{ name: '11_30_2026 - SAMPLE CREEK - 805345.pdf', buf: PDFX.buf }]);
    const n = tables.bank_statement_imports.length;
    const r = await SI.processEmail(fakeClient(), 'm3', { deps });
    assert.strictEqual(tables.bank_statement_imports.length, n);
    assert.deepStrictEqual(r.exceptions.map((e) => e.code), ['unknown_account']);
  });
  await test('a message held by another runner is skipped (one runner per message)', async () => {
    message('m4', [{ name: '11_30_2026 - SAMPLE CREEK - 000111.pdf', buf: PDF1.buf }]);
    leases['kat_statement_intake:m4'] = 'someone-else';
    const r = await SI.processEmail(fakeClient(), 'm4', { deps });
    assert.strictEqual(r.status, 'skipped');
  });
  await test('the reply evidence names each import: account, last four, file, period and both balances', async () => {
    const ev = calls.reply[0].draft.evidence;
    const line = ev.split('\n').find((l) => /recorded: bank statement import/.test(l) && /ending 0111/.test(l));
    assert.ok(line, ev);
    assert.ok(/000111\.pdf/.test(line) && /period 2026-1[01]-\d\d to 2026-11-30/.test(line) && /beginning balance \$10\.00/.test(line) && /ending balance \$13\.50/.test(line), line);
    assert.ok(/attachments on the message being answered \(3\)/.test(ev) && /805345\.pdf/.test(ev), 'every attachment is named, so the gate sees what the sender sent');
  });
  await test('an unbalanced reconciliation is an exception Kat owns, never "complete"', async () => {
    const rec = tables.bank_reconciliations.find((x) => x.id === 'rec-chk');
    Object.assign(rec, { status: 'unbalanced', difference_cents: 71500 });
    const n = calls.reply.length;
    const r = await SI.processEmail(fakeClient(), 'm1', { force: true, deps });
    const e = r.exceptions.find((x) => x.code === 'reconciliation_unbalanced');
    assert.ok(e && e.owner === 'Kat' && /\$715\.00/.test(e.text) && e.reconciliation_id === 'rec-chk', JSON.stringify(r.exceptions));
    assert.strictEqual(calls.reply.length, n, 'the reply already went out; a re-run never answers twice');
    const bi = tables.email_messages.find((m) => m.id === 'm1').extracted.bank_statement_intake;
    assert.strictEqual(bi.reply.action, 'sent', 'the earlier reply stays on the record');
    assert.deepStrictEqual(bi.community_ids, ['c1']);
    const body = SI.composeReply(r, {}).body;
    assert.ok(!/Reconciliation for November complete/.test(body) && /still open, I am working it/.test(body), body);
    Object.assign(rec, { status: 'reconciled', difference_cents: 0 });
  });
  await test('a held reply is re-drafted through the gate under the new evidence, and the staged draft is brought current', async () => {
    message('m5', [{ name: '11_30_2026 - SAMPLE CREEK - 000111 copy.pdf', buf: PDF1.buf }]);
    const held = { ...deps, handleInternal: async (a) => { calls.reply.push(a); return { action: 'review', reasons: ['balances not shown'] }; } };
    await SI.processEmail(fakeClient(), 'm5', { deps: held });
    tables.outbound_email_drafts = [{ id: 'd5', source_email_ref: 'm5', status: 'draft', persona: 'kat', body_text: 'old text' }];
    const m5 = tables.email_messages.find((m) => m.id === 'm5');
    m5.extracted.bank_statement_intake.evidence_v = 1;   // a reply held before evidence v2
    const n = calls.reply.length;
    const p = await SI.pending(fakeClient(), { limit: 10, deps: held });
    const again = p.results.find((x) => x.email_id === 'm5');
    assert.ok(again && again.refreshed && again.reply === 'review', JSON.stringify(p));
    assert.strictEqual(calls.reply.length, n + 1, 'answered once more, through the gate (not force-sent)');
    assert.notStrictEqual(tables.outbound_email_drafts[0].body_text, 'old text');
    assert.ok(/balances not shown/.test(tables.outbound_email_drafts[0].draft_reason));
    const p2 = await SI.pending(fakeClient(), { limit: 10, deps: held });
    assert.ok(!p2.results.some((x) => x.email_id === 'm5'), 'no loop: held again under current evidence waits for a person');
  });
  await test('open items are refreshed when a later statement lands for the association', async () => {
    tables.bank_statement_imports.push({ id: 'later', bank_account_id: 'sav', community_id: 'c1', status: 'completed', statement_period_start: '2026-10-31', statement_period_end: '2026-11-30', created_at: '2099-01-01T00:00:00Z', source_sha256: 'later' });
    const n = calls.reply.filter((c) => c.inbound.id === 'm1').length;
    const p = await SI.pending(fakeClient(), { limit: 10, deps });
    const r = p.results.find((x) => x.email_id === 'm1');
    assert.ok(r && /later statement/.test(r.refreshed), JSON.stringify(p));
    assert.strictEqual(calls.reply.filter((c) => c.inbound.id === 'm1').length, n, 'refreshing a sent reply sends nothing');
    assert.ok(tables.email_messages.find((m) => m.id === 'm1').extracted.bank_statement_intake.refreshed_at);
  });
  await test('one request per message: a second request opened for the same email is closed as its duplicate, with a note', async () => {
    const orig = tables.objectives.find((o) => o.subject_refs && o.subject_refs.bank_statements && o.subject_refs.bank_statements.email_id === 'm1');
    tables.objectives.push({ id: 'dup-1', status: 'resolved', created_at: '2099-01-01T00:00:00Z', owner_persona: 'kat', subject_refs: { bank_statements: { email_id: 'm1' }, request: { state: 'confirmed' } } });
    tables.email_messages.find((m) => m.id === 'm1').extracted.bank_statement_intake.request_id = 'dup-1';   // the stamp points at the duplicate
    const r = await SI.processEmail(fakeClient(), 'm1', { force: true, deps });
    assert.strictEqual(r.request_id, orig.id, 'the original request carries the record');
    const dup = tables.objectives.find((o) => o.id === 'dup-1');
    assert.ok(dup.subject_refs.duplicate_of === orig.id && dup.status === 'resolved' && /Duplicate of request/.test(dup.closed_reason), JSON.stringify(dup));
    assert.ok(tables.objective_events.some((e) => e.objective_id === 'dup-1' && e.kind === 'closed'));
    assert.strictEqual(tables.email_messages.find((m) => m.id === 'm1').extracted.bank_statement_intake.request_id, orig.id);
  });
  await test('copies of statements an earlier email delivered are one line in the reply; their open items stay on that email', () => {
    const st = (community, extra) => ({ community, account: 'Operating', last4: '1111', period_start: '2026-10-31', period_end: '2026-11-30', ending_balance_cents: 100, import_id: `i-${community}`, imported: 0, skipped: 3, library_document_id: `d-${community}`, file: `${community}.pdf`, ...extra });
    const summary = { attachments: ['A.pdf', 'B.pdf'], statements: [st('Alpha', { duplicate: true, from_earlier_message: true }), st('Beta', { imported: 3, skipped: 0 })],
      exceptions: [{ code: 'statement_missing', owner: 'Kat', text: 'Alpha Savings ...2222: no statement on file for November 2026.' }, { code: 'statement_missing', owner: 'Kat', text: 'Beta Reserve ...3333: no statement on file for November 2026.' }], communities: {} };
    const { body, evidence } = SI.composeReply(summary, { firstName: 'Pat' });
    assert.ok(/Alpha\.pdf \(Alpha, already on file from your earlier email\)/.test(body) && !/Alpha Savings/.test(body) && /Beta Reserve/.test(body) && /^Beta$/m.test(body) && !/^Alpha$/m.test(body), body);
    assert.ok(/i-Alpha/.test(evidence) && /a copy of a statement an earlier email delivered/.test(evidence) && /i-Beta/.test(evidence), 'the evidence still covers every attachment');
  });
  await test('a balance confirmation in the statement thread: Kat notes it on that statement and answers from the record', async () => {
    const chkImport = tables.email_messages.find((m) => m.id === 'm1').extracted.bank_statement_intake.statements.find((s) => s.last4 === '0111' && s.import_id).import_id;
    const bal = tables.bank_statement_imports.find((i) => i.id === chkImport).ending_balance_cents;
    const amt = (bal / 100).toFixed(2);
    tables.email_messages.push({ id: 'm7', mailbox: KAT, direction: 'inbound', classification: 'internal', sender_email: 'staff@bedrocktx.com', sender_name: 'Pat Staff', subject: 'Re: Bank Statements', body_preview: `${amt}`, has_attachments: false,
      internet_message_id: '<m7@test>', conversation_id: 'conv-m1', received_at: '2026-12-03T17:00:00Z', extracted: {} });
    tables.audit_events = [];
    const n = calls.reply.length;
    const r = await SI.confirmBalance(fakeClient(), 'm7', { deps });
    assert.deepStrictEqual([r.status, r.import_id], ['done', chkImport], JSON.stringify(r));
    const ev = tables.audit_events[0];
    assert.ok(ev && ev.actor_persona === 'kat' && !ev.actor_user_id && ev.entity_id === chkImport && ev.action === 'ending_balance_confirmed' && ev.new_value.amount_cents === bal, JSON.stringify(ev));
    const rep = calls.reply[n];
    assert.ok(rep && rep.claimSuffix === 'bank_statement_confirmation' && rep.draft.persona === 'kat' && /account ending 0111/.test(rep.draft.body) && rep.draft.body.includes(`$${amt}`), rep && rep.draft.body);
    assert.deepStrictEqual(CC.unverifiedClaims(rep.draft.body, rep.draft.evidence), []);
    assert.deepStrictEqual(SR.bodyIssues(rep.draft.body), [], rep.draft.body);
    assert.strictEqual((await SI.confirmBalance(fakeClient(), 'm7', { deps })).status, 'skipped', 'once per message');
    tables.email_messages.push({ id: 'm8', mailbox: KAT, direction: 'inbound', classification: 'internal', sender_email: 'staff@bedrocktx.com', subject: 'Re: Bank Statements', body_preview: 'is it 99.99?', has_attachments: false, conversation_id: 'conv-m1', received_at: '2026-12-03T17:05:00Z', extracted: {} });
    assert.strictEqual((await SI.confirmBalance(fakeClient(), 'm8', { deps })).status, 'no_match', 'no exact balance, no answer from this path');
    assert.strictEqual(tables.audit_events.length, 1);
  });
  await test('a statement reply keeps to the association the email is about; other attachments are one line; every finding has evidence', () => {
    const CG = 'Canyon Gate at Cinco Ranch'; const LO = 'Lakes of Pine Forest'; const WV = 'Waterview Estates';
    const st = (community, last4, file, extra) => ({ community, account: `${community.split(' ')[0]} Operating`, last4, file, period_start: '2026-10-31', period_end: '2026-11-30', ending_balance_cents: 100, beginning_balance_cents: 50, import_id: `i-${last4}`, library_document_id: `d-${last4}`, imported: 0, skipped: 0, ...extra });
    const summary = { subject: 'Canyon Gate at Cinco Ranch Bank Statements', about: 'Canyon Gate at Cinco Ranch Bank Statements\nPlease see attached', attachments: ['many'],
      statements: [st(CG, '5313', 'CG - 805313.pdf', { imported: 59 }), st(CG, '6377', 'CG - 806377.pdf', { imported: 13 }),
        st(LO, '2449', 'LOPF - 792449.pdf', { duplicate: true, from_earlier_message: true, skipped: 34 }), st(WV, '5961', 'WV - 765961.pdf', { duplicate: true, from_earlier_message: true, skipped: 63 })],
      exceptions: [
        { code: 'unknown_account', owner: 'Ed (bank account setup)', file: '11_30_2026 - CANYON GATE AT CINCO RANCH - OWNERS ASSOCIATION INC - 805321.pdf', last4: '5321', community: null, lookup: 'bank accounts in trustEd ending 5321: none set up; no bank account ending 5321 is set up', text: '11_30_2026 - CANYON GATE AT CINCO RANCH - OWNERS ASSOCIATION INC - 805321.pdf: no bank account ending 5321 is set up. Kept with the email; nothing imported.' },
        { code: 'unknown_account', owner: 'Ed (bank account setup)', file: 'Transactions-99766425-2026-12-03 (1).csv', last4: '6425', community: WV, lookup: 'bank accounts in trustEd ending 6425: Waterview Estates Waterview Savings; matches no account', text: 'Transactions-99766425-2026-12-03 (1).csv: matches no account. Kept with the email; nothing imported.' },
        { code: 'export_incomplete', owner: 'Kat', file: 'Transactions-99765961-2026-12-03 (1).csv', community: WV, text: 'Waterview Estates Waterview ICS Operating ...5961: activity is missing from the export.' },
        { code: 'statement_missing', owner: 'Kat (from the bank via Martha)', community: CG, lookup: 'completed statements on file for Canyon Gate at Cinco Ranch Canyon Gate Operating Checking (Columbia) ...3170 with a period ending in November 2026: none', text: 'Canyon Gate at Cinco Ranch Canyon Gate Operating Checking (Columbia) ...3170: no statement on file for November 2026.' },
        { code: 'statement_missing', owner: 'Kat (from the bank via Martha)', community: WV, text: 'Waterview Estates Waterview ICS Adopt-A-School (sweep) ...6409: no statement on file for November 2026.' },
        { code: 'reconciliation_unbalanced', owner: 'Kat', community: WV, text: 'Waterview Estates Waterview Operating Checking ...5961, November 30, 2026: out of balance by $715.00.' }],
      communities: {} };
    assert.deepStrictEqual([...SI.aboutCommunities(summary)], [CG]);
    const { body, evidence } = SI.composeReply(summary, { firstName: 'Martha' });
    assert.ok(/^Canyon Gate at Cinco Ranch$/m.test(body) && /account ending 5313/.test(body) && /account ending 5321/.test(body) && /\.\.\.3170/.test(body), body);
    assert.ok(!/^Lakes of Pine Forest$/m.test(body) && !/^Waterview Estates$/m.test(body) && !/6409/.test(body) && !/\$715/.test(body) && !/activity is missing/.test(body), body);
    const other = body.split('\n').filter((l) => /^Your email also had files for other associations/.test(l));
    assert.strictEqual(other.length, 1, body);
    assert.ok(/LOPF - 792449\.pdf \(Lakes of Pine Forest, already on file from your earlier email\)/.test(other[0]) && /Transactions-99766425-2026-12-03 \(1\)\.csv \(Waterview Estates, kept with your email and not imported\)/.test(other[0]) && /WV - 765961\.pdf/.test(other[0]) && !/805321/.test(other[0]), other[0]);
    assert.ok(/checked \(unknown_account\): bank accounts in trustEd ending 5321: none set up/.test(evidence), evidence);
    assert.ok(/checked \(statement_missing, Canyon Gate at Cinco Ranch\): completed statements on file for .*3170.*: none/.test(evidence), evidence);
    assert.deepStrictEqual(SR.bodyIssues(body), [], body);
    assert.deepStrictEqual([...SI.aboutCommunities({ ...summary, subject: 'LOPF Statements', about: 'LOPF Statements' })], [LO], 'initials name an association');
  });
  await test('a held reply is settled only by a person closing the message, never by a teammate marking it processed', async () => {
    const HR = require('../lib/team/held_replies');
    tables.email_messages.push({ id: 'h1', triage_status: 'handled', reviewed_by: 'kat (bank statement intake)' }, { id: 'h2', triage_status: 'handled', reviewed_by: 'Laurie Staff' }, { id: 'h3', triage_status: 'dismissed', reviewed_by: 'amanda (no reply needed)' });
    assert.strictEqual(await HR.settledBy(fakeClient(), { email_id: 'h1' }), null, 'Kat\'s intake marking the email handled is not a decision about her held reply');
    assert.strictEqual(await HR.settledBy(fakeClient(), { email_id: 'h3' }), null);
    assert.ok(/closed by Laurie Staff/.test(await HR.settledBy(fakeClient(), { email_id: 'h2' })));
  });
  await test('on a re-run the email\'s own imports read "imported from this email", never "already on file"', () => {
    const st = (last4, extra) => ({ community: 'Sample Creek', account: `Acct ${last4}`, last4, file: `${last4}.pdf`, period_start: '2026-10-31', period_end: '2026-11-30', ending_balance_cents: 100, import_id: `i-${last4}`, library_document_id: `d-${last4}`, imported: 0, skipped: 59, line_count: 59, duplicate: true, ...extra });
    const summary = { received_at: '2026-12-03T16:43:00+00:00', attachments: [], exceptions: [], communities: {},
      statements: [st('5313', { import_created_at: '2026-12-03T17:38:10.5+00:00' }), st('2449', { from_earlier_message: true, import_created_at: '2026-12-03T17:34:00+00:00' }), st('0999', { import_created_at: '2026-11-26T10:00:00+00:00' })] };
    const { body } = SI.composeReply(summary, {});
    assert.ok(/ending 5313\).*imported from this email: 59 lines/.test(body), body);
    assert.ok(/ending 2449\).*already on file from your earlier email, so nothing was imported twice/.test(body), body);
    assert.ok(/ending 0999\).*already on file, so nothing was imported twice/.test(body), body);
  });
  console.log(failures ? `\n${failures} FAILED` : '\nall passed');
  process.exit(failures ? 1 : 0);
})();
