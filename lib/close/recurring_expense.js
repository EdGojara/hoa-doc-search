// ============================================================================
// lib/close/recurring_expense.js  (Ed 2026-11-28: recurring expense completeness)
// ----------------------------------------------------------------------------
// Ed: "Kat should make this a permanent monthly financial close control for every
// association in trustEd, not just a one-time review."
//
// For every recurring expense line (vendor + GL account) the month's posted expense
// is compared with three expectations:
//   * the vendor's contract (vendor_contracts: amount, frequency, term, auto-renewal),
//     priced by lib/contracts/contract_terms.js (structured terms only);
//   * the line's own trailing history (median of the prior months, magnitude-aware:
//     CLAUDE.md "count the votes, but weigh the magnitude");
//   * the expected billing frequency (contract frequency, or the history's cadence).
// Findings:
//   MISSING             expected and absent; says whether an open AP invoice exists, a bank
//                       draft exists without an expense, or an accrual is needed   BLOCK if contracted
//   DUPLICATE           same vendor + amount + service period twice, including the
//                       email path vs the AP path                                     BLOCK
//   FLUCTUATION         material deviation from contract or history                  WARNING
//   MISCODED            the vendor's dominant account (at this amount) differs        WARNING
//   WRONG_PERIOD        service period outside the posting month                      WARNING
//   UNRELEASED_ACCRUAL  an accrual from a prior month not reversed                    WARNING
//   ALLOCATION          a quarterly / annual / multi-month charge expensed in one month WARNING
//
// History rules (Ed 2026-11-28):
//   * the close month reads COUNTED entries only (posted, or voided with its reversal);
//     superseded pre-conversion entries never count for the month being closed;
//   * history may use superseded pre-conversion entries as the BASELINE (it is the only
//     record of those months), never the conversion's opening YTD carry-forward lump;
//     where a month has both for one line, the counted entries govern;
//   * a record never cites itself: the baseline excludes every entry tied to a bill or an
//     entry the month is evaluating (its own accrual, its own reversal, its own invoice).
//
// PURE analysis (analyzeRecurringExpenses) over facts read by gatherRecurringExpenses.
// No AI, no clock: the same facts always give the same findings. Kat posts nothing;
// every correction goes through its own approval.
// ============================================================================
const { contractCostForYear } = require('../contracts/contract_terms');
const { lineServiceMonth } = require('../accounting/cutoff_adjustments');
const { normName } = require('../ap/vendor_name');

const LOOKBACK_MONTHS = 12;
const MIN_HISTORY_MONTHS = 3;
// Materiality (cents / share). Contract amounts are exact, so their band is tighter.
const T = {
  contract_abs: 10000, contract_pct: 0.10,           // $100 or 10% from the contract
  history_abs: 25000, history_pct: 0.25,            // $250 or 25% from the trailing median
  mad_k: 3,                                          // and beyond 3 robust deviations (volatile lines)
  missing_share: 0.05,                               // under 5% of expected counts as absent
  allocation_match: 0.05,                            // a charge within 5% of a non-monthly contract amount
  magnitude_ratio: 3,                                // "same kind of record": within 3x of the account's median
  miscode_min_entries: 4, miscode_share: 0.75,
};
const FREQ_MONTHS = { monthly: 1, quarterly: 3, semiannual: 6, annual: 12 };
const EXCLUDED_MODULES = new Set(['opening_entry', 'closing_entry']);

const day = (d) => (d ? String(d).slice(0, 10) : null);
const ym = (d) => String(d || '').slice(0, 7);
const monthIndex = (m) => Number(m.slice(0, 4)) * 12 + Number(m.slice(5, 7)) - 1;
const monthFromIndex = (i) => `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`;
const addMonthsYm = (m, n) => monthFromIndex(monthIndex(m) + n);
const lastDayOf = (m) => { const d = new Date(`${m}-01T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + 1); d.setUTCDate(0); return d.toISOString().slice(0, 10); };
const monthsSpanned = (a, b) => monthIndex(ym(b)) - monthIndex(ym(a)) + 1;
const daysOf = (a, b) => Math.round((Date.parse(`${day(b)}T00:00:00Z`) - Date.parse(`${day(a)}T00:00:00Z`)) / 86400000) + 1;
const MULTI_MONTH_DAYS = 59;
const PERIOD_MIN_CENTS = 10000;   // a wrong-period booking under $100 is not worth a correcting pair
const CONV_REPOST = /^CONV-.+-REPOST-/;   // the conversion engine's own re-post reference (financial_statements, correct_entry)
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const counted = (l) => l.status === 'posted' || (l.status === 'voided' && !!l.void_reversal_je_id);
const money = (c) => { const n = Number(c || 0) / 100; const s = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); return n < 0 ? `($${s})` : `$${s}`; };
const monthName = (m) => new Date(`${m}-15T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const median = (xs) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); const k = Math.floor(s.length / 2); return s.length % 2 ? s[k] : Math.round((s[k - 1] + s[k]) / 2); };
const normInv = (s) => (s == null ? '' : String(s).toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^0+(?=\d)/, ''));
const invoiceOfRef = (ref) => { const m = /^cutoff:([0-9a-f-]{36}):/i.exec(String(ref || '')); return m ? m[1].toLowerCase() : null; };

// A service period written in a memo: "03/01/2026 - 02/28/2027", "8-12-26 to 9-11-26",
// "service 2026-08-01 to 2026-08-31". Two dates joined by "-", "to", "through" or "thru",
// the second after the first; anything else (a posting date, two unrelated dates) is not one.
function memoServicePeriod(text) {
  const t = String(text || '');
  const re = /\b(?:(\d{4})-(\d{2})-(\d{2})|(\d{1,2})[-/](\d{1,2})[-/](\d{4}|\d{2}))\b/g;
  const ds = [];
  let m;
  while ((m = re.exec(t)) && ds.length < 6) {
    let y; let mo; let dd;
    if (m[1]) { y = Number(m[1]); mo = Number(m[2]); dd = Number(m[3]); } else { mo = Number(m[4]); dd = Number(m[5]); y = Number(m[6]); if (y < 100) y += 2000; }
    if (mo >= 1 && mo <= 12 && dd >= 1 && dd <= 31) ds.push({ d: `${y}-${String(mo).padStart(2, '0')}-${String(dd).padStart(2, '0')}`, at: m.index, end: m.index + m[0].length });
  }
  for (let i = 0; i + 1 < ds.length; i++) {
    const between = t.slice(ds[i].end, ds[i + 1].at);
    if (/^\s*(-|–|to|through|thru)\s*$/i.test(between) && ds[i + 1].d > ds[i].d) return { start: ds[i].d, end: ds[i + 1].d, source: 'memo' };
  }
  return null;
}

// The service period of one expense line: its bill's service period, else one written in
// the memo, else a single month the memo names. null = follows the posting month.
// Order: a range the line itself writes, the bill's service period, an annual / quarterly charge
// the line dates ("01-01-2027 Member Assessment - Annual Charges"), then a single month it names
// (the same line-level rule as Kat's cutoff corrections, lib/accounting/cutoff_adjustments.js).
function servicePeriodOf(l) {
  const p = memoServicePeriod(l.memo);
  if (p) return p;
  if (l.service_period_start || l.service_period_end) {
    const s = day(l.service_period_start || l.service_period_end); const e = day(l.service_period_end || l.service_period_start);
    return { start: s, end: e, source: 'bill' };
  }
  const mo = lineServiceMonth(l.memo, l.posting_date);
  const memo = String(l.memo || '');
  const term = /\bsemi-?annual/i.test(memo) ? 6 : /\b(annual(ly)?|yearly)\b/i.test(memo) ? 12 : /\bquarterly\b/i.test(memo) ? 3 : 0;
  if (mo && term) return { start: `${mo}-01`, end: lastDayOf(addMonthsYm(mo, term - 1)), source: 'memo_term' };
  return mo ? { start: `${mo}-01`, end: lastDayOf(mo), source: 'memo_month' } : null;
}

/**
 * Attribute each line to a vendor from the strongest evidence it carries.
 * PURE. termsFn(name) -> search terms, most specific first (gl_classifier.vendorSearchTerms,
 * the same "is this the same vendor?" the classifier and recurrence profiler use).
 * ctx = { vendors: {id: name}, invoices_by_je: {je_id: {vendor_id,...}}, invoices: {id: {vendor_id}},
 *         schedule_vendor_by_je: {recognition_je_id: vendor_id} }
 */
function attributeVendors(lines, ctx, termsFn) {
  const vendors = ctx.vendors || {};
  const clean = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9&' ]/g, ' ').replace(/\s+/g, ' ').trim();
  const terms = Object.entries(vendors).flatMap(([id, name]) => (termsFn ? termsFn(name) : [name]).map((t) => ({ id, n: ` ${clean(t)} ` })))
    .filter((x) => x.n.trim().length >= 3).sort((a, b) => b.n.length - a.n.length || a.id.localeCompare(b.id));
  const byText = (text) => {
    const s = ` ${clean(text)} `;
    for (const x of terms) {
      if (!s.includes(x.n)) continue;
      // An equally specific term of another vendor also matching = ambiguous, never a guess.
      return terms.some((y) => y.id !== x.id && y.n.length === x.n.length && s.includes(y.n)) ? null : x.id;
    }
    return null;
  };
  const out = lines.map((l) => {
    if (l.vendor_id) return { ...l, vendor_attribution: l.vendor_attribution || 'line' };
    const inv = (ctx.invoices_by_je || {})[l.je_id];
    if (inv && inv.vendor_id) return { ...l, vendor_id: inv.vendor_id, ap_invoice_id: l.ap_invoice_id || inv.id, vendor_attribution: 'bill' };
    const ci = invoiceOfRef(l.source_reference);
    if (ci && (ctx.invoices || {})[ci] && ctx.invoices[ci].vendor_id) return { ...l, vendor_id: ctx.invoices[ci].vendor_id, ap_invoice_id: ci, vendor_attribution: 'cutoff_entry' };
    const sv = (ctx.schedule_vendor_by_je || {})[l.je_id];
    if (sv) return { ...l, vendor_id: sv, vendor_attribution: 'recognition_schedule' };
    return { ...l };
  });
  // Reversals carry the vendor of the entry they reverse (same account).
  const vendorOf = {};
  for (const l of out) if (l.vendor_id) vendorOf[`${l.je_id}|${l.account_number}`] = l.vendor_id;
  const partner = {};
  for (const l of out) { if (l.reverses_je_id) partner[l.je_id] = l.reverses_je_id; if (l.void_reversal_je_id) partner[l.void_reversal_je_id] = l.je_id; }
  for (const l of out) {
    if (l.vendor_id) continue;
    const p = partner[l.je_id] || l.reverses_je_id;
    const v = p && vendorOf[`${p}|${l.account_number}`];
    if (v) { l.vendor_id = v; l.vendor_attribution = 'reversed_entry'; continue; }
    const t = byText(`${l.memo || ''} ${l.description || ''}`);
    if (t) { l.vendor_id = t; l.vendor_attribution = 'memo'; }
  }
  return out;
}

// The one contract governing a vendor in a month: its monthly-equivalent cost and frequency.
function contractExpectation(contracts, month) {
  const y = Number(month.slice(0, 4)); const mi = Number(month.slice(5, 7)) - 1;
  const live = (contracts || []).filter((c) => !['draft', 'terminated', 'superseded'].includes(c.status));
  const out = [];
  for (const c of live) {
    let r; try { r = contractCostForYear(c, y); } catch (e) { continue; }
    const cents = r.months[mi];
    if (cents == null || cents <= 0) continue;
    out.push({ contract_id: c.id, vendor_id: c.vendor_id, monthly_cents: cents, frequency: c.periodic_frequency || 'monthly',
      periodic_cents: c.periodic_amount == null ? null : Math.round(Number(c.periodic_amount) * 100), account_number: c.forecast_account_number || null,
      renewal_assumed: (r.issues || []).some((i) => i.code === 'renewal_assumed') });
  }
  return out;
}

// One vendor kept under several records ("United Protective Services" on the contract,
// "United Protective Services - South Texas" on the bills) is one vendor here: the same
// normalized name (lib/ap/vendor_name.normName, the one normalizer), or one name the leading
// words of the other (two words at least) when that match is unique. Otherwise a contract
// reads as missing while its bills sit under the other record.
function canonicalVendorMap(vendors) {
  const ids = Object.keys(vendors || {}).sort();
  const toks = Object.fromEntries(ids.map((id) => [id, normName(vendors[id]).split(' ').filter(Boolean)]));
  const parent = Object.fromEntries(ids.map((id) => [id, id]));
  const find = (x) => (parent[x] === x ? x : (parent[x] = find(parent[x])));
  const join = (a, b) => { const ra = find(a); const rb = find(b); if (ra !== rb) parent[ra < rb ? rb : ra] = ra < rb ? ra : rb; };
  const prefix = (a, b) => a.length >= 2 && a.length <= b.length && a.every((t, i) => t === b[i]);
  for (const a of ids) {
    if (!toks[a].length) continue;
    const same = ids.filter((b) => b !== a && toks[b].join(' ') === toks[a].join(' '));
    for (const b of same) join(a, b);
    const longer = ids.filter((b) => b !== a && toks[b].join(' ') !== toks[a].join(' ') && prefix(toks[a], toks[b]));
    if (longer.length === 1) join(a, longer[0]);
  }
  return Object.fromEntries(ids.map((id) => [id, find(id)]));
}
function withCanonicalVendors(facts) {
  const vendors = facts.vendors || {};
  const map = canonicalVendorMap(vendors);
  const c = (id) => (id && map[id]) || id || null;
  const names = {};
  for (const id of Object.keys(vendors)) { const k = c(id); if (!names[k] || id === k) names[k] = vendors[id]; }
  const mapRow = (r) => (r && r.vendor_id ? { ...r, vendor_id: c(r.vendor_id) } : r);
  return { ...facts, vendors: names, vendor_records: map, fees_not_commenced_vendor_ids: [...new Set((facts.fees_not_commenced_vendor_ids || []).map(c))],
    lines: (facts.lines || []).map(mapRow), contracts: (facts.contracts || []).map(mapRow), open_invoices: (facts.open_invoices || []).map(mapRow), bank_drafts: (facts.bank_drafts || []).map(mapRow),
    accruals: { entries: ((facts.accruals || {}).entries || []).map(mapRow), releases: ((facts.accruals || {}).releases || []).map(mapRow) } };
}

/**
 * PURE. facts = {
 *   period_start, period_end,
 *   lines: [{ id, je_id, reference, posting_date, status, void_reversal_je_id, reverses_je_id, source_module, source_reference,
 *             account_number, account_name, amount_cents (debit - credit), memo, description, vendor_id, vendor_attribution,
 *             ap_invoice_id, invoice_number, service_period_start, service_period_end, intake_method }],
 *   vendors: {id: name}, contracts: [vendor_contracts rows + forecast_account_number],
 *   open_invoices: [{ id, vendor_id, invoice_number, invoice_date, service_period_start, service_period_end, total_cents, status, posting_date }],
 *   bank_drafts: [{ id, posting_date, amount_cents, description, vendor_id }],
 *   accruals: { entries: [{ je_id, reference, posting_date, amount_cents, source_reference, memo, vendor_id }],
 *               releases: [{ je_id, reference, posting_date, amount_cents, reverses_je_id, source_reference, memo, vendor_id }] },
 *   deferred_invoice_ids: [], deferred_je_ids: [] }
 * @returns { findings, reviewed: {lines, keys, cents}, unattributed: {lines, cents}, baseline_months, history_months }
 */
function analyzeRecurringExpenses(rawFacts) {
  const facts = withCanonicalVendors(rawFacts);
  const S = day(facts.period_start); const E = day(facts.period_end); const M = ym(S);
  const vendors = facts.vendors || {};
  const vname = (id) => vendors[id] || 'vendor';
  const lines = (facts.lines || []).filter((l) => !EXCLUDED_MODULES.has(l.source_module) && Number(l.amount_cents || 0) !== 0);
  const lookStart = addMonthsYm(M, -LOOKBACK_MONTHS);

  // ---- the close month: counted only, never superseded
  const close = lines.filter((l) => day(l.posting_date) >= S && day(l.posting_date) <= E && counted(l) && l.status !== 'superseded');
  const closeJe = new Set(close.map((l) => l.je_id));
  const closeInv = new Set(close.map((l) => l.ap_invoice_id || invoiceOfRef(l.source_reference)).filter(Boolean));
  // A conversion re-post (CONV-<batch>-REPOST-<ref>, source_reference = the original entry's id) is the
  // live copy of its original: a reversal of the original reverses the re-post (2026-11-29: a re-post and
  // the void reversal of its original once read as a duplicate bill).
  const repostOf = new Map();
  for (const l of lines) if (CONV_REPOST.test(String(l.reference || '')) && UUID_RE.test(String(l.source_reference || ''))) repostOf.set(l.source_reference, l.je_id);
  // Recorded corrections (journal_entry_corrections, Ed 2026-11-29): an entry whose linked correcting entry reverses
  // it is reversed, like a per-entry reverses_je_id, including several entries reversed inside ONE manual correcting
  // entry (LOPF JE-2026-00489 reverses eight conversion re-posts). Honoured only when the books bear the link out: for
  // every expense account, the correcting entry carries opposite lines at least equal to what its linked entries
  // carry there. A link the correcting entry's lines do not support reverses nothing.
  const correctionLinks = honouredCorrections(facts.corrections || [], lines, repostOf);
  const correctedIn = (from, to) => new Set([...correctionLinks].filter(([, c]) => c.date >= from && c.date <= to).map(([orig]) => orig));
  const correctingJe = new Set([...correctionLinks.values()].map((c) => c.correcting_je_id));
  const reversedIds = (l) => (l.reverses_je_id ? [l.reverses_je_id, repostOf.get(l.reverses_je_id)].filter(Boolean) : []);
  const reversedByClose = new Set([...close.flatMap(reversedIds), ...correctedIn(S, E)]);

  // ---- the baseline: prior months, counted or superseded pre-conversion, never self-citing
  const baseRaw = lines.filter((l) => {
    const m = ym(l.posting_date);
    if (m >= M || m < lookStart) return false;
    if (!(counted(l) || l.status === 'superseded')) return false;
    if (closeJe.has(l.je_id) || reversedByClose.has(l.je_id)) return false;
    const inv = l.ap_invoice_id || invoiceOfRef(l.source_reference);
    return !(inv && closeInv.has(inv));
  });
  // Per line and month, counted entries govern over superseded ones.
  const hasCounted = new Set(baseRaw.filter((l) => l.status !== 'superseded').map((l) => `${l.vendor_id}|${l.account_number}|${ym(l.posting_date)}`));
  const base = baseRaw.filter((l) => l.status !== 'superseded' || !hasCounted.has(`${l.vendor_id}|${l.account_number}|${ym(l.posting_date)}`));
  const historyMonths = [...new Set(base.map((l) => ym(l.posting_date)))].sort();

  // ---- aggregate
  const key = (l) => `${l.vendor_id}|${l.account_number}`;
  const agg = new Map();
  const slot = (k, l) => { if (!agg.has(k)) agg.set(k, { vendor_id: l.vendor_id, account_number: l.account_number, account_name: l.account_name, months: new Map(), entries: [], close_cents: 0, close_lines: [] }); return agg.get(k); };
  for (const l of base.filter((x) => x.vendor_id)) {
    const a = slot(key(l), l); const m = ym(l.posting_date);
    a.months.set(m, (a.months.get(m) || 0) + Number(l.amount_cents));
    if (Number(l.amount_cents) > 0) a.entries.push({ m, cents: Number(l.amount_cents), je: l.je_id });
  }
  for (const l of close.filter((x) => x.vendor_id)) { const a = slot(key(l), l); a.close_cents += Number(l.amount_cents); a.close_lines.push(l); }
  const byVendor = new Map();
  for (const a of agg.values()) { if (!byVendor.has(a.vendor_id)) byVendor.set(a.vendor_id, []); byVendor.get(a.vendor_id).push(a); }

  const contracts = contractExpectation(facts.contracts, M);
  const contractsByVendor = new Map();
  for (const c of contracts) { if (!contractsByVendor.has(c.vendor_id)) contractsByVendor.set(c.vendor_id, []); contractsByVendor.get(c.vendor_id).push(c); }
  // A vendor whose contract ENDED before the month (and does not auto-renew) or was terminated
  // is not expected from its history (Canyon Gate: Star Protection ended 9/30, United took over).
  const ended = (c) => c.status === 'terminated' || (c.end_date && day(c.end_date) < S && c.auto_renews !== true);
  const endedVendors = new Set((facts.contracts || []).filter((c) => c.vendor_id && ended(c)).map((c) => c.vendor_id));
  const liveContractVendors = new Set((facts.contracts || []).filter((c) => c.vendor_id && !ended(c) && !['draft', 'superseded'].includes(c.status)).map((c) => c.vendor_id));
  const contractEnded = (vid) => endedVendors.has(vid) && !liveContractVendors.has(vid);
  // A new contract on the same account that began in the last three months replaced the vendor
  // who billed it before (Canyon Gate: United's security contract from 10/1 replaced Star).
  const replacedBy = (vid, acct) => contracts.some((c) => c.vendor_id !== vid && c.account_number === acct
    && (facts.contracts || []).some((x) => x.id === c.contract_id && x.effective_date && day(x.effective_date) >= `${addMonthsYm(M, -3)}-01` && day(x.effective_date) <= E));
  // Bills already moved to their month by Kat's cutoff corrections (accrual / deferral entries).
  const corrected = new Set(lines.filter((l) => counted(l) && /^cutoff:[0-9a-f-]{36}:(accrue|defer)$/i.test(String(l.source_reference || '')) && day(l.posting_date) <= E)
    .map((l) => invoiceOfRef(l.source_reference)));

  const findings = [];
  const push = (f) => findings.push({ severity: 'WARNING', ...f, vendor: f.vendor_id ? vname(f.vendor_id) : f.vendor || null });

  // ---- history profile of one line: cadence and magnitude-aware baseline
  function profile(a) {
    const active = [...a.months.entries()].filter(([, c]) => c > 0).sort(([x], [y]) => x.localeCompare(y));
    if (!active.length) return null;
    const first = active[0][0];
    const span = historyMonths.filter((m) => m >= first);
    const last3 = historyMonths.slice(-3);
    const amounts = active.map(([, c]) => c);
    const med = median(amounts);
    const mad = median(amounts.map((x) => Math.abs(x - med))) || 0;
    const perMonthEntries = median([...active.map(([m]) => a.entries.filter((e) => e.m === m).length)]) || 0;
    const monthly = active.length >= MIN_HISTORY_MONTHS && last3.length === 3 && last3.every((m) => (a.months.get(m) || 0) > 0)
      && active.length / Math.max(span.length, 1) >= 0.75;
    // Recurring enough to judge an amount: billed in at least two of the last three months and in
    // most of the months since it started (a one-off project vendor is not a recurring line).
    const recurring = active.length >= MIN_HISTORY_MONTHS && last3.filter((m) => (a.months.get(m) || 0) > 0).length >= 2 && active.length / Math.max(span.length, 1) >= 0.6;
    return { n: active.length, median_cents: med, mad_cents: mad, monthly, recurring, entries_per_month: perMonthEntries, months: active.map(([m]) => m) };
  }

  // ---- documents in the close month (one per entry per vendor), with reversals paired off
  const docs = [];
  const reversalPosted = new Set([...close.flatMap(reversedIds), ...correctedIn('0000-00-00', E)]);
  // One document per entry, vendor and service period: a bill whose lines name different
  // periods (a balance forward and next year's annual charge) is judged line by line.
  const periodKey = (l) => { const p = servicePeriodOf(l); return p ? `${p.start}~${p.end}` : '-'; };
  for (const [je, ls] of groupBy(close.filter((l) => l.vendor_id), (l) => `${l.je_id}|${l.vendor_id}|${periodKey(l)}`)) {
    const l0 = ls[0];
    if (l0.reverses_je_id && closeJe.has(l0.reverses_je_id)) continue;                         // reversal of an entry in the month
    if (reversalPosted.has(l0.je_id)) continue;                                                  // entry reversed within the month
    if (l0.status === 'voided' && l0.void_reversal_je_id && closeJe.has(l0.void_reversal_je_id)) continue;
    if (l0.source_module === 'reversal' || l0.reverses_je_id) continue;                         // a reversal is not a bill
    // a deferral release or cutoff accrual of a bill, or a recorded correcting entry: never a bill of its own
    const correction = l0.source_module === 'recognition' || /^cutoff:/.test(String(l0.source_reference || '')) || correctingJe.has(l0.je_id);
    const cents = ls.reduce((t, x) => t + Number(x.amount_cents), 0);
    if (cents <= 0) continue;
    docs.push({ key: je, je_id: l0.je_id, reference: l0.reference, vendor_id: l0.vendor_id, vendor_account: vendorAccountOfLines(ls), cents, posting_date: day(l0.posting_date), lines: ls,
      accounts: [...new Set(ls.map((x) => x.account_number))].sort(), invoice_id: l0.ap_invoice_id || invoiceOfRef(l0.source_reference) || null,
      invoice_number: normInv(l0.invoice_number), period: servicePeriodOf(l0), path: l0.intake_method ? `${l0.intake_method} bill` : pathOf(l0.source_module),
      voided_later: l0.status === 'voided', correction });
  }
  docs.sort((a, b) => a.posting_date.localeCompare(b.posting_date) || String(a.reference).localeCompare(String(b.reference)));

  // ---- DUPLICATE
  const dupDocs = new Set();
  const vProfile = (vid) => { const as = byVendor.get(vid) || []; const ps = as.map(profile).filter(Boolean); return ps.length ? Math.max(...ps.map((p) => p.entries_per_month)) : null; };
  for (let i = 0; i < docs.length; i++) {
    for (let j = i + 1; j < docs.length; j++) {
      const a = docs[i]; const b = docs[j];
      if (a.vendor_id !== b.vendor_id || a.cents !== b.cents || a.je_id === b.je_id || a.correction || b.correction) continue;
      if (a.invoice_id && a.invoice_id === b.invoice_id) continue;   // one bill (split by its lines' service periods), not two
      // Two charges on different accounts at the vendor (a MUD's separate water meters) are separate charges.
      if (a.vendor_account && b.vendor_account && a.vendor_account !== b.vendor_account) continue;
      let basis = null;
      if (a.voided_later !== b.voided_later) basis = `one replacing the other (${a.voided_later ? a.reference : b.reference} is voided, but its reversal is dated after the month)`;
      else if (a.invoice_number && a.invoice_number === b.invoice_number) basis = `the same invoice number (${a.lines[0].invoice_number || b.lines[0].invoice_number})`;
      else if (a.period && b.period && a.period.start === b.period.start && a.period.end === b.period.end) basis = `the same service period (${a.period.start} to ${a.period.end})`;
      else if (!a.period && !b.period && !(a.invoice_number && b.invoice_number)) {
        const epm = vProfile(a.vendor_id);
        if (epm != null && epm <= 1) basis = `the same month, and this vendor bills once a month`;
      }
      if (!basis) continue;
      dupDocs.add(a.key); dupDocs.add(b.key);
      push({ kind: 'DUPLICATE', severity: 'BLOCK', vendor_id: a.vendor_id, account_number: a.accounts.join('/'), amount_cents: b.cents,
        refs: [a.reference, b.reference],
        text: `${vname(a.vendor_id)} ${money(a.cents)} is booked twice in ${monthName(M)} with ${basis}: ${a.reference} (${a.posting_date}, ${a.path}) and ${b.reference} (${b.posting_date}, ${b.path}).${a.voided_later !== b.voided_later ? ' The month carries both, and the later month is short by the same amount.' : ''}`,
        resolution: a.voided_later !== b.voided_later ? `Date the void's reversal in ${monthName(M)} (a correcting pair: reverse it on ${E} and restore it in the month the reversal is now dated), so each month carries the job once.`
          : a.path !== b.path ? `The same bill came in by two paths (${a.path} and ${b.path}). Void the second through the bill correction workflow, dated in ${monthName(M)}.` : `Void the second through the bill correction workflow, dated in ${monthName(M)}, or record why both are separate charges.` });
    }
  }
  // A bill whose service period was already booked in an earlier month (counted entries only;
  // a bill deferred to prepaid and released later is one booking, not two).
  const deferredInvAll = new Set(facts.deferred_invoice_ids || []); const deferredJeAll = new Set(facts.deferred_je_ids || []);
  const priorDocs = base.filter((l) => l.vendor_id && l.status !== 'superseded' && !l.reverses_je_id && l.source_module !== 'reversal' && l.source_module !== 'recognition' && !/^cutoff:/.test(String(l.source_reference || '')) && !deferredInvAll.has(l.ap_invoice_id) && !deferredJeAll.has(l.je_id) && Number(l.amount_cents) > 0 && ym(l.posting_date) >= addMonthsYm(M, -3));
  const priorByJe = groupBy(priorDocs, (l) => `${l.je_id}|${l.vendor_id}`);
  const reversedEver = new Set([...lines.filter((l) => l.reverses_je_id && day(l.posting_date) <= E).flatMap(reversedIds), ...correctedIn('0000-00-00', E)]);
  for (const d of docs) {
    if (dupDocs.has(d.key) || d.correction || !d.period || d.period.source === 'memo_month') continue;
    for (const [, ls] of priorByJe) {
      const p0 = ls[0];
      if (p0.vendor_id !== d.vendor_id || reversedEver.has(p0.je_id) || (p0.void_reversal_je_id) || correctingJe.has(p0.je_id)) continue;
      const pa = vendorAccountOfLines(ls);
      if (pa && d.vendor_account && pa !== d.vendor_account) continue;   // a different account at the vendor
      const pc = ls.reduce((t, x) => t + Number(x.amount_cents), 0);
      const pp = servicePeriodOf(p0);
      if (pc !== d.cents || !pp || pp.start !== d.period.start || pp.end !== d.period.end) continue;
      if ((p0.ap_invoice_id || invoiceOfRef(p0.source_reference)) && (p0.ap_invoice_id || invoiceOfRef(p0.source_reference)) === d.invoice_id) continue;
      dupDocs.add(d.key);
      push({ kind: 'DUPLICATE', severity: 'BLOCK', vendor_id: d.vendor_id, account_number: d.accounts.join('/'), amount_cents: d.cents, refs: [p0.reference, d.reference],
        text: `${vname(d.vendor_id)} ${money(d.cents)} for service ${d.period.start} to ${d.period.end} is booked in ${monthName(M)} (${d.reference}, ${d.path}) and was already booked ${day(p0.posting_date)} (${p0.reference}, ${p0.intake_method ? `${p0.intake_method} bill` : pathOf(p0.source_module)}).`,
        resolution: `Void the ${monthName(M)} entry through the bill correction workflow, or record why the same service period was billed twice.` });
      break;
    }
  }

  // ---- WRONG_PERIOD and ALLOCATION (per document)
  const deferredInv = new Set(facts.deferred_invoice_ids || []); const deferredJe = new Set(facts.deferred_je_ids || []);
  const allocated = new Set();
  for (const d of docs) {
    if (dupDocs.has(d.key)) continue;
    const vc = contractsByVendor.get(d.vendor_id) || [];
    const p = d.period;
    const covered = deferredInv.has(d.invoice_id) || corrected.has(d.invoice_id) || deferredJe.has(d.je_id) || d.lines.some((l) => l.source_module === 'recognition' || /^cutoff:/.test(String(l.source_reference || '')));
    // Multi-month = at least two full months of service (a 30-day utility or telecom cycle that
    // straddles month end is ordinary billing, not a prepaid).
    if (p && daysOf(p.start, p.end) >= MULTI_MONTH_DAYS && ym(p.end) > M && !covered) {
      const n = monthsSpanned(p.start, p.end);
      const per = Math.round(d.cents / n);
      // Months of the coverage already incurred by the end of the close month.
      const incurredMonths = Math.max(0, Math.min(monthIndex(M), monthIndex(ym(p.end))) - monthIndex(ym(p.start)) + 1);
      const prepaidCents = d.cents - per * incurredMonths;
      allocated.add(d.key);
      push({ kind: 'ALLOCATION', vendor_id: d.vendor_id, account_number: d.accounts.join('/'), amount_cents: d.cents, expected_cents: per * incurredMonths, refs: [d.reference],
        text: `${vname(d.vendor_id)} ${money(d.cents)} (${d.reference}) covers ${p.start} to ${p.end} (${n} months) but is expensed in full in ${monthName(M)}.`,
        resolution: `Move ${money(prepaidCents)} to prepaid at ${E} and recognize about ${money(per)} a month ${incurredMonths ? `from ${monthName(addMonthsYm(M, 1))}` : `from ${monthName(ym(p.start))}`} through ${monthName(ym(p.end))} (a prepaid recognition schedule)${incurredMonths ? `; ${money(per * incurredMonths)} for the ${incurredMonths} month${incurredMonths === 1 ? '' : 's'} through ${monthName(M)} stays in expense` : ''}.` });
      continue;
    }
    if (!p) {
      const nm = vc.find((c) => FREQ_MONTHS[c.frequency] > 1 && c.periodic_cents && Math.abs(d.cents - c.periodic_cents) <= c.periodic_cents * T.allocation_match);
      if (nm && !covered) {
        allocated.add(d.key);
        push({ kind: 'ALLOCATION', vendor_id: d.vendor_id, account_number: d.accounts.join('/'), amount_cents: d.cents, refs: [d.reference], expected_cents: nm.monthly_cents,
          text: `${vname(d.vendor_id)} ${money(d.cents)} (${d.reference}) matches the ${nm.frequency} contract amount ${money(nm.periodic_cents)} and is expensed in one month.`,
          resolution: `Hold it in prepaid and recognize ${money(nm.monthly_cents)} a month over the ${FREQ_MONTHS[nm.frequency]} months it covers.` });
        continue;
      }
    }
    if (d.voided_later && d.cents >= PERIOD_MIN_CENTS) {
      push({ kind: 'WRONG_PERIOD', vendor_id: d.vendor_id, account_number: d.accounts.join('/'), amount_cents: d.cents, refs: [d.reference],
        text: `${vname(d.vendor_id)} ${money(d.cents)} (${d.reference}, booked ${d.posting_date}) is voided, but its reversal is dated after ${monthName(M)}, so ${monthName(M)} still carries it.`,
        resolution: `If it was never owed for ${monthName(M)}, date the reversal in ${monthName(M)} (a correcting pair); if it was owed and cancelled later, record why.` });
      continue;
    }
    if (p && p.end < S && !covered && d.cents >= PERIOD_MIN_CENTS) {
      push({ kind: 'WRONG_PERIOD', vendor_id: d.vendor_id, account_number: d.accounts.join('/'), amount_cents: d.cents, refs: [d.reference],
        text: `${vname(d.vendor_id)} ${money(d.cents)} (${d.reference}, booked ${d.posting_date}) is for service ${p.start} to ${p.end}, before ${monthName(M)}.`,
        resolution: `Accrue it in ${monthName(ym(p.end))} and reverse it in ${monthName(M)} (Kat's cutoff corrections); if ${monthName(ym(p.end))} is closed, disclose it.` });
    } else if (p && p.start > E && p.source !== 'bill' && !covered && d.cents >= PERIOD_MIN_CENTS) {
      // A bill's own service period is CUT-03's; this catches charges dated only in their lines.
      push({ kind: 'WRONG_PERIOD', vendor_id: d.vendor_id, account_number: d.accounts.join('/'), amount_cents: d.cents, refs: [d.reference],
        text: `${vname(d.vendor_id)} ${money(d.cents)} (${d.reference}, booked ${d.posting_date}) is for service ${p.start} to ${p.end}, after ${monthName(M)}.`,
        resolution: `Defer it to ${monthName(ym(p.start))} (prepaid at ${E}, released on ${p.start}).` });
    }
  }

  // ---- MISSING and FLUCTUATION (per vendor and line)
  const vendorIds = [...new Set([...byVendor.keys(), ...contractsByVendor.keys()])].filter(Boolean).sort();
  // Management fees before their commencement (Ed 2026-11-29, lib/billing/fee_commencement): never expected,
  // never accrued; a fee booked before it is reported instead of measured.
  const notCommenced = new Set(facts.fees_not_commenced_vendor_ids || []);
  for (const vid of vendorIds) {
    if (notCommenced.has(vid)) {
      const booked = (byVendor.get(vid) || []).reduce((t, a) => t + a.close_cents, 0);
      if (booked > 0) push({ kind: 'WRONG_PERIOD', vendor_id: vid, account_number: (byVendor.get(vid) || []).map((a) => a.account_number).join('/') || null, amount_cents: booked, refs: [],
        text: `${vname(vid)} management fees of ${money(booked)} are booked in ${monthName(M)}, but the fees have not commenced (${facts.fee_commencement_reason || 'no commencement date'}).`,
        resolution: 'Reverse the fee (it is not owed before the triggering event), or record the commencement date if the event has occurred.' });
      continue;
    }
    const as = (byVendor.get(vid) || []).sort((a, b) => String(a.account_number).localeCompare(String(b.account_number)));
    const vc = contractsByVendor.get(vid) || [];
    const vendorClose = as.reduce((t, a) => t + a.close_cents, 0);
    const dupInVendor = docs.some((d) => d.vendor_id === vid && dupDocs.has(d.key));
    const allocInVendor = docs.some((d) => d.vendor_id === vid && allocated.has(d.key));
    const diagnose = (expected) => {
      const inv = (facts.open_invoices || []).filter((i) => i.vendor_id === vid && (!i.posting_date || i.posting_date > E)
        && ((i.service_period_start && day(i.service_period_start) <= E && day(i.service_period_end || i.service_period_start) >= S) || (!i.service_period_start && day(i.invoice_date) >= S && day(i.invoice_date) <= E)));
      const drafts = (facts.bank_drafts || []).filter((b) => b.vendor_id === vid && day(b.posting_date) >= S && day(b.posting_date) <= E);
      if (inv.length) return { resolution: 'open_ap_invoice', refs: inv.map((i) => i.id), text: `An AP invoice exists but is not booked in the month: ${inv.map((i) => `#${i.invoice_number || '?'} ${money(i.total_cents)} (${i.status}${i.posting_date ? `, booked ${i.posting_date}` : ''})`).join('; ')}. Book or accrue it in ${monthName(M)}.` };
      if (drafts.length) return { resolution: 'bank_draft_without_expense', refs: drafts.map((b) => b.id), text: `A bank draft cleared with no expense booked: ${drafts.map((b) => `${day(b.posting_date)} ${money(-b.amount_cents)} "${String(b.description || '').slice(0, 60)}"`).join('; ')}. Record it to the expense through the bank reconciliation.` };
      return { resolution: 'accrual_needed', refs: [], text: `No bill in AP and no bank draft. Get the bill, or accrue an estimated ${money(expected)} dated ${E} and reverse it when the bill is entered.` };
    };
    if (vc.length) {
      const expected = vc.reduce((t, c) => t + c.monthly_cents, 0);
      const basis = vc.map((c) => `contract ${String(c.contract_id).slice(0, 8)} ${money(c.monthly_cents)}/month${c.frequency !== 'monthly' ? ` (${c.frequency})` : ''}${c.renewal_assumed ? ', by auto-renewal' : ''}`).join(' + ');
      if (vendorClose <= expected * T.missing_share) {
        const dx = diagnose(expected);
        push({ kind: 'MISSING', severity: 'BLOCK', vendor_id: vid, account_number: (vc.find((c) => c.account_number) || {}).account_number || (as[0] && as[0].account_number) || null,
          amount_cents: vendorClose, expected_cents: expected, basis, refs: dx.refs, resolution: dx.resolution,
          text: `${vname(vid)} is under contract (${basis}) but ${money(vendorClose)} is booked in ${monthName(M)}. ${dx.text}` });
      } else if (!dupInVendor && !allocInVendor && vc.every((c) => c.frequency === 'monthly')) {
        // Measured on the contract's own account(s) when the contract names them: a maintenance
        // contract is not "over" because the same vendor also billed a repair job elsewhere.
        const cAccts = vc.every((c) => c.account_number) ? new Set(vc.map((c) => c.account_number)) : null;
        const onContract = cAccts ? as.filter((x) => cAccts.has(x.account_number)).reduce((t, x) => t + x.close_cents, 0) : vendorClose;
        const measured = cAccts && onContract > 0 ? onContract : vendorClose;
        const dev = measured - expected;
        if (Math.abs(dev) > Math.max(T.contract_abs, expected * T.contract_pct)) {
          push({ kind: 'FLUCTUATION', vendor_id: vid, account_number: cAccts && onContract > 0 ? [...cAccts].join('/') : as.filter((a) => a.close_cents).map((a) => a.account_number).join('/') || null, amount_cents: measured, expected_cents: expected, basis,
            text: `${vname(vid)} is ${money(measured)}${cAccts && onContract > 0 ? ` in ${[...cAccts].join('/')}` : ''} in ${monthName(M)} against ${basis} (${dev > 0 ? 'over' : 'under'} by ${money(Math.abs(dev))}).`,
            resolution: dev > 0 ? 'Confirm the extra charge (an approved add-on, a rate change, or another month\'s bill); otherwise correct it.' : 'Confirm the credit or partial month; otherwise book or accrue the rest.' });
        }
      }
      // Lines of a contracted vendor still get their coding check below.
    } else if (!contractEnded(vid)) {
      for (const a of as) {
        const p = profile(a);
        if (!p) continue;
        if (p.monthly && vendorClose <= Math.max(0, p.median_cents * T.missing_share) && !replacedBy(vid, a.account_number)) {
          const dx = diagnose(p.median_cents);
          push({ kind: 'MISSING', severity: 'WARNING', vendor_id: vid, account_number: a.account_number, amount_cents: a.close_cents, expected_cents: p.median_cents,
            basis: `billed in ${p.n} of the last ${historyMonths.length} months, median ${money(p.median_cents)}`, refs: dx.refs, resolution: dx.resolution,
            text: `${vname(vid)} ${a.account_number} ${a.account_name || ''} is billed monthly (${p.n} months, median ${money(p.median_cents)}) and nothing is booked in ${monthName(M)}. ${dx.text}`.replace('  ', ' ') });
          break;   // one MISSING per vendor
        }
        if (a.close_cents > 0 && p.recurring && !dupInVendor && !allocInVendor) {
          const dev = a.close_cents - p.median_cents;
          const band = Math.max(T.history_abs, p.median_cents * T.history_pct, T.mad_k * 1.4826 * p.mad_cents);
          if (Math.abs(dev) > band) {
            push({ kind: 'FLUCTUATION', vendor_id: vid, account_number: a.account_number, amount_cents: a.close_cents, expected_cents: p.median_cents,
              basis: `median of ${p.n} prior months`,
              text: `${vname(vid)} ${a.account_number} ${a.account_name || ''} is ${money(a.close_cents)} in ${monthName(M)} against a median of ${money(p.median_cents)} over ${p.n} prior months (${dev > 0 ? 'over' : 'under'} by ${money(Math.abs(dev))}).`.replace('  ', ' '),
              resolution: 'Confirm what changed (usage, a rate change, a one-time job, two bills in one month); correct it if it is a billing or coding error.' });
          }
        }
      }
    }

    // ---- MISCODED: the close-month line's account against the vendor's dominant account at this amount
    // The contract's budgeted account governs only a single-account vendor: a management
    // agreement split across fee, staff and website accounts is checked against its history.
    const closeAccts = as.filter((x) => x.close_cents > 0);
    const contractAcct = vc.length === 1 && vc[0].account_number && closeAccts.length === 1 ? vc[0].account_number : null;
    const hist = as.flatMap((a) => a.entries.map((e) => ({ ...e, account_number: a.account_number, account_name: a.account_name })));
    for (const a of as.filter((x) => x.close_cents > 0)) {
      const x = a.close_cents;
      let expectedAcct = null; let why = null;
      if (contractAcct) { expectedAcct = contractAcct; why = 'the contract\'s account'; }
      else {
        const like = hist.filter((e) => e.cents * T.magnitude_ratio >= x && e.cents <= x * T.magnitude_ratio);
        if (like.length >= T.miscode_min_entries) {
          const votes = {}; for (const e of like) votes[e.account_number] = (votes[e.account_number] || 0) + 1;
          const [top, n] = Object.entries(votes).sort((p, q) => q[1] - p[1] || p[0].localeCompare(q[0]))[0];
          if (n / like.length >= T.miscode_share) { expectedAcct = top; why = `${n} of ${like.length} prior ${vname(vid)} entries of a similar amount`; }
        }
      }
      if (!expectedAcct || expectedAcct === a.account_number) continue;
      const own = hist.filter((e) => e.account_number === a.account_number && e.cents * T.magnitude_ratio >= x && e.cents <= x * T.magnitude_ratio).length;
      if (!contractAcct && own >= 2) continue;   // this account is an established home for this kind of charge
      const en = (hist.find((e) => e.account_number === expectedAcct) || {}).account_name || '';
      push({ kind: 'MISCODED', vendor_id: vid, account_number: a.account_number, amount_cents: x, expected_account: expectedAcct, basis: why,
        refs: a.close_lines.map((l) => l.reference).filter((v, i, s) => s.indexOf(v) === i),
        text: `${vname(vid)} ${money(x)} is coded to ${a.account_number} ${a.account_name || ''} in ${monthName(M)}; ${why} ${contractAcct ? 'is' : 'are coded to'} ${expectedAcct}${en ? ` ${en}` : ''}.`.replace('  ', ' '),
        resolution: `Reclassify to ${expectedAcct} through the reclassification workflow, or record why this charge belongs in ${a.account_number}.` });
    }
  }

  // ---- UNRELEASED_ACCRUAL
  const acc = facts.accruals || {};
  const releases = [...(acc.releases || [])].filter((r) => day(r.posting_date) <= E).sort((a, b) => String(a.posting_date).localeCompare(String(b.posting_date)));
  const used = new Set();
  for (const e of [...(acc.entries || [])].sort((a, b) => String(a.posting_date).localeCompare(String(b.posting_date)) || String(a.reference).localeCompare(String(b.reference)))) {
    if (day(e.posting_date) >= S) continue;   // this month's accruals reverse next month
    const pairRef = e.source_reference && /:accrue$/.test(e.source_reference) ? e.source_reference.replace(/:accrue$/, ':reverse') : null;
    let r = releases.find((x) => !used.has(x.je_id) && (x.reverses_je_id === e.je_id || (pairRef && x.source_reference === pairRef)));
    if (!r) r = releases.find((x) => !used.has(x.je_id) && day(x.posting_date) > day(e.posting_date) && Number(x.amount_cents) === Number(e.amount_cents) && (!e.vendor_id || !x.vendor_id || x.vendor_id === e.vendor_id));
    if (r) { used.add(r.je_id); continue; }
    const billed = e.vendor_id && docs.some((d) => d.vendor_id === e.vendor_id && d.cents === Number(e.amount_cents));
    push({ kind: 'UNRELEASED_ACCRUAL', vendor_id: e.vendor_id || null, vendor: e.vendor_id ? null : (e.memo || '').slice(0, 60), account_number: e.account_number || null, amount_cents: Number(e.amount_cents), refs: [e.reference],
      text: `Accrual ${e.reference} ${money(e.amount_cents)} dated ${day(e.posting_date)}${e.vendor_id ? ` for ${vname(e.vendor_id)}` : e.memo ? ` (${String(e.memo).slice(0, 80)})` : ''} is not reversed through ${E}.${billed ? ` The bill for the same amount is booked in ${monthName(M)}, so the expense is counted twice.` : ''}`,
      resolution: billed ? `Reverse the accrual dated in ${monthName(M)}.` : 'Reverse it when the bill is entered or the payment clears; if the estimate is no longer owed, reverse it now with the reason.' });
  }

  const order = { MISSING: 1, DUPLICATE: 2, ALLOCATION: 3, WRONG_PERIOD: 4, UNRELEASED_ACCRUAL: 5, FLUCTUATION: 6, MISCODED: 7 };
  findings.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'BLOCK' ? -1 : 1) || order[a.kind] - order[b.kind]
    || String(a.vendor || '').localeCompare(String(b.vendor || '')) || String(a.account_number || '').localeCompare(String(b.account_number || '')) || Number(b.amount_cents || 0) - Number(a.amount_cents || 0));
  const un = close.filter((l) => !l.vendor_id);
  return {
    findings,
    reviewed: { lines: close.length - un.length, keys: [...agg.values()].filter((a) => a.close_lines.length || a.months.size).length, cents: close.filter((l) => l.vendor_id).reduce((t, l) => t + Number(l.amount_cents), 0), contracts: contracts.length },
    unattributed: { lines: un.length, cents: un.reduce((t, l) => t + Number(l.amount_cents), 0) },
    history_months: historyMonths, superseded_months: [...new Set(base.filter((l) => l.status === 'superseded').map((l) => ym(l.posting_date)))].sort(),
  };
}

function groupBy(xs, f) { const m = new Map(); for (const x of xs) { const k = f(x); if (!m.has(k)) m.set(k, []); m.get(k).push(x); } return m; }

// The account at the vendor a document's lines carry (gather: the bill's ap_invoices.account_number), when they agree.
function vendorAccountOfLines(ls) {
  const s = [...new Set((ls || []).map((l) => (l.vendor_account == null ? '' : String(l.vendor_account).toUpperCase().replace(/[^A-Z0-9]/g, ''))))];
  return s.length === 1 && s[0] ? s[0] : null;
}

/**
 * PURE. The recorded corrections the books bear out: Map(original entry id -> { correcting_je_id, date }).
 * corrections: journal_entry_corrections rows { original_je_id, corrected_je_id, correcting_je_id }. A conversion
 * original resolves to its live re-post. A correcting entry's links are honoured together only when, on every expense
 * account, the correcting entry's opposite-signed lines are at least what its linked entries carry there; otherwise
 * none of them is (the link names a reversal the books do not show).
 */
function honouredCorrections(corrections, lines, repostOf = new Map()) {
  const out = new Map();
  const live = (l) => counted(l) && l.status !== 'superseded';
  const linesByJe = groupBy((lines || []).filter(live), (l) => l.je_id);
  for (const [cj, links] of groupBy((corrections || []).filter((c) => c && c.correcting_je_id), (c) => c.correcting_je_id)) {
    const cls = linesByJe.get(cj) || [];
    if (!cls.length) continue;
    const targets = [...new Set(links.map((c) => c.original_je_id || c.corrected_je_id).filter(Boolean).map((id) => (repostOf.get(id) && linesByJe.has(repostOf.get(id)) ? repostOf.get(id) : id)))]
      .filter((id) => id !== cj && linesByJe.has(id));
    if (!targets.length) continue;
    const need = {};
    for (const t of targets) for (const l of linesByJe.get(t)) need[l.account_number] = (need[l.account_number] || 0) + Number(l.amount_cents || 0);
    const ok = Object.entries(need).every(([acct, cents]) => {
      if (!cents) return true;
      const opposite = cls.filter((l) => l.account_number === acct && Math.sign(Number(l.amount_cents)) === -Math.sign(cents)).reduce((t, l) => t + Math.abs(Number(l.amount_cents)), 0);
      return opposite >= Math.abs(cents);
    });
    if (!ok) continue;
    for (const t of targets) out.set(t, { correcting_je_id: cj, date: day(cls[0].posting_date) });
  }
  return out;
}
function pathOf(mod) {
  return { ap_invoice: 'AP bill', bank_reconciliation: 'bank draft', manual: 'manual entry', payment_intake: 'payment', recognition: 'recognition', vantaca_import: 'prior system' }[mod] || (mod ? String(mod).replace(/_/g, ' ') : 'entry');
}

// ============================================================================ gather
// Read-only. Every query destructures its error and throws (CLAUDE.md).
const must = (r, what) => { if (r.error) { const e = new Error(`${what}: ${r.error.message}`); e.code = r.error.code; throw e; } return r.data; };

async function gatherRecurringExpenses(supabase, cid, per) {
  const { fetchAll, fetchAllQuery } = require('../db/fetch_all');
  const { vendorSearchTerms } = require('../accounting/gl_classifier');
  const S = day(per.period_start); const E = day(per.period_end); const M = ym(S);
  const from = `${addMonthsYm(M, -LOOKBACK_MONTHS)}-01`;
  const coa = await fetchAll(supabase, 'chart_of_accounts', { select: 'id, account_number, account_name, account_type, is_active', filters: { community_id: cid } });
  const acctById = Object.fromEntries(coa.map((a) => [a.id, a]));
  const expenseIds = coa.filter((a) => a.account_type === 'expense').map((a) => a.id);
  const accruedIds = coa.filter((a) => a.account_type === 'liability' && /accrued/i.test(a.account_name || '')).map((a) => a.id);
  const SEL = 'id, journal_entry_id, account_id, debit_cents, credit_cents, memo, vendor_id, journal_entries!inner(id, community_id, reference, description, posting_date, status, void_reversal_je_id, reverses_je_id, source_module, source_reference)';
  const load = async (ids) => {
    const out = [];
    for (let i = 0; i < ids.length; i += 100) {
      out.push(...await fetchAllQuery(() => supabase.from('journal_entry_lines').select(SEL).in('account_id', ids.slice(i, i + 100))
        .eq('journal_entries.community_id', cid).gte('journal_entries.posting_date', from).lte('journal_entries.posting_date', E)
        .in('journal_entries.status', ['posted', 'voided', 'superseded'])));
    }
    return out.map((l) => { const j = l.journal_entries || {}; const a = acctById[l.account_id] || {};
      return { id: l.id, je_id: l.journal_entry_id || j.id, reference: j.reference, description: j.description || null, posting_date: day(j.posting_date), status: j.status,
        void_reversal_je_id: j.void_reversal_je_id || null, reverses_je_id: j.reverses_je_id || null, source_module: j.source_module || null, source_reference: j.source_reference || null,
        account_number: a.account_number, account_name: a.account_name, amount_cents: Number(l.debit_cents || 0) - Number(l.credit_cents || 0), memo: l.memo || null, vendor_id: l.vendor_id || null }; });
  };
  const [rawLines, accLines] = await Promise.all([load(expenseIds), accruedIds.length ? load(accruedIds) : []]);

  // Bills: posted ones (to attribute their entries) and unbooked ones relevant to the month.
  const invFrom = `${addMonthsYm(M, -LOOKBACK_MONTHS - 2)}-01`;
  const invoices = await fetchAllQuery(() => supabase.from('ap_invoices')
    .select('id, vendor_id, vendor_invoice_number, invoice_date, service_period_start, service_period_end, total_cents, status, posting_journal_entry_id, intake_method, account_number')
    .eq('community_id', cid).neq('status', 'voided').gte('invoice_date', invFrom));
  const jeDate = {};
  const postIds = [...new Set(invoices.map((i) => i.posting_journal_entry_id).filter(Boolean))];
  for (let i = 0; i < postIds.length; i += 100) for (const j of must(await supabase.from('journal_entries').select('id, posting_date, status').in('id', postIds.slice(i, i + 100)), 'journal_entries (bills)')) jeDate[j.id] = j;
  const invByJe = {}; const invById = {};
  for (const i of invoices) { invById[i.id] = i; if (i.posting_journal_entry_id) invByJe[i.posting_journal_entry_id] = i; }

  // Recognition entries carry the vendor of the bill that created the schedule.
  const schedules = await fetchAll(supabase, 'recognition_schedules', { select: 'id, source_journal_entry_id, status', filters: { community_id: cid } });
  const recJe = [...new Set(rawLines.filter((l) => l.source_module === 'recognition').map((l) => l.je_id))];
  const postings = [];
  for (let i = 0; i < recJe.length; i += 100) postings.push(...must(await supabase.from('recognition_postings').select('journal_entry_id, schedule_id').in('journal_entry_id', recJe.slice(i, i + 100)), 'recognition_postings'));
  const srcIds = [...new Set(schedules.map((s) => s.source_journal_entry_id).filter(Boolean))];
  const srcVendor = {};
  for (let i = 0; i < srcIds.length; i += 100) {
    for (const l of must(await supabase.from('journal_entry_lines').select('journal_entry_id, vendor_id').in('journal_entry_id', srcIds.slice(i, i + 100)).not('vendor_id', 'is', null), 'schedule source lines')) (srcVendor[l.journal_entry_id] = srcVendor[l.journal_entry_id] || new Set()).add(l.vendor_id);
  }
  // The conversion's opening entry carries every balance (one AP line with a vendor does not make
  // the insurance or assessment schedules that vendor's): never a source of a schedule's vendor.
  const srcModule = {};
  for (let i = 0; i < srcIds.length; i += 100) for (const j of must(await supabase.from('journal_entries').select('id, source_module').in('id', srcIds.slice(i, i + 100)), 'schedule source entries')) srcModule[j.id] = j.source_module;
  for (const id of srcIds) {
    srcVendor[id] = EXCLUDED_MODULES.has(srcModule[id]) ? null
      : invByJe[id] ? invByJe[id].vendor_id : srcVendor[id] && srcVendor[id].size === 1 ? [...srcVendor[id]][0] : null;   // several vendors on one entry: no guess
  }
  const schedById = Object.fromEntries(schedules.map((s) => [s.id, s]));
  const scheduleVendorByJe = {};
  for (const p of postings) { const s = schedById[p.schedule_id]; if (s && srcVendor[s.source_journal_entry_id]) scheduleVendorByJe[p.journal_entry_id] = srcVendor[s.source_journal_entry_id]; }

  // Deferred bills: a posted cutoff deferral, or a schedule sourced from the bill's entry.
  const defer = await fetchAllQuery(() => supabase.from('journal_entries').select('source_reference, status').eq('community_id', cid).eq('status', 'posted').like('source_reference', 'cutoff:%:defer'));
  const deferredInv = defer.map((j) => invoiceOfRef(j.source_reference)).filter(Boolean);
  const deferredJe = schedules.filter((s) => s.source_journal_entry_id && ['active', 'fully_recognized', 'draft'].includes(s.status)).map((s) => s.source_journal_entry_id);

  // Contracts (structured terms), with the account each is budgeted to.
  const contracts = must(await supabase.from('vendor_contracts')
    .select('id, vendor_id, vendor_name_raw, status, effective_date, end_date, auto_renews, periodic_amount, periodic_frequency, rate_schedule, escalator_kind, escalator_pct, escalator_start_year, one_time_fees, unit_pricing, forecast_account_id')
    .eq('community_id', cid).limit(1000), 'vendor_contracts')
    .map((c) => ({ ...c, forecast_account_number: c.forecast_account_id && acctById[c.forecast_account_id] ? acctById[c.forecast_account_id].account_number : null }));

  // Vendors this community actually uses (bounded set for memo matching).
  const vids = [...new Set([...rawLines, ...accLines].map((l) => l.vendor_id).concat(invoices.map((i) => i.vendor_id), contracts.map((c) => c.vendor_id)).filter(Boolean))];
  const vendors = {};
  for (let i = 0; i < vids.length; i += 100) for (const v of must(await supabase.from('vendors').select('id, name').in('id', vids.slice(i, i + 100)), 'vendors')) vendors[v.id] = v.name;

  const ctx = { vendors, invoices_by_je: invByJe, invoices: invById, schedule_vendor_by_je: scheduleVendorByJe };
  // A conversion re-post (CONV-<batch>-REPOST-<ref>, source_reference = the original entry) is the live copy of its
  // original, so it carries the original's bill (LOPF: July's website bill re-posted 8/1 is bill #10980, not a second
  // copy of August's #11054).
  const repostOrig = (l) => (CONV_REPOST.test(String(l.reference || '')) && UUID_RE.test(String(l.source_reference || '')) ? l.source_reference : null);
  const lines = attributeVendors(rawLines, ctx, vendorSearchTerms).map((l) => {
    const inv = (l.ap_invoice_id && invById[l.ap_invoice_id]) || invByJe[l.je_id] || (repostOrig(l) && invByJe[repostOrig(l)]) || null;
    return inv ? { ...l, ap_invoice_id: inv.id, invoice_number: inv.vendor_invoice_number || null, service_period_start: inv.service_period_start || null, service_period_end: inv.service_period_end || null, intake_method: inv.intake_method || null } : l;
  });
  // The account at the vendor each line is for (ap_invoices.account_number): the bill's own entry, a convenience fee
  // (source_reference convfee:<bill>), or a conversion re-post of either (source_reference = the original entry).
  const srcRefOfJe = {}; for (const l of rawLines) srcRefOfJe[l.je_id] = l.source_reference;
  const billOf = (je, ref) => invByJe[je] || (/^convfee:([0-9a-f-]{36})$/i.test(String(ref || '')) ? invById[String(ref).slice(8).toLowerCase()] : null) || null;
  for (const l of lines) {
    const orig = repostOrig(l);
    const inv = billOf(l.je_id, l.source_reference) || (orig ? billOf(orig, srcRefOfJe[orig]) : null);
    l.vendor_account = inv && inv.account_number ? String(inv.account_number) : null;
  }
  // Recorded corrections (journal_entry_corrections): the analyzer honours each only where the lines bear it out.
  const corrections = await fetchAll(supabase, 'journal_entry_corrections', { select: 'id, original_je_id, corrected_je_id, correcting_je_id, replacement_je_id, kind', filters: { community_id: cid } });
  const acc = attributeVendors(accLines.filter((l) => !EXCLUDED_MODULES.has(l.source_module) && (l.status === 'posted' || (l.status === 'voided' && l.void_reversal_je_id))), ctx, vendorSearchTerms);
  const expenseJe = new Set(rawLines.map((l) => l.je_id));
  const byJe = groupBy(acc.filter((l) => expenseJe.has(l.je_id) || l.reverses_je_id || /:reverse$/.test(String(l.source_reference || ''))), (l) => l.je_id);
  const entries = []; const releases = [];
  for (const [, ls] of byJe) {
    const net = ls.reduce((t, l) => t + l.amount_cents, 0);   // debit-positive on a liability
    const l0 = ls[0];
    const row = { je_id: l0.je_id, reference: l0.reference, posting_date: l0.posting_date, amount_cents: Math.abs(net), source_reference: l0.source_reference, reverses_je_id: l0.reverses_je_id, memo: l0.memo || l0.description, vendor_id: l0.vendor_id || null, account_number: l0.account_number };
    if (net < 0) entries.push(row); else if (net > 0) releases.push(row);
  }

  // Bank drafts in the month (money out), attributed to vendors by their description.
  const drafts = await fetchAllQuery(() => supabase.from('bank_statement_transactions')
    .select('id, posting_date, amount_cents, description, bank_statement_imports!inner(community_id)')
    .eq('bank_statement_imports.community_id', cid).gte('posting_date', S).lte('posting_date', E).lt('amount_cents', 0));
  const bankDrafts = attributeVendors(drafts.map((d) => ({ id: d.id, je_id: `bank:${d.id}`, posting_date: day(d.posting_date), amount_cents: Number(d.amount_cents), memo: d.description, account_number: null })), { vendors }, vendorSearchTerms)
    .map((d) => ({ id: d.id, posting_date: d.posting_date, amount_cents: d.amount_cents, description: d.memo, vendor_id: d.vendor_id || null }));

  const openInvoices = invoices.filter((i) => (i.service_period_end ? day(i.service_period_end) >= S : day(i.invoice_date) >= S) && day(i.service_period_start || i.invoice_date) <= E)
    .map((i) => ({ id: i.id, vendor_id: i.vendor_id, invoice_number: i.vendor_invoice_number, invoice_date: day(i.invoice_date), service_period_start: day(i.service_period_start), service_period_end: day(i.service_period_end),
      total_cents: Number(i.total_cents || 0), status: i.status, posting_date: i.posting_journal_entry_id && jeDate[i.posting_journal_entry_id] && jeDate[i.posting_journal_entry_id].status === 'posted' ? day(jeDate[i.posting_journal_entry_id].posting_date) : null }));

  // Bedrock's own fees before their commencement date (lib/billing/fee_commencement): never expected or accrued.
  const FC = require('../billing/fee_commencement');
  const feeGate = FC.feesForPeriod(await FC.forCommunity(supabase, cid), S, E);
  const fees_not_commenced_vendor_ids = feeGate.allowed ? [] : Object.entries(vendors).filter(([, n]) => /^bedrock association management/i.test(String(n || ''))).map(([id]) => id);
  return { fees_not_commenced_vendor_ids, fee_commencement_reason: feeGate.allowed ? null : feeGate.reason, period_start: S, period_end: E, lines, vendors, contracts, open_invoices: openInvoices, bank_drafts: bankDrafts,
    accruals: { entries, releases }, deferred_invoice_ids: deferredInv, deferred_je_ids: deferredJe, corrections };
}

module.exports = { honouredCorrections, canonicalVendorMap, analyzeRecurringExpenses, gatherRecurringExpenses, attributeVendors, memoServicePeriod, servicePeriodOf, contractExpectation, LOOKBACK_MONTHS, MIN_HISTORY_MONTHS, THRESHOLDS: T };
