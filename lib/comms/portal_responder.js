// ============================================================================
// lib/comms/portal_responder.js  (Ed Gojara 2026-12-04)
// ----------------------------------------------------------------------------
// What happens after a homeowner writes in the portal (lib/comms/portal_intake has
// already put the message in the hub and opened Amanda's item). Runs once, on that
// event; nothing polls.
//
// Ed: "the portal should follow the same service model as our email communications.
// Homeowners are contacting Bedrock. Claire and the appropriate AI employees should
// handle communications by default. Do not prominently promote human escalation
// within every conversation. However, honor explicit requests for a human and
// escalate matters that require human intervention."
//
//   1. An explicit request for a person (lib/email/wants_human, conventional code):
//      no AI draft; the Amanda item is raised to high priority for a person.
//   2. Matters that need a person (enforcement or legal classifications, a reply on an
//      open violation case): drafted once for the person who will answer, never sent.
//   3. Everything else: drafted once by the teammate who owns it, then put through the
//      SAME routine-correspondence gate as mail (lib/amanda/internal_replies
//      handleExternal: standing authority, role, restricted-content screen, completion
//      claims, dates, send check, loop guard). A pass is posted to the conversation and
//      the homeowner is emailed (lib/comms/threads.postToThread). A hold waits on the hub
//      row for a person, under the same Amanda item; it never becomes a Draft Queue email.
//
// Cost: at most one drafting call and the gate's one send check per homeowner message;
// a reply on the same conversation reuses intake's classification. Calls are attributed
// to the teammate (lib/ai/router withAttribution).
// ============================================================================

const PERSON_CLASSES = ['violation_report', 'legal_privileged'];

/** PURE: does this message go to a person without an AI reply? -> { person, why, draft } */
function triagePerson({ email, classification, openViolation = false }) {
  const wh = require('../email/wants_human').wantsHuman(email);
  if (wh.wants) return { person: true, why: `asked for a person ("${String(wh.matched || '').slice(0, 60)}")`, draft: false };
  // The drafter here reads the text, not the files: a reply must never ask the homeowner to resend what they attached
  // (CLAUDE.md attachment scar), so a message with files is drafted for the person who opens them.
  if (email && email.has_attachments) return { person: true, why: 'the homeowner attached files; a person reviews them', draft: true };
  if (PERSON_CLASSES.includes(classification)) return { person: true, why: `${classification.replace('_', ' ')} needs a person`, draft: true };
  if (openViolation) return { person: true, why: 'a reply about an open violation case needs a person', draft: true };
  return { person: false };
}

/** Render the conversation for the drafter and the send check, from the one record (portal + emailed replies). */
async function conversationFor(supabase, { threadId, currentMessageId, inbound }) {
  const TC = require('../team/thread_context');
  const { data, error } = await supabase.from('messages').select('id, direction, sender_type, sender_display_name, body_text, created_at, channel')
    .eq('thread_id', threadId).order('created_at', { ascending: true }).limit(60);
  if (error) throw new Error(`conversation read failed: ${error.message}`);
  const messages = (data || []).filter((m) => m.id !== currentMessageId).map((m) => ({
    when: m.created_at, direction: m.direction, from: m.direction === 'outbound' ? `${m.sender_display_name || 'Bedrock'} (our reply)` : (m.sender_display_name || 'homeowner'), text: m.body_text,
  }));
  return { messages, current: TC.currentOf(inbound) };
}

async function patchExtracted(supabase, id, patch, extra = {}) {
  const { data } = await supabase.from('email_messages').select('extracted').eq('id', id).maybeSingle();
  const { error } = await supabase.from('email_messages').update({ extracted: { ...((data && data.extracted) || {}), ...patch }, ...extra }).eq('id', id);
  if (error) console.warn('[portal_responder] hub row not updated:', error.message);
}

/**
 * Respond to one inbound portal message. emailId: its hub row; threadId / messageId: the portal records.
 * -> { action: 'sent'|'held'|'person'|'no_reply_needed'|'skipped', reasons, message_id? }. Never throws.
 */
async function respond(supabase, { emailId, threadId, messageId, deps = {} }) {
  try {
    const { data: inbound, error } = await supabase.from('email_messages').select('*').eq('id', emailId).single();
    if (error || !inbound) return { action: 'skipped', reasons: [`hub row not found${error ? ': ' + error.message : ''}`] };
    // A former client association (Ed 2026-12-04): no AI reply, no routing.
    if (!(await require('./threads').correspondenceAllowed(inbound.community_id, deps)).allowed) return { action: 'skipped', reasons: ['former_client'] };
    // Release gate (Ed 2026-12-04, lib/comms/release): no automatic reply for a real association before the release.
    if (!(await (deps.release || require('./release').released)(inbound.community_id, deps.releaseOpts || {})).released) return { action: 'skipped', reasons: ['not_released'] };
    const persona = String(inbound.persona || 'claire').toLowerCase();
    const HR = deps.heldReplies || require('../team/held_replies');

    let openViolation = null;
    if (inbound.resolved_property_id) {
      try {
        const DR = deps.drv || require('../enforcement/drv_reply');
        const c = await DR.findOpenCaseForProperty(inbound.resolved_property_id);
        if (c && DR.looksLikeDrvResponse(inbound, inbound.classification)) openViolation = c;
      } catch (e) { console.warn('[portal_responder] open case check failed (treated as none):', e.message); }
    }
    const tri = triagePerson({ email: inbound, classification: inbound.classification, openViolation: !!openViolation });
    const owner = openViolation ? 'miranda' : persona;

    if (tri.person && !tri.draft) {
      await patchExtracted(supabase, inbound.id, { wants_human: true, portal_reply: { at: new Date().toISOString(), action: 'person', why: tri.why } }, { priority: 'high' });
      await HR.recordHeld(supabase, { email: inbound, persona, kind: 'portal', reasons: [`the homeowner ${tri.why}: a person answers in the Communications hub`] });
      return { action: 'person', reasons: [tri.why] };
    }

    // Draft once, as the teammate who owns it.
    const thread = await conversationFor(supabase, { threadId, currentMessageId: messageId, inbound });
    const names = await namesFor(supabase, inbound);
    // Earlier messages ride along as quoted history, newest first, the way an email reply carries them.
    const history = [...thread.messages].reverse().slice(0, 10).map((m) => `On ${String(m.when || '').slice(0, 10)}, ${m.from} wrote:\n${String(m.text || '').slice(0, 1500).split('\n').map((l) => `> ${l}`).join('\n')}`).join('\n\n');
    const forDraft = history ? { ...inbound, body_full: `${inbound.body_full || ''}\n\n${history}` } : inbound;
    const run = () => (deps.draftReply || require('../email/draft_reply').draftReply)({
      email: forDraft, classification: inbound.classification, contactId: inbound.resolved_contact_id, propertyId: inbound.resolved_property_id, communityId: inbound.community_id,
      contactName: names.contactName, communityName: names.communityName, persona: owner,
    });
    const d = await require('../ai/router').withAttribution({ persona: owner, function: 'portal_reply.draft', community_id: inbound.community_id || null }, run);
    if (!d || !d.draftable) {
      await HR.recordHeld(supabase, { email: inbound, persona: owner, kind: 'failed', reasons: [`no reply could be drafted (${(d && d.reason) || 'drafter returned nothing'}); a person answers`] });
      return { action: 'held', reasons: ['not_draftable'] };
    }
    // Claire is the front office and this drafter is her own engine; another teammate's draft from it is generic and held.
    const draft = { subject: d.subject, body: d.body, careful: !!d.careful, review_hint: d.review_hint || null, status: 'pending', persona: owner, channel: 'portal', generic_drafter: owner !== 'claire' };
    await patchExtracted(supabase, inbound.id, { draft });

    if (tri.person) {
      await HR.recordHeld(supabase, { email: inbound, persona: owner, kind: 'portal', reasons: [`${tri.why}: a reply is drafted for review in the Communications hub; nothing was sent`] });
      await patchExtracted(supabase, inbound.id, { portal_reply: { at: new Date().toISOString(), action: 'person', why: tri.why } });
      return { action: 'person', reasons: [tri.why] };
    }

    const T = require('./threads');
    const portalSend = async ({ draft: dr, decision }) => {
      try {
        const r = await (deps.postToThread || T.postToThread)(supabase, { thread_id: threadId, author: { persona: owner }, body: dr.body, provenance: (decision && decision.provenance) || 'teammate_independent', classification: inbound.classification, audit: false });
        return { receipt_id: r.message_id, status: r.notification && r.notification.sent ? 'sent' : (r.notification && r.notification.suppressed ? 'suppressed' : 'posted') };
      } catch (e) { return { skipped: 'portal_post_failed', error: e.message }; }
    };
    const portalHold = async ({ persona: p, reasons }) => {
      await patchExtracted(supabase, inbound.id, { draft: { ...draft, hold_reasons: reasons } });
      await HR.recordHeld(supabase, { email: inbound, persona: p, kind: 'portal', reasons: [`reply drafted and held (${reasons.slice(0, 3).join('; ')}); review it in the Communications hub`] });
    };
    const IR = deps.internalReplies || require('../amanda/internal_replies');
    const r = await IR.handleExternal({ supabase, inbound, draft, deps: { ...(deps.gate || {}), thread, portalSend, portalHold, heldReplies: HR } });
    if (r.action === 'sent') await patchExtracted(supabase, inbound.id, { draft: { ...draft, status: 'sent', sent_at: new Date().toISOString() } }, { triage_status: 'handled' });
    else if (r.action === 'skipped') {
      // The gate did not run (switch off, authority not yet granted, out of role): the draft waits for a person.
      await HR.recordHeld(supabase, { email: inbound, persona: owner, kind: 'portal', reasons: [`reply drafted, not sent (${(r.reasons || []).join('; ')}); review it in the Communications hub`] });
    }
    console.log('[portal_responder]', JSON.stringify({ email_id: inbound.id, thread_id: threadId, persona: owner, action: r.action, reasons: r.reasons }));
    return { action: r.action === 'review' ? 'held' : r.action, reasons: r.reasons || [], message_id: r.receipt_id || null };
  } catch (e) {
    console.warn('[portal_responder] failed (the message is in the hub with its Amanda item):', e.message);
    return { action: 'skipped', reasons: [e.message] };
  }
}

async function namesFor(supabase, inbound) {
  const out = { contactName: inbound.sender_name || null, communityName: null };
  try {
    if (inbound.resolved_contact_id) { const { data } = await supabase.from('contacts').select('preferred_name, full_name').eq('id', inbound.resolved_contact_id).maybeSingle(); if (data) out.contactName = data.preferred_name || data.full_name || out.contactName; }
    if (inbound.community_id) { const { data } = await supabase.from('communities').select('name').eq('id', inbound.community_id).maybeSingle(); if (data) out.communityName = data.name; }
  } catch (e) { console.warn('[portal_responder] names not resolved:', e.message); }
  return out;
}

module.exports = { respond, triagePerson, conversationFor, PERSON_CLASSES };
