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
  const q = await (deps.heldReplies || require('./held_replies')).queueForApproval(supabase, { email: inbound, draft: { body, persona, cc }, persona, kind: 'backlog', reasons, createdBy: `${persona} (AI teammate, backlog review)` });
  if (q && q.draft_queue_id) await stampBacklogDraft(supabase, q.draft_queue_id, { evidence, external, records: deps.records || {}, body });
  return { action: 'review', reasons, draft_queue_id: (q && q.draft_queue_id) || null, queue: q && q.action };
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
  if (review && !deps.dryRun) {
    const prevRun = (review.subject_refs && review.subject_refs.backlog_run) || null;
    let claim = supabase.from('objectives').update({ subject_refs: { ...(review.subject_refs || {}), backlog_run: { id: runId, status: 'running', started_at: new Date().toISOString(), requested_by: requester && (requester.email || requester.name) || null } }, last_activity_at: new Date().toISOString() }).eq('id', review.id);
    claim = prevRun && prevRun.id ? claim.eq('subject_refs->backlog_run->>id', prevRun.id) : claim.is('subject_refs->backlog_run', null);
    const c = await claim.select('id');
    if (c.error) return { ok: false, error: 'claim_failed', detail: c.error.message };
    if (!(c.data || []).length) return { ok: false, error: 'already_running', review_objective_id: review.id };
  }

  // Reese's engine on the message, with her tools. Her own sends inside the run are held (reply_to_message honors the
  // backlog guard); the engine's draft is never sent by this function.
  const workDeps = { ...(deps.workDeps || {}), backlogInbound: email };
  let draft = null; let path = 'inbox_answer';
  const IA = deps.inboxAnswer || require('./inbox_answer');
  const who = await IA.senderPrincipal(supabase, email);
  if (!who.error) {
    draft = await IA.answerInbound({ supabase, persona: PERSONA, email, deps: { ...(deps.answerDeps || {}), dryRun: !!deps.dryRun, workDeps } });
  } else if (requester && requester.principal) {
    // Mail from outside Bedrock (a title company): the person who asked supplies the principal.
    path = 'answer_engine';
    const E = deps.answerEngine || require('./answer_engine');
    const TC = require('./thread_context');
    const thread = deps.thread || await TC.loadThread(supabase, email, { persona: PERSONA });
    const anthropic = deps.anthropic !== undefined ? deps.anthropic : (process.env.ANTHROPIC_API_KEY ? new (require('../ai/anthropic'))({ apiKey: process.env.ANTHROPIC_API_KEY }) : null);
    const r = await E.answer({ supabase, anthropic, persona: PERSONA, principal: requester.principal, asker: { kind: requester.kind || 'staff', email: requester.email || null, name: requester.name || null },
      question: `Subject: ${email.subject || ''}\nHISTORICAL MAIL (received ${String(email.received_at || '').slice(0, 10)}, before your mailbox was connected). Work what it asks with your tools; your reply will be held for review.\n${email.body_full || email.body_preview || ''}`,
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
  let held = null;
  if (draft && String(draft.body || '').trim()) {
    held = await holdIfBacklog(supabase, email, { body: draft.body, persona: PERSONA, cc: draft.cc || [], evidence: draft.evidence || '' }, { ...deps, records });
  }
  // Reese's own review of the held draft, by her engine (circumstances, what happened since, her authority). It records
  // the review only when she finds the reply appropriate; otherwise the reasons stay on the review item.
  let reviewOut = null;
  if (held && held.draft_queue_id && !deps.dryRun && deps.selfReview !== false) {
    try { reviewOut = await (deps.selfReview || reeseSelfReview)(supabase, { email, draftId: held.draft_queue_id, requester, deps }); }
    catch (e) { reviewOut = { ok: false, error: short(e.message, 200) }; }
  }
  return finish({ ok: true, path, held: !!held, draft_queue_id: held && held.draft_queue_id, reasons: held && held.reasons, work: draft && draft.answer_engine ? { status: draft.answer_engine.work && draft.answer_engine.work.status, steps: (draft.answer_engine.work_steps || []).map((s) => ({ tool: s.tool, ok: s.ok })) } : null, records, review: reviewOut,
    note: draft ? 'Nothing was sent. The reply is a held draft: Reese records her review, Amanda verifies the evidence, and only then can it go (a reply outside Bedrock always waits for a person).' : 'Reese worked the message; no reply was drafted.' });

  async function finish(out) {
    if (review && !deps.dryRun) {
      try {
        const { data: cur } = await supabase.from('objectives').select('subject_refs').eq('id', review.id).maybeSingle();
        const refs = (cur && cur.subject_refs) || {};
        await supabase.from('objectives').update({ subject_refs: { ...refs, backlog_run: { ...(refs.backlog_run || {}), id: runId, status: out.ok ? 'done' : 'failed', finished_at: new Date().toISOString(), draft_queue_id: out.draft_queue_id || null, error: out.error || null } },
          next_action: out.draft_queue_id ? `Held reply ${String(out.draft_queue_id).slice(0, 8)}: Reese's review, then Amanda verifies and releases (a reply outside Bedrock goes to a person).` : undefined, last_activity_at: new Date().toISOString() }).eq('id', review.id);
        await supabase.from('objective_events').insert({ objective_id: review.id, actor: PERSONA, kind: 'note', summary: short(`Backlog run ${runId.slice(0, 8)} (${provenanceOf(deps)}): ${out.ok ? `worked; ${out.draft_queue_id ? `reply held as draft ${out.draft_queue_id}` : 'no reply drafted'}; steps: ${((out.work && out.work.steps) || []).map((s) => `${s.tool}${s.ok ? '' : ' (failed)'}`).join(', ') || 'none'}` : `not worked: ${out.error}`}`, 2000) });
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
  if (deps.dryRun) return { ok: true, dry_run: true, would: `send draft ${d.id} through the internal-send gate` };
  // Mark the message released (with both audit ids) so the guard lets this one reply through the gate.
  const release = { released_at: new Date().toISOString(), draft_queue_id: d.id, reese_review_audit_id: review.id, amanda_verification_audit_id: verified.id, body_sha256: sha };
  await must(supabase.from('email_messages').update({ extracted: { ...(inbound.extracted || {}), backlog_release: release } }).eq('id', inbound.id).select('id'), 'release mark');
  const evidence = await recordsEvidence(supabase, d.policy.backlog.records || {});
  const IR = deps.internalReplies || require('../amanda/internal_replies');
  const cc = String(d.cc || '').split(/[,;]\s*/).map(norm).filter(Boolean);
  const r = await IR.handleInternal({ supabase, inbound: { ...inbound, extracted: { ...(inbound.extracted || {}), backlog_release: release } }, draft: { body: d.body_text, persona: d.persona || PERSONA, cc, work_report: true, evidence: [d.policy.backlog.evidence, evidence].filter(Boolean).join('\n') }, claimSuffix: `backlog:${d.id}`, deps: deps.gateDeps || {} });
  if (!r || r.action !== 'sent') {
    // The gate held it: the message goes back to held (a later release re-runs both checks).
    await supabase.from('email_messages').update({ extracted: { ...(inbound.extracted || {}), backlog_release: null, backlog_release_attempt: { ...release, released_at: null, gate: r && r.action, reasons: (r && r.reasons) || [] } } }).eq('id', inbound.id);
    return { ok: false, error: 'gate_held', action: r && r.action, reasons: (r && r.reasons) || [] };
  }
  try { await require('./held_replies').closeHeld(supabase, { email: inbound, persona: PERSONA, summary: `held backlog reply ${d.id} released after Reese's review and Amanda's verification` }); } catch (_) {}
  return { ok: true, sent: true, draft_queue_id: d.id };
}

/** Amanda's step: verify, then release. -> the release result, or the verification refusal. */
async function verifyAndRelease(supabase, { draftId, deps = {} } = {}) {
  const v = await amandaVerify(supabase, { draftId, deps });
  if (!v.ok) return v;
  return releaseBacklogReply(supabase, { draftId, deps });
}

// ============================================================================
// WAKE ON DUE (Ed 2026-12-02, on-demand architecture): Reese's closing checklists and the accounting items she handed Kat,
// once their next action comes due. A scheduled job under the single-runner lease (migration 640, lib/scheduler default),
// bounded (LIMIT), idempotent per objective and due date (a compare-and-set stamp on the item).
// ============================================================================
const WAKE_LIMIT = 15;
const OPEN = ['open', 'waiting_resident', 'waiting_third_party', 'waiting_human'];

async function wakeDueClosings(supabase, { now = new Date(), limit = WAKE_LIMIT, deps = {}, logger = console } = {}) {
  const tally = { checked: 0, woken: 0, skipped: 0, errors: [] };
  const nowIso = new Date(now).toISOString();
  const take = Math.max(1, Math.min(Number(limit) || WAKE_LIMIT, 50));
  const sel = 'id, title, status, owner_persona, community_id, subject_key, subject_refs, next_action, next_action_due';
  const reese = await must(supabase.from('objectives').select(sel).like('subject_key', 'closing:%').eq('owner_persona', PERSONA).in('status', OPEN).lte('next_action_due', nowIso).order('next_action_due', { ascending: true }).limit(take), 'due closings');
  const kat = await must(supabase.from('objectives').select(sel).like('subject_key', 'reese_accounting:%').in('status', OPEN).lte('next_action_due', nowIso).order('next_action_due', { ascending: true }).limit(take), 'due Kat items');
  for (const o of [...reese, ...kat].slice(0, take)) {
    tally.checked++;
    const refs = o.subject_refs || {};
    const due = String(o.next_action_due || '');
    if (!due || (refs.wake && refs.wake.due === due)) { tally.skipped++; continue; }
    // Claim this (objective, due date) once.
    let c = supabase.from('objectives').update({ subject_refs: { ...refs, wake: { due, at: nowIso } }, last_activity_at: nowIso }).eq('id', o.id).eq('next_action_due', due);
    c = refs.wake && refs.wake.due ? c.eq('subject_refs->wake->>due', refs.wake.due) : c.is('subject_refs->wake', null);
    const claim = await c.select('id');
    if (claim.error) { tally.errors.push(`${o.id}: ${claim.error.message}`); continue; }
    if (!(claim.data || []).length) { tally.skipped++; continue; }
    try {
      await (deps.runReese || runReeseOnItem)(supabase, o, { deps });
      tally.woken++;
    } catch (e) { tally.errors.push(`${o.id}: ${short(e.message, 200)}`); if (logger && logger.warn) logger.warn('[reese_backlog] wake failed', o.id, e.message); }
  }
  return tally;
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
  const r = await E.answer({ supabase, anthropic, persona: PERSONA, principal, channel: 'app', asker: { kind: 'staff', name: 'Reese (scheduled follow-up)' },
    question: `${isKat ? 'The accounting item you handed Kat' : 'Your closing checklist'} came due (${String(o.next_action_due).slice(0, 10)}): ${o.title}.\nNext action on record: ${short(o.next_action, 1200)}\n${lot ? `Lot: property_id ${lot.property_id}${lot.account_number ? `, account ${lot.account_number}` : ''}.` : ''}\nWork it with your tools: refresh the checklist (track_closing), do what is yours (file, prepare, record for approval), and ${isKat ? 'check what Kat has recorded' : 'hand anything for Kat with request_kat_accounting'}. Never approve, post or release anything; report what is still open.`,
    deps: { dryRun: !!deps.dryRun } });
  await supabase.from('objective_events').insert({ objective_id: o.id, actor: PERSONA, kind: 'note', summary: short(`Woke on due ${String(o.next_action_due).slice(0, 16)} (scheduled, single runner): ${r && r.ok ? short(r.answer, 1200) : `not finished: ${(r && r.error) || 'failed'}`}`, 2000) });
  return r;
}

module.exports = { workBacklogItem, recordReeseReview, amandaVerify, releaseBacklogReply, verifyAndRelease, holdIfBacklog, heldForBacklog, isBacklog, isReleased, bodySha, recordsEvidence, wakeDueClosings, runReeseOnItem, reeseSelfReview, WAKE_LIMIT, HELD_REASON, PERSON_REASON };
