// tests/sql/606_607_rec_links_e2e.mjs — migrations 606 (a correcting book line closes an OPENING bank
// reconciliation item) and 607 (attach existing manual entries to a recognition schedule's months) applied
// END TO END through the single-migration tool with their REAL checks files, on a small world shaped like
// production (the recognition guard is the real 466 function, extracted from its migration). Proves:
//   606: a link is accepted only for a posted line on the bank account's cash account that is opposite and
//        equal to an item the opening position has; the amount is read from the line; one link per item and
//        per line; the named opening exception and investigation must match; append-only.
//   607: existing manual entries are attached to their months without posting anything; a draft schedule is
//        approved in the same transaction; amounts must be equal; a reversed, recognition or other-month
//        entry is refused; an entry is attached once; the evidence is recorded; ordinary recognition
//        postings still pass the guard and a direct insert is still refused.
// Postgres 17 (PGlite 0.3.x). Skips without PGlite.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let PGlite;
try { ({ PGlite } = await import(process.env.PGLITE_MODULE || '@electric-sql/pglite')); }
catch (_) { console.log('SKIP  606/607 end-to-end apply rehearsal (@electric-sql/pglite not installed)'); process.exit(0); }
const require = createRequire(import.meta.url);
const A = require(`${REPO}/lib/migrations/apply_one.js`);
const F606 = '606_bank_rec_opening_item_links.sql';
const F607 = '607_recognition_attach_existing_postings.sql';
let pass = 0, fail = 0;
const check = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS ', name); } else { fail++; console.log('FAIL ', name, extra); } };
const lf = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm606-e2e-'));
fs.mkdirSync(path.join(dir, 'checks'));
for (const f of [F606, F607]) {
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
    recognize_amount_cents bigint NOT NULL, balance_account_id uuid REFERENCES chart_of_accounts(id), fund_id uuid, approved_by text, approved_at timestamptz);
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

// ---- 606 ----------------------------------------------------------------------
const W1000 = await acct(WV, '1000', 'asset'); const W3050 = await acct(WV, '3050', 'equity'); const W1010 = await acct(WV, '1010', 'asset');
const opening = { as_of_date: '2026-07-31', opening_exceptions: [{ code: 'rec_book_vs_gl', amount_cents: 2500, status: 'unresolved' }],
  outstanding_checks: [{ check_number: 'OPENING-DIFF-25', issue_date: '2026-07-31', amount_cents: 2500 }, { check_number: '3162', issue_date: '2026-04-10', amount_cents: 500 }, { check_number: '3162', issue_date: '2026-05-11', amount_cents: 500 }],
  deposits_in_transit: [{ date: '2026-07-30', amount_cents: 5600 }] };
const BA = (await q1(`INSERT INTO bank_accounts (community_id, gl_account_number, opening_position) VALUES ($1, '1000', $2::jsonb) RETURNING id`, [WV, JSON.stringify(opening)])).id;
await applyOne(F606);
const adj = await je(WV, '2026-08-01', [{ a: W1000, d: 2500 }, { a: W1000, d: 500 }, { a: W1000, d: 500 }, { a: W3050, c: 3500 }]);
const link = (o) => `INSERT INTO bank_rec_opening_item_links (community_id, bank_account_id, opening_item_key, opening_amount_cents, opening_item_date, journal_entry_id, journal_entry_line_id, line_cash_cents, resolves_opening_exception, investigation_id, actor_name, reason, evidence)
  VALUES ('${o.c || WV}', '${BA}', '${o.key}', ${o.amt}, '${o.date}', '${o.je || adj.id}', '${o.line}', ${o.claimed == null ? 0 : o.claimed}, ${o.exc ? `'${o.exc}'` : 'NULL'}, ${o.inv ? `'${o.inv}'` : 'NULL'}, 'Kat (e2e)', 'closed by the authorized adjustment', 'the adjustment entry and its authorization')`;
check('606: a line that is not opposite and equal is refused', /not opposite and equal/.test(await tryErr(link({ key: 'opening:3162:-500:2026-04-10', amt: -500, date: '2026-04-10', line: adj.lines[0] })) || ''));
check('606: the equity side of the entry (not the cash account) is refused', /cash account/.test(await tryErr(link({ key: 'opening:25:-2500:2026-07-31', amt: -2500, date: '2026-07-31', line: adj.lines[3] })) || ''));
check('606: an item the opening position does not have is refused', /has no item/.test(await tryErr(link({ key: 'opening:3162:-500:2026-06-10', amt: -500, date: '2026-06-10', line: adj.lines[1] })) || ''));
check('606: a key that does not name the row\'s amount and date is refused', /does not name/.test(await tryErr(link({ key: 'opening:3162:-500:2026-05-11', amt: -500, date: '2026-04-10', line: adj.lines[1] })) || ''));
check('606: an opening exception of another amount is refused', /no exception/.test(await tryErr(link({ key: 'opening:3162:-500:2026-04-10', amt: -500, date: '2026-04-10', line: adj.lines[1], exc: 'rec_book_vs_gl' })) || ''));
const inv = (await q1(`INSERT INTO bank_rec_item_investigations (community_id, bank_account_id, item_key, conclusion) VALUES ($1, $2, 'opening:3162:-500:2026-04-10', 'entry_to_correct') RETURNING id`, [WV, BA])).id;
check('606: an investigation of another item is refused', /investigation/.test(await tryErr(link({ key: 'opening:3162:-500:2026-05-11', amt: -500, date: '2026-05-11', line: adj.lines[2], inv })) || ''));
check('606: the three links are recorded (the amount read from the line, not the caller)', !(await tryErr(link({ key: 'opening:25:-2500:2026-07-31', amt: -2500, date: '2026-07-31', line: adj.lines[0], exc: 'rec_book_vs_gl', claimed: 999 })))
  && !(await tryErr(link({ key: 'opening:3162:-500:2026-04-10', amt: -500, date: '2026-04-10', line: adj.lines[1], inv }))) && !(await tryErr(link({ key: 'opening:3162:-500:2026-05-11', amt: -500, date: '2026-05-11', line: adj.lines[2] })))
  && Number((await q1(`SELECT line_cash_cents FROM bank_rec_opening_item_links WHERE opening_item_key = 'opening:25:-2500:2026-07-31'`)).line_cash_cents) === 2500);
check('606: one link per opening item', /duplicate key|unique/.test(await tryErr(link({ key: 'opening:25:-2500:2026-07-31', amt: -2500, date: '2026-07-31', line: adj.lines[0] })) || ''));
const draft = await je(WV, '2026-08-02', [{ a: W3050, d: 5600 }, { a: W1000, c: 5600 }]);
await db.query(`UPDATE journal_entries SET status = 'draft' WHERE id = $1`, [draft.id]);
check('606: a draft entry\'s line is refused', /posted entry/.test(await tryErr(link({ key: 'opening::5600:2026-07-30', amt: 5600, date: '2026-07-30', je: draft.id, line: draft.lines[1] })) || ''));
await db.query(`UPDATE journal_entries SET status = 'posted' WHERE id = $1`, [draft.id]);
check('606: a deposit in transit closes against an opposite and equal cash credit', !(await tryErr(link({ key: 'opening::5600:2026-07-30', amt: 5600, date: '2026-07-30', je: draft.id, line: draft.lines[1] }))));
check('606: the links are append-only', /append-only/.test(await tryErr(`DELETE FROM bank_rec_opening_item_links`) || '') && /append-only/.test(await tryErr(`UPDATE bank_rec_opening_item_links SET reason = 'changed afterwards'`) || ''));

// ---- 607 ----------------------------------------------------------------------
const C1410 = await acct(CG, '1410', 'asset'); const C6100 = await acct(CG, '6100', 'expense'); const C1000 = await acct(CG, '1000', 'asset');
await applyOne(F607);
const months = ['2026-08-01', '2026-09-01', '2026-10-01', '2026-11-01', '2026-12-01', '2027-01-01', '2027-02-01'];
const sched = async (status = 'draft') => {
  const id = (await q1(`INSERT INTO recognition_schedules (community_id, schedule_type, description, status, recognize_amount_cents, balance_account_id, fund_id) VALUES ($1, 'prepaid_expense', 'Gate service (e2e)', $2, 393840, $3, $4) RETURNING id`, [CG, status, C1410, FUND])).id;
  for (const [i, m] of months.entries()) await db.query(`INSERT INTO recognition_schedule_periods VALUES ($1, $2, $3)`, [id, m, i === 6 ? 56262 : 56263]);
  return id;
};
const manual = [];
for (const d of ['2026-08-31', '2026-09-30', '2026-10-31', '2026-11-30']) manual.push(await je(CG, d, [{ a: C6100, d: 56263 }, { a: C1410, c: 56263 }]));
const S = await sched();
const ev = JSON.stringify({ basis: 'manual monthly amortization entries posted before the schedule existed' });
const att = (s, list) => `SELECT recognition_attach_existing_postings('${s}', '${JSON.stringify(list)}'::jsonb, 'ai-team:kat', 'Aug-Nov already amortized by manual entries', '${ev}'::jsonb) AS r`;
const jeCount = async () => Number((await q1(`SELECT count(*)::int AS n FROM journal_entries`)).n);
check('607: the reason and evidence are required', /evidence/.test(await tryErr(`SELECT recognition_attach_existing_postings('${S}', '[{"period_month":"2026-08-01","journal_entry_id":"${manual[0].id}"}]'::jsonb, 'kat', 'Aug-Nov already amortized', '{}'::jsonb)`) || ''));
check('607: an entry dated in another month is refused', /not in 2026-09/.test(await tryErr(att(S, [{ period_month: '2026-09-01', journal_entry_id: manual[0].id }])) || ''));
const big = await je(CG, '2026-08-15', [{ a: C6100, d: 60000 }, { a: C1410, c: 60000 }]);
check('607: an entry whose amount is not the month\'s is refused (amounts must be equal)', /must be equal/.test(await tryErr(att(S, [{ period_month: '2026-08-01', journal_entry_id: big.id }])) || ''));
const cash = await je(CG, '2026-08-20', [{ a: C1000, d: 56263 }, { a: C1410, c: 56263 }]);
check('607: an entry whose other side is not an expense account is refused', /not an expense account/.test(await tryErr(att(S, [{ period_month: '2026-08-01', journal_entry_id: cash.id }])) || ''));
const rev = await je(CG, '2026-08-25', [{ a: C6100, d: 56263 }, { a: C1410, c: 56263 }]); await je(CG, '2026-08-26', [{ a: C1410, d: 56263 }, { a: C6100, c: 56263 }], { source_module: 'reversal', reverses: rev.id });
check('607: a reversed entry is refused', /has been reversed/.test(await tryErr(att(S, [{ period_month: '2026-08-01', journal_entry_id: rev.id }])) || ''));
check('607: a refused call changes nothing (the draft stays a draft)', (await q1(`SELECT status FROM recognition_schedules WHERE id = $1`, [S])).status === 'draft' && Number((await q1(`SELECT count(*)::int AS n FROM recognition_postings`)).n) === 0);
const before = await jeCount();
const r = (await q1(att(S, manual.map((m, i) => ({ period_month: months[i], journal_entry_id: m.id }))))).r;
check('607: Aug-Nov attached to their manual entries: nothing posted, the draft approved in the same call', r.posted === false && r.approved_here === true && r.attached.length === 4 && await jeCount() === before
  && (await q1(`SELECT status, approved_by FROM recognition_schedules WHERE id = $1`, [S])).approved_by === 'ai-team:kat', JSON.stringify(r));
check('607: the schedule now backs those months (4 postings, remaining = Dec-Feb)', Number((await q1(`SELECT coalesce(sum(amount_cents), 0)::bigint AS s FROM recognition_postings WHERE schedule_id = $1`, [S])).s) === 4 * 56263 && Number(r.remaining_cents) === 393840 - 4 * 56263);
check('607: each attachment is recorded with its entry, reason and evidence', Number((await q1(`SELECT count(*)::int AS n FROM recognition_events WHERE schedule_id = $1 AND event = 'backfilled' AND detail->>'kind' = 'attached_existing_posting' AND detail ? 'evidence' AND detail->>'reason' LIKE 'Aug-Nov%'`, [S])).n) === 4
  && Number((await q1(`SELECT count(*)::int AS n FROM recognition_postings WHERE schedule_id = $1 AND source_reference LIKE 'attached:JE-2026-%' AND actor = 'ai-team:kat'`, [S])).n) === 4);
check('607: a month already backed is refused', /already recognized/.test(await tryErr(att(S, [{ period_month: '2026-08-01', journal_entry_id: big.id }])) || ''));
const S2 = await sched('active');
check('607: an entry attaches to one schedule only', /already attached/.test(await tryErr(att(S2, [{ period_month: '2026-08-01', journal_entry_id: manual[0].id }])) || ''));
check('607: a recognition posting is still refused outside the functions', /posted only by/.test(await tryErr(`INSERT INTO recognition_postings (schedule_id, period_month, journal_entry_id, amount_cents) VALUES ('${S2}', '2026-12-01', '${manual[1].id}', 56263)`) || ''));
const bigAug = await je(CG, '2026-08-28', [{ a: C6100, d: 56263 }, { a: C1410, c: 56263 }]);
const flagErr = await tryErr(`BEGIN; SELECT set_config('trusted.recognition_post', 'on', true); INSERT INTO recognition_postings (schedule_id, period_month, journal_entry_id, amount_cents, actor) VALUES ('${S2}', '2026-08-01', '${bigAug.id}', 56263, 'x'); COMMIT;`);
await tryErr('ROLLBACK');
check('607: the posting flag alone does not let an existing entry stand in for a recognition entry', /not the recognition entry/.test(flagErr || ''), flagErr);
const recJe = await je(CG, '2026-12-31', [{ a: C6100, d: 56263 }, { a: C1410, c: 56263 }], { source_module: 'recognition', source_reference: `recognition:${S}:2026-12:1` });
check('607: an ordinary recognition posting (its own recognition entry) still passes the replaced guard', !(await tryErr(`BEGIN; SELECT set_config('trusted.recognition_post', 'on', true); INSERT INTO recognition_postings (schedule_id, period_month, journal_entry_id, amount_cents, actor) VALUES ('${S}', '2026-12-01', '${recJe.id}', 56263, 'engine'); COMMIT;`)));
check('607: postings are still permanent', /permanent/.test(await tryErr(`DELETE FROM recognition_postings`) || ''));
check('607: not executable by signed-in users', !(await q1(`SELECT has_function_privilege('authenticated', 'recognition_attach_existing_postings(uuid, jsonb, text, text, jsonb)', 'EXECUTE') AS ok`).catch(() => ({ ok: false }))).ok);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
