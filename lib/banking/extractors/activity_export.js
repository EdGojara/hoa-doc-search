// ============================================================================
// lib/banking/extractors/activity_export.js  (Ed 2026-12-03, Kat's statement intake)
// ----------------------------------------------------------------------------
// The bank's online-banking activity export (NewFirst "Transactions-<account>-<date>.csv"):
//   Account,ChkRef,Debit,Credit,Balance,Date,Description
// newest first, with the running balance after each line. Accounts with no paper statement (the ICS sweeps) are
// reconciled from it. Deterministic, no model. parse() reads it; months() cuts it into complete statement months:
// each month starts the day after the account's latest statement and ends on the bank's cycle date for that month
// (the PDF statements in the same message) or the calendar month-end, and only a month that has ended is returned.
// Beginning and ending balances come from the running balance; a month whose beginning does not continue from the
// prior statement's ending balance is refused (activity is missing from the export), never imported short.
// PURE.
// ============================================================================

const day = (d) => String(d || '').slice(0, 10);
const nextDay = (d) => { const x = new Date(`${day(d)}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + 1); return x.toISOString().slice(0, 10); };
const lastOfMonth = (ym) => { const [y, m] = ym.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };
const nextMonth = (ym) => { const [y, m] = ym.split('-').map(Number); return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`; };
const usd = (c) => `$${(Number(c || 0) / 100).toFixed(2)}`;

function splitCsvLine(line) {
  const out = []; let cur = ''; let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) { if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch; }
    else if (ch === '"') q = true; else if (ch === ',') { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}
const cents = (s) => { const t = String(s || '').replace(/[$,\s]/g, ''); if (!t) return null; const n = Number(t.replace(/^\((.*)\)$/, '-$1')); return Number.isFinite(n) ? Math.round(n * 100) : NaN; };
function isoDate(s) {
  const t = String(s || '').trim();
  let m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/); if (m) return `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  m = t.match(/^(\d{4})-(\d{2})-(\d{2})/); return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}
function typeOf(desc, amount, chk) {
  if (chk) return 'check';
  if (/interest/i.test(desc)) return amount > 0 ? 'interest' : 'fee';
  if (/transfer/i.test(desc)) return 'transfer';
  if (/\bfee\b|service charge/i.test(desc)) return 'fee';
  return amount > 0 ? 'deposit' : 'withdrawal';
}

/** buffer|string -> { account_number, lines: [{ posting_date, amount_cents, balance_cents, description, check_number, transaction_type }] (oldest first) } | { error } */
function parse(input) {
  const text = Buffer.isBuffer(input) ? input.toString('utf8') : String(input || '');
  const rows = text.replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim());
  if (!rows.length) return { error: 'the export is empty' };
  const head = splitCsvLine(rows[0]).map((h) => h.toLowerCase());
  const col = (n) => head.indexOf(n);
  const need = ['account', 'debit', 'credit', 'balance', 'date', 'description'];
  const missing = need.filter((n) => col(n) < 0);
  if (missing.length) return { error: `not a bank activity export (missing columns: ${missing.join(', ')}; saw: ${head.join(', ')})` };
  const lines = []; const accounts = new Set(); const bad = [];
  rows.slice(1).forEach((r, i) => {
    const c = splitCsvLine(r);
    const d = isoDate(c[col('date')]); const dr = cents(c[col('debit')]); const cr = cents(c[col('credit')]); const bal = cents(c[col('balance')]);
    if (!d || Number.isNaN(dr) || Number.isNaN(cr) || bal == null || Number.isNaN(bal) || (dr == null && cr == null)) { bad.push(i + 2); return; }
    const amount = (cr || 0) - (dr || 0);
    const chk = col('chkref') >= 0 ? String(c[col('chkref')] || '').replace(/\D/g, '') : '';
    accounts.add(String(c[col('account')] || '').replace(/\D/g, ''));
    lines.push({ posting_date: d, amount_cents: amount, balance_cents: bal, description: c[col('description')] || null, check_number: chk || null, transaction_type: typeOf(c[col('description')] || '', amount, chk), _row: i });
  });
  if (bad.length) return { error: `rows ${bad.slice(0, 5).join(', ')} could not be read` };
  if (accounts.size !== 1) return { error: `the export covers ${accounts.size} accounts; expected one` };
  // The file is newest first; within a date the running balance fixes the order. Reverse to oldest first and check it.
  lines.reverse();
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].posting_date < lines[i - 1].posting_date) return { error: 'the export is not in date order' };
    if (lines[i - 1].balance_cents + lines[i].amount_cents !== lines[i].balance_cents) return { error: `the running balance does not follow on ${lines[i].posting_date} (${usd(lines[i - 1].balance_cents)} + ${usd(lines[i].amount_cents)} != ${usd(lines[i].balance_cents)})` };
  }
  return { account_number: [...accounts][0] || null, lines: lines.map(({ _row, ...l }) => l) };
}

/**
 * Complete statement months from a parsed export.
 * opts: { after: the account's latest statement end (YYYY-MM-DD) or null, priorEnding: its ending balance (cents) or null,
 *         today: YYYY-MM-DD (Central), cycleEnd(ym) -> the bank's cycle end for that month or null }
 * -> { statements: [{ period_start, period_end, beginning_balance_cents, ending_balance_cents, total_*, lines }], notes: [text], problems: [text] }
 */
function months(parsed, { after = null, priorEnding = null, today, cycleEnd = () => null } = {}) {
  const out = { statements: [], notes: [], problems: [] };
  const lines = (parsed && parsed.lines) || [];
  if (!lines.length) { out.notes.push('the export has no activity'); return out; }
  let cursor = after ? nextDay(after) : `${lines[0].posting_date.slice(0, 7)}-01`;
  let expectBegin = after ? priorEnding : null;
  // The month after the prior statement's month is the next statement month (a cycle ending 10/30 is followed by the
  // November statement from 10/31), never a one-day remainder.
  for (let ym = after ? nextMonth(day(after).slice(0, 7)) : cursor.slice(0, 7); ; ym = nextMonth(ym)) {
    const end = cycleEnd(ym) || lastOfMonth(ym);
    if (end >= today) { const later = lines.filter((l) => l.posting_date >= cursor).length; if (later) out.notes.push(`${later} line(s) from ${cursor} on belong to a statement month that has not ended; they come in with that month`); break; }
    if (end < cursor) continue;
    const inP = lines.filter((l) => l.posting_date >= cursor && l.posting_date <= end);
    const before = lines.filter((l) => l.posting_date < cursor);
    if (!inP.length && !before.length) { out.notes.push(`no activity in the export through ${end}`); cursor = nextDay(end); continue; }
    const ending = inP.length ? inP[inP.length - 1].balance_cents : before[before.length - 1].balance_cents;
    const beginning = inP.length ? inP[0].balance_cents - inP[0].amount_cents : ending;
    if (expectBegin != null && beginning !== Number(expectBegin)) {
      out.problems.push(`${cursor} to ${end}: the export starts at ${usd(beginning)} but the prior statement ended at ${usd(expectBegin)}; activity is missing from the export, so the month was not imported`);
      break;
    }
    if (!inP.length && !before.length) break;
    const sum = (f) => inP.filter(f).reduce((t, l) => t + l.amount_cents, 0);
    out.statements.push({ period_start: cursor, period_end: end, beginning_balance_cents: beginning, ending_balance_cents: ending,
      total_deposits_cents: sum((l) => l.amount_cents > 0), total_withdrawals_cents: -sum((l) => l.amount_cents < 0), total_fees_cents: -sum((l) => l.transaction_type === 'fee'), total_interest_cents: sum((l) => l.transaction_type === 'interest'),
      lines: inP.map(({ balance_cents, ...l }) => l) });
    expectBegin = ending; cursor = nextDay(end);
  }
  return out;
}

module.exports = { parse, months, splitCsvLine };
