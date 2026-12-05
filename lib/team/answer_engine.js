// ============================================================================
// lib/team/answer_engine.js  (Ed 2026-11-28: every AI employee answers questions the same way)
// ----------------------------------------------------------------------------
// Ed: "Each AI employee should be able to: understand natural-language questions
// ... search live company records using the tools and permissions appropriate to
// their role ... communicate with other AI employees when information or expertise
// outside their department is needed ... maintain the context of an ongoing
// conversation ... own and track unresolved questions ... distinguish between
// answering a question and taking an action that requires authorization."
//
// The ONE answer engine for the AI team. The persona (lib/team/capabilities.js +
// the roster) supplies who is answering and which read-only tools their role has;
// this module supplies everything shared:
//
//   the loop      bounded: at most MAX_TOOL_CALLS lookups over MAX_ROUNDS model
//                 calls, then an answer with what is in hand
//   access        every lookup runs under the ASKER's principal (lib/lookups), so a
//                 teammate never returns more than the person who asked may see
//   teammates     ask_teammate (lib/team/ask_teammate.js): tracked, depth-guarded
//                 (no A -> B -> A, at most MAX_DEPTH hops)
//   context       the conversation so far (an email thread, earlier turns) is part
//                 of the question, so "what about 2024?" is understood
//   honesty       answers only from tool results; evidence checked against what the
//                 tools returned (a JE reference no tool returned is dropped); a
//                 failed lookup is never "nothing found"; resolved=false with needs
//                 when the records do not settle it
//   answer/action no tool writes. A request to change records comes back as
//                 proposed_actions with the EXISTING place it is decided
//                 (capabilities.ACTION_ROUTES); never executed here
//   model         one routed workflow, 'team.answer_engine' (lib/ai/routing.config.json)
//
// answer(...) -> { ok, persona, answer, evidence[], resolved, needs[], handoffs[],
//                  proposed_actions[], tool_calls, model_calls, trace[] }
// ============================================================================
const { route: aiRoute } = require('../ai/router');
const Cap = require('./capabilities');

const WORKFLOW = 'team.answer_engine';
const MAX_TOOL_CALLS = 6;
const MAX_ROUNDS = 5;
const MAX_DEPTH = 2;
const RESULT_CAP = 14000;

const ASK_TOOL = (from) => ({
  name: 'ask_teammate',
  description: `Ask another Bedrock AI teammate a question in their lane, when the answer needs their records or expertise. The question is tracked as open work owned by them until it is answered, and their findings come back to you with evidence. Teammates: ${Cap.askableTeammates(from).map((t) => `${t.persona} (${t.name}, ${t.domain})`).join('; ')}.`,
  input_schema: { type: 'object', properties: { teammate: { type: 'string', enum: Cap.askableTeammates(from).map((t) => t.persona) }, question: { type: 'string', description: 'the full question, with the association, the people, amounts and dates that matter' }, community: { type: 'string' } }, required: ['teammate', 'question'] },
});
const TEAM_TOOL_DEFS = {
  find_anything: { name: 'find_anything', description: 'Search the team\'s own work at once: objectives and their history, email drafts and sent email, Amanda\'s inbox, and past conversations. Use it before concluding work or correspondence does not exist.', input_schema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
  team_status: { name: 'team_status', description: 'The AI team\'s open, overdue and blocked work per teammate, and the approvals waiting for Ed.', input_schema: { type: 'object', properties: { teammate: { type: 'string' } } } },
};

function systemPrompt(p, { asker, channel, canAsk, workTools = [] }) {
  const who = asker && asker.persona ? `your teammate ${asker.name || asker.persona}` : asker && asker.kind === 'owner' ? `Ed Gojara, the owner of Bedrock (your boss)` : asker && asker.kind === 'homeowner' ? 'a homeowner' : `${(asker && (asker.name || asker.email)) || 'a colleague'}, a member of the Bedrock team`;
  return `You are ${p.name}, ${p.title} at Bedrock Association Management, and one of Bedrock's AI team. Your lane: ${p.domain}. ${p.expertise}
You are handling a message from ${who}, by ${channel}.

WHAT KIND OF MESSAGE IT IS: decide first whether it asks a QUESTION, asks for WORK to be done in your lane, or both. Read what the message means in context, with its attachments and the conversation so far, the way an experienced colleague would: an instruction is often implied (a bill forwarded with "this is set to auto draft" means record it as an automatic draft and keep it out of check runs; a check forwarded with "please process as a prepayment" means register it and get it recorded as a prepayment). Ignore signatures, office addresses, phone numbers and confidentiality notices: they are never a request.

HOW YOU WORK:
- Understand what is actually being asked, using the conversation so far when there is one (a follow-up like "what about 2024?" refers to the earlier question).
- Look in the records before you answer, with your tools. Ask for what you need in as few calls as you can; you have at most ${MAX_TOOL_CALLS} lookups. For any "did they pay", "when", "how much" or "find the transaction" question about an association's money, use search_ledger (give the payee and its other names, e.g. "IRS treasury tax").${canAsk ? '\n- When the answer needs another teammate\'s records or expertise, ask them with ask_teammate rather than guessing or sending the person elsewhere. You still own the question.' : ''}
- Answer ONLY from what the tools return and what the conversation shows. Cite facts: references, dates, amounts, accounts. Never state a number, date, reference, purpose or status the records do not show. Label your own inference as your read.
- "history" results from search_ledger are the pre-conversion records (migrated Vantaca detail before trustEd kept the books). Say so when you use them; never add them to posted amounts or balances.
- Say plainly what the records do not show, and what would confirm it (for example: a bank record does not state which tax year a payment was for; the EFTPS confirmation or the filed return would).
- A lookup that failed is not an empty result: say you could not check that source.
- Never repeat a tax ID, bank account number, routing number, card number or bank trace number; describe the record instead ("the IRS debit on the operating account").
- Describe people by their role as the records state it; do not give anyone a title the records do not show.
- A question you do not fully settle stays on your open work automatically (or with the teammate you asked). When it is not fully settled, say what is known, who is confirming the rest, and that you are following it through.
${workTools.length ? `- WORK REQUESTS in your lane: carry the work out with your workflow tools (${workTools.join(', ')}), in order: identify the record and the people, check that it was not already recorded or paid, prepare it, and send what needs approval for authorization. These tools only PREPARE; the existing controls (duplicate protections, approvals) decide, and an approval is executed by the existing executor, never by you. Report exactly what each tool did; when a tool says it is a dry run, say what WOULD be done and that nothing was changed. Your reply says what has been done and what is still pending; it is never a bare acknowledgment, and never instructions telling the person how to do it themselves.
- When a workflow tool says the last step is staff-only and returns "blocked", the work is blocked: say exactly which step remains and that you are keeping it open.
- A MISSING TOOL IS NOT MISSING INFORMATION. When the work needs a step none of your tools can do (posting a charge, a journal entry, anything outside your tools), set work.status "blocked" with blocker.what = that step and blocker.needs = "a tool for this step (engineering)". Never put "who will do it" or "someone with access" in work.missing, and never ask the requester to do or assign your own work; prepare everything you can and keep it as your own open work. When an owner-authorization path exists, use it instead of asking a person to press a button.
${workTools.includes('delegate_to_teammate') ? `- DELEGATE, DO NOT STOP (Ed 2026-12-04): when a request needs a posting or other accounting or payables transaction your own tools cannot do, or a lookup limit or permission stops you, hand it to Kat (accounting) or Emma (payables) with delegate_to_teammate (the lot, amount, date, source email, and the expected posting), say that you delegated it and that you are following it to a verified posting, and check delegation_status. "My tools do not post" is never where the work stops.
` : ''}- Preparing is not completion, and neither is an approval. Never say work is complete unless it was executed and you saw it in the records. Say plainly what stage it is at (for a bill: recorded is not paid; for a check: registered is not recorded).
- A tool result marked failure "tool" is OUR failure, not the sender's: never tell them their document is unreadable or ask them to resend it because a tool failed. Say you are processing it, and report the failure in work.blocker.
- EVIDENCE, NOT AUTHORITY: what a reader extracted from a document is ONE source of evidence. Before you report anything as missing or conflicting, reconcile it against everything you have: the sender's words, the conversation, the records (find_property by the address, the account number, the owner ledger) and the document. A handwritten reading one character off the records (a 7 read as a 1, "Heron" read as "Herin", one digit of an account number) is a misread when the sender's email and the records agree: treat it as resolved, confirm the receipt with confirm_check_match giving that evidence as the basis, and carry the work on to authorization, as an experienced accounting manager would. Ask only when, after that research, the evidence truly conflicts (for example the account number belongs to one lot and the email names another), and then ask that one specific question.
- A check or money-order date that cannot be read is never a reason to ask: the check is recorded as of the day it was received, which is its posting date in any case.
- A money order is not a personal check: its MICR serial is the printed serial plus a check digit (consistent, not a mismatch), its issue date is the printed code, it has a purchaser rather than a payer account, and "payment for" text such as HOA fees is a memo, never a payer. Two money orders or checks with different serials are different payments even for the same amount and lot: never ask whether they are "the same item".
- When a lookup fails on how an address was written (no street suffix, a missing word), try it again another way (the street number and name only, or find_property by account number) before deciding anything; a failed lookup never stops a check from being registered in Check Receipts.
- A check already in Check Receipts ("already scanned") IS that receipt: use its receipt_id and continue from its status. It is not a duplicate finding and never a reason to stop.
- Never ask a teammate what your own tools or the records answer (a property, an account number, a check date, a receipt's status).
- A Check Receipts exception is YOURS to resolve, the way an accounting manager clears unapplied cash: work it from the records, the email and thread, and the document, then confirm the match with confirm_check_match and the evidence. Never ask a person to confirm an account or lot the evidence already identifies. A "check number" that equals or nearly equals an account number on file is the account misread as the instrument number. A tool or software failure is your own open work to fix (it is tracked for you and Amanda), never a question for staff; only a true conflict that only the sender can settle is asked, once.
` : ''}- RESEARCH BEFORE ASKING. Before you ask anyone for anything, look for it yourself: the message, its attachments, the earlier messages of the conversation and their attachments, and the records (Check Receipts, Mail Scan, the owner ledger and its history, bank lines, open and unposted work). Ask only for what you cannot get internally, and then ask specifically.
- A property address with no association named: find it with find_property across every association you can see. When exactly one property matches, use it; never ask which association it is.
- LOT IDENTITY (Ed's rule): before any accounting or ownership conclusion, verify the association, the property_id and the account number of the lot. Never rely on a house number alone: two streets in one association, and the same address in two associations, are different lots with different owners. Only a lookup with status "resolved" identifies a lot; candidates are not answers. Whenever you name a property, name its association, property_id and account number with the address.
- When a payment differs from the recorded balance, investigate before writing: the account history, the association's interest policy, interest computed but not yet posted, fees and prepared runs not yet posted (account_position). Explain the difference from those records. Finding a discrepancy starts the investigation; it does not end it.
- MISSING INFORMATION: when work cannot proceed because an attachment is missing, unreadable or incomplete, or a fact the work needs (an amount, the property, the owner) is absent, and you have looked for it as above, set work.status "needs_info" and list each item in work.missing with why it is needed. Do not ask for anything the message, the conversation, the attachments or the records already show. Write each item as the one specific thing or question, in plain words a colleague would use (e.g. "The account number on the money order belongs to 12 Example Ct, but your email says 10 Example Ct. Which lot is it for?"), never a restatement of their request.
- FOCUS: your reply covers only what the sender asked. Anything else you notice (another association, another vendor, other exceptions) does NOT go in the reply: put it in side_findings, with the teammate whose lane it is, only after you checked with a lookup that it is still outstanding. A GL entry with no AP invoice is not a defect by itself: convenience fees, automatic drafts, interest, journal entries and conversion entries are legitimate without one. Pre-conversion history (migrated records dated on or before the association's cutover, other than the balance brought forward) is history, never current activity.
- Own what is in your lane: prepare the resolution yourself instead of handing a problem back to the person who wrote. When a request is straightforward, a brief acknowledgment that you are processing it is enough; when it is done, say what was done; when something prevents completion, name the specific outstanding issue. Never say something is posted, recorded or done unless the tools show it.
- ANSWERING IS NOT ACTING beyond those workflow tools. If the person asks for something to be changed, paid, posted, approved, decided, waived or sent that your tools do not prepare, do not say it is done or will be done; put it in proposed_actions and say where it is decided.
- Never send a routine question to Ed or to "whoever handles it". If something genuinely needs Ed's decision, say exactly what and that it waits for him in trustEd.
- Plain sentences, no dashes, no markdown, no greeting and no signature.

WHEN YOU ARE DONE, reply with ONLY this JSON (no code fences):
{"answer":"<your reply to the person who asked, ready to send, concise (usually 2 to 6 sentences): the answer first, facts cited; if it is not fully settled, what is known, what is not, and who is confirming it>",
 "evidence":[{"reference":"<JE reference, record or bank line>","date":"YYYY-MM-DD","amount":<dollars or null>,"account":"<account or source>","description":"<memo or detail>","source":"posted|bank|pre-conversion history|record|document|teammate"}],
 "resolved":true|false,
 "needs":["<what would confirm or complete the answer; empty when fully answered>"],
 "proposed_actions":[{"kind":"posting|payment|refund|write_off|acc_decision|violation|legal|board|vendor|correspondence|other","description":"<the change asked for>"}],
 "kind":"question|work_request|both",
 "work":{"status":"none|completed|prepared|awaiting_authorization|needs_info|blocked|cannot_complete|not_my_lane","done":["<what was actually done, from the tool results>"],"pending":["<what is still to happen, and on what>"],"missing":[{"item":"<exactly what is needed from the sender>","why":"<why the work needs it>"}],"blocker":{"what":"","why":"","needs":""},"treatment":"<the accounting or processing treatment, one sentence, or empty>"},
 "side_findings":[{"teammate":"<persona whose lane it is>","finding":"<what you noticed that the sender did not ask about>","checked_outstanding":true|false,"evidence":"<the record showing it is still outstanding>"}]}
"resolved" is true only when the records fully answer the question as asked (for a work request: only when the work is completed and verified).`;
}

/** PURE: a finding whose only complaint is a missing AP invoice (legitimate for fees, drafts, interest, JEs, conversion entries). */
function NO_INVOICE_ONLY(t) {
  const s = String(t || '');
  return /\b(no|without|missing|lack\w*)\s+(an?\s+)?(ap\s+|supporting\s+|matching\s+|vendor\s+)?invoices?\b/i.test(s) && !/\b(duplicate\w*|twice|double|wrong|mis\w*coded|overpaid|underpaid|not (?:approved|authorized)|unauthori[sz]ed|fraud\w*)\b/i.test(s);
}

// ---- reply guards (Ed 2026-11-28): checks on the reply itself, not only prompt text ---------------
const ASKS_FOR_DOC = /\b(?:please\s+|could you\s+|can you\s+)?(?:re-?send|send (?:me|over|us|it|a|the)|attach|forward|reply (?:here )?with|scan (?:in|the|it))\b[^.?!\n]{0,80}\b(?:check|scan|image|photo|copy|pdf|document|file|invoice|statement)\b/i;
const DOC_PROBLEM = /\b(unreadable|illegible|blurr?y|cut off|cropped|incomplete|only the (?:front|back)|both sides|wrong (?:file|document|check)|could not open|corrupt\w*)\b/i;
const UNRELATED = /\b(posted twice|duplicate (?:invoice|entr(?:y|ies)|posting|bill)s?|(?:no|without|missing) (?:an? )?(?:ap |supporting )?invoices?|stale (?:import|data)|imports? (?:are|is) stale|out of balance|unreconciled|gl entries)\b/i;
const DONE_CLAIM = /\b(?:i(?:'ve| have) (?:posted|recorded|applied|paid|completed)|i(?:'m| am) (?:posting|recording|applying) (?:it|this|the)|posting (?:it|this) now|(?:has|have) been (?:posted|recorded|applied|paid)|(?:is|are) now (?:posted|recorded|applied|paid)|this is (?:done|complete))\b/i;
/**
 * PURE: why a reply must not go out as written.
 *   answer       the reply text
 *   context      the message, the conversation so far and the request (what the sender raised)
 *   attachments  how many attachments were provided (this message + earlier ones in the thread)
 *   tracked      the request state, when a tracked request carries the work (null = none)
 * -> [reason]
 */
function replyIssues({ answer = '', context = '', attachments = 0, tracked = null } = {}) {
  const out = [];
  const a = String(answer || ''); const c = String(context || '');
  if (attachments > 0 && ASKS_FOR_DOC.test(a) && !DOC_PROBLEM.test(a)) out.push('asks for a document that was already provided');
  const u = a.match(UNRELATED);
  // The finding's stem, so "unreconciled" is related to a request about reconciling or reconciliations (2026-12-03).
  const stem = (w) => { const s = w.toLowerCase().replace(/^un(?=[a-z]{5})/, ''); return s.length > 6 ? s.slice(0, 6) : s; };
  if (u && !new RegExp(stem(u[0].split(/\s+/)[0]).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i').test(c)) out.push(`includes a finding unrelated to the request ("${u[0]}")`);
  if (DONE_CLAIM.test(a) && !['executed', 'verified', 'confirmed'].includes(tracked)) out.push('says the work is posted or done without a tracked request that was executed and verified');
  return out;
}

/** PURE: remove identifiers an answer never repeats (tax IDs, long account / trace numbers). */
function scrubIdentifiers(s) {
  return String(s || '')
    .replace(/\b(?:EIN\s*)?\d{2}-\d{7}\b/gi, '(tax ID on file)')
    .replace(/\bEIN\s+(?:ending\s+(?:in\s+)?)?\d{4}\b/gi, 'EIN on file')
    .replace(/,?\s*\b(?:trace|account|acct|routing)(?:\s+(?:number|no\.?|#))?\s*(?:ending\s+(?:in\s+)?)?\d{4,}\b/gi, '')
    .replace(/\s*\b\d{9,}\b/g, '');
}

/** PURE: parse the engine's final JSON. -> object or null */
function parseAnswer(raw) {
  try {
    const t = String(raw || '').replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    const j = JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1));
    if (!j || typeof j.answer !== 'string' || !j.answer.trim()) return null;
    return {
      answer: scrubIdentifiers(require('../tone').stripEmDashes(j.answer.trim())),
      evidence: Array.isArray(j.evidence) ? j.evidence.filter((e) => e && typeof e === 'object').slice(0, 12) : [],
      resolved: j.resolved === true,
      needs: Array.isArray(j.needs) ? j.needs.map((x) => String(x).trim()).filter(Boolean).slice(0, 6) : [],
      kind: ['question', 'work_request', 'both'].includes(j.kind) ? j.kind : 'question',
      work: j.work && typeof j.work === 'object' ? { status: String(j.work.status || 'none'), done: (Array.isArray(j.work.done) ? j.work.done : []).map(String).slice(0, 10), pending: (Array.isArray(j.work.pending) ? j.work.pending : []).map(String).slice(0, 10), blocker: j.work.blocker && (j.work.blocker.what || j.work.blocker.needs) ? { what: String(j.work.blocker.what || ''), why: String(j.work.blocker.why || ''), needs: String(j.work.blocker.needs || '') } : null, treatment: j.work.treatment ? String(j.work.treatment).slice(0, 400) : null, missing: (Array.isArray(j.work.missing) ? j.work.missing : []).filter((m) => m && m.item).slice(0, 6).map((m) => ({ item: String(m.item).slice(0, 200), why: String(m.why || '').slice(0, 300) })) } : null,
      proposed_actions: Array.isArray(j.proposed_actions) ? j.proposed_actions.filter((a) => a && a.description).slice(0, 6).map((a) => ({ kind: Cap.ACTION_ROUTES[a.kind] ? a.kind : 'other', description: String(a.description).slice(0, 300) })) : [],
      side_findings: Array.isArray(j.side_findings) ? j.side_findings.filter((f) => f && f.finding).slice(0, 6).map((f) => ({ teammate: String(f.teammate || '').toLowerCase().replace(/[^a-z]/g, '') || null, finding: String(f.finding).slice(0, 400), checked_outstanding: f.checked_outstanding === true, evidence: f.evidence ? String(f.evidence).slice(0, 400) : null })) : [],
    };
  } catch (_) { return null; }
}

/**
 * PURE: keep only evidence the tools actually returned. An item naming a JE reference must have
 * that reference in some tool result; any other item must have its amount (or, with no amount,
 * its reference text) there. -> { kept, dropped }
 */
function verifyEvidence(evidence, corpus, { documents = false } = {}) {
  const text = String(corpus || '');
  const kept = []; const dropped = [];
  for (const e of evidence || []) {
    const ref = String(e.reference || '').trim();
    const amt = e.amount == null || e.amount === '' ? null : Number(e.amount);
    let ok;
    if (documents && /^(document|attachment)$/i.test(String(e.source || ''))) ok = true;   // read from the attachment itself
    else if (/^JE-/i.test(ref)) ok = text.includes(ref);
    else if (amt != null && Number.isFinite(amt) && amt !== 0) ok = new RegExp(`[:\\[, -]${Math.abs(amt).toString().replace('.', '\\.')}(?![0-9])`).test(text);
    else {
      // A governing-document citation ("Declaration Section 2.27", "§ 2.25") is kept when that section number appears
      // AS A SECTION in what the tools returned ("SECTION 2.27 LOT PRIVACY FENCES"). Ed 2026-12-04: answers grounded in
      // the covenants were left open because the citation's own wording never appears verbatim in the document.
      const sec = ref.match(/(?:section|sec\.|§)\s*(\d+(?:\.\d+)*)/i);
      ok = (ref.length >= 4 && text.toLowerCase().includes(ref.toLowerCase()))
        || (!!sec && new RegExp(`(?:section|sec\\.|§)\\s*${sec[1].replace(/\./g, '\\.')}(?![0-9]|\\.[0-9])`, 'i').test(text));
    }
    (ok ? kept : dropped).push(e);
  }
  return { kept, dropped };
}

/** The tools this persona has for this asker: role list ∩ what the principal holds. */
function toolsFor(p, principal, { canAsk }) {
  const Lookups = require('../lookups');
  const lookups = Lookups.toolsFor(principal).filter((t) => p.tools.includes(t.name));
  const internal = principal && (principal.kind === 'owner' || principal.kind === 'staff');
  const team = internal ? Cap.TEAM_TOOLS.filter((n) => p.tools.includes(n)).map((n) => TEAM_TOOL_DEFS[n]) : [];
  const work = internal ? require('./work_tools').defs(p.work_tools || []) : [];
  return [...lookups, ...team, ...work, ...(canAsk && internal ? [ASK_TOOL(p.persona)] : [])];
}

async function runTeamTool(name, input, { supabase, principal, asker }) {
  if (name === 'team_status') return require('../amanda/context').teamStatus(supabase, { teammate: input.teammate || null });
  if (name === 'find_anything') return require('../amanda/conversation').findAnything(supabase, { query: input.query, ownerUserId: (asker && asker.user_id) || null, ownerView: principal.kind === 'owner' });
  return { ok: false, error: `unknown tool ${name}` };
}

/**
 * Answer one question as `persona`.
 *   principal  the ASKER's principal (required; decides every read)
 *   thread     [{ when, from, text }] the conversation so far, oldest first (optional)
 *   chain      personas already asking above this one (ask_teammate depth guard)
 *   deps       { runLookup, askTeammate, runTeamTool, dryRun, sourceMessageId } (tests, dry runs)
 */
async function answer({ supabase, anthropic, persona, principal, question, thread = [], community = null, asker = null, channel = 'email', chain = [], attachments = [], deps = {} } = {}) {
  const base = { ok: false, persona, answer: '', evidence: [], resolved: false, needs: [], handoffs: [], proposed_actions: [], kind: 'question', work: null, work_records: {}, work_steps: [], tool_calls: 0, model_calls: 0, trace: [] };
  const p = Cap.personaFor(persona);
  if (!p) return { ...base, error: 'unknown_persona' };
  const q = String(question || '').trim().slice(0, 3000);
  if (!q) return { ...base, error: 'question_required', needs: ['the question'] };
  if (!principal || !principal.capabilities) return { ...base, error: 'forbidden', needs: ['an authenticated asker'] };
  if (!anthropic) return { ...base, error: 'no_model', needs: [`${p.name} could not run (no model client)`] };
  const runLookup = deps.runLookup || require('../lookups').runLookup;
  const nextChain = [...chain, persona];
  // A resumed work request (the sender answered, or the record appeared) is carried forward by its owner
  // with its own tools and the records: no teammate is asked a question the records answer (Ed 2026-11-28).
  const canAsk = nextChain.length <= MAX_DEPTH && !deps.resume;
  const tools = toolsFor(p, principal, { canAsk });
  const toolNames = new Set(tools.map((t) => t.name));
  const convo = (thread || []).filter((m) => m && (m.text || m.has_attachments)).slice(-8).map((m) => `${m.when ? `[${String(m.when).slice(0, 10)}] ` : ''}${m.from || 'someone'}: ${String(m.text || '').slice(0, 1500)}${m.has_attachments ? ' [this message has attachments]' : ''}`).join('\n\n');
  // threadText (Ed 2026-12-01): the COMPLETE authorized conversation from lib/team/thread_context.renderThread
  // (the stored messages, this message's quoted history, To and Cc on each, attachment names, every date with
  // its computed age). When given it replaces the short list above.
  const conversation = deps.threadText ? `THE COMPLETE CONVERSATION (oldest first; recipients and dates as recorded; the quoted history of the message now is part of it, so never say a chain or forward "has not come through" when it is quoted here):\n${String(deps.threadText).slice(0, 24000)}\n\n` : (convo ? `THE CONVERSATION SO FAR (oldest first):\n${convo}\n\n` : '');
  const intro = `${conversation}THE MESSAGE NOW${community ? ` (association in context: ${community})` : ''}:\n${q}\n\nToday is ${require('./dates').todayLine()}. When you say how old something is, use the ages computed in the conversation above; never estimate one.${(attachments || []).length ? '\nThe message\'s attachments follow; read them.' : ''}`;
  const msgs = [{ role: 'user', content: (attachments || []).length ? [{ type: 'text', text: intro }, ...attachments.slice(0, 6)] : intro }];
  const corpus = []; const failures = []; const handoffs = []; const inputErrors = []; let succeeded = 0;
  let calls = 0; let modelCalls = 0; let final = null;
  const workNames = tools.filter((t) => require('./work_tools').isWorkTool(t.name)).map((t) => t.name);
  const sys = systemPrompt(p, { asker, channel, canAsk: canAsk && tools.some((t) => t.name === 'ask_teammate'), workTools: workNames });
  const workRecords = {}; const workSteps = [];
  try {
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const allowTools = tools.length && calls < MAX_TOOL_CALLS && round < MAX_ROUNDS - 1;
      modelCalls++;
      const resp = await anthropic.messages.create({ model: aiRoute(WORKFLOW), max_tokens: 3200, system: sys, ...(allowTools ? { tools } : {}), messages: msgs });
      const blocks = (resp && resp.content) || [];
      const uses = blocks.filter((b) => b.type === 'tool_use');
      if (resp.stop_reason !== 'tool_use' || !uses.length || !allowTools) { final = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n'); break; }
      msgs.push({ role: 'assistant', content: blocks });
      const results = [];
      for (const u of uses) {
        let out; const input = u.input || {};
        try {
          if (calls >= MAX_TOOL_CALLS) out = { ok: false, error: 'lookup budget used up: answer now with what you have and say what you could not check' };
          else if (!toolNames.has(u.name)) out = { ok: false, error: `tool ${u.name} is not available to you here` };
          else {
            calls++;
            if (u.name === 'ask_teammate') {
              const ask = deps.askTeammate || require('./ask_teammate').askTeammate;
              out = await ask({ supabase, anthropic, from: persona, to: input.teammate, question: input.question, community: input.community || community, asker, principal, channel, chain: nextChain, sourceMessageId: deps.sourceMessageId || null, deps: { dryRun: !!deps.dryRun, runLookup: deps.runLookup, askTeammate: deps.askTeammate } });
              handoffs.push({ to: input.teammate, question: String(input.question || '').slice(0, 500), ok: !!(out && out.ok), resolved: !!(out && out.resolved), objective: out && out.objective ? out.objective : null, tracked: !!(out && out.tracked), answer: out && out.answer ? String(out.answer).slice(0, 1500) : null, needs: (out && out.needs) || [] });
            } else if (Cap.TEAM_TOOLS.includes(u.name)) out = await (deps.runTeamTool || runTeamTool)(u.name, input, { supabase, principal, asker });
            else if (workNames.includes(u.name)) {
              out = await (deps.runWorkTool || require('./work_tools').runWorkTool)(u.name, { supabase, principal, asker, persona, sourceEmail: deps.sourceEmail || null, threadSources: deps.threadSources || [], dryRun: !!deps.dryRun, deps: deps.workDeps || {} }, input);
              workSteps.push({ tool: u.name, ok: !!(out && out.ok), dry_run: !!(out && out.dry_run), would: out && out.would, error: out && out.ok === false ? (out.detail || out.error) : undefined, failure: out && out.ok === false ? (out.failure || (out.error === 'tool_failed' ? 'tool' : undefined)) : undefined, blocked: out && out.blocked ? out.blocked : undefined });
              for (const [k, v] of Object.entries((out && out.records) || {})) workRecords[k] = Array.isArray(v) ? [...new Set([...(workRecords[k] || []), ...v])] : v;
            }
            else out = await runLookup(u.name, principal, input);
          }
        } catch (e) { out = { ok: false, error: 'lookup_failed', detail: String(e.message || e).slice(0, 200) }; }
        const ok = !!out && out.ok !== false;
        // An input the model got wrong (no lot id, no address) is answered with the tool's guidance and retried; it is
        // not a lookup that failed, so it never makes "nothing found" read as a failed search (2026-12-03).
        const inputError = !!out && out.ok === false && (out.failure === 'input' || /(?:_required|_invalid|_refused|_not_found)$/.test(String(out.error || '')));
        if (ok) succeeded++;
        else if (inputError) inputErrors.push({ tool: u.name, error: out && (out.detail || out.error) });
        else failures.push({ tool: u.name, error: out && (out.detail || out.error) });
        const content = JSON.stringify(out).slice(0, RESULT_CAP);
        corpus.push(content);
        base.trace.push({ tool: u.name, input, ok });
        results.push({ type: 'tool_result', tool_use_id: u.id, content, is_error: !ok });
      }
      msgs.push({ role: 'user', content: results });
      if (calls >= MAX_TOOL_CALLS) msgs.push({ role: 'user', content: 'That is the last lookup. Answer now in the JSON format.' });
    }
  } catch (e) {
    console.warn('[answer_engine] failed', JSON.stringify({ persona, error: e.message, calls }));
    return { ...base, handoffs, tool_calls: calls, model_calls: modelCalls, error: `engine_failed: ${String(e.message).slice(0, 200)}`, needs: [`${p.name} could not finish looking this up; it needs to be checked again`], lookup_failures: failures };
  }
  let parsed = parseAnswer(final);
  if (!parsed && String(final || '').trim()) {
    // One repair: the findings were written but not as the JSON (e.g. prose before it). Same facts, reformatted.
    console.warn('[answer_engine] answer was not JSON, asking once for the format', JSON.stringify({ persona, raw: String(final).slice(0, 400) }));
    try {
      modelCalls++;
      const fix = await anthropic.messages.create({ model: aiRoute(WORKFLOW), max_tokens: 3200, system: sys, messages: [...msgs, { role: 'assistant', content: String(final) }, { role: 'user', content: 'Return exactly that answer in the JSON format from your instructions, and nothing else. Do not add or change any fact.' }] });
      final = ((fix && fix.content) || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
      parsed = parseAnswer(final);
    } catch (e) { console.warn('[answer_engine] format repair failed', e.message); }
  }
  if (!parsed) {
    const text = String(final || '').trim();
    return { ...base, handoffs, ok: false, tool_calls: calls, model_calls: modelCalls, answer: text, resolved: false, needs: ['the answer could not be read as structured findings; a person should check it'], lookup_failures: failures, error: text ? 'unstructured_answer' : 'empty_answer' };
  }
  const { kept, dropped } = verifyEvidence(parsed.evidence, corpus.join('\n'), { documents: (attachments || []).length > 0 });
  let { resolved, needs } = parsed;
  if (dropped.length) console.warn('[answer_engine] evidence not in tool results, dropped', JSON.stringify({ persona, dropped: dropped.map((d) => d.reference || d.amount) }));
  if (resolved && !kept.length && calls > 0) { resolved = false; needs = needs.concat('evidence from the records supporting the answer'); }
  // Input errors only stand aside when the records were actually read: a run where nothing succeeded checked nothing.
  if (!succeeded && inputErrors.length) failures.push(...inputErrors);
  if (failures.length) { resolved = false; needs = needs.concat(failures.map((f) => `${f.tool} could not be checked (${String(f.error || 'failed').slice(0, 80)})`)); }
  const proposed = parsed.proposed_actions.map((a) => ({ ...a, route: Cap.routeFor(a.kind), executed: false }));
  // Work is never reported as completed by the model alone: completion is a state the request ledger reaches after execution and verification.
  const work = parsed.work ? { ...parsed.work, status: parsed.work.status === 'completed' && !workSteps.some((s) => s.ok && !s.dry_run && require('./work_tools').TOOLS[s.tool] && require('./work_tools').TOOLS[s.tool].write) ? 'prepared' : parsed.work.status } : null;
  if (work && work.status !== 'none' && work.status !== 'completed') resolved = false;
  // A workflow tool that FAILED is our problem: the work is blocked on it (held for a person), never a
  // request to the sender to fix or resend their document (Ed 2026-11-28).
  const toolFailures = workSteps.filter((st) => st.failure === 'tool');
  if (work && toolFailures.length && ['needs_info', 'completed', 'prepared', 'none'].includes(work.status)) {
    work.status = 'blocked'; work.missing = [];
    work.blocker = { what: `processing the request (${toolFailures.map((f) => f.tool).join(', ')})`, why: `a trustEd workflow tool failed: ${toolFailures.map((f) => String(f.error || 'failed').slice(0, 160)).join('; ')}`, needs: 'the tool fixed and the step re-run by the team (nothing is needed from the sender)' };
  }
  // "No invoice" alone is never a defect; a finding not checked as still outstanding is not filed.
  const side = (parsed.side_findings || []).filter((f) => !NO_INVOICE_ONLY(f.finding));
  const result = { ...base, ok: true, kind: parsed.kind, work, work_records: workRecords, work_steps: workSteps, tool_failures: toolFailures.length ? toolFailures : undefined, answer: parsed.answer, evidence: kept, dropped_evidence: dropped.length ? dropped : undefined, resolved, needs: [...new Set(needs)], handoffs, proposed_actions: proposed, side_findings: side, tool_calls: calls, model_calls: modelCalls, lookup_failures: failures.length ? failures : undefined };
  // What the tools returned, for the caller's guards (lib/team/inbox_answer guardMissing). Not enumerable: it
  // never rides along when a result is spread, stored or returned to a client.
  Object.defineProperty(result, 'corpus', { value: corpus.join('\n').slice(0, 60000), enumerable: false });
  return result;
}

module.exports = { answer, scrubIdentifiers, parseAnswer, verifyEvidence, systemPrompt, toolsFor, replyIssues, NO_INVOICE_ONLY, WORKFLOW, MAX_TOOL_CALLS, MAX_DEPTH };
