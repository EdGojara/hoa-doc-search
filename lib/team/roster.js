// ============================================================================
// lib/team/roster.js  (Ed 2026-08-16)
// ----------------------------------------------------------------------------
// WHO WORKS HERE. One roster, every surface.
//
// This file exists because there were three of them, drifting:
//
//   lib/email/persona.js      TEAM         8 teammates + general + Tessa
//   lib/email/route_specialist.js SPECIALISTS  5, hand-copied, with a comment
//                                              admitting it "mirrors persona.js TEAM"
//   lib/email/team_roster.js  AI_TEAM      4  ← the one injected into every
//                                              outbound persona's prompt
//
// The third one is the reason this got fixed rather than tidied. AI_TEAM feeds
// teamRosterBlock(), which tells every persona "these people work here with
// you" — and it listed four names. Kat Reed, Amanda Albright, Reese Calloway
// and Paige Chandler were missing. So Emma, reading a vendor's "I already spoke
// with Kat about this," had no idea Kat was her colleague. That is the EXACT
// bug team_roster.js was created to prevent, recurring against half the team,
// because the fix was a second list a human had to remember to update.
//
// A hand-mirrored list is not a source of truth, it is a promise to remember.
// So: one roster here, and the other three become derived views of it. Adding a
// teammate is one entry; drift is structurally impossible, and a test asserts
// the views still agree.
//
// This is also where FACES live. Multiple personas means multiple avatars and
// voices, resolved by env key per teammate, so the roster is the only place
// that knows Annie looks like Annie.
// ============================================================================

// Tiers, because scrutiny scales to the decision. Specialists own a lane;
// managers hold the escalation tier above them; the front office is the default
// door. A homeowner should never have to know which is which.
const TIERS = Object.freeze(['front_office', 'specialist', 'manager', 'executive']);

const ROSTER = [
  {
    persona: 'claire', name: 'Claire Bennett', title: 'Front office',
    signature_title: 'Customer Support Specialist', signature_phone: '(832) 588-2485',
    mailbox: 'info@ / claire@', self_mailbox: 'claire@', emoji: '💬',
    tier: 'front_office', language: 'en', face: 'CLAIRE',
    lane: 'general questions and getting you to the right person',
    domain: 'general homeowner questions, account and community information, and getting people to the right person',
    visit: true,
  },
  {
    persona: 'isabella', name: 'Isabella Reyes', title: 'Front office (Español)',
    signature_title: 'Customer Support Specialist (Español)', signature_phone: '(832) 588-2485',
    mailbox: 'isabella@', self_mailbox: 'isabella@', emoji: '🗣️',
    tier: 'front_office', language: 'es', face: 'ISABELLA',
    counterpart_of: 'claire',
    lane: 'the front office, in Spanish',
    domain: 'the same front-office lane as Claire, in Spanish',
    visit: true,
    // NOT ACTIVATED (Ed 2026-12-02: "we arent activating these ai team members yet"). Her mailbox is not connected:
    // no subscription, sync or ingest. Set active: true to activate (Microsoft 365 must also grant the app her mailbox).
    active: false,
    // On the email board with her own mailbox (Ed 2026-09-13 created isabella@ in
    // M365). She sends and receives like everyone else; the language bridge in
    // email_triage still drafts in English for review and translates to Spanish
    // at send, so her Spanish reply goes out from isabella@ with her signature.
    email_board: true,
  },
  {
    persona: 'mei', name: 'Mei Chen', title: 'Front office (中文)',
    signature_title: 'Customer Support Specialist (中文)', signature_phone: '(832) 588-2485',
    mailbox: 'mei@', self_mailbox: 'mei@', emoji: '🗣️',
    tier: 'front_office', language: 'zh', face: 'MEI',
    counterpart_of: 'claire',
    lane: 'the front office, in Mandarin Chinese',
    domain: 'the same front-office lane as Claire, in Mandarin Chinese',
    visit: true,
    // NOT ACTIVATED (Ed 2026-12-02: "we arent activating these ai team members yet"). Her mailbox is not connected:
    // no subscription, sync or ingest. Set active: true to activate (Microsoft 365 must also grant the app her mailbox).
    active: false,
    // On the email board with her own mailbox (Ed 2026-09-13 created mei@ in
    // M365). Drafts in English for review, translated to Mandarin at send.
    email_board: true,
  },
  {
    persona: 'priya', name: 'Priya Sharma', title: 'Front office (हिन्दी)',
    signature_title: 'Customer Support Specialist (हिन्दी)', signature_phone: '(832) 588-2485',
    mailbox: 'priya@', self_mailbox: 'priya@', emoji: '🗣️',
    tier: 'front_office', language: 'hi', face: 'PRIYA',
    counterpart_of: 'claire',
    lane: 'the front office, in Hindi',
    domain: 'the same front-office lane as Claire, in Hindi',
    visit: true,
    // NOT ACTIVATED (Ed 2026-12-02: "we arent activating these ai team members yet"). Her mailbox is not connected:
    // no subscription, sync or ingest. Set active: true to activate (Microsoft 365 must also grant the app her mailbox).
    active: false,
    // On the email board with her own mailbox (Ed 2026-09-13 created priya@ in
    // M365). Drafts in English for review, translated to Hindi at send.
    email_board: true,
  },
  {
    persona: 'emma', name: 'Emma Brooks', title: 'Accounts payable',
    signature_title: 'Accounts Payable Specialist', signature_phone: '(832) 588-2485',
    mailbox: 'emma@', self_mailbox: 'emma@', emoji: '🧾',
    tier: 'specialist', language: 'en', face: 'EMMA',
    lane: 'vendor invoices and payments',
    domain: 'vendor invoices, payment status, W-9s and AP questions',
    // Vendors want their invoice paid, not a video visit. Her door is email
    // until there is a reason for it not to be.
    visit: false,
  },
  {
    persona: 'kat', name: 'Kat Reed', title: 'Accounting manager',
    signature_title: 'Accounting Manager', signature_phone: '(832) 588-2485',
    mailbox: 'kat@', self_mailbox: 'kat@', emoji: '📊',
    tier: 'manager', language: 'en', face: 'KAT',
    lane: 'assessments, payment plans and refunds',
    domain: 'assessments, payment plans, autopay, refunds, disputed charges and the association\'s books',
    // AI employee email desk (Ed 2026-10-22): one shared desk configured here, never a
    // per-agent implementation. Every send needs a signed-in person's approval.
    email_desk: { responsibilities: 'banking, Positive Pay, assessments and the books', approval: 'human', guards: ['bank_correspondence'], facts: ['positive_pay'] },
    visit: true,
  },
  {
    persona: 'annie', name: 'Annie Reeves', title: 'ACC / ARC',
    signature_title: 'Architectural Review Coordinator', signature_phone: '(832) 588-2485',
    mailbox: 'annie@', self_mailbox: 'annie@', emoji: '🏗️',
    tier: 'specialist', language: 'en', face: 'ANNIE',
    lane: 'architectural review',
    domain: 'architectural review: what the guidelines require, what a submittal still needs, and where an application stands',
    email_desk: { responsibilities: 'architectural review (ACC/ARC)', approval: 'human', guards: ['acc_decision_authority'], facts: [] },
    visit: true,
  },
  {
    persona: 'miranda', name: 'Miranda Pierce', title: 'Compliance / DRV',
    signature_title: 'Compliance Coordinator', signature_phone: '(832) 588-2485',
    mailbox: 'miranda@', self_mailbox: 'miranda@', emoji: '📋',
    tier: 'specialist', language: 'en', face: 'MIRANDA',
    lane: 'deed restriction notices',
    domain: 'deed-restriction notices: what a letter means, what the rule says, cure windows and how to close one out',
    email_desk: { responsibilities: 'violations and deed-restriction compliance', approval: 'human', guards: ['compliance_209'], facts: [] },
    visit: true,
  },
  {
    persona: 'amanda', name: 'Amanda Albright', title: 'Sr community manager',
    signature_title: 'Senior Community Manager', signature_phone: '(832) 588-2485',
    mailbox: 'amanda@', self_mailbox: 'amanda@', emoji: '🏘️',
    tier: 'manager', language: 'en', face: 'AMANDA',
    lane: 'escalations and community-wide issues',
    domain: 'escalations, community-wide issues and anything that has already been through a specialist',
    email_desk: { responsibilities: 'general community management and escalations', approval: 'human', guards: ['amanda_auto_reply'], facts: [], reply_kind: 'amanda_reply' },
    visit: true,
  },
  {
    persona: 'reese', name: 'Reese Calloway', title: 'Resale / estoppels',
    signature_title: 'Resale & Estoppel Coordinator', signature_phone: '(832) 588-2485',
    mailbox: 'reese@', self_mailbox: 'reese@', emoji: '🔑',
    tier: 'specialist', language: 'en', face: 'REESE',
    lane: 'resale certificates and closings',
    domain: 'resale certificates, estoppels, closings and transfers of ownership',
    visit: true,
  },
  {
    persona: 'darby', name: 'Darby Woods', title: 'Legal / collections',
    signature_title: 'Legal & Collections Coordinator', signature_phone: '(832) 588-2485',
    mailbox: 'legal@ / darby@', self_mailbox: 'darby@', emoji: '⚖️',
    tier: 'specialist', language: 'en', face: 'DARBY',
    lane: 'collections-to-legal handoff and counsel coordination',
    domain: 'the collections-to-legal handoff, the §209 enforcement lifecycle, liens and the foreclosure process, litigation file prep, and outside-counsel coordination — never legal advice or a legal position',
    visit: false,
  },
  {
    persona: 'paige', name: 'Paige Chandler', title: 'Board operations',
    signature_title: 'Board Operations Coordinator', signature_phone: '(832) 588-2485',
    // Presentation-only title (the demo team screen). Reflects her outward,
    // consultative board-liaison role without changing her operational email
    // signature. (Ed 2026-08-26.)
    demo_title: 'Board Operations & Client Success',
    mailbox: 'paige@', self_mailbox: 'paige@', emoji: '📦',
    tier: 'manager', language: 'en', face: 'PAIGE',
    lane: 'board meetings, packets and minutes',
    domain: 'board packets, meetings, agendas, minutes and governance questions',
    visit: true,
  },
  {
    persona: 'phoebe', name: 'Phoebe Hart', title: 'Community engagement',
    signature_title: 'Community Engagement Coordinator', signature_phone: '(832) 588-2485',
    mailbox: 'phoebe@', self_mailbox: 'phoebe@', emoji: '📣',
    tier: 'specialist', language: 'en', face: 'PHOEBE',
    // Reports to Amanda (Sr community manager) — the community-management side of
    // the org. Full AI-native team: she is a real teammate, supervised by a
    // manager, not a standalone bot. (Ed 2026-09-06.)
    reports_to: 'amanda',
    lane: 'the community newsletter and neighborhood news',
    domain: 'communicating with the community and getting residents updated and involved: the community newsletter, resident updates and messaging, resident and local-business spotlights, neighborhood happenings and events, always writing only from the facts supplied, and never enforcement, legal, or account matters',
    // The warm, personable community voice. Runs Newsletter Studio and the
    // resident-submission pipeline — she turns what the community sends in into
    // content, and always writes only from the facts supplied (never invents a
    // name, date, or quote). (Ed 2026-09-06.)
    background: 'Bedrock\'s community engagement coordinator (reports to Amanda Albright). The warm, people-first voice of the community — runs the newsletter, resident updates, spotlights and neighborhood engagement.',
    visit: true,
    // Her inbox IS the community-content intake queue now: phoebe@ is pulled with
    // every other AI mailbox (graphSend.TEAM_INGEST_MAILBOXES), so resident
    // submissions — photos, event tips, garage-sale notices — land in her column
    // instead of falling through to Claire. (Ed 2026-09-07: pull all mail; nothing
    // unowned.) Was off while there was no intake to feed it.
    email_board: true,
  },
  {
    // Public-facing BD / growth (Ed 2026-09-09: "maggie is public facing as our
    // BD person"). Was internal-only in bedrock_ops; promoted to the community/
    // team-facing roster so she appears on the team screen and can front the
    // partner/growth story. Her draft behavior still runs through the growth
    // config; this entry is her identity + team membership. Pre-sale only.
    persona: 'maggie', name: 'Maggie Sullivan', title: 'Growth & community relations',
    signature_title: 'Director of Growth & Community Relations', signature_phone: '(832) 588-2485',
    mailbox: 'maggie@ / growth@', self_mailbox: 'maggie@', emoji: '📈',
    tier: 'executive', language: 'en', face: 'MAGGIE',
    demo_title: 'Growth & Community Relations',
    lane: 'growth, partnerships, and getting to know new communities',
    domain: 'growth and community relations: awareness and outreach, partnerships, prospect research, and demo prep for prospective communities — pre-sale only, never the operations of a signed community',
    visit: true,
    email_board: true,
    email_desk: { responsibilities: 'business development, partnerships and prospective communities', approval: 'human', guards: [], facts: [] },
    // Business development, not community management (Ed 2026-10-22): she stays on
    // the team screen, the email board and the staff avatar screen, but is never
    // offered to a homeowner or board member in a portal visit and is never a
    // hand-off target there. communityVisitPersonas() and the Claire visit routes
    // enforce it.
    community_facing: false,
  },
  {
    persona: 'tessa', name: 'Tessa McCall', title: 'Executive assistant',
    signature_title: 'Executive Assistant', signature_phone: null,
    mailbox: 'tessa@', self_mailbox: 'tessa@', emoji: '💼',
    tier: 'executive', language: 'en', face: 'TESSA',
    lane: 'Ed\'s correspondence and follow-ups',
    domain: 'Ed\'s own correspondence and follow-ups',
    visit: true,
    owner_only: true, href: '/admin/tessa',
    email_board: 'owner_only',
  },
  {
    // Not a teammate — the unrouted pile. Kept in the roster because the email
    // board renders it as a column and it must not drift out of that list.
    persona: 'general', name: 'General inbox', title: 'Solicitations & other',
    mailbox: 'info@', self_mailbox: null, emoji: '📥',
    tier: 'front_office', language: 'en', face: null,
    lane: 'anything not yet routed',
    domain: 'anything not yet routed to a teammate',
    visit: false, catch_all: true, not_a_person: true,
  },
];

const BY_PERSONA = Object.freeze(Object.fromEntries(ROSTER.map((m) => [m.persona, m])));

function get(persona) { return BY_PERSONA[persona] || null; }

/** Real people (excludes the general/unrouted pile). */
function people() { return ROSTER.filter((m) => !m.not_a_person); }
/** The AI employees with an email desk (configured by email_desk on the roster). */
function deskAgents() { return ROSTER.filter((m) => m.email_desk); }

/** Teammates who have a live video door, optionally in a given language. */
function visitPersonas(language) {
  return people().filter((m) => m.visit && (!language || m.language === language));
}

/** May this teammate be offered to a homeowner or board member in a portal visit? */
function isCommunityFacing(m) {
  return !!(m && !m.owner_only && m.community_facing !== false);
}

/** The visit team a homeowner or board member can meet: owner-only and non-community teammates excluded. */
function communityVisitPersonas(language) {
  return visitPersonas(language).filter(isCommunityFacing);
}

// ---- faces -----------------------------------------------------------------
// The Character Canon decides each teammate's production HeyGen look (Ed
// 2026-11-26: "The Character Canon must govern production programmatically").
// lib/characters/production.js resolves it from the registry's current approved
// release; <FACE>_AVATAR_ID env vars are no longer read, because they silently
// kept superseded faces in production. Until the Canon has loaded (boot), or
// when a teammate has no approved production look, this returns null and any
// render that needs her stops and says why.
function canonIdentity(persona) {
  try { return require('../characters/production').identityFor(persona) || null; } catch (_) { return null; }
}
function avatarIdFor(persona) {
  const m = get(persona);
  if (!m || !m.face) return null;
  const id = canonIdentity(m.persona);
  return (id && id.primary_look) || null;
}
// In-app voice overrides, keyed by FACE (same token the *_VOICE_ID env vars
// use). Loaded from the persona_voices table at startup and refreshed whenever
// Ed saves a choice in /admin/voices, so a picked voice takes effect with no
// redeploy. A row here wins over the env var; absent a row, the env var (or
// none) still applies. (Ed 2026-09-11 — Tessa turned up British in a client
// meeting because voice choice required a Render env edit nobody could audition.)
let _voiceOverrides = Object.create(null);
function setVoiceOverrides(map) {
  const next = Object.create(null);
  for (const [face, v] of Object.entries(map || {})) {
    if (face && v && v.voice_id) next[face] = { voice_id: v.voice_id, voice_name: v.voice_name || null };
  }
  _voiceOverrides = next;
}
function voiceIdFor(persona) {
  const m = get(persona);
  if (!m || !m.face) return null;
  const o = _voiceOverrides[m.face];
  if (o && o.voice_id) return o.voice_id;
  // ISABELLA_VOICE_ID already exists for the Spanish voice line; this keeps it.
  return process.env[`${m.face}_VOICE_ID`] || null;
}
/**
 * Where a teammate's current voice comes from, for the picker UI:
 * { face, voice_id, voice_name, source: 'override'|'env'|'none' }.
 */
function voiceInfoFor(persona) {
  const m = get(persona);
  if (!m || !m.face) return null;
  const o = _voiceOverrides[m.face];
  if (o && o.voice_id) return { face: m.face, voice_id: o.voice_id, voice_name: o.voice_name || null, source: 'override' };
  const env = process.env[`${m.face}_VOICE_ID`] || null;
  return { face: m.face, voice_id: env, voice_name: null, source: env ? 'env' : 'none' };
}
// ElevenLabs TTS voice overrides — the SPOKEN voice (portal audio + phone),
// SEPARATE from the HeyGen avatar voice above. Same pattern: a saved choice
// (persona_tts_voices) wins over the ${FACE}_TTS_VOICE_ID env, else null (the
// caller falls back to the default PERSONA.tts voice). This is what lets each
// teammate have a distinct, language-appropriate SPOKEN voice — Isabella in
// Spanish, Mei in Mandarin — pickable by ear in /admin/voices, no redeploy.
let _ttsOverrides = Object.create(null);
function setTtsVoiceOverrides(map) {
  const next = Object.create(null);
  for (const [face, v] of Object.entries(map || {})) {
    if (face && v && v.voice_id) next[face] = { voice_id: v.voice_id, voice_name: v.voice_name || null };
  }
  _ttsOverrides = next;
}
function ttsVoiceIdFor(persona) {
  const m = get(persona);
  if (!m || !m.face) return null;
  // An approved canonical voice in the Character Canon wins everywhere.
  const id = canonIdentity(m.persona);
  if (id && id.voice && id.voice.elevenlabs_voice_id) return id.voice.elevenlabs_voice_id;
  const o = _ttsOverrides[m.face];
  if (o && o.voice_id) return o.voice_id;
  return process.env[`${m.face}_TTS_VOICE_ID`] || null;
}
// The teammate's APPROVED canonical voice from the Character Canon, or null.
// No override, env value or default: surfaces that must never borrow another
// teammate's voice (Ed 2026-11-26) use this and stop when it is null.
function canonicalVoiceIdFor(persona) {
  const m = get(persona);
  if (!m) return null;
  const id = canonIdentity(m.persona);
  return (id && id.voice && id.voice.elevenlabs_voice_id) || null;
}
function ttsVoiceInfoFor(persona) {
  const m = get(persona);
  if (!m || !m.face) return null;
  const id = canonIdentity(m.persona);
  if (id && id.voice && id.voice.elevenlabs_voice_id) return { face: m.face, voice_id: id.voice.elevenlabs_voice_id, voice_name: null, source: 'canon' };
  const o = _ttsOverrides[m.face];
  if (o && o.voice_id) return { face: m.face, voice_id: o.voice_id, voice_name: o.voice_name || null, source: 'override' };
  const env = process.env[`${m.face}_TTS_VOICE_ID`] || null;
  return { face: m.face, voice_id: env, voice_name: null, source: env ? 'env' : 'none' };
}

/** Which teammates actually have a face configured right now. */
function facesConfigured() {
  return people().filter((m) => m.visit && avatarIdFor(m.persona));
}

/**
 * How a teammate introduces themselves. Honest-AI is not optional on a surface
 * with a realistic face: the opener names the person, that they are AI, and the
 * community, every time.
 */
function opener(persona, communityName, firstName) {
  const m = get(persona);
  if (!m) return null;
  const who = firstName ? `, ${firstName}` : '';
  if (m.language === 'es') {
    return `Hola${who}, soy ${m.name}, del equipo de inteligencia artificial de Bedrock para ${communityName}. En qué le puedo ayudar?`;
  }
  if (m.language === 'zh') {
    return `您好${who}，我是${m.name}，Bedrock 为 ${communityName} 提供的 AI 智能助手。请问有什么可以帮您？`;
  }
  if (m.language === 'hi') {
    return `नमस्ते${who}, मैं ${m.name} हूँ, ${communityName} के लिए Bedrock की AI सहायक। मैं आपकी क्या मदद कर सकती हूँ?`;
  }
  return `Hi${who}, I'm ${m.name}, Bedrock's AI ${m.title.toLowerCase()} for ${communityName}. What can I help with?`;
}

// The routing reasons come from the email hand-off card, which is written for a
// staffer reading a screen: "an architectural / exterior-modification (ACC)
// request". Spoken by a face, the slash and the acronym land as noise. This is
// the same string, said out loud.
function _speakable(why) {
  let s = String(why)
    .replace(/\s*\([^)]*\)\s*/g, ' ')   // drop parenthetical acronyms
    .replace(/\s{2,}/g, ' ')
    .trim();
  // "a / b / c" is unsayable. Three or more read as a list, two as a choice.
  if (s.includes('/')) {
    const parts = s.split(/\s*\/\s*/).filter(Boolean);
    s = parts.length > 2
      ? `${parts.slice(0, -1).join(', ')} or ${parts[parts.length - 1]}`
      : parts.join(' or ');
  }
  return s.replace(/\s{2,}/g, ' ').trim();
}

/**
 * The line Claire says when she brings a specialist in. Named handoff, not a
 * silent swap: someone whose screen changes face mid-sentence with no
 * explanation has been tricked, not helped.
 */
function handoffLine(fromPersona, toPersona, why) {
  const to = get(toPersona);
  if (!to) return null;
  // Uses `lane` (a short phrase), never `domain`. The domain string is written
  // for a system prompt and runs to a full clause list; said out loud in a video
  // hand-off it turns a one-breath sentence into a paragraph.
  const reason = why ? ` That is ${_speakable(why)}.` : '';
  return `${reason} Let me bring in ${to.name}, who handles ${to.lane}. One second.`.trim();
}

/** Is this teammate activated? (active: false = not yet; everyone else is active.) */
function isActive(persona) { const m = ROSTER.find((x) => x.persona === persona); return !!m && m.active !== false; }
/** The own mailboxes of teammates who are not activated, lowercased (their mail is never subscribed or ingested). */
function inactiveMailboxes() {
  return ROSTER.filter((m) => m.active === false && m.self_mailbox).map((m) => { const l = String(m.self_mailbox).trim().toLowerCase(); return l.endsWith('@') ? `${l}bedrocktx.com` : l; });
}

module.exports = {
  isActive, inactiveMailboxes,
  ROSTER, TIERS, get, people, visitPersonas, communityVisitPersonas, isCommunityFacing,
  avatarIdFor, voiceIdFor, voiceInfoFor, setVoiceOverrides, facesConfigured,
  ttsVoiceIdFor, ttsVoiceInfoFor, setTtsVoiceOverrides, canonicalVoiceIdFor,
  opener, handoffLine, deskAgents,
};
