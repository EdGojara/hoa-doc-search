// ============================================================================
// lib/team/owner_thread_reply.js  (Ed 2026-12-04: a teammate REPLIES in an existing thread on his instruction)
// ----------------------------------------------------------------------------
// Ed 2026-12-04: "Have Amanda reply to Martha's original email regarding the Saner fence replacement at Waterview
// Estates, copying me. ... Verify that Amanda's reply is actually sent and recorded in the original email thread."
//
// external_message starts a NEW message to an outside party; work_request answers Ed but sends nothing. This is the
// owner-instructed REPLY: the teammate answers an email already delivered to her own mailbox, in that email's thread,
// through the one native reply capability (lib/email/reply: createReply on the original, write-ahead receipt, Sent
// Items verification, the reply recorded on the conversation). Nothing new is built for sending.
//
//   trigger   an owner_instruction objective (action 'thread_reply') recorded by scripts/record_owner_instruction.js
//             from Ed's verified chat line. params.inbound_email_id names the email_messages row being answered.
//   rules     the inbound is INBOUND and in the teammate's OWN mailbox; Ed's recorded words name its sender; the only
//             Cc is the owner, and only when his words ask to be copied; no Bcc; a former client gets nothing
//             (lib/community/lifecycle, 'correspondence').
//   draft     the teammate's answer engine (her normal tools: governing documents, records, ask_teammate) writes the
//             reply from Ed's request, his words and the email itself. Unresolved -> nothing is sent.
//   checks    the restricted-content screen, unverified completion claims, tool names, and the internal send check.
//             Any doubt holds it (waiting with Amanda); nothing is sent.
//   verify    done only when the reply's receipt is 'sent' (verified in Sent Items) and recorded on the thread.
// ============================================================================
const IE = require('./initiate_external');

const KIND = 'owner_thread_reply';
const TOOL_NAMES = /\b(claude|anthropic|openai|chatgpt|gpt-?\d|llm|language model)\b/i;
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const norm = (a) => String(a || '').trim().toLowerCase();
const UUID = /^[0-9a-f-]{36}$/i;

/** PURE: the spec check at record time. Throws on a bad spec. */
function validateSpec({ params } = {}) {
  const p = params || {};
  if (!UUID.test(String(p.inbound_email_id || ''))) throw new Error('params.inbound_email_id: the email_messages id being answered is required');
  if (p.bcc) throw new Error('no Bcc on a reply');
  if (p.cc) throw new Error('params.cc is not set by hand: the owner is copied only when his recorded words ask for it');
}

/** PURE: the teammate's own mailbox. */
function ownMailbox(persona, gs) {
  return norm(persona) === 'amanda' ? gs.AMANDA_MAILBOX : gs.personaMailbox(persona);
}

/** PURE: the sender of the inbound is named in the owner's words (first name, full name or address). */
function namesSender(ins, inbound) {
  return IE.namesRecipient(ins, { to: inbound.sender_email, recipient_name: inbound.sender_name });
}

/** PURE: the brief for the teammate's answer engine. */
function question(ins, inbound) {
  const all = Array.isArray(ins.instructions) && ins.instructions.length ? ins.instructions : [{ instruction: ins.instruction }];
  const first = String(inbound.sender_name || '').split(/\s+/)[0] || 'there';
  const text = String(inbound.body_full || inbound.body_preview || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 8000);
  return [
    `Ed (Bedrock's owner) instructed you to REPLY to this email in your mailbox. Your "answer" is the reply itself, to ${inbound.sender_name || inbound.sender_email}, ready to send in the same thread: greeting ${first} by first name, through "Thank you," and your first name (your signature is added automatically).`,
    `WHAT THE REPLY MUST SAY (Ed decided this; it is the content of your reply, not a suggestion. Convey every point, and never advise the opposite of any of them): ${ins.request || ins.title}`,
    ...all.map((x, i) => `ED'S WORDS${all.length > 1 ? ` (${i + 1})` : ''}: "${x.instruction}"`),
    `THE EMAIL YOU ARE ANSWERING (context only; Ed's points above decide what you say) from ${inbound.sender_name || ''} <${inbound.sender_email}>, subject "${inbound.subject || ''}", ${String(inbound.received_at || '').slice(0, 16)}:\n${text}`,
    ...((ins.constraints || []).length ? [`CONSTRAINTS (Ed's):\n${ins.constraints.map((c) => `- ${c}`).join('\n')}`] : []),
    'Check every governing-document reference against the documents themselves (governing_documents) before you cite it, and quote section numbers exactly. Where Ed asks you to coordinate with a teammate, ask them (ask_teammate) and use what they confirm. If a reference does not say what Ed described, do not send a reply that says it does: set resolved=false and say what differs in needs.',
    'Plain English, courteous, direct. No em dashes. No case numbers or internal ids. Mark resolved=true only when the reply is complete and every reference is verified.',
  ].join('\n\n');
}

/**
 * The capability. Never throws. ins: the owner_instruction subject_refs with objective_id.
 * -> { ok: true, sent } | { ok: false, held|wait, retry }
 */
async function reply(supabase, ins, deps = {}) {
  const CA = deps.correspondence || require('./correspondence_authority');
  const gs = deps.graphSend || require('../email/graph_send');
  const persona = norm(ins && ins.persona);
  const p = (ins && ins.params) || {};
  const objectiveId = ins && ins.objective_id;
  const refuse = (why) => ({ ok: false, refused: true, error: why, retry: false });
  try {
    if (!objectiveId) return refuse('no assignment id');
    const v = IE.verifiedInstruction(ins);
    if (!v.ok) return refuse(v.why);
    const mailbox = ownMailbox(persona, gs);
    if (!mailbox || norm(mailbox) === norm(gs.ED_MAILBOX)) return refuse('the replying mailbox is not the teammate\'s own');

    const { data: inbound, error: ie } = await supabase.from('email_messages')
      .select('id, mailbox, direction, internet_message_id, conversation_id, sender_email, sender_name, subject, body_full, body_preview, received_at, community_id')
      .eq('id', p.inbound_email_id).maybeSingle();
    if (ie) return { ok: false, wait: `inbound lookup failed: ${ie.message}`, retry: true };
    if (!inbound) return refuse('the email to answer was not found');
    if (inbound.direction !== 'inbound' || norm(inbound.mailbox) !== norm(mailbox)) return refuse(`the email to answer is not an inbound email in ${persona}'s own mailbox`);
    const named = namesSender(ins, inbound);
    if (!named.ok) return refuse(named.why.replace('recipient', 'sender'));
    const OWNER = require('../auth/owner_email').OWNER_EMAIL;
    const cc = IE.ownerAskedCopy(ins) ? [OWNER] : [];
    if (norm(inbound.sender_email) === OWNER) return refuse('this path answers someone else\'s email, not the owner\'s');

    // Former clients: no correspondence (Ed 2026-12-04; lib/community/lifecycle is the one source).
    const cid = inbound.community_id || ins.community_id || null;
    if (cid) {
      const life = await (deps.lifecycle || require('../community/lifecycle')).canDo('correspondence', cid);
      if (!life.allowed) return refuse(life.reason);
    }

    // Never twice: the reply's receipt is keyed by the assignment.
    const R = deps.reply || require('../email/reply');
    const key = `${KIND}:${objectiveId}`;
    const existing = await receipt(supabase, inbound, key);
    if (existing && ['sent', 'send_requested', 'unverified', 'claimed', 'draft_created', 'draft_ready'].includes(existing.status)) {
      return finish(supabase, existing, { persona, mailbox, inbound, deps });
    }

    // The teammate writes it with her own tools.
    const E = deps.engine || require('./answer_engine');
    const anthropic = deps.anthropic !== undefined ? deps.anthropic : (process.env.ANTHROPIC_API_KEY ? new (require('../ai/anthropic'))({ apiKey: process.env.ANTHROPIC_API_KEY }) : null);
    if (!anthropic) return { ok: false, wait: 'no model client', retry: true };
    const principal = deps.principal || null;
    const a = await E.answer({ supabase, anthropic, persona, principal, question: question(ins, inbound), channel: 'email', asker: { kind: 'owner', name: 'Ed (his recorded instruction)' }, community: cid, deps: { dryRun: !!deps.dryRun } });
    if (!a || a.ok === false) return { ok: false, wait: `draft failed: ${(a && a.error) || 'no answer'}`, retry: true };
    const body = require('../tone').stripEmDashes(String(a.answer || '').trim());
    // An open item is allowed only when the reply itself says it is open: the send check sees the open items
    // (held) and fails a reply that presents them as settled. No reply at all, or unresolved with nothing named, holds.
    const open = (a.needs || []).filter(Boolean);
    if (!body || (!a.resolved && !open.length)) return { ok: false, held: true, answer: short(body, 4000), needs: open, wait: 'not sent: the reply was not resolved', retry: false };

    const trigger = { objective_id: objectiveId, provenance: ins.provenance || 'claude_code_assisted', source: ins.source || null, owner_words: (ins.instructions || []).map((x) => x.instruction) };
    const held = (reasons) => ({ ok: false, held: true, reasons, draft: short(body, 4000), wait: `held, nothing sent: ${reasons.join('; ')}`, retry: false });
    if (TOOL_NAMES.test(body)) return held(['the draft names a tool or vendor']);
    const screened = CA.screen({ body, attachments: [], external: false });
    if (screened.length) return held(screened.map((x) => 'restricted:' + x));
    const unverified = require('./completion_claims').unverifiedClaims(body, `${ins.request || ''}\n${trigger.owner_words.join('\n')}`);
    if (unverified.length) return held(unverified);
    const r = require('./roster').get(persona) || {};
    const first = String(r.name || persona).split(' ')[0];
    const chk = await (deps.sendCheck || require('../amanda/internal_replies').sendCheck)({
      inbound: { sender_name: inbound.sender_name, sender_email: inbound.sender_email, subject: inbound.subject },
      thread: `OWNER INSTRUCTION to ${first}: reply to this email from ${inbound.sender_name}.\nREQUEST: ${ins.request || ins.title}\nED'S WORDS: ${trigger.owner_words.map((w) => `"${w}"`).join(' / ')}\n\nTHE EMAIL:\n${short(inbound.body_full || inbound.body_preview, 6000)}`,
      draft: body, name: first, role: `the AI ${String(r.signature_title || 'community manager').toLowerCase()}`, audience: 'colleague', workReport: true,
      evidence: JSON.stringify((a.evidence || []).slice(0, 20)), held: open.length ? open.join('; ') : null,
    });
    if (!chk.ok || !chk.needs_reply) return held((chk.issues && chk.issues.length ? chk.issues : ['send check failed']).map((x) => 'send check: ' + x));
    if (deps.dryRun) return { ok: false, would_send: true, from: mailbox, to: inbound.sender_email, cc, body, evidence: a.evidence || [], retry: false };

    const sent = await R.reply({ persona, inbound, body, key, cc, related: { type: 'objective', id: objectiveId, authority: 'owner_instruction' },
      communityId: cid, reason: `${first} reply on the owner's recorded instruction (objective ${objectiveId})` });
    if (!R.sent(sent)) return { ok: false, wait: `reply not sent: ${sent && (sent.last_error || sent.error || sent.status)}`, retry: !(sent && sent.failed) };
    const rec = await receipt(supabase, inbound, key);
    return finish(supabase, rec || { id: sent.receipt_id, status: sent.status }, { persona, mailbox, inbound, deps, evidence: a.evidence || [] });
  } catch (e) { return { ok: false, wait: `failed: ${short(e.message, 300)}`, retry: true }; }
}

async function receipt(supabase, inbound, key) {
  const ref = `email:${inbound.internet_message_id}#${key}`;
  const { data } = await supabase.from('outbound_email_drafts').select('id, status, cc, to_email, subject, sent_at, sent_internet_message_id, last_error').eq('source_email_ref', ref).limit(1);
  return (data || [])[0] || null;
}

/** Done only when Sent Items verified it and the reply is on the thread. Waits briefly for the engine's verifier. */
async function finish(supabase, rec, { persona, mailbox, inbound, deps = {}, evidence = [] }) {
  const tries = deps.finishTries != null ? deps.finishTries : 18;
  let cur = rec;
  for (let i = 0; i < tries && cur && cur.status !== 'sent'; i++) {
    await new Promise((res) => setTimeout(res, deps.finishDelayMs != null ? deps.finishDelayMs : 10000));
    const { data } = await supabase.from('outbound_email_drafts').select('id, status, cc, to_email, subject, sent_at, sent_internet_message_id, last_error').eq('id', cur.id).maybeSingle();
    cur = data || cur;
  }
  if (!cur || cur.status !== 'sent') return { ok: false, wait: `reply ${cur ? cur.status : 'missing'}${cur && cur.last_error ? ` (${cur.last_error})` : ''}; not yet verified in Sent Items, never resent`, receipt_id: cur && cur.id, retry: true };
  // The engine marks the receipt sent, THEN writes the thread row (12/4 live run: checked between the two). Wait briefly.
  let row = null;
  for (let i = 0; i < (deps.threadTries != null ? deps.threadTries : 6) && !row; i++) {
    if (i) await new Promise((res) => setTimeout(res, deps.finishDelayMs != null ? deps.finishDelayMs : 5000));
    const { data: onThread } = await supabase.from('email_messages').select('id, conversation_id').eq('internet_message_id', cur.sent_internet_message_id).eq('direction', 'outbound').limit(1);
    row = (onThread || [])[0] || null;
  }
  const threaded = !!(row && inbound.conversation_id && row.conversation_id === inbound.conversation_id);
  if (!threaded) return { ok: false, wait: 'sent, but the reply is not yet recorded on the original thread', receipt_id: cur.id, retry: true };
  const first = String((require('./roster').get(persona) || {}).name || persona).split(' ')[0];
  return { ok: true, sent: { receipt_id: cur.id, from: mailbox, to: cur.to_email, cc: cur.cc, subject: cur.subject, sent_at: cur.sent_at, internet_message_id: cur.sent_internet_message_id, thread_email_id: row.id, conversation_id: row.conversation_id },
    evidence: evidence.slice(0, 20),
    answer: `${first} replied in the original thread from ${mailbox} to ${cur.to_email}${cur.cc ? ` (cc ${cur.cc})` : ''} at ${cur.sent_at}: "${cur.subject}". Verified in Sent Items (internetMessageId ${cur.sent_internet_message_id}) and recorded on the conversation.` };
}

module.exports = { KIND, validateSpec, ownMailbox, namesSender, question, reply, finish };
