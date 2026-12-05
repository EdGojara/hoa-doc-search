// In-process scheduler — runs jobs without a separate cron service.
//
// Why in-process: Ed's Render web service stays warm (paid plan), single
// instance. An external cron job (Render Cron, GitHub Actions) is more
// moving parts than this scale needs. If we ever scale to multiple web
// instances we'll either lift this into a worker service or add a row-lock
// on cron_runs to elect a single firer — neither problem today.
//
// Design:
//   - Tick every 15 minutes
//   - Two firing modes per job:
//       (a) Daily mode (targetHour set, minIntervalMin unset): fire once
//           per Central calendar day after the targetHour, only if no
//           successful run exists yet today. Used for one-shot jobs like
//           cure_lapse and postcard_reminders that have a daily semantic.
//       (b) Poll mode (minIntervalMin set, targetHour optional): fire
//           whenever no run has STARTED in the last minIntervalMin minutes.
//           Used for queue-drainers like documents_auto_reindex where new
//           work arrives continuously and waiting until tomorrow leaves
//           recent uploads invisible to askEd for hours.
//   - Each run is logged to cron_runs (started_at, finished_at, ok, summary).
//   - `this.running` in-memory guard prevents the 15-min tick from double-
//     firing a long-running job that's still in flight.

const { createClient } = require('@supabase/supabase-js');
const OpenAI = require('openai');
const { processCureLapses, processPostcardReminders, detectCategoryAliases } = require('../api/enforcement');
const { drainUnindexedQueue } = require('../api/documents');
const { sendArMonthlyReminderIfDue } = require('./notifications/ar_reminder');

const TICK_MS = 15 * 60 * 1000;
const CENTRAL_TZ = 'America/Chicago';

// Returns { year, month, day, hour } in America/Chicago for the given Date.
function centralParts(d = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: CENTRAL_TZ,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', hour12: false, weekday: 'short',
  });
  const parts = Object.fromEntries(fmt.formatToParts(d).map((p) => [p.type, p.value]));
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour) % 24,
    weekday: parts.weekday,
    dateKey: `${parts.year}-${parts.month}-${parts.day}`,
  };
}

// Returns the ISO start-of-day in Central for a given (year, month, day).
// Used to query cron_runs.started_at >= today_central_midnight_utc.
function centralMidnightUtc(year, month, day) {
  // Easier: construct a naive ISO at the central date, then ask the same
  // formatter what UTC instant maps to "central midnight" of that date.
  // Pragmatic: just probe with a known UTC and shift. Range: CT is UTC-5/-6.
  // Safest: build a date at UTC and walk backwards until centralParts says
  // hour=0 of (year, month, day). Cheap — runs once per tick at most.
  const guess = new Date(Date.UTC(year, month - 1, day, 5, 0, 0)); // 05:00 UTC ~ midnight CDT/CST
  for (let i = -2; i <= 2; i++) {
    const probe = new Date(guess.getTime() + i * 60 * 60 * 1000);
    const cp = centralParts(probe);
    if (cp.year === year && cp.month === month && cp.day === day && cp.hour === 0) {
      return probe.toISOString();
    }
  }
  return guess.toISOString(); // fallback — within an hour of correct
}

// Heuristic: did this job summary represent meaningful work? Used to
// decide whether to log to stdout (versus just persisting to cron_runs
// silently). The pattern below covers every existing job's summary
// shape. New jobs can add their own field names — when in doubt, the
// default of "log if anything looks non-zero / true" errs on the side
// of visibility.
function _summaryDidWork(summary) {
  if (!summary || typeof summary !== 'object') return false;
  // Explicit "did nothing" markers
  if (summary.fired === false) return false;
  if (summary.ok === false) return true; // failures are work — log them
  // Look for any positive integer field — closed, indexed, processed,
  // applied, fixed, sent, drafted, escalated, flipped, etc.
  for (const v of Object.values(summary)) {
    if (typeof v === 'number' && v > 0) return true;
    if (typeof v === 'boolean' && v === true && v !== summary.ok) return true;
  }
  // budget_hit / errors → log even if no other work surfaced
  if (summary.budget_hit) return true;
  if (Array.isArray(summary.errors) && summary.errors.length > 0) return true;
  return false;
}

// When may a job fire, and since when does an earlier run block it? Pure, so the
// slot logic is testable. Returns { skip:true } or { lookbackIso, pollMode }.
// This instance's identity for job leases (migration 640).
const HOLDER = `${require('os').hostname()}:${process.pid}:${Date.now().toString(36)}`;

// FAILURE BACKOFF (Ed 2026-12-02, DB workload rec 1): a genuine failure is retried 15 min, then 1 h, then 4 h after the
// last attempt; after that the job waits for its next window (daily / slot) or keeps the 4 h spacing (poll mode). Before
// 12/2 a failed daily job re-fired every 15-minute tick on every instance (kat_monthly_accounting: 66 failures in a day).
// Known business blockers are not failures: a job records them as open work with an owner and returns normally.
const BACKOFF_MIN = [15, 60, 240];
// rows: the job's latest cron_runs (newest first). Returns { skip, reason }.
function backoffGate(rows, { now = new Date(), pollMode = false, lookbackIso = null, leaseTtlSec = 1800 } = {}) {
  const inWindow = (r) => !lookbackIso || String(r.started_at) >= lookbackIso;
  const list = (rows || []).filter((r) => pollMode || inWindow(r));
  if (!list.length) return { skip: false };
  const last = list[0];
  // A run still open (no finish) and younger than its lease is running elsewhere; an older one died: count it as failed.
  if (last.ok == null && !last.finished_at && now - new Date(last.started_at) < leaseTtlSec * 1000) return { skip: true, reason: 'running' };
  let n = 0;
  for (const r of list) { if (r.ok === true) break; n += 1; }
  if (n === 0) return { skip: false };
  if (!pollMode && n > BACKOFF_MIN.length) return { skip: true, reason: 'failed_out_for_window' };
  const waitMin = BACKOFF_MIN[Math.min(n, BACKOFF_MIN.length) - 1];
  const since = (now - new Date(last.finished_at || last.started_at)) / 60000;
  return since < waitMin ? { skip: true, reason: `backoff_${waitMin}m` } : { skip: false, retry: n };
}

// The default single-runner lease (Ed 2026-12-02, rec 2): every job takes one unless it opts out explicitly
// (lease: false). TTL: a number given, else the poll interval (at least 15 min), else 30 min. The holder renews it every
// third of its TTL while the job runs; if the holder dies the lease expires and another instance takes the job.
function leaseTtlFor(job) {
  if (job.lease === false) return 0;
  if (Number(job.lease) > 0) return Math.round(Number(job.lease));
  if (job.minIntervalMin) return Math.max(900, Math.round(job.minIntervalMin * 60));
  return 1800;
}

function jobGate(job, cp, now = new Date()) {
  // Business-days-only jobs (e.g. the manager sweep) never fire Sat/Sun Central.
  if (job.businessDaysOnly && (cp.weekday === 'Sat' || cp.weekday === 'Sun')) return { skip: true };
  // Calendar-date jobs (Ed 2026-11-04): days [1, 10] fires only on those days of the month.
  if (Array.isArray(job.days) && job.days.length && !job.days.includes(cp.day)) return { skip: true };
  // Earliest-start gate: a targetHour means the job can't start before
  // that Central-time hour. Poll-mode jobs can omit this for 24/7 firing.
  if (job.targetHour != null && cp.hour < job.targetHour) return { skip: true };
  // Multi-slot daily mode (Issue #27): targetHours [8, 15] fires once per slot.
  // The current slot is the latest hour already reached today; a successful
  // run since that slot's start blocks a refire. No slot reached yet -> wait.
  if (Array.isArray(job.targetHours) && job.targetHours.length) {
    const slot = Math.max(-1, ...job.targetHours.filter((h) => h <= cp.hour));
    if (slot < 0) return { skip: true };
    return { lookbackIso: new Date(new Date(centralMidnightUtc(cp.year, cp.month, cp.day)).getTime() + slot * 3600000).toISOString(), pollMode: false };
  }
  // Refire gate. Two modes — see the design comment at top of file.
  if (job.minIntervalMin) return { lookbackIso: new Date(now.getTime() - job.minIntervalMin * 60000).toISOString(), pollMode: true };
  return { lookbackIso: centralMidnightUtc(cp.year, cp.month, cp.day), pollMode: false };
}

class Scheduler {
  constructor({ supabase, logger = console }) {
    this.supabase = supabase;
    this.logger = logger;
    this.jobs = [];
    this.timer = null;
    this.running = new Set();
    // Done-today gate (Ed 2026-11-04): once a daily or slot job has succeeded for its current
    // window, later ticks skip it in memory instead of asking cron_runs again. Lost on restart,
    // when the first tick re-reads cron_runs once.
    this.doneFor = new Map();
  }

  register({ name, targetHour, targetHours, businessDaysOnly, days, minIntervalMin, run, enabledWith = null, lease = undefined }) {
    // Per-job opt-in (Ed 2026-06-08): the platform is young and most
    // background jobs have no real work yet. Default behavior: jobs only
    // run when explicitly enabled via SCHEDULER_ENABLED env var
    // (comma-separated list of job names), OR when SCHEDULER_ENABLED='all'.
    // If SCHEDULER_ENABLED is unset, NO jobs run — most conservative
    // posture for a low-volume platform.
    //
    // Example Render config:
    //   SCHEDULER_ENABLED=stale_inspection_close
    //   SCHEDULER_ENABLED=stale_inspection_close,cure_lapse
    //   SCHEDULER_ENABLED=all
    const allowList = String(process.env.SCHEDULER_ENABLED || '').trim();
    const allEnabled = allowList === 'all' || allowList === '*';
    const enabledNames = allEnabled
      ? null
      : new Set(allowList.split(',').map((s) => s.trim()).filter(Boolean));
    // enabledWith: a job that is part of another job's work runs whenever that job is enabled.
    const enabled = allEnabled || (enabledNames && (enabledNames.has(name) || (enabledWith && enabledNames.has(enabledWith))));
    if (!enabled) {
      // Disabled jobs are NOT scheduled and cost nothing at runtime — no need to
      // log one line each; they're summarized once in start().
      (this._skipped = this._skipped || []).push(name);
      return; // job not registered at all
    }
    this.jobs.push({ name, targetHour, targetHours, businessDaysOnly, days, minIntervalMin, run, lease });
  }

  start() {
    if (this.timer) return;
    this.tick().catch((e) => this.logger.error('[scheduler.tick]', e));
    this.timer = setInterval(() => {
      this.tick().catch((e) => this.logger.error('[scheduler.tick]', e));
    }, TICK_MS);
    const on = this.jobs.map((j) => j.name).join(', ') || 'none';
    const off = (this._skipped || []).length;
    this.logger.log(`[scheduler] started — ${this.jobs.length} enabled (${on})${off ? ` · ${off} disabled (enable via SCHEDULER_ENABLED)` : ''}, tick=${TICK_MS / 60000}min`);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick() {
    const now = new Date();
    const cp = centralParts(now);
    for (const job of this.jobs) {
      if (this.running.has(job.name)) continue;

      const gate = jobGate(job, cp, now);
      if (gate.skip) continue;
      const { lookbackIso, pollMode } = gate;
      if (!pollMode && this.doneFor.get(job.name) === lookbackIso) continue;   // already succeeded this window

      // The job's latest runs (newest first): today's success, a run in flight, or failures to back off from.
      const { data: existing, error: chkErr } = await this.supabase
        .from('cron_runs')
        .select('id, ok, started_at, finished_at')
        .eq('job_name', job.name)
        .order('started_at', { ascending: false })
        .limit(BACKOFF_MIN.length + 2);

      if (chkErr) {
        this.logger.warn(`[scheduler:${job.name}] check failed:`, chkErr.message);
        continue;
      }
      const recent = existing || [];
      const ttl = leaseTtlFor(job);
      if (pollMode) {
        if (recent.length && String(recent[0].started_at) >= lookbackIso) continue;   // any run within the interval blocks refire
      } else if (recent.some((r) => r.ok === true && String(r.started_at) >= lookbackIso)) { this.doneFor.set(job.name, lookbackIso); continue; }   // this window's success
      const bo = backoffGate(recent, { now, pollMode, lookbackIso, leaseTtlSec: ttl || 1800 });
      if (bo.skip) continue;

      // Single runner across instances (migration 640), by default: the job runs only where scheduler_try_lease grants it.
      // If the lease functions are missing the job runs as before (the cron_runs check above only).
      let leased = false;
      if (ttl && typeof this.supabase.rpc === 'function') {
        const got = await this.supabase.rpc('scheduler_try_lease', { p_job: job.name, p_holder: HOLDER, p_ttl_seconds: ttl });
        if (got.error && !/scheduler_try_lease|schema cache|does not exist|PGRST202/i.test(`${got.error.message} ${got.error.code}`)) { this.logger.warn(`[scheduler:${job.name}] lease check failed:`, got.error.message); continue; }
        if (!got.error && got.data !== true) continue;   // another instance holds it
        leased = !got.error;
        // Re-check under the lease: another instance may have run it between our read and our lease (it finished and
        // released), so a success in this window (or a run in this poll interval) means there is nothing to do.
        if (leased) {
          const { data: again } = await this.supabase.from('cron_runs').select('id, ok, started_at, finished_at').eq('job_name', job.name).order('started_at', { ascending: false }).limit(1);
          const r0 = (again || [])[0];
          const done = r0 && String(r0.started_at) >= lookbackIso && (pollMode || r0.ok === true || (r0.ok == null && !r0.finished_at && now - new Date(r0.started_at) < ttl * 1000));
          if (done) { try { await this.supabase.rpc('scheduler_release_lease', { p_job: job.name, p_holder: HOLDER }); } catch (_) { /* expires */ } if (!pollMode && r0.ok === true) this.doneFor.set(job.name, lookbackIso); continue; }
        }
      }
      // Heartbeat: renew the lease every third of its TTL while the job runs (a long job keeps it; a dead one loses it).
      const beat = leased ? setInterval(async () => {
        try { const r = await this.supabase.rpc('scheduler_try_lease', { p_job: job.name, p_holder: HOLDER, p_ttl_seconds: ttl }); if (!r.error && r.data !== true) this.logger.warn(`[scheduler:${job.name}] lease_lost: another instance holds it now`); }
        catch (e) { this.logger.warn(`[scheduler:${job.name}] lease renewal failed:`, e.message); }
      }, Math.max(1000, Math.floor((ttl * 1000) / 3))) : null;
      if (beat && beat.unref) beat.unref();
      this.running.add(job.name);
      this.runJob(job).then((ok) => { if (ok && !pollMode) this.doneFor.set(job.name, lookbackIso); })
        .finally(async () => { if (beat) clearInterval(beat); this.running.delete(job.name); if (leased) { try { await this.supabase.rpc('scheduler_release_lease', { p_job: job.name, p_holder: HOLDER }); } catch (_) { /* expires */ } } });
    }
  }

  async runJob(job) {
    const startedAt = new Date().toISOString();
    let runId = null;
    try {
      const { data: ins } = await this.supabase
        .from('cron_runs')
        .insert({ job_name: job.name, started_at: startedAt, triggered_by: 'scheduler' })
        .select('id')
        .single();
      runId = ins && ins.id;
    } catch (e) {
      this.logger.warn(`[scheduler:${job.name}] could not log run start:`, e.message);
    }

    try {
      const summary = await job.run();
      const finishedAt = new Date().toISOString();
      if (runId) {
        await this.supabase.from('cron_runs').update({
          finished_at: finishedAt, ok: true, summary,
        }).eq('id', runId);
      }
      // Quiet mode (Ed 2026-06-08): only log when the job actually did
      // something meaningful. Most ticks find empty queues and return
      // {closed:0} / {indexed:0} / {fired:false} — those should be
      // silent because Ed correctly noted nothing's running yet and the
      // log noise made the platform look busier than it is.
      //
      // Set SCHEDULER_VERBOSE=true on Render to restore the old behavior.
      if (_summaryDidWork(summary) || process.env.SCHEDULER_VERBOSE === 'true') {
        this.logger.log(`[scheduler:${job.name}] firing…`);
        this.logger.log(`[scheduler:${job.name}] ok —`, JSON.stringify(summary).slice(0, 300));
      }
      // Cron_runs row is ALWAYS recorded regardless of verbosity — the
      // admin UI / audit trail uses that, not log output. We're only
      // changing what hits stdout, not what gets persisted.
      return true;
    } catch (err) {
      const finishedAt = new Date().toISOString();
      this.logger.error(`[scheduler:${job.name}] failed:`, err.message);
      if (runId) {
        await this.supabase.from('cron_runs').update({
          finished_at: finishedAt, ok: false, error: err.message,
        }).eq('id', runId);
      }
      return false;
    }
  }
}

function startScheduler({ logger = console } = {}) {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_KEY) {
    logger.warn('[scheduler] SUPABASE_URL/KEY missing — scheduler disabled');
    return null;
  }
  const schedulerDisabled = (() => {
    const v = String(process.env.SCHEDULER_DISABLED || '').trim().toLowerCase();
    return v === 'true' || v === 'yes' || v === '1' || v === 'on';
  })();
  if (schedulerDisabled) {
    logger.log('[scheduler] disabled via SCHEDULER_DISABLED env var');
    return null;
  }

  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const scheduler = new Scheduler({ supabase, logger });

  // Assessment autopay — the Reg E notice at 07:00, the charge at 09:00.
  //
  // Two hours apart on purpose. If the notice job stalls, the charge run finds
  // no valid notice and skips rather than debiting an amount nobody was told
  // about. Enabling autopay_charges without autopay_notices would be a mistake.
  try { require('./payments/autopay_jobs').registerAutopayJobs(scheduler); }
  catch (e) { logger.warn('[scheduler] autopay jobs not registered: ' + e.message); }

  // Cure-lapse processor — fires at 06:00 Central daily.
  scheduler.register({
    name: 'cure_lapse',
    targetHour: 6,
    run: () => processCureLapses({ limit: 200 }),
  });

  // Postcard reminder processor — fires at 06:00 Central daily. Drafts
  // mid-window reminder postcards for courtesy_1 violations whose
  // courtesy_1 letter was mailed N days ago and whose cure window is
  // still open. Per-community N (default 7) on communities.postcard_reminder_days.
  scheduler.register({
    name: 'postcard_reminders',
    targetHour: 6,
    run: () => processPostcardReminders({ limit: 200 }),
  });

  // Auto-reindex unindexed library docs — fires at 05:00 Central daily.
  // Catches docs whose synchronous auto-index on upload failed (OpenAI
  // hiccup, weird PDF, timeout) so they end up searchable by morning
  // without anyone clicking a button. Operator never sees the
  // 'NOT indexed' purgatory unless something catastrophic happens.
  if (process.env.OPENAI_API_KEY) {
    const openaiForReindex = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
    scheduler.register({
      name: 'documents_auto_reindex',
      // Poll mode: fire whenever N+ minutes have passed since the last run
      // started. Default 120 (every 2 hours) — for Bedrock's actual upload
      // rate this is plenty fresh (uploads searchable within ~2-3 hrs)
      // without burning 48 cycles/day on mostly-empty queue checks. Tune
      // via REINDEX_INTERVAL_MIN env var if usage pattern changes.
      //
      // Originally set to 30 (every 30 min, 48 cycles/day) — that was an
      // overcorrection from the daily-only baseline. Dialed back 2026-05-24
      // after Ed flagged the cycle count vs. actual upload rate.
      //
      // No targetHour — uploads at any hour are searchable within the
      // poll interval. Upstream is async-upload (api/documents.js marks
      // new docs as index_status='pending').
      minIntervalMin: Number(process.env.REINDEX_INTERVAL_MIN || 120),
      // 60-min budget + 500-doc cap. Running-guard prevents the 15-min tick
      // from double-firing a long run. Per-doc time is dominated by Claude
      // vision transcription of form-field / scanned PDFs (~30-90s each) —
      // see lib/ocr_pdf.js.
      run: () => drainUnindexedQueue({ supabase, openai: openaiForReindex, maxDocs: 500, budgetMs: 60 * 60 * 1000 }),
    });
  } else {
    logger.warn('[scheduler] OPENAI_API_KEY missing — documents_auto_reindex job not registered');
  }

  // Weekly governing-doc health digest — daily fire at 08:00 Central, but the
  // run function itself no-ops unless today is Monday. Same monthly-gate
  // pattern as ar_monthly_reminder below: keeps the scheduler framework
  // simple (no weekly mode needed); the day-of-week gate lives inside the
  // run. Hits POST /api/documents/governing-health/digest internally.
  scheduler.register({
    name: 'governing_health_weekly_digest',
    targetHour: 8,
    run: async () => {
      const now = new Date();
      const cpNow = centralParts(now);
      // Monday gate: get the weekday at central-midnight of the current
      // central date. 1 = Monday.
      const anchor = new Date(centralMidnightUtc(cpNow.year, cpNow.month, cpNow.day));
      if (anchor.getUTCDay() !== 1) {
        return { fired: false, reason: 'not_monday' };
      }
      try {
        const { sendEmail } = require('./notifications/email');
        const { buildDigest } = require('./governing_doc_health_digest');
        const to = process.env.RESEND_DIGEST_TO || process.env.RESEND_FROM_EMAIL || null;
        if (!to) return { fired: false, reason: 'no_recipient' };
        const { totals, html, subject } = await buildDigest({ supabase });
        if (totals.error === 'no_communities') return { fired: false, reason: 'no_communities' };
        const send = await sendEmail({ to, subject, html });
        return { fired: true, sent: send.ok, ...totals };
      } catch (err) {
        return { fired: true, sent: false, error: err.message };
      }
    },
  });

  // Key-events capture — weekly (Monday 07:00 Central). Phoebe reads each
  // community's email and logs the notable community-wide developments to the
  // key-events ledger (community_key_events, mig 412), so the timeline stays
  // current ALL YEAR without anyone clicking "scan". Feeds the newsletter's
  // "This Month in the Community" and the annual year-in-review. The system
  // runs it; staff supervise the result. (Ed 2026-09-07.)
  scheduler.register({
    name: 'key_events_capture',
    targetHour: 7,
    run: async () => {
      const cpNow = centralParts(new Date());
      const anchor = new Date(centralMidnightUtc(cpNow.year, cpNow.month, cpNow.day));
      if (anchor.getUTCDay() !== 1) return { fired: false, reason: 'not_monday' };
      const { captureKeyEvents } = require('./events/key_events');
      // Currently managed communities only (lib/community/lifecycle), not every historical row.
      let comms;
      try { comms = (await require('./community/lifecycle').operationalCommunities(supabase)).filter((c) => !c.is_demo); } catch (e) { return { fired: true, error: e.message }; }
      let added = 0; const detail = [];
      for (const c of comms || []) {
        const r = await captureKeyEvents({ supabase, communityId: c.id }).catch((e) => ({ added: [], error: e.message }));
        const n = (r.added || []).length; added += n; if (n) detail.push(`${c.name}:${n}`);
      }
      return { fired: true, communities: (comms || []).length, added, detail: detail.join(', ') };
    },
  });

  // Monthly Owner-AR cadence reminder — daily fire at 09:00 Central, but the
  // run function itself no-ops unless today is the 3rd of the month. Keeps
  // the scheduler framework simple (no monthly mode needed); the day-of-month
  // gate lives inside the run. See lib/notifications/ar_reminder.js.
  // Bills that reached Emma and went nowhere for 24h+ (Issue #14): no payable, no
  // Payables exception, no recorded outcome, not closed by a person. Read-only;
  // the count + list land in cron_runs and on the Payables page.
  scheduler.register({
    name: 'ap_intake_stragglers',
    targetHour: 8,
    run: async () => {
      const list = await require('./ap/stragglers').findStragglers(supabase, { olderThanHours: 24 });
      if (list.length) logger.warn(`[ap_intake_stragglers] ${list.length} bill email(s) to Emma with no outcome for 24h+: ${list.slice(0, 10).map((s) => s.subject).join(' | ')}`);
      return { stragglers: list.length, oldest_hours: list.length ? Math.max(...list.map((s) => s.age_hours)) : 0, ids: list.slice(0, 50).map((s) => s.id) };
    },
  });

  // Builder assessments (GitHub #96): on the 3rd, bill each builder lot for the
  // month just ended at the builder rate, continuing its coverage (no overlap, no
  // gap; December carries the year-end rounding true-up). OFF unless
  // SCHEDULER_ENABLED names it. Runs at 7 so the 9 o'clock AR email shows the result.
  // Kat's controlled monthly accounting (Ed 2026-10-11, migration 510): on and
  // after the 1st, PREPARE the month's recognition and interest runs for each
  // community that enabled them (Canyon Gate only). Preparing never posts; Ed
  // approves each run on the Command Center. OFF unless SCHEDULER_ENABLED names it.
  // Date-driven (Ed 2026-11-04): only on Kat's accounting dates (KAT_ACCOUNTING_DAYS, default the
  // 1st and the 10th). Between them a statement upload and an approved bank reconciliation wake her
  // directly (monthly_runs.onStatementImported / onBankReconciled).
  // Amanda's review of the statement mailing holds (Ed 2026-12-01, migration 636): business days at 8:00 Central she
  // releases holds the owner's prior approval already resolved, assigns the responsible teammate, sets deadlines, opens
  // or updates a follow-up objective per hold and escalates overdue ones. Never releases a restricted hold on her own.
  scheduler.register({
    name: 'amanda_statement_hold_review',
    targetHour: 8,
    businessDaysOnly: true,
    run: async () => { const r = await require('./statements/hold_review').reviewHolds(supabase, { logger }); require('./statements/readiness').refreshSoon(supabase, 'hold review'); return r; },
  });

  // Reese reviews every active statement hold that names a recorded deed (Ed 2026-12-01): the county record is filed on
  // the lot; a match releases a routine hold on her review; a discrepancy becomes an ownership hold reserved for Ed.
  // After Amanda's review, so a hold she just assigned is reviewed the same morning.
  scheduler.register({
    name: 'reese_recorded_deed_review',
    targetHour: 9,
    businessDaysOnly: true,
    run: () => require('./home_sales/county_deed').reviewDeedHolds(supabase, { logger }),
  });

  // Reese wakes every business hour, 8 AM to 5 PM Central (Ed 2026-12-02): her own backlog and stale checks first, then
  // what came due: her closing checklists (closing:<lot>:<date>)
  // and the accounting items she handed Kat (reese_accounting:<lot>:...) whose next action is due. Single runner (the
  // default lease, migration 640), bounded (about 5 items a pass), and an item runs again only when its state fingerprint
  // changed (no repeat on unchanged or blocked items). Nothing is approved or posted.
  scheduler.register({
    name: 'reese_closing_due_wake',
    targetHours: [8, 9, 10, 11, 12, 13, 14, 15, 16, 17],
    businessDaysOnly: true,
    run: () => require('./team/reese_backlog').wakeDueClosings(supabase, { logger }),
  });
  // On demand with the same job: a NEW backlog review item for Reese starts her bounded, leased self-start pass.
  if (scheduler.jobs.some((j) => j.name === 'reese_closing_due_wake')) {
    require('./team/held_replies').onBacklogCreated(({ persona }) => (persona === 'reese' ? require('./team/reese_backlog').selfStartOnIntake(supabase, { logger }) : null));
  }

  scheduler.register({
    name: 'kat_monthly_accounting',
    targetHour: 6,
    lease: 3600,
    days: require('./accounting/monthly_runs').accountingDays(),
    run: () => require('./accounting/monthly_runs').dailyTick({ supabase, logger }),
  });

  // Kat's financial statement review is NOT scheduled (Ed 2026-12-02, after the 12/2 database incident): it runs on
  // demand only, for one association and one period, when Ed or Amanda request it or a month-end close is explicitly
  // started (lib/close/statement_review_request).

  // Kat verifies subsidiary-ledger integrity (Ed 2026-11-28, control accounts): once a day, every association
  // whose control accounts are registered (migration 599), as of today and the last month end. A discrepancy
  // opens ONE critical exception for Amanda per association and date; nothing posts, nothing is sent. She also
  // verifies after every run she posts (monthly_runs). OFF unless SCHEDULER_ENABLED names it.
  // Kat's monthly vendor review (Ed 2026-11-29, lib/accounting/vendor_activity): on her accounting days, the last full
  // month of every association: the vendor rollforward tied to AP control and the vendor exceptions. A month that does
  // not tie, or has exceptions, opens ONE review item for Kat per association and month; nothing posts or is sent.
  // OFF unless SCHEDULER_ENABLED names it.
  scheduler.register({
    name: 'kat_vendor_activity_review',
    targetHour: 6,
    days: require('./accounting/monthly_runs').accountingDays(),
    run: () => require('./accounting/vendor_activity').monthlyReview({ supabase, logger }),
  });

  scheduler.register({
    name: 'kat_subledger_integrity',
    targetHour: 5,
    run: async () => { try { return await require('./accounting/subledger_monitor').dailyTick({ supabase, logger }); } finally { require('./statements/readiness').refreshSoon(supabase, 'subledger integrity'); } },
  });

  // Kat watches the bank's Positive Pay cutoff (Ed 2026-10-14): today's notices are reviewed
  // against the issued-check register and Ed is texted only for an exception (unmatched item,
  // unexpected recipient, a bank reminder near the cutoff). It reads trustEd's records only,
  // never a mailbox: NewFirst's notices reach kat@ and trustEd by Graph push.
  // Event + cutoff slots (Ed 2026-11-04), not every tick: a notice runs the watch on arrival
  // (lib/email/graph_ingest.js) and a statement upload runs it for cleared checks
  // (api/bank_rec.js). The scheduler fires only at the cutoff slots
  // (positive_pay_watch.watchHours(), default 9 and 11 Central for a 10:00 cutoff: the
  // hour-before warnings, then "cutoff passed with no decision"). OFF unless SCHEDULER_ENABLED names it.
  scheduler.register({
    name: 'positive_pay_watch',
    targetHours: require('./banking/positive_pay_watch').watchHours(),
    businessDaysOnly: true,
    run: () => require('./banking/positive_pay_watch').tick({ supabase, logger }),
  });

  // Vigilance (Ed 2026-10-14): catch up on any inbound mail not yet compared with the
  // established record, then drive every open vigilance case: resolve by evidence, record
  // replies, tell Ed once when overdue. Sends nothing. OFF unless SCHEDULER_ENABLED names it.
  scheduler.register({
    name: 'vigilance',
    minIntervalMin: 15,
    businessDaysOnly: true,
    run: () => require('./vigilance/followthrough').tick({ supabase, logger }),
  });

  // Builder ARC deadlines (Ed 2026-11-25): three times each business day (8 AM,
  // noon, 4 PM Central) Amanda's watch escalates builder lot submissions at risk
  // of missing Bedrock's 2-business-day standard (before they are overdue), past
  // it, with an info request to the builder overdue, or near / past the
  // association's review period, once per level, and alerts Ed. The 8 AM run also
  // sends Ed's daily digest. Decisions stay Ed's. OFF unless SCHEDULER_ENABLED
  // names it.
  scheduler.register({
    name: 'builder_arc_deadlines',
    targetHours: [8, 12, 16],
    businessDaysOnly: true,
    // Resident ACC applications share this sweep (Ed 2026-11-26, lib/acc/tracking):
    // both clocks (Bedrock service standard + governing documents), escalation of
    // decisions owed by Ed / Committee / developer and 2-business-day follow-ups,
    // Amanda overseeing. One architectural-deadline job, already enabled.
    run: async () => {
      const send = ({ subject, text }) => require('./builder_arc/review').notifyEd({ subject, text });
      const builder = await require('./builder_arc/tracking').sweep(supabase, { digest: centralParts().hour < 12, send });
      let resident = null;
      try { resident = await require('./acc/tracking').sweep(supabase, { send }); }
      catch (e) { resident = { error: e.message }; logger.error('[acc.tracking] sweep failed:', e.message); }
      // Amanda's communication check: teammate emails overdue or held by the delivery window.
      let communication = null;
      try { communication = await require('./acc/tracking').communicationCheck(supabase, { send }); }
      catch (e) { communication = { error: e.message }; logger.error('[communication check] failed:', e.message); }
      // Amanda's oversight of authorized work: scheduled sends that missed their release and
      // ARC/ACC packages with items left (resumed exactly once; done items are skipped).
      let authorized = null;
      try { await require('../api/email_drafts').rearmScheduled(); authorized = await require('./authorization/arc_acc').resumePending(supabase); }
      catch (e) { authorized = { error: e.message }; logger.error('[arc_acc] scheduled resume failed:', e.message); }
      // Requests waiting on the sender (Ed 2026-11-28, lib/team/work_requests): the follow-up owed after
      // 1 business day, the second after 2 more with Amanda flagged; each claimed once. Same sweep, no new timer.
      let waiting = null;
      try { waiting = await require('./team/work_requests').followUpWaiting(supabase); }
      catch (e) { waiting = { error: e.message }; logger.error('[work_requests] follow-up sweep failed:', e.message); }
      // Check Receipts exceptions (Ed 2026-11-28, lib/team/receipt_exceptions): Kat resolves every receipt in
      // exception (or still scanned past 1 business day) from the evidence; what she cannot is flagged to Amanda
      // after 1 business day. Ed is not notified. Same sweep, no new timer.
      let receipts = null;
      try { receipts = await require('./team/receipt_exceptions').sweep(supabase); }
      catch (e) { receipts = { error: e.message }; logger.error('[receipt_exceptions] sweep failed:', e.message); }
      // Held, failed and external teammate replies (Ed 2026-12-01, lib/team/held_replies): an item whose reply has
      // since gone out is closed; one past its due time is raised to high priority and reported once. Same sweep.
      let heldReplies = null;
      try { heldReplies = await require('./team/held_replies').sweep(supabase, { send }); }
      catch (e) { heldReplies = { error: e.message }; logger.error('[held_replies] sweep failed:', e.message); }
      // Amanda releases Reese's held replies to staff on historical mail once Reese reviewed the current text (Ed 2026-12-02,
      // lib/team/reese_backlog): her completion-evidence gate, then the internal-send gate. Outside replies stay for a
      // person. Then she checks Reese's outcomes per item (overdue, untouched, blocked) and raises each condition to Ed
      // once. At most 5 releases per sweep; bounded reads.
      let backlogRelease = null;
      try { backlogRelease = await require('./team/reese_backlog').amandaReleasePass(supabase); }
      catch (e) { backlogRelease = { error: e.message }; logger.error('[reese_backlog] release pass failed:', e.message); }
      let reeseMonitor = null;
      try { reeseMonitor = await require('./team/reese_backlog').reeseMonitor(supabase, { send }); }
      catch (e) { reeseMonitor = { error: e.message }; logger.error('[reese_backlog] monitor failed:', e.message); }
      // Outside contacts a teammate is waiting on (Ed 2026-12-01, lib/team/awaiting_reply): answered closes; past due
      // gets ONE follow-up from the teammate through the routine-correspondence gate; after that a person decides.
      // Outside mail a teammate drafted but never gated (authority not yet active, or ingest's attempt did not run).
      // Report packages a teammate was asked to deliver (Ed 2026-12-02, lib/team/report_delivery): the owning teammate
      // reviews, sends from her own mailbox and verifies in Sent Items; Amanda sees any hold.
      // Amanda's statement-preparation requests relayed from the owner (Ed 2026-12-02, lib/team/statement_prep_request).
      let statementPrep = null;
      try { statementPrep = await require('./team/statement_prep_request').runPending(supabase); }
      catch (e) { statementPrep = { error: e.message }; logger.error('[statement_prep] pickup failed:', e.message); }
      // Broadcasts (Ed 2026-12-04, lib/comms/broadcast/send): scheduled releases re-armed, an interrupted send
      // resumed, a release overdue by 15+ minutes reported once. Same sweep, no new timer.
      let broadcasts = null;
      try { broadcasts = await require('./comms/broadcast/send').sweep(supabase, { send }); }
      catch (e) { broadcasts = { error: e.message }; logger.error('[broadcast] sweep failed:', e.message); }
      let reportDelivery = null;
      try { reportDelivery = await require('./team/report_delivery').runPending(supabase); }
      catch (e) { reportDelivery = { error: e.message }; logger.error('[report_delivery] pickup failed:', e.message); }
      let pendingExternal = null;
      try { pendingExternal = await require('./amanda/internal_replies').adoptPendingExternal(supabase); }
      catch (e) { pendingExternal = { error: e.message }; logger.error('[routine_correspondence] pending sweep failed:', e.message); }
      let awaiting = null;
      try { awaiting = await require('./team/awaiting_reply').sweep(supabase); }
      catch (e) { awaiting = { error: e.message }; logger.error('[awaiting_reply] sweep failed:', e.message); }
      // Amanda's 2027 assessment readiness report (Ed 2026-12-02, lib/statements/readiness): regenerated three times a
      // business day here (and on demand when a hold, config or run changes); new items that need Ed are sent once each.
      let readiness = null;
      try { const r = await require('./statements/readiness').refresh(supabase, { send, logger }); readiness = { associations: r.associations.map((a) => `${a.code} ${a.status}`), escalated: r.escalated.length }; }
      catch (e) { readiness = { error: e.message }; logger.error('[readiness] refresh failed:', e.message); }
      // Amanda's oversight of every teammate's outstanding assignments (Ed 2026-12-02, lib/team/oversight): requests with no
      // progress, no due date, overdue, awaiting the owner with no real request, unsent drafts; each raised once in one digest.
      // Kat's stalled charge requests go back to Kat; posted runs are verified by the records. Same sweep, no new timer.
      let teamOversight = null;
      try { teamOversight = await require('./team/oversight').sweep(supabase, { send }); }
      catch (e) { teamOversight = { error: e.message }; logger.error('[team_oversight] sweep failed:', e.message); }
      // The daily record of Kat's postings (Ed 2026-12-03, lib/accounting/standing_daily): at the 8 AM run, one objective
      // per day for Amanda to verify (what, why, evidence, effect); Ed reviews it in the register. No email. Same sweep.
      let katDaily = null;
      if (centralParts().hour < 12) {
        try { katDaily = await require('./accounting/standing_daily').sweep(supabase); }
        catch (e) { katDaily = { error: e.message }; logger.error('[standing_daily] sweep failed:', e.message); }
      }
      return { builder, resident, communication, authorized, waiting, receipts, heldReplies, backlogRelease, reeseMonitor, reportDelivery, pendingExternal, awaiting, readiness, teamOversight, statementPrep, katDaily, broadcasts };
    },
  });

  scheduler.register({
    name: 'builder_assessment_accrual',
    targetHour: 7,
    run: () => require('./accounting/builder_accrual').runMonthlyIfDue({ supabase, logger }),
  });

  scheduler.register({
    name: 'ar_monthly_reminder',
    targetHour: 9,
    run: () => sendArMonthlyReminderIfDue({ supabase }),
  });

  // Tessa's standing instructions (Ed 2026-08-01): recurring emails Ed set up
  // once ("remind the team monthly to set OOO"). Runs once/day after 8am
  // Central; each task's own schedule (daily/weekly/monthly) is checked inside.
  scheduler.register({
    name: 'tessa_standing',
    targetHour: 8,
    run: () => require('./ea/tessa_standing').runDueStandingTasks({ supabase }),
  });

  // Tessa's own inbox (Ed 2026-08-20). Until now pollTessaInbox ran ONLY when
  // someone opened the Tessa screen and clicked Poll, so forwarding her a
  // message and expecting a draft back was a dead drop — the mail sat in
  // Outlook until Ed happened to look. Ed: "i am going to rely more on tessa
  // from now on," and an assistant you have to go and wake up is not one you
  // can rely on.
  //
  // She stays OUT of the PERSONA_MAILBOXES ingest below on purpose: that path
  // files mail into Communications where staff can read it, and Tessa's
  // correspondence is owner-only. This job reads her mailbox into her own
  // owner-gated store instead, so the privacy boundary is unchanged.
  //
  // Drafts only. Nothing is sent without Ed pressing send.
  //
  // SUPERSEDED as the normal path (Ed 2026-10-31): Tessa's mailbox is on Graph push
  // (lib/email/graph_push.js, owner-only entry), so new mail wakes pollTessaInbox on arrival
  // and push's daily delta is the safety net. This job never ran in production (it was not in
  // SCHEDULER_ENABLED); it stays registered, OFF, only as a manual fallback if push is off.
  scheduler.register({
    name: 'tessa_inbox_poll',
    minIntervalMin: 15,
    run: async () => {
      const { pollTessaInbox, isConfigured } = require('./ea/tessa_inbox');
      if (!isConfigured()) return { skipped: 'graph_not_configured' };
      return pollTessaInbox({ max: 25, mode: 'tessa' });
    },
  });

  // Tessa's delegated follow-through (Ed 2026-10-19): confirm mailing from the staff
  // task (only when a PERSON closed it) and text Ed about anything late or stuck,
  // at most once per kind every 48h. Sends nothing to anyone else, files nothing.
  // OFF unless SCHEDULER_ENABLED names it.
  scheduler.register({
    name: 'tessa_delegations',
    minIntervalMin: 60,
    run: async () => {
      const { textOwner, alertsEnabled } = require('./notifications/notify_owner');
      return require('./ea/delegation_store').tick(supabase, { textOwner: alertsEnabled() ? textOwner : null });
    },
  });

  // Messaging SLA tick (Ed 2026-06-04 design): every 2 hours, flip threads
  // to yellow/red/overdue based on first_response_due_at, auto-close
  // closure_pending threads after 24h homeowner silence. Bezos's "mechanisms
  // not good intentions" — but starting LOOSE on cadence + thresholds so the
  // team isn't discouraged by metrics they can't reach. Tightens over time as
  // performance proves the baseline. Tunable via thresholds in sla_engine.js.
  const { runSlaTick } = require('./messaging/sla_engine');
  scheduler.register({
    name: 'messaging_sla_tick',
    minIntervalMin: 120,   // every 2 hours
    run: () => runSlaTick(),
  });

  // Incremental Outlook ingest — every 2 hours, pull NEW mail from the
  // homeowner-facing inbox (info@) into the board so Claire drafts replies
  // (Ed 2026-07-06: Claire responds to info@, NOT the archive — the archive is
  // everyone's mail and is history-only). Full AI triage + auto-draft on this
  // live mail; keeps ALL non-spam (onlyLinked:false) so nothing to answer is
  // dropped. 3-hour window overlaps the 2-hour cadence so nothing between runs
  // is missed (idempotent by internet_message_id). No-ops until the Azure app
  // (GRAPH_*) is configured. Enable via SCHEDULER_ENABLED. The one-time 1-year
  // HISTORY backfill from the archive is POST /api/email-triage/ingest (light,
  // onlyLinked, no drafting).
  // Registered ONLY when auto-ingest is turned on (EMAIL_INGEST_AUTO=true). Mail arrives by Graph push
  // (lib/email/graph_push.js); a manual-only job that woke every 2 hours to do nothing is not run at all
  // (Ed 2026-11-01: activity-driven, not polling).
  if (process.env.EMAIL_INGEST_AUTO === 'true') scheduler.register({
    name: 'email_ingest_incremental',
    minIntervalMin: Number(process.env.EMAIL_INGEST_INTERVAL_MIN || 120),
    run: async () => {
      // Manual by default (Ed reviews everything via the Communications 'Pull
      // inbox' button). Auto-pull is opt-in via EMAIL_INGEST_AUTO=true, so
      // enabling the scheduler for other jobs doesn't silently auto-feed mail.
      if (process.env.EMAIL_INGEST_AUTO !== 'true') return { fired: false, reason: 'manual_only' };
      const graphIngest = require('./email/graph_ingest');
      if (!graphIngest.isConfigured()) return { fired: false, reason: 'graph_not_configured' };
      // Every mailbox a teammate actually works out of, not just info@ and
      // claire@ (Ed 2026-08-18). Vendors email Emma's box directly as well as
      // info@, and her invoice intake only sees what has been ingested — so a
      // bill sent straight to emma@ sat unread until someone pressed "Pull
      // inbox" by hand. Same exposure for every other specialist: mail
      // addressed to the person we told the sender to write to was the mail
      // least likely to be pulled.
      //
      // The default list is the source of truth on purpose. Relying on
      // EMAIL_INGEST_MAILBOX being set correctly on Render means a persona
      // silently stops being served the moment that variable drifts, with no
      // error anywhere.
      //
      // tessa@ is deliberately EXCLUDED. She is Ed's private EA and her
      // correspondence is owner-only; ingesting it here would file it into
      // Communications where staff can read it.
      // The ONE canonical list (graph_send.TEAM_INGEST_MAILBOXES), the same one Pull inbox
      // reads, so a mailbox added there (welcome@, a new teammate) can never be silently
      // missing here. This copy used to be hand-kept and had already drifted (darby@,
      // phoebe@, the language and functional inboxes were absent). tessa@ is not in the
      // canonical list; the filter keeps it out even if someone adds it there.
      const _gs = require('./email/graph_send');
      const PERSONA_MAILBOXES = _gs.TEAM_INGEST_MAILBOXES.filter((m) => String(m).toLowerCase() !== String(_gs.TESSA_MAILBOX || '').toLowerCase());
      const extra = (process.env.EMAIL_INGEST_MAILBOX || '').split(',').map((m) => m.trim()).filter(Boolean);
      const mailboxes = [...new Set([...PERSONA_MAILBOXES, ...extra])];
      const sinceISO = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
      const results = {};
      for (const mailbox of mailboxes) {
        try { results[mailbox] = await graphIngest.ingestMailbox(mailbox, { sinceISO, light: false, onlyLinked: false, max: 2000 }); }
        catch (e) { results[mailbox] = { error: e.message }; }
      }
      return results;
    },
  });

  // Stale-inspection close-out (a drive left in_progress after its tablet closed) is no longer a
  // 2-hour timer: it runs when the Active Drives list is read (lib/inspections/stale_close.js),
  // the only place an abandoned drive is visible (Ed 2026-11-01: activity-driven, not polling).

  // Category-alias auto-detection — fires daily at 07:00 Central. Detects
  // category equivalences (Vantaca "Fences" ≡ trustEd "fence_damage", operator-
  // added labels, etc.) and queues them as ai_suggested for one-click staff
  // confirmation — so duplicate open cases stop slipping through without anyone
  // having to NOTICE the mismatch. Cheap: skips categories that already have a
  // mapping and only calls the model when a NEW unmapped category exists, so
  // most days it's an early no-op (no API spend). Confirmation stays a human
  // step (it gates the §209 escalation math).
  if (process.env.ANTHROPIC_API_KEY) {
    scheduler.register({
      name: 'category_alias_detect',
      targetHour: 7,
      run: () => detectCategoryAliases({}),
    });
  } else {
    logger.warn('[scheduler] ANTHROPIC_API_KEY missing — category_alias_detect job not registered');
  }

  // Amanda manager sweep (Issue #27 Phase 1) — deterministic only: database
  // candidates first, ZERO model calls, ZERO business actions; it only writes
  // Amanda's objective state. Startup-survival default: TWO sweeps per business
  // day (MANAGER_SWEEP_HOURS, Central; add a third only if needed), none
  // overnight or on weekends. Off unless 'manager_sweep' is in SCHEDULER_ENABLED;
  // AMANDA_MANAGER=off also stops it.
  scheduler.register({
    name: 'manager_sweep',
    targetHours: managerSweepHours(),
    businessDaysOnly: true,
    run: () => require('./manager/sweep').runSweep({ supabase }),
  });

  // Amanda's archive review (Ed 2026-12-01): once each business morning (7:00 Central) she
  // reads the last day of the company archive mailboxes READ-ONLY (lib/email/archive_reader:
  // screened for privileged and sensitive mail first, every read audited under her own
  // identity), identifies outstanding business issues, associates them with the community
  // or homeowner, assigns the teammate whose role covers them and opens a follow-up with a
  // deadline. Sends nothing; modifies no mailbox. Off unless 'amanda_archive_review' is in
  // SCHEDULER_ENABLED; AMANDA_ARCHIVE_REVIEW=off also stops it.
  scheduler.register({
    name: 'amanda_archive_review',
    targetHour: 7,
    businessDaysOnly: true,
    run: () => require('./amanda/archive_review').run({ supabase, logger }),
  });

  // Amanda's collections preparation (Ed 2026-10-12): for each community with an
  // owner-approved notice template and no batch in progress, prepare the eligible
  // certified notices and have Kat verify them. Drafts only: nothing is approved,
  // printed, mailed or charged. Off unless 'collections_prepare' is in SCHEDULER_ENABLED.
  scheduler.register({
    name: 'collections_prepare',
    targetHour: 7,
    businessDaysOnly: true,
    run: () => require('./collections/notices').runCollectionsPrep({ supabase }),
  });

  // Inspection closeout (Ed 2026-10-24, migration 546). 5 PM Central: email the
  // inspector who started any drive still not completed. 8 AM Central: Amanda
  // flags any drive still incomplete from an earlier day as a work item for
  // management (Today / Mission Control). Staff only, never homeowners; one
  // notice per drive per day, logged in inspection_closeout_notices. Neither
  // job changes an inspection, violation, observation or letter.
  // OFF unless SCHEDULER_ENABLED names them.
  const closeoutLib = require('./inspections/closeout');
  scheduler.register({
    name: 'inspection_closeout_reminder',
    targetHour: closeoutLib.END_OF_WORKDAY_HOUR,
    run: () => closeoutLib.runInspectorReminders({ supabase, logger }),
  });
  scheduler.register({
    name: 'inspection_closeout_flag',
    targetHour: closeoutLib.MORNING_FLAG_HOUR,
    run: () => closeoutLib.runManagementFlags({ supabase, logger }),
  });

  scheduler.start();
  return scheduler;
}

function managerSweepHours(env = process.env) {
  const hours = String(env.MANAGER_SWEEP_HOURS || '8,15').split(',').map((h) => Number(h.trim())).filter((h) => Number.isInteger(h) && h >= 6 && h <= 20);
  return hours.length ? [...new Set(hours)].sort((a, b) => a - b) : [8, 15];
}

module.exports = { backoffGate, leaseTtlFor, BACKOFF_MIN, startScheduler, Scheduler, centralParts, managerSweepHours, jobGate };
