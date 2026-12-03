// tests/sql/644_retire_withdrawn_owner_of_record_requests_e2e.mjs - migration 644 on top of the 630 e2e world (copied).
// The 630 part below is unchanged from tests/sql/630_owner_of_record_correction_sets_e2e.mjs: migration 630 (owner-of-record correction SETS) applied through the
// single-migration tool with its REAL checks file, on top of 626 applied the same way, in the same world as the 626 e2e
// (real 599 / 600 / 602 control accounts, 456 / 459 / 536 guards, 195 / 457 views, 596 / 597 authorization functions).
// Synthetic lots only. Proves:
//   - a swap (two households recorded on each other's lots) is ONE atomic correction under ONE owner authorization:
//     both ownership rows are repointed in one transaction, nothing else changes (no period, no ledger, GL or detail byte);
//   - a member of a live set cannot be put to the owner alone, and a single-correction apply cannot use a set authorization;
//   - an unstamped row on one lot is stamped to the period it already resolves to, inside the set;
//   - refusals: no authorization, a waiting request, another approver, a set changed after approval; any member failing
//     rolls back the whole set; a re-run is a no-op; a dry run changes nothing.
// Postgres 17 (PGlite 0.3.x). Skips without PGlite.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let PGlite;
try { ({ PGlite } = await import(process.env.PGLITE_MODULE || '@electric-sql/pglite')); }
catch (_) { console.log('SKIP  644 retire withdrawn owner-of-record requests e2e (@electric-sql/pglite not installed)'); process.exit(0); }
const require = createRequire(import.meta.url);
const A = require(`${REPO}/lib/migrations/apply_one.js`);
const F = '626_owner_of_record_corrections.sql';
const F2 = '630_owner_of_record_correction_sets.sql';

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS ', name); } else { fail++; console.log('FAIL ', name, extra); } };
const lf = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const mig = (f) => lf(`${REPO}/migrations/${f}`);
// The exact text of one function (or other statement) from a real migration: from `start` to the end marker after it.
const cut = (src, start, end) => { const i = src.indexOf(start); if (i < 0) throw new Error('not found: ' + start); const j = src.indexOf(end, i); return src.slice(i, j + end.length); };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm644-e2e-'));
fs.mkdirSync(path.join(dir, 'checks'));
for (const f of [F, F2]) { fs.writeFileSync(path.join(dir, f), mig(f)); fs.writeFileSync(path.join(dir, 'checks', f.replace('.sql', '.json')), lf(`${REPO}/migrations/checks/${f.replace('.sql', '.json')}`)); }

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
await db.exec(`CREATE TABLE schema_migrations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), filename text NOT NULL UNIQUE, sha256 text NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now(), applied_by text, duration_ms integer, error text)`).catch(() => {});
for (const f of ['459_ownership_transfer_single_path.sql', '536_conversion_execute_establishment.sql', '553_ownership_start_dates_county.sql', '577_owner_authorization_service.sql',
  '596_delegated_authority.sql', '597_channel_independent_authorization.sql', '600_subledger_control_enforcement.sql', '602_owner_position_unstamped_rows.sql'])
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

// ---- the swap world: household K is recorded on lot P (it owns lot Q), household S on lot Q (it owns lot P)
const P = await lot('700 Test Court', '7700700'); const tP = await period(P, '7700700');
const Q = await lot('800 Test Drive', '7700800'); const tQ = await period(Q, '7700800');
const K = await contact('Household K', '700 Test Court, Anytown, TX 75000');
const S = await contact('Household S', '800 Test Drive, Anytown, TX 75000');
const oP = await own(P, K, tP); const oQ = await own(Q, S, tQ);
for (const [d, c] of [['2026-07-31', 120000], ['2026-07-31', 3000]]) await ledger(Q, '7700800', tQ, tQ, d, c, 'opening');
const payQ = await ledger(Q, '7700800', null, tQ, '2026-08-28', 1250, 'Late interest');
const memP = { property_id: P, operation: 'repoint_ownership', spec: { ownership_id: oP, from_contact_id: K, to: { contact_id: S } }, evidence: ev('P') };
const memQ = { property_id: Q, operation: 'repoint_ownership', spec: { ownership_id: oQ, from_contact_id: S, to: { contact_id: K } }, restamp_row_ids: [payQ], evidence: ev('Q') };
const fp0 = await fp(); const c0 = await counts();

// ---- propose the set
check('set: a principal who is not Reese or an employee is refused', /not Reese/.test(await tryErr(`SELECT owner_of_record_correction_set_propose($1::jsonb, 'Two households swapped by the import.', 'ai-team:kat')`, [J([memP, memQ])]) || ''));
check('set: one member is not a set', /2 to 10/.test(await tryErr(`SELECT owner_of_record_correction_set_propose($1::jsonb, 'Two households swapped by the import.', 'ai-team:reese')`, [J([memP])]) || ''));
check('set: the same lot twice is refused', /each lot once/.test(await tryErr(`SELECT owner_of_record_correction_set_propose($1::jsonb, 'Two households swapped by the import.', 'ai-team:reese')`,
  [J([memP, { ...memP, spec: { ...memP.spec, to: { full_name: 'Someone Else' } } }])]) || ''));
const set = await proposeSet([memP, memQ]);
check('set: proposed; the joint dry run passed every invariant of both members', set.status === 'proposed' && set.correction_ids.length === 2 && set.planned.ok === true
  && set.planned.members.length === 2 && set.planned.members.every((m) => m.invariants.every((i) => i.ok)), J(set).slice(0, 1500));
check('set: the joint plan swaps the two contacts and stamps the unstamped row to its own lot', set.planned.members[0].after.ownerships[0].contact_id === S
  && set.planned.members[1].after.ownerships[0].contact_id === K && set.planned.members[1].writes.some((w) => w.op === 'restamp' && w.id === payQ && w.after.tenure_id === tQ));
check('set: proposing changed nothing', (await fp()) === fp0 && J(await counts()) === J(c0));
check('set: proposing it again is idempotent', (await proposeSet([memP, memQ])).id === set.id);
check('set: a member cannot be put to the owner alone', /belongs to a correction set/.test(await tryErr(`SELECT owner_authorization_request_owner_of_record_correction($1, 'alone', $2, 'ai-team:reese', 72)`, [set.correction_ids[0], OWNER_EMAIL]) || ''));
const dry = (await q1(`SELECT owner_of_record_correction_set_dry_run($1) AS r`, [set.id])).r;
check('set dry run: ok, fingerprint matches the proposal, nothing written', dry.ok === true && dry.fingerprint === set.fingerprint && (await fp()) === fp0 && J(await counts()) === J(c0));

// ---- authorization
const req = await requestSet(set.id, 'Owner-of-record correction set: swap');
check('request: one item for the whole set, both members, one fingerprint (executor Reese)', req.items.length === 1 && req.items[0].set_id === set.id && req.items[0].members.length === 2
  && req.items[0].fingerprint === set.fingerprint && (await q1(`SELECT executor FROM owner_authorizations WHERE id = $1`, [req.id])).executor === 'ai-team:reese');
check('request again: refused while it waits', /already waiting/.test(await tryErr(`SELECT owner_authorization_request_owner_of_record_correction_set($1, 'again', $2, 'ai-team:reese', 72)`, [set.id, OWNER_EMAIL]) || ''));
check('apply: refused while the request waits for the owner', /not authorized|requested/.test(await tryErr(`SELECT owner_of_record_correction_set_apply($1, $2, 'ai-team:reese')`, [set.id, req.id]) || ''));
await db.query(`INSERT INTO owner_authorizations (scope, subject, summary, items, items_sha256, owner_email, requested_by, expires_at, executor, sensitivity_tier)
  VALUES ('owner_of_record_corrections', 'forged set', 'A forged request naming another approver.', $1::jsonb, conversion_sha256_jsonb($1::jsonb), 'admin2@example.test', 'ai-team:reese', now() + interval '1 day', 'ai-team:reese', 2)`, [J(req.items)]);
const forged = (await q1(`SELECT id FROM owner_authorizations WHERE subject = 'forged set'`)).id;
await db.query(`SELECT owner_authorization_record_in_app($1, $2, 'admin2@example.test', $3::jsonb)`, [forged, OTHER_ADMIN_UID, J({ channel: 'in_app', source: 'owner_panel', user_id: OTHER_ADMIN_UID })]);
check('apply: another approver is refused', /only the owner/.test(await tryErr(`SELECT owner_of_record_correction_set_apply($1, $2, 'ai-team:reese')`, [set.id, forged]) || ''));
await inApp(req.id);
check('apply: an executor who is not Reese or an employee is refused', /not Reese/.test(await tryErr(`SELECT owner_of_record_correction_set_apply($1, $2, 'ai-team:kat')`, [set.id, req.id]) || ''));
check('apply: a single-correction apply cannot use the set authorization', /another correction/.test(await tryErr(`SELECT owner_of_record_correction_apply($1, $2, 'ai-team:reese')`, [set.correction_ids[0], req.id]) || ''));
check('nothing changed by the refusals', (await fp()) === fp0 && J(await counts()) === J(c0));

// A member that fails rolls back the whole set (the second member's lot refuses).
await db.exec(`CREATE FUNCTION e2e_fail() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN
  IF current_setting('trusted.owner_of_record_correction', true) = 'on' AND NEW.property_id = '${Q}' THEN RAISE EXCEPTION 'e2e: second member fails'; END IF; RETURN NEW; END $f$;
  CREATE TRIGGER e2e_fail BEFORE UPDATE ON property_ownerships FOR EACH ROW EXECUTE FUNCTION e2e_fail();`);
const failMsg = await tryErr(`SELECT owner_of_record_correction_set_apply($1, $2, 'ai-team:reese')`, [set.id, req.id]) || '';
check('apply: the second member failing rolls back the first', /second member fails/.test(failMsg)
  && (await q1(`SELECT contact_id FROM property_ownerships WHERE id = $1`, [oP])).contact_id === K
  && (await q1(`SELECT status FROM owner_of_record_corrections WHERE id = $1`, [set.correction_ids[0]])).status === 'proposed', failMsg);
await db.exec(`DROP TRIGGER e2e_fail ON property_ownerships; DROP FUNCTION e2e_fail();`);

// ---- apply
const res = await applySet(set.id, req.id);
check('apply: both lots corrected in one transaction under the owner\'s in-app authorization', res.status === 'applied' && res.no_op === false && res.members.length === 2, J(res).slice(0, 600));
check('swap: lot P now names household S and lot Q household K (same rows, same periods, still open)',
  !!(await q1(`SELECT 1 AS ok FROM property_ownerships WHERE id = $1 AND contact_id = $2 AND tenure_id = $3 AND end_date IS NULL`, [oP, S, tP]))
  && !!(await q1(`SELECT 1 AS ok FROM property_ownerships WHERE id = $1 AND contact_id = $2 AND tenure_id = $3 AND end_date IS NULL`, [oQ, K, tQ])));
const cNow = await counts();
check('swap: no period, ownership or contact created; the contacts themselves unchanged', cNow.t === c0.t && cNow.o === c0.o && cNow.c === c0.c
  && (await q1(`SELECT mailing_address FROM contacts WHERE id = $1`, [K])).mailing_address === '700 Test Court, Anytown, TX 75000');
check('swap: the unstamped row is stamped to its own lot; balances unchanged; no other ledger, GL or detail byte changed',
  (await q1(`SELECT tenure_id FROM homeowner_transactions WHERE id = $1`, [payQ])).tenure_id === tQ && (await bal(tQ)) === 124250 && (await bal(tP)) === 0 && (await fp()) === fp0);
check('records: two applications under the one authorization; the set applied; the request executed; two executed events',
  Number((await q1(`SELECT count(*) AS n FROM owner_of_record_correction_applications WHERE authorization_id = $1 AND authorization_channel = 'in_app'`, [req.id])).n) === 2
  && (await q1(`SELECT status FROM owner_of_record_correction_sets WHERE id = $1`, [set.id])).status === 'applied'
  && (await q1(`SELECT status FROM owner_authorizations WHERE id = $1`, [req.id])).status === 'executed'
  && Number((await q1(`SELECT count(*) AS n FROM authorization_events WHERE authorization_id = $1 AND event = 'executed'`, [req.id])).n) === 2);
const fpA = await fp(); const cA = await counts();
const again = await applySet(set.id, req.id);
check('apply again: a no-op', again.no_op === true && (await fp()) === fpA && J(await counts()) === J(cA));
check('the set record cannot be deleted or edited', !!(await tryErr(`DELETE FROM owner_of_record_correction_sets WHERE id = $1`, [set.id])) && !!(await tryErr(`UPDATE owner_of_record_correction_sets SET reason = 'changed reason text' WHERE id = $1`, [set.id])));

// ---- a set whose records changed after the owner approved (in chat) is refused; withdraw
const R1 = await lot('900 Test Court', '7700900'); const tR1 = await period(R1, '7700900');
const R2 = await lot('950 Test Court', '7700950'); const tR2 = await period(R2, '7700950');
const A1 = await contact('Household A'); const B1 = await contact('Household B');
const oR1 = await own(R1, A1, tR1); const oR2 = await own(R2, B1, tR2);
const set2 = await proposeSet([{ property_id: R1, operation: 'repoint_ownership', spec: { ownership_id: oR1, from_contact_id: A1, to: { contact_id: B1 } }, evidence: ev('R1') },
  { property_id: R2, operation: 'repoint_ownership', spec: { ownership_id: oR2, from_contact_id: B1, to: { contact_id: A1 } }, evidence: ev('R2') }], STAFF_UID);
const req2 = await requestSet(set2.id, 'Owner-of-record correction set: second swap');
await db.query(`SELECT owner_authorization_record_chat($1, $2, $3, $4::jsonb, 24)`, [req2.id, OWNER_UID, OWNER_EMAIL, J({ channel: 'owner_chat', source: 'claude_code', session_id: 'session-0002',
  message_uuid: '21111111-2222-4333-8444-555555555555', message_timestamp: new Date().toISOString(), instruction_text: 'Approve the second swap.', quote: 'Approve the second swap',
  line_sha256: 'c'.repeat(64), prev_line_sha256: 'd'.repeat(64) })]);
await db.query(`UPDATE contacts SET full_name = 'Household B renamed' WHERE id = $1`, [B1]);
check('apply: a set whose records changed after the owner\'s chat approval is refused', /changed after the owner authorized this set/.test(await tryErr(`SELECT owner_of_record_correction_set_apply($1, $2, 'ai-team:reese')`, [set2.id, req2.id]) || ''));
const wd = (await q1(`SELECT owner_of_record_correction_set_withdraw($1, 'ai-team:reese', 'Records changed; prepare again.') AS r`, [set2.id])).r;
check('withdraw: the set is withdrawn and kept; its lots are untouched', wd.status === 'withdrawn' && (await q1(`SELECT contact_id FROM property_ownerships WHERE id = $1`, [oR1])).contact_id === A1);

// ---- grants
check('grants: service_role cannot call the set preview directly', (await q1(`SELECT has_function_privilege('service_role', 'owner_of_record_correction_set_preview(uuid[])', 'EXECUTE') AS ok`)).ok === false);
check('grants: signed-in users cannot apply a set', (await q1(`SELECT has_function_privilege('authenticated', 'owner_of_record_correction_set_apply(uuid, uuid, text)', 'EXECUTE') AS ok`)).ok === false);


// ============================================================================
// 644: retire the open requests of withdrawn or applied proposals (Ed 2026-12-02: "so I don't approve the same
// correction twice"). The world above (626 + 630 applied through the tool, one set withdrawn with no request open on it
// after its apply) gets the duplicate-request situation BEFORE 644, then 644 is applied through the tool.
// ============================================================================
const F3 = '644_retire_withdrawn_owner_of_record_requests.sql';
fs.writeFileSync(path.join(dir, F3), mig(F3)); fs.writeFileSync(path.join(dir, 'checks', F3.replace('.sql', '.json')), lf(`${REPO}/migrations/checks/${F3.replace('.sql', '.json')}`));
for (const f of [F, F2]) await db.query(`INSERT INTO schema_migrations (filename, sha256) VALUES ($1, 'r') ON CONFLICT DO NOTHING`, [f]);
const requestOne = async (c, subj) => (await q1(`SELECT owner_authorization_request_owner_of_record_correction($1, $2, $3, 'ai-team:reese', 72) AS r`, [c, subj, OWNER_EMAIL])).r;
const proposeOne = async (p, spec, by = 'ai-team:reese') => (await q1(`SELECT owner_of_record_correction_propose($1, 'repoint_ownership', $2::jsonb, '{}'::uuid[], $3::jsonb, $4, $5) AS r`,
  [p, J(spec), J(ev('J')), 'The record names the wrong owner; the county roll shows otherwise.', by])).r;
const statusOf = async (id) => (await q1(`SELECT status, execution FROM owner_authorizations WHERE id = $1`, [id]));

// The duplicate: two options for ONE lot (option A and option B), each put to the owner; option A withdrawn.
const J1 = await lot('1000 Test Court', '7701000'); const tJ1 = await period(J1, '7701000');
const jOld = await contact('Recorded Owner'); const oJ1 = await own(J1, jOld, tJ1);
const jEntity = await contact('Buyer Entity LLC');
const optA = await proposeOne(J1, { ownership_id: oJ1, from_contact_id: jOld, to: { full_name: 'Buyer Entity LLC, c/o Manager' } });
const optB = await proposeOne(J1, { ownership_id: oJ1, from_contact_id: jOld, to: { contact_id: jEntity } }, STAFF_UID);
const rqA = await requestOne(optA.id, 'Owner-of-record correction: option A');
const rqB = await requestOne(optB.id, 'Owner-of-record correction: option B');
await q1(`SELECT owner_of_record_correction_withdraw($1, 'ai-team:reese', 'Option B chosen; option A is the duplicate.') AS r`, [optA.id]);
check('before 644: the withdrawn option\'s request is still waiting (the duplicate the owner would see)', (await statusOf(rqA.id)).status === 'requested' && (await statusOf(rqB.id)).status === 'requested');
// A set put to the owner and then withdrawn, before 644.
const W1 = await lot('1100 Test Court', '7701100'); const tW1 = await period(W1, '7701100');
const W2 = await lot('1200 Test Court', '7701200'); const tW2 = await period(W2, '7701200');
const hW1 = await contact('Household W1'); const hW2 = await contact('Household W2');
const oW1 = await own(W1, hW1, tW1); const oW2 = await own(W2, hW2, tW2);
const setW = await proposeSet([{ property_id: W1, operation: 'repoint_ownership', spec: { ownership_id: oW1, from_contact_id: hW1, to: { contact_id: hW2 } }, evidence: ev('W1') },
  { property_id: W2, operation: 'repoint_ownership', spec: { ownership_id: oW2, from_contact_id: hW2, to: { contact_id: hW1 } }, evidence: ev('W2') }]);
const rqW = await requestSet(setW.id, 'Owner-of-record correction set: W swap');
await q1(`SELECT owner_of_record_correction_set_withdraw($1, 'ai-team:reese', 'Prepared again under a new set.') AS r`, [setW.id]);
const evBefore = Number((await q1(`SELECT count(*) AS n FROM authorization_events`)).n);

const plan3 = await A.planMigration({ ...ctx, filename: F3 });
check('644 plan: ready, every preflight passes', plan3.status === 'ready' && plan3.preflight.every((p) => p.ok), JSON.stringify({ status: plan3.status, error: plan3.error, preflight: plan3.preflight }).slice(0, 1500));
const applied3 = await A.applyMigration({ ...ctx, planToken: plan3.plan_token, log: { error() {} }, apiCheck: async () => ({ ok: true, count: 0 }) });
if (process.argv.includes('--print-objects')) { console.log('OBJECTS644 ' + JSON.stringify(applied3.detail && applied3.detail.objects)); }
check('644 apply: applied and verified through the tool (objects exactly as the checks file says, no rows added)', applied3.status === 'applied',
  JSON.stringify({ status: applied3.status, error: applied3.error, detail: applied3.detail && { problems: applied3.detail.problems, row_changes: applied3.detail.row_changes, verify: applied3.detail.verify } }).slice(0, 3000));

const a1 = await statusOf(rqA.id);
check('backfill: the withdrawn option\'s request is revoked, with the reason and the correction recorded', a1.status === 'revoked' && a1.execution.retired.correction_id === optA.id
  && a1.execution.retired.target_status === 'withdrawn' && /retired so the owner is not asked twice/.test(a1.execution.retired.reason), J(a1));
check('backfill: the chosen option\'s request still waits for the owner', (await statusOf(rqB.id)).status === 'requested');
const w1 = await statusOf(rqW.id);
check('backfill: the withdrawn set\'s request is revoked', w1.status === 'revoked' && w1.execution.retired.set_id === setW.id, J(w1));
check('backfill: no ledger row added by the migration', Number((await q1(`SELECT count(*) AS n FROM authorization_events`)).n) === evBefore);

// From now on, withdrawing retires the open request at once (the trigger), with a 'revoked' ledger row.
const J2 = await lot('1300 Test Court', '7701300'); const tJ2 = await period(J2, '7701300');
const j2Old = await contact('Another Recorded Owner'); const oJ2 = await own(J2, j2Old, tJ2);
const optC = await proposeOne(J2, { ownership_id: oJ2, from_contact_id: j2Old, to: { full_name: 'New Owner Person' } });
const rqC = await requestOne(optC.id, 'Owner-of-record correction: option C');
await q1(`SELECT owner_of_record_correction_withdraw($1, 'ai-team:reese', 'Superseded by a corrected proposal.') AS r`, [optC.id]);
const c1 = await statusOf(rqC.id);
check('trigger: withdrawing a correction revokes its open request in the same transaction', c1.status === 'revoked' && c1.execution.retired.correction_id === optC.id, J(c1));
const evC = await q1(`SELECT event, channel, action_type, target_id, executed_by FROM authorization_events WHERE authorization_id = $1 AND event = 'revoked'`, [rqC.id]);
check('trigger: one revoked ledger row (system channel, the correction named)', evC && evC.channel === 'system' && evC.action_type === 'owner_of_record_correction' && evC.target_id === optC.id && /withdrawn/.test(evC.executed_by), J(evC));

// Refusals and controls.
check('retire: a request for a live proposal is refused (it stays for the owner)', /still proposed/.test(await tryErr(`SELECT owner_authorization_retire_owner_of_record($1, 'ai-team:reese', true)`, [rqB.id]) || ''));
check('retire: a retired request again is a no-op', (await q1(`SELECT owner_authorization_retire_owner_of_record($1, 'ai-team:reese', true) AS r`, [rqA.id])).r.no_op === true);
check('retire: a request can still not be revoked by a plain update', /only through their functions/.test(await tryErr(`UPDATE owner_authorizations SET status = 'revoked' WHERE id = $1`, [rqB.id]) || ''));
check('retire: the revoked request can never be authorized afterwards', /already revoked/.test(await tryErr(`SELECT owner_authorization_record_in_app($1, $2, $3, $4::jsonb)`, [rqA.id, OWNER_UID, OWNER_EMAIL, J({ channel: 'in_app', source: 'owner_panel', user_id: OWNER_UID })]) || ''));
// The chosen option still applies under its own request.
await inApp(rqB.id);
const applB = (await q1(`SELECT owner_of_record_correction_apply($1, $2, 'ai-team:reese') AS r`, [optB.id, rqB.id])).r;
check('the chosen option applies under its own request; nothing else retired by it', applB.status === 'applied' && (await statusOf(rqB.id)).status === 'executed');
check('grants: signed-in users cannot retire a request', (await q1(`SELECT has_function_privilege('authenticated', 'owner_authorization_retire_owner_of_record(uuid, text, boolean)', 'EXECUTE') AS ok`)).ok === false);

console.log(`\n644 retire withdrawn owner-of-record requests e2e: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
