#!/usr/bin/env node
// Withdrawing an approved, unprinted statement run (migration 656) in real Postgres (PGlite) on 629 + 653 + 654 + 655.
// Ed 2026-12-04: the fold test failed after batch 1 was approved; "rebuild 801". Synthetic data only.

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
const OWNER = '00000000-0000-4000-8000-0000000000e1'; const STAFF = '00000000-0000-4000-8000-0000000000e2';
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
  for (const f of ['629_statement_runs_holds_and_run_provenance.sql', '653_statement_batches.sql', '654_statement_batch_grants.sql', '655_statement_reissues.sql', '656_statement_run_withdraw_unprinted.sql', '656_statement_run_withdraw_unprinted.sql']) {
    try { await db.exec(body(f)); ok(`migration ${f.slice(0, 3)} applies (and re-applies)`, true); } catch (e) { ok(`migration ${f.slice(0, 3)} applies`, false, e.message); process.exit(1); }
  }
  await db.exec(`CREATE OR REPLACE FUNCTION statement_run_owner_email() RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT 'owner@example.test'::text $$;`);
  await db.exec(`INSERT INTO communities VALUES ('${C}'); INSERT INTO user_profiles VALUES ('${OWNER}', 'owner@example.test', true); INSERT INTO user_profiles VALUES ('${STAFF}', 'staff@example.test', true);`);
  const newRun = async (batch) => (await db.query(`INSERT INTO statement_runs (community_id, fiscal_year, mode, balance_cutoff, requested_by, executor, batch_number) VALUES ($1, 2027, 'final', '2026-12-01', 'owner@example.test', 'x', $2) RETURNING id`, [C, batch])).rows[0].id;
  const building = (id) => db.query(`UPDATE statement_runs SET status = 'building' WHERE id = $1`, [id]);
  const built = (id) => db.query(`UPDATE statement_runs SET status = 'built', built_at = now(), summary = '{}', files = '{}', manifest_sha256 = $2 WHERE id = $1`, [id, SHA]);
  const lot = (run, p, batch, status = 'issued') => db.query(`INSERT INTO statement_run_lots (run_id, community_id, fiscal_year, batch_number, property_id, status, seq, pdf_first_page, pdf_last_page) VALUES ($1, $2, 2027, $3, $4, $5, 0, 1, 1)`, [run, C, batch, p, status]);
  const reissue = (lotId, kind = 'reprint', p = P1) => db.query(`INSERT INTO statement_reissues (original_lot_id, community_id, fiscal_year, property_id, kind, reason, requested_by) VALUES ($1, $2, 2027, $3, $4, 'returned by the post office, new address', 'staff@example.test') RETURNING id`, [lotId, C, p, kind]);
  const lotId = async (run, p) => (await db.query(`SELECT id FROM statement_run_lots WHERE run_id = $1 AND property_id = $2`, [run, p])).rows[0].id;

  const approve = (id) => db.query(`UPDATE statement_runs SET status = 'approved', approved_by_user_id = $2, approved_by_email = 'owner@example.test', approved_manifest_sha256 = $3 WHERE id = $1`, [id, OWNER, SHA]);
  const withdraw = (id, uid = OWNER, email = 'owner@example.test', reason = 'envelope window shows the account box') => db.query(`UPDATE statement_runs SET status = 'superseded', withdrawn_by_user_id = $2, withdrawn_by_email = $3, withdraw_reason = $4 WHERE id = $1`, [id, uid, email, reason]);
  const activeIssued = async (p) => (await db.query(`SELECT count(*)::int n FROM statement_run_lots WHERE property_id = $1 AND active AND status = 'issued'`, [p])).rows[0].n;

  const r1 = await newRun(1);
  await building(r1); await lot(r1, P1, 1); await built(r1); await approve(r1);
  await db.query(`UPDATE statement_runs SET status = 'released', released_by = 'owner@example.test' WHERE id = $1`, [r1]);
  ok('staff cannot withdraw an approved run', await refused(db, `UPDATE statement_runs SET status = 'superseded', withdrawn_by_user_id = $2, withdrawn_by_email = 'staff@example.test', withdraw_reason = 'layout problem' WHERE id = $1`, [r1, STAFF], /only the account owner/));
  ok('a withdrawal without the owner identity is refused', await refused(db, `UPDATE statement_runs SET status = 'superseded' WHERE id = $1`, [r1], /only the account owner/));
  ok('a withdrawal needs a reason', await refused(db, `UPDATE statement_runs SET status = 'superseded', withdrawn_by_user_id = $2, withdrawn_by_email = 'owner@example.test', withdraw_reason = 'x' WHERE id = $1`, [r1, OWNER], /reason/));
  ok('withdrawal fields cannot be set without withdrawing', await refused(db, `UPDATE statement_runs SET withdraw_reason = 'just a note here' WHERE id = $1`, [r1], /only when the owner withdraws/));
  await withdraw(r1);
  const w = (await db.query(`SELECT status, withdrawn_at, superseded_at FROM statement_runs WHERE id = $1`, [r1])).rows[0];
  ok('the owner withdraws a released, unprinted run', w.status === 'superseded' && !!w.withdrawn_at && !!w.superseded_at);
  ok('its lots retire', (await activeIssued(P1)) === 0);
  ok('the withdrawal is recorded once', await refused(db, `UPDATE statement_runs SET withdraw_reason = 'a different reason now' WHERE id = $1`, [r1], /recorded once/));
  const r2 = await newRun(1);
  await building(r2); await lot(r2, P1, 1); await built(r2);
  ok('the same batch builds again with the same lot', (await activeIssued(P1)) === 1);
  await approve(r2); await db.query(`UPDATE statement_runs SET status = 'released', released_by = 'owner@example.test' WHERE id = $1`, [r2]);
  await db.query(`UPDATE statement_runs SET printed_at = now(), printed_by = 'owner@example.test' WHERE id = $1`, [r2]);
  ok('a printed run is never withdrawn', await refused(db, `UPDATE statement_runs SET status = 'superseded', withdrawn_by_user_id = $2, withdrawn_by_email = 'owner@example.test', withdraw_reason = 'changed my mind' WHERE id = $1`, [r2, OWNER], /printed or mailed/));
  ok('its lots stay issued', (await activeIssued(P1)) === 1);
  const r3 = await newRun(2);
  await building(r3); await lot(r3, P2, 2); await built(r3); await approve(r3);
  await db.query(`UPDATE statement_runs SET status = 'superseded' WHERE id = $1`, [r3]).catch(() => null);
  ok('an approved run superseded without the owner withdrawal is refused', (await db.query(`SELECT status FROM statement_runs WHERE id = $1`, [r3])).rows[0].status === 'approved');
  ok('a built (unapproved) run still supersedes without a withdrawal', await (async () => { const r4 = await newRun(3); await building(r4); await built(r4); await db.query(`UPDATE statement_runs SET status = 'superseded' WHERE id = $1`, [r4]); return (await db.query(`SELECT status FROM statement_runs WHERE id = $1`, [r4])).rows[0].status === 'superseded'; })());
  console.log(`
${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
