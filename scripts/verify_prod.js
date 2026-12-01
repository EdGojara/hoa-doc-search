#!/usr/bin/env node
// ============================================================================
// verify_prod.js  (Ed 2026-12-01) — `npm run verify:prod`
// ----------------------------------------------------------------------------
// Authorized, READ-ONLY verification against the production database. This
// is separate from `npm test`, which never sees production credentials
// (lib/testing/prod_guard.js). Run it on purpose, from a checkout that has
// the production .env:
//
//   npm run verify:prod
//
// Each check runs in its own process with scripts/verify_prod_preload.js,
// which hardens every Supabase client (insert/update/upsert/delete, rpc and
// storage mutations throw) and refuses any non-GET request to the production
// host. Only SUPABASE_URL and SUPABASE_KEY are passed; no AI, mail, payment
// or Graph keys.
//
// A check belongs here only if its live section reads. Anything that writes
// (test_community_boundary's fixture community, the registry's refused-write
// probe) runs against a non-production database in `npm test` instead.
// ============================================================================
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const guard = require('../lib/testing/prod_guard');

const ROOT = path.resolve(__dirname, '..');
const PRELOAD = path.join(__dirname, 'verify_prod_preload.js');

const CHECKS = [
  'tests/test_budget_phase0.js',            // LOPF FY2026 lines/months; locked budget refuses saves (409)
  'tests/test_budget_monthly_plan.js',      // LOPF FY2026 fingerprint; plan save refuses (409)
  'tests/test_character_registry.js',       // stored files re-hash; spec + release signatures verify
  'tests/onboarding_cg_normalize_local.js', // stored onboarding batches re-normalize (needs local config)
];

function loadProdEnv() {
  // Read the production keys from .env without putting the rest of the file
  // (AI, mail, payment keys) into the children's environment.
  const file = process.env.VERIFY_PROD_ENV_FILE || path.join(ROOT, '.env');
  let url = process.env.SUPABASE_URL, key = process.env.SUPABASE_KEY;
  if ((!url || !key) && fs.existsSync(file)) {
    const parsed = require('dotenv').parse(fs.readFileSync(file));
    url = url || parsed.SUPABASE_URL; key = key || parsed.SUPABASE_KEY;
  }
  return { url, key };
}

function main() {
  const args = process.argv.slice(2);
  const onlyArg = args.find((a) => a.startsWith('--only='));
  const only = onlyArg ? onlyArg.slice('--only='.length) : null;
  const queue = only ? CHECKS.filter((c) => c.includes(only)) : CHECKS;

  const { url, key } = loadProdEnv();
  if (!url || !key) {
    console.error('verify:prod needs SUPABASE_URL and SUPABASE_KEY (from the environment or .env).');
    process.exit(2);
  }
  if (!guard.isProductionUrl(url, { root: ROOT })) {
    console.error('verify:prod: SUPABASE_URL is not the production database. Use `npm test` for a test database.');
    process.exit(2);
  }

  const { env } = guard.scrubEnv(process.env, { root: ROOT });
  delete env.SUPABASE_URL; delete env.SUPABASE_KEY;
  Object.assign(env, {
    SUPABASE_URL: url,
    SUPABASE_KEY: key,
    BEDROCK_VERIFY_PROD: '1',
    NODE_OPTIONS: guard.withPreload(process.env.NODE_OPTIONS, PRELOAD),
  });

  console.log(`verify:prod — READ-ONLY checks against production (${guard.hostOf(url).split('.').slice(1).join('.')})`);
  const results = [];
  for (const rel of queue) {
    process.stdout.write(`\n──────── ${rel} ────────\n`);
    const r = spawnSync(process.execPath, [path.join(ROOT, rel)], { cwd: ROOT, stdio: 'inherit', env });
    results.push({ rel, ok: r.status === 0, status: r.status });
  }
  const failed = results.filter((r) => !r.ok);
  console.log('\n' + '='.repeat(64));
  console.log(`  verify:prod ${results.length - failed.length}/${results.length} passed (read-only; no writes possible)`);
  console.log('='.repeat(64));
  for (const f of failed) console.log(`    ✗ ${f.rel} (exit ${f.status})`);
  process.exit(failed.length ? 1 : 0);
}

if (require.main === module) main();
module.exports = { CHECKS, PRELOAD };
