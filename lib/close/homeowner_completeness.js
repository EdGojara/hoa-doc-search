// ============================================================================
// lib/close/homeowner_completeness.js  (Ed 2026-11-30: DATA-01 under native books)
// ----------------------------------------------------------------------------
// DATA-01 asked for an external homeowner billing/receipt feed (a Vantaca ledger
// import dated through the month end). Since each association's GL cutover trustEd
// keeps the books itself (communities.books_of_record = 'trusted'), so there is no
// feed to load: the control must instead prove that the month's homeowner charges
// and receipts are COMPLETE in trustEd's own records.
//
//   charges   every assessment recognition scheduled for the month is posted
//             (deferred assessment schedules), or assessment revenue / an assessment
//             billing entry is posted in the month; the late-fee run where a
//             board-approved billing policy charges late fees. Delinquent interest
//             is CUT-02's (referenced, not duplicated).
//   receipts  every homeowner payment the processor's payout contents list
//             (bank_rec_payouts) and every check in the deposit register
//             (bank_rec_deposits) is recorded as an owner receipt (its receipt
//             identity, homeowner_receipt_identities, or the exact owner-ledger
//             row: account, amount, payment date) or explicitly classified to the
//             unidentified-receipts account (role unidentified_receipts, e.g. 2420);
//             no deposit on the month's bank reconciliations is unrecorded.
//   ties      the owner ledger tying GL receivable / prepaid is AR-01/02/04/05.
//
// gather() reads; evaluate() is PURE (the close checklist is deterministic).
// ============================================================================
const { fetchAll, fetchAllQuery } = require('../db/fetch_all');

const must = (r, what) => { if (r.error) { const e = new Error(`${what}: ${r.error.message}`); e.code = r.error.code; throw e; } return r.data; };
const day = (d) => String(d || '').slice(0, 10);
const addDays = (d, n) => { const x = new Date(`${day(d)}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const days = (a, b) => Math.abs(new Date(day(a)) - new Date(day(b))) / 864e5;
const PAYMENT_DAYS = 3;      // a payout line's payment date vs the owner receipt's date
const CHECK_DAYS = 21;       // a register check is recorded on or before its deposit date, within this window
const UNIDENTIFIED_DAYS = 5;

// Native when the books are kept in trustEd and the month is on or after the GL cutover. An explicit
// close_source_requirements row (homeowner_feed config.mode) still wins: 'import' keeps the feed test.
function modeFor(community, per, requirement) {
  const explicit = requirement && requirement.config && requirement.config.mode;
  if (explicit === 'native' || explicit === 'import') return explicit;
  const cut = community && community.gl_cutover_date ? day(community.gl_cutover_date) : null;
  const books = community ? (community.books_of_record || 'trusted') : null;
  return books === 'trusted' && cut && day(per.period_end) >= cut ? 'native' : 'import';
}

// PURE. Match each processor payment and register check to the owner receipt (identity first, then the exact
// owner-ledger row), else to an unidentified-receipts credit. Each receipt row / credit is claimed once.
function matchReceipts({ payouts = [], checks = [], ownerReceipts = [], identities = [], unidentifiedCredits = [] }) {
  const usedRow = new Set(); const usedCredit = new Set();
  const byPayoutRef = new Map(identities.map((i) => [String(i.source_reference), i]));
  const result = (x, how, ref) => ({ ...x, matched: how, matched_ref: ref || null });
  const unid = (amt, date) => {
    const c = unidentifiedCredits.filter((u) => !usedCredit.has(u.id) && Number(u.amount_cents) === amt && days(u.posting_date, date) <= UNIDENTIFIED_DAYS)
      .sort((a, b) => days(a.posting_date, date) - days(b.posting_date, date))[0];
    if (c) usedCredit.add(c.id);
    return c || null;
  };
  const out = { payouts: [], checks: [] };
  for (const p of [...payouts].sort((a, b) => day(a.trxn_date).localeCompare(day(b.trxn_date)) || String(a.id).localeCompare(String(b.id)))) {
    const amt = Number(p.amount_cents);
    const idn = byPayoutRef.get(`vantaca_payout:${p.id}`);
    if (idn && idn.homeowner_transaction_id) { usedRow.add(idn.homeowner_transaction_id); out.payouts.push(result(p, 'identity', idn.homeowner_transaction_id)); continue; }
    const acct = String(p.account_ref || '');
    const rows = ownerReceipts.filter((r) => !usedRow.has(r.id) && -Number(r.amount_cents) === amt && days(r.transaction_date, p.trxn_date || p.payout_date) <= PAYMENT_DAYS
      && (!acct || String(r.vantaca_account_id || '') === acct || String(r.trusted_account_number || '') === acct))
      .sort((a, b) => days(a.transaction_date, p.trxn_date) - days(b.transaction_date, p.trxn_date) || String(a.id).localeCompare(String(b.id)));
    if (rows.length) { usedRow.add(rows[0].id); out.payouts.push(result(p, 'owner_receipt', rows[0].id)); continue; }
    const u = unid(amt, p.payout_date || p.trxn_date);
    out.payouts.push(u ? result(p, 'unidentified', u.reference) : result(p, null));
  }
  for (const c of [...checks].sort((a, b) => day(a.deposit_date).localeCompare(day(b.deposit_date)) || String(a.id).localeCompare(String(b.id)))) {
    const amt = Number(c.amount_cents); const chk = String(c.check_number || '').replace(/^0+/, '');
    const rows = ownerReceipts.filter((r) => !usedRow.has(r.id) && -Number(r.amount_cents) === amt && day(r.transaction_date) <= day(c.deposit_date) && days(r.transaction_date, c.deposit_date) <= CHECK_DAYS)
      .sort((a, b) => (chk ? (String(b.description || '').includes(chk) - String(a.description || '').includes(chk)) : 0) || days(a.transaction_date, c.deposit_date) - days(b.transaction_date, c.deposit_date) || String(a.id).localeCompare(String(b.id)));
    if (rows.length) { usedRow.add(rows[0].id); out.checks.push(result(c, 'owner_receipt', rows[0].id)); continue; }
    const u = unid(amt, c.deposit_date);
    out.checks.push(u ? result(c, 'unidentified', u.reference) : result(c, null));
  }
  return out;
}

async function gather(supabase, cid, per, { community, requirement, batches = [] } = {}) {
  const mode = modeFor(community, per, requirement);
  if (mode !== 'native') return { mode };
  const start = day(per.period_start); const end = day(per.period_end); const month = start;
  const tbd = require('../accounting/trial_balance_detail');
  const { isOpeningLine } = require('../accounting/statement_periods');

  // ---- charges: assessments
  const coa = await fetchAll(supabase, 'chart_of_accounts', { select: 'id, account_number, account_name, account_type', filters: { community_id: cid } });
  const assessmentRev = coa.filter((a) => a.account_type === 'revenue' && /assessment/i.test(a.account_name || ''));
  const revIds = new Set(assessmentRev.map((a) => a.id));
  let revenue = 0;
  for (let i = 0; i < assessmentRev.length; i += 100) {
    const lines = await fetchAllQuery(() => supabase.from('journal_entry_lines')
      .select('id, account_id, debit_cents, credit_cents, journal_entries!inner(community_id, posting_date, status, void_reversal_je_id, source_module, reference)')
      .in('account_id', assessmentRev.slice(i, i + 100).map((a) => a.id)).eq('journal_entries.community_id', cid)
      .gte('journal_entries.posting_date', start).lte('journal_entries.posting_date', end));
    for (const l of lines) { if (!tbd.counted(tbd.flatten(l)) || isOpeningLine(l)) continue; revenue += Number(l.credit_cents || 0) - Number(l.debit_cents || 0); }
  }
  const billing = must(await supabase.from('journal_entries').select('id, reference').eq('community_id', cid).eq('source_module', 'assessment_billing')
    .eq('status', 'posted').gte('posting_date', start).lte('posting_date', end).limit(500), 'assessment billing entries');
  const sched = (await fetchAll(supabase, 'recognition_schedules', { select: 'id, description, schedule_type, status, recognition_account_id', filters: { community_id: cid } }))
    .filter((s) => s.schedule_type === 'deferred_revenue' && ['active', 'fully_recognized'].includes(s.status) && (revIds.has(s.recognition_account_id) || /assessment/i.test(s.description || '')));
  const schedules = [];
  for (const s of sched) {
    const periods = await fetchAll(supabase, 'recognition_schedule_periods', { select: 'period_month, scheduled_cents', filters: { schedule_id: s.id } });
    const scheduled = periods.filter((p) => day(p.period_month) === month).reduce((t, p) => t + Number(p.scheduled_cents || 0), 0);
    if (!scheduled) continue;
    const postings = await fetchAll(supabase, 'recognition_postings', { select: 'period_month, amount_cents, kind, reversed_by_posting_id', filters: { schedule_id: s.id } });
    const posted = postings.filter((p) => p.kind === 'recognition' && !p.reversed_by_posting_id && day(p.period_month) === month).reduce((t, p) => t + Number(p.amount_cents || 0), 0);
    schedules.push({ id: s.id, description: s.description, scheduled_cents: scheduled, posted_cents: posted });
  }

  // ---- charges: late fees (only where a board-approved billing policy charges them)
  const pol = must(await supabase.from('community_billing_policies').select('id, effective_start_date, effective_end_date, late_fee_amount_cents, approved_by_board_at')
    .eq('community_id', cid).lte('effective_start_date', end).limit(20), 'community_billing_policies')
    .filter((p) => !p.effective_end_date || day(p.effective_end_date) >= start).sort((a, b) => day(b.effective_start_date).localeCompare(day(a.effective_start_date)))[0] || null;
  let lateFee = { enabled: false, policy: !!pol, approved: !!(pol && pol.approved_by_board_at), amount_cents: pol ? Number(pol.late_fee_amount_cents || 0) : 0, run: null };
  if (pol && pol.approved_by_board_at && Number(pol.late_fee_amount_cents || 0) > 0) {
    const ref = `JE-${month.slice(0, 7)}-FEES`;
    const runs = must(await supabase.from('journal_entries').select('id, reference, status').eq('community_id', cid).ilike('reference', `${ref}%`), 'late-fee runs');
    const live = runs.find((j) => j.status === 'posted') || null;
    lateFee = { ...lateFee, enabled: true, run: live ? { reference: live.reference, status: live.status } : null };
  }

  // ---- receipts
  const committed = new Set(batches.filter((b) => b.status === 'committed').map((b) => b.id));
  const lo = addDays(start, -CHECK_DAYS); const hi = addDays(end, 10);
  const rows = await fetchAllQuery(() => supabase.from('homeowner_transactions')
    .select('id, source_batch_id, journal_entry_id, vantaca_account_id, trusted_account_number, transaction_date, amount_cents, description, txn_type')
    .eq('community_id', cid).eq('txn_type', 'payment').lt('amount_cents', 0).gte('transaction_date', lo).lte('transaction_date', hi));
  const ownerReceipts = rows.filter((r) => (r.source_batch_id && committed.has(r.source_batch_id)) || (!r.source_batch_id && r.journal_entry_id));
  const identities = await fetchAllQuery(() => supabase.from('homeowner_receipt_identities').select('id, source_system, source_reference, payment_date, amount_cents, homeowner_transaction_id')
    .eq('community_id', cid).gte('payment_date', lo).lte('payment_date', hi));
  const payouts = (await fetchAllQuery(() => supabase.from('bank_rec_payouts').select('id, trxn_date, payout_date, account_ref, kind, txn_type, amount_cents')
    .eq('community_id', cid).gte('trxn_date', start).lte('trxn_date', end)))
    .filter((p) => Number(p.amount_cents) > 0 && /payment/i.test(String(p.txn_type || 'payment')));
  const checks = (await fetchAllQuery(() => supabase.from('bank_rec_deposits').select('id, account_last4, deposit_date, description, check_number, amount_cents')
    .eq('community_id', cid).gte('deposit_date', start).lte('deposit_date', end))).filter((d) => Number(d.amount_cents) > 0);
  const role = must(await supabase.from('community_account_roles').select('account_id').eq('community_id', cid).eq('role', 'unidentified_receipts').limit(5), 'unidentified receipts role');
  let unidentifiedCredits = []; let unidentifiedBalance = null;
  if (role.length) {
    const ids = role.map((r) => r.account_id).filter(Boolean);
    const lines = await fetchAllQuery(() => supabase.from('journal_entry_lines')
      .select('id, account_id, debit_cents, credit_cents, journal_entries!inner(community_id, posting_date, status, void_reversal_je_id, reference)')
      .in('account_id', ids).eq('journal_entries.community_id', cid).lte('journal_entries.posting_date', hi));
    const counted = lines.filter((l) => tbd.counted(tbd.flatten(l)));
    unidentifiedCredits = counted.filter((l) => Number(l.credit_cents || 0) > 0 && day(l.journal_entries.posting_date) >= lo)
      .map((l) => ({ id: l.id, amount_cents: Number(l.credit_cents), posting_date: day(l.journal_entries.posting_date), reference: l.journal_entries.reference }));
    unidentifiedBalance = counted.filter((l) => day(l.journal_entries.posting_date) <= end).reduce((t, l) => t + Number(l.credit_cents || 0) - Number(l.debit_cents || 0), 0);
  }
  const matched = matchReceipts({ payouts, checks, ownerReceipts, identities, unidentifiedCredits });

  // ---- bank side: deposits the month's stored reconciliations list as not in the GL (bank_only inflows). A stored
  // reconciliation can be stale, so each is re-checked against the GL as it stands: a counted debit of the same amount
  // on that account's cash GL account within BANK_DAYS means it has been recorded since (rerun the reconciliation, CASH-01).
  const BANK_DAYS = 5;
  const recs = must(await supabase.from('bank_reconciliations').select('id, bank_account_id, period_end').eq('community_id', cid)
    .gte('period_end', start).lte('period_end', end).limit(200), 'bank reconciliations');
  const bankUnrecorded = [];
  if (recs.length) {
    const items = [];
    for (let i = 0; i < recs.length; i += 100) items.push(...await fetchAllQuery(() => supabase.from('bank_reconciliation_items').select('id, reconciliation_id, category, amount_cents, date_ref, description')
      .in('reconciliation_id', recs.slice(i, i + 100).map((r) => r.id)).eq('category', 'bank_only').gt('amount_cents', 0)));
    if (items.length) {
      const accts = must(await supabase.from('bank_accounts').select('id, gl_account_number').eq('community_id', cid).limit(200), 'bank accounts');
      const glNo = Object.fromEntries(accts.map((a) => [a.id, a.gl_account_number]));
      const cashIds = coa.filter((a) => accts.some((b) => b.gl_account_number === a.account_number)).map((a) => a.id);
      const cashLines = [];
      for (let i = 0; i < cashIds.length; i += 100) cashLines.push(...await fetchAllQuery(() => supabase.from('journal_entry_lines')
        .select('id, account_id, debit_cents, credit_cents, journal_entries!inner(community_id, posting_date, status, void_reversal_je_id, reference)')
        .in('account_id', cashIds.slice(i, i + 100)).eq('journal_entries.community_id', cid).gt('debit_cents', 0)
        .gte('journal_entries.posting_date', addDays(start, -62)).lte('journal_entries.posting_date', addDays(end, BANK_DAYS))));
      const numOf = Object.fromEntries(coa.map((a) => [a.id, a.account_number]));
      const usable = cashLines.filter((l) => tbd.counted(tbd.flatten(l)));
      const used = new Set(); const recById = Object.fromEntries(recs.map((r) => [r.id, r]));
      const seen = new Set();
      for (const it of items.sort((a, b) => day(a.date_ref).localeCompare(day(b.date_ref)) || String(a.id).localeCompare(String(b.id)))) {
        const r = recById[it.reconciliation_id]; const key = `${r.bank_account_id}|${day(it.date_ref)}|${it.amount_cents}|${it.description || ''}`;
        if (seen.has(key)) continue; seen.add(key);
        const hit = usable.find((l) => !used.has(l.id) && numOf[l.account_id] === glNo[r.bank_account_id] && Number(l.debit_cents) === Number(it.amount_cents)
          && days(l.journal_entries.posting_date, it.date_ref) <= BANK_DAYS);
        if (hit) used.add(hit.id);
        bankUnrecorded.push({ id: it.id, date: day(it.date_ref), amount_cents: Number(it.amount_cents), description: it.description || null, recorded_since: hit ? hit.journal_entries.reference : null });
      }
    }
  }
  const inMonth = ownerReceipts.filter((r) => day(r.transaction_date) >= start && day(r.transaction_date) <= end);
  const withIdentity = new Set(identities.map((i) => i.homeowner_transaction_id));
  return {
    mode,
    charges: { assessment_revenue_cents: revenue, billing_entries: billing.map((b) => b.reference), schedules, late_fee: lateFee },
    receipts: {
      owner_receipts: inMonth.length, owner_receipt_cents: -inMonth.reduce((t, r) => t + Number(r.amount_cents), 0),
      with_identity: inMonth.filter((r) => withIdentity.has(r.id)).length,
      payouts: matched.payouts.map((p) => ({ id: p.id, trxn_date: day(p.trxn_date), payout_date: day(p.payout_date), account_ref: p.account_ref || null, amount_cents: Number(p.amount_cents), matched: p.matched, matched_ref: p.matched_ref })),
      checks: matched.checks.map((c) => ({ id: c.id, deposit_date: day(c.deposit_date), check_number: c.check_number || null, amount_cents: Number(c.amount_cents), matched: c.matched, matched_ref: c.matched_ref })),
      unidentified_balance_cents: unidentifiedBalance, unidentified_configured: role.length > 0,
      bank_unrecorded: bankUnrecorded,
    },
  };
}

module.exports = { gather, matchReceipts, modeFor };
