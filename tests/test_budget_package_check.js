#!/usr/bin/env node
// tests/test_budget_package_check.js  (Ed 2026-12-02: the budget summary page printed zero for every category)
// The proposed budget package's summary must agree with the fund's detail: no zero or missing summary
// figure where the detail has one, no total or fund balance that differs. Synthetic models.
const assert = require('assert');
const C = require('../lib/statements/budget_package_check');
let pass = 0, fail = 0;
const check = (name, fn) => { try { fn(); pass++; console.log(`  ok   ${name}`); } catch (e) { fail++; console.log(`  FAIL ${name}\n       ${e.message}`); } };

const v = (appr, ytd, proj, prop) => ({ appr, ytd, proj, prop });
const line = (n, vals) => ({ account_number: n, values: vals });
function detail() {
  return { kind: 'income_budget', view: 'proposed_budget', fund: 'OPR',
    sections: [
      { key: 'revenue', groups: [{ label: 'Assessments', lines: [line('4000', v(72016500, 60014000, 72016500, 72016500))], values: v(72016500, 60014000, 72016500, 72016500) }], total: { values: v(72016500, 60014000, 72016500, 72016500) } },
      { key: 'expense', groups: [{ label: 'Pool', lines: [line('5300', v(10000000, 8000000, 9500000, 10000000)), line('5310', v(2500000, 325900, 2500000, 2000000))], values: v(12500000, 8325900, 12000000, 12000000) }], total: { values: v(12500000, 8325900, 12000000, 12000000) } },
    ],
    net: { values: v(59516500, 51688100, 60016500, 60016500) },
    transfers: { groups: [{ label: 'Transfers', lines: [line('4010', v(-9300000, -7750000, -9300000, -13440000))], values: v(-9300000, -7750000, -9300000, -13440000) }], total: { values: v(-9300000, -7750000, -9300000, -13440000) } },
    change: { values: v(50216500, 43938100, 50716500, 46576500) },
    fund_balance: { beginning: { values: v(100000000, 100000000, 100000000, 150716500) }, ending: { values: v(150216500, 143938100, 150716500, 197293000) } } };
}
function summaryOf(d) {
  const s = JSON.parse(JSON.stringify(d)); s.title = 'Summary';
  for (const sec of s.sections) for (const g of sec.groups) g.lines = [];
  return s;
}

check('a summary that agrees with its detail passes', () => { const d = detail(); const r = C.checkBudgetPackage([summaryOf(d), d]); assert.ok(r.ok, JSON.stringify(r.issues)); });
check('a summary category printed as zero while the detail has it fails (the 12/2 defect)', () => {
  const d = detail(); const s = summaryOf(d); s.sections[0].groups[0].values = v(0, 0, 0, 0);
  const r = C.checkBudgetPackage([s, d]); assert.ok(!r.ok && r.issues.some((i) => i.code === 'summary_zero' && i.row === 'revenue: Assessments'), JSON.stringify(r.issues));
});
check('a missing summary figure fails', () => { const d = detail(); const s = summaryOf(d); delete s.sections[1].groups[0].values.proj; const r = C.checkBudgetPackage([s, d]); assert.ok(r.issues.some((i) => i.code === 'summary_missing' && i.column === 'proj')); });
check('a summary fund balance that differs from the detail fails', () => {
  const d = detail(); const s = summaryOf(d); s.fund_balance.ending.values.proj += 1550000;
  const r = C.checkBudgetPackage([s, d]); assert.ok(r.issues.some((i) => i.code === 'summary_differs' && i.row === 'ending fund balance' && i.column === 'proj'));
});
check('a detail total that does not equal its lines fails (double-counted transfer or subtotal)', () => {
  const d = detail(); d.sections[1].total.values.proj += 100; const r = C.checkBudgetPackage([summaryOf(detail()), d]);
  assert.ok(r.issues.some((i) => i.row === 'expense: detail printed total'));
});
check('a fund balance that does not roll forward fails; the proposed year must begin at the projected year-end', () => {
  const d = detail(); d.fund_balance.ending.values.proj += 500; d.fund_balance.beginning.values.prop -= 7;
  const r = C.checkBudgetPackage([d]); assert.ok(r.issues.some((i) => i.code === 'rollforward' && i.column === 'proj') && r.issues.some((i) => i.code === 'proposed_beginning'));
});
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
