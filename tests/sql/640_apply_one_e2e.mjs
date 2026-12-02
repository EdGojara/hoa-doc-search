// tests/sql/640_apply_one_e2e.mjs - migration 640 (accounting idempotency + job leases) applied END TO END through the
// single-migration tool with its REAL checks file, on PGlite (Postgres 17). Proves the checks file matches what 640
// does, and simulates two concurrent runners: one lease holder at a time, one claim per item, one GL entry per Kat
// item. Skips without PGlite.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let PGlite;
try { ({ PGlite } = await import(process.env.PGLITE_MODULE || '@electric-sql/pglite')); }
catch (_) { console.log('SKIP  640 end-to-end apply rehearsal (@electric-sql/pglite not installed)'); process.exit(0); }
const require = createRequire(import.meta.url);
const A = require(`${REPO}/lib/migrations/apply_one.js`);
const F = '640_accounting_idempotency_and_job_leases.sql';
let pass = 0, fail = 0;
const check = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS ', name); } else { fail++; console.log('FAIL ', name, extra); } };
const lf = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const PRINT = process.argv.includes('--print-objects');
const realChecks = JSON.parse(lf(`${REPO}/migrations/checks/${F.replace('.sql', '.json')}`));
const CID = '00000000-0000-4000-8000-000000000001';

async function world() {
  const db = new PGlite();
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE TABLE journal_entries (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), community_id uuid NOT NULL, source_reference text, status text);
    CREATE TABLE accounting_runs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), community_id uuid NOT NULL, process text, status text);
    CREATE TABLE schema_migrations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), filename text NOT NULL UNIQUE, sha256 text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now(), applied_by text, duration_ms integer, error text);
    INSERT INTO schema_migrations (filename, sha256) VALUES ('510_accounting_runs.sql', 'recorded'), ('522_accounting_run_followups.sql', 'recorded');
    INSERT INTO journal_entries (community_id, source_reference, status) VALUES ('${CID}', 'KATJE:c:item-1', 'posted'), ('${CID}', 'stripe:pay:1', 'posted');
    INSERT INTO accounting_runs (community_id, process, status) VALUES ('${CID}', 'journal_entry', 'prepared');
  `);
  const client = { query: async (sql, params) => {
    if (params) { const r = await db.query(sql, params.map((v) => (v && typeof v === 'object' ? JSON.stringify(v) : v))); return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length }; }
    const rs = await db.exec(sql); const last = rs[rs.length - 1] || { rows: [] }; return { rows: last.rows, rowCount: last.affectedRows ?? 0 };
  } };
  return { db, client };
}
async function applyWith(checks) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm640-e2e-'));
  fs.mkdirSync(path.join(dir, 'checks'));
  fs.writeFileSync(path.join(dir, F), lf(`${REPO}/migrations/${F}`));
  fs.writeFileSync(path.join(dir, 'checks', F.replace('.sql', '.json')), JSON.stringify(checks, null, 2));
  const { db, client } = await world();
  const ctx = { client, user: { id: 'owner-uuid', email: 'owner@example.test' }, deployedCommit: 'deadbeefcafe', migrationsDir: dir, secret: 'e2e' };
  const plan = await A.planMigration({ ...ctx, filename: F });
  const r = plan.status === 'ready' ? await A.applyMigration({ ...ctx, planToken: plan.plan_token, log: { error() {} } }) : { status: 'not_planned', error: plan.reason };
  return { db, plan, r };
}
const { db, plan, r } = await applyWith(PRINT ? { ...realChecks, objects: { added: [], changed: [], removed: [] } } : realChecks);
if (PRINT) { console.log(JSON.stringify({ status: r.status, objects: r.detail && r.detail.objects, error: r.error }, null, 2)); process.exit(0); }
check('plan: ready, every preflight passes', plan.status === 'ready' && plan.preflight.every((p) => p.ok), JSON.stringify({ status: plan.status, reason: plan.reason, preflight: plan.preflight }).slice(0, 1500));
check('apply: 640 applied and verified through the tool (objects, row changes, protected tables, verify)', r.status === 'applied', JSON.stringify({ status: r.status, error: r.error, detail: r.detail && r.detail.objects }).slice(0, 2500));
if (r.status === 'applied') {
  const lease = async (who) => (await db.query(`SELECT scheduler_try_lease('kat_close_review', $1, 600) AS ok`, [who])).rows[0].ok;
  const [a, b] = await Promise.all([lease('instance-a'), lease('instance-b')]);
  check('two instances race for the job: exactly one holds the lease', [a, b].filter(Boolean).length === 1, JSON.stringify([a, b]));
  const winner = a ? 'instance-a' : 'instance-b'; const loser = a ? 'instance-b' : 'instance-a';
  check('the holder renews; the other is still refused', (await lease(winner)) === true && (await lease(loser)) === false);
  await db.query(`UPDATE scheduler_job_leases SET expires_at = now() - interval '1 second' WHERE job_name = 'kat_close_review'`);
  check('an expired lease (a crashed instance) is taken over', (await lease(loser)) === true);
  await db.query(`SELECT scheduler_release_lease('kat_close_review', $1)`, [loser]);
  check('release frees the job', (await db.query(`SELECT count(*)::int AS n FROM scheduler_job_leases`)).rows[0].n === 0);
  const claim = (who) => db.query(`INSERT INTO accounting_run_item_claims (community_id, process, item_id, period_month, content_sha256, claimed_by)
    VALUES ($1, 'journal_entry', 'FSR:FUND:JE-1:4050:OPR>ADO', '2026-10-01', $2, $3) ON CONFLICT DO NOTHING RETURNING claimed_by`, [CID, 'a'.repeat(64), who]);
  const [c1, c2] = await Promise.all([claim('instance-a'), claim('instance-b')]);
  check('two instances prepare the same correction: one claim per item', c1.rows.length + c2.rows.length === 1);
  let dup = null; try { await db.query(`INSERT INTO journal_entries (community_id, source_reference, status) VALUES ($1, 'KATJE:c:item-1', 'posted')`, [CID]); } catch (e) { dup = e.message; }
  check('a Kat item posts at most one GL entry', /duplicate|unique/i.test(dup || ''), dup || 'accepted');
  let ok = null; try { await db.query(`INSERT INTO journal_entries (community_id, source_reference, status) VALUES ($1, 'other:1', 'posted'), ($1, 'other:1', 'posted')`, [CID]); ok = true; } catch (e) { ok = e.message; }
  check('other source references are not constrained by 640', ok === true, String(ok));
}
console.log(`\n640 apply e2e: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
