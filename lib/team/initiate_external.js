// ============================================================================
// lib/team/initiate_external.js  (Ed Gojara 2026-12-03: a teammate STARTS an outside message on his instruction)
// ----------------------------------------------------------------------------
// Ed 2026-12-03: "Have Amanda send Francis's email now through her existing authorized sending workflow."
// Routine correspondence (lib/team/correspondence_authority, Ed 2026-12-01) only REPLIES to mail already in the
// teammate's mailbox. This is the one way a teammate starts a NEW message to an outside address, and only when the
// owner recorded an instruction that names the recipient. Never on the teammate's own initiative.
//
//   trigger    an owner_instruction objective (lib/team/owner_instructions, action 'external_message'), recorded by
//              scripts/record_owner_instruction.js from Ed's verified chat line (owner_chat evidence: session,
//              message uuid, line sha256). The recipient (params.to, params.recipient_name) must be named in Ed's
//              recorded words (his name or the address). No verified source, no send.
//   role       the teammate's existing routine-correspondence role classes (CA.inRole with params.role_class, e.g.
//              vendor_general) and her active delegated_authorities row (migration 631). Nothing is widened.
//   mailboxes  from her OWN mailbox only (the mailbox guard's allow-list; never Ed's). Exactly one recipient, outside
//              Bedrock: any @bedrocktx.com address (staff personal mailboxes, Ed, the archives, the team) is refused.
//              No Bcc; the only Cc is the owner when his words ask to be copied. Nothing is read from or quoted out of anyone else's mailbox; an earlier thread may be
//              referenced by its subject only (params.subject).
//   draft      the teammate's own drafter (team.amanda_email_draft) from the request, Ed's words and his constraints.
//   checks     the same as her replies: the external restricted-content screen including the disclosure scan
//              (scanExternalDisclosure), unverified completion claims, no tool or vendor-of-AI names, the external
//              send check (team.amanda_internal_send_check, audience external). Any doubt holds the message: it is
//              staged in the Draft Queue for a person with the reasons, the assignment waits with Amanda, nothing
//              is sent.
//   send       a write-ahead receipt (outbound_email_drafts, send_requested) BEFORE graph_send.sendAs, the branded
//              signature (persona_signature.buildPersonaEmail); never sent twice (one receipt per assignment).
//   verify     Sent Items (report_delivery.sentProof): the Graph message id, internetMessageId and time.
//   audit      audit_events under her routine_correspondence authority (CA.recordSendAudit, kind 'initiated'),
//              provenance teammate_independent for the send; the trigger's provenance (claude_code_assisted, Claude
//              Code recorded Ed's words) is kept on the receipt.
// ============================================================================
const { route: aiRoute } = require('../ai/router');
// Ed 2026-12-03 23:30: "Copy me on the email." The owner (only) may be copied when his recorded words ask for it.

const KIND = 'owner_instruction_message';
const INTERNAL = /@bedrocktx\.com$/i;
const ADDRESS = /^[^\s@,;<>]+@[^\s@,;<>]+\.[a-z]{2,}$/i;
const TOOL_NAMES = /\b(claude|anthropic|openai|chatgpt|gpt-?\d|llm|language model|trusted\s+ai)\b/i;
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const norm = (a) => String(a || '').trim().toLowerCase();

/** PURE: every recorded instruction carries a verified owner_chat source. -> { ok, why } */
function verifiedInstruction(ins) {
  if (!ins || ins.kind !== 'owner_instruction') return { ok: false, why: 'not a recorded owner instruction' };
  const all = Array.isArray(ins.instructions) && ins.instructions.length ? ins.instructions : [{ instruction: ins.instruction, source: ins.source }];
  for (const x of all) {
    const s = (x && x.source) || {};
    if (s.channel !== 'owner_chat' || !s.session_id || !s.message_uuid || !/^[0-9a-f]{64}$/i.test(String(s.line_sha256 || '')) || !String((x && x.instruction) || '').trim()) {
      return { ok: false, why: 'the owner instruction has no verified source (owner_chat session, message and line hash)' };
    }
  }
  return { ok: true, why: 'verified owner instruction' };
}

/** PURE: the owner's recorded words name the recipient (first name, full name or address). -> { ok, why } */
function namesRecipient(ins, { to, recipient_name: name } = {}) {
  const all = Array.isArray(ins && ins.instructions) && ins.instructions.length ? ins.instructions : [{ instruction: ins && ins.instruction }];
  const words = all.map((x) => String((x && x.instruction) || '')).join('\n').toLowerCase();
  const first = norm(name).split(/\s+/)[0];
  const hit = (to && words.includes(norm(to))) || (norm(name) && words.includes(norm(name))) || (first && first.length >= 3 && new RegExp(`\\b${first.replace(/[^a-z]/g, '')}\\b`).test(words));
  return hit ? { ok: true, why: 'the owner named the recipient' } : { ok: false, why: `the owner's recorded words do not name the recipient (${name || to || 'none'})` };
}

// The owner may ask to be copied himself ("Copy me on the email", Ed 2026-12-03). Only the owner's own address, and
// only when his recorded words ask for it; any other Cc is refused.
const COPY_ME = /\b(copy me|copying me|cc me|cc'?ing me|c\.c\. me|include me on|keep me copied)\b/i;   // "copying me" (Ed 2026-12-04)
function ownerAskedCopy(ins) {
  const all = Array.isArray(ins && ins.instructions) && ins.instructions.length ? ins.instructions : [{ instruction: ins && ins.instruction }];
  return all.some((x) => COPY_ME.test(String((x && x.instruction) || '')));
}

/**
 * PURE (given the mailbox guard): the sender and recipient rules. -> { ok, why, mailbox? }
 * One outside recipient; from the teammate's own mailbox; never Ed's mailbox; no Bcc; Cc only the owner at his request.
 */
function mailboxRules(persona, { to, cc, bcc } = {}, deps = {}, { ownerCopy = false } = {}) {
  const gs = deps.graphSend || require('../email/graph_send');
  const MG = deps.mailboxGuard || require('../email/mailbox_guard');
  const OWNER = require('../auth/owner_email').OWNER_EMAIL;
  const mailbox = norm(persona) === 'amanda' ? gs.AMANDA_MAILBOX : gs.personaMailbox(persona);
  if (!mailbox || norm(mailbox) === norm(gs.ED_MAILBOX) || norm(mailbox) === OWNER) return { ok: false, why: 'the sending mailbox is not the teammate\'s own' };
  if (!MG.isMailboxAllowed(mailbox)) return { ok: false, why: 'own mailbox refused by the mailbox guard (not on the allow-list)' };
  if (bcc && String(bcc).trim()) return { ok: false, why: 'no Bcc on an initiated outside message' };
  const ccList = String(cc || '').split(/[,;\s]+/).map(norm).filter(Boolean);
  if (ccList.length && !(ownerCopy && ccList.length === 1 && ccList[0] === OWNER)) return { ok: false, why: 'the only Cc allowed is the owner, and only when his recorded words ask to be copied' };
  const a = norm(to);
  if (!ADDRESS.test(a)) return { ok: false, why: 'exactly one plain recipient address is required' };
  if (INTERNAL.test(a) || a === OWNER || MG.isReadOnlyMailbox(a) || MG.isMailboxAllowed(a)) return { ok: false, why: 'protected mailbox: the recipient is a Bedrock mailbox (staff, owner, team or archive); this path only writes to outside parties' };
  return { ok: true, why: `own mailbox to one outside recipient${ccList.length ? ', owner copied at his request' : ''}`, mailbox, cc: ccList };
}

/** PURE: the spec check at record time (lib/team/owner_instructions.record). Throws on a bad spec. */
function validateSpec({ persona, params } = {}) {
  const CA = require('./correspondence_authority');
  if (!CA.ROLES[norm(persona)]) throw new Error(`${persona} has no routine-correspondence role; an outside message is not hers to send`);
  const p = params || {};
  if (!ADDRESS.test(norm(p.to))) throw new Error('params.to: one outside recipient address is required');
  if (INTERNAL.test(norm(p.to))) throw new Error('params.to: a Bedrock mailbox is never the recipient of an initiated outside message');
  if (!String(p.recipient_name || '').trim()) throw new Error('params.recipient_name is required (as the owner named the recipient)');
  if (!String(p.role_class || '').trim()) throw new Error('params.role_class is required (one of the teammate\'s role classes, e.g. vendor_general)');
  if (p.bcc) throw new Error('no Bcc on an initiated outside message');
  if (p.cc && norm(p.cc) !== require('../auth/owner_email').OWNER_EMAIL) throw new Error('the only Cc allowed is the owner (at his request)');
}

function prompt({ persona, ins, p }) {
  const r = require('./roster').get(persona) || {};
  const name = r.name || 'Amanda Albright'; const title = r.signature_title || 'Community Manager';
  const all = Array.isArray(ins.instructions) && ins.instructions.length ? ins.instructions : [{ instruction: ins.instruction }];
  return `You are ${name}, ${title} at Bedrock Association Management. Ed Gojara, Bedrock's owner, asked you to write a NEW email from you to ${p.recipient_name} <${p.to}>${p.recipient_org ? ` at ${p.recipient_org}` : ''}.

WHAT ED ASKED YOU TO SEND: ${ins.request || ins.title}

ED'S WORDS: ${all.map((x) => `"${x.instruction}"`).join(' / ')}
${(ins.constraints || []).length ? `\nED'S CONSTRAINTS:\n${ins.constraints.map((c) => `- ${c}`).join('\n')}\n` : ''}${p.subject ? `\nThe email continues an earlier conversation with this person under the subject "${p.subject}". You have not seen that conversation: do not describe, quote or summarize it, and do not claim anything was said in it.\n` : ''}
RULES:
- Ask exactly what Ed asked, clearly and briefly. It is a question; it decides, accepts, agrees to and promises nothing.
- State nothing as done or true unless Ed's request says so.
- No figures except those in Ed's request. Never mention Bedrock's margins, costs, revenue, or what any processor charges Bedrock.
- You have no calendar and cannot attend anything: never offer a call or a meeting.
- Greet ${String(p.recipient_name).split(' ')[0]} by first name. Courteous, direct, plain English. No em-dashes, use commas.
- Close with "Thank you," and your first name. Your signature is added automatically.

${require('../ai/customer_writing_standard').EXTERNAL_DISCLOSURE_STANDARD}

Return ONLY a JSON object: {"body": "<the email, greeting through sign-off>"}`;
}

/** The teammate's drafter. -> { subject, body } | { error } */
async function draftMessage({ persona, ins, p }, deps = {}) {
  const c = deps.anthropic !== undefined ? deps.anthropic : (process.env.ANTHROPIC_API_KEY ? new (require('../ai/anthropic'))({ apiKey: process.env.ANTHROPIC_API_KEY }) : null);
  if (!c) return { error: 'no model client', transient: true };
  let last = 'unreadable';
  for (let i = 0; i < 2; i++) {
    try {
      const r = await c.messages.create({ model: aiRoute('team.amanda_email_draft'), max_tokens: 1500, messages: [{ role: 'user', content: prompt({ persona, ins, p }) }] });
      const raw = ((r && r.content) || []).filter((b) => b && b.type === 'text').map((b) => b.text || '').join('\n');
      const j = require('../ai/model_json').parseModelJson(raw, { required: ['body'], strings: ['body'] });
      if (!j.ok) { last = j.error; continue; }
      const T = require('../tone');
      return { subject: short(p.subject || ins.title || 'Question from Bedrock Association Management', 200), body: T.stripEmDashes(String(j.value.body).trim()) };
    } catch (e) { last = short(e.message, 160); }
  }
  return { error: `draft failed: ${last}`, transient: true };
}

/** Stage a held message in the Draft Queue for a person. Never throws. -> id | null */
async function stageHeld(supabase, { persona, mailbox, p, subject, body, reasons, objectiveId, trigger }) {
  try {
    const row = { persona, from_mailbox: mailbox, to_email: p.to, to_name: p.recipient_name || null, subject, body_text: body, draft_kind: KIND,
      related_type: 'objective', related_id: objectiveId, source_email_ref: `${KIND}:${objectiveId}`, ai_drafted: true, status: 'draft', disposition: 'needs_review',
      created_by: `${persona} (AI teammate, owner-instructed outside message)`, draft_reason: short(`Held for a person, not sent: ${reasons.join('; ')}`, 1000),
      policy: { kind: KIND, held: reasons, trigger } };
    let ins = await supabase.from('outbound_email_drafts').insert(row).select('id').single();
    if (ins.error && /column|schema cache/i.test(ins.error.message || '')) { const { disposition: _d, policy: _p, ...b } = row; ins = await supabase.from('outbound_email_drafts').insert(b).select('id').single(); }
    if (ins.error) { console.warn('[initiate_external] held draft not staged:', ins.error.message); return null; }
    return ins.data.id;
  } catch (e) { console.warn('[initiate_external] held draft not staged:', e.message); return null; }
}

/**
 * The capability: one owner-instructed outside message from the teammate's own mailbox. Never throws.
 * ins: the owner_instruction subject_refs with objective_id. -> the owner_instructions result shape
 *   { ok: true, sent: {...} } | { ok: false, held: true, reasons, draft_queue_id, retry: false } | { ok: false, wait, retry }
 */
async function initiate(supabase, ins, deps = {}) {
  const CA = deps.correspondence || require('./correspondence_authority');
  const gs = deps.graphSend || require('../email/graph_send');
  const persona = norm(ins && ins.persona);
  const p = (ins && ins.params) || {};
  const objectiveId = ins && ins.objective_id;
  const refuse = (why) => ({ ok: false, refused: true, error: why, retry: false });
  try {
    if (!CA.enabled(deps.env || process.env)) return refuse('routine correspondence is switched off (TEAM_ROUTINE_CORRESPONDENCE=off)');
    if (!objectiveId) return refuse('no assignment id');
    const v = verifiedInstruction(ins);
    if (!v.ok) return refuse(v.why);
    const named = namesRecipient(ins, p);
    if (!named.ok) return refuse(named.why);
    if (!CA.ROLES[persona]) return refuse(`${persona} has no routine-correspondence role`);
    const mb = mailboxRules(persona, p, deps, { ownerCopy: ownerAskedCopy(ins) });
    if (!mb.ok) return refuse(mb.why);
    const role = CA.inRole(persona, { classification: p.role_class, subject: p.subject || '', body: ins.request || '' });
    if (!role.ok) return refuse(role.why);
    const authority = deps.authority !== undefined ? deps.authority : await CA.loadAuthority(supabase, persona);
    if (!authority) return refuse(`${persona} holds no routine_correspondence authority`);

    // Never twice: one receipt per assignment. A sent or in-flight one is only verified, never resent.
    const { data: prior, error: pe } = await supabase.from('outbound_email_drafts').select('id, status, subject, sent_internet_message_id, sent_at').eq('source_email_ref', `${KIND}:${objectiveId}`).limit(5);
    if (pe) return { ok: false, wait: `receipt check failed: ${pe.message}`, retry: true };
    const inflight = (prior || []).find((x) => ['send_requested', 'sent', 'unverified', 'claimed'].includes(x.status));
    if (inflight) return { ok: inflight.status === 'sent', already: true, receipt_id: inflight.id, ...(inflight.status === 'sent' ? { sent: { receipt_id: inflight.id, internet_message_id: inflight.sent_internet_message_id, sent_at: inflight.sent_at } } : { wait: `a send is already ${inflight.status} (receipt ${inflight.id}); never resent`, retry: false }) };
    if ((prior || []).some((x) => x.status === 'draft')) return { ok: false, held: true, wait: 'a held draft already waits in the Draft Queue for a person', retry: false };

    const d = await (deps.draft || draftMessage)({ persona, ins, p }, deps);
    if (d.error) return { ok: false, wait: d.error, retry: !!d.transient };
    const subject = d.subject; const body = d.body;
    const trigger = { objective_id: objectiveId, provenance: ins.provenance || 'claude_code_assisted', recorded_by: ins.recorded_by || null, source: ins.source || null, owner_words: (ins.instructions || []).map((x) => x.instruction) };

    const hold = async (reasons) => {
      if (deps.dryRun) return { ok: false, held: true, reasons, would_stage: true, draft: { subject, body }, retry: false };
      const dq = await stageHeld(supabase, { persona, mailbox: mb.mailbox, p, subject, body, reasons, objectiveId, trigger });
      return { ok: false, held: true, reasons, draft_queue_id: dq, wait: `held for a person, nothing sent: ${reasons.join('; ')}`, retry: false };
    };
    if (TOOL_NAMES.test(`${subject}\n${body}`)) return hold(['the draft names a tool or vendor']);
    const screened = CA.screen({ body: `${subject}\n${body}`, attachments: [], external: true });   // includes scanExternalDisclosure
    if (screened.length) return hold(screened.map((x) => 'restricted:' + x));
    const unverified = require('./completion_claims').unverifiedClaims(body, `${ins.request || ''}\n${trigger.owner_words.join('\n')}`);
    if (unverified.length) return hold(unverified);
    const IR = require('../amanda/internal_replies');
    const r = require('./roster').get(persona) || {};
    const first = String(r.name || persona).split(' ')[0];
    const chk = await (deps.sendCheck || IR.sendCheck)({
      inbound: { sender_name: 'Ed Gojara (owner instruction)', sender_email: require('../auth/owner_email').OWNER_EMAIL, subject },
      thread: `OWNER INSTRUCTION to ${first}: write a NEW email to ${p.recipient_name} <${p.to}>. The draft is that new email (not a reply to Ed).\nREQUEST: ${ins.request || ins.title}\nED'S WORDS: ${trigger.owner_words.map((w) => `"${w}"`).join(' / ')}${(ins.constraints || []).length ? `\nCONSTRAINTS: ${ins.constraints.join('; ')}` : ''}`,
      draft: body, name: first, role: `the AI ${String(r.signature_title || 'community manager').toLowerCase()}`, audience: 'external', workReport: true,
    });
    if (!chk.ok || !chk.needs_reply) return hold((chk.issues && chk.issues.length ? chk.issues : ['send check failed']).map((x) => 'send check: ' + x));
    if (deps.dryRun) return { ok: false, would_send: true, from: mb.mailbox, to: p.to, subject, body, check: chk, retry: false };

    // Write-ahead receipt, then the send.
    const receipt = {
      draft_kind: KIND, status: 'send_requested', persona, from_mailbox: mb.mailbox, to_email: p.to, cc: mb.cc.length ? mb.cc.join(', ') : null, to_name: p.recipient_name || null, subject, body_text: body,
      source_email_ref: `${KIND}:${objectiveId}`, related_type: 'objective', related_id: objectiveId, objective_id: objectiveId, ai_drafted: true,
      created_by: `${persona} (AI teammate, owner-instructed outside message)`, draft_reason: short(`Started on the owner's recorded instruction (objective ${objectiveId}); ${role.why}.`, 1000),
      send_requested_at: new Date().toISOString(), provenance: 'teammate_independent',
      policy: { kind: KIND, authority: CA.authorityRef(authority), role: role.why, screen: 'routine', check: { ok: chk.ok, issues: chk.issues || [] }, trigger },
    };
    let w = await supabase.from('outbound_email_drafts').insert(receipt).select('id').single();
    if (w.error && /provenance|objective_id/.test(w.error.message || '')) { const { provenance: _p, objective_id: _o, ...b } = receipt; w = await supabase.from('outbound_email_drafts').insert(b).select('id').single(); }
    if (w.error) return { ok: false, wait: `receipt not written, nothing sent: ${w.error.message}`, retry: true };
    const receiptId = w.data.id;

    const since = new Date(Date.now() - 60e3).toISOString();
    let sent = null; let sendError = null;
    try {
      const { html, attachments } = require('../email/persona_signature').buildPersonaEmail(persona, body, null, '');
      sent = await gs.sendAs({ from: mb.mailbox, to: p.to, ...(mb.cc.length ? { cc: mb.cc.join(',') } : {}), subject, html, attachments });
    } catch (e) { sendError = short(e.message, 300); }
    if (sent && sent.suppressed) sendError = `suppressed: ${sent.reason}`;
    let proof = { found: false };
    for (let i = 0; i < (deps.verifyTries || 4) && !proof.found && !(sent && sent.suppressed); i++) {
      if (i) await new Promise((res) => setTimeout(res, deps.verifyDelayMs != null ? deps.verifyDelayMs : 4000));
      try { proof = await (deps.sentProof || require('./report_delivery').sentProof)(mb.mailbox, { internetMessageId: sent && sent.internetMessageId, subject, to: p.to, since }, deps); } catch (e) { proof = { found: false, error: e.message }; }
    }
    if (!proof.found) {
      await supabase.from('outbound_email_drafts').update({ status: 'unverified', last_error: sendError || proof.error || 'not found in Sent Items yet' }).eq('id', receiptId);
      return { ok: false, wait: `not verified in Sent Items${sendError ? ` (send error: ${sendError})` : ''}; never resent`, receipt_id: receiptId, retry: false };
    }
    const { error: ue } = await supabase.from('outbound_email_drafts').update({ status: 'sent', sent_at: proof.sentDateTime, sent_from: mb.mailbox, sent_internet_message_id: proof.internetMessageId, verified_at: new Date().toISOString(), last_error: null }).eq('id', receiptId);
    if (ue) console.warn('[initiate_external] receipt not updated:', ue.message);
    const audit = await CA.recordSendAudit(supabase, { persona, authority, receiptId, inbound: { id: objectiveId, subject, community_id: ins.community_id || null }, screenResult: [], check: chk, provenance: 'teammate_independent', to: [p.to], kind: 'initiated' });
    return { ok: true, sent: { receipt_id: receiptId, graph_message_id: proof.id, internet_message_id: proof.internetMessageId, sent_at: proof.sentDateTime, from: mb.mailbox, to: proof.to, cc: proof.cc, subject: proof.subject }, audit_id: audit && audit.id,
      answer: `${first} sent the message from ${mb.mailbox} to ${p.to} at ${proof.sentDateTime}: "${proof.subject}" (internetMessageId ${proof.internetMessageId}).` };
  } catch (e) { return { ok: false, wait: `failed: ${short(e.message, 300)}`, retry: true }; }
}

module.exports = { KIND, ownerAskedCopy, verifiedInstruction, namesRecipient, mailboxRules, validateSpec, prompt, draftMessage, initiate };
