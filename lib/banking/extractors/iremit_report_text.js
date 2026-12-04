// ============================================================================
// lib/banking/extractors/iremit_report_text.js  (Ed 2026-12-04)
// ----------------------------------------------------------------------------
// The NewFirst iRemit Detail and Summary reports as pdf-parse reads them (the PDFs in the ZIP the
// bank's download produces and staff email to Kat). pdf-parse runs a row's columns together:
//   Detail   "<name><check#> <amount><remittance number> <amount>ACH" then "ECK" / "CC" on its own line
//            (e-payments), or "<name><check#> <amount><remittance number> <amount>" (lockbox checks),
//            then "<n> checksTotals :" and the totals line.
//   Summary  "xx<last4> <total> <count><ASSOCIATION NAME><code>" (the name and code may wrap to the
//            next line), then "Totals :" and " <total> <count>".
// The amount always ends at its two decimals, so the columns separate deterministically.
// tieOutText pairs EVERY record of a TXT (lib/banking/extractors/newfirst_iremit parseTxt) with exactly
// one Detail row of the same date and side, and every association's count and total with the Summary;
// any difference refuses the file (problems), never a partial read. Pure: no database.
// ============================================================================
const { accountKey, ECHECK, CARD } = require('./newfirst_iremit');

const usIso = (s) => { const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(s || '')); return m ? `${m[3]}-${m[1]}-${m[2]}` : null; };
const cents = (s) => Math.round(Number(String(s).replace(/,/g, '')) * 100);
const firstDate = (text) => { const m = /(\d{2}\/\d{2}\/\d{4})/.exec(String(text || '')); return m ? usIso(m[1]) : null; };
const lines = (text) => String(text || '').split(/\r?\n/);

const DETAIL_ROW = /^(.*?)(\d{1,10})\s+([\d,]+\.\d{2})(\d{4,12})\s+([\d,]+\.\d{2})\s*(ACH)?\s*$/;
/** Detail report text -> { date, epay, rows: [{ account, name, check, amount_cents, kind }], defects } */
// opts.epay: the report's side from its file name ("BEDROCK ECHECKDetail" vs "BEDROCKDetail"); the printed text alone
// is not reliable (a lockbox check Detail can mention e-checks in its header).
function parseDetailText(text, { epay: side } = {}) {
  const L = lines(text); const rows = []; const defects = [];
  const epay = typeof side === 'boolean' ? side : /ECHECK/i.test(String(text || ''));
  for (let i = 0; i < L.length; i++) {
    const m = DETAIL_ROW.exec(L[i]);
    if (!m) continue;
    const check_cents = cents(m[3]); const remit_cents = cents(m[5]);
    if (check_cents !== remit_cents) defects.push(`remittance ${m[4]}: the check and remittance amounts differ`);
    let kind = 'check';
    if (m[6] || epay) {
      const next = String(L[i + 1] || '').trim();
      kind = next === 'CC' ? 'card' : next === 'ECK' ? 'echeck' : 'unknown';
      if (kind === 'unknown') defects.push(`remittance ${m[4]}: an electronic payment of an unknown type`);
    }
    const check = kind === 'card' ? CARD : kind === 'echeck' ? ECHECK : m[2].slice(-8).padStart(8, '0');
    rows.push({ account: accountKey(m[4]), name: m[1].trim(), check, amount_cents: remit_cents, kind });
  }
  const t = /(\d+)\s+checks?\s*Totals/i.exec(String(text || ''));
  if (!t) defects.push('no printed totals');
  else if (Number(t[1]) !== rows.length) defects.push(`rows read (${rows.length}) do not equal the printed count (${t[1]})`);
  const tot = L.map((l) => /^\s*([\d,]+\.\d{2})\s+([\d,]+\.\d{2})\s*$/.exec(l)).filter(Boolean).pop();
  if (rows.length && (!tot || cents(tot[2]) !== rows.reduce((s, r) => s + r.amount_cents, 0))) defects.push('rows do not add up to the printed total');
  return { date: firstDate(text), epay, rows, defects };
}

/** Summary report text -> { date, epay, associations: { code: { last4, cents, count, name } }, defects } */
function parseSummaryText(text) {
  const L = lines(text); const by = {}; const defects = [];
  const epay = /ECHECK/i.test(String(text || ''));
  for (let i = 0; i < L.length; i++) {
    const m = /^\s*xx(\d{4})\s+([\d,]+\.\d{2})\s+(\d+)(.*)$/.exec(L[i]);
    if (!m) continue;
    let tail = m[4].trim(); let c = /(\d{3})\s*$/.exec(tail);
    if (!c) { tail = String(L[i + 1] || '').trim(); c = /(\d{3})\s*$/.exec(tail); }
    if (!c) { defects.push(`the association code for account xx${m[1]} could not be read`); continue; }
    if (by[c[1]]) defects.push(`association ${c[1]} is listed twice`);
    by[c[1]] = { last4: m[1], cents: cents(m[2]), count: Number(m[3]), name: tail.replace(/\d{3}\s*$/, '').trim() };
  }
  const ti = L.findIndex((l) => /^\s*Totals\s*:/.test(l));
  const t = ti >= 0 ? L.slice(ti, ti + 3).map((l) => /^\s*([\d,]+\.\d{2})\s+(\d+)\s*$/.exec(l)).find(Boolean) : null;
  const v = Object.values(by);
  if (!t) defects.push('no printed totals');
  else if (Number(t[2]) !== v.reduce((s, x) => s + x.count, 0) || cents(t[1]) !== v.reduce((s, x) => s + x.cents, 0)) defects.push('the associations do not add up to the printed totals');
  return { date: firstDate(text), epay, associations: by, defects };
}

/**
 * PURE. A parsed TXT against its reports of the same date. reports: { epay_detail, epay_summary, check_detail, check_summary }
 * (each parsed by the functions above, or undefined). -> { ok, problems, records (+ bank_name, bank_last4) }
 */
function tieOutText(txt, reports = {}) {
  const problems = [...(txt.defects || []).map((d) => `TXT ${d}`)];
  const records = (txt.records || []).map((r) => ({ ...r }));
  for (const [side, is] of [['check', (r) => r.kind === 'check'], ['epay', (r) => r.kind !== 'check']]) {
    const R = records.filter(is);
    const detail = reports[`${side}_detail`]; const summary = reports[`${side}_summary`];
    if (!R.length && !detail && !summary) continue;
    const label = side === 'check' ? 'lockbox check' : 'e-payment';
    if (!detail || !summary) { problems.push(`${label} records need both the Detail and the Summary report of ${txt.file_date}`); continue; }
    for (const [n, p] of [['Detail', detail], ['Summary', summary]]) {
      for (const d of p.defects) problems.push(`${label} ${n}: ${d}`);
      if (p.date !== txt.file_date) problems.push(`${label} ${n} is dated ${p.date}, the file ${txt.file_date}`);
    }
    const pool = detail.rows.slice();
    for (const r of R) {
      const want = r.kind === 'check' ? r.check_number : r.kind === 'card' ? CARD : ECHECK;
      const k = pool.findIndex((d) => d.account === r.account && d.amount_cents === r.amount_cents && d.kind === r.kind && d.check === want);
      if (k < 0) { problems.push(`line ${r.line}: no matching row on the ${label} Detail report`); continue; }
      r.bank_name = pool[k].name; pool.splice(k, 1);
    }
    if (pool.length) problems.push(`${pool.length} ${label} Detail row(s) are not in the TXT`);
    const by = {};
    for (const r of R) { const a = by[r.association_code] = by[r.association_code] || { count: 0, cents: 0 }; a.count++; a.cents += r.amount_cents; }
    for (const code of new Set([...Object.keys(by), ...Object.keys(summary.associations)])) {
      const a = by[code]; const s = summary.associations[code];
      if (!a || !s || a.count !== s.count || a.cents !== s.cents) problems.push(`association ${code}: the TXT and the ${label} Summary differ`);
    }
    for (const r of R) r.bank_last4 = (summary.associations[r.association_code] || {}).last4 || null;
  }
  return { ok: problems.length === 0, problems, records };
}

/** Which iRemit report a ZIP entry is, from its name and its printed content (both must agree). */
function reportKind(name, text) {
  const n = String(name || ''); const t = String(text || '');
  const m = /(Detail|Summary|Images)(\d{4})\.pdf$/i.exec(n);
  if (!m) return null;
  const epay = /ECHECK/i.test(n);
  const kind = m[1].toLowerCase();
  if (kind === 'images') return { kind: 'images', mmdd: m[2] };
  if (kind === 'detail' && !/checks?\s*Totals/i.test(t)) return null;
  if (kind === 'summary' && !/Summary Report/i.test(t)) return null;
  return { kind: `${epay ? 'epay' : 'check'}_${kind}`, mmdd: m[2] };
}

module.exports = { parseDetailText, parseSummaryText, tieOutText, reportKind };
