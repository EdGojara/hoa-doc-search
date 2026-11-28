// Possible-duplicate check: equal entries on DIFFERENT owner accounts are not duplicates.
const assert = require('assert');
const { similarRefs, verifyRun } = require('../lib/accounting/owner_run_authorization');
const A = { ref: 'JE-1', props: new Set(['lot-a']) }, N = { ref: 'JE-2', props: null };
assert.deepStrictEqual(similarRefs([A], 'lot-b'), [], 'same date/amount/accounts on another owner is not a duplicate');
assert.deepStrictEqual(similarRefs([A], 'lot-a'), ['JE-1'], 'the same owner is a possible duplicate');
assert.deepStrictEqual(similarRefs([A], null), ['JE-1'], 'an entry with no owner keeps the strict check');
assert.deepStrictEqual(similarRefs([N], 'lot-b'), ['JE-2'], 'a posted entry with no owner keeps the strict check');
assert.deepStrictEqual(similarRefs(undefined, 'lot-a'), []);
const run = { status: 'prepared', process: 'journal_entry', preview: { items: [{ id: 'i1', label: 'x', amount_cents: 513, homeowner: { property_id: 'lot-b' }, entries: [{ posting_date: '2026-11-28', lines: [{ account_number: '4030', debit_cents: 513 }, { account_number: '1300', credit_cents: 513 }] }] }] } };
const posted = (pid) => ({ sourceRefs: new Set(), similar: (e, p) => similarRefs([{ ref: 'JE-9', props: new Set([pid]) }], p) });
assert.ok(!verifyRun(run, ['i1'], posted('lot-a')).problems.some((p) => /possible duplicate/.test(p)), 'verifyRun passes the unit owner');
assert.ok(verifyRun(run, ['i1'], posted('lot-b')).problems.some((p) => /possible duplicate/.test(p)));
const linked = JSON.parse(JSON.stringify(run)); linked.preview.items[0].corrects = { journal_entry_id: 'je-x', reference: 'JE-X' };
assert.ok(!verifyRun(linked, ['i1'], posted('lot-b')).problems.some((p) => /possible duplicate/.test(p)), 'a linked correction is validated by its link, not the generic test');
console.log('all 8 passed');
