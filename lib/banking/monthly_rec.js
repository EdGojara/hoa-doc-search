// ============================================================================
// lib/banking/monthly_rec.js  (Ed 2026-10-11) — Kat's monthly bank reconciliation
// ----------------------------------------------------------------------------
// One engine for reconciling one bank account for one month against the live
// trustEd GL. Kat's run (lib/accounting/monthly_runs.js, process
// 'bank_reconciliation') prepares with it, Ed approves or holds, and the
// approved result is stored in bank_reconciliations / bank_reconciliation_items
// (migration 169), the same tables the Bank Rec screens read.
//
// Inputs come from trustEd only: the imported bank statements
// (bank_statement_imports / _transactions), the counted GL lines on the
// account's cash GL account (je_status.countsInGl), and the account's 7/31
// opening reconciled position (bank_accounts.opening_position, migration 241 +
// 511): the outstanding checks and deposits in transit at the GL cutover.
//
// reconcileAccountMonth() is PURE (no I/O) so the test suite can pin it.
//   1. statements: the month's statement must exist, chain from the prior one,
//      and tie (beginning + transactions = ending); otherwise the run is blocked.
//   2. opening position: book at cutover = bank + in transit - outstanding.
//   3. matching: opening items first (oldest), then GL lines by date: check
//      number + amount, else the nearest-date exact amount within the window.
//      A void and its reversal that both fall in the period are internal.
//   4. check-number variances (same check, different amount) are carried as a
//      manual adjustment and an open exception: someone determines whether the
//      bank or the books are wrong. Nothing is booked.
//   5. bank lines not in the GL are classified. Only two kinds get a proposed
//      entry, each with its evidence: bank service charges (to the configured
//      fee account) and returned deposits matched to exactly one homeowner's
//      payments of the same total (receivable restored on the homeowner
//      ledger). Everything else is an exception for a person: unrecorded
//      processor receipts, card purchases needing receipts (with a possible-
//      duplicate flag), transfers, interest with no account configured, and
//      anything unexplained. No classification, vendor or explanation is
//      invented.
//   6. outstanding checks older than stale_check_days and deposits in transit
//      older than stale_deposit_days are exceptions.
//   7. adjusted bank = ending + deposits in transit - outstanding checks
//      - bank-side adjustments; adjusted book = GL + bank items not yet in the
//      GL. status: blocked / unbalanced / in_progress (difference 0 but open
//      exceptions) / reconciled (difference 0 and nothing open).
// ============================================================================

const { countsInGl } = require('../accounting/je_status');

const day = (d) => String(d || '').slice(0, 10);
const days = (a, b) => Math.abs(new Date(day(a)) - new Date(day(b))) / 864e5;
const money = (c) => { const v = Math.abs(Number(c || 0)) / 100; const s = v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); return Number(c) < 0 ? `(${s})` : s; };
const addDays = (d, n) => { const x = new Date(`${day(d)}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const normChk = (s) => String(s || '').replace(/[^0-9]/g, '').replace(/^0+/, '');
const CHECK_RE = /(?:chk|check)\s*#?\s*(\d{1,6})/i;

const DEFAULTS = { stale_check_days: 90, stale_deposit_days: 10, match_window_days: 45, duplicate_window_days: 3, combined_match_days: 5 };

// What a bank line not in the GL looks like. Order matters (a returned item
// "CHARGEBACK FEE" is a fee; "RETURNED DEPOSIT ITEMS" is a returned payment).
function classifyBankLine(t) {
  const d = String(t.description || ''); const amt = Number(t.amount_cents); const type = String(t.transaction_type || '');
  if (amt < 0 && (/\bFEE\b|SERVICE CHARGE|MAINTENANCE CHARGE/i.test(d) || type === 'fee')) return 'bank_fee';
  if (amt < 0 && (/RETURNED (DEPOSIT|ITEM|CHECK)|RETURN ITEM|\bNSF\b|CHARGEBACK/i.test(d) || type === 'nsf')) return 'returned_payment';
  if (amt > 0 && (/INTEREST/i.test(d) || type === 'interest')) return 'interest';
  // A ProPay credit ("PROPAY TRANSFER ...") is a homeowner e-payment settled by the bank's payment
  // service, not a transfer between the association's accounts: a receipt to identify by payer.
  if (amt > 0 && /PROPAY/i.test(d)) return 'unrecorded_receipt';
  if (/TRANSFER/i.test(d) || type === 'transfer') return 'transfer';
  if (amt > 0 && /PAYOUT|VANTACA|STRIPE|MERCHANT|SETTLEMENT|DEPOSIT/i.test(d)) return 'unrecorded_receipt';
  if (amt < 0 && /AMAZON|AMZN|POS PURCHASE|DEBIT CARD|PURCHASE TERMINAL|CARD PURCHASE/i.test(d)) return 'card_purchase';
  return 'unexplained';
}

// A bank-error coding for a check-number variance (Ed 2026-10-15): { bank_transaction_id,
// bank_error: true, expected_cents, basis }. Accepted only when it names the cleared bank line,
// the amount the check was written for equals the GL amount, and the evidence is stated. Anything
// else leaves the variance open (an unresolved difference), with the reason.
function bankErrorFor(codings, t, g) {
  const c = (codings || []).find((x) => x.bank_transaction_id === t.id && x.bank_error);
  if (!c) return { ok: false };
  if (!String(c.basis || '').trim()) return { ok: false, problem: 'no evidence was stated' };
  if (c.expected_cents == null || Math.abs(Number(c.expected_cents)) !== Math.abs(g.amount_cents)) return { ok: false, problem: `the expected amount ${money(Math.abs(Number(c.expected_cents || 0)))} is not the GL amount ${money(Math.abs(g.amount_cents))}` };
  return { ok: true, basis: String(c.basis).trim() };
}

// The payment channel a bank line or GL line names, when it names one. A GL line recorded as one
// channel's settlement (e.g. memo "Vantaca Pay payout 2026-09-09") never clears a bank line of a
// different channel (e.g. "PROPAY TRANSFER") just because the amount and dates are close; a line
// that names no channel can match either.
// Receipts imported from Vantaca's transaction history carry the SOURCE system in their text
// ("Vantaca 2026-08-17: Lockbox Check - Payment", "(Vantaca account 10100001)"); that names where the
// record came from, not how the money arrived, so it is stripped before the channel is read. "(VP)"
// is Vantaca Pay. Without this every imported receipt read as a Vantaca Pay settlement and could
// never clear its ProPay or lockbox bank line.
const CHANNELS = [['propay', /PROPAY/i], ['lockbox', /LOCKBOX/i], ['stripe', /STRIPE/i], ['vantaca', /VANTACA|\(VP\)/i]];
const SOURCE_PREFIX_RE = /\bVantaca \d{4}-\d{2}-\d{2}:|\(Vantaca account [^)]*\)/gi;
function channelOf(...texts) { const t = texts.filter(Boolean).join(' ').replace(SOURCE_PREFIX_RE, ' '); const c = CHANNELS.find(([, re]) => re.test(t)); return c ? c[0] : null; }
const sameChannel = (g, t) => { const a = g.channel; const b = channelOf(t.description); return !a || !b || a === b; };

function checkNumberOf(g) { return normChk(g.check_number) || normChk((`${g.memo || ''} ${g.description || ''}`.match(CHECK_RE) || [])[1]); }

// ---------------------------------------------------------------------------
// PURE: consolidated deposits. Receipts are recorded one per homeowner payment, but the bank
// receives them in batches: a processor payout (e.g. "VANTACA - PAYOUT") covering several online
// payments net of fees, or one REMOTE DEPOSIT / LOCKBOX DEPOSIT covering several checks. One bank
// line, many book lines, matched only on evidence:
//   1. payout contents (bank_rec_payouts: trxn_date, payout_date, account_ref, amount): the bank
//      line equals one payout date's net; every payment in it must be found in the books (same
//      amount, dated the payment date, the account number in its text preferred). A fee or refund
//      netted in the payout that the GL doesn't have yet is reported as a bank item, never booked.
//   2. deposit register (bank_rec_deposits: deposit_date, check_number, amount): the bank line
//      equals one deposit date's total; every check must be found in the books.
//   3. no register: the bank deposit equals the recorded check receipts of exactly ONE book date
//      (two or more checks, within deposit_group_days before the bank date). Ambiguity = no match.
// Nothing is posted or re-posted here: book lines are only marked cleared by the bank line.
// Mutates the matched items (cleared / bank_id / bank / method / group_note) and the bank lines
// (used). Returns { netted, groups } for the report.
// ---------------------------------------------------------------------------
const PAYOUT_RE = /PAYOUT|VANTACA/i;
const DEPOSIT_RE = /DEPOSIT|LOCKBOX/i;
const CHECK_RECEIPT_RE = /(?:\bchk\b|\bcheck\b)\s*#?|owner check/i;
const ONLINE_RE = /\(VP\)|vantaca pay|recurring payment|one time payment|guest payment|credit card|echeck/i;
function groupConsolidatedDeposits({ bank, openingItems = [], cands = [], asOf, S = {}, payouts = [], deposits = [] }) {
  const windowDays = S.deposit_group_days || 21;
  const netted = []; const groups = [];
  const book = [
    ...openingItems.map((o) => ({ ref: o, date: o.date, amt: o.amount_cents, text: o.description || '', chk: o.chk || '' })),
    ...cands.map((g) => ({ ref: g, date: g.posting_date, amt: g.amount_cents, text: `${g.memo || ''} ${g.description || ''}`, chk: g.chk || '' })),
  ];
  const free = (b, claimed) => !b.ref.cleared && !claimed.has(b);
  const pick = (pool, { date, account, check }) => pool.sort((a, b) =>
    (check ? (normChk(b.chk) === normChk(check) || b.text.includes(String(check))) - (normChk(a.chk) === normChk(check) || a.text.includes(String(check))) : 0)
    || (account ? b.text.includes(account) - a.text.includes(account) : 0)
    || days(a.date, date) - days(b.date, date) || a.date.localeCompare(b.date))[0];
  const clear = (t, claims, method, note) => {
    t.used = method;
    for (const b of claims) Object.assign(b.ref, { cleared: t.posting_date, bank_id: t.id, bank: t, method, group_note: note });
    groups.push({ bank_transaction_id: t.id, date: t.posting_date, amount_cents: t.amount_cents, method, items: claims.length });
  };
  const byKey = (rows, key) => { const m = new Map(); for (const r of rows) { const k = day(r[key]); if (!k) continue; if (!m.has(k)) m.set(k, []); m.get(k).push(r); } return [...m.entries()].map(([k, items]) => ({ date: k, items, total: items.reduce((s, x) => s + Number(x.amount_cents), 0), used: false })); };
  const inflows = bank.filter((t) => !t.used && t.amount_cents > 0 && t.posting_date > asOf && !normChk(t.check_number));

  // 1. processor payouts ----------------------------------------------------------
  const payoutGroups = byKey(payouts.filter((p) => p.payout_date && p.amount_cents != null), 'payout_date');
  for (const t of inflows.filter((x) => PAYOUT_RE.test(x.description || ''))) {
    const g = payoutGroups.find((x) => !x.used && x.date === t.posting_date && x.total === t.amount_cents)
      || payoutGroups.find((x) => !x.used && x.total === t.amount_cents && days(x.date, t.posting_date) <= 4);
    if (!g) continue;
    const claimed = new Set(); const missing = [];
    for (const p of [...g.items].sort((a, b) => Number(b.amount_cents) - Number(a.amount_cents))) {
      const a = Number(p.amount_cents); const d = day(p.trxn_date || p.payout_date);
      const pool = book.filter((b) => free(b, claimed) && b.amt === a && b.date <= t.posting_date && days(b.date, d) <= (a > 0 ? 3 : 10));
      const hit = pool.length ? pick(pool, { date: d, account: p.account_ref ? String(p.account_ref) : null }) : null;
      if (hit) claimed.add(hit); else missing.push(p);
    }
    const missingPayments = missing.filter((p) => Number(p.amount_cents) > 0);
    if (missingPayments.length) { t.group_problem = `the payout contents list ${missingPayments.length} payment(s) totaling ${money(missingPayments.reduce((s, p) => s + Number(p.amount_cents), 0))} that are not in the GL (${missingPayments.map((p) => `${p.account_ref || '?'} ${money(p.amount_cents)} ${day(p.trxn_date)}`).join('; ')})`; continue; }
    g.used = true;
    clear(t, [...claimed], 'payout_group', `one of ${g.items.length} item(s) in the processor payout of ${money(t.amount_cents)} on ${t.posting_date} (payout contents)`);
    for (const p of missing) netted.push({ bank: t, amount_cents: Number(p.amount_cents), description: `${p.txn_type || 'Fee'} ${p.account_ref || ''} ${day(p.trxn_date)}`.replace(/\s+/g, ' ').trim() });
  }

  // 2. deposit register -----------------------------------------------------------
  const regGroups = byKey(deposits.filter((d) => d.deposit_date && Number(d.amount_cents) > 0), 'deposit_date');
  for (const t of inflows.filter((x) => !x.used && !PAYOUT_RE.test(x.description || ''))) {
    const g = regGroups.find((x) => !x.used && x.date === t.posting_date && x.total === t.amount_cents)
      || regGroups.find((x) => !x.used && x.total === t.amount_cents && x.date <= t.posting_date && days(x.date, t.posting_date) <= 3);
    if (!g || g.items.length < 2) continue;
    const claimed = new Set(); let ok = true;
    for (const r of g.items) {
      const a = Number(r.amount_cents);
      const pool = book.filter((b) => free(b, claimed) && b.amt === a && b.date <= t.posting_date && days(b.date, t.posting_date) <= windowDays);
      const hit = pool.length ? pick(pool, { date: g.date, check: r.check_number || null }) : null;
      if (!hit) { ok = false; break; }
      claimed.add(hit);
    }
    if (!ok) continue;
    g.used = true;
    clear(t, [...claimed], 'deposit_register_group', `one of ${g.items.length} check(s) in the ${money(t.amount_cents)} deposit on ${t.posting_date} (deposit register ${g.date})`);
  }

  // 3. no register: the recorded checks of exactly one book date ---------------------
  for (const t of inflows.filter((x) => !x.used && DEPOSIT_RE.test(x.description || '') && !PAYOUT_RE.test(x.description || ''))) {
    const pool = book.filter((b) => free(b, new Set()) && b.amt > 0 && CHECK_RECEIPT_RE.test(b.text) && !ONLINE_RE.test(b.text) && b.date <= t.posting_date && days(b.date, t.posting_date) <= windowDays);
    const byDate = new Map(); for (const b of pool) { if (!byDate.has(b.date)) byDate.set(b.date, []); byDate.get(b.date).push(b); }
    const hits = [...byDate.values()].filter((bs) => bs.length >= 2 && bs.reduce((s, b) => s + b.amt, 0) === t.amount_cents);
    if (hits.length !== 1) continue;
    clear(t, hits[0], 'deposit_date_group', `one of ${hits[0].length} check(s) recorded ${hits[0][0].date} deposited together as ${money(t.amount_cents)} on ${t.posting_date}`);
  }
  return { netted, groups };
}

// ---------------------------------------------------------------------------
// PURE: reconcile one account for one month.
// input: { account:{id,label,gl_account_number}, period_start, period_end,
//          opening, statements:[{id,statement_period_start,statement_period_end,beginning_balance_cents,ending_balance_cents}],
//          bankTxns:[{id,bank_statement_import_id,posting_date,amount_cents,description,check_number,transaction_type}],
//          glLines:[{id,je_id,reference,posting_date,amount_cents,memo,description,source_module,reverses_je_id}],
//          otherBankTxns:[{account_label,posting_date,amount_cents,description}],
//          homeownerPayments:[{id,property_id,vantaca_account_id,transaction_date,amount_cents,description,address}],
//          codings:[{bank_transaction_id,account_number,basis}]  (Ed 2026-10-13: a coding supplied with its
//                   evidence when the run is prepared; Kat turns a coded bank-only charge into a proposed
//                   entry the owner approves by name. Never posted without that approval.)
//                   An inflow coding may instead carry receipts:[{vantaca_account_id,payment_date,amount_cents,
//                   method,reference}] (the processor's payout contents): proposed as homeowner payments.
//                   A coding with account_number may be an INFLOW too (Ed 2026-10-14). unidentified:true
//                   (money in from a payer not yet known) is credited to the community's
//                   unidentified_receipts account role (mig 524, e.g. 2420 Unidentified Receipts
//                   (Suspense)), NEVER to prepaid owner assessments: the coding's account_number is
//                   ignored, and with no role configured nothing is proposed. Described "Unidentified
//                   homeowner receipt ...", keyed to its bank line, no property on any line.
//          unidentifiedAccount: the community's unidentified receipts account number (role, mig 524)
//          A coding may instead confirm a BANK ERROR on a check-number variance (Ed 2026-10-15):
//                   {bank_transaction_id, bank_error:true, expected_cents, basis} (basis names the
//                   evidence, e.g. the check image). The variance becomes a reported bank-side
//                   reconciling item (exception severity info), nothing is booked, and the month can
//                   reconcile. The bank's later correction line is coded {bank_transaction_id,
//                   bank_error_correction_of:<the error's bank line>, basis} and offsets it.
//          settings.transfer_rules[].counter_cash_account + from_fund + to_fund: a transfer between two
//                   of the association's own bank accounts in DIFFERENT funds posts both cash sides and
//                   the transfer account once in each fund (out of from_fund, into to_fund), so every fund
//                   balances; the other account's reconciliation then matches its own side. A rule's
//                   flag (e.g. a missing authorization) is reported as an exception beside the proposal.
//          receiptOwners:{[vantaca_account_id]:{property_id,tenure_id,contact_id,trusted_account_number,address}},
//          undepositedAccount: the community's undeposited funds account number (receipts only)
//          settings }
// ---------------------------------------------------------------------------
// PURE. Pair each correcting entry with the entry it corrects, from the explicit links
// (corrections: [{correcting_je_id, corrected_je_id}], journal_entry_corrections). A pair is internal
// only when BOTH entries have lines on this cash account among the candidates, their nets on this
// account are opposite, equal and non-zero, and neither is already paired. Adds both je ids to
// `internal`. Returns { pairs, mismatched, byCorrecting, byCorrected } (by je id). A linked pair that
// does not offset on this account stays in the reconciliation and is listed in `mismatched`.
function pairCorrections(ops, corrections, internal) {
  const out = { pairs: [], mismatched: [], byCorrecting: new Map(), byCorrected: new Map() };
  if (!Array.isArray(corrections) || !corrections.length) return out;
  const net = new Map(); const ref = new Map();
  for (const l of ops) { net.set(l.je_id, (net.get(l.je_id) || 0) + l.amount_cents); if (!ref.has(l.je_id)) ref.set(l.je_id, l.reference); }
  for (const c of corrections) {
    const b = c && c.correcting_je_id; const a = c && c.corrected_je_id;
    if (!a || !b || a === b || !net.has(a) || !net.has(b)) continue;
    if (internal.has(a) || internal.has(b)) continue;
    const na = net.get(a); const nb = net.get(b);
    if (na === 0 || na !== -nb) { out.mismatched.push({ corrected_ref: ref.get(a), correcting_ref: ref.get(b), corrected_cents: na, correcting_cents: nb }); continue; }
    internal.add(a); internal.add(b);
    out.byCorrecting.set(b, a); out.byCorrected.set(a, b);
    out.pairs.push({ corrected_je_id: a, corrected_ref: ref.get(a), correcting_je_id: b, correcting_ref: ref.get(b), amount_cents: na });
  }
  return out;
}

function reconcileAccountMonth(input) {
  const S = { ...DEFAULTS, ...(input.settings || {}) };
  const { account, period_start, period_end } = input;
  const op = input.opening || null;
  const exceptions = []; const proposals = [];
  const exc = (e) => { exceptions.push({ severity: 'open', ...e }); return e; };
  const label = account.label || account.id;
  const priorEnd = addDays(period_start, -1);

  if (!op || !op.as_of_date) {
    exc({ code: 'opening_position_missing', severity: 'blocking', text: `${label} has no opening reconciled position (bank_accounts.opening_position), so the cutover items cannot be carried.` });
    return finish({ input, S, exceptions, proposals, status: 'blocked' });
  }
  const asOf = day(op.as_of_date);

  // 1. statements -----------------------------------------------------------
  const stmts = (input.statements || []).filter((s) => day(s.statement_period_end) > asOf && day(s.statement_period_end) <= period_end)
    .sort((a, b) => day(a.statement_period_end).localeCompare(day(b.statement_period_end)));
  const stmt = stmts.filter((s) => day(s.statement_period_end) >= period_start).pop() || null;
  if (!stmt) {
    exc({ code: 'statement_missing', severity: 'blocking', text: `No ${label} bank statement ending in ${period_start.slice(0, 7)} has been imported.` });
    return finish({ input, S, exceptions, proposals, status: 'blocked' });
  }
  let prevEnding = op.bank_balance_cents != null ? Number(op.bank_balance_cents) : null;
  for (const s of stmts) {
    const lines = (input.bankTxns || []).filter((t) => t.bank_statement_import_id === s.id);
    const sum = lines.reduce((t, x) => t + Number(x.amount_cents), 0);
    if (prevEnding != null && Number(s.beginning_balance_cents) !== prevEnding) exc({ code: 'statement_gap', severity: 'blocking', statement_id: s.id, text: `The ${day(s.statement_period_end)} statement begins at ${money(s.beginning_balance_cents)} but the prior balance was ${money(prevEnding)}: a statement or transactions are missing.` });
    if (Number(s.beginning_balance_cents) + sum !== Number(s.ending_balance_cents)) exc({ code: 'statement_incomplete', severity: 'blocking', statement_id: s.id, text: `The ${day(s.statement_period_end)} statement does not tie: beginning ${money(s.beginning_balance_cents)} + ${lines.length} transactions ${money(sum)} is not the ending ${money(s.ending_balance_cents)}. The import is incomplete.` });
    prevEnding = Number(s.ending_balance_cents);
  }
  const stmtIds = new Set(stmts.map((s) => s.id));
  const bank = (input.bankTxns || []).filter((t) => stmtIds.has(t.bank_statement_import_id) && day(t.posting_date) <= period_end)
    .map((t) => ({ ...t, posting_date: day(t.posting_date), amount_cents: Number(t.amount_cents), used: null }))
    .sort((a, b) => a.posting_date.localeCompare(b.posting_date) || String(a.id).localeCompare(String(b.id)));

  // 2. GL + opening tie --------------------------------------------------------
  const gl = (input.glLines || []).filter((l) => day(l.posting_date) <= period_end).map((l) => ({ ...l, posting_date: day(l.posting_date), amount_cents: Number(l.amount_cents) }));
  const glBalance = gl.reduce((t, l) => t + l.amount_cents, 0);
  const openingRefs = new Set(op.opening_book_refs || []);
  const bookAtCutover = gl.filter((l) => l.posting_date <= asOf || openingRefs.has(l.reference)).reduce((t, l) => t + l.amount_cents, 0);
  const oc0 = (op.outstanding_checks || []).reduce((t, c) => t + Math.abs(Number(c.amount_cents)), 0);
  const dit0 = (op.deposits_in_transit || []).reduce((t, d) => t + Math.abs(Number(d.amount_cents)), 0);
  if (op.bank_balance_cents != null && bookAtCutover !== Number(op.bank_balance_cents) + dit0 - oc0) {
    exc({ code: 'opening_does_not_tie', severity: 'blocking', text: `Opening position does not tie at ${asOf}: book ${money(bookAtCutover)} vs bank ${money(op.bank_balance_cents)} + in transit ${money(dit0)} - outstanding ${money(oc0)}.` });
  }

  // candidates: operational GL lines after the cutover, minus internal pairs
  const ops = gl.filter((l) => l.posting_date > asOf && !openingRefs.has(l.reference) && l.source_module !== 'opening_entry' && l.amount_cents !== 0);
  const byJe = new Map(ops.map((l) => [l.je_id, l]));
  const internal = new Set();
  for (const l of ops) {
    const o = l.reverses_je_id && byJe.get(l.reverses_je_id);
    if (o && o.amount_cents === -l.amount_cents) { internal.add(l.je_id); internal.add(o.je_id); }
  }
  // A CORRECTION (an ordinary owner-authorized entry that undoes another's cash line, e.g. a check
  // booked to Operating Cash before it was deposited, moved to Undeposited Funds) carries no
  // reverses_je_id. It pairs with the entry it corrects only through the explicit, owner-authorized
  // link (journal_entry_corrections kind run_correction, migs 503 + 588), and only when on THIS cash account the two entries
  // are opposite and equal. Never on amount alone.
  const corrected = pairCorrections(ops, input.corrections, internal);
  for (const m of corrected.mismatched) exc({ code: 'correction_not_offsetting', severity: 'info', text: `${m.correcting_ref} is linked as the correction of ${m.corrected_ref}, but on ${label} they do not offset (${money(m.corrected_cents)} vs ${money(m.correcting_cents)}); both stay in the reconciliation.` });
  // An entry whose lines on this cash account net to zero (e.g. a fund split of the same
  // cash between two funds) moves no money through the bank: internal, never an item.
  const jeNet = new Map();
  for (const l of ops) jeNet.set(l.je_id, (jeNet.get(l.je_id) || 0) + l.amount_cents);
  const splits = new Set(ops.filter((l) => ops.filter((x) => x.je_id === l.je_id).length > 1 && jeNet.get(l.je_id) === 0).map((l) => l.je_id));
  const cands = ops.filter((l) => !internal.has(l.je_id) && !splits.has(l.je_id)).sort((a, b) => a.posting_date.localeCompare(b.posting_date) || String(a.id).localeCompare(String(b.id)))
    .map((l) => ({ ...l, chk: checkNumberOf(l), channel: channelOf(l.memo, l.description), cleared: null, bank_id: null }));

  // 3. matching ----------------------------------------------------------------
  const take = (t, by) => { t.used = by; return t; };
  const nearest = (pool, date) => pool.sort((a, b) => days(a.posting_date, date) - days(b.posting_date, date) || a.posting_date.localeCompare(b.posting_date))[0];
  const openingItems = [
    ...(op.outstanding_checks || []).map((c) => ({ kind: 'outstanding_check', amount_cents: -Math.abs(Number(c.amount_cents)), date: day(c.issue_date || asOf), chk: normChk(c.check_number), description: `Check ${c.check_number || ''} ${c.payee || ''}`.trim() })),
    ...(op.deposits_in_transit || []).map((d) => ({ kind: 'deposit_in_transit', amount_cents: Math.abs(Number(d.amount_cents)), date: day(d.date || asOf), chk: '', description: d.description || 'Deposit in transit' })),
  ].sort((a, b) => a.date.localeCompare(b.date)).map((o) => ({ ...o, cleared: null, bank_id: null }));
  // 3a. consolidated deposits FIRST, so the one-to-one passes below can't take a single payment
  // that belongs to a batch (that broke the batch and left both sides open).
  const grouped = groupConsolidatedDeposits({ bank, openingItems, cands, asOf, S, payouts: input.payouts || [], deposits: input.deposits || [] });
  for (const o of openingItems) {
    let m = o.chk ? bank.find((t) => !t.used && t.amount_cents === o.amount_cents && normChk(t.check_number) === o.chk) : null;
    if (!m) m = nearest(bank.filter((t) => !t.used && t.amount_cents === o.amount_cents && (!o.chk || !normChk(t.check_number)) && t.posting_date > asOf && days(t.posting_date, asOf) <= S.match_window_days), asOf);
    if (m) { take(m, 'opening'); o.cleared = m.posting_date; o.bank_id = m.id; o.bank = m; }
  }
  for (const g of cands) {
    let m = g.chk ? bank.find((t) => !t.used && t.amount_cents === g.amount_cents && normChk(t.check_number) === g.chk) : null;
    if (!m) m = nearest(bank.filter((t) => !t.used && t.amount_cents === g.amount_cents && days(t.posting_date, g.posting_date) <= S.match_window_days && (!g.chk || !normChk(t.check_number) || normChk(t.check_number) === g.chk) && sameChannel(g, t)), g.posting_date);
    if (m) { take(m, 'gl'); g.cleared = m.posting_date; g.bank_id = m.id; g.bank = m; g.method = g.chk && normChk(m.check_number) === g.chk ? 'check_number_exact' : 'amount_date_proximity'; }
  }
  // One bank line that is several GL lines: a payment and its processing fee drafted together
  // (e.g. an insurance premium ACH of $12,242.00 plus a $12.00 convenience fee clearing as one
  // $12,254.00 debit). Two or three uncleared, non-check GL lines of the same sign, dated within
  // 3 days of each other and within combined_match_days of the bank line, that sum exactly to
  // it. Only a UNIQUE combination clears; an ambiguous one stays for a person.
  for (const t of bank.filter((x) => !x.used && x.posting_date > asOf && !normChk(x.check_number))) {
    const pool = cands.filter((g) => !g.cleared && !g.chk && Math.sign(g.amount_cents) === Math.sign(t.amount_cents) && Math.abs(g.amount_cents) < Math.abs(t.amount_cents) && days(g.posting_date, t.posting_date) <= S.combined_match_days && sameChannel(g, t)).slice(0, 60);
    const found = [];
    const spreadOk = (gs) => { const ds = gs.map((g) => g.posting_date).sort(); return days(ds[0], ds[ds.length - 1]) <= 3; };
    for (let i = 0; i < pool.length && found.length < 2; i++) for (let j = i + 1; j < pool.length && found.length < 2; j++) {
      const two = pool[i].amount_cents + pool[j].amount_cents;
      if (two === t.amount_cents && spreadOk([pool[i], pool[j]])) found.push([pool[i], pool[j]]);
      for (let k = j + 1; k < pool.length && found.length < 2; k++) if (two + pool[k].amount_cents === t.amount_cents && spreadOk([pool[i], pool[j], pool[k]])) found.push([pool[i], pool[j], pool[k]]);
    }
    if (found.length !== 1) continue;
    take(t, 'combined');
    for (const g of found[0]) { g.cleared = t.posting_date; g.bank_id = t.id; g.bank = t; g.method = 'combined_exact'; g.combined_with = found[0].filter((x) => x !== g).map((x) => x.reference); }
  }

  const items = [];
  // 4. check-number variances --------------------------------------------------
  for (const g of cands.filter((x) => !x.cleared && x.chk)) {
    const t = bank.find((b) => !b.used && normChk(b.check_number) === g.chk && b.amount_cents !== g.amount_cents && Math.sign(b.amount_cents) === Math.sign(g.amount_cents));
    if (!t) continue;
    take(t, 'variance'); g.cleared = t.posting_date; g.bank_id = t.id; g.bank = t; g.method = 'check_number_variance';
    const adj = t.amount_cents - g.amount_cents;
    const desc = `Check ${g.chk}: written ${money(-g.amount_cents)} in the GL (${g.reference}), cleared the bank for ${money(-t.amount_cents)}`;
    const be = bankErrorFor(input.codings, t, g);
    if (be.ok) {
      // A CONFIRMED bank error: the preparer supplied the evidence (e.g. the check image shows the
      // GL amount) and the owner accepts it by approving the run. The books are right and nothing is
      // booked; the difference stays a bank-side reconciling item, reported as such, until the
      // bank's correction posts (coded bank_error_correction_of, below).
      const fixed = bank.find((x) => x.id !== t.id && (input.codings || []).some((c) => c.bank_transaction_id === x.id && c.bank_error_correction_of === t.id));
      items.push({ category: 'manual_adjustment', amount_cents: adj, date_ref: t.posting_date, description: desc, check_number: g.chk, bank_transaction_id: t.id, gl_ref: g.reference, match_method: 'confirmed_bank_error', match_confidence: 'manual', operator_notes: `Confirmed bank error: ${be.basis}` });
      exc({ code: 'confirmed_bank_error', severity: 'info', amount_cents: adj, date: t.posting_date, bank_transaction_id: t.id, gl_ref: g.reference, text: `Confirmed bank error, check ${g.chk}: the bank paid ${money(-t.amount_cents)}; the check and the GL (${g.reference}) are ${money(-g.amount_cents)}. The books are right; the bank is to correct ${money(Math.abs(adj))}${fixed ? ` (corrected ${fixed.posting_date})` : '; follow until the correction posts'}. Evidence: ${be.basis}` });
    } else {
      items.push({ category: 'manual_adjustment', amount_cents: adj, date_ref: t.posting_date, description: desc, check_number: g.chk, bank_transaction_id: t.id, gl_ref: g.reference, match_method: 'check_number_variance', match_confidence: 'manual', operator_notes: 'Variance: confirm the check image to decide whether the bank or the books are wrong. Nothing is booked until that is known.' });
      exc({ code: 'check_amount_variance', amount_cents: adj, date: t.posting_date, bank_transaction_id: t.id, gl_ref: g.reference, text: `Check ${g.chk} cleared for ${money(-t.amount_cents)} but the GL (${g.reference}) shows ${money(-g.amount_cents)}: a ${money(Math.abs(adj))} difference. Confirm against the check image: a bank encoding error is corrected by the bank; a book error needs a correcting entry.${be.problem ? ` A bank-error coding was supplied but not accepted: ${be.problem}.` : ''}` });
    }
  }

  // matched (cleared this month) -----------------------------------------------
  const inMonth = (d) => d && d >= period_start && d <= period_end;
  for (const o of openingItems.filter((x) => inMonth(x.cleared))) items.push({ category: 'matched', amount_cents: o.amount_cents, date_ref: o.cleared, description: o.bank.description, check_number: o.bank.check_number || null, bank_transaction_id: o.bank_id, match_method: o.method || 'opening_position', match_confidence: 'high', operator_notes: `Cleared a ${asOf} opening reconciling item: ${o.description}.${o.group_note ? ' ' + o.group_note : ''}` });
  for (const g of cands.filter((x) => inMonth(x.cleared) && x.method !== 'check_number_variance')) items.push({ category: 'matched', amount_cents: g.amount_cents, date_ref: g.cleared, description: g.bank.description, check_number: g.bank.check_number || g.chk || null, bank_transaction_id: g.bank_id, gl_ref: g.reference, match_method: g.method, match_confidence: ['check_number_exact', 'payout_group', 'deposit_register_group'].includes(g.method) ? 'high' : 'medium', operator_notes: g.method === 'combined_exact' ? `GL ${g.posting_date} ${g.reference}; cleared together with ${g.combined_with.join(', ')} as one bank line of ${money(g.bank.amount_cents)}` : g.group_note ? `GL ${g.posting_date} ${g.reference}; ${g.group_note}` : `GL ${g.posting_date} ${g.reference}` });
  // a processor fee or refund netted inside a grouped payout is a bank item the GL doesn't have yet
  // (carried every month until recorded, like any other bank line not in the GL)
  for (const n of grouped.netted) {
    items.push({ category: 'bank_only', amount_cents: n.amount_cents, date_ref: n.bank.posting_date, description: `${n.description} (netted in ${n.bank.description})`.slice(0, 300), bank_transaction_id: n.bank.id, match_method: 'payout_group_net', match_confidence: 'high', operator_notes: 'Netted inside the processor payout; not in the GL. Record it from the payout contents.' });
    exc({ code: 'payout_net_item', amount_cents: n.amount_cents, date: n.bank.posting_date, bank_transaction_id: n.bank.id, text: `${money(n.amount_cents)} ${n.description} was netted inside the ${n.bank.posting_date} payout of ${money(n.bank.amount_cents)} and is not in the GL. Record it from the payout contents.` });
  }

  // 5. outstanding / in transit ------------------------------------------------
  const outstanding = [];
  for (const o of openingItems.filter((x) => !x.cleared)) outstanding.push({ category: o.kind, amount_cents: o.amount_cents, date_ref: o.date, description: o.description, check_number: o.chk || null, gl_ref: `opening ${asOf}`, opening: true });
  for (const g of cands.filter((x) => !x.cleared)) outstanding.push({ category: g.amount_cents < 0 ? 'outstanding_check' : 'deposit_in_transit', amount_cents: g.amount_cents, date_ref: g.posting_date, description: `${g.memo || g.description || ''}`.trim().slice(0, 200), check_number: g.chk || null, gl_ref: g.reference });
  for (const o of outstanding) {
    const age = days(o.date_ref, period_end);
    if (o.category === 'outstanding_check' && age > S.stale_check_days) { o.operator_notes = `STALE: outstanding ${Math.round(age)} days. Verify with the payee before any void or reissue.`; exc({ code: 'stale_check', amount_cents: o.amount_cents, date: o.date_ref, gl_ref: o.gl_ref, text: `${o.description} (${money(o.amount_cents)}, ${o.date_ref}) has been outstanding ${Math.round(age)} days. Verify with the payee before any void or reissue.` }); }
    else if (o.category === 'deposit_in_transit' && age > S.stale_deposit_days) { o.operator_notes = `STALE: in transit ${Math.round(age)} days.`; exc({ code: 'stale_deposit', amount_cents: o.amount_cents, date: o.date_ref, gl_ref: o.gl_ref, text: `${o.description} (${money(o.amount_cents)}, ${o.date_ref}) is recorded but has not reached the bank after ${Math.round(age)} days.` }); }
    else o.operator_notes = 'Not yet cleared';
    const { opening, ...row } = o; items.push(row);
  }

  // 6. bank lines not in the GL ------------------------------------------------
  const others = input.otherBankTxns || [];
  const pays = input.homeownerPayments || [];
  // Interest may post to a different income account per bank account (e.g. a savings fund and a
  // reserve fund each earn their own interest): settings.interest_income_accounts[bank_account_id].
  const feeAcct = S.bank_fee_account || null; const intAcct = (S.interest_income_accounts || {})[input.account.id] || S.interest_income_account || null;
  // Transfers between the association's own accounts (settings.transfer_rules: [{bank_account_id,
  // match, account, basis}]): a bank line matching the rule is proposed against the other account.
  const transferRule = (t) => (S.transfer_rules || []).find((r) => (!r.bank_account_id || r.bank_account_id === input.account.id) && r.match && new RegExp(r.match, 'i').test(String(t.description || '')));
  const cashAcct = account.gl_account_number;
  for (const t of bank.filter((x) => !x.used && x.posting_date > asOf)) {
    const kind = classifyBankLine(t);
    const ev = { bank_transaction_id: t.id, statement_import_id: t.bank_statement_import_id, bank_date: t.posting_date, bank_description: t.description, amount_cents: t.amount_cents };
    const row = { category: 'bank_only', amount_cents: t.amount_cents, date_ref: t.posting_date, description: t.description, check_number: t.check_number || null, bank_transaction_id: t.id };
    const base = { amount_cents: t.amount_cents, date: t.posting_date, bank_transaction_id: t.id };
    const coding = (input.codings || []).find((c) => c.bank_transaction_id === t.id);
    if (coding && coding.bank_error_correction_of) {
      // The bank's correction of a confirmed bank error: no GL effect. It offsets that error's
      // reconciling item, so the pair nets to zero once both are on the statements.
      const orig = items.find((i) => i.match_method === 'confirmed_bank_error' && i.bank_transaction_id === coding.bank_error_correction_of);
      if (orig && orig.amount_cents === -t.amount_cents && String(coding.basis || '').trim()) {
        take(t, 'bank_error_correction');
        items.push({ category: 'manual_adjustment', amount_cents: t.amount_cents, date_ref: t.posting_date, description: t.description, check_number: t.check_number || null, bank_transaction_id: t.id, gl_ref: orig.gl_ref, match_method: 'bank_error_correction', match_confidence: 'manual', operator_notes: `Bank correction of the ${orig.date_ref} error (${orig.description}): ${coding.basis}` });
        continue;
      }
      exc({ code: 'bank_error_correction_unmatched', ...base, text: `${money(t.amount_cents)} on ${t.posting_date} (${t.description}) was coded as a bank correction, but it does not offset a confirmed bank error of the opposite amount (or has no evidence). Treated as a bank line not in the GL.` });
    }
    const receipted = t.amount_cents > 0 && coding && Array.isArray(coding.receipts) && coding.receipts.length ? coding : null;
    const coded = !receipted && coding && (coding.account_number || coding.unidentified) ? coding : null;
    const suspense = coded && coded.unidentified ? (input.unidentifiedAccount || S.unidentified_receipts_account || null) : null;
    const rule = !coded && !receipted && kind === 'transfer' && transferRule(t);
    if (receipted) {
      // A processor payout (or deposit) coded with its contents: each homeowner payment is
      // recorded on that owner's ledger on its own payment date (Dr undeposited funds / Cr
      // receivable), and the payout itself moves undeposited funds to cash on the bank date, so
      // the one bank line still matches one GL line. Nothing is proposed unless the contents
      // tie to the bank line, every account resolves to its current owner, and no payment of
      // the same amount is already on that owner's ledger near that date.
      const und = input.undepositedAccount || S.undeposited_funds_account || null;
      const R = receipted.receipts; const total = R.reduce((q, x) => q + Number(x.amount_cents), 0);
      const owners = input.receiptOwners || {};
      const problems = [];
      if (!und) problems.push('no undeposited funds account is configured for this community');
      if (total !== t.amount_cents) problems.push(`the payout contents total ${money(total)}, not the bank line's ${money(t.amount_cents)}`);
      for (const x of R) {
        const o = owners[String(x.vantaca_account_id)];
        if (!o) { problems.push(`account ${x.vantaca_account_id} does not resolve to one current owner`); continue; }
        if (!x.payment_date || day(x.payment_date) > t.posting_date || days(day(x.payment_date), t.posting_date) > S.match_window_days) problems.push(`account ${x.vantaca_account_id}: payment date ${x.payment_date || '(none)'} is not on or before the bank date within ${S.match_window_days} days`);
        const dup = pays.filter((p) => (String(p.vantaca_account_id) === String(x.vantaca_account_id) || (o.property_id && p.property_id === o.property_id)) && Number(p.amount_cents) === -Number(x.amount_cents) && days(day(p.transaction_date), day(x.payment_date || t.posting_date)) <= 10);
        if (dup.length) problems.push(`account ${x.vantaca_account_id} already has a ${money(x.amount_cents)} payment on ${dup.map((p) => day(p.transaction_date)).join(', ')} (possible duplicate)`);
      }
      if (problems.length) {
        row.operator_notes = `EXCEPTION QUEUE: receipt contents supplied but not proposed: ${problems.join('; ')}.`;
        exc({ ...base, code: 'receipts_not_proposed', text: `${money(t.amount_cents)} on ${t.posting_date} (${t.description}): ${problems.join('; ')}.` });
      } else {
        const id = 'receipts:' + t.id;
        const receipts = R.map((x, k) => { const o = owners[String(x.vantaca_account_id)]; const a = Number(x.amount_cents); const pd = day(x.payment_date);
          return { n: k + 1, source_reference: `bankrec:${t.id}:r${k + 1}`, vantaca_account_id: String(x.vantaca_account_id), property_id: o.property_id, tenure_id: o.tenure_id, contact_id: o.contact_id || null,
            trusted_account_number: o.trusted_account_number || null, address: o.address || null, payment_date: pd, amount_cents: a, method: x.method || null, reference: x.reference || null,
            lines: [{ account_number: und, debit_cents: a, credit_cents: 0, memo: `${x.method || 'Payment'} ${x.reference || ''} ${pd}`.replace(/\s+/g, ' ').trim() }, { account_number: '1300', debit_cents: 0, credit_cents: a, memo: `Payment ${x.vantaca_account_id} ${o.address || ''} ${pd}`.replace(/\s+/g, ' ').trim(), property_id: o.property_id }] }; });
        proposals.push({ id, kind: 'homeowner_receipts', posting_date: t.posting_date, amount_cents: t.amount_cents, source_reference: 'bankrec:' + t.id,
          description: (`Homeowner payments deposited: ${t.description} (${label} ${t.posting_date})`).slice(0, 300),
          lines: [{ account_number: cashAcct, debit_cents: t.amount_cents, credit_cents: 0, memo: `${label} ${t.description} ${t.posting_date}` }, { account_number: und, debit_cents: 0, credit_cents: t.amount_cents, memo: `Deposit of ${R.length} homeowner payment(s) ${t.posting_date}` }],
          receipts, evidence: { ...ev, basis: receipted.basis } });
        const who = receipts.map((x) => `${x.vantaca_account_id} ${x.address || ''} ${money(x.amount_cents)} paid ${x.payment_date}`.replace(/\s+/g, ' ')).join('; ');
        row.operator_notes = `Proposed ${id}: ${receipts.length} homeowner payment(s) (${who}), each Dr ${und} / Cr 1300 on its payment date; deposit Dr ${cashAcct} / Cr ${und}. Awaiting approval.`;
        exc({ ...base, code: 'homeowner_receipts', proposal_id: id, text: `${money(t.amount_cents)} on ${t.posting_date} (${t.description}) is not in the GL. Proposed: post ${who} to the homeowner ledger, then the deposit.` });
      }
    } else if (rule && rule.counter_cash_account) {
      const id = 'transfer:' + t.id; const amt = Math.abs(t.amount_cents); const out = t.amount_cents < 0;
      const from = out ? rule.from_fund : rule.to_fund, to = out ? rule.to_fund : rule.from_fund;
      // out of the fund whose cash fell, into the fund whose cash rose; the transfer account once in each
      const lines = out
        ? [{ account_number: rule.account, fund_code: from, debit_cents: amt, credit_cents: 0, memo: 'Transfer to ' + to + ': ' + t.description + ' ' + t.posting_date },
           { account_number: cashAcct, debit_cents: 0, credit_cents: amt, memo: label + ' ' + t.description },
           { account_number: rule.counter_cash_account, debit_cents: amt, credit_cents: 0, memo: 'Received from ' + label + ' ' + t.posting_date },
           { account_number: rule.account, fund_code: to, debit_cents: 0, credit_cents: amt, memo: 'Transfer from ' + from + ': ' + t.description + ' ' + t.posting_date }]
        : [{ account_number: cashAcct, debit_cents: amt, credit_cents: 0, memo: label + ' ' + t.description },
           { account_number: rule.account, fund_code: to, debit_cents: 0, credit_cents: amt, memo: 'Transfer from ' + from + ': ' + t.description },
           { account_number: rule.account, fund_code: from, debit_cents: amt, credit_cents: 0, memo: 'Transfer to ' + to + ': ' + t.description },
           { account_number: rule.counter_cash_account, debit_cents: 0, credit_cents: amt, memo: 'Paid to ' + label + ' ' + t.posting_date }];
      proposals.push({ id, kind: 'journal_entry', posting_date: t.posting_date, amount_cents: t.amount_cents, source_reference: 'bankrec:' + t.id,
        description: ('Interfund transfer ' + from + ' to ' + to + ': ' + t.description + ' (' + label + ' ' + t.posting_date + ')').slice(0, 300), lines,
        evidence: { ...ev, basis: (rule.basis || 'Transfer between the association\'s own accounts in different funds.') + (rule.flag ? ' EXCEPTION: ' + rule.flag : '') } });
      row.operator_notes = 'Proposed ' + id + ': interfund transfer ' + from + ' to ' + to + ', both cash sides. Awaiting approval.' + (rule.flag ? ' Exception: ' + rule.flag : '');
      exc({ ...base, code: 'unrecorded_transfer', proposal_id: id, text: money(t.amount_cents) + ' on ' + t.posting_date + ' (' + t.description + ') is not in the GL. Proposed: transfer ' + from + ' to ' + to + ' (Dr ' + rule.account + ' ' + from + ' / Cr ' + cashAcct + '; Dr ' + rule.counter_cash_account + ' / Cr ' + rule.account + ' ' + to + ').' });
      // the flag stays visible to the person even though the entry is proposed
      if (rule.flag) exc({ ...base, code: 'authorization_exception', text: money(t.amount_cents) + ' on ' + t.posting_date + ' (' + t.description + '): ' + rule.flag + ' The bank movement is recorded as proposed; the authorization remains open.' });
    } else if (rule) {
      const id = 'transfer:' + t.id; const amt = Math.abs(t.amount_cents); const inflow = t.amount_cents > 0;
      proposals.push({ id, kind: 'journal_entry', posting_date: t.posting_date, amount_cents: t.amount_cents, source_reference: 'bankrec:' + t.id,
        description: ('Transfer: ' + t.description + ' (' + label + ' ' + t.posting_date + ')').slice(0, 300),
        lines: inflow
          ? [{ account_number: cashAcct, debit_cents: amt, credit_cents: 0, memo: label + ' ' + t.description }, { account_number: rule.account, debit_cents: 0, credit_cents: amt, memo: t.description + ' ' + t.posting_date }]
          : [{ account_number: rule.account, debit_cents: amt, credit_cents: 0, memo: t.description + ' ' + t.posting_date }, { account_number: cashAcct, debit_cents: 0, credit_cents: amt, memo: label + ' ' + t.description }],
        evidence: { ...ev, basis: rule.basis || ('Transfer between the association\'s own accounts; the other side is ' + rule.account + ' per the bank reconciliation settings.') } });
      row.operator_notes = 'Proposed ' + id + ': ' + (inflow ? 'Dr ' + cashAcct + ' / Cr ' + rule.account : 'Dr ' + rule.account + ' / Cr ' + cashAcct) + '. Awaiting approval.';
      exc({ ...base, code: 'unrecorded_transfer', proposal_id: id, text: money(t.amount_cents) + ' on ' + t.posting_date + ' (' + t.description + ') is not in the GL. Proposed: ' + (inflow ? 'Dr ' + cashAcct + ' / Cr ' + rule.account : 'Dr ' + rule.account + ' / Cr ' + cashAcct) + '.' });
    } else if (coded && coded.unidentified && (t.amount_cents < 0 || !suspense)) {
      const why = t.amount_cents < 0 ? 'an unidentified receipt must be money in' : 'no unidentified receipts account is configured for this community (account role unidentified_receipts)';
      row.operator_notes = 'EXCEPTION QUEUE: coded as an unidentified receipt but not proposed: ' + why + '.';
      exc({ ...base, code: 'unidentified_not_proposed', text: money(t.amount_cents) + ' on ' + t.posting_date + ' (' + t.description + '): ' + why + '. Not proposed; never credited to prepaid owner assessments.' });
    } else if (coded && t.amount_cents > 0) {
      // Money in, coded with its evidence (unidentified: held in the suspense account, never an owner's credit).
      const id = 'coded:' + t.id; const amt = t.amount_cents; const credit = coded.unidentified ? suspense : coded.account_number;
      const desc = coded.unidentified ? 'Unidentified homeowner receipt: ' + t.description + ' (' + label + ' ' + t.posting_date + ')' : t.description + ' (' + label + ' ' + t.posting_date + ')';
      proposals.push({ id, kind: 'journal_entry', posting_date: t.posting_date, amount_cents: amt, source_reference: 'bankrec:' + t.id, description: desc.slice(0, 300),
        lines: [{ account_number: cashAcct, debit_cents: amt, credit_cents: 0, memo: label + ' ' + t.description + ' ' + t.posting_date }, { account_number: credit, debit_cents: 0, credit_cents: amt, memo: (coded.unidentified ? 'Unidentified receipt, payer not yet known: ' : '') + t.description + ' ' + t.posting_date }],
        evidence: { ...ev, basis: coded.basis } });
      row.operator_notes = 'Proposed entry ' + id + ': Dr ' + cashAcct + ' / Cr ' + credit + (coded.unidentified ? ' (unidentified receipt, suspense)' : '') + '. Awaiting approval.';
      exc({ ...base, code: coded.unidentified ? 'unidentified_receipt' : 'coded_receipt', proposal_id: id, text: money(t.amount_cents) + ' on ' + t.posting_date + ' (' + t.description + ') is not in the GL. Proposed: Dr ' + cashAcct + ' / Cr ' + credit + (coded.unidentified ? ', held as an unidentified receipt until the payer is known.' : '. ') + ' ' + coded.basis });
    } else if (coded) {
      const id = 'coded:' + t.id;
      proposals.push({ id, kind: 'journal_entry', posting_date: t.posting_date, amount_cents: -t.amount_cents, source_reference: 'bankrec:' + t.id,
        description: (t.description + ' (' + label + ' ' + t.posting_date + ')').slice(0, 300),
        lines: [{ account_number: coded.account_number, debit_cents: -t.amount_cents, credit_cents: 0, memo: t.description + ' ' + t.posting_date }, { account_number: cashAcct, debit_cents: 0, credit_cents: -t.amount_cents, memo: label + ' ' + t.description + ' ' + t.posting_date }],
        evidence: { ...ev, basis: coded.basis } });
      row.operator_notes = 'Proposed entry ' + id + ': Dr ' + coded.account_number + ' / Cr ' + cashAcct + '. Awaiting approval.';
      exc({ ...base, code: 'coded_purchase', proposal_id: id, text: money(t.amount_cents) + ' on ' + t.posting_date + ' (' + t.description + ') is not in the GL. Proposed: Dr ' + coded.account_number + ' / Cr ' + cashAcct + '. ' + coded.basis });
    } else if (kind === 'bank_fee' && feeAcct) {
      const id = `fee:${t.id}`;
      proposals.push({ id, kind: 'journal_entry', posting_date: t.posting_date, amount_cents: -t.amount_cents, source_reference: `bankrec:${t.id}`,
        description: `Bank charge: ${t.description} (${label} ${t.posting_date})`,
        lines: [{ account_number: feeAcct, debit_cents: -t.amount_cents, credit_cents: 0, memo: `${t.description} ${t.posting_date}` }, { account_number: cashAcct, debit_cents: 0, credit_cents: -t.amount_cents, memo: `${label} ${t.description} ${t.posting_date}` }],
        evidence: { ...ev, basis: `Bank statement line classified as a bank service charge; coded to ${feeAcct} per the community's bank reconciliation settings.` } });
      row.operator_notes = `Proposed entry ${id}: Dr ${feeAcct} / Cr ${cashAcct}. Awaiting approval.`;
      exc({ ...base, code: 'unrecorded_fee', proposal_id: id, text: `Bank charge ${money(t.amount_cents)} on ${t.posting_date} (${t.description}) is not in the GL. Proposed: Dr ${feeAcct} / Cr ${cashAcct}.` });
    } else if (kind === 'returned_payment') {
      const amt = -t.amount_cents;
      const groups = new Map();
      for (const p of pays.filter((p) => day(p.transaction_date) <= t.posting_date && days(p.transaction_date, t.posting_date) <= 21)) {
        const k = `${p.vantaca_account_id || p.property_id}|${day(p.transaction_date)}`;
        const g = groups.get(k) || { key: k, payments: [] }; g.payments.push(p); groups.set(k, g);
      }
      const hits = [...groups.values()].filter((g) => g.payments.reduce((s, p) => s - Number(p.amount_cents), 0) === amt);
      if (hits.length === 1) {
        const g = hits[0]; const p0 = g.payments[0]; const id = `returned:${t.id}`;
        proposals.push({ id, kind: 'returned_payment', posting_date: t.posting_date, amount_cents: amt, source_reference: `bankrec:${t.id}`,
          description: `Returned deposit: ${g.payments.map((p) => p.description || 'payment').join(' + ')} (${p0.address || p0.vantaca_account_id}) returned by the bank ${t.posting_date}`,
          lines: [{ account_number: '1300', debit_cents: amt, credit_cents: 0, memo: `Returned payment ${p0.vantaca_account_id || ''} ${day(p0.transaction_date)}`, property_id: p0.property_id }, { account_number: cashAcct, debit_cents: 0, credit_cents: amt, memo: `${label} ${t.description} ${t.posting_date}` }],
          payments: g.payments.map((p) => ({ id: p.id, amount_cents: Number(p.amount_cents), transaction_date: day(p.transaction_date), description: p.description, property_id: p.property_id, vantaca_account_id: p.vantaca_account_id })),
          evidence: { ...ev, basis: `The returned amount equals the ${g.payments.length} payment(s) posted ${day(p0.transaction_date)} to account ${p0.vantaca_account_id || p0.property_id} (${p0.address || ''}), the only payments of that total in the prior 21 days. The homeowner's receivable is restored; no NSF fee is charged unless a fee schedule authorizes it.` } });
        row.operator_notes = `Proposed ${id}: reverse the payment(s) on the homeowner ledger and Dr 1300 / Cr ${cashAcct}. Awaiting approval.`;
        exc({ ...base, code: 'returned_payment', proposal_id: id, text: `Returned deposit ${money(t.amount_cents)} on ${t.posting_date} matches ${g.payments.length} payment(s) from ${p0.address || p0.vantaca_account_id} on ${day(p0.transaction_date)}. Proposed: reverse them and restore the receivable.` });
      } else {
        row.operator_notes = hits.length ? `${hits.length} homeowners have payments of this total; identify the right one from the bank's return notice.` : 'No homeowner payment of this total in the prior 21 days; get the return notice from the bank.';
        exc({ ...base, code: 'returned_payment_unidentified', text: `Returned deposit ${money(t.amount_cents)} on ${t.posting_date}: ${row.operator_notes}` });
      }
    } else if (kind === 'interest' && intAcct) {
      const id = `interest:${t.id}`;
      proposals.push({ id, kind: 'journal_entry', posting_date: t.posting_date, amount_cents: t.amount_cents, source_reference: `bankrec:${t.id}`, description: `Bank interest (${label} ${t.posting_date})`,
        lines: [{ account_number: cashAcct, debit_cents: t.amount_cents, credit_cents: 0, memo: `${label} ${t.description}` }, { account_number: intAcct, debit_cents: 0, credit_cents: t.amount_cents, memo: `Interest ${t.posting_date}` }],
        evidence: { ...ev, basis: `Bank statement interest credit; coded to ${intAcct} per the community's bank reconciliation settings.` } });
      row.operator_notes = `Proposed ${id}. Awaiting approval.`;
      exc({ ...base, code: 'unrecorded_interest', proposal_id: id, text: `Bank interest ${money(t.amount_cents)} on ${t.posting_date} is not in the GL. Proposed: Dr ${cashAcct} / Cr ${intAcct}.` });
    } else {
      const dup = kind === 'card_purchase' ? others.filter((o) => Number(o.amount_cents) === t.amount_cents && days(o.posting_date, t.posting_date) <= S.duplicate_window_days) : [];
      const why = {
        bank_fee: 'Bank charge not in the GL, and no bank fee account is configured.',
        interest: 'Bank interest not in the GL, and no interest income account is configured for this account.',
        transfer: 'Transfer not in the GL: record it against the other account once the purpose is confirmed.',
        unrecorded_receipt: 'Receipt not in the GL: identify the payer from the payout contents or deposit detail before recording.',
        card_purchase: 'Card purchase not in the GL: obtain the receipt or order detail to code it.',
        unexplained: 'Not in the GL and not recognized: investigate.',
      }[kind];
      const dupText = dup.length ? ` POSSIBLE DUPLICATE: the same amount was charged on ${dup.map((o) => `${o.account_label} ${day(o.posting_date)}`).join(', ')}.` : '';
      row.operator_notes = `EXCEPTION QUEUE: ${why}${dupText}`;
      exc({ ...base, code: kind === 'card_purchase' ? 'needs_receipt' : kind === 'bank_fee' || kind === 'interest' ? `uncoded_${kind}` : kind, possible_duplicate: dup.length > 0, text: `${money(t.amount_cents)} on ${t.posting_date} (${t.description}): ${why}${dupText}` });
    }
    if (t.group_problem) row.operator_notes = `${row.operator_notes || ''} Payout contents: ${t.group_problem}.`.trim();
    items.push(row);
  }

  // cleared since the prior month-end -------------------------------------------
  const clearedSincePrior = [
    ...openingItems.filter((o) => inMonth(o.cleared)).map((o) => ({ date: o.date, cleared: o.cleared, amount_cents: o.amount_cents, description: o.description, ref: `opening ${asOf}` })),
    ...cands.filter((g) => g.posting_date <= priorEnd && inMonth(g.cleared)).map((g) => ({ date: g.posting_date, cleared: g.cleared, amount_cents: g.amount_cents, description: `${g.memo || g.description || ''}`.trim().slice(0, 120), ref: g.reference })),
  ];

  // outstanding at the prior month-end but voided (with its reversal) or corrected this month
  const voidedSincePrior = ops.filter((l) => internal.has(l.je_id) && !l.reverses_je_id && !corrected.byCorrecting.has(l.je_id) && l.posting_date <= priorEnd)
    .map((l) => {
      const r = ops.find((x) => x.reverses_je_id === l.je_id);
      if (r) return { date: l.posting_date, voided: r.posting_date, amount_cents: l.amount_cents, description: `${l.memo || l.description || ''}`.trim().slice(0, 120), ref: l.reference, reversal_ref: r.reference, kind: 'reversal' };
      const c = corrected.byCorrected.get(l.je_id); const cl = c && ops.find((x) => x.je_id === c);
      return cl ? { date: l.posting_date, voided: cl.posting_date, amount_cents: l.amount_cents, description: `${l.memo || l.description || ''}`.trim().slice(0, 120), ref: l.reference, reversal_ref: cl.reference, kind: 'correction' } : {};
    })
    .filter((v) => v.voided && v.voided >= period_start);

  return finish({ input, S, exceptions, proposals, items, stmt, glBalance, clearedSincePrior, voidedSincePrior, matchedCount: cands.filter((g) => g.cleared).length + openingItems.filter((o) => o.cleared).length, internalCount: internal.size, correctionPairs: corrected.pairs });
}

function finish({ input, S, exceptions, proposals, items = [], stmt = null, glBalance = null, clearedSincePrior = [], voidedSincePrior = [], matchedCount = 0, internalCount = 0, correctionPairs = [], status = null }) {
  const sum = (cat) => items.filter((i) => i.category === cat).reduce((t, i) => t + i.amount_cents, 0);
  const oc = sum('outstanding_check'); const dit = sum('deposit_in_transit'); const bo = sum('bank_only'); const adj = sum('manual_adjustment');
  const bankEnding = stmt ? Number(stmt.ending_balance_cents) : null;
  const adjBank = bankEnding == null ? null : bankEnding + oc + dit - adj;
  const adjBook = glBalance == null ? null : glBalance + bo;
  const difference = adjBank == null || adjBook == null ? null : adjBank - adjBook;
  const open = exceptions.filter((e) => e.severity !== 'info');
  const st = status || (exceptions.some((e) => e.severity === 'blocking') ? 'blocked' : difference !== 0 ? 'unbalanced' : open.length ? 'in_progress' : 'reconciled');
  if (!status && difference !== 0 && difference != null) exceptions.push({ code: 'difference', severity: 'open', amount_cents: difference, text: `The reconciliation is off by ${money(difference)}: adjusted bank ${money(adjBank)} vs adjusted book ${money(adjBook)}.` });
  return {
    account: input.account, period_start: input.period_start, period_end: input.period_end, settings: S,
    statement: stmt ? { id: stmt.id, period_start: day(stmt.statement_period_start), period_end: day(stmt.statement_period_end), beginning_balance_cents: Number(stmt.beginning_balance_cents), ending_balance_cents: bankEnding } : null,
    totals: { bank_ending_cents: bankEnding, gl_ending_cents: glBalance, outstanding_checks_cents: oc, deposits_in_transit_cents: dit, bank_only_cents: bo, manual_adjustments_cents: adj,
      adjusted_bank_cents: adjBank, adjusted_book_cents: adjBook, difference_cents: difference, matched: items.filter((i) => i.category === 'matched').length, matched_since_cutover: matchedCount, internal_pairs: internalCount / 2, correction_pairs: correctionPairs.length,
      outstanding_count: items.filter((i) => ['outstanding_check', 'deposit_in_transit'].includes(i.category)).length, open_exceptions: exceptions.filter((e) => e.severity !== 'info').length, proposals: proposals.length,
      proposals_cents: proposals.reduce((t, p) => t + p.amount_cents, 0) },
    status: st, items, exceptions, proposals, cleared_since_prior: clearedSincePrior, voided_since_prior: voidedSincePrior, correction_pairs: correctionPairs,
  };
}

// The report Kat sends with every run (plain text, Ed-voice: no em dashes).
function reportText(r) {
  const t = r.totals; const L = [];
  L.push(`${r.account.label}: bank reconciliation for ${r.period_end}`);
  if (r.statement) L.push(`Statement ${r.statement.period_start} to ${r.statement.period_end}: beginning ${money(r.statement.beginning_balance_cents)}, ending ${money(r.statement.ending_balance_cents)}.`);
  if (t.bank_ending_cents != null) {
    L.push(`Bank ending balance ${money(t.bank_ending_cents)}; outstanding checks ${money(t.outstanding_checks_cents)}; deposits in transit ${money(t.deposits_in_transit_cents)}; bank-side adjustments ${money(-t.manual_adjustments_cents)}; adjusted bank ${money(t.adjusted_bank_cents)}.`);
    L.push(`GL balance ${money(t.gl_ending_cents)}; bank items not yet in the GL ${money(t.bank_only_cents)}; adjusted book ${money(t.adjusted_book_cents)}.`);
    L.push(`Difference ${money(t.difference_cents)}. Matched this month ${t.matched}; outstanding ${t.outstanding_count}; cleared since the prior month-end ${r.cleared_since_prior.length}${r.voided_since_prior.length ? `; voided since the prior month-end ${r.voided_since_prior.map((v) => `${v.ref} ${money(v.amount_cents)} (${v.kind === 'correction' ? 'corrected' : 'reversed'} by ${v.reversal_ref})`).join(', ')}` : ''}.`);
  }
  const errs = r.items.filter((i) => i.match_method === 'confirmed_bank_error');
  if (errs.length) L.push(`Confirmed bank errors (the books are right; the bank is to correct): ${errs.map((i) => `${i.description}, ${money(i.amount_cents)}`).join('; ')}.`);
  if (r.proposals.length) L.push(`Proposed entries needing approval: ${r.proposals.map((p) => `${p.description} ${money(p.amount_cents)}`).join('; ')}.`);
  if (r.exceptions.length) L.push(`Exceptions: ${r.exceptions.map((e) => e.text).join(' | ')}`);
  L.push(`Status: ${{ reconciled: 'reconciled, nothing open', in_progress: 'balances to $0.00 with open exceptions (not complete)', unbalanced: 'does not balance', blocked: 'blocked' }[r.status] || r.status}.`);
  return L.join('\n');
}

// ---------------------------------------------------------------------------
// Loader: everything reconcileAccountMonth needs, from trustEd tables.
// ---------------------------------------------------------------------------
// The correction links whose correcting entry is among `jeIds` (chunked: .in() over many ids
// exceeds the URL limit). Before migration 588 is applied the table is absent: warn, pair nothing.
async function loadCorrections(supabase, community_id, jeIds) {
  const { fetchAllQuery } = require('../db/fetch_all');
  const out = [];
  for (let i = 0; i < jeIds.length; i += 100) {
    try {
      out.push(...await fetchAllQuery(() => supabase.from('journal_entry_corrections').select('id, correcting_je_id, corrected_je_id')
        .eq('community_id', community_id).in('correcting_je_id', jeIds.slice(i, i + 100))));
    } catch (e) {
      if (e && (e.code === 'PGRST205' || e.code === '42P01' || /Could not find the table/i.test(String(e.message || '')))) { console.warn('[monthly_rec] correction links unavailable (migration 588 not applied?):', e.message); return []; }
      throw e;
    }
  }
  return out;
}

async function loadAccountMonth(supabase, { community_id, bank_account_id, period_end, settings = {}, codings = [] }) {
  const { fetchAllQuery } = require('../db/fetch_all');
  const must = async (q, what) => { const { data, error } = await q; if (error) throw new Error(`${what}: ${error.message}`); return data; };
  const pe = day(period_end); const ps = `${pe.slice(0, 7)}-01`;
  const ba = await must(supabase.from('bank_accounts').select('id, community_id, account_nickname, account_last4, gl_account_number, opening_position').eq('id', bank_account_id).single(), 'bank account');
  if (ba.community_id !== community_id) throw Object.assign(new Error('bank account is not in this community'), { code: 'invalid_input' });
  const coa = await must(supabase.from('chart_of_accounts').select('id').eq('community_id', community_id).eq('account_number', ba.gl_account_number).maybeSingle(), 'cash account');
  if (!coa) throw Object.assign(new Error(`GL account ${ba.gl_account_number} not found for this community`), { code: 'invalid_input' });
  const raw = await fetchAllQuery(() => supabase.from('journal_entry_lines')
    .select('id, debit_cents, credit_cents, memo, journal_entries!inner(id, reference, posting_date, description, status, void_reversal_je_id, reverses_je_id, source_module, community_id)')
    .eq('account_id', coa.id).eq('journal_entries.community_id', community_id).lte('journal_entries.posting_date', pe));
  const glLines = raw.filter((l) => countsInGl(l.journal_entries)).map((l) => ({ id: l.id, je_id: l.journal_entries.id, reference: l.journal_entries.reference, posting_date: l.journal_entries.posting_date,
    amount_cents: Number(l.debit_cents) - Number(l.credit_cents), memo: l.memo, description: l.journal_entries.description, source_module: l.journal_entries.source_module, reverses_je_id: l.journal_entries.reverses_je_id }));
  // Correction links (journal_entry_corrections, migs 503 + 588) for the entries on this account.
  const corrections = await loadCorrections(supabase, community_id, [...new Set(glLines.map((l) => l.je_id))]);
  const statements = await must(supabase.from('bank_statement_imports').select('id, statement_period_start, statement_period_end, beginning_balance_cents, ending_balance_cents')
    .eq('bank_account_id', ba.id).eq('status', 'completed').lte('statement_period_end', pe).order('statement_period_end'), 'statements');
  const asOf = ba.opening_position && ba.opening_position.as_of_date;
  const ids = statements.filter((s) => !asOf || day(s.statement_period_end) > asOf).map((s) => s.id);
  const bankTxns = ids.length ? await fetchAllQuery(() => supabase.from('bank_statement_transactions').select('id, bank_statement_import_id, posting_date, amount_cents, description, check_number, transaction_type').in('bank_statement_import_id', ids)) : [];

  // other accounts' bank lines around the month (duplicate-charge check)
  const otherAccts = await must(supabase.from('bank_accounts').select('id, account_nickname, account_last4').eq('community_id', community_id).neq('id', ba.id), 'other accounts');
  let otherBankTxns = [];
  if (otherAccts.length) {
    const oImps = await must(supabase.from('bank_statement_imports').select('id, bank_account_id').in('bank_account_id', otherAccts.map((a) => a.id)).eq('status', 'completed').gte('statement_period_end', ps), 'other statements');
    if (oImps.length) {
      const lab = Object.fromEntries(otherAccts.map((a) => [a.id, `${a.account_nickname || 'account'}${a.account_last4 ? ' ' + a.account_last4 : ''}`]));
      const imp = Object.fromEntries(oImps.map((i) => [i.id, i.bank_account_id]));
      const rows = await fetchAllQuery(() => supabase.from('bank_statement_transactions').select('id, bank_statement_import_id, posting_date, amount_cents, description').in('bank_statement_import_id', oImps.map((i) => i.id)).gte('posting_date', addDays(ps, -7)).lte('posting_date', addDays(pe, 7)));
      otherBankTxns = rows.map((r) => ({ ...r, account_label: lab[imp[r.bank_statement_import_id]] }));
    }
  }
  // homeowner payments, only when a returned item needs matching
  let homeownerPayments = [];
  const returned = bankTxns.filter((t) => day(t.posting_date) >= ps && day(t.posting_date) <= pe && classifyBankLine(t) === 'returned_payment');
  if (returned.length) {
    const lo = addDays(returned.map((t) => day(t.posting_date)).sort()[0], -21);
    const pay = await fetchAllQuery(() => supabase.from('homeowner_transactions').select('id, property_id, vantaca_account_id, transaction_date, amount_cents, description, properties(street_address)')
      .eq('community_id', community_id).eq('txn_type', 'payment').gte('transaction_date', lo).lte('transaction_date', pe));
    const rev = await fetchAllQuery(() => supabase.from('homeowner_transactions').select('id, reverses_txn_id').eq('community_id', community_id).not('reverses_txn_id', 'is', null).gte('transaction_date', lo));
    const reversed = new Set(rev.map((r) => r.reverses_txn_id));
    homeownerPayments = pay.filter((p) => !reversed.has(p.id)).map((p) => ({ ...p, address: p.properties && p.properties.street_address }));
  }
  // receipts coded with payout contents: current owner per account, the community's undeposited
  // funds account, and the committed payments near those dates (duplicate check)
  const receiptCodings = (codings || []).filter((c) => Array.isArray(c.receipts) && c.receipts.length);
  let receiptOwners = {}; let undepositedAccount = null;
  if (receiptCodings.length) {
    const accts = [...new Set(receiptCodings.flatMap((c) => c.receipts.map((x) => String(x.vantaca_account_id))))];
    const props = await must(supabase.from('properties').select('id, street_address, vantaca_account_id, trusted_account_number').eq('community_id', community_id).in('vantaca_account_id', accts), 'receipt properties');
    const ten = props.length ? await must(supabase.from('ownership_tenures').select('id, property_id').in('property_id', props.map((p) => p.id)).eq('kind', 'owner').is('end_date', null), 'receipt tenures') : [];
    const own = ten.length ? await must(supabase.from('property_ownerships').select('tenure_id, contact_id, is_primary, start_date').in('tenure_id', ten.map((x) => x.id)), 'receipt contacts') : [];
    for (const a of accts) {
      const ps1 = props.filter((p) => String(p.vantaca_account_id) === a); if (ps1.length !== 1) continue;
      const ts = ten.filter((x) => x.property_id === ps1[0].id); if (ts.length !== 1) continue;
      const c = own.filter((o) => o.tenure_id === ts[0].id).sort((x, y) => (y.is_primary ? 1 : 0) - (x.is_primary ? 1 : 0) || String(x.start_date).localeCompare(String(y.start_date)))[0];
      receiptOwners[a] = { property_id: ps1[0].id, tenure_id: ts[0].id, contact_id: c ? c.contact_id : null, trusted_account_number: ps1[0].trusted_account_number || null, address: ps1[0].street_address || null };
    }
    const role = await must(supabase.from('community_account_roles').select('chart_of_accounts(account_number)').eq('community_id', community_id).eq('role', 'undeposited_funds').maybeSingle(), 'undeposited funds role');
    undepositedAccount = (role && role.chart_of_accounts && role.chart_of_accounts.account_number) || null;
    const dates = receiptCodings.flatMap((c) => c.receipts.map((x) => day(x.payment_date || pe))).sort();
    const near = await fetchAllQuery(() => supabase.from('homeowner_transactions').select('id, property_id, vantaca_account_id, transaction_date, amount_cents, description, transaction_upload_batches!inner(status)')
      .eq('community_id', community_id).eq('txn_type', 'payment').eq('transaction_upload_batches.status', 'committed').in('vantaca_account_id', accts).gte('transaction_date', addDays(dates[0], -10)).lte('transaction_date', addDays(dates[dates.length - 1], 10)));
    const seen = new Set(homeownerPayments.map((p) => p.id));
    for (const p of near) if (!seen.has(p.id)) homeownerPayments.push({ id: p.id, property_id: p.property_id, vantaca_account_id: p.vantaca_account_id, transaction_date: p.transaction_date, amount_cents: p.amount_cents, description: p.description });
  }
  // consolidated deposits: the processor payout contents and the deposit register already loaded
  // (Bank Rec uploads, migration 240), for the statements in play. Read-only evidence.
  let payouts = []; let deposits = [];
  if (bankTxns.length) {
    const lo = addDays(asOf ? day(asOf) : ps, -10); const hi = addDays(pe, 7);
    payouts = await fetchAllQuery(() => supabase.from('bank_rec_payouts').select('id, trxn_date, payout_date, account_ref, kind, txn_type, amount_cents')
      .eq('community_id', community_id).gte('payout_date', lo).lte('payout_date', hi));
    deposits = (await fetchAllQuery(() => supabase.from('bank_rec_deposits').select('id, account_last4, deposit_date, description, check_number, amount_cents')
      .eq('community_id', community_id).gte('deposit_date', lo).lte('deposit_date', hi)))
      .filter((d) => !d.account_last4 || !ba.account_last4 || String(d.account_last4) === String(ba.account_last4));
  }
  // unidentified receipts: the community's suspense account by role (mig 524); none -> not proposed
  let unidentifiedAccount = null;
  if ((codings || []).some((c) => c.unidentified)) {
    const role = await must(supabase.from('community_account_roles').select('chart_of_accounts(account_number)').eq('community_id', community_id).eq('role', 'unidentified_receipts').maybeSingle(), 'unidentified receipts role');
    unidentifiedAccount = (role && role.chart_of_accounts && role.chart_of_accounts.account_number) || null;
  }
  return {
    account: { id: ba.id, label: `${ba.account_nickname || 'Bank account'}${ba.account_last4 ? ' ' + ba.account_last4 : ''}`, gl_account_number: ba.gl_account_number, cash_account_id: coa.id },
    period_start: ps, period_end: pe, opening: ba.opening_position, statements, bankTxns, glLines, corrections, otherBankTxns, homeownerPayments, settings, codings, receiptOwners, undepositedAccount, unidentifiedAccount, payouts, deposits,
  };
}

async function runAccountMonth(supabase, args) {
  return reconcileAccountMonth(await loadAccountMonth(supabase, args));
}

// ---------------------------------------------------------------------------
// Posting approved proposals. Each is idempotent on its source_reference
// (bankrec:<bank transaction id>): an entry already in the GL is reported, not
// posted twice. A returned payment reverses the homeowner's payment(s) on the
// ledger (draft batch -> rows -> GL entry -> commit; the batch is reverted if
// the GL entry fails) exactly like the 8/26 returned checks (JE-2026-00512).
// ---------------------------------------------------------------------------
async function postProposals(supabase, { community_id, proposals, actor, approver }) {
  const P = require('../accounting/posting');
  const must = async (q, what) => { const { data, error } = await q; if (error) throw new Error(`${what}: ${error.message}`); return data; };
  const out = [];
  if (!proposals.length) return out;
  const nums = [...new Set(proposals.flatMap((p) => [...p.lines, ...(p.receipts || []).flatMap((x) => x.lines)].map((l) => l.account_number)))];
  const coa = await must(supabase.from('chart_of_accounts').select('id, account_number, fund_id').eq('community_id', community_id).in('account_number', nums), 'accounts');
  const A = Object.fromEntries(coa.map((a) => [a.account_number, a]));
  for (const n of nums) if (!A[n]) throw Object.assign(new Error(`GL account ${n} does not exist for this community`), { code: 'blocked' });
  const needFunds = proposals.some((p) => p.lines.some((l) => l.fund_code));
  const FUND = needFunds ? Object.fromEntries((await must(supabase.from('account_funds').select('id, fund_code').eq('community_id', community_id), 'funds')).map((x) => [x.fund_code, x.id])) : {};
  const fundFor = (l) => { if (!l.fund_code) return A[l.account_number].fund_id; if (!FUND[l.fund_code]) throw Object.assign(new Error(`fund ${l.fund_code} does not exist for this community`), { code: 'blocked' }); return FUND[l.fund_code]; };
  const lines = (p) => p.lines.map((l) => ({ account_id: A[l.account_number].id, fund_id: fundFor(l), debit_cents: l.debit_cents, credit_cents: l.credit_cents, memo: l.memo, ...(l.property_id ? { property_id: l.property_id } : {}) }));
  const notes = (p) => `${p.evidence.basis} Bank line ${p.evidence.bank_date} "${p.evidence.bank_description}" (statement import ${p.evidence.statement_import_id}). Prepared by ${actor}; approved by ${approver}.`;
  for (const p of proposals) {
    if (p.kind === 'homeowner_receipts') { out.push(await postReceipts(supabase, { community_id, p, lines, notes, must })); continue; }
    const prior = await must(supabase.from('journal_entries').select('id, reference').eq('community_id', community_id).eq('source_reference', p.source_reference).limit(1), 'idempotency');
    if (prior.length) { out.push({ id: p.id, already_posted: prior[0].reference }); continue; }
    if (p.kind === 'journal_entry') {
      const je = await P.postJournalEntry({ community_id, posting_date: p.posting_date, source_module: 'bank_reconciliation', source_reference: p.source_reference, description: p.description, notes: notes(p), lines: lines(p) });
      out.push({ id: p.id, reference: je.entry.reference, journal_entry_id: je.entry.id, amount_cents: p.amount_cents });
    } else if (p.kind === 'returned_payment') {
      const ids = p.payments.map((x) => x.id);
      const pays = await must(supabase.from('homeowner_transactions').select('*').in('id', ids).eq('community_id', community_id).eq('txn_type', 'payment'), 'payments');
      if (pays.length !== ids.length) throw Object.assign(new Error(`${p.id}: the payments to reverse are no longer on the ledger`), { code: 'blocked' });
      const already = await must(supabase.from('homeowner_transactions').select('id').in('reverses_txn_id', ids), 'existing reversals');
      if (already.length) throw Object.assign(new Error(`${p.id}: a payment is already reversed on the homeowner ledger`), { code: 'blocked' });
      const comm = await must(supabase.from('communities').select('management_company_id').eq('id', community_id).single(), 'community');
      const b = await must(supabase.from('transaction_upload_batches').insert({ management_company_id: comm.management_company_id, community_id, period_label: `Returned deposit ${p.posting_date} (bank reconciliation)`, as_of_date: p.posting_date,
        source_format: 'manual', row_count: pays.length, account_count: 1, total_charges_cents: p.amount_cents, total_payments_cents: 0, status: 'draft', min_transaction_date: p.posting_date, max_transaction_date: p.posting_date,
        notes: notes(p).slice(0, 2000) }).select('id').single(), 'batch');
      const revert = async (why) => { await supabase.from('transaction_upload_batches').update({ status: 'reverted', reverted_at: new Date().toISOString(), reverted_reason: String(why).slice(0, 500) }).eq('id', b.id); };
      const { data: revRows, error: ie } = await supabase.from('homeowner_transactions').insert(pays.map((x, n) => ({ source_batch_id: b.id, source_row_index: n + 1, community_id, vantaca_account_id: x.vantaca_account_id, trusted_account_number: x.trusted_account_number,
        property_id: x.property_id, contact_id: x.contact_id, tenure_id: x.tenure_id, transaction_date: p.posting_date, txn_type: 'charge', charge_category: 'payment_reversal', amount_cents: -x.amount_cents, reverses_txn_id: x.id,
        description: `Returned payment: ${x.description || 'payment'} (${x.transaction_date}, returned by the bank ${p.posting_date})` }))).select('id, reverses_txn_id, property_id, tenure_id, amount_cents');
      if (ie) { await revert(ie.message); throw new Error(`${p.id}: ledger rows: ${ie.message}`); }
      // Control accounts (migration 599): the receivable lines become each reversal row's owner activity; the engine
      // commits the draft rows with the GL in one transaction.
      const ctl = typeof P.controlAccounts === 'function' ? await P.controlAccounts(community_id) : null;
      const glLines = ctl && ctl.size ? [...lines(p).filter((l) => !(ctl.get(l.account_id) && ctl.get(l.account_id).subledger === 'homeowner')),
        ...(revRows || []).map((rr) => ({ account_id: [...ctl.entries()].find(([, c]) => c.position === 'receivable')[0], debit_cents: Number(rr.amount_cents), credit_cents: 0, property_id: rr.property_id, memo: `Returned payment ${p.posting_date}`,
          owner: { property_id: rr.property_id, tenure_id: rr.tenure_id, homeowner_transaction_id: rr.id, txn_type: 'charge', charge_category: 'payment_reversal' } }))] : lines(p);
      let je;
      try { je = await P.postJournalEntry({ community_id, posting_date: p.posting_date, source_module: 'bank_reconciliation', source_reference: p.source_reference, description: p.description, notes: notes(p), lines: glLines, created_by: 'bank_reconciliation' }); }
      catch (e) { await revert(e.message); throw e; }
      await must(supabase.from('transaction_upload_batches').update({ status: 'committed' }).eq('id', b.id).select('id'), 'commit batch');
      out.push({ id: p.id, reference: je.entry.reference, journal_entry_id: je.entry.id, ledger_batch_id: b.id, amount_cents: p.amount_cents });
    } else throw new Error(`unknown proposal kind ${p.kind}`);
  }
  return out;
}

// Homeowner payments from a coded payout. One subledger batch keyed to the bank line holds the
// payment rows (DRAFT, invisible to every reader); each payment's entry (Dr undeposited / Cr 1300,
// on its payment date) and then the deposit entry (Dr cash / Cr undeposited, on the bank date) post,
// each idempotent on its own source_reference; only then is the batch committed. An interrupted
// post leaves the draft batch and whatever entries posted; approving again finishes it and
// duplicates nothing. A payment of the same amount already committed on that owner's ledger near
// that date blocks the post.
async function postReceipts(supabase, { community_id, p, lines, notes, must }) {
  const P = require('../accounting/posting');
  // Control accounts (Ed 2026-11-28, migration 599): each payment is owner activity. Its entry (Dr undeposited,
  // owner receipt on its payment date) and its owner-ledger row are written by the engine in ONE transaction;
  // the engine classifies it (receivable first, the rest prepaid). No draft batch, no separate commit.
  const ctl = typeof P.controlAccounts === 'function' ? await P.controlAccounts(community_id) : null;
  if (ctl && ctl.size) {
    const refsFor = async () => must(supabase.from('journal_entries').select('id, reference, source_reference').eq('community_id', community_id).in('source_reference', [p.source_reference, ...p.receipts.map((x) => x.source_reference)]).neq('status', 'voided'), 'receipt entries');
    const have = new Map((await refsFor()).map((j) => [j.source_reference, j]));
    for (const x of p.receipts.filter((r) => !have.get(r.source_reference))) {
      const lo = new Date(Date.parse(x.payment_date) - 10 * 864e5).toISOString().slice(0, 10); const hi = new Date(Date.parse(x.payment_date) + 10 * 864e5).toISOString().slice(0, 10);
      const dup = await must(supabase.from('homeowner_transactions').select('id, transaction_date, raw_row_jsonb, transaction_upload_batches!inner(status)').eq('community_id', community_id).eq('txn_type', 'payment').eq('vantaca_account_id', x.vantaca_account_id)
        .eq('amount_cents', -x.amount_cents).eq('transaction_upload_batches.status', 'committed').gte('transaction_date', lo).lte('transaction_date', hi).limit(5), 'duplicate check');
      const other = dup.filter((d) => !(d.raw_row_jsonb && d.raw_row_jsonb.bank_transaction_id === p.evidence.bank_transaction_id));
      if (other.length) throw Object.assign(new Error(`${p.id}: account ${x.vantaca_account_id} already has a payment of this amount on ${other[0].transaction_date}`), { code: 'blocked' });
    }
    const posted = [];
    for (const x of p.receipts) {
      let j = have.get(x.source_reference);
      if (!j) {
        const ls = lines(x).map((l) => (ctl.get(l.account_id) && ctl.get(l.account_id).subledger === 'homeowner' ? { ...l, owner: { property_id: x.property_id, tenure_id: x.tenure_id, txn_type: 'payment', charge_category: 'payment',
          receipt: { source_system: x.reference ? 'vantaca' : 'bank', source_reference: x.reference ? String(x.reference) : `bank:${p.evidence.bank_transaction_id}:${x.n}`, payment_date: x.payment_date, account_ref: x.vantaca_account_id, bank_transaction_id: p.evidence.bank_transaction_id },
          description: `Payment: ${x.method || 'electronic'}${x.reference ? ' ' + x.reference : ''} (deposited ${p.posting_date})`,
          raw: { source: 'bank_reconciliation_receipt', method: x.method, reference: x.reference, bank_transaction_id: p.evidence.bank_transaction_id, deposit_date: p.posting_date } } } : l));
        j = (await P.postJournalEntry({ community_id, posting_date: x.payment_date, source_module: 'bank_reconciliation', source_reference: x.source_reference, created_by: 'bank_reconciliation',
          description: (`Homeowner payment ${x.vantaca_account_id} ${x.address || ''}: ${x.method || 'electronic'} ${x.payment_date}`).replace(/\s+/g, ' ').slice(0, 300), notes: notes(p), lines: ls })).entry;
      }
      posted.push(j.reference);
    }
    let dep = have.get(p.source_reference);
    if (!dep) dep = (await P.postJournalEntry({ community_id, posting_date: p.posting_date, source_module: 'bank_reconciliation', source_reference: p.source_reference, description: p.description, notes: notes(p), lines: lines(p), created_by: 'bank_reconciliation' })).entry;
    return { id: p.id, reference: dep.reference, journal_entry_id: dep.id, payment_entries: posted, amount_cents: p.amount_cents };
  }
  const batches = await must(supabase.from('transaction_upload_batches').select('id, status').eq('community_id', community_id).eq('uploaded_by', p.source_reference).in('status', ['draft', 'committed']), 'receipt batch');
  const done = batches.find((b) => b.status === 'committed');
  const refsFor = async () => must(supabase.from('journal_entries').select('id, reference, source_reference').eq('community_id', community_id).in('source_reference', [p.source_reference, ...p.receipts.map((x) => x.source_reference)]), 'receipt entries');
  if (done) return { id: p.id, already_posted: (await refsFor()).map((j) => j.reference).join(', '), ledger_batch_id: done.id };
  let batch = batches.find((b) => b.status === 'draft');
  if (!batch) {
    for (const x of p.receipts) {
      const lo = new Date(Date.parse(x.payment_date) - 10 * 864e5).toISOString().slice(0, 10); const hi = new Date(Date.parse(x.payment_date) + 10 * 864e5).toISOString().slice(0, 10);
      const dup = await must(supabase.from('homeowner_transactions').select('id, transaction_date, transaction_upload_batches!inner(status)').eq('community_id', community_id).eq('txn_type', 'payment').eq('vantaca_account_id', x.vantaca_account_id)
        .eq('amount_cents', -x.amount_cents).eq('transaction_upload_batches.status', 'committed').gte('transaction_date', lo).lte('transaction_date', hi).limit(1), 'duplicate check');
      if (dup.length) throw Object.assign(new Error(`${p.id}: account ${x.vantaca_account_id} already has a payment of this amount on ${dup[0].transaction_date}`), { code: 'blocked' });
    }
    const comm = await must(supabase.from('communities').select('management_company_id').eq('id', community_id).single(), 'community');
    const dates = p.receipts.map((x) => x.payment_date).sort();
    batch = await must(supabase.from('transaction_upload_batches').insert({ management_company_id: comm.management_company_id, community_id, period_label: `Homeowner payments deposited ${p.posting_date} (bank reconciliation)`, as_of_date: dates[dates.length - 1],
      source_format: 'manual', row_count: p.receipts.length, account_count: new Set(p.receipts.map((x) => x.vantaca_account_id)).size, total_charges_cents: 0, total_payments_cents: p.amount_cents, status: 'draft',
      min_transaction_date: dates[0], max_transaction_date: dates[dates.length - 1], uploaded_by: p.source_reference, notes: notes(p).slice(0, 2000) }).select('id, status').single(), 'batch');
    await must(supabase.from('homeowner_transactions').insert(p.receipts.map((x) => ({ source_batch_id: batch.id, source_row_index: x.n, community_id, vantaca_account_id: x.vantaca_account_id, trusted_account_number: x.trusted_account_number,
      property_id: x.property_id, contact_id: x.contact_id, tenure_id: x.tenure_id, transaction_date: x.payment_date, txn_type: 'payment', charge_category: 'payment', amount_cents: -x.amount_cents,
      description: `Payment: ${x.method || 'electronic'}${x.reference ? ' ' + x.reference : ''} (deposited ${p.posting_date})`,
      raw_row_jsonb: { source: 'bank_reconciliation_receipt', method: x.method, reference: x.reference, bank_transaction_id: p.evidence.bank_transaction_id, deposit_date: p.posting_date } }))).select('id'), 'payment rows');
  }
  const have = new Map((await refsFor()).map((j) => [j.source_reference, j]));
  const posted = [];
  for (const x of p.receipts) {
    let j = have.get(x.source_reference);
    if (!j) j = (await P.postJournalEntry({ community_id, posting_date: x.payment_date, source_module: 'bank_reconciliation', source_reference: x.source_reference,
      description: (`Homeowner payment ${x.vantaca_account_id} ${x.address || ''}: ${x.method || 'electronic'} ${x.payment_date}`).replace(/\s+/g, ' ').slice(0, 300), notes: notes(p), lines: lines(x) })).entry;
    posted.push(j.reference);
  }
  let dep = have.get(p.source_reference);
  if (!dep) dep = (await P.postJournalEntry({ community_id, posting_date: p.posting_date, source_module: 'bank_reconciliation', source_reference: p.source_reference, description: p.description, notes: notes(p), lines: lines(p) })).entry;
  await must(supabase.from('transaction_upload_batches').update({ status: 'committed', committed_at: new Date().toISOString() }).eq('id', batch.id).eq('status', 'draft').select('id'), 'commit batch');
  return { id: p.id, reference: dep.reference, journal_entry_id: dep.id, payment_entries: posted, ledger_batch_id: batch.id, amount_cents: p.amount_cents };
}

// Store the reconciliation where the Bank Rec screens read it. One record per
// account + month: an existing record (not voided) is updated and its items
// replaced, so the stored reconciliation is always Kat's latest approved one.
async function storeReconciliation(supabase, { community_id, r, run_id, actor }) {
  const must = async (q, what) => { const { data, error } = await q; if (error) throw new Error(`${what}: ${error.message}`); return data; };
  const comm = await must(supabase.from('communities').select('management_company_id').eq('id', community_id).single(), 'community');
  const t = r.totals;
  const status = r.status === 'reconciled' ? 'reconciled' : r.status === 'unbalanced' ? 'unbalanced' : 'in_progress';
  const open = r.exceptions.filter((e) => e.severity !== 'info');
  const header = { management_company_id: comm.management_company_id, community_id, bank_account_id: r.account.id, period_start: r.period_start, period_end: r.period_end,
    bank_statement_import_id: r.statement && r.statement.id, bank_ending_balance_cents: t.bank_ending_cents, gl_ending_balance_cents: t.gl_ending_cents,
    outstanding_checks_total_cents: t.outstanding_checks_cents, deposits_in_transit_total_cents: t.deposits_in_transit_cents, bank_only_adjustments_cents: t.bank_only_cents, gl_only_adjustments_cents: 0,
    manual_adjustments_cents: -t.manual_adjustments_cents, reconciled_balance_cents: t.adjusted_bank_cents, difference_cents: t.difference_cents, status, prepared_at: new Date().toISOString(),
    notes: `${reportText(r)}\nOpen exceptions: ${open.length}. Kat's run ${run_id}; ${actor}.`.slice(0, 8000) };
  const existing = await must(supabase.from('bank_reconciliations').select('*').eq('bank_account_id', r.account.id).eq('period_end', r.period_end).neq('status', 'voided'), 'existing reconciliation');
  let id;
  let replaced = null;
  if (existing.length) {
    id = existing[0].id;
    // Never overwrite silently (Ed 2026-11-21). The prior copy, its standing and what changed
    // go into the run's event log first; if that record can't be written, nothing is replaced.
    const prior = existing[0];
    // Every item, paginated: the prior workpaper's detail is kept whole, never truncated.
    const priorItems = await require('../db/fetch_all').fetchAllQuery(() => supabase.from('bank_reconciliation_items')
      .select('id, category, amount_cents, date_ref, description, check_number, bank_transaction_id, gl_ref, match_method, match_confidence, operator_notes, reviewed_at').eq('reconciliation_id', id), { orderBy: 'id' });
    const [ps] = await require('./rec_standing').withStandings(supabase, [{ ...prior }]);
    const FIELDS = ['status', 'bank_ending_balance_cents', 'gl_ending_balance_cents', 'outstanding_checks_total_cents', 'deposits_in_transit_total_cents', 'bank_only_adjustments_cents', 'manual_adjustments_cents', 'difference_cents'];
    const changes = FIELDS.filter((k) => String(prior[k]) !== String(header[k])).map((k) => ({ field: k, was: prior[k], now: header[k] }));
    replaced = { prior_standing: ps.standing, prior_prepared_at: prior.prepared_at, prior_items: priorItems.length, changes };
    // event 'note' (the accounting_run_events CHECK list); kind names what it is.
    const fmt = (c) => c == null ? 'none' : (Number(c) / 100).toFixed(2);
    const text = `Replaced the saved ${r.period_end} reconciliation (was ${ps.standing_label}, saved ${String(prior.prepared_at || prior.updated_at || '').slice(0, 10)}). `
      + (changes.length ? 'Changed: ' + changes.map((c) => `${c.field.replace(/_cents$/, '').replace(/_/g, ' ')} ${/_cents$/.test(c.field) ? fmt(c.was) : c.was} -> ${/_cents$/.test(c.field) ? fmt(c.now) : c.now}`).join('; ') + '.' : 'No totals changed.')
      + ' The prior copy is kept in this event.';
    await must(supabase.from('accounting_run_events').insert({ run_id, event: 'note', actor, detail: {
      kind: 'reconciliation_replaced', text, reconciliation_id: id, ...replaced, prior: JSON.parse(JSON.stringify(prior)), prior_item_rows: JSON.parse(JSON.stringify(priorItems)),
    } }).select('id'), 'record the prior reconciliation');
    await must(supabase.from('bank_reconciliations').update(header).eq('id', id).select('id'), 'update reconciliation');
    await must(supabase.from('bank_reconciliation_items').delete().eq('reconciliation_id', id).select('id'), 'clear items');
  } else id = (await must(supabase.from('bank_reconciliations').insert(header).select('id').single(), 'insert reconciliation')).id;
  const rows = r.items.map((i) => ({ reconciliation_id: id, category: i.category, amount_cents: i.amount_cents, date_ref: i.date_ref || null, description: (i.description || '').slice(0, 1000), check_number: i.check_number || null,
    bank_transaction_id: i.bank_transaction_id || null, gl_ref: i.gl_ref || null, match_method: i.match_method || null, match_confidence: i.match_confidence || null, operator_notes: i.operator_notes || null }));
  for (let k = 0; k < rows.length; k += 500) await must(supabase.from('bank_reconciliation_items').insert(rows.slice(k, k + 500)).select('id'), 'insert items');
  const saved = await must(supabase.from('bank_reconciliations').select('id, bank_account_id, period_end, status, difference_cents, gl_ending_balance_cents, prepared_at, updated_at').eq('id', id).single(), 'saved reconciliation');
  const [st] = await require('./rec_standing').withStandings(supabase, [saved]);
  return { reconciliation_id: id, status, standing: st.standing, standing_reasons: st.standing_reasons, replaced: existing.length > 0, prior: replaced, items: rows.length };
}

module.exports = { reconcileAccountMonth, pairCorrections, loadCorrections, groupConsolidatedDeposits, loadAccountMonth, runAccountMonth, classifyBankLine, reportText, postProposals, storeReconciliation };
