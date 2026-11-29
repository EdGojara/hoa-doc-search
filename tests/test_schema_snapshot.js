// tests/test_schema_snapshot.js — the drift rule of scripts/check_schema_snapshot.js (lib/migrations/schema_snapshot.compare). Offline.
const S = require('../lib/migrations/schema_snapshot');
let pass = 0, fail = 0;
const check = (n, c, x = '') => { if (c) { pass++; console.log('  ok  ', n); } else { fail++; console.log('  FAIL', n, x); } };
const tbl = (checks, cols) => ({ tables: { journal_entries: { columns: cols, checks, foreign_keys: [], unique: [], triggers: [] } } });
const cols = { total_debits_cents: { type: 'bigint', not_null: true, default: false }, total_credits_cents: { type: 'bigint', not_null: true, default: false } };
const prod = tbl([{ name: 'journal_entries_total_debits_cents_check', def: 'CHECK ((total_debits_cents > 0))' }], cols);
check('a production CHECK the world lacks is drift (the 599 header defect class)', S.compare(prod, tbl([], cols)).length === 1);
check('the same CHECK added NOT VALID under another name is not drift', S.compare(prod, tbl([{ name: 'x', def: 'CHECK ((total_debits_cents > 0)) NOT VALID' }], cols)).length === 0);
check('a production NOT NULL the world leaves nullable is drift', S.compare(prod, tbl([{ name: 'x', def: 'CHECK ((total_debits_cents > 0))' }], { ...cols, total_debits_cents: { type: 'bigint', not_null: false, default: false } })).length === 1);
check('a table or column the world does not use is not drift', S.compare(prod, { tables: {} }).length === 0);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
