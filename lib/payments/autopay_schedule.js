// ============================================================================
// lib/payments/autopay_schedule.js  (Ed 2026-12-03)
// ----------------------------------------------------------------------------
// PURE rules for AutoPay timing, so each one is testable without a database:
//
//   * FREQUENCY the homeowner chose (monthly / quarterly / semi_annual /
//     annually), limited to what fits the association's assessment cadence: a
//     schedule may be as frequent as the association bills, or more frequent,
//     never less (an annual AutoPay on a monthly assessment would leave eleven
//     months unpaid). Terms 2.2: "according to the payment amount, calculation
//     method, frequency and schedule selected during enrollment".
//   * DATE: a day of the month 1 to 28, or the assessment due date. Quarterly,
//     semi-annual and annual schedules repeat from an anchor month (the due
//     month when the association has one on record).
//   * BUSINESS DAYS for the 3-business-day cancellation rule (terms 5.4, 9.1):
//     Monday to Friday, excluding Federal Reserve holidays (a holiday on a
//     Sunday is observed Monday; one on a Saturday is not moved).
//   * NACHA REINITIATION (terms 8.3): a returned ACH debit may be presented
//     again only when it was returned for insufficient or uncollected funds
//     (R01 / R09), at most twice, within 180 days of the original entry, for the
//     same amount. Any other return reason needs a new authorization.
// ============================================================================
'use strict';

const FREQUENCIES = ['monthly', 'quarterly', 'semi_annual', 'annually'];
const STEP_MONTHS = { monthly: 1, quarterly: 3, semi_annual: 6, annually: 12 };
const FREQUENCY_LABELS = { monthly: 'Monthly', quarterly: 'Quarterly', semi_annual: 'Twice a year', annually: 'Once a year' };
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const iso = (d) => new Date(d).toISOString().slice(0, 10);
const pad = (n) => String(n).padStart(2, '0');
const ymd = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
const addDays = (d, n) => { const x = new Date(`${iso(d)}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return iso(x); };

/** Any stored spelling of a cadence -> one of FREQUENCIES, or null. */
function normalizeCadence(v) {
  const s = String(v || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!s) return null;
  if (['monthly', 'month'].includes(s)) return 'monthly';
  if (['quarterly', 'quarter'].includes(s)) return 'quarterly';
  if (['semi_annual', 'semiannual', 'semi_annually', 'semiannually', 'biannual', 'twice_a_year'].includes(s)) return 'semi_annual';
  if (['annual', 'annually', 'yearly', 'year'].includes(s)) return 'annually';
  return null;
}

/** The frequencies a homeowner may choose for this cadence (unknown cadence -> none). */
function allowedFrequencies(cadence) {
  const c = normalizeCadence(cadence);
  if (!c) return [];
  return FREQUENCIES.slice(0, FREQUENCIES.indexOf(c) + 1);
}

/**
 * The first scheduled date on or after `onOrAfter`.
 * schedule = { frequency, day (1-28), anchorMonth (1-12, ignored for monthly) }
 */
function nextChargeDate(schedule, onOrAfter) {
  const step = STEP_MONTHS[schedule && schedule.frequency];
  const day = Number(schedule && schedule.day);
  if (!step || !Number.isInteger(day) || day < 1 || day > 28) return null;
  const anchor = step === 1 ? 1 : Number(schedule.anchorMonth);
  if (!(anchor >= 1 && anchor <= 12)) return null;
  const start = iso(onOrAfter);
  let y = Number(start.slice(0, 4)); let m = Number(start.slice(5, 7));
  for (let i = 0; i < 26; i++) {
    if (((m - anchor) % step + step) % step === 0) {
      const d = ymd(y, m, day);
      if (d >= start) return d;
    }
    m++; if (m > 12) { m = 1; y++; }
  }
  return null;
}

/** Plain words for the schedule, for the authorization copy and emails. */
function describeSchedule({ frequency, day, anchorMonth, dayMode }) {
  const nth = (n) => `${n}${n % 10 === 1 && n !== 11 ? 'st' : n % 10 === 2 && n !== 12 ? 'nd' : n % 10 === 3 && n !== 13 ? 'rd' : 'th'}`;
  const step = STEP_MONTHS[frequency];
  const months = step && step > 1 && anchorMonth
    ? Array.from({ length: 12 / step }, (_, i) => MONTHS[(anchorMonth - 1 + i * step) % 12]).join(', ')
    : null;
  const when = dayMode === 'due_date' ? `on the assessment due date (the ${nth(day)}${months ? ` of ${months}` : ' of each month'})`
    : frequency === 'monthly' ? `on the ${nth(day)} of each month`
      : `on the ${nth(day)} of ${months || 'the month you chose'}`;
  return { frequency: FREQUENCY_LABELS[frequency] || frequency, date: when };
}

// ---------------------------------------------------------------------------
// Business days (Federal Reserve calendar)
// ---------------------------------------------------------------------------
function nthWeekday(y, m, weekday, n) { // n-th weekday (0=Sun) of month; n=-1 -> last
  if (n > 0) {
    const first = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
    return 1 + ((weekday - first + 7) % 7) + (n - 1) * 7;
  }
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const lastDow = new Date(Date.UTC(y, m - 1, lastDay)).getUTCDay();
  return lastDay - ((lastDow - weekday + 7) % 7);
}
function federalHolidays(y) {
  const fixed = [[1, 1], [6, 19], [7, 4], [11, 11], [12, 25]].map(([m, d]) => {
    const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    return dow === 0 ? addDays(ymd(y, m, d), 1) : ymd(y, m, d);   // Sunday -> Monday; Saturday not moved
  });
  const floating = [[1, 1, 3], [2, 1, 3], [5, 1, -1], [9, 1, 1], [10, 1, 2], [11, 4, 4]]
    .map(([m, wd, n]) => ymd(y, m, nthWeekday(y, m, wd, n)));
  return new Set([...fixed, ...floating]);
}
function isBusinessDay(d) {
  const s = iso(d);
  const dow = new Date(`${s}T12:00:00Z`).getUTCDay();
  return dow !== 0 && dow !== 6 && !federalHolidays(Number(s.slice(0, 4))).has(s);
}
/** The date n business days before `d`. */
function subtractBusinessDays(d, n) {
  let x = iso(d); let left = n;
  while (left > 0) { x = addDays(x, -1); if (isBusinessDay(x)) left--; }
  return x;
}
/** Central-time calendar date of an instant. */
function centralDate(t = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(t));
}
/**
 * Was a cancellation received at least 3 business days before the scheduled
 * payment date? (Terms 5.4 / 9.1.) Received on or before the third business day
 * before the date counts: Monday for a Thursday payment.
 */
function cancellationTimely(receivedAt, scheduledDate) {
  if (!receivedAt || !scheduledDate) return null;
  return centralDate(receivedAt) <= subtractBusinessDays(scheduledDate, 3);
}

// ---------------------------------------------------------------------------
// Nacha reinitiation of returned ACH debits
// ---------------------------------------------------------------------------
const NACHA_MAX_REINITIATIONS = 2;
const NACHA_REINITIATION_DAYS = 180;
const RETRYABLE_RETURN = new Set(['insufficient_funds', 'uncollected_funds', 'r01', 'r09']);

/** -> { code, retryable } from a PaymentIntent's last_payment_error (or a reason string). */
function classifyAchReturn({ code = null, declineCode = null, message = '' } = {}) {
  const raw = String(code || declineCode || '').toLowerCase();
  const fromMsg = (String(message).match(/\bR0[19]\b/i) || [])[0];
  const c = raw || (fromMsg ? fromMsg.toLowerCase() : (/insufficient funds/i.test(message) ? 'insufficient_funds' : 'unknown'));
  return { code: c, retryable: RETRYABLE_RETURN.has(c) };
}

/**
 * May this returned entry be presented again?
 *   originalDate: the date the original (first) entry was initiated
 *   reinitiationsSoFar: how many times it has already been presented again
 */
function reinitiationAllowed({ retryable, originalDate, reinitiationsSoFar = 0, today }) {
  if (!retryable) return { ok: false, reason: 'the bank returned it for a reason that needs a new authorization' };
  if (reinitiationsSoFar >= NACHA_MAX_REINITIATIONS) return { ok: false, reason: `it was already presented again ${NACHA_MAX_REINITIATIONS} times, the most the ACH rules allow` };
  const age = Math.round((new Date(`${iso(today)}T12:00:00Z`) - new Date(`${iso(originalDate)}T12:00:00Z`)) / 86400000);
  if (age > NACHA_REINITIATION_DAYS - 12) return { ok: false, reason: 'the 180-day window for presenting it again has passed' };
  return { ok: true };
}

module.exports = {
  FREQUENCIES, STEP_MONTHS, FREQUENCY_LABELS, MONTHS, normalizeCadence, allowedFrequencies, nextChargeDate, describeSchedule,
  federalHolidays, isBusinessDay, subtractBusinessDays, cancellationTimely, centralDate,
  NACHA_MAX_REINITIATIONS, NACHA_REINITIATION_DAYS, classifyAchReturn, reinitiationAllowed, addDays,
};
