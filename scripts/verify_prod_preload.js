// ============================================================================
// scripts/verify_prod_preload.js  (Ed 2026-12-01) — loaded into every
// `npm run verify:prod` check through NODE_OPTIONS=--require.
// ----------------------------------------------------------------------------
// Two independent layers, so one regression cannot write production:
//   1. Every @supabase/supabase-js createClient() returns a client hardened by
//      lib/testing/read_only_client.js (insert/update/upsert/delete, rpc,
//      storage mutations throw in-process).
//   2. The network: a request to the production host may only be GET or HEAD,
//      or a POST to /rest/v1/rpc/<name> for an allowlisted read-only RPC.
//      Anything else is refused before it leaves the process.
// Only after both are installed does the process advertise read-only mode
// (globalThis.__BEDROCK_READ_ONLY_PROD__), which is what lets a test's live
// section run (lib/testing/prod_guard.js liveMode()).
// ============================================================================
const path = require('path');
const ROOT = path.join(__dirname, '..');
const guard = require(path.join(ROOT, 'lib', 'testing', 'prod_guard.js'));
const { makeReadOnly, DEFAULT_READ_RPCS, ReadOnlyViolation } = require(path.join(ROOT, 'lib', 'testing', 'read_only_client.js'));

const REFS = guard.productionRefs();
const READ_RPCS = new Set(DEFAULT_READ_RPCS);

// ---- 1. read-only clients ------------------------------------------------------------
const sbjs = require(require.resolve('@supabase/supabase-js', { paths: [ROOT] }));
const realCreate = sbjs.createClient;
sbjs.createClient = function readOnlyCreateClient(...args) {
  return makeReadOnly(realCreate.apply(this, args), { readRpcs: [...READ_RPCS] });
};
if (sbjs.createClient === realCreate) throw new Error('verify:prod could not install the read-only client');

// ---- 2. network guard -------------------------------------------------------------------
function allowedProdRequest(method, url) {
  const m = String(method || 'GET').toUpperCase();
  if (m === 'GET' || m === 'HEAD') return true;
  let p = '';
  try { p = new URL(url).pathname; } catch (_) { return false; }
  const rpc = /^\/rest\/v1\/rpc\/([A-Za-z0-9_]+)$/.exec(p);
  return m === 'POST' && !!rpc && READ_RPCS.has(rpc[1]);
}
const realFetch = globalThis.fetch;
globalThis.fetch = function readOnlyFetch(input, init) {
  const url = typeof input === 'string' ? input : (input && (input.url || input.href)) || String(input);
  if (guard.isProductionUrl(url, { refs: REFS })) {
    const method = (init && init.method) || (input && typeof input === 'object' && input.method) || 'GET';
    if (!allowedProdRequest(method, url)) {
      return Promise.reject(new ReadOnlyViolation(`${String(method).toUpperCase()} ${new URL(url).pathname}`));
    }
  }
  return realFetch.call(this, input, init);
};
for (const modName of ['http', 'https']) {
  const mod = require(modName);
  for (const fn of ['request', 'get']) {
    const real = mod[fn];
    mod[fn] = function readOnlyRequest(a, b, c) {
      const opts = (a && typeof a === 'object' && !(a instanceof URL)) ? a : (b && typeof b === 'object' ? b : {});
      const url = (typeof a === 'string' || a instanceof URL) ? String(a) : `${modName}://${opts.hostname || opts.host || ''}${opts.path || '/'}`;
      if (guard.isProductionUrl(url, { refs: REFS }) && !allowedProdRequest(fn === 'get' ? 'GET' : opts.method, url)) {
        throw new ReadOnlyViolation(`${opts.method || 'request'} via ${modName}`);
      }
      return real.call(this, a, b, c);
    };
  }
}

// ---- no other credentials ----------------------------------------------------------------
// The runner already passed SUPABASE_URL / SUPABASE_KEY; a check's own dotenv
// call must not pull the rest of .env (AI, mail, payment keys) back in.
try {
  const dotenv = require(require.resolve('dotenv', { paths: [ROOT] }));
  dotenv.config = dotenv.configDotenv = () => ({ parsed: {} });
} catch (_) { /* dotenv not installed */ }
for (const k of Object.keys(process.env)) {
  if (k !== 'SUPABASE_URL' && k !== 'SUPABASE_KEY' && guard.isSecretEnvName(k)) delete process.env[k];
}

Object.defineProperty(globalThis, '__BEDROCK_READ_ONLY_PROD__', { value: true, enumerable: false });
