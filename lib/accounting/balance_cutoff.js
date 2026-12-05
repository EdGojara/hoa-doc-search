// ============================================================================
// lib/accounting/balance_cutoff.js  (Ed 2026-12-02: Kat confirms the final balance cutoff)
// ----------------------------------------------------------------------------
// Ed: "Kat must complete the applicable receipt processing, approved accounting adjustments and interest runs before
// establishing the final balance cutoff."
//
// Kat CONFIRMS an association's balance cutoff only when the records show her work is done through it:
//   receipts     no Check Receipts item still scanned, matched or in exception, received on or before the cutoff;
//                (a bankruptcy or legal-review exception on a known lot is held on that account only: isolated_accounts);
//                receipts_through = the latest receipt on the owner ledger on or before the cutoff
//   adjustments  no journal-entry, reclassification or cutoff run that changes the OWNER LEDGER (an item that posts
//                owner activity: homeowner, ledger_only, attach_owner_row) still prepared, approved, held or failed for
//                a month on or before the cutoff (the posted ones are listed). Ed 2026-12-03: "Separate homeowner
//                accounting readiness from monthly financial statement readiness ... Focus on actual homeowner receipts,
//                charges, credits and interest": a GL-only run (interfund, expense reclassifications, prior-period non-AR
//                entries) is the financial statements' business, not the homeowner balance cutoff's.
//   interest     no interest run (monthly, catch-up or correction) unposted for a run date on or before the cutoff
//                (interest posts under Kat's standing interest authority once its checks pass; the posted ones are listed),
//                and no posted interest month on or before the cutoff that the ledger as it stands no longer supports
//                (Ed 2026-12-04: a payment recorded after the month was charged). Kat prepares those corrections first
//                (lib/accounting/interest_corrections, her standing authority); one still due is an open item. An additional
//                charge held for a person is listed on that account only (isolated_accounts), never holding the association.
//   payments     (Ed 2026-12-04) every homeowner payment record that reached Kat is processed and posted: no payment
//                report (Vantaca Pay, iRemit, a ZIP of them) for this association still unprocessed in kat@, and no
//                Vantaca Pay payout, ProPay transfer or lockbox deposit on the imported statements through the cutoff
//                that neither payout detail nor posted receipts explain (lib/accounting/payment_intake_check). A payment
//                Kat cannot identify is recorded unidentified (2420), which explains its deposit: one unidentified
//                payment never holds the association.
// The evidence is ONE objective per association and fiscal year, subject_key balance_cutoff:<community_id>:<year>,
// subject_refs.balance_cutoff (the shape the statement-run gate reads through readCutoff). A failed check leaves it
// not_ready with the open items; nothing is ever confirmed on a claim. Nothing here posts or changes a run.
// ============================================================================
const must = async (q, w) => { const { data, error } = await q; if (error) throw new Error(`${w}: ${error.message}`); return data; };
const day = (d) => String(d || '').slice(0, 10);
const keyOf = (community_id, fiscal_year) => `balance_cutoff:${community_id}:${Number(fiscal_year)}`;
const OPEN_RUN = ['prepared', 'approved', 'held', 'failed'];
const ADJ = ['journal_entry', 'reclassification', 'cutoff_adjustment'];
const isInterestRun = (r) => r.process === 'interest' || require('../authorization/standing_rules').isInterestWork(r);
/** PURE: does an adjustment run post anything to the owner ledger? (Its items, or its submitted items before preview.) */
const OWNER_ITEM = (i) => !!(i && !i.already && (i.homeowner || i.ledger_only || i.attach_owner_row));
const touchesOwnerLedger = (r) => [...(((r.preview || {}).items) || []), ...(((r.preview || {}).submitted) || [])].some(OWNER_ITEM);

/** PURE: a receipt in exception for a bankruptcy or legal review on a known lot (held on that account only). */
const LEGAL_REVIEW = /\b(bankrupt\w*|chapter\s*(7|11|13)|proof of claim|automatic stay|attorney|legal hold|litigation)\b/i;
const isLegalIsolated = (x) => !!(x && x.status === 'exception' && x.property_id && LEGAL_REVIEW.test(String(x.exception_reason || '')));

/** PURE: the confirmation from the facts. */
function evaluate({ cutoff_date, runs = [], openReceipts = [], latestReceipt = null, corrections = { items: [], held: [] }, intake = null }) {
  const c = day(cutoff_date);
  const runDay = (r) => day(r.run_date || r.period_month);
  const inScope = runs.filter((r) => runDay(r) && runDay(r) <= c && (isInterestRun(r) || (ADJ.includes(r.process) && (r.status === 'posted' || touchesOwnerLedger(r)))));
  const open_items = [];
  for (const r of inScope.filter((x) => OPEN_RUN.includes(x.status))) open_items.push({ code: isInterestRun(r) ? 'interest_run_open' : 'adjustment_run_open', run_id: r.id, text: `${r.process} run ${String(r.id).slice(0, 8)} (${runDay(r)}) is ${r.status}${isInterestRun(r) ? '; it posts under Kat\'s interest authority once its blocking items clear' : ''}` });
  // Ed 2026-12-03: "Isolate individual bankruptcy and legal exceptions rather than holding the entire association."
  // A receipt held in exception for a bankruptcy or legal review on a known lot stays held on that account (listed in
  // isolated_accounts) and does not hold the association's cutoff. Every other open receipt still does.
  const isolated_accounts = [];
  for (const x of openReceipts) {
    if (isLegalIsolated(x)) { isolated_accounts.push({ code: 'receipt_legal_hold', receipt_id: x.id, property_id: x.property_id, text: `check #${x.check_number || '?'} received ${day(x.received_date)} is held on its account for ${String(x.exception_reason).slice(0, 160)}` }); continue; }
    open_items.push({ code: 'receipt_open', receipt_id: x.id, text: `check #${x.check_number || '?'} received ${day(x.received_date)} is ${x.status}` });
  }
  // Interest corrections due through the cutoff month and not already in an open run (an open run is listed above).
  const cm = c.slice(0, 7);
  const queued = new Set(inScope.filter((x) => OPEN_RUN.includes(x.status)).flatMap((r) => [...(((r.preview || {}).submitted) || []), ...(((r.preview || {}).items) || [])]).map((i) => i && i.id).filter(Boolean));
  for (const i of (corrections.items || [])) {
    const m = String((i.homeowner && i.homeowner.corrects_month) || '').slice(0, 7);
    if (!m || m > cm || queued.has(i.id)) continue;
    open_items.push({ code: 'interest_correction_due', correction_id: i.id, property_id: i.homeowner.property_id, text: `${i.label}: posted interest no longer matches the ledger` });
  }
  for (const h of (corrections.held || [])) {
    if (String(h.month || '').slice(0, 7) > cm) continue;
    isolated_accounts.push({ code: 'interest_correction_review', property_id: h.property_id, text: String(h.text || '').slice(0, 240) });
  }
  // Payment records that reached Kat and are not on the books (reports unprocessed, deposits unexplained).
  if (intake && intake.community) {
    const PI = require('./payment_intake_check');
    for (const i of PI.reportItems({ cutoff_date: c, community: intake.community, emails: intake.reportEmails || [] })) open_items.push(i);
    const d = intake.deposits || {};
    for (const i of PI.depositItems({ cutoff_date: c, lines: d.lines || [], payouts: d.payouts || [], receipts: d.receipts || [] })) open_items.push(i);
  }
  const posted = inScope.filter((r) => r.status === 'posted');
  return { state: open_items.length ? 'not_ready' : 'confirmed', cutoff_date: c, receipts_through: latestReceipt ? day(latestReceipt) : null,
    interest_run_ids: posted.filter(isInterestRun).map((r) => r.id), adjustment_run_ids: posted.filter((r) => !isInterestRun(r)).map((r) => r.id), open_items, isolated_accounts };
}

async function facts(supabase, { community_id, cutoff_date }) {
  const runs = await must(supabase.from('accounting_runs').select('id, process, status, run_date, period_month, preview').eq('community_id', community_id).in('process', ['interest', ...ADJ]).in('status', [...OPEN_RUN, 'posted']).lte('period_month', cutoff_date).order('created_at', { ascending: false }).limit(500), 'runs');
  const openReceipts = await must(supabase.from('homeowner_check_receipts').select('id, check_number, received_date, status, exception_reason, property_id').eq('community_id', community_id).in('status', ['scanned', 'matched', 'exception']).lte('received_date', cutoff_date).limit(200), 'open receipts');
  const last = await must(supabase.from('homeowner_transactions').select('transaction_date').eq('community_id', community_id).eq('txn_type', 'payment').lte('transaction_date', cutoff_date).order('transaction_date', { ascending: false }).limit(1), 'latest receipt');
  const now = await require('./interest_corrections').currentItems(supabase, community_id);
  const intake = await require('./payment_intake_check').cutoffFacts(supabase, { community_id, cutoff_date });
  return { runs, openReceipts, latestReceipt: last[0] ? last[0].transaction_date : null, corrections: now || { items: [], held: [] }, intake };
}

/** Kat confirms (or records not_ready with the open items). -> the balance_cutoff block + objective_id */
async function confirmCutoff(supabase, { community_id, fiscal_year, cutoff_date, by = 'ai-team:kat' }) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(cutoff_date || '')) || !community_id || !fiscal_year) throw Object.assign(new Error('community, fiscal year and cutoff date (YYYY-MM-DD) are required'), { code: 'invalid_input' });
  // Kat corrects posted interest the ledger no longer supports before she confirms (prepared and posted under her
  // standing interest authority; a problem here never stops the check, which then lists what is still due).
  await require('./interest_corrections').afterPosting(supabase, { community_id, reason: `Kat's balance cutoff check (${cutoff_date})` });
  const ev = evaluate({ cutoff_date, ...(await facts(supabase, { community_id, cutoff_date })) });
  const now = new Date().toISOString();
  const R = require('../amanda/request');
  const t = await R.attachOrOpen(supabase, { subjectKey: keyOf(community_id, fiscal_year), community: { id: community_id }, domain: 'accounting', title: `Balance cutoff ${fiscal_year}: Kat's confirmation`, nextAction: 'kat: confirm the balance cutoff once receipts, adjustments and interest are complete', refs: null, ownerPersona: 'kat', accountablePersona: 'amanda', wakeReason: 'agent_followup' });
  if (!t.obj) throw new Error(`cutoff objective not opened: ${t.reason || 'unknown'}`);
  const o = await must(supabase.from('objectives').select('id, subject_refs').eq('id', t.obj.id).maybeSingle(), 'cutoff objective');
  const prior = (o.subject_refs && o.subject_refs.balance_cutoff) || {};
  const block = { ...ev, community_id, fiscal_year: Number(fiscal_year), confirmed_at: ev.state === 'confirmed' ? now : null, confirmed_by: ev.state === 'confirmed' ? by : null, checked_at: now,
    history: [...(prior.history || []), { state: ev.state, at: now, cutoff_date: ev.cutoff_date, open_items: ev.open_items.length }].slice(-20) };
  const BD = require('../team/business_days');
  const up = await supabase.from('objectives').update({ subject_refs: { ...(o.subject_refs || {}), balance_cutoff: block }, status: ev.state === 'confirmed' ? 'resolved' : 'open', updated_at: now, last_activity_at: now,
    ...(ev.state === 'confirmed' ? { closed_at: now, closed_reason: `confirmed: cutoff ${ev.cutoff_date}, receipts through ${ev.receipts_through}`, next_action: null, next_action_due: null } : { next_action: `kat: ${ev.open_items.length} item(s) before the cutoff can be confirmed`, next_action_due: BD.addBusinessDays(now, 1) }) }).eq('id', o.id);
  if (up.error) throw new Error(`cutoff write: ${up.error.message}`);
  await supabase.from('objective_events').insert({ objective_id: o.id, actor: 'kat', kind: 'status_change', summary: String(ev.state === 'confirmed' ? `Balance cutoff ${ev.cutoff_date} confirmed: receipts through ${ev.receipts_through}; interest runs ${ev.interest_run_ids.join(', ') || 'none'}; adjustment runs ${ev.adjustment_run_ids.length}` : `Balance cutoff ${ev.cutoff_date} not ready: ${ev.open_items.map((i) => i.text).join('; ')}`).slice(0, 2000) });
  return { ...block, objective_id: o.id };
}

/** The statement-run gate's read: the confirmation, or null. */
// Kat's latest check wins. A confirmation closes its objective, and her next check opens a new one under the same key
// (Amanda's attachOrOpen never reopens a resolved objective), so one association can carry several. Unordered, the
// read returned an older one: Waterview 2027 on 2026-12-05 read Kat's 12/4 03:08 confirmation, not her 12/5 19:50
// re-confirmation, and the gate held the remaining batch on 13 entries her re-confirmation already covered.
async function readCutoff(supabase, { community_id, fiscal_year }) {
  const rows = await must(supabase.from('objectives').select('id, subject_refs').eq('subject_key', keyOf(community_id, fiscal_year)).order('updated_at', { ascending: false }).order('id', { ascending: false }).limit(1), 'cutoff objective');
  const b = rows[0] && rows[0].subject_refs && rows[0].subject_refs.balance_cutoff;
  return b ? { state: b.state, cutoff_date: b.cutoff_date, receipts_through: b.receipts_through, interest_run_ids: b.interest_run_ids || [], adjustment_run_ids: b.adjustment_run_ids || [], open_items: b.open_items || [], confirmed_at: b.confirmed_at, objective_id: rows[0].id } : null;
}

module.exports = { keyOf, evaluate, facts, confirmCutoff, readCutoff, touchesOwnerLedger, isLegalIsolated };
