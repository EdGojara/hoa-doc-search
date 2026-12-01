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

// Teammates whose replies never go out through this gate: the homeowner front office (Claire and the
// language faces keep their homeowner send rules) and Tessa (she drafts for Ed).
const NEVER_SENDS = ['claire', 'isabella', 'mei', 'priya', 'tessa', 'general'];

const AUTO_SUBJECT = /^(automatic reply|auto(matic)?[- ]?reply|out of (the )?office|undeliverable|delivery (status )?notification)\b/i;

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

function checkPrompt({ inbound, thread, draft, held = null, evidence = null, name = 'Amanda', role = 'an AI community manager', workReport = false }) {
  return `You check one email reply before it is sent automatically by ${name}, ${role} at Bedrock Association Management, to a Bedrock colleague. Be strict: when unsure, do not send.

TODAY: ${require('../team/dates').todayLine()}. Any statement in the draft about how old something is (an email, a request, a balance) must agree with the dates and computed ages shown below; if it does not, "supported" is false.

THE MESSAGE ${name.toUpperCase()} RECEIVED (with any quoted thread below it):
From: ${inbound.sender_name || ''} <${inbound.sender_email || ''}>
Subject: ${inbound.subject || ''}
${String(thread || '').slice(0, 20000)}
${evidence ? `
RECORDS ${name.toUpperCase()} LOOKED UP IN TRUSTED for this reply (read from the books and records by her tools and checked against what they returned; a fact shown here is supported):
${String(evidence).slice(0, 6000)}
` : ''}
${name.toUpperCase()}'S DRAFT REPLY:
${String(draft || '').slice(0, 6000)}
${held ? `
${name} flagged that part of this needs a person (${held}). The reply must leave that part to a person (say so, or ask), never decide it; if it decides it, "no_commitments" is false.
` : ''}
${workReport ? `This reply reports work ${name} did because of the message (an instruction can be implied, e.g. a forwarded bill marked "set to auto draft"): telling the sender what was done and what is still pending IS needed, so needs_reply is true.
` : ''}Answer ONLY with JSON:
{"needs_reply": true|false,      // false for a thank-you, FYI, sign-off, automatic reply, or anything that asks nothing and needs no answer
 "supported": true|false,        // false if the draft states as done, received, deposited, sent, approved or true ANYTHING that the message, thread and records above do not show
 "no_commitments": true|false,   // false ONLY if the draft itself approves, authorizes or executes (or promises to) a payment, posting, refund, write-off, contract, waiver, legal position or personnel decision. Discussing, explaining, coordinating, or routing a DECISION to the person who owns it is fine; handing the teammate's own execution work to the colleague is not "routing" (see focused).
 "courteous": true|false,        // false if the tone is curt, scolding or condescending to a colleague
 "responsive": true|false,       // false if the reply does not address what THIS latest message actually asks or says (answering an earlier question instead counts as false)
 "focused": true|false,          // false if the draft brings in findings, exceptions or problems the message did not ask about (other vendors, other associations, other accounting exceptions), or asks the sender for something the message, thread or records above already show, or asks the colleague to do, post, execute or assign work that is the teammate's own job (\"who will post this?\", \"can you enter the charge?\") because the teammate lacks a tool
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
async function reviseDraft({ inbound, thread, draft, issues, evidence = null, name = 'Amanda' }, { client } = {}) {
  const c = client || (process.env.ANTHROPIC_API_KEY ? new (require('../ai/anthropic'))({ apiKey: process.env.ANTHROPIC_API_KEY }) : null);
  if (!c) return null;
  try {
    const r = await c.messages.create({ model: aiRoute('team.amanda_staff_assist'), max_tokens: 900, messages: [{ role: 'user', content: `Rewrite ${name}'s reply to a Bedrock colleague. ${name} is a warm, capable senior community manager. Fix exactly these problems: ${issues.join('; ')}.

Rules: answer what the LATEST message asks or says, first; state nothing as done, received, deposited or true unless the message, thread or records below show it; keep every fact the records show; when something is unknown, ask for it plainly. Be courteous and brief. No em-dashes. Plain text, no signature, start with "Hi ${String(inbound.sender_name || '').trim().split(/\s+/)[0] || 'there'},".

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
    return t ? require('../tone').stripEmDashes(t).replace(new RegExp(`\\n+\\s*(?:(?:thanks|thank you|best|regards)[,!.]?\\s*\\n+\\s*)?${own}\\s*$`, 'i'), '').trim() : null;
  } catch (_) { return null; }
}

async function sendCheck({ inbound, thread, draft, held = null, evidence = null, name = 'Amanda', role = 'an AI community manager', workReport = false }, { client } = {}) {
  const c = client || (process.env.ANTHROPIC_API_KEY ? new (require('../ai/anthropic'))({ apiKey: process.env.ANTHROPIC_API_KEY }) : null);
  if (!c) return { ok: false, needs_reply: true, issues: ['send check unavailable'] };
  try {
    const r = await c.messages.create({ model: aiRoute('team.amanda_internal_send_check'), max_tokens: 900, messages: [{ role: 'user', content: checkPrompt({ inbound, thread, draft, held, evidence, name, role, workReport }) }] });
    const parsed = parseCheck(r && r.content && r.content[0] && r.content[0].text);
    return parsed || { ok: false, needs_reply: true, issues: ['send check answer was not readable'] };
  } catch (e) { return { ok: false, needs_reply: true, issues: ['send check failed: ' + String(e.message).slice(0, 120)] }; }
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
  // A reply that hands the teammate's own work back to a colleague ("who will execute the posting?") is never sent
  // (Ed 2026-12-01, lib/team/capability_gaps).
  if (require('../team/capability_gaps').handsBack(draft.body)) { const why = ['hands_back_own_work: the reply asks the colleague to do or assign the teammate\'s own work']; await note({ action: 'review', reasons: why }); return out('review', why); }

  const check = deps.sendCheck || sendCheck;
  // A draft Amanda flagged as careful (she held part of it for a person) is not stopped by the flag
  // alone: the send check is told what she held and must find that the reply does not decide it.
  const held = draft.careful ? String(draft.review_hint || 'part of this needs a person') : null;
  const evidence = draft.evidence || null;   // what the answer engine read from the records (lib/team/inbox_answer)
  const workReport = !!(draft.work_report || (draft.answer_engine && draft.answer_engine.request));
  let chk = await check({ inbound, thread, draft: draft.body, held, evidence, name, role, workReport });
  const di0 = dateIssues(draft.body);
  if (di0.length) chk = { ...chk, ok: false, supported: false, issues: [...(chk.issues || []), ...di0] };
  if (!chk.needs_reply) { await note({ action: 'no_reply_needed', reasons: chk.issues }); return out('no_reply_needed', chk.issues); }
  let body = draft.body; let revised = false;
  // A wording problem (unsupported claim, tone) gets ONE revision and a fresh check; a commitment never does.
  // A staged draft being adopted goes as written or not at all (a person already saw that text).
  if (!draft.adopted_draft_id && !chk.ok && chk.no_commitments !== false && (chk.supported === false || chk.courteous === false || chk.responsive === false || chk.focused === false)) {
    const rewrite = await (deps.reviseDraft || reviseDraft)({ inbound, thread, draft: draft.body, issues: chk.issues, evidence, name });
    if (rewrite && !restrictedTopics(rewrite).length) {
      let again = await check({ inbound, thread, draft: rewrite, held, evidence, name, role, workReport });
      const di1 = dateIssues(rewrite);
      if (di1.length) again = { ...again, ok: false, supported: false, issues: [...(again.issues || []), ...di1] };
      if (again.ok && again.needs_reply) { body = rewrite; revised = true; chk = again; }
      else chk = { ...again, issues: [...chk.issues, ...again.issues.map((i) => 'after revision: ' + i)] };
    }
  }
  if (!chk.needs_reply) { await note({ action: 'no_reply_needed', reasons: chk.issues }); return out('no_reply_needed', chk.issues); }
  if (!chk.ok) { await note({ action: 'review', reasons: chk.issues.length ? chk.issues : ['send_check_failed'], check: chk }); return out('review', chk.issues.length ? chk.issues : ['send_check_failed']); }
  draft = { ...draft, body };

  // The existing receipt machinery: claimed once per inbound message, same-thread, verified.
  // Reply-all only when every other person on the message is internal (draft.cc, from lib/team/inbox_answer).
  const cc = (draft.cc || []).map(norm).filter(Boolean);
  const replyAll = cc.length > 0 && cc.every((a) => INTERNAL.test(a));
  const AR = require('./auto_reply');
  const auto = deps.autoReply || (persona === 'amanda' && !replyAll ? AR.getAutoReply()
    : AR.createAutoReply({ supabase, mailbox: ownMailbox, persona, replyAll, buildEmail: (t, c) => require('../email/persona_signature').buildPersonaEmail(persona, t, c, '') }));
  const decision = { class: 'EXECUTE', reasons: [], policy_version: 'internal_replies.v2', persona, standing_authority: 'Ed 2026-11-28 internal correspondence (every teammate, within role)', sender_kind: who.kind, check: chk, revised };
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

module.exports = { AUTO_SUBJECT, adoptStagedDraft, NEVER_SENDS, handleInternal, classifySender, restrictedTopics, parseCheck, checkPrompt, sendCheck, reviseDraft, enabled, LOOP_CAP };
