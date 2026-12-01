// tests/sql/627_reese_pending_transfers_e2e.mjs: migrations 617 (AI actor in audit_events, #572) and 627 (Reese
// prepares pending ownership transfers; a person approves) applied END TO END through the single-migration tool with
// their REAL checks files, on a world built from the REAL 087 proposal table, 457 reader views, 459 queue view, 460
// approve_ownership_proposal, 545 audit_events, 577 authorization_events and 596 owner-authorization guard and chat
// recorder. Synthetic data only.
// Proves:
//   - no existing proposal is changed or attributed (the five 2026-12-01 proposals stay legacy, Ed 2026-12-01);
//   - Reese's 596 ownership_transfer authority is superseded by the prepare-only one, and kept;
//   - Reese creates a PENDING proposal under her authority with one AI audit event (no employee named);
//     a retried key returns the same proposal; an AI cannot insert an approved proposal;
//   - Reese cannot approve her own proposal: approve_ownership_proposal is refused until a person authorizes it;
//   - deed evidence is validated (future date, deed after recording, missing instrument, missing grantor/grantee,
//     unknown evidence kind, a packet from another community); a seller who is not the owner of record is FLAGGED;
//   - duplicates are refused (a pending proposal for the lot, an approved transfer on that date);
//   - a revoked authority, another persona or another class is refused;
//   - an in_app authorization of exactly the shown proposal lets the approval run, and the approval records it;
//     a stale fingerprint or an authorization older than 30 minutes is refused;
//   - verified chat (owner_authorizations scope ownership_transfers, authorized only by owner_authorization_record_chat)
//     approves; a forged status change on owner_authorizations is refused by the 596 guard;
//   - attribution is write-once and survives approval; no GL row is written.
// Postgres 17 (PGlite 0.3.x). Skips without PGlite.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let PGlite;
try { ({ PGlite } = await import(process.env.PGLITE_MODULE || '@electric-sql/pglite')); }
catch (_) { console.log('SKIP  627 Reese pending transfers e2e (@electric-sql/pglite not installed)'); process.exit(0); }
const require = createRequire(import.meta.url);
const A = require(`${REPO}/lib/migrations/apply_one.js`);
const F617 = '617_ai_actor_audit_identity.sql';
const F627 = '627_reese_ownership_transfers_prepare_only.sql';

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS ', name); } else { fail++; console.log('FAIL ', name, extra); } };
const lf = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm627-e2e-'));
fs.mkdirSync(path.join(dir, 'checks'));
for (const F of [F617, F627]) {
  fs.writeFileSync(path.join(dir, F), lf(`${REPO}/migrations/${F}`));
  fs.writeFileSync(path.join(dir, 'checks', F.replace('.sql', '.json')), lf(`${REPO}/migrations/checks/${F.replace('.sql', '.json')}`));
}
const slice = (file, from, to) => { const s = lf(`${REPO}/migrations/${file}`); const a = s.indexOf(from); const b = s.indexOf(to, a + from.length); if (a < 0 || b < 0) throw new Error(`slice ${file}: ${from}`); return s.slice(a, b); };
const M545 = lf(`${REPO}/migrations/545_audit_events_and_closure_outcomes.sql`);
const AUDIT_545 = M545.slice(M545.indexOf('CREATE TABLE IF NOT EXISTS audit_events'), M545.indexOf('-- 2) violations', M545.indexOf('CREATE TABLE IF NOT EXISTS audit_events')));
const SHA_535 = slice('535_conversion_primitives.sql', 'CREATE OR REPLACE FUNCTION conversion_sha256_jsonb', '-- Proposals and decisions');
const AE_577 = slice('577_owner_authorization_service.sql', 'CREATE TABLE IF NOT EXISTS authorization_events', 'COMMENT ON TABLE authorization_events');
const OA_GUARD_596 = slice('596_delegated_authority.sql', 'CREATE OR REPLACE FUNCTION owner_authorizations_guard()', '-- Retire ONE open request');
const RECORD_CHAT_596 = slice('596_delegated_authority.sql', 'CREATE OR REPLACE FUNCTION owner_authorization_record_chat', 'REVOKE ALL ON FUNCTION owner_authorization_record_chat');
const SHAPE_596 = slice('596_delegated_authority.sql', 'ALTER TABLE owner_authorizations ADD CONSTRAINT owner_authorizations_authorized_shape', '\n\n');
const V457 = lf(`${REPO}/migrations/457_current_tenure_reader_views.sql`);
const VIEW_OWNERS = /CREATE OR REPLACE VIEW v_current_property_owners AS[\s\S]*?;/.exec(V457)[0];
const VIEW_LEDGER = /CREATE OR REPLACE VIEW v_current_owner_ledger AS[\s\S]*?;/.exec(V457)[0];
const QUEUE_459 = /CREATE OR REPLACE VIEW v_ownership_proposals_queue AS[\s\S]*?;/.exec(lf(`${REPO}/migrations/459_ownership_transfer_single_path.sql`))[0];
const APPROVE_460 = slice('460_same_day_sequential_resale.sql', 'CREATE OR REPLACE FUNCTION approve_ownership_proposal(', 'REVOKE ALL ON FUNCTION approve_ownership_proposal');
const M087 = lf(`${REPO}/migrations/087_ownership_change_proposals.sql`);
const PROPOSALS_087 = M087.slice(M087.indexOf('CREATE TABLE IF NOT EXISTS ownership_change_proposals'), M087.indexOf('CREATE INDEX IF NOT EXISTS idx_ownership_proposals_pending'));

const WV = 'a0000000-0000-4000-8000-000000000001'; const EW = 'a0000000-0000-4000-8000-000000000009'; const OTHER = 'a0000000-0000-4000-8000-000000000002';
const LOT = (n) => `20000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
const SELLER = (n) => `10000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
const TEN = (n) => `30000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
const OWNER_ID = '00000000-0000-4000-8000-0000000000e1'; const OWNER_EMAIL = 'owner@example.test';
const DOC_WV = '40000000-0000-4000-8000-000000000001'; const DOC_OTHER = '40000000-0000-4000-8000-000000000002';
const MSG = '50000000-0000-4000-8000-000000000001';
const AUTH = { reeseExec: '70000000-0000-4000-8000-0000000000c1', kat: '70000000-0000-4000-8000-0000000000a1', revokedReese: '70000000-0000-4000-8000-0000000000b1' };

const db = new PGlite();
await db.exec(`
  CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
  GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
  CREATE OR REPLACE FUNCTION trusted_set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at = now(); RETURN NEW; END $$;
  ${SHA_535}
  CREATE TABLE communities (id uuid PRIMARY KEY, name text NOT NULL, management_status text NOT NULL DEFAULT 'active');
  CREATE TABLE user_profiles (id uuid PRIMARY KEY, email text, full_name text, role text NOT NULL DEFAULT 'staff');
  CREATE TABLE contacts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), full_name text NOT NULL, primary_email text, primary_phone text, mailing_address text,
    vantaca_account_id text, mailing_street text, mailing_city text, mailing_state text, mailing_zip text, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE properties (id uuid PRIMARY KEY, community_id uuid NOT NULL REFERENCES communities(id), street_address text NOT NULL, unit text, city text, state text, zip text,
    property_type text, lot_number text, latitude numeric, longitude numeric, boundary jsonb, vantaca_account_id text, trusted_account_number text,
    created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE ownership_tenures (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), community_id uuid, property_id uuid NOT NULL REFERENCES properties(id), kind text NOT NULL,
    start_date date, end_date date, vantaca_account_id text, origin text NOT NULL DEFAULT 'import', created_by_proposal_id uuid, notes text, created_at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE property_ownerships (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), property_id uuid NOT NULL REFERENCES properties(id), contact_id uuid NOT NULL REFERENCES contacts(id),
    start_date date NOT NULL, end_date date, vesting text, is_primary boolean NOT NULL DEFAULT false, source text, notes text, tenure_id uuid,
    created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
  ${VIEW_OWNERS}
  CREATE TABLE transaction_upload_batches (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), status text NOT NULL DEFAULT 'committed');
  CREATE TABLE homeowner_transactions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), community_id uuid, vantaca_account_id text, contact_id uuid, transaction_date date,
    description text, txn_type text, amount_cents bigint, running_balance_cents bigint, charge_category text, created_at timestamptz NOT NULL DEFAULT now(),
    source_batch_id uuid REFERENCES transaction_upload_batches(id), tenure_id uuid);
  ${VIEW_LEDGER}
  CREATE TABLE ar_charges (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), property_id uuid, tenure_id uuid, charge_date date, balance_remaining_cents bigint, description text);
  CREATE TABLE ar_payments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), property_id uuid, tenure_id uuid, payment_date date, amount_cents bigint, notes text);
  CREATE TABLE home_sales (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), property_id uuid, status text, closing_date date, buyer_contact_id uuid, ownership_proposal_id uuid,
    ownership_updated_at timestamptz, seller_final_balance_cents bigint, updated_at timestamptz);
  CREATE TABLE journal_entries (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), status text);
  CREATE TABLE library_documents (id uuid PRIMARY KEY, community_id uuid, title text);
  CREATE TABLE email_messages (id uuid PRIMARY KEY, sender_email text);
  ${PROPOSALS_087}
  ALTER TABLE ownership_change_proposals ADD COLUMN home_sale_id uuid, ADD COLUMN seller_tenure_id uuid, ADD COLUMN buyer_tenure_id uuid, ADD COLUMN transfer_exceptions jsonb;
  CREATE TRIGGER trg_ownership_proposals_updated_at BEFORE UPDATE ON ownership_change_proposals FOR EACH ROW EXECUTE FUNCTION trusted_set_updated_at();
  ${QUEUE_459}
  ${APPROVE_460}
  CREATE TABLE delegated_authorities (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), persona text NOT NULL, action_class text NOT NULL, version integer NOT NULL DEFAULT 1,
    description text NOT NULL DEFAULT 'synthetic authority', executes boolean NOT NULL DEFAULT true, scope_all_communities boolean NOT NULL DEFAULT true,
    scope_community_ids uuid[] NOT NULL DEFAULT '{}', per_transaction_cents bigint, per_day_cents bigint, conditions jsonb NOT NULL DEFAULT '{}'::jsonb,
    escalate_if jsonb NOT NULL DEFAULT '[]'::jsonb, granted_by text NOT NULL DEFAULT 'Owner', granted_evidence text NOT NULL DEFAULT 'synthetic grant evidence text',
    granted_at timestamptz NOT NULL DEFAULT now(), granted_via text NOT NULL DEFAULT 'owner_authorization:00000000-0000-0000-0000-000000000000',
    superseded_at timestamptz, superseded_by uuid, revoked_at timestamptz, revoked_by text, revoke_reason text);
  CREATE TABLE owner_authorizations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    scope text NOT NULL CONSTRAINT owner_authorizations_scope_check CHECK (scope IN ('accounting_runs', 'closing_packages', 'delegated_authority_policy')),
    subject text NOT NULL UNIQUE, summary text NOT NULL, items jsonb NOT NULL, items_sha256 text NOT NULL, owner_email text NOT NULL, requested_by text NOT NULL,
    requested_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL, status text NOT NULL DEFAULT 'requested',
    authorized_by_user_id text, authorized_by_email text, authorized_at timestamptz, evidence jsonb, executed_at timestamptz, execution jsonb,
    request_message_id text, request_conversation_id text, request_sent_at timestamptz, superseded_at timestamptz, superseded_by_authority_id uuid,
    coordinator text NOT NULL DEFAULT 'ai-team:amanda', executor text, sensitivity_tier smallint NOT NULL DEFAULT 1);
  ${SHAPE_596}
  ${OA_GUARD_596}
  CREATE TRIGGER trg_owner_authorizations_guard BEFORE INSERT OR UPDATE OR DELETE ON owner_authorizations FOR EACH ROW EXECUTE FUNCTION owner_authorizations_guard();
  ${RECORD_CHAT_596}
  CREATE TABLE owner_execution_grants (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
  CREATE TABLE schema_migrations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), filename text NOT NULL UNIQUE, sha256 text NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now(), applied_by text, duration_ms integer, error text);
`);
await db.exec(`BEGIN; ${AUDIT_545} COMMIT;`);
await db.exec(`BEGIN; ${AE_577} COMMIT;`);
await db.exec(`
  ALTER TABLE authorization_events ADD COLUMN delegated_authority_id uuid;
  ALTER TABLE authorization_events DROP CONSTRAINT IF EXISTS authorization_events_channel_check;
  ALTER TABLE authorization_events ADD CONSTRAINT authorization_events_channel_check CHECK (channel IS NULL OR channel IN ('email', 'in_app', 'conversation', 'grant', 'standing', 'voice', 'integration', 'system', 'owner_chat'));
  GRANT SELECT, INSERT ON authorization_events TO service_role;
  GRANT SELECT, INSERT, UPDATE ON ownership_change_proposals TO service_role;
  INSERT INTO schema_migrations (filename, sha256) VALUES ('457_current_tenure_reader_views.sql', 'r'), ('459_ownership_transfer_single_path.sql', 'r'),
    ('460_same_day_sequential_resale.sql', 'r'), ('535_conversion_primitives.sql', 'r'), ('545_audit_events_and_closure_outcomes.sql', 'r'),
    ('577_owner_authorization_service.sql', 'r'), ('596_delegated_authority.sql', 'r');
  INSERT INTO communities VALUES ('${WV}', 'Synthetic Estates', 'active'), ('${OTHER}', 'Other Synthetic', 'active'), ('${EW}', 'Eaglewood', 'archived');
  INSERT INTO user_profiles VALUES ('${OWNER_ID}', '${OWNER_EMAIL}', 'Owner', 'owner');
  INSERT INTO library_documents VALUES ('${DOC_WV}', '${WV}', 'closing packet'), ('${DOC_OTHER}', '${OTHER}', 'closing packet');
  INSERT INTO email_messages VALUES ('${MSG}', 'title@example.test');
  INSERT INTO delegated_authorities (id, persona, action_class) VALUES ('${AUTH.kat}', 'kat', 'journal_entry');
  INSERT INTO delegated_authorities (id, persona, action_class, granted_via) VALUES ('${AUTH.reeseExec}', 'reese', 'ownership_transfer', '596_delegated_authority.sql');
  INSERT INTO delegated_authorities (id, persona, action_class, revoked_at, revoked_by, revoke_reason) VALUES ('${AUTH.revokedReese}', 'reese', 'ownership_transfer_old', now(), 'owner', 'synthetic revoked authority');
  INSERT INTO journal_entries (status) VALUES ('posted');
`);
// Lots 1..12 in WV, each with one seller and an open tenure starting 2020-01-01; lot 13 in Eaglewood.
const sellers = ['Alex Rivera', 'Blair Chen', 'Casey Patel', 'Drew Nguyen', 'Emery Stone', 'Flynn Ortiz', 'Gray Lee', 'Harper Diaz', 'Indy Moss', 'Jules Park', 'Kai Brooks', 'Lane Fox', 'Morgan Hale'];
for (let n = 1; n <= 13; n++) {
  const c = n === 13 ? EW : WV;
  await db.query(`INSERT INTO properties (id, community_id, street_address) VALUES ($1, $2, $3)`, [LOT(n), c, `${n} Synthetic Way`]);
  await db.query(`INSERT INTO contacts (id, full_name) VALUES ($1, $2)`, [SELLER(n), sellers[n - 1]]);
  await db.query(`INSERT INTO ownership_tenures (id, community_id, property_id, kind, start_date) VALUES ($1, $2, $3, 'owner', '2020-01-01')`, [TEN(n), c, LOT(n)]);
  await db.query(`INSERT INTO property_ownerships (property_id, contact_id, start_date, is_primary, tenure_id) VALUES ($1, $2, '2020-01-01', true, $3)`, [LOT(n), SELLER(n), TEN(n)]);
}
// The five proposals of 2026-12-01 (lots 1..5) and one unrelated pending proposal (lot 12).
const NOTE = (i) => `Prepared by Claude Code acting as Reese under Ed Gojara's chat authorization 12/1/2026. Synthetic evidence ${i}. Pending for Ed's approval in Ownership Review; not approved.`;
const FIVE = [];
for (let n = 1; n <= 5; n++) {
  FIVE.push((await db.query(`INSERT INTO ownership_change_proposals (property_id, community_id, current_contact_id, current_owner_name, proposed_owner_name, source, source_filename, status, effective_start_date, created_at)
    VALUES ($1, $2, $3, $4, $5, 'manual_entry', $6, 'pending', '2025-06-01', TIMESTAMPTZ '2026-12-01 16:01:30-06') RETURNING id`, [LOT(n), WV, SELLER(n), sellers[n - 1], `Buyer Number${n}`, NOTE(n)])).rows[0].id);
}
const UNRELATED = (await db.query(`INSERT INTO ownership_change_proposals (property_id, community_id, current_contact_id, proposed_owner_name, source, source_filename, status, effective_start_date)
  VALUES ($1, $2, $3, 'Someone Else', 'manual_entry', 'roster.csv', 'pending', '2025-01-01') RETURNING id`, [LOT(12), WV, SELLER(12)])).rows[0].id;

const q1 = async (sql, p) => (await db.query(sql, p)).rows[0];
const tryErr = async (sql, p) => { try { await db.query(sql, p); return null; } catch (e) { return e.message; } };
const client = { query: async (sql, params) => {
  if (params) { const r = await db.query(sql, params.map((v) => (v && typeof v === 'object' ? JSON.stringify(v) : v))); return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length }; }
  const rs = await db.exec(sql); const last = rs[rs.length - 1] || { rows: [] }; return { rows: last.rows, rowCount: last.affectedRows ?? 0 };
} };
const ctx = { client, user: { id: OWNER_ID, email: OWNER_EMAIL }, deployedCommit: 'deadbeefcafe', migrationsDir: dir, secret: 'e2e' };
const applyOne = async (filename) => {
  const plan = await A.planMigration({ ...ctx, filename });
  if (plan.status !== 'ready') { check(`${filename.slice(0, 3)} plan: ready`, false, JSON.stringify(plan).slice(0, 3000)); return; }
  const r = await A.applyMigration({ ...ctx, planToken: plan.plan_token, log: { error() {} }, apiCheck: async () => ({ ok: true, count: 0 }) });
  if (process.argv.includes('--print-objects')) console.log('OBJ', filename, JSON.stringify(r.detail && r.detail.objects));
  check(`${filename.slice(0, 3)} apply: applied and verified through the tool`, plan.status === 'ready' && r.status === 'applied',
    JSON.stringify({ s: plan.status, p: plan.preflight, e: plan.error, r: r.status, re: r.error, d: r.detail && r.detail.problems }).slice(0, 3000));
};

await applyOne(F617);
const rowsBefore = (await q1(`SELECT md5(string_agg(to_jsonb(p)::text, '|' ORDER BY id)) AS h FROM ownership_change_proposals p`)).h;
await applyOne(F627);

// ---- no retroactive attribution; Reese narrowed ------------------------------------------------
const cols = "id, property_id, community_id, current_contact_id, current_owner_name, current_owner_email, current_owner_phone, proposed_owner_name, proposed_owner_email, proposed_owner_phone, proposed_mailing_address, proposed_homeowner_id, source, source_filename, source_batch_id, vantaca_account_id, status, reviewed_at, reviewed_by, decision_notes, effective_start_date, effective_end_date_prior, created_at, updated_at, home_sale_id, seller_tenure_id, buyer_tenure_id, transfer_exceptions";
check('627: no existing proposal row changed, and none was given a principal (the five stay as prepared)',
  (await q1(`SELECT md5(string_agg(to_jsonb(x)::text, '|' ORDER BY id)) AS h FROM (SELECT ${cols} FROM ownership_change_proposals) x`)).h === rowsBefore
  && Number((await q1(`SELECT count(*)::int AS n FROM ownership_change_proposals WHERE created_by_principal IS NOT NULL OR preparation_notes IS NOT NULL`)).n) === 0);
const exec = await q1(`SELECT superseded_at, superseded_by, revoked_at FROM delegated_authorities WHERE id = $1`, [AUTH.reeseExec]);
const REESE = (await q1(`SELECT id FROM delegated_authorities WHERE persona = 'reese' AND action_class = 'ownership_transfer_proposal'`)).id;
check('627: Reese\'s prepare-only authority exists', !!REESE);
check('627: Reese\'s ownership_transfer (execute) authority is superseded by the prepare-only one, and kept', !!exec && exec.superseded_at && exec.superseded_by === REESE && exec.revoked_at === null);
check('627: Reese has no active authority to execute a transfer', Number((await q1(`SELECT count(*)::int AS n FROM delegated_authorities WHERE persona = 'reese' AND action_class = 'ownership_transfer' AND superseded_at IS NULL AND revoked_at IS NULL`)).n) === 0);

// ---- Reese prepares -----------------------------------------------------------------------------
const today = (await q1(`SELECT (now() AT TIME ZONE 'America/Chicago')::date::text AS d`)).d;
const deed = (o = {}) => ({ kind: 'county_deed', instrument_number: '2025012345', recording_date: '2025-09-03', grantor: sellers[5], grantee: 'Pat Buyer', county: 'Synthetic', ...o });
const prep = (lot, { auth = REESE, persona = 'reese', date = '2025-09-02', buyer = { name: 'Pat Buyer' }, evidence = deed(), key = `k-${lot}-${Math.random().toString(36).slice(2, 10)}`, reason = 'Recorded deed found in the county record (synthetic)' } = {}) =>
  `SELECT ownership_proposal_prepare_ai('${auth}', '${persona}', '${LOT(lot)}', ${date === null ? 'NULL' : `'${date}'`}, '${JSON.stringify(buyer)}'::jsonb, '${JSON.stringify(evidence).replace(/'/g, "''")}'::jsonb, '${key}', '${reason}') AS r`;
const auditBefore = Number((await q1(`SELECT count(*)::int AS n FROM audit_events`)).n);
const r6 = (await q1(prep(6, { key: 'reese-lot6-deed-0001' }))).r;
const p6 = await q1(`SELECT * FROM ownership_change_proposals WHERE id = $1`, [r6.proposal_id]);
check('Reese creates a PENDING proposal under her authority, source county_deed, no flags', r6.action === 'created' && p6.status === 'pending' && p6.source === 'county_deed'
  && p6.created_by_principal === 'ai-team:reese' && p6.created_authority_id === REESE && p6.review_flags.length === 0 && p6.current_contact_id === SELLER(6), JSON.stringify({ r6, p6 }));
const ae = (await db.query(`SELECT * FROM audit_events WHERE entity_id = $1`, [r6.proposal_id])).rows;
check('one AI audit event: Reese, her authority, no employee, the evidence', ae.length === 1 && ae[0].actor_user_id === null && ae[0].actor_persona === 'reese'
  && ae[0].delegated_authority_id === REESE && ae[0].action === 'ownership_proposal.prepared' && ae[0].evidence.instrument_number === '2025012345', JSON.stringify(ae));
const again = (await q1(prep(6, { key: 'reese-lot6-deed-0001' }))).r;
check('a retried key returns the same proposal and writes nothing', again.action === 'already' && again.proposal_id === r6.proposal_id
  && Number((await q1(`SELECT count(*)::int AS n FROM audit_events`)).n) === auditBefore + 1);
check('no employee path is needed: the function needs no user, only Reese\'s authority', ae[0].actor_user_id === null && p6.reviewed_by === null);

const qv = await q1(`SELECT created_by_principal, review_flags, fingerprint FROM v_ownership_proposals_queue WHERE id = $1`, [r6.proposal_id]);
check('the review queue shows who prepared it and the fingerprint the reviewer authorizes', qv.created_by_principal === 'ai-team:reese' && /^[0-9a-f]{64}$/.test(qv.fingerprint || '')
  && qv.fingerprint === (await q1(`SELECT ownership_proposal_fingerprint(p) AS f FROM ownership_change_proposals p WHERE id = $1`, [r6.proposal_id])).f, JSON.stringify(qv));
// Reese cannot approve.
const selfApprove = await tryErr(`SELECT approve_ownership_proposal($1, 'ai-team:reese', NULL, '2025-09-02')`, [r6.proposal_id]);
check('Reese cannot approve her own proposal (the guard refuses without a person\'s authorization)', /a person must authorize/.test(selfApprove || ''), selfApprove);
check('an AI teammate cannot insert an approved proposal', /prepares a pending ownership proposal only/.test(await tryErr(`INSERT INTO ownership_change_proposals (property_id, community_id, proposed_owner_name, source, status, created_by_principal, created_authority_id) VALUES ($1, $2, 'X Y', 'county_deed', 'approved', 'ai-team:reese', $3)`, [LOT(11), WV, REESE]) || ''));
check('a forged in_app event by an AI identity does not count', /a person must authorize/.test(await (async () => {
  const fp = (await q1(`SELECT ownership_proposal_fingerprint(p) AS f FROM ownership_change_proposals p WHERE id = $1`, [r6.proposal_id])).f;
  await db.query(`INSERT INTO authorization_events (authority_kind, action_type, target_id, fingerprint, event, channel, authorized_by_user_id, authorized_by_email) VALUES ('in_app', 'ownership_transfer', $1, $2, 'authorized', 'in_app', 'x', 'ai-team:reese')`, [r6.proposal_id, fp]);
  return await tryErr(`SELECT approve_ownership_proposal($1, 'someone', NULL, '2025-09-02')`, [r6.proposal_id]) || '';
})()));

// Evidence validation.
const refused = async (name, sql, re) => { const e = await tryErr(sql); check(name, re.test(e || ''), e); };
await refused('a deed date in the future is refused', prep(7, { date: '2099-01-01', evidence: deed({ recording_date: '2099-01-02' }) }), /in the future/);
await refused('a recording date in the future is refused', prep(7, { evidence: deed({ recording_date: '2099-01-02' }) }), /recording date .* is in the future/);
await refused('a deed dated after its recording is refused', prep(7, { date: '2025-09-10', evidence: deed({ recording_date: '2025-09-03' }) }), /after its recording date/);
await refused('a deed without an instrument number is refused', prep(7, { evidence: deed({ instrument_number: '' }) }), /instrument number/);
await refused('a deed without a grantor is refused', prep(7, { evidence: deed({ grantor: ' ' }) }), /grantor and grantee/);
await refused('an unknown evidence kind is refused', prep(7, { evidence: { kind: 'rumor' } }), /evidence kind must be/);
await refused('a packet from another community is refused', prep(7, { evidence: { kind: 'closing_packet', document_id: DOC_OTHER } }), /document on file for this community/);
await refused('a title notice without a document or email is refused', prep(7, { evidence: { kind: 'title_notice', title_company: 'Synthetic Title' } }), /document or an email/);
await refused('a deed date before the seller\'s start is refused', prep(7, { date: '2019-05-01', evidence: deed({ recording_date: '2019-05-02' }) }), /not after the current owner/);
await refused('a lot in Eaglewood (archived) is refused', prep(13), /not in a community under management/);
await refused('no buyer name is refused', prep(7, { buyer: { name: '' } }), /buyer's name/);
await refused('a short reason is refused', prep(7, { reason: 'x' }), /reason/);
await refused('another persona\'s authority is refused', prep(7, { auth: AUTH.kat, persona: 'kat' }), /no active ownership_transfer_proposal authority/);
await refused('the persona must match the authority', prep(7, { persona: 'kat' }), /no active ownership_transfer_proposal authority/);
await refused('a revoked authority is refused', prep(7, { auth: AUTH.revokedReese }), /no active ownership_transfer_proposal authority/);
const r7 = (await q1(prep(7, { evidence: deed({ grantor: 'Somebody Unrelated', grantee: 'Pat Buyer' }) }))).r;
check('a seller who is not the owner of record is created but FLAGGED', r7.action === 'created' && JSON.stringify(r7.review_flags) === '["seller_not_owner_of_record"]', JSON.stringify(r7));
const r8 = (await q1(prep(8, { evidence: { kind: 'closing_packet', document_id: DOC_WV, seller_name: sellers[7] } }))).r;
check('a closing packet on file is accepted (source title_company)', r8.action === 'created' && r8.source === 'title_company' && r8.review_flags.length === 0, JSON.stringify(r8));
const r9 = (await q1(prep(9, { evidence: { kind: 'title_notice', title_company: 'Synthetic Title', email_message_id: MSG } }))).r;
check('a title notice email is accepted; no seller named is flagged', r9.action === 'created' && JSON.stringify(r9.review_flags) === '["seller_not_stated"]', JSON.stringify(r9));
const r10 = (await q1(prep(10, { evidence: deed({ kind: 'appraisal_district', grantor: sellers[9], grantee: 'Someone Different' }) }))).r;
check('an appraisal-district record is accepted; a grantee who is not the buyer is flagged', r10.action === 'created' && r10.source === 'appraisal_district' && JSON.stringify(r10.review_flags) === '["buyer_not_grantee"]', JSON.stringify(r10));

// Duplicates.
await refused('a second proposal for a lot with one pending is refused', prep(6, { key: 'reese-lot6-deed-0002' }), /already pending for this lot/);
await refused('an idempotency key reused for another lot is refused', prep(7, { key: 'reese-lot6-deed-0001' }), /another lot/);

// ---- a person approves: in_app ---------------------------------------------------------------------
const fpOf = async (id) => (await q1(`SELECT ownership_proposal_fingerprint(p) AS f FROM ownership_change_proposals p WHERE id = $1`, [id])).f;
const inApp = async (id, fp, at = null) => (await q1(`INSERT INTO authorization_events (authority_kind, action_type, target_id, fingerprint, event, channel, authorized_by_user_id, authorized_by_email, occurred_at)
  VALUES ('in_app', 'ownership_transfer', $1, $2, 'authorized', 'in_app', $3, $4, coalesce($5::timestamptz, now())) RETURNING id`, [id, fp, OWNER_ID, OWNER_EMAIL, at])).id;
await inApp(r8.proposal_id, 'stale-fingerprint');
check('an authorization of a DIFFERENT version (stale fingerprint) does not approve', /a person must authorize/.test(await tryErr(`SELECT approve_ownership_proposal($1, 'owner', NULL, NULL)`, [r8.proposal_id]) || ''));
await inApp(r8.proposal_id, await fpOf(r8.proposal_id), new Date(Date.now() - 45 * 60 * 1000).toISOString());
check('an authorization older than 30 minutes does not approve', /a person must authorize/.test(await tryErr(`SELECT approve_ownership_proposal($1, 'owner', NULL, NULL)`, [r8.proposal_id]) || ''));
const ev8 = await inApp(r8.proposal_id, await fpOf(r8.proposal_id));
const je0 = Number((await q1(`SELECT count(*)::int AS n FROM journal_entries`)).n);
const ap8 = (await q1(`SELECT approve_ownership_proposal($1, $2, NULL, NULL) AS r`, [r8.proposal_id, `${OWNER_EMAIL} (owner, Ownership Review)`])).r;
const p8 = await q1(`SELECT * FROM ownership_change_proposals WHERE id = $1`, [r8.proposal_id]);
check('the owner\'s in_app authorization of exactly this proposal lets the approval run, and the approval records it',
  ap8.ok === true && p8.status === 'approved' && p8.approval_authorization_event_id === ev8 && p8.approval_authorization_id === null, JSON.stringify({ ap8, p8 }));
check('attribution survives approval (principal, authority, evidence, flags, notes)', p8.created_by_principal === 'ai-team:reese' && p8.created_authority_id === REESE
  && p8.evidence.kind === 'closing_packet' && p8.preparation_notes.startsWith('Recorded deed'));
check('no GL row is written by the approval', Number((await q1(`SELECT count(*)::int AS n FROM journal_entries`)).n) === je0);
check('attribution is write-once after approval', /written once/.test(await tryErr(`UPDATE ownership_change_proposals SET preparation_notes = 'changed' WHERE id = $1`, [r8.proposal_id]) || ''));
check('the approval\'s authorization cannot be changed later', /recorded once/.test(await tryErr(`UPDATE ownership_change_proposals SET approval_authorization_event_id = NULL WHERE id = $1`, [r8.proposal_id]) || ''));
await refused('an approved transfer on the same date blocks a new proposal for that lot and date', prep(8, { date: (await q1(`SELECT effective_start_date::text AS d FROM ownership_change_proposals WHERE id = $1`, [r8.proposal_id])).d, evidence: { kind: 'closing_packet', document_id: DOC_WV, seller_name: 'Pat Buyer' } }), /not after the current owner|already recorded/);

// A legacy proposal (one of the five): the owner's in_app authorization approves it and the approval names it.
const ev5 = await inApp(FIVE[0], await fpOf(FIVE[0]));
check('a legacy 2026-12-01 proposal is approved by the owner\'s authorization and the approval records it; its own record is untouched',
  (await q1(`SELECT approve_ownership_proposal($1, $2, NULL, NULL) AS r`, [FIVE[0], `${OWNER_EMAIL} (owner, Ownership Review)`])).r.ok === true
  && (await q1(`SELECT approval_authorization_event_id AS e, created_by_principal AS c, source_filename AS f FROM ownership_change_proposals WHERE id = $1`, [FIVE[0]])).e === ev5
  && (await q1(`SELECT created_by_principal AS c FROM ownership_change_proposals WHERE id = $1`, [FIVE[0]])).c === null);
check('a proposal nobody attributed (legacy) approves exactly as before', (await q1(`SELECT approve_ownership_proposal($1, 'staff', NULL, NULL) AS r`, [UNRELATED])).r.ok === true);

// ---- verified chat: owner_authorizations scope ownership_transfers ---------------------------------
const req = (await q1(`SELECT owner_authorization_request_ownership_transfers('Owner authorization ABCD1234 (chat): ownership transfers', 'Two pending transfers', $1::jsonb, $2, 'ai-team:claude', 24) AS r`,
  [JSON.stringify([r9.proposal_id, FIVE[1]]), OWNER_EMAIL])).r;
check('the request carries exact items with fingerprints and who prepared each', req.items.length === 2 && req.items.every((i) => /^[0-9a-f]{64}$/.test(i.fingerprint))
  && req.items[0].prepared_by === 'ai-team:reese' && req.items[1].prepared_by === null, JSON.stringify(req));
check('an open request already covering a proposal is refused', /open request already covers/.test(await tryErr(`SELECT owner_authorization_request_ownership_transfers('Owner authorization ABCD1235 x', 'Again the same item', $1::jsonb, $2, 'ai-team:claude', 24)`, [JSON.stringify([FIVE[1]]), OWNER_EMAIL]) || ''));
check('a non-pending proposal cannot be requested', /not pending/.test(await tryErr(`SELECT owner_authorization_request_ownership_transfers('Owner authorization ABCD1236 x', 'Approved one item', $1::jsonb, $2, 'ai-team:claude', 24)`, [JSON.stringify([r8.proposal_id]), OWNER_EMAIL]) || ''));
check('the server cannot mark a request authorized directly (596 guard)', /change only through their functions/.test(await tryErr(`UPDATE owner_authorizations SET status = 'authorized', authorized_by_user_id = 'x', authorized_by_email = 'x', authorized_at = now() WHERE id = $1`, [req.id]) || ''));
const quote = 'Approve the two transfers';
const evidence = { channel: 'owner_chat', source: 'claude_code', session_id: 'session-0001', message_uuid: '60000000-0000-4000-8000-000000000001', message_timestamp: new Date().toISOString(),
  instruction_text: `${quote} ${r9.proposal_id.slice(0, 8)} and ${FIVE[1].slice(0, 8)}.`, quote, line_sha256: 'a'.repeat(64), prev_line_sha256: 'b'.repeat(64) };
await q1(`SELECT owner_authorization_record_chat($1, $2, $3, $4::jsonb, 24) AS r`, [req.id, OWNER_ID, OWNER_EMAIL, JSON.stringify(evidence)]);
const auth = await q1(`SELECT * FROM owner_authorizations WHERE id = $1`, [req.id]);
check('the chat authorization keeps the quote, session, message, timestamp and exact items', auth.status === 'authorized' && auth.evidence.quote === quote && auth.evidence.message_uuid === evidence.message_uuid && auth.items.length === 2);
for (const it of auth.items) {
  await db.query(`INSERT INTO authorization_events (authority_kind, authorization_id, action_type, target_id, fingerprint, event, channel, authorized_by_user_id, authorized_by_email, evidence)
    VALUES ('request', $1, 'ownership_transfer', $2, $3, 'authorized', 'owner_chat', $4, $5, $6)`, [auth.id, it.proposal_id, it.fingerprint, OWNER_ID, OWNER_EMAIL, JSON.stringify({ message_uuid: evidence.message_uuid, quote })]);
}
const ap1 = (await q1(`SELECT approve_ownership_proposal($1, 'owner (chat)', NULL, NULL) AS r`, [r9.proposal_id])).r;
const pf1 = await q1(`SELECT approval_authorization_id, approval_authorization_event_id FROM ownership_change_proposals WHERE id = $1`, [r9.proposal_id]);
const apL = (await q1(`SELECT approve_ownership_proposal($1, 'owner (chat)', NULL, NULL) AS r`, [FIVE[1]])).r;
check('the same chat authorization approves the named legacy proposal and the approval names it', apL.ok === true
  && (await q1(`SELECT approval_authorization_id AS a FROM ownership_change_proposals WHERE id = $1`, [FIVE[1]])).a === auth.id);
check('a verified chat authorization approves the named proposal and the approval names it', ap1.ok === true && pf1.approval_authorization_id === auth.id && !!pf1.approval_authorization_event_id, JSON.stringify(pf1));
check('the chat authorization does not reach a proposal it did not name', /a person must authorize/.test(await tryErr(`SELECT approve_ownership_proposal($1, 'owner (chat)', NULL, NULL)`, [r10.proposal_id]) || ''));

// ---- nothing else moved ------------------------------------------------------------------------------
check('an AI identity cannot be written into the audit trail as an employee (617)', !!(await tryErr(`INSERT INTO audit_events (actor_user_id, actor_persona, authority_class, entity_type, entity_id, action, reason) VALUES ($1, 'reese', 'x', 'e', 'i', 'a', 'r')`, [OWNER_ID])));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
