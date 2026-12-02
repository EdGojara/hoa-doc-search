#!/usr/bin/env node
// tests/test_reserve_deferral_claims.js  (Ed 2026-12-02)
// "Never classify a project as deferred simply because you cannot locate evidence of completion." A deferral or
// "no deposit has been paid" claim stored with a reserve project is removed from what prints and the project is
// marked status_unverified; the package check and the report-text scan flag any such claim that reaches a report.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost'; process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const assert = require('assert');
const RP = require('../lib/accounting/reserve_plan');
const C = require('../lib/statements/budget_package_check');
let pass = 0, fail = 0;
const check = (name, fn) => { try { fn(); pass++; console.log(`  ok   ${name}`); } catch (e) { fail++; console.log(`  FAIL ${name}\n       ${e.message}`); } };

check('a stored "(deferred from 2025)" and "No deposit has been paid" are not printed; the project is unverified', () => {
  const p = RP.withoutUnsupportedStatus({ project_name: 'Pool replaster, new LED lights and drain covers (deferred from 2025)', note: 'Vendor proposal dated 11/4/2024. No deposit has been paid.', review_status: 'planned' });
  assert.strictEqual(p.project_name, 'Pool replaster, new LED lights and drain covers');
  assert.strictEqual(p.note, 'Vendor proposal dated 11/4/2024.');
  assert.ok(p.status_unverified);
});
check('a project without a claim is unchanged', () => {
  const p = { project_name: 'Splash pad playground equipment', note: 'Reserve study, scheduled 2027.', review_status: 'planned' };
  assert.deepStrictEqual(RP.withoutUnsupportedStatus(p), p);
});
check('the package check flags a deferral claim on a reserve project', () => {
  const r = C.checkBudgetPackage([{ view: 'proposed_budget', fund: 'RES', sections: [], reserve_plan: { projects: [{ project_name: 'Pool deck (deferred from 2025)', review_status: 'planned' }] } }]);
  assert.ok(r.issues.some((i) => i.code === 'deferral_without_evidence'), JSON.stringify(r.issues));
});
check('the report-text scan flags it in a rendered report', () => {
  const r = C.checkReportText('DRAFT Pool deck (deferred from 2025) Prepared by Kat Reed | Accounting Manager Bedrock Association Management | trustEd');
  assert.ok(r.issues.some((i) => i.code === 'deferral_without_evidence'));
});
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
