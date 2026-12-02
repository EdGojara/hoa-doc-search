// tests/sql/643_teammate_contact_details_e2e.mjs: Reese's contact path (migration 643), on the 549 world.
// Builds the 549 world (copied from tests/sql/549_mailing_address_e2e.mjs), applies 549, adds the 617 / 626 / 627 /
// 631 shapes the function reads (audit_events teammate columns, work_provenance, ownership_change_proposals,
// owner_of_record_corrections), applies 643 through lib/migrations/apply_one.js with its checks file, and proves:
//   BASIS    only Reese, only on an approved transfer or applied correction, only for the owner of record of that lot
//   WRITE    email, phone, preferences and the mailing address; history row as the teammate (no user id); the same
//            letter flags and mail holds as the staff path; one audit event as reese with authority and provenance
//   GUARD    an import cannot replace a teammate-entered address
//   GRANTS   only the server can call it
// The original 549 header follows.
// tests/sql/549_mailing_address_e2e.mjs (original header):
//
// Builds the pre-549 shape (Supabase roles; a NON-superuser app_owner that owns
// the public objects and runs the migration; contacts as 049 + 153 left them;
// properties / ownerships / tenures; v_current_property_owners exactly as 457
// defines it; interactions letters; letter_mail_holds + its 544 guard;
// letter_mailing_evidence; collection_notices; audit_events) and proves:
//   APPLY   549 goes through lib/migrations/apply_one.js with its real checks file
//           (preflight, catalog diff, protected rows, verify); no existing address,
//           property, ownership, letter or notice row changes.
//   STAFF   set_contact_mailing_address() writes the contact, a history row and one
//           audit event naming the employee, and flags exactly the unmailed letters
//           whose recipient is that person (never a mailed one, an emailed one, or
//           another lot's); the letters themselves are never re-addressed; the
//           property address, ownerships and tenures are byte-identical.
//   OWNERS  a co-owner's change touches only that co-owner and flags nothing that
//           is mailed to the primary owner.
//   SYNC    an import/sync cannot replace a staff-entered address (kept, recorded);
//           for other contacts the one-line and structured forms stay in agreement.
//   VERIFY  resolving a flag releases only the hold it placed.
//   GRANTS  only the server can call the functions; the records are append-only.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let PGlite;
try { ({ PGlite } = await import(process.env.PGLITE_MODULE || '@electric-sql/pglite')); }
catch (_) { console.log('SKIP  643 teammate contact e2e (@electric-sql/pglite not installed)'); process.exit(0); }
const require = createRequire(import.meta.url);
const A = require(`${REPO}/lib/migrations/apply_one.js`);
const F = '549_mailing_address_management.sql';

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS ', name); } else { fail++; console.log('FAIL ', name, extra); } };
const lf = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm643-e2e-'));
fs.mkdirSync(path.join(dir, 'checks'));
const F643 = '643_teammate_contact_details.sql';
for (const f of [F, F643]) {
  fs.writeFileSync(path.join(dir, f), lf(`${REPO}/migrations/${f}`));
  fs.writeFileSync(path.join(dir, 'checks', f.replace('.sql', '.json')), lf(`${REPO}/migrations/checks/${f.replace('.sql', '.json')}`));
}

const ED = '00000000-0000-4000-8000-0000000000ed';
const ANA = '00000000-0000-4000-8000-0000000000a1';
const GONE = '00000000-0000-4000-8000-0000000000d0';
const CG = 'a0000000-0000-4000-8000-000000000003';
const MARY = '10000000-0000-4000-8000-000000000001';   // primary owner of lot A; legacy one-line address
const JOE = '10000000-0000-4000-8000-000000000002';    // co-owner of lot A (not primary), own address
const INV = '10000000-0000-4000-8000-000000000003';    // investor: lots B and C, no mailing address
const LOT_A = '20000000-0000-4000-8000-00000000000a';
const LOT_B = '20000000-0000-4000-8000-00000000000b';
const LOT_C = '20000000-0000-4000-8000-00000000000c';
const L = (n) => `30000000-0000-4000-8000-00000000000${n}`;
const N1 = '40000000-0000-4000-8000-000000000001';
const N2 = '40000000-0000-4000-8000-000000000002';

// v_current_property_owners exactly as migration 457 defines it.
const VIEW_457 = (() => {
  const src = lf(`${REPO}/migrations/457_current_tenure_reader_views.sql`);
  const m = /CREATE OR REPLACE VIEW v_current_property_owners AS[\s\S]*?;/.exec(src);
  if (!m) throw new Error('could not find the 457 view');
  return m[0];
})();

const WORLD = `
  CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
  CREATE ROLE app_owner NOSUPERUSER NOBYPASSRLS;
  GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
  GRANT USAGE, CREATE ON SCHEMA public TO app_owner;
  -- Supabase's default privileges: every new table / function is granted to the API roles.
  ALTER DEFAULT PRIVILEGES FOR ROLE app_owner IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
  ALTER DEFAULT PRIVILEGES FOR ROLE app_owner IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;
  SET ROLE app_owner;
  CREATE OR REPLACE FUNCTION trusted_set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at = now(); RETURN NEW; END $$;
  CREATE TABLE communities (id uuid PRIMARY KEY, name text);
  CREATE TABLE user_profiles (id uuid PRIMARY KEY, email text, full_name text, role text NOT NULL DEFAULT 'staff'
    CHECK (role IN ('admin','staff','assistant')), is_active boolean NOT NULL DEFAULT true);
  CREATE TABLE audit_events (
    id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY, community_id uuid, actor_user_id uuid NOT NULL REFERENCES user_profiles(id),
    actor_name text, entity_type text NOT NULL, entity_id text NOT NULL, action text NOT NULL, field text,
    previous_value jsonb, new_value jsonb, reason text NOT NULL CHECK (length(btrim(reason)) > 0), route text,
    record_ownership text NOT NULL DEFAULT 'association_record', created_at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE contacts (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), full_name text NOT NULL, primary_email text, primary_phone text,
    mailing_address text, vantaca_account_id text, notes text,
    created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
    mailing_street text, mailing_city text, mailing_state text DEFAULT 'TX', mailing_zip text);
  CREATE TRIGGER trg_contacts_updated_at BEFORE UPDATE ON contacts FOR EACH ROW EXECUTE FUNCTION trusted_set_updated_at();
  CREATE TABLE properties (
    id uuid PRIMARY KEY, community_id uuid NOT NULL REFERENCES communities(id), street_address text NOT NULL, unit text,
    city text, state text, zip text, property_type text, lot_number text, latitude numeric, longitude numeric, boundary jsonb,
    vantaca_account_id text, trusted_account_number text, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE property_ownerships (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), property_id uuid NOT NULL REFERENCES properties(id), contact_id uuid NOT NULL REFERENCES contacts(id),
    start_date date NOT NULL, end_date date, vesting text, is_primary boolean NOT NULL DEFAULT false, source text,
    created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE ownership_tenures (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), property_id uuid NOT NULL REFERENCES properties(id),
    kind text NOT NULL, start_date date, end_date date);
  ${VIEW_457}
  CREATE TABLE interactions (
    id uuid PRIMARY KEY, community_id uuid REFERENCES communities(id), property_id uuid REFERENCES properties(id), contact_id uuid REFERENCES contacts(id),
    violation_id uuid, type text, direction text, subject text, content text, status text, delivery_method text,
    printed_at timestamptz, mailed_at timestamptz, sent_at timestamptz, created_at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE letter_mailing_evidence (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), interaction_id uuid NOT NULL REFERENCES interactions(id),
    community_id uuid NOT NULL, outcome text NOT NULL, mailed_on date, recorded_at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE letter_mail_holds (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), interaction_id uuid NOT NULL REFERENCES interactions(id), community_id uuid NOT NULL REFERENCES communities(id),
    reason text NOT NULL, directed_by text NOT NULL, directed_at timestamptz NOT NULL DEFAULT now(), released_at timestamptz,
    released_by_user_id uuid REFERENCES user_profiles(id), release_reason text,
    CHECK (released_at IS NULL OR (released_by_user_id IS NOT NULL AND coalesce(release_reason, '') <> '')));
  CREATE UNIQUE INDEX uq_letter_mail_holds_active ON letter_mail_holds (interaction_id) WHERE released_at IS NULL;
  CREATE FUNCTION letter_mail_holds_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
  BEGIN
    IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'mail holds are permanent (hold %); release it instead', OLD.id; END IF;
    IF OLD.released_at IS NOT NULL THEN RAISE EXCEPTION 'hold % was already released', OLD.id; END IF;
    IF NEW.interaction_id IS DISTINCT FROM OLD.interaction_id OR NEW.community_id IS DISTINCT FROM OLD.community_id
       OR NEW.reason IS DISTINCT FROM OLD.reason OR NEW.directed_by IS DISTINCT FROM OLD.directed_by
       OR NEW.directed_at IS DISTINCT FROM OLD.directed_at THEN
      RAISE EXCEPTION 'only the release of hold % can be recorded', OLD.id;
    END IF;
    RETURN NEW;
  END $fn$;
  CREATE TRIGGER trg_letter_mail_holds_guard BEFORE UPDATE OR DELETE ON letter_mail_holds FOR EACH ROW EXECUTE FUNCTION letter_mail_holds_guard();
  CREATE TABLE collection_notices (id uuid PRIMARY KEY, community_id uuid NOT NULL REFERENCES communities(id), property_id uuid NOT NULL REFERENCES properties(id),
    status text NOT NULL, owner_name text, mailing_address jsonb, created_at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE schema_migrations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), filename text NOT NULL UNIQUE, sha256 text NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now(), applied_by text, duration_ms integer, error text);

  GRANT SELECT, INSERT ON audit_events TO service_role;
  GRANT SELECT, INSERT, UPDATE, DELETE ON user_profiles, contacts, properties, property_ownerships, ownership_tenures, interactions, collection_notices TO service_role;
  GRANT SELECT, INSERT ON letter_mailing_evidence TO service_role;
  GRANT SELECT, INSERT, UPDATE ON letter_mail_holds TO service_role;
  GRANT SELECT ON v_current_property_owners TO anon, authenticated, service_role;
  GRANT SELECT, UPDATE ON contacts TO authenticated;

  INSERT INTO schema_migrations (filename, sha256) VALUES ('545_audit_events_and_closure_outcomes.sql', 'r'), ('548_user_profiles_lockdown.sql', 'r');
  INSERT INTO communities VALUES ('${CG}', 'Canyon Gate');
  INSERT INTO user_profiles (id, email, full_name, role, is_active) VALUES
    ('${ED}', 'ed@example.test', 'Ed Owner', 'admin', true), ('${ANA}', 'ana@example.test', 'Ana Staff', 'staff', true),
    ('${GONE}', 'gone@example.test', 'Former Staff', 'staff', false);
  INSERT INTO contacts (id, full_name, mailing_address, mailing_street, mailing_city, mailing_state, mailing_zip) VALUES
    ('${MARY}', 'Mary Owner', '100 Oak St, Houston, TX 77001', '100 Oak St', 'Houston', 'TX', '77001'),
    ('${JOE}',  'Joe CoOwner', '7 Lake Dr, Katy, TX 77450', '7 Lake Dr', 'Katy', 'TX', '77450'),
    ('${INV}',  'Investor LLC', NULL, NULL, NULL, 'TX', NULL);
  INSERT INTO properties (id, community_id, street_address, city, state, zip, trusted_account_number) VALUES
    ('${LOT_A}', '${CG}', '100 Oak St', 'Houston', 'TX', '77001', 'T-100'),
    ('${LOT_B}', '${CG}', '200 Elm St', 'Houston', 'TX', '77001', 'T-200'),
    ('${LOT_C}', '${CG}', '300 Ash St', 'Houston', 'TX', '77001', 'T-300');
  INSERT INTO property_ownerships (property_id, contact_id, start_date, is_primary) VALUES
    ('${LOT_A}', '${MARY}', '2020-01-01', true), ('${LOT_A}', '${JOE}', '2020-01-01', false),
    ('${LOT_B}', '${INV}', '2021-01-01', true), ('${LOT_C}', '${INV}', '2021-01-01', true);
  INSERT INTO ownership_tenures (property_id, kind, start_date) VALUES ('${LOT_A}', 'owner', '2020-01-01'), ('${LOT_B}', 'owner', '2021-01-01'), ('${LOT_C}', 'owner', '2021-01-01');
  INSERT INTO interactions (id, community_id, property_id, type, status, delivery_method, printed_at, mailed_at, content) VALUES
    ('${L(1)}', '${CG}', '${LOT_A}', 'violation_letter', 'draft',    'first_class_mail', NULL, NULL, 'a/1.pdf'),
    ('${L(2)}', '${CG}', '${LOT_A}', 'violation_letter', 'approved', 'first_class_mail', NULL, NULL, 'a/2.pdf'),
    ('${L(3)}', '${CG}', '${LOT_A}', 'violation_letter', 'approved', 'certified_mail',   now(), NULL, 'a/3.pdf'),
    ('${L(4)}', '${CG}', '${LOT_A}', 'violation_letter', 'sent',     'certified_mail',   now(), now(), 'a/4.pdf'),
    ('${L(5)}', '${CG}', '${LOT_B}', 'violation_letter', 'approved', 'first_class_mail', NULL, NULL, 'b/5.pdf'),
    ('${L(6)}', '${CG}', '${LOT_A}', 'violation_letter', 'approved', 'first_class_mail', now(), NULL, 'a/6.pdf'),
    ('${L(7)}', '${CG}', '${LOT_A}', 'email_letter',     'approved', 'email',            NULL, NULL, 'a/7.pdf'),
    ('${L(8)}', '${CG}', '${LOT_A}', 'violation_letter', 'voided',   'first_class_mail', NULL, NULL, 'a/8.pdf');
  INSERT INTO letter_mailing_evidence (interaction_id, community_id, outcome, mailed_on) VALUES ('${L(6)}', '${CG}', 'mailed', current_date);
  INSERT INTO letter_mail_holds (interaction_id, community_id, reason, directed_by) VALUES ('${L(3)}', '${CG}', 'Held by Ed: do not mail until Ed releases it.', 'Ed Gojara');
  INSERT INTO collection_notices (id, community_id, property_id, status, owner_name, mailing_address) VALUES
    ('${N1}', '${CG}', '${LOT_A}', 'printed', 'Mary Owner', '{"street":"100 Oak St","cityline":"Houston, TX 77001"}'),
    ('${N2}', '${CG}', '${LOT_A}', 'mailed',  'Mary Owner', '{"street":"100 Oak St","cityline":"Houston, TX 77001"}');
`;

const db = new PGlite();
await db.exec(WORLD);
const client = { query: async (sql, params) => {
  if (params) { const r = await db.query(sql, params.map((v) => (v && typeof v === 'object' ? JSON.stringify(v) : v))); return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length }; }
  const rs = await db.exec(sql); const last = rs[rs.length - 1] || { rows: [] }; return { rows: last.rows, rowCount: last.affectedRows ?? 0 };
} };

// as(who, sql): run as a Supabase role ('owner' = the superuser test harness).
async function as(who, sql) {
  const role = { service: 'service_role', anon: 'anon', auth: 'authenticated', app: 'app_owner' }[who] || null;
  await db.exec('RESET ROLE;' + (role ? ` SET ROLE ${role};` : ''));
  try { return { rows: (await db.query(sql)).rows, err: null }; }
  catch (e) { return { rows: [], err: e.message }; }
  finally { await db.exec('RESET ROLE; SET ROLE app_owner;'); }
}
const one = async (who, sql) => (await as(who, sql)).rows[0];
const snap = async (t, cols = '*') => (await one('owner', `SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) h, count(*)::int n FROM (SELECT ${cols} FROM ${t}) x`));

// ---- apply through the tool ---------------------------------------------------
const contactCols = 'id, full_name, mailing_address, mailing_street, mailing_city, mailing_state, mailing_zip, updated_at';
const before = {
  contacts: await snap('contacts', contactCols), properties: await snap('properties'), ownerships: await snap('property_ownerships'),
  tenures: await snap('ownership_tenures'), interactions: await snap('interactions'), notices: await snap('collection_notices'), holds: await snap('letter_mail_holds'),
};
const viewColsBefore = (await one('owner', `SELECT string_agg(attname, ',' ORDER BY attnum) c FROM pg_attribute WHERE attrelid = 'v_current_property_owners'::regclass AND attnum > 0`)).c;
const ctx = { client, user: { id: 'owner-uuid', email: 'owner@example.test' }, deployedCommit: 'deadbeefcafe', migrationsDir: dir, secret: 'e2e' };
const plan = await A.planMigration({ ...ctx, filename: F });
check('plan: ready, every preflight passes', plan.status === 'ready' && plan.preflight.every((p) => p.ok), JSON.stringify({ status: plan.status, error: plan.error, reason: plan.reason, preflight: plan.preflight }).slice(0, 1500));
const r = await A.applyMigration({ ...ctx, planToken: plan.plan_token, log: { error() {} }, apiCheck: async () => ({ ok: true, count: 0 }) });
check('apply: 549 applied and verified through the tool', r.status === 'applied', JSON.stringify({ status: r.status, error: r.error, detail: r.detail }).slice(0, 5000));
if (r.status !== 'applied') { console.log(`\n${pass} passed, ${fail} failed`); process.exit(1); }

// ---- the shapes 643 reads (617 audit identity, 631 provenance, 626 / 627 bases) ----------------------------------
const PROP_OK = '50000000-0000-4000-8000-000000000001';
const PROP_PENDING = '50000000-0000-4000-8000-000000000002';
const CORR_OK = '60000000-0000-4000-8000-000000000001';
const T_A = (await one('owner', `SELECT id FROM ownership_tenures WHERE property_id = '${LOT_A}'`)).id;
await db.exec(`
  RESET ROLE; SET ROLE app_owner;
  CREATE TYPE work_provenance AS ENUM ('teammate_independent', 'teammate_with_human_approval', 'claude_code_assisted', 'claude_code_direct', 'unknown_external_to_pipeline');
  ALTER TABLE audit_events ALTER COLUMN actor_user_id DROP NOT NULL;
  ALTER TABLE audit_events ADD COLUMN actor_persona text, ADD COLUMN authority_class text, ADD COLUMN evidence jsonb, ADD COLUMN provenance work_provenance;
  ALTER TABLE property_ownerships ADD COLUMN tenure_id uuid;
  UPDATE property_ownerships SET tenure_id = (SELECT id FROM ownership_tenures t WHERE t.property_id = property_ownerships.property_id LIMIT 1);
  CREATE TABLE ownership_change_proposals (id uuid PRIMARY KEY, property_id uuid NOT NULL REFERENCES properties(id), status text NOT NULL);
  CREATE TABLE owner_of_record_corrections (id uuid PRIMARY KEY, property_id uuid NOT NULL REFERENCES properties(id), status text NOT NULL);
  GRANT SELECT ON ownership_change_proposals, owner_of_record_corrections TO service_role;
  INSERT INTO ownership_change_proposals VALUES ('${PROP_OK}', '${LOT_A}', 'approved'), ('${PROP_PENDING}', '${LOT_B}', 'pending');
  INSERT INTO owner_of_record_corrections VALUES ('${CORR_OK}', '${LOT_B}', 'applied');
  INSERT INTO schema_migrations (filename, sha256) VALUES ('617_ai_actor_audit_identity.sql', 'r'), ('626_owner_of_record_corrections.sql', 'r'), ('631_routine_correspondence_and_provenance.sql', 'r');
`);
const plan643 = await A.planMigration({ ...ctx, filename: F643 });
check('643 plan: ready, every preflight passes', plan643.status === 'ready' && plan643.preflight.every((p) => p.ok), JSON.stringify({ status: plan643.status, error: plan643.error, reason: plan643.reason, preflight: plan643.preflight }).slice(0, 1500));
const r643 = await A.applyMigration({ ...ctx, planToken: plan643.plan_token, log: { error() {} }, apiCheck: async () => ({ ok: true, count: 0 }) });
check('643 applied and verified through the tool (objects, rows, protected tables)', r643.status === 'applied', JSON.stringify({ status: r643.status, error: r643.error, detail: r643.detail }).slice(0, 5000));
if (r643.status !== 'applied') { console.log(`\n${pass} passed, ${fail} failed`); process.exit(1); }

const call = (args) => as('service', `SELECT set_contact_details_teammate(${args}) AS r`);
const q = (v) => (v == null ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);
const ARGS = (o = {}) => {
  const a = { contact: MARY, kind: 'ownership_transfer', basis: PROP_OK, street: '9 New Rd', unit: null, city: 'Katy', state: 'TX', zip: '77494', country: null, email: 'Mary@Example.test', phone: null, gen: 'paper', bill: 'paper', reason: 'Owner instruction: update the owner contact after the approved historical correction', persona: 'reese', prov: 'teammate_independent', ...o };
  return [a.contact, a.kind, a.basis, a.street, a.unit, a.city, a.state, a.zip, a.country, a.email, a.phone, a.gen, a.bill, a.reason, a.persona, a.prov].map(q).join(', ') + ", 'test'";
};

// ---- BASIS --------------------------------------------------------------------------------------------------------------
check('refused for any persona but Reese', /only Reese/.test((await call(ARGS({ persona: 'amanda' }))).err || ''));
check('refused without provenance', /provenance/.test((await call(ARGS({ prov: null }))).err || ''));
check('refused on a pending transfer (not approved)', /not an approved transfer/.test((await call(ARGS({ basis: PROP_PENDING }))).err || ''));
check('refused for a contact who is not the owner of record of the basis lot', /not the owner of record/.test((await call(ARGS({ contact: INV }))).err || ''));
check('refused on a correction for another lot than the contact owns', /not the owner of record/.test((await call(ARGS({ kind: 'owner_of_record_correction', basis: CORR_OK }))).err || ''));
check('nothing was written by the refusals', (await one('owner', `SELECT count(*)::int n FROM contact_mailing_address_changes WHERE kind LIKE 'teammate%'`)).n === 0);

// ---- WRITE --------------------------------------------------------------------------------------------------------------
const holdsBefore = (await one('owner', 'SELECT count(*)::int n FROM letter_mail_holds')).n;
const ok = await call(ARGS());
check('Reese updates the owner of record on an approved transfer', !ok.err && ok.rows[0].r.status === 'updated', ok.err || JSON.stringify(ok.rows[0]));
const c = await one('owner', `SELECT primary_email, primary_phone, general_delivery_preference g, billing_delivery_preference b, mailing_address, mailing_address_source, mailing_address_updated_by FROM contacts WHERE id = '${MARY}'`);
check('email, preferences and mailing written; phone left as it was (none given)', c.primary_email === 'mary@example.test' && c.primary_phone === null && c.g === 'paper' && c.b === 'paper' && c.mailing_address === '9 New Rd, Katy, TX 77494', JSON.stringify(c));
check('the address is marked teammate-entered, with no employee', c.mailing_address_source === 'teammate' && c.mailing_address_updated_by === null);
const h = await one('owner', `SELECT kind, changed_by_user_id, changed_by_persona, changed_by_name FROM contact_mailing_address_changes WHERE contact_id = '${MARY}' AND kind LIKE 'teammate%'`);
check('the history row names the teammate, never a user', h && h.kind === 'teammate_change' && h.changed_by_user_id === null && h.changed_by_persona === 'reese', JSON.stringify(h));
check('the same letter controls as the staff path: unmailed letters flagged, holds placed', ok.rows[0].r.letters_flagged > 0 && (await one('owner', 'SELECT count(*)::int n FROM letter_mail_holds')).n > holdsBefore);
const ev = await one('owner', `SELECT actor_user_id, actor_persona, authority_class, provenance::text p, action, evidence FROM audit_events WHERE action = 'contact_details.teammate_update'`);
check('one audit event as reese, with authority class and provenance', ev && ev.actor_user_id === null && ev.actor_persona === 'reese' && ev.authority_class === 'closing_coordination' && ev.p === 'teammate_independent' && ev.evidence.basis_id === PROP_OK, JSON.stringify(ev));

// ---- GUARD --------------------------------------------------------------------------------------------------------------
await as('service', `UPDATE contacts SET mailing_address = '1 Import Way, Houston, TX 77001' WHERE id = '${MARY}'`);
check('an import cannot replace a teammate-entered address (kept, recorded)', (await one('owner', `SELECT mailing_address a FROM contacts WHERE id = '${MARY}'`)).a === '9 New Rd, Katy, TX 77494'
  && (await one('owner', `SELECT count(*)::int n FROM contact_mailing_address_changes WHERE contact_id = '${MARY}' AND kind = 'sync_blocked'`)).n === 1);
check('a staff history row still needs its employee', !!(await as('owner', `INSERT INTO contact_mailing_address_changes (contact_id, kind, previous_address, new_address, reason) VALUES ('${MARY}', 'staff_change', '{}', '{}', 'x')`)).err);
check('a teammate history row cannot carry a user id', !!(await as('owner', `INSERT INTO contact_mailing_address_changes (contact_id, kind, previous_address, new_address, reason, changed_by_user_id, changed_by_persona) VALUES ('${MARY}', 'teammate_change', '{}', '{}', 'x', '${ANA}', 'reese')`)).err);

// ---- GRANTS -------------------------------------------------------------------------------------------------------------
check('signed-in users cannot call the teammate function', !!(await as('auth', `SELECT set_contact_details_teammate(${ARGS()})`)).err);
check('the staff path still works after 643', !(await as('service', `SELECT set_contact_mailing_address('${JOE}', '5 Pine Ct', NULL, 'Katy', 'TX', '77450', NULL, 'staff correction', '${ANA}')`)).err);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
