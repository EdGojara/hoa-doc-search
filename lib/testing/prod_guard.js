// ============================================================================
// lib/testing/prod_guard.js  (Ed 2026-12-01) — tests never write production
// ----------------------------------------------------------------------------
// THE SCAR. Builders copied the production .env into worktrees and ran
// `npm test` with it. About 120 tests fall back to process.env.SUPABASE_URL,
// and test_community_boundary inserted and deleted a fixture community in the
// live database on every run. Nothing was damaged, but a development test run
// must not be able to reach production at all.
//
// The rules this module enforces:
//   1. `npm test` (scripts/run_all_tests.js) refuses to start when the shell
//      environment points at the production database, unless the explicit
//      opt-in ALLOW_PROD_ENV_IN_TESTS=1 is set. Even then the children get
//      none of it (rule 2).
//   2. Every child test process gets a scrubbed environment: no Supabase,
//      Anthropic, OpenAI, Graph, HeyGen, Stripe ... keys, nothing named like a
//      key/secret/token/password, and no value that looks like a credential.
//   3. Children preload scripts/test_env_preload.js, which turns dotenv into a
//      no-op (so `require('dotenv').config()` cannot load the production .env
//      from the repo root) and refuses any network call to a Supabase host.
//   4. A test that needs a database gets one only through TEST_SUPABASE_URL /
//      TEST_SUPABASE_KEY, and only when that URL is NOT production. The runner
//      maps them to SUPABASE_URL / SUPABASE_KEY for the children.
//   5. Production checks are a separate, explicitly invoked, read-only path:
//      `npm run verify:prod` (scripts/verify_prod.js).
// ============================================================================
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');

// Hosted Supabase (database API, pooler, storage). A test database is a local
// one (http://127.0.0.1:54321, a PGlite file, a docker container).
const HOSTED_SUPABASE_RE = /(^|\.)supabase\.(co|com|in|net)$/i;

function hostOf(url) {
  try { return new URL(String(url)).hostname.toLowerCase(); } catch (_) { return ''; }
}

// The production project ref, read from a .env file WITHOUT loading it into
// process.env. The ref is never written to the repo (it is public).
function productionRefs(root = ROOT) {
  const refs = new Set();
  const candidates = [path.join(root, '.env')];
  // A git worktree: also look at the primary checkout's .env.
  try {
    const dotGit = path.join(root, '.git');
    if (fs.statSync(dotGit).isFile()) {
      const m = /gitdir:\s*(.+)/.exec(fs.readFileSync(dotGit, 'utf8'));
      if (m) {
        const gitdir = path.resolve(root, m[1].trim());
        const common = path.resolve(gitdir, fs.readFileSync(path.join(gitdir, 'commondir'), 'utf8').trim());
        candidates.push(path.join(path.dirname(common), '.env'));
      }
    }
  } catch (_) { /* not a worktree */ }
  for (const f of candidates) {
    let text;
    try { text = fs.readFileSync(f, 'utf8'); } catch (_) { continue; }
    const m = /^\s*SUPABASE_URL\s*=\s*["']?([^"'\r\n]+)/m.exec(text);
    const host = m ? hostOf(m[1].trim()) : '';
    if (host) refs.add(host.split('.')[0]);
  }
  return refs;
}

// True for any hosted Supabase URL or anything naming the production ref.
// Postgres URLs (postgres://user:pw@db.<ref>.supabase.co:5432) are covered too.
function isProductionUrl(url, { root = ROOT, refs } = {}) {
  if (!url) return false;
  const s = String(url);
  const host = hostOf(s) || (/@([^:/?#]+)/.exec(s) || [])[1] || '';
  if (HOSTED_SUPABASE_RE.test(host)) return true;
  for (const ref of refs || productionRefs(root)) if (ref && s.toLowerCase().includes(ref.toLowerCase())) return true;
  return false;
}

// ---- environment scrubbing -------------------------------------------------
const SECRET_PREFIXES = [
  'SUPABASE_', 'ANTHROPIC_', 'OPENAI_', 'GRAPH_', 'HEYGEN_', 'ELEVENLABS_', 'STRIPE_', 'TWILIO_',
  'SENDGRID_', 'RESEND_', 'POSTMARK_', 'MAILGUN_', 'AWS_', 'AZURE_', 'GCP_', 'GOOGLE_', 'VAPI_',
  'VERCEL_', 'RENDER_', 'NETLIFY_', 'M365_', 'MS_GRAPH_', 'NEWFIRST_', 'SFTP_', 'POSTGRES_', 'PG',
];
const SECRET_EXACT = new Set(['DATABASE_URL', 'DIRECT_URL', 'SUPABASE_DB_URL', 'REDIS_URL']);
const SECRET_WORD_RE = /(^|_)(KEY|KEYS|APIKEY|SECRET|SECRETS|TOKEN|TOKENS|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|CREDENTIALS|PRIVATE|COOKIE|DSN)(_|$)/i;
const SECRET_VALUE_RE = /(\w+:\/\/[^\s/:@]+:[^\s/@]+@)|(\beyJ[\w-]{8,}\.[\w-]{8,}\.)|(\bsk[-_](ant|live|test|proj)[-_])|(\bsb_(secret|publishable)_)|(\brk_(live|test)_)|(\bwhsec_)/;
// Names that look secret-ish but are needed by node/npm/Windows and carry none.
const KEEP = new Set(['PGLITE_DATA_DIR', 'PATH', 'PATHEXT', 'PWD', 'OLDPWD', 'NODE_OPTIONS']);
// Explicitly test-scoped values the runner handles itself.
const TEST_DB_VARS = ['TEST_SUPABASE_URL', 'TEST_SUPABASE_KEY', 'PG_TEST_URL'];

function isSecretEnvName(name) {
  if (KEEP.has(name)) return false;
  const up = name.toUpperCase();
  if (SECRET_EXACT.has(up)) return true;
  if (SECRET_PREFIXES.some((p) => up.startsWith(p))) return true;
  return SECRET_WORD_RE.test(up);
}

// Returns { env, removed, testDb } — never logs values.
function scrubEnv(src = process.env, { root = ROOT } = {}) {
  const refs = productionRefs(root);
  const env = {};
  const removed = [];
  for (const [k, v] of Object.entries(src)) {
    if (v === undefined) continue;
    if (TEST_DB_VARS.includes(k)) continue;              // handled below
    if (isSecretEnvName(k) || (!KEEP.has(k) && SECRET_VALUE_RE.test(String(v)))) { removed.push(k); continue; }
    env[k] = v;
  }
  // A test database, only if it is not production.
  let testDb = null;
  if (src.TEST_SUPABASE_URL) {
    if (isProductionUrl(src.TEST_SUPABASE_URL, { refs })) throw new ProductionTargetError('TEST_SUPABASE_URL');
    env.SUPABASE_URL = src.TEST_SUPABASE_URL;
    if (src.TEST_SUPABASE_KEY) env.SUPABASE_KEY = src.TEST_SUPABASE_KEY;
    testDb = 'supabase';
  }
  if (src.PG_TEST_URL) {
    if (isProductionUrl(src.PG_TEST_URL, { refs })) throw new ProductionTargetError('PG_TEST_URL');
    env.PG_TEST_URL = src.PG_TEST_URL;
  }
  return { env, removed: removed.sort(), testDb };
}

class ProductionTargetError extends Error {
  constructor(varName) {
    super(`${varName} points at the production database. Tests may only use a local or non-production database.`);
    this.code = 'PRODUCTION_TARGET';
    this.varName = varName;
  }
}

// Variables that, set in the shell, would aim a test run at a database.
const DB_TARGET_VARS = ['SUPABASE_URL', 'DATABASE_URL', 'SUPABASE_DB_URL', 'DIRECT_URL', 'TEST_SUPABASE_URL', 'PG_TEST_URL'];

// Which production-pointing variables are set in this environment (names only).
function productionTargets(src = process.env, { root = ROOT } = {}) {
  const refs = productionRefs(root);
  return DB_TARGET_VARS.filter((k) => src[k] && isProductionUrl(src[k], { refs }));
}

const PRELOAD = path.join(ROOT, 'scripts', 'test_env_preload.js');

// Prepend `--require <file>` to NODE_OPTIONS. Forward slashes: NODE_OPTIONS
// treats a backslash inside quotes as an escape.
function withPreload(nodeOptions, file) {
  const req = `--require "${file.replace(/\\/g, '/')}"`;
  return nodeOptions ? `${req} ${nodeOptions}` : req;
}

// The full environment for one `npm test` child.
function childTestEnv(src = process.env, { root = ROOT } = {}) {
  const { env, removed, testDb } = scrubEnv(src, { root });
  env.BEDROCK_TEST_RUN = '1';
  env.DOTENV_CONFIG_PATH = path.join(root, '.env.test-run-has-no-env-file');   // belt: a path that never exists
  env.DOTENV_CONFIG_QUIET = 'true';
  env.NODE_OPTIONS = withPreload(src.NODE_OPTIONS, PRELOAD);
  return { env, removed, testDb };
}

// How a test with live checks should behave right now:
//   'verify-prod' — inside `npm run verify:prod`, with the read-only client and
//                   network guard installed in this process (reads only);
//   'test-db'     — SUPABASE_URL is a non-production database (writes allowed);
//   'production'  — SUPABASE_URL is production but no read-only guard: skip;
//   'none'        — no database configured: skip.
function liveMode(env = process.env) {
  if (!env.SUPABASE_URL || !env.SUPABASE_KEY) return 'none';
  const prod = isProductionUrl(env.SUPABASE_URL);
  if (prod) return globalThis.__BEDROCK_READ_ONLY_PROD__ === true ? 'verify-prod' : 'production';
  return 'test-db';
}

module.exports = {
  ROOT, PRELOAD, HOSTED_SUPABASE_RE, DB_TARGET_VARS,
  hostOf, productionRefs, isProductionUrl, isSecretEnvName, scrubEnv, productionTargets,
  childTestEnv, withPreload, liveMode, ProductionTargetError,
};
