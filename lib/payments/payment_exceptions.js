// ============================================================================
// lib/payments/payment_exceptions.js  (Ed 2026-12-03)
// ----------------------------------------------------------------------------
// Ed: "Kat owns payment reconciliation, returns and chargebacks; Amanda oversees exceptions."
//
// Deterministic software does the routine (payment_lifecycle.js + payment_store.js): settlement
// posting, the automatic ledger reversal of a full refund or chargeback, payout staging and the
// payout-to-deposit match in Kat's monthly bank reconciliation (lib/banking/stripe_clearing.js).
// An event that needs judgment becomes ONE objective owned by Kat, with its evidence:
//
//   ach_return       a bank (ACH) payment Stripe reported failed/returned. Never credited; Kat
//                    confirms the owner's account shows it unpaid and notes the return.
//   dispute          a dispute opened (with Stripe's evidence due date). The ledger reversal and the
//                    association-share recovery already ran; Kat assembles the evidence. Submitting
//                    a response to Stripe is the owner's decision.
//                    The dispute's CLOSE attaches to the same objective: won -> Kat re-credits the
//                    homeowner through her journal-entry queue (prepare_journal_entry); the association
//                    share going back to its Stripe account is a disbursement (Ed). Lost -> the
//                    reversal stands; Kat confirms and closes.
//   payout_mismatch  a payout whose components do not tie to our payments or to its own amount, a
//                    payout that failed, or a payout the bank rec found no deposit for.
//   posting_failed   a payment Stripe settled that is not on the books (blocked posting, paid after
//                    failure, failure after settlement, a reversal that could not post).
//   homeowner_report a homeowner reports a payment error (incorrect, duplicate, unauthorized,
//                    misapplied, other), from the portal's account page or by email through the existing
//                    intake (Ed's payment terms 6.1-6.4: Bedrock investigates and communicates the result).
//                    The payment is linked when it can be identified; the result is due within
//                    REPORT_RESPONSE_BUSINESS_DAYS. The homeowner's acknowledgment goes through the existing
//                    homeowner email channel (portal) or the existing reply drafting (email).
//
// ONE per event: subject_key kat_payment:<kind>:<stripe id or payment id>, looked up in ANY status
// first (a replayed event never reopens closed work as a duplicate), and the open-subject unique index
// (migration 489) refuses a concurrent second insert. A later event of the same dispute attaches to it.
// owner_persona 'kat', accountable_persona 'amanda': Amanda's oversight sweep (lib/team/oversight.js,
// prefix kat_payment:) raises an overdue or undated one to her, once. Nothing here posts, refunds,
// pays, waives or emails anyone.
// ============================================================================
'use strict';

const PREFIX = 'kat_payment:';
const KINDS = Object.freeze(['ach_return', 'dispute', 'payout_mismatch', 'posting_failed', 'homeowner_report']);
// The homeowner's report kinds (terms 6.2) and the response window Kat works to.
const REPORT_TYPES = Object.freeze({ incorrect_amount: 'an incorrect amount', duplicate: 'a duplicate payment', unauthorized: 'a payment they did not authorize', misapplied: 'a payment applied to the wrong charge or account', other: 'another payment problem' });
const REPORT_RESPONSE_BUSINESS_DAYS = 10;
const OPEN = ['open', 'waiting_human', 'waiting_third_party', 'waiting_resident'];
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const usd = (c) => (c == null || !Number.isFinite(Number(c)) ? 'an unknown amount' : `$${(Math.abs(Number(c)) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const centralDay = (iso) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date(iso));
const epochIso = (s) => (Number.isFinite(Number(s)) && Number(s) > 0 ? new Date(Number(s) * 1000).toISOString() : null);

function keyFor(kind, ref) {
  if (!KINDS.includes(kind)) throw new Error(`unknown payment exception kind ${kind}`);
  if (!ref) throw new Error(`a ${kind} exception needs its Stripe or payment reference`);
  return `${PREFIX}${kind}:${ref}`;
}

/**
 * PURE. What Kat is asked to do for one event. ev: { kind, ref, phase?, payment?, amount_cents, reason, code,
 * dispute_id, due_by (epoch s), payout_id, detail, outcome } -> { subject_key, title, next_action, due, priority, refs }
 * payment: { id, confirmation_number, amount_cents, address, trusted_account_number, payment_method_type }
 */
function describe(ev, { now = new Date() } = {}) {
  const BD = require('../team/business_days');
  const p = ev.payment || {};
  const who = `${p.confirmation_number ? `payment ${p.confirmation_number}` : p.id ? `payment ${String(p.id).slice(0, 8)}` : 'an online payment'}${p.address ? ` (${p.address}${p.trusted_account_number ? `, account ${p.trusted_account_number}` : ''})` : ''}`;
  const amt = usd(ev.amount_cents != null ? ev.amount_cents : p.amount_cents);
  const nextDay = BD.addBusinessDays(new Date(now).toISOString(), 1);
  const refs = { kind: 'payment_exception', exception: ev.kind, payment_id: p.id || null, property_id: p.property_id || null, confirmation_number: p.confirmation_number || null,
    amount_cents: ev.amount_cents != null ? Number(ev.amount_cents) : (p.amount_cents != null ? Math.abs(Number(p.amount_cents)) : null),
    reason: ev.reason ? short(ev.reason, 500) : null, code: ev.code || null, dispute_id: ev.dispute_id || null, payout_id: ev.payout_id || null,
    evidence_due_by: epochIso(ev.due_by), detail: ev.detail ? short(ev.detail, 1000) : null, outcome: ev.outcome || null };
  switch (ev.kind) {
    case 'ach_return':
      return { subject_key: keyFor('ach_return', ev.ref), priority: 'high', due: nextDay, refs,
        title: short(`Kat: bank payment returned, ${who}`, 200),
        next_action: short(`Kat: the bank payment ${who} for ${amt} was returned${ev.code ? ` (${ev.code})` : ''}: ${ev.reason || 'no reason given'}. It was never credited. Confirm the owner's account shows the charges still open, note the return on the account, and close this with what you checked. No fee, waiver or homeowner email from here.`, 1000) };
    case 'dispute': {
      const dueIso = epochIso(ev.due_by);
      // Two business days ahead of Stripe's evidence deadline, never later than the deadline, never in the past.
      let due = dueIso ? BD.addBusinessDays(new Date(new Date(dueIso).getTime() - 3 * 864e5).toISOString(), 1) : nextDay;
      if (dueIso && due > dueIso) due = dueIso;
      if (due < new Date(now).toISOString()) due = nextDay;
      const phase = ev.phase || 'opened';
      const text = phase === 'won'
        ? `Kat: dispute ${ev.dispute_id} on ${who} was WON; Stripe returned ${amt}. Re-credit the homeowner through your journal-entry queue (prepare_journal_entry): an owner receipt of ${amt} (Dr Stripe clearing / Cr homeowner), dated the day the dispute closed, citing dispute ${ev.dispute_id}, so the chargeback reversal is offset and the charges it reopened are paid again. Returning the association's share to its Stripe account is a disbursement: request it from Ed (request_owner_authorization). Close this when the re-credit is posted and read back.`
        : phase === 'lost'
          ? `Kat: dispute ${ev.dispute_id} on ${who} was LOST. The chargeback reversal already on the owner's ledger stands. Confirm the owner's balance shows the charges open again and close this with what you checked.`
          : `Kat: dispute ${ev.dispute_id} opened on ${who} for ${amt} (${ev.reason || 'no reason given'}). The payment was reversed on the owner's ledger (chargeback)${ev.outcome && ev.outcome.recovery ? ` and the association's share recovery: ${ev.outcome.recovery}` : ''}. Assemble the evidence (the payment record and confirmation, the receipt sent, the authorization, the account history) on this item${dueIso ? ` before Stripe's deadline ${centralDay(dueIso)}` : ''}. Submitting a response to Stripe is Ed's decision: request it with the evidence attached.`;
      return { subject_key: keyFor('dispute', ev.dispute_id || ev.ref), priority: 'high', due, refs: { ...refs, phase },
        title: short(`Kat: dispute ${phase === 'opened' ? 'opened' : phase} on ${who}`, 200), next_action: short(text, 1200) };
    }
    case 'payout_mismatch':
      return { subject_key: keyFor('payout_mismatch', ev.payout_id || ev.ref), priority: 'high', due: nextDay, refs,
        title: short(`Kat: Stripe payout ${ev.payout_id || ev.ref} does not tie`, 200),
        next_action: short(`Kat: Stripe payout ${ev.payout_id || ev.ref} (${amt}) does not tie: ${ev.detail || ev.reason || 'see the payout rows'}. Find the difference (the payout's components against our payments and reversals, and the bank deposit), correct it through the bank reconciliation, and close this with the reconciliation that shows it tied.`, 1000) };
    case 'homeowner_report': {
      const what = REPORT_TYPES[ev.problem_type] || REPORT_TYPES.other;
      const due = BD.addBusinessDays(new Date(now).toISOString(), REPORT_RESPONSE_BUSINESS_DAYS);
      return { subject_key: keyFor('homeowner_report', ev.ref), priority: ev.problem_type === 'unauthorized' ? 'high' : 'normal', due,
        refs: { ...refs, problem_type: ev.problem_type || 'other', channel: ev.channel || null, email_id: ev.email_id || null, reporter: ev.reporter || null, response_due: due },
        title: short(`Kat: homeowner reports ${what}${p.address ? `, ${p.address}` : ''}`, 200),
        next_action: short(`Kat: the homeowner reports ${what}${p.id ? ` on ${who} (${amt})` : ' (no payment identified yet: find it from the account and their description)'} via ${ev.channel === 'email' ? 'email' : 'the portal'}: "${short(ev.reason || '', 600)}". Investigate against the payment record, the owner ledger and Stripe; correct anything wrong through the existing paths (Retry posting, your journal-entry queue). If a refund is warranted, recommend it to Ed here with the reason (homeowner_request, our_error or duplicate), the amount and the evidence; a refund is Ed's decision and only the owner can execute it. Record the result here and reply to the homeowner with it by ${centralDay(due)}.`, 1200) };
    }
    case 'posting_failed':
      return { subject_key: keyFor('posting_failed', ev.ref), priority: 'high', due: nextDay, refs,
        title: short(`Kat: settled payment not on the books, ${who}`, 200),
        next_action: short(`Kat: ${who} for ${amt} cleared at Stripe but is not on the books: ${ev.reason || 'posting stopped'}. Fix the cause (account role, open period, the payment's state) and finish it with Retry posting on the payment (/admin/payments); a reversal that could not post is finished the same way. Close this when the owner ledger and the GL entry read back.`, 1000) };
    default:
      throw new Error(`unknown payment exception kind ${ev.kind}`);
  }
}

async function paymentFacts(supabase, paymentId) {
  if (!paymentId) return null;
  const { data: p, error } = await supabase.from('payments').select('id, community_id, property_id, confirmation_number, amount_cents, trusted_account_number, payment_method_type')
    .eq('id', paymentId).maybeSingle();
  if (error) throw new Error(`payment lookup: ${error.message}`);
  if (!p) return null;
  let address = null;
  if (p.property_id) {
    const { data: pr } = await supabase.from('properties').select('street_address').eq('id', p.property_id).maybeSingle();
    address = (pr && pr.street_address) || null;
  }
  return { ...p, amount_cents: Math.abs(Number(p.amount_cents)), address };
}

async function appendEvent(supabase, objectiveId, summary) {
  const { error } = await supabase.from('objective_events').insert({ objective_id: objectiveId, actor: 'system', kind: 'note', summary: short(summary, 1000) });
  if (error) console.warn('[payment_exceptions] objective event not recorded', JSON.stringify({ objective_id: objectiveId, error: error.message }));
}

/**
 * Open (or attach to) the ONE Kat objective for this event. ev as describe(); ev.payment_id or ev.payment
 * names the payment; ev.community_id when there is no payment (a payout). Returns { action, objective_id, subject_key }.
 * action: opened | attached | exists. Throws on a database error (callers decide; the webhook path logs it).
 */
async function routePaymentException(supabase, ev, { now = new Date() } = {}) {
  const payment = ev.payment || (ev.payment_id ? await paymentFacts(supabase, ev.payment_id) : null);
  const d = describe({ ...ev, payment }, { now });
  const community_id = ev.community_id || (payment && payment.community_id) || null;
  const find = async () => {
    const { data, error } = await supabase.from('objectives').select('id, status, subject_refs').eq('subject_key', d.subject_key).order('created_at', { ascending: false }).limit(1);
    if (error) throw new Error(`objective lookup: ${error.message}`);
    return (data || [])[0] || null;
  };
  const cur = await find();
  if (cur) {
    const phase = d.refs.phase;
    const prior = cur.subject_refs || {};
    // The same event again (a replay): nothing changes.
    if (!phase || phase === prior.phase) return { action: 'exists', objective_id: cur.id, subject_key: d.subject_key };
    // A later stage of the same dispute: it attaches to the dispute's objective and becomes Kat's next action.
    const patch = { subject_refs: { ...prior, ...d.refs, phases: [...new Set([...(prior.phases || [prior.phase || 'opened']), phase])] }, next_action: d.next_action, next_action_due: d.due,
      priority: d.priority, updated_at: new Date(now).toISOString(), last_activity_at: new Date(now).toISOString() };
    const reopened = !OPEN.includes(cur.status);
    if (reopened) Object.assign(patch, { status: 'open', closed_at: null, closed_reason: null });
    const { error } = await supabase.from('objectives').update(patch).eq('id', cur.id);
    if (error) throw new Error(`objective update: ${error.message}`);
    await appendEvent(supabase, cur.id, `Dispute ${phase}: ${d.next_action}`);
    return { action: 'attached', objective_id: cur.id, subject_key: d.subject_key, reopened };
  }
  const row = { management_company_id: require('../company').BEDROCK_MGMT_CO_ID, community_id, title: d.title, goal: d.next_action, objective_type: 'other',
    owner_persona: 'kat', accountable_persona: 'amanda', domain: 'accounting', priority: d.priority, autonomy_class: 'REVIEW', status: 'open',
    resident_property_id: (payment && payment.property_id) || (ev.reporter && ev.reporter.property_id) || null,
    resident_contact_id: (ev.reporter && ev.reporter.contact_id) || null, resident_email: (ev.reporter && ev.reporter.email) || null, subject_key: d.subject_key, subject_refs: d.refs,
    next_action: d.next_action, next_action_due: d.due, needs_reasoning: false, last_activity_at: new Date(now).toISOString() };
  const ins = await supabase.from('objectives').insert(row).select('id').single();
  if (ins.error) {
    if (String(ins.error.code) === '23505') { const again = await find(); if (again) return { action: 'exists', objective_id: again.id, subject_key: d.subject_key }; }
    throw new Error(`objective insert: ${ins.error.message}`);
  }
  await appendEvent(supabase, ins.data.id, `Opened for Kat: ${d.next_action}`);
  return { action: 'opened', objective_id: ins.data.id, subject_key: d.subject_key };
}

/** PURE: the bank-rec exceptions that are a payout not tying (lib/banking/stripe_clearing.js codes). */
const PAYOUT_REC_CODES = new Set(['stripe_payout_not_matched', 'stripe_payout_failed_after_posting']);
function payoutExceptionsFromRec(exceptions) {
  return (exceptions || []).filter((e) => e && PAYOUT_REC_CODES.has(e.code) && e.payout_id)
    .map((e) => ({ kind: 'payout_mismatch', ref: e.payout_id, payout_id: e.payout_id, amount_cents: e.amount_cents, detail: e.text }));
}

// After Kat's bank reconciliation is prepared: each payout it could not tie becomes Kat's objective (once).
async function routeRecExceptions(supabase, { community_id, exceptions }) {
  const out = { routed: 0, errors: [] };
  for (const ev of payoutExceptionsFromRec(exceptions).slice(0, 50)) {
    try { const r = await routePaymentException(supabase, { ...ev, community_id }); if (r.action === 'opened') out.routed++; }
    catch (e) { out.errors.push(e.message); console.error('[payment_exceptions] bank-rec payout exception not routed', JSON.stringify({ community_id, payout_id: ev.payout_id, error: e.message })); }
  }
  return out;
}

// PURE. Does a homeowner's email report a payment error? -> problem_type or null. Deliberately narrow: a
// question about a balance is not a report of an error.
const REPORT_RX = [
  ['duplicate', /\b(charged|billed|debited|paid|drafted|taken)\s+(me\s+)?twice\b|\bdouble[-\s]?(charged|charge|payment|billed|draft(ed)?)\b|\bduplicate\s+(payment|charge|draft|transaction)s?\b/i],
  ['unauthorized', /\b(unauthori[sz]ed|fraudulent)\s+(payment|charge|debit|draft|withdrawal|transaction)|\b(did\s*n[o']?t|never)\s+authori[sz]e[d]?\b/i],
  ['incorrect_amount', /\b(wrong|incorrect)\s+amount\b|\b(charged|debited|drafted|took)\s+(me\s+)?(the\s+)?wrong\b|\bover[-\s]?charged\b/i],
  ['misapplied', /\b(payment|check)\s+(was\s+)?(not|never)\s+(applied|credited|posted)\b|\b(misapplied|applied\s+to\s+the\s+wrong)\b|\bpaid\s+but\s+(my\s+)?(account|balance)\s+(still\s+)?(shows|says)\b/i],
];
function paymentProblemType(text) {
  const t = String(text || '');
  for (const [k, rx] of REPORT_RX) if (rx.test(t)) return k;
  return null;
}
const CONF_RX = /\bBP-?[0-9A-Z]{4}-?[0-9A-Z]{4}\b/i;

// PURE. A full card or bank account number never lands in an objective: any run of 12+ digits (spaces or
// dashes allowed between them) is replaced by its last four. Shorter numbers (amounts, dates, a lot number) stay.
function maskAccountNumbers(text) {
  return String(text || '').replace(/\d(?:[\s-]?\d){11,}/g, (m) => `[number removed, ending ${m.replace(/\D/g, '').slice(-4)}]`);
}

// Email intake (lib/email/graph_ingest, after the message is stored): a homeowner's email reporting a payment
// error becomes ONE Kat objective per message, the payment linked by its confirmation number when quoted.
async function routeEmailReport(supabase, { email_id, subject, body, community_id, property_id, contact_id, sender_email }) {
  const problem = paymentProblemType(`${subject || ''}
${body || ''}`);
  if (!problem || !email_id || !(property_id || contact_id)) return { action: 'not_a_report' };
  let payment_id = null;
  const m = CONF_RX.exec(`${subject || ''} ${body || ''}`);
  if (m) {
    const { normalizeConfirmationNumber } = require('./confirmation_number');
    const n = normalizeConfirmationNumber(m[0]);
    if (n) {
      let q = supabase.from('payments').select('id, community_id, property_id').eq('confirmation_number', n).eq('fee_type', 'assessment').limit(1);
      if (property_id) q = q.eq('property_id', property_id);
      const { data, error } = await q;
      if (error) throw new Error(`payment by confirmation: ${error.message}`);
      payment_id = (data && data[0] && data[0].id) || null;
    }
  }
  return routePaymentException(supabase, { kind: 'homeowner_report', ref: `email:${email_id}`, channel: 'email', email_id, problem_type: problem, payment_id,
    community_id, reason: maskAccountNumbers(`${subject ? `${subject}: ` : ''}${String(body || '').slice(0, 600)}`), reporter: { contact_id: contact_id || null, email: sender_email || null, property_id: property_id || null } });
}

module.exports = { PREFIX, KINDS, REPORT_TYPES, REPORT_RESPONSE_BUSINESS_DAYS, paymentProblemType, maskAccountNumbers, routeEmailReport, keyFor, describe, routePaymentException, payoutExceptionsFromRec, routeRecExceptions };
