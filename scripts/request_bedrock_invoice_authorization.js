#!/usr/bin/env node
// ============================================================================
// scripts/request_bedrock_invoice_authorization.js  (2026-11-29, migration 614)
// ----------------------------------------------------------------------------
// Creates the owner-authorization request for ONE Bedrock invoice to be recorded
// in the association's payables (lib/authorization/bedrock_invoice_ap). The subject
// carries the code: "Owner authorization CODE: record Bedrock invoice ...".
// No email is sent; the owner authorizes it in chat by naming the code, recorded with
//   node --env-file=.env scripts/record_owner_chat_authorization.js \
//     --session <id> --message <uuid> --quote "<his words naming CODE>" --request CODE --apply --execute
// (or by email reply, when a request is sent through requestAuthorization with a sender).
//
//   node --env-file=.env scripts/request_bedrock_invoice_authorization.js --invoice <invoice id | invoice number>
//        [--hours 72] [--summary "..."] [--apply]
//   default   verify only: prints the invoice and whether it can be requested
//   --apply   creates the request and prints its code
// Recording only, never payment; exactly one invoice; nothing else in its package.
// ============================================================================
const BA = require('../lib/authorization/bedrock_invoice_ap');

function args(argv) {
  const out = {}; for (let i = 2; i < argv.length; i++) { const a = argv[i]; if (!a.startsWith('--')) continue; const k = a.slice(2); const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true; out[k] = v; }
  return out;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function resolveInvoice(supabase, ref) {
  const q = supabase.from('invoices').select('id, community_id, invoice_number, invoice_type, status, total, service_period_start').eq('management_company_id', require('../lib/company').BEDROCK_MGMT_CO_ID);
  const { data, error } = UUID.test(ref) ? await q.eq('id', ref).limit(2) : await q.eq('invoice_number', ref).neq('status', 'void').limit(2);
  if (error) throw new Error(error.message);
  if (!data || data.length !== 1) throw new Error(`no single Bedrock invoice ${ref}`);
  return data[0];
}

async function main() {
  const a = args(process.argv);
  if (!a.invoice || a.invoice === true) throw new Error('--invoice <id | number> is required (exactly one)');
  const { createClient } = require('@supabase/supabase-js');
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const rpc = async (name, p) => { const { data, error } = await supabase.rpc(name, p); if (error) throw new Error(`${name}: ${error.message}`); return data; };
  const inv = await resolveInvoice(supabase, String(a.invoice));
  const { data: bill } = await supabase.rpc('bedrock_invoice_ap_bill', { p_invoice_id: inv.id });
  console.log(JSON.stringify({ invoice_id: inv.id, invoice_number: inv.invoice_number, type: inv.invoice_type, status: inv.status, period: inv.service_period_start, amount_cents: Math.round(Number(inv.total) * 100), already_in_payables: bill || null }, null, 2));
  if (!a.apply) { console.log('\nVerify only. Add --apply to create the request.'); return; }
  const { OWNER_EMAIL } = require('../lib/auth/owner_email');
  const r = await BA.requestAuthorization({ supabase, rpc, invoiceId: inv.id, ownerEmail: OWNER_EMAIL, hours: Number(a.hours || 72), summary: a.summary && a.summary !== true ? String(a.summary) : null });
  console.log(`\nCreated request ${r.code} (${r.id}).\nSubject: ${r.subject}\nThe owner authorizes it by naming ${r.code}; record it with record_owner_chat_authorization.js --request ${r.code} --apply --execute`);
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
module.exports = { resolveInvoice };
