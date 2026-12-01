// ============================================================================
// lib/testing/read_only_client.js  (Ed 2026-12-01) — the client `npm run
// verify:prod` hands to every check.
// ----------------------------------------------------------------------------
// Same refusal set as the onboarding write gate (lib/onboarding/write_gate.js):
// insert / update / upsert / delete, every rpc() not on an explicit read-only
// allowlist, and every storage mutation throw before any request leaves the
// process. Unlike write_gate.readOnlyClient (a minimal frozen object), this
// one hardens the REAL client in place, so modules that build their own client
// at load time (api/books.js, lib/characters/registry.js) keep their full read
// API and still cannot write.
//
// scripts/verify_prod_preload.js installs it on every createClient() and adds a
// network guard underneath (only GET/HEAD reach production, plus POST to an
// allowlisted read-only RPC).
// ============================================================================
const { TABLE_MUTATORS, STORAGE_MUTATORS } = require('../onboarding/write_gate');

// RPCs proven read-only (STABLE/IMMUTABLE functions that write nothing).
// Add one only after reading its definition.
const DEFAULT_READ_RPCS = Object.freeze([]);

class ReadOnlyViolation extends Error {
  constructor(what) {
    super(`verify:prod is read-only: ${what} refused`);
    this.code = 'READ_ONLY_VIOLATION';
  }
}
const refuser = (what) => function refused() { throw new ReadOnlyViolation(what); };

function hardenBuilder(builder, table) {
  if (!builder || typeof builder !== 'object') return builder;
  for (const m of TABLE_MUTATORS) builder[m] = refuser(`${m} on ${table}`);
  return builder;
}

function hardenBucket(bucketApi, bucket) {
  if (!bucketApi || typeof bucketApi !== 'object') return bucketApi;
  for (const m of STORAGE_MUTATORS) bucketApi[m] = refuser(`storage.${m} on ${bucket}`);
  return bucketApi;
}

function makeReadOnly(client, { readRpcs = DEFAULT_READ_RPCS } = {}) {
  if (!client) throw new Error('client required');
  if (client.__readOnly) return client;
  const allowed = new Set(readRpcs);
  const from = client.from.bind(client);
  client.from = (table) => hardenBuilder(from(table), table);
  const rpc = typeof client.rpc === 'function' ? client.rpc.bind(client) : null;
  client.rpc = (name, args, opts) => {
    if (!allowed.has(name) || !rpc) throw new ReadOnlyViolation(`rpc ${name}`);
    return rpc(name, args, opts);
  };
  if (typeof client.schema === 'function') {
    const schema = client.schema.bind(client);
    client.schema = (name) => {
      const s = schema(name);
      const sf = s.from.bind(s);
      s.from = (table) => hardenBuilder(sf(table), `${name}.${table}`);
      s.rpc = refuser(`rpc in schema ${name}`);
      return s;
    };
  }
  if (client.storage && typeof client.storage.from === 'function') {
    const sfrom = client.storage.from.bind(client.storage);
    client.storage.from = (bucket) => hardenBucket(sfrom(bucket), bucket);
    for (const m of ['createBucket', 'updateBucket', 'deleteBucket', 'emptyBucket']) client.storage[m] = refuser(`storage.${m}`);
  }
  try { Object.defineProperty(client, 'functions', { value: { invoke: refuser('functions.invoke') }, configurable: true }); } catch (_) { /* ignore */ }
  Object.defineProperty(client, '__readOnly', { value: true });
  return client;
}

module.exports = { makeReadOnly, ReadOnlyViolation, DEFAULT_READ_RPCS };
