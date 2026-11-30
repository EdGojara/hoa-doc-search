#!/usr/bin/env node
// ============================================================================
// scripts/backfill_transfer_sales.js  (Ed 2026-11-30)
// ----------------------------------------------------------------------------
// Approved ownership transfers that never got a home_sales row (Ownership Review approvals and the
// owner transfer package's lots without a filed packet) do not show in Home Sales' "Sales & resale
// requests". For every such transfer approved since its community's cutover (active client
// communities only: no demo/sandbox, no prospect, nothing archived, never Eaglewood) this records the
// closed sale row through lib/home_sales/closing_sale.ensureSaleForTransfer, from what is on file:
// the lot, the prior owner (seller), the buyer, the settlement date, and the filed closing packet if
// exactly one matches. Balances and fees stay NULL (never 0) and the row is flagged NEEDS REVIEW.
//
// Record-keeping only: writes home_sales and the transfer's home_sale_id link. No ownership, contact,
// ledger, charge, fee or GL change; nothing is posted or sent. Idempotent: a second --apply writes 0.
//
//   node scripts/backfill_transfer_sales.js --dry-run     what it would write
//   node scripts/backfill_transfer_sales.js --apply       writes it, then re-runs the reconciliation
//   add --json for the full per-row output
// ============================================================================
const SALE = require('../lib/home_sales/closing_sale');

async function run(supabase, { dryRun }) {
  const before = await SALE.reconcileTransfersToSales(supabase);
  const out = [];
  for (const m of before.missing) {
    const r = await SALE.ensureSaleForTransfer(supabase, { proposalId: m.proposal_id, dryRun, recordedBy: 'reese (transfer sale backfill)', origin: 'Recorded by the transfer sale backfill from the approved ownership transfer' });
    out.push({ community: m.community, proposal_id: m.proposal_id, property_id: m.property_id, closing_date: m.closing_date, source: m.source,
      action: r.action, sale_id: r.sale_id || null, reason: r.reason || null,
      document_on_file: !!(r.row && r.row.source_document_id), notes: r.row ? r.row.notes : null });
  }
  const perCommunity = {};
  for (const l of out) {
    const c = (perCommunity[l.community] = perCommunity[l.community] || {});
    c[l.action] = (c[l.action] || 0) + 1;
  }
  const after = dryRun ? null : await SALE.reconcileTransfersToSales(supabase);
  return { mode: dryRun ? 'dry-run' : 'apply', transfers_checked: before.checked, transfers_per_community: before.communities,
    missing_before: before.missing.length, duplicates_before: before.duplicates.length, unlinked_before: before.unlinked.length,
    per_community: perCommunity, rows: out,
    reconciliation_after: after && { checked: after.checked, ok: after.ok, missing: after.missing.length, duplicates: after.duplicates.length, unlinked: after.unlinked.length } };
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run'); const apply = args.includes('--apply');
  if (dryRun === apply) { console.error('usage: backfill_transfer_sales.js --dry-run | --apply [--json]'); process.exit(2); }
  try { require('dotenv').config(); } catch (_) { /* env from the shell */ }
  const supabase = require('@supabase/supabase-js').createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const res = await run(supabase, { dryRun });
  if (!args.includes('--json')) res.rows = res.rows.map((r) => ({ community: r.community, closing_date: r.closing_date, action: r.action, document_on_file: r.document_on_file, reason: r.reason }));
  console.log(JSON.stringify(res, null, 2));
  if (res.reconciliation_after && !res.reconciliation_after.ok) process.exit(1);
}

if (require.main === module) main().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
module.exports = { run };
