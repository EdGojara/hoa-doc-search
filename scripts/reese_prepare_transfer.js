#!/usr/bin/env node
// ============================================================================
// scripts/reese_prepare_transfer.js  (Ed 2026-12-01, migration 625)
// ----------------------------------------------------------------------------
// Reese prepares ONE pending ownership transfer under her own authority. Nothing is approved.
//
//   node --env-file=.env scripts/reese_prepare_transfer.js \
//     --property <lot uuid> --date YYYY-MM-DD --buyer "<name>" [--buyer-email x] [--buyer-mailing "..."] \
//     --evidence '<json>' --reason "<why, with the source>" --key <idempotency key> [--apply]
//
//   evidence examples:
//     {"kind":"county_deed","instrument_number":"...","recording_date":"YYYY-MM-DD","grantor":"...","grantee":"...","county":"..."}
//     {"kind":"appraisal_district","instrument_number":"...","recording_date":"YYYY-MM-DD","grantor":"...","grantee":"...","cad_account":"..."}
//     {"kind":"closing_packet","document_id":"<library_documents id>","seller_name":"..."}
//     {"kind":"title_notice","title_company":"...","document_id":"..." | "email_message_id":"...","seller_name":"..."}
//
// Default: checks the request shape and prints it. --apply calls ownership_proposal_prepare_ai, which
// re-checks everything and writes the pending proposal plus Reese's audit event.
// ============================================================================
const R = require('../lib/home_sales/reese_prepare');

function args(argv) {
  const out = {}; for (let i = 2; i < argv.length; i++) { const a = argv[i]; if (!a.startsWith('--')) continue; const k = a.slice(2); const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true; out[k] = v; }
  return out;
}

async function main() {
  const a = args(process.argv);
  let evidence = null;
  try { evidence = JSON.parse(String(a.evidence || '')); } catch (_) { throw new Error('--evidence must be JSON'); }
  const req = { propertyId: a.property, settlementDate: a.date, buyer: { name: a.buyer === true ? '' : a.buyer, email: a['buyer-email'] || null, mailing_address: a['buyer-mailing'] || null },
    evidence, reason: a.reason === true ? '' : a.reason, idempotencyKey: a.key === true ? '' : a.key };
  const problems = R.requestProblems(req);
  if (problems.length) { console.error('REFUSED:\n- ' + problems.join('\n- ')); process.exit(2); }
  if (!a.apply) { console.log(JSON.stringify(req, null, 2)); console.log('\nShape checked. Add --apply to prepare the pending transfer (nothing is approved).'); return; }
  const { createClient } = require('@supabase/supabase-js');
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const out = await R.prepareTransfer(supabase, req);
  console.log(JSON.stringify(out, null, 2));
  if (out.action === 'refused') process.exit(2);
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
