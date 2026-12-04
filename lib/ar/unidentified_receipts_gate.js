// ============================================================================
// lib/ar/unidentified_receipts_gate.js  (Ed 2026-12-01)
// ----------------------------------------------------------------------------
// Ed: "Add the unidentified-receipts safeguard to interest posting." An interest run
// (including a catch-up) is BLOCKED while the association's unidentified-receipts
// account (role unidentified_receipts, e.g. 2420 Unidentified Receipts) holds any
// OPEN receipt dated on or before the run's calculation cutoff: money received whose
// owner is not yet known may be an owner's payment, and that owner would be charged
// interest on principal already paid. The open items are listed on the run.
//
// In addition to (never instead of) the existing payment-history guards
// (monthly_runs.paymentHistoryGate: receipt gap, bank reconciliations).
// Enforced when an interest run or a catch-up is prepared AND again at approval
// (monthly_runs.approveAndPost), so a receipt recorded after preparation still blocks.
//
// Open item: a counted credit to the account whose amount has not been cleared by a
// counted debit to it (any date: an item identified since is no longer open). Debits
// clear the credit of the same amount first (oldest first), then the oldest credits.
//
// ISOLATION (Ed 2026-12-03: "Do not impose an association-wide hold where the risk can reasonably be
// isolated"; interest authority v2 condition hold_only_affected_accounts). An open receipt can only change
// the interest of the owner who paid it, so each one holds only the lots that could have paid it, for months
// whose cutoff is on or after its date (isolate / candidatesFor):
//   applied   Kat's prepared application of the receipt (an unposted unid-<JE ref>-<lot> item of her journal-entry run,
//             with its remittance evidence) names the lot(s) for the whole amount: those lots only.
//   identity  the receipt (or the entry it came from) names the payer's account number: that lot only. A named
//             account that is no lot's known account holds only the lots whose owner on that date has no account
//             number on record (the account could be theirs); none, when every owner's account is known.
//   amount    otherwise the lots with evidence of the same amount: the balance on the receipt date equals it, a
//             charge of exactly that amount on or before it, or a recorded payment of exactly that amount.
//   none      no payer account and no lot with that amount: it cannot be narrowed, and it still blocks the run
//             (as before), with that evidence in the text.
// Fail closed: when the owner ledger cannot be read, every open receipt blocks as before.
// ============================================================================
const { fetchAllQuery } = require('../db/fetch_all');

const day = (d) => String(d || '').slice(0, 10);
const money = (c) => `$${(Number(c) / 100).toFixed(2)}`;

// PURE. lines: [{ id, debit_cents, credit_cents, posting_date, reference, memo }] (counted only)
// -> open credits [{ id, posting_date, reference, memo, amount_cents, open_cents }], oldest first.
function openItems(lines) {
  const byDate = (a, b) => day(a.posting_date).localeCompare(day(b.posting_date)) || String(a.reference || '').localeCompare(String(b.reference || '')) || String(a.id).localeCompare(String(b.id));
  const credits = lines.filter((l) => Number(l.credit_cents || 0) > 0).sort(byDate)
    .map((l) => ({ id: l.id, posting_date: day(l.posting_date), reference: l.reference || null, memo: l.memo || null, amount_cents: Number(l.credit_cents), open_cents: Number(l.credit_cents),
      ...(l.journal_entry_id ? { journal_entry_id: l.journal_entry_id } : {}), ...(l.description ? { description: l.description } : {}), ...(l.source_reference ? { source_reference: l.source_reference } : {}) }));
  const debits = lines.filter((l) => Number(l.debit_cents || 0) > 0).sort(byDate).map((l) => Number(l.debit_cents));
  const rest = [];
  for (const d of debits) {
    const exact = credits.find((c) => c.open_cents === d && c.open_cents === c.amount_cents);
    if (exact) exact.open_cents = 0; else rest.push(d);
  }
  for (let d of rest) for (const c of credits) { if (d <= 0) break; const take = Math.min(d, c.open_cents); c.open_cents -= take; d -= take; }
  return credits.filter((c) => c.open_cents > 0);
}

// PURE. The run's exception for the open items dated on or before the cutoff (null when none).
function gateException(items, cutoff, accountLabel = '2420 Unidentified Receipts') {
  const hit = items.filter((i) => i.posting_date <= day(cutoff));
  if (!hit.length) return null;
  const total = hit.reduce((t, i) => t + i.open_cents, 0);
  return { code: 'unidentified_receipts_open', severity: 'blocking', cutoff: day(cutoff), total_cents: total,
    items: hit.map((i) => ({ line_id: i.id, posting_date: i.posting_date, reference: i.reference, open_cents: i.open_cents, memo: i.memo })),
    text: `${hit.length} unidentified receipt(s) totaling ${money(total)} in ${accountLabel} are dated on or before ${day(cutoff)} and still open (${hit.slice(0, 10).map((i) => `${i.reference || 'entry'} ${i.posting_date} ${money(i.open_cents)}`).join('; ')}${hit.length > 10 ? '; ...' : ''}). Any of them may be an owner's payment: identify and apply them, then refresh this run. Interest is not charged until then.` };
}

// The unidentified-receipts accounts of a community: the account role, else account 2420.
async function accountsFor(supabase, community_id) {
  const { data: roles, error } = await supabase.from('community_account_roles').select('account_id').eq('community_id', community_id).eq('role', 'unidentified_receipts').limit(5);
  if (error) throw new Error(`unidentified receipts role: ${error.message}`);
  const ids = (roles || []).map((r) => r.account_id).filter(Boolean);
  if (ids.length) return ids;
  const { data: coa, error: ce } = await supabase.from('chart_of_accounts').select('id').eq('community_id', community_id).eq('account_number', '2420').limit(5);
  if (ce) throw new Error(`account 2420: ${ce.message}`);
  return (coa || []).map((a) => a.id);
}

/** Open unidentified receipts (any date) for a community, from the GL as it stands. */
async function loadOpenItems(supabase, community_id) {
  const ids = await accountsFor(supabase, community_id);
  if (!ids.length) return { configured: false, items: [] };
  const tbd = require('../accounting/trial_balance_detail');
  const raw = await fetchAllQuery(() => supabase.from('journal_entry_lines')
    .select('id, journal_entry_id, account_id, debit_cents, credit_cents, memo, journal_entries!inner(community_id, posting_date, status, void_reversal_je_id, reference, description, source_reference)')
    .in('account_id', ids).eq('journal_entries.community_id', community_id));
  const lines = raw.map((l) => tbd.flatten(l)).filter((l) => tbd.counted(l));
  return { configured: true, items: openItems(lines) };
}

// ---- isolation -------------------------------------------------------------------------------
const ACCOUNT_RE = /\baccount\s*(?:#|no\.?|number)?\s*:?\s*(\d{6,12})\b/ig;
const JE_REF_RE = /\bJE-\d{4}-\d{3,6}\b/g;
/** PURE: owner account numbers a receipt's text names ("account 10516983"). */
function accountNumbersIn(texts = []) {
  const out = new Set();
  for (const t of texts) { const s = String(t || ''); let m; ACCOUNT_RE.lastIndex = 0; while ((m = ACCOUNT_RE.exec(s))) out.add(m[1]); }
  return [...out];
}

/**
 * PURE: the lots that could have paid one open receipt.
 *   item  { posting_date, open_cents, account_numbers: [...] }
 *   inp   { rows (committed owner ledger), tenures, properties }
 * -> { basis: 'identity' | 'identity_unmapped' | 'identity_external' | 'amount' | 'none', property_ids, evidence }
 */
function candidatesFor(item, inp = {}) {
  const d = day(item.posting_date); const amt = Number(item.open_cents || 0);
  const props = inp.properties || []; const tenures = inp.tenures || []; const rows = inp.rows || [];
  const known = new Map();
  for (const p of props) for (const k of [p.vantaca_account_id, p.trusted_account_number]) if (k) known.set(String(k), p.id);
  for (const t of tenures) if (t.vantaca_account_id) known.set(String(t.vantaca_account_id), t.property_id);
  const ap = item.applications || [];
  if (ap.length && ap.reduce((t, a) => t + Number(a.amount_cents || 0), 0) === amt) {
    return { basis: 'applied', property_ids: [...new Set(ap.map((a) => a.property_id))], evidence: `Kat's prepared application names ${[...new Set(ap.map((a) => a.address || a.property_id))].join(', ')}` };
  }
  const nums = (item.account_numbers || []).map(String);
  if (nums.length) {
    const hit = [...new Set(nums.map((n) => known.get(n)).filter(Boolean))];
    if (hit.length) return { basis: 'identity', property_ids: hit, evidence: `the receipt names account ${nums.join(', ')}` };
    // The named account is no lot's known account: only an owner whose own account number is not on record could hold it.
    const unknown = [...new Set(tenures.filter((t) => t.kind === 'owner' && !t.vantaca_account_id && (!t.start_date || day(t.start_date) <= d) && (!t.end_date || day(t.end_date) >= d)).map((t) => t.property_id))];
    if (unknown.length) return { basis: 'identity_unmapped', property_ids: unknown, evidence: `the receipt names account ${nums.join(', ')}, which is no lot's account on record; held: the lots whose owner on ${d} has no account number on record` };
    return { basis: 'identity_external', property_ids: [], evidence: `the receipt names account ${nums.join(', ')}; every owner's account on ${d} is on record and none is that account, so it is not this association's owners' payment` };
  }
  const ids = new Set();
  const bal = new Map();
  for (const r of rows) {
    if (!r.property_id || day(r.transaction_date) > d) continue;
    bal.set(r.property_id, (bal.get(r.property_id) || 0) + Number(r.amount_cents || 0));
    if (Number(r.amount_cents) === amt) ids.add(r.property_id);   // a charge of exactly that amount on or before the receipt
  }
  for (const [pid, b] of bal) if (b === amt) ids.add(pid);
  for (const r of rows) if (r.property_id && Number(r.amount_cents) === -amt) ids.add(r.property_id);   // a payment of that amount, any date
  for (const a of ap) ids.add(a.property_id);   // a partial prepared application: its lots, plus the amount evidence
  if (ids.size && !ap.length) return { basis: 'amount', property_ids: [...ids], evidence: `${ids.size} lot(s) with a balance on ${d}, a charge on or before it, or a recorded payment of exactly ${money(amt)}` };
  if (ids.size && amountOnly(rows, amt, d)) return { basis: 'amount', property_ids: [...ids], evidence: `a partial prepared application plus lot(s) with ${money(amt)} on the ledger` };
  return { basis: 'none', property_ids: [], evidence: ap.length ? `Kat's prepared application covers ${money(ap.reduce((t, a) => t + Number(a.amount_cents || 0), 0))} of ${money(amt)}; the rest has no payer account and no lot with that amount` : `no payer account on the receipt and no lot with a balance, charge or payment of ${money(amt)}` };
}

// Any lot with amount evidence for the receipt (used when a prepared application covers only part of it).
function amountOnly(rows, amt, d) { return (rows || []).some((r) => r.property_id && (Number(r.amount_cents) === -amt || (Number(r.amount_cents) === amt && day(r.transaction_date) <= d))); }

/** Kat's prepared (unposted) applications of unidentified receipts, by the receipt's entry reference. */
async function preparedApplications(supabase, community_id) {
  const { data, error } = await supabase.from('accounting_runs').select('id, preview').eq('community_id', community_id).eq('process', 'journal_entry').in('status', ['prepared', 'approved', 'held']).limit(200);
  if (error) throw new Error(`prepared applications: ${error.message}`);
  const out = new Map();
  for (const r of data || []) for (const i of ((r.preview || {}).items || [])) {
    const m = /^unid-(JE-\d{4}-\d+)-/.exec(String(i && i.id || ''));
    const h = i && i.homeowner;
    if (!m || !h || !h.property_id || i.already) continue;
    const list = out.get(m[1]) || []; list.push({ property_id: h.property_id, address: h.address || null, amount_cents: Number(h.amount_cents || i.amount_cents || 0), run_id: r.id }); out.set(m[1], list);
  }
  return out;
}

/** The receipt's own words and those of the entry it came from ("Unidentified receipt from JE-2026-00514"), same association. */
async function identityTexts(supabase, community_id, items) {
  const refs = [...new Set(items.flatMap((i) => String(`${i.memo || ''} ${i.description || ''}`).match(JE_REF_RE) || []))];
  const ids = [...new Set(items.map((i) => i.journal_entry_id).filter(Boolean))];
  const byRef = new Map(); const byId = new Map();
  if (refs.length) {
    const { data, error } = await supabase.from('journal_entries').select('id, reference, description, notes, source_reference').eq('community_id', community_id).in('reference', refs.slice(0, 200));
    if (error) throw new Error(`receipt source entries: ${error.message}`);
    for (const j of data || []) byRef.set(j.reference, j);
  }
  if (ids.length) {
    const { data, error } = await supabase.from('journal_entries').select('id, reference, description, notes, source_reference').in('id', ids.slice(0, 200));
    if (error) throw new Error(`receipt entries: ${error.message}`);
    for (const j of data || []) byId.set(j.id, j);
  }
  const words = (j) => (j ? [j.description, j.notes, j.source_reference] : []);
  return items.map((i) => accountNumbersIn([i.memo, i.description, i.source_reference, ...words(byId.get(i.journal_entry_id)),
    ...(String(`${i.memo || ''} ${i.description || ''}`).match(JE_REF_RE) || []).flatMap((r) => words(byRef.get(r)))]));
}

/**
 * Isolate the open receipts dated on or before `cutoff`.
 * -> { blocking: [the run-level exception for receipts that cannot be narrowed], info (null | the isolated receipts and
 *      the lots they hold), lots: [{ property_id, address, receipts: [{ reference, date, amount_cents, basis }] }] }
 * inp: the owner ledger (lib/ar/monthly_interest.loadInputs) when the caller already has it.
 */
async function isolate(supabase, { community_id, cutoff, inp = null }) {
  const { items } = await loadOpenItems(supabase, community_id);
  const hit = items.filter((i) => i.posting_date <= day(cutoff));
  if (!hit.length) return { blocking: [], info: null, lots: [] };
  let ledger = inp; let nums; let apps;
  try {
    if (!ledger) ledger = await require('./monthly_interest').loadInputs(supabase, community_id);
    nums = await identityTexts(supabase, community_id, hit);
    apps = await preparedApplications(supabase, community_id);
  } catch (e) {
    console.warn('[unidentified_receipts_gate] isolation unavailable, the run is held (fail closed)', JSON.stringify({ community_id, error: e.message }));
    return { blocking: [gateException(items, cutoff)], info: null, lots: [] };
  }
  const addr = new Map((ledger.properties || []).map((p) => [p.id, p.street_address || p.id]));
  const lots = new Map(); const narrowed = []; const open = [];
  hit.forEach((it, n) => {
    const c = candidatesFor({ ...it, account_numbers: nums[n], applications: apps.get(it.reference) || [] }, ledger);
    if (c.basis === 'none') { open.push({ ...it, why: c.evidence }); return; }
    narrowed.push({ reference: it.reference, date: it.posting_date, amount_cents: it.open_cents, basis: c.basis, evidence: c.evidence, lots: c.property_ids.length });
    for (const pid of c.property_ids) {
      const l = lots.get(pid) || { property_id: pid, address: addr.get(pid) || pid, receipts: [] };
      l.receipts.push({ reference: it.reference, date: it.posting_date, amount_cents: it.open_cents, basis: c.basis });
      lots.set(pid, l);
    }
  });
  const blocking = [];
  if (open.length) {
    const x = gateException(open, cutoff);
    x.text = `${x.text.replace(/ Any of them may be an owner's payment:.*$/, '')} ${open.length === 1 ? 'It' : 'They'} cannot be narrowed to particular lots (${open.slice(0, 10).map((o) => `${o.reference || 'entry'}: ${o.why}`).join('; ')}), so any owner could be the payer: identify and apply ${open.length === 1 ? 'it' : 'them'}, then refresh this run. Interest is not charged until then.`;
    x.cannot_narrow = true;
    blocking.push(x);
  }
  const info = narrowed.length ? { code: 'unidentified_receipts_isolated', severity: 'info', cutoff: day(cutoff), receipts: narrowed, lots: [...lots.values()],
    text: `${narrowed.length} open unidentified receipt(s) narrowed to the lots that could have paid them; only those ${lots.size} lot(s) are held, the rest are charged: ${narrowed.slice(0, 10).map((r) => `${r.reference} ${r.date} ${money(r.amount_cents)} (${r.evidence})`).join('; ')}.` } : null;
  return { blocking, info, lots: [...lots.values()] };
}

/** PURE: hold the candidate lots' items (marked as exceptions with the reason); returns how many were held. */
function applyHolds(items, lots) {
  const by = new Map((lots || []).map((l) => [l.property_id, l]));
  let n = 0;
  for (const i of items || []) {
    const l = by.get(i.property_id);
    if (!l || i.skip || !(Number(i.interest_cents) > 0)) continue;
    if ((i.flags || []).some((f) => f.code === 'unidentified_receipt_candidate')) continue;
    i.flags = [...(i.flags || []), { code: 'unidentified_receipt_candidate', text: `Could be the payer of unidentified receipt ${l.receipts.map((r) => `${r.reference} ${r.date} ${money(r.amount_cents)}`).join(', ')}: held until it is identified and applied.` }];
    i.exception = true; n++;
  }
  return n;
}

/** The blocking exceptions for a run whose calculation cutoff is `cutoff` ([] when clear): receipts that cannot be narrowed. */
async function gate(supabase, { community_id, cutoff, inp = null }) {
  return (await isolate(supabase, { community_id, cutoff, inp })).blocking;
}

module.exports = { openItems, gateException, loadOpenItems, gate, isolate, candidatesFor, accountNumbersIn, applyHolds, accountsFor };
