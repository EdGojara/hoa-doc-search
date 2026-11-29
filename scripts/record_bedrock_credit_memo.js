#!/usr/bin/env node
// ============================================================================
// scripts/record_bedrock_credit_memo.js  (2026-11-29, migration 614)
// ----------------------------------------------------------------------------
// Records one Bedrock credit memo against an issued Bedrock invoice through
// lib/billing/credit_memos (the same path as POST /api/billing/invoices/:id/credit-memos).
// The issued invoice is never changed; the memo nets it in every billing view.
//
//   node --env-file=.env scripts/record_bedrock_credit_memo.js \
//     --invoice <invoice id | invoice number> --amount-cents <n> --date YYYY-MM-DD \
//     --reason "<why>" --evidence '<json object>' \
//     [--link-vendor-credit <ap_vendor_credits id or 8-char prefix>]   the association already recorded it: posts nothing there
//     [--credit-account <chart_of_accounts id>] [--key <idempotency key>] [--as "<who records it>"] [--apply]
//
//   default   plan only: prints what the memo does on each side; writes nothing
//   --apply   records it (idempotent: the same key returns the memo already recorded)
// ============================================================================
const CM = require('../lib/billing/credit_memos');
const { resolveInvoice } = require('./request_bedrock_invoice_authorization');

function args(argv) {
  const out = {}; for (let i = 2; i < argv.length; i++) { const a = argv[i]; if (!a.startsWith('--')) continue; const k = a.slice(2); const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true; out[k] = v; }
  return out;
}

async function main() {
  const a = args(process.argv);
  for (const k of ['invoice', 'amount-cents', 'date', 'reason', 'evidence']) if (!a[k] || a[k] === true) throw new Error(`--${k} is required`);
  let evidence; try { evidence = JSON.parse(String(a.evidence)); } catch (e) { throw new Error('--evidence must be a JSON object'); }
  const { createClient } = require('@supabase/supabase-js');
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const inv = await resolveInvoice(supabase, String(a.invoice));
  const out = await CM.recordCreditMemo(supabase, {
    invoiceId: inv.id, amountCents: Number(a['amount-cents']), memoDate: String(a.date), reason: String(a.reason), evidence,
    actorName: a.as && a.as !== true ? String(a.as) : 'ai-team:kat (owner instruction)',
    linkVendorCreditId: a['link-vendor-credit'] && a['link-vendor-credit'] !== true ? String(a['link-vendor-credit']) : null,
    creditAccountId: a['credit-account'] && a['credit-account'] !== true ? String(a['credit-account']) : null,
    idempotencyKey: a.key && a.key !== true ? String(a.key) : null, dryRun: !a.apply,
  });
  console.log(JSON.stringify(out, null, 2));
  if (!a.apply) console.log('\nPlan only. Add --apply to record it.');
}

if (require.main === module) main().catch((e) => { console.error(e.message); if (e.problems) console.error('- ' + e.problems.join('\n- ')); process.exit(1); });
