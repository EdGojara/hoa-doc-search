// tests/sql/617_619_ai_homeowner_records_e2e.mjs — migrations 617 (AI actor in audit_events, #572)
// and 619 (the AI path for homeowner mailing addresses and contact methods), applied END TO END
// through the single-migration tool with their REAL checks files, on a world built from the REAL
// migration 549 (mailing address management) and the 545 audit_events shape. Synthetic data only.
// Proves:
//   617   human events are unchanged; an AI event names a roster persona and exactly one authority;
//         an AI event naming an employee, no authority, two authorities, an unknown persona or a
//         restricted class is refused; the trail stays append-only; a retried key records once.
//   619   no row changes on apply; the staff function is untouched and still writes as before;
//         the AI mailing path needs an ACTIVE homeowner_record_update authority of that persona,
//         source evidence and an idempotency key; it writes the contact (ai_verified_document),
//         the history (AI actor, no employee), the letter flags and one AI audit event; a retry is a
//         duplicate (nothing written); an import cannot replace an AI-verified address; an employee-
//         entered address is NOT replaced (review_required) unless Amanda's review cleared it AND the
//         evidence is newer; a revoked authority, another persona's authority or another class is
//         refused. Contact methods: an opt-out is always honoured; an opt-in needs the homeowner's own
//         message and goes to review over an opt-out; a different primary email needs the homeowner's
//         own message or review; adds are idempotent; the history is append-only.
// Postgres 17 (PGlite 0.3.x). Skips without PGlite.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let PGlite;
try { ({ PGlite } = await import(process.env.PGLITE_MODULE || '@electric-sql/pglite')); }
catch (_) { console.log('SKIP  617/619 AI homeowner records e2e (@electric-sql/pglite not installed)'); process.exit(0); }
const require = createRequire(import.meta.url);
const A = require(`${REPO}/lib/migrations/apply_one.js`);
const F617 = '617_ai_actor_audit_identity.sql';
const F619 = '619_ai_homeowner_record_maintenance.sql';

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS ', name); } else { fail++; console.log('FAIL ', name, extra); } };
const lf = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm617-619-e2e-'));
fs.mkdirSync(path.join(dir, 'checks'));
for (const F of [F617, F619]) {
  fs.writeFileSync(path.join(dir, F), lf(`${REPO}/migrations/${F}`));
  fs.writeFileSync(path.join(dir, 'checks', F.replace('.sql', '.json')), lf(`${REPO}/migrations/checks/${F.replace('.sql', '.json')}`));
}

const STAFF = '00000000-0000-4000-8000-0000000000a1';
const C1 = 'a0000000-0000-4000-8000-000000000001';
const C2 = 'a0000000-0000-4000-8000-000000000002';
const PAT = '10000000-0000-4000-8000-000000000001';   // imported address, owns lot A
const SAM = '10000000-0000-4000-8000-000000000002';   // staff-entered address, owns lot B
const LEE = '10000000-0000-4000-8000-000000000003';   // contact methods, owns lot C
const OTH = '10000000-0000-4000-8000-000000000004';   // owns a lot in C2 only
const LOT = (n) => `20000000-0000-4000-8000-00000000000${n}`;
const LTR = (n) => `30000000-0000-4000-8000-00000000000${n}`;
const DOC = '40000000-0000-4000-8000-000000000001';
const MSG_PAT = '50000000-0000-4000-8000-000000000001';   // from Pat's address on file
const MSG_LEE = '50000000-0000-4000-8000-000000000002';   // from Lee's address on file
const MSG_NEW = '50000000-0000-4000-8000-000000000003';   // from an unknown address
const MSG_OLD = '50000000-0000-4000-8000-000000000004';   // older than the staff entry
const OBJ = '60000000-0000-4000-8000-000000000001';
const AUTH = { amanda: '70000000-0000-4000-8000-0000000000a1', reese: '70000000-0000-4000-8000-0000000000b1', claire: '70000000-0000-4000-8000-0000000000c1', revoked: '70000000-0000-4000-8000-0000000000d1', other: '70000000-0000-4000-8000-0000000000e1', scoped: '70000000-0000-4000-8000-0000000000f1' };

const VIEW_457 = (() => {
  const src = lf(`${REPO}/migrations/457_current_tenure_reader_views.sql`);
  const m = /CREATE OR REPLACE VIEW v_current_property_owners AS[\s\S]*?;/.exec(src);
  return m[0];
})();
const M545 = lf(`${REPO}/migrations/545_audit_events_and_closure_outcomes.sql`);
const A545 = M545.indexOf('CREATE TABLE IF NOT EXISTS audit_events');
const AUDIT_545 = M545.slice(A545, M545.indexOf('-- 2) violations', A545));

const db = new PGlite();
await db.exec(`
  CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
  GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
  CREATE OR REPLACE FUNCTION trusted_set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at = now(); RETURN NEW; END $$;
  CREATE TABLE communities (id uuid PRIMARY KEY, name text);
  CREATE TABLE user_profiles (id uuid PRIMARY KEY, email text, full_name text, role text NOT NULL DEFAULT 'staff', is_active boolean NOT NULL DEFAULT true);
  CREATE TABLE contacts (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), full_name text NOT NULL, primary_email text, secondary_email text, primary_phone text,
    mailing_address text, notes text, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
    mailing_street text, mailing_city text, mailing_state text DEFAULT 'TX', mailing_zip text,
    sms_opt_in boolean NOT NULL DEFAULT false, sms_opt_in_at timestamptz, sms_opt_in_source text, sms_opt_out boolean NOT NULL DEFAULT false,
    sms_opt_out_at timestamptz, email_opt_out boolean NOT NULL DEFAULT false, email_opt_out_at timestamptz);
  CREATE TABLE contact_methods (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), contact_id uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
    method_type text NOT NULL CHECK (method_type IN ('email', 'phone')), subtype text, value text NOT NULL, label text, is_primary boolean NOT NULL DEFAULT false,
    notes text, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE properties (id uuid PRIMARY KEY, community_id uuid NOT NULL REFERENCES communities(id), street_address text NOT NULL, unit text,
    city text, state text, zip text, property_type text, lot_number text, latitude numeric, longitude numeric, boundary jsonb,
    vantaca_account_id text, trusted_account_number text, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE property_ownerships (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), property_id uuid NOT NULL REFERENCES properties(id), contact_id uuid NOT NULL REFERENCES contacts(id),
    start_date date NOT NULL, end_date date, vesting text, is_primary boolean NOT NULL DEFAULT false, source text,
    created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE ownership_tenures (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), property_id uuid NOT NULL REFERENCES properties(id), kind text NOT NULL, start_date date, end_date date);
  ${VIEW_457}
  CREATE TABLE interactions (id uuid PRIMARY KEY, community_id uuid REFERENCES communities(id), property_id uuid REFERENCES properties(id), contact_id uuid REFERENCES contacts(id),
    violation_id uuid, type text, status text, delivery_method text, printed_at timestamptz, mailed_at timestamptz, created_at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE letter_mailing_evidence (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), interaction_id uuid NOT NULL REFERENCES interactions(id), community_id uuid NOT NULL, outcome text NOT NULL);
  CREATE TABLE letter_mail_holds (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), interaction_id uuid NOT NULL REFERENCES interactions(id), community_id uuid NOT NULL REFERENCES communities(id),
    reason text NOT NULL, directed_by text NOT NULL, directed_at timestamptz NOT NULL DEFAULT now(), released_at timestamptz, released_by_user_id uuid REFERENCES user_profiles(id), release_reason text);
  CREATE TABLE collection_notices (id uuid PRIMARY KEY, community_id uuid NOT NULL REFERENCES communities(id), property_id uuid NOT NULL REFERENCES properties(id), status text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE library_documents (id uuid PRIMARY KEY, community_id uuid, title text, uploaded_at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE email_messages (id uuid PRIMARY KEY, mailbox text NOT NULL DEFAULT 'info@', direction text NOT NULL DEFAULT 'inbound', sender_email text, received_at timestamptz, sent_at timestamptz,
    resolved_contact_id uuid REFERENCES contacts(id), created_at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE objectives (id uuid PRIMARY KEY, subject_key text, status text NOT NULL DEFAULT 'open');
  CREATE TABLE owner_authorizations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), scope text NOT NULL DEFAULT 'x');
  CREATE TABLE delegated_authorities (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), persona text NOT NULL, action_class text NOT NULL, version integer NOT NULL DEFAULT 1,
    description text NOT NULL DEFAULT 'synthetic authority', executes boolean NOT NULL DEFAULT true, scope_all_communities boolean NOT NULL DEFAULT true,
    scope_community_ids uuid[] NOT NULL DEFAULT '{}', per_transaction_cents bigint, per_day_cents bigint, conditions jsonb NOT NULL DEFAULT '{}'::jsonb,
    escalate_if jsonb NOT NULL DEFAULT '[]'::jsonb, granted_by text NOT NULL DEFAULT 'Owner', granted_evidence text NOT NULL DEFAULT 'synthetic grant evidence text',
    granted_at timestamptz NOT NULL DEFAULT now(), granted_via text NOT NULL DEFAULT 'owner_authorization:00000000-0000-0000-0000-000000000000',
    superseded_at timestamptz, superseded_by uuid, revoked_at timestamptz, revoked_by text, revoke_reason text);
  CREATE TABLE schema_migrations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), filename text NOT NULL UNIQUE, sha256 text NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now(), applied_by text, duration_ms integer, error text);
`);
await db.exec(`BEGIN; ${AUDIT_545} COMMIT;`);
await db.exec(lf(`${REPO}/migrations/549_mailing_address_management.sql`));
await db.exec(`
  GRANT SELECT, INSERT, UPDATE, DELETE ON contacts, contact_methods, properties, property_ownerships, ownership_tenures, interactions, collection_notices, objectives TO service_role;
  GRANT SELECT ON library_documents, email_messages, delegated_authorities, owner_authorizations, user_profiles, letter_mailing_evidence TO service_role;
  GRANT SELECT, INSERT, UPDATE ON letter_mail_holds TO service_role;
  INSERT INTO schema_migrations (filename, sha256) VALUES ('545_audit_events_and_closure_outcomes.sql', 'r'), ('549_mailing_address_management.sql', 'r'), ('577_owner_authorization_service.sql', 'r'), ('596_delegated_authority.sql', 'r');
  INSERT INTO communities VALUES ('${C1}', 'Example Park HOA'), ('${C2}', 'Sample Ridge HOA');
  INSERT INTO user_profiles (id, email, full_name, role) VALUES ('${STAFF}', 'staff@example.test', 'Sample Staff', 'staff');
  INSERT INTO contacts (id, full_name, primary_email, primary_phone, mailing_address, mailing_street, mailing_city, mailing_state, mailing_zip) VALUES
    ('${PAT}', 'Pat Example', 'pat@example.test', NULL, '1 Sample Way, Houston, TX 77001', '1 Sample Way', 'Houston', 'TX', '77001'),
    ('${SAM}', 'Sam Example', 'sam@example.test', NULL, '2 Sample Way, Houston, TX 77001', '2 Sample Way', 'Houston', 'TX', '77001'),
    ('${LEE}', 'Lee Example', 'lee@example.test', '(832) 555-0100', '3 Sample Way, Houston, TX 77001', '3 Sample Way', 'Houston', 'TX', '77001'),
    ('${OTH}', 'Other Example', 'oth@example.test', NULL, NULL, NULL, NULL, 'TX', NULL);
  INSERT INTO properties (id, community_id, street_address, city, state, zip) VALUES
    ('${LOT(1)}', '${C1}', '1 Sample Way', 'Houston', 'TX', '77001'), ('${LOT(2)}', '${C1}', '2 Sample Way', 'Houston', 'TX', '77001'),
    ('${LOT(3)}', '${C1}', '3 Sample Way', 'Houston', 'TX', '77001'), ('${LOT(4)}', '${C2}', '4 Sample Way', 'Houston', 'TX', '77001');
  INSERT INTO property_ownerships (property_id, contact_id, start_date, is_primary) VALUES
    ('${LOT(1)}', '${PAT}', '2020-01-01', true), ('${LOT(2)}', '${SAM}', '2020-01-01', true), ('${LOT(3)}', '${LEE}', '2020-01-01', true), ('${LOT(4)}', '${OTH}', '2020-01-01', true);
  INSERT INTO ownership_tenures (property_id, kind, start_date) VALUES ('${LOT(1)}', 'owner', '2020-01-01'), ('${LOT(2)}', 'owner', '2020-01-01'), ('${LOT(3)}', 'owner', '2020-01-01'), ('${LOT(4)}', 'owner', '2020-01-01');
  INSERT INTO interactions (id, community_id, property_id, type, status, delivery_method) VALUES
    ('${LTR(1)}', '${C1}', '${LOT(1)}', 'violation_letter', 'approved', 'first_class_mail'), ('${LTR(2)}', '${C1}', '${LOT(1)}', 'violation_letter', 'sent', 'first_class_mail');
  UPDATE interactions SET mailed_at = now() WHERE id = '${LTR(2)}';
  INSERT INTO contact_methods (contact_id, method_type, value, is_primary) VALUES ('${LEE}', 'email', 'lee@example.test', true), ('${LEE}', 'phone', '(832) 555-0100', true);
  INSERT INTO library_documents (id, community_id, title, uploaded_at) VALUES ('${DOC}', '${C1}', 'Synthetic change-of-address form', now());
  INSERT INTO email_messages (id, sender_email, received_at, resolved_contact_id) VALUES
    ('${MSG_PAT}', 'PAT@example.test', now(), '${PAT}'), ('${MSG_LEE}', 'lee@example.test', now(), '${LEE}'),
    ('${MSG_NEW}', 'stranger@example.test', now(), NULL), ('${MSG_OLD}', 'sam@example.test', now() - interval '30 days', '${SAM}');
  INSERT INTO objectives (id, subject_key, status) VALUES ('${OBJ}', 'standing_review:amanda:homeowner_record_update:abc', 'open');
  INSERT INTO delegated_authorities (id, persona, action_class) VALUES ('${AUTH.amanda}', 'amanda', 'homeowner_record_update'), ('${AUTH.reese}', 'reese', 'homeowner_record_update'),
    ('${AUTH.claire}', 'claire', 'homeowner_record_update'), ('${AUTH.other}', 'reese', 'ownership_transfer');
  INSERT INTO delegated_authorities (id, persona, action_class, revoked_at, revoked_by, revoke_reason) VALUES ('${AUTH.revoked}', 'amanda', 'homeowner_record_update', now(), 'Owner', 'synthetic revoke');
  INSERT INTO delegated_authorities (id, persona, action_class, scope_all_communities, scope_community_ids) VALUES ('${AUTH.scoped}', 'claire', 'homeowner_record_update', false, ARRAY['${C2}'::uuid]);
  INSERT INTO audit_events (community_id, actor_user_id, actor_name, entity_type, entity_id, action, reason) VALUES ('${C1}', '${STAFF}', 'Sample Staff', 'contact', '${PAT}', 'contact.viewed', 'pre-existing human event');
`);
// The staff entry for Sam (through the unchanged 549 staff function), BEFORE 617/619.
await db.exec(`SELECT set_contact_mailing_address('${SAM}', '22 Staff Rd', NULL, 'Katy', 'TX', '77450', NULL, 'Owner phoned the office', '${STAFF}', NULL)`);

const client = { query: async (sql, params) => {
  if (params) { const r = await db.query(sql, params.map((v) => (v && typeof v === 'object' ? JSON.stringify(v) : v))); return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length }; }
  const rs = await db.exec(sql); const last = rs[rs.length - 1] || { rows: [] }; return { rows: last.rows, rowCount: last.affectedRows ?? 0 };
} };
const ctx = { client, user: { id: 'owner-uuid', email: 'owner@example.test' }, deployedCommit: 'deadbeefcafe', migrationsDir: dir, secret: 'e2e' };
const q1 = async (sql) => (await db.query(sql)).rows[0];
const tryErr = async (sql) => { try { await db.exec(sql); return null; } catch (e) { return e.message; } };
const snap = async (t, cols = '*') => (await q1(`SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) h, count(*)::int n FROM (SELECT ${cols} FROM ${t}) x`));
const AUDIT_COLS = 'id, community_id, actor_user_id, actor_name, entity_type, entity_id, action, field, previous_value, new_value, reason, route, record_ownership, created_at';
const CONTACT_COLS = 'id, full_name, primary_email, primary_phone, mailing_address, mailing_street, mailing_city, mailing_state, mailing_zip, mailing_address_source, mailing_address_updated_at, mailing_address_updated_by, sms_opt_in, sms_opt_out, email_opt_out, updated_at';
async function applyOne(F) {
  const plan = await A.planMigration({ ...ctx, filename: F });
  if (process.argv.includes('--print-objects')) { console.log(F, JSON.stringify(plan.objects || plan, null, 2)); }
  check(`${F}: plan ready, every preflight passes`, plan.status === 'ready' && plan.preflight.every((p) => p.ok), JSON.stringify({ status: plan.status, error: plan.error, reason: plan.reason, preflight: plan.preflight }).slice(0, 2000));
  const r = await A.applyMigration({ ...ctx, planToken: plan.plan_token, log: { error() {} }, apiCheck: async () => ({ ok: true, count: 0 }) });
  check(`${F}: applied and verified through the tool (objects, row counts, protected rows)`, r.status === 'applied', JSON.stringify({ status: r.status, error: r.error, detail: r.detail }).slice(0, 20000));
  return r.status === 'applied';
}

// ---- 617 ------------------------------------------------------------------------
const auditBefore = await snap('audit_events', AUDIT_COLS);
if (!(await applyOne(F617))) { console.log(`\n${pass} passed, ${fail} failed`); process.exit(1); }
check('617: existing events unchanged', (await snap('audit_events', AUDIT_COLS)).h === auditBefore.h);
const ins = (cols, vals) => `INSERT INTO audit_events (entity_type, entity_id, action, reason, ${cols}) VALUES ('contact', 'x', 'test.action', 'synthetic reason', ${vals})`;
check('617: a human event is accepted exactly as before', !(await tryErr(ins('actor_user_id, actor_name', `'${STAFF}', 'Sample Staff'`))));
check('617: an AI event under a standing authority is accepted', !(await tryErr(ins('actor_persona, delegated_authority_id', `'reese', '${AUTH.reese}'`))));
check('617: an AI event under a mapped authority class is accepted', !(await tryErr(ins('actor_persona, authority_class', `'annie', 'acc_routine_decision'`))));
check('617: an AI event naming an employee is refused (no impersonation)', /actor_kind/.test(await tryErr(ins('actor_user_id, actor_persona, delegated_authority_id', `'${STAFF}', 'reese', '${AUTH.reese}'`)) || ''));
check('617: an AI event with no authority is refused', /actor_kind/.test(await tryErr(ins('actor_persona', `'reese'`)) || ''));
check('617: an AI event with two authority references is refused', /actor_kind/.test(await tryErr(ins('actor_persona, delegated_authority_id, authority_class', `'reese', '${AUTH.reese}', 'ownership_transfer'`)) || ''));
check('617: an event with no actor at all is refused', /actor_kind/.test(await tryErr(ins('actor_name', `'nobody'`)) || ''));
check('617: an unknown persona is refused', /actor_persona_check/.test(await tryErr(ins('actor_persona, authority_class', `'zed', 'x_class'`)) || ''));
check('617: a restricted class is never an AI authority', /authority_class_check/.test(await tryErr(ins('actor_persona, authority_class', `'kat', 'write_off'`)) || ''));
check('617: a missing standing authority is refused (FK)', /fkey/.test(await tryErr(ins('actor_persona, delegated_authority_id', `'reese', '${OBJ}'`)) || ''));
check('617: an idempotency key records once', !(await tryErr(ins('actor_persona, delegated_authority_id, idempotency_key', `'reese', '${AUTH.reese}', 'key-once-123'`)))
  && /uq_audit_events_idempotency_key|duplicate/.test(await tryErr(ins('actor_persona, delegated_authority_id, idempotency_key', `'reese', '${AUTH.reese}', 'key-once-123'`)) || ''));
check('617: the trail is still append-only', /append-only/.test(await tryErr(`UPDATE audit_events SET reason = 'x' WHERE actor_persona = 'reese'`) || '') && /append-only/.test(await tryErr(`DELETE FROM audit_events WHERE actor_persona = 'reese'`) || ''));

// ---- 619 ------------------------------------------------------------------------
const CHANGE_COLS = 'id, contact_id, community_id, kind, previous_address, new_address, reason, changed_by_user_id, changed_by_name, writer, created_at';
const before619 = { contacts: await snap('contacts', CONTACT_COLS), methods: await snap('contact_methods'), changes: await snap('contact_mailing_address_changes', CHANGE_COLS) };
const staffSrcBefore = (await q1(`SELECT md5(prosrc) h FROM pg_proc WHERE proname = 'set_contact_mailing_address'`)).h;
if (!(await applyOne(F619))) { console.log(`\n${pass} passed, ${fail} failed`); process.exit(1); }
check('619: no contact, contact method or history row changed on apply', (await snap('contacts', CONTACT_COLS)).h === before619.contacts.h && (await snap('contact_methods')).h === before619.methods.h && (await snap('contact_mailing_address_changes', CHANGE_COLS)).h === before619.changes.h);
check('619: the staff function is byte-identical', (await q1(`SELECT md5(prosrc) h FROM pg_proc WHERE proname = 'set_contact_mailing_address'`)).h === staffSrcBefore);

const ev = (o) => JSON.stringify({ basis: 'the homeowner wrote with the new mailing address', ...o }).replace(/'/g, "''");
const mail = (contact, street, persona, auth, evidence, key, review = null) => `SELECT set_contact_mailing_address_ai('${contact}', '${street}', NULL, 'Austin', 'tx', '78701', NULL, 'Homeowner moved', '${persona}', '${auth}', '${evidence}'::jsonb, '${key}', ${review ? `'${JSON.stringify(review)}'::jsonb` : 'NULL'}, 'test') AS j`;
const run = async (sql) => { try { return { j: (await q1(sql)).j }; } catch (e) { return { err: e.message }; } };

// Refusals first (nothing written).
check('mailing: no idempotency key is refused', /idempotency key/.test((await run(mail(PAT, '9 New St', 'amanda', AUTH.amanda, ev({ email_message_id: MSG_PAT }), ''))).err || ''));
check('mailing: no source is refused', /name the source/.test((await run(mail(PAT, '9 New St', 'amanda', AUTH.amanda, ev({}), 'key-nosource-1'))).err || ''));
check('mailing: a source document not on file is refused', /not on file/.test((await run(mail(PAT, '9 New St', 'amanda', AUTH.amanda, ev({ document_id: OBJ }), 'key-nodoc-1'))).err || ''));
check('mailing: a basis under 10 characters is refused', /basis/.test((await run(mail(PAT, '9 New St', 'amanda', AUTH.amanda, JSON.stringify({ basis: 'short', document_id: DOC }), 'key-basis-1'))).err || ''));
check('mailing: a revoked authority is refused', /no longer active/.test((await run(mail(PAT, '9 New St', 'amanda', AUTH.revoked, ev({ document_id: DOC }), 'key-revoked-1'))).err || ''));
check("mailing: another persona's authority is refused", /belongs to reese/.test((await run(mail(PAT, '9 New St', 'amanda', AUTH.reese, ev({ document_id: DOC }), 'key-persona-1'))).err || ''));
check('mailing: an authority of another class is refused', /does not cover/.test((await run(mail(PAT, '9 New St', 'reese', AUTH.other, ev({ document_id: DOC }), 'key-class-1'))).err || ''));
check('mailing: an authority scoped to another association is refused', /outside authority/.test((await run(mail(PAT, '9 New St', 'claire', AUTH.scoped, ev({ document_id: DOC }), 'key-scope-1'))).err || ''));
check('mailing: a teammate outside the record lane is refused', /not an AI teammate that maintains/.test((await run(mail(PAT, '9 New St', 'kat', AUTH.amanda, ev({ document_id: DOC }), 'key-kat-1'))).err || ''));
check('mailing: refusals wrote nothing', (await snap('contacts', CONTACT_COLS)).h === before619.contacts.h && (await q1(`SELECT count(*)::int n FROM audit_events WHERE actor_persona IS NOT NULL AND entity_type = 'contact' AND entity_id <> 'x'`)).n === 0);

// The change.
const m1 = await run(mail(PAT, '9 New St', 'amanda', AUTH.amanda, ev({ email_message_id: MSG_PAT }), 'key-pat-move-1'));
check('mailing: Amanda changes an imported address from the homeowner\'s email', m1.j && m1.j.status === 'changed' && m1.j.letters_flagged === 1, JSON.stringify(m1));
const pat = await q1(`SELECT * FROM contacts WHERE id = '${PAT}'`);
check('mailing: the contact carries the address, source ai_verified_document, the persona, and no employee', pat.mailing_address === '9 New St, Austin, TX 78701' && pat.mailing_address_source === 'ai_verified_document' && pat.mailing_address_updated_by_persona === 'amanda' && pat.mailing_address_updated_by === null, JSON.stringify(pat));
const h = await q1(`SELECT * FROM contact_mailing_address_changes WHERE contact_id = '${PAT}'`);
check('mailing: one history row with the AI actor, the authority, the evidence and the key (no employee)', h.kind === 'ai_change' && h.changed_by_persona === 'amanda' && h.changed_by_user_id === null && h.delegated_authority_id === AUTH.amanda && h.evidence.email_message_id === MSG_PAT && h.idempotency_key === 'key-pat-move-1');
const a = await q1(`SELECT * FROM audit_events WHERE entity_id = '${PAT}' AND action = 'mailing_address.changed'`);
check('mailing: one AI audit event: persona, standing authority, evidence, previous and new address', a && a.actor_user_id === null && a.actor_persona === 'amanda' && a.delegated_authority_id === AUTH.amanda && a.evidence.email_message_id === MSG_PAT && a.previous_value.street === '1 Sample Way' && a.new_value.street === '9 New St');
check('mailing: the unmailed letter is flagged and held; the mailed one is not', (await q1(`SELECT count(*)::int n FROM mailing_address_letter_reviews WHERE interaction_id = '${LTR(1)}'`)).n === 1 && (await q1(`SELECT count(*)::int n FROM mailing_address_letter_reviews WHERE interaction_id = '${LTR(2)}'`)).n === 0
  && (await q1(`SELECT count(*)::int n FROM letter_mail_holds WHERE interaction_id = '${LTR(1)}' AND released_at IS NULL AND directed_by LIKE 'Amanda (AI teammate)%'`)).n === 1);
const cBefore = await snap('contact_mailing_address_changes'); const aBefore = await snap('audit_events');
const m2 = await run(mail(PAT, '9 New St', 'amanda', AUTH.amanda, ev({ email_message_id: MSG_PAT }), 'key-pat-move-1'));
check('mailing: the same request again (same key) is a duplicate and writes nothing', m2.j && m2.j.status === 'duplicate' && m2.j.change_id === m1.j.change_id && (await snap('contact_mailing_address_changes')).h === cBefore.h && (await snap('audit_events')).h === aBefore.h);
const m3 = await run(mail(PAT, '9 New St', 'reese', AUTH.reese, ev({ document_id: DOC }), 'key-pat-move-2'));
check('mailing: the same address from another source is unchanged (nothing written)', m3.j && m3.j.status === 'unchanged' && (await snap('contact_mailing_address_changes')).h === cBefore.h);
await db.exec(`UPDATE contacts SET mailing_address = '77 Import Ln, Houston, TX 77002' WHERE id = '${PAT}'`);
check('mailing: an import cannot replace an AI-verified address (kept, recorded)', (await q1(`SELECT mailing_address FROM contacts WHERE id = '${PAT}'`)).mailing_address === '9 New St, Austin, TX 78701'
  && (await q1(`SELECT count(*)::int n FROM contact_mailing_address_changes WHERE contact_id = '${PAT}' AND kind = 'sync_blocked' AND reason LIKE '%verified from a source document%'`)).n === 1);

// The staff-entered rule.
const s1 = await run(mail(SAM, '5 Other St', 'claire', AUTH.claire, ev({ email_message_id: MSG_PAT }), 'key-sam-1'));
const sam1 = await q1(`SELECT mailing_address, mailing_address_source FROM contacts WHERE id = '${SAM}'`);
check('staff-entered: an AI change is NOT applied; it returns review_required', s1.j && s1.j.status === 'review_required' && s1.j.reason === 'staff_entered' && sam1.mailing_address === '22 Staff Rd, Katy, TX 77450' && sam1.mailing_address_source === 'staff', JSON.stringify({ s1, sam1 }));
check('staff-entered: the attempt is in the audit trail (once per key)', (await q1(`SELECT count(*)::int n FROM audit_events WHERE entity_id = '${SAM}' AND action = 'mailing_address.ai_review_required' AND actor_persona = 'claire'`)).n === 1
  && (await run(mail(SAM, '5 Other St', 'claire', AUTH.claire, ev({ email_message_id: MSG_PAT }), 'key-sam-1'))).j.status === 'review_required'
  && (await q1(`SELECT count(*)::int n FROM audit_events WHERE entity_id = '${SAM}' AND action = 'mailing_address.ai_review_required'`)).n === 1);
const review = { by: 'ai-team:amanda', note: 'Checked the homeowner email against the file: newer than the office entry', objective_id: OBJ };
const s2 = await run(mail(SAM, '5 Other St', 'claire', AUTH.claire, ev({ email_message_id: MSG_OLD }), 'key-sam-2', review));
check('staff-entered: a cleared review with OLDER evidence still does not replace it', s2.j && s2.j.status === 'review_required' && (await q1(`SELECT mailing_address_source FROM contacts WHERE id = '${SAM}'`)).mailing_address_source === 'staff', JSON.stringify(s2));
const s3 = await run(mail(SAM, '5 Other St', 'claire', AUTH.claire, ev({ document_id: DOC }), 'key-sam-3', { ...review, by: 'ai-team:claire' }));
check('staff-entered: a review by anyone but Amanda does not count', s3.j && s3.j.status === 'review_required');
check('evidence: a source dated in the future is refused', /future/.test((await run(mail(SAM, '5 Other St', 'claire', AUTH.claire, ev({ document_id: DOC, dated_at: '2099-01-01' }), 'key-sam-future', review))).err || ''));
const s4 = await run(mail(SAM, '5 Other St', 'claire', AUTH.claire, ev({ document_id: DOC, dated_at: new Date().toISOString() }), 'key-sam-4', review));
const sam4 = await q1(`SELECT * FROM contacts WHERE id = '${SAM}'`);
check("staff-entered: Amanda's cleared review AND newer evidence apply it, recorded as reviewed", s4.j && s4.j.status === 'changed' && sam4.mailing_address_source === 'ai_verified_document'
  && (await q1(`SELECT (new_value->>'reviewed')::boolean r FROM audit_events WHERE entity_id = '${SAM}' AND action = 'mailing_address.changed'`)).r === true, JSON.stringify(s4));
const st = await run(`SELECT set_contact_mailing_address('${SAM}', '23 Staff Rd', NULL, 'Katy', 'TX', '77450', NULL, 'Owner phoned again', '${STAFF}', NULL) AS j`);
check('staff path: an employee still changes the address exactly as before (staff source, employee recorded)', st.j && st.j.status === 'changed' && (await q1(`SELECT mailing_address_source s, mailing_address_updated_by u, mailing_address_updated_by_persona p FROM contacts WHERE id = '${SAM}'`)).s === 'staff', JSON.stringify(st));
check('history: an AI row cannot name an employee; a staff row cannot name a persona', /actor_kind/.test(await tryErr(`INSERT INTO contact_mailing_address_changes (contact_id, kind, previous_address, new_address, reason, changed_by_user_id, changed_by_persona, delegated_authority_id, evidence, idempotency_key) VALUES ('${PAT}', 'ai_change', '{}', '{}', 'x', '${STAFF}', 'amanda', '${AUTH.amanda}', '{}', 'key-bad-1')`) || '')
  && /actor_kind/.test(await tryErr(`INSERT INTO contact_mailing_address_changes (contact_id, kind, previous_address, new_address, reason, changed_by_user_id, changed_by_persona) VALUES ('${PAT}', 'staff_change', '{}', '{}', 'x', '${STAFF}', 'amanda')`) || ''));

// ---- contact methods -------------------------------------------------------------------
const cm = (contact, change, persona, auth, evidence, key, review2 = null) => `SELECT contact_info_ai_update('${contact}', '${JSON.stringify(change)}'::jsonb, 'Homeowner request', '${persona}', '${auth}', '${evidence}'::jsonb, '${key}', ${review2 ? `'${JSON.stringify(review2)}'::jsonb` : 'NULL'}, 'test') AS j`;
await db.exec(`UPDATE contacts SET sms_opt_in = true WHERE id = '${LEE}'`);
const o1 = await run(cm(LEE, { op: 'opt_out', channel: 'sms' }, 'claire', AUTH.claire, ev({ document_path: 'mail/stop-request.pdf', basis: 'the homeowner asked by letter to stop texts' }), 'key-lee-stop-1'));
const lee1 = await q1(`SELECT sms_opt_in, sms_opt_out, sms_opt_out_at FROM contacts WHERE id = '${LEE}'`);
check('opt-out: honoured at once (no review), SMS opt-in cleared', o1.j && o1.j.status === 'changed' && lee1.sms_opt_out === true && lee1.sms_opt_in === false && lee1.sms_opt_out_at, JSON.stringify(o1));
check('opt-out: history and AI audit event written', (await q1(`SELECT count(*)::int n FROM contact_info_ai_changes WHERE contact_id = '${LEE}' AND kind = 'sms_opt_out' AND changed_by_persona = 'claire'`)).n === 1
  && (await q1(`SELECT count(*)::int n FROM audit_events WHERE entity_id = '${LEE}' AND action = 'contact_info.sms_opt_out' AND actor_persona = 'claire' AND delegated_authority_id = '${AUTH.claire}'`)).n === 1);
check('opt-out: again is unchanged', (await run(cm(LEE, { op: 'opt_out', channel: 'sms' }, 'claire', AUTH.claire, ev({ document_path: 'mail/stop-request.pdf' }), 'key-lee-stop-2'))).j.status === 'unchanged');
check('opt-in: refused without the homeowner\'s own message (a document is not enough)', /own message/.test((await run(cm(LEE, { op: 'opt_in', channel: 'sms' }, 'claire', AUTH.claire, ev({ document_id: DOC }), 'key-lee-in-1'))).err || ''));
check('opt-in: refused from an address not on file', /own message/.test((await run(cm(LEE, { op: 'opt_in', channel: 'sms' }, 'claire', AUTH.claire, ev({ email_message_id: MSG_NEW }), 'key-lee-in-2'))).err || ''));
const i3 = await run(cm(LEE, { op: 'opt_in', channel: 'sms' }, 'claire', AUTH.claire, ev({ email_message_id: MSG_LEE }), 'key-lee-in-3'));
check('opt-in: with an opt-out on file, the homeowner\'s own message goes to review (not applied)', i3.j && i3.j.status === 'review_required' && (await q1(`SELECT sms_opt_out FROM contacts WHERE id = '${LEE}'`)).sms_opt_out === true, JSON.stringify(i3));
const i4 = await run(cm(LEE, { op: 'opt_in', channel: 'sms' }, 'claire', AUTH.claire, ev({ email_message_id: MSG_LEE }), 'key-lee-in-4', review));
check("opt-in: Amanda's cleared review and the homeowner's own message record it", i4.j && i4.j.status === 'changed' && (await q1(`SELECT sms_opt_in_source s FROM contacts WHERE id = '${LEE}'`)).s === 'homeowner_message', JSON.stringify(i4));
const e1 = await run(cm(LEE, { op: 'add_email', value: 'Lee.New@Example.test', make_primary: true }, 'amanda', AUTH.amanda, ev({ document_id: DOC }), 'key-lee-email-1'));
check('primary email: a different primary on file without the homeowner\'s own message goes to review', e1.j && e1.j.status === 'review_required' && (await q1(`SELECT primary_email FROM contacts WHERE id = '${LEE}'`)).primary_email === 'lee@example.test', JSON.stringify(e1));
const e2 = await run(cm(LEE, { op: 'add_email', value: 'Lee.New@Example.test', make_primary: true }, 'amanda', AUTH.amanda, ev({ email_message_id: MSG_LEE }), 'key-lee-email-2'));
const lee2 = await q1(`SELECT primary_email FROM contacts WHERE id = '${LEE}'`);
check("primary email: the homeowner's own message sets it; the old address stays on file (nothing deleted)", e2.j && e2.j.status === 'changed' && e2.j.kind === 'primary_email_set' && lee2.primary_email === 'lee.new@example.test'
  && (await q1(`SELECT count(*)::int n FROM contact_methods WHERE contact_id = '${LEE}' AND method_type = 'email'`)).n === 2 && (await q1(`SELECT count(*)::int n FROM contact_methods WHERE contact_id = '${LEE}' AND method_type = 'email' AND is_primary`)).n === 1, JSON.stringify(e2));
check('primary email: the same request again is a duplicate', (await run(cm(LEE, { op: 'add_email', value: 'Lee.New@Example.test', make_primary: true }, 'amanda', AUTH.amanda, ev({ email_message_id: MSG_LEE }), 'key-lee-email-2'))).j.status === 'duplicate');
const p1 = await run(cm(LEE, { op: 'add_phone', value: '+1 713 555 0199' }, 'reese', AUTH.reese, ev({ document_id: DOC }), 'key-lee-phone-1'));
check('phone: added (normalized), not primary, recorded', p1.j && p1.j.status === 'changed' && p1.j.kind === 'phone_added' && (await q1(`SELECT count(*)::int n FROM contact_methods WHERE contact_id = '${LEE}' AND value = '(713) 555-0199' AND NOT is_primary`)).n === 1, JSON.stringify(p1));
check('phone: the same number from another source is unchanged', (await run(cm(LEE, { op: 'add_phone', value: '713-555-0199' }, 'reese', AUTH.reese, ev({ document_id: DOC }), 'key-lee-phone-2'))).j.status === 'unchanged');
check('phone: an invalid number is refused', /10-digit/.test((await run(cm(LEE, { op: 'add_phone', value: '555-01' }, 'reese', AUTH.reese, ev({ document_id: DOC }), 'key-lee-phone-3'))).err || ''));
check('contact history is append-only', /permanent/.test(await tryErr(`UPDATE contact_info_ai_changes SET reason = 'x'`) || '') && /permanent/.test(await tryErr(`DELETE FROM contact_info_ai_changes`) || ''));
check('the AI record functions are server-only', !(await q1(`SELECT has_function_privilege('authenticated', 'contact_info_ai_update(uuid,jsonb,text,text,uuid,jsonb,text,jsonb,text)', 'EXECUTE') x`)).x
  && !(await q1(`SELECT has_function_privilege('anon', 'set_contact_mailing_address_ai(uuid,text,text,text,text,text,text,text,text,uuid,jsonb,text,jsonb,text)', 'EXECUTE') x`)).x);
// As the server role (the API's own role), the AI path works end to end.
await db.exec(`SET ROLE service_role`);
const sr = await run(cm(PAT, { op: 'opt_out', channel: 'email' }, 'reese', AUTH.reese, ev({ email_message_id: MSG_PAT, basis: 'the homeowner asked by email to stop emails' }), 'key-pat-email-out-1'));
await db.exec(`RESET ROLE`);
check('as service_role: an email opt-out is recorded (grants are sufficient)', sr.j && sr.j.status === 'changed', JSON.stringify(sr));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
