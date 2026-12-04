#!/usr/bin/env node
// tests/test_receipt_accounts_scope.js  (Ed 2026-12-01)
// "Require verified receipt completeness and reconciliation of all accounts that receive or process homeowner
// payments. Do not block interest solely because an unrelated reserve, investment or debit-card account has not
// been reconciled. Do not exclude an account merely because of its classification. Verify whether it receives or
// processes homeowner receipts." Synthetic only: no production data.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const assert = require('assert');
const RA = require('../lib/banking/homeowner_receiving_accounts');
const M = require('../lib/accounting/monthly_runs');

const tests = []; const check = (n, fn) => tests.push([n, fn]);

function fakeDb(tables = {}) {
  const T = JSON.parse(JSON.stringify(tables));
  const from = (table) => {
    const st = { f: [], single: false, range: null, limit: null };
    const get = (r, k) => k.split(/->>|\./).reduce((o, p) => (o == null ? o : o[p]), r);
    const exec = () => {
      if (!(table in T)) return { data: null, error: { message: `relation "${table}" does not exist` } };
      let hit = T[table].filter((r) => st.f.every((fn) => fn(r)));
      if (st.range) hit = hit.slice(st.range[0], st.range[1] + 1);
      if (st.limit != null) hit = hit.slice(0, st.limit);
      return { data: st.single ? hit[0] || null : hit, error: null };
    };
    const q = {
      select() { return q; },
      eq(k, v) { st.f.push((r) => get(r, k) === v); return q; }, neq(k, v) { st.f.push((r) => get(r, k) !== v); return q; },
      in(k, v) { st.f.push((r) => v.includes(get(r, k))); return q; }, is(k, v) { st.f.push((r) => (get(r, k) == null) === (v == null)); return q; },
      gte(k, v) { st.f.push((r) => String(get(r, k)) >= String(v)); return q; }, lte(k, v) { st.f.push((r) => String(get(r, k)) <= String(v)); return q; },
      gt(k, v) { st.f.push((r) => Number(get(r, k)) > Number(v)); return q; }, lt(k, v) { st.f.push((r) => Number(get(r, k)) < Number(v)); return q; },
      not(k, op, v) { st.f.push((r) => !(op === 'is' && (get(r, k) == null) === (v == null))); return q; },
      order() { return q; }, limit(n) { st.limit = n; return q; }, range(a, b) { st.range = [a, b]; return q; },
      single() { st.single = true; return q; }, maybeSingle() { st.single = true; return q; },
      then(res, rej) { return Promise.resolve(exec()).then(res, rej); },
    };
    return q;
  };
  return { from, T, rpc: async () => ({ data: null, error: null }) };
}

const CID = 'c0000000-0000-4000-8000-000000000001';
const acct = (id, type, gl, last4, extra = {}) => ({ id, community_id: CID, account_nickname: id, account_type: type, gl_account_number: gl, account_last4: last4, is_active: true, ...extra });
const OP = acct('operating', 'operating', '1000', '1111');
const RES = acct('reserve', 'reserve', '1200', '2222');
const DEBIT = acct('debit-card', 'operating', '1010', '3333');
const INV = acct('brokerage', 'reserve', '1201', null);

// ---- classify (pure) -------------------------------------------------------------------
check('classify: payment-channel statement credits, GL receipts and register checks each make an account required', () => {
  const r = RA.classify([OP, RES, DEBIT, INV], {
    statementLines: [{ bank_account_id: 'operating', posting_date: '2026-11-03', amount_cents: 12000, description: 'Vantaca - Payout Vantaca - ST-1' }],
    glReceipts: [{ bank_account_id: 'reserve', posting_date: '2026-10-10', count: 2 }],
    registerDeposits: [],
  });
  assert.deepStrictEqual(r.required.map((a) => a.id).sort(), ['operating', 'reserve']);
  assert.ok(/payment-channel/.test(r.required.find((a) => a.id === 'operating').reasons[0]));
  assert.ok(/receipt\(s\) recorded to its cash GL/.test(r.required.find((a) => a.id === 'reserve').reasons[0]), 'a reserve account receiving homeowner money is required (classification never excludes)');
  assert.deepStrictEqual(r.excluded.map((a) => a.id).sort(), ['brokerage', 'debit-card']);
  assert.ok(r.excluded.every((a) => /no evidence it receives or processes homeowner payments/.test(a.why)));
});
check('classify: outflows, interest credits and transfers are not evidence; inactive accounts are excluded as inactive', () => {
  const r = RA.classify([OP, { ...RES, is_active: false }], { statementLines: [
    { bank_account_id: 'operating', posting_date: '2026-11-03', amount_cents: -5000, description: 'PROPAY FEE' },
    { bank_account_id: 'operating', posting_date: '2026-11-03', amount_cents: 300, description: 'INTEREST PAID' },
    { bank_account_id: 'operating', posting_date: '2026-11-03', amount_cents: 100000, description: 'TRANSFER FROM SAVINGS' },
  ] });
  assert.deepStrictEqual(r.required, []);
  assert.strictEqual(r.excluded.find((a) => a.id === 'reserve').why, 'inactive');
});
check('classify: a register check by last 4 shared by two accounts goes to the one whose statement shows the deposit; else both', () => {
  const A = acct('chk', 'operating', '1000', '5961'); const B = acct('sweep', 'operating', '1005', '5961');
  const one = RA.classify([A, B], { statementLines: [{ bank_account_id: 'chk', posting_date: '2026-11-04', amount_cents: 42500, description: 'REMOTE DEPOSIT' }], registerDeposits: [{ account_last4: '5961', deposit_date: '2026-11-03' }] });
  assert.deepStrictEqual(one.required.map((a) => a.id), ['chk']);
  const both = RA.classify([A, B], { registerDeposits: [{ account_last4: '5961', deposit_date: '2026-11-03' }] });
  assert.deepStrictEqual(both.required.map((a) => a.id).sort(), ['chk', 'sweep']);
  assert.ok(/shared with another account/.test(both.required[0].reasons[0]));
});

// ---- the gate --------------------------------------------------------------------------
const base = (extra = {}) => ({
  bank_accounts: [OP, RES, DEBIT],
  bank_statement_imports: [{ id: 'imp-op', bank_account_id: 'operating', status: 'completed', statement_period_start: '2026-11-01', statement_period_end: '2026-11-30' },
    { id: 'imp-res', bank_account_id: 'reserve', status: 'completed', statement_period_start: '2026-11-01', statement_period_end: '2026-11-30' }],
  bank_statement_transactions: [{ id: 't1', bank_statement_import_id: 'imp-op', posting_date: '2026-11-20', amount_cents: 42500, description: 'LOCKBOX DEPOSIT 11/20' }],
  chart_of_accounts: [], homeowner_transactions: [], journal_entry_lines: [], bank_rec_deposits: [], community_account_roles: [],
  community_accounting_automation: [{ community_id: CID, process: 'bank_reconciliation', enabled: true, settings: { bank_account_ids: ['operating', 'reserve', 'debit-card'] } }],
  bank_reconciliations: [], communities: [{ id: CID, gl_cutover_date: '2026-08-01' }], conversion_batches: [], conversion_runs: [],
  ...extra,
});
const rec = (id) => ({ id: `rec-${id}`, community_id: CID, bank_account_id: id, period_end: '2026-11-30', status: 'in_progress', difference_cents: 0 });
const S = { rate_bps: 1000, grace_days: 30 };
const gate = (d) => M.paymentHistoryGate(d, { community_id: CID, run_date: '2026-12-01', latest_receipt_date: '2026-11-29', settings: S });
// Ed 2026-12-03 (post, reverse later): receipt-evidence findings are recorded on the run, not holds.
const codes = (g) => g.map((x) => `${x.code}:${x.post_then_reverse ? 'recorded' : x.severity}`);

check('gate: an unreconciled reserve or debit-card account with no homeowner receipts no longer blocks; the receiving account reconciled = clear', async () => {
  const g = await gate(fakeDb(base({ bank_reconciliations: [rec('operating')] })));
  assert.deepStrictEqual(g.filter((x) => x.severity === 'blocking'), [], JSON.stringify(g));
  const sc = g.find((x) => x.code === 'receipt_accounts_scope');
  assert.deepStrictEqual(sc.required.map((a) => a.id), ['operating']);
  assert.deepStrictEqual(sc.excluded.map((a) => a.id).sort(), ['debit-card', 'reserve']);
  assert.ok(sc.required[0].reasons.length && sc.excluded.every((a) => a.why), 'the run lists which accounts were required and why, which were excluded and why');
});
check('gate: the receiving account unreconciled blocks, naming it', async () => {
  const g = await gate(fakeDb(base()));
  const b = g.find((x) => x.code === 'bank_not_reconciled');
  assert.ok(b && b.post_then_reverse && b.severity === 'info'); assert.deepStrictEqual(b.accounts.map((a) => a.id), ['operating']);
});
check('gate: a RESERVE account that receives homeowner payments is required, even when Kat does not reconcile it', async () => {
  const tx = [...base().bank_statement_transactions, { id: 't2', bank_statement_import_id: 'imp-res', posting_date: '2026-11-21', amount_cents: 9900, description: 'VANTACA PAYOUT' }];
  const g = await gate(fakeDb(base({ bank_statement_transactions: tx, bank_reconciliations: [rec('operating')], community_accounting_automation: [{ community_id: CID, process: 'bank_reconciliation', enabled: true, settings: { bank_account_ids: ['operating'] } }] })));
  const b = g.find((x) => x.code === 'bank_not_reconciled');
  assert.ok(b, JSON.stringify(g)); assert.deepStrictEqual(b.accounts.map((a) => [a.id, a.kat_reconciles]), [['reserve', false]]);
  assert.ok(/not set up for Kat reconciliation/.test(b.text));
});
check('gate: GL evidence (a homeowner receipt whose entry debits the account\'s cash GL) makes it required', async () => {
  const g = await gate(fakeDb(base({ bank_statement_transactions: [], bank_reconciliations: [rec('operating')],
    chart_of_accounts: [{ id: 'coa-1200', community_id: CID, account_number: '1200' }, { id: 'coa-1000', community_id: CID, account_number: '1000' }],
    homeowner_transactions: [{ id: 'h1', community_id: CID, journal_entry_id: 'je-1', transaction_date: '2026-11-10', amount_cents: -42500, txn_type: 'payment' }],
    journal_entry_lines: [{ journal_entry_id: 'je-1', account_id: 'coa-1200', debit_cents: 42500 }] })));
  const sc = g.find((x) => x.code === 'receipt_accounts_scope');
  assert.deepStrictEqual(sc.required.map((a) => a.id), ['reserve']);
  assert.ok(codes(g).includes('bank_not_reconciled:recorded'));
});
check('gate: no account with evidence = unverified history, blocking; the receipt gap and 2420 checks are unchanged', async () => {
  const g = await gate(fakeDb(base({ bank_statement_transactions: [] })));
  assert.ok(codes(g).includes('payment_history_unverified:recorded'));
  const gap = await M.paymentHistoryGate(fakeDb(base({ bank_reconciliations: [rec('operating')] })), { community_id: CID, run_date: '2026-12-01', latest_receipt_date: '2026-11-01', settings: S });
  assert.ok(codes(gap).includes('payment_history_incomplete:recorded'));
  const u = await gate(fakeDb(base({ bank_reconciliations: [rec('operating')], community_account_roles: [{ community_id: CID, role: 'unidentified_receipts', account_id: 'a2420' }],
    journal_entry_lines: [{ id: 'l1', account_id: 'a2420', debit_cents: 0, credit_cents: 5000, journal_entries: { community_id: CID, posting_date: '2026-11-15', status: 'posted', void_reversal_je_id: null, reference: 'JE-1' } }] })));
  assert.ok(codes(u).includes('unidentified_receipts_open:recorded'));
});

(async () => {
  let passed = 0; let failed = 0;
  for (const [n, fn] of tests) { try { await fn(); passed++; console.log('  ok  ', n); } catch (e) { failed++; console.log('  FAIL', n, '\n       ', e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n        ') : e); } }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
