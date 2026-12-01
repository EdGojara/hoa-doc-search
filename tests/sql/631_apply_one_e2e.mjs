// tests/sql/631_apply_one_e2e.mjs - migration 631 (routine correspondence authority + work provenance) applied END TO
// END through the single-migration tool with its REAL checks file, on PGlite (Postgres 17). Proves:
//   - the apply-time catalog diff SEES a user-defined type (scar 2026-12-01, attempt 462bdea8: "VERIFY_FAILED:
//     expected added objects not seen: type:work_provenance" because the catalog never listed types);
//   - the checks file matches what 631 does (objects, row changes, protected tables, verify);
//   - an undeclared type now fails VERIFY (the check is not weakened, it sees more);
//   - record_provenance_notes is append-only; the enum refuses an unknown value.
// Skips without PGlite.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let PGlite;
try { ({ PGlite } = await import(process.env.PGLITE_MODULE || '@electric-sql/pglite')); }
catch (_) { console.log('SKIP  631 end-to-end apply rehearsal (@electric-sql/pglite not installed)'); process.exit(0); }
const require = createRequire(import.meta.url);
const A = require(`${REPO}/lib/migrations/apply_one.js`);
const F = '631_routine_correspondence_and_provenance.sql';

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS ', name); } else { fail++; console.log('FAIL ', name, extra); } };
const lf = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const PRINT = process.argv.includes('--print-objects');
const realChecks = JSON.parse(lf(`${REPO}/migrations/checks/${F.replace('.sql', '.json')}`));

async function world() {
  const db = new PGlite();
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE TABLE delegated_authorities (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), persona text NOT NULL, action_class text NOT NULL, version integer NOT NULL DEFAULT 1,
      description text NOT NULL, executes boolean NOT NULL DEFAULT true, scope_all_communities boolean NOT NULL DEFAULT true, scope_community_ids uuid[] NOT NULL DEFAULT '{}',
      per_transaction_cents bigint, per_day_cents bigint, conditions jsonb NOT NULL DEFAULT '{}'::jsonb, escalate_if jsonb NOT NULL DEFAULT '[]'::jsonb,
      granted_by text NOT NULL, granted_evidence text NOT NULL, granted_at timestamptz NOT NULL DEFAULT now(), granted_via text NOT NULL,
      superseded_at timestamptz, superseded_by uuid, revoked_at timestamptz, revoked_by text, revoke_reason text, UNIQUE (persona, action_class, version));
    CREATE TABLE outbound_email_drafts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), persona text, status text, to_email text);
    CREATE TABLE audit_events (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), actor_persona text, action text NOT NULL, reason text NOT NULL);
    CREATE TABLE authorization_events (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), event text);
    CREATE TABLE owner_authorizations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), status text);
    CREATE TABLE email_messages (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), mailbox text);
    CREATE TABLE schema_migrations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), filename text NOT NULL UNIQUE, sha256 text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now(), applied_by text, duration_ms integer, error text);
    INSERT INTO schema_migrations (filename, sha256) VALUES ('596_delegated_authority.sql', 'recorded'), ('617_ai_actor_audit_identity.sql', 'recorded');
    INSERT INTO delegated_authorities (persona, action_class, description, executes, granted_by, granted_evidence, granted_via)
      VALUES ('amanda', 'internal_correspondence', 'Answering internal email (596, mapped).', false, 'Ed Gojara (owner)', 'Ed Gojara 2026-11-28 internal correspondence authority', '596_delegated_authority.sql');
    INSERT INTO outbound_email_drafts (persona, status, to_email) VALUES ('amanda', 'sent', 'someone@example.test');
    INSERT INTO audit_events (actor_persona, action, reason) VALUES ('kat', 'posted', 'an existing event');
    INSERT INTO authorization_events (event) VALUES ('executed');
    INSERT INTO owner_authorizations (status) VALUES ('authorized');
    INSERT INTO email_messages (mailbox) VALUES ('amanda@example.test');
  `);
  const client = { query: async (sql, params) => {
    if (params) { const r = await db.query(sql, params.map((v) => (v && typeof v === 'object' ? JSON.stringify(v) : v))); return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length }; }
    const rs = await db.exec(sql); const last = rs[rs.length - 1] || { rows: [] }; return { rows: last.rows, rowCount: last.affectedRows ?? 0 };
  } };
  return { db, client };
}

async function applyWith(checks) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm631-e2e-'));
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
check('apply: 631 applied and verified through the tool (objects incl. type:work_provenance, row changes, protected tables, verify)', r.status === 'applied', JSON.stringify({ status: r.status, error: r.error, detail: r.detail && r.detail.objects }).slice(0, 2500));

if (r.status === 'applied') {
  const n = (await db.query(`SELECT count(*)::int AS n FROM delegated_authorities WHERE action_class = 'routine_correspondence'`)).rows[0].n;
  check('six routine_correspondence authorities', n === 6, String(n));
  const labels = (await db.query(`SELECT string_agg(enumlabel, ',' ORDER BY enumsortorder) AS l FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = 'work_provenance'`)).rows[0].l;
  check('the enum has the five values in order', labels === 'teammate_independent,teammate_with_human_approval,claude_code_assisted,claude_code_direct,unknown_external_to_pipeline', labels);
  let bad = null; try { await db.query(`INSERT INTO record_provenance_notes (subject_table, subject_id, provenance, note, evidence, author) VALUES ('x', 'y', 'made_up', 'a note long enough to pass', '{}', 'test')`); } catch (e) { bad = e.message; }
  check('the enum refuses an unknown value', !!bad, bad || 'accepted');
  await db.query(`INSERT INTO record_provenance_notes (subject_table, subject_id, provenance, note, evidence, author) VALUES ('outbound_email_drafts', 'r1', 'claude_code_direct', 'a note long enough to pass', '{"s":1}', 'test')`);
  let upd = null; try { await db.query(`UPDATE record_provenance_notes SET note = 'changed note text here ok'`); } catch (e) { upd = e.message; }
  let del = null; try { await db.query(`DELETE FROM record_provenance_notes`); } catch (e) { del = e.message; }
  check('record_provenance_notes is append-only (UPDATE and DELETE refused)', /append-only/.test(upd || '') && /append-only/.test(del || ''), `${upd} / ${del}`);
}

// The check is not weakened: a type the manifest does not declare now FAILS verify (before the fix it was invisible).
const undeclared = { ...realChecks, objects: { ...realChecks.objects, added: realChecks.objects.added.filter((o) => o !== 'type:work_provenance') } };
const u = await applyWith(undeclared);
check('an undeclared type fails VERIFY (the catalog sees types)', u.r.status !== 'applied' && /type:work_provenance/.test(JSON.stringify(u.r)), JSON.stringify({ status: u.r.status, error: u.r.error }).slice(0, 600));

console.log(`\n631 apply e2e: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
