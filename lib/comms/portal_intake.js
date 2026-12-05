// ============================================================================
// lib/comms/portal_intake.js  (Ed Gojara 2026-12-04: portal submissions enter the
// internal workflow directly, never by an email that may or may not be ingested)
// ----------------------------------------------------------------------------
// A homeowner's portal message, and a visitor's request for a person in Claire's
// portal chat, used to reach Bedrock only as a Resend email to info@. Ingest files
// mail from a no-reply sender as dismissed (lib/email/graph_ingest.js _ownAutomated),
// so those requests could disappear without anyone seeing them.
//
// Now each one is written straight into the Communications hub (email_messages, the
// hub's one record of correspondence) as a work item for its teammate, and Amanda's
// existing oversight tracks it (lib/team/held_replies kind 'portal': an objective
// owned by the teammate, accountable Amanda, due the next business day; the sweep in
// her scheduled oversight job raises it when it is late). Nothing polls.
//
// Row shape: mailbox 'portal' (the channel; there is no Microsoft 365 message),
// conversation_id 'portal-thread:<homeowner_threads.id>' (the hub's thread view and
// the held-item settle check group by it), internet_message_id
// 'portal-message:<messages.id>' (idempotent), resolved contact / property /
// community taken from the signed-in portal session (verified, so confidence high).
//
// Cost (Ed 2026-12-04, on demand): a NEW conversation is classified once by the
// routed triage model; a reply on an existing conversation reuses the first
// message's classification and teammate, no model call. A model outage falls back to
// the heuristic classifier inside classifyAndExtract, so intake never fails on AI.
//
// Fail closed: any error throws. The caller tells the homeowner the message was not
// sent and undoes the portal row, so nothing is ever accepted and then lost.
// ============================================================================

const PORTAL_MAILBOX = 'portal';
const threadConversationId = (threadId) => `portal-thread:${threadId}`;
const messageRef = (messageId) => `portal-message:${messageId}`;
const chatConversationId = (sessionId) => `claire-chat:${sessionId}`;
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);

/** PURE: the hub row for one portal message. */
function buildRow({ threadId, messageId, sender, subject, body, communityId, propertyId, contactId, channel = 'portal', isReply = false, attachments = [], now = new Date() }) {
  if (!threadId || !messageId) throw new Error('thread and message ids are required');
  const text = String(body || '');
  return {
    mailbox: PORTAL_MAILBOX,
    graph_id: null,
    internet_message_id: messageRef(messageId),
    conversation_id: threadConversationId(threadId),
    direction: 'inbound',
    sender_email: sender && sender.email ? String(sender.email).toLowerCase() : null,
    sender_name: (sender && sender.name) || null,
    subject: `${isReply ? 'Re: ' : ''}${short(subject, 240) || '(no subject)'}`,
    body_preview: short(text, 255),
    body_full: text,
    received_at: now.toISOString(),
    has_attachments: (attachments || []).length > 0,
    community_id: communityId || null,
    resolved_contact_id: contactId || null,
    resolved_property_id: propertyId || null,
    resolution_confidence: contactId && propertyId ? 'high' : (propertyId ? 'medium' : 'low'),
    resolution_candidates: [],
    triage_status: 'needs_review',
    priority: 'normal',
    record_ownership: 'association_record',
    extracted: { channel, portal_thread_id: threadId, portal_message_id: messageId, is_reply: !!isReply, verified_by: 'portal_session', ...((attachments || []).length ? { attachment_names: attachments.map((a) => a.filename) } : {}) },
  };
}

async function sameThreadFirst(supabase, threadId) {
  const { data, error } = await supabase.from('email_messages')
    .select('id, classification, classification_confidence, persona, ai_summary, priority')
    .eq('mailbox', PORTAL_MAILBOX).eq('conversation_id', threadConversationId(threadId))
    .order('received_at', { ascending: true }).limit(1);
  if (error) throw new Error(`thread lookup failed: ${error.message}`);
  return (data || [])[0] || null;
}

/**
 * Record one inbound portal message in the hub and open Amanda's tracked item.
 * -> { email_id, persona, classification, objective_id }. Throws on failure.
 */
async function recordPortalMessage(supabase, { threadId, messageId, sender, subject, body, communityId, propertyId, contactId, isReply = false, attachments = [], deps = {} }) {
  const row = buildRow({ threadId, messageId, sender, subject, body, communityId, propertyId, contactId, isReply, attachments });

  // Idempotent: the same portal message is never recorded twice.
  const { data: had, error: hadErr } = await supabase.from('email_messages').select('id, persona, classification')
    .eq('mailbox', PORTAL_MAILBOX).eq('internet_message_id', row.internet_message_id).limit(1);
  if (hadErr) throw new Error(`duplicate check failed: ${hadErr.message}`);
  if (had && had[0]) return { email_id: had[0].id, persona: had[0].persona, classification: had[0].classification, existing: true };

  const first = isReply ? await sameThreadFirst(supabase, threadId) : null;
  if (first) {
    row.classification = first.classification;
    row.classification_confidence = first.classification_confidence;
    row.persona = first.persona;
    row.ai_summary = `Reply in the portal conversation "${short(subject, 120)}".`;
  } else {
    const classify = deps.classify || require('../email/triage').classifyAndExtract;
    const run = () => classify({ sender_email: row.sender_email, sender_name: row.sender_name, subject: row.subject, body_full: row.body_full });
    let ex;
    try {
      ex = await require('../ai/router').withAttribution({ persona: 'claire', function: 'portal_intake.classify', community_id: communityId || null }, run);
    } catch (e) {
      console.warn('[portal_intake] classification failed, heuristic used:', e.message);
      ex = { classification: 'homeowner_request', classification_confidence: 'low', priority: 'normal', summary: row.subject };
    }
    // A homeowner signed in to the portal is never spam or a vendor, whatever the text says.
    const cls = !ex || ex.is_spam || /^(spam|vendor_|internal$)/.test(String(ex.classification || '')) || ex.classification === 'other' ? 'homeowner_request' : ex.classification;
    row.classification = cls;
    row.classification_confidence = (ex && ex.classification_confidence) || 'low';
    row.ai_summary = short((ex && (ex.summary || ex.requested_action)) || row.subject, 500);
    row.priority = (ex && ['low', 'normal', 'high'].includes(ex.priority)) ? ex.priority : 'normal';
    row.extracted = { ...row.extracted, classification: { requested_action: (ex && ex.requested_action) || '', fallback: !!(ex && ex._fallback) } };
    // Claire is the front office; the same routing as mail decides the teammate (ACC to Annie, accounting to Kat, ...).
    try { row.persona = require('../email/persona').personaForMessage({ ...row, mailbox: 'info@bedrocktx.com' }) || 'claire'; }
    catch (e) { console.warn('[portal_intake] routing failed, Claire keeps it:', e.message); row.persona = 'claire'; }
    if (!row.persona || row.persona === 'general' || row.persona === 'tessa') row.persona = 'claire';
  }

  const { data: ins, error } = await supabase.from('email_messages').insert(row).select('id').single();
  if (error) throw new Error(`hub record not written: ${error.message}`);

  const HR = deps.heldReplies || require('../team/held_replies');
  const held = await HR.recordHeld(supabase, { email: { ...row, id: ins.id }, persona: row.persona, kind: 'portal',
    reasons: [`homeowner ${isReply ? 'reply' : 'message'} through the portal: ${short(subject, 120)}`] });
  if (held && held.error) console.warn('[portal_intake] oversight item not opened (the hub record exists):', held.error);
  console.log('[portal_intake] recorded', JSON.stringify({ email_id: ins.id, thread_id: threadId, persona: row.persona, classification: row.classification, reply: !!isReply }));
  return { email_id: ins.id, persona: row.persona, classification: row.classification, objective_id: (held && held.objective_id) || null };
}

/**
 * Record a request for a person from Claire's portal chat as a hub work item for Claire.
 * transcript: [{ speaker, text }] oldest first. -> { email_id, objective_id }. Throws on failure.
 */
async function recordChatHandoff(supabase, { sessionId, reason, visitor, communityId, propertyId, contactId, transcript = [], deps = {} }) {
  if (!sessionId) throw new Error('session id is required');
  // A former client association (Ed 2026-12-04): no routing, no Amanda item.
  if (communityId && !(await require('./threads').correspondenceAllowed(communityId, deps)).allowed) return { email_id: null, skipped: 'former_client' };
  const ref = `claire-handoff:${sessionId}:${short(reason, 60)}`;
  const { data: had, error: hadErr } = await supabase.from('email_messages').select('id').eq('mailbox', PORTAL_MAILBOX).eq('internet_message_id', ref).limit(1);
  if (hadErr) throw new Error(`duplicate check failed: ${hadErr.message}`);
  if (had && had[0]) return { email_id: had[0].id, existing: true };
  const convo = transcript.filter((t) => t && t.text).map((t) => `${t.speaker}: ${t.text}`).join('\n');
  const who = (visitor && (visitor.name || visitor.email)) || 'A portal visitor';
  const row = {
    mailbox: PORTAL_MAILBOX, graph_id: null, internet_message_id: ref, conversation_id: chatConversationId(sessionId),
    direction: 'inbound', sender_email: visitor && visitor.email ? String(visitor.email).toLowerCase() : null, sender_name: (visitor && visitor.name) || null,
    subject: `Asked Claire for a person: ${short(reason, 160) || 'portal chat'}`,
    body_preview: short(convo, 255), body_full: `${who} asked Claire for a person in the portal chat.\nReason: ${reason || 'not given'}\n\n${convo || '(no transcript)'}`,
    received_at: new Date().toISOString(), has_attachments: false,
    community_id: communityId || null, resolved_contact_id: contactId || null, resolved_property_id: propertyId || null,
    resolution_confidence: contactId ? 'high' : 'low', resolution_candidates: [],
    classification: 'homeowner_request', classification_confidence: 'high', persona: 'claire', priority: 'high',
    ai_summary: short(`${who} asked for a person: ${reason || ''}`, 500), triage_status: 'needs_review', record_ownership: 'association_record',
    extracted: { channel: 'claire_chat', claire_session_id: sessionId, handoff_reason: reason || null, visitor_has_email: !!(visitor && visitor.email) },
  };
  const { data: ins, error } = await supabase.from('email_messages').insert(row).select('id').single();
  if (error) throw new Error(`hub record not written: ${error.message}`);
  const HR = deps.heldReplies || require('../team/held_replies');
  const held = await HR.recordHeld(supabase, { email: { ...row, id: ins.id }, persona: 'claire', kind: 'portal', reasons: [`asked Claire for a person in the portal chat: ${short(reason, 160)}`] });
  if (held && held.error) console.warn('[portal_intake] handoff oversight item not opened (the hub record exists):', held.error);
  console.log('[portal_intake] chat handoff recorded', JSON.stringify({ email_id: ins.id, session_id: sessionId }));
  return { email_id: ins.id, objective_id: (held && held.objective_id) || null };
}

module.exports = { PORTAL_MAILBOX, threadConversationId, chatConversationId, messageRef, buildRow, recordPortalMessage, recordChatHandoff };
