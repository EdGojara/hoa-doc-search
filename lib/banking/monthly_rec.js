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
//      - documented bank errors; unresolved difference = adjusted bank - posted
//      GL (Ed 2026-11-28). difference (whether that is fully explained) =
//      adjusted bank - (GL + unrecorded bank items - GL entries to correct +
//      undetermined variances). status: blocked / unbalanced / in_progress
//      ("balances, not reconciled", with the reasons) / reconciled (the
//      completion standard below: nothing unrecorded, nothing to correct, every
//      item legitimate and carried, stale items investigated, $0.00).
//   8. carry-forward: month M starts from month M-1's STORED reconciliation
//      (input.prior): its ending bank balance, adjusted bank balance and its
//      itemized outstanding / unrecorded / to-correct items, each keeping its
//      identity (GL reference + amount, opening item, bank line) and original
//      date. A stored month is never silently changed: a carried item no longer
//      in the GL, an entry dated in it but posted after it was saved, or a link
//      to an entry it treated as cleared is an exception naming the item. The
//      first month starts from bank_accounts.opening_position.
//   9. Stripe payouts (Ed 2026-11-27, lib/banking/stripe_clearing.js): on the account
//      mapped to operating_cash, a bank deposit that is exactly one staged Stripe payout
//      (bank_rec_payouts kind 'stripe') whose components all tie to posted payments is
//      proposed as Dr cash / Cr Stripe clearing (stripe:payout:<po>), for approval like
//      every other proposal; then Stripe clearing is tied out at month end and any
//      difference, overdue payout or unmatched payout is an open exception.
//      A STRIPE deposit is never a new receipt: the payments are already on the
//      owner ledgers through Stripe clearing, so the only entry a Stripe payout
//      deposit can take is Dr cash / Cr Stripe clearing.
// ============================================================================

const { countsInGl } = require('../accounting/je_status');
const SC = require('./stripe_clearing');

const day = (d) => String(d || '').slice(0, 10);
const days = (a, b) => Math.abs(new Date(day(a)) - new Date(day(b))) / 864e5;
const money = (c) => { const v = Math.abs(Number(c || 0)) / 100; const s = v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); return Number(c) < 0 ? `(${s})` : s; };
const addDays = (d, n) => { const x = new Date(`${day(d)}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const normChk = (s) => String(s || '').replace(/[^0-9]/g, '').replace(/^0+/, '');
const CHECK_RE = /(?:chk|check)\s*#?\s*(\d{1,6})/i;

const DEFAULTS = { stale_check_days: 90, stale_deposit_days: 10, match_window_days: 45, duplicate_window_days: 3, combined_match_days: 5, investigation_valid_days: 45 };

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
  // A Stripe payout (Ed 2026-11-29): the payments in it are already on the owner ledgers through
  // Stripe clearing (Dr 1090 / Cr receivable at settlement), so the deposit is never a receipt.
  // Its only entry is Dr cash / Cr Stripe clearing (step 9, or a coding to the clearing account).
  if (amt > 0 && /STRIPE/i.test(d)) return 'stripe_payout';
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

// The processor payout a receipt names as its settlement ("Vantaca Pay payout 2026-08-12", "(settled
// 2026-08-12)"). A receipt that names its payout reaches the bank in THAT payout: it is never matched
// one-to-one to a bank line dated more than PAYOUT_NAMED_DAYS from it (the 8/06 $35.40 receipt of the
// 8/12 payout once took the 9/11 payout of a different $35.40 payment by amount and date).
const PAYOUT_NAMED_DAYS = 4;
function namedPayoutDate(g) {
  const t = `${g.memo || ''} ${g.description || ''}`;
  const m = t.match(/\bpayout\s+(\d{4}-\d{2}-\d{2})\b/i) || t.match(/\bsettled\s+(\d{4}-\d{2}-\d{2})\b/i);
  return m ? m[1] : null;
}
const payoutDateOk = (g, t) => !g.named_payout || days(t.posting_date, g.named_payout) <= PAYOUT_NAMED_DAYS;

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
// The payout-contents line (bank_rec_payouts) a coded payment is, when exactly one matches its account, amount and
// payment date: the receipt's identity is then vantaca_payout:<id> (one per payment, never the shared payout reference).
function payoutLineOf(payouts, x) {
  const m = (payouts || []).filter((p) => String(p.account_ref || '') === String(x.vantaca_account_id) && Math.abs(Number(p.amount_cents)) === Math.abs(Number(x.amount_cents))
    && (!x.payment_date || String(p.trxn_date || '').slice(0, 10) === String(x.payment_date).slice(0, 10)));
  return m.length === 1 ? m[0].id : null;
}
const DEPOSIT_RE = /DEPOSIT|LOCKBOX/i;
const CHECK_RECEIPT_RE = /(?:\bchk\b|\bcheck\b)\s*#?|owner check/i;
const ONLINE_RE = /\(VP\)|vantaca pay|recurring payment|one time payment|guest payment|credit card|echeck/i;
function groupConsolidatedDeposits({ bank, openingItems = [], cands = [], asOf, S = {}, payouts = [], deposits = [], operating = false }) {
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
    if (hits.length === 1) { clear(t, hits[0], 'deposit_date_group', `one of ${hits[0].length} check(s) recorded ${hits[0][0].date} deposited together as ${money(t.amount_cents)} on ${t.posting_date}`); continue; }
    if (hits.length) continue;
    // 3b. (Ed 2026-12-02) The recorded checks of exactly one book date plus ONE amount the books do not have as a check:
    //     the deposit is more than the checks by a small remainder (at most S.deposit_remainder_max_cents, default
    //     $100, and at most 5% of the deposit). When an unidentified receipt of exactly that amount is recorded on the
    //     checks' date or the bank date, it is part of the same deposit. Otherwise the remainder is a bank item the GL
    //     does not have (reported, carried until recorded to unidentified receipts); it is never assigned to an owner.
    const cap = S.deposit_remainder_max_cents != null ? Number(S.deposit_remainder_max_cents) : 10000;
    const near = [...byDate.values()].filter((bs) => bs.length >= 2).map((bs) => ({ bs, sum: bs.reduce((s, b) => s + b.amt, 0) }))
      .map((c) => ({ ...c, rest: t.amount_cents - c.sum })).filter((c) => c.rest > 0 && c.rest <= cap && c.rest * 20 <= t.amount_cents);
    if (near.length !== 1) continue;
    const { bs, sum, rest } = near[0];
    const unid = book.filter((b) => free(b, new Set(bs)) && b.amt === rest && UNIDENTIFIED_RE.test(b.text) && (b.date === t.posting_date || b.date === bs[0].date));
    if (unid.length > 1) continue;
    if (unid.length === 1) { clear(t, [...bs, unid[0]], 'deposit_date_group', `one of ${bs.length} check(s) recorded ${bs[0].date} and the unidentified receipt of ${money(rest)}, deposited together as ${money(t.amount_cents)} on ${t.posting_date}`); continue; }
    clear(t, bs, 'deposit_date_group_remainder', `one of ${bs.length} check(s) recorded ${bs[0].date} (${money(sum)}) deposited as ${money(t.amount_cents)} on ${t.posting_date}; ${money(rest)} of the deposit is not in the GL`);
    netted.push({ bank: t, amount_cents: rest, kind: 'deposit_remainder', description: `Unrecorded remainder of the ${t.posting_date} deposit: ${money(t.amount_cents)} deposited, ${bs.length} recorded checks ${money(sum)}` });
  }

  // 4. ProPay transfers: one "PROPAY TRANSFER" credit is the NewFirst iRemit settlement of several
  //    owner eCheck / card receipts. On the operating cash account only, the bank line equals the
  //    exact sum of a set of uncleared owner online receipts (no check, no other channel) dated the
  //    bank date, or else within PROPAY_GROUP_DAYS before it. Exactly ONE set may sum to it: two
  //    different sets (or a single receipt of the full amount, left to the one-to-one pass) = no match.
  if (operating) {
    for (const t of inflows.filter((x) => !x.used && PROPAY_RE.test(x.description || ''))) {
      const eligible = book.filter((b) => free(b, new Set()) && b.amt > 0 && b.amt <= t.amount_cents && b.date <= t.posting_date && isOwnerOnlineReceipt(b.text));
      let sets = exactSubsets(eligible.filter((b) => b.date === t.posting_date), t.amount_cents);
      if (sets && !sets.length) sets = exactSubsets(eligible.filter((b) => days(b.date, t.posting_date) <= PROPAY_GROUP_DAYS), t.amount_cents);
      if (sets === null || sets.length !== 1 || sets[0].length < 2) continue;
      const hit = sets[0];
      clear(t, hit, 'propay_group', `one of ${hit.length} owner receipt(s) settled together by ProPay as ${money(t.amount_cents)} on ${t.posting_date}`);
    }
  }
  return { netted, groups };
}
const PROPAY_RE = /PROPAY/i;
const UNIDENTIFIED_RE = /unidentified/i;
const PROPAY_GROUP_DAYS = 4;
const PROPAY_POOL_MAX = 30;
// An owner online receipt (eCheck / card) that is not a check and names no channel other than ProPay.
const isOwnerOnlineReceipt = (text) => ONLINE_RE.test(text) && !CHECK_RECEIPT_RE.test(text) && [null, 'propay'].includes(channelOf(text));
// PURE: the sets of pool lines (each line used once) whose amounts sum exactly to target, at most two
// (enough to know the answer is not unique). null when the pool is too large to decide (= no match).
// Deterministic: the pool is ordered by amount, date and id before the search.
function exactSubsets(pool, target) {
  if (pool.length > PROPAY_POOL_MAX) return null;
  const xs = [...pool].sort((a, b) => b.amt - a.amt || a.date.localeCompare(b.date) || String(a.ref.id || '').localeCompare(String(b.ref.id || '')));
  const suffix = []; let s = 0; for (let i = xs.length - 1; i >= 0; i--) { s += xs[i].amt; suffix[i] = s; }
  const out = []; const cur = []; let steps = 0;
  const walk = (i, rest) => {
    if (out.length >= 2 || ++steps > 200000) return;
    if (rest === 0) { out.push([...cur]); return; }
    if (i >= xs.length || suffix[i] < rest) return;
    if (xs[i].amt <= rest) { cur.push(xs[i]); walk(i + 1, rest - xs[i].amt); cur.pop(); }
    walk(i + 1, rest);
  };
  walk(0, target);
  return steps > 200000 ? null : out;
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

// ---------------------------------------------------------------------------
// The completion standard (Ed 2026-11-28). A reconciliation is 'reconciled' only when it is a
// genuine completed bank reconciliation: every bank transaction is in the GL, every GL cash line is
// matched to the bank or is a legitimate outstanding item, and the difference is $0.00. A $0.00
// difference reached any other way "balances, not reconciled" and says why:
//   1. the statements chain and tie (blocking exceptions);
//   2. the opening position states its source document and ties; no unresolved opening exception;
//   3. no unrecorded bank activity (no bank_only item);
//   4. no unexplained or erroneous GL cash line (no gl_only item: an unpaired reversing,
//      correcting or restoring entry, the entry it names, a cross-entity entry, an artificial
//      reconciling item, or an outstanding item an investigation found to be wrong);
//   5. no manual adjustment except a documented bank error (confirmed_bank_error coding);
//   6. every outstanding item is a real GL line (or a supported opening item) carried with its
//      identity and original date, never a reversing/correcting/restoring entry;
//   7. every stale item has Kat's recorded investigation (bank_rec_item_investigations, note and
//      evidence) within investigation_valid_days of the month end;
//   8. the difference is $0.00 and the unresolved difference (adjusted bank less posted GL) is $0.00.
// ---------------------------------------------------------------------------
// Entry references in text, including a slash list ("JE-2026-00228/00229" names both).
const JE_REF_RE = /\bJE-(\d{4})-(\d{3,6})((?:\/\d{3,6})*)\b/g;
const refsIn = (text) => { const out = []; for (const m of String(text || '').matchAll(JE_REF_RE)) { out.push(`JE-${m[1]}-${m[2]}`); for (const x of (m[3] || '').split('/').filter(Boolean)) out.push(`JE-${m[1]}-${x}`); } return [...new Set(out)]; };
const REVERSING_RE = /\b(revers(?:e|es|ed|al|ing)|restor(?:e|es|ed|ing)|duplicate)\b/i;
const CORRECTING_RE = /\b(correct(?:s|ed|ion|ing)?|void(?:s|ed|ing)?|reclass(?:ify|ified|ification)?)\b/i;
const CROSS_ENTITY_RE = /\b(?:paid|charged|belongs?|recorded|posted)\b[^.;]{0,80}?\b(?:by|to|in|for)\b[^.;]{0,80}?\bnot\b(?!\s+yet)|\bwrong (?:association|community|entity|bank account)\b/i;
const ARTIFICIAL_RE = /\bUNRESOLVED\b|\bnot a check\b|\bplug\b|\bopening difference\b|\bunexplained difference\b/i;
const DOC_ERROR_METHODS = new Set(['confirmed_bank_error', 'bank_error_correction']);
const isOpeningRef = (r) => /^opening /.test(String(r || ''));
const textOf = (g) => `${g.memo || ''} ${g.description || ''}`.trim();
// 'reversing' / 'restoring' / 'correcting' when the entry undoes or corrects another; null otherwise.
// A correction is read from its words only when it also names the entry (JE-YYYY-NNNNN), so an
// ordinary line that happens to say "correct" is not swept in.
function correctingKind(text, { reverses_je_id = null, source_module = null } = {}) {
  if (reverses_je_id || source_module === 'reversal') return 'reversing';
  const t = String(text || '');
  if (REVERSING_RE.test(t)) return /restor/i.test(t) ? 'restoring' : 'reversing';
  if (CORRECTING_RE.test(t) && refsIn(t).length) return 'correcting';
  return null;
}
const isCrossEntity = (text) => CROSS_ENTITY_RE.test(String(text || ''));
const isArtificial = (text) => ARTIFICIAL_RE.test(String(text || ''));
const isArtificialCheck = (c) => /[A-Za-z]/.test(String(c.check_number || '')) || isArtificial(c.payee) || isArtificial(c.description);
// One identity per reconciling item, stable from month to month (investigations are keyed to it).
// An opening item's identity (the same row shape it is listed under when it stays open).
// The reconciling items of an opening position (bank_accounts.opening_position), each as the engine
// carries it, and their identities.
function openingPositionItems(op) {
  const asOf = day(op && op.as_of_date);
  const opChecks = ((op && op.outstanding_checks) || []).map((c) => { const art = isArtificialCheck(c); return { kind: 'outstanding_check', amount_cents: -Math.abs(Number(c.amount_cents)), date: day(c.issue_date || asOf), raw_check: c.check_number, chk: art ? '' : normChk(c.check_number), artificial: art, description: `Check ${c.check_number || ''} ${c.payee || ''}`.trim() }; });
  const opDits = ((op && op.deposits_in_transit) || []).map((d) => ({ kind: 'deposit_in_transit', amount_cents: Math.abs(Number(d.amount_cents)), date: day(d.date || asOf), chk: '', artificial: isArtificial(d.description), description: d.description || 'Deposit in transit' }));
  return { opChecks, opDits };
}
const openingItemKeys = (op) => { const { opChecks, opDits } = openingPositionItems(op); return [...opChecks, ...opDits].map(openingKey); };
const openingKey = (o) => itemKey({ gl_ref: 'opening ', check_number: o.chk || (o.raw_check ? normChk(o.raw_check) : null) || null, amount_cents: o.amount_cents, date_ref: o.date });
function itemKey(i) {
  if (i.category === 'bank_only' && i.bank_transaction_id) return `bank:${i.bank_transaction_id}:${Number(i.amount_cents)}`;
  if (isOpeningRef(i.gl_ref)) return `opening:${normChk(i.check_number)}:${Number(i.amount_cents)}:${day(i.date_ref)}`;
  return `gl:${i.gl_ref || ''}:${Number(i.amount_cents)}`;
}

const STATUS_LABEL = { reconciled: 'Reconciled', in_progress: 'Balances, not reconciled', unbalanced: 'Does not balance', blocked: 'Blocked' };
// Exceptions already counted through their item (bank_only / gl_only / adjustment / stale), so the
// reasons list them once, by kind.
const ITEM_CODES = new Set(['stripe_payout', 'stripe_payout_untied', 'stripe_payout_not_receipt', 'homeowner_receipts', 'receipts_not_proposed', 'unrecorded_transfer', 'unidentified_not_proposed', 'unidentified_receipt', 'coded_receipt', 'coded_purchase', 'unrecorded_fee',
  'returned_payment', 'returned_payment_unidentified', 'unrecorded_interest', 'needs_receipt', 'uncoded_bank_fee', 'uncoded_interest', 'transfer', 'unrecorded_receipt', 'unexplained', 'bank_error_correction_unmatched',
  'payout_net_item', 'gl_entry_to_correct', 'check_amount_variance', 'stale_check', 'stale_deposit', 'difference']);
const CARRY_CODES = new Set(['prior_month_not_stored', 'prior_gl_changed', 'prior_month_changed', 'prior_month_differs', 'outstanding_item_not_in_gl', 'outstanding_item_unsupported']);

// PURE. The completion standard over a computed (or stored) month: { reconciled, reasons[] }.
function completionStandard({ exceptions = [], items = [], difference_cents = null, unresolved_difference_cents = null }) {
  const reasons = [];
  const open = exceptions.filter((e) => e.severity !== 'info');
  const n = (k, one, many) => `${k} ${k === 1 ? one : many}`;
  const total = (l) => money(l.reduce((t, i) => t + Number(i.amount_cents || 0), 0));
  for (const e of open.filter((x) => x.severity === 'blocking')) reasons.push(`blocked: ${e.text}`);
  for (const e of open.filter((x) => x.code === 'opening_unsupported')) reasons.push(`opening position not supported: ${e.text}`);
  for (const e of open.filter((x) => CARRY_CODES.has(x.code))) reasons.push(`carry-forward: ${e.text}`);
  const bo = items.filter((i) => i.category === 'bank_only');
  if (bo.length) reasons.push(`${n(bo.length, 'bank transaction', 'bank transactions')} not recorded in the GL (${total(bo)}): investigate and post`);
  const gc = items.filter((i) => i.category === 'gl_only');
  if (gc.length) reasons.push(`${n(gc.length, 'GL cash entry', 'GL cash entries')} to correct or link (${total(gc)}): not matched to the bank and not a legitimate outstanding item`);
  const und = items.filter((i) => i.category === 'manual_adjustment' && !DOC_ERROR_METHODS.has(i.match_method));
  if (und.length) reasons.push(`${n(und.length, 'manual adjustment', 'manual adjustments')} that ${und.length === 1 ? 'is' : 'are'} not a documented bank error (${total(und)})`);
  const stale = open.filter((e) => e.code === 'stale_check' || e.code === 'stale_deposit');
  if (stale.length) reasons.push(`${n(stale.length, 'stale outstanding item', 'stale outstanding items')} with no recorded investigation`);
  const other = open.filter((e) => e.severity !== 'blocking' && e.code !== 'opening_unsupported' && !CARRY_CODES.has(e.code) && !ITEM_CODES.has(e.code));
  for (const e of other) reasons.push(`open exception: ${e.text}`);
  if (difference_cents == null) reasons.push('no difference computed');
  else if (Number(difference_cents) !== 0) reasons.push(`does not balance: off by ${money(difference_cents)}`);
  if (unresolved_difference_cents != null && Number(unresolved_difference_cents) !== 0) reasons.push(`unresolved difference ${money(unresolved_difference_cents)} (adjusted bank balance less ending posted GL balance)`);
  return { reconciled: reasons.length === 0, reasons };
}

// PURE. Ed's report for one account and month (2026-11-28), from computed or stored items.
function standardReport({ items = [], totals = {}, status = null, reasons = [], beginning_cents = null, basis = null, cleared = [] }) {
  const by = (pred) => items.filter(pred).sort((a, b) => String(a.date_ref || '').localeCompare(String(b.date_ref || '')));
  const adj = (i) => i.category === 'manual_adjustment';
  return {
    status, status_label: STATUS_LABEL[status] || status, reasons, basis,
    beginning_reconciled_balance_cents: beginning_cents,
    ending_bank_statement_balance_cents: totals.bank_ending_cents == null ? null : Number(totals.bank_ending_cents),
    deposits_in_transit: by((i) => i.category === 'deposit_in_transit'),
    outstanding_checks: by((i) => i.category === 'outstanding_check'),
    documented_bank_errors: by((i) => adj(i) && DOC_ERROR_METHODS.has(i.match_method)),
    adjusted_bank_balance_cents: totals.adjusted_bank_cents == null ? null : Number(totals.adjusted_bank_cents),
    ending_gl_balance_cents: totals.gl_ending_cents == null ? null : Number(totals.gl_ending_cents),
    unresolved_difference_cents: totals.unresolved_difference_cents == null ? null : Number(totals.unresolved_difference_cents),
    unrecorded_bank_activity: by((i) => i.category === 'bank_only'),
    gl_entries_to_correct: by((i) => i.category === 'gl_only' || (adj(i) && !DOC_ERROR_METHODS.has(i.match_method))),
    cleared_this_month: cleared,
  };
}

// PURE. What stored items alone show against the standard (for months stored before it existed, and
// for every read of a stored reconciliation: rec_standing). Each entry is a reason.
function storedItemFailures(items = []) {
  const out = [];
  const n = (k, one, many) => `${k} ${k === 1 ? one : many}`;
  const bo = items.filter((i) => i.category === 'bank_only').length;
  if (bo) out.push(`${n(bo, 'bank item', 'bank items')} not in the GL`);
  const gc = items.filter((i) => i.category === 'gl_only').length;
  if (gc) out.push(`${n(gc, 'GL cash entry', 'GL cash entries')} to correct or link`);
  const und = items.filter((i) => i.category === 'manual_adjustment' && !DOC_ERROR_METHODS.has(i.match_method)).length;
  if (und) out.push(`${n(und, 'manual adjustment', 'manual adjustments')} not a documented bank error`);
  const fake = items.filter((i) => ['outstanding_check', 'deposit_in_transit'].includes(i.category) && (correctingKind(i.description) || isCrossEntity(i.description) || isArtificial(i.description))).length;
  if (fake) out.push(`${n(fake, 'outstanding item is', 'outstanding items are')} a reversing, correcting, erroneous or artificial entry`);
  const stale = items.filter((i) => ['outstanding_check', 'deposit_in_transit'].includes(i.category) && /^STALE:/.test(String(i.operator_notes || '')) && !/\bInvestigated \d{4}-\d{2}-\d{2}\b/.test(String(i.operator_notes || ''))).length;
  if (stale) out.push(`${n(stale, 'stale item', 'stale items')} not investigated`);
  return out;
}

// PURE. Entries on this cash account that read as a reversal or correction of another entry but
// carry no explicit link (no reverses_je_id, no journal_entry_corrections row): the candidates Kat
// records through the correction-link path (journal entry run item link_correction). Never paired
// here, and never from the amount alone.
//   names: the entry references in the text; corrected_reference: the first one (the entry it
//   reverses or corrects); offsets_here: that entry is on this account and nets opposite and equal.
function unlinkedCorrections(glLines = [], corrections = []) {
  const linked = new Set((corrections || []).map((c) => c && c.correcting_je_id).filter(Boolean));
  const je = new Map();
  for (const l of glLines) {
    const x = je.get(l.je_id) || { je_id: l.je_id, reference: l.reference, posting_date: day(l.posting_date), net: 0, text: textOf(l), reverses_je_id: l.reverses_je_id || null, source_module: l.source_module || null };
    x.net += Number(l.amount_cents); je.set(l.je_id, x);
  }
  const byRef = new Map([...je.values()].map((x) => [x.reference, x]));
  const out = [];
  for (const x of je.values()) {
    if (x.reverses_je_id || linked.has(x.je_id) || x.source_module === 'opening_entry') continue;
    const kind = correctingKind(x.text) || (isCrossEntity(x.text) ? 'cross_entity' : null);
    if (!kind) continue;
    const names = refsIn(x.text).filter((r) => r !== x.reference);
    if (!names.length && kind !== 'cross_entity') continue;   // reported when it names the entry it corrects (or says it is another entity's)
    const here = names.find((r) => byRef.has(r)) || null;
    const target = here ? byRef.get(here) : null;
    out.push({ correcting_je_id: x.je_id, correcting_reference: x.reference, posting_date: x.posting_date, amount_cents: x.net, kind, description: x.text.slice(0, 300), names,
      corrected_reference: here || names[0] || null, corrected_je_id: target ? target.je_id : null, corrected_on_this_account: !!target, offsets_here: !!target && target.net === -x.net && x.net !== 0 });
  }
  return out.sort((a, b) => a.posting_date.localeCompare(b.posting_date) || a.correcting_reference.localeCompare(b.correcting_reference));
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
  // The month starts from the prior month's STORED reconciliation (Ed 2026-11-28): its beginning
  // reconciled balance and its itemized outstanding items, each with its identity and original date.
  // The first month after the cutover starts from the opening position. input.prior: the stored
  // reconciliation for the prior month-end (null = looked for, none stored; undefined = not supplied,
  // recomputed from the opening position as before).
  const firstMonth = priorEnd <= asOf;
  const storedPrior = !firstMonth && input.prior && day(input.prior.period_end) === priorEnd ? input.prior : null;
  // A stored month that never computed a reconciliation (no adjusted bank balance or difference,
  // e.g. saved while its statement was missing) is no basis to carry from.
  const usable = storedPrior && storedPrior.reconciled_balance_cents != null && storedPrior.difference_cents != null && storedPrior.bank_ending_balance_cents != null;
  const prior = usable ? storedPrior : null;
  const carry = !!prior;
  const basis = firstMonth ? 'opening_position' : carry ? 'prior_reconciliation' : 'recomputed';
  if (storedPrior && !usable) exc({ code: 'prior_month_not_stored', text: `The stored ${priorEnd} reconciliation of ${label} has no computed adjusted bank balance or difference, so this month cannot start from it. It was recomputed from the ${asOf} opening position and cannot be reconciled until the ${priorEnd.slice(0, 7)} reconciliation is completed and stored.` });
  else if (!firstMonth && !carry && input.prior !== undefined) exc({ code: 'prior_month_not_stored', text: `No reconciliation is stored for ${label} at ${priorEnd}, so this month cannot start from it. It was recomputed from the ${asOf} opening position and cannot be reconciled until the ${priorEnd.slice(0, 7)} reconciliation is stored.` });

  // 0. the opening position is supported: a stated source document, a bank balance, nothing unresolved
  if (!String(op.source || '').trim()) exc({ code: 'opening_unsupported', text: `The ${asOf} opening position of ${label} names no source document (bank_accounts.opening_position.source).` });
  if (op.bank_balance_cents == null) exc({ code: 'opening_unsupported', text: `The ${asOf} opening position of ${label} has no bank statement balance, so it cannot be tied to the bank.` });
  // An opening exception a recorded opening-item link names as resolved (bank_rec_opening_item_links,
  // migration 606) is held until that link pairs below; if it does not pair, it is raised as before.
  const claimedExc = new Set((input.openingLinks || []).map((k) => k && k.resolves_opening_exception).filter(Boolean));
  const heldExc = [];
  for (const x of (op.opening_exceptions || []).filter((y) => y && !['resolved', 'closed'].includes(String(y.status || 'unresolved')))) if (claimedExc.has(x.code)) heldExc.push(x); else exc({ code: 'opening_unsupported', amount_cents: x.amount_cents == null ? null : Number(x.amount_cents), text: `${x.text || x.code || 'an opening exception is unresolved'}.` });

  // 1. statements -----------------------------------------------------------
  const stmtFloor = carry ? day(prior.statement_period_end || priorEnd) : asOf;
  const stmts = (input.statements || []).filter((s) => day(s.statement_period_end) > stmtFloor && day(s.statement_period_end) <= period_end)
    .sort((a, b) => day(a.statement_period_end).localeCompare(day(b.statement_period_end)));
  const stmt = stmts.filter((s) => day(s.statement_period_end) >= period_start).pop() || null;
  if (!stmt) {
    exc({ code: 'statement_missing', severity: 'blocking', text: `No ${label} bank statement ending in ${period_start.slice(0, 7)} has been imported.` });
    return finish({ input, S, exceptions, proposals, status: 'blocked' });
  }
  let prevEnding = carry ? (prior.bank_ending_balance_cents != null ? Number(prior.bank_ending_balance_cents) : null) : (op.bank_balance_cents != null ? Number(op.bank_balance_cents) : null);
  for (const s of stmts) {
    const lines = (input.bankTxns || []).filter((t) => t.bank_statement_import_id === s.id);
    const sum = lines.reduce((t, x) => t + Number(x.amount_cents), 0);
    if (prevEnding != null && Number(s.beginning_balance_cents) !== prevEnding) exc({ code: 'statement_gap', severity: 'blocking', statement_id: s.id, text: `The ${day(s.statement_period_end)} statement begins at ${money(s.beginning_balance_cents)} but the prior balance was ${money(prevEnding)}${carry && s === stmts[0] ? ` (the stored ${priorEnd} reconciliation)` : ''}: a statement or transactions are missing.` });
    if (Number(s.beginning_balance_cents) + sum !== Number(s.ending_balance_cents)) exc({ code: 'statement_incomplete', severity: 'blocking', statement_id: s.id, text: `The ${day(s.statement_period_end)} statement does not tie: beginning ${money(s.beginning_balance_cents)} + ${lines.length} transactions ${money(sum)} is not the ending ${money(s.ending_balance_cents)}. The import is incomplete.` });
    prevEnding = Number(s.ending_balance_cents);
  }
  const stmtIds = new Set(stmts.map((s) => s.id));
  const bank = (input.bankTxns || []).filter((t) => stmtIds.has(t.bank_statement_import_id) && day(t.posting_date) <= period_end)
    .map((t) => ({ ...t, posting_date: day(t.posting_date), amount_cents: Number(t.amount_cents), used: null }));
  // Unrecorded bank activity carried from the prior month stays on the books' to-do list, keyed to
  // its own bank line, until an entry records it.
  if (carry) {
    const bankById = new Map((input.bankTxns || []).map((t) => [t.id, t]));
    for (const i of (prior.items || []).filter((x) => x.category === 'bank_only' && x.bank_transaction_id)) {
      const src = bankById.get(i.bank_transaction_id); const netted = ['payout_group_net', 'deposit_group_remainder'].includes(i.match_method);
      if (src && stmtIds.has(src.bank_statement_import_id)) continue;
      bank.push({ ...(src && !netted ? src : {}), id: i.bank_transaction_id, bank_statement_import_id: src ? src.bank_statement_import_id : null, posting_date: day(i.date_ref), amount_cents: Number(i.amount_cents),
        description: netted || !src ? i.description : src.description, check_number: (src && src.check_number) || i.check_number || null, transaction_type: src ? src.transaction_type : null, used: null, carried: true, netted, netted_method: netted ? i.match_method : null, carried_notes: i.operator_notes || null });
    }
  }
  bank.sort((a, b) => a.posting_date.localeCompare(b.posting_date) || String(a.id).localeCompare(String(b.id)));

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

  // candidates: operational GL lines after the cutover, minus internal pairs. Carried forward, the
  // candidates are the prior month's outstanding GL items (resolved to their GL lines by reference
  // and amount), this month's lines, and any line dated in a stored month that was posted after it
  // was saved (a change to a closed month, named below).
  const opsAll = gl.filter((l) => l.posting_date > asOf && !openingRefs.has(l.reference) && l.source_module !== 'opening_entry' && l.amount_cents !== 0);
  let ops = opsAll; let settled = []; let priorGl = null;
  if (carry) {
    const pool = new Map();
    for (const l of opsAll.filter((x) => x.posting_date <= priorEnd)) { const k = `${l.reference}|${l.amount_cents}`; if (!pool.has(k)) pool.set(k, []); pool.get(k).push(l); }
    const carriedGl = [];
    for (const i of (prior.items || []).filter((x) => ['outstanding_check', 'deposit_in_transit', 'gl_only'].includes(x.category) && !isOpeningRef(x.gl_ref))) {
      const arr = pool.get(`${i.gl_ref}|${Number(i.amount_cents)}`);
      if (arr && arr.length) carriedGl.push({ ...arr.shift(), carried: true, prior_category: i.category });
      else exc({ code: 'outstanding_item_not_in_gl', amount_cents: Number(i.amount_cents), date: day(i.date_ref), gl_ref: i.gl_ref, text: `${i.gl_ref} ${money(i.amount_cents)} (${day(i.date_ref)}, ${String(i.description || '').slice(0, 80)}) was carried at ${priorEnd} but is no longer a counted GL cash line: an outstanding item must be a real GL line. The ${priorEnd} reconciliation no longer holds.` });
    }
    const rest = [...pool.values()].flat();
    const savedAt = Date.parse(prior.prepared_at || prior.updated_at || '');
    const after = (l) => { const t = Date.parse(l.posted_at || l.created_at || ''); return Number.isFinite(t) && Number.isFinite(savedAt) && t > savedAt; };
    const drift = rest.filter(after).map((l) => ({ ...l, drift: true }));
    const driftIds = new Set(drift.map((l) => l.id));
    // A stored one-to-one match (amount and date only) that the receipt's own text contradicts: the
    // receipt names a payout dated more than PAYOUT_NAMED_DAYS from the bank line it was given. The
    // receipt and that bank line return to this month's matching (so the payout contents can place
    // each payment in its own payout), and the stored month is named as wrong, never silently changed.
    const reclaimedIds = new Set(); const reclaimedBank = [];
    const bankById = new Map((input.bankTxns || []).map((t) => [t.id, t]));
    for (const i of (prior.items || []).filter((x) => x.category === 'matched' && x.match_method === 'amount_date_proximity' && x.gl_ref && x.bank_transaction_id)) {
      const l = rest.find((x) => !reclaimedIds.has(x.id) && x.reference === i.gl_ref && x.amount_cents === Number(i.amount_cents));
      const b = bankById.get(i.bank_transaction_id); const named = l && namedPayoutDate(l);
      if (!l || !b || !named || days(day(b.posting_date), named) <= PAYOUT_NAMED_DAYS) continue;
      reclaimedIds.add(l.id); reclaimedBank.push(b);
      exc({ code: 'prior_month_differs', amount_cents: l.amount_cents, date: l.posting_date, gl_ref: l.reference, bank_transaction_id: b.id,
        text: `The stored ${priorEnd} reconciliation matched ${l.reference} ${money(l.amount_cents)} (${l.posting_date}) to the ${day(b.posting_date)} bank line "${String(b.description || '').slice(0, 60)}" by amount and date, but the entry names the payout of ${named}. Recomputed, that month would differ: the payout contents place each payment in its own payout. Store ${priorEnd.slice(0, 7)} again.` });
    }
    settled = rest.filter((l) => !driftIds.has(l.id) && !reclaimedIds.has(l.id));
    ops = [...carriedGl, ...drift, ...rest.filter((l) => reclaimedIds.has(l.id)).map((l) => ({ ...l, reclaimed: true })), ...opsAll.filter((l) => l.posting_date > priorEnd)];
    for (const b of reclaimedBank) if (!bank.some((t) => t.id === b.id)) bank.push({ ...b, posting_date: day(b.posting_date), amount_cents: Number(b.amount_cents), used: null, carried: true, reclaimed: true });
    bank.sort((a, b) => a.posting_date.localeCompare(b.posting_date) || String(a.id).localeCompare(String(b.id)));
    const glAtPrior = gl.filter((l) => l.posting_date <= priorEnd).reduce((t, l) => t + l.amount_cents, 0);
    if (prior.gl_ending_balance_cents != null && glAtPrior !== Number(prior.gl_ending_balance_cents)) priorGl = { now: glAtPrior, saved: Number(prior.gl_ending_balance_cents) };
  }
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
  // are opposite and equal. Never on amount alone. Pairing happens BEFORE matching, so neither side
  // can take a bank line that belongs to another entry.
  const corrected = pairCorrections(ops, input.corrections, internal);
  for (const m of corrected.mismatched) exc({ code: 'correction_not_offsetting', severity: 'info', text: `${m.correcting_ref} is linked as the correction of ${m.corrected_ref}, but on ${label} they do not offset (${money(m.corrected_cents)} vs ${money(m.correcting_cents)}); both stay in the reconciliation.` });
  // A carried item explicitly linked to an entry the prior months already treated as cleared: the
  // stored chain is wrong. Named, never silently re-paired across a stored month.
  if (carry) {
    const settledByJe = new Map(settled.map((l) => [l.je_id, l]));
    for (const l of ops.filter((x) => (x.carried || x.drift) && !internal.has(x.je_id))) {
      const links = (input.corrections || []).filter(Boolean).map((c) => (c.correcting_je_id === l.je_id ? c.corrected_je_id : c.corrected_je_id === l.je_id ? c.correcting_je_id : null)).filter(Boolean);
      const p = (l.reverses_je_id && settledByJe.get(l.reverses_je_id)) || settled.find((s) => s.reverses_je_id === l.je_id) || links.map((id) => settledByJe.get(id)).find(Boolean);
      if (!p || p.amount_cents !== -l.amount_cents) continue;
      l.partner_settled = p.reference;
      exc({ code: 'prior_month_differs', amount_cents: l.amount_cents, date: l.posting_date, gl_ref: l.reference, text: `${l.reference} ${money(l.amount_cents)} (${l.posting_date}) is linked to ${p.reference} (${p.posting_date}), which the stored reconciliations already treat as cleared by the bank. Recomputed, the prior month would differ: correct and store it again.` });
    }
  }
  // An entry whose lines on this cash account net to zero (e.g. a fund split of the same
  // cash between two funds) moves no money through the bank: internal, never an item.
  const jeNet = new Map();
  for (const l of ops) jeNet.set(l.je_id, (jeNet.get(l.je_id) || 0) + l.amount_cents);
  const splits = new Set(ops.filter((l) => ops.filter((x) => x.je_id === l.je_id).length > 1 && jeNet.get(l.je_id) === 0).map((l) => l.je_id));
  let cands = ops.filter((l) => !internal.has(l.je_id) && !splits.has(l.je_id)).sort((a, b) => a.posting_date.localeCompare(b.posting_date) || String(a.id).localeCompare(String(b.id)))
    .map((l) => ({ ...l, chk: checkNumberOf(l), channel: channelOf(l.memo, l.description), named_payout: namedPayoutDate(l), cleared: null, bank_id: null }));

  // 3. matching ----------------------------------------------------------------
  const take = (t, by) => { t.used = by; return t; };
  const nearest = (pool, date) => pool.sort((a, b) => days(a.posting_date, date) - days(b.posting_date, date) || a.posting_date.localeCompare(b.posting_date))[0];
  const { opChecks, opDits } = openingPositionItems(op);
  let openingItems = [...opChecks, ...opDits];
  if (carry) {
    // carried opening items: each must still be an item of the opening position (same amount and date)
    const avail = [...opChecks, ...opDits]; openingItems = [];
    for (const i of (prior.items || []).filter((x) => ['outstanding_check', 'deposit_in_transit', 'gl_only'].includes(x.category) && isOpeningRef(x.gl_ref))) {
      const amt = Number(i.amount_cents);
      const k = avail.findIndex((o) => o.amount_cents === amt && o.date === day(i.date_ref) && (o.kind !== 'outstanding_check' || !i.check_number || normChk(o.raw_check) === normChk(i.check_number)));
      if (k < 0) { exc({ code: 'outstanding_item_unsupported', amount_cents: amt, date: day(i.date_ref), gl_ref: i.gl_ref, text: `${String(i.description || 'An item').slice(0, 80)} ${money(amt)} (${day(i.date_ref)}) was carried at ${priorEnd} as a ${asOf} opening item, but the opening position has no such item.` }); continue; }
      const o = avail.splice(k, 1)[0];
      openingItems.push({ ...o, artificial: o.artificial || isArtificial(i.description), carried: true });
    }
  }
  openingItems = openingItems.sort((a, b) => a.date.localeCompare(b.date)).map((o) => ({ ...o, cleared: null, bank_id: null }));
  // 2b. A posted correcting book line explicitly linked to the opening item it closes
  // (bank_rec_opening_item_links, migration 606: actor, reason, evidence; checked in the database).
  // The line and the item pair as internal BEFORE matching, and only when on this cash account they
  // are opposite and equal. Nothing is paired on an amount alone: the link names both sides.
  const openingPairs = []; const pairedExc = new Set(); const openingLinkedIds = new Set(); const openingClosedRows = [];
  // A closed opening item is stored with the month (category matched, match_method opening_item_link,
  // keyed to the item) and carried, with its link, into every later month through the stored prior
  // reconciliation, so the opening exception its link resolved stays resolved.
  const closedRow = (key, o, ref, amount, date, k) => ({ category: 'matched', amount_cents: o.amount_cents, date_ref: o.date, description: `${o.description} closed by ${ref}`.slice(0, 300),
    check_number: o.check_number || null, gl_ref: `opening ${asOf}`, match_method: 'opening_item_link', match_confidence: 'high', item_key: key,
    operator_notes: `Opening item closed by ${ref} ${money(amount)} (${date}) under a recorded link${k && k.actor_name ? ` by ${k.actor_name}` : ''}${k && k.id ? ` (link ${String(k.id).slice(0, 8)})` : ''}.`.slice(0, 1000) });
  const priorClosed = carry ? (prior.items || []).filter((i) => i.category === 'matched' && i.match_method === 'opening_item_link' && isOpeningRef(i.gl_ref)) : [];
  const priorClosedKeys = new Map(priorClosed.map((i) => [i.item_key || itemKey(i), i]));
  for (const [key, i] of priorClosedKeys) {
    const k = (input.openingLinks || []).find((l) => l && l.opening_item_key === key) || null;
    // the stored row, carried as it was (its identity, amount, original date and the line that closed it)
    openingClosedRows.push({ category: 'matched', amount_cents: Number(i.amount_cents), date_ref: day(i.date_ref), description: i.description || null, check_number: i.check_number || null, gl_ref: i.gl_ref,
      match_method: 'opening_item_link', match_confidence: 'high', item_key: key,
      operator_notes: /carried from \d{4}-\d{2}-\d{2}/.test(String(i.operator_notes || '')) ? i.operator_notes : `${String(i.operator_notes || '').trim()} Closed in a stored month; carried from ${priorEnd}.`.trim().slice(0, 1000) });
    if (k && k.resolves_opening_exception) { const x = heldExc.find((y) => y.code === k.resolves_opening_exception && Math.abs(Number(y.amount_cents)) === Math.abs(Number(i.amount_cents))); if (x) pairedExc.add(x.code); }
  }
  for (const k of (input.openingLinks || []).filter(Boolean)) {
    if (priorClosedKeys.has(k.opening_item_key)) continue;
    const o = openingItems.find((x) => !x.linked_line && openingKey(x) === k.opening_item_key);
    const g = cands.find((x) => !x.linked_opening && x.id === k.journal_entry_line_id);
    if (!o || !g) {
      if (o) exc({ code: 'opening_link_unpaired', severity: 'info', amount_cents: o.amount_cents, date: o.date, text: `The ${asOf} opening item ${o.description} ${money(o.amount_cents)} is linked to a correcting line that is not an open book line of ${label} this month; the item stays.` });
      continue;
    }
    if (g.amount_cents === 0 || g.amount_cents !== -o.amount_cents) { exc({ code: 'opening_link_not_offsetting', severity: 'info', amount_cents: g.amount_cents, date: g.posting_date, gl_ref: g.reference, text: `${g.reference} is linked to the ${asOf} opening item ${o.description}, but on ${label} they do not offset (${money(g.amount_cents)} vs ${money(o.amount_cents)}); both stay in the reconciliation.` }); continue; }
    o.linked_line = g.reference; g.linked_opening = k.opening_item_key; openingLinkedIds.add(g.id);
    const x = k.resolves_opening_exception ? heldExc.find((y) => y.code === k.resolves_opening_exception && Math.abs(Number(y.amount_cents)) === Math.abs(o.amount_cents)) : null;
    if (x) pairedExc.add(x.code);
    openingPairs.push({ opening_item_key: k.opening_item_key, gl_ref: g.reference, journal_entry_line_id: g.id, amount_cents: g.amount_cents, link_id: k.id || null });
    openingClosedRows.push(closedRow(k.opening_item_key, { ...o, check_number: o.chk || (o.raw_check ? normChk(o.raw_check) : null) || null }, g.reference, g.amount_cents, g.posting_date, k));
    exc({ code: 'opening_item_corrected', severity: 'info', amount_cents: g.amount_cents, date: g.posting_date, gl_ref: g.reference,
      text: `${g.reference} ${money(g.amount_cents)} (${g.posting_date}) closes the ${asOf} opening item ${o.description} ${money(o.amount_cents)} (${o.date}): linked by ${k.actor_name || 'a person'}${k.reason ? `, ${String(k.reason).slice(0, 200)}` : ''}${x ? `; resolves the opening exception ${x.code}` : ''}. The pair is internal.` });
  }
  for (const x of heldExc.filter((y) => !pairedExc.has(y.code))) exc({ code: 'opening_unsupported', amount_cents: x.amount_cents == null ? null : Number(x.amount_cents), text: `${x.text || x.code || 'an opening exception is unresolved'}.` });
  if (openingPairs.length) { openingItems = openingItems.filter((o) => !o.linked_line); cands = cands.filter((g) => !g.linked_opening); }
  // 3a. consolidated deposits FIRST, so the one-to-one passes below can't take a single payment
  // that belongs to a batch (that broke the batch and left both sides open). An artificial opening
  // item is never a deposit or a check, so nothing ever clears it.
  // Stripe payout rows are matched by their own pass (step 9), never as Vantaca-style payout contents.
  const realOpening = openingItems.filter((o) => !o.artificial);
  // ProPay grouping runs only on the operating cash account (the community's operating_cash role when
  // loaded, else the platform default 1000), where owner receipts are deposited.
  const operating = String(account.gl_account_number || '') === String(input.operatingAccount || '1000');
  const grouped = groupConsolidatedDeposits({ bank, openingItems: realOpening, cands, asOf, S, payouts: (input.payouts || []).filter((p) => p.kind !== 'stripe'), deposits: input.deposits || [], operating });
  for (const o of realOpening) {
    let m = o.chk ? bank.find((t) => !t.used && t.amount_cents === o.amount_cents && normChk(t.check_number) === o.chk) : null;
    if (!m) m = nearest(bank.filter((t) => !t.used && t.amount_cents === o.amount_cents && (!o.chk || !normChk(t.check_number)) && t.posting_date > asOf && days(t.posting_date, asOf) <= S.match_window_days), asOf);
    if (m) { take(m, 'opening'); o.cleared = m.posting_date; o.bank_id = m.id; o.bank = m; }
  }
  for (const g of cands) {
    let m = g.chk ? bank.find((t) => !t.used && t.amount_cents === g.amount_cents && normChk(t.check_number) === g.chk) : null;
    if (!m) m = nearest(bank.filter((t) => !t.used && t.amount_cents === g.amount_cents && days(t.posting_date, g.posting_date) <= S.match_window_days && (!g.chk || !normChk(t.check_number) || normChk(t.check_number) === g.chk) && sameChannel(g, t) && payoutDateOk(g, t)), g.posting_date);
    if (m) { take(m, 'gl'); g.cleared = m.posting_date; g.bank_id = m.id; g.bank = m; g.method = g.chk && normChk(m.check_number) === g.chk ? 'check_number_exact' : 'amount_date_proximity'; }
  }
  // One bank line that is several GL lines: a payment and its processing fee drafted together
  // (e.g. an insurance premium ACH of $12,242.00 plus a $12.00 convenience fee clearing as one
  // $12,254.00 debit). Two or three uncleared, non-check GL lines of the same sign, dated within
  // 3 days of each other and within combined_match_days of the bank line, that sum exactly to
  // it. Only a UNIQUE combination clears; an ambiguous one stays for a person.
  for (const t of bank.filter((x) => !x.used && x.posting_date > asOf && !normChk(x.check_number))) {
    const pool = cands.filter((g) => !g.cleared && !g.chk && Math.sign(g.amount_cents) === Math.sign(t.amount_cents) && Math.abs(g.amount_cents) < Math.abs(t.amount_cents) && days(g.posting_date, t.posting_date) <= S.combined_match_days && sameChannel(g, t) && payoutDateOk(g, t)).slice(0, 60);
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

  const items = [...openingClosedRows];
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
  // Carried check-number variances: a documented bank error stays a bank-side item until the bank's
  // correction posts; an undetermined one stays open. An error and its correction both already on
  // the prior month offset and are done.
  if (carry) {
    const adjs = (prior.items || []).filter((x) => x.category === 'manual_adjustment');
    const done = new Set();
    for (const a of adjs) { if (done.has(a)) continue; const b = adjs.find((x) => x !== a && !done.has(x) && x.gl_ref === a.gl_ref && Number(x.amount_cents) === -Number(a.amount_cents)); if (b) { done.add(a); done.add(b); } }
    for (const a of adjs.filter((x) => !done.has(x))) {
      const amt = Number(a.amount_cents);
      const g = gl.find((l) => l.reference === a.gl_ref && (!a.check_number || checkNumberOf(l) === normChk(a.check_number)));
      const be = a.match_method === 'confirmed_bank_error' ? { ok: true, basis: String(a.operator_notes || '').replace(/^Confirmed bank error:\s*/, '') } : g ? bankErrorFor(input.codings, { id: a.bank_transaction_id }, g) : { ok: false };
      const row = { category: 'manual_adjustment', amount_cents: amt, date_ref: day(a.date_ref), description: a.description, check_number: a.check_number || null, bank_transaction_id: a.bank_transaction_id || null, gl_ref: a.gl_ref || null, match_confidence: 'manual', carried: true };
      if (be.ok) {
        items.push({ ...row, match_method: 'confirmed_bank_error', operator_notes: `Confirmed bank error: ${be.basis}` });
        exc({ code: 'confirmed_bank_error', severity: 'info', amount_cents: amt, date: row.date_ref, bank_transaction_id: row.bank_transaction_id, gl_ref: row.gl_ref, text: `Confirmed bank error carried from ${priorEnd}: ${a.description}. The bank is to correct ${money(Math.abs(amt))}; follow until the correction posts. Evidence: ${be.basis}` });
      } else {
        items.push({ ...row, match_method: 'check_number_variance', operator_notes: 'Variance carried from the prior month: determine from the check image whether the bank or the books are wrong (a bank error is documented; a book error is corrected).' });
        exc({ code: 'check_amount_variance', amount_cents: amt, date: row.date_ref, bank_transaction_id: row.bank_transaction_id, gl_ref: row.gl_ref, text: `${a.description}: a ${money(Math.abs(amt))} difference carried since ${row.date_ref} with no bank-error determination. Confirm against the check image: a bank error is documented with its evidence; a book error needs a correcting entry.` });
      }
    }
  }
  // A book correction of an undetermined variance: a GL line for the same check of exactly the
  // variance (the books were wrong). It resolves the variance; nothing else does.
  for (const a of items.filter((i) => i.category === 'manual_adjustment' && i.match_method === 'check_number_variance')) {
    const g = cands.find((x) => !x.cleared && x.chk && x.chk === normChk(a.check_number) && x.amount_cents === a.amount_cents);
    if (!g) continue;
    g.cleared = g.posting_date; g.bank_id = a.bank_transaction_id; g.method = 'variance_book_correction'; g.bank = { posting_date: g.posting_date, description: `Book correction of the check ${a.check_number} variance`, check_number: a.check_number };
    items.splice(items.indexOf(a), 1);
    for (let k = exceptions.length - 1; k >= 0; k--) if (exceptions[k].code === 'check_amount_variance' && exceptions[k].gl_ref === a.gl_ref && exceptions[k].bank_transaction_id === a.bank_transaction_id) exceptions.splice(k, 1);
    exc({ code: 'variance_book_corrected', severity: 'info', amount_cents: a.amount_cents, date: g.posting_date, gl_ref: g.reference, text: `${g.reference} corrects the check ${a.check_number} variance (${money(a.amount_cents)}): the books were wrong and are corrected.` });
  }

  // matched (cleared this month) -----------------------------------------------
  const inMonth = (d) => d && d >= period_start && d <= period_end;
  const clearedHere = (x) => inMonth(x.cleared) || (x.bank && x.bank.carried);
  for (const o of openingItems.filter((x) => inMonth(x.cleared))) items.push({ category: 'matched', amount_cents: o.amount_cents, date_ref: o.cleared, description: o.bank.description, check_number: o.bank.check_number || null, bank_transaction_id: o.bank_id, match_method: o.method || 'opening_position', match_confidence: 'high', operator_notes: `Cleared a ${asOf} opening reconciling item: ${o.description}.${o.group_note ? ' ' + o.group_note : ''}` });
  for (const g of cands.filter((x) => clearedHere(x) && x.method !== 'check_number_variance')) items.push({ category: 'matched', amount_cents: g.amount_cents, date_ref: g.cleared, description: g.bank.description, check_number: g.bank.check_number || g.chk || null, bank_transaction_id: g.bank_id, gl_ref: g.reference, match_method: g.method, match_confidence: ['check_number_exact', 'payout_group', 'deposit_register_group', 'propay_group'].includes(g.method) ? 'high' : 'medium', operator_notes: g.method === 'combined_exact' ? `GL ${g.posting_date} ${g.reference}; cleared together with ${g.combined_with.join(', ')} as one bank line of ${money(g.bank.amount_cents)}` : g.group_note ? `GL ${g.posting_date} ${g.reference}; ${g.group_note}` : g.bank.carried ? `GL ${g.posting_date} ${g.reference}; records the ${g.bank.posting_date} bank line carried as not in the GL` : `GL ${g.posting_date} ${g.reference}` });
  // a processor fee or refund netted inside a grouped payout is a bank item the GL doesn't have yet
  // (carried every month until recorded, like any other bank line not in the GL)
  for (const n of grouped.netted) {
    if (n.kind === 'deposit_remainder') {
      items.push({ category: 'bank_only', amount_cents: n.amount_cents, date_ref: n.bank.posting_date, description: n.description.slice(0, 300), bank_transaction_id: n.bank.id, match_method: 'deposit_group_remainder', match_confidence: 'high', operator_notes: 'Part of a deposit whose recorded checks are less than the deposit; not in the GL. Record it to unidentified receipts until the deposit images identify the payer; never assign it to an owner without evidence.' });
      exc({ code: 'deposit_remainder_item', amount_cents: n.amount_cents, date: n.bank.posting_date, bank_transaction_id: n.bank.id, text: `${money(n.amount_cents)}: ${n.description}. Not in the GL: record it to unidentified receipts until the payer is identified.` });
      continue;
    }
    items.push({ category: 'bank_only', amount_cents: n.amount_cents, date_ref: n.bank.posting_date, description: `${n.description} (netted in ${n.bank.description})`.slice(0, 300), bank_transaction_id: n.bank.id, match_method: 'payout_group_net', match_confidence: 'high', operator_notes: 'Netted inside the processor payout; not in the GL. Record it from the payout contents.' });
    exc({ code: 'payout_net_item', amount_cents: n.amount_cents, date: n.bank.posting_date, bank_transaction_id: n.bank.id, text: `${money(n.amount_cents)} ${n.description} was netted inside the ${n.bank.posting_date} payout of ${money(n.bank.amount_cents)} and is not in the GL. Record it from the payout contents.` });
  }
  // drift lines: a line dated in a stored month posted after it was saved. Recording that month's
  // unrecorded bank item is the expected change (documented); anything else changed the closed month.
  for (const g of cands.filter((x) => x.drift)) {
    if (g.cleared && g.bank && g.bank.carried) exc({ code: 'prior_month_recorded', severity: 'info', amount_cents: g.amount_cents, date: g.posting_date, gl_ref: g.reference, text: `${g.reference} ${money(g.amount_cents)} dated ${g.posting_date} was posted after the ${priorEnd} reconciliation was saved; it records that month's unrecorded bank line of ${g.bank.posting_date}.` });
    else exc({ code: 'prior_month_changed', amount_cents: g.amount_cents, date: g.posting_date, gl_ref: g.reference, text: `${g.reference} ${money(g.amount_cents)} (${textOf(g).slice(0, 80)}) is dated ${g.posting_date}, in the stored ${priorEnd.slice(0, 7)} month, but was posted after that reconciliation was saved. Recomputed, the prior month would differ: correct the entry or store that month again.` });
  }
  // GL cash at the prior month-end moved since it was stored. Fully explained by entries that record
  // that month's unrecorded bank items: documented. Anything else: the stored month no longer holds.
  if (priorGl) {
    const recorded = cands.filter((g) => g.drift && g.cleared && g.bank && g.bank.carried);
    // a correction (linked or reversal) of an item the stored month carried as outstanding
    const carriedJe = new Set(ops.filter((l) => l.carried).map((l) => l.je_id));
    const partnerOf = (l) => (l.reverses_je_id && byJe.get(l.reverses_je_id)) || ops.find((x) => x.reverses_je_id === l.je_id) || byJe.get(corrected.byCorrecting.get(l.je_id)) || byJe.get(corrected.byCorrected.get(l.je_id)) || null;
    const correcting = ops.filter((l) => l.drift && internal.has(l.je_id) && (() => { const p = partnerOf(l); return p && carriedJe.has(p.je_id); })());
    // a correcting line that closes an opening item the stored month carried (migration 606 link)
    const carriedOpeningKeys = new Set((prior.items || []).filter((i) => isOpeningRef(i.gl_ref)).map((i) => i.item_key || itemKey(i)));
    const closesCarried = ops.filter((l) => l.drift && openingLinkedIds.has(l.id) && openingPairs.some((pp) => pp.journal_entry_line_id === l.id && carriedOpeningKeys.has(pp.opening_item_key)));
    for (const l of closesCarried) exc({ code: 'prior_month_corrected', severity: 'info', amount_cents: l.amount_cents, date: l.posting_date, gl_ref: l.reference, text: `${l.reference} ${money(l.amount_cents)} dated ${l.posting_date} was posted after the ${priorEnd} reconciliation was saved; it closes a ${asOf} opening item that month carried (recorded link). The pair is internal.` });
    for (const l of correcting) exc({ code: 'prior_month_corrected', severity: 'info', amount_cents: l.amount_cents, date: l.posting_date, gl_ref: l.reference, text: `${l.reference} ${money(l.amount_cents)} dated ${l.posting_date} was posted after the ${priorEnd} reconciliation was saved; it corrects ${partnerOf(l).reference}, which that month carried as outstanding. The pair is internal.` });
    const explained = [...recorded, ...correcting, ...closesCarried].reduce((t, g) => t + g.amount_cents, 0) === priorGl.now - priorGl.saved;
    const drifted = ops.filter((g) => g.drift);
    exc({ code: 'prior_gl_changed', severity: explained ? 'info' : 'open', amount_cents: priorGl.now - priorGl.saved,
      text: `GL cash at ${priorEnd} is now ${money(priorGl.now)}; the stored ${priorEnd} reconciliation was prepared at ${money(priorGl.saved)}.${drifted.length ? ` Posted after it was saved: ${drifted.map((l) => `${l.reference} ${money(l.amount_cents)} dated ${l.posting_date}`).join('; ')}.` : ' An entry it relied on was voided or changed.'}${explained ? ' Every change records a bank item that month carried as not in the GL, or corrects an item it carried as outstanding.' : ' The stored month is not changed silently: store it again (the replaced version is kept) or correct the entry.'}` });
  }

  // 5. outstanding / in transit, or a GL entry to correct ----------------------------
  const invs = (input.investigations || []).filter((v) => v && String(v.note || '').trim() && String(v.evidence || '').trim() && day(v.investigated_at) >= addDays(period_end, -S.investigation_valid_days));
  const investigationFor = (key) => invs.filter((v) => v.item_key === key).sort((a, b) => String(b.investigated_at).localeCompare(String(a.investigated_at)))[0] || null;
  const open = cands.filter((x) => !x.cleared);
  // the entry an unpaired correcting entry names first is the one it corrects
  const correctorOf = new Map();
  const onAccount = new Set(opsAll.map((l) => l.reference));
  const namedHere = (g) => { const r = refsIn(textOf(g)).filter((x) => x !== g.reference); return r.find((x) => onAccount.has(x)) || r[0] || null; };
  for (const g of open) { if (!correctingKind(textOf(g), g)) continue; const first = namedHere(g); if (first && !correctorOf.has(first)) correctorOf.set(first, g.reference); }
  const outstanding = []; const toCorrect = [];
  for (const o of openingItems.filter((x) => !x.cleared)) {
    const row = { category: o.kind, amount_cents: o.amount_cents, date_ref: o.date, description: o.description, check_number: o.chk || (o.raw_check ? normChk(o.raw_check) : null) || null, gl_ref: `opening ${asOf}` };
    if (o.artificial) toCorrect.push({ ...row, category: 'gl_only', match_method: 'artificial_opening_item', why: `an artificial reconciling item in the ${asOf} opening position, not a check or a deposit. The opening difference must be explained and corrected; it is never carried as an outstanding item.` });
    else outstanding.push(row);
  }
  for (const g of open) {
    const text = textOf(g); const kind = correctingKind(text, g); const first = namedHere(g);
    const row = { category: g.amount_cents < 0 ? 'outstanding_check' : 'deposit_in_transit', amount_cents: g.amount_cents, date_ref: g.posting_date, description: text.slice(0, 200), check_number: g.chk || null, gl_ref: g.reference };
    let method = null; let why = null;
    const as = g.amount_cents > 0 ? 'a deposit in transit' : 'an outstanding check';
    if (g.partner_settled) { method = 'linked_partner_cleared'; why = `linked to ${g.partner_settled}, which the stored reconciliations treat as cleared; the prior month must be corrected.`; }
    else if (kind) { method = 'correcting_entry_unpaired'; why = `a ${kind} entry${first ? ` of ${first}` : ''} with no recorded link (reverses_je_id or journal_entry_corrections), so it is not paired with the entry it ${kind === 'correcting' ? 'corrects' : 'undoes'}. It is not a real ${g.amount_cents > 0 ? 'receipt' : 'disbursement'} and is never carried as ${as}. ${first ? `If it ${kind === 'correcting' ? 'corrects' : 'reverses'} ${first}, record the link (journal entry run item link_correction); otherwise correct it.` : 'Identify the entry it corrects and record the link, or correct it.'}`; }
    else if (correctorOf.has(g.reference)) { method = 'corrected_by_unlinked_entry'; why = `${correctorOf.get(g.reference)} says it reverses or corrects this entry, but no link is recorded. Record the link (journal entry run item link_correction) so the two pair, or correct the entries.`; }
    else if (isCrossEntity(text)) { method = 'erroneous_entry'; why = 'the entry says it belongs to another entity or account. An erroneous GL entry is corrected (reversed or reclassified), never carried as an outstanding item.'; }
    else { const inv = investigationFor(itemKey(row)); if (inv && inv.conclusion === 'entry_to_correct') { method = 'investigated_entry_to_correct'; why = `Kat's investigation ${day(inv.investigated_at)} found the entry is wrong: ${inv.note} (evidence: ${inv.evidence}).`; } }
    if (method) toCorrect.push({ ...row, category: 'gl_only', match_method: method, why });
    else outstanding.push(row);
  }
  for (const o of toCorrect) {
    const { why, ...row } = o;
    row.operator_notes = `GL ENTRY TO CORRECT: ${why}`; row.item_key = itemKey(row);
    exc({ code: 'gl_entry_to_correct', amount_cents: row.amount_cents, date: row.date_ref, gl_ref: row.gl_ref, text: `${isOpeningRef(row.gl_ref) ? row.description : `${row.gl_ref} (${row.description.slice(0, 90)})`} ${money(row.amount_cents)}, ${row.date_ref}: ${why}` });
    items.push(row);
  }
  for (const o of outstanding) {
    const age = days(o.date_ref, period_end);
    const key = itemKey(o); o.item_key = key;
    const stale = (o.category === 'outstanding_check' && age > S.stale_check_days) || (o.category === 'deposit_in_transit' && age > S.stale_deposit_days);
    const inv = stale ? investigationFor(key) : null;
    const what = o.category === 'outstanding_check' ? `outstanding ${Math.round(age)} days` : `in transit ${Math.round(age)} days`;
    if (stale && inv) {
      o.operator_notes = `STALE: ${what}. Investigated ${day(inv.investigated_at)} by ${inv.investigated_by || 'Kat'}: ${inv.note} Evidence: ${inv.evidence}`.slice(0, 1000);
      exc({ code: 'stale_investigated', severity: 'info', amount_cents: o.amount_cents, date: o.date_ref, gl_ref: o.gl_ref, text: `${o.description} (${money(o.amount_cents)}, ${o.date_ref}) is ${what}; investigated ${day(inv.investigated_at)}: ${inv.note}` });
    } else if (stale && o.category === 'outstanding_check') { o.operator_notes = `STALE: ${what}. Verify with the payee before any void or reissue.`; exc({ code: 'stale_check', amount_cents: o.amount_cents, date: o.date_ref, gl_ref: o.gl_ref, item_key: key, text: `${o.description} (${money(o.amount_cents)}, ${o.date_ref}) has been outstanding ${Math.round(age)} days. Verify with the payee before any void or reissue; Kat records the investigation (note and evidence).` }); }
    else if (stale) { o.operator_notes = `STALE: ${what}.`; exc({ code: 'stale_deposit', amount_cents: o.amount_cents, date: o.date_ref, gl_ref: o.gl_ref, item_key: key, text: `${o.description} (${money(o.amount_cents)}, ${o.date_ref}) is recorded but has not reached the bank after ${Math.round(age)} days. Kat investigates and records the finding (note and evidence).` }); }
    else o.operator_notes = 'Not yet cleared';
    items.push(o);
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
  const sc = input.stripeClearing || null;
  const stripePlan = sc ? SC.planPayoutMatches({ bank, asOf, periodEnd: period_end, sc, settings: S }) : null;
  const proposedPayouts = new Set();
  for (const a of (stripePlan ? stripePlan.ambiguous : [])) exc({ code: 'stripe_payout_ambiguous', amount_cents: a.payout.net, date: a.payout.arrival,
    text: `Stripe payout ${a.payout.id} (${money(a.payout.net)}, arrived ${a.payout.arrival}) matches ${a.lines.length} bank deposits (${a.lines.map((l) => l.posting_date).join(', ')}). Not proposed: confirm which deposit it is.` });
  for (const t of bank.filter((x) => !x.used && x.posting_date > asOf)) {
    if (t.netted) {
      // carried processor fee/refund netted in an earlier payout: stays as it was until recorded
      items.push({ category: 'bank_only', amount_cents: t.amount_cents, date_ref: t.posting_date, description: t.description, bank_transaction_id: t.id, match_method: t.netted_method || 'payout_group_net', match_confidence: 'high', operator_notes: t.carried_notes || 'Netted inside the processor payout; not in the GL.' });
      exc({ code: 'payout_net_item', amount_cents: t.amount_cents, date: t.posting_date, bank_transaction_id: t.id, text: `${money(t.amount_cents)} ${t.description} (carried from ${priorEnd}) is not in the GL. Record it from the payout contents.` });
      continue;
    }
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
    const receipted = t.amount_cents > 0 && coding && ((Array.isArray(coding.receipts) && coding.receipts.length) || (Array.isArray(coding.returns) && coding.returns.length)) ? coding : null;
    const coded = !receipted && coding && (coding.account_number || coding.unidentified) ? coding : null;
    const suspense = coded && coded.unidentified ? (input.unidentifiedAccount || S.unidentified_receipts_account || null) : null;
    const rule = !coded && !receipted && kind === 'transfer' && transferRule(t);
    // A coding supplied by a person wins over the automatic Stripe payout match.
    const sp = stripePlan && !coding ? stripePlan.byBank.get(t.id) : null;
    if (sp && !sp.problems.length) {
      const prop = SC.payoutProposal({ t, payout: sp.payout, sc, cashAcct, label, ev });
      proposals.push(prop); proposedPayouts.add(sp.payout.id);
      row.match_method = 'stripe_payout';
      row.operator_notes = `Proposed ${prop.id}: Stripe payout ${sp.payout.id} (${sp.payout.rows.length} component(s)), Dr ${cashAcct} / Cr ${sc.clearing_account_number}. Awaiting approval.`;
      exc({ ...base, code: 'stripe_payout', proposal_id: prop.id, text: `${money(t.amount_cents)} on ${t.posting_date} (${t.description}) is Stripe payout ${sp.payout.id} (arrived ${sp.payout.arrival}). Proposed: Dr ${cashAcct} / Cr ${sc.clearing_account_number}.` });
    } else if (sp) {
      row.match_method = 'stripe_payout';
      row.operator_notes = `EXCEPTION QUEUE: Stripe payout ${sp.payout.id} matches this deposit but is not proposed: ${sp.problems.join('; ')}.`;
      exc({ ...base, code: 'stripe_payout_untied', text: `${money(t.amount_cents)} on ${t.posting_date} (${t.description}) is Stripe payout ${sp.payout.id}, not proposed: ${sp.problems.join('; ')}.` });
    } else if (kind === 'stripe_payout' && !(coded && !coded.unidentified && String(coded.account_number) === String((sc && sc.clearing_account_number) || S.stripe_clearing_account || '1090'))) {
      // Never a new receipt: receipts coding, an income or suspense coding, and the generic
      // receipt queue are all refused. The payments are on the owner ledgers already.
      const clr = (sc && sc.clearing_account_number) || S.stripe_clearing_account || '1090';
      const why = coding ? 'a Stripe payout cannot be coded as receipts or to any account other than Stripe clearing ' + clr : 'no staged Stripe payout (payout.paid) matches this deposit';
      row.match_method = 'stripe_payout';
      row.operator_notes = `EXCEPTION QUEUE: Stripe payout deposit, not a new receipt (${why}). Book it only as Dr ${cashAcct} / Cr ${clr} once the payout is identified.`;
      exc({ ...base, code: 'stripe_payout_not_receipt', text: `${money(t.amount_cents)} on ${t.posting_date} (${t.description}) is a Stripe payout: ${why}. The homeowner payments in it are already recorded through Stripe clearing ${clr}; never book it as a receipt. Its only entry is Dr ${cashAcct} / Cr ${clr}.` });
    } else if (receipted) {
      // A processor payout (or deposit) coded with its contents: each homeowner payment is
      // recorded on that owner's ledger on its own payment date (Dr undeposited funds / Cr
      // receivable), and the payout itself moves undeposited funds to cash on the bank date, so
      // the one bank line still matches one GL line. Nothing is proposed unless the contents
      // tie to the bank line, every account resolves to its current owner, and no payment of
      // the same amount is already on that owner's ledger near that date.
      const und = input.undepositedAccount || S.undeposited_funds_account || null;
      // A NETTED payout (2026-11-29): its contents may also hold returns (each reverses the original owner payment,
      // found by account and amount) and processor fees (to the configured fee account). Every line comes from the
      // payout contents (payout_id), nothing is inferred; the contents must net to the bank line.
      const R = receipted.receipts || []; const RET = receipted.returns || []; const FEES = receipted.fees || [];
      const total = R.reduce((q, x) => q + Number(x.amount_cents), 0) - RET.reduce((q, x) => q + Math.abs(Number(x.amount_cents)), 0) - FEES.reduce((q, x) => q + Math.abs(Number(x.amount_cents)), 0);
      const owners = input.receiptOwners || {};
      const problems = [];
      const payoutRows = new Map((input.payouts || []).map((p) => [p.id, p]));
      const feeAcct = S.processor_fee_account || null;
      if (!und) problems.push('no undeposited funds account is configured for this community');
      if (total !== t.amount_cents) problems.push(`the payout contents total ${money(total)} (net of returns and fees), not the bank line's ${money(t.amount_cents)}`);
      for (const x of [...RET, ...FEES]) {
        const pr = payoutRows.get(x.payout_id);
        if (!pr || Math.abs(Number(pr.amount_cents)) !== Math.abs(Number(x.amount_cents))) problems.push(`a ${RET.includes(x) ? 'return' : 'fee'} of ${money(Math.abs(Number(x.amount_cents)))} is not a line of the payout contents (payout_id)`);
      }
      if (FEES.length && !feeAcct) problems.push('no processor fee account is configured (settings.processor_fee_account)');
      const retPlan = [];
      for (const x of RET) {
        const a = Math.abs(Number(x.amount_cents));
        const c = (input.returnCandidates || []).filter((p) => String(p.vantaca_account_id) === String(x.vantaca_account_id) && Number(p.amount_cents) === -a && !retPlan.some((q) => q.reverses_txn_id === p.id));
        if (c.length !== 1) { problems.push(`return of ${money(a)} for account ${x.vantaca_account_id}: ${c.length ? 'more than one' : 'no'} original payment to reverse`); continue; }
        retPlan.push({ reverses_txn_id: c[0].id, property_id: c[0].property_id, tenure_id: c[0].tenure_id, vantaca_account_id: String(x.vantaca_account_id), amount_cents: a, payout_id: x.payout_id, original_date: day(c[0].transaction_date) });
      }
      for (const x of R) {
        const o = owners[String(x.vantaca_account_id)];
        if (!o) { problems.push(`account ${x.vantaca_account_id} does not resolve to one current owner`); continue; }
        if (!x.payment_date || day(x.payment_date) > t.posting_date || days(day(x.payment_date), t.posting_date) > S.match_window_days) problems.push(`account ${x.vantaca_account_id}: payment date ${x.payment_date || '(none)'} is not on or before the bank date within ${S.match_window_days} days`);
        // A row this same bank line already posted (an earlier, interrupted approval) is done, not a duplicate.
        const dup = pays.filter((p) => p.bank_transaction_id !== t.id && (String(p.vantaca_account_id) === String(x.vantaca_account_id) || (o.property_id && p.property_id === o.property_id)) && Number(p.amount_cents) === -Number(x.amount_cents) && days(day(p.transaction_date), day(x.payment_date || t.posting_date)) <= 10);
        if (dup.length) problems.push(`account ${x.vantaca_account_id} already has a ${money(x.amount_cents)} payment on ${dup.map((p) => day(p.transaction_date)).join(', ')} (possible duplicate)`);
      }
      if (problems.length) {
        row.operator_notes = `EXCEPTION QUEUE: receipt contents supplied but not proposed: ${problems.join('; ')}.`;
        exc({ ...base, code: 'receipts_not_proposed', text: `${money(t.amount_cents)} on ${t.posting_date} (${t.description}): ${problems.join('; ')}.` });
      } else {
        const id = 'receipts:' + t.id;
        const receipts = R.map((x, k) => { const o = owners[String(x.vantaca_account_id)]; const a = Number(x.amount_cents); const pd = day(x.payment_date);
          return { n: k + 1, source_reference: `bankrec:${t.id}:r${k + 1}`, vantaca_account_id: String(x.vantaca_account_id), property_id: o.property_id, tenure_id: o.tenure_id, contact_id: o.contact_id || null,
            trusted_account_number: o.trusted_account_number || null, address: o.address || null, payment_date: pd, amount_cents: a, method: x.method || null, reference: x.reference || null, payout_id: x.payout_id || payoutLineOf(input.payouts, x),
            lines: [{ account_number: und, debit_cents: a, credit_cents: 0, memo: `${x.method || 'Payment'} ${x.reference || ''} ${pd}`.replace(/\s+/g, ' ').trim() }, { account_number: '1300', debit_cents: 0, credit_cents: a, memo: `Payment ${x.vantaca_account_id} ${o.address || ''} ${pd}`.replace(/\s+/g, ' ').trim(), property_id: o.property_id }] }; });
        const returns = retPlan.map((r, k) => ({ ...r, n: k + 1, source_reference: `bankrec:${t.id}:ret${k + 1}`,
          lines: [{ account_number: '1300', debit_cents: r.amount_cents, credit_cents: 0, memo: `Returned payment ${r.vantaca_account_id} (paid ${r.original_date})`, property_id: r.property_id }, { account_number: und, debit_cents: 0, credit_cents: r.amount_cents, memo: `Return netted in ${t.description}` }] }));
        const fees = FEES.map((f, k) => ({ n: k + 1, source_reference: `bankrec:${t.id}:fee${k + 1}`, payout_id: f.payout_id, amount_cents: Math.abs(Number(f.amount_cents)),
          lines: [{ account_number: feeAcct, debit_cents: Math.abs(Number(f.amount_cents)), credit_cents: 0, memo: `${f.description || 'Processor fee'} netted in ${t.description}` }, { account_number: und, debit_cents: 0, credit_cents: Math.abs(Number(f.amount_cents)), memo: 'Processor fee netted in the payout' }] }));
        proposals.push({ id, kind: 'homeowner_receipts', posting_date: t.posting_date, amount_cents: t.amount_cents, source_reference: 'bankrec:' + t.id, returns, fees,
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

  // cleared since the prior month-end: each carried item keeps its identity and original date ------
  const clearedSincePrior = [
    ...openingItems.filter((o) => inMonth(o.cleared)).map((o) => ({ date: o.date, cleared: o.cleared, amount_cents: o.amount_cents, description: o.description, ref: `opening ${asOf}` })),
    ...cands.filter((g) => g.posting_date <= priorEnd && clearedHere(g) && g.method !== 'check_number_variance').map((g) => ({ date: g.posting_date, cleared: g.cleared, amount_cents: g.amount_cents, description: `${g.memo || g.description || ''}`.trim().slice(0, 120), ref: g.reference })),
    ...bank.filter((t) => t.carried && !t.reclaimed && t.used).map((t) => ({ date: t.posting_date, cleared: null, amount_cents: t.amount_cents, description: String(t.description || '').slice(0, 120), ref: `bank ${t.id}`, kind: 'recorded_in_gl' })),
  ];

  // outstanding at the prior month-end but voided (with its reversal) or corrected this month
  const voidedSincePrior = ops.filter((l) => internal.has(l.je_id) && !l.reverses_je_id && !corrected.byCorrecting.has(l.je_id) && l.posting_date <= priorEnd)
    .map((l) => {
      const r = ops.find((x) => x.reverses_je_id === l.je_id);
      if (r) return { date: l.posting_date, voided: r.posting_date, amount_cents: l.amount_cents, description: `${l.memo || l.description || ''}`.trim().slice(0, 120), ref: l.reference, reversal_ref: r.reference, kind: 'reversal' };
      const c = corrected.byCorrected.get(l.je_id); const cl = c && ops.find((x) => x.je_id === c);
      return cl ? { date: l.posting_date, voided: cl.posting_date, amount_cents: l.amount_cents, description: `${l.memo || l.description || ''}`.trim().slice(0, 120), ref: l.reference, reversal_ref: cl.reference, kind: 'correction' } : {};
    })
    .filter((v) => v.voided && (v.voided >= period_start || ops.some((x) => x.carried && x.reference === v.ref)));

  // 9. Stripe clearing back to zero, with every difference surfaced (blocks 'reconciled').
  let stripeClearing = null;
  if (sc) {
    const tie = SC.tieOut({ periodEnd: period_end, sc, settings: S, proposedPayoutIds: proposedPayouts });
    stripeClearing = tie.summary;
    for (const e of tie.exceptions) exceptions.push(e);
  }

  // Beginning reconciled balance: the opening position (first month), the stored prior
  // reconciliation's adjusted bank balance (carried), or the same engine's state at the prior
  // month-end (recomputed, legacy).
  let beginning = null;
  if (firstMonth) beginning = op.bank_balance_cents == null ? null : Number(op.bank_balance_cents) + [...opChecks, ...opDits].filter((o) => !o.artificial).reduce((t, o) => t + o.amount_cents, 0);
  else if (carry) beginning = prior.reconciled_balance_cents != null ? Number(prior.reconciled_balance_cents) : null;
  else {
    const ps = (input.statements || []).filter((s) => day(s.statement_period_end) > asOf && day(s.statement_period_end) <= priorEnd).sort((a, b) => day(a.statement_period_end).localeCompare(day(b.statement_period_end))).pop();
    const out = (x, date) => date <= priorEnd && !(x.cleared && x.cleared <= priorEnd);
    if (ps) beginning = Number(ps.ending_balance_cents) + openingItems.filter((o) => !o.artificial && out(o, o.date)).reduce((t, o) => t + o.amount_cents, 0) + cands.filter((g) => out(g, g.posting_date)).reduce((t, g) => t + g.amount_cents, 0);
  }

  return finish({ input, S, exceptions, proposals, items, stmt, glBalance, clearedSincePrior, voidedSincePrior, matchedCount: cands.filter((g) => g.cleared).length + openingItems.filter((o) => o.cleared).length, internalCount: internal.size, correctionPairs: corrected.pairs, beginning, basis,
    unlinked: unlinkedCorrections(opsAll.filter((l) => !internal.has(l.je_id) && !openingLinkedIds.has(l.id)), input.corrections), openingPairs, stripeClearing });
}

function finish({ input, S, exceptions, proposals, items = [], stmt = null, glBalance = null, clearedSincePrior = [], voidedSincePrior = [], matchedCount = 0, internalCount = 0, correctionPairs = [], status = null, beginning = null, basis = null, unlinked = [], openingPairs = [], stripeClearing = null }) {
  const sum = (cat, pred = () => true) => items.filter((i) => i.category === cat && pred(i)).reduce((t, i) => t + i.amount_cents, 0);
  const oc = sum('outstanding_check'); const dit = sum('deposit_in_transit'); const bo = sum('bank_only'); const adj = sum('manual_adjustment'); const glc = sum('gl_only');
  const docAdj = sum('manual_adjustment', (i) => DOC_ERROR_METHODS.has(i.match_method)); const undAdj = adj - docAdj;
  const bankEnding = stmt ? Number(stmt.ending_balance_cents) : null;
  // Adjusted bank = ending statement + deposits in transit - outstanding checks - documented bank
  // errors (Ed 2026-11-28). Nothing else adjusts the bank: an undetermined variance, an unrecorded
  // bank item or a GL entry to correct shows in the unresolved difference (adjusted bank less the
  // ending posted GL). difference_cents is whether that unresolved difference is fully explained
  // by the itemized blocking lists ("balances").
  const adjBank = bankEnding == null ? null : bankEnding + oc + dit - docAdj;
  const adjBook = glBalance == null ? null : glBalance + bo - glc + undAdj;
  const difference = adjBank == null || adjBook == null ? null : adjBank - adjBook;
  const unresolved = adjBank == null || glBalance == null ? null : adjBank - glBalance;
  const blocked = exceptions.some((e) => e.severity === 'blocking');
  if (!status && difference !== 0 && difference != null) exceptions.push({ code: 'difference', severity: 'open', amount_cents: difference, text: `The reconciliation is off by ${money(difference)}: adjusted bank ${money(adjBank)} vs GL plus the itemized unrecorded and to-correct items ${money(adjBook)}.` });
  const completion = completionStandard({ exceptions, items, difference_cents: status ? null : difference, unresolved_difference_cents: unresolved });
  const st = status || (blocked ? 'blocked' : difference !== 0 ? 'unbalanced' : completion.reconciled ? 'reconciled' : 'in_progress');
  const totals = { bank_ending_cents: bankEnding, gl_ending_cents: glBalance, outstanding_checks_cents: oc, deposits_in_transit_cents: dit, bank_only_cents: bo, gl_only_cents: glc, manual_adjustments_cents: adj,
    documented_bank_errors_cents: docAdj, undetermined_adjustments_cents: undAdj, beginning_reconciled_cents: beginning,
    adjusted_bank_cents: adjBank, adjusted_book_cents: adjBook, difference_cents: difference, unresolved_difference_cents: unresolved, matched: items.filter((i) => i.category === 'matched').length, matched_since_cutover: matchedCount, internal_pairs: internalCount / 2, correction_pairs: correctionPairs.length,
    outstanding_count: items.filter((i) => ['outstanding_check', 'deposit_in_transit'].includes(i.category)).length, gl_to_correct_count: items.filter((i) => i.category === 'gl_only').length, open_exceptions: exceptions.filter((e) => e.severity !== 'info').length, proposals: proposals.length,
    proposals_cents: proposals.reduce((t, p) => t + p.amount_cents, 0) };
  return {
    account: input.account, period_start: input.period_start, period_end: input.period_end, settings: S,
    statement: stmt ? { id: stmt.id, period_start: day(stmt.statement_period_start), period_end: day(stmt.statement_period_end), beginning_balance_cents: Number(stmt.beginning_balance_cents), ending_balance_cents: bankEnding } : null,
    totals, status: st, status_label: STATUS_LABEL[st] || st, completion: { reconciled: st === 'reconciled', reasons: st === 'reconciled' ? [] : completion.reasons.length ? completion.reasons : [STATUS_LABEL[st] || st] },
    standard: standardReport({ items, totals, status: st, reasons: st === 'reconciled' ? [] : completion.reasons, beginning_cents: beginning, basis, cleared: clearedSincePrior }),
    items, exceptions, proposals, cleared_since_prior: clearedSincePrior, voided_since_prior: voidedSincePrior, correction_pairs: correctionPairs, opening_pairs: openingPairs, unlinked_corrections: unlinked,
    ...(stripeClearing ? { stripe_clearing: stripeClearing } : {}),
  };
}

// The report Kat sends with every run (plain text, Ed-voice: no em dashes). Ed's fields, in order.
function reportText(r) {
  const t = r.totals; const L = []; const s = r.standard || {};
  const list = (xs) => xs.length ? xs.map((i) => `${i.date_ref} ${i.check_number ? '#' + i.check_number + ' ' : ''}${String(i.description || '').slice(0, 70)} ${money(i.amount_cents)}`).join('; ') : 'none';
  L.push(`${r.account.label}: bank reconciliation for ${r.period_end}`);
  if (r.statement) L.push(`Statement ${r.statement.period_start} to ${r.statement.period_end}: beginning ${money(r.statement.beginning_balance_cents)}, ending ${money(r.statement.ending_balance_cents)}.`);
  if (t.bank_ending_cents != null) {
    L.push(`Beginning reconciled balance ${s.beginning_reconciled_balance_cents == null ? 'not available' : money(s.beginning_reconciled_balance_cents)}${s.basis ? ` (${String(s.basis).replace(/_/g, ' ')})` : ''}.`);
    L.push(`Ending bank statement balance ${money(t.bank_ending_cents)}.`);
    L.push(`Deposits in transit ${money(t.deposits_in_transit_cents)}: ${list(s.deposits_in_transit || [])}.`);
    L.push(`Outstanding checks and disbursements ${money(t.outstanding_checks_cents)}: ${list(s.outstanding_checks || [])}.`);
    L.push(`Documented bank errors ${money(-t.documented_bank_errors_cents)}.`);
    L.push(`Adjusted bank balance ${money(t.adjusted_bank_cents)}. Ending posted GL balance ${money(t.gl_ending_cents)}. Unresolved difference ${money(t.unresolved_difference_cents)}.`);
    L.push(`Unrecorded bank activity (to post): ${list(s.unrecorded_bank_activity || [])}.`);
    L.push(`Unexplained or erroneous GL entries (to correct): ${list(s.gl_entries_to_correct || [])}.`);
    L.push(`Matched this month ${t.matched}; outstanding ${t.outstanding_count}; cleared since the prior month-end ${r.cleared_since_prior.length}${r.voided_since_prior.length ? `; voided since the prior month-end ${r.voided_since_prior.map((v) => `${v.ref} ${money(v.amount_cents)} (${v.kind === 'correction' ? 'corrected' : 'reversed'} by ${v.reversal_ref})`).join(', ')}` : ''}.`);
  }
  const errs = r.items.filter((i) => i.match_method === 'confirmed_bank_error');
  if (errs.length) L.push(`Confirmed bank errors (the books are right; the bank is to correct): ${errs.map((i) => `${i.description}, ${money(i.amount_cents)}`).join('; ')}.`);
  if (r.stripe_clearing) { const c = r.stripe_clearing; L.push(`Stripe clearing ${c.clearing_account_number}: ${money(c.balance_cents)} at period end; awaiting payout ${money(c.awaiting_payout.cents)}; in payouts not yet booked ${money(c.in_payouts_not_booked.cents)}; unexplained ${money(c.untied_cents)}.`); }
  if (r.proposals.length) L.push(`Proposed entries needing approval: ${r.proposals.map((p) => `${p.description} ${money(p.amount_cents)}`).join('; ')}.`);
  if (r.exceptions.length) L.push(`Exceptions: ${r.exceptions.map((e) => e.text).join(' | ')}`);
  L.push(r.status === 'reconciled' ? 'Status: Reconciled.' : `Status: ${r.status_label || r.status}${(r.completion && r.completion.reasons.length) ? `. Why: ${r.completion.reasons.join('; ')}` : ''}.`);
  return L.join('\n').replace(/—/g, '-');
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
    .select('id, debit_cents, credit_cents, memo, journal_entries!inner(id, reference, posting_date, description, status, void_reversal_je_id, reverses_je_id, source_module, community_id, posted_at, created_at)')
    .eq('account_id', coa.id).eq('journal_entries.community_id', community_id).lte('journal_entries.posting_date', pe));
  const glLines = raw.filter((l) => countsInGl(l.journal_entries)).map((l) => ({ id: l.id, je_id: l.journal_entries.id, reference: l.journal_entries.reference, posting_date: l.journal_entries.posting_date,
    amount_cents: Number(l.debit_cents) - Number(l.credit_cents), memo: l.memo, description: l.journal_entries.description, source_module: l.journal_entries.source_module, reverses_je_id: l.journal_entries.reverses_je_id,
    posted_at: l.journal_entries.posted_at || null, created_at: l.journal_entries.created_at || null }));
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
  let receiptOwners = {}; let undepositedAccount = null; let returnCandidates = [];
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
    const near = await fetchAllQuery(() => supabase.from('homeowner_transactions').select('id, property_id, vantaca_account_id, transaction_date, amount_cents, description, raw_row_jsonb, transaction_upload_batches!inner(status)')
      .eq('community_id', community_id).eq('txn_type', 'payment').eq('transaction_upload_batches.status', 'committed').in('vantaca_account_id', accts).gte('transaction_date', addDays(dates[0], -10)).lte('transaction_date', addDays(dates[dates.length - 1], 10)));
    const seen = new Set(homeownerPayments.map((p) => p.id));
    const nearOff = near.length ? await fetchAllQuery(() => supabase.from('homeowner_transactions').select('id, reverses_txn_id, raw_row_jsonb').eq('community_id', community_id).gte('transaction_date', addDays(dates[0], -10))
      .or('reverses_txn_id.not.is.null,raw_row_jsonb->>voids_ledger_row_id.not.is.null')) : [];
    const nearGone = new Set(nearOff.flatMap((o) => [o.reverses_txn_id, o.raw_row_jsonb && o.raw_row_jsonb.voids_ledger_row_id]).filter(Boolean));
    for (const p of near) if (!seen.has(p.id) && !nearGone.has(p.id)) homeownerPayments.push({ id: p.id, property_id: p.property_id, vantaca_account_id: p.vantaca_account_id, transaction_date: p.transaction_date, amount_cents: p.amount_cents, description: p.description,
      bank_transaction_id: (p.raw_row_jsonb && p.raw_row_jsonb.bank_transaction_id) || null });
    // a netted payout's returns reverse the original owner payment: committed payments of those accounts, not yet reversed
    if (receiptCodings.some((c) => Array.isArray(c.returns) && c.returns.length)) {
      const racc = [...new Set(receiptCodings.flatMap((c) => (c.returns || []).map((x) => String(x.vantaca_account_id))))];
      const orig = await fetchAllQuery(() => supabase.from('homeowner_transactions').select('id, property_id, tenure_id, vantaca_account_id, transaction_date, amount_cents, transaction_upload_batches!inner(status)')
        .eq('community_id', community_id).eq('txn_type', 'payment').eq('transaction_upload_batches.status', 'committed').in('vantaca_account_id', racc).gte('transaction_date', addDays(dates[0], -60)).lte('transaction_date', addDays(dates[dates.length - 1], 10)));
      const revd = orig.length ? await fetchAllQuery(() => supabase.from('homeowner_transactions').select('id, reverses_txn_id').in('reverses_txn_id', orig.map((o) => o.id))) : [];
      const gone = new Set(revd.map((r) => r.reverses_txn_id));
      returnCandidates = orig.filter((o) => !gone.has(o.id));
    }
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
  // operating cash: the community's operating_cash account role (ProPay grouping runs only there)
  const opRole = await must(supabase.from('community_account_roles').select('chart_of_accounts(account_number)').eq('community_id', community_id).eq('role', 'operating_cash').maybeSingle(), 'operating cash role');
  const operatingAccount = (opRole && opRole.chart_of_accounts && opRole.chart_of_accounts.account_number) || null;
  // unidentified receipts: the community's suspense account by role (mig 524); none -> not proposed
  let unidentifiedAccount = null;
  if ((codings || []).some((c) => c.unidentified)) {
    const role = await must(supabase.from('community_account_roles').select('chart_of_accounts(account_number)').eq('community_id', community_id).eq('role', 'unidentified_receipts').maybeSingle(), 'unidentified receipts role');
    unidentifiedAccount = (role && role.chart_of_accounts && role.chart_of_accounts.account_number) || null;
  }
  // The prior month's stored reconciliation (the carry-forward basis) and Kat's recorded investigations.
  const priorEnd = addDays(ps, -1);
  const prior = asOf && priorEnd > day(asOf) ? await loadPriorReconciliation(supabase, { bank_account_id: ba.id, period_end: priorEnd }) : undefined;
  const investigations = await loadInvestigations(supabase, { community_id, bank_account_id: ba.id });
  const openingLinks = await loadOpeningLinks(supabase, { community_id, bank_account_id: ba.id });
  const stripeClearing = await loadStripeClearing(supabase, { community_id, cashAccountNumber: ba.gl_account_number, asOf, pe, fetchAllQuery, must });
  return {
    account: { id: ba.id, label: `${ba.account_nickname || 'Bank account'}${ba.account_last4 ? ' ' + ba.account_last4 : ''}`, gl_account_number: ba.gl_account_number, cash_account_id: coa.id },
    period_start: ps, period_end: pe, opening: ba.opening_position, statements, bankTxns, glLines, corrections, otherBankTxns, homeownerPayments, settings, codings, receiptOwners, returnCandidates, undepositedAccount, unidentifiedAccount, operatingAccount, payouts, deposits,
    prior, investigations, openingLinks, stripeClearing,
  };
}

// The stored reconciliation for one account at a month-end with every item (paginated), its
// statement's period end and whether its run was approved; null when none is stored.
async function loadPriorReconciliation(supabase, { bank_account_id, period_end }) {
  const { fetchAllQuery } = require('../db/fetch_all');
  const { data, error } = await supabase.from('bank_reconciliations').select('id, period_end, status, bank_statement_import_id, bank_ending_balance_cents, gl_ending_balance_cents, reconciled_balance_cents, difference_cents, prepared_at, updated_at')
    .eq('bank_account_id', bank_account_id).eq('period_end', day(period_end)).neq('status', 'voided').order('updated_at', { ascending: false }).limit(1);
  if (error) throw new Error(`prior reconciliation: ${error.message}`);
  const rec = (data || [])[0];
  if (!rec) return null;
  const items = await fetchAllQuery(() => supabase.from('bank_reconciliation_items')
    .select('id, category, amount_cents, date_ref, description, check_number, bank_transaction_id, gl_ref, match_method, match_confidence, operator_notes').eq('reconciliation_id', rec.id), { orderBy: 'id' });
  let statement_period_end = null;
  if (rec.bank_statement_import_id) {
    const { data: st, error: se } = await supabase.from('bank_statement_imports').select('statement_period_end').eq('id', rec.bank_statement_import_id).maybeSingle();
    if (se) throw new Error(`prior statement: ${se.message}`);
    statement_period_end = st ? st.statement_period_end : null;
  }
  return { ...rec, statement_period_end, items };
}

// Kat's investigations of stale reconciling items (migration 601). Before the migration is applied
// the table is absent: warn and return none (every stale item then stays open).
async function loadInvestigations(supabase, { community_id, bank_account_id }) {
  const { data, error } = await supabase.from('bank_rec_item_investigations').select('id, item_key, period_end, conclusion, note, evidence, investigated_by, investigated_at')
    .eq('community_id', community_id).eq('bank_account_id', bank_account_id).order('investigated_at', { ascending: false }).limit(2000);
  if (error) {
    if (error.code === 'PGRST205' || error.code === '42P01' || /Could not find the table|does not exist/i.test(String(error.message || ''))) { if (!loadInvestigations.warned) console.warn('[monthly_rec] investigations unavailable (migration 601 not applied?):', error.message); loadInvestigations.warned = true; return []; }
    throw new Error(`investigations: ${error.message}`);
  }
  return data || [];
}

// The recorded links of correcting book lines to the opening items they close (migration 606).
async function loadOpeningLinks(supabase, { community_id, bank_account_id }) {
  const { data, error } = await supabase.from('bank_rec_opening_item_links').select('id, opening_item_key, opening_amount_cents, journal_entry_line_id, resolves_opening_exception, actor_name, reason, evidence, created_at')
    .eq('community_id', community_id).eq('bank_account_id', bank_account_id).order('created_at').limit(2000);
  if (error) {
    if (error.code === 'PGRST205' || error.code === '42P01' || /Could not find the table|does not exist/i.test(String(error.message || ''))) { if (!loadOpeningLinks.warned) console.warn('[monthly_rec] opening item links unavailable (migration 606 not applied?):', error.message); loadOpeningLinks.warned = true; return []; }
    throw new Error(`opening item links: ${error.message}`);
  }
  return data || [];
}

// Stripe clearing for step 9: only on the bank account whose GL account is the community's
// operating_cash role, and only when the community has a stripe_clearing role. Read-only:
// the clearing account's counted GL lines, the staged Stripe payouts since the cutover, and
// the payments they name (confirmation number + posting state).
async function loadStripeClearing(supabase, { community_id, cashAccountNumber, asOf, pe, fetchAllQuery, must }) {
  const roles = await must(supabase.from('community_account_roles').select('role, account_id, chart_of_accounts(id, account_number)')
    .eq('community_id', community_id).in('role', ['operating_cash', 'stripe_clearing']), 'stripe clearing roles');
  const roleAcct = (r) => { const x = roles.find((y) => y.role === r); return x && x.chart_of_accounts ? x.chart_of_accounts : null; };
  const cash = roleAcct('operating_cash'); const clearing = roleAcct('stripe_clearing');
  if (!cash || !clearing || String(cash.account_number) !== String(cashAccountNumber)) return null;
  const raw = await fetchAllQuery(() => supabase.from('journal_entry_lines')
    .select('id, debit_cents, credit_cents, journal_entries!inner(id, reference, source_reference, posting_date, status, void_reversal_je_id, reverses_je_id, community_id)')
    .eq('account_id', clearing.id).eq('journal_entries.community_id', community_id).lte('journal_entries.posting_date', pe));
  const clearingLines = raw.filter((l) => countsInGl(l.journal_entries)).map((l) => ({ id: l.id, posting_date: l.journal_entries.posting_date, reference: l.journal_entries.reference,
    source_reference: l.journal_entries.source_reference, amount_cents: Number(l.debit_cents) - Number(l.credit_cents) }));
  const lo = addDays(asOf ? day(asOf) : `${pe.slice(0, 7)}-01`, -10);
  const payouts = await fetchAllQuery(() => supabase.from('bank_rec_payouts')
    .select('id, kind, processor_payout_id, balance_txn_id, txn_type, amount_cents, payment_id, account_ref, payout_status, arrival_date, payout_date, payout_amount_cents, resolution, resolution_note')
    .eq('community_id', community_id).eq('kind', 'stripe').gte('payout_date', lo).lte('payout_date', addDays(pe, 7)));
  if (!clearingLines.length && !payouts.length) return null;
  const ids = [...new Set([...payouts.map((r) => r.payment_id), ...clearingLines.map((l) => (/^stripe:(?:pay|rev):(.+)$/.exec(String(l.source_reference || '')) || [])[1])].filter(Boolean))];
  const payments = {};
  for (let i = 0; i < ids.length; i += 200) {
    const rows = await must(supabase.from('payments').select('id, confirmation_number, posting_state, amount_cents, trusted_account_number').in('id', ids.slice(i, i + 200)), 'stripe payments');
    for (const r of rows) payments[r.id] = r;
  }
  return { operating_cash_account_number: String(cash.account_number), clearing_account_number: String(clearing.account_number), clearingLines, payouts, payments };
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
  const nums = [...new Set(proposals.flatMap((p) => [...p.lines, ...[...(p.receipts || []), ...(p.returns || []), ...(p.fees || [])].flatMap((x) => x.lines)].map((l) => l.account_number)))];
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
    // An entry offset by a linked correction or a reversal (netting to zero on its own cash / undeposited account) no
    // longer records that receipt or deposit; the bank line is then posted again (2026-11-29).
    const { offsetOnAccount } = require('../accounting/je_status');
    const acctOf = async (num) => { const { data } = await supabase.from('chart_of_accounts').select('id').eq('community_id', community_id).eq('account_number', num).maybeSingle(); return data ? data.id : null; };
    const undId = p.receipts[0] ? await acctOf(p.receipts[0].lines[0].account_number) : null;
    const cashId = p.lines[0] ? await acctOf(p.lines[0].account_number) : null;
    const have = new Map();
    for (const j of await refsFor()) if (!(await offsetOnAccount(supabase, j.id, j.source_reference === p.source_reference ? cashId : undId))) have.set(j.source_reference, j);
    for (const x of p.receipts.filter((r) => !have.get(r.source_reference))) {
      const lo = new Date(Date.parse(x.payment_date) - 10 * 864e5).toISOString().slice(0, 10); const hi = new Date(Date.parse(x.payment_date) + 10 * 864e5).toISOString().slice(0, 10);
      const dup = await must(supabase.from('homeowner_transactions').select('id, transaction_date, raw_row_jsonb, transaction_upload_batches!inner(status)').eq('community_id', community_id).eq('txn_type', 'payment').eq('vantaca_account_id', x.vantaca_account_id)
        .eq('amount_cents', -x.amount_cents).eq('transaction_upload_batches.status', 'committed').gte('transaction_date', lo).lte('transaction_date', hi).limit(5), 'duplicate check');
      const offsets = dup.length ? await must(supabase.from('homeowner_transactions').select('reverses_txn_id, raw_row_jsonb').eq('community_id', community_id).or(`reverses_txn_id.in.(${dup.map((d) => d.id).join(',')}),raw_row_jsonb->>voids_ledger_row_id.in.(${dup.map((d) => d.id).join(',')})`).limit(50), 'receipt offsets') : [];
      const gone = new Set(offsets.flatMap((o) => [o.reverses_txn_id, o.raw_row_jsonb && o.raw_row_jsonb.voids_ledger_row_id]).filter(Boolean));
      const other = dup.filter((d) => !gone.has(d.id) && !(d.raw_row_jsonb && d.raw_row_jsonb.bank_transaction_id === p.evidence.bank_transaction_id));
      if (other.length) throw Object.assign(new Error(`${p.id}: account ${x.vantaca_account_id} already has a payment of this amount on ${other[0].transaction_date}`), { code: 'blocked' });
    }
    const posted = [];
    for (const x of p.receipts) {
      let j = have.get(x.source_reference);
      if (!j) {
        const ls = lines(x).map((l) => (ctl.get(l.account_id) && ctl.get(l.account_id).subledger === 'homeowner' ? { ...l, owner: { property_id: x.property_id, tenure_id: x.tenure_id, txn_type: 'payment', charge_category: 'payment',
          receipt: x.payout_id ? { source_system: 'vantaca', payout_id: x.payout_id, payment_date: x.payment_date, account_ref: x.vantaca_account_id, bank_transaction_id: p.evidence.bank_transaction_id }
            // no payout-contents line: the identity is this payment of the bank line (a payout reference is shared by all its payments)
            : { source_system: 'bank', source_reference: `bank:${p.evidence.bank_transaction_id}:${x.vantaca_account_id}:${x.payment_date}:${x.amount_cents}`, payment_date: x.payment_date, account_ref: x.vantaca_account_id, bank_transaction_id: p.evidence.bank_transaction_id, payout_reference: x.reference || null },
          description: `Payment: ${x.method || 'electronic'}${x.reference ? ' ' + x.reference : ''} (deposited ${p.posting_date})`,
          raw: { source: 'bank_reconciliation_receipt', method: x.method, reference: x.reference, bank_transaction_id: p.evidence.bank_transaction_id, deposit_date: p.posting_date } } } : l));
        j = (await P.postJournalEntry({ community_id, posting_date: x.payment_date, source_module: 'bank_reconciliation', source_reference: x.source_reference, created_by: 'bank_reconciliation',
          description: (`Homeowner payment ${x.vantaca_account_id} ${x.address || ''}: ${x.method || 'electronic'} ${x.payment_date}`).replace(/\s+/g, ' ').slice(0, 300), notes: notes(p), lines: ls })).entry;
      }
      posted.push(j.reference);
    }
    // returns netted in the payout: each reverses its original owner payment (owner activity, the engine classifies)
    const allRefs = [...(p.returns || []), ...(p.fees || [])].map((r) => r.source_reference);
    if (allRefs.length) for (const j of await must(supabase.from('journal_entries').select('id, reference, source_reference').eq('community_id', community_id).in('source_reference', allRefs).neq('status', 'voided'), 'netted entries')) have.set(j.source_reference, j);
    for (const r of p.returns || []) {
      if (have.get(r.source_reference)) { posted.push(have.get(r.source_reference).reference); continue; }
      const ls = lines(r).map((l) => (ctl.get(l.account_id) && ctl.get(l.account_id).subledger === 'homeowner' ? { ...l, owner: { property_id: r.property_id, tenure_id: r.tenure_id, txn_type: 'charge', charge_category: 'payment_reversal', reverses_txn_id: r.reverses_txn_id,
        description: `Returned payment (paid ${r.original_date}, returned in the ${p.posting_date} payout)`, raw: { source: 'bank_reconciliation_return', payout_id: r.payout_id, bank_transaction_id: p.evidence.bank_transaction_id } } } : l));
      posted.push((await P.postJournalEntry({ community_id, posting_date: p.posting_date, source_module: 'bank_reconciliation', source_reference: r.source_reference, created_by: 'bank_reconciliation',
        description: `Returned homeowner payment ${r.vantaca_account_id} netted in ${p.description}`.slice(0, 300), notes: notes(p), lines: ls })).entry.reference);
    }
    for (const f of p.fees || []) {
      if (have.get(f.source_reference)) { posted.push(have.get(f.source_reference).reference); continue; }
      posted.push((await P.postJournalEntry({ community_id, posting_date: p.posting_date, source_module: 'bank_reconciliation', source_reference: f.source_reference, created_by: 'bank_reconciliation',
        description: `Processor fee netted in ${p.description}`.slice(0, 300), notes: notes(p), lines: lines(f) })).entry.reference);
    }
    let dep = have.get(p.source_reference);
    if (!dep) dep = (await P.postJournalEntry({ community_id, posting_date: p.posting_date, source_module: 'bank_reconciliation', source_reference: p.source_reference, description: p.description, notes: notes(p), lines: lines(p), created_by: 'bank_reconciliation' })).entry;
    return { id: p.id, reference: dep.reference, journal_entry_id: dep.id, payment_entries: posted, amount_cents: p.amount_cents };
  }
  if ((p.returns || []).length || (p.fees || []).length) throw Object.assign(new Error(`${p.id}: a netted payout (returns / fees) posts only through the accounting engine (migration 599)`), { code: 'blocked' });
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
    outstanding_checks_total_cents: t.outstanding_checks_cents, deposits_in_transit_total_cents: t.deposits_in_transit_cents, bank_only_adjustments_cents: t.bank_only_cents, gl_only_adjustments_cents: t.gl_only_cents || 0,
    manual_adjustments_cents: -t.manual_adjustments_cents, reconciled_balance_cents: t.adjusted_bank_cents, difference_cents: t.difference_cents, status, prepared_at: new Date().toISOString(),
    notes: `${reportText(r)}\nOpen exceptions: ${open.length}. Kat's run ${run_id}; ${actor}.`.slice(0, 8000) };
  const existing = await must(supabase.from('bank_reconciliations').select('*').eq('bank_account_id', r.account.id).eq('period_end', r.period_end).neq('status', 'voided'), 'existing reconciliation');
  // A closed month is never changed (Ed 2026-11-28): reopen the period first.
  const per = await must(supabase.from('accounting_periods').select('status').eq('community_id', community_id).lte('period_start', r.period_end).gte('period_end', r.period_end).maybeSingle(), 'accounting period');
  if (per && !['open', 'reopened'].includes(per.status)) throw Object.assign(new Error(`the ${r.period_end.slice(0, 7)} accounting period is ${per.status}; a closed month's reconciliation is never changed. Reopen the period first.`), { code: 'blocked' });
  // Later months carry forward from this one: replacing it is recorded with the months that must be re-run.
  const later = existing.length ? await must(supabase.from('bank_reconciliations').select('period_end').eq('bank_account_id', r.account.id).gt('period_end', r.period_end).neq('status', 'voided').order('period_end').limit(24), 'later reconciliations') : [];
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
      + ' The prior copy is kept in this event.'
      + (later.length ? ` Later months carry forward from this one and must be prepared again: ${later.map((x) => String(x.period_end).slice(0, 7)).join(', ')}.` : '');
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

module.exports = { openingItemKeys, openingPositionItems, loadOpeningLinks, reconcileAccountMonth, pairCorrections, loadCorrections, groupConsolidatedDeposits, loadAccountMonth, runAccountMonth, classifyBankLine, reportText, postProposals, storeReconciliation,
  completionStandard, standardReport, storedItemFailures, unlinkedCorrections, correctingKind, refsIn, itemKey, loadPriorReconciliation, loadInvestigations, STATUS_LABEL, DOC_ERROR_METHODS,
  exactSubsets, channelOf };
