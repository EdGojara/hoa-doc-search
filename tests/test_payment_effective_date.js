// tests/test_payment_effective_date.js  (Ed 2026-12-03)
// Submission date vs settlement date, and Kat's payment exceptions.
//   * a cleared payment is effective on the owner ledger at its SUBMISSION date (Central); the GL entry
//     is dated at SETTLEMENT; a payment submitted before the due date that clears after it is not late
//   * interest: an in-transit payment holds the owner; a backdated receipt is handed to the correction path
//   * a returned (failed) bank payment is never credited and opens ONE Kat objective
//   * a dispute: lost = the chargeback reversal stands; won = Kat's re-credit, on the same objective
//   * one objective per event (replays never duplicate), Amanda's oversight sees an overdue one
// Offline: fakes for Supabase, the posting engine and the interest-correction path.
// Run: node tests/test_payment_effective_date.js
const assert = require('assert');

const journal = [];
require.cache[require.resolve('../lib/accounting/posting')] = { id: 'posting-stub', loaded: true, exports: {
  async postJournalEntry(e) { journal.push(e); return { entry: { id: `je-${journal.length}` } }; },
} };
const interestCalls = [];
require.cache[require.resolve('../lib/accounting/interest_corrections')] = { id: 'ic-stub', loaded: true, exports: {
  async afterPosting(_sb, args) { interestCalls.push(args); return { run_id: 'run-ic' }; },
} };

const { processWebhookEvent, effectivePaymentDate, payoutProblem } = require('../lib/payments/payment_lifecycle');
const { createPaymentStore, crossesInterestCutoff } = require('../lib/payments/payment_store');
const PX = require('../lib/payments/payment_exceptions');
const I = require('../lib/ar/monthly_interest');
const { conditionsOf } = require('../lib/team/oversight');

let failed = 0;
// Serial: the posting tests share the stubbed journal.
let chain = Promise.resolve();
const results = [];
const t = (name, fn) => { chain = chain.then(async () => {
  try { await fn(); console.log('PASS ', name); } catch (e) { failed++; console.log('FAIL ', name, '\n   ', e.stack); }
}); results.push(chain); };
const quiet = { error() {}, warn() {}, log() {} };
const at = (iso) => Math.floor(new Date(iso).getTime() / 1000);

// ---------------------------------------------------------------- fake supabase (+ rpc)
function fakeSupabase(tables, rpcs = {}) {
  const db = tables; let seq = 0;
  function builder(table) {
    const filters = []; let op = 'select'; let payload = null; let limitN = null; let single = null;
    const run = () => {
      const rows = db[table] || (db[table] = []);
      const match = rows.filter((r) => filters.every((f) => f(r)));
      if (op === 'insert') {
        const list = (Array.isArray(payload) ? payload : [payload]).map((r) => ({ id: `${table}-${++seq}`, created_at: new Date(Date.now() + seq).toISOString(), ...r }));
        if (table === 'objectives' && list.some((r) => r.subject_key && rows.some((o) => o.subject_key === r.subject_key && !['resolved', 'closed'].includes(o.status)))) return { data: null, error: { code: '23505', message: 'duplicate key uq_objectives_open_subject' } };
        db[table] = rows.concat(list);
        return single ? { data: list[0], error: null } : { data: list, error: null };
      }
      if (op === 'update') { match.forEach((r) => Object.assign(r, payload)); return { data: single ? match[0] : match, error: null }; }
      const out = limitN != null ? match.slice(0, limitN) : match;
      if (single === 'maybe') return { data: out[0] || null, error: null };
      if (single === 'one') return out.length === 1 ? { data: out[0], error: null } : { data: null, error: { message: 'not single' } };
      return { data: out, error: null };
    };
    const b = {
      select() { return b; }, order() { return b; },
      eq(c, v) { filters.push((r) => String(r[c]) === String(v)); return b; },
      is(c, v) { filters.push((r) => (r[c] == null) === (v == null)); return b; },
      in(c, vs) { filters.push((r) => vs.map(String).includes(String(r[c]))); return b; },
      not(c) { filters.push((r) => r[c] != null); return b; },
      limit(n) { limitN = n; return b; },
      maybeSingle() { single = 'maybe'; return b; },
      single() { single = 'one'; return b; },
      insert(rows) { op = 'insert'; payload = rows; return b; },
      update(patch) { op = 'update'; payload = patch; return b; },
      then(res, rej) { try { res(run()); } catch (e) { rej(e); } },
    };
    return b;
  }
  return { from: builder, _db: db, async rpc(fn, args) { return rpcs[fn] ? { data: await rpcs[fn](args, db), error: null } : { data: null, error: { code: 'PGRST202', message: `Could not find the function ${fn}` } }; } };
}

// ---------------------------------------------------------------- 1. the effective date (pure)
t('effective date = the Central submission date; never after settlement; never before the GL cutover', () => {
  // 11/30 at 11:30 PM Central is 12/1 05:30 UTC: still 11/30 on the owner ledger.
  assert.strictEqual(effectivePaymentDate({ submittedAt: '2026-12-01T05:30:00Z', settlementDate: '2026-12-04' }), '2026-11-30');
  assert.strictEqual(effectivePaymentDate({ submittedAt: null, settlementDate: '2026-12-04' }), '2026-12-04', 'no submission recorded: the settlement date');
  assert.strictEqual(effectivePaymentDate({ submittedAt: 'garbage', settlementDate: '2026-12-04' }), '2026-12-04');
  assert.strictEqual(effectivePaymentDate({ submittedAt: '2026-12-09T15:00:00Z', settlementDate: '2026-12-04' }), '2026-12-04', 'a later "submission" never moves the receipt past settlement');
  assert.strictEqual(effectivePaymentDate({ submittedAt: '2026-07-30T15:00:00Z', settlementDate: '2026-08-03', cutoverDate: '2026-08-01' }), '2026-08-01', 'clamped to the cutover');
  assert.strictEqual(crossesInterestCutoff('2026-11-30', '2026-12-03'), true);
  assert.strictEqual(crossesInterestCutoff('2026-12-01', '2026-12-03'), true, 'the 1st is an interest run date');
  assert.strictEqual(crossesInterestCutoff('2026-12-02', '2026-12-05'), false);
  assert.strictEqual(crossesInterestCutoff('2026-12-05', '2026-12-05'), false);
});

// ---------------------------------------------------------------- 2. posting: ledger at submission, GL at settlement
function postingWorld({ submittedAt }) {
  const db = {
    payments: [{ id: 'pay-1', community_id: 'c1', property_id: 'p1', amount_cents: 42500, settlement_state: 'settled', posting_state: 'not_posted', confirmation_number: 'BP-7K3M-9QXA', payment_method_type: 'us_bank_account', submitted_at: submittedAt }],
    communities: [{ id: 'c1', gl_cutover_date: '2026-08-01' }],
    community_account_roles: [{ community_id: 'c1', role: 'stripe_clearing', account_id: 'a1090' }, { community_id: 'c1', role: 'homeowner_ar', account_id: 'a1300' }],
    chart_of_accounts: [{ id: 'a1090', community_id: 'c1', is_active: true, is_summary: false }, { id: 'a1300', community_id: 'c1', is_active: true, is_summary: false }],
    journal_entries: [], homeowner_transactions: [{ id: 'h1', raw_row_jsonb: { source: 'stripe_payment', payment_id: 'pay-1' } }],
  };
  const calls = [];
  const sb = fakeSupabase(db, {
    post_stripe_tenure_payment: (a) => { calls.push(['post', a]); return { payment_txn_id: 'h1', batch_status: 'draft', applied_cents: 42500, unapplied_cents: 0 }; },
    payment_commit_posting: (a) => { calls.push(['commit', a]); return { homeowner_txn_id: 'h1' }; },
  });
  return { sb, db, calls, store: createPaymentStore({ supabase: sb, log: quiet }) };
}
t('a cleared ACH payment: owner ledger + 209.0063 date = submission (11/30), GL entry = settlement (12/3)', async () => {
  journal.length = 0; interestCalls.length = 0;
  const w = postingWorld({ submittedAt: '2026-11-30T16:00:00Z' });
  const r = await w.store.postPayment('pay-1', { paymentDate: '2026-12-03' });
  assert.strictEqual(r.posting, 'posted');
  assert.deepStrictEqual([r.effective_date, r.gl_date], ['2026-11-30', '2026-12-03']);
  assert.strictEqual(w.calls[0][1].p_payment_date, '2026-11-30', 'the owner-ledger row and its 209.0063 applications are dated the submission date');
  const je = journal[0];
  assert.strictEqual(je.posting_date, '2026-12-03', 'the GL entry follows settlement, so Stripe clearing and the payout tie to the bank');
  const arLine = je.lines.find((l) => l.owner);
  assert.ok(arLine && arLine.owner.homeowner_transaction_id === 'h1', 'the AR side is owner activity committed by the engine with the entry (no direct AR line)');
  assert.strictEqual(arLine.owner.receipt.payment_date, '2026-11-30');
  assert.strictEqual(je.lines.reduce((s, l) => s + l.debit_cents - l.credit_cents, 0), 0, 'balanced, no plug');
  const h = w.db.homeowner_transactions[0];
  assert.deepStrictEqual([h.raw_row_jsonb.effective_date, h.raw_row_jsonb.settled_on, h.raw_row_jsonb.source], ['2026-11-30', '2026-12-03', 'stripe_payment']);
  assert.strictEqual(interestCalls.length, 1, 'a receipt backdated across a month-end goes to the interest-correction path');
});
t('a card (submitted = settled) and a payment before migration 646 post exactly as before', async () => {
  journal.length = 0; interestCalls.length = 0;
  const w = postingWorld({ submittedAt: undefined });
  const r = await w.store.postPayment('pay-1', { paymentDate: '2026-12-03' });
  assert.deepStrictEqual([r.effective_date, journal[0].posting_date, w.calls[0][1].p_payment_date], ['2026-12-03', '2026-12-03', '2026-12-03']);
  assert.strictEqual(interestCalls.length, 0);
});

// ---------------------------------------------------------------- 3. delinquency: submitted before due, clears after -> not late
const ten = { id: 'ten-1', property_id: 'p1', kind: 'owner', start_date: '2026-01-01', end_date: null };
const asmt = { id: 'chg', tenure_id: 'ten-1', property_id: 'p1', transaction_date: '2026-11-01', due_date: '2026-11-01', txn_type: 'charge', charge_category: 'assessment', amount_cents: 42500 };
const policy = { rate_bps: 1000, grace_days: 0 };
t('interest: a payment submitted before the cutoff but not cleared holds the owner (payment_in_transit), never a clean charge', () => {
  const r = I.computeInterest({ rows: [asmt], tenures: [ten], properties: [{ id: 'p1' }], runDate: '2026-12-01', asOfDate: '2026-11-30', settings: { ...policy, exception_flags: ['bankruptcy'] },
    inTransit: [{ tenure_id: 'ten-1', amount_cents: 42500, submitted_at: '2026-11-30T16:00:00Z' }] });
  const it = r.items[0];
  assert.ok(it.flags.some((f) => f.code === 'payment_in_transit'));
  assert.strictEqual(it.exception, true, 'held even where the association lists its own exception flags');
  assert.strictEqual(r.totals.clean_owners, 0);
  const after = I.computeInterest({ rows: [asmt], tenures: [ten], properties: [{ id: 'p1' }], runDate: '2026-12-01', asOfDate: '2026-11-30', settings: policy,
    inTransit: [{ tenure_id: 'ten-1', amount_cents: 42500, submitted_at: '2026-12-01T15:00:00Z' }] });
  assert.ok(!after.items[0].flags.some((f) => f.code === 'payment_in_transit'), 'submitted after the cutoff: no hold');
});
t('interest: once it clears, the receipt dated at submission means nothing was late; a charge already posted is corrected', () => {
  const receipt = { id: 'rcpt', tenure_id: 'ten-1', property_id: 'p1', transaction_date: '2026-11-30', txn_type: 'payment', charge_category: 'payment', amount_cents: -42500 };
  const r = I.computeInterest({ rows: [asmt, receipt], tenures: [ten], properties: [{ id: 'p1' }], runDate: '2026-12-01', asOfDate: '2026-11-30', settings: policy });
  assert.strictEqual(r.totals.interest_cents, 0, 'paid on 11/30 (submission), not 12/3 (settlement): no interest');
  const old = I.computeInterest({ rows: [asmt, { ...receipt, transaction_date: '2026-12-03' }], tenures: [ten], properties: [{ id: 'p1' }], runDate: '2026-12-01', asOfDate: '2026-11-30', settings: policy });
  assert.ok(old.totals.interest_cents > 0, 'the settlement date would have made it late');
  const charged = { id: 'int', tenure_id: 'ten-1', property_id: 'p1', transaction_date: '2026-12-01', txn_type: 'charge', charge_category: 'interest', amount_cents: 354, created_at: '2026-12-01T12:00:00Z' };
  const review = I.reviewPostedInterest({ rows: [asmt, { ...receipt, created_at: '2026-12-03T12:00:00Z' }, charged], tenures: [ten], properties: [{ id: 'p1' }], cutoverDate: '2026-08-01', settings: policy });
  assert.strictEqual(review.length, 1); assert.strictEqual(review[0].correction_cents, -354, 'the existing correction path credits the interest back');
});

// ---------------------------------------------------------------- 4. lifecycle with a recording store
function store0() {
  const pay = { id: 'pay-1', group: 'grp-1', state: 'awaiting_payment', posting: 'not_posted', amount: 42500 };
  const log = { submitted: [], posted: [], reversed: [], routed: [], flags: [] };
  const events = new Map();
  return { pay, log,
    async claimEvent(e) { if (events.get(e.id)) return 'done'; events.set(e.id, 1); return 'process'; },
    async finishEvent() {},
    async recordSubmitted(a) { if (!pay.submitted) pay.submitted = a.submittedAt; log.submitted.push(a.submittedAt); return { action: 'recorded' }; },
    async markProcessing() { if (pay.state === 'awaiting_payment') pay.state = 'processing'; return { action: 'processing', payment_id: pay.id }; },
    async settle() { if (['awaiting_payment', 'processing'].includes(pay.state)) { pay.state = 'settled'; return { action: 'post', payment_id: pay.id }; } return { action: 'done', payment_id: pay.id }; },
    async markFailed({ terminal }) { if (['awaiting_payment', 'processing'].includes(pay.state)) { pay.state = terminal; return { action: terminal, payment_id: pay.id }; } return { action: 'done' }; },
    async postPayment(id, { paymentDate }) { log.posted.push({ id, paymentDate, submitted: pay.submitted }); pay.posting = 'posted'; return { posting: 'posted' }; },
    async findAssessmentByIntent(pi) { return pi === 'pi_1' ? { id: pay.id, group_total_cents: pay.amount } : null; },
    async reversePayment(id, a) { if (pay.posting === 'reversed') return { action: 'already_reversed' }; pay.posting = 'reversed'; log.reversed.push(a.kind); return { action: 'reversed' }; },
    async recoverDisputedFunds() { return { action: 'recovered' }; },
    async flagReview(id, why) { log.flags.push(why); },
    async routeException(ev) { log.routed.push(ev); return { action: 'opened' }; },
  };
}
const pi = (extra = {}) => ({ id: 'pi_1', payment_method_types: ['us_bank_account'], metadata: { product_type: 'assessment_payment', payment_group_id: 'grp-1', payment_flow: 'payment_element' }, ...extra });
const ev = (id, type, obj, created) => ({ id, type, livemode: false, created, data: { object: obj } });
const run = (s, e) => processWebhookEvent(e, { store: s, mode: 'test', log: quiet });

t('ACH: submission recorded at processing (11/30), posting asked for the settlement date (12/3)', async () => {
  const s = store0();
  await run(s, ev('e1', 'payment_intent.processing', pi(), at('2026-11-30T16:00:00Z')));
  assert.strictEqual(s.log.posted.length, 0, 'nothing credited before it clears');
  await run(s, ev('e2', 'payment_intent.succeeded', pi(), at('2026-12-03T15:00:00Z')));
  assert.deepStrictEqual(s.log.posted, [{ id: 'pay-1', paymentDate: '2026-12-03', submitted: '2026-11-30T16:00:00.000Z' }]);
});
t('a returned bank payment is never credited and opens ONE Kat ach_return with its code', async () => {
  const s = store0();
  await run(s, ev('e1', 'payment_intent.processing', pi(), at('2026-11-30T16:00:00Z')));
  const failedPi = pi({ last_payment_error: { code: 'insufficient_funds', message: 'The bank returned the debit (R01).', payment_method: { type: 'us_bank_account' } } });
  await run(s, ev('e2', 'payment_intent.payment_failed', failedPi, at('2026-12-03T15:00:00Z')));
  await run(s, ev('e2', 'payment_intent.payment_failed', failedPi, at('2026-12-03T15:00:00Z')));
  assert.strictEqual(s.pay.state, 'failed'); assert.strictEqual(s.log.posted.length, 0);
  assert.strictEqual(s.log.routed.length, 1);
  assert.deepStrictEqual([s.log.routed[0].kind, s.log.routed[0].code, s.log.routed[0].payment_id], ['ach_return', 'insufficient_funds', 'pay-1']);
});
t('dispute lost: the chargeback reversal is automatic; opened and lost go to Kat, nothing re-credited', async () => {
  const s = store0(); s.pay.state = 'settled'; s.pay.posting = 'posted';
  const du = { id: 'du_1', payment_intent: 'pi_1', charge: 'ch_1', amount: 42500, reason: 'fraudulent', evidence_details: { due_by: at('2026-12-20T23:59:59Z') } };
  await run(s, ev('e1', 'charge.dispute.created', du, at('2026-12-05T15:00:00Z')));
  assert.deepStrictEqual(s.log.reversed, ['chargeback']);
  await run(s, ev('e2', 'charge.dispute.closed', { ...du, status: 'lost' }, at('2026-12-25T15:00:00Z')));
  assert.deepStrictEqual(s.log.routed.map((r) => `${r.kind}:${r.phase}`), ['dispute:opened', 'dispute:lost']);
  assert.strictEqual(s.log.routed[0].due_by, at('2026-12-20T23:59:59Z'));
  assert.strictEqual(s.log.posted.length, 0);
});
t('dispute won: Kat gets the re-credit on the dispute objective (no longer ownerless)', async () => {
  const s = store0(); s.pay.state = 'settled'; s.pay.posting = 'reversed';
  await run(s, ev('e3', 'charge.dispute.closed', { id: 'du_1', payment_intent: 'pi_1', amount: 42500, status: 'won' }, at('2026-12-25T15:00:00Z')));
  assert.deepStrictEqual(s.log.routed.map((r) => `${r.kind}:${r.phase}:${r.dispute_id}`), ['dispute:won:du_1']);
});
t('payouts: one that does not tie (or fails) needs Kat; one that ties does not', () => {
  assert.strictEqual(payoutProblem('payout.paid', { id: 'po_1' }, { action: 'staged', ties: true, unresolved: 0, components: 3 }), null);
  assert.match(payoutProblem('payout.paid', { id: 'po_1' }, { action: 'staged', ties: false, net_cents: 100, payout_amount_cents: 90, unresolved: 1, components: 3 }), /net 100 cents but the payout is 90/);
  assert.match(payoutProblem('payout.failed', { id: 'po_1', failure_code: 'account_closed' }, { action: 'failed', rows: 2 }), /account_closed/);
  assert.deepStrictEqual(PX.payoutExceptionsFromRec([{ code: 'stripe_payout_not_matched', payout_id: 'po_9', amount_cents: 5, text: 'no deposit' }, { code: 'stripe_clearing_position' }]).map((e) => e.payout_id), ['po_9']);
});

// ---------------------------------------------------------------- 5. one objective per event
t('Kat objective dedupe: one per event, replays attach nothing, a dispute close attaches (and reopens) the same item', async () => {
  const db = { payments: [{ id: 'pay-1', community_id: 'c1', property_id: 'p1', confirmation_number: 'BP-1', amount_cents: 42500, trusted_account_number: '1004' }],
    properties: [{ id: 'p1', street_address: '4707 Lakes of Pine Forest Ct' }], objectives: [], objective_events: [] };
  const sb = fakeSupabase(db);
  const now = new Date('2026-12-05T15:00:00Z');
  const a = await PX.routePaymentException(sb, { kind: 'ach_return', ref: 'pi_1', payment_id: 'pay-1', reason: 'R01', code: 'insufficient_funds' }, { now });
  const b = await PX.routePaymentException(sb, { kind: 'ach_return', ref: 'pi_1', payment_id: 'pay-1', reason: 'R01' }, { now });
  assert.deepStrictEqual([a.action, b.action, a.objective_id === b.objective_id], ['opened', 'exists', true]);
  const o = db.objectives[0];
  assert.deepStrictEqual([o.owner_persona, o.accountable_persona, o.subject_key, o.community_id, o.resident_property_id], ['kat', 'amanda', 'kat_payment:ach_return:pi_1', 'c1', 'p1']);
  assert.ok(o.next_action_due && o.next_action.includes('BP-1') && o.next_action.includes('4707 Lakes of Pine Forest Ct'));
  const d1 = await PX.routePaymentException(sb, { kind: 'dispute', phase: 'opened', dispute_id: 'du_1', ref: 'du_1', payment_id: 'pay-1', due_by: at('2026-12-20T23:59:59Z') }, { now });
  assert.ok(db.objectives.find((x) => x.id === d1.objective_id).next_action_due < '2026-12-20T23:59:59Z', 'due before Stripe\'s evidence deadline');
  db.objectives.find((x) => x.id === d1.objective_id).status = 'resolved';
  const d2 = await PX.routePaymentException(sb, { kind: 'dispute', phase: 'won', dispute_id: 'du_1', ref: 'du_1', payment_id: 'pay-1' }, { now });
  const d3 = await PX.routePaymentException(sb, { kind: 'dispute', phase: 'won', dispute_id: 'du_1', ref: 'du_1', payment_id: 'pay-1' }, { now });
  assert.deepStrictEqual([d2.action, d2.reopened, d3.action, d2.objective_id === d1.objective_id], ['attached', true, 'exists', true]);
  const dobj = db.objectives.find((x) => x.id === d1.objective_id);
  assert.strictEqual(dobj.status, 'open'); assert.match(dobj.next_action, /re-credit the homeowner/i); assert.match(dobj.next_action, /disbursement/i);
  assert.strictEqual(db.objectives.length, 2, 'two events, two objectives');
  // Amanda's oversight: an overdue Kat payment exception is raised to her.
  const conds = conditionsOf({ ...dobj, next_action_due: '2026-12-01T00:00:00Z' }, { now: '2026-12-06T00:00:00Z', oneBusinessDayAgo: '2026-12-04T00:00:00Z' });
  assert.deepStrictEqual(conds.map((c) => c.cond), ['overdue']);
});

// ---------------------------------------------------------------- homeowner payment-problem reports (terms 6.1-6.4)
t('report classifier: errors are reports; a balance question is not; card and bank numbers are masked', () => {
  assert.strictEqual(PX.paymentProblemType('You charged me twice for the January assessment'), 'duplicate');
  assert.strictEqual(PX.paymentProblemType('I never authorized this payment'), 'unauthorized');
  assert.strictEqual(PX.paymentProblemType('I was overcharged on my HOA payment'), 'incorrect_amount');
  assert.strictEqual(PX.paymentProblemType('My payment was not applied to my account'), 'misapplied');
  assert.strictEqual(PX.paymentProblemType('What is my balance and when is it due?'), null);
  const m = PX.maskAccountNumbers('card 4242 4242 4242 4242, routing 110000000 acct 000123456789, paid $354.00 on 11/30');
  assert.ok(!/4242 4242 4242 4242|000123456789/.test(m) && /ending 4242/.test(m) && /ending 6789/.test(m) && /\$354\.00/.test(m) && /110000000/.test(m));
});

t('homeowner email report: ONE Kat objective per message, payment linked by confirmation number, 10 business days, overdue to Amanda', async () => {
  const db = { payments: [{ id: 'pay-9', community_id: 'c1', property_id: 'p1', confirmation_number: 'BP-AB12-CD34', amount_cents: 35400, fee_type: 'assessment' }],
    properties: [{ id: 'p1', street_address: '1 Test Ct' }], objectives: [], objective_events: [] };
  const sb = fakeSupabase(db);
  const args = { email_id: 'em-1', subject: 'Charged twice', body: 'Hi, I was charged twice for BP-AB12-CD34. Card 4111 1111 1111 1111.', community_id: 'c1', property_id: 'p1', contact_id: 'k1', sender_email: 'owner@example.com' };
  const a = await PX.routeEmailReport(sb, args);
  const b = await PX.routeEmailReport(sb, args);
  assert.deepStrictEqual([a.action, b.action, db.objectives.length], ['opened', 'exists', 1]);
  const o = db.objectives[0];
  assert.deepStrictEqual([o.owner_persona, o.accountable_persona, o.subject_key, o.subject_refs.payment_id, o.subject_refs.problem_type, o.resident_email],
    ['kat', 'amanda', 'kat_payment:homeowner_report:email:em-1', 'pay-9', 'duplicate', 'owner@example.com']);
  assert.ok(!o.next_action.includes('4111 1111 1111 1111'), 'no card number in the objective');
  assert.ok(o.next_action_due, 'response deadline set');
  const n = await PX.routeEmailReport(sb, { ...args, email_id: 'em-2', subject: 'Question', body: 'When is my assessment due?' });
  assert.strictEqual(n.action, 'not_a_report');
  const conds = conditionsOf({ ...o, next_action_due: '2026-12-01T00:00:00Z' }, { now: '2026-12-06T00:00:00Z', oneBusinessDayAgo: '2026-12-04T00:00:00Z' });
  assert.deepStrictEqual(conds.map((c) => c.cond), ['overdue']);
});

t('portal report route: payments-on lot only, own payment only, one objective, acknowledgment emailed once, no mimic', async () => {
  const express = require('express');
  const sent = [];
  require.cache[require.resolve('../lib/notifications/email')] = { exports: { sendEmail: async (m) => { sent.push(m); return { ok: true, vendor_message_id: 'msg-1' }; } } };
  const db = { payments: [
      { id: 'pay-own', property_id: 'p1', portal_user_id: 'u1', product_type: 'assessment_payment', fee_type: 'assessment', initiated_by: 'homeowner', confirmation_number: 'BP-AAAA-BBBB', amount_cents: 35400 },
      { id: 'pay-other', property_id: 'p1', portal_user_id: 'u2', product_type: 'assessment_payment', fee_type: 'assessment', initiated_by: 'homeowner', confirmation_number: 'BP-CCCC-DDDD', amount_cents: 35400 }],
    properties: [{ id: 'p1', street_address: '1 Test Ct' }], objectives: [], objective_events: [], interactions: [] };
  const sb = fakeSupabase(db);
  let payments = true; let mimic = null;
  const app = express(); const router = express.Router();
  require('../api/portal_account').mountAccountRoutes(router, { supabase: sb,
    assertOwnerLikeRole: async () => ({ user: { id: 'u1', role: 'homeowner', email: 'owner@example.com', contact_id: 'k1' }, mimic }),
    resolveScopedProperty: async () => ({ property: { id: 'p1', community_id: 'c1', street_address: '1 Test Ct' }, allProperties: [] }),
    applyConnectedAccountCheck: async () => {}, noActivityZeroBalance: () => false });
  require.cache[require.resolve('../lib/portal/financial_access')] = { exports: { financialAccessFor: async () => ({ balance: true, payments, reason: payments ? null : 'payments_off' }) } };
  app.use('/api/portal', router);
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}/api/portal/account/payment-problem?property_id=p1`;
  const post = (body) => fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, j: await r.json() }));
  try {
    const good = { payment_id: 'pay-own', problem_type: 'duplicate', description: 'I see two charges of $354 on 11/30, card 4242424242424242.' };
    assert.strictEqual((await post({ ...good, payment_id: 'pay-other' })).status, 404, 'someone else\'s payment is not reportable');
    assert.strictEqual((await post({ ...good, problem_type: 'nope' })).status, 400);
    assert.strictEqual((await post({ ...good, description: 'bad' })).status, 400);
    const r1 = await post(good); const r2 = await post(good);
    assert.deepStrictEqual([r1.status, r1.j.already_reported, r1.j.acknowledgment, r2.j.already_reported], [200, false, 'emailed', true]);
    assert.strictEqual(db.objectives.length, 1); assert.strictEqual(sent.length, 1, 'one acknowledgment');
    const o = db.objectives[0];
    assert.deepStrictEqual([o.owner_persona, o.subject_refs.payment_id, o.subject_refs.channel], ['kat', 'pay-own', 'portal']);
    assert.ok(!o.next_action.includes('4242424242424242'));
    assert.ok(!/—/.test(sent[0].text) && sent[0].to === 'owner@example.com' && /do not send full card numbers, bank account credentials or passwords/.test(sent[0].text));
    assert.ok(/We will follow up as appropriate./.test(sent[0].text) && /notify your bank or card issuer/.test(sent[0].text) && !/let you know what we find|what we found/i.test(sent[0].text), 'terms 6.4: no promise to communicate results');
    assert.strictEqual(db.interactions.length, 1);
    mimic = { staff_email: 'staff@example.com' };
    assert.strictEqual((await post({ ...good, problem_type: 'other' })).status, 403, 'staff viewing as the homeowner cannot file');
    mimic = null; payments = false;
    assert.strictEqual((await post({ ...good, problem_type: 'other' })).status, 403, 'launch hold: nothing where payments are off');
  } finally { srv.close(); delete require.cache[require.resolve('../lib/notifications/email')]; delete require.cache[require.resolve('../lib/portal/financial_access')]; }
});

(async () => {
  await Promise.all(results);
  console.log(failed ? `\n${failed} FAILED` : '\nall payment effective-date checks passed');
  process.exitCode = failed ? 1 : 0;
})();
