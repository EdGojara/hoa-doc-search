// ============================================================================
// lib/accounting/vendor_activity.js  (Ed 2026-11-29: vendor subsidiary ledger and transaction history)
// ----------------------------------------------------------------------------
// Ed: "account for every vendor invoice from initial receipt through accounting recognition, payment
// and bank clearance ... reconcile vendor activity from beginning balance through invoices, credits,
// payments and ending balance, with full drill-down to supporting records ... Historical information
// that is unavailable should be identified as such, not invented."
//
// A READ MODEL. No new ledger, no table, nothing posts. Every fact comes from the record that owns it:
//   receipt / source document   ap_invoices (received_at, intake_method, intake_source_ref, source_document_id,
//                               source_storage_path), ap_invoice_documents, ap_intake_exceptions (never a bill)
//   recording                   the posting journal entry; conversion NEUT / REPOST / RECLASS entries;
//                               gl_subledger_details (payable detail); ap_invoice_restorations
//   coding                      ap_invoice_lines / coded account -> chart_of_accounts (fund via account_funds)
//   accruals / prepaids         the 609 subsidiary ledgers (lib/accounting/expense_subledgers)
//   approvals                   ap_invoices.status + ap_invoice_approvals
//   payments / credits          ap_payments + ap_payment_applications (vendor credits: ap_payments.vendor_credit_id,
//                               ap_vendor_credits), ap_payment_attachments, ap_records_only_closeouts
//   bank clearance              saved bank reconciliations (bank_reconciliation_items: gl_ref = the entry,
//                               bank_transaction_id), operator clearing (bank_rec_clearing), entries that name
//                               their bank line (source_reference bankrec:<id>) -> bank_statement_transactions
//   not through AP              journal lines that name the vendor and move cash without an AP payment
//                               (autodrafts, card purchases, bank-rec entries, conversion history)
// The balance rule is lib/accounting/ap_as_of (the same rule as close control AP-01), so the rollforward and the
// close can never disagree. A field with no source is { available: false, why }, never inferred.
// ============================================================================
const { fetchAllQuery } = require('../db/fetch_all');
const ASOF = require('./ap_as_of');

const day = (v) => (v ? String(v).slice(0, 10) : null);
const NA = (why) => ({ available: false, why });
const money = (c) => `$${(Number(c || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const dayBefore = (d) => { const t = new Date(`${day(d)}T12:00:00Z`); t.setUTCDate(t.getUTCDate() - 1); return t.toISOString().slice(0, 10); };
const daysBetween = (a, b) => Math.round((Date.parse(`${day(b)}T12:00:00Z`) - Date.parse(`${day(a)}T12:00:00Z`)) / 864e5);
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const STOP = new Set(['the', 'inc', 'llc', 'co', 'company', 'corp', 'of', 'and', 'services', 'service', 'ltd', 'lp', 'texas', 'tx', 'group', 'houston', 'pllc', 'dba',
  'management', 'association', 'assn', 'utilities', 'utility', 'district', 'water', 'systems', 'solutions', 'enterprises', 'international', 'america', 'pool', 'pools', 'check', 'payment', 'purchase']);
const nameTokens = (s) => norm(s).split(' ').filter((t) => t.length >= 4 && !STOP.has(t));
const MISSING_TABLE = /does not exist|schema cache|relation .* does not exist|PGRST20[25]/i;
const CARD = /\b(pos|debit card|card purchase|purchase|visa|mastercard|chkcard|checkcard)\b/i;
const DRAFT = /\b(ach|autopay|auto pay|draft|debit|epay|e-pay|online pmt|bill pay|billpay|web pmt)\b/i;

async function rows(build, what, { optional = false } = {}) {
  try { return await fetchAllQuery(build); }
  catch (e) { if (optional && MISSING_TABLE.test(e.message || '')) return null; throw new Error(`${what}: ${e.message}`); }
}
async function inChunks(ids, fn, size = 150) {
  const out = []; const u = [...new Set(ids.filter(Boolean))];
  for (let i = 0; i < u.length; i += size) out.push(...await fn(u.slice(i, i + size)));
  return out;
}

// ---------------------------------------------------------------------------------- facts
/** Everything the read model needs for one association (optionally one vendor). Read-only. */
async function loadFacts(supabase, communityId, { vendorId = null, withExpense = true } = {}) {
  const { data: community, error: ce } = await supabase.from('communities').select('id, name, gl_cutover_date, books_of_record').eq('id', communityId).single();
  if (ce) throw new Error(`community: ${ce.message}`);
  const byV = (q) => (vendorId ? q.eq('vendor_id', vendorId) : q);
  const coa = await rows(() => supabase.from('chart_of_accounts').select('id, account_number, account_name, account_type, account_subtype, fund_id, is_summary').eq('community_id', communityId), 'accounts');
  const funds = await rows(() => supabase.from('account_funds').select('id, fund_code').eq('community_id', communityId), 'funds', { optional: true }) || [];
  const jes = await rows(() => supabase.from('journal_entries').select('id, reference, posting_date, status, reverses_je_id, void_reversal_je_id, source_module, source_reference, description, prior_period_through, source_document_id').eq('community_id', communityId), 'journal entries');
  const invoices = await rows(() => byV(supabase.from('ap_invoices').select('id, community_id, vendor_id, vendor_invoice_number, invoice_date, due_date, total_cents, amount_paid_cents, status, posting_journal_entry_id, received_at, intake_method, intake_source_ref, source_document_id, source_storage_path, source_filename, coded_gl_account_id, service_period_start, service_period_end, approved_at, paid_at, voided_at, voided_reason, cutover_review, needs_review, duplicate_of_invoice_id, is_ach_autopay, created_at').eq('community_id', communityId)), 'bills');
  const invIds = invoices.map((i) => i.id);
  const lines = await inChunks(invIds, (ids) => rows(() => supabase.from('ap_invoice_lines').select('id, invoice_id, line_number, description, amount_cents, gl_account_id').in('invoice_id', ids), 'bill lines'));
  const approvals = await inChunks(invIds, (ids) => rows(() => supabase.from('ap_invoice_approvals').select('id, invoice_id, action, user_name, amount_at_time_cents, notes, created_at').in('invoice_id', ids), 'approvals'));
  const documents = await inChunks(invIds, (ids) => rows(() => supabase.from('ap_invoice_documents').select('id, invoice_id, library_document_id, kind, label, storage_path, file_name, added_at').in('invoice_id', ids), 'bill documents', { optional: true }).then((r) => r || []));
  const payments = await rows(() => byV(supabase.from('ap_payments').select('id, community_id, vendor_id, payment_date, amount_cents, payment_method, check_number, bank_account_id, posting_journal_entry_id, status, voided_at, voided_reason, notes, vendor_credit_id').eq('community_id', communityId)), 'payments');
  const applications = await inChunks([...invIds], (ids) => rows(() => supabase.from('ap_payment_applications').select('id, payment_id, invoice_id, applied_cents, applied_at').in('invoice_id', ids), 'applications'));
  const credits = await rows(() => byV(supabase.from('ap_vendor_credits').select('id, vendor_id, credit_reference, credit_date, amount_cents, reason').eq('community_id', communityId)), 'vendor credits', { optional: true }) || [];
  const restorations = await rows(() => supabase.from('ap_invoice_restorations').select('id, invoice_id, restoring_journal_entry_id, voided_journal_entry_id, voided_reason, actor, reason, created_at').eq('community_id', communityId), 'restorations', { optional: true }) || [];
  const attachments = await rows(() => supabase.from('ap_payment_attachments').select('id, payment_id, journal_entry_id, journal_entry_line_id, actor, reason, created_at').eq('community_id', communityId), 'payment attachments', { optional: true }) || [];
  const closeouts = await rows(() => supabase.from('ap_records_only_closeouts').select('id, invoice_id, payment_ids, correcting_je_id, journal_entry_ids, actor, reason, created_at').eq('community_id', communityId), 'records-only closeouts', { optional: true }) || [];
  const intake = await rows(() => supabase.from('ap_intake_exceptions').select('id, reason, status, vendor_name, invoice_number, total_cents, invoice_date, suggested_vendor_id, resolved_invoice_id, storage_path, intake_source_ref, created_at').eq('community_id', communityId), 'intake exceptions', { optional: true }) || [];
  // the AP control account (the registry's payable account), its lines and their detail
  const apAcct = coa.filter((a) => !a.is_summary && ['20100', '2000'].includes(String(a.account_number))).sort((a) => (a.account_number === '20100' ? -1 : 1))[0] || null;
  const apLines = apAcct ? await rows(() => supabase.from('journal_entry_lines').select('id, journal_entry_id, account_id, debit_cents, credit_cents, vendor_id, memo, journal_entries!inner(community_id)').eq('account_id', apAcct.id).eq('journal_entries.community_id', communityId), 'AP lines') : [];
  const payable = await rows(() => supabase.from('gl_subledger_details').select('id, journal_entry_id, journal_entry_line_id, kind, ap_invoice_id, amount_cents').eq('community_id', communityId).eq('position', 'payable'), 'payable detail', { optional: true }) || [];
  // lines naming a vendor (any account) and every line of those entries (cash side of a disbursement)
  const vendorLines = await rows(() => { let q = supabase.from('journal_entry_lines').select('id, journal_entry_id, account_id, debit_cents, credit_cents, vendor_id, memo, journal_entries!inner(community_id)').eq('journal_entries.community_id', communityId).not('vendor_id', 'is', null); if (vendorId) q = q.eq('vendor_id', vendorId); return q; }, 'vendor lines');
  const entryLines = await inChunks([...vendorLines.map((l) => l.journal_entry_id), ...invoices.map((i) => i.posting_journal_entry_id)], (ids) => rows(() => supabase.from('journal_entry_lines').select('id, journal_entry_id, account_id, debit_cents, credit_cents, vendor_id, memo').in('journal_entry_id', ids), 'entry lines'), 100);
  // bank
  const bankAccounts = await rows(() => supabase.from('bank_accounts').select('id, account_nickname, account_last4, gl_account_number').eq('community_id', communityId), 'bank accounts');
  const imports = await rows(() => supabase.from('bank_statement_imports').select('id, bank_account_id, statement_period_start, statement_period_end, source_filename, status').eq('community_id', communityId), 'bank statements');
  const bankTxns = await inChunks(imports.map((i) => i.id), (ids) => rows(() => supabase.from('bank_statement_transactions').select('id, bank_statement_import_id, posting_date, amount_cents, description, check_number, transaction_type').in('bank_statement_import_id', ids), 'bank lines'), 50);
  const recs = await rows(() => supabase.from('bank_reconciliations').select('id, bank_account_id, period_end, status').eq('community_id', communityId), 'bank reconciliations');
  const recItems = await inChunks(recs.filter((r) => r.status !== 'voided').map((r) => r.id), (ids) => rows(() => supabase.from('bank_reconciliation_items').select('id, reconciliation_id, category, gl_ref, bank_transaction_id, match_method, check_number').in('reconciliation_id', ids).eq('category', 'matched'), 'bank reconciliation items'), 50);
  const clearing = await rows(() => supabase.from('bank_rec_clearing').select('id, bank_account_id, side, source_id, status, match_group, updated_at').eq('community_id', communityId), 'bank clearing', { optional: true }) || [];
  // vendors named anywhere
  const vIds = [...new Set([...invoices, ...payments, ...credits, ...vendorLines].map((r) => r.vendor_id).concat(intake.map((x) => x.suggested_vendor_id)).filter(Boolean))];
  const vendors = await inChunks(vIds, (ids) => rows(() => supabase.from('vendors').select('id, name, dba, payee_name, auto_pay_ach, category').in('id', ids), 'vendors'));
  let expense = null;
  if (withExpense) {
    try { const X = require('./expense_subledgers'); expense = { facts: await X.loadFacts(supabase, communityId) }; }
    catch (e) { expense = { error: e.message }; }
  }
  return { community, coa, funds, jes, invoices, lines, approvals, documents, payments, applications, credits, restorations, attachments, closeouts, intake, apAcct, apLines, payable, vendorLines, entryLines, bankAccounts, imports, bankTxns, recs, recItems, clearing, vendors, expense, vendorId };
}

// ---------------------------------------------------------------------------------- the read model
/**
 * PURE. The vendor subsidiary ledger of one association for [from, to]:
 *   { community, period, vendors: [{ vendor, rollforward, invoices, disbursements }], control, exceptions, summary }
 */
function build(F, { from, to, today = null }) {
  if (!from || !to || from > to) throw Object.assign(new Error('from and to (YYYY-MM-DD, from <= to) are required'), { code: 'invalid_input' });
  const begin = dayBefore(from);
  const jesById = Object.fromEntries(F.jes.map((j) => [j.id, j]));
  const jeByRef = Object.fromEntries(F.jes.map((j) => [j.reference, j]));
  const acct = Object.fromEntries(F.coa.map((a) => [a.id, a]));
  const fund = Object.fromEntries((F.funds || []).map((f) => [f.id, f]));
  const vendorById = Object.fromEntries(F.vendors.map((v) => [v.id, v]));
  const cutover = day(F.community.gl_cutover_date);
  const counted = (je) => !!je && (je.status === 'posted' || (je.status === 'voided' && !!je.void_reversal_je_id));
  const jeRef = (id) => { const j = jesById[id]; return j ? { id: j.id, reference: j.reference, posting_date: day(j.posting_date), status: j.status, source_module: j.source_module } : null; };

  // payments: their void date is the posting date of their GL void reversal (as loadOpenApAsOf)
  const payments = F.payments.map((p) => { const pj = p.posting_journal_entry_id && jesById[p.posting_journal_entry_id]; const rv = pj && pj.void_reversal_je_id && jesById[pj.void_reversal_je_id]; return { ...p, void_date: rv ? rv.posting_date : null }; });
  const payById = Object.fromEntries(payments.map((p) => [p.id, p]));
  const appsByInv = {}; const appsByPay = {};
  for (const a of F.applications) { (appsByInv[a.invoice_id] = appsByInv[a.invoice_id] || []).push(a); (appsByPay[a.payment_id] = appsByPay[a.payment_id] || []).push(a); }
  const { invoiceDates } = ASOF.apTimeline({ invoices: F.invoices, jesById, cutoverDate: cutover });
  const paidAt = (invId, d) => (appsByInv[invId] || []).filter((a) => ASOF.paymentCounts(payById[a.payment_id], d)).reduce((t, a) => t + Number(a.applied_cents || 0), 0);

  // ---- bank clearance: saved reconciliations, operator clearing, entries naming their bank line
  const txnById = Object.fromEntries(F.bankTxns.map((t) => [t.id, t]));
  const recById = Object.fromEntries(F.recs.map((r) => [r.id, r]));
  const clearByJe = {}; const matchedTxn = new Set();
  const setClear = (jeId, txnId, via) => { if (!jeId || !txnById[txnId]) return; matchedTxn.add(txnId); if (!clearByJe[jeId]) clearByJe[jeId] = { txn: txnById[txnId], via }; };
  for (const it of F.recItems) {
    if (!it.bank_transaction_id) continue;
    matchedTxn.add(it.bank_transaction_id);
    for (const ref of String(it.gl_ref || '').split(',').map((x) => x.trim()).filter(Boolean)) {
      const je = jeByRef[ref]; const r = recById[it.reconciliation_id];
      if (je) setClear(je.id, it.bank_transaction_id, `bank reconciliation ${r ? day(r.period_end) : ''} (${it.match_method || 'matched'})`.trim());
    }
  }
  const lineJe = Object.fromEntries([...F.apLines, ...F.entryLines].map((l) => [l.id, l.journal_entry_id]));
  const groups = {};
  for (const c of F.clearing) if (c.status === 'cleared' && c.match_group) (groups[c.match_group] = groups[c.match_group] || []).push(c);
  for (const g of Object.values(groups)) { const banks = g.filter((c) => c.side === 'bank'); for (const c of g.filter((x) => x.side === 'gl')) for (const b of banks) setClear(lineJe[c.source_id], b.source_id, 'cleared by the operator on the bank reconciliation worksheet'); }
  for (const c of F.clearing) if (c.side === 'bank' && c.status === 'cleared') matchedTxn.add(c.source_id);
  for (const j of F.jes) { const m = /^bankrec:([^:]+)/.exec(j.source_reference || ''); if (m) setClear(j.id, m[1], 'the entry was recorded from this bank line'); }
  const clearance = (jeId) => {
    const c = jeId && clearByJe[jeId];
    if (!c) return NA(jeId ? 'not cleared in a saved bank reconciliation, an operator clearing, or a bank-line entry' : 'no journal entry to clear');
    return { cleared_date: day(c.txn.posting_date), bank_transaction_id: c.txn.id, bank_description: c.txn.description, bank_amount_cents: Number(c.txn.amount_cents), check_number: c.txn.check_number || null, via: c.via };
  };

  // ---- coding and fund
  const codingOf = (inv) => {
    const ls = F.lines.filter((l) => l.invoice_id === inv.id && l.gl_account_id);
    const parts = ls.length ? ls.map((l) => ({ account_id: l.gl_account_id, amount_cents: Number(l.amount_cents || 0), source: 'bill line' }))
      : inv.coded_gl_account_id ? [{ account_id: inv.coded_gl_account_id, amount_cents: Number(inv.total_cents), source: 'bill coding' }]
        : (() => { const je = inv.posting_journal_entry_id; const dl = F.entryLines.filter((l) => l.journal_entry_id === je && Number(l.debit_cents) > 0 && (!F.apAcct || l.account_id !== F.apAcct.id)); return dl.map((l) => ({ account_id: l.account_id, amount_cents: Number(l.debit_cents), source: 'posting entry' })); })();
    if (!parts.length) return { accounts: NA('no coded account on the bill, its lines, or its posting entry'), fund: NA('no coded account') };
    const accounts = parts.map((p) => { const a = acct[p.account_id] || {}; return { account_number: a.account_number || null, account_name: a.account_name || null, amount_cents: p.amount_cents, source: p.source, fund: a.fund_id && fund[a.fund_id] ? fund[a.fund_id].fund_code : null }; });
    const fs = [...new Set(accounts.map((a) => a.fund).filter(Boolean))];
    return { accounts, fund: fs.length ? fs.join(', ') : NA('the coded account carries no fund') };
  };

  // ---- accruals / prepaid schedules (609)
  let expInv = null; let expErr = null;
  if (F.expense && F.expense.facts) { try { expInv = require('./expense_subledgers').invariant(F.expense.facts, to); } catch (e) { expErr = e.message; } } else if (F.expense && F.expense.error) expErr = F.expense.error;

  // ---- entries that belong to an invoice or payment (everything else on AP control is GL-only activity)
  const invoiceJes = {};
  const tag = (jeId, invId, role) => { if (jeId) (invoiceJes[jeId] = invoiceJes[jeId] || []).push({ invoice_id: invId, role }); };
  for (const inv of F.invoices) {
    const pj = inv.posting_journal_entry_id && jesById[inv.posting_journal_entry_id];
    if (pj) { tag(pj.id, inv.id, 'recorded'); if (pj.void_reversal_je_id) tag(pj.void_reversal_je_id, inv.id, 'void reversal'); }
  }
  for (const j of F.jes) {
    if (/^CONV-.*-NEUT-/.test(j.reference || '') && j.reverses_je_id && invoiceJes[j.reverses_je_id]) for (const t of invoiceJes[j.reverses_je_id]) tag(j.id, t.invoice_id, 'conversion neutralization');
    if (/^CONV-.*-(REPOST|RECLASS)-/.test(j.reference || '') && j.source_reference && invoiceJes[j.source_reference]) for (const t of invoiceJes[j.source_reference]) tag(j.id, t.invoice_id, 'conversion re-post');
  }
  // an earlier posting of the same bill (re-posted), and its convenience-fee entry, name the bill in source_reference
  const invIdSet = new Set(F.invoices.map((i) => i.id));
  for (const j of F.jes) { const m = /^(?:convfee:)?([0-9a-f-]{36})$/.exec(j.source_reference || ''); if (j.source_module === 'ap_invoice' && m && invIdSet.has(m[1]) && !(invoiceJes[j.id] || []).some((t) => t.invoice_id === m[1])) { tag(j.id, m[1], /^convfee:/.test(j.source_reference) ? 'convenience fee' : 'earlier posting'); if (j.void_reversal_je_id) tag(j.void_reversal_je_id, m[1], 'void reversal of an earlier posting'); } }
  for (const r of F.restorations) { tag(r.restoring_journal_entry_id, r.invoice_id, 'restored (voided in error)'); }
  for (const c of F.closeouts) { tag(c.correcting_je_id, c.invoice_id, 'records-only close-out'); for (const id of c.journal_entry_ids || []) tag(id, c.invoice_id, 'records-only close-out'); }
  for (const d of F.payable) if (d.ap_invoice_id && d.journal_entry_id && !(invoiceJes[d.journal_entry_id] || []).some((t) => t.invoice_id === d.ap_invoice_id)) tag(d.journal_entry_id, d.ap_invoice_id, d.kind === 'ap_payment' ? 'payment (subsidiary detail)' : 'AP detail');
  const paymentJes = new Set(); for (const p of payments) { if (p.posting_journal_entry_id) { paymentJes.add(p.posting_journal_entry_id); const pj = jesById[p.posting_journal_entry_id]; if (pj && pj.void_reversal_je_id) paymentJes.add(pj.void_reversal_je_id); } }
  const attachedLine = new Set(F.attachments.map((a) => a.journal_entry_line_id));
  const detailByLine = {}; for (const d of F.payable) detailByLine[d.journal_entry_line_id] = (detailByLine[d.journal_entry_line_id] || 0) + Number(d.amount_cents);

  // ---- per invoice lifecycle
  const restByInv = {}; for (const r of F.restorations) (restByInv[r.invoice_id] = restByInv[r.invoice_id] || []).push(r);
  const isCash = (a) => !!a && (a.account_subtype === 'cash' || /^10\d\d/.test(String(a.account_number || '')) || F.bankAccounts.some((b) => String(b.gl_account_number) === String(a.account_number)));
  const lifecycle = (inv) => {
    const d = invoiceDates[inv.id] || {};
    const pj = inv.posting_journal_entry_id ? jesById[inv.posting_journal_entry_id] : null;
    const docs = F.documents.filter((x) => x.invoice_id === inv.id).map((x) => ({ kind: x.kind || 'document', library_document_id: x.library_document_id, storage_path: x.storage_path, file_name: x.file_name }));
    if (inv.source_document_id) docs.unshift({ kind: 'source', library_document_id: inv.source_document_id, storage_path: inv.source_storage_path || null, file_name: inv.source_filename || null });
    else if (inv.source_storage_path) docs.unshift({ kind: 'source', library_document_id: null, storage_path: inv.source_storage_path, file_name: inv.source_filename || null });
    const isConv = !!(pj && /^CONV-/.test(pj.reference || ''));
    const apps = (appsByInv[inv.id] || []).map((a) => {
      const p = payById[a.payment_id] || {};
      const credit = p.vendor_credit_id ? (F.credits.find((c) => c.id === p.vendor_credit_id) || { id: p.vendor_credit_id }) : null;
      const pjRef = jeRef(p.posting_journal_entry_id);
      return { payment_id: p.id, kind: credit ? 'vendor credit' : 'payment', payment_date: day(p.payment_date), method: p.payment_method || null, applied_cents: Number(a.applied_cents || 0), payment_amount_cents: Number(p.amount_cents || 0),
        reference: p.check_number ? `check ${p.check_number}` : credit ? `credit ${credit.credit_reference || credit.id}` : pjRef ? `${p.payment_method || 'payment'} ${pjRef.reference}` : NA('no check number or payment entry'),
        status: p.status, voided: p.status === 'voided' ? { date: day(p.void_date || p.voided_at), reason: p.voided_reason || null } : null,
        journal_entry: pjRef || (/^hist-import:/.test(p.notes || '') ? NA('historical payment imported from the prior system; it has no trustEd journal entry') : NA('no journal entry recorded for this payment')),
        bank: p.payment_method === 'vendor_credit' || credit ? NA('a vendor credit does not clear the bank') : clearance(p.posting_journal_entry_id),
        attached: F.attachments.some((x) => x.payment_id === p.id) ? 'attached to an existing GL payment (nothing re-posted)' : null };
    });
    const bal = ASOF.invoiceBalanceAsOf(inv, invoiceDates, paidAt(inv.id, to), to);
    const accruals = expInv ? expInv.items.filter((i) => i.applications.some((x) => x.ap_invoice_id === inv.id) || (i.vendor_id === inv.vendor_id && inv.service_period_start && i.service_period_start && i.service_period_start <= day(inv.service_period_end || inv.service_period_start) && i.service_period_end >= day(inv.service_period_start)))
      .map((i) => ({ item_id: i.id, service_period: `${i.service_period_start} to ${i.service_period_end}`, original_cents: i.original_cents, open_cents: i.open_cents, link: i.applications.some((x) => x.ap_invoice_id === inv.id) ? 'cleared against this bill' : 'same vendor and service period (not cleared against this bill)', stale: i.stale, stale_reason: i.stale_reason }))
      : NA(expErr ? `the accrued / prepaid subsidiary ledgers could not be read: ${expErr}` : 'not loaded');
    const prepaids = expInv ? expInv.schedules.filter((s) => s.source && s.source.type === 'ap_invoice' && s.source.id === inv.id).map((s) => ({ schedule_id: s.id, description: s.description, status: s.status, total_cents: s.total_cents, recognized_cents: s.recognized_cents, unamortized_cents: s.unamortized_cents, coverage: s.coverage })) : NA('not loaded');
    const approvals = F.approvals.filter((x) => x.invoice_id === inv.id).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))).map((x) => ({ action: x.action, by: x.user_name || null, at: x.created_at, amount_cents: x.amount_at_time_cents == null ? null : Number(x.amount_at_time_cents), notes: x.notes || null }));
    const entries = Object.entries(invoiceJes).filter(([, ts]) => ts.some((t) => t.invoice_id === inv.id)).map(([id, ts]) => ({ ...jeRef(id), role: ts.filter((t) => t.invoice_id === inv.id).map((t) => t.role).join(', '),
      ap_detail_cents: F.payable.filter((x) => x.journal_entry_id === id && x.ap_invoice_id === inv.id).reduce((t, x) => t + Number(x.amount_cents), 0) })).filter((e) => e.id).sort((a, b) => String(a.posting_date).localeCompare(String(b.posting_date)));
    const coding = codingOf(inv);
    return {
      invoice_id: inv.id, vendor_id: inv.vendor_id, invoice_number: inv.vendor_invoice_number || NA('no invoice number on the bill'), invoice_date: day(inv.invoice_date) || NA('no invoice date'), due_date: day(inv.due_date),
      total_cents: Number(inv.total_cents || 0), status: inv.status,
      received: inv.received_at ? { date: day(inv.received_at), method: inv.intake_method || null } : isConv ? NA('opening bill carried from the prior system at the conversion; the receipt date is in the prior system') : NA('no received date recorded on the bill'),
      source_documents: docs.length ? docs : inv.intake_source_ref ? [{ kind: 'intake reference', reference: inv.intake_source_ref }] : [NA(isConv ? 'opening bill from the conversion; the original document is in the prior system' : 'no source document attached')],
      service_period: inv.service_period_start ? { start: day(inv.service_period_start), end: day(inv.service_period_end) || day(inv.service_period_start) } : NA('no service period on the bill'),
      expense_accounts: coding.accounts, fund: coding.fund,
      recorded: pj ? { journal_entry: jeRef(pj.id), effective_date: d.effective || null, prior_period_through: day(pj.prior_period_through) || null, conversion: isConv } : d.excluded ? NA(d.excluded) : NA('not recorded in the general ledger'),
      in_ap_from: d.effective || null, excluded: d.excluded || null,
      gl_entries: entries,
      accruals, prepaid_schedules: prepaids,
      approval: { status: inv.status, history: approvals.length ? approvals : NA(isConv ? 'approved in the prior system before the conversion' : 'no approval events recorded') },
      payments: apps,
      adjustments: [
        ...(inv.status === 'voided' ? [{ kind: 'void', date: d.void_date || day(inv.voided_at), reason: inv.voided_reason || null }] : []),
        ...(restByInv[inv.id] || []).map((r) => ({ kind: 'restored (voided in error)', date: day(r.created_at), restoring_entry: jeRef(r.restoring_journal_entry_id), voided_entry: jeRef(r.voided_journal_entry_id), by: r.actor, reason: r.reason })),
        ...F.closeouts.filter((c) => c.invoice_id === inv.id).map((c) => ({ kind: 'records-only close-out', date: day(c.created_at), entry: jeRef(c.correcting_je_id), by: c.actor, reason: c.reason })),
      ],
      open_cents: bal == null ? 0 : bal,
      prepayment_cents: bal == null && ASOF.billAfter(inv, invoiceDates, to) ? paidAt(inv.id, to) : 0,   // paid before the bill enters AP (a vendor credit at the end)
      in_ap_at_end: bal != null,
    };
  };

  // ---- non-AP disbursements: entries naming the vendor that move cash without an AP payment
  const linesByJe = {}; for (const l of F.entryLines) (linesByJe[l.journal_entry_id] = linesByJe[l.journal_entry_id] || []).push(l);
  const disb = [];
  const seenJe = new Set();
  for (const l of F.vendorLines) {
    const je = jesById[l.journal_entry_id];
    if (!je || seenJe.has(je.id + l.vendor_id) || paymentJes.has(je.id) || invoiceJes[je.id] || !counted(je)) continue;
    seenJe.add(je.id + l.vendor_id);
    const ls = linesByJe[je.id] || [];
    const cashOut = ls.filter((x) => isCash(acct[x.account_id])).reduce((t, x) => t + Number(x.credit_cents || 0) - Number(x.debit_cents || 0), 0);
    if (cashOut <= 0) continue;
    const toAp = ls.filter((x) => F.apAcct && x.account_id === F.apAcct.id).reduce((t, x) => t + Number(x.debit_cents || 0) - Number(x.credit_cents || 0), 0);
    const bank = clearance(je.id);
    const desc = `${bank.bank_description || ''} ${je.description || ''} ${l.memo || ''}`;
    const method = /^CONV-/.test(je.reference || '') ? 'historical conversion' : /^bankrec:/.test(je.source_reference || '') ? (CARD.test(desc) ? 'debit card' : DRAFT.test(desc) ? 'automatic draft / ACH' : 'bank entry') : CARD.test(desc) ? 'debit card' : DRAFT.test(desc) ? 'automatic draft / ACH' : 'direct GL payment';
    disb.push({ journal_entry: jeRef(je.id), vendor_id: l.vendor_id, date: day(je.posting_date), amount_cents: cashOut, method, description: je.description || l.memo || null,
      debits_ap_cents: toAp, ap_detail_cents: ls.filter((x) => F.apAcct && x.account_id === F.apAcct.id).reduce((t, x) => t + (detailByLine[x.id] || 0), 0),
      attached: ls.some((x) => attachedLine.has(x.id)), bank, invoice: NA('no bill names this disbursement') });
  }

  // ---- per vendor rollforward (the ap_as_of rule), ties GL AP control
  const vend = {};
  const V = (id) => (vend[id] = vend[id] || { vendor_id: id, vendor: vendorById[id] ? vendorById[id].name : NA('vendor record not found'), invoices: [], disbursements: [], rf: { beginning_cents: 0, invoices_cents: 0, credits_cents: 0, payments_cents: 0, payment_voids_cents: 0, voids_cents: 0, ending_cents: 0 } });
  const movements = [];
  // The vendor's position in one bill on a date (the ap_as_of rule): its open balance while it is in AP, or, before it
  // enters AP, minus the payments already applied to it (an unapplied prepayment that already debited AP control).
  const prepaidAt = (inv, d) => (ASOF.billAfter(inv, invoiceDates, d) ? -paidAt(inv.id, d) : null);
  for (const inv of F.invoices) {
    const lc = lifecycle(inv); V(inv.vendor_id).invoices.push(lc);
    const b0 = ASOF.invoiceBalanceAsOf(inv, invoiceDates, paidAt(inv.id, begin), begin); const b1 = ASOF.invoiceBalanceAsOf(inv, invoiceDates, paidAt(inv.id, to), to);
    const q0 = b0 == null ? prepaidAt(inv, begin) : null; const q1 = b1 == null ? prepaidAt(inv, to) : null;
    const rf = V(inv.vendor_id).rf;
    rf.beginning_cents += b0 != null ? b0 : (q0 || 0); rf.ending_cents += b1 != null ? b1 : (q1 || 0);
    const mv = (kind, cents, date, ref) => { if (!cents) return; movements.push({ vendor_id: inv.vendor_id, invoice_id: inv.id, invoice_number: inv.vendor_invoice_number || null, kind, cents, date, ref });
      rf[{ invoice: 'invoices_cents', void: 'voids_cents', payment: 'payments_cents', credit: 'credits_cents', payment_void: 'payment_voids_cents' }[kind]] += cents; };
    const ds = invoiceDates[inv.id] || {};
    if (b0 != null && b1 == null && q1 == null) { mv('void', -b0, ds.void_date, jeRef(inv.posting_journal_entry_id)); continue; }
    if (b0 == null && b1 != null) mv('invoice', Number(inv.total_cents), ds.effective, jeRef(inv.posting_journal_entry_id));
    // a payment moves the vendor's position when it enters it (in AP, or a prepayment) during the period, and back on
    // its void; one already counted at the beginning (in AP or as a prepayment) is in the beginning balance
    const in0 = b0 != null || q0 != null; const in1 = b1 != null || q1 != null;
    for (const a of appsByInv[inv.id] || []) { const p = payById[a.payment_id]; const c0 = in0 && ASOF.paymentCounts(p, begin); const c1 = in1 && ASOF.paymentCounts(p, to);
      if (c1 && !c0) mv(p.vendor_credit_id ? 'credit' : 'payment', -Number(a.applied_cents), day(p.payment_date), jeRef(p.posting_journal_entry_id));
      if (c0 && !c1) mv('payment_void', Number(a.applied_cents), day(p.void_date || p.voided_at), jeRef(p.posting_journal_entry_id)); }
  }
  for (const x of disb) V(x.vendor_id).disbursements.push(x);
  for (const p of payments) if (!(appsByPay[p.id] || []).length) V(p.vendor_id);
  const vendors = Object.values(vend).map((v) => {
    const r = v.rf; const computed = r.beginning_cents + r.invoices_cents + r.voids_cents + r.payments_cents + r.credits_cents + r.payment_voids_cents;
    return { ...v, rollforward: { ...r, computed_ending_cents: computed, ties: computed === r.ending_cents }, rf: undefined,
      invoices: v.invoices.sort((a, b) => String(a.invoice_date).localeCompare(String(b.invoice_date))), disbursements: v.disbursements.sort((a, b) => String(a.date).localeCompare(String(b.date))) };
  }).sort((a, b) => String(typeof a.vendor === 'string' ? a.vendor : '').localeCompare(String(typeof b.vendor === 'string' ? b.vendor : '')));

  // ---- the control tie: subsidiary ledger = GL AP control at both ends; GL-only AP activity named
  const glAp = (d) => F.apLines.filter((l) => { const je = jesById[l.journal_entry_id]; return counted(je) && day(je.posting_date) <= d; }).reduce((t, l) => t + Number(l.credit_cents || 0) - Number(l.debit_cents || 0), 0);
  const sub = (k) => vendors.reduce((t, v) => t + v.rollforward[k], 0);
  // A conversion neutralization of an entry that had NO AP line moved AP control by itself (it reversed lines the GL
  // never had: the zero-total header defect), whatever bill the entry names: it is GL-only activity.
  const apLineJes = new Set(F.apLines.map((l) => l.journal_entry_id));
  const neutOfNothing = (je) => /^CONV-.*-NEUT-/.test(je.reference || '') && je.reverses_je_id && !apLineJes.has(je.reverses_je_id);
  const glOnlyRaw = F.apLines.filter((l) => { const je = jesById[l.journal_entry_id]; return counted(je) && ((!invoiceJes[je.id] && !paymentJes.has(je.id)) || neutOfNothing(je)); })
    .map((l) => { const je = jesById[l.journal_entry_id]; const o = neutOfNothing(je) ? jesById[je.reverses_je_id] : null;
      return { journal_entry: jeRef(je.id), date: day(je.posting_date), line_id: l.id, vendor_id: l.vendor_id || null, net_payable_cents: Number(l.credit_cents || 0) - Number(l.debit_cents || 0), ap_detail_cents: detailByLine[l.id] || 0, attached: attachedLine.has(l.id), memo: l.memo || je.description || null,
        why: o ? `the conversion neutralized ${o.reference}, which has no AP line, so the neutralization itself moved AP control (Kat's correction: scripts/prepare_neutralization_corrections.js)` : null }; })
    .filter((x) => x.net_payable_cents !== 0 && !x.attached);
  // an entry and its reversal (void or conversion neutralization) that net to zero on AP control are not activity
  const convFamily = new Set(F.jes.filter((j) => /^CONV-.*-NEUT-/.test(j.reference || '') && j.reverses_je_id).map((j) => j.reverses_je_id));
  const pairOf = (je) => {
    if (convFamily.has(je.id)) return `conv:${je.id}`;   // the original a conversion neutralized
    if (/^CONV-.*-NEUT-/.test(je.reference || '') && je.reverses_je_id) return `conv:${je.reverses_je_id}`;
    if (/^CONV-.*-(REPOST|RECLASS)-/.test(je.reference || '') && je.source_reference) return `conv:${je.source_reference}`;
    const o = je.void_reversal_je_id || je.reverses_je_id; return o && o < je.id ? o : je.id;
  };
  const pairNet = {}; for (const x of glOnlyRaw) { const k = pairOf(jesById[x.journal_entry.id]); pairNet[k] = (pairNet[k] || 0) + x.net_payable_cents; }
  // a family whose neutralization reversed lines the GL never had is never netted away: each member is shown
  const brokenFamily = new Set(glOnlyRaw.filter((x) => x.why).map((x) => pairOf(jesById[x.journal_entry.id])));
  const glOnly = glOnlyRaw.filter((x) => pairNet[pairOf(jesById[x.journal_entry.id])] !== 0 || brokenFamily.has(pairOf(jesById[x.journal_entry.id])));
  // The exact reconciliation of GL AP control to the vendor subsidiary ledger at d. Every AP line belongs to one
  // group: a bill's own entries, a payment's entry, or GL-only. GL - subledger = sum of
  //   bills:    the AP its own entries carry  minus  its total when it is in AP at d (0 when it is not)
  //   payments: the AP its entry removed  plus  what it applies to bills in AP at d
  //   GL-only:  every other AP line
  // so a difference is always named by the record that carries it.
  function reconcileControl(d) {
    const live = F.apLines.filter((l) => { const je = jesById[l.journal_entry_id]; return counted(je) && day(je.posting_date) <= d; });
    const net = (l) => Number(l.credit_cents || 0) - Number(l.debit_cents || 0);
    const payOfJe = {}; for (const p of payments) { if (p.posting_journal_entry_id) payOfJe[p.posting_journal_entry_id] = p.id; const pj = p.posting_journal_entry_id && jesById[p.posting_journal_entry_id]; if (pj && pj.void_reversal_je_id) payOfJe[pj.void_reversal_je_id] = p.id; }
    const invGl = {}; const payGl = {}; let glOnlySum = 0; const glOnlyLines = [];
    for (const l of live) {
      const tags = invoiceJes[l.journal_entry_id];
      const detInv = F.payable.filter((x) => x.journal_entry_line_id === l.id && x.ap_invoice_id);
      if (detInv.length && !payOfJe[l.journal_entry_id]) { for (const x of detInv) invGl[x.ap_invoice_id] = (invGl[x.ap_invoice_id] || 0) - Number(x.amount_cents); const rest = net(l) + detInv.reduce((t, x) => t + Number(x.amount_cents), 0); if (rest) { glOnlySum += rest; glOnlyLines.push({ line_id: l.id, cents: rest, journal_entry: jeRef(l.journal_entry_id) }); } continue; }
      if (tags && tags.length && !neutOfNothing(jesById[l.journal_entry_id])) { invGl[tags[0].invoice_id] = (invGl[tags[0].invoice_id] || 0) + net(l); continue; }
      if (payOfJe[l.journal_entry_id]) { payGl[payOfJe[l.journal_entry_id]] = (payGl[payOfJe[l.journal_entry_id]] || 0) + net(l); continue; }
      glOnlySum += net(l); glOnlyLines.push({ line_id: l.id, cents: net(l), journal_entry: jeRef(l.journal_entry_id) });
    }
    // a payment applied to a bill that enters AP after d is the vendor's prepayment at d: still applied (Ed 2026-11-29)
    const inAp = {}; const takesPayment = {};
    for (const inv of F.invoices) { inAp[inv.id] = ASOF.invoiceBalanceAsOf(inv, invoiceDates, 0, d) != null; takesPayment[inv.id] = inAp[inv.id] || ASOF.billAfter(inv, invoiceDates, d); }
    const bills = F.invoices.map((inv) => ({ invoice_id: inv.id, invoice_number: inv.vendor_invoice_number || null, vendor_id: inv.vendor_id, gl_cents: invGl[inv.id] || 0, carried_cents: inAp[inv.id] ? Number(inv.total_cents) : 0 }))
      .map((b) => ({ ...b, difference_cents: b.gl_cents - b.carried_cents })).filter((b) => b.difference_cents);
    const pays = payments.map((p) => { const applied = (appsByPay[p.id] || []).filter((a) => takesPayment[a.invoice_id] && ASOF.paymentCounts(p, d)).reduce((t, a) => t + Number(a.applied_cents || 0), 0);
      return { payment_id: p.id, vendor_id: p.vendor_id, date: day(p.payment_date), journal_entry: jeRef(p.posting_journal_entry_id), gl_cents: payGl[p.id] || 0, applied_cents: applied, difference_cents: (payGl[p.id] || 0) + applied }; }).filter((x) => x.difference_cents);
    const total = bills.reduce((t, b) => t + b.difference_cents, 0) + pays.reduce((t, x) => t + x.difference_cents, 0) + glOnlySum;
    return { as_of: d, bills, payments: pays, gl_only_cents: glOnlySum, gl_only_lines: glOnlyLines.length, total_cents: total };
  }
  const control = F.apAcct ? {
    account_number: F.apAcct.account_number,
    beginning: { as_of: begin, gl_cents: glAp(begin), subledger_cents: sub('beginning_cents') },
    ending: { as_of: to, gl_cents: glAp(to), subledger_cents: sub('ending_cents') },
    gl_only_activity: glOnly,
  } : NA('this association has no AP control account (20100 / 2000)');
  if (F.apAcct) for (const k of ['beginning', 'ending']) { control[k].difference_cents = control[k].gl_cents - control[k].subledger_cents; control[k].ties = control[k].difference_cents === 0; }
  if (F.apAcct) {
    control.reconciliation = reconcileControl(to);
    control.explained_cents = control.reconciliation.total_cents;
    control.unexplained_cents = control.ending.difference_cents - control.reconciliation.total_cents;
  }

  // ---- exceptions
  const ex = [];
  const vn = (id) => (vendorById[id] ? vendorById[id].name : null);
  for (const x of F.intake.filter((i) => i.status === 'pending' && day(i.created_at) <= to)) ex.push({ kind: 'never_recorded', severity: 'block', vendor_id: x.suggested_vendor_id || null, vendor: x.vendor_name || vn(x.suggested_vendor_id), invoice_number: x.invoice_number || null, amount_cents: x.total_cents == null ? null : Number(x.total_cents), date: day(x.invoice_date) || day(x.created_at),
    text: `received ${day(x.created_at)} but never became a bill (${String(x.reason || 'intake exception').replace(/_/g, ' ')})`, ref: { intake_exception_id: x.id, storage_path: x.storage_path || null } });
  for (const inv of F.invoices) {
    if (inv.status === 'voided' || inv.posting_journal_entry_id || inv.cutover_review === 'ALREADY_IN_CONVERTED_BOOKS' || day(inv.invoice_date) > to) continue;
    ex.push({ kind: 'never_recorded', severity: 'warning', vendor_id: inv.vendor_id, vendor: vn(inv.vendor_id), invoice_number: inv.vendor_invoice_number, amount_cents: Number(inv.total_cents), date: day(inv.invoice_date),
      text: `bill received ${day(inv.received_at || inv.created_at)} (${String(inv.status).replace(/_/g, ' ')}) is not recorded in the general ledger`, ref: { invoice_id: inv.id } });
  }
  for (const p of payments.filter((x) => x.status !== 'voided' && day(x.payment_date) <= to && !(appsByPay[x.id] || []).length)) {
    const historical = /^hist-import:/.test(p.notes || '') || (cutover && day(p.payment_date) < cutover && !p.posting_journal_entry_id);
    ex.push({ kind: 'payment_without_invoice', severity: historical ? 'warning' : 'block', vendor_id: p.vendor_id, vendor: vn(p.vendor_id), amount_cents: Number(p.amount_cents), date: day(p.payment_date),
      text: historical ? `historical ${p.payment_method || 'payment'}${p.check_number ? ` ${p.check_number}` : ''} from before the books began, applied to no bill (its bill is in the prior system: not available)` : `${p.payment_method || 'payment'}${p.check_number ? ` ${p.check_number}` : ''} is applied to no bill`,
      ref: { payment_id: p.id, journal_entry: jeRef(p.posting_journal_entry_id) } });
  }
  for (const x of glOnly.filter((g) => g.why && g.date <= to))
    ex.push({ kind: 'ap_without_invoice', severity: 'block', vendor_id: x.vendor_id, vendor: vn(x.vendor_id), amount_cents: Math.abs(x.net_payable_cents), date: x.date, text: `${x.journal_entry.reference} ${x.net_payable_cents < 0 ? 'debits' : 'credits'} AP control ${money(Math.abs(x.net_payable_cents))}: ${x.why}`, ref: { journal_entry: x.journal_entry, line_id: x.line_id } });
  for (const x of glOnly.filter((g) => !g.why && g.net_payable_cents < 0 && g.date <= to))
    ex.push({ kind: 'payment_without_invoice', severity: 'block', vendor_id: x.vendor_id, vendor: vn(x.vendor_id), amount_cents: -x.net_payable_cents, date: x.date, text: `${x.journal_entry.reference} pays AP control ${money(-x.net_payable_cents)} without naming its bills (attach it to its bills; nothing re-posts)`, ref: { journal_entry: x.journal_entry, line_id: x.line_id } });
  for (const x of glOnly.filter((g) => !g.why && g.net_payable_cents > 0 && g.date <= to))
    ex.push({ kind: 'ap_without_invoice', severity: 'block', vendor_id: x.vendor_id, vendor: vn(x.vendor_id), amount_cents: x.net_payable_cents, date: x.date, text: `${x.journal_entry.reference} credits AP control ${money(x.net_payable_cents)} without a bill`, ref: { journal_entry: x.journal_entry, line_id: x.line_id } });
  for (const x of disb.filter((d) => d.date <= to && d.debits_ap_cents === 0 && d.method !== 'historical conversion'))
    ex.push({ kind: 'payment_without_invoice', severity: 'warning', vendor_id: x.vendor_id, vendor: vn(x.vendor_id), amount_cents: x.amount_cents, date: x.date, text: `${x.method} ${x.journal_entry.reference} paid the vendor directly with no bill on file`, ref: { journal_entry: x.journal_entry } });
  for (const v of vendors) for (const lc of v.invoices) {
    if (lc.status === 'voided') continue;
    const paid = paidAt(lc.invoice_id, to);
    // "marked paid" is today's status: judged on every payment ever applied, so a bill paid after the period is not flagged
    if (lc.in_ap_at_end && lc.open_cents > 0 && lc.status === 'paid' && paidAt(lc.invoice_id, '9999-12-31') < lc.total_cents) ex.push({ kind: 'paid_still_open', severity: 'block', vendor_id: v.vendor_id, vendor: vn(v.vendor_id), invoice_number: lc.invoice_number, amount_cents: lc.open_cents, date: lc.in_ap_from, text: `marked paid, but ${money(lc.total_cents - paidAt(lc.invoice_id, '9999-12-31'))} has no payment applied (open in AP)`, ref: { invoice_id: lc.invoice_id } });
    else if (lc.in_ap_at_end && lc.open_cents > 0) {
      const outside = v.disbursements.find((d) => d.amount_cents === lc.open_cents && d.date >= (lc.in_ap_from || '0000') && d.date <= to);
      if (outside) ex.push({ kind: 'paid_still_open', severity: 'warning', vendor_id: v.vendor_id, vendor: vn(v.vendor_id), invoice_number: lc.invoice_number, amount_cents: lc.open_cents, date: outside.date, text: `open for ${money(lc.open_cents)}, and ${outside.journal_entry.reference} (${outside.method}) paid this vendor exactly that outside AP`, ref: { invoice_id: lc.invoice_id, journal_entry: outside.journal_entry } });
      const glPaid = (glOnly.filter((g) => g.net_payable_cents === -lc.open_cents && g.vendor_id === v.vendor_id)[0]);
      if (glPaid) ex.push({ kind: 'paid_still_open', severity: 'warning', vendor_id: v.vendor_id, vendor: vn(v.vendor_id), invoice_number: lc.invoice_number, amount_cents: lc.open_cents, date: glPaid.date, text: `open, and ${glPaid.journal_entry.reference} paid AP control exactly this amount for the vendor`, ref: { invoice_id: lc.invoice_id, journal_entry: glPaid.journal_entry } });
    }
    if (lc.in_ap_at_end && lc.open_cents < 0) ex.push({ kind: 'overpaid', severity: 'warning', vendor_id: v.vendor_id, vendor: vn(v.vendor_id), invoice_number: lc.invoice_number, amount_cents: -lc.open_cents, date: lc.in_ap_from, text: `payments applied exceed the bill by ${money(-lc.open_cents)} (a debit balance)`, ref: { invoice_id: lc.invoice_id } });
    if (paid > lc.total_cents && lc.payments.filter((p) => !p.voided).length > 1) ex.push({ kind: 'duplicate_payment', severity: 'block', vendor_id: v.vendor_id, vendor: vn(v.vendor_id), invoice_number: lc.invoice_number, amount_cents: paid - lc.total_cents, date: lc.payments[lc.payments.length - 1].payment_date, text: `paid ${lc.payments.filter((p) => !p.voided).length} times: ${money(paid)} applied to a ${money(lc.total_cents)} bill`, ref: { invoice_id: lc.invoice_id, payments: lc.payments.map((p) => p.payment_id) } });
  }
  // the same vendor, amount and invoice reference paid on two different bills
  const dupKey = {};
  for (const a of F.applications) { const p = payById[a.payment_id]; const inv = F.invoices.find((i) => i.id === a.invoice_id); if (!p || p.status === 'voided' || !inv || !inv.vendor_invoice_number || inv.status === 'voided') continue;
    const k = `${inv.vendor_id}|${norm(inv.vendor_invoice_number)}|${a.applied_cents}`; (dupKey[k] = dupKey[k] || []).push({ a, p, inv }); }
  for (const g of Object.values(dupKey)) if (new Set(g.map((x) => x.inv.id)).size > 1 && new Set(g.map((x) => x.p.id)).size > 1)
    ex.push({ kind: 'duplicate_payment', severity: 'block', vendor_id: g[0].inv.vendor_id, vendor: vn(g[0].inv.vendor_id), invoice_number: g[0].inv.vendor_invoice_number, amount_cents: Number(g[0].a.applied_cents), date: day(g[g.length - 1].p.payment_date), text: `invoice ${g[0].inv.vendor_invoice_number} for ${money(g[0].a.applied_cents)} was paid ${g.length} times on separate bills`, ref: { invoices: g.map((x) => x.inv.id), payments: g.map((x) => x.p.id) } });
  // the same vendor, amount and check/ACH reference recorded twice
  const refKey = {};
  for (const p of payments.filter((x) => x.status !== 'voided' && x.check_number)) { const k = `${p.vendor_id}|${p.check_number}|${p.amount_cents}`; (refKey[k] = refKey[k] || []).push(p); }
  for (const g of Object.values(refKey)) if (g.length > 1) ex.push({ kind: 'duplicate_payment', severity: 'block', vendor_id: g[0].vendor_id, vendor: vn(g[0].vendor_id), amount_cents: Number(g[0].amount_cents), date: day(g[1].payment_date), text: `check ${g[0].check_number} for ${money(g[0].amount_cents)} is recorded ${g.length} times`, ref: { payments: g.map((p) => p.id) } });
  // bank disbursements no reconciliation, clearing or entry accounts for, paid to a vendor-looking payee
  const vendorTokens = F.vendors.map((v) => ({ v, toks: [...new Set([...nameTokens(v.name), ...nameTokens(v.dba), ...nameTokens(v.payee_name)])] })).filter((x) => x.toks.length);
  for (const t of F.bankTxns) {
    if (Number(t.amount_cents) >= 0 || matchedTxn.has(t.id) || day(t.posting_date) < from || day(t.posting_date) > to) continue;
    const words = new Set(norm(t.description).split(' '));
    const hit = vendorTokens.map((x) => ({ ...x, n: x.toks.filter((k) => words.has(k)).length })).filter((x) => x.n).sort((a, b) => b.n - a.n || (b.n / b.toks.length) - (a.n / a.toks.length))[0] || null;
    if (!hit && !t.check_number && !CARD.test(t.description || '') && !DRAFT.test(t.description || '')) continue;
    ex.push({ kind: 'unmatched_bank_disbursement', severity: 'warning', vendor_id: hit ? hit.v.id : null, vendor: hit ? hit.v.name : null, amount_cents: -Number(t.amount_cents), date: day(t.posting_date),
      text: `bank ${t.check_number ? `check ${t.check_number}` : 'debit'} "${String(t.description || '').slice(0, 60)}" is not matched in a saved bank reconciliation, an operator clearing or an entry naming it${hit ? '' : ' (payee not identified)'}`, ref: { bank_transaction_id: t.id } });
  }
  if (expInv) for (const i of expInv.stale_items) ex.push({ kind: 'stale_accrual', severity: 'warning', vendor_id: i.vendor_id, vendor: i.vendor, amount_cents: i.open_cents, date: i.service_period_end, text: `accrual ${i.service_period_start} to ${i.service_period_end} open ${money(i.open_cents)}: ${i.stale_reason}`, ref: { accrued_expense_item_id: i.id } });
  else ex.push({ kind: 'stale_accrual', severity: 'block', vendor_id: null, vendor: null, amount_cents: null, date: to, text: `the accrued expense subsidiary ledger could not be read (${expErr || 'not loaded'}); stale accruals are unknown, not absent`, ref: {} });
  for (const v of vendors.filter((x) => !x.rollforward.ties)) ex.push({ kind: 'rollforward_out_of_tie', severity: 'block', vendor_id: v.vendor_id, vendor: vn(v.vendor_id), amount_cents: v.rollforward.ending_cents - v.rollforward.computed_ending_cents, date: to, text: 'the vendor rollforward does not tie', ref: {} });

  const KINDS = ['never_recorded', 'payment_without_invoice', 'ap_without_invoice', 'paid_still_open', 'overpaid', 'unmatched_bank_disbursement', 'duplicate_payment', 'stale_accrual', 'rollforward_out_of_tie'];
  const counts = Object.fromEntries(KINDS.map((k) => [k, ex.filter((e) => e.kind === k).length]));
  const ties = F.apAcct ? control.beginning.ties && control.ending.ties && vendors.every((v) => v.rollforward.ties) : false;
  return {
    community: { id: F.community.id, name: F.community.name, gl_cutover_date: cutover },
    period: { from, to, beginning_as_of: begin, note: cutover && from <= cutover ? `the books begin ${cutover}; the beginning balance is the converted opening AP` : null },
    vendors, control, exceptions: ex.sort((a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) || String(a.date).localeCompare(String(b.date))),
    summary: { vendors: vendors.length, invoices: F.invoices.length, payments: payments.length, disbursements_outside_ap: disb.length,
      beginning_cents: sub('beginning_cents'), invoices_cents: sub('invoices_cents'), voids_cents: sub('voids_cents'), credits_cents: sub('credits_cents'), payments_cents: sub('payments_cents'), payment_voids_cents: sub('payment_voids_cents'), ending_cents: sub('ending_cents'),
      ties, exceptions: counts, blocking: ex.filter((e) => e.severity === 'block').length },
    movements,
    generated_at: today || null,
  };
}

/** PURE. A one-line summary for a person or Kat. */
function summarize(r) {
  const s = r.summary; const c = r.control || {};
  const tie = c.ending ? (c.ending.ties ? `ties GL ${c.account_number} at ${r.period.to} (${money(c.ending.gl_cents)})` : `does not tie GL ${c.account_number} at ${r.period.to}: GL ${money(c.ending.gl_cents)} vs vendors ${money(c.ending.subledger_cents)} (difference ${money(c.ending.difference_cents)})`) : 'no AP control account';
  const exs = Object.entries(s.exceptions).filter(([, n]) => n).map(([k, n]) => `${n} ${k.replace(/_/g, ' ')}`).join(', ');
  return `${r.community.name} ${r.period.from} to ${r.period.to}: beginning ${money(s.beginning_cents)} + invoices ${money(s.invoices_cents)} + voids ${money(s.voids_cents)} + credits ${money(s.credits_cents)} + payments ${money(s.payments_cents + s.payment_voids_cents)} = ending ${money(s.ending_cents)}; ${tie}. ${exs ? `Exceptions: ${exs}.` : 'No exceptions.'}`;
}

/** Read and build one association. */
async function vendorActivity(supabase, { communityId, from, to, vendorId = null }) {
  const F = await loadFacts(supabase, communityId, { vendorId });
  const r = build(F, { from, to, today: new Date().toISOString() });
  if (vendorId) r.vendor_filter = vendorId;
  return r;
}

/** The associations whose books trustEd keeps (a cutover, trustEd books of record, not a demo). */
async function liveCommunities(supabase) {
  const { data, error } = await supabase.from('communities').select('id, name, gl_cutover_date, books_of_record, is_demo').not('gl_cutover_date', 'is', null).limit(500);
  if (error) throw new Error(`communities: ${error.message}`);
  return (data || []).filter((c) => !c.is_demo && (c.books_of_record || 'trusted') === 'trusted').sort((a, b) => a.name.localeCompare(b.name));
}

// ---------------------------------------------------------------------------------- exports (CSV / PDF)
const csvCell = (v) => { if (v == null) return ''; if (typeof v === 'object') v = v.available === false ? `not available: ${v.why}` : JSON.stringify(v); const s = String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const cents = (c) => (c == null ? '' : (Number(c) / 100).toFixed(2));
const val = (x, f = (y) => y) => (x && x.available === false ? `not available: ${x.why}` : x == null ? '' : f(x));

/** PURE: one row per invoice with its whole lifecycle, then the non-AP disbursements, the rollforward and the exceptions. */
function toCsv(r) {
  const out = [];
  const row = (cells) => out.push(cells.map(csvCell).join(','));
  row(['section', 'association', 'vendor', 'invoice_number', 'invoice_date', 'date_received', 'source_document', 'fund', 'expense_accounts', 'service_period', 'date_recorded', 'gl_entries', 'accruals', 'prepaid_schedules', 'approval_status', 'approval_history',
    'payments', 'payment_methods', 'payment_references', 'bank_clearance', 'credits_adjustments_reversals', 'invoice_total', 'open_balance']);
  for (const v of r.vendors) for (const i of v.invoices) {
    const pays = i.payments;
    row(['invoice', r.community.name, v.vendor, i.invoice_number, i.invoice_date, val(i.received, (x) => `${x.date}${x.method ? ` (${x.method})` : ''}`),
      i.source_documents.map((d) => val(d, (x) => x.file_name || x.storage_path || x.library_document_id || x.reference)).join(' | '), val(i.fund), val(i.expense_accounts, (a) => a.map((x) => `${x.account_number} ${x.account_name || ''} ${cents(x.amount_cents)}`).join(' | ')),
      val(i.service_period, (x) => `${x.start} to ${x.end}`), val(i.recorded, (x) => `${x.journal_entry.posting_date} ${x.journal_entry.reference}${x.prior_period_through ? ` (prior period through ${x.prior_period_through})` : ''}`),
      i.gl_entries.map((e) => `${e.reference} ${e.posting_date} ${e.role}`).join(' | '), val(i.accruals, (a) => a.map((x) => `${x.service_period} ${cents(x.open_cents)} open (${x.link})`).join(' | ')),
      val(i.prepaid_schedules, (a) => a.map((x) => `${x.description} ${cents(x.unamortized_cents)} unamortized`).join(' | ')), i.approval.status, val(i.approval.history, (h) => h.map((x) => `${String(x.at).slice(0, 10)} ${x.action}${x.by ? ` by ${x.by}` : ''}`).join(' | ')),
      pays.map((p) => `${p.payment_date} ${cents(p.applied_cents)}${p.voided ? ' (voided)' : ''}`).join(' | '), pays.map((p) => p.method).join(' | '), pays.map((p) => val(p.reference)).join(' | '),
      pays.map((p) => val(p.bank, (b) => `${b.cleared_date} ${b.bank_description || ''} (${b.via})`)).join(' | '),
      [...i.adjustments.map((a) => `${a.kind} ${a.date || ''}`), ...pays.filter((p) => p.kind === 'vendor credit').map((p) => `credit ${cents(p.applied_cents)}`)].join(' | '), cents(i.total_cents), cents(i.open_cents)]);
  }
  for (const v of r.vendors) for (const d of v.disbursements) row(['outside_ap', r.community.name, v.vendor, '', d.date, '', '', '', '', '', d.journal_entry.reference, d.journal_entry.reference, '', '', '', '', cents(d.amount_cents), d.method, d.journal_entry.reference, val(d.bank, (b) => `${b.cleared_date} ${b.bank_description || ''}`), '', '', '']);
  out.push('');
  row(['rollforward', 'association', 'vendor', 'beginning', 'invoices', 'voids', 'credits', 'payments', 'payment_voids', 'ending', 'ties']);
  for (const v of r.vendors) { const f = v.rollforward; row(['rollforward', r.community.name, v.vendor, cents(f.beginning_cents), cents(f.invoices_cents), cents(f.voids_cents), cents(f.credits_cents), cents(f.payments_cents), cents(f.payment_voids_cents), cents(f.ending_cents), f.ties ? 'yes' : 'NO']); }
  if (r.control && r.control.ending) row(['control', r.community.name, `GL ${r.control.account_number}`, cents(r.control.beginning.gl_cents), '', '', '', '', '', cents(r.control.ending.gl_cents), r.control.ending.ties && r.control.beginning.ties ? 'yes' : `NO (difference ${cents(r.control.ending.difference_cents)})`]);
  out.push('');
  row(['exception', 'association', 'kind', 'severity', 'vendor', 'invoice_number', 'date', 'amount', 'detail']);
  for (const e of r.exceptions) row(['exception', r.community.name, e.kind, e.severity, e.vendor, e.invoice_number || '', e.date, cents(e.amount_cents), e.text]);
  return out.join('\n') + '\n';
}

/** The rollforward, the control tie and the exceptions as a PDF (pdfkit; the invoice detail is the CSV). */
function toPdf(r) {
  const PDFDocument = require('pdfkit');
  const { drawHeader, drawFooter } = require('../reports/bedrock_pdf_chrome');
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'LETTER', layout: 'portrait', margin: 54, bufferPages: true });
    const chunks = []; doc.on('data', (c) => chunks.push(c)); doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject);
    drawHeader(doc);
    doc.moveDown(2).font('Helvetica-Bold').fontSize(14).fillColor('#0B1D34').text(`Vendor Activity: ${r.community.name}`, 54, 118);
    doc.font('Helvetica').fontSize(9).fillColor('#444').text(`${r.period.from} to ${r.period.to}${r.period.note ? `. ${r.period.note}.` : ''}`);
    doc.moveDown(0.4).text(summarize(r), { width: 504 });
    const cols = [150, 62, 62, 52, 52, 62, 64]; const x0 = 54;
    const line = (cells, bold = false) => {
      if (doc.y > 720) { doc.addPage(); }
      const y = doc.y; let x = x0; doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(7.5).fillColor('#111');
      cells.forEach((c, k) => { doc.text(String(c), x, y, { width: cols[k] - 4, align: k ? 'right' : 'left', lineBreak: false, ellipsis: true }); x += cols[k]; });
      doc.y = y + 11;
    };
    doc.moveDown(0.8).font('Helvetica-Bold').fontSize(10).text('Rollforward by vendor', x0); doc.moveDown(0.3);
    line(['Vendor', 'Beginning', 'Invoices', 'Voids', 'Credits', 'Payments', 'Ending'], true);
    for (const v of r.vendors) { const f = v.rollforward; if (!f.beginning_cents && !f.ending_cents && !f.invoices_cents && !f.payments_cents && !f.voids_cents && !f.credits_cents) continue; line([`${typeof v.vendor === 'string' ? v.vendor : 'vendor not found'}${f.ties ? '' : ' (does not tie)'}`, cents(f.beginning_cents), cents(f.invoices_cents), cents(f.voids_cents), cents(f.credits_cents), cents(f.payments_cents + f.payment_voids_cents), cents(f.ending_cents)]); }
    const s = r.summary; line(['Total', cents(s.beginning_cents), cents(s.invoices_cents), cents(s.voids_cents), cents(s.credits_cents), cents(s.payments_cents + s.payment_voids_cents), cents(s.ending_cents)], true);
    if (r.control && r.control.ending) { line([`GL ${r.control.account_number}`, cents(r.control.beginning.gl_cents), '', '', '', '', cents(r.control.ending.gl_cents)], true); line(['Difference', cents(r.control.beginning.difference_cents), '', '', '', '', cents(r.control.ending.difference_cents)], true); }
    doc.moveDown(0.8).font('Helvetica-Bold').fontSize(10).fillColor('#0B1D34').text(`Exceptions (${r.exceptions.length})`, x0); doc.moveDown(0.3);
    for (const e of r.exceptions) { if (doc.y > 720) doc.addPage(); doc.font('Helvetica').fontSize(7.5).fillColor(e.severity === 'block' ? '#7f1d1d' : '#78350f').text(`${e.kind.replace(/_/g, ' ')}  ${e.date || ''}  ${e.vendor || ''}${e.invoice_number ? ` #${e.invoice_number}` : ''}  ${e.amount_cents == null ? '' : cents(e.amount_cents)}  ${e.text}`, x0, doc.y, { width: 504 }); }
    if (!r.exceptions.length) doc.font('Helvetica').fontSize(8).fillColor('#14532d').text('None.', x0);
    drawFooter(doc);
    doc.end();
  });
}

// ---------------------------------------------------------------------------------- Kat's monthly review
const centralToday = (now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(now);
/** PURE: the month Kat reviews on a given day (the last full month) and its bounds, never before the books begin. */
function reviewWindow(today, cutover) {
  const t = new Date(`${day(today)}T12:00:00Z`); t.setUTCDate(0);
  const to = t.toISOString().slice(0, 10); const monthStart = `${to.slice(0, 7)}-01`;
  const from = cutover && day(cutover) > monthStart ? day(cutover) : monthStart;
  return from > to ? null : { from, to, month: to.slice(0, 7) };
}
/**
 * Kat's monthly vendor review (scheduler job kat_vendor_activity_review, on her accounting days): every association
 * whose books trustEd keeps, the last full month. A rollforward that does not tie, or any exception, opens (or
 * refreshes) ONE review item for Kat per association and month in her queue; a clean month opens nothing. Nothing
 * posts; nothing is sent. Throws (so the scheduler records a failure) only when an association cannot be read.
 */
async function monthlyReview({ supabase, logger = console, today = centralToday(), open = true } = {}) {
  const results = []; const errors = [];
  for (const c of await liveCommunities(supabase)) {
    const w = reviewWindow(today, c.gl_cutover_date); if (!w) continue;
    try {
      const r = await vendorActivity(supabase, { communityId: c.id, from: w.from, to: w.to });
      const clean = r.summary.ties && !r.exceptions.length;
      const row = { community_id: c.id, name: c.name, month: w.month, ties: r.summary.ties, exceptions: r.summary.exceptions, blocking: r.summary.blocking, text: summarize(r) };
      if (!clean && open) {
        const R = require('../amanda/request');
        const t = await R.attachOrOpen(supabase, { subjectKey: `vendor_activity_review:${c.id}:${w.month}`, community: { id: c.id }, domain: 'accounting', priority: r.summary.blocking || !r.summary.ties ? 'high' : 'normal',
          title: `Vendor activity review ${w.month}: ${r.summary.ties ? 'ties AP' : 'does NOT tie AP'}, ${r.exceptions.length} exception(s)`.slice(0, 140),
          nextAction: `Kat's monthly vendor review (Bills (AP) > Vendor activity). ${row.text}`.slice(0, 500),
          refs: { vendor_activity_review: { month: w.month, from: w.from, to: w.to, ties: r.summary.ties, exceptions: r.summary.exceptions, blocking: r.summary.blocking,
            difference_cents: r.control && r.control.ending ? r.control.ending.difference_cents : null, items: r.exceptions.slice(0, 50).map((e) => ({ kind: e.kind, severity: e.severity, date: e.date, vendor: e.vendor, amount_cents: e.amount_cents, text: e.text })), checked_at: new Date().toISOString() } },
          ownerPersona: 'kat', accountablePersona: 'amanda', wakeReason: 'agent_followup' });
        row.review = t.obj ? { objective_id: t.obj.id, created: !!t.obj.created } : { error: t.reason };
      }
      results.push(row);
    } catch (e) { errors.push({ community_id: c.id, error: e.message }); logger.error(`[vendor_activity] ${c.name}: ${e.message}`); }
  }
  const summary = { associations: results.length, reviews_opened: results.filter((r) => r.review && r.review.created).length, results, errors };
  if (errors.length) throw Object.assign(new Error(`kat_vendor_activity_review: ${errors.length} association(s) could not be read`), { summary });
  return summary;
}

module.exports = { loadFacts, build, summarize, vendorActivity, liveCommunities, toCsv, toPdf, monthlyReview, reviewWindow, _test: { nameTokens, dayBefore } };
