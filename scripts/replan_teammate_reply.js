#!/usr/bin/env node
// ============================================================================
// scripts/replan_teammate_reply.js  (Ed 2026-12-01)
// ----------------------------------------------------------------------------
// Re-runs the reply PLANNING for one stored inbound message through the shared
// teammate modules, as a DRY RUN by default: the full header (read from Graph when
// the row predates extracted.recipients), the complete authorized thread, the
// routing decision (lib/team/reply_route), the duplicate check and, for an
// external route, the external drafter (lib/team/external_reply, deps.dryRun).
//
// A dry run writes nothing and sends nothing. --stage stages the external reply
// in the Draft Queue (still never sends; a person approves it there) and records
// the held item; it refuses when a reply to those people already went out or waits.
//
//   node scripts/replan_teammate_reply.js <email_messages id>            dry run
//   node scripts/replan_teammate_reply.js <id> --no-draft                dry run, no model call
//   node scripts/replan_teammate_reply.js <id> --show-draft              dry run; draft even if a reply exists
//   node scripts/replan_teammate_reply.js <id> --stage                   stage in the Draft Queue
// ============================================================================
require('dotenv').config();
const { createClient } = require('@supabase/supabase-js');

const id = process.argv[2];
const STAGE = process.argv.includes('--stage');
const NO_DRAFT = process.argv.includes('--no-draft');
// Dry run only: show what the teammate would draft even though a reply already exists (nothing is staged).
const SHOW = process.argv.includes('--show-draft') && !STAGE;
if (!id) { console.error('usage: replan_teammate_reply.js <email id> [--no-draft] [--stage]'); process.exit(2); }

(async () => {
  const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const { data: m, error } = await sb.from('email_messages').select('*').eq('id', id).maybeSingle();
  if (error || !m) throw new Error(error ? error.message : 'message not found');
  const persona = require('../lib/team/capabilities').inboxPersona(m.mailbox);
  if (!persona) throw new Error(`${m.mailbox} is not an AI teammate mailbox`);
  const R = require('../lib/email/recipients');
  let header = R.ofRow(m); let headerSource = header.complete ? 'stored (extracted.recipients)' : 'To only';
  if (!header.complete && m.graph_id) {
    try { header = await R.fetchFor(m.mailbox, m.graph_id); headerSource = 'read from Graph now (not written in a dry run)'; } catch (e) { headerSource = `To only (Graph read failed: ${e.message})`; }
  }
  const email = { ...m, extracted: { ...(m.extracted || {}), recipients: header } };
  const TC = require('../lib/team/thread_context');
  const thread = await TC.loadThread(sb, email, { persona });
  const route = require('../lib/team/reply_route').decideRoute({ email, persona, thread });
  const XR = require('../lib/team/external_reply');
  const out = { email_id: m.id, mailbox: m.mailbox, persona, subject: m.subject, received_at: m.received_at, header_source: headerSource,
    header: { to: header.to.map((p) => p.address), cc: header.cc.map((p) => p.address) },
    thread: { stored_messages: thread.messages.length, quoted_messages: thread.current.quoted.length, protected_rows_dropped: thread.dropped_unreadable || 0, quoted_senders: thread.current.quoted.map((q) => `${(q.from && (q.from.name || q.from.address)) || '?'} (${q.sent || 'no date'})`) },
    route: { kind: route.kind, to: route.to, cc: route.cc, instruction: route.instruction, reason: route.reason } };
  if (route.kind === 'external_reply') {
    out.existing_reply = await XR.existingReply(sb, { email, route, persona });
    if (out.existing_reply && !SHOW) out.outcome = `no new reply: ${out.existing_reply.kind} (${out.existing_reply.id})`;
    else if (NO_DRAFT) out.outcome = 'would draft and stage (skipped: --no-draft)';
    else {
      const notes = m.extracted && m.extracted.draft ? `Internal draft: ${String(m.extracted.draft.body || '').slice(0, 3000)}` : '';
      const r = await XR.prepareExternalReply({ supabase: sb, persona, email, route, thread, notes, instructionText: require('../lib/community/amanda_staff_assist').requestTextFrom(m), deps: { dryRun: !STAGE, ignoreExisting: SHOW } });
      out.outcome = r.action; out.reason = r.reason; if (r.draft) out.draft = { to: r.draft.to_email, cc: r.draft.cc, subject: r.draft.subject, body: r.draft.body_text, date_issues: r.draft.policy.date_issues };
      if (r.draft_queue_id) out.draft_queue_id = r.draft_queue_id;
    }
  } else out.outcome = `route ${route.kind}: the teammate's internal path applies`;
  out.dry_run = !STAGE;
  console.log(JSON.stringify(out, null, 2));
})().catch((e) => { console.error(e.message); process.exit(1); });
