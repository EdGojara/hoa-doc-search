#!/usr/bin/env node
// tests/test_cutoff_read_latest.js  (2026-12-05)
// One association can carry several balance-cutoff objectives (a confirmation resolves its objective, and Kat's next
// check opens a new one under the same key). readCutoff must return Kat's LATEST check, never an older one: on
// 2026-12-05 the gate read Waterview's 12/4 confirmation instead of the 12/5 re-confirmation and held the batch.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const assert = require('assert');
const BC = require('../lib/accounting/balance_cutoff');

// A fake objectives table that honours eq / order / limit like PostgREST (unordered = insertion order).
function fake(rows) {
  return { from() {
    let out = rows.slice(); const q = {
      select() { return q; },
      eq(col, v) { out = out.filter((r) => r[col] === v); return q; },
      order(col, { ascending = true } = {}) { out = out.slice().sort((a, b) => (a[col] < b[col] ? -1 : a[col] > b[col] ? 1 : 0) * (ascending ? 1 : -1)); return q; },
      limit(n) { out = out.slice(0, n); return q; },
      then(res, rej) { return Promise.resolve({ data: out, error: null }).then(res, rej); },
    }; return q; } };
}
const key = BC.keyOf('wv', 2027);
const obj = (id, at) => ({ id, subject_key: key, updated_at: at, subject_refs: { balance_cutoff: { state: 'confirmed', cutoff_date: '2026-12-02', confirmed_at: at, open_items: [] } } });

(async () => {
  // oldest first, the order an unordered read returned in production
  const rows = [obj('a', '2026-12-04T03:08:07.984Z'), obj('b', '2026-12-04T14:11:00.465Z'), obj('c', '2026-12-05T19:50:03.279Z'), { ...obj('x', '2026-12-06T00:00:00Z'), subject_key: BC.keyOf('lopf', 2027) }];
  const c = await BC.readCutoff(fake(rows), { community_id: 'wv', fiscal_year: 2027 });
  assert.strictEqual(c.objective_id, 'c');
  assert.strictEqual(c.confirmed_at, '2026-12-05T19:50:03.279Z');
  // a later not_ready check outranks an earlier confirmation
  const later = { ...obj('d', '2026-12-06T09:00:00Z'), subject_refs: { balance_cutoff: { state: 'not_ready', cutoff_date: '2026-12-02', confirmed_at: null, open_items: [{ text: 'x' }] } } };
  const d = await BC.readCutoff(fake([...rows, later]), { community_id: 'wv', fiscal_year: 2027 });
  assert.strictEqual(d.state, 'not_ready');
  assert.strictEqual(await BC.readCutoff(fake([]), { community_id: 'wv', fiscal_year: 2027 }), null);
  console.log('  ok   readCutoff returns the latest check'); console.log('\n1 passed, 0 failed');
})().catch((e) => { console.log('  FAIL', e.message); process.exit(1); });
