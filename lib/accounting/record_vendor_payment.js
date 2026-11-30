// ============================================================================
// lib/accounting/record_vendor_payment.js  (Ed 2026-07-12)
// ----------------------------------------------------------------------------
// The single path that records an already-handled vendor payment to the GL:
// Dr the expense account / Cr 1000 Operating Cash, flagged needs_review for
// month-end. ONE implementation shared by Emma's "Record to GL" button and the
// hands-off auto-record at ingest, so a click and an auto-run can never diverge.
// Guarded: returns an { error } instead of posting when it isn't sure.
// ============================================================================
const { createClient } = require('@supabase/supabase-js');
const { suggestClassification } = require('./gl_classifier');
const { postJournalEntry } = require('./posting');
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

// Returns { ok, je_id, gl_account_id } or { error } — never throws for the
// expected guard cases (missing community/amount/account, closed period).
// Is there already a posted entry to this account, for this exact amount, within
// `windowDays` of `postingDate`? That's the fingerprint of the same payment
// described by a second notification email. Returns the existing entry or null.
async function findSamePayment({ communityId, acctId, amountCents, postingDate, windowDays = 14 }) {
  try {
    const base = postingDate ? new Date(postingDate) : new Date();
    if (isNaN(base.getTime())) return null;
    const lo = new Date(base.getTime() - windowDays * 86400000).toISOString().slice(0, 10);
    const hi = new Date(base.getTime() + windowDays * 86400000).toISOString().slice(0, 10);
    const { data, error } = await supabase.from('journal_entry_lines')
      .select('journal_entry_id, journal_entries!inner(id, community_id, posting_date, status, description)')
      .eq('account_id', acctId)
      .eq('debit_cents', amountCents)
      .eq('journal_entries.community_id', communityId)
      .eq('journal_entries.status', 'posted')
      .gte('journal_entries.posting_date', lo)
      .lte('journal_entries.posting_date', hi)
      .limit(1);
    if (error || !data || !data.length) return null;
    const je = data[0].journal_entries;
    return { je_id: je.id, posting_date: je.posting_date, description: je.description };
  } catch (_) { return null; }
}

// A payment that clears an OPEN bill (Ed 2026-11-15). An autopay confirmation for a bill already
// accrued in Payables must be recorded against that bill (Mark paid, ACH: Dr AP / Cr Cash), never
// straight to expense, or the expense counts twice and the bill stays open to be paid again. The
// Still Creek MUD 162 autopays ($361.42, $1,857.27) did exactly that. Matched on the association
// and the amount still owed (the vendor record can differ: "billed via SI Environmental"), for a
// bill dated up to 90 days before the payment. Pure.
const OPEN_PAYABLE_STATUSES = ['awaiting_approval', 'on_hold', 'approved', 'partially_paid', 'scheduled'];
function matchOpenPayables(rows, { amountCents, postingDate }) {
  const pd = String(postingDate || new Date().toISOString()).slice(0, 10);
  const from = new Date(pd + 'T00:00:00Z'); from.setUTCDate(from.getUTCDate() - 90);
  const to = new Date(pd + 'T00:00:00Z'); to.setUTCDate(to.getUTCDate() + 5);
  return (rows || []).filter((r) => OPEN_PAYABLE_STATUSES.includes(r.status)
    && Number(r.total_cents || 0) - Number(r.amount_paid_cents || 0) === amountCents
    && String(r.invoice_date || '') >= from.toISOString().slice(0, 10) && String(r.invoice_date || '') <= to.toISOString().slice(0, 10));
}
async function findOpenPayables({ communityId, amountCents, postingDate }) {
  const { data, error } = await supabase.from('ap_invoices').select('id, vendor_invoice_number, invoice_date, total_cents, amount_paid_cents, status, vendors(name)')
    .eq('community_id', communityId).in('status', OPEN_PAYABLE_STATUSES).limit(500);
  if (error) throw new Error('open payables lookup: ' + error.message);
  return matchOpenPayables(data, { amountCents, postingDate });
}

// A payment ALREADY RECORDED in Payables (2026-11-28 control fix). A vendor "Payment Success"
// email for an auto-draft that Payables already recorded (an ap_payments row: Dr AP / Cr Cash,
// usually entered ahead of the draft date) must never post a second time as Dr expense / Cr Cash.
// Every MUD auto-draft was booked twice that way: Waterview JE-2026-00275, -00427/428/430,
// -00487..00490; LOPF Barker Cypress MUD JE-2026-00193, -00322..00326; Still Creek SI
// Environmental JE-2026-00162, -00163, -00183. Matched on the association, the exact amount and a
// payment date within PAID_WINDOW_DAYS of the email; a bill marked paid for that amount in the
// same window counts too. Same vendor -> the email is linked to that payment and nothing posts.
// Any other match (different or unknown vendor, more than one candidate) -> held for a person,
// never posted. Pure.
const PAID_WINDOW_DAYS = 10;
const _day = (d) => Date.parse(String(d || '').slice(0, 10) + 'T00:00:00Z');
function matchRecordedPayables({ payments = [], paidInvoices = [] }, { amountCents, postingDate, vendorId = null }) {
  const pd = _day(postingDate || new Date().toISOString());
  const near = (d) => d && Number.isFinite(_day(d)) && Math.abs(_day(d) - pd) <= PAID_WINDOW_DAYS * 86400000;
  const pays = (payments || []).filter((p) => p.status !== 'voided' && Number(p.amount_cents) === amountCents && near(p.payment_date));
  const bills = (paidInvoices || []).filter((i) => i.status === 'paid' && Number(i.total_cents) === amountCents && near(i.paid_at));
  if (!pays.length && !bills.length) return { action: 'none', payments: [], invoices: [] };
  const sameVendor = vendorId ? pays.filter((p) => p.vendor_id === vendorId) : [];
  if (sameVendor.length === 1) return { action: 'link', payment: sameVendor[0], payments: pays, invoices: bills };
  return { action: 'review', payments: pays, invoices: bills };
}
async function findRecordedPayables({ communityId, amountCents, postingDate }) {
  const base = _day(postingDate || new Date().toISOString());
  const lo = new Date(base - PAID_WINDOW_DAYS * 86400000).toISOString().slice(0, 10);
  const hi = new Date(base + PAID_WINDOW_DAYS * 86400000).toISOString().slice(0, 10);
  const { data: payments, error: pErr } = await supabase.from('ap_payments')
    .select('id, vendor_id, payment_date, amount_cents, payment_method, status, posting_journal_entry_id, vendors(name)')
    .eq('community_id', communityId).eq('amount_cents', amountCents).neq('status', 'voided')
    .gte('payment_date', lo).lte('payment_date', hi).limit(20);
  if (pErr) throw new Error('recorded payments lookup: ' + pErr.message);
  const { data: paidInvoices, error: iErr } = await supabase.from('ap_invoices')
    .select('id, vendor_id, vendor_invoice_number, invoice_date, total_cents, status, paid_at, vendors(name)')
    .eq('community_id', communityId).eq('status', 'paid').eq('total_cents', amountCents)
    .gte('paid_at', lo).lte('paid_at', hi + 'T23:59:59Z').limit(20);
  if (iErr) throw new Error('paid bills lookup: ' + iErr.message);
  return { payments: payments || [], paidInvoices: paidInvoices || [] };
}

async function recordVendorPaymentToGL({ communityId, amountCents, glAccountId, vendorId, vendorName, description, postingDate, sourceRef, notes, allowDuplicate = false }) {
  if (!communityId) return { error: 'no_community' };
  { const own = await require('./ownership').accountingStatusFor(supabase, communityId);
    if (!own.enabled) return { error: 'financials_not_enabled', detail: own.reason }; }
  if (!amountCents || !Number.isInteger(amountCents) || amountCents <= 0) return { error: 'no_amount' };

  let acctId = glAccountId || null;
  let reason = 'Learned vendor mapping';
  if (!acctId) {
    const cls = await suggestClassification({ communityId, vendorId: vendorId || null, vendorName: vendorName || null, description: description || '', isPaymentLeg: false });
    acctId = cls.account_id; reason = cls.reason || reason;
    if (!acctId) return { error: 'no_account' };
  }
  const cash = await suggestClassification({ communityId, isPaymentLeg: true });
  if (!cash.account_id) return { error: 'no_cash' };

  // IDEMPOTENCY — never post the same source document twice. Emma's "Record to
  // GL" button and the hands-off auto-record share this path, and a vendor email
  // can arrive or ingest more than once (duplicate delivery, a re-pull, a double
  // click). Without this, one bill could hit the GL two or three times. If a JE
  // already carries this source_reference for this community, return it instead
  // of posting again. (Real-money guard — Ed 2026-07-13.)
  if (sourceRef) {
    const { data: existing } = await supabase.from('journal_entries')
      .select('id').eq('community_id', communityId).eq('source_reference', sourceRef).limit(1);
    if (existing && existing.length) return { ok: true, je_id: existing[0].id, gl_account_id: acctId, duplicate: true };
  }

  // SAME-PAYMENT detection across DIFFERENT emails. source_ref catches the same
  // email twice; it does NOT catch two different emails describing one payment —
  // and utilities send exactly that (a North Mission Glen MUD auto-pay arrives as
  // "Auto-Pay Status" then "Auto-Pay Successfully Submitted", 3 days apart, same
  // amount). Both would post and double-count the water bill. So look for a
  // posted entry to the SAME account, SAME amount, within 14 days — long enough
  // to span the two notifications, short enough to never flag next month's
  // (identical, flat) utility bill. DETECT + confirm, never silent-block: a real
  // second identical payment must still be possible. (Ed 2026-07-16.)
  if (!allowDuplicate) {
    const dup = await findSamePayment({ communityId, acctId, amountCents, postingDate, windowDays: 14 });
    if (dup) return { error: 'suspected_duplicate', existing: dup, gl_account_id: acctId };
  }
  // Never bypassed by allowDuplicate: a payment Payables already recorded is not a second expense.
  // Same vendor -> link the email to that payment, post nothing; anything else -> a person decides.
  const recorded = matchRecordedPayables(await findRecordedPayables({ communityId, amountCents, postingDate }), { amountCents, postingDate, vendorId });
  if (recorded.action === 'link') {
    return { ok: true, linked: true, duplicate: true, ap_payment_id: recorded.payment.id, je_id: recorded.payment.posting_journal_entry_id || null, gl_account_id: acctId };
  }
  if (recorded.action === 'review') return { error: 'paid_in_payables', payments: recorded.payments, invoices: recorded.invoices, gl_account_id: acctId };

  // Never bypassed by allowDuplicate: confirming "not a duplicate payment" does not make a payment
  // for an open bill an expense.
  const openBills = await findOpenPayables({ communityId, amountCents, postingDate });
  if (openBills.length) return { error: 'open_payable', invoices: openBills, gl_account_id: acctId };

  try {
    const je = await postJournalEntry({
      community_id: communityId,
      posting_date: postingDate || new Date().toISOString().slice(0, 10),
      description: String(description || 'Vendor payment').slice(0, 120),
      source_module: 'manual', source_reference: sourceRef || null,
      ap_posting: true,   // vendor payment dated before GL cutover is refused (converted period)
      notes: notes || null,
      lines: [
        { account_id: acctId, debit_cents: amountCents, credit_cents: 0 },
        { account_id: cash.account_id, debit_cents: 0, credit_cents: amountCents },
      ],
    });
    const jeId = je && je.entry ? je.entry.id : null;
    if (jeId) { try { await supabase.from('journal_entries').update({ needs_review: true, classification_reason: reason }).eq('id', jeId); } catch (_) {} }
    return { ok: true, je_id: jeId, gl_account_id: acctId };
  } catch (e) {
    if (e.code === 'period_closed') return { error: 'period_closed' };
    if (e.code === 'before_gl_cutover') return { error: 'before_gl_cutover', message: e.message };
    // Lost the race to a concurrent post of the SAME source document — the
    // partial unique index (uq_je_email_source_ref, migration 342) rejected the
    // second insert. Return the entry that won so a double-fire reads as "already
    // recorded", never a 500 and never a second posting. Belt to the
    // check-then-act idempotency braces above. (Ed 2026-08-01.)
    if ((e.code === '23505' || /duplicate key|unique constraint/i.test(String(e.message || ''))) && sourceRef) {
      const { data: existing } = await supabase.from('journal_entries')
        .select('id').eq('community_id', communityId).eq('source_reference', sourceRef).limit(1);
      if (existing && existing.length) return { ok: true, je_id: existing[0].id, gl_account_id: acctId, duplicate: true };
    }
    throw e;
  }
}

// Pull the single postable dollar amount (in cents) — the one figure that left
// (or will leave) the operating account — from classifier-extracted amount
// strings. Returns null only when the amount is GENUINELY ambiguous, so a dead
// button never appears where a real amount exists.
//
// The base+fee+total case is NOT ambiguous. Utility/water-district auto-pay
// confirmations (Inframark/Starnik) itemize the charge, a small processing fee,
// and the total — e.g. ["$407.25","$1.00","$408.25"]. The old "exactly one
// distinct amount" rule read that as three amounts and gave up, so every one of
// those payments sat un-postable in Emma's inbox (Ed 2026-07-20). When the
// largest amount equals the sum of the others (within a cent of rounding), that
// largest IS the total that hit the bank — post it. Everything posts as
// needs_review and is dedup-guarded, so resolving the total is safe.
function singleAmountCents(amounts) {
  const cents = [...new Set((Array.isArray(amounts) ? amounts : [])
    .map((a) => { const n = parseFloat(String(a).replace(/[^0-9.]/g, '')); return Number.isFinite(n) ? Math.round(n * 100) : null; })
    .filter((x) => x && x > 0))];
  if (cents.length === 1) return cents[0];
  if (cents.length === 0) return null;
  // base(s) + fee + total: the max equals the sum of the rest → the max is the total.
  const sorted = [...cents].sort((a, b) => a - b);
  const total = sorted[sorted.length - 1];
  const sumRest = sorted.slice(0, -1).reduce((s, x) => s + x, 0);
  if (Math.abs(sumRest - total) <= 1) return total;
  return null; // truly ambiguous (e.g. two unrelated bills, no stated total) — still blocks
}

module.exports = { recordVendorPaymentToGL, singleAmountCents, findSamePayment, matchOpenPayables, OPEN_PAYABLE_STATUSES, matchRecordedPayables, PAID_WINDOW_DAYS };
