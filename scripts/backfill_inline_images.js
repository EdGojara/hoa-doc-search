#!/usr/bin/env node
// ============================================================================
// scripts/backfill_inline_images.js  (Ed 2026-12-01)
// ----------------------------------------------------------------------------
// Applies the ingest rule for INLINE images (lib/email/graph_ingest mapGraphMessage +
// lib/email/graph_attachments.fetchInlineImages) to recent inbound rows ingested before it:
// a message whose HTML references cid: images and has real inline images (not our signature
// images) is a message WITH attachments: has_attachments true, extracted.inline_images, and the
// images archived (lib/email/archive_attachments). Graph reads go through the mailbox guard;
// only teammate and shared role mailboxes. Nothing is sent, classified or drafted.
//
//   node scripts/backfill_inline_images.js [--days=14] [--ids=a,b]          dry run
//   node scripts/backfill_inline_images.js ... --apply                       write
// ============================================================================
require('dotenv').config();
const { createClient } = require('@supabase/supabase-js');

const arg = (k) => { const a = process.argv.find((x) => x.startsWith(`--${k}=`)); return a ? a.split('=').slice(1).join('=') : null; };
const APPLY = process.argv.includes('--apply');
const DAYS = Number(arg('days') || 14);
const IDS = (arg('ids') || '').split(',').map((s) => s.trim()).filter(Boolean);

(async () => {
  const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const GA = require('../lib/email/graph_attachments');
  const gs = require('../lib/email/graph_send');
  const guard = require('../lib/email/mailbox_guard');
  const access = require('../lib/email/mailbox_access');
  const boxes = [...access.teammateMailboxes(), ...access.SHARED_ROLE_INBOXES];
  let q = sb.from('email_messages').select('id, mailbox, graph_id, has_attachments, extracted, community_id, resolved_property_id, resolved_contact_id, sender_email, received_at').eq('direction', 'inbound').eq('has_attachments', false).in('mailbox', boxes);
  q = IDS.length ? q.in('id', IDS) : q.gte('received_at', new Date(Date.now() - DAYS * 864e5).toISOString());
  const { data, error } = await q.order('received_at', { ascending: false }).limit(500);
  if (error) throw new Error(error.message);
  const out = { apply: APPLY, scanned: data.length, with_inline_images: 0, updated: 0, archived: 0, items: [], errors: [] };
  const token = await gs.getToken();
  for (const m of data) {
    if (!m.graph_id || !access.canTeammateRead(null, m.mailbox)) continue;
    try {
      const r = await fetch(`${guard.mailboxUrl(m.mailbox, 'scripts/backfill_inline_images.js')}/messages/${encodeURIComponent(m.graph_id)}?$select=body`, { headers: { Authorization: `Bearer ${token}` } });
      if (!r.ok) { out.errors.push(`${m.id}: graph ${r.status}`); continue; }
      const j = await r.json();
      if (!(j.body && j.body.contentType === 'html' && GA.htmlHasInlineImage(j.body.content))) continue;
      const inl = await GA.fetchInlineImages(m.mailbox, m.graph_id);
      if (!inl.length) continue;
      out.with_inline_images++;
      const item = { id: m.id, mailbox: m.mailbox, received_at: m.received_at, images: inl.map((a) => a.name) };
      if (APPLY) {
        const { error: ue } = await sb.from('email_messages').update({ has_attachments: true, extracted: { ...(m.extracted || {}), inline_images: item.images, inline_images_backfilled_at: new Date().toISOString() } }).eq('id', m.id).eq('has_attachments', false);
        if (ue) { out.errors.push(`${m.id}: ${ue.message}`); continue; }
        out.updated++;
        const a = await require('../lib/email/archive_attachments').archiveInboundAttachments({ ...m, has_attachments: true });
        item.archive = a; out.archived += a.archived || 0;
      }
      out.items.push(item);
    } catch (e) { out.errors.push(`${m.id}: ${e.message}`); }
  }
  console.log(JSON.stringify(out, null, 2));
})().catch((e) => { console.error(e.message); process.exit(1); });
