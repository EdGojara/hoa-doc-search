// ============================================================================
// lib/banking/homeowner_receiving_accounts.js  (Ed 2026-12-01)
// ----------------------------------------------------------------------------
// Ed: "Require verified receipt completeness and reconciliation of all accounts that receive or
// process homeowner payments. Do not block interest solely because an unrelated reserve, investment
// or debit-card account has not been reconciled. Do not exclude an account merely because of its
// classification. Verify whether it receives or processes homeowner receipts."
//
// Which of an association's bank accounts receive or process homeowner money, decided from EVIDENCE
// in the lookback window (default 365 days through the cutoff), never from account_type:
//   statement   a credit on the account's imported bank statements from a homeowner payment channel:
//               ProPay / iRemit settlements, lockbox deposits, Vantaca Pay payouts, Stripe payouts
//   gl          a homeowner receipt (owner ledger payment) whose journal entry debits the account's cash GL
//   register    a check in the deposit register (bank_rec_deposits) deposited to the account (last 4;
//               when two accounts share the last 4, the one whose statement shows a deposit that day,
//               else both)
// An account with any evidence is REQUIRED (its prior-month reconciliation gates interest), whatever its
// classification (a reserve account that receives homeowner payments is required). An account with none
// is EXCLUDED, with the reason. Inactive accounts are excluded as inactive.
// ============================================================================
const { fetchAllQuery } = require('../db/fetch_all');

const CHANNEL_RE = /PROPAY|LOCKBOX|VANTACA|\(VP\)|STRIPE|IREMIT/i;
const DEPOSIT_RE = /DEPOSIT|LOCKBOX/i;
const day = (d) => String(d || '').slice(0, 10);
const addDays = (d, n) => { const x = new Date(`${day(d)}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const absDays = (a, b) => Math.abs(new Date(`${day(a)}T00:00:00Z`) - new Date(`${day(b)}T00:00:00Z`)) / 864e5;
const labelOf = (a) => `${a.account_nickname || 'account'}${a.account_last4 ? ` ...${a.account_last4}` : ''}${a.gl_account_number ? ` (GL ${a.gl_account_number})` : ''}`;

/**
 * PURE. accounts: bank_accounts rows. evidence: { statementLines: [{ bank_account_id, posting_date, amount_cents, description }],
 * glReceipts: [{ bank_account_id, posting_date, count }], registerDeposits: [{ account_last4, deposit_date }] }
 * -> { required: [{ id, label, account_type, reasons: [text] }], excluded: [{ id, label, account_type, why }] }
 */
function classify(accounts, { statementLines = [], glReceipts = [], registerDeposits = [] } = {}, { from = null, through = null } = {}) {
  const reasons = new Map(accounts.map((a) => [a.id, []]));
  const add = (id, t) => { if (reasons.has(id) && !reasons.get(id).includes(t)) reasons.get(id).push(t); };
  const chan = new Map();
  for (const l of statementLines) {
    if (!(Number(l.amount_cents) > 0) || !CHANNEL_RE.test(String(l.description || ''))) continue;
    const c = chan.get(l.bank_account_id) || { n: 0, last: null, sample: l.description };
    c.n++; if (!c.last || day(l.posting_date) > c.last) c.last = day(l.posting_date); chan.set(l.bank_account_id, c);
  }
  for (const [id, c] of chan) add(id, `${c.n} homeowner payment-channel credit(s) on its bank statements (latest ${c.last}, e.g. "${String(c.sample).slice(0, 40)}")`);
  const gl = new Map();
  for (const g of glReceipts) { const x = gl.get(g.bank_account_id) || { n: 0, last: null }; x.n += Number(g.count || 1); if (!x.last || day(g.posting_date) > x.last) x.last = day(g.posting_date); gl.set(g.bank_account_id, x); }
  for (const [id, x] of gl) add(id, `${x.n} homeowner receipt(s) recorded to its cash GL (latest ${x.last})`);
  const byLast4 = new Map();
  for (const a of accounts) if (a.account_last4) byLast4.set(String(a.account_last4), [...(byLast4.get(String(a.account_last4)) || []), a]);
  const reg = new Map();
  for (const d of registerDeposits) {
    const cands = byLast4.get(String(d.account_last4 || '')) || [];
    if (!cands.length) continue;
    let hit = cands;
    if (cands.length > 1) {
      const seen = cands.filter((a) => statementLines.some((l) => l.bank_account_id === a.id && Number(l.amount_cents) > 0 && DEPOSIT_RE.test(String(l.description || '')) && absDays(l.posting_date, d.deposit_date) <= 3));
      if (seen.length) hit = seen;
    }
    for (const a of hit) { const x = reg.get(a.id) || { n: 0, last: null, shared: cands.length > 1 && hit.length > 1 }; x.n++; if (!x.last || day(d.deposit_date) > x.last) x.last = day(d.deposit_date); reg.set(a.id, x); }
  }
  for (const [id, x] of reg) add(id, `${x.n} homeowner check(s) in the deposit register deposited to it (latest ${x.last})${x.shared ? '; its last 4 is shared with another account and the statements do not separate them, so both are required' : ''}`);
  const window = from && through ? ` from ${from} through ${through}` : '';
  const required = []; const excluded = [];
  for (const a of accounts) {
    const r = reasons.get(a.id) || [];
    if (a.is_active === false) { excluded.push({ id: a.id, label: labelOf(a), account_type: a.account_type || null, why: 'inactive' }); continue; }
    if (r.length) required.push({ id: a.id, label: labelOf(a), account_type: a.account_type || null, reasons: r });
    else excluded.push({ id: a.id, label: labelOf(a), account_type: a.account_type || null, why: `no evidence it receives or processes homeowner payments${window}: no payment-channel credits on its statements, no homeowner receipt recorded to its cash GL, no deposit-register checks` });
  }
  return { required, excluded };
}

/** The evidence for one community, through `through` (the calculation cutoff), and the classification. */
// notBefore (Ed 2026-12-03: "The Columbia and Edward Jones accounts do not receive homeowner payments. Their missing
// statements are irrelevant to homeowner balance cutoffs and interest processing"): the first day of trustEd's books.
// Evidence older than that (an account the association used before the conversion) does not make an account receive
// homeowner payments now. Ignored when it is after the period end (the conversion month keeps the full lookback).
async function receivingAccounts(supabase, { community_id, through, lookbackDays = 365, notBefore = null }) {
  const must = (r, w) => { if (r.error) throw new Error(`${w}: ${r.error.message}`); return r.data; };
  const to = day(through); const back = addDays(to, -Number(lookbackDays || 365));
  const from = notBefore && day(notBefore) <= to && day(notBefore) > back ? day(notBefore) : back;
  const accounts = must(await supabase.from('bank_accounts').select('id, account_nickname, account_last4, account_type, gl_account_number, is_active').eq('community_id', community_id).limit(200), 'bank accounts');
  if (!accounts.length) return { required: [], excluded: [], from, through: to };
  const ids = accounts.map((a) => a.id);
  // statements
  const imps = must(await supabase.from('bank_statement_imports').select('id, bank_account_id').in('bank_account_id', ids).eq('status', 'completed').gte('statement_period_end', from).lte('statement_period_start', to).limit(1000), 'statement imports');
  const acctOfImp = new Map(imps.map((i) => [i.id, i.bank_account_id]));
  const statementLines = [];
  for (let i = 0; i < imps.length; i += 50) {
    const rows = await fetchAllQuery(() => supabase.from('bank_statement_transactions').select('id, bank_statement_import_id, posting_date, amount_cents, description')
      .in('bank_statement_import_id', imps.slice(i, i + 50).map((x) => x.id)).gt('amount_cents', 0).gte('posting_date', from).lte('posting_date', to));
    for (const r of rows) statementLines.push({ bank_account_id: acctOfImp.get(r.bank_statement_import_id), posting_date: r.posting_date, amount_cents: r.amount_cents, description: r.description });
  }
  // GL: homeowner receipts whose entry debits a bank account's cash GL
  const nums = [...new Set(accounts.map((a) => a.gl_account_number).filter(Boolean).map(String))];
  const coa = nums.length ? must(await supabase.from('chart_of_accounts').select('id, account_number').eq('community_id', community_id).in('account_number', nums), 'cash accounts') : [];
  const bankOfCoa = new Map(); for (const c of coa) bankOfCoa.set(c.id, accounts.filter((a) => String(a.gl_account_number) === String(c.account_number)).map((a) => a.id));
  const receipts = await fetchAllQuery(() => supabase.from('homeowner_transactions').select('id, journal_entry_id, transaction_date')
    .eq('community_id', community_id).lt('amount_cents', 0).eq('txn_type', 'payment').not('journal_entry_id', 'is', null).gte('transaction_date', from).lte('transaction_date', to));
  const jeDate = new Map(receipts.map((r) => [r.journal_entry_id, r.transaction_date]));
  const jes = [...jeDate.keys()]; const glAgg = new Map();
  for (let i = 0; i < jes.length && coa.length; i += 100) {
    const lines = must(await supabase.from('journal_entry_lines').select('journal_entry_id, account_id, debit_cents').in('journal_entry_id', jes.slice(i, i + 100)).in('account_id', coa.map((c) => c.id)).gt('debit_cents', 0).limit(5000), 'receipt lines');
    for (const l of lines) for (const bid of bankOfCoa.get(l.account_id) || []) { const k = bid; const x = glAgg.get(k) || { bank_account_id: bid, count: 0, posting_date: null }; x.count++; const d = day(jeDate.get(l.journal_entry_id)); if (!x.posting_date || d > x.posting_date) x.posting_date = d; glAgg.set(k, x); }
  }
  const registerDeposits = await fetchAllQuery(() => supabase.from('bank_rec_deposits').select('id, account_last4, deposit_date, amount_cents').eq('community_id', community_id).gt('amount_cents', 0).gte('deposit_date', from).lte('deposit_date', to));
  return { ...classify(accounts, { statementLines, glReceipts: [...glAgg.values()], registerDeposits }, { from, through: to }), from, through: to };
}

module.exports = { classify, receivingAccounts, CHANNEL_RE };
