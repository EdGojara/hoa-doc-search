#!/usr/bin/env node
// ============================================================================
// scripts/newfirst_payor_file.js  (Ed 2026-11-29)
// ----------------------------------------------------------------------------
// Build the NewFirst iRemit PAYOR file (and a DRAFT STOP file) for one or more
// associations from current homeowner records. Builds files only: it never
// uploads, emails or writes to the database. Rerun after ownership changes or
// a new restriction; pass --previous to get the change list since the last
// file the bank received.
//
//   node scripts/newfirst_payor_file.js --community "Waterview Estates" \
//        [--community "Lakes of Pine Forest" ...] --out <private dir> \
//        [--previous <last payor file sent>] [--statement-manifest <manifest.csv>]
//        [--association-id-pending]
//
// --association-id-pending: for an association the bank has not yet given an ID
// (no verified lockbox in lib/payments/lockbox.js). Field 11 is written as
// PENDING and every file name carries PENDING_ID: prepared in advance, never an
// upload candidate. Refused for an association that already has a verified ID.
// Once the bank gives the ID: add the verified lockbox entry (a reviewed PR),
// then rerun the same command WITHOUT this flag.
//
// Writes to <out> (homeowner names and account numbers: keep it PRIVATE):
//   <slug>_payor_<date>.txt          every current lot, no STOP (upload candidate)
//   DRAFT_<slug>_stop_<date>.txt     STOP rows for accounts with counsel (DRAFT:
//                                    stops are a policy decision, never applied here)
//   <slug>_payor_<date>_report.json  counts, refusals, stop reasons, diff, cross-check
//
// Remittance number: lib/payments/lockbox.js remittanceNumber(), the one the
// statement coupon and scanline print. Association ID: the bank's ID from the
// association's VERIFIED lockbox entry; an association without one is refused.
// Stops: lib/payments/legal_hold.js holdFromState() on the ACTIVE
// property_enforcement_states row, the same rule that blocks online payment.
// --statement-manifest: a build_annual_statements.js manifest; every coupon's
// scanline must resolve to exactly one payor row (association + number).
// ============================================================================
require('dotenv').config({ quiet: true });
const fs = require('fs');
const path = require('path');
const P = require('../lib/banking/newfirst_payor_file');
const { lockboxFor, remittanceNumber } = require('../lib/payments/lockbox');
const { holdFromState } = require('../lib/payments/legal_hold');
const { ownerDisplayName } = require('../lib/contacts/owner_display_name');

const BOOLEAN = new Set(['association-id-pending']);
function args(argv = process.argv.slice(2)) {
  const o = { community: [] };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i].replace(/^--/, ''); const v = argv[i + 1]; i++;
    if (BOOLEAN.has(k)) { o[k] = true; i--; continue; }
    if (k === 'community') o.community.push(v); else o[k] = v;
  }
  return o;
}

// Minimal CSV reader for the statement manifest (quoted fields, commas inside).
function readCsv(text) {
  const rows = []; let row = []; let cur = ''; let q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"' && text[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch; continue; }
    if (ch === '"') q = true; else if (ch === ',') { row.push(cur); cur = ''; } else if (ch === '\n') { row.push(cur.replace(/\r$/, '')); rows.push(row); row = []; cur = ''; } else cur += ch;
  }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  const [head, ...body] = rows;
  return body.filter((r) => r.length > 1).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]])));
}

async function forCommunity(s, name, o, today) {
  const { fetchAllQuery } = require('../lib/db/fetch_all');
  const { data: comm, error } = await s.from('communities').select('id, name').eq('name', name).maybeSingle();
  if (error) throw error;
  if (!comm) throw new Error(`community not found: ${name}`);
  const lb = lockboxFor(comm.name);
  const pending = !!o['association-id-pending'];
  if (pending && lb) return { community: name, status: 'REFUSED', why: 'association has a verified bank ID (' + lb.association_code + '); run without --association-id-pending' };
  if (!lb && !pending) return { community: name, status: 'REFUSED', why: 'no verified NewFirst lockbox for this association (lib/payments/lockbox.js); no association ID to file under (--association-id-pending prepares the file in advance)' };
  const assocId = pending ? P.PENDING_ASSOCIATION_ID : lb.association_code;
  const tag = pending ? 'PENDING_ID_' : '';
  const owners = await fetchAllQuery(() => s.from('v_current_property_owners')
    .select('property_id, owner_name, vantaca_account_id, trusted_account_number, street_address').eq('community_id', comm.id), { orderBy: 'property_id' });
  const { count: lots, error: ce } = await s.from('properties').select('id', { count: 'exact', head: true }).eq('community_id', comm.id).is('excluded_at', null); // excluded lots (migration 568) are not homes
  if (ce) throw ce;
  const states = await fetchAllQuery(() => s.from('property_enforcement_states')
    .select('id, property_id, state, attorney_firm, attorney_name, attorney_phone, attorney_email').eq('community_id', comm.id).is('ended_at', null), { orderBy: 'id' });
  const stateBy = new Map(states.map((x) => [x.property_id, x]));
  owners.sort((a, b) => String(a.street_address || '').localeCompare(String(b.street_address || ''), 'en', { numeric: true }));

  const rows = owners.map((w) => {
    const hold = holdFromState(stateBy.get(w.property_id) || null);
    return { ref: w.property_id, remittance: remittanceNumber(w, lb), name: ownerDisplayName(w.owner_name), association_id: assocId, stop: false, _hold: hold, _state: (stateBy.get(w.property_id) || {}).state || null };
  });
  const payor = P.buildPayorFile(rows, { pendingAssociation: pending });
  const stopRows = rows.filter((r) => r._hold).map((r) => ({ ...r, stop: true }));
  const stop = P.buildPayorFile(stopRows, { requireStop: true, pendingAssociation: pending });
  const slug = comm.name.replace(/\W+/g, '_');
  const report = {
    community: comm.name, association_id: assocId, built: today,
    ...(pending ? { association_id_pending: true, upload_candidate: false, note: 'Field 11 is PENDING: the bank has not given this association an ID. Not for upload.' } : {}),
    owners_on_file: owners.length, properties: lots,
    status: payor.ok ? (pending ? 'BUILT_PENDING_ID' : 'BUILT') : 'REFUSED', payor_rows: payor.count, problems: payor.problems,
    excluded: payor.excluded.map((x) => { const w = owners.find((y) => y.property_id === x.ref) || {}; return { property: w.street_address || null, problem: x.problem }; }),
    stop_draft_rows: stop.ok ? stop.count : 0, stop_states: stopRows.reduce((m, r) => { m[r._state] = (m[r._state] || 0) + 1; return m; }, {}),
    not_stopped_states: rows.filter((r) => r._state && !r._hold).map((r) => r._state),
    remittance_from_trusted_number: owners.filter((w) => !w.vantaca_account_id && w.trusted_account_number).length,
  };
  if (payor.ok) {
    fs.writeFileSync(path.join(o.out, `${slug}_payor_${tag}${today}.txt`), payor.text, 'ascii');
    if (stop.ok && stop.count) fs.writeFileSync(path.join(o.out, `DRAFT_${slug}_stop_${tag}${today}.txt`), stop.text, 'ascii');
    const parsed = P.parsePayorFile(payor.text);
    if (parsed.problems.length || parsed.records.length !== payor.count) throw new Error(`${comm.name}: payor file does not read back (${parsed.problems.join('; ')})`);
    if (o.previous) report.diff_since_previous = summarizeDiff(P.diffPayor(P.parsePayorFile(fs.readFileSync(path.resolve(o.previous), 'utf8')).records.filter((r) => r.association_id === assocId), parsed.records));
    if (o['statement-manifest']) {
      const m = readCsv(fs.readFileSync(path.resolve(o['statement-manifest']), 'utf8'));
      const st = m.map((x) => ({ account_number: x.account_number, scanline: x.scanline }));
      // No ID yet = no scanline on the coupon: check the printed account number alone.
      report.cross_check = pending ? { ...P.crossCheckAccounts(st, parsed.records), basis: 'account number only (no scanline until the bank gives the ID)' } : P.crossCheck(st, parsed.records);
      report.cross_check.statements = m.length;
    }
  }
  if (report.owners_on_file !== report.properties) report.warning = `owners on file ${report.owners_on_file} differs from properties ${report.properties}: lots without a current owner get no payor row`;
  fs.writeFileSync(path.join(o.out, `${slug}_payor_${tag}${today}_report.json`), JSON.stringify(report, null, 2));
  return report;
}

function summarizeDiff(d) {
  const r = (x) => ({ remittance: x.remittance, name: x.name });
  return { added: d.added.map(r), removed: d.removed.map(r), renamed: d.renamed.map((x) => ({ remittance: x.to.remittance, from: x.from.name, to: x.to.name })), stop_added: d.stopAdded.map(r), stop_lifted: d.stopLifted.map(r) };
}

async function main() {
  const o = args();
  if (!o.community.length) throw new Error('--community "<name>" is required (repeatable)');
  if (!o.out) throw new Error('--out <private dir> is required');
  fs.mkdirSync(path.resolve(o.out), { recursive: true });
  const { createClient } = require('@supabase/supabase-js');
  const s = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
  const out = [];
  for (const c of o.community) out.push(await forCommunity(s, c, o, today));
  console.log(JSON.stringify(out.map((r) => ({ community: r.community, status: r.status, association_id: r.association_id, payor_rows: r.payor_rows, stop_draft_rows: r.stop_draft_rows, problems: (r.problems || []).length, excluded: (r.excluded || []).length, cross_check: r.cross_check ? { ok: r.cross_check.ok, matched: r.cross_check.matched, statements: r.cross_check.statements, problems: r.cross_check.problems.length } : undefined, why: r.why, warning: r.warning })), null, 2));
  if (out.some((r) => !/^BUILT/.test(r.status) || (r.cross_check && !r.cross_check.ok))) process.exit(2);
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
module.exports = { args, readCsv };
