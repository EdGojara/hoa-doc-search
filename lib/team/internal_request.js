// ============================================================================
// lib/team/internal_request.js  (Ed 2026-12-05: a teammate asks a staff member for what she needs to answer)
// ----------------------------------------------------------------------------
// Ed 2026-12-05: "If Claire, Maggie or any other team member does not have the answer to an inquiry, they should check
// with me, Martha or the appropriate person to obtain the information they need to respond." / "Make sure this
// includes tracking internal requests for information so that inquiries do not get forgotten while waiting for an
// answer from another team member." / "Have Claire acknowledge Hamilton Faniel's request for a payment plan and work
// directly with Martha to obtain the information needed to respond."
//
// Before this, no path let a teammate other than Amanda write to a staff member: initiate_external refuses every
// @bedrocktx.com address, ask_teammate reaches AI teammates only, report_delivery delivers files.
//
//   trigger    an owner_instruction objective (lib/team/owner_instructions, action 'internal_request') recorded by
//              scripts/record_owner_instruction.js from Ed's verified chat line. The staff member must be named in
//              Ed's recorded words (name or address). No verified source, no send.
//   recipient  exactly ONE active Bedrock staff member: an @bedrocktx.com address with an active user_profiles row
//              (role staff/admin). Never an AI teammate's mailbox (ask_teammate is that path), an archive or
//              read-only mailbox, a shared/functional inbox without a staff profile, or the owner (questions for Ed
//              reach him through Amanda, one item at a time). No Cc, no Bcc.
//   sender     the teammate's OWN mailbox (mailbox guard allow-list; never Ed's), under her routine-correspondence
//              role and active authority (lib/team/correspondence_authority).
//   body       deterministic: the question written into the instruction (params.question), with the inquiry it is
//              for. No model writes it. Checked by the restricted-content screen, the unverified-completion check and
//              the internal send check (audience colleague); any doubt holds it in the Draft Queue, nothing is sent.
//   send       write-ahead receipt (outbound_email_drafts, send_requested) before graph_send.sendAs; never twice per
//              assignment; verified in Sent Items (report_delivery.sentProof); audit_events (CA.recordSendAudit).
//   tracking   on the website inquiry's objective (lib/team/website_inquiry_watch.recordInfoRequest): who, what,
//              when, the sent message id. The objective waits on the staff member. Her reply in the teammate's
//              mailbox (ingest, Amanda's sweep as the backstop) is linked back and the teammate is prompted to answer
//              the sender. Amanda's oversight raises a request unanswered past one business day.
// ============================================================================

const KIND = 'internal_info_request';
const INTERNAL = /@bedrocktx\.com$/i;
const ADDRESS = /^[^\s@,;<>]+@[^\s@,;<>]+\.[a-z]{2,}$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOOL_NAMES = /\b(claude|anthropic|openai|chatgpt|gpt-?\d|llm|language model|trusted\s+ai)\b/i;
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const norm = (a) => String(a || '').trim().toLowerCase();

/** PURE: the spec check at record time (lib/team/owner_instructions.record). Throws on a bad spec. */
function validateSpec({ persona, params } = {}) {
  const CA = require('./correspondence_authority');
  if (!CA.ROLES[norm(persona)]) throw new Error(`${persona} has no routine-correspondence role; an internal request is not hers to send`);
  const p = params || {};
  if (!ADDRESS.test(norm(p.to)) || !INTERNAL.test(norm(p.to))) throw new Error('params.to: one Bedrock staff address (@bedrocktx.com) is required');
  if (norm(p.to) === require('../auth/owner_email').OWNER_EMAIL) throw new Error('params.to: questions for the owner reach him through Amanda, not this path');
  if (!String(p.recipient_name || '').trim()) throw new Error('params.recipient_name is required (as the owner named the staff member)');
  if (!short(p.question, 3000) || short(p.question, 3000).length < 15) throw new Error('params.question: the question to ask is required');
  if (!UUID.test(String(p.website_inquiry_id || ''))) throw new Error('params.website_inquiry_id: the website inquiry (email_messages id) the question is for is required');
  if (p.cc || p.bcc) throw new Error('no Cc or Bcc on an internal request');
}

/** The staff member: one active staff profile at that address. -> { ok, why, profile? } */
async function staffRecipient(supabase, to, deps = {}) {
  const a = norm(to);
  const MG = deps.mailboxGuard || require('../email/mailbox_guard');
  const OWNER = require('../auth/owner_email').OWNER_EMAIL;
  if (!ADDRESS.test(a) || !INTERNAL.test(a)) return { ok: false, why: 'the recipient is not a Bedrock staff address' };
  if (a === OWNER) return { ok: false, why: 'questions for the owner reach him through Amanda, not this path' };
  if (MG.isReadOnlyMailbox(a)) return { ok: false, why: 'the recipient is a read-only or archive mailbox' };
  if (MG.isMailboxAllowed(a)) return { ok: false, why: 'the recipient is an AI teammate or team mailbox; ask_teammate is that path' };
  const { data, error } = await supabase.from('user_profiles').select('id, email, full_name, role, is_active').ilike('email', a).limit(2);
  if (error) return { ok: false, why: `staff lookup failed: ${error.message}` };
  const u = (data || []).filter((x) => norm(x.email) === a);
  if (u.length !== 1) return { ok: false, why: 'no single staff profile at that address' };
  if (u[0].is_active === false || !['staff', 'admin'].includes(norm(u[0].role))) return { ok: false, why: 'the recipient is not an active staff member' };
  return { ok: true, why: 'one active staff member', profile: u[0] };
}

/** PURE: the deterministic message. */
function compose({ persona, p, inquiry }) {
  const r = require('./roster').get(persona) || {};
  const me = String(r.name || persona).split(' ')[0];
  const first = String(p.recipient_name).trim().split(/\s+/)[0];
  const w = (inquiry && inquiry.extracted && inquiry.extracted.website_inquiry) || {};
  const about = [w.name ? `${w.name}` : null, w.community ? `${w.community}` : null].filter(Boolean).join(', ');
  const received = inquiry && inquiry.received_at ? new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', month: 'long', day: 'numeric' }).format(new Date(inquiry.received_at)) : null;
  const subject = short(p.subject || `Question on a website inquiry${about ? `: ${about}` : ''}`, 200);
  const body = `Hi ${first},\n\nI am working on a website inquiry${about ? ` from ${about}` : ''}${received ? ` received ${received}` : ''} and need your help to answer it.\n\n${String(p.question).trim()}\n\nWhen you reply to this email I will follow up with the homeowner.\n\nThank you,\n${me}`;
  return { subject, body: require('../tone').stripEmDashes(body) };
}

/** Stage a held message in the Draft Queue for a person. Never throws. -> id | null */
async function stageHeld(supabase, { persona, mailbox, p, subject, body, reasons, objectiveId, trigger }) {
  try {
    const row = { persona, from_mailbox: mailbox, to_email: norm(p.to), to_name: p.recipient_name || null, subject, body_text: body, draft_kind: KIND,
      related_type: 'objective', related_id: objectiveId, source_email_ref: `${KIND}:${objectiveId}`, ai_drafted: true, status: 'draft', disposition: 'needs_review',
      created_by: `${persona} (AI teammate, owner-instructed internal request)`, draft_reason: short(`Held for a person, not sent: ${reasons.join('; ')}`, 1000), policy: { kind: KIND, held: reasons, trigger } };
    const ins = await supabase.from('outbound_email_drafts').insert(row).select('id').single();
    if (ins.error) { console.warn('[internal_request] held draft not staged:', ins.error.message); return null; }
    return ins.data.id;
  } catch (e) { console.warn('[internal_request] held draft not staged:', e.message); return null; }
}

/**
 * The capability: one owner-instructed question from the teammate's own mailbox to one staff member, tracked on the
 * website inquiry. Never throws. -> the owner_instructions result shape.
 */
async function request(supabase, ins, deps = {}) {
  const CA = deps.correspondence || require('./correspondence_authority');
  const IE = require('./initiate_external');
  const persona = norm(ins && ins.persona);
  const p = (ins && ins.params) || {};
  const objectiveId = ins && ins.objective_id;
  const refuse = (why) => ({ ok: false, refused: true, error: why, retry: false });
  try {
    if (!CA.enabled(deps.env || process.env)) return refuse('routine correspondence is switched off (TEAM_ROUTINE_CORRESPONDENCE=off)');
    if (!objectiveId) return refuse('no assignment id');
    try { validateSpec({ persona, params: p }); } catch (e) { return refuse(e.message); }
    const v = IE.verifiedInstruction(ins);
    if (!v.ok) return refuse(v.why);
    const named = IE.namesRecipient(ins, { to: p.to, recipient_name: p.recipient_name });
    if (!named.ok) return refuse(named.why);
    const gs = deps.graphSend || require('../email/graph_send');
    const MG = deps.mailboxGuard || require('../email/mailbox_guard');
    const mailbox = gs.personaMailbox(persona);
    if (!mailbox || norm(mailbox) === norm(gs.ED_MAILBOX) || !MG.isMailboxAllowed(mailbox)) return refuse('the sending mailbox is not the teammate\'s own');
    const staff = await staffRecipient(supabase, p.to, { mailboxGuard: MG });
    if (!staff.ok) return refuse(staff.why);
    const authority = deps.authority !== undefined ? deps.authority : await CA.loadAuthority(supabase, persona);
    if (!authority) return refuse(`${persona} holds no routine_correspondence authority`);
    const WI = deps.inquiries || require('./website_inquiry_watch');
    const inquiry = (await supabase.from('email_messages').select('id, received_at, persona, community_id, extracted').eq('id', p.website_inquiry_id).limit(1)).data;
    const row = inquiry && inquiry[0];
    if (!row || !(row.extracted && row.extracted.website_inquiry && row.extracted.website_inquiry.verified)) return refuse('the website inquiry named is not a verified website inquiry');
    const life = await WI.managedFor(supabase, row, deps);
    if (!life.allowed) return refuse(`former client: ${life.reason}`);

    // Never twice: one receipt per assignment.
    const { data: prior, error: pe } = await supabase.from('outbound_email_drafts').select('id, status, sent_internet_message_id, sent_at').eq('source_email_ref', `${KIND}:${objectiveId}`).limit(5);
    if (pe) return { ok: false, wait: `receipt check failed: ${pe.message}`, retry: true };
    const inflight = (prior || []).find((x) => ['send_requested', 'sent', 'unverified', 'claimed'].includes(x.status));
    if (inflight) return { ok: inflight.status === 'sent', already: true, receipt_id: inflight.id, ...(inflight.status === 'sent' ? { sent: { receipt_id: inflight.id, internet_message_id: inflight.sent_internet_message_id, sent_at: inflight.sent_at } } : { wait: `a send is already ${inflight.status} (receipt ${inflight.id}); never resent`, retry: false }) };
    if ((prior || []).some((x) => x.status === 'draft')) return { ok: false, held: true, wait: 'a held draft already waits in the Draft Queue for a person', retry: false };

    const { subject, body } = compose({ persona, p, inquiry: row });
    const trigger = { objective_id: objectiveId, provenance: ins.provenance || 'claude_code_assisted', recorded_by: ins.recorded_by || null, source: ins.source || null, owner_words: (ins.instructions || []).map((x) => x.instruction) };
    const hold = async (reasons) => {
      if (deps.dryRun) return { ok: false, held: true, reasons, would_stage: true, draft: { subject, body }, retry: false };
      const dq = await stageHeld(supabase, { persona, mailbox, p, subject, body, reasons, objectiveId, trigger });
      return { ok: false, held: true, reasons, draft_queue_id: dq, wait: `held for a person, nothing sent: ${reasons.join('; ')}`, retry: false };
    };
    if (TOOL_NAMES.test(`${subject}\n${body}`)) return hold(['the message names a tool or vendor']);
    const screened = CA.screen({ body: `${subject}\n${body}`, attachments: [], external: false });
    if (screened.length) return hold(screened.map((x) => 'restricted:' + x));
    const unverified = require('./completion_claims').unverifiedClaims(body, `${ins.request || ''}\n${trigger.owner_words.join('\n')}\n${p.question}`);
    if (unverified.length) return hold(unverified);
    const r = require('./roster').get(persona) || {};
    const first = String(r.name || persona).split(' ')[0];
    const chk = await (deps.sendCheck || require('../amanda/internal_replies').sendCheck)({
      inbound: { sender_name: 'Ed Gojara (owner instruction)', sender_email: require('../auth/owner_email').OWNER_EMAIL, subject },
      // Judge the email against its PURPOSE: the question to ask. Ed's words are deliberately NOT given to the check:
      // they also direct how the work is tracked (the workflow, the seven-day rule, eligibility checks), and the check
      // read those as content the email to the colleague had to carry, holding a correct question (2026-12-05). The
      // instruction's provenance and Ed's words stay on the receipt (trigger); recipient and eligibility are enforced
      // deterministically above.
      thread: `${first} is asking ${p.recipient_name} <${norm(p.to)}> (a Bedrock colleague) for the information needed to answer a homeowner's website inquiry, on the owner's instruction. The draft is that new internal email (not a reply to anyone). It only needs to ask this question clearly and courteously, without stating or committing to anything itself:\nQUESTION: ${short(p.question, 3000)}`,
      draft: body, name: first, role: `the AI ${String(r.signature_title || 'teammate').toLowerCase()}`, audience: 'colleague', workReport: true,
    });
    if (!chk.ok || !chk.needs_reply) return hold((chk.issues && chk.issues.length ? chk.issues : ['send check failed']).map((x) => 'send check: ' + x));
    if (deps.dryRun) return { ok: false, would_send: true, from: mailbox, to: norm(p.to), subject, body, check: chk, retry: false };

    const receipt = {
      draft_kind: KIND, status: 'send_requested', persona, from_mailbox: mailbox, to_email: norm(p.to), cc: null, to_name: p.recipient_name || null, subject, body_text: body,
      source_email_ref: `${KIND}:${objectiveId}`, related_type: 'objective', related_id: objectiveId, objective_id: objectiveId, inbound_email_id: row.id, ai_drafted: false,
      created_by: `${persona} (AI teammate, owner-instructed internal request)`, draft_reason: short(`Owner-instructed question to staff for website inquiry ${row.id} (objective ${objectiveId}).`, 1000),
      send_requested_at: new Date().toISOString(), provenance: 'teammate_independent',
      policy: { kind: KIND, authority: CA.authorityRef(authority), recipient: staff.why, screen: 'routine', check: { ok: chk.ok, issues: chk.issues || [] }, trigger },
    };
    let w = await supabase.from('outbound_email_drafts').insert(receipt).select('id').single();
    if (w.error && /provenance|objective_id|inbound_email_id/.test(w.error.message || '')) { const { provenance: _p, objective_id: _o, inbound_email_id: _i, ...b } = receipt; w = await supabase.from('outbound_email_drafts').insert(b).select('id').single(); }
    if (w.error) return { ok: false, wait: `receipt not written, nothing sent: ${w.error.message}`, retry: true };
    const receiptId = w.data.id;

    const since = new Date(Date.now() - 60e3).toISOString();
    let sent = null; let sendError = null;
    try {
      const { html, attachments } = require('../email/persona_signature').buildPersonaEmail(persona, body, null, '');
      sent = await gs.sendAs({ from: mailbox, to: norm(p.to), subject, html, attachments });
    } catch (e) { sendError = short(e.message, 300); }
    if (sent && sent.suppressed) sendError = `suppressed: ${sent.reason}`;
    let proof = { found: false };
    for (let i = 0; i < (deps.verifyTries || 4) && !proof.found && !(sent && sent.suppressed); i++) {
      if (i) await new Promise((res) => setTimeout(res, deps.verifyDelayMs != null ? deps.verifyDelayMs : 4000));
      try { proof = await (deps.sentProof || require('./report_delivery').sentProof)(mailbox, { internetMessageId: sent && sent.internetMessageId, subject, to: norm(p.to), since }, deps); } catch (e) { proof = { found: false, error: e.message }; }
    }
    if (!proof.found) {
      await supabase.from('outbound_email_drafts').update({ status: 'unverified', last_error: sendError || proof.error || 'not found in Sent Items yet' }).eq('id', receiptId);
      return { ok: false, wait: `not verified in Sent Items${sendError ? ` (send error: ${sendError})` : ''}; never resent`, receipt_id: receiptId, retry: false };
    }
    const { error: ue } = await supabase.from('outbound_email_drafts').update({ status: 'sent', conversation_id: proof.conversationId || null, sent_at: proof.sentDateTime, sent_from: mailbox, sent_internet_message_id: proof.internetMessageId, verified_at: new Date().toISOString(), last_error: null }).eq('id', receiptId);
    if (ue) console.warn('[internal_request] receipt not updated:', ue.message);
    const audit = await CA.recordSendAudit(supabase, { persona, authority, receiptId, inbound: { id: objectiveId, subject, community_id: row.community_id || null }, screenResult: [], check: chk, provenance: 'teammate_independent', to: [norm(p.to)], kind: 'initiated' });
    // Track it on the inquiry: the objective waits on the staff member until her answer is linked back.
    let tracked = null;
    try {
      tracked = await WI.recordInfoRequest(supabase, row.id, { askedName: p.recipient_name, askedEmail: norm(p.to), question: p.question, askedBy: persona, via: 'email',
        internetMessageId: proof.internetMessageId || null, conversationId: proof.conversationId || (sent && sent.conversationId) || null, subject: proof.subject || subject, at: proof.sentDateTime }, { deps });
    } catch (e) { console.warn('[internal_request] sent but not tracked on the inquiry (Amanda sees the receipt):', e.message); tracked = { error: e.message }; }
    return { ok: true, sent: { receipt_id: receiptId, graph_message_id: proof.id, internet_message_id: proof.internetMessageId, sent_at: proof.sentDateTime, from: mailbox, to: proof.to, subject: proof.subject }, audit_id: audit && audit.id, tracked,
      answer: `${first} asked ${p.recipient_name} from ${mailbox} at ${proof.sentDateTime}: "${proof.subject}". The inquiry waits on ${String(p.recipient_name).split(' ')[0]}'s answer.` };
  } catch (e) { return { ok: false, wait: `failed: ${short(e.message, 300)}`, retry: true }; }
}

module.exports = { KIND, validateSpec, staffRecipient, compose, request };
