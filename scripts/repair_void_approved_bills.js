#!/usr/bin/env node
// ============================================================================
// scripts/repair_void_approved_bills.js  (Ed 2026-12-01, migration 622)
// ----------------------------------------------------------------------------
// Bills a payment void reopened as 'approved' although nobody approved them (the
// pre-622 gl_ap_reconcile_invoice defect). Finds the candidates across every
// association except Eaglewood (status approved, approved_at and approved_by
// empty, no approval record, nothing paid, a VOIDED payment applied), runs
// gl_ap_restore_unapproved_status as a dry run for each, and with --apply runs it
// for real (posts nothing; one ap_invoice_status_repairs audit row per bill).
//   node scripts/repair_void_approved_bills.js [--apply]
// ============================================================================
require('dotenv').config({ quiet: true });
const { createClient } = require('@supabase/supabase-js');
const APPLY = process.argv.includes('--apply');
const ACTOR = 'payment-controls repair (trusted builder, under Ed 2026-12-01 instruction)';
async function must(q, w) { const { data, error } = await q; if (error) throw new Error(`${w}: ${error.message}`); return data; }

(async () => {
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const comms = await must(supabase.from('communities').select('id, name'), 'communities');
  const skip = new Set(comms.filter((c) => /eaglewood/i.test(c.name || '')).map((c) => c.id));
  const name = new Map(comms.map((c) => [c.id, c.name]));
  const bills = await must(supabase.from('ap_invoices').select('id, community_id, vendor_invoice_number, total_cents, amount_paid_cents, status, approved_at, approved_by_user_id, vendors:vendor_id(name)')
    .eq('status', 'approved').is('approved_at', null).is('approved_by_user_id', null).limit(2000), 'approved bills without approval');
  const out = [];
  for (const b of bills.filter((x) => !skip.has(x.community_id))) {
    const appr = await must(supabase.from('ap_invoice_approvals').select('action').eq('invoice_id', b.id).in('action', ['approved', 'released_for_payment']), 'approvals');
    if (appr.length) continue;
    const apps = await must(supabase.from('ap_payment_applications').select('payment_id').eq('invoice_id', b.id), 'applications');
    if (!apps.length) continue;
    const pays = await must(supabase.from('ap_payments').select('id, status').in('id', apps.map((a) => a.payment_id)), 'payments');
    if (!pays.some((p) => p.status === 'voided')) continue;
    const { data, error } = await supabase.rpc('gl_ap_restore_unapproved_status', { p_invoice: b.id, p_actor: ACTOR, p_reason: 'A payment void reopened this bill as approved although it was never approved (pre-622 defect); restored to its real approval state.',
      p_evidence: { source: 'scripts/repair_void_approved_bills.js', voided_payments: pays.filter((p) => p.status === 'voided').map((p) => p.id) }, p_dry_run: !APPLY });
    out.push({ association: name.get(b.community_id), invoice_id: b.id, vendor: b.vendors && b.vendors.name, bill: b.vendor_invoice_number, total: (b.total_cents / 100).toFixed(2), result: error ? `REFUSED: ${error.message}` : (APPLY ? data.status : `would set ${data.would_set.status}`) });
  }
  console.log(JSON.stringify({ mode: APPLY ? 'APPLY' : 'DRY RUN', excluded: [...skip].map((id) => name.get(id)), bills: out }, null, 2));
})().catch((e) => { console.error('REFUSED:', e.message); process.exit(1); });
