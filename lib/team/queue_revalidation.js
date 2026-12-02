// ============================================================================
// lib/team/queue_revalidation.js  (Ed 2026-12-01: "Review all 28 queued drafts using the
// corrected production workflow and the teammates' current authority ... Do not automatically
// send old queued drafts merely because they now qualify as routine. Revalidate their current
// context first.")
// ----------------------------------------------------------------------------
// The OWNING TEAMMATE revalidates each reply waiting in the Draft Queue (outbound_email_drafts,
// status 'draft', prepared by an AI teammate against an inbound message). Run by the scheduler's
// business-day oversight job, never by a person's script. For each item:
//
//   1. reload     the inbound message, the complete thread and the teammate's OWN Sent Items
//   2. handled?   a reply already in Sent Items or on the record since the message, or a newer
//                 message in the conversation that supersedes it  -> category 3 (closed: status
//                 'discarded' with the reason and evidence; the row is kept, never deleted)
//   3. classify   the sender by ADDRESS: a Bedrock staff sender (Martha forwarding a homeowner
//                 message) is internal mail, never "outside Bedrock"; a wrongly labelled row gets an
//                 append-only correcting note (lib/provenance.appendNote)
//   4. fresh text the old text is never sent: the teammate regenerates the reply for the CURRENT
//                 context (internal: the shared answer engine as a dry run; outside mail: the
//                 teammate's drafter from the complete thread)
//   5. the gate   the same gates as live mail: internal -> internal_replies.handleInternal; outside
//                 mail -> handleExternal under the routine-correspondence authority. Each re-runs the
//                 restricted screen, the date check and the send check.
//        sent  -> category 1 (routine, within her authority; the gate's own audit and provenance
//                 teammate_independent; the old queue row is retired by the gate)
//        held  -> category 2 (stays queued with the regenerated text, the specific decision and the
//                 reason; the old row is closed as superseded by the new one)
// Bounded per run. Every outcome is recorded on the queue row (disposition_reason) and on the
// held item (lib/team/held_replies). Kill switch TEAM_QUEUE_REVALIDATION=off.
// ============================================================================
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const MAX_PER_RUN = 15;

function enabled(env = process.env) { return !/^(0|false|off|no|disabled)$/i.test(String(env.TEAM_QUEUE_REVALIDATION || '').trim()); }

/** PURE: the category of a revalidation outcome. */
function categoryOf(outcome) {
  if (outcome === 'sent') return 1;
  if (['held', 'review', 'queued', 'exists'].includes(outcome)) return 2;
  return 3;
}

/** PURE: does this queue row's recorded reason mislabel an internal sender as outside Bedrock? */
function mislabelled(row, inbound) {
  const R = require('../email/recipients');
  return !!(inbound && R.isInternal(inbound.sender_email) && /outside Bedrock/i.test(String(row.draft_reason || '')));
}

async function close(supabase, row, reason, evidence = {}) {
  const now = new Date().toISOString();
  const { error } = await supabase.from('outbound_email_drafts').update({ status: 'discarded', disposition_reason: short(`revalidated by ${row.persona}: ${reason}`, 1000), updated_at: now }).eq('id', row.id).eq('status', 'draft');
  if (error) return { ok: false, error: error.message };
  try { await require('../provenance').appendNote(supabase, { subject_table: 'outbound_email_drafts', subject_id: row.id, provenance: 'teammate_independent', note: `Closed without sending on revalidation by ${row.persona}: ${reason}`, evidence: { ...evidence, revalidated_at: now }, author: `${row.persona} (AI teammate, queue revalidation)` }); } catch (_) {}
  return { ok: true };
}

/** The teammate's fresh reply for the current context. -> { body, subject } | { error } */
async function regenerate(supabase, { row, inbound, persona, internal, deps = {} }) {
  if (deps.regenerate) return deps.regenerate({ row, inbound, persona, internal });
  if (internal) {
    const IA = require('./inbox_answer');
    const d = await IA.answerInbound({ supabase, persona, email: inbound, deps: { dryRun: true } });
    if (!d || !d.draftable || !String(d.body || '').trim()) return { error: 'the answer engine produced no reply' };
    return { body: d.body, subject: d.subject, hold: d.hold || null, evidence: d.evidence || '', careful: !!d.careful, answer_engine: d.answer_engine, cc: d.cc || [] };
  }
  const TC = require('./thread_context');
  const th = await TC.loadThread(supabase, inbound, { persona });
  const sender = String(inbound.sender_email || '').toLowerCase();
  const route = { kind: 'external_reply', to: [sender], cc: [], to_people: [{ address: sender, name: inbound.sender_name || null }], cc_people: [], reason: 'reply to the sender' };
  const d = await require('./external_reply').draftExternal({ persona, email: inbound, route, threadText: TC.renderThread(th, { email: inbound }), notes: '', instruction: { from: 'the teammate', text: `Reply to ${inbound.sender_name || sender}'s latest message, for where the conversation stands now.` } }, deps);
  if (d.degraded) return { error: d.error };
  return { body: d.body, subject: d.subject };
}

/**
 * Revalidate ONE queued item. Never sends old text. -> { draft_id, persona, category, outcome, reason, new_draft_id?, receipt_id? }
 */
async function revalidateOne(supabase, row, { deps = {} } = {}) {
  // deps.dryRun: decide everything (regenerate, run the gates as dry runs), write nothing, send nothing.
  const dry = !!deps.dryRun;
  const closeRow = dry ? async () => ({ ok: true, dry_run: true }) : close;
  const persona = String(row.persona || '').toLowerCase();
  const out = (outcome, reason, extra = {}) => ({ draft_id: row.id, persona, category: categoryOf(outcome), outcome, reason, ...(dry ? { dry_run: true } : {}), ...extra });
  const inboundId = row.inbound_email_id || row.source_email_ref || row.related_id;
  const { data: inbound } = await supabase.from('email_messages').select('*').eq('id', inboundId).maybeSingle();
  if (!inbound) { await closeRow(supabase, row, 'the message it answers is no longer on file', { inbound_id: inboundId }); return out('closed', 'source message missing'); }
  const R = require('../email/recipients');
  const internal = R.isInternal(inbound.sender_email);
  if (mislabelled(row, inbound)) {
    try { await require('../provenance').appendNote(supabase, { subject_table: 'outbound_email_drafts', subject_id: row.id, provenance: 'teammate_independent', note: `Correction: the sender ${inbound.sender_email} is a Bedrock staff member, so this is internal mail, not mail from outside Bedrock as the queue reason said.`, evidence: { sender: inbound.sender_email, classification: inbound.classification }, author: `${persona} (AI teammate, queue revalidation)` }); } catch (_) {}
  }
  // 2. Already handled? The teammate's own Sent Items (a reply sent outside the pipeline counts), the record, or a newer message.
  const IR = require('../amanda/internal_replies');
  const sentSince = deps.sentSince || IR.sentInConversationSince;
  const answered = await sentSince(inbound.mailbox, inbound.conversation_id, inbound.received_at);
  if (answered === true) { await closeRow(supabase, row, 'already handled: a reply is in the mailbox\'s Sent Items for this conversation since the message arrived', { conversation_id: inbound.conversation_id }); return out('closed', 'already handled (Sent Items)'); }
  if (answered === null && !inbound.conversation_id) { /* no conversation to check: fall through to the record check */ }
  const { data: outRows } = await supabase.from('email_messages').select('id, direction, received_at').eq('conversation_id', inbound.conversation_id || '-').gt('received_at', inbound.received_at).limit(20);
  if ((outRows || []).some((m) => m.direction === 'outbound')) { await closeRow(supabase, row, 'already handled: a reply is on the record in this conversation', { conversation_id: inbound.conversation_id }); return out('closed', 'already handled (record)'); }
  const newer = (outRows || []).find((m) => m.direction === 'inbound');
  if (newer) { await closeRow(supabase, row, `superseded: a newer message in the conversation (${newer.id}) is answered on its own`, { newer_message_id: newer.id }); return out('closed', 'superseded by a newer message', { newer_message_id: newer.id }); }
  if (answered === null && inbound.conversation_id) return out('left', 'Sent Items could not be read; left queued, nothing sent');
  // 4. Fresh text for the current context; the old text is never sent.
  let fresh;
  try { fresh = await regenerate(supabase, { row, inbound, persona, internal, deps }); } catch (e) { fresh = { error: e.message }; }
  if (fresh.error) return out('left', `not regenerated (${fresh.error}); left queued, nothing sent`);
  // 5. The live gates decide. The old row is retired first so the gate's own queueing makes the current one.
  await closeRow(supabase, row, 'superseded by a reply regenerated for the current context', { inbound_id: inbound.id });
  const draft = { subject: fresh.subject, body: fresh.body, persona, careful: !!fresh.careful, hold: fresh.hold || null, evidence: fresh.evidence || '', cc: fresh.cc || [], answer_engine: fresh.answer_engine, status: 'pending' };
  let r;
  if (internal) r = await (deps.handleInternal || IR.handleInternal)({ supabase, inbound: { ...inbound, classification: 'internal' }, draft, deps: { ...(deps.gateDeps || {}), ...(dry ? { dryRun: true } : {}) } });
  else if (IR.handleExternal) r = await (deps.handleExternal || IR.handleExternal)({ supabase, inbound, draft, deps: { ...(deps.gateDeps || {}), ...(dry ? { dryRun: true } : {}) } });
  else r = { action: 'review', reasons: ['no routine-correspondence gate'] };
  if (dry) {
    const would = r.action === 'would_send' ? 'sent' : r.action === 'no_reply_needed' ? 'closed' : 'held';
    return out(would, would === 'sent' ? 'routine, within the teammate authority (dry run: would send)' : would === 'closed' ? `no reply needed: ${(r.reasons || []).join('; ')}` : ((r.reasons || []).join('; ') || 'needs approval'), { fresh_subject: fresh.subject || null, fresh_body: (r.body || fresh.body), to: inbound.sender_email, would_reply_all: r.reply_all || false });
  }
  if (r.action === 'sent') return out('sent', 'routine, within the teammate\'s authority; sent by the live gate after revalidation', { receipt_id: (r.result && r.result.receipt_id) || r.receipt_id || null });
  if (r.action === 'no_reply_needed') return out('closed', `no reply needed: ${(r.reasons || []).join('; ')}`);
  // Held, or the gate did not apply: the regenerated reply waits for a person with the gate's reasons.
  const HR = deps.heldReplies || require('./held_replies');
  const q = await HR.queueForApproval(supabase, { email: inbound, draft, persona, kind: 'held', reasons: [`revalidated ${new Date().toISOString().slice(0, 10)}: ${(r.reasons || []).join('; ') || 'needs approval'}`], createdBy: `${persona} (AI teammate, queue revalidation)` });
  return out('held', (r.reasons || []).join('; ') || 'needs approval', { new_draft_id: q.draft_queue_id || null });
}

/** The sweep (business-day oversight job). -> { checked, sent, held, closed, left, items } */
async function sweep(supabase, { deps = {} } = {}) {
  const res = { checked: 0, sent: 0, held: 0, closed: 0, left: 0, items: [], errors: [] };
  if (!enabled()) return { ...res, off: true };
  const { data, error } = await supabase.from('outbound_email_drafts').select('id, persona, status, draft_kind, draft_reason, inbound_email_id, source_email_ref, related_id, created_by, created_at, policy')
    .eq('status', 'draft').in('draft_kind', ['amanda_reply', 'agent_reply']).like('created_by', '%(AI teammate%').order('created_at', { ascending: true }).limit(MAX_PER_RUN * 3);
  if (error) return { ...res, errors: [error.message] };
  // Rows this step queued itself (regenerated replies awaiting a person) are not revalidated again.
  for (const row of (data || []).filter((d) => !(d.policy && d.policy.revalidated_at) && !/queue revalidation/.test(String(d.created_by || ''))).slice(0, MAX_PER_RUN)) {
    res.checked++;
    try {
      const r = await revalidateOne(supabase, row, { deps });
      res.items.push(r);
      res[{ sent: 'sent', held: 'held', closed: 'closed' }[r.outcome] || 'left']++;
      if (r.outcome === 'left') await supabase.from('outbound_email_drafts').update({ policy: { ...(row.policy || {}), revalidated_at: new Date().toISOString(), revalidation: short(r.reason, 300) } }).eq('id', row.id).eq('status', 'draft');
    } catch (e) { res.errors.push(`${row.id}: ${e.message}`); }
  }
  return res;
}

module.exports = { enabled, categoryOf, mislabelled, revalidateOne, sweep, MAX_PER_RUN };
