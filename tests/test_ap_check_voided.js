#!/usr/bin/env node
// tests/test_ap_check_voided.js  (Ed 2026-12-01: "Fix the AP monitoring discrepancy and demonstrate that the control
// accounts actually reconcile.") Synthetic data. The AP control (lib/accounting/subledger_control apCheck) compares
// GL 2000 with the open invoices. Two cases it got wrong:
//   * an invoice voided by its own status while its posting entry stays posted (the payable was corrected by another
//     entry): not an open payable;
//   * an invoice whose posting entry is voided with a reversal dated LATER than the check date: still in the GL on
//     that date, so still open on that date.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const assert = require('assert');
const { apCheck } = require('../lib/accounting/subledger_control');

const tables = {
  ap_invoices: [
    { id: 'i1', total_cents: 50000, status: 'approved', posting_journal_entry_id: 'j1', voided_at: null, journal_entries: { posting_date: '2026-10-05', status: 'posted', void_reversal_je_id: null } },
    { id: 'i2', total_cents: 20034, status: 'voided', posting_journal_entry_id: 'j2', voided_at: '2026-11-29', journal_entries: { posting_date: '2026-08-12', status: 'posted', void_reversal_je_id: null } },
    { id: 'i3', total_cents: 10000, status: 'voided', posting_journal_entry_id: 'j3', voided_at: '2026-12-01', journal_entries: { posting_date: '2026-09-28', status: 'voided', void_reversal_je_id: 'j3r' } },
    { id: 'i4', total_cents: 7000, status: 'voided', posting_journal_entry_id: 'j4', voided_at: '2026-09-10', journal_entries: { posting_date: '2026-07-08', status: 'voided', void_reversal_je_id: 'j4r' } },
  ],
  ap_payment_applications: [],
  journal_entries: [{ id: 'j3r', posting_date: '2026-12-01' }, { id: 'j4r', posting_date: '2026-07-08' }],
};
function q(rows) {
  let out = rows.slice();
  const api = {
    select() { return api; }, eq() { return api; }, order() { return api; }, or() { return api; },
    in(col, vals) { out = out.filter((r) => vals.includes(r[col])); return api; },
    range(a, b) { out = out.slice(a, b + 1); return api; },
    then(res, rej) { return Promise.resolve({ data: out, error: null }).then(res, rej); },
  };
  return api;
}
const sb = { from: (t) => q(tables[t] || []) };

let pass = 0, fail = 0;
async function check(name, fn) { try { await fn(); pass++; console.log(`  ok   ${name}`); } catch (e) { fail++; console.log(`  FAIL ${name}\n       ${e.message}`); } }

(async () => {
  // GL 2000 at 11/30: i1 $500 + i3 $100 (its reversal is dated 12/1); i2 was moved off by a correcting entry.
  const gl1130 = [{ posting_date: '2026-10-05', net: -50000 }, { posting_date: '2026-09-28', net: -10000 }];
  await check('11/30: a voided invoice whose payable was corrected by another entry is not open; a voided posting reversed 12/1 still is', async () => {
    const r = await apCheck(sb, 'c', '2026-11-30', gl1130);
    assert.strictEqual(r.subledger_cents, -60000); assert.ok(r.ties, JSON.stringify(r));
  });
  await check('12/1: the reversal is dated, so the duplicate is no longer open and GL agrees', async () => {
    const r = await apCheck(sb, 'c', '2026-12-01', [...gl1130, { posting_date: '2026-12-01', net: 10000 }]);
    assert.strictEqual(r.subledger_cents, -50000); assert.ok(r.ties, JSON.stringify(r));
  });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
