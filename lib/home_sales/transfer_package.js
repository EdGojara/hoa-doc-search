// ============================================================================
// lib/home_sales/transfer_package.js  (Ed 2026-11-26: one approval for completed builder closings)
// ----------------------------------------------------------------------------
// Ed: "Prepare one consolidated approval package showing the ownership changes, their effective
// closing dates, the builder and buyer prorations and the buyer capitalization charges. Once
// authorized, execute the transfers and capitalization charges using the existing workflows,
// without duplicate assessments or fees. Do not require me to navigate and approve each lot."
//
// Nothing new posts here. The package only GROUPS the existing workflows behind one owner click:
//   transfer        the Ownership Review path: gateTransferProration (the proration the screen
//                   shows), approve_ownership_proposal (the one transfer path), afterTransfer
//                   (posts the builder's unbilled days and the buyer's share)
//   capitalization  one Kat journal-entry run (lib/accounting/journal_entry_runs), Dr 1300 /
//                   Cr 4020 per lot with the buyer's owner charge, approved through
//                   monthly_runs.approveAndPost with the signed-in owner's in-app approval
//
// Included: pending transfers whose seller is a builder under the proration program, on one of
// three paths (Ed 2026-11-28: every completed builder closing has a path; nothing is guessed):
//   standard     settled on/after the GL cutover, the proration is clean: the gate asks for
//                confirmation and afterTransfer posts it (as before)
//   held         settled on/after the cutover, the engine BLOCKS the proration: the transfer is
//                recorded now (the gate's blockedAck) and the calculation is staged against it for a
//                person (post_transfer_assessment_proration's own staging, nothing financial)
//   pre_cutover  settled before the cutover, with its closing packet on file, blocked only because
//                the settlement is Vantaca-era (settlement_before_conversion_baseline, and the
//                builder_coverage_missing that follows from it): the builder's days were billed in
//                the legacy books and that billing stands (no new builder charge); the buyer's share
//                is the engine's own homeowner_due_cents, posted by Kat on the first open date with a
//                memo naming the settlement (ledger and GL dates never fall before the cutover). Of
//                the engine's recognition months, those before the posting month were earned before
//                the cutover and never billed: they are recognized in the posting month; the rest is
//                deferred and released by the days it covers (a recognition schedule).
//   resale       (Ed 2026-11-28) a NON-builder closing whose scanned packet is on file, settled on/after
//                the cutover: the transfer at the packet's settlement date; NO proration (builder
//                prorations never apply to a resale); the seller's balance at settlement from the
//                ledger the transfer moves; any interest needed to settle the closing (the monthly
//                engine's own calculation, month by month: a run month the seller owned the lot and was
//                not charged as the engine would charge, or interest charged to the seller for a month
//                the buyer owned it); the buyer's capitalization fee and the transfer fees the
//                association configures (community_accounting_automation 'closing_fees'); the packet's
//                Association checks and the seller and buyer balances they leave. Needs migration 594.
// Everything else is listed as excluded with the reason (exception paths stay where they are).
// Recorded, not only transferred: a closing whose packet is on file gets its home_sales row
// (lib/home_sales/closing_sale), closed by approve_ownership_proposal in the transfer itself.
// Duplicate protection: the package fingerprint must match what the owner saw; each capitalization
// item id is stable per proposal (posts once); a lot already carrying a capitalization charge for
// the buyer, or a posted entry for that item, gets no second fee; the database refuses re-approval.
// The capitalization run is prepared only AFTER the transfers, so each fee lands on the buyer.
// ============================================================================
const crypto = require('crypto');

async function must(q, what) { const { data, error } = await q; if (error) throw new Error(`${what}: ${error.message}`); return data; }
const capItemId = (proposalId) => `capfee-${proposalId}`;
const capSourceRef = (communityId, proposalId) => `KATJE:${communityId}:${capItemId(proposalId)}`;
const prorationItemId = (proposalId) => `clospro-${proposalId}`;
const feeItemId = (proposalId, code) => `closfee-${proposalId}-${code}`;
const interestItemId = (proposalId, month) => `closint-${proposalId}-${month}`;
const MAX = 50;   // one Kat journal-entry run holds at most 50 entries
// A pre-cutover builder closing takes the package path only when the engine blocks it for these
// reasons alone (the settlement is Vantaca-era; the builder's coverage is therefore not in trustEd).
const PRE_CUTOVER_REASONS = new Set(['settlement_before_conversion_baseline', 'builder_coverage_missing']);
const firstOf = (d) => `${String(d).slice(0, 7)}-01`;
const ymd = (d) => String(d || '').slice(0, 10);

// PURE: the fingerprint of exactly what the owner is shown. A standard row hashes exactly as it
// always has (open requests keep their fingerprint); a held or pre-cutover row adds its path and
// what it posts (date, split) so a change to any of them is a different package.
function fingerprint(rows) {
  const core = rows.map((r) => {
    const base = [r.proposal_id, r.settlement_date, r.buyer, r.builder_adjustment_cents, r.homeowner_due_cents, r.capitalization_cents];
    if (!r.path || r.path === 'standard') return base;
    // A resale hashes what it transfers and charges. The title company's checks and the balances they
    // leave are shown, not authorized: a check recorded in Check Receipts meanwhile (its own
    // authorization) does not make the package stale.
    if (r.path === 'resale') {
      const st = r.settlement || {};
      return [...base, 'resale', r.seller_tenure_id, st.at_settlement_cents, (r.fees || []).map((f) => [f.code, f.amount_cents]), (st.interest || []).map((i) => [i.month, i.cents])];
    }
    return [...base, r.path, r.posting_date || null, r.accounting ? [r.accounting.recognized_now_cents, r.accounting.deferred_cents, r.accounting.legacy_builder_billed_cents] : null];
  });
  return crypto.createHash('sha256').update(JSON.stringify(core)).digest('hex');
}
const feeCents = (r) => (r.fees || []).reduce((t, f) => t + Number(f.amount_cents), 0);
const interestCents = (r) => ((r.settlement && r.settlement.interest) || []).reduce((t, i) => t + Number(i.cents), 0);
function totals(rows) {
  return rows.reduce((t, r) => ({ transfers: t.transfers + 1, builder_adjustment_cents: t.builder_adjustment_cents + r.builder_adjustment_cents,
    homeowner_due_cents: t.homeowner_due_cents + r.homeowner_due_cents, capitalization_cents: t.capitalization_cents + r.capitalization_cents,
    resales: t.resales + (r.path === 'resale' ? 1 : 0), closing_fee_cents: t.closing_fee_cents + feeCents(r), settlement_interest_cents: t.settlement_interest_cents + interestCents(r) }),
  { transfers: 0, builder_adjustment_cents: 0, homeowner_due_cents: 0, capitalization_cents: 0, resales: 0, closing_fee_cents: 0, settlement_interest_cents: 0 });
}
// Every new charge in the package (a settlement-interest credit reduces it).
const newCharges = (t) => t.builder_adjustment_cents + t.homeowner_due_cents + t.capitalization_cents + (t.closing_fee_cents || 0) + (t.settlement_interest_cents || 0);

// A capitalization charge already on the lot dated on/after this settlement, or Kat's entry for this proposal.
async function capitalizationAlready(supabase, { communityId, propertyId, proposalId, settlementDate }) {
  const je = await must(supabase.from('journal_entries').select('id').eq('source_reference', capSourceRef(communityId, proposalId)).neq('status', 'voided').limit(1), 'capitalization entry');
  if (je.length) return 'already posted for this closing';
  const ht = await must(supabase.from('homeowner_transactions').select('id, transaction_date').eq('property_id', propertyId).eq('txn_type', 'charge')
    .ilike('description', '%capitaliz%').gte('transaction_date', settlementDate).limit(1), 'capitalization charges');
  return ht.length ? 'a capitalization charge is already on this lot for this closing' : null;
}

// The first date on/after the GL cutover that falls in an open accounting period (the date a
// pre-cutover closing's entries carry). null when no open period exists.
async function firstOpenDate(supabase, communityId, cutover) {
  if (!cutover) return null;
  const per = await must(supabase.from('accounting_periods').select('period_start, period_end, status').eq('community_id', communityId).in('status', ['open', 'reopened'])
    .gte('period_end', cutover).order('period_start').limit(1), 'open accounting period');
  if (!per.length) return null;
  return ymd(per[0].period_start) > ymd(cutover) ? ymd(per[0].period_start) : ymd(cutover);
}

// What the legacy books billed the builder for the settlement year, as carried into trustEd
// (committed batches on the seller's own account; never a transfer proration). Evidence only.
async function legacyBuilderBilling(supabase, { sellerTenureId, yearStart, yearEnd }) {
  const rows = await must(supabase.from('homeowner_transactions').select('id, transaction_date, description, txn_type, charge_category, amount_cents, raw_row_jsonb, transaction_upload_batches!inner(status)')
    .eq('tenure_id', sellerTenureId).eq('transaction_upload_batches.status', 'committed').gte('transaction_date', yearStart).lte('transaction_date', yearEnd).limit(200), 'legacy builder billing');
  const hits = (rows || []).filter((r) => (r.raw_row_jsonb || {}).source !== 'transfer_proration' && Number(r.amount_cents) > 0
    && ['charge', 'balance_brought_forward'].includes(r.txn_type) && (r.charge_category === 'assessment' || (!r.charge_category && /assessment/i.test(String(r.description || '')))));
  return { cents: hits.reduce((t, r) => t + Number(r.amount_cents), 0), rows: hits.map((r) => ({ id: r.id, date: r.transaction_date, description: r.description, amount_cents: Number(r.amount_cents) })) };
}

// PURE: the accounting of a pre-cutover closing, from the engine's OWN plan (glLines and its
// homeowner_due_cents and recognition months). No new calculation: the builder's days stand as the
// legacy books billed them, the buyer's charge is the plan's, and the plan's months are split at the
// posting month (earlier months recognized now, the rest deferred). Returns { error } when it cannot.
function preCutoverAccounting(plan, { postingDate, legacyCents, glLines }) {
  if (!plan || !plan.applies || !plan.blocked) return { error: 'the engine does not hold this closing as pre-cutover' };
  const reasons = plan.blocked_reasons || [];
  const other = reasons.filter((r) => !PRE_CUTOVER_REASONS.has(r));
  if (!reasons.includes('settlement_before_conversion_baseline') || other.length) return { error: `the proration is held for another reason (${other.join(', ') || 'not a pre-cutover settlement'})` };
  if (!postingDate) return { error: 'no open accounting period on or after the GL cutover' };
  if (!(Number(legacyCents) > 0)) return { error: 'the legacy books show no builder assessment for this lot in the settlement year; a person decides what the builder owes (nothing is guessed)' };
  const ho = Number(plan.homeowner_due_cents || 0);
  if (!(ho > 0)) return { error: 'the plan has no buyer share to post' };
  const ids = { [plan.ar_account]: plan.ar_account, [plan.income_account]: plan.income_account };
  if (plan.deferral_account) ids[plan.deferral_account] = plan.deferral_account;
  // The engine's own GL lines, with the builder's charge left as billed (previously billed stands).
  const engine = glLines(ids, { ...plan, builder_adjustment_cents: 0 });
  const months = (plan.homeowner_recognition && plan.homeowner_recognition.months) || [];
  const pm = firstOf(postingDate);
  const earned = months.filter((m) => ymd(m.month) < pm);
  const later = months.filter((m) => ymd(m.month) >= pm);
  const recognizedNow = plan.deferral_account ? earned.reduce((t, m) => t + Number(m.cents), 0) : ho;
  const deferred = plan.deferral_account ? ho - recognizedNow : 0;
  if (plan.deferral_account && later.reduce((t, m) => t + Number(m.cents), 0) !== deferred) return { error: 'the recognition months do not sum to the buyer share' };
  const settled = ymd(plan.settlement_date);
  const lines = [];
  for (const l of engine) {
    const acct = l.account_id;
    if (l.debit_cents > 0) { lines.push({ account_number: acct, debit_cents: l.debit_cents, memo: `Prorated assessment ${plan.homeowner_period_start} to ${plan.homeowner_period_end}, settled ${settled}` }); continue; }
    if (plan.deferral_account && acct === plan.deferral_account) {
      if (recognizedNow > 0) lines.push({ account_number: plan.income_account, credit_cents: recognizedNow, memo: `Earned ${settled} to ${earned.length ? ymd(earned[earned.length - 1].through) : settled}, before the GL cutover; never billed in the legacy books; recognized at posting` });
      if (deferred > 0) lines.push({ account_number: plan.deferral_account, credit_cents: deferred, memo: `Unearned ${later.length ? ymd(later[0].from) : pm} to ${plan.homeowner_period_end}, settled ${settled}; released by the days it covers each month` });
    } else lines.push({ account_number: acct, credit_cents: l.credit_cents, memo: `Prorated homeowner assessment ${plan.fiscal_year}, settled ${settled}` });
  }
  const recognition = deferred > 0 ? { start_month: pm, term_months: later.length, period_start: postingDate > ymd(plan.homeowner_period_start) ? postingDate : ymd(plan.homeowner_period_start),
    period_end: ymd(plan.homeowner_period_end), months: later, amount_cents: deferred } : null;
  return { builder_adjustment_cents: 0, homeowner_due_cents: ho, legacy_builder_billed_cents: Number(legacyCents), recognized_now_cents: recognizedNow, deferred_cents: deferred,
    recognized_now_months: earned, lines, recognition, posting_date: postingDate, plan };
}

// ---- Resale closings (Ed 2026-11-28) ---------------------------------------------------------
// The transfer fees the association charges at a closing, besides the capitalization fee (e.g. an
// Adopt-A-School fee payable by the buyer). Configuration, never a community name in code:
// community_accounting_automation process 'closing_fees', settings.fees = [{ code, label,
// amount_cents, account_number, payable_by: 'buyer', applies_to: ['resale'], evidence }].
// An entry that is not exactly valid is reported and charges nothing (never guessed).
function closingFeesFrom(auto, kind = 'resale') {
  if (!auto || !auto.enabled) return { fees: [], problems: [] };
  const fees = []; const problems = [];
  for (const f of ((auto.settings || {}).fees || [])) {
    const ok = f && /^[a-z0-9_]{1,40}$/.test(String(f.code || '')) && String(f.label || '').trim() && Number.isInteger(Number(f.amount_cents)) && Number(f.amount_cents) > 0
      && /^\d{4}$/.test(String(f.account_number || '')) && f.payable_by === 'buyer';
    if (!ok) { problems.push(`closing fee ${f && f.code ? f.code : '?'} is not configured exactly (code, label, whole cents, a 4-digit account, payable by the buyer)`); continue; }
    if (Array.isArray(f.applies_to) && !f.applies_to.includes(kind)) continue;
    fees.push({ code: f.code, label: String(f.label).trim(), amount_cents: Number(f.amount_cents), account_number: String(f.account_number), payable_by: 'buyer', evidence: f.evidence || null });
  }
  return { fees, problems };
}
async function loadClosingFees(supabase, communityId, kind = 'resale') {
  const { data, error } = await supabase.from('community_accounting_automation').select('enabled, settings').eq('community_id', communityId).eq('process', 'closing_fees').maybeSingle();
  if (error) throw new Error(`closing fees: ${error.message}`);
  return closingFeesFrom(data, kind);
}
// A configured fee already charged for this closing: Kat's entry for the item, or the fee on the lot since the settlement.
async function closingFeeAlready(supabase, { communityId, propertyId, proposalId, settlementDate, fee }) {
  const je = await must(supabase.from('journal_entries').select('id').eq('source_reference', `KATJE:${communityId}:${feeItemId(proposalId, fee.code)}`).neq('status', 'voided').limit(1), 'closing fee entry');
  if (je.length) return 'already posted for this closing';
  const ht = await must(supabase.from('homeowner_transactions').select('id').eq('property_id', propertyId).eq('txn_type', 'charge')
    .ilike('description', `%${fee.label}%`).gte('transaction_date', settlementDate).limit(1), 'closing fee charges');
  return ht.length ? `the ${fee.label} is already on this lot for this closing` : null;
}

const usdPlain = (c) => `$${(Number(c) / 100).toFixed(2)}`;
const prevDay = (d) => { const x = new Date(`${ymd(d)}T00:00:00Z`); x.setUTCDate(x.getUTCDate() - 1); return x.toISOString().slice(0, 10); };
const monthOf = (r) => r.corrects_month || ymd(r.transaction_date).slice(0, 7);
// The monthly program's own interest (what the engine charges and corrects), never special terms or opening balances.
const monthlyInterest = (r, cutover) => r.charge_category === 'interest' && r.txn_type !== 'balance_brought_forward' && (!cutover || ymd(r.transaction_date) >= ymd(cutover))
  && !(r.interest_source === 'kat_journal_entry' && !r.corrects_month);
// The months the association ran its monthly interest (on any lot), up to this month.
function interestRunMonths(rows, cutover, today) {
  return [...new Set((rows || []).filter((r) => monthlyInterest(r, cutover)).map(monthOf))].filter((m) => m <= String(today).slice(0, 7)).sort();
}

/**
 * PURE. What a resale settles, on the ledger the transfer moves to the seller (sellerRows: the rows
 * of v_current_owner_ledger, which approve_ownership_proposal stamps to the seller tenure) with the
 * seller's tenure ending the day before settlement, as the transfer records it.
 *   at_settlement_cents  the seller's balance from rows dated before the settlement date
 *   after_settlement     rows dated on/after the settlement that stay on the seller (listed)
 *   interest             each month the engine's interest for the seller differs from what is
 *                        posted: { month, cents } (+ charge: a run month the seller owned the lot on
 *                        its run date; - credit: interest charged to the seller for a month the buyer
 *                        owned it). Same engine and policy as the monthly run (lib/ar/monthly_interest).
 *   interest_held        a month that would charge MORE on an account with an exception (bankruptcy,
 *                        legal, plan, returned payment, unapplied credit), or a waived month: for a person.
 *   title_paid_cents     the packet's Association checks not yet on the ledger
 *   expected_*           the seller and buyer balances once the transfer, the charges and those
 *                        checks are recorded (the buyer's charges are paid first, the rest goes to the
 *                        seller; a negative balance is a credit).
 */
function resaleSettlement({ sellerRows = [], sellerTenure, propertyId, settlementDate, cutover = null, interest = null, buyerChargesCents = 0, titlePaidCents = 0 }) {
  const settle = ymd(settlementDate);
  const sum = (xs) => xs.reduce((t, r) => t + Number(r.amount_cents), 0);
  const at = sellerRows.filter((r) => ymd(r.transaction_date) < settle);
  const after = sellerRows.filter((r) => ymd(r.transaction_date) >= settle);
  const lines = []; const held = [];
  if (interest && interest.settings && interest.engine) {
    const I = interest.engine;
    const rows = sellerRows.map((r) => ({ ...r, tenure_id: sellerTenure.id }));
    const tenures = [{ id: sellerTenure.id, property_id: propertyId, kind: 'owner', start_date: sellerTenure.start_date || null, end_date: prevDay(settle) }];
    for (const m of interest.runMonths || []) {
      const run = `${m}-01`;
      if (sellerTenure.start_date && run < ymd(sellerTenure.start_date)) continue;
      const mine = rows.filter((r) => monthlyInterest(r, cutover) && monthOf(r) === m);
      if (mine.some((r) => !r.corrects_month && Number(r.amount_cents) < 0)) { held.push({ month: m, reason: 'interest was waived on this account for the month' }); continue; }
      const posted = sum(mine);
      let want = 0; let exception = null;
      if (run < settle) {
        const r = I.computeInterest({ rows: rows.filter((x) => !mine.includes(x)), tenures, properties: [{ id: propertyId }], runDate: run, asOfDate: I.cutoffFor(interest.settings, run),
          cutoverDate: cutover, settings: interest.settings, collections: interest.collections || [], enforcement: interest.enforcement || [], plans: interest.plans || [] });
        const it = r.items.find((x) => x.tenure_id === sellerTenure.id);
        want = it ? it.interest_cents : 0;
        if (it && it.exception) exception = it.flags.filter((f) => f.code !== 'already_charged').map((f) => f.code).join(', ');
      }
      const diff = want - posted;
      if (!diff) continue;
      if (exception && diff > 0) { held.push({ month: m, cents: diff, reason: `the account needs review (${exception}); not charged` }); continue; }
      lines.push({ month: m, cents: diff, basis: run < settle ? `the seller owned the lot on ${run}: ${usdPlain(want)} due by the policy, ${usdPlain(posted)} posted`
        : `the buyer owned the lot on ${run} (settled ${settle}): the ${usdPlain(posted)} charged to the seller is reversed` });
    }
  }
  const atCents = sum(at); const afterCents = sum(after); const intCents = lines.reduce((t, l) => t + l.cents, 0);
  const toBuyer = Math.min(Math.max(titlePaidCents, 0), Math.max(buyerChargesCents, 0));
  const toSeller = titlePaidCents - toBuyer;
  return { at_settlement_cents: atCents,
    after_settlement: after.map((r) => ({ id: r.id, date: ymd(r.transaction_date), amount_cents: Number(r.amount_cents), charge_category: r.charge_category || r.txn_type, description: String(r.description || '').slice(0, 120) })),
    after_settlement_cents: afterCents, interest: lines, interest_held: held, title_paid_cents: titlePaidCents, buyer_charges_cents: buyerChargesCents,
    title_to_buyer_cents: toBuyer, title_to_seller_cents: toSeller,
    expected_seller_cents: atCents + afterCents + intCents - toSeller, expected_buyer_cents: buyerChargesCents - toBuyer };
}

// The facts resale rows need, loaded once per package: the interest policy and the community ledger
// (the monthly engine's own loader, committed batches, paged).
async function resaleContext(supabase, communityId, deps = {}) {
  const I = deps.I || require('../ar/monthly_interest');
  const { data: auto, error } = await supabase.from('community_accounting_automation').select('enabled, settings').eq('community_id', communityId).eq('process', 'interest').maybeSingle();
  if (error) throw new Error(`interest policy: ${error.message}`);
  let settings = null;
  if (auto && auto.enabled) { try { settings = I.requirePolicy(auto.settings); } catch (_) { settings = null; } }
  const inp = await (deps.loadInputs || I.loadInputs)(supabase, communityId);
  const today = deps.today || new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date());
  return { I, settings, inp, today };
}

// The packet's Association checks not yet on the ledger (a recorded one is already in the seller's or buyer's rows).
async function packetTitlePaid(supabase, packet) {
  const CPK = require('./closing_packets');
  const checks = ((packet && packet.notes && packet.notes.checks) || []).filter((c) => c && Number(c.amount_cents) > 0 && c.classification !== 'BEDROCK_FEE' && !/bedrock/i.test(String(c.payee || '')));
  const receipts = await CPK.packetReceipts(supabase, packet.id);
  const receiptOf = (c) => receipts.find((r) => String(r.check_number || '') === String(c.check_number || '') && Number(r.amount_cents) === Number(c.amount_cents)) || null;
  const open = checks.filter((c) => { const r = receiptOf(c); return !(r && ['recorded', 'deposited', 'reconciled'].includes(r.status)); });
  return { cents: open.reduce((t, c) => t + Number(c.amount_cents), 0), checks: open.map((c) => ({ check_number: c.check_number, amount_cents: Number(c.amount_cents), receipt_id: (receiptOf(c) || {}).id || null, receipt_status: (receiptOf(c) || {}).status || null })) };
}

async function resaleRow(supabase, { communityId, p, address, sellerTenureId, packet, cutover, cap, ctx, deps }) {
  const SALE = deps.SALE || require('./closing_sale');
  const ten = await must(supabase.from('ownership_tenures').select('id, start_date').eq('id', sellerTenureId).maybeSingle(), 'seller tenure');
  const ids = await must(supabase.from('v_current_owner_ledger').select('id').eq('property_id', p.property_id).limit(5000), 'seller ledger');
  const set = new Set((ids || []).map((x) => x.id));
  const sellerRows = ctx.inp.rows.filter((r) => set.has(r.id));
  if (sellerRows.length !== set.size) return { error: `the seller's ledger did not load completely (${sellerRows.length} of ${set.size} rows); nothing is guessed` };
  let capCents = 0; let capNote = null;
  if (!cap.configured) capNote = `capitalization fee not configured (${cap.reason})`;
  else { capNote = await capitalizationAlready(supabase, { communityId, propertyId: p.property_id, proposalId: p.id, settlementDate: p.effective_start_date }); if (!capNote) capCents = cap.amount_cents; }
  const cfg = await (deps.loadClosingFees || loadClosingFees)(supabase, communityId, 'resale');
  if (cfg.problems.length) return { error: cfg.problems.join('; ') };
  const fees = []; const feeNotes = [];
  for (const f of cfg.fees) {
    const already = await closingFeeAlready(supabase, { communityId, propertyId: p.property_id, proposalId: p.id, settlementDate: p.effective_start_date, fee: f });
    if (already) feeNotes.push(already); else fees.push(f);
  }
  const paid = await (deps.packetTitlePaid || packetTitlePaid)(supabase, packet);
  const lot = (xs) => (xs || []).filter((x) => x.property_id === p.property_id);
  const st = resaleSettlement({ sellerRows, sellerTenure: ten || { id: sellerTenureId }, propertyId: p.property_id, settlementDate: p.effective_start_date, cutover,
    interest: ctx.settings ? { engine: ctx.I, settings: ctx.settings, runMonths: interestRunMonths(ctx.inp.rows, cutover, ctx.today), collections: lot(ctx.inp.collections), enforcement: lot(ctx.inp.enforcement), plans: lot(ctx.inp.plans) } : null,
    buyerChargesCents: capCents + fees.reduce((t, f) => t + f.amount_cents, 0), titlePaidCents: paid.cents });
  st.title_checks = paid.checks;
  if (!ctx.settings) st.interest_note = 'no interest policy is configured for this association; no interest is calculated';
  const seller = await SALE.tenureOwner(supabase, sellerTenureId);
  const notes = [];
  if (!(packet.notes && packet.notes.seller_name)) notes.push('the packet names no seller; the owner of record is the seller');
  if (st.expected_seller_cents < 0) notes.push(`the seller keeps a ${usdPlain(-st.expected_seller_cents)} credit after the closing (a refund or transfer is a separate decision; nothing moves under this package)`);
  if (st.expected_seller_cents > 0) notes.push(`the seller still owes ${usdPlain(st.expected_seller_cents)} after what the title company paid`);
  if (st.expected_buyer_cents > 0) notes.push(`the buyer owes ${usdPlain(st.expected_buyer_cents)} of the closing charges`);
  if (st.interest_held.length) notes.push(`interest held for a person: ${st.interest_held.map((h) => `${h.month}${h.cents ? ' ' + usdPlain(h.cents) : ''} (${h.reason})`).join('; ')}`);
  const intTotal = st.interest.reduce((t, i) => t + i.cents, 0);
  return { row: { proposal_id: p.id, property_id: p.property_id, address, settlement_date: p.effective_start_date, buyer: p.proposed_owner_name, seller: seller.name, seller_tenure_id: sellerTenureId,
    kind: 'resale', path: 'resale', builder_adjustment_cents: 0, homeowner_due_cents: 0, builder_prior_billed_cents: 0, capitalization_cents: capCents, capitalization_note: capNote,
    fees, fee_notes: feeNotes, settlement: st, packet_document_id: packet.id, differences: [], resale_notes: notes,
    path_note: `Resale (no proration). Seller balance at settlement ${usdPlain(st.at_settlement_cents)}${st.interest.length ? `; interest to settle ${usdPlain(intTotal)}` : ''}${fees.length ? `; ${fees.map((f) => `${f.label} ${usdPlain(f.amount_cents)} (buyer)`).join(', ')}` : ''}; title paid ${usdPlain(st.title_paid_cents)}; afterwards seller ${usdPlain(st.expected_seller_cents)}, buyer ${usdPlain(st.expected_buyer_cents)}${notes.length ? '. ' + notes.join('. ') : ''}.` } };
}

async function buildPackage(supabase, { communityId, deps = {} }) {
  const TP = deps.TP || require('../accounting/transfer_proration');
  const CS = deps.CS || require('../accounting/closing_statement');
  const SALE = deps.SALE || require('./closing_sale');
  const cutover = await (deps.cutover || require('../accounting/cutover').getGlCutoverDate)(supabase, communityId);
  const cap = await CS.loadCapitalization(supabase, communityId);
  const pend = await must(supabase.from('ownership_change_proposals').select('id, property_id, proposed_owner_name, effective_start_date, evidence, properties(street_address)')
    .eq('community_id', communityId).eq('status', 'pending').order('created_at').limit(500), 'pending transfers');
  const rows = []; const excluded = [];
  let openDate; let entriesReady; let resaleReady; let ctx;
  const preCutoverReady = async () => {
    // Migration 592 lets the closing-package authorization approve a pre-cutover closing's entry.
    if (entriesReady === undefined) { const { data, error } = await supabase.rpc('closing_package_entries_supported', {}); entriesReady = !error && data === true; }
    return entriesReady;
  };
  for (const p of pend) {
    const address = (p.properties && p.properties.street_address) || p.property_id;
    const out = (reason) => excluded.push({ proposal_id: p.id, address, settlement_date: p.effective_start_date || null, buyer: p.proposed_owner_name, reason });
    if (!p.effective_start_date) { out('no settlement date on the proposal'); continue; }
    // A historical conversion correction is never in a closing package: no fees, capitalization or proration (Ed 2026-12-02).
    if (require('./conversion').isConversionCorrection(p)) { out(require('./conversion').SKIP_NOTE); continue; }
    const pre = !!(cutover && String(p.effective_start_date) < String(cutover));
    const preReason = `dated before the GL cutover (${cutover}); stays on its exception path`;
    const openT = await must(supabase.from('ownership_tenures').select('id').eq('property_id', p.property_id).eq('kind', 'owner').is('end_date', null).limit(2), 'seller tenure');
    if (openT.length !== 1) { out(pre ? preReason : (openT.length ? 'more than one current owner on file' : 'no current owner on file; record the seller first')); continue; }
    const g = await TP.gateTransferProration(supabase, { propertyId: p.property_id, sellerTenureId: openT[0].id, settlementDate: p.effective_start_date, buyerName: p.proposed_owner_name });
    if (g.proceed) {
      // A resale (no builder proration) whose packet is on file is carried by the package (Ed 2026-11-28).
      if (pre) { out(preReason); continue; }
      const rp = await SALE.packetForClosing(supabase, { communityId, propertyId: p.property_id, settlementDate: p.effective_start_date });
      if (!rp) { out('not a builder closing under the proration program and no closing packet is on file for this settlement; approve it in Ownership Review'); continue; }
      if (resaleReady === undefined) { const { data, error } = await supabase.rpc('closing_package_resale_supported', {}); resaleReady = !error && data === true; }
      if (!resaleReady) { out('a resale with its closing packet on file: the resale path of the closing package needs migration 594'); continue; }
      if (!ctx) ctx = await (deps.resaleContext || resaleContext)(supabase, communityId, deps);
      const rr = await resaleRow(supabase, { communityId, p, address, sellerTenureId: openT[0].id, packet: rp, cutover, cap, ctx, deps });
      if (rr.error) { out(`resale: ${rr.error}`); continue; }
      rows.push(rr.row);
      continue;
    }
    const code = g.body && g.body.code;
    const plan = g.body && g.body.proration;
    let path = 'standard'; let accounting = null; let hold = null; let packet = null;
    if (code === 'proration_confirmation_required' && !pre) path = 'standard';
    else if (code === 'proration_blocked' && pre) {
      packet = await SALE.packetForClosing(supabase, { communityId, propertyId: p.property_id, settlementDate: p.effective_start_date });
      if (!packet) { out(`${preReason} (no closing packet is on file for this settlement)`); continue; }
      if (!(await preCutoverReady())) { out(`${preReason} (the pre-cutover closing path needs migration 592)`); continue; }
      if (openDate === undefined) openDate = await (deps.firstOpenDate || firstOpenDate)(supabase, communityId, cutover);
      const legacy = await (deps.legacyBuilderBilling || legacyBuilderBilling)(supabase, { sellerTenureId: openT[0].id, yearStart: plan.year_start, yearEnd: plan.year_end });
      accounting = preCutoverAccounting(plan, { postingDate: openDate, legacyCents: legacy.cents, glLines: TP.glLines });
      if (accounting.error) { out(`${preReason}: ${accounting.error}`); continue; }
      accounting.legacy_builder_rows = legacy.rows;
      path = 'pre_cutover';
    } else if (code === 'proration_blocked' && !pre) {
      path = 'held'; hold = (plan && plan.blocked_text) || [];
    } else { out(pre ? preReason : ((g.body && g.body.error) || 'the proration cannot be confirmed')); continue; }
    let capCents = 0; let capNote = null;
    if (!cap.configured) capNote = `capitalization fee not configured (${cap.reason})`;
    else {
      capNote = await capitalizationAlready(supabase, { communityId, propertyId: p.property_id, proposalId: p.id, settlementDate: p.effective_start_date });
      if (!capNote) capCents = cap.amount_cents;
    }
    const row = { proposal_id: p.id, property_id: p.property_id, address, settlement_date: p.effective_start_date, buyer: p.proposed_owner_name,
      seller: (plan.seller_names || []).join('; ') || plan.builder || null,
      builder_adjustment_cents: path === 'standard' ? Number(plan.builder_adjustment_cents || 0) : 0,
      homeowner_due_cents: path === 'standard' ? Number(plan.homeowner_due_cents || 0) : (path === 'pre_cutover' ? accounting.homeowner_due_cents : 0),
      builder_prior_billed_cents: path === 'pre_cutover' ? accounting.legacy_builder_billed_cents : Number(plan.builder_prior_billed_cents || 0), capitalization_cents: capCents, capitalization_note: capNote,
      differences: (plan.ownership && plan.ownership.difference_text) || [] };
    if (path !== 'standard') {
      row.path = path;
      if (path === 'held') { row.proration_hold = hold; row.path_note = `proration held for a person (${hold.join('; ') || 'blocked'}); the calculation is staged against the transfer, nothing is posted`; }
      if (path === 'pre_cutover') {
        row.posting_date = accounting.posting_date; row.accounting = accounting; row.packet_document_id = packet.id;
        row.homeowner_period = { start: plan.homeowner_period_start, end: plan.homeowner_period_end, days: plan.homeowner_days };
        row.path_note = `settled before the GL cutover; posted ${accounting.posting_date} (the first open date) with a memo naming the ${ymd(p.effective_start_date)} settlement`;
      }
    }
    rows.push(row);
  }
  rows.sort((a, b) => String(a.address).localeCompare(String(b.address)));
  if (rows.length > MAX) throw Object.assign(new Error(`${rows.length} transfers is more than one package holds (${MAX})`), { code: 'too_many' });
  return { community_id: communityId, cutover_date: cutover || null, capitalization: cap, rows, excluded, totals: totals(rows), fingerprint: fingerprint(rows) };
}

// Kat's journal-entry items for the capitalization fees of the transferred rows. A row settled
// before the GL cutover carries its posting_date (the first open date); the description names the
// settlement. `kind` says which closing the evidence describes (a builder sale, or a resale).
function capitalizationItems(rows, { communityName = '', kind = 'builder' } = {}) {
  return rows.filter((r) => r.capitalization_cents > 0).map((r) => {
    const dated = r.posting_date || r.settlement_date;
    const settled = dated !== r.settlement_date ? ` (settled ${r.settlement_date})` : '';
    const what = (r.kind || kind) === 'resale' ? 'Resale of the lot' : 'Initial homeowner purchase from the builder';
    return {
      id: capItemId(r.proposal_id), label: `Capitalization fee ${r.address}`, posting_date: dated,
      description: `Capitalization Fees - RE: Ownership Transfer, ${r.address}${settled}`.slice(0, 200),
      lines: [{ account_number: '1300', debit_cents: r.capitalization_cents, memo: r.buyer }, { account_number: '4020', credit_cents: r.capitalization_cents, memo: 'Capitalization Fee' }],
      homeowner: { property_id: r.property_id, charge_category: 'other' },
      evidence: { basis: `${what}, recorded ${r.settlement_date} (transfer ${r.proposal_id}); capitalization fee per the ${communityName || 'association'} rate on file, payable by the buyer${settled ? `; dated ${dated}, the first open date after the GL cutover` : ''}.`, proposal_id: r.proposal_id },
    };
  });
}

// Kat's journal-entry items for the buyer share of each transferred PRE-CUTOVER row (the lines
// preCutoverAccounting derived from the engine's plan). The 1300 line is the buyer's charge.
function prorationItems(rows, { communityName = '' } = {}) {
  return rows.filter((r) => r.path === 'pre_cutover' && r.accounting && r.accounting.homeowner_due_cents > 0).map((r) => ({
    id: prorationItemId(r.proposal_id), label: `Prorated assessment ${r.address}`, posting_date: r.posting_date,
    description: `Prorated ${String(r.settlement_date).slice(0, 4)} assessment, new owner from ${r.settlement_date}, ${r.address} (settled ${r.settlement_date}; recorded at the first open date)`.slice(0, 200),
    lines: r.accounting.lines.map((l) => ({ ...l })),
    homeowner: { property_id: r.property_id, charge_category: 'assessment' },
    evidence: { basis: `Builder closing settled ${r.settlement_date}, before the GL cutover (transfer ${r.proposal_id}). Buyer share from the ${communityName || 'association'} proration engine (transfer_proration_plan homeowner_due_cents ${r.accounting.homeowner_due_cents}, ${r.homeowner_period ? r.homeowner_period.days : '?'} days); the builder's days stand as the legacy books billed them (${r.accounting.legacy_builder_billed_cents} cents).`, proposal_id: r.proposal_id, ...(r.packet_document_id ? { source: `closing packet ${r.packet_document_id}` } : {}) },
  }));
}

// Kat's journal-entry items for the configured transfer fees of each transferred RESALE row: the
// buyer's charge, dated the settlement date (the buyer's tenure starts that day).
function closingFeeItems(rows) {
  return rows.filter((r) => r.path === 'resale').flatMap((r) => (r.fees || []).map((f) => ({
    id: feeItemId(r.proposal_id, f.code), label: `${f.label} ${r.address}`, posting_date: r.settlement_date,
    description: `${f.label} - RE: Ownership Transfer, ${r.address} (buyer ${r.buyer})`.slice(0, 200),
    lines: [{ account_number: '1300', debit_cents: f.amount_cents, memo: r.buyer }, { account_number: f.account_number, credit_cents: f.amount_cents, memo: f.label }],
    homeowner: { property_id: r.property_id, charge_category: 'other' },
    evidence: { basis: `Resale recorded ${r.settlement_date} (transfer ${r.proposal_id}); ${f.label} ${usdPlain(f.amount_cents)} payable by the buyer at transfer, per the association's closing-fee configuration${f.evidence ? ` (${f.evidence})` : ''}.`, proposal_id: r.proposal_id, source: `closing packet ${r.packet_document_id}` },
  })));
}

// Kat's journal-entry items for the interest that settles each transferred RESALE row: one per month,
// on the SELLER's tenure, tagged with the month it settles (the monthly engine counts it in that month,
// so nothing is charged twice). Dated the day it is prepared, like an interest correction.
function settlementInterestItems(rows, { today, incomeAccount = '4030' } = {}) {
  return rows.filter((r) => r.path === 'resale').flatMap((r) => ((r.settlement && r.settlement.interest) || []).map((i) => {
    const amt = Math.abs(i.cents); const credit = i.cents < 0; const memo = `Settlement interest ${i.month} ${r.address}`;
    return { id: interestItemId(r.proposal_id, i.month), label: `Settlement interest ${i.month} ${r.address}: ${credit ? 'credit' : 'charge'} ${usdPlain(amt)}`, posting_date: today,
      description: `Interest ${i.month} settled at the ${r.settlement_date} closing, ${r.address}: ${credit ? 'credit' : 'charge'} ${usdPlain(amt)} (seller)`.slice(0, 200),
      lines: credit ? [{ account_number: incomeAccount, debit_cents: amt, memo }, { account_number: '1300', credit_cents: amt, memo }] : [{ account_number: '1300', debit_cents: amt, memo }, { account_number: incomeAccount, credit_cents: amt, memo }],
      homeowner: { property_id: r.property_id, charge_category: 'interest', corrects_month: i.month, tenure_id: r.seller_tenure_id },
      evidence: { basis: `Resale settled ${r.settlement_date} (transfer ${r.proposal_id}): ${i.basis}. The monthly interest engine and the association's policy; the original rows are unchanged.`, proposal_id: r.proposal_id } };
  }));
}

// After the buyer-share entry of a pre-cutover row posts: the recognition schedule that releases its
// deferred part (lib/accounting/transfer_proration recognitionScheduleRow, from the plan's months
// from the posting month on). Once per entry (found by its journal entry).
async function ensurePreCutoverRecognition(supabase, { communityId, row, TP }) {
  const rec = row.accounting && row.accounting.recognition;
  if (!rec) return { status: 'not_needed' };
  const je = await must(supabase.from('journal_entries').select('id, reference, status').eq('community_id', communityId).eq('source_reference', `KATJE:${communityId}:${prorationItemId(row.proposal_id)}`).eq('status', 'posted').limit(1), 'buyer share entry');
  if (!je.length) return { status: 'entry_not_posted' };
  const found = await must(supabase.from('recognition_schedules').select('id').eq('source_journal_entry_id', je[0].id).limit(1), 'recognition schedule');
  if (found.length) return { status: 'exists', schedule_id: found[0].id };
  const plan = row.accounting.plan;
  const inc = await must(supabase.from('chart_of_accounts').select('id').eq('community_id', communityId).eq('account_number', plan.income_account).limit(1), 'income account');
  if (!inc.length) throw new Error(`income account ${plan.income_account} missing`);
  const sched = TP.recognitionScheduleRow({ ...plan, homeowner_due_cents: rec.amount_cents, homeowner_recognition: { ...plan.homeowner_recognition, start_month: rec.start_month, term_months: rec.term_months, period_start: rec.period_start, period_end: rec.period_end, months: rec.months } },
    { communityId, proposalId: row.proposal_id, homeownerRowId: null, journalEntryId: je[0].id, incomeAccountId: inc[0].id });
  const ins = await must(supabase.from('recognition_schedules').insert({ ...sched, created_by: 'closing_package (pre-cutover)' }).select('id').single(), 'recognition schedule insert');
  return { status: 'created', schedule_id: ins.id, journal_reference: je[0].reference };
}

/**
 * A closing recorded OUTSIDE the package (Home Sales record-closing, e.g. a resale): its buyer's
 * capitalization fee becomes Kat's journal-entry item (the same capitalizationItems and duplicate
 * guards), PREPARED in Kat's queue for the owner's authorization (accounting_runs scope,
 * scripts/request_owner_run_authorization.js). Never posted here.
 * Returns { status: 'prepared'|'existing'|'already'|'not_configured'|'skipped', run_id?, item_id?, note? }.
 */
async function prepareClosingCapitalization(supabase, { communityId, proposalId, propertyId, address, settlementDate, buyer, kind = 'resale', deps = {} }) {
  const CS = deps.CS || require('../accounting/closing_statement');
  const R = deps.R || require('../accounting/monthly_runs');
  const cap = await CS.loadCapitalization(supabase, communityId);
  if (!cap.configured) return { status: 'not_configured', note: `capitalization fee not configured (${cap.reason})` };
  const already = await capitalizationAlready(supabase, { communityId, propertyId, proposalId, settlementDate });
  if (already) return { status: 'already', note: already };
  const cutover = await (deps.cutover || require('../accounting/cutover').getGlCutoverDate)(supabase, communityId);
  let postingDate = settlementDate;
  if (cutover && String(settlementDate) < String(cutover)) postingDate = await (deps.firstOpenDate || firstOpenDate)(supabase, communityId, cutover);
  if (!postingDate) return { status: 'skipped', note: 'no open accounting period on or after the GL cutover' };
  const comm = await must(supabase.from('communities').select('name').eq('id', communityId).maybeSingle(), 'community');
  const items = capitalizationItems([{ proposal_id: proposalId, property_id: propertyId, address: address || propertyId, settlement_date: settlementDate, buyer, capitalization_cents: cap.amount_cents,
    ...(postingDate !== settlementDate ? { posting_date: postingDate } : {}) }], { communityName: comm && comm.name, kind });
  const prep = await R.prepare(supabase, { community_id: communityId, process: 'journal_entry', period_month: new Date().toISOString().slice(0, 8) + '01', actor: `${R.KAT} (closing recorded in Home Sales)`, items, by: { provenance: 'teammate_independent', executor: 'kat_home_sales' } });
  if (prep.skipped || prep.failed) return { status: 'skipped', note: prep.skipped || prep.error };
  // Standing authority (migration 596): Kat posts the capitalization fee under her closing-package authority.
  const sa = prep.run && !prep.existing && !deps.noStanding ? await require('../authorization/standing').afterPrepared(supabase, prep.run, { action_class: 'closing_package_accounting', evidence: { explanation: `Capitalization fee on the ${settlementDate} closing (${kind})`, source: `ownership_proposal:${proposalId}` } }) : null;
  return { status: sa && sa.decision === 'execute' ? 'posted' : prep.existing ? 'existing' : 'prepared', run_id: prep.run && prep.run.id, item_id: items[0].id, amount_cents: cap.amount_cents, posting_date: postingDate, ...(sa ? { standing: sa.decision } : {}) };
}

/**
 * Execute the package the owner saw. `owner` = { user_id, email } from the signed-in owner session.
 * Refuses when the package changed since it was shown. Each transfer runs through the existing
 * path; a failure is reported and never undoes the others. Capitalization fees (and a pre-cutover
 * closing's buyer share) post only for the lots whose transfer completed. A closing whose packet is
 * on file is recorded in Home Sales by the transfer itself.
 */
async function executePackage(supabase, { communityId, fingerprint: seen, owner, authorization = null, standing = null, deps = {} }) {
  // Three ways the package is approved, never mixed up: the signed-in owner's click (owner), the owner's verified
  // reply or chat authorization of Tessa's request (authorization, migration 583/596), or Reese's standing authority
  // (standing, migration 596: lib/authorization/standing checked the policy, settlement documents and limits; the
  // capitalization run then posts under Kat's closing-package authority, never as the owner).
  if (standing) {
    if (!standing.authority || !standing.authority.id || standing.persona !== 'reese') throw Object.assign(new Error('Reese and her standing authority are required'), { code: 'approval_required' });
  } else if (authorization) {
    if (authorization.status !== 'authorized' || authorization.scope !== 'closing_packages' || !authorization.authorized_by_email) throw Object.assign(new Error('no authorized closing package authorization'), { code: 'approval_required' });
  } else if (!owner || !owner.email) throw Object.assign(new Error('the signed-in owner is required'), { code: 'approval_required' });
  const TP = deps.TP || require('../accounting/transfer_proration');
  const R = deps.R || require('../accounting/monthly_runs');
  const SALE = deps.SALE || require('./closing_sale');
  const pkg = await buildPackage(supabase, { communityId, deps });
  if (!pkg.rows.length) throw Object.assign(new Error('nothing to approve'), { code: 'empty' });
  if (pkg.fingerprint !== seen) throw Object.assign(new Error('the package changed since it was shown; review it again'), { code: 'stale_package', package: pkg });
  if (authorization) {
    const authorized = new Set((authorization.items || []).map((i) => i.proposal_id));
    if (pkg.rows.length !== authorized.size || pkg.rows.some((r) => !authorized.has(r.proposal_id))) throw Object.assign(new Error('the package lists other transfers than the owner authorized'), { code: 'stale_package', package: pkg });
  }
  const reviewer = standing ? require('../authorization/standing_rules').approverLabel('reese', standing.authority)
    : authorization ? require('../authorization/owner_chat').ownerAuthLabel(authorization, 'Kat with Reese')
    : `${owner.email} (owner, transfer package ${pkg.fingerprint.slice(0, 8)})`;
  const results = []; const packets = [];
  for (const r of pkg.rows) {
    const res = { proposal_id: r.proposal_id, address: r.address, settlement_date: r.settlement_date, path: r.path || 'standard' };
    let sale = null;
    try {
      const openT = await must(supabase.from('ownership_tenures').select('id').eq('property_id', r.property_id).eq('kind', 'owner').is('end_date', null).single(), 'seller tenure');
      const blocked = r.path === 'held' || r.path === 'pre_cutover';
      if (r.path === 'resale' && openT.id !== r.seller_tenure_id) throw new Error('the owner of record changed since the package was built');
      const gate = await TP.gateTransferProration(supabase, { propertyId: r.property_id, sellerTenureId: openT.id, settlementDate: r.settlement_date, buyerName: r.buyer, confirmed: !blocked, blockedAck: blocked });
      if (!gate.proceed) throw new Error((gate.body && gate.body.error) || 'the proration gate refused');
      // Recorded in Home Sales: the packet's sale row, closed by the transfer itself.
      let packet = null;
      try { packet = await SALE.packetForClosing(supabase, { communityId, propertyId: r.property_id, settlementDate: r.settlement_date }); }
      catch (e) { console.warn('[transfer-package] packet lookup failed; transfer proceeds unlinked', JSON.stringify({ proposal: r.proposal_id, error: e.message })); }
      if (packet) {
        const linked = await must(supabase.from('home_sales').select('id').eq('source_document_id', packet.id).limit(1), 'packet sale');
        if (!linked.length) {
          const seller = await SALE.tenureOwner(supabase, openT.id);
          const o = await SALE.openClosingSale(supabase, { communityId, propertyId: r.property_id, fields: SALE.saleFieldsFromPacket({ packet, sellerContactId: seller.contact_id, sellerName: seller.name, buyerName: r.buyer, recordedBy: 'reese (owner closing package)' }) });
          if (o.error) throw new Error(o.error);
          sale = o;
        }
        packets.push(packet.id);
      }
      const { error } = await supabase.rpc('approve_ownership_proposal', { p_proposal_id: r.proposal_id, p_reviewed_by: reviewer, p_notes: 'Approved in the owner transfer package', p_settlement_date: r.settlement_date, ...(sale ? { p_home_sale_id: sale.saleId } : {}) });
      if (error) throw new Error(error.message);
      res.transferred = true;
      // Ownership ended: the seller's portal grants on this lot are revoked (Ed 2026-12-01).
      const pa = await require('../portal/owner_access').revokeAfterTransfer(supabase, r.proposal_id, 'transfer-package');
      if (pa.revoked.length) res.portal_access_revoked = pa.revoked.length;
      if (sale) res.home_sale_id = sale.saleId;
      else {
        // No filed packet: the transfer still gets its sale row (Ed 2026-11-30: package lots without a
        // packet never reached Home Sales). Record-keeping only; a failure here
        // never undoes the transfer, and the backfill records it on its next run.
        try {
          const hs = await SALE.ensureSaleForTransfer(supabase, { proposalId: r.proposal_id, recordedBy: reviewer, origin: 'Recorded from the owner transfer package' });
          if (hs.sale_id) res.home_sale_id = hs.sale_id;
          res.home_sale = hs.action;
        } catch (e) { res.home_sale = 'pending'; res.home_sale_error = e.message; console.error('[transfer-package] sale row not recorded (transfer stands)', JSON.stringify({ proposal: r.proposal_id, error: e.message })); }
      }
      if (r.path === 'pre_cutover') res.proration = 'package_entry';
      else if (r.path === 'resale') res.proration = 'not_applicable';
      else if (r.path === 'held') {
        // The engine's own staging: the calculation recorded against the transfer for a person, nothing financial.
        try { const st = await TP.postTransferProration(supabase, { proposalId: r.proposal_id, postedBy: reviewer }); res.proration = st.status === 'staged' || st.status === 'blocked' ? 'held_for_review' : st.status; }
        catch (e) { res.proration = 'held_for_review'; res.proration_error = e.message; }
      } else {
        const pr = await TP.afterTransfer(supabase, gate, { proposalId: r.proposal_id, postedBy: reviewer });
        res.proration = pr ? (pr.status || 'posted') : 'not_applicable';
        if (pr && pr.status === 'pending') res.proration_error = pr.error;
      }
    } catch (e) {
      res.transferred = res.transferred || false; res.error = e.message;
      if (!res.transferred && sale && sale.created) await SALE.removeUnclosedSale(supabase, sale.saleId);
    }
    results.push(res);
  }
  const done = new Set(results.filter((x) => x.transferred).map((x) => x.proposal_id));
  const comm = await must(supabase.from('communities').select('name').eq('id', communityId).maybeSingle(), 'community');
  const doneRows = pkg.rows.filter((r) => done.has(r.proposal_id));
  let intAcct = '4030';
  if (doneRows.some((r) => r.path === 'resale' && ((r.settlement && r.settlement.interest) || []).length)) {
    const ia = await must(supabase.from('community_accounting_automation').select('settings').eq('community_id', communityId).eq('process', 'interest').maybeSingle(), 'interest policy');
    intAcct = (ia && ia.settings && ia.settings.income_account_number) || '4030';
  }
  const today = deps.today || new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date());
  const items = [...capitalizationItems(doneRows, { communityName: comm && comm.name }), ...prorationItems(doneRows, { communityName: comm && comm.name }),
    ...closingFeeItems(doneRows), ...settlementInterestItems(doneRows, { today, incomeAccount: intAcct })];
  let capitalization = { prepared: 0, posted: 0 };
  if (items.length) {
    try {
      const prep = await R.prepare(supabase, { community_id: communityId, process: 'journal_entry', period_month: new Date().toISOString().slice(0, 8) + '01', actor: `${R.KAT} (owner transfer package)`, items, by: { provenance: 'teammate_independent', executor: 'kat_transfer_package' } });
      if (prep.skipped || prep.failed) throw new Error(prep.skipped || prep.error);
      const run = prep.run;
      capitalization = { run_id: run.id, prepared: items.length, posted: 0 };
      const ids = ((run.preview || {}).items || []).filter((i) => !i.already).map((i) => i.id);
      if (standing && !standing.capitalizationAuthority) throw Object.assign(new Error('no active Kat closing-package accounting authority; the capitalization run waits in her queue'), { code: 'approval_required' });
      const approval = standing ? { channel: 'standing_authority', authority_id: standing.capitalizationAuthority.id, persona: 'kat', evidence: { explanation: `Capitalization fees and buyer shares of the closing package ${pkg.fingerprint.slice(0, 8)} recorded by Reese`, source: `closing_package:${pkg.fingerprint}` } }
        : authorization ? { channel: 'owner_closing_package', authorization_id: authorization.id } : { channel: 'in_app', user_id: owner.user_id, email: owner.email };
      if (ids.length) await R.approveAndPost(supabase, { run_id: run.id, approval, include: ids });
      const after = await must(supabase.from('accounting_runs').select('status, result').eq('id', run.id).single(), 'capitalization run');
      capitalization.status = after.status;
      capitalization.posted = ((after.result || {}).posted || []).length;
    } catch (e) { capitalization.error = e.message; console.error('[transfer-package] capitalization not posted', JSON.stringify({ communityId, error: e.message })); }
  }
  // The deferred part of each pre-cutover buyer share is released by a recognition schedule.
  const recognition = [];
  for (const r of doneRows.filter((x) => x.path === 'pre_cutover')) {
    try { recognition.push({ proposal_id: r.proposal_id, ...(await (deps.ensureRecognition || ensurePreCutoverRecognition)(supabase, { communityId, row: r, TP })) }); }
    catch (e) { recognition.push({ proposal_id: r.proposal_id, status: 'failed', error: e.message }); console.error('[transfer-package] recognition schedule not created', JSON.stringify({ proposal: r.proposal_id, error: e.message })); }
  }
  // Reese's follow-through: each packet's item advances (recorded, accounting, checks), event-driven.
  for (const id of [...new Set(packets)]) {
    try { await (deps.advance || require('./closing_completion').advance)(supabase, id, { wakeReason: 'closing_recorded' }); }
    catch (e) { console.warn('[transfer-package] packet follow-through not refreshed', JSON.stringify({ documentId: id, error: e.message })); }
  }
  // The shared send gate (lib/team/work_requests, #519): any open work request carrying these packets is
  // verified through closing_completion.advance and its notice goes out through that gate (never from here).
  if (packets.length) {
    try { await (deps.onRecordsCompleted || require('../team/work_requests').onRecordsCompleted)(supabase, { closingDocumentIds: [...new Set(packets)] }); }
    catch (e) { console.warn('[transfer-package] completion hook failed', JSON.stringify({ error: e.message })); }
  }
  return { fingerprint: pkg.fingerprint, totals: pkg.totals, results, transferred: done.size, failed: results.length - done.size, capitalization, recognition };
}

// ----------------------------------------------------------------------------
// Owner Authorization Service (migration 583): the same package, requested by Tessa and approved
// by the owner's verified reply, then executed by executePackage above. No second package.
// ----------------------------------------------------------------------------
const usd = (c) => (Number(c) < 0 ? '-' : '') + '$' + (Math.abs(Number(c)) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const esc = (x) => String(x == null ? '' : x).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtDay = (d) => { const [y, m, dd] = String(d).slice(0, 10).split('-').map(Number); return `${m}/${dd}/${y}`; };

// PURE: the request items (numbered), each carrying the package fingerprint.
function authorizationItems(pkg) {
  return pkg.rows.map((r, i) => ({ n: i + 1, object_type: 'ownership_transfer', proposal_id: r.proposal_id, community_id: pkg.community_id, property_id: r.property_id,
    address: r.address, settlement_date: r.settlement_date, buyer: r.buyer, seller: r.seller, builder_adjustment_cents: r.builder_adjustment_cents,
    homeowner_due_cents: r.homeowner_due_cents, capitalization_cents: r.capitalization_cents, fingerprint: pkg.fingerprint,
    // What kind of closing the row is (Ed 2026-11-28): a builder sale or a resale (migration 594 checks a resale's entries).
    closing_kind: r.path === 'resale' ? 'resale' : 'builder',
    ...(r.path === 'resale' ? { seller_tenure_id: r.seller_tenure_id, packet_document_id: r.packet_document_id, seller_balance_at_settlement_cents: r.settlement.at_settlement_cents,
      fees: (r.fees || []).map((f) => ({ code: f.code, label: f.label, amount_cents: f.amount_cents, account_number: f.account_number })),
      settlement_interest: (r.settlement.interest || []).map((i) => ({ month: i.month, cents: i.cents })),
      title_paid_cents: r.settlement.title_paid_cents, expected_seller_balance_cents: r.settlement.expected_seller_cents, expected_buyer_balance_cents: r.settlement.expected_buyer_cents } : {}),
    // A pre-cutover closing's buyer share is a Kat entry of this package (migration 592 checks it).
    ...(r.path && r.path !== 'standard' ? { path: r.path } : {}),
    ...(r.path === 'pre_cutover' ? { accounting_path: 'package_entry', posting_date: r.posting_date, proration_entry_cents: r.homeowner_due_cents } : {}) }));
}

// PURE: the detail lines under a held or pre-cutover row (what posts, on what date, to which accounts).
function rowDetail(r) {
  if (r.path === 'held') return [`   Proration held for a person: ${(r.proration_hold || []).join('; ') || 'blocked'}. The transfer is recorded now; the calculation is staged against it and nothing posts for it.`];
  if (r.path === 'resale') {
    const st = r.settlement || {};
    const chk = (st.title_checks || []).map((c) => `#${c.check_number} ${usd(c.amount_cents)}`).join(', ');
    return [
      `   Resale from ${r.seller || 'the owner of record'}: no proration. Seller balance at settlement ${usd(st.at_settlement_cents)}${(st.after_settlement || []).length ? `; ${st.after_settlement.length} row(s) dated on or after the settlement stay on the seller (${usd(st.after_settlement_cents)})` : ''}.`,
      ...(st.interest || []).map((i) => `   - Interest to settle ${i.month}: ${i.cents > 0 ? 'charge' : 'credit'} ${usd(Math.abs(i.cents))} on the seller (${i.basis}).`),
      ...(st.interest_note ? [`   - ${st.interest_note}.`] : []),
      ...(r.fees || []).map((f) => `   - ${f.label}: Dr 1300 ${usd(f.amount_cents)}; Cr ${f.account_number} ${usd(f.amount_cents)} (buyer, dated ${fmtDay(r.settlement_date)}).`),
      ...(r.capitalization_cents ? [`   - Capitalization fee: Dr 1300 ${usd(r.capitalization_cents)}; Cr 4020 ${usd(r.capitalization_cents)}.`] : []),
      `   Title company paid ${usd(st.title_paid_cents)}${chk ? ` (${chk}, to be recorded in Check Receipts)` : ''}: ${usd(st.title_to_buyer_cents)} to the buyer's charges, ${usd(st.title_to_seller_cents)} to the seller. Afterwards: seller ${usd(st.expected_seller_cents)}, buyer ${usd(st.expected_buyer_cents)}.`,
      ...(r.resale_notes || []).map((n) => `   Note: ${n}.`),
    ];
  }
  if (r.path !== 'pre_cutover' || !r.accounting) return [];
  const a = r.accounting;
  const acct = (l) => `${l.debit_cents ? 'Dr' : 'Cr'} ${l.account_number} ${usd(l.debit_cents || l.credit_cents)}`;
  const rec = a.recognition ? ` Released from ${a.plan.deferral_account} to ${a.plan.income_account} by days: ${a.recognition.months.map((m) => `${String(m.month).slice(0, 7)} ${usd(m.cents)}`).join(', ')}.` : '';
  const earned = a.recognized_now_months.length ? ` The ${usd(a.recognized_now_cents)} to ${a.plan.income_account} is the buyer share for ${fmtDay(a.recognized_now_months[0].from)} to ${fmtDay(a.recognized_now_months[a.recognized_now_months.length - 1].through)}: earned before the GL cutover, never billed in the legacy books, recognized in ${fmtDay(r.posting_date)}'s month.` : '';
  return [
    `   Settled before the GL cutover. The builder's days were billed in the legacy books (${usd(a.legacy_builder_billed_cents)} on the builder's account) and that billing stands: no new builder charge.`,
    `   Posted ${fmtDay(r.posting_date)} (the first open date), each entry naming the ${fmtDay(r.settlement_date)} settlement:`,
    `   - Buyer share ${fmtDay(r.homeowner_period.start)} to ${fmtDay(r.homeowner_period.end)} (${r.homeowner_period.days} days): ${a.lines.map(acct).join('; ')}.${earned}${rec}`,
    ...(r.capitalization_cents ? [`   - Capitalization fee: Dr 1300 ${usd(r.capitalization_cents)}; Cr 4020 ${usd(r.capitalization_cents)}.`] : []),
  ];
}

function requestSubject(code, communityName, t) {
  return `Owner authorization ${code}: closing package, ${communityName}, ${t.transfers} ownership transfer${t.transfers === 1 ? '' : 's'}, ${usd(newCharges(t))} in new charges`;
}

// PURE: Tessa's request email.
function renderRequest({ subject, pkg, communityName, expiresAt }) {
  const t = pkg.totals; const all = newCharges(t);
  const lines = pkg.rows.flatMap((r, i) => [`${i + 1}. ${r.address}, settled ${fmtDay(r.settlement_date)}, ${r.path === 'resale' ? 'resale ' : ''}to ${r.buyer}: builder ${usd(r.builder_adjustment_cents)}, buyer ${usd(r.homeowner_due_cents)}, capitalization ${r.capitalization_cents ? usd(r.capitalization_cents) : 'none (' + (r.capitalization_note || 'not charged') + ')'}`, ...rowDetail(r)]);
  const pre = pkg.rows.some((r) => r.path === 'pre_cutover'); const held = pkg.rows.some((r) => r.path === 'held');
  const resales = pkg.rows.filter((r) => r.path === 'resale').length; const builders = pkg.rows.length - resales;
  const excluded = pkg.excluded.map((x) => `- ${x.address}${x.settlement_date ? ' (' + fmtDay(x.settlement_date) + ')' : ''}: ${x.reason}`);
  const kinds = [builders ? `${builders} from the builder to the first homeowner` : null, resales ? `${resales} resale${resales === 1 ? '' : 's'} whose closing packet is on file` : null].filter(Boolean).join(' and ');
  const intro = `The ${communityName} closing package is ready: ${t.transfers} ownership transfer${t.transfers === 1 ? '' : 's'} (${kinds}), each at its recorded settlement date. Previously billed amounts stay as billed; nothing is credited or adjusted retroactively${resales ? ' except interest the listed resales need to settle' : ''}.`;
  const what = `New charges: builder unbilled days ${usd(t.builder_adjustment_cents)}, buyer shares of the year ${usd(t.homeowner_due_cents)}, buyer capitalization fees ${usd(t.capitalization_cents)}${t.closing_fee_cents ? `, buyer transfer fees ${usd(t.closing_fee_cents)}` : ''}${t.settlement_interest_cents ? `, interest to settle the resales ${usd(t.settlement_interest_cents)}` : ''}. Total ${usd(all)}.`;
  const how = `Reply "approved" to authorize exactly these transfers and charges. Reese records each transfer through Ownership Review${builders ? ', the proration of a builder sale posts with it,' : ','} and Kat then posts the capitalization fees on the buyers${pre ? ' and the buyer shares of the closings settled before the GL cutover (on the first open date, as listed)' : ''}${resales ? ', and the resale transfer fees and settlement interest as listed (a resale has no proration)' : ''} and reports back.${held ? ' A held proration is recorded for a person and posts nothing.' : ''}${resales ? ' The title company checks are recorded afterwards in Check Receipts under their own authorization.' : ''} If anything in the package changes before then, nothing is carried out. Reply anything else (or nothing) and nothing happens. This request expires ${expiresAt}. No money moves and no refunds are issued under this request.`;
  const text = ['Ed,', '', intro, '', what, '', how, '', ...lines, '', ...(excluded.length ? ['Not in this package (they stay on their own paths):', ...excluded, ''] : []), 'Tessa'].join('\n');
  const rows = pkg.rows.map((r, i) => `<tr><td>${i + 1}</td><td>${esc(r.address)}</td><td>${fmtDay(r.settlement_date)}</td><td>${esc(r.buyer)}</td><td style="text-align:right">${usd(r.builder_adjustment_cents)}</td><td style="text-align:right">${usd(r.homeowner_due_cents)}</td><td style="text-align:right">${r.capitalization_cents ? usd(r.capitalization_cents) : esc(r.capitalization_note || 'none')}</td></tr>${rowDetail(r).length ? `<tr><td></td><td colspan="6" style="font-size:12px">${rowDetail(r).map((x) => esc(x.trim())).join('<br>')}</td></tr>` : ''}`).join('');
  const html = `<p>Ed,</p><p>${esc(intro)}</p><p><b>${esc(what)}</b></p><p>${esc(how)}</p>`
    + `<table style="border-collapse:collapse;font-family:Arial;font-size:13px" cellpadding="4" border="1"><tr><th>#</th><th>Property</th><th>Settled</th><th>Buyer</th><th>Builder (unbilled days)</th><th>Buyer share</th><th>Capitalization fee</th></tr>${rows}`
    + `<tr style="font-weight:bold"><td></td><td colspan="3">Total (${t.transfers})</td><td style="text-align:right">${usd(t.builder_adjustment_cents)}</td><td style="text-align:right">${usd(t.homeowner_due_cents)}</td><td style="text-align:right">${usd(t.capitalization_cents)}</td></tr></table>`
    + (excluded.length ? `<p>Not in this package (they stay on their own paths):</p><ul>${pkg.excluded.map((x) => `<li>${esc(x.address)}${x.settlement_date ? ' (' + fmtDay(x.settlement_date) + ')' : ''}: ${esc(x.reason)}</li>`).join('')}</ul>` : '')
    + '<p>Tessa</p>';
  return { subject, text, html };
}

// One request for the community's package, from Tessa's mailbox. Sends nothing else.
async function requestAuthorization({ supabase, rpc, send, communityId, ownerEmail, fromMailbox, summary, hours = 72, deps = {}, escalation = null }) {
  const pkg = await buildPackage(supabase, { communityId, deps });
  if (!pkg.rows.length) throw Object.assign(new Error('no completed closings are pending'), { code: 'empty' });
  // Standing authority (migration 596): Reese executes a covered package; only an escalation goes to the owner.
  await require('../authorization/standing').assertRequestAllowed(supabase, { scope: 'closing_packages', communityIds: [communityId], escalation });
  const open = await must(supabase.from('owner_authorizations').select('id, subject, items').eq('scope', 'closing_packages').in('status', ['requested', 'authorized']).limit(50), 'open requests');
  const dup = open.find((a) => (a.items || []).some((i) => pkg.rows.some((r) => r.proposal_id === i.proposal_id)));
  if (dup) throw Object.assign(new Error(`an open request already covers these transfers: ${dup.subject}`), { code: 'duplicate_request' });
  const comm = await must(supabase.from('communities').select('name').eq('id', communityId).maybeSingle(), 'community');
  const name = (comm && comm.name) || 'Community';
  const code = crypto.randomBytes(4).toString('hex').toUpperCase();
  const subject = requestSubject(code, name, pkg.totals);
  const items = authorizationItems(pkg);
  const r = await rpc('owner_authorization_request_closing_package', { p_subject: subject, p_summary: summary, p_community_id: communityId, p_items: items, p_owner_email: ownerEmail, p_requested_by: 'ai-team:amanda', p_hours: hours });
  const expiresAt = new Date(Date.now() + hours * 3600e3).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  const mail = renderRequest({ subject, pkg, communityName: name, expiresAt });
  const sent = await send({ from: fromMailbox, to: ownerEmail, subject: mail.subject, text: mail.text, html: mail.html });
  if (!sent || !sent.internetMessageId || !sent.conversationId) throw new Error('the request email was not sent with a message identity; nothing can authorize it');
  await rpc('owner_authorization_sent', { p_id: r.id, p_message_id: sent.internetMessageId, p_conversation_id: sent.conversationId });
  const AZ = require('../authorization');
  await AZ.recordEvents(supabase, items.flatMap((i) => ['requested', 'sent'].map((event) => ({ community_id: communityId, authority_kind: 'request', authorization_id: r.id,
    action_type: 'closing_package', target_id: i.proposal_id, fingerprint: i.fingerprint, event, channel: 'email', requested_by: 'ai-team:amanda',
    evidence: event === 'sent' ? { subject, request_message_id: sent.internetMessageId, conversation_id: sent.conversationId } : { summary, settlement_date: i.settlement_date } }))));
  return { id: r.id, subject, transfers: items.length, totals: pkg.totals, items_sha256: r.items_sha256 };
}

// Execute an AUTHORIZED request (lib/authorization/actions adapter): the existing package workflow.
async function executeAuthorized(ctx, authorization) {
  const items = authorization.items || [];
  const out = await executePackage(ctx.supabase, { communityId: items[0] && items[0].community_id, fingerprint: items[0] && items[0].fingerprint, authorization, deps: ctx.deps || {} });
  const capOk = !out.capitalization.error && (out.capitalization.prepared === 0 || out.capitalization.status === 'posted')
    && !(out.recognition || []).some((x) => ['failed', 'entry_not_posted'].includes(x.status));
  if (!out.failed && capOk && ctx.rpc) await ctx.rpc('owner_authorization_mark_executed', { p_id: authorization.id, p_execution: { transferred: out.transferred, failed: out.failed, capitalization: out.capitalization, results: out.results } });
  return { ...out, ok: !out.failed && capOk };
}

function renderCompletion(authorization, out) {
  const lines = out.results.map((r) => `- ${r.address}: ${r.transferred ? `transferred at ${fmtDay(r.settlement_date)}, proration ${r.proration}${r.proration_error ? ' (' + r.proration_error + ')' : ''}` : 'NOT transferred: ' + r.error}`);
  const c = out.capitalization || {};
  const cap = c.error ? `Capitalization fees NOT posted: ${c.error}` : `Capitalization fees: ${c.posted || 0} of ${c.prepared || 0} posted (run ${String(c.run_id || '').slice(0, 8)}).`;
  const rec = (out.recognition || []).map((x) => `- Recognition schedule for transfer ${String(x.proposal_id).slice(0, 8)}: ${x.status}${x.error ? ' (' + x.error + ')' : ''}`);
  const text = ['Ed,', '', `Your authorization ${authorization.id.slice(0, 8)} was carried out: ${out.transferred} transfer(s) recorded, ${out.failed} not.`, cap, ...rec, '', ...lines, '',
    out.ok ? 'Every authorized transfer and charge posted and was checked.' : 'Anything not carried out stays as it was; Amanda follows it up.', '', 'Tessa'].join('\n');
  return { subject: `Done: ${authorization.subject}`, text, html: `<pre style="font-family:Consolas,monospace;font-size:12px;white-space:pre-wrap">${esc(text)}</pre>` };
}

module.exports = { buildPackage, executePackage, capitalizationItems, prorationItems, prepareClosingCapitalization, preCutoverAccounting, capitalizationAlready, firstOpenDate, legacyBuilderBilling,
  ensurePreCutoverRecognition, fingerprint, totals, capItemId, capSourceRef, prorationItemId, PRE_CUTOVER_REASONS, rowDetail,
  authorizationItems, requestSubject, renderRequest, requestAuthorization, executeAuthorized, renderCompletion,
  resaleSettlement, closingFeesFrom, loadClosingFees, closingFeeAlready, closingFeeItems, settlementInterestItems, interestRunMonths, feeItemId, interestItemId, newCharges };
