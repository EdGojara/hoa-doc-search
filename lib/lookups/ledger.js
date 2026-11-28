// ============================================================================
// lib/lookups/ledger.js  (Ed 2026-11-28: answer financial questions from the live books)
// ----------------------------------------------------------------------------
// "Did the association pay X?", "when did we pay Y?", "find the transaction":
// the one search over an association's accounting records, shared by every
// persona through lib/lookups (search_ledger). It is not a second data system;
// it reads the sources of truth and only shapes the answer:
//
//   posted GL         journal_entries (status 'posted') + journal_entry_lines,
//                     the books trustEd keeps
//   bank activity     bank_statement_transactions on the association's own
//                     bank_statement_imports (completed statements)
//   history           journal_entries status 'superseded': the migrated
//                     pre-conversion Vantaca detail (JE-D-*). Returned ONLY as
//                     history before conversion, labeled, never summed with
//                     posted activity and never a balance (lib/accounting/je_status:
//                     a superseded entry never counts in the GL)
//
// Links: a GL entry booked from a bank line carries source_reference
// 'bankrec:<bank line id>' (lib/banking/monthly_rec); both directions are joined
// so a match shows its bank line and a bank line shows its entry.
//
// Bounded: at most MAX_WORDS search words, each source read with an explicit
// limit, results capped at the caller's limit (<= 40) and every cap reported
// (truncated), never a silent partial answer. Every query destructures `error`
// and throws (lib/lookups runLookup turns that into { ok:false }), so a broken
// read can never look like "nothing found".
// ============================================================================

const { fetchAll } = require('../db/fetch_all');
const { COUNTED_JE_STATUSES } = require('../accounting/je_status');

const MAX_WORDS = 5;
const PER_QUERY = 150;
const DEFAULT_LIMIT = 12;
const MAX_LIMIT = 40;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HISTORY_LABEL = 'pre-conversion history (migrated Vantaca detail, superseded at conversion; a record of what happened before trustEd kept the books, never part of trustEd balances)';

const STOP = new Set(['the', 'and', 'for', 'with', 'did', 'does', 'was', 'were', 'has', 'have', 'had', 'make', 'made', 'any', 'all', 'our', 'their', 'they', 'this', 'that', 'from', 'into', 'about', 'what', 'when', 'where', 'which', 'who', 'how', 'association', 'hoa', 'community', 'transaction', 'transactions', 'find', 'there', 'been', 'year', 'paid', 'pay', 'payment', 'payments', 'ever']);
// Payee names a bank or ledger line uses for the same counterparty. Generic, not per association.
const SYNONYMS = {
  irs: ['irs', 'treasury', 'usataxpymt', 'eftps'],
  treasury: ['treasury', 'irs', 'usataxpymt', 'eftps'],
  eftps: ['eftps', 'usataxpymt', 'irs', 'treasury'],
};

const cents = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Math.round(Number(v)));
const money = (c) => (c == null ? null : Math.round(Number(c)) / 100);
const day = (s) => (s ? String(s).slice(0, 10) : null);
const short = (s, n) => (s == null ? null : String(s).replace(/\s+/g, ' ').trim().slice(0, n));
const ISO = /^\d{4}-\d{2}-\d{2}$/;

/** PURE: a crude singular, so "taxes" finds "Tax" and "payments" finds "Payment". */
function stem(w) {
  if (w.length > 4 && /ies$/.test(w)) return w.slice(0, -3) + 'y';
  if (w.length > 4 && /(x|s|sh|ch)es$/.test(w)) return w.slice(0, -2);
  if (w.length > 3 && /[^s]s$/.test(w)) return w.slice(0, -1);
  return w;
}

/**
 * PURE: the search words for a text query. Letters and digits only (safe inside a PostgREST
 * filter), stop words and the association's own name removed, synonyms added. Returns
 * { words, groups }: a group is one asked-for word with its alternates (a row matches the group
 * when any alternate matches).
 */
function searchTerms(text, { communityName = '' } = {}) {
  const own = new Set((String(communityName).toLowerCase().match(/[a-z0-9]+/g) || []));
  const raw = [...new Set((String(text || '').toLowerCase().match(/[a-z0-9]+/g) || []))]
    .filter((w) => (w.length >= 3 || /^\d+$/.test(w)) && !STOP.has(w) && !own.has(w));
  const groups = raw.slice(0, MAX_WORDS).map((w) => { const s = stem(w); return [...new Set([s, ...(SYNONYMS[s] || [])])]; });
  const words = [...new Set(groups.flat())].slice(0, MAX_WORDS * 2);
  return { words, groups };
}

/** PURE: how many asked-for groups a text matches, by word start ("irs" never matches "first"). */
function matchScore(text, groups) {
  const t = String(text || '').toLowerCase();
  let n = 0;
  for (const g of groups) if (g.some((w) => new RegExp(`(^|[^a-z0-9])${w.replace(/[^a-z0-9 ]/g, '')}`).test(t))) n++;
  return n;
}

function must(r, what) {
  if (r.error) { const e = new Error(`${what}: ${r.error.message}`); e.source = what; throw e; }
  return r.data || [];
}

/** Parse and validate the criteria. -> { criteria } or { error } */
function parseCriteria(args = {}) {
  const amount = args.amount == null || args.amount === '' ? null : Number(String(args.amount).replace(/[$,\s]/g, ''));
  if (amount != null && !Number.isFinite(amount)) return { error: 'amount must be a number of dollars, e.g. 250 or 250.00' };
  const from = args.from && ISO.test(String(args.from)) ? String(args.from) : null;
  const to = args.to && ISO.test(String(args.to)) ? String(args.to) : null;
  if ((args.from && !from) || (args.to && !to)) return { error: 'from / to must be YYYY-MM-DD' };
  const account = args.account != null && String(args.account).trim() ? String(args.account).trim().slice(0, 60) : null;
  const text = args.text != null && String(args.text).trim() ? String(args.text).trim().slice(0, 200) : null;
  if (!text && amount == null && !account && !from && !to) return { error: 'give at least one of text, amount, account, or a from/to date range' };
  const limit = Math.min(MAX_LIMIT, Math.max(1, Number(args.limit) || DEFAULT_LIMIT));
  return { criteria: { text, amount_cents: amount == null ? null : Math.abs(Math.round(amount * 100)), account, from, to, include_history: args.include_history !== false, include_bank: args.include_bank !== false, limit } };
}

const LINE_SELECT = 'id, journal_entry_id, line_number, debit_cents, credit_cents, memo, vendor_id, account_id, chart_of_accounts(account_number, account_name), journal_entries!inner(id, reference, posting_date, description, status, source_module, source_reference, notes, community_id)';

/**
 * Search one association's books. `sb` is a Supabase client, `community` = { id, name }.
 * The caller (lib/lookups/index.js searchLedger) has already checked the principal.
 */
async function searchLedger(sb, community, args = {}) {
  const parsed = parseCriteria(args);
  if (parsed.error) return { ok: false, error: 'bad_criteria', detail: parsed.error };
  const c = parsed.criteria;
  const cid = community.id;
  const { words, groups } = searchTerms(c.text, { communityName: community.name });
  if (c.text && !words.length && c.amount_cents == null && !c.account && !c.from && !c.to) return { ok: false, error: 'bad_criteria', detail: 'the text has no searchable words (names, payees, descriptions); add a payee, an amount or a date range' };
  const truncated = [];

  // The association's facts: when trustEd started keeping the books.
  const comRow = must(await sb.from('communities').select('gl_cutover_date').eq('id', cid).limit(1), 'communities');
  const cutover = day(comRow[0] && comRow[0].gl_cutover_date);

  // Accounts, when one was named (number or name).
  let accountIds = null;
  if (c.account) {
    const safe = c.account.replace(/[^A-Za-z0-9 &\-]/g, ' ').trim();
    const rows = must(await sb.from('chart_of_accounts').select('id, account_number, account_name').eq('community_id', cid)
      .or(`account_number.eq.${safe.replace(/[^A-Za-z0-9\-]/g, '')},account_name.ilike.%${safe.replace(/[^A-Za-z0-9 ]/g, '%')}%`).limit(50), 'chart_of_accounts');
    accountIds = rows.map((r) => r.id);
    if (!accountIds.length) return { ok: true, community: community.name, criteria: publicCriteria(c, words), posted_entries: [], bank_lines: [], history: [], counts: { posted: 0, bank: 0, history: 0 }, notes: [`No account in ${community.name}'s chart of accounts matches "${c.account}".`] };
  }

  // ---- GL lines (posted, and history) ----
  const lineQuery = (status) => {
    // 'posted' = what counts in the GL: posted entries, and voided ones whose reversal is posted (lib/accounting/je_status).
    let q = sb.from('journal_entry_lines').select(LINE_SELECT).eq('journal_entries.community_id', cid).in('journal_entries.status', status === 'posted' ? COUNTED_JE_STATUSES : [status]);
    if (c.from) q = q.gte('journal_entries.posting_date', c.from);
    if (c.to) q = q.lte('journal_entries.posting_date', c.to);
    if (c.amount_cents != null) q = q.or(`debit_cents.eq.${c.amount_cents},credit_cents.eq.${c.amount_cents}`);
    if (accountIds) q = q.in('account_id', accountIds);
    return q;
  };
  const glFor = async (status) => {
    const label = status === 'posted' ? 'journal_entry_lines' : 'journal_entry_lines (history)';
    const reads = [];
    if (words.length) {
      for (const w of words) reads.push(lineQuery(status).ilike('memo', `%${w}%`).order('id').limit(PER_QUERY));
      // Entry descriptions (a bank-rec entry names the payee in its description).
      if (status === 'posted') {
        for (const w of words) {
          let q = sb.from('journal_entries').select('id').eq('community_id', cid).in('status', COUNTED_JE_STATUSES).ilike('description', `%${w}%`);
          if (c.from) q = q.gte('posting_date', c.from);
          if (c.to) q = q.lte('posting_date', c.to);
          reads.push(q.order('posting_date', { ascending: false }).limit(PER_QUERY).then((r) => ({ ...r, _jeIds: true })));
        }
        // Vendor names on the line.
        reads.push(sb.from('vendors').select('id, name').or(words.map((w) => `name.ilike.%${w}%`).join(',')).limit(25).then((r) => ({ ...r, _vendors: true })));
      }
    } else {
      reads.push(lineQuery(status).order('id').limit(PER_QUERY));
    }
    const results = await Promise.all(reads);
    const lines = []; const jeIds = new Set(); let vendorIds = [];
    for (const r of results) {
      if (r._jeIds) { const d = must(r, 'journal_entries'); if (d.length >= PER_QUERY) truncated.push('entry descriptions'); d.forEach((x) => jeIds.add(x.id)); continue; }
      if (r._vendors) { vendorIds = must(r, 'vendors').map((v) => v.id); continue; }
      const d = must(r, label); if (d.length >= PER_QUERY) truncated.push(status === 'posted' ? 'posted lines' : 'history lines');
      lines.push(...d);
    }
    const follow = [];
    if (jeIds.size) follow.push(lineQuery(status).in('journal_entry_id', [...jeIds].slice(0, 100)).order('id').limit(PER_QUERY * 2));
    if (vendorIds.length) follow.push(lineQuery(status).in('vendor_id', vendorIds).order('id').limit(PER_QUERY));
    for (const r of await Promise.all(follow)) { const d = must(r, label); if (d.length >= PER_QUERY) truncated.push('lines by entry or vendor'); lines.push(...d); }
    const seen = new Set(); const out = [];
    for (const l of lines) { if (seen.has(l.id)) continue; seen.add(l.id); out.push(l); }
    return out;
  };

  // ---- bank lines ----
  const bankRead = async () => {
    if (!c.include_bank) return [];
    const imports = await fetchAll(sb, 'bank_statement_imports', { select: 'id, bank_account_id, status', filters: { community_id: cid, status: 'completed' } });
    if (!imports.length) return [];
    const accounts = must(await sb.from('bank_accounts').select('id, account_nickname, bank_name, account_last4').eq('community_id', cid).limit(100), 'bank_accounts');
    const acct = Object.fromEntries(accounts.map((a) => [a.id, a]));
    const impAcct = Object.fromEntries(imports.map((i) => [i.id, acct[i.bank_account_id] || null]));
    const ids = imports.map((i) => i.id);
    const chunks = []; for (let i = 0; i < ids.length; i += 100) chunks.push(ids.slice(i, i + 100));
    const reads = [];
    for (const ch of chunks) {
      const base = () => {
        let q = sb.from('bank_statement_transactions').select('id, bank_statement_import_id, posting_date, amount_cents, description, check_number, transaction_type').in('bank_statement_import_id', ch);
        if (c.from) q = q.gte('posting_date', c.from);
        if (c.to) q = q.lte('posting_date', c.to);
        if (c.amount_cents != null) q = q.in('amount_cents', [c.amount_cents, -c.amount_cents]);
        return q;
      };
      if (words.length) for (const w of words) reads.push(base().ilike('description', `%${w}%`).order('posting_date', { ascending: false }).limit(PER_QUERY));
      else if (!accountIds) reads.push(base().order('posting_date', { ascending: false }).limit(PER_QUERY));
    }
    const rows = [];
    for (const r of await Promise.all(reads)) { const d = must(r, 'bank_statement_transactions'); if (d.length >= PER_QUERY) truncated.push('bank lines'); rows.push(...d); }
    // One bank event once, even when it appears on more than one imported statement version.
    const seen = new Map();
    for (const t of rows) {
      const a = impAcct[t.bank_statement_import_id];
      const key = `${t.posting_date}|${t.amount_cents}|${String(t.description || '').trim().toLowerCase()}|${a ? a.account_nickname : ''}`;
      if (!seen.has(key)) seen.set(key, { ...t, _account: a });
    }
    return [...seen.values()];
  };

  const [posted, history, bank] = await Promise.all([glFor('posted'), c.include_history ? glFor('superseded') : Promise.resolve([]), bankRead()]);

  // ---- rank: a text search keeps rows that match at least one asked-for word, best first ----
  const lineText = (l) => [l.memo, l.journal_entries && l.journal_entries.description, l.chart_of_accounts && l.chart_of_accounts.account_name].join(' ');
  const rank = (rows, textOf, dateOf) => {
    const scored = rows.map((r) => ({ r, s: groups.length ? matchScore(textOf(r), groups) : 1 })).filter((x) => x.s > 0);
    scored.sort((a, b) => (b.s - a.s) || String(dateOf(b.r)).localeCompare(String(dateOf(a.r))));
    return scored.map((x) => x.r);
  };
  // A posted entry found by its description counts as matched even when its line memos do not name the payee.
  const postedRanked = rank(posted, lineText, (l) => l.journal_entries.posting_date);
  const historyRanked = rank(history, (l) => l.memo, (l) => l.journal_entries.posting_date);
  const bankRanked = rank(bank, (t) => t.description, (t) => t.posting_date);

  // Group posted lines by entry (one result per entry, its matching lines inside).
  const byJe = new Map();
  for (const l of postedRanked) { const k = l.journal_entry_id; if (!byJe.has(k)) byJe.set(k, []); byJe.get(k).push(l); }
  const jeKeys = [...byJe.keys()];
  if (jeKeys.length > c.limit) truncated.push(`posted entries (${jeKeys.length} matched, showing ${c.limit})`);
  const shownJe = jeKeys.slice(0, c.limit);

  // Every line of the shown entries (so a result reads "Dr 5881 / Cr 1000"), bounded.
  let allLines = [];
  let linesComplete = false;
  if (shownJe.length) {
    const r = await sb.from('journal_entry_lines').select('journal_entry_id, line_number, debit_cents, credit_cents, chart_of_accounts(account_number, account_name)').in('journal_entry_id', shownJe).order('journal_entry_id').order('line_number').limit(400);
    allLines = must(r, 'journal_entry_lines (entry detail)');
    linesComplete = allLines.length < 400;
  }
  const linesOf = (id) => allLines.filter((x) => x.journal_entry_id === id);

  // Bank lines linked to entries and entries linked to bank lines (source_reference 'bankrec:<id>').
  const bankIdOf = (je) => { const m = /^bankrec:([0-9a-f-]{36})$/i.exec(String(je.source_reference || '')); return m ? m[1] : null; };
  const linkedBankIds = shownJe.map((id) => bankIdOf(byJe.get(id)[0].journal_entries)).filter(Boolean);
  const shownBank = bankRanked.slice(0, c.limit);
  if (bankRanked.length > c.limit) truncated.push(`bank lines (${bankRanked.length} matched, showing ${c.limit})`);
  const [linkedBank, linkedJes] = await Promise.all([
    linkedBankIds.length ? sb.from('bank_statement_transactions').select('id, posting_date, amount_cents, description, transaction_type, bank_statement_import_id').in('id', linkedBankIds).limit(100).then((r) => must(r, 'bank_statement_transactions (linked)')) : Promise.resolve([]),
    shownBank.length ? sb.from('journal_entries').select('reference, posting_date, status, source_reference').eq('community_id', cid).in('status', COUNTED_JE_STATUSES).in('source_reference', shownBank.map((t) => `bankrec:${t.id}`)).limit(100).then((r) => must(r, 'journal_entries (linked)')) : Promise.resolve([]),
  ]);
  const bankById = Object.fromEntries(linkedBank.map((t) => [t.id, t]));
  const jeByBank = {}; for (const j of linkedJes) jeByBank[String(j.source_reference).slice(8)] = j;

  // Vendor names for display.
  const vIds = [...new Set(postedRanked.concat(historyRanked).map((l) => l.vendor_id).filter((v) => v && UUID.test(v)))].slice(0, 100);
  let vendorName = {};
  if (vIds.length) vendorName = Object.fromEntries(must(await sb.from('vendors').select('id, name').in('id', vIds).limit(100), 'vendors (names)').map((v) => [v.id, v.name]));

  const acctLabel = (a) => (a ? `${a.account_number} ${a.account_name}` : null);
  const posted_entries = shownJe.map((id) => {
    const ls = byJe.get(id); const je = ls[0].journal_entries;
    const all = linesOf(id);
    const bid = bankIdOf(je); const bl = bid ? bankById[bid] : null;
    return {
      date: day(je.posting_date), reference: je.reference, status: je.status === 'voided' ? 'voided (its reversal entry offsets it)' : 'posted', entry: short(je.description, 200),
      matching_lines: ls.slice(0, 5).map((l) => ({ account: acctLabel(l.chart_of_accounts), debit: money(l.debit_cents) || null, credit: money(l.credit_cents) || null, memo: short(l.memo, 200), vendor: l.vendor_id ? vendorName[l.vendor_id] || null : null })),
      entry_lines: linesComplete && all.length && all.length <= 6 ? all.map((l) => `${l.debit_cents ? 'Dr' : 'Cr'} ${acctLabel(l.chart_of_accounts)} ${money(l.debit_cents || l.credit_cents)}`) : undefined,
      entry_notes: short(je.notes, 600),
      source: je.source_module,
      bank_line: bl ? { date: day(bl.posting_date), amount: money(bl.amount_cents), description: short(bl.description, 160), type: bl.transaction_type } : null,
    };
  });
  const bank_lines = shownBank.map((t) => {
    const j = jeByBank[t.id];
    return { date: day(t.posting_date), amount: money(t.amount_cents), direction: Number(t.amount_cents) < 0 ? 'out' : 'in', description: short(t.description, 160), type: t.transaction_type, check_number: t.check_number || null,
      account: t._account ? (t._account.account_nickname || t._account.bank_name) : null,
      booked_as: j ? { reference: j.reference, date: day(j.posting_date), status: j.status } : null };
  });
  if (historyRanked.length > c.limit) truncated.push(`history lines (${historyRanked.length} matched, showing ${c.limit})`);
  const history_out = historyRanked.slice(0, c.limit).map((l) => ({
    date: day(l.journal_entries.posting_date), reference: l.journal_entries.reference, status: 'pre-conversion history',
    account: acctLabel(l.chart_of_accounts), debit: money(l.debit_cents) || null, credit: money(l.credit_cents) || null, memo: short(l.memo, 200),
    vendor: l.vendor_id ? vendorName[l.vendor_id] || null : null,
  }));

  const notes = [];
  if (c.include_history) notes.push(`"history" is ${HISTORY_LABEL}. Report it as what the records before conversion show; never add it to posted amounts or balances.`);
  if (!c.include_history && cutover && (!c.from || c.from < cutover)) notes.push(`trustEd has kept ${community.name}'s books since ${cutover}; activity before that is in the pre-conversion history (search again with include_history).`);
  if (cutover) notes.push(`Books in trustEd since ${cutover}.`);
  if (truncated.length) notes.push(`More matched than shown (${[...new Set(truncated)].join('; ')}); narrow with an amount, an account or a date range.`);
  const found = posted_entries.length + bank_lines.length + history_out.length;
  if (!found) notes.push(`Nothing in ${community.name}'s ${c.include_history ? 'posted GL, bank statements or pre-conversion history' : 'posted GL or bank statements'} matches. That covers only what is recorded in trustEd; a missing statement month or a payment from another account would not show here.`);

  return {
    ok: true, community: community.name, criteria: publicCriteria(c, words),
    searched: ['posted journal entries and lines', ...(c.include_bank ? ['bank statement lines (completed statements)'] : []), ...(c.include_history ? ['pre-conversion history (labeled, not in balances)'] : [])],
    counts: { posted_entries: posted_entries.length, bank_lines: bank_lines.length, history: history_out.length },
    posted_entries, bank_lines, ...(c.include_history ? { history: history_out } : {}),
    truncated: truncated.length ? [...new Set(truncated)] : undefined,
    notes,
  };
}

function publicCriteria(c, words) {
  return { text: c.text, words, amount: c.amount_cents == null ? null : c.amount_cents / 100, account: c.account, from: c.from, to: c.to, include_history: c.include_history };
}

module.exports = { searchLedger, searchTerms, matchScore, parseCriteria, stem, HISTORY_LABEL, MAX_WORDS, PER_QUERY };
