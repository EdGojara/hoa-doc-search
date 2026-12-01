#!/usr/bin/env node
// ============================================================================
// tests/test_prod_test_guard.js  (Ed 2026-12-01)
// Development tests must not write to production. Proves:
//   1. npm test refuses to start when SUPABASE_URL (or DATABASE_URL, ...)
//      points at production, unless ALLOW_PROD_ENV_IN_TESTS=1;
//   2. child test processes receive no secrets, cannot load a .env through
//      dotenv, and cannot reach a Supabase host;
//   3. verify:prod's client refuses insert / update / upsert / delete / rpc /
//      storage writes, and its network guard refuses non-GET requests;
//   4. the write-performing community-boundary check is not in verify:prod.
// No network: every production URL here is a made-up *.supabase.co host and
// each refusal happens before a request leaves the process.
// ============================================================================
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const guard = require('../lib/testing/prod_guard');

const ROOT = path.join(__dirname, '..');
const FAKE_PROD = 'https://abcdefghijklmnopqrst.supabase.co';
const FAKE_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.c2lnbmF0dXJlc2lnbmF0dXJl';

let failed = 0;
const results = [];
const t = (name, fn) => results.push((async () => {
  try { await fn(); console.log('PASS  ' + name); } catch (e) { failed++; console.log('FAIL  ' + name + '\n      ' + e.message); }
})());

// A clean base environment for spawned processes (whatever the parent has).
function baseEnv(extra = {}) {
  const { env } = guard.scrubEnv(process.env);
  delete env.NODE_OPTIONS; delete env.SUPABASE_URL; delete env.SUPABASE_KEY; delete env.BEDROCK_TEST_RUN;
  return { ...env, ...extra };
}
const runNode = (args, env, cwd = ROOT) => spawnSync(process.execPath, args, { cwd, env, encoding: 'utf8', timeout: 60000 });

// ---- 1. the runner refuses a production URL -------------------------------------
t('npm test refuses to run with a production SUPABASE_URL (exit 2, before any check)', () => {
  const r = runNode([path.join(ROOT, 'scripts/run_all_tests.js'), '--only=__no_such_check__'],
    baseEnv({ SUPABASE_URL: FAKE_PROD, SUPABASE_KEY: FAKE_JWT }));
  assert.strictEqual(r.status, 2, `exit ${r.status}\n${r.stderr}`);
  assert.ok(/npm test refused/.test(r.stderr) && /PRODUCTION/.test(r.stderr), r.stderr);
  assert.ok(!r.stdout.includes('────────'), 'no check may start');
});
t('npm test refuses DATABASE_URL / TEST_SUPABASE_URL aimed at production too', () => {
  for (const [k, v] of [['DATABASE_URL', 'postgresql://postgres:pw@db.abcdefghijklmnopqrst.supabase.co:5432/postgres'],
    ['TEST_SUPABASE_URL', FAKE_PROD], ['PG_TEST_URL', 'postgres://u:p@aws-0-us-east-1.pooler.supabase.com:6543/postgres']]) {
    const r = runNode([path.join(ROOT, 'scripts/run_all_tests.js'), '--only=__no_such_check__'], baseEnv({ [k]: v }));
    assert.strictEqual(r.status, 2, `${k}: exit ${r.status}`);
  }
});
t('the explicit opt-in lets the run start (and only then do checks get matched)', () => {
  const r = runNode([path.join(ROOT, 'scripts/run_all_tests.js'), '--only=__no_such_check__'],
    baseEnv({ SUPABASE_URL: FAKE_PROD, SUPABASE_KEY: FAKE_JWT, ALLOW_PROD_ENV_IN_TESTS: '1' }));
  assert.strictEqual(r.status, 1, `exit ${r.status}\n${r.stderr}`);
  assert.ok(/No checks matched/.test(r.stderr), r.stderr);
});
t('production detection: hosted Supabase and the project ref; localhost is not production', () => {
  assert.ok(guard.isProductionUrl(FAKE_PROD));
  assert.ok(guard.isProductionUrl('postgres://u:p@db.x.supabase.co:5432/postgres'));
  assert.ok(guard.isProductionUrl('https://myproject.example', { refs: new Set(['myproject']) }));
  assert.ok(!guard.isProductionUrl('http://127.0.0.1:54321'));
  assert.ok(!guard.isProductionUrl('http://localhost'));
  assert.ok(!guard.isProductionUrl(''));
});

// ---- 2. children get no secrets --------------------------------------------------
const SECRET_ENV = {
  SUPABASE_URL: FAKE_PROD, SUPABASE_KEY: FAKE_JWT, SUPABASE_SERVICE_ROLE_KEY: FAKE_JWT, SUPABASE_ANON_KEY: FAKE_JWT,
  ANTHROPIC_API_KEY: 'sk-ant-api03-xxxxxxxx', OPENAI_API_KEY: 'sk-proj-xxxxxxxx', GRAPH_CLIENT_SECRET: 'x', GRAPH_TENANT_ID: 't',
  HEYGEN_API_KEY: 'h', STRIPE_SECRET_KEY: 'sk_live_xxx', STAFF_PASSWORD: 'p', DATABASE_URL: 'postgres://u:pw@somewhere:5432/db',
  SOME_VENDOR_TOKEN: 'tok', ODD_NAME: FAKE_JWT, ELEVENLABS_API_KEY: 'e',
};
t('childTestEnv strips every secret and keeps ordinary variables', () => {
  const { env, removed } = guard.childTestEnv({ ...SECRET_ENV, PATH: '/bin', HOME: '/home/x', ALLOW_PROD_ENV_IN_TESTS: '1' });
  for (const k of Object.keys(SECRET_ENV)) assert.ok(!(k in env), `${k} leaked to the child`);
  assert.deepStrictEqual(removed, Object.keys(SECRET_ENV).sort());
  for (const v of Object.values(env)) assert.ok(!String(v).includes(FAKE_JWT), 'a JWT value leaked');
  assert.strictEqual(env.PATH, '/bin'); assert.strictEqual(env.HOME, '/home/x');
  assert.ok(/--require/.test(env.NODE_OPTIONS) && /test_env_preload\.js/.test(env.NODE_OPTIONS));
});
t('a non-production test database is passed as SUPABASE_URL; a production one is refused', () => {
  const { env, testDb } = guard.childTestEnv({ TEST_SUPABASE_URL: 'http://127.0.0.1:54321', TEST_SUPABASE_KEY: 'local' });
  assert.strictEqual(testDb, 'supabase'); assert.strictEqual(env.SUPABASE_URL, 'http://127.0.0.1:54321');
  assert.throws(() => guard.childTestEnv({ TEST_SUPABASE_URL: FAKE_PROD }), /production/);
});
t('a child of the runner: no secrets in its env, dotenv loads nothing, Supabase hosts unreachable', () => {
  // A directory holding a .env with production-shaped values, as a worktree copy would.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prodguard-'));
  fs.writeFileSync(path.join(dir, '.env'), `SUPABASE_URL=${FAKE_PROD}\nSUPABASE_KEY=${FAKE_JWT}\nANTHROPIC_API_KEY=sk-ant-x\n`);
  const probe = path.join(dir, 'probe.js');
  fs.writeFileSync(probe, `
    const dotenv = require(${JSON.stringify(require.resolve('dotenv'))});
    dotenv.config(); dotenv.config({ override: true }); dotenv.config({ path: ${JSON.stringify(path.join(dir, '.env'))}, override: true });
    const leaked = Object.keys(process.env).filter((k) => /SUPABASE|ANTHROPIC|OPENAI|GRAPH_|STRIPE|PASSWORD|SECRET|TOKEN|_KEY$/.test(k));
    fetch(${JSON.stringify(FAKE_PROD + '/rest/v1/communities')}, { method: 'POST', body: '{}' })
      .then(() => 'sent', (e) => e.code || e.message)
      .then((f) => { console.log(JSON.stringify({ leaked, fetch: f, run: process.env.BEDROCK_TEST_RUN })); });
  `);
  try {
    const { env } = guard.childTestEnv({ ...process.env, ...SECRET_ENV, ALLOW_PROD_ENV_IN_TESTS: '1' });
    const r = runNode([probe], env, dir);
    assert.strictEqual(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout.trim().split('\n').pop());
    assert.deepStrictEqual(out.leaked, [], 'secrets visible in child: ' + out.leaked.join(','));
    assert.strictEqual(out.fetch, 'TEST_GUARD_PRODUCTION_HOST');
    assert.strictEqual(out.run, '1');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
t('the preload stops a child whose environment still names production', () => {
  const env = baseEnv({ SUPABASE_URL: FAKE_PROD, NODE_OPTIONS: guard.withPreload('', guard.PRELOAD) });
  const r = runNode(['-e', 'console.log("ran")'], env);
  assert.strictEqual(r.status, 2); assert.ok(!/ran/.test(r.stdout));
});
if (process.env.BEDROCK_TEST_RUN === '1') {
  t('this process (a real npm test child) holds no secrets', () => {
    const leaked = Object.keys(process.env).filter((k) => guard.isSecretEnvName(k) && !(k === 'SUPABASE_URL' || k === 'SUPABASE_KEY'));
    assert.deepStrictEqual(leaked, []);
    if (process.env.SUPABASE_URL) assert.ok(!guard.isProductionUrl(process.env.SUPABASE_URL), 'production URL in a test child');
  });
}

// ---- 3. verify:prod is read-only -------------------------------------------------
t('read-only client refuses insert / update / upsert / delete / rpc / storage writes', async () => {
  const { makeReadOnly } = require('../lib/testing/read_only_client');
  const { createClient } = require('@supabase/supabase-js');
  const c = makeReadOnly(createClient(FAKE_PROD, FAKE_JWT, { auth: { persistSession: false } }));
  for (const m of ['insert', 'update', 'upsert', 'delete']) {
    assert.throws(() => c.from('communities')[m]({}), /read-only/, m);
  }
  assert.throws(() => c.rpc('community_boundary_set', {}), /read-only/);
  assert.throws(() => c.schema('public').from('communities').insert({}), /read-only/);
  for (const m of ['upload', 'remove', 'move', 'copy', 'update']) assert.throws(() => c.storage.from('documents')[m]('x'), /read-only/, 'storage.' + m);
  assert.throws(() => c.functions.invoke('x'), /read-only/);
  assert.strictEqual(typeof c.from('communities').select, 'function', 'reads still available');
  const allowed = makeReadOnly(createClient(FAKE_PROD, FAKE_JWT), { readRpcs: ['some_read_fn'] });
  assert.doesNotThrow(() => { allowed.rpc('some_read_fn', {}).then(() => {}, () => {}); });
});
t('verify:prod preload: every createClient is read-only and only GET reaches production', () => {
  const probe = `
    const { createClient } = require('@supabase/supabase-js');
    const c = createClient(${JSON.stringify(FAKE_PROD)}, 'k');
    const out = { ro: !!c.__readOnly, flag: globalThis.__BEDROCK_READ_ONLY_PROD__ === true };
    try { c.from('communities').insert({}); out.insert = 'allowed'; } catch (e) { out.insert = e.code; }
    try { c.rpc('community_boundary_set', {}); out.rpc = 'allowed'; } catch (e) { out.rpc = e.code; }
    Promise.all(['POST', 'PATCH', 'PUT', 'DELETE'].map((m) => fetch(${JSON.stringify(FAKE_PROD + '/rest/v1/communities')}, { method: m }).then(() => 'sent', (e) => e.code)))
      .then((net) => { out.net = net; out.anthropic = process.env.ANTHROPIC_API_KEY || null; out.mode = require('./lib/testing/prod_guard').liveMode(); console.log(JSON.stringify(out)); });
  `;
  const env = baseEnv({ SUPABASE_URL: FAKE_PROD, SUPABASE_KEY: 'k', ANTHROPIC_API_KEY: 'sk-ant-x',
    NODE_OPTIONS: guard.withPreload('', path.join(ROOT, 'scripts/verify_prod_preload.js')) });
  const r = runNode(['-e', probe], env);
  assert.strictEqual(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.deepStrictEqual(out, { ro: true, flag: true, insert: 'READ_ONLY_VIOLATION', rpc: 'READ_ONLY_VIOLATION',
    net: Array(4).fill('READ_ONLY_VIOLATION'), anthropic: null, mode: 'verify-prod' });
});
t('liveMode: production without the read-only guard is never "live"', () => {
  assert.strictEqual(guard.liveMode({}), 'none');
  assert.strictEqual(guard.liveMode({ SUPABASE_URL: FAKE_PROD, SUPABASE_KEY: 'k' }), 'production');
  assert.strictEqual(guard.liveMode({ SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_KEY: 'k' }), 'test-db');
});

// ---- 4. wiring ---------------------------------------------------------------------
t('verify:prod is a separate script, excludes the write-performing checks, and npm test runs this guard', () => {
  const pkg = require('../package.json');
  assert.strictEqual(pkg.scripts['verify:prod'], 'node scripts/verify_prod.js');
  const { CHECKS } = require('../scripts/verify_prod');
  assert.ok(!CHECKS.some((c) => /community_boundary/.test(c)), 'test_community_boundary writes; never in verify:prod');
  const runner = fs.readFileSync(path.join(ROOT, 'scripts/run_all_tests.js'), 'utf8');
  assert.ok(runner.includes("'tests/test_prod_test_guard.js'"), 'npm test must run this guard test');
  assert.ok(/env: CHILD_ENV/.test(runner) && !/env: process\.env/.test(runner), 'children must get the scrubbed env');
  const iGuard = runner.indexOf('productionTargets('), iSpawn = runner.indexOf('spawnSync(process.execPath');
  assert.ok(iGuard > 0 && iGuard < iSpawn, 'the refusal runs before any child');
});
t('test_budget_phase0 blocks rpc in its write stub (as test_budget_monthly_plan does)', () => {
  const src = fs.readFileSync(path.join(__dirname, 'test_budget_phase0.js'), 'utf8');
  assert.ok(/c\.rpc = async \(fn\) => \{ writes\.push\('rpc\.' \+ fn\)/.test(src));
});

(async () => {
  await Promise.all(results);
  console.log(failed ? `\n${failed} FAILED` : '\nall production-guard checks passed');
  process.exitCode = failed ? 1 : 0;
})();
