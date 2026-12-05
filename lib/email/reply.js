// ============================================================================
// lib/email/reply.js  (Ed 2026-11-29)
// ----------------------------------------------------------------------------
// ONE native reply capability for every AI teammate. Ed: replies continue the
// conversation (the homeowner's own thread, quoted history, subject, recipients),
// never a new email thread, with the same protections everywhere.
//
// The engine is the receipt engine that already carries Amanda's and every
// teammate's automatic replies (lib/amanda/auto_reply, one instance per persona
// mailbox): createReply / createReplyAll on the original message in the
// teammate's own mailbox, a claim per logical send (outbound_email_drafts,
// unique source_email_ref), write-ahead before /send, Sent Items verification,
// recovery by the draft's ownership marker (never a second send), and the
// correspondence recorded on the inbound's record. This file is the entry point
// modules call; it adds no second mechanism.
//
//   reply({ persona, inbound, body, key, attachments, related, replyAll })
//     persona      'annie' | 'amanda' | 'kat' | ... (the teammate's own mailbox)
//     inbound      the email_messages row being answered (internet_message_id,
//                  sender_email, subject, conversation_id); the source is found in
//                  the teammate's mailbox by its internetMessageId at send time
//     key          the logical send ('acc_decision:<case id>'): the same key never
//                  sends twice, after a crash, a retry or a second caller
//     attachments  [{ name, storage_path, mime }]: loaded from storage; a reply that
//                  cannot carry every file is not sent (fail closed)
//     related      { type, id, authority }: the entity the correspondence belongs to;
//                  'acc_decision' also runs the ACC decision-authority guard
//   -> { receipt_id, status: 'sent'|'unverified'|'send_requested'|'failed'|..., existing?, last_error? }
//
//   sent(result)  true when Graph accepted the send (or it was already sent)
//   replyTarget(supabase, mailbox, conversation)  the homeowner's latest message
//                  present in that mailbox, or null
// ============================================================================
const AR = require('../amanda/auto_reply');

const _all = new Map();
function engineFor(persona, { replyAll = false } = {}) {
  const k = `${persona}|${replyAll ? 'all' : 'one'}`;
  if (!_all.has(k)) {
    if (!replyAll) _all.set(k, AR.getAutoReplyFor(persona));
    else {
      const gs = require('./graph_send');
      _all.set(k, AR.createAutoReply({ mailbox: gs.personaMailbox(persona), persona, replyAll: true,
        buildEmail: (t, c) => require('./persona_signature').buildPersonaEmail(persona, t, c, '') }));
    }
  }
  return _all.get(k);
}

async function reply({ persona, inbound, body, key, attachments = [], related = null, replyAll = false, communityName = null, communityId = null, subject = null, reason = null, engine = null, cc = [] }) {
  if (!persona) throw new Error('persona_required');
  const e = engine || engineFor(persona, { replyAll });
  return e.sendDirect({ inbound, body, claimSuffix: key, attachments, related, communityName, communityId, subject, reason, cc });
}

const SENT_STATES = ['sent', 'unverified', 'send_requested'];
function sent(r) { return !!(r && SENT_STATES.includes(r.status)); }

/**
 * The message to reply to: the newest inbound email of the conversation that reached the
 * teammate's mailbox (by its stable internetMessageId). conversation: lib/acc/correspondence.
 */
async function replyTarget(supabase, mailbox, conversation) {
  const latest = conversation && conversation.latest_reply;
  if (!latest || !latest.internet_message_id) return null;
  const { data, error } = await supabase.from('email_messages').select('id, mailbox, internet_message_id, sender_email, sender_name, subject, conversation_id, graph_id')
    .eq('internet_message_id', latest.internet_message_id).eq('direction', 'inbound').limit(5);
  if (error) { console.warn('[reply] reply target lookup failed:', error.message); return null; }
  const rows = data || [];
  return rows.find((r) => String(r.mailbox || '').toLowerCase() === String(mailbox || '').toLowerCase()) || null;
}

module.exports = { reply, sent, replyTarget, engineFor, SENT_STATES };
