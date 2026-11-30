// ============================================================================
// lib/authorization/standing_seed.js  (migration 596 version-1 policy, for DRY RUNS ONLY)
// ----------------------------------------------------------------------------
// The policy lives in delegated_authorities (migration 596). Before that migration is
// applied, scripts/retire_routine_authorizations.js --dry-run needs to say what the
// policy WOULD do; it reads the seed rows out of the migration file itself, so there
// is no second copy of the policy. Never used to execute (standing.authorize refuses a
// simulated policy outside a dry run).
// ============================================================================
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '..', '..', 'migrations', '596_delegated_authority.sql');

/** PURE: the version-1 seed rows parsed from the migration's VALUES list. */
function parseSeed(sql) {
  const start = sql.indexOf('FROM (VALUES');
  const end = sql.indexOf(') AS s(persona, action_class, description, executes, per_tx, per_day, conditions, escalate_if)');
  if (start < 0 || end < 0) throw new Error('the migration 596 seed was not found');
  const body = sql.slice(start + 'FROM (VALUES'.length, end);
  const rows = [];
  // ('persona', 'class', 'description', executes, per_tx, per_day, 'conditions', 'escalate_if')
  const re = /\(\s*'([a-z]+)',\s*'([a-z_]+)',\s*'((?:[^']|'')*)',\s*(true|false),\s*([0-9]+(?:::bigint)?|NULL),\s*([0-9]+(?:::bigint)?|NULL),\s*'((?:[^']|'')*)',\s*'((?:[^']|'')*)'\s*\)/g;
  let m;
  while ((m = re.exec(body))) {
    const num = (v) => (v === 'NULL' ? null : Number(String(v).replace('::bigint', '')));
    rows.push({ id: `seed-${m[1]}-${m[2]}`, persona: m[1], action_class: m[2], version: 1, description: m[3].replace(/''/g, "'"), executes: m[4] === 'true',
      per_transaction_cents: num(m[5]), per_day_cents: num(m[6]), conditions: JSON.parse(m[7].replace(/''/g, "'")), escalate_if: JSON.parse(m[8].replace(/''/g, "'")),
      scope_all_communities: true, scope_community_ids: [], revoked_at: null, superseded_at: null, simulated: true });
  }
  return rows;
}

function seedPolicy() { return { active: true, simulated: true, authorities: parseSeed(fs.readFileSync(FILE, 'utf8')) }; }

module.exports = { parseSeed, seedPolicy, FILE };
