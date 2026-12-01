// tests/sql/635_owner_of_record_proposal_provenance_e2e.mjs - migration 635 applied through the single-migration tool
// with its REAL checks file, on top of 626 and 630 applied the same way (same real-function world as the 626 / 630 e2e).
// Proves: an owner-of-record proposal (single or set) by an AI principal must state who prepared it; a Claude Code
// session is recorded as claude_code_*, never as the teammate alone; an employee cannot claim a teammate provenance;
// the old signatures without provenance are gone; provenance is fixed once written; nothing else changed.
// Postgres 17 (PGlite 0.3.x). Skips without PGlite.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let PGlite;
try { ({ PGlite } = await import(process.env.PGLITE_MODULE || '@electric-sql/pglite')); }
catch (_) { console.log('SKIP  635 owner-of-record proposal provenance e2e (@electric-sql/pglite not installed)'); process.exit(0); }
const require = createRequire(import.meta.url);
const A = require(`${REPO}/lib/migrations/apply_one.js`);
const F = '626_owner_of_record_corrections.sql';
const F2 = '630_owner_of_record_correction_sets.sql';
const F3 = '635_owner_of_record_proposal_provenance.sql';

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS ', name); } else { fail++; console.log('FAIL ', name, extra); } };
const lf = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const mig = (f) => lf(`${REPO}/migrations/${f}`);
// The exact text of one function (or other statement) from a real migration: from `start` to the end marker after it.
const cut = (src, start, end) => { const i = src.indexOf(start); if (i < 0) throw new Error('not found: ' + start); const j = src.indexOf(end, i); return src.slice(i, j + end.length); };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm635-e2e-'));
fs.mkdirSync(path.join(dir, 'checks'));
for (const f of [F, F2, F3]) { fs.writeFileSync(path.join(dir, f), mig(f)); fs.writeFileSync(path.join(dir, 'checks', f.replace('.sql', '.json')), lf(`${REPO}/migrations/checks/${f.replace('.sql', '.json')}`)); }

const WV = 'a0000000-0000-4000-8000-000000000001';
const MC = '00000000-0000-0000-0000-0000000000aa';
const OWNER_UID = '0e000000-0000-4000-8000-000000000001';
const STAFF_UID = '0e000000-0000-4000-8000-000000000002';
const OTHER_ADMIN_UID = '0e000000-0000-4000-8000-000000000003';
const OWNER_EMAIL = 'egojara@bedrocktx.com';

const db = new PGlite();
await db.exec(lf(`${REPO}/tests/sql/accounting_world.sql`));
await db.exec(`
  INSERT INTO management_companies VALUES ('${MC}');
  INSERT INTO communities VALUES ('${WV}', '${MC}', 'WV', '2026-07-31', true);
  CREATE OR REPLACE FUNCTION conversion_sha256_jsonb(p jsonb) RETURNS text LANGUAGE sql IMMUTABLE AS $f$ SELECT encode(sha256(convert_to(p::text, 'UTF8')), 'hex') $f$;
`);
const q1 = async (sql, p) => (await db.query(sql, p)).rows[0];
const acct = async (n) => (await q1(`INSERT INTO chart_of_accounts (community_id, account_number) VALUES ($1, $2) RETURNING id`, [WV, n])).id;
const AC = {};
for (const n of ['1000', '1300', '1310', '2400', '2410', '4000']) AC[n] = await acct(n);
await db.query(`INSERT INTO community_account_roles VALUES ($1, 'homeowner_ar', $2), ($1, 'prepaid_assessments', $3)`, [WV, AC['1300'], AC['2400']]);
const per = (await q1(`INSERT INTO accounting_periods (community_id, period_start, period_end, status) VALUES ($1, '2026-07-01', '2026-12-31', 'open') RETURNING id`, [WV])).id;

// ---- the ownership schema as production has it (456 / 459 / 536 / 553 / 049), with the REAL guard functions
const m456 = mig('456_ownership_tenures.sql'), m459 = mig('459_ownership_transfer_single_path.sql'), m536 = mig('536_conversion_execute_establishment.sql');
await db.exec(`
  ALTER TABLE properties ADD COLUMN street_address text, ADD COLUMN vantaca_account_id text, ADD COLUMN excluded_at timestamptz;
  ALTER TABLE homeowner_transactions ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();
  ALTER TABLE ownership_tenures ALTER COLUMN property_id DROP NOT NULL,
    ADD COLUMN origin text NOT NULL DEFAULT 'backfill_current', ADD COLUMN created_by_proposal_id uuid, ADD COLUMN notes text,
    ADD COLUMN created_at timestamptz NOT NULL DEFAULT now(), ADD COLUMN start_date_basis text;
  ALTER TABLE ownership_tenures ADD CONSTRAINT ownership_tenures_origin_check CHECK (origin IN ('backfill_current','backfill_historical','backfill_legacy','transfer','conversion'));
  ALTER TABLE ownership_tenures ADD CONSTRAINT ownership_tenures_kind_check CHECK (kind IN ('owner', 'legacy'));
  ALTER TABLE ownership_tenures ADD CONSTRAINT ownership_tenures_dates_ordered CHECK (end_date IS NULL OR start_date IS NULL OR end_date >= start_date);
  ALTER TABLE ownership_tenures ADD CONSTRAINT ownership_tenures_start_date_basis_check CHECK (start_date_basis IS NULL OR start_date_basis IN ('settlement', 'county_deed', 'unknown'));
  CREATE UNIQUE INDEX uq_ownership_tenures_current ON ownership_tenures (property_id) WHERE kind = 'owner' AND end_date IS NULL;
  CREATE UNIQUE INDEX uq_ownership_tenures_vantaca ON ownership_tenures (community_id, vantaca_account_id) WHERE vantaca_account_id IS NOT NULL;
  CREATE TABLE contacts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), full_name text NOT NULL, primary_email text, mailing_address text, notes text,
    created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
  ALTER TABLE property_ownerships ADD COLUMN end_date date, ADD COLUMN vesting text, ADD COLUMN source text, ADD COLUMN notes text,
    ADD COLUMN created_at timestamptz NOT NULL DEFAULT now(), ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
  CREATE TABLE user_profiles (id uuid PRIMARY KEY, email text NOT NULL, full_name text, role text NOT NULL DEFAULT 'staff', is_active boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now());
  INSERT INTO user_profiles (id, email, full_name, role) VALUES ('${OWNER_UID}', '${OWNER_EMAIL}', 'Owner', 'admin'),
    ('${STAFF_UID}', 'staff@example.test', 'Staff Member', 'staff'), ('${OTHER_ADMIN_UID}', 'admin2@example.test', 'Other Admin', 'admin');
`);
await db.exec(cut(m456, 'CREATE OR REPLACE FUNCTION ownership_tenures_guard()', '$fn$;'));
await db.exec(`CREATE TRIGGER trg_ownership_tenures_guard BEFORE UPDATE OR DELETE ON ownership_tenures FOR EACH ROW EXECUTE FUNCTION ownership_tenures_guard();`);
await db.exec(cut(m459, 'CREATE OR REPLACE FUNCTION ownership_transfer_in_progress()', '$fn$;'));
await db.exec(cut(m459, 'CREATE OR REPLACE FUNCTION property_ownerships_transfer_guard()', '$fn$;'));
await db.exec(`CREATE TRIGGER trg_property_ownerships_transfer_guard BEFORE INSERT OR UPDATE OR DELETE ON property_ownerships FOR EACH ROW EXECUTE FUNCTION property_ownerships_transfer_guard();`);
await db.exec(cut(m536, 'CREATE OR REPLACE FUNCTION ownership_tenures_transfer_only()', '$fn$;'));
await db.exec(`CREATE TRIGGER trg_ownership_tenures_transfer_only BEFORE INSERT OR UPDATE ON ownership_tenures FOR EACH ROW EXECUTE FUNCTION ownership_tenures_transfer_only();`);

// ---- control accounts: the REAL 599 / 602 / 600
await db.exec(mig('599_subledger_control_accounts.sql'));
await db.exec(mig('602_owner_position_unstamped_rows.sql'));
await db.exec(mig('600_subledger_control_enforcement.sql'));
// ---- the balance views (195, 457)
const m457 = mig('457_current_tenure_reader_views.sql'), m195 = mig('195_homeowner_transactions.sql');
await db.exec(cut(m457, 'CREATE OR REPLACE VIEW v_current_owner_ledger AS', 'GROUP BY h.community_id, h.tenure_id, t.kind, COALESCE(t.property_id, h.property_id), h.vantaca_account_id;'));
await db.exec(cut(m195, 'CREATE VIEW v_homeowner_current_balance AS', 'GROUP BY t.community_id, t.vantaca_account_id, t.property_id, t.contact_id;'));

// ---- the Owner Authorization Service as production has it (554 table shape + 577 columns, 596 guard, 597 channels)
await db.exec(`
  CREATE TABLE owner_authorizations (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), scope text NOT NULL, subject text NOT NULL, summary text NOT NULL, items jsonb NOT NULL, items_sha256 text NOT NULL,
    owner_email text NOT NULL, requested_by text NOT NULL, requested_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
    status text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'authorized', 'executed', 'expired', 'revoked', 'superseded')),
    authorized_by_user_id text, authorized_by_email text, authorized_at timestamptz, evidence jsonb, executed_at timestamptz, execution jsonb,
    request_message_id text, request_conversation_id text, request_sent_at timestamptz, superseded_at timestamptz, superseded_by_authority_id uuid,
    coordinator text NOT NULL DEFAULT 'ai-team:amanda', executor text, sensitivity_tier smallint NOT NULL DEFAULT 1,
    CONSTRAINT owner_authorizations_subject_unique UNIQUE (subject),
    CONSTRAINT owner_authorizations_scope_check CHECK (scope = ANY (ARRAY['conversion_objects'::text, 'accounting_runs'::text, 'legal_posting_reversals'::text])));
  CREATE TABLE authorization_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), occurred_at timestamptz NOT NULL DEFAULT now(), community_id uuid REFERENCES communities(id),
    authority_kind text NOT NULL CHECK (authority_kind IN ('request', 'grant', 'standing', 'in_app')), authorization_id uuid REFERENCES owner_authorizations(id), grant_id uuid,
    action_type text NOT NULL, target_id text, fingerprint text,
    event text NOT NULL CHECK (event IN ('requested', 'sent', 'authorized', 'declined', 'change_requested', 'clarification_requested', 'expired', 'revoked', 'executed', 'execution_failed', 'reported')),
    channel text CHECK (channel IS NULL OR channel IN ('email', 'in_app', 'conversation', 'grant', 'standing', 'voice', 'integration', 'system', 'owner_chat')),
    requested_by text, coordinator text, authorized_by_user_id text, authorized_by_email text, executed_by text, related_event_id uuid, evidence jsonb, result jsonb, note text,
    CONSTRAINT authorization_events_executor_named CHECK (event NOT IN ('executed', 'execution_failed') OR length(btrim(coalesce(executed_by, ''))) > 0));
`);
await db.exec(cut(mig('596_delegated_authority.sql'), 'CREATE OR REPLACE FUNCTION owner_authorizations_guard()', '$fn$;'));
await db.exec(`CREATE TRIGGER trg_owner_authorizations_guard BEFORE INSERT OR UPDATE OR DELETE ON owner_authorizations FOR EACH ROW EXECUTE FUNCTION owner_authorizations_guard();`);
await db.exec(cut(mig('577_owner_authorization_service.sql'), 'CREATE OR REPLACE FUNCTION owner_authorizations_service_guard()', '$fn$;'));
await db.exec(`CREATE TRIGGER trg_owner_authorizations_service_guard BEFORE UPDATE ON owner_authorizations FOR EACH ROW EXECUTE FUNCTION owner_authorizations_service_guard();`);
await db.exec(mig('597_channel_independent_authorization.sql'));
await db.exec(`CREATE TYPE work_provenance AS ENUM ('teammate_independent', 'teammate_with_human_approval', 'claude_code_assisted', 'claude_code_direct', 'unknown_external_to_pipeline')`);
await db.exec(`CREATE TABLE schema_migrations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), filename text NOT NULL UNIQUE, sha256 text NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now(), applied_by text, duration_ms integer, error text)`).catch(() => {});
for (const f of ['459_ownership_transfer_single_path.sql', '536_conversion_execute_establishment.sql', '553_ownership_start_dates_county.sql', '577_owner_authorization_service.sql',
  '596_delegated_authority.sql', '597_channel_independent_authorization.sql', '600_subledger_control_enforcement.sql', '602_owner_position_unstamped_rows.sql', '631_routine_correspondence_and_provenance.sql'])
  await db.query(`INSERT INTO schema_migrations (filename, sha256) VALUES ($1, 'r') ON CONFLICT DO NOTHING`, [f]);

// ---- fixtures (synthetic): lots, owners, and owner-ledger rows written the way the engine leaves them
const batch = (await q1(`INSERT INTO transaction_upload_batches (management_company_id, community_id, period_label, as_of_date, source_format, status) VALUES ($1, $2, 'TEST626', '2026-11-30', 'manual', 'draft') RETURNING id`, [MC, WV])).id;
await db.exec(`BEGIN; SELECT set_config('trusted.gl_subledger_writer', 'on', true); UPDATE transaction_upload_batches SET status = 'committed' WHERE id = '${batch}'; COMMIT;`);
let rowN = 0, refN = 0;
const lot = async (addr, vac) => (await q1(`INSERT INTO properties (community_id, trusted_account_number, street_address, vantaca_account_id) VALUES ($1, $2, $3, $4) RETURNING id`, [WV, 'T' + vac, addr, vac])).id;
const contact = async (name, mail = null) => (await q1(`INSERT INTO contacts (full_name, mailing_address) VALUES ($1, $2) RETURNING id`, [name, mail])).id;
const period = async (p, vac, start = null) => {
  await db.exec(`BEGIN; SELECT set_config('trusted.ownership_transfer', 'on', true);
    INSERT INTO ownership_tenures (community_id, property_id, kind, start_date, vantaca_account_id, origin, start_date_basis) VALUES ('${WV}', '${p}', 'owner', ${start ? `'${start}'` : 'NULL'}, '${vac}', 'backfill_current', 'unknown'); COMMIT;`);
  return (await q1(`SELECT id FROM ownership_tenures WHERE property_id = $1 AND end_date IS NULL`, [p])).id;
};
const own = async (p, c, t) => (await q1(`INSERT INTO property_ownerships (property_id, contact_id, tenure_id, is_primary, source) VALUES ($1, $2, $3, true, 'vantaca_import') RETURNING id`, [p, c, t])).id;
// One owner-ledger row with its GL line (Dr 1300 / Cr 4000) and its subsidiary detail naming the owner period.
const ledger = async (p, vac, stampTenure, detailTenure, date, cents, desc) => {
  const r = await q1(`WITH f AS (SELECT set_config('trusted.gl_subledger_writer', 'on', true)),
    je AS (INSERT INTO journal_entries (community_id, period_id, posting_date, reference, status, total_debits_cents, total_credits_cents, source_module)
           SELECT $1, $2, $3::date, $4, 'posted', $5, $5, 'manual' FROM f RETURNING id),
    l1 AS (INSERT INTO journal_entry_lines (journal_entry_id, line_number, account_id, debit_cents) SELECT id, 1, $6, $5 FROM je RETURNING id, journal_entry_id),
    l2 AS (INSERT INTO journal_entry_lines (journal_entry_id, line_number, account_id, credit_cents) SELECT id, 2, $7, $5 FROM je RETURNING id),
    h AS (INSERT INTO homeowner_transactions (source_batch_id, source_row_index, community_id, vantaca_account_id, property_id, transaction_date, description, amount_cents, tenure_id, charge_category)
          SELECT $8, $9, $1, $10, $11, $3::date, $12, $5, $13, 'interest' FROM f RETURNING id)
    INSERT INTO gl_subledger_details (community_id, journal_entry_id, journal_entry_line_id, account_id, position, kind, tenure_id, property_id, homeowner_transaction_id, amount_cents, created_by)
    SELECT $1, l1.journal_entry_id, l1.id, $6, 'receivable', 'history_link', $14, $11, h.id, $5, 'e2e' FROM l1, h RETURNING homeowner_transaction_id AS id`,
    [WV, per, date, `T626-${++refN}`, cents, AC['1300'], AC['4000'], batch, ++rowN, vac, p, desc, stampTenure, detailTenure]);
  await db.exec(`SELECT set_config('trusted.gl_subledger_writer', 'off', false)`);
  return r.id;
};

// Scenario A: the seller is still on the record; every row is the buyer's (since the 2022 deed); one row unstamped.
const pA = await lot('100 Test Lane', '7700101');
const tA = await period(pA, '7700101');
const seller = await contact('Seller Person');
const oA = await own(pA, seller, tA);
const rowsA = [];
for (const [d, c] of [['2026-07-31', 50000], ['2026-07-31', 2000], ['2026-07-31', 1500], ['2026-09-01', 400], ['2026-10-01', 400], ['2026-11-01', 400]]) rowsA.push(await ledger(pA, '7700101', tA, tA, d, c, 'charge'));
const unstampedA = await ledger(pA, '7700101', null, tA, '2026-08-01', 400, 'Late interest');
// Scenario B: one contact shared by four lots owned by different entities.
const shared = await contact('Shared Borrower', 'PO Box 1, Somewhere, AZ 85000');
const pB = [], tB = [], oB = [];
for (let i = 0; i < 4; i++) { pB.push(await lot(`${200 + i} Test Court`, `770020${i}`)); tB.push(await period(pB[i], `770020${i}`)); oB.push(await own(pB[i], shared, tB[i])); }
const existingEntity = await contact('Existing Entity LLC', 'PO Box 2, Somewhere, AZ 85000');
const pO = await lot('300 Test Way', '7700300'); const tO = await period(pO, '7700300'); await own(pO, existingEntity, tO);
// Scenario D: a lot whose open period carries a row dated before the proposed effective date.
const pD = await lot('400 Test Lane', '7700400'); const tD = await period(pD, '7700400'); await own(pD, await contact('Early Owner'), tD);
await ledger(pD, '7700400', tD, tD, '2020-05-01', 1000, 'old charge');

// ---- apply 626 through the tool
const client = { query: async (sql, params) => {
  if (params) { const r = await db.query(sql, params.map((v) => (v && typeof v === 'object' ? JSON.stringify(v) : v))); return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length }; }
  const rs = await db.exec(sql); const last = rs[rs.length - 1] || { rows: [] }; return { rows: last.rows, rowCount: last.affectedRows ?? 0 };
} };
const ctx = { client, user: { id: OWNER_UID, email: OWNER_EMAIL }, deployedCommit: 'deadbeefcafe', migrationsDir: dir, secret: 'e2e' };
const plan = await A.planMigration({ ...ctx, filename: F });
check('plan: ready, every preflight passes', plan.status === 'ready' && plan.preflight.every((p) => p.ok), JSON.stringify({ status: plan.status, error: plan.error, preflight: plan.preflight }).slice(0, 1500));
const applied = await A.applyMigration({ ...ctx, planToken: plan.plan_token, log: { error() {} }, apiCheck: async () => ({ ok: true, count: 0 }) });
if (process.argv.includes('--print-objects')) { console.log(JSON.stringify(applied.detail && applied.detail.objects, null, 2)); }
check('apply: applied and verified through the tool (objects exactly as the checks file says, no rows)', applied.status === 'applied',
  JSON.stringify({ status: applied.status, error: applied.error, detail: applied.detail && { problems: applied.detail.problems, row_changes: applied.detail.row_changes, verify: applied.detail.verify } }).slice(0, 3000));

const plan2 = await A.planMigration({ ...ctx, filename: F2 });
check('630 plan: ready, every preflight passes', plan2.status === 'ready' && plan2.preflight.every((p) => p.ok), JSON.stringify({ status: plan2.status, error: plan2.error, preflight: plan2.preflight }).slice(0, 1500));
const applied2 = await A.applyMigration({ ...ctx, planToken: plan2.plan_token, log: { error() {} }, apiCheck: async () => ({ ok: true, count: 0 }) });
if (process.argv.includes('--print-objects')) { console.log('OBJECTS630 ' + JSON.stringify(applied2.detail && applied2.detail.objects)); }
check('630 apply: applied and verified through the tool (objects exactly as the checks file says, no rows)', applied2.status === 'applied',
  JSON.stringify({ status: applied2.status, error: applied2.error, detail: applied2.detail && { problems: applied2.detail.problems, row_changes: applied2.detail.row_changes, verify: applied2.detail.verify } }).slice(0, 3000));

const tryErr = async (sql, p) => { try { if (p) await db.query(sql, p); else await db.exec(sql); return null; } catch (e) { return e.message; } };
const J = (v) => JSON.stringify(v);
const fp = async () => (await q1(`SELECT md5(string_agg(x, '|' ORDER BY x)) AS h FROM (
    SELECT 'je' || j::text AS x FROM journal_entries j UNION ALL SELECT 'jel' || l::text FROM journal_entry_lines l UNION ALL SELECT 'gsd' || d::text FROM gl_subledger_details d
    UNION ALL SELECT 'ht' || (to_jsonb(h) - 'tenure_id')::text FROM homeowner_transactions h) s`)).h;
const counts = async () => q1(`SELECT (SELECT count(*) FROM ownership_tenures)::int AS t, (SELECT count(*) FROM property_ownerships)::int AS o, (SELECT count(*) FROM contacts)::int AS c,
  (SELECT md5(string_agg(o::text, '|' ORDER BY o.id)) FROM property_ownerships o) AS oh, (SELECT md5(string_agg(t::text, '|' ORDER BY t.id)) FROM ownership_tenures t) AS th`);
const bal = async (t) => Number((await q1(`SELECT coalesce(sum(h.amount_cents), 0)::bigint AS s FROM homeowner_transactions h JOIN transaction_upload_batches b ON b.id = h.source_batch_id AND b.status = 'committed'
  WHERE gl_row_owner(h.tenure_id, h.property_id, h.transaction_date) = $1`, [t])).s);

const ev = (lot) => ({ basis: 'County roll names the other household as owner of this lot; the import attached each name to the other lot.', county_roll: '2026 certified', appraisal_record: 'R-TEST-' + lot });
const requestSet = async (s, subj) => (await q1(`SELECT owner_authorization_request_owner_of_record_correction_set($1, $2, $3, 'ai-team:reese', 72) AS r`, [s, subj, OWNER_EMAIL])).r;
const inApp = (id) => db.query(`SELECT owner_authorization_record_in_app($1, $2, $3, $4::jsonb)`, [id, OWNER_UID, OWNER_EMAIL, J({ channel: 'in_app', source: 'owner_panel', user_id: OWNER_UID })]);
const applySet = (s, a, by = 'ai-team:reese') => q1(`SELECT owner_of_record_correction_set_apply($1, $2, $3) AS r`, [s, a, by]).then((x) => x.r);
const proposeSet = async (members, by = 'ai-team:reese') => (await q1(`SELECT owner_of_record_correction_set_propose($1::jsonb, $2, $3) AS r`,
  [J(members), 'Two households were recorded on each other\'s lots by the import.', by])).r;

// ---- a proposal made BEFORE 635 (old signature): stays NULL, as production's five pre-635 rows do
const P0 = await lot('100 Prov Lane', '7710100'); const t0 = await period(P0, '7710100'); const c0a = await contact('Old Name'); const o0 = await own(P0, c0a, t0);
const pre = (await q1(`SELECT owner_of_record_correction_propose($1, 'repoint_ownership', $2::jsonb, '{}', $3::jsonb, 'Proposed before 635 (old signature).', 'ai-team:reese') AS r`,
  [P0, J({ ownership_id: o0, from_contact_id: c0a, to: { full_name: 'New Name' } }), J(ev('P0'))])).r;
check('before 635: the old signature records no provenance', !!pre.id && (await q1(`SELECT count(*)::int AS n FROM owner_of_record_corrections WHERE id = $1`, [pre.id])).n === 1);

// ---- apply 635
const plan3 = await A.planMigration({ ...ctx, filename: F3 });
check('635 plan: ready, every preflight passes', plan3.status === 'ready' && plan3.preflight.every((p) => p.ok), JSON.stringify({ status: plan3.status, error: plan3.error, preflight: plan3.preflight }).slice(0, 1500));
const applied3 = await A.applyMigration({ ...ctx, planToken: plan3.plan_token, log: { error() {} }, apiCheck: async () => ({ ok: true, count: 0 }) });
if (process.argv.includes('--print-objects')) { console.log('OBJECTS635 ' + JSON.stringify(applied3.detail && applied3.detail.objects)); }
check('635 apply: applied and verified through the tool (objects exactly as the checks file says, no rows)', applied3.status === 'applied',
  JSON.stringify({ status: applied3.status, error: applied3.error, detail: applied3.detail && { problems: applied3.detail.problems, row_changes: applied3.detail.row_changes, verify: applied3.detail.verify } }).slice(0, 3000));
check('the pre-635 proposal keeps a NULL provenance (its correction lives in the notes)', (await q1(`SELECT provenance FROM owner_of_record_corrections WHERE id = $1`, [pre.id])).provenance === null);

const fp0 = await fp(); const cnt0 = await counts();
const P1 = await lot('200 Prov Lane', '7710200'); const t1 = await period(P1, '7710200'); const k1 = await contact('Wrong One'); const o1 = await own(P1, k1, t1);
const spec1 = J({ ownership_id: o1, from_contact_id: k1, to: { full_name: 'Right One' } });
const prop1 = (prov, by = 'ai-team:reese') => q1(`SELECT owner_of_record_correction_propose($1, 'repoint_ownership', $2::jsonb, '{}', $3::jsonb, 'The record names the wrong owner.', $4, $5::work_provenance) AS r`, [P1, spec1, J(ev('P1')), by, prov]).then((x) => x.r);
check('the old signature (no provenance) is gone', /does not exist/.test(await tryErr(`SELECT owner_of_record_correction_propose($1, 'repoint_ownership', $2::jsonb, '{}', $3::jsonb, 'The record names the wrong owner.', 'ai-team:reese')`, [P1, spec1, J(ev('P1'))]) || ''));
check('the old set signature is gone', /does not exist/.test(await tryErr(`SELECT owner_of_record_correction_set_propose('[]'::jsonb, 'x', 'ai-team:reese')`) || ''));
check('Reese without provenance is refused', /state who prepared/.test(await tryErr(`SELECT owner_of_record_correction_propose($1, 'repoint_ownership', $2::jsonb, '{}', $3::jsonb, 'The record names the wrong owner.', 'ai-team:reese', NULL)`, [P1, spec1, J(ev('P1'))]) || ''));
check('Reese with an unknown provenance is refused', /state who prepared/.test(await tryErr(`SELECT owner_of_record_correction_propose($1, 'repoint_ownership', $2::jsonb, '{}', $3::jsonb, 'The record names the wrong owner.', 'ai-team:reese', 'unknown_external_to_pipeline')`, [P1, spec1, J(ev('P1'))]) || ''));
check('an employee cannot claim a teammate provenance', /not a teammate/.test(await tryErr(`SELECT owner_of_record_correction_propose($1, 'repoint_ownership', $2::jsonb, '{}', $3::jsonb, 'The record names the wrong owner.', $4, 'teammate_independent')`, [P1, spec1, J(ev('P1')), STAFF_UID]) || ''));
const cc = await prop1('claude_code_direct');
check('a Claude Code session calling with Reese\'s principal is recorded as claude_code_direct', cc.provenance === 'claude_code_direct'
  && (await q1(`SELECT provenance::text AS p, proposed_by FROM owner_of_record_corrections WHERE id = $1`, [cc.id])).p === 'claude_code_direct');
check('proposing changed nothing outside the proposal', (await fp()) === fp0);
check('provenance is fixed once written', /is fixed/.test((await tryErr(`BEGIN; SELECT set_config('trusted.owner_of_record_correction_writer', 'on', true); UPDATE owner_of_record_corrections SET provenance = 'teammate_independent' WHERE id = '${cc.id}'; COMMIT;`)) || ''));
await db.exec('ROLLBACK').catch(() => {});
check('an AI row without provenance cannot be inserted even by the writer', !!(await tryErr(`BEGIN; SELECT set_config('trusted.owner_of_record_correction_writer', 'on', true);
  INSERT INTO owner_of_record_corrections (community_id, property_id, operation, spec, evidence, reason, proposed_by_kind, proposed_by, proposed_by_name, state_sha256, before_state, planned, idempotency_key)
  VALUES ('${WV}', '${P1}', 'repoint_ownership', '{}', '{}', 'xxxxxxxxxxxx', 'ai', 'ai-team:reese', 'Reese', repeat('a', 64), '{}', '{}', 'k635'); COMMIT;`)));
await db.exec('ROLLBACK').catch(() => {});
// The whole lifecycle still works under the new signature: request, owner approval, apply.
const req = (await q1(`SELECT owner_authorization_request_owner_of_record_correction($1, 'Provenance test', $2, 'ai-team:reese', 72) AS r`, [cc.id, OWNER_EMAIL])).r;
await db.query(`SELECT owner_authorization_record_in_app($1, $2, $3, $4::jsonb)`, [req.id, OWNER_UID, OWNER_EMAIL, J({ channel: 'in_app', source: 'owner_panel', user_id: OWNER_UID })]);
const ap = (await q1(`SELECT owner_of_record_correction_apply($1, $2, 'ai-team:reese') AS r`, [cc.id, req.id])).r;
check('the lifecycle still applies under the owner\'s approval', ap.status === 'applied' && (await q1(`SELECT c.full_name FROM property_ownerships o JOIN contacts c ON c.id = o.contact_id WHERE o.id = $1`, [o1])).full_name === 'Right One');

// ---- sets
const P2 = await lot('300 Prov Lane', '7710300'); const t2 = await period(P2, '7710300');
const P3 = await lot('400 Prov Lane', '7710400'); const t3 = await period(P3, '7710400');
const hA = await contact('Household A'); const hB = await contact('Household B');
const o2 = await own(P2, hA, t2); const o3 = await own(P3, hB, t3);
const members = J([{ property_id: P2, operation: 'repoint_ownership', spec: { ownership_id: o2, from_contact_id: hA, to: { contact_id: hB } }, evidence: ev('P2') },
  { property_id: P3, operation: 'repoint_ownership', spec: { ownership_id: o3, from_contact_id: hB, to: { contact_id: hA } }, evidence: ev('P3') }]);
check('a set by Reese without provenance is refused', /state who prepared/.test(await tryErr(`SELECT owner_of_record_correction_set_propose($1::jsonb, 'Two households swapped by the import.', 'ai-team:reese', NULL)`, [members]) || ''));
const set = (await q1(`SELECT owner_of_record_correction_set_propose($1::jsonb, 'Two households swapped by the import.', 'ai-team:reese', 'claude_code_direct') AS r`, [members])).r;
check('a set by a Claude Code session: the set and both members are claude_code_direct', set.provenance === 'claude_code_direct'
  && (await q1(`SELECT provenance::text AS p FROM owner_of_record_correction_sets WHERE id = $1`, [set.id])).p === 'claude_code_direct'
  && (await q1(`SELECT count(*)::int AS n FROM owner_of_record_corrections WHERE id = ANY ($1::uuid[]) AND provenance = 'claude_code_direct'`, [set.correction_ids])).n === 2);
const staffSet = await tryErr(`SELECT owner_of_record_correction_set_propose($1::jsonb, 'Two households swapped by the import.', $2, NULL)`, [members, STAFF_UID]);
check('an employee may propose without a teammate provenance (a person did it)', staffSet === null || /already belongs/.test(staffSet), staffSet);

console.log(`\n635 owner-of-record proposal provenance e2e: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
