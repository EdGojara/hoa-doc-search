// ============================================================================
// scripts/test_env_preload.js  (Ed 2026-12-01) — loaded into every `npm test`
// child (and grandchild) through NODE_OPTIONS=--require, by run_all_tests.js.
// ----------------------------------------------------------------------------
// 1. dotenv becomes a no-op. About a hundred tests call
//    require('dotenv').config() (some with { override: true }), which reads
//    .env from the repo root. In the primary checkout that is the production
//    .env. During `npm test` it loads nothing.
// 2. Any fetch / http(s) request to a hosted Supabase host (or the production
//    project ref) is refused before it leaves the process.
// 3. If the environment still names production (it should not: the runner
//    scrubs it), the process stops.
// See lib/testing/prod_guard.js.
// ============================================================================
const path = require('path');
const guard = require(path.join(__dirname, '..', 'lib', 'testing', 'prod_guard.js'));

const REFS = guard.productionRefs();
const isProd = (u) => guard.isProductionUrl(u, { refs: REFS });

// ---- 3. refuse a production environment --------------------------------------
const targets = guard.DB_TARGET_VARS.filter((k) => process.env[k] && isProd(process.env[k]));
if (targets.length) {
  process.stderr.write(`\n[test guard] refusing to run: ${targets.join(', ')} points at the production database.\n`);
  process.exit(2);
}

// ---- 1. dotenv cannot load a .env file -------------------------------------------
try {
  const dotenvPath = require.resolve('dotenv', { paths: [guard.ROOT] });
  const dotenv = require(dotenvPath);
  const noop = () => ({ parsed: {} });
  dotenv.config = noop;
  dotenv.configDotenv = noop;
  if (typeof dotenv._configVault === 'function') dotenv._configVault = noop;
  // `require('dotenv/config')` / `import 'dotenv/config'` calls main.config() on load.
  try { require(require.resolve('dotenv/config', { paths: [guard.ROOT] })); } catch (_) { /* fine */ }
} catch (_) { /* dotenv not installed: nothing to neutralise */ }

// ---- 2. no network call to production -------------------------------------------
function refuse(url) {
  const e = new Error(`[test guard] network call to a production Supabase host refused during npm test (${guard.hostOf(url) || 'host'})`);
  e.code = 'TEST_GUARD_PRODUCTION_HOST';
  return e;
}
if (typeof globalThis.fetch === 'function') {
  const realFetch = globalThis.fetch;
  globalThis.fetch = function guardedFetch(input, init) {
    const url = typeof input === 'string' ? input : (input && (input.url || input.href)) || String(input);
    if (isProd(url)) return Promise.reject(refuse(url));
    return realFetch.call(this, input, init);
  };
}
for (const modName of ['http', 'https']) {
  const mod = require(modName);
  for (const fn of ['request', 'get']) {
    const real = mod[fn];
    mod[fn] = function guardedRequest(a, b, c) {
      let url = '';
      if (typeof a === 'string' || a instanceof URL) url = String(a);
      else if (a && (a.hostname || a.host)) url = `${modName}://${a.hostname || a.host}`;
      if (url && isProd(url)) throw refuse(url);
      return real.call(this, a, b, c);
    };
  }
}
