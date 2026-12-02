// tests/sql/633_assessment_due_date_rules_e2e.mjs — migration 633 (assessment due-date rules; Canyon Gate per-section
// due dates from Article VI, Section 3 of each section's Declaration; the lot-to-section record) applied END TO END
// through the single-migration tool with its REAL checks file. Proves:
//   - the checks file matches what 633 does (objects, net rows, protected tables) and every preflight/verify passes;
//   - assessment_due_date(): Sections 1-7 -> January 15, Section 8 -> January 1, for any fiscal year; a lot with no
//     section on record in an association with section rules -> NULL (callers refuse, never guess); an association
//     with one association-wide rule -> that date for every lot; a section rule outranks the association-wide rule;
//   - no charge, due date or ledger row changes; a second apply is refused; anon/authenticated cannot read the tables.
// Postgres 17 (PGlite 0.3.x). Skips without PGlite.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let PGlite;
try { ({ PGlite } = await import(process.env.PGLITE_MODULE || '@electric-sql/pglite')); }
catch (_) { console.log('SKIP  633 end-to-end apply rehearsal (@electric-sql/pglite not installed)'); process.exit(0); }
const require = createRequire(import.meta.url);
const A = require(`${REPO}/lib/migrations/apply_one.js`);
const F = '633_assessment_due_date_rules.sql';
const PRINT = process.argv.includes('--print-objects');

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS ', name); } else { fail++; console.log('FAIL ', name, extra); } };
const lf = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const SQL = lf(`${REPO}/migrations/${F}`);
const realChecks = JSON.parse(lf(`${REPO}/migrations/checks/${F.replace('.sql', '.json')}`));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm633-e2e-')); fs.mkdirSync(path.join(dir, 'checks'));
fs.writeFileSync(path.join(dir, F), SQL);
fs.writeFileSync(path.join(dir, 'checks', F.replace('.sql', '.json')), JSON.stringify(PRINT ? { ...realChecks, objects: { added: [], changed: [], removed: [] } } : realChecks, null, 2));

const CG = 'a0000000-0000-4000-8000-000000000003', WV = 'a0000000-0000-4000-8000-000000000001';
const DOCS = ['44dab952-6ae9-4c02-aecd-cd89d1b7e5ec', 'a59a44c0-1f45-42f6-ae72-64995d6b44c0', '56bb44ee-72a7-408b-81a7-367d30b889ee', '2bd20aac-631c-43b0-a217-fcbaea595f3f',
  'eb2cce77-56ce-4613-8ee6-db666ca1af3f', '3650094b-b227-47d1-af9c-c05806db0d2e', 'f1d03992-c653-4c1d-a2cc-aea7baefc8fe', 'b0fdd29d-047d-4193-8771-7464c0a4fd17'];
// The lots the migration names (from its own VALUES): every one is a Canyon Gate property in the seed.
const LOTS = [...SQL.matchAll(/^\s+\('([0-9a-f-]{36})', '(\d)',/gm)].map((m) => ({ id: m[1], section: m[2] }));

const db = new PGlite();
await db.exec(`
  CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
  CREATE OR REPLACE FUNCTION trusted_set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at = now(); RETURN NEW; END $$;
  CREATE TABLE communities (id uuid PRIMARY KEY, name text NOT NULL);
  CREATE TABLE properties (id uuid PRIMARY KEY, community_id uuid NOT NULL REFERENCES communities(id), street_address text);
  CREATE TABLE library_documents (id uuid PRIMARY KEY, community_id uuid, title text);
  CREATE TABLE homeowner_transactions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), community_id uuid, property_id uuid, transaction_date date, due_date date, amount_cents bigint);
  CREATE TABLE journal_entries (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), community_id uuid);
  CREATE TABLE schema_migrations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), filename text NOT NULL UNIQUE, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now(), applied_by text, duration_ms integer, error text);
`);
await db.query(`INSERT INTO communities (id, name) VALUES ($1, 'Canyon Gate'), ($2, 'Waterview')`, [CG, WV]);
for (const d of DOCS) await db.query(`INSERT INTO library_documents (id, community_id, title) VALUES ($1, $2, 'Declaration')`, [d, CG]);
for (const l of LOTS) await db.query(`INSERT INTO properties (id, community_id) VALUES ($1, $2)`, [l.id, CG]);
const EXTRA_CG = '00000000-0000-4000-8000-0000000000c9'; const WV_LOT = '00000000-0000-4000-8000-0000000000a1';
await db.query(`INSERT INTO properties (id, community_id) VALUES ($1, $2), ($3, $4)`, [EXTRA_CG, CG, WV_LOT, WV]);
await db.query(`INSERT INTO homeowner_transactions (community_id, property_id, transaction_date, due_date, amount_cents) VALUES ($1, $2, '2026-07-31', NULL, 150000)`, [CG, LOTS[0].id]);

const client = { query: async (sql, params) => {
  if (params) { const r = await db.query(sql, params.map((v) => (v && typeof v === 'object' ? JSON.stringify(v) : v))); return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length }; }
  const rs = await db.exec(sql); const last = rs[rs.length - 1] || { rows: [] }; return { rows: last.rows, rowCount: last.affectedRows ?? 0 };
} };
const ctx = { client, user: { id: '00000000-0000-4000-8000-0000000000e1', email: 'owner@example.test' }, deployedCommit: 'deadbeefcafe', migrationsDir: dir, secret: 'e2e' };
const q1 = async (sql, p) => (await db.query(sql, p)).rows[0];
const htBefore = (await q1(`SELECT md5(string_agg(to_jsonb(h)::text, '|' ORDER BY id)) AS h FROM homeowner_transactions h`)).h;

check('the migration names 721 lots: Sections 1-7 and 8', LOTS.length === 721 && LOTS.filter((l) => l.section === '8').length === 4 && new Set(LOTS.map((l) => l.id)).size === 721);
const plan = await A.planMigration({ ...ctx, filename: F });
check('633 plan: ready (preflight passes)', plan.status === 'ready', JSON.stringify(plan).slice(0, 2000));
const r = plan.status === 'ready' ? await A.applyMigration({ ...ctx, planToken: plan.plan_token, log: { error() {} }, apiCheck: async () => ({ ok: true, count: 0 }) }) : {};
if (PRINT) console.log('OBJ', JSON.stringify(r.detail && r.detail.objects), JSON.stringify(r.detail && r.detail.row_changes));
check('633 apply: applied and verified through the tool (objects, net rows, protected tables, verify checks)', r.status === 'applied',
  JSON.stringify({ r: r.status, e: r.error, d: r.detail && r.detail.problems, rc: r.detail && r.detail.row_changes }).slice(0, 3000));

const due = async (p, y) => (await q1(`SELECT to_char(assessment_due_date($1::uuid, $2::int), 'YYYY-MM-DD') AS d`, [p, y])).d;
const s1 = LOTS.find((l) => l.section === '1').id, s7 = LOTS.find((l) => l.section === '7').id, s8 = LOTS.find((l) => l.section === '8').id;
check('Section 1 lot: 2027 assessment due 2027-01-15', (await due(s1, 2027)) === '2027-01-15');
check('Section 7 lot: due January 15', (await due(s7, 2028)) === '2028-01-15');
check('Section 8 lot: due 2027-01-01', (await due(s8, 2027)) === '2027-01-01');
check('every one of the 721 lots resolves (Sections 1-7: 717 on 1/15; Section 8: 4 on 1/1)',
  Number((await q1(`SELECT count(*)::int AS n FROM properties p WHERE p.community_id = $1 AND p.id <> $2 AND assessment_due_date(p.id, 2027) = DATE '2027-01-15'`, [CG, EXTRA_CG])).n) === 717
  && Number((await q1(`SELECT count(*)::int AS n FROM properties p WHERE p.community_id = $1 AND assessment_due_date(p.id, 2027) = DATE '2027-01-01'`, [CG])).n) === 4);
check('a Canyon Gate lot with no section on record resolves to NULL (refuse, never guess)', (await due(EXTRA_CG, 2027)) === null);
check('an association with no rule resolves to NULL (callers keep their own date)', (await due(WV_LOT, 2027)) === null);
await db.query(`INSERT INTO assessment_due_date_rules (community_id, section, due_month, due_day, effective_from_year, provision, recorded_by) VALUES ($1, NULL, 1, 1, 2000, 'Association-wide rule for the test: every lot is due January 1.', 'test')`, [WV]);
check('an association-wide rule applies to every lot', (await due(WV_LOT, 2027)) === '2027-01-01');
await db.query(`INSERT INTO assessment_due_date_rules (community_id, section, due_month, due_day, effective_from_year, provision, recorded_by) VALUES ($1, NULL, 2, 1, 2000, 'Association-wide rule for the test: due February 1 unless a section says otherwise.', 'test')`, [CG]);
check('a section rule outranks the association-wide rule; a lot without a section then gets the association-wide date',
  (await due(s1, 2027)) === '2027-01-15' && (await due(s8, 2027)) === '2027-01-01' && (await due(EXTRA_CG, 2027)) === '2027-02-01');
check('a rule applies only from its effective year (Section 8, 2001)', (await due(s8, 2000)) === '2000-02-01');
check('no charge or due date changed', (await q1(`SELECT md5(string_agg(to_jsonb(h)::text, '|' ORDER BY id)) AS h FROM homeowner_transactions h`)).h === htBefore);
const tryAs = async (role) => { try { await db.exec(`SET ROLE ${role}; SELECT count(*) FROM assessment_due_date_rules;`); return true; } catch (_) { return false; } finally { await db.exec('RESET ROLE'); } };
check('anon and authenticated cannot read the rules', !(await tryAs('anon')) && !(await tryAs('authenticated')));
const again = await A.planMigration({ ...ctx, filename: F });
check('a second apply is refused (already applied)', again.status !== 'ready', JSON.stringify(again).slice(0, 300));

console.log(`\n633 e2e: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
