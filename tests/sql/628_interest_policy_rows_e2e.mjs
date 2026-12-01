// tests/sql/628_interest_policy_rows_e2e.mjs — migration 628 (LOPF and Quail Ridge interest policy rows; the standard
// prior-month-end cutoff on Canyon Gate and Still Creek) applied END TO END through the single-migration tool with its
// REAL checks file. Proves:
//   - the checks file matches what 628 does: 2 INSERTs (net +2 rows) and 2 UPDATEs in place (net 0), so the declared
//     row_changes is +2 (the 2026-12-01 attempt 9d4579b3 failed on a declared +4, and that is shown to fail here too);
//   - every preflight and verify check passes on a database shaped like production;
//   - CG and SCR keep every other setting (rate, grace, closing sources, authority); WV is untouched;
//   - accounting_runs is untouched; the tool refuses a second apply.
// Postgres 17 (PGlite 0.3.x). Skips without PGlite.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let PGlite;
try { ({ PGlite } = await import(process.env.PGLITE_MODULE || '@electric-sql/pglite')); }
catch (_) { console.log('SKIP  628 end-to-end apply rehearsal (@electric-sql/pglite not installed)'); process.exit(0); }
const require = createRequire(import.meta.url);
const A = require(`${REPO}/lib/migrations/apply_one.js`);
const F = '628_lopf_quail_ridge_native_interest.sql';

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS ', name); } else { fail++; console.log('FAIL ', name, extra); } };
const lf = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const realChecks = JSON.parse(lf(`${REPO}/migrations/checks/${F.replace('.sql', '.json')}`));
const stage = (checks) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm628-e2e-')); fs.mkdirSync(path.join(dir, 'checks'));
  fs.writeFileSync(path.join(dir, F), lf(`${REPO}/migrations/${F}`));
  fs.writeFileSync(path.join(dir, 'checks', F.replace('.sql', '.json')), JSON.stringify(checks, null, 2));
  return dir;
};

const WV = 'a0000000-0000-4000-8000-000000000001', LOPF = 'a0000000-0000-4000-8000-000000000002', CG = 'a0000000-0000-4000-8000-000000000003';
const QR = 'a0000000-0000-4000-8000-000000000005', SCR = 'a0000000-0000-4000-8000-000000000006';
const OWNER_ID = '00000000-0000-4000-8000-0000000000e1'; const OWNER_EMAIL = 'owner@example.test';
const CG_SETTINGS = { rate_bps: 1000, grace_days: 30, due_offset_days: 0, income_account_number: '4030' };
const SCR_SETTINGS = { rate_bps: 1000, grace_days: 30, due_offset_days: 0, income_account_number: '4030', closing_charge_sources: ['conversion_builder', 'transfer_proration'],
  authority: 'Ed Gojara 2026-11-28: 10% per annum confirmed (Vantaca history: monthly 10%/12 on assessment principal).' };
const WV_SETTINGS = { rate_bps: 1000, grace_days: 30, due_offset_days: 0, income_account_number: '4030', calc_cutoff: 'prior_month_end' };

async function seed(db) {
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE TABLE communities (id uuid PRIMARY KEY, name text NOT NULL);
    CREATE TABLE community_accounting_automation (
      community_id uuid NOT NULL REFERENCES communities(id) ON DELETE RESTRICT,
      process text NOT NULL CONSTRAINT community_accounting_automation_process_check CHECK (process IN ('recognition', 'interest', 'bank_reconciliation', 'account_reconciliation', 'closing_fees')),
      enabled boolean NOT NULL DEFAULT false, auto_post boolean NOT NULL DEFAULT false, settings jsonb NOT NULL DEFAULT '{}'::jsonb,
      updated_by text, updated_at timestamptz NOT NULL DEFAULT now(), CONSTRAINT community_accounting_automation_pkey PRIMARY KEY (community_id, process));
    CREATE TABLE chart_of_accounts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), community_id uuid NOT NULL REFERENCES communities(id), account_number text NOT NULL, is_active boolean NOT NULL DEFAULT true);
    CREATE TABLE accounting_runs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), community_id uuid, process text, status text);
    CREATE TABLE journal_entries (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), community_id uuid);
    CREATE TABLE homeowner_transactions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), community_id uuid);
    CREATE TABLE schema_migrations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), filename text NOT NULL UNIQUE, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now(), applied_by text, duration_ms integer, error text);
    INSERT INTO schema_migrations (filename, sha256) VALUES ('510_accounting_runs.sql', 'x'), ('559_kat_account_reconciliation.sql', 'x');
  `);
  for (const [id, name] of [[WV, 'Waterview'], [LOPF, 'Lakes of Pine Forest'], [CG, 'Canyon Gate'], [QR, 'Quail Ridge'], [SCR, 'Still Creek']]) await db.query('INSERT INTO communities (id, name) VALUES ($1, $2)', [id, name]);
  for (const c of [LOPF, QR]) for (const n of ['4030', '1300']) await db.query('INSERT INTO chart_of_accounts (community_id, account_number) VALUES ($1, $2)', [c, n]);
  await db.query(`INSERT INTO community_accounting_automation (community_id, process, enabled, settings) VALUES ($1, 'interest', true, $2), ($3, 'interest', true, $4), ($5, 'interest', true, $6),
    ($5, 'closing_fees', true, '{}'), ($7, 'bank_reconciliation', true, '{}')`, [CG, JSON.stringify(CG_SETTINGS), SCR, JSON.stringify(SCR_SETTINGS), WV, JSON.stringify(WV_SETTINGS), LOPF]);
  await db.query(`INSERT INTO accounting_runs (community_id, process, status) VALUES ($1, 'interest', 'prepared'), ($2, 'interest', 'prepared')`, [CG, SCR]);
}
const clientFor = (db) => ({ query: async (sql, params) => {
  if (params) { const r = await db.query(sql, params.map((v) => (v && typeof v === 'object' ? JSON.stringify(v) : v))); return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length }; }
  const rs = await db.exec(sql); const last = rs[rs.length - 1] || { rows: [] }; return { rows: last.rows, rowCount: last.affectedRows ?? 0 };
} });
const applyThrough = async (db, dir) => {
  const ctx = { client: clientFor(db), user: { id: OWNER_ID, email: OWNER_EMAIL }, deployedCommit: 'deadbeefcafe', migrationsDir: dir, secret: 'e2e' };
  const plan = await A.planMigration({ ...ctx, filename: F });
  const r = plan.status === 'ready' ? await A.applyMigration({ ...ctx, planToken: plan.plan_token, log: { error() {} }, apiCheck: async () => ({ ok: true, count: 0 }) }) : {};
  return { plan, r, ctx };
};
const sorted = (o) => JSON.stringify(Object.keys(o).sort().map((k) => [k, o[k]]));

// ---- the real checks file ------------------------------------------------------------------
const db = new PGlite(); await seed(db);
const q1 = async (sql, p) => (await db.query(sql, p)).rows[0];
const runsBefore = (await q1(`SELECT md5(string_agg(to_jsonb(r)::text, '|' ORDER BY id)) AS h FROM accounting_runs r`)).h;
check('checks file declares only rows (no objects) and a net +2 on community_accounting_automation',
  realChecks.objects.added.length === 0 && realChecks.objects.changed.length === 0 && realChecks.objects.removed.length === 0 && realChecks.row_changes.community_accounting_automation === 2);
const { plan, r, ctx } = await applyThrough(db, stage(realChecks));
check('628 plan: ready (preflight passes)', plan.status === 'ready', JSON.stringify(plan).slice(0, 2000));
check('628 apply: applied and verified through the tool (row count, objects, protected tables, verify checks)', r.status === 'applied',
  JSON.stringify({ r: r.status, e: r.error, d: r.detail && r.detail.problems, rc: r.detail && r.detail.row_changes }).slice(0, 2000));
check('628: the tool measured net +2 rows', r.detail && r.detail.row_changes && r.detail.row_changes.community_accounting_automation === 2, JSON.stringify(r.detail && r.detail.row_changes));

const row = async (c) => (await q1(`SELECT enabled, auto_post, settings FROM community_accounting_automation WHERE community_id = $1 AND process = 'interest'`, [c]));
const lopf = await row(LOPF), qr = await row(QR), cg = await row(CG), scr = await row(SCR), wv = await row(WV);
check('LOPF: 10%, no grace, prior-month-end, enabled, never auto-posting', lopf && lopf.enabled && !lopf.auto_post && lopf.settings.rate_bps === 1000 && lopf.settings.grace_days === 0 && lopf.settings.calc_cutoff === 'prior_month_end');
check('QR: 12%, 30 days, from 8/1/2026, prior-month-end', qr && qr.settings.rate_bps === 1200 && qr.settings.grace_days === 30 && qr.settings.effective_from === '2026-08-01' && qr.settings.calc_cutoff === 'prior_month_end');
const { calc_cutoff: c1, calc_cutoff_authority: a1, ...cgRest } = cg.settings; const { calc_cutoff: c2, calc_cutoff_authority: a2, ...scrRest } = scr.settings;
check('CG: prior-month-end; every other setting exactly as before', c1 === 'prior_month_end' && /Ed Gojara 2026-12-01/.test(a1) && sorted(cgRest) === sorted(CG_SETTINGS));
check('SCR: prior-month-end; every other setting exactly as before', c2 === 'prior_month_end' && /Ed Gojara 2026-12-01/.test(a2) && sorted(scrRest) === sorted(SCR_SETTINGS));
check('WV untouched', sorted(wv.settings) === sorted(WV_SETTINGS));
check('accounting_runs untouched', (await q1(`SELECT md5(string_agg(to_jsonb(r)::text, '|' ORDER BY id)) AS h FROM accounting_runs r`)).h === runsBefore);
const again = await A.planMigration({ ...ctx, filename: F });
check('a second apply is refused (already applied)', again.status !== 'ready', JSON.stringify(again).slice(0, 300));

// ---- the declared +4 of the failed 2026-12-01 attempt is refused, so the row-count check is real ----
const db2 = new PGlite(); await seed(db2);
const bad = await applyThrough(db2, stage({ ...realChecks, row_changes: { ...realChecks.row_changes, community_accounting_automation: 4 } }));
const n2 = Number((await db2.query(`SELECT count(*)::int AS n FROM community_accounting_automation WHERE process = 'interest'`)).rows[0].n);
check('a declared +4 fails with "expected net 4 rows, got 2" and rolls back', bad.plan.status === 'ready' && bad.r.status !== 'applied'
  && JSON.stringify(bad.r).includes('expected net 4 rows, got 2') && n2 === 3, JSON.stringify(bad.r).slice(0, 600));

console.log(`\n628 e2e: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
