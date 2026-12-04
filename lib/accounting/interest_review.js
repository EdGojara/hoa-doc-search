// ============================================================================
// lib/accounting/interest_review.js  (Ed 2026-12-02: Kat's portfolio interest review)
// ----------------------------------------------------------------------------
// Ed: "Kat needs to review every homeowner account from August 1 through the statement cutoff, identify missing or
// incorrectly calculated interest, account for all payments and credits, and prepare the necessary interest runs for
// my approval ... actively resolve the outstanding receipt, payment history and reconciliation issues ... a
// consolidated report by association ... Once I approve the runs, Kat needs to post them, verify the homeowner
// ledgers and confirm the final balances to Amanda for statement generation." Not Eaglewood.
//
// Per association (ASSOCIATIONS, by account code; never Eaglewood), August 1 through the current month, on the ledger
// as it stands, with the association's own policy and the 12/2 exception policy (lib/ar/monthly_interest):
//   posted      interest already on the owner ledgers, by month
//   missing     owners the engine charges for a month that carries no interest for them (clean / held exception)
//   wrong       posted months the engine recalculates differently (reviewPostedInterest; corrections are
//               lib/accounting/interest_corrections' own run)
//   prepared    the unposted monthly runs (refreshed once under the 12/2 policy, lib/accounting/interest_presentation)
//               and ONE catch-up journal-entry run (icu-<lot>-<month>) for months already posted or never run
//   blockers    worked, not just listed: each bank account month whose statement is on file is reconciled through
//               Kat's own event path (monthly_runs.onStatementImported); 2420 unidentified receipts are listed with
//               the owner-ledger candidates of the same amount near the date; what only Ed can supply is one list
//   package     one owner request per association (owner_run_authorization.requestPackage) for the runs that pass
//               verification, else the one-time review note; verified runs post under Kat's standing interest authority
// The report is ONE objective (subject_key kat_interest_review:<fiscal_year>, owner Kat, accountable Amanda) with
// subject_refs.report. Run on demand (work tool review_portfolio_interest) and at most once a business day from
// Amanda's oversight sweep (builder_arc_deadlines, its 640 lease). After Ed approves and the runs post, the same pass
// verifies the ledgers against the engine and records Kat's balance-cutoff confirmation (lib/accounting/balance_cutoff).
// ============================================================================
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const usd = (c) => `$${(Number(c || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const must = async (q, w) => { const { data, error } = await q; if (error) throw new Error(`${w}: ${error.message}`); return data; };
const day = (d) => String(d || '').slice(0, 10);
const BY = Object.freeze({ provenance: 'teammate_independent', executor: 'kat_interest_review' });
// Ed 2026-12-02: WV, LOPF, CG, SCR, QR and AM. Never Eaglewood (1003), never the demo community.
const ASSOCIATIONS = Object.freeze(['1008', '1004', '1001', '1006', '1005', '1007']);
const FROM = '2026-08';
const REPORT_KEY = (fy) => `kat_interest_review:${fy}`;

// Ed's documented decisions and the governing documents (Ed 2026-12-02: "Verify the interest rates and grace periods
// against our documented decisions and governing documents before preparing the runs"). Ed's decision governs; a
// conflict with the documents is flagged in the report, never silently followed. A configured policy that differs
// from Ed's decision is NOT prepared.
const DECISIONS = Object.freeze({
  1008: { rate_bps: 1000, grace_days: 30, decision: 'Ed 12/1: everyone 10%', document: 'WV Declaration 6.11: 10% per annum on assessments unpaid 30 days after the due date', conflict: null },
  1004: { rate_bps: 1000, grace_days: 0, decision: 'Ed 12/1: LOPF 10%, no grace (historically established)', document: 'LOPF Declaration Art. III: Board sets the rate up to the lawful maximum; 2024 collection policy: usury maximum, else 1.5% per month', conflict: 'the documents allow a higher rate; Ed set 10% with no grace' },
  1001: { rate_bps: 1000, grace_days: 30, decision: 'Ed 12/1: everyone 10%', document: 'CG Sections 1-8 Declarations Art. VI (Section 8): 10% per annum after 30 days', conflict: null },
  1006: { rate_bps: 1000, grace_days: 30, decision: 'Ed 11/28: 10% per annum', document: 'SCR Declaration XIV.E.2: unpaid 30 days after due bear interest FROM THE DUE DATE at the lesser of 18% or the lawful maximum', conflict: 'the Declaration runs interest from the due date (the engine charges after the 30-day grace) and allows up to 18%; Ed set 10%' },
  1005: { rate_bps: 1000, grace_days: 30, decision: 'Ed 12/1: everyone should be 10% (supersedes 12%)', document: 'QR 1995 First Amendment 5(h): 12% per annum from the due date', conflict: 'the amendment states 12% from the due date; Ed set 10% with 30-day grace' },
  1007: { rate_bps: 1000, grace_days: 30, decision: 'Ed 12/1: everyone 10%', document: 'AM Declaration XV.F.2: 10% per annum from the due date', conflict: 'no interest policy row is configured for AM; nothing is calculated until Ed approves it' },
});
/** PURE: the configured policy against Ed's decision. */
function policyCheck(code, settings) {
  const d = DECISIONS[code];
  if (!d) return { ok: false, text: 'no documented decision on file' };
  if (!settings) return { ok: false, decision: d.decision, document: d.document, configured: null, conflict: d.conflict, text: 'no policy configured' };
  const okRate = Number(settings.rate_bps) === d.rate_bps; const okGrace = Number(settings.grace_days) === d.grace_days;
  return { ok: okRate && okGrace, decision: d.decision, document: d.document, configured: `${Number(settings.rate_bps) / 100}% / ${settings.grace_days}-day grace / ${settings.calc_cutoff || 'run date'}`, expected: `${d.rate_bps / 100}% / ${d.grace_days}-day grace`, conflict: d.conflict,
    text: okRate && okGrace ? 'configured as Ed decided' : `configured ${Number(settings.rate_bps) / 100}% / ${settings.grace_days} days differs from Ed's decision ${d.rate_bps / 100}% / ${d.grace_days} days: not prepared` };
}

function monthsThrough(from, through) { const out = []; let [y, m] = from.split('-').map(Number); const [ty, tm] = through.split('-').map(Number); while (y < ty || (y === ty && m <= tm)) { out.push(`${y}-${String(m).padStart(2, '0')}`); m++; if (m > 12) { m = 1; y++; } } return out; }

/** PURE: the month-by-month picture for one association from the engine's inputs. */
function analyze(inp, settings, months) {
  const I = require('../ar/monthly_interest');
  const cut = day(inp.community.gl_cutover_date || '2026-08-01');
  const monthOf = (r) => r.corrects_month || day(r.transaction_date).slice(0, 7);
  const posted = {};
  for (const r of inp.rows) if (r.charge_category === 'interest' && r.txn_type !== 'balance_brought_forward' && day(r.transaction_date) >= cut) posted[monthOf(r)] = (posted[monthOf(r)] || 0) + Number(r.amount_cents);
  const base = { ...inp, cutoverDate: inp.community.gl_cutover_date, settings };
  const byMonth = {};
  for (const ym of months) {
    const run = `${ym}-01`;
    const r = I.computeInterest({ ...base, runDate: run, asOfDate: I.cutoffFor(settings, run) });
    const live = r.items.filter((i) => !i.skip && i.interest_cents > 0);
    const clean = live.filter((i) => !i.exception); const held = live.filter((i) => i.exception);
    byMonth[ym] = { posted_cents: posted[ym] || 0, missing_clean: clean.length, missing_clean_cents: clean.reduce((t, i) => t + i.interest_cents, 0), held: held.length, held_cents: held.reduce((t, i) => t + i.interest_cents, 0),
      held_reasons: [...new Set(held.flatMap((i) => i.flags.filter((f) => (settings.exception_flags || I.EXCEPTION_FLAGS).includes(f.code)).map((f) => f.code)))], unmatched_receipts: r.unmatched.length };
  }
  const wrong = I.reviewPostedInterest(base).filter((w) => months.includes(w.month));
  return { byMonth, wrong: { count: wrong.length, net_cents: wrong.reduce((t, w) => t + w.correction_cents, 0), overcharged: wrong.filter((w) => w.correction_cents < 0).length, undercharged: wrong.filter((w) => w.correction_cents > 0).length } };
}

/** Bank account months whose statement is on file but not reconciled: reconciled now through Kat's own event path. */
async function workBankRecs(supabase, community_id, months) {
  const M = require('./monthly_runs');
  const auto = await must(supabase.from('community_accounting_automation').select('settings, enabled').eq('community_id', community_id).eq('process', 'bank_reconciliation').maybeSingle(), 'bank automation');
  const accounts = ((auto && auto.enabled && auto.settings) || {}).bank_account_ids || [];
  const out = [];
  for (const ba of accounts) {
    for (const ym of months) {
      const pm = `${ym}-01`; const pe = M.lastOfMonth(pm);
      if (pe >= new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date())) continue;
      const runs = await must(supabase.from('accounting_runs').select('id, status, exceptions').eq('community_id', community_id).eq('process', 'bank_reconciliation').eq('subject_id', ba).eq('period_month', pm).neq('status', 'superseded').order('created_at', { ascending: false }).limit(1), 'bank rec');
      const run = runs[0];
      if (run && run.status === 'posted') continue;
      const st = await must(supabase.from('bank_statement_imports').select('id, statement_period_end').eq('bank_account_id', ba).eq('status', 'completed').gte('statement_period_end', pm).lte('statement_period_end', pe).limit(1), 'statement');
      if (!st.length) { out.push({ bank_account_id: ba, month: ym, status: 'statement_missing', run_id: run ? run.id : null }); continue; }
      const blocked = run && (run.exceptions || []).some((e) => e && e.severity === 'blocking');
      if (run && !blocked) { out.push({ bank_account_id: ba, month: ym, status: run.status, run_id: run.id }); continue; }
      const r = await M.onStatementImported(supabase, { bank_account_id: ba, statement_period_end: st[0].statement_period_end });
      const got = ((r && r.runs) || [])[0] || {};
      out.push({ bank_account_id: ba, month: ym, status: got.status || r.status, still_blocked: got.still_blocked || undefined, worked: true });
    }
  }
  return out;
}

/** 2420 unidentified receipts with owner-ledger candidates (same amount within 10 days). Read only: a match is applied through the correction path. */
async function unidentified(supabase, community_id) {
  const U = require('../ar/unidentified_receipts_gate');
  const { items } = await U.loadOpenItems(supabase, community_id);
  const out = [];
  for (const it of (items || []).slice(0, 25)) {
    const amt = Math.abs(Number(it.open_cents || it.amount_cents || 0)); const d = day(it.posting_date);
    let cands = [];
    if (amt && d) {
      const lo = new Date(`${d}T00:00:00Z`); lo.setUTCDate(lo.getUTCDate() - 10); const hi = new Date(`${d}T00:00:00Z`); hi.setUTCDate(hi.getUTCDate() + 10);
      cands = await must(supabase.from('homeowner_check_receipts').select('id, property_id, amount_cents, received_date, status, check_number').eq('community_id', community_id).eq('amount_cents', amt).gte('received_date', lo.toISOString().slice(0, 10)).lte('received_date', hi.toISOString().slice(0, 10)).limit(3), 'receipt candidates');
    }
    out.push({ reference: it.reference || null, memo: it.memo || null, date: d, amount_cents: amt, candidates: cands.map((c) => ({ receipt_id: c.id, property_id: c.property_id, check_number: c.check_number, status: c.status })) });
  }
  return out;
}

// ---- what each gap actually blocks (Ed 12/2: "distinguish between missing bank statements needed to complete
// reconciliations and missing payment information that actually prevents accurate interest calculations") ----
// Owner receipts by how they reached the ledger. FROM_STATEMENT sources are recorded while reconciling the bank
// statement (a deposit identified on the statement becomes the owner's receipt); INDEPENDENT sources arrive on their
// own (scanned checks, Vantaca Pay payout contents, the Vantaca deposit register, closing payoffs).
const FROM_STATEMENT = new Set(['bank_reconciliation_receipt', 'kat_journal_entry', 'gl_attach_owner_row', 'none']);
const INDEPENDENT = new Set(['check_receipt', 'check_receipt_allocation', 'vantaca_pay_payout_contents', 'vantaca_deposit_register', 'closing_payoff']);

/** PURE: classify the gaps of one association.
 *  facts = { receiptSources: { source: count }, receivingAccounts: [{ id, label }], missingStatements: [{ bank_account_id, month }],
 *            unidentified: [{ reference, date, amount_cents }], latestReceipt, noReceiptsSince }
 *  -> { reconciliation_only: [...], payment_information: [...], owner_month_rule: { qualifies, why } } */
function classifyGaps(f) {
  const fromStatement = Object.entries(f.receiptSources || {}).filter(([k]) => !INDEPENDENT.has(k)).reduce((t, [, n]) => t + n, 0);
  const independent = Object.entries(f.receiptSources || {}).filter(([k]) => INDEPENDENT.has(k)).reduce((t, [, n]) => t + n, 0);
  const receiving = new Set((f.receivingAccounts || []).map((a) => a.id));
  const rec = []; const pay = [];
  for (const m of f.missingStatements || []) {
    const item = { kind: 'bank_statement', bank_account_id: m.bank_account_id, month: m.month };
    // A statement of an account that receives homeowner payments hides receipts whenever any receipt reaches the
    // ledger from statements; only an account with no homeowner receipts (or receipts only from independent sources
    // that cover it) is a reconciliation-only gap.
    if (receiving.has(m.bank_account_id) && fromStatement > 0) pay.push({ ...item, why: `this account receives homeowner payments and ${fromStatement} of ${fromStatement + independent} owner receipts since 8/1 were recorded from bank statements, so a payment in ${m.month} may be unrecorded until the statement is in` });
    else rec.push({ ...item, why: receiving.has(m.bank_account_id) ? 'every owner receipt here arrives from an independent source' : 'this account does not receive homeowner payments' });
  }
  for (const u of f.unidentified || []) pay.push({ kind: 'unidentified_receipt', reference: u.reference, date: u.date, amount_cents: u.amount_cents, why: 'a received payment not yet applied to its owner: any owner with principal could be the payer' });
  if (f.noReceiptsSince) pay.push({ kind: 'no_receipts_recorded', since: f.noReceiptsSince, why: `no owner receipt has been recorded since ${f.noReceiptsSince}` });
  // The owner-month rule (Ed 12/2): an owner-month may be calculated while a reconciliation is pending only if no
  // payment-information gap could hide that owner's payment. A statement-recorded receipt stream or an unapplied
  // receipt can hide ANY owner's payment, so it never qualifies; the control stays as strict as before.
  const qualifies = pay.length === 0;
  return { reconciliation_only: rec, payment_information: pay, owner_month_rule: { qualifies, why: qualifies ? 'only reconciliation-only gaps: owner-months are calculable; each run notes the reconciliation pending' : `payment-information gaps remain (${[...new Set(pay.map((p) => p.kind))].join(', ')}); no owner can be shown free of an unrecorded payment, so no run is presented for those months` } };
}

async function gapFacts(supabase, com, row, months) {
  const rows = [];
  for (let p = 0; p < 10; p++) {
    const { data, error } = await supabase.from('homeowner_transactions').select('id, transaction_date, src:raw_row_jsonb->>source').eq('community_id', com.id).eq('txn_type', 'payment').lt('amount_cents', 0).gte('transaction_date', `${FROM}-01`).order('id', { ascending: true }).range(p * 1000, p * 1000 + 999);
    if (error) throw new Error(`receipts: ${error.message}`);
    rows.push(...(data || [])); if (!data || data.length < 1000) break;
  }
  const receiptSources = {};
  for (const r of rows) receiptSources[r.src || 'none'] = (receiptSources[r.src || 'none'] || 0) + 1;
  const last = rows.reduce((m, r) => (day(r.transaction_date) > m ? day(r.transaction_date) : m), '');
  const M = require('./monthly_runs');
  const through = M.lastOfMonth(`${months[months.length - 1]}-01`);
  let receivingAccounts = [];
  try { receivingAccounts = (await require('../banking/homeowner_receiving_accounts').receivingAccounts(supabase, { community_id: com.id, through, lookbackDays: 365 })).required; } catch (_) { receivingAccounts = []; }
  return { receiptSources, receivingAccounts, latestReceipt: last || null, noReceiptsSince: rows.length ? null : `${FROM}-01`,
    missingStatements: (row.bank_recs || []).filter((b) => b.status === 'statement_missing').map((b) => ({ bank_account_id: b.bank_account_id, month: b.month })),
    unidentified: (row.unidentified || []).filter((u) => !u.error) };
}

/** One association: analyze, prepare, work blockers, present. */
async function reviewAssociation(supabase, com, { through, deps = {} }) {
  const I = require('../ar/monthly_interest');
  const IP = require('./interest_presentation');
  const M = deps.monthlyRuns || require('./monthly_runs');
  const row = { code: com.account_code, association: com.name, community_id: com.id };
  const auto = await must(supabase.from('community_accounting_automation').select('enabled, settings').eq('community_id', com.id).eq('process', 'interest').maybeSingle(), 'policy');
  row.policy = policyCheck(com.account_code, auto && auto.enabled ? auto.settings : null);
  if (!auto || !auto.enabled) return { ...row, status: 'no_policy', note: 'no interest policy is configured; nothing is calculated (Ed decides the policy)' };
  if (!row.policy.ok) return { ...row, status: 'policy_mismatch', note: row.policy.text };
  const settings = I.requirePolicy(auto.settings);
  const months = monthsThrough(FROM, through);
  const inp = await I.loadInputs(supabase, com.id);
  const a = analyze(inp, settings, months);
  row.months = a.byMonth; row.wrong = a.wrong;
  row.posted_cents = months.reduce((t, m) => t + a.byMonth[m].posted_cents, 0);
  row.missing_cents = months.reduce((t, m) => t + a.byMonth[m].missing_clean_cents, 0);
  row.held_cents = months.reduce((t, m) => t + a.byMonth[m].held_cents, 0);
  // Blockers first (they change what the runs can carry): bank months with statements on file.
  try { row.bank_recs = await workBankRecs(supabase, com.id, ['2026-07', ...months]); } catch (e) { row.bank_recs = [{ error: e.message }]; }
  try { row.unidentified = await unidentified(supabase, com.id); } catch (e) { row.unidentified = [{ error: e.message }]; }
  // Runs: unposted monthly runs stay the month's vehicle; posted or never-run months go to one catch-up run.
  const monthly = []; const catchUp = [];
  for (const ym of months) {
    const run = await IP.latestInterestRun(supabase, com.id, `${ym}-01`);
    if (run && run.status !== 'posted') monthly.push(`${ym}-01`); else if (a.byMonth[ym].missing_clean > 0) catchUp.push(ym);
  }
  let catch_up = null;
  if (catchUp.length) {
    const C = require('../ar/interest_catchup');
    const { plan } = await C.planCatchUp(supabase, { community_id: com.id, from: catchUp[0], through: catchUp[catchUp.length - 1], prefix: 'icu' });
    plan.items = plan.items.filter((i) => catchUp.includes(String(i.posting_date).slice(0, 7)));
    // Each month stands on its own (Ed 12/2: process everything verified): a month whose payment history is not verified
    // is held with its reason; the verified months are prepared.
    const blocking = plan.blocking.filter((b) => catchUp.includes(b.month));
    const heldMonths = [...new Set(blocking.map((b) => b.month))];
    plan.items = plan.items.filter((i) => !heldMonths.includes(String(i.posting_date).slice(0, 7)));
    const heldInfo = blocking.map((b) => ({ month: b.month, code: b.code, text: short(b.text, 300) }));
    if (!plan.items.length && heldInfo.length) catch_up = { status: 'blocked', months: catchUp, blocking: heldInfo };
    else if (plan.items.length) {
      const items = C.runItems(plan);
      const open = await must(supabase.from('accounting_runs').select('id, status, preview').eq('community_id', com.id).eq('process', 'journal_entry').in('status', ['prepared', 'held', 'failed']), 'open catch-up');
      const mine = open.find((r) => (((r.preview || {}).submitted) || []).some((i) => /^icu-/.test(String(i.id || ''))));
      const same = mine && JSON.stringify(((mine.preview || {}).submitted || []).map((i) => [i.id, (i.lines || [])[0] && i.lines[0].debit_cents]).sort()) === JSON.stringify(items.map((i) => [i.id, i.lines[0].debit_cents]).sort());
      const r = same ? { run: mine, existing: true } : mine ? await M.refresh(supabase, { run_id: mine.id, requested_by: 'Kat Reed (AI accounting manager), portfolio interest review', items, by: BY })
        : await M.prepare(supabase, { community_id: com.id, process: 'journal_entry', period_month: `${catchUp[catchUp.length - 1]}-01`, actor: `${M.KAT} (portfolio interest review: catch-up ${catchUp.join(', ')})`, items, by: BY });
      catch_up = r && r.run ? { status: r.run.status, run_id: r.run.id, months: catchUp.filter((m) => !heldMonths.includes(m)), held_months: heldInfo, items: items.length, interest_cents: plan.items.reduce((t, i) => t + Number(i._interest_cents || 0), 0), blocking: (r.run.exceptions || []).filter((e) => e.severity === 'blocking').map((e) => ({ code: e.code, text: short(e.text, 300) })) } : { status: 'not_prepared', error: r && (r.error || r.skipped) };
    } else catch_up = { status: 'nothing_to_prepare', months: catchUp };
  }
  row.catch_up = catch_up;
  // Present: refresh pre-policy monthly runs; one owner request (or the one-time review note) for this association.
  // Interest is a standard automated function (Ed 12/2): the runs are refreshed (never sent to anyone), then each one
  // that passes its checks posts under Kat's standing interest authority; nothing is emailed for approval or a block.
  let pres = null;
  try {
    pres = await (deps.presentInterestRuns || IP.presentInterestRuns)(supabase, { spec: [{ community_id: com.id, run_dates: monthly, catch_up_months: [] }], extraRunIds: catch_up && catch_up.run_id ? [catch_up.run_id] : [], by: BY, requested_by: 'Kat Reed (AI accounting manager), portfolio interest review', send: false });
  } catch (e) { pres = { error: e.message }; }
  row.runs = ((pres && pres.runs) || []).map((r) => ({ run_date: r.run_date, run_id: r.run_id, status: r.status, verified: r.verified, blocking: (r.issues || []).filter((i) => i.blocking).map((i) => i.code) }));
  row.presentation_error = (pres && pres.error) || null;
  row.posting = [];
  const SA = deps.standing || require('../authorization/standing');
  for (const id of [...row.runs.filter((r) => r.run_id && r.status === 'prepared' && !(r.blocking || []).length).map((r) => r.run_id), ...(catch_up && catch_up.run_id && catch_up.status === 'prepared' && !(catch_up.blocking || []).length ? [catch_up.run_id] : [])]) {
    try {
      const sa = await SA.authorize({ supabase, persona: 'kat', action_class: 'interest', community_id: com.id, items: [{ run_id: id }], evidence: { explanation: `Interest under ${com.name}'s configured policy (${row.policy.configured}), payment history verified for the month, exception owners held: Kat's portfolio interest review`, source: 'policy:community_accounting_automation.interest' } });
      const r0 = (sa.results || [])[0] || {};
      const after = await must(supabase.from('accounting_runs').select('status, result').eq('id', id).maybeSingle(), 'run after');
      row.posting.push({ run_id: id, decision: sa.decision, status: after && after.status, journal_references: after && after.result ? [after.result.journal_reference, ...((after.result.posted || []).map((p) => p && p.reference))].filter(Boolean).slice(0, 50) : [], interest_cents: after && after.result ? (after.result.interest_cents || null) : null, reasons: (r0.reasons || []).map((x) => x.text) });
    } catch (e) { row.posting.push({ run_id: id, decision: 'error', reasons: [short(e.message, 300)] }); }
  }
  try { const gf = await gapFacts(supabase, com, row, months); row.gaps = classifyGaps(gf); row.receipt_sources = gf.receiptSources; row.latest_receipt = gf.latestReceipt; }
  catch (e) { row.gaps = { error: e.message }; }
  // Remaining exceptions and what Kat does about each.
  const ex = [];
  for (const b of row.bank_recs || []) if (b.status === 'statement_missing') ex.push({ code: 'bank_statement_missing', text: `${b.month} statement for bank account ${String(b.bank_account_id).slice(0, 8)} is not on file`, kat: 'reconciles it as soon as the statement is uploaded (event)', needs_ed: `the ${b.month} bank statement (NewFirst online banking, PDF) uploaded to Banking` });
  else if (b.still_blocked) ex.push({ code: 'bank_rec_blocked', text: `${b.month} reconciliation of ${String(b.bank_account_id).slice(0, 8)} still blocked (${b.still_blocked.join(', ')})`, kat: 'works the blocking items in the reconciliation' });
  for (const u of row.unidentified || []) if (!u.error) ex.push({ code: 'unidentified_receipt', text: `${u.reference || 'receipt'} ${u.date} ${usd(u.amount_cents)} in 2420`, kat: u.candidates.length ? `matching to ${u.candidates.map((c) => `receipt ${String(c.receipt_id).slice(0, 8)}`).join(', ')} (same amount within 10 days); applied through the correction path with the evidence` : 'researching the deposit detail and owner ledgers for the payer', needs_ed: u.candidates.length ? null : 'the deposit detail (remittance or lockbox image) if the bank line carries no payer' });
  for (const r of row.runs) for (const code of r.blocking || []) ex.push({ code, text: `${day(r.run_date).slice(0, 7)} run ${String(r.run_id || '').slice(0, 8)} blocked by ${code}`, kat: code === 'bank_not_reconciled' ? 'reconciling the month (above)' : code === 'unidentified_receipts_open' ? 'clearing the 2420 items (above)' : 'completing the receipt history (imports on file)' });
  if (catch_up && catch_up.status === 'blocked') for (const b of catch_up.blocking) ex.push({ code: b.code, text: `catch-up ${b.month}: ${b.text}`, kat: 'clears the payment-history item, then prepares the catch-up' });
  if (a.wrong.count) ex.push({ code: 'posted_interest_differs', text: `${a.wrong.count} posted owner-month(s) recalculate differently (net ${usd(a.wrong.net_cents)}; ${a.wrong.overcharged} over, ${a.wrong.undercharged} under)`, kat: 'credits go to the interest-correction run for your approval; additional charges are listed for you, never prepared automatically' });
  const heldCodes = [...new Set(months.flatMap((m) => a.byMonth[m].held_reasons))];
  if (row.held_cents) ex.push({ code: 'held_exceptions', text: `${usd(row.held_cents)} held for a recorded reason (${heldCodes.join(', ')})`, kat: 'approved by name only; bankruptcy and returned payments stay held' });
  if (row.gaps && row.gaps.payment_information && row.gaps.payment_information.some((p) => p.kind === 'no_receipts_recorded')) ex.unshift({ code: 'no_receipts_recorded', text: `no owner receipt recorded since ${FROM}-01 in trustEd`, kat: 'locating the receipt records (bank statements, Vantaca deposit register and Vantaca Pay payout contents) for import', needs_ed: 'the operating account statements since 8/1 and the Vantaca deposit register and Vantaca Pay payout contents since 8/1 (Vantaca exports), with the operating account set up in Banking' });
  row.exceptions = ex.slice(0, 60);
  row.prepared_cents = (catch_up && catch_up.interest_cents) || 0;
  if (catch_up && catch_up.held_months) for (const h of catch_up.held_months) ex.push({ code: h.code, text: `catch-up ${h.month} held: ${h.text}`, kat: 'posts the month as soon as its payment history is verified' });
  row.expected_completion = ex.some((e) => e.needs_ed) ? 'held months post automatically once the listed items arrive' : ex.length ? 'held months post automatically once their blocking items clear' : 'complete';
  return row;
}

/** The whole portfolio, stored as Kat's report objective. */
async function runReview(supabase, { fiscal_year = 2027, through = null, deps = {} } = {}) {
  const thr = through || new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date()).slice(0, 7);
  const coms = await must(supabase.from('communities').select('id, name, account_code, management_status').in('account_code', ASSOCIATIONS), 'associations');
  const rows = [];
  for (const code of ASSOCIATIONS) {
    const com = coms.find((c) => c.account_code === code);
    if (!com || ['archived', 'terminated'].includes(com.management_status)) continue;
    try { rows.push(await reviewAssociation(supabase, com, { through: thr, deps })); }
    catch (e) { rows.push({ code, association: com.name, community_id: com.id, status: 'failed', error: short(e.message, 300) }); }
  }
  const edList = [...new Set(rows.flatMap((r) => (r.exceptions || []).map((e) => e.needs_ed).filter(Boolean).map((n) => `${r.association}: ${n}`)))];
  const report = { generated_at: new Date().toISOString(), generated_by: 'ai-team:kat', through: thr, associations: rows, ed_list: edList };
  const R = require('../amanda/request');
  const t = await R.attachOrOpen(supabase, { subjectKey: REPORT_KEY(fiscal_year), community: null, domain: 'accounting', title: `Kat: portfolio interest review, August 1 through ${thr}`, nextAction: 'kat: carry the prepared runs to posting on Ed\'s approval, clear the listed exceptions, then confirm the balance cutoffs', refs: null, ownerPersona: 'kat', accountablePersona: 'amanda', wakeReason: 'agent_followup', priority: 'high' });
  if (t.obj) {
    const o = await must(supabase.from('objectives').select('id, subject_refs').eq('id', t.obj.id).maybeSingle(), 'report');
    const BD = require('../team/business_days');
    await supabase.from('objectives').update({ subject_refs: { ...(o.subject_refs || {}), report }, next_action_due: BD.addBusinessDays(new Date().toISOString(), 1), last_activity_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq('id', o.id);
  }
  return { objective_id: t.obj && t.obj.id, report };
}

/** PURE: the report as text (one block per association). */
function reportText(report) {
  const lines = ['Rates and grace (Ed decision governs; conflicts flagged):'];
  for (const r of report.associations) if (r.policy) lines.push(`- ${r.association}: ${r.policy.decision}; configured ${r.policy.configured || 'none'}; ${r.policy.document}${r.policy.conflict ? `. CONFLICT: ${r.policy.conflict}` : ''}`);
  lines.push('');
  for (const r of report.associations) {
    if (['no_policy', 'failed', 'policy_mismatch'].includes(r.status)) { lines.push(`${r.association}: ${r.status}${r.error ? ` (${r.error})` : ''}${r.note ? ` (${r.note})` : ''}`); continue; }
    if (r.gaps && !r.gaps.error) lines.push(`${r.association} gaps: ${r.gaps.reconciliation_only.length} reconciliation-only, ${r.gaps.payment_information.length} payment-information; owner-month rule: ${r.gaps.owner_month_rule.why}`);
    lines.push(`${r.association}: posted ${usd(r.posted_cents)}; missing ${usd(r.missing_cents)} clean + ${usd(r.held_cents)} held; prepared ${[...(r.runs || []).map((x) => `${day(x.run_date).slice(0, 7)} ${String(x.run_id || '').slice(0, 8)}`), r.catch_up && r.catch_up.run_id ? `catch-up ${String(r.catch_up.run_id).slice(0, 8)} ${usd(r.catch_up.interest_cents)}` : null].filter(Boolean).join(', ') || 'none'}${r.authorization_id ? `; sent to Ed ${String(r.authorization_id).slice(0, 8)}` : ''}; ${(r.exceptions || []).length} exception(s); completion: ${r.expected_completion}`);
  }
  if (report.ed_list.length) lines.push('', 'Needed from Ed:', ...report.ed_list.map((x) => `- ${x}`));
  return lines.join('\n');
}

/** Once a business day from Amanda's sweep (and after a run posts): review, then confirm cutoffs that are complete. */
async function runIfDue(supabase, { fiscal_year = 2027, now = new Date() } = {}) {
  const rows = await must(supabase.from('objectives').select('id, subject_refs').eq('subject_key', REPORT_KEY(fiscal_year)).limit(1), 'report');
  const last = rows[0] && rows[0].subject_refs && rows[0].subject_refs.report && rows[0].subject_refs.report.generated_at;
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(now);
  // The review runs once a business day; the balance cutoffs are re-checked on every sweep from the last report (a run that
  // posted since, or a receipt recorded, changes them; they were skipped here until 12/3 and went stale for the day).
  if (last && new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date(last)) === today) {
    let cutoffs = [];
    try { cutoffs = await confirmCutoffs(supabase, { fiscal_year, report: rows[0].subject_refs.report }); } catch (e) { console.warn('[interest_review] cutoff re-check failed', JSON.stringify({ error: e.message })); cutoffs = { error: e.message }; }
    return { skipped: 'already reviewed today', cutoffs };
  }
  const r = await runReview(supabase, { fiscal_year });
  const cutoffs = await confirmCutoffs(supabase, { fiscal_year, report: r.report });
  return { objective_id: r.objective_id, associations: r.report.associations.length, cutoffs };
}

/** After Ed's runs post: Kat records the balance-cutoff confirmation where the statement cutoff is set (never invented).
 *  Accounting readiness only (Ed 12/2): nothing here requests, builds or prints a statement run. */
async function confirmCutoffs(supabase, { fiscal_year, report }) {
  const out = [];
  for (const r of report.associations) {
    if (!r.community_id) continue;
    const sr = await must(supabase.from('statement_runs').select('balance_cutoff').eq('community_id', r.community_id).eq('fiscal_year', fiscal_year).order('created_at', { ascending: false }).limit(1), 'statement runs').catch(() => []);
    const cutoff = sr[0] && sr[0].balance_cutoff;
    if (!cutoff) { out.push({ association: r.association, status: 'no_cutoff_set' }); continue; }
    const c = await require('./balance_cutoff').confirmCutoff(supabase, { community_id: r.community_id, fiscal_year, cutoff_date: day(cutoff) });
    out.push({ association: r.association, status: c.state, objective_id: c.objective_id, open_items: c.open_items.length });
  }
  return out;
}

module.exports = { classifyGaps, FROM_STATEMENT, INDEPENDENT, DECISIONS, policyCheck, ASSOCIATIONS, REPORT_KEY, BY, monthsThrough, analyze, workBankRecs, unidentified, reviewAssociation, runReview, reportText, runIfDue, confirmCutoffs };
