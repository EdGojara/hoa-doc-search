// ============================================================================
// lib/voice/claire_live_ws.js  (Ed 2026-09-12 — GPT-Live-1 portal PoC)
// ----------------------------------------------------------------------------
// Browser <-> server audio relay for Claire B (GPT-Live-1) on the portal.
//
// The browser is a dumb audio pipe: it captures mic PCM and sends base64 frames
// over THIS WebSocket, and plays back the base64 audio we send it. The server
// holds the LiveClaireSession (which owns the OpenAI Live socket + the
// client-delegation loop into reason.js), so the brain and all secrets stay
// server-side. One provider serves this and the phone; only the transport here
// differs.
//
// ISOLATION: gated behind GPT_LIVE_ENABLED (default OFF) so it can never be
// reached in production until Ed flips it for a test. Production /claire is
// untouched. Scoped to one community via ?community=<id>.
//
// Wire protocol with the browser (JSON text frames):
//   client -> server : { type:'audio', audio:<base64 pcm16@24k> }
//   client -> server : { type:'bye' }
//   server -> client : { type:'ready' }                     session is live
//   server -> client : { type:'audio', delta:<base64 pcm16@24k> }  play this
//   server -> client : { type:'transcript', delta:<text> }  (what she said)
//   server -> client : { type:'error', message:<string> }
// ============================================================================
const { createClient } = require('@supabase/supabase-js');
const { LiveClaireSession } = require('./live_bridge');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const RATE = 24000; // pcm16 both directions; browser AudioContext runs at this rate

function liveEnabled() { return String(process.env.GPT_LIVE_ENABLED || '').toLowerCase() === 'true'; }

// A browser WebSocket cannot set an Authorization header, so the staff page offers its
// Supabase access token as a subprotocol ("bearer.<token>") next to "claire-live".
// Cookies (portal / staff portal session, view-as) ride along on the upgrade as usual.
function bearerFromProtocols(req) {
  const raw = String((req.headers && req.headers['sec-websocket-protocol']) || '');
  const hit = raw.split(',').map((x) => x.trim()).find((x) => x.startsWith('bearer.'));
  return hit ? hit.slice(7) : null;
}
async function wsVisitor(req) {
  try {
    const token = bearerFromProtocols(req);
    const r = token && !(req.headers && req.headers.authorization)
      ? Object.assign(Object.create(Object.getPrototypeOf(req)), req, { headers: { ...req.headers, authorization: 'Bearer ' + token } })
      : req;
    return await require('../claire/scope').resolveVisitor(r);
  } catch (e) {
    console.warn('[claire-live] visitor resolve failed:', e.message);
    return null;
  }
}

async function handleClaireLiveWs(ws, req) {
  // Kill switch: closed unless explicitly enabled for a test.
  if (!liveEnabled()) {
    try { ws.send(JSON.stringify({ type: 'error', message: 'Live voice is switched off. Set GPT_LIVE_ENABLED=true on Render and redeploy, then try again.' })); } catch (_) {}
    try { ws.close(1011, 'gpt_live_disabled'); } catch (_) {}
    return;
  }

  // STAFF ONLY, server-side (Ed 2026-12-01 containment). This socket used to open for
  // anyone on the internet and read any association's governing documents and profile
  // from ?community=<id>. It is a staff PoC: the visitor must resolve as staff through
  // the same door Claire uses (lib/claire/scope), and only then may it name a community.
  const visitor = await wsVisitor(req);
  if (!visitor || visitor.role !== 'staff') {
    try { ws.send(JSON.stringify({ type: 'error', message: 'Claire Live is available to Bedrock staff only. Sign in and try again.' })); } catch (_) {}
    try { ws.close(1008, 'not_authorized'); } catch (_) {}
    return;
  }

  let community = null;
  try {
    const url = new URL(req.url, 'http://localhost');
    const communityId = url.searchParams.get('community');
    if (communityId) {
      const { resolveVisitCommunity } = require('../claire/scope');
      const allowed = resolveVisitCommunity(visitor, communityId);
      if (!allowed) {
        try { ws.send(JSON.stringify({ type: 'error', message: 'That community is outside your access.' })); } catch (_) {}
        try { ws.close(1008, 'community_forbidden'); } catch (_) {}
        return;
      }
      const { data, error } = await supabase.from('communities').select('id, name').eq('id', allowed).maybeSingle();
      if (error) console.warn('[claire-live] community lookup failed:', error.message);
      community = data || null;
    }
  } catch (e) { console.warn('[claire-live] bad request url:', e.message); }

  const send = (obj) => { try { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); } catch (_) {} };

  // Persist the session + transcript so a call can be read back for diagnosis
  // (reuses the claire_sessions / claire_session_turns tables the video visits
  // use; surface must be 'visit' per its CHECK). Never fail the call over a log.
  let dbSessionId = null;
  try {
    const { data, error } = await supabase.from('claire_sessions').insert({
      community_id: community ? community.id : null,
      role: 'staff', surface: 'visit', status: 'active', language: 'en', visitor_email: visitor.email || null,
      avatar_provider: 'none', active_persona: 'claire', seconds_cap: 600,
      visitor_name: 'Claire Live PoC',
    }).select('id').single();
    if (error) console.warn('[claire-live] session log create failed:', error.message);
    else dbSessionId = data.id;
  } catch (e) { console.warn('[claire-live] session log threw:', e.message); }

  let seq = 0;
  const logTurn = (speaker, text) => {
    if (!dbSessionId || !text) return;
    supabase.from('claire_session_turns').insert({ session_id: dbSessionId, seq: ++seq, speaker, text })
      .then(({ error }) => { if (error) console.warn('[claire-live] turn log failed:', error.message); });
  };

  const session = new LiveClaireSession({
    callContext: { community, call_sid: dbSessionId || ('portal-' + Date.now()) },
    onOutputAudio: (delta) => send({ type: 'audio', delta }),
    onOutputTranscript: (delta) => send({ type: 'transcript', delta }),
    onTurn: (role, text) => logTurn(role === 'claire' ? 'claire' : 'visitor', text),
    onEvent: (kind, detail) => logTurn('system', kind + ': ' + JSON.stringify(detail).slice(0, 400)),
    voice: process.env.CLAIRE_LIVE_VOICE || 'marin',
    // GPT-Live-1 takes ONE shared audio.format (applies both directions) plus
    // audio.output.voice. There is no session.audio.input block — sending one
    // is rejected as an unknown parameter. Shape verified from a live
    // session.started echo. For Twilio, override format with audio/pcmu @ 8k.
    audio: {
      output: { voice: process.env.CLAIRE_LIVE_VOICE || 'marin' },
      format: { type: 'audio/pcm', rate: RATE },
    },
  });

  ws.on('message', (data) => {
    let m; try { m = JSON.parse(data.toString()); } catch (_) { return; }
    if (m && m.type === 'audio' && m.audio) session.sendAudio(m.audio);
    else if (m && m.type === 'bye') { try { ws.close(); } catch (_) {} }
  });
  // The socket closing IS the end of the call: close the voice session and its log row now
  // (no sweep has to find it later).
  const endLog = (reason) => {
    if (!dbSessionId) return;
    supabase.from('claire_sessions').update({ status: 'ended', ended_at: new Date().toISOString(), end_reason: reason })
      .eq('id', dbSessionId).eq('status', 'active')
      .then(({ error }) => { if (error) console.warn('[claire-live] session end log failed:', error.message); });
  };
  ws.on('close', () => { session.close(); endLog('socket_closed'); });
  ws.on('error', () => { session.close(); endLog('socket_error'); });

  try {
    await session.start();
    send({ type: 'ready', community: community ? community.name : null });
    console.log(`[claire-live] session live; community=${community?.name || 'none'}`);
  } catch (e) {
    console.error('[claire-live] start failed:', e.message);
    send({ type: 'error', message: 'Could not start Claire Live. ' + (e.message || '') });
    try { ws.close(); } catch (_) {}
  }
}

module.exports = { handleClaireLiveWs, liveEnabled, RATE, wsVisitor, bearerFromProtocols };
