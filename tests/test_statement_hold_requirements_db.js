#!/usr/bin/env node
// Statement hold release rules in real Postgres (PGlite): migrations 629, 636, 637 and 638 applied to a minimal stub of
// the tables they reference. Ed 2026-12-01 (the Sanchez properties): "require database-level enforcement of the release
// conditions. Neither the applied ownership correction nor the corrected mailing addresses alone is sufficient ... Keep
// both holds active until all required corrections are verified and I authorize release." Synthetic data only.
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
CREATE TABLE property_ownerships (property_id uuid, contact_id uuid);
CREATE TABLE user_profiles (id uuid PRIMARY KEY, email text, is_active boolean);
CREATE TABLE accounting_runs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), community_id uuid, prepared_by text, status text, approved_by text, preview jsonb DEFAULT '{}', result jsonb);
CREATE TABLE email_messages (id uuid PRIMARY KEY, resolved_property_id uuid, subject text, body_full text, body_preview text);
CREATE TABLE audit_events (id uuid PRIMARY KEY, entity_id text, field text, action text, actor_persona text, reason text, new_value jsonb, evidence jsonb);
CREATE TABLE documents (id bigint PRIMARY KEY, metadata jsonb);
CREATE TABLE owner_of_record_corrections (id uuid PRIMARY KEY, property_id uuid, status text, authorization_id uuid);
CREATE TABLE owner_of_record_correction_sets (id uuid PRIMARY KEY, status text, correction_ids uuid[], authorization_id uuid);
CREATE TABLE ownership_change_proposals (id uuid PRIMARY KEY, property_id uuid, status text, reviewed_by text, approval_authorization_id uuid);
CREATE TABLE owner_authorizations (id uuid PRIMARY KEY, status text, authorized_by_email text, items jsonb, summary text, subject text);
`;
const C = '00000000-0000-4000-8000-0000000000c1';
const P1 = '00000000-0000-4000-8000-0000000000a1'; const P2 = '00000000-0000-4000-8000-0000000000a2';
const K1 = '00000000-0000-4000-8000-0000000000b1'; const K2 = '00000000-0000-4000-8000-0000000000b2';
const OWNER = '00000000-0000-4000-8000-0000000000e1'; const STAFF = '00000000-0000-4000-8000-0000000000e2';
const CORR = '00000000-0000-4000-8000-0000000000f1'; const SET = '00000000-0000-4000-8000-0000000000f2';
const ADDR1 = '00000000-0000-4000-8000-0000000000d1'; const ADDR_WRONG = '00000000-0000-4000-8000-0000000000d3';
const KAT = '00000000-0000-4000-8000-0000000000d4'; const RES = '00000000-0000-4000-8000-0000000000d5';

let pass = 0, fail = 0;
const ok = (name, cond, info) => { if (cond) { pass++; console.log('  ✓ ' + name); } else { fail++; console.log('  ✗ ' + name + (info ? ' :: ' + info : '')); } };
async function refused(db, q, params, re) { try { await db.query(q, params); return false; } catch (e) { return re ? re.test(e.message) : true; } }

(async () => {
  let PGlite;
  try { ({ PGlite } = await import('@electric-sql/pglite')); } catch (e) { console.log('  ✗ PGlite is not installed (npm install).'); process.exit(1); }
  const db = new PGlite();
  await db.exec(STUB);
  await db.exec(`CREATE OR REPLACE FUNCTION statement_run_owner_email() RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT 'egojara@bedrocktx.com'::text $$;`);
  for (const f of ['629_statement_runs_holds_and_run_provenance.sql', '636_statement_hold_evidence_release.sql', '637_statement_hold_reclassify.sql', '638_statement_hold_release_requirements.sql']) {
    try { await db.exec(body(f)); ok(`migration ${f.slice(0, 3)} applies`, true); } catch (e) { ok(`migration ${f.slice(0, 3)} applies`, false, e.message); process.exit(1); }
  }
  await db.exec(`
    INSERT INTO communities VALUES ('${C}');
    INSERT INTO properties VALUES ('${P1}', '19947 Big Canyon Drive'), ('${P2}', '6227 Pebble Canyon Court');
    INSERT INTO property_ownerships VALUES ('${P1}', '${K1}'), ('${P2}', '${K2}');
    INSERT INTO user_profiles VALUES ('${OWNER}', 'egojara@bedrocktx.com', true), ('${STAFF}', 'staff@bedrocktx.com', true);
    INSERT INTO owner_of_record_corrections VALUES ('${CORR}', '${P1}', 'applied', null);
    INSERT INTO owner_of_record_correction_sets VALUES ('${SET}', 'applied', ARRAY['${CORR}'::uuid], null);
    INSERT INTO audit_events VALUES ('${ADDR1}', '${K1}', 'mailing_address', 'update', null, 'address corrected', null, null),
                                    ('${ADDR_WRONG}', '${K2}', 'mailing_address', 'update', null, 'other lot', null, null),
                                    ('${KAT}', '${P1}', null, 'balance_verified', 'kat', 'Kat verified the balance', null, null),
                                    ('${RES}', '${P1}', 'residency', 'confirmed', null, 'residency confirmed', null, null);
  `);
  const hold = (await db.query(`INSERT INTO statement_mail_holds (community_id, property_id, account_number, fiscal_year, reason_category, reason, resolution_owner, source, created_by, created_provenance, reserved_for_owner)
    VALUES ($1, $2, '10516759', 2027, 'ownership', 'ownership mapping under review', 'Ed', 'staff', 'staff@bedrocktx.com', null, true) RETURNING id`, [C, P1])).rows[0].id;
  const add = async (label, spec) => (await db.query(`SELECT * FROM statement_hold_requirement_add($1, $2, $3::jsonb, 'Claude Code (test)', 'claude_code_direct')`, [hold, label, JSON.stringify(spec)])).rows[0].id;
  const rCorr = await add('Correction set applied', { types: ['owner_of_record_correction_set'], id: SET });
  const rAddr = await add('Mailing address corrected on the owner contact', { types: ['audit_event'], contact_id: K1, field_like: '%address%' });
  const rKat = await add('Kat verified the balance', { types: ['audit_event'], actor_persona: 'kat' });
  const rRes = await add('Residency confirmed', { types: ['audit_event', 'document', 'email'], field_like: '%residency%' });
  const ownerRelease = `SELECT * FROM statement_hold_release($1, 'owner_in_app', $2, 'egojara@bedrocktx.com', null, 'ownership and mailing information verified')`;

  ok('the owner\'s release alone is refused while requirements are open', await refused(db, ownerRelease, [hold, OWNER], /required items not yet verified/));
  ok('the applied correction alone satisfies only its own item', !!(await db.query(`SELECT * FROM statement_hold_requirement_satisfy($1, 'owner_of_record_correction_set', $2, 'Amanda (AI COO)', 'teammate_independent')`, [rCorr, SET])).rows[0]);
  ok('with only the correction, the owner\'s release is still refused', await refused(db, ownerRelease, [hold, OWNER], /required items not yet verified/));
  ok('an address change on the OTHER lot\'s contact does not satisfy the address item', await refused(db, `SELECT * FROM statement_hold_requirement_satisfy($1, 'audit_event', $2, 'Amanda (AI COO)', 'teammate_independent')`, [rAddr, ADDR_WRONG]));
  ok('the right contact\'s address change satisfies the address item', !!(await db.query(`SELECT * FROM statement_hold_requirement_satisfy($1, 'audit_event', $2, 'Amanda (AI COO)', 'teammate_independent')`, [rAddr, ADDR1])).rows[0]);
  ok('correction + address alone: still refused (Kat and residency open)', await refused(db, ownerRelease, [hold, OWNER], /Kat verified the balance/));
  ok('Kat\'s item needs an event Kat recorded', await refused(db, `SELECT * FROM statement_hold_requirement_satisfy($1, 'audit_event', $2, 'Amanda (AI COO)', 'teammate_independent')`, [rKat, ADDR1]));
  await db.query(`SELECT * FROM statement_hold_requirement_satisfy($1, 'audit_event', $2, 'Kat Reed (AI accounting manager)', 'teammate_independent')`, [rKat, KAT]);
  await db.query(`SELECT * FROM statement_hold_requirement_satisfy($1, 'audit_event', $2, 'Amanda (AI COO)', 'teammate_independent')`, [rRes, RES]);
  ok('every item verified, but a release that is not the owner\'s own authorization is refused (an applied correction cannot stand in)',
    await refused(db, `SELECT * FROM statement_hold_release($1, 'owner_of_record_correction', $2, 'Amanda (AI COO)', 'teammate_independent', 'correction applied, all verified')`, [hold, CORR], /owner's own authorization/));
  ok('a staff account cannot use the owner\'s release', await refused(db, `SELECT * FROM statement_hold_release($1, 'owner_in_app', $2, 'staff@bedrocktx.com', null, 'all verified, releasing')`, [hold, STAFF]));
  ok('nobody can delete or edit a requirement', await refused(db, `DELETE FROM statement_hold_requirements WHERE id = $1`, [rRes]) && await refused(db, `UPDATE statement_hold_requirements SET spec = '{"types":["email"]}' WHERE id = $1`, [rRes]));
  ok('only the owner waives a requirement', await refused(db, `SELECT * FROM statement_hold_requirement_waive($1, $2, 'not needed any more')`, [rRes, STAFF], /only the account owner/));
  ok('the hold is still active', (await db.query(`SELECT status FROM statement_mail_holds WHERE id = $1`, [hold])).rows[0].status === 'active');
  // Evidence that stops being valid (the correction set reverted) blocks the release again.
  await db.exec(`UPDATE owner_of_record_correction_sets SET status = 'withdrawn' WHERE id = '${SET}'`);
  ok('evidence re-checked at release: a correction no longer applied blocks it', await refused(db, ownerRelease, [hold, OWNER], /no longer valid/));
  await db.exec(`UPDATE owner_of_record_correction_sets SET status = 'applied' WHERE id = '${SET}'`);
  const rel = (await db.query(ownerRelease, [hold, OWNER])).rows[0];
  ok('the full set plus the owner\'s own release passes, and the release records every requirement', rel.status === 'released' && rel.release_evidence.requirements.length === 4 && rel.release_evidence.requirements.every((x) => x.status === 'satisfied'), JSON.stringify(rel.release_evidence));

  // A hold without requirements keeps the 636 rules: restricted needs the owner's approval; routine releases on evidence.
  const routine = (await db.query(`INSERT INTO statement_mail_holds (community_id, property_id, account_number, fiscal_year, reason_category, reason, resolution_owner, source, created_by, created_provenance)
    VALUES ($1, $2, '10516749', 2027, 'address', 'mailing address pending entry', 'staff', 'staff', 'staff@bedrocktx.com', null) RETURNING id`, [C, P2])).rows[0].id;
  ok('637: a routine hold can be reclassified stricter', !!(await db.query(`SELECT * FROM statement_hold_reclassify($1, 'ownership', true, 'Ed', 'ownership correction requiring the owner', 'Claude Code (test)', 'claude_code_direct')`, [routine])).rows[0]);
  ok('637: never back to routine', await refused(db, `SELECT * FROM statement_hold_reclassify($1, 'address', false, 'staff', 'make it routine again', 'Claude Code (test)', 'claude_code_direct')`, [routine]));
  ok('636: an address change cannot release a reserved ownership hold', await refused(db, `SELECT * FROM statement_hold_release($1, 'audit_event', $2, 'Amanda (AI COO)', 'teammate_independent', 'address entered')`, [routine, ADDR_WRONG], /owner's approval/));

  console.log(`statement hold requirements (PGlite): ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
