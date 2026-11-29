// ============================================================================
// lib/accounting/expense_subledgers.js  (Ed 2026-11-29: accrued and prepaid expense subsidiary ledgers)
// ----------------------------------------------------------------------------
// The ONE implementation of the accrued-expense and prepaid-expense subsidiary ledgers on the
// control-account architecture (migration 609), used by Kat's integrity monitor, the close controls,
// the balance-sheet drill-down and the history-link preparation. Nothing here posts.
//
//   ACCRUED EXPENSES  each accrual item (accrued_expense_items): vendor, expense account, fund, service
//     period, original amount and basis; its applications (invoice, direct payment, adjustment, reversal),
//     open balance and aging are its gl_subledger_details. Stale: open longer than its stale_after_days
//     past the service period, or still open after an invoice for the same vendor and service period was
//     booked (the obligation was settled but the accrual was not cleared).
//   PREPAID EXPENSES  each recognition schedule (schedule_type prepaid_expense) is the item: the original
//     expenditure and its document, coverage period, monthly recognition, unamortized balance.
//   INVARIANT  at every date, by account and fund: GL balance == the sum of the subsidiary detail of the
//     lines dated on or before it; and every line carries its detail. A line that cannot be supported is
//     an exception, named by entry, never balanced away.
//   EXACT HISTORY LINKS  for lines posted before an account was registered, the item or schedule a line
//     belongs to is proposed only from exact evidence (a recognition posting's own entry, a schedule's
//     source entry, a cutoff accrual / its reversal and their invoice, a conversion opening balance equal to
//     its schedules, the void of a linked entry). Everything else is listed for Kat to resolve with evidence.
// ============================================================================
const { fetchAllQuery } = require('../db/fetch_all');

const day = (d) => String(d || '').slice(0, 10);
const money = (c) => { const n = Number(c || 0) / 100; const s = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); return n < 0 ? `($${s})` : `$${s}`; };
const counts = (je) => !!je && (je.status === 'posted' || (je.status === 'voided' && !!je.void_reversal_je_id));
const daysBetween = (a, b) => Math.round((Date.parse(`${day(b)}T00:00:00Z`) - Date.parse(`${day(a)}T00:00:00Z`)) / 86400000);
async function must(q, what) { const { data, error } = await q; if (error) throw Object.assign(new Error(`${what}: ${error.message}`), { code: error.code }); return data; }

const ACCRUED_NUMBERS = ['2100', '2110', '2120', '2190', '20200'];
const PREPAID_NUMBERS = ['1400', '1410', '1420', '1430', '1450', '1490'];
// "Accrued Expenses" / "Accrued Liabilities - Expenses"; never a pass-through liability (2300 holds homeowner fees owed to
// the manager, e.g. NSF and certified-letter fees) and never a homeowner account (an association's prepaid assessments).
const ACCRUED_NAME = /\baccrued\s+(?:operating\s+)?expenses?\b/i;
const NOT_EXPENSE_SUBLEDGER = /pass.?through|due to|held for|assessment|homeowner|owner|deposit|payroll tax|sales tax|interest payable/i;
const PREPAID_NAME = /\bprepaid\b/i;
const HOMEOWNER_AP = ['receivable', 'prepaid', 'former_receivable', 'former_payable', 'payable'];

/** PURE. The accrued (liability) and prepaid (asset) expense accounts: registered ones, then the chart's.
 *  roleAccounts: account ids that carry a homeowner / AP role (community_account_roles), never expense subledgers. */
function candidateAccounts(coa, registryByAccount = {}, roleAccounts = new Set()) {
  const out = [];
  for (const a of coa || []) {
    if (a.is_summary) continue;
    const reg = registryByAccount[a.id];
    if (reg && HOMEOWNER_AP.includes(reg)) continue;                         // homeowner / AP control accounts are not expense subledgers
    if (!reg && roleAccounts.has(a.id)) continue;
    const name = String(a.account_name || '');
    const num = String(a.account_number);
    if (reg === 'accrued_expense' || (a.account_type === 'liability' && (ACCRUED_NUMBERS.includes(num) || ACCRUED_NAME.test(name)) && !NOT_EXPENSE_SUBLEDGER.test(name))) {
      out.push({ ...a, position: 'accrued_expense', registered: reg === 'accrued_expense' });
    } else if (reg === 'prepaid_expense' || (a.account_type === 'asset' && (PREPAID_NUMBERS.includes(num) || PREPAID_NAME.test(name)) && !NOT_EXPENSE_SUBLEDGER.test(name))) {
      out.push({ ...a, position: 'prepaid_expense', registered: reg === 'prepaid_expense' });
    }
  }
  return out;
}

async function loadFacts(supabase, communityId) {
  const coa = await fetchAllQuery(() => supabase.from('chart_of_accounts').select('id, account_number, account_name, account_type, fund_id, is_summary, is_active').eq('community_id', communityId));
  let reg = [];
  { const { data, error } = await supabase.from('gl_control_accounts').select('account_id, position, subledger').eq('community_id', communityId); if (!error) reg = data || []; }
  const registryByAccount = Object.fromEntries(reg.map((r) => [r.account_id, r.position]));
  const roles = await must(supabase.from('community_account_roles').select('account_id, role').eq('community_id', communityId), 'account roles');
  const roleAccounts = new Set(roles.filter((r) => /homeowner|prepaid_assessment|receivable|payable|undeposited|unidentified/.test(r.role)).map((r) => r.account_id));
  const accounts = candidateAccounts(coa, registryByAccount, roleAccounts);
  const ids = accounts.map((a) => a.id);
  const lines = [];
  for (let i = 0; i < ids.length; i += 50) {
    const rows = await fetchAllQuery(() => supabase.from('journal_entry_lines').select('id, journal_entry_id, line_number, account_id, fund_id, debit_cents, credit_cents, memo, vendor_id, journal_entries!inner(id, community_id, reference, posting_date, status, void_reversal_je_id, reverses_je_id, source_module, source_reference, description)')
      .in('account_id', ids.slice(i, i + 50)).eq('journal_entries.community_id', communityId));
    for (const l of rows) if (counts(l.journal_entries)) lines.push({ id: l.id, journal_entry_id: l.journal_entry_id, line_number: l.line_number, account_id: l.account_id, fund_id: l.fund_id, memo: l.memo, vendor_id: l.vendor_id,
      net: Number(l.debit_cents || 0) - Number(l.credit_cents || 0), je: l.journal_entries, posting_date: day(l.journal_entries.posting_date) });
  }
  // the other lines of those entries (expense side of an accrual, for exact links)
  const jeIds = [...new Set(lines.map((l) => l.journal_entry_id))];
  const siblings = [];
  for (let i = 0; i < jeIds.length; i += 100) {
    siblings.push(...await fetchAllQuery(() => supabase.from('journal_entry_lines').select('id, journal_entry_id, account_id, debit_cents, credit_cents').in('journal_entry_id', jeIds.slice(i, i + 100))));
  }
  let details = [];
  { const { data, error } = await supabase.from('gl_subledger_details').select('id, journal_entry_id, journal_entry_line_id, account_id, position, kind, amount_cents, accrued_expense_item_id, recognition_schedule_id, ap_invoice_id, evidence, created_at').eq('community_id', communityId).in('position', ['accrued_expense', 'prepaid_expense']).limit(50000);
    if (!error) details = data || []; }   // before migration 609: no detail of these positions yet
  let items = [];
  { const { data, error } = await supabase.from('accrued_expense_items').select('*').eq('community_id', communityId).limit(20000); if (!error) items = data || []; }
  const schedules = await fetchAllQuery(() => supabase.from('recognition_schedules').select('id, description, status, schedule_type, recognize_amount_cents, balance_account_id, recognition_account_id, fund_id, start_month, term_months, period_start, period_end, source_type, source_id, source_journal_entry_id, source_document_id, approved_by, approved_at').eq('community_id', communityId).eq('schedule_type', 'prepaid_expense'));
  const sIds = schedules.map((s) => s.id);
  const postings = [];
  for (let i = 0; i < sIds.length; i += 100) postings.push(...await fetchAllQuery(() => supabase.from('recognition_postings').select('id, schedule_id, period_month, journal_entry_id, amount_cents, kind, reversed_by_posting_id, source_reference').in('schedule_id', sIds.slice(i, i + 100))));
  const periods = [];
  for (let i = 0; i < sIds.length; i += 100) periods.push(...await fetchAllQuery(() => supabase.from('recognition_schedule_periods').select('schedule_id, period_month, scheduled_cents').in('schedule_id', sIds.slice(i, i + 100))));
  // invoices named by cutoff accruals, and the AP invoices of the vendors with accruals (stale detection)
  const invIds = [...new Set(lines.map((l) => (/^cutoff:([0-9a-f-]{36}):/.exec(String(l.je.source_reference || '')) || [])[1]).filter(Boolean))];
  const invoices = [];
  for (let i = 0; i < invIds.length; i += 100) invoices.push(...await must(supabase.from('ap_invoices').select('id, vendor_id, vendor_invoice_number, invoice_date, service_period_start, service_period_end, total_cents, status, posting_journal_entry_id, source_document_id').in('id', invIds.slice(i, i + 100)), 'cutoff invoices'));
  const vendorIds = [...new Set(items.map((x) => x.vendor_id))];
  const vendorBills = vendorIds.length ? await fetchAllQuery(() => supabase.from('ap_invoices').select('id, vendor_id, vendor_invoice_number, invoice_date, service_period_start, service_period_end, total_cents, status, voided_at, posting_journal_entry_id').eq('community_id', communityId).in('vendor_id', vendorIds)) : [];
  // each bill's posting entry and its void reversal, so "booked" is judged as of the date asked (not today)
  const billJeIds = [...new Set(vendorBills.map((b) => b.posting_journal_entry_id).filter(Boolean))];
  const billJes = {};
  for (let i = 0; i < billJeIds.length; i += 100) for (const j of await must(supabase.from('journal_entries').select('id, posting_date, status, void_reversal_je_id').in('id', billJeIds.slice(i, i + 100)), 'bill entries')) billJes[j.id] = j;
  const revIds = [...new Set(Object.values(billJes).map((j) => j.void_reversal_je_id).filter(Boolean))];
  const revs = {};
  for (let i = 0; i < revIds.length; i += 100) for (const j of await must(supabase.from('journal_entries').select('id, posting_date').in('id', revIds.slice(i, i + 100)), 'bill void reversals')) revs[j.id] = j;
  for (const b of vendorBills) { const je = billJes[b.posting_journal_entry_id]; b.journal_entries = je ? { ...je, void_reversal: je.void_reversal_je_id ? revs[je.void_reversal_je_id] || null : null } : null; }
  const vids = [...new Set([...items.map((x) => x.vendor_id), ...invoices.map((x) => x.vendor_id)].filter(Boolean))];
  const vendors = vids.length ? await must(supabase.from('vendors').select('id, name').in('id', vids), 'vendors') : [];
  const funds = await fetchAllQuery(() => supabase.from('account_funds').select('id, fund_code').eq('community_id', communityId));
  return { community_id: communityId, coa, accounts, registryByAccount, lines, siblings, details, items, schedules, postings, periods, invoices, vendorBills, vendors, funds };
}

/** PURE. Exact history links for the unsupported lines, and the exceptions that remain. */
function historyLinkPlan(F) {
  const acctById = Object.fromEntries(F.coa.map((a) => [a.id, a]));
  const cand = Object.fromEntries(F.accounts.map((a) => [a.id, a]));
  const detByLine = {}; for (const d of F.details) detByLine[d.journal_entry_line_id] = (detByLine[d.journal_entry_line_id] || 0) + Number(d.amount_cents);
  const open = F.lines.filter((l) => cand[l.account_id] && l.net - (detByLine[l.id] || 0) !== 0);
  const linesByJe = {}; for (const l of F.lines) (linesByJe[l.journal_entry_id] = linesByJe[l.journal_entry_id] || []).push(l);
  const sibByJe = {}; for (const s of F.siblings) (sibByJe[s.journal_entry_id] = sibByJe[s.journal_entry_id] || []).push(s);
  const postingsByJe = {}; for (const p of F.postings) (postingsByJe[p.journal_entry_id] = postingsByJe[p.journal_entry_id] || []).push(p);
  const schedById = Object.fromEntries(F.schedules.map((s) => [s.id, s]));
  const invById = Object.fromEntries(F.invoices.map((i) => [i.id, i]));
  const links = []; const exceptions = []; const linkedLine = {};   // line id -> [{ position, item_key | schedule_id, amount }]
  const push = (l, link) => { links.push({ journal_entry_line_id: l.id, journal_entry_id: l.journal_entry_id, reference: l.je.reference, posting_date: l.posting_date, account_id: l.account_id, ...link }); (linkedLine[l.id] = linkedLine[l.id] || []).push(link); };
  const accrualKeys = {};   // invoice id -> [{ key, expense_account_id, cents }]
  const sorted = [...open].sort((a, b) => a.posting_date.localeCompare(b.posting_date) || String(a.je.reference).localeCompare(String(b.je.reference)));
  for (const l of sorted) {
    const a = cand[l.account_id]; const je = l.je; const src = String(je.source_reference || '');
    const left = l.net - (detByLine[l.id] || 0);
    if (left !== l.net) { exceptions.push({ ...exc(l, a, left), why: 'the line is partly supported; resolve the remainder with evidence' }); continue; }
    if (a.position === 'prepaid_expense') {
      const ps = (postingsByJe[l.journal_entry_id] || []).filter((p) => schedById[p.schedule_id] && schedById[p.schedule_id].balance_account_id === l.account_id && l.net === -Number(p.amount_cents));
      if (ps.length === 1) { push(l, { position: 'prepaid_expense', kind: ps[0].kind === 'reversal' ? 'reversal' : 'prepaid_recognition', recognition_schedule_id: ps[0].schedule_id, amount_cents: l.net, evidence: { basis: `the entry is recognition posting ${ps[0].id} of the schedule (${ps[0].period_month ? day(ps[0].period_month).slice(0, 7) : ''})`, recognition_posting_id: ps[0].id } }); continue; }
      const src1 = F.schedules.filter((s) => s.source_journal_entry_id === l.journal_entry_id && s.balance_account_id === l.account_id && s.status !== 'cancelled' && Number(s.recognize_amount_cents) === l.net);
      if (src1.length === 1) { push(l, { position: 'prepaid_expense', kind: 'prepaid_expenditure', recognition_schedule_id: src1[0].id, amount_cents: l.net, evidence: { basis: 'the entry is the schedule\'s source expenditure (recognition_schedules.source_journal_entry_id), equal to its total' } }); continue; }
      const m = /^cutoff:([0-9a-f-]{36}):defer$/.exec(src);
      if (m && l.net > 0) {
        const s = F.schedules.filter((x) => x.source_type === 'ap_invoice' && x.source_id === m[1] && x.balance_account_id === l.account_id && x.status !== 'cancelled' && Number(x.recognize_amount_cents) === l.net);
        if (s.length === 1) { push(l, { position: 'prepaid_expense', kind: 'prepaid_expenditure', recognition_schedule_id: s[0].id, amount_cents: l.net, evidence: { basis: `the cutoff deferral of invoice ${m[1]} and the schedule for that invoice, equal amounts` } }); continue; }
      }
      if (je.source_module === 'opening_entry' && l.net > 0) {
        const conv = F.schedules.filter((x) => x.source_type === 'conversion_balance' && x.balance_account_id === l.account_id && x.status !== 'cancelled');
        const tot = conv.reduce((t, x) => t + Number(x.recognize_amount_cents), 0);
        if (conv.length && tot === l.net) { for (const s of conv) push(l, { position: 'prepaid_expense', kind: 'prepaid_expenditure', recognition_schedule_id: s.id, amount_cents: Number(s.recognize_amount_cents), evidence: { basis: 'the conversion opening balance equals the conversion schedules of this account', schedules: conv.length } }); continue; }
      }
      // the void of an entry whose line here is linked to one schedule
      if (je.reverses_je_id) {
        const orig = (linesByJe[je.reverses_je_id] || []).find((o) => o.account_id === l.account_id && o.net === -l.net);
        const ol = orig && linkedLine[orig.id];
        if (ol && ol.length === 1 && ol[0].recognition_schedule_id) { push(l, { position: 'prepaid_expense', kind: 'reversal', recognition_schedule_id: ol[0].recognition_schedule_id, amount_cents: l.net, evidence: { basis: `reverses ${orig.je.reference}, linked to the same schedule` } }); continue; }
        const od = orig && F.details.filter((d) => d.journal_entry_line_id === orig.id && d.recognition_schedule_id);
        if (od && od.length === 1 && Number(od[0].amount_cents) === -l.net) { push(l, { position: 'prepaid_expense', kind: 'reversal', recognition_schedule_id: od[0].recognition_schedule_id, amount_cents: l.net, evidence: { basis: `reverses ${orig.je.reference}` } }); continue; }
      }
      exceptions.push({ ...exc(l, a, left), why: 'no recognition schedule supports this prepaid amount exactly; record the schedule (original expenditure, coverage) or correct the entry' });
      continue;
    }
    // accrued expenses
    const acc = /^cutoff:([0-9a-f-]{36}):accrue$/.exec(src); const rev = /^cutoff:([0-9a-f-]{36}):reverse$/.exec(src);
    if (acc && l.net < 0) {
      const inv = invById[acc[1]];
      const exp = (sibByJe[l.journal_entry_id] || []).filter((s) => (acctById[s.account_id] || {}).account_type === 'expense').map((s) => ({ expense_account_id: s.account_id, cents: Number(s.debit_cents || 0) - Number(s.credit_cents || 0) })).filter((x) => x.cents > 0);
      const accLines = (linesByJe[l.journal_entry_id] || []).filter((x) => x.account_id === l.account_id);
      const totalExp = exp.reduce((t, x) => t + x.cents, 0); const totalAcc = -accLines.reduce((t, x) => t + x.net, 0);
      if (inv && inv.vendor_id && exp.length && totalExp === totalAcc && accLines.length === 1) {
        const ps = inv.service_period_start || `${l.posting_date.slice(0, 7)}-01`; const pe = inv.service_period_end || l.posting_date;
        accrualKeys[inv.id] = [];
        exp.forEach((x, i) => {
          const key = `cutoff:${inv.id}:${i}`;
          accrualKeys[inv.id].push({ key, expense_account_id: x.expense_account_id, cents: x.cents });
          push(l, { position: 'accrued_expense', kind: 'accrual', amount_cents: -x.cents, new_item: { key, vendor_id: inv.vendor_id, expense_account_id: x.expense_account_id, fund_id: l.fund_id || null,
            service_period_start: ps, service_period_end: pe < ps ? ps : pe, source_type: 'cutoff_run', source_reference: src,
            basis: { method: 'invoice', invoice_id: inv.id, invoice_number: inv.vendor_invoice_number || null, note: inv.service_period_start ? 'the late bill names its service period' : 'the bill has no service period; the accrual month is used' } },
            evidence: { basis: `cutoff accrual ${je.reference} of invoice ${inv.vendor_invoice_number || inv.id}` } });
        });
        continue;
      }
    }
    if (rev && l.net > 0 && accrualKeys[rev[1]]) {
      const keys = accrualKeys[rev[1]];
      const credits = (sibByJe[l.journal_entry_id] || []).filter((s) => (acctById[s.account_id] || {}).account_type === 'expense').map((s) => ({ expense_account_id: s.account_id, cents: Number(s.credit_cents || 0) - Number(s.debit_cents || 0) })).filter((x) => x.cents > 0);
      const ok = keys.every((k) => credits.some((c) => c.expense_account_id === k.expense_account_id && c.cents === k.cents)) && keys.reduce((t, k) => t + k.cents, 0) === l.net;
      if (ok) { for (const k of keys) push(l, { position: 'accrued_expense', kind: 'accrual_invoice', item_key: k.key, ap_invoice_id: rev[1], amount_cents: k.cents, evidence: { basis: `reversal of the cutoff accrual when the bill was booked (${je.reference})` } }); continue; }
    }
    exceptions.push({ ...exc(l, a, left), why: l.net < 0 ? 'no accrual item supports this accrued amount exactly (vendor, expense account, service period and basis); record its basis or correct the entry'
      : 'no accrual item this clears is identified exactly; name the accrual it clears or correct the entry' });
  }
  function exc(l, a, left) { return { journal_entry_line_id: l.id, reference: l.je.reference, posting_date: l.posting_date, account_number: a.account_number, position: a.position, amount_cents: left, source_module: l.je.source_module, description: String(l.je.description || l.memo || '').slice(0, 160) }; }
  return { links, exceptions };
}

/** PURE: was this bill booked in AP on date d (its posting dated on or before d, and not voided on or before d)? */
function billBookedAt(b, d) {
  if (!b || !b.posting_journal_entry_id) return false;
  const je = b.journal_entries;
  if (!je) return false;   // the posting entry was not read: never count it as booked
  if (day(je.posting_date) > d) return false;
  if (b.status === 'voided' || je.status === 'voided') {
    const vd = (je.void_reversal && day(je.void_reversal.posting_date)) || day(b.voided_at);
    if (!vd || vd <= d) return false;
  }
  return true;
}

/** PURE. The subsidiary ledgers at a date: by account and fund, GL vs detail (recorded + planned), and the items. */
function invariant(F, asOf, { plan = null } = {}) {
  const d = day(asOf);
  const lineById = Object.fromEntries(F.lines.map((l) => [l.id, l]));
  const acctById = Object.fromEntries(F.accounts.map((a) => [a.id, a]));
  const fundCode = Object.fromEntries((F.funds || []).map((f) => [f.id, f.fund_code]));
  const fundOf = (l) => fundCode[l.fund_id || (acctById[l.account_id] || {}).fund_id] || '—';
  const det = [...F.details, ...((plan && plan.links) || []).map((k) => ({ ...k, planned: true }))];
  const rows = {};
  const key = (l) => `${l.account_id}|${fundOf(l)}`;
  const row = (l) => (rows[key(l)] = rows[key(l)] || { account_id: l.account_id, account_number: (acctById[l.account_id] || {}).account_number, account_name: (acctById[l.account_id] || {}).account_name, position: (acctById[l.account_id] || {}).position, registered: !!(acctById[l.account_id] || {}).registered, fund_code: fundOf(l), gl_cents: 0, subledger_cents: 0, unsupported_cents: 0, unsupported_lines: 0 });
  const supByLine = {};
  for (const x of det) supByLine[x.journal_entry_line_id] = (supByLine[x.journal_entry_line_id] || 0) + Number(x.amount_cents);
  for (const l of F.lines) {
    if (l.posting_date > d || !acctById[l.account_id]) continue;
    const r = row(l); r.gl_cents += l.net; r.subledger_cents += (supByLine[l.id] || 0);
    const left = l.net - (supByLine[l.id] || 0);
    if (left) { r.unsupported_cents += left; r.unsupported_lines += 1; }
  }
  const byAccountFund = Object.values(rows).map((r) => ({ ...r, difference_cents: r.gl_cents - r.subledger_cents, ties: r.gl_cents === r.subledger_cents }))
    .sort((a, b) => String(a.account_number).localeCompare(String(b.account_number)) || String(a.fund_code).localeCompare(String(b.fund_code)));
  // items (accrual) and schedules (prepaid) at d
  const itemBal = {}; const itemApps = {};
  const keyItem = {};   // planned new items keyed by their key
  for (const x of det) {
    const l = lineById[x.journal_entry_line_id]; if (!l || l.posting_date > d) continue;
    const id = x.accrued_expense_item_id || (x.new_item && `new:${x.new_item.key}`) || (x.item_key && `new:${x.item_key}`);
    if (id) { itemBal[id] = (itemBal[id] || 0) + Number(x.amount_cents); (itemApps[id] = itemApps[id] || []).push({ kind: x.kind, amount_cents: Number(x.amount_cents), reference: l.je.reference, posting_date: l.posting_date, ap_invoice_id: x.ap_invoice_id || null, planned: !!x.planned }); if (x.new_item) keyItem[id] = x.new_item; }
  }
  const vendorName = Object.fromEntries((F.vendors || []).map((v) => [v.id, v.name]));
  const items = [...F.items.map((i) => ({ ...i, planned: false })), ...Object.entries(keyItem).map(([id, n]) => ({ id, ...n, original_amount_cents: -(itemApps[id] || []).filter((a) => a.kind === 'accrual').reduce((t, a) => t + a.amount_cents, 0), planned: true, account_id: (plan.links.find((k) => k.new_item && `new:${k.new_item.key}` === id) || {}).account_id }))]
    .filter((i) => (itemApps[i.id] || []).length)   // an item exists at d when a line dated on or before d carries it
    .map((i) => {
      const open = -(itemBal[i.id] || 0);
      // settled AS OF d: the vendor's bill for the period was booked on or before d and not voided by d
      const settled = open > 0 && (F.vendorBills || []).some((b) => b.vendor_id === i.vendor_id && billBookedAt(b, d) && b.service_period_start && day(b.service_period_start) <= day(i.service_period_end) && day(b.service_period_end || b.service_period_start) >= day(i.service_period_start)
        && !(itemApps[i.id] || []).some((a) => a.ap_invoice_id === b.id));
      const age = daysBetween(i.service_period_end, d);
      const stale = open > 0 && (age > Number(i.stale_after_days || 60) || settled);
      return { id: i.id, planned: i.planned, account_id: i.account_id, vendor_id: i.vendor_id, vendor: vendorName[i.vendor_id] || null, expense_account_id: i.expense_account_id, fund_id: i.fund_id || null, service_period_start: day(i.service_period_start), service_period_end: day(i.service_period_end),
        original_cents: Number(i.original_amount_cents || 0), open_cents: open, applications: itemApps[i.id] || [], basis: i.basis, age_days: age,
        stale, stale_reason: !stale ? null : settled ? 'an invoice for the same vendor and service period is booked but the accrual was not cleared against it' : `open ${age} days after the service period (limit ${i.stale_after_days || 60})` };
    });
  const schedBal = {}; const schedApps = {};
  for (const x of det) {
    const l = lineById[x.journal_entry_line_id]; if (!l || l.posting_date > d || !x.recognition_schedule_id) continue;
    schedBal[x.recognition_schedule_id] = (schedBal[x.recognition_schedule_id] || 0) + Number(x.amount_cents);
    (schedApps[x.recognition_schedule_id] = schedApps[x.recognition_schedule_id] || []).push({ kind: x.kind, amount_cents: Number(x.amount_cents), reference: l.je.reference, posting_date: l.posting_date, planned: !!x.planned });
  }
  // the schedule's lines after d (a one-month cutoff deferral is released by its reversal the next month)
  const schedLater = {};
  for (const x of det) {
    const l = lineById[x.journal_entry_line_id]; if (!l || l.posting_date <= d || !x.recognition_schedule_id) continue;
    (schedLater[x.recognition_schedule_id] = schedLater[x.recognition_schedule_id] || []).push({ kind: x.kind, amount_cents: Number(x.amount_cents), reference: l.je.reference, posting_date: l.posting_date });
  }
  // A draft holding a balance at d that its own later linked release fully reverses (kind reversal / recognition,
  // lifetime balance zero) is a fully-reversed deferral: already recognized, nothing to approve.
  const releasedBy = (id) => { const later = schedLater[id] || []; const life = (schedBal[id] || 0) + later.reduce((t, x) => t + x.amount_cents, 0);
    return (schedBal[id] || 0) > 0 && life === 0 && later.length && later.every((x) => ['reversal', 'prepaid_recognition'].includes(x.kind)) ? later : null; };
  const recognized = {}; for (const p of F.postings) if (day(p.period_month) <= d) recognized[p.schedule_id] = (recognized[p.schedule_id] || 0) + Number(p.amount_cents);
  const monthly = {}; for (const p of F.periods) (monthly[p.schedule_id] = monthly[p.schedule_id] || []).push({ month: day(p.period_month).slice(0, 7), scheduled_cents: Number(p.scheduled_cents) });
  const schedules = F.schedules.filter((s) => schedApps[s.id] || (s.status !== 'cancelled' && acctById[s.balance_account_id])).map((s) => ({
    id: s.id, description: s.description, status: s.status, account_id: s.balance_account_id, total_cents: Number(s.recognize_amount_cents), coverage: { start: s.period_start || s.start_month, end: s.period_end || null, months: s.term_months },
    recognized_cents: recognized[s.id] || 0, unamortized_cents: schedBal[s.id] || 0, postings: schedApps[s.id] || [], monthly: (monthly[s.id] || []).sort((a, b) => a.month.localeCompare(b.month)),
    source: { type: s.source_type, id: s.source_id, journal_entry_id: s.source_journal_entry_id, document_id: s.source_document_id }, approved: !!s.approved_by,
    released_by: releasedBy(s.id),
    flags: [s.status === 'draft' && (schedBal[s.id] || 0) && !releasedBy(s.id) ? 'draft schedule holds a balance (approve it)' : null, (schedBal[s.id] || 0) < 0 ? 'negative unamortized balance' : null].filter(Boolean),
  }));
  const unsupported = F.lines.filter((l) => l.posting_date <= d && acctById[l.account_id] && l.net - (supByLine[l.id] || 0) !== 0)
    .map((l) => ({ journal_entry_line_id: l.id, reference: l.je.reference, posting_date: l.posting_date, account_number: acctById[l.account_id].account_number, unsupported_cents: l.net - (supByLine[l.id] || 0) }));
  const accrued = byAccountFund.filter((r) => r.position === 'accrued_expense'); const prepaid = byAccountFund.filter((r) => r.position === 'prepaid_expense');
  const sum = (rs, k) => rs.reduce((t, r) => t + r[k], 0);
  return {
    community_id: F.community_id, as_of: d,
    accrued: { gl_cents: sum(accrued, 'gl_cents'), subledger_cents: sum(accrued, 'subledger_cents'), ties: accrued.every((r) => r.ties), by_account_fund: accrued },
    prepaid: { gl_cents: sum(prepaid, 'gl_cents'), subledger_cents: sum(prepaid, 'subledger_cents'), ties: prepaid.every((r) => r.ties), by_account_fund: prepaid },
    items, schedules, unsupported_lines: unsupported,
    stale_items: items.filter((i) => i.stale),
    ok: byAccountFund.every((r) => r.ties) && !unsupported.length && !items.some((i) => i.stale) && !schedules.some((s) => s.flags.length),
  };
}

/** PURE. One account's drill-down at a date: its items or schedules with their postings, documents and the unsupported lines. */
function drilldown(F, accountId, asOf, { plan = null } = {}) {
  const inv = invariant(F, asOf, { plan });
  const a = F.accounts.find((x) => x.id === accountId);
  if (!a) return null;
  const lines = F.lines.filter((l) => l.account_id === accountId && l.posting_date <= day(asOf));
  return {
    account: { id: a.id, account_number: a.account_number, account_name: a.account_name, position: a.position, registered: !!a.registered },
    as_of: day(asOf),
    by_fund: (a.position === 'accrued_expense' ? inv.accrued : inv.prepaid).by_account_fund.filter((r) => r.account_id === accountId),
    gl_cents: lines.reduce((t, l) => t + l.net, 0),
    items: a.position === 'accrued_expense' ? inv.items.filter((i) => i.account_id === accountId) : [],
    schedules: a.position === 'prepaid_expense' ? inv.schedules.filter((s) => s.account_id === accountId) : [],
    unsupported_lines: inv.unsupported_lines.filter((u) => lines.some((l) => l.id === u.journal_entry_line_id)),
    postings: lines.map((l) => ({ journal_entry_id: l.journal_entry_id, reference: l.je.reference, posting_date: l.posting_date, amount_cents: l.net, source_module: l.je.source_module, description: String(l.je.description || l.memo || '').slice(0, 160) })),
  };
}

function summarize(inv) {
  const parts = [];
  for (const [k, label] of [['accrued', 'Accrued expenses'], ['prepaid', 'Prepaid expenses']]) {
    const x = inv[k]; if (!x.by_account_fund.length) continue;
    parts.push(`${label}: GL ${money(x.gl_cents)} vs subsidiary ledger ${money(x.subledger_cents)}${x.ties ? ' (ties)' : ` (difference ${money(x.gl_cents - x.subledger_cents)})`}`);
  }
  if (inv.unsupported_lines.length) parts.push(`${inv.unsupported_lines.length} line(s) without subsidiary detail`);
  if (inv.stale_items.length) parts.push(`${inv.stale_items.length} stale accrual(s)`);
  return parts.join('; ') || 'No accrued or prepaid expense accounts.';
}

module.exports = { billBookedAt, candidateAccounts, loadFacts, historyLinkPlan, invariant, drilldown, summarize, ACCRUED_NUMBERS, PREPAID_NUMBERS };
