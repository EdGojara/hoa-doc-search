// ============================================================================
// lib/team/dates.js  (Ed 2026-12-01: "Fix ... incorrect date interpretation")
// ----------------------------------------------------------------------------
// Scar: on 2026-12-01 Amanda's automatic reply called a NewFirst email sent
// 2026-07-14 "nearly a year and a half old" (it was 140 days old), and the send
// check let it through. A model is not asked to do date arithmetic any more:
//
//   today       todayLine(now): the Central calendar date and weekday, stated
//   each date   datesIn(text): every absolute date in a message or thread
//               (Outlook "Sent:" headers, "July 14, 2026", "7/14/2026",
//               "2026-07-14", "14 July 2026", and month-only "July 2026")
//   ages        datesBlock(...): each date with its age computed here, in days and
//               in plain words ("140 days before today, about 4.6 months")
//   send check  ageClaimIssues(draft, { now, sources }): a relative-age claim in a
//               draft ("nearly a year and a half old", "3 weeks ago") that no
//               dated source supports is an issue, and the reply is held.
//
// America/Chicago calendar days throughout. PURE.
// ============================================================================

const TZ = 'America/Chicago';
const DAY = 86400000;
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const MON = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, sept: 8, oct: 9, nov: 10, dec: 11 };
const pad = (n) => String(n).padStart(2, '0');
const iso = (y, m, d) => `${y}-${pad(m + 1)}-${pad(d)}`;

/** PURE: the Central calendar day 'YYYY-MM-DD' of a Date, an ISO timestamp or a 'YYYY-MM-DD'. */
function centralDay(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
  const d = v instanceof Date ? v : new Date(v);
  if (Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

/** PURE: whole calendar days from day a to day b ('YYYY-MM-DD'); positive when b is later. */
function daysBetween(a, b) {
  const p = (s) => { const [y, m, d] = String(s).split('-').map(Number); return Date.UTC(y, m - 1, d); };
  return Math.round((p(b) - p(a)) / DAY);
}

function weekday(day) { const [y, m, d] = day.split('-').map(Number); return ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][new Date(Date.UTC(y, m - 1, d)).getUTCDay()]; }

/** PURE: "Tuesday 2026-12-01 (America/Chicago)". */
function todayLine(now = new Date()) { const d = centralDay(now); return `${weekday(d)} ${d} (Central time)`; }

/** PURE: an age in words, computed: 0 -> 'today', 140 -> '140 days before today, about 4.6 months'. */
function ageText(days) {
  if (days == null) return '';
  if (days === 0) return 'today';
  const n = Math.abs(days); const dir = days > 0 ? 'before today' : 'after today';
  const unit = n === 1 ? 'day' : 'days';
  let approx = '';
  if (n >= 14 && n < 60) approx = `, about ${(n / 7).toFixed(1).replace(/\.0$/, '')} weeks`;
  else if (n >= 60 && n < 730) approx = `, about ${(n / 30.44).toFixed(1).replace(/\.0$/, '')} months`;
  else if (n >= 730) approx = `, about ${(n / 365.25).toFixed(1).replace(/\.0$/, '')} years`;
  return `${n} ${unit} ${dir}${approx}`;
}

const MONTH_RE = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const monthIdx = (s) => { const k = String(s).toLowerCase(); return MONTHS.includes(k) ? MONTHS.indexOf(k) : MON[k.slice(0, k.startsWith('sept') ? 4 : 3)]; };
const valid = (y, m, d) => y >= 1990 && y <= 2100 && m >= 0 && m <= 11 && d >= 1 && d <= 31;

/**
 * PURE: the absolute dates written in a text -> [{ day: 'YYYY-MM-DD', precision: 'day'|'month', raw, index }],
 * in order of appearance, one entry per distinct (day, precision).
 */
function datesIn(text) {
  const t = String(text || '');
  const found = [];
  const add = (y, m, d, raw, index, precision = 'day') => { if (valid(y, m, d)) found.push({ day: iso(y, m, d), precision, raw: raw.trim(), index }); };
  let m;
  // "July 14, 2026" / "Jul 14 2026" / "Monday, November 30, 2026"
  const r1 = new RegExp(`\\b${MONTH_RE}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})\\b`, 'gi');
  while ((m = r1.exec(t))) add(Number(m[3]), monthIdx(m[1]), Number(m[2]), m[0], m.index);
  // "14 July 2026"
  const r2 = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+${MONTH_RE}\\.?,?\\s+(\\d{4})\\b`, 'gi');
  while ((m = r2.exec(t))) add(Number(m[3]), monthIdx(m[2]), Number(m[1]), m[0], m.index);
  // "2026-07-14"
  const r3 = /\b(\d{4})-(\d{2})-(\d{2})\b/g;
  while ((m = r3.exec(t))) add(Number(m[1]), Number(m[2]) - 1, Number(m[3]), m[0], m.index);
  // "7/14/2026" (US order)
  const r4 = /\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/g;
  while ((m = r4.exec(t))) add(Number(m[3]), Number(m[1]) - 1, Number(m[2]), m[0], m.index);
  // "July 2026" (month only), when not already part of a full date
  const r5 = new RegExp(`\\b${MONTH_RE}\\.?,?\\s+(\\d{4})\\b`, 'gi');
  while ((m = r5.exec(t))) {
    const at = m.index;
    if (found.some((f) => f.precision === 'day' && at >= f.index && at < f.index + f.raw.length)) continue;
    add(Number(m[2]), monthIdx(m[1]), 1, m[0], at, 'month');
  }
  const seen = new Set();
  return found.sort((a, b) => a.index - b.index).filter((f) => { const k = `${f.day}|${f.precision}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

/**
 * PURE: the dates block a model is given. messages: [{ label, when }] (sent/received timestamps);
 * text: further text whose written dates are listed too. -> string (always at least the TODAY line)
 */
function datesBlock({ now = new Date(), messages = [], text = '' } = {}) {
  const today = centralDay(now);
  const lines = [`TODAY: ${todayLine(now)}. Every age below is computed from the calendar; use these ages, never estimate one yourself.`];
  const seen = new Set();
  for (const m of messages) {
    const day = centralDay(m.when); if (!day) continue;
    const k = `${m.label}|${day}`; if (seen.has(k)) continue; seen.add(k);
    lines.push(`- ${m.label}: ${weekday(day)} ${day}, ${ageText(daysBetween(day, today))}`);
  }
  for (const d of datesIn(text).slice(0, 25)) {
    const k = `w|${d.day}|${d.precision}`; if (seen.has(k)) continue; seen.add(k);
    const age = d.precision === 'month' ? `${ageText(daysBetween(d.day, today))} (counting from the 1st of that month)` : ageText(daysBetween(d.day, today));
    lines.push(`- written in the text "${d.raw}": ${d.precision === 'month' ? d.day.slice(0, 7) : `${weekday(d.day)} ${d.day}`}, ${age}`);
  }
  return lines.join('\n');
}

// ---- relative-age claims in a draft ----------------------------------------
const NUM = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, fifteen: 15, eighteen: 18, twenty: 20, thirty: 30, several: 3, few: 3, couple: 2 };
const UNIT = { day: 1, week: 7, month: 30.44, year: 365.25 };
const HEDGE = '(?:nearly|almost|about|around|roughly|approximately|over|more than|just over|just under|under|less than|a little over|close to|some)?';
const CLAIM_RE = new RegExp(`\\b(${HEDGE})\\s*(?:a\\s+)?(\\d+(?:\\.\\d+)?|a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|eighteen|twenty|thirty|several|few|couple(?:\\s+of)?)\\s+(day|week|month|year)s?(\\s+and\\s+a\\s+half)?\\s+(old|ago|earlier|back)\\b`, 'gi');
const HALF_RE = new RegExp(`\\b(${HEDGE})\\s*(?:a|an|one)\\s+(year|month|week)\\s+and\\s+a\\s+half\\s+(?:old|ago|earlier|back)\\b`, 'gi');

/** PURE: relative-age claims in a text -> [{ raw, days, hedge }]. */
function ageClaims(text) {
  const t = String(text || ''); const out = []; let m;
  const covered = [];
  HALF_RE.lastIndex = 0;
  while ((m = HALF_RE.exec(t))) { out.push({ raw: m[0].trim(), days: 1.5 * UNIT[m[2].toLowerCase()], hedge: (m[1] || '').toLowerCase() }); covered.push([m.index, m.index + m[0].length]); }
  CLAIM_RE.lastIndex = 0;
  while ((m = CLAIM_RE.exec(t))) {
    if (covered.some(([a, b]) => m.index < b && m.index + m[0].length > a)) continue;
    const word = m[2].toLowerCase().replace(/\s+of$/, '');
    const n = /^\d/.test(word) ? Number(word) : NUM[word];
    if (!n) continue;
    out.push({ raw: m[0].trim(), days: (n + (m[4] ? 0.5 : 0)) * UNIT[m[3].toLowerCase()], hedge: (m[1] || '').toLowerCase() });
  }
  return out;
}

/**
 * PURE: relative-age claims in `draft` that no dated source supports.
 * sources: texts (thread, evidence) whose written dates count; when: timestamps of the messages.
 * A claim is supported when some source date's age is within max(35%, 10 days) of the claim, or on the
 * claimed side of it for "over / more than" (and "under / less than"). With no dated source at all,
 * nothing can be checked and nothing is flagged. -> [string issue]
 */
function ageClaimIssues(draft, { now = new Date(), sources = [], when = [] } = {}) {
  const claims = ageClaims(draft);
  if (!claims.length) return [];
  const today = centralDay(now);
  const ages = [];
  for (const w of when) { const d = centralDay(w); if (d) ages.push(daysBetween(d, today)); }
  for (const s of [...sources, draft]) for (const d of datesIn(s)) ages.push(daysBetween(d.day, today) + (d.precision === 'month' ? -15 : 0));
  const pos = ages.filter((a) => a >= 0);
  if (!pos.length) return [];
  const issues = [];
  for (const c of claims) {
    const tol = Math.max(0.35 * c.days, 10);
    const ok = pos.some((a) => {
      if (/^(over|more than|just over|a little over)$/.test(c.hedge)) return a >= c.days - tol * 0.3 && a <= c.days * 2.5;
      if (/^(under|less than|just under)$/.test(c.hedge)) return a <= c.days + tol * 0.3;
      return Math.abs(a - c.days) <= tol;
    });
    if (!ok) {
      const nearest = pos.reduce((b, a) => (Math.abs(a - c.days) < Math.abs(b - c.days) ? a : b), pos[0]);
      issues.push(`date claim "${c.raw}" does not match the dates in the thread (today is ${today}; the closest dated item is ${ageText(nearest)})`);
    }
  }
  return issues;
}

module.exports = { TZ, centralDay, daysBetween, todayLine, ageText, datesIn, datesBlock, ageClaims, ageClaimIssues };
