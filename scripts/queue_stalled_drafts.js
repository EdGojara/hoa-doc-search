#!/usr/bin/env node
// ============================================================================
// scripts/queue_stalled_drafts.js  (Ed 2026-12-01: "every draft that requires approval must
// reach the appropriate approval queue. Nothing should silently stall without an assigned
// owner, a deadline and an escalation path.")
// ----------------------------------------------------------------------------
// Finds AI-teammate reply drafts that stalled on the message (email_messages.extracted.draft
// status 'pending', no Draft Queue row, no reply sent since) in the teammates' own mailboxes,
// and queues each one for approval through lib/team/held_replies.queueForApproval: a Draft
// Queue row (threaded reply, status 'draft') plus an owned item with a due time and the
// escalation path. NOTHING IS SENT; each still needs a person's approval.
//
// Scope: inbound rows in the answer-engine teammates' mailboxes (lib/team/capabilities
// inboxPersona) since --since (default 14 days), not dismissed/spam/handled, excluding ACC
// applications (their own decision queue), the external route (staged separately) and
// drafts the internal gate already sent.
//
//   node scripts/queue_stalled_drafts.js                 dry run: counts by teammate
//   node scripts/queue_stalled_drafts.js --apply         queue them
// ============================================================================
require('dotenv').config();
const { createClient } = require('@supabase/supabase-js');

const APPLY = process.argv.includes('--apply');
const sinceArg = (process.argv.find((a) => a.startsWith('--since=')) || '').split('=')[1];
const SINCE = sinceArg || new Date(Date.now() - 14 * 864e5).toISOString();

(async () => {
  const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const Cap = require('../lib/team/capabilities');
  const HR = require('../lib/team/held_replies');
  const IR = require('../lib/amanda/internal_replies');
  const access = require('../lib/email/mailbox_access');
  const boxes = [...access.teammateMailboxes()].filter((m) => Cap.inboxPersona(m));
  const { data, error } = await sb.from('email_messages').select('*').eq('direction', 'inbound').in('mailbox', boxes).gte('received_at', SINCE)
    .in('triage_status', ['new', 'needs_review', 'linked']).order('received_at', { ascending: true }).limit(1000);
  if (error) throw new Error(error.message);
  const out = { since: SINCE, apply: APPLY, scanned: data.length, stalled: 0, by_teammate: {}, results: {}, items: [], sent_items_errors: {} };
  // A reply may have left the teammate's mailbox without a trustEd record (a one-off send): read the teammate's
  // OWN Sent Items (read-only, through the mailbox guard) so a message already answered is never queued again.
  const sentByMailbox = {};
  const gs = require('../lib/email/graph_send');
  const guard = require('../lib/email/mailbox_guard');
  async function sentConversations(mailbox) {
    if (sentByMailbox[mailbox]) return sentByMailbox[mailbox];
    const map = new Map();
    try {
      const token = await gs.getToken();
      let url = `${guard.mailboxUrl(mailbox, 'scripts/queue_stalled_drafts.js')}/mailFolders/sentitems/messages?$top=100&$filter=${encodeURIComponent(`sentDateTime ge ${SINCE}`)}&$select=conversationId,sentDateTime`;
      for (let page = 0; url && page < 10; page++) {
        const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
        const j = await r.json();
        if (!r.ok) throw new Error(`graph ${r.status}`);
        for (const s of j.value || []) { const prev = map.get(s.conversationId); if (!prev || s.sentDateTime > prev) map.set(s.conversationId, s.sentDateTime); }
        url = j['@odata.nextLink'] || null;
      }
    } catch (e) { out.sent_items_errors[mailbox] = e.message; }
    sentByMailbox[mailbox] = map; return map;
  }
  for (const m of data) {
    const x = m.extracted || {}; const d = x.draft;
    if (!d || d.status !== 'pending' || !String(d.body || '').trim()) continue;
    if (m.classification === 'acc_request' || (x.reply_route && x.reply_route.kind === 'external_reply')) continue;
    if (x.amanda_internal && x.amanda_internal.action === 'sent') continue;
    // An automatic reply, bounce or system notice needs no answer: nothing to approve.
    if (IR.AUTO_SUBJECT.test(String(m.subject || '').trim()) || /^(no-?reply|do-?not-?reply|mailer-daemon|postmaster|notifications?)@/i.test(String(m.sender_email || ''))) { out.results.no_reply_needed = (out.results.no_reply_needed || 0) + 1; continue; }
    const lastSent = m.conversation_id ? (await sentConversations(m.mailbox)).get(m.conversation_id) : null;
    if (lastSent && lastSent > m.received_at) { out.results.answered_in_sent_items = (out.results.answered_in_sent_items || 0) + 1; out.items.push({ email_id: m.id, persona: d.persona || Cap.inboxPersona(m.mailbox), received_at: m.received_at, from: m.sender_email, subject: String(m.subject || '').slice(0, 80), action: 'answered_in_sent_items', replied_at: lastSent }); continue; }
    if (out.sent_items_errors[m.mailbox] && APPLY) { out.results.skipped_sent_items_unreadable = (out.results.skipped_sent_items_unreadable || 0) + 1; continue; }
    const persona = d.persona || Cap.inboxPersona(m.mailbox);
    // Internal by the SENDER's address (Ed 2026-12-01): Martha forwarding a homeowner message is staff mail even when
    // the content classifier said 'other'.
    const fromStaff = m.classification === 'internal' || require('../lib/email/recipients').isInternal(m.sender_email);
    const reason = fromStaff
      ? `internal reply held by the send gate: ${((x.amanda_internal && x.amanda_internal.reasons) || ['not sent']).join('; ').slice(0, 300)}`
      : `reply to ${m.sender_email} (outside Bedrock); external mail needs approval`;
    const r = await HR.queueForApproval(sb, { email: m, draft: { subject: d.subject, body: d.body, persona, cc: d.cc || [] }, persona, kind: fromStaff ? 'held' : 'external', reasons: [reason, 'queued by the stalled-draft backfill'], dryRun: !APPLY, createdBy: `${persona} (AI teammate, stalled-draft backfill)` });
    if (r.action === 'already_replied') { out.results[r.action] = (out.results[r.action] || 0) + 1; continue; }
    out.stalled++; out.by_teammate[persona] = (out.by_teammate[persona] || 0) + 1;
    out.results[r.action] = (out.results[r.action] || 0) + 1;
    out.items.push({ email_id: m.id, persona, received_at: m.received_at, from: m.sender_email, subject: String(m.subject || '').slice(0, 80), action: r.action, draft_queue_id: r.draft_queue_id || null, error: r.error || undefined });
  }
  console.log(JSON.stringify(out, null, 2));
})().catch((e) => { console.error(e.message); process.exit(1); });
