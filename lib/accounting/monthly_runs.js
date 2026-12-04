// ============================================================================
// lib/accounting/monthly_runs.js  (Ed 2026-10-11)
// ----------------------------------------------------------------------------
// Kat's controlled monthly accounting runs (migration 510). Kat PREPARES; a
// person APPROVES (or HOLDS); only then does the run POST exactly what was
// prepared. Every step is an append-only event. Nothing here runs for a
// community unless community_accounting_automation enables it.
//
//   recognition  the community's approved recognition schedules: every month due
//                through the run month and not yet posted (assessment revenue,
//                CLMA, prepaid insurance, ...). Posting goes through the same RPC
//                as lib/accounting/recognition_engine (post_recognition_period),
//                one previewed (schedule, month) at a time, so a month posts once.
//   interest     lib/ar/monthly_interest: owner-by-owner preview on the homeowner
//                ledger; exceptions are held unless approved by name.
//   cutoff_adjustment  lib/accounting/cutoff_adjustments: Kat's cutoff review findings for
//                a month as correcting entries (accruals with their reversals, deferrals
//                with a prepaid schedule, an Accrued Expenses account if missing). Prepared
//                on request; the owner approves each proposal by name.
//   account_reconciliation  lib/accounting/account_2300_rec: Kat's READ-ONLY monthly control of GL 2300
//                (owner fees passing through to Bedrock): beginning + activity = ending, tied to the GL,
//                fees vs Bedrock settlements vs actual collections, and the exceptions. subject_id = the
//                2300 account. Approving records the owner's review; nothing ever posts.
//   journal_entry  lib/accounting/journal_entry_runs: an ordinary journal entry Kat prepared
//                (accounts, debits, credits, description, evidence); the owner approves each
//                by name, then it posts through the posting code with an idempotency key.
//   bank_reconciliation  lib/banking/monthly_rec: one run per bank account per
//                month (subject_id, migration 511). Kat matches, lists the
//                exceptions and proposes entries with their evidence; approval
//                posts only the proposals ticked by name, then stores the
//                reconciliation (bank_reconciliations). It is complete only when
//                it meets the completion standard (monthly_rec, Ed 2026-11-28):
//                it balances, nothing is unrecorded or to correct, every item
//                is legitimate and carried from the stored prior month, and
//                stale items are investigated. Otherwise "balances, not
//                reconciled" (stored in_progress) with the reasons.
//
// Controls: the accounting period of every posting date must be open; the
// balance account of each schedule must still tie to its unposted months; a run
// that fails records the error (status failed) and is never silent; a posted run
// is final (DB guard).
// ============================================================================

const KAT = 'Kat Reed (AI accounting manager)';
// Provenance (Ed 2026-12-01, migration 629 + the shared work_provenance model of 631): every run names who actually
// prepared it. A production path passes { provenance: 'teammate_independent', executor: 'kat_tick' | 'kat_event' |
// 'staff_request:<email>' | 'kat_home_sales' ... }; an engineering script passes a claude_code_* provenance, an
// executor 'claude_code:<script>' and an actor that says Claude Code. Never defaulted: a caller that does not say who
// it is cannot prepare a run (the database refuses it too once 629 is applied).
const KAT_TICK = Object.freeze({ provenance: 'teammate_independent', executor: 'kat_tick' });
const KAT_EVENT = Object.freeze({ provenance: 'teammate_independent', executor: 'kat_event' });
const CLAUDE_PROVENANCE = new Set(['claude_code_assisted', 'claude_code_direct']);
const PROVENANCE_VALUES = new Set(require('../provenance').PROVENANCE);   // the one definition (lib/provenance, migration 631)
function assertProvenance(by, actor) {
  const p = by && by.provenance; const x = by && String(by.executor || '').trim();
  if (!PROVENANCE_VALUES.has(p) || !x) throw Object.assign(new Error('provenance_required: say who is preparing this run ({ provenance, executor }); see lib/accounting/monthly_runs'), { code: 'provenance_required' });
  const cc = CLAUDE_PROVENANCE.has(p) || /^claude_code/i.test(x);
  if (cc && !(CLAUDE_PROVENANCE.has(p) && /^claude_code/i.test(x) && /claude code/i.test(String(actor || '')))) throw Object.assign(new Error('provenance_mismatch: work by Claude Code must carry a claude_code provenance, a claude_code executor and an actor that says Claude Code'), { code: 'provenance_mismatch' });
  if (!cc && /claude/i.test(String(actor || ''))) throw Object.assign(new Error('provenance_mismatch: an actor naming Claude cannot be recorded as a teammate'), { code: 'provenance_mismatch' });
  return { provenance: p, prepared_executor: x.slice(0, 200) };
}
// The actor text for work Claude Code does in Kat's queue: it never reads as Kat's.
// An engineering script (scripts/*.js) is run by Claude Code, never by Kat: its runs say so.
const scriptBy = (script) => Object.freeze({ provenance: 'claude_code_direct', executor: `claude_code:${script}` });
const actorFor = (by, what) => (CLAUDE_PROVENANCE.has(by && by.provenance) ? claudeCodeActor(what) : `${KAT} (${what})`);
const claudeCodeActor = (what) => `Claude Code (engineering, not Kat)${what ? ` (${what})` : ''}`;
// Migration 629 adds accounting_runs.provenance / prepared_executor. Until it is applied the columns are not sent;
// once it is, every insert carries them (checked at most once a minute).
let _provCols = { at: 0, ok: false };
async function provenanceColumns(supabase) {
  if (Date.now() - _provCols.at < 60000) return _provCols.ok;
  const { error } = await supabase.from('accounting_runs').select('provenance, prepared_executor').limit(1);
  _provCols = { at: Date.now(), ok: !error };
  return _provCols.ok;
}
async function withProvenance(supabase, row, prov) { return (await provenanceColumns(supabase)) ? { ...row, ...prov } : row; }
const day = (d) => String(d || '').slice(0, 10);
const firstOf = (d) => `${day(d).slice(0, 7)}-01`;

async function must(q, what) { const { data, error } = await q; if (error) throw new Error(`${what}: ${error.message}`); return data; }
async function event(supabase, run_id, ev, actor, detail = {}) {
  const { error } = await supabase.from('accounting_run_events').insert({ run_id, event: ev, actor, detail });
  if (error) console.error('[monthly_runs] event write failed', JSON.stringify({ run_id, ev, error: error.message }));
}
async function automation(supabase, community_id, process) {
  return must(supabase.from('community_accounting_automation').select('*').eq('community_id', community_id).eq('process', process).maybeSingle(), 'automation');
}
async function periodOpen(supabase, community_id, date) {
  const p = await must(supabase.from('accounting_periods').select('status').eq('community_id', community_id).lte('period_start', date).gte('period_end', date).maybeSingle(), 'accounting period');
  return p ? ['open', 'reopened'].includes(p.status) : null;   // null = no period row
}
async function liveRun(supabase, community_id, process, period_month, subject_id = null) {
  let q = supabase.from('accounting_runs').select('*').eq('community_id', community_id).eq('process', process).eq('period_month', period_month)
    .in('status', ['prepared', 'approved', 'posted', 'held', 'failed']);
  if (subject_id) q = q.eq('subject_id', subject_id);   // only per-subject processes filter (column from migration 511)
  // The latest: after a posted run, a follow-up may exist for the same key (migration 522).
  return must(q.order('created_at', { ascending: false }).limit(1).maybeSingle(), 'live run');
}
// An OPEN run (not yet posted) for the same key. A posted bank reconciliation or cutoff run is
// history: a follow-up run for the items left unticked may be prepared on request (migration
// 522); its proposals are idempotent on their own source reference, so nothing posts twice.
const FOLLOW_UP = new Set(['bank_reconciliation', 'cutoff_adjustment']);
// The processes prepare() knows. Anything else is refused up front: before 2026-12-01 an unknown process fell
// through to the interest engine (the closing_fees configuration row failed every scheduler tick that way).
const PROCESSES = new Set(['interest', 'recognition', 'bank_reconciliation', 'account_reconciliation', 'cutoff_adjustment', 'reclassification', 'journal_entry']);
// What the daily tick prepares on Kat's accounting dates. Other community_accounting_automation rows are
// configuration read by their own modules (closing_fees: lib/home_sales/transfer_package), never a monthly run.
const SCHEDULED = new Set(['interest', 'recognition', 'bank_reconciliation', 'account_reconciliation']);
async function openRun(supabase, community_id, process, period_month, subject_id = null) {
  let q = supabase.from('accounting_runs').select('*').eq('community_id', community_id).eq('process', process).eq('period_month', period_month)
    .in('status', ['prepared', 'approved', 'held', 'failed']);
  if (subject_id) q = q.eq('subject_id', subject_id);
  return must(q.maybeSingle(), 'open run');
}
function jeRunSubject(community_id, items) {
  const h = require('crypto').createHash('sha256').update(`${community_id}|${(items || []).map((i) => String(i.id)).sort().join(',')}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
async function openJournalEntryRun(supabase, community_id, items) {
  const ids = new Set((items || []).map((i) => i.id));
  const open = await must(supabase.from('accounting_runs').select('*').eq('community_id', community_id).eq('process', 'journal_entry')
    .in('status', ['prepared', 'approved', 'held', 'failed']).order('created_at', { ascending: false }), 'open journal entry runs');
  return open.find((r) => ((r.preview && r.preview.submitted) || []).some((i) => ids.has(i.id))) || null;
}
const lastOfMonth = (pm) => { const d = new Date(`${firstOf(pm)}T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + 1); d.setUTCDate(0); return d.toISOString().slice(0, 10); };
const BLOCKING = (e) => e.severity === 'blocking' || ['period_closed', 'balance_mismatch'].includes(e.code);

// ---------------------------------------------------------------- recognition
// Every line on one account, past the 1000-row page (CLAUDE.md: Supabase silent truncation).
async function fetchAllLines(supabase, accountId) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const page = await must(supabase.from('journal_entry_lines').select('id, debit_cents, credit_cents, journal_entries!inner(status, void_reversal_je_id)').eq('account_id', accountId).order('id').range(from, from + 999), 'balance lines');
    out.push(...page);
    if (page.length < 1000) return out;
  }
}

// A month is recognized on its scheduled date (recognition_engine.postingDateFor: the 1st for deferred revenue, the last
// day of service for a prepaid expense) and only once that date has arrived (Ed 2026-12-01). A month whose date is still
// ahead is listed as waiting (information, never blocking) and is picked up by the first run prepared on or after it,
// normally the next month's run on the 1st (a December prepaid month, dated 12/31, posts in the January run).
async function previewRecognition(supabase, { community_id, period_month, today = null }) {
  const { postingDateFor, todayCentral, addMonths } = require('./recognition_engine');
  const through = firstOf(period_month);
  const asOf = today || todayCentral();
  // Catch-up: a month that was already due when the previous month's run was prepared (on its 1st) and is still unposted.
  const prevRun = addMonths(through, -1);
  const schedules = await must(supabase.from('recognition_schedules').select('id, description, schedule_type, balance_account_number, balance_account_id, recognition_account_id, period_start, period_end, status')
    .eq('community_id', community_id).eq('status', 'active').order('id'), 'schedules');
  const items = []; const exceptions = []; const waiting = [];
  // Control: each balance account must still hold exactly the unposted months of EVERY active schedule on it
  // (one account commonly carries several schedules: the annual deferral plus each transfer's proration).
  const byAccount = {};
  for (const s of schedules) {
    const periods = await must(supabase.from('recognition_schedule_periods').select('period_month, scheduled_cents').eq('schedule_id', s.id).order('period_month'), 'periods');
    const posted = await must(supabase.from('recognition_postings').select('period_month, kind, reversed_by_posting_id').eq('schedule_id', s.id), 'postings');
    const done = new Set(posted.filter((p) => p.kind === 'recognition' && !p.reversed_by_posting_id).map((p) => day(p.period_month)));
    const remaining = periods.filter((p) => !done.has(day(p.period_month))).reduce((t, p) => t + Number(p.scheduled_cents), 0);
    if (s.balance_account_id) {
      const a = (byAccount[s.balance_account_id] = byAccount[s.balance_account_id] || { number: s.balance_account_number, expected: 0, schedules: [] });
      a.expected += s.schedule_type === 'prepaid_expense' ? remaining : -remaining;
      a.schedules.push(s.id);
    }
    for (const p of periods) {
      const m = day(p.period_month);
      if (m > through) break;
      if (done.has(m) || Number(p.scheduled_cents) === 0) continue;
      const posting_date = postingDateFor(s, m);
      if (posting_date > asOf) { waiting.push({ schedule_id: s.id, schedule: s.description, month: m, posting_date, amount_cents: Number(p.scheduled_cents) }); break; }
      const open = await periodOpen(supabase, community_id, posting_date);
      if (open === false) exceptions.push({ code: 'period_closed', schedule_id: s.id, text: `${s.description}: ${m.slice(0, 7)} posts ${posting_date}, a closed period.` });
      items.push({ schedule_id: s.id, schedule: s.description, type: s.schedule_type, month: m, posting_date, amount_cents: Number(p.scheduled_cents), balance_account: s.balance_account_number, catch_up: m < through && (m < prevRun || posting_date <= prevRun) });
    }
  }
  for (const [accountId, a] of Object.entries(byAccount)) {
    const lines = await fetchAllLines(supabase, accountId);
    const bal = lines.filter((l) => l.journal_entries.status === 'posted' || (l.journal_entries.status === 'voided' && l.journal_entries.void_reversal_je_id)).reduce((t, l) => t + l.debit_cents - l.credit_cents, 0);
    if (bal !== a.expected) exceptions.push({ code: 'balance_mismatch', schedule_id: a.schedules[0], schedule_ids: a.schedules, text: `${a.number} holds ${(bal / 100).toFixed(2)} but its ${a.schedules.length} active schedule${a.schedules.length === 1 ? ' has' : 's have'} ${(Math.abs(a.expected) / 100).toFixed(2)} left to recognize.` });
  }
  const totals = { entries: items.length, amount_cents: items.reduce((t, i) => t + i.amount_cents, 0), catch_up_entries: items.filter((i) => i.catch_up).length, waiting_entries: waiting.length, as_of: asOf };
  if (waiting.length) exceptions.push({ code: 'not_yet_due', severity: 'info', waiting, text: `${waiting.length} month${waiting.length === 1 ? ' is' : 's are'} not yet due and ${waiting.length === 1 ? 'is' : 'are'} not posted by this run: ${waiting.slice(0, 6).map((w) => `${w.schedule} ${w.month.slice(0, 7)} on ${w.posting_date}`).join('; ')}. Each posts in the first run on or after its date.` });
  if (totals.catch_up_entries) exceptions.push({ code: 'catch_up', text: `${totals.catch_up_entries} entr${totals.catch_up_entries === 1 ? 'y is' : 'ies are'} for months before ${through.slice(0, 7)} (catch-up); confirm before approving.` });
  return { items, totals, exceptions };
}

async function postRecognition(supabase, run, actor, { today = null } = {}) {
  const asOf = today || require('./recognition_engine').todayCentral();
  const out = [];
  for (const i of run.preview.items || []) {
    // never before its scheduled date (a run prepared under the old rule, or approved early); the next run picks it up
    if (String(i.posting_date) > asOf) { out.push({ ...i, posted: false, waiting_until: i.posting_date }); continue; }
    const { data, error } = await supabase.rpc('post_recognition_period', { p_schedule_id: i.schedule_id, p_period_month: i.month, p_actor: actor, p_posting_date: i.posting_date });
    if (error) { out.push({ ...i, error: error.message }); throw Object.assign(new Error(`${i.schedule} ${i.month.slice(0, 7)}: ${error.message}`), { partial: out }); }
    out.push({ ...i, posting_id: data, posted: true });
  }
  const done = out.filter((i) => i.posted);
  return { posted: done.length, amount_cents: done.reduce((t, i) => t + i.amount_cents, 0), entries: out, waiting: out.filter((i) => !i.posted).length };
}

// A confirmed bank error stays a reconciling item every month until the bank corrects it, so its
// coding (with its evidence) carries forward from the account's latest earlier run. Only
// bank-error codings carry; an account coding is supplied fresh for the month it belongs to.
async function carriedBankErrors(supabase, { community_id, subject_id, period_month, codings }) {
  const { data } = await supabase.from('accounting_runs').select('id, period_month, preview').eq('community_id', community_id).eq('process', 'bank_reconciliation')
    .eq('subject_id', subject_id).lt('period_month', period_month).in('status', ['prepared', 'held', 'approved', 'posted']).order('period_month', { ascending: false }).order('created_at', { ascending: false }).limit(1);
  const prior = (data && data[0]) || null;
  const have = new Set((codings || []).map((c) => c.bank_transaction_id));
  return (((prior && prior.preview && prior.preview.codings) || []).filter((c) => (c.bank_error || c.bank_error_correction_of) && !have.has(c.bank_transaction_id)))
    .map((c) => ({ ...c, carried_from_run: c.carried_from_run || prior.id }));
}

// The payment-history prerequisite of an interest calculation (Ed 2026-11-03, 2026-11-17, 2026-11-21),
// shared by the monthly interest run and the interest catch-up (lib/ar/interest_catchup): interest is
// never charged on an incomplete or unverified payment history. Returns exceptions (blocking first).
// Ed 2026-12-03: "i want all interest related to assessments to be posted if we find payments later and attribute it to
// them we can reverse". Receipt-evidence checks (an unidentified receipt, an incomplete bank reconciliation, the receipt
// gap, no receiving-account evidence) no longer hold interest on any lot: they are recorded on the run (info) and a
// receipt later attributed to a lot is reversed through Kat's interest-correction path. Legal and data controls are
// unchanged: bankruptcy and legal holds, duplicates, closed periods and issued statements, assessment principal only,
// the limits, an association with no interest policy.
const POST_THEN_REVERSE = new Set(['payment_history_incomplete', 'payment_history_unverified', 'bank_not_reconciled', 'unidentified_receipts_open', 'unidentified_receipt_candidate']);
const PTR_NOTE = ' Recorded, not held (Ed 2026-12-03): interest posts, and is reversed through the interest correction if a receipt is later attributed to the lot.';
/** PURE: receipt-evidence exceptions become info on an interest run (post, reverse later); anything else is unchanged. */
const postThenReverse = (xs) => (xs || []).map((x) => (x && x.severity === 'blocking' && POST_THEN_REVERSE.has(x.code) ? { ...x, severity: 'info', post_then_reverse: true, text: `${x.text}${PTR_NOTE}` } : x));

async function paymentHistoryGate(supabase, { community_id, run_date, latest_receipt_date, settings = {}, inp = null }) {
  // Ed 2026-11-03: never charge interest on an incomplete payment history. If the newest homeowner
  // receipt on record is older than the allowed gap before the run date, payments are still missing
  // (e.g. not yet imported from Vantaca) and owners who paid would be charged: the run is blocked.
  const gapDays = Number((settings || {}).max_receipt_gap_days ?? 5);
  const lr = latest_receipt_date; const rd = day(run_date); const exceptions = [];
  const cutoffDay = new Date(`${rd}T00:00:00Z`); cutoffDay.setUTCDate(cutoffDay.getUTCDate() - gapDays);
  if (!lr || lr < cutoffDay.toISOString().slice(0, 10)) exceptions.unshift({ code: 'payment_history_incomplete', severity: 'blocking',
    text: `Homeowner payments are recorded only through ${lr || 'no date'}; interest for ${rd} needs payments through at least ${cutoffDay.toISOString().slice(0, 10)}. Import the missing receipts, then refresh this run. Nothing can be charged until then.` });
  // A recent receipt does not prove the history is complete; last month's completed bank reconciliation does
  // (every deposit is in the ledger). Ed 2026-12-01: the accounts that must be reconciled for the month before
  // the run are EVERY account that receives or processes homeowner payments, decided from evidence (statements,
  // GL receipts, deposit register), never from classification; an unrelated reserve, investment or debit-card
  // account with no homeowner receipts does not block (lib/banking/homeowner_receiving_accounts).
  const prevEnd = (() => { const x = new Date(`${rd.slice(0, 7)}-01T00:00:00Z`); x.setUTCDate(0); return x.toISOString().slice(0, 10); })();
  const bankAuto = await automation(supabase, community_id, 'bank_reconciliation');
  const katIds = new Set(((bankAuto && bankAuto.enabled && bankAuto.settings) || {}).bank_account_ids || []);
  // Evidence counts from trustEd's first day of books (the GL cutover): an account that received homeowner money only
  // before the conversion (Canyon Gate's Columbia account) is not a homeowner-receiving account now (Ed 2026-12-03).
  const { data: cut, error: cutErr } = await supabase.from('communities').select('gl_cutover_date').eq('id', community_id).maybeSingle();
  if (cutErr) throw new Error(`community cutover: ${cutErr.message}`);
  const scope = await require('../banking/homeowner_receiving_accounts').receivingAccounts(supabase, { community_id, through: prevEnd, lookbackDays: (settings || {}).receipt_account_lookback_days || 365, notBefore: (cut && cut.gl_cutover_date) || null });
  const required = scope.required;
  exceptions.push({ code: 'receipt_accounts_scope', severity: 'info', period_end: prevEnd, window_from: scope.from, required: required.map((a) => ({ id: a.id, label: a.label, account_type: a.account_type, reasons: a.reasons, kat_reconciles: katIds.has(a.id) })),
    excluded: scope.excluded.map((a) => ({ id: a.id, label: a.label, account_type: a.account_type, why: a.why })),
    text: `Accounts that receive or process homeowner payments (their ${prevEnd} reconciliation is required): ${required.length ? required.map((a) => `${a.label} [${a.reasons.join('; ')}]`).join(' | ') : 'none identified'}. Not required: ${scope.excluded.length ? scope.excluded.map((a) => `${a.label} [${a.why}]`).join(' | ') : 'none'}.` });
  const tie = await conversionTie(supabase, community_id, prevEnd);
  if (!required.length) {
    if (tie) exceptions.push({ code: 'conversion_tie_7_31', severity: 'info', batch_id: tie.batch_id, post_proof_run_id: tie.run_id, text: `No account shows homeowner receipts in the window; the verified ${prevEnd} conversion reconciliation (batch ${String(tie.batch_id).slice(0, 8)}, post-proof ${String(tie.run_id).slice(0, 8)}) stands in for this month only.` });
    else exceptions.unshift({ code: 'payment_history_unverified', severity: 'blocking', text: `No bank account here shows evidence of receiving homeowner payments from ${scope.from} through ${prevEnd} (no payment-channel credits on imported statements, no homeowner receipts recorded to a bank GL, no deposit-register checks), so whether every homeowner payment through ${prevEnd} is recorded cannot be verified. Interest is not charged on an unverified history.` });
  } else {
    const ids = required.map((a) => a.id);
    const recs = await must(supabase.from('bank_reconciliations').select('id, bank_account_id, period_end, status, difference_cents, gl_ending_balance_cents, prepared_at, updated_at').eq('community_id', community_id).eq('period_end', prevEnd).in('bank_account_id', ids).neq('status', 'voided'), 'bank reconciliations');
    // Ed 2026-11-17: a prior-month reconciliation that BALANCES to $0.00 with its remaining open items
    // identified and carried (status in_progress, the owner-approved stored reconciliation) verifies the
    // payment history for interest. It stays in_progress (never relabeled reconciled); its open items are
    // listed on this run for the record.
    // Ed 2026-11-21: a Stale reconciliation (the GL moved under it after it was saved) verifies nothing.
    await require('../banking/rec_standing').withStandings(supabase, recs);
    const balancedOpen = recs.filter((x) => x.standing !== 'stale' && x.status === 'in_progress' && Number(x.difference_cents) === 0);
    const done = new Set([...recs.filter((x) => x.standing === 'reconciled'), ...balancedOpen].map((x) => x.bank_account_id));
    if (balancedOpen.length) exceptions.push({ code: 'bank_rec_open_items_carried', severity: 'info', text: `${balancedOpen.length} bank reconciliation(s) for ${prevEnd} balance to $0.00 with open items carried forward for resolution (not marked reconciled).` });
    const open = required.filter((a) => !done.has(a.id));
    // Ed 2026-12-01: for the conversion month only (prior month-end 7/31/2026), the verified 7/31 conversion
    // reconciliation satisfies the bank reconciliation requirement (conversionTie). Nothing else is waived:
    // the receipt gap above and the unidentified-receipts check below still apply.
    if (open.length && tie) exceptions.push({ code: 'conversion_tie_7_31', severity: 'info', batch_id: tie.batch_id, post_proof_run_id: tie.run_id, text: `${open.length} of ${required.length} homeowner-receiving account(s) have no stored reconciliation for ${prevEnd}; the verified ${prevEnd} conversion reconciliation (batch ${String(tie.batch_id).slice(0, 8)}, owner-approved preflight, post-proof ${String(tie.run_id).slice(0, 8)} all passing) stands in for them for this month only.` });
    else if (open.length) exceptions.unshift({ code: 'bank_not_reconciled', severity: 'blocking', accounts: open.map((a) => ({ id: a.id, label: a.label, kat_reconciles: katIds.has(a.id) })),
      text: `${open.length} of ${required.length} account(s) that receive homeowner payments are not reconciled for ${prevEnd} (${open.map((a) => `${a.label}${katIds.has(a.id) ? '' : ', not set up for Kat reconciliation'}`).join('; ')}), so homeowner payments may be missing from the ledger. Complete those reconciliations, then refresh this run.` });
  }
  // Ed 2026-12-01: open unidentified receipts (2420) dated on or before the calculation cutoff. Ed 2026-12-03 (interest
  // authority v2, hold_only_affected_accounts): each is narrowed to the lots that could have paid it, which are held
  // (the info exception unidentified_receipts_isolated lists them); only a receipt that cannot be narrowed blocks the run.
  const cutoff = require('../ar/monthly_interest').cutoffFor(settings, rd) || rd;
  const iso = await require('../ar/unidentified_receipts_gate').isolate(supabase, { community_id, cutoff, inp });
  exceptions.unshift(...iso.blocking);
  if (iso.info) exceptions.push(iso.info);
  const all = postThenReverse(exceptions);
  return [...all.filter((x) => x.severity === 'blocking'), ...all.filter((x) => x.severity !== 'blocking')];
}

// The conversion month whose verified conversion reconciliation may stand in for the bank reconciliations
// (Ed 2026-12-01: "Accept the verified July 31 conversion reconciliation for the August 1 interest runs, subject
// to verifying receipt completeness"). One explicit month, never a general bypass.
const CONVERSION_TIE_PERIOD_END = '2026-07-31';
// The verified conversion for that month: the community's GL cutover is the next day, its conversion batch as of that
// date is posted with an owner-approved preflight, and its latest post-proof run passes every control. Else null.
async function conversionTie(supabase, community_id, periodEnd) {
  if (periodEnd !== CONVERSION_TIE_PERIOD_END) return null;
  const { data: comm, error: ce } = await supabase.from('communities').select('gl_cutover_date').eq('id', community_id).maybeSingle();
  if (ce) throw new Error(`community cutover: ${ce.message}`);
  if (!comm || day(comm.gl_cutover_date) !== '2026-08-01') return null;
  const batches = await must(supabase.from('conversion_batches').select('id, status, as_of_date, approved_preflight_sha256').eq('community_id', community_id).eq('as_of_date', periodEnd).eq('status', 'posted'), 'conversion batches');
  for (const b of batches.filter((x) => x.approved_preflight_sha256)) {
    const runs = await must(supabase.from('conversion_runs').select('id, run_kind, all_pass, run_at').eq('batch_id', b.id).eq('run_kind', 'post_proof').order('run_at', { ascending: false }).limit(1), 'conversion post-proof');
    if (runs[0] && runs[0].all_pass === true) return { batch_id: b.id, run_id: runs[0].id };
  }
  return null;
}

// The calculation cutoff of the interest a journal-entry run CHARGES (a catch-up): the latest month among its interest
// items, at the interest policy's cutoff. Corrections (intcorr-) are not charges of new interest. null when none.
function chargedInterestCutoff(items, settings) {
  const months = (items || []).filter((i) => i && i.homeowner && i.homeowner.charge_category === 'interest' && !/^intcorr-/.test(String(i.id || '')))
    .map((i) => String(i.homeowner.corrects_month || String((i.entries && i.entries[0] && i.entries[0].posting_date) || i.posting_date || '').slice(0, 7))).filter((m) => /^\d{4}-\d{2}$/.test(m)).sort();
  if (!months.length) return null;
  const run = `${months[months.length - 1]}-01`;
  return require('../ar/monthly_interest').cutoffFor(settings, run) || run;
}

// The lots an open unidentified receipt was narrowed to (paymentHistoryGate's unidentified_receipts_isolated), from a
// gate's exceptions. -> [{ property_id, address, receipts }]
// Ed 2026-12-03 (post, reverse later): no lot is held for a receipt; the narrowed lots stay listed on the run for the reversal.
const receiptHoldLots = () => [];
// Hold those lots' interest in a preview (marked exceptions with the reason) and keep its totals true.
function holdReceiptCandidates(r, gate) {
  const lots = receiptHoldLots(gate);
  if (!lots.length || !require('../ar/unidentified_receipts_gate').applyHolds(r.items, lots)) return 0;
  const live = r.items.filter((i) => !i.skip && Number(i.interest_cents) > 0);
  const sum = (a) => a.reduce((t, i) => t + Number(i.interest_cents || 0), 0);
  Object.assign(r.totals, { clean_owners: live.filter((i) => !i.exception).length, clean_interest_cents: sum(live.filter((i) => !i.exception)),
    exception_owners: live.filter((i) => i.exception).length, exception_interest_cents: sum(live.filter((i) => i.exception)) });
  return lots.length;
}

// A catch-up journal-entry run's receipt check (Ed 2026-12-03: hold only the lots that could have paid a receipt): blocking
// when a receipt cannot be narrowed, or when an interest item charges a lot that could have paid a receipt dated on or
// before that item's own cutoff (the catch-up plan leaves those lots out; this refuses one that got in).
async function receiptGateForItems(supabase, { community_id, cutoff, items, settings }) {
  const U = require('../ar/unidentified_receipts_gate');
  const iso = await U.isolate(supabase, { community_id, cutoff });
  const out = [...iso.blocking];
  const by = new Map(iso.lots.map((l) => [l.property_id, l]));
  const hit = [];
  for (const i of items || []) {
    const h = i && i.homeowner; if (!h || h.charge_category !== 'interest' || /^intcorr-/.test(String(i.id || ''))) continue;
    const l = by.get(h.property_id); if (!l) continue;
    const m = String(h.corrects_month || String((i.entries && i.entries[0] && i.entries[0].posting_date) || i.posting_date || '').slice(0, 7));
    const c = require('../ar/monthly_interest').cutoffFor(settings, `${m}-01`) || `${m}-01`;
    if (l.receipts.some((r) => r.date <= c)) hit.push(`${i.id} (${l.address}: ${l.receipts.map((r) => r.reference).join(', ')})`);
  }
  if (hit.length) out.push({ code: 'unidentified_receipt_candidate', severity: 'blocking', items: hit, text: `${hit.length} interest item(s) charge a lot that could have paid an open unidentified receipt dated on or before its cutoff: ${hit.slice(0, 10).join('; ')}. Those lots are held until the receipt is identified; refresh the run.` });
  return postThenReverse(out);
}

// ---------------------------------------------------------------- framework
async function prepare(supabase, { community_id, process, period_month, run_date = null, subject_id = null, actor = KAT, force = false, codings = [], follow_up = false, items = [], by = null }) {
  if (!PROCESSES.has(process)) throw Object.assign(new Error(`unknown accounting run process: ${process}`), { code: 'invalid_input' });
  const prov = assertProvenance(by, actor);
  const pm = firstOf(period_month); const rd = day(run_date || pm);
  // Kat works only for associations whose books trustEd keeps (Ed 2026-10-15): a former client
  // (archived, terminated, past its last day), books elsewhere or a prospect gets no run of any kind.
  const own = await require('./ownership').accountingStatusFor(supabase, community_id);
  if (!own.enabled) return { skipped: own.reason, ownership: own.code };
  const auto = await automation(supabase, community_id, process);
  // Cutoff corrections are prepared on request from the close review, never on a schedule;
  // they need an operational community, not an automation setting.
  if (process === 'cutoff_adjustment' || process === 'reclassification' || process === 'journal_entry' || process === 'account_reconciliation') {
    const life = await require('../community/lifecycle').canDo('financials', community_id);
    if (!life.allowed) return { skipped: life.reason };
  } else if (!auto || !auto.enabled) { if (!force) return { skipped: `${process} is not enabled for this community` }; }
  if (process === 'bank_reconciliation') {
    if (!subject_id) throw Object.assign(new Error('a bank account is required'), { code: 'invalid_input' });
    const ids = ((auto && auto.settings) || {}).bank_account_ids || [];
    if (!force && !ids.includes(subject_id)) return { skipped: 'this bank account is not enabled for Kat\'s reconciliation' };
  }
  // follow_up: the month's run was posted and the person asks Kat for the items still unposted.
  const followUp = follow_up && FOLLOW_UP.has(process);
  // A month holds any number of journal entries: the same entry (same item id) still waiting in an
  // open run is that run; a different entry is a run of its own. Posting is idempotent on the id.
  const existing = process === 'journal_entry' ? await openJournalEntryRun(supabase, community_id, items)
    : followUp ? await openRun(supabase, community_id, process, pm, subject_id) : await liveRun(supabase, community_id, process, pm, subject_id);
  if (existing) return { existing: true, run: existing };
  // The open-run index is one per (community, process, month, subject). A journal-entry run's
  // subject is derived from its own entries, so a second entry in a month is not refused while the
  // first waits for approval (Ed 2026-11-15: the Still Creek autopay correction collided with the
  // open Rabbit Creek run). Refresh keeps the run's subject.
  if (process === 'journal_entry' && !subject_id && items.length) subject_id = jeRunSubject(community_id, items);
  let preview, totals, exceptions, heldReason = null, correctionsDue = false;
  try {
    if (process === 'bank_reconciliation') {
      const B = require('../banking/monthly_rec');
      codings = [...(codings || []), ...(await carriedBankErrors(supabase, { community_id, subject_id, period_month: pm, codings }))];
      const r = await B.runAccountMonth(supabase, { community_id, bank_account_id: subject_id, period_end: lastOfMonth(pm), settings: (auto && auto.settings) || {}, codings });
      preview = { ...r, report: B.reportText(r), codings };
      totals = { ...r.totals, status: r.status, account: r.account.label };
      exceptions = r.exceptions;
      // A Stripe payout the reconciliation could not tie to one bank deposit (or that failed after it was booked)
      // becomes Kat's objective, once per payout (lib/payments/payment_exceptions, Ed 2026-12-03). Never blocks the run.
      try { await require('../payments/payment_exceptions').routeRecExceptions(supabase, { community_id, exceptions: r.exceptions }); }
      catch (e) { console.error('[monthly_runs] payout exceptions not routed to Kat:', e.message); }
      const missing = r.exceptions.find((e) => e.code === 'statement_missing');
      if (missing) heldReason = missing.text;
    } else if (process === 'cutoff_adjustment') {
      const C = require('./cutoff_adjustments');
      preview = await C.preview(supabase, { community_id, period_month: pm });
      totals = preview.totals;
      exceptions = preview.holds.filter((h) => !h.already).map((h) => ({ code: 'hold', invoice_id: h.invoice_id, text: h.text }));
      const open = await periodOpen(supabase, community_id, lastOfMonth(pm));
      if (open === false) exceptions.unshift({ code: 'period_closed', text: `${pm.slice(0, 7)} is closed; cutoff corrections need it open.` });
    } else if (process === 'reclassification') {
      // Kat's evidence-backed items, validated against the GL (lib/accounting/reclassifications).
      preview = await require('./reclassifications').preview(supabase, { community_id, items });
      totals = preview.totals; exceptions = preview.exceptions;
    } else if (process === 'journal_entry') {
      preview = await require('./journal_entry_runs').preview(supabase, { community_id, items });
      totals = preview.totals; exceptions = preview.exceptions;
      // A catch-up charges interest: the unidentified-receipts safeguard applies at its latest month's cutoff (Ed 2026-12-01).
      const ic = chargedInterestCutoff(items, ((await automation(supabase, community_id, 'interest')) || {}).settings || {});
      if (ic) exceptions = [...(await receiptGateForItems(supabase, { community_id, cutoff: ic, items, settings: ((await automation(supabase, community_id, 'interest')) || {}).settings || {} })), ...(exceptions || [])];
    } else if (process === 'account_reconciliation') {
      preview = await require('./account_2300_rec').prepare(supabase, { community_id, period_month: pm, account_id: subject_id });
      totals = { ...preview.totals, account: `${preview.account.number} ${preview.account.name}` }; exceptions = preview.exceptions;
      if (!subject_id) subject_id = preview.account.id;
    } else if (process === 'recognition') ({ items: preview, totals, exceptions } = await previewRecognition(supabase, { community_id, period_month: pm }));
    else if (process === 'interest') {
      const I = require('../ar/monthly_interest');
      // calc_cutoff 'prior_month_end' (Ed 2026-11-17, Waterview): principal and receipts as of the month-end before the run date.
      const st = (auto && auto.settings) || {};
      const asOf = I.cutoffFor(st, rd);
      const r = await I.previewInterest(supabase, { community_id, run_date: rd, as_of_date: asOf, settings: st });
      const open = await periodOpen(supabase, community_id, rd);
      // Ed 2026-11-03: never charge interest on an incomplete or unverified payment history (paymentHistoryGate). The lots
      // that could have paid an open unidentified receipt are held as owner exceptions (Ed 2026-12-03), the rest charged.
      const gate = await paymentHistoryGate(supabase, { community_id, run_date: rd, latest_receipt_date: r.latest_receipt_date, settings: st });
      holdReceiptCandidates(r, gate);
      exceptions = r.items.filter((i) => i.exception).map((i) => ({ code: 'owner_exception', tenure_id: i.tenure_id, address: i.address, interest_cents: i.interest_cents, flags: i.flags.map((f) => f.code), text: i.flags.map((f) => f.text).join(' ') }));
      // Interest already posted that the ledger no longer supports (a payment or correction entered later).
      correctionsDue = r.posted_review.length > 0;
      for (const x of r.posted_review) exceptions.push({ code: 'posted_interest_differs', severity: 'info', property_id: x.property_id, address: x.address, month: x.month, correction_cents: x.correction_cents, text: `${x.address}: ${x.month} interest posted $${(x.posted_cents / 100).toFixed(2)}, recalculated $${(x.recalculated_cents / 100).toFixed(2)}; a correcting entry of $${(x.correction_cents / 100).toFixed(2)} goes to Kat's queue for your approval, or is listed there with the reason it needs you.` });
      if (open === false) exceptions.unshift({ code: 'period_closed', text: `The accounting period for ${rd} is closed.` });
      if (r.unmatched.length) exceptions.unshift({ code: 'unmatched_receipts', text: `${r.unmatched.length} receipt(s) could not be matched to an owner; their owners' interest may be overstated.` });
      exceptions.unshift(...gate.filter((x) => x.severity === 'blocking')); exceptions.push(...gate.filter((x) => x.severity !== 'blocking'));
      preview = r.items; totals = { ...r.totals, rule: r.rule };
    }
  } catch (e) {
    const { data: failed } = await supabase.from('accounting_runs').insert(await withProvenance(supabase, { community_id, process, period_month: pm, run_date: rd, status: 'failed', prepared_by: actor, error: e.message.slice(0, 2000), ...(subject_id ? { subject_id } : {}) }, prov)).select('id').single();
    if (failed) await event(supabase, failed.id, 'failed', actor, { stage: 'prepare', error: e.message });
    console.error('[monthly_runs] prepare failed', JSON.stringify({ community_id, process, pm, error: e.message }));
    return { failed: true, error: e.message, run_id: failed && failed.id };
  }
  const row = { community_id, process, period_month: pm, run_date: rd, status: heldReason ? 'held' : 'prepared', held_reason: heldReason,
    preview: ['bank_reconciliation', 'cutoff_adjustment', 'reclassification', 'journal_entry', 'account_reconciliation'].includes(process) ? preview : { items: preview }, totals, exceptions, prepared_by: actor };
  if (subject_id) row.subject_id = subject_id;
  const { data: run, error } = await supabase.from('accounting_runs').insert(await withProvenance(supabase, row, prov)).select('*').single();
  if (error) throw new Error(`run insert: ${error.message}`);
  await event(supabase, run.id, 'prepared', actor, { totals, exceptions: exceptions.length, provenance: prov.provenance, executor: prov.prepared_executor, ...(followUp ? { follow_up: true } : {}) });
  if (heldReason) await event(supabase, run.id, 'held', actor, { reason: heldReason });
  if (correctionsDue) {
    const c = await require('./interest_corrections').afterPosting(supabase, { community_id, reason: `the ${rd.slice(0, 7)} interest run was prepared`, by });
    return { run, interest_corrections: c };
  }
  return { run };
}

// approve: approver is a person (owner-gated at the API). For interest, include
// lists the tenure_ids of exception owners approved by name; every other
// exception owner is held (not charged) and recorded as such. For a bank
// reconciliation, include lists the proposal ids approved by name; the rest stay
// exceptions.
//
// Approval channel (Ed 2026-10-13): a run posts only on an AUTHENTICATED in-app owner
// approval. approval = { channel: 'in_app', user_id, email } is built by the API from
// the signed-in session (requireOwner), never from a chat instruction or a script. A
// chat authorization is not an approval: the run stays prepared for the owner to
// approve in Kat's queue. A plain approver string is refused.
function assertInAppApproval(approval) {
  const ok = approval && typeof approval === 'object' && approval.channel === 'in_app' && approval.user_id && approval.email;
  if (!ok) throw Object.assign(new Error("approval_required: a run posts only on the owner's authenticated approval in Kat's queue (Command Center). A chat authorization or a server-side call cannot approve it; leave the run prepared."), { code: 'approval_required' });
  return `${approval.email} (authenticated in-app approval)`;
}

// Two ways a run is approved, never mixed up:
//   in_app               the owner's authenticated click in Kat's queue (assertInAppApproval);
//   owner_authorization  the owner's verified email authorization of this exact run (migration 566,
//                        lib/accounting/owner_run_authorization.js). The database approves it only if
//                        the authorization is recorded, unexpired, lists this run, and the run is still
//                        prepared and unchanged; the include list is the one the owner authorized.
//                        Recorded as authorized by the owner, executed by Kat; never as an in-app approval.
//   owner_grant          the owner's explicit instruction, under an execution grant the owner issued
//                        while signed in (migration 567): one community, granted run kinds, a per-run
//                        ceiling, at most 24 hours. The run is verified first (balanced, not a
//                        duplicate, nothing blocking); the exact instruction is recorded.
//   standing_authority   Ed 2026-11-28 (migration 596): the AI employee posts under the recorded
//                        standing delegated authority, { channel, authority_id, persona, evidence }.
//                        Reached through lib/authorization/standing.authorize (policy, evidence,
//                        detector, limits). The run is verified exactly as for a grant; the database
//                        (accounting_run_approve_standing) re-checks the authority, community,
//                        process and limits. The approver is "<AI employee> under standing authority
//                        <id>": the owner's identity is never written for this channel.
// An owner_authorization may be authorized by email reply or by the owner's own words in his
// Claude Code session (owner_chat, migration 596); the database labels which.
const KAT_AGENT_ID = 'ai-team:kat';
const KAT_PACKAGE_LABEL = "Kat Reed (AI accounting manager), executing the owner's closing package authorization";
async function approveAndPost(supabase, { run_id, approval, include = [] }) {
  // A closing package authorized by the owner's email reply (migration 583) approves its own
  // capitalization-fee run; the database checks every entry against the authorized transfers.
  const packaged = !!(approval && approval.channel === 'owner_closing_package');
  if (packaged && !approval.authorization_id) throw Object.assign(new Error('an owner authorization id is required'), { code: 'approval_required' });
  const delegated = !!(approval && approval.channel === 'owner_authorization');
  const granted = !!(approval && approval.channel === 'owner_grant');
  const standing = !!(approval && approval.channel === 'standing_authority');
  if (standing && (!approval.authority_id || !approval.persona)) throw Object.assign(new Error('a standing authority id and the AI employee are required'), { code: 'approval_required' });
  let approver = (delegated || granted || packaged || standing) ? null : assertInAppApproval(approval);
  if (delegated && !approval.authorization_id) throw Object.assign(new Error('an owner authorization id is required'), { code: 'approval_required' });
  if (granted && (!approval.grant_id || String(approval.instruction || '').trim().length < 10)) throw Object.assign(new Error("an execution grant and the owner's exact instruction are required"), { code: 'approval_required' });
  const grantInstruction = granted ? String(approval.instruction).trim() : null;   // kept for the authorization ledger
  const run = await must(supabase.from('accounting_runs').select('*').eq('id', run_id).single(), 'run');
  if (run.status !== 'prepared') throw Object.assign(new Error(`run is ${run.status}, not prepared`), { code: 'invalid_state' });
  // Interest posting under standing authority is paused (Ed 2026-12-01): an interest run, correction or catch-up
  // posts only on the owner's own approval (in-app, his owner authorization or his grant). The executor refuses it
  // even if a caller reaches here, whatever the recorded policy says (lib/authorization/standing_rules PAUSED).
  // Standing interest (restored 2026-12-02) passes its hard gates here too, whoever the caller: paused classes, never
  // Eaglewood, the documented rate and grace. The run's own checks below (blocking payment-history exceptions, open
  // period, duplicates) apply as for every run.
  if (standing && require('../authorization/standing_rules').isInterestWork(run)) {
    const SR = require('../authorization/standing_rules');
    if (SR.isPaused('interest')) throw Object.assign(new Error('not executed under standing authority: interest posting is paused by the owner; the run stays prepared for his approval'), { code: 'interest_posting_paused' });
    const gate = await require('../authorization/standing').interestGate(supabase, run.community_id);
    if (gate.length) throw Object.assign(new Error(`not executed under standing authority: ${gate.join('; ')}`), { code: 'interest_gate' });
  }
  await require('./ownership').assertFinancialsEnabled(supabase, run.community_id, 'Approving this run');
  const blocking = (run.exceptions || []).filter(BLOCKING);
  if (blocking.length) throw Object.assign(new Error(`cannot post: ${blocking.map((b) => b.text).join(' ')}`), { code: 'blocked' });
  // Payments and corrections entered since this run was prepared change what is owed: approve only current amounts.
  if (run.process === 'interest') {
    const I = require('../ar/monthly_interest');
    const st = ((await automation(supabase, run.community_id, 'interest')) || {}).settings || {};
    const now = await I.previewInterest(supabase, { community_id: run.community_id, run_date: run.run_date, as_of_date: I.cutoffFor(st, run.run_date), settings: st });
    // The same receipt holds as at preparation (a receipt recorded or identified since changes them: the diff refuses).
    const iso = await require('../ar/unidentified_receipts_gate').isolate(supabase, { community_id: run.community_id, cutoff: I.cutoffFor(st, run.run_date) || day(run.run_date) });
    // Ed 2026-12-03: an unidentified receipt no longer blocks interest (post, reverse if later attributed).
    holdReceiptCandidates(now, iso.info ? [iso.info] : []);
    const diff = I.changedSince((run.preview || {}).items || [], now.items);
    if (diff.length) throw Object.assign(new Error(`the ledger changed since this run was prepared: ${diff.length} owner(s) differ (${diff.slice(0, 5).map((d) => `${d.address} $${(d.prepared_cents / 100).toFixed(2)} to $${(d.now_cents / 100).toFixed(2)}`).join('; ')}). Refresh the run, then approve it.`), { code: 'stale_preview' });
  }
  // Ed 2026-12-01: re-check open unidentified receipts at approval (one recorded after preparation still blocks).
  {
    const ist = ((await automation(supabase, run.community_id, 'interest')) || {}).settings || {};
    const ic = run.process === 'interest' ? (require('../ar/monthly_interest').cutoffFor(ist, run.run_date) || day(run.run_date))
      : run.process === 'journal_entry' ? chargedInterestCutoff((run.preview || {}).submitted || [], ist) : null;
    if (ic && run.process === 'journal_entry') {
      const ug = await receiptGateForItems(supabase, { community_id: run.community_id, cutoff: ic, items: (run.preview || {}).submitted || [], settings: ist });
      const ugb = ug.filter((x) => x.severity === 'blocking');
      if (ugb.length) throw Object.assign(new Error(`cannot post: ${ugb[0].text}`), { code: 'blocked', exceptions: ugb });
    }
  }
  // Standing authority posts exactly the items named, or every unposted item (never an interest exception owner by default).
  if (standing && !(Array.isArray(include) && include.length)) include = require('./owner_run_authorization').allIds(run);
  if (run.process === 'journal_entry') await require('./interest_corrections').assertCurrent(supabase, run, delegated || packaged || (granted && !(include || []).length) ? ((run.preview || {}).submitted || []).map((i) => i.id) : (include || []).map(String));
  if (granted) {
    const OR = require('./owner_run_authorization');
    const inc = Array.isArray(include) && include.length ? include.map(String) : OR.allIds(run);
    const [v] = await OR.verifyPackage(supabase, [{ run_id, include: inc }]);
    if (!v.ok) throw Object.assign(new Error('not executed: ' + v.problems.join('; ')), { code: 'verification_failed', problems: v.problems });
    const amount = v.units.reduce((s, u) => s + u.entries.reduce((t, e) => t + (e.lines || []).reduce((x, l) => x + Number(l.debit_cents || 0), 0), 0), 0);
    const { data: d, error: gErr } = await supabase.rpc('accounting_run_execute_under_grant', { p_grant: approval.grant_id, p_run_id: run_id, p_instruction: String(approval.instruction).trim(),
      p_include: inc, p_amount_cents: amount, p_agent_id: approval.agent_id || 'ai-team:claude', p_agent_label: approval.agent_label || "Claude (AI team), executing the owner's instruction" });
    if (gErr) throw Object.assign(new Error('not executed: ' + gErr.message), { code: 'authorization_refused' });
    approver = d.approver;
    include = inc;
    approval = { channel: 'owner_grant', user_id: d.authorized_by_user_id, email: d.authorized_by_email, grant_id: d.grant_id, executed_by: approval.agent_id || 'ai-team:claude' };
  } else if (standing) {
    const OR = require('./owner_run_authorization');
    const inc = (include || []).map(String);
    const [v] = await OR.verifyPackage(supabase, [{ run_id, include: inc }]);
    if (!v.ok) throw Object.assign(new Error('not executed: ' + v.problems.join('; ')), { code: 'verification_failed', problems: v.problems });
    const amt = require('../authorization/standing').runAmounts(run, inc);
    const ev = approval.evidence && typeof approval.evidence === 'object' ? approval.evidence : {};
    const evidence = { explanation: String(ev.explanation || '').slice(0, 1000), source: ev.source ? String(ev.source).slice(0, 500) : null, ...(ev.reviewed ? { reviewed: ev.reviewed } : {}) };
    const { data: d, error: sErr } = await supabase.rpc('accounting_run_approve_standing', { p_authority: approval.authority_id, p_run_id: run_id, p_persona: approval.persona,
      p_amount_cents: amt.total, p_largest_cents: amt.largest, p_include: inc, p_evidence: evidence });
    if (sErr) throw Object.assign(new Error('not executed under standing authority: ' + sErr.message), { code: 'authorization_refused' });
    approver = d.approver;
    include = inc;
    approval = { channel: 'standing_authority', authority_id: d.authority_id, action_class: d.action_class, persona: approval.persona, executed_by: `ai-team:${approval.persona}`, amount_cents: amt.total, evidence };
  } else if (packaged) {
    const { data: d, error: dErr } = await supabase.rpc('accounting_run_approve_closing_package', { p_authorization: approval.authorization_id, p_run_id: run_id, p_agent_id: KAT_AGENT_ID, p_agent_label: KAT_PACKAGE_LABEL });
    if (dErr) throw Object.assign(new Error('not approved: ' + dErr.message), { code: 'authorization_refused' });
    approver = d.approver;
    include = Array.isArray(d.include) ? d.include : [];
    approval = { channel: 'owner_authorization', user_id: d.authorized_by_user_id, email: d.authorized_by_email, authorization_id: d.authorization_id, executed_by: KAT_AGENT_ID, via: /in chat/.test(String(d.approver)) ? 'owner_chat' : 'email' };
  } else if (delegated) {
    const OR = require('./owner_run_authorization');
    const { data: d, error: dErr } = await supabase.rpc('accounting_run_approve_delegated', { p_authorization: approval.authorization_id, p_run_id: run_id, p_agent_id: OR.AGENT_ID, p_agent_label: OR.AGENT_LABEL });
    if (dErr) throw Object.assign(new Error('not approved: ' + dErr.message), { code: 'authorization_refused' });
    approver = d.approver;
    include = Array.isArray(d.include) ? d.include : [];
    approval = { channel: 'owner_authorization', user_id: d.authorized_by_user_id, email: d.authorized_by_email, authorization_id: d.authorization_id, executed_by: OR.AGENT_ID, via: /in chat/.test(String(d.approver)) ? 'owner_chat' : 'email' };
  } else {
    await must(supabase.from('accounting_runs').update({ status: 'approved', approved_by: approver, approved_at: new Date().toISOString() }).eq('id', run_id).select('id'), 'approve');
    await event(supabase, run_id, 'approved', approver, { include, channel: 'in_app', user_id: approval.user_id });
  }
  const actor = `${KAT}; approved by ${approver}`;
  // The shared authorization ledger (lib/authorization, migration 577): the version approved, who
  // authorized, who executed and the result, for every channel. Additive to this run's own events.
  const AZ = require('../authorization');
  let approvedFingerprint = null;
  try { const { data: fp, error: fpErr } = await supabase.rpc('accounting_run_fingerprint', { p_run: run_id }); if (!fpErr) approvedFingerprint = fp || null; } catch (_) { /* fingerprint is evidence only */ }
  const ledger = async (outcome, extra = {}) => {
    try { await AZ.recordEvents(supabase, AZ.runApprovalEvents({ run, approval, include, fingerprint: approvedFingerprint, outcome, instruction: grantInstruction, ...extra })); }
    catch (e) { console.error('[monthly_runs] authorization ledger event not recorded', JSON.stringify({ run_id, outcome, error: e.message })); }
  };
  await event(supabase, run_id, 'posting', KAT, {});
  try {
    let result;
    if (run.process === 'recognition') result = await postRecognition(supabase, run, actor);
    else if (run.process === 'bank_reconciliation') result = await postBankRec(supabase, run, { include, approver, actor });
    else if (run.process === 'cutoff_adjustment') result = await require('./cutoff_adjustments').postApproved(supabase, run, { include, approver, approval, actor });
    else if (run.process === 'reclassification') result = await require('./reclassifications').postApproved(supabase, run, { include, approver, approval });
    else if (run.process === 'journal_entry') result = await require('./journal_entry_runs').postApproved(supabase, run, { include, approver, approval });
    // Read-only control: approval records the owner's review of the reconciliation; nothing posts.
    else if (run.process === 'account_reconciliation') result = { reviewed: true, reviewed_by: approver, report: (run.preview || {}).report || null, open_exceptions: (run.exceptions || []).length, posted_entries: [] };
    else {
      const auto = await automation(supabase, run.community_id, 'interest');
      const inc = new Set(include);
      const items = (run.preview.items || []).filter((i) => !i.skip && i.interest_cents > 0 && (!i.exception || inc.has(i.tenure_id)));
      const held = (run.preview.items || []).filter((i) => i.exception && !inc.has(i.tenure_id) && i.interest_cents > 0).map((i) => ({ tenure_id: i.tenure_id, address: i.address, interest_cents: i.interest_cents }));
      const I = require('../ar/monthly_interest');
      result = { ...(await I.postInterest(supabase, { community_id: run.community_id, run_date: run.run_date, items, settings: (auto && auto.settings) || {}, actor })), held_exceptions: held };
    }
    await must(supabase.from('accounting_runs').update({ status: 'posted', posted_by: actor, posted_at: new Date().toISOString(), result }).eq('id', run_id).select('id'), 'mark posted');
    await event(supabase, run_id, 'posted', KAT, result);
    await ledger('posted', { result });
    // Event (Ed 2026-11-04): a reconciled bank month may unblock that community's interest run.
    // After posting, so a follow-up problem never marks this run failed.
    let follow_up = null;
    // Every posted bank reconciliation wakes interest: the gate (not the standing label) decides whether the month verifies
    // the payment history (a balanced month with carried open items does, Ed 2026-11-17).
    if (run.process === 'bank_reconciliation') {
      try { follow_up = await onBankReconciled(supabase, { community_id: run.community_id, period_end: lastOfMonth(run.period_month) }); }
      catch (e) { console.error('[monthly_runs] follow-up after bank reconciliation failed', JSON.stringify({ run_id, error: e.message })); follow_up = { error: e.message }; }
    }
    // Owner activity just posted may be effective in a month whose interest is already posted.
    let interest_corrections = null;
    if (['journal_entry', 'bank_reconciliation', 'interest'].includes(run.process)) interest_corrections = await require('./interest_corrections').afterPosting(supabase, { community_id: run.community_id, reason: `run ${String(run_id).slice(0, 8)} posted` });
    // Kat verifies the subsidiary ledgers after every posting (control accounts, Ed 2026-11-28); a discrepancy is
    // a critical exception for Amanda (lib/accounting/subledger_monitor). Never throws.
    const subledger_integrity = await require('./subledger_monitor').checkAfterPosting(supabase, run.community_id);
    // Staff charge requests waiting on this run (Ed 2026-12-02, lib/team/kat_charge_requests): each asked charge is read
    // back (entry + owner row); a request whose charges are all posted is confirmed to its requester in the thread. Never throws.
    await require('../team/kat_charge_requests').onRunPosted(supabase, run_id);
    return { status: 'posted', result, ...(follow_up ? { follow_up } : {}), ...(interest_corrections && !interest_corrections.skipped ? { interest_corrections } : {}),
      ...(subledger_integrity && subledger_integrity.results ? { subledger_integrity: subledger_integrity.results.map((r) => ({ as_of: r.as_of, ok: r.ok })) } : {}) };
  } catch (e) {
    await supabase.from('accounting_runs').update({ status: 'failed', error: e.message.slice(0, 2000), result: e.partial ? { partial: e.partial } : null }).eq('id', run_id);
    await event(supabase, run_id, 'failed', KAT, { stage: 'post', error: e.message, partial: e.partial || null });
    await ledger('failed', { error: e.message });
    console.error('[monthly_runs] post failed', JSON.stringify({ run_id, error: e.message }));
    throw e;
  }
}

async function hold(supabase, { run_id, actor, reason }) {
  if (!String(reason || '').trim()) throw Object.assign(new Error('a reason is required to hold a run'), { code: 'invalid_input' });
  const run = await must(supabase.from('accounting_runs').update({ status: 'held', held_reason: reason }).eq('id', run_id).eq('status', 'prepared').select('id'), 'hold');
  if (!run.length) throw Object.assign(new Error('only a prepared run can be held'), { code: 'invalid_state' });
  await event(supabase, run_id, 'held', actor, { reason });
  return { status: 'held' };
}

// Bank reconciliation: post the approved proposals exactly as prepared, re-run
// the engine on the live books (so the posted entries now match their bank
// lines), and store the reconciliation. The stored record is 'reconciled' only
// when it balances and nothing is open; otherwise it stays in progress.
async function postBankRec(supabase, run, { include, approver, actor }) {
  const B = require('../banking/monthly_rec');
  const proposals = run.preview.proposals || [];
  const unknown = include.filter((id) => !proposals.some((p) => p.id === id));
  if (unknown.length) throw Object.assign(new Error(`not proposals of this run: ${unknown.join(', ')}`), { code: 'invalid_input' });
  const inc = new Set(include);
  const posted = await B.postProposals(supabase, { community_id: run.community_id, proposals: proposals.filter((p) => inc.has(p.id)), actor: KAT, approver });
  const auto = await automation(supabase, run.community_id, 'bank_reconciliation');
  const r = await B.runAccountMonth(supabase, { community_id: run.community_id, bank_account_id: run.subject_id, period_end: lastOfMonth(run.period_month), settings: (auto && auto.settings) || {}, codings: run.preview.codings || [] });
  if (r.status === 'blocked') throw Object.assign(new Error(`cannot store: ${r.exceptions.filter((e) => e.severity === 'blocking').map((e) => e.text).join(' ')}`), { code: 'blocked' });
  const stored = await B.storeReconciliation(supabase, { community_id: run.community_id, r, run_id: run.id, actor });
  const p0 = run.totals || {};
  return { posted_entries: posted, not_approved: proposals.filter((p) => !inc.has(p.id)).map((p) => p.id), reconciliation: stored, status: r.status, standing: stored.standing, totals: r.totals,
    open_exceptions: r.exceptions.filter((e) => e.severity !== 'info'), report: B.reportText(r),
    // The approved workpaper, exactly as stored at approval. A posted run is permanent (migration 510
    // guard), so this is the version a PDF or a later review reproduces, whatever changes afterwards.
    // Items carry their bank line ids (statements are superseded, never deleted) and GL line ids
    // (posted lines are immutable, migration 529).
    workpaper: { version: 1, account: r.account, period_start: r.period_start, period_end: r.period_end, statement: r.statement, totals: r.totals,
      items: r.items, exceptions: r.exceptions, cleared_since_prior: r.cleared_since_prior, voided_since_prior: r.voided_since_prior,
      standard: r.standard, completion: r.completion, unlinked_corrections: r.unlinked_corrections,
      reconciliation_id: stored.reconciliation_id, standing: stored.standing, standing_reasons: stored.standing_reasons },
    changed_since_prepared: ['bank_ending_cents', 'gl_ending_cents', 'difference_cents'].filter((k) => p0[k] !== r.totals[k]) };
}

// refresh: re-prepare a run nobody has approved (prepared / held / failed) on the current books,
// e.g. after an entry was booked or a coding supplied. Preparation, not approval: Kat supersedes
// the old run and prepares the same month again; the request is recorded with who asked.
async function refresh(supabase, { run_id, requested_by, codings = null, items = null, by = null }) {
  assertProvenance(by, CLAUDE_PROVENANCE.has(by && by.provenance) ? claudeCodeActor() : KAT);
  const run = await must(supabase.from('accounting_runs').select('*').eq('id', run_id).single(), 'run');
  if (!['prepared', 'held', 'failed'].includes(run.status)) throw Object.assign(new Error('run is ' + run.status + '; only an unapproved run can be refreshed'), { code: 'invalid_state' });
  // Interest corrections are recalculated, never resubmitted as they were.
  const sub = (run.preview && run.preview.submitted) || [];
  if (run.process === 'journal_entry' && !(Array.isArray(items) && items.length) && sub.length && sub.every((i) => require('./interest_corrections').isCorrection(i.id)))
    return require('./interest_corrections').prepareCorrections(supabase, { community_id: run.community_id, reason: 'refresh requested by ' + requested_by, by });
  // Work Claude Code does is labeled as Claude Code's; Kat's label is for Kat's own code paths only.
  const actor = CLAUDE_PROVENANCE.has(by.provenance) ? claudeCodeActor('refresh of a Kat run, requested by ' + requested_by) : KAT + ' (refresh requested by ' + requested_by + ')';
  await supersede(supabase, { run_id, actor, reason: 'Refreshed on the current books at the request of ' + requested_by + '.' });
  const keep = codings == null ? ((run.preview && run.preview.codings) || []) : codings;
  // A held journal entry corrected by Kat comes back with its corrected items (same ids: it can
  // still post only once); otherwise the run is re-prepared exactly as submitted.
  const nextItems = Array.isArray(items) && items.length ? items : (run.preview && run.preview.submitted) || [];
  // A bank reconciliation or cutoff month whose run already posted is refreshed as a FOLLOW-UP for the items still
  // unposted (2026-11-29): otherwise prepare would hand back the posted run.
  return prepare(supabase, { community_id: run.community_id, process: run.process, period_month: run.period_month, run_date: run.run_date, subject_id: run.subject_id || null, actor, force: true, codings: keep, items: nextItems, follow_up: FOLLOW_UP.has(run.process), by });
}

// supersede a held or failed run so the month can be prepared again.
async function supersede(supabase, { run_id, actor, reason }) {
  const run = await must(supabase.from('accounting_runs').update({ status: 'superseded', held_reason: reason || 'superseded' }).eq('id', run_id).in('status', ['held', 'failed', 'prepared']).select('id'), 'supersede');
  if (!run.length) throw Object.assign(new Error('only a prepared, held or failed run can be superseded'), { code: 'invalid_state' });
  await event(supabase, run_id, 'superseded', actor, { reason });
  return { status: 'superseded' };
}

// Daily scheduler tick: for each enabled community + process, prepare the
// current month's run once (on or after the 1st, Central time). The tick never approves a run itself:
// a prepared run goes to lib/authorization/standing.afterPrepared, which posts it only under Kat's
// recorded standing authority (migration 596); otherwise it waits for the owner's in-app approval. auto_post is not read by any
// posting path. The held-attorney accrual backstop only lists unless KAT_AUTO_ACCRUE_LEGAL=on.
// Open work for each blocked run (Ed 2026-12-02): one objective per (community, process, month), owned by Kat, with the
// blocking controls, a follow-up date (next business day) and escalation to Amanda when the follow-up has passed and the
// block is still there. Idempotent on subject_key; resolved by whoever clears the block (the next prepare finds no block).
const nextBusinessDay = (d) => { const x = new Date(`${day(d)}T12:00:00Z`); do { x.setUTCDate(x.getUTCDate() + 1); } while ([0, 6].includes(x.getUTCDay())); return x.toISOString().slice(0, 10); };
async function trackBlockers(supabase, items, { today = new Date(), deps = {} } = {}) {
  const O = deps.objectives || require('../team/objectives');
  const t = new Date(today).toISOString().slice(0, 10);
  const out = { opened: 0, escalated: 0, unchanged: 0 };
  for (const b of items) {
    const key = `kat_blocker:${b.community_id}:${b.process}:${String(b.period_month || '').slice(0, 7)}`;
    const what = `${b.process.replace(/_/g, ' ')} ${String(b.period_month || '').slice(0, 7)} is blocked by its controls: ${b.blocking.join(', ')}. Clear the blocks (the data or reconciliation each names), then Kat re-prepares on the event or the next accounting date.`;
    const { data: ex } = await supabase.from('objectives').select('id, next_action_due, accountable_persona').eq('subject_key', key).in('status', ['open', 'in_progress', 'waiting', 'blocked']).limit(1);
    const cur = (ex || [])[0];
    if (!cur) {
      const o = await O.openObjective(supabase, { communityId: b.community_id, title: `Kat: ${b.process.replace(/_/g, ' ')} ${String(b.period_month || '').slice(0, 7)} blocked`, goal: what, objectiveType: 'other', ownerPersona: 'kat', nextAction: what, nextActionDue: nextBusinessDay(t) });
      if (o) { await supabase.from('objectives').update({ subject_key: key, subject_refs: { run_id: b.run_id || null, blocking: b.blocking }, blocked_reason: b.blocking.join(', ').slice(0, 300) }).eq('id', o.id); out.opened += 1; }
    } else if (cur.next_action_due && String(cur.next_action_due).slice(0, 10) < t && cur.accountable_persona !== 'amanda') {
      await supabase.from('objectives').update({ accountable_persona: 'amanda', blocked_reason: b.blocking.join(', ').slice(0, 300) }).eq('id', cur.id);
      await O.advanceObjective(supabase, cur.id, { nextAction: `ESCALATED (past its follow-up date): ${what}`, nextActionDue: nextBusinessDay(t), actor: 'kat', note: 'still blocked' });
      out.escalated += 1;
    } else out.unchanged += 1;
  }
  return out;
}

async function dailyTick({ supabase, today = new Date(), logger = console, env = process.env } = {}) {
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' });
  const p = Object.fromEntries(fmt.formatToParts(today).map((x) => [x.type, x.value]));
  const pm = `${p.year}-${p.month}-01`;
  const autos = await must(supabase.from('community_accounting_automation').select('community_id, process, auto_post, settings').eq('enabled', true), 'automation list');
  const out = [];
  for (const a of autos) {
    // Configuration rows (closing_fees) are not monthly runs: not prepared, not a failure (2026-12-01).
    if (!SCHEDULED.has(a.process)) continue;
    // Kat works only for communities Bedrock currently manages (lib/community/lifecycle).
    const life = await require('../community/lifecycle').canDo('financials', a.community_id);
    if (!life.allowed) { out.push({ community_id: a.community_id, process: a.process, status: 'skipped', reason: life.reason }); continue; }
    if (a.process === 'bank_reconciliation') { out.push(...(await bankTick(supabase, a, p, logger))); continue; }
    if (a.process === 'account_reconciliation') {
      // The month just closed (2300 control): prepared once, on or after the 1st; read-only.
      const prev = new Date(Date.UTC(Number(p.year), Number(p.month) - 2, 1)).toISOString().slice(0, 10);
      try {
        const r = await prepare(supabase, { community_id: a.community_id, process: a.process, period_month: prev, run_date: pm, by: KAT_TICK });
        const sa = r.run && !r.existing ? await require('../authorization/standing').afterPrepared(supabase, r.run, { logger }) : null;
        out.push({ community_id: a.community_id, process: a.process, status: r.run ? r.run.status : (r.failed ? 'failed' : r.skipped || 'existing'), ...(r.run && (r.run.exceptions || []).some(BLOCKING) ? { run_id: r.run.id, period_month: r.run.period_month, blocking: (r.run.exceptions || []).filter(BLOCKING).map((e) => e.code) } : {}), ...(sa ? { standing: sa.decision } : {}) });
        if (r.failed) logger.error(`[kat_monthly_accounting] ${a.community_id} account_reconciliation ${prev} prepare FAILED: ${r.error}`);
      } catch (e) { logger.error(`[kat_monthly_accounting] ${a.community_id} account_reconciliation ${prev}: ${e.message}`); out.push({ community_id: a.community_id, process: a.process, status: 'failed', error: e.message }); }
      continue;
    }
    try {
      const r = await prepare(supabase, { community_id: a.community_id, process: a.process, period_month: pm, run_date: pm, by: KAT_TICK });
      // Standing authority (Ed 2026-11-28, migration 596): Kat posts it under her recorded authority when the policy
      // covers it (lib/authorization/standing decides; unusual work goes to Amanda, exceptions wait for Ed).
      const sa = r.run && !r.existing ? await require('../authorization/standing').afterPrepared(supabase, r.run, { logger }) : null;
      out.push({ community_id: a.community_id, process: a.process, status: r.run ? r.run.status : (r.failed ? 'failed' : r.skipped || 'existing'), ...(r.run && (r.run.exceptions || []).some(BLOCKING) ? { run_id: r.run.id, period_month: r.run.period_month, blocking: (r.run.exceptions || []).filter(BLOCKING).map((e) => e.code) } : {}), ...(r.failed && r.error ? { error: String(r.error).slice(0, 300) } : {}), ...(sa ? { standing: sa.decision } : {}) });
      // Missed months (Ed 2026-12-01): Kat prepares interest for every month since the policy start that never had a
      // run, through last month, as one catch-up run for the owner's approval. Blocked months are reported, not failed.
      if (a.process === 'interest') {
        const prevYm = new Date(Date.UTC(Number(p.year), Number(p.month) - 2, 1)).toISOString().slice(0, 7);
        try { const cu = await prepareInterestCatchUp(supabase, { community_id: a.community_id, through: prevYm, by: KAT_TICK }); out.push({ community_id: a.community_id, process: 'interest_catch_up', period_month: `${prevYm}-01`, status: cu.status, ...(cu.run_id ? { run_id: cu.run_id } : {}), ...(cu.blocking ? { blocking: cu.blocking.map((b) => `${b.month} ${b.code}`).slice(0, 12) } : {}) }); }
        catch (e) { logger.error(`[kat_monthly_accounting] ${a.community_id} interest catch-up: ${e.message}`); out.push({ community_id: a.community_id, process: 'interest_catch_up', status: 'failed', error: e.message }); }
      }
      if (r.failed) logger.error(`[kat_monthly_accounting] ${a.community_id} ${a.process} ${pm} prepare FAILED: ${r.error}`);
    } catch (e) { logger.error(`[kat_monthly_accounting] ${a.community_id} ${a.process} ${pm}: ${e.message}`); out.push({ community_id: a.community_id, process: a.process, status: 'failed', error: e.message }); }
  }
  // Attorney invoices held for the legal review are accrued in their own period once the
  // hold window ends, in every community (the review can still reclassify later).
  let legalAccruals = [];
  // Scheduled posting guard (Ed 2026-10-15): the tick only LISTS attorney invoices without an
  // accrual unless KAT_AUTO_ACCRUE_LEGAL=on; the listing lands in cron_runs for a person.
  const postLegal = String(env.KAT_AUTO_ACCRUE_LEGAL || '').trim().toLowerCase() === 'on';
  try { legalAccruals = await require('../ap/intake').accrueHeldLegalInvoices({ today, logger, post: postLegal }); }
  catch (e) { logger.error(`[kat_monthly_accounting] held attorney accruals: ${e.message}`); legalAccruals = [{ error: e.message }]; }
  const result = { period_month: pm, runs: out, legal_accruals: legalAccruals };

  // A failure is never a quiet success: after every item has had its turn, throw so the
  // scheduler records the run as failed (cron_runs.ok=false, with the failed items) and
  // retries on its next tick. Preparing is idempotent, so a retry redoes only what failed.
  // Known accounting blockers (Ed 2026-12-02): a run held by its own controls (a gate, a missing statement, an
  // unreconciled month) is NOT a failure and NOT complete. Each is recorded as open work with an owner, a follow-up date
  // and escalation (trackBlockers), and is never retried on a timer; it is re-checked when its data arrives (events) or
  // on Kat's next accounting date. Only genuine system failures below fail the job (and the scheduler backs off).
  const blockers = out.filter((r) => Array.isArray(r.blocking) && r.blocking.length);
  let tracked = null;
  try { tracked = await trackBlockers(supabase, blockers, { today }); } catch (e) { logger.error(`[kat_monthly_accounting] blocker tracking failed: ${e.message}`); tracked = { error: e.message }; }
  result.open_blockers = blockers.length; result.blockers_tracked = tracked; result.work_complete = blockers.length === 0;
  const failed = out.filter((r) => r.status === 'failed').concat(legalAccruals.filter((r) => r && r.error));
  if (failed.length) throw Object.assign(new Error(`kat_monthly_accounting: ${failed.length} item(s) failed: ${failed.map((f) => `${f.process || 'legal_accrual'} ${f.invoice_id || f.subject_id || f.community_id || ''}: ${f.error || f.status}`).join('; ').slice(0, 800)}`), { summary: result });
  return result;
}

// Bank reconciliation tick: reconcile LAST month once its statement is imported.
// Until it is, nothing is prepared; from statement_due_day (default the 10th) a
// held run says the statement is missing, so Ed sees it (no silent gap). When
// the statement then arrives, Kat supersedes that held run and prepares.
async function bankTick(supabase, a, p, logger) {
  const out = [];
  const prev = new Date(Date.UTC(Number(p.year), Number(p.month) - 2, 1)).toISOString().slice(0, 10);
  const S = a.settings || {};
  const note = (ba, status, extra = {}) => out.push({ community_id: a.community_id, process: a.process, subject_id: ba, period_month: prev, status, ...extra });
  for (const ba of S.bank_account_ids || []) await bankAccountMonth(supabase, a, ba, prev, p, note, logger);
  return out;
}

// One account, one month: prepare its reconciliation once the statement is in (or, from the due
// day, a held run saying it is missing). Shared by the accounting-date tick and the upload event.
async function bankAccountMonth(supabase, a, ba, prev, p, note, logger, by = null) {
  const pe = lastOfMonth(prev);
  const S = a.settings || {};
  try {
    const live = await liveRun(supabase, a.community_id, 'bank_reconciliation', prev, ba);
    const { data: st, error } = await supabase.from('bank_statement_imports').select('id').eq('bank_account_id', ba).eq('status', 'completed').gte('statement_period_end', prev).lte('statement_period_end', pe).limit(1);
    if (error) throw new Error(`statement lookup: ${error.message}`);
    const have = st.length > 0;
    if (live) {
      // A run Kat could not complete (statement missing, incomplete or out of sequence) is
      // re-checked on each accounting date and statement upload; once the inputs are fixed she
      // supersedes it and prepares again. Any other live run is left for the person.
      const blocked = ['held', 'prepared'].includes(live.status) && (live.exceptions || []).some((e) => e.severity === 'blocking');
      if (!blocked || !have) { note(ba, live.status); return; }
      const B = require('../banking/monthly_rec');
      const now = await B.runAccountMonth(supabase, { community_id: a.community_id, bank_account_id: ba, period_end: pe, settings: S });
      if (now.status === 'blocked') { note(ba, live.status, { still_blocked: now.exceptions.filter((e) => e.severity === 'blocking').map((e) => e.code) }); return; }
      await supersede(supabase, { run_id: live.id, actor: KAT, reason: 'The bank statement inputs are now complete; preparing the reconciliation again.' });
    }
    if (!have && Number(p.day) < Number(S.statement_due_day || 10)) { note(ba, 'waiting_for_statement'); return; }
    const r = await prepare(supabase, { community_id: a.community_id, process: 'bank_reconciliation', period_month: prev, run_date: `${p.year}-${p.month}-${p.day}`, subject_id: ba, by: by || KAT_TICK });
    // Standing authority (migration 596): a clean reconciliation is posted and stored under Kat's authority.
    const sa = r.run && !r.existing ? await require('../authorization/standing').afterPrepared(supabase, r.run, { logger }) : null;
    note(ba, r.run ? r.run.status : (r.failed ? 'failed' : r.skipped || 'existing'), sa ? { standing: sa.decision } : undefined);
    if (r.failed) logger.error(`[kat_monthly_accounting] bank rec ${ba} ${prev} prepare FAILED: ${r.error}`);
  } catch (e) { logger.error(`[kat_monthly_accounting] bank rec ${ba} ${prev}: ${e.message}`); note(ba, 'failed', { error: e.message }); }
}

// Kat's accounting dates (Ed 2026-11-04: date-driven for the calendar, event-driven for data).
// The 1st prepares the month's runs; the statement due day (default the 10th) holds any bank
// reconciliation still missing its statement and redoes the 1st's work if it was missed.
// Between them the calendar has nothing for Kat: a statement upload (onStatementImported) and an
// approved bank reconciliation (onBankReconciled) wake her directly.
function accountingDays(env = process.env) {
  const d = String(env.KAT_ACCOUNTING_DAYS || '1,10').split(',').map((x) => Number(x.trim())).filter((x) => Number.isInteger(x) && x >= 1 && x <= 28);
  return d.length ? [...new Set(d)].sort((x, y) => x - y) : [1, 10];
}

const centralToday = (today) => Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(today).map((x) => [x.type, x.value]));

// Event: a bank statement was imported. If Kat reconciles that account, prepare (or re-prepare a
// blocked run for) the statement's month now, instead of waiting for a calendar date.
async function onStatementImported(supabase, { bank_account_id, statement_period_end, today = new Date(), logger = console } = {}) {
  if (!bank_account_id || !/^\d{4}-\d{2}-\d{2}/.test(String(statement_period_end || ''))) return { status: 'skipped', reason: 'no bank account or statement period' };
  const p = centralToday(today);
  const prev = firstOf(statement_period_end);
  if (lastOfMonth(prev) >= `${p.year}-${p.month}-${p.day}`) return { status: 'skipped', reason: 'the statement month has not ended' };
  const autos = await must(supabase.from('community_accounting_automation').select('community_id, process, settings').eq('process', 'bank_reconciliation').eq('enabled', true), 'automation list');
  const a = autos.find((x) => ((x.settings || {}).bank_account_ids || []).includes(bank_account_id));
  if (!a) return { status: 'skipped', reason: 'Kat does not reconcile this account' };
  const life = await require('../community/lifecycle').canDo('financials', a.community_id);
  if (!life.allowed) return { status: 'skipped', reason: life.reason };
  const out = [];
  await bankAccountMonth(supabase, a, bank_account_id, prev, p, (ba, status, extra = {}) => out.push({ community_id: a.community_id, process: 'bank_reconciliation', subject_id: ba, period_month: prev, status, ...extra }), logger, KAT_EVENT);
  return { status: 'checked', runs: out };
}

// Blockers that mean "the payment history is not complete or verified yet": they clear when receipts or bank work
// arrive, so an event re-checks them. Any other blocker (a closed period, a balance mismatch) waits for a person.
const INTEREST_WAITS = ['bank_not_reconciled', 'payment_history_incomplete', 'payment_history_unverified', 'unidentified_receipts_open', 'unmatched_receipts'];

// Event: a bank reconciliation was posted for a month-end (in-app approval or Kat's standing authority). The interest
// run dated the day after that month-end is re-checked with the SAME gate the run uses (paymentHistoryGate: a
// reconciled month, or one that balances with its open items carried, verifies the history). When the gate no longer
// blocks, Kat re-prepares the run on the current books; a run that does not exist yet (or failed) is prepared.
// Preparation only: nothing is approved or posted (Ed 2026-12-01; the interest pause, PR #628, stays).
async function onBankReconciled(supabase, { community_id, period_end, logger = console, by = KAT_EVENT, latestReceiptDate = null } = {}) {
  const x = new Date(`${day(period_end)}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + 1);
  return wakeInterest(supabase, { community_id, run_dates: [x.toISOString().slice(0, 10)], reason: `the bank reconciliation for ${day(period_end)} was posted`, logger, by, latestReceiptDate });
}

// Event (Ed 2026-12-01): homeowner receipts were recorded (a check recorded, a payments batch committed, payout
// contents ingested, receipts imported). Every open interest run of the community that waits on the payment history
// is re-checked now instead of on the next accounting date.
async function onReceiptsRecorded(supabase, { community_id, logger = console, by = KAT_EVENT, source = 'homeowner receipts were recorded' } = {}) {
  if (!community_id) return { status: 'skipped', reason: 'no community' };
  const runs = await must(supabase.from('accounting_runs').select('run_date').eq('community_id', community_id).eq('process', 'interest').in('status', ['prepared', 'held', 'failed']).limit(50), 'interest runs');
  const dates = [...new Set(runs.map((r) => day(r.run_date)))];
  if (!dates.length) return { status: 'skipped', reason: 'no open interest run' };
  return wakeInterest(supabase, { community_id, run_dates: dates, reason: source, logger, by, prepareMissing: false });
}

// For each run date: an open run blocked only by INTEREST_WAITS is refreshed once the gate no longer blocks; a missing
// or failed run is prepared (prepare is idempotent through liveRun). Never approves or posts.
// latestReceiptDate(run_date): the newest homeowner receipt the run would see (default: the interest preview's own).
async function wakeInterest(supabase, { community_id, run_dates, reason, logger = console, by = KAT_EVENT, prepareMissing = true, latestReceiptDate = null }) {
  const auto = await automation(supabase, community_id, 'interest');
  if (!auto || !auto.enabled) return { refreshed: [], prepared: [], still_blocked: [], skipped: 'interest is not enabled for this community' };
  const st = auto.settings || {};
  const I = require('../ar/monthly_interest');
  const out = { refreshed: [], prepared: [], still_blocked: [] };
  for (const rd of run_dates) {
    try {
      const open = await must(supabase.from('accounting_runs').select('id, run_date, status, exceptions').eq('community_id', community_id).eq('process', 'interest').eq('run_date', rd)
        .in('status', ['prepared', 'held', 'failed']).order('created_at', { ascending: false }).limit(1), 'open interest run');
      const run = open[0] || null;
      if (!run) {
        const live = await liveRun(supabase, community_id, 'interest', firstOf(rd));
        if (live || !prepareMissing) continue;   // approved or posted (or not asked to prepare): nothing to wake
      }
      const blockingNow = run ? (run.exceptions || []).filter(BLOCKING) : [];
      if (run && run.status !== 'failed' && blockingNow.some((e) => !INTEREST_WAITS.includes(e.code))) {
        out.still_blocked.push({ run_id: run.id, run_date: rd, blocking: blockingNow.map((e) => e.code), why: 'blocked by something other than the payment history; a person resolves it' });
        continue;
      }
      // The run's own gate on the current books.
      const latest = latestReceiptDate ? await latestReceiptDate(rd)
        : (await I.previewInterest(supabase, { community_id, run_date: rd, as_of_date: I.cutoffFor(st, rd), settings: st })).latest_receipt_date;
      const gate = (await paymentHistoryGate(supabase, { community_id, run_date: rd, latest_receipt_date: latest, settings: st })).filter((x) => x.severity === 'blocking');
      if (gate.length) { out.still_blocked.push({ run_id: run ? run.id : null, run_date: rd, blocking: gate.map((e) => e.code) }); continue; }
      if (run) {
        const x = await refresh(supabase, { run_id: run.id, requested_by: reason, by });
        out.refreshed.push({ from: run.id, to: x.run && x.run.id, status: x.run && x.run.status });
      } else {
        const x = await prepare(supabase, { community_id, process: 'interest', period_month: firstOf(rd), run_date: rd, actor: actorFor(by, reason), by });
        out.prepared.push({ run_id: x.run && x.run.id, status: x.run ? x.run.status : (x.skipped || (x.failed ? 'failed' : 'existing')) });
      }
    } catch (e) { logger.error(`[monthly_runs] interest wake ${community_id} ${rd}: ${e.message}`); out.still_blocked.push({ run_date: rd, error: e.message }); }
  }
  return out;
}

// "Prepare now" (Ed 2026-12-01): a person asks Kat to prepare a month's interest immediately, without waiting for
// the accounting-date tick. Refreshes the open run, or prepares one when none exists, and returns the run with the
// gate's blocking list. Preparation only.
async function prepareInterestNow(supabase, { community_id, run_date, requested_by, by }) {
  if (!/^\d{4}-\d{2}-01$/.test(String(run_date || ''))) throw Object.assign(new Error('run_date must be the 1st of a month (YYYY-MM-01)'), { code: 'invalid_input' });
  const open = await must(supabase.from('accounting_runs').select('id, status').eq('community_id', community_id).eq('process', 'interest').eq('run_date', run_date)
    .in('status', ['prepared', 'held', 'failed']).order('created_at', { ascending: false }).limit(1), 'open interest run');
  const r = open.length ? await refresh(supabase, { run_id: open[0].id, requested_by, by })
    : await prepare(supabase, { community_id, process: 'interest', period_month: run_date, run_date, actor: actorFor(by, `prepared now at the request of ${requested_by}`), by });
  const run = (r && r.run) || null;
  return { run, existing: !!(r && r.existing), skipped: (r && r.skipped) || null, failed: !!(r && r.failed), error: (r && r.error) || null,
    blocking: run ? (run.exceptions || []).filter(BLOCKING).map((e) => ({ code: e.code, text: e.text })) : [] };
}

// Interest for months never charged (Ed 2026-12-01: Kat prepares missed-month interest herself). Months run from the
// policy start (settings.effective_from, else the community's GL cutover) through `through`, less every month that has a
// live monthly interest run (that month belongs to the monthly run and is never charged twice). One journal-entry run;
// item ids are stable per owner-month (icu-<lot>-<YYYY-MM>) so an owner-month posts at most once, and only one catch-up
// run is open per community at a time. Refused while any month's payment history is incomplete or unverified (the same
// gate as the monthly run). Preparation only; the owner approves.
const CATCHUP_PREFIX = 'icu';
const CATCHUP_ID = new RegExp(`^${CATCHUP_PREFIX}-[0-9a-f]{8}-\\d{4}-\\d{2}$`);
const isCatchUpRun = (r) => ((((r || {}).preview || {}).submitted) || []).some((i) => CATCHUP_ID.test(String(i.id || '')));
async function prepareInterestCatchUp(supabase, { community_id, through, from = null, requested_by = null, by }) {
  assertProvenance(by, CLAUDE_PROVENANCE.has(by && by.provenance) ? claudeCodeActor() : KAT);
  if (!/^\d{4}-\d{2}$/.test(String(through || ''))) throw Object.assign(new Error('through must be YYYY-MM'), { code: 'invalid_input' });
  const C = require('../ar/interest_catchup');
  const openJe = await must(supabase.from('accounting_runs').select('id, status, preview').eq('community_id', community_id).eq('process', 'journal_entry').in('status', ['prepared', 'approved', 'held']), 'open journal entry runs');
  const openCatchUp = openJe.find(isCatchUpRun);
  if (openCatchUp) return { status: 'existing', run_id: openCatchUp.id, run_status: openCatchUp.status };
  const auto = await automation(supabase, community_id, 'interest');
  const startFrom = from || (auto && auto.settings && auto.settings.effective_from ? String(auto.settings.effective_from).slice(0, 7) : null);
  const { plan } = await C.planCatchUp(supabase, { community_id, from: startFrom, through, prefix: CATCHUP_PREFIX });
  const monthly = await must(supabase.from('accounting_runs').select('run_date').eq('community_id', community_id).eq('process', 'interest').in('status', ['prepared', 'approved', 'held', 'posted']), 'monthly interest runs');
  const owned = new Set(monthly.map((r) => day(r.run_date).slice(0, 7)));
  const keep = (ym) => !owned.has(ym);
  plan.items = plan.items.filter((i) => keep(String(i.posting_date).slice(0, 7)));
  plan.held = plan.held.filter((h) => keep(h.month));
  plan.blocking = plan.blocking.filter((b) => keep(b.month));
  const months = [...new Set(plan.items.map((i) => String(i.posting_date).slice(0, 7)))].sort();
  const summary = { months, owner_months: plan.items.length, interest_cents: plan.items.reduce((t, i) => t + Number(i._interest_cents || 0), 0), held: plan.held.length, left_to_monthly_runs: [...owned].sort() };
  if (plan.blocking.length) return { status: 'blocked', summary, blocking: plan.blocking.map((b) => ({ month: b.month, code: b.code, text: b.text })) };
  if (!plan.items.length) return { status: 'nothing_to_prepare', summary };
  const what = `interest catch-up ${months[0]} to ${months[months.length - 1]}${requested_by ? `, requested by ${requested_by}` : ''}`;
  const actor = CLAUDE_PROVENANCE.has(by.provenance) ? claudeCodeActor(what) : `${KAT} (${what})`;
  const r = await prepare(supabase, { community_id, process: 'journal_entry', period_month: `${through}-01`, actor, items: C.runItems(plan), by });
  if (r.failed || r.skipped) return { status: r.failed ? 'failed' : 'skipped', error: r.error || r.skipped, summary };
  return { status: r.existing ? 'existing' : 'prepared', run_id: r.run.id, run_status: r.run.status, summary };
}


module.exports = { POST_THEN_REVERSE, postThenReverse, receiptHoldLots, holdReceiptCandidates, receiptGateForItems, trackBlockers, scriptBy, KAT, KAT_TICK, KAT_EVENT, claudeCodeActor, assertProvenance, onReceiptsRecorded, prepareInterestNow, prepareInterestCatchUp, isCatchUpRun, PROCESSES, SCHEDULED, CONVERSION_TIE_PERIOD_END, conversionTie, chargedInterestCutoff, jeRunSubject, assertInAppApproval, refresh, prepare, approveAndPost, hold, supersede, dailyTick, accountingDays, onStatementImported, onBankReconciled, previewRecognition, postRecognition, lastOfMonth, carriedBankErrors, paymentHistoryGate };
