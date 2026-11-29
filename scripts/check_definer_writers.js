#!/usr/bin/env node
// ============================================================================
// scripts/check_definer_writers.js  (2026-11-29, migration 611)
// ----------------------------------------------------------------------------
// The engine's own tables (subsidiary detail, accrual items, AP restorations / attachments, the control-account
// registry) are written only by the engine: service_role holds SELECT on them. A database function that writes one
// must therefore run as its owner (SECURITY DEFINER). 609 re-created two recognition functions without it; they
// passed every test (the test world runs as the owner) and failed in production as service_role
// ("permission denied for table gl_subledger_details", LOPF run dcfb1723). This check fails the build when the
// LATEST definition of any function (CREATE OR REPLACE, then any later ALTER FUNCTION ... SECURITY DEFINER / INVOKER)
// writes one of those tables and is not SECURITY DEFINER.
// ============================================================================
const fs = require('fs');
const path = require('path');
const DIR = path.resolve(__dirname, '..', 'migrations');
const ENGINE_TABLES = ['gl_subledger_details', 'accrued_expense_items', 'ap_invoice_restorations', 'ap_payment_attachments', 'gl_control_accounts'];
const FROM = 466;   // functions defined earlier never write these tables (they arrived in 599+)

function scan(files) {
  const fns = {};
  for (const { name, sql } of files) {
    const re = /CREATE\s+OR\s+REPLACE\s+FUNCTION\s+([a-z_0-9]+)\s*\(([\s\S]*?)\)\s*RETURNS([\s\S]*?)(\$[a-z]*\$)([\s\S]*?)\4([^;]*);/gi;
    let m;
    while ((m = re.exec(sql))) {
      const hdr = `${m[3]} ${m[6]}`;
      const body = m[5];
      const writes = ENGINE_TABLES.filter((t) => new RegExp(`(INSERT\\s+INTO|UPDATE|DELETE\\s+FROM)\\s+${t}\\b`, 'i').test(body));
      fns[m[1].toLowerCase()] = { file: name, definer: /SECURITY\s+DEFINER/i.test(hdr), writes };
    }
    const alt = /ALTER\s+FUNCTION\s+([a-z_0-9]+)\s*\([^)]*\)\s*SECURITY\s+(DEFINER|INVOKER)/gi;
    while ((m = alt.exec(sql))) { const f = fns[m[1].toLowerCase()]; if (f) { f.definer = m[2].toUpperCase() === 'DEFINER'; f.altered_in = name; } }
  }
  return Object.entries(fns).filter(([, f]) => f.writes.length && !f.definer).map(([n, f]) => ({ name: n, ...f }));
}

if (require.main === module) {
  const files = fs.readdirSync(DIR).filter((f) => /^\d{3}_.*\.sql$/.test(f) && Number(f.slice(0, 3)) >= FROM).sort().map((f) => ({ name: f, sql: fs.readFileSync(path.join(DIR, f), 'utf8') }));
  const bad = scan(files);
  if (bad.length) {
    for (const b of bad) console.error(`✗ ${b.name} (${b.file}) writes ${b.writes.join(', ')} but is not SECURITY DEFINER: service_role cannot write the engine's tables, so it fails in production. Add SECURITY DEFINER (with SET search_path) or ALTER FUNCTION ... SECURITY DEFINER in a new migration.`);
    process.exit(1);
  }
  console.log(`✓ every database function that writes the engine's tables (${ENGINE_TABLES.join(', ')}) is SECURITY DEFINER`);
}
module.exports = { scan, ENGINE_TABLES };
