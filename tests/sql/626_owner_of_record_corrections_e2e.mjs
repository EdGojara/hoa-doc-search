// tests/sql/626_owner_of_record_corrections_e2e.mjs - migration 626 (owner-of-record corrections) applied END TO
// END through the single-migration tool with its REAL checks file, on a world built from the REAL control-account
// migrations 599 / 602 / 600, the REAL ownership guards (456, 459, 536), the REAL balance views (195, 457) and the
// REAL Owner Authorization Service functions (596 guard, 597 in_app / owner_chat). Synthetic lots only. Proves:
//   - the checks file matches exactly what 626 does (objects, no rows);
//   - scenario A (seller still on the record; buyer since the deed; buyer-period ledger rows on the open period,
//     one of them unstamped): the buyer becomes the owner of the existing period from the effective date, the
//     seller gets a closed period ending the day before, every ledger row stays put with the same amounts, dates,
//     entries and detail, the buyer keeps 551.00, and the unstamped row is stamped within the controls;
//   - scenario B (one lot's ownership points at a contact shared with three other lots): only that lot is
//     repointed, to a new contact or to an existing one; the other lots and the shared contact are untouched;
//   - financial invariants: the community's entries, lines, control totals (1300 / 1310 / 2400 / 2410), detail,
//     owner ledger and balance views are fingerprinted; a hidden change aborts the correction;
//   - nothing applies without the owner's authorization (waiting, email channel, another approver, another
//     correction, an expired request, records changed since approval); another principal cannot propose or apply;
//   - a re-run is a no-op; a dry run changes nothing; direct writes stay refused.
// Postgres 17 (PGlite 0.3.x). Skips without PGlite.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let PGlite;
try { ({ PGlite } = await import(process.env.PGLITE_MODULE || '@electric-sql/pglite')); }
catch (_) { console.log('SKIP  626 owner-of-record corrections e2e (@electric-sql/pglite not installed)'); process.exit(0); }
const require = createRequire(import.meta.url);
const A = require(`${REPO}/lib/migrations/apply_one.js`);
const F = '626_owner_of_record_corrections.sql';

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS ', name); } else { fail++; console.log('FAIL ', name, extra); } };
const lf = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const mig = (f) => lf(`${REPO}/migrations/${f}`);
// The exact text of one function (or other statement) from a real migration: from `start` to the end marker after it.
const cut = (src, start, end) => { const i = src.indexOf(start); if (i < 0) throw new Error('not found: ' + start); const j = src.indexOf(end, i); return src.slice(i, j + end.length); };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm626-e2e-'));
fs.mkdirSync(path.join(dir, 'checks'));
fs.writeFileSync(path.join(dir, F), mig(F));
fs.writeFileSync(path.join(dir, 'checks', F.replace('.sql', '.json')), lf(`${REPO}/migrations/checks/${F.replace('.sql', '.json')}`));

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

const tryErr = async (sql, p) => { try { if (p) await db.query(sql, p); else await db.exec(sql); return null; } catch (e) { return e.message; } };
const J = (v) => JSON.stringify(v);
const fp = async () => (await q1(`SELECT md5(string_agg(x, '|' ORDER BY x)) AS h FROM (
    SELECT 'je' || j::text AS x FROM journal_entries j UNION ALL SELECT 'jel' || l::text FROM journal_entry_lines l UNION ALL SELECT 'gsd' || d::text FROM gl_subledger_details d
    UNION ALL SELECT 'ht' || (to_jsonb(h) - 'tenure_id')::text FROM homeowner_transactions h) s`)).h;
const counts = async () => q1(`SELECT (SELECT count(*) FROM ownership_tenures)::int AS t, (SELECT count(*) FROM property_ownerships)::int AS o, (SELECT count(*) FROM contacts)::int AS c,
  (SELECT md5(string_agg(o::text, '|' ORDER BY o.id)) FROM property_ownerships o) AS oh, (SELECT md5(string_agg(t::text, '|' ORDER BY t.id)) FROM ownership_tenures t) AS th`);
const bal = async (t) => Number((await q1(`SELECT coalesce(sum(h.amount_cents), 0)::bigint AS s FROM homeowner_transactions h JOIN transaction_upload_batches b ON b.id = h.source_batch_id AND b.status = 'committed'
  WHERE gl_row_owner(h.tenure_id, h.property_id, h.transaction_date) = $1`, [t])).s);

// ---- the controls are in place before anything is proposed
check('direct: a correction period cannot be inserted outside the correction', !!(await tryErr(`INSERT INTO ownership_tenures (community_id, property_id, kind, end_date, origin) VALUES ($1, $2, 'owner', '2022-03-28', 'correction')`, [WV, pA])));
check('direct: even under the transfer flag a correction period is refused', !!(await tryErr(`BEGIN; SELECT set_config('trusted.ownership_transfer', 'on', true); INSERT INTO ownership_tenures (community_id, property_id, kind, end_date, origin) VALUES ('${WV}', '${pA}', 'owner', '2022-03-28', 'correction'); COMMIT;`)));
await db.exec('ROLLBACK').catch(() => {});
check('direct: ending a current ownership is still refused (459 unchanged)', /transfer/.test(await tryErr(`UPDATE property_ownerships SET end_date = '2022-03-28' WHERE id = $1`, [oA]) || ''));
check('direct: stamping the unstamped committed row trips the control-account guard (600)', /control_account/.test(await tryErr(`UPDATE homeowner_transactions SET tenure_id = $1 WHERE id = $2`, [tA, unstampedA]) || ''));
check('direct: a proposal cannot be inserted by hand', !!(await tryErr(`INSERT INTO owner_of_record_corrections (community_id, property_id, operation, spec, evidence, reason, proposed_by_kind, proposed_by, proposed_by_name, state_sha256, before_state, planned, idempotency_key)
  VALUES ($1, $2, 'repoint_ownership', '{}', '{}', 'xxxxxxxxxxxx', 'ai', 'ai-team:reese', 'Reese', repeat('a', 64), '{}', '{}', 'k')`, [WV, pA])));
for (const fn of ['owner_of_record_correction_execute(uuid, text, jsonb, uuid[], uuid)', 'owner_of_record_correction_preview(uuid, text, jsonb, uuid[], uuid)'])
  check(`grants: service_role cannot call ${fn.split('(')[0]} directly`, (await q1(`SELECT has_function_privilege('service_role', $1, 'EXECUTE') AS ok`, [fn])).ok === false);
check('grants: service_role can propose, dry-run, request, apply and withdraw', (await q1(`SELECT bool_and(has_function_privilege('service_role', f, 'EXECUTE')) AS ok FROM unnest(ARRAY[
  'owner_of_record_correction_propose(uuid, text, jsonb, uuid[], jsonb, text, text)', 'owner_of_record_correction_dry_run(uuid)', 'owner_of_record_correction_apply(uuid, uuid, text)',
  'owner_authorization_request_owner_of_record_correction(uuid, text, text, text, integer)', 'owner_of_record_correction_withdraw(uuid, text, text)']) f`)).ok === true);
check('grants: signed-in users cannot apply', (await q1(`SELECT has_function_privilege('authenticated', 'owner_of_record_correction_apply(uuid, uuid, text)', 'EXECUTE') AS ok`)).ok === false);

// ---- scenario A: propose
const evA = { basis: 'Recorded deed names the buyer as grantee; county roll shows the buyer with the homestead exemption.', deed_instrument: '2022TEST0001', resale_certificate: 'TEST-A00001', closing_date: '2022-03-29', effective_date_basis: 'recorded deed date' };
const specA = { tenure_id: tA, effective_date: '2022-03-29', new_owner: { full_name: 'Buyer Person', mailing_address: '100 Test Lane, Anytown, TX 75000' } };
const propose = async (p, op, spec, restamp, ev, by = 'ai-team:reese') => (await q1(`SELECT owner_of_record_correction_propose($1, $2, $3::jsonb, $4::uuid[], $5::jsonb, $6, $7) AS r`,
  [p, op, J(spec), restamp, J(ev), 'The record names the wrong owner; the county deed shows otherwise.', by])).r;
check('propose: a principal who is not Reese or an employee is refused', /not Reese/.test(await tryErr(`SELECT owner_of_record_correction_propose($1, 'reassign_tenure_owner', $2::jsonb, '{}', $3::jsonb, 'The record names the wrong owner.', 'ai-team:kat')`, [pA, J(specA), J(evA)]) || ''));
check('propose: evidence without a record is refused', /evidence/.test(await tryErr(`SELECT owner_of_record_correction_propose($1, 'reassign_tenure_owner', $2::jsonb, '{}', '{"basis":"because I said so, really"}'::jsonb, 'The record names the wrong owner.', 'ai-team:reese')`, [pA, J(specA)]) || ''));
const fp0 = await fp(); const c0 = await counts();
const prA = await propose(pA, 'reassign_tenure_owner', specA, [unstampedA], evA);
check('propose A: proposed with a dry run that passed every invariant', prA.status === 'proposed' && prA.planned.ok === true && prA.planned.invariants.every((i) => i.ok), J(prA).slice(0, 1500));
check('propose A: the dry run changed nothing (ledger, GL, periods, ownerships, contacts)', (await fp()) === fp0 && J(await counts()) === J(c0));
check('propose A: the plan keeps the buyer period at 551.00 and gives the seller a closed period ending 2022-03-28',
  prA.planned.before.balances[tA] === 55100 && prA.planned.after.balances[tA] === 55100 && Object.keys(prA.planned.after.balances).length === 1
  && prA.planned.after.tenures.some((t) => t.origin === 'correction' && t.end_date === '2022-03-28' && t.start_date === null), J(prA.planned.after).slice(0, 1200));
check('propose A: the plan stamps the unstamped row to the buyer period and moves no row', prA.planned.writes.some((w) => w.op === 'restamp' && w.id === unstampedA && w.after.tenure_id === tA)
  && prA.planned.after.ledger.every((r) => r.resolved_owner === tA) && prA.planned.after.ledger.length === 7);
const prA2 = await propose(pA, 'reassign_tenure_owner', specA, [unstampedA], evA);
check('propose A again: idempotent (the same proposal, nothing new)', prA2.id === prA.id && prA2.existing === true && Number((await q1(`SELECT count(*) AS n FROM owner_of_record_corrections`)).n) === 1);
const dry = (await q1(`SELECT owner_of_record_correction_dry_run($1) AS r`, [prA.id])).r;
check('dry run A: ok, records unchanged since proposal, nothing written', dry.ok === true && dry.records_unchanged_since_proposal === true && (await fp()) === fp0 && J(await counts()) === J(c0));

// ---- scenario D: a correction never moves ledger rows
check('propose D: refused when the period holds a row dated before the effective date', /dated before/.test(await tryErr(`SELECT owner_of_record_correction_propose($1, 'reassign_tenure_owner', $2::jsonb, '{}', $3::jsonb, 'The record names the wrong owner.', 'ai-team:reese')`,
  [pD, J({ tenure_id: tD, effective_date: '2022-03-29', new_owner: { full_name: 'Later Owner' } }), J(evA)]) || ''));
// ---- restamp refusals
const stampedA = rowsA[3];
check('propose: restamping a row that already carries a period is refused', /already carries/.test(await tryErr(`SELECT owner_of_record_correction_propose($1, 'reassign_tenure_owner', $2::jsonb, $3::uuid[], $4::jsonb, 'The record names the wrong owner.', 'ai-team:reese')`,
  [pA, J(specA), [stampedA], J(evA)]) || ''));

// ---- authorization: nothing applies without the owner
const apply = (c, a, by = 'ai-team:reese') => q1(`SELECT owner_of_record_correction_apply($1, $2, $3) AS r`, [c, a, by]).then((x) => x.r);
const request = async (c, subj) => (await q1(`SELECT owner_authorization_request_owner_of_record_correction($1, $2, $3, 'ai-team:reese', 72) AS r`, [c, subj, OWNER_EMAIL])).r;
check('request: only the owner can be asked', /only the owner/.test(await tryErr(`SELECT owner_authorization_request_owner_of_record_correction($1, 'x', 'admin2@example.test', 'ai-team:reese', 72)`, [prA.id]) || ''));
const reqA = await request(prA.id, 'Owner-of-record correction A');
check('request A: one item carrying the correction and its fingerprint (tier 2, executor Reese)', reqA.items.length === 1 && reqA.items[0].correction_id === prA.id
  && reqA.items[0].fingerprint === prA.fingerprint && (await q1(`SELECT sensitivity_tier, executor FROM owner_authorizations WHERE id = $1`, [reqA.id])).executor === 'ai-team:reese');
check('request A twice: refused while it waits', /already waiting/.test(await tryErr(`SELECT owner_authorization_request_owner_of_record_correction($1, 'second', $2, 'ai-team:reese', 72)`, [prA.id, OWNER_EMAIL]) || ''));
check('apply A: refused while the request is still waiting for the owner', /not authorized|requested/.test(await tryErr(`SELECT owner_of_record_correction_apply($1, $2, 'ai-team:reese')`, [prA.id, reqA.id]) || ''));
check('apply A: refused with no authorization at all', /not authorized/.test(await tryErr(`SELECT owner_of_record_correction_apply($1, gen_random_uuid(), 'ai-team:reese')`, [prA.id]) || ''));
// Another approver: a request naming someone else, authorized by that person in the app, cannot apply.
await db.query(`INSERT INTO owner_authorizations (scope, subject, summary, items, items_sha256, owner_email, requested_by, expires_at, executor, sensitivity_tier)
  VALUES ('owner_of_record_corrections', 'forged', 'A forged request naming another approver.', $1::jsonb, conversion_sha256_jsonb($1::jsonb), 'admin2@example.test', 'ai-team:reese', now() + interval '1 day', 'ai-team:reese', 2)`, [J(reqA.items)]);
const forged = (await q1(`SELECT id FROM owner_authorizations WHERE subject = 'forged'`)).id;
await db.query(`SELECT owner_authorization_record_in_app($1, $2, 'admin2@example.test', $3::jsonb)`, [forged, OTHER_ADMIN_UID, J({ channel: 'in_app', source: 'owner_panel', user_id: OTHER_ADMIN_UID })]);
check('apply A: another approver\'s authorization is refused', /only the owner/.test(await tryErr(`SELECT owner_of_record_correction_apply($1, $2, 'ai-team:reese')`, [prA.id, forged]) || ''));
// The owner authorizes in the app; another principal still cannot execute.
await db.query(`SELECT owner_authorization_record_in_app($1, $2, $3, $4::jsonb)`, [reqA.id, OWNER_UID, OWNER_EMAIL, J({ channel: 'in_app', source: 'owner_panel', user_id: OWNER_UID })]);
check('apply A: an executor who is not Reese or an employee is refused', /not Reese/.test(await tryErr(`SELECT owner_of_record_correction_apply($1, $2, 'ai-team:kat')`, [prA.id, reqA.id]) || ''));
check('nothing changed by the refusals', (await fp()) === fp0 && J(await counts()) === J(c0));

// ---- apply A
const resA = await apply(prA.id, reqA.id);
check('apply A: applied under the owner\'s in-app authorization', resA.status === 'applied' && resA.no_op === false, J(resA).slice(0, 800));
const tAprior = (await q1(`SELECT * FROM ownership_tenures WHERE property_id = $1 AND origin = 'correction'`, [pA]));
check('A: the seller has a closed prior period ending 2022-03-28 (start unrecorded, no source account)', tAprior && tAprior.end_date && tAprior.start_date === null && tAprior.vantaca_account_id === null
  && (await q1(`SELECT to_char(end_date, 'YYYY-MM-DD') AS d FROM ownership_tenures WHERE id = $1`, [tAprior.id])).d === '2022-03-28');
const oAafter = await q1(`SELECT o.*, to_char(o.end_date, 'YYYY-MM-DD') AS e FROM property_ownerships o WHERE id = $1`, [oA]);
check('A: the seller\'s ownership row is kept, ended 2022-03-28 and on the prior period', oAafter.contact_id === seller && oAafter.tenure_id === tAprior.id && oAafter.e === '2022-03-28');
const buyer = await q1(`SELECT o.*, c.full_name, c.mailing_address, to_char(o.start_date, 'YYYY-MM-DD') AS s FROM property_ownerships o JOIN contacts c ON c.id = o.contact_id WHERE o.property_id = $1 AND o.end_date IS NULL`, [pA]);
check('A: the buyer owns the existing open period from 2022-03-29', buyer.full_name === 'Buyer Person' && buyer.tenure_id === tA && buyer.s === '2022-03-29' && buyer.is_primary === true && /Anytown/.test(buyer.mailing_address || ''));
check('A: the open period itself is unchanged (same id, start, account)', !!(await q1(`SELECT 1 AS ok FROM ownership_tenures WHERE id = $1 AND end_date IS NULL AND start_date IS NULL AND vantaca_account_id = '7700101' AND origin = 'backfill_current'`, [tA])));
check('A: the buyer keeps 551.00; the seller period holds 0.00', (await bal(tA)) === 55100 && (await bal(tAprior.id)) === 0);
check('A: the unstamped row is now stamped to the buyer period; no other ledger, GL or detail byte changed', (await q1(`SELECT tenure_id FROM homeowner_transactions WHERE id = $1`, [unstampedA])).tenure_id === tA && (await fp()) === fp0);
check('A: the authorization is executed and the ledger of authorization events records it', (await q1(`SELECT status FROM owner_authorizations WHERE id = $1`, [reqA.id])).status === 'executed'
  && !!(await q1(`SELECT 1 AS ok FROM authorization_events WHERE authorization_id = $1 AND event = 'executed' AND channel = 'in_app' AND executed_by = 'ai-team:reese' AND authorized_by_email = $2`, [reqA.id, OWNER_EMAIL])));
const appA = await q1(`SELECT * FROM owner_of_record_correction_applications WHERE correction_id = $1`, [prA.id]);
check('A: the application keeps the before and after snapshots and every invariant', appA && appA.before_state.ownerships[0].contact_id === seller && appA.invariants.length >= 10 && appA.invariants.every((i) => i.ok)
  && appA.authorization_channel === 'in_app' && appA.executed_by === 'ai-team:reese');
check('A: the application record is permanent', !!(await tryErr(`DELETE FROM owner_of_record_correction_applications WHERE id = $1`, [appA.id])) && !!(await tryErr(`UPDATE owner_of_record_correction_applications SET executed_by = 'x' WHERE id = $1`, [appA.id])));
check('A: the correction record cannot be deleted or edited', !!(await tryErr(`DELETE FROM owner_of_record_corrections WHERE id = $1`, [prA.id])) && !!(await tryErr(`UPDATE owner_of_record_corrections SET reason = 'changed reason text' WHERE id = $1`, [prA.id])));
const fpA = await fp(); const cA = await counts();
const resA2 = await apply(prA.id, reqA.id);
check('apply A again: a no-op', resA2.no_op === true && resA2.status === 'applied' && (await fp()) === fpA && J(await counts()) === J(cA));

// ---- scenario B: repoint one lot of four that share a contact (two options; the owner picks one)
const evB = { basis: 'County roll names a different entity as owner of this lot only.', county_roll: '2026 certified', deed_instrument: '2022TEST0002' };
const prB1 = await propose(pB[0], 'repoint_ownership', { ownership_id: oB[0], from_contact_id: shared, to: { full_name: 'Existing Entity LLC, c/o Manager' } }, [], evB);
const prB2 = await propose(pB[0], 'repoint_ownership', { ownership_id: oB[0], from_contact_id: shared, to: { contact_id: existingEntity } }, [], evB, STAFF_UID);
check('propose B (two options): both proposed; option 2 by an employee', prB1.status === 'proposed' && prB2.status === 'proposed' && prB1.id !== prB2.id
  && (await q1(`SELECT proposed_by_kind FROM owner_of_record_corrections WHERE id = $1`, [prB2.id])).proposed_by_kind === 'staff');
const otherLots = async () => q1(`SELECT md5(string_agg(o::text, '|' ORDER BY o.id)) AS o, (SELECT md5(c::text) FROM contacts c WHERE c.id = $2) AS c FROM property_ownerships o WHERE o.id = ANY ($1::uuid[])`, [oB.slice(1), shared]);
const ol0 = await otherLots();
const reqB1 = await request(prB1.id, 'Owner-of-record correction B option 1');
const reqB2 = await request(prB2.id, 'Owner-of-record correction B option 2');
// The owner authorizes option 1 in his verified chat.
const now = new Date().toISOString();
await db.query(`SELECT owner_authorization_record_chat($1, $2, $3, $4::jsonb, 24)`, [reqB1.id, OWNER_UID, OWNER_EMAIL, J({ channel: 'owner_chat', source: 'claude_code', session_id: 'session-0001',
  message_uuid: '11111111-2222-4333-8444-555555555555', message_timestamp: now, instruction_text: 'Approve option 1 for the Court lot.', quote: 'Approve option 1',
  line_sha256: 'a'.repeat(64), prev_line_sha256: 'b'.repeat(64) })]);
const fpB0 = await fp();
const resB1 = await apply(prB1.id, reqB1.id, STAFF_UID);
check('apply B option 1: applied under the owner\'s chat authorization, executed by an employee', resB1.status === 'applied' && (await q1(`SELECT authorization_channel, executed_by_kind FROM owner_of_record_correction_applications WHERE correction_id = $1`, [prB1.id])).authorization_channel === 'owner_chat');
const nowB = await q1(`SELECT c.full_name, o.tenure_id, o.end_date FROM property_ownerships o JOIN contacts c ON c.id = o.contact_id WHERE o.id = $1`, [oB[0]]);
check('B: only this lot\'s ownership row now points at the new contact (same row, same period, still open)', nowB.full_name === 'Existing Entity LLC, c/o Manager' && nowB.tenure_id === tB[0] && nowB.end_date === null);
check('B: the other three lots and the shared contact are untouched', J(await otherLots()) === J(ol0));
check('B: no period was created, no ledger or GL byte changed', Number((await q1(`SELECT count(*) AS n FROM ownership_tenures WHERE property_id = $1`, [pB[0]])).n) === 1 && (await fp()) === fpB0);
// Option 2 was authorized too, but the records changed under it: refused.
await db.query(`SELECT owner_authorization_record_in_app($1, $2, $3, $4::jsonb)`, [reqB2.id, OWNER_UID, OWNER_EMAIL, J({ channel: 'in_app', source: 'owner_panel', user_id: OWNER_UID })]);
check('apply B option 2: refused because the lot\'s records changed after the owner approved', /changed after the owner authorized/.test(await tryErr(`SELECT owner_of_record_correction_apply($1, $2, 'ai-team:reese')`, [prB2.id, reqB2.id]) || ''));
const wd = (await q1(`SELECT owner_of_record_correction_withdraw($1, 'ai-team:reese', 'The owner chose option 1.') AS r`, [prB2.id])).r;
check('withdraw B option 2: withdrawn and kept', wd.status === 'withdrawn' && (await q1(`SELECT status FROM owner_of_record_corrections WHERE id = $1`, [prB2.id])).status === 'withdrawn');

// ---- scenario C: repoint to an EXISTING contact; an email authorization and an authorization for another correction are refused
const prC = await propose(pB[1], 'repoint_ownership', { ownership_id: oB[1], from_contact_id: shared, to: { contact_id: existingEntity } }, [], evB);
const reqC = await request(prC.id, 'Owner-of-record correction C');
check('apply C: the owner\'s authorization of a different correction is refused', /another correction|not authorized|executed/.test(await tryErr(`SELECT owner_of_record_correction_apply($1, $2, 'ai-team:reese')`, [prC.id, reqB1.id]) || ''));
// An email-reply authorization (553 / 555 channel) is not accepted for this scope.
await db.exec(`BEGIN; SELECT set_config('trusted.owner_authorization_writer', 'on', true);
  UPDATE owner_authorizations SET request_message_id = 'm1', request_conversation_id = 'c1' WHERE id = '${reqC.id}';
  UPDATE owner_authorizations SET status = 'authorized', authorized_by_user_id = '${OWNER_UID}', authorized_by_email = '${OWNER_EMAIL}', authorized_at = now(),
    evidence = '{"internet_message_id":"x","auth_as":"Internal","auth_source":"s","auth_mechanism":"m","conversation_id":"c1","in_reply_to":"m1"}' WHERE id = '${reqC.id}'; COMMIT;`);
check('apply C: an email-reply authorization is refused (app or verified chat only)', /app or in his verified chat/.test(await tryErr(`SELECT owner_of_record_correction_apply($1, $2, 'ai-team:reese')`, [prC.id, reqC.id]) || ''));
check('C: the lot is unchanged after the refusals', (await q1(`SELECT contact_id FROM property_ownerships WHERE id = $1`, [oB[1]])).contact_id === shared);

// ---- the invariants are a backstop: a hidden change elsewhere in the books aborts the correction
const pE = await lot('500 Test Lane', '7700500'); const tE = await period(pE, '7700500'); const cE = await contact('Wrong Name'); const oE = await own(pE, cE, tE);
const victim = rowsA[4];
await db.exec(`CREATE FUNCTION e2e_sabotage() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN
  IF current_setting('trusted.owner_of_record_correction', true) = 'on' THEN
    PERFORM set_config('trusted.gl_subledger_writer', 'on', true);
    UPDATE homeowner_transactions SET description = 'tampered' WHERE id = '${victim}';
    PERFORM set_config('trusted.gl_subledger_writer', 'off', true);
  END IF; RETURN NEW; END $f$;
  CREATE TRIGGER e2e_sabotage AFTER UPDATE ON property_ownerships FOR EACH ROW EXECUTE FUNCTION e2e_sabotage();`);
const sabMsg = (await tryErr(`SELECT owner_of_record_correction_propose($1, 'repoint_ownership', $2::jsonb, '{}', $3::jsonb, 'The record names the wrong owner.', 'ai-team:reese')`,
  [pE, J({ ownership_id: oE, from_contact_id: cE, to: { full_name: 'Right Name' } }), J(evB)]) || '');
check('invariants: a change to another owner-ledger row during the correction aborts it (the owner_ledger fingerprint)', /owner_ledger changed/.test(sabMsg), sabMsg);
await db.exec(`DROP TRIGGER e2e_sabotage ON property_ownerships; DROP FUNCTION e2e_sabotage();`);
check('invariants: nothing was left behind by the aborted correction', (await q1(`SELECT description FROM homeowner_transactions WHERE id = $1`, [victim])).description === 'charge'
  && (await q1(`SELECT contact_id FROM property_ownerships WHERE id = $1`, [oE])).contact_id === cE);
// A balance tripwire: moving a row between owners is caught even if a pre-check were bypassed.
await db.exec(`CREATE FUNCTION e2e_move() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN
  IF current_setting('trusted.owner_of_record_correction', true) = 'on' AND NEW.origin = 'correction' THEN
    PERFORM set_config('trusted.gl_subledger_writer', 'on', true);
    UPDATE homeowner_transactions SET tenure_id = NEW.id WHERE property_id = NEW.property_id AND tenure_id IS NOT NULL AND transaction_date = '2026-07-31' AND amount_cents = 2500;
    PERFORM set_config('trusted.gl_subledger_writer', 'off', true);
  END IF; RETURN NEW; END $f$;
  CREATE TRIGGER e2e_move AFTER INSERT ON ownership_tenures FOR EACH ROW EXECUTE FUNCTION e2e_move();`);
const pF = await lot('600 Test Lane', '7700600'); const tF = await period(pF, '7700600'); await own(pF, await contact('Seller F'), tF);
await ledger(pF, '7700600', tF, tF, '2026-07-31', 2500, 'charge');
const movMsg = (await tryErr(`SELECT owner_of_record_correction_propose($1, 'reassign_tenure_owner', $2::jsonb, '{}', $3::jsonb, 'The record names the wrong owner.', 'ai-team:reese')`,
  [pF, J({ tenure_id: tF, effective_date: '2022-03-29', new_owner: { full_name: 'Buyer F' } }), J(evA)]) || '');
check('invariants: a ledger row moved to the prior owner aborts the correction (per-owner balances / resolved owner)', /owner_ledger changed|moved owner|balances moved/.test(movMsg), movMsg);
await db.exec(`DROP TRIGGER e2e_move ON ownership_tenures; DROP FUNCTION e2e_move();`);
check('invariants: the moved row is back with its owner', (await bal(tF)) === 2500 && Number((await q1(`SELECT count(*) AS n FROM ownership_tenures WHERE property_id = $1`, [pF])).n) === 1);

// ---- expiry
const prG = await propose(pB[2], 'repoint_ownership', { ownership_id: oB[2], from_contact_id: shared, to: { full_name: 'Entity Five LLC' } }, [], evB);
const reqG = await request(prG.id, 'Owner-of-record correction G');
await db.query(`SELECT owner_authorization_record_in_app($1, $2, $3, $4::jsonb)`, [reqG.id, OWNER_UID, OWNER_EMAIL, J({ channel: 'in_app', source: 'owner_panel', user_id: OWNER_UID })]);
// Simulate time passing past the request's expiry (the request row is fixed, so shift the clock-relevant check by recreating a short one).
await db.exec(`ALTER TABLE owner_authorizations DISABLE TRIGGER trg_owner_authorizations_guard; UPDATE owner_authorizations SET expires_at = now() - interval '1 minute' WHERE id = '${reqG.id}'; ALTER TABLE owner_authorizations ENABLE TRIGGER trg_owner_authorizations_guard;`);
check('apply G: an expired authorization is refused', /expired/.test(await tryErr(`SELECT owner_of_record_correction_apply($1, $2, 'ai-team:reese')`, [prG.id, reqG.id]) || ''));

console.log(`\n626 owner-of-record corrections e2e: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
