// ============================================================================
// lib/accounting/cutoff_adjustments.js  (Ed 2026-10-13: cutoff corrections for approval)
// ----------------------------------------------------------------------------
// Kat's cutoff review (lib/close, CUT-01 / CUT-03) finds bills booked in the wrong
// month. This turns those findings into balanced correcting entries that the OWNER
// approves in Kat's queue (an authenticated in-app approval, lib/accounting/
// monthly_runs.assertInAppApproval). Nothing posts at prepare time.
//
//   late bill (service in the month, booked later)
//     accrual   dated the month end: Dr each expense account of the original AP
//               entry / Cr Accrued Expenses
//     reversal  dated the 1st of the month the original AP entry is in: the exact
//               mirror, so that month carries the bill once (original minus reversal
//               = 0) and the service month carries it once (the accrual)
//   billed in advance (booked in the month, service after it)
//     deferral  dated the month end: Dr Prepaid Expenses / Cr the expense account
//     schedule  a prepaid_expense recognition schedule for the service months,
//               created as DRAFT and approved by the owner (the database requires an
//               approver: migration 466), then each due month recognized through
//               post_recognition_period
//   billed in advance for ONE service month, split across expense accounts (Ed 2026-10-14):
//     deferral  dated the month end: Dr Prepaid Expenses / Cr each expense account
//     reversal  dated the 1st of the service month: the exact mirror (a one-month
//               schedule cannot carry more than one expense account; the reversing pair
//               recognizes the same amounts in the same month). A multi-month split still holds.
//   Accrued Expenses or Prepaid Expenses missing from the chart: an account addition the
//   owner approves by name, posted before the entries (no existing account or mapping changes).
//
//   line-level service months (Ed 2026-10-14): a bill line that names its own service month
//     (a date such as 9-22-26 or 9/22/2026, or a month name such as "Fee - October") is
//     accrued or left by that month; a line naming nothing follows the bill's service period.
//     A late bill accrues only its lines for the period (a vendor billing last month's
//     treatments with next month's management fee).
//   double reversal: an entry reversed twice (e.g. removed at the conversion cutover and later
//     voided again) with no re-post is restored once, dated the second reversal's date.
//   accrued / prepaid expense subsidiary ledgers (Ed 2026-11-29, migration 609): once an association's accrued-
//     expense or prepaid-expense account is a control account, every line names its accrual item or schedule:
//     a late bill's accrual opens one item per expense account (vendor, account, service period, basis = the
//     invoice) and its reversal clears each item against the bill; a deferral names its recognition schedule
//     (created first; a one-month split across accounts is a schedule with one segment per account, recognized
//     through post_recognition_period). Kat's estimate for a recurring expense with no bill and no draft (the
//     recurring-expense control, EXP-01, resolution accrual_needed) is accrued from its contract or its billing
//     history; it is cleared when the invoice is booked or the draft is recorded (expense_postings), and while
//     the accrued account is not yet a control account it reverses on the 1st like any accrual.
// The original invoice, its AP entry, vendor history and payments are never touched.
// Only expense lines move; non-expense lines on the bill (e.g. homeowner pass-through
// fees held in 2300) are listed as excluded. Holds say exactly what evidence is missing.
// ============================================================================

const BS = require('./bs_categories');
const day = (d) => String(d || '').slice(0, 10);
const firstOf = (d) => `${day(d).slice(0, 7)}-01`;
const addDays = (iso, n) => { const d = new Date(`${day(iso)}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const lastOf = (d) => { const x = new Date(`${firstOf(d)}T00:00:00Z`); x.setUTCMonth(x.getUTCMonth() + 1); x.setUTCDate(0); return x.toISOString().slice(0, 10); };
const monthsBetween = (a, b) => { const [ay, am] = day(a).split('-').map(Number); const [by, bm] = day(b).split('-').map(Number); return (by * 12 + bm) - (ay * 12 + am) + 1; };
const money = (c) => { const n = Number(c || 0) / 100; const s = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); return n < 0 ? `($${s})` : `$${s}`; };
const ym = (d) => day(d).slice(0, 7);
const ACCRUED_NAME = /accrued expenses?/i;
const PREPAID_NAME = /prepaid expenses?/i;
const ACCRUED_CANDIDATES = ['2100', '2110', '2120', '2190'];
const PREPAID_CANDIDATES = ['1410', '1420', '1450', '1490'];

// Expense lines of the original AP entry, netted per account.
function expenseByAccount(lines) {
  const m = new Map();
  for (const l of lines || []) {
    if (l.account_type !== 'expense') continue;
    const v = Number(l.debit_cents || 0) - Number(l.credit_cents || 0);
    m.set(l.account_number, (m.get(l.account_number) || 0) + v);
  }
  return [...m.entries()].filter(([, v]) => v !== 0).map(([account_number, cents]) => ({ account_number, cents }));
}

// The service month a bill line names for itself, or null. Dates win over month names;
// a month name takes the year that puts it nearest the bill date.
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
function lineServiceMonth(memo, billDate) {
  const t = String(memo || '');
  const d = t.match(/\b(\d{1,2})[-/](\d{1,2})[-/](\d{2}|\d{4})\b/);
  if (d) { const mo = Number(d[1]); let y = Number(d[3]); if (y < 100) y += 2000; if (mo >= 1 && mo <= 12) return `${y}-${String(mo).padStart(2, '0')}`; }
  // A month name only where it reads as the service period: after a dash, "for" or "month of",
  // or followed by a year ("Fee - October", "for the month of - SEPTEMBER 2026"), never a stray
  // word ("charges may vary").
  const ML = MONTHS.join('|');
  const mm = t.toLowerCase().match(new RegExp(`(?:-\\s*|\\bfor\\s+|\\bmonth of\\s+(?:-\\s*)?)(${ML})\\b|\\b(${ML})\\s+\\d{4}\\b`));
  const m = mm ? [mm[0], mm[1] || mm[2]] : null;
  if (m && billDate) {
    const mo = MONTHS.indexOf(m[1]) + 1; const by = Number(day(billDate).slice(0, 4)); const bm = Number(day(billDate).slice(5, 7));
    const cands = [by - 1, by, by + 1].map((y) => ({ y, dist: Math.abs((y * 12 + mo) - (by * 12 + bm)) })).sort((a, b) => a.dist - b.dist);
    return `${cands[0].y}-${String(mo).padStart(2, '0')}`;
  }
  return null;
}
// Expense lines split by the month each names (null = follows the bill's service period).
function expenseLinesByMonth(lines, billDate) {
  return (lines || []).filter((l) => l.account_type === 'expense' && (Number(l.debit_cents || 0) - Number(l.credit_cents || 0)) !== 0)
    .map((l) => ({ account_number: l.account_number, cents: Number(l.debit_cents || 0) - Number(l.credit_cents || 0), memo: l.memo || '', month: lineServiceMonth(l.memo, billDate) }));
}

/**
 * PURE. Build the proposals for one community and month.
 * facts = { period: {period_start, period_end}, late_bills, prepaid_bills (gatherCutoff shapes),
 *           invoices: {[id]: {..., source_storage_path, original: {id, reference, posting_date, status, lines:[{account_number, account_type, debit_cents, credit_cents}]}}},
 *           accounts: [{account_number, account_name, account_type, fund_code, is_active}],
 *           already: Set of source_reference strings already on the books, schedules_for: Set of invoice ids with a live schedule, today }
 */
// The approval screen's words for where an added account presents on the balance sheet.
const bsText = (cat) => (cat.create
  ? `Balance sheet: presented under "${cat.name}", a standard category this community does not have yet; it is created and the account mapped to it on your approval.`
  : `Balance sheet: mapped to "${cat.name}" on your approval.`);
function buildProposals(facts) {
  const P = facts.period; const E = day(P.period_end); const S = day(P.period_start);
  const acct = (n) => (facts.accounts || []).find((a) => a.account_number === n) || null;
  const items = []; const holds = []; const additions = [];
  let accrued = (facts.accounts || []).find((a) => a.account_type === 'liability' && a.is_active !== false && ACCRUED_NAME.test(a.account_name || ''));
  let prepaid = (facts.accounts || []).find((a) => a.account_type === 'asset' && a.is_active !== false && PREPAID_NAME.test(a.account_name || '') && (a.fund_code || 'OPR') === 'OPR');
  const needAccrued = () => {
    if (accrued) return accrued.account_number;
    const n = ACCRUED_CANDIDATES.find((x) => !acct(x));
    if (!n) return null;
    accrued = { account_number: n, account_name: 'Accrued Expenses', account_type: 'liability', fund_code: 'OPR', proposed: true };
    // Presented on the balance sheet under the accrued-liabilities category for its role
    // (lib/accounting/bs_categories), mapped as part of the owner's approval of the addition.
    const cat = BS.plannedCategory(facts.bs_categories, 'accrued');
    additions.push({ id: `account:${n}`, kind: 'account_addition', account_number: n, account_name: 'Accrued Expenses', account_type: 'liability', account_subtype: 'current_liability', normal_balance: 'credit', fund_code: 'OPR',
      bs_role: 'accrued', bs_category: cat,
      text: `Add GL ${n} Accrued Expenses (Operating fund liability; the standard chart's 20200 Accrued Expenses). Expenses incurred in a month and billed after it are accrued here and reversed when the bill is booked. ${bsText(cat)} No existing account, balance or mapping changes (2300 keeps its pass-through role).` });
    return n;
  };
  // The same rule for a community whose chart has no Prepaid Expenses asset (LOPF: only 1400
  // Prepaid Insurance): propose one for the owner to approve, never borrow another account.
  const needPrepaid = () => {
    if (prepaid) return prepaid.account_number;
    const n = PREPAID_CANDIDATES.find((x) => !acct(x));
    if (!n) return null;
    prepaid = { account_number: n, account_name: 'Prepaid Expenses', account_type: 'asset', fund_code: 'OPR', proposed: true };
    const cat = BS.plannedCategory(facts.bs_categories, 'prepaid');
    additions.push({ id: `account:${n}`, kind: 'account_addition', account_number: n, account_name: 'Prepaid Expenses', account_type: 'asset', account_subtype: 'current_asset', normal_balance: 'debit', fund_code: 'OPR',
      bs_role: 'prepaid', bs_category: cat,
      text: `Add GL ${n} Prepaid Expenses (Operating fund asset). Services billed and booked before the month they are provided are held here until that month. ${bsText(cat)} No existing account, balance or mapping changes.` });
    return n;
  };
  const evidenceOf = (b, inv) => ({ invoice_id: b.id, vendor: b.vendor, invoice_number: b.invoice_number, invoice_date: b.invoice_date, service_period_start: b.service_period_start, service_period_end: b.service_period_end,
    total_cents: b.total_cents, status: b.status, document_path: inv.source_storage_path || null, original_reference: inv.original && inv.original.reference, original_posting_date: inv.original && day(inv.original.posting_date) });

  for (const b of facts.late_bills || []) {
    const inv = (facts.invoices || {})[b.id] || {};
    const o = inv.original;
    const label = `${b.vendor} #${b.invoice_number || '?'}`;
    if (!o) { holds.push({ invoice_id: b.id, text: `${label}: not booked yet, so there is nothing to accrue and reverse; book it dated in ${ym(E)} when it is approved.` }); continue; }
    if (o.status !== 'posted') { holds.push({ invoice_id: b.id, text: `${label}: its AP entry ${o.reference} is ${o.status}, not posted.` }); continue; }
    if (day(o.posting_date) <= E) continue;   // booked in the month after all
    const src = `cutoff:${b.id}:accrue`;
    if ((facts.already || new Set()).has(src)) { holds.push({ invoice_id: b.id, text: `${label}: already accrued (${src}).`, already: true }); continue; }
    const byLine = expenseLinesByMonth(o.lines, b.invoice_date);
    const inMonth = byLine.filter((l) => !l.month || l.month === ym(E));
    const otherMonths = byLine.filter((l) => l.month && l.month !== ym(E));
    const exp = expenseByAccount(inMonth.map((l) => ({ account_number: l.account_number, account_type: 'expense', debit_cents: l.cents > 0 ? l.cents : 0, credit_cents: l.cents < 0 ? -l.cents : 0 })));
    if (!exp.length) { holds.push({ invoice_id: b.id, text: byLine.length ? `${label}: every expense line names a month other than ${ym(E)}; nothing to accrue.` : `${label}: the AP entry ${o.reference} has no expense lines to accrue.` }); continue; }
    const leftOut = otherMonths.map((l) => ({ account_number: l.account_number, cents: l.cents, month: l.month, memo: l.memo.slice(0, 120) }));
    const excluded = (o.lines || []).filter((l) => l.account_type !== 'expense' && Number(l.debit_cents || 0) > 0).map((l) => ({ account_number: l.account_number, cents: Number(l.debit_cents) }));
    const accNo = needAccrued();
    if (!accNo) { holds.push({ invoice_id: b.id, text: `${label}: no free account number for Accrued Expenses.` }); continue; }
    const total = exp.reduce((s, x) => s + x.cents, 0);
    const revDate = firstOf(o.posting_date);
    const sub = (facts.registered_accrued || new Set()).has(accNo);   // the accrued account is a control account (609)
    const accrual = { reference_hint: 'ACCR', posting_date: E, source_reference: src,
      description: `Cutoff accrual: ${label} (service ${b.service_period_start || b.invoice_date} to ${b.service_period_end || b.invoice_date}) recognized in ${ym(E)}`,
      lines: [...exp.map((x) => ({ account_number: x.account_number, debit_cents: x.cents, credit_cents: 0, memo: `${label} service ${b.service_period_start || ''} to ${b.service_period_end || ''}; booked ${day(o.posting_date)} as ${o.reference}` })),
        ...(sub ? exp.map((x) => ({ account_number: accNo, debit_cents: 0, credit_cents: x.cents, memo: `Accrued: ${label} (${x.account_number})`,
          accrual_new: { vendor_id: b.vendor_id || null, expense_account_number: x.account_number, service_period_start: b.service_period_start || S, service_period_end: b.service_period_end || E,
            basis: { method: 'invoice', invoice_id: b.id, invoice_number: b.invoice_number || null, original_reference: o.reference } } }))
          : [{ account_number: accNo, debit_cents: 0, credit_cents: total, memo: `Accrued: ${label}` }])] };
    const reversal = { reference_hint: 'REV', posting_date: revDate, source_reference: `cutoff:${b.id}:reverse`, reverses: 'accrual',
      description: `Reverse cutoff accrual for ${label}: the bill is booked in ${ym(revDate)} as ${o.reference}`,
      lines: [...(sub ? exp.map((x) => ({ account_number: accNo, debit_cents: x.cents, credit_cents: 0, memo: `Clear accrual ${label} (${x.account_number}) against the bill`, accrual_clear: { expense_account_number: x.account_number, ap_invoice_id: b.id } }))
        : [{ account_number: accNo, debit_cents: total, credit_cents: 0, memo: `Reverse accrual ${label}` }]), ...exp.map((x) => ({ account_number: x.account_number, debit_cents: 0, credit_cents: x.cents, memo: `${label} is in ${o.reference}; counted once, in ${ym(E)}` }))] };
    if (sub && !b.vendor_id) { holds.push({ invoice_id: b.id, text: `${label}: the bill names no vendor record, so its accrual item cannot be recorded.` }); continue; }
    // Verification against the original AP posting: the reversal mirrors the accrual account
    // by account, and the original month then nets to zero for exactly the moved lines.
    const mirror = exp.every((x) => reversal.lines.some((l) => l.account_number === x.account_number && l.credit_cents === x.cents))
      && reversal.lines.filter((l) => l.account_number === accNo).reduce((t, l) => t + l.debit_cents, 0) === total;
    const net = exp.map((x) => ({ account_number: x.account_number, original_cents: x.cents, reversal_cents: -x.cents, net_in_original_month_cents: 0 }));
    items.push({ id: `accrue:${b.id}`, kind: 'accrual', label, evidence: { ...evidenceOf(b, inv), excluded_lines: excluded, other_month_lines: leftOut }, entries: [accrual, reversal], amount_cents: total,
      effects: { [ym(E)]: total, [ym(revDate)]: -total },
      verification: { reversal_mirrors_accrual: mirror, original_month: ym(o.posting_date), reversal_month: ym(revDate), lines: net,
        text: `${o.reference} (${day(o.posting_date)}) keeps its ${money(total)} of expense; the reversal on ${revDate} removes exactly that from ${ym(revDate)}, so the expense is counted once, in ${ym(E)}.${excluded.length ? ` Not accrued (not expense): ${excluded.map((x) => `${x.account_number} ${money(x.cents)}`).join(', ')}.` : ''}${leftOut.length ? ` Left in ${ym(o.posting_date)} because the line names another month: ${leftOut.map((x) => `${x.account_number} ${money(x.cents)} (${x.month}: ${x.memo})`).join('; ')}.` : ''}` } });
  }

  // Kat's estimates (Ed 2026-11-29): a recurring expense of the month with no bill in AP and no bank draft
  // (EXP-01 resolution accrual_needed) is accrued from its contract or its billing history, the basis stated.
  for (const m of facts.missing_expenses || []) {
    const label = `${m.vendor || 'vendor'} ${m.account_number || ''}`.trim();
    const src = `cutoff:estimate:${m.vendor_id}:${m.account_number}:${ym(E)}`;
    if ((facts.already || new Set()).has(src)) { holds.push({ text: `${label}: already accrued for ${ym(E)} (${src}).`, already: true }); continue; }
    const cents = Number(m.expected_cents || 0) - Math.max(0, Number(m.amount_cents || 0));
    if (!m.vendor_id || !m.account_number || !acct(m.account_number) || cents <= 0) { holds.push({ text: `${label}: the recurring-expense control names no expense account or estimate to accrue; record the bill or the estimate's basis.` }); continue; }
    const accNo = needAccrued();
    if (!accNo) { holds.push({ text: `${label}: no free account number for Accrued Expenses.` }); continue; }
    const sub = (facts.registered_accrued || new Set()).has(accNo);
    const method = m.severity === 'BLOCK' ? 'contract' : 'history_median';
    const basis = { method, text: m.basis || null, expected_cents: Number(m.expected_cents), booked_cents: Number(m.amount_cents || 0), control: 'EXP-01' };
    const accrual = { reference_hint: 'ACCR', posting_date: E, source_reference: src,
      description: `Estimated accrual: ${label} for ${ym(E)} (no bill or draft yet; ${method === 'contract' ? 'contract' : 'billing history'}: ${m.basis || ''})`.slice(0, 300),
      lines: [{ account_number: m.account_number, debit_cents: cents, credit_cents: 0, memo: `Estimate ${ym(E)}: ${String(m.basis || '').slice(0, 120)}` },
        { account_number: accNo, debit_cents: 0, credit_cents: cents, memo: `Accrued estimate: ${label}`, ...(sub ? { accrual_new: { vendor_id: m.vendor_id, expense_account_number: m.account_number, service_period_start: S, service_period_end: E, basis } } : {}) }] };
    // Not yet a control account: the estimate reverses on the 1st, so the bill books its own expense as today.
    const entries = [accrual];
    if (!sub) entries.push({ reference_hint: 'REV', posting_date: addDays(E, 1), source_reference: `${src}:reverse`, reverses: 'accrual', description: `Reverse the ${ym(E)} estimated accrual for ${label}`,
      lines: [{ account_number: accNo, debit_cents: cents, credit_cents: 0, memo: `Reverse estimate ${label}` }, { account_number: m.account_number, debit_cents: 0, credit_cents: cents, memo: `Estimate ${ym(E)} reversed` }] });
    items.push({ id: `estimate:${m.vendor_id}:${m.account_number}`, kind: 'estimate_accrual', label, evidence: { vendor_id: m.vendor_id, vendor: m.vendor || null, account_number: m.account_number, basis, finding: m.text || null }, entries, amount_cents: cents,
      effects: sub ? { [ym(E)]: cents } : { [ym(E)]: cents, [ym(addDays(E, 1))]: -cents },
      verification: { text: `${label}: ${money(cents)} estimated for ${ym(E)} from its ${method === 'contract' ? 'contract' : 'billing history'} (${m.basis || ''})${sub ? '; it stays open as an accrual item until the invoice is booked or the draft is recorded' : '; reversed on the 1st, so the bill books its own expense'}.` } });
  }

  for (const b of facts.prepaid_bills || []) {
    const inv = (facts.invoices || {})[b.id] || {};
    const o = inv.original;
    const label = `${b.vendor} #${b.invoice_number || '?'}`;
    if (!o || o.status !== 'posted') { holds.push({ invoice_id: b.id, text: `${label}: its AP entry is not posted.` }); continue; }
    if (day(o.posting_date) < S || day(o.posting_date) > E) continue;
    const src = `cutoff:${b.id}:defer`;
    if ((facts.already || new Set()).has(src) || (facts.schedules_for || new Set()).has(b.id)) { holds.push({ invoice_id: b.id, text: `${label}: already deferred or scheduled.`, already: true }); continue; }
    if (!b.service_period_start || !b.service_period_end) { holds.push({ invoice_id: b.id, text: `${label}: the service period is incomplete on the bill; enter it from the invoice first.` }); continue; }
    const exp = expenseByAccount(o.lines);
    if (!exp.length) { holds.push({ invoice_id: b.id, text: `${label}: no expense line to defer.` }); continue; }
    const months = monthsBetween(b.service_period_start, b.service_period_end);
    if (exp.length > 1 && months > 1) { holds.push({ invoice_id: b.id, text: `${label}: expense is split across accounts over ${months} months; one recognition schedule needs one expense account.` }); continue; }
    const preNo = needPrepaid();
    if (!preNo) { holds.push({ invoice_id: b.id, text: `${label}: no free account number for Prepaid Expenses.` }); continue; }
    if (exp.length > 1) {
      // One service month, several expense accounts: a reversing pair, account by account.
      const tot = exp.reduce((t, x) => t + x.cents, 0); const svc = firstOf(b.service_period_start);
      const deferral = { reference_hint: 'DEFER', posting_date: E, source_reference: src,
        description: `Cutoff deferral: ${label} billed in advance (service ${b.service_period_start} to ${b.service_period_end}) moved to prepaid`,
        lines: [{ account_number: preNo, debit_cents: tot, credit_cents: 0, memo: `Prepaid: ${label} service ${b.service_period_start} to ${b.service_period_end}` },
          ...exp.map((x) => ({ account_number: x.account_number, debit_cents: 0, credit_cents: x.cents, memo: `Not ${ym(E)} expense: ${label} (booked in ${o.reference})` }))] };
      const reversal = { reference_hint: 'REV', posting_date: svc, source_reference: `cutoff:${b.id}:reverse-defer`, reverses: 'deferral',
        description: `Recognize ${label} in its service month ${ym(svc)} (reverses the ${ym(E)} deferral)`,
        lines: [...exp.map((x) => ({ account_number: x.account_number, debit_cents: x.cents, credit_cents: 0, memo: `${label} service ${ym(svc)}` })),
          { account_number: preNo, debit_cents: 0, credit_cents: tot, memo: `Release prepaid: ${label}` }] };
      const mirror = exp.every((x) => reversal.lines.some((l) => l.account_number === x.account_number && l.debit_cents === x.cents)) && reversal.lines[reversal.lines.length - 1].credit_cents === tot;
      items.push({ id: `defer:${b.id}`, kind: 'deferral', label, evidence: evidenceOf(b, inv), entries: [deferral, reversal], amount_cents: tot,
        effects: { [ym(E)]: -tot, [ym(svc)]: tot },
        verification: { reversal_mirrors_deferral: mirror, text: `${o.reference} (${day(o.posting_date)}) keeps its ${money(tot)} across ${exp.map((x) => x.account_number).join(', ')}; the deferral moves it to ${preNo} at ${E} and the reversal on ${svc} recognizes the same amounts in ${ym(svc)}, account by account.` } });
      continue;
    }
    const total = exp[0].cents;
    const start = firstOf(b.service_period_start);
    const per = []; let left = total;
    for (let k = 0; k < months; k++) { const d = new Date(`${start}T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + k); const amt = k === months - 1 ? left : Math.round(total / months); left -= amt; per.push({ month: d.toISOString().slice(0, 10), cents: amt }); }
    const deferral = { reference_hint: 'DEFER', posting_date: E, source_reference: src,
      description: `Cutoff deferral: ${label} billed in advance (service ${b.service_period_start} to ${b.service_period_end}) moved to prepaid`,
      lines: [{ account_number: prepaid.account_number, debit_cents: total, credit_cents: 0, memo: `Prepaid: ${label} service ${b.service_period_start} to ${b.service_period_end}` },
        { account_number: exp[0].account_number, debit_cents: 0, credit_cents: total, memo: `Not ${ym(E)} expense: ${label} (booked in ${o.reference})` }] };
    const effects = { [ym(E)]: -total };
    for (const p of per) effects[ym(p.month)] = (effects[ym(p.month)] || 0) + p.cents;
    items.push({ id: `defer:${b.id}`, kind: 'deferral', label, evidence: evidenceOf(b, inv), entries: [deferral], amount_cents: total, effects,
      schedule: { schedule_type: 'prepaid_expense', description: `Prepaid ${label}: service ${b.service_period_start} to ${b.service_period_end}`, balance_account_number: prepaid.account_number,
        recognition_account_number: exp[0].account_number, recognize_amount_cents: total, start_month: start, term_months: months, monthly_amount_cents: per[0].cents,
        period_start: day(b.service_period_start), period_end: day(b.service_period_end), months: per },
      verification: { text: `${o.reference} (${day(o.posting_date)}) keeps its ${money(total)}; the deferral moves it to ${prepaid.account_number} at ${E} and the schedule (draft until you approve it) recognizes it in ${per.map((p) => ym(p.month)).join(', ')}.` } });
  }
  // Entries reversed twice with no re-post: restore once (the mirror of the later reversal), dated
  // that reversal's date, only in the month being reviewed.
  for (const d of facts.double_reversals || []) {
    if (ym(d.second.posting_date) !== ym(E)) continue;
    const src = `correction:double-reversal:${d.second.id}`;
    if ((facts.already || new Set()).has(src)) { holds.push({ text: `${d.original.reference}: double reversal already corrected (${src}).`, already: true }); continue; }
    const lines = d.second.lines.map((l) => ({ account_number: l.account_number, debit_cents: Number(l.credit_cents || 0), credit_cents: Number(l.debit_cents || 0), memo: `Restore ${d.original.reference}: reversed twice (${d.first.reference} and ${d.second.reference})` }));
    // Expense restored (net, by account type of the reversal's own lines); the amount shown is that net.
    const typeOf = (n) => (d.second.lines.find((x) => x.account_number === n) || {}).account_type;
    const exp = lines.filter((l) => typeOf(l.account_number) === 'expense').reduce((t, l) => t + l.debit_cents - l.credit_cents, 0);
    const amt = Math.abs(exp) || lines.reduce((t, l) => t + l.debit_cents, 0) - lines.reduce((t, l) => t + Math.min(l.debit_cents, l.credit_cents), 0);
    items.push({ id: `correct:${d.second.id}`, kind: 'correction', label: `${d.original.reference} reversed twice`, amount_cents: amt,
      evidence: { invoice_id: d.invoice_id || null, vendor: d.vendor || '', invoice_number: d.invoice_number || '', service_period_start: '', service_period_end: '', original_reference: d.original.reference, original_posting_date: day(d.original.posting_date), first_reversal: d.first.reference, second_reversal: d.second.reference },
      entries: [{ reference_hint: 'CORR', posting_date: day(d.second.posting_date), source_reference: src, description: `Correct double reversal of ${d.original.reference}: removed by ${d.first.reference} and again by ${d.second.reference}; restored once`, lines }],
      effects: exp ? { [ym(E)]: exp } : {},
      verification: { text: `${d.original.reference} (${day(d.original.posting_date)}) was reversed by ${d.first.reference} (${day(d.first.posting_date)}) and again by ${d.second.reference} (${day(d.second.posting_date)}) and never re-posted, so its amounts were removed twice. This mirrors ${d.second.reference} once, so the entry is removed exactly once.` } });
  }
  const effects = {};
  for (const it of items) for (const [m, v] of Object.entries(it.effects)) effects[m] = (effects[m] || 0) + v;
  return { period_month: firstOf(S), additions, items, holds, effects,
    totals: { proposals: additions.length + items.length, accruals: items.filter((i) => i.kind === 'accrual').length, deferrals: items.filter((i) => i.kind === 'deferral').length, holds: holds.filter((h) => !h.already).length,
      expense_change_by_month: effects } };
}

async function must(q, what) { const { data, error } = await q; if (error) throw new Error(`${what}: ${error.message}`); return data; }

// Read the facts for one community and month (read-only).
async function loadFacts(supabase, { community_id, period_month }) {
  const per = { period_start: firstOf(period_month), period_end: lastOf(period_month) };
  const { _parts } = require('../close/gather');
  const cut = await _parts.gatherCutoff(supabase, community_id, per);
  const funds = Object.fromEntries((await must(supabase.from('account_funds').select('id, fund_code').eq('community_id', community_id), 'funds')).map((f) => [f.id, f.fund_code]));
  const coa = (await must(supabase.from('chart_of_accounts').select('id, account_number, account_name, account_type, fund_id, is_active').eq('community_id', community_id).limit(2000), 'accounts'))
    .map((a) => ({ ...a, fund_code: funds[a.fund_id] || null }));
  const byId = Object.fromEntries(coa.map((a) => [a.id, a]));
  const ids = [...cut.late_bills, ...cut.prepaid_bills].map((b) => b.id);
  const invoices = {};
  for (const id of ids) {
    const inv = await must(supabase.from('ap_invoices').select('id, source_storage_path, posting_journal_entry_id').eq('id', id).single(), 'invoice');
    let original = null;
    if (inv.posting_journal_entry_id) {
      const je = await must(supabase.from('journal_entries').select('id, reference, posting_date, status').eq('id', inv.posting_journal_entry_id).single(), 'original entry');
      const lines = await must(supabase.from('journal_entry_lines').select('account_id, debit_cents, credit_cents, memo').eq('journal_entry_id', je.id), 'original lines');
      original = { ...je, lines: lines.map((l) => ({ account_number: (byId[l.account_id] || {}).account_number, account_type: (byId[l.account_id] || {}).account_type, debit_cents: l.debit_cents, credit_cents: l.credit_cents, memo: l.memo })) };
    }
    invoices[id] = { source_storage_path: inv.source_storage_path, original };
  }
  // Double reversals in the month: an entry with two posted reversals and no re-post.
  const revs = await must(supabase.from('journal_entries').select('id, reference, posting_date, status, reverses_je_id').eq('community_id', community_id).eq('status', 'posted').not('reverses_je_id', 'is', null).gte('posting_date', per.period_start).lte('posting_date', per.period_end).limit(500), 'reversals in month');
  const double_reversals = [];
  for (const second of revs) {
    const all = await must(supabase.from('journal_entries').select('id, reference, posting_date, status').eq('community_id', community_id).eq('status', 'posted').eq('reverses_je_id', second.reverses_je_id).order('posting_date').limit(10), 'reversals of original');
    if (all.length < 2 || all[all.length - 1].id !== second.id) continue;
    const reposts = await must(supabase.from('journal_entries').select('id').eq('community_id', community_id).eq('status', 'posted').eq('source_reference', second.reverses_je_id).is('reverses_je_id', null).limit(5), 'reposts');
    if (reposts.length) continue;
    const original = await must(supabase.from('journal_entries').select('id, reference, posting_date, status, source_reference').eq('id', second.reverses_je_id).single(), 'original');
    const sl = await must(supabase.from('journal_entry_lines').select('account_id, debit_cents, credit_cents').eq('journal_entry_id', second.id), 'second reversal lines');
    const inv = await must(supabase.from('ap_invoices').select('id, vendor_invoice_number, vendors(name)').eq('posting_journal_entry_id', original.id).limit(1), 'invoice of original');
    double_reversals.push({ original, first: all[0], second: { ...second, lines: sl.map((l) => ({ account_number: (byId[l.account_id] || {}).account_number, account_type: (byId[l.account_id] || {}).account_type, debit_cents: l.debit_cents, credit_cents: l.credit_cents })) },
      invoice_id: inv[0] && inv[0].id, invoice_number: inv[0] && inv[0].vendor_invoice_number, vendor: inv[0] && inv[0].vendors && inv[0].vendors.name });
  }
  const refs = [...ids.flatMap((id) => [`cutoff:${id}:accrue`, `cutoff:${id}:defer`]), ...double_reversals.map((d) => `correction:double-reversal:${d.second.id}`)];
  const already = new Set(refs.length ? (await must(supabase.from('journal_entries').select('source_reference').eq('community_id', community_id).in('source_reference', refs), 'existing')).map((r) => r.source_reference) : []);
  const sch = ids.length ? await must(supabase.from('recognition_schedules').select('source_id').eq('community_id', community_id).eq('source_type', 'ap_invoice').in('source_id', ids).in('status', ['draft', 'active', 'fully_recognized']), 'schedules') : [];
  const cats = await must(supabase.from('report_categories').select('id, name, section, is_active').eq('community_id', community_id).eq('statement', 'balance_sheet'), 'balance-sheet categories');
  // accrued / prepaid expense control accounts (migration 609), by account number
  const reg = await require('./expense_postings').expenseRegistry(supabase, community_id);
  const numOf = (id) => (byId[id] || {}).account_number;
  const registered_accrued = new Set([...reg.accrued].map(numOf).filter(Boolean)); const registered_prepaid = new Set([...reg.prepaid].map(numOf).filter(Boolean));
  // Kat's estimates: the recurring-expense control's missing expenses with no bill and no draft (EXP-01)
  let missing_expenses = [];
  try {
    const RX = require('../close/recurring_expense');
    const gathered = await RX.gatherRecurringExpenses(supabase, community_id, per);
    const rx = gathered && !gathered.error ? RX.analyzeRecurringExpenses(gathered) : { findings: [] };
    const vnames = (gathered && gathered.vendors) || {};
    missing_expenses = (rx.findings || []).filter((f) => f.kind === 'MISSING' && f.resolution === 'accrual_needed' && f.expected_cents > 0).map((f) => ({ ...f, vendor: vnames[f.vendor_id] || f.vendor || null }));
  } catch (e) { console.warn('[cutoff_adjustments] recurring-expense estimates unavailable:', e.message); }
  const estRefs = missing_expenses.map((m) => `cutoff:estimate:${m.vendor_id}:${m.account_number}:${ym(per.period_end)}`);
  if (estRefs.length) for (const r of await must(supabase.from('journal_entries').select('source_reference').eq('community_id', community_id).in('source_reference', estRefs), 'existing estimates')) refs.push(r.source_reference);
  for (const r of estRefs) if (refs.includes(r)) already.add(r);
  return { registered_accrued, registered_prepaid, missing_expenses, double_reversals, bs_categories: cats, period: per, late_bills: cut.late_bills, prepaid_bills: cut.prepaid_bills, invoices, accounts: coa, already, schedules_for: new Set(sch.map((s) => s.source_id)) };
}

async function preview(supabase, { community_id, period_month }) {
  return buildProposals(await loadFacts(supabase, { community_id, period_month }));
}

// Post exactly what was prepared and ticked by name, on the owner's authenticated approval.
async function postApproved(supabase, run, { include, approver, approval, actor }) {
  const P = require('./posting');
  const pv = run.preview || {};
  const all = [...(pv.additions || []), ...(pv.items || [])];
  const unknown = include.filter((id) => !all.some((p) => p.id === id));
  if (unknown.length) throw Object.assign(new Error(`not proposals of this run: ${unknown.join(', ')}`), { code: 'invalid_input' });
  const inc = new Set(include);
  const cid = run.community_id;
  const out = [];
  const funds = Object.fromEntries((await must(supabase.from('account_funds').select('id, fund_code').eq('community_id', cid), 'funds')).map((f) => [f.fund_code, f.id]));
  for (const a of (pv.additions || []).filter((x) => inc.has(x.id))) {
    const have = await must(supabase.from('chart_of_accounts').select('id').eq('community_id', cid).eq('account_number', a.account_number), 'account check');
    if (have.length) { out.push({ id: a.id, already: true }); continue; }
    const row = await must(supabase.from('chart_of_accounts').insert({ community_id: cid, fund_id: funds[a.fund_code], account_number: a.account_number, account_name: a.account_name, account_type: a.account_type, account_subtype: a.account_subtype, normal_balance: a.normal_balance, is_active: true, is_summary: false }).select('id').single(), 'add account');
    // Map it to its role's balance-sheet category (created if this community lacks it), approved by
    // the same in-app approval. A run prepared before roles were stored carries none: Kat's additions
    // are only ever the accrued-expenses liability and the prepaid-expenses asset.
    const role = a.bs_role || (a.account_type === 'liability' ? 'accrued' : 'prepaid');
    let mapped = null;
    try {
      const cat = await BS.ensureCategory(supabase, cid, role, approver);
      const { error: me } = await supabase.rpc('set_account_report_category', { p_community_id: cid, p_account_ids: [row.id], p_category_id: cat.id, p_actor: approver, p_statement: 'balance_sheet' });
      if (me) throw new Error(me.message);
      mapped = cat.name;
    } catch (e) { throw Object.assign(new Error(`GL ${a.account_number} was added but its balance-sheet mapping failed: ${e.message}`), { partial: [...out, { id: a.id, account_id: row.id }] }); }
    out.push({ id: a.id, account_id: row.id, account_number: a.account_number, balance_sheet_category: mapped });
  }
  const coa = await must(supabase.from('chart_of_accounts').select('id, account_number, fund_id').eq('community_id', cid).limit(2000), 'accounts');
  const A = Object.fromEntries(coa.map((a) => [a.account_number, a]));
  const lines = (e) => e.lines.map((l) => { const a = A[l.account_number]; if (!a) throw Object.assign(new Error(`GL ${l.account_number} does not exist (approve the account addition first)`), { code: 'blocked' }); return { account_id: a.id, debit_cents: l.debit_cents, credit_cents: l.credit_cents, memo: l.memo, ...subDetail(l) }; });
  // Accrued / prepaid expense detail (migration 609) for the lines that carry it; resolved per entry below.
  let subDetail = () => ({});
  const accrualNew = (l) => {
    const x = A[l.accrual_new.expense_account_number];
    if (!x) throw Object.assign(new Error(`GL ${l.accrual_new.expense_account_number} does not exist`), { code: 'blocked' });
    return { accrual: { kind: 'accrual', new: { vendor_id: l.accrual_new.vendor_id, expense_account_id: x.id, fund_id: x.fund_id || null, service_period_start: l.accrual_new.service_period_start, service_period_end: l.accrual_new.service_period_end,
      basis: { ...l.accrual_new.basis, run_id: run.id }, source_type: 'cutoff_run' } } };
  };
  const note = (it) => `Kat cutoff correction (run ${run.id}). Evidence: ${it.evidence.vendor} invoice ${it.evidence.invoice_number}${it.evidence.document_path ? ` (${it.evidence.document_path})` : ''}, service ${it.evidence.service_period_start} to ${it.evidence.service_period_end}; original ${it.evidence.original_reference} ${it.evidence.original_posting_date}. ${it.verification.text} ${require('../authorization/standing_rules').approvalNote(approver, approval)}.`;
  const userId = approval && approval.user_id;
  const regExp = await require('./expense_postings').expenseRegistry(supabase, cid);
  for (const it of (pv.items || []).filter((x) => inc.has(x.id))) {
    const posted = {};
    // A deferral to a prepaid-expense control account (migration 609) names its recognition schedule: the schedule is
    // recorded first (a one-month split across accounts is one schedule with a segment per account) and the deferral
    // line names it; the split's month is then recognized through the schedule, never by a bare reversing pair.
    let prepaidSchedule = null; let viaSchedule = false;
    const preLine = it.kind === 'deferral' ? (it.entries[0].lines || []).find((l) => l.debit_cents > 0) : null;
    const preAcct = preLine && A[preLine.account_number];
    if (preAcct && regExp.prepaid.has(preAcct.id)) {
      viaSchedule = !it.schedule;
      prepaidSchedule = (await must(supabase.from('recognition_schedules').select('id, status').eq('community_id', cid).eq('source_type', 'ap_invoice').eq('source_id', it.evidence.invoice_id).in('status', ['draft', 'active', 'fully_recognized']), 'schedule check'))[0] || null;
      if (!prepaidSchedule) {
        const credits = (it.entries[0].lines || []).filter((l) => l.credit_cents > 0);
        const sp = it.schedule || { schedule_type: 'prepaid_expense', description: it.entries[0].description.slice(0, 300), balance_account_number: preLine.account_number, recognition_account_number: credits.slice().sort((a, b) => b.credit_cents - a.credit_cents)[0].account_number,
          recognize_amount_cents: preLine.debit_cents, start_month: firstOf(it.evidence.service_period_start), term_months: 1, monthly_amount_cents: preLine.debit_cents, period_start: it.evidence.service_period_start, period_end: it.evidence.service_period_end,
          months: [{ month: firstOf(it.evidence.service_period_start), cents: preLine.debit_cents }] };
        prepaidSchedule = await must(supabase.from('recognition_schedules').insert({ community_id: cid, schedule_type: 'prepaid_expense', description: sp.description, balance_account_number: sp.balance_account_number,
          balance_account_id: A[sp.balance_account_number].id, recognition_account_id: A[sp.recognition_account_number].id, recognize_amount_cents: sp.recognize_amount_cents, start_month: sp.start_month,
          term_months: sp.term_months, monthly_amount_cents: sp.monthly_amount_cents, period_start: sp.period_start, period_end: sp.period_end, status: 'draft', recognition_method: 'straight_line_monthly',
          schedule_basis: 'documented', source_type: 'ap_invoice', source_id: it.evidence.invoice_id, record_ownership: 'association_record',
          explanation: `${it.evidence.vendor} invoice ${it.evidence.invoice_number} bills service ${sp.period_start} to ${sp.period_end}; booked ${it.evidence.original_posting_date} (${it.evidence.original_reference}).`, created_by: actor }).select('id, status').single(), 'draft schedule');
        if (viaSchedule && credits.length > 1) {
          for (const c of credits) await must(supabase.from('recognition_schedule_segments').insert({ schedule_id: prepaidSchedule.id, income_account_number: c.account_number, label: c.account_number, monthly_amount_cents: c.credit_cents }).select('id'), 'schedule segment');
        }
        if (viaSchedule) it._schedule_months = sp.months;
      }
      for (const e of it.entries) for (const l of e.lines || []) if (A[l.account_number] && A[l.account_number].id === preAcct.id) l.prepaid_schedule = true;
    }
    for (const e of it.entries) {
      if (viaSchedule && e.reference_hint === 'REV') continue;   // recognized through the schedule below
      const prior = await must(supabase.from('journal_entries').select('id, reference').eq('community_id', cid).eq('source_reference', e.source_reference).limit(1), 'idempotency');
      if (prior.length) { posted[e.reference_hint] = prior[0]; continue; }
      // the reversal of a registered accrual clears the items its accrual opened, account by account
      const opened = e.lines.some((l) => l.accrual_clear) && posted.ACCR
        ? await must(supabase.from('accrued_expense_items').select('id, expense_account_id').eq('community_id', cid).eq('created_journal_entry_id', posted.ACCR.id), 'accrual items of the accrual') : [];
      subDetail = (l) => {
        if (l.accrual_new) return accrualNew(l);
        if (l.accrual_clear) {
          const x = A[l.accrual_clear.expense_account_number]; const itm = opened.find((o) => x && o.expense_account_id === x.id);
          if (!itm) throw Object.assign(new Error(`the accrual item for ${l.accrual_clear.expense_account_number} was not found; the accrual must be posted first`), { code: 'blocked' });
          return { accrual: { item_id: itm.id, kind: 'accrual_invoice', ap_invoice_id: l.accrual_clear.ap_invoice_id, evidence: { basis: 'the bill is booked; the accrual is cleared against it', run_id: run.id } } };
        }
        if (l.prepaid_schedule && prepaidSchedule) return { prepaid: { schedule_id: prepaidSchedule.id, kind: l.debit_cents > 0 ? 'prepaid_expenditure' : 'prepaid_recognition', evidence: { basis: 'the cutoff deferral of the bill', run_id: run.id } } };
        return {};
      };
      const r = await P.postJournalEntry({ community_id: cid, posting_date: e.posting_date, source_module: 'manual', source_reference: e.source_reference, description: e.description, notes: note(it),
        posted_by_user_id: userId || null, lines: lines(e), reverses_je_id: e.reverses ? ((e.reverses === 'deferral' ? posted.DEFER : posted.ACCR) || {}).id : undefined });
      posted[e.reference_hint] = { id: r.entry.id, reference: r.entry.reference };
    }
    const res = { id: it.id, entries: Object.fromEntries(Object.entries(posted).map(([k, v]) => [k, v.reference])) };
    if (prepaidSchedule && posted.DEFER) {
      // the schedule names the deferral as its source expenditure (still a draft), then is approved and recognized
      await must(supabase.from('recognition_schedules').update({ source_journal_entry_id: posted.DEFER.id }).eq('id', prepaidSchedule.id).eq('status', 'draft').select('id'), 'schedule source');
      if (viaSchedule) {
        if (prepaidSchedule.status === 'draft' || !prepaidSchedule.status) await must(supabase.from('recognition_schedules').update({ status: 'active', approved_by: approver, approved_at: new Date().toISOString() }).eq('id', prepaidSchedule.id).eq('status', 'draft').select('id'), 'approve schedule');
        res.schedule_id = prepaidSchedule.id; res.recognized = [];
        const today = day(new Date().toISOString());
        for (const m of it._schedule_months || []) {
          if (m.month > today) continue;
          const { data: pid, error } = await supabase.rpc('post_recognition_period', { p_schedule_id: prepaidSchedule.id, p_period_month: m.month, p_actor: `${actor}; approved by ${approver}`, p_posting_date: m.month });
          if (error) throw Object.assign(new Error(`recognition ${it.label} ${ym(m.month)}: ${error.message}`), { partial: [...out, res] });
          res.recognized.push({ month: m.month, posting_id: pid });
        }
      }
    }
    if (it.schedule) {
      const s = it.schedule;
      let sched = (await must(supabase.from('recognition_schedules').select('id, status').eq('community_id', cid).eq('source_type', 'ap_invoice').eq('source_id', it.evidence.invoice_id).in('status', ['draft', 'active', 'fully_recognized']), 'schedule check'))[0];
      if (!sched) {
        sched = await must(supabase.from('recognition_schedules').insert({ community_id: cid, schedule_type: s.schedule_type, description: s.description, balance_account_number: s.balance_account_number,
          balance_account_id: A[s.balance_account_number].id, recognition_account_id: A[s.recognition_account_number].id, recognize_amount_cents: s.recognize_amount_cents, start_month: s.start_month,
          term_months: s.term_months, monthly_amount_cents: s.monthly_amount_cents, period_start: s.period_start, period_end: s.period_end, status: 'draft', recognition_method: 'straight_line_monthly',
          schedule_basis: 'documented', source_type: 'ap_invoice', source_id: it.evidence.invoice_id, source_journal_entry_id: posted.DEFER.id, record_ownership: 'association_record',
          explanation: `${it.evidence.vendor} invoice ${it.evidence.invoice_number} bills service ${s.period_start} to ${s.period_end}; booked ${it.evidence.original_posting_date} (${it.evidence.original_reference}); deferred by ${posted.DEFER.reference}.`,
          created_by: actor }).select('id, status').single(), 'draft schedule');
      }
      if (sched.status === 'draft') {
        // The database requires who approved and when (migration 466); it is the signed-in owner.
        await must(supabase.from('recognition_schedules').update({ status: 'active', approved_by: approver, approved_at: new Date().toISOString() }).eq('id', sched.id).eq('status', 'draft').select('id'), 'approve schedule');
      }
      const today = day(new Date().toISOString());
      const done = new Set((await must(supabase.from('recognition_postings').select('period_month, kind, reversed_by_posting_id').eq('schedule_id', sched.id), 'postings')).filter((p) => p.kind === 'recognition' && !p.reversed_by_posting_id).map((p) => day(p.period_month)));
      res.schedule_id = sched.id; res.recognized = [];
      for (const m of s.months) {
        if (m.month > today || done.has(m.month)) continue;
        const { data: pid, error } = await supabase.rpc('post_recognition_period', { p_schedule_id: sched.id, p_period_month: m.month, p_actor: `${actor}; approved by ${approver}`, p_posting_date: m.month });
        if (error) throw Object.assign(new Error(`recognition ${it.label} ${ym(m.month)}: ${error.message}`), { partial: [...out, res] });
        res.recognized.push({ month: m.month, posting_id: pid });
      }
    }
    out.push(res);
  }
  return { posted: out, not_approved: all.filter((p) => !inc.has(p.id)).map((p) => p.id) };
}

module.exports = { buildProposals, loadFacts, preview, postApproved, expenseByAccount, lineServiceMonth };
