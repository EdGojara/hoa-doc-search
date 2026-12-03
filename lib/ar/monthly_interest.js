// ============================================================================
// lib/ar/monthly_interest.js  (Ed 2026-10-11)
// ----------------------------------------------------------------------------
// THE monthly late-interest process on trustEd's authoritative homeowner
// ledger (tenure-aware homeowner_transactions, committed batches only). One
// reusable engine, generalized from the LOPF 8/1/2026 posting
// (scripts/lopf/post_interest_2026_08.js on ops/lopf-interest-2026-08); it
// replaces neither the legacy Billing-policy run (native ar_charges, a ledger
// converted communities do not use) nor anything else: Kat prepares it through
// lib/accounting/monthly_runs.js and a person approves before anything posts.
//
// Rule (configurable per community, community_accounting_automation.settings):
//   interest = round(eligible assessment principal x rate_bps / 10000 / 12)
//   eligible principal = assessment charges whose grace_days have run by the cutoff (on or before a
//     prior-month-end cutoff; before the run date when the cutoff is the run date)
//     (due = the charge's recorded due_date, else charge date + due_offset_days; a conversion balance brought forward
//     is already past due), less receipts dated on or before the run date,
//     applied to delinquent assessments FIRST (Tex. Prop. Code 209.0063 step 1,
//     the same order as payment_application_step in migration 469). Returned
//     payments add back. Never on prior interest, late fees, attorney fees,
//     fines or other charges.
//   Only the tenure that owns the lot on the run date is charged (former owners:
//   none). A tenure already charged interest for the run date is skipped
//   (idempotent per property + month).
//   An assessment credit or correction (charge_category 'assessment', negative) reduces
//   principal from its own date: delinquent assessments first, then current ones.
//   There is no default rate or grace: each association's policy is configured
//   (requirePolicy), or nothing is calculated.
// Exceptions are proposed, never auto-charged: a returned payment in the period, an unapplied or
// unclassified credit, bankruptcy, interest already on the lot whose owner is unclear, or a
// RECORDED interest hold (EXCEPTION_FLAGS, overridable per association in the interest policy:
// settings.exception_flags).
// Ed 2026-12-02: "Interest should not automatically be excluded simply because an account is at
// collections counsel or on a payment plan ... Continue charging authorized interest unless there is a
// specific reason not to." Attorney fees / at legal and a payment plan are NOTED on the item, not held.
// A hold needs a specific recorded reason (interestHolds): a payment plan whose recorded terms waive
// or suspend interest, or an entry in settings.interest_holds (counsel's written instruction, a court
// order, a bankruptcy stay, a plan term) naming the lot, the reason and its evidence.
// Closing-settled assessments (settings.closing_charge_sources, e.g. Still Creek 2026-11-28: the
// builder's share billed at conversion and the prorations billed at a builder closing, both collected
// by the title company at settlement): past due, they make the owner an exception (closing_settlement),
// never a clean charge. Legacy practice never charged interest on them.
// A payment IN TRANSIT (Ed 2026-12-03): an online bank payment the owner submitted on or before the
// cutoff that has not cleared yet. Once it clears it is effective on its submission date (payment_store),
// so charging interest now would charge an owner who paid on time. The owner is held (payment_in_transit,
// always an exception, whatever the association's exception_flags say) until it clears or fails; the
// approval-time re-check (changedSince) sees it either way. If interest was already charged before the
// payment was known, interest_corrections.afterPosting credits it back when the payment posts.
// Posted interest is never edited: reviewPostedInterest recalculates each posted month
// on the ledger as it stands now (late-entered payments, corrections) and lists the
// correcting amount for approval.
// ============================================================================

const RECEIPT_CATS = new Set(['payment', 'credit', 'refund']);
const REVERSAL_CATS = new Set(['payment_reversal', 'chargeback']);
const day = (d) => String(d || '').slice(0, 10);
const addDays = (iso, n) => { const d = new Date(`${day(iso)}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const money = (c) => (Number(c) / 100).toFixed(2);

function isReturn(r) {
  if (r.reverses_txn_id || REVERSAL_CATS.has(r.charge_category)) return true;
  return Number(r.amount_cents) > 0 && r.charge_category === 'adjustment' && /return|reversal|nsf|chargeback/i.test(String(r.description || ''));
}
function isReceipt(r) {
  return Number(r.amount_cents) < 0 && (r.txn_type === 'payment' || RECEIPT_CATS.has(r.charge_category));
}

// PURE. rows: committed homeowner_transactions; tenures; properties; opts.
// Ed 2026-11-17: the CALCULATION cutoff (asOfDate, e.g. the prior month-end) is separate from the run /
// posting date. Only rows dated on or before the cutoff count. A month is charged once: any interest
// already recorded in the run's month (from any source, on any day of that month) marks the owner
// already charged. Bankruptcy (collections status, or a ledger entry naming it) is an exception.
// The flags that HOLD an owner for review (never charged unless approved by name). Attorney / at legal and a
// payment plan are informational (Ed 2026-12-02). An association's policy may list its own (settings.exception_flags).
const EXCEPTION_FLAGS = Object.freeze(['returned_payment', 'bankruptcy', 'unclassified_credit', 'unapplied_credit', 'interest_owner_unclear', 'closing_settlement', 'interest_hold']);
const HOLD_REASONS = Object.freeze({ plan_waives_interest: 'the payment plan terms waive or suspend interest', counsel_instruction: "collections counsel's written instruction", court_order: 'a court order', bankruptcy_stay: 'a bankruptcy stay' });
const PLAN_WAIVES = /\b(?:no|waive[sd]?|waiving|without|suspend(?:s|ed)?|abate[sd]?|freez(?:e|es)|frozen|stop(?:s|ped)?)\s+(?:all\s+|further\s+|late\s+|accruing\s+)*interest\b|\binterest\s+(?:is\s+|will\s+be\s+|shall\s+be\s+)?(?:waived|suspended|abated|frozen|not\s+(?:be\s+)?(?:charged|accrue))/i;
/**
 * PURE: the recorded interest holds by property. Specific reasons only:
 *   - an ACTIVE payment plan whose recorded terms (terms_summary / notes) waive or suspend interest
 *   - settings.interest_holds: [{ property_id, reason_code (HOLD_REASONS), reason, evidence, recorded_by, recorded_at, until? }]
 *     (until: YYYY-MM-DD, the hold ends after it)
 * -> Map(property_id -> { code, text })
 */
function interestHolds({ plans = [], settings = {}, runDate = null } = {}) {
  const out = new Map();
  for (const x of plans || []) {
    if (x.status !== 'active') continue;
    const terms = `${x.terms_summary || ''} ${x.notes || ''}`;
    if (PLAN_WAIVES.test(terms)) out.set(x.property_id, { code: 'plan_waives_interest', text: `Interest hold: ${HOLD_REASONS.plan_waives_interest} (plan ${String(x.id || '').slice(0, 8)}).` });
  }
  for (const h of (settings && settings.interest_holds) || []) {
    if (!h || !h.property_id || !HOLD_REASONS[h.reason_code]) continue;
    if (h.until && runDate && day(runDate) > day(h.until)) continue;
    out.set(h.property_id, { code: h.reason_code, text: `Interest hold: ${HOLD_REASONS[h.reason_code]}${h.reason ? ` (${String(h.reason).slice(0, 200)})` : ''}${h.recorded_by ? `, recorded by ${h.recorded_by}` : ''}.` });
  }
  return out;
}

// PURE. In-transit payments (payments rows still 'processing') -> Map(tenure_id -> { cents, first }) of those
// submitted on or before the cutoff. A payment with no recorded submission time counts from its creation.
function inTransitByTenure(inTransit, cutoff) {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' });
  const out = new Map();
  for (const x of inTransit || []) {
    if (!x || !x.tenure_id) continue;
    const at = x.submitted_at || x.created_at; const t = at ? new Date(at).getTime() : NaN;
    if (!Number.isFinite(t)) continue;
    const d = fmt.format(new Date(t));
    if (d > cutoff) continue;
    const cur = out.get(x.tenure_id) || { cents: 0, first: d };
    cur.cents += Math.abs(Number(x.amount_cents) || 0); if (d < cur.first) cur.first = d;
    out.set(x.tenure_id, cur);
  }
  return out;
}

function computeInterest({ rows = [], tenures = [], properties = [], runDate, asOfDate = null, cutoverDate = null, settings = {}, collections = [], enforcement = [], plans = [], inTransit = [] }) {
  const run = day(runDate); const cutoff = day(asOfDate || runDate); const runMonth = run.slice(0, 7);
  const bankruptProps = new Set((collections || []).filter((c) => c.collection_status === 'bankruptcy').map((c) => c.property_id));
  const stateOf = new Map((enforcement || []).map((e) => [e.property_id, e.state]));
  const planProps = new Set((plans || []).filter((x) => x.status === 'active').map((x) => x.property_id));
  const holds = interestHolds({ plans, settings, runDate });
  const exceptionFlags = Array.isArray(settings.exception_flags) && settings.exception_flags.length ? settings.exception_flags.map(String) : EXCEPTION_FLAGS;
  const interestNoOwner = new Set();
  const transit = inTransitByTenure(inTransit, day(asOfDate || runDate));
  const rateBps = Number(settings.rate_bps ?? 1000), grace = Number(settings.grace_days ?? 30), offset = Number(settings.due_offset_days ?? 0);
  // Ed 2026-12-01 (January timing): interest is charged on the 1st on the assessment balance eligible at the prior
  // month-end. With a separate calculation cutoff (calc_cutoff prior_month_end: the whole day before the run, receipts
  // dated that day count) an assessment is eligible when its grace period ends ON OR BEFORE the cutoff, so a 1/1
  // assessment with 30 days' grace (grace ends 1/31) is charged on the 2/1 run. Without one (cutoff = the run date) it
  // stays "past due by more than grace_days at the run date". Both give the same answer for a run on the 1st: charged
  // when the grace period ended before the run date.
  const separateCutoff = !!asOfDate && cutoff < run;
  const pastGrace = (due) => (separateCutoff ? addDays(due, grace) <= cutoff : addDays(due, grace) < cutoff);
  const P = new Map(properties.map((p) => [p.id, p]));
  const closingSources = new Set((settings.closing_charge_sources || []).map(String));
  const ownerOn = (pid, d) => tenures.filter((t) => t.property_id === pid && t.kind === 'owner' && (!t.start_date || day(t.start_date) <= d) && (!t.end_date || day(t.end_date) >= d));
  const acc = new Map();
  const get = (tid) => { if (!acc.has(tid)) acc.set(tid, { tenure_id: tid, eligible_charges: 0, current_charges: 0, receipts: 0, returns: 0, attorney: 0, credit_open: 0, assessment_credits: 0, closing_due: 0, unclassified: 0, existing_interest: 0, interest_rows: 0, plan: false, contact_id: null, notes: [] }); return acc.get(tid); };
  const unmatched = [];
  let latestReceipt = null;
  for (const r of rows) {
    const d = day(r.transaction_date);
    if (!d) continue;
    // the period guard sees interest in the run's month even when it is dated after the cutoff
    // A correction (raw_row_jsonb.corrects_month) belongs to the month it corrects, whatever day it posted.
    const cm = r.charge_category === 'interest' ? r.corrects_month || null : null;
    if (cm && cm !== runMonth) continue;
    const periodInterest = r.charge_category === 'interest' && (cm || d.slice(0, 7)) === runMonth && r.txn_type !== 'balance_brought_forward' && !(cutoverDate && d < day(cutoverDate));
    if (d > cutoff && !periodInterest) continue;
    if (isReceipt(r) && (!latestReceipt || d > latestReceipt)) latestReceipt = d;
    let tid = r.tenure_id;
    const broughtFwd = r.txn_type === 'balance_brought_forward' || (cutoverDate && d < day(cutoverDate));
    if (!tid && broughtFwd) continue;   // conversion balances with no owner tenure (former owners): never charged, not a receipt
    if (!tid) {
      const c = r.property_id ? ownerOn(r.property_id, cm ? `${cm}-01` : d) : [];
      if (c.length !== 1) { if (periodInterest) interestNoOwner.add(r.property_id); if (isReceipt(r) || isReturn(r)) unmatched.push({ id: r.id, property_id: r.property_id, date: d, amount_cents: Number(r.amount_cents), owners_found: c.length }); continue; }
      tid = c[0].id;
    }
    const b = get(tid); const amt = Number(r.amount_cents);
    if (!b.contact_id && r.contact_id) b.contact_id = r.contact_id;
    if (/payment plan/i.test(String(r.description || ''))) b.plan = true;
    if (/bankrupt/i.test(String(r.description || ''))) b.bankruptcy = true;
    const brought = r.txn_type === 'balance_brought_forward' || (cutoverDate && d < day(cutoverDate));
    if (r.charge_category === 'assessment') {
      // The recorded due date when the charge carries one (homeowner_transactions.due_date, migration 599: e.g.
      // Canyon Gate 1/15 for Sections 1-7 and 1/1 for Section 8 on one billing); otherwise charge date + offset.
      const due = r.due_date ? day(r.due_date) : addDays(d, offset);
      if (!brought && amt < 0) b.assessment_credits += -amt;
      else if (brought || pastGrace(due)) { b.eligible_charges += amt; if (!brought && amt > 0 && closingSources.has(String(r.interest_source || r.source || ''))) b.closing_due += amt; }
      else b.current_charges += amt;
    } else if (r.charge_category === 'attorney_fee' || r.charge_category === 'attorney_fee_other') b.attorney += amt;
    else if (periodInterest) { b.existing_interest += amt; b.interest_rows += 1; }
    else if (brought && (r.charge_category === 'credit' || r.txn_type === 'credit') && amt < 0) b.credit_open += amt;
    else if (!brought && isReturn(r)) b.returns += amt;
    else if (!brought && isReceipt(r)) b.receipts += amt;   // negative
    else if (!brought && amt < 0 && r.charge_category === 'adjustment') b.unclassified += -amt;   // what it corrects is not recorded
  }
  const T = new Map(tenures.map((t) => [t.id, t]));
  const items = [];
  for (const b of acc.values()) {
    const t = T.get(b.tenure_id); if (!t) continue;
    const p = P.get(t.property_id) || {};
    const owner = t.kind === 'owner' && (!t.start_date || day(t.start_date) <= run) && (!t.end_date || day(t.end_date) >= run);
    const netCash = b.receipts + b.returns;                         // negative = money received
    const credited = Math.min(Math.max(b.eligible_charges, 0), b.assessment_credits);
    const delinquent = b.eligible_charges - credited;
    const applied = delinquent > 0 && netCash < 0 ? Math.min(delinquent, -netCash) : 0;
    const eligible = owner ? Math.max(delinquent - applied, 0) : 0;
    if (eligible <= 0 && !b.interest_rows) continue;
    const interest = Math.round(eligible * rateBps / 10000 / 12);
    const flags = [];
    const state = stateOf.get(t.property_id);
    // At collections counsel does not stop interest by itself (Ed 2026-12-02): noted, charged under the policy unless a recorded hold applies.
    if (b.attorney > 0) flags.push({ code: 'attorney', text: `Attorney fees on the account ($${money(b.attorney)}): at collections counsel; interest is charged under the association's policy unless a recorded hold applies.` });
    if (!(b.attorney > 0) && ['at_legal', 'lien_filed', 'judgment'].includes(state)) flags.push({ code: 'attorney', text: 'The lot is recorded at legal; interest is charged under the association\'s policy unless a recorded hold applies.' });
    const hold = holds.get(t.property_id);
    if (hold) flags.push({ code: 'interest_hold', reason_code: hold.code, text: hold.text });
    // A payment plan does not stop interest (Ed 2026-11-29: "yes charge interest on payment plan accounts"):
    // the account is charged under the association's configured policy and the plan is noted, not held.
    if (b.plan || planProps.has(t.property_id) || state === 'on_payment_plan') flags.push({ code: 'payment_plan', text: 'A payment plan is recorded on the account; interest is charged under the association\'s policy.' });
    if (b.bankruptcy || bankruptProps.has(t.property_id) || state === 'in_bankruptcy') flags.push({ code: 'bankruptcy', text: 'Bankruptcy is recorded on the account (automatic stay / discharge): interest needs review.' });
    if (b.returns > 0) flags.push({ code: 'returned_payment', text: `Returned payment in the period ($${money(b.returns)}).` });
    if (b.credit_open < 0) flags.push({ code: 'unapplied_credit', text: `Holds an unapplied credit of $${money(-b.credit_open)}.` });
    if (b.unclassified > 0 && eligible > 0) flags.push({ code: 'unclassified_credit', text: `A credit of $${money(b.unclassified)} does not say whether it reduces the assessment.` });
    if (b.closing_due > 0 && eligible > 0) flags.push({ code: 'closing_settlement', text: `Past-due principal includes ${money(b.closing_due)} billed at a closing or for the builder (collected by the title company at settlement): interest needs review.` });
    if (interestNoOwner.has(t.property_id)) flags.push({ code: 'interest_owner_unclear', text: `Interest is already on this lot in ${runMonth} with no clear owner.` });
    const tr = transit.get(t.id);
    if (tr) flags.push({ code: 'payment_in_transit', text: `An online bank payment of $${money(tr.cents)} submitted ${tr.first} has not cleared yet. Once it clears it is effective ${tr.first}; interest waits until it clears or fails.` });
    if (b.interest_rows) flags.push({ code: 'already_charged', text: `Interest of ${money(b.existing_interest)} is already recorded for ${runMonth}.` });
    items.push({
      tenure_id: t.id, property_id: t.property_id, address: p.street_address || null,
      vantaca_account_id: t.vantaca_account_id || p.vantaca_account_id || null, trusted_account_number: p.trusted_account_number || null, contact_id: b.contact_id,
      eligible_charges_cents: b.eligible_charges, assessment_credits_cents: credited, receipts_cents: -b.receipts, returns_cents: b.returns, applied_cents: applied,
      eligible_principal_cents: eligible, interest_cents: b.interest_rows ? 0 : interest,
      flags, exception: flags.some((f) => exceptionFlags.includes(f.code) || f.code === 'payment_in_transit'), skip: b.interest_rows > 0,
      description: `Interest ${run}: ${rateBps / 100}% per year / 12 on assessment principal ${money(eligible)} at ${cutoff} = ${money(interest)}`,
    });
  }
  items.sort((a, b) => String(a.address).localeCompare(String(b.address)));
  const sum = (list, k) => list.reduce((s, i) => s + i[k], 0);
  const live = items.filter((i) => !i.skip && i.interest_cents > 0);
  const clean = live.filter((i) => !i.exception), exc = live.filter((i) => i.exception);
  return {
    run_date: run, as_of_date: cutoff, rule: { rate_bps: rateBps, grace_days: grace, due_offset_days: offset, calculation_cutoff: cutoff, basis: 'eligible assessment principal at the cutoff, receipts applied to delinquent assessments first; once per month' },
    items, unmatched, latest_receipt_date: latestReceipt,
    totals: {
      owners: live.length, principal_cents: sum(live, 'eligible_principal_cents'), interest_cents: sum(live, 'interest_cents'),
      clean_owners: clean.length, clean_interest_cents: sum(clean, 'interest_cents'),
      exception_owners: exc.length, exception_interest_cents: sum(exc, 'interest_cents'),
      skipped_already_charged: items.filter((i) => i.skip).length, unmatched_receipts: unmatched.length,
    },
  };
}

// The association's own policy. No association inherits another's rate or grace period.
function requirePolicy(settings) {
  const s = settings || {};
  if (!(Number(s.rate_bps) > 0) || s.grace_days == null || !Number.isFinite(Number(s.grace_days))) throw Object.assign(new Error('interest policy not configured: set the rate and grace period from this association\'s governing documents'), { code: 'interest_policy_missing' });
  return s;
}
const monthEndBefore = (run) => { const x = new Date(`${day(run).slice(0, 7)}-01T00:00:00Z`); x.setUTCDate(0); return x.toISOString().slice(0, 10); };
// Ed 2026-12-01: "Standardize the interest calculation methodology across all associations using eligible outstanding
// assessment principal as of the preceding month-end, regardless of the actual execution date." prior_month_end is the
// platform standard and the default: a policy without calc_cutoff gets it, so a new association cannot silently differ.
// The run-date cutoff remains only for an explicit calc_cutoff 'run_date' (no association uses it).
const cutoffFor = (settings, run) => ((settings || {}).calc_cutoff === 'run_date' ? null : monthEndBefore(run));

// PURE. Each owner and month with posted interest since the cutover, recalculated on today's ledger.
// Every row counts from its EFFECTIVE date, whenever it was entered. correction_cents: negative
// = credit the owner, positive = undercharged. A tagged correction nets into the month it corrects;
// an untagged interest credit is a waiver and is left alone. Nothing is changed here.
function reviewPostedInterest(inp) {
  const cut = day(inp.cutoverDate || '0000-00-00');
  const monthOf = (r) => r.corrects_month || day(r.transaction_date).slice(0, 7);
  // Only the monthly program's own interest is reviewed: monthly-run charges and the corrections
  // tagged with corrects_month. Interest charged on special terms through an owner-authorized journal
  // entry (e.g. Ch 13 post-petition interest under a discharge, 2026-11-28) is not monthly interest and
  // must never be "corrected" back to the monthly formula.
  const posted = inp.rows.filter((r) => r.charge_category === 'interest' && r.txn_type !== 'balance_brought_forward' && day(r.transaction_date) >= cut
    && !(r.interest_source === 'kat_journal_entry' && !r.corrects_month));
  const T = new Map(inp.tenures.map((x) => [x.id, x]));
  const ownerOf = (r, run) => {
    if (r.tenure_id) return r.tenure_id;
    const c = inp.tenures.filter((x) => x.property_id === r.property_id && x.kind === 'owner' && (!x.start_date || day(x.start_date) <= run) && (!x.end_date || day(x.end_date) >= run));
    return c.length === 1 ? c[0].id : null;
  };
  const out = [];
  for (const ym of [...new Set(posted.map(monthOf))].sort()) {
    const run = `${ym}-01`; const mine = posted.filter((r) => monthOf(r) === ym); const cutoff = cutoffFor(inp.settings, run) || run;
    const r = computeInterest({ ...inp, rows: inp.rows.filter((x) => !mine.includes(x)), runDate: run, asOfDate: cutoffFor(inp.settings, run) });
    const want = new Map(r.items.map((i) => [i.tenure_id, i])); const got = new Map();
    for (const x of mine) {
      const tid = ownerOf(x, run); const k = tid || `lot:${x.property_id}`;
      const g = got.get(k) || { tenure_id: tid, property_id: x.property_id, cents: 0, corrections: 0, waived: false, first: null };
      if (!x.corrects_month && Number(x.amount_cents) < 0) g.waived = true; else g.cents += Number(x.amount_cents);
      if (x.corrects_month) g.corrections += 1; else if (x.created_at && (!g.first || x.created_at < g.first)) g.first = x.created_at;
      got.set(k, g);
    }
    for (const g of got.values()) {
      const i = g.tenure_id ? want.get(g.tenure_id) : null; const exp = i ? i.interest_cents : 0;
      if (exp === g.cents) continue;
      const ten = g.tenure_id ? T.get(g.tenure_id) : null;
      const causes = !g.first ? [] : inp.rows.filter((x) => x.property_id === g.property_id && x.created_at > g.first && day(x.transaction_date) <= cutoff && x.charge_category !== 'interest' && x.txn_type !== 'balance_brought_forward')
        .map((x) => `${x.charge_category || x.txn_type} ${money(x.amount_cents)} effective ${day(x.transaction_date)}`).slice(0, 5);
      out.push({ month: ym, cutoff, tenure_id: g.tenure_id, former_owner: !!(ten && ten.end_date), property_id: g.property_id, address: (i && i.address) || (inp.properties.find((x) => x.id === g.property_id) || {}).street_address || null,
        posted_cents: g.cents, recalculated_cents: exp, correction_cents: exp - g.cents, principal_cents: i ? i.eligible_principal_cents : 0, prior_corrections: g.corrections, waived: g.waived,
        flags: i ? i.flags.map((f) => f.code) : [], exception: !!(i && i.exception), causes });
    }
  }
  return out;
}

// PURE. Would this run still charge the same amounts? (checked again at approval)
function changedSince(preview, fresh) {
  const F = new Map(fresh.map((i) => [i.tenure_id, i])); const P = new Map(preview.map((i) => [i.tenure_id, i])); const out = [];
  for (const k of new Set([...F.keys(), ...P.keys()])) { const a = P.get(k), b = F.get(k); const x = a && !a.skip ? a.interest_cents : 0, y = b && !b.skip ? b.interest_cents : 0; if (x !== y || !!(a && a.exception) !== !!(b && b.exception)) out.push({ tenure_id: k, address: (b || a).address, prepared_cents: x, now_cents: y }); }
  return out;
}

async function pageAll(supabase, table, select, apply) {
  const out = [];
  for (let i = 0; ; i += 1000) {
    const { data, error } = await apply(supabase.from(table).select(select)).order('id').range(i, i + 999);
    if (error) throw new Error(`${table}: ${error.message}`);
    out.push(...data); if (data.length < 1000) break;
  }
  return out;
}

async function loadInputs(supabase, community_id) {
  const { data: batches, error: be } = await supabase.from('transaction_upload_batches').select('id').eq('community_id', community_id).eq('status', 'committed');
  if (be) throw new Error(`batches: ${be.message}`);
  const ids = batches.map((b) => b.id); const rows = [];
  for (let i = 0; i < ids.length; i += 50) rows.push(...await pageAll(supabase, 'homeowner_transactions',
    'id, tenure_id, property_id, vantaca_account_id, trusted_account_number, contact_id, transaction_date, due_date, txn_type, charge_category, amount_cents, description, reverses_txn_id, created_at, corrects_month:raw_row_jsonb->>corrects_month, interest_source:raw_row_jsonb->>source',
    (q) => q.in('source_batch_id', ids.slice(i, i + 50))));
  const tenures = await pageAll(supabase, 'ownership_tenures', 'id, property_id, kind, start_date, end_date, vantaca_account_id', (q) => q.eq('community_id', community_id));
  const properties = await pageAll(supabase, 'properties', 'id, street_address, vantaca_account_id, trusted_account_number', (q) => q.eq('community_id', community_id));
  const collections = await pageAll(supabase, 'ar_account_collections', 'id, property_id, collection_status', (q) => q.eq('community_id', community_id));
  const plans = await pageAll(supabase, 'payment_plans', 'id, property_id, status, terms_summary, notes', (q) => q.eq('community_id', community_id));
  const { data: enforcement, error: ee } = await supabase.from('v_current_enforcement_state').select('property_id, state').eq('community_id', community_id).order('property_id').limit(1000);
  if (ee) throw new Error(`enforcement states: ${ee.message}`);
  if (enforcement.length >= 1000) throw new Error('enforcement states: at the 1000-row cap');
  const { data: comm, error: ce } = await supabase.from('communities').select('id, gl_cutover_date, management_company_id, account_code').eq('id', community_id).single();
  if (ce) throw new Error(`community: ${ce.message}`);
  // Online payments submitted but not cleared (bounded: a community has a handful in flight at most). '*' because
  // submitted_at exists only after migration 646.
  const { data: inTransit, error: te } = await supabase.from('payments').select('*').eq('community_id', community_id).eq('product_type', 'assessment_payment')
    .eq('fee_type', 'assessment').eq('settlement_state', 'processing').order('id').limit(1000);
  if (te) throw new Error(`payments in transit: ${te.message}`);
  if (inTransit.length >= 1000) throw new Error('payments in transit: at the 1000-row cap');
  return { rows, tenures, properties, collections, plans, enforcement, community: comm, inTransit: inTransit.map((x) => ({ tenure_id: x.tenure_id, property_id: x.property_id, amount_cents: x.amount_cents, submitted_at: x.submitted_at || null, created_at: x.created_at })) };
}

async function previewInterest(supabase, { community_id, run_date, as_of_date = null, settings }) {
  requirePolicy(settings);
  const inp = await loadInputs(supabase, community_id);
  const base = { ...inp, cutoverDate: inp.community.gl_cutover_date, settings };
  return { ...computeInterest({ ...base, runDate: run_date, asOfDate: as_of_date }), posted_review: reviewPostedInterest(base) };
}

// Post the approved items (LOPF pattern): a draft ledger batch, one interest row per
// tenure, one GL entry (Dr homeowner AR per property / Cr interest income) through the
// guarded poster, then commit the batch. A failure after the draft marks it reverted;
// nothing is ever deleted. Refuses a second posting for the same reference.
async function postInterest(supabase, { community_id, run_date, items, settings, actor }) {
  const { postJournalEntry } = require('../accounting/posting');
  requirePolicy(settings);
  const run = day(run_date); const ym = run.slice(0, 7);
  const post = items.filter((i) => i.interest_cents > 0 && !i.skip);
  if (!post.length) return { posted: 0, interest_cents: 0, note: 'nothing to post' };
  const total = post.reduce((s, i) => s + i.interest_cents, 0);
  const { data: comm, error: ce } = await supabase.from('communities').select('management_company_id, account_code').eq('id', community_id).single();
  if (ce) throw new Error(`community: ${ce.message}`);
  // Once per owner and month, whatever posted it. A second entry in the month is allowed only for
  // owners with no interest in it (exceptions approved later), under its own reference.
  const base = `INT-${comm.account_code || community_id.slice(0, 8)}-${ym}`;
  const { data: prior, error: de } = await supabase.from('journal_entries').select('id, reference').eq('community_id', community_id).like('reference', `${base}%`).limit(100);
  if (de) throw new Error(`duplicate check: ${de.message}`);
  // A correction (raw_row_jsonb.corrects_month) belongs to the month it corrects, whatever day it
  // posted (same rule as loadInputs): an August correction posted 11/25 is not November interest.
  const { data: chargedRows, error: he } = await supabase.from('homeowner_transactions').select('id, property_id, corrects_month:raw_row_jsonb->>corrects_month, transaction_upload_batches!inner(status)').eq('community_id', community_id).eq('charge_category', 'interest')
    .neq('txn_type', 'balance_brought_forward').eq('transaction_upload_batches.status', 'committed').gte('transaction_date', `${ym}-01`).lt('transaction_date', addDays(`${ym}-28`, 4).slice(0, 8) + '01').in('property_id', post.map((i) => i.property_id)).limit(1000);
  if (he) throw new Error(`duplicate check: ${he.message}`);
  const charged = (chargedRows || []).filter((x) => !x.corrects_month || x.corrects_month === ym);
  if (charged.length) throw Object.assign(new Error(`interest for ${ym} is already posted for ${new Set(charged.map((x) => x.property_id)).size} of these owners; refresh the run`), { code: 'duplicate' });
  const ref = (prior || []).length ? `${base}-S${prior.length}` : base;
  const { data: roles } = await supabase.from('community_account_roles').select('role, account_id').eq('community_id', community_id);
  const arRole = (roles || []).find((r) => r.role === 'homeowner_ar');
  const { data: coa, error: ae } = await supabase.from('chart_of_accounts').select('id, account_number, fund_id').eq('community_id', community_id).in('account_number', ['1300', settings.income_account_number || '4030']);
  if (ae) throw new Error(`accounts: ${ae.message}`);
  const ar = arRole ? { id: arRole.account_id } : coa.find((a) => a.account_number === '1300');
  const inc = coa.find((a) => a.account_number === (settings.income_account_number || '4030'));
  if (!ar || !inc) throw new Error('homeowner AR or interest income account missing');
  const label = `Interest ${run} (${(settings.rate_bps ?? 1000) / 100}% per year on assessment principal)`;
  // Control accounts (Ed 2026-11-28, migration 599): the interest is owner activity. The engine writes the GL
  // lines and each owner's ledger row in ONE transaction (no draft batch, no separate commit).
  const PP = require('../accounting/posting');
  const ctl = typeof PP.controlAccounts === 'function' ? await PP.controlAccounts(community_id) : null;
  if (ctl && ctl.get(ar.id) && ctl.get(ar.id).subledger === 'homeowner') {
    const je = await postJournalEntry({ community_id, posting_date: run, reference: ref, source_module: 'assessment_billing', source_reference: `interest:${community_id}:${ym}${ref === base ? '' : ref.slice(base.length)}`,
      description: `Late interest ${run}: ${post.length} owners, ${(settings.rate_bps ?? 1000) / 100}% per year on assessment principal`, notes: actor, created_by: 'interest',
      lines: [...post.map((i) => ({ account_id: ar.id, debit_cents: i.interest_cents, credit_cents: 0, property_id: i.property_id, memo: `Interest ${run} ${i.address || i.property_id} on principal ${money(i.eligible_principal_cents)}`,
        owner: { property_id: i.property_id, tenure_id: i.tenure_id, charge_category: 'interest', txn_type: 'charge', description: i.description, raw: { source: 'interest_run', run_date: run } } })),
        { account_id: inc.id, debit_cents: 0, credit_cents: total, memo: `Late interest ${run} (${post.length} owners)` }] });
    return { posted: post.length, interest_cents: total, journal_reference: (je.entry || {}).reference || ref, batch_id: je.ledger_batch_id };
  }
  const { data: batch, error: be } = await supabase.from('transaction_upload_batches').insert({
    management_company_id: comm.management_company_id, community_id, period_label: label, as_of_date: run, source_format: 'manual',
    row_count: post.length, account_count: post.length, total_charges_cents: total, total_payments_cents: 0, status: 'draft',
    min_transaction_date: run, max_transaction_date: run, notes: `Monthly interest run; GL ${ref}. ${actor}`,
  }).select('id').single();
  if (be) throw new Error(`batch: ${be.message}`);
  const fail = async (why) => {
    await supabase.from('transaction_upload_batches').update({ status: 'reverted', reverted_at: new Date().toISOString(), reverted_reason: `posting failed: ${why}`.slice(0, 500) }).eq('id', batch.id);
    throw new Error(`interest posting failed (draft batch ${batch.id} reverted): ${why}`);
  };
  const { error: ie } = await supabase.from('homeowner_transactions').insert(post.map((i, n) => ({
    source_batch_id: batch.id, source_row_index: n + 1, community_id, vantaca_account_id: i.vantaca_account_id, trusted_account_number: i.trusted_account_number,
    property_id: i.property_id, contact_id: i.contact_id || null, tenure_id: i.tenure_id, transaction_date: run, description: i.description,
    txn_type: 'charge', charge_category: 'interest', amount_cents: i.interest_cents,
  })));
  if (ie) await fail(ie.message);
  let je;
  try {
    je = await postJournalEntry({ community_id, posting_date: run, reference: ref, source_module: 'assessment_billing', source_reference: `interest:${community_id}:${ym}${ref === base ? '' : ref.slice(base.length)}`,
      description: `Late interest ${run}: ${post.length} owners, ${(settings.rate_bps ?? 1000) / 100}% per year on assessment principal`, notes: actor,
      lines: [...post.map((i) => ({ account_id: ar.id, debit_cents: i.interest_cents, credit_cents: 0, property_id: i.property_id, memo: `Interest ${run} ${i.address || i.property_id} on principal ${money(i.eligible_principal_cents)}` })),
        { account_id: inc.id, debit_cents: 0, credit_cents: total, memo: `Late interest ${run} (${post.length} owners)` }] });
  } catch (e) { await fail(e.message); }
  const { error: ue } = await supabase.from('transaction_upload_batches').update({ status: 'committed' }).eq('id', batch.id);
  if (ue) throw new Error(`GL ${ref} posted but the ledger batch ${batch.id} did not commit: ${ue.message}. Commit it; do not re-run.`);
  return { posted: post.length, interest_cents: total, journal_reference: (je.entry || {}).reference || ref, batch_id: batch.id };
}

module.exports = { inTransitByTenure, EXCEPTION_FLAGS, HOLD_REASONS, interestHolds, computeInterest, previewInterest, postInterest, loadInputs, reviewPostedInterest, changedSince, requirePolicy, cutoffFor };
