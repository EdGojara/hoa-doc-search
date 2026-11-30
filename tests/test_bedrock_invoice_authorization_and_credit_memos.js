// tests/test_bedrock_invoice_authorization_and_credit_memos.js  (2026-11-29, migration 614)
// GAP 1: an owner authorization of ONE Bedrock invoice for the association's payables, executed
// through the existing postBedrockInvoiceToAP (single invoice, recording only, idempotent, email
// path unchanged). GAP 2: append-only Bedrock credit memos that never double-credit the association
// and never change the issued invoice; every billing view nets the invoice by its credits.
// Offline: a fake Supabase client, no network.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const MIG = read('migrations/614_bedrock_invoice_authorization_and_credit_memos.sql');
const AZ = require('../lib/authorization');
const BA = require('../lib/authorization/bedrock_invoice_ap');
const PFA = require('../lib/billing/post_fee_to_ap');
const CM = require('../lib/billing/credit_memos');
const REC = require('../scripts/record_owner_chat_authorization');

const tests = []; const check = (n, fn) => tests.push([n, fn]);

// A small fake Supabase: tables of rows, chained filters, every write recorded, rpc answered by handlers.
function fakeDb(tables = {}, rpcs = {}) {
  const writes = []; const rpcCalls = [];
  const from = (table) => {
    const st = { filters: [], op: 'select', row: null };
    const rows = () => (tables[table] || []).filter((r) => st.filters.every((f) => f(r)));
    const api = {
      select() { return api; },
      eq(k, v) { st.filters.push((r) => r[k] === v); return api; },
      neq(k, v) { st.filters.push((r) => r[k] !== v); return api; },
      in(k, vs) { st.filters.push((r) => vs.includes(r[k])); return api; },
      ilike(k, pat) { const re = new RegExp('^' + String(pat).replace(/%/g, '.*') + '$', 'i'); st.filters.push((r) => re.test(String(r[k] || ''))); return api; },
      gte() { return api; }, lte() { return api; }, order() { return api; }, limit() { return api; }, range() { return api; },
      insert(r) { st.op = 'insert'; st.row = r; writes.push({ table, op: 'insert', row: r }); return api; },
      update(r) { st.op = 'update'; st.row = r; writes.push({ table, op: 'update', row: r }); return api; },
      delete() { st.op = 'delete'; writes.push({ table, op: 'delete' }); return api; },
      maybeSingle() { return Promise.resolve({ data: rows()[0] || null, error: null }); },
      single() { const r = st.op === 'insert' ? { id: `new-${table}`, ...st.row } : rows()[0]; return Promise.resolve({ data: r || null, error: r ? null : { message: 'not found' } }); },
      then(res, rej) { return Promise.resolve({ data: st.op === 'select' ? rows() : [], error: null }).then(res, rej); },
    };
    return api;
  };
  const rpc = (name, args) => { rpcCalls.push({ name, args }); const h = rpcs[name]; return Promise.resolve(h ? { data: h(args), error: null } : { data: null, error: { message: `no rpc ${name}` } }); };
  return { from, rpc, writes, rpcCalls };
}

const INV_ID = 'aaaaaaaa-0000-4000-8000-000000000001';
const authz = (over = {}) => ({ id: 'auth-1', scope: 'bedrock_invoice_ap_postings', status: 'authorized', subject: 'Owner authorization ABCDEF12: record Bedrock invoice X', authorized_by_email: 'owner@example.com',
  evidence: { channel: 'owner_chat', message_timestamp: '2026-11-29T12:00:00Z', message_uuid: 'u' },
  items: [{ n: 1, invoice_id: INV_ID, community_id: 'c1', invoice_number: 'INV-A', amount_cents: 50000, fingerprint: 'fp-1' }], ...over });

// ---------------------------------------------------------------- GAP 1
check('registry: the Bedrock invoice scope is a registered, executable tier-1 action run by Tessa; payment release stays tier 3 and never executable', () => {
  const a = AZ.actionForScope('bedrock_invoice_ap_postings');
  assert.ok(a && a.type === 'bedrock_invoice_ap_posting' && a.executable === true && AZ.tierOf(a, {}) === 1 && a.executor === 'ai-team:tessa');
  assert.strictEqual(a.targetOf({ invoice_id: INV_ID }), INV_ID);
  assert.ok(AZ.ACTIONS.payment_release.tier === 3 && AZ.ACTIONS.payment_release.executable === false);
  assert.ok(AZ.channelAllowed(1, 'owner_chat') && AZ.channelAllowed(1, 'email'));
});

check('request subject carries the code first, so the recorder finds it with --request CODE', () => {
  const s = BA.requestSubject('0A1B2C3D', { invoice_number: 'INV-A', community_name: 'Test HOA', amount_cents: 50000 });
  assert.ok(/^Owner authorization 0A1B2C3D: record Bedrock invoice INV-A/.test(s), s);
  assert.throws(() => BA.requestSubject('nothex!!', { invoice_number: 'x', amount_cents: 1 }));
  // The recorder's lookup and the database both key on that prefix.
  assert.ok(/ilike\('subject', `Owner authorization \$\{existing\}%`\)/.test(read('scripts/record_owner_chat_authorization.js')));
  assert.ok(/p_subject, ''\) !~ '\^Owner authorization \[0-9A-F\]\{8\}/.test(MIG));
});

check('single-invoice scope: execution posts exactly the one named invoice, through postBedrockInvoiceToAP, as owner authorization', async () => {
  const db = fakeDb({}, { bedrock_invoice_ap_sha256: () => 'fp-1', owner_authorization_mark_executed: () => ({}) });
  const calls = [];
  const out = await BA.executeAuthorized({ supabase: db, rpc: async (n, a) => (await db.rpc(n, a)).data, postBedrockInvoiceToAP: async (_sb, args) => { calls.push(args); return { posted: true, ap_invoice_id: 'ap-1' }; } }, authz());
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].invoiceId, INV_ID);
  assert.strictEqual(calls[0].via, 'owner_authorization');
  assert.ok(/owner@example.com \(owner, authorized in chat/.test(calls[0].approvedBy), calls[0].approvedBy);
  assert.ok(out.ok && out.posted === 1 && out.results[0].ap_invoice_id === 'ap-1');
  assert.ok(db.rpcCalls.some((c) => c.name === 'owner_authorization_mark_executed'));
});

check('single-invoice scope: an authorization naming two invoices, or none, is refused before anything posts', async () => {
  let posted = 0; const ctx = { supabase: fakeDb(), postBedrockInvoiceToAP: async () => { posted++; return { posted: true }; } };
  const two = authz({ items: [authz().items[0], { ...authz().items[0], n: 2, invoice_id: 'other' }] });
  await assert.rejects(BA.executeAuthorized(ctx, two), /exactly one invoice/);
  await assert.rejects(BA.executeAuthorized(ctx, authz({ items: [] })), /exactly one invoice/);
  await assert.rejects(BA.executeAuthorized(ctx, authz({ status: 'requested' })), /no authorized/);
  await assert.rejects(BA.executeAuthorized(ctx, authz({ scope: 'accounting_runs' })), /no authorized/);
  assert.strictEqual(posted, 0);
  await assert.rejects(BA.requestAuthorization({ supabase: fakeDb(), rpc: async () => ({}), invoiceId: [INV_ID, 'x'], ownerEmail: 'o@x' }), /exactly one/);
  await assert.rejects(REC.createRequest(fakeDb(), async () => ({}), 'bedrock_invoice_ap_postings', [INV_ID, 'x'], { subject: 's' }), /exactly one invoice/);
  // The database request function takes ONE invoice id, not a list.
  assert.ok(/FUNCTION owner_authorization_request_bedrock_invoice_ap\(p_subject text, p_summary text, p_invoice_id uuid,/.test(MIG));
  assert.ok(/items := jsonb_build_array\(jsonb_build_object\('n', 1,/.test(MIG));
});

check('an invoice that changed after the owner saw it is not posted', async () => {
  let posted = 0;
  const db = fakeDb({}, { bedrock_invoice_ap_sha256: () => 'fp-CHANGED' });
  const out = await BA.executeAuthorized({ supabase: db, rpc: async () => ({}), postBedrockInvoiceToAP: async () => { posted++; return { posted: true }; } }, authz());
  assert.ok(!out.ok && /changed after the owner authorized/.test(out.results[0].error) && posted === 0);
});

check('no payment: execution records the payable only; nothing pays, releases or writes a payment', async () => {
  const db = fakeDb({}, { bedrock_invoice_ap_sha256: () => 'fp-1', owner_authorization_mark_executed: () => ({}) });
  await BA.executeAuthorized({ supabase: db, rpc: async (n, a) => (await db.rpc(n, a)).data, postBedrockInvoiceToAP: async () => ({ posted: true }) }, authz());
  assert.ok(!db.writes.some((w) => /payment/.test(w.table)), JSON.stringify(db.writes));
  assert.deepStrictEqual(db.rpcCalls.map((c) => c.name).sort(), ['bedrock_invoice_ap_sha256', 'owner_authorization_mark_executed']);
  const src = read('lib/authorization/bedrock_invoice_ap.js').replace(/\/\/[^\n]*/g, '');
  assert.ok(!/recordPayment|ap_payments|payment_release|releasePayment|positive_pay/i.test(src), 'the executor references no payment path');
  const fee = read('lib/billing/post_fee_to_ap.js').replace(/\/\/[^\n]*/g, '');
  assert.ok(/createInvoice\(/.test(fee) && !/recordPayment|ap_payments/.test(fee), 'postBedrockInvoiceToAP only creates the payable');
});

check('idempotency: an invoice already in the payables is a no-op success, never a second posting', async () => {
  assert.ok(BA.resultOk({ skipped: true, reason: 'already_posted' }) && BA.resultOk({ skipped: true, reason: 'already_posted_race' }) && BA.resultOk({ posted: true }));
  assert.ok(!BA.resultOk({ skipped: true, reason: 'pre_cutoff_goes_to_vantaca' }) && !BA.resultOk({ skipped: true, reason: 'invoice_void' }) && !BA.resultOk(null));
  const db = fakeDb({}, { bedrock_invoice_ap_sha256: () => 'fp-1', owner_authorization_mark_executed: () => ({}) });
  const out = await BA.executeAuthorized({ supabase: db, rpc: async (n, a) => (await db.rpc(n, a)).data, postBedrockInvoiceToAP: async () => ({ skipped: true, reason: 'already_posted', ap_invoice_id: 'ap-0' }) }, authz());
  assert.ok(out.ok && out.posted === 0 && out.results[0].ap_invoice_id === 'ap-0');
  // The real postBedrockInvoiceToAP: an existing payable short-circuits before the AP engine is reached.
  const T = {
    invoices: [{ id: INV_ID, community_id: 'c1', invoice_number: 'INV-A', invoice_type: 'activity', service_period_start: '2026-10-01', service_period_end: '2026-10-31', total: 500, status: 'sent' }],
    communities: [{ id: 'c1', name: 'Test HOA', books_of_record: 'trusted' }],
    vendors: [{ id: 'v-bedrock', name: 'Bedrock Association Management, LLC', management_company_id: '00000000-0000-0000-0000-000000000001' }],
    ap_invoices: [{ id: 'ap-0', community_id: 'c1', vendor_id: 'v-bedrock', vendor_invoice_number: 'INV-A' }],
  };
  const sb = fakeDb(T);
  const r = await PFA.postBedrockInvoiceToAP(sb, { invoiceId: INV_ID, approvedBy: 'x', via: 'owner_authorization' });
  assert.ok(r.skipped && r.reason === 'already_posted' && r.ap_invoice_id === 'ap-0', JSON.stringify(r));
  assert.strictEqual(sb.writes.length, 0);
  // A void invoice never posts.
  const v = await PFA.postBedrockInvoiceToAP(fakeDb({ ...T, invoices: [{ ...T.invoices[0], status: 'void' }] }), { invoiceId: INV_ID });
  assert.ok(v.skipped && v.reason === 'invoice_void');
  // The database refuses a request for an invoice already in the payables, and a second open request.
  assert.ok(/is already in the association''s payables/.test(MIG) && /an open request already covers invoice/.test(MIG));
});

check('the email-reply path is unchanged: the billing package still posts each invoice with the reply address, via email', () => {
  const inbox = read('lib/ea/tessa_inbox.js');
  assert.ok(/billing package for review/i.test(inbox) && /postBedrockInvoiceToAP\(supabase, \{ invoiceId: invId, approvedBy: fromAddr \}\)/.test(inbox));
  const fee = read('lib/billing/post_fee_to_ap.js');
  assert.ok(/via = 'email'/.test(fee) && /via \$\{via === 'owner_authorization' \? 'owner authorization' : 'email'\}/.test(fee));
  // And the generic owner-authorization reply path executes the new scope through the registry.
  assert.ok(/AZ\.executeAuthorized\(ctx, auth, \{ channel: 'email' \}\)/.test(inbox) && /bedrock_invoice_ap_postings/.test(inbox));
});

check('recorder: the scope is accepted directly and by --request CODE; the owner\'s words must name the invoice', () => {
  assert.ok(REC.SCOPES.includes('bedrock_invoice_ap_postings'));
  assert.deepStrictEqual(REC.refsOf('bedrock_invoice_ap_postings', [INV_ID]), [INV_ID]);
  const src = read('scripts/record_owner_chat_authorization.js');
  assert.ok(/act\.executable/.test(src) && /AZ\.executeAuthorized\(/.test(src));
});

// ---------------------------------------------------------------- GAP 2
const ISSUED = { id: 'inv-cg', management_company_id: 'mc', community_id: 'c3', invoice_number: 'INV-CG', invoice_type: 'activity', status: 'sent', total: 300, service_period_start: '2026-08-01', service_period_end: '2026-08-31' };
const BEDROCK_VENDOR = { id: 'v-b', name: 'Bedrock Association Management, LLC', management_company_id: 'mc' };
const VC = { id: 'bbbbbbbb-0000-4000-8000-000000000000', community_id: 'c3', vendor_id: 'v-b', credit_reference: 'Bedrock INV-CG credit', amount_cents: 2500 };
function memoDb({ invoice = ISSUED, books = 'trusted', bill = 'ap-cg', prior = [], credits = [VC] } = {}) {
  return fakeDb({
    invoices: [invoice], communities: [{ id: 'c3', name: 'Test HOA', books_of_record: books }], bedrock_credit_memos: prior.map((p) => ({ invoice_id: invoice.id, ...p })),
    ap_vendor_credits: credits, vendors: [BEDROCK_VENDOR], chart_of_accounts: [{ id: 'acct-mgmt', community_id: 'c3', account_type: 'expense', is_active: true, is_summary: false, account_name: 'Management Fees' }],
  }, {
    bedrock_invoice_ap_bill: () => bill,
    bedrock_credit_memo_record: (a) => ({ id: 'memo-1', memo_number: `${invoice.invoice_number}-CM1`, amount_cents: a.p_amount_cents, association_effect: a.p_link_vendor_credit_id ? 'linked_vendor_credit' : a.p_new_vendor_credit ? 'vendor_credit_recorded' : 'none_not_in_trusted_ap', already_recorded: false }),
  });
}
const memoArgs = (over = {}) => ({ invoiceId: 'inv-cg', amountCents: 2500, memoDate: '2026-11-29', reason: 'ARC fee re-review credit owed to the association', evidence: { association_entry: 'JE ref' }, actorName: 'ai-team:kat', ...over });

check('credit memo linked to the association\'s recorded vendor credit posts NOTHING on the association side', async () => {
  const db = memoDb();
  const out = await CM.recordCreditMemo(db, memoArgs({ linkVendorCreditId: 'bbbbbbbb' }));
  assert.strictEqual(out.association_effect, 'linked_vendor_credit');
  const call = db.rpcCalls.find((c) => c.name === 'bedrock_credit_memo_record');
  assert.ok(call && call.args.p_link_vendor_credit_id === VC.id && call.args.p_new_vendor_credit === null, JSON.stringify(call));
  assert.ok(!db.writes.some((w) => ['ap_vendor_credits', 'ap_payments', 'ap_invoices', 'journal_entries', 'journal_entry_lines'].includes(w.table)), JSON.stringify(db.writes));
  assert.strictEqual(out.net_after_cents, 30000 - 2500);
  // Enforced again in the database: a linked memo names a Bedrock credit of the same association and amount, once.
  assert.ok(/bedrock_credit_memos_vendor_credit_unique ON bedrock_credit_memos \(ap_vendor_credit_id\) WHERE ap_vendor_credit_id IS NOT NULL/.test(MIG));
  assert.ok(/must be the same credit/.test(MIG) && /is not a credit from Bedrock/.test(MIG));
  // The linked branch of the record function inserts no vendor credit and no journal entry.
  const fn = MIG.slice(MIG.indexOf('CREATE OR REPLACE FUNCTION bedrock_credit_memo_record'));
  const linked = fn.slice(fn.indexOf('IF p_link_vendor_credit_id IS NOT NULL THEN'), fn.indexOf('ELSIF p_new_vendor_credit IS NOT NULL'));
  assert.ok(!/INSERT/.test(linked) && !/journal_entr/.test(fn.slice(0, fn.indexOf('$fn$;', 100))));
});

check('a linked memo must be the same credit: another amount or another association is refused', async () => {
  await assert.rejects(CM.recordCreditMemo(memoDb(), memoArgs({ amountCents: 2000, linkVendorCreditId: 'bbbbbbbb' })), /same credit/);
  await assert.rejects(CM.recordCreditMemo(memoDb({ credits: [{ ...VC, community_id: 'other' }] }), memoArgs({ linkVendorCreditId: VC.id })), /not of the invoice's association/);
  await assert.rejects(CM.recordCreditMemo(memoDb(), memoArgs({ linkVendorCreditId: 'ffffffff' })), /no single association vendor credit/);
});

check('an unlinked memo on an invoice in the payables records the association\'s vendor credit once; outside trustEd payables it records none', async () => {
  const db = memoDb();
  const out = await CM.recordCreditMemo(db, memoArgs({ idempotencyKey: 'credit-request-1' }));
  const call = db.rpcCalls.find((c) => c.name === 'bedrock_credit_memo_record');
  assert.ok(out.association_effect === 'vendor_credit_recorded' && call.args.p_new_vendor_credit && call.args.p_new_vendor_credit.credit_account_id === 'acct-mgmt' && call.args.p_link_vendor_credit_id === null);
  const v = await CM.recordCreditMemo(memoDb({ books: 'vantaca', bill: null }), memoArgs({ idempotencyKey: 'k2' }));
  assert.strictEqual(v.association_effect, 'none_not_in_trusted_ap');
  const pre = CM.planAssociationEffect({ invoice: { ...ISSUED, service_period_start: '2026-07-01' }, community: { books_of_record: 'trusted' }, amountCents: 100 });
  assert.strictEqual(pre.effect, 'none_not_in_trusted_ap');
  await assert.rejects(CM.recordCreditMemo(memoDb(), memoArgs()), /idempotency key/);
  assert.ok(/is in the association''s payables; link the association''s vendor credit or record one with the memo/.test(MIG));
});

check('credit memo idempotency: the same key returns the memo already recorded and writes nothing', async () => {
  const key = `bedrock-credit:inv-cg:vendor-credit:${VC.id}`;
  const db = memoDb({ prior: [{ id: 'memo-1', memo_number: 'INV-CG-CM1', amount_cents: 2500, ap_vendor_credit_id: VC.id, idempotency_key: key }] });
  const out = await CM.recordCreditMemo(db, memoArgs({ linkVendorCreditId: 'bbbbbbbb' }));
  assert.ok(out.already_recorded && !out.recorded && out.memo.id === 'memo-1');
  assert.ok(!db.rpcCalls.some((c) => c.name === 'bedrock_credit_memo_record') && db.writes.length === 0);
  assert.ok(/bedrock_credit_memos_idempotency_unique/.test(MIG) && /'already_recorded', true/.test(MIG));
});

check('a memo is refused on a draft or void invoice, beyond what is left to credit, or without evidence', async () => {
  await assert.rejects(CM.recordCreditMemo(memoDb({ invoice: { ...ISSUED, status: 'draft' } }), memoArgs({ linkVendorCreditId: VC.id })), /only an issued invoice/);
  await assert.rejects(CM.recordCreditMemo(memoDb({ invoice: { ...ISSUED, status: 'void' } }), memoArgs({ linkVendorCreditId: VC.id })), /only an issued invoice/);
  await assert.rejects(CM.recordCreditMemo(memoDb({ prior: [{ id: 'm0', amount_cents: 29000, idempotency_key: 'x' }] }), memoArgs({ linkVendorCreditId: VC.id })), /1000 cents left/);
  await assert.rejects(CM.recordCreditMemo(memoDb(), memoArgs({ evidence: {}, linkVendorCreditId: VC.id })), /evidence/);
});

check('no edits to the original: recording a memo never writes the invoice or its lines, and the database refuses any later change', async () => {
  const db = memoDb();
  await CM.recordCreditMemo(db, memoArgs({ linkVendorCreditId: VC.id }));
  assert.ok(!db.writes.some((w) => ['invoices', 'invoice_line_items'].includes(w.table)));
  assert.ok(!/UPDATE\s+invoices\b/i.test(MIG), 'the migration never updates an invoice');
  assert.ok(/'bedrock_credit_memos is append-only/.test(MIG) && /BEFORE INSERT OR UPDATE OR DELETE ON bedrock_credit_memos/.test(MIG));
  assert.ok(/CREATE TRIGGER trg_invoices_credited_guard BEFORE UPDATE OR DELETE ON invoices/.test(MIG));
  assert.ok(/CREATE TRIGGER trg_invoice_line_items_credited_guard BEFORE INSERT OR UPDATE OR DELETE ON invoice_line_items/.test(MIG));
  assert.ok(/NEW\.status IN \('draft', 'review', 'void'\)/.test(MIG) && /\(NEW\.total, NEW\.subtotal, NEW\.invoice_number/.test(MIG));
  const api = read('api/billing.js');
  for (const route of ["router.post('/invoices/:invoiceId/void'", "router.delete('/invoices/:invoiceId'", "router.put('/invoices/:invoiceId/line-items'"]) {
    const body = api.slice(api.indexOf(route), api.indexOf('router.', api.indexOf(route) + 10));
    assert.ok(/hasCreditMemo\(invoiceId\)/.test(body), `${route} refuses a credited invoice`);
  }
});

check('views net the invoice: netInvoice, the invoice list and view, and the revenue and receivable report', () => {
  const n = CM.netInvoice({ id: 'i', total: 300 }, [{ amount_cents: 2500 }]);
  assert.ok(n.total_cents === 30000 && n.credited_cents === 2500 && n.net_cents === 27500 && n.net === 275);
  const invoices = [
    { id: 'a', community_id: 'c3', community: { name: 'B HOA' }, invoice_number: 'A', status: 'sent', total: 300, invoice_date: '2026-09-01' },
    { id: 'b', community_id: 'c3', community: { name: 'B HOA' }, invoice_number: 'B', status: 'paid', total: 100, invoice_date: '2026-11-05' },
    { id: 'c', community_id: 'c1', community: { name: 'A HOA' }, invoice_number: 'C', status: 'void', total: 999, invoice_date: '2026-11-05' },
    { id: 'd', community_id: 'c1', community: { name: 'A HOA' }, invoice_number: 'D', status: 'draft', total: 50, invoice_date: '2026-11-05' },
  ];
  const memos = [{ invoice_id: 'a', amount_cents: 2500, memo_date: '2026-11-29' }, { invoice_id: 'b', amount_cents: 1000, memo_date: '2026-11-20' }];
  const nov = CM.revenueAndReceivable({ invoices, memos, start: '2026-11-01', end: '2026-11-30' });
  const b = nov.rows.find((r) => r.community_id === 'c3');
  assert.strictEqual(b.billed_cents, 10000);              // B billed in November; void and draft excluded
  assert.strictEqual(b.credits_cents, 3500);              // memos reduce the period they are issued in
  assert.strictEqual(b.revenue_cents, 6500);
  assert.strictEqual(b.receivable_cents, 27500);          // A open, net of its credit
  assert.strictEqual(b.credits_on_paid_cents, 1000);      // B paid: its credit is listed, not netted twice
  assert.ok(!nov.rows.some((r) => r.community_id === 'c1'), 'void and draft invoices are not revenue or receivable');
  const oct = CM.revenueAndReceivable({ invoices, memos, start: '2026-10-01', end: '2026-10-31' });
  assert.strictEqual(oct.rows.find((r) => r.community_id === 'c3').receivable_cents, 30000);   // before the memo date, the receivable is the full invoice
  const api = read('api/billing.js');
  assert.ok(/res\.json\(\{ invoices: await withCredits\(data \|\| \[\]\) \}\)/.test(api) && /credit_memos: credited\.credit_memos/.test(api) && /router\.get\('\/revenue-receivable'/.test(api));
  const html = read('public/index.html');
  assert.ok(/Credit memos<\/b> \(the issued invoice is unchanged\)/.test(html) && /net \$\{billingMoney\(r\.net_cents \/ 100\)\}/.test(html));
  assert.ok(/CREATE OR REPLACE VIEW v_bedrock_invoice_net WITH \(security_invoker = true\)/.test(MIG));
});

check('migration: scope and event kind extended in place from the live constraint (another migration\'s values are kept)', () => {
  assert.ok(/conname = 'owner_authorizations_scope_check'/.test(MIG) && /substring\(def FROM 'ARRAY\\\[\(\.\*\)\\\]'\)/.test(MIG));
  assert.ok(/conname = 'invoice_events_kind_check'/.test(MIG) && /'credit_memo_issued'/.test(MIG));
  assert.ok(!/journal_entries_source_module_check/.test(MIG), 'no source_module change');
  const c = JSON.parse(read('migrations/checks/614_bedrock_invoice_authorization_and_credit_memos.json'));
  assert.strictEqual(c.migration, '614_bedrock_invoice_authorization_and_credit_memos.sql');
});

(async () => {
  let pass = 0, fail = 0;
  for (const [n, fn] of tests) {
    try { await fn(); pass++; console.log(`  ok  ${n}`); } catch (e) { fail++; console.log(`  FAIL ${n}\n       ${e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n       ') : e}`); }
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
