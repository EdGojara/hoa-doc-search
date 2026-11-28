#!/usr/bin/env node
// Interest for months never run, as ONE Kat journal-entry run (lib/ar/interest_catchup).
//   node scripts/prepare_interest_catchup.js --community <id> --through YYYY-MM [--from YYYY-MM] --prefix <slug> [--prepare]
// Without --prepare it only prints the plan (totals by month, held exceptions, skipped months, the
// payment-history prerequisite per month). --prepare refuses while any month's payment history is
// incomplete or unverified, then prepares the run (period = the --through month). Never posts:
// the owner approves through the Owner Authorization Service (scripts/request_owner_run_authorization.js).
require('dotenv').config({ quiet: true });
const { createClient } = require('@supabase/supabase-js');
const C = require('../lib/ar/interest_catchup');

const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
const usd = (c) => `$${(Number(c) / 100).toFixed(2)}`;

(async () => {
  const community_id = arg('--community'); const through = arg('--through'); const from = arg('--from'); const prefix = arg('--prefix');
  if (!community_id || !/^\d{4}-\d{2}$/.test(String(through)) || !/^[a-z0-9-]{2,20}$/.test(String(prefix))) throw new Error('usage: --community <id> --through YYYY-MM [--from YYYY-MM] --prefix <slug> [--prepare]');
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const { plan } = await C.planCatchUp(supabase, { community_id, from, through, prefix });
  for (const [ym, b] of Object.entries(plan.totals.by_month)) console.log(`${ym}: ${b.owner_months} owner(s), ${usd(b.interest_cents)}`);
  console.log(`total: ${plan.totals.owner_months} owner-months, ${plan.totals.owners} owners, ${usd(plan.totals.interest_cents)}; held ${plan.held.length}; already charged ${plan.skipped.length}`);
  for (const h of plan.held) console.log(`  held ${h.month} ${h.address}: ${usd(h.interest_cents)} (${h.codes.join(', ')})`);
  for (const s of plan.skipped) console.log(`  already charged ${s.month} ${s.address}`);
  for (const b of plan.blocking) console.log(`  BLOCKING ${b.month} ${b.code}: ${b.text}`);
  if (!process.argv.includes('--prepare')) return;
  if (plan.blocking.length) throw new Error(`not prepared: ${plan.blocking.length} blocking prerequisite(s); interest is never charged on an incomplete or unverified payment history`);
  if (!plan.items.length) { console.log('nothing to prepare'); return; }
  const M = require('../lib/accounting/monthly_runs');
  const r = await M.prepare(supabase, { community_id, process: 'journal_entry', period_month: `${through}-01`, actor: `${M.KAT} (interest catch-up ${plan.months[0].run_date.slice(0, 7)} to ${through})`, items: C.runItems(plan) });
  if (r.failed || r.skipped) throw new Error(`prepare: ${r.error || r.skipped}`);
  console.log(`${r.existing ? 'existing' : 'prepared'} run ${r.run.id} (${r.run.status}); exceptions ${(r.run.exceptions || []).length}`);
  // Standing authority (migration 596): the catch-up posts under Kat's interest authority, or waits for review / Ed.
  if (!r.existing) { const sa = await require('../lib/authorization/standing').afterPrepared(supabase, r.run, { evidence: { explanation: `Interest catch-up under the configured policy through ${through}`, source: 'policy:community_accounting_automation.interest' } }); console.log(`standing authority: ${sa.decision}${sa.results && sa.results[0] ? ' (' + (sa.results[0].reasons || []).map((x) => x.text).join('; ') + ')' : ''}`); }
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
