// ============================================================================
// lib/ar/interest_catchup.js  (Ed 2026-11-28)
// ----------------------------------------------------------------------------
// Interest for months that were never run (an association whose policy is configured after
// its cutover: Still Creek Ranch, 8/1/2026 onward), prepared as ONE Kat journal-entry run for
// the owner's approval. It is the monthly engine (lib/ar/monthly_interest.computeInterest), run
// once per missing month with the association's own configured policy on the ledger as it stands:
//   - receipts count from their effective dates; only the owner on each run date is charged;
//   - a month already charged to that owner (from any source) is skipped (the engine's guard);
//   - exceptions (legal, bankruptcy, returned payment, credits, closing-settled charges); a payment plan is charged (Ed 2026-11-29)
//     are never prepared: they are listed with their reasons for a person.
// Each owner-month is one entry dated its run date: Dr homeowner AR 1300 / Cr the policy's income
// account, tagged with the month it belongs to (corrects_month) and its owner, so the posted-interest
// review recalculates it like any monthly charge. Ids are stable (<prefix>-<property8>-<yyyy-mm>):
// the same owner-month never posts twice.
// Interest is never charged on an incomplete payment history: every month must pass the same
// payment-history prerequisite as the monthly run (monthly_runs.paymentHistoryGate), or nothing
// is prepared.
// ============================================================================
const I = require('./monthly_interest');

const usd = (c) => `$${(Number(c) / 100).toFixed(2)}`;
const monthsBetween = (fromYm, throughYm) => {
  const out = []; let [y, m] = fromYm.split('-').map(Number); const [ty, tm] = throughYm.split('-').map(Number);
  while (y < ty || (y === ty && m <= tm)) { out.push(`${y}-${String(m).padStart(2, '0')}-01`); m += 1; if (m > 12) { m = 1; y += 1; } }
  return out;
};

// PURE. inp = loadInputs(); returns the journal-entry items, the held exceptions and the skipped months.
function buildCatchUp(inp, { settings, runDates, prefix, cutoverDate = (inp.community || {}).gl_cutover_date || null }) {
  I.requirePolicy(settings);
  const income = String(settings.income_account_number || '4030');
  const items = []; const held = []; const skipped = []; const months = [];
  for (const run of runDates) {
    const r = I.computeInterest({ ...inp, cutoverDate, settings, runDate: run, asOfDate: I.cutoffFor(settings, run) });
    const ym = run.slice(0, 7);
    months.push({ run_date: run, as_of_date: r.as_of_date, latest_receipt_date: r.latest_receipt_date, unmatched_receipts: r.unmatched.length });
    for (const i of r.items) {
      if (i.skip) { skipped.push({ month: ym, property_id: i.property_id, address: i.address, text: i.flags.map((f) => f.text).join(' ') }); continue; }
      if (!(i.interest_cents > 0)) continue;
      if (i.exception) { held.push({ month: ym, property_id: i.property_id, tenure_id: i.tenure_id, address: i.address, interest_cents: i.interest_cents, principal_cents: i.eligible_principal_cents, codes: i.flags.map((f) => f.code), reason: i.flags.map((f) => f.text).join(' ') }); continue; }
      const memo = `Interest ${run} ${i.address || ''}`.trim();
      items.push({
        id: `${prefix}-${String(i.property_id).slice(0, 8)}-${ym}`,
        label: `Interest ${ym} ${i.address || i.property_id}: ${usd(i.interest_cents)}`,
        posting_date: run, description: i.description,
        lines: [{ account_number: '1300', debit_cents: i.interest_cents, credit_cents: 0, memo }, { account_number: income, debit_cents: 0, credit_cents: i.interest_cents, memo }],
        homeowner: { property_id: i.property_id, charge_category: 'interest', corrects_month: ym, tenure_id: i.tenure_id },
        evidence: { basis: `${settings.rate_bps / 100}% per year / 12 on unpaid assessment principal of ${usd(i.eligible_principal_cents)} at ${r.as_of_date} (receipts applied to delinquent assessments first; ${settings.grace_days}-day grace). The owner on ${run}; no interest was charged for ${ym}.${settings.authority ? ` Policy: ${settings.authority}.` : ''}`,
          source: `homeowner ledger (committed batches) recalculated ${new Date().toISOString().slice(0, 10)}; lib/ar/monthly_interest` },
        _principal_cents: i.eligible_principal_cents, _interest_cents: i.interest_cents,
      });
    }
  }
  const byMonth = {};
  for (const it of items) { const ym = it.posting_date.slice(0, 7); const b = byMonth[ym] || (byMonth[ym] = { owner_months: 0, interest_cents: 0 }); b.owner_months += 1; b.interest_cents += it._interest_cents; }
  return { items, held, skipped, months, totals: { owner_months: items.length, owners: new Set(items.map((x) => x.homeowner.property_id)).size, interest_cents: items.reduce((s, x) => s + x._interest_cents, 0), by_month: byMonth, held: held.length, skipped: skipped.length } };
}

// The JE-run input (the private _ fields are for the plan only).
const runItems = (plan) => plan.items.map(({ _principal_cents, _interest_cents, ...it }) => it);

async function planCatchUp(supabase, { community_id, from, through, prefix }) {
  const { data: auto, error } = await supabase.from('community_accounting_automation').select('enabled, settings').eq('community_id', community_id).eq('process', 'interest').maybeSingle();
  if (error) throw new Error(`interest policy: ${error.message}`);
  if (!auto || !auto.enabled) throw Object.assign(new Error('interest is not enabled for this community'), { code: 'interest_policy_missing' });
  const settings = I.requirePolicy(auto.settings);
  const inp = await I.loadInputs(supabase, community_id);
  const runDates = monthsBetween(from || String(inp.community.gl_cutover_date).slice(0, 7), through);
  const plan = buildCatchUp(inp, { settings, runDates, prefix });
  const { paymentHistoryGate } = require('../accounting/monthly_runs');
  plan.blocking = [];
  // Totals follow the plan after receipt holds (below).
  const retotal = () => { plan.totals.owner_months = plan.items.length; plan.totals.owners = new Set(plan.items.map((x) => x.homeowner.property_id)).size; plan.totals.interest_cents = plan.items.reduce((t, x) => t + x._interest_cents, 0); plan.totals.held = plan.held.length;
    const bm = {}; for (const it of plan.items) { const k = it.posting_date.slice(0, 7); const b = bm[k] || (bm[k] = { owner_months: 0, interest_cents: 0 }); b.owner_months += 1; b.interest_cents += it._interest_cents; } plan.totals.by_month = bm; };
  for (const m of plan.months) {
    const g = await paymentHistoryGate(supabase, { community_id, run_date: m.run_date, latest_receipt_date: m.latest_receipt_date, settings, inp });
    m.gate = g; for (const x of g.filter((y) => y.severity === 'blocking')) plan.blocking.push({ month: m.run_date.slice(0, 7), ...x });
    // Ed 2026-12-03 (hold only affected accounts): the lots that could have paid an open unidentified receipt dated on or
    // before this month's cutoff are held for this month, never prepared; every other owner-month stays in the plan.
    const ym = m.run_date.slice(0, 7);
    const lots = new Map(require('../accounting/monthly_runs').receiptHoldLots(g).map((l) => [l.property_id, l]));
    if (lots.size) {
      plan.items = plan.items.filter((it) => {
        const l = String(it.posting_date).slice(0, 7) === ym && lots.get(it.homeowner.property_id);
        if (!l) return true;
        plan.held.push({ month: ym, property_id: it.homeowner.property_id, tenure_id: it.homeowner.tenure_id, address: l.address, interest_cents: it._interest_cents, principal_cents: it._principal_cents,
          codes: ['unidentified_receipt_candidate'], reason: `Could be the payer of unidentified receipt ${l.receipts.map((r) => `${r.reference} ${r.date}`).join(', ')}: held until it is identified and applied.` });
        return false;
      });
    }
    // Ed 2026-12-03 (post, reverse later): an unmatched receipt is recorded on the plan, not a hold.
    if (m.unmatched_receipts) (plan.notes || (plan.notes = [])).push({ month: m.run_date.slice(0, 7), code: 'unmatched_receipts', severity: 'info', post_then_reverse: true, text: `${m.unmatched_receipts} receipt(s) could not be matched to an owner; interest posts and is reversed if one is later attributed to a lot.` });
  }
  retotal();
  return { settings, plan };
}

module.exports = { buildCatchUp, runItems, planCatchUp, monthsBetween };
