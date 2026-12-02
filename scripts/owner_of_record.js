#!/usr/bin/env node
// ============================================================================
// scripts/owner_of_record.js  (Ed 2026-12-01)
// ----------------------------------------------------------------------------
// Owner-of-record corrections from a terminal (migrations 626 / 630 / 635). Never applies anything: applying
// happens only when the owner approves (Ownership Review, or verified chat through
// scripts/record_owner_chat_authorization.js), which then executes at once with Reese as executor.
//
//   propose  --file <json> --provenance <claude_code_direct|claude_code_assisted> [--as ai-team:reese]
//            The json is { "property_id", "operation", "spec", "restamp_row_ids"?, "evidence", "reason" } for one
//            correction, or { "set": true, "members": [...], "reason" } for a set. A terminal run is never the
//            production teammate's own work, so a teammate provenance is refused (Ed: Claude Code preparation is
//            never represented as a teammate's).
//   dry-run  --correction <id> | --set <id>          what would change; changes nothing
//   request  --correction <id> | --set <id> [--label "..."] [--hours 168]
//            puts it to the owner (one request each); prints the request code he can name in chat
//
//   node --env-file=.env scripts/owner_of_record.js <command> ...
// ============================================================================
const fs = require('fs');

function args(argv) {
  const out = { _: [] };
  for (let i = 2; i < argv.length; i++) { const a = argv[i]; if (!a.startsWith('--')) { out._.push(a); continue; } const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true; out[a.slice(2)] = v; }
  return out;
}

async function main() {
  const a = args(process.argv);
  const cmd = a._[0];
  const { createClient } = require('@supabase/supabase-js');
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const OOR = require('../lib/home_sales/owner_of_record');
  if (cmd === 'propose') {
    if (!a.file || a.file === true) throw new Error('--file is required');
    if (!a.provenance || a.provenance === true) throw new Error('--provenance is required (claude_code_direct or claude_code_assisted)');
    const j = JSON.parse(fs.readFileSync(a.file, 'utf8'));
    const out = await OOR.propose(supabase, { set: !!j.set, propertyId: j.property_id, operation: j.operation, spec: j.spec, restampRowIds: j.restamp_row_ids || [], evidence: j.evidence,
      reason: j.reason, members: j.members, proposedBy: a.as && a.as !== true ? String(a.as) : 'ai-team:reese', provenance: String(a.provenance), via: 'cli' });
    console.log(JSON.stringify({ id: out.id, status: out.status, existing: out.existing, provenance: out.provenance, fingerprint: out.fingerprint, dry_run_ok: out.planned && out.planned.ok }, null, 2));
    return;
  }
  const corr = a.correction && a.correction !== true ? String(a.correction) : null;
  const set = a.set && a.set !== true ? String(a.set) : null;
  if (cmd === 'dry-run') {
    const { data, error } = set ? await supabase.rpc('owner_of_record_correction_set_dry_run', { p_set: set }) : await supabase.rpc('owner_of_record_correction_dry_run', { p_correction: corr });
    if (error) throw new Error(error.message);
    console.log(JSON.stringify(data, null, 2));
    return;
  }
  if (cmd === 'request') {
    const out = await OOR.requestApproval(supabase, { correctionId: corr, setId: set, label: a.label && a.label !== true ? String(a.label) : '', hours: a.hours ? Number(a.hours) : 168 });
    console.log(JSON.stringify({ id: out.id, code: out.code, subject: out.subject }, null, 2));
    return;
  }
  throw new Error('command: propose | dry-run | request');
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
