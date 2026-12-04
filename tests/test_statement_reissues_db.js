#!/usr/bin/env node
// Reprints and corrected statements (migration 655) in real Postgres (PGlite) on 629 + 653 + 654. Ed 2026-12-04: "Any
// necessary reprint or corrected statement should be separately identified and tracked." Synthetic data only.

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
  for (const f of ['629_statement_runs_holds_and_run_provenance.sql', '653_statement_batches.sql', '654_statement_batch_grants.sql', '655_statement_reissues.sql', '655_statement_reissues.sql']) {
    try { await db.exec(body(f)); ok(`migration ${f.slice(0, 3)} applies (and re-applies)`, true); } catch (e) { ok(`migration ${f.slice(0, 3)} applies`, false, e.message); process.exit(1); }
  }
  await db.exec(`CREATE OR REPLACE FUNCTION statement_run_owner_email() RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT 'owner@example.test'::text $$;`);
  await db.exec(`INSERT INTO communities VALUES ('${C}'); INSERT INTO user_profiles VALUES ('${OWNER}', 'owner@example.test', true);`);
  const newRun = async (batch) => (await db.query(`INSERT INTO statement_runs (community_id, fiscal_year, mode, balance_cutoff, requested_by, executor, batch_number) VALUES ($1, 2027, 'final', '2026-12-01', 'owner@example.test', 'x', $2) RETURNING id`, [C, batch])).rows[0].id;
  const building = (id) => db.query(`UPDATE statement_runs SET status = 'building' WHERE id = $1`, [id]);
  const built = (id) => db.query(`UPDATE statement_runs SET status = 'built', built_at = now(), summary = '{}', files = '{}', manifest_sha256 = $2 WHERE id = $1`, [id, SHA]);
  const lot = (run, p, batch, status = 'issued') => db.query(`INSERT INTO statement_run_lots (run_id, community_id, fiscal_year, batch_number, property_id, status, seq, pdf_first_page, pdf_last_page) VALUES ($1, $2, 2027, $3, $4, $5, 0, 1, 1)`, [run, C, batch, p, status]);
  const reissue = (lotId, kind = 'reprint', p = P1) => db.query(`INSERT INTO statement_reissues (original_lot_id, community_id, fiscal_year, property_id, kind, reason, requested_by) VALUES ($1, $2, 2027, $3, $4, 'returned by the post office, new address', 'staff@example.test') RETURNING id`, [lotId, C, p, kind]);
  const lotId = async (run, p) => (await db.query(`SELECT id FROM statement_run_lots WHERE run_id = $1 AND property_id = $2`, [run, p])).rows[0].id;

  const r1 = await newRun(1);
  await building(r1); await lot(r1, P1, 1); await lot(r1, P2, 1, 'held'); await built(r1);
  const l1 = await lotId(r1, P1); const l2 = await lotId(r1, P2);
  ok('a reissue of a statement whose batch is not approved is refused', await refused(db, `INSERT INTO statement_reissues (original_lot_id, community_id, fiscal_year, property_id, kind, reason, requested_by) VALUES ($1, $2, 2027, $3, 'reprint', 'returned by the post office', 'x')`, [l1, C, P1], /not approved/));
  await db.query(`UPDATE statement_runs SET status = 'approved', approved_by_user_id = $2, approved_by_email = 'owner@example.test', approved_manifest_sha256 = $3 WHERE id = $1`, [r1, OWNER, SHA]);
  ok('a reissue of a HELD lot (no original issued) is refused', await refused(db, `INSERT INTO statement_reissues (original_lot_id, community_id, fiscal_year, property_id, kind, reason, requested_by) VALUES ($1, $2, 2027, $3, 'reprint', 'returned by the post office', 'x')`, [l2, C, P2], /must be an issued/));
  ok('a reissue for a different lot than the original is refused', await refused(db, `INSERT INTO statement_reissues (original_lot_id, community_id, fiscal_year, property_id, kind, reason, requested_by) VALUES ($1, $2, 2027, $3, 'reprint', 'returned by the post office', 'x')`, [l1, C, P2], /must be the original/));
  ok('a reissue needs a real reason', await refused(db, `INSERT INTO statement_reissues (original_lot_id, community_id, fiscal_year, property_id, kind, reason, requested_by) VALUES ($1, $2, 2027, $3, 'reprint', 'x', 'x')`, [l1, C, P1]));
  const x1 = (await reissue(l1)).rows[0].id;
  ok('a reprint of an approved original is recorded', !!x1);
  const x2 = (await reissue(l1, 'corrected')).rows[0].id;
  ok('a corrected statement is recorded separately', !!x2);
  ok('the original stays the ONE issued original for the lot', (await db.query(`SELECT count(*)::int n FROM statement_run_lots WHERE property_id = $1 AND active AND status = 'issued'`, [P1])).rows[0].n === 1);
  ok('mailed before printed is refused', await refused(db, `UPDATE statement_reissues SET mailed_at = now(), mailed_by = 'x' WHERE id = $1`, [x1]));
  await db.query(`UPDATE statement_reissues SET printed_at = now(), printed_by = 'martha@example.test' WHERE id = $1`, [x1]);
  ok('printed is recorded once', await refused(db, `UPDATE statement_reissues SET printed_at = now() + interval '1 day', printed_by = 'y' WHERE id = $1`, [x1], /once/));
  await db.query(`UPDATE statement_reissues SET mailed_at = now(), mailed_by = 'martha@example.test' WHERE id = $1`, [x1]);
  ok('then mailed, recorded once', await refused(db, `UPDATE statement_reissues SET mailed_by = 'z' WHERE id = $1`, [x1], /once/));
  ok('a reprint never names a rebuilding run', await refused(db, `UPDATE statement_reissues SET corrected_run_id = $2 WHERE id = $1`, [x1, r1], /only a corrected/));
  await db.query(`UPDATE statement_reissues SET corrected_run_id = $2 WHERE id = $1`, [x2, r1]);
  ok('a corrected statement names its run once', await refused(db, `UPDATE statement_reissues SET corrected_run_id = NULL WHERE id = $1`, [x2], /once/));
  ok('what a reissue is and why never change', await refused(db, `UPDATE statement_reissues SET reason = 'something else entirely' WHERE id = $1`, [x1], /never change/));
  ok('a reissue is never deleted', await refused(db, `DELETE FROM statement_reissues WHERE id = $1`, [x1], /never deleted/));
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
