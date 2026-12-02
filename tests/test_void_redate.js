#!/usr/bin/env node
// tests/test_void_redate.js  (Ed 2026-12-02: controlled void-date correction, append-only)
// Synthetic data. A duplicate bill-back (Dr 1300 owner / Cr 5870) dated in October was voided by a reversal dated in
// November. The correction reverses the original in October and the misdated reversal in November: both months net to
// zero, nothing posted is changed, every item validates through the journal-entry run engine with its correction link.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const assert = require('assert');
const V = require('../lib/accounting/void_redate');
const JR = require('../lib/accounting/journal_entry_runs');

let pass = 0, fail = 0;
function check(name, fn) { try { fn(); pass++; console.log(`  ok   ${name}`); } catch (e) { fail++; console.log(`  FAIL ${name}\n       ${e.message}`); } }

const P = 'prop-1', T = 'ten-1';
const facts = (over = {}) => ({
  community_id: 'c', original: { id: 'je-o', reference: 'JE-100', posting_date: '2026-10-11', status: 'voided', void_reversal_je_id: 'je-r' },
  reversal: { id: 'je-r', reference: 'JE-200', posting_date: '2026-11-28', status: 'posted', reverses_je_id: 'je-o' },
  lines: [
    { journal_entry_id: 'je-o', account_number: '1300', fund_code: 'OPR', debit_cents: 55735, credit_cents: 0, property_id: P },
    { journal_entry_id: 'je-o', account_number: '5870', fund_code: 'OPR', debit_cents: 0, credit_cents: 55735 },
    { journal_entry_id: 'je-r', account_number: '1300', fund_code: 'OPR', debit_cents: 0, credit_cents: 55735, property_id: P },
    { journal_entry_id: 'je-r', account_number: '5870', fund_code: 'OPR', debit_cents: 55735, credit_cents: 0 },
  ],
  owner_rows: [
    { journal_entry_id: 'je-o', property_id: P, tenure_id: T, transaction_date: '2026-10-11', amount_cents: 55735, charge_category: 'attorney_fee_other', description: 'Legal fees' },
    { journal_entry_id: 'je-r', property_id: P, tenure_id: T, transaction_date: '2026-11-28', amount_cents: -55735, charge_category: 'adjustment', description: 'Reverses bill-back' },
  ],
  periods: [{ period_start: '2026-10-01', period_end: '2026-10-31', status: 'open' }, { period_start: '2026-11-01', period_end: '2026-11-30', status: 'open' }],
  control_accounts: new Set(['1300', '2400']),
  ...over,
});

const p = V.plan(facts());
check('two append-only items: the original reversed on its own date, the misdated reversal reversed on its date', () => {
  assert.deepStrictEqual(p.items.map((i) => [i.id, i.posting_date, i.corrects_journal_entry_id || null, i.corrects_reference]), [['VOIDREDATE:JE-100:original', '2026-10-11', null, 'JE-100'], ['VOIDREDATE:JE-100:reversal', '2026-11-28', 'je-r', 'JE-200']]);
  const [a, b] = p.items;
  assert.deepStrictEqual(a.lines.map((l) => [l.account_number, l.debit_cents, l.credit_cents]), [['5870', 55735, 0]]);
  assert.deepStrictEqual(a.owner_items.map((x) => [x.property_id, x.tenure_id, x.amount_cents]), [[P, T, -55735]]);
  assert.deepStrictEqual(b.lines.map((l) => [l.account_number, l.debit_cents, l.credit_cents]), [['5870', 0, 55735]]);
  assert.deepStrictEqual(b.owner_items.map((x) => x.amount_cents), [55735]);
  assert.ok(!a.lines.some((l) => l.account_number === '1300') && !b.lines.some((l) => l.account_number === '1300'), 'the control account moves only as owner activity');
});
check('GL and owner-ledger effects: October and November each net to zero; nothing else changes', () => {
  assert.deepStrictEqual(p.effects.gl_before['5870/OPR'], { '2026-10': -55735, '2026-11': 55735 });
  assert.deepStrictEqual(p.effects.gl_after['5870/OPR'], { '2026-10': 0, '2026-11': 0 });
  assert.deepStrictEqual(p.effects.gl_after['1300/OPR'], { '2026-10': 0, '2026-11': 0 });
  assert.deepStrictEqual(p.effects.owner_before, { '2026-10': 55735, '2026-11': -55735 });
  assert.deepStrictEqual(p.effects.owner_after, { '2026-10': 0, '2026-11': 0 });
});
check('refused: not voided, same month, a closed month, a reversal that does not reverse it, owner rows that disagree', () => {
  assert.throws(() => V.plan(facts({ original: { ...facts().original, status: 'posted' } })), (e) => e.code === 'not_voided');
  assert.throws(() => V.plan(facts({ reversal: { ...facts().reversal, posting_date: '2026-10-20' } })), (e) => e.code === 'same_month');
  assert.throws(() => V.plan(facts({ periods: [{ period_start: '2026-10-01', period_end: '2026-10-31', status: 'closed' }] })), (e) => e.code === 'period_closed');
  assert.throws(() => V.plan(facts({ reversal: { ...facts().reversal, reverses_je_id: 'other' } })), (e) => e.code === 'reversal_mismatch');
  assert.throws(() => V.plan(facts({ owner_rows: facts().owner_rows.slice(1) })), (e) => e.code === 'no_owner_detail');
});
check('both items validate through the journal-entry run engine; the misdated reversal is linked as the entry corrected (only posted entries link)', () => {
  const rf = facts();
  const ln = (id) => rf.lines.filter((l) => l.journal_entry_id === id).map((l) => ({ account_number: l.account_number, debit_cents: l.debit_cents, credit_cents: l.credit_cents }));
  const r = JR.buildProposals({ community_id: 'c', accounts: { 1300: { id: 'a1300', account_number: '1300', account_type: 'asset', is_active: true }, 5870: { id: 'a5870', account_number: '5870', account_type: 'expense', is_active: true } },
    funds: { OPR: {} }, control: { a1300: 'receivable' }, controlInstalled: true, posted_refs: new Set(), cutover_date: '2026-08-01', properties: { [P]: { street_address: 'Test lot' } },
    correctionLogReady: true, correctionTargets: { "je-o": { je: { id: 'je-o', reference: 'JE-100', status: 'voided', posting_date: '2026-10-11' }, lines: ln('je-o') }, 'je-r': { je: { id: 'je-r', reference: 'JE-200', status: 'posted', posting_date: '2026-11-28' }, lines: ln('je-r') } } }, p.items);
  assert.strictEqual(r.exceptions.length, 0, JSON.stringify(r.exceptions));
  assert.ok(!r.items[0].corrects && r.items[1].corrects && r.items[1].corrects.offsets.some((o) => o.account_number === '5870'), JSON.stringify(r.items.map((i) => i.corrects)));
});
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
