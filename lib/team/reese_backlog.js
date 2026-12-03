// ============================================================================
// lib/team/reese_backlog.js  (Ed 2026-12-02: Reese works her historical mail on demand; replies are held)
// ----------------------------------------------------------------------------
// Mail that reached reese@ before trustEd was connected to her mailbox is BACKLOG (lib/email/graph_ingest:
// email_messages.extracted.backlog_review, one review item per message, held_replies key held_reply:reese:<hash>).
// Nothing processes it automatically. This module is the on-demand door, one message at a time, and the gate that
// keeps every reply on historical mail held until it is reviewed and verified.
//
//   workBacklogItem      ONE backlog row: Reese's engine runs on it with her work tools (lib/team/inbox_answer for
//                        staff mail; the shared answer engine under the requesting person's principal for mail from
//                        outside Bedrock). She may prepare, file, record for approval, hand accounting to Kat and
//                        track the closing. Her reply is NEVER sent: it becomes a HELD Draft Queue row through the one
//                        approval door (lib/team/held_replies.queueForApproval) on the message's review item. Then
//                        Reese reviews it herself (her engine, the review_backlog_reply tool): circumstances, age,
//                        what happened since, her authority.
//   recordReeseReview    (a) Reese's own recorded review: one audit_events row, actor_persona 'reese', with her
//                        reasons and the fingerprint of the exact draft text she reviewed.
//   amandaVerify         (b) Amanda's verification through the completion-evidence gate (lib/team/completion_claims,
//                        the permanent "verified completion only" standard): every completion the draft claims must
//                        be backed by a record read back from the database now. One audit_events row, actor_persona
//                        'amanda', either verified or refused with the unbacked claims.
//   releaseBacklogReply  only after (a) and (b) on the SAME draft text: a reply to Bedrock staff goes out through the
//                        internal-send gate (lib/amanda/internal_replies.handleInternal, every check re-runs). A reply
//                        to anyone outside Bedrock (a title company) stays in the Draft Queue for a PERSON, always.
//   verifyAndRelease     Amanda's step: (b) then the release.
//   holdIfBacklog        the guard every automatic send path on an inbound message calls first: on unreleased backlog
//                        mail it queues the text as a held draft instead of sending.
//
// Record ownership: the audit rows and drafts are workpapers; a released reply is association correspondence.
// ============================================================================
const crypto = require('crypto');

const PERSONA = 'reese';
const INTERNAL = /@(bedrocktx\.com|bedrocktxai\.com)$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const norm = (a) => String(a || '').trim().toLowerCase();
const bodySha = (t) => crypto.createHash('sha256').update(String(t || '').replace(/\r\n/g, '\n').trim()).digest('hex');
async function must(q, what) { const { data, error } = await q; if (error) throw new Error(`${what}: ${error.message}`); return data; }

const isBedrockCheck = (c) => !!c && (c.classification === 'BEDROCK_FEE' || /bedrock/i.test(String(c.payee || '')));
// The needs-reply rule version (lib/team/needs_reply). v2 (Ed 2026-12-02): only a later message from the requester
// supersedes an ask; only a reply reporting the ask completed, with evidence, addresses it.
const NEEDS_REPLY_RULE = 'v3';   // v3: an ask passes on only to a later message To Reese, or one that answers it
// The grounding rule for Reese's drafts (lib/team/closing_reply, 2026-12-02): a held draft made under an earlier rule is
// checked again once, and rejected and redrafted when it contradicts the records.
const DRAFT_RULE = 'g4';   // g4 (12/3 pm): Reese's follow-through works the lot from the records and its own association, so the check is really handed to Kat; "with Kat" only on a hand-off item (not a question). g3 (12/3): the lot's documents read again (the g2 read failed on a missing column and passed every draft), a packet's split read from its sentence, Reese's hand-off to Kat counted, unreadable records fail closed. g2: same Central day for "filed today", deed only when only a deed, the split always stated, the Bedrock fee check wording, the lot from the run's records
const HELD_REASON = 'historical (backlog) mail: held until Reese records her review and Amanda verifies the evidence';
const PERSON_REASON = 'the reply goes outside Bedrock: a person reviews and sends it';

/** PURE: is this inbound row backlog mail that has not been released? */
function isBacklog(row) { return !!(row && row.extracted && row.extracted.backlog_review); }
function isReleased(row) { return !!(row && row.extracted && row.extracted.backlog_release && row.extracted.backlog_release.released_at); }
function heldForBacklog(row) { return isBacklog(row) && !isReleased(row); }
const reeseMailbox = (deps = {}) => norm(deps.reeseMailbox || require('../email/mailboxes').REESE_MAILBOX);

async function auditRow(supabase, row, deps = {}) {
  if (deps.audit) return deps.audit(row);
  const A = require('../audit/record_event');
  const { provenance, ...rest } = row;
  const built = { ...A.buildAiAuditEvent(rest), provenance };
  let r = await supabase.from('audit_events').insert(built).select('id').single();
  if (r.error && /provenance/.test(r.error.message || '')) { const { provenance: _p, ...base } = built; r = await supabase.from('audit_events').insert(base).select('id').single(); }
  if (r.error && String(r.error.code) === '23505' && built.idempotency_key) {
    const again = await supabase.from('audit_events').select('id').eq('idempotency_key', built.idempotency_key).limit(1);
    if (!again.error && again.data && again.data[0]) return again.data[0].id;
  }
  if (r.error) throw new Error(`audit event not recorded: ${r.error.message}`);
  return r.data.id;
}
const provenanceOf = (deps = {}) => require('../provenance').ofSend({ initiatedBy: deps.initiatedBy || null });

/**
 * The guard for every automatic send on an inbound message. On unreleased backlog mail the text is queued as a held
 * Draft Queue row (never sent). -> null (not backlog: carry on) | { action: 'review', reasons, draft_queue_id }
 */
async function holdIfBacklog(supabase, inbound, { body, persona = PERSONA, cc = [], evidence = '' } = {}, deps = {}) {
  if (!heldForBacklog(inbound)) return null;
  const external = !INTERNAL.test(norm(inbound.sender_email));
  const reasons = [HELD_REASON, ...(external ? [PERSON_REASON] : [])];
  if (deps.dryRun) return { action: 'review', reasons, would_queue: true };
  // Reply-all keeps the original Cc (lib/email/staff_send_rules): the people on the original message plus the drafted cc.
  const people = require('../email/staff_send_rules').replyAllRecipients({ inbound, cc, ownMailbox: inbound.mailbox });
  const q = await (deps.heldReplies || require('./held_replies')).queueForApproval(supabase, { email: inbound, draft: { body, persona, cc: people.cc }, persona, kind: 'backlog', reasons, createdBy: `${persona} (AI teammate, backlog review)` });
  // ONE held draft per message: a later run (a resume after a deploy, or a redraft) SUPERSEDES the open draft's text in
  // place; it never adds a second draft. A changed text needs Reese's review and Amanda's verification again (both are
  // bound to the exact text).
  if (q && q.action === 'exists' && q.draft_queue_id) await supersedeDraft(supabase, q.draft_queue_id, { body, cc: people.cc, inbound, deps });
  if (q && q.draft_queue_id) await stampBacklogDraft(supabase, q.draft_queue_id, { evidence, external, records: deps.records || {}, body });
  return { action: 'review', reasons, draft_queue_id: (q && q.draft_queue_id) || null, queue: q && q.action };
}

async function supersedeDraft(supabase, draftId, { body, cc = [], inbound, deps = {} }) {
  const { data: d, error } = await supabase.from('outbound_email_drafts').select('id, status, body_text, cc, community_id').eq('id', draftId).maybeSingle();
  if (error || !d || d.status !== 'draft') return null;
  const text = String(body || '').trim();
  const ccText = cc.length ? cc.join(', ') : null;
  if (bodySha(d.body_text) === bodySha(text) && String(d.cc || '') === String(ccText || '')) return null;
  const up = await supabase.from('outbound_email_drafts').update({ body_text: text, cc: ccText, updated_at: new Date().toISOString() }).eq('id', d.id).eq('status', 'draft').select('id');
  if (up.error) { console.warn('[reese_backlog] held draft not superseded', JSON.stringify({ draftId, error: up.error.message })); return null; }
  try {
    await auditRow(supabase, { community_id: d.community_id || (inbound && inbound.community_id) || null, actor_persona: PERSONA, actor_name: 'Reese (AI closings and transfers)', authority_class: 'closing_coordination',
      entity_type: 'outbound_email_drafts', entity_id: d.id, action: 'backlog_reply.superseded', field: 'body_text', old_value: { body_sha256: bodySha(d.body_text), cc: d.cc || null }, new_value: { body_sha256: bodySha(text), cc: ccText },
      reason: 'Reese replaced the text of her held reply (one draft per message); the new text needs her review and Amanda\'s verification again.', route: 'lib/team/reese_backlog', record_ownership: 'workpaper',
      evidence: { inbound_email_id: (inbound && inbound.id) || null, provenance: provenanceOf(deps) }, idempotency_key: `backlog_supersede:${d.id}:${bodySha(text).slice(0, 24)}`, provenance: provenanceOf(deps) }, deps);
  } catch (e) { console.warn('[reese_backlog] supersede audit failed', e.message); }
  return d.id;
}

/** The open held draft for a message, if any (one per message). */
async function openHeldDraft(supabase, emailId) {
  const rows = await must(supabase.from('outbound_email_drafts').select('id, status, body_text, cc, policy').eq('source_email_ref', String(emailId)).eq('status', 'draft').limit(1), 'held draft');   // one per message
  return rows[0] || null;
}

// Reese's deterministic check of a reply against the records of the lot (lib/team/closing_reply). -> { facts, issues }
async function checkAgainstRecords(supabase, email, body, { runStartedAt = null, records = {}, deps = {} } = {}) {
  const CR = deps.closingReply || require('./closing_reply');
  let facts = null; let unreadable = null;
  let propertyId = null;
  try {
    // The conversation's messages: a document filed from one of them was sent on this thread, never "already on file".
    const messageIds = await threadMessageIds(supabase, email);
    // The lot: the message's own, else the one lot the run's records (or a filing from this conversation) point to.
    propertyId = await (CR.lotOf ? CR.lotOf(supabase, email, records, messageIds) : email.resolved_property_id);
    facts = propertyId ? await CR.closingFacts(supabase, { propertyId, communityId: email.community_id, runStartedAt, messageIds, senderText: `${email.subject || ''}\n${email.body_full || email.body_preview || ''}` }) : null;
  }
  catch (e) { console.warn('[reese_backlog] closing facts not read', e.message); unreadable = short(e.message, 200); }
  const issues = CR.draftIssues(body, facts, { staff: INTERNAL.test(norm(email.sender_email)) });
  // FAIL CLOSED (12/3, 8022): records that could not be read never pass a draft as consistent. A failed read used to leave
  // facts null and no issues, so a draft contradicting the records was resumed and kept.
  if (unreadable) issues.push(`records_unreadable: the lot's records could not be read (${unreadable}); the reply cannot be checked against them`);
  return { facts, issues, propertyId };
}

async function threadMessageIds(supabase, email) {
  let messageIds = [email.id];
  if (email.conversation_id) { const { data: th } = await supabase.from('email_messages').select('id').eq('conversation_id', email.conversation_id).limit(50); messageIds = [...new Set([...messageIds, ...((th || []).map((m) => m.id))])]; }
  return messageIds;
}

/**
 * The lot Reese's follow-through works: the message's resolved lot, else the ONE lot the run's records or a filing from
 * this conversation point to (12/3, 8022: the message had no resolved lot, so the follow-through never ran and the $900
 * check was never handed to Kat, while the reply said it was with her).
 */
async function lotFor(supabase, email, records = {}, deps = {}) {
  if (email.resolved_property_id) return email.resolved_property_id;
  const CR = deps.closingReply || require('./closing_reply');
  if (!CR.lotOf) return null;
  try { return await CR.lotOf(supabase, email, records, await threadMessageIds(supabase, email)); } catch (e) { console.warn('[reese_backlog] lot not resolved', e.message); return null; }
}

async function recordRejection(supabase, { email, draftId, issues, deps = {} }) {
  if (deps.dryRun) return null;
  try {
    return await auditRow(supabase, { community_id: email.community_id || null, actor_persona: PERSONA, actor_name: 'Reese (AI closings and transfers)', authority_class: 'closing_coordination',
      entity_type: 'outbound_email_drafts', entity_id: draftId, action: 'backlog_reply.review_rejected', field: 'status', new_value: { issues },
      reason: short(`Reese's review rejected the held reply: it contradicts the records or the staff rules. ${issues.join(' | ')}`, 2000), route: 'lib/team/closing_reply', record_ownership: 'workpaper',
      evidence: { inbound_email_id: email.id, provenance: provenanceOf(deps) }, idempotency_key: `backlog_reject:${draftId}:${bodySha(issues.join('|')).slice(0, 24)}`, provenance: provenanceOf(deps) }, deps);
  } catch (e) { console.warn('[reese_backlog] rejection audit failed', e.message); return null; }
}

// The held draft carries what its release needs: the backlog marker, the evidence the engine used, the records the
// run touched (read back at verification), and whether a person must send it.
async function stampBacklogDraft(supabase, draftId, { evidence = '', external = false, records = {}, body = '' } = {}) {
  const { data: d, error } = await supabase.from('outbound_email_drafts').select('id, policy').eq('id', draftId).maybeSingle();
  if (error || !d) return;
  const prev = (d.policy && d.policy.backlog) || {};
  const merged = { ...prev, held: true, external, person_required: external, evidence: short([prev.evidence, evidence].filter(Boolean).join('\n'), 8000),
    records: mergeRecords(prev.records, records), drafted_body_sha256: bodySha(body), stamped_at: new Date().toISOString() };
  const up = await supabase.from('outbound_email_drafts').update({ policy: { ...(d.policy || {}), backlog: merged } }).eq('id', draftId);
  if (up.error) console.warn('[reese_backlog] draft not stamped', JSON.stringify({ draftId, error: up.error.message }));
}
function mergeRecords(a, b) { const out = { ...(a || {}) }; for (const [k, v] of Object.entries(b || {})) out[k] = Array.isArray(v) ? [...new Set([...(out[k] || []), ...v])] : v; return out; }

/** What is actually on file for the message's lot, as evidence lines with identifiers (for checking earlier replies). */
async function priorEvidence(supabase, email) {
  const lines = [];
  const pid = email.resolved_property_id;
  if (pid) {
    const { data: rc } = await supabase.from('homeowner_check_receipts').select('id, status, check_number, amount_cents, journal_entry_id').eq('property_id', pid).neq('status', 'voided').limit(20);
    for (const r of rc || []) lines.push(`receipt ${r.id}: check ${r.check_number || '?'} $${(Number(r.amount_cents || 0) / 100).toFixed(2)} ${r.status}${r.journal_entry_id ? `, journal entry ${r.journal_entry_id}` : ''}`);
    const { data: docs } = await supabase.from('library_documents').select('id, title').eq('community_id', email.community_id).like('extraction_notes', `%"property_id":"${pid}"%`).limit(10);
    for (const d of docs || []) lines.push(`document ${d.id} filed: ${short(d.title, 120)}`);
  }
  return lines.join('\n');
}

/**
 * Work ONE backlog message. requester: the person who asked (owner or staff), whose principal runs the engine on
 * mail from outside Bedrock. -> { ok, email_id, review_objective_id, draft_queue_id, held, work, review }
 */
async function workBacklogItem(supabase, { emailId, requester, deps = {} } = {}) {
  if (!UUID.test(String(emailId || ''))) return { ok: false, error: 'email_id_required' };
  const email = await must(supabase.from('email_messages').select('*').eq('id', emailId).maybeSingle(), 'message');
  if (!email) return { ok: false, error: 'message_not_found' };
  if (norm(email.mailbox) !== reeseMailbox(deps) || email.direction !== 'inbound') return { ok: false, error: 'not_reese_inbound', detail: 'Only a message received in Reese\'s own mailbox is worked here.' };
  if (!isBacklog(email)) return { ok: false, error: 'not_backlog', detail: 'This message is not historical (backlog) mail; it is worked by the normal intake.' };
  if (isReleased(email)) return { ok: false, error: 'already_released' };
  const HR = deps.heldReplies || require('./held_replies');
  const key = HR.keyOf(PERSONA, email);
  const items = await must(supabase.from('objectives').select('id, status, subject_refs').eq('subject_key', key).limit(1), 'review item');
  const review = items[0] || null;
  // One run per message at a time (the review item is the claim): a run already in progress is not started twice.
  if (review && review.subject_refs && review.subject_refs.backlog_run && review.subject_refs.backlog_run.status === 'running'
    && Date.now() - Date.parse(review.subject_refs.backlog_run.started_at) < 30 * 60000) return { ok: false, error: 'already_running', review_objective_id: review.id };
  const runId = crypto.randomUUID();
  const runStartedAt = new Date().toISOString();
  if (review && !deps.dryRun) {
    const prevRun = (review.subject_refs && review.subject_refs.backlog_run) || null;
    let claim = supabase.from('objectives').update({ subject_refs: { ...(review.subject_refs || {}), backlog_run: { id: runId, status: 'running', started_at: new Date().toISOString(), requested_by: requester && (requester.email || requester.name) || null } }, last_activity_at: new Date().toISOString() }).eq('id', review.id);
    claim = prevRun && prevRun.id ? claim.eq('subject_refs->backlog_run->>id', prevRun.id) : claim.is('subject_refs->backlog_run', null);
    const c = await claim.select('id');
    if (c.error) return { ok: false, error: 'claim_failed', detail: c.error.message };
    if (!(c.data || []).length) return { ok: false, error: 'already_running', review_objective_id: review.id };
  }

  // NEEDS A REPLY? (Ed 2026-12-02) Before any draft, Reese reads the complete correspondence across every mailbox (later
  // messages, Amanda's copies and replies, everything sent) and decides: outstanding, already_addressed or
  // no_response_needed (lib/team/needs_reply). Recorded as her own audit event. Only 'outstanding' may produce a reply;
  // the work itself (prepare, file, track) is done either way.
  const NR = deps.needsReply || require('./needs_reply');
  let need = { decision: 'outstanding', reason: 'the correspondence could not be read; held for review', corrections: [] };
  try {
    const facts = await NR.threadFacts(supabase, email);
    const evidence = await priorEvidence(supabase, email);
    let ai = new Set();
    try { ai = require('../amanda/reply_policy').aiMailboxes(); } catch (_) { ai = new Set(); }
    need = NR.classify({ email, facts, evidence, reeseMailbox: reeseMailbox(deps), aiMailboxes: deps.aiMailboxes || ai });
    need.thread_message_ids = facts.messages.map((m) => m.id).slice(0, 40);
  } catch (e) { need.error = short(e.message, 200); }
  if (!deps.dryRun) {
    try {
      await auditRow(supabase, { community_id: email.community_id || null, actor_persona: PERSONA, actor_name: 'Reese (AI closings and transfers)', authority_class: 'closing_coordination',
        entity_type: 'email_messages', entity_id: email.id, action: 'backlog.needs_reply_determined', field: 'decision', new_value: { decision: need.decision, corrections: (need.corrections || []).map((c) => ({ reply_id: c.reply_id, claim: short(c.claim, 300) })), replies: need.replies || [] },
        reason: short(`${need.decision}: ${need.reason}`, 2000), route: 'lib/team/needs_reply', record_ownership: 'workpaper',
        evidence: { thread_message_ids: need.thread_message_ids || [], provenance: provenanceOf(deps), error: need.error || null }, idempotency_key: `backlog_needs_reply:${email.id}:${runId}`, provenance: provenanceOf(deps) }, deps);
    } catch (e) { console.warn('[reese_backlog] needs-reply audit failed', e.message); }
  }
  // RESUME SAFETY (2026-12-02): a run killed after drafting (a deploy) left its held draft. Reese reviews that draft
  // against the records first. Consistent: the run resumes from it (follow-through and review only; the engine is not run
  // again, so nothing is drafted, filed, prepared or handed to Kat twice). Contradicting the records: her review rejects
  // it (recorded) and the run redrafts; the new text supersedes the same draft.
  let existing = null;
  if (!deps.dryRun && need.decision === 'outstanding') {
    existing = await openHeldDraft(supabase, email.id);
    if (existing) {
      const prior = (existing.policy && existing.policy.backlog && existing.policy.backlog.records) || {};
      // What the records say is owed on the lot is done FIRST (idempotent: a receipt already prepared or already with
      // Kat is not done twice), so the draft is checked against the records as they stand after it.
      let follow0 = null;
      const lot0 = deps.followThrough !== false ? await lotFor(supabase, email, prior, deps) : null;
      if (lot0) {
        try { follow0 = await (deps.closingFollowThrough || closingFollowThrough)(supabase, { propertyId: lot0, communityId: email.community_id, deps }); }
        catch (e) { follow0 = { errors: [short(e.message, 200)] }; }
      }
      const chk = await checkAgainstRecords(supabase, email, existing.body_text, { records: prior, deps });
      if (!chk.issues.length) {
        let review0 = null;
        if (deps.selfReview !== false) {
          try { review0 = await (deps.selfReview || reeseSelfReview)(supabase, { email, draftId: existing.id, requester, deps }); }
          catch (e) { review0 = { ok: false, error: short(e.message, 200) }; }
        }
        return finish({ ok: true, path: 'resumed', resumed: true, follow_through: follow0, needs_reply: { decision: need.decision, reason: need.reason, corrections: (need.corrections || []).length }, held: true, draft_queue_id: existing.id, review: review0,
          note: 'Resumed from the held draft an earlier run left (consistent with the records); nothing was drafted or prepared twice.' });
      }
      await recordRejection(supabase, { email, draftId: existing.id, issues: chk.issues, deps });
      existing.rejected = chk.issues;
    }
  }
  const firstName = short(String(email.sender_name || '').split(/[\s,]+/)[0], 30) || null;
  const guidance = need.decision === 'outstanding'
    ? `\n\nDO THE WORK FIRST, then reply ONCE, SHORT AND PLAIN (about five lines): what is done and what is still open and with whom. Name records the way a person would (the property address, the check number and amount, "the resale certificate"), NEVER by a system id. Say only what the records show: a document's type is the type it was filed as; a document you filed in this run is "filed", never "already on file"; a check's split is the one the packet or the memo states. A check payable to Bedrock is Bedrock's management transfer fee: say it goes to Bedrock's own receipt handling, never the owner's account.${existing && existing.rejected ? ` Your earlier held reply was rejected: ${existing.rejected.map((i) => short(i, 200)).join('; ')}.` : ''}${(need.corrections || []).length ? ` An earlier reply in this thread said: ${need.corrections.map((c) => `"${short(c.claim, 240)}"`).join('; ')}. The records do not show that: say plainly what the records show.` : ''}`
    : `\n\nDO NOT DRAFT A REPLY: ${need.decision.replace(/_/g, ' ')} (${need.reason}). Do only the work that is still outstanding (file, prepare, record for approval, hand to Kat, track).`;

  // Reese's engine on the message, with her tools. Her own sends inside the run are held (reply_to_message honors the
  // backlog guard); the engine's draft is never sent by this function.
  const workDeps = { ...(deps.workDeps || {}), backlogInbound: email };
  let draft = null; let path = 'inbox_answer';
  const IA = deps.inboxAnswer || require('./inbox_answer');
  const who = await IA.senderPrincipal(supabase, email);
  if (!who.error) {
    let base = email.body_full || email.body_preview || '';
    try { base = require('../community/amanda_staff_assist').requestTextFrom(email) || base; } catch (_) { /* the body */ }
    draft = await IA.answerInbound({ supabase, persona: PERSONA, email, text: `${base}${guidance}`, deps: { ...(deps.answerDeps || {}), dryRun: !!deps.dryRun, workDeps } });
  } else if (requester && requester.principal) {
    // Mail from outside Bedrock (a title company): the person who asked supplies the principal.
    path = 'answer_engine';
    const E = deps.answerEngine || require('./answer_engine');
    const TC = require('./thread_context');
    const thread = deps.thread || await TC.loadThread(supabase, email, { persona: PERSONA });
    const anthropic = deps.anthropic !== undefined ? deps.anthropic : (process.env.ANTHROPIC_API_KEY ? new (require('../ai/anthropic'))({ apiKey: process.env.ANTHROPIC_API_KEY }) : null);
    const r = await E.answer({ supabase, anthropic, persona: PERSONA, principal: requester.principal, asker: { kind: requester.kind || 'staff', email: requester.email || null, name: requester.name || null },
      question: `Subject: ${email.subject || ''}\nHISTORICAL MAIL (received ${String(email.received_at || '').slice(0, 10)}, before your mailbox was connected). Work what it asks with your tools; your reply will be held for review.\n${email.body_full || email.body_preview || ''}${guidance}`,
      thread: thread.messages || [], channel: 'email', deps: { dryRun: !!deps.dryRun, threadText: TC.renderThread(thread, { email }), sourceEmail: email, sourceMessageId: email.id, threadSources: (thread.attachment_sources || []).slice(0, 3), workDeps } });
    draft = r && r.ok && String(r.answer || '').trim() ? { body: String(r.answer).trim(), evidence: require('./inbox_answer').evidenceText(r), cc: [], answer_engine: { work: r.work || null, work_steps: r.work_steps || [] }, work_records: r.work_records || {} } : null;
  } else {
    return finish({ ok: false, error: 'requester_principal_required', detail: 'Mail from outside Bedrock is worked under the principal of the person who asks for it.' });
  }

  let records = mergeRecords(draft && draft.work_records, draft && draft.answer_engine && draft.answer_engine.request ? { objective_ids: [draft.answer_engine.request.objective_id].filter(Boolean) } : {});
  // The work request the engine opened carries every record its tools touched (lib/team/work_requests linkRecords).
  const reqId = draft && draft.answer_engine && draft.answer_engine.request && draft.answer_engine.request.objective_id;
  if (reqId && !deps.dryRun) {
    const { data: ro } = await supabase.from('objectives').select('subject_refs').eq('id', reqId).maybeSingle();
    const rr = ro && ro.subject_refs && ro.subject_refs.request && ro.subject_refs.request.records;
    if (rr) records = mergeRecords(records, Object.fromEntries(Object.entries(rr).filter(([, v]) => Array.isArray(v))));
  }
  // What the records say is owed on the lot is done whatever the run chose (receipts prepared, Kat asked once).
  let follow = null;
  const lot = !deps.dryRun && deps.followThrough !== false ? await lotFor(supabase, email, mergeRecords(records, (existing && existing.policy && existing.policy.backlog && existing.policy.backlog.records) || {}), deps) : null;
  if (lot) {
    try { follow = await (deps.closingFollowThrough || closingFollowThrough)(supabase, { propertyId: lot, communityId: email.community_id, deps }); }
    catch (e) { follow = { errors: [short(e.message, 200)] }; }
  }
  let held = null;
  // GROUNDING (lib/team/closing_reply): the draft is checked against the records of the lot, deterministically. A draft
  // that contradicts them (a stated split called unknown, a document type the records do not show, "already on file"
  // for a document filed today, raw ids, too long) is rejected and redrafted from the facts alone.
  let grounding = null;
  if (need.decision === 'outstanding' && !deps.dryRun && ((draft && String(draft.body || '').trim()) || (existing && existing.rejected))) {
    const CR = deps.closingReply || require('./closing_reply');
    const chk = await checkAgainstRecords(supabase, email, (draft && draft.body) || '', { runStartedAt, records: mergeRecords(records, (existing && existing.policy && existing.policy.backlog && existing.policy.backlog.records) || {}), deps });
    grounding = { issues: chk.issues, redrafted: false };
    if (chk.facts) {
      records = mergeRecords(records, chk.facts.records);
      if (chk.issues.length || !(draft && String(draft.body || '').trim())) {
        const rendered = CR.renderReply(chk.facts, { firstName });
        const again = rendered ? CR.draftIssues(rendered, chk.facts, { staff: INTERNAL.test(norm(email.sender_email)) }) : ['nothing_to_render'];
        if (rendered && !again.length) {
          draft = { ...(draft || {}), body: rendered, cc: (draft && draft.cc) || [], evidence: [draft && draft.evidence, chk.facts.evidence].filter(Boolean).join('\n') };
          grounding.redrafted = true;
        } else grounding.unresolved = again;
      } else draft = { ...draft, evidence: [draft.evidence, chk.facts.evidence].filter(Boolean).join('\n') };
    }
  }
  // Only an outstanding matter gets a reply (no unnecessary or duplicate replies on older email).
  if (draft && String(draft.body || '').trim() && need.decision === 'outstanding') {
    held = await holdIfBacklog(supabase, email, { body: draft.body, persona: PERSONA, cc: draft.cc || [], evidence: draft.evidence || '' }, { ...deps, records });
    // A draft the records could not ground stays held with Reese's rejection recorded (a person sees why).
    if (held && held.draft_queue_id && grounding && grounding.issues.length && !grounding.redrafted) await recordRejection(supabase, { email, draftId: held.draft_queue_id, issues: grounding.issues, deps });
  }
  // Reese's own review of the held draft, by her engine (circumstances, what happened since, her authority). It records
  // the review only when she finds the reply appropriate; otherwise the reasons stay on the review item.
  let reviewOut = null;
  if (held && held.draft_queue_id && !deps.dryRun && deps.selfReview !== false) {
    try { reviewOut = await (deps.selfReview || reeseSelfReview)(supabase, { email, draftId: held.draft_queue_id, requester, deps }); }
    catch (e) { reviewOut = { ok: false, error: short(e.message, 200) }; }
  }
  return finish({ ok: true, path, grounding, follow_through: follow, needs_reply: { decision: need.decision, reason: need.reason, corrections: (need.corrections || []).length }, held: !!held, draft_queue_id: held && held.draft_queue_id, reasons: held && held.reasons, work: draft && draft.answer_engine ? { status: draft.answer_engine.work && draft.answer_engine.work.status, steps: (draft.answer_engine.work_steps || []).map((s) => ({ tool: s.tool, ok: s.ok })) } : null, records, review: reviewOut,
    note: need.decision !== 'outstanding' ? `No reply: ${need.decision.replace(/_/g, ' ')} (${need.reason}). The work it asks was done where still outstanding.` : draft ? 'Nothing was sent. The reply is a held draft: Reese records her review, Amanda verifies the evidence, and only then can it go (a reply outside Bedrock always waits for a person).' : 'Reese worked the message; no reply was drafted.' });

  async function finish(out) {
    if (review && !deps.dryRun) {
      try {
        const { data: cur } = await supabase.from('objectives').select('subject_refs').eq('id', review.id).maybeSingle();
        const refs = (cur && cur.subject_refs) || {};
        await supabase.from('objectives').update({ subject_refs: { ...refs, backlog_run: { ...(refs.backlog_run || {}), id: runId, status: out.ok ? 'done' : 'failed', finished_at: new Date().toISOString(), draft_queue_id: out.draft_queue_id || null, error: out.error || null, decision: (out.needs_reply && out.needs_reply.decision) || null, rule: NEEDS_REPLY_RULE, draft_rule: DRAFT_RULE },
          ...(out.ok ? {} : { blocker: { what: `the backlog run did not finish: ${out.error}`, why: short(out.detail || out.error, 300), needs: 'a person (Work this item) or the cause fixed', at: new Date().toISOString() } }) },
          next_action: out.draft_queue_id ? `Held reply ${String(out.draft_queue_id).slice(0, 8)}: Reese's review, then Amanda verifies and releases (a reply outside Bedrock goes to a person).` : undefined, last_activity_at: new Date().toISOString() }).eq('id', review.id);
        await supabase.from('objective_events').insert({ objective_id: review.id, actor: PERSONA, kind: 'note', summary: short(`Backlog run ${runId.slice(0, 8)} (${provenanceOf(deps)}): ${out.ok ? `worked; ${out.draft_queue_id ? `reply held as draft ${out.draft_queue_id}` : 'no reply drafted'}; steps: ${((out.work && out.work.steps) || []).map((s) => `${s.tool}${s.ok ? '' : ' (failed)'}`).join(', ') || 'none'}${out.review ? `; Reese's review ${out.review.reviewed ? 'recorded' : `not recorded (${short(out.review.answer || out.review.error || '', 300)})`}` : ''}` : `not worked: ${out.error}`}`, 2000) });
      } catch (e) { console.warn('[reese_backlog] review item not updated', e.message); }
    }
    return { ...out, email_id: email.id, review_objective_id: review ? review.id : null, dry_run: !!deps.dryRun || undefined };
  }
}

/** Reese's engine reviews her held draft and, when she finds it appropriate, records the review (review_backlog_reply). */
async function reeseSelfReview(supabase, { email, draftId, requester, deps = {} }) {
  const d = await must(supabase.from('outbound_email_drafts').select('id, body_text, to_email, status').eq('id', draftId).maybeSingle(), 'draft');
  if (!d || d.status !== 'draft') return { ok: false, error: 'draft_not_open' };
  const E = deps.answerEngine || require('./answer_engine');
  const principal = requester && requester.principal ? requester.principal : (await require('./inbox_answer').senderPrincipal(supabase, email)).principal;
  if (!principal) return { ok: false, error: 'no_principal' };
  const anthropic = deps.anthropic !== undefined ? deps.anthropic : (process.env.ANTHROPIC_API_KEY ? new (require('../ai/anthropic'))({ apiKey: process.env.ANTHROPIC_API_KEY }) : null);
  const r = await E.answer({ supabase, anthropic, persona: PERSONA, principal, channel: 'app', asker: { kind: 'staff', name: 'Reese (backlog review)' },
    question: `REVIEW YOUR HELD REPLY ON HISTORICAL MAIL (received ${String(email.received_at || '').slice(0, 10)}, before your mailbox was connected; held draft ${draftId}).\nTo: ${d.to_email}\n---\n${short(d.body_text, 3000)}\n---\nCheck the circumstances now: what happened on this matter since the message, whether the reply is still needed and accurate, every completion it states against the records, and whether it is within your authority (routine closings correspondence only: no commitments, payments or figures outside Bedrock). If it is appropriate, call review_backlog_reply with draft_queue_id ${draftId} and your reasons. If not, do not call it and say why.`,
    deps: { dryRun: !!deps.dryRun, sourceEmail: email, sourceMessageId: email.id, workDeps: { ...(deps.workDeps || {}), backlogInbound: email } } });
  return { ok: !!(r && r.ok), reviewed: (r && r.work_steps || []).some((s) => s.tool === 'review_backlog_reply' && s.ok), answer: short(r && r.answer, 600) };
}

/** (a) Reese's own recorded review of one held backlog draft. -> { ok, audit_event_id } */
async function recordReeseReview(supabase, { draftId, circumstances, authority, deps = {} } = {}) {
  if (!UUID.test(String(draftId || ''))) return { ok: false, error: 'draft_queue_id_required' };
  if (short(circumstances, 2000).length < 20) return { ok: false, error: 'circumstances_required', detail: 'Say what you checked: the age of the message, what happened since, whether the reply is still needed and accurate.' };
  if (short(authority, 600).length < 10) return { ok: false, error: 'authority_required', detail: 'Name the authority you send this under.' };
  const d = await must(supabase.from('outbound_email_drafts').select('id, persona, status, body_text, to_email, inbound_email_id, community_id, policy').eq('id', draftId).maybeSingle(), 'draft');
  if (!d) return { ok: false, error: 'draft_not_found' };
  if (!(d.policy && d.policy.backlog && d.policy.backlog.held)) return { ok: false, error: 'not_a_backlog_draft' };
  if (norm(d.persona) !== PERSONA) return { ok: false, error: 'not_reese_draft' };
  if (d.status !== 'draft') return { ok: false, error: `draft_${d.status}` };
  // Her review never passes a draft that contradicts the records or the staff rules (lib/team/closing_reply).
  if (d.inbound_email_id) {
    const inbound = await must(supabase.from('email_messages').select('id, community_id, resolved_property_id, sender_email, conversation_id, subject, body_full, body_preview').eq('id', d.inbound_email_id).maybeSingle(), 'original message');
    if (inbound) {
      const chk = await checkAgainstRecords(supabase, inbound, d.body_text, { records: (d.policy.backlog && d.policy.backlog.records) || {}, deps });
      if (chk.issues.length) {
        const auditId = await recordRejection(supabase, { email: inbound, draftId: d.id, issues: chk.issues, deps });
        return { ok: false, error: 'draft_contradicts_records', issues: chk.issues, audit_event_id: auditId, detail: 'The reply contradicts the records or the staff rules; it is redrafted on the next run, not reviewed.' };
      }
    }
  }
  if (deps.dryRun) return { ok: true, dry_run: true, would: `record Reese's review of draft ${draftId}` };
  const sha = bodySha(d.body_text);
  const id = await auditRow(supabase, { community_id: d.community_id || null, actor_persona: PERSONA, actor_name: 'Reese (AI closings and transfers)', authority_class: 'closing_coordination',
    entity_type: 'outbound_email_drafts', entity_id: d.id, action: 'backlog_reply.reviewed', field: 'status', new_value: { body_sha256: sha, to: d.to_email, external: !!d.policy.backlog.external },
    reason: short(`Reviewed the held reply on historical mail. Circumstances: ${circumstances}. Authority: ${authority}.`, 2000), route: 'lib/team/reese_backlog', record_ownership: 'workpaper',
    evidence: { inbound_email_id: d.inbound_email_id || null, circumstances: short(circumstances, 2000), authority: short(authority, 600), provenance: provenanceOf(deps) },
    idempotency_key: `backlog_review:${d.id}:${sha.slice(0, 24)}`, provenance: provenanceOf(deps) }, deps);
  return { ok: true, audit_event_id: id, body_sha256: sha, next: 'Amanda verifies the evidence before anything is released.' };
}

// The records the run touched, read back NOW, as evidence lines with their identifiers (the completion gate's input).
async function recordsEvidence(supabase, records = {}) {
  const lines = [];
  const ids = (k) => (Array.isArray(records[k]) ? records[k] : []).filter((x) => UUID.test(String(x))).slice(0, 25);
  const read = async (table, cols, list, fmt) => { if (!list.length) return; const rows = await must(supabase.from(table).select(cols).in('id', list), table); for (const r of rows) lines.push(fmt(r)); };
  await read('homeowner_check_receipts', 'id, status, check_number, amount_cents', ids('receipt_ids'), (r) => `receipt ${r.id}: check ${r.check_number || '?'} status ${r.status}`);
  await read('library_documents', 'id, title', ids('library_document_ids'), (r) => `document ${r.id} filed: ${short(r.title, 120)}`);
  await read('ownership_change_proposals', 'id, status, effective_start_date', ids('ownership_proposal_ids'), (r) => `ownership transfer ${r.id}: status ${r.status} (settlement ${r.effective_start_date || '?'})${r.status === 'pending' ? '; prepared, awaiting the owner, not approved' : ''}`);
  await read('home_sales', 'id, status, closing_date', ids('home_sale_ids'), (r) => `home sale ${r.id}: status ${r.status}${r.status === 'closed' ? ' (recorded)' : ''}`);
  await read('objectives', 'id, status, title', ids('objective_ids'), (r) => `work item ${r.id}: ${r.status} (${short(r.title, 100)})`);
  return lines.join('\n');
}

/** (b) Amanda's verification of one held backlog draft through the completion-evidence gate. -> { ok, unverified?, audit_event_id } */
async function amandaVerify(supabase, { draftId, deps = {} } = {}) {
  if (!UUID.test(String(draftId || ''))) return { ok: false, error: 'draft_queue_id_required' };
  const d = await must(supabase.from('outbound_email_drafts').select('id, status, body_text, inbound_email_id, community_id, policy').eq('id', draftId).maybeSingle(), 'draft');
  if (!d) return { ok: false, error: 'draft_not_found' };
  if (!(d.policy && d.policy.backlog && d.policy.backlog.held)) return { ok: false, error: 'not_a_backlog_draft' };
  if (d.status !== 'draft') return { ok: false, error: `draft_${d.status}` };
  const sha = bodySha(d.body_text);
  const review = await latestAudit(supabase, d.id, 'backlog_reply.reviewed', 'reese');
  if (!review || !review.new_value || review.new_value.body_sha256 !== sha) return { ok: false, error: 'reese_review_required', detail: 'Reese has not recorded her review of this exact draft text.' };
  const evidence = await recordsEvidence(supabase, d.policy.backlog.records || {});
  const CC = require('./completion_claims');
  const unverified = CC.unverifiedClaims(d.body_text, evidence);
  if (deps.dryRun) return { ok: !unverified.length, dry_run: true, unverified };
  const id = await auditRow(supabase, { community_id: d.community_id || null, actor_persona: 'amanda', actor_name: 'Amanda (AI COO)', authority_class: 'completion_verification',
    entity_type: 'outbound_email_drafts', entity_id: d.id, action: unverified.length ? 'backlog_reply.verification_failed' : 'backlog_reply.verified', field: 'status',
    new_value: { body_sha256: sha, reese_review_audit_id: review.id, unverified }, reason: unverified.length ? `Completion claims without a record: ${unverified.join('; ')}` : 'Every completion the reply states is backed by a record read back from the database.',
    route: 'lib/team/reese_backlog', record_ownership: 'workpaper', evidence: { records_evidence: short(evidence, 4000), provenance: provenanceOf(deps) },
    idempotency_key: `backlog_verify:${d.id}:${sha.slice(0, 24)}:${unverified.length ? 'fail' : 'ok'}`, provenance: provenanceOf(deps) }, deps);
  return unverified.length ? { ok: false, error: 'unverified_completion_claims', unverified, audit_event_id: id } : { ok: true, audit_event_id: id, evidence };
}

async function latestAudit(supabase, draftId, action, persona) {
  const rows = await must(supabase.from('audit_events').select('id, new_value, created_at, actor_persona').eq('entity_type', 'outbound_email_drafts').eq('entity_id', draftId).eq('action', action).eq('actor_persona', persona).order('created_at', { ascending: false }).limit(1), 'audit events');
  return rows[0] || null;
}

/** Release one held backlog draft: needs (a) and (b) on the same text. A reply outside Bedrock stays for a person. */
async function releaseBacklogReply(supabase, { draftId, deps = {} } = {}) {
  if (!UUID.test(String(draftId || ''))) return { ok: false, error: 'draft_queue_id_required' };
  const d = await must(supabase.from('outbound_email_drafts').select('id, status, body_text, to_email, cc, persona, inbound_email_id, source_email_ref, policy').eq('id', draftId).maybeSingle(), 'draft');
  if (!d) return { ok: false, error: 'draft_not_found' };
  if (!(d.policy && d.policy.backlog && d.policy.backlog.held)) return { ok: false, error: 'not_a_backlog_draft' };
  if (d.status !== 'draft') return { ok: false, error: `draft_${d.status}` };
  const sha = bodySha(d.body_text);
  const review = await latestAudit(supabase, d.id, 'backlog_reply.reviewed', 'reese');
  if (!review || !review.new_value || review.new_value.body_sha256 !== sha) return { ok: false, error: 'reese_review_required', detail: 'No review by Reese of this exact draft text. Nothing was sent.' };
  const verified = await latestAudit(supabase, d.id, 'backlog_reply.verified', 'amanda');
  if (!verified || !verified.new_value || verified.new_value.body_sha256 !== sha || verified.new_value.reese_review_audit_id !== review.id) return { ok: false, error: 'amanda_verification_required', detail: 'Amanda has not verified this exact draft text after Reese\'s review. Nothing was sent.' };
  const external = !!d.policy.backlog.external || !INTERNAL.test(norm(d.to_email)) || String(d.cc || '').split(/[,;]\s*/).filter(Boolean).some((a) => !INTERNAL.test(norm(a)));
  if (external) return { ok: false, error: 'person_required', held: true, detail: 'A reply outside Bedrock on historical mail stays in the Draft Queue for a person, after review and verification. Nothing was sent.' };
  const inboundId = d.inbound_email_id || d.source_email_ref;
  const inbound = await must(supabase.from('email_messages').select('*').eq('id', inboundId).maybeSingle(), 'original message');
  if (!inbound) return { ok: false, error: 'original_message_not_found' };
  // The lot's records as they stand NOW (12/3, 8022: the gate saw only the run's records, which did not show the check
  // with Kat): a draft that no longer matches them is not sent, and the gate reads the same facts the draft rests on.
  if (!deps.dryRun) await settleLot(supabase, d, inbound, deps);
  const now = await releaseEvidence(supabase, d, inbound, deps);
  if (now.issues.length) {
    if (!deps.dryRun) await recordRejection(supabase, { email: inbound, draftId: d.id, issues: now.issues, deps });
    return { ok: false, error: 'draft_contradicts_records', issues: now.issues, detail: 'The reply no longer matches the lot\'s records; Reese redrafts it on her next run. Nothing was sent.' };
  }
  if (deps.dryRun) return { ok: true, dry_run: true, would: `send draft ${d.id} through the internal-send gate` };
  // Mark the message released (with both audit ids) so the guard lets this one reply through the gate.
  const release = { released_at: new Date().toISOString(), released_by: deps.releasedBy || null, draft_queue_id: d.id, reese_review_audit_id: review.id, amanda_verification_audit_id: verified.id, body_sha256: sha, evidence_sha256: now.sha };
  await must(supabase.from('email_messages').update({ extracted: { ...(inbound.extracted || {}), backlog_release: release } }).eq('id', inbound.id).select('id'), 'release mark');
  const evidence = now.text;
  const IR = deps.internalReplies || require('../amanda/internal_replies');
  // Reply-all keeps the original Cc (lib/email/staff_send_rules): the gate reply-alls when this list is all internal.
  const cc = require('../email/staff_send_rules').replyAllRecipients({ inbound, cc: d.cc || '', ownMailbox: inbound.mailbox }).cc;
  const r = await IR.handleInternal({ supabase, inbound: { ...inbound, extracted: { ...(inbound.extracted || {}), backlog_release: release } }, draft: { body: d.body_text, persona: d.persona || PERSONA, cc, work_report: true, evidence: [d.policy.backlog.evidence, evidence].filter(Boolean).join('\n') }, claimSuffix: `backlog:${d.id}`, deps: deps.gateDeps || {} });
  if (!r || r.action !== 'sent') {
    // The gate held it: the message goes back to held (a later release re-runs both checks).
    await supabase.from('email_messages').update({ extracted: { ...(inbound.extracted || {}), backlog_release: null, backlog_release_attempt: { ...release, released_at: null, gate: r && r.action, reasons: (r && r.reasons) || [] } } }).eq('id', inbound.id);
    return { ok: false, error: 'gate_held', action: r && r.action, reasons: (r && r.reasons) || [] };
  }
  try { await require('./held_replies').closeHeld(supabase, { email: inbound, persona: PERSONA, summary: `held backlog reply ${d.id} released after Reese's review and Amanda's verification` }); } catch (_) {}
  return { ok: true, sent: true, draft_queue_id: d.id };
}

/**
 * The evidence a held backlog draft is released on: the run's records read back now, plus the lot's closing facts read
 * now (documents, closing, each check's status and whether it is with Kat). sha fingerprints it: a draft the send gate
 * held is tried again only when these records changed. -> { text, sha, issues }
 */
async function settleLot(supabase, d, inbound, deps = {}) {
  // Reese's own follow-through on the lot before her reply is released (idempotent: a receipt already prepared or
  // already with Kat is not done twice), so the reply is checked against the records as they stand after it.
  if (deps.followThrough === false) return null;
  const lot = await lotFor(supabase, inbound, (d.policy && d.policy.backlog && d.policy.backlog.records) || {}, deps);
  if (!lot) return null;
  try { return await (deps.closingFollowThrough || closingFollowThrough)(supabase, { propertyId: lot, communityId: inbound.community_id, deps }); }
  catch (e) { console.warn('[reese_backlog] release follow-through failed', e.message); return null; }
}

async function releaseEvidence(supabase, d, inbound, deps = {}) {
  const records = (d.policy && d.policy.backlog && d.policy.backlog.records) || {};
  const chk = await checkAgainstRecords(supabase, inbound, d.body_text, { records, deps });
  const text = [await recordsEvidence(supabase, records), chk.facts && chk.facts.evidence].filter(Boolean).join('\n');
  return { text, sha: crypto.createHash('sha256').update(text).digest('hex'), issues: chk.issues };
}

/** Amanda's step: verify, then release. -> the release result, or the verification refusal. */
async function verifyAndRelease(supabase, { draftId, deps = {} } = {}) {
  const v = await amandaVerify(supabase, { draftId, deps });
  if (!v.ok) return v;
  return releaseBacklogReply(supabase, { draftId, deps });
}

// ============================================================================
// WAKE ON DUE (Ed 2026-12-02, on-demand architecture): Reese's closing checklists and the accounting items she handed Kat,
// once their next action comes due. A scheduled job every business hour under the single-runner lease (migration 640,
// lib/scheduler default), only DUE items (bounded reads, never a full scan), at most WAKE_LIMIT items a pass including her
// self-start, and an item runs again only when its state fingerprint changed (a compare-and-set stamp on the item).
// ============================================================================
const WAKE_LIMIT = 5;
const OPEN = ['open', 'waiting_resident', 'waiting_third_party', 'waiting_human'];

// THE ITEM'S STATE FINGERPRINT (Ed 2026-12-02: "no repeated processing of unchanged or blocked assignments"): what the item
// looks like now, from the records. A closing: its checklist (documents, transfer, sale, every check's stage, Kat's items),
// its recorded blocker, and the latest message on its lot. A Kat item: its status, next action and request state. The wake
// runs an item only when the fingerprint differs from the one it last ran on; a blocked item stays skipped until its
// records change.
async function itemFingerprint(supabase, o) {
  const refs = o.subject_refs || {};
  let lastMessage = null;
  if (refs.property_id) {
    const { data } = await supabase.from('email_messages').select('id').eq('resolved_property_id', refs.property_id).order('received_at', { ascending: false }).limit(1);
    lastMessage = data && data[0] ? data[0].id : null;
  }
  const basis = String(o.subject_key || '').startsWith('reese_accounting:')
    ? { status: o.status, next: o.next_action || null, request: refs.request ? refs.request.state : null, blocker: refs.blocker ? refs.blocker.what : null }
    : { checklist: refs.checklist_hash || null, stage: refs.stage || null, blocker: refs.blocker ? refs.blocker.what : null, last_message: lastMessage };
  return crypto.createHash('sha256').update(JSON.stringify(basis)).digest('hex').slice(0, 24);
}

async function wakeDueClosings(supabase, { now = new Date(), limit = WAKE_LIMIT, deps = {}, logger = console, selfStartFirst = true } = {}) {
  const tally = { checked: 0, woken: 0, skipped: 0, unchanged: 0, blocked: 0, errors: [] };
  const budget = Math.max(1, Math.min(Number(limit) || WAKE_LIMIT, 25));
  // Her own backlog and stale checks first (Ed 2026-12-02), inside this pass's lease; they share the pass's budget.
  if (selfStartFirst) { try { tally.self_start = await (deps.selfStart || selfStart)(supabase, { now, deps, logger, leased: true, limit: budget }); } catch (e) { tally.errors.push(`self-start: ${short(e.message, 200)}`); } }
  // Historical ownership corrections the owner asked for (Ed 2026-12-02, lib/team/historical_corrections): each run is
  // idempotent per step (propose, request approval, and after the owner approved, the follow-through). Bounded.
  try {
    const HC = deps.historicalCorrections || require('./historical_corrections');
    const reqs = await HC.dueRequests(supabase, { limit: 5 });
    tally.historical = [];
    for (const r of reqs) { try { const x = await HC.runRequest(supabase, r.id, { provenance: 'teammate_independent', via: 'server' }); tally.historical.push({ id: r.id, stage: x.stage || x.error }); } catch (e) { tally.errors.push(`historical ${r.id}: ${short(e.message, 200)}`); } }
  } catch (e) { tally.errors.push(`historical: ${short(e.message, 200)}`); }
  const left = Math.max(0, budget - ((tally.self_start && tally.self_start.started) || 0));
  if (!left) return tally;
  const nowIso = new Date(now).toISOString();
  const sel = 'id, title, status, owner_persona, community_id, subject_key, subject_refs, next_action, next_action_due';
  // Only what is DUE, bounded: never a full scan.
  const reese = await must(supabase.from('objectives').select(sel).like('subject_key', 'closing:%').eq('owner_persona', PERSONA).in('status', OPEN).lte('next_action_due', nowIso).order('next_action_due', { ascending: true }).limit(20), 'due closings');
  const kat = await must(supabase.from('objectives').select(sel).like('subject_key', 'reese_accounting:%').in('status', OPEN).lte('next_action_due', nowIso).order('next_action_due', { ascending: true }).limit(20), 'due Kat items');
  let ran = 0;
  for (const o of [...reese, ...kat]) {
    if (ran >= left) break;
    tally.checked++;
    const refs = o.subject_refs || {};
    const fp = await itemFingerprint(supabase, o);
    if (refs.wake && refs.wake.fingerprint === fp) { if (refs.blocker) tally.blocked++; else tally.unchanged++; continue; }
    // Claim (objective, fingerprint) once: a second instance or a re-run cannot run it again.
    let c = supabase.from('objectives').update({ subject_refs: { ...refs, wake: { due: o.next_action_due || null, fingerprint: fp, at: nowIso } } }).eq('id', o.id);
    c = refs.wake && refs.wake.fingerprint ? c.eq('subject_refs->wake->>fingerprint', refs.wake.fingerprint) : c.is('subject_refs->wake->>fingerprint', null);
    const claim = await c.select('id');
    if (claim.error) { tally.errors.push(`${o.id}: ${claim.error.message}`); continue; }
    if (!(claim.data || []).length) { tally.skipped++; continue; }
    ran++;
    try {
      const r = await (deps.runReese || runReeseOnItem)(supabase, o, { deps });
      const b = blockerOf(r);
      if (b) {
        await recordBlocker(supabase, o.id, b);
        // The fingerprint it is skipped on includes the blocker it just recorded.
        const { data: cur } = await supabase.from('objectives').select('id, subject_key, status, next_action, subject_refs').eq('id', o.id).maybeSingle();
        if (cur) await supabase.from('objectives').update({ subject_refs: { ...(cur.subject_refs || {}), wake: { ...((cur.subject_refs || {}).wake || {}), fingerprint: await itemFingerprint(supabase, cur) } } }).eq('id', o.id);
        tally.blocked++;
      } else tally.woken++;
    } catch (e) { tally.errors.push(`${o.id}: ${short(e.message, 200)}`); if (logger && logger.warn) logger.warn('[reese_backlog] wake failed', o.id, e.message); }
  }
  return tally;
}

/** PURE: the blocker a run reports, or null (it progressed, or nothing is blocking). */
function blockerOf(r) {
  if (!r || r.ok === false) return { what: 'Reese\'s run did not finish', why: short((r && r.error) || 'engine failed', 300), needs: 'the run to finish (a person can use Work this item)' };
  const w = r.work || {};
  const wrote = (r.work_steps || []).some((s) => s.ok && !s.dry_run && require('./work_tools').TOOLS[s.tool] && require('./work_tools').TOOLS[s.tool].write);
  if (w.status === 'blocked' && w.blocker) return { what: short(w.blocker.what, 300), why: short(w.blocker.why, 300), needs: short(w.blocker.needs, 300) };
  if (w.status === 'needs_info' && (w.missing || []).length) return { what: short(w.missing.map((m) => m.item).join('; '), 300), why: 'information is missing', needs: short(w.missing.map((m) => m.why).filter(Boolean).join('; '), 300) };
  if (!wrote && (r.needs || []).length) return { what: short(r.needs.join('; '), 300), why: 'nothing she can do with her tools until this is resolved', needs: short(r.needs.join('; '), 300) };
  return null;
}

/** A blocked item becomes a recorded blocker on its objective, not a retry loop. */
async function recordBlocker(supabase, objectiveId, b) {
  const { data: o } = await supabase.from('objectives').select('id, subject_refs').eq('id', objectiveId).maybeSingle();
  if (!o) return;
  const prev = (o.subject_refs || {}).blocker;
  if (prev && prev.what === b.what) return;
  const at = new Date().toISOString();
  await supabase.from('objectives').update({ status: 'waiting_third_party', subject_refs: { ...(o.subject_refs || {}), blocker: { ...b, at }, progress: { at, what: `blocker recorded: ${short(b.what, 200)}` } }, last_activity_at: at }).eq('id', o.id);
  await supabase.from('objective_events').insert({ objective_id: o.id, actor: PERSONA, kind: 'status_change', summary: short(`Blocked: ${b.what}. Why: ${b.why}. Needs: ${b.needs}. Reese does not retry until the records change.`, 2000) });
}

/** Reese's engine on one due item, scoped to that association only. */
async function runReeseOnItem(supabase, o, { deps = {} } = {}) {
  const P = require('../lookups/principal');
  const principal = Object.freeze({ kind: 'staff', user_id: 'ai-team:reese', name: 'Reese (scheduled follow-up)', communities: o.community_id ? [o.community_id] : [], properties: 'all', capabilities: Object.freeze(new Set(Object.keys(P.CAPABILITIES))) });
  const anthropic = deps.anthropic !== undefined ? deps.anthropic : (process.env.ANTHROPIC_API_KEY ? new (require('../ai/anthropic'))({ apiKey: process.env.ANTHROPIC_API_KEY }) : null);
  const E = deps.answerEngine || require('./answer_engine');
  const isKat = String(o.subject_key || '').startsWith('reese_accounting:');
  const refs = o.subject_refs || {};
  const lot = refs.lot || (refs.property_id ? { property_id: refs.property_id, account_number: refs.account_number } : null);
  // What the records say is owed on the closing is done first, whatever the engine chooses (receipts, Kat once).
  if (!isKat && refs.property_id && !deps.dryRun) {
    try { await (deps.closingFollowThrough || closingFollowThrough)(supabase, { propertyId: refs.property_id, communityId: o.community_id, deps }); }
    catch (e) { console.warn('[reese_backlog] follow-through failed', o.id, e.message); }
  }
  const r = await E.answer({ supabase, anthropic, persona: PERSONA, principal, channel: 'app', asker: { kind: 'staff', name: 'Reese (scheduled follow-up)' },
    question: `${isKat ? 'The accounting item you handed Kat' : 'Your closing checklist'} came due (${String(o.next_action_due).slice(0, 10)}): ${o.title}.\nNext action on record: ${short(o.next_action, 1200)}\n${lot ? `Lot: property_id ${lot.property_id}${lot.account_number ? `, account ${lot.account_number}` : ''}.` : ''}\nWork it with your tools: refresh the checklist (track_closing), do what is yours (file, prepare, record for approval), and ${isKat ? 'check what Kat has recorded' : 'hand anything for Kat with request_kat_accounting'}. Never approve, post or release anything; report what is still open.`,
    deps: { dryRun: !!deps.dryRun } });
  await supabase.from('objective_events').insert({ objective_id: o.id, actor: PERSONA, kind: 'note', summary: short(`Woke on due ${String(o.next_action_due).slice(0, 16)} (scheduled, single runner): ${r && r.ok ? short(r.answer, 1200) : `not finished: ${(r && r.error) || 'failed'}`}`, 2000) });
  return r;
}


// ============================================================================
// REESE STARTS HER OWN BACKLOG (Ed 2026-12-02: "Reese reviews today's emails and backlog"). No prompt from Amanda or a
// person, and never through the HTTP route or anyone's session: an internal service invocation of the same path, under
// her own identity (audit_events actor_persona 'reese', provenance teammate_independent).
//   when      the reese_closing_due_wake pass (scheduled, single runner, migration 640), and on demand when intake
//             records a new backlog review item for her (held_replies.onBacklogCreated; registered with the job)
//   bounded   at most SELF_START_LIMIT items per pass, one pass at a time (the same lease name as the job)
//   once      per item: a backlog message already worked (backlog_run done or running) is skipped; a stale-check
//             closing is reviewed once per void date (subject_refs.self_start.stale)
//   order     0. backlog items marked high (or critical) priority (Ed 2026-12-02: 8022 first; the priority is data)
//             1. closings whose Association checks passed their void date (check date + 90 days) and that the deposit
//                records (not only Check Receipts) do not show collected, oldest void first, each lot resolved by its
//                identity (association, property_id, account)
//             2. backlog messages: the item's priority (critical, high first), then a sender who followed up (several
//                backlog messages in one conversation), then those with attachments (closing documents), oldest first
// ============================================================================
const SELF_START_LIMIT = 5;
const LEASE_JOB = 'reese_closing_due_wake';
const LEASE_TTL_SEC = 1800;
const VOID_DAYS = 90;
const PRIORITY_RANK = { critical: 0, high: 1, normal: 2, low: 3 };
const ymd = (d) => new Date(d).toISOString().slice(0, 10);
const addDays = (day, n) => new Date(Date.parse(`${String(day).slice(0, 10)}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

/** Reese's own principal for one association (no person's session, nothing outside that association). */
function reesePrincipal(communityId) {
  const P = require('../lookups/principal');
  return Object.freeze({ kind: 'staff', user_id: 'ai-team:reese', name: 'Reese (own work)', communities: communityId ? [communityId] : [], properties: 'all', capabilities: Object.freeze(new Set(Object.keys(P.CAPABILITIES))) });
}

/**
 * Priority 2: Reese's closings with an Association check past its void date (check date + 90 days) that the records do not
 * show deposited. Found from her open closing objectives and their closing packets (a check never registered in Check
 * Receipts included) and from Check Receipts; each check's rung on the status ladder (lib/team/check_ladder) is read from
 * the deposit records with evidence ids and recorded (audit as reese, once per check and rung). A check the deposit
 * records show collected is verified, not stale. Bounded reads.
 */
async function staleCheckClosings(supabase, { now = new Date(), deps = {} } = {}) {
  const today = ymd(now);
  const cutoff = addDays(today, -VOID_DAYS);
  const packets = new Map();
  const rcpts = await must(supabase.from('homeowner_check_receipts').select('id, front_document_id, check_number, amount_cents')
    .in('status', ['scanned', 'matched', 'exception']).lte('check_date', cutoff).eq('extracted->>source', 'closing_packet').order('check_date', { ascending: true }).limit(20), 'stale closing checks');
  for (const r of rcpts) if (r.front_document_id) packets.set(r.front_document_id, true);
  const objs = await must(supabase.from('objectives').select('id, subject_key, subject_refs').eq('owner_persona', PERSONA).in('status', OPEN).like('subject_key', 'closing%:%').order('created_at', { ascending: true }).limit(40), 'Reese closings');
  for (const o of objs) {
    const refs = o.subject_refs || {};
    const ids = String(o.subject_key).startsWith('closing_packet:') ? [String(o.subject_key).slice('closing_packet:'.length)] : (refs.packet_ids || []);
    for (const id of ids) if (UUID.test(String(id))) packets.set(id, true);
  }
  const out = [];
  for (const packetId of [...packets.keys()].slice(0, 30)) {
    const row = await require('../home_sales/closing_packets').loadPacketSubject(supabase, packetId, { withClosing: false });
    const n = (row && row.notes) || {};
    if (!n.property_id || !n.closing_date) continue;   // a packet not matched to its lot is the packet item's work, not this pass
    const lot = (await require('../lookups/lot_identity').identifyProperties(supabase, [n.property_id])).get(n.property_id);
    if (!lot) continue;
    const CP = require('../home_sales/closing_packets');
    const due = (n.checks || []).filter((c) => CP.isAssocCheck(c) && Number(c.amount_cents) > 0 && c.check_date && addDays(c.check_date, VOID_DAYS) <= today);
    if (!due.length) continue;
    const obj = await (deps.refreshClosing || require('./reese_tools').refreshClosingObjective)(supabase, { propertyId: n.property_id, settlementDate: String(n.closing_date).slice(0, 10), wakeReason: 'stale_check' });
    if (!obj || !obj.objective_id) continue;
    for (const c of due) {
      const receipt = (row.receipts || []).find((x) => String(x.check_number || '') === String(c.check_number || '') && Number(x.amount_cents) === Number(c.amount_cents));
      const ladder = await (deps.checkLadder || require('./check_ladder').checkLadder)(supabase, { check: { check_number: c.check_number, amount_cents: c.amount_cents, check_date: c.check_date, packet_document_id: packetId, receipt_id: receipt ? receipt.id : null }, lot });
      await recordCheckStatus(supabase, { objectiveId: obj.objective_id, lot, check: c, ladder, deps });
      if (ladder.collected) continue;   // the deposit records show it reached the bank: verified, not stale
      const cand = { kind: 'stale_check', objective_id: obj.objective_id, void_on: addDays(c.check_date, VOID_DAYS), check_number: c.check_number, amount_cents: c.amount_cents, receipt_id: receipt ? receipt.id : null, registered: !!receipt, community_id: lot.community_id, lot, packet_id: packetId, ladder };
      try { cand.kat = await (deps.referStaleCheck || referStaleCheck)(supabase, cand, { deps }); } catch (e) { cand.kat = { referred: false, error: short(e.message, 200) }; }
      out.push({ kind: 'stale_check', objective_id: obj.objective_id, void_on: addDays(c.check_date, VOID_DAYS), check_number: c.check_number, amount_cents: c.amount_cents, receipt_id: receipt ? receipt.id : null, registered: !!receipt, community_id: lot.community_id, lot, packet_id: packetId, ladder });
    }
  }
  const seen = new Set();
  return out.sort((a, b) => a.void_on.localeCompare(b.void_on)).filter((s) => { const k = `${s.objective_id}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

/** The check's rung, with its evidence ids, on the closing objective and as one audit event as reese (once per rung). */
async function recordCheckStatus(supabase, { objectiveId, lot, check, ladder, deps = {} }) {
  const { data: o } = await supabase.from('objectives').select('id, subject_refs').eq('id', objectiveId).maybeSingle();
  if (!o) return;
  const key = `${check.check_number || '?'}:${check.amount_cents}`;
  const prev = ((o.subject_refs || {}).check_status || {})[key];
  if (prev && prev.rung === ladder.rung) return;
  const evidence = Object.fromEntries(Object.entries(ladder.rungs).map(([r, list]) => [r, list.map((e) => `${e.table}:${e.id}`)]));
  const status = { rung: ladder.rung, collected: ladder.collected, evidence, checked_at: new Date().toISOString() };
  await supabase.from('objectives').update({ subject_refs: { ...(o.subject_refs || {}), check_status: { ...((o.subject_refs || {}).check_status || {}), [key]: status } } }).eq('id', o.id);
  await auditRow(supabase, { community_id: lot.community_id, actor_persona: PERSONA, actor_name: 'Reese (AI closings and transfers), own work', authority_class: 'closing_coordination',
    entity_type: 'objective', entity_id: o.id, action: 'closing.check_status_verified', field: 'check_status', new_value: { check_number: check.check_number || null, amount_cents: check.amount_cents, check_date: check.check_date || null, rung: ladder.rung, collected: ladder.collected, evidence },
    reason: `Check #${check.check_number || '?'} on ${lot.lot_identity}: ${String(ladder.rung || 'not documented').toUpperCase()} from the records (${ladder.note})`, route: 'lib/team/check_ladder', record_ownership: 'workpaper',
    evidence: { provenance: 'teammate_independent', lot: lot.lot_identity }, idempotency_key: `reese_check_status:${o.id}:${key}:${ladder.rung}`, provenance: 'teammate_independent' }, deps);
}

/** Her backlog review items not yet worked, ranked (a high-priority item goes first of all, ahead of the stale checks). */
async function backlogCandidates(supabase) {
  // A backlog item whose release the send gate held was re-recorded as 'held' (12/3, 8022): it is still her backlog item
  // (it carries her backlog run) and is worked again under a new rule like any other.
  const items = (await must(supabase.from('objectives').select('id, priority, community_id, subject_refs').like('subject_key', 'held_reply:reese:%').in('subject_refs->>held_kind', ['backlog', 'held'])
    .in('status', ['open', 'waiting_resident', 'waiting_third_party', 'waiting_human']).order('created_at', { ascending: true }).limit(50), 'backlog review items'))
    .filter((o) => (o.subject_refs || {}).held_kind === 'backlog' || (o.subject_refs || {}).backlog_run);
  const fresh = items.filter((o) => { const run = (o.subject_refs || {}).backlog_run; const cutOff = run && run.status === 'running' && Date.now() - Date.parse(run.started_at || 0) > 30 * 60000;   // interrupted (e.g. a deploy)
    // Decided under an earlier needs-reply rule that a reply was not needed: decided again once under the current rule.
    const redo = run && run.status === 'done' && run.rule !== NEEDS_REPLY_RULE && run.decision !== 'outstanding';
    // A held draft made before the grounding rule: Reese reviews it once against the records (rejected and redrafted, or kept).
    const regrounds = run && run.status === 'done' && run.draft_queue_id && run.draft_rule !== DRAFT_RULE;
    return o.subject_refs && o.subject_refs.email_id && (!run || cutOff || redo || regrounds || !['done', 'running', 'failed'].includes(run.status)); });
  if (!fresh.length) return [];
  const mails = await must(supabase.from('email_messages').select('id, received_at, has_attachments, community_id, conversation_id').in('id', fresh.map((o) => o.subject_refs.email_id)).limit(50), 'backlog messages');
  const byId = new Map(mails.map((m) => [m.id, m]));
  // The sender followed up (more than one backlog message in the same conversation): the more urgent request.
  const perConv = new Map(); for (const m of mails) if (m.conversation_id) perConv.set(m.conversation_id, (perConv.get(m.conversation_id) || 0) + 1);
  const m0 = (o) => byId.get(o.subject_refs.email_id) || {};
  return fresh.map((o) => ({ kind: 'backlog', objective_id: o.id, email_id: o.subject_refs.email_id, community_id: o.community_id || m0(o).community_id || null,
    rank: [PRIORITY_RANK[o.priority] == null ? 2 : PRIORITY_RANK[o.priority], -(perConv.get(m0(o).conversation_id) || 1), m0(o).has_attachments ? 0 : 1, String(m0(o).received_at || '9999')] }))
    .sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1] || a.rank[2] - b.rank[2] || a.rank[3].localeCompare(b.rank[3]));
}

/** The ordered work list (PURE over the two candidate lists). */
// Ed 2026-12-02: the assignment the team marked high priority (8022 Serene Meadow, set by the coordinator as data, never
// named in code) first, then the stale checks by oldest void date, then the rest of the backlog.
function selfStartOrder(stale, backlog, limit = SELF_START_LIMIT) {
  const urgent = backlog.filter((b) => b.rank && b.rank[0] <= PRIORITY_RANK.high);
  const rest = backlog.filter((b) => !(b.rank && b.rank[0] <= PRIORITY_RANK.high));
  return [...urgent, ...stale, ...rest].slice(0, Math.max(0, limit));
}

async function selfStart(supabase, { now = new Date(), limit = SELF_START_LIMIT, deps = {}, logger = console, leased = false } = {}) {
  const tally = { started: 0, skipped: 0, errors: [], items: [] };
  const holder = `reese-self-start:${process.pid}:${Math.random().toString(36).slice(2, 8)}`;
  if (!leased) {
    // One pass at a time across instances: the job's own lease (migration 640). Missing lease functions: run as the job would.
    const got = await supabase.rpc('scheduler_try_lease', { p_job: LEASE_JOB, p_holder: holder, p_ttl_seconds: LEASE_TTL_SEC });
    if (got && got.error && !/scheduler_try_lease|schema cache|does not exist|PGRST202/i.test(`${got.error.message} ${got.error.code}`)) return { ...tally, skipped_pass: `lease check failed: ${got.error.message}` };
    if (got && !got.error && got.data !== true) return { ...tally, skipped_pass: 'another instance holds the lease' };
  }
  try {
    const stale = await staleCheckClosings(supabase, { now, deps });
    const backlog = await backlogCandidates(supabase);
    for (const c of selfStartOrder(stale, backlog, limit)) {
      try {
        const r = c.kind === 'stale_check' ? await runStale(supabase, c, { now, deps }) : await runBacklog(supabase, c, { deps });
        if (r && r.skipped) { tally.skipped++; continue; }
        tally.started++; tally.items.push({ kind: c.kind, objective_id: c.objective_id, ok: !!(r && r.ok !== false) });
      } catch (e) { tally.errors.push(`${c.objective_id}: ${short(e.message, 200)}`); if (logger && logger.warn) logger.warn('[reese_backlog] self-start item failed', c.objective_id, e.message); }
    }
  } finally {
    if (!leased) { try { await supabase.rpc('scheduler_release_lease', { p_job: LEASE_JOB, p_holder: holder }); } catch (_) { /* expires */ } }
  }
  return tally;
}

async function selfAudit(supabase, { c, action, reason, deps = {} }) {
  return auditRow(supabase, { community_id: c.community_id || null, actor_persona: PERSONA, actor_name: 'Reese (AI closings and transfers), own work', authority_class: 'closing_coordination',
    entity_type: 'objective', entity_id: c.objective_id, action, reason, route: 'lib/team/reese_backlog#selfStart', record_ownership: 'workpaper',
    evidence: { kind: c.kind, email_id: c.email_id || null, void_on: c.void_on || null, lot: c.lot ? c.lot.lot_identity : null, provenance: 'teammate_independent', started_by: 'reese (self-start, no person or session)' },
    idempotency_key: `reese_self_start:${c.objective_id}:${c.kind === 'stale_check' ? c.void_on : 'backlog'}`, provenance: 'teammate_independent' }, deps);
}

async function runStale(supabase, c, { now, deps = {} }) {
  const { data: o, error } = await supabase.from('objectives').select('id, title, status, owner_persona, community_id, subject_key, subject_refs, next_action, next_action_due').eq('id', c.objective_id).maybeSingle();
  if (error || !o) return { skipped: true };
  const prev = (o.subject_refs || {}).self_start || {};
  if (prev.stale === c.void_on) return { skipped: true };
  let claim = supabase.from('objectives').update({ subject_refs: { ...(o.subject_refs || {}), self_start: { ...prev, stale: c.void_on, at: new Date(now).toISOString() } } }).eq('id', o.id);
  claim = prev.stale ? claim.eq('subject_refs->self_start->>stale', prev.stale) : claim.is('subject_refs->self_start', null);
  const got = await claim.select('id');
  if (got.error || !(got.data || []).length) return { skipped: true };
  await selfAudit(supabase, { c, action: 'closing.stale_check_review_started', reason: `Reese started her own review of ${c.lot.lot_identity}: check #${c.check_number || '?'} passed its void date ${c.void_on}; no deposit evidence located, deposit not established either way.`, deps });
  return (deps.runReese || runReeseOnItem)(supabase, { ...o, next_action: `STALE CHECK: check #${c.check_number || '?'} ($${(Number(c.amount_cents || 0) / 100).toFixed(2)}${c.receipt_id ? `, receipt ${c.receipt_id}` : ', never registered in Check Receipts'}) passed its void date ${c.void_on}. Status from the records: ${String((c.ladder && c.ladder.rung) || 'not documented').toUpperCase()}; no deposit evidence located, deposit not established either way (Kat is investigating the combined deposits and the deposit detail). Track Kat's finding and, if a replacement is needed, the replacement. Never say the check was not deposited. ${o.next_action || ''}` }, { deps });
}

async function runBacklog(supabase, c, { deps = {} }) {
  await selfAudit(supabase, { c, action: 'backlog.self_started', reason: `Reese started her own review of backlog message ${c.email_id} (no prompt from a person).`, deps });
  const requester = { kind: 'staff', email: null, name: 'Reese (own work)', principal: reesePrincipal(c.community_id) };
  const r = await (deps.workBacklog || workBacklogItem)(supabase, { emailId: c.email_id, requester, deps: { ...(deps.backlogDeps || {}) } });
  return r && r.error === 'already_running' ? { skipped: true } : r;
}

// On demand: intake recorded a new backlog review item. Single flight: one pass at a time in this process (a burst of
// new items, e.g. a newly connected mailbox's first sync, coalesces into at most one more pass), each pass bounded and
// under the job's lease across instances. Anything left waits for the scheduled pass.
let intakePass = null; let intakeAgain = false;
function selfStartOnIntake(supabase, { logger = console, deps = {} } = {}) {
  if (intakePass) { intakeAgain = true; return intakePass; }
  intakePass = (async () => {
    let loops = 0;
    do { intakeAgain = false; loops++; try { await selfStart(supabase, { logger, deps }); } catch (e) { if (logger && logger.warn) logger.warn('[reese_backlog] intake self-start failed', e.message); } }
    while (intakeAgain && loops < 2);
  })().finally(() => { intakePass = null; });
  return intakePass;
}

// ============================================================================
// AMANDA'S RELEASE PASS (Ed 2026-12-02: "Routine authorized work goes out without a person"): inside her oversight sweep. A
// held backlog reply to Bedrock staff whose CURRENT text Reese reviewed (her recorded review) goes through
// verifyAndRelease: Amanda's completion-evidence gate (recorded as actor_persona amanda), then the internal-send gate
// (routine internal correspondence, migration 631), every check re-run. Held for a person, never sent here: a reply
// outside Bedrock on historical mail (verified, then left for a person), and a draft the send gate held once. Bounded.
// ============================================================================
const RELEASE_LIMIT = 5;
async function amandaReleasePass(supabase, { limit = RELEASE_LIMIT, deps = {} } = {}) {
  const tally = { checked: 0, released: 0, refused: 0, waiting_review: 0, person: 0, errors: [] };
  const drafts = await must(supabase.from('outbound_email_drafts').select('id, status, body_text, to_email, cc, persona, inbound_email_id, source_email_ref, policy')
    .eq('status', 'draft').eq('persona', PERSONA).eq('policy->backlog->>held', 'true').order('created_at', { ascending: true }).limit(25), 'held backlog drafts');
  let acted = 0;
  for (const d of drafts) {
    if (acted >= limit) break;
    tally.checked++;
    try {
      const sha = bodySha(d.body_text);
      let review = await latestAudit(supabase, d.id, 'backlog_reply.reviewed', PERSONA);
      if (!review || !review.new_value || review.new_value.body_sha256 !== sha) {
        // Amanda follows up ONCE per draft text (12/3, 8022: the redrafted reply sat with no review recorded, and nothing
        // asked Reese again): Reese's own review runs on this exact text; the attempt is stamped on the draft so the same
        // text is never asked twice. Her review still decides (and still rejects a draft that contradicts the records).
        const asked = d.policy && d.policy.backlog && d.policy.backlog.review_requested;
        if ((asked && asked.body_sha256 === sha) || acted >= limit) { tally.waiting_review++; continue; }
        acted++;
        await supabase.from('outbound_email_drafts').update({ policy: { ...(d.policy || {}), backlog: { ...((d.policy && d.policy.backlog) || {}), review_requested: { body_sha256: sha, at: new Date().toISOString(), by: 'amanda' } } } }).eq('id', d.id).eq('status', 'draft');
        const { data: inbound } = await supabase.from('email_messages').select('*').eq('id', d.inbound_email_id || d.source_email_ref).maybeSingle();
        let sr = null;
        if (inbound) { try { sr = await (deps.selfReview || reeseSelfReview)(supabase, { email: inbound, draftId: d.id, requester: null, deps }); } catch (e) { sr = { ok: false, error: short(e.message, 200) }; } }
        tally.review_requested = (tally.review_requested || 0) + 1;
        (tally.review_results = tally.review_results || []).push({ draft_queue_id: d.id, reviewed: !!(sr && sr.reviewed), note: short((sr && (sr.answer || sr.error)) || 'original message not found', 300) });
        review = await latestAudit(supabase, d.id, 'backlog_reply.reviewed', PERSONA);
        if (!review || !review.new_value || review.new_value.body_sha256 !== sha) { tally.waiting_review++; continue; }
      }
      const verified = await latestAudit(supabase, d.id, 'backlog_reply.verified', 'amanda');
      const external = !!d.policy.backlog.external || !INTERNAL.test(norm(d.to_email)) || String(d.cc || '').split(/[,;]\s*/).filter(Boolean).some((a) => !INTERNAL.test(norm(a)));
      if (external && verified && verified.new_value && verified.new_value.body_sha256 === sha) { tally.person++; continue; }
      const failed = await latestAudit(supabase, d.id, 'backlog_reply.verification_failed', 'amanda');
      if (failed && failed.new_value && failed.new_value.body_sha256 === sha) { tally.refused++; continue; }   // Reese corrects the text first
      const { data: m } = await supabase.from('email_messages').select('*').eq('id', d.inbound_email_id || d.source_email_ref).maybeSingle();
      const attempt = m && m.extracted && m.extracted.backlog_release_attempt;
      if (attempt && attempt.draft_queue_id === d.id && attempt.body_sha256 === sha) {
        // The send gate held this text once. It is tried again only when the lot's records changed since (12/3, 8022: the
        // check was handed to Kat after the hold, and nothing ever asked the gate again); otherwise a person decides.
        await settleLot(supabase, d, m, deps);
        const now = await releaseEvidence(supabase, d, m, deps);
        if (!now.issues.length && attempt.evidence_sha256 === now.sha) { tally.person++; continue; }
      }
      acted++;
      const r = await (deps.verifyAndRelease || verifyAndRelease)(supabase, { draftId: d.id, deps: { ...deps, releasedBy: 'amanda (oversight pass, after Reese\'s review and the completion gate)' } });
      if (r.ok && r.sent) tally.released++; else if (r.error === 'person_required') tally.person++; else tally.refused++;
    } catch (e) { tally.errors.push(`${d.id}: ${short(e.message, 200)}`); }
  }
  return tally;
}

// ============================================================================
// AMANDA MONITORS REESE'S OUTCOMES (Ed 2026-12-02: "A successful scheduler run does not mean work was completed"). Per Reese
// item, from the records, never from job runs:
//   overdue_untouched  a closing checklist or Kat hand-off past its due time with no progress since (no document filed,
//                      receipt prepared, Kat request, reply or blocker recorded: subject_refs.progress / the checklist
//                      changing moves the due time)
//   blocked            an item past due on a recorded blocker
//   backlog_untouched  a backlog review item past its due time that Reese has not worked (or whose run failed)
//   wake_not_running   (secondary) no reese_closing_due_wake run in over 2 business hours during business hours
// Each condition is escalated to Ed ONCE (an Amanda item keyed per condition and item; the alert goes only when the item is
// first opened). Bounded reads.
// ============================================================================
async function reeseMonitor(supabase, { now = new Date(), send = null, deps = {} } = {}) {
  const out = { checked: 0, conditions: [], escalated: 0, errors: [] };
  const nowIso = new Date(now).toISOString();
  const sel = 'id, title, status, subject_key, community_id, next_action, next_action_due, subject_refs, created_at';
  const conds = [];
  const items = await must(supabase.from('objectives').select(sel).in('status', OPEN).lte('next_action_due', nowIso).like('subject_key', 'closing:%').eq('owner_persona', PERSONA).order('next_action_due', { ascending: true }).limit(30), 'Reese closings due');
  const kat = await must(supabase.from('objectives').select(sel).in('status', OPEN).lte('next_action_due', nowIso).like('subject_key', 'reese_accounting:%').order('next_action_due', { ascending: true }).limit(20), 'Reese Kat items due');
  for (const o of [...items, ...kat]) {
    out.checked++;
    const refs = o.subject_refs || {};
    const due = String(o.next_action_due);
    const progressed = refs.progress && refs.progress.at && refs.progress.at >= due;
    if (refs.blocker) conds.push({ cond: 'blocked', o, key: `${o.id}:${short(refs.blocker.what, 60)}`, detail: `blocked since ${String(refs.blocker.at || '').slice(0, 16)}: ${refs.blocker.what} (needs: ${refs.blocker.needs || 'not stated'})` });
    else if (!progressed) conds.push({ cond: 'overdue_untouched', o, key: `${o.id}:${due}`, detail: `due ${due.slice(0, 16)} and no progress recorded since (next: ${short(o.next_action, 300)})` });
  }
  const backlog = await must(supabase.from('objectives').select(sel).in('status', OPEN).like('subject_key', 'held_reply:reese:%').eq('subject_refs->>held_kind', 'backlog').lte('next_action_due', nowIso).order('next_action_due', { ascending: true }).limit(30), 'Reese backlog due');
  for (const o of backlog) {
    out.checked++;
    const run = (o.subject_refs || {}).backlog_run;
    if (!run || run.status === 'failed') conds.push({ cond: 'backlog_untouched', o, key: `${o.id}`, detail: run ? `Reese's run failed: ${run.error || 'unknown'}` : `due ${String(o.next_action_due).slice(0, 16)} and not worked` });
  }
  // Secondary: the wake job itself, during business hours.
  try {
    const BD = require('./business_days');
    if (BD.isBusinessDay(now)) {
      const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: 'numeric', hour12: false }).format(now));
      if (hour >= 10 && hour <= 17) {
        const { data: runs } = await supabase.from('cron_runs').select('started_at').eq('job_name', 'reese_closing_due_wake').order('started_at', { ascending: false }).limit(1);
        const last = runs && runs[0] ? Date.parse(runs[0].started_at) : 0;
        if (Date.now() - last > 2 * 3600e3 && new Date(now).getTime() - last > 2 * 3600e3) conds.push({ cond: 'wake_not_running', o: null, key: ymd(now), detail: last ? `last run ${new Date(last).toISOString().slice(0, 16)}` : 'no run recorded (is reese_closing_due_wake in SCHEDULER_ENABLED?)' });
      }
    }
  } catch (e) { out.errors.push(`wake check: ${e.message}`); }

  const R = require('../amanda/request');
  const fresh = [];
  for (const c of conds.slice(0, 40)) {
    const subjectKey = `reese_monitor:${c.cond}:${c.key}`;
    const t = await ((deps.attachOrOpen) || R.attachOrOpen)(supabase, { subjectKey, community: c.o && c.o.community_id ? { id: c.o.community_id } : null, domain: 'ops',
      title: `Reese ${c.cond.replace(/_/g, ' ')}: ${c.o ? short(c.o.title, 160) : 'scheduled wake'}`, nextAction: `Amanda raised this to Ed: ${short(c.detail, 600)}`, ownerPersona: 'amanda', accountablePersona: 'amanda', wakeReason: 'human_request', priority: 'high',
      refs: { kind: 'reese_monitor', condition: c.cond, objective_id: c.o ? c.o.id : null, detail: short(c.detail, 1000) } });
    out.conditions.push({ cond: c.cond, objective_id: c.o ? c.o.id : null, monitor_id: t.obj && t.obj.id, new: !!(t.obj && t.obj.created) });
    if (t.obj && t.obj.created) fresh.push({ ...c, monitor_id: t.obj.id });
  }
  if (fresh.length && send) {
    const lines = fresh.map((c) => `- ${c.cond.replace(/_/g, ' ')}: ${c.o ? `${c.o.title} (objective ${c.o.id})` : 'reese_closing_due_wake'}\n  ${c.detail}`);
    try { const r = await send({ subject: `Reese: ${fresh.length} closing item(s) need attention`, text: ['Amanda checked Reese\'s outstanding closing work against the records (not the job runs). Each condition is raised once.', '', ...lines, '', 'Each is an open item on Today (Amanda).'].join('\n') }); if (r && r.ok) out.escalated = fresh.length; }
    catch (e) { out.errors.push(`alert: ${e.message}`); }
  }
  for (const c of fresh) await supabase.from('objective_events').insert({ objective_id: c.monitor_id, actor: 'amanda', kind: 'escalated', summary: short(`Raised to Ed: ${c.detail}`, 2000) });
  return out;
}

/** Progress on a lot's closing (a tool did something): the monitor's "action taken since it came due". */
async function noteProgress(supabase, { propertyId, what }) {
  if (!propertyId) return;
  const { data } = await supabase.from('objectives').select('id, subject_refs').like('subject_key', `closing:${propertyId}:%`).in('status', OPEN).limit(3);
  const at = new Date().toISOString();
  for (const o of data || []) {
    const refs = { ...(o.subject_refs || {}), progress: { at, what: short(what, 300) } };
    if (refs.blocker) delete refs.blocker;   // something changed: the blocker no longer stands as recorded
    await supabase.from('objectives').update({ subject_refs: refs, ...((o.subject_refs || {}).blocker ? { status: 'open' } : {}), last_activity_at: at }).eq('id', o.id);
  }
}


// ============================================================================
// DETERMINISTIC CLOSING FOLLOW-THROUGH (Ed 2026-12-02: "Reese should complete 8022 and ensure all four stale checks are
// referred to Kat for investigation. The absence of deposit evidence does not establish that a check was never
// deposited."). What the records say is owed on a lot is done whatever the model chose to do in a run:
//   * every Association check in a filed closing packet is prepared in Check Receipts (prepare_closing_check_receipts)
//   * the prepared, unrecorded receipts are handed to Kat once (request_kat_accounting), with the Bedrock-payable check
//     named as Bedrock's management transfer fee for Bedrock's own receipt handling, never the owner ledger
//   * the closing checklist is refreshed
// Idempotent: an open Kat item that already names the receipt or the check is never duplicated.
// ============================================================================
const reeseCtx = (communityId, deps = {}) => ({ supabase: null, principal: reesePrincipal(communityId), persona: PERSONA, deps: { ...(deps.workDeps || {}) } });
async function openKatItems(supabase, propertyId) {
  return must(supabase.from('objectives').select('id, title, next_action, subject_refs, status').like('subject_key', `reese_accounting:${propertyId}:%`).in('status', OPEN).limit(20), 'open Kat items');
}
const mentions = (items, needles) => items.some((o) => { const blob = JSON.stringify([o.title, o.next_action, o.subject_refs]); return needles.some((n) => n && blob.includes(String(n))); });

async function closingFollowThrough(supabase, { propertyId, communityId, deps = {} } = {}) {
  const out = { prepared: [], kat_requests: [], errors: [] };
  if (!propertyId) return out;
  // The association is the lot's own (12/3, 8022: the message carried no association, so Kat's hand-off was refused as
  // outside Reese's access and the follow-through recorded only an error).
  const { data: lotRow, error: lotErr } = await supabase.from('properties').select('community_id').eq('id', propertyId).maybeSingle();
  if (lotErr) { out.errors.push(`lot: ${lotErr.message}`); return out; }
  if (lotRow && lotRow.community_id) communityId = lotRow.community_id;
  const run = deps.runWorkTool || require('./work_tools').runWorkTool;
  const ctx = { ...reeseCtx(communityId, deps), supabase };
  const CP = require('../home_sales/closing_packets');
  const docs = await must(supabase.from('library_documents').select('id, extraction_notes').like('extraction_notes', `%"property_id":"${propertyId}"%`).like('extraction_notes', '%"kind":"closing_packet"%').limit(5), 'closing packets');
  for (const d of docs) {
    let n = {}; try { n = JSON.parse(d.extraction_notes || '{}'); } catch (_) { n = {}; }
    const checks = (n.checks || []).filter((c) => Number(c.amount_cents) > 0);
    const assoc = checks.filter((c) => !isBedrockCheck(c) && CP.isAssocCheck(c));
    if (!assoc.length) continue;
    let receipts = await CP.packetReceipts(supabase, d.id);
    if (receipts.length < assoc.length) {
      const r = await run('prepare_closing_check_receipts', ctx, { packet_document_id: d.id });
      if (r && r.ok) { out.prepared.push(d.id); receipts = await CP.packetReceipts(supabase, d.id); } else out.errors.push(`prepare ${d.id}: ${(r && (r.detail || r.error)) || 'failed'}`);
    }
    const open = receipts.filter((x) => ['scanned', 'matched', 'exception'].includes(x.status));
    if (!open.length) continue;
    const items = await openKatItems(supabase, propertyId);
    if (mentions(items, open.map((x) => x.id))) continue;
    const bedrock = checks.filter(isBedrockCheck).map((c) => `check #${c.check_number || '?'} $${(Number(c.amount_cents) / 100).toFixed(2)} payable to Bedrock is Bedrock's management transfer fee: Bedrock's own receipt handling, never the owner ledger`);
    const summary = `Record the closing check(s) from the filed packet ${d.id}: ${open.map((x) => `check #${x.check_number || '?'} $${(Number(x.amount_cents) / 100).toFixed(2)} (receipt ${x.id}, ${x.status})`).join('; ')}`;
    const r = await run('request_kat_accounting', ctx, { property_id: propertyId, summary, receipt_ids: open.map((x) => x.id), document_ids: [d.id],
      treatment: [assoc.map((c) => `#${c.check_number || '?'}: ${c.memo || 'see the packet'}`).join('; '), ...bedrock].join('. ') });
    if (r && r.ok) out.kat_requests.push(r.objective_id); else out.errors.push(`Kat request ${d.id}: ${(r && (r.detail || r.error)) || 'failed'}`);
  }
  try { await require('./reese_tools').refreshClosingObjective(supabase, { propertyId, wakeReason: 'closing_follow_through' }); } catch (e) { out.errors.push(`checklist: ${e.message}`); }
  return out;
}

/** Each stale check is referred to Kat once (Ed 2026-12-02): never "not deposited", only what the records establish. */
async function referStaleCheck(supabase, c, { deps = {} } = {}) {
  const items = await openKatItems(supabase, c.lot.property_id);
  if (mentions(items, [`#${c.check_number}`, c.receipt_id])) return { referred: false, existing: true };
  const ev = c.ladder ? Object.entries(c.ladder.rungs).flatMap(([r, list]) => list.map((e) => `${r}: ${e.table}:${e.id}`)).join('; ') : '';
  const summary = `Investigate check #${c.check_number || '?'} ($${(Number(c.amount_cents || 0) / 100).toFixed(2)}, past its void date ${c.void_on}) on ${c.lot.lot_identity}: no deposit evidence located; deposit not established either way`;
  const run = deps.runWorkTool || require('./work_tools').runWorkTool;
  const r = await run('request_kat_accounting', { ...reeseCtx(c.community_id, deps), supabase }, { property_id: c.lot.property_id, summary,
    receipt_ids: c.receipt_id ? [c.receipt_id] : [], document_ids: c.packet_id ? [c.packet_id] : [],
    treatment: `Status from the records: ${String(c.ladder && c.ladder.rung || 'documented').toUpperCase()}${ev ? ` (${ev})` : ''}. Check the combined deposits and the deposit detail; a check inside a combined deposit does not show by its own amount.`,
    questions: ['Was it deposited as part of a combined deposit (deposit detail)?', 'If it was never deposited, is a replacement needed from the title company?'] });
  return { referred: !!(r && r.ok), objective_id: r && r.objective_id, error: r && !r.ok ? (r.detail || r.error) : undefined };
}

module.exports = { DRAFT_RULE, releaseEvidence, supersedeDraft, openHeldDraft, checkAgainstRecords, NEEDS_REPLY_RULE, closingFollowThrough, referStaleCheck, priorEvidence, recordCheckStatus, selfStart, selfStartOnIntake, selfStartOrder, staleCheckClosings, backlogCandidates, amandaReleasePass, reeseMonitor, noteProgress, itemFingerprint, blockerOf, recordBlocker, reesePrincipal, SELF_START_LIMIT, RELEASE_LIMIT, workBacklogItem, recordReeseReview, amandaVerify, releaseBacklogReply, verifyAndRelease, holdIfBacklog, heldForBacklog, isBacklog, isReleased, bodySha, recordsEvidence, wakeDueClosings, runReeseOnItem, reeseSelfReview, WAKE_LIMIT, HELD_REASON, PERSON_REASON };
