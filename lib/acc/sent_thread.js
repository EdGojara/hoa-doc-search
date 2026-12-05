// ============================================================================
// lib/acc/sent_thread.js  (Ed 2026-12-05)
// ----------------------------------------------------------------------------
// A REPLY TO ANNIE FINDS ITS CASE WITHOUT A CASE NUMBER. Annie's homeowner emails
// no longer carry the internal reference (WAT-ARC-2026-0070 and the like): the
// homeowner sees the property address and the project. Until now a body-only
// reply to a receipt, or to a decision that started its own email, was filed by
// the number in "RE: ... (XXX-ARC-2026-0001)". Without the number it would match
// only by sender and address.
//
// So every email Annie sends about a case records its conversation on the case:
// 'conv:<thread key>' in acc_decisions.source_email_refs. A reply in that
// conversation (any mailbox: the key is the mailbox-independent tail of the
// Graph conversation id) matches the case on the thread signal, open
// (match_open_application) or decided (match_decided).
//
// No new table or column: source_email_refs already lists the messages that
// belong to a case, and every reader of it looks up 'email:'/'msg:' keys only,
// so a 'conv:' key changes nothing else. It is not a protected column of a
// finalized decision (migration 480), so a decided case can take it.
// Best effort: a failed link never fails a send that went out.
// ============================================================================

// Mailbox-independent conversation key: the tail of the Graph conversation id.
// Microsoft gives each mailbox its own conversation id; the last 17 bytes are the
// conversation itself, so info@ and annie@ copies of one thread compare equal.
function threadKey(conversationId) {
  const s = String(conversationId || '').trim();
  return s.length >= 40 ? s.slice(-24) : null;
}

function convRef(conversationId) {
  const k = threadKey(conversationId);
  return k ? 'conv:' + k : null;
}

async function linkSentConversation(supabase, { decisionId, conversationId }) {
  const ref = convRef(conversationId);
  if (!decisionId || !ref) return { ok: false, skipped: true };
  try {
    const { data, error } = await supabase.from('acc_decisions').select('source_email_refs').eq('id', decisionId).maybeSingle();
    if (error) return { ok: false, reason: error.message };
    if (!data) return { ok: false, reason: 'case not found' };
    const refs = Array.isArray(data.source_email_refs) ? data.source_email_refs : [];
    if (refs.includes(ref)) return { ok: true, unchanged: true };
    const { error: uErr } = await supabase.from('acc_decisions').update({ source_email_refs: [...refs, ref] }).eq('id', decisionId);
    if (uErr) return { ok: false, reason: uErr.message };
    return { ok: true, ref };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

module.exports = { threadKey, convRef, linkSentConversation };
