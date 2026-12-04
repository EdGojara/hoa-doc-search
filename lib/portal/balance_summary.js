// ============================================================================
// lib/portal/balance_summary.js  (Ed 2026-12-04)
// ----------------------------------------------------------------------------
// Ed: "I want the balance prominently displayed at the top of the homeowner portal to include the 2027 annual
// assessment. Show the existing balance, upcoming annual assessment, assessment due date and total payable together
// at the top. Homeowners should immediately understand how much they need to pay, including their 2027 assessment.
// Distinguish the amount currently due from the upcoming assessment so we don't incorrectly represent it as
// delinquent. This is a presentation change, not an instruction to post the assessment early. Make sure the
// assessment is not counted twice once it is officially billed and that prepaid assessments are properly reflected.
// ... Use the verified ledger-through date for the balance display rather than the last transaction date."
//
// ONE summary, built here and sent by every portal endpoint that shows a balance (/me, /balance, the account view),
// so the home card, the balance page and Pay can never disagree:
//   current     the lot's ledger balance (due now; a credit is shown as a credit, never as an amount due)
//   upcoming    the coming year's confirmed assessment with this lot's due date, NOT YET DUE (never past due);
//               null once the year is billed (it is then inside the current balance: lib/portal/upcoming_assessment
//               returns no line when the association's billing entry or a charge for that year is on the lot)
//   pending     payments already made and not yet on the ledger (ACH processing, settled not yet posted)
//   total       max(0, current + upcoming - pending): the same figure Pay takes as the full amount
//               (lib/payments/assessment_checkout) and the statement's "pay this amount". A prepaid assessment is
//               a payment on the ledger: the balance is a credit, so the total nets to $0 and nobody pays twice.
//   as_of       the VERIFIED ledger-through date, never the date of the lot's last transaction: the later of the
//               date the owner verified the association's ledger complete through (portal_module_config
//               homeowner_financials.ledger_through, else the day he verified balances) and Kat's confirmed balance
//               cutoff for the association (lib/accounting/balance_cutoff: every receipt, adjustment and interest
//               run through that date processed). A lot with no activity since August still reads "as of" that date.
// Nothing is posted here.
// ============================================================================
'use strict';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const isIso = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
function longDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
  return m ? `${MONTHS[Number(m[2]) - 1]} ${Number(m[3])}, ${m[1]}` : null;
}

/** PURE: the verified ledger-through date. -> { date, basis } or null. Never a transaction date. */
function verifiedThrough({ ownerStated = null, ownerVerifiedDay = null, cutoff = null } = {}) {
  const cands = [];
  if (isIso(ownerStated)) cands.push({ date: ownerStated, basis: 'owner_verified_ledger_through' });
  else if (isIso(ownerVerifiedDay)) cands.push({ date: ownerVerifiedDay, basis: 'owner_verified_balances' });
  if (cutoff && cutoff.state === 'confirmed' && isIso(cutoff.cutoff_date)) cands.push({ date: cutoff.cutoff_date, basis: 'balance_cutoff_confirmed' });
  if (!cands.length) return null;
  return cands.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))[0];
}

/**
 * PURE: the summary. balanceCents: the lot's ledger balance (positive = owed, negative = credit), or null when unknown.
 * upcoming: the upcoming_assessment line (or null). pendingCents: payments in process. through: verifiedThrough().
 * -> null when the balance is unknown (nothing is guessed).
 */
/** PURE: the amount to pay, the ONE formula the summary and the payment amount share: ledger balance + the
 *  not-yet-billed upcoming assessment - payments in process, never below zero. */
function payableParts({ balanceCents, upcoming = null, pendingCents = 0 }) {
  const bal = Math.round(Number(balanceCents));
  const pend = Math.max(0, Math.round(Number(pendingCents) || 0));
  const up = upcoming && Number(upcoming.amount_cents) > 0 && !upcoming.billed ? upcoming : null;
  const upCents = up ? Math.round(Number(up.amount_cents)) : 0;
  return { bal, pend, up, upCents, total: Math.max(0, bal + upCents - pend) };
}
function payableCents(args) { return payableParts(args).total; }

function summarize({ balanceCents, upcoming = null, pendingCents = 0, through = null }) {
  if (balanceCents == null || !Number.isFinite(Number(balanceCents))) return null;
  const { bal, pend, up, upCents, total } = payableParts({ balanceCents, upcoming, pendingCents });
  return {
    current: {
      cents: bal,
      kind: bal > 0 ? 'due' : bal < 0 ? 'credit' : 'zero',
      label: bal < 0 ? 'Credit on account' : 'Current balance',
      note: bal > 0 ? 'Due now' : bal < 0 ? 'Applied to your next charges' : 'Nothing currently due',
    },
    upcoming: up ? {
      cents: upCents,
      fiscal_year: up.fiscal_year,
      due_date: up.due_date,
      label: `${up.fiscal_year} annual assessment`,
      note: `Due ${longDate(up.due_date)}`,
      status: 'Not yet due',
    } : null,
    pending: pend > 0 ? { cents: pend, label: 'Payment in process', note: 'Already paid; not yet posted to your account' } : null,
    total_payable_cents: total,
    total_label: up ? 'Total to pay' : 'Amount due',
    total_note: up
      ? (total === 0 ? `Your ${up.fiscal_year} assessment is covered. Nothing more to pay.` : `Pay by ${longDate(up.due_date)}. You can pay in full or in part; a payment made before the assessment is billed is held as a prepayment.`)
      : (total === 0 ? 'Nothing to pay right now.' : 'Due now.'),
    as_of: through ? through.date : null,
    as_of_basis: through ? through.basis : null,
    as_of_label: through ? `Account balance as of ${longDate(through.date)}` : null,
  };
}

/** The verified ledger-through date for an association. access: decideFinancialAccess() result. Never throws. */
async function verifiedThroughFor(supabase, { communityId, access, fiscalYears = null }) {
  let cutoff = null;
  try {
    const BC = require('../accounting/balance_cutoff');
    const now = new Date().getUTCFullYear();
    for (const fy of (fiscalYears || [now + 1, now])) {
      const c = await BC.readCutoff(supabase, { community_id: communityId, fiscal_year: fy });
      if (c && c.state === 'confirmed' && isIso(c.cutoff_date) && (!cutoff || c.cutoff_date > cutoff.cutoff_date)) cutoff = c;
    }
  } catch (e) { console.warn('[balance_summary] cutoff read failed (owner-verified date only):', e.message); }
  const ownerStated = access && isIso(access.ledger_through) ? access.ledger_through : null;
  const ownerVerifiedDay = access && isIso(access.balance_as_of) ? access.balance_as_of : null;
  return verifiedThrough({ ownerStated, ownerVerifiedDay, cutoff });
}

/** The summary for one lot. upcoming: the line the endpoint already has (or undefined to look it up). Never throws. */
async function summaryFor(supabase, { communityId, propertyId, balanceCents, access, upcoming }) {
  try {
    if (balanceCents == null) return null;
    const UA = require('./upcoming_assessment');
    const line = upcoming === undefined ? await UA.upcomingAssessmentFor(supabase, { communityId, propertyId }) : upcoming;
    // Pending payments: from the line's totals when present (same read), else read here; unreadable -> no summary.
    let pending = line && line.pending_payments_cents != null ? Number(line.pending_payments_cents) : null;
    if (pending == null) pending = await UA.pendingPaymentsCents(supabase, propertyId);
    const through = await verifiedThroughFor(supabase, { communityId, access });
    return summarize({ balanceCents, upcoming: line, pendingCents: pending, through });
  } catch (e) {
    console.warn('[balance_summary] summary unavailable:', e.message);
    return null;
  }
}

module.exports = { verifiedThrough, summarize, payableCents, payableParts, verifiedThroughFor, summaryFor, longDate };
