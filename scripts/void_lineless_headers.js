#!/usr/bin/env node
// ============================================================================
// scripts/void_lineless_headers.js  (2026-11-29, close check GL-02, migration 615)
// ----------------------------------------------------------------------------
// Kat's void of posted journal-entry headers that have NO lines (no GL effect; lib/accounting/lineless_voids).
//   dry run    lists each header, what blocks it, and the run item it would become
//   --prepare  prepares ONE Kat journal-entry run (an item per header, correction class) and hands it to her
//              standing authority (lib/authorization/standing.afterPrepared): it executes, or goes to Amanda's
//              independent review, or waits for the owner, exactly as any other run
//   --clear <review id> --note "<what was checked, 20+ characters>"
//              Amanda clears that review: the run executes under Kat's standing authority
// Never names a person as approver; sends nothing; the database refuses anything with a line, subsidiary
// detail, AP / AR link or a closed period.
//   node scripts/void_lineless_headers.js --community <id> [--refs JE-1,JE-2] [--prepare]
//   node scripts/void_lineless_headers.js --clear <objective id> --note "..."
// ============================================================================
require('dotenv').config();
const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };

async function main() {
  const supabase = require('@supabase/supabase-js').createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const SA = require('../lib/authorization/standing');
  const clear = arg('--clear');
  if (clear) {
    const out = await SA.clearReview(supabase, clear, { note: arg('--note') || '', by: 'ai-team:amanda' });
    console.log(`review ${clear}: ${out.decision}`);
    for (const r of out.results || []) console.log(`  run ${r.target_id}: ${r.decision}${r.detail ? ` (${r.detail})` : ''}${(r.reasons || []).length ? `; ${r.reasons.map((x) => x.text).join('; ')}` : ''}`);
    return;
  }
  const cid = arg('--community');
  if (!cid) throw new Error('--community <id> is required');
  const refs = (arg('--refs') || '').split(',').map((s) => s.trim()).filter(Boolean);
  const p = await require('../lib/accounting/lineless_voids').plan(supabase, cid, { refs });
  for (const s of p.skipped) console.log(`  skip ${s.reference}: ${s.why}`);
  for (const w of p.waiting) console.log(`  wait ${w.reference}: ${w.why}`);
  if (!p.items.length) { console.log('nothing to void'); return; }
  // The same validation the run applies (lines, subsidiary detail, links, period) before anything is prepared.
  const pv = await require('../lib/accounting/journal_entry_runs').preview(supabase, { community_id: cid, items: p.items });
  for (const it of pv.items) console.log(`  void ${it.void_lineless ? it.void_lineless.reference : it.label}${it.already ? ' (already voided)' : ''}: ${it.verification ? it.verification.text : ''}`);
  for (const e of pv.exceptions) console.log(`  REFUSED ${e.text}`);
  if (!process.argv.includes('--prepare')) { console.log(`dry run: ${pv.items.filter((i) => !i.already).length} to void, ${pv.exceptions.length} refused. Add --prepare to prepare Kat's run.`); return; }
  if (pv.exceptions.length) throw new Error('not prepared: fix or drop the refused headers first (use --refs)');
  const items = p.items.filter((i) => pv.items.some((x) => x.id === i.id && !x.already));
  if (!items.length) { console.log('every header is already voided'); return; }
  const M = require('../lib/accounting/monthly_runs');
  const first = pv.items.find((x) => !x.already && x.void_lineless && x.void_lineless.posting_date);
  const month = first ? first.void_lineless.posting_date.slice(0, 7) : new Date().toISOString().slice(0, 7);
  const r = await M.prepare(supabase, { community_id: cid, process: 'journal_entry', period_month: `${month}-01`, items, actor: M.claudeCodeActor('void lineless headers script'), by: M.scriptBy('scripts/void_lineless_headers.js') });
  if (!r.run) { console.log(`not prepared: ${r.skipped || r.error || 'unknown'}`); return; }
  const sa = !r.existing ? await SA.afterPrepared(supabase, r.run) : null;
  console.log(`run ${r.run.id}: ${r.run.status}${r.existing ? ' (already prepared; waiting)' : ''}${sa ? `; standing authority: ${sa.decision}` : ''}`);
  if (sa && sa.review && sa.review.objective_id) console.log(`Amanda's review ${sa.review.objective_id}: node scripts/void_lineless_headers.js --clear ${sa.review.objective_id} --note "<what was checked>"`);
  for (const x of (sa && sa.results) || []) for (const why of x.reasons || []) console.log(`  ${x.decision}: ${why.text}`);
}
if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
