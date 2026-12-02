// ============================================================================
// lib/close/gather.js  (Ed 2026-10-09: month-end close, PR A)
// ----------------------------------------------------------------------------
// Reads, from the books, everything the checklist (lib/close/controls.js)
// evaluates. Read-only. Reuses the platform's existing single sources rather
// than re-deriving them:
//   ledger integrity + fingerprint  close_ledger_facts()  (migration 502, SQL)
//   AR tie to 1300 / 2400           computeArAging        (api/gl.js, PR #98)
//   open AP as of a date            loadOpenApAsOf        (lib/accounting/ap_as_of.js)
//   recognition due vs posted       recognitionStatus     (lib/accounting/recognition_schedule.js)
//   onboarding gate                 canProduceBoardFinancials (lib/community/lifecycle.js)
//   counted-entry rule              trial_balance_detail.counted (je_status.js)
//   recurring expense completeness  gatherRecurringExpenses (lib/close/recurring_expense.js)
// Every query destructures `error` and throws: a failed read must never look
// like "nothing found" (CLAUDE.md).
// ============================================================================
const { fetchAll, fetchAllQuery } = require('../db/fetch_all');

const must = (r, what) => { if (r.error) { const e = new Error(`${what}: ${r.error.message}`); e.code = r.error.code; throw e; } return r.data; };
const monthStart = (iso) => `${String(iso).slice(0, 7)}-01`;
const addMonths = (iso, n) => { const d = new Date(`${monthStart(iso)}T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + n); return d.toISOString().slice(0, 10); };
const lastDay = (iso) => { const d = new Date(`${monthStart(iso)}T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + 1); d.setUTCDate(0); return d.toISOString().slice(0, 10); };

// GL balance (debit-positive) of every account with this number, counted entries
// dated on/before asOf. null when the community has no such account.
async function glBalanceAsOf(supabase, cid, accountNumber, asOf) {
  const tbd = require('../accounting/trial_balance_detail');
  const accts = must(await supabase.from('chart_of_accounts').select('id').eq('community_id', cid).eq('account_number', accountNumber), 'chart_of_accounts');
  if (!accts.length) return null;
  let bal = 0;
  for (const a of accts) {
    for (const l of await tbd.loadAccountLines(supabase, cid, a.id)) {
      const x = tbd.flatten(l);
      if (!tbd.counted(x) || String(x.posting_date || '').slice(0, 10) > asOf) continue;
      bal += Number(x.debit_cents || 0) - Number(x.credit_cents || 0);
    }
  }
  return bal;
}

// Counted lines of the community dated in [from, to] for the given account ids.
async function linesInRange(supabase, cid, accountIds, from, to) {
  const tbd = require('../accounting/trial_balance_detail');
  const out = [];
  for (let i = 0; i < accountIds.length; i += 100) {
    const chunk = accountIds.slice(i, i + 100);
    out.push(...await fetchAllQuery(() => supabase.from('journal_entry_lines')
      .select('id, account_id, debit_cents, credit_cents, journal_entries!inner(community_id, posting_date, status, void_reversal_je_id, source_module)')
      .in('account_id', chunk).eq('journal_entries.community_id', cid)
      .gte('journal_entries.posting_date', from).lte('journal_entries.posting_date', to)));
  }
  return out.filter((l) => tbd.counted(tbd.flatten(l)));
}

async function gatherBank(supabase, cid, per) {
  const accounts = await fetchAll(supabase, 'bank_accounts', { select: 'id, account_nickname, bank_name, account_last4, account_type, gl_account_number, is_active', filters: { community_id: cid } });
  const statements = await fetchAllQuery(() => supabase.from('bank_statement_imports')
    .select('id, bank_account_id, statement_period_start, statement_period_end, status').eq('community_id', cid).eq('status', 'completed')
    .gte('statement_period_end', per.period_start).lte('statement_period_end', per.period_end));
  const recs = await fetchAllQuery(() => supabase.from('bank_reconciliations')
    .select('id, bank_account_id, period_start, period_end, status, difference_cents, gl_ending_balance_cents, bank_ending_balance_cents, outstanding_checks_total_cents, deposits_in_transit_total_cents, prepared_at, updated_at')
    .eq('community_id', cid).gte('period_end', per.period_start).lte('period_end', per.period_end));
  // Reconciled / Unreconciled / Stale on each (Ed 2026-11-21): the close checks the standing, not the stored status.
  await require('../banking/rec_standing').withStandings(supabase, recs);
  const recIds = recs.map((r) => r.id);
  const recItems = [];
  for (let i = 0; i < recIds.length; i += 100) {
    recItems.push(...await fetchAllQuery(() => supabase.from('bank_reconciliation_items')
      .select('id, reconciliation_id, category, amount_cents, date_ref, description, check_number').in('reconciliation_id', recIds.slice(i, i + 100))));
  }
  const glBalances = {};
  for (const n of [...new Set(accounts.filter((a) => a.is_active !== false && a.gl_account_number).map((a) => a.gl_account_number))]) {
    glBalances[n] = await glBalanceAsOf(supabase, cid, n, per.period_end);
  }
  return { accounts, statements, recs, rec_items: recItems, gl_balances: glBalances };
}

// AR / prepaid / former owners on the DATED invariant (Ed 2026-11-28, lib/accounting/subledger_control): GL as of
// the period end vs owners' positions as of the period end, dated by tenure as of that date, plus the
// transaction-level detail. Replaces the comparison of month-end GL with TODAY's former-owner balances
// (an undated view, current / former by today's tenure), which reported false differences.
async function gatherAr(supabase, cid, per) {
  try {
    const SC = require('../accounting/subledger_control');
    const inv = await SC.invariant(supabase, cid, per.period_end, { apInvoices: false });
    if (inv && (inv.ar.accounts.length || inv.prepaid.accounts.length)) return { as_of: inv.as_of, invariant: inv, summary: SC.summarize(inv) };
  } catch (e) {
    return { error: e.message };
  }
  try {
    const gl = require('../../api/gl');
    const a = await gl.computeArAging(cid, per.period_end);
    // Former owners' credits sit in 2400, or in 2410 Refunds Payable where the
    // conversion routed them (lib/onboarding/snapshot.js), so owner credit detail
    // ties to 2400 + 2410 together (Canyon Gate 9/30: 7,432.61 + 4,707.28 =
    // 9,189.05 + 2,950.84). The per-account split is PR A2.
    const former = a.former_owner_ledger || [];
    const g2410 = await glBalanceAsOf(supabase, cid, '2410', per.period_end);
    return { as_of: a.as_of, reconciliation: a.reconciliation, aging_total_cents: a.summary && a.summary.total_cents, ar_source: a.ar_source,
      former_credit_cents: former.filter((r) => Number(r.balance_cents) < 0).reduce((x, r) => x - Number(r.balance_cents), 0),
      former_credit_count: former.filter((r) => Number(r.balance_cents) < 0).length,
      gl_2410_cents: g2410 == null ? null : -g2410 };
  } catch (e) {
    return { error: e.message };
  }
}

// Payment controls for the month (Ed 2026-12-01, migration 622; close control AP-06, report only): the payments dated
// in the month, their bills and the bills' release records. A failed read is reported, never "nothing found".
async function gatherPaymentControls(supabase, cid, per) {
  try {
    const { fetchAllQuery } = require('../db/fetch_all');
    const payments = await fetchAllQuery(() => supabase.from('ap_payments').select('*').eq('community_id', cid)
      .gte('payment_date', String(per.period_start).slice(0, 10)).lte('payment_date', String(per.period_end).slice(0, 10)).order('id'));
    const ids = payments.map((p) => p.id);
    const apps = [];
    for (let i = 0; i < ids.length; i += 150) apps.push(...must(await supabase.from('ap_payment_applications').select('payment_id, invoice_id').in('payment_id', ids.slice(i, i + 150)), 'ap_payment_applications'));
    const invIds = [...new Set(apps.map((a) => a.invoice_id).filter(Boolean))];
    const invoices = []; const approvals = [];
    for (let i = 0; i < invIds.length; i += 150) {
      const chunk = invIds.slice(i, i + 150);
      invoices.push(...must(await supabase.from('ap_invoices').select('id, vendor_invoice_number, approved_at, approved_by_user_id, status').in('id', chunk), 'ap_invoices (payments)'));
      approvals.push(...await require('../ap/payment_controls').releaseRecords(supabase, chunk));
    }
    return require('../ap/payment_controls').paymentFindings({ payments, apps, invoices, approvals });
  } catch (e) {
    console.warn('[close] payment controls read failed', { community_id: cid, period: per.id, error: e.message });
    return { error: e.message };
  }
}

async function gatherAp(supabase, cid, per) {
  const { loadOpenApAsOf } = require('../accounting/ap_as_of');
  const openRows = await loadOpenApAsOf(supabase, cid, per.period_end);
  let apNo = null; let glAp = null;
  for (const n of ['20100', '2000']) {
    const b = await glBalanceAsOf(supabase, cid, n, per.period_end);
    if (b != null) { apNo = n; glAp = -b; break; }
  }
  const held = must(await supabase.from('ap_invoices')
    .select('id, vendor_invoice_number, invoice_date, total_cents, status, needs_review, vendors:vendor_id(name)')
    .eq('community_id', cid).lte('invoice_date', per.period_end)
    .or('status.in.(on_hold,disputed),and(needs_review.eq.true,status.not.in.(voided,paid))').order('invoice_date').limit(500), 'ap_invoices held');
  // a voided bill whose accrual is still live (Ed 2026-11-30): read only, listed for Kat (AP-05), never repaired here
  const voidedLive = await require('../ap/voided_live_postings').findVoidedBillsWithLivePostings(supabase, cid);
  const paymentControls = await gatherPaymentControls(supabase, cid, per);
  return { open_rows: openRows, gl_ap_cents: glAp, ap_account_number: apNo, voided_live: voidedLive, payment_controls: paymentControls,
    held: held.map((h) => ({ ...h, vendor: h.vendors && h.vendors.name, status: h.needs_review && !['on_hold', 'disputed'].includes(h.status) ? 'needs_review' : h.status })) };
}

async function gatherRecognition(supabase, cid, per) {
  const { recognitionStatus } = require('../accounting/recognition_schedule');
  const { isPrepaidAccount } = require('../accounting/prepaid_amortization');
  const schedules = await fetchAll(supabase, 'recognition_schedules', { select: 'id, description, schedule_type, balance_account_number, recognize_amount_cents, status, source_journal_entry_id', filters: { community_id: cid } });
  const active = schedules.filter((s) => s.status === 'active');
  const out = [];
  for (const s of active) {
    const periods = await fetchAll(supabase, 'recognition_schedule_periods', { select: 'period_month, scheduled_cents', filters: { schedule_id: s.id } });
    const postings = await fetchAll(supabase, 'recognition_postings', { select: 'period_month, amount_cents, kind, reversed_by_posting_id', filters: { schedule_id: s.id } });
    const status = recognitionStatus({ total_cents: s.recognize_amount_cents, periods,
      postings: postings.map((p) => ({ ...p, reversed: !!p.reversed_by_posting_id })), as_of_month: monthStart(per.period_end) });
    out.push({ ...s, status });
  }
  // What the schedules still had to recognize AT PERIOD END, per balance account (Ed
  // 2026-10-13): a schedule that finished after the month (fully_recognized now) still
  // covered its balance then. DATA-03 compares this to the GL balance, so one schedule on
  // an account can never vouch for an unrelated, unscheduled amount in the same account.
  const asOf = monthStart(per.period_end);
  const end = String(per.period_end).slice(0, 10);
  const coverage = {};
  // Backing is measured AS OF the period end, the same way PPD-01 measures a schedule (Ed 2026-11-29): a schedule
  // whose ledger lines carry it (gl_subledger_details, migration 609) backs exactly what those lines, dated on or
  // before the period end, put into its balance account and took out again. A schedule therefore never backs a
  // premium or deferral that is not on the books yet (LOPF 7/31: a 9/1 policy schedule read as $6,113.68 of backing
  // for a $0.00 balance). Whether a draft schedule may hold its balance is PPD-02's control, not DATA-03's.
  const tbd = require('../accounting/trial_balance_detail');
  const sIds = schedules.map((x) => x.id);
  const det = [];
  for (let i = 0; i < sIds.length; i += 100) det.push(...await fetchAllQuery(() => supabase.from('gl_subledger_details').select('id, recognition_schedule_id, journal_entry_id, amount_cents').eq('community_id', cid).in('recognition_schedule_id', sIds.slice(i, i + 100))));
  const detJe = [...new Set(det.map((x) => x.journal_entry_id).filter(Boolean))];
  const detJeById = {};
  for (let i = 0; i < detJe.length; i += 100) for (const j of must(await supabase.from('journal_entries').select('id, posting_date, status, void_reversal_je_id').in('id', detJe.slice(i, i + 100)), 'schedule ledger entries')) detJeById[j.id] = j;
  const ledgerBacked = new Set(det.map((x) => x.recognition_schedule_id));
  const ledgerBalance = {};
  for (const x of det) { const j = detJeById[x.journal_entry_id]; if (!tbd.counted(j) || String(j.posting_date).slice(0, 10) > end) continue; ledgerBalance[x.recognition_schedule_id] = (ledgerBalance[x.recognition_schedule_id] || 0) + Number(x.amount_cents || 0); }
  for (const s of schedules.filter((x) => ledgerBacked.has(x.id) && x.status !== 'cancelled')) {
    const sign = s.schedule_type === 'deferred_revenue' ? -1 : 1;   // details are debit-positive; coverage is in the balance's normal sign
    coverage[s.balance_account_number] = (coverage[s.balance_account_number] || 0) + sign * (ledgerBalance[s.id] || 0);
  }
  // A schedule with no ledger detail: its total less what it recognized through the month, once the entry that created
  // the balance is on the books (a cutoff deferral dated 9/30 does not cover August's prepaid).
  const srcIds = schedules.map((x) => x.source_journal_entry_id).filter(Boolean);
  const srcDate = {};
  for (let i = 0; i < srcIds.length; i += 100) for (const j of must(await supabase.from('journal_entries').select('id, posting_date').in('id', srcIds.slice(i, i + 100)), 'schedule source entries')) srcDate[j.id] = String(j.posting_date).slice(0, 10);
  for (const s of schedules.filter((x) => !ledgerBacked.has(x.id) && ['active', 'fully_recognized'].includes(x.status) && !(x.source_journal_entry_id && srcDate[x.source_journal_entry_id] > per.period_end))) {
    const postings = await fetchAll(supabase, 'recognition_postings', { select: 'period_month, amount_cents, kind, reversed_by_posting_id', filters: { schedule_id: s.id } });
    const done = postings.filter((p) => p.kind === 'recognition' && !p.reversed_by_posting_id && String(p.period_month).slice(0, 10) <= asOf).reduce((t, p) => t + Number(p.amount_cents || 0), 0);
    coverage[s.balance_account_number] = (coverage[s.balance_account_number] || 0) + Number(s.recognize_amount_cents || 0) - done;
  }
  // Balance accounts that need a schedule: those any schedule draws down, prepaid
  // assets, and deferred/unearned liabilities. Owner credits (2400) and refunds
  // payable (2410) are homeowner subledgers, tied in AR, not schedules.
  const coa = await fetchAll(supabase, 'chart_of_accounts', { select: 'id, account_number, account_name, account_type, account_subtype, is_active', filters: { community_id: cid } });
  // Cash and cash in transit (Undeposited Funds, Stripe clearing, operating cash, bank and investment accounts) and the
  // homeowner subsidiary-ledger accounts are never deferrals, whatever their name says ("Undeposited" is not a
  // deposit): excluded by the account's role (community_account_roles) and by its being a bank account's GL account.
  const notDeferral = await cashAndSubledgerAccounts(supabase, cid);
  const scheduled = new Set(schedules.map((s) => s.balance_account_number));
  const candidates = coa.filter((a) => a.is_active !== false && !['2400', '2410'].includes(a.account_number) && !notDeferral.ids.has(a.id) && !notDeferral.numbers.has(a.account_number)
    && !/^(cash|bank|cash_equivalents?)$/i.test(String(a.account_subtype || ''))
    && (scheduled.has(a.account_number) || isPrepaidAccount(a) || (a.account_type === 'liability' && /deferred|unearned/i.test(a.account_name || ''))));
  const nums = [...new Set(candidates.map((a) => a.account_number))];
  const balanceAccounts = [];
  for (const n of nums) {
    const a = candidates.find((x) => x.account_number === n);
    const raw = await glBalanceAsOf(supabase, cid, n, per.period_end);
    balanceAccounts.push({ account_number: n, account_name: a.account_name, gl_balance_cents: raw == null ? 0 : (a.account_type === 'asset' ? raw : -raw), scheduled_remaining_cents: coverage[n] || 0,
      has_schedule: active.some((s) => s.balance_account_number === n) });
  }
  return { schedules: out, balance_accounts: balanceAccounts };
}

// Accounts that hold cash, cash in transit or a homeowner subsidiary ledger, by ROLE (community_account_roles) and by
// being a bank / investment account's GL account (bank_accounts.gl_account_number). Never by account number.
const CASH_AND_SUBLEDGER_ROLES = ['operating_cash', 'stripe_clearing', 'undeposited_funds', 'unidentified_receipts', 'homeowner_ar', 'prepaid_assessments'];
async function cashAndSubledgerAccounts(supabase, cid) {
  const roles = must(await supabase.from('community_account_roles').select('role, account_id').eq('community_id', cid).in('role', CASH_AND_SUBLEDGER_ROLES).limit(1000), 'community_account_roles');
  const banks = await fetchAll(supabase, 'bank_accounts', { select: 'id, gl_account_number', filters: { community_id: cid } });
  return { ids: new Set(roles.map((r) => r.account_id).filter(Boolean)), numbers: new Set(banks.map((b) => b.gl_account_number).filter(Boolean)) };
}

async function gatherConversion(supabase, cid) {
  const { canProduceBoardFinancials } = require('../community/lifecycle');
  const gate = await canProduceBoardFinancials(cid);
  const r = await supabase.from('conversion_reconciling_items').select('id, kind, account_number, amount_cents, item_key').eq('community_id', cid).eq('status', 'open').order('id').limit(500);
  let items = [];
  if (r.error) { if (!/does not exist|schema cache/i.test(r.error.message)) throw new Error(`conversion_reconciling_items: ${r.error.message}`); }
  else items = r.data || [];
  return { gate, open_items: items };
}

async function gatherSources(supabase, cid, per, requirements, community = null) {
  // Homeowner charges and receipts. Under native books (communities.books_of_record = 'trusted', the month on or
  // after the GL cutover) DATA-01 checks their completeness in trustEd's own records
  // (lib/close/homeowner_completeness.js); an external ledger import is required only where the books are kept
  // elsewhere, or where close_source_requirements sets homeowner_feed config.mode = 'import'.
  const ht = await supabase.from('homeowner_transactions').select('id', { count: 'exact', head: true }).eq('community_id', cid);
  if (ht.error) throw new Error(`homeowner_transactions: ${ht.error.message}`);
  const batches = await fetchAll(supabase, 'transaction_upload_batches', { select: 'id, period_label, as_of_date, source_format, status, max_transaction_date', filters: { community_id: cid } });
  const hoReq = requirements.find((r) => r.source_key === 'homeowner_feed' && r.required !== false) || null;
  const HC = require('./homeowner_completeness');
  const native = (ht.count || 0) > 0 ? await HC.gather(supabase, cid, per, { community, requirement: hoReq, batches }) : { mode: HC.modeFor(community, per, hoReq) };
  const mode = native.mode;
  // AP feed: bills received but not booked.
  const ex = await fetchAllQuery(() => supabase.from('ap_intake_exceptions')
    .select('id, vendor_name, invoice_number, invoice_date, total_cents, reason, status').eq('community_id', cid).eq('status', 'pending'));
  const apExceptions = ex.filter((x) => !x.invoice_date || String(x.invoice_date) <= per.period_end);
  // Recurring vendors: invoiced in each of the three prior months, none dated in this month.
  const from = addMonths(per.period_start, -3);
  const inv = await fetchAllQuery(() => supabase.from('ap_invoices').select('id, vendor_id, invoice_date, status, vendors:vendor_id(name)')
    .eq('community_id', cid).gte('invoice_date', from).lte('invoice_date', per.period_end));
  const byVendor = {};
  for (const i of inv.filter((x) => x.status !== 'voided')) {
    const v = (byVendor[i.vendor_id] = byVendor[i.vendor_id] || { vendor_id: i.vendor_id, vendor: i.vendors && i.vendors.name, months: new Set() });
    v.months.add(String(i.invoice_date).slice(0, 7));
  }
  const prior = [1, 2, 3].map((k) => addMonths(per.period_start, -k).slice(0, 7));
  const thisM = String(per.period_start).slice(0, 7);
  const recurringGaps = Object.values(byVendor).filter((v) => prior.every((m) => v.months.has(m)) && !v.months.has(thisM))
    .map((v) => ({ vendor_id: v.vendor_id, vendor: v.vendor || 'vendor' })).sort((a, b) => a.vendor.localeCompare(b.vendor));
  const otherEvidence = await fetchAll(supabase, 'period_close_evidence', { select: 'id, requirement_id, document_ref, provided_by, provided_at', filters: { period_id: per.id } });
  return {
    requirements,
    homeowner: { applies: (ht.count || 0) > 0, batches, mode, charges: native.charges || null, receipts: native.receipts || null },
    ap_exceptions: apExceptions, recurring_gaps: recurringGaps, other_evidence: otherEvidence,
  };
}

// Cutoff review (Ed 2026-10-12, the accrual close policy, lib/close/policy.js).
// Bills: the period a cost was INCURRED is its service period (or, with no service
// period, its invoice date). A bill incurred in the month but booked after it (or not
// booked yet) is late-arriving; a bill booked in the month for service entirely after
// it is a prepaid candidate. Interest: the month's delinquent-interest run (Kat's
// accounting_runs). Every Kat run still open for the month carries its proposals.
async function gatherCutoff(supabase, cid, per) {
  const cols = 'id, vendor_id, vendor_invoice_number, invoice_date, service_period_start, service_period_end, total_cents, status, posting_journal_entry_id, received_at, created_at, coded_gl_account_id, vendors:vendor_id(name)';
  const incurred = await fetchAllQuery(() => supabase.from('ap_invoices').select(cols).eq('community_id', cid).neq('status', 'voided')
    .or(`and(service_period_end.gte.${per.period_start},service_period_end.lte.${per.period_end}),and(service_period_end.is.null,invoice_date.gte.${per.period_start},invoice_date.lte.${per.period_end})`));
  const early = await fetchAllQuery(() => supabase.from('ap_invoices').select(cols).eq('community_id', cid).neq('status', 'voided')
    .gt('service_period_start', per.period_end).not('posting_journal_entry_id', 'is', null));
  const jeIds = [...new Set([...incurred, ...early].map((i) => i.posting_journal_entry_id).filter(Boolean))];
  const jeDate = {};
  for (let i = 0; i < jeIds.length; i += 100) {
    for (const j of must(await supabase.from('journal_entries').select('id, posting_date, reference, status').in('id', jeIds.slice(i, i + 100)), 'journal_entries (bills)')) jeDate[j.id] = j;
  }
  const shape = (i) => ({ id: i.id, vendor_id: i.vendor_id || null, vendor: (i.vendors && i.vendors.name) || 'vendor', invoice_number: i.vendor_invoice_number || null, invoice_date: i.invoice_date,
    service_period_start: i.service_period_start, service_period_end: i.service_period_end, total_cents: Number(i.total_cents || 0), status: i.status,
    received: String(i.received_at || i.created_at || '').slice(0, 10) || null, coded_gl_account_id: i.coded_gl_account_id || null,
    posting_date: i.posting_journal_entry_id && jeDate[i.posting_journal_entry_id] ? String(jeDate[i.posting_journal_entry_id].posting_date).slice(0, 10) : null,
    journal_reference: i.posting_journal_entry_id && jeDate[i.posting_journal_entry_id] ? jeDate[i.posting_journal_entry_id].reference : null });
  // A bill already corrected through Kat's cutoff corrections (an accrual or deferral entry
  // posted for it) is resolved, not an open cutoff exception.
  const allIds = [...new Set([...incurred, ...early].map((i) => i.id))];
  const corrected = new Set();
  for (let i = 0; i < allIds.length; i += 50) {
    const refs = allIds.slice(i, i + 50).flatMap((id) => [`cutoff:${id}:accrue`, `cutoff:${id}:defer`]);
    for (const j of must(await supabase.from('journal_entries').select('source_reference, status').eq('community_id', cid).in('source_reference', refs), 'cutoff corrections')) if (j.status === 'posted') corrected.add(String(j.source_reference).split(':')[1]);
  }
  const late = incurred.map(shape).filter((b) => (!b.posting_date || b.posting_date > per.period_end) && !corrected.has(b.id));
  const prepaid = early.map(shape).filter((b) => b.posting_date && b.posting_date >= per.period_start && b.posting_date <= per.period_end && !corrected.has(b.id));

  const autos = await fetchAll(supabase, 'community_accounting_automation', { select: 'process, enabled, settings', filters: { community_id: cid }, orderBy: 'process' });
  const interestAuto = autos.find((a) => a.process === 'interest') || null;
  const runs = must(await supabase.from('accounting_runs').select('id, process, period_month, run_date, status, subject_id, totals, exceptions, preview, held_reason, posted_at, result')
    .eq('community_id', cid).eq('period_month', per.period_start).neq('status', 'superseded').order('id').limit(200), 'accounting_runs');
  const slim = (r) => ({ id: r.id, process: r.process, status: r.status, run_date: r.run_date, subject_id: r.subject_id || null, held_reason: r.held_reason || null,
    totals: r.totals || {}, exceptions: (r.exceptions || []).map((e) => ({ code: e.code, text: e.text, interest_cents: e.interest_cents || null })),
    proposals: r.process === 'bank_reconciliation' ? ((r.preview && r.preview.proposals) || []).map((p) => ({ id: p.id, kind: p.kind, posting_date: p.posting_date, amount_cents: p.amount_cents, description: p.description || null }))
      : r.process === 'cutoff_adjustment' ? [...((r.preview && r.preview.additions) || []), ...((r.preview && r.preview.items) || [])].map((p) => ({ id: p.id, kind: p.kind, posting_date: p.entries ? p.entries[0].posting_date : null, amount_cents: p.amount_cents == null ? null : p.amount_cents, description: p.text || (p.verification && `${p.label}: ${p.verification.text}`) || p.label })) : [],
    recognition_items: r.process === 'recognition' ? ((r.preview && r.preview.items) || []).map((i) => ({ schedule: i.schedule, month: i.month, posting_date: i.posting_date, amount_cents: i.amount_cents })) : [],
    journal_reference: r.result && r.result.journal_reference ? r.result.journal_reference : null });
  const all = runs.map(slim);
  return {
    late_bills: late, prepaid_bills: prepaid,
    interest: { enabled: !!(interestAuto && interestAuto.enabled), settings: (interestAuto && interestAuto.settings) || {}, runs: all.filter((r) => r.process === 'interest') },
    open_runs: all.filter((r) => r.status !== 'posted'),
  };
}

// Interfund: each non-Operating fund's Due To / Due From must mirror Operating's
// accounts for it at period end (lib/accounting/interfund resolves the four accounts).
async function gatherInterfund(supabase, cid, per) {
  const { resolveInterfund } = require('../accounting/interfund');
  const tbd = require('../accounting/trial_balance_detail');
  let resolved;
  try { resolved = await resolveInterfund(supabase, cid); } catch (e) { return { error: e.message }; }
  const funds = await fetchAll(supabase, 'account_funds', { select: 'id, fund_code, fund_name, fund_type, is_active', filters: { community_id: cid } });
  if (!resolved) return { applies: funds.length > 1, pairs: [], unresolved: funds.length > 1 ? funds.filter((f) => f.fund_code !== 'OPR').map((f) => f.fund_code) : [] };
  const bal = async (id) => {
    let b = 0;
    for (const l of await tbd.loadAccountLines(supabase, cid, id)) { const x = tbd.flatten(l); if (!tbd.counted(x) || String(x.posting_date || '').slice(0, 10) > per.period_end) continue; b += Number(x.debit_cents || 0) - Number(x.credit_cents || 0); }
    return b;
  };
  const pairs = [];
  for (const [fundId, m] of Object.entries(resolved.map)) {
    const f = funds.find((x) => x.id === fundId) || {};
    const fundOwes = -(await bal(m.fundDueTo)) - (await bal(m.fundDueFrom));          // fund's view: owes Operating (+) / is owed (-)
    const oprOwed = (await bal(m.oprDueFrom)) + (await bal(m.oprDueTo));               // Operating's view: owed by the fund (+) / owes it (-)
    pairs.push({ fund_code: f.fund_code || null, fund_name: f.fund_name || null, fund_owes_operating_cents: fundOwes, operating_owed_cents: oprOwed });
  }
  const unresolved = funds.filter((f) => f.id !== resolved.oprFundId && f.is_active !== false && !resolved.map[f.id]).map((f) => f.fund_code);
  return { applies: true, pairs, unresolved };
}

// Accrued and prepaid expense subsidiary ledgers (Ed 2026-11-29, migration 609): the dated invariant by account and fund.
// A failed read becomes an ACC-01 BLOCK naming the error, never "ties".
async function gatherExpenseSubledgers(supabase, cid, per) {
  try {
    const X = require('../accounting/expense_subledgers');
    const F = await X.loadFacts(supabase, cid);
    const inv = X.invariant(F, per.period_end);
    const plan = X.historyLinkPlan(F);
    return { invariant: inv, exceptions: plan.exceptions.filter((e) => e.posting_date <= per.period_end), exact_links: plan.links.filter((k) => k.posting_date <= per.period_end).length, summary: X.summarize(inv) };
  } catch (e) {
    console.warn('[close] expense subsidiary ledgers read failed', { community_id: cid, period: per.id, error: e.message });
    return { error: e.message };
  }
}

// Recurring expense completeness (Ed 2026-11-28). A failed read becomes an EXP-01 BLOCK
// naming the error, never "nothing missing".
async function gatherExpenses(supabase, cid, per) {
  try { return await require('./recurring_expense').gatherRecurringExpenses(supabase, cid, per); } catch (e) {
    console.warn('[close] recurring expense review read failed', { community_id: cid, period: per.id, error: e.message });
    return { error: e.message };
  }
}

// The vendor subsidiary ledger for the month (Ed 2026-11-29, lib/accounting/vendor_activity): the rollforward tied
// to AP control and the exceptions. A failed read becomes an AP-03 BLOCK naming the error, never "ties".
async function gatherVendorActivity(supabase, cid, per, community) {
  try {
    const VA = require('../accounting/vendor_activity');
    const cut = community && community.gl_cutover_date ? String(community.gl_cutover_date).slice(0, 10) : null;
    const from = cut && cut > String(per.period_start).slice(0, 10) ? cut : String(per.period_start).slice(0, 10);
    if (from > String(per.period_end).slice(0, 10)) return { before_books: true };
    const r = await VA.vendorActivity(supabase, { communityId: cid, from, to: String(per.period_end).slice(0, 10) });
    return { summary: r.summary, control: r.control && r.control.ending ? { account_number: r.control.account_number, beginning: r.control.beginning, ending: r.control.ending, unexplained_cents: r.control.unexplained_cents, gl_only: (r.control.gl_only_activity || []).slice(0, 20) } : null,
      exceptions: r.exceptions, untied_vendors: r.vendors.filter((v) => !v.rollforward.ties).map((v) => v.vendor), text: VA.summarize(r) };
  } catch (e) {
    console.warn('[close] vendor activity read failed', { community_id: cid, period: per.id, error: e.message });
    return { error: e.message };
  }
}

/** Everything the checklist needs for one community and month. */
async function gatherCloseInput(supabase, cid, periodId, { statementReview = false, limits = {} } = {}) {
  const community = must(await supabase.from('communities').select('id, name, gl_cutover_date, books_of_record, is_demo').eq('id', cid).single(), 'communities');
  const per = must(await supabase.from('accounting_periods').select('id, community_id, fiscal_year, period_number, period_type, period_start, period_end, status').eq('id', periodId).eq('community_id', cid).single(), 'accounting_periods');
  if (per.period_type && per.period_type !== 'monthly') throw Object.assign(new Error('month-end close runs on monthly periods only'), { code: 'not_monthly' });
  const facts = must(await supabase.rpc('close_ledger_facts', { p_community: cid, p_period: periodId }), 'close_ledger_facts');
  const requirements = await fetchAll(supabase, 'close_source_requirements', { select: 'id, source_key, label, required, config, set_reason', filters: { community_id: cid } });
  const [bank, ar, ap, recognition, conversion, sources, cutoff, interfund, expenses, expense_subledgers, vendor_activity] = await Promise.all([
    gatherBank(supabase, cid, per), gatherAr(supabase, cid, per), gatherAp(supabase, cid, per),
    gatherRecognition(supabase, cid, per), gatherConversion(supabase, cid), gatherSources(supabase, cid, per, requirements, community),
    gatherCutoff(supabase, cid, per), gatherInterfund(supabase, cid, per), gatherExpenses(supabase, cid, per), gatherExpenseSubledgers(supabase, cid, per),
    gatherVendorActivity(supabase, cid, per, community),
  ]);
  const statement_review = statementReview ? await gatherStatementReview(supabase, cid, per, community, expenses, limits) : await carriedStatementReview(supabase, per, community, facts);
  return { community, period: per, facts, bank, ar, ap, recognition, conversion, sources, cutoff, interfund, expenses, expense_subledgers, vendor_activity, statement_review };
}

// Kat's financial statement review (Ed 2026-12-01, lib/close/statement_review): analyzed here, so the run stores the
// findings (results) and not the ledger read behind them. It runs ONLY when requested (Ed 2026-12-02,
// lib/close/statement_review_request): one association, one period, a bounded read. A read over its budget ABORTS the
// whole checklist run (ReviewAborted is not caught): nothing is recorded or prepared from a partial read. A month
// before the GL cutover is the prior system's month: its statements are not trustEd's to review.
async function gatherStatementReview(supabase, cid, per, community, expenses, limits = {}) {
  if (community && community.gl_cutover_date && String(per.period_end).slice(0, 10) < String(community.gl_cutover_date).slice(0, 10)) return null;
  const SR = require('./statement_review');
  try {
    const facts = await SR.gatherStatementReview(supabase, cid, per, { limits });
    let recurring = null;
    try { recurring = expenses && !expenses.error ? require('./recurring_expense').analyzeRecurringExpenses(expenses) : null; } catch (_) { recurring = null; }
    return { review: SR.analyzeStatementReview(facts, { recurring }) };
  } catch (e) {
    if (e instanceof SR.ReviewAborted) throw e;
    console.warn('[close] financial statement review read failed', { community_id: cid, period: per.id, error: e.message });
    return { error: e.message };
  }
}

// A checklist run without the review (Mission Control refresh, an ordinary close run): the latest review's FS results
// carry forward while the books are unchanged (same ledger fingerprint); otherwise the FS controls say the review is
// not current. One small read of the latest run for this period. Before the cutover: not applicable.
async function carriedStatementReview(supabase, per, community, facts) {
  if (community && community.gl_cutover_date && String(per.period_end).slice(0, 10) < String(community.gl_cutover_date).slice(0, 10)) return null;
  const { data, error } = await supabase.from('period_close_runs').select('id, run_at, fingerprint, results').eq('period_id', per.id).order('run_at', { ascending: false }).limit(1);
  if (error) return { not_current: { reason: `the last review could not be read: ${error.message}` } };
  const last = (data || [])[0];
  const fs = last ? (last.results || []).filter((r) => /^FS-0\d$/.test(r.code) && !r.not_current) : [];
  if (last && fs.length && facts && last.fingerprint === facts.fingerprint) return { carried: { results: fs, run_id: last.id, run_at: last.run_at } };
  return { not_current: { reason: fs.length ? `the books changed since the review of ${String(last.run_at).slice(0, 10)}` : 'no financial statement review has been run for this month' } };
}

module.exports = { gatherCloseInput, glBalanceAsOf, lastDay, monthStart, addMonths,
  _parts: { cashAndSubledgerAccounts, gatherVendorActivity, gatherBank, gatherAr, gatherAp, gatherRecognition, gatherConversion, gatherSources, gatherCutoff, gatherInterfund, gatherExpenses, gatherExpenseSubledgers, gatherStatementReview, carriedStatementReview } };
