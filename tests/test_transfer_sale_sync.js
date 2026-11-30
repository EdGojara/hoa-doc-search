// tests/test_transfer_sale_sync.js  (Ed 2026-11-30)
//
// THE SCARS.
//  1. Home Sales showed "Could not load builder assessment coverage: sign_in_required": the page sent
//     no sign-in, and the coverage route was the only one in its router that checked one. The sales
//     queue, proration queue and history answered to the shared gate cookie alone, which names nobody.
//  2. Closings approved in Ownership Review or the owner transfer package (lots without a filed packet)
//     changed ownership but never got a home_sales row, so they were missing from "Sales & resale
//     requests" (a builder closing on 10/28 among them).
//
// Live route checks run the real routers against an in-memory Supabase stub (no network, no database).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
process.env.SUPABASE_URL = 'http://localhost:1'; process.env.SUPABASE_KEY = 'test-key';
const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

// ── in-memory Supabase stub ────────────────────────────────────────────────
const TOKENS = { 'staff-token': 'u-staff', 'admin-token': 'u-admin', 'inactive-token': 'u-gone' };
let DB; let seq = 0; let HOOK = {};
const CID = 'cm-active'; const DEMO = 'cm-demo'; const EAGLE = 'cm-eagle';
function resetDb() {
  HOOK = {};
  DB = {
    user_profiles: [
      { id: 'u-staff', role: 'staff', is_active: true, full_name: 'Staff One', email: 'staff@bedrocktx.com' },
      { id: 'u-admin', role: 'admin', is_active: true, full_name: 'Owner', email: 'owner@bedrocktx.com' },
      { id: 'u-gone', role: 'staff', is_active: false, full_name: 'Former', email: 'gone@bedrocktx.com' },
    ],
    communities: [
      { id: CID, name: 'Active Community', slug: 'active', is_demo: false, management_company_id: 'mc-1', management_status: 'active', gl_cutover_date: '2026-08-01' },
      { id: DEMO, name: 'Demo Estates', slug: 'demo-estates', is_demo: true, management_company_id: 'mc-1', management_status: 'active', gl_cutover_date: '2026-08-01' },
      { id: EAGLE, name: 'Eaglewood', slug: 'eaglewood', is_demo: false, management_company_id: 'mc-1', management_status: 'archived', gl_cutover_date: '2026-07-01' },
    ],
    ownership_change_proposals: [],
    property_ownerships: [
      { tenure_id: 't-seller-1', contact_id: 'c-builder', is_primary: true, contacts: { full_name: 'Builder LLC' } },
      { tenure_id: 't-buyer-1', contact_id: 'c-buyer-1', is_primary: true, contacts: { full_name: 'Buyer One' } },
      { tenure_id: 't-seller-2', contact_id: 'c-builder', is_primary: true, contacts: { full_name: 'Builder LLC' } },
      { tenure_id: 't-buyer-2', contact_id: 'c-buyer-2', is_primary: true, contacts: { full_name: 'Buyer Two' } },
    ],
    home_sales: [],
    library_documents: [],
  };
}
function proposal(over) {
  return { id: 'p-' + (++seq), community_id: CID, property_id: 'lot-1', status: 'approved', source: 'manual_entry', effective_start_date: '2026-10-28',
    reviewed_at: '2026-11-27T19:31:29Z', current_owner_name: 'Builder LLC', proposed_owner_name: 'Buyer One', proposed_owner_email: null,
    proposed_mailing_address: '1 Test Lane', home_sale_id: null, seller_tenure_id: 't-seller-1', buyer_tenure_id: 't-buyer-1', ...over };
}
function from(table) {
  const st = { op: 'select', filters: [], payload: null };
  const match = () => (DB[table] = DB[table] || []).filter((r) => st.filters.every((f) => f(r)));
  async function exec() {
    if (st.op === 'insert') {
      const rows = (Array.isArray(st.payload) ? st.payload : [st.payload]).map((p) => ({ id: table + '-' + (++seq), created_at: new Date().toISOString(), ...p }));
      DB[table].push(...rows);
      if (HOOK.afterInsert && table === 'home_sales') HOOK.afterInsert(rows[0]);
      return { data: rows, error: null };
    }
    if (st.op === 'update') { const rows = match(); rows.forEach((r) => Object.assign(r, st.payload)); return { data: rows, error: null }; }
    if (st.op === 'delete') { const rows = match(); DB[table] = DB[table].filter((r) => !rows.includes(r)); return { data: rows, error: null }; }
    return { data: match(), error: null };
  }
  const one = () => exec().then(({ data, error }) => ({ data: Array.isArray(data) ? (data[0] || null) : data, error }));
  const val = (r, c) => (r[c] === undefined ? null : r[c]);
  const q = {
    select() { return q; },
    insert(p) { st.op = 'insert'; st.payload = p; return q; },
    update(p) { st.op = 'update'; st.payload = p; return q; },
    delete() { st.op = 'delete'; return q; },
    eq(c, v) { st.filters.push((r) => val(r, c) === v); return q; },
    neq(c, v) { st.filters.push((r) => val(r, c) !== v); return q; },
    is(c, v) { st.filters.push((r) => val(r, c) === v); return q; },
    in(c, vs) { st.filters.push((r) => vs.includes(val(r, c))); return q; },
    gte() { return q; }, or() { return q; }, order() { return q; }, limit() { return q; }, ilike() { return q; }, like() { return q; },
    maybeSingle: one, single: one,
    then(res, rej) { return exec().then(res, rej); },
  };
  return q;
}
async function rpc(name, p) {
  if (name !== 'approve_ownership_proposal') return { data: null, error: { message: 'unknown function' } };
  const pr = DB.ownership_change_proposals.find((x) => x.id === p.p_proposal_id);
  if (!pr || pr.status !== 'pending') return { data: null, error: { message: 'proposal is not pending', code: 'P0001' } };
  Object.assign(pr, { status: 'approved', effective_start_date: p.p_settlement_date, reviewed_at: new Date().toISOString(), home_sale_id: p.p_home_sale_id || pr.home_sale_id || null });
  return { data: { ok: true, proposal_id: pr.id, home_sale_id: pr.home_sale_id, seller_balance_cents: 0 }, error: null };
}
const stub = (rel, exports) => { const p = require.resolve(rel); require.cache[p] = { id: p, filename: p, loaded: true, exports }; };
stub('@supabase/supabase-js', { createClient: () => ({
  auth: { getUser: async (t) => (TOKENS[t] ? { data: { user: { id: TOKENS[t], email: t === 'admin-token' ? 'owner@bedrocktx.com' : 'x@bedrocktx.com' } }, error: null } : { data: { user: null }, error: { message: 'invalid' } }) },
  from, rpc,
  storage: { from: () => ({ upload: async () => ({ error: null }), createSignedUrl: async () => ({ data: { signedUrl: 'https://signed.example/x' }, error: null }) }) },
}) });
// The proration engines are not under test here: answer like an empty community.
stub(path.join(ROOT, 'lib/accounting/transfer_proration'), {
  listTransferQueue: async () => [], gateTransferProration: async () => ({ proceed: true }), afterTransfer: async () => null,
  postStagedProration: async () => ({ status: 'posted' }),
});
stub(path.join(ROOT, 'lib/accounting/builder_accrual'), { status: async () => ({ applies: false }), preview: async () => ({}), activate: async () => ({}), run: async () => ({}), resolveReconcilingItem: async () => ({}) });
stub(path.join(ROOT, 'lib/onboarding/resume'), { resumeAfter: () => {} });

const express = require('express');
const SALE = require('../lib/home_sales/closing_sale');
const BACKFILL = require('../scripts/backfill_transfer_sales');
const app = express();
app.use('/api/assessment-proration', require('../api/assessment_proration'));
app.use('/api/home-sales', require('../api/home_sales'));
app.use('/api/ownership-proposals', require('../api/ownership_proposals').router);

let passed = 0; let failed = 0;
const check = async (name, fn) => {
  try { resetDb(); await fn(); passed++; console.log('  ✓', name); } catch (e) { failed++; console.error('  ✗', name, '\n     ', e.stack || e.message); }
};

(async () => {
  console.log('transfer_sale_sync:');
  const srv = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${srv.address().port}`;
  const call = async (method, p, { token, body } = {}) => {
    const headers = { Cookie: 'bedrock_gate=shared-staff-cookie' };
    if (token) headers.Authorization = 'Bearer ' + token;
    if (body) headers['Content-Type'] = 'application/json';
    const r = await fetch(base + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
    let j = null; try { j = await r.json(); } catch (_) { j = null; }
    return { status: r.status, body: j };
  };

  // ── 1. Authentication ────────────────────────────────────────────────────
  const READS = [
    '/api/assessment-proration/transfer/queue?community_id=' + CID,
    '/api/assessment-proration/builder-coverage?community_id=' + CID,
    '/api/assessment-proration/history?community_id=' + CID,
    '/api/assessment-proration/rates?community_id=' + CID,
    '/api/home-sales?community_id=' + CID,
    '/api/home-sales/closing-packets?community_id=' + CID,
  ];
  await check('no sign-in (shared cookie only): sign_in_required on the queue, coverage, history, rates and the sales list', async () => {
    for (const p of READS) {
      const r = await call('GET', p);
      assert.strictEqual(r.status, 403, p + ' -> ' + r.status);
      assert.strictEqual(r.body.error, 'sign_in_required', p);
    }
    for (const [m, p] of [['POST', '/api/home-sales/record-closing'], ['POST', '/api/assessment-proration/transfer/x/post'], ['PUT', '/api/assessment-proration/rates']]) {
      const r = await call(m, p, { body: {} });
      assert.strictEqual(r.body && r.body.error, 'sign_in_required', m + ' ' + p);
    }
  });
  await check('an inactive account is refused like no sign-in', async () => {
    const r = await call('GET', READS[0], { token: 'inactive-token' });
    assert.strictEqual(r.body.error, 'sign_in_required');
  });
  await check('a signed-in staffer (any role) gets 200 on the queue, coverage and the sales list', async () => {
    for (const p of [READS[0], READS[1], READS[4]]) {
      const r = await call('GET', p, { token: 'staff-token' });
      assert.strictEqual(r.status, 200, p + ' -> ' + r.status + ' ' + JSON.stringify(r.body));
    }
  });
  await check('admin routes unchanged: a staffer still gets admin_only, the owner gets past the gate', async () => {
    const s = await call('POST', '/api/assessment-proration/builder-accrual/activate', { token: 'staff-token', body: { community_id: CID } });
    assert.strictEqual(s.status, 403); assert.strictEqual(s.body.error, 'admin_only');
    const a = await call('POST', '/api/assessment-proration/builder-accrual/activate', { token: 'admin-token', body: { community_id: CID } });
    assert.notStrictEqual(a.body && a.body.error, 'admin_only'); assert.notStrictEqual(a.body && a.body.error, 'sign_in_required');
  });
  await check('STATIC: Home Sales sends every API call with the sign-in; the shared proration script does too', async () => {
    const hs = read('public/home_sales.html');
    assert.ok(hs.includes('<script src="/staff-fetch.js"></script>'), 'home_sales loads staff-fetch.js');
    const bare = hs.match(/(?<![\w.])fetch\((['`])\/api/g) || [];
    assert.deepStrictEqual(bare, [], 'no bare fetch() to /api on Home Sales');
    const tp = read('public/transfer-proration.js');
    assert.ok(!/(?<![\w.(|])fetch\((['`])\/api/.test(tp.replace(/\(window\.staffFetch \|\| fetch\)\(/g, '')), 'transfer-proration.js uses staffFetch');
    assert.ok(read('public/ownership-proposals-review.html').includes('<script src="/staff-fetch.js"></script>'), 'Ownership Review loads staff-fetch.js for the proration post');
    assert.ok(/\/api\/home-sales\/properties\/search[^\n]*chkAuthHeader/.test(read('public/accounting.html')), 'accounting property search sends the sign-in');
  });
  await check('STATIC: both routers gate every route with requireStaff', async () => {
    for (const f of ['api/assessment_proration.js', 'api/home_sales.js']) {
      const s = read(f);
      const gate = s.indexOf('router.use(async (req, res, next) => {\n  const u = await requireStaff(req, res)');
      const firstRoute = s.search(/router\.(get|post|put|patch|delete)\(/);
      assert.ok(gate > 0 && gate < firstRoute, f + ': requireStaff gate before the first route');
    }
  });

  // ── 2. Recording a closing creates exactly one sale row ──────────────────
  await check('approving a transfer in Ownership Review creates exactly one closed sale row, money NULL and flagged', async () => {
    const p = proposal({ status: 'pending', reviewed_at: null }); DB.ownership_change_proposals.push(p);
    const r = await call('POST', `/api/ownership-proposals/${p.id}/approve`, { body: { reviewed_by: 'staff', settlement_date: '2026-10-28' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.home_sale.action, 'created');
    const rows = DB.home_sales.filter((s) => s.ownership_proposal_id === p.id);
    assert.strictEqual(rows.length, 1);
    const s = rows[0];
    assert.strictEqual(s.status, 'closed'); assert.strictEqual(s.closing_date, '2026-10-28');
    assert.strictEqual(s.seller_name, 'Builder LLC'); assert.strictEqual(s.buyer_name, 'Buyer One'); assert.strictEqual(s.buyer_contact_id, 'c-buyer-1');
    for (const k of ['balance_cents', 'seller_final_balance_cents', 'transfer_fee_cents', 'management_transfer_fee_cents']) assert.strictEqual(s[k], null, k + ' must stay NULL, never 0');
    assert.ok(s.notes.startsWith(SALE.NEEDS_REVIEW_PREFIX) && /seller final balance/.test(s.notes) && /closing document/.test(s.notes));
    assert.strictEqual(DB.ownership_change_proposals[0].home_sale_id, s.id, 'the transfer names its sale');
  });
  await check('repeating it updates instead of duplicating (and fills only blanks, never money)', async () => {
    const p = proposal(); DB.ownership_change_proposals.push(p);
    const a = await SALE.ensureSaleForTransfer({ from }, { proposalId: p.id });
    assert.strictEqual(a.action, 'created');
    const b = await SALE.ensureSaleForTransfer({ from }, { proposalId: p.id });
    assert.strictEqual(b.action, 'already'); assert.strictEqual(b.sale_id, a.sale_id);
    DB.home_sales[0].buyer_name = null; DB.home_sales[0].seller_final_balance_cents = null;
    const c = await SALE.ensureSaleForTransfer({ from }, { proposalId: p.id });
    assert.strictEqual(c.action, 'updated'); assert.deepStrictEqual(Object.keys(c.patch), ['buyer_name']);
    assert.strictEqual(DB.home_sales.length, 1); assert.strictEqual(DB.home_sales[0].seller_final_balance_cents, null);
  });
  await check('a closing already recorded with its sale (record-closing) is left alone', async () => {
    const p = proposal({ home_sale_id: 'hs-existing' }); DB.ownership_change_proposals.push(p);
    DB.home_sales.push({ id: 'hs-existing', property_id: 'lot-1', status: 'closed', closing_date: '2026-10-28', ownership_proposal_id: p.id, buyer_name: 'Buyer One', buyer_contact_id: 'c-buyer-1', seller_name: 'Builder LLC', seller_contact_id: 'c-builder', ownership_updated_at: 'x', buyer_mailing_address: '1 Test Lane', seller_final_balance_cents: 0 });
    const r = await SALE.ensureSaleForTransfer({ from }, { proposalId: p.id });
    assert.strictEqual(r.action, 'already'); assert.strictEqual(DB.home_sales.length, 1); assert.strictEqual(DB.home_sales[0].seller_final_balance_cents, 0);
  });
  await check('an open resale request for the lot is closed and linked, not duplicated', async () => {
    const p = proposal(); DB.ownership_change_proposals.push(p);
    DB.home_sales.push({ id: 'hs-req', property_id: 'lot-1', status: 'disclosed', request_received_at: '2026-10-01', ownership_proposal_id: null, balance_cents: 12345, seller_name: 'Builder LLC' });
    const r = await SALE.ensureSaleForTransfer({ from }, { proposalId: p.id });
    assert.strictEqual(r.action, 'updated'); assert.strictEqual(DB.home_sales.length, 1);
    assert.strictEqual(DB.home_sales[0].status, 'closed'); assert.strictEqual(DB.home_sales[0].ownership_proposal_id, p.id); assert.strictEqual(DB.home_sales[0].balance_cents, 12345);
    assert.strictEqual(DB.ownership_change_proposals[0].home_sale_id, 'hs-req');
  });
  await check('a concurrent run that links first wins; the losing insert is removed (one row per transfer)', async () => {
    const p = proposal(); DB.ownership_change_proposals.push(p);
    HOOK.afterInsert = () => { HOOK.afterInsert = null; DB.home_sales.push({ id: 'hs-other', property_id: 'lot-1', status: 'closed', ownership_proposal_id: null }); p.home_sale_id = 'hs-other'; };
    const r = await SALE.ensureSaleForTransfer({ from }, { proposalId: p.id });
    assert.strictEqual(r.action, 'already'); assert.strictEqual(r.sale_id, 'hs-other');
    assert.deepStrictEqual(DB.home_sales.map((s) => s.id), ['hs-other']);
  });
  await check('a filed packet for the lot and date is linked; its management-fee check is the only money taken', async () => {
    const p = proposal(); DB.ownership_change_proposals.push(p);
    DB.library_documents.push({ id: 'doc-1', community_id: CID, category: 'scanned_mail', uploaded_at: '2026-11-20T10:00:00Z',
      extraction_notes: JSON.stringify({ kind: 'closing_packet', property_id: 'lot-1', closing_date: '2026-10-28', checks: [{ classification: 'BEDROCK_FEE', amount_cents: 25000 }, { classification: 'ASSOCIATION_PAYMENT', amount_cents: 99900 }] }) });
    const r = await SALE.ensureSaleForTransfer({ from }, { proposalId: p.id });
    assert.strictEqual(r.action, 'created');
    const s = DB.home_sales[0];
    assert.strictEqual(s.source_document_id, 'doc-1'); assert.strictEqual(s.management_transfer_fee_cents, 25000);
    assert.strictEqual(s.transfer_fee_cents, null, 'association fee stays in Check Receipts, never guessed');
    assert.ok(!/closing document/.test(s.notes) && /association transfer fee/.test(s.notes));
  });
  await check('a pending or rejected transfer gets no sale row', async () => {
    const p = proposal({ status: 'pending' }); DB.ownership_change_proposals.push(p);
    const r = await SALE.ensureSaleForTransfer({ from }, { proposalId: p.id });
    assert.strictEqual(r.action, 'skipped'); assert.strictEqual(DB.home_sales.length, 0);
  });
  await check('STATIC: the owner transfer package records a sale for lots without a packet', async () => {
    const s = read('lib/home_sales/transfer_package.js');
    const rpcAt = s.indexOf("supabase.rpc('approve_ownership_proposal'"); const ens = s.indexOf('SALE.ensureSaleForTransfer', rpcAt);
    assert.ok(rpcAt > 0 && ens > rpcAt, 'ensureSaleForTransfer after the transfer');
  });

  // ── 3. Backfill idempotency + reconciliation ─────────────────────────────
  await check('backfill: dry run writes nothing; apply creates one per missing transfer; rerun creates 0; demo and Eaglewood untouched', async () => {
    DB.ownership_change_proposals.push(proposal({ property_id: 'lot-1' }));
    DB.ownership_change_proposals.push(proposal({ property_id: 'lot-2', effective_start_date: '2026-09-29', seller_tenure_id: 't-seller-2', buyer_tenure_id: 't-buyer-2', proposed_owner_name: 'Buyer Two' }));
    DB.ownership_change_proposals.push(proposal({ property_id: 'lot-3', community_id: DEMO }));
    DB.ownership_change_proposals.push(proposal({ property_id: 'lot-4', community_id: EAGLE }));
    DB.ownership_change_proposals.push(proposal({ property_id: 'lot-5', reviewed_at: '2026-07-15T00:00:00Z' })); // before the cutover
    const dry = await BACKFILL.run({ from }, { dryRun: true });
    assert.strictEqual(dry.missing_before, 2); assert.strictEqual(DB.home_sales.length, 0);
    assert.deepStrictEqual(dry.per_community, { 'Active Community': { would_create: 2 } });
    const ap = await BACKFILL.run({ from }, { dryRun: false });
    assert.deepStrictEqual(ap.per_community, { 'Active Community': { created: 2 } });
    assert.ok(ap.reconciliation_after.ok); assert.strictEqual(DB.home_sales.length, 2);
    const again = await BACKFILL.run({ from }, { dryRun: false });
    assert.strictEqual(again.missing_before, 0); assert.deepStrictEqual(again.per_community, {}); assert.strictEqual(DB.home_sales.length, 2);
    assert.ok(DB.home_sales.every((s) => s.community_id === CID && s.seller_final_balance_cents === null && s.transfer_fee_cents === null));
  });
  await check('reconciliation: flags a transfer with no sale row and one with two', async () => {
    const a = proposal({ property_id: 'lot-1' }); const b = proposal({ property_id: 'lot-2' });
    DB.ownership_change_proposals.push(a, b);
    DB.home_sales.push({ id: 'x1', ownership_proposal_id: b.id }, { id: 'x2', ownership_proposal_id: b.id });
    const r = await SALE.reconcileTransfersToSales({ from });
    assert.strictEqual(r.ok, false); assert.strictEqual(r.missing.length, 1); assert.strictEqual(r.duplicates.length, 1);
    const d = await SALE.ensureSaleForTransfer({ from }, { proposalId: b.id });
    assert.strictEqual(d.action, 'duplicate', 'never a third row on a duplicated transfer');
  });
  await check('PURE: missing-information labels never treat NULL as zero', async () => {
    assert.deepStrictEqual(SALE.missingSaleInfo({ seller_final_balance_cents: 0, transfer_fee_cents: 0, management_transfer_fee_cents: 0, source_document_id: 'd', buyer_contact_id: 'c' }), []);
    assert.strictEqual(SALE.missingSaleInfo({}).length, 5);
  });
  await check('STATIC: Home Sales shows a missing balance or fee as UNKNOWN / needs review, never $0', async () => {
    const hs = read('public/home_sales.html');
    assert.ok(hs.includes("const UNK = 'UNKNOWN / needs review';"));
    assert.ok(/balBadge\(s\.seller_final_balance_cents, 'cleared \$0', '', UNK\)/.test(hs));
    assert.ok(/s\.status==='closed' \? '<span class="badge err">' \+ UNK/.test(hs), 'closed sale with no transfer fee');
  });

  srv.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
