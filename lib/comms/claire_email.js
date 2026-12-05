// ============================================================================
// lib/comms/claire_email.js  (Ed Gojara 2026-12-04: "Extend Claire's routine
// correspondence authority to homeowner emails as originally authorized, using the
// same safeguards as portal correspondence.")
// ----------------------------------------------------------------------------
// A homeowner's email to Claire's own mailbox, after ingest has drafted the reply with
// Claire's own engine (lib/email/draft_reply, persona claire). Runs once per message, on
// ingest; nothing polls. The safeguards are the portal's (lib/comms/portal_responder):
//   * a former client association: nothing (lib/community/lifecycle);
//   * an explicit request for a person: no AI reply, high priority, Amanda item;
//   * attachments, enforcement or legal, or a reply on an open violation case: the draft
//     waits for a person, never sent;
//   * a sensitive reply (money, legal, enforcement, another owner's details,
//     lib/comms/notify.sensitivity): a person sends it, never a plain email from Claire;
// plus the one the portal gets from sign-in: the sender must be the homeowner's own
// address on file (matched by email, never by name), or a person answers.
// Everything else goes through the same routine-correspondence gate as every teammate
// (lib/amanda/internal_replies.handleExternal: standing authority, role, restricted-content
// screen, completion claims, dates, send check, loop guard). Cost: the gate's one send
// check; no extra drafting call (ingest already drafted).
// ============================================================================

const mailboxOf = () => String(require('../email/graph_send').personaMailbox('claire')).toLowerCase();

/** PURE: is this hub row a candidate (Claire's mailbox, a homeowner request, drafted by Claire's engine)? */
function eligible({ inbound, draft }) {
  if (!inbound || inbound.direction !== 'inbound') return false;
  if (String(inbound.mailbox || '').toLowerCase() !== mailboxOf()) return false;
  if (inbound.classification !== 'homeowner_request') return false;
  if (!draft || draft.status !== 'pending' || !String(draft.body || '').trim()) return false;
  return String(draft.drafted_as || '').toLowerCase() === 'claire';
}

/** PURE: the sender is the homeowner we matched, by their own address on file (lib/identity_safety: never a name match). */
function identified(inbound) {
  return !!(inbound && inbound.resolved_contact_id && inbound.identified_by_email === true);
}

/**
 * -> { action: 'sent'|'held'|'person'|'no_reply_needed'|'skipped', reasons }. Never throws.
 */
async function respond(supabase, { inbound, draft, deps = {} }) {
  const HR = deps.heldReplies || require('../team/held_replies');
  const held = async (why, extra = {}) => {
    try { await HR.recordHeld(supabase, { email: inbound, persona: 'claire', kind: 'held', reasons: [why] }); }
    catch (e) { console.warn('[claire_email] held item not recorded:', e.message); }
    if (extra.priority) {
      const { error } = await supabase.from('email_messages').update({ priority: extra.priority }).eq('id', inbound.id);
      if (error) console.warn('[claire_email] priority not raised:', error.message);
    }
  };
  try {
    if (!eligible({ inbound, draft })) return { action: 'skipped', reasons: ['not_a_claire_homeowner_request'] };
    if (!(await require('./threads').correspondenceAllowed(inbound.community_id, deps)).allowed) return { action: 'skipped', reasons: ['former_client'] };
    // Release gate (Ed 2026-12-04, lib/comms/release): no automatic reply for a real association before the release.
    if (!(await (deps.release || require('./release').released)(inbound.community_id, deps.releaseOpts || {})).released) return { action: 'skipped', reasons: ['not_released'] };
    // Until Claire's authority is granted (migration 658) or while routine correspondence is switched off, nothing here
    // runs: the message keeps its draft in the hub exactly as before, with no new items.
    const CA = deps.correspondence || require('../team/correspondence_authority');
    if (!CA.enabled(deps.env || process.env)) return { action: 'skipped', reasons: ['routine_correspondence_off'] };
    if (!(deps.authority !== undefined ? deps.authority : await CA.loadAuthority(supabase, 'claire'))) return { action: 'skipped', reasons: ['routine_correspondence_not_granted'] };

    let openViolation = false;
    if (inbound.resolved_property_id) {
      try {
        const DR = deps.drv || require('../enforcement/drv_reply');
        const c = await DR.findOpenCaseForProperty(inbound.resolved_property_id);
        openViolation = !!(c && DR.looksLikeDrvResponse(inbound, inbound.classification));
      } catch (e) { console.warn('[claire_email] open case check failed (a person answers):', e.message); openViolation = true; }
    }
    const tri = require('./portal_responder').triagePerson({ email: inbound, classification: inbound.classification, openViolation });
    if (tri.person && !tri.draft) { await held(`the homeowner ${tri.why}: a person answers; nothing was sent`, { priority: 'high' }); return { action: 'person', reasons: [tri.why] }; }
    if (tri.person) { await held(`${tri.why}: Claire's reply is drafted for review; nothing was sent`); return { action: 'person', reasons: [tri.why] }; }
    if (!identified(inbound)) { await held('the sender is not matched to the homeowner by their own address on file: a person answers; nothing was sent'); return { action: 'person', reasons: ['sender_not_identified'] }; }

    let addr = null;
    if (inbound.resolved_property_id) {
      const { data } = await supabase.from('properties').select('street_address').eq('id', inbound.resolved_property_id).maybeSingle();
      addr = data ? data.street_address : null;
    }
    const s = require('./notify').sensitivity(draft.body, { recipientEmail: inbound.sender_email, propertyAddress: addr, classification: inbound.classification });
    if (s.sensitive) { await held(`the reply is sensitive (${s.reasons.join(', ')}): a person sends it; nothing was sent`); return { action: 'held', reasons: s.reasons.map((r) => `sensitive:${r}`) }; }

    const IR = deps.internalReplies || require('../amanda/internal_replies');
    const r = await IR.handleExternal({ supabase, inbound, draft: { ...draft, persona: 'claire', generic_drafter: false }, deps: { ...(deps.gate || {}), ...(deps.authority ? { authority: deps.authority } : {}) } });
    if (r.action === 'skipped') await held(`Claire's reply is drafted, not sent (${(r.reasons || []).join('; ')}); a person reviews it`);
    console.log('[claire_email]', JSON.stringify({ email_id: inbound.id, action: r.action, reasons: r.reasons }));
    return { action: r.action === 'review' ? 'held' : r.action, reasons: r.reasons || [] };
  } catch (e) {
    console.warn('[claire_email] failed (the message and its draft stay in the hub):', e.message);
    await held(`Claire's automatic reply failed (${e.message}); a person answers`);
    return { action: 'skipped', reasons: [e.message] };
  }
}

module.exports = { respond, eligible, identified };
