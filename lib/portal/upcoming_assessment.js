// ============================================================================
// lib/portal/upcoming_assessment.js  (Ed 2026-12-01)
// ----------------------------------------------------------------------------
// Ed: "Ensure homeowners can distinguish their current balance from their
// upcoming 2027 assessment. I do not want to post the 2027 assessments
// prematurely simply to make the portal balances match the statements. Display
// upcoming assessments separately if necessary."
//
// The portal balance stays the lot's CURRENT balance from its ledger. This adds
// one separate, clearly labeled line, never added to that balance:
//   "Upcoming: 2027 annual assessment $615.00, due January 1, 2027. Not yet billed."
//
// Source: the association's CONFIRMED rate for the coming year in
// community_assessment_rate_history (owner_class homeowner; the same row the
// annual statement run must match, scripts/build_annual_statements.js), with
// its effective_date as the due date (the statements' due date).
//
// Shown ONLY when all hold (otherwise nothing is shown, nothing is guessed):
//   * exactly one confirmed homeowner rate exists for a fiscal year whose
//     effective date is still in the future (no confirmed rate: e.g. Still Creek);
//   * the year has not been billed: no annual billing entry for the
//     association (JE-<year>-ASMT-BILL, lib/accounting/assessment_billing.js) and
//     no assessment charge on this lot's ledger dated in that year. Once billed it
//     is part of the current balance, so the line disappears;
//   * the caller only asks when the association's balances are shown.
// Nothing is posted here.
//
// Payable now (Ed 2026-12-04): "Show the current balance, upcoming assessment,
// applicable due date and total amount payable, net of any existing credits.
// Homeowners should be able to pay their 2027 assessment now, including full or
// partial payments. Payments received before January 1 should be recorded as
// prepaid assessments without prematurely recognizing 2027 assessment revenue.
// The portal and annual statements need to agree."
// So the line also carries the lot's current balance (the same ledger balance
// Pay charges against, lib/payments/payment_identity) and the total payable,
// current balance + upcoming assessment, net of credits, never below zero: the
// annual statement's "pay this amount". Pay (lib/payments/assessment_checkout)
// takes that total as the full amount. Nothing is billed early: a payment
// beyond what is owed today posts receivable first and the rest to Prepaid
// Assessments (migration 599), applied when the 2027 charge comes due.
// FAIL-CLOSED: any lookup error shows no line.
// ============================================================================
'use strict';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

function longDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
  if (!m) return null;
  return `${MONTHS[Number(m[2]) - 1]} ${Number(m[3])}, ${m[1]}`;
}
const dollars = (c) => '$' + (Number(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// Central-time calendar date, the business day the association runs on.
function todayCentral(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

/**
 * PURE: the line for one lot, or null.
 *   rates: community_assessment_rate_history rows for the association
 *   billedYears: Set of fiscal years with an association billing entry
 *   lotChargeYears: Set of fiscal years with an assessment charge on this lot
 */
function decideUpcoming({ rates, billedYears, lotChargeYears, today }) {
  const future = (rates || []).filter((r) => r && String(r.owner_class || '') === 'homeowner'
    && /^\d{4}-\d{2}-\d{2}/.test(String(r.effective_date || '')) && String(r.effective_date).slice(0, 10) > today
    && Number.isInteger(Number(r.fiscal_year)) && Number(r.annual_amount_cents) > 0);
  if (!future.length) return null;
  const year = Math.min(...future.map((r) => Number(r.fiscal_year)));
  const rows = future.filter((r) => Number(r.fiscal_year) === year);
  if (rows.length !== 1) return null;   // ambiguous: say nothing
  if ((billedYears && billedYears.has(year)) || (lotChargeYears && lotChargeYears.has(year))) return null;
  const r = rows[0];
  const due = String(r.effective_date).slice(0, 10);
  const amount = Math.round(Number(r.annual_amount_cents));
  return {
    fiscal_year: year,
    amount_cents: amount,
    due_date: due,
    billed: false,
    label: `Upcoming: ${year} annual assessment ${dollars(amount)}, due ${longDate(due)}`,
    note: 'Not yet billed. It is not part of your current balance and is not included when you pay today.',
  };
}

/** PURE: the line with another due date (label and due_date agree). */
function withDueDate(line, due) {
  return { ...line, due_date: due, label: `Upcoming: ${line.fiscal_year} annual assessment ${dollars(line.amount_cents)}, due ${longDate(due)}` };
}

/** PURE: the amount payable now: current balance + upcoming assessment, net of credits and of payments
 *  already made that are not yet on the ledger (pendingCents), never below 0. */
function payableTotal(balanceCents, line, pendingCents = 0) {
  const bal = Math.round(Number(balanceCents) || 0);
  const up = line && Number(line.amount_cents) > 0 ? Math.round(Number(line.amount_cents)) : 0;
  const pend = Math.max(0, Math.round(Number(pendingCents) || 0));
  return { current_balance_cents: bal, upcoming_cents: up, pending_payments_cents: pend, total_payable_cents: Math.max(0, bal + up - pend) };
}

/** PURE: the line with the lot's current balance and the total payable (label, note and totals agree). */
function withTotals(line, balanceCents, pendingCents = 0) {
  const t = payableTotal(balanceCents, line, pendingCents);
  const credit = t.current_balance_cents < 0 ? `, less your credit of ${dollars(-t.current_balance_cents)}` : '';
  const pending = t.pending_payments_cents > 0 ? `, less your payment of ${dollars(t.pending_payments_cents)} in process` : '';
  return { ...line, ...t,
    total_label: `Total amount payable: ${dollars(t.total_payable_cents)}`,
    total_basis: `Current balance ${dollars(Math.max(0, t.current_balance_cents))} plus the ${line.fiscal_year} assessment ${dollars(t.upcoming_cents)}${credit}${pending}`,
    note: `Not yet billed. You can pay it now, in full or in part. A payment made before it is billed is held as a prepaid assessment and applied when it comes due on ${longDate(line.due_date)}.` };
}

/** PURE: a homeowner assessment payment already made but not yet on the lot's ledger: still processing (ACH),
 *  or settled and not yet posted (posting pending, blocked or held for review). Posted or reversed payments are in
 *  the ledger balance already; the owner's live $1 verification is refunded and never counts. */
function isPendingPayment(p) {
  if (!p || p.product_type !== 'assessment_payment' || p.fee_type !== 'assessment' || p.initiated_by === 'live_verification') return false;
  if (p.settlement_state === 'processing') return true;
  return p.settlement_state === 'settled' && !['posted', 'reversed'].includes(String(p.posting_state || ''));
}

/** Payments on this lot already made and not yet on its ledger, in cents. Throws on a read error (callers fail closed). */
async function pendingPaymentsCents(supabase, propertyId) {
  const { data, error } = await supabase.from('payments').select('product_type, fee_type, initiated_by, settlement_state, posting_state, amount_cents')
    .eq('property_id', propertyId).eq('product_type', 'assessment_payment').eq('fee_type', 'assessment').in('settlement_state', ['processing', 'settled']).limit(200);
  if (error) throw new Error('pending payments: ' + error.message);
  return (data || []).filter(isPendingPayment).reduce((t, p) => t + Math.abs(Number(p.amount_cents) || 0), 0);
}

/**
 * The upcoming assessment line for one lot, or null. Never throws.
 *   { communityId, propertyId }  options: { now }
 */
async function upcomingAssessmentFor(supabase, { communityId, propertyId }, { now } = {}) {
  if (!communityId || !propertyId) return null;
  try {
    const today = todayCentral(now || new Date());
    const { data: rates, error } = await supabase.from('community_assessment_rate_history')
      .select('fiscal_year, owner_class, annual_amount_cents, effective_date')
      .eq('community_id', communityId).eq('owner_class', 'homeowner').gt('effective_date', today);
    if (error) throw new Error('rates: ' + error.message);
    if (!rates || !rates.length) return null;
    const years = [...new Set(rates.map((r) => Number(r.fiscal_year)).filter(Number.isInteger))];
    const { data: jes, error: jeErr } = await supabase.from('journal_entries').select('reference')
      .eq('community_id', communityId).in('reference', years.map((y) => `JE-${y}-ASMT-BILL`));
    if (jeErr) throw new Error('billing entries: ' + jeErr.message);
    const billedYears = new Set((jes || []).map((j) => Number(String(j.reference).slice(3, 7))));
    const first = Math.min(...years);
    const { data: charges, error: cErr } = await supabase.from('homeowner_transactions')
      .select('transaction_date, charge_category, txn_type, amount_cents')
      .eq('property_id', propertyId).eq('charge_category', 'assessment').gte('transaction_date', `${first}-01-01`).limit(50);
    if (cErr) throw new Error('lot charges: ' + cErr.message);
    const lotChargeYears = new Set((charges || []).filter((t) => Number(t.amount_cents) > 0).map((t) => Number(String(t.transaction_date).slice(0, 4))));
    const line = decideUpcoming({ rates, billedYears, lotChargeYears, today });
    // The applicable due date (Ed 2026-12-01, migration 633): this lot's governing-document date where the
    // association's documents set one (Canyon Gate Sections 1-7 January 15, Section 8 January 1); no date for a
    // lot in such an association -> no line (fail closed). Otherwise the confirmed rate's effective date, as before.
    if (!line) return null;
    const lot = await require('../accounting/assessment_due_dates').dueDateFor(supabase, { communityId, propertyId, fiscalYear: line.fiscal_year });
    if (lot.configured && !lot.due_date) return null;
    const dated = lot.configured ? withDueDate(line, lot.due_date) : line;
    // The current balance Pay charges against (same source), for the total payable. Unreadable -> the line
    // without totals (no total is guessed).
    // Payments already made and not yet on the ledger are netted out (Ed 2026-12-04: "pending ACH payments
    // and completed prepaid payments are reflected correctly so homeowners aren't prompted to pay the same
    // assessment twice"). Either unreadable -> no total (none is guessed).
    let idr = null; let pending = null;
    try {
      idr = await require('../payments/payment_identity').resolvePaymentIdentity(supabase, propertyId);
      pending = await pendingPaymentsCents(supabase, propertyId);
    } catch (e) { console.warn('[upcoming_assessment] current balance unavailable (no total shown):', e.message); }
    return idr && idr.ok && pending != null ? withTotals(dated, idr.identity.balance_cents, pending) : dated;
  } catch (e) {
    console.warn('[upcoming_assessment] lookup failed (no line shown):', e.message);
    return null;
  }
}

module.exports = { decideUpcoming, upcomingAssessmentFor, withDueDate, withTotals, payableTotal, isPendingPayment, pendingPaymentsCents, longDate, todayCentral };
