// Kat's portfolio interest review and owner instructions (Ed 2026-12-02). Synthetic data only.
const assert = require('assert');
const IR = require('../lib/accounting/interest_review');
const OI = require('../lib/team/owner_instructions');
let pass = 0, fail = 0; const q = [];
const t = (n, f) => q.push([n, f]);

t('scope: WV, LOPF, CG, SCR, QR, AM; never Eaglewood (1003) or the demo (1002)', () => {
  assert.deepStrictEqual([...IR.ASSOCIATIONS].sort(), ['1001', '1004', '1005', '1006', '1007', '1008']);
});
t('rates and grace: Ed decision governs; a configured difference is not prepared; document conflicts are flagged', () => {
  assert.ok(IR.policyCheck('1004', { rate_bps: 1000, grace_days: 0 }).ok, 'LOPF 10% / 0');
  assert.ok(!IR.policyCheck('1004', { rate_bps: 1000, grace_days: 30 }).ok, 'LOPF with 30-day grace differs from Ed');
  assert.ok(IR.policyCheck('1005', { rate_bps: 1000, grace_days: 30 }).ok && /12%/.test(IR.policyCheck('1005', { rate_bps: 1000, grace_days: 30 }).conflict), 'QR 10% follows Ed; the 12% amendment is flagged');
  assert.ok(!IR.policyCheck('1005', { rate_bps: 1200, grace_days: 30 }).ok);
  for (const c of ['1008', '1001', '1006']) assert.ok(IR.policyCheck(c, { rate_bps: 1000, grace_days: 30 }).ok, c);
  assert.ok(!IR.policyCheck('1007', null).ok, 'AM has no policy row: nothing calculated');
});
t('analysis: posted, missing (clean and held) by month from the engine', () => {
  const S = { rate_bps: 1200, grace_days: 30, calc_cutoff: 'prior_month_end' };
  const inp = { community: { gl_cutover_date: '2026-08-01' }, tenures: [{ id: 't', property_id: 'p', kind: 'owner', start_date: '2020-01-01' }, { id: 'u', property_id: 'q', kind: 'owner', start_date: '2020-01-01' }],
    properties: [{ id: 'p', street_address: '1 A' }, { id: 'q', street_address: '2 B' }], collections: [{ property_id: 'q', collection_status: 'bankruptcy' }], enforcement: [], plans: [],
    rows: [{ id: 'a', tenure_id: 't', property_id: 'p', transaction_date: '2026-07-31', txn_type: 'balance_brought_forward', charge_category: 'assessment', amount_cents: 100000 },
      { id: 'b', tenure_id: 'u', property_id: 'q', transaction_date: '2026-07-31', txn_type: 'balance_brought_forward', charge_category: 'assessment', amount_cents: 100000 },
      { id: 'c', tenure_id: 't', property_id: 'p', transaction_date: '2026-08-01', txn_type: 'charge', charge_category: 'interest', amount_cents: 1000 }] };
  const a = IR.analyze(inp, S, ['2026-08', '2026-09']);
  assert.strictEqual(a.byMonth['2026-08'].posted_cents, 1000);
  assert.strictEqual(a.byMonth['2026-08'].missing_clean, 0, 'August is charged for the clean owner');
  assert.deepStrictEqual([a.byMonth['2026-09'].missing_clean, a.byMonth['2026-09'].missing_clean_cents], [1, 1000]);
  assert.ok(a.byMonth['2026-09'].held === 1 && a.byMonth['2026-09'].held_reasons.includes('bankruptcy'));
  assert.strictEqual(IR.monthsThrough('2026-08', '2026-12').length, 5);
});
t('report text: rates table first, one line per association, the list for Ed', () => {
  const txt = IR.reportText({ associations: [{ association: 'Example', policy: IR.policyCheck('1005', { rate_bps: 1000, grace_days: 30 }), posted_cents: 100, missing_cents: 200, held_cents: 0, runs: [{ run_date: '2026-12-01', run_id: 'abcdef12-x' }], catch_up: { run_id: '12345678-y', interest_cents: 50 }, exceptions: [], expected_completion: 'on your approval' }], ed_list: ['Example: the November statement'] });
  assert.ok(/^Rates and grace/.test(txt) && /CONFLICT/.test(txt) && /catch-up 12345678/.test(txt) && /Needed from Ed/.test(txt));
});
t('owner instructions: nothing pending, nothing done (one read, no lease taken)', async () => {
  let leased = false;
  const sb = { from: () => { const b = { select: () => b, like: () => b, or: () => b, in: () => b, order: () => b, limit: async () => ({ data: [], error: null }) }; return b; }, rpc: async () => { leased = true; return { data: true }; } };
  const r = await OI.runPending(sb);
  assert.deepStrictEqual(r, { pending: 0 }); assert.strictEqual(leased, false);
  assert.ok(OI.ACTIONS.charge_correction && OI.ACTIONS.portfolio_interest_review);
});
t('balance cutoff is readiness only: the review never requests or builds a statement run', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '../lib/accounting/interest_review.js'), 'utf8');
  assert.ok(!/requestRun|executeRun|statement_runs'\)\.insert/.test(src));
});

t('gaps: a missing statement on a receiving account whose receipts come from statements is a payment-information gap; the owner-month rule never presents an owner who could have an unrecorded payment', () => {
  const g = IR.classifyGaps({ receiptSources: { bank_reconciliation_receipt: 10, check_receipt: 5 }, receivingAccounts: [{ id: 'op' }], missingStatements: [{ bank_account_id: 'op', month: '2026-11' }, { bank_account_id: 'rsv', month: '2026-11' }], unidentified: [] });
  assert.deepStrictEqual([g.payment_information.length, g.reconciliation_only.length], [1, 1]);
  assert.strictEqual(g.owner_month_rule.qualifies, false);
  const indep = IR.classifyGaps({ receiptSources: { check_receipt: 5, vantaca_pay_payout_contents: 3 }, receivingAccounts: [{ id: 'op' }], missingStatements: [{ bank_account_id: 'op', month: '2026-11' }], unidentified: [] });
  assert.strictEqual(indep.owner_month_rule.qualifies, true, 'all receipts from independent sources: reconciliation-only');
  assert.strictEqual(IR.classifyGaps({ receiptSources: { check_receipt: 5 }, receivingAccounts: [], missingStatements: [], unidentified: [{ reference: 'JE-1', date: '2026-08-13', amount_cents: 5000 }] }).owner_month_rule.qualifies, false, 'an unapplied receipt could be anyone');
  assert.strictEqual(IR.classifyGaps({ receiptSources: {}, receivingAccounts: [], missingStatements: [], unidentified: [], noReceiptsSince: '2026-08-01' }).owner_month_rule.qualifies, false, 'no receipts recorded at all');
});

(async () => { for (const [n, f] of q) { try { await f(); pass++; console.log(`  ok   ${n}`); } catch (e) { fail++; console.log(`  FAIL ${n}\n    ${e.message}`); } } console.log(`\n${pass} passed, ${fail} failed`); if (fail) process.exit(1); })();
