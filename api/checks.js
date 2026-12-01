// ============================================================================
// Check printing API — mounted at /api/checks (staff-only).
//   GET  /payable?community_id
//   GET  /accounts/:bankAccountId/config          setup read (account masked)
//   PUT  /accounts/:bankAccountId/config          setup write
//   POST /run                                      create a check run
//   GET  /run/:printRunId/pdf                      rendered checks PDF
//   GET  /register?community_id&bank_account_id    the check register
//   POST /void                                     void a check (append-only)
//   GET  /positive-pay/status                      next file, files, exceptions
//   POST /positive-pay/prepare                     record the next tracked file
//   GET  /positive-pay/submissions/:id/file        download it (changes nothing)
//   POST /positive-pay/submissions/:id/uploaded|outcome|cancel
// ============================================================================
const express = require('express');
const { createClient } = require('@supabase/supabase-js');
const { safeErrorMessage } = require('./_safe_error');
const {
  listPayableInvoices, createCheckRun, getRunForRender, getChecksForReprint, voidCheck,
  getBankCheckConfig, updateBankCheckConfig,
  recordPrintEvents, confirmPrint, printHistory, printLabel,
} = require('../lib/accounting/check_run');
const { renderChecksPDF, micrFontInstalled } = require('../lib/accounting/check_renderer');
const { requireAdmin, requireStaff, getAuthedUser } = require('./_require_admin');
const { encryptField, last4 } = require('../lib/crypto_field');
const multer = require('multer');
const crypto = require('crypto');
const { extract: extractBankStatement } = require('../lib/banking/extractors/bank_statement');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const { BEDROCK_MGMT_CO_ID } = require('../lib/company');
const { COUNTED_JE_STATUSES, countsInGl } = require('../lib/accounting/je_status');
const stmtUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });
const router = express.Router();

function handleErr(res, feature, err) {
  // No mailing address = flag it, don't cut the check. Surface the exact vendor(s)
  // and the message so Emma / the operator sees "No address on file for X".
  if (err.code === 'vendor_no_address') {
    return res.status(409).json({ error: err.message, code: err.code, vendors: err.vendors || [] });
  }
  // Conversion opening AP not cleared for payment (opening_ap_guard): refused, named.
  if (err.code === 'opening_ap_not_cleared') {
    return res.status(409).json({ error: err.message, code: err.code, invoices: err.invoices || [] });
  }
  if (err.code === 'invalid_input' || err.code === 'invalid_state') {
    return res.status(400).json({ error: err.message, code: err.code });
  }
  console.error(`[checks] ${feature} failed:`, err.message);
  return res.status(500).json({ error: safeErrorMessage(err) });
}

router.get('/payable', async (req, res) => {
  try {
    const { invoices, held_opening_ap, financials_not_enabled } = await listPayableInvoices({ community_id: req.query.community_id });
    res.json({ invoices, held_opening_ap, financials_not_enabled: financials_not_enabled || null });
  } catch (err) { handleErr(res, 'payable', err); }
});

// GET /cash-position?bank_account_id&community_id — pre-flight for a check run:
// the next check number the run will use, and the book cash-on-hand of the GL
// account this bank account ties to, so staff can confirm there's money to cover
// the checks before printing. (Ed 2026-08-10 — "so we know there is money in the
// bank".) Book balance = posted debits - credits on the cash account; it can lead
// the bank by uncleared items, so it's a coverage guide, not a bank feed.
router.get('/cash-position', async (req, res) => {
  try {
    const { bank_account_id } = req.query;
    if (!bank_account_id) return res.status(400).json({ error: 'bank_account_id_required' });
    const { data: ba, error: baErr } = await supabase.from('bank_accounts')
      .select('id, community_id, account_nickname, account_last4, gl_account_number, next_check_number')
      .eq('id', bank_account_id).maybeSingle();
    if (baErr) throw baErr;
    if (!ba) return res.status(404).json({ error: 'bank_account_not_found' });
    const cid = req.query.community_id || ba.community_id;

    let cash_balance_cents = null, gl_account_name = null, has_gl_link = false;
    if (ba.gl_account_number) {
      const { data: acct, error: acctErr } = await supabase.from('chart_of_accounts')
        .select('id, account_name, normal_balance')
        .eq('community_id', cid).eq('account_number', ba.gl_account_number).maybeSingle();
      if (acctErr) throw acctErr;
      if (acct) {
        has_gl_link = true;
        gl_account_name = acct.account_name;
        const today = new Date().toISOString().slice(0, 10);
        const { fetchAllQuery } = require('../lib/db/fetch_all');
        const lines = await fetchAllQuery(() => supabase
          .from('journal_entry_lines')
          .select('debit_cents, credit_cents, journal_entries!inner ( community_id, posting_date, status, void_reversal_je_id )')
          .eq('account_id', acct.id)
          .eq('journal_entries.community_id', cid)
          .in('journal_entries.status', COUNTED_JE_STATUSES)
          .lte('journal_entries.posting_date', today), { orderBy: 'id' });
        let d = 0, c = 0;
        for (const l of lines) { if (!countsInGl(l.journal_entries)) continue; d += Number(l.debit_cents) || 0; c += Number(l.credit_cents) || 0; }
        cash_balance_cents = acct.normal_balance === 'credit' ? (c - d) : (d - c);
      }
    }
    res.json({
      next_check_number: ba.next_check_number || null,
      account_nickname: ba.account_nickname || null,
      account_last4: ba.account_last4 || null,
      gl_account_number: ba.gl_account_number || null,
      gl_account_name, has_gl_link, cash_balance_cents,
    });
  } catch (err) { handleErr(res, 'cash-position', err); }
});

// GET /payable/:invoiceId/document — open the supporting invoice PDF for a
// payable, from the CHECK module's own auth (the staff cookie), so the "View"
// link works as a plain navigation. The AP module's /api/ap-intake/:id/invoice-file
// is Bearer-admin-gated (requireAdmin), and a navigation can't send that token —
// so clicking "View" on the check page returned admin_only. Same doc, right gate.
// (Ed 2026-07-16.)
router.get('/payable/:invoiceId/document', async (req, res) => {
  try {
    const { data: inv } = await supabase.from('ap_invoices').select('source_storage_path').eq('id', req.params.invoiceId).maybeSingle();
    if (!inv || !inv.source_storage_path) return res.status(404).json({ error: 'no_invoice_file', detail: 'No invoice document is on file for this bill.' });
    const { data, error } = await supabase.storage.from('documents').createSignedUrl(inv.source_storage_path, 60 * 60);
    if (error || !data || !data.signedUrl) return res.status(404).json({ error: 'file_not_found' });
    if (req.query.json) return res.json({ url: data.signedUrl });
    res.redirect(data.signedUrl);
  } catch (err) { handleErr(res, 'payable-document', err); }
});

// GET /statement-tracker — live "which monthly bank statements are still needed"
// across every account, straight from bank_statement_imports. Staff-accessible
// (behind the global staff cookie, like the rest of /api/checks). Updates itself
// as statements are imported. Month range = earliest statement (or Sep 2025)
// through the last fully-closed month.
router.get('/statement-tracker', async (req, res) => {
  try {
    const { data: accts, error: aErr } = await supabase.from('bank_accounts')
      .select('id, account_nickname, account_type, is_check_disbursement, community_id, community:community_id(name, management_status, management_end_date), bank:bank_id(name)')
      .order('community_id');
    if (aErr) throw aErr;
    const { data: imps, error: iErr } = await supabase.from('bank_statement_imports')
      .select('bank_account_id, statement_period_end, status').neq('status', 'voided');
    if (iErr) throw iErr;

    const ym = (d) => (d ? String(d).slice(0, 7) : null); // 'YYYY-MM'
    const uploadedBy = {};
    let minMonth = '2025-09';
    for (const im of imps || []) {
      if (!im.bank_account_id || im.status !== 'completed') continue;
      const m = ym(im.statement_period_end);
      if (!m) continue;
      (uploadedBy[im.bank_account_id] = uploadedBy[im.bank_account_id] || new Set()).add(m);
      if (m < minMonth) minMonth = m;
    }

    // Month list: minMonth .. the last fully-closed month (previous calendar
    // month). getUTCMonth() is 0-based, which conveniently equals the 1-based
    // number of the *previous* month (July=6 -> June=6); wrap January to Dec.
    const now = new Date();
    let ey = now.getUTCFullYear();
    let em = now.getUTCMonth();
    if (em === 0) { em = 12; ey -= 1; }
    const MN = ['', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const months = [];
    let [sy, sm] = minMonth.split('-').map(Number);
    while (sy < ey || (sy === ey && sm <= em)) {
      months.push({ key: `${sy}-${String(sm).padStart(2, '0')}`, label: MN[sm], yr: `'${String(sy).slice(2)}` });
      sm += 1; if (sm > 12) { sm = 1; sy += 1; }
    }

    // A former client (lifecycle rule, not a name list) owes statements only through the last
    // month we managed it; later months are not "missing". Its history stays as it is.
    const { statementsExpectedThrough } = require('../lib/community/lifecycle');
    const commMap = {}; const commMeta = {};
    for (const a of accts || []) {
      const cn = a.community ? a.community.name : '—';
      const through = statementsExpectedThrough(a.community);
      commMeta[cn] = { former: through !== undefined, through: through === undefined ? null : through };
      (commMap[cn] = commMap[cn] || []).push({
        id: a.id, nickname: a.account_nickname, bank: a.bank ? a.bank.name : null,
        type: a.account_type, is_check: !!a.is_check_disbursement,
        uploaded: [...(uploadedBy[a.id] || [])],
        expected_through: through === undefined ? null : through,   // null on a former client: none expected
        former_client: through !== undefined,
      });
    }
    const communities = Object.entries(commMap).map(([name, accounts]) => ({ name, accounts, former_client: commMeta[name].former, expected_through: commMeta[name].through }));

    res.json({ months, communities });
  } catch (err) { handleErr(res, 'statement-tracker', err); }
});

// POST /statement-tracker/upload — one-click statement upload straight from the
// tracker grid. Staff pick the account's cell and drop a PDF; the statement's own
// dates place it in the right month. No back-and-forth to the rec screen.
// Body: multipart 'file' + bank_account_id (+ optional month YYYY-MM hint).
router.post('/statement-tracker/upload', stmtUpload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Pick a PDF to upload.' });
    const bankAccountId = req.body && req.body.bank_account_id;
    if (!bankAccountId) return res.status(400).json({ error: 'bank_account_id required.' });
    const { data: ba } = await supabase.from('bank_accounts').select('id, community_id, account_nickname').eq('id', bankAccountId).maybeSingle();
    if (!ba) return res.status(404).json({ error: 'account_not_found' });

    // Read the statement (period + balances + transactions).
    let ex;
    try { ex = await extractBankStatement(req.file.buffer, req.file.mimetype, req.file.originalname); }
    catch (e) { return res.status(500).json({ error: `Could not read that statement: ${e.message}` }); }

    const out = await finalizeStatementImport(ba, ex, req.file, req.body && req.body.month);
    res.json({ ok: true, ...out, account: ba.account_nickname, warnings: ex.warnings || [] });
  } catch (err) { handleErr(res, 'statement-tracker-upload', err); }
});

// --- matching helpers for the smart drop panel ---------------------------------
const _strip = (s) => String(s || '').toLowerCase()
  .replace(/\b(homeowners?|associations?|assoc|inc|incorporated|hoa|community|llc|ltd|co|the|of|at|and|cinco)\b/g, ' ')
  .replace(/[^a-z0-9]+/g, ' ').trim();
function matchCommunity(holder, communities) {
  const h = _strip(holder);
  if (!h) return null;
  let best = null, bestScore = 0;
  for (const c of communities) {
    const toks = _strip(c.legal_name || c.name).split(' ').filter(Boolean);
    if (!toks.length) continue;
    const hit = toks.filter((t) => h.includes(t)).length / toks.length;
    if (hit > bestScore) { bestScore = hit; best = c; }
  }
  return bestScore >= 0.75 ? best : null; // confident only
}
function matchAccount(ex, accts) {
  const l4 = String(ex.account_last4 || '').replace(/\D/g, '');
  if (l4) { const m = accts.filter((a) => (a.account_last4 || '') === l4); if (m.length === 1) return m[0]; }
  const hint = `${ex.account_name_hint || ''}`.toLowerCase();
  const bankN = String(ex.bank_name || '').toLowerCase().replace(/[^a-z]/g, '');
  const want = /money market|reserve/.test(hint) ? 'reserve' : /operating|checking/.test(hint) ? 'operating'
    : /savings/.test(hint) ? 'savings' : /adopt/.test(hint) ? 'adopt' : /ics|sweep/.test(hint) ? 'sweep' : null;
  let cands = accts.slice();
  if (want) cands = accts.filter((a) => {
    const n = (a.account_nickname || '').toLowerCase();
    if (want === 'sweep') return /sweep|ics/.test(n);
    if (want === 'operating') return /operating|checking/.test(n) && !/sweep|ics/.test(n);
    if (want === 'reserve') return /reserve|money market/.test(n) && !/sweep|ics/.test(n);
    if (want === 'savings') return /savings/.test(n);
    if (want === 'adopt') return /adopt/.test(n);
    return true;
  });
  if (cands.length > 1 && bankN) {
    const bc = cands.filter((a) => a.bank && bankN.includes(String(a.bank.name || '').toLowerCase().replace(/[^a-z]/g, '').slice(0, 7)));
    if (bc.length) cands = bc;
  }
  return cands.length === 1 ? cands[0] : null;
}

// POST /statement-tracker/smart-upload — drop a statement, the AI figures out the
// community + account + month and files it. Only asks when it genuinely can't
// tell. Body: multipart 'file' + optional community_id / bank_account_id overrides.
router.post('/statement-tracker/smart-upload', stmtUpload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Pick a PDF.' });
    let ex;
    try { ex = await extractBankStatement(req.file.buffer, req.file.mimetype, req.file.originalname); }
    catch (e) { return res.status(500).json({ error: `Could not read that statement: ${e.message}` }); }

    // Resolve community
    let communityId = req.body && req.body.community_id;
    const { data: comms } = await supabase.from('communities').select('id, name, legal_name');
    if (!communityId) {
      const c = matchCommunity(ex.account_holder_name, comms || []);
      if (!c) return res.json({ ok: false, needs: 'community', holder: ex.account_holder_name || null,
        bank: ex.bank_name || null, period_end: ex.period_end || null, communities: (comms || []).map((x) => ({ id: x.id, name: x.name })) });
      communityId = c.id;
    }
    const commName = (comms || []).find((x) => x.id === communityId);

    // Resolve account within the community
    const { data: accts } = await supabase.from('bank_accounts')
      .select('id, community_id, account_nickname, account_last4, bank:bank_id(name)').eq('community_id', communityId);
    let ba = null;
    if (req.body && req.body.bank_account_id) ba = (accts || []).find((a) => a.id === req.body.bank_account_id);
    else ba = matchAccount(ex, accts || []);
    if (!ba) return res.json({ ok: false, needs: 'account', community_id: communityId,
      community_name: commName ? commName.name : null, holder: ex.account_holder_name || null,
      bank: ex.bank_name || null, name_hint: ex.account_name_hint || null, period_end: ex.period_end || null,
      accounts: (accts || []).map((a) => ({ id: a.id, nickname: a.account_nickname, bank: a.bank ? a.bank.name : null })) });

    const out = await finalizeStatementImport(ba, ex, req.file);
    res.json({ ok: true, ...out, community: commName ? commName.name : null, account: ba.account_nickname });
  } catch (err) { handleErr(res, 'statement-tracker-smart-upload', err); }
});

// Shared import: dedup by month, store the PDF, insert the completed row + txns.
async function finalizeStatementImport(ba, ex, file, monthHint) {
  let periodEnd = ex.period_end || null, periodStart = ex.period_start || null;
  if (!periodEnd && monthHint && /^\d{4}-\d{2}$/.test(monthHint)) {
    const [y, m] = monthHint.split('-').map(Number);
    periodEnd = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); periodStart = `${monthHint}-01`;
  }
  const monthKey = periodEnd ? String(periodEnd).slice(0, 7) : null;
  if (monthKey) {
    const { data: exist } = await supabase.from('bank_statement_imports').select('id')
      .eq('bank_account_id', ba.id).eq('status', 'completed')
      .gte('statement_period_end', `${monthKey}-01`).lte('statement_period_end', periodEnd).limit(1);
    if (exist && exist.length) return { month: monthKey, already: true };
  }
  const sha = crypto.createHash('sha256').update(file.buffer).digest('hex');
  const safe = (file.originalname || 'bank-statement.pdf').replace(/[^a-zA-Z0-9._-]/g, '_');
  const path = `bank-statements/${ba.community_id}/${sha.slice(0, 12)}-${safe}`;
  try { await supabase.storage.from('documents').upload(path, file.buffer, { contentType: file.mimetype, upsert: true }); } catch (_) {}
  const { data: bsi, error } = await supabase.from('bank_statement_imports').insert({
    management_company_id: BEDROCK_MGMT_CO_ID, community_id: ba.community_id, bank_account_id: ba.id,
    statement_period_start: periodStart, statement_period_end: periodEnd,
    beginning_balance_cents: ex.beginning_balance_cents ?? null, ending_balance_cents: ex.ending_balance_cents ?? null,
    total_deposits_cents: ex.total_deposits_cents ?? null, total_withdrawals_cents: ex.total_withdrawals_cents ?? null,
    total_fees_cents: ex.total_fees_cents ?? null, total_interest_cents: ex.total_interest_cents ?? null,
    source_filename: file.originalname || null, source_storage_path: path, source_sha256: sha,
    source_file_size_bytes: file.size, source_file_mime: file.mimetype,
    extraction_raw: ex, extraction_warnings: ex.warnings || [], status: 'completed',
  }).select('id').single();
  if (error) throw error;
  const tx = (ex.transactions || []).filter((t) => t.posting_date && t.amount_cents != null).map((t) => ({
    bank_statement_import_id: bsi.id, posting_date: t.posting_date, amount_cents: t.amount_cents,
    description: t.description || null, check_number: t.check_number || null, transaction_type: t.transaction_type || 'other',
  }));
  if (tx.length) { try { await supabase.from('bank_statement_transactions').insert(tx); } catch (_) {} }

  // --- Downstream: keep the account + reconciliation in sync with the statement ---
  const extra = { last4_captured: false, rec: null };

  // 1) Capture the account's last-4 from the statement if we don't have it yet
  //    (helps future auto-matching + Bank Setup display). Never overwrites the
  //    full encrypted account number — that stays a deliberate entry for the MICR.
  try {
    const l4 = String(ex.account_last4 || '').replace(/\D/g, '');
    if (l4) {
      const { data: acct } = await supabase.from('bank_accounts').select('account_last4').eq('id', ba.id).maybeSingle();
      if (acct && !acct.account_last4) { await supabase.from('bank_accounts').update({ account_last4: l4 }).eq('id', ba.id); extra.last4_captured = l4; }
    }
  } catch (_) {}

  // 2) Wire the statement into the bank rec: upsert this account+period's
  //    reconciliation with the BANK side filled in (ending balance + the import).
  //    The GL side + matching follow when a GL export is attached — meaningful
  //    once the community's books are on trustEd.
  try {
    if (periodEnd) {
      const { data: recEx } = await supabase.from('bank_reconciliations')
        .select('id').eq('bank_account_id', ba.id).eq('period_end', periodEnd).maybeSingle();
      const recPatch = { bank_statement_import_id: bsi.id, bank_ending_balance_cents: ex.ending_balance_cents ?? null };
      if (recEx) { await supabase.from('bank_reconciliations').update(recPatch).eq('id', recEx.id); extra.rec = 'updated'; }
      else {
        await supabase.from('bank_reconciliations').insert({
          management_company_id: BEDROCK_MGMT_CO_ID, community_id: ba.community_id, bank_account_id: ba.id,
          period_start: periodStart, period_end: periodEnd, status: 'in_progress', ...recPatch,
        });
        extra.rec = 'created';
      }
    }
  } catch (e) { console.warn('[stmt-tracker] rec upsert skipped:', e.message); }

  // Kat wakes on every statement upload path (Ed 2026-12-01), not only the Bank Rec one.
  if (periodEnd) extra.kat = await require('../lib/banking/kat_events').afterStatementImported(supabase, { bank_account_id: ba.id, statement_period_end: periodEnd });
  return { month: monthKey, ...extra };
}

router.get('/accounts/:bankAccountId/config', async (req, res) => {
  try { res.json({ config: await getBankCheckConfig(req.params.bankAccountId) }); }
  catch (err) { handleErr(res, 'config-get', err); }
});

router.put('/accounts/:bankAccountId/config', express.json({ limit: '8mb' }), async (req, res) => {
  try { res.json({ config: await updateBankCheckConfig(req.params.bankAccountId, req.body || {}) }); }
  catch (err) { handleErr(res, 'config-put', err); }
});

// GET /banks — bank master list (for the account-setup picker).
router.get('/banks', async (req, res) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
  try {
    const { data, error } = await supabase.from('banks').select('id, name, aba_check').order('name');
    if (error) throw error;
    res.json({ banks: data || [] });
  } catch (err) { handleErr(res, 'banks', err); }
});

// GET /accounts — which communities have a bank account set up, and are they
// ready to print (routing + account number both present).
router.get('/accounts', async (req, res) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
  try {
    const { data, error } = await supabase.from('bank_accounts')
      .select('id, community_id, account_nickname, account_last4, account_number_encrypted, account_type, next_check_number, check_stock_format, check_stock_micr_pre_encoded, is_check_disbursement, community:community_id(name), bank:bank_id(name, aba_check)')
      .order('created_at', { ascending: false });
    if (error) throw error;
    // "ready to print" needs BOTH a routing number (via bank) AND the FULL
    // account number (encrypted) — last-4 alone can't build a MICR line.
    res.json({
      micr_font_installed: micrFontInstalled(), // blank-stock checks need a real E-13B font bundled
      accounts: (data || []).map(({ account_number_encrypted, ...a }) => ({
        ...a, has_full_number: !!account_number_encrypted,
        is_check_account: !!a.is_check_disbursement,
        ready: !!(a.bank && a.bank.aba_check && account_number_encrypted),
      })),
    });
  } catch (err) { handleErr(res, 'accounts-list', err); }
});

// POST /accounts — create a community's bank account. The account number is
// encrypted at rest (lib/crypto_field); only the last 4 are kept in the clear.
// ADMIN ONLY — this is bank credentials.
router.post('/accounts', express.json(), async (req, res) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
  try {
    const b = req.body || {};
    const acct = String(b.account_number || '').replace(/[^0-9]/g, '');
    if (!b.community_id || !b.bank_id || !acct || !b.next_check_number) {
      return res.status(400).json({ error: 'community_id, bank_id, account_number and next_check_number are required.' });
    }
    const STOCK = ['std_top', 'std_middle', 'std_bottom', 'voucher_top', 'three_per_page'];
    const stock = STOCK.includes(b.check_stock_format) ? b.check_stock_format : 'std_top';
    const row = {
      community_id: b.community_id, management_company_id: BEDROCK_MGMT_CO_ID, bank_id: b.bank_id,
      account_nickname: b.account_nickname || null,
      account_number_encrypted: encryptField(acct), account_last4: last4(acct),
      next_check_number: parseInt(b.next_check_number, 10) || 1000,
      check_stock_format: stock,
      check_stock_micr_pre_encoded: b.pre_encoded !== false,
      dual_sig_threshold_cents: b.dual_sig_threshold_cents ? parseInt(b.dual_sig_threshold_cents, 10) : null,
    };
    const { data, error } = await supabase.from('bank_accounts').insert(row).select('id').single();
    if (error) throw error;
    res.json({ ok: true, bank_account_id: data.id, account_last4: row.account_last4 });
  } catch (err) { handleErr(res, 'accounts-create', err); }
});

// PATCH /accounts/:id — complete/fix an EXISTING account (most communities
// already have their account rows from the fund-accounting setup; they just
// need the bank + the full account number filled in). Only sets what's provided.
router.patch('/accounts/:id', express.json(), async (req, res) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
  try {
    const b = req.body || {};
    const patch = {};
    if (b.bank_id) patch.bank_id = b.bank_id;
    if (b.next_check_number != null) patch.next_check_number = parseInt(b.next_check_number, 10) || 1000;
    if (b.account_nickname != null) patch.account_nickname = b.account_nickname || null;
    if (b.check_stock_format) {
      const STOCK = ['std_top', 'std_middle', 'std_bottom', 'voucher_top', 'three_per_page'];
      if (STOCK.includes(b.check_stock_format)) patch.check_stock_format = b.check_stock_format;
    }
    if (b.pre_encoded != null) patch.check_stock_micr_pre_encoded = b.pre_encoded !== false;
    if (b.dual_sig_threshold_cents != null) patch.dual_sig_threshold_cents = b.dual_sig_threshold_cents ? parseInt(b.dual_sig_threshold_cents, 10) : null;
    if (b.account_number) {
      const acct = String(b.account_number).replace(/[^0-9]/g, '');
      if (acct) { patch.account_number_encrypted = encryptField(acct); patch.account_last4 = last4(acct); }
    }
    if (!Object.keys(patch).length) return res.status(400).json({ error: 'nothing to update' });
    const { error } = await supabase.from('bank_accounts').update(patch).eq('id', req.params.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (err) { handleErr(res, 'accounts-patch', err); }
});

// POST /accounts/:id/designate-check — make THIS the community's sole check-
// disbursement account (checks can only ever be cut from it). Clears any other
// in the same community first (the DB also enforces one-per-community).
router.post('/accounts/:id/designate-check', express.json(), async (req, res) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
  try {
    const { data: acct } = await supabase.from('bank_accounts').select('id, community_id, bank_id').eq('id', req.params.id).maybeSingle();
    if (!acct) return res.status(404).json({ error: 'account_not_found' });
    if (!acct.bank_id) return res.status(400).json({ error: 'Link this account to a bank first — a check account needs a routing number.' });
    await supabase.from('bank_accounts').update({ is_check_disbursement: false }).eq('community_id', acct.community_id).eq('is_check_disbursement', true);
    const { error } = await supabase.from('bank_accounts').update({ is_check_disbursement: true }).eq('id', acct.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (err) { handleErr(res, 'designate-check', err); }
});

// GET /accounts/:id/test-print — a SAFE alignment print. Renders one sample
// check using the account's real bank config (routing + MICR) but FORCES the
// NON-NEGOTIABLE DRAFT watermark and consumes NO check number and posts NOTHING.
// For loading your check stock and checking that everything lands in the right
// spot before a live run.
router.get('/accounts/:id/test-print', async (req, res) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
  try {
    const cfg = await getBankCheckConfig(req.params.id, { forRender: true });
    if (!cfg.routing || !cfg.account_number) {
      return res.status(400).json({ error: 'This account is not ready to print — it needs a routing number (bank) and the full account number.' });
    }
    cfg.ready_for_print = false; // ALWAYS watermark a test print, even if the account is live-ready
    // Calibration marks: a target box the MICR must fill exactly, and a one-inch
    // ruler that catches printer scaling. On by default here because an alignment
    // print with nothing to measure against is what let a bad MICR line ship.
    // (Wells Fargo rejection, 2026-08-21.) ?calibration=0 turns them off.
    cfg.calibration = req.query.calibration !== '0';
    const sample = [{
      check_number: cfg.next_check_number || 1001,
      issue_date: new Date().toISOString().slice(0, 10),
      payee_name: 'VOID — ALIGNMENT TEST — NOT A VALID CHECK',
      amount_cents: 123456,
      memo: 'Alignment test print',
      invoices: [{ invoice_number: 'TEST', invoice_date: new Date().toISOString().slice(0, 10), description: 'Alignment test — not a real payment', amount_cents: 123456 }],
    }];
    const pdf = await renderChecksPDF(sample, cfg);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="check-alignment-test.pdf"');
    res.send(pdf);
  } catch (err) { handleErr(res, 'test-print', err); }
});

router.post('/run', express.json(), async (req, res) => {
  try {
    const b = req.body || {};
    // Who runs the checks is the signed-in staff member, never the request body (migration 622 payment controls).
    const actor = require('../lib/ap/payment_controls').staffActor(await getAuthedUser(req));
    if (!actor) return res.status(403).json({ error: 'sign_in_required', detail: 'Sign in as staff to run checks.' });

    // Do not cut checks for a community whose financials are switched off, or
    // one we have stopped managing.
    //
    // Ed 2026-08-21, on Eaglewood: "lets not do any financials or payments, our
    // last day will be 9/30." A check is signed on the association's account by
    // Bedrock as its agent — writing one after the agency ends is not a
    // bookkeeping error, it is signing on an account we no longer act for.
    //
    // Checked at the run, not at the render: the PDF is the visible step, and
    // the register row and the ledger entry are the ones that matter.
    if (b.community_id) {
      const { canDo } = require('../lib/community/lifecycle');
      const gate = await canDo('financials', b.community_id);
      if (!gate.allowed) {
        return res.status(409).json({ error: 'financials_closed', detail: gate.reason });
      }
    }

    const run = await createCheckRun({
      community_id: b.community_id, bank_account_id: b.bank_account_id,
      payment_date: b.payment_date, invoice_ids: b.invoice_ids, memo: b.memo, actor,
    });
    // NewFirst checks in this run become Kat's Positive Pay task now (event-driven; never throws).
    const positive_pay = await require('../lib/accounting/positive_pay_submissions').syncKatTask(supabase, { reason: 'check_run' });
    res.json({ ...run, positive_pay });
  } catch (err) { handleErr(res, 'run', err); }
});

router.get('/run/:printRunId/pdf', async (req, res) => {
  try {
    const data = await getRunForRender(req.params.printRunId);
    if (!data || !data.checks.length) return res.status(404).json({ error: 'run_not_found_or_empty' });
    const pdf = await renderChecksPDF(data.checks, data.bankConfig);
    // Generating the PDF is logged; it never marks a check printed (staff confirm that).
    try {
      const u = await getAuthedUser(req);
      await recordPrintEvents(data.rows, { event: 'pdf_generated', actor: u ? { user_id: u.user.id, name: u.full_name || u.email } : { name: 'check run' } });
    } catch (e) { console.warn('[checks] run-pdf print log not written:', e.code || '', e.message); }
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="checks-${req.params.printRunId.slice(0, 8)}.pdf"`);
    res.send(pdf);
  } catch (err) { handleErr(res, 'run-pdf', err); }
});

// Positive Pay (Ed 2026-10-22, migration 542). ONE cumulative file per bank, tracked
// from preparation to the bank's confirmation (lib/accounting/positive_pay_submissions).
// Preparing or downloading a file never marks it uploaded or accepted. The per-run and
// per-community downloads below are retired: an untracked file is how checks were
// omitted or could be sent twice.
const PPS = require('../lib/accounting/positive_pay_submissions');
const ppErr = (res, feature, err) => {
  if (err && err.code === 'not_found') return res.status(404).json({ error: err.message });
  if (err && (err.code === 'invalid_state' || err.code === 'duplicate_submission' || err.code === 'file_mismatch')) return res.status(409).json({ error: err.message, code: err.code });
  return handleErr(res, feature, err);
};
const actorFrom = (u) => ({ userId: u.user.id, name: u.full_name || u.email || 'Staff' });

const RETIRED_PP = { error: 'retired', detail: 'Positive Pay files are prepared on the Positive Pay page (/admin/positive-pay), one tracked file for all NewFirst accounts. This download is no longer available.' };
router.get('/run/:printRunId/positive-pay', (req, res) => res.status(410).json(RETIRED_PP));

// GET /positive-pay/status — what the next file would contain, the files and what needs attention.
router.get('/positive-pay/status', async (req, res) => {
  try {
    const u = await requireStaff(req, res); if (!u) return;
    res.json(await PPS.status(supabase, PPS.NEWFIRST_BANK_ID, { isAdmin: u.role === 'admin' }));
  } catch (err) { ppErr(res, 'pp-status', err); }
});

// POST /positive-pay/prepare — record the next file (status prepared). Sends nothing.
router.post('/positive-pay/prepare', express.json(), async (req, res) => {
  try {
    const u = await requireStaff(req, res); if (!u) return;
    const r = await PPS.prepare(supabase, { preparedBy: u.full_name || u.email || 'Staff', userId: u.user.id });
    await PPS.syncKatTask(supabase, { reason: 'prepared' });
    res.json(r);
  } catch (err) { ppErr(res, 'pp-prepare', err); }
});

// GET /positive-pay/submissions/:id/file — the exact file prepared. Changes nothing.
router.get('/positive-pay/submissions/:id/file', async (req, res) => {
  try {
    const u = await requireStaff(req, res); if (!u) return;
    const { submission, csv } = await PPS.rebuildFile(supabase, req.params.id);
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="${submission.file_name}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(csv);
  } catch (err) { ppErr(res, 'pp-file', err); }
});

// POST /positive-pay/submissions/:id/uploaded — the file was uploaded in the bank portal.
router.post('/positive-pay/submissions/:id/uploaded', express.json(), async (req, res) => {
  try {
    const u = await requireStaff(req, res); if (!u) return;
    const submission = await PPS.markUploaded(supabase, req.params.id, { actor: actorFrom(u), note: (req.body || {}).note || null });
    await PPS.syncKatTask(supabase, { reason: 'uploaded' });
    res.json({ submission });
  } catch (err) { ppErr(res, 'pp-uploaded', err); }
});

// POST /positive-pay/submissions/:id/outcome — NewFirst's import result (from prepared or uploaded):
//   { outcome: accepted|partially_accepted|rejected, evidence, bank_reference?, reason?, rejected?: [{check_register_id, reason}] }
router.post('/positive-pay/submissions/:id/outcome', express.json(), async (req, res) => {
  try {
    const u = await requireStaff(req, res); if (!u) return;
    const b = req.body || {};
    const r = await PPS.recordOutcome(supabase, req.params.id, { actor: actorFrom(u), outcome: b.outcome, evidence: b.evidence, bankReference: b.bank_reference || null, reason: b.reason || null, rejected: Array.isArray(b.rejected) ? b.rejected : [], rejectedCheckNumbers: Array.isArray(b.rejected_check_numbers) ? b.rejected_check_numbers : [] });
    await PPS.syncKatTask(supabase, { reason: `result_${b.outcome}` });
    res.json(r);
  } catch (err) { ppErr(res, 'pp-outcome', err); }
});

// POST /positive-pay/submissions/:id/cancel — a prepared file that will not be uploaded.
router.post('/positive-pay/submissions/:id/cancel', express.json(), async (req, res) => {
  try {
    const u = await requireStaff(req, res); if (!u) return;
    const submission = await PPS.cancel(supabase, req.params.id, { actor: actorFrom(u), reason: (req.body || {}).reason });
    await PPS.syncKatTask(supabase, { reason: 'cancelled' });
    res.json({ submission });
  } catch (err) { ppErr(res, 'pp-cancel', err); }
});

// POST /positive-pay/cutoff — ADMIN, once: sets the TrustEd Positive Pay START DATE (an internal
// control; unrelated to NewFirst's 10:00 am exception-decision cutoff). { from_date } is the first
// issue date the file covers. Records the signed-in owner who set it (never from a chat).
router.post('/positive-pay/cutoff', express.json(), async (req, res) => {
  try {
    const admin = await requireAdmin(req, res); if (!admin) return;
    const bank = await PPS.setCutoff(supabase, (req.body || {}).from_date, { setBy: `${admin.full_name || 'Owner'} <${admin.email}> (signed in)` });
    await PPS.syncKatTask(supabase, { reason: 'cutoff_set' });
    res.json({ bank });
  } catch (err) { ppErr(res, 'pp-cutoff', err); }
});

router.get('/register', async (req, res) => {
  try {
    const { community_id, bank_account_id, limit = '500' } = req.query;
    if (!community_id) return res.status(400).json({ error: 'community_id_required' });
    const BASE = 'id, bank_account_id, check_number, issue_date, payee_name, amount_cents, status, memo, voided_reason, cleared_date, print_run_id, created_at, reprinted_count, printed_at';
    const build = (cols) => {
      let q = supabase.from('check_register').select(cols)
        .eq('community_id', community_id)
        .order('issue_date', { ascending: false })
        .order('check_number', { ascending: false })
        .limit(Math.min(parseInt(limit, 10) || 500, 2000));
      if (bank_account_id) q = q.eq('bank_account_id', bank_account_id);
      return q;
    };
    let { data, error } = await build(BASE + ', print_status, print_confirmed_at, last_pdf_generated_at');
    let print_tracking = true;
    if (error && /print_status|print_confirmed_at|last_pdf_generated_at/.test(error.message || '')) { print_tracking = false; ({ data, error } = await build(BASE)); }
    if (error) throw error;
    res.json({ checks: (data || []).map((c) => ({ ...c, print_label: print_tracking ? printLabel(c) : null })), print_tracking });
  } catch (err) { handleErr(res, 'register', err); }
});

// The old per-community "Validation-Stop" CSV (masked account numbers, wrong header,
// untracked) is retired: NewFirst could not route it, and nothing recorded it.
router.get('/positive-pay-file', (req, res) => res.status(410).json(RETIRED_PP));

// Print / reprint a hand-picked set of checks into ONE combined PDF (Ed 2026-11-17). Any issue
// date; the ORIGINAL check number, payee, amount, date, payment and GL entry. Never posts or
// creates anything. Voided, stop-paid and cleared checks are refused; a check confirmed printed
// needs an admin, a reason and an acknowledgement that the original was destroyed and not
// released. The reprint is logged (who, when, why) BEFORE the PDF is sent.
router.post('/reprint', express.json(), async (req, res) => {
  try {
    const u = await requireStaff(req, res); if (!u) return;
    const b = req.body || {};
    if (!b.community_id) return res.status(400).json({ error: 'community_id_required' });
    const data = await getChecksForReprint({ community_id: b.community_id, check_register_ids: b.check_register_ids,
      isAdmin: u.role === 'admin', reason: b.reason || '', acknowledged: b.acknowledged === true });
    if (!data || !data.checks.length) return res.status(404).json({ error: 'no_reprintable_checks' });
    const pdf = await renderChecksPDF(data.checks, data.bankConfig);
    await recordPrintEvents(data.rows, { event: 'reprint_generated', actor: { user_id: u.user.id, name: u.full_name || u.email }, reason: b.reason || null });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="checks-reprint.pdf"');
    res.send(pdf);
  } catch (err) {
    if (err && err.code === 'reprint_locked') return res.status(409).json({ error: err.message });
    if (err && err.code === 'migration_pending') return res.status(409).json({ error: err.message });
    if (err && err.code === 'invalid_state') return res.status(400).json({ error: err.message });
    handleErr(res, 'reprint', err);
  }
});

// Record the physical result of a print: { outcome: 'printed' | 'failed', reason }. A PDF is
// never treated as a printed check until staff say so here.
router.post('/print-status', express.json(), async (req, res) => {
  try {
    const u = await requireStaff(req, res); if (!u) return;
    const b = req.body || {};
    if (!b.community_id) return res.status(400).json({ error: 'community_id_required' });
    res.json(await confirmPrint({ community_id: b.community_id, check_register_ids: b.check_register_ids, outcome: b.outcome, reason: b.reason || null,
      actor: { user_id: u.user.id, name: u.full_name || u.email } }));
  } catch (err) {
    if (err && (err.code === 'invalid_input')) return res.status(400).json({ error: err.message });
    if (err && (err.code === 'invalid_state' || err.code === 'migration_pending')) return res.status(409).json({ error: err.message });
    handleErr(res, 'print-status', err);
  }
});

// Print history of one check (who generated, reprinted, confirmed or failed it, and when).
router.get('/register/:id/print-history', async (req, res) => {
  try {
    const u = await requireStaff(req, res); if (!u) return;
    res.json({ events: await printHistory(req.params.id) });
  } catch (err) { handleErr(res, 'print-history', err); }
});

// Void a check — ADMIN ONLY. This reverses posted money: it unwinds the AP
// payment, reverses its GL entry, and reopens the bill. Every other mutating
// route in this file is admin-gated; this one rewrites a sealed financial
// record, so it is the last one that should have been open.
//
// The actor is taken from the verified Bearer token, NEVER from the body — an
// audit trail the caller can write its own name into is not an audit trail.
router.post('/void', express.json(), async (req, res) => {
  try {
    const admin = await requireAdmin(req, res); if (!admin) return;
    const b = req.body || {};
    if (!b.check_register_id) return res.status(400).json({ error: 'check_register_id_required' });
    if (!b.reason || !String(b.reason).trim()) {
      return res.status(400).json({ error: 'reason_required', detail: 'A void is a permanent audit record. Say why.' });
    }
    const voided = await voidCheck({
      check_register_id: b.check_register_id,
      reason: b.reason,
      disposition: b.disposition || 'reissue',
      user: admin.user.id,
    });
    // A check voided after it was sent to Positive Pay must be removed at the bank: Kat's task says so.
    await require('../lib/accounting/positive_pay_submissions').syncKatTask(supabase, { reason: 'void' });
    res.json(voided);
  } catch (err) {
    if (err && err.code === 'invalid_state') return res.status(409).json({ error: err.message });
    if (err && err.code === 'invalid_input') return res.status(400).json({ error: err.message });
    // The reversal posts into today's period. If the books are closed with no
    // open period, nothing was written — say so plainly instead of a 500.
    if (err && err.code === 'period_closed') {
      return res.status(409).json({ error: 'period_closed', detail: 'No open accounting period for today, so the reversing entry cannot post. Open the current period, then void.' });
    }
    handleErr(res, 'void', err);
  }
});

module.exports = router;
