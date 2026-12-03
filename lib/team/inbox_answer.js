// ============================================================================
// lib/team/inbox_answer.js  (Ed 2026-11-28: every teammate's inbox answers questions)
// ----------------------------------------------------------------------------
// The ONE door from a teammate's mailbox into the shared answer engine. A
// natural-language QUESTION from an authorized Bedrock person (Ed, or an active
// staff account) to any teammate is answered as that teammate:
//
//   who asked   resolved in code from the sender: the owner -> owner principal; an
//               active staff account (user_profiles) -> staff principal. Anyone
//               else gets no answer from here (the teammate's existing flow runs).
//   context     the email thread (lib/team/thread_context) and the association the
//               message resolved to
//   answer      lib/team/answer_engine as the mailbox's persona, read-only
//   ownership   an answer that is not fully resolved stays an open objective owned
//               by the teammate (lib/team/ask_teammate.trackQuestion), unless a
//               teammate it asked already holds it
//   draft       the same draft shape every mailbox branch in graph_ingest uses
//               ({ draftable, subject, body, careful, review_hint, ... }); whether it
//               sends is the teammate's existing rule (Amanda: lib/amanda/internal_replies;
//               everyone else: a draft for review). `evidence` carries what the
//               records showed so a send check can verify the facts; `hold` keeps a
//               degraded answer for a person.
//
// Missing information (Ed 2026-11-28, every teammate): see answerInbound below and lib/team/work_requests.
//
// What stays OUT of this door, so no specialized flow is bypassed: attachments
// (document review reads them), "draft a reply for me" / "review my work" (the
// drafting paths), decisions and work requests (the request contract and the
// authorization paths), exact status questions (deterministic status).
// ============================================================================

const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const INTERNAL = /@bedrocktx\.com$/i;
// Work phrasing that is really an inquiry: answered, not queued.
const INQUIRY = /^(?:(?:can|could|would|will)\s+(?:you|we)\s+(?:please\s+)?|please\s+)?(?:find out|figure out|look into|look up|check (?:on|whether|if)|see (?:if|whether|what)|investigate|confirm (?:whether|if))\b/i;
const NOTHING = /\b(no record|nothing (?:in|on|shows)|(?:could|can)(?:n't| not) find|did(?:n't| not) find|there is no|there are no|no (?:payment|transaction|entry)s? (?:was|were|to))\b/i;

// A real drafting ask ("help me reply to the board"), not the word "draft" ("this is set to auto draft").
const DRAFTING_ASK = /\b(?:(?:draft|write|prepare)\s+(?:me\s+)?(?:a|an|the|my)?\s*(?:reply|response|email|letter|note|message|wording)|help (?:me )?(?:with a |to )?(?:respond|reply|response|word)|how (?:do|should) i (?:say|answer|reply|respond)|(?:respond|reply) to (?:him|her|them|the|this|[A-Z][a-z]+)|what (?:do|should) i say)\b/i;
const OPEN_ADVICE = /\b(?:not sure how to (?:handle|deal|respond)|what (?:do|should) (?:i|we) do|how (?:do|should) (?:i|we) (?:handle|deal with|approach)|any advice|your (?:advice|guidance|thoughts on how))\b/i;
// "Review my response / look over my draft before I send it": a review of their work, whatever the noun.
const REVIEW_ASK = /\b(?:review|look over|proofread|check over)\s+(?:my|this|the|our)\s+(?:response|reply|draft|letter|email|note|wording|message)\b|\bbefore i send\b/i;
function isDraftingAsk(ask, t) { return (ask === 'draft_a_reply' && DRAFTING_ASK.test(String(t || ''))) || REVIEW_ASK.test(String(t || '')); }

/** PURE: is this an inquiry phrased as a request ("can you check whether ...")? */
function isInquiry(text) { return INQUIRY.test(String(text || '').trim()); }

/**
 * PURE (given the email and its extracted text): a question for the answer engine?
 * Internal sender, no attachments, not a drafting / review ask, not a decision or work request.
 */
// An automatic message (out-of-office, auto-reply, bounce) is never a question or a request, even
// from an internal sender: the send gate already refuses to answer one (internal_replies AUTO_SUBJECT),
// and the engine must not open tracked work for it either (Ed 2026-11-28: an out-of-office opened a request).
function isAutomatic(email) { return require('../amanda/internal_replies').AUTO_SUBJECT.test(String((email && email.subject) || '').trim()); }

function isQuestion(email, text) {
  if (!email || !INTERNAL.test(String(email.sender_email || '').trim())) return false;
  if (/^(no-?reply|do-?not-?reply|notification)/i.test(String(email.sender_email || ''))) return false;
  if (isAutomatic(email)) return false;
  if (email.has_attachments) return false;
  const t = String(text || '').trim();
  if (t.length < 8) return false;
  const SA = require('../community/amanda_staff_assist');
  const ask = SA.classifyAsk({ subject: email.subject, body_full: t });
  // "Can you check whether ..." is an inquiry, not a review of their work.
  if (isDraftingAsk(ask, t) || (ask === 'review_my_work' && !isInquiry(t))) return false;
  // Open judgment ("not sure how to handle X, what should I do?") keeps Amanda's staff-assist path: it is
  // advice from the thread, not a lookup (tests/test_amanda_email_door NARROW).
  if (OPEN_ADVICE.test(t)) return false;
  const R = require('../amanda/request');
  const s = R.screenIntent(t);
  if (s.intent === 'decision') return false;
  if (s.intent === 'work' && !isInquiry(t)) return false;
  return true;
}

/**
 * PURE (given the email and text): mail the answer engine takes for `persona`: a question OR a work
 * request (the engine decides which, with the model; Ed 2026-11-28). Internal sender; not a drafting or
 * review ask; attachments only for a teammate whose workflows read them (work_tools).
 */
function isEngineMail(email, text, persona) {
  if (!email || !INTERNAL.test(String(email.sender_email || '').trim())) return false;
  if (/^(no-?reply|do-?not-?reply|notification)/i.test(String(email.sender_email || ''))) return false;
  if (isAutomatic(email)) return false;
  const p = require('./capabilities').personaFor(persona);
  if (!p) return false;
  if (email.has_attachments && !(p.work_tools || []).length) return false;
  const t = String(text || '').trim();
  if (t.length < 4) return false;
  const ask = require('../community/amanda_staff_assist').classifyAsk({ subject: email.subject, body_full: t });
  return !isDraftingAsk(ask, t) && (ask !== 'review_my_work' || isInquiry(t));
}

/** Who sent it, as a principal. -> { principal, asker } or { error } */
async function senderPrincipal(supabase, email) {
  const P = require('../lookups/principal');
  const addr = String(email.sender_email || '').trim().toLowerCase();
  if (!INTERNAL.test(addr)) return { error: 'not_internal' };
  const { OWNER_EMAIL } = require('../auth/owner_email');
  if (addr === String(OWNER_EMAIL || '').toLowerCase()) {
    const id = await require('../amanda/context').ownerUserId(supabase);
    if (!id) return { error: 'owner_unresolved' };
    return { principal: P.ownerPrincipal({ user: { id }, full_name: email.sender_name || null }), asker: { kind: 'owner', user_id: id, name: email.sender_name || 'Ed', email: addr } };
  }
  // Tessa hands accounting work to Kat (lib/team/tessa_kat_handoff, Ed 2026-12-02): her message is accepted ONLY when it
  // is the thread of an open hand-off request she opened. Kat works it with staff access (never the owner's), and her
  // confirmation goes back to Tessa in that thread.
  if (addr === String(require('../email/graph_send').TESSA_MAILBOX || '').toLowerCase()) {
    const h = await require('./tessa_kat_handoff').openHandoffFor(supabase, email);
    if (!h) return { error: 'teammate_without_handoff' };
    const id = await require('../amanda/context').ownerUserId(supabase);
    if (!id) return { error: 'owner_unresolved' };
    return { principal: P.staffPrincipal({ user_id: id, name: 'Tessa McCall (executive assistant)', verified: true }), asker: { kind: 'teammate', user_id: null, name: 'Tessa McCall', email: addr } };
  }
  const { data, error } = await supabase.from('user_profiles').select('id, email, role, is_active, full_name').ilike('email', addr).limit(1);
  if (error) return { error: `staff_lookup_failed: ${error.message}` };
  const u = (data || [])[0];
  if (!u || u.is_active === false || !['staff', 'admin', 'owner'].includes(String(u.role || '').toLowerCase())) return { error: 'not_active_staff' };
  // The sender is an active account on Bedrock's own Microsoft 365 tenant (internal classification).
  return { principal: P.staffPrincipal({ user_id: u.id, name: u.full_name || email.sender_name || null, verified: true }), asker: { kind: 'staff', user_id: u.id, name: u.full_name || email.sender_name || null, email: addr } };
}

/** PURE: the evidence the engine verified, as plain lines a send check can read. */
function evidenceText(result) {
  const lines = [];
  for (const e of result.evidence || []) lines.push(`- ${[e.source, e.reference, e.date, e.amount != null ? `$${e.amount}` : null, e.account, e.description].filter(Boolean).join(' | ')}`);
  for (const h of result.handoffs || []) if (h.answer) lines.push(`- asked ${h.to}: ${short(h.answer, 600)}`);
  return lines.join('\n');
}

/**
 * Answer an inbound question as `persona`. Returns a draft (see header), or null when this door
 * does not apply (not an authorized sender), so the caller's existing path runs.
 * deps: { anthropic, answer, dryRun, thread, resume, resumeTrigger, resumeRecord, findInRecords, findProperty } (tests and dry runs)
 *
 * WAITING ON THE SENDER (Ed 2026-11-28): a work request the engine cannot carry out for missing information
 * (work.status 'needs_info') is opened in waiting_on_sender and the draft is the specific ask
 * (work_requests.replyText 'waiting_on_sender'), after the records were checked here too (findInRecords,
 * guardMissing). A reply in the same conversation from the requester or a cc'd internal person RESUMES
 * the open request (deps.resume, else work_requests.waitingRequestFor): the engine re-runs on the request
 * with the new message and the thread's attachments; never a second request, never a second ask for an item.
 */
async function answerInbound({ supabase, persona, email, text = null, communityName = null, deps = {} }) {
  const who = await senderPrincipal(supabase, email);
  if (who.error) { console.log(`[inbox_answer] ${persona}: not answered here (${who.error})`); return null; }
  const SA = require('../community/amanda_staff_assist');
  const WR = require('./work_requests');
  const E = require('./answer_engine');
  const rawQuestion = text || SA.requestTextFrom(email);
  const Cap = require('./capabilities');
  const p = Cap.personaFor(persona);
  if (!p) return null;
  const resume = deps.resume !== undefined ? deps.resume : await WR.waitingRequestFor(supabase, email);
  const resumeReq = resume ? WR.requestOf(resume) : null;
  const question = resumeReq ? WR.resumePrompt(resumeReq, rawQuestion, { trigger: deps.resumeTrigger || 'reply', record: deps.resumeRecord || null }) : rawQuestion;
  const anthropic = deps.anthropic !== undefined ? deps.anthropic : (process.env.ANTHROPIC_API_KEY ? new (require('../ai/anthropic'))({ apiKey: process.env.ANTHROPIC_API_KEY }) : null);
  const TC = require('./thread_context');
  const thread = deps.thread || await TC.loadThread(supabase, email, { persona });
  // The complete authorized conversation, rendered once (recipients, quoted history, attachment names, dates).
  const threadText = TC.renderThread(thread, { email });
  let community = communityName || null;
  let communityId = email.community_id || (resume && resume.community_id) || null;
  if (!community && communityId) {
    try { const r = await require('../lookups').resolveCommunity(who.principal, communityId); community = r.community ? r.community.name : null; } catch (_) { community = null; }
  }
  // An address with no association named: resolved across every association the asker can see (never
  // "which community is it?" when the address is unique).
  let resolvedProperty = null;
  const ctxText = [email.subject, rawQuestion, ...((thread.messages || []).map((m) => m.text)), ...(((thread.current && thread.current.quoted) || []).map((m) => m.text)), resumeReq && resumeReq.summary].filter(Boolean).join('\n');
  if (!communityId) {
    const addrs = WR.addressesIn(`${email.subject || ''}\n${rawQuestion}\n${(resumeReq && resumeReq.summary) || ''}`);
    if (addrs.length === 1) {
      try {
        const f = await (deps.findProperty || ((a) => require('../lookups/account_position').findProperty(who.principal, { address: a }, { supabase })))(addrs[0]);
        if (f && f.ok && f.unique && f.matches && f.matches.length === 1) { resolvedProperty = f.matches[0]; communityId = resolvedProperty.community_id; community = community || resolvedProperty.community; }
      } catch (e) { console.warn('[inbox_answer] address lookup failed:', e.message); }
    }
  }
  const first = require('../email/salutation').firstKnownName([email.sender_name, who.asker.name]) || 'there';
  const subject = /^re:/i.test(String(email.subject || '').trim()) ? String(email.subject).trim() : `Re: ${String(email.subject || 'your question').trim()}`;
  // The attachments the engine reads: this message's, and the earlier messages' in the conversation (a
  // follow-up often carries none; the check is on the first message).
  const sources = (thread.attachment_sources || []).slice(0, 3);
  const attachCount = (email.has_attachments ? 1 : 0) + sources.length;
  const runEngine = async (extra = '') => {
    let attachments = deps.attachmentBlocks || [];
    if (!deps.attachmentBlocks && (p.work_tools || []).length) {
      const GA = require('../email/graph_attachments');
      for (const m of [email, ...sources].filter((x) => x && x.has_attachments && x.graph_id).slice(0, 3)) {
        try { attachments = attachments.concat((await GA.fetchAttachmentBlocks(m.mailbox, m.graph_id)).blocks || []); } catch (e) { console.warn('[inbox_answer] attachments not read:', e.message); }
      }
    }
    const lead = resolvedProperty ? `\nADDRESS RESOLVED IN TRUSTED: ${resolvedProperty.street_address} is in ${resolvedProperty.community} (community_id ${resolvedProperty.community_id || 'unknown'}, property_id ${resolvedProperty.property_id}, account ${resolvedProperty.account_number || 'not on file'}); the only match in the associations you can see.` : '';
    return (deps.answer || E.answer)({ supabase, anthropic, persona, principal: who.principal, question: `Subject: ${email.subject || ''}
${question}${lead}${extra}`, thread: thread.messages || [], community, asker: who.asker, channel: 'email', attachments, deps: { dryRun: !!deps.dryRun, resume: !!resume, threadText, sourceEmail: { ...email, community_id: communityId }, sourceMessageId: email.id || null, threadSources: sources, runLookup: deps.runLookup, askTeammate: deps.askTeammate, runWorkTool: deps.runWorkTool, workDeps: deps.workDeps } });
  };

  // EVIDENCE RECONCILIATION (Ed 2026-11-28): "Document extraction is one source of evidence, not the final
  // authority." A check this request touches is reconciled in Check Receipts against the request (what the
  // sender said, in this message and the thread) and the records BEFORE anything about it is asked: a reader
  // misread that the account number and the email correct is confirmed (confirmMatch, with the evidence) and
  // the work continues; only a true conflict becomes a question, and then the one specific question.
  const reconciled = [];
  const reconcileCtx = { stated_property_text: ctxText.slice(0, 4000), stated_community: community || null, sender: String(email.sender_email || '').toLowerCase() || null, source_message_id: email.id || null };
  const reconcileActor = `${p.name} (AI ${p.title || 'teammate'}), from ${String(email.sender_email || 'a staff request')} email${email.id ? ` ${email.id}` : ''}`;
  const doReconcile = async (ids, corrections = {}) => {
    if (deps.dryRun) return;
    const CR = require('../payments/check_receipts');
    for (const id of [...new Set((ids || []).filter(Boolean))].filter((x) => !reconciled.some((y) => y.id === x)).slice(0, 3)) {
      try { reconciled.push({ id, ...(await (deps.reconcileReceipt || CR.reconcileReceipt)(supabase, id, { context: reconcileCtx, corrections, actor: reconcileActor })) }); }
      catch (e) { console.warn('[inbox_answer] reconcile failed', JSON.stringify({ receipt_id: id, error: e.message })); }
    }
  };
  const reconciledText = () => reconciled.map((x) => `- receipt_id ${x.id}: ${x.status}${x.receipt && x.receipt.property_id && x.status === 'matched' ? ` to property_id ${x.receipt.property_id}` : ''}${x.receipt && x.receipt.check_date ? `, check date ${x.receipt.check_date}` : ''}${x.reason ? ` (${short(x.reason, 300)})` : ''}${x.reconciliation ? `. ${short(x.reconciliation.note, 300)}` : ''}`).join('\n');
  const RECONCILED_LEAD = '\nCHECK RECEIPTS, ALREADY RECONCILED WITH THE REQUEST AND THE RECORDS (use these receipts; do not scan the check again; a matched receipt goes on to authorization):\n';
  const mergeRecords = (a, b) => { const out = { ...(a || {}) }; for (const [k, v] of Object.entries(b || {})) out[k] = Array.isArray(v) ? [...new Set([...(out[k] || []), ...v])] : v; return out; };
  // RESUME: the sender's answer and the request's existing receipt come first; the engine continues from them.
  const resumeIds = (resumeReq && resumeReq.records && resumeReq.records.receipt_ids) || [];
  if (resumeIds.length) {
    const WRx = require('./work_requests');
    const said = deps.resumeTrigger === 'record' ? '' : String(rawQuestion || '');
    await doReconcile(resumeIds, { check_date: require('../payments/check_receipts').statedDate(said), property_text: WRx.addressesIn(said).length ? said : null });
  }
  let r;
  try { r = await runEngine(reconciled.length ? `${RECONCILED_LEAD}${reconciledText()}` : ''); } catch (e) { r = { ok: false, error: e.message, needs: [] }; }
  if (r && r.ok && resumeIds.length) r.work_records = mergeRecords({ receipt_ids: resumeIds }, r.work_records);

  // ASK ONLY FOR WHAT IS TRULY ABSENT: the records are checked here too, and an item the message, the
  // thread, the attachments or the records already hold is dropped. When the records hold it, the engine
  // runs once more with it in hand (research before asking).
  let hold = null; const holdWhy = []; let capabilityGap = null;
  const guardNeeds = async () => {
    let found = { receipts: [], scans: [] };
    try { found = await (deps.findInRecords || WR.findInRecords)(supabase, { communityId, text: ctxText, numbersText: (r.work.missing || []).map((m) => `${m.item} ${m.why || ''}`).join('\n') }); } catch (e) { found = { receipts: [], scans: [], error: e.message }; }
    if (found.error) console.warn('[inbox_answer] records check incomplete:', found.error);
    return { found, g: WR.guardMissing(r.work.missing, { text: ctxText, attachments: attachCount, corpus: r.corpus || '', found, resolvedProperty }) };
  };
  if (r.ok && r.work && r.work.status === 'needs_info') {
    // Reconcile the check(s) the work touched before asking anything about them.
    const touched = ((r.work_records && r.work_records.receipt_ids) || []).filter((id) => !reconciled.some((x) => x.id === id));
    if (touched.length) {
      const before = reconciled.length;
      await doReconcile(touched, {});
      if (reconciled.slice(before).some((x) => x.status === 'matched')) {
        try {
          const r2 = await runEngine(`${RECONCILED_LEAD}${reconciledText()}`);
          if (r2 && r2.ok) { r2.work_records = mergeRecords(r.work_records, r2.work_records); r = r2; }
        } catch (e) { console.warn('[inbox_answer] re-run after reconciliation failed:', e.message); }
      }
    }
  }
  if (r.ok && r.work && r.work.status === 'needs_info') {
    let { found, g } = await guardNeeds();
    if (g.dropped.some((d) => /Check Receipts|Mail Scan|Payables/.test(d.reason))) {
      try { const r2 = await runEngine(`\nALREADY IN TRUSTED (use these; do not ask the sender for them):\n${WR.foundText(found)}`); if (r2 && r2.ok) r = r2; } catch (e) { console.warn('[inbox_answer] re-run with the records failed:', e.message); }
      if (r.work && r.work.status === 'needs_info') ({ g } = await guardNeeds());
    }
    if (r.work && r.work.status === 'needs_info') {
      // A TRUE conflict found in Check Receipts is asked as its one specific question, in place of any
      // looser item about the lot, the address or the match.
      const conflict = reconciled.find((x) => x.status === 'conflict' && x.question);
      if (conflict) {
        const LOT = /\b(address|property|lot|account|match\w*|misread|owner|homeowner)\b/i;
        g = { ...g, kept: [{ item: conflict.question, why: '' }, ...g.kept.filter((m) => !LOT.test(`${m.item} ${m.why || ''}`))] };
      }
      r.work.missing = g.kept; r.work.missing_dropped = g.dropped.length ? g.dropped : undefined;
      // CAPABILITY GAP (Ed 2026-12-01): a missing tool or executor is never asked of the requester. The work stays
      // the teammate's (blocked on the gap), the gap goes to Ed's attention queue as an engineering item, and the
      // reply tells the requester the honest stage with nothing asked of them.
      const caps = g.dropped.filter((d) => d.capability);
      if (caps.length) capabilityGap = caps.map((d) => require('./capability_gaps').stepOf(d.item)).join('; ');
      if (!g.kept.length && caps.length) {
        r.work.status = 'blocked';
        r.work.blocker = { what: capabilityGap, why: `${p.name} has no tool for this step yet`, needs: `an engineering item on Ed's attention queue; ${p.name} keeps the work (nothing is asked of the requester)` };
      } else if (!g.kept.length) {
        r.work.status = 'blocked';
        r.work.blocker = { what: 'the information the request seemed to need', why: `everything asked for is already available (${g.dropped.map((d) => d.reason).join('; ')})`, needs: `${p.name} to finish it from the evidence, tracked as her own open work (nothing is asked of the sender)` };
        hold = 'the reply asked for information trustEd already has'; holdWhy.push(hold);
      }
    }
  }
  // A workflow tool that failed is held for a person: never "your document is unreadable".
  if (r.ok && (r.tool_failures || []).length) { hold = hold || 'a workflow tool failed; held for a person'; holdWhy.push(`tool failed: ${r.tool_failures.map((f) => f.tool).join(', ')}`); }

  // A WORK REQUEST is owned through completion: a tracked request on the objectives ledger
  // (lib/team/work_requests), its state from what the workflow tools actually did.
  let request = null; let askBody = null;
  const cc = await ccRecipients(email, deps);
  const toolBlock = (r.work_steps || []).map((s) => s.blocked).find(Boolean) || null;
  // "Completed" is a fact in the records, never the model's word: with records linked, verify them first
  // (a bill set to automatic draft is recorded, not paid).
  if (r.ok && r.work && r.work.status === 'completed' && Object.keys(r.work_records || {}).length) {
    let v = { ok: false };
    try { v = await WR.verify(supabase, { records: r.work_records }); } catch (_) { v = { ok: false }; }
    if (!v.ok) { r.work = { ...r.work, status: 'prepared' }; r.resolved = false; }
    else r.work = { ...r.work, verified: true };   // only a completion verified in the records closes the request
  }
  // "Awaiting authorization" only with a real authorization id (Ed 2026-12-01): without one the work is prepared,
  // or blocked on the capability gap.
  if (r.ok && r.work && r.work.status === 'awaiting_authorization' && !((r.work_records || {}).authorization_id)) {
    r.work = { ...r.work, status: capabilityGap ? 'blocked' : 'prepared' };
  }
  // A blocker the model wrote as "who should do it" because a tool is missing is a capability gap too.
  if (r.ok && r.work && r.work.status === 'blocked' && !capabilityGap && r.work.blocker && require('./capability_gaps').isCapabilityItem({ item: `${r.work.blocker.what || ''} ${r.work.blocker.needs || ''}`, why: r.work.blocker.why || '' })) {
    capabilityGap = r.work.blocker.what || 'a step with no tool';
    r.work.blocker = { what: capabilityGap, why: `${p.name} has no tool for this step yet`, needs: `an engineering item on Ed's attention queue; ${p.name} keeps the work (nothing is asked of the requester)` };
  }
  const isWork = r.ok && ['work_request', 'both'].includes(r.kind) && r.work && !['none', 'not_my_lane'].includes(r.work.status);
  // THE RESULT ATTACHES TO THE MATCHED REQUEST, WHATEVER THE LABEL (Ed 2026-12-03): mail that IS an open assignment
  // (a hand-off) never splits into a separate question; its findings are recorded on the request it belongs to.
  const matched = !resume && !deps.dryRun && r.ok && !isWork ? await WR.openRequestForEmail(supabase, email, persona) : null;
  const needsInfo = isWork && r.work.status === 'needs_info' && (r.work.missing || []).length > 0;
  if (resume && r.ok) {
    // RESUME: the same request moves forward; nothing new is opened.
    request = { state: resumeReq.state, objective_id: resume.id, resumed: true, cc, dry_run: !!deps.dryRun };
    if (needsInfo) {
      const fresh = WR.newItems(r.work.missing, resumeReq.asked);
      if (fresh.length) {
        if (!deps.dryRun) { const a = await WR.reAsk(supabase, resume, fresh, { messageId: email.id || null }); if (!a.ok) request.warning = a.error; }
        askBody = WR.replyText({ ...resumeReq, requester: { ...(resumeReq.requester || {}), name: email.sender_name || (resumeReq.requester && resumeReq.requester.name) } }, 'waiting_on_sender', { items: fresh });
        request.asked = fresh.map((i) => i.item);
      } else {
        hold = hold || 'already asked for these items; still waiting on the sender (no second ask)'; holdWhy.push(hold);
        if (!deps.dryRun) await WR.event(supabase, resume.id, persona, 'note', `${email.sender_name || email.sender_email} replied; still waiting on ${r.work.missing.map((i) => i.item).join('; ')} (already asked; not asked again).`, email.id);
      }
    } else if (isWork) {
      const plan = { prepared: ['prepared'], awaiting_authorization: ['awaiting_authorization'], completed: ['executed', 'verified', 'confirmed'], blocked: ['blocked'], cannot_complete: ['cannot_complete'] }[r.work.status === 'completed' && !r.work.verified ? 'prepared' : r.work.status] || ['prepared'];
      if (!deps.dryRun) {
        await WR.linkRecords(supabase, resume.id, r.work_records || {});
        const blocker = toolBlock || (r.work && r.work.blocker) || null;
        for (const s of plan) { const t = await WR.transition(supabase, resume.id, s, { blocker, detail: `resumed on ${deps.resumeTrigger === 'record' ? 'the record appearing' : `${email.sender_name || email.sender_email}'s reply`}${(r.work.done || []).length ? `: ${r.work.done.join('; ')}` : ''}` }); if (!t.ok && !/cannot go from/.test(t.error)) request.warning = t.error; }
      }
      request.state = plan[plan.length - 1];
    }
  } else if (matched) {
    request = { state: WR.requestOf(matched.objective).state, objective_id: matched.objective.id, attached: true, cc };
    await WR.linkRecords(supabase, matched.objective.id, r.work_records || {});
    await WR.event(supabase, matched.objective.id, persona, 'note', `Worked (the engine read it as a ${r.kind || 'question'}): ${short(r.answer, 1500)}`, email.id);
  } else if (isWork) {
    request = { state: needsInfo ? 'waiting_on_sender' : r.work.status, cc, dry_run: !!deps.dryRun };
    const summary = `${email.subject || ''}: ${String(rawQuestion).slice(0, 300)}`;
    if (needsInfo) askBody = WR.replyText({ requester: { name: email.sender_name || who.asker.name }, summary, topic: email.subject || null }, 'waiting_on_sender', { items: r.work.missing });
    if (!deps.dryRun) {
      const o = await WR.openRequest(supabase, { owner: persona, requester: { email: String(email.sender_email || '').toLowerCase(), name: email.sender_name || null, kind: who.asker.kind }, cc, thread: email, community: communityId ? { id: communityId } : null, summary, records: { ...(r.work_records || {}), treatment: (r.work && r.work.treatment) || undefined } });
      if (o.objective) {
        request.objective_id = o.objective.id;
        await WR.linkRecords(supabase, o.objective.id, r.work_records || {});
        const plan = needsInfo ? ['waiting_on_sender'] : ({ prepared: ['prepared'], awaiting_authorization: ['prepared', 'awaiting_authorization'], completed: ['prepared', 'executed', 'verified', 'confirmed'], blocked: ['blocked'], cannot_complete: ['cannot_complete'] }[r.work.status === 'completed' && !r.work.verified ? 'prepared' : r.work.status] || ['prepared']);
        const blocker = needsInfo ? { what: r.work.missing.map((i) => i.item).join('; '), why: r.work.missing.map((i) => i.why).filter(Boolean).join('; '), needs: `from ${email.sender_name || email.sender_email}` } : (toolBlock || (r.work && r.work.blocker) || null);
        const asked = needsInfo ? WR.askedBlock(r.work.missing, { messageId: email.id || null, watch: { community_id: communityId, property_id: resolvedProperty ? resolvedProperty.property_id : null } }) : null;
        for (const s of plan) { const t = await WR.transition(supabase, o.objective.id, s, { blocker, asked, detail: (r.work.done || []).join('; ') }); if (!t.ok && !/cannot go from/.test(t.error)) request.warning = t.error; }
      } else request.warning = o.error;
    }
    if (needsInfo) request.asked = r.work.missing.map((i) => i.item);
  }

  // The capability gap is filed (one engineering item per teammate and capability) and the requester gets the
  // honest stage, never a question (lib/team/capability_gaps).
  if (capabilityGap && r.ok && isWork) {
    const CG = require('./capability_gaps');
    const gap = deps.dryRun ? null : await (deps.recordGap || CG.recordGap)(supabase, { persona, capability: capabilityGap, request: email.subject || null, workObjectiveId: (request && request.objective_id) || null, sourceMessageId: email.id || null, communityId });
    if (r.work.status === 'blocked') askBody = CG.gapReply({ first, topic: email.subject ? `"${String(email.subject).replace(/^(?:\s*(?:re|fw|fwd)\s*:\s*)+/i, '')}"` : 'your request', prepared: r.work.done || [], remaining: capabilityGap });
    if (request) request.capability_gap = { capability: capabilityGap, objective_id: (gap && gap.objective_id) || null };
  }

  // CHECK RECEIPTS EXCEPTIONS ARE OWNED, NOT FORWARDED (Ed 2026-11-28): a receipt this work left in exception
  // (other than a true conflict, which is the sender's one question) and any Check Receipts software failure
  // become the teammate's own tracked objective (lib/team/receipt_exceptions), resolved by her and overseen
  // by Amanda; a matched receipt closes its objective. Ed is never notified for these.
  if (r.ok && !deps.dryRun && (p.work_tools || []).includes('prepare_check_receipt')) {
    const RX = deps.receiptExceptions || require('./receipt_exceptions');
    const ids = [...new Set([...(((r.work_records || {}).receipt_ids) || []), ...reconciled.map((x) => x.id)])].slice(0, 5);
    for (const id of ids) {
      try {
        const { data: rc } = await supabase.from('homeowner_check_receipts').select('id, community_id, status, check_number, amount_cents, exception_reason, extracted, duplicate_findings').eq('id', id).maybeSingle();
        if (!rc) continue;
        if (rc.status === 'exception') { const c = RX.causeOf(rc); if (c !== 'conflict') await RX.openException(supabase, { receipt: rc, cause: c, detail: rc.exception_reason || 'not matched', sourceMessageId: email.id || null }); }
        else await RX.closeException(supabase, id, `${rc.status} after the work on ${String(email.sender_email || 'a staff request')}'s email`);
      } catch (e) { console.warn('[inbox_answer] receipt exception tracking failed', JSON.stringify({ receipt_id: id, error: e.message })); }
    }
    for (const tf of (r.tool_failures || []).filter((x) => /check|receipt/.test(x.tool))) {
      try { await RX.openException(supabase, { cause: 'tool_failure', key: `${email.id || 'message'}:${tf.tool}`, sourceMessageId: email.id || null, detail: `${tf.tool}: ${String(tf.error || 'failed').slice(0, 300)}` }); }
      catch (e) { console.warn('[inbox_answer] tool-failure tracking failed', e.message); }
    }
  }

  // Unrelated findings never ride in the reply: each one checked as still outstanding becomes an objective
  // owned by the teammate whose lane it is, under Amanda's oversight.
  const filed = [];
  if (r.ok && (r.side_findings || []).length && !deps.dryRun) {
    const R = require('../amanda/request');
    for (const f of r.side_findings) {
      if (!f.checked_outstanding) continue;
      const owner = Cap.personaFor(f.teammate) ? f.teammate : persona;
      const key = `finding:${owner}:${require('crypto').createHash('sha256').update(String(f.finding).toLowerCase()).digest('hex').slice(0, 16)}`;
      const t = await R.attachOrOpen(supabase, { subjectKey: key, community: communityId ? { id: communityId } : null, domain: (Cap.profile(owner) || {}).domain_key || 'ops', title: `Finding for ${(Cap.personaFor(owner) || {}).name || owner}: ${short(f.finding, 120)}`, nextAction: `${owner} to confirm and resolve: ${short(f.finding, 300)}${f.evidence ? ` (evidence: ${short(f.evidence, 200)})` : ''}`, ownerPersona: owner, accountablePersona: 'amanda', wakeReason: 'human_request' });
      if (t.obj) filed.push({ teammate: owner, objective_id: t.obj.id, created: !!t.obj.created });
    }
  }

  // Ownership: an unsettled question stays open work with this teammate, unless a teammate it asked holds it.
  let tracking = null;
  const heldElsewhere = (r.handoffs || []).some((h) => h.tracked && h.objective && h.objective.status !== 'resolved');
  if (!r.resolved && !heldElsewhere && !request) {
    tracking = await require('./ask_teammate').trackQuestion(supabase, { owner: persona, accountable: persona, question: rawQuestion, asker: who.asker, channel: 'email', community: community && communityId ? { id: communityId, name: community } : null, sourceMessageId: email.id || null, findings: r.ok ? r : { ...r, answer: r.answer || 'The records could not be checked yet.', resolved: false }, dryRun: !!deps.dryRun });
  }

  const engine = { resolved: !!r.resolved, needs: r.needs || [], handoffs: (r.handoffs || []).map((h) => ({ to: h.to, resolved: h.resolved, objective: h.objective, tracked: h.tracked })), proposed_actions: r.proposed_actions || [], tracking: tracking ? { tracked: tracking.tracked, objective: tracking.objective, dry_run: tracking.dry_run || undefined, warnings: tracking.warnings } : null, tool_calls: r.tool_calls || 0, model_calls: r.model_calls || 0, trace: r.trace || [], error: r.ok ? null : (r.error || 'failed') };
  if (!r.ok || (!String(r.answer || '').trim() && !askBody)) {
    // Honest degradation: never a confident "nothing found" from a run that did not finish.
    const tracked = (tracking && tracking.tracked) || !!resume;
    return {
      draftable: true, careful: true, hold: 'answer engine did not finish', assist_type: `question:${persona}:degraded`, subject,
      body: `Hi ${first},\n\nI started looking into this and could not finish checking the records just now, so I am not going to guess at an answer.${tracked ? ' It is on my open work and I will come back to you with what the records show.' : ' A person on the team will pick it up.'}`,
      needs_from_them: [], held_for_human: ['the records check did not complete'],
      review_hint: `${p.name}: question NOT answered (${engine.error})${tracked ? ' · tracked as open work' : ''}`,
      answer_engine: engine, evidence: '',
    };
  }
  const failed = (r.lookup_failures || []).length > 0;
  if (failed && NOTHING.test(r.answer)) { hold = hold || 'a lookup failed and the answer reads as nothing found'; holdWhy.push(hold); }
  // Reply guards on the text itself (asks for what was provided, unrelated findings, "done" without tracking).
  if (!askBody) {
    // What blocks the requested work belongs to the request: the tracked blocker and the blocks the workflow tools
    // returned for it (e.g. an interest run gated on an unreconciled payment account, 2026-12-03).
    const blk = (b) => (b ? [b.what, b.why, b.needs].filter(Boolean).join(' ') : '');
    const guardCtx = [ctxText, blk(resumeReq && resumeReq.blocker), blk(r.work && r.work.blocker), ...((r.work_steps || []).map((st) => blk(st.blocked)))].filter(Boolean).join('\n');
    const issues = E.replyIssues({ answer: r.answer, context: guardCtx, attachments: attachCount, tracked: request ? request.state : null });
    if (issues.length) { hold = hold || `reply guard: ${issues.join('; ')}`; holdWhy.push(...issues); }
  }
  // HAND-BACK CHECK on every path, the ask included (Ed 2026-12-01): a reply that asks a colleague to do, or to
  // assign, the teammate's own work is never sent.
  if (require('./capability_gaps').handsBack(askBody || r.answer)) { const why = 'the reply asks the requester to do or assign the teammate\'s own work'; hold = hold || `reply guard: ${why}`; holdWhy.push(why); }
  const hint = [`${p.name} answered from the records (${r.tool_calls} lookup${r.tool_calls === 1 ? '' : 's'})`]
    .concat(r.resolved ? ['resolved'] : [`open: ${(r.needs || []).join('; ') || 'not fully settled'}`])
    .concat((r.handoffs || []).map((h) => `asked ${h.to}${h.resolved ? ' (answered)' : ' (open)'}`))
    .concat((r.proposed_actions || []).length ? [`${r.proposed_actions.length} proposed action(s), not done: ${r.proposed_actions.map((a) => a.route).join('; ')}`] : [])
    .concat(failed ? ['a lookup failed'] : [])
    .concat(tracking && tracking.tracked ? [`tracked: ${tracking.objective.title}`] : [])
    .concat(filed.length ? [`${filed.length} other finding(s) filed as objectives, not in the reply`] : [])
    .concat(holdWhy.length ? [`HELD: ${[...new Set(holdWhy)].join('; ')}`] : [])
    .join(' · ');
  const evidence = [evidenceText(r), request && request.asked ? `- ${p.name} looked in the message, the thread, its attachments and the records (Check Receipts, Mail Scan) and did not find: ${request.asked.join('; ')}` : null].filter(Boolean).join('\n');
  return {
    draftable: true, careful: failed || (r.proposed_actions || []).length > 0, hold, assist_type: `question:${persona}`, subject,
    body: askBody || `Hi ${first},\n\n${String(r.answer).trim()}`,
    needs_from_them: askBody && request && request.asked ? request.asked : [], held_for_human: (r.proposed_actions || []).map((a) => `${a.description} (${a.route})`),
    review_hint: [hint, request ? `work request: ${request.state}${request.resumed ? ' (resumed)' : ''}${request.objective_id ? ` (tracked ${request.objective_id.slice(0, 8)})` : ''}${request.asked ? `; asked the sender for: ${request.asked.join('; ')}` : ''}` : null, cc.length ? `reply-all: ${cc.join(', ')}` : null].filter(Boolean).join(' · '),
    answer_engine: { ...engine, kind: r.kind, work: r.work || null, work_steps: r.work_steps || [], request, side_findings_filed: filed.length ? filed : undefined }, evidence, cc,
  };
}

/**
 * Resume a waiting request because the record it asked for APPEARED (work_requests.onRecordAppeared, from
 * Check Receipts / Mail Scan intake): the teammate re-runs on the request against its original message,
 * and the result goes out in the original thread through the internal-send gate, claimed once under
 * request:<id>:resume:<n>. Never throws.
 */
async function resumeOnRecord({ supabase, objective, record, deps = {} }) {
  try {
    const WR = require('./work_requests');
    const req = WR.requestOf(objective);
    if (!req || req.state !== 'waiting_on_sender') return { resumed: false, reason: 'not waiting on the sender' };
    // The original message by its row id, or by its Internet message id when the request was opened without one.
    const byId = req.thread && req.thread.inbound_id;
    const { data: inbound, error } = byId ? await supabase.from('email_messages').select('*').eq('id', byId).maybeSingle()
      : await supabase.from('email_messages').select('*').eq('internet_message_id', req.thread && req.thread.internet_message_id).eq('direction', 'inbound').limit(1).maybeSingle();
    if (error || !inbound) return { resumed: false, reason: `original message not found${error ? `: ${error.message}` : ''}` };
    const d = await answerInbound({ supabase, persona: objective.owner_persona || req.owner, email: inbound, text: `${req.summary}`, deps: { ...deps, resume: objective, resumeTrigger: 'record', resumeRecord: record } });
    if (!d || !d.draftable) return { resumed: false, reason: 'no reply drafted' };
    const draft = { subject: d.subject, body: d.body, careful: !!d.careful, status: 'pending', persona: objective.owner_persona || req.owner, review_hint: d.review_hint || null, ...draftFields(d) };
    const n = ((req.history || []).length) + 1;
    // Historical (backlog) mail is never answered automatically: held draft (lib/team/reese_backlog).
    const held = await require('./reese_backlog').holdIfBacklog(supabase, inbound, { body: d.body, persona: draft.persona, cc: draft.cc || [], evidence: draft.evidence || '' }, deps.backlogDeps || {});
    if (held) { await WR.event(supabase, objective.id, draft.persona, 'note', `Resumed on the record appearing; historical mail, so the reply is held as draft ${held.draft_queue_id || '(not queued)'}.`); return { resumed: true, action: 'review', held: true }; }
    const r = await (deps.handleInternal || require('../amanda/internal_replies').handleInternal)({ supabase, inbound, draft, claimSuffix: `request:${objective.id}:resume:${n}`, deps: deps.gateDeps || {} });
    await WR.event(supabase, objective.id, draft.persona, r && r.action === 'sent' ? 'message_out' : 'note', r && r.action === 'sent' ? 'Resumed on the record appearing; replied in the original thread.' : `Resumed on the record appearing; reply not sent (${r && r.action}: ${((r && r.reasons) || []).join('; ').slice(0, 200)}): ${short(d.body, 400)}`);
    return { resumed: true, action: r && r.action, state: d.answer_engine && d.answer_engine.request && d.answer_engine.request.state };
  } catch (e) { console.warn('[inbox_answer] resume on record failed', e.message); return { resumed: false, reason: e.message }; }
}

/** The other internal people on the message (to + cc, minus the mailbox and the sender), for reply-all. */
async function ccRecipients(email, deps = {}) {
  try {
    // The header stored on ingest (lib/email/recipients) first; a row ingested before that is read from Graph.
    const stored = require('../email/recipients').ofRow(email);
    const rec = deps.recipients ? await deps.recipients(email)
      : stored.complete ? { to: stored.to.map((p) => p.address), cc: stored.cc.map((p) => p.address) }
        : await require('../email/graph_attachments').fetchMessageRecipients(email.mailbox, email.graph_id);
    const me = String(email.mailbox || '').toLowerCase(); const from = String(email.sender_email || '').toLowerCase();
    return [...new Set([...(rec.to || []), ...(rec.cc || [])].map((a) => String(a).toLowerCase()))].filter((a) => a !== me && a !== from && INTERNAL.test(a));
  } catch (_) { return []; }
}

/** The fields of an answer-engine draft that ride on the stored draft (extracted.draft) for the send gate. */
function draftFields(d) {
  if (!d || !d.answer_engine) return {};
  const e = d.answer_engine;
  return { evidence: d.evidence || '', hold: d.hold || null, cc: d.cc || [], answer_engine: { resolved: e.resolved, needs: e.needs, handoffs: e.handoffs, proposed_actions: e.proposed_actions, tracking: e.tracking, kind: e.kind, work: e.work, request: e.request, tool_calls: e.tool_calls, error: e.error } };
}

module.exports = { answerInbound, resumeOnRecord, isAutomatic, isEngineMail, ccRecipients, draftFields, isQuestion, isInquiry, senderPrincipal, evidenceText };
