// Superseded migrations (migrations/SUPERSEDED.json): listed as superseded, never applied.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const S = require('../lib/migrations/superseded');
const A = require('../lib/migrations/apply_one');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-sup-'));
fs.mkdirSync(path.join(dir, 'checks'));
const sql = 'BEGIN;\nSELECT 1;\nCOMMIT;\n';
for (const f of ['900_old_thing.sql', '901_old_thing_fixed.sql']) fs.writeFileSync(path.join(dir, f), sql);
fs.writeFileSync(path.join(dir, 'SUPERSEDED.json'), JSON.stringify({ _comment: 'x', '900_old_thing.sql': { superseded_by: '901_old_thing_fixed.sql', reason: 'failed to compile' } }));

let n = 0; const ok = (name, fn) => { fn(); n++; console.log('  ok  ' + name); };
ok('the registry ignores _comment keys and returns the replacement', () => {
  assert.deepStrictEqual(Object.keys(S.load(dir)), ['900_old_thing.sql']);
  assert.strictEqual(S.supersededInfo('900_old_thing.sql', dir).superseded_by, '901_old_thing_fixed.sql');
  assert.strictEqual(S.supersededInfo('901_old_thing_fixed.sql', dir), null);
});
ok('the owner apply path refuses a superseded file and names the replacement', () => {
  assert.throws(() => A.loadMigration('900_old_thing.sql', dir), (e) => /superseded by 901_old_thing_fixed\.sql/.test(e.message));
});
ok('an entry without a .sql replacement is rejected', () => {
  fs.writeFileSync(path.join(dir, 'SUPERSEDED.json'), JSON.stringify({ '900_old_thing.sql': { superseded_by: 'nothing' } }));
  assert.throws(() => S.load(dir), /needs superseded_by/);
});
ok('no registry file means nothing is superseded', () => {
  fs.unlinkSync(path.join(dir, 'SUPERSEDED.json'));
  assert.deepStrictEqual(S.load(dir), {});
});
console.log(`all ${n} passed`);
