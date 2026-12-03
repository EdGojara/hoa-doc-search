// tests/sql/645_disbursement_release_and_hold_e2e.mjs - migration 645 (Ed 2026-12-03, Emma's disbursement protections).
// The REAL migration file runs on a minimal Payables world (the columns 504 / 622 give these tables). Proves:
//   - an INITIATED payment (check run / outgoing ACH) cannot be applied to a bill without a release record, even when the
//     bill is approved (approved_at set): approved and released are separate states;
//   - it can be applied to a bill released for payment, or to opening AP cleared for payment (latest decision wins);
//   - a RECORDED payment (money that already moved) is applied to an unreleased bill, as before;
//   - a bill recorded while ON HOLD returns to on_hold when its payment is voided; any other unapproved bill to
//     awaiting_approval; an approved one to approved (622 unchanged otherwise).
// Postgres 17 (PGlite 0.3.x). Skips without PGlite.
import fs from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let PGlite;
try { ({ PGlite } = await import(process.env.PGLITE_MODULE || '@electric-sql/pglite')); }
catch (_) { console.log('SKIP  645 disbursement release and hold e2e (@electric-sql/pglite not installed)'); process.exit(0); }

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS ', name); } else { fail++; console.log('FAIL ', name, extra); } };
const db = new PGlite();
await db.exec(`
  DO $$ BEGIN CREATE ROLE anon; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
  DO $$ BEGIN CREATE ROLE authenticated; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
  DO $$ BEGIN CREATE ROLE service_role; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
  CREATE TABLE communities (id uuid PRIMARY KEY);
  CREATE TABLE vendors (id uuid PRIMARY KEY);
  CREATE TABLE journal_entries (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), status text, source_module text);
  CREATE TABLE ap_invoices (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), community_id uuid, total_cents bigint NOT NULL, amount_paid_cents bigint NOT NULL DEFAULT 0,
    status text NOT NULL DEFAULT 'awaiting_approval', posting_journal_entry_id uuid, paid_at timestamptz, voided_at timestamptz, voided_reason text,
    approved_at timestamptz, approved_by_user_id uuid);
  CREATE TABLE ap_payments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), status text, payment_activity text, community_id uuid, vendor_id uuid);
  CREATE TABLE ap_payment_applications (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), payment_id uuid, invoice_id uuid, applied_cents bigint);
  CREATE TABLE ap_invoice_approvals (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), invoice_id uuid, action text);
  CREATE TABLE opening_ap_payment_clearances (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), invoice_id uuid, decision text, created_at timestamptz DEFAULT now());
`);
// ---- apply 645 through the SAME tool Ed uses (lib/migrations/apply_one: plan, apply, verify the catalog diff against the
// checks file's declared objects). Attempt a23d3ccd (2026-12-03) failed VERIFY with undeclared objects; this reproduces it.
const require = createRequire(import.meta.url);
const A = require(`${REPO}/lib/migrations/apply_one.js`);
const F = '645_disbursement_release_and_hold.sql';
const lf = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const m622 = lf(`${REPO}/migrations/622_ap_payment_controls.sql`);
const fn622 = m622.slice(m622.indexOf('CREATE OR REPLACE FUNCTION gl_ap_reconcile_invoice'), m622.indexOf('REVOKE ALL ON FUNCTION gl_ap_reconcile_invoice'));
await db.exec(fn622);
// The production tracker shape (apply_one's TRACKER_BOOTSTRAP_SQL), with 504 and 622 recorded as applied.
await db.exec(`CREATE TABLE schema_migrations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), filename text NOT NULL UNIQUE, sha256 text NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now(), applied_by text, duration_ms integer, error text);
  INSERT INTO schema_migrations (filename, sha256) VALUES ('504_opening_ap_payment_clearances.sql', 'x'), ('622_ap_payment_controls.sql', 'y');`);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm645-e2e-'));
fs.mkdirSync(path.join(dir, 'checks'));
fs.writeFileSync(path.join(dir, F), lf(`${REPO}/migrations/${F}`));
fs.writeFileSync(path.join(dir, 'checks', F.replace('.sql', '.json')), lf(`${REPO}/migrations/checks/${F.replace('.sql', '.json')}`));
const client = { query: async (q, params) => {
  if (params) { const r = await db.query(q, params.map((v) => (v && typeof v === 'object' ? JSON.stringify(v) : v))); return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length }; }
  const rs = await db.exec(q); const last = rs[rs.length - 1] || { rows: [] }; return { rows: last.rows, rowCount: last.affectedRows ?? 0 };
} };
const ctx = { client, user: { id: '0e000000-0000-4000-8000-000000000001', email: 'owner@example.test' }, deployedCommit: 'deadbeefcafe', migrationsDir: dir, secret: 'e2e' };
const plan = await A.planMigration({ ...ctx, filename: F });
check('plan: ready, every preflight passes', plan.status === 'ready' && plan.preflight.every((p) => p.ok), JSON.stringify({ status: plan.status, reason: plan.reason, preflight: plan.preflight }).slice(0, 1500));
const applied = await A.applyMigration({ ...ctx, planToken: plan.plan_token, log: { error() {} }, apiCheck: async () => ({ ok: true, count: 0 }) });
if (process.argv.includes('--print-objects')) console.log(JSON.stringify(applied.detail && applied.detail.objects, null, 2));
check('645 applies and VERIFIES through the tool (every added object declared, no rows changed)', applied.status === 'applied',
  JSON.stringify({ status: applied.status, error: applied.error, detail: applied.detail && { problems: applied.detail.problems, row_changes: applied.detail.row_changes, verify: applied.detail.verify } }).slice(0, 3000));
if (applied.status !== 'applied') { console.log(`\n645 disbursement release and hold e2e: ${pass} passed, ${fail} failed (stopped: not applied)`); process.exit(1); }

const q1 = async (s, p) => (await db.query(s, p)).rows[0];
const je = (await q1(`INSERT INTO journal_entries (status, source_module) VALUES ('posted', 'ap_invoice') RETURNING id`)).id;
const bill = async (extra = {}) => (await q1(`INSERT INTO ap_invoices (total_cents, posting_journal_entry_id, status, approved_at) VALUES (10000, $1, $2, $3) RETURNING id`, [je, extra.status || 'awaiting_approval', extra.approved_at || null])).id;
const pay = async (activity) => (await q1(`INSERT INTO ap_payments (status, payment_activity) VALUES ('completed', $1) RETURNING id`, [activity])).id;
const apply = async (p, b) => { try { await db.query(`INSERT INTO ap_payment_applications (payment_id, invoice_id, applied_cents) VALUES ($1, $2, 10000)`, [p, b]); return null; } catch (e) { return e.message; } };

// ---- release
const approvedOnly = await bill({ status: 'approved', approved_at: new Date().toISOString() });
let err = await apply(await pay('initiated'), approvedOnly);
check('an initiated payment is refused on an approved but unreleased bill', /bill_not_released/.test(err || ''), err);
const released = await bill({ status: 'approved', approved_at: new Date().toISOString() });
await db.query(`INSERT INTO ap_invoice_approvals (invoice_id, action) VALUES ($1, 'approved'), ($1, 'released_for_payment')`, [released]);
check('an initiated payment is applied to a released bill', (await apply(await pay('initiated'), released)) === null);
const manager = await bill({ status: 'awaiting_approval' });
await db.query(`INSERT INTO ap_invoice_approvals (invoice_id, action) VALUES ($1, 'approved')`, [manager]);
check('a manager approval alone does not release', /bill_not_released/.test((await apply(await pay('initiated'), manager)) || ''));
const opening = await bill({ status: 'conversion_review' });
await db.query(`INSERT INTO opening_ap_payment_clearances (invoice_id, decision, created_at) VALUES ($1, 'cleared_for_payment', now() - interval '1 day')`, [opening]);
check('opening AP cleared for payment is released', (await apply(await pay('initiated'), opening)) === null);
const reversed = await bill({ status: 'conversion_review' });
await db.query(`INSERT INTO opening_ap_payment_clearances (invoice_id, decision, created_at) VALUES ($1, 'cleared_for_payment', now() - interval '2 day'), ($1, 'held', now() - interval '1 day')`, [reversed]);
check('a later hold decision on opening AP withdraws the clearance', /bill_not_released/.test((await apply(await pay('initiated'), reversed)) || ''));
const onHold = await bill({ status: 'on_hold' });
check('a recorded payment (money already moved) is applied to an unreleased bill on hold', (await apply(await pay('recorded'), onHold)) === null);
err = null; try { await db.query(`UPDATE ap_payment_applications SET payment_id = $1 WHERE invoice_id = $2`, [await pay('initiated'), onHold]); } catch (e) { err = e.message; }
check('re-pointing an application to an initiated payment is refused too', /bill_not_released/.test(err || ''), err);

// ---- the hold is kept
await db.query(`UPDATE ap_invoices SET payment_hold_kept_at = now() WHERE id = $1`, [onHold]);
await db.query(`SELECT gl_ap_reconcile_invoice($1)`, [onHold]);
check('the bill recorded on hold is paid', (await q1(`SELECT status FROM ap_invoices WHERE id = $1`, [onHold])).status === 'paid');
await db.query(`UPDATE ap_payments SET status = 'voided' WHERE id IN (SELECT payment_id FROM ap_payment_applications WHERE invoice_id = $1)`, [onHold]);
await db.query(`SELECT gl_ap_reconcile_invoice($1)`, [onHold]);
check('voiding that payment returns the bill to on_hold (the hold is kept)', (await q1(`SELECT status FROM ap_invoices WHERE id = $1`, [onHold])).status === 'on_hold');

const plain = await bill({ status: 'awaiting_approval' });
await apply(await pay('recorded'), plain);
await db.query(`SELECT gl_ap_reconcile_invoice($1)`, [plain]);
await db.query(`UPDATE ap_payments SET status = 'voided' WHERE id IN (SELECT payment_id FROM ap_payment_applications WHERE invoice_id = $1)`, [plain]);
await db.query(`SELECT gl_ap_reconcile_invoice($1)`, [plain]);
check('an unapproved bill without the marker returns to awaiting_approval (622 unchanged)', (await q1(`SELECT status FROM ap_invoices WHERE id = $1`, [plain])).status === 'awaiting_approval');
await db.query(`SELECT gl_ap_reconcile_invoice($1)`, [released]);
await db.query(`UPDATE ap_payments SET status = 'voided' WHERE id IN (SELECT payment_id FROM ap_payment_applications WHERE invoice_id = $1)`, [released]);
await db.query(`SELECT gl_ap_reconcile_invoice($1)`, [released]);
check('a released bill returns to approved after a void (622 unchanged)', (await q1(`SELECT status FROM ap_invoices WHERE id = $1`, [released])).status === 'approved');

// ---- a vendor payment hold refuses every payment row for that vendor in that association until released
const C1 = 'a0000000-0000-4000-8000-000000000006', C2 = 'a0000000-0000-4000-8000-000000000001', V1 = 'ad000000-0000-4000-8000-0000000000c1', V2 = 'ad000000-0000-4000-8000-0000000000c2';
await db.exec(`INSERT INTO communities VALUES ('${C1}'), ('${C2}'); INSERT INTO vendors VALUES ('${V1}'), ('${V2}');`);
const hold = (await q1(`INSERT INTO ap_vendor_payment_holds (community_id, vendor_id, reason, opened_by) VALUES ($1, $2, 'possible duplicate NRG charge under review', 'ai-team:kat') RETURNING id`, [C1, V1])).id;
const payV = async (c, v, act) => { try { await db.query(`INSERT INTO ap_payments (status, payment_activity, community_id, vendor_id) VALUES ('completed', $1, $2, $3)`, [act, c, v]); return null; } catch (e) { return e.message; } };
check('vendor hold: a recorded payment to the held vendor is refused', /vendor_payment_hold/.test((await payV(C1, V1, 'recorded')) || ''));
check('vendor hold: an initiated payment to the held vendor is refused', /vendor_payment_hold/.test((await payV(C1, V1, 'initiated')) || ''));
check('vendor hold: the same vendor in another association, and another vendor, are unaffected', (await payV(C2, V1, 'recorded')) === null && (await payV(C1, V2, 'recorded')) === null);
err = null; try { await db.query(`DELETE FROM ap_vendor_payment_holds WHERE id = $1`, [hold]); } catch (e) { err = e.message; } check('vendor hold: never deleted', /never deleted/.test(err || ''));
err = null; try { await db.query(`UPDATE ap_vendor_payment_holds SET reason = 'changed the reason here' WHERE id = $1`, [hold]); } catch (e) { err = e.message; } check('vendor hold: only released, never edited', /only by being released/.test(err || ''));
err = null; try { await db.query(`UPDATE ap_vendor_payment_holds SET released_at = now() WHERE id = $1`, [hold]); } catch (e) { err = e.message; } check('vendor hold: a release names who and why', !!err);
await db.query(`UPDATE ap_vendor_payment_holds SET released_at = now(), released_by = 'Ed Gojara', release_reason = 'one charge, not a duplicate' WHERE id = $1`, [hold]);
check('vendor hold: once released, payments are accepted again', (await payV(C1, V1, 'recorded')) === null);

console.log(`\n645 disbursement release and hold e2e: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
