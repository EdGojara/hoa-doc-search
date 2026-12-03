// ============================================================================
// lib/close/statement_review.js  (Ed 2026-12-01: Kat's financial statement review)
// ----------------------------------------------------------------------------
// Ed: "incorporate this type of financial statement review into Kat's standard
// monthly closing process for every association. She should identify these
// issues before presenting financial statements to me."
//
// Part of the month-end close (lib/close/*), not a parallel system: gatherStatementReview
// reads the books for the month (gather.js), analyzeStatementReview is PURE (the same
// facts always give the same findings) and controls.js turns the findings into the
// FS-01..FS-07 close controls. While an FS control is open the close is not clean.
//
//   FS-01  Fund classification: revenue and expense posted to a fund other than the
//          account's own fund (the chart's fund), or interest posted to a fund other than
//          the bank account's fund. Correction: move it to its fund through the interfund
//          due-to / due-from pair, the way a correct entry records it.
//   FS-02  Budget mapping: actuals concentrated in a general account while the budget
//          sits in its specific sibling accounts. Correction only from the records (the
//          bill's own lines name the sibling; the insurance program's coverage premiums).
//          The approved budget is never changed.
//   FS-03  Chart hygiene: duplicate accounts, overlapping maintenance accounts, negative
//          expense balances with their cause.
//   FS-04  Gaps: budgeted expenses with no or little actual, checked against the recurring
//          expense review (contracts, history), the prior system's detail and siblings.
//   FS-05  Unusual entries: large lump entries; a transfer is checked against the budget's
//          monthly schedule and against the bank (allocation vs cash transfer).
//   FS-06  Variance explanations: material budget variances, each with a draft explanation
//          built from the records and its sources.
//   FS-07  Presentation: account descriptions, duplicate labels, spelling, fund
//          abbreviations.
//
// Each finding is classified: accounting_error, reporting_issue or legitimate_variance.
// An accounting error carries the correcting journal entries Kat PREPARES (journal-entry
// run, lib/accounting/monthly_runs); nothing here posts. The owner approves each run.
// ============================================================================
const { fetchAllQuery } = require('../db/fetch_all');

const REVIEW_VERSION = 'fsr-1';
const T = {
  lump_min: 1000000,                // $10,000: a manual entry at or above this is a lump entry
  lump_budget_months: 3,            // ...or three months of the account's budget
  concentration_excess: 100000,     // $1,000 over budget in the general account
  concentration_share: 0.5,         // and 50% over its own budget
  sibling_empty_share: 0.10,        // a sibling with budget and under 10% of it in actual
  gap_min_budget: 50000,            // $500 year-to-date budget
  gap_share: 0.25,                  // actual under 25% of the year-to-date budget
  var_abs: 500000,                  // $5,000
  var_min: 250000, var_pct: 0.10,   // or $2,500 and 10%
  mtd_abs: 250000, mtd_pct: 0.25,   // a month: $2,500 and 25%
};
const MISSPELLINGS = {
  adminstrative: 'Administrative', administative: 'Administrative', maintance: 'Maintenance', maintainance: 'Maintenance', maintenence: 'Maintenance',
  miscellanous: 'Miscellaneous', miscelaneous: 'Miscellaneous', misc: null, recievable: 'Receivable', reciept: 'Receipt', reciepts: 'Receipts',
  commitee: 'Committee', seperate: 'Separate', occurence: 'Occurrence', liablity: 'Liability', insurence: 'Insurance', expences: 'Expenses',
  utilites: 'Utilities', landscapping: 'Landscaping', secuirty: 'Security', managment: 'Management', assesment: 'Assessment', assesments: 'Assessments',
  electic: 'Electric', irigation: 'Irrigation', accomodation: 'Accommodation', fun: null,
};
const MINOR = new Set(['a', 'an', 'and', 'or', 'of', 'the', 'to', 'for', 'in', 'on', 'at', 'by', 'from', 'with', 'per', 'vs']);
const GENERIC = new Set(['repair', 'repairs', 'maintenance', 'service', 'services', 'operating', 'management', 'expense', 'expenses', 'and', 'other', 'misc', 'miscellaneous', 'supplies', 'general', 'administrative', 'common', 'area', 'fees', 'fee']);

const day = (d) => (d ? String(d).slice(0, 10) : null);
const ym = (d) => String(d || '').slice(0, 7);
const money = (c) => { const n = Number(c || 0) / 100; const s = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); return n < 0 ? `($${s})` : `$${s}`; };
const norm = (s) => String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
const stem = (w) => w.replace(/(ies)$/, 'y').replace(/^(.{4,})ing$/, '$1').replace(/([^s])s$/, '$1');
const tokens = (s) => norm(s).split(' ').filter(Boolean).map(stem);
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const monthName = (d) => `${MONTHS[Number(String(d).slice(5, 7)) - 1]} ${String(d).slice(0, 4)}`;
const lastDay = (ymStr) => { const [y, m] = ymStr.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };
const prevDay = (d) => new Date(Date.parse(`${d}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
const nat = (type, l) => (type === 'revenue' ? Number(l.credit_cents || 0) - Number(l.debit_cents || 0) : Number(l.debit_cents || 0) - Number(l.credit_cents || 0));

// Kat's deadline for a month's review findings: her second accounting day (the 10th) of the
// following month. Past it, the open findings escalate to the owner (Mission Control, readiness).
function reviewDue(periodEnd) {
  const [y, m] = String(periodEnd).slice(0, 7).split('-').map(Number);
  return new Date(Date.UTC(y, m, 10)).toISOString().slice(0, 10);
}
function escalation(due, today) {
  if (!due) return null;
  return String(today).slice(0, 10) > due ? { escalated: true, to: 'Ed', since: due, text: `Past Kat's ${due} deadline: escalated to the owner.` } : { escalated: false, to: null, text: `Kat's deadline ${due}; escalates to the owner after it.` };
}

// ---------------------------------------------------------------- interfund pair
// The accounts that carry "fund X owes fund Y": the payable in X (Due to Y ...) and the
// receivable in Y (Due from X ...). A name that only contains the words (a garbled name)
// loses to one that starts with them.
function interfundAccounts(f, fromCode, toCode) {
  const fund = (c) => f.funds.find((x) => x.code === c);
  const X = fund(fromCode), Y = fund(toCode);
  if (!X || !Y) return null;
  const nm = (z) => norm(z.name);
  const pick = (fundCode, type, lead, other) => f.accounts
    .filter((a) => a.fund_code === fundCode && a.type === type && a.is_active !== false && norm(a.name).includes(lead) && norm(a.name).includes(nm(other)))
    .sort((a, b) => (norm(a.name).startsWith(lead) ? 0 : 1) - (norm(b.name).startsWith(lead) ? 0 : 1) || String(a.number).localeCompare(String(b.number)))[0] || null;
  const payable = pick(fromCode, 'liability', 'due to', Y);
  const receivable = pick(toCode, 'asset', 'due from', X);
  return payable && receivable ? { payable, receivable } : null;
}

// Lines that move `amount` of account `acct` (natural sign of its type) from fund `from` to fund `to`.
function moveBetweenFunds(f, acct, type, amount, from, to) {
  const ifa = interfundAccounts(f, from, to);   // `from` now owes `to` what it held
  const rev = type === 'revenue';
  const a = Math.abs(amount);
  const pos = amount > 0;
  if (!ifa) return null;
  // revenue moving out of `from` (credit balance): Dr acct@from, Cr payable@from; Dr receivable@to, Cr acct@to.
  // expense moving out of `from` (debit balance): Cr acct@from, Dr acct@to, and `to` owes `from`.
  if (rev === pos) {
    return [
      { account_number: acct, fund_code: from, debit_cents: a, credit_cents: 0 },
      { account_number: ifa.payable.number, fund_code: from, debit_cents: 0, credit_cents: a },
      { account_number: ifa.receivable.number, fund_code: to, debit_cents: a, credit_cents: 0 },
      { account_number: acct, fund_code: to, debit_cents: 0, credit_cents: a },
    ];
  }
  const back = interfundAccounts(f, to, from);
  if (!back) return null;
  return [
    { account_number: acct, fund_code: to, debit_cents: a, credit_cents: 0 },
    { account_number: back.payable.number, fund_code: to, debit_cents: 0, credit_cents: a },
    { account_number: back.receivable.number, fund_code: from, debit_cents: a, credit_cents: 0 },
    { account_number: acct, fund_code: from, debit_cents: 0, credit_cents: a },
  ];
}

// The posting date and prior-period flag for a correction of activity dated `d`.
// Ed 2026-12-02: activity of the CURRENT fiscal year from before the GL cutover (e.g. January to July 2026 with an
// 8/1/2026 cutover) is current-year activity. It is recorded on the first postable date (the cutover) with a memo naming
// the months, and is never flagged or labelled prior period: the year-to-date statements show it as the year's activity.
// Only activity of an EARLIER fiscal year is a prior-period item (prior_period_through).
function correctionDate(f, d) {
  const cut = f.cutover_date;
  if (!cut || d >= cut) return { posting_date: d };
  if (f.fiscal_year_start && d >= f.fiscal_year_start) return { posting_date: cut };
  return { posting_date: cut, prior_period_through: prevDay(cut) };
}
// The current fiscal year's months before the cutover, named: "January to July 2026" (null when there are none).
function catchUpMonths(f) {
  const cut = f.cutover_date; if (!cut) return null;
  const fy = f.fiscal_year_start && f.fiscal_year_start < cut ? f.fiscal_year_start : null; if (!fy) return null;
  const last = prevDay(cut); if (last < fy) return null;
  const a = `${MONTHS[Number(fy.slice(5, 7)) - 1]}${fy.slice(0, 4) !== last.slice(0, 4) ? ` ${fy.slice(0, 4)}` : ''}`;
  const b = `${MONTHS[Number(last.slice(5, 7)) - 1]} ${last.slice(0, 4)}`;
  return fy.slice(0, 7) === last.slice(0, 7) ? b : `${a} to ${b}`;
}
const carryPhrase = (f) => (catchUpMonths(f) ? `prior system, ${catchUpMonths(f)}` : 'prior system year to date');

// ======================================================================= ANALYSIS (pure)
function analyzeStatementReview(f, { recurring = null } = {}) {
  const findings = [];
  const A = new Map(f.accounts.map((a) => [String(a.number), a]));
  const rowsBy = new Map(); for (const r of f.rows) rowsBy.set(`${r.account_number}|${r.fund_code || ''}`, r);
  const pe = f.period_end, ps = f.period_start;
  const linesFor = (num, fund) => f.lines.filter((l) => l.account_number === num && (fund === undefined || l.fund_code === fund));
  const push = (x) => findings.push({ owner: 'Kat', due: f.due, ...x });
  const fundName = (c) => { const x = f.funds.find((z) => z.code === c); return x ? (/fund$/i.test(x.name) ? x.name : `${x.name} Fund`) : c; };

  // ---------------------------------------------------------------- FS-01 fund classification
  for (const r of f.rows) {
    const a = A.get(String(r.account_number)); if (!a || a.subtype === 'interfund_transfer' || !['revenue', 'expense'].includes(a.type)) continue;
    const home = a.fund_code; const here = r.fund_code || null;
    if (!home || !here || home === here || !Number(r.ytd_actual_cents)) continue;
    const ls = linesFor(a.number, here);
    const bySource = new Map();
    for (const l of ls) { const k = l.je_id; if (!bySource.has(k)) bySource.set(k, { je_id: l.je_id, reference: l.reference, posting_date: l.posting_date, source_module: l.source_module, description: l.description, amount: 0, interfund: !!l.je_has_interfund }); bySource.get(k).amount += nat(a.type, l); }
    const sources = [...bySource.values()].filter((s) => s.amount !== 0).sort((x, y) => x.posting_date.localeCompare(y.posting_date) || x.reference.localeCompare(y.reference));
    const conv = sources.filter((s) => s.source_module === 'opening_entry');
    const manualNoBridge = sources.filter((s) => s.source_module !== 'opening_entry' && !s.interfund);
    const items = []; let unprepared = 0;
    for (const s of sources) {
      const lines = moveBetweenFunds(f, a.number, a.type, s.amount, here, home);
      if (!lines) { unprepared += s.amount; continue; }
      const when = correctionDate(f, s.posting_date);
      items.push({ id: `FSR:FUND:${s.reference}:${a.number}:${here}>${home}`, ...when, label: `${a.number} ${a.name}: ${money(s.amount)} from ${fundName(here)} to ${fundName(home)} (${s.reference})`,
        description: `Fund classification correction: ${a.number} ${a.name} ${money(s.amount)} recorded in the ${fundName(here)} by ${s.reference} belongs to the ${fundName(home)} (the account's fund); moved through the interfund accounts.`,
        lines: lines.map((l) => ({ ...l, memo: `Fund classification: ${s.reference}${s.source_module === 'opening_entry' && catchUpMonths(f) ? ` (${catchUpMonths(f)} activity)` : ''}` })),
        evidence: { basis: `${s.reference} (${s.posting_date}, ${s.source_module || 'manual'}) recorded ${a.number} ${a.name} in the ${fundName(here)}; the chart assigns ${a.number} to the ${fundName(home)}. The correction moves ${money(s.amount)} to the ${fundName(home)} and records what the ${fundName(here)} owes it through the interfund accounts, the same way the correctly posted entries do.`, source_reference: s.reference } });
    }
    const why = [];
    if (conv.length) why.push(`${money(conv.reduce((t, s) => t + s.amount, 0))} came in with the conversion opening balances (${conv.map((s) => s.reference).join(', ')}): the prior system's trial balance carried it in the ${fundName(here)}`);
    if (manualNoBridge.length) why.push(`${money(manualNoBridge.reduce((t, s) => t + s.amount, 0))} was posted by ${manualNoBridge.length} entr${manualNoBridge.length === 1 ? 'y' : 'ies'} (${manualNoBridge.slice(0, 12).map((s) => s.reference).join(', ')}${manualNoBridge.length > 12 ? ', ...' : ''}) to the ${fundName(here)} without the interfund entry the correctly posted entries carry`);
    const other = sources.filter((s) => !conv.includes(s) && !manualNoBridge.includes(s));
    if (other.length) why.push(`${money(other.reduce((t, s) => t + s.amount, 0))} by ${other.map((s) => s.reference).join(', ')}`);
    push({ code: 'FS-01', point: 1, key: `fund:${a.number}:${here}`, classification: 'accounting_error', accounts: [a.number], fund: here, amount_cents: Number(r.ytd_actual_cents), mtd_cents: Number(r.mtd_actual_cents || 0),
      title: `${a.number} ${a.name}: ${money(r.ytd_actual_cents)} year to date is in the ${fundName(here)}; the account belongs to the ${fundName(home)}`,
      cause: `${why.join('; ')}.`,
      correction: items.length ? { items, total_cents: items.reduce((t, i) => t + Math.abs(i.lines[0].debit_cents || i.lines[0].credit_cents), 0) } : null,
      action: items.length ? `Approve Kat's correction (${items.length} entr${items.length === 1 ? 'y' : 'ies'}) in her queue; the ${fundName(here)} then owes the ${fundName(home)} ${money(Math.abs(r.ytd_actual_cents))} through the interfund accounts until the cash is moved.` : `No interfund accounts between the ${fundName(here)} and the ${fundName(home)} in the chart; add them, then Kat prepares the correction.`,
      ...(unprepared ? { unprepared_cents: unprepared } : {}) });
  }
  // Interest follows the bank account it was earned on.
  for (const l of f.lines) {
    if (!l.bank_fund_code || !l.fund_code || l.bank_fund_code === l.fund_code) continue;
    const a = A.get(l.account_number); if (!a || a.type !== 'revenue' || !/interest/i.test(a.name)) continue;
    if (findings.some((x) => x.code === 'FS-01' && x.accounts.includes(a.number) && x.fund === l.fund_code)) continue;
    push({ code: 'FS-01', point: 1, key: `bankfund:${l.reference}:${a.number}`, classification: 'accounting_error', accounts: [a.number], fund: l.fund_code, amount_cents: nat('revenue', l),
      title: `${a.number} ${a.name} ${money(nat('revenue', l))} (${l.reference}) is in the ${fundName(l.fund_code)}, but it was earned on ${l.bank_label} (${fundName(l.bank_fund_code)})`,
      cause: 'Interest belongs to the fund that owns the bank account it was earned on.', correction: null,
      action: `Reclassify to the ${fundName(l.bank_fund_code)}'s interest account; Kat prepares it with the bank statement as support.` });
  }
  // Restricted-purpose income assigned to Operating in the chart.
  for (const a of f.accounts) {
    if (a.type !== 'revenue' || a.is_active === false || a.fund_code !== f.operating_code) continue;
    const owner = f.funds.find((x) => x.code !== f.operating_code && x.type !== 'reserve' && norm(x.name).length > 3 && norm(a.name).includes(norm(x.name)));
    if (!owner) continue;
    push({ code: 'FS-01', point: 1, key: `chartfund:${a.number}`, classification: 'reporting_issue', accounts: [a.number], amount_cents: 0,
      title: `${a.number} ${a.name} is assigned to Operating in the chart, but its name is the ${fundName(owner.code)}'s purpose`, cause: 'Restricted-purpose income is recorded in its own fund.', correction: null,
      action: `Confirm the account's fund; if it is the ${fundName(owner.code)}'s income, move the account to that fund (chart change for the owner's approval).` });
  }

  // ---------------------------------------------------------------- FS-02 budget mapping
  const famOf = (a) => norm(String(a.name).split(/\s+-\s+|:/)[0]).split(' ').filter(Boolean).map(stem).join(' ');
  const families = new Map();
  for (const r of f.rows) {
    const a = A.get(String(r.account_number)); if (!a || a.type !== 'expense') continue;
    const k = `${famOf(a)}|${r.fund_code || ''}`; if (!families.has(k)) families.set(k, []); families.get(k).push({ a, r });
  }
  const mappingFindings = [];
  for (const [k, mem] of families) {
    if (mem.length < 2) continue;
    const ytdA = (m) => Number(m.r.ytd_actual_cents || 0), ytdB = (m) => Number(m.r.ytd_budget_cents || 0);
    const general = mem.filter((m) => ytdA(m) - ytdB(m) >= T.concentration_excess && ytdA(m) - ytdB(m) >= T.concentration_share * Math.max(ytdB(m), 1));
    const empty = mem.filter((m) => ytdB(m) > 0 && ytdA(m) <= T.sibling_empty_share * ytdB(m));
    if (!general.length || !empty.length) continue;
    for (const g of general) {
      const items = []; const evidence = [];
      // (1) The bill's own lines name the sibling (e.g. "Street Lighting" -> Electricity - Street Lights).
      for (const s of empty) {
        const want = tokens(String(s.a.name).split(/\s+-\s+|:/).slice(1).join(' ') || s.a.name).filter((w) => !GENERIC.has(w) && w.length > 2);
        if (!want.length) continue;
        for (const inv of f.invoices.filter((i) => i.accounts.includes(g.a.number))) {
          const hit = inv.lines.find((d) => { const t = new Set(tokens(d)); return want.every((w) => t.has(w)); });
          if (!hit) continue;
          const onG = inv.je_lines.filter((l) => l.account_number === g.a.number && l.fund_code === g.r.fund_code).reduce((t, l) => t + nat('expense', l), 0);
          if (!onG || inv.posting_date > pe) continue;
          items.push({ id: `FSR:MAP:${inv.reference}:${g.a.number}>${s.a.number}`, posting_date: inv.posting_date, label: `${inv.vendor || 'bill'} ${inv.invoice_number || ''} ${money(onG)}: ${g.a.number} to ${s.a.number}`.trim(),
            description: `Reclassification: ${inv.vendor || 'bill'} invoice ${inv.invoice_number || ''} (${inv.reference}) is ${s.a.name.toLowerCase()} ("${hit.slice(0, 80)}"), recorded to ${g.a.number} ${g.a.name}; moved to ${s.a.number} ${s.a.name}.`,
            lines: [{ account_number: s.a.number, fund_code: g.r.fund_code, debit_cents: onG, credit_cents: 0, memo: `Reclass from ${g.a.number}: ${inv.reference}` }, { account_number: g.a.number, fund_code: g.r.fund_code, debit_cents: 0, credit_cents: onG, memo: `Reclass to ${s.a.number}: ${inv.reference}` }],
            evidence: { basis: `${inv.vendor || 'Vendor'} account ${inv.vendor_account || 'n/a'}, invoice ${inv.invoice_number || 'n/a'} (${inv.reference}, ${inv.posting_date}): its line "${hit.slice(0, 120)}" is the charge budgeted in ${s.a.number} ${s.a.name}. The whole bill was coded to ${g.a.number}.`, ap_invoice_id: inv.id } });
          evidence.push(`${inv.reference} ${money(onG)} (${inv.vendor || ''} ${inv.invoice_number || ''})`);
        }
      }
      // (2) Insurance: the program in force splits the premium by coverage line.
      if (/insurance/.test(k) && f.insurance && f.insurance.policies.length) {
        const prog = f.insurance;
        const shares = new Map(); let tot = 0;
        for (const p of prog.policies) {
          if (!p.premium_cents) continue;
          const toks = tokens(p.coverage_line).filter((w) => !GENERIC.has(w) && w.length > 2);
          const sib = mem.find((m) => m !== g && toks.length && toks.every((w) => new Set(tokens(m.a.name)).has(w)))
            || (/property/i.test(p.coverage_line) ? g : mem.find((m) => m !== g && /other/i.test(m.a.name)) || g);
          shares.set(sib.a.number, (shares.get(sib.a.number) || 0) + p.premium_cents); tot += p.premium_cents;
        }
        const split = (amt) => { const out = []; let used = 0; const ent = [...shares.entries()].sort((x, y) => y[1] - x[1]);
          ent.forEach(([n, c], i) => { const v = i === ent.length - 1 ? amt - used : Math.round(amt * c / tot); used += v; out.push([n, v]); }); return out.filter(([n, v]) => v && n !== g.a.number); };
        if (tot > 0) {
          const inProg = (d) => d >= prog.start && (!prog.end || d < prog.end);
          const amort = linesFor(g.a.number, g.r.fund_code).filter((l) => l.source_module !== 'opening_entry' && inProg(l.posting_date));
          const byJe = new Map(); for (const l of amort) byJe.set(l.reference, { ref: l.reference, date: l.posting_date, amt: (byJe.get(l.reference) || { amt: 0 }).amt + nat('expense', l) });
          const carry = Number(g.r.ytd_carryforward_cents || 0);
          const parts = [...byJe.values()].filter((x) => x.amt > 0);
          if (carry > 0 && f.carry_from && inProg(f.carry_from) && f.carry_through && inProg(f.carry_through)) parts.unshift({ ref: `conversion opening year to date (${catchUpMonths(f) || 'prior system'})`, date: f.carry_through, amt: carry, carry: true });
          for (const p of parts) {
            const sp = split(p.amt); if (!sp.length) continue;
            const moved = sp.reduce((t, [, v]) => t + v, 0);
            items.push({ id: `FSR:INS:${p.carry ? `CARRY-${f.carry_through}` : p.ref}:${g.a.number}`, ...correctionDate(f, p.carry ? f.carry_through : p.date),
              label: `${p.ref}: ${money(p.amt)} insurance split by coverage`, description: `Reclassification by coverage: ${money(moved)} of ${p.ref} ${money(p.amt)} insurance expense moved from ${g.a.number} to the coverage accounts budgeted for it.`,
              lines: [...sp.map(([n, v]) => ({ account_number: n, fund_code: g.r.fund_code, debit_cents: v, credit_cents: 0, memo: `Coverage split of ${p.ref}` })), { account_number: g.a.number, fund_code: g.r.fund_code, debit_cents: 0, credit_cents: moved, memo: `Coverage split of ${p.ref}` }],
              evidence: { basis: `Insurance program ${prog.start} to ${prog.end || 'open'} (${prog.label}) in trustEd, from the policy documents: ${prog.policies.filter((x) => x.premium_cents).map((x) => `${x.coverage_line} ${x.carrier || ''} policy ${x.policy_number || 'n/a'} ${x.effective || prog.start} to ${x.expires || prog.end || 'n/a'} premium ${money(x.premium_cents)}${x.document_id ? ` (document ${String(x.document_id).slice(0, 8)})` : ''}`).join('; ')}; the expense is split in those proportions (${sp.map(([n, v]) => `${n} ${money(v)}`).join(', ')}, rest stays in ${g.a.number}).`, program_id: prog.id } });
            evidence.push(`${p.ref} ${money(p.amt)} split by the program's coverage premiums`);
          }
          const outside = linesFor(g.a.number, g.r.fund_code).filter((l) => l.source_module !== 'opening_entry' && !inProg(l.posting_date) && l.posting_date <= pe).reduce((t, l) => t + nat('expense', l), 0);
          if (outside) evidence.push(`${money(outside)} posted after the program ended (${prog.end}): the renewal's coverage premiums are not recorded in trustEd, so that part is not split`);
        }
      }
      const reclass = items.reduce((t, i) => t + i.lines.filter((l) => l.account_number !== g.a.number).reduce((s, l) => s + l.debit_cents, 0), 0);
      const fam = mem.map((m) => `${m.a.number} ${m.a.name}: actual ${money(ytdA(m))}, budget ${money(ytdB(m))}`).join('; ');
      const famA = mem.reduce((t, m) => t + ytdA(m), 0), famB = mem.reduce((t, m) => t + ytdB(m), 0);
      const carry = Number(g.r.ytd_carryforward_cents || 0);
      mappingFindings.push({ code: 'FS-02', point: 2, key: `map:${g.a.number}`, classification: items.length ? 'accounting_error' : 'reporting_issue', accounts: mem.map((m) => m.a.number), amount_cents: ytdA(g) - ytdB(g),
        title: `${g.a.number} ${g.a.name} holds ${money(ytdA(g))} year to date against a ${money(ytdB(g))} budget, while ${empty.map((m) => `${m.a.number} ${m.a.name} (budget ${money(ytdB(m))})`).join(' and ')} ${empty.length === 1 ? 'is' : 'are'} empty`,
        cause: `The actual is recorded in the general account while the approved budget is spread over the specific accounts (${fam}). Together: actual ${money(famA)} vs budget ${money(famB)}.${items.length ? ` The records identify ${money(reclass)} as belonging to the budgeted accounts: ${evidence.join('; ')}.` : ' No bill or program record in trustEd identifies which charges belong to which account.'}${carry ? ` ${money(carry)} of ${g.a.number} is the prior system's January to July total, which carries no bill detail in trustEd and stays in ${g.a.number}; the statement compares the group on its subtotal line.` : ''}`,
        correction: items.length ? { items, total_cents: reclass } : null,
        action: items.length ? 'Approve Kat\'s reclassification; the approved budget is unchanged.' : 'Report the group on one subtotal line (statement mapping) and record which charges belong to which account going forward. The approved budget is unchanged.' });
    }
  }
  findings.push(...mappingFindings.map((x) => ({ owner: 'Kat', due: f.due, ...x })));

  // ---------------------------------------------------------------- FS-03 chart hygiene
  const active = f.accounts.filter((a) => ['revenue', 'expense'].includes(a.type) && a.is_active !== false);
  const used = (a) => f.rows.some((r) => r.account_number === a.number && [r.ytd_actual_cents, r.ytd_budget_cents, r.annual_budget_cents].some((v) => Number(v || 0)));
  const byName = new Map(); for (const a of active) { const k = `${a.type}|${a.fund_code}|${norm(a.name)}`; if (!byName.has(k)) byName.set(k, []); byName.get(k).push(a); }
  for (const [, as] of byName) {
    if (as.length < 2 || !as.some(used)) continue;
    const r = (a) => rowsBy.get(`${a.number}|${a.fund_code}`) || {};
    const keep = [...as].sort((x, y) => Number(r(y).annual_budget_cents || 0) - Number(r(x).annual_budget_cents || 0) || String(x.number).localeCompare(String(y.number)))[0];
    const items = [];
    for (const d of as.filter((x) => x !== keep)) {
      const rd = r(d); if (Number(rd.annual_budget_cents || 0)) continue;
      const bySrc = new Map();
      for (const l of linesFor(d.number, d.fund_code)) { if (l.posting_date > pe) continue; const k2 = l.source_module === 'opening_entry' ? 'CARRY' : l.reference; const cur = bySrc.get(k2) || { ref: l.reference, date: l.posting_date, amt: 0, carry: l.source_module === 'opening_entry' }; cur.amt += nat(d.type, l); bySrc.set(k2, cur); }
      for (const s of bySrc.values()) {
        if (!s.amt) continue;
        const debitKeep = (d.type === 'expense') === (s.amt > 0); const v = Math.abs(s.amt);
        items.push({ id: `FSR:DUP:${s.carry ? `CARRY-${s.date}` : s.ref}:${d.number}>${keep.number}`, ...correctionDate(f, s.carry ? prevDay(f.cutover_date || s.date) : s.date),
          label: `${d.number} to ${keep.number} ${money(s.amt)} (${s.carry ? carryPhrase(f) : s.ref})`, description: `Duplicate account: ${d.number} ${d.name} ${money(s.amt)} (${s.carry ? carryPhrase(f) : s.ref}) moved to ${keep.number} ${keep.name}, the budgeted account.`,
          lines: [{ account_number: keep.number, fund_code: keep.fund_code, debit_cents: debitKeep ? v : 0, credit_cents: debitKeep ? 0 : v, memo: `Merge of duplicate ${d.number}${s.carry && catchUpMonths(f) ? ` (${catchUpMonths(f)})` : ''}` }, { account_number: d.number, fund_code: d.fund_code, debit_cents: debitKeep ? 0 : v, credit_cents: debitKeep ? v : 0, memo: `Merge into ${keep.number}${s.carry && catchUpMonths(f) ? ` (${catchUpMonths(f)})` : ''}` }],
          evidence: { basis: `${d.number} and ${keep.number} are both "${keep.name}" in the ${fundName(keep.fund_code)}; the budget is in ${keep.number}. ${d.number} carries ${money(s.amt)} from ${s.carry ? 'the conversion opening year to date' : s.ref}.`, source: `ledger:${d.number} ${s.carry ? 'conversion opening year to date' : s.ref}` } });
      }
    }
    push({ code: 'FS-03', point: 3, key: `dup:${as.map((a) => a.number).join('/')}`, classification: 'reporting_issue', accounts: as.map((a) => a.number), amount_cents: as.reduce((t, a) => t + Number(r(a).ytd_actual_cents || 0), 0),
      title: `Duplicate accounts: ${as.map((a) => `${a.number} ${a.name}`).join(' and ')}`,
      cause: `Two active accounts with the same description in the ${fundName(keep.fund_code)}. ${as.map((a) => `${a.number}: actual ${money(r(a).ytd_actual_cents)}, budget ${money(r(a).ytd_budget_cents)}`).join('; ')}.`,
      correction: items.length ? { items, total_cents: items.reduce((t, i) => t + i.lines[0].debit_cents + i.lines[0].credit_cents, 0) } : null,
      action: `${items.length ? 'Approve Kat\'s reclassification into the budgeted account, then ' : ''}inactivate the duplicate (${as.filter((x) => x !== keep).map((x) => x.number).join(', ')}) so nothing is coded to it again (chart change for the owner's approval).` });
  }
  // Overlapping maintenance accounts: same distinctive subject, both repair / maintenance, or both catch-alls.
  const mx = active.filter((a) => a.type === 'expense' && /repair|maint|maintance/i.test(a.name) && used(a));
  const subj = (a) => tokens(a.name).filter((w) => !GENERIC.has(w) && w.length > 2 && !/^maint/.test(w));
  const seen = new Set();
  for (let i = 0; i < mx.length; i++) for (let j = i + 1; j < mx.length; j++) {
    const x = mx[i], y = mx[j]; if (x.fund_code !== y.fund_code) continue;
    const sx = subj(x), sy = subj(y);
    const shared = sx.filter((w) => sy.includes(w));
    const catchAll = !sx.length && !sy.length;
    if (!shared.length && !catchAll) continue;
    const k = [x.number, y.number].sort().join('/'); if (seen.has(k)) continue; seen.add(k);
    const rx = rowsBy.get(`${x.number}|${x.fund_code}`) || {}, ry = rowsBy.get(`${y.number}|${y.fund_code}`) || {};
    push({ code: 'FS-03', point: 3, key: `overlap:${k}`, classification: 'reporting_issue', accounts: [x.number, y.number], amount_cents: 0,
      title: `Overlapping maintenance accounts: ${x.number} ${x.name} and ${y.number} ${y.name}`,
      cause: `${catchAll ? 'Both are general catch-all repair accounts' : `Both record ${shared.join(', ')} work`}, so the same kind of cost can land in either (${x.number}: actual ${money(rx.ytd_actual_cents)}, budget ${money(rx.ytd_budget_cents)}; ${y.number}: actual ${money(ry.ytd_actual_cents)}, budget ${money(ry.ytd_budget_cents)}).`,
      correction: null, action: 'Decide one account for this work (chart change for the owner\'s approval) and map both to one statement line until then. No money moves.' });
  }
  // Negative expense balances, month or year to date, with their cause:
  //   * year to date negative because owner charges are credited to the expense and the account has no cost to
  //     recover (a fee charged to owners is income): accounting error, reclassified to the income account;
  //   * a month negative because a void's reversal is dated in a later month: accounting error (period);
  //   * a month negative from bill-backs of costs recorded earlier (a recovery of a real cost): legitimate.
  for (const r of f.rows) {
    const a = A.get(String(r.account_number)); if (!a || a.type !== 'expense' || a.subtype === 'interfund_transfer') continue;
    const mtd = Number(r.mtd_actual_cents || 0), ytd = Number(r.ytd_actual_cents || 0);
    if (mtd >= 0 && ytd >= 0) continue;
    const ls = linesFor(a.number, r.fund_code).filter((l) => l.posting_date <= pe && l.source_module !== 'opening_entry');
    const carry = Number(r.ytd_carryforward_cents || 0);
    const debits = ls.filter((l) => nat('expense', l) > 0 && !l.is_void_pair).reduce((t, l) => t + nat('expense', l), 0);
    const credits = ls.filter((l) => nat('expense', l) < 0);
    const ownerCharge = credits.filter((l) => l.je_has_receivable && !l.is_void_pair && l.source_module !== 'ap_billback');
    const lateVoid = credits.filter((l) => l.void_reversal_date && ym(l.void_reversal_date) !== ym(l.posting_date) && ym(l.posting_date) <= ym(pe) && l.void_reversal_date > pe);
    const monthCredits = credits.filter((l) => l.posting_date >= ps);
    const parts = []; const items = []; let cls = 'legitimate_variance';
    if (ytd < 0 && (ownerCharge.length || carry < 0)) {
      cls = 'accounting_error';
      const amt = ownerCharge.reduce((t, l) => t - nat('expense', l), 0);
      const target = revenueTargetFor(f, a);
      if (ownerCharge.length) parts.push(`${money(amt)} is ${ownerCharge.length} owner charge${ownerCharge.length === 1 ? '' : 's'} (${ownerCharge.slice(0, 8).map((l) => l.reference).join(', ')}${ownerCharge.length > 8 ? ', ...' : ''}: "${String(ownerCharge[0].description || '').slice(0, 60)}") credited to the expense`);
      if (carry < 0) parts.push(`${money(-carry)} of credits came with the prior system's January to July activity (conversion opening year to date)`);
      parts.push(`the account carries ${money(debits)} of cost this year, so the charges are income, not a recovery of a cost`);
      if (target) {
        const byMonth = new Map(); for (const l of ownerCharge) { const k = ym(l.posting_date); byMonth.set(k, (byMonth.get(k) || 0) - nat('expense', l)); }
        if (carry < 0 && f.cutover_date) byMonth.set('CARRY', -carry);
        for (const [m, v] of byMonth) {
          const carryItem = m === 'CARRY';
          items.push({ id: `FSR:NEG:${a.number}:${carryItem ? `CARRY-${f.cutover_date}` : m}>${target.number}`, ...(carryItem ? correctionDate(f, prevDay(f.cutover_date)) : { posting_date: lastDay(m) > pe ? pe : lastDay(m) }),
            label: `${a.number} owner charges ${carryItem ? carryPhrase(f) : m} ${money(v)} to ${target.number}`, description: `Reclassification: owner charges credited to ${a.number} ${a.name} (${carryItem ? carryPhrase(f) : monthName(`${m}-01`)}) are income; moved to ${target.number} ${target.name}.`,
            lines: [{ account_number: a.number, fund_code: r.fund_code, debit_cents: v, credit_cents: 0, memo: `Owner charges reclassified to income${carryItem && catchUpMonths(f) ? ` (${catchUpMonths(f)})` : ''}` }, { account_number: target.number, fund_code: r.fund_code, debit_cents: 0, credit_cents: v, memo: `From ${a.number}${carryItem && catchUpMonths(f) ? ` (${catchUpMonths(f)})` : ''}` }],
            evidence: { basis: `${carryItem ? `The conversion opening year to date carries ${money(v)} of credits in ${a.number}` : `${ownerCharge.filter((l) => ym(l.posting_date) === m).map((l) => l.reference).join(', ')} charged owners and credited ${a.number}`}; ${a.number} has ${money(debits)} of cost this year, so a charge to an owner is income (${target.number} ${target.name}), not a reduction of the expense.`, source: `ledger:${a.number} ${carryItem ? 'conversion opening year to date' : ownerCharge.filter((l) => ym(l.posting_date) === m).map((l) => l.reference).slice(0, 8).join(', ')}` } });
        }
      }
    }
    if (mtd < 0) {
      if (lateVoid.length) {
        cls = 'accounting_error';
        parts.push(`${lateVoid.map((l) => `${l.reference} (${l.posting_date}) credited ${money(-nat('expense', l))} and was voided by a reversal dated ${l.void_reversal_date}, a later month, so ${monthName(l.posting_date)} still shows the credit`).join('; ')}`);
      }
      const rest = monthCredits.filter((l) => !lateVoid.includes(l) && !ownerCharge.includes(l));
      if (rest.length) parts.push(`${monthName(ps)} credits: ${rest.slice(0, 6).map((l) => `${l.reference} ${money(-nat('expense', l))} "${String(l.description || '').slice(0, 50)}"`).join('; ')}`);
      const monthDebits = ls.filter((l) => l.posting_date >= ps && nat('expense', l) > 0).reduce((t, l) => t + nat('expense', l), 0);
      parts.push(`${monthName(ps)} has ${money(monthDebits)} of cost against these credits`);
    }
    push({ code: 'FS-03', point: 3, key: `neg:${a.number}:${r.fund_code}`, classification: cls, accounts: [a.number], amount_cents: mtd < 0 ? mtd : ytd, mtd_cents: mtd, ytd_cents: ytd,
      title: `${a.number} ${a.name} is negative: ${mtd < 0 ? `${money(mtd)} for ${monthName(ps)}` : ''}${mtd < 0 && ytd < 0 ? ', ' : ''}${ytd < 0 ? `${money(ytd)} year to date` : ''}${ytd >= 0 ? ` (year to date ${money(ytd)})` : ''}`,
      cause: `${parts.join('; ')}.`,
      correction: items.length ? { items, total_cents: items.reduce((t, i) => t + i.lines[0].debit_cents, 0) } : null,
      action: items.length ? 'Approve Kat\'s reclassification to income.' : lateVoid.length ? `The void's reversal belongs in the month of the entry it voids (${lateVoid.map((l) => l.posting_date.slice(0, 7)).join(', ')}). The entry is on the homeowner control account, so a journal entry cannot move it: re-date the void through the void workflow, or accept that ${monthName(ps)} shows the credit and the reversal month shows the charge (year to date is right).` : 'A recovery of costs recorded earlier; explained on the statement, no entry.' });
  }

  // ---------------------------------------------------------------- FS-04 gaps
  const recurringBy = new Map();
  for (const x of (recurring && recurring.findings) || []) if (x.kind === 'MISSING') for (const n of String(x.account_number || '').split('/')) { if (!recurringBy.has(n)) recurringBy.set(n, []); recurringBy.get(n).push(x); }
  for (const r of f.rows) {
    const a = A.get(String(r.account_number)); if (!a || a.type !== 'expense' || a.subtype === 'interfund_transfer') continue;
    const b = Number(r.ytd_budget_cents || 0), act = Number(r.ytd_actual_cents || 0);
    if (b < T.gap_min_budget || act > T.gap_share * b) continue;
    const famFinding = mappingFindings.find((m) => m.accounts.includes(a.number) && !m.key.endsWith(`:${a.number}`));
    const hist = (f.history[a.number] || []).filter((h) => h.cents > 0);
    // The same months a year earlier: a cost the prior system recorded in most of them is expected this year too.
    const sameMonths = hist.filter((h) => Number(h.month.slice(5, 7)) <= Number(pe.slice(5, 7)));
    const miss = recurringBy.get(a.number) || [];
    const trusted = linesFor(a.number, r.fund_code).filter((l) => l.source_module !== 'opening_entry' && l.posting_date <= pe).reduce((t, l) => t + nat('expense', l), 0);
    const carry = Number(r.ytd_carryforward_cents || 0);
    let cls = 'legitimate_variance'; const why = [];
    if (miss.length) { cls = 'accounting_error'; why.push(`the recurring expense review expects it: ${miss.map((x) => x.text || `${x.vendor || 'vendor'} ${money(x.expected_cents)}`).join(' ')}`); }
    if (famFinding) { cls = cls === 'legitimate_variance' ? 'reporting_issue' : cls; why.push(`its costs are recorded in ${famFinding.accounts.find((n) => n !== a.number && famFinding.key.includes(n)) || 'a general account'} (see ${famFinding.code}: ${famFinding.title})`); }
    if (sameMonths.length >= Math.max(3, Math.ceil(Number(pe.slice(5, 7)) / 2)) && !trusted && !carry) { if (cls === 'legitimate_variance') cls = 'accounting_error'; why.push(`the prior system recorded it in ${sameMonths.length} of the same ${Number(pe.slice(5, 7))} months last year (${sameMonths.slice(-4).map((h) => `${h.month} ${money(h.cents)}`).join(', ')}) and nothing is recorded this year: a missing bill or a conversion gap`); }
    else if (hist.length && !trusted && !carry) why.push(`last year the prior system recorded it in ${hist.length} month${hist.length === 1 ? '' : 's'} (${hist.slice(-3).map((h) => `${h.month} ${money(h.cents)}`).join(', ')}), ${sameMonths.length ? `${sameMonths.length} of them` : 'none'} by ${MONTHS[Number(pe.slice(5, 7)) - 1]}: timing, not a pattern this year has missed`);
    if (!why.length || (why.length === 1 && /^last year/.test(why[0]))) why.push(`no contract, recurring bill or prior activity in trustEd's records expects it${hist.length ? ` (prior system: ${hist.length} month${hist.length === 1 ? '' : 's'} with activity)` : ''}; the money has not been spent`);
    push({ code: 'FS-04', point: 4, key: `gap:${a.number}:${r.fund_code}`, classification: cls, accounts: [a.number], amount_cents: act - b,
      title: `${a.number} ${a.name}: ${money(act)} actual against a ${money(b)} year-to-date budget`,
      cause: `${why.join('; ')}. Year to date: prior system ${money(carry)}, trustEd ${money(trusted)}.`, correction: null,
      action: cls === 'accounting_error' ? (miss.length ? 'Kat books or accrues the missing bills (cutoff run) and finds the source for any prior-system month.' : 'Kat finds the bills for the missing months in trustEd\'s records (AP, bank drafts) and books or accrues them; a conversion gap is corrected as a prior-period item.') : cls === 'reporting_issue' ? 'Resolved with the related mapping finding.' : 'Legitimate underspending: explained on the statement; no entry.' });
  }

  // A month with nothing where every one of the three months before it had activity: a missing bill, accrual or
  // bank posting (management fee, utilities, interest), unless the recurring review already lists it.
  const priorMonths = [1, 2, 3].map((k) => { const d = new Date(Date.UTC(Number(pe.slice(0, 4)), Number(pe.slice(5, 7)) - 1 - k, 1)); return d.toISOString().slice(0, 7); });
  for (const r of f.rows) {
    const a = A.get(String(r.account_number)); if (!a || !['revenue', 'expense'].includes(a.type) || a.subtype === 'interfund_transfer') continue;
    if (Number(r.mtd_actual_cents || 0) !== 0 || !Number(r.mtd_budget_cents || 0)) continue;
    if (f.cutover_date && priorMonths[2] < f.cutover_date.slice(0, 7)) continue;
    if (findings.some((x) => x.code === 'FS-04' && x.key === `gap:${a.number}:${r.fund_code}`)) continue;
    const ls = linesFor(a.number, r.fund_code).filter((l) => l.source_module !== 'opening_entry');
    const per = priorMonths.map((m) => ls.filter((l) => ym(l.posting_date) === m).reduce((t, l) => t + nat(a.type, l), 0));
    if (!per.every((v) => v > 0)) continue;
    const miss = recurringBy.get(a.number) || [];
    // The vendor and the amount come from the vendor's own bills in those months: a line that nets to nothing there (a
    // voided bill and its reversal, a miscoding moved out) is not a second vendor, and a conversion re-post of a prior-
    // system month (CONV-*-REPOST-*, dated at the cutover) is not that month's bill.
    const inWin = ls.filter((l) => priorMonths.includes(ym(l.posting_date)) && !/^CONV-.+-REPOST-/.test(String(l.reference || '')));
    const vnet = new Map(); for (const l of inWin) if (l.vendor_id) vnet.set(l.vendor_id, (vnet.get(l.vendor_id) || 0) + nat(a.type, l));
    const billers = new Set([...vnet].filter(([, v]) => v > 0).map(([k]) => k));
    const vend = [...new Set(inWin.filter((l) => billers.has(l.vendor_id)).map((l) => l.vendor).filter(Boolean))];
    // An expense billed every month by one vendor: Kat accrues the month from that history (the same amount when the
    // three months agree, otherwise their average), for approval. The accrual clears when the bill is booked.
    let accrual = null;
    const vids = [...billers];
    const perB = priorMonths.map((m) => inWin.filter((l) => ym(l.posting_date) === m).reduce((t, l) => t + nat(a.type, l), 0));
    const accrued = f.accounts.find((x) => x.type === 'liability' && /^accrued expenses?$/i.test(String(x.name).trim()) && x.fund_code === r.fund_code);
    if (a.type === 'expense' && vids.length === 1 && accrued) {
      const same = perB.every((v) => v === perB[0]);
      const amt = same ? perB[0] : Math.round(perB.reduce((t, v) => t + v, 0) / 3);
      const refs = [...new Set(inWin.filter((l) => billers.has(l.vendor_id)).map((l) => l.reference))];
      const basisText = same ? `${vend[0] || 'the vendor'} billed ${money(perB[0])} in each of ${priorMonths.slice().reverse().join(', ')}` : `the average of ${priorMonths.slice().reverse().map((m, i) => `${m} ${money(perB[2 - i])}`).join(', ')} from ${vend[0] || 'the vendor'}`;
      accrual = { items: [{ id: `FSR:ACCR:${a.number}:${r.fund_code}:${ym(pe)}`, posting_date: pe, label: `Accrue ${a.number} ${a.name} for ${monthName(ps)} ${money(amt)}`,
        description: `${monthName(ps)} accrual: ${a.number} ${a.name} from ${vend[0] || 'the vendor'}, no bill recorded yet; ${basisText}. Clears when the bill is booked.`,
        lines: [{ account_number: a.number, fund_code: r.fund_code, debit_cents: amt, credit_cents: 0, memo: `${monthName(ps)} accrual` },
          { account_number: accrued.number, fund_code: r.fund_code, debit_cents: 0, credit_cents: amt, memo: `${monthName(ps)} accrual: ${a.name}`,
            accrual: { new: { vendor_id: vids[0], expense_account_number: a.number, service_period_start: ps, service_period_end: pe, basis: { method: same ? 'recurring_fixed_history' : 'three_month_average', support: refs.slice(0, 12), note: basisText } } } }],
        evidence: { basis: `No ${monthName(ps)} bill or bank draft is recorded for ${a.number}; ${basisText} (${refs.slice(0, 6).join(', ')}).`, source: `ledger:${refs.slice(0, 6).join(', ')}` } }], total_cents: amt };
    }
    push({ code: 'FS-04', point: 4, key: `gapm:${a.number}:${r.fund_code}`, classification: 'accounting_error', accounts: [a.number], amount_cents: -Math.round(per.reduce((t, v) => t + v, 0) / 3),
      title: `${a.number} ${a.name}: nothing recorded for ${monthName(ps)} (budget ${money(r.mtd_budget_cents)}); ${priorMonths.slice().reverse().map((m, i) => `${m} ${money(per[2 - i])}`).join(', ')}`,
      cause: `Recorded every month before it${vend.length ? ` (${vend.slice(0, 3).join(', ')})` : ''} and nothing for ${monthName(ps)}: ${a.type === 'revenue' ? 'the month\'s income (for interest, the bank statement posting) is not recorded' : 'a missing bill or an accrual not made'}.${miss.length ? ` The recurring expense review lists it: ${miss.map((x) => x.text || '').join(' ')}` : ''}`,
      correction: accrual,
      action: a.type === 'revenue' ? `Kat records the month's ${a.name.toLowerCase()} from the bank statement (bank reconciliation run).` : `Kat books the ${monthName(ps)} bill, or accrues it from the contract or the three-month average (cutoff run), for approval.` });
  }

  // ---------------------------------------------------------------- FS-05 unusual entries
  const monthIdx = Number(pe.slice(5, 7));
  const byJe = new Map(); for (const l of f.lines) { if (l.posting_date > pe || l.posting_date < (f.cutover_date || f.fiscal_year_start)) continue; if (!byJe.has(l.je_id)) byJe.set(l.je_id, []); byJe.get(l.je_id).push(l); }
  for (const [jeId, ls] of byJe) {
    const l0 = ls[0];
    if (!['manual', null, undefined, ''].includes(l0.source_module)) continue;
    if (/:FSR:/.test(l0.source_reference || '') || /^CONV-/.test(l0.reference || '')) continue;   // Kat's own review corrections; conversion postings
    for (const l of ls) {
      const a = A.get(l.account_number); if (!a) continue;
      const amt = Math.abs(nat(a.type, l));
      const rr = rowsBy.get(`${a.number}|${l.fund_code}`) || {};
      const annual = Math.max(...f.rows.filter((x) => x.account_number === a.number).map((x) => Math.abs(Number(x.annual_budget_cents || 0))), 0);
      const monthly = annual / 12;
      // A lump: at least $10,000 and, when the account is budgeted, at least three months of its budget.
      if (amt < T.lump_min || (monthly && amt < T.lump_budget_months * monthly)) continue;
      if (f.lump_seen && f.lump_seen.has(jeId)) continue;
      (f.lump_seen = f.lump_seen || new Set()).add(jeId);
      const all = f.je_lines[jeId] || ls;
      const cash = all.filter((x) => x.is_bank);
      const inter = all.filter((x) => x.is_interfund);
      const isTransfer = a.subtype === 'interfund_transfer';
      const items = []; let cls = 'legitimate_variance'; let cause; let action;
      if (isTransfer) {
        const planKey = Object.keys(f.budget_monthly).find((k) => k.startsWith(`${a.number}|`) && (f.budget_monthly[k] || []).some((x) => Number(x)));
        const plan = (planKey ? f.budget_monthly[planKey] : []).map((x) => Math.abs(Number(x || 0)));
        const due = plan.slice(0, monthIdx).reduce((t, x) => t + x, 0);
        const recorded = Math.max(...f.rows.filter((x) => x.account_number === a.number).map((x) => Math.abs(Number(x.ytd_actual_cents || 0))), 0);
        const lumpMonth = Number(l.posting_date.slice(5, 7));
        cause = `${l.reference} (${l.posting_date}) records ${money(amt)} "${String(l.description || '').slice(0, 90)}" in one month. ${cash.length ? `It moved cash: ${cash.map((x) => `${x.account_number} ${money(x.debit_cents - x.credit_cents)}`).join(', ')}.` : `No bank account is on the entry: it is a fund allocation recorded through ${inter.map((x) => `${x.account_number} ${x.account_name}`).join(' / ') || 'the interfund accounts'}, not a cash transfer; ${f.interfund_note || 'the cash has not moved between the funds'}.`} The approved budget schedules it ${plan.length ? `at ${plan.filter(Boolean).length === 12 && new Set(plan).size === 1 ? `${money(plan[0])} a month` : plan.map((x, i) => (x ? `${MONTHS[i].slice(0, 3)} ${money(x)}` : null)).filter(Boolean).join(', ')}` : 'with no monthly schedule'}: ${money(due)} through ${monthName(pe)}, against ${money(recorded)} recorded.`;
        if (plan.length && recorded > due && amt > (plan[lumpMonth - 1] || 0) * 1.5) {
          cls = 'accounting_error';
          const fromFund = (all.find((x) => x.account_number === a.number && nat(a.type, x) < 0) || {}).fund_code;
          const toFund = (all.find((x) => x.account_number === a.number && nat(a.type, x) > 0) || {}).fund_code;
          const rev = all.filter((x) => !x.is_bank).map((x) => ({ account_number: x.account_number, fund_code: x.fund_code, debit_cents: x.credit_cents, credit_cents: x.debit_cents, memo: `Reverses ${l.reference}` }));
          items.push({ id: `FSR:PHASE:${l.reference}:reverse`, posting_date: l.posting_date, label: `Reverse ${l.reference} ${money(amt)}`, description: `Reverses ${l.reference} (${money(amt)} recorded in one month); the contribution is recorded monthly on the approved budget's schedule by the entries that follow.`, lines: rev,
            evidence: { basis: `${l.reference} recorded the full ${money(amt)} on ${l.posting_date}; the approved budget schedules ${money(due)} through ${monthName(pe)}. Reversed and re-recorded month by month.`, source_reference: l.reference } });
          const legs = (cents, memo = 'Monthly contribution per the approved budget') => all.filter((x) => !x.is_bank).map((x) => { const sh = Math.abs(x.debit_cents - x.credit_cents) / amt; const v = Math.round(cents * sh); return { account_number: x.account_number, fund_code: x.fund_code, debit_cents: x.debit_cents ? v : 0, credit_cents: x.credit_cents ? v : 0, memo }; });
          const cut = f.cutover_date ? Number(f.cutover_date.slice(5, 7)) : 1;
          const fy = pe.slice(0, 4);
          const before = f.cutover_date && f.cutover_date.slice(0, 4) === fy ? plan.slice(0, cut - 1).reduce((t, x) => t + x, 0) : 0;
          if (before) items.push({ id: `FSR:PHASE:${l.reference}:${fy}-01..${String(cut - 1).padStart(2, '0')}`, ...correctionDate(f, prevDay(f.cutover_date)), label: `January to ${MONTHS[cut - 2]} ${fy} ${money(before)} (${fy} activity, recorded at the cutover)`,
            description: `${fy} reserve allocation for January to ${MONTHS[cut - 2]} ${fy} per the approved ${fy} budget (${money(before)}), not recorded by the prior system. Current-year ${fy} activity, recorded on the first date the books are open in trustEd; a fund allocation through the interfund accounts, no cash moves.`, lines: legs(before, `${MONTHS[0].slice(0, 3)}-${MONTHS[cut - 2].slice(0, 3)} ${fy} reserve allocation, per approved ${fy} budget`),
            evidence: { basis: `Approved ${fy} budget: ${a.number} ${money(before)} for January to ${MONTHS[cut - 2]}; the conversion opening year to date carries none.`, ...(f.budget_id ? { budget_id: f.budget_id } : {}) } });
          for (let mth = Math.max(cut, 1); mth <= monthIdx; mth++) {
            if (!plan[mth - 1]) continue; const m2 = `${fy}-${String(mth).padStart(2, '0')}`;
            items.push({ id: `FSR:PHASE:${l.reference}:${m2}`, posting_date: lastDay(m2), label: `${monthName(`${m2}-01`)} ${money(plan[mth - 1])}`,
              description: `${monthName(`${m2}-01`)} reserve contribution per the approved budget: ${money(plan[mth - 1])} from ${fundName(fromFund)} to ${fundName(toFund)} (fund allocation through the interfund accounts).`, lines: legs(plan[mth - 1]),
              evidence: { basis: `Approved ${fy} budget (community_budgets ${f.budget_id ? String(f.budget_id).slice(0, 8) : 'n/a'}), monthly schedule of ${a.number}: ${money(plan[mth - 1])} for ${monthName(`${m2}-01`)}. A fund allocation through the interfund accounts; no cash moves.`, ...(f.budget_id ? { budget_id: f.budget_id } : {}) } });
          }
          action = `Approve Kat's re-phasing (reverse ${l.reference}, record the contribution monthly per the approved budget). The cash transfer from ${fundName(fromFund)} to ${fundName(toFund)} is a separate decision: the interfund balance shows what is owed.`;
        } else action = 'Recorded on schedule; no entry.';
      } else {
        // Entries on the same account and day are read together: an annual amount booked with its deferral nets to the month's share.
        const sameDay = f.lines.filter((x) => x.account_number === a.number && x.posting_date === l.posting_date && x.fund_code === l.fund_code);
        const net = sameDay.reduce((t, x) => t + nat(a.type, x), 0);
        const others = [...new Set(sameDay.map((x) => x.reference))].filter((x) => x !== l.reference);
        const defers = (id) => (f.je_lines[id] || []).some((x) => /unearned|deferred|prepaid/i.test(x.account_name || ''));
        const deferral = defers(jeId) || others.some((ref) => defers((f.lines.find((x) => x.reference === ref) || {}).je_id));
        cause = `${l.reference} (${l.posting_date}) is a manual entry of ${money(amt)} to ${a.number} ${a.name}: "${String(l.description || '').slice(0, 120)}". ${cash.length ? 'It moved cash.' : 'No bank account is on it.'}${others.length ? ` With ${others.join(', ')} on the same day the account nets ${money(net)}${deferral ? ': the annual amount is booked with its deferral, and the month carries its share' : ''}.` : ''}`;
        cls = deferral && monthly && Math.abs(net) <= T.lump_budget_months * monthly ? 'legitimate_variance' : 'reporting_issue';
        action = cls === 'legitimate_variance' ? 'Recorded with its deferral and recognized monthly; no entry.' : 'Kat confirms the entry\'s support and that it belongs in this month; explained on the statement.';
        for (const ref of others) { const id = (f.lines.find((x) => x.reference === ref) || {}).je_id; if (id) f.lump_seen.add(id); }
      }
      push({ code: 'FS-05', point: 5, key: `lump:${l.reference}`, classification: cls, accounts: [a.number], amount_cents: amt, title: `${l.reference}: ${money(amt)} ${a.name} recorded at once on ${l.posting_date}`, cause,
        correction: items.length ? { items, total_cents: amt } : null, action });
      break;
    }
  }
  delete f.lump_seen;

  // ---------------------------------------------------------------- FS-06 variance explanations
  const errAccts = new Set(findings.filter((x) => x.classification === 'accounting_error').flatMap((x) => x.accounts));
  const varRow = (r) => { const v = Number(r.ytd_variance_cents || 0), b = Math.abs(Number(r.ytd_budget_cents || 0)); const mv = Number(r.mtd_variance_cents || 0), mb = Math.abs(Number(r.mtd_budget_cents || 0));
    return Math.abs(v) >= T.var_abs || (Math.abs(v) >= T.var_min && Math.abs(v) >= T.var_pct * b) || (Math.abs(mv) >= T.mtd_abs && Math.abs(mv) >= T.mtd_pct * Math.max(mb, 1)); };
  for (const r of f.rows) {
    const a = A.get(String(r.account_number)); if (!a || a.subtype === 'interfund_transfer' || !['revenue', 'expense'].includes(a.type) || !Number(r.ytd_budget_cents || r.annual_budget_cents || 0)) continue;
    if (!varRow(r)) continue;
    // An account already explained by its budget-mapping or gap finding is not listed twice.
    if (findings.some((x) => (x.code === 'FS-02' || x.code === 'FS-04') && x.accounts.includes(a.number) && (x.code === 'FS-04' || x.key === `map:${a.number}` || x.accounts.length))) {
      const own = findings.find((x) => (x.code === 'FS-04' && (x.key === `gap:${a.number}:${r.fund_code}`)) || (x.code === 'FS-02' && x.accounts.includes(a.number)));
      if (own) continue;
    }
    const ex = explainVariance(f, a, r);
    const related = findings.filter((x) => x.accounts.includes(a.number) && x.code !== 'FS-06' && x.code !== 'FS-07').map((x) => `${x.code} ${x.title}`);
    push({ code: 'FS-06', point: 6, key: `var:${a.number}:${r.fund_code}`, classification: errAccts.has(a.number) ? 'accounting_error' : 'legitimate_variance', accounts: [a.number], amount_cents: Number(r.ytd_variance_cents || 0),
      title: `${a.number} ${a.name}: year to date ${money(r.ytd_actual_cents)} vs budget ${money(r.ytd_budget_cents)} (${Number(r.ytd_variance_cents) >= 0 ? 'favorable' : 'unfavorable'} ${money(Math.abs(r.ytd_variance_cents))}); ${monthName(ps)} ${money(r.mtd_actual_cents)} vs ${money(r.mtd_budget_cents)}`,
      cause: ex.text + (related.length ? ` Related: ${related.join('; ')}.` : ''), sources: ex.sources, correction: null,
      action: errAccts.has(a.number) ? 'Part of the variance is an accounting error with its own correction; the explanation is restated after it posts.' : 'Kat\'s draft explanation for the statement notes; the owner accepts it with the close.' });
  }
  // Category-level variance (e.g. Landscaping) when the category's accounts together are material.
  for (const c of f.categories || []) {
    const rs = f.rows.filter((r) => c.accounts.includes(r.account_number) && (r.fund_code || '') === (c.fund_code || r.fund_code || ''));
    if (rs.length < 2 || rs.every((r) => (A.get(String(r.account_number)) || {}).subtype === 'interfund_transfer')) continue;
    const s = (k) => rs.reduce((t, r) => t + Number(r[k] || 0), 0);
    const v = s('ytd_variance_cents'), b = s('ytd_budget_cents');
    const flagged = findings.some((x) => x.code === 'FS-06' && x.accounts.some((n) => c.accounts.includes(n)));
    if (!(Math.abs(v) >= T.var_abs && (Math.abs(v) >= T.var_pct * Math.abs(b) || flagged))) continue;
    const parts = rs.filter((r) => Number(r.ytd_variance_cents || 0)).sort((x, y) => Math.abs(y.ytd_variance_cents) - Math.abs(x.ytd_variance_cents)).slice(0, 6).map((r) => `${r.account_number} ${r.account_name} ${Number(r.ytd_variance_cents) >= 0 ? 'under' : 'over'} by ${money(Math.abs(r.ytd_variance_cents))}`);
    push({ code: 'FS-06', point: 6, key: `varcat:${c.label}`, classification: 'legitimate_variance', accounts: c.accounts, amount_cents: v,
      title: `${c.label}: year to date ${money(s('ytd_actual_cents'))} vs budget ${money(b)} (${v >= 0 ? 'favorable' : 'unfavorable'} ${money(Math.abs(v))})`,
      cause: `By account: ${parts.join('; ')}. Each account's explanation is listed under it.`, sources: [], correction: null, action: 'Kat\'s draft explanation for the statement notes; the owner accepts it with the close.' });
  }

  // ---------------------------------------------------------------- FS-07 presentation
  const shown = f.accounts.filter((a) => ['revenue', 'expense', 'asset', 'liability', 'equity'].includes(a.type) && a.is_active !== false && (f.rows.some((r) => r.account_number === a.number) || ['asset', 'liability', 'equity'].includes(a.type)));
  const pres = [];
  const fundCodes = f.funds.map((x) => x.code).filter((c) => c && c.length <= 4);
  const titleAccts = titleDominant(shown.map((a) => a.name)); const titleCats = titleDominant((f.category_labels || []).map((c) => c.label));
  for (const a of shown) {
    const issues = labelIssues(a.name, fundCodes, { titleCase: titleAccts });
    if (issues.length) pres.push({ subject: `${a.number} ${a.name}`, issues, fixed_label: cleanLabel(a.name, { fundCodes, casing: titleAccts }) });
  }
  for (const c of f.category_labels || []) {
    const issues = labelIssues(c.label, fundCodes, { category: true, titleCase: titleCats });
    if (issues.length) pres.push({ subject: `Statement line "${c.label}"`, issues, fixed_label: cleanLabel(c.label, { fundCodes, casing: titleCats }) });
  }
  const dupLabels = new Map(); for (const a of shown.filter((x) => ['revenue', 'expense'].includes(x.type))) { const k = `${a.fund_code}|${norm(a.name)}`; dupLabels.set(k, [...(dupLabels.get(k) || []), a.number]); }
  for (const [k, ns] of dupLabels) if (ns.length > 1) pres.push({ subject: `${ns.join(' and ')} "${A.get(ns[0]).name}"`, issues: [`the same description prints twice in the ${fundName(k.split('|')[0])} statement`], fixed_label: null });
  if (pres.length) push({ code: 'FS-07', point: 7, key: 'presentation', classification: 'reporting_issue', accounts: [], amount_cents: 0,
    title: `${pres.length} statement description${pres.length === 1 ? '' : 's'} to clean up`,
    cause: pres.map((p) => `${p.subject}: ${p.issues.join(', ')}${p.fixed_label && p.fixed_label !== p.subject ? ` (prints as "${p.fixed_label}")` : ''}`).join('; ') + '.',
    detail: pres, correction: null,
    action: 'The statements print the corrected descriptions (spelling, casing, fund codes and section prefixes are cleaned at print for every association). Kat corrects the chart and statement-line names at the source; duplicates are resolved with FS-03.' });

  return { version: REVIEW_VERSION, period_start: ps, period_end: pe, due: f.due, findings };
}

function revenueTargetFor(f, a) {
  const rev = f.accounts.filter((x) => x.type === 'revenue' && x.is_active !== false && x.fund_code === a.fund_code && x.subtype !== 'interfund_transfer');
  const t = tokens(a.name).filter((w) => !GENERIC.has(w) && w.length > 2);
  const catOf = (n) => (f.categories || []).find((c) => c.accounts.includes(n));
  const score = (x) => { const words = new Set([...tokens(x.name), ...tokens((catOf(x.number) || {}).label || '')]); return t.filter((w) => words.has(w)).length * 2 + (words.has('amenity') ? 1 : 0); };
  const best = [...rev].sort((x, y) => score(y) - score(x) || String(x.number).localeCompare(String(y.number)))[0];
  if (best && score(best) > 0) return best;
  return rev.find((x) => /misc/i.test(x.name)) || null;
}

// A draft explanation from the records, with its sources.
function explainVariance(f, a, r) {
  const sources = []; const text = [];
  const carry = Number(r.ytd_carryforward_cents || 0);
  const ls = f.lines.filter((l) => l.account_number === a.number && l.fund_code === r.fund_code && l.source_module !== 'opening_entry' && l.posting_date <= f.period_end);
  const trusted = ls.reduce((t, l) => t + nat(a.type, l), 0);
  const ytdB = Number(r.ytd_budget_cents || 0);
  const plan = f.budget_monthly[`${a.number}|${r.fund_code}`] || [];
  const cutM = f.cutover_date && f.cutover_date.slice(0, 4) === f.period_end.slice(0, 4) ? Number(f.cutover_date.slice(5, 7)) : 1;
  const beforeB = plan.slice(0, cutM - 1).reduce((t, x) => t + Number(x || 0), 0);
  const afterB = ytdB - beforeB;
  if (cutM > 1) {
    text.push(`January to ${MONTHS[cutM - 2]} (prior system): ${money(carry)} against ${money(beforeB)} budgeted. ${MONTHS[cutM - 1]} to ${MONTHS[Number(f.period_end.slice(5, 7)) - 1]} (trustEd): ${money(trusted)} against ${money(afterB)}.`);
    if (!carry && beforeB) text.push(`The prior system recorded none of the January to ${MONTHS[cutM - 2]} amount.`);
  }
  const sch = (f.schedules || []).filter((s) => s.account_number === a.number);
  for (const s of sch) { text.push(`Recognized from the schedule "${s.description}" at ${money(s.monthly_cents)} a month from ${s.start_month}.`); sources.push({ kind: 'recognition_schedule', ref: s.id }); }
  const byVendor = new Map();
  const SRC = { recognition: 'prepaid / deferred recognition', ap_invoice: 'bills', bank_reconciliation: 'bank activity', manual: 'journal entries', reversal: 'reversals', cutoff_adjustment: 'cutoff entries' };
  for (const l of ls) { const k = l.vendor || SRC[l.source_module] || `${l.source_module || 'other'} entries`; const v = byVendor.get(k) || { cents: 0, refs: [] }; v.cents += nat(a.type, l); v.refs.push(l.reference); byVendor.set(k, v); }
  const top = [...byVendor.entries()].filter(([, v]) => v.cents).sort((x, y) => Math.abs(y[1].cents) - Math.abs(x[1].cents)).slice(0, 4);
  if (top.length) text.push(`trustEd activity: ${top.map(([k, v]) => `${k} ${money(v.cents)} (${[...new Set(v.refs)].length} entr${[...new Set(v.refs)].length === 1 ? 'y' : 'ies'})`).join('; ')}.`);
  for (const [, v] of top) for (const ref of [...new Set(v.refs)].slice(0, 3)) sources.push({ kind: 'journal_entry', ref });
  const big = [...ls].sort((x, y) => Math.abs(nat(a.type, y)) - Math.abs(nat(a.type, x)))[0];
  if (big && Math.abs(nat(a.type, big)) >= Math.abs(Number(r.ytd_variance_cents || 0)) * 0.3) text.push(`Largest entry: ${big.reference} ${big.posting_date} ${money(nat(a.type, big))} "${String(big.description || '').slice(0, 80)}".`);
  const proj = (f.projects || []).filter((p) => (p.account_numbers || []).includes(a.number));
  for (const p of proj) { text.push(`Project "${p.name}"${p.status ? ` (${p.status})` : ''}.`); sources.push({ kind: 'project', ref: p.id }); }
  const contract = (f.contracts || []).filter((c) => c.account_number === a.number);
  for (const c of contract) { text.push(`Contract: ${c.vendor} ${money(c.amount_cents)} ${c.frequency || ''}.`); sources.push({ kind: 'vendor_contract', ref: c.id }); }
  return { text: text.join(' '), sources };
}

// ---------------------------------------------------------------- labels (shared with the statements)
// A label is sentence case when its first word is capitalized and a later significant word is not.
const isSentenceCase = (s) => { const w = String(s || '').split(/\s+/).filter((x) => /^[A-Za-z]/.test(x)); return !/[()]/.test(s) && w.length >= 2 && /^[A-Z]/.test(w[0]) && w.slice(1).some((x) => /^[a-z]{4,}$/.test(x) && !MINOR.has(x)); };
// Title case dominates a set of labels: then a sentence-case label is the inconsistent one.
const titleDominant = (labels) => { const xs = labels.filter((l) => String(l || '').split(/\s+/).length >= 2); const sent = xs.filter(isSentenceCase).length; return xs.length > 0 && sent * 2 < xs.length; };

function labelIssues(label, fundCodes = [], { category = false, titleCase = true } = {}) {
  const out = []; const s = String(label || '');
  for (const w of s.split(/[^A-Za-z]+/).filter(Boolean)) { const k = w.toLowerCase(); if (MISSPELLINGS[k]) out.push(`spelling "${w}"`); }
  if (/\b(Fun) Expense\b/.test(s)) out.push('"Fun" should read "Fund"');
  for (const c of fundCodes) if (cleanLabel(s, { fundCodes: [c], casing: false }) !== cleanLabel(s, { fundCodes: [], casing: false })) out.push(`fund abbreviation "${c}"`);
  if (/^(operating|reserve)\s+(revenue|income|expenses?)\s*:/i.test(s)) out.push('redundant section prefix');
  if (/[a-z][A-Z][a-z]/.test(s.replace(/Mc[A-Z]/g, ''))) out.push('two words run together');
  if (!category && /\btotal\b/i.test(s)) out.push('an account named "Total" reads as a subtotal');
  const words = s.split(/\s+/).filter((w) => /^[A-Za-z]/.test(w));
  if (titleCase && isSentenceCase(s)) out.push('inconsistent capitalization');
  return [...new Set(out)];
}
function cleanLabel(label, { fundCodes = [], casing = true } = {}) {
  let s = String(label || '');
  s = s.replace(/[A-Za-z]+/g, (w) => { const k = w.toLowerCase(); const fix = MISSPELLINGS[k]; if (!fix) return w; return w === w.toLowerCase() ? fix.toLowerCase() : fix; });
  s = s.replace(/\bFun Expense\b/, 'Fund Expense');
  s = s.replace(/^(operating|reserve)\s+(revenue|income|expenses?)\s*:\s*/i, '');
  // A fund code standing alone at the end ("Water OPR", "Water - OPR", "Water (OPR)") or the start ("OPR - Water"); never
  // one inside a phrase such as "(transfer to RES)".
  for (const c of fundCodes) s = s.replace(new RegExp(`\\s*\\(\\s*${c}\\s*\\)\\s*$`), '').replace(new RegExp(`(?<!\\b(?:to|from|of))\\s+(?:-\\s+)?${c}\\s*$`), '').replace(new RegExp(`^\\s*${c}\\s*[-:]\\s+`), '');
  const words = s.split(' ');
  if (casing && isSentenceCase(s)) s = words.map((w, i) => (i > 0 && /^[a-z]{4,}$/.test(w) && !MINOR.has(w) ? w[0].toUpperCase() + w.slice(1) : w)).join(' ');
  return s.replace(/\s{2,}/g, ' ').trim() || String(label || '');
}

// ======================================================================= GATHER
async function must(q, what) { const { data, error } = await q; if (error) throw Object.assign(new Error(`${what}: ${error.message}`), { code: error.code }); return data; }

// The review's read budget (Ed 2026-12-02, after the 12/2 database incident: "Even an on-demand review must not be
// capable of overloading production"). Every read goes through it: filtered by community and a bounded date range on
// existing indexes (journal_entries (community_id, posting_date): idx_je_community_date; journal_entry_lines
// (journal_entry_id): idx_jel_entry), in pages, each request cancelled at its own deadline, the whole read stopped at a
// total row and time budget. Exceeding a budget ABORTS the review with a clear message (ReviewAborted); nothing is
// recorded or prepared from a partial read.
const LIMITS = Object.freeze({ total_ms: 120000, query_ms: 20000, max_rows: 100000, page: 1000, id_chunk: 200, max_entries: 20000 });
class ReviewAborted extends Error { constructor(msg) { super(msg); this.code = 'review_budget_exceeded'; this.refusal = true; } }
const slowMsg = (what, ms) => `Financial statement review stopped: reading ${what} took longer than ${Math.round(ms / 1000)} seconds. Nothing was recorded or prepared.`;
class ReadBudget {
  constructor(limits = {}) { this.l = { ...LIMITS, ...limits }; this.start = Date.now(); this.rows = 0; this.queries = 0; }
  left() { return this.l.total_ms - (Date.now() - this.start); }
  check(what) {
    if (this.left() <= 0) throw new ReviewAborted(`Financial statement review stopped: it ran past its ${Math.round(this.l.total_ms / 1000)}-second limit while reading ${what}. Nothing was recorded or prepared. Request it again later.`);
    if (this.rows > this.l.max_rows) throw new ReviewAborted(`Financial statement review stopped: reading ${what} passed its ${this.l.max_rows.toLocaleString('en-US')}-row limit. Nothing was recorded or prepared.`);
  }
  // One request with its own deadline: the HTTP request is cancelled (the query is short and indexed by design).
  async q(build, what) {
    this.check(what);
    const ms = Math.max(1000, Math.min(this.l.query_ms, this.left()));
    const ctl = new AbortController();
    let t1, t2;
    try {
      const req = build();
      const p = typeof req.abortSignal === 'function' ? req.abortSignal(ctl.signal) : req;
      t1 = setTimeout(() => ctl.abort(), ms);
      const r = await Promise.race([Promise.resolve(p), new Promise((_, rej) => { t2 = setTimeout(() => rej(new ReviewAborted(slowMsg(what, ms))), ms + 250); })]);
      this.queries++;
      if (r.error) { if (/abort/i.test(r.error.message || '')) throw new ReviewAborted(slowMsg(what, ms)); throw Object.assign(new Error(`${what}: ${r.error.message}`), { code: r.error.code }); }
      this.rows += Array.isArray(r.data) ? r.data.length : 1;
      this.check(what);
      return r.data;
    } catch (e) {
      if (e instanceof ReviewAborted) throw e;
      if (ctl.signal.aborted || /abort/i.test(String(e && e.message))) throw new ReviewAborted(slowMsg(what, ms));
      throw e;
    } finally { clearTimeout(t1); clearTimeout(t2); }
  }
  // Pages of `page` rows, stable order, capped.
  async pages(build, what, { orderBy = 'id', cap = this.l.max_rows } = {}) {
    const out = [];
    for (let from = 0; ; from += this.l.page) {
      const d = await this.q(() => build().order(orderBy, { ascending: true }).range(from, from + this.l.page - 1), what);
      out.push(...(d || []));
      if (out.length > cap) throw new ReviewAborted(`Financial statement review stopped: ${what} has more than ${cap.toLocaleString('en-US')} rows for one period. Nothing was recorded or prepared.`);
      if (!d || d.length < this.l.page) return out;
    }
  }
  // An IN list, in chunks.
  async chunks(ids, build, what) {
    const out = [];
    for (let i = 0; i < ids.length; i += this.l.id_chunk) out.push(...((await this.q(() => build(ids.slice(i, i + this.l.id_chunk)), what)) || []));
    return out;
  }
  // Work that is not a single request (the statement engine's own read), bounded by the remaining time.
  async within(p, what) {
    this.check(what);
    let t;
    try { return await Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new ReviewAborted(`Financial statement review stopped: ${what} did not finish within the review's time limit. Nothing was recorded or prepared.`)), Math.max(1, this.left())); })]); }
    finally { clearTimeout(t); }
  }
}

async function gatherStatementReview(supabase, cid, per, { limits = {}, budgetVsActual = null } = {}) {
  const B = new ReadBudget(limits);
  const pe = day(per.period_end), ps = day(per.period_start);
  const community = await B.q(() => supabase.from('communities').select('id, name, gl_cutover_date').eq('id', cid).single(), 'the community');
  const funds = await B.q(() => supabase.from('account_funds').select('id, fund_code, fund_name, fund_type, is_active').eq('community_id', cid), 'funds');
  const chart = await B.pages(() => supabase.from('chart_of_accounts').select('id, account_number, account_name, account_type, account_subtype, fund_id, is_active, is_summary').eq('community_id', cid), 'the chart of accounts', { cap: 5000 });
  const banks = await B.q(() => supabase.from('bank_accounts').select('id, account_nickname, gl_account_number').eq('community_id', cid), 'bank accounts');
  const F = new Map(funds.map((x) => [x.id, x.fund_code]));
  const opr = funds.find((x) => x.fund_type === 'operating') || funds.find((x) => x.fund_code === 'OPR');
  const accounts = chart.filter((a) => !a.is_summary).map((a) => ({ id: a.id, number: String(a.account_number), name: a.account_name, type: a.account_type, subtype: a.account_subtype || null, fund_code: F.get(a.fund_id) || null, is_active: a.is_active }));
  const byId = new Map(chart.map((a) => [a.id, a]));
  const bankNums = new Map(banks.filter((b) => b.gl_account_number).map((b) => [String(b.gl_account_number), b.account_nickname || b.gl_account_number]));
  // The statement engine's own budget-vs-actual (the same figures the statements print), bounded by the review's time.
  const bvaFn = budgetVsActual || require('../accounting/financial_statements').budgetVsActual;
  const bva = await B.within(bvaFn({ community_id: cid, period_end: pe }), 'the budget-vs-actual statement');
  const fyStart = bva.fiscal_year_start || `${pe.slice(0, 4)}-01-01`;
  const cutover = community.gl_cutover_date ? day(community.gl_cutover_date) : null;
  const from = cutover && cutover > fyStart ? prevDay(cutover) : fyStart;
  const ie = accounts.filter((a) => ['revenue', 'expense'].includes(a.type));
  const ieIds = new Set(ie.map((a) => a.id));
  // The period's entries (community + date range: idx_je_community_date), then their lines by entry (idx_jel_entry).
  const ENTRY = 'id, reference, posting_date, status, source_module, source_reference, description, void_reversal_je_id, reverses_je_id';
  const entries = await B.pages(() => supabase.from('journal_entries').select(ENTRY).eq('community_id', cid).in('status', ['posted', 'voided']).gte('posting_date', from).lte('posting_date', pe), 'journal entries', { cap: B.l.max_entries });
  const E = new Map(entries.map((j) => [j.id, j]));
  const raw = await B.chunks(entries.map((j) => j.id), (ids) => supabase.from('journal_entry_lines').select('id, journal_entry_id, account_id, fund_id, debit_cents, credit_cents, memo, vendor_id').in('journal_entry_id', ids), 'journal entry lines');
  const lines0 = raw.filter((l) => ieIds.has(l.account_id));
  const jeIds = new Set(lines0.map((l) => l.journal_entry_id));
  const jeLines = {};
  const ifNums = new Set(accounts.filter((a) => /^due (to|from)\b/.test(norm(a.name))).map((a) => a.number));
  const rcvNums = new Set(accounts.filter((a) => a.type === 'asset' && /receivable/i.test(a.name) && !/^due/i.test(a.name)).map((a) => a.number));
  for (const l of raw) {
    if (!jeIds.has(l.journal_entry_id)) continue;
    const a = byId.get(l.account_id) || {}; const n = String(a.account_number || '');
    (jeLines[l.journal_entry_id] = jeLines[l.journal_entry_id] || []).push({ account_number: n, account_name: a.account_name, fund_code: F.get(l.fund_id) || null, debit_cents: Number(l.debit_cents || 0), credit_cents: Number(l.credit_cents || 0), is_bank: bankNums.has(n), is_interfund: ifNums.has(n), is_receivable: rcvNums.has(n) });
  }
  const voidIds = [...new Set(lines0.map((l) => (E.get(l.journal_entry_id) || {}).void_reversal_je_id).filter((id) => id && !E.has(id)))];
  const voids = voidIds.length ? await B.chunks(voidIds, (ids) => supabase.from('journal_entries').select('id, posting_date').eq('community_id', cid).in('id', ids), 'void reversals') : [];
  const voidDate = new Map([...voids, ...entries].map((v) => [v.id, day(v.posting_date)]));
  const reversalOf = new Set(entries.map((j) => j.reverses_je_id).filter(Boolean));
  const vendorIds = [...new Set(lines0.map((l) => l.vendor_id).filter(Boolean))];
  const vendors = vendorIds.length ? await B.chunks(vendorIds, (ids) => supabase.from('vendors').select('id, name').in('id', ids), 'vendors') : [];
  const V = new Map(vendors.map((v) => [v.id, v.name]));
  const lines = lines0.map((l) => {
    const a = byId.get(l.account_id); const je = E.get(l.journal_entry_id); const legs = jeLines[l.journal_entry_id] || [];
    const bank = legs.find((x) => x.is_bank);
    return { je_id: l.journal_entry_id, reference: je.reference, posting_date: day(je.posting_date), source_module: je.source_module || null, source_reference: je.source_reference || null, description: l.memo || je.description || '',
      account_number: String(a.account_number), fund_code: F.get(l.fund_id) || null, debit_cents: Number(l.debit_cents || 0), credit_cents: Number(l.credit_cents || 0), vendor: V.get(l.vendor_id) || null, vendor_id: l.vendor_id || null,
      je_has_interfund: legs.some((x) => x.is_interfund), je_has_receivable: legs.some((x) => x.is_receivable),
      bank_fund_code: bank ? bank.fund_code : null, bank_label: bank ? bankNums.get(bank.account_number) : null,
      void_reversal_date: je.status === 'voided' && je.void_reversal_je_id ? voidDate.get(je.void_reversal_je_id) || null : null,
      is_void_pair: !!(je.void_reversal_je_id || je.reverses_je_id || reversalOf.has(je.id)) };
  });
  // Bills behind the expense lines (community-filtered; their own line descriptions are the mapping evidence).
  const expJe = [...new Set(lines.filter((l) => l.source_module === 'ap_invoice').map((l) => l.je_id))];
  let invoices = expJe.length ? await B.chunks(expJe, (ids) => supabase.from('ap_invoices').select('id, vendor_id, vendor_invoice_number, account_number, posting_journal_entry_id').eq('community_id', cid).in('posting_journal_entry_id', ids), 'bills') : [];
  const invLines = invoices.length ? await B.chunks(invoices.map((x) => x.id), (ids) => supabase.from('ap_invoice_lines').select('invoice_id, description').in('invoice_id', ids), 'bill lines') : [];
  const invVendors = [...new Set(invoices.map((x) => x.vendor_id).filter((x) => x && !V.has(x)))];
  if (invVendors.length) for (const v of await B.chunks(invVendors, (ids) => supabase.from('vendors').select('id, name').in('id', ids), 'vendors')) V.set(v.id, v.name);
  const firstLine = new Map(); for (const l of lines) if (!firstLine.has(l.je_id)) firstLine.set(l.je_id, l);
  invoices = invoices.map((x) => { const je = firstLine.get(x.posting_journal_entry_id) || {}; const legs = (jeLines[x.posting_journal_entry_id] || []).filter((l) => ie.some((a) => a.number === l.account_number));
    return { id: x.id, reference: je.reference, posting_date: je.posting_date, vendor: V.get(x.vendor_id) || null, vendor_account: x.account_number || null, invoice_number: x.vendor_invoice_number, accounts: [...new Set(legs.map((l) => l.account_number))], je_lines: legs, lines: invLines.filter((d) => d.invoice_id === x.id).map((d) => String(d.description || '')) }; });
  // Approved budget's monthly schedule.
  const fy = Number(fyStart.slice(0, 4));
  const budget = await B.q(() => supabase.from('community_budgets').select('id').eq('community_id', cid).eq('fiscal_year', fy).in('status', ['approved', 'active']).maybeSingle(), 'the approved budget');
  const budget_monthly = {};
  if (budget) for (const b of await B.pages(() => supabase.from('budget_line_items').select('id, account_id, fund_id, monthly_amounts_cents').eq('budget_id', budget.id), 'budget lines', { cap: 5000 })) {
    const a = byId.get(b.account_id); if (!a) continue; const fc = F.get(b.fund_id) || F.get(a.fund_id) || null;
    budget_monthly[`${a.account_number}|${fc}`] = (b.monthly_amounts_cents || []).map((x) => Number(x || 0));
  }
  // Prior-year history ONLY for the expense accounts that may be gaps (little actual against budget), and only the
  // prior year's same months (January through the period month): entries by community and date, their lines by
  // entry, kept only for those accounts. No full prior-year scan.
  const gapIds = new Set((bva.rows || []).filter((r) => r.account_type === 'expense' && Number(r.ytd_budget_cents || 0) >= T.gap_min_budget && Number(r.ytd_actual_cents || 0) <= T.gap_share * Number(r.ytd_budget_cents || 0)).map((r) => r.account_id));
  const history = {};
  if (gapIds.size) {
    const hFrom = `${fy - 1}-01-01`, hTo = `${fy - 1}${pe.slice(4)}`;
    const hEntries = await B.pages(() => supabase.from('journal_entries').select('id, posting_date').eq('community_id', cid).in('status', ['superseded', 'posted']).gte('posting_date', hFrom).lte('posting_date', hTo), 'prior-year entries', { cap: B.l.max_entries });
    const HD = new Map(hEntries.map((j) => [j.id, day(j.posting_date)]));
    const hLines = await B.chunks(hEntries.map((j) => j.id), (ids) => supabase.from('journal_entry_lines').select('journal_entry_id, account_id, debit_cents, credit_cents').in('journal_entry_id', ids).in('account_id', [...gapIds]), 'prior-year lines for the gap accounts');
    const hm = new Map();
    for (const l of hLines) { const a = byId.get(l.account_id); if (!a) continue; const k = `${a.account_number}|${ym(HD.get(l.journal_entry_id))}`; hm.set(k, (hm.get(k) || 0) + Number(l.debit_cents || 0) - Number(l.credit_cents || 0)); }
    for (const [k, c] of hm) { const [n, m] = k.split('|'); (history[n] = history[n] || []).push({ month: m, cents: c }); }
    for (const n of Object.keys(history)) history[n].sort((x, y) => x.month.localeCompare(y.month));
  }
  // Insurance program in force at period end (coverage premiums), recognition schedules, statement categories.
  let insurance = null;
  try {
    const progs = await B.q(() => supabase.from('insurance_programs').select('id, status, policy_period_start, policy_period_end').eq('community_id', cid).limit(50), 'insurance programs');
    const p = progs.filter((x) => x.status === 'active').sort((x, y) => String(y.policy_period_start).localeCompare(String(x.policy_period_start)))[0];
    if (p) {
      const pol = await B.q(() => supabase.from('insurance_policies').select('coverage_line, carrier, policy_number, effective_date, expiration_date, annual_premium_cents, source_document_id').eq('program_id', p.id).limit(100), 'insurance policies');
      insurance = { id: p.id, start: day(p.policy_period_start), end: day(p.policy_period_end), label: `program ${String(p.id).slice(0, 8)}`, policies: pol.map((x) => ({ coverage_line: x.coverage_line, carrier: x.carrier || null, policy_number: x.policy_number || null, effective: day(x.effective_date), expires: day(x.expiration_date), document_id: x.source_document_id || null, premium_cents: Number(x.annual_premium_cents || 0) })) };
    }
  } catch (e) { if (e instanceof ReviewAborted) throw e; insurance = null; }
  const schedules = [];
  try {
    for (const s of await B.q(() => supabase.from('recognition_schedules').select('id, description, recognition_account_id, monthly_amount_cents, start_month, status').eq('community_id', cid).neq('status', 'cancelled').limit(1000), 'recognition schedules')) {
      const a = byId.get(s.recognition_account_id); if (a) schedules.push({ id: s.id, account_number: String(a.account_number), description: s.description, monthly_cents: Number(s.monthly_amount_cents || 0), start_month: day(s.start_month) });
    }
  } catch (e) { if (e instanceof ReviewAborted) throw e; /* schedules are context only */ }
  const { loadReportMapping } = require('../accounting/report_categories');
  const mapping = await B.within(loadReportMapping(supabase, cid), 'the statement categories');
  const catMap = new Map();
  for (const [accountId, m] of mapping.byAccount || new Map()) {
    const a = byId.get(accountId); if (!a || !m || !m.top) continue;
    const k = m.top.id; const c = catMap.get(k) || { label: m.top.report_label || m.top.name, accounts: [] }; c.accounts.push(String(a.account_number)); catMap.set(k, c);
    if (m.sub) { const k2 = m.sub.id; const c2 = catMap.get(k2) || { label: m.sub.report_label || m.sub.name, accounts: [], sub: true }; c2.accounts.push(String(a.account_number)); catMap.set(k2, c2); }
  }
  const categories = [...catMap.values()].filter((c) => !c.sub);
  const carryWin = (bva.carryforward && bva.carryforward.windows && bva.carryforward.windows[0]) || null;
  return {
    budget_id: budget ? budget.id : null, community_id: cid, period_start: ps, period_end: pe, fiscal_year_start: fyStart, cutover_date: cutover, due: reviewDue(pe),
    operating_code: opr ? opr.fund_code : 'OPR',
    funds: funds.filter((x) => x.is_active !== false).map((x) => ({ code: x.fund_code, name: x.fund_name || x.fund_code, type: x.fund_type })),
    accounts, rows: (bva.rows || []).map((r) => ({ ...r, account_number: String(r.account_number) })), lines, je_lines: jeLines, invoices, budget_monthly,
    history, history_months: Number(pe.slice(5, 7)), insurance, schedules, categories, category_labels: [...catMap.values()].map((c) => ({ label: c.label })),
    carry_from: carryWin ? day(carryWin.from) : null, carry_through: carryWin ? day(carryWin.through) : null,
    projects: [], contracts: [],
    read: { queries: B.queries, rows: B.rows, ms: Date.now() - B.start },
  };
}

// ======================================================================= CORRECTIONS (Kat prepares; never posts)
const BOOT = Date.now().toString(36);
const itemHash = (i) => require('crypto').createHash('sha256').update(JSON.stringify({ d: i.posting_date, p: i.prior_period_through || null, l: (i.lines || []).map((l) => [l.account_number, l.fund_code || null, l.debit_cents, l.credit_cents]) })).digest('hex');
// Item claims (migration 640). Before 640 is applied the table is absent: ready=false, and the open-run index
// (522: one open run per item set) remains the guard.
async function claimItems(supabase, { community_id, period_month, items, holder }) {
  const rows = items.map((i) => ({ community_id, process: 'journal_entry', item_id: i.id, period_month, content_sha256: itemHash(i), claimed_by: holder }));
  const ins = await supabase.from('accounting_run_item_claims').upsert(rows, { onConflict: 'community_id,process,item_id', ignoreDuplicates: true }).select('item_id, claimed_by');
  if (ins.error) {
    if (/accounting_run_item_claims|schema cache|does not exist|42P01|PGRST205/i.test(`${ins.error.message} ${ins.error.code}`)) return { ready: false, mine: new Set() };
    throw new Error(`accounting_run_item_claims: ${ins.error.message}`);
  }
  const mine = new Set((ins.data || []).filter((x) => x.claimed_by === holder).map((x) => x.item_id));
  // A claim whose run was superseded or failed (or that never got a run within 15 minutes) is taken over.
  const rest = items.filter((i) => !mine.has(i.id)).map((i) => i.id);
  if (rest.length) {
    const { data: held } = await supabase.from('accounting_run_item_claims').select('item_id, run_id, claimed_at').eq('community_id', community_id).eq('process', 'journal_entry').in('item_id', rest);
    const runIds = [...new Set((held || []).map((h) => h.run_id).filter(Boolean))];
    const { data: rs } = runIds.length ? await supabase.from('accounting_runs').select('id, status').in('id', runIds) : { data: [] };
    const dead = new Set((rs || []).filter((x) => ['superseded', 'failed'].includes(x.status)).map((x) => x.id));
    for (const h of held || []) {
      const stale = h.run_id ? dead.has(h.run_id) : Date.now() - Date.parse(h.claimed_at) > 15 * 60000;
      if (!stale) continue;
      let q = supabase.from('accounting_run_item_claims').update({ claimed_by: holder, claimed_at: new Date().toISOString(), run_id: null }).eq('community_id', community_id).eq('process', 'journal_entry').eq('item_id', h.item_id);
      q = h.run_id ? q.eq('run_id', h.run_id) : q.is('run_id', null).eq('claimed_at', h.claimed_at);
      const { data: took } = await q.select('item_id');
      if (took && took.length) mine.add(h.item_id);
    }
  }
  return { ready: true, mine };
}
async function settleClaims(supabase, { community_id, items, run_id }) {
  const ids = items.map((i) => i.id);
  if (run_id) await supabase.from('accounting_run_item_claims').update({ run_id }).eq('community_id', community_id).eq('process', 'journal_entry').in('item_id', ids);
  else await supabase.from('accounting_run_item_claims').update({ claimed_at: new Date(0).toISOString() }).eq('community_id', community_id).eq('process', 'journal_entry').in('item_id', ids).is('run_id', null);   // released: stale at once
}
// One journal-entry run per finding, holding only items not already in a run (open or posted), so a
// later month's review never re-prepares what an earlier one did.
async function prepareCorrections(supabase, { community_id, period, review, by, actor }) {
  const MR = require('../accounting/monthly_runs');
  // Bounded: this community's journal-entry runs of the last 13 months (item claims, migration 640, are the durable guard).
  const since = new Date(Date.now() - 400 * 86400000).toISOString();
  const runs = await fetchAllQuery(() => supabase.from('accounting_runs').select('id, status, preview').eq('community_id', community_id).eq('process', 'journal_entry').in('status', ['prepared', 'approved', 'held', 'posted']).gte('created_at', since), { orderBy: 'id', cap: 5000 });
  const known = new Map();
  for (const r of runs) for (const i of ((r.preview || {}).submitted || [])) known.set(i.id, r.id);
  const out = [];
  for (const fnd of review.findings) {
    if (fnd.classification !== 'accounting_error' && !(fnd.correction && fnd.code === 'FS-03')) continue;
    if (!fnd.correction || !fnd.correction.items.length) continue;
    const fresh = fnd.correction.items.filter((i) => !known.has(i.id));
    const existing = [...new Set(fnd.correction.items.filter((i) => known.has(i.id)).map((i) => known.get(i.id)))];
    if (!fresh.length) { out.push({ code: fnd.code, key: fnd.key, run_ids: existing, status: 'already_prepared' }); continue; }
    // Claim each item before preparing it (migration 640): a second instance preparing the same review at the same time
    // gets nothing to prepare. A claim left by a superseded or failed run is taken over.
    const pm = `${String(period.period_start).slice(0, 7)}-01`;
    const claimed = await claimItems(supabase, { community_id, period_month: pm, items: fresh, holder: `${(by && by.executor) || 'kat'}:${process.pid}:${BOOT}` });
    const mine = claimed.ready ? fresh.filter((i) => claimed.mine.has(i.id)) : fresh;
    if (!mine.length) { out.push({ code: fnd.code, key: fnd.key, run_ids: existing, status: 'claimed_by_another_instance' }); continue; }
    const items = mine.map((i) => ({ ...i, evidence: { ...i.evidence, finding: `${fnd.code} ${fnd.key}`, review: `${REVIEW_VERSION} ${period.period_end}` } }));
    const r = await MR.prepare(supabase, { community_id, process: 'journal_entry', period_month: pm, actor: actor || `${MR.KAT} (financial statement review)`, items, by });
    const id = r.run ? r.run.id : r.run_id || null;
    if (claimed.ready) await settleClaims(supabase, { community_id, items: mine, run_id: r.run && !r.failed && r.run.status !== 'failed' ? id : null });
    for (const i of mine) if (id) known.set(i.id, id);
    out.push({ code: fnd.code, key: fnd.key, run_ids: [...existing, ...(id ? [id] : [])], status: r.failed ? 'failed' : r.skipped ? `skipped: ${r.skipped}` : r.existing ? 'existing' : (r.run && r.run.status) || 'prepared', error: r.error || null,
      exceptions: r.run && r.run.exceptions && r.run.exceptions.length ? r.run.exceptions.slice(0, 5) : undefined });
  }
  return out;
}

module.exports = { LIMITS, ReviewAborted, ReadBudget, titleDominant, isSentenceCase, REVIEW_VERSION, T, analyzeStatementReview, gatherStatementReview, prepareCorrections, labelIssues, cleanLabel, reviewDue, escalation, interfundAccounts, moveBetweenFunds, _test: { revenueTargetFor, explainVariance, claimItems, settleClaims, correctionDate, catchUpMonths } };
