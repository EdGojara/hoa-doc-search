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
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm596-e2e-'));
fs.mkdirSync(path.join(dir, 'checks'));
fs.writeFileSync(path.join(dir, F), lf(`${REPO}/migrations/${F}`));
fs.writeFileSync(path.join(dir, 'checks', F.replace('.sql', '.json')), lf(`${REPO}/migrations/checks/${F.replace('.sql', '.json')}`));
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

const q1 = async (sql) => (await db.query(sql)).rows[0];
const tryErr = async (sql) => { try { await db.exec(sql); return null; } catch (e) { return e.message; } };
if (r.status === 'applied') {
  const kat = await q1(`SELECT * FROM delegated_authorities WHERE persona = 'kat' AND action_class = 'journal_entry'`);
  check('seed: Kat holds journal_entry v1, granted via migration 596 with the instruction as evidence', kat && kat.version === 1 && kat.granted_via === '596_delegated_authority.sql' && /2026-11-28 instruction/.test(kat.granted_evidence));
  check('policy: a restricted class can never be granted', /not_restricted/.test(await tryErr(`INSERT INTO delegated_authorities (persona, action_class, description, granted_by, granted_evidence, granted_via) VALUES ('kat', 'refund', 'refunds by kat please', 'x', 'an evidence string long enough', '596_delegated_authority.sql')`) || ''));
  check('policy: a row cannot be edited', /cannot be changed/.test(await tryErr(`UPDATE delegated_authorities SET per_transaction_cents = 99999999 WHERE id = '${kat.id}'`) || ''));
  check('policy: a row cannot be deleted', /permanent/.test(await tryErr(`DELETE FROM delegated_authorities WHERE id = '${kat.id}'`) || ''));
  check('policy: the server role cannot insert or update', !(await q1(`SELECT has_table_privilege('service_role', 'delegated_authorities', 'INSERT') OR has_table_privilege('service_role', 'delegated_authorities', 'UPDATE') AS w`)).w);

  const run = async (process, preview, cid = C1) => (await q1(`INSERT INTO accounting_runs (community_id, process, period_month, run_date, preview, prepared_by) VALUES ('${cid}', '${process}', '2026-11-01', '2026-11-01', '${JSON.stringify(preview)}', 'Kat') RETURNING id`)).id;
  const appr = (auth, runId, persona, total, largest, ev = { explanation: 'Accrue the landscaping invoice' }) => `SELECT accounting_run_approve_standing('${auth}', '${runId}', '${persona}', ${total}, ${largest}, '[]'::jsonb, '${JSON.stringify(ev)}'::jsonb) AS d`;
  const r1 = await run('journal_entry', { items: [] });
  const d1 = (await q1(appr(kat.id, r1, 'kat', 50000, 50000))).d;
  check('standing approval: approved, labelled the AI employee under the authority (no email)', /^Kat Reed \(AI accounting manager\) under standing authority /.test(d1.approver) && !/@/.test(d1.approver));
  const ev1 = await q1(`SELECT detail FROM accounting_run_events WHERE run_id = '${r1}' AND event = 'approved'`);
  check('standing approval: the event records channel, authority, amount and evidence', ev1.detail.channel === 'standing_authority' && ev1.detail.authority_id === kat.id && Number(ev1.detail.amount_cents) === 50000);
  const r2 = await run('journal_entry', { items: [1] });
  check('standing approval: another persona is refused', /belongs to kat/.test(await tryErr(appr(kat.id, r2, 'emma', 100, 100)) || ''));
  check('standing approval: an entry over the per-transaction limit is refused', /over the standing limit/.test(await tryErr(appr(kat.id, r2, 'kat', 3000000, 2600000)) || ''));
  check('standing approval: the daily limit is enforced', /daily limit/.test(await tryErr(appr(kat.id, r2, 'kat', 9960000, 100)) || ''));
  check('standing approval: an explanation is required', /explanation/.test(await tryErr(appr(kat.id, r2, 'kat', 100, 100, {})) || ''));
  const r3 = await run('interest', { items: [2] });
  check('standing approval: a process the authority does not cover is refused', /does not cover interest/.test(await tryErr(appr(kat.id, r3, 'kat', 100, 100)) || ''));
  const rev = await q1(`SELECT * FROM delegated_authorities WHERE persona = 'kat' AND action_class = 'accrual'`);
  await db.exec(`SELECT delegated_authority_revoke('${rev.id}', 'owner@example.test', 'test revocation of accruals')`);
  const r4 = await run('cutoff_adjustment', { items: [3] });
  check('standing approval: a revoked authority is refused', /revoked/.test(await tryErr(appr(rev.id, r4, 'kat', 100, 100)) || ''));
  check('policy: revoked once', /revoked once/.test(await tryErr(`UPDATE delegated_authorities SET revoke_reason = 'a different reason entirely' WHERE id = '${rev.id}'`) || ''));

  // Supersession of an open request.
  const req = async (scope, subj, items = '[{"run_id":"x"}]') => (await q1(`INSERT INTO owner_authorizations (scope, subject, summary, items, items_sha256, owner_email, requested_by, expires_at)
    VALUES ('${scope}', '${subj}', 'a test request summary', '${items}', conversion_sha256_jsonb('${items}'::jsonb), 'owner@example.test', 'ai-team:kat', now() + interval '1 day') RETURNING id`)).id;
  const o1 = await req('accounting_runs', 'T1');
  check('supersede: an open request is retired by standing authority', (await q1(`SELECT owner_authorization_supersede('${o1}', '${kat.id}', '{"note":"standing authority covers it now"}') AS d`)).d.status === 'superseded');
  check('supersede: only once', /only an open request/.test(await tryErr(`SELECT owner_authorization_supersede('${o1}', '${kat.id}', '{"note":"standing authority covers it now"}')`) || ''));
  check('supersede: needs an active authority', /no active executing/.test(await tryErr(`SELECT owner_authorization_supersede('${await req('accounting_runs', 'T2')}', '${rev.id}', '{"note":"standing authority covers it now"}')`) || ''));

  // owner_chat.
  const chatEv = (o = {}) => JSON.stringify({ channel: 'owner_chat', source: 'claude_code', session_id: 'session-abc-123', message_uuid: '11111111-2222-4333-8444-555555555555', message_timestamp: new Date(Date.now() - 3600e3).toISOString(),
    instruction_text: 'Post run x now. I authorize run x.', quote: 'I authorize run x', line_sha256: 'a'.repeat(64), prev_line_sha256: 'b'.repeat(64), recorded_by: 'ai-team:claude', ...o });
  const rec = (id, ev) => `SELECT owner_authorization_record_chat('${id}', 'owner-uuid', 'owner@example.test', '${ev}'::jsonb, 24) AS d`;
  const c1 = await req('accounting_runs', 'C1');
  check('owner_chat: verified chat evidence authorizes the request', (await q1(rec(c1, chatEv()))).d.channel === 'owner_chat');
  check('owner_chat: the same message cannot authorize the same scope twice', /already recorded/.test(await tryErr(rec(await req('accounting_runs', 'C2'), chatEv())) || ''));
  check('owner_chat: a stale message is refused', /old; the limit/.test(await tryErr(rec(await req('accounting_runs', 'C3'), chatEv({ message_uuid: '21111111-2222-4333-8444-555555555555', message_timestamp: new Date(Date.now() - 30 * 3600e3).toISOString() }))) || ''));
  check('owner_chat: a quote not in the instruction is refused', /verbatim/.test(await tryErr(rec(await req('accounting_runs', 'C4'), chatEv({ message_uuid: '31111111-2222-4333-8444-555555555555', quote: 'I authorize everything' }))) || ''));
  const c5 = await req('accounting_runs', 'C5');
  await db.exec(`SET trusted.owner_authorization_writer = 'on'; UPDATE owner_authorizations SET request_message_id = '<m@x>', request_conversation_id = 'conv-12345' WHERE id = '${c5}'; SET trusted.owner_authorization_writer = 'off';`);
  check('owner_chat: a request sent by email is authorized only by the reply', /sent by email/.test(await tryErr(rec(c5, chatEv({ message_uuid: '41111111-2222-4333-8444-555555555555' }))) || ''));
  check('owner_chat: another person cannot use it', /only the owner/.test(await tryErr(`SELECT owner_authorization_record_chat('${await req('accounting_runs', 'C6')}', 'u', 'someone@example.test', '${chatEv({ message_uuid: '51111111-2222-4333-8444-555555555555' })}'::jsonb, 24)`) || ''));
  // A chat-authorized run is labelled truthfully.
  const r5 = await run('journal_entry', { items: [5] });
  const fp = (await q1(`SELECT accounting_run_fingerprint('${r5}') AS f`)).f;
  const items = JSON.stringify([{ run_id: r5, fingerprint: fp, include: [] }]);
  const c7 = await req('accounting_runs', 'C7', items);
  await db.exec(rec(c7, chatEv({ message_uuid: '61111111-2222-4333-8444-555555555555' })));
  const d7 = (await q1(`SELECT accounting_run_approve_delegated('${c7}', '${r5}', 'ai-team:kat', 'Kat') AS d`)).d;
  check('owner_chat: the run approver reads "(owner, authorized in chat <ts>, message <uuid> ...)"', /\(owner, authorized in chat .*, message 61111111-2222-4333-8444-555555555555, owner authorization /.test(d7.approver), d7.approver);

  // Policy changes the owner authorizes.
  const preq = async (spec) => (await q1(`SELECT owner_authorization_request_policy('Policy ${Math.random()}', 'a policy change request', '${JSON.stringify(spec)}'::jsonb, 'owner@example.test', 'ai-team:claude', 24) AS d`)).d;
  check('policy change: a restricted class cannot even be requested', /restricted class/.test(await tryErr(`SELECT owner_authorization_request_policy('P-x', 'a policy change request', '[{"op":"grant","persona":"kat","action_class":"write_off","description":"write offs"}]'::jsonb, 'owner@example.test', 'c', 24)`) || ''));
  const p1 = await preq([{ op: 'grant', persona: 'kat', action_class: 'journal_entry', description: 'Journal entries with a higher limit', per_transaction_cents: 5000000, per_day_cents: 20000000, conditions: { processes: ['journal_entry'], materiality_cents: 1500000 } }]);
  await db.exec(rec(p1.id, chatEv({ message_uuid: '71111111-2222-4333-8444-555555555555' })));
  const ap = (await q1(`SELECT delegated_authority_apply_authorized('${p1.id}', 'ai-team:claude') AS d`)).d;
  const v2 = await q1(`SELECT * FROM delegated_authorities WHERE persona = 'kat' AND action_class = 'journal_entry' AND superseded_at IS NULL AND revoked_at IS NULL`);
  const v1 = await q1(`SELECT * FROM delegated_authorities WHERE id = '${kat.id}'`);
  check('policy change: version 2 is active, version 1 superseded and pointing at it', v2.version === 2 && Number(v2.per_transaction_cents) === 5000000 && v1.superseded_at && v1.superseded_by === v2.id && ap.applied.length === 1, JSON.stringify({ v2, v1 }).slice(0, 400));
  check('policy change: granted via the owner authorization, with its channel', v2.granted_via === `owner_authorization:${p1.id}` && /owner_chat/.test(v2.granted_evidence));
  check('policy change: applied once (the request is executed)', /no authorized policy change/.test(await tryErr(`SELECT delegated_authority_apply_authorized('${p1.id}', 'ai-team:claude')`) || ''));
  check('policy: superseded once', /superseded once/.test(await tryErr(`UPDATE delegated_authorities SET superseded_at = now() + interval '1 day' WHERE id = '${kat.id}'`) || ''));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
