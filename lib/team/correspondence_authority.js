// ============================================================================
// lib/team/correspondence_authority.js  (Ed Gojara 2026-12-01: authority to COMMUNICATE
// is not authority to EXECUTE)
// ----------------------------------------------------------------------------
// Ed: "Amanda needs standing authority to independently send routine business
// correspondence from her own mailbox, including acknowledgments, status updates,
// information requests, follow-ups and vendor coordination. She does not need my
// approval to tell someone we are still working on their request. Financial
// commitments, sensitive disclosures, bank stop files, contractual commitments and
// other consequential actions still require the appropriate approval. Do not confuse
// authority to communicate with authority to execute a transaction. Apply this
// distinction across all AI teammates within their respective roles. Preserve mailbox
// restrictions, quality checks and audit attribution."
//
// The shared layer every teammate's correspondence goes through:
//   ROLES      who may send what, from her own mailbox (mirrors the conditions of the
//              delegated_authorities rows of migration 631; a test keeps them equal).
//              Mail outside a teammate's role goes to review.
//   authority  the active delegated_authorities row (persona, 'routine_correspondence').
//              No row = not granted (before 631 is applied, or after a revoke): the
//              teammate's reply stays a pending draft exactly as before.
//   screen     the deterministic restricted-content screen (lib/amanda/internal_replies
//              screenCorrespondence: ONE screen, extended for external mail). It reads the
//              teammate's draft and its attachments, never the model's opinion.
//   audit      one audit_events row per send: the teammate, the authority she relied on,
//              the screen result, the provenance (lib/provenance).
// Switch: TEAM_ROUTINE_CORRESPONDENCE=off turns every teammate's routine external sending
// off at once (internal correspondence keeps its own AMANDA_INTERNAL_REPLIES switch).
// ============================================================================

const ACTION_CLASS = 'routine_correspondence';

// Role scope: the inbound classifications (lib/email/triage) each teammate answers on her own.
// Claire and the language faces (homeowner front office, launch hold), Miranda (enforcement),
// Paige (boards) and the rest are NOT here: their mail keeps its own rules.
const ROLES = Object.freeze({
  amanda: { classifications: ['internal', 'vendor_general', 'vendor_financial'], scope: 'operations and vendor coordination (banks and vendors included)' },
  kat: { classifications: ['internal', 'vendor_financial', 'vendor_general'], scope: 'accounting correspondence with banks, vendors and staff' },
  emma: { classifications: ['internal', 'vendor_financial', 'vendor_general'], scope: 'accounts payable vendor correspondence' },
  annie: { classifications: ['internal', 'acc_request', 'vendor_general'], scope: 'ACC application correspondence' },
  reese: { classifications: ['internal', 'vendor_general', 'vendor_financial'], scope: 'closings and title company correspondence' },
  tessa: { classifications: ['internal', 'vendor_general'], topic: 'scheduling', scope: 'scheduling' },
});

// Tessa's role is scheduling only: the message or her draft must be about a meeting or a time.
const SCHEDULING = /\b(schedul\w*|reschedul\w*|meeting|appointment|calendar|availability|available|call (on|at|next)|zoom|teams (call|meeting)|time slot|what time|which day|this week|next week)\b/i;

const norm = (a) => String(a || '').trim().toLowerCase();
const MISSING = /delegated_authorities|does not exist|schema cache|PGRST20[25]/i;

function enabled(env = process.env) { return norm(env.TEAM_ROUTINE_CORRESPONDENCE) !== 'off'; }

/** PURE: is this message inside the teammate's role? -> { ok, why } */
function inRole(persona, { classification, subject = '', body = '', draft = '' } = {}) {
  const r = ROLES[norm(persona)];
  if (!r) return { ok: false, why: `no_routine_correspondence_role:${norm(persona) || 'none'}` };
  const c = norm(classification);
  if (!r.classifications.includes(c)) return { ok: false, why: `out_of_role:${norm(persona)}:${c || 'unclassified'}` };
  if (r.topic === 'scheduling' && !SCHEDULING.test(`${subject}\n${body}\n${draft}`)) return { ok: false, why: `out_of_role:${norm(persona)}:not_scheduling` };
  return { ok: true, why: `in_role:${r.scope}` };
}

/** The active authority row for (persona, routine_correspondence), or null. Never throws. */
async function loadAuthority(supabase, persona) {
  try {
    const { data, error } = await supabase.from('delegated_authorities').select('id, persona, action_class, version, conditions, granted_via, granted_at')
      .eq('persona', norm(persona)).eq('action_class', ACTION_CLASS).is('revoked_at', null).is('superseded_at', null).order('version', { ascending: false }).limit(1);
    if (error) { if (!MISSING.test(error.message || '')) console.warn('[correspondence_authority] authority lookup failed:', error.message); return null; }
    return (data || [])[0] || null;
  } catch (e) { console.warn('[correspondence_authority] authority lookup threw:', e.message); return null; }
}

/** PURE: the authority as recorded on a receipt / audit row. */
function authorityRef(a) {
  return a ? { id: a.id, action_class: a.action_class, version: a.version, granted_via: a.granted_via, basis: 'Ed Gojara 2026-12-01 standing authority: routine business correspondence (own mailbox, within role)' } : null;
}

/**
 * The deterministic screen: the reasons a reply must go to a person, from the draft and its
 * attachments only. [] = routine. Delegates to the ONE restricted-topic screen.
 */
function screen({ body, attachments = [], external = true }) {
  return require('../amanda/internal_replies').screenCorrespondence(body, { external, attachments });
}

/**
 * One audit_events row for a send under standing authority (migration 617 AI actor; 631 provenance).
 * Never throws; a missing column (before 631) retries without provenance. -> { ok, id?, error? }
 */
async function recordSendAudit(supabase, { persona, authority, receiptId, inbound, screenResult, check, provenance = 'teammate_independent', to = null, kind = 'reply' }) {
  const row = {
    actor_user_id: null, actor_name: null, actor_persona: norm(persona), delegated_authority_id: authority ? authority.id : null,
    authority_class: authority ? null : ACTION_CLASS,
    community_id: (inbound && inbound.community_id) || null, entity_type: 'outbound_email_drafts', entity_id: String(receiptId || (inbound && inbound.id) || 'unknown'),
    action: kind === 'follow_up' ? 'email_follow_up_sent_under_standing_authority' : 'email_sent_under_standing_authority',
    reason: `Routine correspondence sent by ${persona} from her own mailbox under standing authority ${authority ? authority.id : ACTION_CLASS}; restricted-content screen: ${screenResult && screenResult.length ? screenResult.join(', ') : 'routine'}; send check passed.`,
    new_value: { to, subject: inbound && inbound.subject, in_reply_to: inbound && inbound.internet_message_id, screen: screenResult && screenResult.length ? screenResult : 'routine', check: check ? { ok: check.ok, issues: check.issues || [] } : null },
    route: 'lib/team/correspondence_authority', record_ownership: 'workpaper',
    evidence: { inbound_email_id: inbound && inbound.id, conversation_id: inbound && inbound.conversation_id, receipt_id: receiptId || null },
    idempotency_key: `corr:${receiptId || (inbound && inbound.id)}:${kind}`,
    provenance,
  };
  try {
    let r = await supabase.from('audit_events').insert(row).select('id').single();
    if (r.error && /provenance/.test(r.error.message || '')) { const { provenance: _p, ...base } = row; r = await supabase.from('audit_events').insert(base).select('id').single(); }
    if (r.error) { if (String(r.error.code) === '23505') return { ok: true, duplicate: true }; console.warn('[correspondence_authority] audit not recorded:', r.error.message); return { ok: false, error: r.error.message }; }
    return { ok: true, id: r.data.id };
  } catch (e) { console.warn('[correspondence_authority] audit threw:', e.message); return { ok: false, error: e.message }; }
}

module.exports = { ACTION_CLASS, ROLES, SCHEDULING, enabled, inRole, loadAuthority, authorityRef, screen, recordSendAudit };
