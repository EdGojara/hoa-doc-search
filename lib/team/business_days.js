// ============================================================================
// lib/team/business_days.js  (Ed 2026-11-28: follow-ups on requests waiting on the sender)
// ----------------------------------------------------------------------------
// The AI team's business-day calendar: weekends, Bedrock's designated office holidays
// (lib/builder_arc/holidays.json, through lib/builder_arc/deadlines.isBusinessDay, the
// existing helper) and the US federal holidays as observed (a Saturday holiday is observed
// the Friday before, a Sunday holiday the Monday after). Computed from the rules, so it
// never runs out at a year boundary. America/Chicago calendar days. PURE.
// ============================================================================
const D = require('../builder_arc/deadlines');

const DAY = 86400000;
const iso = (y, m, d) => `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
// The n-th weekday `wd` (0 = Sunday) of month m (0-based); n = -1 is the last one.
function nth(y, m, wd, n) {
  if (n > 0) { const first = new Date(Date.UTC(y, m, 1)).getUTCDay(); return 1 + ((wd - first + 7) % 7) + (n - 1) * 7; }
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const lastWd = new Date(Date.UTC(y, m, lastDay)).getUTCDay();
  return lastDay - ((lastWd - wd + 7) % 7);
}
function observed(y, m, d) {
  const wd = new Date(Date.UTC(y, m, d)).getUTCDay();
  const t = Date.UTC(y, m, d) + (wd === 6 ? -DAY : wd === 0 ? DAY : 0);
  const x = new Date(t);
  return iso(x.getUTCFullYear(), x.getUTCMonth(), x.getUTCDate());
}

const cache = new Map();
/** PURE: the observed US federal holidays falling in calendar year `y` -> Set of 'YYYY-MM-DD'. */
function usFederalHolidays(y) {
  if (cache.has(y)) return cache.get(y);
  const days = [];
  for (const yy of [y, y + 1]) days.push(observed(yy, 0, 1));            // New Year's Day (next year's can fall on Dec 31)
  days.push(iso(y, 0, nth(y, 0, 1, 3)));                                  // Martin Luther King Jr. Day
  days.push(iso(y, 1, nth(y, 1, 1, 3)));                                  // Washington's Birthday
  days.push(iso(y, 4, nth(y, 4, 1, -1)));                                 // Memorial Day
  days.push(observed(y, 5, 19));                                          // Juneteenth
  days.push(observed(y, 6, 4));                                           // Independence Day
  days.push(iso(y, 8, nth(y, 8, 1, 1)));                                  // Labor Day
  days.push(iso(y, 9, nth(y, 9, 1, 2)));                                  // Columbus Day
  days.push(observed(y, 10, 11));                                         // Veterans Day
  days.push(iso(y, 10, nth(y, 10, 4, 4)));                                // Thanksgiving
  days.push(observed(y, 11, 25));                                         // Christmas
  const set = new Set(days.filter((s) => s.startsWith(String(y))));
  cache.set(y, set);
  return set;
}

function centralDate(d) { return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d); }

/** PURE: a Bedrock business day (not a weekend, a Bedrock office holiday, or a US federal holiday)? */
function isBusinessDay(d) {
  const day = new Date(d);
  if (!D.isBusinessDay(day)) return false;
  const c = centralDate(day);
  return !usFederalHolidays(Number(c.slice(0, 4))).has(c);
}

/** PURE: n business days after `fromIso`, same time of day (a weekend or holiday start counts from the next business day). */
function addBusinessDays(fromIso, n) {
  const d = new Date(fromIso);
  let k = 0;
  while (k < n) { d.setTime(d.getTime() + DAY); if (isBusinessDay(d)) k += 1; }
  return d.toISOString();
}

module.exports = { isBusinessDay, addBusinessDays, usFederalHolidays, centralDate };
