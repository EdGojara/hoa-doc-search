// ============================================================================
// lib/team/thread_context.js  (Ed 2026-11-28: "maintain the context of an ongoing
// conversation, including email threads and follow-up questions"; Ed 2026-12-01:
// "They must have access to the complete authorized email thread, To and Cc
// recipients, attachments and relevant correspondence.")
// ----------------------------------------------------------------------------
// The conversation for an inbound email, for every AI teammate's answer engine
// and drafter:
//
//   messages   the earlier messages of the same Microsoft 365 conversation
//              (email_messages.conversation_id, both directions), oldest first,
//              each with its new text, its recipients, its attachment names and
//              its date. Only from mailboxes the teammate may read
//              (lib/email/mailbox_access): never a staff personal mailbox.
//   current    THIS message's header (To, Cc) and its QUOTED HISTORY, parsed into
//              messages (From, Sent, To, Cc, Subject, text). Scar (12/1): Ed sent
//              Amanda a reply that quoted the whole NewFirst chain; the engine was
//              given only the two lines above the quote and told Ed the chain "has
//              not come through". De-duplicated against the stored messages and
//              against itself (a chain quoted twice is listed once).
//   render     renderThread(): one text block with every date absolute and its age
//              computed (lib/team/dates), the recipients on each message, and the
//              attachment names. Bounded (MAX_RENDER characters, oldest trimmed
//              first, with a note that it was trimmed).
//
// Bounded (MAX_MESSAGES stored, MAX_QUOTED parsed). A failed read is reported,
// never silently treated as "no earlier messages".
// ============================================================================

const MAX_MESSAGES = 10;
const MAX_QUOTED = 12;
const MAX_RENDER = 24000;
const QUOTE_RE = /^\s*(?:From:|On .+wrote:|-{2,}\s*Original Message|_{5,}|Sent from my|Get Outlook for)/im;
const R = require('../email/recipients');

/** PURE: the new text of a message, above its quoted thread, signature notices trimmed. */
function newText(body, max = 1500) {
  const b = String(body || '');
  const cut = b.search(QUOTE_RE);
  const top = (cut >= 0 ? b.slice(0, cut) : b).replace(/Confidentiality Notice:[\s\S]*$/i, '');
  return top.replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim().slice(0, max);
}

// Legal / confidentiality footers carry no request and swamp a long chain.
const FOOTER_RE = /(?:\*\*This material is proprietary[\s\S]*?\*\*|Confidentiality Notice:[^\n]*(?:\n(?!\n)[^\n]*)*|CONFIDENTIALITY NOTICE[^\n]*(?:\n(?!\n)[^\n]*)*)/g;
const clean = (t) => String(t || '').replace(/\r/g, '').replace(FOOTER_RE, '').replace(/https?:\/\/link\.edgepilot\.com\/\S+/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

// An Outlook / Gmail quoted-message header: "From: X\nSent: Y\nTo: Z\n[Cc: W\n]Subject: S".
const HEADER_RE = /^[ \t>]*From:[ \t]*(.+)\n(?:[ \t>]*(?:Sent|Date):[ \t]*(.+)\n)?(?:[ \t>]*To:[ \t]*(.*)\n)?(?:[ \t>]*Cc:[ \t]*(.*)\n)?(?:[ \t>]*Subject:[ \t]*(.*)\n)?/gim;
const WROTE_RE = /^[ \t>]*On (.+?),? (.+?) wrote:[ \t]*$/gim;

/** PURE: "Hess,Melody <MHess@newfirst.com>; Joel" -> [{ name, address }] */
function people(s) {
  const out = [];
  for (const part of String(s || '').split(/;|,(?=[^<>]*(?:<|$))(?![^<]*>)/)) {
    const p = part.trim(); if (!p) continue;
    const m = p.match(/^(.*?)\s*<\s*([^>\s]+@[^>\s]+)\s*>/) || p.match(/^(.*?)\(\s*([^)\s]+@[^)\s]+)\s*\)/);
    if (m) out.push({ name: m[1].replace(/["']/g, '').replace(/\(\s*[^)]*\)?\s*$/, '').trim() || null, address: m[2].toLowerCase() });
    else if (/@/.test(p)) out.push({ name: null, address: p.replace(/[<>]/g, '').trim().toLowerCase() });
    else out.push({ name: p.replace(/["']/g, '').trim(), address: null });
  }
  // "Hess,Melody" split on the comma above: rejoin "Last" + "First <addr>" pairs.
  const merged = [];
  for (let i = 0; i < out.length; i++) {
    const a = out[i]; const b = out[i + 1];
    if (a && !a.address && b && b.name && !/\s/.test(a.name || '') && (b.address || !/\s/.test(b.name))) { merged.push({ name: `${b.name} ${a.name}`.trim(), address: b.address || null }); i++; }
    else merged.push(a);
  }
  return merged.filter((p) => p.address || p.name);
}

/**
 * PURE: a message body -> { top, quoted: [{ from, sent, to, cc, subject, text }] }, oldest quote LAST
 * (as written). Each quoted text is cleaned of legal footers and cut at its own nested quote.
 */
function parseQuoted(body, { max = MAX_QUOTED } = {}) {
  const b = String(body || '').replace(/\r/g, '');
  const marks = [];
  let m;
  HEADER_RE.lastIndex = 0;
  while ((m = HEADER_RE.exec(b))) {
    if (!m[2] && !m[3] && !m[5]) continue;   // a bare "From:" line in prose is not a header
    marks.push({ index: m.index, end: m.index + m[0].length, from: people(m[1])[0] || { name: m[1].trim(), address: null }, sent: (m[2] || '').trim() || null, to: people(m[3]), cc: people(m[4]), subject: (m[5] || '').trim() || null });
  }
  WROTE_RE.lastIndex = 0;
  while ((m = WROTE_RE.exec(b))) marks.push({ index: m.index, end: m.index + m[0].length, from: people(m[2])[0] || { name: m[2].trim(), address: null }, sent: m[1].trim(), to: [], cc: [], subject: null });
  marks.sort((x, y) => x.index - y.index);
  const top = clean(marks.length ? b.slice(0, marks[0].index) : b);
  const quoted = [];
  for (let i = 0; i < marks.length && quoted.length < max; i++) {
    const k = marks[i];
    const text = clean(b.slice(k.end, i + 1 < marks.length ? marks[i + 1].index : b.length));
    quoted.push({ from: k.from, sent: k.sent, to: k.to, cc: k.cc, subject: k.subject, text });
  }
  return { top, quoted };
}

const sig = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 160);

/**
 * -> { messages: [{ when, from, direction, text, has_attachments, recipients, attachment_names }],
 *      attachment_sources: [...], current: { recipients, quoted: [...] }, dropped_unreadable, error? }
 * attachment_sources: the earlier INBOUND messages that carry attachments (newest first: { id, mailbox,
 * graph_id, has_attachments, when, from }), so a follow-up ("it is for <association>") is read with
 * the check attached to the first message (Ed 2026-11-28). Fetched by the existing Graph readers.
 * email = the inbound row (conversation_id, id, received_at, body_full, recipients / extracted.recipients).
 * persona = the teammate reading (mailbox access).
 */
async function loadThread(supabase, email, { max = MAX_MESSAGES, persona = null } = {}) {
  const current = currentOf(email);
  if (!supabase || !email || !email.conversation_id) return { messages: [], current };
  let q = supabase.from('email_messages').select('id, direction, sender_name, sender_email, mailbox, body_full, body_preview, received_at, has_attachments, graph_id, recipients, recipients_full:extracted->recipients, attachment_names:extracted->attachment_names')
    .eq('conversation_id', email.conversation_id);
  if (email.received_at) q = q.lt('received_at', email.received_at);
  const { data, error } = await q.order('received_at', { ascending: false }).limit(max);
  if (error) { console.warn('[thread_context] thread read failed', JSON.stringify({ conversation_id: email.conversation_id, error: error.message })); return { messages: [], current, error: error.message }; }
  const access = require('../email/mailbox_access');
  const who = persona || personaOfMailbox(email.mailbox);
  const all = (data || []).filter((r) => r.id !== email.id);
  const rows = all.filter((r) => access.canTeammateRead(who, r.mailbox)).sort((a, b) => String(a.received_at).localeCompare(String(b.received_at)));
  const messages = rows.map((r) => {
    const rec = R.ofRow(r);
    return { when: r.received_at, direction: r.direction, from: r.direction === 'outbound' ? `${r.mailbox || 'Bedrock'} (our reply)` : (r.sender_name || r.sender_email || 'sender'), from_address: r.sender_email || null,
      text: newText(r.body_full || r.body_preview), has_attachments: !!r.has_attachments || undefined, recipients: rec, attachment_names: Array.isArray(r.attachment_names) ? r.attachment_names : ((r.extracted && Array.isArray(r.extracted.attachment_names)) ? r.extracted.attachment_names : undefined) };
  }).filter((m) => m.text || m.has_attachments);
  // A quoted message already stored as its own row is listed once (the stored copy).
  const stored = new Set(messages.map((m) => sig(m.text)).filter(Boolean));
  current.quoted = current.quoted.filter((q2) => !stored.has(sig(q2.text)));
  return {
    messages,
    current,
    dropped_unreadable: all.length - rows.length || undefined,
    attachment_sources: rows.filter((r) => r.direction === 'inbound' && r.has_attachments && r.graph_id).reverse().map((r) => ({ id: r.id, mailbox: r.mailbox, graph_id: r.graph_id, has_attachments: true, when: r.received_at, from: r.sender_name || r.sender_email || 'sender' })),
  };
}

function personaOfMailbox(mailbox) {
  try { return require('./capabilities').inboxPersona(mailbox) || null; } catch (_) { return null; }
}

/** PURE: this message's header and quoted history (deduplicated within itself). */
function currentOf(email) {
  if (!email) return { recipients: { to: [], cc: [], bcc: [], complete: false }, quoted: [] };
  const p = parseQuoted(email.body_full || email.body_preview || '');
  const seen = new Set();
  const quoted = p.quoted.filter((q) => { const k = sig(q.text); if (!k || seen.has(k)) return false; seen.add(k); return true; });
  return { recipients: R.ofRow(email), attachment_names: Array.isArray(email.attachment_names) ? email.attachment_names : ((email.extracted && email.extracted.attachment_names) || undefined), quoted };
}

/** PURE: every person on the thread (this message's header, stored messages, quoted headers). */
function threadParticipants(email, thread) {
  const out = new Map();
  const add = (p) => { if (!p) return; const k = p.address || `name:${String(p.name || '').toLowerCase()}`; if (!k || k === 'name:') return; const was = out.get(k); out.set(k, { address: p.address || (was && was.address) || null, name: (was && was.name) || p.name || null }); };
  if (email) { add({ address: String(email.sender_email || '').toLowerCase() || null, name: email.sender_name || null }); }
  const cur = (thread && thread.current) || currentOf(email);
  for (const p of [...cur.recipients.to, ...cur.recipients.cc]) add(p);
  for (const q of cur.quoted || []) { add(q.from); for (const p of [...q.to, ...q.cc]) add(p); }
  for (const m of (thread && thread.messages) || []) { add({ address: m.from_address ? String(m.from_address).toLowerCase() : null, name: m.direction === 'outbound' ? null : m.from }); for (const p of [...((m.recipients && m.recipients.to) || []), ...((m.recipients && m.recipients.cc) || [])]) add(p); }
  // A name-only entry that matches an addressed person is the same person.
  const list = [...out.values()];
  return list.filter((p) => p.address || !list.some((o) => o.address && o.name && p.name && o.name.toLowerCase().includes(p.name.toLowerCase())));
}

/**
 * PURE: the conversation as one prompt block, every date absolute with its computed age, recipients and
 * attachment names on each message. email = the message now (its header + quoted history are included).
 */
function renderThread(thread, { email = null, now = new Date(), max = MAX_RENDER } = {}) {
  const D = require('./dates');
  const today = D.centralDay(now);
  const when = (w) => { const d = D.centralDay(w); return d ? `${d} (${D.ageText(D.daysBetween(d, today))})` : 'date not recorded'; };
  const sentDay = (s) => { const f = D.datesIn(s || '')[0]; return f ? `${s} = ${f.day} (${D.ageText(D.daysBetween(f.day, today))})` : (s || 'date not shown'); };
  const fmt = (ps) => (ps || []).map((p) => (p.name && p.address ? `${p.name} <${p.address}>` : p.address || p.name)).join(', ');
  const blocks = [];
  for (const m of (thread && thread.messages) || []) {
    blocks.push(`--- Earlier message, ${when(m.when)}\nFrom: ${m.from}\n${m.recipients ? R.headerLine(m.recipients) : ''}${m.attachment_names && m.attachment_names.length ? `\nAttachments: ${m.attachment_names.join(', ')}` : (m.has_attachments ? '\nAttachments: yes' : '')}\n${m.text}`);
  }
  const cur = (thread && thread.current) || currentOf(email);
  // Quoted history is written newest first; list it oldest first so the conversation reads in order.
  for (const q of [...(cur.quoted || [])].reverse()) {
    blocks.push(`--- Quoted in the message now (sent ${sentDay(q.sent)})\nFrom: ${fmt([q.from])}${q.to.length ? `\nTo: ${fmt(q.to)}` : ''}${q.cc.length ? `\nCc: ${fmt(q.cc)}` : ''}${q.subject ? `\nSubject: ${q.subject}` : ''}\n${q.text.slice(0, 6000)}`);
  }
  if (email) {
    blocks.push(`--- THE MESSAGE NOW, ${when(email.received_at || email.sent_at)}\nFrom: ${email.sender_name ? `${email.sender_name} <${email.sender_email}>` : email.sender_email}\n${R.headerLine(cur.recipients)}${cur.recipients.complete ? '' : ' (Cc not recorded for this message)'}${cur.attachment_names && cur.attachment_names.length ? `\nAttachments: ${cur.attachment_names.join(', ')}` : ''}\nSubject: ${email.subject || ''}\n${newText(email.body_full || email.body_preview, 4000)}`);
  }
  let out = blocks.join('\n\n');
  let trimmed = 0;
  while (out.length > max && blocks.length > 1) { blocks.shift(); trimmed++; out = blocks.join('\n\n'); }
  if (out.length > max) out = out.slice(out.length - max);
  return `${D.datesBlock({ now })}\n\n${trimmed ? `(${trimmed} oldest message(s) of a long conversation left out for length)\n\n` : ''}${out}`;
}

module.exports = { loadThread, newText, parseQuoted, currentOf, threadParticipants, renderThread, people, MAX_MESSAGES };
