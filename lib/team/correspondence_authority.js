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
// The language faces (launch hold), Miranda (enforcement),
// Paige (boards) and the rest are NOT here: their mail keeps its own rules.
const ROLES = Object.freeze({
  // Claire (Ed 2026-12-04, migration 658): routine homeowner correspondence from her own mailbox and the portal.
  claire: { classifications: ['homeowner_request'], scope: 'routine homeowner correspondence (front office)' },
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
    action: kind === 'follow_up' ? 'email_follow_up_sent_under_standing_authority' : kind === 'initiated' ? 'email_initiated_under_standing_authority' : 'email_sent_under_standing_authority',
    reason: `${kind === 'initiated' ? 'New outside message started on a recorded owner instruction and sent' : 'Routine correspondence sent'} by ${persona} from her own mailbox under standing authority ${authority ? authority.id : ACTION_CLASS}; restricted-content screen: ${screenResult && screenResult.length ? screenResult.join(', ') : 'routine'}; send check passed.`,
    new_value: { to, kind, subject: inbound && inbound.subject, in_reply_to: (inbound && inbound.internet_message_id) || null, screen: screenResult && screenResult.length ? screenResult : 'routine', check: check ? { ok: check.ok, issues: check.issues || [] } : null },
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

// ---- INFORMATION ONLY (Ed 2026-12-02: "Kat is copied for information only. She should monitor and retain the Board's
// decisions but not respond without my direction.") ----------------------------------------------------------------
//   cc only            a message on which the teammate's mailbox is only on Cc/Bcc (never on To) is information for her:
//                      it is ingested and kept, and she never replies to it under routine authority.
//   information thread an owner instruction marks ONE conversation information-only for a teammate (an objective,
//                      subject_key info_only:<persona>:<hash of the conversation id>, open while it applies): every
//                      message on it is ingested and noted on that objective; nothing is sent or queued as a reply.
const crypto = require('crypto');
const infoKey = (persona, conversationId) => `info_only:${norm(persona)}:${crypto.createHash('sha256').update(String(conversationId || '')).digest('hex').slice(0, 24)}`;
const OPEN_OBJ = ['open', 'waiting_resident', 'waiting_third_party', 'waiting_human'];

/** PURE: is the mailbox only copied (on Cc/Bcc, not on To) on this message? Unknown header -> false. */
function ccOnly(inbound, mailbox) {
  const R = require('../email/recipients');
  const rec = R.ofRow(inbound);
  const mine = new Set([norm(mailbox), ...(norm(mailbox) === 'amandaalbright@bedrocktx.com' ? ['amanda@bedrocktx.com'] : [])]);
  if (!rec.to.length) return false;
  const onTo = rec.to.some((p) => mine.has(norm(p.address)));
  const onCc = [...rec.cc, ...rec.bcc].some((p) => mine.has(norm(p.address)));
  return !onTo && onCc;
}

/** The open information-only marker for this teammate and conversation, or null. Never throws. */
async function informationOnlyThread(supabase, persona, conversationId) {
  if (!conversationId) return null;
  try {
    const { data, error } = await supabase.from('objectives').select('id, subject_refs').eq('subject_key', infoKey(persona, conversationId)).in('status', OPEN_OBJ).limit(1);
    if (error) { console.warn('[correspondence_authority] information-only lookup failed:', error.message); return null; }
    return (data || [])[0] || null;
  } catch (e) { return null; }
}

/**
 * Mark ONE conversation information-only for a teammate (an owner instruction). -> { objective_id, created } | { error }
 * by: who recorded it ("Claude Code on owner instruction", or a person); words: the owner's words, verbatim.
 */
async function markInformationOnly(supabase, { persona, mailbox, conversationId, subject = null, communityId = null, by, words, provenance = 'claude_code_assisted' }) {
  if (!ROLES[norm(persona)]) return { error: `no routine-correspondence role for ${persona}` };
  if (!String(conversationId || '').trim()) return { error: 'conversation id required' };
  if (!String(by || '').trim() || !String(words || '').trim()) return { error: 'who recorded it and the owner\'s words are required' };
  const name = String((require('./roster').get(norm(persona)) || {}).name || persona).split(' ')[0];
  const refs = { kind: 'information_only', persona: norm(persona), mailbox: norm(mailbox), conversation_id: conversationId, subject, by, owner_words: words, provenance, marked_at: new Date().toISOString() };
  const r = await require('../amanda/request').attachOrOpen(supabase, { subjectKey: infoKey(persona, conversationId), community: communityId ? { id: communityId } : null, domain: 'accounting',
    title: `${name}: information only, no reply: ${String(subject || conversationId).slice(0, 120)}`,
    nextAction: `${name} keeps every message on this thread and the decisions in it; she does not reply without the owner's direction.`, ownerPersona: norm(persona), accountablePersona: 'amanda', wakeReason: 'human_request', refs });
  if (!r.obj) return { error: r.reason || 'not opened' };
  if (r.obj.created) await supabase.from('objective_events').insert({ objective_id: r.obj.id, actor: 'amanda', kind: 'note', summary: `Marked information-only by ${by} (${provenance}). The owner's words: "${String(words).slice(0, 1500)}"` });
  // Existing drafts on the thread are superseded (closed with the reason, never deleted): nothing already staged can go out.
  const superseded = await supersedeThreadDrafts(supabase, { conversationId, reason: `information-only thread (owner instruction recorded by ${by})` });
  return { objective_id: r.obj.id, created: !!r.obj.created, superseded };
}

/** Close every open Draft Queue reply on a conversation (status draft -> discarded, with the reason). -> count */
async function supersedeThreadDrafts(supabase, { conversationId, inboundIds = [], reason }) {
  let n = 0;
  const stamp = { status: 'discarded', disposition_reason: String(`superseded: ${reason}`).slice(0, 500), updated_at: new Date().toISOString() };
  try {
    if (conversationId) { const { data, error } = await supabase.from('outbound_email_drafts').update(stamp).eq('conversation_id', conversationId).eq('status', 'draft').select('id'); if (!error) n += (data || []).length; else console.warn('[correspondence_authority] thread drafts not superseded:', error.message); }
    if (inboundIds.length) { const { data, error } = await supabase.from('outbound_email_drafts').update(stamp).in('source_email_ref', inboundIds.map(String)).eq('status', 'draft').select('id'); if (!error) n += (data || []).length; else console.warn('[correspondence_authority] message drafts not superseded:', error.message); }
  } catch (e) { console.warn('[correspondence_authority] drafts not superseded:', e.message); }
  return n;
}

/**
 * PURE: does the latest text address the teammate by name with a question or a task? A copied teammate who is asked
 * something by name is routed to a person (Draft Queue), never sent automatically (Ed 2026-12-02).
 */
function addressedByName(text, firstName) {
  const name = String(firstName || '').trim();
  if (!name) return false;
  const t = String(text || '').replace(/\s+/g, ' ');
  const nm = name.replace(/[^A-Za-z]/g, '');
  const sentences = t.split(/(?<=[.?!])\s+/).filter((s) => new RegExp(`\\b${nm}\\b`, 'i').test(s));
  return sentences.some((s) => /\?/.test(s) || /\b(please|can you|could you|would you|will you|need you|ask(ing)? you|take care of|handle|follow up|send|prepare|confirm|look into|responsible|assign(ed)?)\b/i.test(s));
}

/**
 * Is this message information-only for the teammate? -> { why, objective_id?, route? } | null
 *   information_only_thread   absolute: kept and logged, never replied to or queued
 *   cc_addressed_by_name      copied but asked by name: route to a person (Draft Queue), never an automatic send
 *   cc_for_information        copied: kept, no reply
 */
async function informationOnly(supabase, { persona, mailbox, inbound }) {
  const t = await informationOnlyThread(supabase, persona, inbound && inbound.conversation_id);
  if (t) return { why: 'information_only_thread', objective_id: t.id };
  if (ccOnly(inbound, mailbox)) {
    const first = String((require('./roster').get(norm(persona)) || {}).name || persona).split(' ')[0];
    let latest = (inbound && (inbound.body_full || inbound.body_preview)) || '';
    try { latest = require('./thread_context').newText(latest, 4000) || latest; } catch (_) {}
    if (addressedByName(`${(inbound && inbound.subject) || ''}. ${latest}`, first)) return { why: 'cc_addressed_by_name', route: 'person' };
    return { why: 'cc_for_information' };
  }
  return null;
}

module.exports = { ACTION_CLASS, ROLES, SCHEDULING, enabled, inRole, loadAuthority, authorityRef, screen, recordSendAudit, ccOnly, infoKey, informationOnly, informationOnlyThread, markInformationOnly, supersedeThreadDrafts, addressedByName };
