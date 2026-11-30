// tests/test_close_check_defects.js  (Ed 2026-11-29: close-check defects found closing a converted association)
// SYNTHETIC data only (the repo is public). In each case the books were right and the check was wrong; each check
// keeps its real protection:
//   1. A month that ends before the GL cutover runs only the conversion tie-out and the opening-position ties; the
//      operating controls are listed as "not applicable before cutover". A pre-cutover tie that fails still BLOCKs.
//   2. EXP-01 honours recorded corrections (journal_entry_corrections), including several entries reversed inside ONE
//      manual correcting entry, only when the correcting entry's lines bear the link out; two charges on different
//      accounts at the vendor are not duplicates; a conversion re-post carries its original's bill.
//   3. DATA-03 measures a schedule's backing as of the period end from its ledger lines (as PPD-01 does), and never
//      treats cash in transit (Undeposited Funds) as a deferral: by role, not by number.
//   4. A payment that counts on the as-of date but is applied only to bills that enter AP later is an unapplied vendor
//      prepayment on that date, so the point-in-time aging (AP-01) and the vendor rollforward (AP-03) tie the GL.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost'; process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const { evaluateClose, PRE_CUTOVER_CODES } = require('../lib/close/controls');
const RX = require('../lib/close/recurring_expense');
const ASOF = require('../lib/accounting/ap_as_of');
const VA = require('../lib/accounting/vendor_activity');
const G = require('../lib/close/gather');

let pass = 0; let fail = 0;
const check = (name, ok, detail) => { if (ok) { pass++; console.log(`  ok   ${name}`); } else { fail++; console.log(`  FAIL ${name}${detail ? `\n      ${detail}` : ''}`); } };
const by = (results, code) => results.find((r) => r.code === code) || {};

// ------------------------------------------------------------------ 1. periods before cutover
console.log('1. periods before the GL cutover');
const CID = '00000000-0000-4000-8000-0000000000c1';
const facts = (end, o = {}) => ({ period_start: `${end.slice(0, 8)}01`, period_end: end, counted_lines: 10, fingerprint: 'f',
  through_debits_cents: 1000, through_credits_cents: 1000, period_debits_cents: 0, period_credits_cents: 0,
  broken_entries: [], draft_entries: [], invalid_dates: [], backdated_into_closed: [], unbalanced_funds: [], voided_without_reversal: [], ...o });
const input = (end, o = {}) => ({
  community: { id: CID, gl_cutover_date: '2026-08-01' }, facts: facts(end),
  bank: { accounts: [{ id: 'a1', account_nickname: 'Operating', gl_account_number: '1000', is_active: true }], statements: [], recs: [], rec_items: [], gl_balances: { 1000: 500 } },
  ar: { as_of: end, aging_total_cents: 0, reconciliation: { tied: true, difference_cents: 0, gl_ar_cents: 0, prepaid: { subledger_cents: 0, gl_cents: 0 }, owners_in_credit: [] } },
  ap: { open_rows: [], gl_ap_cents: 0, ap_account_number: '2000', held: [] },
  recognition: { schedules: [], balance_accounts: [{ account_number: '1410', account_name: 'Prepaid Expenses', gl_balance_cents: 0, scheduled_remaining_cents: 611368 }] },
  conversion: { gate: { allowed: true, basis: 'onboarded', conversion: 'CONV-SYN-20260731' }, open_items: [] },
  sources: { requirements: [], homeowner: { applies: true, batches: [], mode: 'import' }, ap_exceptions: [], recurring_gaps: [], other_evidence: [] },
  ...o,
});
const jul = evaluateClose(input('2026-07-31'));
check('July (before an 8/1 cutover): no operating control blocks; CASH-01, DATA-01/02/03 are "not applicable before cutover"', jul.summary.block === 0
  && ['CASH-01', 'CASH-02', 'DATA-01', 'DATA-02', 'DATA-03'].every((c) => by(jul.results, c).status === 'PASS' && by(jul.results, c).not_applicable === 'before_cutover' && /Not applicable before cutover/.test(by(jul.results, c).explanation)),
  JSON.stringify(jul.results.filter((r) => r.status !== 'PASS').map((r) => [r.code, r.explanation])));
check('the operating controls are still listed (the month shows what was not checked) and counted', jul.summary.not_applicable > 0 && jul.results.length === evaluateClose(input('2026-08-31')).results.length && jul.scope.before_cutover === true);
check('the conversion tie-out and opening-position ties run before cutover', ['GL-01', 'AR-01', 'AP-01', 'CONV-01', 'CONV-02'].every((c) => by(jul.results, c).code && !by(jul.results, c).not_applicable));
const julBad = evaluateClose(input('2026-07-31', { ap: { open_rows: [{ id: 'i', balance_cents: 900 }], gl_ap_cents: 1000, ap_account_number: '2000', held: [] }, conversion: { gate: { allowed: false, reason: 'not onboarded' }, open_items: [] } }));
check('a pre-cutover opening tie that fails still BLOCKs (AP-01, CONV-01)', by(julBad.results, 'AP-01').status === 'BLOCK' && by(julBad.results, 'CONV-01').status === 'BLOCK');
const julUnbal = evaluateClose(input('2026-07-31', { facts: facts('2026-07-31', { through_credits_cents: 999 }) }));
check('an unbalanced converted ledger still BLOCKs GL-01 before cutover', by(julUnbal.results, 'GL-01').status === 'BLOCK');
const aug = evaluateClose(input('2026-08-31'));
check('August (on/after cutover) runs every operating control: CASH-01, DATA-02 and DATA-03 BLOCK as before', ['CASH-01', 'DATA-02', 'DATA-03'].every((c) => by(aug.results, c).status === 'BLOCK') && aug.summary.not_applicable === 0 && aug.scope.before_cutover === false);
check('no cutover date: every control runs', evaluateClose(input('2026-07-31', { community: { id: CID } })).summary.not_applicable === 0);
check('the pre-cutover set is the tie-outs only (no cash, data, cutoff, schedule-approval or recurring-expense control)', ![...PRE_CUTOVER_CODES].some((c) => /^(CASH|DATA|CUT|EXP|REC)-|^PPD-02$|^AP-0[24]$|^GL-0[345]$/.test(c)));

// ------------------------------------------------------------------ 2. EXP-01
console.log('2. EXP-01 duplicates: corrections, vendor accounts, re-posts');
const V = 'v-mud'; const PER = { period_start: '2026-08-01', period_end: '2026-08-31' };
const L = (je, ref, date, acct, cents, o = {}) => ({ id: `${je}-${acct}-${cents}`, je_id: je, reference: ref, posting_date: date, status: 'posted', void_reversal_je_id: null, reverses_je_id: null,
  source_module: 'manual', source_reference: null, account_number: acct, account_name: acct === '5205' ? 'Water' : 'Expense', amount_cents: cents, memo: 'Convenience fee', vendor_id: V, ...o });
// history: one water bill a month (so "bills once a month" applies), July-June
const hist = ['2026-03', '2026-04', '2026-05', '2026-06', '2026-07'].map((m, i) => L(`h${i}`, `JE-H${i}`, `${m}-15`, '5205', 47125, { memo: 'Water' }));
const fee = (je, n, acct) => L(je, `CONV-SYN-20260731-REPOST-JE-${n}`, '2026-08-01', '5205', 100, { vendor_account: acct, source_reference: `0000000${n}-0000-4000-8000-000000000000` });
const base = (o = {}) => ({ ...PER, vendors: { [V]: 'Synthetic Utility District' }, contracts: [], open_invoices: [], bank_drafts: [], accruals: { entries: [], releases: [] }, deferred_invoice_ids: [], deferred_je_ids: [], corrections: [], ...o });
const dups = (f) => RX.analyzeRecurringExpenses(f).findings.filter((x) => x.kind === 'DUPLICATE');
const twoSame = [...hist, fee('f1', 1, 'ACCT-1'), fee('f2', 2, 'ACCT-1')];
check('control: two $1.00 re-posted fees on the SAME vendor account, nothing reverses them: DUPLICATE BLOCK', dups(base({ lines: twoSame })).length === 1 && dups(base({ lines: twoSame }))[0].severity === 'BLOCK');
const twoAccts = [...hist, fee('f1', 1, 'ACCT-1'), fee('f2', 2, 'ACCT-2')];
check('two $1.00 fees on DIFFERENT vendor account numbers are separate charges, not duplicates', dups(base({ lines: twoAccts })).length === 0);
check('a fee with no vendor account still compares (the protection is not weakened by a missing account)', dups(base({ lines: [...hist, fee('f1', 1, 'ACCT-1'), fee('f2', 2, null)] })).length === 1);
// one manual correcting entry reverses both fees
const corr = [L('c1', 'JE-C1', '2026-08-01', '5205', -100), L('c1', 'JE-C1', '2026-08-01', '5205', -100, { id: 'c1-b' })];
const links = [{ original_je_id: 'f1', corrected_je_id: 'f1', correcting_je_id: 'c1' }, { original_je_id: 'f2', corrected_je_id: 'f2', correcting_je_id: 'c1' }];
check('both fees reversed inside ONE manual correcting entry linked as their correction: no duplicate', dups(base({ lines: [...twoSame, ...corr], corrections: links })).length === 0);
check('the same correcting entry WITHOUT the correction link reverses nothing: still a duplicate', dups(base({ lines: [...twoSame, ...corr] })).length === 1);
check('a link the correcting entry\'s lines do not bear out (it reverses only one fee) is not honoured', dups(base({ lines: [...twoSame, corr[0]], corrections: links })).length === 1);
const lateCorr = corr.map((l) => ({ ...l, posting_date: '2026-09-02' }));
check('a correction dated after the month does not clear the month (it carries both)', dups(base({ lines: [...twoSame, ...lateCorr], corrections: links })).length === 1);
const map = RX.honouredCorrections(links, [...twoSame, ...corr]);
check('honouredCorrections names each corrected entry and its correcting entry', map.get('f1') && map.get('f1').correcting_je_id === 'c1' && map.get('f2') && map.size === 2);
const orig = L('o1', 'JE-O1', '2026-07-28', '5205', 100, { status: 'posted' }); const rep = fee('f1', 1, 'ACCT-1'); rep.source_reference = 'o1';
check('a link naming the conversion original resolves to its live re-post', RX.honouredCorrections([{ original_je_id: 'o1', correcting_je_id: 'c1' }], [orig, rep, corr[0]], new Map([['o1', 'f1']])).has('f1'));
const recBill = (je, ref, inv, num) => L(je, ref, '2026-08-01', '5030', 10000, { vendor_id: 'v-web', memo: 'Monthly website maintenance', ap_invoice_id: inv, invoice_number: num });
const webHist = ['2026-04', '2026-05', '2026-06'].map((m, i) => L(`w${i}`, `JE-W${i}`, `${m}-01`, '5030', 10000, { vendor_id: 'v-web', memo: 'Monthly website maintenance' }));
check('a re-posted prior-month bill that carries its own bill number is not a duplicate of the month\'s bill', dups(base({ vendors: { 'v-web': 'Synthetic Web Co' }, lines: [...webHist, recBill('r1', 'CONV-SYN-REPOST-JE-1', 'inv-jul', 'W-0731'), recBill('b1', 'JE-B1', 'inv-aug', 'W-0831')] })).length === 0);
check('...but without its bill (the old read) the same pair reads as a duplicate', dups(base({ vendors: { 'v-web': 'Synthetic Web Co' }, lines: [...webHist, recBill('r1', 'CONV-SYN-REPOST-JE-1', null, null), recBill('b1', 'JE-B1', 'inv-aug', 'W-0831')] })).length === 1);

// ------------------------------------------------------------------ 3 + 4: the gathers, on an in-memory database
function fakeDb(tables) {
  const get = (row, col) => col.split('.').reduce((o, k) => (o == null ? undefined : o[k]), row);
  return {
    from(t) {
      const fs = []; let lim = null; let rng = null; let single = false;
      const q = {
        select() { return q; }, order() { return q; },
        eq(c, v) { fs.push((r) => get(r, c) === v); return q; }, neq(c, v) { fs.push((r) => get(r, c) !== v); return q; },
        in(c, vs) { fs.push((r) => vs.includes(get(r, c))); return q; },
        gte(c, v) { fs.push((r) => get(r, c) != null && String(get(r, c)) >= String(v)); return q; }, lte(c, v) { fs.push((r) => get(r, c) != null && String(get(r, c)) <= String(v)); return q; },
        limit(n) { lim = n; return q; }, range(a, b) { rng = [a, b]; return q; }, single() { single = true; return q; },
        then(res, rej) {
          let rows = (tables[t] || []).filter((r) => fs.every((f) => f(r)));
          if (rng) rows = rows.slice(rng[0], rng[1] + 1); else if (lim) rows = rows.slice(0, lim);
          return Promise.resolve({ data: single ? rows[0] || null : rows, error: null }).then(res, rej);
        },
      };
      return q;
    },
  };
}

(async () => {
  console.log('3. DATA-03: backing as of the period end; cash in transit is not a deferral');
  const C = 'c-syn';
  const coa = [['a1410', '1410', 'Prepaid Expenses', 'asset'], ['a1020', '1020', 'Undeposited Funds', 'asset'], ['a1000', '1000', 'Operating Cash', 'asset'], ['a6100', '6100', 'Insurance', 'expense']]
    .map(([id, n, nm, t]) => ({ id, community_id: C, account_number: n, account_name: nm, account_type: t, account_subtype: 'current_asset', is_active: true }));
  const jes = [['jPol', '2026-09-03'], ['jR9', '2026-09-30'], ['jDep', '2026-08-20']].map(([id, d]) => ({ id, community_id: C, posting_date: d, status: 'posted', void_reversal_je_id: null }));
  const lines = [
    { id: 'l1', account_id: 'a1410', debit_cents: 611368, credit_cents: 0, journal_entries: jes[0] }, { id: 'l2', account_id: 'a6100', debit_cents: 0, credit_cents: 611368, journal_entries: jes[0] },
    { id: 'l3', account_id: 'a1410', debit_cents: 0, credit_cents: 26800, journal_entries: jes[1] }, { id: 'l4', account_id: 'a1020', debit_cents: 11923, credit_cents: 0, journal_entries: jes[2] },
  ].map((l) => ({ ...l, journal_entry_id: l.journal_entries.id }));
  const tables = {
    chart_of_accounts: coa, journal_entry_lines: lines, journal_entries: jes,
    // a 13-month policy whose premium is booked 9/3 (no source entry on the schedule), recognized from September
    recognition_schedules: [{ id: 's-pol', community_id: C, description: 'Property policy (synthetic)', schedule_type: 'prepaid_expense', balance_account_number: '1410', recognize_amount_cents: 611368, status: 'active', source_journal_entry_id: null }],
    recognition_schedule_periods: [], recognition_postings: [{ schedule_id: 's-pol', period_month: '2026-09-01', amount_cents: 26800, kind: 'recognition', reversed_by_posting_id: null }],
    gl_subledger_details: [{ id: 'd1', community_id: C, recognition_schedule_id: 's-pol', journal_entry_id: 'jPol', amount_cents: 611368 }, { id: 'd2', community_id: C, recognition_schedule_id: 's-pol', journal_entry_id: 'jR9', amount_cents: -26800 }],
    community_account_roles: [{ community_id: C, role: 'undeposited_funds', account_id: 'a1020' }, { community_id: C, role: 'operating_cash', account_id: 'a1000' }],
    bank_accounts: [{ id: 'ba', community_id: C, gl_account_number: '1000' }],
  };
  const tbd = require('../lib/accounting/trial_balance_detail');
  const realLoad = tbd.loadAccountLines;
  tbd.loadAccountLines = async (sb, cid, accountId) => lines.filter((l) => l.account_id === accountId);
  const jul = await G._parts.gatherRecognition(fakeDb(tables), C, { id: 'p7', period_start: '2026-07-01', period_end: '2026-07-31' });
  const julP = jul.balance_accounts.find((b) => b.account_number === '1410');
  check('7/31: a policy schedule whose premium is booked 9/3 backs nothing ($0.00 balance, $0.00 backing)', julP && julP.gl_balance_cents === 0 && julP.scheduled_remaining_cents === 0, JSON.stringify(julP));
  const sep = await G._parts.gatherRecognition(fakeDb(tables), C, { id: 'p9', period_start: '2026-09-01', period_end: '2026-09-30' });
  const sepP = sep.balance_accounts.find((b) => b.account_number === '1410');
  check('9/30: backing equals what the schedule\'s lines carry at 9/30 (premium less September), as PPD-01 measures it', sepP.gl_balance_cents === 611368 - 26800 && sepP.scheduled_remaining_cents === 611368 - 26800, JSON.stringify(sepP));
  check('Undeposited Funds (role undeposited_funds) is never a deferral candidate, whatever its name', !sep.balance_accounts.some((b) => b.account_number === '1020') && !jul.balance_accounts.some((b) => b.account_number === '1020'));
  const renamed = { ...tables, chart_of_accounts: coa.map((a) => (a.id === 'a1020' ? { ...a, account_number: '1099' } : a)) };
  const ren = await G._parts.gatherRecognition(fakeDb(renamed), C, { id: 'p9', period_start: '2026-09-01', period_end: '2026-09-30' });
  check('...excluded by its role, not its number (renumbered, still excluded)', !ren.balance_accounts.some((b) => b.account_number === '1099'));
  const noRole = { ...tables, community_account_roles: [] };
  const nr = await G._parts.gatherRecognition(fakeDb(noRole), C, { id: 'p9', period_start: '2026-09-01', period_end: '2026-09-30' });
  check('control: without its role the same account is still a candidate (the exclusion is the role, nothing else)', nr.balance_accounts.some((b) => b.account_number === '1020'));
  const dataCheck = (rec, end) => by(evaluateClose({ ...input(end), recognition: rec }).results, 'DATA-03');
  check('DATA-03 PASSes at 9/30 on the as-of backing; an unscheduled amount in the account still BLOCKs', dataCheck(sep, '2026-09-30').status === 'PASS'
    && dataCheck({ ...sep, balance_accounts: sep.balance_accounts.map((b) => (b.account_number === '1410' ? { ...b, gl_balance_cents: b.gl_balance_cents + 9511 } : b)) }, '2026-09-30').status === 'BLOCK');
  tbd.loadAccountLines = realLoad;

  console.log('4. AP: a payment before its bills enter AP is an unapplied vendor prepayment');
  const inv = [{ id: 'bOct', vendor_id: 'v', vendor_invoice_number: 'OCT-1', invoice_date: '2026-10-05', total_cents: 500000, status: 'paid', posting_journal_entry_id: 'jOct' },
    { id: 'bNov', vendor_id: 'v', vendor_invoice_number: 'NOV-1', invoice_date: '2026-11-03', total_cents: 263318, status: 'paid', posting_journal_entry_id: 'jNov' }];
  const jesById = { jOct: { id: 'jOct', reference: 'JE-1', posting_date: '2026-10-05', status: 'posted' }, jNov: { id: 'jNov', reference: 'JE-2', posting_date: '2026-11-03', status: 'posted' } };
  const apps = [{ id: 'a1', payment_id: 'p1', invoice_id: 'bNov', applied_cents: 263318 }];
  const pays = { p1: { id: 'p1', payment_date: '2026-10-28', status: 'completed' } };
  const oct = ASOF.openApAsOf({ invoices: inv, jesById, applications: apps, paymentsById: pays, asOf: '2026-10-31' });
  const total = oct.reduce((t, r) => t + r.balance_cents, 0);
  check('10/31: the October bill is open and the payment on the November bill is a -$2,633.18 prepayment row; the aging nets to the GL', total === 500000 - 263318
    && oct.some((r) => r.kind === 'vendor_prepayment' && r.balance_cents === -263318 && r.total_cents - r.amount_paid_cents === -263318 && /NOV-1/.test(r.vendor_invoice_number)), JSON.stringify(oct));
  check('AP-01 ties with the prepayment (GL 2000 = open bills - prepayment)', by(evaluateClose({ ...input('2026-10-31'), ap: { open_rows: oct, gl_ap_cents: 500000 - 263318, ap_account_number: '2000', held: [] } }).results, 'AP-01').status === 'PASS');
  const nov = ASOF.openApAsOf({ invoices: inv, jesById, applications: apps, paymentsById: pays, asOf: '2026-11-30' });
  check('11/30: once the bill is in AP the payment is applied to it; no prepayment row remains', !nov.some((r) => r.kind === 'vendor_prepayment') && nov.reduce((t, r) => t + r.balance_cents, 0) === 500000);
  check('before the payment date there is no prepayment', !ASOF.openApAsOf({ invoices: inv, jesById, applications: apps, paymentsById: pays, asOf: '2026-10-20' }).some((r) => r.kind === 'vendor_prepayment'));
  const voidedPay = { p1: { ...pays.p1, status: 'voided', void_date: '2026-10-29' } };
  check('a payment voided on/before the date is no prepayment', !ASOF.openApAsOf({ invoices: inv, jesById, applications: apps, paymentsById: voidedPay, asOf: '2026-10-31' }).some((r) => r.kind === 'vendor_prepayment'));
  const unrecorded = inv.map((i) => (i.id === 'bNov' ? { ...i, posting_journal_entry_id: null } : i));
  check('a payment on a bill never recorded in the GL is NOT turned into a prepayment (that difference stays visible)', !ASOF.openApAsOf({ invoices: unrecorded, jesById, applications: apps, paymentsById: pays, asOf: '2026-10-31' }).some((r) => r.kind === 'vendor_prepayment'));

  // the vendor rollforward (AP-03) across October and November
  const AP = 'ap'; const EXP = 'exp'; const CASH = 'cash';
  const je = (id, reference, posting_date, o = {}) => ({ id, reference, posting_date, status: 'posted', reverses_je_id: null, void_reversal_je_id: null, source_module: 'manual', source_reference: null, description: reference, ...o });
  const ln = (id, journal_entry_id, account_id, debit_cents, credit_cents, vendor_id = null) => ({ id, journal_entry_id, account_id, debit_cents, credit_cents, vendor_id, memo: null });
  const F = () => ({
    community: { id: 'c', name: 'Synthetic Association', gl_cutover_date: '2026-08-01' },
    coa: [{ id: AP, account_number: '2000', account_name: 'Accounts Payable', account_type: 'liability', fund_id: 'f' }, { id: EXP, account_number: '5200', account_name: 'Landscape', account_type: 'expense', fund_id: 'f' }, { id: CASH, account_number: '1000', account_name: 'Operating Cash', account_type: 'asset', account_subtype: 'cash', fund_id: 'f' }],
    funds: [{ id: 'f', fund_code: 'OPR' }],
    jes: [je('jOct', 'JE-1', '2026-10-05', { source_module: 'ap_invoice' }), je('jNov', 'JE-2', '2026-11-03', { source_module: 'ap_invoice' }), je('jP', 'JE-3', '2026-10-28', { source_module: 'payment_intake' })],
    invoices: inv.map((i) => ({ ...i, amount_paid_cents: i.id === 'bNov' ? 263318 : 0, received_at: `${i.invoice_date}T12:00:00Z` })),
    lines: [], approvals: [], documents: [],
    payments: [{ id: 'p1', vendor_id: 'v', payment_date: '2026-10-28', amount_cents: 263318, payment_method: 'ach', posting_journal_entry_id: 'jP', status: 'completed' }],
    applications: apps, credits: [], restorations: [], attachments: [], closeouts: [], intake: [],
    apAcct: { id: AP, account_number: '2000' },
    apLines: [ln('l1', 'jOct', AP, 0, 500000, 'v'), ln('l2', 'jNov', AP, 0, 263318, 'v'), ln('lp', 'jP', AP, 263318, 0, 'v')],
    payable: [], vendorLines: [], entryLines: [], bankAccounts: [], imports: [], bankTxns: [], recs: [], recItems: [], clearing: [],
    vendors: [{ id: 'v', name: 'Synthetic Landscaping' }], expense: { error: 'not loaded in this test' },
  });
  const ro = VA.build(F(), { from: '2026-10-01', to: '2026-10-31' });
  const rfo = ro.vendors[0].rollforward;
  check('October rollforward: 0 + invoice 5,000.00 - prepayment 2,633.18 = 2,366.82, ties GL 2000', rfo.ending_cents === 500000 - 263318 && rfo.ties && rfo.payments_cents === -263318 && ro.control.ending.ties && ro.control.unexplained_cents === 0, JSON.stringify({ rfo, c: ro.control.ending }));
  const rn = VA.build(F(), { from: '2026-11-01', to: '2026-11-30' });
  const rfn = rn.vendors[0].rollforward;
  check('November rollforward: beginning 2,366.82 (the prepayment carried in) + bill 2,633.18 = 5,000.00, no payment counted twice; ties at both ends', rfn.beginning_cents === 500000 - 263318 && rfn.invoices_cents === 263318 && rfn.payments_cents === 0 && rfn.ending_cents === 500000 && rfn.ties
    && rn.control.beginning.ties && rn.control.ending.ties, JSON.stringify({ rfn, b: rn.control.beginning, e: rn.control.ending }));
  check('the bill shows the prepayment it carried at the end of October', ro.vendors[0].invoices.find((i) => i.invoice_id === 'bNov').prepayment_cents === 263318);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
