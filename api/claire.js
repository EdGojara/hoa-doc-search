// ============================================================================
// api/claire.js — VIRTUAL CLAIRE  (Ed 2026-08-16)
// ----------------------------------------------------------------------------
// The door to the embodied assistant. Homeowners, board members and staff all
// arrive here; lib/claire/scope.js decides which of them is standing there and
// what they may see. There is ONE Claire behind all three doors — the same
// reasoning core that answers the phone (lib/voice/reason.streamTurn), the same
// unified retrieval, the same persona. Only scope and permission change.
//
// Endpoints:
//   Any signed-in visitor:
//     GET  /me                        who am I, is video available, what may I do
//     POST /session/start             open a visit  → session id + honest-AI opener
//     POST /session/:id/avatar-token  short-lived HeyGen token (key stays server-side)
//     POST /session/:id/turn          one exchange, streamed back sentence by sentence
//     POST /session/:id/heartbeat     meter the avatar minutes + enforce the cap
//     POST /session/:id/handoff       hand to a human
//     POST /session/:id/end           close out, write the cost ledger
//     GET  /explainers                the pre-rendered library (free to replay)
//   Staff only:
//     GET  /avatars                   candidate faces, used once to pick Claire
//     POST /explainers                write + render an explainer
//     GET  /explainers/:id            poll a render
//
// Two things here are load-bearing and easy to mistake for ceremony:
//
//   1. The guardrail runs BEFORE the model, every turn, server-side. A face is
//      read as authority; a prompt instruction is a request, not a control.
//      See lib/claire/guardrails.js + tests/test_claire_guardrails.js.
//   2. Avatar minutes are metered and capped server-side. Streaming bills by
//      the minute, so an open tab left overnight is a bill. The cap is not a
//      UX preference, it is the spend control.
// ============================================================================
const express = require('express');
const { createClient } = require('@supabase/supabase-js');
const { safeErrorMessage } = require('./_safe_error');
const { requireStaff } = require('./_require_admin');
const { resolveVisitor, resolveVisitCommunity, resolveVisitProperty, greetingFirstName, canAccessCommunity } = require('../lib/claire/scope');
const { screen } = require('../lib/claire/guardrails');
const { stripEmDashes } = require('../lib/tone');
const roster = require('../lib/team/roster');
const { routeSpecialist } = require('../lib/email/route_specialist');
const heygen = require('../lib/video/heygen');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const router = express.Router();

router.use(express.json({ limit: '256kb' }));

// A visit may sit idle this long before the server treats it as abandoned. Cuts
// the tail case the cap alone misses: a tab closed without an /end call.
const IDLE_EXPIRE_SECONDS = 180;

// ---- helpers ---------------------------------------------------------------

async function communityById(id) {
  if (!id) return null;
  const { data, error } = await supabase.from('communities').select('id, name').eq('id', id).maybeSingle();
  if (error) { console.warn('[claire] community read failed:', error.message); return null; }
  return data || null;
}

// Load a session AND prove it belongs to the visitor making the request. Never
// trust a session id on its own: it is a bearer token for someone's own
// correspondence with the association.
async function loadOwnedSession(req, res) {
  const visitor = await resolveVisitor(req);
  if (!visitor) { res.status(401).json({ error: 'not_signed_in' }); return null; }
  const { data: s, error } = await supabase
    .from('claire_sessions').select('*').eq('id', req.params.id).maybeSingle();
  if (error) { console.error('[claire] session read failed:', error.message); res.status(500).json({ error: safeErrorMessage(error) }); return null; }
  if (!s) { res.status(404).json({ error: 'session_not_found' }); return null; }

  const mine =
    (visitor.role === 'homeowner' && s.portal_user_id && s.portal_user_id === visitor.portalUserId) ||
    (visitor.role === 'board' && s.board_email && visitor.email
      && s.board_email.toLowerCase() === visitor.email.toLowerCase()) ||
    (visitor.role === 'staff' && s.visitor_email && visitor.email
      && s.visitor_email.toLowerCase() === visitor.email.toLowerCase());
  if (!mine) { res.status(403).json({ error: 'not_your_session' }); return null; }
  // Idle past the limit: expired now, on this request (no background sweep). Every route that
  // spends voice or model time refuses a session that is not active.
  if (s.status === 'active' && Date.parse(s.updated_at) < Date.now() - IDLE_EXPIRE_SECONDS * 1000) {
    const { error: xErr } = await supabase.from('claire_sessions')
      .update({ status: 'expired', ended_at: new Date().toISOString(), end_reason: 'idle_timeout' })
      .eq('id', s.id).eq('status', 'active');
    if (xErr) console.warn('[claire] idle expiry failed:', xErr.message);
    s.status = 'expired';
  }
  return { visitor, session: s };
}

// ---- a handoff must reach a person (Ed 2026-11-21; direct to the hub 2026-12-04) ----
// A request for a person is written straight into the Communications hub as Claire's
// work item, with the conversation, and Amanda's oversight tracks it
// (lib/comms/portal_intake.recordChatHandoff). It used to be only a Resend email to
// info@, which ingest files as dismissed when the sender is a no-reply address, so a
// handoff could be lost while Claire told the visitor the team had it. The email is
// now only the fallback when the hub cannot be written, and that failure is logged.
// Staff test sessions skip. Demo sessions are recorded (the hub item names the demo
// community) so the full path can be tested; the email fallback never runs for demo.
async function notifyHandoff(session, reason) {
  try {
    if (!session || session.role === 'staff') return { skipped: true };
    const { data: c, error: cErr } = await supabase.from('communities').select('name, is_demo').eq('id', session.community_id).maybeSingle();
    if (cErr) console.warn('[claire] handoff community read failed:', cErr.message);
    const { data: turns, error: tErr } = await supabase.from('claire_session_turns')
      .select('seq, speaker, text').eq('session_id', session.id).order('seq', { ascending: false }).limit(16);
    if (tErr) console.warn('[claire] handoff transcript read failed:', tErr.message);
    const transcript = (turns || []).slice().reverse();
    try {
      const r = await require('../lib/comms/portal_intake').recordChatHandoff(supabase, {
        sessionId: session.id, reason,
        visitor: { name: session.visitor_name || null, email: session.visitor_email || session.board_email || null },
        communityId: session.community_id || null, propertyId: session.property_id || null,
        contactId: (session.metrics && session.metrics.contact_id) || null, transcript,
      });
      return { ok: true, hub: r };
    } catch (e) {
      console.error(`[claire] HANDOFF HUB RECORD FAILED for session ${session.id}, emailing info@ instead:`, e.message);
    }
    if (!c || c.is_demo) return { ok: false, error: 'hub_record_failed' };
    let address = '';
    if (session.property_id) {
      const { data: p } = await supabase.from('properties').select('street_address').eq('id', session.property_id).maybeSingle();
      address = (p && p.street_address) || '';
    }
    const esc = (x) => String(x == null ? '' : x).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
    const convo = transcript.filter((t) => t.text).map((t) => `<p><b>${esc(t.speaker)}:</b> ${esc(t.text)}</p>`).join('');
    const who = session.visitor_name || session.visitor_email || session.board_email || 'A visitor';
    const { sendEmail } = require('../lib/notifications/email');
    const send = await sendEmail({
      to: process.env.CLAIRE_HANDOFF_TO || process.env.PORTAL_MESSAGES_TO || 'info@bedrocktx.com',
      replyTo: session.visitor_email || session.board_email || undefined,
      subject: `[Claire handoff] ${c.name}${address ? ', ' + address : ''}: ${who}`.slice(0, 250),
      html: `<p><b>${esc(who)}</b> (${esc(session.visitor_email || session.board_email || 'no email')}) asked Claire for a person.</p>
        <p><b>Community:</b> ${esc(c.name)}${address ? `<br><b>Property:</b> ${esc(address)}` : ''}<br><b>Reason:</b> ${esc(reason)}</p>
        <div style="border-left:3px solid #D4AF37; padding:6px 12px; margin:12px 0;">${convo || '<p>(no transcript)</p>'}</div>
        <p style="color:#666; font-size:12px;">Claire told them the team has the conversation. Reply to this email to answer them. Session ${esc(session.id)}.</p>`,
      tags: [{ name: 'module', value: 'claire_handoff' }],
    });
    if (!(send && send.ok)) console.error(`[claire] HANDOFF EMAIL NOT SENT for session ${session.id}:`, send && send.error);
    return send;
  } catch (e) {
    console.error(`[claire] handoff notification failed for session ${session && session.id}:`, e.message);
    return { ok: false, error: e.message };
  }
}

async function nextSeq(sessionId) {
  const { count, error } = await supabase
    .from('claire_session_turns').select('id', { count: 'exact', head: true }).eq('session_id', sessionId);
  if (error) { console.warn('[claire] seq count failed:', error.message); return Date.now() % 100000; }
  return (count || 0) + 1;
}

async function logTurn(sessionId, speaker, text, extra = {}) {
  // `persona` records WHO said it. On a surface where several named teammates
  // speak for the association, a transcript with one undifferentiated voice
  // cannot answer "which of your people told my client that."
  const row = { session_id: sessionId, seq: await nextSeq(sessionId), speaker, text: text || null, ...extra };
  const { error } = await supabase.from('claire_session_turns').insert(row);
  // A transcript that silently fails to write is worse than none: it looks
  // complete. Log loudly, but never fail the visitor's turn over it.
  if (error) console.error('[claire] TRANSCRIPT WRITE FAILED', sessionId, speaker, error.message);
}

function centsFor(seconds) {
  return Math.round((Math.max(0, seconds) / 60) * heygen.streamingCentsPerMinute());
}

// The `explainers` bucket is PUBLIC READ and is the only public bucket in this
// project. Every other one (documents, violation-letters, evidence-archive,
// sent-letters-archive, finalized-docs-archive, homeowner-interactions) holds
// governing documents, owner-vault statements, evidence photos or sealed
// correspondence and must stay private. Explainers are the one asset class whose
// job is to be watched by people who are not logged in, so they get their own
// bucket rather than a public policy cut into a private one.
// The signed-in homeowner's principal + Claire's account tools, or null (staff, board-only, no lot).
const OWNER_LIKE_PORTAL_ROLES = new Set(['homeowner', 'board_member', 'staff', 'admin', 'manager']);
const CLAIRE_LOOKUPS = ['my_account', 'homeowner_transactions', 'community_calendar'];
// The lot must be one of the visitor's OWN authorized lots (scope.properties, from the
// signed portal session) AND sit in the visit's community. The principal covers that one
// lot and that one community, whichever teammate (Claire, Isabella, Mei, Priya, or a
// specialist handed the visit) is speaking: it is built from the session, never from the
// persona or anything the model or the browser says.
function ownVisitLot(visitor, session) {
  if (!visitor || !visitor.portalUserId || !session || !session.property_id || !session.community_id) return null;
  const lots = Array.isArray(visitor.properties) && visitor.properties.length
    ? visitor.properties
    : (visitor.propertyId ? [{ id: visitor.propertyId, community_id: session.community_id }] : []);
  const lot = lots.find((l) => l.id === session.property_id) || null;
  return lot && lot.community_id === session.community_id ? lot : null;
}
async function homeownerAccess(visitor, session) {
  if (!ownVisitLot(visitor, session)) return null;
  try {
    const Lookups = require('../lib/lookups');
    const Principal = require('../lib/lookups/principal');
    const access = await require('../lib/portal/financial_access').financialAccessFor(supabase, session.community_id);
    const financials = !!access.balance && OWNER_LIKE_PORTAL_ROLES.has(String(visitor.portalRole || ''));
    const principal = Principal.homeownerPrincipal({ portalUserId: visitor.portalUserId, communityId: session.community_id, propertyIds: [session.property_id], financials });
    const tools = Lookups.toolsFor(principal).filter((t) => CLAIRE_LOOKUPS.includes(t.name));
    const handlers = Object.fromEntries(tools.map((t) => [t.name, (input) => Lookups.runLookup(t.name, principal, input || {})]));
    const CC = require('../lib/claire/caller_context');
    const ctx = await CC.loadCallerContext(session.property_id, { includeBalance: financials });
    const block = CC.callerContextPrompt(ctx);
    let tilesLine = '';
    try { const t = await require('../lib/portal/live_tiles').liveTiles(supabase, session.community_id); tilesLine = t.length ? '\nPortal tiles live for this community (name only these, exactly as written): ' + t.map((x) => x.title).join(', ') + '.' : ''; } catch (e) { console.warn('[claire] live tiles unavailable:', e.message); }
    const balanceLine = financials ? '' : '\nTheir balance is NOT available in this portal yet (the association has not turned homeowner balances on, or this sign-in is not the owner). Never point them to a tile or screen for it; offer to have the team confirm the amount.';
    return { principal, tools, handlers, contextBlock: ((block || '') + balanceLine + tilesLine).trim() };
  } catch (e) {
    console.warn('[claire] homeowner access unavailable:', e.message);
    return null;
  }
}

const EXPLAINER_BUCKET = 'explainers';

/**
 * Copy a finished render out of the provider's expiring URL into our storage.
 * Returns { ok, public_url, path, bytes } or { ok:false, error }. Never throws:
 * a failed copy must leave the row retryable rather than crash the poll.
 */
async function storeExplainer(row, st) {
  try {
    const r = await fetch(st.video_url);
    if (!r.ok) return { ok: false, error: `provider fetch ${r.status}` };
    const buf = Buffer.from(await r.arrayBuffer());
    if (!buf.length) return { ok: false, error: 'provider returned an empty file' };

    const safeTopic = String(row.topic || 'explainer').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 40);
    const path = `${safeTopic}/${row.language}/${row.id}.mp4`;
    const { error } = await supabase.storage.from(EXPLAINER_BUCKET)
      .upload(path, buf, { contentType: 'video/mp4', upsert: true });
    if (error) return { ok: false, error: error.message };

    const { data } = supabase.storage.from(EXPLAINER_BUCKET).getPublicUrl(path);
    if (!data || !data.publicUrl) return { ok: false, error: 'no public url returned' };
    return { ok: true, public_url: data.publicUrl, path, bytes: buf.length };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// A teammate is available on video only if they have a live door AND a face
// that is actually configured. Without the second half a hand-off would swap to
// a blank screen, which is worse than staying with Claire.
function canAppear(persona) {
  const m = roster.get(persona);
  return !!(m && m.visit && heygen.avatarIdFor(persona));
}

// Public shape for a teammate — never leak the internal env key names.
// `portrait` is the still image the visit shows. Live streaming avatars are
// deliberately NOT used here: a real-time face trades realism for latency and a
// slightly-wrong talking mouth reads as fake, whereas a still portrait with a
// real voice never can, because it is not pretending to move. Same restraint
// that settled Claire's eyes. (Ed 2026-08-16.)
function portraitUrl(persona) {
  const { data } = supabase.storage.from(EXPLAINER_BUCKET).getPublicUrl(`faces/${persona}.webp`);
  return (data && data.publicUrl) || null;
}

function publicPersona(persona) {
  const m = roster.get(persona);
  if (!m) return null;
  return {
    persona: m.persona, name: m.name, title: m.title, emoji: m.emoji,
    tier: m.tier, domain: m.domain, portrait: portraitUrl(m.persona),
  };
}

// ---- who is at the door ----------------------------------------------------
router.get('/me', async (req, res) => {
  try {
    const visitor = await resolveVisitor(req);
    if (!visitor) return res.status(401).json({ error: 'not_signed_in' });
    let communities = [];
    if (visitor.communityIds === 'all') {
      const { data } = await supabase.from('communities').select('id, name').order('name');
      communities = data || [];
    } else if (visitor.communityIds.length) {
      const { data } = await supabase.from('communities').select('id, name').in('id', visitor.communityIds).order('name');
      communities = data || [];
    }
    // Scoped entry: the homeowner portal's Ask Claire tile opens
    // /claire?community=<id>. When a community is named AND the visitor may
    // access it, lock the lobby to just that one — SERVER-side, so a
    // portfolio-scoped viewer (staff, or a manager previewing one community's
    // portal) is never shown, and can never pick, another community. This is the
    // real gate, not the client-side trim in claire.html (Ed 2026-09-18: the
    // portal's Ask Claire still listed every community). A named community the
    // visitor may NOT access is ignored, never leaked.
    const pinnedCommunity = String((req.query && req.query.community) || '').trim();
    if (pinnedCommunity && canAccessCommunity(visitor, pinnedCommunity)) {
      communities = communities.filter((c) => String(c.id) === String(pinnedCommunity));
    }
    // HOMEOWNERS NEVER PICK A COMMUNITY (Ed 2026-12-01). Claire already knows their home
    // from the signed portal session: their authorized lots, each with its association.
    // The lobby shows that home; a homeowner with more than one lot picks among exactly
    // those lots. communities is just the chosen lot's association, so no list of
    // associations can ever reach a homeowner's page.
    let home = null; let properties = [];
    if (visitor.role === 'homeowner') {
      properties = (visitor.properties || []).map((l) => ({ id: l.id, address: l.address, community_id: l.community_id, community_name: l.community_name }))
        .sort((a, b) => String(a.address || '').localeCompare(String(b.address || '')));
      home = resolveVisitProperty(visitor, { communityId: pinnedCommunity || null }) || resolveVisitProperty(visitor, {});
      communities = home ? [{ id: home.community_id, name: home.community_name }] : [];
    }
    res.json({
      visitor: {
        role: visitor.role,
        name: visitor.name,
        first_name: greetingFirstName(visitor),
        email: visitor.email,
        seconds_cap: visitor.secondsCap,
      },
      communities,
      home: home ? { property_id: home.id, address: home.address, community_id: home.community_id, community_name: home.community_name } : null,
      properties,
      // The page degrades honestly rather than showing a dead "start video"
      // button: no key or the switch off means voice-and-text Claire.
      video: { available: heygen.streamingEnabled(), avatar_configured: !!heygen.avatarIdFor('claire') },
      // The team a visitor could meet in a visit. owner_only teammates are
      // excluded outright rather than gated on "is staff" — Tessa is Ed's
      // private EA, and "any active staffer" is not Ed.
      team: roster.communityVisitPersonas()
        .map((m) => ({ ...publicPersona(m.persona), on_camera: canAppear(m.persona) })),
    });
  } catch (err) {
    console.error('[claire] /me failed:', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---- open a visit ----------------------------------------------------------
router.post('/session/start', async (req, res) => {
  try {
    const visitor = await resolveVisitor(req);
    if (!visitor) return res.status(401).json({ error: 'not_signed_in' });
    // A new visit is the moment to close out abandoned ones (tab closed without /end), so their
    // minutes land in the cost ledger: on activity, never on a timer.
    expireIdleSessions().catch((e) => console.warn('[claire] idle close-out failed:', e.message));

    // A homeowner's visit is about one of THEIR lots; the community is that lot's
    // association. A forged property_id or community_id is refused, never swapped.
    let visitLot = null;
    if (visitor.role === 'homeowner') {
      visitLot = resolveVisitProperty(visitor, { propertyId: (req.body || {}).property_id, communityId: (req.body || {}).community_id });
      if (!visitLot) {
        const named = String((req.body || {}).property_id || '').trim();
        return res.status(403).json({ error: named ? 'property_forbidden' : 'community_forbidden', detail: 'Claire can only open a visit about your own home.' });
      }
    }
    const communityId = visitLot ? visitLot.community_id : resolveVisitCommunity(visitor, (req.body || {}).community_id);
    if (!communityId) {
      return res.status(403).json({
        error: 'community_required',
        detail: 'Pick which community this visit is about.',
        choices: visitor.communityIds === 'all' ? 'all' : visitor.communityIds,
      });
    }
    const community = await communityById(communityId);
    if (!community) return res.status(404).json({ error: 'community_not_found' });

    const reqLang = String((req.body || {}).language || '').toLowerCase();
    const language = ['es', 'zh', 'hi'].includes(reqLang) ? reqLang : 'en';
    const LANG_PERSONA = { es: 'isabella', zh: 'mei', hi: 'priya' };
    const surface = ['visit', 'chamber', 'kiosk'].includes((req.body || {}).surface) ? (req.body || {}).surface : 'visit';

    // Who opens the door. Spanish starts with Isabella; otherwise Claire is the
    // front office. A visitor may also ask for a specific teammate by name, but
    // only one who actually has a door.
    const asked = String((req.body || {}).persona || '').trim();
    const askedFor = asked ? roster.get(asked) : null;
    const startPersona = (askedFor && askedFor.visit && roster.isCommunityFacing(askedFor))
      ? asked
      : (LANG_PERSONA[language] || 'claire');

    const row = {
      community_id: communityId,
      role: visitor.role,
      portal_user_id: visitor.portalUserId || null,
      board_email: visitor.role === 'board' ? visitor.email : null,
      visitor_name: visitor.name || null,
      visitor_email: visitor.email || null,
      // The lot this visit is about: the homeowner's chosen lot; for a board member, their
      // own lot only when it is in the community of this visit; staff none.
      property_id: visitLot ? visitLot.id : ((resolveVisitProperty(visitor, { communityId }) || {}).id || null),
      surface,
      broadcast_id: (req.body || {}).broadcast_id || null,
      language,
      status: 'active',
      avatar_provider: heygen.streamingEnabled() ? 'heygen' : 'none',
      avatar_id: heygen.avatarIdFor(startPersona),
      active_persona: startPersona,
      seconds_cap: visitor.secondsCap,
      // Whose conversation this is: the portal user's contact record (claire_sessions has no
      // contact column; metrics is the session's own jsonb).
      metrics: visitor.contactId && visitor.role !== 'staff' ? { contact_id: visitor.contactId } : undefined,
    };
    if (row.metrics === undefined) delete row.metrics;
    const { data: s, error } = await supabase.from('claire_sessions').insert(row).select('*').single();
    if (error) throw error;

    // Greet by first name (shared salutation rule: a person's name, never an email or
    // entity) and name their association, so they never have to identify either.
    const firstName = greetingFirstName(visitor);
    const opener = roster.opener(startPersona, community.name, firstName);
    await logTurn(s.id, 'claire', opener, { persona: startPersona });

    res.json({
      session: {
        id: s.id, role: s.role, language: s.language, surface: s.surface,
        seconds_cap: s.seconds_cap, community: { id: community.id, name: community.name },
        property: visitLot ? { id: visitLot.id, address: visitLot.address } : null,
        persona: publicPersona(startPersona),
      },
      opener,
      video: { available: heygen.streamingEnabled(), on_camera: canAppear(startPersona) },
    });
  } catch (err) {
    console.error('[claire] session start failed:', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---- the avatar token ------------------------------------------------------
// The browser opens the WebRTC session with this. HEYGEN_API_KEY never ships to
// a page: a key on a public surface is an unmetered bill anyone can run up.
router.post('/session/:id/avatar-token', async (req, res) => {
  try {
    const ctx = await loadOwnedSession(req, res);
    if (!ctx) return;
    if (ctx.session.status !== 'active') return res.status(409).json({ error: 'session_not_active' });
    if (!heygen.streamingEnabled()) return res.status(503).json({ error: 'video_unavailable', detail: 'The team is available by voice and text right now.' });

    // The SERVER decides whose face this token opens. If the browser named the
    // persona, a visitor could mint a metered session as anyone on the roster.
    const who = ctx.session.active_persona || 'claire';
    const avatar_id = heygen.avatarIdFor(who);
    if (!avatar_id) {
      const m = roster.get(who);
      return res.status(503).json({ error: 'avatar_not_configured', detail: `No face has been selected for ${m ? m.name : who} yet.` });
    }

    const token = await heygen.createStreamingToken();
    res.json({
      token, avatar_id, voice_id: heygen.voiceIdFor(who),
      persona: publicPersona(who), seconds_cap: ctx.session.seconds_cap,
    });
  } catch (err) {
    console.error('[claire] avatar token failed:', err.message);
    res.status(502).json({ error: safeErrorMessage(err) });
  }
});

// ---- one exchange ----------------------------------------------------------
// Streams back sentence by sentence (SSE) so the avatar starts speaking on the
// first clause instead of after the whole answer. Same reason the phone bridge
// speaks per sentence: waiting for a complete paragraph reads as a hang.
router.post('/session/:id/turn', async (req, res) => {
  const ctx = await loadOwnedSession(req, res);
  if (!ctx) return;
  const { visitor, session } = ctx;
  const text = String((req.body || {}).text || '').trim();
  if (!text) return res.status(400).json({ error: 'text_required' });
  if (session.status !== 'active') return res.status(409).json({ error: 'session_not_active' });

  let who = session.active_persona || 'claire';
  await logTurn(session.id, 'visitor', text, { persona: who });

  // THE GATE — before the model, every turn, no exceptions. It does not matter
  // which teammate is on screen: a specialist knows the rule, they still do not
  // get to decide it.
  const verdict = screen(text, session.role);
  if (!verdict.allow) {
    await logTurn(session.id, 'claire', verdict.reply, { blocked_reason: verdict.reason, persona: who });
    await supabase.from('claire_sessions')
      .update({ handoff_requested: true, handoff_reason: verdict.reason })
      .eq('id', session.id);
    if (!session.handoff_requested) await notifyHandoff(session, verdict.reason);   // once per session
    return res.json({ blocked: true, reason: verdict.reason, sentences: [verdict.reply], reply: verdict.reply });
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  const send = (event, data) => { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };

  // ---- who should take this ------------------------------------------------
  // The same deterministic router the email board uses to name a specialist,
  // reused here rather than a second one written for video. If it names a
  // teammate who is not already on screen and who actually has a face
  // configured, we say so out loud and swap. A face that changes mid
  // conversation with no explanation has tricked the visitor, not helped them.
  let handoff = null;
  try {
    const suggested = routeSpecialist({ subject: '', bodyText: text });
    const target = suggested ? roster.get(suggested.persona) : null;
    if (target && roster.isCommunityFacing(target) && suggested.persona !== who && canAppear(suggested.persona)) {
      handoff = {
        from: who, to: suggested.persona,
        line: roster.handoffLine(who, suggested.persona, suggested.reason),
        persona: publicPersona(suggested.persona),
      };
    }
  } catch (e) {
    // A router failure must never cost the visitor their answer; they just stay
    // with whoever they were already talking to.
    console.warn('[claire] specialist routing failed:', e.message);
  }

  let full = '';
  try {
    const community = await communityById(session.community_id);
    // The signed-in visitor's own property address, so Claire can answer their
    // account questions for THEIR property without asking them to state an
    // address (they are logged in). reason.js reads flat caller fields
    // (full_name / property_address / verified), so build that shape.
    let property_address = null;
    if (session.property_id) {
      const { data: p } = await supabase.from('properties').select('street_address').eq('id', session.property_id).maybeSingle();
      property_address = (p && p.street_address) || null;
    }
    // THE HOMEOWNER'S OWN ACCOUNT (Ed 2026-11-27): the shared lookups (lib/lookups) under a
    // HOMEOWNER principal derived only from the signed portal session: their own lot, their
    // community, balances only where the association shows them AND the sign-in is owner-class
    // (renters never). The model cannot widen it: handlers use this principal, not its input.
    const account = await homeownerAccess(visitor, session);
    const caller = {
      first_name: greetingFirstName(visitor),
      account_context: account ? account.contextBlock : '',
      full_name: visitor.name || null,
      property_address,
      // Portal/board sign-in is a strong, unspoofable identity (unlike phone
      // caller ID), and the property is provably theirs — so Claire answers their
      // own account questions straight from the login, no address re-ask.
      verified: !!ownVisitLot(visitor, session) && (visitor.role === 'homeowner' || visitor.role === 'board'),
      property: session.property_id ? { id: session.property_id, community_id: session.community_id } : null,
      community,
    };

    // History from the transcript so a reconnect mid-visit doesn't amnesia the
    // conversation. Server-side state, not the browser's — the client is a
    // cache, never the source of truth.
    const { data: prior } = await supabase.from('claire_session_turns')
      .select('speaker, text').eq('session_id', session.id).order('seq').limit(40);
    const history = (prior || [])
      .filter((t) => t.text && t.speaker !== 'system' && t.text !== text)
      .map((t) => ({ role: t.speaker === 'visitor' ? 'user' : 'assistant', content: t.text }));

    // The hand-off happens BEFORE the answer, so the specialist is the one who
    // answers rather than Claire answering and then introducing someone.
    if (handoff) {
      await supabase.from('claire_sessions')
        .update({ active_persona: handoff.to, avatar_id: heygen.avatarIdFor(handoff.to) })
        .eq('id', session.id);
      await logTurn(session.id, 'system', handoff.line, { persona: handoff.from });
      who = handoff.to;
      send('handoff', handoff);
    }

    const { streamTurn } = require('../lib/voice/reason');
    const { packFor } = require('../lib/team/persona_pack');
    const personaPack = packFor(who) || undefined;

    // Portal answer model is configurable for the speed/quality A/B (Ed
    // 2026-09-10). Unset -> the voice.doc route in lib/ai/routing.config.json, so behavior
    // is unchanged until CLAIRE_PORTAL_MODEL is set on Render. Measured: with
    // the profile prompt, Haiku 4.5 answers a fast-lane fact in ~0.6s to first
    // word vs ~2.6s for Sonnet — the grounding (retrieval/profile) is identical,
    // so quality rides on the context, not the model.
    const portalModel = process.env.CLAIRE_PORTAL_MODEL || undefined;

    for await (const chunk of streamTurn({ utterance: text, history, community, caller, personaPack, model: portalModel, channel: 'portal', ...(account ? { tools: account.tools, toolHandlers: account.handlers } : {}) })) {
      if (typeof chunk !== 'string') continue;  // control objects (passthrough tools) don't apply on video
      // No em dashes in what a resident reads on screen: Ed's rule covers
      // conversations, not just email, and the model still slips them in. Scrub
      // deterministically at the display boundary, same backstop as buildPersonaEmail.
      const clean = stripEmDashes(chunk);
      full += (full ? ' ' : '') + clean;
      send('sentence', { text: clean });
    }
    if (!full) {
      full = 'Sorry, I lost that one. Could you say it again?';
      send('sentence', { text: full });
    }
    await logTurn(session.id, 'claire', full, { persona: who });
    send('done', { reply: full, persona: publicPersona(who) });
    res.end();
  } catch (err) {
    console.error('[claire] turn failed:', err.stack || err.message);
    const fallback = 'Sorry, I am having trouble on my end right now. Want me to get someone from the team to follow up?';
    await logTurn(session.id, 'claire', fallback, { blocked_reason: 'turn_error', persona: who });
    send('sentence', { text: fallback });
    send('done', { reply: fallback, error: true });
    res.end();
  }
});

// ---- her voice -------------------------------------------------------------
// One sentence of speech, as mp3, in the SAME ElevenLabs voice that answers the
// phone. That consistency is the point: a homeowner who calls and then opens a
// visit should meet one person, not two. The browser requests a clip per
// sentence as they stream in, so she starts talking on the first clause rather
// than after the whole answer — the same pacing trick the phone bridge uses.
router.post('/session/:id/speak', async (req, res) => {
  try {
    const ctx = await loadOwnedSession(req, res);
    if (!ctx) return;
    if (ctx.session.status !== 'active') return res.status(409).json({ error: 'session_not_active' });
    const text = String((req.body || {}).text || '').trim();
    if (!text) return res.status(400).json({ error: 'text_required' });
    if (text.length > 800) return res.status(400).json({ error: 'text_too_long' });

    const { speakOnce } = require('../lib/voice/speak');
    const { PERSONA } = require('../lib/voice/persona');
    // Each teammate speaks in their OWN assigned ElevenLabs voice (picked by ear
    // in /admin/voices → persona_tts_voices, or a ${FACE}_TTS_VOICE_ID env).
    // Fallbacks: the legacy Spanish env, then Claire's default persona voice.
    const who = ctx.session.active_persona || 'claire';
    const voiceId = roster.ttsVoiceIdFor(who)
      || (ctx.session.language === 'es' ? process.env.ISABELLA_TTS_VOICE_ID : null)
      || PERSONA.tts.voice_id;

    const audio = await speakOnce(text, { voiceId, outputFormat: 'mp3_44100_128' });
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Cache-Control', 'no-store');
    res.send(audio);
  } catch (err) {
    // Voice is an enhancement, never a dependency. A TTS outage must leave the
    // visit fully usable in text rather than breaking the turn, so this returns
    // a clean 503 the page is built to ignore.
    const missing = err && err.code === 'ELEVENLABS_NOT_CONFIGURED';
    if (!missing) console.error('[claire] speak failed:', err.message);
    res.status(503).json({ error: missing ? 'voice_not_configured' : safeErrorMessage(err) });
  }
});

// ---- the meter -------------------------------------------------------------
// The browser reports elapsed avatar seconds; the SERVER decides whether the
// visit continues. A client-side timer is a suggestion, and the thing being
// limited is money.
router.post('/session/:id/heartbeat', async (req, res) => {
  try {
    const ctx = await loadOwnedSession(req, res);
    if (!ctx) return;
    const { session } = ctx;
    if (session.status !== 'active') return res.json({ active: false, status: session.status, seconds_remaining: 0 });

    const reported = Math.max(0, Math.round(Number((req.body || {}).avatar_seconds) || 0));
    // Never let a client walk the meter backwards.
    const seconds = Math.max(session.avatar_seconds || 0, reported);
    const remaining = Math.max(0, session.seconds_cap - seconds);

    if (remaining <= 0) {
      await supabase.from('claire_sessions').update({
        status: 'ended', ended_at: new Date().toISOString(),
        avatar_seconds: seconds, est_cost_cents: centsFor(seconds), end_reason: 'time_cap',
      }).eq('id', session.id);
      await logTurn(session.id, 'system', `Visit ended at the ${Math.round(session.seconds_cap / 60)} minute cap.`);
      return res.json({ active: false, status: 'ended', seconds_remaining: 0, reason: 'time_cap' });
    }

    await supabase.from('claire_sessions')
      .update({ avatar_seconds: seconds, est_cost_cents: centsFor(seconds) }).eq('id', session.id);
    res.json({ active: true, seconds_remaining: remaining, seconds_used: seconds });
  } catch (err) {
    console.error('[claire] heartbeat failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---- hand to a human -------------------------------------------------------
router.post('/session/:id/handoff', async (req, res) => {
  try {
    const ctx = await loadOwnedSession(req, res);
    if (!ctx) return;
    if (ctx.session.status !== 'active') return res.status(409).json({ error: 'session_not_active' });
    const reason = String((req.body || {}).reason || 'visitor_requested').slice(0, 200);
    await supabase.from('claire_sessions')
      .update({ handoff_requested: true, handoff_reason: reason, status: 'handoff' }).eq('id', ctx.session.id);
    await logTurn(ctx.session.id, 'system', `Handoff requested: ${reason}`);
    await notifyHandoff(ctx.session, reason);
    res.json({ ok: true, message: 'I have passed this to the team with everything we covered, so you will not have to repeat it.' });
  } catch (err) {
    console.error('[claire] handoff failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---- close out -------------------------------------------------------------
router.post('/session/:id/end', async (req, res) => {
  try {
    const ctx = await loadOwnedSession(req, res);
    if (!ctx) return;
    const { session } = ctx;
    const reported = Math.max(0, Math.round(Number((req.body || {}).avatar_seconds) || 0));
    const seconds = Math.max(session.avatar_seconds || 0, reported);
    const status = session.status === 'handoff' ? 'handoff' : 'ended';
    const { error } = await supabase.from('claire_sessions').update({
      status, ended_at: new Date().toISOString(), avatar_seconds: seconds,
      est_cost_cents: centsFor(seconds),
      end_reason: String((req.body || {}).reason || 'visitor_ended').slice(0, 100),
    }).eq('id', session.id);
    if (error) throw error;
    res.json({ ok: true, avatar_seconds: seconds, est_cost_cents: centsFor(seconds) });
  } catch (err) {
    console.error('[claire] end failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---- the pre-rendered library ----------------------------------------------
// Free to replay. Anything identical for every viewer lives here and never runs
// as a live session.
router.get('/explainers', async (req, res) => {
  try {
    const visitor = await resolveVisitor(req);
    if (!visitor) return res.status(401).json({ error: 'not_signed_in' });
    let q = supabase.from('claire_explainers')
      .select('id, topic, language, title, video_url, duration_seconds, community_id')
      .eq('status', 'ready').order('topic');
    if (req.query.topic) q = q.eq('topic', String(req.query.topic));
    if (req.query.language) q = q.eq('language', String(req.query.language) === 'es' ? 'es' : 'en');
    const { data, error } = await q;
    if (error) throw error;
    // Portfolio-wide explainers (community_id NULL) plus any scoped to a
    // community this visitor may actually see.
    const rows = (data || []).filter((e) => !e.community_id
      || visitor.communityIds === 'all'
      || (Array.isArray(visitor.communityIds) && visitor.communityIds.includes(e.community_id)));
    res.json({ explainers: rows });
  } catch (err) {
    console.error('[claire] explainers list failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---- the public library ----------------------------------------------------
// NO AUTH, deliberately. This is the surface a homeowner opens from a link in a
// newsletter, a distribution partner embeds, and Ed sends to a prospect. Sign-in
// would defeat the entire point.
//
// The safety line is what it returns, not who asks: ONLY explainers that are
// `ready` AND portfolio-wide (community_id IS NULL). A community-scoped video
// could name a community, a board or a dispute, so it never leaves the
// authenticated surface. The filter is in the query, not in a caller's
// parameter, so no request can widen it.
router.get('/public/explainers', async (req, res) => {
  try {
    // Public library temporarily taken down (Ed 2026-09-13: "they expose too much
    // of us right now"). Videos stay STORED and the authenticated /explainers
    // surface is unaffected; only this no-login /learn feed is gated. Flip back on
    // by setting LEARN_LIBRARY_PUBLIC=true.
    if (String(process.env.LEARN_LIBRARY_PUBLIC || 'false').toLowerCase() !== 'true') {
      return res.json({ explainers: [] });
    }
    let q = supabase.from('claire_explainers')
      .select('id, topic, language, title, video_url, duration_seconds')
      .eq('status', 'ready')
      .is('community_id', null)
      .not('video_url', 'is', null)
      .order('topic');
    // NOTE: display order is applied after the fetch (see FEATURED below), not
    // here, because a plain .order('topic') puts "acc" ahead of everything
    // alphabetically and buries the one video that explains what any of this is.
    if (req.query.language) q = q.eq('language', String(req.query.language) === 'es' ? 'es' : 'en');
    const { data, error } = await q;
    if (error) throw error;
    // "What is Bedrock AI?" leads. (Ed 2026-08-18.) Someone landing on /learn
    // cold needs the explanation of what this company is before a walkthrough of
    // one process inside it; alphabetical order gave them the ACC video first.
    // Ordering lives here rather than in a display column so a new explainer
    // cannot silently outrank it by being named "aardvark".
    // Order: what the company IS, then who it is for. Anything not listed
    // falls back to alphabetical. (Ed 2026-08-18.)
    const FEATURED = ['bedrock_ai', 'for_boards'];
    const rows = (data || []).slice().sort((a, b) => {
      const ai = FEATURED.indexOf(a.topic), bi = FEATURED.indexOf(b.topic);
      if (ai !== bi) return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
      return String(a.topic).localeCompare(String(b.topic));
    });
    res.json({ explainers: rows });
  } catch (err) {
    console.error('[claire] public explainers failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---- staff: pick the face --------------------------------------------------
router.get('/avatars', async (req, res) => {
  try {
    if (!await requireStaff(req, res)) return;
    if (!heygen.heygenEnabled()) return res.status(503).json({ error: 'heygen_not_configured' });

    // What the plan actually supports. Pre-rendered video and live streaming
    // are separate HeyGen products with separate gating, so a key that renders
    // explainers fine may 403 on streaming. Probe rather than assume, and
    // surface BOTH catalogues so a face can be picked either way.
    const caps = await heygen.capabilities();
    const [videoAvatars, streamAvatars] = await Promise.all([
      caps.video ? heygen.listVideoAvatars().catch(() => []) : Promise.resolve([]),
      caps.streaming ? heygen.listStreamingAvatars().catch(() => []) : Promise.resolve([]),
    ]);

    // Every teammate with a door, and whether their face is picked yet. This is
    // the screen where the roster gets its cast, so it has to show the gaps as
    // plainly as the fills.
    const assigned = roster.visitPersonas().map((m) => ({
      ...publicPersona(m.persona),
      env_key: `${m.face}_AVATAR_ID`,
      voice_env_key: `${m.face}_VOICE_ID`,
      avatar_id: heygen.avatarIdFor(m.persona) || null,
      voice_id: heygen.voiceIdFor(m.persona) || null,
      on_camera: canAppear(m.persona),
    }));
    res.json({
      capabilities: caps,
      avatars: streamAvatars.length ? streamAvatars : videoAvatars,
      video_avatars: videoAvatars,
      streaming_avatars: streamAvatars,
      team: assigned,
    });
  } catch (err) {
    console.error('[claire] avatar list failed:', err.message);
    res.status(502).json({ error: safeErrorMessage(err) });
  }
});

// ---- staff: write + render an explainer ------------------------------------
router.post('/explainers', async (req, res) => {
  try {
    if (!await requireStaff(req, res)) return;
    const b = req.body || {};
    const topic = String(b.topic || '').trim();
    const title = String(b.title || '').trim();
    const script = String(b.script || '').trim();
    const language = b.language === 'es' ? 'es' : 'en';
    if (!topic || !title || !script) return res.status(400).json({ error: 'topic_title_and_script_required' });
    if (!heygen.heygenEnabled()) return res.status(503).json({ error: 'heygen_not_configured' });

    // An explainer is presented by whichever teammate owns the topic: Annie
    // explains architectural review, Miranda explains a compliance notice.
    // Defaults to the front office in the requested language.
    const asked = String(b.persona || '').trim();
    const presenter = (asked && roster.get(asked) && roster.get(asked).face)
      ? asked
      : (language === 'es' ? 'isabella' : 'claire');

    // The Character Canon decides the face and voice. Check BEFORE creating a
    // row, so a teammate without an approved identity stops cleanly with the
    // reason, and nothing is sent to HeyGen.
    let ident;
    try { ident = await require('../lib/characters/production').resolveForRender(require('../lib/characters/registry'), presenter); }
    catch (e) {
      if (e.code === 'IDENTITY_NOT_APPROVED') return res.status(409).json({ error: 'identity_not_approved', detail: e.message, needs: e.needs });
      throw e;
    }

    const { data: row, error } = await supabase.from('claire_explainers').insert({
      topic, title, script, language,
      community_id: b.community_id || null,
      avatar_id: ident.avatar_id,
      status: 'rendering',
    }).select('*').single();
    if (error) throw error;

    try {
      const videoId = await heygen.renderExplainer({ script, language, persona: presenter });
      await supabase.from('claire_explainers').update({ provider_video_id: videoId }).eq('id', row.id);
      res.json({ explainer: { ...row, provider_video_id: videoId } });
    } catch (e) {
      // Record WHY it failed on the row. A render that fails silently leaves a
      // permanently "rendering" entry nobody can diagnose.
      await supabase.from('claire_explainers').update({ status: 'failed', render_error: e.message.slice(0, 500) }).eq('id', row.id);
      res.status(502).json({ error: safeErrorMessage(e), explainer_id: row.id });
    }
  } catch (err) {
    console.error('[claire] explainer create failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---- staff: poll a render --------------------------------------------------
router.get('/explainers/:id', async (req, res) => {
  try {
    if (!await requireStaff(req, res)) return;
    const { data: row, error } = await supabase.from('claire_explainers').select('*').eq('id', req.params.id).maybeSingle();
    if (error) throw error;
    if (!row) return res.status(404).json({ error: 'not_found' });
    if (row.status !== 'rendering' || !row.provider_video_id) return res.json({ explainer: row });

    const st = await heygen.videoStatus(row.provider_video_id);
    const patch = {};
    if (st.status === 'completed' && st.video_url) {
      // Copy the file to OUR storage before recording it as ready. The provider
      // URL is signed and expires in about a week, so storing it would produce
      // an explainer that works in testing, gets linked from the portal and
      // handed to a distribution partner, and then dies silently with the row
      // still looking complete. Only our permanent URL is ever served.
      const stored = await storeExplainer(row, st);
      if (stored.ok) {
        patch.status = 'ready';
        patch.video_url = stored.public_url;
        patch.storage_path = stored.path;
        patch.provider_url = st.video_url;
        patch.bytes = stored.bytes;
        patch.stored_at = new Date().toISOString();
        patch.duration_seconds = st.duration;
      } else {
        // Rendered but not copied. Stay in 'rendering' so the next poll retries
        // while the provider link is still alive, and say why.
        patch.render_error = `render finished but copy to storage failed: ${stored.error}`;
        patch.provider_url = st.video_url;
        console.error('[claire] explainer copy failed', row.id, stored.error);
      }
    } else if (st.status === 'failed') {
      patch.status = 'failed'; patch.render_error = st.error || 'render failed';
    }
    if (Object.keys(patch).length) {
      const { data: updated } = await supabase.from('claire_explainers').update(patch).eq('id', row.id).select('*').single();
      return res.json({ explainer: updated || { ...row, ...patch } });
    }
    res.json({ explainer: row, provider_status: st.status });
  } catch (err) {
    console.error('[claire] explainer status failed:', err.message);
    res.status(502).json({ error: safeErrorMessage(err) });
  }
});

// Close out abandoned visits. A tab closed without /end would otherwise sit 'active'
// forever and its minutes would never land in the cost ledger. Runs when a visit
// starts (activity), never on a timer.
async function expireIdleSessions() {
  const cutoff = new Date(Date.now() - IDLE_EXPIRE_SECONDS * 1000).toISOString();
  const { data, error } = await supabase.from('claire_sessions')
    .update({ status: 'expired', ended_at: new Date().toISOString(), end_reason: 'idle_timeout' })
    .eq('status', 'active').lt('updated_at', cutoff).select('id');
  if (error) { console.warn('[claire] idle sweep failed:', error.message); return 0; }
  if (data && data.length) console.log(`[claire] expired ${data.length} idle visit(s)`);
  return (data || []).length;
}

module.exports = { router, expireIdleSessions, _test: { homeownerAccess, ownVisitLot } };
