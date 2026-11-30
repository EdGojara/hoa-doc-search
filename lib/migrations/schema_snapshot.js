// ============================================================================
// lib/migrations/schema_snapshot.js  (control accounts, 2026-11-29)
// ----------------------------------------------------------------------------
// Ed: "Ensure the accounting test database mirrors production's schema, constraints, triggers and functions
// going forward."
//
// snapshot(client): the accounting tables' columns (type, NOT NULL, default), CHECK constraints, foreign keys,
// unique indexes, triggers and the accounting functions' signatures, read in a READ ONLY transaction. The
// owner panel's server runs it against production (GET /api/admin/migrations/schema-snapshot); the result is
// committed as tests/sql/production_schema_snapshot.json. scripts/check_schema_snapshot.js (in npm test)
// builds the e2e world (tests/sql/accounting_world.sql) and fails when it lacks a production NOT NULL or CHECK.
// compare(prod, world): the drift, PURE.
// ============================================================================
const TABLES = ['journal_entries', 'journal_entry_lines', 'homeowner_transactions', 'transaction_upload_batches', 'ar_charges', 'ap_invoices', 'ap_payments',
  'ap_payment_applications', 'ownership_tenures', 'properties', 'chart_of_accounts', 'community_account_roles', 'accounting_periods',
  'gl_control_accounts', 'gl_subledger_details', 'homeowner_receipt_identities', 'gl_control_observations'];
const FUNCTION_PATTERN = '^(gl_|post_check_receipt|check_receipt_commit|post_stripe|reverse_stripe|payment_commit|post_transfer_assessment|builder_accrual|post_homeowner_tenure)';

const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();

async function q(client, sql, params) { return (await client.query(sql, params)).rows; }

async function snapshot(client, { tables = TABLES } = {}) {
  await client.query('BEGIN READ ONLY');
  try {
    const cols = await q(client, `SELECT c.table_name, c.column_name, c.data_type, c.is_nullable, c.column_default
      FROM information_schema.columns c WHERE c.table_schema = 'public' AND c.table_name = ANY($1) ORDER BY c.table_name, c.ordinal_position`, [tables]);
    const cons = await q(client, `SELECT t.relname AS table_name, k.conname, k.contype, pg_get_constraintdef(k.oid) AS def
      FROM pg_constraint k JOIN pg_class t ON t.oid = k.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'public' AND t.relname = ANY($1) AND k.contype IN ('c', 'f', 'u', 'p') ORDER BY 1, 2`, [tables]);
    const idx = await q(client, `SELECT t.relname AS table_name, i.relname AS index_name, pg_get_indexdef(i.oid) AS def
      FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid JOIN pg_class t ON t.oid = x.indrelid JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'public' AND x.indisunique AND t.relname = ANY($1) ORDER BY 1, 2`, [tables]);
    const trg = await q(client, `SELECT c.relname AS table_name, t.tgname, pg_get_triggerdef(t.oid) AS def
      FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND NOT t.tgisinternal AND c.relname = ANY($1) ORDER BY 1, 2`, [tables]);
    const fns = await q(client, `SELECT p.proname, pg_get_function_identity_arguments(p.oid) AS args, pg_get_function_result(p.oid) AS result, p.prosecdef AS security_definer, md5(p.prosrc) AS body_md5
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname ~ $1 ORDER BY 1, 2`, [FUNCTION_PATTERN]);
    const out = { generated_at: new Date().toISOString(), provisional: false, tables: {} };
    for (const t of tables) out.tables[t] = { columns: {}, checks: [], foreign_keys: [], unique: [], triggers: [] };
    for (const c of cols) out.tables[c.table_name].columns[c.column_name] = { type: c.data_type, not_null: c.is_nullable === 'NO', default: c.column_default != null };
    for (const k of cons) {
      const t = out.tables[k.table_name];
      if (k.contype === 'c') t.checks.push({ name: k.conname, def: norm(k.def) });
      else if (k.contype === 'f') t.foreign_keys.push({ name: k.conname, def: norm(k.def) });
      else t.unique.push({ name: k.conname, def: norm(k.def) });
    }
    for (const i of idx) out.tables[i.table_name].unique.push({ name: i.index_name, def: norm(i.def) });
    for (const g of trg) out.tables[g.table_name].triggers.push({ name: g.tgname, def: norm(g.def) });
    out.functions = fns.map((f) => ({ name: f.proname, args: f.args, result: f.result, security_definer: f.security_definer, body_md5: f.body_md5 }));
    for (const t of Object.keys(out.tables)) if (!Object.keys(out.tables[t].columns).length) delete out.tables[t];
    return out;
  } finally { await client.query('ROLLBACK').catch(() => {}); }
}

// A CHECK's definition without the parts Postgres prints differently for the same rule (NOT VALID, casts).
const checkKey = (def) => norm(def).replace(/ NOT VALID$/, '').replace(/::(text|bigint|integer|numeric|character varying)(\[\])?/g, '').replace(/[()]/g, '').toLowerCase();

/** PURE: what the world lacks that production enforces, for the tables and columns the world defines. */
function compare(prod, world) {
  const drift = [];
  for (const [t, P] of Object.entries(prod.tables || {})) {
    const W = (world.tables || {})[t];
    if (!W) continue;   // the world does not use this table
    for (const [c, pc] of Object.entries(P.columns)) {
      const wc = W.columns[c];
      if (!wc) continue;   // the world does not use this column
      if (pc.not_null && !pc.default && !wc.not_null) drift.push(`${t}.${c}: NOT NULL in production, nullable in the test world`);
    }
    const wKeys = new Set(W.checks.map((k) => checkKey(k.def)));
    for (const k of P.checks) {
      const cols = Object.keys(W.columns);
      const mentions = cols.filter((c) => new RegExp(`\\b${c}\\b`).test(k.def));
      if (!mentions.length) continue;
      const referenced = (k.def.match(/\b[a-z_][a-z0-9_]*\b/g) || []).filter((w) => P.columns[w]);
      if (referenced.some((c) => !W.columns[c])) continue;   // the check names a column the world leaves out
      if (!wKeys.has(checkKey(k.def))) drift.push(`${t}: production CHECK ${k.name} (${k.def}) is missing from the test world`);
    }
  }
  return drift;
}

module.exports = { snapshot, compare, TABLES, checkKey };
