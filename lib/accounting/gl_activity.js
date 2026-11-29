// ============================================================================
// lib/accounting/gl_activity.js  (Ed 2026-11-29: one authoritative reporting source)
// ----------------------------------------------------------------------------
// THE ONE SOURCE every financial report reads for GL balances and period activity:
// the income statement, the rolling 12-month statement, budget vs actual, the
// balance sheet (and its current-year net), the statement of equity, the printed
// statements / board package / PDF exports built on them, and the consistency
// check that proves they agree (scripts/check_report_consistency.js).
//
// Lines: the counted journal lines (je_status.countsInGl), by account x fund (the
// line's fund, else its account's home fund) x date.
//
// Each revenue/expense line is exactly one of three COMPONENTS:
//   rollover      the conversion opening entry's prior-system year-to-date income
//                 and expense (source_module 'opening_entry', CONV-*-OPEN-*), carried
//                 as one amount through the cutoff (statement_periods.js windows).
//                 It is never a month's activity (never July, never August); it counts
//                 once, in any period that covers its whole window (a YTD through or
//                 after the cutoff, a full year, a 12-month range spanning Jan-Jul).
//   prior_period  activity of an earlier period recorded later: a conversion re-post
//                 (CONV-*-REPOST-*), an entry flagged prior_period_through (509), or
//                 the reversal of an entry dated on or before a cutoff. Counted in the
//                 period it is dated, shown as its own component, never hidden.
//   activity      everything else: the period's own activity.
// A period's TOTAL = activity + prior_period + rollover (rollover only when covered).
// Current-period columns show activity (with prior_period beside it); YTD and annual
// totals show the total, so the rollover is included exactly once.
//
// PERIODS: [start, end] dates. YTD = the fiscal year's first day (from the
// community's accounting_periods: the earliest monthly period of the fiscal year
// containing the date; Jan 1 when the community has no periods) through the date.
// Months inside a carryforward window, or before the books begin, are not available
// in trustEd (statement_periods.coverage): null, never zero.
//
// Balances (balance sheet, trial balance): debits and credits of every counted line
// on or before the date, by account x fund. Unaffected by the components.
//
// Read-only. Nothing here writes.
// ============================================================================
const SP = require('./statement_periods');
const { COUNTED_JE_STATUSES, countsInGl } = require('./je_status');

const REPOST_RE = /^CONV-.+-REPOST-/;
const PL = new Set(['revenue', 'expense']);
const day = (d) => (d ? String(d).slice(0, 10) : null);
const NOFUND = '__nofund__';

// ---- pure ------------------------------------------------------------------------
// Natural (positive) amount of a line for its account: revenue credit-normal, expense debit-normal.
function natural(type, debit, credit) { return type === 'revenue' ? credit - debit : debit - credit; }

// The component of one counted line (P&L accounts only; balance-sheet lines are never components).
function componentOf(line, ctx) {
  const je = line.journal_entries || {};
  if (SP.isOpeningLine(line)) return 'rollover';
  if (!ctx.splitPrior) return 'activity';
  if (REPOST_RE.test(String(je.reference || '')) || je.prior_period_through) return 'prior_period';
  if (je.reverses_je_id && ctx.priorReversed && ctx.priorReversed.has(je.reverses_je_id)) return 'prior_period';
  return 'activity';
}

// Fiscal year start for a date: the earliest monthly period of the fiscal year containing it.
function fiscalYearStart(periods, date) {
  const d = day(date);
  const p = (periods || []).find((x) => day(x.period_start) <= d && day(x.period_end) >= d && (!x.period_type || x.period_type === 'monthly'));
  if (p) {
    const fy = (periods || []).filter((x) => x.fiscal_year === p.fiscal_year && (!x.period_type || x.period_type === 'monthly')).map((x) => day(x.period_start)).sort();
    if (fy.length) return fy[0];
  }
  return `${d.slice(0, 4)}-01-01`;
}

const emptyCell = () => ({ activity: 0, prior_period: 0, rollover: 0, total: 0 });

// Period activity [start, end] by account x fund, from a loaded ledger (pure).
//   returns { start, end, coverage, cells: Map(account_id -> Map(fundKey -> cell)), status }
// cell amounts are natural (positive = normal direction). The rollover counts only when
// the period covers its window; months the period cannot report are flagged in coverage.
function periodActivity(ledger, start, end) {
  const cov = SP.coverage(ledger.windows, start, end);
  const covered = new Set(cov.carryforward_included.map((w) => w.through));
  const cells = new Map();
  for (const l of ledger.lines) {
    const a = ledger.accountById.get(l.account_id);
    if (!a || !PL.has(a.account_type)) continue;
    const d = day(l.journal_entries.posting_date);
    if (d < start || d > end) continue;
    const comp = componentOf(l, ledger);
    if (comp === 'rollover' && !covered.has(d)) continue;   // a window the period does not cover: never a month's activity
    const fk = l.fund_id || a.fund_id || NOFUND;
    let m = cells.get(a.id); if (!m) { m = new Map(); cells.set(a.id, m); }
    const c = m.get(fk) || emptyCell();
    const amt = natural(a.account_type, Number(l.debit_cents) || 0, Number(l.credit_cents) || 0);
    c[comp] += amt; c.total += amt;
    m.set(fk, c);
  }
  return { start, end, coverage: cov, status: cov.status, cells };
}

// Totals of a period by account type and component (optionally one fund). net = revenue - expense.
function periodTotals(ledger, pa, fundKey = null) {
  const t = { revenue: emptyCell(), expense: emptyCell(), net: emptyCell(), by_fund: {} };
  for (const [acctId, m] of pa.cells) {
    const a = ledger.accountById.get(acctId);
    for (const [fk, c] of m) {
      if (fundKey && fk !== fundKey) continue;
      const code = ledger.fundCode(fk, a);
      if (!t.by_fund[code]) t.by_fund[code] = { revenue: emptyCell(), expense: emptyCell(), net: emptyCell() };
      for (const k of Object.keys(c)) {
        t[a.account_type][k] += c[k]; t.by_fund[code][a.account_type][k] += c[k];
        const s = a.account_type === 'revenue' ? 1 : -1;
        t.net[k] += s * c[k]; t.by_fund[code].net[k] += s * c[k];
      }
    }
  }
  return t;
}

// Debits and credits of every counted line on or before asOf (or in [from, asOf]), by account x fund.
function balances(ledger, asOf, from = null) {
  const out = new Map();
  for (const l of ledger.lines) {
    const d = day(l.journal_entries.posting_date);
    if (d > asOf || (from && d < from)) continue;
    const a = ledger.accountById.get(l.account_id);
    const fk = l.fund_id || (a && a.fund_id) || NOFUND;
    let m = out.get(l.account_id); if (!m) { m = new Map(); out.set(l.account_id, m); }
    const s = m.get(fk) || { debit: 0, credit: 0 };
    s.debit += Number(l.debit_cents) || 0; s.credit += Number(l.credit_cents) || 0;
    m.set(fk, s);
  }
  return out;
}

// One row per GL account with each fund's amount in its own column and the consolidated total.
// rows: per (account, fund) rows carrying account_id + fund_code + amount keys.
function consolidateByAccount(rows, amountKeys) {
  const by = new Map();
  for (const r of rows || []) {
    if (!by.has(r.account_id)) {
      const { fund_id, fund_code, fund_name, ...rest } = r;
      by.set(r.account_id, { ...rest, by_fund: {}, ...Object.fromEntries(amountKeys.map((k) => [k, 0])) });
    }
    const o = by.get(r.account_id);
    const fc = r.fund_code || '—';
    o.by_fund[fc] = o.by_fund[fc] || Object.fromEntries(amountKeys.map((k) => [k, 0]));
    for (const k of amountKeys) {
      const v = r[k];
      o.by_fund[fc][k] = o.by_fund[fc][k] === null || v === null || v === undefined ? (v === undefined ? o.by_fund[fc][k] : null) : o.by_fund[fc][k] + Number(v);
      o[k] = o[k] === null || v === null || v === undefined ? (v === undefined ? o[k] : null) : o[k] + Number(v);
    }
  }
  return [...by.values()];
}

// ---- loading ------------------------------------------------------------------------
async function priorFlagAvailable(supabase) {
  const { error } = await supabase.from('journal_entries').select('prior_period_through').limit(1);
  return !error;
}

async function fetchCountedLines(supabase, community_id, { from = null, to }) {
  const flag = await priorFlagAvailable(supabase);
  const SELECT = `id, account_id, fund_id, debit_cents, credit_cents, journal_entries!inner ( id, community_id, posting_date, status, void_reversal_je_id, source_module, reference, reverses_je_id${flag ? ', prior_period_through' : ''} )`;
  const build = () => {
    let q = supabase.from('journal_entry_lines').select(SELECT).eq('journal_entries.community_id', community_id).in('journal_entries.status', COUNTED_JE_STATUSES);
    if (from) q = q.gte('journal_entries.posting_date', from);
    if (to) q = q.lte('journal_entries.posting_date', to);
    return q;
  };
  let cq = supabase.from('journal_entry_lines').select('id, journal_entries!inner ( community_id, posting_date, status )', { count: 'exact', head: true })
    .eq('journal_entries.community_id', community_id).in('journal_entries.status', COUNTED_JE_STATUSES);
  if (from) cq = cq.gte('journal_entries.posting_date', from);
  if (to) cq = cq.lte('journal_entries.posting_date', to);
  const { count, error } = await cq;
  if (error) throw error;
  const total = Math.min(count || 0, 400000);
  const pages = Math.ceil(total / 1000); const all = [];
  for (let b = 0; b < pages; b += 8) {
    const res = await Promise.all(Array.from({ length: Math.min(8, pages - b) }, (_, i) => build().order('id', { ascending: true }).range((b + i) * 1000, (b + i) * 1000 + 999)));
    for (const { data, error: e } of res) { if (e) throw e; all.push(...(data || [])); }
  }
  if (all.length < total) throw new Error(`journal lines: read ${all.length} of ${total}`);
  return { lines: all.filter((l) => countsInGl(l.journal_entries)), splitPrior: flag };
}

// Entries reversed by these lines that are dated on or before the latest carryforward cutoff.
async function reversedBeforeCutoff(supabase, lines, windows) {
  const cutoff = (windows || []).reduce((m, w) => (w && w.through && (!m || w.through > m) ? w.through : m), null);
  if (!cutoff) return new Set();
  const ids = [...new Set((lines || []).map((l) => l.journal_entries && l.journal_entries.reverses_je_id).filter(Boolean))];
  const out = new Set();
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await supabase.from('journal_entries').select('id, posting_date').in('id', ids.slice(i, i + 200));
    if (error) throw Object.assign(new Error(`reversed entries: ${error.message}`), { code: 'statement_periods_unavailable' });
    for (const j of data || []) if (day(j.posting_date) <= cutoff) out.add(j.id);
  }
  return out;
}

// The ledger every report reads: chart, funds, fiscal periods, carryforward windows and the
// counted lines on or before `to` (all history: balances need it).
async function loadLedger(supabase, community_id, { to }) {
  if (!community_id || !to) throw Object.assign(new Error('community_id_and_date_required'), { code: 'invalid_input' });
  const [{ data: coa, error: cErr }, { data: funds, error: fErr }, { data: periods, error: pErr }] = await Promise.all([
    supabase.from('chart_of_accounts').select('id, account_number, account_name, account_type, account_subtype, normal_balance, parent_account_id, is_summary, is_active, fund_id, account_funds ( fund_code, fund_name, fund_type )')
      .eq('community_id', community_id).eq('is_active', true).order('account_number').limit(5000),
    supabase.from('account_funds').select('id, fund_code, fund_name, display_order, is_active').eq('community_id', community_id),
    supabase.from('accounting_periods').select('fiscal_year, period_start, period_end, period_type').eq('community_id', community_id).order('period_start').limit(1000),
  ]);
  if (cErr) throw cErr; if (fErr) throw fErr; if (pErr) throw pErr;
  const accountById = new Map((coa || []).map((a) => [a.id, a]));
  const windows = await SP.loadWindows(supabase, community_id, new Map((coa || []).map((a) => [a.id, a.account_type])));
  const { lines, splitPrior } = await fetchCountedLines(supabase, community_id, { to });
  const priorReversed = splitPrior ? await reversedBeforeCutoff(supabase, lines.filter((l) => l.journal_entries.reverses_je_id), windows) : new Set();
  return makeLedger({ community_id, coa: coa || [], funds: funds || [], periods: periods || [], windows, lines, splitPrior, priorReversed });
}

// Pure: a ledger from already-loaded parts (tests build one directly).
function makeLedger({ community_id = null, coa, funds = [], periods = [], windows = [], lines, splitPrior = true, priorReversed = new Set() }) {
  const accountById = new Map(coa.map((a) => [a.id, a]));
  const fundsById = new Map(funds.map((f) => [f.id, f]));
  const fundCode = (fk, a) => (fundsById.get(fk) || {}).fund_code || (a && fk === a.fund_id && a.account_funds && a.account_funds.fund_code) || (fk === NOFUND ? null : fk);
  return { community_id, coa, funds, fundsById, periods, windows, lines, splitPrior, priorReversed, accountById, fundCode,
    fiscalYearStart: (d) => fiscalYearStart(periods, d) };
}

module.exports = { loadLedger, makeLedger, periodActivity, periodTotals, balances, consolidateByAccount, componentOf, fiscalYearStart, natural, NOFUND, REPOST_RE };
