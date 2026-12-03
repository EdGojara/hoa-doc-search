// Policy fee corrections (Ed 2026-12-03): "Extend Kat's existing accounting correction authority to include documented
// policy-based fee corrections. These are corrections of improperly assessed charges, not discretionary waivers."
// The gate (lib/accounting/policy_fee_corrections.gate) and the class rules (lib/authorization/standing_rules).
// Synthetic facts only.
const assert = require('assert');
const PFC = require('../lib/accounting/policy_fee_corrections');
const RULES = require('../lib/authorization/standing_rules');

let failed = 0;
const t = (name, fn) => { try { fn(); console.log(`  ok  ${name}`); } catch (e) { failed++; console.error(`  FAIL ${name}: ${e.message}`); } };

const QUOTE = 'The Association may levy a charge of $25 for any check returned to the Association marked "not sufficient funds" or the equivalent.';
const DOC_TEXT = `Assessment Collection Policy. 1-D. Late charges apply after thirty days. 1-E. ${QUOTE} 1-F. Waivers require a majority of the Board.`;

function facts(over = {}) {
  const base = {
    claim: { section: '1-E', quote: QUOTE },
    posting_date: '2026-12-03',
    community: { id: 'C1', name: 'Synthetic Estates' },
    lot: { ok: true, identity: { property_id: 'P1', account_number: '1001', address: '1 Test Lane', association: 'Synthetic Estates' } },
    original: { id: 'T1', community_id: 'C1', property_id: 'P1', txn_type: 'charge', amount_cents: 3500, charge_category: 'nsf_fee', transaction_date: '2026-11-17' },
    originalJe: { id: 'J1', reference: 'JE-2026-00001', status: 'posted' },
    originalLines: [{ account_number: '1300', debit_cents: 3500, credit_cents: 0 }, { account_number: '2300', debit_cents: 0, credit_cents: 3500 }],
    logReady: true, priorCorrections: [],
    document: { id: 'D1', community_id: 'C1', category: 'resolutions_and_policies', status: 'current', title: 'Assessment Collection Policy' },
    documentText: DOC_TEXT,
    ledger: [
      { id: 'PAY', transaction_date: '2026-10-20', txn_type: 'payment', amount_cents: -45000, charge_category: 'payment', description: 'Payment Chk #2334' },
      { id: 'REV', transaction_date: '2026-11-17', txn_type: 'charge', amount_cents: 45000, charge_category: 'payment_reversal', description: 'NSF on Chk #2334' },
      { id: 'T1', transaction_date: '2026-11-17', txn_type: 'charge', amount_cents: 3500, charge_category: 'nsf_fee', description: 'NSF fee' },
    ],
    period: { ok: true },
  };
  const f = { ...base, ...over };
  if (over.claim) f.claim = { ...base.claim, ...over.claim };
  return f;
}
const has = (g, re) => g.problems.some((p) => re.test(p));

console.log('policy fee correction gate');
t('a supported correction passes; the amount is computed (35 - 25 = 10)', () => {
  const g = PFC.gate(facts());
  assert.ok(g.ok, g.problems.join(' | '));
  assert.strictEqual(g.computed.correction_cents, 1000);
  assert.strictEqual(g.computed.cap_cents, 2500);
  assert.strictEqual(g.computed.instrument, 'check');
  assert.strictEqual(g.computed.offset_account, '2300');
  const it = PFC.itemFor(g.computed, {});
  assert.strictEqual(it.id, 'pfc-T1');
  assert.deepStrictEqual(it.lines.map((l) => [l.account_number, l.debit_cents, l.credit_cents]), [['2300', 1000, 0], ['1300', 0, 1000]]);
  assert.ok(/not a waiver/i.test(it.evidence.basis));
});
t('a typed amount that differs from the computed correction is refused', () => {
  assert.ok(has(PFC.gate(facts({ claim: { correction_cents: 3500 } })), /must be the computed \$10\.00/));
});
t('an ACH return under a check-only provision is refused', () => {
  const ledger = [
    { id: 'PAY', transaction_date: '2026-10-20', txn_type: 'payment', amount_cents: -45000, charge_category: 'payment', description: 'eCheck (VP) 8770 - Recurring Payment' },
    { id: 'REV', transaction_date: '2026-11-17', txn_type: 'charge', amount_cents: 45000, charge_category: 'payment_reversal', description: 'Payment returned: insufficient funds' },
  ];
  const g = PFC.gate(facts({ ledger }));
  assert.ok(!g.ok); assert.ok(has(g, /ACH payment; the cited provision covers checks only/), g.problems.join(' | '));
});
t('an unknown instrument is refused (never assumed)', () => {
  const ledger = [{ id: 'REV', transaction_date: '2026-11-17', txn_type: 'charge', amount_cents: 45000, charge_category: 'payment_reversal', description: 'Payment returned' }];
  assert.ok(has(PFC.gate(facts({ ledger })), /does not show whether the returned payment was a paper check or an ACH/));
});
t('a closed accounting period is refused', () => {
  assert.ok(has(PFC.gate(facts({ period: { ok: false, text: '2026-12-03 is in a closed period' } })), /accounting period: .*closed/));
});
t('a missing policy document is refused', () => {
  assert.ok(has(PFC.gate(facts({ document: null, documentText: '' })), /policy document was not found/));
});
t('a quote that is not in the document is refused', () => {
  assert.ok(has(PFC.gate(facts({ claim: { quote: 'The Association may levy a charge of $15 for any check returned for any reason at all.' } })), /does not appear verbatim/));
});
t('another association\'s document is refused', () => {
  assert.ok(has(PFC.gate(facts({ document: { id: 'D2', community_id: 'C2', category: 'resolutions_and_policies', status: 'current', title: 'Other' } })), /another association/));
});
t('the wrong lot is refused', () => {
  assert.ok(has(PFC.gate(facts({ lot: { ok: true, identity: { property_id: 'P9', account_number: '1009', address: '9 Other' } } })), /not on this lot/));
  assert.ok(has(PFC.gate(facts({ lot: { ok: false, error: 'account number does not match' } })), /lot identity/));
});
t('a charge at or below the policy amount has nothing to correct', () => {
  const g = PFC.gate(facts({ original: { ...facts().original, amount_cents: 2500 }, originalLines: [{ account_number: '1300', debit_cents: 2500, credit_cents: 0 }, { account_number: '2300', debit_cents: 0, credit_cents: 2500 }] }));
  assert.ok(has(g, /does not exceed/));
});
t('a charge already corrected is refused (once only)', () => {
  assert.ok(has(PFC.gate(facts({ priorCorrections: [{ id: 'X', correcting_je_id: 'J9', correcting_reference: 'JE-9' }] })), /already corrected/));
});
t('before migration 649 nothing posts', () => {
  assert.ok(has(PFC.gate(facts({ logReady: false })), /migration 649/));
});
t('a waiver is not this class', () => {
  assert.ok(has(PFC.gate(facts({ claim: { reason: 'waive as a courtesy' } })), /waiver is the board/));
});
t('a provision about any returned payment covers both instruments; check-only covers checks', () => {
  assert.deepStrictEqual(PFC.scopeOf(QUOTE), ['check']);
  assert.deepStrictEqual(PFC.scopeOf('A $25 fee applies to any returned payment.').sort(), ['ach', 'check']);
  assert.deepStrictEqual(PFC.scopeOf('A $25 fee applies to each ACH payment returned unpaid.'), ['ach']);
});

console.log('class rules');
const passedItem = () => {
  const g = PFC.gate(facts());
  const it = PFC.itemFor(g.computed, {});
  return { ...it, homeowner: { ...it.homeowner, kind: 'credit', amount_cents: 1000 }, policy_correction: { ...g.computed, gate: 'passed' } };
};
t('a gated policy correction is its own class, separate from homeowner_credit', () => {
  assert.strictEqual(RULES.itemClass('journal_entry', passedItem()), 'policy_fee_correction');
});
t('a homeowner credit without the gate stays a restricted homeowner credit', () => {
  const it = passedItem(); delete it.policy_correction;
  assert.strictEqual(RULES.itemClass('journal_entry', it), 'homeowner_credit');
  assert.ok(RULES.isRestricted('homeowner_credit'));
  assert.ok(!RULES.isRestricted('policy_fee_correction'));
});
t('a typed or altered amount is not a policy correction', () => {
  const it = passedItem(); it.policy_correction = { ...it.policy_correction, correction_cents: 3500 };
  assert.strictEqual(RULES.itemClass('journal_entry', it), 'homeowner_credit');
  const it2 = passedItem(); it2.lines = [it2.lines[0], { ...it2.lines[1], credit_cents: 3500 }];
  assert.strictEqual(RULES.itemClass('journal_entry', it2), 'homeowner_credit');
});
t('a homeowner credit that names an entry it "corrects" is never a routine correction (gap closed)', () => {
  const it = passedItem(); delete it.policy_correction; it.corrects = { journal_entry_id: 'J1', reference: 'JE-2026-00001' };
  assert.strictEqual(RULES.itemClass('journal_entry', it), 'homeowner_credit');
});
t('a correction that does not credit an owner stays a correction', () => {
  assert.strictEqual(RULES.itemClass('journal_entry', { corrects: { journal_entry_id: 'J1' }, lines: [] }), 'correction');
});

if (failed) { console.error(`\n${failed} failed`); process.exit(1); }
console.log('\nall passed');
