// tests/test_gl_activity.js — the one authoritative reporting source (lib/accounting/gl_activity.js)
// and the cross-report consistency check (lib/accounting/report_consistency.js), on a SYNTHETIC
// converted association (the repo is public). Offline.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost'; process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const GA = require('../lib/accounting/gl_activity');
const FS = require('../lib/accounting/financial_statements');
const RC = require('../lib/accounting/report_consistency');
let pass = 0, fail = 0;
const check = (n, c, x = '') => { if (c) { pass++; console.log('  ok  ', n); } else { fail++; console.log('  FAIL', n, x); } };

// ---- fixture: two funds; a 7/31 conversion opening entry carrying Jan-Jul income and expense;
// a conversion re-post dated 8/01; a reversal of a pre-cutover entry; an expense account used in
// both funds; an entry straight to fund balance; a superseded legacy import and a voided entry.
const OPR = 'f-opr', RES = 'f-res';
const A = (id, n, type, fund, name) => ({ id, account_number: n, account_name: name || n, account_type: type, normal_balance: ['asset', 'expense'].includes(type) ? 'debit' : 'credit', fund_id: fund, is_active: true, is_summary: false, account_funds: { fund_code: fund === OPR ? 'OPR' : 'RES' } });
const coa = [A('cash', '1000', 'asset', OPR, 'Operating cash'), A('rcash', '1100', 'asset', RES, 'Reserve cash'), A('ap', '2000', 'liability', OPR), A('fb', '3050', 'equity', OPR, 'Fund balance'),
  A('asmt', '4000', 'revenue', OPR, 'Assessments'), A('int', '4100', 'revenue', RES, 'Interest'), A('lawn', '5000', 'expense', OPR, 'Landscape'), A('rep', '5500', 'expense', OPR, 'Repairs')];
const funds = [{ id: OPR, fund_code: 'OPR', fund_name: 'Operating' }, { id: RES, fund_code: 'RES', fund_name: 'Reserve' }];
const periods = []; for (let m = 1; m <= 12; m++) periods.push({ fiscal_year: 2026, period_type: 'monthly', period_start: `2026-${String(m).padStart(2, '0')}-01`, period_end: new Date(Date.UTC(2026, m, 0)).toISOString().slice(0, 10) });
let n = 0; const lines = [];
const je = (ref, date, module, ls, x = {}) => { const id = `je${++n}`; const j = { id, community_id: 'c', posting_date: date, status: x.status || 'posted', void_reversal_je_id: x.void_rev || null, source_module: module, reference: ref, reverses_je_id: x.reverses || null, prior_period_through: x.prior || null };
  ls.forEach(([acct, d, c, fund], i) => lines.push({ id: `${id}-${i}`, journal_entry_id: id, line_number: i + 1, account_id: acct, fund_id: fund || null, debit_cents: d, credit_cents: c, journal_entries: j })); return id; };
je('CONV-X-20260731-OPEN-OPR', '2026-07-31', 'opening_entry', [['cash', 3000000, 0], ['lawn', 4000000, 0], ['asmt', 0, 7000000]]);
je('CONV-X-20260731-OPEN-RES', '2026-07-31', 'opening_entry', [['rcash', 500000, 0, RES], ['int', 0, 20000, RES], ['fb', 0, 480000, RES]]);
const pre = je('JE-2026-00100', '2026-07-20', 'ap_invoice', [['rep', 30000, 0], ['ap', 0, 30000]], { status: 'superseded' });
je('CONV-X-20260731-REPOST-JE-2026-00169', '2026-08-01', 'manual', [['lawn', 50000, 0], ['ap', 0, 50000]]);
je('AUG-ASMT', '2026-08-01', 'assessment_billing', [['cash', 1000000, 0], ['asmt', 0, 1000000]]);
je('AUG-LAWN', '2026-08-15', 'ap_invoice', [['lawn', 400000, 0], ['cash', 0, 400000]]);
je('AUG-RES-REPAIR', '2026-08-20', 'ap_invoice', [['lawn', 25000, 0, RES], ['rcash', 0, 25000, RES]]);   // the same expense account, Reserve fund
je('JE-2026-00500', '2026-09-05', 'reversal', [['ap', 30000, 0], ['rep', 0, 30000]], { reverses: pre });   // reverses a pre-cutover entry
je('SEP-ASMT', '2026-09-01', 'assessment_billing', [['cash', 1100000, 0], ['asmt', 0, 1100000]]);
je('SEP-LAWN', '2026-09-15', 'ap_invoice', [['lawn', 500000, 0], ['cash', 0, 500000]]);
je('SEP-FB-ADJ', '2026-09-30', 'manual', [['cash', 2500, 0], ['fb', 0, 2500]]);   // straight to fund balance
je('LEGACY', '2026-03-31', 'vantaca_import', [['cash', 500000, 0], ['asmt', 0, 500000]], { status: 'superseded' });
const counted = lines.filter((l) => l.journal_entries.status === 'posted' || (l.journal_entries.status === 'voided' && l.journal_entries.void_reversal_je_id));
const SP = require('../lib/accounting/statement_periods');
const windows = SP.buildWindows([{ id: 'je1', reference: 'CONV-X-20260731-OPEN-OPR', posting_date: '2026-07-31' }, { id: 'je2', reference: 'CONV-X-20260731-OPEN-RES', posting_date: '2026-07-31' }],
  counted.filter((l) => l.journal_entries.source_module === 'opening_entry').map((l) => ({ journal_entry_id: l.journal_entry_id, account_id: l.account_id })), new Map(coa.map((a) => [a.id, a.account_type])));
const ledger = GA.makeLedger({ community_id: 'c', coa, funds, periods, windows, lines: counted, splitPrior: true, priorReversed: new Set([pre]) });
const tbInputs = { accounts: coa, funds, lines };

(async () => {
  console.log('components');
  const L = (ref) => counted.find((l) => l.journal_entries.reference === ref);
  check('a conversion opening entry line is the rollover', GA.componentOf(L('CONV-X-20260731-OPEN-OPR'), ledger) === 'rollover');
  check('a conversion re-post is prior-period activity', GA.componentOf(L('CONV-X-20260731-REPOST-JE-2026-00169'), ledger) === 'prior_period');
  check('a reversal of a pre-cutover entry is prior-period activity', GA.componentOf(L('JE-2026-00500'), ledger) === 'prior_period');
  check('an ordinary entry is the period\'s own activity', GA.componentOf(L('AUG-LAWN'), ledger) === 'activity');
  check('the fiscal year starts at the earliest monthly period of its fiscal year (Jan 1 when there are no periods)', GA.fiscalYearStart(periods, '2026-09-30') === '2026-01-01' && GA.fiscalYearStart([], '2027-03-31') === '2027-01-01'
    && GA.fiscalYearStart([{ fiscal_year: 2027, period_type: 'monthly', period_start: '2026-07-01', period_end: '2026-07-31' }, { fiscal_year: 2027, period_type: 'monthly', period_start: '2026-08-01', period_end: '2026-08-31' }], '2026-08-15') === '2026-07-01');

  console.log('the conversion rollover: its own column, included once, never a month');
  const aug = GA.periodTotals(ledger, GA.periodActivity(ledger, '2026-08-01', '2026-08-31'));
  check('August activity is August\'s own (no rollover, the re-post beside it)', aug.revenue.activity === 1000000 && aug.expense.activity === 425000 && aug.expense.prior_period === 50000 && aug.net.rollover === 0, JSON.stringify(aug));
  const jul = GA.periodActivity(ledger, '2026-07-01', '2026-07-31');
  check('July (inside the window) is not available, and never carries the Jan-Jul lump', jul.status === 'not_available' && !GA.periodTotals(ledger, jul).revenue.rollover);
  const ytd = GA.periodTotals(ledger, GA.periodActivity(ledger, '2026-01-01', '2026-09-30'));
  check('YTD includes the rollover exactly once', ytd.revenue.rollover === 7020000 && ytd.expense.rollover === 4000000 && ytd.revenue.total === 7020000 + 2100000, JSON.stringify(ytd.revenue));
  check('the superseded legacy import never counts', ytd.revenue.activity === 2100000);

  console.log('reports read the one source');
  const is = await FS.incomeStatement({ community_id: 'c', period_start: '2026-08-01', period_end: '2026-08-31', _ledger: ledger });
  check('income statement: current period, prior-period, YTD activity, rollover and YTD total are separate', is.totals.period.activity.net_income_cents === 575000 && is.totals.period.prior_period.net_income_cents === -50000
    && is.totals.ytd.rollover.net_income_cents === 3020000 && is.totals.ytd.net_income_cents === 3020000 + 575000 - 50000, JSON.stringify(is.totals));
  const lawn = is.by_account.expenses.find((r) => r.account_number === '5000');
  check('one row per GL account: 5000 in two funds is one row, each fund in its column, the consolidated total', is.by_account.expenses.filter((r) => r.account_number === '5000').length === 1
    && lawn.by_fund.OPR.period_activity_cents === 400000 && lawn.by_fund.RES.period_activity_cents === 25000 && lawn.period_activity_cents === 425000, JSON.stringify(lawn));
  check('the income statement reports its fiscal year start', is.fiscal_year_start === '2026-01-01');
  const bva = await FS.budgetVsActual({ community_id: 'c', period_end: '2026-08-31', _ledger: ledger, _budget: { budget: null, lines: [] } });
  const r4000 = bva.by_account.find((r) => r.account_number === '4000');
  check('budget vs actual: month actual = activity, YTD actual = total with the rollover once', r4000.mtd_actual_cents === 1000000 && r4000.ytd_actual_cents === 8000000 && r4000.ytd_carryforward_cents === 7000000);
  const r12 = await FS.rollingIncomeStatement({ community_id: 'c', end_date: '2026-09-30', months: 12, _ledger: ledger });
  check('rolling 12: month columns are activity; prior-period and rollover are their own columns; the total includes both once',
    r12.monthly.find((m) => m.month === '2026-08').net_cents === 575000 && r12.prior_period.net_cents === -50000 + 30000 && r12.carryforward.net_cents === 3020000, JSON.stringify({ p: r12.prior_period, c: r12.carryforward }));
  const bs = await FS.balanceSheet({ community_id: 'c', as_of_date: '2026-09-30', _ledger: ledger });
  check('balance sheet: balances, and its current-year net is the income statement YTD net', bs.totals.balanced && bs.totals.current_year_net_income_cents === ytd.net.total, JSON.stringify(bs.totals));
  check('balance sheet one row per GL account (3050 in two funds is one row)', bs.by_account.equity.filter((r) => r.account_number === '3050').length === 1);

  console.log('consolidateByAccount');
  const c = GA.consolidateByAccount([{ account_id: 'a', account_number: '1', fund_code: 'OPR', x: 5 }, { account_id: 'a', account_number: '1', fund_code: 'RES', x: 7 }, { account_id: 'b', account_number: '2', fund_code: 'OPR', x: null }], ['x']);
  check('per-fund amounts in by_fund, the total summed, "not available" stays null', c.length === 2 && c[0].x === 12 && c[0].by_fund.OPR.x === 5 && c[0].by_fund.RES.x === 7 && c[1].x === null);

  console.log('cross-report consistency (CI): every comparable amount agrees to the cent');
  const r = await RC.checkCommunity({ ledger, tbInputs, monthEnds: ['2026-08-31', '2026-09-30'] });
  check('no comparison differs', r.failures.length === 0, JSON.stringify(r.failures));
  check('the fund-balance roll is explained by the direct fund-balance entry, never a failure', r.explained.some((x) => x.month_end === '2026-09-30' && x.explained_by.references.includes('SEP-FB-ADJ') && x.explained_by.direct_fund_balance_cents === 2500));
  check('every check ran (IS, BvA, rolling, TB, BS and the roll)', ['ytd', 'tb', 'bs_ni', 'month', 'month_prior', 'month_rolling', 'rolling', 'balanced', 'roll'].every((code) => r.months[0].results.some((x) => x.code === code)));
  // the check catches a report that drifts
  const broken = { ...ledger, lines: ledger.lines.filter((l) => l.journal_entries.reference !== 'AUG-LAWN') };
  const tbOnly = await RC.checkCommunity({ ledger: broken, tbInputs, monthEnds: ['2026-08-31'] });
  check('a report reading different lines than the trial balance fails the check', tbOnly.failures.some((f) => f.code === 'tb'));
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
