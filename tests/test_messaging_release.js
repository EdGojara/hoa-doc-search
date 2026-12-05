// The release gate for two-way homeowner messaging (Ed 2026-12-04: "Do not enable the new functionality for actual
// homeowners until I authorize the release."). lib/comms/release: pure apart from the injected demo lookup.
const assert = require('assert');
const R = require('../lib/comms/release');
let failed = 0; const tests = [];
const t = (name, fn) => tests.push([name, fn]);
const demo = (ids) => async (id) => ids.includes(id);

t('off by default: a real association is not released', async () => {
  assert.strictEqual((await R.released('c-real', { env: {}, demo: demo([]) })).released, false);
  assert.strictEqual((await R.released(null, { env: {}, demo: demo([]) })).released, false);
});
t('a demo association is released for testing (its email stays behind the demo guard)', async () => {
  assert.deepStrictEqual(await R.released('dc', { env: {}, demo: demo(['dc']) }), { released: true, why: 'demo_association' });
});
t('Ed\'s release switch releases every association; any other value does not', async () => {
  assert.strictEqual((await R.released('c-real', { env: { HOMEOWNER_MESSAGING_RELEASE: 'ON ' }, demo: demo([]) })).released, true);
  for (const v of ['true', '1', 'yes', '', 'off']) assert.strictEqual((await R.released('c-real', { env: { HOMEOWNER_MESSAGING_RELEASE: v }, demo: demo([]) })).released, false, v);
});
t('fails closed: a failed demo lookup is not released', async () => {
  assert.strictEqual((await R.released('dc', { env: {}, demo: async () => { throw new Error('db down'); } })).released, false);
});
t('every homeowner-reaching path consults the gate', () => {
  const fs = require('fs'); const read = (f) => fs.readFileSync(require.resolve(f), 'utf8');
  for (const f of ['../lib/comms/threads', '../lib/comms/portal_responder', '../lib/comms/claire_email', '../api/email_triage']) assert.match(read(f), /require\('(\.\/|\.\.\/lib\/comms\/)release'\)/, f);
});

(async () => {
  for (const [name, fn] of tests) { try { await fn(); console.log('  ok  ', name); } catch (e) { failed++; console.log('  FAIL', name, '\n       ', e.message); } }
  console.log(failed ? `\n${failed} failed` : `\nall ${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
