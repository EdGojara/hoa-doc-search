#!/usr/bin/env node
// ============================================================================
// scripts/reese_historical_correction.js  (Ed 2026-12-02: historical conversion corrections)
// ----------------------------------------------------------------------------
// Relays one owner instruction for a historical (pre-conversion) ownership correction to Reese
// (lib/team/historical_corrections): opens the request objective (owner Reese, accountable Amanda) with the
// owner's words, and runs Reese's first step: she proposes the owner-of-record correction (a database dry run;
// nothing changes) and requests the owner's approval. A script run is not Reese's own work, so the provenance is
// claude_code_assisted. Nothing is approved or applied here; the owner approves (Ownership Review, or his verified
// chat naming the request code). After he approves, Reese's scheduled wake does the follow-through.
//
//   node --env-file=.env scripts/reese_historical_correction.js --request <file.json> --relayed-by "<who>"           (check only)
//   node --env-file=.env scripts/reese_historical_correction.js --request <file.json> --relayed-by "<who>" --write --open-only
//       (RELAY ONLY: opens the request objective with the owner's words and does NOT run Reese's step; her next wake
//        pass prepares it herself, teammate_independent. The way to hand her an assignment.)
//   node --env-file=.env scripts/reese_historical_correction.js --request <file.json> --relayed-by "<who>" --write   (open and run
//       her first step in this process, provenance claude_code_assisted)
//
// <file.json>: { "instruction": "<the owner's exact words>", "instruction_source": "<where he said it>",
//   "property_id": "<uuid>", "effective_date": "YYYY-MM-DD",
//   "new_owner": { "full_name": "...", "mailing_address": "..." } or { "contact_id": "<uuid>" },
//   "contact_updates": { "email": "...", "mailing_address": "...", "phone": null, "preferences": { "general": "paper", "billing": "paper" } },
//   "vantaca_account_id": "<new reference>",
//   "evidence": { "basis": "...", "effective_date_basis": "...", "document_id" | "county_roll" | "deed_instrument" | "appraisal_record" | "resale_certificate": "..." } }
// The file holds homeowner data: keep it outside the repository.
// ============================================================================
const fs = require('fs');

async function main() {
  const args = process.argv.slice(2);
  const at = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
  const file = at('--request'); const relayedBy = at('--relayed-by'); const write = args.includes('--write'); const openOnly = args.includes('--open-only');
  if (!file || !relayedBy) { console.error('usage: reese_historical_correction.js --request <file.json> --relayed-by "<who>" [--write [--open-only]]'); process.exit(2); }
  const req = JSON.parse(fs.readFileSync(file, 'utf8'));
  const HC = require('../lib/team/historical_corrections');
  const problems = HC.requestProblems({ ...req, relay_provenance: 'claude_code_assisted' });
  if (problems.length) { console.error('refused:', problems.join('; ')); process.exit(1); }
  const { createClient } = require('@supabase/supabase-js');
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const opened = await HC.openRequest(supabase, { ...req, relayed_by: relayedBy, relay_provenance: 'claude_code_assisted' }, { dryRun: !write });
  console.log(JSON.stringify(opened, null, 2));
  if (!write || !opened.ok) return;
  if (openOnly) { console.log('Opened only: Reese prepares it herself on her next wake pass (reese_closing_due_wake), teammate_independent.'); return; }
  const run = await HC.runRequest(supabase, opened.objective_id, { provenance: 'claude_code_assisted', via: 'cli' });
  console.log(JSON.stringify(run, null, 2));
}

main().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
