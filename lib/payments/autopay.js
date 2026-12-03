// ============================================================================
// lib/payments/autopay.js — standing authorisation to pay assessments.
// ----------------------------------------------------------------------------
// Ed 2026-08-22: "go ahead and build it out for the demo, i want to show the
// bank a full working model" and "we are moving off of the platform."
//
// Vantaca Pay is not a fallback any more, so this is the system of record.
//
// THREE RULES, and each one exists because of something in Vantaca's terms that
// we are deliberately not repeating:
//
//   1. THE 10-DAY NOTICE IS OURS TO SEND, and it is part of the machinery.
//      Regulation E requires notice at least 10 days before a preauthorized
//      transfer that VARIES in amount. A charge here cannot run unless the
//      notice went, named an amount and a fee, and both still match EXACTLY.
//      No notice, no debit; a changed figure gets a new notice and a later date.
//
//   2. THE HOMEOWNER'S CAP IS A STOP, NOT A CLAMP. If the total exceeds the
//      ceiling they set, the charge does not shrink to fit and it does not
//      proceed. It stops and tells them.
//
//   3. EVERY ATTEMPT IS LOGGED, including the ones that did nothing.
//
// ED'S PAYMENT TERMS (draft 2026-12-03). Each AutoPay commitment is enforced here:
//   2.2 / Payment Consent  the homeowner chooses frequency, date and amount
//                          method, and checks a SEPARATE recurring authorization
//                          (beginEnrollment, validateSchedule)
//   2.3                    bank-account AutoPay: the ACH mandate from Stripe's
//                          setup session, bound to the association (on_behalf_of)
//   4.5 / 5.2              the fee schedule and a copy of the authorization,
//                          emailed at enrollment and shown in the portal
//                          (completeEnrollment, authorizationRecord)
//   5.3                    the 10-day advance notice gate (sendDueNotices, chargeDue)
//   4.6 / 11.1 / 11.2      terms or fee change: notice 21 days ahead, never a
//                          higher fee before acceptance, then pause until the
//                          homeowner accepts again (sweepAuthorizations, reauthGate,
//                          reauthorize)
//   5.4 / 9.1 / 9.2 / 9.3  cancellation by portal or by staff record with the
//                          received-at time, the 3-business-day rule, payments
//                          already submitted, and the confirmation email (cancel,
//                          recordStaffCancellation)
//   8.3                    a returned ACH debit links back to its enrollment and
//                          is presented again only for R01/R09, at most twice,
//                          within 180 days, same amount, each with its own 10-day
//                          notice (reconcileOutcomes)
//   9.5                    ownership change ends the authorization; the new owner
//                          is never charged (autopayQuote tenure check, migration
//                          469 trigger, sweepAuthorizations notification)
//
// ONE PAYMENT PATH (Ed 2026-11-21). Every amount, fee, gate, payments row and
// PaymentIntent comes from lib/payments/assessment_intent.js (autopayQuote /
// chargeAutopayAssessment), settled and posted ONLY by the payment webhook.
// This file never credits anything. Nothing here runs unless
// AUTOPAY_CHARGES_ENABLED=true (default OFF), or under a TEST key for a demo
// community.
// ============================================================================
const { createClient } = require('@supabase/supabase-js');
const stripeLib = require('./stripe');
const AI = require('./assessment_intent');
const FQ = require('./fee_quote');
const SCH = require('./autopay_schedule');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const defaultDeps = () => ({ supabase, stripeLib });

// Reg E minimum. The notice goes at 12 days and the debit will not run before
// day 10 has genuinely passed.
const NOTICE_DAYS_MIN = 10;
const NOTICE_DAYS_TARGET = 12;
// Terms 11.1: at least 21 days' notice of an adverse change.
const REAUTH_NOTICE_DAYS = 21;
// Card (and never-originated) failures: try again 3 days later, three strikes.
const RETRY_DAYS = 3;
const MAX_FAILURES = 3;

const iso = (d) => new Date(d).toISOString().slice(0, 10);
const addDays = (d, n) => { const x = new Date(`${iso(d)}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return iso(x); };
const daysBetween = (a, b) => Math.round((new Date(`${iso(b)}T12:00:00Z`) - new Date(`${iso(a)}T12:00:00Z`)) / 86400000);
const todayCentral = () => SCH.centralDate(new Date());

const LIVE_STATUSES = ['pending_setup', 'active', 'paused'];
const CANCEL_CHANNELS = ['portal', 'email', 'phone', 'mail', 'in_person', 'system', 'ownership_transfer'];
const STAFF_CHANNELS = ['email', 'phone', 'mail', 'in_person'];

const emailVia = (deps, args) => (deps.emails || require('./autopay_emails')).sendAutopayEmail(deps, args);

// Demo communities are never auto-noticed or auto-charged under a LIVE key.
async function scopeDemo(q, deps) {
  if (require('./stripe_mode').stripeMode(deps.key) === 'test') return q;
  const exclude = deps.excludeDemo || require('../demo/demo_guard').excludeDemo;
  return exclude(q, 'community_id');
}

// ---------------------------------------------------------------------------
// Schedule: what the homeowner may choose, from the association's own records
// ---------------------------------------------------------------------------

/**
 * The association's assessment cadence and due date, and the frequencies and
 * dates a homeowner may choose. Sources, in order (never guessed):
 *   cadence  community_billing_policies (current row) -> communities.profile
 *            assessment_frequency -> community_assessment_rate_history (annual
 *            assessments) -> none: AutoPay scheduling is unavailable.
 *   due date the lot's governing-document due date (lib/accounting/assessment_due_dates)
 *            -> the confirmed rate's effective date (annual) -> the policy's due day (monthly).
 */
async function scheduleOptions(deps, { communityId, propertyId, today = todayCentral() }) {
  const sb = deps.supabase;
  const soft = (r, what) => {
    if (r.error && !/does not exist|schema cache|PGRST20[25]/i.test(r.error.message || '')) throw new Error(`${what}: ${r.error.message}`);
    return r.error ? null : r.data;
  };
  const [pol, com, rates] = await Promise.all([
    sb.from('community_billing_policies').select('assessment_cadence, assessment_due_day_of_month, effective_start_date')
      .eq('community_id', communityId).is('effective_end_date', null).order('effective_start_date', { ascending: false }).limit(1),
    sb.from('communities').select('id, profile').eq('id', communityId).maybeSingle(),
    sb.from('community_assessment_rate_history').select('fiscal_year, effective_date, owner_class')
      .eq('community_id', communityId).eq('owner_class', 'homeowner').order('fiscal_year', { ascending: false }).limit(5),
  ]);
  const policy = (soft(pol, 'billing policy') || [])[0] || null;
  const profile = (soft(com, 'community') || {}).profile || {};
  const rateRows = soft(rates, 'assessment rates') || [];
  let cadence = null; let source = null;
  if (policy && SCH.normalizeCadence(policy.assessment_cadence)) { cadence = SCH.normalizeCadence(policy.assessment_cadence); source = 'billing_policy'; }
  else if (SCH.normalizeCadence(profile.assessment_frequency)) { cadence = SCH.normalizeCadence(profile.assessment_frequency); source = 'community_profile'; }
  else if (rateRows.length) { cadence = 'annually'; source = 'annual_assessment_rates'; }

  const earliest = addDays(today, NOTICE_DAYS_TARGET);
  let due = null;
  if (cadence === 'annually') {
    const y = Number(String(today).slice(0, 4));
    for (const fy of [y, y + 1]) {
      let d = null;
      try {
        const lot = await require('../accounting/assessment_due_dates').dueDateFor(sb, { communityId, propertyId, fiscalYear: fy });
        if (lot.configured) d = lot.due_date;
        else { const r = rateRows.find((x) => Number(x.fiscal_year) === fy); d = r && r.effective_date ? String(r.effective_date).slice(0, 10) : null; }
      } catch (e) { d = null; }
      if (d && d >= earliest && Number(d.slice(8, 10)) <= 28) { due = { month: Number(d.slice(5, 7)), day: Number(d.slice(8, 10)), next: d }; break; }
    }
  } else if (cadence === 'monthly' && policy && policy.assessment_due_day_of_month) {
    const day = Number(policy.assessment_due_day_of_month);
    due = { month: null, day, next: SCH.nextChargeDate({ frequency: 'monthly', day }, earliest) };
  }
  return {
    cadence, cadence_source: source,
    frequencies: SCH.allowedFrequencies(cadence).map((f) => ({ value: f, label: SCH.FREQUENCY_LABELS[f] })),
    due_date: due ? { available: true, month: due.month, day: due.day, next: due.next,
      label: `On the assessment due date (${due.month ? `${SCH.MONTHS[due.month - 1]} ${due.day}` : `the ${due.day} of each month`})` } : { available: false },
    anchor_month: due && due.month ? due.month : null,
    available: !!cadence,
    reason: cadence ? null : 'AutoPay scheduling is not set up for this association yet. Please use Pay now.',
  };
}

/** Validate the homeowner's choice against the options. -> { ok, schedule } | { ok:false, error, hint } */
function validateSchedule(options, { frequency, chargeDay }) {
  const bad = (error, hint) => ({ ok: false, status: 400, error, hint });
  if (!options || !options.available) return bad('autopay_schedule_unavailable', (options && options.reason) || 'AutoPay scheduling is not set up for this association yet.');
  const allowed = options.frequencies.map((f) => f.value);
  if (!allowed.includes(frequency)) return bad('frequency_not_allowed', `Choose one of: ${options.frequencies.map((f) => f.label).join(', ')}.`);
  if (chargeDay === 'due_date') {
    if (!options.due_date.available) return bad('due_date_unavailable', 'The assessment due date is not on record for this property. Choose a day of the month.');
    if (frequency !== options.cadence) return bad('due_date_needs_assessment_frequency', 'Paying on the due date follows the association\'s assessment schedule.');
    return { ok: true, schedule: { frequency, day: options.due_date.day, anchorMonth: options.due_date.month || null, dayMode: 'due_date' } };
  }
  const day = Number(chargeDay);
  if (!Number.isInteger(day) || day < 1 || day > 28) return bad('payment_day_invalid', 'Choose a payment day from 1 to 28.');
  return { ok: true, schedule: { frequency, day, anchorMonth: options.anchor_month || null, dayMode: 'day_of_month' } };
}

function scheduleOf(r) {
  if (!r || !SCH.STEP_MONTHS[r.frequency] || !r.day_of_month) return null;
  return { frequency: r.frequency, day: r.day_of_month, anchorMonth: r.anchor_month, dayMode: r.charge_day_mode };
}

/** First payment date: the first scheduled date at least NOTICE_DAYS_TARGET days away. */
function firstChargeDate(schedule, today) {
  const earliest = addDays(today, NOTICE_DAYS_TARGET);
  let s = schedule;
  if (SCH.STEP_MONTHS[s.frequency] > 1 && !s.anchorMonth) {
    // No due month on record: the cycle repeats from the first date the homeowner can be noticed for.
    const m = SCH.nextChargeDate({ frequency: 'monthly', day: s.day }, earliest);
    s = { ...s, anchorMonth: Number(m.slice(5, 7)) };
  }
  return { date: SCH.nextChargeDate(s, earliest), anchorMonth: s.anchorMonth || null };
}

// ---------------------------------------------------------------------------
// Enrollment
// ---------------------------------------------------------------------------

/**
 * Start enrolment. Returns a Stripe Checkout URL in SETUP mode; no money moves.
 *
 * Requires: the exact disclosure version the homeowner read, the SEPARATE
 * recurring authorization checkbox, and a schedule the association allows.
 */
async function beginEnrollment({ propertyId, payer, maxAmountCents = null, frequency = null, chargeDay = null,
  recurringAuthorized = false, acceptedTermsVersion = null, successUrl, cancelUrl, portalUserId = null, authorizedIp = null,
  env = process.env, today = todayCentral() }, deps = defaultDeps()) {
  const t = await AI.autopayEnrollmentTerms(deps, { propertyId });
  if (!t.ok) return t;
  if (!AI.autopayAllowedFor(t.pr.community, env)) {
    return { ok: false, status: 503, error: 'autopay_unavailable', hint: 'Automatic payments are not available for this account. Please use Pay now.' };
  }
  const { pr, terms, config } = t;
  if (!acceptedTermsVersion || acceptedTermsVersion !== terms.version) {
    return { ok: false, status: 409, error: 'terms_changed', hint: 'Please review the automatic payment terms again.', terms };
  }
  if (recurringAuthorized !== true) {
    return { ok: false, status: 400, error: 'recurring_authorization_required', hint: 'Please check the recurring payment authorization to continue.' };
  }
  const options = await scheduleOptions(deps, { communityId: pr.community.id, propertyId: pr.identity.property.id, today });
  const v = validateSchedule(options, { frequency, chargeDay });
  if (!v.ok) return v;
  if (maxAmountCents != null && !(Number.isInteger(maxAmountCents) && maxAmountCents > 0)) return { ok: false, status: 400, error: 'maximum_invalid' };
  if (!successUrl || !cancelUrl) return { ok: false, status: 400, error: 'success_url_and_cancel_url_required' };
  const { identity, community } = pr;
  const acct = community.stripe_connected_account_id;

  const { data: live, error: lErr } = await deps.supabase.from('assessment_autopay')
    .select('id, status').eq('property_id', identity.property.id).in('status', LIVE_STATUSES).limit(2);
  if (lErr) return { ok: false, status: 500, error: lErr.message };
  const existing = (live || [])[0] || null;
  if (existing && existing.status !== 'pending_setup') {
    return { ok: false, status: 409, error: 'already_enrolled', hint: 'Automatic payments are already set up for this account.' };
  }

  const cust = await deps.stripeLib.createCustomer({
    email: payer && payer.email, name: payer && payer.name,
    metadata: { community_id: community.id, property_id: identity.property.id, tenure_id: identity.tenure.id, purpose: 'assessment_autopay' },
  });
  if (!cust.ok) return { ok: false, status: cust.skipped ? 503 : 502, error: cust.error || 'customer_create_failed' };

  const session = await deps.stripeLib.createSetupSession({
    customerId: cust.id,
    onBehalfOf: acct,
    // Only the methods the association accepts (cards off unless the owner turned them on).
    paymentMethodTypes: FQ.stripePaymentMethodTypes(config),
    successUrl, cancelUrl,
    metadata: { community_id: community.id, property_id: identity.property.id, tenure_id: identity.tenure.id, purpose: 'assessment_autopay' },
  });
  if (!session.ok) return { ok: false, status: session.skipped ? 503 : 502, error: session.error || 'setup_session_failed' };

  const s = v.schedule;
  const row = {
    community_id: community.id,
    property_id: identity.property.id,
    tenure_id: identity.tenure.id,
    portal_user_id: portalUserId,
    payer_name: (payer && payer.name) || null,
    payer_email: (payer && payer.email) || null,
    stripe_customer_id: cust.id,
    stripe_payment_method_id: null,
    connected_account_id: acct,
    setup_session_id: session.id,
    method_kind: null,
    card_funding: null,
    amount_mode: 'full_balance',
    max_amount_cents: maxAmountCents,
    frequency: s.frequency,
    day_of_month: s.day,
    anchor_month: s.anchorMonth,
    charge_day_mode: s.dayMode,
    status: 'pending_setup',
    authorized_terms: terms.disclosure.join('\n'),
    authorized_terms_version: terms.version,
    recurring_authorization_text: terms.recurring_authorization,
    authorized_fee_schedule_hash: terms.fee_schedule_hash,
    authorized_fee_config: terms.fee_config,
    authorized_ip: authorizedIp,
  };
  const q = existing
    ? deps.supabase.from('assessment_autopay').update(row).eq('id', existing.id).select('id').single()
    : deps.supabase.from('assessment_autopay').insert(row).select('id').single();
  const { data: saved, error } = await q;
  if (error) return { ok: false, status: 500, error: error.message };

  return { ok: true, autopay_id: saved.id, setup_url: session.url, session_id: session.id };
}

/** Terms 5.2: the copy of the authorization, as data. */
async function authorizationRecord(deps, row, { terms = null, authorizedAt }) {
  const [c, p] = await Promise.all([
    deps.supabase.from('communities').select('name, hoa_legal_name').eq('id', row.community_id).maybeSingle(),
    deps.supabase.from('properties').select('street_address, trusted_account_number').eq('id', row.property_id).maybeSingle(),
  ]);
  if (c.error) throw new Error(`community: ${c.error.message}`);
  if (p.error) throw new Error(`property: ${p.error.message}`);
  const sched = scheduleOf(row);
  const words = sched ? SCH.describeSchedule(sched) : { frequency: 'On the assessment due date', date: 'on the assessment due date' };
  const disclosure = terms ? terms.disclosure : String(row.authorized_terms || '').split('\n').filter(Boolean);
  const feeLines = terms ? terms.fee_schedule.list : (row.authorized_fee_config ? FQ.feeScheduleLines(row.authorized_fee_config).list : []);
  const contact = AI.autopayContact();
  return {
    payer_name: row.payer_name || null,
    payer_email: row.payer_email || null,
    association: c.data ? (c.data.hoa_legal_name || c.data.name) : null,
    property_address: p.data ? p.data.street_address : null,
    account_number: p.data ? p.data.trusted_account_number : null,
    payment_method: require('./autopay_emails').methodText(row),
    frequency: words.frequency,
    payment_date: words.date,
    amount_method: 'Your full account balance on each payment date, plus the payment service fee for your payment method',
    maximum_cents: row.max_amount_cents || null,
    fee_schedule: feeLines,
    disclosure,
    recurring_authorization: row.recurring_authorization_text || AI.RECURRING_AUTHORIZATION_TEXT,
    terms_version: row.authorized_terms_version,
    fee_schedule_hash: row.authorized_fee_schedule_hash,
    how_to_cancel: `Turn off AutoPay in the portal (${contact.portal}), email ${contact.email} or call ${contact.phone}, at least 3 business days before a scheduled payment.`,
    authorized_at: authorizedAt,
    authorized_ip: row.authorized_ip || null,
    first_payment_date: row.next_charge_at || null,
  };
}

/** Finish enrolment once the homeowner completes the setup session. */
async function completeEnrollment({ autopayId, sessionId, today = todayCentral() }, deps = defaultDeps()) {
  const { data: row, error } = await deps.supabase.from('assessment_autopay')
    .select('*').eq('id', autopayId).maybeSingle();
  if (error || !row) return { ok: false, error: 'not_found' };
  if (row.status !== 'pending_setup') return { ok: false, error: 'not_pending' };
  if (row.setup_session_id && row.setup_session_id !== sessionId) return { ok: false, error: 'session_mismatch' };

  const s = await deps.stripeLib.retrieveSetupSession(sessionId);
  if (!s.ok) return { ok: false, error: s.error || 'setup_not_complete' };
  const si = s.setup_intent;
  if (!si || si.status !== 'succeeded' || !s.payment_method) return { ok: false, error: 'setup_not_complete' };
  if ((s.session.customer || si.customer) !== row.stripe_customer_id) return { ok: false, error: 'session_mismatch' };
  if (si.on_behalf_of !== row.connected_account_id) return { ok: false, error: 'setup_not_on_behalf_of_association' };
  const cls = FQ.classifyPaymentMethod(s.payment_method);
  if (!cls.ok) return { ok: false, error: cls.error };
  // The saved method must be one the association accepts (e.g. a credit card
  // when only debit cards are on, or a method turned off since enrollment began).
  const { data: comm, error: cErr } = await deps.supabase.from('communities').select('id, portal_module_config').eq('id', row.community_id).maybeSingle();
  if (cErr) return { ok: false, error: cErr.message };
  const fc = FQ.feeConfigFromCommunity(comm);
  if (!fc.ok) return { ok: false, error: 'payment_fees_not_configured', hint: FQ.NOT_CONFIGURED_HINT };
  const off = FQ.methodRefusal(fc.config, cls.method_kind, cls.method_kind === 'card' ? cls.funding : null);
  if (off) return { ok: false, error: off.error, hint: off.hint };
  const pm = s.payment_method;

  const authorizedAt = new Date().toISOString();
  const patch = {
    stripe_payment_method_id: pm.id,
    mandate_reference: si.mandate || null,
    method_kind: cls.method_kind,
    card_funding: cls.method_kind === 'card' ? cls.funding : null,
    method_last4: (pm.card && pm.card.last4) || (pm.us_bank_account && pm.us_bank_account.last4) || null,
    method_label: (pm.card && (pm.card.display_brand || pm.card.brand)) || (pm.us_bank_account && pm.us_bank_account.bank_name) || null,
    status: 'active',
    authorized_at: authorizedAt,
  };
  // First cycle: the chosen schedule, at least 12 days out, notice before charge.
  const sched = scheduleOf(row);
  if (sched) {
    const f = firstChargeDate(sched, today);
    patch.next_charge_at = f.date;
    if (f.anchorMonth && !row.anchor_month) patch.anchor_month = f.anchorMonth;
  } else {
    patch.next_charge_at = row.next_charge_at || addDays(today, 30);   // legacy enrollment without a chosen schedule
  }
  patch.next_notice_at = addDays(patch.next_charge_at, -NOTICE_DAYS_TARGET);
  const merged = { ...row, ...patch };
  try { patch.authorization_record = await authorizationRecord(deps, merged, { authorizedAt }); }
  catch (e) { console.warn('[autopay] authorization record not built:', e.message); }

  const { error: uErr } = await deps.supabase.from('assessment_autopay').update(patch).eq('id', autopayId);
  if (uErr) return { ok: false, error: uErr.message };
  const saved = { ...row, ...patch };
  await recordRun(deps, autopayId, { amount_cents: null, outcome: 'authorized', detail: `authorized ${saved.frequency}, first payment ${saved.next_charge_at}, terms ${saved.authorized_terms_version}` });
  const mail = await emailVia(deps, { autopay: saved, kind: 'authorization_copy', dedupeKey: `authorization:${authorizedAt}` });
  return { ok: true, autopay: saved, authorization_email: mail.action };
}

/**
 * Renewed authorization, or a change of schedule / maximum (terms 11.2). The
 * homeowner accepts the CURRENT terms and the recurring authorization again;
 * the saved payment method stays. Resumes a paused enrollment.
 */
async function reauthorize({ propertyId, acceptedTermsVersion, recurringAuthorized = false, frequency, chargeDay, maxAmountCents = null,
  authorizedIp = null, env = process.env, today = todayCentral() }, deps = defaultDeps()) {
  const { data: row, error } = await deps.supabase.from('assessment_autopay').select('*')
    .eq('property_id', propertyId).in('status', ['active', 'paused']).limit(1).maybeSingle();
  if (error) return { ok: false, status: 500, error: error.message };
  if (!row) return { ok: false, status: 404, error: 'no_enrollment', hint: 'There is no AutoPay to update. Set up AutoPay instead.' };
  const t = await AI.autopayEnrollmentTerms(deps, { propertyId });
  if (!t.ok) return t;
  if (!AI.autopayAllowedFor(t.pr.community, env)) return { ok: false, status: 503, error: 'autopay_unavailable' };
  if (row.tenure_id && t.pr.identity.tenure.id !== row.tenure_id) return { ok: false, status: 409, error: 'owner_changed', hint: 'This AutoPay belonged to the previous owner.' };
  if (!acceptedTermsVersion || acceptedTermsVersion !== t.terms.version) return { ok: false, status: 409, error: 'terms_changed', terms: t.terms };
  if (recurringAuthorized !== true) return { ok: false, status: 400, error: 'recurring_authorization_required', hint: 'Please check the recurring payment authorization to continue.' };
  if (maxAmountCents != null && !(Number.isInteger(maxAmountCents) && maxAmountCents > 0)) return { ok: false, status: 400, error: 'maximum_invalid' };
  const options = await scheduleOptions(deps, { communityId: row.community_id, propertyId, today });
  const v = validateSchedule(options, { frequency, chargeDay });
  if (!v.ok) return v;
  const s = v.schedule;
  const authorizedAt = new Date().toISOString();
  const base = { ...row, frequency: s.frequency, day_of_month: s.day, anchor_month: s.anchorMonth, charge_day_mode: s.dayMode };
  const f = firstChargeDate(scheduleOf(base), today);
  const patch = {
    frequency: s.frequency, day_of_month: s.day, anchor_month: f.anchorMonth || s.anchorMonth, charge_day_mode: s.dayMode,
    max_amount_cents: maxAmountCents,
    authorized_terms: t.terms.disclosure.join('\n'), authorized_terms_version: t.terms.version,
    recurring_authorization_text: t.terms.recurring_authorization,
    authorized_fee_schedule_hash: t.terms.fee_schedule_hash, authorized_fee_config: t.terms.fee_config,
    authorized_at: authorizedAt, authorized_ip: authorizedIp,
    reauth_required_at: null, reauth_deadline: null, reauth_reason: null,
    status: 'active', status_reason: null,
    next_charge_at: f.date, next_notice_at: addDays(f.date, -NOTICE_DAYS_TARGET),
    notice_sent_at: null, noticed_amount_cents: null, noticed_fee_cents: null, noticed_total_cents: null,
  };
  patch.authorization_record = await authorizationRecord(deps, { ...row, ...patch }, { terms: t.terms, authorizedAt });
  const { error: uErr } = await deps.supabase.from('assessment_autopay').update(patch).eq('id', row.id);
  if (uErr) return { ok: false, status: 500, error: uErr.message };
  const saved = { ...row, ...patch };
  await recordRun(deps, row.id, { amount_cents: null, outcome: 'authorized', detail: `authorized again (terms ${t.terms.version}); next payment ${saved.next_charge_at}` });
  const mail = await emailVia(deps, { autopay: saved, kind: 'authorization_copy', dedupeKey: `authorization:${authorizedAt}` });
  return { ok: true, autopay: saved, authorization_email: mail.action };
}

// Jobs run when the global switch is on, or under a TEST key (then only demo
// communities' rows are acted on, per AI.autopayAllowedFor).
function jobsMayRun(env) {
  return AI.autopayChargesEnabled(env) || /^sk_test_/.test(String((env && env.STRIPE_SECRET_KEY) || ''));
}

// ---------------------------------------------------------------------------
// Renewed authorization (terms 4.6, 11.1, 11.2)
// ---------------------------------------------------------------------------
const authorizationCurrent = (r, terms) => !!(terms && r.authorized_terms_version === terms.version
  && r.authorized_fee_schedule_hash && r.authorized_fee_schedule_hash === terms.fee_schedule_hash);

async function markReauthorization(deps, r, terms, today) {
  const deadline = r.reauth_deadline || addDays(today, REAUTH_NOTICE_DAYS);
  const reason = r.authorized_fee_schedule_hash !== terms.fee_schedule_hash ? 'the payment service fee schedule changed' : 'the AutoPay terms changed';
  if (!r.reauth_required_at) {
    const { error } = await deps.supabase.from('assessment_autopay').update({
      reauth_required_at: new Date().toISOString(), reauth_deadline: deadline, reauth_reason: reason,
    }).eq('id', r.id);
    if (error) { console.warn('[autopay] reauthorization mark failed:', error.message); return null; }
  }
  await emailVia(deps, { autopay: r, kind: 'reauthorization_required', dedupeKey: `reauth:${terms.version}:${terms.fee_schedule_hash}`,
    data: { deadline, feeSchedule: terms.fee_schedule.list } });
  return deadline;
}

/**
 * The gate before a notice or a charge.
 *  -> 'current'  authorized terms are today's terms
 *  -> 'window'   changed, notice given, before the 21-day deadline: proceed on
 *                the authorized terms (the quote never charges a higher fee)
 *  -> 'paused'   deadline reached: paused until the homeowner accepts again
 */
async function reauthGate(deps, r, terms, today) {
  if (authorizationCurrent(r, terms)) return 'current';
  const deadline = r.reauth_deadline || await markReauthorization(deps, r, terms, today);
  if (deadline && today < deadline) return 'window';
  await deps.supabase.from('assessment_autopay').update({
    status: 'paused',
    status_reason: 'The AutoPay terms or payment service fees changed. Please review and accept the updated terms in the portal to resume automatic payments.',
  }).eq('id', r.id);
  await recordRun(deps, r.id, { amount_cents: null, outcome: 'skipped_reauthorization', detail: `paused: ${r.reauth_reason || 'terms changed'}; the homeowner has not accepted the updated terms (deadline ${deadline || today})` });
  return 'paused';
}

// ---------------------------------------------------------------------------
// The 10-day advance notice (terms 5.3)
// ---------------------------------------------------------------------------
async function sendDueNotices({ today = todayCentral(), sendEmail, log = console, env = process.env } = {}, deps = defaultDeps()) {
  if (!jobsMayRun(env)) return { sent: 0, disabled: true };
  let _nq = deps.supabase.from('assessment_autopay')
    .select('*, community:community_id(name, hoa_legal_name, is_demo), property:property_id(street_address)')
    .eq('status', 'active').lte('next_notice_at', today)
    .order('next_notice_at').limit(500);
  _nq = await scopeDemo(_nq, deps);
  const { data: rows, error } = await _nq;
  if (error) { log.warn('[autopay] notice lookup failed:', error.message); return { sent: 0, errors: 1 }; }

  let sent = 0;
  for (const r of (rows || [])) {
    try {
      if (!AI.autopayAllowedFor(r.community, env)) continue;
      const q = await AI.autopayQuote(deps, r);
      if (!q.ok && q.outcome === 'skipped_zero_balance') {
        // Nothing owed yet. Look again tomorrow while a 10-day notice is still
        // possible for this payment date; after that, this cycle is skipped.
        if (r.next_charge_at && addDays(today, 1) <= addDays(r.next_charge_at, -NOTICE_DAYS_MIN)) {
          await deps.supabase.from('assessment_autopay').update({ next_notice_at: addDays(today, 1) }).eq('id', r.id);
        } else {
          await recordRun(deps, r.id, { amount_cents: 0, outcome: 'skipped_zero_balance', detail: 'nothing owed in time for a 10-day notice; this payment date is skipped' });
          await advance(r, deps);
        }
        continue;
      }
      if (!q.ok) {
        if (q.retry_obsolete) { await endRetry(deps, r, q.detail); continue; }
        await recordRun(deps, r.id, { amount_cents: null, outcome: 'skipped_not_payable', detail: `no notice sent: ${q.detail}` });
        if (q.cancel) await cancel({ autopayId: r.id, by: 'system', channel: q.ownership ? 'ownership_transfer' : 'system', reason: q.detail }, deps);
        continue;
      }
      if (await reauthGate(deps, r, q.terms, today) === 'paused') continue;
      const { quote } = q;
      const who = quote.association_name || r.community?.hoa_legal_name || r.community?.name || 'your association';
      await sendEmail({
        to: r.payer_email,
        subject: `Scheduled payment of ${usd(quote.total_cents)} to ${who} on ${pretty(r.next_charge_at)}`,
        autopay: r, amountCents: quote.assessment_cents, feeCents: quote.fee_cents, totalCents: quote.total_cents,
        feeLabel: quote.fee_label, associationName: who, retry: !!r.ach_retry_amount_cents,
      });
      await deps.supabase.from('assessment_autopay').update({
        notice_sent_at: new Date().toISOString(),
        noticed_amount_cents: quote.assessment_cents,
        noticed_fee_cents: quote.fee_cents,
        noticed_total_cents: quote.total_cents,
      }).eq('id', r.id);
      await recordRun(deps, r.id, { amount_cents: quote.total_cents, outcome: 'noticed',
        detail: `10-day notice sent to ${r.payer_email}${r.ach_retry_amount_cents ? ' (presenting a returned payment again)' : ''}: assessment ${usd(quote.assessment_cents)} + fee ${usd(quote.fee_cents)} = ${usd(quote.total_cents)} on ${r.next_charge_at}` });
      sent++;
    } catch (e) {
      // The notice was not sent (or not recorded): no notice_sent_at, so the
      // charge gate refuses and re-notices. Never a silent debit.
      log.warn('[autopay] notice failed for', r.id, e.message);
    }
  }
  return { sent };
}

// ---------------------------------------------------------------------------
// The charge
// ---------------------------------------------------------------------------
async function chargeDue({ today = todayCentral(), log = console, env = process.env } = {}, deps = defaultDeps()) {
  if (!jobsMayRun(env)) {
    log.warn('[autopay] AUTOPAY_CHARGES_ENABLED is not true; nothing charged');
    return { charged: 0, disabled: true };
  }
  let _cq = deps.supabase.from('assessment_autopay')
    .select('*, community:community_id(id, name, hoa_legal_name, stripe_connected_account_id, is_demo)')
    .eq('status', 'active').lte('next_charge_at', today)
    .order('next_charge_at').limit(500);
  _cq = await scopeDemo(_cq, deps);
  const { data: rows, error } = await _cq;
  if (error) { log.warn('[autopay] charge lookup failed:', error.message); return { charged: 0 }; }

  let charged = 0;
  for (const r of (rows || [])) {
    try {
      if (!AI.autopayAllowedFor(r.community, env)) continue;
      const q = await AI.autopayQuote(deps, r);

      if (!q.ok && q.outcome === 'skipped_zero_balance') {
        await recordRun(deps, r.id, { amount_cents: 0, outcome: 'skipped_zero_balance', detail: 'balance was zero on the payment date' });
        if (r.ach_retry_amount_cents) await endRetry(deps, r, 'nothing owed any more');
        else await advance(r, deps);
        continue;
      }
      if (!q.ok) {
        if (q.retry_obsolete) { await endRetry(deps, r, q.detail); continue; }
        await recordRun(deps, r.id, { amount_cents: null, outcome: 'skipped_not_payable', detail: q.detail });
        if (q.cancel) { await cancel({ autopayId: r.id, by: 'system', channel: q.ownership ? 'ownership_transfer' : 'system', reason: q.detail }, deps); continue; }
        // Owed but not taken: tell the homeowner once per payment date (never
        // for an account with counsel; staff handle those).
        if (!q.legal) await emailVia(deps, { autopay: r, kind: 'skipped', dedupeKey: `skip:${r.next_charge_at}`, data: { chargeDate: r.next_charge_at, reason: 'Online payments are not available for this account right now.' } });
        continue;
      }
      if (await reauthGate(deps, r, q.terms, today) === 'paused') continue;
      const amount = q.quote.assessment_cents;
      const total = q.quote.total_cents;

      // Reg E gate, exact: the notice named this assessment amount, at least
      // 10 days ago. Any difference means this debit was never disclosed.
      const noticed = r.noticed_amount_cents;
      const noticeAgeOk = !!(r.notice_sent_at && daysBetween(r.notice_sent_at, today) >= NOTICE_DAYS_MIN);
      const amountMatches = noticed != null && amount === noticed;
      if (!noticeAgeOk || !amountMatches) {
        await recordRun(deps, r.id, {
          amount_cents: amount, outcome: 'skipped_no_notice',
          detail: !r.notice_sent_at ? 'no advance notice on record'
            : !noticeAgeOk ? `notice sent ${daysBetween(r.notice_sent_at, today)} days ago, needs ${NOTICE_DAYS_MIN}`
              : `balance ${usd(amount)} differs from the ${usd(noticed)} the notice named`,
        });
        await renotice(r, today, deps);
        continue;
      }

      // The fee the notice named must still be the fee for that amount.
      if (r.noticed_fee_cents == null || q.feeFor(noticed) !== r.noticed_fee_cents || total !== r.noticed_total_cents) {
        await recordRun(deps, r.id, {
          amount_cents: total, outcome: 'skipped_fee_changed',
          detail: r.noticed_fee_cents == null ? 'the notice did not name a payment service fee'
            : `the payment service fee changed since the notice (${usd(r.noticed_fee_cents)} noticed, ${usd(q.feeFor(noticed))} now)`,
        });
        await renotice(r, today, deps);
        continue;
      }

      // The homeowner's ceiling, on the total debited. Stop, do not clamp.
      if (r.max_amount_cents != null && total > r.max_amount_cents) {
        await recordRun(deps, r.id, {
          amount_cents: total, outcome: 'skipped_over_cap',
          detail: `${usd(total)} is above the ${usd(r.max_amount_cents)} limit you set`,
        });
        await deps.supabase.from('assessment_autopay').update({
          status: 'paused',
          status_reason: `The payment of ${usd(total)} (including the payment service fee) is above the ${usd(r.max_amount_cents)} limit you set, so we did not take the payment.`,
        }).eq('id', r.id);
        await emailVia(deps, { autopay: r, kind: 'paused_over_cap', dedupeKey: `cap:${r.next_charge_at}`, data: { totalCents: total } });
        continue;
      }

      const res = await AI.chargeAutopayAssessment(deps, { autopay: r, pr: q.pr, quote: q.quote, env });

      if (!res.ok && res.outcome === 'skipped_in_flight') {
        await recordRun(deps, r.id, { amount_cents: total, outcome: 'skipped_in_flight', detail: res.reason });
        continue;
      }
      if (!res.ok && res.outcome === 'disabled') { log.warn('[autopay] charges disabled; nothing charged'); continue; }

      if (!res.ok) {
        // Declined card, or a bank debit that could not be started (nothing was
        // sent to the bank, so this is not a Nacha return). Three strikes.
        const fails = (r.consecutive_failures || 0) + 1;
        const stop = fails >= MAX_FAILURES;
        const retryOn = stop ? null : addDays(today, RETRY_DAYS);
        await recordRun(deps, r.id, { amount_cents: total, outcome: 'failed', detail: res.reason || 'charge failed',
          payment_group_id: res.group_id || null, processor_payment_id: res.payment_intent_id || null });
        await deps.supabase.from('assessment_autopay').update({
          consecutive_failures: fails,
          last_charge_status: 'failed',
          ...(stop ? { status: 'failed', status_reason: `The last ${MAX_FAILURES} automatic payments did not go through. Please pay in the portal or set up AutoPay again.` } : {}),
          next_charge_at: retryOn,
          ...(stop ? { next_notice_at: null } : {}),
        }).eq('id', r.id);
        await emailVia(deps, { autopay: r, kind: 'payment_failed', dedupeKey: `failed:${res.group_id || r.next_charge_at}`,
          data: { totalCents: total, attemptedOn: today, reason: res.reason, retryOn } });
        if (stop) await emailVia(deps, { autopay: r, kind: 'suspended', dedupeKey: `suspended:${today}`,
          data: { reason: `The last ${MAX_FAILURES} automatic payments did not go through.` } });
        continue;
      }

      await recordRun(deps, r.id, {
        amount_cents: total, outcome: 'charged',
        processor_payment_id: res.payment_intent_id, payment_group_id: res.group_id,
        detail: `${res.status}${res.replayed ? ' (already charged this cycle)' : ''}${r.ach_retry_amount_cents ? ' (returned payment presented again)' : ''}: assessment ${usd(amount)} + fee ${usd(q.quote.fee_cents)}`,
      });
      await deps.supabase.from('assessment_autopay').update({
        last_charge_at: new Date().toISOString(),
        last_charge_amount_cents: total,
        last_charge_status: res.status,
        last_charge_group_id: res.group_id || null,
        consecutive_failures: 0,
        // A presented retry is spent; its count and original date stay until it settles.
        ach_retry_amount_cents: null,
      }).eq('id', r.id);
      await advance(r, deps);
      charged++;
    } catch (e) {
      log.warn('[autopay] charge failed for', r.id, e.message);
    }
  }
  return { charged };
}

// A changed figure gets a fresh notice and a later charge date.
async function renotice(r, today, deps) {
  await deps.supabase.from('assessment_autopay').update({
    next_notice_at: today, notice_sent_at: null, noticed_amount_cents: null, noticed_fee_cents: null, noticed_total_cents: null,
    next_charge_at: addDays(today, NOTICE_DAYS_TARGET),
  }).eq('id', r.id);
}

// Next cycle, on the homeowner's schedule, with the notice ahead of the charge.
async function advance(r, deps = defaultDeps()) {
  const sched = scheduleOf(r);
  const from = r.next_charge_at || todayCentral();
  const next = sched ? SCH.nextChargeDate(sched, addDays(from, 1))
    : addDays(from, { monthly: 30, quarterly: 91, semi_annual: 182, annually: 365, on_due_date: 365 }[r.frequency] || 30);
  await deps.supabase.from('assessment_autopay').update({
    next_charge_at: next,
    next_notice_at: addDays(next, -NOTICE_DAYS_TARGET),
    notice_sent_at: null,
    noticed_amount_cents: null,
    noticed_fee_cents: null,
    noticed_total_cents: null,
  }).eq('id', r.id);
}

// A pending reinitiation is no longer needed (balance paid another way).
async function endRetry(deps, r, why) {
  await recordRun(deps, r.id, { amount_cents: r.ach_retry_amount_cents || null, outcome: 'skipped_not_payable', detail: `returned payment not presented again: ${why}` });
  await deps.supabase.from('assessment_autopay').update({ ach_retry_amount_cents: null, ach_retry_fee_cents: null, ach_retry_of_date: null, ach_reinitiations: 0 }).eq('id', r.id);
  await advance(r, deps);
}

async function recordRun(deps, autopayId, row) {
  const { error } = await deps.supabase.from('assessment_autopay_runs').insert({ autopay_id: autopayId, ...row });
  if (error) console.warn('[autopay] run log failed:', error.message);
}

// ---------------------------------------------------------------------------
// After the charge: returns, settlement, refunds, chargebacks (terms 8.1-8.4)
// ---------------------------------------------------------------------------

/**
 * Reads the AutoPay payments that CHANGED since `since` (bounded by activity:
 * only rows the webhook or a refund touched), and links each back to its
 * enrollment through processor_metadata.autopay_id:
 *   settled           last_charge_status settled; a reinitiation sequence ends
 *   failed (bank)     a RETURN. R01/R09 within the Nacha limits: presented
 *                     again for the same amount after a new 10-day notice.
 *                     Anything else: AutoPay stops until authorized again.
 *   refunded          refund email
 *   reversed          chargeback / unauthorized return: AutoPay stops
 * Idempotent: each outcome is recorded once (runs by payment_group_id, emails
 * by dedupe key).
 */
async function reconcileOutcomes({ today = todayCentral(), since = null, log = console, env = process.env } = {}, deps = defaultDeps()) {
  if (!jobsMayRun(env)) return { disabled: true };
  const from = since || new Date(Date.now() - 26 * 3600 * 1000).toISOString();
  const { data: pays, error } = await deps.supabase.from('payments')
    .select('id, payment_group_id, property_id, amount_cents, settlement_state, posting_state, status, refunded_amount_cents, failure_reason, processor_payment_id, processor_metadata, payment_method_type, confirmation_number, created_at, updated_at')
    .eq('initiated_by', 'autopay').eq('fee_type', 'assessment').gte('updated_at', from).order('updated_at').limit(500);
  if (error) { log.warn('[autopay] reconcile lookup failed:', error.message); return { errors: 1 }; }
  const list = (pays || []).filter((p) => p.processor_metadata && p.processor_metadata.autopay_id && p.payment_group_id);
  if (!list.length) return { checked: 0 };
  const groups = [...new Set(list.map((p) => p.payment_group_id))];
  const ids = [...new Set(list.map((p) => p.processor_metadata.autopay_id))];
  const [en, fees, runs] = await Promise.all([
    deps.supabase.from('assessment_autopay').select('*').in('id', ids).limit(500),
    deps.supabase.from('payments').select('payment_group_id, fee_type, amount_cents').in('payment_group_id', groups).neq('fee_type', 'assessment').limit(1000),
    deps.supabase.from('assessment_autopay_runs').select('autopay_id, outcome, payment_group_id').in('payment_group_id', groups).limit(2000),
  ]);
  for (const r of [en, fees, runs]) if (r.error) { log.warn('[autopay] reconcile detail lookup failed:', r.error.message); return { errors: 1 }; }
  const byId = new Map((en.data || []).map((a) => [a.id, a]));
  const feeOf = (g) => (fees.data || []).filter((f) => f.payment_group_id === g).reduce((s, f) => s + Math.abs(Number(f.amount_cents) || 0), 0);
  const ran = (g, outcome) => (runs.data || []).some((x) => x.payment_group_id === g && x.outcome === outcome);
  const out = { checked: list.length, settled: 0, returned: 0, retries: 0, refunds: 0, chargebacks: 0 };

  for (const p of list) {
    const a = byId.get(p.processor_metadata.autopay_id);
    if (!a) continue;
    const g = p.payment_group_id;
    const fee = feeOf(g);
    const total = Math.abs(Number(p.amount_cents) || 0) + fee;
    const chargeDate = String(p.processor_metadata.cycle || '').slice(-10) || String(p.created_at).slice(0, 10);
    try {
      if (['refunded', 'partially_refunded'].includes(p.status) && Number(p.refunded_amount_cents) > 0) {
        const m = await emailVia(deps, { autopay: a, kind: 'refund', dedupeKey: `refund:${p.id}:${p.refunded_amount_cents}`,
          data: { refundCents: Number(p.refunded_amount_cents), chargeDate, confirmationNumber: p.confirmation_number } });
        if (m.action !== 'already_sent') { await recordRun(deps, a.id, { amount_cents: Number(p.refunded_amount_cents), outcome: 'refunded', payment_group_id: g, detail: `refund of ${usd(p.refunded_amount_cents)} on the ${chargeDate} payment` }); out.refunds++; }
        continue;
      }
      if (p.posting_state === 'reversed' && !ran(g, 'charged_back')) {
        // Not a refund: a chargeback, or a bank debit returned as unauthorized after it settled.
        await recordRun(deps, a.id, { amount_cents: total, outcome: 'charged_back', payment_group_id: g, detail: 'the payment was reversed by the homeowner\'s bank or card issuer' });
        if (LIVE_STATUSES.includes(a.status)) {
          await deps.supabase.from('assessment_autopay').update({ status: 'failed', status_reason: 'Your bank or card issuer reversed an automatic payment, so AutoPay has stopped. Please contact us or set up AutoPay again.', next_charge_at: null, next_notice_at: null }).eq('id', a.id);
          await emailVia(deps, { autopay: a, kind: 'suspended', dedupeKey: `chargeback:${p.id}`, data: { reason: 'Your bank or card issuer reversed an automatic payment.' } });
        }
        out.chargebacks++;
        continue;
      }
      if (p.settlement_state === 'failed' && p.payment_method_type === 'us_bank_account' && !ran(g, 'failed') && !ran(g, 'returned')) {
        await handleReturn(deps, { a, p, total, fee, chargeDate, today });
        out.returned++;
        continue;
      }
      if (p.settlement_state === 'settled' && a.last_charge_group_id === g && a.last_charge_status !== 'settled' && !ran(g, 'settled')) {
        await deps.supabase.from('assessment_autopay').update({ last_charge_status: 'settled', ach_retry_of_date: null, ach_retry_amount_cents: null, ach_retry_fee_cents: null, ach_reinitiations: 0 }).eq('id', a.id);
        await recordRun(deps, a.id, { amount_cents: total, outcome: 'settled', payment_group_id: g, detail: `settled: ${usd(total)}` });
        out.settled++;
      }
    } catch (e) { log.warn(`[autopay] reconcile ${a.id} / ${g} failed: ${e.message}`); }
  }
  return out;
}

async function handleReturn(deps, { a, p, total, fee, chargeDate, today }) {
  let code = null; let message = p.failure_reason || '';
  if (p.processor_payment_id && deps.stripeLib && deps.stripeLib.retrievePaymentIntent) {
    const pi = await deps.stripeLib.retrievePaymentIntent(p.processor_payment_id);
    const err = pi.ok && pi.payment_intent && pi.payment_intent.last_payment_error;
    if (err) { code = err.code || err.decline_code || null; message = err.message || message; }
  }
  const cls = SCH.classifyAchReturn({ code, message });
  const reinitOf = p.processor_metadata.reinitiation_of || null;
  const originalDate = reinitOf || chargeDate;
  const soFar = reinitOf ? (a.ach_reinitiations || 0) : 0;
  const may = a.status === 'active' || a.status === 'paused'
    ? SCH.reinitiationAllowed({ retryable: cls.retryable, originalDate, reinitiationsSoFar: soFar, today })
    : { ok: false, reason: 'AutoPay is no longer active' };
  await recordRun(deps, a.id, { amount_cents: total, outcome: 'returned', payment_group_id: p.payment_group_id, processor_payment_id: p.processor_payment_id,
    detail: `bank returned the ${chargeDate} debit (${cls.code}${message ? `: ${message}` : ''})` });
  if (may.ok && a.status === 'active') {
    const retryOn = addDays(today, NOTICE_DAYS_TARGET);
    await deps.supabase.from('assessment_autopay').update({
      ach_retry_of_date: originalDate, ach_retry_amount_cents: Math.abs(Number(p.amount_cents)), ach_retry_fee_cents: fee,
      ach_reinitiations: soFar + 1, last_return_code: cls.code, last_charge_status: 'returned',
      next_charge_at: retryOn, next_notice_at: today,
      notice_sent_at: null, noticed_amount_cents: null, noticed_fee_cents: null, noticed_total_cents: null,
    }).eq('id', a.id);
    await recordRun(deps, a.id, { amount_cents: total, outcome: 'retry_scheduled', payment_group_id: p.payment_group_id,
      detail: `Nacha reinitiation ${soFar + 1} of 2 for the ${originalDate} entry: same amount on ${retryOn}, after a new 10-day notice` });
    await emailVia(deps, { autopay: a, kind: 'payment_returned', dedupeKey: `returned:${p.id}`, data: { totalCents: total, chargeDate, code: cls.code, reason: message, retryOn } });
    return;
  }
  const live = LIVE_STATUSES.includes(a.status);
  if (live) {
    await deps.supabase.from('assessment_autopay').update({
      status: 'failed', last_return_code: cls.code, last_charge_status: 'returned',
      status_reason: `Your bank returned an automatic payment (${may.reason || cls.code}). AutoPay has stopped; please pay in the portal or set up AutoPay again.`,
      next_charge_at: null, next_notice_at: null, ach_retry_amount_cents: null,
    }).eq('id', a.id);
  }
  await emailVia(deps, { autopay: a, kind: 'payment_returned', dedupeKey: `returned:${p.id}`, data: { totalCents: total, chargeDate, code: cls.code, reason: message, retryOn: null } });
}

/**
 * Daily, before notices:
 *   1. renewed authorization: every active enrollment whose authorized terms or
 *      fee schedule differ from its association's current ones is notified
 *      (21 days ahead) once per change;
 *   2. cancellations made by the database (migration 469: a recorded sale ends
 *      the seller's tenure) or the system get their confirmation email.
 */
async function sweepAuthorizations({ today = todayCentral(), log = console, env = process.env } = {}, deps = defaultDeps()) {
  if (!jobsMayRun(env)) return { disabled: true };
  const out = { reauth_notified: 0, confirmations: 0 };
  let q = deps.supabase.from('assessment_autopay')
    .select('id, community_id, property_id, payer_email, payer_name, status, method_kind, method_label, method_last4, authorized_terms_version, authorized_fee_schedule_hash, reauth_required_at, reauth_deadline, reauth_reason')
    .eq('status', 'active').order('id').limit(2000);
  q = await scopeDemo(q, deps);
  const { data: rows, error } = await q;
  if (error) { log.warn('[autopay] authorization sweep failed:', error.message); return { errors: 1 }; }
  const cids = [...new Set((rows || []).map((r) => r.community_id))];
  if (cids.length) {
    const { data: comms, error: cErr } = await deps.supabase.from('communities').select('id, name, hoa_legal_name, is_demo').in('id', cids);
    if (cErr) { log.warn('[autopay] sweep communities failed:', cErr.message); return { errors: 1 }; }
    for (const c of comms || []) {
      if (!AI.autopayAllowedFor(c, env)) continue;
      const t = await AI.autopayTermsForCommunity(deps, c);
      if (!t.ok) continue;
      for (const r of (rows || []).filter((x) => x.community_id === c.id)) {
        if (authorizationCurrent(r, t.terms) || r.reauth_required_at) continue;
        try { await markReauthorization(deps, r, t.terms, today); out.reauth_notified++; }
        catch (e) { log.warn('[autopay] reauthorization notice failed for', r.id, e.message); }
      }
    }
  }
  // Cancellations that nobody has confirmed yet (trigger or system), last 30 days.
  let cq = deps.supabase.from('assessment_autopay').select('*').eq('status', 'cancelled').is('cancellation_confirmed_at', null)
    .gte('cancelled_at', `${addDays(today, -30)}T00:00:00Z`).limit(200);
  cq = await scopeDemo(cq, deps);
  const { data: cancelled, error: xErr } = await cq;
  if (xErr) { log.warn('[autopay] cancellation sweep failed:', xErr.message); return { ...out, errors: 1 }; }
  for (const r of cancelled || []) {
    const ownership = r.cancelled_by === 'ownership_transfer' || r.cancel_channel === 'ownership_transfer';
    const m = await emailVia(deps, { autopay: r, kind: ownership ? 'ownership_terminated' : 'cancellation_confirmation', dedupeKey: `cancel:${r.id}`,
      data: { cancelledAt: r.cancelled_at, receivedAt: r.cancel_request_received_at || r.cancelled_at } });
    if (['sent', 'already_sent', 'no_recipient'].includes(m.action)) {
      await deps.supabase.from('assessment_autopay').update({ cancellation_confirmed_at: new Date().toISOString(),
        cancel_channel: r.cancel_channel || (ownership ? 'ownership_transfer' : 'system') }).eq('id', r.id);
      await recordRun(deps, r.id, { amount_cents: null, outcome: 'cancelled', detail: `${ownership ? 'ownership change' : 'cancellation'} confirmation ${m.action}` });
      out.confirmations++;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Cancellation (terms 5.4, 9.1, 9.2, 9.3)
// ---------------------------------------------------------------------------
/**
 * Cancel now and confirm by email. Immediate: the next charge job finds no
 * active enrollment. Reports whether the request met the 3-business-day rule,
 * whether a payment is already submitted (9.2), and whether a charge was taken
 * AFTER the request was received (a late staff entry: refund review).
 */
async function cancel({ autopayId, by = 'homeowner', channel = null, reason = null, receivedAt = null, recordedBy = null }, deps = defaultDeps()) {
  const { data: row, error: rErr } = await deps.supabase.from('assessment_autopay').select('*').eq('id', autopayId).maybeSingle();
  if (rErr) return { ok: false, error: rErr.message };
  if (!row) return { ok: false, error: 'not_found' };
  if (row.status === 'cancelled') return { ok: true, already: true };
  const ch = channel && CANCEL_CHANNELS.includes(channel) ? channel : (by === 'homeowner' ? 'portal' : by === 'ownership_transfer' ? 'ownership_transfer' : 'system');
  const now = new Date().toISOString();
  const received = receivedAt ? new Date(receivedAt).toISOString() : now;
  const { error } = await deps.supabase.from('assessment_autopay').update({
    status: 'cancelled', cancelled_at: now, cancelled_by: ch === 'ownership_transfer' ? 'ownership_transfer' : by,
    status_reason: reason, next_charge_at: null, next_notice_at: null,
    cancel_request_received_at: received, cancel_channel: ch, cancel_recorded_by: recordedBy,
  }).eq('id', autopayId);
  if (error) return { ok: false, error: error.message };

  const timely = row.next_charge_at ? SCH.cancellationTimely(received, row.next_charge_at) : null;
  const recentProcessing = row.last_charge_status === 'processing' && row.last_charge_at && daysBetween(row.last_charge_at, now) <= 10;
  const inFlight = recentProcessing ? { date: String(row.last_charge_at).slice(0, 10), total_cents: row.last_charge_amount_cents } : null;
  const chargeAfterRequest = !!(row.last_charge_at && new Date(row.last_charge_at) > new Date(received) && ch !== 'portal');
  await recordRun(deps, autopayId, { amount_cents: null, outcome: 'cancelled',
    detail: `cancelled by ${by} via ${ch}; request received ${received}${recordedBy ? `, recorded by ${recordedBy}` : ''}${timely === false ? '; received less than 3 business days before the scheduled payment' : ''}${chargeAfterRequest ? '; a payment was taken AFTER the request was received: refund review' : ''}${reason ? `: ${reason}` : ''}` });

  const kind = ch === 'ownership_transfer' ? 'ownership_terminated' : 'cancellation_confirmation';
  const m = await emailVia(deps, { autopay: { ...row, status: 'cancelled' }, kind, dedupeKey: `cancel:${row.id}`,
    data: { receivedAt: received, cancelledAt: now, inFlight } });
  if (['sent', 'already_sent', 'no_recipient'].includes(m.action)) {
    await deps.supabase.from('assessment_autopay').update({ cancellation_confirmed_at: new Date().toISOString() }).eq('id', autopayId);
  }
  return { ok: true, timely, in_flight: inFlight, charge_after_request: chargeAfterRequest, confirmation: m.action, received_at: received };
}

/**
 * Staff record of a homeowner's cancellation by email, phone, mail or in
 * person, with the time it was RECEIVED (not when it was typed in).
 */
async function recordStaffCancellation({ propertyId, receivedAt, channel, recordedBy, note = null, now = new Date() }, deps = defaultDeps()) {
  if (!STAFF_CHANNELS.includes(channel)) return { ok: false, status: 400, error: 'channel_invalid', hint: `Channel must be one of ${STAFF_CHANNELS.join(', ')}.` };
  if (!recordedBy) return { ok: false, status: 400, error: 'recorded_by_required' };
  const t = new Date(receivedAt || '');
  if (Number.isNaN(t.getTime())) return { ok: false, status: 400, error: 'received_at_required', hint: 'Enter when the request was received.' };
  if (t.getTime() > now.getTime() + 5 * 60 * 1000) return { ok: false, status: 400, error: 'received_at_in_future' };
  if (t.getTime() < now.getTime() - 90 * 86400000) return { ok: false, status: 400, error: 'received_at_too_old', hint: 'More than 90 days ago: ask Ed before recording.' };
  const { data: row, error } = await deps.supabase.from('assessment_autopay').select('id, status')
    .eq('property_id', propertyId).in('status', [...LIVE_STATUSES, 'failed']).order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (error) return { ok: false, status: 500, error: error.message };
  if (!row) return { ok: false, status: 404, error: 'no_enrollment', hint: 'This property has no AutoPay to cancel.' };
  const r = await cancel({ autopayId: row.id, by: 'staff', channel, reason: note ? String(note).slice(0, 500) : `request by ${channel}`, receivedAt: t.toISOString(), recordedBy }, deps);
  return r.ok ? { ...r, autopay_id: row.id } : { ...r, status: 500 };
}

const usd = (c) => '$' + (Number(c || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pretty = (d) => (d ? new Date(`${iso(d)}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : '');

const STATUS_COLUMNS = 'id, status, status_reason, amount_mode, max_amount_cents, frequency, day_of_month, anchor_month, charge_day_mode, '
  + 'method_kind, card_funding, method_label, method_last4, next_charge_at, next_notice_at, '
  + 'notice_sent_at, noticed_amount_cents, noticed_fee_cents, noticed_total_cents, last_charge_at, last_charge_amount_cents, '
  + 'last_charge_status, authorized_at, authorized_terms_version, authorization_record, reauth_required_at, reauth_deadline, reauth_reason, '
  + 'cancelled_at, cancel_request_received_at';

/** What the portal shows a homeowner about their standing authorisation. */
async function statusForProperty(propertyId, deps = defaultDeps()) {
  const { data, error } = await deps.supabase.from('assessment_autopay')
    .select(STATUS_COLUMNS)
    .eq('property_id', propertyId)
    .in('status', ['pending_setup', 'active', 'paused', 'failed'])
    .order('created_at', { ascending: false }).limit(1)
    .maybeSingle();
  if (error) {
    if (!/does not exist|schema cache/i.test(error.message || '')) {
      console.warn('[autopay] status lookup failed:', error.message);
    }
    return null;
  }
  if (!data) return null;
  const sched = scheduleOf(data);
  return { ...data, schedule_text: sched ? SCH.describeSchedule(sched) : null };
}

/** Staff view (Homeowner 360): the latest enrollment, its notices and runs. */
async function staffViewForProperty(propertyId, deps = defaultDeps()) {
  const { data: rows, error } = await deps.supabase.from('assessment_autopay')
    .select(`${STATUS_COLUMNS}, payer_name, payer_email, cancelled_by, cancel_channel, cancel_recorded_by, cancellation_confirmed_at, ach_reinitiations, last_return_code, created_at`)
    .eq('property_id', propertyId).order('created_at', { ascending: false }).limit(5);
  if (error) return { ok: false, error: error.message };
  const latest = (rows || [])[0] || null;
  if (!latest) return { ok: true, autopay: null, history: [] };
  const [notices, runs] = await Promise.all([
    deps.supabase.from('assessment_autopay_notices').select('kind, status, subject, to_email, created_at, sent_at, error').eq('autopay_id', latest.id).order('created_at', { ascending: false }).limit(30),
    deps.supabase.from('assessment_autopay_runs').select('outcome, amount_cents, detail, attempted_at').eq('autopay_id', latest.id).order('attempted_at', { ascending: false }).limit(30),
  ]);
  const sched = scheduleOf(latest);
  return { ok: true, autopay: { ...latest, schedule_text: sched ? SCH.describeSchedule(sched) : null }, earlier: (rows || []).slice(1).map((r) => ({ id: r.id, status: r.status, created_at: r.created_at, cancelled_at: r.cancelled_at })),
    notices: notices.error ? [] : notices.data, runs: runs.error ? [] : runs.data };
}

module.exports = {
  beginEnrollment, completeEnrollment, reauthorize, sendDueNotices, chargeDue, reconcileOutcomes, sweepAuthorizations,
  cancel, recordStaffCancellation, advance, statusForProperty, staffViewForProperty, scheduleOptions, validateSchedule,
  firstChargeDate, authorizationCurrent, reauthGate, defaultDeps,
  NOTICE_DAYS_MIN, NOTICE_DAYS_TARGET, REAUTH_NOTICE_DAYS, STAFF_CHANNELS, _iso: iso, _addDays: addDays, _daysBetween: daysBetween, usd, pretty,
};
