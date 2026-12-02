#!/usr/bin/env node
// ============================================================================
// scripts/check_teammate_email_workflow.js  (Ed 2026-12-01)
// ----------------------------------------------------------------------------
// READ-ONLY production report that proves the shared teammate email workflow from
// real traffic since a time (default: the last 24 hours):
//
//   header     inbound rows in AI teammate mailboxes with the full header stored
//              (extracted.recipients), how many carry a Cc, how many have external
//              recipients
//   routing    rows routed external_reply, and what the external path did (staged
//              Draft Queue id, already replied, failed)
//   held       held_reply items opened (kind, owner, due, overdue, closed)
//   failures   drafter failures recorded on rows (draft_unreadable and others)
//   long       long messages (body over 8,000 characters) and whether a draft came out
//
//   node scripts/check_teammate_email_workflow.js [--since=2026-12-01T23:00:00Z]
// ============================================================================
require('dotenv').config();
const { createClient } = require('@supabase/supabase-js');

const arg = (k) => { const a = process.argv.find((x) => x.startsWith(`--${k}=`)); return a ? a.split('=').slice(1).join('=') : null; };
const SINCE = arg('since') || new Date(Date.now() - 864e5).toISOString();

(async () => {
  const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const access = require('../lib/email/mailbox_access');
  const R = require('../lib/email/recipients');
  const boxes = [...access.teammateMailboxes(), ...access.SHARED_ROLE_INBOXES];
  const { data: rows, error } = await sb.from('email_messages').select('id, mailbox, sender_email, subject, received_at, classification, triage_status, persona, body_full, extracted').eq('direction', 'inbound').in('mailbox', boxes).gte('received_at', SINCE).order('received_at', { ascending: true }).limit(1000);
  if (error) throw new Error(error.message);
  const rep = { since: SINCE, inbound: rows.length, header_stored: 0, with_cc: 0, with_external: 0, routed_external: [], drafter_failures: [], long_messages: [], gate: {} };
  for (const r of rows) {
    const x = r.extracted || {};
    if (x.recipients && Array.isArray(x.recipients.to)) {
      rep.header_stored++;
      if ((x.recipients.cc || []).length) rep.with_cc++;
      if (R.externals(R.ofRow(r), { mailbox: r.mailbox }).length) rep.with_external++;
    }
    if (x.reply_route && x.reply_route.kind === 'external_reply') rep.routed_external.push({ id: r.id, mailbox: r.mailbox, sender: r.sender_email, subject: r.subject, to: x.reply_route.to, cc: x.reply_route.cc, external_reply: x.external_reply || 'not yet recorded' });
    if ((x.draft_failures || []).length) rep.drafter_failures.push({ id: r.id, mailbox: r.mailbox, subject: r.subject, failures: x.draft_failures.map((f) => `${f.drafter}: ${f.error}`) });
    if (String(r.body_full || '').length > 8000) rep.long_messages.push({ id: r.id, mailbox: r.mailbox, chars: String(r.body_full).length, drafted: !!x.draft, draft_status: x.draft && x.draft.status, failures: (x.draft_failures || []).length });
    if (x.amanda_internal) { const k = x.amanda_internal.action; rep.gate[k] = (rep.gate[k] || 0) + 1; }
  }
  const { data: held, error: he } = await sb.from('objectives').select('id, title, status, owner_persona, priority, next_action_due, subject_refs, created_at, closed_reason').like('subject_key', 'held_reply:%').gte('created_at', SINCE).order('created_at', { ascending: true }).limit(500);
  if (he) throw new Error(he.message);
  rep.held_items = (held || []).map((o) => ({ id: o.id, title: o.title, status: o.status, owner: o.owner_persona, kind: (o.subject_refs || {}).held_kind, due: o.next_action_due, overdue: o.status !== 'resolved' && o.next_action_due && Date.parse(o.next_action_due) < Date.now(), alerted: !!(o.subject_refs || {}).overdue_alerted_at, email_id: (o.subject_refs || {}).email_id, draft_queue_id: (o.subject_refs || {}).draft_queue_id, reasons: ((o.subject_refs || {}).reasons || []).slice(0, 3), closed: o.closed_reason || null }));
  const held_review = rows.filter((r) => r.extracted && r.extracted.amanda_internal && r.extracted.amanda_internal.action === 'review');
  rep.gate_holds_without_item = held_review.filter((r) => !rep.held_items.some((h) => h.email_id === r.id)).map((r) => ({ id: r.id, subject: r.subject, reasons: r.extracted.amanda_internal.reasons }));
  console.log(JSON.stringify(rep, null, 2));
})().catch((e) => { console.error(e.message); process.exit(1); });
