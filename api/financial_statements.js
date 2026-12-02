// ============================================================================
// api/financial_statements.js  (Ed 2026-10-09, month-end close PR C)
// ----------------------------------------------------------------------------
// The financial statement package: ONE model (lib/statements/model.js), ONE
// renderer (lib/statements/render.js) behind web, PDF, XLSX, CSV and the native
// board-packet sections. Read-only except the balance-sheet mapping (admin).
// Staff-scoped (bare /api paths require the staff cookie via server.js).
//
//   GET  /:cid/balance-sheet?as_of=YYYY-MM-DD[&view=consolidated|fund]      model JSON
//   GET  /:cid/income-budget?period_end=YYYY-MM-DD[&fund=OPR|all]           model JSON
//   GET  /:cid/render?format=html|print|pdf|xlsx&statements=board_package&period_end=..     the full board package
//        (balance sheet by fund, each fund's income statement, non-operating fund activity)
//   GET  /:cid/render?format=html|print|pdf|xlsx&statements=balance_sheet,income_budget,reserve_activity
//        &as_of=..&period_end=..[&view=..&fund=..]                          rendered output
//   GET  /:cid/render?format=..&statements=journal_review&period_end=..   Kat's monthly journal entry review (also
//        the last section of board_package unless journal_review=0)
//   GET  /:cid/drill/account?kind=balance_sheet|income_budget&account_id=..[&fund_id=..]
//        &as_of=.. | &period_start=..&period_end=..                         line -> transactions
//   GET  /:cid/drill/entry/:jeId                                            transaction -> source
//   GET  /:cid/detail.csv?statement=balance_sheet|income_budget&..          every transaction
//   GET  /:cid/balance-sheet-mapping                                        categories + accounts
//   POST /:cid/balance-sheet-categories        { section, name }            admin
//   POST /:cid/balance-sheet-mapping/set       { account_ids, category_id } admin (= approval)
//   POST /:cid/balance-sheet-mapping/approve   { account_ids }              admin
// ============================================================================
const express = require('express');
const { createClient } = require('@supabase/supabase-js');
const { safeErrorMessage } = require('./_safe_error');
const M = require('../lib/statements/model');
const R = require('../lib/statements/render');
const D = require('../lib/statements/drill');
const X = require('../lib/statements/export');

const router = express.Router();
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const today = () => new Date().toISOString().slice(0, 10);
const monthEndBefore = (d) => { const [y, m] = d.split('-').map(Number); return new Date(Date.UTC(y, m - 1, 0)).toISOString().slice(0, 10); };

// A statement is only as true as the ledger under it (same gate as api/gl.js).
async function booksGate(req, res) {
  const { canRenderFinancials } = require('../lib/community/lifecycle');
  const ok = await canRenderFinancials(req.params.cid);
  if (!ok.allowed) { res.status(409).json({ error: 'books_not_here', detail: ok.reason }); return false; }
  return true;
}
function dateParam(v, fallback) { if (v == null || v === '') return fallback; return ISO.test(String(v)) ? String(v) : null; }
const fail = (res, where, err) => {
  if (err && (err.code === 'invalid_input')) return res.status(400).json({ error: err.message });
  if (err && (err.code === 'not_found')) return res.status(404).json({ error: err.message });
  console.error(`[financial_statements] ${where} failed:`, err && err.message);
  return res.status(500).json({ error: safeErrorMessage(err) });
};

async function modelsFor(cid, q) {
  const want = String(q.statements || 'balance_sheet,income_budget').split(',').map((s) => s.trim()).filter(Boolean);
  const defEnd = monthEndBefore(today());
  const as_of = dateParam(q.as_of, defEnd), period_end = dateParam(q.period_end, q.as_of && ISO.test(q.as_of) ? q.as_of : defEnd);
  if (!as_of || !period_end) throw Object.assign(new Error('dates_must_be_YYYY-MM-DD'), { code: 'invalid_input' });
  // The board package (Ed 2026-10-11): the balance sheet by fund, then each of
  // the community's own active funds on its own income statement (operating
  // first), then the activity schedule of every non-operating fund. Uses the
  // community's actual fund structure (account_funds), never an assumed one.
  if (want.includes('board_package')) {
    const { data: funds, error } = await supabase.from('account_funds').select('fund_code, fund_type, display_order, is_active').eq('community_id', cid).eq('is_active', true).order('display_order');
    if (error) throw error;
    const codes = (funds || []).map((f) => f.fund_code);
    const ordered = [...codes.filter((c) => c === 'OPR'), ...codes.filter((c) => c !== 'OPR')];
    const out = [await M.buildBalanceSheetModel(supabase, { community_id: cid, as_of: period_end, view: 'fund' })];
    for (const f of ordered) out.push(await M.buildIncomeBudgetModel(supabase, { community_id: cid, period_end, fund: f }));
    for (const f of ordered.filter((c) => c !== 'OPR')) out.push(await M.buildReserveActivityModel(supabase, { community_id: cid, period_end, fund: f }));
    // Kat's consolidated journal entry review closes the monthly package (Ed 2026-11-28): the month's entries by
    // authority, with exceptions and reviewer notes (lib/accounting/journal_register). journal_review=0 leaves it out.
    if (String(q.journal_review || '1') !== '0') out.push(await require('../lib/accounting/journal_register').buildJournalReviewModel(supabase, { community_id: cid, period_end }));
    return out;
  }
  // The proposed budget package (Ed 2026-10-11): Operating summary, then every
  // active fund in detail (operating first), from the target year's draft budget
  // beside the base year's budget, actual through as_of and projection.
  if (want.includes('budget_package')) {
    const target_year = Number(q.target_year) || Number(as_of.slice(0, 4)) + 1;
    const { data: funds, error } = await supabase.from('account_funds').select('fund_code, display_order').eq('community_id', cid).eq('is_active', true).order('display_order');
    if (error) throw error;
    const codes = (funds || []).map((f) => f.fund_code);
    const ordered = [...codes.filter((c) => c === 'OPR'), ...codes.filter((c) => c !== 'OPR')];
    const args = { community_id: cid, target_year, as_of, budget_id: q.budget_id || null };
    const out = [];
    if (ordered.includes('OPR')) out.push(await M.buildProposedBudgetModel(supabase, { ...args, fund: 'OPR', summary: true }));
    for (const f of ordered) out.push(await M.buildProposedBudgetModel(supabase, { ...args, fund: f }));
    // Ed 2026-12-02: the summary must agree with the detail (lib/statements/budget_package_check). A disagreement is
    // printed as a warning on the summary so the package can never reach the board looking clean.
    const pc = require('../lib/statements/budget_package_check').checkBudgetPackage(out);
    if (!pc.ok && out[0]) out[0].warnings = [...(out[0].warnings || []), { code: 'summary_detail_mismatch', text: `The summary does not agree with the fund detail (${pc.issues.length} difference${pc.issues.length === 1 ? '' : 's'}: ${pc.issues.slice(0, 3).map((i) => `${i.fund} ${i.row}${i.column ? ` ${i.column}` : ''}`).join('; ')}). Do not distribute until resolved.` }];
    return out;
  }
  const out = [];
  for (const s of want) {
    if (s === 'balance_sheet') out.push(await M.buildBalanceSheetModel(supabase, { community_id: cid, as_of, view: q.view === 'fund' ? 'fund' : 'consolidated' }));
    else if (s === 'income_budget') {
      // funds=OPR,RES,... gives each fund its own statement; fund= one fund.
      // funds=active: every active fund of the community, Operating first (the Books screen).
      let list = q.funds ? String(q.funds).split(',').map((x) => x.trim()).filter(Boolean) : [q.fund || 'OPR'];
      // 'active' expands to every active fund (Operating first): the Books screen and the Income Statement vs Budget print.
      if (list.includes('active')) {
        const { data: fr, error: fe } = await supabase.from('account_funds').select('fund_code, display_order').eq('community_id', cid).eq('is_active', true).order('display_order');
        if (fe) throw fe;
        const codes = (fr || []).map((f) => f.fund_code);
        const active = [...codes.filter((c) => c === 'OPR'), ...codes.filter((c) => c !== 'OPR')];
        list = list.flatMap((x) => (x === 'active' ? active : [x])).filter((x, i, arr) => arr.indexOf(x) === i);
      }
      // No separate all-funds statement of revenues and expenses beside the fund statements (Ed 2026-12-01): the
      // individual fund statements are the package; 'all' is served only when it is the one statement asked for.
      if (list.length > 1) list = list.filter((x) => x !== 'all');
      for (const f of list) out.push(await M.buildIncomeBudgetModel(supabase, { community_id: cid, period_end, fund: f }));
    } else if (s === 'reserve_activity') out.push(await M.buildReserveActivityModel(supabase, { community_id: cid, period_end, fund: q.fund || 'RES' }));
    else if (s === 'journal_review') out.push(await require('../lib/accounting/journal_register').buildJournalReviewModel(supabase, { community_id: cid, period_end }));
    else throw Object.assign(new Error(`unknown_statement:${s}`), { code: 'invalid_input' });
  }
  return out;
}

router.get('/:cid/balance-sheet', async (req, res) => {
  try {
    if (!(await booksGate(req, res))) return;
    const as_of = dateParam(req.query.as_of, monthEndBefore(today()));
    if (!as_of) return res.status(400).json({ error: 'as_of_must_be_YYYY-MM-DD' });
    res.json(await M.buildBalanceSheetModel(supabase, { community_id: req.params.cid, as_of, view: req.query.view === 'fund' ? 'fund' : 'consolidated' }));
  } catch (err) { fail(res, 'balance-sheet', err); }
});

router.get('/:cid/income-budget', async (req, res) => {
  try {
    if (!(await booksGate(req, res))) return;
    const period_end = dateParam(req.query.period_end, monthEndBefore(today()));
    if (!period_end) return res.status(400).json({ error: 'period_end_must_be_YYYY-MM-DD' });
    res.json(await M.buildIncomeBudgetModel(supabase, { community_id: req.params.cid, period_end, fund: req.query.fund || 'OPR' }));
  } catch (err) { fail(res, 'income-budget', err); }
});

// GET /:cid/board-budget-report?target_year=2027&as_of=2026-09-30&budget_id=..&format=pdf|html
// The printable board budget report (lib/budget/board_report): a presentation of the proposed-budget
// models, never a second calculation. PROPOSED until the budget's status is approved. Read-only.
router.get('/:cid/board-budget-report', async (req, res) => {
  try {
    if (!(await booksGate(req, res))) return;
    const B = require('../lib/budget/board_report');
    const as_of = dateParam(req.query.as_of, monthEndBefore(today()));
    if (!as_of) return res.status(400).json({ error: 'as_of_must_be_YYYY-MM-DD' });
    const target_year = Number(req.query.target_year) || Number(as_of.slice(0, 4)) + 1;
    const budget_id = /^[0-9a-f-]{36}$/i.test(String(req.query.budget_id || '')) ? req.query.budget_id : null;
    const report = await B.buildBoardReport(supabase, { community_id: req.params.cid, target_year, as_of, budget_id });
    // The in-app view keeps the notes, assumptions and explanations; the printed PDF is financial only unless ?notes=1.
    // ?audience=board: the board-facing package (no internal agreement tracking); notes on by default.
    const audience = String(req.query.audience || '') === 'board' ? 'board' : 'full';
    if (String(req.query.format || 'pdf') === 'html') return res.set('Content-Type', 'text/html').send(B.renderBoardReportHtml(report, { notes: true, audience }));
    const slug = String(report.community.name || 'budget').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="${slug}-${report.budget.approved ? 'adopted' : 'proposed'}-${target_year}-budget.pdf"`);
    res.send(await B.boardReportPdf(report, { notes: audience === 'board' || String(req.query.notes || '') === '1', audience }));
  } catch (err) { fail(res, 'board-budget-report', err); }
});

router.get('/:cid/render', async (req, res) => {
  try {
    if (!(await booksGate(req, res))) return;
    const format = String(req.query.format || 'html');
    const models = await modelsFor(req.params.cid, req.query);
    const slug = String(models[0].community.name || 'statements').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const stamp = models[0].period.as_of || models[0].period.period_end;
    if (format === 'html') return res.json({ html: models.map((m) => R.renderHtml(m, { mode: 'web', noStyle: true })).join(''), css: R.CSS, models: models.map((m) => ({ kind: m.kind, snapshot_sha256: m.snapshot_sha256, lifecycle: m.lifecycle, warnings: m.warnings, mapping: m.mapping, period: m.period, columns: m.columns })) });
    if (format === 'print') return res.set('Content-Type', 'text/html').send(R.renderDocument(models));
    if (format === 'xlsx') {
      res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.set('Content-Disposition', `attachment; filename="${slug}-statements-${stamp}.xlsx"`);
      return res.send(X.xlsxBuffer(models));
    }
    if (format === 'pdf') {
      const buf = await X.pdfBuffer(models);
      res.set('Content-Type', 'application/pdf');
      res.set('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="${slug}-statements-${stamp}.pdf"`);
      return res.send(buf);
    }
    res.status(400).json({ error: 'format_must_be_html_print_pdf_or_xlsx' });
  } catch (err) { fail(res, 'render', err); }
});

router.get('/:cid/drill/account', async (req, res) => {
  try {
    if (!(await booksGate(req, res))) return;
    const q = req.query;
    if (!q.account_id) return res.status(400).json({ error: 'account_id_required' });
    const kind = q.kind === 'balance_sheet' ? 'balance_sheet' : 'income_budget';
    const args = { community_id: req.params.cid, kind, account_id: String(q.account_id), fund_id: q.fund_id || null };
    if (kind === 'balance_sheet') { args.as_of = dateParam(q.as_of, null); if (!args.as_of) return res.status(400).json({ error: 'as_of_required' }); }
    else { args.period_start = dateParam(q.period_start, null); args.period_end = dateParam(q.period_end, null); if (!args.period_start || !args.period_end) return res.status(400).json({ error: 'period_required' }); }
    res.json(await D.drillAccount(supabase, args));
  } catch (err) { fail(res, 'drill/account', err); }
});

router.get('/:cid/drill/entry/:jeId', async (req, res) => {
  try {
    if (!(await booksGate(req, res))) return;
    res.json(await D.drillEntry(supabase, { community_id: req.params.cid, journal_entry_id: req.params.jeId }));
  } catch (err) { fail(res, 'drill/entry', err); }
});

router.get('/:cid/detail.csv', async (req, res) => {
  try {
    if (!(await booksGate(req, res))) return;
    const st = req.query.statement === 'income_budget' ? 'income_budget' : 'balance_sheet';
    const [model] = await modelsFor(req.params.cid, { ...req.query, statements: st });
    const rows = await D.detailRows(supabase, model);
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="${st}-detail-${model.period.as_of || model.period.period_end}.csv"`);
    res.send(X.csvDetail(rows));
  } catch (err) { fail(res, 'detail.csv', err); }
});

// ------------------------------------------------------------- balance-sheet mapping
router.get('/:cid/balance-sheet-mapping', async (req, res) => {
  try {
    const cid = req.params.cid;
    const [cats, maps, coa] = await Promise.all([
      supabase.from('report_categories').select('id, section, name, report_label, parent_category_id, display_order, is_active').eq('community_id', cid).eq('statement', 'balance_sheet').order('display_order').order('name').limit(2000),
      supabase.from('account_report_map').select('account_id, category_id, approval_status, approved_by, approved_at, updated_by, updated_at').eq('community_id', cid).eq('statement', 'balance_sheet').order('account_id').limit(5000),
      supabase.from('chart_of_accounts').select('id, account_number, account_name, account_type, is_active').eq('community_id', cid).in('account_type', ['asset', 'liability', 'equity']).order('account_number').limit(5000),
    ]);
    for (const r of [cats, maps, coa]) if (r.error) {
      if (/approval_status|balance_sheet|check constraint/i.test(r.error.message || '')) return res.json({ available: false, message: 'Balance-sheet categories need migration 505.', categories: [], accounts: [] });
      throw r.error;
    }
    const byAcct = new Map((maps.data || []).map((m) => [m.account_id, m]));
    const accounts = (coa.data || []).map((a) => { const m = byAcct.get(a.id); return { ...a, category_id: m ? m.category_id : null, status: m ? m.approval_status : 'unmapped', approved_by: m ? m.approved_by : null, approved_at: m ? m.approved_at : null }; });
    res.json({ available: true, categories: cats.data || [], accounts, counts: { approved: accounts.filter((a) => a.status === 'approved').length, proposed: accounts.filter((a) => a.status === 'proposed').length, unmapped: accounts.filter((a) => a.status === 'unmapped').length } });
  } catch (err) { fail(res, 'balance-sheet-mapping', err); }
});

async function admin(req, res) { const { requireAdmin } = require('./_require_admin'); return requireAdmin(req, res); }
const uuidList = (v) => (Array.isArray(v) ? v.map(String).filter((x) => /^[0-9a-f-]{36}$/i.test(x)) : []);

router.post('/:cid/balance-sheet-categories', async (req, res) => {
  try {
    const u = await admin(req, res); if (!u) return;
    const { section, name, report_label, display_order, parent_category_id } = req.body || {};
    if (!['asset', 'liability', 'equity'].includes(section)) return res.status(400).json({ error: 'section_must_be_asset_liability_or_equity' });
    if (!name || !String(name).trim()) return res.status(400).json({ error: 'name_required' });
    const { data, error } = await supabase.from('report_categories').insert({
      community_id: req.params.cid, statement: 'balance_sheet', section, name: String(name).trim(), report_label: report_label || null,
      display_order: Number.isFinite(Number(display_order)) ? Number(display_order) : 100, parent_category_id: parent_category_id || null, updated_by: u.email || u.full_name,
    }).select().single();
    if (error) throw error;
    res.json({ category: data });
  } catch (err) { fail(res, 'balance-sheet-categories', err); }
});

router.post('/:cid/balance-sheet-mapping/set', async (req, res) => {
  try {
    const u = await admin(req, res); if (!u) return;
    const ids = uuidList(req.body && req.body.account_ids);
    if (!ids.length) return res.status(400).json({ error: 'account_ids_required' });
    const category_id = (req.body && req.body.category_id) || null;
    const { data, error } = await supabase.rpc('set_account_report_category', { p_community_id: req.params.cid, p_account_ids: ids, p_category_id: category_id, p_actor: u.email || u.full_name, p_statement: 'balance_sheet' });
    if (error) throw error;
    res.json({ ok: true, result: data });
  } catch (err) { fail(res, 'balance-sheet-mapping/set', err); }
});

router.post('/:cid/balance-sheet-mapping/approve', async (req, res) => {
  try {
    const u = await admin(req, res); if (!u) return;
    const ids = uuidList(req.body && req.body.account_ids);
    if (!ids.length) return res.status(400).json({ error: 'account_ids_required' });
    const { data, error } = await supabase.rpc('approve_account_report_map', { p_community_id: req.params.cid, p_account_ids: ids, p_actor: u.email || u.full_name, p_statement: 'balance_sheet' });
    if (error) throw error;
    res.json({ ok: true, result: data });
  } catch (err) { fail(res, 'balance-sheet-mapping/approve', err); }
});

module.exports = router;
