// ============================================================================
// lib/acc/correspondence.js  (Ed 2026-11-29)
// ----------------------------------------------------------------------------
// THE CONVERSATION ON AN ACC CASE, as facts Annie writes from. Scar
// (CAN-ARC-2026-0003): a staff member forwarded the application with the note
// "The paint color this homeowner is using is Timid White from Behr." The review
// read only the PDF, so Annie asked the homeowner for the paint color. They
// replied that they had already sent it, and named it again; that reply had no
// attachment, so nothing re-reviewed the case and nobody answered them.
//
// caseConversation(supabase, dec) gathers, for one case:
//   staff_notes     the cover note of a staff member who forwarded the
//                   application (internal sender on the intake email)
//   requests        what Annie asked for (the request-for-information letter on
//                   the case, when that was the last thing sent)
//   replies         the homeowner's emails since the application, quoted
//                   history removed, newest last (deduplicated across mailboxes)
//   latest_reply, answered_request (the latest reply came after the request)
//   says_already_sent  the homeowner says they already submitted it
//   provided        what each source supplied (paint colors today; the item
//                   catalogue is lib/acc/annie_voice ITEM_TOPICS)
//   already_on_file what the request asked for that the file already had
//   submissions     the homeowner's portal application form(s) on this case
//                   (community_applications linked by acc_decision_id), so a
//                   re-review reads the typed form, not only the uploaded files
// contextBlock(conv) is the text the review engine reads; buildConversation()
// is the pure core (unit-tested in tests/test_acc_correspondence.js).
// Reads only; writes nothing.
// ============================================================================
const P = require('./paint_colors');
const V = require('./annie_voice');
const { stripQuoted } = require('../email/forward_hygiene');

const isInternal = (e) => /@(?:bedrocktx\.com|bedrocktxai\.com)$/i.test(String(e || ''));
const SAYS_ALREADY = /\b(?:already|did)\s+(?:\w+\s+){0,2}(?:submit\w*|sen[dt]\w*|provid\w*|includ\w*|attach\w*|gave|given|turn(?:ed)? in)\b|\b(?:was|were)\s+(?:included|attached|submitted)\s+with\b|\b(?:did|have|has)\s+(?:you|y'all|your team)\s+(?:\w+\s+){0,1}(?:receive|get|see|got)\b|\bi\s+(?:\w+\s+){0,1}(?:sent|emailed|attached|submitted|provided)\s+(?:\w+\s+){0,4}(?:before|earlier|previously|last\s+(?:week|time))\b/i;
const tms = (x) => (x ? Date.parse(x) : NaN);

function colorFacts(text, where, at) {
  return P.parseColorMentions(text).filter((m) => m.role !== 'existing').map((m) => ({
    item: 'paint color', value: `${m.brand} ${m.name || ''}${m.code ? ` (${m.code})` : ''}`.replace(/\s+/g, ' ').trim(), where, at, mention: m,
  }));
}

/**
 * Pure: messages -> conversation facts.
 * dec: the case row. messages: [{ id, internet_message_id, direction, sender_email, sender_name, received_at, body_full, body_preview, graph_id }]
 */
function buildConversation(dec, messages = [], submissions = []) {
  const known = new Set([dec.submitter_email, ...(dec.correspondent_emails || [])].filter(Boolean).map((e) => String(e).toLowerCase()));
  const intakeGid = String(dec.intake_source_ref || '').replace(/^email:/, '');
  const seen = new Set();
  const msgs = [...messages].sort((a, b) => tms(a.received_at) - tms(b.received_at)).filter((m) => {
    const k = m.internet_message_id || m.id; if (seen.has(k)) return false; seen.add(k); return true;
  });
  const staff_notes = []; const replies = [];
  for (const m of msgs) {
    const from = String(m.sender_email || '').toLowerCase();
    const text = stripQuoted(m.body_full || m.body_preview || '').replace(/\n{3,}/g, '\n\n').trim();
    if (!text || m.direction !== 'inbound') continue;
    if (isInternal(from) && (m.graph_id === intakeGid || tms(m.received_at) <= tms(dec.created_at) + 5 * 60 * 1000)) {
      staff_notes.push({ at: m.received_at, from: m.sender_name || from, text: text.slice(0, 1500), id: m.id });
    } else if (!isInternal(from) && known.has(from) && tms(m.received_at) >= tms(dec.created_at) - 60 * 1000 && m.graph_id !== intakeGid) {
      replies.push({ at: m.received_at, from: m.sender_name || from, email: from, text: text.slice(0, 3000), id: m.id,
        mailbox: m.mailbox || null, graph_id: m.graph_id || null, internet_message_id: m.internet_message_id || null, subject: m.subject || null,
        // It answers Annie: it quotes her message, or replies to her request's subject.
        quotes_annie: m.channel === 'portal' || /annie@bedrocktx\.com|Annie Reeves/i.test(String(m.body_full || '').slice(text.length)) || /more information needed/i.test(String(m.subject || '')) });
    }
  }
  // The request on the case is the last thing Annie sent (finalize writes it
  // when it is emailed). Its send time is not kept separately (updated_at moves
  // with any later write), so it carries no date here.
  const requests = [];
  if (dec.decision_type === 'request_more_info' && dec.letter_body) requests.push({ at: null, text: String(dec.letter_body) });
  // Once the decision letter is drafted over it, the request that went out is still the intake
  // review's letter, when the homeowner's reply shows it reached them (it quotes Annie or her subject).
  else if (dec.ai_recommendation === 'request_more_info' && dec.ai_letter_body && replies.some((r) => r.quotes_annie)) requests.push({ at: null, text: String(dec.ai_letter_body) });
  const lastRequest = requests[requests.length - 1] || null;
  const latest_reply = replies[replies.length - 1] || null;
  const answered_request = !!(latest_reply && lastRequest);
  const says_already_sent = !!(latest_reply && SAYS_ALREADY.test(latest_reply.text));

  const subs = (submissions || []).filter((x) => x && x.text).sort((a, b) => tms(a.at) - tms(b.at));
  const provided = [
    ...subs.flatMap((x) => colorFacts(x.text, 'application', x.at)),
    ...staff_notes.flatMap((n) => colorFacts(n.text, 'staff_note', n.at)),
    ...replies.flatMap((r) => colorFacts(r.text, 'reply', r.at)),
  ];
  // What the request asked for that the file already had BEFORE the request went out.
  const asked = lastRequest ? V.topicsIn(lastRequest.text) : [];
  // Staff notes and the application predate the request, so anything they
  // supplied that the request asked for was already on file.
  const already_on_file = provided.filter((p) => p.where !== 'reply' && asked.includes(p.item))
    .filter((p, i, a) => a.findIndex((x) => x.item === p.item) === i);
  return { staff_notes, requests, replies, latest_reply, answered_request, says_already_sent, provided, already_on_file, asked, submissions: subs };
}

// The portal form's typed fields as one plain line of facts.
function portalFormText(d) {
  d = d || {};
  const parts = [
    d.description || d.project_description ? `Description: ${d.description || d.project_description}` : null,
    d.color || d.colors ? `Color: ${d.color || d.colors}` : null,
    d.contractor ? `Contractor: ${d.contractor}` : null,
  ].filter(Boolean);
  return parts.join('. ').replace(/\s+/g, ' ').trim();
}

async function caseConversation(supabase, dec) {
  if (!supabase || !dec) return buildConversation(dec || {}, []);
  const known = [dec.submitter_email, ...(dec.correspondent_emails || [])].filter(Boolean).map((e) => String(e).toLowerCase());
  const intakeGid = String(dec.intake_source_ref || '').replace(/^email:/, '');
  const cols = 'id, mailbox, subject, internet_message_id, direction, sender_email, sender_name, received_at, body_full, body_preview, graph_id, conversation_id';
  const reads = [];
  if (intakeGid) reads.push(supabase.from('email_messages').select(cols).eq('graph_id', intakeGid).limit(5));
  if (dec.conversation_id) reads.push(supabase.from('email_messages').select(cols).eq('conversation_id', dec.conversation_id).order('received_at', { ascending: true }).limit(50));
  if (known.length) {
    reads.push(supabase.from('email_messages').select(cols).in('sender_email', known).gte('received_at', new Date(tms(dec.created_at) - 60 * 1000).toISOString())
      .order('received_at', { ascending: true }).limit(50));
  }
  const out = [];
  for (const r of await Promise.all(reads)) {
    if (r.error) { console.warn('[acc correspondence] read failed:', r.error.message); continue; }
    out.push(...(r.data || []));
  }
  // The homeowner's portal form(s) on this case (lib/acc/portal_intake links them).
  const submissions = [];
  if (dec.id) {
    const { data: apps, error } = await supabase.from('community_applications')
      .select('id, application_data, submitted_at').eq('acc_decision_id', dec.id).order('submitted_at', { ascending: true }).limit(20);
    if (error) console.warn('[acc correspondence] portal submissions not read:', error.message);
    for (const a of apps || []) {
      const t = portalFormText(a.application_data);
      if (t) submissions.push({ at: a.submitted_at, text: t, id: a.id });
    }
  }
  // A homeowner who owns more than one lot may write about another case: keep
  // their messages only when they are in this case's thread, quote it, or name
  // nothing else (the matcher already linked them to this case).
  // Portal thread messages; one that is the copy of an email already read here is counted once.
  const emailIds = new Set(out.map((m) => m.id));
  out.push(...(await threadMessagesFor(supabase, dec)).filter((p) => !p.email_row_id || !emailIds.has(p.email_row_id)));
  return buildConversation(dec, out, submissions);
}

// The homeowner's replies on the application's portal thread (lib/acc/case_thread,
// lib/comms/threads), shaped like email rows so one reader serves both rails. A
// thread message that arrived as an email carries that email's row id
// (messages.email_message_id) and is de-duplicated with it. Before the shared thread columns exist this reads nothing.
async function threadMessagesFor(supabase, dec) {
  if (!dec || !dec.id) return [];
  const { data: threads, error } = await supabase.from('homeowner_threads').select('id')
    .eq('related_type', 'acc_decision').eq('related_id', dec.id).limit(10);
  if (error) {
    if (!/related_type|related_id|does not exist|schema cache/i.test(error.message || '')) console.warn('[acc correspondence] thread read failed:', error.message);
    return [];
  }
  if (!threads || !threads.length) return [];
  const { data: rows, error: mErr } = await supabase.from('messages')
    .select('id, thread_id, direction, sender_type, sender_display_name, body_text, created_at, email_message_id')
    .in('thread_id', threads.map((t) => t.id)).eq('direction', 'inbound').eq('sender_type', 'homeowner')
    .order('created_at', { ascending: true }).limit(100);
  if (mErr) { console.warn('[acc correspondence] thread messages read failed:', mErr.message); return []; }
  return portalRowsAsEmail(dec, rows || []);
}

function portalRowsAsEmail(dec, rows) {
  return rows.map((m) => ({
    id: m.id, mailbox: 'portal', channel: 'portal', subject: null,
    internet_message_id: `portal:${m.id}`, email_row_id: m.email_message_id || null,
    direction: 'inbound', sender_email: String(dec.submitter_email || '').toLowerCase() || null,
    sender_name: m.sender_display_name || 'Homeowner (portal)', received_at: m.created_at,
    body_full: m.body_text || '', body_preview: null, graph_id: null, conversation_id: null,
  }));
}

const fmt = (iso) => (iso ? new Date(iso).toLocaleDateString('en-US', { timeZone: 'America/Chicago', year: 'numeric', month: 'long', day: 'numeric' }) : 'date unknown');
const quote = (t, n = 700) => `"${String(t || '').replace(/\s+/g, ' ').trim().slice(0, n)}"`;

/** The conversation as review context. '' when there is nothing beyond the application. */
function contextBlock(conv) {
  const subs = (conv && conv.submissions) || [];
  if (!conv || (!conv.staff_notes.length && !conv.replies.length && !conv.requests.length && !subs.length)) return '';
  const L = ['CONVERSATION ON THIS APPLICATION (facts; read before deciding or writing):'];
  for (const x of subs) L.push(`- ${fmt(x.at)}: the homeowner submitted the application form in the portal: ${quote(x.text, 900)}`);
  for (const n of conv.staff_notes) L.push(`- ${fmt(n.at)}: a Bedrock staff member (${n.from}) passed the application along with this note: ${quote(n.text, 400)}`);
  for (const r of conv.requests) L.push(`- ${r.at ? fmt(r.at) + ': ' : 'Then '}Annie asked the homeowner for more information: ${quote(r.text, 600)}`);
  for (const r of conv.replies) L.push(`- ${fmt(r.at)}: the homeowner replied: ${quote(r.text)}`);
  if (conv.already_on_file.length) {
    L.push(`- Already on file when Annie asked: ${conv.already_on_file.map((f) => `${f.item} (${f.value}, from the ${f.where === 'staff_note' ? 'staff note that came with the application' : 'application'})`).join('; ')}. The request should not have asked for it.`);
  }
  if (conv.says_already_sent) L.push(`- The homeowner says they already provided it.${conv.already_on_file.length ? ' The file confirms that.' : ' Check the documents before saying otherwise.'}`);
  L.push('HOW TO USE THIS: treat what the homeowner and staff provided as part of the application. Do not request anything listed as provided or on file. If the information now answers the request, say so and decide the application.');
  if (conv.answered_request) {
    L.push(`In the homeowner letter: open by thanking them for their reply and acknowledging what they told you, specifically.${conv.says_already_sent && conv.already_on_file.length ? ' Say plainly that they were right that it had already been provided, and apologize once for asking again.' : ''} Keep it natural, never a stock phrase.`);
  }
  return L.join('\n');
}

/**
 * At intake, before a case exists: the email that brought the application in.
 * A staff member's cover note ("The paint color this homeowner is using is
 * Timid White from Behr") or the homeowner's own message is part of the
 * application. '' when there is no text beyond the attachments.
 */
function intakeContext(email) {
  const text = stripQuoted((email && (email.body_full || email.body_preview)) || '').replace(/\n{3,}/g, '\n\n').trim();
  if (!text || text.length < 8) return '';
  const who = isInternal(email.sender_email) ? `a Bedrock staff member (${email.sender_name || email.sender_email}) passed the application along with this note`
    : 'the homeowner wrote, with the application attached';
  return `CONVERSATION ON THIS APPLICATION (facts; read before deciding or writing):\n- ${fmt(email.received_at)}: ${who}: ${quote(text, 900)}\nHOW TO USE THIS: what this message says is part of the application (for example a paint brand and color named here is the color specification). Do not request anything it already provides.`;
}

/** Every text that describes the application, for evidence parsing (paint colors etc.). */
function evidenceTexts(conv) {
  if (!conv) return [];
  return [...(conv.submissions || []).map((x) => x.text), ...conv.staff_notes.map((n) => n.text), ...conv.replies.map((r) => r.text)];
}

module.exports = { threadMessagesFor, portalRowsAsEmail, caseConversation, buildConversation, contextBlock, intakeContext, evidenceTexts, portalFormText, SAYS_ALREADY };
