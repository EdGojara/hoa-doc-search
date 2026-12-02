// ============================================================================
// lib/statements/budget_package_check.js  (Ed 2026-12-02: a summary that disagrees with its detail)
// ----------------------------------------------------------------------------
// The proposed budget package prints a one-page summary of a fund (categories only) before the
// fund's detail. A summary that shows zero for a category the detail shows, or totals or fund
// balances that differ from the detail, must never reach the board. PURE: models in, issues out.
//   checkBudgetPackage(models) -> { ok, issues: [{ code, fund, row, column, summary, detail }] }
// A summary model is a proposed_budget model of a fund whose category groups carry no lines; its
// detail is the model of the same fund whose groups do. Compared per column (budget, actual,
// projected, proposed): every category (by label), each section total, excess, transfers, net
// change, beginning and ending fund balance. Tolerance: one cent per row.
// ============================================================================
const COLS = ['appr', 'ytd', 'proj', 'prop'];
const TOL = 1;
const num = (v) => (v == null ? null : Math.round(Number(v)));
const isSummary = (m) => m && (m.view === 'proposed_budget' || m.kind === 'proposed_budget') && (m.sections || []).length && m.sections.every((s) => (s.groups || []).every((g) => !(g.lines || []).length));
const isDetail = (m) => m && (m.view === 'proposed_budget' || m.kind === 'proposed_budget') && (m.sections || []).some((s) => (s.groups || []).some((g) => (g.lines || []).length));
const groupTotal = (g) => ((g.lines || []).length ? Object.fromEntries(COLS.map((k) => [k, g.lines.reduce((t, l) => t + (num(l.values && l.values[k]) || 0), 0)])) : g.values || {});

function compare(issues, fund, row, s, d) {
  for (const k of COLS) {
    const a = num(s && s[k]), b = num(d && d[k]);
    if (b == null) continue;
    if (a == null) { issues.push({ code: 'summary_missing', fund, row, column: k, summary: null, detail: b }); continue; }
    if (a === 0 && b !== 0) { issues.push({ code: 'summary_zero', fund, row, column: k, summary: 0, detail: b }); continue; }
    if (Math.abs(a - b) > TOL) issues.push({ code: 'summary_differs', fund, row, column: k, summary: a, detail: b });
  }
}

function checkBudgetPackage(models) {
  const list = Array.isArray(models) ? models : [models];
  const issues = [];
  for (const s of list.filter(isSummary)) {
    const d = list.find((m) => m !== s && m.fund === s.fund && isDetail(m));
    if (!d) { issues.push({ code: 'no_detail', fund: s.fund, row: 'package' }); continue; }
    for (const sec of s.sections) {
      const dsec = d.sections.find((x) => x.key === sec.key);
      if (!dsec) { issues.push({ code: 'section_missing_in_detail', fund: s.fund, row: sec.key }); continue; }
      for (const g of sec.groups) {
        const dg = dsec.groups.filter((x) => x.label === g.label);
        if (!dg.length) { issues.push({ code: 'category_missing_in_detail', fund: s.fund, row: g.label }); continue; }
        const dv = Object.fromEntries(COLS.map((k) => [k, dg.reduce((t, x) => t + (num(groupTotal(x)[k]) || 0), 0)]));
        compare(issues, s.fund, `${sec.key}: ${g.label}`, g.values, dv);
      }
      // the detail's section total, recomputed from its lines (never trusted as printed)
      const dsum = Object.fromEntries(COLS.map((k) => [k, dsec.groups.reduce((t, x) => t + (num(groupTotal(x)[k]) || 0), 0)]));
      compare(issues, s.fund, `${sec.key}: total`, sec.total && sec.total.values, dsum);
      compare(issues, s.fund, `${sec.key}: detail printed total`, dsec.total && dsec.total.values, dsum);
    }
    for (const [row, a, b] of [['excess', s.net, d.net], ['transfers', s.transfers && s.transfers.total, d.transfers && d.transfers.total], ['net change', s.change, d.change],
      ['beginning fund balance', s.fund_balance && s.fund_balance.beginning, d.fund_balance && d.fund_balance.beginning], ['ending fund balance', s.fund_balance && s.fund_balance.ending, d.fund_balance && d.fund_balance.ending]]) {
      compare(issues, s.fund, row, a && a.values, b && b.values);
    }
  }
  // every detail model: ending = beginning + net change, and the proposed year begins where the projection ends
  for (const d of list.filter(isDetail)) {
    const fb = d.fund_balance; if (!fb || !d.change) continue;
    const B = fb.beginning.values || {}, E = fb.ending.values || {}, C = d.change.values || {};
    for (const k of ['ytd', 'proj', 'prop']) if ([B[k], C[k], E[k]].every((v) => v != null) && Math.abs(num(B[k]) + num(C[k]) - num(E[k])) > TOL) issues.push({ code: 'rollforward', fund: d.fund, row: 'fund balance', column: k, summary: num(B[k]) + num(C[k]), detail: num(E[k]) });
    if (B.prop != null && E.proj != null && Math.abs(num(B.prop) - num(E.proj)) > TOL) issues.push({ code: 'proposed_beginning', fund: d.fund, row: 'fund balance', column: 'prop', summary: num(B.prop), detail: num(E.proj) });
  }
  // Ed 2026-12-02: no reserve project may carry a deferral (or "nothing paid") claim without evidence.
  const DEF = require('./status').BANNED.find((b) => b.code === 'deferral_without_evidence').re;
  for (const m of list) for (const p of ((m.reserve_plan && m.reserve_plan.projects) || [])) {
    if (p.review_status !== 'deferred' && DEF.test(`${p.project_name || ''} ${p.note || ''}`)) issues.push({ code: 'deferral_without_evidence', fund: m.fund, row: p.project_name });
  }
  return { ok: !issues.length, issues };
}

// Ed 2026-12-02 reporting standard: the rendered text of each client-facing report (DRAFT only, no banned
// disclaimers, the attribution present). See lib/statements/status.
const checkReportText = (text, opts) => require('./status').scanReportText(text, opts);

module.exports = { checkBudgetPackage, checkReportText, isSummary, isDetail };
