#!/usr/bin/env node
// tests/test_report_attribution.js  (Ed 2026-12-02: the presentation standard for Kat's financial reports)
// Every client-facing financial report carries exactly:
//   Prepared by Kat Reed | Accounting Manager
//   Bedrock Association Management | trustEd
// and never names an engineering tool. Technical attribution stays in the audit records.
// Drama Creek fixture; no network.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost'; process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'test';
const Module = require('module');
const F = require('./fixtures/drama_creek_statements');
const realLoad = Module._load;
Module._load = function (r) { if (r === '@supabase/supabase-js') return { createClient: () => F.fakeClient() }; return realLoad.apply(this, arguments); };
const assert = require('assert');
const fs = require('fs'); const path = require('path');
const A = require('../lib/statements/attribution');
const M = require('../lib/statements/model');
const R = require('../lib/statements/render');

let pass = 0, fail = 0;
const check = async (name, fn) => { try { await fn(); pass++; console.log(`  ok   ${name}`); } catch (e) { fail++; console.log(`  FAIL ${name}\n       ${e.message}`); } };

(async () => {
  await check('the standard is exactly two lines', () => {
    assert.deepStrictEqual(A.LINES, ['Prepared by Kat Reed | Accounting Manager', 'Bedrock Association Management | trustEd']);
    assert.strictEqual(A.html(), 'Prepared by Kat Reed | Accounting Manager<br>Bedrock Association Management | trustEd');
  });
  const NOW = new Date('2026-10-13T18:00:00Z');
  F.seed();
  const ib = await M.buildIncomeBudgetModel(F.fakeClient(), { community_id: F.CID, period_end: '2026-09-30', fund: 'OPR', now: NOW });
  const bs = await M.buildBalanceSheetModel(F.fakeClient(), { community_id: F.CID, as_of: '2026-09-30', view: 'fund', now: NOW });
  await check('the printed balance sheet carries both lines and no engineering attribution', () => {
    const html = R.renderDocument([bs, ib]);
    assert.ok(html.includes(A.LINE1) && html.includes(A.LINE2), 'both lines');
    assert.ok(!/claude|compiled by/i.test(html));
  });
  await check('every Excel sheet carries both lines', () => {
    const flat = R.xlsxRows(ib).map((r) => (Array.isArray(r) ? r : r.cells).join(' '));
    assert.ok(flat.includes(A.LINE1) && flat.includes(A.LINE2));
  });
  await check('the PDF page footer of every statement, budget and reconciliation PDF uses the standard', () => {
    for (const f of ['lib/statements/export.js', 'lib/budget/board_report.js', 'lib/banking/rec_workpaper.js']) assert.ok(fs.readFileSync(path.join(__dirname, '..', f), 'utf8').split('\n').some((ln) => ln.includes('footerTemplate:') && ln.includes("attribution').html()")), f);
  });
  await check('no report template uses the old attribution or names an engineering tool', () => {
    for (const f of ['lib/statements/render.js', 'lib/statements/export.js', 'lib/budget/board_report.js', 'lib/banking/rec_workpaper.js', 'public/accounting.html']) {
      const src = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
      assert.ok(!/Prepared by Bedrock Association Management/.test(src), `${f} still has the old attribution`);
      assert.ok(!/compiled by|claude code/i.test(src), `${f} names an engineering tool`);
    }
  });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
