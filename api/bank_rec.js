// ============================================================================
// Bank Reconciliation — three-way rec workflow
// ----------------------------------------------------------------------------
// Mounted at /api/bank-rec.
//
// Flow:
//   1. POST /reconciliations               — create rec shell (community, account, period)
//   2. POST /reconciliations/:id/bank-statement — upload bank statement PDF
//   3. POST /reconciliations/:id/check-register — link existing vantaca_import OR upload
//   4. POST /reconciliations/:id/gl              — link existing vantaca_import OR upload
//   5. POST /reconciliations/:id/run-match      — run matcher, persist items
//   6. PATCH /reconciliations/:id/items/:itemId — operator override
//   7. PATCH /reconciliations/:id               — notes, status transitions
//   8. GET   /reconciliations/:id/cheat-sheet   — printable HTML for Vantaca entry
//
// HONEST FRAMING (per Ed 2026-06-06):
// Today this is a cheat sheet for faster Vantaca data entry. Tomorrow when
// trustEd holds the full GL mirror, the Vantaca step drops out and this
// becomes the canonical rec.
// ============================================================================

const express = require('express');
const multer = require('multer');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');
const { extract: extractBankStatement } = require('../lib/banking/extractors/bank_statement');
const { parseDepositRegister, depositsToGlEntries } = require('../lib/banking/extractors/deposit_register');
const { parseVantacaPayPayouts } = require('../lib/banking/extractors/vantaca_pay_payouts');
const { parseCheckRegister, checksToMatcherShape } = require('../lib/banking/extractors/check_register');
const { parseGlTrialBalance } = require('../lib/banking/extractors/gl_cash');
const { reconcile } = require('../lib/banking/matcher');
const { boundaryReconcile } = require('../lib/banking/boundary_rec');
const { buildWorksheet, worksheetFromMatcher } = require('../lib/banking/clearing_worksheet');
const { safeErrorMessage } = require('./_safe_error');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const { BEDROCK_MGMT_CO_ID } = require('../lib/company');
const { countsInGl } = require('../lib/accounting/je_status');
// Reconciled / Unreconciled / Stale: the one answer every screen shows (Ed 2026-11-21).
const { withStandings } = require('../lib/banking/rec_standing');
const { insertStatementVersion } = require('../lib/banking/statement_versions');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });
const router = express.Router();

// YYYY-MM-DD minus N days (UTC). Used to widen the deposit window so a late
// prior-month deposit that clears early this month is still a candidate.
function isoMinusDays(iso, days) {
  const d = new Date(iso + 'T00:00:00Z');
  if (isNaN(d.getTime())) return null;
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Bank accounts (config)
// ---------------------------------------------------------------------------
router.get('/accounts', async (req, res) => {
  try {
    const { community_id } = req.query;
    let q = supabase.from('bank_accounts')
      .select('*, communities(name)')
      .eq('is_active', true)
      .order('account_nickname')
      .limit(200);
    if (community_id) q = q.eq('community_id', community_id);
    const { data, error } = await q;
    if (error) throw error;
    res.json({ accounts: data || [] });
  } catch (err) {
    console.error('[bank-rec] list accounts failed:', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

router.post('/accounts', express.json(), async (req, res) => {
  try {
    const { community_id, account_nickname, bank_name, account_last4, account_type, gl_account_number } = req.body || {};
    if (!community_id) return res.status(400).json({ error: 'community_id_required' });
    if (!account_nickname) return res.status(400).json({ error: 'account_nickname_required' });
    // Reject a GL link that isn't in this community's chart of accounts — a
    // phantom number silently blanks cash-on-hand (Ed 2026-08-14).
    if (gl_account_number) {
      const { glAccountExists } = require('../lib/accounting/check_run');
      const chk = await glAccountExists(community_id, gl_account_number);
      if (!chk.ok) return res.status(400).json({ error: `GL account ${gl_account_number} isn't in this community's chart of accounts.` });
    }
    const { data, error } = await supabase
      .from('bank_accounts')
      .insert({
        management_company_id: BEDROCK_MGMT_CO_ID,
        community_id,
        account_nickname,
        bank_name: bank_name || null,
        account_last4: account_last4 || null,
        account_type: account_type || 'operating',
        gl_account_number: gl_account_number || null,
      })
      .select('*')
      .single();
    if (error) throw error;
    res.json({ account: data });
  } catch (err) {
    console.error('[bank-rec] create account failed:', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---------------------------------------------------------------------------
// Reconciliations
// ---------------------------------------------------------------------------
router.post('/reconciliations', express.json(), async (req, res) => {
  try {
    const { community_id, bank_account_id, period_end, period_start, notes } = req.body || {};
    if (!community_id) return res.status(400).json({ error: 'community_id_required' });
    if (!period_end) return res.status(400).json({ error: 'period_end_required' });
    const { data, error } = await supabase
      .from('bank_reconciliations')
      .insert({
        management_company_id: BEDROCK_MGMT_CO_ID,
        community_id,
        bank_account_id: bank_account_id || null,
        period_end,
        period_start: period_start || null,
        status: 'in_progress',
        notes: notes || null,
      })
      .select('*')
      .single();
    if (error) throw error;
    res.json({ reconciliation: data });
  } catch (err) {
    console.error('[bank-rec] create rec failed:', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

router.get('/reconciliations', async (req, res) => {
  try {
    const { community_id, status, limit = '50' } = req.query;
    let q = supabase.from('bank_reconciliations')
      .select('*, communities(name, slug), bank_accounts(account_nickname, bank_name, account_last4)')
      .order('period_end', { ascending: false })
      .limit(Math.min(parseInt(limit, 10) || 50, 200));
    if (community_id) q = q.eq('community_id', community_id);
    if (status) q = q.eq('status', status);
    const { data, error } = await q;
    if (error) throw error;
    const rows = await withStandings(supabase, data || []);
    res.json({ reconciliations: rows });
  } catch (err) {
    console.error('[bank-rec] list recs failed:', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

router.get('/reconciliations/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const [{ data: rec, error: recErr }, { data: items }] = await Promise.all([
      supabase.from('bank_reconciliations')
        .select('*, communities(name, slug), bank_accounts(account_nickname, bank_name, account_last4)')
        .eq('id', id).maybeSingle(),
      supabase.from('bank_reconciliation_items')
        .select('*')
        .eq('reconciliation_id', id)
        .order('category')
        .order('date_ref', { ascending: true, nullsFirst: false })
        .limit(2000),
    ]);
    if (recErr) throw recErr;
    if (!rec) return res.status(404).json({ error: 'not_found' });

    // Pull source extractions so the UI can show what was matched
    let bankStatement = null;
    let checkRegister = null;
    let glExport = null;
    let bankStatementLines = [];
    if (rec.bank_statement_import_id) {
      // By id, active or superseded: the exact statement this reconciliation was saved against.
      const { data } = await supabase.from('bank_statement_imports')
        .select('*').eq('id', rec.bank_statement_import_id).maybeSingle();
      bankStatement = data;
      bankStatementLines = await require('../lib/db/fetch_all').fetchAllQuery(() => supabase.from('bank_statement_transactions')
        .select('id, posting_date, amount_cents, description, check_number, transaction_type').eq('bank_statement_import_id', rec.bank_statement_import_id), { orderBy: 'id' });
    }
    if (rec.check_register_import_id) {
      const { data } = await supabase.from('vantaca_imports')
        .select('*').eq('id', rec.check_register_import_id).maybeSingle();
      checkRegister = data;
    }
    if (rec.gl_import_id) {
      const { data } = await supabase.from('vantaca_imports')
        .select('*').eq('id', rec.gl_import_id).maybeSingle();
      glExport = data;
    }

    await withStandings(supabase, [rec]);
    res.json({
      reconciliation: rec,
      items: items || [],
      sources: { bank_statement: bankStatement, bank_statement_lines: bankStatementLines, check_register: checkRegister, gl_export: glExport },
    });
  } catch (err) {
    console.error('[bank-rec] get rec failed:', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

router.patch('/reconciliations/:id', express.json(), async (req, res) => {
  try {
    const { id } = req.params;
    const allowed = ['notes', 'status', 'period_start', 'bank_account_id'];
    const patch = {};
    for (const k of allowed) if (k in (req.body || {})) patch[k] = req.body[k];
    if (patch.status === 'exported_to_vantaca') patch.exported_at = new Date().toISOString();
    if (Object.keys(patch).length === 0) return res.status(400).json({ error: 'no_fields' });
    const { data, error } = await supabase
      .from('bank_reconciliations').update(patch).eq('id', id).select('*').single();
    if (error) throw error;
    res.json({ reconciliation: data });
  } catch (err) {
    console.error('[bank-rec] update rec failed:', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---------------------------------------------------------------------------
// Attach bank statement (upload + extract)
// ---------------------------------------------------------------------------
// Kat wakes on the upload itself (Ed 2026-11-04: event-driven, not a daily check for statements):
// she prepares that account's reconciliation for the statement month, and the Positive Pay watch
// looks for checks the statement shows cleared. Best-effort: the import is already saved, so a
// failure here is reported in the response and logged, never turned into a failed upload.
// One shared event (lib/banking/kat_events) for every statement upload path.
async function afterStatementImported({ bank_account_id, statement_period_end }) {
  const out = await require('../lib/banking/kat_events').afterStatementImported(supabase, { bank_account_id, statement_period_end });
  if (out.reconciliation && out.reconciliation.error) out.reconciliation.error = safeErrorMessage(new Error(out.reconciliation.error));
  return out;
}

router.post('/reconciliations/:id/bank-statement', upload.single('file'), async (req, res) => {
  try {
    const { id } = req.params;
    if (!req.file) return res.status(400).json({ error: 'file_required' });

    const { data: rec } = await supabase.from('bank_reconciliations')
      .select('*').eq('id', id).maybeSingle();
    if (!rec) return res.status(404).json({ error: 'rec_not_found' });

    const sha = crypto.createHash('sha256').update(req.file.buffer).digest('hex');
    const safeName = (req.file.originalname || 'bank-statement.pdf').replace(/[^a-zA-Z0-9._-]/g, '_');
    const storagePath = `bank-statements/${rec.community_id}/${sha.slice(0, 12)}-${safeName}`;
    try {
      await supabase.storage.from('documents').upload(storagePath, req.file.buffer, {
        contentType: req.file.mimetype, upsert: false,
      });
    } catch (e) { /* non-fatal */ }

    // Extract via Claude binary read
    let extracted = null;
    let warnings = [];
    try {
      extracted = await extractBankStatement(req.file.buffer, req.file.mimetype, req.file.originalname);
      warnings = extracted.warnings || [];
    } catch (e) {
      console.error('[bank-rec] bank statement extraction failed:', e.message);
      return res.status(500).json({ error: 'extraction_failed', detail: e.message });
    }

    // Same supersede rule as the account upload: a prior statement for this account and
    // statement end is voided and kept with its lines; nothing is deleted.
    const txRows = (extracted.transactions || []).filter((t) => t.posting_date && t.amount_cents != null).map((t) => ({
      posting_date: t.posting_date,
      amount_cents: t.amount_cents,
      description: t.description || null,
      check_number: t.check_number || null,
      transaction_type: t.transaction_type || 'other',
      raw_extracted_text: null,
    }));
    let ver;
    try {
      ver = await insertStatementVersion(supabase, {
        bank_account_id: rec.bank_account_id || null, period_end: rec.bank_account_id ? (extracted.period_end || null) : null, txRows,
        actor: (req.user && (req.user.email || req.user.id)) || null,
        base: {
          management_company_id: BEDROCK_MGMT_CO_ID,
          community_id: rec.community_id,
          bank_account_id: rec.bank_account_id || null,
          statement_period_start: extracted.period_start || null,
          statement_period_end: extracted.period_end || null,
          beginning_balance_cents: extracted.beginning_balance_cents ?? null,
          ending_balance_cents: extracted.ending_balance_cents ?? null,
          total_deposits_cents: extracted.total_deposits_cents ?? null,
          total_withdrawals_cents: extracted.total_withdrawals_cents ?? null,
          total_fees_cents: extracted.total_fees_cents ?? null,
          total_interest_cents: extracted.total_interest_cents ?? null,
          source_filename: req.file.originalname || null,
          source_storage_path: storagePath,
          source_sha256: sha,
          source_file_size_bytes: req.file.size,
          source_file_mime: req.file.mimetype,
          extraction_raw: extracted,
          extraction_warnings: warnings,
        },
      });
    } catch (e) {
      if (e.code === 'statement_write_failed') return res.status(500).json({ error: 'statement_not_saved', detail: 'The statement could not be saved completely. Any previously imported statement is unchanged and still active.' });
      throw e;
    }
    const bsi = ver.bsi;

    // Link to the reconciliation only while it is a working draft. A reconciliation that
    // was approved or reconciled keeps the statement it was saved against (it now reads
    // Stale if that statement was superseded); its evidence is never repointed.
    const [st] = await withStandings(supabase, [{ ...rec }]);
    const locked = st.approved || st.standing === 'reconciled' || st.standing === 'stale' || rec.status === 'reconciled';
    if (!locked) {
      await supabase.from('bank_reconciliations').update({
        bank_statement_import_id: bsi.id,
        bank_ending_balance_cents: extracted.ending_balance_cents ?? null,
      }).eq('id', id);
    }

    const kat = await afterStatementImported({ bank_account_id: rec.bank_account_id || null, statement_period_end: extracted.period_end || null });
    res.json({ bank_statement_import: bsi, transaction_count: ver.transaction_count, superseded_statement_ids: ver.superseded, linked_to_reconciliation: !locked, warnings, kat });
  } catch (err) {
    console.error('[bank-rec] attach bank statement failed:', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---------------------------------------------------------------------------
// Community/account-based bank statement upload — NOT tied to a rec record.
// Feeds the continuous register that the boundary summary + worksheet read by
// bank_account_id, so a freshly imported month shows up automatically.
//
// Idempotent: the same file (sha256) returns the existing import without
// re-inserting; a different file for the same account+period_end SUPERSEDES the
// prior statement (voided, kept with its lines as evidence) and becomes the
// active version. Only active statements are read for current calculations, so
// a double-upload never double-counts cash.
// ---------------------------------------------------------------------------
router.post('/accounts/:accountId/bank-statement', upload.single('file'), async (req, res) => {
  try {
    const { accountId } = req.params;
    if (!req.file) return res.status(400).json({ error: 'file_required' });

    const { data: ba } = await supabase.from('bank_accounts')
      .select('id, community_id, account_nickname, account_last4').eq('id', accountId).maybeSingle();
    if (!ba) return res.status(404).json({ error: 'account_not_found' });

    const sha = crypto.createHash('sha256').update(req.file.buffer).digest('hex');

    // Exact-dupe guard — same file already imported for this account.
    const { data: existing } = await supabase.from('bank_statement_imports')
      .select('id, statement_period_end').eq('bank_account_id', ba.id).eq('source_sha256', sha).maybeSingle();
    if (existing) {
      const { count } = await supabase.from('bank_statement_transactions')
        .select('id', { count: 'exact', head: true }).eq('bank_statement_import_id', existing.id);
      return res.json({ bank_statement_import: existing, transaction_count: count || 0, duplicate: true });
    }

    const safeName = (req.file.originalname || 'bank-statement.pdf').replace(/[^a-zA-Z0-9._-]/g, '_');
    const storagePath = `bank-statements/${ba.community_id}/${sha.slice(0, 12)}-${safeName}`;
    try {
      await supabase.storage.from('documents').upload(storagePath, req.file.buffer, {
        contentType: req.file.mimetype, upsert: false,
      });
    } catch (e) { /* non-fatal */ }

    let extracted = null, warnings = [];
    try {
      extracted = await extractBankStatement(req.file.buffer, req.file.mimetype, req.file.originalname);
      warnings = extracted.warnings || [];
    } catch (e) {
      console.error('[bank-rec] community statement extraction failed:', e.message);
      return res.status(500).json({ error: 'extraction_failed', detail: e.message });
    }

    // A corrected re-upload for the same account and statement end SUPERSEDES the prior
    // statement (voided, kept with every line as evidence); it never deletes it. The new
    // version is written in full first, so a failure leaves the original active.
    const txRows = (extracted.transactions || []).filter((t) => t.posting_date && t.amount_cents != null).map((t) => ({
      posting_date: t.posting_date,
      amount_cents: t.amount_cents,
      description: t.description || null,
      check_number: t.check_number || null,
      transaction_type: t.transaction_type || 'other',
      raw_extracted_text: null,
    }));
    let ver;
    try {
      ver = await insertStatementVersion(supabase, {
        bank_account_id: ba.id, period_end: extracted.period_end || null, txRows,
        actor: (req.user && (req.user.email || req.user.id)) || null,
        base: {
          management_company_id: BEDROCK_MGMT_CO_ID,
          community_id: ba.community_id,
          bank_account_id: ba.id,
          statement_period_start: extracted.period_start || null,
          statement_period_end: extracted.period_end || null,
          beginning_balance_cents: extracted.beginning_balance_cents ?? null,
          ending_balance_cents: extracted.ending_balance_cents ?? null,
          total_deposits_cents: extracted.total_deposits_cents ?? null,
          total_withdrawals_cents: extracted.total_withdrawals_cents ?? null,
          total_fees_cents: extracted.total_fees_cents ?? null,
          total_interest_cents: extracted.total_interest_cents ?? null,
          source_filename: req.file.originalname || null,
          source_storage_path: storagePath,
          source_sha256: sha,
          source_file_size_bytes: req.file.size,
          source_file_mime: req.file.mimetype,
          extraction_raw: extracted,
          extraction_warnings: warnings,
        },
      });
    } catch (e) {
      if (e.code === 'statement_write_failed') return res.status(500).json({ error: 'statement_not_saved', detail: 'The corrected statement could not be saved completely. The previously imported statement is unchanged and still active.' });
      throw e;
    }
    const bsi = ver.bsi;
    // Reconciliations saved against a superseded statement now read Stale (rec_standing); their evidence is untouched.

    const kat = await afterStatementImported({ bank_account_id: ba.id, statement_period_end: extracted.period_end || null });
    res.json({
      bank_statement_import: bsi,
      transaction_count: ver.transaction_count,
      superseded_statement_ids: ver.superseded,
      period_end: extracted.period_end || null,
      ending_balance_cents: extracted.ending_balance_cents ?? null,
      warnings,
      kat,
    });
  } catch (err) {
    console.error('[bank-rec] community bank statement upload failed:', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---------------------------------------------------------------------------
// Attach check register or GL — uses existing vantaca_imports row by ID,
// OR uploads a new one through that flow (operator can do either)
// ---------------------------------------------------------------------------
async function linkVantacaImport(recId, importId, fieldName, supabase) {
  // Verify the import exists and is the right report type for the field
  const expectedType = fieldName === 'check_register_import_id' ? 'check_register' : 'gl_export';
  const { data: imp } = await supabase.from('vantaca_imports')
    .select('*').eq('id', importId).maybeSingle();
  if (!imp) return { error: 'import_not_found' };
  if (imp.report_type !== expectedType) {
    return { error: `wrong_report_type — expected ${expectedType}, got ${imp.report_type}` };
  }
  const patch = { [fieldName]: importId };
  // If GL, also capture ending balance into the rec summary
  if (fieldName === 'gl_import_id' && imp.extraction_raw?.ending_balance_cents != null) {
    patch.gl_ending_balance_cents = imp.extraction_raw.ending_balance_cents;
  }
  const { error } = await supabase.from('bank_reconciliations').update(patch).eq('id', recId);
  if (error) return { error: error.message };
  return { ok: true, import: imp };
}

router.post('/reconciliations/:id/check-register', express.json(), async (req, res) => {
  try {
    const { id } = req.params;
    const { vantaca_import_id } = req.body || {};
    if (!vantaca_import_id) return res.status(400).json({ error: 'vantaca_import_id_required' });
    const result = await linkVantacaImport(id, vantaca_import_id, 'check_register_import_id', supabase);
    if (result.error) return res.status(400).json(result);
    res.json({ check_register_import: result.import });
  } catch (err) {
    console.error('[bank-rec] attach check register failed:', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

router.post('/reconciliations/:id/gl', express.json(), async (req, res) => {
  try {
    const { id } = req.params;
    const { vantaca_import_id } = req.body || {};
    if (!vantaca_import_id) return res.status(400).json({ error: 'vantaca_import_id_required' });
    const result = await linkVantacaImport(id, vantaca_import_id, 'gl_import_id', supabase);
    if (result.error) return res.status(400).json(result);
    res.json({ gl_import: result.import });
  } catch (err) {
    console.error('[bank-rec] attach gl failed:', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---------------------------------------------------------------------------
// Source-report uploads (.xls): deposit register, payout contents, check
// register. Each is parsed, the source file retained (documents bucket +
// library_documents), and the parsed structure stored on the rec as jsonb.
// ---------------------------------------------------------------------------
async function retainBankRecSource(file, rec, category, title) {
  const sha = crypto.createHash('sha256').update(file.buffer).digest('hex');
  const safeName = (file.originalname || 'report.xls').replace(/[^\w.\-]+/g, '_');
  const storage_path = `bank-rec/${rec.community_id}/${sha.slice(0, 12)}-${safeName}`;
  const { error: upErr } = await supabase.storage.from('documents').upload(storage_path, file.buffer, {
    contentType: file.mimetype || 'application/vnd.ms-excel', upsert: true,
  });
  if (upErr) console.warn('[bank-rec] source file upload failed:', upErr.message);
  let source_document_id = null;
  const { data: libDoc, error: libErr } = await supabase.from('library_documents').insert({
    management_company_id: rec.management_company_id || BEDROCK_MGMT_CO_ID,
    community_id: rec.community_id,
    category,
    title,
    file_name_original: file.originalname || null,
    file_path: storage_path,
    file_hash: sha,
    file_size_bytes: file.size,
    created_by_mgmt_company: 'Bedrock',
  }).select('id').single();
  if (libErr) console.warn('[bank-rec] source retention insert failed:', libErr.message);
  else source_document_id = libDoc.id;
  return { storage_path, source_document_id };
}

// Continuous register: uploads append into community-wide tables (replacing any
// existing rows in the same account + date range, so a re-upload is idempotent).
// run-match reads the relevant date range — this is what makes the books
// continuous and lets cross-month deposits match (Dec deposit clearing in Jan).
async function _replaceRange(table, community_id, account_last4, dateCol, lo, hi) {
  let q = supabase.from(table).delete().eq('community_id', community_id).gte(dateCol, lo).lte(dateCol, hi);
  if (account_last4 != null) q = q.eq('account_last4', account_last4);
  // A Vantaca payout upload replaces ITS rows only. Stripe payout components staged by the
  // webhook (kind 'stripe', migration 587) are settlement evidence for posted entries and are
  // never deleted by a file upload.
  if (table === 'bank_rec_payouts') q = q.or('kind.is.null,kind.neq.stripe');
  const { error } = await q;
  if (error) console.warn(`[bank-rec] ${table} replace failed:`, error.message);
}
async function _insertChunks(table, rows) {
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await supabase.from(table).insert(rows.slice(i, i + 500));
    if (error) console.warn(`[bank-rec] ${table} insert failed:`, error.message);
  }
}
async function ingestDeposits(community_id, parsed, filename) {
  for (const acct of (parsed.accounts || [])) {
    const deposits = (acct.deposits || []).filter((d) => d.date && d.amount_cents != null);
    if (!deposits.length) continue;
    const dates = deposits.map((d) => d.date).sort();
    await _replaceRange('bank_rec_deposits', community_id, acct.account_last4, 'deposit_date', dates[0], dates[dates.length - 1]);
    await _insertChunks('bank_rec_deposits', deposits.map((d) => ({
      community_id, account_last4: acct.account_last4, deposit_date: d.date,
      description: d.description, check_number: d.check_number, amount_cents: d.amount_cents, source_filename: filename,
    })));
  }
}
async function ingestChecks(community_id, parsed, filename) {
  for (const acct of (parsed.accounts || [])) {
    const checks = (acct.checks || []).filter((c) => c.amount_cents != null);
    if (!checks.length) continue;
    const dates = checks.map((c) => c.date).filter(Boolean).sort();
    if (dates.length) await _replaceRange('bank_rec_checks', community_id, acct.account_last4, 'check_date', dates[0], dates[dates.length - 1]);
    await _insertChunks('bank_rec_checks', checks.map((c) => ({
      community_id, account_last4: acct.account_last4, check_date: c.date || null,
      payee: c.payee, check_number: c.check_number, amount_cents: c.amount_cents, source_filename: filename,
    })));
  }
}
async function ingestPayouts(community_id, parsed, filename) {
  const pays = (parsed.payments || []).filter((p) => p.amount_cents != null);
  if (!pays.length) return;
  const dates = pays.map((p) => p.trxn_date).filter(Boolean).sort();
  if (dates.length) await _replaceRange('bank_rec_payouts', community_id, null, 'trxn_date', dates[0], dates[dates.length - 1]);
  await _insertChunks('bank_rec_payouts', pays.map((p) => ({
    community_id, trxn_date: p.trxn_date, payout_date: p.payout_date, account_ref: p.account_ref,
    kind: p.kind, txn_type: p.type, amount_cents: p.amount_cents, source_filename: filename,
  })));
  // Kat wakes on the payout contents (Ed 2026-12-01): blocked reconciliations for these months are re-prepared so the
  // receipts are proposed, and interest waiting on the payment history is re-checked. Best-effort, in the background.
  const months = [...new Set(dates.map((d) => `${String(d).slice(0, 7)}-01`))];
  setImmediate(() => require('../lib/banking/kat_events').afterReceiptsRecorded(supabase, { community_id, source: `payout contents ${filename || ''} were uploaded`.replace(/\s+/g, ' '), period_months: months })
    .catch((e) => console.error('[bank-rec] Kat wake after payout contents failed:', e.message)));
}

async function handleSourceUpload(req, res, { parse, column, category, label, ingest }) {
  const { id } = req.params;
  if (!req.file) return res.status(400).json({ error: 'file_required' });
  const { data: rec } = await supabase.from('bank_reconciliations').select('*').eq('id', id).maybeSingle();
  if (!rec) return res.status(404).json({ error: 'rec_not_found' });
  let parsed;
  try { parsed = parse(req.file.buffer); }
  catch (e) { return res.status(400).json({ error: `could_not_parse_${label}`, detail: e.message }); }
  // Continuous register (community-wide) + per-rec retention snapshot.
  try { if (ingest) await ingest(rec.community_id, parsed, req.file.originalname || null); }
  catch (e) { console.warn('[bank-rec] continuous ingest failed:', e.message); }
  const retain = await retainBankRecSource(req.file, rec, category, `${label} — ${rec.period_end || ''}`.trim());
  const payload = { storage_path: retain.storage_path, source_document_id: retain.source_document_id, uploaded_filename: req.file.originalname || null, parsed };
  const { error } = await supabase.from('bank_reconciliations').update({ [column]: payload }).eq('id', id);
  if (error) return res.status(500).json({ error: safeErrorMessage(error) });
  return res.json({ ok: true, [label]: { accounts: parsed.accounts ? parsed.accounts.length : undefined, count: parsed.payments ? parsed.payments.length : undefined, retained: !!retain.source_document_id } });
}

router.post('/reconciliations/:id/deposit-register', upload.single('file'), async (req, res) => {
  try { await handleSourceUpload(req, res, { parse: parseDepositRegister, column: 'deposit_register_data', category: 'bank_rec_source', label: 'deposit_register', ingest: ingestDeposits }); }
  catch (err) { console.error('[bank-rec] deposit register upload failed:', err); res.status(500).json({ error: safeErrorMessage(err) }); }
});

// Association-level payout contents (Ed 2026-12-01): Vantaca Pay payout reports go into the community's continuous
// payout register without a reconciliation row (the month's reconciliation may not exist yet, and uploading onto a
// stored one would rewrite its source). Kat then re-prepares any blocked reconciliation for those months.
router.post('/communities/:cid/payout-contents', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'file_required' });
    if (!/^[0-9a-f-]{36}$/i.test(String(req.params.cid))) return res.status(400).json({ error: 'community_required' });
    let parsed;
    try { parsed = parseVantacaPayPayouts(req.file.buffer); } catch (e) { return res.status(400).json({ error: 'could_not_parse_payout_contents', detail: e.message }); }
    await ingestPayouts(req.params.cid, parsed, req.file.originalname || null);
    const dates = (parsed.payments || []).map((p) => p.trxn_date).filter(Boolean).sort();
    res.json({ ok: true, payments: (parsed.payments || []).length, from: dates[0] || null, through: dates[dates.length - 1] || null, kat: 'Kat re-checks the blocked reconciliations and interest runs for these months now.' });
  } catch (err) { console.error('[bank-rec] association payout contents upload failed:', err); res.status(500).json({ error: safeErrorMessage(err) }); }
});

router.post('/reconciliations/:id/payout-contents', upload.single('file'), async (req, res) => {
  try { await handleSourceUpload(req, res, { parse: parseVantacaPayPayouts, column: 'vantaca_payout_data', category: 'bank_rec_source', label: 'payout_contents', ingest: ingestPayouts }); }
  catch (err) { console.error('[bank-rec] payout contents upload failed:', err); res.status(500).json({ error: safeErrorMessage(err) }); }
});

router.post('/reconciliations/:id/check-register-xls', upload.single('file'), async (req, res) => {
  try { await handleSourceUpload(req, res, { parse: parseCheckRegister, column: 'check_register_data', category: 'bank_rec_source', label: 'check_register', ingest: ingestChecks }); }
  catch (err) { console.error('[bank-rec] check register upload failed:', err); res.status(500).json({ error: safeErrorMessage(err) }); }
});

// GL Trial Balance detail (.xls) — the COMPLETE book for pre-cutover periods.
// Ingests the cash account's transactions into the continuous bank_rec_gl_cash
// ledger and records the opening anchor (the cash account's beginning balance
// at the earliest period seen) on the bank account, so run-match can compute
// the period-end GL cash balance automatically (anchor + cumulative).
async function ingestGlCash(community_id, parsed, filename, glAccountNumber, acctLast4) {
  const acct = (parsed.accounts || []).find((a) => a.account_number === glAccountNumber)
    || (parsed.accounts || []).find((a) => a.account_number === '1000');
  if (!acct) return { ingested: 0, beginning_cents: null };
  const txns = (acct.transactions || []).filter((t) => t.date && t.amount_cents != null);
  if (txns.length) {
    const dates = txns.map((t) => t.date).sort();
    await _replaceRange('bank_rec_gl_cash', community_id, acctLast4, 'posting_date', dates[0], dates[dates.length - 1]);
    await _insertChunks('bank_rec_gl_cash', txns.map((t) => ({
      community_id, account_last4: acctLast4, gl_account: acct.account_number,
      posting_date: t.date, ledger_id: t.ledger_id || null, description: t.description || null,
      amount_cents: t.amount_cents,
      check_number: (String(t.description || '').match(/check\s*#?\s*(\d+)/i) || [])[1] || null,
      source_filename: filename,
    })));
  }
  return { ingested: txns.length, beginning_cents: acct.beginning_cents };
}

router.post('/reconciliations/:id/gl-trial-balance', upload.single('file'), async (req, res) => {
  try {
    const { id } = req.params;
    if (!req.file) return res.status(400).json({ error: 'file_required' });
    const { data: rec } = await supabase.from('bank_reconciliations').select('*').eq('id', id).maybeSingle();
    if (!rec) return res.status(404).json({ error: 'rec_not_found' });
    let parsed;
    try { parsed = parseGlTrialBalance(req.file.buffer); }
    catch (e) { return res.status(400).json({ error: 'could_not_parse_gl_trial_balance', detail: e.message }); }

    // Map this rec's bank account → GL cash account number + last4.
    let glNum = '1000', last4 = null;
    if (rec.bank_account_id) {
      const { data: ba } = await supabase.from('bank_accounts')
        .select('gl_account_number, account_last4, opening_position').eq('id', rec.bank_account_id).maybeSingle();
      if (ba) { glNum = ba.gl_account_number || '1000'; last4 = ba.account_last4 || null; }
      // Set / extend the GL anchor to the EARLIEST beginning balance seen.
      const acct = (parsed.accounts || []).find((a) => a.account_number === glNum)
        || (parsed.accounts || []).find((a) => a.account_number === '1000');
      if (acct && parsed.period_start) {
        const op = (ba && ba.opening_position) || {};
        if (!op.gl_anchor || parsed.period_start < op.gl_anchor.date) {
          op.gl_anchor = { date: parsed.period_start, balance_cents: acct.beginning_cents };
          await supabase.from('bank_accounts').update({ opening_position: op }).eq('id', rec.bank_account_id);
        }
      }
    }

    const out = await ingestGlCash(rec.community_id, parsed, req.file.originalname || null, glNum, last4);
    await retainBankRecSource(req.file, rec, 'bank_rec_source', `gl_trial_balance — ${parsed.period_start || ''}..${parsed.period_end || ''}`.trim());
    return res.json({ ok: true, gl_trial_balance: { period: [parsed.period_start, parsed.period_end], cash_account: glNum, ingested: out.ingested } });
  } catch (err) { console.error('[bank-rec] gl trial balance upload failed:', err); res.status(500).json({ error: safeErrorMessage(err) }); }
});

// Opening reconciled position ("stake in the ground") for a bank account.
// { as_of_date, outstanding_checks:[{check_number, amount_cents, issue_date, payee}],
//   deposits_in_transit:[{amount_cents, date, description}], gl_anchor:{date, balance_cents} }
// Merges with any existing position so the GL-upload-set anchor isn't clobbered.
router.put('/accounts/:id/opening-position', express.json(), async (req, res) => {
  try {
    const { id } = req.params;
    const { as_of_date, outstanding_checks, deposits_in_transit, gl_anchor } = req.body || {};
    const { data: ba } = await supabase.from('bank_accounts').select('opening_position').eq('id', id).maybeSingle();
    const op = (ba && ba.opening_position) || {};
    if (as_of_date !== undefined) op.as_of_date = as_of_date;
    if (Array.isArray(outstanding_checks)) op.outstanding_checks = outstanding_checks;
    if (Array.isArray(deposits_in_transit)) op.deposits_in_transit = deposits_in_transit;
    if (gl_anchor !== undefined) op.gl_anchor = gl_anchor;
    const { error } = await supabase.from('bank_accounts').update({ opening_position: op }).eq('id', id);
    if (error) return res.status(500).json({ error: safeErrorMessage(error) });
    return res.json({ ok: true, opening_position: op });
  } catch (err) { res.status(500).json({ error: safeErrorMessage(err) }); }
});

// ---------------------------------------------------------------------------
// Boundary reconciliation summary — book vs bank = deposits in transit, by month.
// The accountant's view: each month-end's GL cash balance vs the bank statement,
// with the online deposits-in-transit (from the payout settlement key) explained
// and the rest surfaced as a review residual. Reads live, no persistence.
//   GET /boundary-summary?community_id=...&bank_account_id=...  (account_last4 only if unique)
// ---------------------------------------------------------------------------
// "Credit Distribution" hits the cash account on both sides (net zero) — an
// internal subledger reclass, not real cash. Excluded from the matchable items.
const WASH_RE = /credit distribution/i;

// Reconcile ONE month with the main matcher — the single source of truth shared
// by the worksheet and the summary so they can never disagree. Era-aware: live
// trustEd GL when it exists, else the ingested Vantaca GL cash on the opening
// anchor; bank starts after the cutover for the ingested era. Returns the matcher
// result plus the inputs the worksheet needs to present it.
async function reconcileMonthCore(community_id, ba, cashAcctId, period_end) {
  const { data: glRaw } = await supabase.from('journal_entry_lines')
    .select('id, debit_cents, credit_cents, memo, journal_entries!inner(posting_date, source_module, community_id, status, description, void_reversal_je_id)')
    .eq('account_id', cashAcctId).lte('journal_entries.posting_date', period_end)
    .eq('journal_entries.community_id', community_id).limit(100000);
  const glLive = (glRaw || []).filter((l) => countsInGl(l.journal_entries));
  const { data: baOpen } = await supabase.from('bank_accounts').select('opening_position').eq('id', ba.id).maybeSingle();
  const openPos = (baOpen && baOpen.opening_position) || {};
  const anchor = openPos.gl_anchor || null;
  const anchorBalance = anchor ? Number(anchor.balance_cents || 0) : 0;
  const cutover = openPos.as_of_date || null;
  const isLive = glLive.length > 0;
  let glItems, glBalance, eraStart, glBeginAt;
  if (isLive) {
    glBalance = glLive.reduce((a, l) => a + Number(l.debit_cents) - Number(l.credit_cents), 0);
    const operational = glLive.filter((l) => l.journal_entries.source_module !== 'opening_entry' && !WASH_RE.test(l.memo || ''));
    eraStart = operational.length ? operational.map((l) => l.journal_entries.posting_date).sort()[0] : period_end.slice(0, 8) + '01';
    glItems = operational.map((l) => { const amt = Number(l.debit_cents) - Number(l.credit_cents); return { id: l.id, date: l.journal_entries.posting_date, amount_cents: amt, description: l.memo || l.journal_entries.description || '', check_number: ((l.memo || '').match(/check\s*#?\s*(\d+)/i) || [])[1] || null }; }).filter((g) => g.amount_cents !== 0);
    glBeginAt = (d) => glLive.filter((l) => l.journal_entries.posting_date < d).reduce((a, l) => a + Number(l.debit_cents) - Number(l.credit_cents), 0);
  } else {
    const { data: glcash } = await supabase.from('bank_rec_gl_cash').select('id, posting_date, description, amount_cents, check_number').eq('community_id', community_id).eq('account_last4', ba.account_last4).lte('posting_date', period_end).order('posting_date').limit(50000);
    glBalance = anchorBalance + (glcash || []).reduce((a, g) => a + Number(g.amount_cents), 0);
    eraStart = cutover || (anchor && anchor.date) || (period_end.slice(0, 8) + '01');
    glItems = (glcash || []).filter((g) => (!cutover || g.posting_date > cutover) && !WASH_RE.test(g.description || '')).map((g) => ({ id: g.id, date: g.posting_date, amount_cents: Number(g.amount_cents), description: g.description || '', check_number: g.check_number || ((g.description || '').match(/check\s*#?\s*(\d+)/i) || [])[1] || null })).filter((g) => g.amount_cents !== 0);
    glBeginAt = (d) => anchorBalance + (glcash || []).filter((g) => g.posting_date < d).reduce((a, g) => a + Number(g.amount_cents), 0);
  }
  // The cutover month (and earlier) is the settled baseline — book = bank, nothing
  // to reconcile. Otherwise the bank starts after the cutover (ingested) / at the
  // era start (live).
  const isBaseline = !isLive && cutover && period_end <= cutover;
  let stmtQ = supabase.from('bank_statement_imports').select('id, statement_period_end, beginning_balance_cents, ending_balance_cents').eq('bank_account_id', ba.id).eq('status', 'completed').lte('statement_period_end', period_end).order('statement_period_end', { ascending: true });
  if (isLive || !cutover) stmtQ = stmtQ.gte('statement_period_end', eraStart);
  else if (!isBaseline) stmtQ = stmtQ.gt('statement_period_end', cutover);
  const { data: stmts } = await stmtQ;
  const thisStmt = (stmts || []).slice().reverse().find((st) => st.ending_balance_cents != null) || null;
  const bankEnding = thisStmt ? thisStmt.ending_balance_cents : glBalance;
  let bankItems = [];
  if (!isBaseline) {
    const { data: bankRaw } = await supabase.from('bank_statement_transactions').select('id, posting_date, amount_cents, description, check_number, transaction_type').in('bank_statement_import_id', (stmts || []).map((x) => x.id)).limit(20000);
    bankItems = (bankRaw || []).map((b) => ({ id: b.id, date: b.posting_date, amount_cents: Number(b.amount_cents), description: b.description || '', check_number: b.check_number || null, transaction_type: b.transaction_type || (b.check_number ? 'check' : (Number(b.amount_cents) >= 0 ? 'deposit' : 'debit')) }));
  }
  const glEntries = glItems.map((g) => ({ ref: String(g.id), posting_date: g.date, entry_type: g.amount_cents >= 0 ? 'deposit' : 'payment', amount_signed_cents: g.amount_cents, description: g.description, check_number: g.check_number }));
  const bankTransactions = bankItems.map((b) => ({ id: b.id, posting_date: b.date, amount_cents: b.amount_cents, transaction_type: b.transaction_type, check_number: b.check_number, description: b.description }));
  const result = reconcile({ bankTransactions, checkRegisterChecks: [], glEntries, vantacaPayouts: [], openingPosition: isLive ? {} : openPos, bankEndingCents: bankEnding, glEndingCents: glBalance, bookIsComplete: true });
  return { openPos, isLive, eraStart, cutover, glItems, bankItems, glBalance, bankEnding, thisStmt, glBeginAt, result };
}

// Resolve the ONE bank account a request means. The unique bank_account_id is
// the key. Last four digits are not unique: an operating account and its ICS
// sweep can share them, and a last4 lookup silently returned whichever row the
// database listed first (Ed 2026-11-21). last4 is
// still accepted from older links, but only when exactly one account has it.
const OPERATING_GL = ['1000', '1005', '10100'];
async function resolveBankAccount(community_id, { bank_account_id, account_last4 }) {
  const { data: bas } = await supabase.from('bank_accounts')
    .select('id, account_last4, account_nickname, gl_account_number').eq('community_id', community_id);
  const list = bas || [];
  if (bank_account_id) {
    const ba = list.find((a) => a.id === bank_account_id);
    return ba ? { ba } : { status: 404, error: 'bank_account_not_found' };
  }
  if (account_last4) {
    const hits = list.filter((a) => a.account_last4 === account_last4);
    if (hits.length === 1) return { ba: hits[0] };
    if (!hits.length) return { status: 404, error: 'bank_account_not_found' };
    return { status: 409, error: 'ambiguous_account_last4', detail: `${hits.length} accounts end ${account_last4}; pass bank_account_id`, candidates: hits.map((a) => ({ id: a.id, account_nickname: a.account_nickname, gl_account_number: a.gl_account_number })) };
  }
  for (const n of OPERATING_GL) { const ba = list.find((a) => String(a.gl_account_number) === n); if (ba) return { ba }; }
  return list[0] ? { ba: list[0] } : { status: 404, error: 'bank_account_not_found' };
}

// The GL cash account for a bank account: its own mapped number. Falling back to
// 1000 when the mapped number is missing would put a second account's activity on
// operating cash, so the fallback applies only when no number is mapped at all.
async function cashAccountIdFor(community_id, ba) {
  const tryNums = ba.gl_account_number ? [String(ba.gl_account_number)] : OPERATING_GL;
  for (const n of tryNums) {
    const { data: a } = await supabase.from('chart_of_accounts').select('id').eq('community_id', community_id).eq('account_number', n).maybeSingle();
    if (a) return a.id;
  }
  return null;
}

// The stored reconciliations of one bank account, keyed by month, each with
// its standing. Months before the community's GL cutover are before conversion:
// trustEd's GL did not exist yet, so they are neither reconciled nor a failure.
async function storedStandingByMonth(community_id, bank_account_id) {
  const { data: recs, error } = await supabase.from('bank_reconciliations')
    .select('id, bank_account_id, period_end, status, difference_cents, gl_ending_balance_cents, prepared_at, updated_at')
    .eq('bank_account_id', bank_account_id).neq('status', 'voided').order('period_end', { ascending: true }).limit(500);
  if (error) throw error;
  await withStandings(supabase, recs || []);
  const byEnd = new Map();
  // Keyed by MONTH: a statement can end on the last business day (10/30) while the
  // reconciliation is stored at the calendar month end (10/31).
  for (const r of recs || []) byEnd.set(String(r.period_end).slice(0, 7), r);
  const { data: comm } = await supabase.from('communities').select('gl_cutover_date').eq('id', community_id).maybeSingle();
  // Kat's latest live run per month (posted > prepared/held), so an unsaved month still opens a workpaper.
  const { data: runs } = await supabase.from('accounting_runs').select('id, period_month, status, created_at').eq('process', 'bank_reconciliation').eq('subject_id', bank_account_id).in('status', ['posted', 'prepared', 'held']).order('created_at', { ascending: false }).limit(500);
  const runByMonth = new Map();
  for (const r of runs || []) { const k = String(r.period_month).slice(0, 7); const cur = runByMonth.get(k); if (!cur || (cur.status !== 'posted' && r.status === 'posted')) runByMonth.set(k, r); }
  byEnd.runs = runByMonth;
  return { byEnd, cutover: (comm && comm.gl_cutover_date) || null };
}
function standingFields(stored, period_end, cutover) {
  const pe = String(period_end).slice(0, 10);
  const r = stored.get(pe.slice(0, 7));
  const run = stored.runs && stored.runs.get(pe.slice(0, 7));
  const runFields = { run_id: run ? run.id : null, run_status: run ? run.status : null };
  const out = standingFieldsCore(r, pe, cutover);
  return { ...out, ...runFields };
}
function standingFieldsCore(r, pe, cutover) {
  if (cutover && pe < String(cutover).slice(0, 10)) return { standing: 'before_conversion', standing_label: 'Before conversion', standing_reasons: [`before the ${String(cutover).slice(0, 10)} GL cutover`], reconciliation_id: r ? r.id : null, approved: false };
  if (!r) return { standing: 'unreconciled', standing_label: 'Unreconciled', standing_reasons: ['no reconciliation saved for the month'], reconciliation_id: null, approved: false };
  return { standing: r.standing, standing_label: r.standing_label, standing_reasons: r.standing_reasons, reconciliation_id: r.id, approved: !!r.approved };
}

router.get('/boundary-summary', async (req, res) => {
  try {
    const community_id = req.query.community_id;
    if (!community_id) return res.status(400).json({ error: 'community_id_required' });
    const r = await resolveBankAccount(community_id, { bank_account_id: req.query.bank_account_id || null, account_last4: req.query.account_last4 || null });
    if (!r.ba) return res.status(r.status).json({ error: r.error, detail: r.detail, candidates: r.candidates });
    const ba = r.ba;
    const cashAcctId = await cashAccountIdFor(community_id, ba);
    if (!cashAcctId) return res.status(404).json({ error: 'cash_account_not_found', gl_account_number: ba.gl_account_number });

    // One row per month-end — reconcile each with the SAME engine the worksheet
    // uses (reconcileMonthCore), so the summary status matches the detail exactly.
    const { data: stmts } = await supabase.from('bank_statement_imports')
      .select('statement_period_end, ending_balance_cents')
      .eq('bank_account_id', ba.id).eq('status', 'completed').order('statement_period_end', { ascending: true });
    const monthEnds = (stmts || []).filter((st) => st.ending_balance_cents != null).map((st) => st.statement_period_end);
    const months = [];
    const { byEnd: storedRecs, cutover } = await storedStandingByMonth(community_id, ba.id);
    for (const ME of monthEnds) {
      const core = await reconcileMonthCore(community_id, ba, cashAcctId, ME);
      const sum = core.result.summary;
      months.push({
        period_end: ME,
        book_cents: core.glBalance,
        bank_cents: core.bankEnding,
        book_minus_bank_cents: core.glBalance - core.bankEnding,
        deposits_in_transit_cents: sum.deposits_in_transit_total_cents,
        outstanding_checks_cents: sum.outstanding_checks_total_cents,
        residual_cents: sum.difference_cents,
        // reconciled: the live worksheet balances today. It is NOT the month's standing.
        reconciled: sum.balanced,
        ...standingFields(storedRecs, ME, cutover),
      });
    }

    return res.json({ bank_account_id: ba.id, account_last4: ba.account_last4, account_nickname: ba.account_nickname, gl_account_number: ba.gl_account_number, gl_cutover_date: cutover, months });
  } catch (err) {
    console.error('[bank-rec] boundary-summary failed:', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---------------------------------------------------------------------------
// Clearing worksheet — the traditional bank-rec register (GL | Bank columns).
// Every live GL cash line and bank line through period-end; matches pre-populated,
// each Accept/Reopen decision persisted (bank_rec_clearing) and carried forward.
//   GET  /worksheet?community_id=&bank_account_id=&period_end=  (account_last4 only if unique)
//   POST /worksheet/clear  { community_id, bank_account_id, side, source_id, status, match_group? }
// ---------------------------------------------------------------------------
router.get('/worksheet', async (req, res) => {
  try {
    const community_id = req.query.community_id;
    const period_end = req.query.period_end;
    if (!community_id || !period_end) return res.status(400).json({ error: 'community_id_and_period_end_required' });
    const r = await resolveBankAccount(community_id, { bank_account_id: req.query.bank_account_id || null, account_last4: req.query.account_last4 || null });
    if (!r.ba) return res.status(r.status).json({ error: r.error, detail: r.detail, candidates: r.candidates });
    const ba = r.ba;
    const cashAcctId = await cashAccountIdFor(community_id, ba);
    if (!cashAcctId) return res.status(404).json({ error: 'cash_account_not_found', gl_account_number: ba.gl_account_number });

    // Reconcile this month with the shared engine (same as the summary card).
    const core = await reconcileMonthCore(community_id, ba, cashAcctId, period_end);
    const { glItems, bankItems, glBalance, bankEnding, thisStmt, glBeginAt, result, eraStart } = core;

    // Operator Accept/Reopen overrides (defensive: works before migration 242).
    const overrides = {};
    try {
      const { data: ov } = await supabase.from('bank_rec_clearing')
        .select('side, source_id, status, match_group').eq('community_id', community_id).eq('bank_account_id', ba.id);
      (ov || []).forEach((o) => { overrides[o.side + ':' + o.source_id] = { status: o.status, match_group: o.match_group }; });
    } catch (e) { /* bank_rec_clearing not migrated yet — no overrides */ }

    // Present THIS month: beginning balances = prior month-end; matched lines that
    // cleared this month + the still-open carry-forward items.
    const periodStart = period_end.slice(0, 8) + '01';
    const bankBeginning = thisStmt && thisStmt.beginning_balance_cents != null ? thisStmt.beginning_balance_cents : null;
    const glBeginning = glBeginAt(periodStart);
    const full = worksheetFromMatcher(result, { glItems, bankItems, overrides, bankEndingCents: bankEnding, glBalanceCents: glBalance, periodEnd: period_end });
    const inMonth = (d) => d && d >= periodStart && d <= period_end;
    const worksheet = {
      ...full,
      bank_beginning_cents: bankBeginning,
      gl_beginning_cents: glBeginning,
      period_start: periodStart,
      // matched lines that CLEARED this month (a bank line dated in the month)
      matched: full.matched.filter((g) => g.bank.some((b) => inMonth(b.date))),
      // open bank items are only relevant when they hit the bank this month
      open_bank_unrecorded: full.open_bank_unrecorded.filter((b) => inMonth(b.date)),
      // open GL deposits/checks carry forward — keep the cumulative outstanding set
    };
    const { byEnd: storedRecs, cutover } = await storedStandingByMonth(community_id, ba.id);
    return res.json({ bank_account_id: ba.id, account_last4: ba.account_last4, account_nickname: ba.account_nickname, gl_account_number: ba.gl_account_number, era_start: eraStart, worksheet, ...standingFields(storedRecs, period_end, cutover) });
  } catch (err) {
    console.error('[bank-rec] worksheet failed:', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

router.post('/worksheet/clear', express.json(), async (req, res) => {
  try {
    const { community_id, bank_account_id, side, source_id, status, match_group, note } = req.body || {};
    if (!community_id || !bank_account_id || !side || !source_id || !status) return res.status(400).json({ error: 'missing_fields' });
    if (!['gl', 'bank'].includes(side) || !['cleared', 'open'].includes(status)) return res.status(400).json({ error: 'bad_value' });
    const { error } = await supabase.from('bank_rec_clearing')
      .upsert({ community_id, bank_account_id, side, source_id: String(source_id), status, match_group: match_group || null, note: note || null, updated_at: new Date().toISOString() },
        { onConflict: 'bank_account_id,side,source_id' });
    if (error) return res.status(500).json({ error: safeErrorMessage(error) });
    return res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: safeErrorMessage(err) }); }
});

// ---------------------------------------------------------------------------
// Run the matcher
// ---------------------------------------------------------------------------
router.post('/reconciliations/:id/run-match', async (req, res) => {
  try {
    const { id } = req.params;
    const { data: rec } = await supabase.from('bank_reconciliations')
      .select('*').eq('id', id).maybeSingle();
    if (!rec) return res.status(404).json({ error: 'rec_not_found' });
    if (!rec.bank_statement_import_id) return res.status(400).json({ error: 'bank_statement_required' });

    // Book sources — check register + GL fallback from linked vantaca_imports.
    let checkRegisterChecks = [];
    if (rec.check_register_import_id) {
      const { data: cr } = await supabase.from('vantaca_imports')
        .select('extraction_raw').eq('id', rec.check_register_import_id).maybeSingle();
      checkRegisterChecks = (cr && cr.extraction_raw && cr.extraction_raw.checks) || [];
    }
    let glEntries = [];
    let glEndingCents = rec.gl_ending_balance_cents;
    if (rec.gl_import_id) {
      const { data: gl } = await supabase.from('vantaca_imports')
        .select('extraction_raw').eq('id', rec.gl_import_id).maybeSingle();
      glEntries = (gl && gl.extraction_raw && gl.extraction_raw.entries) || [];
      if (glEndingCents == null) glEndingCents = gl && gl.extraction_raw && gl.extraction_raw.ending_balance_cents;
    }

    const periodEnd = rec.period_end || null;
    const periodStart = rec.period_start || (periodEnd ? periodEnd.slice(0, 8) + '01' : null);

    // Pick the matching account section from each multi-account report by last4.
    let acctLast4 = null;
    if (rec.bank_account_id) {
      const { data: ba } = await supabase.from('bank_accounts').select('account_last4').eq('id', rec.bank_account_id).maybeSingle();
      acctLast4 = ba && ba.account_last4 ? ba.account_last4 : null;
    }
    const pickAccount = (accounts) => {
      if (!accounts || !accounts.length) return null;
      if (acctLast4) { const m = accounts.find((a) => a.account_last4 === acctLast4); if (m) return m; }
      return accounts[0];
    };

    // ------------------------------------------------------------------
    // BOOK SIDE = the GL cash account (Ed: reconcile to the GL, the COMPLETE
    // book — not the registers — "it is the foundation of accounting to
    // reconcile cash"). Two sources, chosen by period:
    //   • post-cutover: trustEd's live journal_entry_lines for the cash account
    //   • pre-cutover : the ingested Vantaca GL cash detail (bank_rec_gl_cash)
    // Operational transactions feed the matcher; the opening / balance-forward
    // entry is kept in the ending balance but not offered as a matchable item.
    // The opening reconciled position ("stake in the ground") clears forward so
    // a community with a decade of history still ties to $0 without a fictional
    // clean baseline. Registers are only the fallback when no GL cash exists.
    // ------------------------------------------------------------------
    let vantacaPayouts = [];
    let coverageStart = null;
    let openingPosition = {};
    let openingForMatch = {};   // stake actually passed to the matcher for THIS period
    let usingGlCash = false;
    let glDepositsAreGross = false; // live GL books owner payments individually (gross)

    // Vantaca's "Credit Distribution" lines hit the cash account on BOTH sides
    // (Dr 1000 / Cr 1000, same property, same day) — an internal credit reclass
    // mis-booked to cash that nets to zero. Not a real cash movement, so it's
    // excluded from the matchable items (keeps the audit trail clean and stops
    // phantom +X/−X pairs from stealing real deposit/payment batches). It nets
    // to zero, so the GL ending balance is unaffected.
    const isCashWash = (memo) => /credit distribution/i.test(String(memo || ''));

    let cashAcctId = null, openingAnchor = null;
    {
      const { data: ba2 } = await supabase.from('bank_accounts')
        .select('gl_account_number, opening_position').eq('id', rec.bank_account_id).maybeSingle();
      openingPosition = (ba2 && ba2.opening_position) || {};
      openingAnchor = openingPosition.gl_anchor || null;
      const tryNums = [ba2 && ba2.gl_account_number, '1000', '1005', '10100'].filter(Boolean);
      for (const n of tryNums) {
        const { data: a } = await supabase.from('chart_of_accounts').select('id')
          .eq('community_id', rec.community_id).eq('account_number', n).maybeSingle();
        if (a) { cashAcctId = a.id; break; }
      }
    }

    // Live trustEd GL cash lines through period end (empty for pre-cutover periods).
    let liveLines = [];
    if (cashAcctId && periodEnd) {
      const { data: ll } = await supabase.from('journal_entry_lines')
        .select('debit_cents, credit_cents, memo, journal_entries!inner(posting_date, description, source_module, community_id, status, void_reversal_je_id)')
        .eq('account_id', cashAcctId)
        .lte('journal_entries.posting_date', periodEnd)
        .eq('journal_entries.community_id', rec.community_id)
        .limit(50000);
      liveLines = (ll || []).filter((l) => countsInGl(l.journal_entries));
    }

    if (liveLines.length) {
      usingGlCash = true;
      glEndingCents = liveLines.reduce((s, l) => s + Number(l.debit_cents) - Number(l.credit_cents), 0);
      glEntries = liveLines
        .filter((l) => l.journal_entries.source_module !== 'opening_entry')
        .filter((l) => !isCashWash(l.memo))
        .map((l, i) => {
          const signed = Number(l.debit_cents) - Number(l.credit_cents);
          return {
            ref: 'GLL-' + i,
            posting_date: l.journal_entries.posting_date,
            entry_type: signed > 0 ? 'deposit' : 'payment',
            amount_signed_cents: signed,
            description: l.memo || l.journal_entries.description || '',
            check_number: ((l.memo || '').match(/check\s*#?\s*(\d+)/i) || [])[1] || null,
          };
        })
        .filter((g) => g.amount_signed_cents !== 0);
      // Live era starts at the earliest live posting date. The pre-cutover 2025
      // stake (anchored in Vantaca history) does NOT apply to live-era periods;
      // a live-era opening stake can be set separately when needed.
      const liveDates = liveLines.map((l) => l.journal_entries.posting_date).filter(Boolean).sort();
      coverageStart = liveDates.length ? liveDates[0] : null;
      openingForMatch = {};
      glDepositsAreGross = true;
    } else {
      const { data: glcash } = await supabase.from('bank_rec_gl_cash')
        .select('id, posting_date, ledger_id, description, amount_cents, check_number')
        .eq('community_id', rec.community_id).eq('account_last4', acctLast4)
        .lte('posting_date', periodEnd).order('posting_date').limit(50000);
      if (glcash && glcash.length) {
        usingGlCash = true;
        // Matchable items start at the cutover (stake date); pre-cutover txns are
        // already captured in the anchor balance + opening position, so feeding
        // them here would surface phantom unmatched items whose bank clearings
        // predate our statement coverage.
        const cutover = openingPosition.as_of_date || null;
        glEntries = glcash
          .filter((g) => !cutover || g.posting_date > cutover)
          .filter((g) => !isCashWash(g.description))
          .map((g) => ({
            ref: 'GLC-' + g.id,
            posting_date: g.posting_date,
            entry_type: Number(g.amount_cents) > 0 ? 'deposit' : 'payment',
            amount_signed_cents: Number(g.amount_cents),
            description: g.description || '',
            check_number: g.check_number || ((g.description || '').match(/check\s*#?\s*(\d+)/i) || [])[1] || null,
          }));
        // Ending balance is the FULL cumulative GL cash balance (anchor + every
        // ingested transaction through period end), so it ties to the books.
        const anchorBal = openingAnchor ? Number(openingAnchor.balance_cents || 0) : 0;
        glEndingCents = anchorBal + glcash.reduce((s, g) => s + Number(g.amount_cents), 0);
        coverageStart = cutover || (openingAnchor && openingAnchor.date) || null;
        openingForMatch = openingPosition;
      }
    }

    // Legacy fallback — no GL cash for this community/account yet: reconcile
    // against the registers (deposit register + check register + payouts).
    if (!usingGlCash) {
      const { data: depRows } = await supabase.from('bank_rec_deposits')
        .select('id, deposit_date, description, check_number, amount_cents')
        .eq('community_id', rec.community_id).eq('account_last4', acctLast4)
        .lte('deposit_date', periodEnd).order('deposit_date').limit(20000);
      if (depRows && depRows.length) {
        glEntries = depRows.map((d) => ({ ref: 'DEP-' + d.id, posting_date: d.deposit_date, entry_type: 'deposit', amount_signed_cents: Number(d.amount_cents), description: d.description, check_number: d.check_number }));
        coverageStart = depRows[0].deposit_date;
      }
      const { data: chkRows } = await supabase.from('bank_rec_checks')
        .select('check_number, amount_cents, check_date, payee')
        .eq('community_id', rec.community_id).eq('account_last4', acctLast4)
        .or(`check_date.lte.${periodEnd},check_date.is.null`).limit(20000);
      if (chkRows && chkRows.length) {
        checkRegisterChecks = chkRows.map((c) => ({ check_number: c.check_number, amount_cents: Number(c.amount_cents), issue_date: c.check_date, payee: c.payee, status: 'issued' }));
      }
    }

    // Vantaca Pay payout contents bridge GROSS GL owner-payments to the NET ACH
    // payout the bank receives (payments minus fees/refunds for a payout date).
    // Feed them ONLY when the GL books deposits gross (live trustEd GL) or in the
    // legacy register path. The pre-cutover INGESTED GL already records deposits
    // net (one cash line per Vantaca payout), so they match the bank directly via
    // the lockbox pass — adding payouts there double-claims and breaks the tie.
    if (glDepositsAreGross || !usingGlCash) {
      const { data: payRows } = await supabase.from('bank_rec_payouts')
        .select('trxn_date, payout_date, account_ref, kind, txn_type, amount_cents')
        .eq('community_id', rec.community_id).lte('trxn_date', periodEnd).limit(20000);
      if (payRows && payRows.length) {
        // Stripe payouts are reconciled by Kat's monthly run (lib/banking/stripe_clearing.js), not here.
        vantacaPayouts = payRows.filter((p) => p.kind !== 'stripe').map((p) => ({ trxn_date: p.trxn_date, payout_date: p.payout_date, account_ref: p.account_ref, kind: p.kind, type: p.txn_type, amount_cents: Number(p.amount_cents) }));
      }
    }

    // Bank side — load ALL of this account's statements from the reports' coverage
    // start through period end, so a deposit/check that cleared on a PRIOR month's
    // statement matches instead of showing as in transit / outstanding. Period-end
    // balance is the latest statement's ending balance.
    let bankEndingCents = rec.bank_ending_balance_cents;
    let bankImportIds = [rec.bank_statement_import_id].filter(Boolean);
    {
      const covStart = coverageStart || periodStart || '1900-01-01';
      if (rec.bank_account_id && periodEnd) {
        const { data: stmts } = await supabase.from('bank_statement_imports')
          .select('id, statement_period_end, ending_balance_cents')
          .eq('bank_account_id', rec.bank_account_id).eq('status', 'completed')
          .lte('statement_period_end', periodEnd)
          .gte('statement_period_end', covStart)
          .order('statement_period_end', { ascending: true });
        if (stmts && stmts.length) {
          bankImportIds = stmts.map((st) => st.id);
          const last = stmts[stmts.length - 1];
          if (last && last.ending_balance_cents != null) bankEndingCents = last.ending_balance_cents;
        }
      }
    }
    const { data: bankTx } = await supabase.from('bank_statement_transactions')
      .select('*').in('bank_statement_import_id', bankImportIds).limit(20000);

    const result = reconcile({
      bankTransactions: bankTx || [],
      checkRegisterChecks,
      glEntries,
      vantacaPayouts,
      openingPosition: openingForMatch,
      bankEndingCents,
      glEndingCents,
      // GL cash IS the complete book (live or ingested) → bank items are already
      // booked; don't re-add them to the book side. Same for a trustEd ledger
      // with no legacy Vantaca GL export linked.
      bookIsComplete: usingGlCash || !rec.gl_import_id,
    });

    // Wipe previous items for idempotency
    await supabase.from('bank_reconciliation_items').delete().eq('reconciliation_id', id);

    // Persist items — resolve bank_transaction_idx to real IDs
    const bankTxById = (bankTx || []);
    const rowsToInsert = result.items.map((it, idx) => {
      let bank_transaction_id = null;
      if (it.bank_transaction_idx) {
        const i = parseInt(String(it.bank_transaction_idx).slice(1), 10);
        if (bankTxById[i]) bank_transaction_id = bankTxById[i].id;
      }
      return {
        reconciliation_id: id,
        category: it.category,
        amount_cents: it.amount_cents,
        date_ref: it.date_ref || null,
        description: it.description || null,
        check_number: it.check_number || null,
        bank_transaction_id,
        check_register_ref: it.check_register_ref || null,
        gl_ref: it.gl_ref || null,
        match_confidence: it.match_confidence || null,
        match_method: it.match_method || null,
      };
    });
    if (rowsToInsert.length > 0) {
      const { error: itemsErr } = await supabase.from('bank_reconciliation_items').insert(rowsToInsert);
      if (itemsErr) console.warn('[bank-rec] items insert failed:', itemsErr.message);
    }

    // Update the rec summary
    const { error: upErr } = await supabase.from('bank_reconciliations').update({
      bank_ending_balance_cents: result.summary.bank_ending_balance_cents,
      gl_ending_balance_cents: result.summary.gl_ending_balance_cents,
      outstanding_checks_total_cents: result.summary.outstanding_checks_total_cents,
      deposits_in_transit_total_cents: result.summary.deposits_in_transit_total_cents,
      bank_only_adjustments_cents: result.summary.bank_only_adjustments_cents,
      gl_only_adjustments_cents: result.summary.gl_only_adjustments_cents,
      reconciled_balance_cents: result.summary.reconciled_balance_cents,
      difference_cents: result.summary.difference_cents,
      status: result.summary.balanced ? 'reconciled' : 'unbalanced',
      prepared_at: new Date().toISOString(),
    }).eq('id', id);
    if (upErr) throw upErr;

    res.json({ summary: result.summary, items_count: rowsToInsert.length });
  } catch (err) {
    console.error('[bank-rec] run-match failed:', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// Recompute a rec's summary from its current items (after an operator clears /
// adjusts one). Mirrors the matcher's summary formula so a manual change updates
// the difference + status without re-running the whole match.
async function recomputeRecSummary(recId) {
  const { data: rec } = await supabase.from('bank_reconciliations')
    .select('bank_ending_balance_cents, gl_ending_balance_cents, gl_import_id').eq('id', recId).maybeSingle();
  if (!rec) return null;
  const { data: items } = await supabase.from('bank_reconciliation_items')
    .select('category, amount_cents').eq('reconciliation_id', recId).limit(5000);
  const sum = (cat) => (items || []).filter((i) => i.category === cat).reduce((a, i) => a + Number(i.amount_cents || 0), 0);
  const outstanding = sum('outstanding_check');
  const dit = sum('deposit_in_transit');
  const bankOnly = sum('bank_only');
  const glOnly = sum('gl_only');
  const bookIsComplete = !rec.gl_import_id;
  const reconciled = Number(rec.bank_ending_balance_cents || 0) + outstanding + dit;
  const adjustedGl = Number(rec.gl_ending_balance_cents || 0) + (bookIsComplete ? 0 : bankOnly);
  const difference = reconciled - adjustedGl;
  const balanced = Math.abs(difference) <= 1;
  await supabase.from('bank_reconciliations').update({
    outstanding_checks_total_cents: outstanding,
    deposits_in_transit_total_cents: dit,
    bank_only_adjustments_cents: bankOnly,
    gl_only_adjustments_cents: glOnly,
    reconciled_balance_cents: reconciled,
    difference_cents: difference,
    status: balanced ? 'reconciled' : 'unbalanced',
  }).eq('id', recId);
  return { difference_cents: difference, balanced };
}

router.patch('/reconciliations/:id/items/:itemId', express.json(), async (req, res) => {
  try {
    const { id, itemId } = req.params;
    // action:'clear' marks an exception item reconciled (category → matched);
    // otherwise an explicit field patch (category / amount_cents / notes).
    const patch = {};
    if ((req.body || {}).action === 'clear') {
      patch.category = 'matched';
    } else {
      const allowed = ['category', 'operator_notes', 'amount_cents'];
      for (const k of allowed) if (k in (req.body || {})) patch[k] = req.body[k];
    }
    patch.match_confidence = 'manual';
    patch.match_method = 'manual';
    patch.reviewed_at = new Date().toISOString();
    const { data, error } = await supabase.from('bank_reconciliation_items')
      .update(patch).eq('id', itemId).select('*').single();
    if (error) throw error;
    const summary = await recomputeRecSummary(data.reconciliation_id || id);
    res.json({ item: data, summary });
  } catch (err) {
    console.error('[bank-rec] update item failed:', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---------------------------------------------------------------------------
// Cheat sheet — printable HTML for fast Vantaca data entry
// ---------------------------------------------------------------------------
router.get('/reconciliations/:id/cheat-sheet', async (req, res) => {
  try {
    const { id } = req.params;
    const [{ data: rec }, { data: items }] = await Promise.all([
      supabase.from('bank_reconciliations')
        .select('*, communities(name), bank_accounts(account_nickname, bank_name, account_last4)')
        .eq('id', id).maybeSingle(),
      supabase.from('bank_reconciliation_items')
        .select('*').eq('reconciliation_id', id)
        .order('category').order('check_number', { nullsFirst: false }).order('date_ref'),
    ]);
    if (!rec) return res.status(404).send('Not found');
    await withStandings(supabase, [rec]);
    res.json({ reconciliation: rec, items: items || [] });
  } catch (err) {
    console.error('[bank-rec] cheat sheet failed:', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---------------------------------------------------------------------------
// Workpaper — the formal reconciliation for one account and month (Ed 2026-11-21).
// Defaults to the approved version (the posted run's permanent snapshot); ?run_id=
// opens a specific run's version, ?version=current the working reconciliation.
//   GET /reconciliations/:id/workpaper        JSON
//   GET /reconciliations/:id/workpaper.html   review page (with Download PDF)
//   GET /reconciliations/:id/workpaper.pdf    PDF
// ---------------------------------------------------------------------------
const W = require('../lib/banking/rec_workpaper');
async function loadWorkpaper(req, res) {
  const w = await W.buildWorkpaper(supabase, { reconciliation_id: req.params.id, run_id: req.query.run_id || null, version: req.query.version || null });
  if (!w) { res.status(404).json({ error: 'not_found' }); return null; }
  return w;
}
router.get('/reconciliations/:id/workpaper', async (req, res) => {
  try { const w = await loadWorkpaper(req, res); if (w) res.json({ workpaper: w }); }
  catch (err) { console.error('[bank-rec] workpaper failed:', err.message); res.status(500).json({ error: safeErrorMessage(err) }); }
});
router.get('/reconciliations/:id/workpaper.html', async (req, res) => {
  try {
    const w = await loadWorkpaper(req, res); if (!w) return;
    const qs = new URLSearchParams(Object.fromEntries(Object.entries({ run_id: req.query.run_id, version: req.query.version }).filter(([, v]) => v))).toString();
    res.type('html').send(W.renderWorkpaperHtml(w, { pdfHref: `/api/bank-rec/reconciliations/${encodeURIComponent(req.params.id)}/workpaper.pdf${qs ? '?' + qs : ''}` }));
  } catch (err) { console.error('[bank-rec] workpaper page failed:', err.message); res.status(500).json({ error: safeErrorMessage(err) }); }
});
router.get('/reconciliations/:id/workpaper.pdf', async (req, res) => {
  try {
    const w = await loadWorkpaper(req, res); if (!w) return;
    const pdf = await W.workpaperPdf(w);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${W.fileName(w)}"`);
    res.send(pdf);
  } catch (err) { console.error('[bank-rec] workpaper PDF failed:', err.message); res.status(500).json({ error: safeErrorMessage(err) }); }
});

// The same workpaper opened from one of Kat's runs (prepared, held or posted), so a month
// with no saved reconciliation yet can still be reviewed.
for (const [suffix, kind] of [['', 'json'], ['.html', 'html'], ['.pdf', 'pdf']]) {
  router.get(`/runs/:runId/workpaper${suffix}`, async (req, res) => {
    try {
      const w = await W.buildWorkpaper(supabase, { run_id: req.params.runId });
      if (!w) return res.status(404).json({ error: 'not_found' });
      if (kind === 'json') return res.json({ workpaper: w });
      if (kind === 'html') return res.type('html').send(W.renderWorkpaperHtml(w, { pdfHref: `/api/bank-rec/runs/${encodeURIComponent(req.params.runId)}/workpaper.pdf` }));
      const pdf = await W.workpaperPdf(w);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${W.fileName(w)}"`);
      res.send(pdf);
    } catch (err) { console.error('[bank-rec] run workpaper failed:', err.message); res.status(500).json({ error: safeErrorMessage(err) }); }
  });
}

// ---------------------------------------------------------------------------
// The completion standard (Ed 2026-11-28): the portfolio view, the unlinked correcting entries,
// and the two records a person supplies (a stale item's investigation, a correction link for an
// entry posted outside a run). Read-only except those two append-only records; nothing posts.
// ---------------------------------------------------------------------------
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const actorOf = (req) => (req.user && (req.user.email || req.user.name || req.user.id)) || null;

// GET /standard?period_end=YYYY-MM-DD[&community_id=][&recompute=1]
router.get('/standard', async (req, res) => {
  try {
    const pe = String(req.query.period_end || '');
    if (!DATE_RE.test(pe)) return res.status(400).json({ error: 'period_end_required' });
    res.json(await W.portfolioStandard(supabase, { period_end: pe, community_id: req.query.community_id || null, recompute: req.query.recompute === '1' }));
  } catch (err) { console.error('[bank-rec] standard portfolio failed:', err.message); res.status(500).json({ error: safeErrorMessage(err) }); }
});

// GET /accounts/:id/unlinked-corrections?period_end=YYYY-MM-DD: entries reading as a reversal or
// correction of another entry with no explicit link, for Kat to record through the link path.
router.get('/accounts/:id/unlinked-corrections', async (req, res) => {
  try {
    const { data: ba, error } = await supabase.from('bank_accounts').select('id, community_id').eq('id', req.params.id).maybeSingle();
    if (error) throw error;
    if (!ba) return res.status(404).json({ error: 'not_found' });
    const pe = DATE_RE.test(String(req.query.period_end || '')) ? req.query.period_end : new Date().toISOString().slice(0, 10);
    const M = require('../lib/banking/monthly_rec');
    const input = await M.loadAccountMonth(supabase, { community_id: ba.community_id, bank_account_id: ba.id, period_end: pe });
    res.json({ bank_account_id: ba.id, period_end: pe, unlinked: M.unlinkedCorrections(input.glLines, input.corrections) });
  } catch (err) { console.error('[bank-rec] unlinked corrections failed:', err.message); res.status(500).json({ error: safeErrorMessage(err) }); }
});

// POST /accounts/:id/investigations { period_end, item:{category, amount_cents, date_ref, gl_ref, check_number, bank_transaction_id, item_key?}, conclusion, note, evidence, investigated_by? }
router.post('/accounts/:id/investigations', express.json(), async (req, res) => {
  try {
    const b = req.body || {};
    const { data: ba, error } = await supabase.from('bank_accounts').select('id, community_id').eq('id', req.params.id).maybeSingle();
    if (error) throw error;
    if (!ba) return res.status(404).json({ error: 'not_found' });
    const by = b.investigated_by || actorOf(req);
    if (!by) return res.status(400).json({ error: 'investigated_by_required' });
    const R = require('../lib/banking/rec_records');
    const row = await R.recordInvestigation(supabase, { community_id: ba.community_id, bank_account_id: ba.id, item: b.item, period_end: b.period_end, conclusion: b.conclusion, note: b.note, evidence: b.evidence, investigated_by: by, investigated_by_user_id: (req.user && req.user.id) || null });
    res.json({ investigation: row });
  } catch (err) {
    if (err.code === 'invalid_input') return res.status(400).json({ error: err.message });
    console.error('[bank-rec] record investigation failed:', err.message); res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// POST /accounts/:id/opening-item-links { opening_item_key, journal_entry_line_id, reason, evidence, investigation_id?, resolves_opening_exception? }
// Kat records that ONE posted correcting book line on this account's cash account closes ONE opening
// reconciling item (opposite and equal; checked here and again in the database, migration 606).
router.post('/accounts/:id/opening-item-links', express.json(), async (req, res) => {
  try {
    const b = req.body || {};
    if (!b.opening_item_key) return res.status(400).json({ error: 'opening_item_key_required' });
    if (!b.journal_entry_line_id) return res.status(400).json({ error: 'journal_entry_line_id_required' });
    const actor = actorOf(req) || b.actor_name || null;
    if (!actor) return res.status(400).json({ error: 'actor_required' });
    const R = require('../lib/banking/rec_records');
    const out = await R.recordOpeningItemLink(supabase, { bank_account_id: req.params.id, journal_entry_line_id: b.journal_entry_line_id, opening_item_key: b.opening_item_key, actor_name: actor, actor_user_id: (req.user && req.user.id) || null,
      reason: b.reason, evidence: b.evidence, investigation_id: b.investigation_id || null, resolves_opening_exception: b.resolves_opening_exception || null });
    res.json({ link: out });
  } catch (err) {
    if (err.code === 'invalid_input') return res.status(400).json({ error: err.message });
    console.error('[bank-rec] record opening item link failed:', err.message); res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// POST /correction-links { community_id, correcting_journal_entry_id, corrected_journal_entry_id, reason, evidence }
// For a correcting entry posted OUTSIDE an accounting run (a run's correction is linked by its run).
router.post('/correction-links', express.json(), async (req, res) => {
  try {
    const b = req.body || {};
    if (!b.community_id) return res.status(400).json({ error: 'community_id_required' });
    const actor = actorOf(req) || b.actor_name || null;
    if (!actor) return res.status(400).json({ error: 'actor_required' });
    const R = require('../lib/banking/rec_records');
    const out = await R.recordCorrectionLink(supabase, { community_id: b.community_id, correcting_je_id: b.correcting_journal_entry_id, corrected_je_id: b.corrected_journal_entry_id, actor_name: actor, actor_user_id: (req.user && req.user.id) || null, reason: b.reason, evidence: b.evidence });
    res.json({ link: out });
  } catch (err) {
    if (err.code === 'invalid_input') return res.status(400).json({ error: err.message });
    console.error('[bank-rec] record correction link failed:', err.message); res.status(500).json({ error: safeErrorMessage(err) });
  }
});

module.exports = { router, _test: { resolveBankAccount, cashAccountIdFor } };
