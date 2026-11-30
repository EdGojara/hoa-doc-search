// ============================================================================
// lib/accounting/ap_as_of.js
// ----------------------------------------------------------------------------
// Point-in-time open AP: which vendor invoices were open ON a past date, and
// for how much. The AP aging used the invoice's CURRENT status and paid amount
// for any as_of date (as_of only moved the aging buckets), so a historical
// aging mixed in later payments, voids and invoices. That breaks a conversion
// cutoff: at LOPF's 7/31/2026 cutover, Trusted-native July invoices are
// neutralized in the GL and re-posted effective 8/1, so the 7/31 AP subledger
// must match the GL (only the converted Vantaca open AP).
//
// An invoice is open at date D when:
//   effective   its AP/GL effective date <= D. Effective date = posting date of
//               its GL entry; if a conversion neutralized that entry
//               (CONV-*-NEUT-*), the date of the conversion re-post
//               (CONV-*-REPOST-*); if neutralized with no re-post, never. With
//               no GL entry: never open AP (2026-11-29; the GL never carried it;
//               before, it counted from invoice_date / the cutover).
//   not voided  voided only on/before D counts: the void date is the posting
//               date of its GL void reversal (else voided_at).
//   unpaid      total - payments applied with payment_date <= D, excluding payments
//               voided on/before D (a payment voided after D still paid it at D) > 0
//   prepaid     a payment that counts on D but is applied only to a bill not yet in AP on D (the bill's
//               effective date is after D) already debited AP control: on D it is the vendor's unapplied
//               credit (a prepayment), a negative row, so the aging ties the GL (Ed 2026-11-29: LOPF paid
//               $2,633.18 in October on bills dated in November; the 10/31 aging dropped the payment)
//   re-posts    CONV-*-REPOST-* and CONV-*-RECLASS-* both set the effective date; a
//               neutralization "already in the source position" with no re-post is
//               carried as open AP from the conversion date (Ed 2026-10-12)
// ============================================================================

const day = (v) => (v ? String(v).slice(0, 10) : null);

/**
 * PURE: the dates that decide when each invoice is in AP (the rules above), shared by openApAsOf and the
 * vendor activity rollforward (lib/accounting/vendor_activity) so the two can never disagree.
 *   invoiceDates[id] = { effective: date | null, void_date: date | null (voided only), excluded: reason | null }
 *   paymentCounts(p, D): does payment p count on date D (dated on/before D, not voided on/before D)
 */
function apTimeline({ invoices, jesById, cutoverDate = null }) {
  const neutralized = {}; // original JE id -> the neutralizing entry
  const repostDate = {};  // original JE id -> re-post posting_date
  for (const je of Object.values(jesById)) {
    if (/^CONV-.*-NEUT-/.test(je.reference || '') && je.reverses_je_id) neutralized[je.reverses_je_id] = je;
    // A conversion RECLASS (an accrual moved into AP at the cutover) re-posts the
    // invoice exactly as a REPOST does (Canyon Gate D&F 278002, Ed 2026-10-12).
    if (/^CONV-.*-(REPOST|RECLASS)-/.test(je.reference || '') && je.source_reference) repostDate[je.source_reference] = je.posting_date;
  }
  // "Already in the source position": the converted opening balance carries THIS
  // invoice as open AP at the conversion date (no second invoice exists), so it is
  // open from that date until paid (Canyon Gate A-Beautiful Pools, paid 9/28).
  const carriedFrom = (n) => {
    if (!n || !/already in the source position/i.test(n.description || '')) return null;
    const m = /^CONV-[A-Z0-9]+-(\d{4})(\d{2})(\d{2})-/.exec(n.reference || '');
    return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
  };
  const invoiceDates = {};
  for (const inv of invoices) {
    // Reviewed as already in the converted books (mig 458): the certified
    // package carries it; it is never open AP in Trusted.
    if (inv.cutover_review === 'ALREADY_IN_CONVERTED_BOOKS') { invoiceDates[inv.id] = { effective: null, void_date: null, excluded: 'already in the converted books (cutover review)' }; continue; }
    const je = inv.posting_journal_entry_id ? jesById[inv.posting_journal_entry_id] : null;
    let effective;
    // A bill with no GL entry is never point-in-time open AP: the GL does not carry it, so counting it would put
    // a bill in AP that AP control never had (WV: a bill never posted and later voided showed open from its
    // invoice date to its void date; Kat 2026-11-29). It is reported as received-not-recorded instead.
    if (!je) { invoiceDates[inv.id] = { effective: null, void_date: null, voided: inv.status === 'voided', excluded: 'not recorded in the general ledger' }; continue; }
    if (neutralized[je.id]) effective = repostDate[je.id] || carriedFrom(neutralized[je.id]);
    else effective = day(je.posting_date);
    let voidDate = null;
    if (inv.status === 'voided') {
      const rev = je && je.void_reversal_je_id ? jesById[je.void_reversal_je_id] : null;
      voidDate = rev ? day(rev.posting_date) : day(inv.voided_at);
    }
    invoiceDates[inv.id] = { effective: effective || null, void_date: voidDate, voided: inv.status === 'voided', excluded: effective ? null : 'neutralized at the conversion with no re-post' };
  }
  return { invoiceDates };
}

// A payment voided AFTER the as-of date still paid the invoice on that date.
function paymentCounts(p, asOf) {
  if (!p) return false;
  const voidedBy = p.status === 'voided' ? (day(p.void_date) || day(p.voided_at)) : null;
  if (p.status === 'voided' && (!voidedBy || voidedBy <= asOf)) return false;
  return day(p.payment_date) <= asOf;
}

/** PURE: the invoice's AP balance on asOf (null when it is not in AP that day). */
function invoiceBalanceAsOf(inv, dates, paid, asOf) {
  const d = dates[inv.id];
  if (!d || !d.effective || d.effective > asOf) return null;
  if (d.voided && (!d.void_date || d.void_date <= asOf)) return null;
  return Number(inv.total_cents) - (paid || 0);
}

/** PURE: is the bill one that enters AP AFTER asOf (recorded, effective later, not voided on/before asOf)? A payment
 * applied to it that counts on asOf is the vendor's prepayment on asOf. */
function billAfter(inv, dates, asOf) {
  const d = dates[inv.id];
  if (!d || !d.effective || d.effective <= asOf) return false;
  return !(d.voided && (!d.void_date || d.void_date <= asOf));
}

/** PURE: the vendor prepayments on asOf: each payment application that counts on asOf to a bill that enters AP later. */
function prepaymentsAsOf({ invoices, invoiceDates, applications, paymentsById, asOf }) {
  const invById = Object.fromEntries(invoices.map((i) => [i.id, i]));
  const out = [];
  for (const a of applications) {
    const inv = invById[a.invoice_id]; const p = paymentsById[a.payment_id];
    if (!inv || !Number(a.applied_cents) || !paymentCounts(p, asOf) || !billAfter(inv, invoiceDates, asOf)) continue;
    out.push({ application_id: a.id || null, payment_id: a.payment_id, invoice_id: inv.id, vendor_id: inv.vendor_id, applied_cents: Number(a.applied_cents), payment_date: day(p.payment_date), bill_effective_date: invoiceDates[inv.id].effective });
  }
  return out;
}

function openApAsOf({ invoices, jesById, applications, paymentsById, asOf, cutoverDate = null }) {
  const { invoiceDates } = apTimeline({ invoices, jesById, cutoverDate });
  const paidByInvoice = {};
  for (const a of applications) {
    if (!paymentCounts(paymentsById[a.payment_id], asOf)) continue;
    paidByInvoice[a.invoice_id] = (paidByInvoice[a.invoice_id] || 0) + Number(a.applied_cents || 0);
  }
  const rows = [];
  for (const inv of invoices) {
    const balance = invoiceBalanceAsOf(inv, invoiceDates, paidByInvoice[inv.id], asOf);
    if (balance != null && balance > 0) rows.push({ ...inv, effective_date: invoiceDates[inv.id].effective, balance_cents: balance });
  }
  // Unapplied vendor credits on asOf: total_cents = balance_cents = -applied, so every reader's "total - paid" is the
  // same negative balance. Shown under the vendor, dated the payment, naming the bill it is applied to later.
  const invById = Object.fromEntries(invoices.map((i) => [i.id, i]));
  for (const x of prepaymentsAsOf({ invoices, invoiceDates, applications, paymentsById, asOf })) {
    const inv = invById[x.invoice_id];
    rows.push({ id: `prepayment:${x.payment_id}:${x.invoice_id}`, kind: 'vendor_prepayment', vendor_id: inv.vendor_id, vendors: inv.vendors,
      vendor_invoice_number: `Prepayment (applied to ${inv.vendor_invoice_number ? `#${inv.vendor_invoice_number}` : 'a bill'} dated ${day(inv.invoice_date) || x.bill_effective_date})`,
      invoice_date: x.payment_date, due_date: x.payment_date, total_cents: -x.applied_cents, amount_paid_cents: 0, balance_cents: -x.applied_cents, status: 'unapplied_credit',
      payment_id: x.payment_id, applied_to_invoice_id: inv.id, effective_date: x.payment_date, bill_effective_date: x.bill_effective_date });
  }
  return rows;
}

async function pageAll(supabase, table, cols, apply) {
  const out = [];
  for (let f = 0; ; f += 1000) {
    let q = supabase.from(table).select(cols).order('id').range(f, f + 999);
    if (apply) q = apply(q);
    const { data, error } = await q;
    if (error) throw error;
    out.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return out;
}

async function loadOpenApAsOf(supabase, cid, asOf, vendorId = null) {
  const invoices = await pageAll(supabase, 'ap_invoices',
    'id, vendor_id, vendor_invoice_number, invoice_date, due_date, total_cents, amount_paid_cents, status, voided_at, posting_journal_entry_id, cutover_review, vendors:vendor_id(name, category)',
    (q) => (vendorId ? q.eq('community_id', cid).eq('vendor_id', vendorId) : q.eq('community_id', cid)));
  const { data: com, error: cErr } = await supabase.from('communities').select('gl_cutover_date').eq('id', cid).single();
  if (cErr) throw cErr;
  const jes = await pageAll(supabase, 'journal_entries', 'id, reference, posting_date, status, reverses_je_id, void_reversal_je_id, source_reference, description', (q) => q.eq('community_id', cid));
  const jesById = Object.fromEntries(jes.map((j) => [j.id, j]));
  const ids = invoices.map((i) => i.id);
  const applications = [];
  for (let i = 0; i < ids.length; i += 150) applications.push(...(await pageAll(supabase, 'ap_payment_applications', 'id, payment_id, invoice_id, applied_cents', (q) => q.in('invoice_id', ids.slice(i, i + 150)))));
  const payIds = [...new Set(applications.map((a) => a.payment_id))];
  const payments = [];
  for (let i = 0; i < payIds.length; i += 150) payments.push(...(await pageAll(supabase, 'ap_payments', 'id, payment_date, status, voided_at, posting_journal_entry_id', (q) => q.in('id', payIds.slice(i, i + 150)))));
  // A voided payment's void date is the posting date of its GL void reversal (else voided_at).
  for (const p of payments) { const pj = p.posting_journal_entry_id && jesById[p.posting_journal_entry_id]; const rv = pj && pj.void_reversal_je_id && jesById[pj.void_reversal_je_id]; p.void_date = rv ? rv.posting_date : null; }
  return openApAsOf({ invoices, jesById, applications, paymentsById: Object.fromEntries(payments.map((p) => [p.id, p])), asOf, cutoverDate: com.gl_cutover_date || null });
}

module.exports = { openApAsOf, loadOpenApAsOf, apTimeline, paymentCounts, invoiceBalanceAsOf, billAfter, prepaymentsAsOf };
