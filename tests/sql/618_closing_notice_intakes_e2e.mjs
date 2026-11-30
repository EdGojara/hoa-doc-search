// tests/sql/618_closing_notice_intakes_e2e.mjs — migration 618 (closing notice intake ledger) applied
// END TO END through the single-migration tool with its REAL checks file, then the database itself
// proves the idempotency the intake relies on: one row per email + document, one PRIMARY per
// closing (a duplicate notice of the same closing is a 'duplicate' row), a primary needs a closing
// key, the ledger is server-only, and no existing row changes. Synthetic values only. PGlite.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let PGlite;
try { ({ PGlite } = await import(process.env.PGLITE_MODULE || '@electric-sql/pglite')); }
catch (_) { console.log('SKIP  618 end-to-end apply rehearsal (@electric-sql/pglite not installed)'); process.exit(0); }
const require = createRequire(import.meta.url);
const A = require(`${REPO}/lib/migrations/apply_one.js`);
const F = '618_closing_notice_intakes.sql';
let pass = 0, fail = 0;
const check = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS ', name); } else { fail++; console.log('FAIL ', name, extra); } };
const lf = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm618-e2e-'));
fs.mkdirSync(path.join(dir, 'checks'));
fs.writeFileSync(path.join(dir, F), lf(`${REPO}/migrations/${F}`));
fs.writeFileSync(path.join(dir, 'checks', F.replace('.sql', '.json')), lf(`${REPO}/migrations/checks/${F.replace('.sql', '.json')}`));
const db = new PGlite();
await db.exec(`
  CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
  CREATE FUNCTION trusted_set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at := now(); RETURN NEW; END $$;
  CREATE TABLE communities (id uuid PRIMARY KEY, name text);
  CREATE TABLE properties (id uuid PRIMARY KEY, community_id uuid, street_address text);
  CREATE TABLE email_messages (id uuid PRIMARY KEY, subject text);
  CREATE TABLE library_documents (id uuid PRIMARY KEY, title text);
  CREATE TABLE ownership_change_proposals (id uuid PRIMARY KEY, status text);
  CREATE TABLE work_items (id uuid PRIMARY KEY, title text);
  CREATE TABLE homeowner_check_receipts (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
  CREATE TABLE schema_migrations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), filename text NOT NULL UNIQUE, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now(), applied_by text, duration_ms integer, error text);
  INSERT INTO schema_migrations (filename, sha256) VALUES ('459_ownership_transfer_single_path.sql', 'recorded'), ('513_mission_control.sql', 'recorded'), ('617_other_builder.sql', 'recorded');
  INSERT INTO communities VALUES ('c0000000-0000-4000-8000-000000000001', 'Sample Glen');
  INSERT INTO properties VALUES ('a0000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000001', '100 Example Court');
  INSERT INTO email_messages VALUES ('e0000000-0000-4000-8000-000000000001', 'Closing notice'), ('e0000000-0000-4000-8000-000000000002', 'RE: Closing notice');
  INSERT INTO library_documents VALUES ('d0000000-0000-4000-8000-000000000001', 'Closing packet: 100 Example Court');
  INSERT INTO ownership_change_proposals VALUES ('b0000000-0000-4000-8000-000000000001', 'pending');`);
const client = { query: async (sql, params) => {
  if (params) { const r = await db.query(sql, params.map((v) => (v && typeof v === 'object' ? JSON.stringify(v) : v))); return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length }; }
  const rs = await db.exec(sql); const last = rs[rs.length - 1] || { rows: [] }; return { rows: last.rows, rowCount: last.affectedRows ?? 0 };
} };
const ctx = { client, user: { id: 'o', email: 'owner@example.test' }, deployedCommit: 'deadbeefcafe', migrationsDir: dir, secret: 'e2e' };
const before = JSON.stringify((await db.query(`SELECT (SELECT count(*) FROM ownership_change_proposals) p, (SELECT count(*) FROM library_documents) d, (SELECT count(*) FROM homeowner_check_receipts) r`)).rows);
const plan = await A.planMigration({ ...ctx, filename: F });
check('plan: ready, every preflight passes', plan.status === 'ready' && plan.preflight.every((p) => p.ok), JSON.stringify({ status: plan.status, reason: plan.reason, preflight: plan.preflight }).slice(0, 1500));
const r = await A.applyMigration({ ...ctx, planToken: plan.plan_token, log: { error() {} } });
check('apply: 618 applied and verified', r.status === 'applied', JSON.stringify({ status: r.status, error: r.error, verify: r.verify }).slice(0, 2000));
if (r.status === 'applied') {
  const ins = (key, role, ck, email = 'e0000000-0000-4000-8000-000000000001') => db.query(
    `INSERT INTO closing_notice_intakes (document_key, email_message_id, internet_message_id, attachment_sha256, document_kind, community_id, property_id, closing_date, buyer_name, closing_key, role, packet_document_id, proposal_id)
     VALUES ($1, $2, '<msg@example.test>', 'sha', 'settlement_statement', 'c0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001', '2031-08-17', 'Jordan Buyer', $3, $4, 'd0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000001') RETURNING id`, [key, email, ck, role]);
  const refused = async (p) => { try { await p; return null; } catch (e) { return e.message; } };
  await ins('k1', 'primary', 'lot|2031-08-17|buyer jordan');
  check('the same email + document is refused a second row', /duplicate key|unique/i.test(String(await refused(ins('k1', 'duplicate', 'lot|2031-08-17|buyer jordan')))));
  check('a second PRIMARY for one closing is refused', /duplicate key|unique/i.test(String(await refused(ins('k2', 'primary', 'lot|2031-08-17|buyer jordan', 'e0000000-0000-4000-8000-000000000002')))));
  await ins('k2', 'duplicate', 'lot|2031-08-17|buyer jordan', 'e0000000-0000-4000-8000-000000000002');
  check('a duplicate notice of the same closing is recorded as a duplicate', Number((await db.query(`SELECT count(*)::int n FROM closing_notice_intakes WHERE closing_key = 'lot|2031-08-17|buyer jordan'`)).rows[0].n) === 2);
  check('a primary without a closing key is refused', /check/i.test(String(await refused(ins('k3', 'primary', null)))));
  check('an unknown role is refused', /check/i.test(String(await refused(ins('k4', 'approved', 'x')))));
  check('an exception needs no closing key', !(await refused(ins('k5', 'exception', null))));
  check('a filed packet cannot be deleted out from under the ledger', /foreign key|violates/i.test(String(await refused(db.query(`DELETE FROM library_documents`)))));
  check('signed-in users have no access; the server writes', (await db.query(`SELECT has_table_privilege('authenticated', 'closing_notice_intakes', 'SELECT') a, has_table_privilege('anon', 'closing_notice_intakes', 'SELECT') n, has_table_privilege('service_role', 'closing_notice_intakes', 'INSERT') s`)).rows.every((x) => !x.a && !x.n && x.s));
  const after = JSON.stringify((await db.query(`SELECT (SELECT count(*) FROM ownership_change_proposals) p, (SELECT count(*) FROM library_documents) d, (SELECT count(*) FROM homeowner_check_receipts) r`)).rows);
  check('no proposal, packet or receipt row changed', before === after, `${before} vs ${after}`);
  const again = await A.planMigration({ ...ctx, filename: F });
  check('re-running is refused', again.status !== 'ready' || !again.plan_token);
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
