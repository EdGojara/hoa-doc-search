// ============================================================================
// api/chamber.js — CHAMBER: live board-meeting streaming to authenticated
// homeowners inside the portal. The broadcast/governance layer on top of the
// existing meeting record (meeting_agendas). trustEd owns auth-scoped viewing,
// live agenda sync, request-to-speak, executive-session cutoff, and recording
// retention; the video transport stays with a provider via an embed URL.
//
// Endpoints:
//   Moderator (staff/board):
//     POST   /broadcasts                 create a broadcast (optionally linked to an agenda)
//     GET    /broadcasts?community_id=    list
//     PATCH  /broadcasts/:id             go live / end / exec-session / advance item / recording
//     GET    /broadcasts/:id/speak       the request-to-speak queue
//     PATCH  /speak/:id                  allow / deny / mark speaking / done
//   Homeowner (authenticated viewer):
//     GET    /live?community_id=         the live (or next) meeting for the portal card
//     POST   /broadcasts/:id/speak       request to speak
//     POST   /broadcasts/:id/viewer      presence heartbeat ("attending online")
// ============================================================================
const express = require('express');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');
const { safeErrorMessage } = require('./_safe_error');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const router = express.Router();

const VIEWER_STALE_SECONDS = 45; // presence considered offline after this

async function attendingCount(broadcastId) {
  const cutoff = new Date(Date.now() - VIEWER_STALE_SECONDS * 1000).toISOString();
  const { count } = await supabase.from('meeting_broadcast_viewers')
    .select('id', { count: 'exact', head: true })
    .eq('broadcast_id', broadcastId).gte('last_seen_at', cutoff);
  return count || 0;
}

const { BEDROCK_MGMT_CO_ID } = require('../lib/company');

// Create or update the meeting_agenda for a broadcast from a plain list of
// item strings. We store it in the EXISTING meeting_agendas table (not a
// silo) so a Chamber agenda also feeds the packet + minutes engine.
async function ensureAgenda({ community_id, agenda_items, title, meeting_date, existingAgendaId }) {
  const items = (agenda_items || []).map((s) => (typeof s === 'string' ? { topic: s.trim() } : s)).filter((x) => x && x.topic);
  if (!items.length) return existingAgendaId || null;
  if (existingAgendaId) {
    await supabase.from('meeting_agendas').update({ items }).eq('id', existingAgendaId);
    return existingAgendaId;
  }
  const { data, error } = await supabase.from('meeting_agendas').insert({
    management_company_id: BEDROCK_MGMT_CO_ID, community_id, title: title || null,
    meeting_date: meeting_date || null, items, status: 'draft',
  }).select('id').single();
  if (error) throw error;
  return data.id;
}

// Resolve the agenda items for a broadcast (from the linked meeting_agenda).
async function agendaFor(b) {
  if (!b || !b.meeting_agenda_id) return { items: [], agenda: null };
  const { data: ag } = await supabase.from('meeting_agendas')
    .select('id, title, meeting_date, meeting_time, location, items, full_text, status')
    .eq('id', b.meeting_agenda_id).maybeSingle();
  let items = [];
  if (ag && Array.isArray(ag.items)) items = ag.items.map((it) => (typeof it === 'string' ? { topic: it } : it));
  return { items, agenda: ag || null };
}

// ---- Moderator: create -----------------------------------------------------
router.post('/broadcasts', express.json({ limit: '256kb' }), async (req, res) => {
  try {
    const b = req.body || {};
    if (!b.community_id) return res.status(400).json({ error: 'community_id_required' });
    let agendaId = b.meeting_agenda_id || null;
    if (Array.isArray(b.agenda_items) && b.agenda_items.length) {
      agendaId = await ensureAgenda({ community_id: b.community_id, agenda_items: b.agenda_items, title: b.title, meeting_date: b.scheduled_at ? String(b.scheduled_at).slice(0, 10) : null, existingAgendaId: agendaId });
    }
    const mode = ['broadcast', 'meeting', 'webinar'].includes(b.mode) ? b.mode : 'broadcast';
    // Two-way modes need an actual room. If the operator didn't paste one, spin
    // up a free, no-account, embeddable room now (Jitsi) so "Create" produces a
    // working meeting immediately — members join two-way from the portal with
    // their camera/mic. Swap to a branded Daily room later by pasting its URL.
    let roomUrl = b.room_url || null;
    let roomName = b.room_name || null;
    let provider = ['daily', 'livekit', 'zoom', 'mux', 'cloudflare', 'youtube', 'other'].includes(b.provider) ? b.provider : 'other';
    if ((mode === 'meeting' || mode === 'webinar') && !roomUrl) {
      // Prefer a branded Daily room (no login/moderator wall) when configured;
      // otherwise a free Jitsi room so it still works with zero setup.
      const { dailyEnabled, createRoom } = require('../lib/video/daily');
      if (dailyEnabled()) {
        try { const room = await createRoom({ webinar: mode === 'webinar' }); roomUrl = room.url; roomName = room.name; provider = 'daily'; }
        catch (e) { console.warn('[chamber] Daily room create failed, falling back to Jitsi:', e.message); }
      }
      if (!roomUrl) {
        roomName = `BedrockChamber-${crypto.randomBytes(6).toString('hex')}`;
        roomUrl = `https://meet.jit.si/${roomName}#config.prejoinPageEnabled=false`;
        provider = 'other';
      }
    }
    const row = {
      community_id: b.community_id,
      meeting_agenda_id: agendaId,
      title: b.title || null,
      scheduled_at: b.scheduled_at || null,
      mode,
      provider,
      player_embed_url: b.player_embed_url || null,
      hls_url: b.hls_url || null,
      room_url: roomUrl,
      room_name: roomName,
      retention_policy: ['retain', 'delete_after_minutes_approved', 'delete_after_days'].includes(b.retention_policy) ? b.retention_policy : 'delete_after_minutes_approved',
      consent_notice: b.consent_notice || 'This meeting is recorded and streamed live to verified members of the association.',
      status: 'scheduled',
      created_by: b.created_by || null,
    };
    const { data, error } = await supabase.from('meeting_broadcasts').insert(row).select('*').single();
    if (error) throw error;
    res.json({ broadcast: data });
  } catch (err) {
    console.error('[chamber] create broadcast failed:', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---- Moderator: list -------------------------------------------------------
router.get('/broadcasts', async (req, res) => {
  try {
    const { community_id } = req.query;
    if (!community_id) return res.status(400).json({ error: 'community_id_required' });
    const { data, error } = await supabase.from('meeting_broadcasts')
      .select('*').eq('community_id', community_id)
      .order('scheduled_at', { ascending: false, nullsFirst: false }).order('created_at', { ascending: false }).limit(50);
    if (error) throw error;
    res.json({ broadcasts: data || [] });
  } catch (err) {
    console.error('[chamber] list broadcasts failed:', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---- Moderator: update (go live / end / exec-session / advance / recording) -
router.patch('/broadcasts/:id', express.json({ limit: '256kb' }), async (req, res) => {
  try {
    const { id } = req.params;
    const b = req.body || {};
    const patch = {};
    const allowed = ['title', 'scheduled_at', 'mode', 'provider', 'player_embed_url', 'hls_url', 'room_url', 'room_name', 'current_item_index', 'exec_session', 'recording_url', 'recording_available', 'retention_policy', 'consent_notice', 'meeting_agenda_id'];
    for (const k of allowed) if (k in b) patch[k] = b[k];
    // Inline agenda edit: create/update the linked meeting_agenda.
    if (Array.isArray(b.agenda_items)) {
      const { data: cur } = await supabase.from('meeting_broadcasts').select('community_id, meeting_agenda_id, title, scheduled_at').eq('id', id).maybeSingle();
      if (cur) patch.meeting_agenda_id = await ensureAgenda({ community_id: cur.community_id, agenda_items: b.agenda_items, title: cur.title, meeting_date: cur.scheduled_at ? String(cur.scheduled_at).slice(0, 10) : null, existingAgendaId: cur.meeting_agenda_id });
    }
    // Lifecycle transitions stamp timestamps.
    if (b.status && ['scheduled', 'live', 'ended', 'canceled'].includes(b.status)) {
      patch.status = b.status;
      if (b.status === 'live') { patch.started_at = new Date().toISOString(); patch.exec_session = false; }
      if (b.status === 'ended') { patch.ended_at = new Date().toISOString(); patch.exec_session = false; }
    }
    if (Object.keys(patch).length === 0) return res.status(400).json({ error: 'no_fields' });
    const { data, error } = await supabase.from('meeting_broadcasts').update(patch).eq('id', id).select('*').maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'broadcast_not_found' });
    res.json({ broadcast: data });
  } catch (err) {
    console.error('[chamber] update broadcast failed:', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---- Moderator: host join URL (owner/moderator token on Daily) -------------
router.get('/broadcasts/:id/host-join', async (req, res) => {
  try {
    const { data: b } = await supabase.from('meeting_broadcasts').select('provider, room_url, room_name').eq('id', req.params.id).maybeSingle();
    if (!b) return res.status(404).json({ error: 'not_found' });
    if (!b.room_url) return res.status(400).json({ error: 'no_room', detail: 'This meeting has no room yet.' });
    if (b.provider !== 'daily' || !b.room_name) return res.json({ url: b.room_url });   // Jitsi/other: plain URL
    const { meetingToken } = require('../lib/video/daily');
    const token = await meetingToken({ roomName: b.room_name, isOwner: true, userName: 'Bedrock (host)' });
    res.json({ url: `${b.room_url}?t=${token}` });
  } catch (err) { console.error('[chamber] host-join failed:', err); res.status(500).json({ error: safeErrorMessage(err) }); }
});

// ---- Moderator: invite people by email (Zoom-style join links) --------------
router.post('/broadcasts/:id/invite', express.json(), async (req, res) => {
  try {
    const rawEmails = (req.body && Array.isArray(req.body.emails)) ? req.body.emails : String((req.body && req.body.emails) || '').split(/[,;\s]+/);
    const emails = [...new Set(rawEmails.map((e) => String(e).trim().toLowerCase()).filter((e) => /.+@.+\..+/.test(e)))];
    if (!emails.length) return res.status(400).json({ error: 'no_valid_emails' });
    const { data: b } = await supabase.from('meeting_broadcasts').select('room_url, title, scheduled_at, community:community_id(name)').eq('id', req.params.id).maybeSingle();
    if (!b || !b.room_url) return res.status(400).json({ error: 'no_room' });
    const { sendEmail } = require('../lib/notifications/email');
    const when = b.scheduled_at ? new Date(b.scheduled_at).toLocaleString('en-US', { dateStyle: 'full', timeStyle: 'short' }) : 'Join when it begins';
    const commName = (b.community && b.community.name) ? b.community.name : '';
    const subject = `You're invited: ${b.title || 'Board Meeting'}${commName ? ' — ' + commName : ''}`;
    const html = `<p>You've been invited to a meeting${commName ? ` for ${commName}` : ''}.</p>
      <p><strong>${b.title || 'Board Meeting'}</strong><br>${when}</p>
      <p style="margin:18px 0;"><a href="${b.room_url}" style="display:inline-block;padding:12px 20px;background:#0B1D34;color:#fff;border-radius:8px;text-decoration:none;font-weight:600;">Join the meeting</a></p>
      <p style="font-size:12px;color:#64748b;">Or paste this link into your browser:<br>${b.room_url}<br><br>You'll join with your camera and microphone right from your browser — no app or account needed.</p>`;
    let sent = 0;
    for (const to of emails) { try { await sendEmail({ to, subject, html }); sent += 1; } catch (e) { console.warn('[chamber] invite email failed for', to, e.message); } }
    res.json({ sent, invited: emails });
  } catch (err) { console.error('[chamber] invite failed:', err); res.status(500).json({ error: safeErrorMessage(err) }); }
});

// ---- Shared: the live (or next) meeting payload for a community's Chamber ---
// Used by both the moderator route (community from query) and the portal route
// (community resolved from the authenticated homeowner session).
// HOMEOWNER ACCESS (Ed 2026-12-02): homeowners see OPEN meetings only. A broadcast in 'meeting' mode (two-way board work
// session or vendor presentation), one whose agenda is an executive meeting, and a canceled one are never returned to a
// homeowner, by any portal endpoint, whatever id or parameter is asked for. A two-way room link never goes to a
// homeowner; view-only links only while the meeting is live and not in executive session.
const HOMEOWNER_MODES = ['broadcast', 'webinar'];
async function homeownerVisible(bc, db = supabase) {
  if (!bc || bc.status === 'canceled' || !HOMEOWNER_MODES.includes(bc.mode)) return false;
  if (!bc.meeting_agenda_id) return true;
  const { data: ag } = await db.from('meeting_agendas').select('meeting_type').eq('id', bc.meeting_agenda_id).maybeSingle();
  return !(ag && ag.meeting_type === 'executive');
}
// The homeowner's broadcast for one action (speak, heartbeat): it must be in THEIR association and open to homeowners.
async function homeownerBroadcast(broadcast_id, community_id, db = supabase) {
  const { data: bc } = await db.from('meeting_broadcasts').select('id, community_id, status, mode, meeting_agenda_id').eq('id', broadcast_id).maybeSingle();
  if (!bc || !community_id || bc.community_id !== community_id || !(await homeownerVisible(bc, db))) { const e = new Error('broadcast_not_found'); e.code = 'notfound'; throw e; }
  return bc;
}

async function getLivePayload({ community_id, contact_id, audience = 'staff' }) {
    const homeowner = audience === 'homeowner';
    // Prefer a live broadcast; else the soonest upcoming scheduled one. For a homeowner, only open meetings qualify.
    const pick = async (status, order) => {
      let q = supabase.from('meeting_broadcasts').select('*').eq('community_id', community_id).eq('status', status);
      if (homeowner) q = q.in('mode', HOMEOWNER_MODES);
      const { data } = await q.order(order.col, order.opts).limit(homeowner ? 10 : 1);
      for (const b of data || []) if (!homeowner || await homeownerVisible(b)) return b;
      return null;
    };
    let live = await pick('live', { col: 'started_at', opts: { ascending: false } });
    if (!live) live = await pick('scheduled', { col: 'scheduled_at', opts: { ascending: true, nullsFirst: false } });
    if (!live) return { broadcast: null };
    const { items, agenda } = await agendaFor(live);
    const attending = live.status === 'live' ? await attendingCount(live.id) : 0;
    // The homeowner's own speak-request state, if any.
    let my_request = null;
    if (contact_id) {
      const { data: mr } = await supabase.from('meeting_speak_requests')
        .select('id, status, allotted_seconds, allowed_at').eq('broadcast_id', live.id).eq('contact_id', contact_id)
        .not('status', 'in', '(done,denied,withdrawn)').order('requested_at', { ascending: false }).limit(1).maybeSingle();
      my_request = mr || null;
    }
    // Executive session (or non-live) hides the video source entirely.
    const canWatch = live.status === 'live' && !live.exec_session;
    // A homeowner never gets the two-way room link (it lets the holder join and speak in the room).
    return {
      broadcast: {
        id: live.id, title: live.title || (agenda && agenda.title) || 'Board Meeting',
        status: live.status, mode: live.mode, exec_session: !!live.exec_session,
        scheduled_at: live.scheduled_at || (agenda && agenda.meeting_date) || null,
        started_at: live.started_at, current_item_index: live.current_item_index,
        provider: live.provider,
        player_embed_url: canWatch ? live.player_embed_url : null,
        hls_url: canWatch ? live.hls_url : null,
        room_url: canWatch && !homeowner ? live.room_url : null,
        consent_notice: live.consent_notice,
        recording_available: !!live.recording_available, recording_url: live.recording_available ? live.recording_url : null,
      },
      agenda: agenda ? { id: agenda.id, title: agenda.title, location: agenda.location, meeting_time: agenda.meeting_time } : null,
      items, attending, my_request,
    };
}
router.get('/live', async (req, res) => {
  try {
    if (!req.query.community_id) return res.status(400).json({ error: 'community_id_required' });
    res.json(await getLivePayload({ community_id: req.query.community_id, contact_id: req.query.contact_id }));
  } catch (err) {
    console.error('[chamber] live failed:', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---- Shared: submit a request to speak -------------------------------------
async function submitSpeak({ broadcast_id, contact_id, display_name, property_address, topic, audience = 'staff', community_id = null }) {
  if (!display_name) { const e = new Error('display_name_required'); e.code = 'bad'; throw e; }
  let bc;
  if (audience === 'homeowner') bc = await homeownerBroadcast(broadcast_id, community_id);
  else ({ data: bc } = await supabase.from('meeting_broadcasts').select('id, community_id, status').eq('id', broadcast_id).maybeSingle());
  if (!bc) { const e = new Error('broadcast_not_found'); e.code = 'notfound'; throw e; }
  if (contact_id) {
    const { data: existing } = await supabase.from('meeting_speak_requests')
      .select('id, status').eq('broadcast_id', broadcast_id).eq('contact_id', contact_id)
      .in('status', ['requested', 'allowed', 'speaking']).maybeSingle();
    if (existing) return { request: existing, already: true };
  }
  const { data, error } = await supabase.from('meeting_speak_requests').insert({
    broadcast_id, community_id: bc.community_id, contact_id: contact_id || null,
    display_name, property_address: property_address || null, topic: topic || null,
  }).select('*').single();
  if (error) throw error;
  return { request: data };
}

// ---- Shared: viewer presence heartbeat -------------------------------------
async function heartbeat({ broadcast_id, contact_id, display_name, audience = 'staff', community_id = null }) {
  let bc;
  if (audience === 'homeowner') bc = await homeownerBroadcast(broadcast_id, community_id);
  else ({ data: bc } = await supabase.from('meeting_broadcasts').select('id, community_id').eq('id', broadcast_id).maybeSingle());
  if (!bc) { const e = new Error('broadcast_not_found'); e.code = 'notfound'; throw e; }
  if (contact_id) {
    await supabase.from('meeting_broadcast_viewers').upsert({
      broadcast_id, community_id: bc.community_id, contact_id,
      display_name: display_name || null, last_seen_at: new Date().toISOString(),
    }, { onConflict: 'broadcast_id,contact_id' });
  }
  return { attending: await attendingCount(broadcast_id) };
}

// ---- Homeowner (staff/direct): request to speak ----------------------------
router.post('/broadcasts/:id/speak', express.json(), async (req, res) => {
  try {
    const b = req.body || {};
    const out = await submitSpeak({ broadcast_id: req.params.id, contact_id: b.contact_id, display_name: b.display_name, property_address: b.property_address, topic: b.topic });
    res.json(out);
  } catch (err) {
    if (err.code === 'bad') return res.status(400).json({ error: err.message });
    if (err.code === 'notfound') return res.status(404).json({ error: err.message });
    console.error('[chamber] speak request failed:', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---- Moderator: the speak queue --------------------------------------------
router.get('/broadcasts/:id/speak', async (req, res) => {
  try {
    const { id } = req.params;
    const { data, error } = await supabase.from('meeting_speak_requests')
      .select('*').eq('broadcast_id', id).order('requested_at', { ascending: true });
    if (error) throw error;
    res.json({ requests: data || [] });
  } catch (err) {
    console.error('[chamber] speak queue failed:', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---- Moderator/board: attendance + engagement report -----------------------
// The differentiator a Zoom link can't produce: who (which member/property)
// attended, for how long, against the community roster — a §209-grade record.
router.get('/broadcasts/:id/attendance', async (req, res) => {
  try {
    const { id } = req.params;
    const { data: b } = await supabase.from('meeting_broadcasts').select('id, community_id, title, started_at, ended_at').eq('id', id).maybeSingle();
    if (!b) return res.status(404).json({ error: 'broadcast_not_found' });
    const { data: viewers } = await supabase.from('meeting_broadcast_viewers')
      .select('display_name, joined_at, last_seen_at').eq('broadcast_id', id).order('joined_at', { ascending: true });
    const rows = (viewers || []).map((v) => {
      const mins = Math.max(1, Math.round((new Date(v.last_seen_at) - new Date(v.joined_at)) / 60000) + 1);
      return { property: v.display_name || '—', joined_at: v.joined_at, last_seen_at: v.last_seen_at, minutes: mins };
    });
    const { included, onlyIncluded } = require('../lib/properties/included');
    const { count: roster } = await included((on) => onlyIncluded(supabase.from('properties').select('id', { count: 'exact', head: true }).eq('community_id', b.community_id), on));
    const totalMin = rows.reduce((s, r) => s + r.minutes, 0);
    res.json({
      broadcast: { id: b.id, title: b.title, started_at: b.started_at, ended_at: b.ended_at },
      roster: roster || 0, attended: rows.length,
      avg_minutes: rows.length ? Math.round(totalMin / rows.length) : 0,
      rows,
    });
  } catch (err) {
    console.error('[chamber] attendance failed:', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---- Moderator: allow / deny / speaking / done -----------------------------
router.patch('/speak/:id', express.json(), async (req, res) => {
  try {
    const { id } = req.params;
    const b = req.body || {};
    const patch = {};
    if (b.status && ['requested', 'allowed', 'speaking', 'done', 'denied', 'withdrawn'].includes(b.status)) {
      patch.status = b.status;
      if (b.status === 'allowed') patch.allowed_at = new Date().toISOString();
      if (b.status === 'done') patch.ended_at = new Date().toISOString();
    }
    if (Number.isFinite(Number(b.allotted_seconds))) patch.allotted_seconds = parseInt(b.allotted_seconds, 10);
    if (Object.keys(patch).length === 0) return res.status(400).json({ error: 'no_fields' });
    const { data, error } = await supabase.from('meeting_speak_requests').update(patch).eq('id', id).select('*').maybeSingle();
    if (error) throw error;
    res.json({ request: data });
  } catch (err) {
    console.error('[chamber] speak update failed:', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---- Homeowner (staff/direct): presence heartbeat --------------------------
router.post('/broadcasts/:id/viewer', express.json(), async (req, res) => {
  try {
    const b = req.body || {};
    res.json(await heartbeat({ broadcast_id: req.params.id, contact_id: b.contact_id, display_name: b.display_name }));
  } catch (err) {
    if (err.code === 'notfound') return res.status(404).json({ error: err.message });
    console.error('[chamber] viewer heartbeat failed:', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

module.exports = { router, getLivePayload, submitSpeak, heartbeat, homeownerVisible, homeownerBroadcast, HOMEOWNER_MODES };
