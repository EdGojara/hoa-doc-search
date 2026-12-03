// ============================================================================
// lib/accounting/ap_engine.js — Accounts Payable engine
// ----------------------------------------------------------------------------
// Four public functions that drive the AP workflow:
//
//   autoCodeGlAccount({community_id, vendor_id, line_description})
//     → multi-signal classifier returns {gl_account_id, confidence, signal}
//       Signals: vendor.default_gl_account_id, vendor.category mapped to
//       standard expense account, line description NLP (Phase 2).
//
//   createInvoice({community_id, vendor_id, ...invoice fields..., lines, posted_by_user_id})
//     → auto-codes each line if no gl_account_id given, sums totals,
//       posts JE (Dr Expense accounts / Cr AP), creates ap_invoices row +
//       ap_invoice_lines rows. Returns full record.
//
//   approveInvoice({invoice_id, user_id, notes})
//     → status awaiting_approval → approved, logs to ap_invoice_approvals
//
//   recordPayment({community_id, vendor_id, amount_cents, payment_date,
//                  payment_method, check_number, bank_account_id,
//                  applications: [{invoice_id, applied_cents}],
//                  posted_by_user_id})
//     → posts JE (Dr AP / Cr Cash), creates ap_payments row +
//       ap_payment_applications rows, updates ap_invoices.amount_paid +
//       status. For check printing flow, check_number gets passed in
//       from the check sequencer.
//
// All JEs go through lib/accounting/posting.js so double-entry constraint
// enforced at DB level.
// ============================================================================

const { createClient } = require('@supabase/supabase-js');
const { postJournalEntry } = require('./posting');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

// Category → standard expense account number mapping.
// Used by autoCodeGlAccount when vendor has category set but no
// default_gl_account_id pinned. Matches the coa_template.js seeded numbers.

// Lookup helper — find a CoA account by number for a community
async function findAccountByNumber(community_id, account_number) {
  const { data } = await supabase
    .from('chart_of_accounts')
    .select('id, account_number, account_name, is_summary, is_active')
    .eq('community_id', community_id)
    .eq('account_number', account_number)
    .maybeSingle();
  return data;
}

// ---------------------------------------------------------------------------
// autoCodeGlAccount — multi-signal GL classifier
// ---------------------------------------------------------------------------
// Delegates to gl_classifier — the ONE coding brain. (Ed 2026-07-15.)
//
// This function used to be a second, parallel classifier: vendor default, then
// vendor.category and a keyword table that both resolved through hardcoded
// 5-digit account numbers ('50900' pool, '51100' security, '50800' landscape...).
// Not one of those 13 numbers exists on ANY of the 8 communities' charts — they
// are numbered 5300/5370/5010. So signals 2 and 3 could never hit: every keyword
// match looked up an account that wasn't there, fell through, and returned
// 'no_match'. The function has been shipping uncoded bills its whole life, and
// because an uncoded bill has no journal entry, NOBODY could approve them —
// which is why 6 of 8 bills sat in the queue with no approval buttons and Ed
// couldn't find the manager review button.
//
// gl_classifier already does all of this, better and community-agnostically:
// vendor default -> vendor HISTORY on this community's own books (amount-aware)
// -> description matched against the REAL account names on the REAL chart. Two
// brains for one question is the silo pattern Ed has banned; the copy that
// drifts is the one that silently returns nothing. This is now a thin adapter.
async function autoCodeGlAccount({ community_id, vendor_id, line_description, vendor_name = null, total_cents = null }) {
  if (!community_id) return { gl_account_id: null, confidence: 'low', signal: 'no_community' };
  try {
    const { suggestClassification } = require('./gl_classifier');
    const r = await suggestClassification({
      communityId: community_id, vendorId: vendor_id || null, vendorName: vendor_name,
      description: line_description || vendor_name || null,
      totalCents: Number.isFinite(Number(total_cents)) ? Number(total_cents) : null,
    });
    if (r && r.account_id) {
      return {
        gl_account_id: r.account_id, confidence: r.confidence || 'low',
        signal: 'gl_classifier', reason: r.reason || null, needs_review: !!r.needs_review,
      };
    }
    return { gl_account_id: null, confidence: 'low', signal: 'no_match', reason: (r && r.reason) || null };
  } catch (e) {
    console.error('[ap_engine] autoCodeGlAccount delegate failed:', e.message);
    return { gl_account_id: null, confidence: 'low', signal: 'no_match' };
  }
}


// ---------------------------------------------------------------------------
// createInvoice — full intake flow with auto-coding + auto-post JE
// ---------------------------------------------------------------------------
async function createInvoice(opts) {
  const {
    community_id, vendor_id,
    vendor_invoice_number, invoice_date, due_date, terms,
    tax_cents,
    source_document_id, source_filename,
    lines,                                  // [{description, quantity, unit_price_cents, amount_cents, gl_account_id?, tax_amount_cents?, is_taxable?}]
    notes, posted_by_user_id,
    reimbursement_source,                   // real store on the receipt, when this payable is a board-member reimbursement (vendor kind=reimbursement)
    // Optional (Ed 2026-11-29, Bedrock invoices): the accrual's GL date when it must differ from the
    // invoice date (the invoice month is closed: post on the first open day; the invoice keeps its own
    // date and service period so the cutoff review sees it). Defaults to invoice_date, as before.
    posting_date: postingDateOpt,
    service_period_start, service_period_end, // stored on the bill (cutoff review + accrual matching)
    needs_review,                           // true: the bill lands flagged for a person
  } = opts;
  // Mutable: a per-vendor convenience fee (below) bumps these before posting.
  let { subtotal_cents, total_cents } = opts;

  if (!community_id) throw Object.assign(new Error('community_id_required'), { code: 'invalid_input' });
  if (!vendor_id) throw Object.assign(new Error('vendor_id_required'), { code: 'invalid_input' });
  await require('./ownership').assertFinancialsEnabled(supabase, community_id, 'Creating a payable');
  if (!invoice_date || !/^\d{4}-\d{2}-\d{2}$/.test(invoice_date)) throw Object.assign(new Error('invoice_date_required'), { code: 'invalid_input' });
  const posting_date = postingDateOpt || invoice_date;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(posting_date) || posting_date < invoice_date) throw Object.assign(new Error('posting_date_must_be_on_or_after_invoice_date'), { code: 'invalid_input' });
  if (!total_cents || total_cents <= 0) throw Object.assign(new Error('total_cents_must_be_positive'), { code: 'invalid_input' });
  if (!Array.isArray(lines) || lines.length === 0) throw Object.assign(new Error('at_least_one_line_required'), { code: 'invalid_input' });

  // Per-vendor convenience fee (MUD water districts: $1/invoice). Same helper the
  // email intake uses, so an uploaded MUD bill gets the fee identically. Mutates
  // the local total/subtotal/lines before coding + posting. (Ed 2026-07-23.)
  let _convenienceFeeCents = 0;
  try {
    const { getVendorConvenienceFee, applyConvenienceFee } = require('../ap/convenience_fee');
    const fee = await getVendorConvenienceFee(supabase, vendor_id);
    if (fee.cents > 0) {
      const box = { total_cents, subtotal_cents, lines };
      applyConvenienceFee(box, fee, 'lines');
      total_cents = box.total_cents;
      subtotal_cents = box.subtotal_cents;
      _convenienceFeeCents = fee.cents;
    }
  } catch (e) { console.warn('[ap_engine] convenience fee skipped:', e.message); }

  // Auto-code each line that doesn't already have gl_account_id
  let highestConfidence = 'high';
  let allCoded = true;
  let codingSignal = null;
  const codedLines = [];
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    if (!ln.amount_cents && ln.amount_cents !== 0) throw Object.assign(new Error(`line_${i + 1}_amount_required`), { code: 'invalid_input' });
    if (!ln.description) throw Object.assign(new Error(`line_${i + 1}_description_required`), { code: 'invalid_input' });

    let gl_account_id = ln.gl_account_id;
    let lineConfidence = 'manual';
    let lineSignal = ln.gl_account_id ? 'operator_provided' : null;

    // A line the caller could not code and holds for review (review_reason) is never auto-coded from
    // history: it stays uncoded, so the accrual does not post and a person codes it (fail closed).
    if (!gl_account_id && ln.review_reason) {
      allCoded = false; lineConfidence = 'low'; lineSignal = 'held_for_review'; highestConfidence = 'low';
      if (!codingSignal) codingSignal = lineSignal;
    } else if (!gl_account_id) {
      const coded = await autoCodeGlAccount({
        community_id, vendor_id, line_description: ln.description,
        // The amount decides WHICH of this vendor's jobs the line looks like when
        // they're coded to more than one account (the Swim Houston splash-pad
        // scar). Per LINE, not the invoice total — a 2-line bill can legitimately
        // split across two accounts.
        total_cents: ln.amount_cents ?? ln.total_cents ?? null,
      });
      gl_account_id = coded.gl_account_id;
      lineConfidence = coded.confidence;
      lineSignal = coded.signal;
      if (!gl_account_id) allCoded = false;
      // Track overall confidence as lowest of any line
      if (lineConfidence === 'low' || highestConfidence === 'low') highestConfidence = 'low';
      else if (lineConfidence === 'medium' && highestConfidence !== 'low') highestConfidence = 'medium';
      if (!codingSignal) codingSignal = lineSignal;
    }

    codedLines.push({
      ...ln,
      gl_account_id,
      line_number: i + 1,
      _confidence: lineConfidence,
      _signal: lineSignal,
    });
  }

  // Find the AP account — the standard CoA uses 20100; Vantaca-migrated
  // communities (e.g. Quail Ridge) use 2000. Fall back to a name match so any
  // chart of accounts works.
  let apAccount = await findAccountByNumber(community_id, '20100')
    || await findAccountByNumber(community_id, '2000');
  if (!apAccount) {
    const { data } = await supabase.from('chart_of_accounts')
      .select('id, account_number, account_name')
      .eq('community_id', community_id).ilike('account_name', '%accounts payable%')
      .eq('is_active', true).limit(1).maybeSingle();
    apAccount = data;
  }
  if (!apAccount) throw Object.assign(new Error('ap_account_not_found'), { code: 'invalid_state' });

  // Build the JE — debits are the per-line expense accounts; credit is AP for total
  // If a line has no gl_account_id (low confidence), JE can't post yet — we
  // leave the invoice in 'awaiting_approval' with NULL posting_journal_entry_id
  // and require operator to set GL coding before approval+payment.
  let postingJeId = null;
  const engineInvoiceId = require('crypto').randomUUID(); let engineCreated = false; let _expenseReview = null;
  // Pre-cutover invoice: never auto-posted (it may already be in the converted
  // books); it is saved and parked for review (lib/ap/cutover_review.js).
  const { preCutoverHold } = require('../ap/cutover_review');
  const preCut = await preCutoverHold(supabase, community_id, invoice_date);
  if (allCoded && !preCut.hold) {
    const jeLines = [];
    // Aggregate debits per gl_account_id so we don't create duplicate lines
    // when multiple invoice lines hit the same expense account.
    const debitMap = new Map();
    for (const ln of codedLines) {
      const acct = ln.gl_account_id;
      const amt = Number(ln.amount_cents || 0) + Number(ln.tax_amount_cents || 0);
      debitMap.set(acct, (debitMap.get(acct) || 0) + amt);
    }

    // Reconcile the debits to the invoice TOTAL before posting.
    //
    // Scar (Ed 2026-08-10): the extractor itemizes only the SUBTOTAL as lines and
    // parks sales tax (and any non-itemized fee) at the header (tax_cents). Debits
    // therefore summed to the subtotal while the AP credit was the full total, so
    // every invoice carrying sales tax threw `debits_X_must_equal_credits_Y` in
    // postJournalEntry and 500'd the upload — High Tech Lawn #34006 ($473.19 tax)
    // and Canyon Gate/GreenScape #72404 ($469.83) both died here. Sales tax paid
    // to a vendor on a service is part of that service's expense for the
    // association (not a recoverable input tax), so fold the unallocated
    // remainder into the largest expense account. This guarantees the JE balances
    // for ANY invoice shape (tax, freight, rounding) without depending on a
    // dedicated tax account existing in every community's chart. tax_cents is
    // still stored separately on ap_invoices for reporting.
    let _debitTotal = 0;
    for (const v of debitMap.values()) _debitTotal += v;
    const _recon = Number(total_cents) - _debitTotal;
    if (_recon !== 0 && debitMap.size > 0) {
      let _biggestAcct = null, _biggestAmt = -Infinity;
      for (const [acct, amt] of debitMap.entries()) { if (amt > _biggestAmt) { _biggestAmt = amt; _biggestAcct = acct; } }
      debitMap.set(_biggestAcct, debitMap.get(_biggestAcct) + _recon);
      console.log(`[ap_engine] reconciled JE debits to total: folded ${_recon}c (tax/fees) into account ${_biggestAcct} for invoice ${vendor_invoice_number || '?'}`);
    }

    for (const [acct, amt] of debitMap.entries()) {
      jeLines.push({ account_id: acct, debit_cents: amt, credit_cents: 0,
        memo: `Invoice ${vendor_invoice_number || ''}`.trim(), vendor_id });
    }
    // Control accounts (Ed 2026-11-28, migration 599): accounts payable is supported by the AP subsidiary
    // ledger. The invoice row is written by the engine in the same transaction as its accrual, and the AP line
    // names it. Before 599 (no registry) the invoice is inserted after the entry, as before.
    const ctl = typeof require('./posting').controlAccounts === 'function' ? await require('./posting').controlAccounts(community_id) : null;
    const viaEngine = !!(ctl && ctl.get(apAccount.id));
    // Accrued / prepaid expense subsidiary ledgers (migration 609): the invoice clears its accrual (Dr accrued
    // expenses, only the difference to expense) and a prepaid line names its recognition schedule.
    if (viaEngine) {
      const ex = await require('./expense_postings').invoiceExpenseLines(supabase, { id: engineInvoiceId, community_id, vendor_id, vendor_invoice_number, invoice_date,
        service_period_start: service_period_start || null, service_period_end: service_period_end || null, source_document_id: source_document_id || null }, jeLines, { actor: 'ap_engine.createInvoice' });
      jeLines.splice(0, jeLines.length, ...ex.lines);
      if (ex.review.length) _expenseReview = ex.review;
    }
    jeLines.push({ account_id: apAccount.id, debit_cents: 0, credit_cents: total_cents,
      memo: `AP — invoice ${vendor_invoice_number || ''}`.trim(), vendor_id, ...(viaEngine ? { ap_invoice_id: engineInvoiceId } : {}) });

    const je = await postJournalEntry({
      community_id,
      posting_date,
      description: `AP invoice ${vendor_invoice_number || ''} — ${(opts.vendor_name || 'vendor')}`.trim(),
      source_module: 'manual',
      source_reference: source_filename || null,
      posted_by_user_id,
      lines: jeLines,
      ap_posting: true,
      ...(viaEngine ? { ap: { inserts: [{ table: 'ap_invoices', row: { id: engineInvoiceId, community_id, vendor_id, invoice_date, total_cents, amount_paid_cents: 0, status: 'awaiting_approval' } }],
        updates: [{ table: 'ap_invoices', id: engineInvoiceId, set: { posting_journal_entry_id: '$JE' } }] } } : {}),
    });
    postingJeId = je.entry.id;
    engineCreated = viaEngine;
  }

  // Insert ap_invoices row (or, when the engine wrote it with its accrual, complete its descriptive fields;
  // its posting columns are the engine's).
  const invoiceRow = {
      community_id, vendor_id,
      vendor_invoice_number: vendor_invoice_number || null,
      invoice_date,
      due_date: due_date || null,
      terms: terms || null,
      subtotal_cents: subtotal_cents ?? 0,
      tax_cents: tax_cents ?? 0,
      total_cents,
      amount_paid_cents: 0,
      source_document_id: source_document_id || null,
      source_filename: source_filename || null,
      auto_coded: allCoded,
      auto_coding_confidence: allCoded ? highestConfidence : 'low',
      auto_coding_signal: codingSignal,
      status: 'awaiting_approval',
      posting_journal_entry_id: postingJeId,
      received_by_user_id: posted_by_user_id || null,
      // an accrual the bill may settle that is not identified exactly: flagged, never guessed (migration 609)
      ...(_expenseReview || needs_review ? { needs_review: true } : {}),
      // Only named when given, so other callers' inserts are unchanged.
      ...(service_period_start ? { service_period_start } : {}),
      ...(service_period_end ? { service_period_end } : {}),
      ...(preCut.hold ? {
        cutover_review: 'PENDING', needs_review: true,
        cutover_review_notes: `Invoice dated ${String(invoice_date).slice(0, 10)} is before the GL cutover ${preCut.cutover}: not posted. Review: already in the converted books, or post at cutover.`,
      } : {}),
      // Fold the MUD convenience-fee memo into the record notes (same as Emma's
      // intake path), so a $1-higher total is explained wherever the bill is
      // read — no separate line item. (Ed 2026-08-27)
      notes: [notes, _convenienceFeeCents > 0 ? `Added $${(_convenienceFeeCents / 100).toFixed(2)} MUD convenience fee (vendor setting) — folded into the bill total, no separate line item.` : null].filter(Boolean).join(' ') || null,
      // Only reference the column when it's actually a reimbursement, so a
      // normal invoice insert never names a column that migration 386 may not
      // have added yet (the deploy-before-migration gap). Reimbursements only
      // happen through the new endpoint, which runs after 386.
      ...(reimbursement_source ? { reimbursement_source } : {}),
  };
  let invoice; let invErr;
  if (engineCreated) {
    const { posting_journal_entry_id: _p, total_cents: _t, amount_paid_cents: _a, status: _s, ...rest } = invoiceRow;
    ({ data: invoice, error: invErr } = await supabase.from('ap_invoices').update(rest).eq('id', engineInvoiceId).select('*').single());
  } else {
    ({ data: invoice, error: invErr } = await supabase.from('ap_invoices').insert(invoiceRow).select('*').single());
  }
  if (invErr) throw invErr;
  // the fee amount the total includes, as structured state (migration 608)
  if (_convenienceFeeCents > 0) await require('../ap/add_convenience_fee').recordFeeCents(supabase, invoice.id, _convenienceFeeCents);

  // Insert line items
  const lineRows = codedLines.map((ln) => ({
    invoice_id: invoice.id,
    line_number: ln.line_number,
    description: ln.description,
    quantity: ln.quantity ?? 1,
    unit_price_cents: ln.unit_price_cents ?? null,
    amount_cents: ln.amount_cents,
    gl_account_id: ln.gl_account_id || null,
    tax_amount_cents: ln.tax_amount_cents ?? 0,
    is_taxable: !!ln.is_taxable,
  }));
  const { data: insertedLines, error: lnErr } = await supabase
    .from('ap_invoice_lines').insert(lineRows).select('*');
  if (lnErr) throw lnErr;

  // Log the submission
  await supabase.from('ap_invoice_approvals').insert({
    invoice_id: invoice.id,
    action: 'submitted',
    user_id: posted_by_user_id || null,
    amount_at_time_cents: total_cents,
    notes: allCoded
      ? `Auto-coded ${highestConfidence} confidence (${codingSignal})`
      : 'Submitted — manual GL coding needed before approval',
  });

  return { invoice, lines: insertedLines, posting_journal_entry_id: postingJeId, auto_coded: allCoded, coding_confidence: highestConfidence };
}

// ---------------------------------------------------------------------------
// attachSourceAndRecode — attach a source PDF's extracted lines to an EXISTING
// invoice and (re)code + post.
// ---------------------------------------------------------------------------
// Use case (Ed 2026-07-23): a bill arrives by email where the PDF sat behind a
// "click to download" link, so intake created the invoice HEADER (vendor, total)
// but never got the attachment — the invoice has no line items and can't be
// coded/posted. Staff now upload the PDF to the existing bill and re-run,
// instead of creating a duplicate.
//
// SAFETY: this only ever runs on a bill that has NOT posted its accrual yet
// (posting_journal_entry_id IS NULL). If a bill is already posted, replacing its
// lines would silently diverge the ledger from the invoice; the caller must use
// the recode flow (which reverses the old JE) instead. We refuse here.
async function attachSourceAndRecode(opts) {
  const { invoice_id, lines, source_document_id, source_filename, source_storage_path, posted_by_user_id } = opts;
  if (!invoice_id) throw Object.assign(new Error('invoice_id_required'), { code: 'invalid_input' });
  if (!Array.isArray(lines) || lines.length === 0) throw Object.assign(new Error('at_least_one_line_required'), { code: 'invalid_input' });

  const { data: inv, error: invErr } = await supabase.from('ap_invoices').select('*').eq('id', invoice_id).maybeSingle();
  if (invErr) throw invErr;
  if (!inv) throw Object.assign(new Error('invoice_not_found'), { code: 'not_found' });
  if (inv.status === 'voided') throw Object.assign(new Error('invoice_voided'), { code: 'invalid_state' });
  if (inv.posting_journal_entry_id) {
    // Already on the books — replacing lines here would desync the ledger.
    throw Object.assign(new Error('invoice_already_posted'), { code: 'invalid_state' });
  }

  const community_id = inv.community_id;
  const vendor_id = inv.vendor_id;

  // Per-line auto-coding — identical logic to createInvoice so behavior can't
  // drift between the two intake paths.
  let highestConfidence = 'high';
  let allCoded = true;
  let codingSignal = null;
  const codedLines = [];
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    if (!ln.amount_cents && ln.amount_cents !== 0) throw Object.assign(new Error(`line_${i + 1}_amount_required`), { code: 'invalid_input' });
    if (!ln.description) throw Object.assign(new Error(`line_${i + 1}_description_required`), { code: 'invalid_input' });

    let gl_account_id = ln.gl_account_id;
    let lineConfidence = 'manual';
    let lineSignal = ln.gl_account_id ? 'operator_provided' : null;
    if (!gl_account_id) {
      const coded = await autoCodeGlAccount({
        community_id, vendor_id, line_description: ln.description,
        total_cents: ln.amount_cents ?? ln.total_cents ?? null,
      });
      gl_account_id = coded.gl_account_id;
      lineConfidence = coded.confidence;
      lineSignal = coded.signal;
      if (!gl_account_id) allCoded = false;
      if (lineConfidence === 'low' || highestConfidence === 'low') highestConfidence = 'low';
      else if (lineConfidence === 'medium' && highestConfidence !== 'low') highestConfidence = 'medium';
      if (!codingSignal) codingSignal = lineSignal;
    }
    codedLines.push({ ...ln, gl_account_id, line_number: i + 1, _confidence: lineConfidence, _signal: lineSignal });
  }

  // Post the accrual JE only if every line coded AND the lines reconcile to the
  // invoice total the header already carries. A mismatch means the extraction
  // read the PDF differently than the amount we already owe — never post a JE
  // for a different number than the bill; attach the lines and flag for review.
  const lineSum = codedLines.reduce((s, ln) => s + Number(ln.amount_cents || 0) + Number(ln.tax_amount_cents || 0), 0);
  const totalMismatch = lineSum !== Number(inv.total_cents || 0);
  let postingJeId = null;
  let postWarning = null;
  if (allCoded && !totalMismatch) {
    try {
      let apAccount = await findAccountByNumber(community_id, '20100')
        || await findAccountByNumber(community_id, '2000');
      if (!apAccount) {
        const { data } = await supabase.from('chart_of_accounts')
          .select('id, account_number, account_name')
          .eq('community_id', community_id).ilike('account_name', '%accounts payable%')
          .eq('is_active', true).limit(1).maybeSingle();
        apAccount = data;
      }
      if (!apAccount) throw Object.assign(new Error('ap_account_not_found'), { code: 'invalid_state' });

      const debitMap = new Map();
      for (const ln of codedLines) {
        const amt = Number(ln.amount_cents || 0) + Number(ln.tax_amount_cents || 0);
        debitMap.set(ln.gl_account_id, (debitMap.get(ln.gl_account_id) || 0) + amt);
      }
      const jeLines = [];
      for (const [acct, amt] of debitMap.entries()) {
        jeLines.push({ account_id: acct, debit_cents: amt, credit_cents: 0, memo: `Invoice ${inv.vendor_invoice_number || ''}`.trim(), vendor_id });
      }
      jeLines.push({ account_id: apAccount.id, debit_cents: 0, credit_cents: inv.total_cents, memo: `AP — invoice ${inv.vendor_invoice_number || ''}`.trim(), vendor_id });

      // Pre-cutover invoice: posts only once reviewed NOT_IN_CONVERTED_BOOKS, and
      // then at the cutover date; otherwise it stays parked for review.
      const { preCutoverHold, markPendingReview } = require('../ap/cutover_review');
      const preCut = await preCutoverHold(supabase, community_id, inv.invoice_date);
      if (preCut.hold && inv.cutover_review !== 'NOT_IN_CONVERTED_BOOKS') {
        if (!inv.cutover_review || inv.cutover_review === 'PENDING') await markPendingReview(supabase, inv.id, preCut.cutover, inv.invoice_date);
        throw Object.assign(new Error('pre_cutover_invoice_awaiting_review'), { code: 'pre_cutover_review' });
      }
      const glDate = preCut.hold ? preCut.cutover : String(inv.invoice_date).slice(0, 10);
      const je = await postJournalEntry({
        community_id,
        posting_date: glDate,
        description: `AP invoice ${inv.vendor_invoice_number || ''} — ${(inv.vendor_name || 'vendor')}${preCut.hold ? ` (invoice dated ${String(inv.invoice_date).slice(0, 10)}; reviewed not in converted books; posted at GL cutover)` : ''}`.trim(),
        source_module: 'manual',
        source_reference: source_filename || inv.source_filename || null,
        posted_by_user_id,
        lines: jeLines,
        ap_posting: true,
        ap_invoice_id: invoice_id, ap_link_posting: true,   // control accounts: the AP line names its invoice
      });
      postingJeId = je.entry.id;
    } catch (e) {
      // Never let a posting failure lose the attach work — the PDF + lines still
      // get saved; the bill just stays uncoded for manual finish.
      if (e.code === 'pre_cutover_review') {
        postWarning = 'pre_cutover_awaiting_review';   // dated before GL cutover: a reviewer decides
      } else {
        console.error('[ap_engine] attachSourceAndRecode JE post failed:', e.message);
        postWarning = 'lines_attached_but_not_posted';
      }
    }
  } else if (totalMismatch) {
    postWarning = 'line_total_mismatch';
  }

  // Replace the invoice's lines with the freshly extracted ones.
  await supabase.from('ap_invoice_lines').delete().eq('invoice_id', invoice_id);
  const lineRows = codedLines.map((ln) => ({
    invoice_id,
    line_number: ln.line_number,
    description: ln.description,
    quantity: ln.quantity ?? 1,
    unit_price_cents: ln.unit_price_cents ?? null,
    amount_cents: ln.amount_cents,
    gl_account_id: ln.gl_account_id || null,
    tax_amount_cents: ln.tax_amount_cents ?? 0,
    is_taxable: !!ln.is_taxable,
  }));
  const { data: insertedLines, error: lnErr } = await supabase
    .from('ap_invoice_lines').insert(lineRows).select('*');
  if (lnErr) throw lnErr;

  const { data: updated, error: updErr } = await supabase.from('ap_invoices').update({
    source_document_id: source_document_id || inv.source_document_id || null,
    source_filename: source_filename || inv.source_filename || null,
    // The "View original PDF" link reads source_storage_path — set it so the
    // attached PDF is actually viewable, not just retained.
    source_storage_path: source_storage_path || inv.source_storage_path || null,
    auto_coded: allCoded && !totalMismatch,
    auto_coding_confidence: (allCoded && !totalMismatch) ? highestConfidence : 'low',
    auto_coding_signal: codingSignal,
    posting_journal_entry_id: postingJeId,
    updated_at: new Date().toISOString(),
  }).eq('id', invoice_id).select('*').single();
  if (updErr) throw updErr;

  await supabase.from('ap_invoice_approvals').insert({
    invoice_id,
    action: 'submitted',
    user_id: posted_by_user_id || null,
    amount_at_time_cents: inv.total_cents,
    notes: postingJeId
      ? `Source PDF attached; re-extracted ${lineRows.length} line(s), auto-coded ${highestConfidence} and posted`
      : (totalMismatch
        ? `Source PDF attached; extracted lines sum to ${(lineSum / 100).toFixed(2)} but bill total is ${(Number(inv.total_cents || 0) / 100).toFixed(2)} — needs review`
        : `Source PDF attached; ${lineRows.length} line(s) extracted, GL coding still needed`),
  });

  return {
    invoice: updated,
    lines: insertedLines,
    auto_coded: allCoded && !totalMismatch,
    coding_confidence: highestConfidence,
    posting_journal_entry_id: postingJeId,
    line_sum_cents: lineSum,
    total_mismatch: totalMismatch,
    warning: postWarning,
  };
}

// ---------------------------------------------------------------------------
// approveInvoice
// ---------------------------------------------------------------------------
// `action` labels WHICH key turned in the two-key control: a manager's
// 'approved' attests the bill is legitimate; the admin's 'released_for_payment'
// is what actually frees the money. Defaults to 'approved' for legacy callers.
async function approveInvoice({ invoice_id, user_id, user_name, notes, action = 'approved' }) {
  if (!invoice_id) throw Object.assign(new Error('invoice_id_required'), { code: 'invalid_input' });
  const { data: inv } = await supabase.from('ap_invoices').select('*').eq('id', invoice_id).maybeSingle();
  if (!inv) throw Object.assign(new Error('invoice_not_found'), { code: 'not_found' });
  if (inv.status === 'voided') throw Object.assign(new Error('invoice_voided'), { code: 'invalid_state' });
  if (!inv.posting_journal_entry_id) {
    throw Object.assign(new Error('invoice_not_gl_coded_cannot_approve'), { code: 'invalid_state' });
  }
  // A payment that already happened was recorded on this bill before anyone approved it (migration 622): the
  // escalation is resolved only by a person approving it now. The approval is recorded as given after payment;
  // the bill's paid status is unchanged. Nothing approves it automatically.
  if ((inv.status === 'paid' || inv.status === 'partially_paid') && !inv.approved_at && !inv.approved_by_user_id) {
    const { data: rel } = await supabase.from('ap_invoice_approvals').select('id').eq('invoice_id', invoice_id).eq('action', 'released_for_payment').limit(1);
    if (!(rel && rel.length)) {
      const { data: updated, error } = await supabase.from('ap_invoices').update({ approved_at: new Date().toISOString(), approved_by_user_id: user_id || null })
        .eq('id', invoice_id).select('*').single();
      if (error) throw error;
      await supabase.from('ap_invoice_approvals').insert({ invoice_id, action, user_id: user_id || null, user_name: user_name || null, amount_at_time_cents: inv.total_cents,
        notes: ['Approved AFTER payment: the payment was recorded before this bill was approved (escalation resolved by this approval).', notes].filter(Boolean).join(' ') });
      return { invoice: updated, approved_after_payment: true };
    }
  }
  if (inv.status === 'approved' || inv.status === 'paid' || inv.status === 'partially_paid') {
    return { invoice: inv, already: true };
  }
  // Conversion opening AP waits in its own review state (migration 504); the
  // ordinary two-key approval is not how it becomes payable. It is released by
  // an explicit opening-AP payment clearance (opening_ap_guard).
  if (inv.status === 'conversion_review') {
    throw Object.assign(new Error('conversion_opening_ap_needs_clearance: conversion opening AP is released by an opening-AP payment clearance, not by approval'), { code: 'invalid_state' });
  }

  const { data: updated, error } = await supabase.from('ap_invoices').update({
    status: 'approved',
    approved_at: new Date().toISOString(),
    approved_by_user_id: user_id || null,
  }).eq('id', invoice_id).select('*').single();
  if (error) throw error;

  await supabase.from('ap_invoice_approvals').insert({
    invoice_id, action,
    user_id: user_id || null, user_name: user_name || null,
    amount_at_time_cents: inv.total_cents,
    notes: notes || null,
  });
  return { invoice: updated };
}

// ---------------------------------------------------------------------------
// recordPayment — pay one or more invoices with a single payment instrument
// ---------------------------------------------------------------------------
async function recordPayment(opts) {
  const {
    community_id, vendor_id, amount_cents, payment_date,
    payment_method = 'check', check_number, bank_account_id,
    applications,           // [{invoice_id, applied_cents}]
    notes,
    // Payment controls (Ed 2026-12-01, migration 622; lib/ap/payment_controls):
    //   actor     { kind: 'staff'|'ai_teammate'|'automation', id, name }: who records it (required)
    //   activity  'initiated' (check run / outgoing ACH: the bill must be released) | 'recorded' (already happened)
    //   evidence  { bank_transaction_id, receipt_document_id, confirmation_ref } (check_number counts too)
    //   recorded_via  the path ('check_run', 'mark_paid', 'payments_api', 'autodraft_authorization', ...)
    actor, activity, evidence = {}, recorded_via = null,
  } = opts;
  // A staff actor IS the user who posted; nobody else can be named as the poster.
  const posted_by_user_id = actor && actor.kind === 'staff' ? actor.id : (opts.posted_by_user_id || null);

  if (!community_id) throw Object.assign(new Error('community_id_required'), { code: 'invalid_input' });
  if (!vendor_id) throw Object.assign(new Error('vendor_id_required'), { code: 'invalid_input' });
  if (!amount_cents || amount_cents <= 0) throw Object.assign(new Error('amount_cents_must_be_positive'), { code: 'invalid_input' });
  if (!Array.isArray(applications) || applications.length === 0) throw Object.assign(new Error('applications_required'), { code: 'invalid_input' });
  await require('./ownership').assertFinancialsEnabled(supabase, community_id, 'Recording a vendor payment');
  const sumApplied = applications.reduce((s, a) => s + Number(a.applied_cents || 0), 0);
  if (sumApplied !== amount_cents) throw Object.assign(new Error(`applied_sum_${sumApplied}_must_equal_payment_${amount_cents}`), { code: 'invalid_input' });

  // Conversion opening AP is a liability carried through the cutoff, not a
  // payment instruction. No payment of any kind (check, ACH mark-paid, /payments)
  // touches one until a person clears it for payment (lib/accounting/opening_ap_guard.js).
  // Checked before anything is written; it throws code 'opening_ap_not_cleared'.
  await require('./opening_ap_guard').assertNoHeldOpeningAp(supabase, applications.map((a) => a.invoice_id));

  const PC = require('../ap/payment_controls');
  let controlled;

  // 1099 W-9 compliance (Issue #14): INFORMATIONAL. It never blocks a payment;
  // the evaluation is attached to the result and written to the payment's note.
  const tax_reporting = await require('../tax/payment_gate').evaluateRecordedPayment(supabase, { community_id, vendor_id, amount_cents, payment_date, payment_method, applications });

  // Early cross-period prepayment (Ed 2026-08-31): a bill paid in an earlier
  // month than its invoice date must be booked as a PREPAID asset, not run
  // straight through AP (which would leave a negative payable in the pay month
  // and put the expense in a different month). Detect it here so BOTH the
  // mark-paid and /payments paths get it, then hand off to the prepaid engine.
  {
    const { data: invRows, error: invErr } = await supabase
      .from('ap_invoices').select('*').in('id', applications.map((a) => a.invoice_id));
    if (invErr) throw invErr;
    const invById = new Map((invRows || []).map((i) => [i.id, i]));
    // An auto-drafted bill is paid by the vendor's draft. A CHECK against it is a
    // second payment (Issue #14: NRG / MUD autopay recovery). Record the draft
    // with mark-paid (ACH); to pay by check, turn autopay off on the bill first.
    const drafted = applications.map((a) => invById.get(a.invoice_id)).filter((i) => i && i.is_ach_autopay === true);
    if (payment_method === 'check' && drafted.length) {
      throw Object.assign(new Error(`autopay_invoice_not_paid_by_check: ${drafted.map((i) => i.vendor_invoice_number || i.id).join(', ')} is auto-drafted by the vendor; record the draft as ACH, or turn autopay off on the bill first`), { code: 'invalid_state' });
    }
    // The payment controls, before anything posts (Ed 2026-12-01, migration 622): the actor, the activity, the actual
    // date (never in the future), the bank account (never a silent default to Operating Cash), evidence for a
    // recorded payment, and a released bill for an initiated one. A recorded payment on an unapproved bill is
    // allowed and flagged; its approval is untouched.
    {
      const ids = applications.map((a) => a.invoice_id);
      const appr = await PC.releaseRecords(supabase, ids);
      controlled = PC.checkPayment({ activity, actor, payment_date, bank_account_id, evidence: { ...evidence, check_number }, invoices: invRows || [], approvals: appr });
      // A vendor payment hold (migration 645): no payment of any kind to this vendor here while it is open.
      await PC.assertNoVendorHold(supabase, { community_id, vendor_id });
    }
    const { isEarlyCrossPeriod, payInvoiceEarlyAsPrepaid } = require('../ap/early_prepay');
    const early = applications.filter((a) => {
      const inv = invById.get(a.invoice_id);
      return inv && inv.invoice_date && isEarlyCrossPeriod(payment_date, inv.invoice_date);
    });
    if (early.length) {
      // Keep it unambiguous: an early-dated bill is paid on its own, never
      // bundled into a multi-invoice check that also pays same-period bills.
      if (applications.length > 1) throw Object.assign(new Error('early_dated_invoice_must_be_paid_alone'), { code: 'invalid_input' });
      const inv = invById.get(applications[0].invoice_id);
      const early = await payInvoiceEarlyAsPrepaid(supabase, {
        invoice: inv, paymentDate: payment_date, amountCents: applications[0].applied_cents,
        method: payment_method, checkNumber: check_number, bankAccountId: bank_account_id, postedByUserId: posted_by_user_id,
        controlled, recordedVia: recorded_via,
      });
      return { ...early, tax_reporting };
    }
  }

  // Resolve Cash GL account: look up bank_account → its bank → GL number
  let cashAccountId;
  if (bank_account_id) {
    // A named bank account is the cash account, always: it never falls back to Operating Cash (a card
    // account's payment once credited 1000 because of this fallback, 2026-11-29).
    const { data: ba, error: baErr } = await supabase.from('bank_accounts')
      .select('community_id, gl_account_number').eq('id', bank_account_id).maybeSingle();
    if (baErr) throw baErr;
    if (!ba || ba.community_id !== community_id) throw Object.assign(new Error('bank_account_not_in_community'), { code: 'invalid_input' });
    const acct = ba.gl_account_number ? await findAccountByNumber(community_id, ba.gl_account_number) : null;
    if (!acct) throw Object.assign(new Error(`cash_account_not_found: bank account GL ${ba.gl_account_number || '(none)'} is not in the chart`), { code: 'invalid_state' });
    cashAccountId = acct.id;
  }
  // No silent default to Operating Cash (Ed 2026-12-01): checkPayment already required the bank account.
  if (!cashAccountId) throw Object.assign(new Error('bank_account_required'), { code: 'invalid_input' });

  let apAccount = null;                                   // Accounts Payable — both numberings
  for (const num of ['20100', '2000']) { apAccount = await findAccountByNumber(community_id, num); if (apAccount) break; }
  if (!apAccount) throw Object.assign(new Error('ap_account_not_found'), { code: 'invalid_state' });

  const PCTL = require('./posting');
  const payCtl = typeof PCTL.controlAccounts === 'function' ? await PCTL.controlAccounts(community_id) : null;
  const apViaEngine = !!(payCtl && payCtl.get(apAccount.id));
  // Post JE: Dr AP / Cr Cash
  const je = await postJournalEntry({
    community_id,
    posting_date: payment_date,
    description: `AP payment ${payment_method}${check_number ? ' #' + check_number : ''}`,
    source_module: 'payment_intake',
    source_reference: opts.source_reference || check_number || null,   // a recorded draft names its cleared bank line (bank:<id>)
    posted_by_user_id,
    ap_posting: true,   // a payment dated before GL cutover is refused, never moved (bank rec)
    // Control accounts (migration 599): one AP line per invoice paid, each naming its invoice; the engine applies the
    // payment to the invoices in the same transaction (below, the application rows only).
    ...(apViaEngine ? { ap: { apply: applications.map((a) => ({ invoice_id: a.invoice_id, applied_cents: a.applied_cents })) } } : {}),
    lines: [
      ...(apViaEngine ? applications.map((a) => ({ account_id: apAccount.id, debit_cents: a.applied_cents, credit_cents: 0, memo: 'AP payment', vendor_id, ap_invoice_id: a.invoice_id }))
        : [{ account_id: apAccount.id, debit_cents: amount_cents, credit_cents: 0, memo: 'AP payment', vendor_id }]),
      { account_id: cashAccountId, debit_cents: 0, credit_cents: amount_cents, memo: 'Cash disbursement', vendor_id, bank_account_id },
    ],
  });

  // Create payment row (with who recorded it, the activity and the evidence: migration 622)
  const { data: payment, error: payErr } = await PC.insertPayment(supabase, {
    community_id, vendor_id, payment_date, amount_cents, payment_method,
    check_number: check_number || null,
    bank_account_id: bank_account_id || null,
    posting_journal_entry_id: je.entry.id,
    status: 'completed',
    // W-9 compliance flag (Issue #14) and the control note are part of the payment's audit trail.
    notes: [notes, PC.auditNote(controlled), require('../tax/payment_gate').auditNote(tax_reporting)].filter(Boolean).join(' ') || null,
    created_by_user_id: controlled.actor.user_id || null,
  }, controlled, { recorded_via });
  if (payErr) throw payErr;
  if (controlled.unapproved.length) {
    console.warn('[ap_engine] payment recorded on an unapproved bill: escalated, approval untouched', JSON.stringify({ payment_id: payment.id, invoices: controlled.unapproved, actor: controlled.actor.id }));
  }

  // Insert application rows + update each invoice's amount_paid + status
  for (const app of applications) {
    await supabase.from('ap_payment_applications').insert({
      payment_id: payment.id,
      invoice_id: app.invoice_id,
      applied_cents: app.applied_cents,
    });
    // Update the invoice's amount_paid and status (the engine already did, in the payment's transaction)
    const { data: inv } = apViaEngine ? { data: null } : await supabase.from('ap_invoices').select('total_cents, amount_paid_cents').eq('id', app.invoice_id).maybeSingle();
    if (inv) {
      const newPaid = (inv.amount_paid_cents || 0) + app.applied_cents;
      const newStatus = newPaid >= inv.total_cents ? 'paid' : 'partially_paid';
      const patch = { amount_paid_cents: newPaid, status: newStatus };
      if (newStatus === 'paid') patch.paid_at = new Date().toISOString();
      await supabase.from('ap_invoices').update(patch).eq('id', app.invoice_id);
    }
  }

  // A work request waiting on these bills (e.g. an automatic draft that just cleared and was matched)
  // advances: verified in the records, then confirmed to its requester (lib/team/work_requests). Never throws.
  try { await require('../team/work_requests').onPaymentRecorded(supabase, { invoiceIds: applications.map((a) => a.invoice_id) }); }
  catch (e) { console.warn('[ap_engine] work request follow-through skipped:', e.message); }

  return { payment, applications, tax_reporting, escalation: controlled.unapproved.length ? { needs_approval_after_payment: controlled.unapproved } : null };
}

// Accrue an existing coded bill that has no posting yet (Dr its coded expense / Cr AP), through the engine: the AP
// line names the invoice and the engine links it as the invoice's posting entry (control accounts). Dated the
// invoice date (or the GL cutover for a reviewed pre-cutover bill, the same rule as intake).
async function accrueInvoice({ invoice_id, posted_by_user_id = null }) {
  const { data: inv, error } = await supabase.from('ap_invoices').select('*').eq('id', invoice_id).maybeSingle();
  if (error) throw error;
  if (!inv) throw Object.assign(new Error('invoice_not_found'), { code: 'not_found' });
  if (inv.posting_journal_entry_id) return { journal_entry_id: inv.posting_journal_entry_id, already: true };
  if (['voided', 'disputed'].includes(inv.status)) throw Object.assign(new Error(`invoice_${inv.status}`), { code: 'invalid_state' });
  const { accrualLinesFor } = require('../ap/cutover_review');
  let lines = await accrualLinesFor(supabase, inv);
  // Accrued / prepaid expense subsidiary ledgers (migration 609): clear the accrual this bill settles; a prepaid line names its schedule.
  const ex = await require('./expense_postings').invoiceExpenseLines(supabase, inv, lines, { actor: 'ap_engine.accrueInvoice' });
  lines = ex.lines;
  if (ex.review.length) console.warn('[ap_engine] accrual match needs review', JSON.stringify({ invoice_id: inv.id, review: ex.review }));
  let apAccount = null;
  for (const num of ['20100', '2000']) { apAccount = await findAccountByNumber(inv.community_id, num); if (apAccount) break; }
  if (!apAccount) throw Object.assign(new Error('ap_account_not_found'), { code: 'invalid_state' });
  lines.push({ account_id: apAccount.id, debit_cents: 0, credit_cents: Number(inv.total_cents), memo: `AP — invoice ${inv.vendor_invoice_number || ''}`.trim(), vendor_id: inv.vendor_id });
  const { getGlCutoverDate, apInvoicePostingDate } = require('./cutover');
  const date = apInvoicePostingDate(String(inv.invoice_date).slice(0, 10), await getGlCutoverDate(supabase, inv.community_id));
  const je = await postJournalEntry({ community_id: inv.community_id, posting_date: date, description: `AP invoice ${inv.vendor_invoice_number || ''}`.trim(), source_module: 'ap_invoice', source_reference: inv.id,
    posted_by_user_id, ap_posting: true, ap_invoice_id: inv.id, ap_link_posting: true, lines });
  return { journal_entry_id: je.entry.id, reference: je.entry.reference };
}

module.exports = { autoCodeGlAccount, createInvoice, attachSourceAndRecode, approveInvoice, recordPayment, accrueInvoice };
