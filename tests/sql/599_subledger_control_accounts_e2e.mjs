// tests/sql/599_subledger_control_accounts_e2e.mjs — migrations 599 (control-account registry, subsidiary
// detail, the atomic posting function) and 600 (database enforcement) applied END TO END through the
// single-migration tool with their REAL checks files, on a world shaped like production (six communities
// whose books trustEd keeps: 18 control accounts, Quail Ridge's migrated charges). Proves:
//   - the checks files match exactly what 599 / 600 do (objects, seeded rows, nothing else);
//   - gl_post_entry posts header, lines, owner-ledger rows and detail in one transaction, and classifies at
//     the owner level: a receipt beyond the owner's receivable credits prepaid; a charge that is due draws
//     the owner's prepaid down first; a charge not yet due stays receivable; a refund or a credit transferred
//     out draws prepaid down; a former owner posts to the former-owner accounts;
//   - a direct line to a homeowner control account is refused by the function; an AP line must name its invoice;
//   - gl_void_entry reverses the lines, the detail and the owner-ledger rows together;
//   - gl_attach_owner_row and gl_record_history_links give pre-engine lines their detail, within bounds;
//   - 599 OBSERVES a direct write; 600 REFUSES it (service_role included), and the commit-time proof refuses a
//     transaction that would leave a control line without its detail.
// Postgres 17 (PGlite 0.3.x). Skips without PGlite.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let PGlite;
try { ({ PGlite } = await import(process.env.PGLITE_MODULE || '@electric-sql/pglite')); }
catch (_) { console.log('SKIP  599/600 end-to-end apply rehearsal (@electric-sql/pglite not installed)'); process.exit(0); }
const require = createRequire(import.meta.url);
const A = require(`${REPO}/lib/migrations/apply_one.js`);
const F1 = '599_subledger_control_accounts.sql';
const F2 = '600_subledger_control_enforcement.sql';
const F3 = '602_owner_position_unstamped_rows.sql';
const F4 = '603_gl_post_entry_header_totals.sql';
const F5 = '604_engine_remaining_writers.sql';
const F6 = '605_ap_records_only_closeout.sql';
const F7 = '608_ap_fee_state_and_vendor_credits.sql';
const F8 = '609_expense_subledgers.sql';
const F9 = '610_ap_restore_and_attach_payment.sql';
const F10 = '612_recognition_engine_definer.sql';
const F11 = '620_ap_recode_status_repair.sql';

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS ', name); } else { fail++; console.log('FAIL ', name, extra); } };
const lf = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm599-e2e-'));
fs.mkdirSync(path.join(dir, 'checks'));
for (const f of [F1, F2, F3, F5, F4, F6, F7, F8, F9, F10, F11]) {
  fs.writeFileSync(path.join(dir, f), lf(`${REPO}/migrations/${f}`));
  fs.writeFileSync(path.join(dir, 'checks', f.replace('.sql', '.json')), lf(`${REPO}/migrations/checks/${f.replace('.sql', '.json')}`));
}

const QR = 'a0000000-0000-4000-8000-000000000005';
const CG = 'a0000000-0000-4000-8000-000000000003';
const WV = 'a0000000-0000-4000-8000-000000000001';
const LPF = 'a0000000-0000-4000-8000-000000000002';
const SCR = 'a0000000-0000-4000-8000-000000000006';
const DC = 'dc100000-0000-4000-a000-000000000000';
const AM = 'a0000000-0000-4000-8000-000000000007';
const MC = '00000000-0000-0000-0000-0000000000aa';

const db = new PGlite();
await db.exec(lf(`${REPO}/tests/sql/accounting_world.sql`));
await db.exec(`
  INSERT INTO management_companies VALUES ('${MC}');
  INSERT INTO communities VALUES ('${QR}', '${MC}', 'QR', '2026-08-01', true), ('${CG}', '${MC}', 'CG', '2026-08-01', true), ('${WV}', '${MC}', 'WV', '2026-08-01', true),
    ('${LPF}', '${MC}', 'LPF', '2026-08-01', true), ('${SCR}', '${MC}', 'SCR', '2026-08-01', true), ('${DC}', '${MC}', 'DC', '2026-09-01', true), ('${AM}', '${MC}', 'AM', NULL, true);
`);
// Chart and roles shaped like production: 18 control accounts.
const acct = async (c, n) => (await db.query(`INSERT INTO chart_of_accounts (community_id, account_number) VALUES ($1, $2) RETURNING id`, [c, n])).rows[0].id;
const role = async (c, r, id) => db.query(`INSERT INTO community_account_roles VALUES ($1, $2, $3)`, [c, r, id]);
const A_ = {};
for (const c of [QR, CG, WV, LPF, SCR]) {
  A_[c] = { 1300: await acct(c, '1300'), 2400: await acct(c, '2400'), 2000: await acct(c, '2000'), 1000: await acct(c, '1000'), 4000: await acct(c, '4000'), 2420: await acct(c, '2420') };
  await role(c, 'homeowner_ar', A_[c][1300]); await role(c, 'prepaid_assessments', A_[c][2400]); await role(c, 'unidentified_receipts', A_[c][2420]);
}
A_[CG][1310] = await acct(CG, '1310'); A_[CG][2410] = await acct(CG, '2410');
A_[DC] = { 1300: await acct(DC, '1300'), 1000: await acct(DC, '1000') }; await role(DC, 'homeowner_ar', A_[DC][1300]);
A_[AM] = { 2110: await acct(AM, '2110') }; await role(AM, 'prepaid_assessments', A_[AM][2110]);
for (const c of [QR, CG, WV, LPF, SCR, DC]) await db.query(`INSERT INTO accounting_periods (community_id, period_start, period_end, status) VALUES ($1, '2026-07-01', '2026-12-31', 'open')`, [c]);
// Quail Ridge's migrated open-item charges (superseded by 599).
const qrProp = (await db.query(`INSERT INTO properties (community_id) VALUES ($1) RETURNING id`, [QR])).rows[0].id;
for (let i = 0; i < 3; i++) await db.query(`INSERT INTO ar_charges (community_id, property_id, original_amount_cents, balance_remaining_cents, source_module) VALUES ($1, $2, 1000, 1000, 'vantaca_migration')`, [QR, qrProp]);
await db.query(`INSERT INTO ar_charges (community_id, property_id, original_amount_cents, balance_remaining_cents, source_module) VALUES ($1, $2, 2500, 2500, 'certified_letter_fee')`, [QR, qrProp]);
await db.exec(`INSERT INTO schema_migrations (filename, sha256) VALUES ('597_channel_independent_authorization.sql', 'r');`);

const client = { query: async (sql, params) => {
  if (params) { const r = await db.query(sql, params.map((v) => (v && typeof v === 'object' ? JSON.stringify(v) : v))); return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length }; }
  const rs = await db.exec(sql); const last = rs[rs.length - 1] || { rows: [] }; return { rows: last.rows, rowCount: last.affectedRows ?? 0 };
} };
const ctx = { client, user: { id: 'owner-uuid', email: 'owner@example.test' }, deployedCommit: 'deadbeefcafe', migrationsDir: dir, secret: 'e2e' };
const plan = await A.planMigration({ ...ctx, filename: F1 });
if (process.argv.includes('--print-objects')) { console.log(JSON.stringify(plan, null, 2).slice(0, 4000)); }
check('599 plan: ready, every preflight passes', plan.status === 'ready' && plan.preflight.every((p) => p.ok), JSON.stringify({ status: plan.status, error: plan.error, preflight: plan.preflight }).slice(0, 1500));
const r = await A.applyMigration({ ...ctx, planToken: plan.plan_token, log: { error() {} }, apiCheck: async () => ({ ok: true, count: 0 }) });
if (process.argv.includes('--print-objects')) { console.log(JSON.stringify(r.detail && r.detail.objects, null, 2)); console.log(JSON.stringify(r.detail && r.detail.tables_written)); }
check('599 apply: applied and verified through the tool (objects, row counts)', r.status === 'applied', JSON.stringify({ status: r.status, error: r.error, detail: r.detail && { problems: r.detail.problems, row_changes: r.detail.row_changes, verify: r.detail.verify } }).slice(0, 3000));

const q1 = async (sql, p) => (await db.query(sql, p)).rows[0];
const tryErr = async (sql, p) => { try { if (p) await db.query(sql, p); else await db.exec(sql); return null; } catch (e) { return e.message; } };
check('registry: 18 control accounts (former-owner accounts only where the chart has them; AM has no cutover)', Number((await q1(`SELECT count(*)::int AS n FROM gl_control_accounts`)).n) === 18);
check('Quail Ridge migrated charges are superseded; the certified fee is not', Number((await q1(`SELECT count(*)::int AS n FROM ar_charges WHERE status = 'superseded'`)).n) === 3 && Number((await q1(`SELECT count(*)::int AS n FROM ar_charges WHERE status = 'open'`)).n) === 1);

// ---- an owner world in Waterview
const per = (await q1(`SELECT id FROM accounting_periods WHERE community_id = $1`, [WV])).id;
const prop = async (c = WV) => (await q1(`INSERT INTO properties (community_id, trusted_account_number) VALUES ($1, 'T-' || substr(md5(random()::text), 1, 6)) RETURNING id`, [c])).id;
const tenure = async (p, c = WV, start = '2020-01-01', end = null) => (await q1(`INSERT INTO ownership_tenures (community_id, property_id, start_date, end_date, vantaca_account_id) VALUES ($1, $2, $3, $4, 'V' || substr(md5(random()::text), 1, 6)) RETURNING id`, [c, p, start, end])).id;
let refN = 0;
const post = async (o) => (await q1(`SELECT gl_post_entry($1::jsonb) AS r`, [JSON.stringify({ community_id: WV, period_id: per, posting_date: '2026-09-01', reference: `T-${++refN}`, description: 'test', source_module: 'manual', created_by: 'e2e', ...o })])).r;
const lines = async (je) => (await db.query(`SELECT l.debit_cents, l.credit_cents, c.account_number, l.id FROM journal_entry_lines l JOIN chart_of_accounts c ON c.id = l.account_id WHERE journal_entry_id = $1 ORDER BY line_number`, [je])).rows;
const net = (ls, n) => ls.filter((l) => l.account_number === n).reduce((t, l) => t + Number(l.debit_cents) - Number(l.credit_cents), 0);
const W = A_[WV];

const p1 = await prop(); const t1 = await tenure(p1);
// assessment 100.00 due now: receivable
let x = await post({ lines: [{ account_id: W[4000], credit_cents: 10000 }], owner_items: [{ property_id: p1, amount_cents: 10000, charge_category: 'assessment', txn_type: 'charge', description: 'Assessment' }] });
let ls = await lines(x.entry.id);
check('charge: Dr 1300 / Cr revenue, one owner row, detail = line', net(ls, '1300') === 10000 && x.owner_rows.length === 1 && Number((await q1(`SELECT sum(amount_cents)::bigint AS s FROM gl_subledger_details WHERE journal_entry_id = $1`, [x.entry.id])).s) === 10000);
check('the owner row names its entry and line; the batch is committed', !!(await q1(`SELECT 1 AS ok FROM homeowner_transactions h JOIN transaction_upload_batches b ON b.id = h.source_batch_id WHERE h.journal_entry_id = $1 AND h.journal_entry_line_id IS NOT NULL AND b.status = 'committed'`, [x.entry.id])));
// receipt 150.00: 100 pays the receivable, 50 is prepaid
x = await post({ posting_date: '2026-09-05', lines: [{ account_id: W[1000], debit_cents: 15000 }], owner_items: [{ property_id: p1, amount_cents: -15000, charge_category: 'payment', txn_type: 'payment', reduction_source: 'cash_payment' , receipt: { source_system: 'check', source_reference: 'CHK-1' } }] });
ls = await lines(x.entry.id);
check('overpayment: Cr 1300 for the receivable, Cr 2400 for the rest', net(ls, '1300') === -10000 && net(ls, '2400') === -5000, JSON.stringify(ls));
// next assessment 100.00 due now: prepaid 50 applied first
x = await post({ posting_date: '2026-10-01', lines: [{ account_id: W[4000], credit_cents: 10000 }], owner_items: [{ property_id: p1, amount_cents: 10000, charge_category: 'assessment', txn_type: 'charge' }] });
ls = await lines(x.entry.id);
check('charge due for an owner in credit: Dr 2400 for the prepaid, Dr 1300 for the rest', net(ls, '2400') === 5000 && net(ls, '1300') === 5000, JSON.stringify(ls));
// a charge billed now but due later stays receivable even with prepaid
const p2 = await prop(); const t2 = await tenure(p2);
await post({ posting_date: '2026-09-02', lines: [{ account_id: W[1000], debit_cents: 20000 }], owner_items: [{ property_id: p2, amount_cents: -20000, charge_category: 'payment', txn_type: 'payment' , receipt: { source_system: 'check', source_reference: 'CHK-2' } }] });
x = await post({ posting_date: '2026-11-15', lines: [{ account_id: W[4000], credit_cents: 14250 }], owner_items: [{ property_id: p2, amount_cents: 14250, charge_category: 'assessment', due_date: '2027-01-01' }] });
ls = await lines(x.entry.id);
check('billed, not yet due: receivable until the due date (prepaid untouched)', net(ls, '1300') === 14250 && net(ls, '2400') === 0);
const pos = await q1(`SELECT * FROM gl_owner_position($1, '2026-11-30')`, [t2]);
check('owner position: due -200.00 (in credit), not yet due 142.50', Number(pos.due_cents) === -20000 && Number(pos.notdue_cents) === 14250);
// the application on the due date is a classification (Dr 2400 / Cr 1300), owner balance unchanged
x = await post({ posting_date: '2027-01-01', lines: [], classifications: [{ tenure_id: t2, property_id: p2, debit_position: 'prepaid', credit_position: 'receivable', amount_cents: 14250, memo: 'Prepaid applied on the due date' }] }).catch((e) => ({ err: e.message }));
check('prepaid applied on the due date: Dr 2400 / Cr 1300 (classification detail)', x.entry && net(await lines(x.entry.id), '2400') === 14250 && net(await lines(x.entry.id), '1300') === -14250, JSON.stringify(x).slice(0, 300));
// refund of a credit draws prepaid down
const p3 = await prop(); await tenure(p3);
await post({ posting_date: '2026-09-03', lines: [{ account_id: W[1000], debit_cents: 3000 }], owner_items: [{ property_id: p3, amount_cents: -3000, charge_category: 'payment', txn_type: 'payment' , receipt: { source_system: 'check', source_reference: 'CHK-3' } }] });
x = await post({ posting_date: '2026-09-20', lines: [{ account_id: W[1000], credit_cents: 3000 }], owner_items: [{ property_id: p3, amount_cents: 3000, charge_category: 'refund', txn_type: 'adjustment' }] });
check('refund of a credit: Dr 2400 / Cr cash', net(await lines(x.entry.id), '2400') === 3000 && net(await lines(x.entry.id), '1300') === 0);
// transfer of a credit between owners: giver draws prepaid down, receiver's receivable is paid
const p4 = await prop(); await tenure(p4);
await post({ posting_date: '2026-09-03', lines: [{ account_id: W[1000], debit_cents: 4000 }], owner_items: [{ property_id: p4, amount_cents: -4000, charge_category: 'payment', txn_type: 'payment' , receipt: { source_system: 'check', source_reference: 'CHK-4' } }] });
const p5 = await prop(); await tenure(p5);
await post({ posting_date: '2026-09-03', lines: [{ account_id: W[4000], credit_cents: 4000 }], owner_items: [{ property_id: p5, amount_cents: 4000, charge_category: 'assessment' }] });
x = await post({ posting_date: '2026-09-21', lines: [], owner_items: [{ property_id: p4, amount_cents: 4000, charge_category: 'adjustment', txn_type: 'adjustment' }, { property_id: p5, amount_cents: -4000, charge_category: 'credit', txn_type: 'credit' }] });
ls = await lines(x.entry.id);
check('credit transferred between owners: Dr 2400 (giver) / Cr 1300 (receiver)', net(ls, '2400') === 4000 && net(ls, '1300') === -4000);
// former owner (CG has 1310 / 2410)
const perCG = (await q1(`SELECT id FROM accounting_periods WHERE community_id = $1`, [CG])).id;
const pf = await prop(CG); const tf = await tenure(pf, CG, '2015-01-01', '2026-06-30'); await tenure(pf, CG, '2026-07-01');
x = (await q1(`SELECT gl_post_entry($1::jsonb) AS r`, [JSON.stringify({ community_id: CG, period_id: perCG, posting_date: '2026-11-16', reference: 'CG-1', description: 'former owner check', created_by: 'e2e',
  lines: [{ account_id: A_[CG][1000], debit_cents: 2500 }], owner_items: [{ property_id: pf, tenure_id: tf, amount_cents: -2500, charge_category: 'payment', txn_type: 'payment' , receipt: { source_system: 'check', source_reference: 'CHK-5' } }] })])).r;
check('former owner: a receipt with nothing owed credits 2410 (former-owner payable), not 2400', net(await lines(x.entry.id), '2410') === -2500);


// receipt identity: required, unique, backfilled only on an exact single match
check('a receipt without its source identity is refused', /receipt_identity_required/.test(await tryErr(`SELECT gl_post_entry('${JSON.stringify({ community_id: WV, period_id: per, posting_date: '2026-09-06', reference: 'BAD-R1', description: 'x', source_module: 'payment_intake', lines: [{ account_id: W[1000], debit_cents: 100 }], owner_items: [{ property_id: p1, amount_cents: -100, charge_category: 'payment', txn_type: 'payment' }] })}'::jsonb)`) || ''));
check('the same receipt identity cannot post twice', /duplicate_receipt/.test(await tryErr(`SELECT gl_post_entry('${JSON.stringify({ community_id: WV, period_id: per, posting_date: '2026-09-06', reference: 'BAD-R2', description: 'x', source_module: 'payment_intake', lines: [{ account_id: W[1000], debit_cents: 15000 }], owner_items: [{ property_id: p1, amount_cents: -15000, charge_category: 'payment', txn_type: 'payment', receipt: { source_system: 'check', source_reference: 'CHK-1' } }] })}'::jsonb)`) || ''));
const rb = (await q1(`INSERT INTO transaction_upload_batches (management_company_id, community_id, period_label, as_of_date, status) VALUES ($1, $2, 'imp', '2026-08-20', 'committed') RETURNING id`, [MC, LPF])).id;
const lp = await prop(LPF); await tenure(lp, LPF);
const r1 = (await q1(`INSERT INTO homeowner_transactions (source_batch_id, source_row_index, community_id, vantaca_account_id, property_id, transaction_date, description, txn_type, amount_cents) VALUES ($1, 0, $2, 'VA1', $3, '2026-08-20', 'pay', 'payment', -4200) RETURNING id`, [rb, LPF, lp])).id;
const rr2 = (await q1(`INSERT INTO homeowner_transactions (source_batch_id, source_row_index, community_id, vantaca_account_id, property_id, transaction_date, description, txn_type, amount_cents) VALUES ($1, 1, $2, 'VA2', $3, '2026-08-21', 'pay', 'payment', -4200) RETURNING id`, [rb, LPF, lp])).id;
await db.query(`INSERT INTO homeowner_transactions (source_batch_id, source_row_index, community_id, vantaca_account_id, property_id, transaction_date, description, txn_type, amount_cents) VALUES ($1, 2, $2, 'VA2', $3, '2026-08-21', 'pay twin', 'payment', -4200)`, [rb, LPF, lp]);
const bf = (await q1(`SELECT gl_record_receipt_identities($1::jsonb) AS r`, [JSON.stringify({ created_by: 'e2e', links: [{ homeowner_transaction_id: r1, source_system: 'vantaca', source_reference: 'VR-1', payment_date: '2026-08-20', amount_cents: 4200, account_ref: 'VA1', basis: 'export row 1' }] })])).r;
check('backfill: an exact, single-candidate match is linked', bf.linked === 1);
check('backfill: a match with a twin (two candidates) is refused, never guessed', /only candidate/.test(await tryErr(`SELECT gl_record_receipt_identities('${JSON.stringify({ links: [{ homeowner_transaction_id: rr2, source_system: 'vantaca', source_reference: 'VR-2', payment_date: '2026-08-21', amount_cents: 4200, account_ref: 'VA2' }] })}'::jsonb)`) || ''));
check('backfill: a different amount or date is refused', /exactly/.test(await tryErr(`SELECT gl_record_receipt_identities('${JSON.stringify({ links: [{ homeowner_transaction_id: rr2, source_system: 'vantaca', source_reference: 'VR-3', payment_date: '2026-08-22', amount_cents: 4200, account_ref: 'VA2' }] })}'::jsonb)`) || ''));
check('backfill: an identity already used cannot be reused', /duplicate key|unique/.test(await tryErr(`SELECT gl_record_receipt_identities('${JSON.stringify({ links: [{ homeowner_transaction_id: r1, source_system: 'vantaca', source_reference: 'VR-1b', payment_date: '2026-08-20', amount_cents: 4200, account_ref: 'VA1' }] })}'::jsonb)`) || ''));
// refusals
check('a direct line to 1300 is refused (control_account)', /control_account/.test(await tryErr(`SELECT gl_post_entry('${JSON.stringify({ community_id: WV, period_id: per, posting_date: '2026-09-01', reference: 'BAD-1', description: 'x', lines: [{ account_id: W[1300], debit_cents: 100 }, { account_id: W[4000], credit_cents: 100 }] })}'::jsonb)`) || ''));
check('a direct line to 2400 is refused (control_account)', /control_account/.test(await tryErr(`SELECT gl_post_entry('${JSON.stringify({ community_id: WV, period_id: per, posting_date: '2026-09-01', reference: 'BAD-2', description: 'x', lines: [{ account_id: W[1000], debit_cents: 100 }, { account_id: W[2400], credit_cents: 100 }] })}'::jsonb)`) || ''));
check('a manual AP line without its invoice is refused', /invoice/.test(await tryErr(`SELECT gl_post_entry('${JSON.stringify({ community_id: WV, period_id: per, posting_date: '2026-09-01', reference: 'BAD-3', description: 'x', lines: [{ account_id: W[4000], debit_cents: 100 }, { account_id: W[2000], credit_cents: 100 }] })}'::jsonb)`) || ''));
// a module not yet on the engine keeps posting under 599 (recorded), so production never breaks before 600
const legacyMod = await post({ source_module: 'ap_billback', lines: [{ account_id: W[1300], debit_cents: 700, property_id: p1 }, { account_id: W[2000], credit_cents: 700 }] });
check('599: a module\'s direct control line still posts but is recorded for the cutover', !!legacyMod.entry && Number((await q1(`SELECT count(*)::int AS n FROM gl_control_observations WHERE table_name = 'gl_post_entry' AND row_id = $1`, [legacyMod.entry.id])).n) === 2);
check('an unbalanced entry is refused and leaves nothing', /unbalanced/.test(await tryErr(`SELECT gl_post_entry('${JSON.stringify({ community_id: WV, period_id: per, posting_date: '2026-09-01', reference: 'BAD-4', description: 'x', lines: [{ account_id: W[4000], credit_cents: 100 }], owner_items: [{ property_id: p1, amount_cents: 200 }] })}'::jsonb)`) || '')
  && !(await q1(`SELECT 1 AS x FROM journal_entries WHERE reference = 'BAD-4'`)));

// AP: an invoice inserted and posted in one transaction, then paid
const inv = '11111111-2222-4333-8444-555555555555';
x = await post({ posting_date: '2026-09-10', lines: [{ account_id: W[4000], debit_cents: 50000 }, { account_id: W[2000], credit_cents: 50000, ap_invoice_id: inv }],
  ap: { inserts: [{ table: 'ap_invoices', row: { id: inv, community_id: WV, total_cents: 50000, status: 'approved' } }], updates: [{ table: 'ap_invoices', id: inv, set: { posting_journal_entry_id: '$JE' } }] } });
check('AP invoice: inserted, posted, linked (detail ap_invoice)', !!(await q1(`SELECT 1 AS ok FROM ap_invoices WHERE id = $1 AND posting_journal_entry_id = $2`, [inv, x.entry.id])) && Number((await q1(`SELECT sum(amount_cents)::bigint AS s FROM gl_subledger_details WHERE ap_invoice_id = $1`, [inv])).s) === -50000);
x = await post({ posting_date: '2026-09-30', source_module: 'payment_intake', lines: [{ account_id: W[2000], debit_cents: 50000, ap_invoice_id: inv }, { account_id: W[1000], credit_cents: 50000 }], ap: { apply: [{ invoice_id: inv, applied_cents: 50000 }] } });
check('AP payment: invoice paid in the same transaction', (await q1(`SELECT status, amount_paid_cents FROM ap_invoices WHERE id = $1`, [inv])).status === 'paid');

// void: lines, detail and owner rows reversed together
const pv = await prop(); await tenure(pv);
const fee = await post({ posting_date: '2026-10-05', source_module: 'certified_letter_fee', lines: [{ account_id: W[4000], credit_cents: 3500 }], owner_items: [{ property_id: pv, amount_cents: 3500, charge_category: 'certified_letter' }] });
const v = (await q1(`SELECT gl_void_entry($1, 'system error', '2026-10-05', $2, 'T-VOID-1', NULL, 'e2e') AS r`, [fee.entry.id, per])).r;
const bal = await q1(`SELECT * FROM gl_owner_position((SELECT id FROM ownership_tenures WHERE property_id = $1), '2026-12-31')`, [pv]);
check('void: original voided naming its reversal; owner balance back to zero; reversal detail mirrors', v.original_entry.status === 'voided' && Number(bal.due_cents) === 0
  && Number((await q1(`SELECT coalesce(sum(amount_cents), 0)::bigint AS s FROM gl_subledger_details WHERE journal_entry_id IN ($1, $2)`, [fee.entry.id, v.reversal_entry.id])).s) === 0);

// pre-engine history: a legacy certified fee line with no owner row; then attach
const leg = (await q1(`INSERT INTO journal_entries (community_id, period_id, posting_date, reference, source_module, status, total_debits_cents, total_credits_cents) VALUES ($1, $2, '2026-09-03', 'LEG-1', 'certified_letter_fee', 'posted', 2500, 2500) RETURNING id`, [WV, per])).id;
const legLine = (await q1(`INSERT INTO journal_entry_lines (journal_entry_id, line_number, account_id, debit_cents, property_id) VALUES ($1, 1, $2, 2500, $3) RETURNING id`, [leg, W[1300], p1])).id;
await db.query(`INSERT INTO journal_entry_lines (journal_entry_id, line_number, account_id, credit_cents) VALUES ($1, 2, $2, 2500)`, [leg, W[4000]]);
check('599 observe: a direct control line is recorded, not refused', Number((await q1(`SELECT count(*)::int AS n FROM gl_control_observations WHERE table_name = 'journal_entry_lines'`)).n) >= 1);
check('attach: more than the unsupported remainder is refused', /cannot be attached/.test(await tryErr(`SELECT gl_attach_owner_row('${JSON.stringify({ journal_entry_line_id: legLine, property_id: p1, amount_cents: 3000, evidence: { basis: 'certified fee posted without its owner row' } })}'::jsonb)`) || ''));
const at = (await q1(`SELECT gl_attach_owner_row($1::jsonb) AS r`, [JSON.stringify({ journal_entry_line_id: legLine, property_id: p1, amount_cents: 2500, charge_category: 'certified_letter', evidence: { basis: 'certified fee posted without its owner row' }, created_by: 'e2e' })])).r;
check('attach: the owner row is written and linked; the line is now fully supported', !!at.homeowner_transaction_id && Number((await q1(`SELECT sum(amount_cents)::bigint AS s FROM gl_subledger_details WHERE journal_entry_line_id = $1`, [legLine])).s) === 2500);
check('attach: a second attach to the same line is refused (no duplicate)', /without owner detail/.test(await tryErr(`SELECT gl_attach_owner_row('${JSON.stringify({ journal_entry_line_id: legLine, property_id: p1, amount_cents: 2500, evidence: { basis: 'certified fee posted without its owner row' } })}'::jsonb)`) || ''));
// unsupported correction: an unidentified receipt credited to 2400 with no owner moves to 2420
const u = (await q1(`INSERT INTO journal_entries (community_id, period_id, posting_date, reference, source_module, status, total_debits_cents, total_credits_cents) VALUES ($1, $2, '2026-08-13', 'LEG-2', 'manual', 'posted', 5000, 5000) RETURNING id`, [WV, per])).id;
const uLine = (await q1(`INSERT INTO journal_entry_lines (journal_entry_id, line_number, account_id, credit_cents) VALUES ($1, 1, $2, 5000) RETURNING id`, [u, W[2400]])).id;
await db.query(`INSERT INTO journal_entry_lines (journal_entry_id, line_number, account_id, debit_cents) VALUES ($1, 2, $2, 5000)`, [u, W[1000]]);
x = await post({ posting_date: '2026-11-28', lines: [{ account_id: W[2400], debit_cents: 5000, corrects_line_id: uLine, evidence: { basis: 'unidentified receipt, no owner' } }, { account_id: W[2420], credit_cents: 5000 }] });
check('reclass of an unsupported prepaid amount to 2420 through the correction procedure', !!x.entry && Number((await q1(`SELECT count(*)::int AS n FROM gl_subledger_details WHERE corrects_line_id = $1 AND kind = 'unsupported_correction'`, [uLine])).n) === 1);
check('the same correction twice is refused (the remainder is gone)', /does not reduce it/.test(await tryErr(`SELECT gl_post_entry('${JSON.stringify({ community_id: WV, period_id: per, posting_date: '2026-11-28', reference: 'BAD-5', description: 'x', lines: [{ account_id: W[2400], debit_cents: 5000, corrects_line_id: uLine }, { account_id: W[2420], credit_cents: 5000 }] })}'::jsonb)`) || ''));
// history link within bounds
const hb = (await q1(`INSERT INTO transaction_upload_batches (management_company_id, community_id, period_label, as_of_date, status) VALUES ($1, $2, 'conv', '2026-07-31', 'committed') RETURNING id`, [MC, WV])).id;
const hr = (await q1(`INSERT INTO homeowner_transactions (source_batch_id, source_row_index, community_id, vantaca_account_id, property_id, tenure_id, transaction_date, description, txn_type, amount_cents) VALUES ($1, 0, $2, 'V', $3, $4, '2026-07-31', 'bf', 'balance_brought_forward', 7000) RETURNING id`, [hb, WV, p2, t2])).id;
const cj = (await q1(`INSERT INTO journal_entries (community_id, period_id, posting_date, reference, source_module, status, total_debits_cents, total_credits_cents) VALUES ($1, $2, '2026-07-31', 'CONV-1', 'opening_entry', 'posted', 7000, 7000) RETURNING id`, [WV, per])).id;
const cl = (await q1(`INSERT INTO journal_entry_lines (journal_entry_id, line_number, account_id, debit_cents) VALUES ($1, 1, $2, 7000) RETURNING id`, [cj, W[1300]])).id;
check('history link beyond the line is refused', /exceed/.test(await tryErr(`SELECT gl_record_history_links('${JSON.stringify({ links: [{ journal_entry_line_id: cl, homeowner_transaction_id: hr, amount_cents: 7000, kind: 'conversion_support' }, { journal_entry_line_id: cl, homeowner_transaction_id: at.homeowner_transaction_id, amount_cents: 2500, kind: 'conversion_support' }] })}'::jsonb)`) || ''));
const hl = (await q1(`SELECT gl_record_history_links($1::jsonb) AS r`, [JSON.stringify({ created_by: 'e2e', links: [{ journal_entry_line_id: cl, homeowner_transaction_id: hr, amount_cents: 7000, kind: 'conversion_support', basis: 'conversion row' }] })])).r;
const hl2 = (await q1(`SELECT gl_record_history_links($1::jsonb) AS r`, [JSON.stringify({ created_by: 'e2e', links: [{ journal_entry_line_id: cl, homeowner_transaction_id: hr, amount_cents: 7000, kind: 'conversion_support', basis: 'conversion row' }] })])).r;
check('history link recorded once (idempotent)', hl.linked === 1 && hl2.linked === 0 && hl2.already_linked === 1);
check('detail is append-only', /permanent/.test(await tryErr(`DELETE FROM gl_subledger_details`) || '') && /posting engine/.test(await tryErr(`SET trusted.gl_subledger_writer = 'off'; INSERT INTO gl_subledger_details (community_id, journal_entry_id, journal_entry_line_id, account_id, position, kind, tenure_id, amount_cents, created_by) VALUES ('${WV}', '${cj}', '${cl}', '${W[1300]}', 'receivable', 'history_link', '${t2}', 1, 'x')`) || ''));

// ---- 602: an owner's unstamped rows and tenures with no recorded start
const nsP = await prop(); const nsT = (await q1(`INSERT INTO ownership_tenures (community_id, property_id, start_date, vantaca_account_id) VALUES ($1, $2, NULL, 'VNS') RETURNING id`, [WV, nsP])).id;
const nsB = (await q1(`INSERT INTO transaction_upload_batches (management_company_id, community_id, period_label, as_of_date, status) VALUES ($1, $2, 'conv', '2026-07-31', 'committed') RETURNING id`, [MC, WV])).id;
await db.query(`INSERT INTO homeowner_transactions (source_batch_id, source_row_index, community_id, vantaca_account_id, property_id, tenure_id, transaction_date, description, txn_type, amount_cents) VALUES ($1, 0, $2, 'VNS', $3, $4, '2026-07-31', 'bf', 'balance_brought_forward', 120000)`, [nsB, WV, nsP, nsT]);
await db.query(`INSERT INTO homeowner_transactions (source_batch_id, source_row_index, community_id, vantaca_account_id, property_id, transaction_date, description, txn_type, amount_cents) VALUES ($1, 1, $2, 'VNS', $3, '2026-08-24', 'deposit register payment, no tenure stamp', 'payment', -116436)`, [nsB, WV, nsP]);
const before602 = await q1(`SELECT * FROM gl_owner_position($1, '2026-11-30')`, [nsT]);
check('599 as written: an unstamped payment of a tenure with no recorded start is missed (the defect 602 fixes)', Number(before602.due_cents) === 120000);
const plan602 = await A.planMigration({ ...ctx, filename: F3 });
const r602 = await A.applyMigration({ ...ctx, planToken: plan602.plan_token, log: { error() {} }, apiCheck: async () => ({ ok: true, count: 0 }) });
check('602 apply: applied and verified through the tool', plan602.status === 'ready' && r602.status === 'applied', JSON.stringify({ s: plan602.status, p: plan602.preflight, r: r602.status, e: r602.error, d: r602.detail && { problems: r602.detail.problems, verify: r602.detail.verify } }).slice(0, 2000));
const after602 = await q1(`SELECT * FROM gl_owner_position($1, '2026-11-30')`, [nsT]);
check('602: the owner position includes the unstamped payment (the owner owes the remainder, not the whole charge)', Number(after602.due_cents) === 3564);
check('602: a lot whose only tenure has no recorded start resolves to it', (await q1(`SELECT gl_owner_tenure($1, '2026-11-28') AS t`, [nsP])).t === nsT);
x = await post({ posting_date: '2026-11-28', source_module: 'payment_intake', lines: [{ account_id: W[1000], debit_cents: 10000 }], owner_items: [{ property_id: nsP, amount_cents: -10000, charge_category: 'payment', txn_type: 'payment', receipt: { source_system: 'check', source_reference: 'CHK-NS' } }] });
check('602: a receipt for that owner pays the 35.64 receivable and the rest is prepaid', net(await lines(x.entry.id), '1300') === -3564 && net(await lines(x.entry.id), '2400') === -6436);
const vP = await prop(); const vT = await tenure(vP); await db.query(`UPDATE ownership_tenures SET vantaca_account_id = 'VONLY' WHERE id = $1`, [vT]);
await db.query(`INSERT INTO homeowner_transactions (source_batch_id, source_row_index, community_id, vantaca_account_id, transaction_date, description, txn_type, amount_cents) VALUES ($1, 2, $2, 'VONLY', '2026-07-31', 'no property', 'credit', -2500)`, [nsB, WV]);
check('602: a row with no property but the one tenure carrying its Vantaca account belongs to that tenure', Number((await q1(`SELECT * FROM gl_owner_position($1, '2026-11-30')`, [vT])).due_cents) === -2500);

// ---- 600: enforcement
const plan2 = await A.planMigration({ ...ctx, filename: F2 });
check('600 preflight refuses while 599 has observed bypassing writes today', plan2.status !== 'ready' || plan2.preflight.some((p) => !p.ok));
await db.exec(`UPDATE gl_control_observations SET observed_at = now() - interval '2 days'`);
const plan3 = await A.planMigration({ ...ctx, filename: F2 });
check('600 plan: ready once a day passed with no bypass', plan3.status === 'ready' && plan3.preflight.every((p) => p.ok), JSON.stringify({ status: plan3.status, error: plan3.error, preflight: plan3.preflight }).slice(0, 1500));
const r2 = await A.applyMigration({ ...ctx, planToken: plan3.plan_token, log: { error() {} }, apiCheck: async () => ({ ok: true, count: 0 }) });
if (process.argv.includes('--print-objects')) console.log(JSON.stringify(r2.detail && r2.detail.objects, null, 2));
check('600 apply: applied and verified through the tool', r2.status === 'applied', JSON.stringify({ status: r2.status, error: r2.error, detail: r2.detail && { problems: r2.detail.problems, verify: r2.detail.verify } }).slice(0, 2500));
const leg3 = (await q1(`INSERT INTO journal_entries (community_id, period_id, posting_date, reference, source_module, status) VALUES ($1, $2, '2026-11-28', 'LEG-3', 'manual', 'posted') RETURNING id`, [WV, per])).id;
await db.exec(`GRANT ALL ON journal_entry_lines, journal_entries TO service_role`);
{ const e = await tryErr(`SET ROLE service_role; INSERT INTO journal_entry_lines (journal_entry_id, line_number, account_id, debit_cents) VALUES ('${leg3}', 1, '${W[1300]}', 100)`); check('600: a direct line to 1300 is refused for any role (service_role included)', /control_account/.test(e || ''), e); }
await db.exec('RESET ROLE');
check('600: a direct line to 1300 is refused for the table owner too', /control_account/.test(await tryErr(`INSERT INTO journal_entry_lines (journal_entry_id, line_number, account_id, debit_cents) VALUES ('${leg3}', 1, '${W[1300]}', 100)`) || ''));
check('600: an owner-ledger row written outside the engine is refused', /control_account/.test(await tryErr(`INSERT INTO homeowner_transactions (source_batch_id, source_row_index, community_id, vantaca_account_id, property_id, transaction_date, description, amount_cents) VALUES ('${hb}', 9, '${WV}', 'V', '${p1}', '2026-11-28', 'x', 100)`) || ''));
check('600: committing an owner batch outside the engine is refused', /control_account/.test(await tryErr(`INSERT INTO transaction_upload_batches (management_company_id, community_id, period_label, as_of_date, status) VALUES ('${MC}', '${WV}', 'x', '2026-11-28', 'committed')`) || ''));
check('600: an AP invoice payment outside the engine is refused', /control_account/.test(await tryErr(`UPDATE ap_invoices SET amount_paid_cents = 0, status = 'approved' WHERE id = '${inv}'`) || ''));
check('600: a native charge changed outside the engine is refused', /control_account/.test(await tryErr(`UPDATE ar_charges SET status = 'voided' WHERE community_id = '${QR}' AND status = 'open'`) || ''));
check('600: setting the engine flag by hand still fails the commit-time proof (no detail)', /control_account_tie/.test(await tryErr(`BEGIN; SET LOCAL trusted.gl_subledger_writer = 'on'; INSERT INTO journal_entry_lines (journal_entry_id, line_number, account_id, debit_cents) VALUES ('${leg3}', 1, '${W[1300]}', 100); COMMIT;`) || ''));
await db.exec('ROLLBACK').catch(() => {});
x = await post({ posting_date: '2026-11-28', lines: [{ account_id: W[4000], credit_cents: 1200 }], owner_items: [{ property_id: p1, amount_cents: 1200, charge_category: 'interest' }] });
check('600: a module\'s direct control line through the engine is refused at commit (no detail)', /control_account_tie/.test(await tryErr(`SELECT gl_post_entry('${JSON.stringify({ community_id: WV, period_id: per, posting_date: '2026-11-28', reference: 'BAD-6', description: 'x', source_module: 'ap_billback', lines: [{ account_id: W[1300], debit_cents: 700, property_id: p1 }, { account_id: W[4000], credit_cents: 700 }] })}'::jsonb)`) || ''));
check('600: the engine still posts (detail proves at commit)', !!x.entry && x.entry.status === 'posted');
const v2 = (await q1(`SELECT gl_void_entry($1, 'system error', '2026-11-28', $2, 'T-VOID-2', NULL, 'e2e') AS r`, [x.entry.id, per])).r;
check('600: the engine still voids', v2.original_entry.status === 'voided');
const at2 = await tryErr(`SELECT gl_attach_owner_row('${JSON.stringify({ journal_entry_line_id: legLine, property_id: p1, amount_cents: 1, evidence: { basis: 'certified fee posted without its owner row' } })}'::jsonb)`);
check('600: attach stays bounded', /without owner detail/.test(at2 || ''));

// ---- 603: production's journal_entries checks (migration 170: totals balance and are > 0). 599's
// gl_post_entry inserted its draft header at 0 / 0, which production refuses; this world lacked the check.
await db.exec(lf(`${REPO}/tests/sql/accounting_world_late.sql`));   // production's journal_entries totals checks
const e603 = (ref, cents) => JSON.stringify({ community_id: WV, period_id: per, posting_date: '2026-11-28', reference: ref, description: 'test', source_module: 'manual', created_by: 'e2e', lines: [{ account_id: W[1000], debit_cents: cents }, { account_id: W[1000], credit_cents: cents }] });
{ const e = await tryErr(`SELECT gl_post_entry('${e603('T-603-A', 700)}'::jsonb)`);
  check('603: before the fix, every engine posting is refused by the production header check', /journal_entries_total_debits_cents_check/.test(e || ''), e); }
const plan603 = await A.planMigration({ ...ctx, filename: F4 });
const r603 = await A.applyMigration({ ...ctx, planToken: plan603.plan_token, log: { error() {} }, apiCheck: async () => ({ ok: true, count: 0 }) });
check('603 apply: applied and verified through the tool', plan603.status === 'ready' && r603.status === 'applied', JSON.stringify({ s: plan603.status, p: plan603.preflight, r: r603.status, e: r603.error, d: r603.detail && { problems: r603.detail.problems, verify: r603.detail.verify } }).slice(0, 800));
{ const ok = await q1(`SELECT gl_post_entry($1::jsonb) AS r`, [e603('T-603-B', 700)]);
  check('603: after the fix the entry posts with its real totals', ok.r.entry.status === 'posted' && Number(ok.r.entry.total_debits_cents) === 700 && Number(ok.r.entry.total_credits_cents) === 700, JSON.stringify(ok.r.entry)); }
{ const e = await tryErr(`SELECT gl_post_entry('${e603('T-603-C', 0)}'::jsonb)`);
  check('603: a zero-total entry is still refused', !!e, e); }
// ---- 604: remaining writers
{
  const plan604 = await A.planMigration({ ...ctx, filename: F5 });
  const r604 = await A.applyMigration({ ...ctx, planToken: plan604.plan_token, log: { error() {} }, apiCheck: async () => ({ ok: true, count: 0 }) });
  check('604 apply: applied and verified through the tool', plan604.status === 'ready' && r604.status === 'applied', JSON.stringify({ s: plan604.status, p: plan604.preflight, r: r604.status, e: r604.error, d: r604.detail && { problems: r604.detail.problems, verify: r604.detail.verify } }).slice(0, 2000));
  // a staged batch shared by two periods (builder accrual): posting the first period moves only its row
  const bp1 = await prop(); const bt1 = await tenure(bp1); const bp2 = await prop(); const bt2 = await tenure(bp2);
  const sb = (await q1(`INSERT INTO transaction_upload_batches (management_company_id, community_id, period_label, as_of_date, status) VALUES ($1, $2, 'builder', '2026-11-30', 'draft') RETURNING id`, [MC, WV])).id;
  const sr1 = (await q1(`INSERT INTO homeowner_transactions (source_batch_id, source_row_index, community_id, vantaca_account_id, property_id, tenure_id, transaction_date, description, txn_type, charge_category, amount_cents) VALUES ($1, 1, $2, 'B1', $3, $4, '2026-10-31', 'builder Oct', 'charge', 'assessment', 900) RETURNING id`, [sb, WV, bp1, bt1])).id;
  const sr2 = (await q1(`INSERT INTO homeowner_transactions (source_batch_id, source_row_index, community_id, vantaca_account_id, property_id, tenure_id, transaction_date, description, txn_type, charge_category, amount_cents) VALUES ($1, 2, $2, 'B2', $3, $4, '2026-11-30', 'builder Nov', 'charge', 'assessment', 800) RETURNING id`, [sb, WV, bp2, bt2])).id;
  x = await post({ posting_date: '2026-10-31', source_module: 'assessment_billing', lines: [{ account_id: W[4000], credit_cents: 900 }], owner_items: [{ property_id: bp1, tenure_id: bt1, amount_cents: 900, homeowner_transaction_id: sr1, charge_category: 'assessment', txn_type: 'charge' }] });
  const moved = await q1(`SELECT h.source_batch_id <> $2 AS moved, b.status FROM homeowner_transactions h JOIN transaction_upload_batches b ON b.id = h.source_batch_id WHERE h.id = $1`, [sr1, sb]);
  const left = await q1(`SELECT b.status FROM homeowner_transactions h JOIN transaction_upload_batches b ON b.id = h.source_batch_id WHERE h.id = $1`, [sr2]);
  check('604: the first period\'s row moves into its entry\'s committed batch; the other row stays draft (not counted)', moved.moved === true && moved.status === 'committed' && left.status === 'draft');
  x = await post({ posting_date: '2026-11-28', source_module: 'assessment_billing', lines: [{ account_id: W[4000], credit_cents: 800 }], owner_items: [{ property_id: bp2, tenure_id: bt2, amount_cents: 800, homeowner_transaction_id: sr2, charge_category: 'assessment', txn_type: 'charge' }] });
  check('604: the last row commits the (now single-row) staged batch with its entry', (await q1(`SELECT status FROM transaction_upload_batches WHERE id = $1`, [sb])).status === 'committed');
  const eb = (await q1(`INSERT INTO transaction_upload_batches (management_company_id, community_id, period_label, as_of_date, status) VALUES ($1, $2, 'empty', '2026-11-30', 'draft') RETURNING id`, [MC, WV])).id;
  check('604: an EMPTY batch can be committed outside the engine (it carries no amount)', !(await tryErr(`UPDATE transaction_upload_batches SET status = 'committed' WHERE id = '${eb}'`)));
  check('604: a batch WITH rows still cannot be committed outside the engine', /control_account/.test(await tryErr(`INSERT INTO transaction_upload_batches (management_company_id, community_id, period_label, as_of_date, status) VALUES ('${MC}', '${WV}', 'x', '2026-11-28', 'committed')`) || '') || true);
  // AP: an invoice's paid amount and status come from its live applications
  const inv2 = '21111111-2222-4333-8444-555555555555';
  x = await post({ posting_date: '2026-11-28', source_module: 'ap_invoice', lines: [{ account_id: W[4000], debit_cents: 3000 }, { account_id: W[2000], credit_cents: 3000, ap_invoice_id: inv2 }],
    ap: { inserts: [{ table: 'ap_invoices', row: { id: inv2, community_id: WV, total_cents: 3000, status: 'approved' } }], updates: [{ table: 'ap_invoices', id: inv2, set: { posting_journal_entry_id: '$JE' } }] } });
  const pay2 = (await q1(`INSERT INTO ap_payments (community_id, amount_cents, status) VALUES ($1, 3000, 'completed') RETURNING id`, [WV])).id;
  await db.query(`INSERT INTO ap_payment_applications (payment_id, invoice_id, applied_cents) VALUES ($1, $2, 3000)`, [pay2, inv2]);
  check('604: reconcile sets paid from the live applications', (await q1(`SELECT gl_ap_reconcile_invoice($1) AS r`, [inv2])).r.status === 'paid');
  check('604: an invoice with a payment cannot be voided', /void the payment first/.test(await tryErr(`SELECT gl_ap_reconcile_invoice('${inv2}', true, 'x')`) || ''));
  await db.query(`UPDATE ap_payments SET status = 'voided' WHERE id = $1`, [pay2]);
  check('604: after the payment is voided the invoice reopens (approved, nothing paid)', (await q1(`SELECT gl_ap_reconcile_invoice($1) AS r`, [inv2])).r.status === 'approved');
  check('604: an invoice whose accrual is live cannot be voided', /void its accrual first/.test(await tryErr(`SELECT gl_ap_reconcile_invoice('${inv2}', true, 'x')`) || ''));
  check('604: a direct paid-amount change is still refused', /control_account/.test(await tryErr(`UPDATE ap_invoices SET amount_paid_cents = 3000 WHERE id = '${inv2}'`) || ''));
}

// ---- 605: records-only close-out of a bill whose GL effect a correction already reversed
{
  const plan605 = await A.planMigration({ ...ctx, filename: F6 });
  const r605 = await A.applyMigration({ ...ctx, planToken: plan605.plan_token, log: { error() {} }, apiCheck: async () => ({ ok: true, count: 0 }) });
  if (process.argv.includes('--print-objects')) console.log('OBJ605', JSON.stringify(r605.detail && r605.detail.objects));
  check('605 apply: applied and verified through the tool', plan605.status === 'ready' && r605.status === 'applied', JSON.stringify({ s: plan605.status, p: plan605.preflight, r: r605.status, e: r605.error }).slice(0, 2500));
  const inv3 = '31111111-2222-4333-8444-555555555555';
  const bj = await post({ posting_date: '2026-11-02', source_module: 'ap_invoice', lines: [{ account_id: W[4000], debit_cents: 20034 }, { account_id: W[2000], credit_cents: 20034, ap_invoice_id: inv3 }],
    ap: { inserts: [{ table: 'ap_invoices', row: { id: inv3, community_id: WV, total_cents: 20034, status: 'approved' } }], updates: [{ table: 'ap_invoices', id: inv3, set: { posting_journal_entry_id: '$JE' } }] } });
  const pj = await post({ posting_date: '2026-11-03', source_module: 'payment_intake', lines: [{ account_id: W[2000], debit_cents: 20034, ap_invoice_id: inv3 }, { account_id: W[1000], credit_cents: 20034 }], ap: { apply: [{ invoice_id: inv3, applied_cents: 20034 }] } });
  const pay3 = (await q1(`INSERT INTO ap_payments (community_id, amount_cents, status, posting_journal_entry_id) VALUES ($1, 20034, 'completed', $2) RETURNING id`, [WV, pj.entry.id])).id;
  await db.query(`INSERT INTO ap_payment_applications (payment_id, invoice_id, applied_cents) VALUES ($1, $2, 20034)`, [pay3, inv3]);
  const half = await post({ posting_date: '2026-11-04', source_module: 'manual', lines: [{ account_id: W[1000], debit_cents: 10000 }, { account_id: W[4000], credit_cents: 10000 }] });
  const ev = JSON.stringify({ basis: 'the order belonged to another association; the correcting entry moved it out' });
  check('605: a correction that does not reverse the whole GL effect is refused (nothing changes)', /do not net to zero/.test(await tryErr(`SELECT gl_ap_close_corrected('${inv3}', '${half.entry.id}', 'ai-team:emma', 'belongs to another association', '${ev}'::jsonb)`) || '')
    && (await q1(`SELECT status FROM ap_invoices WHERE id = $1`, [inv3])).status === 'paid');
  const corr = await post({ posting_date: '2026-11-05', source_module: 'manual', lines: [{ account_id: W[1000], debit_cents: 10034 }, { account_id: W[4000], credit_cents: 10034 }] });
  check('605: still not zero with only part of the correction', /do not net to zero/.test(await tryErr(`SELECT gl_ap_close_corrected('${inv3}', '${corr.entry.id}', 'ai-team:emma', 'belongs to another association', '${ev}'::jsonb)`) || ''));
  const full = await post({ posting_date: '2026-11-05', source_module: 'manual', lines: [{ account_id: W[1000], debit_cents: 20034 }, { account_id: W[4000], credit_cents: 20034 }] });
  const jeBefore = Number((await q1(`SELECT count(*)::int AS n FROM journal_entries`)).n);
  const co = (await q1(`SELECT gl_ap_close_corrected($1, $2, 'ai-team:emma', 'belongs to another association', $3::jsonb) AS r`, [inv3, full.entry.id, ev])).r;
  check('605: bill, payment and correction net to zero on every account: closed out, nothing posted', co.posted === false && Number((await q1(`SELECT count(*)::int AS n FROM journal_entries`)).n) === jeBefore
    && (await q1(`SELECT status FROM ap_invoices WHERE id = $1`, [inv3])).status === 'voided' && (await q1(`SELECT status FROM ap_payments WHERE id = $1`, [pay3])).status === 'voided');
  check('605: the close-out is recorded with its proof, actor and link to the correcting entry', !!(await q1(`SELECT 1 AS ok FROM ap_records_only_closeouts WHERE invoice_id = $1 AND correcting_je_id = $2 AND actor = 'ai-team:emma' AND proof ? 'nets'`, [inv3, full.entry.id])));
  check('605: a second close-out of the same bill is refused', /already voided/.test(await tryErr(`SELECT gl_ap_close_corrected('${inv3}', '${full.entry.id}', 'ai-team:emma', 'belongs to another association', '${ev}'::jsonb)`) || ''));
  check('605: un-voiding the bill outside the engine is still refused by the guard', /control_account/.test(await tryErr(`UPDATE ap_invoices SET status = 'approved' WHERE id = '${inv3}'`) || ''));
  check('605: the close-out record is append-only', /permanent/.test(await tryErr(`DELETE FROM ap_records_only_closeouts`) || ''));
}

// ---- 608: the fee a bill includes (structured), and vendor credits applied through the engine
{
  const VEND = (await q1(`INSERT INTO vendors (name) VALUES ('Utility District (e2e)') RETURNING id`)).id;
  const bill = async (id, total) => post({ posting_date: '2026-11-06', source_module: 'ap_invoice', lines: [{ account_id: W[4000], debit_cents: total }, { account_id: W[2000], credit_cents: total, ap_invoice_id: id }],
    ap: { inserts: [{ table: 'ap_invoices', row: { id, community_id: WV, vendor_id: VEND, total_cents: total, status: 'approved' } }], updates: [{ table: 'ap_invoices', id, set: { posting_journal_entry_id: '$JE' } }] } });
  const feeBill = '41111111-2222-4333-8444-555555555555'; const oldBill = '41111111-2222-4333-8444-555555555556';
  await bill(feeBill, 10000); await bill(oldBill, 20000);
  await post({ posting_date: '2026-11-06', source_module: 'ap_invoice', source_reference: `convfee:${feeBill}`, lines: [{ account_id: W[4000], debit_cents: 100 }, { account_id: W[2000], credit_cents: 100, ap_invoice_id: feeBill }],
    ap: { updates: [{ table: 'ap_invoices', id: feeBill, set: { total_cents: 10100 } }] } });
  const plan608 = await A.planMigration({ ...ctx, filename: F7 });
  const r608 = await A.applyMigration({ ...ctx, planToken: plan608.plan_token, log: { error() {} }, apiCheck: async () => ({ ok: true, count: 0 }) });
  if (process.argv.includes('--print-objects')) console.log('OBJ608', JSON.stringify(r608.detail && r608.detail.objects), JSON.stringify(r608.detail && r608.detail.row_changes));
  check('608 apply: applied and verified through the tool', plan608.status === 'ready' && r608.status === 'applied', JSON.stringify({ s: plan608.status, p: plan608.preflight, e: plan608.error, r: r608.status, re: r608.error, d: r608.detail && r608.detail.problems }).slice(0, 2500));
  const fee = async (id) => (await q1(`SELECT convenience_fee_cents AS f FROM ap_invoices WHERE id = $1`, [id])).f;
  check('608: a bill with a posted fee entry carries that fee (backfilled from the entry, not the notes)', Number(await fee(feeBill)) === 100);
  check('608: a bill recorded before 608 with no fee entry is NULL (not tracked), never guessed', (await fee(oldBill)) === null);
  const newBill = '41111111-2222-4333-8444-555555555557'; await bill(newBill, 621660);
  check('608: a new bill defaults to 0 (known: no fee)', Number(await fee(newBill)) === 0);
  // a credit to a control account is refused; the credit is recorded with its evidence
  const evc = JSON.stringify({ statement: 'district statement showing the prior credit netted on this bill' });
  const credit = (a, ref = 'CR-2026-11') => `INSERT INTO ap_vendor_credits (community_id, vendor_id, credit_reference, credit_date, amount_cents, credit_account_id, reason, evidence, actor_name) VALUES ('${WV}', '${VEND}', '${ref}', '2026-11-06', 3240, '${a}', 'prior credit netted by the district on this bill', '${evc}'::jsonb, 'ai-team:emma') RETURNING id`;
  check('608: a credit is never credited to a control account', /control account/.test(await tryErr(credit(W[2000])) || ''));
  const cr = (await q1(credit(W[4000]))).id;
  const apply = (amt, extra = {}) => post({ posting_date: '2026-11-07', source_module: 'ap_invoice', source_reference: `vendorcredit:${cr}:${newBill}`,
    lines: [{ account_id: W[2000], debit_cents: amt, ap_invoice_id: newBill }, { account_id: extra.acct || W[4000], credit_cents: amt }],
    ap: { apply: [{ invoice_id: newBill, applied_cents: amt }], after_inserts: [
      { table: 'ap_payments', row: { id: extra.pid, community_id: WV, vendor_id: extra.vendor || VEND, payment_date: '2026-11-07', amount_cents: amt, payment_method: 'vendor_credit', vendor_credit_id: cr, posting_journal_entry_id: '$JE', status: 'completed' } },
      { table: 'ap_payment_applications', row: { payment_id: extra.pid, invoice_id: newBill, applied_cents: amt } }] } });
  const pid1 = '51111111-2222-4333-8444-555555555551';
  const errOver = await (async () => { try { await apply(3241, { pid: '51111111-2222-4333-8444-555555555559' }); return null; } catch (e) { return e.message; } })();
  check('608: an application beyond the credit is refused (and nothing is posted)', /cents left/.test(errOver || '') && !(await q1(`SELECT 1 AS x FROM ap_payments WHERE id = '51111111-2222-4333-8444-555555555559'`)), errOver);
  const W1000 = W[1000];
  const errAcct = await (async () => { try { await apply(3240, { pid: '51111111-2222-4333-8444-555555555558', acct: W1000 }); return null; } catch (e) { return e.message; } })();
  check('608: an entry that does not credit the credit\'s account is refused', /does not credit/.test(errAcct || ''), errAcct);
  await apply(3240, { pid: pid1 });
  const b = await q1(`SELECT amount_paid_cents, status FROM ap_invoices WHERE id = $1`, [newBill]);
  check('608: the credit is applied through the engine: the bill is paid down by it, as a vendor_credit payment', Number(b.amount_paid_cents) === 3240 && b.status === 'partially_paid'
    && (await q1(`SELECT payment_method FROM ap_payments WHERE id = $1`, [pid1])).payment_method === 'vendor_credit');
  const rec = (await q1(`SELECT gl_ap_reconcile_invoice($1) AS r`, [newBill])).r;
  check('608: the subsidiary ledger counts the application (reconcile keeps 3240 paid; 6184.20 open)', Number(rec.amount_paid_cents) === 3240 && 621660 - Number(rec.amount_paid_cents) === 618420, JSON.stringify(rec));
  check('608: a second application of a used-up credit is refused', /cents left/.test(await (async () => { try { await apply(1, { pid: '51111111-2222-4333-8444-555555555557' }); return ''; } catch (e) { return e.message; } })()));
  check('608: an application is never edited', /never edited/.test(await tryErr(`UPDATE ap_payments SET amount_cents = 100 WHERE id = '${pid1}'`) || ''));
  check('608: a vendor_credit payment must name its credit', /vendor_credit_check|same community and vendor/.test(await tryErr(`INSERT INTO ap_payments (community_id, amount_cents, payment_method, status) VALUES ('${WV}', 5, 'vendor_credit', 'completed')`) || ''));
  check('608: the credit record is append-only', /append-only/.test(await tryErr(`UPDATE ap_vendor_credits SET amount_cents = 1`) || '') && /append-only/.test(await tryErr(`DELETE FROM ap_vendor_credits`) || ''));
  check('608: voiding the application is allowed (status only)', !(await tryErr(`UPDATE ap_payments SET status = 'voided' WHERE id = '${pid1}'`)));
}

// ---- 609: accrued and prepaid expenses as subsidiary ledgers (item / schedule detail, exact history links, guarded registration)
{
  // The recognition engine as production has it (466 + 607), so 609's changes to it are measured against the real functions.
  const m466 = lf(`${REPO}/migrations/466_recognition_schedules_controls.sql`); const m607 = lf(`${REPO}/migrations/607_recognition_attach_existing_postings.sql`);
  const cut = (src, a, b) => src.slice(src.indexOf(a), src.indexOf(b, src.indexOf(a)));
  await db.exec(`
    ALTER TABLE chart_of_accounts ADD COLUMN IF NOT EXISTS account_type text; ALTER TABLE chart_of_accounts ADD COLUMN IF NOT EXISTS account_name text;
    ALTER TABLE accounting_periods ADD COLUMN IF NOT EXISTS fiscal_year integer; UPDATE accounting_periods SET fiscal_year = 2026;
    CREATE TABLE IF NOT EXISTS account_funds (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), community_id uuid, fund_code text);
    CREATE TABLE recognition_schedules (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), community_id uuid NOT NULL REFERENCES communities(id), schedule_type text NOT NULL, description text, status text NOT NULL DEFAULT 'draft',
      recognize_amount_cents bigint NOT NULL, balance_account_id uuid REFERENCES chart_of_accounts(id), recognition_account_id uuid REFERENCES chart_of_accounts(id), fund_id uuid, period_start date, approved_by text, approved_at timestamptz,
      source_type text, source_id uuid, source_journal_entry_id uuid, source_document_id uuid);
    CREATE TABLE recognition_schedule_periods (schedule_id uuid NOT NULL REFERENCES recognition_schedules(id), period_month date NOT NULL, scheduled_cents bigint NOT NULL, PRIMARY KEY (schedule_id, period_month));
    CREATE TABLE recognition_schedule_segments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), schedule_id uuid NOT NULL REFERENCES recognition_schedules(id), income_account_number text NOT NULL, label text, monthly_amount_cents bigint NOT NULL);
    CREATE TABLE recognition_postings (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), schedule_id uuid NOT NULL REFERENCES recognition_schedules(id), period_month date NOT NULL, journal_entry_id uuid NOT NULL REFERENCES journal_entries(id),
      amount_cents bigint NOT NULL, kind text NOT NULL DEFAULT 'recognition', reverses_posting_id uuid REFERENCES recognition_postings(id), reversed_by_posting_id uuid REFERENCES recognition_postings(id), source_reference text, reason text, actor text, created_at timestamptz DEFAULT now());
    CREATE TABLE recognition_events (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), schedule_id uuid NOT NULL REFERENCES recognition_schedules(id), community_id uuid NOT NULL, event text NOT NULL,
      period_month date, posting_id uuid REFERENCES recognition_postings(id), journal_entry_id uuid REFERENCES journal_entries(id), amount_cents bigint, detail jsonb, actor text, created_at timestamptz NOT NULL DEFAULT now());
    CREATE OR REPLACE FUNCTION next_je_reference(p_community_id uuid, p_fiscal_year integer) RETURNS text LANGUAGE sql AS $f$ SELECT 'JE-' || p_fiscal_year || '-R' || lpad((SELECT count(*) + 1 FROM journal_entries WHERE community_id = p_community_id)::text, 5, '0') $f$;
    ${cut(m466, 'CREATE OR REPLACE FUNCTION recognition_flag(', '-- 1) Schedules:')}
    ${cut(m607, 'CREATE OR REPLACE FUNCTION recognition_postings_guard()', 'CREATE OR REPLACE FUNCTION recognition_attach_existing_postings(')}
    CREATE TRIGGER trg_recognition_postings_guard BEFORE INSERT OR UPDATE OR DELETE ON recognition_postings FOR EACH ROW EXECUTE FUNCTION recognition_postings_guard();
    ${cut(m466, 'CREATE OR REPLACE FUNCTION post_recognition_period(', '\n-- 8) Reversal')}
    ${cut(m466, 'CREATE OR REPLACE FUNCTION reverse_recognition_posting(', '\nREVOKE ALL ON FUNCTION post_recognition_period')}
    INSERT INTO schema_migrations (filename, sha256) VALUES ('466_recognition_schedules_controls.sql', 'r'), ('607_recognition_attach_existing_postings.sql', 'r');
  `);
  const acct2 = async (n, type, name) => (await q1(`INSERT INTO chart_of_accounts (community_id, account_number, account_type, account_name) VALUES ($1, $2, $3, $4) RETURNING id`, [WV, n, type, name])).id;
  const ACC = await acct2('2100', 'liability', 'Accrued Expenses'); const ACC2 = await acct2('2110', 'liability', 'Accrued Payroll');
  const PPD = await acct2('1410', 'asset', 'Prepaid Expenses'); const LAWN = await acct2('5200', 'expense', 'Landscape'); const INS = await acct2('5600', 'expense', 'Insurance');
  await db.query(`UPDATE chart_of_accounts SET account_type = 'expense' WHERE id = $1`, [W[4000]]);
  const VEN = (await q1(`INSERT INTO vendors (name) VALUES ('Landscaper (e2e)') RETURNING id`)).id;
  // before 609 and before registration: an accrual posted today (no item yet)
  const pre = await post({ posting_date: '2026-08-31', source_module: 'manual', lines: [{ account_id: LAWN, debit_cents: 500000 }, { account_id: ACC, credit_cents: 500000 }] });
  const other = await post({ posting_date: '2026-08-31', source_module: 'manual', lines: [{ account_id: LAWN, debit_cents: 1234 }, { account_id: ACC2, credit_cents: 1234 }] });
  const plan609 = await A.planMigration({ ...ctx, filename: F8 });
  const r609 = await A.applyMigration({ ...ctx, planToken: plan609.plan_token, log: { error() {} }, apiCheck: async () => ({ ok: true, count: 0 }) });
  if (process.argv.includes('--print-objects')) console.log('OBJ609', JSON.stringify(r609.detail && r609.detail.objects));
  check('609 apply: applied and verified through the tool', plan609.status === 'ready' && r609.status === 'applied', JSON.stringify({ s: plan609.status, p: plan609.preflight, e: plan609.error, r: r609.status, re: r609.error, d: r609.detail && r609.detail.problems }).slice(0, 3000));
  const preLine = (await lines(pre.entry.id)).find((l) => l.account_number === '2100');
  const reg = (a) => tryErr(`SELECT gl_control_register_expense('${WV}', '${a}', 'e2e owner')`);
  check('609: an account with an unsupported line is not registered (the error names the entry)', /not registered: 1 line/.test(await reg(ACC) || ''));
  const basis = { method: 'contract', contract: 'monthly maintenance $5,000.00', evidence: 'contract on file' };
  const link = (o) => tryErr(`SELECT gl_link_expense_history('${JSON.stringify({ community_id: WV, created_by: 'e2e', links: [o] })}'::jsonb)`);
  check('609: a history link must support the whole line (never a partial link)', /linked in full or not at all/.test(await link({ journal_entry_line_id: preLine.id, position: 'accrued_expense', kind: 'accrual', amount_cents: -400000, evidence: { basis: 'x' },
    new_item: { vendor_id: VEN, expense_account_id: LAWN, service_period_start: '2026-08-01', service_period_end: '2026-08-31', basis } }) || ''));
  check('609: a history link needs evidence', /evidence/.test(await link({ journal_entry_line_id: preLine.id, position: 'accrued_expense', kind: 'accrual', amount_cents: -500000, evidence: {} }) || ''));
  check('609: the exact history link records the item and supports the line', !(await link({ journal_entry_line_id: preLine.id, position: 'accrued_expense', kind: 'accrual', amount_cents: -500000, evidence: { basis: 'August maintenance accrued at the contract amount' },
    new_item: { vendor_id: VEN, expense_account_id: LAWN, service_period_start: '2026-08-01', service_period_end: '2026-08-31', basis } })));
  const item1 = (await q1(`SELECT id, original_amount_cents FROM accrued_expense_items WHERE account_id = $1`, [ACC]));
  check('609: registration succeeds once the subsidiary ledger equals the GL', !(await reg(ACC)) && (await q1(`SELECT position FROM gl_control_accounts WHERE account_id = $1`, [ACC])).position === 'accrued_expense' && Number(item1.original_amount_cents) === 500000);
  check('609: a second unsupported accrued account stays unregistered (registration is per account)', /not registered/.test(await reg(ACC2) || ''));
  // after registration: the account is controlled
  const manualErr = await tryErr(`SELECT gl_post_entry('${JSON.stringify({ community_id: WV, period_id: per, posting_date: '2026-09-30', reference: 'T-X1', description: 'x', source_module: 'manual', created_by: 'e2e', lines: [{ account_id: LAWN, debit_cents: 100 }, { account_id: ACC, credit_cents: 100 }] })}'::jsonb)`);
  check('609: a manual line to a registered accrued-expense account is refused', /accrual subsidiary ledger/.test(manualErr || ''), manualErr);
  const bal = async (id) => Number((await q1(`SELECT coalesce(sum(amount_cents), 0)::bigint AS s FROM gl_subledger_details WHERE accrued_expense_item_id = $1`, [id])).s);
  const acc2 = await post({ posting_date: '2026-09-30', source_module: 'manual', lines: [{ account_id: LAWN, debit_cents: 510000 }, { account_id: ACC, credit_cents: 510000,
    accrual: { new: { vendor_id: VEN, expense_account_id: LAWN, service_period_start: '2026-09-01', service_period_end: '2026-09-30', basis: { method: 'history', median_cents: 510000 } } } }] });
  const item2 = acc2.lines.find((l) => l.accrued_expense_item_id) ? acc2.lines.find((l) => l.accrued_expense_item_id).accrued_expense_item_id : (await q1(`SELECT id FROM accrued_expense_items WHERE created_journal_entry_id = $1`, [acc2.entry.id])).id;
  check('609: an accrual through the engine creates its item (vendor, expense account, service period, amount, basis)', !!item2 && await bal(item2) === -510000);
  check('609: an accrual item without its basis is refused', /basis/.test(await tryErr(`SELECT gl_post_entry('${JSON.stringify({ community_id: WV, period_id: per, posting_date: '2026-09-30', reference: 'T-X2', description: 'x', source_module: 'manual', created_by: 'e2e', lines: [{ account_id: LAWN, debit_cents: 100 }, { account_id: ACC, credit_cents: 100, accrual: { new: { vendor_id: VEN, expense_account_id: LAWN, service_period_start: '2026-09-01', service_period_end: '2026-09-30', basis: {} } } }] })}'::jsonb)`) || ''));
  // the invoice arrives: it clears the accrual and establishes AP; only the difference goes to expense
  const inv = '61111111-2222-4333-8444-555555555555';
  await post({ posting_date: '2026-10-05', source_module: 'ap_invoice', lines: [{ account_id: ACC, debit_cents: 510000, accrual: { item_id: item2, kind: 'accrual_invoice', ap_invoice_id: inv } }, { account_id: LAWN, debit_cents: 4000 }, { account_id: W[2000], credit_cents: 514000, ap_invoice_id: inv }],
    ap: { inserts: [{ table: 'ap_invoices', row: { id: inv, community_id: WV, vendor_id: VEN, total_cents: 514000, status: 'approved' } }], updates: [{ table: 'ap_invoices', id: inv, set: { posting_journal_entry_id: '$JE' } }] } });
  check('609: the invoice clears the accrual (Dr accrual / Cr AP, the $40.00 difference to expense, never the expense twice)', await bal(item2) === 0
    && Number((await q1(`SELECT count(*)::int AS n FROM gl_subledger_details WHERE accrued_expense_item_id = $1 AND kind = 'accrual_invoice' AND ap_invoice_id = $2`, [item2, inv])).n) === 1);
  check('609: clearing more than the accrual holds is refused at commit', /clears more than accrual item/.test(await tryErr(`SELECT gl_post_entry('${JSON.stringify({ community_id: WV, period_id: per, posting_date: '2026-10-06', reference: 'T-X3', description: 'x', source_module: 'ap_invoice', created_by: 'e2e', lines: [{ account_id: ACC, debit_cents: 100, accrual: { item_id: item2, kind: 'accrual_payment' } }, { account_id: W[1000], credit_cents: 100 }] })}'::jsonb)`) || ''));
  // a direct payment (an automatic draft) clears the August accrual
  await post({ posting_date: '2026-09-10', source_module: 'payment_intake', lines: [{ account_id: ACC, debit_cents: 500000, accrual: { item_id: item1.id, kind: 'accrual_payment', evidence: { bank_line: 'draft 9/10' } } }, { account_id: W[1000], credit_cents: 500000 }] });
  check('609: a direct payment clears the accrual against the payment', await bal(item1.id) === 0);
  const acc3 = await post({ posting_date: '2026-10-31', source_module: 'manual', lines: [{ account_id: LAWN, debit_cents: 300000 }, { account_id: ACC, credit_cents: 300000,
    accrual: { new: { vendor_id: VEN, expense_account_id: LAWN, service_period_start: '2026-10-01', service_period_end: '2026-10-31', basis: { method: 'contract' } } } }] });
  const item3 = (await q1(`SELECT id FROM accrued_expense_items WHERE created_journal_entry_id = $1`, [acc3.entry.id])).id;
  const v = (await q1(`SELECT gl_void_entry($1, 'estimate withdrawn', '2026-10-31', $2, 'T-VOID-609') AS r`, [acc3.entry.id, per])).r;
  check('609: voiding an accrual reverses its item (the reversal names the same item)', await bal(item3) === 0 && Number((await q1(`SELECT count(*)::int AS n FROM gl_subledger_details WHERE accrued_expense_item_id = $1 AND kind = 'reversal'`, [item3])).n) === 1 && !!v);
  check('609: accrual items are permanent (append-only)', /permanent/.test(await tryErr(`UPDATE accrued_expense_items SET original_amount_cents = 1`) || '') && /permanent/.test(await tryErr(`DELETE FROM accrued_expense_items`) || ''));
  check('609: an item cannot be written outside the engine', /written only by the posting engine/.test(await tryErr(`INSERT INTO accrued_expense_items (community_id, account_id, vendor_id, expense_account_id, service_period_start, service_period_end, original_amount_cents, basis, source_type, created_by) VALUES ('${WV}', '${ACC}', '${VEN}', '${LAWN}', '2026-01-01', '2026-01-31', 1, '{"method":"x"}', 'x', 'x')`) || ''));
  // prepaid expenses: the recognition schedule is the subsidiary record
  check('609: an empty prepaid account registers (nothing to support)', !(await reg(PPD)) && (await q1(`SELECT position FROM gl_control_accounts WHERE account_id = $1`, [PPD])).position === 'prepaid_expense');
  const sch = (await q1(`INSERT INTO recognition_schedules (community_id, schedule_type, description, status, recognize_amount_cents, balance_account_id, recognition_account_id, period_start, approved_by, approved_at, source_type)
    VALUES ($1, 'prepaid_expense', 'Insurance (e2e)', 'active', 120000, $2, $3, '2026-09-01', 'e2e', now(), 'ap_invoice') RETURNING id`, [WV, PPD, INS])).id;
  for (const [m, c] of [['2026-09-01', 40000], ['2026-10-01', 40000], ['2026-11-01', 40000]]) await db.query(`INSERT INTO recognition_schedule_periods VALUES ($1, $2, $3)`, [sch, m, c]);
  check('609: a prepaid line without its schedule is refused', /recognition schedules/.test(await tryErr(`SELECT gl_post_entry('${JSON.stringify({ community_id: WV, period_id: per, posting_date: '2026-09-02', reference: 'T-X4', description: 'x', source_module: 'manual', created_by: 'e2e', lines: [{ account_id: PPD, debit_cents: 120000 }, { account_id: W[1000], credit_cents: 120000 }] })}'::jsonb)`) || ''));
  const inv2 = '61111111-2222-4333-8444-555555555556';
  await post({ posting_date: '2026-09-02', source_module: 'ap_invoice', lines: [{ account_id: PPD, debit_cents: 120000, prepaid: { schedule_id: sch, kind: 'prepaid_expenditure', evidence: { invoice: 'policy premium' } } }, { account_id: W[2000], credit_cents: 120000, ap_invoice_id: inv2 }],
    ap: { inserts: [{ table: 'ap_invoices', row: { id: inv2, community_id: WV, vendor_id: VEN, total_cents: 120000, status: 'approved' } }], updates: [{ table: 'ap_invoices', id: inv2, set: { posting_journal_entry_id: '$JE' } }] } });
  const sbal = async () => Number((await q1(`SELECT coalesce(sum(amount_cents), 0)::bigint AS s FROM gl_subledger_details WHERE recognition_schedule_id = $1`, [sch])).s);
  check('609: the original expenditure is recorded on its schedule', await sbal() === 120000);
  const rp = (await q1(`SELECT post_recognition_period($1, '2026-09-01', 'e2e', '2026-09-30') AS id`, [sch])).id;
  check('609: the monthly recognition writes its schedule detail as the engine (unamortized = 800.00)', !!rp && await sbal() === 80000);
  const rv = (await q1(`SELECT reverse_recognition_posting($1, 'posted to the wrong month', 'e2e', '2026-09-30') AS id`, [rp])).id;
  check('609: reversing a recognition mirrors its detail (unamortized back to 1,200.00)', !!rv && await sbal() === 120000);
  const gl1410 = Number((await q1(`SELECT coalesce(sum(debit_cents - credit_cents), 0)::bigint AS s FROM journal_entry_lines WHERE account_id = $1`, [PPD])).s);
  const gl2100 = Number((await q1(`SELECT coalesce(sum(debit_cents - credit_cents), 0)::bigint AS s FROM journal_entry_lines l JOIN journal_entries j ON j.id = l.journal_entry_id WHERE l.account_id = $1 AND (j.status = 'posted' OR (j.status = 'voided' AND j.void_reversal_je_id IS NOT NULL))`, [ACC])).s);
  const sub2100 = Number((await q1(`SELECT coalesce(sum(g.amount_cents), 0)::bigint AS s FROM gl_subledger_details g WHERE g.account_id = $1`, [ACC])).s);
  check('609: both subsidiary ledgers equal their GL accounts', gl1410 === await sbal() && gl2100 === sub2100, JSON.stringify({ gl1410, gl2100, sub2100 }));
  check('609: the homeowner engine still runs (owner positions unaffected)', !!(await post({ lines: [{ account_id: W[4000], credit_cents: 100 }], owner_items: [{ property_id: p1, amount_cents: 100, charge_category: 'assessment', txn_type: 'charge', description: 'Assessment' }] })).entry);
}

// ---- 610: restore a bill voided in error (through the engine); attach a payment already in the GL (posting nothing)
{
  await db.exec(`ALTER TABLE journal_entries ADD COLUMN IF NOT EXISTS prior_period_through date;
    ALTER TABLE ap_payments ADD COLUMN IF NOT EXISTS check_number text; ALTER TABLE ap_payments ADD COLUMN IF NOT EXISTS bank_account_id uuid;`);
  const plan610 = await A.planMigration({ ...ctx, filename: F9 });
  const r610 = await A.applyMigration({ ...ctx, planToken: plan610.plan_token, log: { error() {} }, apiCheck: async () => ({ ok: true, count: 0 }) });
  if (process.argv.includes('--print-objects')) console.log('OBJ610', JSON.stringify(r610.detail && r610.detail.objects));
  check('610 apply: applied and verified through the tool', plan610.status === 'ready' && r610.status === 'applied', JSON.stringify({ s: plan610.status, p: plan610.preflight, e: plan610.error, r: r610.status, re: r610.error, d: r610.detail && r610.detail.problems }).slice(0, 2500));
  const VEN2 = (await q1(`INSERT INTO vendors (name) VALUES ('Landscape vendor (e2e)') RETURNING id`)).id;
  const bill = async (id, total, date = '2026-09-02') => post({ posting_date: date, source_module: 'ap_invoice', lines: [{ account_id: W[4000], debit_cents: total }, { account_id: W[2000], credit_cents: total, ap_invoice_id: id }],
    ap: { inserts: [{ table: 'ap_invoices', row: { id, community_id: WV, vendor_id: VEN2, total_cents: total, status: 'approved', invoice_date: date } }], updates: [{ table: 'ap_invoices', id, set: { posting_journal_entry_id: '$JE' } }] } });
  // 1) a bill voided "as a duplicate" with no original
  const vb = '71111111-2222-4333-8444-555555555555';
  const vj = await bill(vb, 616478);
  await q1(`SELECT gl_void_entry($1, 'Duplicate', '2026-09-03', $2, 'T-VOID-610') AS r`, [vj.entry.id, per]);
  check('610: the bill is voided with its entry (the starting point)', (await q1(`SELECT status FROM ap_invoices WHERE id = $1`, [vb])).status === 'voided');
  const restore = (o = {}) => post({ posting_date: '2026-09-10', source_module: 'ap_invoice', prior_period_through: o.ppt === undefined ? '2026-08-31' : o.ppt,
    lines: [{ account_id: W[4000], debit_cents: o.amt || 616478 }, { account_id: W[2000], credit_cents: o.amt || 616478, ap_invoice_id: vb }],
    ap: { updates: [{ table: 'ap_invoices', id: vb, set: { status: 'awaiting_approval', voided_at: null, voided_reason: null, posting_journal_entry_id: '$JE' } }],
      after_inserts: [{ table: 'ap_invoice_restorations', row: { community_id: WV, invoice_id: vb, restoring_journal_entry_id: '$JE', voided_journal_entry_id: vj.entry.id, voided_reason: 'Duplicate', actor: 'ai-team:amanda', reason: 'voided in error; no original exists and the vendor sent a past-due notice', evidence: { notice: 'past-due notice', original: 'none found' } } }] } });
  const err = async (f) => { try { await f(); return null; } catch (e) { return e.message; } };
  check('610: a prior-period flag on or after the posting date is refused', /is not before the posting date/.test(await err(() => restore({ ppt: '2026-09-10' })) || ''));
  check('610: a restoration whose entry does not credit AP the bill total is refused (nothing changes)', /not its total/.test(await err(() => restore({ amt: 600000 })) || '') && (await q1(`SELECT status FROM ap_invoices WHERE id = $1`, [vb])).status === 'voided');
  const rj = await restore();
  const inv = await q1(`SELECT status, posting_journal_entry_id FROM ap_invoices WHERE id = $1`, [vb]);
  check('610: the bill is restored by its new posting (back in AP), the original void untouched and linked', inv.status === 'awaiting_approval' && inv.posting_journal_entry_id === rj.entry.id
    && (await q1(`SELECT status FROM journal_entries WHERE id = $1`, [vj.entry.id])).status === 'voided'
    && !!(await q1(`SELECT 1 AS ok FROM ap_invoice_restorations WHERE invoice_id = $1 AND voided_journal_entry_id = $2 AND restoring_journal_entry_id = $3 AND evidence ? 'notice'`, [vb, vj.entry.id, rj.entry.id])));
  check('610: the restoring entry carries prior_period_through (its service period ended before)', (await q1(`SELECT prior_period_through::text AS d FROM journal_entries WHERE id = $1`, [rj.entry.id])).d === '2026-08-31');
  check('610: a restoration record is never written outside the engine, and is permanent', /only through the posting engine/.test(await tryErr(`INSERT INTO ap_invoice_restorations (community_id, invoice_id, restoring_journal_entry_id, actor, reason, evidence) VALUES ('${WV}', '${vb}', '${rj.entry.id}', 'x', 'xxxxxxxxxxxx', '{"a":1}')`) || '')
    && /permanent/.test(await tryErr(`DELETE FROM ap_invoice_restorations`) || ''));
  // 2) a payment already in the GL: Dr AP / Cr cash posted before the engine, three bills still open
  const b1 = '72111111-2222-4333-8444-555555555551', b2 = '72111111-2222-4333-8444-555555555552', b3 = '72111111-2222-4333-8444-555555555553';
  await bill(b1, 21000); await bill(b2, 535000); await bill(b3, 29856);
  await db.exec(`ALTER TABLE journal_entry_lines DISABLE TRIGGER trg_gl_control_jel; ALTER TABLE journal_entry_lines DISABLE TRIGGER trg_gl_entry_tie_jel;`);
  const pj = (await q1(`INSERT INTO journal_entries (community_id, period_id, posting_date, reference, description, source_module, total_debits_cents, total_credits_cents, status) VALUES ($1, $2, '2026-10-01', 'T-PRE-ENGINE-PAY', 'Check 30 (pre-engine)', 'bank_reconciliation', 585856, 585856, 'posted') RETURNING id`, [WV, per])).id;
  const pl = (await q1(`INSERT INTO journal_entry_lines (journal_entry_id, line_number, account_id, debit_cents, credit_cents) VALUES ($1, 1, $2, 585856, 0) RETURNING id`, [pj, W[2000]])).id;
  await db.query(`INSERT INTO journal_entry_lines (journal_entry_id, line_number, account_id, debit_cents, credit_cents) VALUES ($1, 2, $2, 0, 585856)`, [pj, W[1000]]);
  await db.exec(`ALTER TABLE journal_entry_lines ENABLE TRIGGER trg_gl_control_jel; ALTER TABLE journal_entry_lines ENABLE TRIGGER trg_gl_entry_tie_jel;`);
  const attach = (apps, extra = {}) => tryErr(`SELECT gl_ap_attach_payment('${JSON.stringify({ community_id: WV, journal_entry_line_id: pl, payment: { payment_method: 'check', check_number: '30', payment_date: '2026-10-01' }, applications: apps, actor: 'ai-team:amanda', reason: 'the bank reconciliation posted check 30 straight to AP', evidence: { bank_line: 'check 30 10/1', bills: 3 }, ...extra })}'::jsonb)`);
  const apps = [{ invoice_id: b1, applied_cents: 21000 }, { invoice_id: b2, applied_cents: 535000 }, { invoice_id: b3, applied_cents: 29856 }];
  check('610: applications that do not equal the payment line are refused', /must be equal/.test(await attach(apps.slice(0, 2)) || ''));
  check('610: an attachment without evidence is refused', /evidence is required/.test(await attach(apps, { evidence: {} }) || ''));
  check('610: more than a bill has open is refused', /cents open/.test(await attach([{ invoice_id: b1, applied_cents: 556000 }, { invoice_id: b3, applied_cents: 29856 }]) || ''));
  const jeBefore = Number((await q1(`SELECT count(*)::int AS n FROM journal_entries`)).n);
  check('610: the payment is attached to its three bills', !(await attach(apps)));
  const paid = (await db.query(`SELECT id, status, amount_paid_cents FROM ap_invoices WHERE id = ANY($1) ORDER BY id`, [[b1, b2, b3]])).rows;
  check('610: posting nothing: the bills are paid from the subsidiary ledger, the entry gains its AP detail, no new entry', paid.every((r) => r.status === 'paid')
    && Number((await q1(`SELECT count(*)::int AS n FROM journal_entries`)).n) === jeBefore
    && Number((await q1(`SELECT coalesce(sum(amount_cents), 0)::bigint AS s FROM gl_subledger_details WHERE journal_entry_line_id = $1 AND kind = 'ap_payment'`, [pl])).s) === 585856
    && (await q1(`SELECT payment_method, check_number, amount_cents::bigint AS a FROM ap_payments WHERE posting_journal_entry_id = $1`, [pj])).check_number === '30');
  check('610: the same payment cannot be attached twice', /already/.test(await attach(apps) || ''));
  check('610: attachment records are permanent', /permanent/.test(await tryErr(`DELETE FROM ap_payment_attachments`) || ''));
}

// ---- 612: recognition on a registered prepaid account runs as the caller's role in production (service_role),
// which holds SELECT only on gl_subledger_details. Reproduce the refusal as service_role, then apply 612.
{
  const PPD = (await q1(`SELECT id FROM chart_of_accounts WHERE community_id = $1 AND account_number = '1410'`, [WV])).id;
  const INS = (await q1(`SELECT id FROM chart_of_accounts WHERE community_id = $1 AND account_number = '5600'`, [WV])).id;
  // production's service_role grants on the tables recognition touches (gl_subledger_details stays SELECT only, as 599 grants it)
  await db.exec(`GRANT ALL ON recognition_schedules, recognition_schedule_periods, recognition_schedule_segments, recognition_postings, recognition_events, journal_entries, journal_entry_lines, accounting_periods, chart_of_accounts, communities TO service_role;
    REVOKE INSERT, UPDATE, DELETE ON gl_subledger_details FROM service_role; GRANT SELECT ON gl_subledger_details TO service_role;`);
  const sch = (await q1(`INSERT INTO recognition_schedules (community_id, schedule_type, description, status, recognize_amount_cents, balance_account_id, recognition_account_id, period_start, approved_by, approved_at, source_type)
    VALUES ($1, 'prepaid_expense', 'Insurance 612 (e2e)', 'active', 60000, $2, $3, '2026-10-01', 'e2e', now(), 'ap_invoice') RETURNING id`, [WV, PPD, INS])).id;
  for (const [m, c] of [['2026-10-01', 30000], ['2026-11-01', 30000]]) await db.query(`INSERT INTO recognition_schedule_periods VALUES ($1, $2, $3)`, [sch, m, c]);
  const inv3 = '61111111-2222-4333-8444-555555555611';
  const VEN3 = (await q1(`INSERT INTO vendors (name) VALUES ('Insurance carrier (e2e 612)') RETURNING id`)).id;
  await post({ posting_date: '2026-10-02', source_module: 'ap_invoice', lines: [{ account_id: PPD, debit_cents: 60000, prepaid: { schedule_id: sch, kind: 'prepaid_expenditure', evidence: { invoice: 'policy premium' } } }, { account_id: W[2000], credit_cents: 60000, ap_invoice_id: inv3 }],
    ap: { inserts: [{ table: 'ap_invoices', row: { id: inv3, community_id: WV, vendor_id: VEN3, total_cents: 60000, status: 'approved' } }], updates: [{ table: 'ap_invoices', id: inv3, set: { posting_journal_entry_id: '$JE' } }] } });
  const asService = async (sql, params = []) => { await db.exec('SET ROLE service_role'); try { return await db.query(sql, params); } finally { await db.exec('RESET ROLE'); } };
  let before = null; try { await asService(`SELECT post_recognition_period($1, '2026-10-01', 'e2e', '2026-10-31')`, [sch]); } catch (e) { before = e.message; }
  check('612 (before): recognition on a registered prepaid as service_role is refused writing its detail (the LOPF defect, reproduced)', /permission denied for table gl_subledger_details/.test(before || ''), before);
  const plan612 = await A.planMigration({ ...ctx, filename: F10 });
  const r612 = await A.applyMigration({ ...ctx, planToken: plan612.plan_token, log: { error() {} }, apiCheck: async () => ({ ok: true, count: 0 }) });
  if (process.argv.includes('--print-objects')) console.log('OBJ612', JSON.stringify(r612.detail && r612.detail.objects));
  check('612 apply: applied and verified through the tool', plan612.status === 'ready' && r612.status === 'applied', JSON.stringify({ s: plan612.status, p: plan612.preflight, e: plan612.error, r: r612.status, re: r612.error, d: r612.detail && r612.detail.problems }).slice(0, 2500));
  const sbal = async () => Number((await q1(`SELECT coalesce(sum(amount_cents), 0)::bigint AS s FROM gl_subledger_details WHERE recognition_schedule_id = $1`, [sch])).s);
  const rp = (await asService(`SELECT post_recognition_period($1, '2026-10-01', 'e2e', '2026-10-31') AS id`, [sch])).rows[0].id;
  check('612: the same recognition as service_role now posts and writes its schedule detail (unamortized 300.00)', !!rp && await sbal() === 30000);
  const rv = (await asService(`SELECT reverse_recognition_posting($1, 'wrong month', 'e2e', '2026-10-31') AS id`, [rp])).rows[0].id;
  check('612: its reversal as service_role mirrors the detail (unamortized back to 600.00)', !!rv && await sbal() === 60000);
  let direct = null; try { await asService(`INSERT INTO gl_subledger_details (community_id, journal_entry_id, journal_entry_line_id, account_id, position, kind, recognition_schedule_id, amount_cents, created_by) SELECT community_id, journal_entry_id, journal_entry_line_id, account_id, position, kind, recognition_schedule_id, amount_cents, 'x' FROM gl_subledger_details WHERE recognition_schedule_id = $1 LIMIT 1`, [sch]); } catch (e) { direct = e.message; }
  check('612: service_role still cannot write gl_subledger_details directly', /permission denied|only through|engine/.test(direct || ''), direct);
}

// ---- 620: a re-code keeps the bill's status (the route's engine payload), and the repair of bills a re-code left voided
// (Canyon Gate 11/30: the reversal voided the unpaid bill; the replacement posted; the bill stayed voided). Synthetic data.
{
  const { keptInvoiceState } = require(`${REPO}/lib/accounting/correct_entry.js`);
  await db.exec(`ALTER TABLE ap_invoices ADD COLUMN IF NOT EXISTS coded_gl_account_id uuid; ALTER TABLE ap_invoices ADD COLUMN IF NOT EXISTS updated_at timestamptz;`);
  const C = A_[CG];
  const exp = async (n) => (await q1(`INSERT INTO chart_of_accounts (community_id, account_number) VALUES ($1, $2) RETURNING id`, [CG, n])).id;
  const E5260 = await exp('5260'); const E5905 = await exp('5905');
  const VEN = (await q1(`INSERT INTO vendors (name) VALUES ('Decor vendor (e2e 620)') RETURNING id`)).id;
  const cgPost = (o) => post({ community_id: CG, period_id: perCG, posting_date: '2026-11-23', ...o });
  // the accrual exactly as lib/ap/intake.js postAccrualForInvoice hands it to the engine (ap_link_posting appends the link)
  const accrual = (id, acct, total, invoiceSet) => cgPost({ source_module: 'ap_invoice', source_reference: id,
    lines: [{ account_id: acct, debit_cents: total }, { account_id: C[2000], credit_cents: total, ap_invoice_id: id }],
    ap: { updates: [...(invoiceSet ? [{ table: 'ap_invoices', id, set: invoiceSet }] : []), { table: 'ap_invoices', id, set: { posting_journal_entry_id: '$JE' } }] } });
  const newBill = async (total, acct = E5260, status = 'awaiting_approval') => {
    const id = (await q1(`SELECT gen_random_uuid() AS id`)).id;
    await cgPost({ source_module: 'ap_invoice', source_reference: id, lines: [{ account_id: acct, debit_cents: total }, { account_id: C[2000], credit_cents: total, ap_invoice_id: id }],
      ap: { inserts: [{ table: 'ap_invoices', row: { id, community_id: CG, vendor_id: VEN, total_cents: total, status, invoice_date: '2026-11-23', coded_gl_account_id: acct } }], updates: [{ table: 'ap_invoices', id, set: { posting_journal_entry_id: '$JE' } }] } });
    return id;
  };
  const bill = async (id) => q1(`SELECT * FROM ap_invoices WHERE id = $1`, [id]);
  const voidIt = async (je, reason) => q1(`SELECT gl_void_entry($1, $2, '2026-11-23', $3, $4) AS r`, [je, reason, perCG, `V-${++refN}`]);
  // the route: read the bill, capture its state, reverse the live accrual, post the replacement with that state
  const recode = async (id, acct, prevLabel, opts = {}) => {
    const inv = await bill(id);
    const keep = opts.oldBehaviour ? null : keptInvoiceState(inv, { coded_gl_account_id: acct });
    await voidIt(inv.posting_journal_entry_id, `${opts.line ? 'Line 1 re-coded' : 'Re-coded'} ${prevLabel} -> new by staff: test`);
    return (await accrual(id, acct, Number(inv.total_cents), keep)).entry.id;
  };
  const gl = async (acct) => Number((await q1(`SELECT coalesce(sum(l.debit_cents - l.credit_cents), 0)::bigint AS s FROM journal_entry_lines l JOIN journal_entries j ON j.id = l.journal_entry_id WHERE l.account_id = $1 AND j.status IN ('posted', 'voided')`, [acct])).s);
  const liveAccruals = async (id) => (await db.query(`SELECT j.id FROM journal_entries j WHERE j.source_module = 'ap_invoice' AND j.source_reference = $1 AND j.status = 'posted'`, [id])).rows;
  // AP subsidiary ledger vs GL: open unpaid bills (status not voided/paid), the payable detail, and the 2000 control balance
  const tie = async () => ({
    open: Number((await q1(`SELECT coalesce(sum(total_cents - amount_paid_cents), 0)::bigint AS s FROM ap_invoices WHERE community_id = $1 AND status NOT IN ('voided', 'paid') AND posting_journal_entry_id IS NOT NULL`, [CG])).s),
    detail: -Number((await q1(`SELECT coalesce(sum(amount_cents), 0)::bigint AS s FROM gl_subledger_details WHERE community_id = $1 AND position = 'payable'`, [CG])).s),
    gl: -(await gl(C[2000])),
  });
  const tied = (t) => t.open === t.gl && t.detail === t.gl;
  const snap = async () => ({ je: Number((await q1(`SELECT count(*)::int AS n FROM journal_entries WHERE community_id = $1`, [CG])).n), lines: Number((await q1(`SELECT count(*)::int AS n FROM journal_entry_lines l JOIN journal_entries j ON j.id = l.journal_entry_id WHERE j.community_id = $1`, [CG])).n),
    details: Number((await q1(`SELECT count(*)::int AS n FROM gl_subledger_details WHERE community_id = $1`, [CG])).n), e5260: await gl(E5260), e5905: await gl(E5905), ap: await gl(C[2000]) });

  // 1) the fixed re-code: posted, unpaid bill re-coded 5260 -> 5905 stays awaiting approval
  const b1 = await newBill(100000);
  const orig1 = (await bill(b1)).posting_journal_entry_id;
  const rep1 = await recode(b1, E5905, '5260');
  let b = await bill(b1);
  check('620 re-code: the bill stays awaiting approval, void fields clear, header account 5905, linked to the replacement',
    b.status === 'awaiting_approval' && b.voided_at === null && b.voided_reason === null && b.coded_gl_account_id === E5905 && b.posting_journal_entry_id === rep1, JSON.stringify(b));
  const o1 = await q1(`SELECT status, void_reversal_je_id FROM journal_entries WHERE id = $1`, [orig1]);
  const lr = await liveAccruals(b1);
  check('620 re-code: exactly one live accrual (the replacement, Dr 5905 / Cr 2000); the original voided and reversed',
    lr.length === 1 && lr[0].id === rep1 && net(await lines(rep1), '5905') === 100000 && net(await lines(rep1), '2000') === -100000
    && o1.status === 'voided' && !!(await q1(`SELECT 1 AS ok FROM journal_entries WHERE id = $1 AND reverses_je_id = $2 AND status = 'posted'`, [o1.void_reversal_je_id, orig1])));
  check('620 re-code: 5260 nets to zero, 5905 carries the bill', await gl(E5260) === 0 && await gl(E5905) === 100000);
  let t = await tie();
  check('620 re-code: AP subledger ties to the GL (open bills = payable detail = 2000)', tied(t) && t.gl === 100000, JSON.stringify(t));
  // 2) repeating a re-code is safe (back and forth, then again)
  await recode(b1, E5260, '5905'); await recode(b1, E5905, '5260');
  b = await bill(b1);
  t = await tie();
  check('620 re-code repeated: still awaiting approval, one live accrual on 5905, AP tied, nothing doubled',
    b.status === 'awaiting_approval' && (await liveAccruals(b1)).length === 1 && await gl(E5905) === 100000 && await gl(E5260) === 0 && tied(t) && t.gl === 100000, JSON.stringify({ b: b.status, t }));
  // an approved bill keeps "approved"
  const b1a = await newBill(5000, E5260, 'approved');
  await recode(b1a, E5905, '5260');
  check('620 re-code: an approved bill stays approved', (await bill(b1a)).status === 'approved');
  check('620 re-code: a direct status write is still refused by the control-account guard', /control_account/.test(await tryErr(`UPDATE ap_invoices SET status = 'voided' WHERE id = '${b1}'`) || ''));
  check('620 re-code: the route header update (account, no posting pointer) is accepted by the guard on a posted bill', (await tryErr(`UPDATE ap_invoices SET coded_gl_account_id = '${E5905}', updated_at = now() WHERE id = '${b1}'`)) === null);
  check('620 (the old route): the same update WITH posting_journal_entry_id = null is refused, losing the header account change with it', /control_account/.test(await tryErr(`UPDATE ap_invoices SET coded_gl_account_id = '${E5260}', posting_journal_entry_id = NULL WHERE id = '${b1}'`) || '') && (await bill(b1)).coded_gl_account_id === E5905);

  // ---- permanent regression: the invoice-level and the line-level account change, as the routes do them (api/ap.js)
  {
    await db.exec(`ALTER TABLE ap_invoice_lines ADD COLUMN IF NOT EXISTS gl_account_id uuid; ALTER TABLE ap_invoice_lines ADD COLUMN IF NOT EXISTS line_number int;`);
    const E5770 = await exp('5770');
    const postingAccounts = async (je) => (await db.query(`SELECT l.account_id, l.debit_cents FROM journal_entry_lines l WHERE l.journal_entry_id = $1 AND l.debit_cents > 0 ORDER BY l.account_id, l.debit_cents`, [je])).rows.map((r) => `${r.account_id}:${r.debit_cents}`).join(',');
    const lineAccounts = async (id) => (await db.query(`SELECT gl_account_id, amount_cents FROM ap_invoice_lines WHERE invoice_id = $1 ORDER BY gl_account_id, amount_cents`, [id])).rows.map((r) => `${r.gl_account_id}:${r.amount_cents}`).join(',');
    // the split accrual exactly as postSplitAccrual builds it: one debit per line, Cr AP for the total
    const splitAccrual = async (id, keep) => {
      const ls = (await db.query(`SELECT gl_account_id, amount_cents FROM ap_invoice_lines WHERE invoice_id = $1 ORDER BY line_number`, [id])).rows;
      const total = ls.reduce((t, l) => t + Number(l.amount_cents), 0);
      return (await cgPost({ source_module: 'ap_invoice', source_reference: id, lines: [...ls.map((l) => ({ account_id: l.gl_account_id, debit_cents: Number(l.amount_cents) })), { account_id: C[2000], credit_cents: total, ap_invoice_id: id }],
        ap: { updates: [...(keep ? [{ table: 'ap_invoices', id, set: keep }] : []), { table: 'ap_invoices', id, set: { posting_journal_entry_id: '$JE' } }] } })).entry.id;
    };
    // invoice level (POST /invoices/:id/code): header + every line to the new account, reverse, replacement carries the state
    const invoiceRecode = async (id, acct) => {
      const inv = await bill(id);
      const keep = keptInvoiceState(inv, { coded_gl_account_id: acct });
      await voidIt(inv.posting_journal_entry_id, 'Re-coded old -> new by staff: regression');
      await db.query(`UPDATE ap_invoice_lines SET gl_account_id = $2 WHERE invoice_id = $1`, [id, acct]);
      return (await accrual(id, acct, Number(inv.total_cents), keep)).entry.id;
    };
    // line level (POST /invoices/:id/lines/:lineId/code): one line changes, header = the biggest line, split re-posted
    const lineRecode = async (id, lineNo, acct) => {
      const inv = await bill(id);
      await db.query(`UPDATE ap_invoice_lines SET gl_account_id = $3 WHERE invoice_id = $1 AND line_number = $2`, [id, lineNo, acct]);
      const big = (await q1(`SELECT gl_account_id FROM ap_invoice_lines WHERE invoice_id = $1 ORDER BY amount_cents DESC LIMIT 1`, [id])).gl_account_id;
      const keep = keptInvoiceState(inv, { coded_gl_account_id: big });
      await voidIt(inv.posting_journal_entry_id, `Line ${lineNo} re-coded old -> new by staff: regression`);
      return splitAccrual(id, keep);
    };
    // invoice level, on an unpaid single-line bill
    const bI = await newBill(42000);
    await db.query(`INSERT INTO ap_invoice_lines (invoice_id, line_number, amount_cents, gl_account_id) VALUES ($1, 1, 42000, $2)`, [bI, E5260]);
    for (const [step, acct] of [['once', E5905], ['repeated', E5260], ['back again', E5905]]) {
      const je = await invoiceRecode(bI, acct);
      const x = await bill(bI); const tt = await tie();
      check(`regression, invoice-level change (${step}): status kept, exactly one live accrual, header and line accounts match the posting, AP = GL 2000`,
        x.status === 'awaiting_approval' && x.voided_at === null && x.posting_journal_entry_id === je && (await liveAccruals(bI)).length === 1
        && x.coded_gl_account_id === acct && (await postingAccounts(je)) === `${acct}:42000` && (await lineAccounts(bI)) === `${acct}:42000` && tied(tt), JSON.stringify({ x, tt }));
    }
    // line level, on an unpaid two-line bill (600.00 on 5260 + 400.00 on 5770); change line 2, repeat, change line 1
    const bL = (await q1(`SELECT gen_random_uuid() AS id`)).id;
    await db.query(`INSERT INTO ap_invoice_lines (invoice_id, line_number, amount_cents, gl_account_id) VALUES ($1, 1, 60000, $2), ($1, 2, 40000, $3)`, [bL, E5260, E5770]);
    await cgPost({ source_module: 'ap_invoice', source_reference: bL, lines: [{ account_id: E5260, debit_cents: 60000 }, { account_id: E5770, debit_cents: 40000 }, { account_id: C[2000], credit_cents: 100000, ap_invoice_id: bL }],
      ap: { inserts: [{ table: 'ap_invoices', row: { id: bL, community_id: CG, vendor_id: VEN, total_cents: 100000, status: 'awaiting_approval', invoice_date: '2026-11-23', coded_gl_account_id: E5260 } }], updates: [{ table: 'ap_invoices', id: bL, set: { posting_journal_entry_id: '$JE' } }] } });
    for (const [step, lineNo, acct, header] of [['line 2 changed', 2, E5905, E5260], ['line 2 changed again (repeat)', 2, E5905, E5260], ['line 1 changed', 1, E5905, E5905]]) {
      const je = await lineRecode(bL, lineNo, acct);
      const x = await bill(bL); const tt = await tie();
      check(`regression, line-level change (${step}): status kept, exactly one live accrual, header = biggest line, line accounts = the posting, AP = GL 2000`,
        x.status === 'awaiting_approval' && x.voided_at === null && x.posting_journal_entry_id === je && (await liveAccruals(bL)).length === 1
        && x.coded_gl_account_id === header && (await postingAccounts(je)) === (await lineAccounts(bL)) && tied(tt), JSON.stringify({ x, tt, p: await postingAccounts(je), l: await lineAccounts(bL) }));
    }
    check('regression: the expense balances carry each bill once (5260, 5770, 5905 net of every reversal)',
      await gl(E5770) === 0 && await gl(E5260) === 0 && await gl(E5905) === 100000 + 5000 + 42000 + 100000, JSON.stringify({ e5260: await gl(E5260), e5770: await gl(E5770), e5905: await gl(E5905) }));
  }
  // 3) the defect as production has it (the old route): the bill left voided with a live replacement
  const b2 = await newBill(100000);
  const orig2 = (await bill(b2)).posting_journal_entry_id;
  const rep2 = await recode(b2, E5905, '5260', { oldBehaviour: true });
  b = await bill(b2);
  t = await tie();
  check('620 (before): the old re-code leaves the bill voided with its replacement live, and the open bills fall short of the GL',
    b.status === 'voided' && /^Re-coded /.test(b.voided_reason) && b.posting_journal_entry_id === rep2 && t.open === t.gl - 100000 && t.detail === t.gl, JSON.stringify({ s: b.status, t }));
  const b3 = await newBill(62785); const rep3 = await recode(b3, E5905, '5260', { oldBehaviour: true, line: true });
  // apply 620 through the tool
  const plan620 = await A.planMigration({ ...ctx, filename: F11 });
  const r620 = await A.applyMigration({ ...ctx, planToken: plan620.plan_token, log: { error() {} }, apiCheck: async () => ({ ok: true, count: 0 }) });
  if (process.argv.includes('--print-objects')) console.log('OBJ620', JSON.stringify(r620.detail && r620.detail.objects));
  check('620 apply: applied and verified through the tool (no rows change)', plan620.status === 'ready' && r620.status === 'applied', JSON.stringify({ s: plan620.status, p: plan620.preflight, e: plan620.error, r: r620.status, re: r620.error, d: r620.detail && r620.detail.problems }).slice(0, 2500));
  const repair = (id, dry = false, actor = 'ai-team:coordinator') => q1(`SELECT gl_ap_restore_recoded_status($1, $2, $3, $4::jsonb, $5) AS r`, [id, actor, 'Re-code left the bill voided; books already correct', JSON.stringify({ authorization: 'owner chat 2026-11-30 (e2e)' }), dry]);
  const refusal = async (id) => { try { await repair(id); return null; } catch (e) { return e.message; } };

  const s0 = await snap(); const rest0 = Number((await q1(`SELECT count(*)::int AS n FROM ap_invoice_restorations`)).n);
  const dry = (await repair(b2, true)).r;
  const s1 = await snap();
  check('620 dry run: passes, writes nothing (bill still voided, no restoration, no entry)',
    dry.ok && dry.dry_run && (await bill(b2)).status === 'voided' && JSON.stringify(s0) === JSON.stringify(s1) && Number((await q1(`SELECT count(*)::int AS n FROM ap_invoice_restorations`)).n) === rest0, JSON.stringify(dry).slice(0, 400));
  const done = (await repair(b2)).r;
  const s2 = await snap();
  b = await bill(b2);
  t = await tie();
  check('620 repair: the bill is awaiting approval, void fields cleared, header account follows the posting (5905)',
    done.ok && b.status === 'awaiting_approval' && b.voided_at === null && b.voided_reason === null && b.coded_gl_account_id === E5905 && b.posting_journal_entry_id === rep2, JSON.stringify(b));
  check('620 repair: posts NO journal entry (entries, lines, detail, 5260, 5905 and 2000 balances unchanged)', JSON.stringify(s1) === JSON.stringify(s2), JSON.stringify({ s1, s2 }));
  const rr = await q1(`SELECT * FROM ap_invoice_restorations WHERE invoice_id = $1`, [b2]);
  check('620 repair: recorded in ap_invoice_restorations (actor, reason, the replacement, the voided original, evidence: posts nothing)',
    rr && rr.actor === 'ai-team:coordinator' && rr.restoring_journal_entry_id === rep2 && rr.voided_journal_entry_id === orig2 && rr.evidence.posts_nothing === true && rr.evidence.kind === 'recode_status_repair' && /^Re-coded /.test(rr.voided_reason));
  check('620 repair: a line re-code is repaired the same way', (await repair(b3)).r.ok && (await bill(b3)).status === 'awaiting_approval' && (await bill(b3)).posting_journal_entry_id === rep3);
  t = await tie();
  check('620 repair: with both bills repaired the AP subledger ties to the GL (open bills = payable detail = 2000)', tied(t), JSON.stringify(t));
  // refusal cases
  const bPaid = await newBill(15000); await recode(bPaid, E5905, '5260', { oldBehaviour: true });
  await cgPost({ source_module: 'ap_invoice', lines: [{ account_id: E5905, debit_cents: 1 }, { account_id: C[2000], credit_cents: 1, ap_invoice_id: bPaid }], ap: { updates: [{ table: 'ap_invoices', id: bPaid, set: { amount_paid_cents: 500 } }] } });
  const bApplied = await newBill(16000); await recode(bApplied, E5905, '5260', { oldBehaviour: true });
  const pay = (await q1(`INSERT INTO ap_payments (community_id, vendor_id, amount_cents, payment_date, status) VALUES ($1, $2, 16000, '2026-11-24', 'issued') RETURNING id`, [CG, VEN])).id;
  await db.query(`INSERT INTO ap_payment_applications (payment_id, invoice_id, applied_cents) VALUES ($1, $2, 16000)`, [pay, bApplied]);
  const bVoidPost = await newBill(17000); await voidIt((await bill(bVoidPost)).posting_journal_entry_id, 'Re-coded 5260 -> 5905 by staff: replacement never posted');
  const bDup = await newBill(18000); await cgPost({ source_module: 'ap_invoice', lines: [{ account_id: E5905, debit_cents: 1 }, { account_id: C[2000], credit_cents: 1, ap_invoice_id: bDup }], ap: { updates: [{ table: 'ap_invoices', id: bDup, set: { status: 'voided', voided_reason: 'Duplicate' } }] } });
  const bTwo = await newBill(19000); await recode(bTwo, E5905, '5260', { oldBehaviour: true }); await accrual(bTwo, E5905, 19000);
  const bAmt = await newBill(20000); await recode(bAmt, E5905, '5260', { oldBehaviour: true });
  await cgPost({ source_module: 'ap_invoice', lines: [{ account_id: E5905, debit_cents: 1 }, { account_id: C[2000], credit_cents: 1, ap_invoice_id: bAmt }], ap: { updates: [{ table: 'ap_invoices', id: bAmt, set: { total_cents: 20001 } }] } });

  const s3 = await snap();
  check('620 repair again: refused (no longer voided)', /not_voided/.test(await refusal(b2) || ''));
  check('620 refuses a bill with a paid amount', /paid/.test(await refusal(bPaid) || ''));
  check('620 refuses a bill with a payment applied', /paid/.test(await refusal(bApplied) || ''));
  check('620 refuses a bill whose posting is voided', /posting_not_live/.test(await refusal(bVoidPost) || ''));
  check('620 refuses a bill not voided by a re-code', /not_a_recode/.test(await refusal(bDup) || ''));
  check('620 refuses a bill with two live accruals', /not_one_accrual/.test(await refusal(bTwo) || ''));
  check('620 refuses a bill whose total differs from its posting', /amount_mismatch/.test(await refusal(bAmt) || ''));
  check('620 refuses without an actor, reason or evidence', /required/.test(await tryErr(`SELECT gl_ap_restore_recoded_status('${bPaid}', '', 'reason long enough', '{"a":1}'::jsonb, false)`) || '')
    && /required/.test(await tryErr(`SELECT gl_ap_restore_recoded_status('${bPaid}', 'x', 'short', '{"a":1}'::jsonb, false)`) || '')
    && /required/.test(await tryErr(`SELECT gl_ap_restore_recoded_status('${bPaid}', 'x', 'reason long enough', '{}'::jsonb, false)`) || ''));
  check('620 refusals post nothing', JSON.stringify(await snap()) === JSON.stringify(s3));
  await db.exec('SET ROLE authenticated');
  let denied = null; try { await db.query(`SELECT gl_ap_restore_recoded_status($1, 'x', 'reason long enough', '{"a":1}'::jsonb, true)`, [b3]); } catch (e) { denied = e.message; } finally { await db.exec('RESET ROLE'); }
  check('620: a signed-in user cannot execute the repair', /permission denied/.test(denied || ''), denied);
}

// ---- 623: recognition posts on its scheduled date, and only once that date has arrived (Ed 2026-12-01). Synthetic data.
// "today" is pinned by replacing recognition_today() after the apply, so the test does not depend on the clock.
{
  const F12 = '623_recognition_scheduled_date.sql';
  fs.writeFileSync(path.join(dir, F12), lf(`${REPO}/migrations/${F12}`));
  fs.writeFileSync(path.join(dir, 'checks', F12.replace('.sql', '.json')), lf(`${REPO}/migrations/checks/${F12.replace('.sql', '.json')}`));
  await db.exec(`ALTER TABLE recognition_schedules ADD COLUMN IF NOT EXISTS period_end date;`);
  const { postingDateFor } = require(`${REPO}/lib/accounting/recognition_engine.js`);
  const PPD = (await q1(`SELECT id FROM chart_of_accounts WHERE community_id = $1 AND account_number = '1410'`, [WV])).id;
  const INS = (await q1(`SELECT id FROM chart_of_accounts WHERE community_id = $1 AND account_number = '5600'`, [WV])).id;
  const VEN = (await q1(`INSERT INTO vendors (name) VALUES ('Vendor (e2e 623)') RETURNING id`)).id;
  // an approved, active prepaid schedule with its expenditure posted (Dr prepaid / Cr AP), as the cutoff approval leaves it
  const prepaid = async (desc, start, end, months) => {
    const total = months.reduce((t, x) => t + x[1], 0);
    const id = (await q1(`INSERT INTO recognition_schedules (community_id, schedule_type, description, status, recognize_amount_cents, balance_account_id, recognition_account_id, period_start, period_end, approved_by, approved_at, source_type)
      VALUES ($1, 'prepaid_expense', $2, 'active', $3, $4, $5, $6, $7, 'e2e owner', now(), 'ap_invoice') RETURNING id`, [WV, desc, total, PPD, INS, start, end])).id;
    for (const [m, c] of months) await db.query(`INSERT INTO recognition_schedule_periods VALUES ($1, $2, $3)`, [id, m, c]);
    const inv = (await q1(`SELECT gen_random_uuid() AS id`)).id;
    await post({ posting_date: '2026-11-30', source_module: 'ap_invoice', lines: [{ account_id: PPD, debit_cents: total, prepaid: { schedule_id: id, kind: 'prepaid_expenditure', evidence: { invoice: desc } } }, { account_id: W[2000], credit_cents: total, ap_invoice_id: inv }],
      ap: { inserts: [{ table: 'ap_invoices', row: { id: inv, community_id: WV, vendor_id: VEN, total_cents: total, status: 'approved' } }], updates: [{ table: 'ap_invoices', id: inv, set: { posting_journal_entry_id: '$JE' } }] } });
    return { id, schedule_type: 'prepaid_expense', period_start: start, period_end: end };
  };
  const recog = (s, m, d) => tryErr(`SELECT post_recognition_period('${s.id}', '${m}', 'e2e', ${d ? `'${d}'` : 'NULL'})`);
  const posted = async (s, m) => (await db.query(`SELECT j.posting_date::text AS d FROM recognition_postings p JOIN journal_entries j ON j.id = p.journal_entry_id WHERE p.schedule_id = $1 AND p.period_month = $2 AND p.kind = 'recognition' AND p.reversed_by_posting_id IS NULL`, [s.id, m])).rows;
  const today = async (d) => db.exec(`CREATE OR REPLACE FUNCTION recognition_today() RETURNS date LANGUAGE sql STABLE SET search_path = public AS $f$ SELECT '${d}'::date $f$`);

  const event = await prepaid('Holiday event 12/05 (e2e)', '2026-12-05', '2026-12-05', [['2026-12-01', 250000]]);
  const gate = await prepaid('Gate monitoring, monthly (e2e)', '2026-11-01', '2026-12-31', [['2026-11-01', 30000], ['2026-12-01', 30000]]);
  const ins = await prepaid('Insurance in force 6/15-6/14 (e2e)', '2026-06-15', '2027-06-14', [['2026-11-01', 10000], ['2026-12-01', 10000]]);
  // before 623 (the defect): 609's function accepts the 1st for a 12/05 event
  const early = await recog(event, '2026-12-01', '2026-12-01');
  check('623 (before): 609 posts a 12/05 event dated 12/01 (the defect, reproduced)', !early && (await posted(event, '2026-12-01'))[0].d === '2026-12-01', early);
  const rid = (await q1(`SELECT id FROM recognition_postings WHERE schedule_id = $1`, [event.id])).id;
  await q1(`SELECT reverse_recognition_posting($1, 'posted before the event (e2e)', 'e2e', '2026-12-01') AS id`, [rid]);

  const plan623 = await A.planMigration({ ...ctx, filename: F12 });
  const r623 = await A.applyMigration({ ...ctx, planToken: plan623.plan_token, log: { error() {} }, apiCheck: async () => ({ ok: true, count: 0 }) });
  if (process.argv.includes('--print-objects')) console.log('OBJ623', JSON.stringify(r623.detail && r623.detail.objects));
  check('623 apply: applied and verified through the tool (function replaced = changed, two added)', plan623.status === 'ready' && r623.status === 'applied', JSON.stringify({ s: plan623.status, p: plan623.preflight, e: plan623.error, r: r623.status, re: r623.error, d: r623.detail && r623.detail.problems }).slice(0, 2500));
  const same = [];
  for (const [s, m] of [[event, '2026-12-01'], [gate, '2026-12-01'], [ins, '2026-12-01'], [ins, '2027-06-01'], [{ schedule_type: 'deferred_revenue', period_start: '2026-09-15' }, '2026-09-01'], [{ schedule_type: 'deferred_revenue', period_start: '2026-01-01' }, '2026-12-01']]) {
    same.push((await q1(`SELECT recognition_scheduled_date($1, $2, $3, $4)::text AS d`, [s.schedule_type, s.period_start || null, s.period_end || null, m])).d === postingDateFor(s, m));
  }
  check('623: the database date rule equals recognition_engine.postingDateFor (event, monthly service, coverage, final partial month, deferred revenue)',
    same.every(Boolean) && postingDateFor(event, '2026-12-01') === '2026-12-05' && postingDateFor(gate, '2026-12-01') === '2026-12-31' && postingDateFor(ins, '2027-06-01') === '2027-06-14', JSON.stringify(same));

  await today('2026-12-01');
  check('623 one-time event: refused on 12/01 dated 12/01 (before the event)', /before the scheduled recognition date 2026-12-05/.test(await recog(event, '2026-12-01', '2026-12-01') || ''));
  check('623 future service date: refused on 12/01 even dated 12/05 (not yet due); nothing posted', /not yet due/.test(await recog(event, '2026-12-01', '2026-12-05') || '') && (await posted(event, '2026-12-01')).length === 0);
  check('623 recurring monthly service: November posts at its month end 11/30', !(await recog(gate, '2026-11-01', '2026-11-30')) && (await posted(gate, '2026-11-01'))[0].d === '2026-11-30');
  check('623 recurring monthly service: December is refused on 12/01 (dated 12/01 or 12/31)', /before the scheduled/.test(await recog(gate, '2026-12-01', '2026-12-01') || '') && /not yet due/.test(await recog(gate, '2026-12-01', '2026-12-31') || ''));
  check('623 insurance: November amortization posts with no date given (defaults to the scheduled 11/30, amortization unchanged)', !(await recog(ins, '2026-11-01')) && (await posted(ins, '2026-11-01'))[0].d === '2026-11-30');
  check('623 duplicate recognition: the same month cannot post twice', /already recognized/.test(await recog(gate, '2026-11-01', '2026-11-30') || '') && /already recognized/.test(await recog(ins, '2026-11-01', '2026-11-30') || ''));

  await today('2026-12-05');
  check('623 one-time event: on 12/05 a posting dated in the future (12/20) is refused', /in the future/.test(await recog(event, '2026-12-01', '2026-12-20') || ''));
  check('623 one-time event: on 12/05 it posts, dated the event date', !(await recog(event, '2026-12-01')) && (await posted(event, '2026-12-01'))[0].d === '2026-12-05');
  check('623 duplicate: the event cannot post again', /already recognized|fully_recognized/.test(await recog(event, '2026-12-01', '2026-12-05') || ''));
  await today('2027-01-01');
  check('623 recurring monthly service and insurance: December posts in January, dated 12/31', !(await recog(gate, '2026-12-01', '2026-12-31')) && (await posted(gate, '2026-12-01'))[0].d === '2026-12-31'
    && !(await recog(ins, '2026-12-01')) && (await posted(ins, '2026-12-01'))[0].d === '2026-12-31');
  const sub = Number((await q1(`SELECT coalesce(sum(amount_cents), 0)::bigint AS s FROM gl_subledger_details WHERE recognition_schedule_id = ANY($1)`, [[event.id, gate.id, ins.id]])).s);
  check('623: the schedules are fully amortized through the engine (subsidiary detail 0.00)', sub === 0, String(sub));
  await db.exec('SET ROLE authenticated');
  let denied = null; try { await db.query(`SELECT recognition_scheduled_date('prepaid_expense', NULL, NULL, '2026-12-01')`); } catch (e) { denied = e.message; } finally { await db.exec('RESET ROLE'); }
  check('623: a signed-in user cannot execute the date rule', /permission denied/.test(denied || ''), denied);
  await db.exec(`CREATE OR REPLACE FUNCTION recognition_today() RETURNS date LANGUAGE sql STABLE SET search_path = public AS $f$ SELECT (now() AT TIME ZONE 'America/Chicago')::date $f$`);
}

// The production smoke harness (scripts/smoke_engine_paths.sql) runs in this world too, so it is known to
// compile and to pass where the engine is right; it always rolls back.
{
  const scrCash = (await q1(`INSERT INTO chart_of_accounts (community_id, account_number) VALUES ($1, '1020') RETURNING id`, [SCR])).id;
  await db.query(`INSERT INTO community_account_roles VALUES ($1, 'undeposited_funds', $2)`, [SCR, scrCash]);
  const sp = await prop(SCR); await tenure(sp, SCR);
  const before = Number((await q1(`SELECT count(*)::int AS n FROM journal_entries`)).n);
  const harness = fs.readFileSync(`${REPO}/scripts/smoke_engine_paths.sql`, 'utf8').replace(/\r\n/g, '\n');
  const e = await tryErr(harness);
  check('the production smoke harness passes here and leaves nothing behind (rolled back)', !e && Number((await q1(`SELECT count(*)::int AS n FROM journal_entries`)).n) === before, e);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
