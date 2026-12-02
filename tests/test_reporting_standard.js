#!/usr/bin/env node
// tests/test_reporting_standard.js  (Ed 2026-12-02: the reporting standard for every association)
// DRAFT is the only status designation on a draft report; a final report carries none. No
// preliminary/unaudited language, no unclosed-month or pending-reconciliation references. The
// attribution is always present. Drama Creek fixture (August closed, September open); no network.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost'; process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'test';
const Module = require('module');
const F = require('./fixtures/drama_creek_statements');
const realLoad = Module._load;
Module._load = function (r) { if (r === '@supabase/supabase-js') return { createClient: () => F.fakeClient() }; return realLoad.apply(this, arguments); };
const assert = require('assert');
const M = require('../lib/statements/model');
const R = require('../lib/statements/render');
const S = require('../lib/statements/status');
const C = require('../lib/statements/budget_package_check');

let pass = 0, fail = 0;
const check = async (name, fn) => { try { await fn(); pass++; console.log(`  ok   ${name}`); } catch (e) { fail++; console.log(`  FAIL ${name}\n       ${e.message}`); } };
const xlsxText = (m) => R.xlsxRows(m).map((r) => (Array.isArray(r) ? r : r.cells).join(' ')).join('\n');

(async () => {
  const NOW = new Date('2026-10-13T18:00:00Z');
  F.seed(); const sb = F.fakeClient();
  const draft = await M.buildBalanceSheetModel(sb, { community_id: F.CID, as_of: '2026-09-30', view: 'fund', now: NOW });
  const dIb = await M.buildIncomeBudgetModel(sb, { community_id: F.CID, period_end: '2026-09-30', fund: 'OPR', now: NOW });
  const final = await M.buildBalanceSheetModel(sb, { community_id: F.CID, as_of: '2026-08-31', view: 'fund', now: NOW });

  await check('a draft report shows DRAFT and nothing else as its status (PDF document and Excel)', () => {
    const html = R.renderDocument([draft, dIb]);
    const r = C.checkReportText(html, { final: false }); assert.ok(r.ok, JSON.stringify(r.issues));
    assert.ok(/<b>DRAFT<\/b>/.test(html));
    const x = C.checkReportText(xlsxText(draft), { final: false }); assert.ok(x.ok, JSON.stringify(x.issues));
  });
  await check('a final (closed) report shows no status designation; the close facts stay on the model for the controls', () => {
    const html = R.renderDocument([final]);
    const r = C.checkReportText(html, { final: true }); assert.ok(r.ok, JSON.stringify(r.issues));
    assert.ok(final.lifecycle.status === 'closed' && final.lifecycle.closed_through && !/DRAFT/.test(xlsxText(final)));
  });
  await check('the status follows the report, never an association setting', () => {
    assert.strictEqual(S.label({ status: 'draft' }), 'DRAFT'); assert.strictEqual(S.label({ status: 'closed' }), ''); assert.strictEqual(S.label({ status: 'adopted' }), ''); assert.strictEqual(S.label(null), 'DRAFT');
  });
  await check('every removed phrase is flagged by the checker', () => {
    const base = 'DRAFT Prepared by Kat Reed | Accounting Manager Bedrock Association Management | trustEd ';
    for (const [txt, code] of [['PRELIMINARY', 'preliminary'], ['Unaudited management financial statements', 'unaudited'], ['subject to completion of account reconciliations', 'subject_to_close'],
      ['DRAFT – PERIOD NOT CLOSED', 'period_not_closed'], ['November 2026 actuals are preliminary.', 'preliminary'], ['PROPOSED – NOT APPROVED', 'not_approved_status'], ['compiled by Claude Code', 'engineering_attribution']]) {
      const r = C.checkReportText(base + txt); assert.ok(r.issues.some((i) => i.code === code), `${txt} -> ${JSON.stringify(r.issues)}`);
    }
    assert.ok(C.checkReportText('DRAFT only').issues.some((i) => i.code === 'attribution_missing'));
    assert.ok(C.checkReportText('Prepared by Kat Reed | Accounting Manager Bedrock Association Management | trustEd', { final: false }).issues.some((i) => i.code === 'draft_missing'));
  });
  await check('content standard: missing-documentation, internal-control, conversion and system commentary is flagged (Ed 2026-12-02)', () => {
    const base = 'DRAFT Prepared by Kat Reed | Accounting Manager Bedrock Association Management | trustEd ';
    for (const [txt, code] of [['Board approval is not documented in the association records.', 'missing_documentation'], ['The invoice could not be located.', 'missing_documentation'], ['No evidence of a vote was found.', 'missing_documentation'],
      ['Unable to locate the agreement.', 'missing_documentation'], ['Opening YTD activity carried from prior system through 7/31/2026', 'internal_control_or_system'], ['Every column ties to the statement engine.', 'internal_control_or_system'],
      ['an internal control matter', 'internal_control_or_system'], ['after the conversion', 'internal_control_or_system']]) {
      const r = C.checkReportText(base + txt); assert.ok(r.issues.some((i) => i.code === code), `${txt} -> ${JSON.stringify(r.issues)}`);
    }
  });
  await check('printed statements carry no tie-out or prior-system carryforward commentary; the web review keeps them', () => {
    const pr = R.renderDocument([draft, dIb]); assert.ok(!/statement engine|prior system|Fund balance ties/i.test(pr), 'print');
    const web = R.renderHtml(draft, { mode: 'web', noStyle: true }); assert.ok(/Fund balance ties/.test(web), 'web keeps the tie-out');
  });
  await check('budget assumptions and material uncertainties are kept (not treated as disclaimers)', () => {
    const r = C.checkReportText('DRAFT Assumption: not supported by an executed agreement. 2026 projected = actual through October 31 plus the remaining 2026 budget. Prepared by Kat Reed | Accounting Manager Bedrock Association Management | trustEd');
    assert.ok(r.ok, JSON.stringify(r.issues));
  });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
