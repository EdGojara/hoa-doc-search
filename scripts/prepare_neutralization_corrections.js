#!/usr/bin/env node
// ============================================================================
// scripts/prepare_neutralization_corrections.js  (2026-11-29)
// ----------------------------------------------------------------------------
// Kat's correction of conversion neutralizations of entries that never had lines (lib/accounting/
// neutralization_corrections): dry run lists them; --prepare prepares ONE Kat journal-entry run per association
// (an item per neutralization), which the standing authority then decides (a back-dated correction goes to Amanda's
// review). Posts nothing itself; never names a person as approver; sends nothing.
//   node scripts/prepare_neutralization_corrections.js --community <id> [--prepare]
// ============================================================================
require('dotenv').config();
const NC = require('../lib/accounting/neutralization_corrections');
const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
const money = (c) => `$${(Number(c || 0) / 100).toFixed(2)}`;

async function main() {
  const cid = arg('--community');
  if (!cid) throw new Error('--community <id> is required');
  const supabase = require('@supabase/supabase-js').createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const p = await NC.plan(supabase, cid);
  console.log(`${p.items.length} neutralization(s) of entries with no lines to correct; ${p.already.length} already corrected`);
  for (const it of p.items) {
    console.log(`  ${it.id} dated ${it.posting_date}`);
    for (const l of it.lines) console.log(`     ${l.account_number}  Dr ${money(l.debit_cents)}  Cr ${money(l.credit_cents)}${l.corrects_line_id ? `  (corrects line ${l.corrects_line_id})` : ''}`);
  }
  if (!process.argv.includes('--prepare') || !p.items.length) return;
  const M = require('../lib/accounting/monthly_runs');
  const r = await M.prepare(supabase, { community_id: cid, process: 'journal_entry', period_month: `${p.items[0].posting_date.slice(0, 7)}-01`, items: p.items, actor: M.claudeCodeActor('neutralization corrections script'), by: M.scriptBy('scripts/prepare_neutralization_corrections.js') });
  const sa = r.run && !r.existing ? await require('../lib/authorization/standing').afterPrepared(supabase, r.run) : null;
  console.log(`run ${r.run ? r.run.id : '-'}: ${r.run ? r.run.status : r.skipped || r.error}${sa ? `; standing authority: ${sa.decision}` : ''}`);
}
if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
