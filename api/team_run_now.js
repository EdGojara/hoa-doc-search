// ============================================================================
// api/team_run_now.js  (Ed 2026-12-03: "Do not wait for a production restart.")
// ----------------------------------------------------------------------------
// POST /api/team/run-now/:job runs ONE of the teammates' EXISTING runners now, the same code the business-day
// oversight sweep runs (lib/scheduler builder_arc_deadlines). Nothing new is decided here: the teammates' own code,
// identities, authority checks and audit trail run exactly as they do in the sweep.
//   owner_instructions   lib/team/owner_instructions.runPending (its own lease)
//   team_oversight       lib/team/oversight.sweep (Kat's prepared queue under her standing authority, owner
//                        instructions, statement intake, the interest review if due, Amanda's interventions)
//
// Server-to-server only. Authenticated with the server's existing secret (SUPABASE_KEY, the service key, never
// sent): headers x-run-ts (ms) and x-run-sig = HMAC-SHA256(SUPABASE_KEY, "<job>:<ts>") hex, within 5 minutes. Each
// signature is used once (the audit event's idempotency key refuses a replay). Every call is recorded in audit_events
// (Amanda's oversight, authority_class team_oversight) before the runner starts. One at a time (scheduler lease).
// ============================================================================
const express = require('express');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

const router = express.Router();
const WINDOW_MS = 5 * 60 * 1000;
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);

const JOBS = {
  owner_instructions: (supabase) => require('../lib/team/owner_instructions').runPending(supabase),
  team_oversight: (supabase) => require('../lib/team/oversight').sweep(supabase, { send: ({ subject, text }) => require('../lib/builder_arc/review').notifyEd({ subject, text }) }),
};

/** PURE: the signature check. -> { ok, why } */
function verifySignature({ job, ts, sig, secret, now = Date.now() }) {
  if (!secret) return { ok: false, why: 'not configured' };
  if (!JOBS[job]) return { ok: false, why: 'unknown job' };
  const t = Number(ts);
  if (!Number.isFinite(t) || Math.abs(now - t) > WINDOW_MS) return { ok: false, why: 'stale or missing timestamp' };
  const want = crypto.createHmac('sha256', secret).update(`${job}:${t}`).digest('hex');
  const got = String(sig || '');
  if (got.length !== want.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want))) return { ok: false, why: 'bad signature' };
  return { ok: true };
}

function sign(job, ts, secret) { return crypto.createHmac('sha256', secret).update(`${job}:${ts}`).digest('hex'); }

router.post('/:job', express.json({ limit: '4kb' }), async (req, res) => {
  const job = String(req.params.job || '');
  const v = verifySignature({ job, ts: req.get('x-run-ts'), sig: req.get('x-run-sig'), secret: process.env.SUPABASE_KEY });
  if (!v.ok) { console.warn('[team_run_now] refused:', job, v.why); return res.status(v.why === 'unknown job' ? 404 : 401).json({ error: v.why === 'unknown job' ? 'unknown_job' : 'unauthorized' }); }
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const reason = short((req.body && req.body.reason) || 'run now (owner instruction: do not wait for a restart)', 500);
  try {
    await require('../lib/audit/record_event').recordAiAuditEvent(supabase, { actor_persona: 'amanda', actor_name: 'Amanda (oversight run on demand)', authority_class: 'team_oversight',
      entity_type: 'team_job', entity_id: job, action: 'run_now', reason, route: `POST /api/team/run-now/${job}`, idempotency_key: `run_now:${req.get('x-run-sig')}`, record_ownership: 'workpaper' })
      .then((r) => { if (r && r.duplicate) throw Object.assign(new Error('replayed signature'), { code: 'replay' }); });
  } catch (e) {
    if (e.code === 'replay') return res.status(401).json({ error: 'unauthorized' });
    console.error('[team_run_now] audit failed:', e.message);
    return res.status(500).json({ error: 'audit_failed' });
  }
  const holder = `run_now:${job}:${process.pid}:${crypto.randomUUID()}`;
  const lease = await supabase.rpc('scheduler_try_lease', { p_job: `run_now:${job}`, p_holder: holder, p_ttl_seconds: 3600 });
  if (lease.error || lease.data !== true) return res.status(409).json({ error: 'already_running' });
  // Answered at once (the sweep can run for many minutes); the runner continues on the server under its lease and the
  // teammates' own records (objectives, events, runs, audit) carry the results.
  res.status(202).json({ ok: true, job, started: true });
  const started = Date.now();
  try {
    const result = await JOBS[job](supabase);
    console.log('[team_run_now]', job, 'done in', Date.now() - started, 'ms', short(JSON.stringify(result), 2000));
  } catch (e) {
    console.error('[team_run_now]', job, 'failed:', e.message);
  } finally { try { await supabase.rpc('scheduler_release_lease', { p_job: `run_now:${job}`, p_holder: holder }); } catch (_) { /* expires */ } }
});

module.exports = router;
module.exports.verifySignature = verifySignature;
module.exports.sign = sign;
module.exports.JOBS = JOBS;
