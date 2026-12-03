// tests/test_autopay_compliance.js — AutoPay commitments in the Payment Terms (Ed 2026-12-03).
// Each check names the terms section it proves. Pure: fakes for Supabase,
// Stripe and email; nothing leaves the test.
//   2.2   frequency/date chosen at enrollment, limited to the association cadence
//   5.3   10-day notice with amount, fee, total and date
//   5.4 / 9.1  3 business days (Federal Reserve holidays), received-at decides
//   8.3   Nacha: R01/R09 only, at most twice, within 180 days, same amount, new notice
//   9.3   cancellation confirmation (portal and staff-recorded)
//   9.5   ownership change ends AutoPay with a notice
//   11.1 / 11.2  21-day notice of changed terms or fees, then pause until accepted
// Run: node tests/test_autopay_compliance.js
'use strict';
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost:1';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const SCH = require('../lib/payments/autopay_schedule');
const AI = require('../lib/payments/assessment_intent');
const AP = require('../lib/payments/autopay');
const EM = require('../lib/payments/autopay_emails');

let failed = 0;
const queue = [];
const t = (name, fn) => queue.push([name, fn]);

// ---------------------------------------------------------------- fakes
function fakeSupabase(tables) {
  const db = JSON.parse(JSON.stringify(tables));
  for (const k of ['payments', 'assessment_autopay', 'assessment_autopay_runs', 'assessment_autopay_notices']) db[k] = db[k] || [];
  let seq = 0;
  function builder(table) {
    const filters = []; let op = 'select'; let payload = null; let limitN = null; let single = null;
    const run = () => {
      const rows = db[table] || [];
      const match = rows.filter((r) => filters.every((f) => f(r)));
      let out;
      if (op === 'insert') {
        if (table === 'assessment_autopay_notices') {
          const dup = (Array.isArray(payload) ? payload : [payload]).some((n) => rows.some((r) => r.autopay_id === n.autopay_id && r.dedupe_key === n.dedupe_key));
          if (dup) return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } };
        }
        const list = (Array.isArray(payload) ? payload : [payload]).map((r) => ({ id: `row${++seq}`, created_at: new Date().toISOString(), ...r }));
        db[table] = rows.concat(list); out = list;
      } else if (op === 'update') { match.forEach((r) => Object.assign(r, payload)); out = match; }
      else out = (limitN != null ? match.slice(0, limitN) : match).map((r) => JSON.parse(JSON.stringify(r)));  // copies, as PostgREST returns
      if (single) return { data: out[0] || null, error: single === 'one' && !out[0] ? { message: 'no row' } : null };
      return { data: out, error: null };
    };
    const b = {
      select() { return b; }, order() { return b; }, not() { return b; },
      eq(c, v) { filters.push((r) => String(r[c]) === String(v)); return b; },
      neq(c, v) { filters.push((r) => String(r[c]) !== String(v)); return b; },
      lte(c, v) { filters.push((r) => r[c] != null && String(r[c]) <= String(v)); return b; },
      gte(c, v) { filters.push((r) => r[c] != null && String(r[c]) >= String(v)); return b; },
      is(c, v) { filters.push((r) => (r[c] == null) === (v == null)); return b; },
      in(c, vs) { filters.push((r) => vs.map(String).includes(String(r[c]))); return b; },
      limit(n) { limitN = n; return b; },
      maybeSingle() { single = 'maybe'; return b; },
      single() { single = 'one'; return b; },
      insert(rows) { op = 'insert'; payload = rows; return b; },
      update(patch) { op = 'update'; payload = patch; return b; },
      then(res, rej) { try { res(run()); } catch (e) { rej(e); } },
    };
    return b;
  }
  return { from: builder, _db: db };
}

const P1 = 'prop-1', C = 'comm-1', TEN = 'ten-1', ACCT = 'acct_test_1', AP1 = 'ap-1';
const FEES = { card_fee_bps: 350, debit_card_fee_bps: null, ach_fee_cents: 295, ach_tier_threshold_cents: 35000, ach_fee_above_cents: 595 };
const TODAY = '2026-12-15';
const ON = { AUTOPAY_CHARGES_ENABLED: 'true' };
const quiet = { warn() {}, error() {}, log() {} };
function world({ balance = 71900, fees = FEES, cadence = 'monthly', autopay = null, payments = [] } = {}) {
  const cfg = { balance: { status: 'live' }, homeowner_financials: { verified_at: '2026-11-01', verified_by: 'owner', payments: true }, payment_fees: fees };
  return fakeSupabase({
    properties: [{ id: P1, community_id: C, street_address: '1 Test Ct', trusted_account_number: 'T-TEST-1', payment_sandbox: false }],
    communities: [{ id: C, name: 'Test Association', slug: 'test', hoa_legal_name: 'Test Association, Inc.', profile: cadence ? { assessment_frequency: cadence } : {},
      stripe_connected_account_id: ACCT, gl_cutover_date: '2026-08-01', is_demo: false, stripe_onboarding_status: 'enabled', portal_module_config: cfg }],
    ownership_tenures: [{ id: TEN, community_id: C, property_id: P1, kind: 'owner', end_date: null, start_date: '2026-01-01' }],
    property_ownerships: [{ tenure_id: TEN, contact_id: 'contact-1', is_primary: true, start_date: '2026-01-01' }],
    v_current_owner_balance: [{ tenure_id: TEN, balance_cents: balance }],
    assessment_autopay: autopay ? [autopay] : [],
    payments,
  });
}
function enrollment(over = {}) {
  return { id: AP1, community_id: C, property_id: P1, tenure_id: TEN, payer_email: 'owner@example.com', payer_name: 'Owner',
    stripe_customer_id: 'cus_platform_1', stripe_payment_method_id: 'pm_saved_bank', connected_account_id: ACCT, mandate_reference: 'mandate_1',
    method_kind: 'us_bank_account', method_label: 'TEST BANK', method_last4: '6789', amount_mode: 'full_balance', max_amount_cents: null,
    frequency: 'monthly', day_of_month: 15, charge_day_mode: 'day_of_month', status: 'active', next_charge_at: TODAY, next_notice_at: '2026-12-03',
    notice_sent_at: null, consecutive_failures: 0, ach_reinitiations: 0, ...over };
}
const outbox = [];
function fakeStripe(intents = {}) {
  return { isConfigured: () => true, async retrievePaymentIntent(id) { return intents[id] ? { ok: true, payment_intent: intents[id] } : { ok: false, error: 'no such pi' }; },
    async retrieveAccountRequirements() { return { ok: true, charges_enabled: true, payouts_enabled: true, details_submitted: true }; } };
}
const deps = (sb, st = fakeStripe()) => ({ supabase: sb, stripeLib: st, key: 'sk_live_x', excludeDemo: async (q) => q, log: quiet,
  fromAddress: 'Bedrock <billing@bedrocktx.com>', sendEmail: async (o) => { outbox.push(o); return { ok: true, vendor_message_id: `msg_${outbox.length}` }; } });
const mailsFor = (sb, kind) => sb._db.assessment_autopay_notices.filter((n) => n.kind === kind);
async function currentTerms(sb) { return (await AI.autopayEnrollmentTerms(deps(sb), { propertyId: P1 })).terms; }

// ---------------------------------------------------------------- 2.2 schedule
t('2.2 frequency limited to the association cadence; date 1-28 or the due date', async () => {
  assert.deepStrictEqual(SCH.allowedFrequencies('quarterly'), ['monthly', 'quarterly']);
  assert.deepStrictEqual(SCH.allowedFrequencies('Annual'), ['monthly', 'quarterly', 'semi_annual', 'annually']);
  assert.deepStrictEqual(SCH.allowedFrequencies(null), [], 'unknown cadence: nothing offered (fail closed)');
  assert.strictEqual(SCH.nextChargeDate({ frequency: 'quarterly', day: 15, anchorMonth: 1 }, '2026-12-20'), '2027-01-15');
  assert.strictEqual(SCH.nextChargeDate({ frequency: 'semi_annual', day: 1, anchorMonth: 3 }, '2026-12-03'), '2027-03-01');
  assert.strictEqual(SCH.nextChargeDate({ frequency: 'monthly', day: 29 }, '2026-12-03'), null, 'never past the 28th');
  const sb = world({ cadence: 'quarterly' });
  const o = await AP.scheduleOptions(deps(sb), { communityId: C, propertyId: P1, today: '2026-12-03' });
  assert.deepStrictEqual(o.frequencies.map((f) => f.value), ['monthly', 'quarterly']);
  assert.strictEqual(AP.validateSchedule(o, { frequency: 'annually', chargeDay: '5' }).error, 'frequency_not_allowed');
  assert.strictEqual(AP.validateSchedule(o, { frequency: 'monthly', chargeDay: '29' }).error, 'payment_day_invalid');
  assert.strictEqual(AP.validateSchedule(o, { frequency: 'quarterly', chargeDay: 'due_date' }).error, 'due_date_unavailable');
  assert.ok(AP.validateSchedule(o, { frequency: 'monthly', chargeDay: '28' }).ok);
  const none = await AP.scheduleOptions(deps(world({ cadence: null })), { communityId: C, propertyId: P1, today: '2026-12-03' });
  assert.strictEqual(none.available, false, 'no cadence on record: AutoPay not offered');
});

// ---------------------------------------------------------------- 5.4 / 9.1
t('5.4 / 9.1 three business days, Federal Reserve holidays, Central received time', () => {
  assert.strictEqual(SCH.isBusinessDay('2026-11-26'), false, 'Thanksgiving');
  assert.strictEqual(SCH.isBusinessDay('2026-12-25'), false, 'Christmas');
  assert.strictEqual(SCH.isBusinessDay('2026-12-26'), false, 'Saturday');
  assert.strictEqual(SCH.cancellationTimely('2026-12-07T15:00:00Z', '2026-12-10'), true, 'Monday for a Thursday payment');
  assert.strictEqual(SCH.cancellationTimely('2026-12-08T15:00:00Z', '2026-12-10'), false);
  assert.strictEqual(SCH.cancellationTimely('2026-12-08T03:00:00Z', '2026-12-10'), true, '9pm Central Monday is still Monday');
  assert.strictEqual(SCH.subtractBusinessDays('2026-12-28', 3), '2026-12-22', 'Christmas skipped');
  assert.strictEqual(SCH.cancellationTimely('2026-12-23T15:00:00Z', '2026-12-28'), false);
});

// ---------------------------------------------------------------- 8.3 Nacha
t('8.3 Nacha: only R01/R09 may be presented again, at most twice, within 180 days', () => {
  assert.strictEqual(SCH.classifyAchReturn({ code: 'insufficient_funds' }).retryable, true);
  assert.strictEqual(SCH.classifyAchReturn({ message: 'Returned R09 uncollected' }).retryable, true);
  assert.strictEqual(SCH.classifyAchReturn({ code: 'account_closed' }).retryable, false);
  assert.strictEqual(SCH.classifyAchReturn({ code: 'debit_not_authorized' }).retryable, false);
  assert.ok(SCH.reinitiationAllowed({ retryable: true, originalDate: '2026-12-01', reinitiationsSoFar: 1, today: '2026-12-10' }).ok);
  assert.ok(!SCH.reinitiationAllowed({ retryable: true, originalDate: '2026-12-01', reinitiationsSoFar: 2, today: '2026-12-10' }).ok);
  assert.ok(!SCH.reinitiationAllowed({ retryable: true, originalDate: '2026-06-01', reinitiationsSoFar: 0, today: '2026-11-25' }).ok, '12-day notice would land past 180 days');
  assert.ok(!SCH.reinitiationAllowed({ retryable: false, originalDate: '2026-12-01', today: '2026-12-02' }).ok);
});

function returnedPayment(over = {}) {
  return { id: 'pay-1', payment_group_id: 'grp-1', property_id: P1, amount_cents: 71900, settlement_state: 'failed', posting_state: 'posted', status: 'failed',
    payment_method_type: 'us_bank_account', initiated_by: 'autopay', fee_type: 'assessment', processor_payment_id: 'pi_1', failure_reason: null,
    processor_metadata: { autopay_id: AP1, cycle: `autopay-${AP1}-2026-12-01` }, created_at: '2026-12-01T15:00:00Z', updated_at: '2026-12-14T15:00:00Z', ...over };
}
t('8.3 a returned ACH debit links to its enrollment; R01 is presented again for the same amount after its own 10-day notice', async () => {
  const sb = world({ balance: 71900, autopay: enrollment({ last_charge_group_id: 'grp-1', last_charge_status: 'processing', next_charge_at: '2027-01-15' }),
    payments: [returnedPayment(), { payment_group_id: 'grp-1', fee_type: 'payment_service_fee', amount_cents: 595, updated_at: '2026-12-01T15:00:00Z' }] });
  const st = fakeStripe({ pi_1: { id: 'pi_1', last_payment_error: { code: 'insufficient_funds', message: 'R01 insufficient funds' } } });
  const r = await AP.reconcileOutcomes({ today: TODAY, since: '2026-12-13T00:00:00Z', log: quiet, env: ON }, deps(sb, st));
  assert.strictEqual(r.returned, 1);
  const a = sb._db.assessment_autopay[0];
  assert.strictEqual(a.status, 'active'); assert.strictEqual(a.ach_reinitiations, 1); assert.strictEqual(a.ach_retry_amount_cents, 71900);
  assert.strictEqual(a.ach_retry_of_date, '2026-12-01'); assert.strictEqual(a.next_charge_at, '2026-12-27', 'today + 12: a new notice first');
  assert.strictEqual(a.next_notice_at, TODAY); assert.strictEqual(a.notice_sent_at, null);
  const m = mailsFor(sb, 'payment_returned'); assert.strictEqual(m.length, 1);
  // Re-run: the return is recorded once.
  await AP.reconcileOutcomes({ today: TODAY, since: '2026-12-13T00:00:00Z', log: quiet, env: ON }, deps(sb, st));
  assert.strictEqual(mailsFor(sb, 'payment_returned').length, 1); assert.strictEqual(sb._db.assessment_autopay[0].ach_reinitiations, 1);
  // Its own advance notice, same amount, worded as a returned payment.
  const sent = [];
  await AP.sendDueNotices({ today: TODAY, log: quiet, env: ON, sendEmail: async (o) => sent.push(o) }, deps(sb, st));
  assert.strictEqual(sent.length, 1); assert.strictEqual(sent[0].amountCents, 71900); assert.strictEqual(sent[0].retry, true);
  const body = EM.renderAutopayEmail({ kind: 'advance_notice', autopay: sb._db.assessment_autopay[0], retry: true, amountCents: 71900, feeCents: 595, totalCents: 72495, nextChargeAt: '2026-12-27' });
  assert.match(body.text, /returned an earlier automatic payment/); assert.match(body.text, /Total to be debited: \$724\.95/);
});
t('8.3 third return, or any other return reason: not presented again; AutoPay stops and the homeowner is told', async () => {
  const st = fakeStripe({ pi_1: { id: 'pi_1', last_payment_error: { code: 'insufficient_funds' } } });
  const sb = world({ autopay: enrollment({ ach_reinitiations: 2, ach_retry_of_date: '2026-11-01' }),
    payments: [returnedPayment({ processor_metadata: { autopay_id: AP1, cycle: `autopay-${AP1}-2026-12-01`, reinitiation_of: '2026-11-01' } })] });
  await AP.reconcileOutcomes({ today: TODAY, since: '2026-12-13T00:00:00Z', log: quiet, env: ON }, deps(sb, st));
  assert.strictEqual(sb._db.assessment_autopay[0].status, 'failed'); assert.strictEqual(sb._db.assessment_autopay[0].next_charge_at, null);
  const sb2 = world({ autopay: enrollment(), payments: [returnedPayment()] });
  await AP.reconcileOutcomes({ today: TODAY, since: '2026-12-13T00:00:00Z', log: quiet, env: ON }, deps(sb2, fakeStripe({ pi_1: { id: 'pi_1', last_payment_error: { code: 'account_closed' } } })));
  assert.strictEqual(sb2._db.assessment_autopay[0].status, 'failed');
  const mail = EM.renderAutopayEmail({ kind: 'payment_returned', autopay: enrollment(), totalCents: 72495, chargeDate: '2026-12-01', code: 'account_closed', retryOn: null });
  assert.match(mail.text, /will not be presented again/); assert.match(mail.text, /Return reason: Returned by your bank/);
});

// ---------------------------------------------------------------- 11.1 / 11.2
t('11.1 / 11.2 changed fees: 21-day notice sent once, old (lower) fee in the window, paused at the deadline', async () => {
  const sb = world({ balance: 71900 });
  const oldCfg = { ...FEES, ach_fee_above_cents: 495 };
  const a = enrollment({ authorized_terms_version: 'old', authorized_fee_schedule_hash: AI.feeScheduleHash(oldCfg), authorized_fee_config: oldCfg });
  sb._db.assessment_autopay.push(a);
  const terms = await currentTerms(sb);
  assert.notStrictEqual(terms.fee_schedule_hash, a.authorized_fee_schedule_hash);
  assert.strictEqual(await AP.reauthGate(deps(sb), sb._db.assessment_autopay[0], terms, TODAY), 'window');
  const row = sb._db.assessment_autopay[0];
  assert.strictEqual(row.reauth_deadline, '2027-01-05', 'today + 21 days');
  assert.strictEqual(mailsFor(sb, 'reauthorization_required').length, 1);
  assert.strictEqual(await AP.reauthGate(deps(sb), row, terms, '2026-12-20'), 'window');
  assert.strictEqual(mailsFor(sb, 'reauthorization_required').length, 1, 'notice sent once per change');
  const q = await AI.autopayQuote(deps(sb), row);
  assert.strictEqual(q.quote.fee_cents, 495, 'never a higher fee than authorized during the notice window');
  assert.strictEqual(await AP.reauthGate(deps(sb), row, terms, '2027-01-05'), 'paused');
  assert.strictEqual(sb._db.assessment_autopay[0].status, 'paused');
  assert.ok(sb._db.assessment_autopay_runs.some((x) => x.outcome === 'skipped_reauthorization'));
  const mail = outbox.find((o) => /updated AutoPay terms/.test(o.subject));
  assert.ok(mail && /January 5, 2027/.test(mail.text), 'the email names the date');
});
t('11.2 accepting the updated terms clears the pause and records the new authorization', async () => {
  const sb = world();
  const terms = await currentTerms(sb);
  sb._db.assessment_autopay.push(enrollment({ status: 'paused', authorized_terms_version: 'old', reauth_required_at: '2026-12-01T00:00:00Z', reauth_deadline: TODAY }));
  const stale = await AP.reauthorize({ propertyId: P1, acceptedTermsVersion: 'old', recurringAuthorized: true, frequency: 'monthly', chargeDay: '15', env: ON }, deps(sb));
  assert.strictEqual(stale.ok, false);
  const r = await AP.reauthorize({ propertyId: P1, acceptedTermsVersion: terms.version, recurringAuthorized: true, frequency: 'monthly', chargeDay: '15', env: ON }, deps(sb));
  assert.ok(r.ok, JSON.stringify(r));
  const row = sb._db.assessment_autopay[0];
  assert.strictEqual(row.status, 'active'); assert.strictEqual(row.authorized_terms_version, terms.version);
  assert.strictEqual(row.authorized_fee_schedule_hash, terms.fee_schedule_hash); assert.strictEqual(row.reauth_deadline, null);
  assert.strictEqual(mailsFor(sb, 'authorization_copy').length, 1, 'a new copy of the authorization');
});

// ---------------------------------------------------------------- 9.3 / staff
t('9.3 staff-recorded cancellation: received time, channel, recorded by, confirmation email', async () => {
  const sb = world({ autopay: enrollment({ next_charge_at: '2026-12-10' }) });
  const now = new Date('2026-12-08T18:00:00Z');
  assert.strictEqual((await AP.recordStaffCancellation({ propertyId: P1, receivedAt: '2026-12-09T18:00:00Z', channel: 'phone', recordedBy: 'staff@bedrocktx.com', now }, deps(sb))).error, 'received_at_in_future');
  assert.strictEqual((await AP.recordStaffCancellation({ propertyId: P1, receivedAt: '2026-12-07T15:00:00Z', channel: 'fax', recordedBy: 'staff@bedrocktx.com', now }, deps(sb))).error, 'channel_invalid');
  const r = await AP.recordStaffCancellation({ propertyId: P1, receivedAt: '2026-12-07T15:00:00Z', channel: 'phone', recordedBy: 'staff@bedrocktx.com', now }, deps(sb));
  assert.ok(r.ok, JSON.stringify(r)); assert.strictEqual(r.timely, true); assert.strictEqual(r.confirmation, 'sent');
  const row = sb._db.assessment_autopay[0];
  assert.strictEqual(row.status, 'cancelled'); assert.strictEqual(row.cancel_channel, 'phone'); assert.strictEqual(row.cancel_recorded_by, 'staff@bedrocktx.com');
  assert.strictEqual(row.cancel_request_received_at, '2026-12-07T15:00:00.000Z'); assert.ok(row.cancellation_confirmed_at);
  assert.strictEqual(row.next_charge_at, null, 'stops immediately');
  assert.strictEqual(mailsFor(sb, 'cancellation_confirmation').length, 1);
  const again = await AP.cancel({ autopayId: AP1, by: 'homeowner' }, deps(sb));
  assert.strictEqual(again.already, true); assert.strictEqual(mailsFor(sb, 'cancellation_confirmation').length, 1);
});
t('9.1 portal cancel cancels only the property on screen', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'api', 'portal.js'), 'utf8');
  assert.ok(/b\.property_id && String\(b\.property_id\) !== String\(scoped\.property\.id\)/.test(src) && /property_mismatch/.test(src));
  const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'portal.html'), 'utf8');
  assert.ok(/autopay\/cancel' \+ apQs/.test(page) && /property_id: apPid/.test(page), 'the portal sends the property it shows');
});

// ---------------------------------------------------------------- 9.5
t('9.5 ownership change: AutoPay ends with a notice, never charged under the new tenure', async () => {
  const sb = world({ autopay: enrollment({ status: 'cancelled', cancelled_by: 'ownership_transfer', cancelled_at: '2026-12-14T12:00:00Z', cancellation_confirmed_at: null }) });
  const r = await AP.sweepAuthorizations({ today: TODAY, log: quiet, env: ON }, deps(sb));
  assert.strictEqual(r.confirmations, 1);
  assert.strictEqual(mailsFor(sb, 'ownership_terminated').length, 1);
  assert.strictEqual(sb._db.assessment_autopay[0].cancel_channel, 'ownership_transfer');
  const sb2 = world({ autopay: enrollment({ tenure_id: 'ten-previous', notice_sent_at: '2026-12-03T13:00:00Z', noticed_amount_cents: 71900, noticed_fee_cents: 595, noticed_total_cents: 72495 }) });
  await AP.chargeDue({ today: TODAY, log: quiet, env: ON }, deps(sb2));
  assert.strictEqual(sb2._db.assessment_autopay[0].status, 'cancelled'); assert.strictEqual(sb2._db.payments.length, 0);
  assert.strictEqual(mailsFor(sb2, 'ownership_terminated').length, 1);
});

// ---------------------------------------------------------------- emails
t('every AutoPay email: plain, branded contact, no dashes, no processor or internal detail', () => {
  const a = enrollment({ max_amount_cents: 80000, authorization_record: { payer_name: 'Owner', fee_schedule: ['Bank account: $2.95'], recurring_authorization: AI.RECURRING_AUTHORIZATION_TEXT, disclosure: ['x'] } });
  const kinds = ['authorization_copy', 'advance_notice', 'cancellation_confirmation', 'payment_failed', 'payment_returned', 'refund', 'suspended', 'paused_over_cap', 'skipped', 'ownership_terminated', 'reauthorization_required'];
  for (const kind of kinds) {
    const m = EM.renderAutopayEmail({ kind, autopay: a, associationName: 'Test Association, Inc.', propertyAddress: '1 Test Ct', amountCents: 71900, feeCents: 595, totalCents: 72495,
      nextChargeAt: TODAY, retryOn: '2026-12-27', deadline: '2027-01-05', feeSchedule: ['Bank account: $2.95'], refundCents: 100, chargeDate: '2026-12-01', attemptedOn: TODAY,
      cancelledAt: '2026-12-14T12:00:00Z', receivedAt: '2026-12-14T12:00:00Z', code: 'insufficient_funds',
      // A processor message reaches only payment_failed; it must not be shown. Our own reasons elsewhere.
      reason: kind === 'payment_failed' ? 'Your card was declined (stripe code card_declined)' : 'Online payments are not available for this account right now.' });
    const all = `${m.subject}\n${m.text}\n${m.html}`;
    assert.ok(!/[–—]/.test(all), `${kind}: no em or en dash`);
    assert.ok(!/stripe|claude|\bAI\b|new owner/i.test(all), `${kind}: no processor, AI or extra promises`);
    assert.ok(/info@bedrocktx\.com/.test(m.text) && /\(832\) 588-2485/.test(m.text), `${kind}: configured contact`);
    assert.ok(m.html.length > 0, `${kind}: html`);
  }
  const n = EM.renderAutopayEmail({ kind: 'advance_notice', autopay: a, amountCents: 71900, feeCents: 595, totalCents: 72495, nextChargeAt: TODAY });
  for (const re of [/Amount applied to your account: \$719\.00/, /Payment service fee \(not applied to your account\): \$5\.95/, /Total to be debited: \$724\.95/, /Date: Tuesday, December 15, 2026/, /three business days before Tuesday, December 15, 2026/]) assert.match(n.text, re);
});
t('terms text: the recurring sentence is the Payment Consent verbatim; cancel contact comes from the brand config', async () => {
  assert.strictEqual(AI.RECURRING_AUTHORIZATION_TEXT, 'For recurring payments, I separately authorize future payments in accordance with my selected payment schedule, payment calculation method and applicable fee schedule until my authorization is canceled or terminated.');
  const { service } = require('../lib/brand');
  const terms = await currentTerms(world());
  assert.ok(terms.disclosure.some((l) => l.includes(service.email) && l.includes(service.phone)));
  assert.ok(!/[–—]/.test(terms.disclosure.join(' ')));
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'payments', 'assessment_intent.js'), 'utf8');
  assert.ok(!/BEDROCK_CANCEL_EMAIL/.test(src), 'no hard-coded cancel address');
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); console.log('PASS ', name); } catch (e) { failed++; console.log('FAIL ', name, '\n   ', e.stack || e.message); }
  }
  if (failed) { console.log(`\n${failed} autopay compliance check(s) FAILED`); process.exit(1); }
  console.log('\nall autopay compliance checks passed');
})();
