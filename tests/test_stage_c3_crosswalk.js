// scripts/stage_c3_crosswalk: the C3 crosswalk is staged as PROPOSED rows with hashed evidence; anything that does not
// name exactly one lot in the association, or whose source file cannot be hashed, is rejected. Fictional data only.
'use strict';
const assert = require('assert');
const S = require('../scripts/stage_c3_crosswalk');

const csv = [
  'association,old_account,property_id,vantaca_account_id,lots_matched,name_agrees,c3_status,seen_in_iremit,sources',
  'WV,11100001,p-1,90000001,1,true,A,true,Example Detail Listing 2024.xlsx',
  'WV,11100002,p-2,90000002,1,false,S,false,"Example Detail Listing 2024.xlsx | Example Aging Report.xlsx"',
  'WV,11100003,,,0,,A,false,Example Detail Listing 2024.xlsx',
  'WV,11100004,p-9,90000009,1,true,A,false,Example Detail Listing 2024.xlsx',
  'WV,11100005,p-5,90000005,1,true,A,false,Missing File.xlsx',
  'WV,11100001,p-1,90000001,1,true,A,true,Example Detail Listing 2024.xlsx',
  'EW,11100006,p-6,90000006,1,true,A,false,Example Detail Listing 2024.xlsx',
].join('\n');
const rows = S.parseCsv(csv);
assert.strictEqual(rows.length, 7);
assert.strictEqual(rows[1].sources, 'Example Detail Listing 2024.xlsx | Example Aging Report.xlsx', 'quoted field with a separator');

const facts = {
  communities: { WV: 'c-wv' },
  lots: new Map([['p-1', 'c-wv'], ['p-2', 'c-wv'], ['p-5', 'c-wv'], ['p-9', 'c-other']]),
  hashes: new Map([['Example Detail Listing 2024.xlsx', 'a'.repeat(64)], ['Example Aging Report.xlsx', 'b'.repeat(64)]]),
  existing: new Set(),
};
const { stage, reject } = S.planRows(rows, facts);
assert.deepStrictEqual(stage.map((r) => r.remittance_account), ['11100001', '11100002']);
assert.ok(stage.every((r) => r.status === 'proposed' && r.bank === 'newfirst' && r.association_code === S.CODE.WV && !r.confirmed_by));
assert.ok(/sha256 aaaaaaaaaaaaaaaa/.test(stage[0].evidence));
assert.ok(/prior owner/.test(stage[1].evidence), 'a number whose C3 name does not agree says so');
assert.deepStrictEqual(reject.map((r) => r.reason), ['C3 address matches 0 lots', 'lot is not in this association', 'C3 source file not found to hash (Missing File.xlsx)', 'duplicate in the file', 'not a NewFirst lockbox association']);

// already proposed or confirmed: not staged again
const again = S.planRows(rows.slice(0, 1), { ...facts, existing: new Set([`${S.CODE.WV}|11100001`]) });
assert.strictEqual(again.stage.length, 0); assert.strictEqual(again.reject[0].reason, 'already proposed or confirmed');
console.log('test_stage_c3_crosswalk: ok');
