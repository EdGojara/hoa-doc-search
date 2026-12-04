#!/usr/bin/env node
// tests/test_mailing_register.js  (Ed 2026-12-04): the master mailing register is read from the batch records; every
// lot is in exactly one state; the counts reconcile to the lot count; duplicates and statements for lots outside the
// association are caught; approval is refused when it does not reconcile; reprints are counted apart. No database.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const MR = require('../lib/statements/mailing_register');

let passed = 0; let failed = 0;
const t = (n, f) => { try { f(); passed++; console.log('  ok  ', n); } catch (e) { failed++; console.log('  FAIL', n, '\n       ', e.message); } };
const lots = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((id) => ({ id }));
const run = (o) => ({ status: 'built', approved_at: null, printed_at: null, mailed_at: null, ...o });
const row = (p, batch, r, status = 'issued') => ({ property_id: p, batch_number: batch, run_id: `r${batch}`, status, active: true, run: r });

t('state: issued lots follow their batch (unapproved, approved, printed, mailed)', () => {
  assert.strictEqual(MR.lotState({ run: run() }, false), 'in_batch_unapproved');
  assert.strictEqual(MR.lotState({ run: run({ approved_at: 'x' }) }, false), 'approved');
  assert.strictEqual(MR.lotState({ run: run({ approved_at: 'x', printed_at: 'y' }) }, false), 'printed');
  assert.strictEqual(MR.lotState({ run: run({ approved_at: 'x', printed_at: 'y', mailed_at: 'z' }) }, true), 'mailed', 'an issued statement counts as issued even if a hold came later');
  assert.strictEqual(MR.lotState(null, true), 'on_hold');
  assert.strictEqual(MR.lotState(null, false), 'awaiting');
});
t('register: every lot in exactly one state, counts add up to the lot count', () => {
  const b1 = run({ approved_at: 'x', printed_at: 'y' }); const b2 = run();
  const r = MR.build({ lots, lotRows: [row('a', 1, b1), row('b', 1, b1), row('c', 2, b2), row('d', 2, b2, 'held')], holds: new Set(['e']) });
  assert.deepStrictEqual(r.counts, { awaiting: 2, on_hold: 2, in_batch_unapproved: 1, approved: 0, printed: 2, mailed: 0 });
  assert.ok(r.reconciliation.reconciled, r.reconciliation.text);
  assert.strictEqual(r.originals_issued, 3);
  assert.deepStrictEqual(r.batches.map((b) => [b.batch_number, b.issued, b.held_or_exception]), [[1, 2, 0], [2, 1, 1]]);
});
t('register: a lot with two original statements does not reconcile', () => {
  const r = MR.build({ lots, lotRows: [row('a', 1, run({ approved_at: 'x' })), row('a', 2, run())] });
  assert.ok(!r.reconciliation.reconciled); assert.strictEqual(r.reconciliation.duplicates.length, 1);
});
t('register: a statement for a lot outside the association does not reconcile', () => {
  const r = MR.build({ lots, lotRows: [row('zz', 1, run())] });
  assert.ok(!r.reconciliation.reconciled); assert.strictEqual(r.reconciliation.orphans.length, 1);
});
t('register: retired lots (superseded batch) are not counted as issued', () => {
  const r = MR.build({ lots, lotRows: [{ ...row('a', 1, run()), active: false }] });
  assert.strictEqual(r.counts.awaiting, 7); assert.ok(r.reconciliation.reconciled);
});
t('register: reprints and corrections are counted apart from originals', () => {
  const r = MR.build({ lots, lotRows: [row('a', 1, run({ approved_at: 'x' }))], reissues: [{ kind: 'reprint', printed_at: 'p' }, { kind: 'corrected' }] });
  assert.strictEqual(r.originals_issued, 1);
  assert.deepStrictEqual(r.reissues, { reprint: 1, corrected: 1, printed: 1, mailed: 0, open: 1 });
});
t('approval: refused when the register does not reconcile; the package shows it', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib/statements/statement_runs.js'), 'utf8');
  assert.ok(/mailing_register'\)\.register\(supabase, \{ community_id: run\.community_id[\s\S]{0,200}register_not_reconciled/.test(src));
  assert.ok(/can_approve:[^\n]*register\.reconciliation\.reconciled/.test(src));
});
t('api and page: register and reissue routes exist; the page shows the register', () => {
  const api = fs.readFileSync(path.join(__dirname, '..', 'api/statement_runs.js'), 'utf8');
  assert.ok(/router\.get\('\/register'/.test(api) && /router\.post\('\/reissues'/.test(api) && /\/reissues\/:id\/\$\{step\}/.test(api));
  const page = fs.readFileSync(path.join(__dirname, '..', 'public/statement-runs.html'), 'utf8');
  assert.ok(/Master mailing register/.test(page) && /loadRegister\(\)/.test(page));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
