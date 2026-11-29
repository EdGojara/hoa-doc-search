#!/usr/bin/env node
// scripts/report_paid_without_evidence.js — read-only (Ed 2026-11-28, Emma's standing authority): per association, bills
// marked paid or partially paid whose paid amount has no payment application behind it, whose applications don't add
// up, whose payment has no posting entry, or whose automatic-draft payment names no bank line. For Emma and Kat to
// investigate and correct through the accounting engine. Writes nothing.
//   node scripts/report_paid_without_evidence.js [--community <id>] [--json]
require('dotenv').config();
(async () => {
  const { createClient } = require('@supabase/supabase-js');
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const i = process.argv.indexOf('--community');
  const r = await require('../lib/authorization/ap_autodrafts').paidWithoutEvidence(supabase, { community_id: i > 0 ? process.argv[i + 1] : null });
  if (process.argv.includes('--json')) { console.log(JSON.stringify(r, null, 2)); return; }
  console.log(`${r.bills_checked} bills marked paid checked; ${r.flagged} to investigate`);
  for (const [c, rows] of Object.entries(r.by_community)) {
    const why = {}; for (const x of rows) for (const w of x.reasons) { const k = w.replace(/\$[\d,.]+/g, '$'); why[k] = (why[k] || 0) + 1; }
    console.log(`  ${c}: ${rows.length} (${Object.entries(why).map(([k, n]) => `${n} ${k}`).join('; ')})`);
  }
})().catch((e) => { console.error(e.message); process.exit(1); });
