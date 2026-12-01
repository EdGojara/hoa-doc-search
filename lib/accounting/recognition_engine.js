// ============================================================================
// lib/accounting/recognition_engine.js
// ----------------------------------------------------------------------------
// The revenue/expense recognition engine. For each active schedule, posts the
// monthly recognition journal entry for every month that is due but not yet
// posted. A month is due once its scheduled date (postingDateFor) has arrived. Idempotent — a month posts once (unique (schedule, month) + re-check).
// The last month stubs to the exact remaining balance so the balance-sheet
// account zeros precisely.
//
// Two mirror-image directions, driven by schedule_type:
//   prepaid_expense   Dr income (expense) / Cr balance (prepaid asset)
//   deferred_revenue  Dr balance (unearned liability) / Cr income (revenue)
//
// This is "trustEd knows the journal entries": a schedule is set up once (from
// an uploaded document or the annual assessment), and this runs monthly (cron)
// or on demand with no human touching a journal.
//
//   postDueRecognition({ supabase, communityId?, throughMonth, actor })
//     throughMonth: 'YYYY-MM-01' — post months up to and including this one.
// ============================================================================

const firstOfMonth = (d) => String(d).slice(0, 8) + '01';
function addMonths(iso, n) {
  const [y, m] = iso.slice(0, 7).split('-').map(Number);
  const total = (y * 12 + (m - 1)) + n;
  const ny = Math.floor(total / 12), nm = (total % 12) + 1;
  return `${ny}-${String(nm).padStart(2, '0')}-01`;
}

// Straight-line DAILY recognition (Ed 2026-06-30). Month k gets its share of the
// days that fall within [period_start, period_end] — so a prorated assessment
// honors a partial first/last month. Computed as the difference of cumulative-
// day roundings, so the running total always lands exactly on
// recognize_amount_cents at the final month (no rounding drift).
function dailyMonthCents(sch, k) {
  const DAY = 86400000;
  const P = Date.parse(sch.period_start);
  const E = Date.parse(sch.period_end);
  if (!Number.isFinite(P) || !Number.isFinite(E) || E < P) return 0;
  const total = Number(sch.recognize_amount_cents);
  const totalDays = Math.round((E - P) / DAY) + 1; // inclusive of both endpoints
  const cum = (m) => {
    if (m < 0) return 0;
    const ms = addMonths(sch.start_month, m);                 // 'YYYY-MM-01'
    const monthEnd = Date.UTC(Number(ms.slice(0, 4)), Number(ms.slice(5, 7)), 0); // last day of that month
    const clamp = Math.min(monthEnd, E);
    if (clamp < P) return 0;
    const days = Math.min(Math.round((clamp - P) / DAY) + 1, totalDays);
    return Math.round((days * total) / totalDays);
  };
  return cum(k) - cum(k - 1);
}

// The scheduled date of a month's recognition (Ed 2026-12-01: approval of a schedule, its scheduled recognition date and
// actual recognition are three different things). Recognition posts ON that date, and only once it has arrived.
//   deferred_revenue  the 1st of the month (the community's release day), or, for the month the covered period STARTS
//                     in, that start date: a charge billed mid-month (e.g. a new owner's prorated assessment from the
//                     settlement date) is never released before it exists. (Unchanged, #95.)
//   prepaid_expense   the last day of service in the month (accrual close policy, CUT-03: an expense is recognized in
//                     the period incurred, never early): the month end for a monthly service or in-force coverage
//                     (insurance, a gate contract), the service date for a one-time event (12/05 for a 12/05 event), the
//                     coverage end date for the final partial month.
// Mirrors recognition_scheduled_date() in migration 623, which refuses any other date.
const lastOfMonth = (m) => { const d = new Date(`${firstOfMonth(m)}T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + 1); d.setUTCDate(0); return d.toISOString().slice(0, 10); };
function postingDateFor(sch, month) {
  const m = firstOfMonth(month);
  const ps = sch && sch.period_start ? String(sch.period_start).slice(0, 10) : null;
  if (!sch || sch.schedule_type !== 'prepaid_expense') return ps && ps.slice(0, 8) + '01' === m && ps > m ? ps : m;
  const end = lastOfMonth(m);
  const pe = sch.period_end ? String(sch.period_end).slice(0, 10) : null;
  return pe && pe >= m && pe < end ? pe : end;
}

// Today in the association's business time zone (Texas), the date recognition is measured against.
function todayCentral(now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

// Posts every due, unposted month through the database function
// post_recognition_period() (migration 466): schedule lock, idempotency, cap,
// open-period check, journal + lines + posting row + audit event in ONE
// transaction. A month that fails is reported, never skipped silently.
async function postDueRecognition({ supabase, communityId = null, throughMonth, actor, today = todayCentral() }) {
  if (!throughMonth) throw new Error('throughMonth required (YYYY-MM-01)');
  if (!actor || !String(actor).trim()) throw new Error('actor required (who is posting recognition)');
  const through = firstOfMonth(throughMonth);

  let q = supabase.from('recognition_schedules').select('id, community_id, description, schedule_type, status, period_start, period_end').eq('status', 'active').order('id');
  if (communityId) q = q.eq('community_id', communityId);
  const { data: schedules, error } = await q;
  if (error) throw error;

  const results = [];
  for (const sch of schedules || []) {
    const { data: periods, error: pErr } = await supabase.from('recognition_schedule_periods')
      .select('period_month, scheduled_cents').eq('schedule_id', sch.id).order('period_month');
    if (pErr) throw pErr;
    const { data: posted, error: rErr } = await supabase.from('recognition_postings')
      .select('period_month, kind, reversed_by_posting_id').eq('schedule_id', sch.id).order('period_month');
    if (rErr) throw rErr;
    const done = new Set((posted || []).filter((p) => p.kind === 'recognition' && !p.reversed_by_posting_id).map((p) => String(p.period_month).slice(0, 10)));
    for (const p of periods || []) {
      const month = String(p.period_month).slice(0, 10);
      if (month > through) break;
      if (Number(p.scheduled_cents) === 0 || done.has(month)) continue;
      const postingDate = postingDateFor(sch, month);
      // Recognized only once its scheduled date has arrived (later months are later still).
      if (postingDate > today) { results.push({ schedule: sch.description, month, waiting_until: postingDate }); break; }
      const { data: postingId, error: postErr } = await supabase.rpc('post_recognition_period', {
        p_schedule_id: sch.id, p_period_month: month, p_actor: String(actor).trim(), p_posting_date: postingDate,
      });
      if (postErr) {
        console.warn('[recognition] post failed', JSON.stringify({ schedule: sch.id, month, error: postErr.message }));
        results.push({ schedule: sch.description, month, error: postErr.message });
        break; // later months wait until this one posts (keeps the schedule in order)
      }
      results.push({ schedule: sch.description, type: sch.schedule_type, month, amount_cents: Number(p.scheduled_cents), posting_id: postingId, posted: true });
    }
  }
  return results;
}

// Attaches existing manual entries to the months of a schedule they already amortized (migration 607):
// one database transaction, bounded (each entry equals its month and moves the balance account by exactly
// it), reason + evidence recorded, a draft schedule approved in the same call. Posts nothing.
//   attachments: [{ period_month: 'YYYY-MM-01', journal_entry_id }]
async function attachExistingPostings({ supabase, scheduleId, attachments, actor, reason, evidence }) {
  const bad = (m) => Object.assign(new Error(m), { code: 'invalid_input' });
  if (!scheduleId) throw bad('schedule_id is required');
  if (!Array.isArray(attachments) || !attachments.length) throw bad('name at least one month and its existing entry');
  for (const a of attachments) if (!a || !/^\d{4}-\d{2}-\d{2}$/.test(String(a.period_month || '')) || !a.journal_entry_id) throw bad('each attachment needs period_month (YYYY-MM-01) and journal_entry_id');
  if (!actor || !String(actor).trim()) throw bad('actor is required');
  if (String(reason || '').trim().length < 10) throw bad('the reason is required');
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence) || !Object.keys(evidence).length) throw bad('the evidence is required (an object naming what was checked)');
  const { data, error } = await supabase.rpc('recognition_attach_existing_postings', { p_schedule_id: scheduleId, p_attachments: attachments.map((a) => ({ period_month: firstOfMonth(a.period_month), journal_entry_id: a.journal_entry_id })),
    p_actor: String(actor).trim(), p_reason: String(reason).trim(), p_evidence: evidence });
  if (error) { console.error('[recognition] attach existing postings failed', JSON.stringify({ schedule_id: scheduleId, error: error.message })); throw Object.assign(new Error(error.message), { code: /not found|refused|must|already|not |required|exceed/i.test(error.message) ? 'invalid_input' : null }); }
  return data;
}

module.exports = { postDueRecognition, attachExistingPostings, addMonths, dailyMonthCents, postingDateFor, todayCentral, lastOfMonth };
