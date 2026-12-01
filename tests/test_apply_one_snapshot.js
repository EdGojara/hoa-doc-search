// tests/test_apply_one_snapshot.js - the single-migration tool runs its atomic unit in ONE consistent snapshot.
//
// Scar (2026-12-01, migration 630, attempt 3726d48a): the owner's apply failed VERIFY with "protected table contacts
// changed" although 630 never touches contacts. The atomic unit ran under READ COMMITTED, so the before and after
// fingerprints of a protected table were two separate snapshots, and a concurrent production write to contacts
// (contact 30b6d31e updated at 23:03:50, between the two) looked like the migration's change. Under REPEATABLE READ
// both fingerprints read one snapshot plus the transaction's own writes, so only the migration's changes can differ.
//
// PGlite (the e2e engine) has a single connection and cannot host a concurrent writer, so this locks the isolation
// level structurally: the atomic unit's BEGIN is REPEATABLE READ (or stricter) and comes before the first snapshot
// read (the catalog and protected fingerprints). Run: node tests/test_apply_one_snapshot.js
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'migrations', 'apply_one.js'), 'utf8');
let pass = 0, fail = 0;
const t = (name, fn) => { try { fn(); pass++; console.log('PASS ', name); } catch (e) { fail++; console.log('FAIL ', name, '-', e.message); } };

const applyStart = src.indexOf('async function applyMigration');
const unit = src.slice(applyStart);
const beginRe = /client\.query\('BEGIN ISOLATION LEVEL (REPEATABLE READ|SERIALIZABLE)'\)/;
t('the atomic unit begins REPEATABLE READ (or SERIALIZABLE)', () => assert.ok(beginRe.test(unit), 'no REPEATABLE READ / SERIALIZABLE BEGIN in applyMigration'));
t('that BEGIN precedes the first catalog read and the protected fingerprints', () => {
  const b = unit.search(beginRe);
  const cat = unit.indexOf('await catalog(client)');
  const prot = unit.indexOf('fingerprint(client, t.table');
  assert.ok(b >= 0 && cat > b && prot > b, `begin ${b}, catalog ${cat}, fingerprint ${prot}`);
});
t('no plain BEGIN opens the atomic unit (the tracker bootstrap is its own short transaction)', () => {
  const b = unit.search(beginRe);
  const before = unit.slice(0, b);
  const plain = (before.match(/client\.query\('BEGIN'\)/g) || []).length;
  assert.strictEqual(plain, 1, `expected only the tracker bootstrap BEGIN before the atomic unit, found ${plain}`);
});

console.log(`\napply_one snapshot: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
