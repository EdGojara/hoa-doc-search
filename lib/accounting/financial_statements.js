// ============================================================================
// lib/accounting/financial_statements.js — BS / IS / Equity / BvA reports
// ----------------------------------------------------------------------------
// Pure queries against the GL (journal_entries + journal_entry_lines).
// Period-bounded sums; partitioned by fund + account_type for HOA fund
// accounting (Operating + Reserve maintain separate financial statements).
//
// All money values are cents (BIGINT). Caller formats for display.
//
// THE FOUR REPORTS:
//
//   balanceSheet({community_id, as_of_date, fund_id?})
//     → assets / liabilities / equity, organized per-fund + consolidated.
//
//   incomeStatement({community_id, period_start, period_end, fund_id?})
//     → revenue / expenses / net income for the period. YTD figures included.
//
//   equityStatement({community_id, period_start, period_end})
//     → beginning fund balance + period net income + transfers = ending FB.
//
//   budgetVsActual({community_id, period_end, fund_id?})
//     → for each budgeted account: budget / actual / variance, MTD + YTD.
// ============================================================================

const { createClient } = require('@supabase/supabase-js');
const GA = require('./gl_activity');
const SP = require('./statement_periods');
const { favorableVariance } = require('./variance');
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Every balance and every period amount comes from lib/accounting/gl_activity.js (the one
// authoritative layer: counted lines by account x fund x date, the activity / prior-period /
// conversion-rollover components, fiscal-year aware). The functions below only present it.
const isPriorPeriodLine = (l) => GA.componentOf(l, { splitPrior: true, priorReversed: new Set() }) === 'prior_period';
// Null-sticky add: a "not available" (null) amount makes its total not available.
const addN = (a, b) => (a === null || b === null ? null : a + b);
const naOr = (status, v) => (status === 'not_available' ? null : v);

// Sign a balance for its BALANCE-SHEET SECTION, not its own normal_balance.
// Assets present debit-positive; Liabilities/Equity present credit-positive.
// This is what makes a contra account net correctly: a contra-asset like
// "Allowance for Doubtful Accounts" (an asset that carries a credit balance)
// comes out NEGATIVE here and reduces total assets, instead of inflating them.
// Using the account's own normal_balance here was the bug that put the balance
// sheet out by 2× the allowance.
function sectionBalance(accountType, debit, credit) {
  return accountType === 'asset' ? debit - credit : credit - debit;
}

// ---------------------------------------------------------------------------
// BALANCE SHEET (gl_activity: balances + the fiscal year's net income)
// ---------------------------------------------------------------------------
async function balanceSheet({ community_id, as_of_date, fund_id, _ledger }) {
  if (!community_id || !as_of_date) {
    throw Object.assign(new Error('community_id_and_as_of_date_required'), { code: 'invalid_input' });
  }
  const L = _ledger || await GA.loadLedger(supabase, community_id, { to: as_of_date });
  const coa = L.coa;
  const fundMetaOf = (fundId, acct) => { const f = L.fundsById.get(fundId); return f ? { fund_code: f.fund_code, fund_name: f.fund_name } : { fund_code: acct?.account_funds?.fund_code || null, fund_name: acct?.account_funds?.fund_name || null }; };
  const balances = GA.balances(L, as_of_date);

  // Current fiscal year's net income (unclosed) by fund: the SAME year-to-date the income
  // statement and budget vs actual report (activity + prior-period + conversion rollover, once).
  const fiscal_year_start = L.fiscalYearStart(as_of_date);
  const ytd = GA.periodActivity(L, fiscal_year_start, as_of_date);
  let currentYearNetIncome = 0;
  const niByFund = {};
  for (const [acctId, m] of ytd.cells) {
    const a = L.accountById.get(acctId);
    for (const [fk, c] of m) {
      if (fund_id && fk !== fund_id) continue;
      const fc = fundMetaOf(fk, a).fund_code || fk;
      const delta = a.account_type === 'revenue' ? c.total : -c.total;
      currentYearNetIncome += delta;
      niByFund[fc] = (niByFund[fc] || 0) + delta;
    }
  }

  const sections = { assets: [], liabilities: [], equity: [] };
  let totalAssets = 0, totalLiabilities = 0, totalEquity = 0;
  for (const a of coa) {
    if (a.is_summary) continue;
    if (!['asset', 'liability', 'equity'].includes(a.account_type)) continue;
    const fundSums = balances.get(a.id);
    if (!fundSums) continue;
    for (const [fundId, sums] of fundSums.entries()) {
      if (fund_id && fundId !== fund_id) continue;
      const bal = sectionBalance(a.account_type, sums.debit, sums.credit);
      if (bal === 0) continue;
      const fm = fundMetaOf(fundId, a);
      const row = { account_id: a.id, account_number: a.account_number, account_name: a.account_name, account_subtype: a.account_subtype, group: _bsGroup(a.account_type, a.account_name),
        fund_id: fundId, fund_code: fm.fund_code, fund_name: fm.fund_name, balance_cents: bal };
      if (a.account_type === 'asset') { sections.assets.push(row); totalAssets += bal; }
      else if (a.account_type === 'liability') { sections.liabilities.push(row); totalLiabilities += bal; }
      else { sections.equity.push(row); totalEquity += bal; }
    }
  }
  totalEquity += currentYearNetIncome;
  const niRow = { account_id: null, account_number: 'Net Income', account_name: 'Current Year Net Income (unclosed)', account_subtype: 'closing', fund_id: null, fund_code: null, fund_name: null,
    balance_cents: currentYearNetIncome, by_fund: niByFund, is_computed: true };
  sections.equity.push(niRow);

  const funds = _fundColumns(L, coa);
  const fund_totals = {};
  for (const f of funds) fund_totals[f.fund_code] = { assets_cents: 0, liabilities_cents: 0, equity_cents: 0, net_income_cents: niByFund[f.fund_code] || 0 };
  for (const r of sections.assets)      if (r.fund_code && fund_totals[r.fund_code]) fund_totals[r.fund_code].assets_cents += r.balance_cents;
  for (const r of sections.liabilities) if (r.fund_code && fund_totals[r.fund_code]) fund_totals[r.fund_code].liabilities_cents += r.balance_cents;
  for (const r of sections.equity)      if (r.fund_code && fund_totals[r.fund_code] && !r.is_computed) fund_totals[r.fund_code].equity_cents += r.balance_cents;
  for (const f of funds) fund_totals[f.fund_code].equity_cents += fund_totals[f.fund_code].net_income_cents;

  // One row per GL account with each fund's balance in its column (screens; printed model does the same).
  const by_account = {
    assets: GA.consolidateByAccount(sections.assets, ['balance_cents']),
    liabilities: GA.consolidateByAccount(sections.liabilities, ['balance_cents']),
    equity: [...GA.consolidateByAccount(sections.equity.filter((r) => !r.is_computed), ['balance_cents']), niRow],
  };
  return {
    as_of_date, fiscal_year_start, sections, by_account, funds, fund_totals,
    totals: { assets_cents: totalAssets, liabilities_cents: totalLiabilities, equity_cents: totalEquity, total_liabilities_and_equity_cents: totalLiabilities + totalEquity,
      balanced: totalAssets === (totalLiabilities + totalEquity), difference_cents: totalAssets - (totalLiabilities + totalEquity), current_year_net_income_cents: currentYearNetIncome },
  };
}

// The community's fund columns (funds present in the chart), labelled from account_funds.
function _fundColumns(L, coa) {
  const ids = [...new Set(coa.filter((a) => a.fund_id).map((a) => a.fund_id))];
  return ids.map((id) => { const m = L.fundsById.get(id) || {}; return { fund_id: id, fund_code: m.fund_code || id, fund_name: m.fund_name || null, display_order: m.display_order ?? null }; })
    .sort((x, y) => String(x.fund_code).localeCompare(String(y.fund_code)));
}

// ---------------------------------------------------------------------------
// INCOME STATEMENT (gl_activity: the period and the fiscal year to date)
//   period: [period_start, period_end] — current-period activity, prior-period
//           corrections, and the conversion rollover only when the period covers it.
//   ytd:    fiscal year start .. period_end — the same components, rollover once.
// amount = activity + prior_period + rollover; null = not available in trustEd.
// ---------------------------------------------------------------------------
const IS_AMOUNT_KEYS = ['period_amount_cents', 'period_activity_cents', 'period_prior_period_cents', 'period_carryforward_cents', 'ytd_amount_cents', 'ytd_activity_cents', 'ytd_prior_period_cents', 'ytd_carryforward_cents'];
async function incomeStatement({ community_id, period_start, period_end, fund_id, _ledger }) {
  if (!community_id || !period_start || !period_end) {
    throw Object.assign(new Error('community_id_period_start_period_end_required'), { code: 'invalid_input' });
  }
  if (period_start > period_end) throw Object.assign(new Error('period_start_after_period_end'), { code: 'invalid_input' });
  const L = _ledger || await GA.loadLedger(supabase, community_id, { to: period_end });
  const fiscal_year_start = L.fiscalYearStart(period_end);
  const P = GA.periodActivity(L, period_start, period_end);
  const Y = GA.periodActivity(L, fiscal_year_start, period_end);
  const pStatus = P.status, yStatus = Y.status;
  const fundMetaOf = (fundId, acct) => { const f = L.fundsById.get(fundId); return f ? { fund_code: f.fund_code, fund_name: f.fund_name } : { fund_code: acct?.account_funds?.fund_code || null, fund_name: acct?.account_funds?.fund_name || null }; };
  const zero = { activity: 0, prior_period: 0, rollover: 0, total: 0 };
  const revenue = [], expenses = [];
  for (const a of L.coa) {
    if (a.is_summary || !['revenue', 'expense'].includes(a.account_type)) continue;
    const pm = P.cells.get(a.id) || new Map(), ym = Y.cells.get(a.id) || new Map();
    for (const fk of new Set([...pm.keys(), ...ym.keys()])) {
      if (fund_id && fk !== fund_id) continue;
      const p = pm.get(fk) || zero, y = ym.get(fk) || zero;
      if (!p.total && !y.total && !y.rollover && !p.activity && !y.activity) continue;
      const fm = fundMetaOf(fk, a);
      const row = { account_id: a.id, account_number: a.account_number, account_name: a.account_name, account_subtype: a.account_subtype, account_type: a.account_type,
        group: _plGroup(a.account_type, a.account_name), fund_id: fk, fund_code: fm.fund_code,
        period_amount_cents: naOr(pStatus, p.total), period_activity_cents: naOr(pStatus, p.activity), period_prior_period_cents: p.prior_period, period_carryforward_cents: p.rollover,
        ytd_amount_cents: naOr(yStatus, y.total), ytd_activity_cents: naOr(yStatus, y.activity), ytd_prior_period_cents: y.prior_period, ytd_carryforward_cents: y.rollover };
      (a.account_type === 'revenue' ? revenue : expenses).push(row);
    }
  }
  const PT = GA.periodTotals(L, P, fund_id || null), YT = GA.periodTotals(L, Y, fund_id || null);
  const tot = (T, st) => ({ revenue_cents: naOr(st, T.revenue.total), expenses_cents: naOr(st, T.expense.total), net_income_cents: naOr(st, T.net.total),
    activity: { revenue_cents: naOr(st, T.revenue.activity), expenses_cents: naOr(st, T.expense.activity), net_income_cents: naOr(st, T.net.activity) },
    prior_period: { revenue_cents: T.revenue.prior_period, expenses_cents: T.expense.prior_period, net_income_cents: T.net.prior_period },
    rollover: { revenue_cents: T.revenue.rollover, expenses_cents: T.expense.rollover, net_income_cents: T.net.rollover } });
  const funds = _fundColumns(L, L.coa);
  const fund_totals = {};
  for (const f of funds) {
    const pf = PT.by_fund[f.fund_code], yf = YT.by_fund[f.fund_code];
    const one = (x, st) => (x ? { revenue_cents: naOr(st, x.revenue.total), expenses_cents: naOr(st, x.expense.total), net_income_cents: naOr(st, x.net.total), rollover_net_cents: x.net.rollover, prior_period_net_cents: x.net.prior_period }
      : { revenue_cents: naOr(st, 0), expenses_cents: naOr(st, 0), net_income_cents: naOr(st, 0), rollover_net_cents: 0, prior_period_net_cents: 0 });
    fund_totals[f.fund_code] = { period: one(pf, pStatus), ytd: one(yf, yStatus) };
  }
  const carry = (T) => ({ revenue_cents: T.revenue.rollover, expenses_cents: T.expense.rollover, net_income_cents: T.net.rollover });
  return {
    period_start, period_end, fiscal_year_start,
    sections: { revenue, expenses },
    // one row per GL account, each fund's amounts under by_fund[fund_code], and the consolidated total
    by_account: { revenue: GA.consolidateByAccount(revenue, IS_AMOUNT_KEYS), expenses: GA.consolidateByAccount(expenses, IS_AMOUNT_KEYS) },
    funds, fund_totals,
    totals: { period: tot(PT, pStatus), ytd: tot(YT, yStatus) },
    availability: { period: P.coverage, ytd: Y.coverage },
    carryforward: { windows: L.windows.map((w) => ({ from: w.from, through: w.through, label: w.label, references: w.references })), period: carry(PT), ytd: carry(YT) },
  };
}

// ---------------------------------------------------------------------------
// STATEMENT OF EQUITY / FUND BALANCE
// ---------------------------------------------------------------------------
async function equityStatement({ community_id, period_start, period_end }) {
  if (!community_id || !period_start || !period_end) {
    throw Object.assign(new Error('community_id_period_start_period_end_required'), { code: 'invalid_input' });
  }

  const dayBefore = new Date(period_start + 'T12:00:00Z');
  dayBefore.setUTCDate(dayBefore.getUTCDate() - 1);
  const asOfBeginning = dayBefore.toISOString().slice(0, 10);

  // Balance sheets at beginning + end give us equity at each point.
  const [bsBegin, bsEnd, periodIS] = await Promise.all([
    balanceSheet({ community_id, as_of_date: asOfBeginning }),
    balanceSheet({ community_id, as_of_date: period_end }),
    incomeStatement({ community_id, period_start, period_end }),
  ]);

  // Equity per fund
  const collectByFund = (equitySection) => {
    const byFund = {};
    for (const row of equitySection) {
      const key = row.fund_code || 'consolidated';
      if (!byFund[key]) byFund[key] = { fund_code: row.fund_code, fund_name: row.fund_name, total: 0, rows: [] };
      byFund[key].total += row.balance_cents;
      byFund[key].rows.push(row);
    }
    return byFund;
  };

  return {
    period_start, period_end,
    beginning: {
      as_of_date: asOfBeginning,
      total_equity_cents: bsBegin.totals.equity_cents,
      by_fund: collectByFund(bsBegin.sections.equity),
    },
    period_net_income_cents: periodIS.totals.period.net_income_cents,
    // null period net income = not available in trustEd; when the period covers the
    // conversion carryforward window it includes the opening YTD (carryforward.period).
    availability: periodIS.availability.period,
    carryforward: periodIS.carryforward,
    ending: {
      as_of_date: period_end,
      total_equity_cents: bsEnd.totals.equity_cents,
      by_fund: collectByFund(bsEnd.sections.equity),
    },
  };
}

// ---------------------------------------------------------------------------
// BUDGET vs ACTUAL (gl_activity): month actual = the month's own activity (prior-period
// corrections beside it); YTD actual = fiscal year to date with the rollover once.
// ---------------------------------------------------------------------------
async function budgetVsActual({ community_id, period_end, fund_id, _ledger, _budget }) {
  if (!community_id || !period_end) {
    throw Object.assign(new Error('community_id_and_period_end_required'), { code: 'invalid_input' });
  }
  const L = _ledger || await GA.loadLedger(supabase, community_id, { to: period_end });
  const fiscal_year_start = L.fiscalYearStart(period_end);
  const per = (L.periods || []).find((p) => String(p.period_start).slice(0, 10) <= period_end && String(p.period_end).slice(0, 10) >= period_end && (!p.period_type || p.period_type === 'monthly'));
  const year = per ? Number(per.fiscal_year) : Number(period_end.slice(0, 4));
  // budget month index: months from the fiscal year start (1..12)
  const month = (Number(period_end.slice(0, 4)) - Number(fiscal_year_start.slice(0, 4))) * 12 + Number(period_end.slice(5, 7)) - Number(fiscal_year_start.slice(5, 7)) + 1;

  let budget = null, budgetLines = [];
  if (_budget) ({ budget, lines: budgetLines } = _budget);
  else {
    const { data: b, error: bErr } = await supabase.from('community_budgets').select('id, fiscal_year, status').eq('community_id', community_id).eq('fiscal_year', year).in('status', ['approved', 'active']).maybeSingle();
    if (bErr) throw bErr;
    budget = b;
    if (budget) {
      const { data: lines, error: lErr } = await supabase.from('budget_line_items').select('account_id, fund_id, annual_amount_cents, monthly_amounts_cents').eq('budget_id', budget.id);
      if (lErr) throw lErr;
      budgetLines = lines || [];
    }
  }
  const periodStartMonth = `${period_end.slice(0, 7)}-01`;
  const M = GA.periodActivity(L, periodStartMonth > fiscal_year_start ? periodStartMonth : fiscal_year_start, period_end);
  const Y = GA.periodActivity(L, fiscal_year_start, period_end);
  const mStatus = M.status, yStatus = Y.status;
  const accountFundById = new Map(L.coa.map((a) => [a.id, a.fund_id || null]));
  const budgetByAcctFund = new Map();
  for (const l of budgetLines) {
    const fk = l.fund_id || accountFundById.get(l.account_id) || GA.NOFUND;
    let m = budgetByAcctFund.get(l.account_id); if (!m) { m = new Map(); budgetByAcctFund.set(l.account_id, m); }
    m.set(fk, l);
  }
  const zero = { activity: 0, prior_period: 0, rollover: 0, total: 0 };
  const rows = [];
  for (const a of L.coa) {
    if (a.is_summary || !['revenue', 'expense'].includes(a.account_type)) continue;
    const fundKeys = new Set([...((budgetByAcctFund.get(a.id) || new Map()).keys()), ...((Y.cells.get(a.id) || new Map()).keys())]);
    for (const fk of fundKeys) {
      const rowFundId = fk === GA.NOFUND ? null : fk;
      if (fund_id && rowFundId !== fund_id) continue;
      const bdg = (budgetByAcctFund.get(a.id) || new Map()).get(fk) || null;
      const monthlyBudget = bdg ? Number(bdg.monthly_amounts_cents?.[month - 1] || 0) : 0;
      const annualBudget = bdg ? Number(bdg.annual_amount_cents || 0) : 0;
      const ytdBudget = bdg ? (bdg.monthly_amounts_cents || []).slice(0, month).reduce((s, n) => s + Number(n || 0), 0) : 0;
      const m = (M.cells.get(a.id) || new Map()).get(fk) || zero;
      const y = (Y.cells.get(a.id) || new Map()).get(fk) || zero;
      if (!m.activity && !m.prior_period && !y.total && !annualBudget && !y.rollover) continue;
      const mtdActual = naOr(mStatus, m.activity), ytdActual = naOr(yStatus, y.total);
      const fundInfo = rowFundId ? L.fundsById.get(rowFundId) : null;
      rows.push({
        account_id: a.id, account_number: a.account_number, account_name: a.account_name, account_type: a.account_type, account_subtype: a.account_subtype || null,
        group: _plGroup(a.account_type, a.account_name), fund_id: rowFundId,
        fund_code: (fundInfo && fundInfo.fund_code) || (rowFundId === a.fund_id ? a.account_funds?.fund_code || null : null),
        annual_budget_cents: annualBudget, mtd_budget_cents: monthlyBudget, mtd_actual_cents: mtdActual,
        mtd_variance_cents: mtdActual === null ? null : favorableVariance(a.account_type, monthlyBudget, mtdActual),
        ytd_budget_cents: ytdBudget, ytd_actual_cents: ytdActual,
        ytd_variance_cents: ytdActual === null ? null : favorableVariance(a.account_type, ytdBudget, ytdActual),
        ytd_carryforward_cents: y.rollover, ytd_prior_period_cents: y.prior_period,
        mtd_prior_period_cents: mStatus === 'not_available' ? 0 : m.prior_period,
      });
    }
  }
  rows.sort((a, b) => (a.account_type !== b.account_type ? (a.account_type === 'revenue' ? -1 : 1) : a.account_number.localeCompare(b.account_number) || String(a.fund_code || '').localeCompare(String(b.fund_code || ''))));
  return {
    period_end, fiscal_year: year, fiscal_year_start, has_budget: !!budget, variance_convention: 'favorable_positive',
    availability: { mtd: M.coverage, ytd: Y.coverage },
    carryforward: { windows: L.windows.map((w) => ({ from: w.from, through: w.through, label: w.label, references: w.references })) },
    rows,
    by_account: GA.consolidateByAccount(rows, ['annual_budget_cents', 'mtd_budget_cents', 'mtd_actual_cents', 'mtd_variance_cents', 'mtd_prior_period_cents', 'ytd_budget_cents', 'ytd_actual_cents', 'ytd_variance_cents', 'ytd_carryforward_cents']),
  };
}

// ---------------------------------------------------------------------------
// Rolling N-month income statement (Ed 2026-07-19, "for my own review"). Every
// P&L account laid out as monthly columns (trailing N months ending end_date),
// with per-month revenue/expense/net totals — the Vantaca "Summary Statement"
// shape. Its whole point is spotting MONTHS THAT READ ZERO (a data gap / a
// month that didn't post). A migrated community reads zero for every month
// BEFORE its cutover (trustEd's GL starts at the opening) — that's the
// migration boundary, not a bug; a zero month INSIDE the coverage window is the
// real gap to chase.
// ---------------------------------------------------------------------------
function _monthKeys(endYm, n) {
  const [y, m] = String(endYm).slice(0, 7).split('-').map(Number);
  const keys = [];
  for (let i = n - 1; i >= 0; i--) {
    let mm = m - i, yy = y;
    while (mm <= 0) { mm += 12; yy -= 1; }
    keys.push(`${yy}-${String(mm).padStart(2, '0')}`);
  }
  return keys;
}

// Classify a P&L account into a reporting category by its name (the chart's
// account_subtype is only 'operating_revenue'/'operating_expense', too coarse).
// Matches the Vantaca "Statement of Revenues and Expenses" buckets. Order of
// the groups is fixed below.
function _plGroup(account_type, name) {
  const n = String(name || '').toLowerCase();
  if (account_type === 'revenue') return /interest\s*-/.test(n) ? 'Interest Income' : 'Assessments & Fees';
  if (/water|electric|\bgas\b|sewer|trash|refuse|utilit/.test(n)) return 'Utilities';
  if (/pool|splash|\bspa\b/.test(n)) return 'Pool Expenses';
  if (/landscap|irrigation|lawn|\btree|grounds|fountain|lake|mowing|mulch/.test(n)) return 'Landscaping';
  if (/bank|website|office|telephone|internet|postage|admin|manage|\bmgmt\b|legal|attorney|account|audit|\btax|permit|license|filing|insurance/.test(n)) return 'Administrative';
  return 'Other Expenses';
}
const _REV_ORDER = ['Assessments & Fees', 'Interest Income'];
const _EXP_ORDER = ['Landscaping', 'Pool Expenses', 'Utilities', 'Other Expenses', 'Administrative'];

// Balance-sheet reporting group by account name (subtype is only current_asset
// / current_liability / fund_balance — too coarse). Matches the Vantaca
// balance sheet's sub-sections.
function _bsGroup(account_type, name) {
  const n = String(name || '').toLowerCase();
  if (account_type === 'asset') {
    if (/\bdue (from|to)\b|prepaid/.test(n)) return 'Other Assets';   // interfund / prepaids first
    if (/cash|checking|savings account|money market|operating (cash|account)|\bics\b|\bbank\b/.test(n)) return 'Cash';
    if (/receivable|allowance for doubtful/.test(n)) return 'Accounts Receivable';
    return 'Other Assets';
  }
  if (account_type === 'liability') {
    if (/unearned|deferred/.test(n)) return 'Deferred Revenue';
    if (/prepaid|due to/.test(n)) return 'Prepaids & Other Liabilities';
    return 'Current Liabilities';
  }
  return 'Fund Balances';   // equity
}
const _BS_ASSET_ORDER = ['Cash', 'Accounts Receivable', 'Other Assets'];
const _BS_LIAB_ORDER = ['Current Liabilities', 'Deferred Revenue', 'Prepaids & Other Liabilities'];

// Group an array of {group, ...} rows into ordered {group, rows, subtotal_cents}
// by a chosen amount field. Shared by the statement renderers.
function groupRows(rows, order, amountKey) {
  const buckets = new Map();
  for (const r of rows) { const g = r.group || 'Other'; if (!buckets.has(g)) buckets.set(g, []); buckets.get(g).push(r); }
  const known = (order || []).filter((g) => buckets.has(g));
  const extra = [...buckets.keys()].filter((g) => !(order || []).includes(g)).sort();
  return [...known, ...extra].map((g) => {
    const grpRows = buckets.get(g);
    return { group: g, rows: grpRows, subtotal_cents: grpRows.reduce((s, r) => s + Number(r[amountKey] || 0), 0) };
  });
}

async function rollingIncomeStatement({ community_id, end_date, months = 12, _ledger }) {
  const keys = _monthKeys(end_date, months);
  const from_date = keys[0] + '-01';
  const L = _ledger || await GA.loadLedger(supabase, community_id, { to: end_date });
  // gl_activity, per month and for the range: a month column is the month's own activity;
  // prior-period corrections and the conversion rollover are their own columns; the range
  // total includes them once (the rollover only when the range covers its whole window).
  const lastDay = (ym) => { const [y, m] = ym.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };
  const R = GA.periodActivity(L, from_date, end_date);
  const perMonth = Object.fromEntries(keys.map((k) => [k, GA.periodActivity(L, k + '-01', k === keys[keys.length - 1] ? end_date : lastDay(k))]));
  const rev = new Map(), exp = new Map();
  const monthTotals = Object.fromEntries(keys.map((k) => [k, { revenue: 0, expense: 0 }]));
  const rowOf = (a) => {
    const map = a.account_type === 'revenue' ? rev : exp;
    let row = map.get(a.account_number);
    if (!row) { row = { account_number: a.account_number, account_name: a.account_name, group: _plGroup(a.account_type, a.account_name), by_month: {}, prior_period_cents: 0, carryforward_cents: 0, total_cents: 0 }; map.set(a.account_number, row); }
    return row;
  };
  for (const k of keys) {
    for (const [acctId, m] of perMonth[k].cells) {
      const a = L.accountById.get(acctId);
      for (const c of m.values()) {
        if (!c.activity) continue;
        const row = rowOf(a); row.by_month[k] = (row.by_month[k] || 0) + c.activity; monthTotals[k][a.account_type] += c.activity;
      }
    }
  }
  let carryRev = 0, carryExp = 0, priorRev = 0, priorExp = 0;
  for (const [acctId, m] of R.cells) {
    const a = L.accountById.get(acctId);
    for (const c of m.values()) {
      if (!c.total && !c.rollover && !c.prior_period) continue;
      const row = rowOf(a);
      row.carryforward_cents += c.rollover; row.prior_period_cents += c.prior_period; row.total_cents += c.total;
      if (a.account_type === 'revenue') { carryRev += c.rollover; priorRev += c.prior_period; } else { carryExp += c.rollover; priorExp += c.prior_period; }
    }
  }
  const byNum = (a, b) => String(a.account_number).localeCompare(String(b.account_number));
  const groupBy = (rows, order) => {
    const buckets = new Map();
    for (const r of rows) { if (!buckets.has(r.group)) buckets.set(r.group, []); buckets.get(r.group).push(r); }
    const known = order.filter((g) => buckets.has(g));
    const extra = [...buckets.keys()].filter((g) => !order.includes(g)).sort();
    return [...known, ...extra].map((g) => {
      const accounts = buckets.get(g).sort(byNum);
      const subtotal_by_month = {}; let subtotal_total = 0, subtotal_prior = 0, subtotal_carry = 0;
      for (const a of accounts) { for (const [mm, v] of Object.entries(a.by_month)) subtotal_by_month[mm] = (subtotal_by_month[mm] || 0) + v; subtotal_total += a.total_cents; subtotal_prior += a.prior_period_cents; subtotal_carry += a.carryforward_cents; }
      return { group: g, accounts, subtotal_by_month, subtotal_prior_period: subtotal_prior, subtotal_carryforward: subtotal_carry, subtotal_total };
    });
  };
  const naMonths = keys.filter((k) => perMonth[k].status === 'not_available');
  const monthly = keys.map((k) => (naMonths.includes(k)
    ? { month: k, status: 'not_available', revenue_cents: null, expense_cents: null, net_cents: null, native_revenue_cents: monthTotals[k].revenue, native_expense_cents: monthTotals[k].expense }
    : { month: k, status: perMonth[k].status, revenue_cents: monthTotals[k].revenue, expense_cents: monthTotals[k].expense, net_cents: monthTotals[k].revenue - monthTotals[k].expense }));
  const RT = GA.periodTotals(L, R);
  return {
    community_id, months: keys, from_date, to_date: end_date,
    revenue_groups: groupBy([...rev.values()], _REV_ORDER),
    expense_groups: groupBy([...exp.values()], _EXP_ORDER),
    monthly,
    zero_months: monthly.filter((m) => m.status !== 'not_available' && m.revenue_cents === 0 && m.expense_cents === 0).map((m) => m.month),
    not_available_months: naMonths,
    not_available_label: SP.NOT_AVAILABLE_LABEL,
    prior_period: { revenue_cents: priorRev, expense_cents: priorExp, net_cents: priorRev - priorExp },
    carryforward: { included_in_total: R.coverage.carryforward_included, excluded: R.coverage.carryforward_excluded, revenue_cents: carryRev, expense_cents: carryExp, net_cents: carryRev - carryExp },
    totals: { revenue_cents: RT.revenue.total, expense_cents: RT.expense.total, net_cents: RT.net.total },
    range_availability: R.coverage,
  };
}

// ---------------------------------------------------------------------------
// Printed income statement — ONE fund at a time (Operating, then Reserve, then
// Savings / Adopt-A-School), category-grouped, with Current-Period AND YTD
// budget-vs-actual (Ed's print layout, 2026-07-20). Wraps budgetVsActual and
// pivots its per-account rows into per-fund → revenue/expense → category groups.
// ---------------------------------------------------------------------------
const _FUND_ORDER = ['OPR', 'RES', 'SAV', 'AAS', 'ADO'];
const _AMT_KEYS = ['mtd_actual_cents', 'mtd_budget_cents', 'mtd_variance_cents', 'ytd_actual_cents', 'ytd_budget_cents', 'ytd_variance_cents', 'annual_budget_cents'];

// Budget vs Actual amount fields, in screen order. Grouped views subtotal all of them.
const BVA_AMOUNT_KEYS = ['mtd_budget_cents', 'mtd_actual_cents', 'mtd_variance_cents', 'ytd_budget_cents', 'ytd_actual_cents', 'ytd_variance_cents', 'annual_budget_cents'];

// Budget vs Actual plus the reporting-category grouping (Phase 1). The flat
// rows are exactly budgetVsActual's; `grouped` is presentation only: one tree
// across all funds, and one per fund for fund-sectioned statements.
async function budgetVsActualGrouped({ community_id, period_end, fund_id, _mapping }) {
  const { loadReportMapping, groupStatementRows } = require('./report_categories');
  const [bva, mapping] = await Promise.all([
    budgetVsActual({ community_id, period_end, fund_id }),
    _mapping || loadReportMapping(supabase, community_id),
  ]);
  const by_fund = {};
  for (const fc of [...new Set(bva.rows.map((r) => r.fund_code || '—'))]) {
    by_fund[fc] = groupStatementRows(bva.rows.filter((r) => (r.fund_code || '—') === fc), mapping, BVA_AMOUNT_KEYS);
  }
  return { ...bva, grouped: { has_mapping: mapping.has_mapping, all: groupStatementRows(bva.rows, mapping, BVA_AMOUNT_KEYS), by_fund } };
}

// Mapped groups in the printed statement's {group, rows, totals} shape: one per
// top category (rows = every account under it), subgroups per subcategory, and
// a visible Unmapped group when any account has no category.
function _mappedGroups(sectionTree) {
  const out = sectionTree.categories.map((c) => ({
    group: c.label,
    rows: [...c.rows, ...c.subcategories.flatMap((s) => s.rows)],
    direct_rows: c.rows,
    subgroups: c.subcategories.map((s) => ({ group: s.label, rows: s.rows, totals: _pick(s.totals) })),
    totals: _pick(c.totals),
  }));
  if (sectionTree.unmapped.rows.length) {
    out.push({ group: sectionTree.unmapped.label, unmapped: true, rows: sectionTree.unmapped.rows, direct_rows: sectionTree.unmapped.rows, subgroups: [], totals: _pick(sectionTree.unmapped.totals) });
  }
  return out;
}
function _pick(t) { return Object.fromEntries(_AMT_KEYS.map((k) => [k, t[k] === null ? null : Number(t[k] || 0)])); }   // null = not available in trustEd
const _zeroTotals = () => Object.fromEntries(_AMT_KEYS.map((k) => [k, 0]));
function _sumInto(dst, row) { for (const k of _AMT_KEYS) dst[k] = addN(dst[k], row[k] === null ? null : Number(row[k] || 0)); }

async function perFundIncomeStatement({ community_id, period_end, _mapping }) {
  const bva = await budgetVsActual({ community_id, period_end });
  // fund metadata for ordering + names
  const { data: funds } = await supabase.from('account_funds')
    .select('fund_code, fund_name, display_order').eq('community_id', community_id);
  const fundName = Object.fromEntries((funds || []).map((f) => [f.fund_code, f.fund_name]));
  const order = (funds || []).slice().sort((a, b) => (a.display_order || 99) - (b.display_order || 99)).map((f) => f.fund_code);
  const byFund = new Map();
  for (const r of bva.rows) {
    const fc = r.fund_code || 'OPR';
    if (!byFund.has(fc)) byFund.set(fc, { revenue: [], expense: [] });
    byFund.get(fc)[r.account_type === 'revenue' ? 'revenue' : 'expense'].push(r);
  }
  const fundCodes = [..._FUND_ORDER.filter((f) => byFund.has(f)), ...[...byFund.keys()].filter((f) => !_FUND_ORDER.includes(f))]
    .filter((f, i, a) => a.indexOf(f) === i);
  // honor per-community display_order where present, else the default fund order
  if (order.length) fundCodes.sort((a, b) => (order.indexOf(a) === -1 ? 99 : order.indexOf(a)) - (order.indexOf(b) === -1 ? 99 : order.indexOf(b)));

  const groupWithTotals = (rows, ord) => groupRows(rows, ord, 'ytd_actual_cents').map((g) => {
    const totals = _zeroTotals(); for (const r of g.rows) _sumInto(totals, r);
    return { group: g.group, rows: g.rows, totals };
  });
  const { loadReportMapping, groupStatementRows } = require('./report_categories');
  // _mapping: tests inject a mapping before migration 463 exists.
  const mapping = _mapping || await loadReportMapping(supabase, community_id);
  const fundsOut = fundCodes.map((fc) => {
    const { revenue, expense } = byFund.get(fc);
    if (mapping.has_mapping) {
      const tree = groupStatementRows([...revenue, ...expense], mapping, _AMT_KEYS);
      const revTotals = _pick(tree.totals.revenue), expTotals = _pick(tree.totals.expense), net = _pick(tree.totals.net);
      return {
        fund_code: fc, fund_name: fundName[fc] || fc, grouping: 'report_categories',
        revenue_groups: _mappedGroups(tree.sections[0]),
        expense_groups: _mappedGroups(tree.sections[1]),
        revenue_totals: revTotals, expense_totals: expTotals, net_totals: net,
      };
    }
    const revTotals = _zeroTotals(); revenue.forEach((r) => _sumInto(revTotals, r));
    const expTotals = _zeroTotals(); expense.forEach((r) => _sumInto(expTotals, r));
    const net = _zeroTotals(); for (const k of _AMT_KEYS) net[k] = revTotals[k] === null || expTotals[k] === null ? null : revTotals[k] - expTotals[k];
    return {
      fund_code: fc, fund_name: fundName[fc] || fc,
      revenue_groups: groupWithTotals(revenue, _REV_ORDER),
      expense_groups: groupWithTotals(expense, _EXP_ORDER),
      revenue_totals: revTotals, expense_totals: expTotals, net_totals: net,
    };
  });
  return { community_id, period_end, period_start: bva.period_start, amount_keys: _AMT_KEYS, funds: fundsOut, availability: bva.availability, carryforward: bva.carryforward, variance_convention: bva.variance_convention };
}

module.exports = { isPriorPeriodLine, IS_AMOUNT_KEYS,
  balanceSheet, incomeStatement, equityStatement, budgetVsActual, budgetVsActualGrouped, BVA_AMOUNT_KEYS, rollingIncomeStatement, perFundIncomeStatement,
  groupRows, _BS_ASSET_ORDER, _BS_LIAB_ORDER, _REV_ORDER, _EXP_ORDER,
};
