// tests/sql/598_apply_one_e2e.mjs - migration 598 (Vantaca receipts reconciliation + idempotency) applied END TO END
// through the single-migration tool with its REAL checks file, on PGlite (Postgres 17). Proves the checks file matches
// what 598 does, the grants (service_role only), the append-only workpaper, the constraint values the importer writes,
// and one GL entry per Vantaca receipt. Skips without PGlite.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let PGlite;
try { ({ PGlite } = await import(process.env.PGLITE_MODULE || '@electric-sql/pglite')); }
catch (_) { console.log('SKIP  598 end-to-end apply rehearsal (@electric-sql/pglite not installed)'); process.exit(0); }
const require = createRequire(import.meta.url);
const A = require(`${REPO}/lib/migrations/apply_one.js`);
const F = '598_vantaca_receipts_idempotency.sql';
let pass = 0, fail = 0;
const check = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS ', name); } else { fail++; console.log('FAIL ', name, extra); } };
const lf = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const PRINT = process.argv.includes('--print-objects');
const realChecks = JSON.parse(lf(`${REPO}/migrations/checks/${F.replace('.sql', '.json')}`));
const CID = '00000000-0000-4000-8000-000000000001';
const PID = '00000000-0000-4000-8000-0000000000a1';

async function world() {
  const db = new PGlite();
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE TABLE communities (id uuid PRIMARY KEY);
    CREATE TABLE properties (id uuid PRIMARY KEY, community_id uuid REFERENCES communities(id));
    CREATE TABLE journal_entries (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), community_id uuid NOT NULL, source_reference text, status text);
    CREATE TABLE vantaca_imports (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), community_id uuid, report_type text,
      CONSTRAINT vantaca_imports_report_type_check CHECK (report_type IS NULL OR report_type IN ('ar_aging','gl_export','ap_ledger','bank_reconciliation','check_register','owner_statement','transaction_history','trial_balance','vendor_history','budget_actual','unknown')));
    CREATE TABLE schema_migrations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), filename text NOT NULL UNIQUE, sha256 text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now(), applied_by text, duration_ms integer, error text);
    INSERT INTO schema_migrations (filename, sha256) VALUES ('599_subledger_control_accounts.sql', 'recorded');
    INSERT INTO communities (id) VALUES ('${CID}');
    INSERT INTO properties (id, community_id) VALUES ('${PID}', '${CID}');
    INSERT INTO journal_entries (community_id, source_reference, status) VALUES ('${CID}', 'bankrec:1', 'posted'), ('${CID}', 'stripe:pay:1', 'posted');
    INSERT INTO vantaca_imports (community_id, report_type) VALUES ('${CID}', 'ar_aging');
  `);
  const client = { query: async (sql, params) => {
    if (params) { const r = await db.query(sql, params.map((v) => (v && typeof v === 'object' ? JSON.stringify(v) : v))); return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length }; }
    const rs = await db.exec(sql); const last = rs[rs.length - 1] || { rows: [] }; return { rows: last.rows, rowCount: last.affectedRows ?? 0 };
  } };
  return { db, client };
}
async function applyWith(checks) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm598-e2e-'));
  fs.mkdirSync(path.join(dir, 'checks'));
  // PGlite has no PostgREST listener: NOTIFY is harmless but keep the file byte-identical to what ships.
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
check('apply: 598 applied and verified through the tool (objects, row changes, protected tables, verify)', r.status === 'applied', JSON.stringify({ status: r.status, error: r.error, detail: r.detail && r.detail.objects }).slice(0, 2500));
if (r.status === 'applied') {
  const tryq = async (sql, params) => { try { await db.query(sql, params); return true; } catch (e) { return e.message; } };
  // One GL entry per Vantaca receipt; other references unaffected.
  check('a Vantaca receipt posts at most one GL entry', /duplicate|unique/i.test(String(await tryq(`INSERT INTO journal_entries (community_id, source_reference, status) VALUES ($1, 'VRCPT:c1:abc', 'posted'), ($1, 'VRCPT:c1:abc', 'posted')`, [CID]))));
  check('the same reference in another association is allowed', (await tryq(`INSERT INTO journal_entries (community_id, source_reference, status) VALUES ($1, 'VRCPT:c1:abc', 'posted'), ($2, 'VRCPT:c1:abc', 'posted')`, [CID, '00000000-0000-4000-8000-000000000002'])) === true);
  check('other source references are not constrained by 598', (await tryq(`INSERT INTO journal_entries (community_id, source_reference, status) VALUES ($1, 'other:1', 'posted'), ($1, 'other:1', 'posted')`, [CID])) === true);
  // Report types.
  check('vantaca_imports accepts the two receipt report types', (await tryq(`INSERT INTO vantaca_imports (community_id, report_type) VALUES ($1, 'vantaca_pay_payouts'), ($1, 'deposit_register')`, [CID])) === true);
  check('vantaca_imports still refuses an unknown report type', (await tryq(`INSERT INTO vantaca_imports (community_id, report_type) VALUES ($1, 'nonsense')`, [CID])) !== true);
  // Workpaper: what the importer writes (lib/ar/vantaca_receipts.runRows) is accepted.
  const run = (await db.query(`INSERT INTO vantaca_receipt_reconciliation_runs (community_id, mode, window_from, window_to, run_by, sources, totals, balance_effect)
    VALUES ($1, 'post', '2026-08-01', '2026-11-30', 'scripts/vantaca_receipts.js', '[]', '{"every_item_in_one_bucket": true}', '{"accounts_changed": 1, "total_cents": -5000}') RETURNING id`, [CID])).rows[0].id;
  const je = (await db.query(`INSERT INTO journal_entries (community_id, source_reference, status) VALUES ($1, 'VRCPT:c1:posted', 'posted') RETURNING id`, [CID])).rows[0].id;
  const item = (o) => tryq(`INSERT INTO vantaca_receipt_reconciliation_items (run_id, community_id, vantaca_ref, bucket, reason, category, source_report, property_id, transaction_date, settlement_date, amount_cents, posting_status, journal_entry_id)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`, [run, CID, o.ref || 'VPAY:x#1', o.bucket, o.reason || null, o.category || 'payment', o.report === undefined ? 'vantaca_pay_payouts' : o.report, o.property || null, '2026-08-02', '2026-08-04', o.amount || 5000, o.status || null, o.je || null]);
  const ok = [];
  for (const b of ['already_in_trusted', 'duplicate_in_source', 'unmatched_deposit', 'incomplete_evidence', 'before_cutover', 'outside_window', 'not_homeowner_receipt']) ok.push(await item({ bucket: b }));
  ok.push(await item({ bucket: 'missing', status: 'posted', je, property: PID }));
  ok.push(await item({ bucket: 'missing', status: 'refused_closed_period' }));
  ok.push(await item({ bucket: 'unmatched_deposit', category: 'bank_deposit', report: 'bank_statement', ref: 'BANK:1' }));
  ok.push(await item({ bucket: 'not_homeowner_receipt', category: 'processor_fee', amount: -500 }));
  check('every bucket, category and posting status the importer writes is accepted', ok.every((x) => x === true), JSON.stringify(ok));
  check('an unknown bucket is refused', (await item({ bucket: 'maybe' })) !== true);
  check('a posting result outside bucket b is refused', (await item({ bucket: 'already_in_trusted', status: 'posted', je })) !== true);
  check('a posted item must name its GL entry', (await item({ bucket: 'missing', status: 'posted' })) !== true);
  check('the workpaper is append-only (no update)', /append-only/.test(String(await tryq(`UPDATE vantaca_receipt_reconciliation_items SET reason = 'changed' WHERE run_id = $1`, [run]))));
  check('the workpaper is append-only (no delete)', /append-only/.test(String(await tryq(`DELETE FROM vantaca_receipt_reconciliation_runs WHERE id = $1`, [run]))));
  const priv = (await db.query(`SELECT has_table_privilege('service_role', 'vantaca_receipt_reconciliation_items', 'INSERT') AS si, has_table_privilege('service_role', 'vantaca_receipt_reconciliation_runs', 'SELECT') AS ss,
    has_table_privilege('authenticated', 'vantaca_receipt_reconciliation_items', 'SELECT') AS au, has_table_privilege('anon', 'vantaca_receipt_reconciliation_runs', 'SELECT') AS an`)).rows[0];
  check('grants: service_role reads and inserts; anon and authenticated have nothing', priv.si && priv.ss && !priv.au && !priv.an, JSON.stringify(priv));
}
console.log(`\n598 apply e2e: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
