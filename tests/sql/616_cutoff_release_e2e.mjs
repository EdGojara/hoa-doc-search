// tests/sql/616_cutoff_release_e2e.mjs — migration 616 (the release of a one-month cutoff deferral attaches as its
// schedule's recognition) applied END TO END after 607 through the single-migration tool with the REAL checks files,
// on the same small world as 606_607_rec_links_e2e (the recognition guard is the real 466 function). Synthetic data.
// Proves:
//   - before 616 the release (an entry that reverses the cutoff deferral) is refused, as the LOPF drafts were;
//   - after 616 it attaches: the draft is approved in the same call, nothing is posted, the schedule is fully recognized;
//   - every other reversal stays refused: a release of ANOTHER schedule's deferral, a reversal of an entry that is not a
//     cutoff deferral, a release on a multi-month schedule, a release dated in another month, a partial release, a
//     release whose other side is cash; the guard refuses it even under the attach flag;
//   - the 607 path (an existing manual entry) is unchanged.
// Postgres 17 (PGlite 0.3.x). Skips without PGlite.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let PGlite;
try { ({ PGlite } = await import(process.env.PGLITE_MODULE || '@electric-sql/pglite')); }
catch (_) { console.log('SKIP  616 end-to-end apply rehearsal (@electric-sql/pglite not installed)'); process.exit(0); }
const require = createRequire(import.meta.url);
const A = require(`${REPO}/lib/migrations/apply_one.js`);
const F607 = '607_recognition_attach_existing_postings.sql';
const F616 = '616_recognition_attach_cutoff_release.sql';
let pass = 0, fail = 0;
const check = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS ', name); } else { fail++; console.log('FAIL ', name, extra); } };
const lf = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm616-e2e-'));
fs.mkdirSync(path.join(dir, 'checks'));
for (const f of [F607, F616]) {
  fs.writeFileSync(path.join(dir, f), lf(`${REPO}/migrations/${f}`));
  fs.writeFileSync(path.join(dir, 'checks', f.replace('.sql', '.json')), lf(`${REPO}/migrations/checks/${f.replace('.sql', '.json')}`));
}
const m466 = lf(`${REPO}/migrations/466_recognition_schedules_controls.sql`);
const guard466 = m466.slice(m466.indexOf('CREATE OR REPLACE FUNCTION recognition_postings_guard()'), m466.indexOf('DROP TRIGGER IF EXISTS trg_recognition_postings_guard'));
const flag466 = m466.slice(m466.indexOf('CREATE OR REPLACE FUNCTION recognition_flag('), m466.indexOf('-- 1) Schedules:'));

const WV = 'a0000000-0000-4000-8000-000000000001'; const CG = 'a0000000-0000-4000-8000-000000000003'; const MC = '00000000-0000-0000-0000-0000000000aa';
const FUND = 'f0000000-0000-4000-8000-000000000001';
const db = new PGlite();
await db.exec(lf(`${REPO}/tests/sql/accounting_world.sql`));
await db.exec(`
  ALTER TABLE chart_of_accounts ADD COLUMN account_type text;
  CREATE TABLE bank_accounts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), community_id uuid NOT NULL REFERENCES communities(id), gl_account_number text, opening_position jsonb);
  CREATE TABLE bank_rec_item_investigations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), community_id uuid, bank_account_id uuid NOT NULL REFERENCES bank_accounts(id), item_key text NOT NULL, conclusion text);
  CREATE TABLE journal_entry_corrections (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), community_id uuid, corrected_je_id uuid, correcting_je_id uuid);
  CREATE TABLE recognition_schedules (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), community_id uuid NOT NULL REFERENCES communities(id), schedule_type text NOT NULL, description text, status text NOT NULL DEFAULT 'draft',
    recognize_amount_cents bigint NOT NULL, balance_account_id uuid REFERENCES chart_of_accounts(id), fund_id uuid, approved_by text, approved_at timestamptz, term_months int, source_journal_entry_id uuid REFERENCES journal_entries(id));
  CREATE TABLE recognition_schedule_periods (schedule_id uuid NOT NULL REFERENCES recognition_schedules(id), period_month date NOT NULL, scheduled_cents bigint NOT NULL, PRIMARY KEY (schedule_id, period_month));
  CREATE TABLE recognition_postings (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), schedule_id uuid NOT NULL REFERENCES recognition_schedules(id), period_month date NOT NULL, journal_entry_id uuid NOT NULL REFERENCES journal_entries(id),
    amount_cents bigint NOT NULL, kind text NOT NULL DEFAULT 'recognition', reverses_posting_id uuid REFERENCES recognition_postings(id), reversed_by_posting_id uuid REFERENCES recognition_postings(id), source_reference text, reason text, actor text, created_at timestamptz DEFAULT now(),
    CONSTRAINT recognition_postings_kind_check CHECK ((kind = 'recognition' AND amount_cents > 0 AND reverses_posting_id IS NULL) OR (kind = 'reversal' AND amount_cents < 0 AND reverses_posting_id IS NOT NULL AND reversed_by_posting_id IS NULL AND coalesce(btrim(reason), '') <> '' AND actor IS NOT NULL)));
  CREATE UNIQUE INDEX uq_recognition_postings_effective ON recognition_postings (schedule_id, period_month) WHERE kind = 'recognition' AND reversed_by_posting_id IS NULL;
  CREATE TABLE recognition_events (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), schedule_id uuid NOT NULL REFERENCES recognition_schedules(id), community_id uuid NOT NULL, event text NOT NULL CHECK (event IN ('created', 'approved', 'posted', 'reversed', 'cancelled', 'completed', 'reopened', 'backfilled')),
    period_month date, posting_id uuid REFERENCES recognition_postings(id), journal_entry_id uuid REFERENCES journal_entries(id), amount_cents bigint, detail jsonb, actor text, created_at timestamptz NOT NULL DEFAULT now());
  ${flag466}
  ${guard466}
  CREATE TRIGGER trg_recognition_postings_guard BEFORE INSERT OR UPDATE OR DELETE ON recognition_postings FOR EACH ROW EXECUTE FUNCTION recognition_postings_guard();
  INSERT INTO management_companies VALUES ('${MC}');
  INSERT INTO communities VALUES ('${WV}', '${MC}', 'WV', '2026-08-01', true), ('${CG}', '${MC}', 'CG', '2026-08-01', true);
  INSERT INTO schema_migrations (filename, sha256) VALUES ('601_bank_rec_completion_standard.sql', 'r'), ('466_recognition_schedules_controls.sql', 'r');
`);
const q1 = async (sql, p) => (await db.query(sql, p)).rows[0];
const tryErr = async (sql, p) => { try { if (p) await db.query(sql, p); else await db.exec(sql); return null; } catch (e) { return e.message; } };
const acct = async (c, n, t) => (await q1(`INSERT INTO chart_of_accounts (community_id, account_number, account_type, fund_id) VALUES ($1, $2, $3, $4) RETURNING id`, [c, n, t, FUND])).id;
let refN = 0;
const je = async (c, date, lines, extra = {}) => {
  const tot = lines.reduce((t, l) => t + (l.d || 0), 0);
  const j = await q1(`INSERT INTO journal_entries (community_id, posting_date, reference, source_module, source_reference, total_debits_cents, total_credits_cents, status, reverses_je_id) VALUES ($1, $2, $3, $4, $5, $6, $6, 'posted', $7) RETURNING id, reference`,
    [c, date, extra.reference || `JE-2026-${String(++refN).padStart(5, '0')}`, extra.source_module || 'manual', extra.source_reference || null, tot, extra.reverses || null]);
  const ids = [];
  for (const [i, l] of lines.entries()) ids.push((await q1(`INSERT INTO journal_entry_lines (journal_entry_id, line_number, account_id, debit_cents, credit_cents, memo) VALUES ($1, $2, $3, $4, $5, 'e2e') RETURNING id`, [j.id, i + 1, l.a, l.d || 0, l.c || 0])).id);
  return { ...j, lines: ids };
};
const client = { query: async (sql, params) => {
  if (params) { const r = await db.query(sql, params.map((v) => (v && typeof v === 'object' ? JSON.stringify(v) : v))); return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length }; }
  const rs = await db.exec(sql); const last = rs[rs.length - 1] || { rows: [] }; return { rows: last.rows, rowCount: last.affectedRows ?? 0 };
} };
const ctx = { client, user: { id: 'owner-uuid', email: 'owner@example.test' }, deployedCommit: 'deadbeefcafe', migrationsDir: dir, secret: 'e2e' };
const applyOne = async (filename) => {
  const plan = await A.planMigration({ ...ctx, filename });
  const r = await A.applyMigration({ ...ctx, planToken: plan.plan_token, log: { error() {} }, apiCheck: async () => ({ ok: true, count: 0 }) });
  if (process.argv.includes('--print-objects')) console.log('OBJ', filename, JSON.stringify(r.detail && r.detail.objects));
  check(`${filename.slice(0, 3)} apply: applied and verified through the tool`, plan.status === 'ready' && r.status === 'applied', JSON.stringify({ s: plan.status, p: plan.preflight, e: plan.error, r: r.status, re: r.error, d: r.detail && r.detail.problems }).slice(0, 2500));
};


// ---- the world: one-month cutoff deferrals (month end) and their releases (next month) -----------
const P1410 = await acct(CG, '1410', 'asset'); const P5200 = await acct(CG, '5200', 'expense'); const P5205 = await acct(CG, '5205', 'expense'); const P1000 = await acct(CG, '1000', 'asset');
const AMT = 620879;
const deferral = async (date, inv, amt = AMT) => je(CG, date, [{ a: P1410, d: amt }, { a: P5200, c: amt - 110025 }, { a: P5205, c: 110025 }], { source_reference: `cutoff:${inv}:defer` });
const release = async (date, of, inv, amt = AMT) => je(CG, date, [{ a: P5200, d: amt - 110025 }, { a: P5205, d: 110025 }, { a: P1410, c: amt }], { source_reference: `cutoff:${inv}:reverse-defer`, reverses: of.id });
const sched1 = async (src, month, { term = 1, amt = AMT, extraMonths = [] } = {}) => {
  const id = (await q1(`INSERT INTO recognition_schedules (community_id, schedule_type, description, status, recognize_amount_cents, balance_account_id, fund_id, term_months, source_journal_entry_id) VALUES ($1, 'prepaid_expense', 'Landscape billed in advance (e2e)', 'draft', $2, $3, $4, $5, $6) RETURNING id`, [CG, amt, P1410, FUND, term, src.id])).id;
  await db.query(`INSERT INTO recognition_schedule_periods VALUES ($1, $2, $3)`, [id, month, amt - extraMonths.reduce((t, x) => t + x[1], 0)]);
  for (const [m, c] of extraMonths) await db.query(`INSERT INTO recognition_schedule_periods VALUES ($1, $2, $3)`, [id, m, c]);
  return id;
};
const ev = JSON.stringify({ basis: 'the cutoff deferral and its release (synthetic)' });
const att = (s, list) => `SELECT recognition_attach_existing_postings('${s}', '${JSON.stringify(list)}'::jsonb, 'ai-team:kat', 'the release of the one-month cutoff deferral', '${ev}'::jsonb) AS r`;
const INV = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333', '44444444-4444-4444-8444-444444444444', '55555555-5555-4555-8555-555555555555', '66666666-6666-4666-8666-666666666666', '77777777-7777-4777-8777-777777777777'];
const OWN = /release of this schedule's own one-month cutoff deferral/;

await applyOne(F607);
const d1 = await deferral('2026-08-31', INV[0]); const r1 = await release('2026-09-01', d1, INV[0]);
const S1 = await sched1(d1, '2026-09-01');
check('607 alone: the release is refused as a reversal entry (the PPD-02 drafts)', /only an existing manual entry/.test(await tryErr(att(S1, [{ period_month: '2026-09-01', journal_entry_id: r1.id }])) || ''));

await applyOne(F616);
const before = Number((await q1(`SELECT count(*)::int AS n FROM journal_entries`)).n);
const out = (await q1(att(S1, [{ period_month: '2026-09-01', journal_entry_id: r1.id }]))).r;
const s1 = await q1(`SELECT status, approved_by FROM recognition_schedules WHERE id = $1`, [S1]);
check('616: the release attaches as the schedule\'s recognition; the draft is approved in the same call; nothing posted', out.posted === false && out.approved_here === true && out.attached.length === 1 && Number(out.remaining_cents) === 0
  && s1.status === 'fully_recognized' && s1.approved_by === 'ai-team:kat' && Number((await q1(`SELECT count(*)::int AS n FROM journal_entries`)).n) === before, JSON.stringify({ out, s1 }));
check('616: the posting names the release and its reason', Number((await q1(`SELECT count(*)::int AS n FROM recognition_postings WHERE schedule_id = $1 AND journal_entry_id = $2 AND source_reference = $3 AND reason LIKE 'the release%'`, [S1, r1.id, `attached:${r1.reference}`])).n) === 1);
check('616: the release attaches once', /already attached/.test(await tryErr(att(await sched1(d1, '2026-09-01'), [{ period_month: '2026-09-01', journal_entry_id: r1.id }])) || ''));

// another schedule's deferral: the release reverses d2, the schedule's source is d3
const d2 = await deferral('2026-09-30', INV[1]); const r2 = await release('2026-10-01', d2, INV[1]);
const d3 = await deferral('2026-09-30', INV[2]);
const S3 = await sched1(d3, '2026-10-01');
check('616: the release of ANOTHER schedule\'s deferral is refused', OWN.test(await tryErr(att(S3, [{ period_month: '2026-10-01', journal_entry_id: r2.id }])) || ''));
// a reversal of an entry that is not a cutoff deferral
const plain = await je(CG, '2026-09-30', [{ a: P1410, d: AMT }, { a: P5200, c: AMT - 110025 }, { a: P5205, c: 110025 }]);
const rp = await je(CG, '2026-10-01', [{ a: P5200, d: AMT - 110025 }, { a: P5205, d: 110025 }, { a: P1410, c: AMT }], { reverses: plain.id });
const SP = await sched1(plain, '2026-10-01');
check('616: the reversal of an entry that is not a cutoff deferral is refused', OWN.test(await tryErr(att(SP, [{ period_month: '2026-10-01', journal_entry_id: rp.id }])) || ''));
// a multi-month schedule
const d4 = await deferral('2026-10-31', INV[3]); const r4 = await release('2026-11-01', d4, INV[3]);
const S4 = await sched1(d4, '2026-11-01', { term: 2, extraMonths: [['2026-12-01', 100000]] });
check('616: a release on a multi-month schedule is refused', OWN.test(await tryErr(att(S4, [{ period_month: '2026-11-01', journal_entry_id: r4.id }])) || ''));
// dated in another month than the schedule's
const d5 = await deferral('2026-10-31', INV[4]); const r5 = await release('2026-12-01', d5, INV[4]);
const S5 = await sched1(d5, '2026-11-01');
check('616: a release dated outside the schedule\'s month is refused', /not in 2026-11/.test(await tryErr(att(S5, [{ period_month: '2026-11-01', journal_entry_id: r5.id }])) || ''));
// a partial release: the reversing entry is not the month's amount
const d6 = await deferral('2026-10-31', INV[5]); const r6 = await je(CG, '2026-11-02', [{ a: P5200, d: 1000 }, { a: P1410, c: 1000 }], { reverses: d6.id });
const S6 = await sched1(d6, '2026-11-01');
check('616: a release for less than the month is refused (amounts must be equal)', /must be equal/.test(await tryErr(att(S6, [{ period_month: '2026-11-01', journal_entry_id: r6.id }])) || ''));
// a release whose other side is cash, not an expense
const d7 = await deferral('2026-10-31', INV[6]); const r7 = await je(CG, '2026-11-03', [{ a: P1000, d: AMT }, { a: P1410, c: AMT }], { reverses: d7.id });
const S7 = await sched1(d7, '2026-11-01');
check('616: a release whose other side is not an expense account is refused', /not an expense account/.test(await tryErr(att(S7, [{ period_month: '2026-11-01', journal_entry_id: r7.id }])) || ''));
// the guard: the attach flag alone does not let another schedule's release stand in
const flagErr = await tryErr(`BEGIN; SELECT set_config('trusted.recognition_post', 'on', true); SELECT set_config('trusted.recognition_attach', 'on', true); UPDATE recognition_schedules SET status = 'active' WHERE id = '${S3}'; INSERT INTO recognition_postings (schedule_id, period_month, journal_entry_id, amount_cents, source_reference, reason, actor) VALUES ('${S3}', '2026-10-01', '${r2.id}', ${AMT}, 'attached:${r2.reference}', 'x', 'x'); COMMIT;`);
await tryErr('ROLLBACK');
check('616: the guard refuses another schedule\'s release even under the attach flag', /cutoff deferral/.test(flagErr || ''), flagErr);
// the 607 path is unchanged
const S8 = (await q1(`INSERT INTO recognition_schedules (community_id, schedule_type, description, status, recognize_amount_cents, balance_account_id, fund_id, term_months) VALUES ($1, 'prepaid_expense', 'Gate service (e2e)', 'active', 112526, $2, $3, 2) RETURNING id`, [CG, P1410, FUND])).id;
for (const m of ['2026-08-01', '2026-09-01']) await db.query(`INSERT INTO recognition_schedule_periods VALUES ($1, $2, 56263)`, [S8, m]);
const man = await je(CG, '2026-08-31', [{ a: P5200, d: 56263 }, { a: P1410, c: 56263 }]);
check('616: an existing manual entry still attaches (607 unchanged)', !(await tryErr(att(S8, [{ period_month: '2026-08-01', journal_entry_id: man.id }]))));
check('616: the release check is not executable by signed-in users', !(await q1(`SELECT has_function_privilege('authenticated', 'recognition_is_cutoff_release(uuid, uuid, date)', 'EXECUTE') AS ok`).catch(() => ({ ok: false }))).ok);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
