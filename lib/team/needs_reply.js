// ============================================================================
// lib/team/needs_reply.js  (Ed 2026-12-02: no unnecessary or duplicate replies on older email)
// ----------------------------------------------------------------------------
// Ed: "I authorize Reese to automatically send appropriate routine replies to staff on older emails after she reviews
// the complete correspondence and Amanda verifies any completion claims. Before responding, Reese must determine whether
// the matter is still outstanding, has already been addressed or requires a response. Do not send unnecessary or
// duplicate replies simply because an older email is in her backlog."
//
// threadFacts   the COMPLETE correspondence on a message, across every mailbox: the same conversation, copies of the
//               same message (internet message id) and the same subject in the same association near the date; plus
//               the replies already sent (email_messages outbound, outbound_email_drafts sent).
// classify      PURE. -> { decision: 'outstanding' | 'already_addressed' | 'no_response_needed', reason, corrections }
//   1. a reply in the thread stated a completion the records do not back (a false prior claim, e.g. "Reese has applied
//      the check" when nothing was posted): OUTSTANDING, the reply corrects it. A false claim made to the requester is
//      corrected whatever else is true.
//   2. a later message from Reese's mailbox in the same thread is still waiting: this older one is superseded (the one
//      reply goes on the latest message) -> already_addressed.
//   3. Reese was only copied, the sender is an AI teammate or an automatic message, or the message asks nothing
//      -> no_response_needed.
//   4. a reply to this ask has already been sent in the thread (by Reese, Amanda or a person) and the requester has not
//      written since -> already_addressed.
//   5. otherwise -> outstanding.
// Only 'outstanding' may produce a reply. The work itself (prepare, file, track) is done whatever the decision.
// ============================================================================
const INTERNAL = /@(bedrocktx\.com|bedrocktxai\.com)$/i;
const norm = (a) => String(a || '').trim().toLowerCase();
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const subjectKey = (s) => String(s || '').replace(/^(\s*(re|fw|fwd)\s*:\s*)+/i, '').trim().toLowerCase();
// A request or question: something the sender asks to be done or answered.
const ASKS = /\?|\b(please|pls|can you|could you|would you|need|needs|add|apply|process|record|update|send|let me know|confirm|review|file|post|deposit|handle|check on|follow up)\b/i;
const AUTO = /^(automatic reply|auto(matic)?[- ]?reply|out of (the )?office|undeliverable|delivery (status )?notification)\b/i;

/** Every message on the thread, any mailbox, plus the replies already sent. Bounded reads. */
async function threadFacts(supabase, email, { days = 30 } = {}) {
  const sel = 'id, mailbox, direction, sender_email, sender_name, subject, body_full, body_preview, received_at, sent_at, internet_message_id, conversation_id, community_id, extracted';
  const rows = new Map();
  const add = (list) => { for (const r of list || []) rows.set(r.id, r); };
  if (email.conversation_id) { const { data, error } = await supabase.from('email_messages').select(sel).eq('conversation_id', email.conversation_id).order('received_at', { ascending: true }).limit(60); if (error) throw new Error(`thread: ${error.message}`); add(data); }
  if (email.internet_message_id) { const { data, error } = await supabase.from('email_messages').select(sel).eq('internet_message_id', email.internet_message_id).limit(20); if (error) throw new Error(`copies: ${error.message}`); add(data); }
  // Copies in other mailboxes carry their own conversation ids: the same subject in the same association near the date.
  if (email.subject && email.community_id && email.received_at) {
    const from = new Date(Date.parse(email.received_at) - 2 * 86400000).toISOString();
    const to = new Date(Date.parse(email.received_at) + days * 86400000).toISOString();
    const { data, error } = await supabase.from('email_messages').select(sel).eq('community_id', email.community_id).gte('received_at', from).lte('received_at', to).ilike('subject', `%${subjectKey(email.subject).replace(/[%_]/g, ' ').slice(0, 120)}%`).order('received_at', { ascending: true }).limit(60);
    if (error) throw new Error(`same subject: ${error.message}`);
    add((data || []).filter((r) => subjectKey(r.subject) === subjectKey(email.subject)));
  }
  const messages = [...rows.values()].sort((a, b) => String(a.received_at || a.sent_at || '').localeCompare(String(b.received_at || b.sent_at || '')));
  const ids = messages.map((m) => m.id);
  let drafts = [];
  if (ids.length) {
    const { data, error } = await supabase.from('outbound_email_drafts').select('id, persona, from_mailbox, to_email, body_text, sent_at, status, inbound_email_id, conversation_id, draft_kind').in('inbound_email_id', ids).eq('status', 'sent').limit(40);
    if (error) throw new Error(`sent drafts: ${error.message}`);
    drafts = data || [];
  }
  return { messages, sent_drafts: drafts };
}

/** PURE: the replies already sent on the thread after `email`, from any mailbox (teammate or person). */
function repliesAfter(email, facts) {
  const at = String(email.received_at || '');
  const requester = norm(email.sender_email);
  const seen = new Set(); const out = [];
  for (const m of facts.messages || []) {
    const when = String(m.received_at || m.sent_at || '');
    if (!when || when <= at || m.id === email.id) continue;
    const from = norm(m.sender_email);
    const ours = m.direction === 'outbound' || (INTERNAL.test(from) && from !== requester);
    if (!ours) continue;
    const key = m.internet_message_id || m.id;
    if (seen.has(key)) continue; seen.add(key);
    out.push({ id: m.id, at: when, by: from || m.mailbox, body: m.body_full || m.body_preview || '' });
  }
  for (const d of facts.sent_drafts || []) {
    const when = String(d.sent_at || '');
    if (when && when <= at) continue;
    out.push({ id: d.id, at: when || at, by: d.from_mailbox || d.persona, body: d.body_text || '', draft: true });
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

/**
 * PURE. email: the backlog row. facts: threadFacts(). evidence: record lines with identifiers (what is actually on file).
 * reeseMailbox: her address. aiMailboxes: Set of AI teammate addresses.
 */
function classify({ email, facts, evidence = '', reeseMailbox, aiMailboxes = new Set() } = {}) {
  const requester = norm(email.sender_email);
  const replies = repliesAfter(email, facts || {});
  // 1. A false completion claim already made in the thread is corrected.
  const CC = require('./completion_claims');
  const corrections = [];
  for (const r of replies) for (const u of CC.unverifiedClaims(r.body, evidence)) corrections.push({ reply_id: r.id, by: r.by, claim: u });
  // 2. Only the latest message from Reese's mailbox in the thread is answered (one reply per thread, never one per row).
  const mine = (facts.messages || []).filter((m) => norm(m.mailbox) === norm(reeseMailbox) && m.direction === 'inbound');
  const later = mine.filter((m) => String(m.received_at || '') > String(email.received_at || '') && m.id !== email.id);
  if (later.length) return { decision: 'already_addressed', reason: `superseded by the later message ${later[later.length - 1].id} in the same thread; the one reply goes there`, corrections, replies: replies.map((r) => r.id) };
  if (corrections.length) return { decision: 'outstanding', reason: `a reply in this thread stated a completion the records do not show (${short(corrections[0].claim, 240)}); it must be corrected`, corrections, replies: replies.map((r) => r.id) };
  // 3. Nothing is asked of Reese.
  const rec = require('../email/recipients').ofRow(email);
  const onTo = rec.to.some((p) => norm(p.address) === norm(reeseMailbox)) || norm(email.mailbox) === norm(reeseMailbox) && !rec.complete;
  if ((email.extracted && email.extracted.cc_copy) || (rec.complete && !onTo)) return { decision: 'no_response_needed', reason: 'Reese was only copied on this message', corrections, replies: replies.map((r) => r.id) };
  if (aiMailboxes.has(requester)) return { decision: 'no_response_needed', reason: 'the sender is an AI teammate; nothing is owed to it by email', corrections, replies: replies.map((r) => r.id) };
  if (AUTO.test(String(email.subject || '').trim())) return { decision: 'no_response_needed', reason: 'automatic message', corrections, replies: replies.map((r) => r.id) };
  let text = email.body_full || email.body_preview || '';
  try { text = require('./thread_context').newText(text, 4000) || text; } catch (_) { /* the whole body */ }
  if (!ASKS.test(`${text}`)) return { decision: 'no_response_needed', reason: 'informational: the message asks nothing of Reese', corrections, replies: replies.map((r) => r.id) };
  // 4. Already answered and nothing new since.
  if (replies.length) {
    const last = replies[replies.length - 1];
    const newer = (facts.messages || []).some((m) => norm(m.sender_email) === requester && String(m.received_at || '') > last.at && m.id !== email.id);
    if (!newer) return { decision: 'already_addressed', reason: `a reply to this ask was already sent on ${String(last.at).slice(0, 16)} by ${last.by} (${last.id}) and nothing new has come from ${email.sender_email} since`, corrections, replies: replies.map((r) => r.id) };
  }
  return { decision: 'outstanding', reason: replies.length ? 'the requester wrote again after the last reply' : 'no reply has been sent on this request', corrections, replies: replies.map((r) => r.id) };
}

module.exports = { threadFacts, repliesAfter, classify, subjectKey, ASKS };
