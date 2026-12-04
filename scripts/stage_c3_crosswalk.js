#!/usr/bin/env node
// ============================================================================
// scripts/stage_c3_crosswalk.js  (Ed 2026-12-04: "For the old iRemit account numbers, research our historical account
// records, conversion files and previously matched payments to establish the correct account mappings. Do not guess
// or duplicate receipts.")
// ----------------------------------------------------------------------------
// Stages the pre-Vantaca (C3) account -> lot crosswalk into bank_remittance_accounts (migration 650) as PROPOSED rows,
// one per NewFirst association code and old account number, with what the C3 row says (owner name, address, status).
// Proposed rows are never used to match a payment: Kat's payment-file intake reads CONFIRMED rows only. Kat confirms them
// under her standing authority where the records agree (lib/banking/remittance_accounts, run by Amanda's sweep); this
// script never confirms. There is no confirm option here.
//
// Input: the research CSV (association, old_account, property_id, vantaca_account_id, lots_matched, name_agrees,
// c3_status, sources, ...) built from the C3 "Account Detail Listing" / "Account Aging" reports and the LPF C3 lot
// detail, and the folder(s) holding those C3 files, whose sha256 is written into each row's evidence.
// The CSV holds homeowner data: keep it outside the repository.
//
//   node --env-file=.env scripts/stage_c3_crosswalk.js --csv <path> --c3 "<folder>[;<folder>...]" [--apply]
//   default: read-only dry run (counts per association, rejects with reasons). --apply inserts PROPOSED rows only.
// ============================================================================
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CODE = { WV: '101', LPF: '020', SCR: '102' };   // NewFirst association codes (lib/payments/lockbox.js, extractors/newfirst_iremit.js)
const PROPOSED_BY = 'C3 crosswalk research (Claude Code for Ed, 2026-12-04)';

function args(argv) { const o = {}; for (let i = 2; i < argv.length; i++) { const a = argv[i]; if (!a.startsWith('--')) continue; const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true; o[a.slice(2)] = v; } return o; }

/** PURE: RFC 4180 CSV -> array of objects. */
function parseCsv(text) {
  const rows = []; let row = []; let f = ''; let q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += ch; continue; }
    if (ch === '"') q = true; else if (ch === ',') { row.push(f); f = ''; } else if (ch === '\n') { row.push(f.replace(/\r$/, '')); rows.push(row); row = []; f = ''; } else f += ch;
  }
  if (f.length || row.length) { row.push(f.replace(/\r$/, '')); rows.push(row); }
  const [h, ...body] = rows.filter((r) => r.length > 1 || r[0]);
  return body.map((r) => Object.fromEntries(h.map((k, i) => [k, r[i] == null ? '' : r[i]])));
}

/** PURE: CSV rows -> { stage: [...], reject: [{ association, old_account, reason }] }.
 *  facts: { communities: { WV: id }, lots: Map(property_id -> community_id), hashes: Map(filename -> sha256), existing: Set(code|account) } */
function planRows(rows, facts) {
  const stage = []; const reject = []; const seen = new Set();
  for (const r of rows) {
    const a = r.association; const code = CODE[a];
    const rj = (reason) => reject.push({ association: a, old_account: r.old_account, reason });
    if (!code || !facts.communities[a]) { rj('not a NewFirst lockbox association'); continue; }
    if (!/^[0-9A-Za-z]{1,16}$/.test(String(r.old_account || ''))) { rj('account number format'); continue; }
    if (String(r.lots_matched) !== '1' || !r.property_id) { rj(`C3 address matches ${r.lots_matched || 0} lots`); continue; }
    if (facts.lots.get(r.property_id) !== facts.communities[a]) { rj('lot is not in this association'); continue; }
    if (!r.vantaca_account_id) { rj('lot has no Vantaca account'); continue; }
    const key = `${code}|${r.old_account}`;
    if (seen.has(key)) { rj('duplicate in the file'); continue; }
    seen.add(key);
    if (facts.existing.has(key)) { rj('already proposed or confirmed'); continue; }
    const files = String(r.sources || '').split('|').map((s) => s.trim()).filter(Boolean);
    const missing = files.filter((f) => !facts.hashes.has(f));
    if (!files.length || missing.length) { rj(`C3 source file not found to hash (${missing.slice(0, 2).join(', ') || 'none listed'})`); continue; }
    const owner = String(r.name_agrees) === 'true' ? 'the C3 owner name agrees with the current owner' : `the C3 owner name does not agree with the current owner (C3 status ${r.c3_status || 'blank'}): likely a prior owner's number; payments from it are held by the bank-name check`;
    const evidence = `C3 account ${r.old_account} is listed at this lot's address (one lot matched) in ${files.map((f) => `${f} [sha256 ${facts.hashes.get(f).slice(0, 16)}]`).join('; ')}; ${owner}.`;
    stage.push({ community_id: facts.communities[a], property_id: r.property_id, bank: 'newfirst', association_code: code, remittance_account: String(r.old_account),
      vantaca_account_id: String(r.vantaca_account_id), status: 'proposed', evidence: evidence.slice(0, 4000), proposed_by: PROPOSED_BY,
      source_owner_name: String(r.c3_names || '').slice(0, 300) || null, source_address: String(r.street_address || '').slice(0, 300) || null, source_status: String(r.c3_status || '').slice(0, 10) || null,
      _assoc: a, _owner_agrees: String(r.name_agrees) === 'true', _seen_in_iremit: String(r.seen_in_iremit) === 'true' });
  }
  return { stage, reject };
}

function hashFolder(dirs) {
  const out = new Map();
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (/\.(xlsx?|xlsb)$/i.test(e.name)) { const h = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); if (!out.has(e.name)) out.set(e.name, h); } } };
  for (const d of dirs) if (fs.existsSync(d)) walk(d);
  return out;
}

async function main() {
  const a = args(process.argv);
  if (!a.csv || !a.c3) throw new Error('--csv and --c3 are required');
  const { createClient } = require('@supabase/supabase-js');
  const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, { auth: { persistSession: false } });
  const rows = parseCsv(fs.readFileSync(a.csv, 'utf8'));
  const { ASSOCIATIONS } = require('../lib/banking/extractors/newfirst_iremit');
  const coms = (await sb.from('communities').select('id, name')).data || [];
  const communities = {};
  for (const [k, code] of Object.entries(CODE)) { const c = coms.find((x) => x.name === (ASSOCIATIONS[code] || {}).community); if (c) communities[k] = c.id; }
  const pids = [...new Set(rows.map((r) => r.property_id).filter(Boolean))];
  const lots = new Map();
  for (let i = 0; i < pids.length; i += 200) { const g = await sb.from('properties').select('id, community_id').in('id', pids.slice(i, i + 200)); if (g.error) throw new Error(g.error.message); for (const p of g.data) lots.set(p.id, p.community_id); }
  const ex = await sb.from('bank_remittance_accounts').select('association_code, remittance_account').neq('status', 'retired').limit(10000);
  const tableMissing = !!ex.error;
  const existing = new Set((ex.data || []).map((x) => `${x.association_code}|${x.remittance_account}`));
  const hashes = hashFolder(String(a.c3).split(';'));
  const { stage, reject } = planRows(rows, { communities, lots, hashes, existing });
  console.log(`C3 source files hashed: ${hashes.size}${tableMissing ? ' | bank_remittance_accounts is not in this database yet (migration 650)' : ''}`);
  for (const k of Object.keys(CODE)) {
    const s = stage.filter((x) => x._assoc === k); const r = reject.filter((x) => x.association === k);
    const why = {}; r.forEach((x) => { why[x.reason] = (why[x.reason] || 0) + 1; });
    console.log(`${k} (${CODE[k]}): rows ${rows.filter((x) => x.association === k).length} | would propose ${s.length} (owner name agrees ${s.filter((x) => x._owner_agrees).length}, prior owner's ${s.filter((x) => !x._owner_agrees).length}; seen in iRemit ${s.filter((x) => x._seen_in_iremit).length}) | rejected ${r.length} ${JSON.stringify(why)}`);
  }
  if (!a.apply) { console.log('dry run: nothing written'); return; }
  if (tableMissing) throw new Error('apply migration 650 first');
  const ins = stage.map(({ _assoc, _owner_agrees, _seen_in_iremit, ...row }) => row);
  for (let i = 0; i < ins.length; i += 200) { const r = await sb.from('bank_remittance_accounts').insert(ins.slice(i, i + 200)); if (r.error) throw new Error(r.error.message); }
  console.log(`proposed ${ins.length} rows. None is used to match a payment until a person confirms it.`);
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
module.exports = { parseCsv, planRows, CODE };
