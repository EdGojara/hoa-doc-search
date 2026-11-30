#!/usr/bin/env node
// A re-code keeps the bill's status (Ed 2026-11-30). Re-coding a posted, unpaid Canyon Gate bill reversed its
// accrual (gl_void_entry, which also voids an unpaid bill whose posting it reverses) and posted a correct
// replacement, but nothing put the bill's status back: it sat voided and could not be approved or paid.
// Proves, on the code that ships:
//   - keptInvoiceState captures the bill's state (status, void fields cleared) for the states a reversal voids,
//     and leaves a paid bill's status alone;
//   - postAccrualForInvoice hands that state to the engine with the accrual (ap.updates, before the link), for the
//     single-account and the split accrual, and sends nothing extra when none is given;
//   - every route that reverses and re-posts a bill captures the state BEFORE the reversal and passes it to the
//     replacement, and none writes the posting pointer itself (the control-account guard refuses it, which threw
//     away the header account change with it);
//   - ensureInvoiceState reports a bill left different, and writes nothing when it matches.
// The database side (the engine applies the state in the same transaction; the repair of bills already left voided)
// is proven end to end in tests/sql/599_subledger_control_accounts_e2e.mjs (section 620).
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost:1';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const fs = require('fs');
const path = require('path');
let pass = 0, fail = 0;
const check = (name, ok, extra) => { if (ok) { pass++; console.log('  ✓ ' + name); } else { fail++; console.log('  ✗ ' + name + (extra ? ' ' + extra : '')); } };

(async () => {
  const CE = require('../lib/accounting/correct_entry');
  // ---- keptInvoiceState
  const k = CE.keptInvoiceState({ status: 'awaiting_approval', voided_at: null }, { coded_gl_account_id: 'A5905' });
  check('an awaiting-approval bill keeps its status; void fields cleared; extra fields carried',
    k.status === 'awaiting_approval' && k.voided_at === null && k.voided_reason === null && k.coded_gl_account_id === 'A5905');
  check('approved, on hold, disputed and conversion review are kept', ['approved', 'on_hold', 'disputed', 'conversion_review'].every((s) => CE.keptInvoiceState({ status: s }).status === s));
  check('a paid bill (which a reversal never voids) is not given a status', !('status' in CE.keptInvoiceState({ status: 'paid' }, { coded_gl_account_id: 'x' })));
  let threw = null; try { CE.keptInvoiceState(null); } catch (e) { threw = e.code; }
  check('a bill not read first is refused', threw === 'invoice_state_unknown');

  // ---- postAccrualForInvoice hands the state to the engine
  const calls = [];
  const posting = require.resolve('../lib/accounting/posting');
  require.cache[posting] = { id: posting, filename: posting, loaded: true, exports: { postJournalEntry: async (o) => { calls.push(o); return { entry: { id: 'je-new' } }; } } };
  const cr = require.resolve('../lib/ap/cutover_review');
  require.cache[cr] = { id: cr, filename: cr, loaded: true, exports: { preCutoverHold: async () => ({ hold: false }), markPendingReview: async () => {} } };
  const sb = require.resolve('@supabase/supabase-js');
  // a client whose every query resolves to the AP account (the only read postAccrualForInvoice needs)
  const chain = () => { const q = new Proxy({}, { get: (t, p) => (p === 'then' ? undefined : p === 'maybeSingle' || p === 'single' ? async () => ({ data: { id: 'ap2000' }, error: null }) : () => q) }); return q; };
  require.cache[sb] = { id: sb, filename: sb, loaded: true, exports: { createClient: () => ({ from: () => chain(), rpc: async () => ({ data: null, error: null }) }) } };
  const { postAccrualForInvoice } = require('../lib/ap/intake');
  const set = CE.keptInvoiceState({ status: 'awaiting_approval' }, { coded_gl_account_id: 'A5905' });
  const base = { invoiceId: 'inv-1', communityId: 'cg', vendorId: 'v', totalCents: 100000, invoiceDate: '2026-11-23', vendorInvoiceNumber: '300', vendorName: 'Vendor' };
  const je1 = await postAccrualForInvoice({ ...base, codedAccountId: 'A5905', invoiceSet: set });
  const c1 = calls[0] || {};
  check('single-account accrual: posted, and the engine gets the bill state as an ap update naming the bill',
    je1 === 'je-new' && c1.ap_link_posting === true && c1.ap && c1.ap.updates && c1.ap.updates.length === 1 && c1.ap.updates[0].table === 'ap_invoices'
    && c1.ap.updates[0].id === 'inv-1' && c1.ap.updates[0].set.status === 'awaiting_approval' && c1.ap.updates[0].set.voided_reason === null && c1.ap.updates[0].set.coded_gl_account_id === 'A5905', JSON.stringify(c1.ap));
  check('single-account accrual: Dr the new account / Cr AP for the bill total (one accrual, not two)',
    c1.lines && c1.lines.length === 2 && c1.lines[0].account_id === 'A5905' && c1.lines[0].debit_cents === 100000 && c1.lines[1].credit_cents === 100000);
  await postAccrualForInvoice({ ...base, glLines: [{ accountId: 'A5905', cents: 60000 }, { accountId: 'A5260', cents: 40000 }], invoiceSet: set });
  const c2 = calls[1] || {};
  check('split accrual: the engine gets the same bill state', c2.ap && c2.ap.updates && c2.ap.updates[0].set.status === 'awaiting_approval' && c2.ap_link_posting === true);
  await postAccrualForInvoice({ ...base, codedAccountId: 'A5905' });
  check('no state given (a first posting): nothing extra is sent', (calls[2] || {}).ap === undefined);

  // ---- ensureInvoiceState
  const fakeRead = (row, updErr = null) => { const writes = []; return { writes, from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: row, error: null }) }) }), update: (p) => { writes.push(p); return { eq: async () => ({ error: updErr }) }; } }) }; };
  const m = fakeRead({ status: 'awaiting_approval', voided_at: null, voided_reason: null });
  check('ensureInvoiceState: a bill that matches is left alone', (await CE.ensureInvoiceState(m, 'i', { status: 'awaiting_approval', voided_at: null, voided_reason: null })) === null && m.writes.length === 0);
  const origErr = console.error; console.error = () => {};
  const w = await CE.ensureInvoiceState(fakeRead({ status: 'voided', voided_at: 't', voided_reason: 'Re-coded' }, { message: 'control_account' }), 'i', { status: 'awaiting_approval', voided_at: null, voided_reason: null });
  console.error = origErr;
  check('ensureInvoiceState: a bill left voided is reported, never hidden', /could not be set back/.test(w || '') && /status/.test(w || ''));

  // ---- the routes (source): state captured before the reversal and passed to the replacement; no pointer writes
  const ap = fs.readFileSync(path.join(__dirname, '..', 'api', 'ap.js'), 'utf8').replace(/\r\n/g, '\n');
  const route = (marker, next) => { const a = ap.indexOf(marker); return ap.slice(a, ap.indexOf(next, a + marker.length)); };
  const routes = {
    'invoice re-code': route("router.post('/invoices/:id/code'", 'router.'),
    'line re-code': route("router.post('/invoices/:id/lines/:lineId/code'", 'router.'),
    'hold prior periods': route("router.post('/invoices/:id/hold-prior-periods'", 'router.'),
    'line split': route("router.post('/invoices/:id/lines/:lineId/split'", 'router.'),
  };
  for (const [name, src] of Object.entries(routes)) {
    const keepAt = src.indexOf('keptInvoiceState(inv');
    const voidAt = Math.max(src.indexOf('voidLiveEntry({'), src.indexOf('voidJournalEntry({'));
    check(`${name}: the bill's state is captured before the reversal`, keepAt > 0 && voidAt > 0 && keepAt < voidAt, `${keepAt} ${voidAt}`);
    check(`${name}: the replacement accrual carries it`, /invoiceSet: keep/.test(src));
    check(`${name}: the result is checked (ensureInvoiceState)`, /ensureInvoiceState\(supabase, id, keep\)/.test(src));
    check(`${name}: the route never writes the posting pointer itself`, !/from\('ap_invoices'\)\.update\(\{[^}]*posting_journal_entry_id: (jeId|newJe)/.test(src));
  }
  check('post-coded: the route never writes the posting pointer itself', !/from\('ap_invoices'\)\.update\(\{[^}]*posting_journal_entry_id: jeId/.test(route("router.post('/invoices/:id/post-coded'", 'router.')));

  // ---- the exception check: a voided bill with a live AP posting (read only; close control AP-05)
  const { classifyVoidedLive } = require('../lib/ap/voided_live_postings');
  const flagged = classifyVoidedLive([
    { id: 'b1', status: 'voided', total_cents: 100000, amount_paid_cents: 0, posting_journal_entry_id: 'j1', voided_reason: 'Re-coded 5260 -> 5905 by staff: x', vendor_invoice_number: '300' },
    { id: 'b2', status: 'voided', total_cents: 5000, amount_paid_cents: 0, posting_journal_entry_id: 'j2', voided_reason: 'Duplicate' },
    { id: 'b3', status: 'voided', total_cents: 7000, amount_paid_cents: 0, posting_journal_entry_id: 'j3', voided_reason: 'Duplicate' },
    { id: 'b4', status: 'awaiting_approval', total_cents: 9000, amount_paid_cents: 0, posting_journal_entry_id: 'j4' },
  ], { j1: { id: 'j1', reference: 'JE-1', status: 'posted' }, j2: { id: 'j2', reference: 'JE-2', status: 'posted' }, j3: { id: 'j3', reference: 'JE-3', status: 'voided' }, j4: { id: 'j4', reference: 'JE-4', status: 'posted' } });
  check('exception check: flags only voided bills whose posting is live (a voided posting or a live bill is not flagged)', flagged.map((f) => f.invoice_id).join() === 'b1,b2');
  check('exception check: a re-code void is named as such; any other cause is left to Kat (never repaired automatically)', flagged[0].cause === 're_code' && flagged[1].cause === 'unknown' && /investigates/.test(flagged[1].next) && /Nothing is repaired automatically/.test(flagged[1].next));
  const { _test } = require('../lib/close/controls');
  const ap5 = (v) => _test.apControls({ open_rows: [], gl_ap_cents: 0, ap_account_number: '2000', held: [], voided_live: v }, {}).find((r) => r.code === 'AP-05');
  check('close control AP-05: BLOCK naming each flagged bill and its posting; Kat investigates; no automatic repair', ap5(flagged).status === 'BLOCK' && ap5(flagged).count === 2 && /JE-1/.test(ap5(flagged).explanation) && /Kat investigates/.test(ap5(flagged).action) && /Never repaired automatically/.test(ap5(flagged).action));
  check('close control AP-05: PASS when none', ap5([]).status === 'PASS');
  check('close control AP-05: a fully paid bill closed out records-only (no open payable) is a WARNING for Kat, not a block',
    ap5([{ ...flagged[1], open_cents: 0, cause: 'unknown' }]).status === 'WARNING');
  check('the close gather reads the exception for the community', /findVoidedBillsWithLivePostings\(supabase, cid\)/.test(fs.readFileSync(path.join(__dirname, '..', 'lib', 'close', 'gather.js'), 'utf8')));
  const vsrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'ap', 'voided_live_postings.js'), 'utf8');
  check('the exception check never writes (no update, insert, delete, upsert or rpc)', !/\.(update|insert|delete|upsert|rpc)\(/.test(vsrc));

  console.log(`\nap re-code keeps the bill's status: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
