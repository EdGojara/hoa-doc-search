// ============================================================================
// lib/ar/vantaca_receipts.js  (Ed 2026-10-31; reconcile-first rework Ed 2026-12-03)
// ----------------------------------------------------------------------------
// Vantaca homeowner receipts (Vantaca Pay Payout Contents + Deposit Register) after the GL cutover,
// RECONCILED against trustEd before anything posts. Ed 2026-12-03: "First reconcile each proposed receipt
// against trustEd homeowner ledgers, Vantaca receipt IDs, deposit registers, bank settlements and existing GL
// entries. Identify actual missing payments separately from duplicates, unmatched deposits and incomplete
// evidence. ... Do not manufacture bank deposits or duplicate GL postings."
//
//   read       lib/onboarding/adapters/vantaca; every report ties to its own printed total
//   normalize  (pure) one item per receipt line with a stable Vantaca identity (vantaca_ref). The same line
//              on several downloaded reports (overlapping windows, the same report saved twice) is ONE receipt:
//              per identity the receipt count is the most any single report shows; every further copy is
//              bucket (c). An online payment on both the Payout Contents and the Deposit Register is one receipt.
//   plan       (pure) every receipt lands in exactly one bucket (or is out of scope: before the cutover, outside
//              the window, or not a homeowner receipt, e.g. a processor fee or bank interest):
//                a  already_in_trusted   matched to an owner-ledger receipt, a receipt identity or a GL entry
//                b  missing              traced to a bank settlement whose deposit is already in the GL
//                                        (undeposited funds or unidentified receipts) with an unapplied
//                                        remainder that covers it, and not recorded on the owner ledger
//                c  duplicate_in_source  a further copy of a receipt already counted (overlapping reports)
//                d  unmatched_deposit    receipt detail with no bank settlement although the statement is on
//                                        file, a bank settlement not in the GL, or a Vantaca bank deposit with
//                                        no receipt detail
//                e  incomplete_evidence  account not identifiable, statement not imported, deposit booked
//                                        somewhere this import does not apply, remainder too small, closed
//                                        period, unreadable line
//   post       only bucket b, through the accounting engine (lib/accounting/posting.postJournalEntry): one GL
//              entry per receipt on its original transaction date, Dr the account the deposit already sits in
//              (1020 undeposited funds, or 2420 unidentified receipts) / the owner receipt as owner activity
//              (the engine writes the owner-ledger row, classifies receivable vs prepaid, and records the
//              receipt identity in the same transaction). No cash line is ever written: the deposit is already
//              in the GL. Idempotent on the Vantaca receipt: GL source_reference VRCPT:<community>:<hash of ref>
//              (unique, migration 598) and receipt identity vantaca_receipt:<ref> (unique, migration 599).
//
// Matching tolerances (documented, applied in this order; amounts are always EXACT to the cent):
//   identity  the receipt's vantaca_ref (or a 10/11 Canyon Gate legacy ref) on a committed owner-ledger row, a
//             receipt identity vantaca_receipt:<ref>, or the bank_rec_payouts line of the same payout date,
//             transaction date, account and amount whose identity vantaca_payout:<id> exists.
//   ledger    a committed owner-ledger payment on the same Vantaca account or property, dated within
//             LEDGER_DAYS of the transaction date or the settlement date. Each ledger row matches one receipt.
//   split     a register check whose number appears on several ledger payments of the same property within
//             LEDGER_DAYS that sum to the check.
//   gl        a posted GL credit to the receivable with the same property and amount within LEDGER_DAYS.
//   return    a returned payment / refund: a committed reversal or refund row (amount > 0) on the same property
//             within RETURN_DAYS of the settlement date.
//   bank      the settlement's net (payout net of fees and returns; a register deposit date's total) equals one
//             bank statement line, dated from BANK_BEFORE days before to BANK_AFTER days after the settlement.
//   deposit   a posted GL entry debiting a cash account for that net within DEPOSIT_DAYS of the bank line.
//
// Record ownership: owner-ledger rows, GL entries and receipt identities = association_record; reconciliation
// runs and items (migration 598) = workpaper; the dry-run report = workpaper.
// ============================================================================
const crypto = require('crypto');
const { fetchAll, fetchAllQuery } = require('../db/fetch_all');

const SOURCE = 'vantaca_receipt';
const LEGACY_SOURCES = ['vantaca_pay_payout_contents', 'vantaca_deposit_register'];
const LEDGER_DAYS = 7;
const RETURN_DAYS = 10;
const BANK_BEFORE = 1;
const BANK_AFTER = 5;
const DEPOSIT_DAYS = 5;
const BUCKETS = ['already_in_trusted', 'missing', 'duplicate_in_source', 'unmatched_deposit', 'incomplete_evidence'];
const OUT_OF_SCOPE = ['before_cutover', 'outside_window', 'not_homeowner_receipt'];
const BUCKET_LETTER = { already_in_trusted: 'a', missing: 'b', duplicate_in_source: 'c', unmatched_deposit: 'd', incomplete_evidence: 'e' };

const money = (c) => `${c < 0 ? '-' : ''}$${(Math.abs(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const sha = (s, n = 16) => crypto.createHash('sha256').update(s).digest('hex').slice(0, n);
const addDays = (d, n) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const dayDiff = (a, b) => Math.abs((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86400000);
const near = (d, it, days) => dayDiff(d, it.trxn_date) <= days || (it.settle_date && dayDiff(d, it.settle_date) <= days);
const provOf = (r) => ({ artifact_sha256: r.provenance.artifact_sha256, ...r.provenance.locator, raw: r.provenance.raw });
const must = async (q, what) => { const { data, error } = await q; if (error) throw Object.assign(new Error(`${what}: ${error.message}`), { code: error.code }); return data; };
const normChk = (s) => String(s || '').replace(/^0+/, '').trim();

// The GL source reference of one Vantaca receipt's entry (unique per community, migration 598).
const entryRef = (communityId, ref) => `VRCPT:${String(communityId).slice(0, 8)}:${sha(ref, 24)}`;
// The receipt identity of an imported receipt (unique per community, migration 599).
const identityRef = (ref) => `vantaca_receipt:${ref}`;

// ---------------------------------------------------------------------------
// 1) Normalize (pure)
// ---------------------------------------------------------------------------
function tupleOf(it) {
  if (it.source === 'vantaca_pay') return `VPAY:${it.settle_date}:${it.trxn_date}:${it.account || 'FEE'}:${it.signed_cents}`;
  if (it.method === 'online') return `VDEPONLINE:${it.trxn_date}:${it.account}:${it.signed_cents}`;
  return `VDEP:${it.settle_date}:${it.account}:${it.check_number}:${it.signed_cents}`;
}

function categorize(r) {
  if (r.type === 'Fee') return 'processor_fee';
  if (r.type === 'Refund') return r.source_account_key && r.method ? 'owner_refund' : 'returned_payment';
  if (r.type === 'Payment') return r.amount_cents > 0 ? 'payment' : 'unreadable';
  return 'unreadable';
}

function payoutItems(rep) {
  return rep.rows.map((r) => ({
    source: 'vantaca_pay', category: categorize(r), account: r.source_account_key || null,
    trxn_date: r.trxn_date, settle_date: r.payout_date, signed_cents: r.amount_cents, amount_cents: Math.abs(r.amount_cents),
    method: r.method || null, check_number: null, description: r.description, bank_last4: r.bank_last4 || null,
    report: 'vantaca_pay_payouts', provenance: provOf(r), corroborated_by: null,
  }));
}

function registerItems(rep, excluded) {
  const out = [];
  for (const r of rep.rows) {
    const prov = provOf(r);
    if (r.item_kind === 'deposit_other') { excluded.push({ reason: 'not_homeowner_receipt', note: `${r.section || ''}: ${r.description}`.trim(), date: r.date, amount_cents: r.amount_cents, provenance: prov }); continue; }
    const check = r.item_kind === 'deposit_check';
    out.push({
      source: 'deposit_register', category: r.amount_cents > 0 ? 'payment' : 'unreadable', account: r.source_account_key,
      trxn_date: r.deposit_date, settle_date: check ? r.deposit_date : null, signed_cents: r.amount_cents, amount_cents: Math.abs(r.amount_cents),
      method: check ? 'check' : 'online', check_number: check ? r.check_number : null, description: r.description, bank_last4: null, section: r.section,
      report: 'deposit_register', provenance: prov, corroborated_by: null,
    });
  }
  return out;
}

// Identities within one report: identical lines get #1, #2 in report order (two real receipts).
function withRefs(items) {
  const seen = {};
  for (const it of items) { it.tuple = tupleOf(it); seen[it.tuple] = (seen[it.tuple] || 0) + 1; it.vantaca_ref = `${it.tuple}#${seen[it.tuple]}`; }
  return items;
}

// Across reports: the first report that shows a ref keeps it; the same ref on another report is a copy.
function mergeReports(perReport, duplicates) {
  const kept = new Map();
  for (const items of perReport) {
    for (const it of items) {
      const first = kept.get(it.vantaca_ref);
      if (first) { duplicates.push({ ...it, bucket: 'duplicate_in_source', reason: 'same_line_on_another_report', duplicate_of: { vantaca_ref: first.vantaca_ref, artifact_sha256: first.provenance.artifact_sha256 } }); continue; }
      kept.set(it.vantaca_ref, it);
    }
  }
  return [...kept.values()];
}

function normalizeReceipts({ payouts = [], registers = [] }) {
  const excluded = []; const duplicates = []; const coverage = [];
  for (const rep of payouts) if (rep.period) coverage.push(rep.period);
  const pay = mergeReports(payouts.map((rep) => withRefs(payoutItems(rep))), duplicates);
  const reg = mergeReports(registers.map((rep) => withRefs(registerItems(rep, excluded))), duplicates);
  // Bank interest etc. appears once per report copy: keep one per identical line.
  const exSeen = new Set(); const ex = [];
  for (const e of excluded) { const k = `${e.date}|${e.amount_cents}|${e.note}`; if (exSeen.has(k)) continue; exSeen.add(k); ex.push(e); }
  const items = [...pay];
  const onlinePool = pay.filter((i) => i.category === 'payment');
  for (const it of reg) {
    if (it.method !== 'online') { items.push(it); continue; }
    // An online payment on the register is settled by the payout report: one receipt, not two.
    const hit = onlinePool.find((p) => !p.corroborated_by && p.account === it.account && p.amount_cents === it.amount_cents && p.trxn_date === it.trxn_date);
    if (hit) { hit.corroborated_by = { report: 'deposit_register', vantaca_ref: it.vantaca_ref, ...it.provenance }; continue; }
    const covered = coverage.some((c) => it.trxn_date >= c.start && addDays(it.trxn_date, 10) <= c.end);
    items.push({ ...it, hold: covered ? 'online_payment_not_on_payout_report' : 'awaiting_payout_report' });
  }
  return { items, duplicates, excluded: ex };
}

// ---------------------------------------------------------------------------
// 2) Plan (pure)
// ---------------------------------------------------------------------------
// facts = {
//   community: { id, slug, gl_cutover_date }, closedThrough: 'YYYY-MM-DD' | null,
//   accounts: Map vantaca account -> [{ property_id, tenure_id, current }],
//   existingRefs: [vantaca_ref on committed ledger rows / GL notes], identities: Set of `${source_system}|${source_reference}`,
//   payoutLines: [{ id, trxn_date, payout_date, account_ref, amount_cents }]  (bank_rec_payouts),
//   ledgerPayments: [{ id, vantaca_account_id, property_id, date, amount_cents (>0), description, journal_entry_id, source }],
//   ledgerReversals: [{ id, property_id, date, amount_cents (>0), charge_category, source }],
//   glArCredits: [{ line_id, property_id, date, amount_cents, reference, linked }],
//   bankLines: [{ id, bank_account_id, date, amount_cents, description }],
//   statementCoverage: [{ bank_account_id, start, end }],
//   glDeposits: [{ journal_entry_id, reference, date, amount_cents, cash_account, credits: [{ account, amount_cents }] }],
//   accountBalances: { '1020': credit balance cents (positive = unapplied deposits), '2420': ... },
//   gl: { receivable: '1300', undeposited: '1020', unidentified: '2420', cash: ['1000', ...] },
// }
function legacyTuple(ref) {
  const s = String(ref || '').replace(/#\d+$/, '');
  if (s.startsWith('VPAY:')) { const p = s.split(':'); return p.length >= 6 ? p.slice(0, 5).join(':') : s; }
  return s;
}

function settlementKey(it) { return it.settle_date ? `${it.source}|${it.settle_date}|${it.bank_last4 || it.section || ''}` : null; }

function planReceipts(normalized, facts, { from, to } = {}) {
  const cutover = facts.community.gl_cutover_date;
  const have = {};
  for (const r of new Set(facts.existingRefs || [])) { const t = legacyTuple(r); have[t] = (have[t] || 0) + 1; }
  const ids = facts.identities || new Set();
  const usedPay = new Set(); const usedRev = new Set(); const usedGl = new Set(); const usedPayout = new Set();
  const out = [];
  const set = (it, bucket, reason, extra = {}) => Object.assign(it, { bucket, reason, ...extra });

  for (const src of normalized.items) {
    const it = { ...src, bucket: null, reason: null, match: null, evidence: {} };
    out.push(it);
    if (it.category === 'processor_fee') { set(it, 'not_homeowner_receipt', 'processor_fee_netted_in_payout'); continue; }
    if (it.category === 'unreadable') { set(it, 'incomplete_evidence', 'unreadable_line_type'); continue; }
    if (cutover && it.trxn_date < cutover && it.category === 'payment') { set(it, 'before_cutover', 'collected_before_cutover_in_opening_balance'); continue; }
    if (cutover && it.category !== 'payment' && normalized.items.some((p) => p.category === 'payment' && p.account === it.account && p.amount_cents === it.amount_cents && p.trxn_date < cutover && p.settle_date === it.settle_date)) {
      set(it, 'before_cutover', 'returns_pre_cutover_payment_in_same_payout'); continue;
    }
    const windowDate = it.settle_date || it.trxn_date;
    if ((from && windowDate < from) || (to && windowDate > to)) { set(it, 'outside_window', `settled ${windowDate}`); continue; }

    // ---- (a) identity
    if (have[it.tuple] > 0) { have[it.tuple]--; set(it, 'already_in_trusted', 'vantaca_ref_on_owner_ledger'); continue; }
    if (ids.has(`vantaca|${identityRef(it.vantaca_ref)}`)) { set(it, 'already_in_trusted', 'receipt_identity'); continue; }
    if (it.source === 'vantaca_pay') {
      const pl = (facts.payoutLines || []).find((p) => !usedPayout.has(p.id) && p.payout_date === it.settle_date && p.trxn_date === it.trxn_date && String(p.account_ref || '') === String(it.account || '') && Number(p.amount_cents) === it.signed_cents);
      if (pl) { usedPayout.add(pl.id); it.evidence.payout_line_id = pl.id; if (ids.has(`vantaca|vantaca_payout:${pl.id}`)) { set(it, 'already_in_trusted', 'receipt_identity_payout_line', { match: { payout_line_id: pl.id } }); continue; } }
    }

    // ---- account
    const cands = facts.accounts.get(String(it.account)) || [];
    const props = [...new Set(cands.map((c) => c.property_id).filter(Boolean))];
    if (!it.account || !cands.length) { set(it, 'incomplete_evidence', 'account_not_found_in_community'); continue; }
    if (props.length !== 1) { set(it, 'incomplete_evidence', props.length ? 'account_maps_to_several_properties' : 'account_has_no_property'); continue; }
    const tenure = cands.find((c) => c.current) || cands[0];
    it.match = { property_id: props[0], tenure_id: tenure.tenure_id || null, owner: tenure.current ? 'current_owner' : 'former_owner' };

    // ---- (a) owner ledger / GL
    if (it.category === 'payment') {
      const pay = (facts.ledgerPayments || []).find((p) => !usedPay.has(p.id) && p.amount_cents === it.amount_cents
        && (String(p.vantaca_account_id || '') === String(it.account) || p.property_id === it.match.property_id) && near(p.date, it, LEDGER_DAYS));
      if (pay) { usedPay.add(pay.id); set(it, 'already_in_trusted', 'owner_ledger_payment', { matched: { kind: 'ledger', id: pay.id, date: pay.date, source: pay.source, journal_entry_id: pay.journal_entry_id || null } }); continue; }
      if (it.check_number) {
        const parts = (facts.ledgerPayments || []).filter((p) => !usedPay.has(p.id) && p.property_id === it.match.property_id && near(p.date, it, LEDGER_DAYS)
          && new RegExp(`#\\s*0*${normChk(it.check_number)}\\b`).test(p.description || ''));
        if (parts.length > 1 && parts.reduce((s, p) => s + p.amount_cents, 0) === it.amount_cents) {
          parts.forEach((p) => usedPay.add(p.id));
          set(it, 'already_in_trusted', 'owner_ledger_split_check', { matched: { kind: 'ledger_split', ids: parts.map((p) => p.id), journal_entry_ids: parts.map((p) => p.journal_entry_id).filter(Boolean) } }); continue;
        }
      }
      const gl = (facts.glArCredits || []).find((g) => !usedGl.has(g.line_id) && g.property_id === it.match.property_id && g.amount_cents === it.amount_cents && near(g.date, it, LEDGER_DAYS));
      if (gl) { usedGl.add(gl.line_id); set(it, 'already_in_trusted', 'gl_receivable_credit', { matched: { kind: 'gl', line_id: gl.line_id, reference: gl.reference, owner_row_linked: gl.linked } }); continue; }
    } else {
      const rev = (facts.ledgerReversals || []).find((r) => !usedRev.has(r.id) && r.property_id === it.match.property_id && r.amount_cents === it.amount_cents && dayDiff(r.date, it.settle_date || it.trxn_date) <= RETURN_DAYS);
      if (rev) { usedRev.add(rev.id); set(it, 'already_in_trusted', 'owner_ledger_reversal', { matched: { kind: 'ledger_reversal', id: rev.id, date: rev.date, source: rev.source } }); continue; }
    }
    if (it.hold) { set(it, 'incomplete_evidence', it.hold); continue; }
    set(it, 'candidate', null);
  }

  // ---- settlements: bank line and GL deposit for every settlement with a candidate
  const groups = new Map();
  // Every line of a payout (fees, returns, pre-cutover lines included) is part of the amount the bank received.
  for (const it of out) { const k = settlementKey(it); if (!k) continue; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(it); }
  const usedBank = new Set(); const usedDep = new Set();
  const settlements = [];
  const remaining = {};   // journal_entry_id|account -> cents still unapplied
  const balanceLeft = { ...(facts.accountBalances || {}) };
  for (const [k, list] of [...groups.entries()].sort()) {
    const [source, settle] = k.split('|');
    const net = list.reduce((s, i) => s + i.signed_cents, 0);
    const st = { key: k, source, settle_date: settle, items: list.length, net_cents: net, bank_line: null, deposit: null, coverage: null };
    settlements.push(st);
    const cand = list.filter((i) => i.bucket === 'candidate');
    const bank = (facts.bankLines || []).filter((b) => !usedBank.has(b.id) && b.amount_cents === net && b.date >= addDays(settle, -BANK_BEFORE) && b.date <= addDays(settle, BANK_AFTER));
    if (bank.length) { usedBank.add(bank[0].id); st.bank_line = bank[0]; }
    st.coverage = (facts.statementCoverage || []).some((c) => settle >= c.start && settle <= c.end);
    const depDate = st.bank_line ? st.bank_line.date : settle;
    const dep = (facts.glDeposits || []).find((d) => !usedDep.has(d.journal_entry_id) && d.amount_cents === net && dayDiff(d.date, depDate) <= DEPOSIT_DAYS);
    if (dep) { usedDep.add(dep.journal_entry_id); st.deposit = { journal_entry_id: dep.journal_entry_id, reference: dep.reference, date: dep.date, credits: dep.credits }; }
    const evidence = { settlement: k, net_cents: net, bank_line_id: st.bank_line && st.bank_line.id, bank_date: st.bank_line && st.bank_line.date, deposit_reference: st.deposit && st.deposit.reference };
    // Every line carries its settlement's evidence, so Kat sees where an exception's money went.
    for (const it of list) if (it.bucket !== 'candidate') it.evidence = { ...evidence, ...it.evidence };
    if (!cand.length) continue;
    for (const it of cand) {
      Object.assign(it.evidence, evidence);
      if (!st.bank_line) { set(it, st.coverage ? 'unmatched_deposit' : 'incomplete_evidence', st.coverage ? 'no_bank_deposit_for_settlement' : 'bank_statement_not_imported_for_settlement'); continue; }
      if (!st.deposit) { set(it, 'unmatched_deposit', 'bank_deposit_not_in_gl'); continue; }
      const applyTo = st.deposit.credits.find((c) => c.account === facts.gl.undeposited) ? facts.gl.undeposited
        : st.deposit.credits.find((c) => c.account === facts.gl.unidentified) ? facts.gl.unidentified : null;
      if (!applyTo) { set(it, 'incomplete_evidence', `deposit_booked_to_${st.deposit.credits.map((c) => c.account).join('+')}`); continue; }
      const rk = `${st.deposit.journal_entry_id}|${applyTo}`;
      if (remaining[rk] == null) {
        const credited = st.deposit.credits.filter((c) => c.account === applyTo).reduce((s, c) => s + c.amount_cents, 0);
        // What the deposit left unapplied for the receipts not yet recorded: its credit to that account less every
        // other line of the settlement (recorded receipts, fees, returns, pre-cutover lines).
        remaining[rk] = credited - (net - cand.reduce((s, i) => s + i.signed_cents, 0));
      }
      const need = it.category === 'payment' ? it.amount_cents : -it.amount_cents;
      if (it.category !== 'payment') { set(it, 'incomplete_evidence', 'return_not_on_owner_ledger'); continue; }
      if (remaining[rk] < need || (balanceLeft[applyTo] != null && balanceLeft[applyTo] < need)) { set(it, 'incomplete_evidence', 'deposit_remainder_does_not_cover_receipt', { evidence: { ...it.evidence, remainder_cents: remaining[rk] } }); continue; }
      if (facts.closedThrough && it.trxn_date <= facts.closedThrough) { set(it, 'incomplete_evidence', `closed_period_through_${facts.closedThrough}`); continue; }
      remaining[rk] -= need; if (balanceLeft[applyTo] != null) balanceLeft[applyTo] -= need;
      set(it, 'missing', applyTo === facts.gl.unidentified ? 'deposit_in_unidentified_receipts' : 'deposit_in_undeposited_funds', { apply_to: applyTo });
    }
  }
  // Candidates without a settlement date (register online payments) were held above; anything left is incomplete.
  for (const it of out) if (it.bucket === 'candidate') set(it, 'incomplete_evidence', 'no_settlement_date');

  // ---- (d) reverse direction: Vantaca deposits on the bank with no receipt detail in the window
  const bankOnly = (facts.bankLines || []).filter((b) => !usedBank.has(b.id) && b.amount_cents > 0 && /vantaca|remote dep|rdc|mobile dep/i.test(b.description || '')
    && (!from || b.date >= from) && (!to || b.date <= to))
    .map((b) => { const dep = (facts.glDeposits || []).find((d) => !usedDep.has(d.journal_entry_id) && d.amount_cents === b.amount_cents && dayDiff(d.date, b.date) <= DEPOSIT_DAYS);
      if (dep) usedDep.add(dep.journal_entry_id);
      return { ...b, bucket: 'unmatched_deposit', reason: dep ? 'bank_deposit_without_vantaca_receipt_detail_in_gl' : 'bank_deposit_without_vantaca_receipt_detail_not_in_gl', gl_reference: dep ? dep.reference : null }; });
  return { items: out, duplicates: normalized.duplicates || [], excluded: normalized.excluded || [], settlements, bank_only: bankOnly, postings: buildPostings(out, facts), reconciliation: { ...reconcile(normalized, out), bank_only: { count: bankOnly.length, cents: bankOnly.reduce((s, b) => s + b.amount_cents, 0), in_gl: bankOnly.filter((b) => b.gl_reference).length } } };
}

// One engine posting per bucket-b receipt.
function buildPostings(items, facts) {
  return items.filter((i) => i.bucket === 'missing').map((it) => ({
    vantaca_ref: it.vantaca_ref, source_reference: entryRef(facts.community.id, it.vantaca_ref), posting_date: it.trxn_date, apply_to: it.apply_to,
    amount_cents: it.amount_cents, property_id: it.match.property_id, tenure_id: it.match.tenure_id, account: it.account,
    receipt: { source_system: 'vantaca', source_reference: identityRef(it.vantaca_ref), payment_date: it.trxn_date, account_ref: it.account },
    description: `Homeowner payment ${it.account}: ${it.method === 'check' ? `check #${it.check_number}` : `Vantaca Pay ${it.method || ''}`.trim()} ${it.trxn_date} (deposited ${it.evidence.bank_date})`.replace(/\s+/g, ' '),
    evidence: it.evidence,
  }));
}

// Every unique receipt in exactly one bucket or out-of-scope status; copies counted separately; ties to source.
function reconcile(normalized, items) {
  const all = [...BUCKETS, ...OUT_OF_SCOPE];
  const table = Object.fromEntries(all.map((b) => [b, { count: 0, cents: 0 }]));
  for (const it of items) { const row = table[it.bucket]; if (!row) throw new Error(`receipt ${it.vantaca_ref} has no bucket`); row.count++; row.cents += it.signed_cents; }
  for (const d of normalized.duplicates || []) { table.duplicate_in_source.count++; table.duplicate_in_source.cents += d.signed_cents; }
  const sourceCount = items.length + (normalized.duplicates || []).length;
  const sourceCents = items.reduce((s, i) => s + i.signed_cents, 0) + (normalized.duplicates || []).reduce((s, i) => s + i.signed_cents, 0);
  const sumCount = all.reduce((s, b) => s + table[b].count, 0); const sumCents = all.reduce((s, b) => s + table[b].cents, 0);
  return { by_bucket: table, source_count: sourceCount, source_cents: sourceCents, every_item_in_one_bucket: sumCount === sourceCount && sumCents === sourceCents,
    corroborated_online: items.filter((i) => i.corroborated_by).length, excluded_non_receipt: { count: (normalized.excluded || []).length, cents: (normalized.excluded || []).reduce((s, e) => s + e.amount_cents, 0) } };
}

// Effect on owner balances if bucket b posts: accounts changed and total.
function balanceEffect(plan) {
  const by = {};
  for (const p of plan.postings) by[p.property_id] = (by[p.property_id] || 0) - p.amount_cents;
  return { accounts_changed: Object.keys(by).length, total_cents: Object.values(by).reduce((s, v) => s + v, 0) };
}

// ---------------------------------------------------------------------------
// 3) Facts (read-only)
// ---------------------------------------------------------------------------
async function loadFacts(supabase, communityId, { from }) {
  const [community] = await must(supabase.from('communities').select('id, slug, name, gl_cutover_date, management_company_id').eq('id', communityId), 'community');
  if (!community) throw new Error(`community ${communityId} not found`);
  const cutover = community.gl_cutover_date;
  const since = addDays(cutover || from, -Math.max(LEDGER_DAYS, RETURN_DAYS));

  const tenures = await fetchAll(supabase, 'ownership_tenures', { select: 'id, property_id, vantaca_account_id, kind, end_date', filters: { community_id: communityId } });
  const props = await fetchAll(supabase, 'properties', { select: 'id, vantaca_account_id', filters: { community_id: communityId } });
  const accounts = new Map();
  const add = (acct, v) => { if (!acct) return; const a = accounts.get(String(acct)) || []; if (!a.some((x) => x.property_id === v.property_id && x.tenure_id === v.tenure_id)) a.push(v); accounts.set(String(acct), a); };
  for (const t of tenures) if (t.kind === 'owner') add(t.vantaca_account_id, { property_id: t.property_id, tenure_id: t.id, current: !t.end_date });
  for (const p of props) if (!(accounts.get(String(p.vantaca_account_id)) || []).length) add(p.vantaca_account_id, { property_id: p.id, tenure_id: null, current: true });

  const batches = await fetchAll(supabase, 'transaction_upload_batches', { select: 'id, status, uploaded_by', filters: { community_id: communityId } });
  const live = new Map(batches.filter((b) => b.status === 'committed').map((b) => [b.id, b]));
  const ledger = await fetchAllQuery(() => supabase.from('homeowner_transactions')
    .select('id, source_batch_id, vantaca_account_id, property_id, transaction_date, amount_cents, txn_type, charge_category, reduction_source, description, journal_entry_id, raw_row_jsonb')
    .eq('community_id', communityId).gte('transaction_date', since));
  const existingRefs = []; const ledgerPayments = []; const ledgerReversals = [];
  for (const r of ledger) {
    if (!live.has(r.source_batch_id)) continue;
    const raw = r.raw_row_jsonb || {};
    const amt = Number(r.amount_cents);
    const src = raw.source || live.get(r.source_batch_id).uploaded_by || 'ledger';
    if (raw.vantaca_ref && (raw.source === SOURCE || LEGACY_SOURCES.includes(raw.source))) existingRefs.push(raw.vantaca_ref);
    if (amt < 0 && (r.txn_type === 'payment' || r.reduction_source === 'cash_payment' || r.charge_category === 'payment')) {
      if (!(raw.vantaca_ref && (raw.source === SOURCE || LEGACY_SOURCES.includes(raw.source)))) ledgerPayments.push({ id: r.id, vantaca_account_id: r.vantaca_account_id, property_id: r.property_id, date: r.transaction_date, amount_cents: -amt, description: r.description, journal_entry_id: r.journal_entry_id, source: src });
    } else if (amt > 0 && (['payment_reversal', 'refund', 'chargeback'].includes(r.charge_category) || (r.charge_category === 'adjustment' && /return|refund|nsf|insufficient/i.test(r.description || '')))) {
      ledgerReversals.push({ id: r.id, property_id: r.property_id, date: r.transaction_date, amount_cents: amt, charge_category: r.charge_category, source: src });
    }
  }
  const idRows = await fetchAllQuery(() => supabase.from('homeowner_receipt_identities').select('id, source_system, source_reference').eq('community_id', communityId));
  const identities = new Set(idRows.map((x) => `${x.source_system}|${x.source_reference}`));
  const payoutLines = await fetchAllQuery(() => supabase.from('bank_rec_payouts').select('id, trxn_date, payout_date, account_ref, amount_cents').eq('community_id', communityId).gte('payout_date', since));

  // Chart, roles, bank accounts.
  const coa = await fetchAll(supabase, 'chart_of_accounts', { select: 'id, account_number, fund_id', filters: { community_id: communityId } });
  const byNum = Object.fromEntries(coa.map((a) => [a.account_number, a])); const numOf = Object.fromEntries(coa.map((a) => [a.id, a.account_number]));
  const roles = await must(supabase.from('community_account_roles').select('role, account_id').eq('community_id', communityId), 'account roles');
  const roleNum = (role) => { const r = roles.find((x) => x.role === role); return r ? numOf[r.account_id] || null : null; };
  const bankAccts = await must(supabase.from('bank_accounts').select('id, gl_account_number, is_active').eq('community_id', communityId), 'bank accounts');
  const cash = [...new Set([roleNum('operating_cash'), ...bankAccts.map((b) => b.gl_account_number)].filter(Boolean))];
  const gl = { receivable: roleNum('homeowner_ar'), undeposited: roleNum('undeposited_funds'), unidentified: roleNum('unidentified_receipts'), cash };

  // Bank statements: coverage and lines.
  const imps = await fetchAllQuery(() => supabase.from('bank_statement_imports').select('id, bank_account_id, statement_period_start, statement_period_end, status').eq('community_id', communityId));
  const okImps = imps.filter((i) => i.status !== 'voided' && i.status !== 'failed');
  const statementCoverage = okImps.filter((i) => i.statement_period_start && i.statement_period_end).map((i) => ({ bank_account_id: i.bank_account_id, start: i.statement_period_start, end: i.statement_period_end }));
  const impBank = new Map(okImps.map((i) => [i.id, i.bank_account_id]));
  const bankLines = [];
  for (let i = 0; i < okImps.length; i += 50) {
    const chunk = okImps.slice(i, i + 50).map((x) => x.id);
    const rows = await fetchAllQuery(() => supabase.from('bank_statement_transactions').select('id, bank_statement_import_id, posting_date, amount_cents, description').in('bank_statement_import_id', chunk).gte('posting_date', since));
    for (const r of rows) bankLines.push({ id: r.id, bank_account_id: impBank.get(r.bank_statement_import_id), date: r.posting_date, amount_cents: Number(r.amount_cents), description: r.description });
  }

  // GL: posted entries since the cutover window; deposits (cash debits) with their credits; receivable credits.
  const jes = await fetchAllQuery(() => supabase.from('journal_entries').select('id, reference, posting_date, status, source_module, source_reference, notes').eq('community_id', communityId).gte('posting_date', since));
  const posted = new Map(jes.filter((j) => j.status === 'posted').map((j) => [j.id, j]));
  for (const j of posted.values()) if (j.notes) for (const m of String(j.notes).match(/\bV(?:PAY|DEP):[^;\s]+/g) || []) existingRefs.push(m.replace(/[.,]$/, ''));
  const lines = [];
  const pj = [...posted.keys()];
  for (let i = 0; i < pj.length; i += 150) lines.push(...await fetchAllQuery(() => supabase.from('journal_entry_lines').select('id, journal_entry_id, account_id, debit_cents, credit_cents, property_id').in('journal_entry_id', pj.slice(i, i + 150))));
  const byJe = new Map(); for (const l of lines) { if (!byJe.has(l.journal_entry_id)) byJe.set(l.journal_entry_id, []); byJe.get(l.journal_entry_id).push(l); }
  const linkedJe = new Set(ledger.map((r) => r.journal_entry_id).filter(Boolean));
  const glDeposits = []; const glArCredits = [];
  for (const [jeId, ls] of byJe) {
    const j = posted.get(jeId);
    for (const l of ls) {
      const num = numOf[l.account_id];
      if (cash.includes(num) && Number(l.debit_cents) > 0) {
        glDeposits.push({ journal_entry_id: jeId, reference: j.reference, date: j.posting_date, amount_cents: Number(l.debit_cents), cash_account: num,
          credits: ls.filter((x) => Number(x.credit_cents) > 0).map((x) => ({ account: numOf[x.account_id], amount_cents: Number(x.credit_cents) })) });
      }
      if (num === gl.receivable && Number(l.credit_cents) > 0 && l.property_id && !['opening_entry', 'reversal'].includes(j.source_module)) {
        glArCredits.push({ line_id: l.id, property_id: l.property_id, date: j.posting_date, amount_cents: Number(l.credit_cents), reference: j.reference, linked: linkedJe.has(jeId) });
      }
    }
  }
  // Account balances (credit-positive) of undeposited funds and unidentified receipts, all dates: a receipt is
  // never applied beyond what the account actually holds.
  const accountBalances = {};
  for (const num of [gl.undeposited, gl.unidentified].filter(Boolean)) {
    const acct = byNum[num]; if (!acct) continue;
    const ls = await fetchAllQuery(() => supabase.from('journal_entry_lines').select('id, journal_entry_id, debit_cents, credit_cents, journal_entries!inner(status)').eq('account_id', acct.id).eq('journal_entries.status', 'posted'));
    accountBalances[num] = ls.reduce((s, l) => s + Number(l.credit_cents || 0) - Number(l.debit_cents || 0), 0);
  }
  let closedThrough = null;
  try { const { data } = await supabase.rpc('close_closed_through', { p_community: communityId }); closedThrough = data ? String(data).slice(0, 10) : null; } catch (_) { closedThrough = null; }

  return { community, accounts, existingRefs, identities, payoutLines, ledgerPayments, ledgerReversals, glArCredits, bankLines, statementCoverage, glDeposits, accountBalances, closedThrough, gl, coa: byNum };
}

// ---------------------------------------------------------------------------
// 4) Post bucket b (never called by the dry run)
// ---------------------------------------------------------------------------
async function preserveSources(supabase, community, files) {
  const out = [];
  for (const f of files || []) {
    const existing = await must(supabase.from('vantaca_imports').select('id, source_storage_path').eq('community_id', community.id).eq('source_sha256', f.sha256).neq('status', 'voided').limit(1), 'source registry');
    if (existing.length) { out.push({ ...f, import_id: existing[0].id, storage_path: existing[0].source_storage_path }); continue; }
    const p = `vantaca-receipts/${community.id}/${f.sha256}.pdf`;
    const { error: upErr } = await supabase.storage.from('documents').upload(p, f.buffer, { contentType: 'application/pdf', upsert: false });
    if (upErr && !/exists|duplicate/i.test(upErr.message)) throw new Error(`store ${f.name}: ${upErr.message}`);
    const [row] = await must(supabase.from('vantaca_imports').insert({
      management_company_id: community.management_company_id, community_id: community.id, report_type: f.report_type, as_of_date: f.period_end || null,
      source: 'manual', source_filename: f.name, source_storage_path: p, source_sha256: f.sha256, source_file_size_bytes: f.buffer.length,
      source_file_mime: 'application/pdf', extraction_row_count: f.row_count, status: 'completed',
    }).select('id'), 'register source');
    out.push({ ...f, import_id: row.id, storage_path: p });
  }
  return out;
}

// Posts each bucket-b receipt through the engine. Re-checks idempotency per receipt (the GL reference and the
// receipt identity) so a second run, or a run racing another writer, posts nothing twice; the engine refuses a
// closed period and the unique indexes refuse a duplicate. Returns one result per posting.
async function postMissing(supabase, plan, facts, { actor, sourceFiles = [], post = null } = {}) {
  if (!actor) throw new Error('actor required: the posting records who ran it');
  if (!plan.reconciliation.every_item_in_one_bucket) throw new Error('reconciliation does not tie; refusing to post');
  post = post || require('../accounting/posting').postJournalEntry;
  const c = facts.community;
  const acct = (num) => { const a = facts.coa[num]; if (!a) throw new Error(`GL account ${num} is not in this association's chart`); return a; };
  if (plan.postings.length) await preserveSources(supabase, c, sourceFiles);
  const results = [];
  for (const p of plan.postings) {
    const dup = await must(supabase.from('journal_entries').select('id, reference').eq('community_id', c.id).eq('source_reference', p.source_reference).neq('status', 'voided').limit(1), 'existing entry');
    if (dup.length) { results.push({ vantaca_ref: p.vantaca_ref, status: 'already_posted', journal_entry_id: dup[0].id, reference: dup[0].reference }); continue; }
    const idDup = await must(supabase.from('homeowner_receipt_identities').select('id, journal_entry_id').eq('community_id', c.id).eq('source_system', 'vantaca').eq('source_reference', p.receipt.source_reference).limit(1), 'existing identity');
    if (idDup.length) { results.push({ vantaca_ref: p.vantaca_ref, status: 'already_posted', journal_entry_id: idDup[0].journal_entry_id }); continue; }
    const from = acct(p.apply_to); const ar = acct(facts.gl.receivable);
    try {
      const r = await post({
        community_id: c.id, posting_date: p.posting_date, source_module: 'payment_intake', source_reference: p.source_reference, created_by: SOURCE,
        description: p.description.slice(0, 300),
        notes: `Vantaca receipt ${p.vantaca_ref}; deposit ${p.evidence.deposit_reference || '?'} (${p.apply_to}); bank line ${p.evidence.bank_line_id || '?'} ${p.evidence.bank_date || ''}; run by ${actor}.`,
        lines: [
          { account_id: from.id, fund_id: from.fund_id || null, debit_cents: p.amount_cents, credit_cents: 0, memo: `${p.apply_to === facts.gl.unidentified ? 'Unidentified receipt identified' : 'Deposited receipt recorded'}: ${p.account} ${p.posting_date}` },
          { account_id: ar.id, fund_id: ar.fund_id || null, debit_cents: 0, credit_cents: p.amount_cents, property_id: p.property_id, memo: `Homeowner payment ${p.account} ${p.posting_date}`,
            owner: { property_id: p.property_id, tenure_id: p.tenure_id, txn_type: 'payment', charge_category: 'payment', receipt: p.receipt, description: p.description.slice(0, 200),
              raw: { source: SOURCE, vantaca_ref: p.vantaca_ref, evidence: p.evidence } } },
        ],
      });
      results.push({ vantaca_ref: p.vantaca_ref, status: 'posted', journal_entry_id: r.entry.id, reference: r.entry.reference, amount_cents: p.amount_cents, property_id: p.property_id });
    } catch (e) {
      results.push({ vantaca_ref: p.vantaca_ref, status: e.code === 'period_closed' ? 'refused_closed_period' : /duplicate|unique/i.test(e.message) ? 'already_posted' : 'failed', error: e.message });
    }
  }
  return results;
}

// The reconciliation as workpaper rows (migration 598): one run, one row per receipt and per copy.
function runRows(plan, { communityId, window, sources, actor, mode, results = [] }) {
  const byRef = new Map(results.map((r) => [r.vantaca_ref, r]));
  const items = [...plan.items, ...plan.duplicates].map((it) => {
    const r = byRef.get(it.vantaca_ref) && it.bucket === 'missing' ? byRef.get(it.vantaca_ref) : null;
    return {
      community_id: communityId, vantaca_ref: it.vantaca_ref, bucket: it.bucket, reason: it.reason || null, category: it.category, source_report: it.report,
      vantaca_account: it.account || null, property_id: it.match ? it.match.property_id : null, transaction_date: it.trxn_date, settlement_date: it.settle_date || null,
      amount_cents: it.signed_cents, check_number: it.check_number || null,
      evidence: { ...(it.evidence || {}), matched: it.matched || null, duplicate_of: it.duplicate_of || null, provenance: it.provenance, apply_to: it.apply_to || null },
      posting_status: r ? r.status : null, journal_entry_id: r ? r.journal_entry_id || null : null,
    };
  });
  for (const b of plan.bank_only || []) {
    items.push({ community_id: communityId, vantaca_ref: `BANK:${b.id}`, bucket: 'unmatched_deposit', reason: b.reason, category: 'bank_deposit', source_report: 'bank_statement',
      vantaca_account: null, property_id: null, transaction_date: b.date, settlement_date: b.date, amount_cents: b.amount_cents, check_number: null,
      evidence: { bank_line_id: b.id, bank_account_id: b.bank_account_id, description: b.description, gl_reference: b.gl_reference }, posting_status: null, journal_entry_id: null });
  }
  return {
    run: { community_id: communityId, mode, window_from: window.from, window_to: window.to, run_by: actor, sources: sources.map(({ buffer, ...s }) => s),
      totals: plan.reconciliation, balance_effect: balanceEffect(plan) },
    items,
  };
}

// ---------------------------------------------------------------------------
// 5) Read-back for verification (Kat): every receipt a posting run recorded as posted has its posted GL entry,
//    its receipt identity and its owner-ledger row; nothing in the run is in bucket b without a posting result;
//    the run ties. Returns the findings; never writes.
// ---------------------------------------------------------------------------
async function readBack(supabase, runId) {
  const [run] = await must(supabase.from('vantaca_receipt_reconciliation_runs').select('id, community_id, mode, window_from, window_to, totals, balance_effect, created_at').eq('id', runId), 'run');
  if (!run) throw new Error(`run ${runId} not found`);
  const items = await fetchAllQuery(() => supabase.from('vantaca_receipt_reconciliation_items').select('id, vantaca_ref, bucket, reason, amount_cents, property_id, posting_status, journal_entry_id').eq('run_id', runId));
  const posted = items.filter((i) => i.posting_status === 'posted' || i.posting_status === 'already_posted');
  const problems = [];
  const jeIds = posted.map((i) => i.journal_entry_id).filter(Boolean);
  const jes = jeIds.length ? await must(supabase.from('journal_entries').select('id, reference, status, posting_date').in('id', jeIds), 'entries') : [];
  const jeById = new Map(jes.map((j) => [j.id, j]));
  const idents = await fetchAllQuery(() => supabase.from('homeowner_receipt_identities').select('source_reference, homeowner_transaction_id, journal_entry_id, amount_cents').eq('community_id', run.community_id).eq('source_system', 'vantaca').like('source_reference', 'vantaca_receipt:%'));
  const identByRef = new Map(idents.map((x) => [x.source_reference, x]));
  for (const i of posted) {
    const j = jeById.get(i.journal_entry_id);
    if (!j || j.status !== 'posted') problems.push({ vantaca_ref: i.vantaca_ref, problem: 'GL entry missing or not posted' });
    const id = identByRef.get(identityRef(i.vantaca_ref));
    if (!id) problems.push({ vantaca_ref: i.vantaca_ref, problem: 'receipt identity missing' });
    else if (Number(id.amount_cents) !== Math.abs(Number(i.amount_cents))) problems.push({ vantaca_ref: i.vantaca_ref, problem: 'receipt identity amount differs' });
  }
  for (const i of items.filter((x) => x.bucket === 'missing' && !x.posting_status && run.mode === 'post')) problems.push({ vantaca_ref: i.vantaca_ref, problem: 'missing receipt without a posting result' });
  for (const i of items.filter((x) => x.posting_status === 'failed' || x.posting_status === 'refused_closed_period')) problems.push({ vantaca_ref: i.vantaca_ref, problem: `not posted: ${i.posting_status}` });
  if (!(run.totals && run.totals.every_item_in_one_bucket)) problems.push({ problem: 'the run does not tie' });
  const open = items.filter((i) => ['duplicate_in_source', 'unmatched_deposit', 'incomplete_evidence'].includes(i.bucket));
  return { run, posted: posted.length, posted_cents: posted.reduce((s, i) => s + Math.abs(Number(i.amount_cents)), 0), problems,
    open_for_review: { duplicates: open.filter((i) => i.bucket === 'duplicate_in_source').length, unmatched_deposits: open.filter((i) => i.bucket === 'unmatched_deposit').length, incomplete: open.filter((i) => i.bucket === 'incomplete_evidence').length },
    verified: problems.length === 0 };
}

module.exports = {
  normalizeReceipts, planReceipts, buildPostings, reconcile, balanceEffect, loadFacts, postMissing, preserveSources, runRows, readBack,
  legacyTuple, tupleOf, entryRef, identityRef, SOURCE, BUCKETS, OUT_OF_SCOPE, BUCKET_LETTER,
  TOLERANCES: { LEDGER_DAYS, RETURN_DAYS, BANK_BEFORE, BANK_AFTER, DEPOSIT_DAYS },
};
