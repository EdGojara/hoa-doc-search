// ============================================================================
// lib/team/thread_context.js  (Ed 2026-11-28: "maintain the context of an ongoing
// conversation, including email threads and follow-up questions")
// ----------------------------------------------------------------------------
// The conversation so far for an inbound email: the earlier messages of the same
// Microsoft 365 conversation (email_messages.conversation_id, both directions:
// the questions and the replies that went out), oldest first, each cut to the
// new text above its quoted history. Fed to the shared answer engine so a
// follow-up ("what about 2024?") is read against the question it follows.
//
// Bounded (MAX_MESSAGES, explicit limit). A failed read is reported, never
// silently treated as "no earlier messages".
// ============================================================================

const MAX_MESSAGES = 10;
const QUOTE_RE = /^\s*(?:From:|On .+wrote:|-{2,}\s*Original Message|_{5,}|Sent from my|Get Outlook for)/im;

/** PURE: the new text of a message, above its quoted thread, signature notices trimmed. */
function newText(body, max = 1500) {
  const b = String(body || '');
  const cut = b.search(QUOTE_RE);
  const top = (cut >= 0 ? b.slice(0, cut) : b).replace(/Confidentiality Notice:[\s\S]*$/i, '');
  return top.replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim().slice(0, max);
}

/**
 * -> { messages: [{ when, from, direction, text, has_attachments }], attachment_sources: [...], error? }
 * attachment_sources: the earlier INBOUND messages that carry attachments (newest first: { id, mailbox,
 * graph_id, has_attachments, when, from }), so a follow-up ("it is for <association>") is read with
 * the check attached to the first message (Ed 2026-11-28). Fetched by the existing Graph readers.
 * email = the inbound row (conversation_id, id, received_at).
 */
async function loadThread(supabase, email, { max = MAX_MESSAGES } = {}) {
  if (!supabase || !email || !email.conversation_id) return { messages: [] };
  let q = supabase.from('email_messages').select('id, direction, sender_name, sender_email, mailbox, body_full, body_preview, received_at, has_attachments, graph_id')
    .eq('conversation_id', email.conversation_id);
  if (email.received_at) q = q.lt('received_at', email.received_at);
  const { data, error } = await q.order('received_at', { ascending: false }).limit(max);
  if (error) { console.warn('[thread_context] thread read failed', JSON.stringify({ conversation_id: email.conversation_id, error: error.message })); return { messages: [], error: error.message }; }
  const rows = (data || []).filter((r) => r.id !== email.id).sort((a, b) => String(a.received_at).localeCompare(String(b.received_at)));
  return {
    messages: rows.map((r) => ({ when: r.received_at, direction: r.direction, from: r.direction === 'outbound' ? `${r.mailbox || 'Bedrock'} (our reply)` : (r.sender_name || r.sender_email || 'sender'), text: newText(r.body_full || r.body_preview), has_attachments: !!r.has_attachments || undefined })).filter((m) => m.text || m.has_attachments),
    attachment_sources: rows.filter((r) => r.direction === 'inbound' && r.has_attachments && r.graph_id).reverse().map((r) => ({ id: r.id, mailbox: r.mailbox, graph_id: r.graph_id, has_attachments: true, when: r.received_at, from: r.sender_name || r.sender_email || 'sender' })),
  };
}

module.exports = { loadThread, newText, MAX_MESSAGES };
