// tests/sql/632_qr_interest_ten_percent_e2e.mjs — migration 632 (Quail Ridge interest 12% -> 10%, Ed 2026-12-01
// "everyone should be 10%") applied END TO END through the single-migration tool with its REAL checks file, on a
// database holding the five interest rows exactly as production has them after 628. Proves:
//   - net 0 rows (an UPDATE in place), every preflight and verify check passes;
//   - QR: rate 1000, Ed's words in authority, the 628 (12%) text kept as previous_authority, all else unchanged;
//   - WV, LOPF, CG and SCR rows byte-for-byte unchanged; accounting_runs untouched; a second apply is refused;
//   - a wrong declaration (net +1) is refused by the tool and rolled back.
// Postgres 17 (PGlite 0.3.x). Skips without PGlite.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let PGlite;
try { ({ PGlite } = await import(process.env.PGLITE_MODULE || '@electric-sql/pglite')); }
catch (_) { console.log('SKIP  632 end-to-end apply rehearsal (@electric-sql/pglite not installed)'); process.exit(0); }
const require = createRequire(import.meta.url);
const A = require(`${REPO}/lib/migrations/apply_one.js`);
const F = '632_quail_ridge_interest_ten_percent.sql';

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS ', name); } else { fail++; console.log('FAIL ', name, extra); } };
const lf = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const realChecks = JSON.parse(lf(`${REPO}/migrations/checks/${F.replace('.sql', '.json')}`));
const stage = (checks) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm632-e2e-')); fs.mkdirSync(path.join(dir, 'checks'));
  fs.writeFileSync(path.join(dir, F), lf(`${REPO}/migrations/${F}`));
  fs.writeFileSync(path.join(dir, 'checks', F.replace('.sql', '.json')), JSON.stringify(checks, null, 2));
  return dir;
};

const WV = 'a0000000-0000-4000-8000-000000000001', LOPF = 'a0000000-0000-4000-8000-000000000002', CG = 'a0000000-0000-4000-8000-000000000003';
const QR = 'a0000000-0000-4000-8000-000000000005', SCR = 'a0000000-0000-4000-8000-000000000006';
// The five interest rows as production holds them after 628 (2026-12-01 23:46Z).
const ROWS = {
  [WV]: { rate_bps: 1000, authority: 'Declaration 6.11 (2004): 10% per annum on assessments unpaid 30 days after the due date', grace_days: 30, calc_cutoff: 'prior_month_end', due_offset_days: 0, income_account_number: '4030' },
  [LOPF]: { rate_bps: 1000, authority: 'Ed Gojara 2026-12-01: "For LOPF, prepare the interest runs using the historically established 10% annual rate with no grace period."', grace_days: 0, calc_cutoff: 'prior_month_end', due_offset_days: 0, income_account_number: '4030' },
  [CG]: { rate_bps: 1000, grace_days: 30, calc_cutoff: 'prior_month_end', due_offset_days: 0, calc_cutoff_authority: 'Ed Gojara 2026-12-01: standardize on eligible assessment principal as of the preceding month-end, regardless of the execution date; rate and grace unchanged', income_account_number: '4030' },
  [QR]: { rate_bps: 1200, authority: 'Ed Gojara 2026-12-01: "For Quail Ridge, prepare the interest runs at the documented 12% annual rate beginning August 1, 2026." Grace 30 days: First Amendment (1995) 5(h).', grace_days: 30, calc_cutoff: 'prior_month_end', effective_from: '2026-08-01', due_offset_days: 0, income_account_number: '4030' },
  [SCR]: { rate_bps: 1000, authority: 'Ed Gojara 2026-11-28: 10% per annum confirmed (Vantaca history: monthly 10%/12 on assessment principal). Declaration Art. XIV.E.2: Assessments unpaid 30 days after the due date bear interest from the due date at the lesser of 18% or the maximum non-usurious rate', grace_days: 30, calc_cutoff: 'prior_month_end', due_offset_days: 0, calc_cutoff_authority: 'Ed Gojara 2026-12-01: standardize on eligible assessment principal as of the preceding month-end, regardless of the execution date; rate and grace unchanged', income_account_number: '4030', closing_charge_sources: ['conversion_builder', 'transfer_proration'] },
};
async function seed(db) {
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE TABLE communities (id uuid PRIMARY KEY, name text NOT NULL);
    CREATE TABLE community_accounting_automation (community_id uuid NOT NULL REFERENCES communities(id), process text NOT NULL, enabled boolean NOT NULL DEFAULT false,
      auto_post boolean NOT NULL DEFAULT false, settings jsonb NOT NULL DEFAULT '{}'::jsonb, updated_by text, updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (community_id, process));
    CREATE TABLE accounting_runs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), community_id uuid, process text, status text);
    CREATE TABLE journal_entries (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), community_id uuid);
    CREATE TABLE homeowner_transactions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), community_id uuid);
    CREATE TABLE schema_migrations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), filename text NOT NULL UNIQUE, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now(), applied_by text, duration_ms integer, error text);
    INSERT INTO schema_migrations (filename, sha256) VALUES ('628_lopf_quail_ridge_native_interest.sql', 'x');
  `);
  for (const id of Object.keys(ROWS)) {
    await db.query('INSERT INTO communities (id, name) VALUES ($1, $2)', [id, id]);
    await db.query(`INSERT INTO community_accounting_automation (community_id, process, enabled, settings, updated_by) VALUES ($1, 'interest', true, $2, 'Migration 628 (Ed 2026-12-01)')`, [id, JSON.stringify(ROWS[id])]);
  }
  await db.query(`INSERT INTO community_accounting_automation (community_id, process, enabled, settings) VALUES ($1, 'closing_fees', true, '{}')`, [WV]);
  await db.query(`INSERT INTO accounting_runs (community_id, process, status) VALUES ($1, 'interest', 'prepared')`, [CG]);
}
const clientFor = (db) => ({ query: async (sql, params) => {
  if (params) { const r = await db.query(sql, params.map((v) => (v && typeof v === 'object' ? JSON.stringify(v) : v))); return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length }; }
  const rs = await db.exec(sql); const last = rs[rs.length - 1] || { rows: [] }; return { rows: last.rows, rowCount: last.affectedRows ?? 0 };
} });
const applyThrough = async (db, dir) => {
  const ctx = { client: clientFor(db), user: { id: '00000000-0000-4000-8000-0000000000e1', email: 'owner@example.test' }, deployedCommit: 'deadbeefcafe', migrationsDir: dir, secret: 'e2e' };
  const plan = await A.planMigration({ ...ctx, filename: F });
  const r = plan.status === 'ready' ? await A.applyMigration({ ...ctx, planToken: plan.plan_token, log: { error() {} }, apiCheck: async () => ({ ok: true, count: 0 }) }) : {};
  return { plan, r, ctx };
};
const sorted = (o) => JSON.stringify(Object.keys(o).sort().map((k) => [k, o[k]]));

const db = new PGlite(); await seed(db);
const q1 = async (sql, p) => (await db.query(sql, p)).rows[0];
const runsBefore = (await q1(`SELECT md5(string_agg(to_jsonb(r)::text, '|' ORDER BY id)) AS h FROM accounting_runs r`)).h;
check('checks file: no objects, net 0 rows', realChecks.objects.added.length === 0 && realChecks.objects.changed.length === 0 && realChecks.objects.removed.length === 0 && realChecks.row_changes.community_accounting_automation === 0);
const { plan, r, ctx } = await applyThrough(db, stage(realChecks));
check('632 plan: ready (preflight passes)', plan.status === 'ready', JSON.stringify(plan).slice(0, 2000));
check('632 apply: applied and verified through the tool', r.status === 'applied', JSON.stringify({ r: r.status, e: r.error, d: r.detail && r.detail.problems, rc: r.detail && r.detail.row_changes }).slice(0, 2000));
check('632: the tool measured net 0 rows', r.detail && r.detail.row_changes && r.detail.row_changes.community_accounting_automation === 0);
const row = async (c) => (await q1(`SELECT enabled, auto_post, settings, updated_by FROM community_accounting_automation WHERE community_id = $1 AND process = 'interest'`, [c]));
const qr = await row(QR);
const { rate_bps, authority, previous_authority, ...qrRest } = qr.settings; const { rate_bps: _r, authority: oldAuth, ...qrOld } = ROWS[QR];
check('QR: 10%, Ed\'s words with the date, the 12% authority kept as previous_authority', rate_bps === 1000 && /^Ed Gojara 2026-12-01: "everyone should be 10%"/.test(authority) && previous_authority === oldAuth && qr.updated_by === 'Migration 632 (Ed 2026-12-01)');
check('QR: grace 30, effective 8/1/2026, cutoff and everything else unchanged; enabled, never auto-posting', sorted(qrRest) === sorted(qrOld) && qr.enabled && !qr.auto_post);
for (const [id, name] of [[WV, 'WV'], [LOPF, 'LOPF'], [CG, 'CG'], [SCR, 'SCR']]) { const x = await row(id); check(`${name} unchanged`, sorted(x.settings) === sorted(ROWS[id]) && x.updated_by === 'Migration 628 (Ed 2026-12-01)'); }
check('accounting_runs untouched', (await q1(`SELECT md5(string_agg(to_jsonb(r)::text, '|' ORDER BY id)) AS h FROM accounting_runs r`)).h === runsBefore);
const again = await A.planMigration({ ...ctx, filename: F });
check('a second apply is refused (already applied)', again.status !== 'ready', JSON.stringify(again).slice(0, 300));

const db2 = new PGlite(); await seed(db2);
const bad = await applyThrough(db2, stage({ ...realChecks, row_changes: { ...realChecks.row_changes, community_accounting_automation: 1 } }));
const r2 = (await db2.query(`SELECT settings->>'rate_bps' AS r FROM community_accounting_automation WHERE community_id = $1 AND process = 'interest'`, [QR])).rows[0].r;
check('a wrong declaration (net +1) is refused and rolled back (QR stays 1200)', bad.plan.status === 'ready' && bad.r.status !== 'applied' && JSON.stringify(bad.r).includes('expected net 1 rows, got 0') && r2 === '1200', JSON.stringify(bad.r).slice(0, 500));

console.log(`\n632 e2e: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
