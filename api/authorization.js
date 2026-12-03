// ============================================================================
// api/authorization.js  (Ed 2026-11-25: Owner Authorization Service)
// ----------------------------------------------------------------------------
// Read-only views of the shared authorization ledger (lib/authorization,
// migration 577). Owner only.
//   GET /api/authorization/events?community_id=&authorization_id=&grant_id=&limit=
//   GET /api/authorization/follow-ups?coordinator=ai-team:amanda
//       executed / failed events the coordinator has not yet reported on
//   GET /api/authorization/policy   teammates, channels and which channels may
//       authorize each sensitivity tier
// ============================================================================
const express = require('express');
const { createClient } = require('@supabase/supabase-js');
const { safeErrorMessage } = require('./_safe_error');
const { requireOwner } = require('./_require_admin');
const AZ = require('../lib/authorization');

const router = express.Router();
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const fail = (res, what, err) => { console.error(`[authorization] ${what} failed:`, err.message); res.status(500).json({ error: safeErrorMessage(err) }); };
const isUuid = (v) => /^[0-9a-f-]{36}$/i.test(String(v || ''));

router.get('/events', async (req, res) => {
  try {
    const u = await requireOwner(req, res); if (!u) return;
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
    let q = supabase.from('authorization_events').select('*').order('occurred_at', { ascending: false }).limit(limit);
    for (const k of ['community_id', 'authorization_id', 'grant_id']) if (isUuid(req.query[k])) q = q.eq(k, req.query[k]);
    if (req.query.action_type) q = q.eq('action_type', String(req.query.action_type));
    if (req.query.target_id) q = q.eq('target_id', String(req.query.target_id));
    const { data, error } = await q;
    if (error) {
      if (/authorization_events|does not exist|schema cache/i.test(error.message || '')) return res.status(409).json({ error: 'The authorization ledger needs migration 577 (pending).' });
      throw error;
    }
    res.json({ events: data || [] });
  } catch (err) { fail(res, 'events', err); }
});

router.get('/follow-ups', async (req, res) => {
  try {
    const u = await requireOwner(req, res); if (!u) return;
    const coordinator = AZ.isTeammate(req.query.coordinator) ? String(req.query.coordinator) : AZ.COORDINATOR;
    res.json({ coordinator, follow_ups: await AZ.pendingFollowUps(supabase, { coordinator }) });
  } catch (err) { fail(res, 'follow-ups', err); }
});

router.get('/policy', async (req, res) => {
  try {
    const u = await requireOwner(req, res); if (!u) return;
    res.json({ teammates: AZ.TEAMMATES, coordinator: AZ.COORDINATOR, channels: AZ.CHANNELS, tier_channels: AZ.TIER_CHANNELS, read_back: AZ.READ_BACK,
      actions: Object.values(AZ.ACTIONS).map((a) => ({ type: a.type, label: a.label, executor: a.executor, tier: typeof a.tier === 'function' ? 'varies' : a.tier, executable: a.executable })) });
  } catch (err) { fail(res, 'policy', err); }
});

// ---- Standing delegated authority (Ed 2026-11-28, migration 596, lib/authorization/standing) ----------
//   GET  /standing/policy                 the active delegated authorities and restricted classes
//   GET  /standing/report                 Amanda's management report (volume, reviews, escalations, aging)
//   GET  /standing/reviews                open independent reviews
//   POST /standing/reviews/:id/clear      { note }  clears it; it executes under the teammate's authority
//   POST /standing/reviews/:id/escalate   { note }  sends it to Ed as ONE executive decision (Tessa's request)
// Owner only. The reviewer recorded is the signed-in person; nothing here records the owner as the
// approver of a standing-authority posting (the posting stays "<AI employee> under standing authority").
const SA = require('../lib/authorization/standing');
router.get('/standing/policy', async (req, res) => {
  try {
    const u = await requireOwner(req, res); if (!u) return;
    const p = await SA.loadPolicy(supabase);
    res.json({ active: p.active, reason: p.reason || null, authorities: p.authorities, restricted: [...SA.RULES.RESTRICTED] });
  } catch (err) { fail(res, 'standing policy', err); }
});
router.get('/standing/report', async (req, res) => {
  try { const u = await requireOwner(req, res); if (!u) return; res.json(await SA.managementReport(supabase)); } catch (err) { fail(res, 'standing report', err); }
});
// The daily record of Kat's postings under standing authority (Ed 2026-12-03, lib/accounting/standing_daily): owner, read only.
router.get('/standing/daily', async (req, res) => {
  try {
    const u = await requireOwner(req, res); if (!u) return;
    const date = String(req.query.date || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'date_required', detail: 'date=YYYY-MM-DD' });
    res.json(await require('../lib/accounting/standing_daily').dailyRecord(supabase, { date }));
  } catch (err) { fail(res, 'standing daily record', err); }
});
router.get('/standing/reviews', async (req, res) => {
  try { const u = await requireOwner(req, res); if (!u) return; res.json({ reviews: await SA.listReviews(supabase) }); } catch (err) { fail(res, 'standing reviews', err); }
});
for (const action of ['clear', 'escalate']) {
  router.post(`/standing/reviews/:id/${action}`, express.json({ limit: '16kb' }), async (req, res) => {
    try {
      const u = await requireOwner(req, res); if (!u) return;
      if (!isUuid(req.params.id)) return res.status(400).json({ error: 'id_required' });
      const note = String((req.body && req.body.note) || '').trim();
      if (note.length < 20) return res.status(400).json({ error: 'note_required', detail: 'a review note of 20+ characters' });
      const by = `${u.email || u.user && u.user.email || 'owner'} (signed in)`;
      const out = action === 'clear' ? await SA.clearReview(supabase, req.params.id, { note, by }) : await SA.escalateReview(supabase, req.params.id, { note, by });
      res.json(out);
    } catch (err) {
      if (['invalid_input', 'invalid_state', 'not_found'].includes(err.code)) return res.status(err.code === 'not_found' ? 404 : 409).json({ error: err.message });
      fail(res, `standing review ${action}`, err);
    }
  });
}

module.exports = router;
