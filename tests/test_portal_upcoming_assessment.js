// Upcoming assessment on the portal (Ed 2026-12-01): "Ensure homeowners can
// distinguish their current balance from their upcoming 2027 assessment. I do not
// want to post the 2027 assessments prematurely ... Display upcoming assessments
// separately if necessary."
// The balance stays the lot ledger. A separate "not yet billed" line comes from the
// confirmed rate (community_assessment_rate_history); none without a confirmed rate,
// none once billed, nothing is posted.
'use strict';
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://127.0.0.1:9';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { makeFake } = require('./fixtures/fake_supabase_portal');
const UA = require('../lib/portal/upcoming_assessment');

(async () => {
  const today = '2026-12-01';
  const wv = { fiscal_year: 2027, owner_class: 'homeowner', annual_amount_cents: 61500, effective_date: '2027-01-01' };
  // ---- pure ----
  const line = UA.decideUpcoming({ rates: [wv], billedYears: new Set(), lotChargeYears: new Set(), today });
  assert.strictEqual(line.label, 'Upcoming: 2027 annual assessment $615.00, due January 1, 2027');
  assert.strictEqual(line.amount_cents, 61500); assert.strictEqual(line.billed, false);
  assert.ok(/Not yet billed/.test(line.note) && /not part of your current balance/.test(line.note) && /not included when you pay/.test(line.note));
  assert.strictEqual(UA.decideUpcoming({ rates: [], today }), null, 'no confirmed rate: nothing (Still Creek)');
  assert.strictEqual(UA.decideUpcoming({ rates: [{ ...wv, fiscal_year: 2026, effective_date: '2026-01-01' }], today }), null, "a past year's rate is not upcoming");
  assert.strictEqual(UA.decideUpcoming({ rates: [wv], billedYears: new Set([2027]), today }), null, 'billed for the association: it is in the balance now');
  assert.strictEqual(UA.decideUpcoming({ rates: [wv], lotChargeYears: new Set([2027]), today }), null, 'charged on the lot: it is in the balance now');
  assert.strictEqual(UA.decideUpcoming({ rates: [wv, { ...wv, annual_amount_cents: 64000 }], today }), null, 'two confirmed rates for one year: ambiguous, nothing');
  assert.strictEqual(UA.decideUpcoming({ rates: [{ ...wv, owner_class: 'builder' }], today }), null, 'builder class is not the homeowner line');
  assert.strictEqual(UA.decideUpcoming({ rates: [wv], today: '2027-01-01' }), null, 'on the due date it is no longer upcoming');
  assert.strictEqual(UA.longDate('2027-01-01'), 'January 1, 2027');

  // ---- with the data ----
  const db = {
    community_assessment_rate_history: [
      { community_id: 'wv', ...wv },
      { community_id: 'scr', fiscal_year: 2026, owner_class: 'homeowner', annual_amount_cents: 49500, effective_date: '2026-01-01' },
      { community_id: 'billed', ...wv },
    ],
    journal_entries: [{ community_id: 'billed', reference: 'JE-2027-ASMT-BILL' }],
    homeowner_transactions: [{ property_id: 'lot-charged', charge_category: 'assessment', transaction_date: '2027-01-01', amount_cents: 61500, txn_type: 'charge' }],
  };
  const sb = makeFake(db);
  const now = new Date('2026-12-01T18:00:00Z');
  const got = await UA.upcomingAssessmentFor(sb, { communityId: 'wv', propertyId: 'lot1' }, { now });
  assert.strictEqual(got.label, 'Upcoming: 2027 annual assessment $615.00, due January 1, 2027');
  assert.strictEqual(await UA.upcomingAssessmentFor(sb, { communityId: 'scr', propertyId: 'lot2' }, { now }), null, 'Still Creek: no confirmed 2027 rate');
  assert.strictEqual(await UA.upcomingAssessmentFor(sb, { communityId: 'billed', propertyId: 'lot3' }, { now }), null);
  assert.strictEqual(await UA.upcomingAssessmentFor(sb, { communityId: 'wv', propertyId: 'lot-charged' }, { now }), null);
  db.__fail = { journal_entries: 'boom' };
  assert.strictEqual(await UA.upcomingAssessmentFor(sb, { communityId: 'wv', propertyId: 'lot1' }, { now }), null, 'lookup error: no line');
  db.__fail = null;
  assert.ok(!sb.calls.some((c) => c.op !== 'select'), 'nothing is posted or written');

  // ---- wiring: separate from the balance, both screens, Pay untouched ----
  const portal = fs.readFileSync(path.join(__dirname, '..', 'api', 'portal.js'), 'utf8');
  assert.ok(/upcoming_assessment: upcomingAssessment,/.test(portal), '/me returns it next to the balance');
  assert.ok(/const upcomingAssessment = financialAccess\.balance\s*\?/.test(portal), '/me only where balances are shown');
  // Ed 2026-12-04: /balance reads the line once (upcomingLine) for both upcoming_assessment and balance_summary.
  assert.ok(/const upcomingLine = await require\('\.\.\/lib\/portal\/upcoming_assessment'\)\.upcomingAssessmentFor/.test(portal) && /upcoming_assessment: upcomingLine,/.test(portal), '/balance returns it');
  const home = fs.readFileSync(path.join(__dirname, '..', 'public', 'portal.html'), 'utf8');
  assert.ok(home.includes('id="upcomingNote"') && /ctx\.upcoming_assessment/.test(home), 'home tile shows it');
  // Ed 2026-12-04: payable now. The home Pay amount is the total payable (balance + upcoming, net of credits)
  // when the upcoming line carries it, else the current balance.
  // The account summary's total when the server sent one (Ed 2026-12-04, tests/test_portal_balance_summary.js).
  assert.ok(/amount_cents: bsum \? Number\(bsum\.total_payable_cents\) \|\| 0 : upPay \? Number\(upPay\.total_payable_cents\) \|\| 0 : \(Number\(bal\.amount_cents\) \|\| 0\),/.test(home), 'home Pay amount is the total payable');
  assert.ok(/up\.total_label/.test(home), 'home tile shows the total payable');
  const bal = fs.readFileSync(path.join(__dirname, '..', 'public', 'portal-balance.html'), 'utf8');
  assert.ok(bal.includes('id="upcomingSlot"') && bal.includes('renderUpcoming(ctx.upcoming_assessment)'), 'balance page shows it');
  assert.ok(!/upcoming_assessment[^\n]*(balance_total|amount_cents\s*\+)/.test(bal), 'never added to the balance');
  assert.ok(/up\.total_label/.test(bal), 'balance page shows the total payable');

  // ---- total payable now (Ed 2026-12-04): current balance + upcoming, net of credits, never below 0 ----
  assert.deepStrictEqual(UA.payableTotal(7252, line), { current_balance_cents: 7252, upcoming_cents: 61500, pending_payments_cents: 0, total_payable_cents: 68752 });
  assert.deepStrictEqual(UA.payableTotal(0, line), { current_balance_cents: 0, upcoming_cents: 61500, pending_payments_cents: 0, total_payable_cents: 61500 });
  assert.deepStrictEqual(UA.payableTotal(-20000, line), { current_balance_cents: -20000, upcoming_cents: 61500, pending_payments_cents: 0, total_payable_cents: 41500 }, 'a credit is netted');
  assert.strictEqual(UA.payableTotal(-61500, line).total_payable_cents, 0, 'fully prepaid: nothing payable');
  assert.strictEqual(UA.payableTotal(-70000, line).total_payable_cents, 0, 'never below zero');
  const wt = UA.withTotals(line, -20000);
  assert.strictEqual(wt.total_label, 'Total amount payable: $415.00');
  assert.strictEqual(wt.total_basis, 'Current balance $0.00 plus the 2027 assessment $615.00, less your credit of $200.00');
  assert.ok(/You can pay it now/.test(wt.note) && /prepaid assessment/.test(wt.note) && /January 1, 2027/.test(wt.note));
  assert.strictEqual(wt.label, line.label, 'the upcoming line itself is unchanged');
  // ---- payments already made, not yet on the ledger, are netted out (no double payment) ----
  assert.strictEqual(UA.payableTotal(7252, line, 50000).total_payable_cents, 18752, 'a pending ACH reduces the total');
  assert.strictEqual(UA.payableTotal(0, line, 61500).total_payable_cents, 0, 'pending covers it: nothing payable');
  assert.ok(/less your payment of \$500\.00 in process/.test(UA.withTotals(line, 0, 50000).total_basis));
  const P = (o) => ({ product_type: 'assessment_payment', fee_type: 'assessment', initiated_by: 'homeowner_portal', ...o });
  assert.strictEqual(UA.isPendingPayment(P({ settlement_state: 'processing' })), true, 'ACH processing');
  assert.strictEqual(UA.isPendingPayment(P({ settlement_state: 'settled', posting_state: 'pending' })), true, 'settled, not yet posted');
  assert.strictEqual(UA.isPendingPayment(P({ settlement_state: 'settled', posting_state: 'review' })), true, 'settled, held for review');
  assert.strictEqual(UA.isPendingPayment(P({ settlement_state: 'settled', posting_state: 'posted' })), false, 'posted: already in the ledger balance');
  assert.strictEqual(UA.isPendingPayment(P({ settlement_state: 'settled', posting_state: 'reversed' })), false, 'refunded');
  assert.strictEqual(UA.isPendingPayment(P({ settlement_state: 'awaiting_payment' })), false, 'not authorized yet');
  assert.strictEqual(UA.isPendingPayment(P({ settlement_state: 'failed' })), false);
  assert.strictEqual(UA.isPendingPayment(P({ settlement_state: 'processing', initiated_by: 'live_verification' })), false, 'owner $1 verification');
  assert.strictEqual(UA.isPendingPayment(P({ settlement_state: 'processing', fee_type: 'processing_fee' })), false, 'the fee row is not the assessment');
  console.log('test_portal_upcoming_assessment: ok');
})().catch((e) => { console.error(e); process.exit(1); });
