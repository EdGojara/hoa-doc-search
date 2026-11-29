// ============================================================================
// lib/accounting/expense_postings.js  (Ed 2026-11-29: accrued / prepaid expense subsidiary ledgers)
// ----------------------------------------------------------------------------
// How the existing posting paths write the accrued-expense and prepaid-expense subsidiary detail
// (migration 609) once an association's account is a control account. One place, used by AP intake
// (ap_engine.createInvoice / accrueInvoice), the cutoff runs and the direct-payment clearing; Kat's
// journal-entry runs name the item or schedule themselves. Nothing here posts on its own except
// clearAccrualByPayment, which posts through the engine.
//
//   invoice clears its accrual   an invoice's expense line whose vendor, expense account and service period
//       match exactly one open accrual item: the line becomes Dr accrued expenses (the item's open balance,
//       kind accrual_invoice naming the invoice) and only the difference goes to expense (a debit when the
//       invoice is more than the estimate, a credit when it is less), so the expense is never counted twice
//       and the estimate difference is accounted for. Two or more possible items: nothing is cleared, the
//       bill is flagged for review (never a guess).
//   invoice coded to prepaid     a line on a prepaid-expense control account needs its recognition schedule:
//       one is created as a draft from the bill's coverage (service period) and named on the line; a bill
//       without a coverage period is refused with that reason (no prepaid balance without a schedule).
//   direct payment / draft       clearAccrualByPayment: Dr accrued expenses (kind accrual_payment) / Cr cash,
//       the difference to expense, through the engine.
// Before an account is registered these return the lines unchanged.
// ============================================================================
const day = (d) => String(d || '').slice(0, 10);
async function must(q, what) { const { data, error } = await q; if (error) throw new Error(`${what}: ${error.message}`); return data; }
const overlaps = (a1, a2, b1, b2) => day(a1) <= day(b2) && day(b1) <= day(a2);

async function expenseRegistry(supabase, community_id) {
  let data = null;
  try { const r = await supabase.from('gl_control_accounts').select('account_id, position').eq('community_id', community_id).in('position', ['accrued_expense', 'prepaid_expense']); if (!r.error) data = r.data; }
  catch (_) { data = null; }
  if (!data) return { accrued: new Set(), prepaid: new Set() };   // before migration 609, or no registry
  return { accrued: new Set((data || []).filter((r) => r.position === 'accrued_expense').map((r) => r.account_id)), prepaid: new Set((data || []).filter((r) => r.position === 'prepaid_expense').map((r) => r.account_id)) };
}

// Open accrual items (registered accounts) of a vendor, with their open balance.
async function openAccruals(supabase, { community_id, vendor_id }) {
  const items = await must(supabase.from('accrued_expense_items').select('id, account_id, vendor_id, expense_account_id, fund_id, service_period_start, service_period_end, original_amount_cents').eq('community_id', community_id).eq('vendor_id', vendor_id).limit(500), 'accrual items');
  if (!items.length) return [];
  const det = await must(supabase.from('gl_subledger_details').select('accrued_expense_item_id, amount_cents').in('accrued_expense_item_id', items.map((i) => i.id)).limit(5000), 'accrual detail');
  const bal = {}; for (const d of det) bal[d.accrued_expense_item_id] = (bal[d.accrued_expense_item_id] || 0) + Number(d.amount_cents);
  return items.map((i) => ({ ...i, open_cents: -(bal[i.id] || 0) })).filter((i) => i.open_cents > 0);
}

/** PURE. Rewrite an invoice's expense debit lines to clear matching open accruals. */
function clearingLines({ lines, items, invoice_id, service_period_start, service_period_end, invoice_date }) {
  const out = []; const cleared = []; const review = [];
  const ps = service_period_start || null; const pe = service_period_end || service_period_start || null;
  for (const l of lines) {
    if (!(Number(l.debit_cents) > 0)) { out.push(l); continue; }
    const cands = items.filter((i) => i.expense_account_id === l.account_id && (ps ? overlaps(i.service_period_start, i.service_period_end, ps, pe) : (invoice_date && day(i.service_period_start) <= day(invoice_date))) && !cleared.some((c) => c.item_id === i.id));
    if (!cands.length) { out.push(l); continue; }
    if (cands.length > 1 || !ps) { review.push({ account_id: l.account_id, items: cands.map((c) => c.id), why: !ps ? 'the bill names no service period, so the accrual it settles is not identified exactly' : `${cands.length} open accruals of this vendor and account overlap the bill's service period` }); out.push(l); continue; }
    const it = cands[0]; const amt = Number(l.debit_cents); const diff = amt - it.open_cents;
    out.push({ account_id: it.account_id, debit_cents: it.open_cents, credit_cents: 0, memo: `Clears accrual ${day(it.service_period_start)} to ${day(it.service_period_end)}${l.memo ? `; ${l.memo}` : ''}`.slice(0, 300), vendor_id: l.vendor_id || it.vendor_id,
      ...(it.fund_id ? { fund_id: it.fund_id } : {}), accrual: { item_id: it.id, kind: 'accrual_invoice', ap_invoice_id: invoice_id, evidence: { basis: 'the invoice for the accrued service: same vendor, expense account and service period', accrued_cents: it.open_cents, invoice_cents: amt } } });
    if (diff > 0) out.push({ ...l, debit_cents: diff, credit_cents: 0, memo: `Invoice above the accrued estimate${l.memo ? `; ${l.memo}` : ''}`.slice(0, 300) });
    else if (diff < 0) out.push({ ...l, debit_cents: 0, credit_cents: -diff, memo: `Invoice below the accrued estimate${l.memo ? `; ${l.memo}` : ''}`.slice(0, 300) });
    cleared.push({ item_id: it.id, account_id: l.account_id, accrued_cents: it.open_cents, invoice_cents: amt, difference_cents: diff });
  }
  return { lines: out, cleared, review };
}

/**
 * The accrued / prepaid detail an invoice's accrual lines carry (registered accounts only).
 * inv: { id, community_id, vendor_id, vendor_invoice_number, invoice_date, service_period_start, service_period_end, total_cents }
 */
async function invoiceExpenseLines(supabase, inv, lines, { actor = 'ap_engine' } = {}) {
  const reg = await expenseRegistry(supabase, inv.community_id);
  if (!reg.accrued.size && !reg.prepaid.size) return { lines, cleared: [], review: [], schedules: [] };
  let work = lines; let cleared = []; let review = [];
  if (reg.accrued.size && inv.vendor_id) {
    const items = (await openAccruals(supabase, { community_id: inv.community_id, vendor_id: inv.vendor_id })).filter((i) => reg.accrued.has(i.account_id));
    if (items.length) ({ lines: work, cleared, review } = clearingLines({ lines, items, invoice_id: inv.id, service_period_start: inv.service_period_start, service_period_end: inv.service_period_end, invoice_date: inv.invoice_date }));
  }
  const schedules = [];
  const out = [];
  for (const l of work) {
    if (!reg.prepaid.has(l.account_id) || l.prepaid) { out.push(l); continue; }
    if (!(Number(l.debit_cents) > 0)) throw Object.assign(new Error('a credit to a prepaid-expense account on an invoice is not supported; correct the coding'), { code: 'invalid_state' });
    if (!inv.service_period_start || !inv.service_period_end) throw Object.assign(new Error('prepaid_needs_coverage: a bill coded to prepaid expenses needs its coverage period (service period start and end) so its recognition schedule can be recorded'), { code: 'invalid_state' });
    const s = await draftPrepaidSchedule(supabase, { community_id: inv.community_id, balance_account_id: l.account_id, recognition_account_id: l.recognition_account_id || null, amount_cents: Number(l.debit_cents),
      period_start: inv.service_period_start, period_end: inv.service_period_end, description: `Prepaid: invoice ${inv.vendor_invoice_number || ''} (${day(inv.service_period_start)} to ${day(inv.service_period_end)})`.trim(),
      source_type: 'ap_invoice', source_id: inv.id, source_document_id: inv.source_document_id || null, actor });
    schedules.push(s);
    out.push({ ...l, prepaid: { schedule_id: s.id, kind: 'prepaid_expenditure', evidence: { basis: 'the invoice and its coverage period', invoice_id: inv.id } } });
  }
  return { lines: out, cleared, review, schedules };
}

// A draft prepaid_expense recognition schedule (straight-line monthly over the coverage); approved by a person.
async function draftPrepaidSchedule(supabase, o) {
  const { data: bal } = await supabase.from('chart_of_accounts').select('id, account_number').eq('id', o.balance_account_id).maybeSingle();
  const startMonth = `${day(o.period_start).slice(0, 7)}-01`;
  const [y1, m1] = day(o.period_start).split('-').map(Number); const [y2, m2] = day(o.period_end).split('-').map(Number);
  const term = Math.max(1, (y2 * 12 + m2) - (y1 * 12 + m1) + 1);
  if (!o.recognition_account_id) throw Object.assign(new Error('prepaid_needs_expense_account: name the expense account the prepaid is recognized into'), { code: 'invalid_state' });
  const row = { community_id: o.community_id, schedule_type: 'prepaid_expense', description: String(o.description).slice(0, 300), balance_account_number: bal && bal.account_number, balance_account_id: o.balance_account_id,
    recognition_account_id: o.recognition_account_id, recognize_amount_cents: o.amount_cents, start_month: startMonth, term_months: term, monthly_amount_cents: Math.round(o.amount_cents / term),
    period_start: day(o.period_start), period_end: day(o.period_end), status: 'draft', recognition_method: 'straight_line_monthly', schedule_basis: 'documented',
    source_type: o.source_type, source_id: o.source_id || null, source_document_id: o.source_document_id || null, record_ownership: 'association_record', created_by: o.actor };
  return must(supabase.from('recognition_schedules').insert(row).select('id, status').single(), 'draft prepaid schedule');
}

/** Clear an accrual against a direct payment or automatic draft, through the engine. */
async function clearAccrualByPayment(supabase, { community_id, item_id, cash_account_id, amount_cents, posting_date, actor, evidence, bank_transaction_id = null, postJE = null }) {
  if (!item_id || !cash_account_id || !posting_date) throw Object.assign(new Error('the accrual item, the cash account and the date are required'), { code: 'invalid_input' });
  if (!evidence || typeof evidence !== 'object' || !Object.keys(evidence).length) throw Object.assign(new Error('the evidence (the payment or draft it was checked against) is required'), { code: 'invalid_input' });
  const it = (await must(supabase.from('accrued_expense_items').select('*').eq('id', item_id).eq('community_id', community_id).limit(1), 'accrual item'))[0];
  if (!it) throw Object.assign(new Error('accrual item not found'), { code: 'not_found' });
  const open = (await openAccruals(supabase, { community_id, vendor_id: it.vendor_id })).find((x) => x.id === item_id);
  if (!open) throw Object.assign(new Error('the accrual item is already cleared'), { code: 'invalid_state' });
  const paid = Number(amount_cents); if (!Number.isInteger(paid) || paid <= 0) throw Object.assign(new Error('amount_cents must be a positive number of cents'), { code: 'invalid_input' });
  const diff = paid - open.open_cents;
  const lines = [
    { account_id: it.account_id, debit_cents: open.open_cents, credit_cents: 0, memo: `Clears accrual ${day(it.service_period_start)} to ${day(it.service_period_end)} against the payment`, vendor_id: it.vendor_id, ...(it.fund_id ? { fund_id: it.fund_id } : {}),
      accrual: { item_id, kind: 'accrual_payment', evidence: { ...evidence, bank_transaction_id } } },
    ...(diff > 0 ? [{ account_id: it.expense_account_id, debit_cents: diff, credit_cents: 0, memo: 'Payment above the accrued estimate', vendor_id: it.vendor_id }] : []),
    ...(diff < 0 ? [{ account_id: it.expense_account_id, debit_cents: 0, credit_cents: -diff, memo: 'Payment below the accrued estimate', vendor_id: it.vendor_id }] : []),
    { account_id: cash_account_id, debit_cents: 0, credit_cents: paid, memo: 'Direct payment of an accrued expense', vendor_id: it.vendor_id },
  ];
  const post = postJE || require('./posting').postJournalEntry;
  const r = await post({ community_id, posting_date: day(posting_date), source_module: 'payment_intake', source_reference: bank_transaction_id ? `bank:${bank_transaction_id}` : `accrual-payment:${item_id}`,
    description: `Direct payment clears the accrual (${day(it.service_period_start)} to ${day(it.service_period_end)})`, created_by: actor, lines });
  return { cleared: true, item_id, accrued_cents: open.open_cents, paid_cents: paid, difference_cents: diff, reference: r && r.entry && r.entry.reference };
}

module.exports = { expenseRegistry, openAccruals, clearingLines, invoiceExpenseLines, draftPrepaidSchedule, clearAccrualByPayment };
