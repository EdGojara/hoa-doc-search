#!/usr/bin/env node
// ============================================================================
// scripts/backfill_email_recipients.js  (Ed 2026-12-01)
// ----------------------------------------------------------------------------
// Stores the full header (To, Cc, Bcc where visible) as extracted.recipients on
// recent INBOUND email_messages rows that were ingested before ingest kept it
// (lib/email/recipients). Read from Microsoft Graph, one message at a time.
//
// Scope: only mailboxes an AI teammate may read (lib/email/mailbox_access): the
// teammates' own mailboxes and the shared role inboxes. Never a staff personal
// mailbox, Ed's mailbox, Tessa's or the archive. Nothing else on the row changes;
// nothing is sent, classified or drafted.
//
//   node scripts/backfill_email_recipients.js              dry run, last 14 days
//   node scripts/backfill_email_recipients.js --days=30
//   node scripts/backfill_email_recipients.js --apply      write extracted.recipients
// ============================================================================
require('dotenv').config();
const { createClient } = require('@supabase/supabase-js');
const R = require('../lib/email/recipients');
const access = require('../lib/email/mailbox_access');
const gs = require('../lib/email/graph_send');

const args = Object.fromEntries(process.argv.slice(2).map((a) => { const [k, v] = a.replace(/^--/, '').split('='); return [k, v === undefined ? true : v]; }));
const DAYS = Number(args.days || 14);
const APPLY = !!args.apply;

async function headerByImid(mailbox, imid) {
  if (!access.canTeammateRead(null, mailbox)) throw new Error(`mailbox_not_readable_by_teammates: ${mailbox}`);
  const url = `${require('../lib/email/mailbox_guard').mailboxUrl(mailbox, 'scripts/backfill_email_recipients.js')}/messages?$filter=${encodeURIComponent(`internetMessageId eq '${String(imid).replace(/'/g, "''")}'`)}&$select=toRecipients,ccRecipients,bccRecipients&$top=1`;
  const token = await gs.getToken();
  const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok) throw new Error(`graph ${r.status}`);
  const j = await r.json();
  if (!j.value || !j.value[0]) throw new Error('not found in the mailbox');
  return R.fromGraph(j.value[0]);
}

(async () => {
  const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const readable = [...access.teammateMailboxes(), ...access.SHARED_ROLE_INBOXES];
  const since = new Date(Date.now() - DAYS * 864e5).toISOString();
  const out = { scanned: 0, already: 0, updated: 0, would_update: 0, with_cc: 0, with_external: 0, failed: 0, errors: [] };
  for (let from = 0; ; from += 500) {
    const { data, error } = await sb.from('email_messages').select('id, mailbox, graph_id, internet_message_id, recipients_full:extracted->recipients').eq('direction', 'inbound').in('mailbox', readable).gte('received_at', since).order('received_at', { ascending: false }).range(from, from + 499);
    if (error) throw new Error(error.message);
    for (const m of data || []) {
      out.scanned++;
      if (m.recipients_full && Array.isArray(m.recipients_full.to)) { out.already++; continue; }
      let rec = null;
      try { rec = m.graph_id ? await R.fetchFor(m.mailbox, m.graph_id).catch(() => null) : null; if (!rec && m.internet_message_id) rec = await headerByImid(m.mailbox, m.internet_message_id); if (!rec) throw new Error('no graph id'); }
      catch (e) { out.failed++; if (out.errors.length < 10) out.errors.push(`${m.id}: ${e.message}`); continue; }
      if (rec.cc.length) out.with_cc++;
      if (R.externals(rec, { mailbox: m.mailbox }).length) out.with_external++;
      if (!APPLY) { out.would_update++; continue; }
      const { data: cur, error: re } = await sb.from('email_messages').select('extracted').eq('id', m.id).maybeSingle();
      if (re || !cur) { out.failed++; continue; }
      const { error: ue } = await sb.from('email_messages').update({ extracted: { ...(cur.extracted || {}), recipients: { ...rec, backfilled_at: new Date().toISOString() } } }).eq('id', m.id);
      if (ue) { out.failed++; if (out.errors.length < 10) out.errors.push(`${m.id}: ${ue.message}`); } else out.updated++;
    }
    if (!data || data.length < 500) break;
  }
  console.log(JSON.stringify({ apply: APPLY, days: DAYS, ...out }, null, 2));
})().catch((e) => { console.error(e.message); process.exit(1); });
