// ============================================================================
// lib/accounting/posting.js — double-entry journal posting engine
// ----------------------------------------------------------------------------
// THE function that posts every journal entry trustEd will ever record.
// Used by:
//   - Manual JE UI (api/books.js)
//   - Assessment billing engine (Phase 2)
//   - Payment intake / portal payments
//   - Bank reconciliation auto-posting (Phase 2)
//   - Vantaca import replay
//
// CONTRACT — every posting goes through postJournalEntry():
//   - Validates DEBITS = CREDITS (DB also enforces; this is the friendly error path)
//   - Validates each line has only debit OR credit (not both, not neither)
//   - Validates each account exists, is_active, and not is_summary
//   - Validates posting_date falls in an OPEN period for the community
//     (rejects with 'period_closed' error otherwise)
//   - Computes totals, generates reference, inserts atomically
//
// CONTROL ACCOUNTS (Ed 2026-11-28, migrations 599 / 600):
//   GL accounts supported by a subsidiary ledger (homeowner receivable, prepaid assessments, former-owner
//   receivable / payable, accounts payable: gl_control_accounts) accept entries ONLY through their
//   subsidiary ledger. A caller never writes a 1300 / 2400 / 1310 / 2410 line: it hands the engine the
//   owner activity (opts.owner_items: a charge, receipt, credit, refund or transfer, signed, with its
//   category and due date) and the engine classifies it at the owner level (lib/accounting/engine.js
//   documents the rules) and writes the GL lines, the owner-ledger row and the detail records in ONE
//   database transaction (gl_post_entry). An AP line names its invoice (ap_invoice_id). A direct line to
//   a homeowner control account is refused here (code 'control_account') and, after migration 600, by the
//   database for every writer: people, AI employees, imports and automated processes alike.
//   Before migration 599 is applied (the deploy window) the legacy two-step path below still runs.
//
// APPEND-ONLY:
//   voidJournalEntry() does NOT delete — it posts an offsetting entry on
//   today's date and flips the original's status to 'voided'. The reversal
//   chain (reverses_je_id / void_reversal_je_id) preserves the audit trail.
// ============================================================================

const { createClient } = require('@supabase/supabase-js');
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

/**
 * Find the open period containing a posting_date for a community.
 * Returns null if no open period covers the date.
 */
async function resolveOpenPeriod(community_id, posting_date) {
  const { data, error } = await supabase
    .from('accounting_periods')
    .select('id, fiscal_year, period_number, period_start, period_end, status')
    .eq('community_id', community_id)
    .lte('period_start', posting_date)
    .gte('period_end', posting_date)
    .in('status', ['open', 'reopened'])
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data;
}

/**
 * The last day this community's books are closed through (migration 502), or
 * null. Before 502 is applied the function does not exist: nothing is closed.
 */
async function closedThroughDate(community_id) {
  const { data, error } = await supabase.rpc('close_closed_through', { p_community: community_id });
  if (error) {
    if (error.code === 'PGRST202' || error.code === '42883') return null;
    throw error;
  }
  return data ? String(data).slice(0, 10) : null;
}

/**
 * Generate the next sequential JE reference for a community/year.
 * Uses the DB function for race-safe sequencing.
 */
async function generateReference(community_id, fiscal_year) {
  const { data, error } = await supabase.rpc('next_je_reference', {
    p_community_id: community_id,
    p_fiscal_year: fiscal_year,
  });
  if (error) throw error;
  return data;
}

/**
 * Post a journal entry. Returns { entry, lines } on success or throws on validation failure.
 *
 * @param {object} opts
 * @param {string} opts.community_id   — required
 * @param {string} opts.posting_date   — 'YYYY-MM-DD', required
 * @param {string} opts.description    — required
 * @param {string} [opts.reference]    — optional; auto-generated if omitted
 * @param {string} [opts.source_module] — defaults to 'manual'
 * @param {string} [opts.source_reference]
 * @param {string} [opts.posted_by_user_id]
 * @param {string} [opts.notes]
 * @param {Array}  opts.lines          — required, ≥ 2. Each: {account_id, debit_cents, credit_cents, memo, property_id?, vendor_id?, bank_account_id?}
 * @param {string} [opts.reverses_je_id] — when this entry is a reversal of another
 */
async function postJournalEntry(opts) {
  opts = opts || {};
  // A homeowner control line that carries its owner (line.owner = { property_id, charge_category, txn_type,
  // tenure_id, due_date, raw, homeowner_transaction_id }) is owner activity, not a journal line: it becomes an
  // owner item the engine classifies (receivable / prepaid) and writes with its owner-ledger row.
  opts = ownerLinesToItems(opts);
  const {
    community_id,
    posting_date,
    description,
    reference,
    source_module = 'manual',
    source_reference,
    posted_by_user_id,
    notes,
    lines,
    reverses_je_id,
    ap_posting,
    owner_items = [],
    classifications = [],
    ap = null,
    created_by = null,
    prior_period_through = null,   // activity of a period ended on this date, posted later (migration 509; engine since 610)
  } = opts;

  // ---- Validation: required fields ----
  if (!community_id) throw Object.assign(new Error('community_id_required'), { code: 'invalid_input' });
  if (!posting_date || !/^\d{4}-\d{2}-\d{2}$/.test(posting_date)) {
    throw Object.assign(new Error('posting_date_required_yyyy_mm_dd'), { code: 'invalid_input' });
  }
  if (!description || !description.trim()) {
    throw Object.assign(new Error('description_required'), { code: 'invalid_input' });
  }
  if (!Array.isArray(lines) || !Array.isArray(owner_items) || !Array.isArray(classifications)) throw Object.assign(new Error('lines_must_be_arrays'), { code: 'invalid_input' });
  if (lines.length + owner_items.length + classifications.length * 2 < 2) {
    throw Object.assign(new Error('at_least_2_lines_required'), { code: 'invalid_input' });
  }
  for (const [i, it] of owner_items.entries()) {
    const a = Number(it && it.amount_cents);
    if (!it || !it.property_id || !Number.isInteger(a) || a === 0) throw Object.assign(new Error(`owner_item_${i + 1}_needs_property_and_nonzero_integer_amount`), { code: 'invalid_input' });
  }
  for (const [i, c] of classifications.entries()) {
    if (!c || !c.tenure_id || !c.debit_position || !c.credit_position || !(Number.isInteger(Number(c.amount_cents)) && Number(c.amount_cents) > 0)) throw Object.assign(new Error(`classification_${i + 1}_invalid`), { code: 'invalid_input' });
  }

  // ---- Hard guard: no native AP posting before the GL cutover (Ed 2026-09-24) ----
  // The period before gl_cutover_date is converted and certified. AP invoice
  // paths move their posting date to the cutover date before calling here; any
  // AP posting that still arrives dated before cutover is refused, loudly.
  if (ap_posting || source_module === 'ap_invoice' || source_module === 'payment_intake') {
    const { getGlCutoverDate, assertNotBeforeCutover } = require('./cutover');
    assertNotBeforeCutover(posting_date, await getGlCutoverDate(supabase, community_id), `AP posting (${source_module})`);
  }

  // ---- Accounting ownership (Ed 2026-10-11; every posting since 2026-10-15) ----
  // A journal entry posts only for an association whose books trustEd keeps: never for a
  // former client (archived / terminated / past its last day), books kept elsewhere, financials
  // off, or a prospect. Every source module, automated or manual. Migration 528 enforces the
  // same rule in the database for every other writer (direct inserts, database functions).
  await require('./ownership').assertFinancialsEnabled(supabase, community_id, `Posting (${source_module || 'manual'})`);

  // ---- Validation: each line shape + totals ----
  let totalDebits = 0;
  let totalCredits = 0;
  const account_ids = new Set();
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    if (!ln.account_id) {
      throw Object.assign(new Error(`line_${i + 1}_account_id_required`), { code: 'invalid_input' });
    }
    const d = Number(ln.debit_cents || 0);
    const c = Number(ln.credit_cents || 0);
    if (!Number.isInteger(d) || !Number.isInteger(c) || d < 0 || c < 0) {
      throw Object.assign(new Error(`line_${i + 1}_amounts_must_be_non_negative_integers`), { code: 'invalid_input' });
    }
    if (d > 0 && c > 0) {
      throw Object.assign(new Error(`line_${i + 1}_cannot_have_both_debit_and_credit`), { code: 'invalid_input' });
    }
    if (d === 0 && c === 0) {
      throw Object.assign(new Error(`line_${i + 1}_must_have_either_debit_or_credit`), { code: 'invalid_input' });
    }
    totalDebits += d;
    totalCredits += c;
    account_ids.add(ln.account_id);
  }
  for (const it of owner_items) { const a = Number(it.amount_cents); if (a > 0) totalDebits += a; else totalCredits += -a; }
  for (const c of classifications) { totalDebits += Number(c.amount_cents); totalCredits += Number(c.amount_cents); }
  if (totalDebits !== totalCredits) {
    throw Object.assign(new Error(`debits_${totalDebits}_must_equal_credits_${totalCredits}`), { code: 'unbalanced' });
  }
  if (totalDebits === 0) {
    throw Object.assign(new Error('zero_amount_entry'), { code: 'invalid_input' });
  }

  // ---- Validation: accounts exist + are postable ----
  const { data: accountRows, error: acctErr } = await supabase
    .from('chart_of_accounts')
    .select('id, account_number, is_active, is_summary, community_id, fund_id')
    .in('id', Array.from(account_ids));
  if (acctErr) throw acctErr;
  const byId = new Map((accountRows || []).map((a) => [a.id, a]));
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    const a = byId.get(ln.account_id);
    if (!a) throw Object.assign(new Error(`line_${i + 1}_account_not_found`), { code: 'invalid_input' });
    if (a.community_id !== community_id) {
      throw Object.assign(new Error(`line_${i + 1}_account_in_different_community`), { code: 'invalid_input' });
    }
    if (!a.is_active) {
      throw Object.assign(new Error(`line_${i + 1}_account_${a.account_number}_is_inactive`), { code: 'invalid_input' });
    }
    if (a.is_summary) {
      throw Object.assign(new Error(`line_${i + 1}_account_${a.account_number}_is_summary_only_no_direct_posting`), { code: 'invalid_input' });
    }
  }

  // ---- Control accounts: no direct lines (Ed 2026-11-28) ----
  const control = await controlAccounts(community_id);
  if (control) {
    for (let i = 0; i < lines.length; i++) {
      const c = control.get(lines[i].account_id);
      if (!c || lines[i].corrects_line_id) continue;
      const num = (byId.get(lines[i].account_id) || {}).account_number;
      // A manual entry (a person, an AI employee, the manual JE screen) is refused outright. A module not yet
      // moved onto the engine still posts until migration 600 and is recorded (gl_control_observations); 600's
      // commit-time proof then refuses any control line without its subsidiary detail.
      const manual = !source_module || source_module === 'manual';
      if (c.subledger === 'homeowner') {
        if (manual) throw Object.assign(new Error(`control_account: GL ${num} is supported by the homeowner subsidiary ledger; no direct journal entry is permitted (standing authority does not override this). Post the owner activity (receipt, charge, credit, refund or transfer) through the engine instead (owner_items).`), { code: 'control_account', account_number: num });
        console.warn('[posting] direct homeowner control line from a module not yet on the engine (recorded for the cutover)', JSON.stringify({ community_id, source_module, account: num }));
        continue;
      }
      // Accrued and prepaid expense subsidiary ledgers (migration 609): the line names its accrual item or its
      // recognition schedule, and gl_post_entry validates that record. They are not AP lines.
      if (c.subledger === 'accrual' || c.subledger === 'prepaid_expense') {
        const err = expenseControlLineError(c.subledger, lines[i], manual, num);
        if (err) throw err;
        continue;
      }
      if (!lines[i].ap_invoice_id) {
        if (opts.ap_invoice_id) lines[i] = { ...lines[i], ap_invoice_id: opts.ap_invoice_id };
        else if (manual) throw Object.assign(new Error(`control_account: GL ${num} is supported by the AP subsidiary ledger; the line must name its invoice (ap_invoice_id).`), { code: 'control_account', account_number: num });
        else console.warn('[posting] AP line without its invoice from a module not yet on the engine (recorded for the cutover)', JSON.stringify({ community_id, source_module, account: num }));
      }
    }
  } else {
    // Before migration 599 the registry table does not exist, but the rule already holds for manual entries
    // (a person, an AI employee, the manual JE screen): a direct line to a homeowner control account, derived
    // from the account roles and chart exactly as 599 seeds them, is refused. Module postings are unchanged.
    if ((!source_module || source_module === 'manual') && lines.some((l) => !l.owner_legacy && !l.corrects_line_id)) {
      let reg = { byAccount: {} };
      try { reg = await require('./subledger_control').loadRegistry(supabase, community_id); }
      catch (e) { console.warn('[posting] control accounts could not be derived before migration 599:', e.message); }
      const bad = lines.find((l) => !l.owner_legacy && !l.corrects_line_id && ['receivable', 'prepaid', 'former_receivable', 'former_payable'].includes(reg.byAccount[l.account_id]));
      if (bad) {
        const num = (byId.get(bad.account_id) || {}).account_number;
        throw Object.assign(new Error(`control_account: GL ${num} is supported by the homeowner subsidiary ledger; no direct journal entry is permitted (standing authority does not override this). Post the owner activity (receipt, charge, credit, refund or transfer) instead.`), { code: 'control_account', account_number: num });
      }
    }
    // Owner activity posts the legacy way (receivable line, then the owner row).
    if (opts.dry_run) throw Object.assign(new Error('dry run needs the accounting engine (migration 599) for this community'), { code: 'dry_run_unavailable' });
    if (owner_items.length || classifications.length) return legacyOwnerPost(opts);
  }

  // ---- Interfund auto-bridge (Ed 2026-09-04) ----
  // Keep every FUND self-balancing. When an entry crosses funds (expense/revenue
  // in a non-Operating fund, cash/AP in Operating, because Reserve/Adopt-a-School
  // have no bank account), append Due To / Due From lines so each fund's own
  // trial balance ties. Runs here so ALL posting paths get it. A bridged entry
  // already nets to zero per fund, so reversals/edits add nothing further.
  let finalLines = lines;
  try {
    const { resolveInterfund, computeBridge } = require('./interfund');
    const fundOf = (ln) => ln.fund_id || (byId.get(ln.account_id) || {}).fund_id || null;
    const resolved = await resolveInterfund(supabase, community_id);
    const virtual = control ? [...control.entries()].filter(([, c]) => c.position === 'receivable').slice(0, 1) : [];
    const ownerVirtual = virtual.length ? owner_items.map((it) => (Number(it.amount_cents) > 0 ? { account_id: virtual[0][0], debit_cents: Number(it.amount_cents), credit_cents: 0 } : { account_id: virtual[0][0], debit_cents: 0, credit_cents: -Number(it.amount_cents) })) : [];
    if (virtual.length && !byId.has(virtual[0][0])) byId.set(virtual[0][0], { id: virtual[0][0], fund_id: virtual[0][1].fund_id });
    const bridge = computeBridge(lines.concat(ownerVirtual), fundOf, resolved);
    if (bridge.length) {
      finalLines = lines.concat(bridge);
      const bd = bridge.reduce((s, l) => s + Number(l.debit_cents || 0), 0);
      const bc = bridge.reduce((s, l) => s + Number(l.credit_cents || 0), 0);
      // Bridge is balanced by construction, but assert before we trust it.
      if (bd !== bc) throw new Error(`interfund bridge unbalanced ${bd} vs ${bc}`);
      totalDebits += bd;
      totalCredits += bc;
    }
  } catch (e) {
    // Never fail a posting because bridging hiccuped — post as-is (today's
    // behavior) and surface it loudly for follow-up.
    console.warn('[posting] interfund bridge skipped:', e.message);
    finalLines = lines;
  }

  // ---- Validation: posting_date falls in an open period ----
  const period = await resolveOpenPeriod(community_id, posting_date);
  if (!period) {
    throw Object.assign(new Error(`no_open_period_for_${posting_date}_check_period_management`), { code: 'period_closed' });
  }
  // Month-end close (migration 502): closing a month locks every date on or before
  // it, including earlier months that are still flagged open (a converted
  // community's July once August closes). The database refuses the insert anyway;
  // this says so plainly before anything is written.
  const closedThrough = await closedThroughDate(community_id);
  if (closedThrough && posting_date <= closedThrough) {
    throw Object.assign(new Error(`period_closed: the books are closed through ${closedThrough}; post an adjusting entry dated in an open month or reopen the period`), { code: 'period_closed' });
  }

  // ---- Generate reference if not supplied ----
  const fiscalYear = period.fiscal_year;
  // A dry run draws no number from the sequence (nothing is posted).
  let ref = reference || (opts.dry_run ? `DRYRUN-${Date.now()}` : await generateReference(community_id, fiscalYear));

  // ---- The engine: one atomic database transaction (migration 599) ----
  if (control) {
    const payload = {
      community_id, period_id: period.id, posting_date, description, source_module, source_reference: source_reference || null,
      posted_by_user_id: posted_by_user_id || null, notes: notes || null, reverses_je_id: reverses_je_id || null, created_by: created_by || source_module,
      ...(prior_period_through ? { prior_period_through } : {}),
      lines: finalLines.map((ln) => ({
        account_id: ln.account_id, fund_id: ln.fund_id || (byId.get(ln.account_id) || {}).fund_id || null,
        debit_cents: Number(ln.debit_cents || 0), credit_cents: Number(ln.credit_cents || 0), memo: ln.memo || null,
        property_id: ln.property_id || null, vendor_id: ln.vendor_id || null, bank_account_id: ln.bank_account_id || null,
        ap_invoice_id: ln.ap_invoice_id || null, corrects_line_id: ln.corrects_line_id || null, evidence: ln.evidence || null,
        // accrued / prepaid expense subsidiary detail (migration 609): the accrual item or recognition schedule the line names
        ...(ln.accrual ? { accrual: ln.accrual } : {}), ...(ln.prepaid ? { prepaid: ln.prepaid } : {}),
      })),
      owner_items: owner_items.map((it) => (it && it.receipt ? { ...it, receipt: receiptIdentity(it.receipt) } : it)), classifications,
      // An AP invoice's accrual: the engine links the invoice to its entry in the same transaction (ap_link_posting).
      ap: opts.ap_invoice_id && opts.ap_link_posting ? { ...(ap || {}), updates: [...((ap && ap.updates) || []), { table: 'ap_invoices', id: opts.ap_invoice_id, set: { posting_journal_entry_id: '$JE' } }] } : (ap || null),
    };
    // DRY RUN (Ed 2026-11-29): the same payload through gl_post_entry with a final step the engine refuses
    // (the smoke sentinel, scripts/smoke_engine_paths), so the database runs every check and rolls the whole
    // call back. Nothing is written. Returns { dry_run: true, ok: true } or throws the engine's refusal.
    if (opts.dry_run) {
      const SENT = { table: 'smoke_rollback', id: '00000000-0000-0000-0000-000000000000', set: {} };
      const p = { ...payload, reference: ref, ap: { ...(payload.ap || {}), updates: [...((payload.ap && payload.ap.updates) || []), SENT] } };
      const { error } = await supabase.rpc('gl_post_entry', { p });
      if (error && /the engine does not update smoke_rollback/.test(error.message || '')) return { dry_run: true, ok: true, entry: null, lines: [], owner_rows: [] };
      throw Object.assign(new Error(error ? error.message : 'dry run: the rollback step did not fire; check for a committed entry'), { code: (error && error.code) || 'dry_run_failed' });
    }
    let out = null;
    for (let attempt = 1; attempt <= 5; attempt++) {
      const { data, error } = await supabase.rpc('gl_post_entry', { p: { ...payload, reference: ref } });
      if (!error) { out = data; break; }
      if (!reference && /journal_entries_community_id_reference_key/.test(error.message || '')) { ref = await generateReference(community_id, fiscalYear); continue; }
      if (/period_closed/.test(error.message || '')) throw Object.assign(new Error(error.message), { code: 'period_closed' });
      if (/control_account/.test(error.message || '')) throw Object.assign(new Error(error.message), { code: 'control_account' });
      throw Object.assign(new Error(error.message), { code: error.code || 'posting_failed', details: error.details });
    }
    if (!out) throw Object.assign(new Error('could not draw a free journal entry reference'), { code: 'posting_failed' });
    return { entry: out.entry, lines: out.lines || [], owner_rows: out.owner_rows || [], ledger_batch_id: out.ledger_batch_id || null };
  }

  // A dry run is a database rollback; before the engine (migration 599) there is none to use.
  if (opts.dry_run) throw Object.assign(new Error('dry run needs the accounting engine (migration 599) for this community'), { code: 'dry_run_unavailable' });

  // ---- Insert journal entry (legacy path: only before migration 599 is applied) ----
  // next_je_reference's lock ends with its own call, before this insert, so two entries posted at
  // once for a community can draw the same number. An automatic number that collides is drawn
  // again; a caller's explicit reference is never changed.
  let je = null; let jeErr = null;
  for (let attempt = 1; attempt <= 5; attempt++) {
    ({ data: je, error: jeErr } = await supabase
      .from('journal_entries')
      .insert({
        community_id,
        period_id: period.id,
        posting_date,
        reference: ref,
        description,
        source_module,
        source_reference: source_reference || null,
        total_debits_cents: totalDebits,
        total_credits_cents: totalCredits,
        reverses_je_id: reverses_je_id || null,
        status: 'posted',
        posted_by_user_id: posted_by_user_id || null,
        notes: notes || null,
      })
      .select('*')
      .single());
    if (reference || !jeErr || !/journal_entries_community_id_reference_key/.test(jeErr.message || '')) break;
    ref = await generateReference(community_id, fiscalYear);
  }
  if (jeErr) {
    if (/period_closed/.test(jeErr.message || '')) throw Object.assign(new Error(jeErr.message), { code: 'period_closed' });
    throw jeErr;
  }

  // ---- Insert lines (original + any interfund bridge) ----
  const lineRows = finalLines.map((ln, i) => ({
    journal_entry_id: je.id,
    line_number: i + 1,
    account_id: ln.account_id,
    // Fund dimension (Ed 2026-06-30): caller may tag the line's fund explicitly
    // (e.g. a 3050 fund-balance line in the Reserve fund); otherwise inherit the
    // account's home fund. Keeps single-fund postings correct with zero caller
    // changes; lets multi-fund accounts be tagged per line.
    fund_id: ln.fund_id || (byId.get(ln.account_id) || {}).fund_id || null,
    debit_cents: Number(ln.debit_cents || 0),
    credit_cents: Number(ln.credit_cents || 0),
    memo: ln.memo || null,
    property_id: ln.property_id || null,
    vendor_id: ln.vendor_id || null,
    bank_account_id: ln.bank_account_id || null,
  }));
  const { data: insertedLines, error: lnErr } = await supabase
    .from('journal_entry_lines')
    .insert(lineRows)
    .select('*');
  if (lnErr) {
    // Rollback the journal entry — the FK on lines will prevent later access,
    // but better to clean up. Use delete (this is the ONE legitimate case for
    // delete: failed-insert rollback before any audit signal).
    await supabase.from('journal_entries').delete().eq('id', je.id); // posted-lines-ok: failed-insert rollback; this header has no lines
    throw lnErr;
  }

  return { entry: je, lines: insertedLines };
}

/**
 * Void a posted journal entry by creating an offsetting reversal entry on
 * today's date (or a specified reversal_date). The original entry's status
 * flips to 'voided' and void_reversal_je_id captures the offset entry's id.
 *
 * @param {object} opts
 * @param {string} opts.journal_entry_id — the entry to void
 * @param {string} opts.void_reason       — required, audit trail
 * @param {string} [opts.reversal_date]   — defaults to today
 * @param {string} [opts.posted_by_user_id]
 */
async function voidJournalEntry(opts) {
  const { journal_entry_id, void_reason, reversal_date, posted_by_user_id } = opts;
  if (!journal_entry_id) throw Object.assign(new Error('journal_entry_id_required'), { code: 'invalid_input' });
  if (!void_reason) throw Object.assign(new Error('void_reason_required'), { code: 'invalid_input' });

  // Load the original entry + its lines
  const { data: original, error: origErr } = await supabase
    .from('journal_entries')
    .select('*')
    .eq('id', journal_entry_id)
    .maybeSingle();
  if (origErr) throw origErr;
  if (!original) throw Object.assign(new Error('original_not_found'), { code: 'not_found' });
  if (original.status === 'voided') {
    throw Object.assign(new Error('already_voided'), { code: 'invalid_state' });
  }

  const revDate = reversal_date || new Date().toISOString().slice(0, 10);

  // The engine (migration 599): the reversal, its subsidiary detail, the owner-ledger offsets and the void
  // flip in one database transaction. Reversals of control-account entries go only this way.
  if (await controlAccounts(original.community_id)) {
    await require('./ownership').assertFinancialsEnabled(supabase, original.community_id, 'Voiding an entry');
    const period = await resolveOpenPeriod(original.community_id, revDate);
    if (!period) throw Object.assign(new Error(`no_open_period_for_${revDate}_check_period_management`), { code: 'period_closed' });
    const closedThrough = await closedThroughDate(original.community_id);
    if (closedThrough && revDate <= closedThrough) throw Object.assign(new Error(`period_closed: the books are closed through ${closedThrough}`), { code: 'period_closed' });
    for (let attempt = 1; attempt <= 5; attempt++) {
      const ref = await generateReference(original.community_id, period.fiscal_year);
      const { data, error } = await supabase.rpc('gl_void_entry', { p_je: original.id, p_reason: void_reason, p_date: revDate, p_period: period.id, p_reference: ref,
        p_user: posted_by_user_id || null, p_created_by: opts.created_by || 'void' });
      if (!error) return { original_entry: data.original_entry, reversal_entry: data.reversal_entry, reversal_lines: data.reversal_lines || [], ledger_offsets: data.ledger_offsets || [] };
      if (/journal_entries_community_id_reference_key/.test(error.message || '')) continue;
      if (/period_closed/.test(error.message || '')) throw Object.assign(new Error(error.message), { code: 'period_closed' });
      throw Object.assign(new Error(error.message), { code: /link_history_first/.test(error.message || '') ? 'link_history_first' : (error.code || 'void_failed') });
    }
    throw Object.assign(new Error('could not draw a free journal entry reference'), { code: 'void_failed' });
  }

  const { data: origLines, error: lnErr } = await supabase
    .from('journal_entry_lines')
    .select('*')
    .eq('journal_entry_id', original.id);
  if (lnErr) throw lnErr;

  // Build the offsetting entry — flip debits and credits (legacy path: before migration 599)
  const reversalLines = (origLines || []).map((ln) => ({
    account_id: ln.account_id,
    debit_cents: ln.credit_cents,        // swap
    credit_cents: ln.debit_cents,        // swap
    memo: `Reversal of ${original.reference}: ${ln.memo || ''}`.trim(),
    property_id: ln.property_id,
    vendor_id: ln.vendor_id,
    bank_account_id: ln.bank_account_id,
  }));

  // Post the reversal
  const reversal = await postJournalEntry({
    community_id: original.community_id,
    posting_date: revDate,
    description: `VOID: ${original.reference} — ${void_reason}`,
    source_module: 'reversal',
    source_reference: original.id,
    posted_by_user_id,
    notes: `Reverses ${original.reference} posted ${original.posting_date}. Void reason: ${void_reason}`,
    reverses_je_id: original.id,
    lines: reversalLines,
  });

  // Flip the original's status
  const { error: updErr } = await supabase
    .from('journal_entries')
    .update({
      status: 'voided',
      voided_at: new Date().toISOString(),
      voided_by_user_id: posted_by_user_id || null,
      void_reason,
      void_reversal_je_id: reversal.entry.id,
    })
    .eq('id', original.id);
  if (updErr) throw updErr;

  return { original_entry: original, reversal_entry: reversal.entry, reversal_lines: reversal.lines };
}

/**
 * Void a POSTED journal-entry header that has NO lines, and therefore no GL effect (migration 615,
 * gl_void_lineless_entry). There is nothing to reverse, so no reversal is written: the header becomes
 * 'voided' with voided_at, voided_by_user_id and void_reason, and journal_entry_edits records the actor
 * and the evidence. The database refuses an entry with any line, subsidiary detail, AP / AR or other
 * link, or in a closed period (gl_lineless_void_blockers). An entry already voided is a no-op
 * ({ already: true }). Called from a Kat journal-entry run item (void_lineless_journal_entry_id).
 *
 * @param {object} opts
 * @param {string} opts.journal_entry_id
 * @param {string} opts.community_id       the entry's community (refused otherwise)
 * @param {string} opts.void_reason        10+ characters
 * @param {object} opts.evidence           { basis (10+ characters), source, ... }
 * @param {string} opts.actor              who voids it ("Kat Reed (AI accounting manager) under standing authority ...")
 * @param {string} [opts.posted_by_user_id]
 * @param {object} [opts.client]           a Supabase client (tests); defaults to the service client
 */
async function voidLinelessJournalEntry(opts = {}) {
  const { journal_entry_id, community_id, void_reason, evidence, actor, posted_by_user_id } = opts;
  const bad = (m) => Object.assign(new Error(m), { code: 'invalid_input' });
  if (!journal_entry_id) throw bad('journal_entry_id_required');
  if (!community_id) throw bad('community_id_required');
  if (String(void_reason || '').trim().length < 10) throw bad('a void reason (10+ characters) is required');
  if (!evidence || typeof evidence !== 'object' || String(evidence.basis || '').trim().length < 10) throw bad('evidence with its basis (10+ characters) is required');
  if (String(actor || '').trim().length < 3) throw bad('the actor is required');
  const db = opts.client || supabase;
  const { data, error } = await db.rpc('gl_void_lineless_entry', { p_je: journal_entry_id, p_community: community_id, p_reason: String(void_reason).trim(),
    p_evidence: evidence, p_actor: String(actor).trim(), p_user: posted_by_user_id || null });
  if (error) {
    const msg = error.message || 'lineless void failed';
    if (/gl_void_lineless_entry/.test(msg) && /(does not exist|could not find|schema cache)/i.test(msg)) throw Object.assign(new Error('the lineless void needs migration 615, which is not applied'), { code: 'not_installed' });
    throw Object.assign(new Error(msg), { code: /closed period|period_closed|books are closed/.test(msg) ? 'period_closed' : /lineless_void/.test(msg) ? 'blocked' : (error.code || 'void_failed') });
  }
  return { already: !!(data && data.already), entry: data && data.entry, audit_id: (data && data.audit_id) || null };
}

/**
 * Edit a posted journal entry IN PLACE, only while its period is OPEN, and
 * record a before/after change-log row so the audit trail survives (Ed
 * 2026-07-11 — "edit the auto entries during review instead of making a JE").
 * Closed periods are immutable: this throws period_closed, and the caller
 * should post an adjusting entry in the next open period instead.
 *
 * Accepts any subset of: description, notes, source_document_id,
 * source_document_path, classification_reason, needs_review, and a full `lines`
 * replacement (re-validated + re-balanced like a fresh post).
 */
async function editJournalEntry(opts) {
  const {
    journal_entry_id, edited_by_user_id, edited_by_name, reason,
    description, notes, source_document_id, source_document_path,
    classification_reason, needs_review, lines,
  } = opts || {};
  if (!journal_entry_id) throw Object.assign(new Error('journal_entry_id_required'), { code: 'invalid_input' });

  const { data: je, error } = await supabase.from('journal_entries').select('*').eq('id', journal_entry_id).maybeSingle();
  if (error) throw error;
  if (!je) throw Object.assign(new Error('entry_not_found'), { code: 'not_found' });
  if (je.status === 'voided') throw Object.assign(new Error('cannot_edit_a_voided_entry'), { code: 'invalid_state' });

  // Period must be open/reopened — closed books are immutable.
  const { data: period } = await supabase.from('accounting_periods').select('id, status').eq('id', je.period_id).maybeSingle();
  if (!period || !['open', 'reopened'].includes(period.status)) {
    throw Object.assign(new Error('period_closed_post_an_adjusting_entry_instead'), { code: 'period_closed' });
  }

  const changes = {};
  const patch = {};
  const setIf = (field, val) => { if (val !== undefined && val !== je[field]) { changes[field] = { before: je[field], after: val }; patch[field] = val; } };
  setIf('description', description);
  setIf('notes', notes);
  setIf('source_document_id', source_document_id);
  setIf('source_document_path', source_document_path);
  setIf('classification_reason', classification_reason);
  setIf('needs_review', needs_review);

  // Full line replacement — validate exactly like a fresh post (balance +
  // account postability + community scope) so an edit can never break the GL.
  let newLineRows = null;
  let oldLineRows = [];
  if (Array.isArray(lines)) {
    // A POSTED entry's lines are permanent, open period or closed (Ed
    // 2026-10-09): correct it with a new entry (reverse it, post the right
    // one). Only a draft's lines may be replaced. Descriptions, notes, document
    // links and the review flag stay editable on any entry. (Scar: LOPF
    // JE-2026-00169..00172, whose lines were deleted under a posted header.)
    if (je.status !== 'draft') {
      throw Object.assign(new Error('posted_entry_lines_are_permanent_post_a_correcting_entry_instead'), { code: 'invalid_state' });
    }
    if (lines.length < 2) throw Object.assign(new Error('at_least_2_lines_required'), { code: 'invalid_input' });
    let totalDebits = 0, totalCredits = 0; const account_ids = new Set();
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i];
      if (!ln.account_id) throw Object.assign(new Error(`line_${i + 1}_account_id_required`), { code: 'invalid_input' });
      const d = Number(ln.debit_cents || 0), c = Number(ln.credit_cents || 0);
      if (!Number.isInteger(d) || !Number.isInteger(c) || d < 0 || c < 0) throw Object.assign(new Error(`line_${i + 1}_amounts_must_be_non_negative_integers`), { code: 'invalid_input' });
      if (d > 0 && c > 0) throw Object.assign(new Error(`line_${i + 1}_cannot_have_both_debit_and_credit`), { code: 'invalid_input' });
      if (d === 0 && c === 0) throw Object.assign(new Error(`line_${i + 1}_must_have_either_debit_or_credit`), { code: 'invalid_input' });
      totalDebits += d; totalCredits += c; account_ids.add(ln.account_id);
    }
    if (totalDebits !== totalCredits) throw Object.assign(new Error(`debits_${totalDebits}_must_equal_credits_${totalCredits}`), { code: 'unbalanced' });
    if (totalDebits === 0) throw Object.assign(new Error('zero_amount_entry'), { code: 'invalid_input' });
    const { data: accountRows, error: acctErr } = await supabase.from('chart_of_accounts')
      .select('id, account_number, is_active, is_summary, community_id, fund_id').in('id', Array.from(account_ids));
    if (acctErr) throw acctErr;
    const byId = new Map((accountRows || []).map((a) => [a.id, a]));
    for (let i = 0; i < lines.length; i++) {
      const a = byId.get(lines[i].account_id);
      if (!a) throw Object.assign(new Error(`line_${i + 1}_account_not_found`), { code: 'invalid_input' });
      if (a.community_id !== je.community_id) throw Object.assign(new Error(`line_${i + 1}_account_in_different_community`), { code: 'invalid_input' });
      if (!a.is_active) throw Object.assign(new Error(`line_${i + 1}_account_${a.account_number}_is_inactive`), { code: 'invalid_input' });
      if (a.is_summary) throw Object.assign(new Error(`line_${i + 1}_account_${a.account_number}_is_summary_only`), { code: 'invalid_input' });
    }
    newLineRows = lines.map((ln, i) => ({
      journal_entry_id, line_number: i + 1, account_id: ln.account_id,
      fund_id: ln.fund_id || (byId.get(ln.account_id) || {}).fund_id || null,
      debit_cents: Number(ln.debit_cents || 0), credit_cents: Number(ln.credit_cents || 0),
      memo: ln.memo || null, property_id: ln.property_id || null, vendor_id: ln.vendor_id || null, bank_account_id: ln.bank_account_id || null,
    }));
    const { data: curLines, error: curErr } = await supabase.from('journal_entry_lines').select('*').eq('journal_entry_id', journal_entry_id).order('line_number');
    if (curErr) throw curErr;
    oldLineRows = curLines || [];
    changes.lines = { before: oldLineRows.map(({ account_id, debit_cents, credit_cents, memo }) => ({ account_id, debit_cents, credit_cents, memo })), after: newLineRows.map(({ account_id, debit_cents, credit_cents, memo }) => ({ account_id, debit_cents, credit_cents, memo })) };
    patch.total_debits_cents = totalDebits;
    patch.total_credits_cents = totalCredits;
  }

  if (Object.keys(changes).length === 0) return { entry: je, unchanged: true };

  patch.last_edited_at = new Date().toISOString();
  patch.last_edited_by_user_id = edited_by_user_id || null;
  patch.updated_at = new Date().toISOString();

  const { data: updated, error: upErr } = await supabase.from('journal_entries').update(patch).eq('id', journal_entry_id).select('*').single();
  if (upErr) throw upErr;

  if (newLineRows) {
    // Never leave the entry half-replaced: on any failure put the old lines and
    // the old header totals back, or say loudly that we couldn't.
    const undoHeader = async () => {
      const { error } = await supabase.from('journal_entries').update({ total_debits_cents: je.total_debits_cents, total_credits_cents: je.total_credits_cents, last_edited_at: je.last_edited_at, last_edited_by_user_id: je.last_edited_by_user_id }).eq('id', journal_entry_id);
      if (error) console.error(`[posting] CRITICAL: ${je.reference} header totals could not be restored after a failed line edit:`, error.message);
    };
    const { error: delErr } = await supabase.from('journal_entry_lines').delete().eq('journal_entry_id', journal_entry_id); // posted-lines-ok: drafts only (posted entries refused above)
    if (delErr) { await undoHeader(); throw delErr; }
    const { error: insErr } = await supabase.from('journal_entry_lines').insert(newLineRows);
    if (insErr) {
      const { error: rErr } = oldLineRows.length ? await supabase.from('journal_entry_lines').insert(oldLineRows) : { error: null };
      await undoHeader();
      if (rErr) {
        console.error(`[posting] CRITICAL: ${je.reference} lost its lines in a failed edit and they could not be restored. Snapshot:`, JSON.stringify(oldLineRows), rErr.message);
        throw Object.assign(new Error(`${je.reference}_lines_lost_restore_failed_tell_ed`), { code: 'lines_restore_failed' });
      }
      throw insErr;
    }
  }

  const { error: logErr } = await supabase.from('journal_entry_edits').insert({
    journal_entry_id, community_id: je.community_id,
    edited_by_user_id: edited_by_user_id || null, edited_by_name: edited_by_name || null,
    reason: reason || null, changes,
  });
  if (logErr) throw logErr;

  return { entry: updated, changes };
}

// line.owner -> owner item (see postJournalEntry). Pure.
function ownerLinesToItems(opts) {
  const lines = Array.isArray(opts.lines) ? opts.lines : [];
  if (!lines.some((l) => l && l.owner)) return opts;
  const items = [...(opts.owner_items || [])];
  const rest = [];
  for (const l of lines) {
    if (!l || !l.owner) { rest.push(l); continue; }
    const o = l.owner;
    const amount = Number(l.debit_cents || 0) - Number(l.credit_cents || 0);
    items.push({ property_id: o.property_id || l.property_id, tenure_id: o.tenure_id || null, amount_cents: amount, charge_category: o.charge_category || null,
      txn_type: o.txn_type || null, description: o.description || l.memo || null, memo: l.memo || null, due_date: o.due_date || null, reduction_source: o.reduction_source || null,
      reverses_txn_id: o.reverses_txn_id || null, raw: o.raw || null, notes: o.notes || null, ar_charge_id: o.ar_charge_id || null, homeowner_transaction_id: o.homeowner_transaction_id || null, receipt: o.receipt || null });
  }
  return { ...opts, lines: rest, owner_items: items };
}

// A payout-sourced receipt's identity is its payout-contents line (bank_rec_payouts.id): vantaca_payout:<id>.
// The ledger's receipt sources (homeowner_receipt_identities.source_system, migration 599); a provider-qualified
// label such as "newfirst_iremit" is recorded under its source ("iremit"), never refused at posting.
const RECEIPT_SOURCES = ['vantaca', 'check', 'bank', 'stripe', 'iremit', 'lockbox', 'closing', 'other'];
function receiptSource(s) {
  const v = String(s || '').toLowerCase().trim();
  if (!v || RECEIPT_SOURCES.includes(v)) return s;
  return RECEIPT_SOURCES.find((k) => k !== 'other' && v.split(/[^a-z]+/).includes(k)) || s;
}
function receiptIdentity(r) {
  if (!r) return r;
  if (r.source_system) r = { ...r, source_system: receiptSource(r.source_system) };
  if (r.payout_id && !r.source_reference) return { ...r, source_system: r.source_system || 'vantaca', source_reference: `vantaca_payout:${r.payout_id}` };
  return r;
}

// ---------------------------------------------------------------------------
// Control accounts (migration 599): account_id -> { position, subledger, fund_id } for a community, or null
// when the registry does not exist yet (before 599 is applied). Cached briefly: the registry changes only
// by migration / gl_control_register.
const _ctl = new Map();
// A line on an accrued or prepaid expense control account (migration 609) names its accrual item or its
// recognition schedule; gl_post_entry validates that record. Manual entries without it are refused here,
// with the right ledger named (they are not AP lines). Returns the error, or null.
function expenseControlLineError(subledger, line, manual, num) {
  if (!manual) return null;
  if (subledger === 'accrual' && !line.accrual) return Object.assign(new Error(`control_account: GL ${num} is supported by the accrued-expense subsidiary ledger; the line must name its accrual item (accrual: { item_id, kind } or accrual: { new: ... }).`), { code: 'control_account', account_number: num });
  if (subledger === 'prepaid_expense' && !(line.prepaid && line.prepaid.schedule_id)) return Object.assign(new Error(`control_account: GL ${num} is supported by the prepaid-expense subsidiary ledger; the line must name its recognition schedule (prepaid: { schedule_id, kind }).`), { code: 'control_account', account_number: num });
  return null;
}

async function controlAccounts(community_id, client = supabase) {
  const hit = _ctl.get(community_id);
  if (client === supabase && hit && Date.now() - hit.at < 60000) return hit.map;
  const { data, error } = await client.from('gl_control_accounts').select('account_id, position, subledger, chart_of_accounts(fund_id, account_number)').eq('community_id', community_id);
  if (error) {
    if (error.code === '42P01' || error.code === 'PGRST205' || /gl_control_accounts/.test(error.message || '')) { if (client === supabase) _ctl.set(community_id, { at: Date.now(), map: null }); return null; }
    throw error;
  }
  const map = (data || []).length ? new Map(data.map((r) => [r.account_id, { position: r.position, subledger: r.subledger, fund_id: r.chart_of_accounts && r.chart_of_accounts.fund_id, account_number: r.chart_of_accounts && r.chart_of_accounts.account_number }])) : null;
  // A community with no registry rows (books not kept, or not yet registered) still gets the engine when the
  // registry table exists, so its owner activity is posted atomically; it simply has no control lines.
  const out = map || new Map();
  if (client === supabase) _ctl.set(community_id, { at: Date.now(), map: out });
  return out;
}

// Before migration 599 (deploy window only): owner activity posts as today, a receivable line per item
// followed by the owner-ledger row (lib/accounting/homeowner_charge). Classification is not available.
async function legacyOwnerPost(opts) {
  const { data: role, error } = await supabase.from('community_account_roles').select('account_id').eq('community_id', opts.community_id).eq('role', 'homeowner_ar').maybeSingle();
  if (error) throw error;
  if (!role) throw Object.assign(new Error('this community has no homeowner_ar account role'), { code: 'invalid_state' });
  if ((opts.classifications || []).length) throw Object.assign(new Error('classifications need migration 599'), { code: 'invalid_state' });
  const items = opts.owner_items || [];
  const owner_rows = [];
  const lines = (opts.lines || []).concat(items.map((it) => {
    const a = Number(it.amount_cents);
    return { account_id: role.account_id, debit_cents: a > 0 ? a : 0, credit_cents: a < 0 ? -a : 0, memo: it.memo || it.description || null, property_id: it.property_id, owner_legacy: true };
  }));
  const r = await postJournalEntry({ ...opts, owner_items: [], classifications: [], lines });
  const H = require('./homeowner_charge');
  for (const it of items) {
    const a = Number(it.amount_cents);
    if (it.homeowner_transaction_id) { owner_rows.push({ homeowner_transaction_id: it.homeowner_transaction_id, property_id: it.property_id, amount_cents: a, legacy_draft: true }); continue; }
    const o = { _engineLegacy: true, communityId: opts.community_id, propertyId: it.property_id, transactionDate: opts.posting_date, description: it.description || opts.description,
      chargeCategory: it.charge_category, amountCents: Math.abs(a), notes: it.notes || null, tenureId: it.tenure_id || null,
      raw: { ...(it.raw || {}), journal_entry_id: r.entry.id, journal_entry_reference: r.entry.reference } };
    const row = a > 0 ? await H.postHomeownerCharge(supabase, o) : await H.postHomeownerCredit(supabase, o);
    owner_rows.push({ homeowner_transaction_id: row && row.chargeId, property_id: it.property_id, amount_cents: a });
  }
  return { ...r, owner_rows };
}

module.exports = { postJournalEntry, voidJournalEntry, voidLinelessJournalEntry, editJournalEntry, resolveOpenPeriod, closedThroughDate, controlAccounts, ownerLinesToItems, receiptIdentity, expenseControlLineError };
