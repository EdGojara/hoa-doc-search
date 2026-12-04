// Ed 2026-12-04: Kat's balance cutoff and Amanda's sweep account for every homeowner payment record.
// (1) payment reports (Vantaca Pay, iRemit, ZIP bundles) left unprocessed hold the association they belong to;
// (2) homeowner-channel deposits nothing on the books explains hold it; one unidentified payment recorded to 2420 does not;
// (3) Amanda's watch raises unprocessed reports, missing iRemit / Vantaca Pay reports and missing statements, once each.
// Fictional data only.
'use strict';
const assert = require('assert');
const PI = require('../lib/accounting/payment_intake_check');
const BC = require('../lib/accounting/balance_cutoff');
const W = require('../lib/team/payment_intake_watch');

// ---- file classification
let r = PI.paymentReportOf('CG_VANTACA PAY_11272026-12042026.pdf');
assert.deepStrictEqual(r, { kind: 'vantaca_pay', assoc: 'CG', period_start: '2026-11-27', period_end: '2026-12-04' });
assert.strictEqual(PI.paymentReportOf('LOPF_VANTACA PAY_ 11272026-12042026.pdf').assoc, 'LOPF');
assert.strictEqual(PI.paymentReportOf('Lockbox_HOU_20261201_NFB.txt').date, '2026-12-01');
assert.strictEqual(PI.paymentReportOf('BEDROCK ECHECKDetail1202.pdf', '2026-12-04T16:00:00Z').date, '2026-12-02');
assert.strictEqual(PI.paymentReportOf('123456789.ZIP').kind, 'bundle');
assert.strictEqual(PI.paymentReportOf('image.png'), null);
assert.strictEqual(PI.paymentReportOf('Statement - 1234.pdf'), null);

const CG = { name: 'Canyon Gate at Cinco Ranch', lockbox: true };
const WV = { name: 'Waterview Estates', lockbox: true };
const QR = { name: 'Quail Ridge', lockbox: false };
const vp = { id: 'e1', received_at: '2026-12-04T16:32:00Z', triage_status: 'new', files: ['CG_VANTACA PAY_11272026-12042026.pdf', 'WV_VANTACA PAY_11272026-12042026.pdf', 'image.png'] };
const zip = { id: 'e2', received_at: '2026-12-04T16:03:00Z', triage_status: 'new', files: ['9999.ZIP'] };
const lb = { id: 'e3', received_at: '2026-12-04T16:03:00Z', triage_status: 'needs_review', files: ['Lockbox_HOU_20261203_NFB.txt'] };

// a Vantaca Pay report holds only its own association, and only when its period starts on or before the cutoff
let items = PI.reportItems({ cutoff_date: '2026-12-02', community: CG, emails: [vp] });
assert.strictEqual(items.length, 1); assert.strictEqual(items[0].code, 'payment_report_unprocessed'); assert.deepStrictEqual(items[0].files, ['CG_VANTACA PAY_11272026-12042026.pdf']);
assert.strictEqual(PI.reportItems({ cutoff_date: '2026-12-02', community: QR, emails: [vp] }).length, 0);
assert.strictEqual(PI.reportItems({ cutoff_date: '2026-11-26', community: CG, emails: [vp] }).length, 0, 'period after the cutoff');
// an iRemit file holds lockbox associations for payments dated on or before the cutoff; a ZIP holds every association
assert.strictEqual(PI.reportItems({ cutoff_date: '2026-12-03', community: WV, emails: [lb] }).length, 1);
assert.strictEqual(PI.reportItems({ cutoff_date: '2026-12-02', community: WV, emails: [lb] }).length, 0);
assert.strictEqual(PI.reportItems({ cutoff_date: '2026-12-03', community: QR, emails: [lb] }).length, 0, 'not a lockbox association');
assert.strictEqual(PI.reportItems({ cutoff_date: '2026-12-02', community: QR, emails: [zip] }).length, 1);
// processed: handled, or the intake's own done marker
assert.strictEqual(PI.reportItems({ cutoff_date: '2026-12-02', community: CG, emails: [{ ...vp, triage_status: 'handled' }] }).length, 0);
assert.strictEqual(PI.reportItems({ cutoff_date: '2026-12-02', community: CG, emails: [{ ...vp, extracted: { payment_report_intake: { status: 'done' } } }] }).length, 0);
assert.strictEqual(PI.reportItems({ cutoff_date: '2026-12-02', community: CG, emails: [{ ...vp, triage_status: 'linked' }] }).length, 1, 'linked is not processed');

// ---- deposits
const line = (id, d, cents, desc) => ({ id, posting_date: d, amount_cents: cents, description: desc });
const rc = (id, d, cents, text = 'Payment') => ({ id, date: d, amount_cents: cents, text });
// a Vantaca Pay payout explained by its payout detail (one payout date's net)
let dep = PI.depositItems({ cutoff_date: '2026-12-02', lines: [line('b1', '2026-11-10', 15000, 'Vantaca - Payout Vantaca - ST-X')], payouts: [{ payout_date: '2026-11-09', amount_cents: 10000 }, { payout_date: '2026-11-09', amount_cents: 5000 }] });
assert.strictEqual(dep.length, 0);
// no detail and no receipts: open
dep = PI.depositItems({ cutoff_date: '2026-12-02', lines: [line('b1', '2026-11-10', 15000, 'Vantaca - Payout Vantaca - ST-X')] });
assert.strictEqual(dep.length, 1); assert.strictEqual(dep[0].code, 'deposit_unposted'); assert.ok(/no payout detail/.test(dep[0].text));
// a ProPay transfer explained by posted receipts in its window
dep = PI.depositItems({ cutoff_date: '2026-12-02', lines: [line('b2', '2026-11-17', 66500, 'PROPAY TRANSFER XXXXX0001')], receipts: [rc('r1', '2026-11-14', 61500), rc('r2', '2026-11-15', 5000)] });
assert.strictEqual(dep.length, 0);
// receipts outside the window do not explain it
dep = PI.depositItems({ cutoff_date: '2026-12-02', lines: [line('b2', '2026-11-17', 66500, 'PROPAY TRANSFER XXXXX0001')], receipts: [rc('r1', '2026-11-01', 61500), rc('r2', '2026-11-15', 5000)] });
assert.strictEqual(dep.length, 1);
// one receipt cannot explain two deposits
dep = PI.depositItems({ cutoff_date: '2026-12-02', lines: [line('b3', '2026-11-04', 1000, 'LOCKBOX DEPOSIT'), line('b4', '2026-11-05', 1000, 'LOCKBOX DEPOSIT')], receipts: [rc('r3', '2026-11-03', 1000)] });
assert.strictEqual(dep.length, 1); assert.strictEqual(dep[0].bank_transaction_id, 'b4');
// a single unidentified payment recorded to 2420 explains its deposit: the association is not held for it
dep = PI.depositItems({ cutoff_date: '2026-12-02', lines: [line('b5', '2026-11-24', 5500, 'PROPAY TRANSFER XXXXX0002')], receipts: [rc('hri:u1', '2026-11-22', 5500, 'unidentified iremit')] });
assert.strictEqual(dep.length, 0);
// after the cutoff, and non-channel credits (remote deposits, Stripe, transfers): not this check's
dep = PI.depositItems({ cutoff_date: '2026-11-30', lines: [line('b6', '2026-12-01', 500, 'PROPAY TRANSFER'), line('b7', '2026-11-20', 500, 'REMOTE DEPOSIT'), line('b8', '2026-11-20', 500, 'STRIPE PAYOUT')] });
assert.strictEqual(dep.length, 0);

// ---- the cutoff evaluation
const intake = { community: CG, reportEmails: [vp], deposits: { lines: [line('b1', '2026-11-10', 15000, 'Vantaca - Payout')], payouts: [], receipts: [] } };
let ev = BC.evaluate({ cutoff_date: '2026-12-02', intake });
assert.strictEqual(ev.state, 'not_ready');
assert.deepStrictEqual(ev.open_items.map((i) => i.code).sort(), ['deposit_unposted', 'payment_report_unprocessed']);
ev = BC.evaluate({ cutoff_date: '2026-12-02', intake: { community: CG, reportEmails: [{ ...vp, triage_status: 'handled' }], deposits: { lines: [], payouts: [], receipts: [] } } });
assert.strictEqual(ev.state, 'confirmed');
assert.strictEqual(BC.evaluate({ cutoff_date: '2026-12-02' }).state, 'confirmed', 'no intake facts: unchanged');

// ---- Amanda's watch
const BD = require('../lib/team/business_days');
const now = '2026-12-08T20:00:00Z';   // Tuesday
let conds = W.conditions({ now, reportEmails: [vp, { ...zip, received_at: '2026-12-08T19:30:00Z' }] }, BD);
assert.deepStrictEqual(conds.map((c) => c.cond), ['report'], 'a report under 2 hours old waits');
assert.ok(conds[0].key === 'kat_payment_intake:report:e1');
conds = W.conditions({ now, iremitDates: ['2026-12-01', '2026-12-02', '2026-12-03'] }, BD);
assert.deepStrictEqual(conds.map((c) => c.key), ['kat_payment_intake:iremit:2026-12-04'], '12/4 is due by end of 12/7; 12/7 not yet');
conds = W.conditions({ now, vantacaPay: [{ community_id: 'c1', name: 'Example', latest_report: '2026-12-04T16:00:00Z', latest_detail: null }, { community_id: 'c2', name: 'Sample', latest_report: null, latest_detail: '2026-10-15T00:00:00Z' }] }, BD);
assert.deepStrictEqual(conds.map((c) => c.key), ['kat_payment_intake:vantaca_pay:c2']);
// statements: by the 5th business day of December (12/7) November is expected
conds = W.conditions({ now, accounts: [{ id: 'a1', community_id: 'c1', label: 'Example Operating ...0001', latest_period_end: '2026-11-30' }, { id: 'a2', community_id: 'c2', label: 'Sample Operating ...0002', latest_period_end: '2026-05-31' }] }, BD);
assert.deepStrictEqual(conds.map((c) => c.key), ['kat_payment_intake:statement:a2:2026-11']);
assert.ok(/latest statement ends 2026-05-31/.test(conds[0].detail));
conds = W.conditions({ now, accounts: [{ id: 'a3', community_id: 'c3', label: 'x', latest_period_end: '2026-11-27' }] }, BD);
assert.strictEqual(conds.length, 0, 'a statement ending on the last business day covers the month');
conds = W.conditions({ now: '2026-12-03T20:00:00Z', accounts: [{ id: 'a1', community_id: 'c1', label: 'x', latest_period_end: '2026-10-31' }] }, BD);
assert.strictEqual(conds.length, 0, 'before the 5th business day October is the month expected');

// watch: opens once, attaches on re-run, resolves what cleared (fake objectives store)
(async () => {
  const store = new Map(); let seq = 0; const updates = [];
  const request = { attachOrOpen: async (_s, { subjectKey }) => { if (store.has(subjectKey)) return { obj: { id: store.get(subjectKey), created: false } }; const id = `o${++seq}`; store.set(subjectKey, id); return { obj: { id, created: true } }; } };
  const supa = { from: () => { const q = { _upd: null, select() { return q; }, like() { return q; }, in() { return q; }, limit() { return Promise.resolve({ data: [...store.entries()].map(([k, id]) => ({ id, subject_key: k })), error: null }); }, update(x) { q._upd = x; return q; }, eq(_c, id) { updates.push({ id, ...q._upd }); return Promise.resolve({ error: null }); } }; return q; } };
  const facts = { reportEmails: [vp], iremitDates: ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'], vantacaPay: [], accounts: [] };
  let o = await W.watch(supa, { now, deps: { request, facts } });
  assert.strictEqual(o.opened, 1); assert.strictEqual(o.resolved, 0);
  o = await W.watch(supa, { now, deps: { request, facts } });
  assert.strictEqual(o.opened, 0); assert.strictEqual(o.attached, 1, 'a re-run attaches, never duplicates');
  o = await W.watch(supa, { now, deps: { request, facts: { ...facts, reportEmails: [{ ...vp, triage_status: 'handled' }] } } });
  assert.strictEqual(o.resolved, 1, 'processed: resolved with the evidence');
  assert.ok(updates.some((u) => u.status === 'resolved' && /cleared/.test(u.closed_reason)));
  console.log('test_payment_intake_check: ok');
})().catch((e) => { console.error(e); process.exit(1); });
