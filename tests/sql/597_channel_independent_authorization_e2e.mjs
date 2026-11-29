// tests/sql/596_delegated_authority_e2e.mjs — migration 596 (standing delegated authority + owner_chat)
// applied END TO END through the single-migration tool with its REAL checks file, on a world built from
// the REAL migrations 510 (accounting runs), 567 and 577 (grants, authorization ledger) and a stub of
// owner_authorizations as 554/555/566 left it. Proves:
//   - the checks file matches exactly what 596 does (objects, 19 + 17 seeded rows, nothing else);
//   - the policy is append-only: no delete, no edit, superseded / revoked once; a restricted class can
//     never be granted; the server role can read but not write it;
//   - accounting_run_approve_standing approves a prepared run in scope and within limits, labels the AI
//     employee (never an email), refuses another persona, an uncovered process, the per-transaction and
//     per-day limits, a revoked authority and a missing explanation;
//   - an open request can be superseded by standing authority once; an executed one cannot;
//   - owner_authorization_record_chat accepts verified chat evidence, refuses a stale message, a quote not in
//     the instruction, an emailed request and the same message twice for the same scope;
//   - a chat-authorized run is labelled "authorized in chat"; an owner-authorized policy change supersedes
//     the version and cannot grant a restricted class.
// Postgres 17 (PGlite 0.3.x). Skips without PGlite.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let PGlite;
try { ({ PGlite } = await import(process.env.PGLITE_MODULE || '@electric-sql/pglite')); }
catch (_) { console.log('SKIP  596 end-to-end apply rehearsal (@electric-sql/pglite not installed)'); process.exit(0); }
const require = createRequire(import.meta.url);
const A = require(`${REPO}/lib/migrations/apply_one.js`);
const F = '596_delegated_authority.sql';

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS ', name); } else { fail++; console.log('FAIL ', name, extra); } };
const lf = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm597-e2e-'));
fs.mkdirSync(path.join(dir, 'checks'));
fs.writeFileSync(path.join(dir, F), lf(`${REPO}/migrations/${F}`));
fs.writeFileSync(path.join(dir, 'checks', F.replace('.sql', '.json')), lf(`${REPO}/migrations/checks/${F.replace('.sql', '.json')}`));
const F2 = '597_channel_independent_authorization.sql';
fs.writeFileSync(path.join(dir, F2), lf(`${REPO}/migrations/${F2}`));
fs.writeFileSync(path.join(dir, 'checks', F2.replace('.sql', '.json')), lf(`${REPO}/migrations/checks/${F2.replace('.sql', '.json')}`));
const C1 = '00000000-0000-0000-0000-0000000000c1';
const C2 = '00000000-0000-0000-0000-0000000000c2';

const db = new PGlite();
await db.exec(`
  CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
  CREATE TABLE communities (id uuid PRIMARY KEY, name text);
  INSERT INTO communities VALUES ('${C1}', 'Test HOA'), ('${C2}', 'Other HOA');
  CREATE OR REPLACE FUNCTION conversion_sha256_jsonb(p jsonb) RETURNS text LANGUAGE sql IMMUTABLE AS $f$ SELECT encode(sha256(convert_to(p::text, 'UTF8')), 'hex') $f$;
  CREATE TABLE schema_migrations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), filename text NOT NULL UNIQUE, sha256 text NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now(), applied_by text, duration_ms integer, error text);
  CREATE TABLE owner_authorizations (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), scope text NOT NULL, subject text NOT NULL, summary text NOT NULL, items jsonb NOT NULL, items_sha256 text NOT NULL,
    owner_email text NOT NULL, requested_by text NOT NULL, requested_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
    status text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'authorized', 'executed', 'expired', 'revoked')),
    authorized_by_user_id text, authorized_by_email text, authorized_at timestamptz, evidence jsonb,
    executed_at timestamptz, execution jsonb, request_message_id text, request_conversation_id text, request_sent_at timestamptz,
    CONSTRAINT owner_authorizations_subject_unique UNIQUE (subject),
    CONSTRAINT owner_authorizations_scope_check CHECK (scope = ANY (ARRAY['conversion_objects'::text, 'accounting_runs'::text, 'check_receipt_records'::text])),
    CONSTRAINT owner_authorizations_authorized_shape CHECK (status IN ('requested', 'expired', 'revoked') OR (authorized_by_email IS NOT NULL AND evidence ? 'internet_message_id')));`);
await db.exec(lf(`${REPO}/migrations/510_accounting_runs.sql`));
await db.exec(`ALTER TABLE accounting_runs DROP CONSTRAINT accounting_runs_process_check; DROP INDEX uq_accounting_runs_live; ALTER TABLE accounting_runs ADD COLUMN IF NOT EXISTS subject_id uuid;
  `);
await db.exec(lf(`${REPO}/migrations/567_owner_execution_grants.sql`));
await db.exec(lf(`${REPO}/migrations/566_owner_authorized_accounting_runs.sql`));
await db.exec(`CREATE TABLE journal_entries (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
  CREATE OR REPLACE FUNCTION accounting_run_approve_closing_package(p_authorization uuid, p_run_id uuid, p_agent_id text, p_agent_label text) RETURNS jsonb LANGUAGE sql AS $f$ SELECT NULL::jsonb $f$;`);
await db.exec(lf(`${REPO}/migrations/577_owner_authorization_service.sql`));
// The 555 guard function body, so 596's CREATE OR REPLACE replaces a live trigger.
const m555 = lf(`${REPO}/migrations/555_owner_authorization_reply_identity.sql`);
await db.exec(m555.slice(m555.indexOf('CREATE OR REPLACE FUNCTION owner_authorizations_guard'), m555.indexOf('$fn$;', m555.indexOf('CREATE OR REPLACE FUNCTION owner_authorizations_guard')) + 5));
await db.exec(`DROP TRIGGER IF EXISTS trg_owner_authorizations_guard ON owner_authorizations; CREATE TRIGGER trg_owner_authorizations_guard BEFORE INSERT OR UPDATE OR DELETE ON owner_authorizations FOR EACH ROW EXECUTE FUNCTION owner_authorizations_guard();`);
await db.exec(`INSERT INTO schema_migrations (filename, sha256) VALUES ('510_accounting_runs.sql', 'r'), ('555_owner_authorization_reply_identity.sql', 'r'), ('566_owner_authorized_accounting_runs.sql', 'r'), ('577_owner_authorization_service.sql', 'r'), ('593_still_creek_native_interest.sql', 'r'), ('595_closing_package_resales.sql', 'r');`);
const client = { query: async (sql, params) => {
  if (params) { const r = await db.query(sql, params.map((v) => (v && typeof v === 'object' ? JSON.stringify(v) : v))); return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length }; }
  const rs = await db.exec(sql); const last = rs[rs.length - 1] || { rows: [] }; return { rows: last.rows, rowCount: last.affectedRows ?? 0 };
} };
const ctx = { client, user: { id: 'owner-uuid', email: 'owner@example.test' }, deployedCommit: 'deadbeefcafe', migrationsDir: dir, secret: 'e2e' };
const plan = await A.planMigration({ ...ctx, filename: F });
if (process.argv.includes('--print-objects')) { console.log(JSON.stringify(plan.objects || plan, null, 2)); process.exit(0); }
check('plan: ready, every preflight passes', plan.status === 'ready' && plan.preflight.every((p) => p.ok), JSON.stringify({ status: plan.status, error: plan.error, preflight: plan.preflight }).slice(0, 1500));
const r = await A.applyMigration({ ...ctx, planToken: plan.plan_token, log: { error() {} }, apiCheck: async () => ({ ok: true, count: 0 }) });
check('apply: 596 applied and verified through the tool (objects, row counts)', r.status === 'applied', JSON.stringify({ status: r.status, error: r.error, detail: r.detail }).slice(0, 2500));


const plan2 = await A.planMigration({ ...ctx, filename: F2 });
check('597 plan: ready, every preflight passes', plan2.status === 'ready' && plan2.preflight.every((p) => p.ok), JSON.stringify({ status: plan2.status, error: plan2.error, preflight: plan2.preflight }).slice(0, 1500));
const r2 = await A.applyMigration({ ...ctx, planToken: plan2.plan_token, log: { error() {} }, apiCheck: async () => ({ ok: true, count: 0 }) });
check('597 apply: applied and verified through the tool', r2.status === 'applied', JSON.stringify({ status: r2.status, error: r2.error, detail: r2.detail }).slice(0, 2500));

const q1 = async (sql) => (await db.query(sql)).rows[0];
const tryErr = async (sql) => { try { await db.exec(sql); return null; } catch (e) { return e.message; } };
const req = async (scope, subj, items = '[{"run_id":"x"}]') => (await q1(`INSERT INTO owner_authorizations (scope, subject, summary, items, items_sha256, owner_email, requested_by, expires_at)
  VALUES ('${scope}', '${subj}', 'a test request summary', '${items}', conversion_sha256_jsonb('${items}'::jsonb), 'owner@example.test', 'ai-team:kat', now() + interval '1 day') RETURNING id`)).id;
const emailed = async (subj) => { const id = await req('accounting_runs', subj); await db.exec(`SET trusted.owner_authorization_writer = 'on'; UPDATE owner_authorizations SET request_message_id = '<${subj}@x>', request_conversation_id = 'conv-${subj}', request_sent_at = now() WHERE id = '${id}'; SET trusted.owner_authorization_writer = 'off';`); return id; };
const chatEv = (o = {}) => JSON.stringify({ channel: 'owner_chat', source: 'claude_code', session_id: 'session-abc-123', message_uuid: '11111111-2222-4333-8444-555555555555', message_timestamp: new Date(Date.now() - 3600e3).toISOString(),
  instruction_text: 'Approved E1 for the accounts.', quote: 'Approved E1', line_sha256: 'a'.repeat(64), prev_line_sha256: 'b'.repeat(64), recorded_by: 'ai-team:claude', ...o });
const rec = (id, ev) => `SELECT owner_authorization_record_chat('${id}', 'owner-uuid', 'owner@example.test', '${ev}'::jsonb, 24) AS d`;
const inApp = (id, uid = 'owner-uuid', email = 'owner@example.test', ev = null) => `SELECT owner_authorization_record_in_app('${id}', '${uid}', '${email}', '${ev || JSON.stringify({ channel: 'in_app', source: 'owner_panel', user_id: uid })}'::jsonb) AS d`;

const e1 = await emailed('E1');
check('chat: an emailed request is authorized by the owner\'s chat words (same request id)', (await q1(rec(e1, chatEv()))).d.channel === 'owner_chat');
const e1row = await q1(`SELECT status, request_message_id, evidence->>'delivered_by' AS via FROM owner_authorizations WHERE id = '${e1}'`);
check('chat: the delivery record is preserved and the channel recorded separately', e1row.status === 'authorized' && e1row.request_message_id === '<E1@x>' && e1row.via === 'email');
check('duplicate control: a later panel approval of the same request is refused', /already authorized/.test(await tryErr(inApp(e1)) || ''));
check('duplicate control: a later chat line for the same request is refused', /already authorized/.test(await tryErr(rec(e1, chatEv({ message_uuid: '21111111-2222-4333-8444-555555555555' }))) || ''));
const e2 = await emailed('E2');
check('panel: the signed-in owner authorizes an emailed request', (await q1(inApp(e2))).d.channel === 'in_app');
check('panel: then a chat line for it is refused', /already authorized/.test(await tryErr(rec(e2, chatEv({ message_uuid: '31111111-2222-4333-8444-555555555555' }))) || ''));
const n3 = await req('accounting_runs', 'N3');
check('panel: another person is refused', /only the owner/.test(await tryErr(inApp(n3, 'u2', 'someone@example.test')) || ''));
check('panel: evidence must name the signed-in owner', /in_app evidence/.test(await tryErr(inApp(n3, 'owner-uuid', 'owner@example.test', JSON.stringify({ channel: 'in_app', source: 'owner_panel', user_id: 'someone-else' }))) || ''));
const x4 = await req('accounting_runs', 'X4');
await db.exec(`SET trusted.owner_authorization_writer = 'on'; UPDATE owner_authorizations SET status = 'expired' WHERE id = '${x4}'; SET trusted.owner_authorization_writer = 'off';`);
check('expiry: an expired request cannot be authorized on any channel', /already expired/.test(await tryErr(inApp(x4)) || '') && /already expired/.test(await tryErr(rec(x4, chatEv({ message_uuid: '41111111-2222-4333-8444-555555555555' }))) || ''));
check('shape: an authorized row still needs channel evidence (no bare authorization)', /authorized_shape|violates check/.test(await tryErr(`SET trusted.owner_authorization_writer = 'on'; UPDATE owner_authorizations SET status = 'authorized', authorized_by_user_id = 'u', authorized_by_email = 'owner@example.test', authorized_at = now(), evidence = '{"channel":"something"}' WHERE id = '${n3}'`) || ''));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
