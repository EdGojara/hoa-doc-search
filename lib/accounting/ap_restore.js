// ============================================================================
// lib/accounting/ap_restore.js  (2026-11-29, migration 610; from Amanda's close)
// ----------------------------------------------------------------------------
//   restoreVoidedInvoice  a bill voided in error (e.g. as a "duplicate" whose original never existed) is
//     re-posted through the engine on the SAME invoice row: Dr its expense lines / Cr AP naming the invoice,
//     the invoice back to awaiting approval with its new posting, and an ap_invoice_restorations record of the
//     void it reverses (when, why, the voided entry, which is never changed), who, why and the evidence, in one
//     transaction. A bill dated before the books' cutover posts at the cutover date, flagged prior_period_through
//     the day before (its service period sits in the converted months, which are not reopened). Refused when a
//     live bill of the same vendor and amount exists nearby (the void may have been right), when paid, or when
//     not voided.
//   attachExistingPayment  a payment already in the GL (posted straight to AP before the engine, e.g. a bank
//     reconciliation entry) attached to its ap_payments row and the bills it paid, posting nothing
//     (gl_ap_attach_payment: amounts equal, same vendor, open bills, evidence required).
// ============================================================================
const day = (d) => String(d || '').slice(0, 10);
const dayBefore = (d) => { const t = new Date(`${day(d)}T12:00:00Z`); t.setUTCDate(t.getUTCDate() - 1); return t.toISOString().slice(0, 10); };
const bad = (m, code = 'invalid_input') => Object.assign(new Error(m), { code });
async function must(q, w) { const { data, error } = await q; if (error) throw new Error(`${w}: ${error.message}`); return data; }
const isEvidence = (e) => !!e && typeof e === 'object' && !Array.isArray(e) && Object.keys(e).length > 0;

/** PURE: the posting date and prior-period flag of a restored bill. */
function restoreDates({ invoice_date, service_period_end, cutover, posting_date = null }) {
  const base = day(service_period_end || invoice_date);
  if (posting_date) {
    if (cutover && day(posting_date) < day(cutover)) throw bad(`the books begin ${day(cutover)}; a restored bill posts on or after it`);
    return { posting_date: day(posting_date), prior_period_through: base < day(posting_date) && cutover && base < day(cutover) ? dayBefore(cutover) : null };
  }
  if (cutover && base < day(cutover)) return { posting_date: day(cutover), prior_period_through: dayBefore(cutover) };
  return { posting_date: base, prior_period_through: null };
}

async function restoreVoidedInvoice(supabase, { invoice_id, actor, reason, evidence, posting_date = null, postJE = null, today = null }) {
  if (!invoice_id) throw bad('invoice_id is required');
  if (!String(actor || '').trim()) throw bad('who restores the bill is required');
  if (String(reason || '').trim().length < 10) throw bad('the reason is required');
  if (!isEvidence(evidence)) throw bad('the evidence is required (e.g. the vendor\'s past-due notice, and that no original bill exists)');
  const inv = (await must(supabase.from('ap_invoices').select('*').eq('id', invoice_id).limit(1), 'bill'))[0];
  if (!inv) throw bad('bill not found', 'not_found');
  if (inv.status !== 'voided') throw bad(`the bill is ${inv.status}, not voided`, 'invalid_state');
  if (Number(inv.amount_paid_cents || 0) !== 0) throw bad('a paid bill is not restored', 'invalid_state');
  // the void said "duplicate": restore only when no live bill of this vendor and amount exists near it
  const lo = new Date(`${day(inv.invoice_date)}T00:00:00Z`); lo.setUTCDate(lo.getUTCDate() - 90); const hi = new Date(`${day(inv.invoice_date)}T00:00:00Z`); hi.setUTCDate(hi.getUTCDate() + 90);
  const twins = (await must(supabase.from('ap_invoices').select('id, vendor_invoice_number, invoice_date, status').eq('community_id', inv.community_id).eq('vendor_id', inv.vendor_id).eq('total_cents', inv.total_cents)
    .neq('status', 'voided').gte('invoice_date', lo.toISOString().slice(0, 10)).lte('invoice_date', hi.toISOString().slice(0, 10)).limit(10), 'possible originals')).filter((x) => x.id !== inv.id);
  if (twins.length) throw bad(`a live bill of the same vendor and amount exists (${twins.map((t) => `#${t.vendor_invoice_number || '?'} ${day(t.invoice_date)} ${t.status}`).join('; ')}); the void may have been right, so it is not restored`, 'invalid_state');
  const { accrualLinesFor } = require('../ap/cutover_review');
  const lines = await accrualLinesFor(supabase, inv);
  let ap = null;
  for (const n of ['20100', '2000']) { ap = (await must(supabase.from('chart_of_accounts').select('id').eq('community_id', inv.community_id).eq('account_number', n).limit(1), 'AP account'))[0]; if (ap) break; }
  if (!ap) throw bad('the AP account was not found', 'invalid_state');
  const cutover = await require('./cutover').getGlCutoverDate(supabase, inv.community_id);
  const dates = restoreDates({ invoice_date: inv.invoice_date, service_period_end: inv.service_period_end, cutover, posting_date });
  const voidedJe = inv.posting_journal_entry_id ? (await must(supabase.from('journal_entries').select('id, status, reference').eq('id', inv.posting_journal_entry_id).limit(1), 'voided entry'))[0] : null;
  const post = postJE || require('./posting').postJournalEntry;
  const label = `${inv.vendor_invoice_number || inv.id.slice(0, 8)}`;
  const r = await post({
    community_id: inv.community_id, posting_date: dates.posting_date, ...(dates.prior_period_through ? { prior_period_through: dates.prior_period_through } : {}),
    description: `Restore bill ${label} voided in error (${String(inv.voided_reason || 'voided').slice(0, 60)})`.slice(0, 300), source_module: 'ap_invoice', source_reference: `restore:${inv.id}`,
    ap_posting: true, created_by: String(actor).trim(), notes: `Restored by ${String(actor).trim()}: ${String(reason).trim()}`.slice(0, 1000),
    lines: [...lines, { account_id: ap.id, debit_cents: 0, credit_cents: Number(inv.total_cents), memo: `AP — restored invoice ${label}`, vendor_id: inv.vendor_id, ap_invoice_id: inv.id }],
    ap: {
      updates: [{ table: 'ap_invoices', id: inv.id, set: { status: 'awaiting_approval', voided_at: null, voided_reason: null, posting_journal_entry_id: '$JE' } }],
      after_inserts: [{ table: 'ap_invoice_restorations', row: { community_id: inv.community_id, invoice_id: inv.id, restoring_journal_entry_id: '$JE', voided_journal_entry_id: voidedJe && voidedJe.status === 'voided' ? voidedJe.id : null,
        voided_at: inv.voided_at || null, voided_reason: inv.voided_reason || null, actor: String(actor).trim(), reason: String(reason).trim(), evidence } }],
    },
  });
  return { restored: true, invoice_id: inv.id, reference: r && r.entry && r.entry.reference, posting_date: dates.posting_date, prior_period_through: dates.prior_period_through, voided_entry: voidedJe && voidedJe.reference };
}

async function attachExistingPayment(supabase, { community_id, journal_entry_line_id, payment = {}, applications, actor, reason, evidence }) {
  if (!community_id || !journal_entry_line_id) throw bad('the community and the payment line are required');
  if (!Array.isArray(applications) || !applications.length) throw bad('name the bills the payment paid');
  if (!isEvidence(evidence)) throw bad('the evidence is required (the bank line, the check and the bills it paid)');
  const { data, error } = await supabase.rpc('gl_ap_attach_payment', { p: { community_id, journal_entry_line_id, payment, applications: applications.map((a) => ({ invoice_id: a.invoice_id, applied_cents: Number(a.applied_cents) })), actor, reason, evidence } });
  if (error) throw bad(error.message, /not found|not a|must|already|cannot|required|equal|open/i.test(error.message) ? 'invalid_input' : null);
  return data;
}

module.exports = { restoreDates, restoreVoidedInvoice, attachExistingPayment };
