#!/usr/bin/env node
// ============================================================================
// scripts/check_schema_snapshot.js  (control accounts, 2026-11-29)
// ----------------------------------------------------------------------------
// Fails when the e2e accounting world (tests/sql/accounting_world.sql + accounting_world_late.sql) lacks a NOT
// NULL or CHECK that production enforces on a table and column the world uses, per the committed production
// snapshot (tests/sql/production_schema_snapshot.json). The 599 header defect shipped because the world lacked
// production's journal_entries checks; this makes that class fail the build.
//   node scripts/check_schema_snapshot.js              check (in npm test)
//   node scripts/check_schema_snapshot.js --provisional  write a PROVISIONAL snapshot from the world itself
// Refresh from production: the owner panel's GET /api/admin/migrations/schema-snapshot returns the JSON; commit it
// over the snapshot file (provisional: false). A provisional snapshot is reported, not trusted.
// ============================================================================
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const SNAP = path.join(ROOT, 'tests', 'sql', 'production_schema_snapshot.json');
const S = require('../lib/migrations/schema_snapshot');

(async () => {
  let PGlite;
  try { ({ PGlite } = await import('@electric-sql/pglite')); } catch (_) { console.log('SKIP  schema snapshot check (@electric-sql/pglite not installed)'); process.exit(0); }
  const db = new PGlite();
  const lf = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
  await db.exec(lf(path.join(ROOT, 'tests', 'sql', 'accounting_world.sql')));
  await db.exec(lf(path.join(ROOT, 'tests', 'sql', 'accounting_world_late.sql')));
  const client = { query: async (sql, params) => { if (!params) { const r = await db.exec(sql); return { rows: (r[r.length - 1] || { rows: [] }).rows }; } return db.query(sql, params); } };
  const world = await S.snapshot(client);
  if (process.argv.includes('--provisional')) {
    world.provisional = true;
    world.note = 'PROVISIONAL: generated from the e2e world (migrations + the constraints mirrored from production). Replace with the owner panel export (GET /api/admin/migrations/schema-snapshot).';
    delete world.functions;
    fs.writeFileSync(SNAP, JSON.stringify(world, null, 1) + '\n');
    console.log(`wrote a provisional snapshot: ${Object.keys(world.tables).length} tables`);
    return;
  }
  if (!fs.existsSync(SNAP)) { console.error('FAIL  no production schema snapshot committed (tests/sql/production_schema_snapshot.json)'); process.exit(1); }
  const prod = JSON.parse(fs.readFileSync(SNAP, 'utf8'));
  const drift = S.compare(prod, world);
  if (prod.provisional) console.log('NOTE  the committed snapshot is PROVISIONAL (from migrations); refresh it from the owner panel');
  if (drift.length) { console.error(`FAIL  the e2e world drifts from production (${drift.length}):\n  ${drift.join('\n  ')}`); process.exit(1); }
  console.log(`✓ the e2e accounting world carries every production NOT NULL and CHECK on the ${Object.keys(world.tables).length} accounting tables it uses${prod.provisional ? ' (provisional snapshot)' : ''}`);
})().catch((e) => { console.error(e); process.exit(1); });
