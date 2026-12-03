// ============================================================================
// lib/ap/payment_controls.js  (Ed 2026-12-01, migration 622)
// ----------------------------------------------------------------------------
// Ed: "Every payment record must identify the authenticated person, AI teammate or
// automated process responsible for recording it, along with the recording
// timestamp, actual payment date, payment method, bank account and supporting
// evidence. Distinguish between authorizing a purchase, initiating a payment and
// recording a payment that has already occurred."
//
// Three activities, one AP rail (ap_engine.recordPayment -> ap_payments):
//   authorizing a purchase  the bill's approval / release (approveInvoice). Never done here.
//   'initiated'             a check run or an outgoing ACH: the bill must have been released
//                           for payment (approval on record).
//   'recorded'              a payment that already happened (card, automatic draft, paid
//                           outside the system): allowed on an unapproved bill, but it names
//                           the actor, the actual payment date (never in the future), the bank
//                           account and evidence. An unapproved bill is flagged
//                           (recorded_on_unapproved_bill) and escalated; its approval fields
//                           are never touched.
//
// Pure rules + a column probe so the code works before and after migration 622 is applied.
// ============================================================================

const ACTOR_KINDS = ['staff', 'ai_teammate', 'automation'];
const ACTIVITIES = ['initiated', 'recorded'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Registered automated processes and AI teammates that may record a payment.
const AUTOMATIONS = new Set(['check-run', 'autodraft-sweep']);
const AI_TEAMMATES = new Set(['ai-team:emma', 'ai-team:kat', 'ai-team:amanda']);

const bad = (msg, code = 'invalid_input') => Object.assign(new Error(msg), { code });

/** Today's date in Central time (the associations' business day), YYYY-MM-DD. */
function todayCentral(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(now);
}

/** PURE: a validated actor { kind, id, name, user_id } or throws payment_actor_required. */
function normalizeActor(a) {
  if (!a || typeof a !== 'object') throw bad('payment_actor_required: name the staff member, AI teammate or automated process recording the payment');
  const kind = String(a.kind || '');
  const id = String(a.id || '').trim();
  if (!ACTOR_KINDS.includes(kind) || !id) throw bad('payment_actor_required: name the staff member, AI teammate or automated process recording the payment');
  if (kind === 'staff' && !UUID.test(id)) throw bad('payment_actor_required: a staff actor is the signed-in user id');
  if (kind === 'ai_teammate' && !AI_TEAMMATES.has(id)) throw bad(`payment_actor_not_registered: ${id} is not a registered AI teammate`);
  if (kind === 'automation' && !AUTOMATIONS.has(id)) throw bad(`payment_actor_not_registered: ${id} is not a registered automated process`);
  return { kind, id, name: String(a.name || '').trim().slice(0, 200) || id, user_id: kind === 'staff' ? id : (a.user_id && UUID.test(a.user_id) ? a.user_id : null) };
}

/** PURE: the staff actor for a signed-in user from api/_require_admin.getAuthedUser, or null. */
function staffActor(u) {
  if (!u || !u.user || !u.user.id) return null;
  if (!['admin', 'staff'].includes(u.role)) return null;   // 'assistant' is the read-only tier
  return { kind: 'staff', id: u.user.id, name: u.full_name || u.email || 'staff', user_id: u.user.id };
}

/** PURE: the evidence fields named on a payment, trimmed; empty values dropped. */
function evidenceOf(e = {}) {
  const out = {};
  if (e.bank_transaction_id && UUID.test(String(e.bank_transaction_id))) out.bank_transaction_id = String(e.bank_transaction_id);
  if (e.receipt_document_id && UUID.test(String(e.receipt_document_id))) out.receipt_document_id = String(e.receipt_document_id);
  if (String(e.confirmation_ref || '').trim()) out.confirmation_ref = String(e.confirmation_ref).trim().slice(0, 200);
  if (String(e.check_number || '').trim()) out.check_number = String(e.check_number).trim().slice(0, 40);
  return out;
}
const hasEvidence = (ev) => !!(ev.bank_transaction_id || ev.receipt_document_id || ev.confirmation_ref || ev.check_number);

/**
 * PURE: was this bill authorized for payment, on its own record? approvals: its release records, i.e. ap_invoice_approvals
 * rows with action 'released_for_payment', and conversion opening AP cleared for payment (opening_ap_payment_clearances,
 * latest decision 'cleared_for_payment', given as action 'opening_ap_cleared'): a carried-over bill is released by its
 * clearance, not by the two-key approval (migration 504).
 */
const RELEASE_ACTIONS = new Set(['released_for_payment', 'opening_ap_cleared']);
function billApproved(inv, approvals = []) {
  if (!inv) return false;
  if (inv.approved_at || inv.approved_by_user_id) return true;
  return (approvals || []).some((a) => a.invoice_id === inv.id && RELEASE_ACTIONS.has(a.action));
}

/**
 * PURE: was this bill RELEASED for payment? Only a release record counts (Ed 2026-12-03: approved and released are
 * separate states): the admin's released_for_payment approval, or a conversion opening-AP clearance. approved_at alone
 * (a manager's approval, or Emma approving a bill whose automatic draft already cleared) never releases funds.
 */
function billReleased(inv, approvals = []) {
  if (!inv) return false;
  return (approvals || []).some((a) => a.invoice_id === inv.id && RELEASE_ACTIONS.has(a.action));
}

/**
 * A vendor payment hold (migration 645, ap_vendor_payment_holds): throws vendor_payment_hold while one is open for this
 * vendor in this association. Before 645 is applied (no table) it passes; the database trigger is the backstop after.
 */
async function assertNoVendorHold(supabase, { community_id, vendor_id }) {
  if (!community_id || !vendor_id) return;
  const { data, error } = await supabase.from('ap_vendor_payment_holds').select('id, reason').eq('community_id', community_id).eq('vendor_id', vendor_id).is('released_at', null).limit(1);
  if (error) { if (/ap_vendor_payment_holds|schema cache|does not exist|42P01|PGRST205/i.test(`${error.code} ${error.message}`)) return; throw error; }
  if (data && data.length) throw bad(`vendor_payment_hold: payments to this vendor in this association are on hold (${data[0].id}): ${data[0].reason}`, 'vendor_payment_hold');
}

/** The release records for these bills: released_for_payment approvals plus standing opening-AP clearances. */
async function releaseRecords(supabase, ids) {
  const out = [];
  if (!ids || !ids.length) return out;
  for (let i = 0; i < ids.length; i += 150) {
    const part = ids.slice(i, i + 150);
    const { data, error } = await supabase.from('ap_invoice_approvals').select('invoice_id, action').eq('action', 'released_for_payment').in('invoice_id', part);
    if (error) throw error;
    out.push(...(data || []));
    const { data: cl, error: cErr } = await supabase.from('opening_ap_payment_clearances').select('invoice_id, decision, created_at').in('invoice_id', part);
    if (cErr) { if (!/opening_ap_payment_clearances|PGRST205|42P01/.test(`${cErr.code} ${cErr.message}`)) throw cErr; continue; }
    const latest = new Map();
    for (const r of [...(cl || [])].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))) latest.set(r.invoice_id, r.decision);
    for (const [invoice_id, d] of latest) if (d === 'cleared_for_payment') out.push({ invoice_id, action: 'opening_ap_cleared' });
  }
  return out;
}

/**
 * PURE. Every rule a payment must meet before anything posts. Throws the first problem (code invalid_input);
 * returns { activity, actor, evidence, unapproved: [invoice ids] }.
 *   activity 'initiated' needs every bill RELEASED (a release record, not approved_at); 'recorded' needs evidence and flags unapproved bills.
 */
function checkPayment({ activity, actor, payment_date, bank_account_id, evidence = {}, invoices = [], approvals = [], today = todayCentral() }) {
  if (!ACTIVITIES.includes(activity)) throw bad('payment_activity_required: initiated (check run / outgoing ACH) or recorded (a payment that already happened)');
  const a = normalizeActor(actor);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(payment_date || ''))) throw bad('payment_date_required: the actual date the payment was made');
  if (String(payment_date) > today) throw bad(`future_payment_date: ${payment_date} is after today (${today}). A payment is recorded when it happens; a scheduled automatic draft is scheduled on the bill, not recorded.`);
  if (!bank_account_id) throw bad('bank_account_required: name the bank account the payment left (no default to Operating Cash)');
  const ev = evidenceOf(evidence);
  const unapproved = invoices.filter((i) => !billApproved(i, approvals)).map((i) => i.id);
  const unreleased = invoices.filter((i) => !billReleased(i, approvals)).map((i) => i.id);
  if (activity === 'initiated' && unreleased.length) {
    throw bad(`bill_not_released: a check or outgoing ACH is initiated only for a bill released for payment (${unreleased.length} bill(s) not released). An approval is not a release: release the bill first.`);
  }
  if (activity === 'recorded' && !hasEvidence(ev)) throw bad('payment_evidence_required: a bank line, receipt, confirmation number or check number');
  return { activity, actor: a, evidence: ev, unapproved };
}

/** The ap_payments columns 622 adds, for a checked payment. */
function controlFields(checked, { recorded_via }) {
  return {
    actor_kind: checked.actor.kind, actor_id: checked.actor.id, actor_name: checked.actor.name,
    payment_activity: checked.activity, recorded_via: recorded_via || null,
    bank_transaction_id: checked.evidence.bank_transaction_id || null,
    receipt_document_id: checked.evidence.receipt_document_id || null,
    confirmation_ref: checked.evidence.confirmation_ref || null,
    recorded_on_unapproved_bill: checked.unapproved.length > 0,
  };
}

/** A note for the payment row (always written, so the actor survives even before 622 is applied). */
function auditNote(checked) {
  const ev = checked.evidence;
  const evText = [ev.bank_transaction_id && `bank line ${ev.bank_transaction_id}`, ev.receipt_document_id && `receipt ${ev.receipt_document_id}`, ev.confirmation_ref && `confirmation ${ev.confirmation_ref}`, ev.check_number && `check ${ev.check_number}`].filter(Boolean).join(', ');
  return [`${checked.activity === 'initiated' ? 'Initiated' : 'Recorded'} by ${checked.actor.name} (${checked.actor.kind} ${checked.actor.id})`,
    evText ? `evidence: ${evText}` : null,
    checked.unapproved.length ? 'BILL NOT APPROVED when this payment was recorded: escalated for approval (not approved by this record)' : null].filter(Boolean).join('; ') + '.';
}

// ---- migration 622 probe: positive answers are kept; a negative one is re-checked after a minute
let _probe = { present: null, at: 0 };
async function controlColumnsPresent(supabase, { force = false } = {}) {
  if (!force && _probe.present === true) return true;
  if (!force && _probe.present === false && Date.now() - _probe.at < 60e3) return false;
  try {
    const { error } = await supabase.from('ap_payments').select('actor_kind').limit(1);
    _probe = { present: !error, at: Date.now() };
    if (error && !/actor_kind|column|schema cache|PGRST204|42703/i.test(`${error.code} ${error.message}`)) console.warn('[payment_controls] probe error:', error.message);
  } catch (e) { _probe = { present: false, at: Date.now() }; }
  return _probe.present;
}
function _resetProbe() { _probe = { present: null, at: 0 }; }

/**
 * Insert an ap_payments row with its control fields when 622 is applied (and without them before), retrying once
 * with the fields if the database says the migration arrived in between (a pre-622 row would be stamped
 * 'unattributed' otherwise, which we avoid). Returns { data, error } like supabase.
 */
async function insertPayment(supabase, row, checked, { recorded_via }) {
  const fields = controlFields(checked, { recorded_via });
  const present = await controlColumnsPresent(supabase);
  const tryInsert = (withFields) => supabase.from('ap_payments').insert(withFields ? { ...row, ...fields } : row).select('*').single();
  let r = await tryInsert(present);
  if (r.error && present && /actor_kind|payment_activity|recorded_via|confirmation_ref|bank_transaction_id|receipt_document_id|recorded_on_unapproved_bill|PGRST204|42703/i.test(`${r.error.code} ${r.error.message}`)) {
    _probe = { present: false, at: Date.now() };
    r = await tryInsert(false);
  }
  return r;
}

/**
 * After the posting engine wrote a payment itself (vendor credits, attached pre-engine payments), name the person
 * on it (the engine stamp 'engine:<path>' is the only replaceable actor). No-op before 622. Never throws.
 */
async function nameEngineActor(supabase, paymentId, actor) {
  try {
    if (!paymentId || !(await controlColumnsPresent(supabase))) return false;
    const a = normalizeActor(actor);
    const { error } = await supabase.from('ap_payments').update({ actor_kind: a.kind, actor_id: a.id, actor_name: a.name }).eq('id', paymentId).like('actor_id', 'engine:%');
    if (error) { console.warn('[payment_controls] naming the engine payment actor failed', { payment_id: paymentId, error: error.message }); return false; }
    return true;
  } catch (e) { console.warn('[payment_controls] naming the engine payment actor skipped', { payment_id: paymentId, error: e.message }); return false; }
}

/**
 * PURE. Close control findings for payments dated in a month (AP-06): payments with no actor, no evidence, recorded
 * before their own payment date, or on a bill that has no approval (escalation open). Report only.
 *   payments: ap_payments rows (with 622 columns when present); apps: their applications; invoices / approvals by id.
 */
function paymentFindings({ payments = [], apps = [], invoices = [], approvals = [] }) {
  const invById = new Map(invoices.map((i) => [i.id, i]));
  const appsByPay = new Map();
  for (const a of apps) { if (!appsByPay.has(a.payment_id)) appsByPay.set(a.payment_id, []); appsByPay.get(a.payment_id).push(a); }
  const live = payments.filter((p) => p.status !== 'voided');
  const day = (d) => String(d || '').slice(0, 10);
  const preControl = []; const noActor = []; const noEvidence = []; const early = []; const unapproved = [];
  for (const p of live) {
    const kind = p.actor_kind || null;
    if (kind === 'unrecorded_pre_control') preControl.push(p);
    else if (!kind || kind === 'unattributed' || String(p.actor_id || '').startsWith('engine:')) noActor.push(p);
    if (['recorded', 'unattributed'].includes(p.payment_activity) && !p.bank_transaction_id && !p.receipt_document_id && !String(p.confirmation_ref || '').trim() && !String(p.check_number || '').trim()) noEvidence.push(p);
    const recordedDay = day(p.recorded_at || p.created_at);
    if (recordedDay && day(p.payment_date) > recordedDay) early.push(p);
    if (p.payment_method !== 'vendor_credit') {
      const bills = (appsByPay.get(p.id) || []).map((a) => invById.get(a.invoice_id)).filter(Boolean);
      const open = bills.filter((b) => !billApproved(b, approvals));
      if (open.length) unapproved.push({ ...p, bills: open.map((b) => ({ id: b.id, vendor_invoice_number: b.vendor_invoice_number || null })) });
    }
  }
  return { checked: live.length, pre_control: preControl, no_actor: noActor, no_evidence: noEvidence, recorded_before_payment_date: early, unapproved_bill: unapproved };
}

module.exports = { assertNoVendorHold, billReleased, ACTOR_KINDS, ACTIVITIES, AUTOMATIONS, AI_TEAMMATES, todayCentral, normalizeActor, staffActor, evidenceOf, hasEvidence, billApproved, releaseRecords,
  checkPayment, controlFields, auditNote, controlColumnsPresent, insertPayment, nameEngineActor, paymentFindings, _resetProbe };
