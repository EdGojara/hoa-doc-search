#!/usr/bin/env node
// tests/test_interest_unidentified_receipts.js  (Ed 2026-12-01)
// "Add the unidentified-receipts safeguard to interest posting." and "Accept the verified July 31 conversion
// reconciliation for the August 1 interest runs, subject to verifying receipt completeness."
// Synthetic only: no production data.
//   - open items in the unidentified-receipts account (2420): what is open, what a debit clears
//   - an interest run / catch-up is blocked by an open item dated on or before its cutoff, at preparation
//     (paymentHistoryGate, the catch-up's journal-entry run) and again at approval (a receipt recorded late)
//   - the 7/31 conversion tie: replaces the bank reconciliation requirement for the 8/1/2026 run only, only for
//     a verified conversion, and never the receipt-gap or unidentified-receipts checks
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const U = require('../lib/ar/unidentified_receipts_gate');
const M = require('../lib/accounting/monthly_runs');

const tests = []; const check = (n, fn) => tests.push([n, fn]);

function fakeDb(tables = {}) {
  const T = JSON.parse(JSON.stringify(tables)); const calls = { inserts: [], updates: [] };
  const from = (table) => {
    const st = { f: [], op: 'select', row: null, single: false, range: null, limit: null };
    const get = (r, k) => k.split(/->>|\./).reduce((o, p) => (o == null ? o : o[p.replace(/^.*->/, '')]), r);
    const ok = (r) => st.f.every((fn) => fn(r));
    const exec = () => {
      if (!(table in T)) return { data: null, error: { message: `relation "${table}" does not exist` } };
      const rows = T[table];
      if (st.op === 'insert') { calls.inserts.push({ table, row: st.row }); return { data: st.row, error: null }; }
      if (st.op === 'update') { calls.updates.push({ table, row: st.row }); return { data: [], error: null }; }
      let hit = rows.filter(ok);
      if (st.range) hit = hit.slice(st.range[0], st.range[1] + 1);
      if (st.limit != null) hit = hit.slice(0, st.limit);
      return { data: st.single ? hit[0] || null : hit, error: null };
    };
    const q = {
      select() { return q; }, insert(r) { st.op = 'insert'; st.row = r; return q; }, update(p) { st.op = 'update'; st.row = p; return q; },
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
  return { from, T, calls, rpc: async () => ({ data: null, error: null }) };
}

const CID = 'c0000000-0000-4000-8000-000000000001';
const A2420 = 'acct-2420';
const line = (id, date, { dr = 0, cr = 0, status = 'posted', ref = `JE-${id}` } = {}) => ({ id, account_id: A2420, debit_cents: dr, credit_cents: cr, memo: `line ${id}`,
  journal_entries: { community_id: CID, posting_date: date, status, void_reversal_je_id: null, reference: ref } });
const BANK = 'bank-1';
const base = (extra = {}) => ({
  community_account_roles: [{ community_id: CID, role: 'unidentified_receipts', account_id: A2420 }],
  chart_of_accounts: [{ id: A2420, community_id: CID, account_number: '2420' }],
  journal_entry_lines: [],
  community_accounting_automation: [{ community_id: CID, process: 'bank_reconciliation', enabled: true, settings: { bank_account_ids: [BANK] } },
    { community_id: CID, process: 'interest', enabled: true, settings: { rate_bps: 1000, grace_days: 30, calc_cutoff: 'prior_month_end' } }],
  bank_reconciliations: [],
  // Evidence that BANK receives homeowner payments (a ProPay settlement on its statement), lib/banking/homeowner_receiving_accounts.
  bank_accounts: [{ id: BANK, community_id: CID, account_nickname: 'Operating', account_last4: '1111', account_type: 'operating', gl_account_number: '1000', is_active: true }],
  bank_statement_imports: [{ id: 'imp-1', bank_account_id: BANK, status: 'completed', statement_period_start: '2026-01-01', statement_period_end: '2026-12-31' }],
  bank_statement_transactions: [{ id: 'bst-1', bank_statement_import_id: 'imp-1', posting_date: '2026-07-15', amount_cents: 42500, description: 'PROPAY TRANSFER 123' },
    // and after the 8/1 cutover: evidence before the cutover does not make an account receiving for later months
    { id: 'bst-2', bank_statement_import_id: 'imp-1', posting_date: '2026-08-15', amount_cents: 42500, description: 'PROPAY TRANSFER 456' }],
  homeowner_transactions: [], bank_rec_deposits: [],
  communities: [{ id: CID, gl_cutover_date: '2026-08-01' }],
  conversion_batches: [], conversion_runs: [],
  ...extra,
});
const WV = { rate_bps: 1000, grace_days: 30, calc_cutoff: 'prior_month_end' };

// ---- open items (pure) -----------------------------------------------------------------
check('openItems: every credit is open until a debit clears it; a same-amount debit clears that credit first, the rest clear oldest first', () => {
  const f = (l) => ({ id: l.id, debit_cents: l.debit_cents, credit_cents: l.credit_cents, posting_date: l.journal_entries.posting_date, reference: l.journal_entries.reference });
  const lines = [line('a', '2026-10-02', { cr: 5500 }), line('b', '2026-10-13', { cr: 4000 }), line('c', '2026-10-26', { cr: 10250 })].map(f);
  assert.deepStrictEqual(U.openItems(lines).map((i) => i.id), ['a', 'b', 'c']);
  assert.deepStrictEqual(U.openItems([...lines, f(line('d', '2026-11-05', { dr: 4000 }))]).map((i) => i.id), ['a', 'c'], 'the $40 debit clears the $40 credit, not the oldest');
  const partial = U.openItems([...lines, f(line('e', '2026-11-05', { dr: 6000 }))]);
  assert.deepStrictEqual(partial.map((i) => [i.id, i.open_cents]), [['b', 3500], ['c', 10250]], 'a non-matching debit clears the oldest first');
  assert.deepStrictEqual(U.openItems([]), []);
});
check('gateException: blocks on an open item dated on or before the cutoff, lists the items; nothing after the cutoff counts', () => {
  const items = [{ id: 'a', posting_date: '2026-10-31', reference: 'JE-1', open_cents: 5500 }, { id: 'b', posting_date: '2026-11-01', reference: 'JE-2', open_cents: 4000 }];
  const x = U.gateException(items, '2026-10-31');
  assert.strictEqual(x.code, 'unidentified_receipts_open'); assert.strictEqual(x.severity, 'blocking');
  assert.deepStrictEqual(x.items.map((i) => i.line_id), ['a']); assert.strictEqual(x.total_cents, 5500); assert.ok(/JE-1 2026-10-31 \$55\.00/.test(x.text));
  assert.strictEqual(U.gateException(items, '2026-10-30'), null);
  assert.strictEqual(U.gateException([], '2026-10-31'), null);
});
check('gate (database): reads the unidentified_receipts role, else account 2420; voided-without-reversal entries do not count', async () => {
  const d = fakeDb(base({ journal_entry_lines: [line('a', '2026-10-02', { cr: 5500 }), line('v', '2026-09-01', { cr: 9900, status: 'voided' })] }));
  const g = await U.gate(d, { community_id: CID, cutoff: '2026-10-31' });
  assert.strictEqual(g.length, 1); assert.deepStrictEqual(g[0].items.map((i) => i.line_id), ['a']);
  const noRole = fakeDb(base({ community_account_roles: [], journal_entry_lines: [line('a', '2026-10-02', { cr: 5500 })] }));
  assert.strictEqual((await U.gate(noRole, { community_id: CID, cutoff: '2026-10-31' })).length, 1, 'falls back to 2420');
  const none = fakeDb(base({ community_account_roles: [], chart_of_accounts: [] }));
  assert.deepStrictEqual(await U.gate(none, { community_id: CID, cutoff: '2026-10-31' }), []);
});

// ---- preparation: paymentHistoryGate --------------------------------------------------------
const reconciled = (pe) => ({ id: `rec-${pe}`, community_id: CID, bank_account_id: BANK, period_end: pe, status: 'in_progress', difference_cents: 0 });
// Ed 2026-12-03 (post, reverse later): a receipt-evidence finding is still detected and RECORDED on the run, never a hold.
const codes = (xs) => xs.map((x) => `${x.code}:${x.post_then_reverse ? 'recorded' : x.severity}`);
check('paymentHistoryGate: an open 2420 receipt dated on or before the cutoff blocks the run; the existing guards are unchanged', async () => {
  const d = fakeDb(base({ bank_reconciliations: [reconciled('2026-11-30')], journal_entry_lines: [line('a', '2026-11-20', { cr: 5500 })] }));
  const g = await M.paymentHistoryGate(d, { community_id: CID, run_date: '2026-12-01', latest_receipt_date: '2026-11-29', settings: WV });
  assert.ok(codes(g).includes('unidentified_receipts_open:recorded'), JSON.stringify(g));
  assert.ok(!codes(g).some((c) => /bank_not_reconciled|payment_history_incomplete/.test(c)));
  const later = fakeDb(base({ bank_reconciliations: [reconciled('2026-11-30')], journal_entry_lines: [line('a', '2026-12-01', { cr: 5500 })] }));
  assert.deepStrictEqual((await M.paymentHistoryGate(later, { community_id: CID, run_date: '2026-12-01', latest_receipt_date: '2026-11-29', settings: WV })).filter((x) => x.severity === 'blocking'), [], 'dated after the 11/30 cutoff: not this run');
  const cleared = fakeDb(base({ bank_reconciliations: [reconciled('2026-11-30')], journal_entry_lines: [line('a', '2026-11-20', { cr: 5500 }), line('b', '2026-11-25', { dr: 5500 })] }));
  assert.deepStrictEqual((await M.paymentHistoryGate(cleared, { community_id: CID, run_date: '2026-12-01', latest_receipt_date: '2026-11-29', settings: WV })).filter((x) => x.severity === 'blocking'), [], 'identified and cleared');
  const both = fakeDb(base({ journal_entry_lines: [line('a', '2026-11-20', { cr: 5500 })] }));
  const g2 = await M.paymentHistoryGate(both, { community_id: CID, run_date: '2026-12-01', latest_receipt_date: '2026-11-01', settings: WV });
  for (const c of ['unidentified_receipts_open:recorded', 'bank_not_reconciled:recorded', 'payment_history_incomplete:recorded']) assert.ok(codes(g2).includes(c), c);
});
check('the standard cutoff (Ed 2026-12-01): no calc_cutoff means the prior month-end; only an explicit run_date keeps the run date', async () => {
  const d = fakeDb(base({ bank_reconciliations: [reconciled('2026-11-30')], journal_entry_lines: [line('a', '2026-12-01', { cr: 5500 })] }));
  const std = await M.paymentHistoryGate(d, { community_id: CID, run_date: '2026-12-01', latest_receipt_date: '2026-11-29', settings: { rate_bps: 1000, grace_days: 30 } });
  assert.ok(!codes(std).includes('unidentified_receipts_open:recorded'), 'a 12/1 receipt is after the 11/30 standard cutoff');
  const rd = await M.paymentHistoryGate(d, { community_id: CID, run_date: '2026-12-01', latest_receipt_date: '2026-11-29', settings: { rate_bps: 1000, grace_days: 30, calc_cutoff: 'run_date' } });
  assert.ok(codes(rd).includes('unidentified_receipts_open:recorded'));
});

// ---- the 7/31 conversion tie -------------------------------------------------------------
const verified = (extra = {}) => ({ conversion_batches: [{ id: 'batch-1', community_id: CID, as_of_date: '2026-07-31', status: 'posted', approved_preflight_sha256: 'abc123', ...extra.batch }],
  conversion_runs: [{ id: 'proof-1', batch_id: 'batch-1', run_kind: 'post_proof', all_pass: true, run_at: '2026-11-17T01:13:33Z', ...extra.run }] });
check('7/31 tie: the verified conversion stands in for the bank reconciliations on the 8/1/2026 run (info, not blocking)', async () => {
  const d = fakeDb(base(verified()));
  const g = await M.paymentHistoryGate(d, { community_id: CID, run_date: '2026-08-01', latest_receipt_date: '2026-07-30', settings: WV });
  assert.ok(!codes(g).includes('bank_not_reconciled:recorded'), JSON.stringify(g));
  const t = g.find((x) => x.code === 'conversion_tie_7_31'); assert.ok(t && t.severity === 'info' && t.batch_id === 'batch-1' && t.post_proof_run_id === 'proof-1');
  assert.deepStrictEqual(g.filter((x) => x.severity === 'blocking'), []);
});
check('7/31 tie is narrow: not for any other month, not without an approved preflight, a passing post-proof, a posted batch or an 8/1 cutover', async () => {
  const blocked = async (tables, run_date = '2026-08-01') => codes(await M.paymentHistoryGate(fakeDb(base(tables)), { community_id: CID, run_date, latest_receipt_date: '2026-07-30', settings: WV })).includes('bank_not_reconciled:recorded');
  assert.ok(await blocked(verified(), '2026-09-01'), 'the 9/1 run (8/31 month-end) needs its bank reconciliations');
  assert.ok(await blocked(verified({ batch: { approved_preflight_sha256: null } })), 'no owner-approved preflight');
  assert.ok(await blocked(verified({ run: { all_pass: false } })), 'the post-proof did not pass');
  assert.ok(await blocked(verified({ run: { run_kind: 'preflight' } })), 'a preflight is not a post-proof');
  assert.ok(await blocked(verified({ batch: { status: 'approved' } })), 'not posted');
  assert.ok(await blocked({ ...verified(), communities: [{ id: CID, gl_cutover_date: '2026-07-01' }] }), 'a different cutover');
  assert.ok(await blocked({}), 'no conversion batch');
  assert.strictEqual(M.CONVERSION_TIE_PERIOD_END, '2026-07-31');
});
check('7/31 tie never waives receipt completeness: an open 2420 item dated on or before 7/31, or a receipt gap, still blocks the 8/1 run', async () => {
  const d = fakeDb(base({ ...verified(), journal_entry_lines: [line('a', '2026-07-20', { cr: 5000 })] }));
  const g = await M.paymentHistoryGate(d, { community_id: CID, run_date: '2026-08-01', latest_receipt_date: '2026-07-30', settings: WV });
  assert.ok(codes(g).includes('unidentified_receipts_open:recorded'));
  const gap = await M.paymentHistoryGate(fakeDb(base(verified())), { community_id: CID, run_date: '2026-08-01', latest_receipt_date: '2026-07-10', settings: WV });
  assert.ok(codes(gap).includes('payment_history_incomplete:recorded'));
  const after = fakeDb(base({ ...verified(), journal_entry_lines: [line('a', '2026-08-04', { cr: 5000 })] }));
  assert.deepStrictEqual((await M.paymentHistoryGate(after, { community_id: CID, run_date: '2026-08-01', latest_receipt_date: '2026-07-30', settings: WV })).filter((x) => x.severity === 'blocking'), [], 'an 8/4 receipt is after the 7/31 cutoff');
});

// ---- catch-ups (journal-entry runs) ----------------------------------------------------------
check('chargedInterestCutoff: a catch-up is checked at its latest month\'s cutoff; corrections and ordinary entries are not catch-ups', () => {
  const it = (id, m) => ({ id, homeowner: { charge_category: 'interest', corrects_month: m } });
  assert.strictEqual(M.chargedInterestCutoff([it('x1', '2026-09'), it('x2', '2026-11')], WV), '2026-10-31');
  assert.strictEqual(M.chargedInterestCutoff([it('x1', '2026-08')], WV), '2026-07-31');
  assert.strictEqual(M.chargedInterestCutoff([it('x1', '2026-11')], { rate_bps: 1000, grace_days: 30 }), '2026-10-31', 'the standard cutoff is the default');
  assert.strictEqual(M.chargedInterestCutoff([it('x1', '2026-11')], { rate_bps: 1000, grace_days: 30, calc_cutoff: 'run_date' }), '2026-11-01');
  assert.strictEqual(M.chargedInterestCutoff([it('intcorr-t1-2026-10-1', '2026-10')], WV), null);
  assert.strictEqual(M.chargedInterestCutoff([{ id: 'je', homeowner: { charge_category: 'assessment' } }, { id: 'x' }], WV), null);
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib/accounting/monthly_runs.js'), 'utf8');
  const prep = src.slice(src.indexOf("} else if (process === 'journal_entry') {"), src.indexOf("} else if (process === 'account_reconciliation') {"));
  assert.ok(/chargedInterestCutoff\(items/.test(prep) && /receiptGateForItems\(supabase/.test(prep), 'a catch-up run lists the open items as a blocking exception when prepared');
  const cu = fs.readFileSync(path.join(__dirname, '..', 'lib/ar/interest_catchup.js'), 'utf8');
  assert.ok(/paymentHistoryGate\(supabase/.test(cu), 'the catch-up plan runs paymentHistoryGate per month (which now includes the safeguard)');
});

// ---- approval re-checks ----------------------------------------------------------------------
async function withStubs(fn) {
  const OW = require('../lib/accounting/ownership'); const I = require('../lib/ar/monthly_interest');
  const save = { a: OW.assertFinancialsEnabled, p: I.previewInterest };
  OW.assertFinancialsEnabled = async () => ({ enabled: true });
  I.previewInterest = async () => ({ items: [] });
  try { return await fn(); } finally { OW.assertFinancialsEnabled = save.a; I.previewInterest = save.p; }
}
check('approval (Ed 2026-12-03): an unidentified receipt recorded after preparation no longer refuses an interest run or a catch-up', async () => {
  await withStubs(async () => {
    const run = { id: 'run-1', community_id: CID, process: 'interest', status: 'prepared', run_date: '2026-12-01', period_month: '2026-12-01', exceptions: [], preview: { items: [] } };
    const d = fakeDb(base({ accounting_runs: [run], journal_entry_lines: [line('late', '2026-11-28', { cr: 7500 })] }));
    let err = null; try { await M.approveAndPost(d, { run_id: 'run-1', approval: { channel: 'in_app', user_id: 'u', email: 'owner@example.com' } }); } catch (e) { err = e; }
    assert.ok(!err || !/unidentified receipt/.test(err.message), err && err.message);
    const sub = [{ id: 'cu-t1-2026-10', homeowner: { property_id: 'p1', charge_category: 'interest', corrects_month: '2026-10', tenure_id: 't1' } }];
    const cu = { id: 'run-2', community_id: CID, process: 'journal_entry', status: 'prepared', period_month: '2026-11-01', exceptions: [], preview: { submitted: sub, items: sub } };
    const d2 = fakeDb(base({ accounting_runs: [cu], journal_entry_lines: [line('late', '2026-09-15', { cr: 7500 })] }));
    err = null; try { await M.approveAndPost(d2, { run_id: 'run-2', approval: { channel: 'in_app', user_id: 'u', email: 'owner@example.com' } }); } catch (e) { err = e; }
    assert.ok(!err || !/unidentified receipt/.test(err.message), err && err.message);
  });
});
check('post then reverse: the receipt-evidence codes are recorded, never held; legal and data controls are not in the set', () => {
  for (const c of ['unidentified_receipts_open', 'bank_not_reconciled', 'payment_history_incomplete', 'payment_history_unverified']) assert.ok(M.POST_THEN_REVERSE.has(c), c);
  for (const c of ['period_closed', 'balance_mismatch', 'owner_exception', 'bankruptcy', 'interest_hold']) assert.ok(!M.POST_THEN_REVERSE.has(c), c);
  const out = M.postThenReverse([{ code: 'bank_not_reconciled', severity: 'blocking', text: 'x' }, { code: 'period_closed', severity: 'blocking', text: 'y' }]);
  assert.strictEqual(out[0].severity, 'info'); assert.ok(out[0].post_then_reverse && /reversed/.test(out[0].text));
  assert.strictEqual(out[1].severity, 'blocking');
  assert.deepStrictEqual(M.receiptHoldLots([{ code: 'unidentified_receipts_isolated', lots: [{ property_id: 'p1' }] }]), [], 'no lot is held for a receipt');
});

(async () => {
  let passed = 0; let failed = 0;
  for (const [n, fn] of tests) { try { await fn(); passed++; console.log('  ok  ', n); } catch (e) { failed++; console.log('  FAIL', n, '\n       ', e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n        ') : e); } }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
