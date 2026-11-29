#!/usr/bin/env node
// ============================================================================
// scripts/fee_commencement.js  (Ed 2026-11-29)
// ----------------------------------------------------------------------------
// Kat's view of a community's management-fee commencement (lib/billing/fee_commencement):
//   node scripts/fee_commencement.js --community <id>                       the rule, the date, and a proposed date
//                                                                           from the first closing to an individual
//   node scripts/fee_commencement.js --community <id> --confirm YYYY-MM-DD --actor "ai-team:kat" --evidence "<home sale id / closing packet>"
//                                                                           records the confirmed date (nothing is billed here)
// ============================================================================
require('dotenv').config();
const FC = require('../lib/billing/fee_commencement');
const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };

async function main() {
  const cid = arg('--community'); if (!cid) throw new Error('--community <id> is required');
  const supabase = require('@supabase/supabase-js').createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  if (arg('--confirm')) {
    const out = await FC.confirm(supabase, cid, { date: arg('--confirm'), actor: arg('--actor'), evidence: arg('--evidence') ? { source: arg('--evidence') } : null });
    console.log(`management fees commence ${out.fees_commence_on} (confirmed by ${out.confirmed_by})`);
    return;
  }
  const c = await FC.forCommunity(supabase, cid);
  if (!c.gated) { console.log('no management-fee trigger: fees follow the contract'); return; }
  console.log(`rule: ${c.rule}`);
  console.log(`fees commence on: ${c.fees_commence_on || 'NOT SET (no management fee is billed or accrued)'}`);
  const p = await FC.propose(supabase, cid);
  console.log(p.proposal ? `proposed: ${p.proposal.text}` : 'no recorded closing to an individual yet');
  for (const s of p.skipped || []) console.log(`  not counted: home sale ${s.home_sale_id} ${s.closing_date} (${s.why})`);
}
if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
