#!/usr/bin/env node
// Statement batches in real Postgres (PGlite): migrations 629 + 653 on a minimal stub. Ed 2026-12-04: "permanently track
// each property by batch, preserve its exact issued statement, track printing and mailing separately, and prevent
// duplicate inclusion in subsequent batches." Synthetic data only.
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const body = (f) => fs.readFileSync(path.join(ROOT, 'migrations', f), 'utf8').replace(/^\s*BEGIN;\s*$/m, '').replace(/^\s*COMMIT;\s*$/m, '');
const STUB = `
CREATE TYPE work_provenance AS ENUM ('teammate_independent', 'teammate_with_human_approval', 'claude_code_assisted', 'claude_code_direct', 'unknown_external_to_pipeline');
CREATE SCHEMA storage; CREATE TABLE storage.buckets (id text PRIMARY KEY, name text, public boolean);
CREATE ROLE service_role;
CREATE TABLE communities (id uuid PRIMARY KEY);
CREATE TABLE properties (id uuid PRIMARY KEY, street_address text);
CREATE TABLE user_profiles (id uuid PRIMARY KEY, email text, is_active boolean);
CREATE TABLE property_ownerships (property_id uuid, contact_id uuid);
CREATE TABLE accounting_runs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), community_id uuid, prepared_by text, status text, approved_by text, preview jsonb DEFAULT '{}', result jsonb);
CREATE TABLE email_messages (id uuid PRIMARY KEY, resolved_property_id uuid, subject text, body_full text, body_preview text);
CREATE TABLE audit_events (id uuid PRIMARY KEY, entity_id text, field text, action text, actor_persona text, reason text, new_value jsonb, evidence jsonb);
`;
const C = '00000000-0000-4000-8000-0000000000c1';
const P1 = '00000000-0000-4000-8000-0000000000a1'; const P2 = '00000000-0000-4000-8000-0000000000a2';
const OWNER = '00000000-0000-4000-8000-0000000000e1';
const SHA = 'a'.repeat(64);
let pass = 0, fail = 0;
const ok = (name, cond, info) => { if (cond) { pass++; console.log('  ✓ ' + name); } else { fail++; console.log('  ✗ ' + name + (info ? ' :: ' + info : '')); } };
async function refused(db, q, params, re) { try { await db.query(q, params); return false; } catch (e) { return re ? re.test(e.message) : true; } }

(async () => {
  let PGlite;
  try { ({ PGlite } = await import('@electric-sql/pglite')); } catch (e) { console.log('  ✗ PGlite is not installed (npm install).'); process.exit(1); }
  const db = new PGlite();
  await db.exec(STUB);
  await db.exec(`CREATE OR REPLACE FUNCTION statement_run_owner_email() RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT 'owner@example.test'::text $$;`);
  for (const f of ['629_statement_runs_holds_and_run_provenance.sql', '653_statement_batches.sql', '653_statement_batches.sql']) {
    try { await db.exec(body(f)); ok(`migration ${f.slice(0, 3)} applies (and re-applies)`, true); } catch (e) { ok(`migration ${f.slice(0, 3)} applies`, false, e.message); process.exit(1); }
  }
  await db.exec(`CREATE OR REPLACE FUNCTION statement_run_owner_email() RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT 'owner@example.test'::text $$;`);
  await db.exec(`INSERT INTO communities VALUES ('${C}'); INSERT INTO user_profiles VALUES ('${OWNER}', 'owner@example.test', true);`);
  const newRun = async (batch) => (await db.query(`INSERT INTO statement_runs (community_id, fiscal_year, mode, balance_cutoff, requested_by, executor, batch_number) VALUES ($1, 2027, 'final', '2026-12-01', 'owner@example.test', 'x', $2) RETURNING id`, [C, batch])).rows[0].id;
  const building = (id) => db.query(`UPDATE statement_runs SET status = 'building' WHERE id = $1`, [id]);
  const built = (id) => db.query(`UPDATE statement_runs SET status = 'built', built_at = now(), summary = '{}', files = '{}', manifest_sha256 = $2 WHERE id = $1`, [id, SHA]);
  const lot = (run, p, batch, status = 'issued') => db.query(`INSERT INTO statement_run_lots (run_id, community_id, fiscal_year, batch_number, property_id, status, seq, pdf_first_page, pdf_last_page) VALUES ($1, $2, 2027, $3, $4, $5, 0, 1, 1)`, [run, C, batch, p, status]);

  const r1 = await newRun(1);
  ok('lots are recorded only while the run is building', await refused(db, `INSERT INTO statement_run_lots (run_id, community_id, fiscal_year, batch_number, property_id, status, seq, pdf_first_page, pdf_last_page) VALUES ($1, $2, 2027, 1, $3, 'issued', 0, 1, 1)`, [r1, C, P1], /while it is building/));
  await building(r1);
  ok('a lot must carry its run\'s batch', await refused(db, `INSERT INTO statement_run_lots (run_id, community_id, fiscal_year, batch_number, property_id, status, seq, pdf_first_page, pdf_last_page) VALUES ($1, $2, 2027, 2, $3, 'issued', 0, 1, 1)`, [r1, C, P1], /must be the run's/));
  await lot(r1, P1, 1);
  await built(r1);
  ok('a second open run of the SAME batch is refused', await refused(db, `INSERT INTO statement_runs (community_id, fiscal_year, mode, balance_cutoff, requested_by, executor, batch_number) VALUES ($1, 2027, 'final', '2026-12-01', 'owner@example.test', 'x', 1)`, [C], /uq_statement_runs_one_open_final_batch|duplicate key/));
  await db.query(`UPDATE statement_runs SET status = 'approved', approved_by_user_id = $2, approved_by_email = 'owner@example.test', approved_manifest_sha256 = $3 WHERE id = $1`, [r1, OWNER, SHA]);
  ok('the owner approves batch 1', (await db.query(`SELECT status FROM statement_runs WHERE id = $1`, [r1])).rows[0].status === 'approved');
  const r2 = await newRun(2);
  ok('batch 2 opens beside the approved batch 1', !!r2);
  await building(r2);
  ok('a lot issued in batch 1 cannot be issued again in batch 2', await refused(db, `INSERT INTO statement_run_lots (run_id, community_id, fiscal_year, batch_number, property_id, status, seq, pdf_first_page, pdf_last_page) VALUES ($1, $2, 2027, 2, $3, 'issued', 0, 1, 1)`, [r2, C, P1], /uq_statement_run_lots_issued_once|duplicate key/));
  await lot(r2, P1, 2, 'held').catch(() => {});
  ok('the same lot may be recorded as held in a later batch (history), just never issued twice', (await db.query(`SELECT count(*)::int n FROM statement_run_lots WHERE property_id = $1`, [P1])).rows[0].n === 2);
  await lot(r2, P2, 2);
  ok('lots of an approved run are never retired', await refused(db, `UPDATE statement_run_lots SET active = false WHERE run_id = $1`, [r1], /not retired/));
  ok('a recorded lot never changes', await refused(db, `UPDATE statement_run_lots SET seq = 5 WHERE run_id = $1`, [r1], /never changes/));
  ok('a recorded lot is never deleted', await refused(db, `DELETE FROM statement_run_lots WHERE run_id = $1`, [r1], /never deleted/));
  await db.query(`UPDATE statement_runs SET status = 'failed', error = 'test failure' WHERE id = $1`, [r2]);
  const retired = (await db.query(`SELECT bool_and(NOT active) AS all_retired, bool_and(retired_at IS NOT NULL) AS stamped FROM statement_run_lots WHERE run_id = $1`, [r2])).rows[0];
  ok('a failed run retires its lots (freed for the next batch)', retired.all_retired && retired.stamped);
  ok('a retired lot stays retired', await refused(db, `UPDATE statement_run_lots SET active = true, retired_at = null WHERE run_id = $1`, [r2], /stays retired/));
  const r3 = await newRun(2); await building(r3); await lot(r3, P2, 2);
  ok('the freed lot is issued in the rebuilt batch 2', (await db.query(`SELECT count(*)::int n FROM statement_run_lots WHERE property_id = $1 AND active AND status = 'issued'`, [P2])).rows[0].n === 1);
  ok('the batch number never changes', await refused(db, `UPDATE statement_runs SET batch_number = 7 WHERE id = $1`, [r3], /batch number never changes/));

  ok('printing is refused before the run is released', await refused(db, `UPDATE statement_runs SET printed_at = now(), printed_by = 'staff@example.test' WHERE id = $1`, [r1], /released for mailing is printed|printed_shape/));
  await db.query(`UPDATE statement_runs SET status = 'released', released_by = 'staff@example.test' WHERE id = $1`, [r1]);
  ok('mailing is refused before printing', await refused(db, `UPDATE statement_runs SET mailed_at = now(), mailed_by = 'staff@example.test' WHERE id = $1`, [r1], /printing before mailing|mailed_shape/));
  ok('printing names a person or carries a provenance', await refused(db, `UPDATE statement_runs SET printed_at = now(), printed_by = 'Martha' WHERE id = $1`, [r1], /signed-in person or carries a provenance/));
  await db.query(`UPDATE statement_runs SET printed_at = now(), printed_by = 'staff@example.test', print_note = 'office printer' WHERE id = $1`, [r1]);
  ok('printing is recorded once', await refused(db, `UPDATE statement_runs SET print_note = 'changed' WHERE id = $1`, [r1], /recorded once/));
  await db.query(`UPDATE statement_runs SET mailed_at = now(), mailed_by = 'Amanda (AI COO)', mailed_provenance = 'teammate_independent' WHERE id = $1`, [r1]);
  const h = (await db.query(`SELECT batch_number, lot_status, run_status, printed_by, mailed_by FROM v_statement_lot_history WHERE property_id = $1 ORDER BY batch_number`, [P1])).rows;
  ok('each property\'s history by batch shows issue, print and mail', h.length === 2 && h[0].batch_number === 1 && h[0].lot_status === 'issued' && h[0].printed_by === 'staff@example.test' && h[0].mailed_by === 'Amanda (AI COO)' && h[1].lot_status === 'held', JSON.stringify(h));
  ok('mailing is recorded once', await refused(db, `UPDATE statement_runs SET mailed_by = 'someone@example.test' WHERE id = $1`, [r1], /recorded once/));
  // Approval of a batch: only a hold change on the batch's own lots after the build forces a rebuild.
  const P3 = '00000000-0000-4000-8000-0000000000a3';
  await db.exec(`INSERT INTO properties VALUES ('${P1}', '1 Test Way'), ('${P2}', '2 Test Way'), ('${P3}', '3 Test Way');`);
  const batchRun = async (n) => (await db.query(`INSERT INTO statement_runs (community_id, fiscal_year, mode, balance_cutoff, requested_by, executor, batch_number, params) VALUES ($1, 2027, 'final', '2026-12-01', 'owner@example.test', 'x', $2, $3) RETURNING id`, [C, n, JSON.stringify({ batch: { number: n, property_ids: [P3] } })])).rows[0].id;
  const hold = async (p) => { await new Promise((r) => setTimeout(r, 25)); return db.query(`INSERT INTO statement_mail_holds (community_id, property_id, account_number, fiscal_year, reason_category, reason, resolution_owner, source, created_by) VALUES ($1, $2, $3, 2027, 'other', 'held for a later batch', 'Kat', 'staff', 'staff@example.test')`, [C, p, p.slice(-3)]); };
  const approve = `UPDATE statement_runs SET status = 'approved', approved_by_user_id = $2, approved_by_email = 'owner@example.test', approved_manifest_sha256 = $3 WHERE id = $1`;
  const rb = await batchRun(5); await building(rb); await built(rb);
  await hold(P2);
  ok('a hold changed on a lot OUTSIDE the batch does not hold up its approval', !(await refused(db, approve, [rb, OWNER, SHA])));
  const rc = await batchRun(6); await building(rc); await built(rc);
  await hold(P3);
  ok('a hold changed on a lot IN the batch after the build requires a rebuild', await refused(db, approve, [rc, OWNER, SHA], /changed after this run was built/));

  // An approved batch that is later superseded keeps its lots issued: they can never be issued again.
  const P4 = '00000000-0000-4000-8000-0000000000a4';
  const rd = await batchRun(7); await building(rd); await lot(rd, P4, 7); await built(rd);
  await db.query(approve, [rd, OWNER, SHA]);
  await db.query(`UPDATE statement_runs SET status = 'superseded' WHERE id = $1`, [rd]);
  const kept = (await db.query(`SELECT bool_and(active) AS a FROM statement_run_lots WHERE run_id = $1`, [rd])).rows[0].a;
  ok('an approved batch keeps its lots issued even if it is later superseded', kept === true);
  ok('lots of an approved batch cannot be retired by hand either', await refused(db, `UPDATE statement_run_lots SET active = false WHERE run_id = $1`, [rd], /approved batch stay issued/));
  const re = await batchRun(8); await building(re);
  ok('so a later batch can never issue that lot again', await refused(db, `INSERT INTO statement_run_lots (run_id, community_id, fiscal_year, batch_number, property_id, status, seq, pdf_first_page, pdf_last_page) VALUES ($1, $2, 2027, 8, $3, 'issued', 0, 1, 1)`, [re, C, P4], /uq_statement_run_lots_issued_once|duplicate key/));

  console.log(`\nstatement batches (db): ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
