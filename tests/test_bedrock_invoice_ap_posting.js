// tests/test_bedrock_invoice_ap_posting.js  (Ed 2026-11-29)
// postBedrockInvoiceToAP: the association's AP bill for a Bedrock invoice carries the invoice's
// own date and service period (never the posting day), never posts into a closed month, codes
// activity lines (ARC, certified letters, copies, postage, owner fees) by rate-card role resolved
// by account NAME, fails closed into review when a line or account is missing, and stays
// idempotent. Offline: a fake Supabase client, synthetic data only.
const assert = require('assert');
const path = require('path');

const PFA = require('../lib/billing/post_fee_to_ap');
const LR = require('../lib/ap/line_rules');

const tests = []; const check = (n, fn) => tests.push([n, fn]);

function fakeDb(tables = {}) {
  const writes = [];
  const from = (table) => {
    const st = { filters: [], op: 'select', row: null };
    const rows = () => (tables[table] || []).filter((r) => st.filters.every((f) => f(r)));
    const api = {
      select() { return api; },
      eq(k, v) { st.filters.push((r) => r[k] === v); return api; },
      neq(k, v) { st.filters.push((r) => r[k] !== v); return api; },
      in(k, vs) { st.filters.push((r) => vs.includes(r[k])); return api; },
      ilike(k, pat) { const re = new RegExp('^' + String(pat).replace(/%/g, '.*') + '$', 'i'); st.filters.push((r) => re.test(String(r[k] || ''))); return api; },
      is() { return api; }, not() { return api; }, or() { return api; },
      gte() { return api; }, lte() { return api; }, order() { return api; }, limit() { return api; }, range() { return api; },
      insert(r) { st.op = 'insert'; st.row = r; writes.push({ table, op: 'insert', row: r }); return api; },
      update(r) { st.op = 'update'; st.row = r; writes.push({ table, op: 'update', row: r }); return api; },
      maybeSingle() { return Promise.resolve({ data: rows()[0] || null, error: null }); },
      single() { const r = st.op === 'insert' ? { id: `new-${table}`, ...st.row } : rows()[0]; return Promise.resolve({ data: r || null, error: r ? null : { message: 'not found' } }); },
      then(res, rej) { return Promise.resolve({ data: st.op === 'select' ? rows() : (Array.isArray(st.row) ? st.row.map((x, i) => ({ id: `new-${table}-${i}`, ...x })) : []), error: null }).then(res, rej); },
    };
    return api;
  };
  return { from, rpc: async () => ({ data: null, error: null }), writes };
}

// Synthetic chart in the shape of a converted association (names, not numbers, decide).
const acct = (id, account_number, account_name, account_type = 'expense') => ({ id, community_id: 'c1', account_number, account_name, account_type, is_active: true, is_summary: false });
const CHART = [
  acct('a-mgmt', '6010', 'Management Fees'),
  acct('a-admin', '6020', 'Adminstrative Expenses'),
  acct('a-gna', '6021', 'General and Administrative Expenses'),
  acct('a-notices', '6030', 'Adminstrative Notices'),
  acct('a-copies', '6040', 'Printing & Copying'),
  acct('a-office', '6041', 'Office Supplies'),
  acct('a-postage', '6050', 'Postage'),
  acct('a-meeting', '6060', 'Meeting Expense'),
  acct('a-clear', '2900', 'Accrued Liability', 'liability'),
  acct('a-accrued', '2910', 'Accrued Expenses', 'liability'),
];
const INV = { id: 'inv-1', community_id: 'c1', invoice_number: 'TEST-ACT-1', invoice_type: 'activity', invoice_date: '2026-11-04', service_period_start: '2026-10-01', service_period_end: '2026-10-31', total: 100, status: 'sent' };
const ITEMS = [
  { invoice_id: 'inv-1', sort_order: 10, source: 'owner_charge', category: 'arc_application_fee', description: 'ARC Application Processing Fee', amount: 20 },
  { invoice_id: 'inv-1', sort_order: 20, source: 'owner_charge', category: 'deed_restriction_certified_demand_letter', description: 'Certified Letter (violation)', amount: 30 },
  { invoice_id: 'inv-1', sort_order: 30, source: 'reimbursable', category: 'color_copies', description: 'Color copies', amount: 10 },
  { invoice_id: 'inv-1', sort_order: 40, source: 'reimbursable', category: 'postage_drv_notices', description: 'Postage - DRV notices', amount: 25 },
  { invoice_id: 'inv-1', sort_order: 50, source: 'reimbursable', category: 'nsf_charge', description: 'Insufficient Check Charge', amount: 15 },
];
const world = (over = {}) => ({
  invoices: [{ ...INV, ...(over.invoice || {}) }],
  communities: [{ id: 'c1', name: 'Test HOA', books_of_record: 'trusted', acc_fee_payer: 'community', certified_fee_autopost: true, ...(over.community || {}) }],
  vendors: [{ id: 'v-bedrock', name: 'Bedrock Association Management, LLC', management_company_id: require('../lib/company').BEDROCK_MGMT_CO_ID }],
  ap_invoices: over.ap_invoices || [],
  invoice_line_items: over.items || ITEMS,
  chart_of_accounts: over.chart || CHART,
  vendor_line_rules: over.rules || [],
});
function run(over = {}, closedThrough = null) {
  const calls = [];
  const db = fakeDb(world(over));
  const deps = { closedThroughDate: async () => closedThrough, createInvoice: async (o) => { calls.push(o); return { invoice: { id: 'ap-new' } }; } };
  return PFA.postBedrockInvoiceToAP(db, { invoiceId: 'inv-1', approvedBy: 'owner@example.com', via: 'owner_authorization' }, deps).then((r) => ({ r, calls, db }));
}
const byDesc = (lines) => Object.fromEntries(lines.map((l) => [l.description.split(' — ')[0], l]));

// ---------------------------------------------------------------- dates
check('date: the bill carries the Bedrock invoice date, never the posting day', async () => {
  const { r, calls } = await run();
  assert.ok(r.posted, JSON.stringify(r));
  assert.strictEqual(calls[0].invoice_date, '2026-11-04');
  assert.strictEqual(calls[0].posting_date, '2026-11-04');
  assert.notStrictEqual(calls[0].invoice_date, new Date().toISOString().slice(0, 10));
});

check('date: an invoice with no date uses its service period end', async () => {
  const { calls } = await run({ invoice: { invoice_date: null } });
  assert.strictEqual(calls[0].invoice_date, '2026-10-31');
  assert.deepStrictEqual(PFA.billDates({ invoice_date: null, service_period_end: null }), { error: 'no_invoice_date' });
});

check('closed period: an invoice dated in a closed month posts on the first open day; the bill keeps its own date', async () => {
  const { r, calls } = await run({}, '2026-11-30');
  assert.strictEqual(calls[0].invoice_date, '2026-11-04');
  assert.strictEqual(calls[0].posting_date, '2026-12-01');
  assert.ok(/closed through 2026-11-30/.test(calls[0].notes) && r.posting_date === '2026-12-01');
  // books closed only through the prior month: posts on its own date (the cutoff review handles the service month)
  const open = await run({}, '2026-09-30');
  assert.strictEqual(open.calls[0].posting_date, '2026-11-04');
});

check('service period: copied onto the bill for the cutoff review', async () => {
  const { r, calls } = await run();
  assert.strictEqual(calls[0].service_period_start, '2026-10-01');
  assert.strictEqual(calls[0].service_period_end, '2026-10-31');
  assert.ok(r.service_period_start === '2026-10-01' && r.service_period_end === '2026-10-31');
});

// ---------------------------------------------------------------- coding
check('line coding: ARC to administrative expenses, certified (owner-charged) and NSF to the clearing liability, copies to printing, postage to postage', async () => {
  const { r, calls } = await run();
  const L = byDesc(calls[0].lines);
  assert.strictEqual(L['ARC Application Processing Fee'].gl_account_id, 'a-admin');
  assert.strictEqual(L['Certified Letter (violation)'].gl_account_id, 'a-clear');
  assert.strictEqual(L['Color copies'].gl_account_id, 'a-copies');
  assert.strictEqual(L['Postage - DRV notices'].gl_account_id, 'a-postage');
  assert.strictEqual(L['Insufficient Check Charge'].gl_account_id, 'a-clear');
  assert.ok(!calls[0].lines.some((l) => l.gl_account_id === 'a-mgmt'), 'no activity line falls back to management fees');
  assert.strictEqual(calls[0].lines.reduce((t, l) => t + l.amount_cents, 0), 10000);
  assert.ok(!r.needs_review && !calls[0].needs_review);
});

check('line coding follows the community: owner-paid ARC to clearing; association-paid certified letters to administrative notices', async () => {
  const { calls } = await run({ community: { acc_fee_payer: 'homeowner', certified_fee_autopost: false } });
  const L = byDesc(calls[0].lines);
  assert.strictEqual(L['ARC Application Processing Fee'].gl_account_id, 'a-clear');
  assert.strictEqual(L['Certified Letter (violation)'].gl_account_id, 'a-notices');
});

check('line coding falls back by name: no printing account -> office supplies; an ACC review account when there is no administrative expenses account', async () => {
  const chart = CHART.filter((a) => !['a-copies', 'a-admin'].includes(a.id)).concat([acct('a-acc', '6070', 'ACC Review Fee')]);
  const { calls } = await run({ chart });
  const L = byDesc(calls[0].lines);
  assert.strictEqual(L['Color copies'].gl_account_id, 'a-office');
  assert.strictEqual(L['ARC Application Processing Fee'].gl_account_id, 'a-acc');
});

check('a contract line rule still wins over the built-in role', async () => {
  const rules = [{ id: 'r1', community_id: 'c1', vendor_id: 'v-bedrock', is_active: true, pattern: 'postage', gl_account_id: 'a-meeting' }];
  const { calls } = await run({ rules });
  assert.strictEqual(byDesc(calls[0].lines)['Postage - DRV notices'].gl_account_id, 'a-meeting');
});

check('fixed management-fee lines still go to the management fee account', async () => {
  const items = [{ invoice_id: 'inv-1', sort_order: 10, source: 'contract_fixed', category: null, description: 'Monthly Management Fee', amount: 100 }];
  const FC = require('../lib/billing/fee_commencement');
  const saved = [FC.forCommunity, FC.feesForPeriod];
  FC.forCommunity = async () => ({}); FC.feesForPeriod = () => ({ allowed: true });
  try {
    const { r, calls } = await run({ invoice: { invoice_type: 'fixed' }, items });
    assert.ok(r.posted && calls[0].lines.length === 1 && calls[0].lines[0].gl_account_id === 'a-mgmt', JSON.stringify(calls[0] && calls[0].lines));
    // a contract_fixed line on an activity invoice also codes to management fees
    const mixed = await run({ items: [...ITEMS.slice(0, 4), { invoice_id: 'inv-1', sort_order: 60, source: 'contract_fixed', category: null, description: 'Monthly Management Fee', amount: 15 }] });
    assert.strictEqual(byDesc(mixed.calls[0].lines)['Monthly Management Fee'].gl_account_id, 'a-mgmt');
  } finally { [FC.forCommunity, FC.feesForPeriod] = saved; }
});

// ---------------------------------------------------------------- fail closed
check('fail closed: a missing account holds that line for review (no account, no management-fee fallback)', async () => {
  const { r, calls } = await run({ chart: CHART.filter((a) => a.id !== 'a-postage') });
  const p = byDesc(calls[0].lines)['Postage - DRV notices'];
  assert.strictEqual(p.gl_account_id, null);
  assert.ok(/no postage account/.test(p.review_reason), p.review_reason);
  assert.ok(calls[0].needs_review === true && r.needs_review && /needs review/.test(r.coded));
  assert.ok(/Held for review/.test(calls[0].notes));
});

check('fail closed: an uncategorized line, two matching accounts, or lines not adding to the total go to review', async () => {
  const odd = await run({ items: [...ITEMS.slice(0, 4), { invoice_id: 'inv-1', sort_order: 60, source: 'adhoc', category: 'event_staffing', description: 'Staffing a community event', amount: 15 }] });
  assert.ok(byDesc(odd.calls[0].lines)['Staffing a community event'].review_reason && odd.calls[0].needs_review);
  const two = await run({ chart: CHART.concat([acct('a-postage2', '6051', 'Postage & Delivery')]) });
  assert.ok(/2 expense accounts match the postage role/.test(byDesc(two.calls[0].lines)['Postage - DRV notices'].review_reason));
  const off = await run({ invoice: { total: 999 } });
  assert.ok(off.calls[0].lines.length === 1 && off.calls[0].lines[0].gl_account_id === null && /do not add/.test(off.calls[0].lines[0].review_reason) && off.calls[0].needs_review);
  const none = await run({ items: [] });
  assert.ok(none.calls[0].lines.length === 1 && none.calls[0].lines[0].gl_account_id === null && none.calls[0].needs_review);
});

check('fail closed in the AP engine: a line held for review is never auto-coded from history and the accrual does not post', async () => {
  const sbPath = require.resolve('@supabase/supabase-js'); const enPath = require.resolve('../lib/accounting/ap_engine'); const poPath = require.resolve('../lib/accounting/posting');
  const saved = [require.cache[sbPath], require.cache[enPath], require.cache[poPath]];
  const db = fakeDb({ communities: [{ id: 'c1', name: 'Test HOA', books_of_record: 'trusted', financials_enabled: true }], chart_of_accounts: [acct('a-ap', '20100', 'Accounts Payable', 'liability'), ...CHART] });
  const jes = [];
  require.cache[sbPath] = { id: sbPath, filename: sbPath, loaded: true, exports: { createClient: () => db } };
  require.cache[poPath] = { id: poPath, filename: poPath, loaded: true, exports: { postJournalEntry: async (o) => { jes.push(o); return { entry: { id: 'je-1' } }; }, controlAccounts: async () => null, closedThroughDate: async () => null } };
  delete require.cache[enPath];
  try {
    const E = require('../lib/accounting/ap_engine');
    const OW = require('../lib/accounting/ownership'); const savedOw = OW.assertFinancialsEnabled; OW.assertFinancialsEnabled = async () => ({ enabled: true });
    const GC = require('../lib/accounting/gl_classifier'); const savedGc = GC.suggestClassification; let classified = 0; GC.suggestClassification = async () => { classified++; return { account_id: 'a-mgmt', confidence: 'high' }; };
    try {
      const out = await E.createInvoice({ community_id: 'c1', vendor_id: 'v-bedrock', vendor_invoice_number: 'TEST-ACT-1', invoice_date: '2026-11-04', posting_date: '2026-12-01', service_period_start: '2026-10-01', service_period_end: '2026-10-31',
        subtotal_cents: 1000, total_cents: 1000, needs_review: true, lines: [{ description: 'Postage', amount_cents: 1000, gl_account_id: null, review_reason: 'no postage account' }] });
      assert.strictEqual(classified, 0, 'the held line was not auto-coded');
      assert.strictEqual(jes.length, 0, 'no accrual posted while a line is uncoded');
      assert.strictEqual(out.auto_coded, false);
      const row = db.writes.find((w) => w.table === 'ap_invoices' && w.op === 'insert').row;
      assert.ok(row.needs_review === true && row.invoice_date === '2026-11-04' && row.service_period_start === '2026-10-01' && row.service_period_end === '2026-10-31' && !row.posting_journal_entry_id, JSON.stringify(row));
      // coded lines post on posting_date, not the invoice date
      await E.createInvoice({ community_id: 'c1', vendor_id: 'v-bedrock', vendor_invoice_number: 'TEST-ACT-2', invoice_date: '2026-11-04', posting_date: '2026-12-01', subtotal_cents: 1000, total_cents: 1000, lines: [{ description: 'Postage', amount_cents: 1000, gl_account_id: 'a-postage' }] });
      assert.strictEqual(jes.length, 1); assert.strictEqual(jes[0].posting_date, '2026-12-01');
      await assert.rejects(E.createInvoice({ community_id: 'c1', vendor_id: 'v-bedrock', vendor_invoice_number: 'TEST-ACT-3', invoice_date: '2026-11-04', posting_date: '2026-10-01', total_cents: 1000, lines: [{ description: 'x', amount_cents: 1000, gl_account_id: 'a-postage' }] }), /posting_date_must_be_on_or_after_invoice_date/);
    } finally { OW.assertFinancialsEnabled = savedOw; GC.suggestClassification = savedGc; }
  } finally {
    for (const [p, s] of [[sbPath, saved[0]], [enPath, saved[1]], [poPath, saved[2]]]) { if (s) require.cache[p] = s; else delete require.cache[p]; }
  }
});

// ---------------------------------------------------------------- idempotency
check('idempotency: an invoice already in the payables is a no-op; nothing is created or written', async () => {
  const { r, calls, db } = await run({ ap_invoices: [{ id: 'ap-0', community_id: 'c1', vendor_id: 'v-bedrock', vendor_invoice_number: 'TEST-ACT-1' }] });
  assert.ok(r.skipped && r.reason === 'already_posted' && r.ap_invoice_id === 'ap-0', JSON.stringify(r));
  assert.strictEqual(calls.length, 0); assert.strictEqual(db.writes.length, 0);
  // a unique-constraint race is still reported as already posted
  const db2 = fakeDb(world());
  const race = await PFA.postBedrockInvoiceToAP(db2, { invoiceId: 'inv-1' }, { closedThroughDate: async () => null, createInvoice: async () => { throw new Error('duplicate key value violates unique constraint'); } });
  assert.ok(race.skipped && race.reason === 'already_posted_race');
});

// ---------------------------------------------------------------- pure role table
check('roles: rate-card categories and descriptions map to roles; unknown lines map to none', () => {
  const role = (category, description) => LR.activityRoleForLine({ category, description });
  assert.strictEqual(role('arc_application_fee', ''), 'acc_review');
  assert.strictEqual(role('assessment_certified_demand', ''), 'certified_letter');
  assert.strictEqual(role('payment_plan_fee', ''), 'owner_fee');
  assert.strictEqual(role(null, 'Insufficient Check Charge'), 'owner_fee');
  assert.strictEqual(role('postage', ''), 'postage');
  assert.strictEqual(role('color_copies', ''), 'copies');
  assert.strictEqual(role('electronic_voting', ''), 'electronic_voting');
  assert.strictEqual(role('annual_statement_mailing', ''), 'notice_mailing');
  assert.strictEqual(role('event_staffing', 'Staffing a community event'), null);
  // "General and Administrative Expenses" is not the administrative expenses account
  assert.strictEqual(LR.resolveRoleAccount(CHART.filter((a) => a.id !== 'a-admin'), 'acc_review').missing !== undefined, true);
});

(async () => {
  let pass = 0; let fail = 0;
  for (const [n, fn] of tests) {
    try { await fn(); pass++; console.log(`  ok  ${n}`); } catch (e) { fail++; console.log(`  FAIL ${n}\n       ${e.stack || e.message}`); }
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
