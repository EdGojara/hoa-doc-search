// Ed 2026-12-04: Kat confirms the bank payment-account crosswalk where the records agree; conflicts (ownership changes,
// ambiguous lots, names that do not agree, receipts on another lot) are held for Amanda's review. Fictional data only.
'use strict';
const assert = require('assert');
const RA = require('../lib/banking/remittance_accounts');
const { namesAgree } = require('../lib/banking/payment_file_intake');

const row = (over = {}) => ({ id: 'r1', community_id: 'c1', property_id: 'p1', association_code: '101', remittance_account: '4000000001', vantaca_account_id: '90000011',
  source_owner_name: 'Pat Example | Lee Example', source_status: 'A', evidence: 'C3 account 4000000001 is listed at this lot in example.xlsx [sha256 abc]', checked_at: null, ...over });
const facts = (over = {}) => ({ lot: { community_id: 'c1', live: true }, currentOwnerNames: ['Pat Example'], receiptLots: [], namesAgree, ...over });

const tests = [];
const test = (n, f) => tests.push([n, f]);

test('records agree: confirmed, with the rule that passed', () => {
  const d = RA.decide(row(), facts());
  assert.strictEqual(d.action, 'confirm'); assert.ok(/names its current owner/.test(d.rule));
  assert.strictEqual(RA.decide(row(), facts({ receiptLots: ['p1'] })).action, 'confirm', 'an earlier receipt on the same lot agrees');
});
test('each conflict holds only that mapping, with its reason', () => {
  const cases = [
    [row(), facts({ lot: null }), 'lot_not_live'],
    [row(), facts({ lot: { community_id: 'c1', live: false } }), 'lot_not_live'],
    [row(), facts({ lot: { community_id: 'c2', live: true } }), 'wrong_association'],
    [row(), facts({ receiptLots: ['p9'] }), 'receipt_history_conflict'],
    [row(), facts({ currentOwnerNames: null }), 'ambiguous_owner'],
    [row({ source_status: 'S' }), facts(), 'ownership_changed'],
    [row({ source_owner_name: '' }), facts(), 'no_source_name'],
    [row({ source_owner_name: 'Someone Different' }), facts(), 'owner_name_differs'],
  ];
  for (const [r, f, want] of cases) { const d = RA.decide(r, f); assert.strictEqual(d.action, 'hold', want); assert.strictEqual(d.reason, want); assert.ok(d.text); }
});

test('the writer confirms with Kat\'s identity and provenance, never touches a non-proposed row, keeps the source evidence', async () => {
  const updates = [];
  const sb = { from: (t) => {
    if (t === 'bank_remittance_accounts') return { update: (patch) => ({ eq: (k, v) => ({ eq: async (k2, v2) => { updates.push({ patch, id: v, guard: [k2, v2] }); return { error: null }; } }) }) };
    if (t === 'audit_events') return { insert: async () => ({ error: null }) };
    throw new Error(t);
  } };
  const rows = [row(), row({ id: 'r2', remittance_account: '4000000002', source_status: 'S' })];
  const r = await RA.confirmRows(sb, { now: new Date('2026-12-04T20:00:00Z'), deps: { rows, factOf: () => facts() } });
  assert.deepStrictEqual({ c: r.confirmed, h: r.held, reasons: r.by_reason }, { c: 1, h: 1, reasons: { ownership_changed: 1 } });
  const c = updates.find((u) => u.id === 'r1'); const h = updates.find((u) => u.id === 'r2');
  assert.strictEqual(c.patch.status, 'confirmed'); assert.strictEqual(c.patch.confirmed_by, RA.KAT); assert.strictEqual(c.patch.confirmed_provenance, 'teammate_independent');
  assert.ok(c.patch.evidence.startsWith(rows[0].evidence), 'the source evidence is kept'); assert.ok(/standing authority/.test(c.patch.evidence));
  assert.ok(!('status' in h.patch), 'a held row stays proposed'); assert.ok(/^ownership_changed:/.test(h.patch.review_reason));
  assert.ok(updates.every((u) => u.guard[0] === 'status' && u.guard[1] === 'proposed'), 'a confirmed or retired row is never changed');
  const dry = await RA.confirmRows(sb, { dryRun: true, deps: { rows, factOf: () => facts() } });
  assert.strictEqual(updates.length, 2, 'a dry run writes nothing'); assert.strictEqual(dry.confirmed, 1);
});

test('before migration 650 the pass and the review do nothing', async () => {
  const q = { select: () => q, eq: () => q, or: () => q, order: () => q, limit: () => q, not: () => q, then: (res) => res({ data: null, error: { message: "Could not find the table 'public.bank_remittance_accounts' in the schema cache" } }) };
  const sb = { from: () => q };
  assert.strictEqual((await RA.confirmRows(sb)).skipped, 'migration 650 not applied');
  assert.strictEqual((await RA.sweep(sb)).reviewed.skipped, 'migration 650 not applied');
});

test('Amanda: one review item per association with held mappings; none held resolves it', async () => {
  const opened = []; const resolved = [];
  const heldRows = [{ community_id: 'c1', remittance_account: '1', property_id: 'p1', review_reason: 'ownership_changed: x' }, { community_id: 'c1', remittance_account: '2', property_id: 'p2', review_reason: 'owner_name_differs: y' }];
  const sb = { from: (t) => {
    if (t === 'bank_remittance_accounts') { const q = { select: () => q, eq: () => q, not: () => q, limit: async () => ({ data: heldRows, error: null }) }; return q; }
    if (t === 'objectives') {
      const q = { select: () => q, like: () => q, in: () => q, limit: async () => ({ data: [{ id: 'o1', subject_key: `${RA.PREFIX}c1` }, { id: 'o2', subject_key: `${RA.PREFIX}c9` }], error: null }),
        update: () => ({ eq: async (k, v) => { resolved.push(v); return { error: null }; } }) };
      return q;
    }
    throw new Error(t);
  } };
  const request = { attachOrOpen: async (s, a) => { opened.push(a); return { obj: { id: 'o1', created: true } }; } };
  const r = await RA.review(sb, { deps: { request } });
  assert.strictEqual(opened.length, 1); assert.strictEqual(opened[0].subjectKey, `${RA.PREFIX}c1`); assert.strictEqual(opened[0].ownerPersona, 'amanda');
  assert.ok(/1 ownership changed, 1 owner name differs/.test(opened[0].nextAction));
  assert.deepStrictEqual(resolved, ['o2'], 'the association with nothing held is resolved');
  assert.strictEqual(r.opened, 1); assert.strictEqual(r.resolved, 1);
});

test('wired: Amanda\'s sweep runs it, and it is one of Kat\'s work tools', () => {
  const fs = require('fs'); const path = require('path');
  assert.ok(/require\('\.\.\/banking\/remittance_accounts'\)\)\.sweep\(supabase/.test(fs.readFileSync(path.join(__dirname, '..', 'lib/team/oversight.js'), 'utf8')));
  assert.ok(require('../lib/team/kat_charge_tools').TOOLS.confirm_remittance_accounts);
  assert.ok(/'confirm_remittance_accounts'/.test(fs.readFileSync(path.join(__dirname, '..', 'lib/team/capabilities.js'), 'utf8')));
});

(async () => {
  let failures = 0;
  console.log('Remittance accounts (Kat confirms the crosswalk):');
  for (const [name, fn] of tests) { try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { failures++; console.log(`  ✗ ${name}\n      ${e.message}`); } }
  if (failures) { console.log(`\n${failures} failure(s)`); process.exit(1); }
  console.log(`\nall ${tests.length} passed`);
})();
