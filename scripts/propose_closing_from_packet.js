#!/usr/bin/env node
// ============================================================================
// scripts/propose_closing_from_packet.js  (Ed 2026-11-28)
// ----------------------------------------------------------------------------
// Reese: the pending ownership transfer for a resale whose scanned closing packet is on file
// (lib/home_sales/closing_sale proposeFromPacket: the same insert Home Sales record-closing makes,
// at the packet's settlement date, without approving it). The owner closing package then carries it
// under one authorization (scripts/request_closing_package_authorization.js).
//
//   node scripts/propose_closing_from_packet.js <packet_document_id> [...more ids] --dry
//   node scripts/propose_closing_from_packet.js <packet_document_id> [...more ids] --write [--buyer-email x]
//
// The buyer email is blank unless given (a blank email never merges the buyer into another contact).
// Nothing is transferred, charged or sent.
// ============================================================================
const { createClient } = require('@supabase/supabase-js');
const SALE = require('../lib/home_sales/closing_sale');

async function main() {
  const args = process.argv.slice(2);
  const ids = args.filter((a) => /^[0-9a-f-]{36}$/i.test(a));
  const write = args.includes('--write');
  const i = args.indexOf('--buyer-email');
  const buyerEmail = i >= 0 ? args[i + 1] : null;
  if (!ids.length || (!write && !args.includes('--dry'))) { console.error('usage: propose_closing_from_packet.js <packet_document_id>... --dry | --write [--buyer-email x]'); process.exit(2); }
  if (buyerEmail && ids.length > 1) { console.error('--buyer-email applies to one packet at a time'); process.exit(2); }
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const out = [];
  for (const documentId of ids) out.push({ documentId, ...(await SALE.proposeFromPacket(supabase, { documentId, buyerEmail, dryRun: !write })) });
  console.log(JSON.stringify(out, null, 2));
  if (out.some((o) => o.action === 'refused')) process.exitCode = 1;
}

main().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
