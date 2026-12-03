// ============================================================================
// lib/team/tessa_kat_handoff.js  (Ed 2026-12-02: Tessa hands accounting work to Kat, never to Ed)
// ----------------------------------------------------------------------------
// Ed: "Tessa should send the supporting information directly to Kat. Kat should review it, make the
// appropriate accounting entries within her existing authority, verify the postings and confirm completion to
// Tessa. Amanda should oversee the process and ensure the work is completed. I should only be involved when a
// specific decision or approval is required that falls outside Kat's authority. I should not be the
// intermediary between our AI teammates."
//
// ONE path, reusing what exists:
//   1. Tessa sends the material to Kat's own mailbox, from her own mailbox: the original message forwarded with
//      its attachments (Graph createForward + send), or, for work that has no message (blocked runs, a relayed
//      instruction), a new internal email. The message's identity is known before anything else is recorded.
//   2. A tracked work request (lib/team/work_requests.openRequest): owner Kat, accountable Amanda, requester Tessa
//      (kind 'teammate'), the thread = that message in Kat's mailbox, a due date (next business day), the
//      documents named in records. The request key is the message id, so when Kat's mailbox ingests the message
//      her inbox engine (lib/team/inbox_answer) attaches to this SAME request, never a second one.
//   3. Kat works it with her own tools under standing authority (standing.decide -> approveAndPost); only what
//      standing authority escalates goes to Ed, as a real owner authorization (requestPackage). She verifies the
//      posting (entry + owner rows) and confirms to Tessa in the same thread through the internal send gate
//      (work_requests.complete -> sendInThread -> internal_replies.handleInternal, completion-evidence rule).
//   4. Amanda's oversight sweep (lib/team/oversight) already covers every open Kat request: due dates, no progress,
//      overdue, awaiting the owner with no real request.
// Ed is never emailed from here. lib/team/owner_email_guard holds any accounting email to him without a pending
// owner authorization.
// ============================================================================
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const norm = (a) => String(a || '').trim().toLowerCase();

// Accounting supporting information: what it is, or the entry it asks for.
const CUE = /\b(?:receipts?|invoices?|bills?|bank statements?|statements? of account|deposits?|deposit slips?|checks? (?:received|deposited|stub)|remittances?|journal entr(?:y|ies)|accounting entr(?:y|ies)|entr(?:y|ies) (?:to|for)|post(?:ing)? (?:the|this|these|an?)|reclass(?:ify|ification)?|accruals?|payoffs?|refunds?|credits? (?:to|on) (?:the |an? )?(?:account|ledger)|ledgers?|reconcil(?:e|iation))\b/i;
const AUTH_REPLY = /\bowner authorization [0-9a-f]{8}\b/i;

/** PURE: the short names a community is called by ("Waterview Estates" -> ["waterview estates", "waterview"]). */
function namesOf(c) {
  const full = norm(c && c.name);
  if (!full) return [];
  const base = full.replace(/\s+(?:at\s+.+|estates?|ranch|hoa|homeowners?.*|association|community|owners association|poa)$/i, '').trim();
  return [...new Set([full, base].filter((n) => n.length >= 5))];
}

/**
 * PURE: is this message accounting supporting information for a managed association? -> { community } | null
 * Both are required: an association named (so Ed's own personal or banking mail never leaves Tessa) and an
 * accounting cue. Owner-authorization replies are Tessa's own approval hook, never handed off.
 */
function classify({ subject = '', body = '', attachmentNames = [] } = {}, communities = []) {
  const text = `${subject}\n${String(body).slice(0, 8000)}\n${(attachmentNames || []).join(' ')}`;
  if (AUTH_REPLY.test(String(subject))) return null;
  if (!CUE.test(text)) return null;
  const low = text.toLowerCase();
  const hits = (communities || []).filter((c) => namesOf(c).some((n) => new RegExp(`\\b${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(low)));
  if (hits.length !== 1) return null;   // none, or ambiguous: Tessa keeps it for Ed's review as before
  return { community: { id: hits[0].id, name: hits[0].name } };
}

/** PURE: Tessa's note to Kat. */
function noteToKat({ summary, community, documents = [] }) {
  return [`Kat,`, ``, short(summary, 1200), ``,
    `${community ? `Association: ${community.name}. ` : ''}${documents.length ? `Documents: ${documents.join(', ')}. ` : ''}Please review it, record the entries within your authority, verify the postings (the entry and the owner rows) and confirm to me in this thread with the entry ids. Anything outside your authority goes to Ed as an approval request through the usual path; no status notes to Ed.`,
    ``, `Tessa`].join('\n');
}

const escHtml = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

/** Forward one message from Tessa's mailbox to Kat (attachments travel with it; Tessa's signature once). */
async function forwardToKat(graphSend, graphId, comment) {
  const r = await graphSend.forwardAs({ from: graphSend.TESSA_MAILBOX, sourceGraphId: graphId, to: graphSend.KAT_MAILBOX, text: comment });
  if (!r || !r.sent) throw new Error(`forward not sent${r && r.reason ? `: ${r.reason}` : ''}`);
  return r;
}

/**
 * Hand accounting work from Tessa to Kat as a tracked work request. Never emails Ed.
 * source: { graphId? (a message in Tessa's mailbox, forwarded with its attachments), subject, documents?, records? }
 * -> { objective_id, created, message_id } | { error }
 */
async function handOff(supabase, { source = {}, community = null, summary, deps = {} } = {}) {
  if (!String(summary || '').trim()) return { error: 'summary required' };
  const gs = deps.graphSend || require('../email/graph_send');
  const documents = (source.documents || []).filter(Boolean).slice(0, 20);
  const text = noteToKat({ summary, community, documents });
  let sent;
  if (source.graphId) sent = await (deps.forward || ((id, c) => forwardToKat(gs, id, c)))(source.graphId, text);
  else {
    const subject = short(source.subject || `For Kat: ${summary}`, 200);
    sent = await (deps.send || ((m) => require('../onboarding/owner_authorization').graphSendTracked(gs, m)))({ from: gs.TESSA_MAILBOX, to: gs.KAT_MAILBOX, subject, text, html: `<div style="white-space:pre-wrap">${escHtml(text)}</div>` });
    sent = { ...sent, subject };
  }
  if (!sent || !sent.internetMessageId) return { error: 'the message to Kat has no identity; no request recorded' };
  const WR = deps.workRequests || require('./work_requests');
  const o = await WR.openRequest(supabase, { owner: 'kat', requester: { email: norm(gs.TESSA_MAILBOX), name: 'Tessa McCall', kind: 'teammate' }, channel: 'teammate',
    thread: { mailbox: gs.KAT_MAILBOX, internet_message_id: sent.internetMessageId, conversation_id: sent.conversationId || null, subject: sent.subject || source.subject || null },
    community, summary, records: { source: 'tessa_handoff', documents, ...(source.records || {}) } });
  if (o.error) return { error: o.error, message_id: sent.internetMessageId };
  return { objective_id: o.objective.id, created: o.created, message_id: sent.internetMessageId };
}

/**
 * Is this inbound message in Kat's mailbox a Tessa hand-off (an open request whose thread is this message)?
 * Used by lib/team/inbox_answer to accept Tessa as the requester. -> objective | null
 */
async function openHandoffFor(supabase, email) {
  const gs = require('../email/graph_send');
  if (!email || norm(email.sender_email) !== norm(gs.TESSA_MAILBOX) || !email.internet_message_id) return null;
  if (email.mailbox && norm(email.mailbox) !== norm(gs.KAT_MAILBOX)) return null;
  const { data, error } = await supabase.from('objectives').select('id, owner_persona, subject_refs').eq('subject_key', `request:kat:${email.internet_message_id}`).limit(1);
  if (error) { console.warn('[tessa_kat_handoff] lookup failed', JSON.stringify({ id: email.id, error: error.message })); return null; }
  const o = (data || [])[0];
  const req = o && o.subject_refs && o.subject_refs.request;
  return req && req.requester && norm(req.requester.email) === norm(gs.TESSA_MAILBOX) ? o : null;
}

/**
 * Kat's reply to Tessa in a hand-off thread (her confirmation, or her question): recorded on the request, filed in
 * Tessa's inbox, never drafted for Ed. -> { objective_id, state } | null when the message is not in a hand-off thread.
 */
async function onKatReply(supabase, { fromEmail, conversationId, subject = '', text = '' } = {}) {
  const gs = require('../email/graph_send');
  if (norm(fromEmail) !== norm(gs.KAT_MAILBOX) || !conversationId) return null;
  const { data, error } = await supabase.from('objectives').select('id, status, subject_refs').eq('owner_persona', 'kat').eq('subject_refs->request->>channel', 'teammate').eq('subject_refs->request->thread->>conversation_id', conversationId).limit(1);
  if (error) { console.warn('[tessa_kat_handoff] reply lookup failed', JSON.stringify({ conversationId, error: error.message })); return null; }
  const o = (data || [])[0];
  if (!o) return null;
  const req = o.subject_refs.request;
  const { error: e2 } = await supabase.from('objective_events').insert({ objective_id: o.id, actor: 'tessa', kind: 'message_in', summary: short(`Kat replied to Tessa (${req.state}): ${subject} ${text}`, 2000) });
  if (e2) console.warn('[tessa_kat_handoff] reply not recorded', JSON.stringify({ objective_id: o.id, error: e2.message }));
  return { objective_id: o.id, state: req.state };
}

module.exports = { onKatReply, classify, namesOf, noteToKat, forwardToKat, handOff, openHandoffFor, CUE };
