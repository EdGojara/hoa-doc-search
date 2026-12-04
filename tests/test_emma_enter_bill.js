#!/usr/bin/env node
// ============================================================================
// tests/test_emma_enter_bill.js  (Ed 2026-12-04)
// ----------------------------------------------------------------------------
// Martha forwarded High Tech Lawn #34078 and #34079 for Lakes of Pine Forest to Emma in one PDF, with GL coding.
// Neither reached Payables: intake read "landscape maintenance" in the subject as Cinco Landscape Maintenance
// Association (a false conflict), never saw the second invoice in the file, failed outright on the re-forward because
// the reader began its answer with prose, and Emma had no tool to enter a bill. This suite pins each fix:
//   1. the reader's JSON is taken even after a sentence of prose (no guessing when there is no object)
//   2. a staff email's subject is prose: service words never name an association there
//   3. one file with two invoice numbers is not a "same file" duplicate; the same number still is
//   4. pages are matched to an invoice number; two different totals for one number are refused
//   5. Emma's enter_bill_from_file: figures come from the bill, GL from the staff instruction, duplicates refused,
//      a held record is promoted, a second invoice in the file is committed, an amount mismatch is refused
// No database, no model: everything is stubbed.
// ============================================================================
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const assert = require('assert');
const path = require('path');

let passed = 0; let failed = 0;
const tests = [];
const t = (name, fn) => tests.push([name, fn]);

// ---- stub lib/lookups before work_tools loads it ---------------------------------------------------------------
const LOPF = { id: 'lopf', name: 'Lakes of Pine Forest' };
const lookupsPath = require.resolve('../lib/lookups');
require.cache[lookupsPath] = { id: lookupsPath, filename: lookupsPath, loaded: true, exports: { resolveCommunity: async () => ({ community: LOPF }), TOOLS: [] } };
const WT = require('../lib/team/work_tools');
const { parseReaderJson } = require('../lib/ap/invoice_extract');
const MI = require('../lib/ap/multi_invoice');
const { findDuplicates } = require('../lib/ap/dedup');

// ---- a tiny chainable fake of the supabase client ---------------------------------------------------------------
function fakeDb(tables, log = []) {
  return {
    log,
    from(table) {
      const f = []; let op = 'select'; let payload = null;
      const q = {
        select() { return q; }, eq(c, v) { f.push(['eq', c, v]); return q; }, neq(c, v) { f.push(['neq', c, v]); return q; },
        in(c, v) { f.push(['in', c, v]); return q; }, gte() { return q; }, ilike(c, v) { f.push(['ilike', c, v]); return q; },
        or() { return q; }, order() { return q; }, limit() { return q; },
        update(p) { op = 'update'; payload = p; return q; },
        maybeSingle() { return run().then((r) => ({ data: (r.data || [])[0] || null, error: null })); },
        then(res, rej) { return run().then(res, rej); },
      };
      const match = (row) => f.every(([k, c, v]) => {
        if (k === 'eq') return row[c] === v;
        if (k === 'neq') return row[c] !== v;
        if (k === 'in') return v.includes(row[c]);
        if (k === 'ilike') { const re = new RegExp(String(v).replace(/%/g, '.*'), 'i'); return re.test(String(row[c] || '')); }
        return true;
      });
      async function run() {
        const rows = (tables[table] || []).filter(match);
        if (op === 'update') { log.push({ table, update: payload, ids: rows.map((r) => r.id) }); rows.forEach((r) => Object.assign(r, payload)); }
        return { data: rows, error: null };
      }
      return q;
    },
  };
}

const PAGE1 = { vendor_name: 'High Tech Lawn', invoice_number: '34078', invoice_date: '2026-12-01', due_date: '2026-12-01', total_cents: 620879, tax_cents: 47319, subtotal_cents: 573560, bill_to: 'Lakes Of Pine Forest HOA', line_items: [{ description: 'Monthly landscape maintenance HOA', amount: 4635.35 }, { description: 'Hoa Bi-Weekly JMA 50% Lakes', amount: 1100.25 }] };
const PAGE2 = { vendor_name: 'High Tech Lawn', invoice_number: '34079', invoice_date: '2026-12-02', due_date: '2026-12-02', total_cents: 1079794, tax_cents: 82294, subtotal_cents: 997500, bill_to: 'Lakes Of Pine Forest HOA', line_items: [{ description: 'Prune Raise Canopies Of All Trees', amount: 9975 }] };

function world() {
  return {
    ap_invoices: [],
    chart_of_accounts: [
      { id: 'gl5200', community_id: 'lopf', account_number: '5200', account_name: 'Landscape Maintenance', is_active: true },
      { id: 'gl5220', community_id: 'lopf', account_number: '5220', account_name: 'Tree Maintenance', is_active: true },
    ],
    ap_intake_exceptions: [
      { id: 'exc1', status: 'pending', reason: 'no_community', email_message_id: 'm1', intake_source_ref: 'email:A', storage_path: 'ap_invoices/x_LOPF_Dec_2026.pdf', file_sha256: 'sha1', vendor_name: 'High Tech Lawn', invoice_number: '34078', total_cents: 620879, suggested_vendor_id: 'v1', community_id: null, created_at: '2026-12-01T20:05:00Z', notes: 'conflict', extracted: { _filename: 'LOPF Dec 2026.pdf' } },
      { id: 'exc2', status: 'pending', reason: 'unreadable_attachment', email_message_id: 'm2', intake_source_ref: 'email:B', storage_path: null, file_sha256: null, vendor_name: null, invoice_number: null, total_cents: null, created_at: '2026-12-04T20:30:00Z', notes: 'the invoice reader failed on this file (...) [LOPF Dec 2026.pdf]', extracted: {} },
    ],
  };
}
function ctxFor(tables, { reads = [{ page: 1, extracted: PAGE1 }, { page: 2, extracted: PAGE2 }], assoc = { decision: 'selected', community_id: 'lopf', community_name: 'Lakes of Pine Forest' }, dryRun = false } = {}) {
  const calls = { commit: [], promote: [] };
  const db = fakeDb(tables);
  const intake = {
    associationEvidence: async () => [], decideAssociation: () => assoc, resolveVendor: async () => ({ vendor: { id: 'v1' } }),
    commitInvoice: async (a) => { calls.commit.push(a); const id = `inv-${a.extracted.invoice_number}`; tables.ap_invoices.push({ id, community_id: 'lopf', vendor_invoice_number: a.extracted.invoice_number, total_cents: a.extracted.total_cents, status: 'awaiting_approval', needs_review: false, vendors: { name: 'High Tech Lawn' } }); return { outcome: 'loaded', invoice_id: id }; },
  };
  const intakeExceptions = {
    promoteException: async (id, o) => { calls.promote.push({ id, o }); const x = tables.ap_intake_exceptions.find((e) => e.id === id); x.status = 'resolved'; const inv = `inv-${x.invoice_number}`; tables.ap_invoices.push({ id: inv, community_id: 'lopf', vendor_invoice_number: x.invoice_number, total_cents: x.total_cents, status: 'awaiting_approval', needs_review: false, vendors: { name: 'High Tech Lawn' } }); return { ok: true, outcome: 'loaded', invoice_id: inv }; },
  };
  return { calls, ctx: { supabase: db, principal: {}, dryRun, asker: { email: 'ed@example.test' }, sourceEmail: { id: 'm2' }, threadSources: [{ id: 'm1' }],
    deps: { intake, intakeExceptions, multiInvoice: { download: async () => Buffer.from('pdf'), extract: null } }, _reads: reads } };
}
// readPages with a stubbed reader returning the given pages (splitPages of a non-PDF returns the buffer itself once).
const origRead = MI.readPages;
function withReads(reads, fn) { MI.readPages = async () => reads; return Promise.resolve(fn()).finally(() => { MI.readPages = origRead; }); }

// ---- 1. reader JSON ---------------------------------------------------------------------------------------------
t('reader JSON: plain object parses', () => assert.deepStrictEqual(parseReaderJson('{"a":1}'), { a: 1 }));
t('reader JSON: a fenced object parses', () => assert.deepStrictEqual(parseReaderJson('```json\n{"a":1}\n```'), { a: 1 }));
t('reader JSON: prose before the object (the 12/4 failure) parses', () => assert.deepStrictEqual(parseReaderJson('This document contains two invoices. The first is:\n{"invoice_number":"34078","note":"a } in a string"}\nThe second ...'), { invoice_number: '34078', note: 'a } in a string' }));
t('reader JSON: no object is still an error', () => assert.throws(() => parseReaderJson('This document is not an invoice.'), /malformed JSON/));

// ---- 2. prose association -----------------------------------------------------------------------------------------
t('prose: the resolver takes a prose flag and the staff envelope uses it', () => {
  const src = require('fs').readFileSync(path.join(__dirname, '..', 'lib/ap/intake.js'), 'utf8');
  assert.ok(/async function resolveCommunity\(hint, \{ prose = false \} = \{\}\)/.test(src));
  assert.ok(/resolve\(envelope, \{ prose: true \}\)/.test(src), 'staff_named evidence reads the subject as prose');
  assert.ok(/staffNote \|\| ''\}`, \{ prose: true \}\)/.test(src), 'the envelope confirmation reads the note as prose');
  assert.ok(/'landscape', 'landscaping', 'maintenance'/.test(src));
});

// ---- 3. dedup: multi-invoice file ----------------------------------------------------------------------------------
function dedupDb(rows) { return fakeDb({ ap_invoices: rows }); }
t('dedup: same file, different invoice number is not a certain duplicate', async () => {
  const r = await findDuplicates(dedupDb([{ id: 'a', community_id: 'lopf', file_sha256: 'sha1', vendor_invoice_number: '34078', status: 'awaiting_approval', total_cents: 620879 }]), { communityId: 'lopf', vendorId: 'v1', invoiceNumber: '34079', totalCents: 1079794, invoiceDate: '2026-12-02', fileSha256: 'sha1' });
  assert.ok(!(r.matches || []).some((m) => m.reason === 'Same file already on file'), JSON.stringify(r.matches));
});
t('dedup: same file, same invoice number is still certain', async () => {
  const r = await findDuplicates(dedupDb([{ id: 'a', community_id: 'lopf', file_sha256: 'sha1', vendor_invoice_number: '34078', status: 'awaiting_approval', total_cents: 620879 }]), { communityId: 'lopf', vendorId: 'v1', invoiceNumber: '34078', totalCents: 620879, invoiceDate: '2026-12-01', fileSha256: 'sha1' });
  assert.strictEqual(r.verdict, 'certain');
});
t('dedup: same file with no number on either side is still certain', async () => {
  const r = await findDuplicates(dedupDb([{ id: 'a', community_id: 'lopf', file_sha256: 'sha1', vendor_invoice_number: null, status: 'awaiting_approval', total_cents: 500 }]), { communityId: 'lopf', vendorId: 'v1', invoiceNumber: null, totalCents: 500, invoiceDate: '2026-12-01', fileSha256: 'sha1' });
  assert.strictEqual(r.verdict, 'certain');
});

// ---- 4. pages ------------------------------------------------------------------------------------------------------
t('pages: the page that prints the number', () => assert.strictEqual(MI.pageFor([{ page: 1, extracted: PAGE1 }, { page: 2, extracted: PAGE2 }], '#34079').page, 2));
t('pages: no page prints it', () => assert.strictEqual(MI.pageFor([{ page: 1, extracted: PAGE1 }], '99999'), null));
t('pages: one number with two totals is ambiguous', () => assert.ok(MI.pageFor([{ page: 1, extracted: PAGE1 }, { page: 2, extracted: { ...PAGE1, total_cents: 1 } }], '34078').ambiguous));
t('pages: a single-page or non-PDF file is not split', async () => assert.strictEqual((await MI.splitPages(Buffer.from('not a pdf'))).length, 1));

// ---- 5. the tool ---------------------------------------------------------------------------------------------------
const run = (ctx, input) => WT.runWorkTool('enter_bill_from_file', ctx, input);
t('tool: registered for Emma, with the never-ask-staff rule', () => {
  const cap = require('fs').readFileSync(path.join(__dirname, '..', 'lib/team/capabilities.js'), 'utf8');
  assert.ok(/emma: \{[^\n]*'enter_bill_from_file'/.test(cap));
  assert.ok(/Never ask staff to log a bill into Payables/.test(cap));
  assert.strictEqual(WT.TOOLS.enter_bill_from_file.write, true);
});
t('tool: #34078 promotes the held intake record, coded 5200', async () => {
  const tb = world(); const { ctx, calls } = ctxFor(tb);
  const r = await withReads(ctx._reads, () => run(ctx, { community: 'LOPF', invoice_number: '34078', gl_account: '5200', vendor: 'High Tech Lawn' }));
  assert.ok(r.ok, JSON.stringify(r));
  assert.strictEqual(calls.promote.length, 1); assert.strictEqual(calls.promote[0].id, 'exc1');
  assert.strictEqual(calls.promote[0].o.accountId, 'gl5200'); assert.strictEqual(calls.promote[0].o.communityId, 'lopf');
  assert.strictEqual(calls.commit.length, 0);
  assert.strictEqual(r.amount, 6208.79); assert.strictEqual(r.status, 'awaiting_approval');
  assert.strictEqual(tb.ap_intake_exceptions.find((x) => x.id === 'exc2').status, 'dismissed', 'the unreadable copy is cleared');
});
t('tool: #34079 (page 2) is committed from the same file, coded 5220, reader figures', async () => {
  const tb = world(); tb.ap_intake_exceptions[0].status = 'resolved';
  const { ctx, calls } = ctxFor(tb);
  const r = await withReads(ctx._reads, () => run(ctx, { community: 'LOPF', invoice_number: '34079', gl_account: '5220', vendor: 'High Tech Lawn', expected_total: 10797.94 }));
  assert.ok(r.ok, JSON.stringify(r));
  assert.strictEqual(calls.commit.length, 1);
  const c = calls.commit[0];
  assert.strictEqual(c.extracted.total_cents, 1079794); assert.strictEqual(c.extracted.invoice_number, '34079');
  assert.strictEqual(c.staffGl.account_id, 'gl5220'); assert.strictEqual(c.sha256, 'sha1'); assert.strictEqual(c.communityId, 'lopf');
  assert.ok(/page 2/.test(c.extraNotes) && /ed@example\.test/.test(c.extraNotes));
  assert.strictEqual(r.page, 2);
});
t('tool: an invoice already in Payables is not entered again', async () => {
  const tb = world(); tb.ap_invoices.push({ id: 'old', community_id: 'lopf', vendor_invoice_number: '34078', account_number: null, total_cents: 620879, status: 'awaiting_approval', vendors: { name: 'High Tech Lawn' } });
  const { ctx, calls } = ctxFor(tb);
  const r = await withReads(ctx._reads, () => run(ctx, { community: 'LOPF', invoice_number: '34078', gl_account: '5200' }));
  assert.ok(r.ok && r.already_in_payables, JSON.stringify(r)); assert.strictEqual(calls.commit.length + calls.promote.length, 0);
});
t('tool: a stated amount that differs from the bill is refused', async () => {
  const tb = world(); const { ctx, calls } = ctxFor(tb);
  const r = await withReads(ctx._reads, () => run(ctx, { community: 'LOPF', invoice_number: '34079', gl_account: '5220', vendor: 'High Tech Lawn', expected_total: 9975 }));
  assert.strictEqual(r.error, 'amount_differs'); assert.strictEqual(calls.commit.length, 0);
});
t('tool: a GL account not on the association chart is refused', async () => {
  const tb = world(); const { ctx } = ctxFor(tb);
  const r = await withReads(ctx._reads, () => run(ctx, { community: 'LOPF', invoice_number: '34079', gl_account: '9999' }));
  assert.strictEqual(r.error, 'gl_account_not_on_chart');
});
t('tool: a bill that names another association is refused', async () => {
  const tb = world(); const { ctx, calls } = ctxFor(tb, { assoc: { decision: 'selected', community_id: 'cinco', community_name: 'Cinco Landscape Maintenance Association' } });
  const r = await withReads(ctx._reads, () => run(ctx, { community: 'LOPF', invoice_number: '34079', gl_account: '5220', vendor: 'High Tech Lawn' }));
  assert.strictEqual(r.error, 'bill_names_another_association'); assert.strictEqual(calls.commit.length, 0);
});
t('tool: an invoice number no page prints is refused', async () => {
  const tb = world(); const { ctx } = ctxFor(tb);
  const r = await withReads(ctx._reads, () => run(ctx, { community: 'LOPF', invoice_number: '34080', gl_account: '5220', vendor: 'High Tech Lawn' }));
  assert.strictEqual(r.error, 'invoice_not_in_file');
});
t('tool: dry run writes nothing', async () => {
  const tb = world(); const { ctx, calls } = ctxFor(tb, { dryRun: true });
  const r = await withReads(ctx._reads, () => run(ctx, { community: 'LOPF', invoice_number: '34079', gl_account: '5220', vendor: 'High Tech Lawn' }));
  assert.ok(r.dry_run, JSON.stringify(r)); assert.strictEqual(calls.commit.length + calls.promote.length, 0);
  assert.strictEqual(tb.ap_intake_exceptions.find((x) => x.id === 'exc2').status, 'pending');
});

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); passed++; console.log('  ok  ', name); } catch (e) { failed++; console.log('  FAIL', name, '\n       ', e.message); }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
