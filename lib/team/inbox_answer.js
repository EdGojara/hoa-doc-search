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
  const thread = deps.thread || await require('./thread_context').loadThread(supabase, email);
  let community = communityName || null;
  let communityId = email.community_id || (resume && resume.community_id) || null;
  if (!community && communityId) {
    try { const r = await require('../lookups').resolveCommunity(who.principal, communityId); community = r.community ? r.community.name : null; } catch (_) { community = null; }
  }
  // An address with no association named: resolved across every association the asker can see (never
  // "which community is it?" when the address is unique).
  let resolvedProperty = null;
  const ctxText = [email.subject, rawQuestion, ...((thread.messages || []).map((m) => m.text)), resumeReq && resumeReq.summary].filter(Boolean).join('\n');
  if (!communityId) {
    const addrs = WR.addressesIn(`${email.subject || ''}\n${rawQuestion}\n${(resumeReq && resumeReq.summary) || ''}`);
    if (addrs.length === 1) {
      try {
        const f = await (deps.findProperty || ((a) => require('../lookups/account_position').findProperty(who.principal, { address: a }, { supabase })))(addrs[0]);
        if (f && f.ok && f.unique) { resolvedProperty = f.matches[0]; communityId = resolvedProperty.community_id; community = community || resolvedProperty.community; }
      } catch (e) { console.warn('[inbox_answer] address lookup failed:', e.message); }
    }
  }
  const first = String(email.sender_name || who.asker.name || '').trim().split(/\s+/)[0] || 'there';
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
    const lead = resolvedProperty ? `\nADDRESS RESOLVED IN TRUSTED: ${resolvedProperty.street_address} is in ${resolvedProperty.community} (property_id ${resolvedProperty.property_id}); the only match in the associations you can see.` : '';
    return (deps.answer || E.answer)({ supabase, anthropic, persona, principal: who.principal, question: `Subject: ${email.subject || ''}
${question}${lead}${extra}`, thread: thread.messages || [], community, asker: who.asker, channel: 'email', attachments, deps: { dryRun: !!deps.dryRun, sourceEmail: { ...email, community_id: communityId }, sourceMessageId: email.id || null, threadSources: sources, runLookup: deps.runLookup, askTeammate: deps.askTeammate, runWorkTool: deps.runWorkTool, workDeps: deps.workDeps } });
  };
  let r;
  try { r = await runEngine(); } catch (e) { r = { ok: false, error: e.message, needs: [] }; }

  // ASK ONLY FOR WHAT IS TRULY ABSENT: the records are checked here too, and an item the message, the
  // thread, the attachments or the records already hold is dropped. When the records hold it, the engine
  // runs once more with it in hand (research before asking).
  let hold = null; const holdWhy = [];
  const guardNeeds = async () => {
    let found = { receipts: [], scans: [] };
    try { found = await (deps.findInRecords || WR.findInRecords)(supabase, { communityId, text: ctxText }); } catch (e) { found = { receipts: [], scans: [], error: e.message }; }
    if (found.error) console.warn('[inbox_answer] records check incomplete:', found.error);
    return { found, g: WR.guardMissing(r.work.missing, { text: ctxText, attachments: attachCount, corpus: r.corpus || '', found, resolvedProperty }) };
  };
  if (r.ok && r.work && r.work.status === 'needs_info') {
    let { found, g } = await guardNeeds();
    if (g.dropped.some((d) => /Check Receipts|Mail Scan/.test(d.reason))) {
      try { const r2 = await runEngine(`\nALREADY IN TRUSTED (use these; do not ask the sender for them):\n${WR.foundText(found)}`); if (r2 && r2.ok) r = r2; } catch (e) { console.warn('[inbox_answer] re-run with the records failed:', e.message); }
      if (r.work && r.work.status === 'needs_info') ({ g } = await guardNeeds());
    }
    if (r.work && r.work.status === 'needs_info') {
      r.work.missing = g.kept; r.work.missing_dropped = g.dropped.length ? g.dropped : undefined;
      if (!g.kept.length) {
        r.work.status = 'blocked';
        r.work.blocker = { what: 'the information the request seemed to need', why: `everything asked for is already available (${g.dropped.map((d) => d.reason).join('; ')})`, needs: 'a person to look at why the work did not proceed (nothing is asked of the sender)' };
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
  const isWork = r.ok && ['work_request', 'both'].includes(r.kind) && r.work && !['none', 'not_my_lane'].includes(r.work.status);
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
  } else if (isWork) {
    request = { state: needsInfo ? 'waiting_on_sender' : r.work.status, cc, dry_run: !!deps.dryRun };
    const summary = `${email.subject || ''}: ${String(rawQuestion).slice(0, 300)}`;
    if (needsInfo) askBody = WR.replyText({ requester: { name: email.sender_name || who.asker.name }, summary }, 'waiting_on_sender', { items: r.work.missing });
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
    const issues = E.replyIssues({ answer: r.answer, context: ctxText, attachments: attachCount, tracked: request ? request.state : null });
    if (issues.length) { hold = hold || `reply guard: ${issues.join('; ')}`; holdWhy.push(...issues); }
  }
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
    const { data: inbound, error } = await supabase.from('email_messages').select('*').eq('id', req.thread && req.thread.inbound_id).maybeSingle();
    if (error || !inbound) return { resumed: false, reason: `original message not found${error ? `: ${error.message}` : ''}` };
    const d = await answerInbound({ supabase, persona: objective.owner_persona || req.owner, email: inbound, text: `${req.summary}`, deps: { ...deps, resume: objective, resumeTrigger: 'record', resumeRecord: record } });
    if (!d || !d.draftable) return { resumed: false, reason: 'no reply drafted' };
    const draft = { subject: d.subject, body: d.body, careful: !!d.careful, status: 'pending', persona: objective.owner_persona || req.owner, review_hint: d.review_hint || null, ...draftFields(d) };
    const n = ((req.history || []).length) + 1;
    const r = await (deps.handleInternal || require('../amanda/internal_replies').handleInternal)({ supabase, inbound, draft, claimSuffix: `request:${objective.id}:resume:${n}`, deps: deps.gateDeps || {} });
    await WR.event(supabase, objective.id, draft.persona, r && r.action === 'sent' ? 'message_out' : 'note', r && r.action === 'sent' ? 'Resumed on the record appearing; replied in the original thread.' : `Resumed on the record appearing; reply not sent (${r && r.action}: ${((r && r.reasons) || []).join('; ').slice(0, 200)}): ${short(d.body, 400)}`);
    return { resumed: true, action: r && r.action, state: d.answer_engine && d.answer_engine.request && d.answer_engine.request.state };
  } catch (e) { console.warn('[inbox_answer] resume on record failed', e.message); return { resumed: false, reason: e.message }; }
}

/** The other internal people on the message (to + cc, minus the mailbox and the sender), for reply-all. */
async function ccRecipients(email, deps = {}) {
  try {
    const rec = deps.recipients ? await deps.recipients(email) : await require('../email/graph_attachments').fetchMessageRecipients(email.mailbox, email.graph_id);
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
