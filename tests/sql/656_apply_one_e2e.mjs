// tests/sql/656_apply_one_e2e.mjs - migration 656 (owner withdraws an approved, unprinted statement run) applied END TO END through the single-migration
// tool with its REAL checks file, on PGlite, over 629 + 653 + 654. Proves the checks file matches what 655 does
// (objects, row changes, protected tables, verify). Skips without PGlite.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let PGlite;
try { ({ PGlite } = await import(process.env.PGLITE_MODULE || '@electric-sql/pglite')); }
catch (_) { console.log('SKIP  653 end-to-end apply rehearsal (@electric-sql/pglite not installed)'); process.exit(0); }
const require = createRequire(import.meta.url);
const A = require(`${REPO}/lib/migrations/apply_one.js`);
const F = '656_statement_run_withdraw_unprinted.sql';
let pass = 0, fail = 0;
const check = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS ', name); } else { fail++; console.log('FAIL ', name, extra); } };
const lf = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const PRINT = process.argv.includes('--print-objects');
const realChecks = JSON.parse(lf(`${REPO}/migrations/checks/${F.replace('.sql', '.json')}`));
const C = '00000000-0000-4000-8000-0000000000c1';
const P1 = '00000000-0000-4000-8000-0000000000a1';

async function world() {
  const db = new PGlite();
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE TYPE work_provenance AS ENUM ('teammate_independent', 'teammate_with_human_approval', 'claude_code_assisted', 'claude_code_direct', 'unknown_external_to_pipeline');
    CREATE SCHEMA storage; CREATE TABLE storage.buckets (id text PRIMARY KEY, name text, public boolean);
    CREATE TABLE communities (id uuid PRIMARY KEY);
    CREATE TABLE properties (id uuid PRIMARY KEY, street_address text);
    CREATE TABLE user_profiles (id uuid PRIMARY KEY, email text, is_active boolean);
    CREATE TABLE property_ownerships (property_id uuid, contact_id uuid);
    CREATE TABLE accounting_runs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), community_id uuid, prepared_by text, status text, approved_by text, preview jsonb DEFAULT '{}', result jsonb);
    CREATE TABLE email_messages (id uuid PRIMARY KEY, resolved_property_id uuid, subject text, body_full text, body_preview text);
    CREATE TABLE audit_events (id uuid PRIMARY KEY, entity_id text, field text, action text, actor_persona text, reason text, new_value jsonb, evidence jsonb);
    CREATE TABLE schema_migrations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), filename text NOT NULL UNIQUE, sha256 text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now(), applied_by text, duration_ms integer, error text);
  `);
  await db.exec(lf(`${REPO}/migrations/629_statement_runs_holds_and_run_provenance.sql`).replace(/^\s*BEGIN;\s*$/m, '').replace(/^\s*COMMIT;\s*$/m, ''));
  for (const m of ['653_statement_batches.sql', '654_statement_batch_grants.sql']) await db.exec(lf(`${REPO}/migrations/${m}`).replace(/^\s*BEGIN;\s*$/m, '').replace(/^\s*COMMIT;\s*$/m, ''));
  await db.exec(`INSERT INTO schema_migrations (filename, sha256) VALUES ('629_statement_runs_holds_and_run_provenance.sql', 'recorded'), ('653_statement_batches.sql', 'recorded'), ('654_statement_batch_grants.sql', 'recorded');
    INSERT INTO communities VALUES ('${C}'); INSERT INTO properties VALUES ('${P1}', '1 Test Way');
    INSERT INTO statement_runs (community_id, fiscal_year, mode, balance_cutoff, requested_by, executor) VALUES ('${C}', 2027, 'preview', '2026-12-01', 'staff@example.test', 'x');`);
  const client = { query: async (sql, params) => {
    if (params) { const r = await db.query(sql, params.map((v) => (v && typeof v === 'object' ? JSON.stringify(v) : v))); return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length }; }
    const rs = await db.exec(sql); const last = rs[rs.length - 1] || { rows: [] }; return { rows: last.rows, rowCount: last.affectedRows ?? 0 };
  } };
  return { db, client };
}
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm656-e2e-'));
fs.mkdirSync(path.join(dir, 'checks'));
fs.writeFileSync(path.join(dir, F), lf(`${REPO}/migrations/${F}`));
fs.writeFileSync(path.join(dir, 'checks', F.replace('.sql', '.json')), JSON.stringify(PRINT ? { ...realChecks, objects: { added: [], changed: [], removed: [] } } : realChecks, null, 2));
const { db, client } = await world();
const ctx = { client, user: { id: 'owner-uuid', email: 'owner@example.test' }, deployedCommit: 'deadbeefcafe', migrationsDir: dir, secret: 'e2e' };
const plan = await A.planMigration({ ...ctx, filename: F });
const r = plan.status === 'ready' ? await A.applyMigration({ ...ctx, planToken: plan.plan_token, log: { error() {} } }) : { status: 'not_planned', error: plan.reason };
if (PRINT) { console.log(JSON.stringify({ status: r.status, objects: r.detail && r.detail.objects, error: r.error }, null, 2)); process.exit(0); }
check('plan: ready, every preflight passes', plan.status === 'ready' && plan.preflight.every((p) => p.ok), JSON.stringify({ status: plan.status, reason: plan.reason, preflight: plan.preflight }).slice(0, 1500));
check('apply: 656 applied and verified through the tool', r.status === 'applied', JSON.stringify({ status: r.status, error: r.error, detail: r.detail && r.detail.objects }).slice(0, 3000));
if (r.status === 'applied') {
  check('no existing statement run changed', (await db.query(`SELECT count(*)::int n FROM statement_runs`)).rows[0].n === 1);
  check('recorded in schema_migrations', (await db.query(`SELECT count(*)::int n FROM schema_migrations WHERE filename = $1`, [F])).rows[0].n === 1);
}
console.log(`\n656 apply e2e: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
