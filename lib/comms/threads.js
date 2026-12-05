// ============================================================================
// lib/comms/threads.js  (Ed Gojara 2026-12-04: two-way homeowner messaging)
// ----------------------------------------------------------------------------
// ONE conversation record for a homeowner and Bedrock, whichever side writes and
// whichever channel carries it. A conversation is a homeowner_threads row; every
// message in either direction is one messages row (migration 161). The
// Communications hub (email_messages), Homeowner 360 and the portal all read these
// rows, linked both ways (messages.email_message_id, email_messages.thread_id;
// migration 658). Nothing is copied.
//
// Ed, verbatim:
//   "Maintain one authoritative communication record that is accessible through the
//    Communications Hub, Homeowner 360 and the portal. Do not duplicate records."
//   "Staff and AI employees must be able to initiate communications as well as
//    respond to homeowners."
//   "Include routine responses in email notifications, but require secure portal
//    access for sensitive information."
//
// The API other modules code against (ARC: Annie's decisions; broadcasts):
//   ensureThread({ related_type, related_id, community_id, property_id, contact_id, subject,
//                  assigned_persona, topic_tag })            -> { id, created } | { id: null, reason }
//   postToThread({ thread_id | related_type + related_id [+ contact_id], author, body,
//                  attachments, provenance, notify, email_message_id, sensitive, classification })
//                                                           -> { message_id, thread_id, notification }
//   registerThreadHook(related_type, fn)    fn({ thread, message, files }) runs when the homeowner
//                                           writes in an anchored conversation; a failure becomes
//                                           an item on Amanda's oversight list, never a lost message.
//   registerInboundCorrelator(fn)           fn({ email, headers }) -> { contact_id, property_id,
//                                           community_id, related_type, related_id } | null
//   linkInboundEmail(email)                 a homeowner's emailed reply joins its conversation.
//
// Event driven (Ed 2026-12-04, standing principle): every function here runs because
// a message was written. Nothing polls. No model call anywhere in this file: who the
// recipient is, whether content is sensitive, and which conversation an email belongs
// to are all decided by conventional code.
//
// Privacy: an emailed reply joins a conversation only when it comes from the
// conversation's own homeowner (their contact email or their portal sign-in email).
// Anything else stays in the hub for a person, never in the homeowner's portal.
// ============================================================================

const RELATED_TYPES = ['acc_decision', 'violation', 'email_campaign'];
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const lc = (s) => String(s || '').trim().toLowerCase();

const hooks = new Map();          // related_type -> [fn]
const correlators = [];

function registerThreadHook(relatedType, fn) {
  if (!RELATED_TYPES.includes(relatedType)) throw new Error(`unknown related_type ${relatedType}`);
  if (typeof fn !== 'function') throw new Error('hook must be a function');
  if (!hooks.has(relatedType)) hooks.set(relatedType, []);
  hooks.get(relatedType).push(fn);
}
function registerInboundCorrelator(fn) {
  if (typeof fn !== 'function') throw new Error('correlator must be a function');
  correlators.push(fn);
}
// FORMER CLIENTS (Ed 2026-12-04: "Preserve all historical records and exclude Eaglewood from active workflows,
// automated processing and communications going forward. Make this a standing rule for all former client
// associations."): no new conversation, message, notification or workflow step for a community Bedrock no longer
// manages (lib/community/lifecycle, fail-open on a read error). Existing conversations stay readable.
async function correspondenceAllowed(communityId, deps = {}) {
  if (!communityId) return { allowed: true };
  try { return await (deps.lifecycle || require('../community/lifecycle')).canDo('correspondence', communityId); }
  catch (e) { console.warn('[comms/threads] lifecycle check failed (allowed):', e.message); return { allowed: true }; }
}
function hasThreadHooks(relatedType) { return ((hooks.get(relatedType) || []).length) > 0; }
function _resetRegistry() { hooks.clear(); correlators.length = 0; }

/** The teammate's display name and the Graph mailbox she writes from. */
function personaIdentity(persona) {
  const p = lc(persona) || 'claire';
  let name = p.charAt(0).toUpperCase() + p.slice(1);
  let role = null;
  try { const r = require('../team/roster').get(p); if (r && r.name) { name = r.name.split(' ')[0]; role = r.title || r.role || null; } } catch (_) {}
  return { persona: p, name, role, mailbox: require('../email/graph_send').personaMailbox(p) };
}

/** messages.sender_type for an author. */
function senderTypeOf(author) {
  if (author && author.staff) return 'staff';
  const p = lc(author && author.persona);
  if (!p) throw new Error('author must be { persona } or { staff: { id, email, name } }');
  return p === 'claire' ? 'claire' : 'ai_teammate';
}

/** The lot's current owner of record (same source as the portal and payments). */
async function ownerOfRecord(supabase, propertyId) {
  if (!propertyId) return null;
  const { data: ten, error } = await supabase.from('ownership_tenures').select('id').eq('property_id', propertyId).eq('kind', 'owner').is('end_date', null).limit(1).maybeSingle();
  if (error) throw new Error(`owner lookup failed: ${error.message}`);
  if (!ten) return null;
  const { data: own, error: e2 } = await supabase.from('property_ownerships').select('contact_id').eq('tenure_id', ten.id).order('is_primary', { ascending: false }).limit(1).maybeSingle();
  if (e2) throw new Error(`owner contact lookup failed: ${e2.message}`);
  return own ? own.contact_id : null;
}

/**
 * Find or open the conversation for a record and a homeowner. An anchored record has at most
 * one OPEN conversation per homeowner (unique index, migration 658); a race resolves to it.
 */
async function ensureThread(supabase, { related_type = null, related_id = null, community_id, property_id, contact_id = null, subject, assigned_persona = null, topic_tag = null, deps = {} }) {
  if ((related_type == null) !== (related_id == null)) throw new Error('related_type and related_id go together');
  if (related_type && !RELATED_TYPES.includes(related_type)) throw new Error(`unknown related_type ${related_type}`);
  if (!community_id || !property_id) return { id: null, reason: 'no_property' };
  const life = await correspondenceAllowed(community_id, deps);
  if (!life.allowed) return { id: null, reason: 'former_client', detail: life.reason };
  const contact = contact_id || await ownerOfRecord(supabase, property_id);
  if (!contact) return { id: null, reason: 'no_contact' };

  const findOpen = async () => {
    if (!related_type) return null;
    const { data, error } = await supabase.from('homeowner_threads').select('id')
      .eq('related_type', related_type).eq('related_id', related_id).eq('primary_contact_id', contact)
      .neq('next_action_status', 'closed').limit(1);
    if (error) throw new Error(`thread lookup failed: ${error.message}`);
    return (data || [])[0] || null;
  };
  const had = await findOpen();
  if (had) return { id: had.id, created: false, contact_id: contact };

  const row = {
    community_id, property_id, primary_contact_id: contact,
    subject: short(subject, 200) || 'A message from Bedrock',
    topic_tag, related_type, related_id, assigned_persona: assigned_persona ? lc(assigned_persona) : null,
    next_action_status: 'awaiting_staff_first_response',
    first_response_due_at: require('../messaging/sla_engine').computeFirstResponseDueAt(new Date()).toISOString(),
    record_ownership: 'mixed',
  };
  const { data: ins, error } = await supabase.from('homeowner_threads').insert(row).select('id').single();
  if (error) {
    if (String(error.code) === '23505') { const again = await findOpen(); if (again) return { id: again.id, created: false, contact_id: contact }; }
    throw new Error(`thread not created: ${error.message}`);
  }
  return { id: ins.id, created: true, contact_id: contact };
}

async function loadThread(supabase, { thread_id = null, related_type = null, related_id = null, contact_id = null }) {
  let q = supabase.from('homeowner_threads').select('id, community_id, property_id, primary_contact_id, subject, related_type, related_id, assigned_persona, next_action_status');
  if (thread_id) q = q.eq('id', thread_id);
  else if (related_type && related_id) {
    q = q.eq('related_type', related_type).eq('related_id', related_id).neq('next_action_status', 'closed');
    if (contact_id) q = q.eq('primary_contact_id', contact_id);
  } else throw new Error('thread_id or related_type + related_id is required');
  const { data, error } = await q.order('created_at', { ascending: false }).limit(2);
  if (error) throw new Error(`thread lookup failed: ${error.message}`);
  if (!thread_id && (data || []).length > 1) throw new Error('more than one open conversation for this record: pass contact_id or thread_id');
  return (data || [])[0] || null;
}

/** Where the notification goes: the homeowner's portal sign-in email, else the contact's email. */
async function recipientFor(supabase, thread) {
  const { data: c, error } = await supabase.from('contacts').select('id, full_name, preferred_name, primary_email').eq('id', thread.primary_contact_id).maybeSingle();
  if (error) throw new Error(`contact lookup failed: ${error.message}`);
  const { data: pu, error: e2 } = await supabase.from('portal_users').select('email, full_name').eq('contact_id', thread.primary_contact_id).eq('status', 'active').order('created_at', { ascending: false }).limit(1);
  if (e2) console.warn('[comms/threads] portal user lookup failed:', e2.message);
  const portalEmail = pu && pu[0] && pu[0].email;
  const email = lc(portalEmail || (c && c.primary_email)) || null;
  return { email, name: (c && (c.preferred_name || c.full_name)) || (pu && pu[0] && pu[0].full_name) || null, contact: c || null };
}

/** The addresses that count as the conversation's own homeowner. */
async function ownerAddresses(supabase, contactId) {
  const out = new Set();
  const { data: c } = await supabase.from('contacts').select('primary_email').eq('id', contactId).maybeSingle();
  if (c && c.primary_email) out.add(lc(c.primary_email));
  const { data: pu } = await supabase.from('portal_users').select('email').eq('contact_id', contactId).neq('status', 'revoked').limit(20);
  for (const u of pu || []) if (u.email) out.add(lc(u.email));
  return out;
}

/** The Graph conversation id of a message we just sent, so the homeowner's emailed reply finds its way back. */
async function sentConversationId({ mailbox, internetMessageId, fetchImpl = fetch }) {
  if (!mailbox || !internetMessageId) return null;
  const { mailboxUrl } = require('../email/mailbox_guard');
  const token = await require('../email/graph_send').getToken();
  const q = `${mailboxUrl(mailbox, 'lib/comms/threads.js')}/messages?$top=1&$select=conversationId&$filter=internetMessageId eq '${String(internetMessageId).replace(/'/g, "''")}'`;
  const r = await fetchImpl(q, { headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok) return null;
  const hit = ((await r.json()).value || [])[0];
  return (hit && hit.conversationId) || null;
}
const externalEventId = (mailbox, conversationId) => (mailbox && conversationId ? `graph:${lc(mailbox)}:${conversationId}` : null);

/**
 * Bedrock writes in a conversation: a teammate's reply, a staff reply, or a message Bedrock starts.
 * The portal shows it at once; the homeowner gets an email from the writer's own mailbox (full text
 * when routine, a sign-in notice when sensitive). Throws if the message cannot be recorded; a failed
 * notification never undoes the message (it is in the portal) and opens an Amanda item instead.
 */
async function postToThread(supabase, { thread_id = null, related_type = null, related_id = null, contact_id = null, author, body, attachments = [], provenance = null, notify = true, email_message_id = null, sensitive = false, classification = null, audit = true, deps = {} }) {
  const text = String(body || '').trim();
  if (!text && !(attachments && attachments.length)) throw new Error('body is required');
  const senderType = senderTypeOf(author);
  const thread = await loadThread(supabase, { thread_id, related_type, related_id, contact_id });
  if (!thread) throw new Error('conversation not found');
  const life = await correspondenceAllowed(thread.community_id, deps);
  if (!life.allowed) {
    console.log('[comms/threads] refused for a former client', JSON.stringify({ thread_id: thread.id, community_id: thread.community_id }));
    return { message_id: null, thread_id: thread.id, refused: 'former_client', reason: life.reason, notification: { mode: 'none', sent: false } };
  }
  // Release gate (Ed 2026-12-04, lib/comms/release): before the release, a real association gets no AI-authored message
  // and no notification email; a staff reply is recorded on the conversation without the email.
  const rel = await (deps.release || require('./release').released)(thread.community_id, deps.releaseOpts || {});
  if (!rel.released && !author.staff) {
    console.log('[comms/threads] AI message refused before release', JSON.stringify({ thread_id: thread.id, community_id: thread.community_id }));
    return { message_id: null, thread_id: thread.id, refused: 'not_released', reason: 'two-way messaging is not released for this association', notification: { mode: 'none', sent: false } };
  }
  if (!rel.released) notify = false;

  const persona = author.persona ? lc(author.persona) : (thread.assigned_persona || 'claire');
  const who = personaIdentity(persona);
  const recipient = await recipientFor(supabase, thread);
  let propertyAddress = null;
  { const { data: p } = await supabase.from('properties').select('street_address').eq('id', thread.property_id).maybeSingle(); propertyAddress = p && p.street_address; }
  const N = require('./notify');
  const sens = N.sensitivity(text, { recipientEmail: recipient.email, propertyAddress, relatedType: thread.related_type, classification, force: !!sensitive });
  const mode = !notify ? 'none' : (sens.sensitive ? 'notice' : 'full');

  // The standing authority an AI teammate writes under, recorded on the message and its audit row (Ed 2026-12-05:
  // "Claire's recorded authority"). The routine-correspondence gate passes the one it checked; otherwise it is looked up.
  const CA = require('../team/correspondence_authority');
  const authority = author.staff ? null : (deps.authority || await (deps.loadAuthority || CA.loadAuthority)(supabase, persona));
  // Is this the conversation's first message? Then its email is not a reply (no "Re:").
  let firstMessage = false;
  { const { count, error } = await supabase.from('messages').select('id', { count: 'exact', head: true }).eq('thread_id', thread.id);
    if (error) console.warn('[comms/threads] message count failed (subject keeps "Re:"):', error.message); else firstMessage = count === 0; }

  const files = (attachments || []).map((a) => ({ storage_path: a.storage_path, filename: a.filename, mime: a.mime || a.mime_type || null, size_bytes: a.size_bytes || null }));
  const msgRow = {
    thread_id: thread.id, direction: 'outbound', sender_type: senderType,
    sender_id: author.staff ? (author.staff.id || null) : null,
    sender_display_name: author.staff ? (author.staff.name || author.staff.email || 'Bedrock') : (who.role ? `${who.name}, ${who.role}` : who.name),
    sender_persona: author.staff ? null : persona,
    channel: 'portal', body_text: text || '(attachment)', attachments_jsonb: files,
    claire_metadata_jsonb: { provenance: provenance || (author.staff ? 'staff' : 'teammate_independent'), sensitivity: sens.reasons, ...(author.staff ? {} : { authority: CA.authorityRef(authority) }) },   // a string or the caller's object
    notice_mode: mode, email_message_id: email_message_id || null, record_ownership: 'association_record',
  };
  const { data: msg, error: mErr } = await supabase.from('messages').insert(msgRow).select('id, created_at').single();
  if (mErr) throw new Error(`message not recorded: ${mErr.message}`);

  if (!author.staff && !thread.assigned_persona) {
    const { error } = await supabase.from('homeowner_threads').update({ assigned_persona: persona }).eq('id', thread.id);
    if (error) console.warn('[comms/threads] assigned_persona not set:', error.message);
  }

  // The notification email, from the writer's own mailbox.
  let notification = { mode, sent: false, reasons: sens.reasons };
  let sentImid = null; let graphConv = null;
  if (notify) {
    if (!recipient.email) notification = { ...notification, error: 'no_email_on_file' };
    else {
      const { data: comm } = await supabase.from('communities').select('name').eq('id', thread.community_id).maybeSingle();
      const rendered = N.renderHomeownerNotice({ subject: thread.subject, bodyText: text, sensitive: sens.sensitive, name: recipient.name, threadId: thread.id, communityName: comm && comm.name, isReply: !firstMessage });
      try {
        const send = deps.sendAs || require('../email/graph_send').sendAs;
        const r = await send({ from: who.mailbox, to: recipient.email, subject: rendered.subject, html: rendered.html, text: rendered.text, communityId: thread.community_id });
        if (r && r.suppressed) notification = { ...notification, suppressed: true, reason: r.reason };
        else if (r && r.sent) {
          sentImid = r.internetMessageId || null;
          try { graphConv = await (deps.sentConversationId || sentConversationId)({ mailbox: who.mailbox, internetMessageId: sentImid }); } catch (e) { console.warn('[comms/threads] conversation id not found:', e.message); }
          notification = { ...notification, sent: true, from: who.mailbox, to: recipient.email, internet_message_id: sentImid };
        }
      } catch (e) {
        console.warn('[comms/threads] notification failed', JSON.stringify({ thread_id: thread.id, message_id: msg.id, error: e.message }));
        notification = { ...notification, error: e.message };
      }
    }
    const upd = { delivered_at: new Date().toISOString() };
    if (graphConv) upd.external_event_id = externalEventId(who.mailbox, graphConv);
    if (notification.sent) { const { error } = await supabase.from('messages').update(upd).eq('id', msg.id); if (error) console.warn('[comms/threads] delivery not stamped:', error.message); }
  }

  // The hub's copy (one row per message; the ACC path passes its own email row instead).
  const PI = require('./portal_intake');
  let hubId = email_message_id || null;
  if (email_message_id) {
    const { error } = await supabase.from('email_messages').update({ thread_id: thread.id }).eq('id', email_message_id);
    if (error) console.warn('[comms/threads] email row not linked:', error.message);
  } else {
    const hub = {
      mailbox: PI.PORTAL_MAILBOX, graph_id: null, internet_message_id: sentImid || `portal-message:${msg.id}`,
      conversation_id: PI.threadConversationId(thread.id), direction: 'outbound',
      sender_email: who.mailbox, sender_name: msgRow.sender_display_name,
      subject: firstMessage ? short(String(thread.subject || '').replace(/^\s*re:\s*/i, ''), 230) : `Re: ${short(thread.subject, 230)}`, body_preview: short(text, 255), body_full: text,
      received_at: msg.created_at || new Date().toISOString(), has_attachments: files.length > 0,
      community_id: thread.community_id, resolved_contact_id: thread.primary_contact_id, resolved_property_id: thread.property_id,
      resolution_confidence: 'high', resolution_candidates: [], persona: author.staff ? (thread.assigned_persona || 'claire') : persona,
      classification: 'homeowner_request', triage_status: 'handled', priority: 'normal', record_ownership: 'association_record', thread_id: thread.id,
      extracted: { channel: 'portal', portal_thread_id: thread.id, portal_message_id: msg.id, notice_mode: mode, notified_from: notification.sent ? who.mailbox : null, graph_conversation_id: graphConv, staff_author: author.staff ? (author.staff.email || author.staff.id || null) : null },
    };
    const { data: h, error } = await supabase.from('email_messages').insert(hub).select('id').single();
    if (error) console.warn('[comms/threads] hub copy not written (the portal message exists)', JSON.stringify({ message_id: msg.id, error: error.message }));
    else {
      hubId = h.id;
      const { error: e2 } = await supabase.from('messages').update({ email_message_id: h.id }).eq('id', msg.id);
      if (e2) console.warn('[comms/threads] message not linked to hub copy:', e2.message);
    }
  }

  // Bedrock has answered: close Amanda's items for the homeowner's waiting messages in this conversation.
  const HR = deps.heldReplies || require('../team/held_replies');
  const { data: waiting } = await supabase.from('email_messages').select('id, internet_message_id, persona')
    .eq('mailbox', PI.PORTAL_MAILBOX).eq('conversation_id', PI.threadConversationId(thread.id)).eq('direction', 'inbound').in('triage_status', ['new', 'needs_review']).limit(50);
  for (const w of waiting || []) {
    await HR.closeHeld(supabase, { email: w, persona: w.persona || persona, summary: `Answered in the portal conversation by ${msgRow.sender_display_name}.` });
  }
  if ((waiting || []).length) {
    const { error } = await supabase.from('email_messages').update({ triage_status: 'handled' }).in('id', waiting.map((w) => w.id));
    if (error) console.warn('[comms/threads] waiting messages not marked handled:', error.message);
  }

  // A failed notification is not silent: Amanda tracks it until someone reaches the homeowner.
  if (notify && !notification.sent && !notification.suppressed) {
    await HR.recordHeld(supabase, { email: { id: hubId, internet_message_id: `portal-notice:${msg.id}`, conversation_id: PI.threadConversationId(thread.id), mailbox: PI.PORTAL_MAILBOX, subject: thread.subject, community_id: thread.community_id, sender_email: recipient.email },
      persona, kind: 'portal', reasons: [`the portal reply was saved but the email telling the homeowner was not sent (${notification.error || 'unknown'})`] });
  }

  // Who did it.
  if (author.staff) {
    const { error } = await supabase.from('audit_events').insert({ actor_user_id: author.staff.id || null, actor_name: author.staff.name || author.staff.email || null, community_id: thread.community_id,
      entity_type: 'messages', entity_id: String(msg.id), action: 'portal_message_sent', reason: `Staff wrote in a homeowner portal conversation (notification: ${mode}).`,
      new_value: { thread_id: thread.id, notice_mode: mode, sent: notification.sent }, route: 'lib/comms/threads', record_ownership: 'workpaper', idempotency_key: `portal_msg:${msg.id}` });
    if (error) console.warn('[comms/threads] staff audit not recorded:', error.message);
  } else if (audit && !(email_message_id && !notify)) {   // a mirrored email (notify false + its email row) was audited by its own send   // the routine-correspondence gate records its own audit (with the authority and check) when it is the caller
    await CA.recordSendAudit(supabase, { persona, authority, receiptId: msg.id,
      inbound: { id: hubId, community_id: thread.community_id, subject: thread.subject, conversation_id: PI.threadConversationId(thread.id) },
      screenResult: sens.reasons, provenance: (typeof provenance === 'string' && provenance) || 'teammate_independent', to: recipient.email, kind: (deps.initiated || firstMessage) ? 'initiated' : 'reply' });
  }

  console.log('[comms/threads] posted', JSON.stringify({ thread_id: thread.id, message_id: msg.id, sender_type: senderType, persona: author.staff ? null : persona, mode, sent: notification.sent, suppressed: !!notification.suppressed }));
  return { message_id: msg.id, thread_id: thread.id, email_message_id: hubId, notification };
}

/** Run the anchored record's hooks for a homeowner message. Never throws; a failure opens an Amanda item. */
async function runThreadHooks(supabase, { thread, message, files = [], deps = {} }) {
  const fns = (thread && thread.related_type && hooks.get(thread.related_type)) || [];
  if (fns.length && !(await correspondenceAllowed(thread.community_id, deps)).allowed) return [{ ok: false, skipped: 'former_client' }];
  const results = [];
  for (const fn of fns) {
    try { results.push({ ok: true, result: await fn({ thread, message, files }) }); }
    catch (e) {
      console.warn('[comms/threads] hook failed', JSON.stringify({ thread_id: thread.id, related_type: thread.related_type, error: e.message }));
      const HR = deps.heldReplies || require('../team/held_replies');
      await HR.recordHeld(supabase, { email: { id: null, internet_message_id: `thread-hook:${message && message.id}`, conversation_id: `portal-thread:${thread.id}`, mailbox: 'portal', subject: thread.subject, community_id: thread.community_id },
        persona: thread.assigned_persona || 'claire', kind: 'portal', reasons: [`a homeowner wrote about this ${thread.related_type.replace('_', ' ')} but its workflow step failed (${short(e.message, 160)}); the message is saved`] });
      results.push({ ok: false, error: e.message });
    }
  }
  return results;
}

/**
 * An inbound email that answers a portal conversation joins it. Called by ingest after the hub row
 * is written. -> { linked, thread_id, message_id } | { linked: false, reason }
 */
/** Graph internetMessageHeaders [{name, value}] -> { 'in-reply-to': ..., references: ... } (lower-cased names). PURE. */
function headerMap(list) {
  const out = {};
  for (const h of Array.isArray(list) ? list : []) if (h && h.name) out[String(h.name).toLowerCase()] = String(h.value == null ? '' : h.value);
  return out;
}

async function linkInboundEmail(supabase, email, { headers = null, loadHeaders = null, deps = {} } = {}) {
  if (!email || email.direction !== 'inbound' || !email.id) return { linked: false, reason: 'not_inbound' };
  if (email.mailbox === 'portal') return { linked: false, reason: 'portal_row' };
  let thread = null;
  const ev = externalEventId(email.mailbox, email.conversation_id);
  if (ev) {
    const { data, error } = await supabase.from('messages').select('thread_id').eq('external_event_id', ev).limit(1);
    if (error) throw new Error(`conversation lookup failed: ${error.message}`);
    if (data && data[0]) thread = await loadThread(supabase, { thread_id: data[0].thread_id });
  }
  if (!thread && correlators.length && !headers && typeof loadHeaders === 'function') {
    // Exact reply matching (Ed 2026-12-04: headers first, the subject only as a fallback): one Graph read, only for a
    // message no conversation of ours already matched, and only when a correlator is registered. A failure leaves
    // headers empty and the correlators fall back.
    try { headers = headerMap(await loadHeaders()); } catch (e) { console.warn('[comms/threads] headers not read (correlators fall back):', e.message); headers = null; }
  }
  if (!thread) {
    for (const fn of correlators) {
      let c = null;
      try { c = await fn({ email, headers }); } catch (e) { console.warn('[comms/threads] correlator failed:', e.message); }
      if (!c) continue;
      const t = await ensureThread(supabase, { ...c, subject: email.subject });
      if (t.id) { thread = await loadThread(supabase, { thread_id: t.id }); break; }
    }
  }
  if (!thread) return { linked: false, reason: 'no_conversation' };

  // Privacy: only the conversation's own homeowner writes into it.
  const own = await ownerAddresses(supabase, thread.primary_contact_id);
  if (!own.has(lc(email.sender_email))) return { linked: false, reason: 'sender_not_owner', thread_id: thread.id };

  const { data: had } = await supabase.from('messages').select('id').eq('email_message_id', email.id).limit(1);
  if (had && had[0]) {   // already in the conversation: repair its lot/homeowner and files (idempotent)
    await tieToConversation(supabase, { emailId: email.id, messageId: had[0].id, thread });
    return { linked: true, thread_id: thread.id, message_id: had[0].id, existing: true };
  }

  const body = require('../team/thread_context').newText(email.body_full || email.body_preview || '') || short(email.body_preview, 2000);
  const { data: msg, error } = await supabase.from('messages').insert({
    thread_id: thread.id, direction: 'inbound', sender_type: 'homeowner', sender_id: thread.primary_contact_id,
    sender_display_name: email.sender_name || email.sender_email, channel: 'email', body_text: body || '(no text)',
    attachments_jsonb: [], email_message_id: email.id, external_event_id: ev, record_ownership: 'association_record',
  }).select('id').single();
  if (error) throw new Error(`emailed reply not added to the conversation: ${error.message}`);
  await tieToConversation(supabase, { emailId: email.id, messageId: msg.id, thread });
  await runThreadHooks(supabase, { thread, message: { id: msg.id, body_text: body, channel: 'email' }, files: [], deps });   // hooks keep their own email-file intake
  return { linked: true, thread_id: thread.id, message_id: msg.id };
}

/**
 * An emailed message in a conversation belongs to that conversation's lot and homeowner (Ed 2026-12-05: lot/contact
 * association, Homeowner 360): link the hub row, fill only what the sender match left empty (never overwrite what it
 * found), then put its files on the conversation. Idempotent. Never throws.
 */
async function tieToConversation(supabase, { emailId, messageId, thread }) {
  const { error } = await supabase.from('email_messages').update({ thread_id: thread.id }).eq('id', emailId);
  if (error) console.warn('[comms/threads] email not linked to conversation:', error.message);
  for (const [col, val] of [['resolved_property_id', thread.property_id], ['resolved_contact_id', thread.primary_contact_id], ['community_id', thread.community_id]]) {
    if (!val) continue;
    const { error: uErr } = await supabase.from('email_messages').update({ [col]: val }).eq('id', emailId).is(col, null);
    if (uErr) console.warn(`[comms/threads] email not tied to the conversation (${col}):`, uErr.message);
  }
  return syncEmailedFiles(supabase, { emailId, messageId, thread });
}

/**
 * The files of an emailed message that joined a conversation: shown on the conversation (messages.attachments_jsonb,
 * the same 'documents' storage the portal signs) and tied to the conversation's lot and homeowner (email_attachments),
 * so the portal and Homeowner 360 both show them. Idempotent; safe to call again once the ingest has archived them.
 * Never throws. -> the files as stored on the message.
 */
async function syncEmailedFiles(supabase, { emailId, messageId, thread }) {
  try {
    if (!emailId || !messageId || !thread) return [];
    const { data: rows, error } = await supabase.from('email_attachments').select('id, filename, mime, size_bytes, storage_path, is_image, resolved_property_id, resolved_contact_id, community_id')
      .eq('email_message_id', emailId).order('created_at', { ascending: true }).limit(50);
    if (error) { console.warn('[comms/threads] emailed files not read:', error.message); return []; }
    if (!rows || !rows.length) return [];
    for (const [col, val] of [['resolved_property_id', thread.property_id], ['resolved_contact_id', thread.primary_contact_id], ['community_id', thread.community_id]]) {
      if (!val) continue;
      const { error: uErr } = await supabase.from('email_attachments').update({ [col]: val }).eq('email_message_id', emailId).is(col, null);
      if (uErr) console.warn(`[comms/threads] emailed files not tied to the conversation (${col}):`, uErr.message);
    }
    const files = rows.filter((r) => r.storage_path).map((r) => ({ storage_path: r.storage_path, filename: r.filename, mime: r.mime || null, size_bytes: r.size_bytes || null }));
    const { error: mErr } = await supabase.from('messages').update({ attachments_jsonb: files }).eq('id', messageId);
    if (mErr) { console.warn('[comms/threads] emailed files not shown on the conversation:', mErr.message); return []; }
    return files;
  } catch (e) { console.warn('[comms/threads] emailed files sync failed:', e.message); return []; }
}

module.exports = {
  RELATED_TYPES, correspondenceAllowed, registerThreadHook, registerInboundCorrelator, hasThreadHooks, ensureThread, postToThread, linkInboundEmail, syncEmailedFiles, headerMap, runThreadHooks,
  loadThread, recipientFor, ownerOfRecord, senderTypeOf, personaIdentity, externalEventId, sentConversationId, _resetRegistry,
};
