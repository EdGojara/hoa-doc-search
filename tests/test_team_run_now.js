// POST /api/team/run-now/:job (Ed 2026-12-03: "Do not wait for a production restart."): signature rules and wiring.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const R = require('../api/team_run_now');
let failed = 0;
const t = (n, f) => { try { f(); console.log(`  ok  ${n}`); } catch (e) { failed++; console.error(`  FAIL ${n}: ${e.message}`); } };
const S = 'synthetic-secret';
const now = 1_800_000_000_000;
console.log('team run-now');
t('a fresh signature for a known job is accepted', () => assert.ok(R.verifySignature({ job: 'owner_instructions', ts: now, sig: R.sign('owner_instructions', now, S), secret: S, now }).ok));
t('a signature for another job is refused', () => assert.strictEqual(R.verifySignature({ job: 'team_oversight', ts: now, sig: R.sign('owner_instructions', now, S), secret: S, now }).why, 'bad signature'));
t('a stale timestamp is refused', () => assert.ok(!R.verifySignature({ job: 'owner_instructions', ts: now - 6 * 60000, sig: R.sign('owner_instructions', now - 6 * 60000, S), secret: S, now }).ok));
t('a wrong secret, a missing signature and an unknown job are refused', () => {
  assert.ok(!R.verifySignature({ job: 'owner_instructions', ts: now, sig: R.sign('owner_instructions', now, 'other'), secret: S, now }).ok);
  assert.ok(!R.verifySignature({ job: 'owner_instructions', ts: now, sig: '', secret: S, now }).ok);
  assert.strictEqual(R.verifySignature({ job: 'post_everything', ts: now, sig: 'x', secret: S, now }).why, 'unknown job');
  assert.ok(!R.verifySignature({ job: 'owner_instructions', ts: now, sig: 'x', secret: '', now }).ok);
});
t('only the existing runners are exposed', () => assert.deepStrictEqual(Object.keys(R.JOBS).sort(), ['owner_instructions', 'team_oversight']));
t('wired: mounted, public only for this path, audited before running', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.ok(server.includes("app.use('/api/team/run-now', require('./api/team_run_now'))"));
  assert.ok(server.includes(String.raw`/^\/api\/team\/run-now\/[a-z_]+$/`));
  const src = fs.readFileSync(path.join(__dirname, '..', 'api', 'team_run_now.js'), 'utf8');
  assert.ok(src.indexOf('recordAiAuditEvent') < src.indexOf('JOBS[job](supabase)'));
});
if (failed) { console.error(`\n${failed} failed`); process.exit(1); }
console.log('\nall passed');
