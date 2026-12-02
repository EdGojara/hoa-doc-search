// ============================================================================
// lib/statements/model.js  (Ed 2026-10-09, month-end close PR C)
// ----------------------------------------------------------------------------
// THE STATEMENT MODEL: one versioned, serializable shape for a financial
// statement. Web, PDF, XLSX, CSV and native board-packet sections all render
// from it (lib/statements/render.js); a board packet stores it as the snapshot
// of exactly what the board saw.
//
// Numbers come ONLY from the verified statement engine
// (lib/accounting/financial_statements.js + statement_periods.js). This module
// does presentation: grouping by an explicit, APPROVED report-category mapping,
// columns, availability, lifecycle. It does no accounting math beyond adding up
// rows the engine produced (and proves every group ties to the engine total).
//
// Rules carried through unchanged:
//   - null = not available in trustEd, never 0 (PR B / #107);
//   - a balance-sheet column dated before a converted community's books begin
//     is null (never a balance manufactured from conversion data);
//   - variance is favorable-positive (lib/accounting/variance.js).
// ============================================================================

const crypto = require('crypto');
const FS = require('../accounting/financial_statements');
const SP = require('../accounting/statement_periods');
const { favorableVariance } = require('../accounting/variance');

const MODEL_VERSION = 'trusted.statement.v1';
const NA = SP.NOT_AVAILABLE_LABEL;
const BS_SECTIONS = [['asset', 'Assets', 'assets'], ['liability', 'Liabilities', 'liabilities'], ['equity', 'Fund balance', 'equity']];

const day = (d) => String(d).slice(0, 10);
const lastOfPrevMonth = (d) => { const [y, m] = day(d).split('-').map(Number); return new Date(Date.UTC(y, m - 1, 0)).toISOString().slice(0, 10); };
const prevYearEnd = (d) => `${Number(day(d).slice(0, 4)) - 1}-12-31`;
const fmtUs = (d) => { const [y, m, dd] = day(d).split('-'); return `${Number(m)}/${Number(dd)}/${y}`; };
const addN = (a, b) => (a === null || b === null ? null : a + b);
const sumN = (vals) => vals.reduce((t, v) => addN(t, v), 0);
const pct = (v, budget) => (v === null || !budget ? null : Math.round((v / Math.abs(budget)) * 1000) / 10);
const must = (r, what) => { if (r.error) throw Object.assign(new Error(`${what}: ${r.error.message}`), { code: r.error.code }); return r.data; };

// ---------------------------------------------------------------- the snapshot hash
// The snapshot fingerprint is a sha256 of the STATEMENT CONTENT of a model, not of
// the model object. statementContent() is the explicit allowlist that defines
// what trusted.statement.v1 says financially: statement type, community, period
// and fund scope; columns and their availability; account and category
// identities and labels; every amount, with null (n/a) kept distinct from 0;
// budget and variance values; carryforward; mapping and unmapped state; the
// close status of the period; disclosures (notes, warnings) and tie-outs.
// Anything not named here (generation time, drill navigation targets, any link,
// token or expiry a future version might carry) cannot move the hash.
// HASH_EXCLUDED lists the model's own keys that are deliberately outside it;
// tests/test_statement_package.js fails if the model grows a key that is in
// neither list, so new financial content can never silently escape the hash.
const HASH_EXCLUDED = ['generated_at', 'snapshot_sha256', 'drill', 'lifecycle.note'];
const pick = (o, keys) => { const out = {}; if (!o) return null; for (const k of keys) if (o[k] !== undefined) out[k] = o[k]; return out; };
function statementContent(m) {
  const colKeys = (m.columns || []).map((c) => c.key);
  const vals = (v) => (v ? Object.fromEntries(colKeys.map((k) => [k, v[k] === undefined ? null : v[k]])) : null);
  const mapState = (x) => (x ? pick(x, ['status', 'proposed_category']) : null);
  const line = (l) => ({ ...pick(l, ['kind', 'account_id', 'account_number', 'account_name', 'entry_reference', 'fund_id', 'fund_code', 'ytd_carryforward', 'subcategory_id']), mapping: mapState(l.mapping), values: vals(l.values) });
  const group = (g) => ({ ...pick(g, ['kind', 'category_id', 'label', 'display_order']), values: vals(g.values), lines: (g.lines || []).map(line),
    ...(g.subgroups ? { subgroups: g.subgroups.map((sg) => ({ category_id: sg.category_id, label: sg.label, display_order: sg.display_order ?? null, values: vals(sg.values), accounts: sg.lines.map((l) => `${l.account_id}|${l.fund_id || ''}`) })) } : {}) });
  const labelled = (x) => (x ? { label: x.label, values: vals(x.values) } : null);
  const section = (sec) => ({
    ...pick(sec, ['key', 'label', 'suppressed']), groups: (sec.groups || []).map(group), total: labelled(sec.total),
    fund_balance: sec.fund_balance ? { beginning: labelled(sec.fund_balance.beginning), current_year_activity: labelled(sec.fund_balance.current_year_activity) } : null,
    memo: (sec.memo || []).map((x) => ({ label: x.label, fund_code: x.fund_code, values: vals(x.values) })),
    tie_out: (sec.tie_out || []).map((t) => pick(t, ['column', 'engine_total', 'shown', 'ties'])),
  });
  const disclosure = (x) => pick(x, ['code', 'text', 'count', 'column']);
  const out = {
    model_version: m.model_version, kind: m.kind, view: m.view ?? null, fund: m.fund ?? null,
    community: pick(m.community, ['id', 'name', 'legal_name']),
    title: m.title, subtitle: m.subtitle, basis: m.basis,
    period: m.period ? { ...m.period } : null,
    lifecycle: pick(m.lifecycle, ['status', 'label', 'closed_through', 'closed_at', 'closed_by', 'close_label']),
    columns: (m.columns || []).map((c) => pick(c, ['key', 'label', 'band', 'as_of', 'available', 'reason', 'fund_code', 'is_total', 'is_pct', 'is_var'])),
    sections: (m.sections || []).map(section),
    notes: (m.notes || []).map(disclosure), warnings: (m.warnings || []).map(disclosure),
  };
  if (m.transfers) out.transfers = section(m.transfers);
  if (m.prior_period) out.prior_period = section(m.prior_period);
  if (m.change) out.change = labelled(m.change);
  if (m.kind === 'balance_sheet') {
    out.totals = m.totals ? { assets: vals(m.totals.assets), liabilities: vals(m.totals.liabilities), fund_balance: vals(m.totals.fund_balance), liabilities_and_fund_balance: vals(m.totals.liabilities_and_fund_balance), balanced: vals(m.totals.balanced) } : null;
    out.engine_tie = (m.engine_tie || []).map((t) => pick(t, ['column', 'engine_assets', 'interfund_eliminated', 'shown_assets', 'ties']));
    if (m.interfund) out.interfund = { eliminated: vals(m.interfund.eliminated), eliminated_any: m.interfund.eliminated_any,
      pairs: (m.interfund.pairs || []).map((p) => ({ label: p.label, fund_code: p.fund_code, receivable: p.receivable.account_id, payable: p.payable.account_id, by_column: p.by_column })),
      imbalances: (m.interfund.imbalances || []).map((x) => pick(x, ['label', 'column', 'receivable_cents', 'payable_cents'])) };
    out.mapping = m.mapping ? { available: m.mapping.available, approved_count: m.mapping.approved_count, mapping_complete: m.mapping.mapping_complete,
      unmapped: (m.mapping.unmapped || []).map((u) => pick(u, ['account_id', 'account_number', 'account_name', 'section', 'proposed_category'])) } : null;
  } else {
    out.net = labelled(m.net);
    out.carryforward = m.carryforward ? pick(m.carryforward, ['label', 'through', 'revenue', 'expense']) : null;
    out.mapping = m.mapping ? pick(m.mapping, ['has_mapping']) : null;
    out.has_budget = m.has_budget ?? null; out.variance_convention = m.variance_convention ?? null;
  }
  return out;
}
// Canonical JSON (key order independent). Keys whose value is undefined are
// skipped, as JSON / jsonb storage drops them.
function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  return JSON.stringify(v === undefined ? null : v);
}
// Statement descriptions are cleaned at print for every association (Ed 2026-12-01): spelling, fund abbreviations
// and section prefixes (lib/close/statement_review cleanLabel); the GL name stays on the line as gl_account_name.
// Kat's review (FS-07) lists the source names to correct in the chart. Sentence-case model labels on the balance
// sheet ("Less: allowance ...") keep their casing.
function cleanLabels(model) {
  const { cleanLabel } = require('../close/statement_review');
  const codes = new Set(['OPR', 'RES']);
  const walkCodes = (ls) => { for (const l of ls || []) if (l && l.fund_code) codes.add(String(l.fund_code)); };
  for (const sec of model.sections || []) for (const g of sec.groups || []) { walkCodes(g.lines); for (const sg of g.subgroups || []) walkCodes(sg.lines); }
  for (const c of model.columns || []) if (c.fund_code) codes.add(String(c.fund_code));
  // Casing is made consistent only where title case is the statement's own style (its account names and lines);
  // a statement written in sentence case keeps it. Balance-sheet and schedule labels keep theirs.
  const { titleDominant } = require('../close/statement_review');
  const labels = []; const names = [];
  for (const sec of [...(model.sections || []), model.transfers, model.prior_period].filter(Boolean)) for (const g of sec.groups || []) { if (g.kind === 'category') labels.push(g.label); for (const l of g.lines || []) names.push(l.account_name); for (const sg of g.subgroups || []) { labels.push(sg.label); for (const l of sg.lines || []) names.push(l.account_name); } }
  const cased = ['income_budget', 'proposed_budget'].includes(model.kind);
  const fc = [...codes].filter((c) => c.length <= 4);
  const optL = { fundCodes: fc, casing: cased && titleDominant(labels.filter(Boolean)) };
  const optN = { fundCodes: fc, casing: cased && titleDominant(names.filter(Boolean)) };
  const fix = (o, k, opt) => { if (!o || typeof o[k] !== 'string') return; const v = cleanLabel(o[k], opt); if (v === o[k]) return; if (k === 'account_name' && !o.gl_account_name) o.gl_account_name = o[k]; o[k] = v; };
  const lines = (ls) => { for (const l of ls || []) fix(l, 'account_name', optN); };
  for (const sec of [...(model.sections || []), model.transfers, model.prior_period].filter(Boolean)) {
    for (const g of sec.groups || []) { if (g.kind === 'category') fix(g, 'label', optL); lines(g.lines); for (const sg of g.subgroups || []) { fix(sg, 'label', optL); lines(sg.lines); } }
  }
  return model;
}

function modelSha(model) { return crypto.createHash('sha256').update(canonical(statementContent(model))).digest('hex'); }

// ---------------------------------------------------------------- shared context
async function loadCommunity(supabase, cid) {
  const c = must(await supabase.from('communities').select('id, name, legal_name, gl_cutover_date').eq('id', cid).maybeSingle(), 'communities');
  if (!c) throw Object.assign(new Error('community_not_found'), { code: 'not_found' });
  return c;
}
async function loadCoaTypes(supabase, cid) {
  return must(await supabase.from('chart_of_accounts').select('id, account_number, account_name, account_type, fund_id').eq('community_id', cid).limit(5000), 'chart_of_accounts');
}
// Start of trustEd history: a converted community's earliest carryforward window;
// a community with no conversion opening entry, its earliest posted entry
// (statement_periods.js); null when neither is known.
async function booksStart(supabase, cid, coa) {
  const windows = await SP.loadWindows(supabase, cid, new Map(coa.map((a) => [a.id, a.account_type])));
  return windows.length ? windows.map((w) => w.from).sort()[0] : (windows.history_start || null);
}

// Lifecycle of the period containing `asOf`: DRAFT unless that month is closed
// (migration 502). Never changes close state.
async function lifecycle(supabase, cid, asOf) {
  const d = day(asOf);
  const per = must(await supabase.from('accounting_periods').select('id, period_start, period_end, status, closed_at')
    .eq('community_id', cid).lte('period_start', d).gte('period_end', d).limit(5), 'accounting_periods');
  const p = (per || []).find((x) => (x.period_type || 'monthly') === 'monthly') || (per || [])[0] || null;
  let through = null;
  const tr = await supabase.rpc('close_closed_through', { p_community: cid });
  if (!tr.error && tr.data) through = day(tr.data);
  if (p && ['closed', 'locked'].includes(p.status)) {
    let rec = null;
    const r = await supabase.from('period_closes').select('closed_at, closed_by, close_label').eq('period_id', p.id).maybeSingle();
    if (!r.error) rec = r.data;
    return { status: 'closed', label: `Closed through ${fmtUs(through || p.period_end)}`, closed_through: through || day(p.period_end),
      closed_at: (rec && rec.closed_at) || p.closed_at || null, closed_by: (rec && rec.closed_by) || null, close_label: (rec && rec.close_label) || 'closed' };
  }
  return { status: 'draft', label: 'DRAFT – PERIOD NOT CLOSED', closed_through: through, closed_at: null, closed_by: null,
    note: through ? `Closed through ${fmtUs(through)}; this period is still open.` : 'No month has been closed yet.' };
}

// Balance-sheet mapping. Only APPROVED rows group an account; a proposal is
// shown with its suggested category but presents under Unmapped.
async function loadBsMapping(supabase, cid) {
  const cats = await supabase.from('report_categories').select('id, section, name, report_label, parent_category_id, display_order, is_active')
    .eq('community_id', cid).eq('statement', 'balance_sheet').order('display_order').order('name').limit(2000);
  const maps = await supabase.from('account_report_map').select('account_id, category_id, display_order, approval_status, approved_by, approved_at')
    .eq('community_id', cid).eq('statement', 'balance_sheet').order('account_id').limit(5000);
  if (cats.error || maps.error) {
    const e = cats.error || maps.error;
    if (/approval_status|balance_sheet|check constraint|does not exist/i.test(e.message || '')) return { available: false, categories: [], byAccount: new Map(), proposals: new Map() };
    throw Object.assign(new Error(`balance-sheet mapping: ${e.message}`), { code: e.code });
  }
  const byId = new Map((cats.data || []).map((c) => [c.id, c]));
  const byAccount = new Map(), proposals = new Map();
  for (const m of maps.data || []) {
    const leaf = byId.get(m.category_id); if (!leaf || !leaf.is_active) continue;
    const top = leaf.parent_category_id ? byId.get(leaf.parent_category_id) : leaf; if (!top) continue;
    (m.approval_status === 'approved' ? byAccount : proposals).set(m.account_id, { top, leaf, display_order: m.display_order, approved_by: m.approved_by, approved_at: m.approved_at });
  }
  return { available: true, categories: cats.data || [], byAccount, proposals };
}

// ================================================================ BALANCE SHEET
// view: 'consolidated' (current / prior month end / prior year end) or 'fund'
// (one column per fund at the current date + total).
async function buildBalanceSheetModel(supabase, { community_id, as_of, view = 'consolidated', now = new Date() }) {
  if (!community_id || !as_of) throw Object.assign(new Error('community_id_and_as_of_required'), { code: 'invalid_input' });
  const asOf = day(as_of);
  const [community, coa] = await Promise.all([loadCommunity(supabase, community_id), loadCoaTypes(supabase, community_id)]);
  const start = await booksStart(supabase, community_id, coa);
  const mapping = await loadBsMapping(supabase, community_id);

  // Columns. A date before a converted community's books begin is not available.
  const colDefs = view === 'fund' ? [{ key: 'current', as_of: asOf }] : [
    { key: 'current', label: 'Current', as_of: asOf },
    { key: 'prior_month', label: 'Prior month', as_of: lastOfPrevMonth(asOf) },
    { key: 'prior_year_end', label: 'Prior year end', as_of: prevYearEnd(asOf) },
  ];
  const engine = {};
  for (const c of colDefs) {
    c.available = !(start && c.as_of < start);
    c.reason = c.available ? null : `${NA}: trustEd's books for this community begin ${fmtUs(start)}.`;
    engine[c.key] = c.available ? await FS.balanceSheet({ community_id, as_of_date: c.as_of }) : null;
  }
  const cur = engine.current;

  // Column set the rows are keyed by.
  let columns;
  if (view === 'fund') {
    // Operating first, then the other funds in their configured order (reserve
    // before special-purpose funds), never alphabetical.
    const rank = (f) => (f.fund_code === 'OPR' ? 0 : f.fund_code === 'RES' ? 1 : 2);
    const orderedFunds = [...cur.funds].sort((x, y) => rank(x) - rank(y) || (x.display_order ?? 99) - (y.display_order ?? 99) || String(x.fund_name || x.fund_code).localeCompare(String(y.fund_name || y.fund_code)));
    // A long fund name is abbreviated to its fund code in the narrow balance-sheet column (Adopt a School -> AAS).
    // The fund's name, never its code (Ed 2026-12-01: "ADO" is an unnecessary abbreviation); a long name wraps.
    const colLabel = (f) => f.fund_name || f.fund_code;
    columns = [...orderedFunds.map((f) => ({ key: `fund:${f.fund_code}`, label: colLabel(f), fund_code: f.fund_code, as_of: asOf, available: true })),
      { key: 'total', label: 'Total', as_of: asOf, available: true, is_total: true }];
  } else {
    columns = colDefs.map((c) => ({ key: c.key, label: c.label, as_of: c.as_of, available: c.available, reason: c.reason }));
  }
  const valuesFor = (pick) => {   // pick(engineResult, column) -> number
    const out = {};
    for (const col of columns) {
      if (view === 'fund') out[col.key] = pick(cur, col);
      else out[col.key] = col.available ? pick(engine[col.key], col) : null;
    }
    return out;
  };
  const rowFund = (r, col) => (view !== 'fund' || col.is_total || r.fund_code === col.fund_code);

  // Every (account, fund) the engine reported in ANY available column.
  const accounts = new Map();   // key account_id|fund -> {account}
  for (const c of colDefs) {
    const e = engine[c.key]; if (!e) continue;
    for (const [secKey] of [['assets'], ['liabilities'], ['equity']]) {
      for (const r of e.sections[secKey]) {
        if (r.is_computed) continue;
        const k = `${r.account_id}|${r.fund_id || ''}`;
        if (!accounts.has(k)) accounts.set(k, { account_id: r.account_id, account_number: r.account_number, account_name: r.account_name, fund_id: r.fund_id, fund_code: r.fund_code, section: secKey });
      }
    }
  }
  const balOf = (e, a, col) => { if (!e) return null; const r = e.sections[a.section].find((x) => !x.is_computed && x.account_id === a.account_id && (x.fund_id || '') === (a.fund_id || '')); return r && rowFund(r, col) ? r.balance_cents : 0; };

  const sections = []; const warnings = []; const unmappedAll = [];
  const interfund = await interfundPairs(supabase, community_id, { view, columns, colDefs, engine, cur });
  for (const im of (interfund && interfund.imbalances) || []) {
    warnings.push({ code: 'interfund_imbalance', column: im.column, text: `Interfund imbalance (${im.label}, ${im.column_label}): ${im.receivable.number} shows ${fmtMoney(im.receivable_cents)} but ${im.payable.number} shows ${fmtMoney(im.payable_cents)}. Not eliminated; the funds' due-to / due-from balances need review.` });
  }
  for (const [type, label, secKey] of BS_SECTIONS) {
    const accts = [...accounts.values()].filter((a) => a.section === secKey).sort((a, b) => String(a.account_number).localeCompare(String(b.account_number)) || String(a.fund_code || '').localeCompare(String(b.fund_code || '')));
    // One row per GL account (Ed 2026-11-17): an account carried in several funds (e.g. 3050
    // Accumulated Fund Balance in OPR, RES and SAV) is ONE row with each fund's amount in its own
    // column and the combined total; the engine's per-fund balances are only summed for display.
    const byAcct = new Map();
    for (const a of accts) { if (!byAcct.has(a.account_id)) byAcct.set(a.account_id, { ...a, members: [] }); byAcct.get(a.account_id).members.push(a); }
    const groups = new Map(); const unmapped = [];
    for (const a of byAcct.values()) {
      const m = mapping.byAccount.get(a.account_id);
      const multi = a.members.length > 1;
      const sumMembers = (e, col) => { let t = 0; for (const mm of a.members) { const v = balOf(e, mm, col); if (v === null) return null; t += v; } return t; };
      const line = { kind: 'account', account_id: a.account_id, account_number: a.account_number, account_name: a.account_name, fund_id: multi ? null : a.fund_id, fund_code: multi ? null : a.fund_code,
        ...(multi ? { fund_codes: a.members.map((mm) => mm.fund_code) } : {}),
        values: valuesFor(sumMembers), drill: { level: 'account', account_id: a.account_id, fund_id: multi ? null : (a.fund_id || null) } };
      if (!m) {
        const p = mapping.proposals.get(a.account_id);
        line.mapping = p ? { status: 'proposed', proposed_category: (p.leaf.report_label || p.leaf.name) } : { status: 'unmapped' };
        unmapped.push(line); unmappedAll.push({ account_id: a.account_id, account_number: a.account_number, account_name: a.account_name, section: type, proposed_category: line.mapping.proposed_category || null });
        continue;
      }
      const key = m.top.id;
      if (!groups.has(key)) groups.set(key, { kind: 'category', category_id: m.top.id, label: m.top.report_label || m.top.name, display_order: m.top.display_order, lines: [], _subs: new Map() });
      const g0 = groups.get(key);
      g0.lines.push(line);
      // Subcategory (one level, approved mapping): kept visible on every surface.
      if (m.leaf && m.leaf.id !== m.top.id) {
        line.subcategory_id = m.leaf.id;
        if (!g0._subs.has(m.leaf.id)) g0._subs.set(m.leaf.id, { category_id: m.leaf.id, label: m.leaf.report_label || m.leaf.name, display_order: m.leaf.display_order, lines: [] });
        g0._subs.get(m.leaf.id).lines.push(line);
      }
    }
    const cats = [...groups.values()].sort((a, b) => (a.display_order ?? 100) - (b.display_order ?? 100) || a.label.localeCompare(b.label));
    for (const g of cats) {
      g.values = sumCols(columns, g.lines); g.drill = { level: 'category', accounts: g.lines.map((l) => ({ account_id: l.account_id, fund_id: l.fund_id || null })) };
      if (g._subs.size) {
        // Subgroups in order; lines mapped to the category itself come first, unlabelled.
        const direct = g.lines.filter((l) => !l.subcategory_id);
        const subs = [...g._subs.values()].sort((a, b) => (a.display_order ?? 100) - (b.display_order ?? 100) || a.label.localeCompare(b.label));
        g.subgroups = [...(direct.length ? [{ category_id: null, label: null, lines: direct }] : []), ...subs]
          .map((sg) => ({ ...sg, values: sumCols(columns, sg.lines), drill: { level: 'category', accounts: sg.lines.map((l) => ({ account_id: l.account_id, fund_id: l.fund_id || null })) } }));
      }
      delete g._subs;
    }
    const groupsOut = [...cats];
    // Consolidation: matched interfund balances are eliminated (every consolidated
    // column; in the by-fund view the Total column only, fund columns stay gross).
    if (type !== 'equity' && interfund && interfund.eliminated_any) {
      groupsOut.push({ kind: 'elimination', label: 'Less: interfund eliminations', lines: [],
        values: Object.fromEntries(columns.map((c) => [c.key, interfund.eliminated[c.key] === null ? null : (interfund.eliminated[c.key] ? -interfund.eliminated[c.key] : 0)])) });
    }
    if (unmapped.length) {
      const g = { kind: 'unmapped', label: 'Unmapped', lines: unmapped, values: sumCols(columns, unmapped), drill: { level: 'category', accounts: unmapped.map((l) => ({ account_id: l.account_id, fund_id: l.fund_id || null })) } };
      groupsOut.push(g);
    }
    const sec = { key: type, label, groups: groupsOut };
    // Fund balance: engine values only. Beginning = the equity accounts as the
    // engine reports them; current-year activity = the engine's computed
    // current-year net (it already includes a conversion's opening YTD).
    if (type === 'equity') {
      const accountsTotal = sumCols(columns, groupsOut.flatMap((g) => g.lines));
      const niVals = valuesFor((e, col) => { const r = e && e.sections.equity.find((x) => x.is_computed); if (!r) return 0; if (view === 'fund' && !col.is_total) return Number((r.by_fund || {})[col.fund_code] || 0); return r.balance_cents; });
      sec.fund_balance = {
        beginning: { label: 'Beginning fund balance', values: accountsTotal },
        current_year_activity: { label: 'Current-year activity', values: niVals, drill: { level: 'current_year_activity' } },
      };
      sec.total = { label: 'Total fund balance', values: sumColsVals(columns, [accountsTotal, niVals]) };
      // memo: fund split (engine fund totals), consolidated current column only
      sec.memo = view === 'fund' ? [] : (cur.funds || []).map((f) => ({ label: `${f.fund_name || f.fund_code} fund`, fund_code: f.fund_code,
        values: valuesFor((e) => (e && e.fund_totals[f.fund_code] ? e.fund_totals[f.fund_code].equity_cents : null)) }));
      // Tie-out: beginning + current-year activity = the engine's total equity.
      sec.tie_out = columns.map((col) => {
        const engTot = view === 'fund' ? (col.is_total ? cur.totals.equity_cents : (cur.fund_totals[col.fund_code] || {}).equity_cents) : (engine[col.key] ? engine[col.key].totals.equity_cents : null);
        const shown = sec.total.values[col.key];
        return { column: col.key, engine_total: engTot ?? null, shown, ties: engTot === null || engTot === undefined ? shown === null : shown === engTot };
      });
    } else {
      sec.total = { label: `Total ${label.toLowerCase()}`, values: sumCols(columns, groupsOut.flatMap((g) => g.lines)) };
      const elim = groupsOut.find((g) => g.kind === 'elimination');
      if (elim) sec.total.values = sumColsVals(columns, [sec.total.values, elim.values]);
    }
    sections.push(sec);
  }
  const liabEq = sumColsVals(columns, [sections[1].total.values, sections[2].total.values]);
  const totals = {
    assets: sections[0].total.values, liabilities: sections[1].total.values, fund_balance: sections[2].total.values, liabilities_and_fund_balance: liabEq,
    balanced: Object.fromEntries(columns.map((c) => [c.key, sections[0].total.values[c.key] === null ? null : sections[0].total.values[c.key] === liabEq[c.key]])),
  };
  // Every group ties to the engine: assets total = engine totals.assets_cents.
  const engineTie = columns.map((col) => {
    const e = view === 'fund' ? cur : engine[col.key];
    if (!e) return { column: col.key, ties: sections[0].total.values[col.key] === null };
    const engAssets = view === 'fund' && !col.is_total ? (e.fund_totals[col.fund_code] || {}).assets_cents : e.totals.assets_cents;
    const eliminated = interfund && interfund.eliminated_any ? Number(interfund.eliminated[col.key] || 0) : 0;
    return { column: col.key, engine_assets: engAssets, ...(eliminated ? { interfund_eliminated: eliminated } : {}), shown_assets: sections[0].total.values[col.key], ties: engAssets - eliminated === sections[0].total.values[col.key] };
  });
  if (!mapping.available) warnings.push({ code: 'mapping_unavailable', text: 'Balance-sheet categories are not set up yet (migration 505). Every account is listed under Unmapped and counted in every total.' });
  if (unmappedAll.length) warnings.push({ code: 'unmapped_accounts', count: unmappedAll.length, text: `${unmappedAll.length} account${unmappedAll.length === 1 ? ' is' : 's are'} not yet mapped to an approved balance-sheet category. ${unmappedAll.length === 1 ? 'It is' : 'They are'} listed under Unmapped and included in every total. Approve the mapping (or record an owner override) before a board packet can be finalized; the period must also be closed.` });
  for (const t of engineTie) if (!t.ties) warnings.push({ code: 'engine_tie_failed', column: t.column, text: `The ${t.column} column does not tie to the statement engine.` });

  const model = {
    model_version: MODEL_VERSION, kind: 'balance_sheet', view,
    community: { id: community.id, name: community.name, legal_name: community.legal_name || null },
    title: 'Balance Sheet', subtitle: `As of ${longDate(asOf)}`, basis: 'Accrual basis',
    period: { as_of: asOf, books_start: start },
    lifecycle: await lifecycle(supabase, community_id, asOf),
    columns, sections, totals, engine_tie: engineTie,
    ...(interfund ? { interfund: { pairs: interfund.pairs, eliminated: interfund.eliminated, eliminated_any: interfund.eliminated_any, imbalances: interfund.imbalances } } : {}),
    mapping: { available: mapping.available, approved_count: mapping.byAccount.size, unmapped: unmappedAll, mapping_complete: mapping.available && unmappedAll.length === 0 },
    warnings, generated_at: new Date(now).toISOString(),
  };
  cleanLabels(model);
  model.snapshot_sha256 = modelSha(model);
  return model;
}

// Interfund pairs: the SAME accounts the posting chokepoint bridges with
// (lib/accounting/interfund.js resolveInterfund): Operating's "due from <fund>"
// with the fund's "due to Operating", and the fund's "due from Operating" with
// Operating's "due to <fund>". A fund the posting resolver cannot pair (its four
// accounts are incomplete, e.g. a legacy Reserve set with a mis-tagged account) still has each
// well-formed two-account pair (partialInterfundPairs). A pair is eliminated only
// when the receivable equals the payable exactly; otherwise it is left gross and
// reported as an imbalance. Consolidated view: every column. By-fund view (Ed
// 2026-12-01): each fund column keeps its own due-to / due-from balances and only
// the Total column eliminates. Returns null when the community has no pair.
const fmtMoney = (c) => { const n = Number(c) / 100; const t = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); return n < 0 ? `(${t})` : t; };
async function interfundPairs(supabase, cid, { view, columns, colDefs, engine, cur }) {
  let resolved = null;
  try { resolved = await require('../accounting/interfund').resolveInterfund(supabase, cid); } catch (e) { console.warn('[statements] interfund resolve failed:', e.message); return null; }
  if (!resolved) return null;
  const { data: accts, error } = await supabase.from('chart_of_accounts').select('id, account_number, account_name, account_type, fund_id, is_active, is_summary').eq('community_id', cid).limit(5000);
  if (error) throw Object.assign(new Error(`interfund accounts: ${error.message}`), { code: error.code });
  const { data: funds } = await supabase.from('account_funds').select('id, fund_code, fund_name, is_active').eq('community_id', cid).limit(50);
  const A = new Map((accts || []).map((a) => [a.id, a])); const FC = new Map((funds || []).map((f) => [f.id, f.fund_code])); const FN = new Map((funds || []).map((f) => [f.id, f.fund_name || f.fund_code]));
  const ref = (id) => { const a = A.get(id) || {}; return { account_id: id, number: a.account_number || null, name: a.account_name || null }; };
  const bal = (e, id, sec) => (e ? e.sections[sec].filter((r) => !r.is_computed && r.account_id === id).reduce((t, r) => t + Number(r.balance_cents || 0), 0) : null);
  const pairs = [];
  for (const [fid, m] of Object.entries(resolved.map)) {
    const fc = FC.get(fid) || fid;
    const fn = FN.get(fid) || fc;
    pairs.push({ label: `${fn} owes Operating`, fund_code: fc, receivable: ref(m.oprDueFrom), payable: ref(m.fundDueTo) });
    pairs.push({ label: `Operating owes ${fn}`, fund_code: fc, receivable: ref(m.fundDueFrom), payable: ref(m.oprDueTo) });
  }
  const partial = require('../accounting/interfund').partialInterfundPairs(funds || [], accts || [], resolved.oprFundId, Object.keys(resolved.map || {}));
  for (const p of partial) {
    const fc = FC.get(p.fund_id) || p.fund_id; const fn = FN.get(p.fund_id) || fc;
    pairs.push({ label: p.direction === 'fund_owes_operating' ? `${fn} owes Operating` : `Operating owes ${fn}`, fund_code: fc, receivable: ref(p.receivable), payable: ref(p.payable) });
  }
  if (!pairs.length) return null;
  const eliminated = {}; const imbalances = []; let any = false;
  const cols = view === 'fund' ? [{ key: 'total', label: 'Total', e: cur }] : colDefs.map((c) => ({ key: c.key, label: c.label, e: engine[c.key] }));
  for (const c of columns) eliminated[c.key] = c.available === false ? null : 0;
  for (const p of pairs) {
    p.by_column = {};
    for (const c of cols) {
      if (!c.e) { p.by_column[c.key] = null; continue; }
      const R = bal(c.e, p.receivable.account_id, 'assets'); const P = bal(c.e, p.payable.account_id, 'liabilities');
      const status = R === P ? (R === 0 ? 'zero' : 'matched') : 'imbalance';
      p.by_column[c.key] = { receivable_cents: R, payable_cents: P, status };
      if (status === 'imbalance') imbalances.push({ label: p.label, column: c.key, column_label: c.label, receivable: p.receivable, payable: p.payable, receivable_cents: R, payable_cents: P });
      if (status === 'matched') { eliminated[c.key] += R; any = true; }   // by-fund view: cols is the Total column only
    }
  }
  return { pairs, eliminated, eliminated_any: any, imbalances };
}

// A column not available in trustEd is null at every level, including a group or
// section with no lines (an empty sum is not a zero).
const naCol = (c) => c.available === false;
function sumCols(columns, lines) { return Object.fromEntries(columns.map((c) => [c.key, naCol(c) ? null : sumN(lines.map((l) => l.values[c.key]))])); }
function sumColsVals(columns, valsList) { return Object.fromEntries(columns.map((c) => [c.key, naCol(c) ? null : sumN(valsList.map((v) => v[c.key]))])); }
function longDate(d) { const [y, m, dd] = day(d).split('-').map(Number); return `${['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'][m - 1]} ${dd}, ${y}`; }

// ======================================================= INCOME vs BUDGET
// fund: a fund code (OPR, RES, ...) or 'all'. Prior-year columns are included
// only when that period is available in trustEd.
// Interfund transfer configuration (migration 506) for a community's transfer
// accounts. Before 506 the columns do not exist: no account is configured and
// each transfer line stays in the fund it is posted to.
async function loadTransferConfig(supabase, community_id) {
  const acc = await supabase.from('chart_of_accounts').select('id, account_subtype, fund_id, interfund_from_fund_id, interfund_to_fund_id').eq('community_id', community_id).eq('account_subtype', 'interfund_transfer').limit(500);
  if (acc.error) { console.warn('[statements] interfund transfer configuration not available:', acc.error.message); return { accounts: new Map(), funds: [] }; }
  const funds = must(await supabase.from('account_funds').select('id, fund_code, fund_type, fund_name').eq('community_id', community_id).limit(50), 'account_funds');
  return { accounts: new Map((acc.data || []).map((a) => [a.id, a])), funds };
}

// One line per (transfer account, fund side) for the statement of `fund`, signed
// as that fund sees it (in +, out -). Budget: a configured account's budget is
// the amount moving from -> to (a negative revenue line or an expense line is
// the outgoing leg: the same rule as budget_fund_summary.classifyByFund). When
// it is the ONLY configured account for that from -> to pair, it is shown on
// both sides; when each fund has its own account (a transfer-out account and a
// transfer-in account), each account's budget stays on its own side. Actual: the
// posted lines in each fund, by fund effect (revenue +, expense -). Unconfigured
// or misconfigured transfer accounts stay in the fund they are posted to, with
// a warning when misconfigured. The consolidated statement ('all') shows every
// side, so a balanced transfer nets to zero.
function transferLines({ allRows, fund, cfg, mtdNA, ytdNA, warnings }) {
  const { transferConfig } = require('../forecast/working_forecast_data');
  const FC = new Map(cfg.funds.map((f) => [f.id, f.fund_code]));
  // "Transfer to Reserve Fund" / "Transfer from Operating Fund" (Ed 2026-10-12): named by fund,
  // never a negative revenue line.
  const FN = new Map(cfg.funds.map((f) => [f.id, /fund$/i.test(f.fund_name || '') ? f.fund_name : `${f.fund_name || f.fund_code} Fund`]));
  const rowsByAcct = new Map();
  for (const r of allRows) if (r.account_subtype === 'interfund_transfer') { if (!rowsByAcct.has(r.account_id)) rowsByAcct.set(r.account_id, []); rowsByAcct.get(r.account_id).push(r); }
  const keys = ['mtd_actual', 'mtd_budget', 'ytd_actual', 'ytd_budget', 'annual_budget'];
  const B = { mtd_budget: 'mtd_budget_cents', ytd_budget: 'ytd_budget_cents', annual_budget: 'annual_budget_cents' };
  const A = { mtd_actual: 'mtd_actual_cents', ytd_actual: 'ytd_actual_cents' };
  const configured = new Map();   // account_id -> transfer
  for (const [id, rs] of rowsByAcct) {
    const a = cfg.accounts.get(id); if (!a) continue;
    const c = transferConfig(a, cfg.funds);
    if (c.transfer) configured.set(id, c.transfer);
    else if (c.transfer_config_error) warnings.push({ code: 'transfer_config_invalid', text: `${rs[0].account_number} ${rs[0].account_name}: ${c.transfer_config_error}; shown in the fund it is posted to.` });
  }
  const pairCount = new Map();
  for (const t of configured.values()) { const k = `${t.from_fund_id}>${t.to_fund_id}`; pairCount.set(k, (pairCount.get(k) || 0) + 1); }
  const out = [];
  const want = (code) => fund === 'all' || code === fund;
  const mk = (r0, fundId, code, values, side) => {
    values.mtd_var = values.mtd_actual === null ? null : values.mtd_actual - values.mtd_budget;
    values.ytd_var = values.ytd_actual === null ? null : values.ytd_actual - values.ytd_budget;
    return { kind: 'account', is_transfer: true, account_id: r0.account_id, account_number: r0.account_number, account_name: side || r0.account_name, gl_account_name: r0.account_name, fund_id: fundId, fund_code: code,
      values, drill: { level: 'account', account_id: r0.account_id, fund_id: fundId } };
  };
  for (const [id, rs] of rowsByAcct) {
    const t = configured.get(id);
    if (!t) {
      for (const r of rs) { const code = r.fund_code || 'OPR'; if (!want(code)) continue;
        const k = r.account_type === 'revenue' ? 1 : -1; const v = {};
        for (const key of keys) { const src = r[A[key] || B[key]]; v[key] = src === null || src === undefined ? (A[key] ? null : 0) : src * k; }
        out.push(mk(r, r.fund_id || null, code, v, null)); }
      continue;
    }
    const single = pairCount.get(`${t.from_fund_id}>${t.to_fund_id}`) === 1;
    // amount moving from -> to, per budget measure (positive)
    const moving = (r, col) => { const v = Number(r[col] || 0); const isExp = r.account_type === 'expense'; const outgoing = isExp || Number(r.annual_budget_cents || 0) < 0; return outgoing ? (isExp ? v : -v) : v; };
    const sides = [[t.from_fund_id, -1, `Transfer to ${FN.get(t.to_fund_id) || t.to_fund_code}`], [t.to_fund_id, 1, `Transfer from ${FN.get(t.from_fund_id) || t.from_fund_code}`]];
    for (const [fid, sign, label] of sides) {
      const code = FC.get(fid); if (!want(code)) continue;
      const here = rs.filter((r) => r.fund_id === fid);
      const budgetRows = single ? rs : here;
      if (!single && !here.length) continue;
      const v = {};
      for (const key of Object.keys(B)) v[key] = sign * budgetRows.reduce((s, r) => s + moving(r, B[key]), 0);
      for (const key of Object.keys(A)) {
        const na = key === 'mtd_actual' ? mtdNA : ytdNA;
        v[key] = na ? null : here.reduce((s, r) => addN(s, r[A[key]] === null || r[A[key]] === undefined ? (r[A[key]] === null ? null : 0) : (r.account_type === 'revenue' ? 1 : -1) * r[A[key]]), 0);
      }
      out.push(mk(rs[0], fid, code, v, label));
    }
  }
  // A transfer line with nothing in any column is not shown (presentation only).
  const nonzero = (l) => keys.some((k) => l.values[k] !== null && l.values[k] !== undefined && Number(l.values[k]) !== 0);
  return out.filter(nonzero).sort((x, y) => String(x.account_number).localeCompare(String(y.account_number)) || String(x.fund_code).localeCompare(String(y.fund_code)));
}

async function buildIncomeBudgetModel(supabase, { community_id, period_end, fund = 'all', now = new Date() }) {
  if (!community_id || !period_end) throw Object.assign(new Error('community_id_and_period_end_required'), { code: 'invalid_input' });
  const end = day(period_end);
  const { loadReportMapping } = require('../accounting/report_categories');
  const [community, bva, mapping] = await Promise.all([
    loadCommunity(supabase, community_id),
    FS.budgetVsActual({ community_id, period_end: end }),
    loadReportMapping(supabase, community_id),
  ]);
  const rows = (bva.rows || []).filter((r) => fund === 'all' || (r.fund_code || 'OPR') === fund);

  // Prior year (same month + YTD) only when available.
  const pyEnd = `${Number(end.slice(0, 4)) - 1}${end.slice(4)}`;
  let prior = null, priorNote = null;
  const py = await FS.budgetVsActual({ community_id, period_end: pyEnd });
  const pyAvail = py.availability && py.availability.mtd.status === 'available' && py.availability.ytd.status === 'available';
  if (pyAvail) prior = new Map((py.rows || []).map((r) => [`${r.account_id}|${r.fund_id || ''}`, r]));
  else priorNote = `Prior-year comparison is hidden: ${longDate(pyEnd).replace(/ \d+,/, '')} is not available in TrustEd.`;

  // Board layout (Ed 2026-10-11): seven numeric columns on one statement:
  // Current month (actual, budget, variance), Year to date (actual, budget,
  // variance) and the Annual budget. No percentage columns. The column band
  // (month / YTD / annual) is the column's `band`. Prior-year figures, when
  // available, stay in the model (values) but are not printed.
  const columns = [
    { key: 'mtd_actual', label: 'Actual', band: 'Current month' }, { key: 'mtd_budget', label: 'Budget', band: 'Current month' }, { key: 'mtd_var', label: 'Variance', band: 'Current month', is_var: true },
    { key: 'ytd_actual', label: 'Actual', band: 'Year to date' }, { key: 'ytd_budget', label: 'Budget', band: 'Year to date' }, { key: 'ytd_var', label: 'Variance', band: 'Year to date', is_var: true },
    { key: 'annual_budget', label: 'Budget', band: 'Annual' },
  ];
  // No approved budget for the year: the budget is not available (n/a), never a zero budget
  // with the whole actual reported as a variance.
  const noBudget = !bva.has_budget;
  const lineValues = (r) => {
    const v = {
      mtd_actual: r.mtd_actual_cents, mtd_budget: noBudget ? null : r.mtd_budget_cents, mtd_var: noBudget ? null : r.mtd_variance_cents,
      ytd_actual: r.ytd_actual_cents, ytd_budget: noBudget ? null : r.ytd_budget_cents, ytd_var: noBudget ? null : r.ytd_variance_cents,
      annual_budget: noBudget ? null : (r.annual_budget_cents || 0),
    };
    if (prior) { const p = prior.get(`${r.account_id}|${r.fund_id || ''}`); v.py_mtd_actual = p ? p.mtd_actual_cents : 0; v.py_ytd_actual = p ? p.ytd_actual_cents : 0; }
    return v;
  };
  const sumKeys = columns.filter((c) => !c.is_pct).map((c) => c.key);
  // A period not available in trustEd has no actual at any level, even when it
  // has no account rows to carry the null up (an empty sum is not a zero).
  const mtdNA = !!(bva.availability && bva.availability.mtd && bva.availability.mtd.status === 'not_available');
  const ytdNA = !!(bva.availability && bva.availability.ytd && bva.availability.ytd.status === 'not_available');
  const totalOf = (lines, type) => {
    const t = Object.fromEntries(sumKeys.map((k) => [k, sumN(lines.map((l) => l.values[k]))]));
    if (mtdNA) t.mtd_actual = null;
    if (ytdNA) t.ytd_actual = null;
    // Variance of a total is computed from the total's own actual and budget (same convention).
    t.mtd_var = t.mtd_actual === null || t.mtd_budget === null ? null : favorableVariance(type, t.mtd_budget, t.mtd_actual);
    t.ytd_var = t.ytd_actual === null || t.ytd_budget === null ? null : favorableVariance(type, t.ytd_budget, t.ytd_actual);
    return t;
  };

  // Interfund transfers (account_subtype 'interfund_transfer': a reserve
  // contribution out of Operating and into Reserve) are neither revenue nor
  // expense: they print below the excess of revenue over expenses, signed as
  // the fund sees them (in +, out -), with variance = actual - budget so an
  // unpaid contribution is unfavorable to the receiving fund. (Ed 2026-10-11.)
  const isTransfer = (r) => r.account_subtype === 'interfund_transfer';
  const sections = [];
  for (const [type, label] of [['revenue', 'Revenue'], ['expense', 'Expenses']]) {
    const shown = (r) => [r.mtd_actual_cents, r.mtd_budget_cents, r.ytd_actual_cents, r.ytd_budget_cents, r.annual_budget_cents].some((x) => x !== null && x !== undefined && Number(x) !== 0);
    const lines = rows.filter((r) => r.account_type === type && !isTransfer(r) && shown(r)).map((r) => ({
      kind: 'account', account_id: r.account_id, account_number: r.account_number, account_name: r.account_name, fund_id: r.fund_id || null, fund_code: r.fund_code || null,
      values: lineValues(r), ytd_carryforward: r.ytd_carryforward_cents || 0,
      drill: { level: 'account', account_id: r.account_id, fund_id: r.fund_id || null },
    }));
    const groups = new Map(); const unmapped = [];
    for (const l of lines) {
      const m = mapping.byAccount.get(l.account_id);
      if (!m || m.top.section !== type) { l.mapping = { status: 'unmapped' }; unmapped.push(l); continue; }
      if (!groups.has(m.top.id)) groups.set(m.top.id, { kind: 'category', category_id: m.top.id, label: m.top.report_label || m.top.name, display_order: m.top.display_order, lines: [] });
      groups.get(m.top.id).lines.push(l);
    }
    // Without any income-statement categories, each account is its own line (nothing inferred).
    const cats = mapping.has_mapping ? [...groups.values()].sort((a, b) => (a.display_order ?? 100) - (b.display_order ?? 100) || a.label.localeCompare(b.label)) : [];
    const ungrouped = mapping.has_mapping ? unmapped : lines;
    for (const g of cats) { g.lines.sort((a, b) => String(a.account_number).localeCompare(String(b.account_number))); g.values = totalOf(g.lines, type); g.drill = { level: 'category', accounts: g.lines.map((l) => ({ account_id: l.account_id, fund_id: l.fund_id })) }; }
    // The configured second level (a category's subcategories, e.g. Landscaping > Landscape
    // maintenance): each subcategory is a subgroup with its own subtotal; accounts mapped to the
    // category itself form an unlabelled subgroup. Order is the configured display order.
    for (const g of cats) {
      const subs = new Map(); const direct = [];
      for (const l of g.lines) {
        const m = mapping.byAccount.get(l.account_id);
        if (!m.sub) { direct.push(l); continue; }
        l.subcategory_id = m.sub.id;
        if (!subs.has(m.sub.id)) subs.set(m.sub.id, { category_id: m.sub.id, label: m.sub.report_label || m.sub.name, display_order: m.sub.display_order, lines: [] });
        subs.get(m.sub.id).lines.push(l);
      }
      if (!subs.size) continue;
      const sg = [...subs.values()].sort((a, b) => (a.display_order ?? 100) - (b.display_order ?? 100) || a.label.localeCompare(b.label));
      for (const s of sg) { s.values = totalOf(s.lines, type); s.drill = { level: 'category', accounts: s.lines.map((l) => ({ account_id: l.account_id, fund_id: l.fund_id })) }; }
      g.subgroups = [...(direct.length ? [{ category_id: null, label: null, display_order: null, lines: direct, values: totalOf(direct, type) }] : []), ...sg];
    }
    // A section whose only category IS the section (LOPF: Revenue > Assessments, Interest
    // income, ...) presents its subcategories as the categories; a second "Revenue" heading
    // inside Revenue says nothing.
    const sameAsSection = (g) => String(g.label).trim().toLowerCase().replace(/s$/, '') === label.toLowerCase().replace(/s$/, '');
    if (cats.length === 1 && cats[0].subgroups && sameAsSection(cats[0])) {
      const only = cats.pop();
      for (const s of only.subgroups) cats.push(s.label ? { kind: 'category', category_id: s.category_id, label: s.label, display_order: s.display_order, lines: s.lines, values: s.values, drill: s.drill }
        : { kind: 'accounts', label: 'Accounts', lines: s.lines, values: s.values, drill: { level: 'category', accounts: s.lines.map((l) => ({ account_id: l.account_id, fund_id: l.fund_id })) } });
    }
    const out = [...cats];
    if (ungrouped.length) out.push({ kind: mapping.has_mapping ? 'unmapped' : 'accounts', label: mapping.has_mapping ? 'Unmapped' : 'Accounts', lines: ungrouped, values: totalOf(ungrouped, type), drill: { level: 'category', accounts: ungrouped.map((l) => ({ account_id: l.account_id, fund_id: l.fund_id })) } });
    sections.push({ key: type, label, groups: out, total: { label: `Total ${label.toLowerCase()}`, values: totalOf(lines, type) } });
  }
  const net = {};
  for (const k of sumKeys) net[k] = addN(sections[0].total.values[k], sections[1].total.values[k] === null ? null : -sections[1].total.values[k]);
  // Net variance: (net actual - net budget) is favorable-positive for a net figure.
  net.mtd_var = net.mtd_actual === null || net.mtd_budget === null ? null : net.mtd_actual - net.mtd_budget;
  net.ytd_var = net.ytd_actual === null || net.ytd_budget === null ? null : net.ytd_actual - net.ytd_budget;

  let transfers = null, change = null, priorPeriod = null;
  const transferWarnings = [];
  if (noBudget) transferWarnings.push({ code: 'no_approved_budget', text: `No approved budget is recorded in trustEd for fiscal year ${end.slice(0, 4)}. Budget and variance columns show n/a until the board-approved budget is entered.` });
  // Prior-period items recorded this month: shown apart, by account, signed by
  // their effect on the fund balance (revenue +, expense -). Month only: year to
  // date already carries them in their accounts.
  const pRows = rows.filter((r) => !isTransfer(r) && Number(r.mtd_prior_period_cents || 0) !== 0);
  if (pRows.length && !mtdNA) {
    const pLines = pRows.map((r) => { const k = r.account_type === 'revenue' ? 1 : -1; const amt = k * Number(r.mtd_prior_period_cents);
      return { kind: 'account', account_id: r.account_id, account_number: r.account_number, account_name: r.account_name, fund_id: r.fund_id || null, fund_code: r.fund_code || null,
        values: { mtd_actual: amt, mtd_budget: 0, mtd_var: null, ytd_actual: 0, ytd_budget: 0, ytd_var: null, annual_budget: 0 }, drill: { level: 'account', account_id: r.account_id, fund_id: r.fund_id || null } }; })
      .sort((x, y) => String(x.account_number).localeCompare(String(y.account_number)));
    const pv = { mtd_actual: pLines.reduce((t, l) => t + l.values.mtd_actual, 0), mtd_budget: 0, mtd_var: null, ytd_actual: 0, ytd_budget: 0, ytd_var: null, annual_budget: 0 };
    priorPeriod = { key: 'prior_period', label: 'Prior-period items recorded this month', groups: [{ kind: 'category', label: 'Pre-cutover activity', lines: pLines, values: pv }], total: { label: 'Total prior-period items', values: pv } };
  }
  // Which fund each transfer touches comes from the account's configuration
  // (migration 506: interfund_from_fund_id / interfund_to_fund_id), the same
  // definition the budget summary and the working forecast use
  // (lib/accounting/budget_fund_summary.js). A budget recorded on ONE account
  // (e.g. Canyon Gate 4010, a negative line in Reserve = the outgoing leg) is a
  // transfer out of the from-fund and into the to-fund: each fund's statement
  // shows its side. Actuals come from the fund on each posted GL line.
  const tCfg = await loadTransferConfig(supabase, community_id);
  const tLines = transferLines({ allRows: bva.rows || [], fund, cfg: tCfg, mtdNA, ytdNA, warnings: transferWarnings });
  let transferMemo = null;
  if (tLines.length) {
    const tv = Object.fromEntries(sumKeys.map((k) => [k, sumN(tLines.map((l) => l.values[k]))]));
    if (mtdNA) tv.mtd_actual = null; if (ytdNA) tv.ytd_actual = null;
    tv.mtd_var = tv.mtd_actual === null ? null : tv.mtd_actual - tv.mtd_budget; tv.ytd_var = tv.ytd_actual === null ? null : tv.ytd_actual - tv.ytd_budget;
    const offsets = sumKeys.every((k) => tv[k] === null || Number(tv[k]) === 0);
    if (fund === 'all' && offsets) {
      // The whole association: a transfer between its own funds is neither revenue nor expense
      // and nets to zero, so it is not presented; a memo states what moved (or was budgeted).
      const outLines = tLines.filter((l) => Number(l.values.annual_budget || 0) < 0 || Number(l.values.ytd_actual || 0) < 0);
      const amt = (k) => outLines.reduce((s, l) => s + Math.abs(Number(l.values[k] || 0)), 0);
      transferMemo = { annual_budget: amt('annual_budget'), ytd_budget: amt('ytd_budget'), ytd_actual: amt('ytd_actual'), lines: outLines.map((l) => { const fd = (tCfg.funds || []).find((x) => x.id === l.fund_id); const nm = fd ? (/fund$/i.test(fd.fund_name || '') ? fd.fund_name : `${fd.fund_name || fd.fund_code} Fund`) : null; return nm ? `${nm}: ${l.account_name}` : l.account_name; }) };
    } else {
      transfers = { key: 'transfers', label: 'Interfund transfers', groups: [{ kind: 'category', label: 'Transfers', lines: tLines, values: tv }], total: { label: 'Total interfund transfers', values: tv, is_transfer: true } };
      const cv = {};
      for (const k of sumKeys) cv[k] = addN(net[k], tv[k]);
      cv.mtd_var = cv.mtd_actual === null ? null : cv.mtd_actual - cv.mtd_budget; cv.ytd_var = cv.ytd_actual === null ? null : cv.ytd_actual - cv.ytd_budget;
      change = { label: 'Net change in fund balance after transfers', values: cv };
      if (fund === 'all') transferWarnings.push({ code: 'transfers_do_not_offset', text: 'Interfund transfers do not net to zero across the funds; review the transfer accounts before distributing.' });
    }
  }
  if (priorPeriod) {
    const base = change ? change.values : net;
    const cv = Object.assign({}, base);
    cv.mtd_actual = base.mtd_actual === null ? null : base.mtd_actual + priorPeriod.total.values.mtd_actual;
    cv.mtd_var = cv.mtd_actual === null ? null : cv.mtd_actual - cv.mtd_budget;
    change = { label: change ? change.label : 'Net change in fund balance', values: cv };
  }
  const carry = (bva.carryforward && bva.carryforward.windows && bva.carryforward.windows[0]) || null;
  const carryRev = rows.filter((r) => r.account_type === 'revenue' && !isTransfer(r)).reduce((t, r) => t + (r.ytd_carryforward_cents || 0), 0);
  const carryExp = rows.filter((r) => r.account_type === 'expense' && !isTransfer(r)).reduce((t, r) => t + (r.ytd_carryforward_cents || 0), 0);
  const notes = [];
  if (bva.availability && bva.availability.mtd.note) notes.push({ code: 'month_availability', text: `Month: ${bva.availability.mtd.note}` });
  if (bva.availability && bva.availability.ytd.note) notes.push({ code: 'ytd_availability', text: `Year to date: ${bva.availability.ytd.note}` });
  if (priorNote) notes.push({ code: 'prior_year_hidden', text: priorNote });
  if (transferMemo) notes.push({ code: 'transfers_offset', text: `Interfund transfers are not association revenue or expense and net to zero across the funds, so they are not shown here: ${transferMemo.lines.join('; ')} (annual budget $${(transferMemo.annual_budget / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })}; year to date budget $${(transferMemo.ytd_budget / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })}, actual $${(transferMemo.ytd_actual / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })}). Each fund's statement shows its side.` });
  if (transfers) notes.push({ code: 'transfer_variance', text: 'Transfer variance is actual minus budget as the fund sees it (a transfer budgeted but not yet made shows the amount not yet transferred). It is not an operating favorable or unfavorable result.' });
  if (carry && (carryRev || carryExp)) notes.push({ code: 'carryforward', text: `Year-to-date actuals include ${carry.label}.` });
  if (priorPeriod) notes.push({ code: 'prior_period', text: `Prior-period items recorded this month (activity from before the books moved to trustEd, carried to the cutover date, or corrections of it) are shown below the excess of revenue over expenses and excluded from the month's operating results; year-to-date figures include them in their accounts.` });
  let fundLabel = fund === 'all' ? 'All funds' : `${fund} fund`;
  if (fund !== 'all') {
    const { data: fr, error: fe } = await supabase.from('account_funds').select('fund_name').eq('community_id', community_id).eq('fund_code', fund).limit(1);
    if (!fe && fr && fr[0] && fr[0].fund_name) fundLabel = /fund$/i.test(fr[0].fund_name) ? fr[0].fund_name : `${fr[0].fund_name} Fund`;
  }

  const model = {
    model_version: MODEL_VERSION, kind: 'income_budget', fund,
    community: { id: community.id, name: community.name, legal_name: community.legal_name || null },
    title: 'Statement of Revenues and Expenses vs. Budget', subtitle: `${fundLabel} · month and year to date ended ${longDate(end)}`, basis: 'Accrual basis',
    period: { period_end: end, month_start: `${end.slice(0, 7)}-01`, year_start: `${end.slice(0, 4)}-01-01`, prior_year_included: !!prior },
    lifecycle: await lifecycle(supabase, community_id, end),
    variance_convention: 'favorable_positive', has_budget: !!bva.has_budget,
    columns, sections: sections.map((s) => ({ ...s, suppressed: !s.groups.length })),
    net: { label: fund === 'all' ? 'Association net income (all funds)' : fund === 'OPR' ? (transfers ? 'Operating net income before transfers' : 'Operating net income') : (transfers ? `${fundLabel} net income before transfers` : `${fundLabel} net income`), values: net },
    ...(transfers ? { transfers } : {}), ...(priorPeriod ? { prior_period: priorPeriod } : {}), ...(change ? { change } : {}),
    carryforward: carry && (carryRev || carryExp) ? { label: carry.label, through: carry.through, revenue: carryRev, expense: carryExp } : null,
    mapping: { has_mapping: mapping.has_mapping },
    notes, warnings: transferWarnings, generated_at: new Date(now).toISOString(),
  };
  cleanLabels(model);
  model.snapshot_sha256 = modelSha(model);
  return model;
}

// ======================================================= RESERVE FUND ACTIVITY
// The board schedule for a reserve (or any non-operating) fund, from posted GL
// data only (Ed 2026-10-11): the fund balance roll-forward (beginning, funding
// and investment income by category, expenditures by category, ending, tied to
// the balance sheet), every expenditure as posted (date, description, account,
// amount), and the interfund position. No project detail is inferred: the
// detail lines are the posted entries' own descriptions.
async function buildReserveActivityModel(supabase, { community_id, period_end, fund = 'RES', now = new Date() }) {
  if (!community_id || !period_end) throw Object.assign(new Error('community_id_and_period_end_required'), { code: 'invalid_input' });
  const end = day(period_end);
  const monthStart = `${end.slice(0, 7)}-01`, yearStart = `${end.slice(0, 4)}-01-01`;
  const [community, inc, bs] = await Promise.all([
    loadCommunity(supabase, community_id),
    buildIncomeBudgetModel(supabase, { community_id, period_end: end, fund, now }),
    buildBalanceSheetModel(supabase, { community_id, as_of: end, view: 'fund', now }),
  ]);
  const colKey = `fund:${fund}`;
  const eq = bs.sections.find((x) => x.key === 'equity');
  const ending = eq ? eq.total.values[colKey] : null;
  const yearBeginning = eq && eq.fund_balance ? eq.fund_balance.beginning.values[colKey] : null;
  const columns = [{ key: 'mtd', label: 'Current month' }, { key: 'ytd', label: 'Year to date' }];
  const v = (mtd, ytd) => ({ mtd, ytd });
  const rev = inc.sections.find((x) => x.key === 'revenue'), exp = inc.sections.find((x) => x.key === 'expense');
  const asGroup = (g, sign) => ({ kind: 'category', category_id: g.category_id || null, label: g.label, display_order: g.display_order ?? null,
    values: v(g.values.mtd_actual === null ? null : sign * g.values.mtd_actual, g.values.ytd_actual === null ? null : sign * g.values.ytd_actual),
    lines: g.lines.map((l) => ({ kind: 'account', account_id: l.account_id, account_number: l.account_number, account_name: l.account_name, fund_id: l.fund_id, fund_code: l.fund_code,
      values: v(l.values.mtd_actual === null ? null : sign * l.values.mtd_actual, l.values.ytd_actual === null ? null : sign * l.values.ytd_actual), drill: l.drill })) });
  const fin = inc.change || inc.net;
  const netMtd = fin.values.mtd_actual, netYtd = fin.values.ytd_actual;
  const monthBeginning = ending === null || netMtd === null ? null : ending - netMtd;
  const rollGroups = [
    { kind: 'category', label: 'Beginning fund balance', values: v(monthBeginning, yearBeginning), lines: [] },
    ...(inc.transfers ? inc.transfers.groups.map((g) => Object.assign(asGroup(g, 1), { label: 'Interfund transfers in (out)' })) : []),
    ...(inc.prior_period ? inc.prior_period.groups.map((g) => Object.assign(asGroup(g, 1), { label: 'Prior-period items recorded this month', values: v(g.values.mtd_actual, 0) })) : []),
    ...rev.groups.map((g) => asGroup(g, 1)),
    ...exp.groups.map((g) => asGroup(g, -1)),
  ];
  const sections = [{ key: 'rollforward', label: 'Fund balance roll-forward', groups: rollGroups, total: { label: 'Ending fund balance', values: v(ending, ending) } }];

  // Every expenditure as posted, year to date, by account.
  const accIds = exp.groups.flatMap((g) => g.lines.map((l) => l.account_id));
  const fundIds = [...new Set(exp.groups.flatMap((g) => g.lines.map((l) => l.fund_id)).filter(Boolean))];
  if (accIds.length) {
    const { fetchAllQuery } = require('../db/fetch_all');
    const { countsInGl } = require('../accounting/je_status');
    let rows = await fetchAllQuery(() => {
      let q = supabase.from('journal_entry_lines').select('id, account_id, fund_id, debit_cents, credit_cents, memo, journal_entries!inner(id, reference, posting_date, description, status, void_reversal_je_id, source_module, community_id)')
        .in('account_id', accIds).eq('journal_entries.community_id', community_id).gte('journal_entries.posting_date', yearStart).lte('journal_entries.posting_date', end);
      if (fundIds.length) q = q.in('fund_id', fundIds);
      return q;
    }, { orderBy: 'id' });
    rows = rows.filter((r) => countsInGl(r.journal_entries) && r.journal_entries.source_module !== 'opening_entry');
    // A correction voided and re-posted within the same month nets to zero: the
    // board sees each invoice once, as re-posted. The voided entry and its
    // reversal stay in the general ledger (the audit trail), never deleted.
    rows = require('../accounting/je_status').dropSameMonthVoidPairs(rows);
    const detailGroups = [];
    for (const g of exp.groups) for (const l of g.lines) {
      const mine = rows.filter((r) => r.account_id === l.account_id).sort((a, b) => String(a.journal_entries.posting_date).localeCompare(String(b.journal_entries.posting_date)) || String(a.journal_entries.reference).localeCompare(String(b.journal_entries.reference)));
      if (!mine.length) continue;
      const lines = mine.map((r) => { const amt = Number(r.debit_cents) - Number(r.credit_cents); const d = r.journal_entries.posting_date;
        return { kind: 'entry', account_id: l.account_id, account_number: shortUs(d), account_name: (r.memo && r.memo.trim()) || r.journal_entries.description || r.journal_entries.reference,
          entry_reference: r.journal_entries.reference, values: v(d >= monthStart ? amt : 0, amt), drill: { level: 'entry', je_id: r.journal_entries.id } }; });
      const sum = (k) => lines.reduce((t, x) => t + x.values[k], 0);
      detailGroups.push({ kind: 'category', label: `${l.account_number} ${l.account_name}`, values: v(sum('mtd'), sum('ytd')), lines });
    }
    if (detailGroups.length) {
      const tot = (k) => detailGroups.reduce((t, g) => t + g.values[k], 0);
      sections.push({ key: 'expenditures', label: 'Expenditures as posted', groups: detailGroups, total: { label: 'Total expenditures', values: v(tot('mtd'), tot('ytd')) } });
    }
  }

  const notes = [];
  const warnings = [];
  // Only the pairs that involve THIS fund: its code in the pair label, or its
  // name in either account's name.
  const pairFundName = ((bs.columns.find((c) => c.key === colKey) || {}).label || fund).toLowerCase();
  const pairs = ((bs.interfund && bs.interfund.pairs) || []).filter((p) => p.label.split(/\s+/).includes(fund)
    || `${p.receivable.name} ${p.payable.name}`.toLowerCase().includes(pairFundName));
  for (const p of pairs) {
    const bal = p.by_column && (p.by_column.total || p.by_column[colKey]);
    if (bal && bal.receivable_cents) notes.push({ code: 'interfund', text: `${p.label}: ${p.receivable.number} ${p.receivable.name} / ${p.payable.number} ${p.payable.name} ${money2(bal.receivable_cents)} at ${longDate(end)} (${bal.status}).` });
  }
  // The roll-forward must tie: beginning + year-to-date activity = ending.
  if (yearBeginning !== null && netYtd !== null && ending !== null && yearBeginning + netYtd !== ending) {
    warnings.push({ code: 'rollforward_tie', text: `Roll-forward does not tie: beginning ${money2(yearBeginning)} + activity ${money2(netYtd)} differs from the balance sheet ${money2(ending)}. Do not distribute.` });
  }
  for (const n of inc.notes || []) if (n.code === 'carryforward') notes.push(n);
  const fundName = (bs.columns.find((c) => c.key === colKey) || {}).label || fund;
  const model = {
    model_version: MODEL_VERSION, kind: 'reserve_activity', fund,
    community: { id: community.id, name: community.name, legal_name: community.legal_name || null },
    title: `${fundName} Fund Activity`, subtitle: `Month and year to date ended ${longDate(end)}`, basis: 'Accrual basis',
    period: { period_end: end, month_start: monthStart, year_start: yearStart },
    lifecycle: await lifecycle(supabase, community_id, end),
    columns, sections, notes, warnings, generated_at: new Date(now).toISOString(),
  };
  cleanLabels(model);
  model.snapshot_sha256 = modelSha(model);
  return model;
}
function shortUs(d) { const [y, m, dd] = day(d).split('-'); return `${m}/${dd}/${y}`; }
function money2(c) { const n = Number(c) || 0; const s = (Math.abs(n) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); return n < 0 ? `($${s})` : `$${s}`; }

// ======================================================= PROPOSED BUDGET
// The board's proposed-budget statement for one fund (Ed 2026-10-11): every
// account under the same reporting categories as the monthly statements, with
// the base year's approved budget, actual to date and projection (the working
// forecast: actual through as_of + the remaining approved budget) beside the
// target year's draft budget. Funds are separate. A transfer between funds is
// never revenue or expense: it uses the account's from / to configuration
// (budget_fund_summary.classifyByFund, the same classification as the board
// portal and the working forecast) and prints below the excess of revenue over
// expenses. summary: category totals only. Nothing here invents an amount: the
// proposed column is the saved draft budget, line for line.
async function buildProposedBudgetModel(supabase, { community_id, target_year, as_of, fund = 'OPR', budget_id = null, summary = false, now = new Date() }) {
  if (!community_id || !target_year || !as_of) throw Object.assign(new Error('community_id_target_year_and_as_of_required'), { code: 'invalid_input' });
  const D = require('../forecast/working_forecast_data'); const W = require('../forecast/working_forecast');
  const { classifyByFund } = require('../accounting/budget_fund_summary');
  const { loadReportMapping } = require('../accounting/report_categories');
  const ty = Number(target_year), by = ty - 1, asOf = day(as_of);
  const [community, input, mapping] = await Promise.all([loadCommunity(supabase, community_id), D.loadWorkingForecastInput(supabase, { community_id, target_year: ty, as_of: asOf }), loadReportMapping(supabase, community_id)]);
  const wf = W.buildWorkingForecast(input, { now });
  let bq = supabase.from('community_budgets').select('id, fiscal_year, status').eq('community_id', community_id).eq('fiscal_year', ty);
  if (budget_id) bq = bq.eq('id', budget_id);
  const budgets = must(await bq.order('created_at', { ascending: false }).limit(10), 'community_budgets');
  const draft = budgets.find((b) => b.status === 'draft') || (budget_id ? budgets[0] : null);
  if (!draft) throw Object.assign(new Error(`no draft ${ty} budget`), { code: 'not_found' });
  // With migration 521 each draft line also records WHY its amount is what it is; the
  // detailed statement prints it as a Basis column (lib/accounting/budget_line_basis.js).
  const LB = require('../accounting/budget_line_basis');
  const dl = await LB.selectWithBasis((cols) => supabase.from('budget_line_items').select(cols).eq('budget_id', draft.id).limit(2000), 'account_id, fund_id, annual_amount_cents');
  const draftLines = must(dl, 'budget_line_items');
  const showBasis = dl.basis_available && !summary;
  const clipB = (x, n) => { const v = String(x || '').replace(/s+/g, ' ').trim(); return v.length > n ? `${v.slice(0, n - 1)}…` : v; };
  const basisBy = new Map(draftLines.map((l) => { const b = LB.pickBasis(l);
    const text = b.amount_basis ? `${LB.BASIS_LABEL[b.amount_basis] || b.amount_basis}${b.amount_calc ? `: ${clipB(b.amount_calc, 240)}` : ''}` : 'Not recorded';
    return [l.account_id, b.needs_review ? `${text}. Needs review${b.review_note ? `: ${clipB(b.review_note, 160)}` : ''}` : text]; }));
  const withBasis = (values, accountId) => (showBasis ? { ...values, basis: basisBy.get(accountId) || 'Not in the draft' } : values);
  const coaQ = (cols) => supabase.from('chart_of_accounts').select(cols).eq('community_id', community_id).in('account_type', ['revenue', 'expense']).limit(5000);
  let coaR = await coaQ('id, account_number, account_name, account_type, account_subtype, fund_id, interfund_from_fund_id, interfund_to_fund_id');
  if (coaR.error && /interfund_|does not exist|schema cache/i.test(coaR.error.message || '')) coaR = await coaQ('id, account_number, account_name, account_type, account_subtype, fund_id');
  const accounts = must(coaR, 'chart_of_accounts');
  const funds = must(await supabase.from('account_funds').select('id, fund_code, fund_name, fund_type, display_order').eq('community_id', community_id).limit(50), 'account_funds');
  const A = new Map(accounts.map((a) => [a.id, a]));
  const fundOf = (accountId, fundId) => fundId || (A.get(accountId) || {}).fund_id || null;
  // One row per (account, fund): base year from the forecast, target year from the draft.
  const rows = new Map();
  const row = (accountId, fundId) => {
    const k = `${accountId}|${fundOf(accountId, fundId) || ''}`;
    if (!rows.has(k)) rows.set(k, { account_id: accountId, fund_id: fundOf(accountId, fundId), appr: 0, ytd: 0, proj: 0, prop: 0 });
    return rows.get(k);
  };
  for (const l of wf.lines) { const r = row(l.account_id, l.fund_id); const b = l.base_year || {}; r.appr += Number(b.approved_budget_cents || 0); r.ytd += Number(b.ytd_actual_cents || 0); r.proj += Number(b.current_forecast_cents || 0); }
  for (const l of draftLines) row(l.account_id, l.fund_id).prop += Number(l.annual_amount_cents || 0);
  const c = classifyByFund({ rows: [...rows.values()], accounts, funds, measures: ['prop', 'appr', 'ytd', 'proj'] });
  const f = funds.find((x) => x.fund_code === fund);
  if (!f) throw Object.assign(new Error(`fund ${fund} not found`), { code: 'not_found' });
  const g = c.funds.find((x) => x.fund_id === f.id) || { revenue: [], expense: [], transfers: [] };
  const K = ['appr', 'ytd', 'proj', 'prop', 'chg'];
  const vals = (r) => ({ appr: r.appr, ytd: r.ytd, proj: r.proj, prop: r.prop, chg: r.prop - r.appr });
  const add = (ls) => { const t = { appr: 0, ytd: 0, proj: 0, prop: 0 }; for (const l of ls) for (const k of Object.keys(t)) t[k] += l.values[k]; t.chg = t.prop - t.appr; return t; };
  const sections = [];
  for (const [type, label] of [['revenue', 'Revenue'], ['expense', 'Expenses']]) {
    const lines = (g[type] || []).filter((r) => r.appr || r.ytd || r.proj || r.prop).map((r) => {
      const a = A.get(r.account_id);
      return { kind: 'account', account_id: r.account_id, account_number: a.account_number, account_name: a.account_name, fund_id: r.fund_id, fund_code: fund, values: withBasis(vals(r), r.account_id) };
    }).sort((x, y) => String(x.account_number).localeCompare(String(y.account_number)));
    const groups = new Map(); const unmapped = [];
    for (const l of lines) {
      const mm = mapping.byAccount.get(l.account_id);
      if (!mm || mm.top.section !== type) { l.mapping = { status: 'unmapped' }; unmapped.push(l); continue; }
      if (!groups.has(mm.top.id)) groups.set(mm.top.id, { kind: 'category', category_id: mm.top.id, label: mm.top.report_label || mm.top.name, display_order: mm.top.display_order, lines: [] });
      groups.get(mm.top.id).lines.push(l);
    }
    const gs = mapping.has_mapping ? [...groups.values()].sort((x, y) => (x.display_order ?? 100) - (y.display_order ?? 100) || x.label.localeCompare(y.label)) : [];
    for (const gr of gs) gr.values = add(gr.lines);
    if (!mapping.has_mapping) gs.push({ kind: 'accounts', label, lines, values: add(lines) });
    else if (unmapped.length) gs.push({ kind: 'unmapped', label: 'Unmapped', lines: unmapped, values: add(unmapped) });
    if (summary) for (const gr of gs) if (gr.kind === 'category') gr.lines = [];
    sections.push({ key: type, label, groups: gs, total: { label: `Total ${type === 'revenue' ? 'revenue' : 'expenses'}`, values: add(lines) } });
  }
  const net = Object.fromEntries(K.map((k) => [k, sections[0].total.values[k] - sections[1].total.values[k]]));
  let transfers = null, change = null;
  if ((g.transfers || []).length) {
    const tl = g.transfers.map((t) => {
      const k = t.direction === 'out' ? -1 : 1;
      const v = { appr: k * (t.appr || 0), ytd: k * (t.ytd || 0), proj: k * (t.proj || 0), prop: k * (t.prop || 0) }; v.chg = v.prop - v.appr;
      return { kind: 'account', account_id: t.account_id, account_number: t.account_number, account_name: `${t.account_name} (${t.direction === 'out' ? `transfer to ${t.to_fund_code}` : `transfer from ${t.from_fund_code}`})`, fund_code: fund, values: withBasis(v, t.account_id) };
    });
    const tv = add(tl);
    transfers = { key: 'transfers', label: 'Interfund transfers', groups: [{ kind: 'category', label: 'Transfers in (out)', lines: tl, values: tv }], total: { label: 'Total interfund transfers', values: tv } };
    change = { label: 'Net change in fund balance', values: Object.fromEntries(K.map((k) => [k, net[k] + tv[k]])) };
  }
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const asLabel = `${MON[Number(asOf.slice(5, 7)) - 1]} ${Number(asOf.slice(8, 10))}`;
  const columns = [
    { key: 'appr', label: 'Approved budget', band: String(by) }, { key: 'ytd', label: `Actual through ${asLabel}`, band: String(by) }, { key: 'proj', label: 'Projected', band: String(by) },
    { key: 'prop', label: 'Proposed', band: String(ty) }, { key: 'chg', label: `Change vs ${by} budget`, band: String(ty) },
    ...(showBasis ? [{ key: 'basis', label: 'Basis', band: String(ty), is_text: true }] : []),
  ];
  const notes = [
    { code: 'projection', text: `${by} projected = actual through ${longDate(asOf)} plus the remaining ${by} approved budget for the rest of the year (accounts with a recognition schedule use the remaining scheduled amounts). An interfund transfer is projected only as actually made; a budgeted transfer is not assumed.` },
    { code: 'proposed', text: `${ty} proposed = the ${ty} draft budget, line for line. It has not been adopted by the Board of Directors.` },
    ...(showBasis ? [{ code: 'basis', text: 'Basis = why each proposed amount is what it is: a contract, a forecast from history, a board project, a discretionary amount, the assessment, or an interfund transfer, with the calculation. "Needs review" marks an unverified contract, an estimate or a pending notice.' }] : []),
  ];
  if (transfers) notes.push({ code: 'transfers', text: 'A transfer between funds (for example the planned Reserve contribution) is neither revenue nor expense. It is shown below the excess of revenue over expenses as a transfer out of the paying fund and a transfer in to the receiving fund.' });
  // Reserve fund (Ed 2026-10-11): proposed expenditures are the planned capital projects,
  // totaled by GL account; prior-year spending is history, never carried forward. The plan
  // is computed by the same code the budget editor runs (public/js/reserve_plan_core.js).
  const extraWarnings = [];
  let reservePlan = null, fundBalance = null;
  // Every fund shows its beginning and ending fund balance (Ed 2026-10-12: a proposed
  // decrease is presented against the balance it draws down, never concealed).
  const bs = await buildBalanceSheetModel(supabase, { community_id, as_of: asOf, view: 'fund', now });
  const eqSec = bs.sections.find((x) => x.key === 'equity'); const colKey = `fund:${fund}`;
  const jan1 = eqSec && eqSec.fund_balance && eqSec.fund_balance.beginning ? eqSec.fund_balance.beginning.values[colKey] : null;
  const atAsOf = eqSec ? eqSec.total.values[colKey] : null;
  const chg = change ? change.values : net;
  const known = (v) => v !== null && v !== undefined;
  const projBegin = known(jan1) ? jan1 + chg.proj : null;
  if (known(jan1) && known(atAsOf) && jan1 + chg.ytd !== atAsOf) extraWarnings.push({ code: 'fund_balance_tie', text: `${f.fund_name || fund} fund balance does not tie: beginning ${(jan1 / 100).toFixed(2)} + activity through ${longDate(asOf)} ${(chg.ytd / 100).toFixed(2)} = ${((jan1 + chg.ytd) / 100).toFixed(2)}, but the balance sheet shows ${(atAsOf / 100).toFixed(2)}.` });
  fundBalance = {
    beginning: { label: 'Beginning fund balance', values: { appr: known(jan1) ? jan1 : null, ytd: known(jan1) ? jan1 : null, proj: known(jan1) ? jan1 : null, prop: projBegin, chg: null } },
    ending: { label: 'Ending fund balance', values: { appr: known(jan1) ? jan1 + chg.appr : null, ytd: known(atAsOf) ? atAsOf : null, proj: projBegin, prop: known(projBegin) ? projBegin + chg.prop : null, chg: null } },
  };
  if (known(projBegin) && projBegin + chg.prop < 0) extraWarnings.push({ code: 'fund_balance_negative', text: `The proposed ${ty} budget leaves the ${f.fund_name || fund} fund balance at ${((projBegin + chg.prop) / 100).toFixed(2)} at the end of ${ty} (projected beginning ${(projBegin / 100).toFixed(2)}, proposed net change ${(chg.prop / 100).toFixed(2)}).` });
  if (f.fund_type === 'reserve') {
    const RP = require('../accounting/reserve_plan');
    const inp = await RP.loadReservePlanProjects(supabase, { community_id, fiscal_year: ty });
    const accMap = Object.fromEntries(accounts.map((a) => [a.id, { account_number: a.account_number, account_name: a.account_name }]));
    const nm = (id) => { const a = A.get(id) || {}; return `${a.account_number || ''} ${a.account_name || ''}`.trim(); };
    const funding = [
      ...(g.transfers || []).map((t) => ({ account_id: t.account_id, label: `${t.account_number} ${t.account_name} (${t.direction === 'out' ? `transfer to ${t.to_fund_code}` : `transfer from ${t.from_fund_code}`})`, kind: 'transfer', amount_cents: (t.direction === 'out' ? -1 : 1) * Number(t.prop || 0) })),
      ...(g.revenue || []).map((r) => ({ account_id: r.account_id, label: nm(r.account_id), kind: 'revenue', amount_cents: Number(r.prop || 0) })),
    ].filter((x) => x.amount_cents);
    const saved = (g.expense || []).map((r) => ({ account_id: r.account_id, amount_cents: Number(r.prop || 0) })).filter((x) => x.amount_cents);
    const plan = RP.computeReservePlan({ projects: inp.projects, saved_lines: saved, plan_saved: inp.plan_saved, funding, beginning_cents: projBegin, accounts: accMap });
    const expTot = sections[1].total.values.prop;
    if (plan.totals.capex_cents !== expTot) extraWarnings.push({ code: 'reserve_plan_differs', text: `The planned capital projects total ${(plan.totals.capex_cents / 100).toFixed(2)} but the saved ${ty} draft shows ${(expTot / 100).toFixed(2)} of reserve expenditures. Save the budget in the editor so the two agree.` });
    for (const w of plan.warnings) extraWarnings.push(w);
    for (const r of plan.review_items) extraWarnings.push({ code: 'reserve_needs_review', text: r.text });
    if (known(plan.totals.ending_cents) && plan.totals.ending_cents !== fundBalance.ending.values.prop) extraWarnings.push({ code: 'reserve_plan_ending_differs', text: `The reserve plan's projected ending balance ${(plan.totals.ending_cents / 100).toFixed(2)} differs from the statement's ${(fundBalance.ending.values.prop / 100).toFixed(2)}.` });
    reservePlan = {
      projects: plan.projects, by_account: plan.by_account, review_items: plan.review_items, funding: plan.funding, totals: plan.totals, columns_ready: inp.columns_ready,
      summary: [
        { key: 'funding', label: `Total reserve funding ${ty}`, cents: plan.totals.funding_cents },
        { key: 'capex', label: `Planned capital expenditures ${ty}`, cents: plan.totals.capex_cents },
        { key: 'net', label: 'Net change in Reserve Fund', cents: plan.totals.net_change_cents },
        { key: 'begin', label: `Projected reserve balance, beginning of ${ty}`, cents: plan.totals.beginning_cents },
        { key: 'end', label: `Projected reserve balance, end of ${ty}`, cents: plan.totals.ending_cents },
      ],
    };
    notes.push({ code: 'reserve_projects', text: `${ty} reserve expenditures are the planned capital projects listed below, totaled by GL account. ${by} reserve spending is history shown for reference only; it is not carried into ${ty}.` });
    notes.push({ code: 'reserve_balance', text: `Projected beginning ${ty} reserve balance = the ${by} beginning balance plus the ${by} projected change. Ending balance = beginning balance plus the ${ty} net change.` });
  }
  const model = {
    model_version: MODEL_VERSION, kind: 'income_budget', fund, view: 'proposed_budget',
    community: { id: community.id, name: community.name, legal_name: community.legal_name || null },
    title: summary ? `Proposed ${ty} Budget · Summary` : `Proposed ${ty} Budget`,
    subtitle: `${f.fund_name || fund} Fund · with the ${by} budget, actual through ${longDate(asOf)} and projection`, basis: 'Accrual basis',
    period: { target_year: ty, base_year: by, as_of: asOf, budget_id: draft.id, budget_status: draft.status },
    lifecycle: { status: 'draft', label: 'DRAFT – PROPOSED, NOT APPROVED', note: 'For board review. Not adopted by the Board of Directors.' },
    columns, sections, net: { label: transfers ? 'Excess (deficit) of revenue over expenses' : 'Net income', values: net },
    ...(transfers ? { transfers, change } : {}),
    ...(fundBalance ? { fund_balance: fundBalance } : {}), ...(reservePlan ? { reserve_plan: reservePlan } : {}),
    notes, warnings: [...(c.warnings || []).map((w) => ({ code: w.code, text: w.text })), ...extraWarnings.map((w) => ({ code: w.code, text: w.text }))], generated_at: new Date(now).toISOString(),
  };
  cleanLabels(model);
  model.snapshot_sha256 = modelSha(model);
  return model;
}

module.exports = { MODEL_VERSION, buildBalanceSheetModel, buildIncomeBudgetModel, buildReserveActivityModel, buildProposedBudgetModel, modelSha, statementContent, HASH_EXCLUDED, canonical, lifecycle, lastOfPrevMonth, prevYearEnd };
