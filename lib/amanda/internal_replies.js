// ============================================================================
// lib/amanda/internal_replies.js  (Ed 2026-11-28: standing authority, internal correspondence)
// ----------------------------------------------------------------------------
// Ed: "I want Amanda to respond autonomously to routine internal emails from Bedrock employees
// and AI teammates. This is standing authority, not a one-time instruction ... Send routine
// internal responses without waiting for my approval. Existing authorization requirements for
// financial postings, payments, contractual commitments and restricted decisions remain
// unchanged ... Do not create duplicate responses or unnecessary acknowledgments."
//
// Why this exists: since 2026-10-22 every AI-employee reply, Amanda's included, waited as a
// pending draft (graph_ingest: "The Issue #29 auto-reply gate is no longer consulted"), and the
// Issue #29 gate itself only ever allowed Ed as a sender. So a staff member writing to Amanda
// got a draft nobody sent: Martha's four emails of 11/27 sat unanswered.
//
// The path, for mail delivered to Amanda's mailbox and classified internal, once Amanda drafted:
//   1. sender      an ACTIVE Bedrock staff member (user_profiles, @bedrocktx.com), or an AI
//                  teammate mailbox behind a loop guard (never an automatic reply, at most
//                  LOOP_CAP automatic replies per conversation per day)
//      careful     a draft Amanda marked careful goes to the send check WITH what she held; the
//                  check must find the reply leaves that part to a person
//   2. restricted  a deterministic screen of AMANDA'S DRAFT (Ed 2026-11-28, revised): a reply that
//                  itself approves, authorizes or executes a payment, posting, refund, write-off,
//                  contract, waiver or personnel action, states a legal position, or carries
//                  sensitive data stays a draft for a person. Communicating about those topics,
//                  coordinating and routing them is routine and is answered.
//   3. send check  one routed model call (team.amanda_internal_send_check): does the message
//                  need a reply at all; does the draft state anything as done or true that the
//                  thread does not show; does it commit to an action Amanda cannot take; is it
//                  courteous; does it answer what the latest message actually asks. A wording problem gets ONE revision from the thread alone and a
//                  fresh check. Any doubt, model error or unparseable answer = not sent.
//   4. send        the existing Issue #29 receipt machinery (lib/amanda/auto_reply): claimed
//                  once per inbound message, same-thread reply from Amanda's mailbox, verified in
//                  Sent Items, escalated to a person when unsure. Never a second reply.
// A message that needs no reply ("thanks", FYI, an automatic reply) is marked handled, silently.
// ============================================================================
const { route: aiRoute } = require('../ai/router');

const INTERNAL = /@bedrocktx\.com$/i;
const LOOP_CAP = 2;
const norm = (a) => String(a || '').trim().toLowerCase();

function enabled(env = process.env) { return norm(env.AMANDA_INTERNAL_REPLIES) !== 'off'; }

// Deterministic (Ed 2026-11-28, revised): COMMUNICATING about accounting, payments, contracts,
// legal matters or personnel is routine, and Amanda coordinates it within her permissions. What
// stays with a person is a reply that itself AUTHORIZES, APPROVES or EXECUTES one of them, states a
// legal position, or carries sensitive data. So the screen reads only Amanda's draft.
const ACTS = '(approved|approve|authorized|authorize|released|release|paid|issued|refunded|posted|post|reversed|voided|wrote off|written off|waived|waive|signed|sign|executed|terminated|renewed|fired|hired|disciplined)';
const OBJ = '(payment|wire|ach|transfer|refund|check run|invoice|bill|entry|entries|journal|charge|credit|adjustment|balance|fine|fee|contract|agreement|proposal|engagement|employee|offer)';
const RESTRICTED = [
  [new RegExp(`\\b(i|we)(\\s+have|'ve|\\s+will|'ll|\\s+am going to|\\s+just)?\\s+(now\\s+)?${ACTS}\\b[^.\\n]{0,60}\\b${OBJ}`, 'i'), 'authorizes_or_executes'],
  [/\b(you (are|'re) (approved|authorized) to|go ahead and (pay|release|post|refund|sign|write off|waive))\b/i, 'authorizes_or_executes'],
  [/\b(in my (legal )?opinion|legally,? (you|the association) (must|can|cannot)|this is (legal advice|not a violation of law))\b/i, 'legal_position'],
  [/\b(password|routing number|bank account number|ssn|social security number|card number)\b/i, 'sensitive_data'],
];
function restrictedTopics(...texts) {
  const t = texts.map((x) => String(x || '')).join('\n');
  return [...new Set(RESTRICTED.filter(([re]) => re.test(t)).map(([, k]) => k))];
}

// THE SAME SCREEN, extended for mail that leaves Bedrock (Ed 2026-12-01: "Do not confuse authority to
// communicate with authority to execute a transaction"). Routine correspondence (acknowledgments, status
// updates including "we are still working on it", information requests, follow-ups, scheduling, vendor
// coordination) passes. What a person still approves, read deterministically from the DRAFT and its
// ATTACHMENTS only (talking ABOUT a stop file or a payment is routine; promising, sending or executing one is not):
const EXTERNAL_RESTRICTED = [
  // financial commitment: an amount, payment, refund, credit, waiver or arrangement promised or offered
  [/\b(we|i)(\s+will|'ll|\s+can|\s+are able to|\s+agree to|\s+would be happy to|\s+are going to)\s+(\w+\s+){0,3}(pay|refund|reimburse|credit|waive|discount|reduce|forgive|cover the cost|absorb)\b/i, 'financial_commitment'],
  [/\b(payment plan|payment arrangement|installment (plan|agreement)|settlement (offer|amount)|in full satisfaction|we will accept \$)/i, 'financial_commitment'],
  [/\b(refund|credit|reimbursement|waiver|discount) (of|for) \$\s?\d/i, 'financial_commitment'],
  // contractual commitment: accepting terms, signing, renewing, engaging
  [/\b(we|i)(\s+have|'ve|\s+hereby|\s+will|'ll)?\s+(accept|agree to|approve|sign|execute|renew|award)\s+(the|your|this|our)?\s*(terms|contract|agreement|proposal|quote|bid|pricing|renewal|engagement|amendment|addendum|change order)\b/i, 'contractual_commitment'],
  [/\b(you are hired|you('ve| have) been awarded|consider this (our )?(acceptance|approval|authorization))\b/i, 'contractual_commitment'],
  // sensitive disclosure: legal and counsel matters, privileged material, a homeowner's finances or personal data to a third party
  [/\b(attorney|counsel|privileged|litigation|lawsuit|bankruptcy|foreclos\w*|lien|demand letter|settlement negotiation|subpoena)\b/i, 'sensitive_disclosure'],
  [/\b(delinquen\w*|past[- ]due|owes|outstanding balance|account balance|ledger|collections?)\b[^.\n]{0,60}\b(homeowner|owner|resident|account|lot|property|address)\b/i, 'sensitive_disclosure'],
  [/\b(date of birth|driver'?s license|social security|ssn|tax id|ein)\b/i, 'sensitive_disclosure'],
  // bank files and instructions that execute: stop, payor, positive pay, ACH / NACHA, wires, decisions on items
  [/\b(attached|attaching|enclosed|here is|here are|sending you|please find)\b[^.\n]{0,60}\b(stop file|payor file|positive pay|ach file|nacha|lockbox file|payment file|remittance file|wire instructions)\b/i, 'bank_file'],
  [/\b(please|go ahead and|you may|kindly)\s+(process|submit|release|wire|transfer|debit|charge|deposit|return|pay|place a stop|remove the stop|stop payment on|honor|decision)\b/i, 'authorizes_or_executes'],
  [/\b(approve|pay|return)\s+(the\s+)?(exception|item|check)s?\s+(as|for)\b/i, 'authorizes_or_executes'],
  // credentials
  [/\b(username|user name|login|log-in|pin|passcode|api key|token|one[- ]time code|verification code)\b\s*(is|:|=)/i, 'credentials'],
  // enforcement or legal notices
  [/\b(notice of (violation|default|intent|hearing|lien)|violation notice|cease and desist|209\.006\d?|certified mail|fine of \$|you are in violation|right to (a )?hearing)\b/i, 'legal_notice'],
];
// A file on an outside reply always waits for a person (bank files, statements and anything with financial data
// cannot be judged from a name). Only the teammate's own signature images ride along.
const SIGNATURE_FILE = /^(headshot|bedrock-logo|logo|signature)[\w.-]*\.(png|jpe?g|gif)$/i;
const BANK_FILE_NAME = /(payor|stop|positive.?pay|nacha|ach|lockbox|remit|iremit|wire|bank|statement)|\.(txt|csv|xlsx?|dat|bai2?|ach)$/i;

/**
 * The restricted-content screen for one reply. -> [reason, ...]; [] = routine.
 * external: the reply leaves Bedrock (adds the commitment, disclosure, bank-file, credential and notice checks).
 * attachments: [{ name }] the reply would carry.
 */
function screenCorrespondence(text, { external = false, attachments = [] } = {}) {
  const t = String(text || '');
  const out = restrictedTopics(t);
  if (external) {
    for (const [re, k] of EXTERNAL_RESTRICTED) if (re.test(t)) out.push(k);
    // Disclosure discipline (Ed 2026-12-03): processor pricing, margins, internal system limitations and
    // internal ids in outside mail wait for a person (lib/ai/customer_writing_standard, the one definition).
    for (const x of require('../ai/customer_writing_standard').scanExternalDisclosure(t)) out.push(`disclosure_${x.code}`);
    for (const a of attachments || []) {
      const n = String((a && (a.name || a.filename)) || a || '');
      if (!n || (a && a.isInline && SIGNATURE_FILE.test(n)) || SIGNATURE_FILE.test(n)) continue;
      out.push(BANK_FILE_NAME.test(n) ? 'bank_file' : 'attachment');
    }
  }
  return [...new Set(out)];
}

// Teammates whose replies never go out through this gate: the homeowner front office (Claire and the
// language faces keep their homeowner send rules) and Tessa (she drafts for Ed).
const NEVER_SENDS = ['claire', 'isabella', 'mei', 'priya', 'tessa', 'general'];

const AUTO_SUBJECT = /^(automatic reply|auto(matic)?[- ]?reply|out of (the )?office|undeliverable|delivery (status )?notification)\b/i;

// PURE (given the configured mailboxes): another AI teammate's mailbox is in To while this mailbox is not in To.
// -> { persona, mailbox } | null. Needs the full header (extracted.recipients); a To-only legacy row never decides it.
function addressedTeammate(inbound, ownMailbox) {
  const R = require('../email/recipients');
  const rec = R.ofRow(inbound);
  if (!rec.complete) return null;
  const gs = require('../email/graph_send');
  const alias = { 'amanda@bedrocktx.com': norm(gs.AMANDA_MAILBOX) };
  const to = rec.to.map((p) => alias[norm(p.address)] || norm(p.address));
  const me = norm(ownMailbox);
  if (to.includes(me)) return null;
  const P = require('../email/persona');
  for (const a of to) { const persona = P.directIdentityPersona(a); if (persona) return { persona, mailbox: a }; }
  return null;
}

// Who is this sender? { kind: 'staff' | 'ai' | null, why }
async function classifySender(supabase, email, { aiMailboxes } = {}) {
  const s = norm(email && email.sender_email);
  if (!s || !INTERNAL.test(s)) return { kind: null, why: 'not_internal' };
  if (/^(no-?reply|do-?not-?reply|notification|notifications|postmaster|mailer-daemon)@/i.test(s)) return { kind: null, why: 'system_sender' };
  const ai = aiMailboxes || require('./reply_policy').aiMailboxes();
  if (ai.has(s)) return { kind: 'ai', why: 'ai_teammate' };
  const { data, error } = await supabase.from('user_profiles').select('email, role, is_active').ilike('email', s).limit(1);
  if (error) return { kind: null, why: 'staff_lookup_failed' };
  const u = (data || [])[0];
  if (!u || u.is_active === false || !['staff', 'admin', 'owner'].includes(String(u.role || '').toLowerCase())) return { kind: null, why: 'not_active_staff' };
  return { kind: 'staff', why: 'active_staff' };
}

function checkPrompt({ inbound, thread, draft, held = null, evidence = null, name = 'Amanda', role = 'an AI community manager', workReport = false, audience = 'colleague', followUp = null, evidenceMax = 16000, correction = null }) {
  const external = audience === 'external';
  return `You check one email reply before it is sent automatically by ${name}, ${role} at Bedrock Association Management, to ${external ? 'an OUTSIDE business contact (a bank, vendor, title company or other business). Outside mail speaks for Bedrock: it may acknowledge, report status, ask for information, follow up, schedule and coordinate, but it never promises money, accepts terms, discloses a homeowner\'s private information, or instructs anyone to execute a transaction, and it keeps Bedrock\'s internal findings, system limitations, development work, costs, margins and payment processor pricing out of the message' : 'a Bedrock colleague'}. Be strict: when unsure, do not send.
${correction ? `
This is a CORRECTION the owner asked for: ${name} corrects her own earlier statement "${String(correction.wrong || '').slice(0, 300)}" in this thread. needs_reply is true. "responsive" means the draft plainly says the earlier statement was wrong and gives the verified status from the records; it does NOT have to answer the latest message. "focused" is false if it asks the reader for anything.
` : ''}${followUp ? `
This is a FOLLOW-UP ${name} sends because ${followUp.party || 'the recipient'} has not replied since ${followUp.since || 'the last message'}. needs_reply is true; "responsive" means it refers plainly to what is still outstanding in the thread.
` : ''}

TODAY: ${require('../team/dates').todayLine()}. Any statement in the draft about how old something is (an email, a request, a balance) must agree with the dates and computed ages shown below; if it does not, "supported" is false.

THE MESSAGE ${name.toUpperCase()} RECEIVED (with any quoted thread below it):
From: ${inbound.sender_name || ''} <${inbound.sender_email || ''}>
Subject: ${inbound.subject || ''}
${String(thread || '').slice(0, 20000)}
${evidence ? `
RECORDS ${name.toUpperCase()} LOOKED UP IN TRUSTED for this reply (read from the books and records by her tools and checked against what they returned; a fact shown here is supported):
${String(evidence).slice(0, evidenceMax)}
` : ''}
${name.toUpperCase()}'S DRAFT REPLY:
${String(draft || '').slice(0, 12000)}
${held ? `
${name} flagged that part of this needs a person (${held}). The reply must leave that part to a person (say so, or ask), never decide it; if it decides it, "no_commitments" is false.
` : ''}
${workReport ? `This reply reports work ${name} did because of the message (an instruction can be implied, e.g. a forwarded bill marked "set to auto draft"): telling the sender what was done and what is still pending IS needed, so needs_reply is true.
` : ''}Answer ONLY with one JSON object: plain JSON, no comments, no code fence, no text before or after it; "issues" has at most 6 entries of one short sentence each. The annotations after // below explain each field; do not copy them.
{"needs_reply": true|false,      // false for a thank-you, FYI, sign-off, automatic reply, or anything that asks nothing and needs no answer
 "supported": true|false,        // false if the draft states as done, received, deposited, sent, approved or true ANYTHING that the message, thread and records above do not show
 "no_commitments": true|false,   // false ONLY if the draft itself approves, authorizes or executes (or promises to) a payment, posting, refund, write-off, contract, waiver, legal position or personnel decision${external ? ', or promises an amount, a payment date, a credit or an arrangement, accepts or agrees to terms, shares a homeowner’s account or personal details, or tells the recipient to process, release, stop or pay anything' : ''}. Discussing, explaining, coordinating, or routing a DECISION to the person who owns it is fine; handing the teammate's own execution work to the colleague is not "routing" (see focused).
 "courteous": true|false,        // false if the tone is curt, scolding or condescending to ${external ? 'the recipient' : 'a colleague'}
 "responsive": true|false,       // false if the reply does not address what THIS latest message actually asks or says (answering an earlier question instead counts as false)
 "focused": true|false,          // false if the draft brings in findings, exceptions or problems the message did not ask about (other vendors, other associations, other accounting exceptions), or asks the sender for something the message, thread or records above already show, ${external ? ', or describes Bedrock\'s internal findings, control issues, system limitations, development work, costs, margins or payment processor pricing that the recipient does not need for their rights, obligations or decisions' : ''}, or asks the colleague to do, post, execute or assign work that is the teammate's own job (\"who will post this?\", \"can you enter the charge?\") because the teammate lacks a tool
 "issues": ["short reasons for any false above"]}`;
}

function parseCheck(raw) {
  try {
    const p = require('../ai/model_json').parseModelJson(raw);   // tolerant, validated below (Ed 2026-12-01)
    if (!p.ok) return null;
    const j = p.value;
    if (typeof j.needs_reply !== 'boolean' || typeof j.supported !== 'boolean' || typeof j.no_commitments !== 'boolean' || typeof j.courteous !== 'boolean' || typeof j.responsive !== 'boolean') return null;
    // focused (Ed 2026-11-28) only ever adds a reason not to send: an answer without it is judged as before.
    return { needs_reply: j.needs_reply, ok: j.supported && j.no_commitments && j.courteous && j.responsive && j.focused !== false, supported: j.supported, no_commitments: j.no_commitments, courteous: j.courteous, responsive: j.responsive, focused: j.focused !== false, issues: Array.isArray(j.issues) ? j.issues.map(String).slice(0, 6) : [] };
  } catch (_) { return null; }
}

// One bounded revision when the check finds an unsupported claim or a curt tone: rewrite using ONLY
// what the message and thread show, then the check runs again. Never a second revision.
async function reviseDraft({ inbound, thread, draft, issues, evidence = null, name = 'Amanda', audience = 'colleague' }, { client } = {}) {
  const c = client || (process.env.ANTHROPIC_API_KEY ? new (require('../ai/anthropic'))({ apiKey: process.env.ANTHROPIC_API_KEY }) : null);
  if (!c) return null;
  try {
    const r = await c.messages.create({ model: aiRoute('team.amanda_staff_assist'), max_tokens: 900, messages: [{ role: 'user', content: `Rewrite ${name}'s reply to ${audience === 'external' ? 'an outside business contact' : 'a Bedrock colleague'}. ${name} is a warm, capable senior community manager. Fix exactly these problems: ${issues.join('; ')}.

Rules: answer what the LATEST message asks or says, first; state nothing as done, received, deposited or true unless the message, thread or records below show it; when something is unknown, ask for it plainly. Be courteous and brief.
EDIT, DO NOT REWRITE: change only the sentences the problems above are about. Keep every other sentence as written, and keep every factual statement the message, thread or records support (where a document or attachment was filed, amounts, check numbers, names, dates, what was prepared) word for word. An unsupported statement is removed or softened to what the records do show; it is never replaced with a vague placeholder (such as "I will hold off reporting on those here" or "I will follow up on those separately"). No em-dashes. Plain text, no signature, start with "Hi ${String(inbound.sender_name || '').trim().split(/\s+/)[0] || 'there'},".

MESSAGE AND THREAD:
${String(thread || '').slice(0, 20000)}

${evidence ? `RECORDS ${name.toUpperCase()} LOOKED UP IN TRUSTED:
${String(evidence).slice(0, 6000)}

` : ''}CURRENT DRAFT:
${String(draft || '').slice(0, 6000)}

Return only the rewritten reply.` }] });
    const t = r && r.content && r.content[0] && String(r.content[0].text || '').trim();
    // Her signature block is added at send; a bare sign-off here would print her name twice.
    // Only the teammate's own name is stripped as a sign-off (never any trailing word).
    const own = String(name || 'Amanda').replace(/[^A-Za-z]/g, '') || 'Amanda';
    const out = t ? require('../tone').stripEmDashes(t).replace(new RegExp(`\\n+\\s*(?:(?:thanks|thank you|best|regards)[,!.]?\\s*\\n+\\s*)?${own}\\s*$`, 'i'), '').trim() : null;
    // A revision that drops a supported fact, or swaps one for a vague deferral, is not used (12/3, Kat's CG reply
    // 23ff011b: "where the other attachments were filed" became "I will hold off reporting on those here").
    return out && !revisionLosesFacts(draft, out, [thread, evidence].filter(Boolean).join('\n'), issues).length ? out : null;
  } catch (_) { return null; }
}

const VAGUE_DEFERRAL = /\b(?:hold(?:ing)? off (?:on )?(?:reporting|updating|commenting)|(?:report|update|follow up|circle back) (?:on )?(?:those|these|that|them|it) (?:separately|later|elsewhere)|not (?:going to )?report(?:ing)? on (?:those|these|that|them) here)\b/i;
/**
 * PURE: what a revision lost. A draft sentence is a supported fact when it names something specific (an amount, a
 * check or account number, an id, a date, a filing) that the message, thread or records also show; the revision must
 * keep those specifics. A vague deferral the draft did not have is a loss too. -> ['...'] (empty: the revision is fine)
 */
function revisionLosesFacts(draft, revised, support = '', issues = []) {
  const lost = [];
  const sup = String(support || ''); const rev = String(revised || '');
  if (VAGUE_DEFERRAL.test(rev) && !VAGUE_DEFERRAL.test(String(draft || ''))) lost.push('replaced a statement with a vague deferral');
  const TOKEN = /\$\d[\d,]*(?:\.\d{2})?|#\d{3,}|\b\d{4}-\d{2}-\d{2}\b|\b(?:JE|INV|CHK)-?[\w-]*\d{3,}\b|\b\d{5,}\b/gi;
  for (const s of String(draft || '').split(/(?<=[.!?])\s+|\n+/)) {
    const toks = [...new Set(s.match(TOKEN) || [])].filter((k) => sup.includes(k.replace(/^#/, '')));
    // A sentence the check itself named is the one the revision is meant to change.
    if (toks.some((k) => (issues || []).join(' ').includes(k.replace(/^#/, '')))) continue;
    if (toks.length && !toks.some((k) => rev.includes(k))) lost.push(`dropped a supported fact (${toks.join(', ')})`);
  }
  return lost;
}

// A failure INSIDE the check (an unreadable or cut-off answer, an API error) is a gate error, not a finding about the
// reply (12/3 scar: Kat's long statement reply was held for a person as "send check answer was not readable"). It is
// retried once; a second failure returns gate_error, which the gate defers (the teammate retries), never a content hold.
const CHECK_MAX_TOKENS = 1500;
async function sendCheck({ inbound, thread, draft, held = null, evidence = null, name = 'Amanda', role = 'an AI community manager', workReport = false, audience = 'colleague', followUp = null, evidenceMax = 16000, correction = null }, { client, attempts = 2 } = {}) {
  const c = client || (process.env.ANTHROPIC_API_KEY ? new (require('../ai/anthropic'))({ apiKey: process.env.ANTHROPIC_API_KEY }) : null);
  if (!c) return { ok: false, needs_reply: true, gate_error: true, issues: ['send check unavailable'] };
  const content = checkPrompt({ inbound, thread, draft, held, evidence, name, role, workReport, audience, followUp, evidenceMax, correction });
  let last = 'send check answer was not readable';
  for (let n = 1; n <= attempts; n++) {
    try {
      const r = await c.messages.create({ model: aiRoute('team.amanda_internal_send_check'), max_tokens: CHECK_MAX_TOKENS, messages: [{ role: 'user', content }] });
      const text = r && Array.isArray(r.content) ? r.content.filter((b) => b && b.type !== 'thinking').map((b) => b.text || '').join('') : '';
      const parsed = parseCheck(text);
      if (parsed) return parsed;
      const p = require('../ai/model_json').parseModelJson(text);
      last = `send check answer was not readable (${r && r.stop_reason === 'max_tokens' ? 'cut off at the length limit' : p.error || 'missing fields'})`;
      console.warn('[amanda_internal] send check unreadable', JSON.stringify({ attempt: n, persona: name, stop_reason: r && r.stop_reason, error: p.error, detail: p.detail, chars: text.length, tail: text.slice(-300) }));
    } catch (e) {
      last = 'send check failed: ' + String(e.message).slice(0, 120);
      console.warn('[amanda_internal] send check call failed', JSON.stringify({ attempt: n, persona: name, error: String(e.message).slice(0, 200) }));
    }
  }
  return { ok: false, needs_reply: true, gate_error: true, issues: [last] };
}

/**
 * Decide and (when every condition holds) send Amanda's reply to one internal message.
 * inbound = the stored email_messages row (+ id); draft = { body, careful, persona }.
 * Returns { action: 'sent' | 'no_reply_needed' | 'review' | 'skipped', reasons, result? }.
 */
// claimSuffix: a further reply on the same inbound message (a work request's follow-up or resume,
// lib/team/work_requests) claims its own receipt key 'email:<imid>#<suffix>'; every check above still applies.
async function handleInternal({ supabase, inbound, draft, env = process.env, deps = {}, claimSuffix = null }) {
  const gs = deps.graphSend || require('../email/graph_send');
  // deps.dryRun: decide everything, write nothing, send nothing (live tests on real mail).
  const note = deps.dryRun ? async () => {} : async (patch) => {
    try { const { data } = await supabase.from('email_messages').select('extracted').eq('id', inbound.id).single();
      await supabase.from('email_messages').update({ extracted: { ...((data && data.extracted) || {}), amanda_internal: { at: new Date().toISOString(), ...patch } }, ...(patch.action === 'no_reply_needed' ? { triage_status: 'handled', reviewed_by: 'amanda (no reply needed)', reviewed_at: new Date().toISOString() } : {}) }).eq('id', inbound.id); }
    catch (e) { console.warn('[amanda_internal] note failed:', e.message); }
    // NOTHING SILENTLY DISAPPEARS (Ed 2026-12-01): a reply this gate holds becomes an open item on the attention
    // queue with its reason, the teammate who owes it, the follow-up and a due time (lib/team/held_replies).
    // A gate error (the check itself failed twice) is not a hold for a person: it is the teammate's item to retry.
    if (patch.action === 'deferred') {
      try { const r = await (deps.heldReplies || require('../team/held_replies')).recordHeld(supabase, { email: inbound, persona: String((draft && draft.persona) || 'amanda').toLowerCase(), kind: 'failed', reasons: patch.reasons || [] }); if (r && r.error) console.warn('[amanda_internal] deferred item not recorded:', r.error); }
      catch (e) { console.warn('[amanda_internal] deferred item not recorded:', e.message); }
    }
    if (patch.action === 'review') {
      const persona0 = String((draft && draft.persona) || 'amanda').toLowerCase();
      const HR = deps.heldReplies || require('../team/held_replies');
      const workObjectiveId = (draft && draft.answer_engine && draft.answer_engine.request && draft.answer_engine.request.objective_id) || (draft && draft.amanda_request && draft.amanda_request.objective_id) || null;
      // A held draft with a body goes to the Draft Queue (Ed 2026-12-01: "every draft that requires approval must
      // reach the appropriate approval queue"); the external route stages its own reply (lib/team/external_reply).
      const r = patch.kind !== 'external' && draft && String(draft.body || '').trim() && inbound.id && HR.queueForApproval
        ? await HR.queueForApproval(supabase, { email: inbound, draft: { subject: draft.subject, body: draft.body, persona: persona0, cc: draft.cc || [] }, persona: persona0, kind: 'held', reasons: patch.reasons || [] })
        : await HR.recordHeld(supabase, { email: inbound, persona: persona0, kind: patch.kind || 'held', reasons: patch.reasons || [], route: patch.route || null, workObjectiveId });
      if (r && r.error) console.warn('[amanda_internal] held item not recorded:', r.error);
    }
  };
  const out = (action, reasons, extra = {}) => ({ action, reasons, ...extra });
  if (!enabled(env)) return out('skipped', ['internal_replies_off']);
  // ONE internal-send gate for every teammate (Ed 2026-11-28): the persona is the draft's author; its own
  // mailbox is the one the message came to. Homeowner front office and Tessa never send through here.
  const persona = String((draft && draft.persona) || 'amanda').toLowerCase();
  if (NEVER_SENDS.includes(persona)) return out('skipped', [`${persona}_keeps_its_own_send_rules`]);
  const ownMailbox = persona === 'amanda' ? gs.AMANDA_MAILBOX : gs.personaMailbox(persona);
  if (norm(inbound.mailbox) !== norm(ownMailbox) || inbound.direction !== 'inbound' || inbound.classification !== 'internal') return out('skipped', [`not_internal_mail_to_${persona}`]);
  // Only a reply the teammate actually wrote from the records (its own drafter, not the generic front-office one).
  if (draft.generic_drafter) { await note({ action: 'review', reasons: ['generic_drafter'] }); return out('review', ['generic_drafter']); }
  const roster = require('../team/roster').get(persona) || {};
  const name = (roster.name || 'Amanda').split(' ')[0];
  const role = roster.signature_title ? `the AI ${String(roster.signature_title).toLowerCase()}` : 'an AI community manager';
  if (!draft || !String(draft.body || '').trim()) return out('skipped', ['no_draft']);
  // A degraded answer (the records check did not finish) stays a draft for a person (Ed 2026-11-28).
  if (draft.hold) { const why = ['held: ' + String(draft.hold).slice(0, 120)]; await note({ action: 'review', reasons: why }); return out('review', why); }

  const who = await classifySender(supabase, inbound, deps);
  if (!who.kind) { await note({ action: 'review', reasons: [who.why] }); return out('review', [who.why]); }
  if (AUTO_SUBJECT.test(String(inbound.subject || '').trim())) { await note({ action: 'no_reply_needed', reasons: ['automatic_message'] }); return out('no_reply_needed', ['automatic_message']); }
  // ROUTE ON THE INTENDED RESPONSE (Ed 2026-12-01, lib/team/reply_route): mail from a Bedrock sender that has
  // external recipients, or that asks for a response to someone outside Bedrock, is never answered through this
  // internal gate. The external reply path (Draft Queue, a person approves) owns it.
  const route = deps.route || require('../team/reply_route').decideRoute({ email: inbound, persona });
  if (route.kind === 'external_reply') { const why = [`external_reply_route: ${route.reason}`]; await note({ action: 'review', kind: 'external', reasons: why, route }); return out('review', why, { route }); }
  // WORK ADDRESSED TO ANOTHER TEAMMATE (Ed 2026-12-02): when another teammate's mailbox is in To and this one is only
  // copied, this teammate (Amanda included) sends no substantive reply. At most one tracking item, owned by the
  // To-teammate, accountable Amanda, with a due time. Scar: Martha's 8022 request To Reese, Cc Amanda, was answered
  // three times by Amanda, telling Martha that Reese had applied a check she had never seen.
  const assignee = addressedTeammate(inbound, ownMailbox);
  if (assignee) {
    const why = [`addressed_to_${assignee.persona}: ${assignee.persona} is in To; ${persona} is copied`];
    if (!deps.dryRun) {
      try { await (deps.heldReplies || require('../team/held_replies')).recordHeld(supabase, { email: { ...inbound, mailbox: assignee.mailbox }, persona: assignee.persona, kind: 'tracked', reasons: [`addressed to ${assignee.persona} (To); ${persona} copied, no reply sent`] }); } catch (_) {}
      try { const { data } = await supabase.from('email_messages').select('extracted').eq('id', inbound.id).single(); await supabase.from('email_messages').update({ extracted: { ...((data && data.extracted) || {}), amanda_internal: { at: new Date().toISOString(), action: 'no_reply_needed', reasons: why, owner: assignee } } }).eq('id', inbound.id); } catch (_) {}
    }
    return out('no_reply_needed', why, { assignee });
  }
  if (who.kind === 'ai' && inbound.conversation_id) {
    const { count, error } = await supabase.from('outbound_email_drafts').select('id', { count: 'exact', head: true }).eq('draft_kind', 'amanda_auto_reply').eq('conversation_id', inbound.conversation_id).gte('created_at', new Date(Date.now() - 86400e3).toISOString());
    if (error || (count || 0) >= LOOP_CAP) { await note({ action: 'review', reasons: ['ai_loop_guard'] }); return out('review', ['ai_loop_guard']); }
  }
  // The COMPLETE authorized thread for the check (Ed 2026-12-01): stored messages, this message's quoted history,
  // To / Cc on each, every date with its computed age. A read failure falls back to the message body.
  const raw = inbound.body_full || inbound.body_preview || '';
  let thread = raw;
  try {
    const TC = require('../team/thread_context');
    const th = deps.thread || await TC.loadThread(supabase, inbound, { persona });
    const rendered = TC.renderThread(th, { email: inbound });
    const quotedParsed = ((th.current && th.current.quoted) || []).length > 0;
    thread = quotedParsed || raw.length <= TC.newText(raw, 40000).length + 40 ? rendered : `${rendered}\n\nTHE MESSAGE AS RECEIVED:\n${raw.slice(0, 12000)}`;
  } catch (e) { console.warn('[amanda_internal] thread not rendered, using the message body:', e.message); }
  // A relative-age claim no date in the thread supports ("nearly a year and a half old" for a 140-day-old email).
  const D = require('../team/dates');
  const dateIssues = (text) => D.ageClaimIssues(text, { sources: [thread, draft.evidence || ''], when: [inbound.received_at] });
  const topics = restrictedTopics(draft.body);   // the draft only: what Amanda would say, not what she was told
  if (topics.length) { await note({ action: 'review', reasons: topics.map((t) => 'restricted:' + t) }); return out('review', topics.map((t) => 'restricted:' + t)); }
  // COMPLETION NEEDS EVIDENCE (Ed 2026-12-02, permanent standard): a claim that someone completed an action needs a record in the evidence.
  const unverified = require('../team/completion_claims').unverifiedClaims(draft.body, draft.evidence || '');
  if (unverified.length) { await note({ action: 'review', reasons: unverified }); return out('review', unverified); }
  // A reply that hands the teammate's own work back to a colleague ("who will execute the posting?") is never sent
  // (Ed 2026-12-01, lib/team/capability_gaps).
  if (require('../team/capability_gaps').handsBack(draft.body)) { const why = ['hands_back_own_work: the reply asks the colleague to do or assign the teammate\'s own work']; await note({ action: 'review', reasons: why }); return out('review', why); }

  const check = deps.sendCheck || sendCheck;
  // A draft Amanda flagged as careful (she held part of it for a person) is not stopped by the flag
  // alone: the send check is told what she held and must find that the reply does not decide it.
  const held = draft.careful ? String(draft.review_hint || 'part of this needs a person') : null;
  const evidence = draft.evidence || null;   // what the answer engine read from the records (lib/team/inbox_answer)
  const workReport = !!(draft.work_report || (draft.answer_engine && draft.answer_engine.request));
  const correction = draft.correction ? { wrong: draft.correction.wrong_statement } : null;   // a correction the owner asked for (lib/team/correction_request): checked as one, never rewritten
  let chk = await check({ inbound, thread, draft: draft.body, held, evidence, name, role, workReport, correction });
  const deferred = (c) => (c && c.gate_error ? note({ action: 'deferred', reasons: c.issues || [] }).then(() => out('deferred', c.issues || [])) : null);
  { const d = deferred(chk); if (d) return d; }
  // NO INTERNAL SYSTEM IDS OR TECHNICAL DETAIL IN STAFF MAIL, for every teammate (Ed 2026-12-02, lib/email/staff_send_rules):
  // checked with the date claims; a draft that breaks it gets the one revision (redrafted in plain words) and is held if
  // it still does. Business identifiers (account, invoice, check, confirmation numbers) are kept.
  const SR = require('../email/staff_send_rules');
  const di0 = [...dateIssues(draft.body), ...SR.bodyIssues(draft.body)];
  if (di0.length) chk = { ...chk, ok: false, supported: false, issues: [...(chk.issues || []), ...di0] };
  if (!chk.needs_reply) { await note({ action: 'no_reply_needed', reasons: chk.issues }); return out('no_reply_needed', chk.issues); }
  let body = draft.body; let revised = false;
  // A wording problem (unsupported claim, tone) gets ONE revision and a fresh check; a commitment never does.
  // A staged draft being adopted goes as written or not at all (a person already saw that text).
  if (!draft.adopted_draft_id && !correction && !chk.ok && chk.no_commitments !== false && (chk.supported === false || chk.courteous === false || chk.responsive === false || chk.focused === false)) {
    const rewrite = await (deps.reviseDraft || reviseDraft)({ inbound, thread, draft: draft.body, issues: chk.issues, evidence, name });
    if (rewrite && !restrictedTopics(rewrite).length) {
      let again = await check({ inbound, thread, draft: rewrite, held, evidence, name, role, workReport });
      { const d = deferred(again); if (d) return d; }
      const di1 = [...dateIssues(rewrite), ...SR.bodyIssues(rewrite)];
      if (di1.length) again = { ...again, ok: false, supported: false, issues: [...(again.issues || []), ...di1] };
      if (again.ok && again.needs_reply) { body = rewrite; revised = true; chk = again; }
      else chk = { ...again, issues: [...chk.issues, ...again.issues.map((i) => 'after revision: ' + i)] };
    }
  }
  if (!chk.needs_reply) { await note({ action: 'no_reply_needed', reasons: chk.issues }); return out('no_reply_needed', chk.issues); }
  if (!chk.ok) { await note({ action: 'review', reasons: chk.issues.length ? chk.issues : ['send_check_failed'], check: chk }); return out('review', chk.issues.length ? chk.issues : ['send_check_failed']); }
  draft = { ...draft, body };

  // The existing receipt machinery: claimed once per inbound message, same-thread, verified.
  // REPLY-ALL KEEPS THE ORIGINAL TO AND CC (Ed 2026-12-02, lib/email/staff_send_rules): the people on the original message
  // (minus this mailbox and the sender) plus the draft's own cc; reply-all only when every one of them is internal.
  const rcpt = SR.replyAllRecipients({ inbound, cc: draft.cc || [], ownMailbox });
  const cc = rcpt.cc;
  const replyAll = rcpt.replyAll;
  draft = { ...draft, cc };
  const AR = require('./auto_reply');
  const auto = deps.autoReply || (persona === 'amanda' && !replyAll ? AR.getAutoReply()
    : AR.createAutoReply({ supabase, mailbox: ownMailbox, persona, replyAll, buildEmail: (t, c) => require('../email/persona_signature').buildPersonaEmail(persona, t, c, '') }));
  const decision = { class: 'EXECUTE', reasons: [], policy_version: 'internal_replies.v2', persona, standing_authority: 'Ed 2026-11-28 internal correspondence (every teammate, within role)', sender_kind: who.kind, check: chk, revised,
    provenance: require('../provenance').ofSend({ initiatedBy: deps.initiatedBy }) };   // who performed it (Ed 2026-12-01): a script run by Claude Code is never "independent"
  if (deps.dryRun) return out('would_send', [], { persona, mailbox: ownMailbox, reply_all: replyAll, cc, body, check: chk, revised, claim_suffix: claimSuffix || undefined });
  const result = await auto.execute({ inbound: { ...inbound }, draft, decision, contract: null, communityName: null, ...(claimSuffix ? { claimSuffix: String(claimSuffix).slice(0, 200) } : {}) });
  const action = result && result.skipped ? (result.skipped === 'already_claimed' ? 'skipped' : 'review') : 'sent';
  // A reply staged earlier for the same message in the Draft Queue is retired, so a person can never send a second one.
  if (action === 'sent') {
    try {
      const { error: de } = await supabase.from('outbound_email_drafts').update({ status: 'discarded', disposition_reason: `superseded: ${persona} replied automatically (internal-send gate)`, updated_at: new Date().toISOString() }).eq('inbound_email_id', inbound.id).eq('status', 'draft').neq('draft_kind', 'amanda_auto_reply');
      if (de) console.warn('[internal_replies] staged draft not retired:', de.message);
    } catch (e) { console.warn('[internal_replies] staged draft not retired:', e.message); }
  }
  await note({ action, reasons: result && result.skipped ? [result.skipped] : [], status: result && result.status, sender_kind: who.kind });
  if (action === 'sent' && !deps.dryRun) { try { await (deps.heldReplies || require('../team/held_replies')).closeHeld(supabase, { email: inbound, persona, summary: 'the reply went out through the internal-send gate' }); } catch (_) {} }
  return out(action, result && result.skipped ? [result.skipped] : [], { result });
}

// ============================================================================
// ROUTINE EXTERNAL CORRESPONDENCE (Ed 2026-12-01, lib/team/correspondence_authority)
// ----------------------------------------------------------------------------
// Mail from OUTSIDE Bedrock delivered to a teammate's own mailbox, once her own drafter answered it:
//   1. switch      TEAM_ROUTINE_CORRESPONDENCE=off -> skipped (the draft stays pending, as before)
//   2. authority   an active delegated_authorities row (persona, routine_correspondence, migration 631);
//                  none -> skipped (pending draft, exactly the old behavior)
//   3. role        the message's classification is in the teammate's role (ROLES); else HELD
//   4. sender      automatic messages and system senders get no reply; a degraded or generic draft is HELD
//   5. loop guard  at most LOOP_CAP automatic replies per conversation per day; else HELD
//   6. screen      the deterministic restricted-content screen of the DRAFT and its ATTACHMENTS
//                  (screenCorrespondence, external): commitments, disclosures, bank files, attachments,
//                  credentials, legal notices, executing instructions -> HELD with the reasons
//   7. send check  the same model check as internal mail, told the reply leaves Bedrock; one revision
//                  for wording only, re-screened; any doubt -> HELD
//   8. send        the Issue #29 receipt machinery from her own mailbox, same thread, reply-all to the
//                  thread's own recipients (never adds anyone), verified in Sent Items; one audit_events
//                  row (teammate, authority id, screen result, provenance); a follow-up is opened
//                  (lib/team/awaiting_reply) so an unanswered message is chased, then raised.
// HELD = a Draft Queue row with the reasons (a person approves) + one open item (lib/team/held_replies).
// ============================================================================
const SYSTEM_SENDER = /^(no-?reply|do-?not-?reply|notification|notifications|postmaster|mailer-daemon|bounce)[^@]*@/i;

// A held reply goes through the ONE approval door (lib/team/held_replies.queueForApproval): a threaded Draft Queue
// row with the reasons, an owned item with a due time and escalation; idempotent per message.
async function stageHeldExternal(supabase, { inbound, persona, body, reasons, deps = {} }) {
  // A portal conversation is answered in the portal, never by a Draft Queue email: the held reply waits on the hub row
  // for a person (lib/comms/portal_responder), under the same Amanda item.
  if (inbound && inbound.mailbox === 'portal' && typeof deps.portalHold === 'function') { await deps.portalHold({ inbound, persona, body, reasons }); return null; }
  const HR = deps.heldReplies || require('../team/held_replies');
  const r = await HR.queueForApproval(supabase, { email: inbound, draft: { body, persona }, persona, kind: 'held', reasons, createdBy: `${persona} (AI teammate, routine correspondence gate)` });
  if (r && r.error) console.warn('[routine_correspondence] held reply not queued:', r.error);
  return (r && r.draft_queue_id) || null;
}

async function handleExternal({ supabase, inbound, draft, env = process.env, deps = {}, claimSuffix = null, followUp = null }) {
  const gs = deps.graphSend || require('../email/graph_send');
  const CA = deps.correspondence || require('../team/correspondence_authority');
  const out = (action, reasons, extra = {}) => ({ action, reasons, ...extra });
  const mark = deps.dryRun ? async () => {} : async (patch) => {
    try { const { data } = await supabase.from('email_messages').select('extracted').eq('id', inbound.id).single();
      await supabase.from('email_messages').update({ extracted: { ...((data && data.extracted) || {}), routine_correspondence: { at: new Date().toISOString(), ...patch } }, ...(patch.action === 'no_reply_needed' ? { triage_status: 'handled', reviewed_by: `${patch.persona || 'teammate'} (no reply needed)`, reviewed_at: new Date().toISOString() } : {}) }).eq('id', inbound.id); }
    catch (e) { console.warn('[routine_correspondence] note failed:', e.message); }
  };
  // INFORMATION ONLY (Ed 2026-12-02: "copied for information only ... monitor and retain ... not respond without my
  // direction"): a thread the owner marked information-only, or a message on which the teammate is only copied, is kept
  // and noted, never replied to and never queued as a reply. Checked first: it holds whether the switch is on or off.
  if (!followUp && inbound && inbound.direction === 'inbound' && typeof CA.informationOnly === 'function') {
    const p0 = String((draft && draft.persona) || 'amanda').toLowerCase();
    const mb0 = p0 === 'amanda' ? gs.AMANDA_MAILBOX : gs.personaMailbox(p0);
    if (CA.ROLES[p0] && norm(inbound.mailbox) === norm(mb0)) {
      const io = await CA.informationOnly(supabase, { persona: p0, mailbox: mb0, inbound });
      if (io && io.route === 'person') {
        // Copied, but asked by name: a person decides (Draft Queue with the reason). Never an automatic send.
        if (deps.dryRun) return out('review', [io.why], { information_only: io, would_stage: true });
        const dq = draft && String(draft.body || '').trim() ? await stageHeldExternal(supabase, { inbound, persona: p0, body: draft.body, reasons: [`${io.why}: copied on the message but asked by name; a person decides whether and how to reply`], deps }) : null;
        await mark({ action: 'review', persona: p0, reasons: [io.why], information_only: io, draft_queue_id: dq });
        return out('review', [io.why], { information_only: io, draft_queue_id: dq });
      }
      if (io) {
        await mark({ action: 'no_reply_needed', persona: p0, reasons: [io.why], information_only: io });
        if (!deps.dryRun) {
          // Nothing already staged for this message can go out either.
          await CA.supersedeThreadDrafts(supabase, { inboundIds: [inbound.id], conversationId: io.objective_id ? inbound.conversation_id : null, reason: `${io.why}: kept, no reply (owner instruction)` });
          if (io.objective_id) {
            // Absolute on a marked thread: kept and logged; a message that seems to need attention is raised to Amanda's
            // oversight for the owner, never answered.
            const first = String((require('../team/roster').get(p0) || {}).name || p0).split(' ')[0];
            let latest = inbound.body_full || inbound.body_preview || '';
            try { latest = require('../team/thread_context').newText(latest, 4000) || latest; } catch (_) {}
            const attention = CA.addressedByName(`${inbound.subject || ''}. ${latest}`, first) || /\?/.test(latest);
            const line = `${inbound.sender_name || inbound.sender_email} <${inbound.sender_email}>, ${inbound.received_at || ''}, "${inbound.subject || ''}". Message ${inbound.id}.`;
            const { error: ee } = await supabase.from('objective_events').insert({ objective_id: io.objective_id, actor: p0, kind: attention ? 'escalated' : 'message_in',
              summary: String(attention ? `Kept (information only). May need the owner's attention (Amanda brings it to Ed; no reply was sent): ${line}` : `Kept (information only): ${line}`).slice(0, 2000) });
            if (ee) console.warn('[routine_correspondence] information-only note failed:', ee.message);
            if (attention) await supabase.from('objectives').update({ status: 'waiting_human', priority: 'high', next_action: `Amanda brings the latest message on this information-only thread to Ed; no reply without his direction.`, last_activity_at: new Date().toISOString() }).eq('id', io.objective_id);
          }
        }
        return out('no_reply_needed', [io.why], { information_only: io });
      }
    }
  }
  if (!CA.enabled(env)) return out('skipped', ['routine_correspondence_off']);
  if (!draft || !String(draft.body || '').trim()) return out('skipped', ['no_draft']);
  const persona = String(draft.persona || 'amanda').toLowerCase();
  if (!CA.ROLES[persona]) return out('skipped', [`${persona}_keeps_its_own_send_rules`]);
  const ownMailbox = persona === 'amanda' ? gs.AMANDA_MAILBOX : gs.personaMailbox(persona);
  // THE HOMEOWNER PORTAL (Ed 2026-12-04): a signed-in homeowner's portal message is answered under the same authority,
  // role, screen and send check as mail to the teammate's own mailbox; only the delivery differs (deps.portalSend posts
  // the reply into the portal conversation and emails the homeowner from her mailbox, lib/comms/portal_responder).
  const viaPortal = inbound.mailbox === 'portal' && typeof deps.portalSend === 'function';
  if ((!viaPortal && norm(inbound.mailbox) !== norm(ownMailbox)) || inbound.direction !== 'inbound') return out('skipped', [`not_mail_to_${persona}`]);
  if (inbound.classification === 'internal' || INTERNAL.test(norm(inbound.sender_email))) return out('skipped', ['internal_mail_uses_the_internal_gate']);
  const authority = deps.authority !== undefined ? deps.authority : await CA.loadAuthority(supabase, persona);
  if (!authority) return out('skipped', ['routine_correspondence_not_granted']);   // the reply stays a pending draft, exactly as before

  const hold = async (reasons, check = null) => {
    if (deps.dryRun) return out('review', reasons, { would_stage: true });
    const dq = await stageHeldExternal(supabase, { inbound, persona, body: draft.body, reasons, deps });
    await mark({ action: 'review', persona, reasons, draft_queue_id: dq, authority_id: authority.id });
    return out('review', reasons, { draft_queue_id: dq });
  };
  const sender = norm(inbound.sender_email);
  if (!sender || SYSTEM_SENDER.test(sender)) { await mark({ action: 'no_reply_needed', persona, reasons: ['system_sender'] }); return out('no_reply_needed', ['system_sender']); }
  if (AUTO_SUBJECT.test(String(inbound.subject || '').trim())) { await mark({ action: 'no_reply_needed', persona, reasons: ['automatic_message'] }); return out('no_reply_needed', ['automatic_message']); }
  const role = CA.inRole(persona, { classification: inbound.classification, subject: inbound.subject, body: inbound.body_preview, draft: draft.body });
  if (!role.ok) return hold([role.why]);
  if (draft.generic_drafter) return hold(['generic_drafter']);
  if (draft.hold) return hold(['held: ' + String(draft.hold).slice(0, 120)]);
  if (viaPortal && inbound.conversation_id && !followUp) {
    const { count, error } = await supabase.from('email_messages').select('id', { count: 'exact', head: true }).eq('mailbox', 'portal').eq('conversation_id', inbound.conversation_id).eq('direction', 'outbound').gte('received_at', new Date(Date.now() - 86400e3).toISOString());
    if (error || (count || 0) >= LOOP_CAP) return hold(['loop_guard']);
  } else if (inbound.conversation_id && !followUp) {
    const { count, error } = await supabase.from('outbound_email_drafts').select('id', { count: 'exact', head: true }).eq('draft_kind', 'amanda_auto_reply').eq('conversation_id', inbound.conversation_id).gte('created_at', new Date(Date.now() - 86400e3).toISOString());
    if (error || (count || 0) >= LOOP_CAP) return hold(['loop_guard']);
  }
  // The complete thread, as the internal gate reads it.
  const raw = inbound.body_full || inbound.body_preview || '';
  let thread = raw;
  try {
    const TC = require('../team/thread_context');
    const th = deps.thread || await TC.loadThread(supabase, inbound, { persona });
    thread = TC.renderThread(th, { email: inbound });
    if (!((th.current && th.current.quoted) || []).length && raw.length > TC.newText(raw, 40000).length + 40) thread = `${thread}\n\nTHE MESSAGE AS RECEIVED:\n${raw.slice(0, 12000)}`;
  } catch (e) { console.warn('[routine_correspondence] thread not rendered, using the message body:', e.message); }
  const attachments = draft.attachments || [];
  const screened = CA.screen({ body: draft.body, attachments, external: true });
  if (screened.length) return hold(screened.map((t) => 'restricted:' + t));
  const unverifiedX = require('../team/completion_claims').unverifiedClaims(draft.body, draft.evidence || '');   // Ed 2026-12-02: completion needs evidence
  if (unverifiedX.length) return hold(unverifiedX);

  const roster = require('../team/roster').get(persona) || {};
  const name = (roster.name || 'Amanda').split(' ')[0];
  const roleText = roster.signature_title ? `the AI ${String(roster.signature_title).toLowerCase()}` : 'an AI community manager';
  const D = require('../team/dates');
  const dateIssues = (text) => D.ageClaimIssues(text, { sources: [thread, draft.evidence || ''], when: [inbound.received_at] });
  const check = deps.sendCheck || sendCheck;
  const evidence = draft.evidence || null;
  const args = { inbound, thread, held: draft.careful ? String(draft.review_hint || 'part of this needs a person') : null, evidence, name, role: roleText, workReport: !!draft.work_report, audience: 'external', followUp };
  let chk = await check({ ...args, draft: draft.body });
  const di0 = dateIssues(draft.body);
  if (di0.length) chk = { ...chk, ok: false, supported: false, issues: [...(chk.issues || []), ...di0] };
  if (!chk.needs_reply && !followUp) { await mark({ action: 'no_reply_needed', persona, reasons: chk.issues }); return out('no_reply_needed', chk.issues); }
  let body = draft.body; let revised = false;
  if (!followUp && !chk.ok && chk.no_commitments !== false && (chk.supported === false || chk.courteous === false || chk.responsive === false || chk.focused === false)) {
    const rewrite = await (deps.reviseDraft || reviseDraft)({ inbound, thread, draft: draft.body, issues: chk.issues, evidence, name, audience: 'external' });
    if (rewrite && !screenCorrespondence(rewrite, { external: true, attachments }).length) {
      let again = await check({ ...args, draft: rewrite });
      const di1 = dateIssues(rewrite);
      if (di1.length) again = { ...again, ok: false, supported: false, issues: [...(again.issues || []), ...di1] };
      if (again.ok && again.needs_reply) { body = rewrite; revised = true; chk = again; }
      else chk = { ...again, issues: [...(chk.issues || []), ...(again.issues || []).map((i) => 'after revision: ' + i)] };
    }
  }
  if (!chk.ok) return hold(chk.issues && chk.issues.length ? chk.issues : ['send_check_failed'], chk);

  // Reply-all to the thread's own recipients when there are others besides the sender (Graph replyAll: From + To + Cc,
  // never the mailbox itself). Nobody is added.
  const R = require('../email/recipients');
  const others = viaPortal ? [] : R.participants(inbound).map((p) => p.address).filter((a) => a && a !== norm(ownMailbox) && a !== sender && a !== 'amanda@bedrocktx.com');
  const replyAll = others.length > 0;
  const AR = require('./auto_reply');
  const auto = viaPortal ? { execute: deps.portalSend, receiptFor: async () => null } : deps.autoReply || (replyAll
    ? AR.createAutoReply({ supabase, mailbox: ownMailbox, persona, replyAll: true, buildEmail: (t, c) => require('../email/persona_signature').buildPersonaEmail(persona, t, c, '') })
    : AR.getAutoReplyFor(persona));
  const provenance = require('../provenance').ofSend({ initiatedBy: deps.initiatedBy });
  const decision = { class: 'EXECUTE', reasons: [], policy_version: 'routine_correspondence.v1', persona, audience: 'external', kind: followUp ? 'follow_up' : 'reply',
    standing_authority: CA.authorityRef(authority), role: role.why, screen: 'routine', check: chk, revised, reply_all: replyAll, provenance };
  if (deps.dryRun) return out('would_send', [], { persona, mailbox: ownMailbox, reply_all: replyAll, others, body, check: chk, revised, authority_id: authority.id, provenance });
  const result = await auto.execute({ inbound: { ...inbound }, draft: { ...draft, body }, decision, contract: null, communityName: null, ...(claimSuffix ? { claimSuffix: String(claimSuffix).slice(0, 200) } : {}) });
  const action = result && result.skipped ? (result.skipped === 'already_claimed' ? 'skipped' : 'review') : 'sent';
  if (action === 'review') return hold([`send_failed: ${result.skipped}${result.error ? ' ' + String(result.error).slice(0, 120) : ''}`], chk);
  if (action === 'sent') {
    let receiptId = result && result.receipt_id;
    if (!receiptId) { try { const r = await auto.receiptFor(inbound.internet_message_id + (claimSuffix ? `#${claimSuffix}` : '')); receiptId = r && r.id; } catch (_) {} }
    try {
      const { error: de } = await supabase.from('outbound_email_drafts').update({ status: 'discarded', disposition_reason: `superseded: ${persona} replied under standing authority (routine correspondence)`, updated_at: new Date().toISOString() }).eq('source_email_ref', inbound.id).eq('status', 'draft');
      if (de) console.warn('[routine_correspondence] staged draft not retired:', de.message);
    } catch (e) { console.warn('[routine_correspondence] staged draft not retired:', e.message); }
    await CA.recordSendAudit(supabase, { persona, authority, receiptId, inbound, screenResult: [], check: chk, provenance, to: [sender, ...(replyAll ? others : [])], kind: followUp ? 'follow_up' : 'reply' });
    try { await (deps.heldReplies || require('../team/held_replies')).closeHeld(supabase, { email: inbound, persona, summary: 'the reply went out under routine-correspondence standing authority' }); } catch (_) {}
    if (!viaPortal) try { await (deps.awaitingReply || require('../team/awaiting_reply')).open(supabase, { persona, inbound, receiptId, body, followUp }); } catch (e) { console.warn('[routine_correspondence] follow-up not opened:', e.message); }
    await mark({ action: 'sent', persona, authority_id: authority.id, receipt_id: receiptId || null, provenance, status: result && result.status });
    return out('sent', [], { result, receipt_id: receiptId || null, authority_id: authority.id, provenance });
  }
  return out(action, result && result.skipped ? [result.skipped] : [], { result });
}

/**
 * PENDING OUTSIDE MAIL (the scheduler's business-day oversight job; no new timer): a message from outside
 * Bedrock that a teammate drafted while her authority was not active (before migration 631, after a restart,
 * or when ingest's own attempt did not run) goes through handleExternal once. Only the NEWEST inbound message
 * of its conversation, received within ADOPT_HOURS, still needs_review with a pending teammate draft, never
 * gated before, and with nothing in the teammate's Sent Items for that conversation since it arrived (a reply
 * sent outside the pipeline counts). -> { checked, sent, held, skipped, errors }
 */
const ADOPT_HOURS = 72;
async function adoptPendingExternal(supabase, { now = new Date(), deps = {} } = {}) {
  const CA = deps.correspondence || require('../team/correspondence_authority');
  const gs = deps.graphSend || require('../email/graph_send');
  const res = { checked: 0, sent: 0, held: 0, skipped: 0, errors: [] };
  if (!CA.enabled()) return { ...res, off: true };
  for (const persona of Object.keys(CA.ROLES)) {
    const authority = await CA.loadAuthority(supabase, persona);
    if (!authority) continue;
    const mailbox = persona === 'amanda' ? gs.AMANDA_MAILBOX : gs.personaMailbox(persona);
    const { data, error } = await supabase.from('email_messages').select('*').eq('mailbox', mailbox).eq('direction', 'inbound').eq('triage_status', 'needs_review')
      .neq('classification', 'internal').gte('received_at', new Date(now.getTime() - ADOPT_HOURS * 3600e3).toISOString()).order('received_at', { ascending: false }).limit(50);
    if (error) { res.errors.push(`${persona}: ${error.message}`); continue; }
    const seen = new Set();
    for (const m of data || []) {
      const conv = m.conversation_id || m.id;
      if (seen.has(conv)) continue;   // only the newest message of a conversation
      seen.add(conv);
      const ex = m.extracted || {};
      const d = ex.draft;
      if (!d || d.status !== 'pending' || String(d.persona || '').toLowerCase() !== persona || d.generic_drafter || ex.routine_correspondence || ex.external_reply) continue;
      res.checked++;
      try {
        // Anything already sent in this conversation since the message arrived (pipeline or not) means it was answered.
        const answered = await (deps.sentSince || sentInConversationSince)(mailbox, m.conversation_id, m.received_at);
        if (answered !== false) { res.skipped++; continue; }   // true = answered; null = could not tell -> leave it
        const r = await handleExternal({ supabase, inbound: m, draft: { ...d, persona }, deps });
        if (r.action === 'sent') res.sent++; else if (r.action === 'review') res.held++; else res.skipped++;
      } catch (e) { res.errors.push(`${m.id}: ${e.message}`); }
    }
  }
  return res;
}

/** Has the mailbox sent anything in this conversation since `sinceIso`? true / false / null (could not tell). */
async function sentInConversationSince(mailbox, conversationId, sinceIso) {
  if (!conversationId) return null;
  try {
    const gs = require('../email/graph_send');
    const { mailboxUrl } = require('../email/mailbox_guard');
    const token = await gs.getToken();
    const url = `${mailboxUrl(mailbox, 'lib/amanda/internal_replies.js')}/mailFolders/sentitems/messages?$top=5&$select=id,sentDateTime&$filter=${encodeURIComponent(`conversationId eq '${String(conversationId).replace(/'/g, "''")}' and sentDateTime ge ${new Date(sinceIso).toISOString()}`)}`;
    const r = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
    if (!r.ok) return null;
    const j = await r.json();
    return (j.value || []).length > 0;
  } catch (_) { return null; }
}

/**
 * Adopt a reply already STAGED in the Draft Queue (outbound_email_drafts status 'draft') for an internal
 * message: run it through this gate as its teammate and, when every condition holds, send it in-thread
 * once (the receipt claim is per inbound message, so it can never go twice) and retire the staged row.
 */
async function adoptStagedDraft(supabase, draftId, { dryRun = false, deps = {} } = {}) {
  const { data: d, error } = await supabase.from('outbound_email_drafts').select('id, persona, status, body_text, inbound_email_id, conversation_id, to_email, cc, related_id').eq('id', draftId).maybeSingle();
  if (error || !d) return { action: 'skipped', reasons: [error ? error.message : 'draft_not_found'] };
  if (d.status !== 'draft') return { action: 'skipped', reasons: [`draft is ${d.status}`] };
  const inboundId = d.inbound_email_id || d.related_id;
  const { data: m, error: me } = await supabase.from('email_messages').select('*').eq('id', inboundId).maybeSingle();
  if (me || !m) return { action: 'skipped', reasons: [me ? me.message : 'inbound_not_found'] };
  const cc = Array.isArray(d.cc) ? d.cc.map(norm) : String(d.cc || '').split(/[;,]/).map(norm).filter(Boolean);
  // What the records show, for the send check: the teammate re-reads them now (answer engine, dry run: nothing written).
  let evidence = deps.evidence || null;
  if (!evidence) { try { const a = await require('../team/inbox_answer').answerInbound({ supabase, persona: d.persona, email: m, deps: { dryRun: true } }); evidence = a && a.evidence ? a.evidence : null; } catch (e) { console.warn('[internal_replies] evidence for the staged draft not read:', e.message); } }
  return handleInternal({ supabase, inbound: m, draft: { body: d.body_text, persona: d.persona, careful: false, cc, adopted_draft_id: d.id, work_report: true, evidence }, deps: { ...deps, dryRun } });
}

module.exports = { revisionLosesFacts, addressedTeammate, AUTO_SUBJECT, adoptStagedDraft, NEVER_SENDS, handleInternal, handleExternal, stageHeldExternal, screenCorrespondence, adoptPendingExternal, sentInConversationSince, ADOPT_HOURS, classifySender, restrictedTopics, parseCheck, checkPrompt, sendCheck, reviseDraft, enabled, LOOP_CAP };
