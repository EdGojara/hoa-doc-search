#!/usr/bin/env node
// ============================================================================
// scripts/backfill_closing_packet_sales.js  (Ed 2026-11-28)
// ----------------------------------------------------------------------------
// Closings transferred BEFORE the owner closing package recorded its packets (e.g. the builder
// closings of an executed closing-package authorization) have an approved transfer and a filed
// packet but no home_sales row, so the packet still lists as "not yet recorded" and its item
// never advances. For each such packet this writes the CLOSED home_sales row the transfer would
// have closed (lib/home_sales/closing_sale.recordExecutedClosing), linked to the transfer and the
// packet, then advances the packet's item (lib/home_sales/closing_completion.advance).
//
// Record-keeping only: no ledger row, GL entry, tenure or ownership change; nothing is posted,
// deposited or sent. Idempotent: a packet already pointed at, or a closed sale for the same lot and
// settlement date, is reported and left alone.
//
//   node scripts/backfill_closing_packet_sales.js <community_id> --dry-run   shows what it would write
//   node scripts/backfill_closing_packet_sales.js <community_id> --apply     writes it
//   add --notify to also run the shared completion hook (lib/team/work_requests onRecordsCompleted),
//   which may send the staff notice of any open work request carrying these packets. Off by default.
// ============================================================================
const { createClient } = require('@supabase/supabase-js');
const SALE = require('../lib/home_sales/closing_sale');
const CC = require('../lib/home_sales/closing_completion');

async function main() {
  const args = process.argv.slice(2);
  const cid = args.find((a) => !a.startsWith('--'));
  const dryRun = args.includes('--dry-run'); const apply = args.includes('--apply');
  if (!/^[0-9a-f-]{36}$/i.test(String(cid || '')) || dryRun === apply) { console.error('usage: backfill_closing_packet_sales.js <community_id> --dry-run | --apply'); process.exit(2); }
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const { data: docs, error } = await supabase.from('library_documents').select('id, title').eq('community_id', cid).eq('category', 'scanned_mail')
    .like('extraction_notes', '%"kind":"closing_packet"%').order('uploaded_at').limit(1000);
  if (error) throw new Error(error.message);
  const out = [];
  for (const d of docs || []) {
    const r = await SALE.recordExecutedClosing(supabase, { documentId: d.id, dryRun, recordedBy: 'reese (closing packet backfill)' });
    const line = { document_id: d.id, title: d.title, action: r.action, sale_id: r.sale_id || null, proposal_id: r.proposal_id || null, reason: r.reason || null };
    if (r.row) line.row = { status: r.row.status, closing_date: r.row.closing_date, property_id: r.row.property_id, ownership_proposal_id: r.row.ownership_proposal_id, source_document_id: r.row.source_document_id };
    if (r.action === 'created') {
      const a = await CC.advance(supabase, d.id, { wakeReason: 'closing_recorded' });
      line.stage = a && a.stage; line.objective = a && a.objective;
      if (args.includes('--notify')) line.completion = await require('../lib/team/work_requests').onRecordsCompleted(supabase, { closingDocumentIds: [d.id] });
    }
    out.push(line);
  }
  const summary = out.reduce((m, l) => ({ ...m, [l.action]: (m[l.action] || 0) + 1 }), {});
  console.log(JSON.stringify({ mode: dryRun ? 'dry-run' : 'apply', community_id: cid, packets: out.length, summary,
    written: out.filter((l) => ['created', 'would_create'].includes(l.action)) }, null, 2));
}

main().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
