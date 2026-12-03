// ============================================================================
// tests/test_vantaca_receipts.js  (Ed 2026-10-31) — post-cutover Vantaca receipts
// ----------------------------------------------------------------------------
// Synthetic fixtures only (the repo is public; real reports carry homeowner
// account numbers and emails). Proves:
//   - Payout Contents page pairs read positionally, tie to the printed total, and a
//     row/amount count mismatch is a defect, never a silent shift;
//   - the Deposit Register reads wrapped online lines, keeps bank interest out of
//     receipts, and ties every section and the grand total;
//   - an online payment on both reports is ONE receipt;
//   - idempotency: a second plan after posting proposes nothing; the 10/11 Canyon
//     Gate refs (report ordinal) and refs listed on GL entries count as imported;
//   - unmatched accounts, same-amount payments from other paths and unlinked GL AR
//     credits are HELD while valid items still post;
//   - before-cutover items (and returns of them) stay with the conversion; the window
//     is the bank (settlement) date;
//   - each GL entry balances and its cash line equals the payout net;
//   - every proposed ledger value is one the database constraints accept;
//   - postPlan: refuses without an approver, writes draft -> GL -> commit, and skips
//     an entry whose reference already exists.
// Real reports, when present locally (VANTACA_RECEIPT_FIXTURES dir), must tie too.
// ============================================================================
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const P = require('../lib/onboarding/adapters/vantaca/parsers');
const V = require('../lib/onboarding/adapters/vantaca');
const R = require('../lib/ar/vantaca_receipts');

let n = 0; const t = (name, fn) => { fn(); n++; console.log(`  ok  ${name}`); };
const A = { sha256: 'a'.repeat(64) };

const PAYOUT = [
  '      Vantaca Pay Payout Contents for 8/1/2026 to 9/30/2026',
  '   Trxn Date    Payout Date   Description                         Type',
  '   Assoc: Example Ridge Homeowners Association, Inc (7) - ER Operating - 1234 ...1234',
  '   7/30/2026    8/4/2026      9000001 eCheck                       Payment',
  '   8/2/2026     8/4/2026      9000002 Card                         Payment',
  '   8/3/2026     8/6/2026      9000003 eCheck                       Payment',
  '   8/3/2026     8/6/2026      9000003 eCheck                       Payment',
  '   8/6/2026     8/6/2026      Failed Payment Fee                   Fee',
  '   8/6/2026     8/6/2026      9000004 The customer\'s bank account is frozen   Refund',
  '   8/20/2026    8/24/2026     9000099 Card                         Payment',
  '   Report generated on 10/1/2026 - V3.1                          Page 1',
  '      Vantaca Pay Payout Contents for 8/1/2026 to 9/30/2026',
  '       Amount',
  '            100.00',
  '            260.00',
  '            50.00',
  '            50.00',
  '            -5.00',
  '           -260.00',
  '            75.00',
  '   Report generated on 10/1/2026 - V3.1                          Page 2',
  '      Vantaca Pay Payout Contents for 8/1/2026 to 9/30/2026',
  '   Trxn Date    Payout Date   Description                         Type',
  '   9/28/2026    9/30/2026     9000005 eCheck                       Payment',
  '                                                                  Total 7',
  '                                              Total payout 9/30/2026',
  '   Report generated on 10/1/2026 - V3.1                          Page 3',
  '      Vantaca Pay Payout Contents for 8/1/2026 to 9/30/2026',
  '       Amount',
  '            300.00',
  '            570.00',
  '            570.00',
  '   Report generated on 10/1/2026 - V3.1                          Page 4',
].join('\n');

const REGISTER = [
  '                         Example Ridge',
  '                  Deposit Register For 8/1/2026 - 9/30/2026',
  '          Deposit Date      Description                                   Check          Amount',
  '   ER - Operating Cash',
  '                 8/2/2026    One time payment - Account Number: 9000002     1111          260.00',
  '                             Guest payment - a@b.com - Account',
  '                 8/3/2026                                                   2222           50.00',
  '                             Number: 9000003',
  '                 8/10/2026   Acct: 9000006 Check #501                                     400.00',
  '                 8/10/2026   Acct: 9000007 Check #77                                      125.00',
  '                 9/29/2026   Recurring Payment - Account Number: 9000008    3333           90.00',
  '                                                                                         $925.00',
  '   ER - Reserve',
  '                 8/31/2026   August Interest                                                1.10',
  '                                                                                           $1.10',
  '                                                                    Total:               $926.10',
  '   Report generated on 10/1/2026 9:35 AM - V3.21                                        Page 1',
].join('\n');

console.log('Vantaca receipts');

// ---------------------------------------------------------------- parsers
const pay = P.parseVantacaPayPayoutContents(PAYOUT, A);
const reg = P.parseDepositRegister(REGISTER, A);
t('payout contents: page pairs read positionally and tie to the printed total', () => {
  assert.deepStrictEqual(pay.defects, []);
  assert.strictEqual(pay.rows.length, 8);
  assert.strictEqual(pay.printed.total_payout_cents, 57000);
  assert.strictEqual(pay.rows.reduce((s, r) => s + r.amount_cents, 0), 57000);
  assert.strictEqual(pay.associations[0].bank_last4, '1234');
  assert.strictEqual(pay.associations[0].printed_total_cents, 57000);
  const fee = pay.rows.find((r) => r.type === 'Fee');
  assert.strictEqual(fee.source_account_key, null); assert.strictEqual(fee.amount_cents, -500);
  assert.ok(pay.rows.every((r) => r.provenance.artifact_sha256 === A.sha256 && r.provenance.locator.amount_line));
});
t('payout contents: a missing amount is a defect, never a shifted pairing', () => {
  const broken = PAYOUT.replace('            260.00\n', '');
  const p = P.parseVantacaPayPayoutContents(broken, A);
  assert.ok(p.defects.some((d) => d.code === 'PAYOUT_ROW_AMOUNT_COUNT_MISMATCH'));
});
t('deposit register: wrapped online line, checks, interest kept out, totals tie', () => {
  assert.deepStrictEqual(reg.defects, []);
  assert.strictEqual(reg.community, 'Example Ridge');
  const kinds = reg.rows.map((r) => r.item_kind);
  assert.deepStrictEqual(kinds, ['deposit_online', 'deposit_online', 'deposit_check', 'deposit_check', 'deposit_online', 'deposit_other']);
  assert.strictEqual(reg.rows[1].source_account_key, '9000003');
  assert.strictEqual(reg.rows[2].check_number, '501');
});
t('deposit register: a total that does not tie is a defect', () => {
  const p = P.parseDepositRegister(REGISTER.replace('$926.10', '$926.11'), A);
  assert.ok(p.defects.some((d) => d.code === 'DEPOSIT_TOTAL_MISMATCH'));
});
t('adapter identifies both reports', () => {
  assert.strictEqual(V.identify(PAYOUT).type, 'vantaca_pay_payouts');
  assert.strictEqual(V.identify(REGISTER).type, 'deposit_register');
  assert.strictEqual(V.cutoffCheck(V.identify(PAYOUT), '2026-07-31').ok, null);
});

// ---------------------------------------------------------------- plan
const acct = (pid, tid, current = true) => [{ property_id: pid, tenure_id: tid, current }];
const COA = (pfx) => ({ 1000: { id: `${pfx}-1000`, fund_id: `${pfx}-op` }, 1020: { id: `${pfx}-1020`, fund_id: `${pfx}-op` }, 1300: { id: `${pfx}-1300`, fund_id: `${pfx}-op` }, 2420: { id: `${pfx}-2420`, fund_id: `${pfx}-op` } });
// Bank evidence: the 8/10 register deposit ($525) is on the statement and in the GL to undeposited funds; the 9/30
// payout ($300) is on the statement and in the GL as an unidentified receipt (2420). Statements cover August
// and September.
function facts(over = {}) {
  return {
    community: { id: 'c1000000-0000-4000-8000-000000000001', slug: 'er', gl_cutover_date: '2026-08-01', management_company_id: 'm1' },
    closedThrough: null,
    accounts: new Map([['9000002', acct('p2', 't2')], ['9000003', acct('p3', 't3')], ['9000004', acct('p4', 't4')], ['9000005', acct('p5', 't5')],
      ['9000006', acct('p6', 't6', false)], ['9000007', acct('p7', 't7')], ['9000001', acct('p1', 't1')], ['9000008', acct('p8', 't8')]]),
    existingRefs: [], identities: new Set(), payoutLines: [], ledgerPayments: [], ledgerReversals: [], glArCredits: [],
    bankLines: [
      { id: 'b-0804', bank_account_id: 'ba1', date: '2026-08-04', amount_cents: 36000, description: 'Vantaca - Payout' },
      { id: 'b-0810', bank_account_id: 'ba1', date: '2026-08-10', amount_cents: 52500, description: 'REMOTE DEPOSIT' },
      { id: 'b-1001', bank_account_id: 'ba1', date: '2026-10-01', amount_cents: 30000, description: 'Vantaca - Payout' },
    ],
    statementCoverage: [{ bank_account_id: 'ba1', start: '2026-08-01', end: '2026-08-31' }, { bank_account_id: 'ba1', start: '2026-09-01', end: '2026-09-30' }],
    glDeposits: [
      { journal_entry_id: 'je-0804', reference: 'JE-0804', date: '2026-08-04', amount_cents: 36000, cash_account: '1000', credits: [{ account: '1020', amount_cents: 36000 }] },
      { journal_entry_id: 'je-0810', reference: 'JE-0810', date: '2026-08-10', amount_cents: 52500, cash_account: '1000', credits: [{ account: '1020', amount_cents: 52500 }] },
      { journal_entry_id: 'je-1001', reference: 'JE-1001', date: '2026-10-01', amount_cents: 30000, cash_account: '1000', credits: [{ account: '2420', amount_cents: 30000 }] },
    ],
    accountBalances: { 1020: 88500, 2420: 30000 },
    gl: { receivable: '1300', undeposited: '1020', unidentified: '2420', cash: ['1000'] },
    coa: COA('c1'),
    ...over,
  };
}
const norm = R.normalizeReceipts({ payouts: [pay], registers: [reg] });
const W = { from: '2026-08-01', to: '2026-10-31' };
const plan = R.planReceipts(norm, facts(), W);
const item = (p, a, c = 'payment') => p.items.find((i) => i.account === a && i.category === c);
const ALL = [...R.BUCKETS, ...R.OUT_OF_SCOPE];

t('normalize: an online payment on both reports is one receipt; identical lines on one report are two', () => {
  assert.strictEqual(norm.items.filter((i) => i.account === '9000002' && i.category === 'payment').length, 1);
  assert.ok(norm.items.find((i) => i.account === '9000002').corroborated_by);
  assert.deepStrictEqual(norm.items.filter((i) => i.account === '9000003' && i.source === 'vantaca_pay').map((i) => i.vantaca_ref.slice(-2)), ['#1', '#2']);
  assert.strictEqual(norm.excluded.length, 1);   // bank interest
  assert.strictEqual(norm.duplicates.length, 0);
});

t('(c) the same report downloaded twice: every line of the second copy is a duplicate, counted once', () => {
  const copy = P.parseVantacaPayPayoutContents(PAYOUT, { sha256: 'c'.repeat(64) });
  const regCopy = P.parseDepositRegister(REGISTER, { sha256: 'd'.repeat(64) });
  const n2 = R.normalizeReceipts({ payouts: [pay, copy], registers: [reg, regCopy] });
  assert.strictEqual(n2.items.length, norm.items.length);
  assert.strictEqual(n2.duplicates.length, pay.rows.length + reg.rows.filter((r) => r.item_kind !== 'deposit_other').length);
  assert.ok(n2.duplicates.every((d) => d.bucket === 'duplicate_in_source' && d.duplicate_of.artifact_sha256 === A.sha256));
  assert.strictEqual(n2.excluded.length, 1);
  const p2 = R.planReceipts(n2, facts(), W);
  assert.ok(p2.reconciliation.every_item_in_one_bucket);
  assert.strictEqual(p2.reconciliation.by_bucket.duplicate_in_source.count, n2.duplicates.length);
  assert.strictEqual(p2.postings.length, plan.postings.length);    // the copy changes nothing that posts
});

t('(b) missing: deposit in undeposited funds (checks) and in unidentified receipts (payout), traced to the bank', () => {
  const c6 = item(plan, '9000006'); const c7 = item(plan, '9000007'); const o5 = item(plan, '9000005'); const o2 = item(plan, '9000002');
  for (const it of [c6, c7]) { assert.strictEqual(it.bucket, 'missing'); assert.strictEqual(it.apply_to, '1020'); assert.strictEqual(it.evidence.bank_line_id, 'b-0810'); assert.strictEqual(it.evidence.deposit_reference, 'JE-0810'); }
  assert.strictEqual(o5.bucket, 'missing'); assert.strictEqual(o5.apply_to, '2420'); assert.strictEqual(o5.evidence.bank_date, '2026-10-01');
  assert.strictEqual(c6.match.owner, 'former_owner');
  assert.strictEqual(o2.bucket, 'missing'); assert.strictEqual(o2.apply_to, '1020'); assert.strictEqual(o2.evidence.deposit_reference, 'JE-0804');   // $360 payout net of the pre-cutover line
  assert.deepStrictEqual(plan.postings.map((p) => p.vantaca_ref).sort(), [c6, c7, o5, o2].map((i) => i.vantaca_ref).sort());
  assert.deepStrictEqual(R.balanceEffect(plan), { accounts_changed: 4, total_cents: -(40000 + 12500 + 30000 + 26000) });
});

t('(a) already in trustEd: Vantaca ref, receipt identity, payout line identity, ledger payment, split check, reversal, GL credit', () => {
  const p2 = R.planReceipts(norm, facts({
    existingRefs: [item(plan, '9000005').vantaca_ref],
    identities: new Set([`vantaca|${R.identityRef(item(plan, '9000006').vantaca_ref)}`, 'vantaca|vantaca_payout:pl-1']),
    payoutLines: [{ id: 'pl-1', trxn_date: '2026-08-02', payout_date: '2026-08-04', account_ref: '9000002', amount_cents: 26000 }],
    ledgerPayments: [{ id: 'l1', vantaca_account_id: '9000003', property_id: 'p3', date: '2026-08-03', amount_cents: 5000, source: 'bank_reconciliation_receipt' },
      { id: 'l2', vantaca_account_id: null, property_id: 'p7', date: '2026-08-10', amount_cents: 5000, description: 'Payment - check #77' },
      { id: 'l3', vantaca_account_id: null, property_id: 'p7', date: '2026-08-10', amount_cents: 7500, description: 'Payment - check #77' }],
    ledgerReversals: [{ id: 'r1', property_id: 'p4', date: '2026-08-06', amount_cents: 26000, charge_category: 'payment_reversal' }],
    glArCredits: [{ line_id: 'g1', property_id: 'p3', date: '2026-08-04', amount_cents: 5000, reference: 'JE-9', linked: false }],
  }), W);
  const why = (a, c) => { const i = item(p2, a, c); return `${i.bucket}:${i.reason}`; };
  assert.strictEqual(why('9000005'), 'already_in_trusted:vantaca_ref_on_owner_ledger');
  assert.strictEqual(why('9000006'), 'already_in_trusted:receipt_identity');
  assert.strictEqual(why('9000002'), 'already_in_trusted:receipt_identity_payout_line');
  assert.strictEqual(why('9000007'), 'already_in_trusted:owner_ledger_split_check');
  assert.strictEqual(why('9000004', 'returned_payment'), 'already_in_trusted:owner_ledger_reversal');
  const threes = p2.items.filter((i) => i.account === '9000003' && i.source === 'vantaca_pay').map((i) => i.reason).sort();
  assert.deepStrictEqual(threes, ['gl_receivable_credit', 'owner_ledger_payment']);   // each ledger row / GL line matches one receipt
  assert.strictEqual(p2.postings.length, 0);
});

t('(a) tolerance: a same-amount ledger payment more than 7 days away does not match', () => {
  const p2 = R.planReceipts(norm, facts({ ledgerPayments: [{ id: 'l9', vantaca_account_id: '9000005', property_id: 'p5', date: '2026-09-15', amount_cents: 30000 }] }), W);
  assert.strictEqual(item(p2, '9000005').bucket, 'missing');
  const p3 = R.planReceipts(norm, facts({ ledgerPayments: [{ id: 'l9', vantaca_account_id: '9000005', property_id: 'p5', date: '2026-09-22', amount_cents: 30000 }] }), W);
  assert.strictEqual(item(p3, '9000005').bucket, 'already_in_trusted');
  const p4 = R.planReceipts(norm, facts({ ledgerPayments: [{ id: 'l9', vantaca_account_id: '9000005', property_id: 'p5', date: '2026-09-28', amount_cents: 30001 }] }), W);
  assert.strictEqual(item(p4, '9000005').bucket, 'missing');   // amounts are exact
});

t('(d) unmatched deposit: no bank line although the statement is on file; a deposit not in the GL; a bank deposit with no receipt detail', () => {
  const p2 = R.planReceipts(norm, facts({ bankLines: facts().bankLines.filter((b) => b.id !== 'b-0804').concat([{ id: 'b-0915', bank_account_id: 'ba1', date: '2026-09-15', amount_cents: 99900, description: 'Vantaca - Payout' }]) }), W);
  assert.strictEqual(item(p2, '9000002').bucket, 'unmatched_deposit'); assert.strictEqual(item(p2, '9000002').reason, 'no_bank_deposit_for_settlement');
  assert.deepStrictEqual(p2.bank_only.map((b) => [b.id, b.bucket, b.reason]), [['b-0915', 'unmatched_deposit', 'bank_deposit_without_vantaca_receipt_detail_not_in_gl']]);
  assert.strictEqual(p2.reconciliation.bank_only.count, 1);
  const p3 = R.planReceipts(norm, facts({ glDeposits: facts().glDeposits.filter((d) => d.journal_entry_id !== 'je-0810') }), W);
  assert.strictEqual(item(p3, '9000006').reason, 'bank_deposit_not_in_gl');
  assert.ok(!p3.postings.some((p) => p.account === '9000006'));   // never manufactures the deposit
});

t('(e) incomplete evidence: unknown account, statement not imported, deposit elsewhere, remainder too small, register online line', () => {
  assert.strictEqual(item(plan, '9000099').reason, 'account_not_found_in_community');
  assert.strictEqual(item(plan, '9000008').reason, 'awaiting_payout_report');
  const p2 = R.planReceipts(norm, facts({ statementCoverage: [], bankLines: facts().bankLines.filter((b) => b.id !== 'b-0804') }), W);
  assert.strictEqual(item(p2, '9000002').bucket, 'incomplete_evidence'); assert.strictEqual(item(p2, '9000002').reason, 'bank_statement_not_imported_for_settlement');
  const p3 = R.planReceipts(norm, facts({ glDeposits: facts().glDeposits.map((d) => (d.journal_entry_id === 'je-1001' ? { ...d, credits: [{ account: '4000', amount_cents: 30000 }] } : d)) }), W);
  assert.strictEqual(item(p3, '9000005').reason, 'deposit_booked_to_4000');
  const p4 = R.planReceipts(norm, facts({ accountBalances: { 1020: 88500, 2420: 10000 } }), W);
  assert.strictEqual(item(p4, '9000005').reason, 'deposit_remainder_does_not_cover_receipt');
  assert.strictEqual(p4.postings.length, 3);
});

t('out of scope: before the cutover, outside the window, processor fees; every line in exactly one bucket', () => {
  assert.strictEqual(item(plan, '9000001').bucket, 'before_cutover');
  assert.strictEqual(plan.items.find((i) => i.category === 'processor_fee').bucket, 'not_homeowner_receipt');
  const p2 = R.planReceipts(norm, facts(), { from: '2026-09-01', to: '2026-10-31' });
  assert.strictEqual(item(p2, '9000002').bucket, 'outside_window');   // window is the settlement date
  for (const p of [plan, p2]) { assert.ok(p.reconciliation.every_item_in_one_bucket); assert.ok(p.items.every((i) => ALL.includes(i.bucket))); }
});

t('closed period: a missing receipt dated in a closed month is not posted', () => {
  const p2 = R.planReceipts(norm, facts({ closedThrough: '2026-08-31' }), W);
  assert.strictEqual(item(p2, '9000006').reason, 'closed_period_through_2026-08-31');
  assert.strictEqual(item(p2, '9000005').bucket, 'missing');   // 9/28 is open
});

t('workpaper rows: every value is one the migration 598 constraints accept', () => {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', '598_vantaca_receipts_idempotency.sql'), 'utf8');
  const list = (col) => [...sql.match(new RegExp(`${col}\\s+text[^\\n]*?IN \\(([^)]*)\\)`, 's'))[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  const p2 = R.planReceipts(R.normalizeReceipts({ payouts: [pay, P.parseVantacaPayPayoutContents(PAYOUT, { sha256: 'c'.repeat(64) })], registers: [reg] }), facts({ bankLines: facts().bankLines.concat([{ id: 'b-x', date: '2026-09-15', amount_cents: 100, description: 'REMOTE DEPOSIT' }]) }), W);
  const rows = R.runRows(p2, { communityId: 'c1', window: W, sources: [], actor: 'test', mode: 'dry_run' });
  const buckets = list('bucket'); const cats = list('category'); const reports = list('source_report');
  for (const r of rows.items) {
    assert.ok(buckets.includes(r.bucket), r.bucket); assert.ok(cats.includes(r.category), r.category);
    assert.ok(r.source_report == null || reports.includes(r.source_report), r.source_report); assert.ok(r.vantaca_ref && r.transaction_date && Number.isInteger(r.amount_cents));
  }
  assert.ok(rows.items.some((r) => r.category === 'bank_deposit'));
});

// ---------------------------------------------------------------- postMissing (fake database)
function fakeDb(tables = {}) {
  const calls = [];
  return {
    calls,
    storage: { from: () => ({ upload: async () => ({ error: null }) }) },
    from(table) {
      const q = { table, op: 'select', payload: null, filters: [] };
      const chain = {
        select() { return chain; }, insert(p) { q.op = 'insert'; q.payload = p; return chain; },
        eq(k, v) { q.filters.push([k, v]); return chain; }, neq() { return chain; }, like() { return chain; }, in() { return chain; }, limit() { return chain; }, single() { return chain; },
        then(res, rej) {
          calls.push(q);
          let data = [];
          if (q.op === 'select') data = (tables[table] || []).filter((r) => q.filters.every(([k, v]) => r[k] === undefined || r[k] === v));
          if (q.op === 'insert') data = [{ id: `id${calls.length}` }];
          return Promise.resolve({ data, error: null }).then(res, rej);
        },
      };
      return chain;
    },
  };
}
const SRC = [{ name: 'p.pdf', sha256: 'b'.repeat(64), buffer: Buffer.from('x'), report_type: 'vantaca_pay_payouts', row_count: 8 }];

(async () => {
  await assert.rejects(R.postMissing(fakeDb(), plan, facts(), { actor: null }), /actor required/);
  n++; console.log('  ok  postMissing refuses without a named actor');

  // Posts only bucket b, one engine entry per receipt, on the original date, from the account the deposit sits in.
  const posts = [];
  const res = await R.postMissing(fakeDb(), plan, facts(), { actor: 'test-runner', sourceFiles: SRC, post: async (o) => { posts.push(o); return { entry: { id: `je${posts.length}`, reference: `JE-${posts.length}` } }; } });
  assert.strictEqual(posts.length, 4); assert.ok(res.every((r) => r.status === 'posted'));
  for (const o of posts) {
    const p = plan.postings.find((x) => x.source_reference === o.source_reference);
    assert.strictEqual(o.source_module, 'payment_intake'); assert.strictEqual(o.posting_date, p.posting_date);
    assert.ok(/^VRCPT:/.test(o.source_reference));
    assert.strictEqual(o.lines.length, 2);
    const [dr, cr] = o.lines;
    assert.strictEqual(dr.account_id, `c1-${p.apply_to}`); assert.strictEqual(dr.debit_cents, p.amount_cents);
    assert.ok(!o.lines.some((l) => l.account_id === 'c1-1000'));   // no cash line: the deposit is already in the GL
    assert.strictEqual(cr.account_id, 'c1-1300'); assert.strictEqual(cr.credit_cents, p.amount_cents);
    assert.deepStrictEqual(cr.owner.receipt, { source_system: 'vantaca', source_reference: R.identityRef(p.vantaca_ref), payment_date: p.posting_date, account_ref: p.account });
    assert.strictEqual(cr.owner.property_id, p.property_id);
  }
  assert.deepStrictEqual(posts.map((o) => o.posting_date).sort(), ['2026-08-02', '2026-08-10', '2026-08-10', '2026-09-28']);   // original transaction dates
  n++; console.log('  ok  postMissing: bucket b only, one engine entry per receipt, original date, Dr 1020/2420, owner receipt with identity');

  // Fund and association correctness: each association's own accounts and funds.
  const f2 = facts({ community: { ...facts().community, id: 'c2000000-0000-4000-8000-000000000002' }, coa: COA('c2') });
  const plan2 = R.planReceipts(norm, f2, W);
  const posts2 = [];
  await R.postMissing(fakeDb(), plan2, f2, { actor: 'test-runner', sourceFiles: SRC, post: async (o) => { posts2.push(o); return { entry: { id: 'x', reference: 'JE-x' } }; } });
  assert.ok(posts2.every((o) => o.community_id === f2.community.id && o.lines.every((l) => l.account_id.startsWith('c2-') && l.fund_id === 'c2-op')));
  assert.ok(posts2.every((o, i) => o.source_reference !== posts[i].source_reference));   // references are per association
  n++; console.log('  ok  fund correctness: lines use the association\'s own accounts and funds');

  // Idempotency: a re-run after posting finds every receipt in (a) and posts nothing.
  const idents = new Set(plan.postings.map((p) => `vantaca|${p.receipt.source_reference}`));
  const again = R.planReceipts(norm, facts({ identities: idents }), W);
  assert.strictEqual(again.postings.length, 0);
  assert.strictEqual(again.items.filter((i) => i.reason === 'receipt_identity').length, 4);
  // ...and a racing second writer is stopped before the engine: the entry reference exists.
  const db = fakeDb({ journal_entries: [{ id: 'je-old', reference: 'JE-old', source_reference: plan.postings[0].source_reference }] });
  const posts3 = [];
  const r3 = await R.postMissing(db, plan, facts(), { actor: 'test-runner', sourceFiles: SRC, post: async (o) => { posts3.push(o); return { entry: { id: 'n', reference: 'JE-n' } }; } });
  assert.strictEqual(r3.find((r) => r.vantaca_ref === plan.postings[0].vantaca_ref).status, 'already_posted');
  assert.strictEqual(posts3.length, 3);
  // ...and a unique-index refusal from the database is reported as already posted, never retried.
  const r4 = await R.postMissing(fakeDb(), plan, facts(), { actor: 'test-runner', sourceFiles: SRC, post: async () => { throw new Error('duplicate key value violates unique constraint "uq_journal_entries_vantaca_receipt_ref"'); } });
  assert.ok(r4.every((r) => r.status === 'already_posted'));
  n++; console.log('  ok  idempotent on re-run and against a racing writer');

  // Closed period: the engine's refusal is recorded, nothing else is attempted for that receipt.
  const r5 = await R.postMissing(fakeDb(), plan, facts(), { actor: 'test-runner', sourceFiles: SRC, post: async (o) => { if (o.posting_date <= '2026-08-31') throw Object.assign(new Error('period_closed: the books are closed through 2026-08-31'), { code: 'period_closed' }); return { entry: { id: 'ok', reference: 'JE-ok' } }; } });
  assert.deepStrictEqual(r5.map((r) => r.status).sort(), ['posted', 'refused_closed_period', 'refused_closed_period', 'refused_closed_period']);
  const rows = R.runRows(plan, { communityId: 'c1', window: W, sources: [], actor: 'test', mode: 'post', results: r5 });
  assert.ok(rows.items.filter((i) => i.posting_status === 'refused_closed_period').every((i) => i.bucket === 'missing' && !i.journal_entry_id));
  n++; console.log('  ok  closed-period refusal recorded; the run row keeps it in (b) without an entry');

  // A plan that does not tie never posts.
  await assert.rejects(R.postMissing(fakeDb(), { ...plan, reconciliation: { ...plan.reconciliation, every_item_in_one_bucket: false } }, facts(), { actor: 'x' }), /does not tie/);
  n++; console.log('  ok  refuses to post a reconciliation that does not tie');

  // Real reports, when available locally: they must read cleanly and tie.
  const dir = process.env.VANTACA_RECEIPT_FIXTURES;
  if (dir && fs.existsSync(dir)) {
    const { pdfToLayoutText } = require('../lib/onboarding/pdf_layout');
    for (const f of fs.readdirSync(dir).filter((x) => /\.pdf$/i.test(x))) {
      const text = await pdfToLayoutText(fs.readFileSync(path.join(dir, f)));
      const id = V.identify(text); if (!id || !['vantaca_pay_payouts', 'deposit_register'].includes(id.type)) continue;
      const p = V.parse(id.type, text, A);
      const printed = id.type === 'vantaca_pay_payouts' ? p.printed.total_payout_cents : p.printed.total_cents;
      assert.deepStrictEqual(p.defects, [], f);
      assert.strictEqual(p.rows.reduce((s, r) => s + r.amount_cents, 0), printed, f);
      n++; console.log(`  ok  real report ties: ${f} (${p.rows.length} rows)`);
    }
  }
  console.log(`\n${n} passed`);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
