// ============================================================================
// lib/payments/autopay_jobs.js — the two scheduled halves of autopay.
// ----------------------------------------------------------------------------
// The engine in autopay.js decides; this supplies how a notice is sent, and
// wires both jobs into the existing scheduler (no new timers).
//
// THEY RUN AT DIFFERENT HOURS, DELIBERATELY. Notices go out at 07:00 and
// charges at 09:00. If a notice job stalls or fails, the charge run finds no
// valid notice and skips rather than debiting an amount nobody was told about.
//
// The 07:00 job first catches up on what happened since yesterday, so today's
// notices reflect it:
//   1. reconcileOutcomes: AutoPay payments the webhook or a refund CHANGED since
//      the last run (returns, settlement, refunds, chargebacks). Bounded by
//      activity, not a scan of every enrollment.
//   2. sweepAuthorizations: renewed-authorization notices after a terms or fee
//      change (21 days ahead), and confirmation of cancellations the database
//      made (a recorded sale ends the seller's AutoPay).
//   3. sendDueNotices.
//
// Nothing here runs unless AUTOPAY_CHARGES_ENABLED=true (default OFF), or under
// a TEST key for a demo community.
// ============================================================================
const { sendDueNotices, chargeDue, reconcileOutcomes, sweepAuthorizations, defaultDeps } = require('./autopay');

/**
 * The Regulation E advance notice (terms 5.3): the exact amount, fee, total and
 * date, sent once per payment date and total. Throws when it was not sent, so
 * the caller records no notice and the charge gate refuses.
 */
async function sendNotice({ autopay, amountCents, feeCents = 0, totalCents, feeLabel, retry = false }, deps = defaultDeps()) {
  if (!autopay || !autopay.payer_email) throw new Error('no email on file for this autopay');
  if (!Number.isInteger(totalCents) || totalCents !== amountCents + feeCents) throw new Error('notice total does not equal assessment + fee; not sent');
  const { sendAutopayEmail } = require('./autopay_emails');
  const r = await sendAutopayEmail(deps, {
    autopay, kind: 'advance_notice', dedupeKey: `notice:${autopay.next_charge_at}:${totalCents}`,
    data: { amountCents, feeCents, totalCents, feeLabel, retry, nextChargeAt: autopay.next_charge_at },
  });
  if (r.action !== 'sent' && r.action !== 'already_sent') throw new Error(`advance notice not sent (${r.action}${r.error || r.reason ? `: ${r.error || r.reason}` : ''})`);
  return r;
}

/** Catch-up and notices due today. Runs before the charge job, every day. */
async function runNoticeJob() {
  const rec = await reconcileOutcomes({});
  if (rec && (rec.returned || rec.refunds || rec.chargebacks || rec.settled)) console.log('[autopay] reconciled', JSON.stringify(rec));
  const sw = await sweepAuthorizations({});
  if (sw && (sw.reauth_notified || sw.confirmations)) console.log('[autopay] authorizations', JSON.stringify(sw));
  const r = await sendDueNotices({ sendEmail: (o) => sendNotice(o) });
  if (r.sent) console.log(`[autopay] ${r.sent} advance notice(s) sent`);
  return { ...r, reconciled: rec, authorizations: sw };
}

/** Charges due today. Refuses anything without a matching notice. */
async function runChargeJob() {
  const r = await chargeDue({});
  if (r.charged) console.log(`[autopay] ${r.charged} autopay charge(s) taken`);
  return r;
}

/**
 * Both jobs, two hours apart. Names go in SCHEDULER_ENABLED: enabling the
 * charge without the notice would be a mistake.
 */
function registerAutopayJobs(scheduler) {
  scheduler.register({ name: 'autopay_notices', targetHour: 7, run: () => runNoticeJob() });
  scheduler.register({ name: 'autopay_charges', targetHour: 9, run: () => runChargeJob() });
}

module.exports = { registerAutopayJobs, runNoticeJob, runChargeJob, sendNotice };
