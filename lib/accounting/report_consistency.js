// ============================================================================
// lib/accounting/report_consistency.js  (Ed 2026-11-29: comparable amounts must agree)
// ----------------------------------------------------------------------------
// For one association and a list of month ends, runs every report on the SAME
// loaded ledger (lib/accounting/gl_activity) and the trial balance on its own
// loader, and checks, to the cent:
//   ytd       income statement YTD net = budget vs actual YTD actual net
//   tb        = trial balance revenue/expense for the fiscal year (cumulative at the
//               month end less cumulative before the fiscal year start)
//   bs_ni     = the balance sheet's current-year net income (and per fund)
//   month     income statement current-period activity = budget vs actual month actual
//             = the rolling 12-month month column; prior-period adjustments agree
//   rolling   rolling 12-month total = the income statement over the same 12 months
//   balanced  balance sheet assets = liabilities + equity
//   roll      fund balance roll: equity change over the month = the month's net income
//             + entries posted straight to fund-balance accounts (reported as
//             "explained", with their references, never as a failure)
// A comparison an amount cannot make (a month not available in trustEd) is skipped and
// named, never counted as a match.
// ============================================================================
const GA = require('./gl_activity');
const FS = require('./financial_statements');
const TBD = require('./trial_balance_detail');

const day = (d) => String(d).slice(0, 10);
const dayBefore = (d) => { const t = new Date(`${d}T12:00:00Z`); t.setUTCDate(t.getUTCDate() - 1); return t.toISOString().slice(0, 10); };
const monthStart = (e) => `${e.slice(0, 7)}-01`;
const lastOfPrev = (e) => dayBefore(monthStart(e));

// Revenue less expense from trial balance rows, overall and by fund code.
function tbNet(tb) {
  const out = { net: 0, by_fund: {} };
  for (const r of tb.rows || []) {
    if (r.account_type !== 'revenue' && r.account_type !== 'expense') continue;
    const v = (r.total_credits_cents || 0) - (r.total_debits_cents || 0);   // revenue +, expense -
    out.net += v; const fc = r.fund_code || '—'; out.by_fund[fc] = (out.by_fund[fc] || 0) + v;
  }
  return out;
}
const bvaNet = (rows, k) => { let n = 0; for (const r of rows) { const v = r[k]; if (v === null || v === undefined) return null; n += (r.account_type === 'revenue' ? 1 : -1) * Number(v); } return n; };

async function checkMonth({ ledger, tbInputs, monthEnd, budget = { budget: null, lines: [] } }) {
  const E = day(monthEnd);
  const results = [];
  const eq = (code, label, a, b, extra = {}) => {
    if (a === null || a === undefined || b === null || b === undefined) { results.push({ code, label, status: 'skipped', a, b, why: 'not available in trustEd for this period', ...extra }); return; }
    results.push({ code, label, status: a === b ? 'pass' : 'fail', a, b, diff: a - b, ...extra });
  };
  const is = await FS.incomeStatement({ community_id: ledger.community_id, period_start: monthStart(E), period_end: E, _ledger: ledger });
  const bva = await FS.budgetVsActual({ community_id: ledger.community_id, period_end: E, _ledger: ledger, _budget: budget });
  const r12 = await FS.rollingIncomeStatement({ community_id: ledger.community_id, end_date: E, months: 12, _ledger: ledger });
  const is12 = await FS.incomeStatement({ community_id: ledger.community_id, period_start: r12.from_date, period_end: E, _ledger: ledger });
  const bs = await FS.balanceSheet({ community_id: ledger.community_id, as_of_date: E, _ledger: ledger });
  const bsPrev = await FS.balanceSheet({ community_id: ledger.community_id, as_of_date: lastOfPrev(E), _ledger: ledger });
  const fys = ledger.fiscalYearStart(E);
  const tbEnd = tbNet(TBD.scopedTrialBalance({ ...tbInputs, end: E }));
  const tbBefore = tbNet(TBD.scopedTrialBalance({ ...tbInputs, end: dayBefore(fys) }));

  const ytdNet = is.totals.ytd.net_income_cents;
  eq('ytd', 'Income statement YTD net = budget vs actual YTD actual', ytdNet, bvaNet(bva.rows, 'ytd_actual_cents'));
  eq('tb', 'Income statement YTD net = trial balance revenue less expense for the fiscal year', ytdNet, tbEnd.net - tbBefore.net);
  eq('bs_ni', 'Income statement YTD net = balance sheet current-year net income', ytdNet, bs.totals.current_year_net_income_cents);
  for (const f of is.funds) {
    const isF = ((is.fund_totals[f.fund_code] || {}).ytd || {}).net_income_cents;
    eq('bs_ni_fund', `YTD net by fund (${f.fund_code}): income statement = balance sheet`, isF ?? null, (bs.fund_totals[f.fund_code] || {}).net_income_cents ?? 0, { fund_code: f.fund_code });
    eq('tb_fund', `YTD net by fund (${f.fund_code}): income statement = trial balance`, isF ?? null, (tbEnd.by_fund[f.fund_code] || 0) - (tbBefore.by_fund[f.fund_code] || 0), { fund_code: f.fund_code });
  }
  const mAct = is.totals.period.activity.net_income_cents;
  eq('month', 'Current-period activity: income statement = budget vs actual month actual', mAct, bvaNet(bva.rows, 'mtd_actual_cents'));
  eq('month_prior', 'Prior-period adjustments in the month: income statement = budget vs actual', is.totals.period.prior_period.net_income_cents, bvaNet(bva.rows, 'mtd_prior_period_cents'));
  const rm = r12.monthly.find((m) => m.month === E.slice(0, 7));
  eq('month_rolling', 'Current-period activity: income statement = rolling 12-month month column', mAct, rm ? rm.net_cents : null);
  eq('rolling', 'Rolling 12-month total = income statement over the same 12 months', r12.totals.net_cents, is12.totals.period.net_income_cents);
  results.push({ code: 'balanced', label: 'Balance sheet balances', status: bs.totals.balanced ? 'pass' : 'fail', a: bs.totals.assets_cents, b: bs.totals.total_liabilities_and_equity_cents, diff: bs.totals.difference_cents });

  // Fund balance roll: equity(E) - equity(prior month end) - month net = entries straight to fund-balance accounts.
  const sameYear = ledger.fiscalYearStart(lastOfPrev(E)) === fys;
  const direct = []; let directCents = 0;
  for (const l of ledger.lines) {
    const a = ledger.accountById.get(l.account_id); const d = day(l.journal_entries.posting_date);
    if (!a || a.account_type !== 'equity' || d < monthStart(E) || d > E) continue;
    const v = (Number(l.credit_cents) || 0) - (Number(l.debit_cents) || 0);
    if (!v) continue;
    directCents += v; const ref = l.journal_entries.reference; if (ref && !direct.includes(ref)) direct.push(ref);
  }
  const monthNet = is.totals.period.net_income_cents;
  if (!sameYear || monthNet === null) results.push({ code: 'roll', label: 'Fund balance roll', status: 'skipped', why: sameYear ? 'the month is not available in trustEd' : 'the month opens a new fiscal year' });
  else {
    const residual = (bs.totals.equity_cents - bsPrev.totals.equity_cents) - monthNet;
    const status = residual === 0 ? 'pass' : residual === directCents ? 'explained' : 'fail';
    results.push({ code: 'roll', label: 'Fund balance roll: equity change = month net income + direct fund-balance entries', status, a: bs.totals.equity_cents - bsPrev.totals.equity_cents, b: monthNet,
      diff: residual, explained_by: status === 'explained' ? { direct_fund_balance_cents: directCents, references: direct } : null });
  }
  return { month_end: E, fiscal_year_start: fys, results };
}

async function checkCommunity({ ledger, tbInputs, monthEnds, budget }) {
  const months = [];
  for (const e of monthEnds) months.push(await checkMonth({ ledger, tbInputs, monthEnd: e, budget }));
  const all = months.flatMap((m) => m.results.map((r) => ({ ...r, month_end: m.month_end })));
  return { months, failures: all.filter((r) => r.status === 'fail'), explained: all.filter((r) => r.status === 'explained'), skipped: all.filter((r) => r.status === 'skipped'), passed: all.filter((r) => r.status === 'pass').length };
}

module.exports = { checkMonth, checkCommunity, tbNet };
