// ============================================================================
// lib/banking/newfirst_payor_file.js  (Ed 2026-11-29)
// ----------------------------------------------------------------------------
// NewFirst iRemit PAYOR + STOP FILE (the bank's lockbox software, TMR, "Standard
// 17" comma-delimited layout). The bank validates every lockbox coupon and
// online payment against this list: the remittance number scanned from the
// coupon (or keyed online) must be a row here, under the association's ID.
// Pure: no database, no file system. The CLI is scripts/newfirst_payor_file.js.
//
// LAYOUT (the bank's iRemit/TMR "Standard 17" payor and stop layout; the spec
// itself stays in the private readiness folder, never in this repo). One record
// per line, 17 fields, comma delimited:
//    1  not used (blank)
//    2  Remittance Number, in double quotes
//    3  Remittance Name, in double quotes
//    4  not used (blank)
//    5  STOP: when present the bank creates a stop AND a payor entry
//    6-10  User 1-5 (miscellaneous)
//   11  Deposit Account / Association ID (the spec's "User 6")
//   12-15 User 7-10 (miscellaneous)
//   16  Invoice Number
//   17  CheckInfo (unused, blank)
// Choices where the spec is silent (each one is a question for the bank, see
// the private readiness folder): straight ASCII double quotes (typographic
// quotes are read but never written); the Association ID quoted so its leading zero survives ("020");
// no header row; CRLF after every record including the last;
// ASCII only (accents folded, anything else dropped).
//
// The remittance number is lib/payments/lockbox.js remittanceNumber(): the same
// function the statement coupon and scanline use, so they cannot disagree. It
// is the association ID followed by the unit, so it begins with field 11 and
// keeps a leading zero ("020xxxxx", NewFirst 2026-11-30); a row whose number
// does not begin with the association ID is excluded and reported.
// ============================================================================

const FIELD_COUNT = 17;
const F = { REMIT: 1, NAME: 2, STOP: 4, ASSOC: 10, INVOICE: 15 }; // 0-based indexes
const CRLF = '\r\n';
const { matchesAssociation } = require('../payments/lockbox');

// ASCII, single spaces, no double quotes (a quote inside a quoted field would
// end it; the spec defines no escape).
function asciiText(v) {
  return String(v == null ? '' : v)
    .normalize('NFD').replace(/[\u0300-\u036F]/g, '')
    .replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D"]/g, '')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ').trim();
}
const quoted = (v) => `"${asciiText(v)}"`;

// One record -> one line (without the line ending).
// rec: { remittance, name, association_id, stop?: bool, user?: {1..10: text}, invoice? }
function payorLine(rec) {
  const f = new Array(FIELD_COUNT).fill('');
  f[F.REMIT] = quoted(rec.remittance);
  f[F.NAME] = quoted(rec.name);
  f[F.STOP] = rec.stop ? 'STOP' : '';
  f[F.ASSOC] = quoted(rec.association_id);
  const user = rec.user || {};
  // User 1-5 -> fields 6-10; User 7-10 -> fields 12-15 (User 6 is the Association ID).
  for (const [k, v] of Object.entries(user)) {
    const n = Number(k);
    const idx = n >= 1 && n <= 5 ? 4 + n : n >= 7 && n <= 10 ? 4 + n : null;
    if (idx == null) throw new Error(`user field ${k} is not 1-5 or 7-10`);
    if (v != null && String(v) !== '') f[idx] = quoted(v);
  }
  if (rec.invoice != null && String(rec.invoice) !== '') f[F.INVOICE] = quoted(rec.invoice);
  return f.join(',');
}

// Validate and build a whole file.
// A row that cannot be filed (no number, no name: the same lots the statement
// run leaves out of the print file, so they get no coupon either) is EXCLUDED
// and reported, never written blank. A defect that would misroute payments for
// everyone (a duplicate number in one association, a bad association ID)
// refuses the WHOLE file.
// rows: [{ remittance, name, association_id, stop?, user?, invoice?, ref? }]
// -> { ok, text, count, stops, excluded: [{ ref, problem }], problems: [{ ref, problem }] }
// PENDING association ID: an association the bank has not yet given an ID
// (no verified lockbox) can be prepared in advance with field 11 written as the
// literal PENDING. Such a file is never an upload candidate; it exists so the
// rows, exclusions and coupon cross-check are done before the ID arrives.
const PENDING_ASSOCIATION_ID = 'PENDING';

function buildPayorFile(rows, { requireStop = false, pendingAssociation = false } = {}) {
  const problems = []; const excluded = []; const lines = []; const seen = new Map(); let stops = 0;
  rows.forEach((r, i) => {
    const ref = r.ref || `row ${i + 1}`;
    const remit = String(r.remittance == null ? '' : r.remittance).trim();
    const assoc = String(r.association_id == null ? '' : r.association_id).trim();
    const assocOk = pendingAssociation ? assoc === PENDING_ASSOCIATION_ID : /^\d{3}$/.test(assoc);
    if (!assocOk) { problems.push({ ref, problem: pendingAssociation ? `association ID "${assoc}" must be ${PENDING_ASSOCIATION_ID} in a pending-ID file` : `association ID "${assoc}" is not 3 digits` }); return; }
    if (requireStop && !r.stop) { problems.push({ ref, problem: 'stop file row without STOP' }); return; }
    const skip = [];
    if (!/^\d{1,16}$/.test(remit) || /^0+$/.test(remit)) skip.push(`remittance number "${remit}" is not 1-16 digits`);
    else if (!pendingAssociation && !matchesAssociation(remit, assoc)) skip.push(`remittance number "${remit}" does not begin with the association ID ${assoc}`);
    if (!asciiText(r.name)) skip.push('no remittance name');
    if (skip.length) { excluded.push({ ref, problem: skip.join('; ') }); return; }
    // Keyed on the 16-digit scanline form: "020123" and "20123" would scan alike.
    const key = `${assoc}|${remit.padStart(16, '0')}`;
    if (seen.has(key)) { problems.push({ ref, problem: `duplicate remittance number ${remit} in association ${assoc} (also ${seen.get(key)})` }); return; }
    seen.set(key, ref);
    if (r.stop) stops++;
    lines.push(payorLine({ ...r, remittance: remit, association_id: assoc }));
  });
  if (problems.length) return { ok: false, text: null, count: 0, stops: 0, excluded, problems };
  return { ok: true, text: lines.map((l) => l + CRLF).join(''), count: lines.length, stops, excluded, problems };
}

// Parse a payor/stop file back into records (for cross-checks and for the
// diff between runs). Handles the quoting this module writes and the bank's.
function parsePayorFile(text) {
  const out = []; const problems = [];
  String(text || '').split(/\r\n|\n/).forEach((line, i) => {
    if (line === '') return;
    const f = []; let cur = ''; let q = false;
    for (let k = 0; k < line.length; k++) {
      const ch = line[k];
      if (ch === '"' || ch === '\u201D' || ch === '\u201C') { q = !q; continue; }
      if (ch === ',' && !q) { f.push(cur); cur = ''; continue; }
      cur += ch;
    }
    f.push(cur);
    if (f.length !== FIELD_COUNT) { problems.push(`line ${i + 1}: ${f.length} fields, not ${FIELD_COUNT}`); return; }
    out.push({ line: i + 1, remittance: f[F.REMIT], name: f[F.NAME], stop: f[F.STOP] === 'STOP', association_id: f[F.ASSOC], fields: f });
  });
  return { records: out, problems };
}

// What changed since the last file the bank received (ownership change, a new
// lot, a stop added or lifted). Keyed by association + remittance number.
function diffPayor(prevRecords, nextRecords) {
  const key = (r) => `${r.association_id}|${r.remittance}`;
  const prev = new Map(prevRecords.map((r) => [key(r), r]));
  const next = new Map(nextRecords.map((r) => [key(r), r]));
  const added = []; const removed = []; const renamed = []; const stopAdded = []; const stopLifted = [];
  for (const [k, r] of next) {
    const p = prev.get(k);
    if (!p) { added.push(r); continue; }
    if (asciiText(p.name) !== asciiText(r.name)) renamed.push({ from: p, to: r });
    if (!p.stop && r.stop) stopAdded.push(r);
    if (p.stop && !r.stop) stopLifted.push(r);
  }
  for (const [k, r] of prev) if (!next.has(k)) removed.push(r);
  return { added, removed, renamed, stopAdded, stopLifted };
}

// The account field of a 50-character coupon scanline (lib/payments/lockbox.js
// buildScanline) -> { association_id, remittance } as the payor file lists them.
function scanlineKeys(scanline) {
  const m = /^(\d{4}) (\d{6}) (\d{16}) [A-Z0]{12} \d{6} \d$/.exec(String(scanline || ''));
  if (!m) return null;
  return { association_id: m[2].replace(/^0+(?=\d{3}$)/, '').padStart(3, '0').slice(-3), assoc6: m[2], account16: m[3], remittance: m[3].replace(/^0+/, '') };
}

// Every coupon must resolve to exactly one payor row, same association, same
// number; the printed account number must be the scanline's (zero-filled to
// 16) and must be listed in the payor file exactly as printed, beginning with
// the association ID (NewFirst 2026-11-30: "020xxxxx", not the 7-digit "20xxxxx").
// statements: [{ account_number, scanline }]; payorRecords from parsePayorFile.
function crossCheck(statements, payorRecords) {
  const byKey = new Map(payorRecords.map((r) => [`${r.association_id}|${r.remittance}`, r]));
  const problems = []; let matched = 0;
  for (const s of statements) {
    const printed = String(s.account_number == null ? '' : s.account_number).trim();
    const k = scanlineKeys(s.scanline);
    if (!k) { problems.push({ account: printed, problem: `scanline missing or malformed: "${s.scanline || ''}"` }); continue; }
    if (!/^\d{1,16}$/.test(printed) || printed.padStart(16, '0') !== k.account16) problems.push({ account: printed, problem: `printed account ${printed} differs from scanline account ${k.account16}` });
    if (!matchesAssociation(printed, k.association_id)) problems.push({ account: printed, problem: `printed account ${printed} does not begin with association ID ${k.association_id}` });
    if (!byKey.has(`${k.association_id}|${printed}`)) { problems.push({ account: printed, problem: `${k.association_id}/${printed} is not in the payor file as printed` }); continue; }
    matched++;
  }
  return { ok: problems.length === 0, matched, problems };
}

// Before the association has a bank ID its coupons carry no scanline (checks go
// c/o the office), so the check is on the printed account number alone: every
// coupon's account number is exactly one payor row.
function crossCheckAccounts(statements, payorRecords) {
  const count = new Map();
  for (const r of payorRecords) count.set(String(r.remittance), (count.get(String(r.remittance)) || 0) + 1);
  const problems = []; let matched = 0;
  for (const s of statements) {
    const a = String(s.account_number == null ? '' : s.account_number).trim();
    const n = count.get(a) || 0;
    if (!a) problems.push({ account: a, problem: 'no account number on the coupon' });
    else if (n === 0) problems.push({ account: a, problem: 'account ' + a + ' is not in the payor file' });
    else if (n > 1) problems.push({ account: a, problem: 'account ' + a + ' is in the payor file ' + n + ' times' });
    else matched++;
  }
  return { ok: problems.length === 0, matched, problems };
}

module.exports = { FIELD_COUNT, CRLF, PENDING_ASSOCIATION_ID, asciiText, payorLine, buildPayorFile, parsePayorFile, diffPayor, scanlineKeys, crossCheck, crossCheckAccounts };
