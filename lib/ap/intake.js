// ============================================================================
// lib/ap/intake.js  (Ed 2026-07-08)
// ----------------------------------------------------------------------------
// THE single door into ap_invoices. Email (emma@), manual upload, and Mail Scan
// all come through here, so a bill can't be entered twice by arriving on two
// channels. Flow:
//
//   stageInvoice(buffer)  -> extract fields + sha256 + stash the PDF (no DB write)
//   resolveVendor/Community -> match to masters (never auto-creates junk)
//   commitInvoice(...)    -> re-run dedup, then:
//        certain duplicate  -> BLOCK (no new payable; point at the original)
//        suspected duplicate -> insert on_hold + flag (visible, unpayable until cleared)
//        unique             -> insert awaiting_approval
//
// ap_invoices requires community + vendor + a positive total + a date, so an
// invoice missing any of those is returned as needs_review rather than force-fit.
// ============================================================================
const { route: aiRoute } = require('../../lib/ai/router');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');
const { extractInvoice } = require('./invoice_extract');
const { findDuplicates } = require('./dedup');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const { emitWake } = require('../manager/wake');
const { BEDROCK_MGMT_CO_ID } = require('../company');
const BUCKET = 'documents';

const { normName } = require('./vendor_name');   // the one vendor-name normalizer (pure; shared with the conversion plan)

// ---- staging: read the PDF, don't touch the DB yet --------------------------
// file (optional): the bill file from lib/ap/bill_files.js when the attachment
// is an image or a Word document; omitted for a PDF (the original behavior).
async function stageInvoice(buffer, filename, file = null) {
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  const extracted = await extractInvoice(file && file.kind && file.kind !== 'pdf' ? file : buffer);
  if (extracted && file && file.kind) extracted._file_kind = file.kind;
  // Keep the original filename for the payable's source_filename (commitInvoice
  // reads _filename), whichever door the bill came through.
  if (extracted && !extracted._filename) extracted._filename = filename || null;
  if (extracted && extracted._file_size == null) extracted._file_size = buffer ? buffer.length : null;
  let storagePath = null;
  try {
    const safe = (filename || 'invoice.pdf').replace(/[^a-zA-Z0-9._\-]/g, '_');
    storagePath = `ap_invoices/${sha256.slice(0, 16)}_${safe}`;
    await supabase.storage.from(BUCKET).upload(storagePath, buffer, { contentType: (file && file.mediaType) || 'application/pdf', upsert: true });
  } catch (e) { console.warn('[ap_intake] stash failed (non-fatal):', e.message); storagePath = null; }
  return { extracted, sha256, storagePath };
}

// The Amazon order keys the dedup engine compares across vendors (lib/ap/dedup.js amazonOrderMatch).
function amazonDedupKeys(extracted = {}) {
  const mk = (extracted.marketplace && extracted.marketplace.amazon_billed) ? extracted.marketplace
    : require('./marketplace').amazonBilling(extracted, { filename: extracted._filename || null });
  return mk.amazon_billed && mk.order_number ? { amazonOrderNumber: mk.order_number, subtotalCents: extracted.subtotal_cents || null } : {};
}

// ---- vendor resolution: email first, then a confident name match ------------
async function resolveVendor({ name, email }) {
  // is_active only. A deactivated vendor is either retired or a merged duplicate;
  // matching it re-introduces the ambiguity a merge exists to remove. (Ed 2026-07-15.)
  if (email) {
    const { data } = await supabase.from('vendors').select('id, name, dba, email')
      .eq('management_company_id', BEDROCK_MGMT_CO_ID).neq('is_active', false).ilike('email', email.trim()).limit(2);
    if (data && data.length === 1) return { vendor: data[0], candidates: data, method: 'email' };
  }
  if (name) {
    const n = normName(name);
    const { data } = await supabase.from('vendors').select('id, name, dba, email')
      .eq('management_company_id', BEDROCK_MGMT_CO_ID).neq('is_active', false).limit(1000);
    const hits = (data || []).filter((v) => normName(v.name) === n || (v.dba && normName(v.dba) === n));
    if (hits.length === 1) return { vendor: hits[0], candidates: hits, method: 'name' };
    if (hits.length > 1) return { vendor: null, candidates: hits, method: 'name_ambiguous' };
    // loose contains match -> candidates only (operator picks)
    const loose = (data || []).filter((v) => normName(v.name).includes(n) || n.includes(normName(v.name))).slice(0, 8);
    return { vendor: null, candidates: loose, method: loose.length ? 'name_loose' : 'none' };
  }
  return { vendor: null, candidates: [], method: 'none' };
}

// Words that don't distinguish one community from another — dropped before the
// token-overlap match so "Canyon Gate Blvd" still resolves to "Canyon Gate at
// Cinco Ranch" (a human maps that instantly; the old substring match couldn't).
const COMMUNITY_STOP = new Set(['at', 'the', 'of', 'and', 'hoa', 'homeowners', 'homeowner', 'owners', 'association', 'assoc', 'community', 'communities', 'inc', 'llc', 'lp', 'blvd', 'street', 'drive', 'lane', 'road', 'avenue', 'court', 'circle', 'trail', 'estates', 'estate', 'section', 'phase']);
const communityTokens = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length > 2 && !COMMUNITY_STOP.has(w));
// Words that describe the WORK, not the place. In free prose (a staff email's subject and note) they are about the bill
// ("Monthly landscape maintenance invoice LOPF"), so they never count toward a token match there; otherwise any email
// about landscape maintenance names "Cinco Landscape Maintenance Association" as a strong signal and holds a plainly
// Lakes of Pine Forest bill as a conflict. A bill-to or service location is a name, so it keeps every word.
// (Ed 2026-12-04: Martha's forwarded High Tech Lawn invoices #34078/#34079 were held this way.)
const SERVICE_WORDS = new Set(['landscape', 'landscaping', 'maintenance', 'lawn', 'mowing', 'pool', 'service', 'services', 'management', 'irrigation', 'monthly', 'invoice', 'invoices', 'bill', 'utility', 'utilities', 'water', 'electric', 'security', 'patrol', 'janitorial', 'cleaning', 'repair', 'repairs', 'fwd', 'please', 'payment']);
const proseTokens = (s) => communityTokens(s).filter((w) => !SERVICE_WORDS.has(w));

// A utility "bill-to" is the account-holder association name FOLLOWED BY THE
// SERVICE ADDRESS: "WATERVIEW EST. OWNERS ASSOC. — 5100 WATERVIEW MEADOWS DR-IRR".
// Only the association name should drive community matching. The street address
// drags in tokens that belong to OTHER communities — here "MEADOWS" (from the
// service street "WATERVIEW MEADOWS DR") collided with "August Meadows", made the
// token match ambiguous, and stranded a plainly-Waterview MUD bill as
// no_community while its address-free siblings filed fine. Cut the hint at the
// service address before matching. (Ed 2026-09-03 — the recurring "Emma didn't
// process the MUD invoices" batch: the fee works; the FILING stranded here.)
function assocNameOnly(hint) {
  let s = String(hint || '');
  s = s.split(/\s+[—–-]\s+/)[0];                    // spaced dash: address trails it
  s = s.replace(/\b\d{3,6}\s+[A-Za-z].*$/, '');     // "5100 WATERVIEW MEADOWS DR ..."
  s = s.trim();
  return s || String(hint || '');                  // never empty the hint entirely
}

// prose: the hint is free text (an email subject or note), not a name; service words never match a community there.
async function resolveCommunity(hint, { prose = false } = {}) {
  if (!hint) return { community: null, candidates: [] };
  const toks = prose ? proseTokens : communityTokens;
  hint = assocNameOnly(hint);
  const { data } = await supabase.from('communities').select('id, name').limit(1000);
  const h = normName(hint);
  const exact = (data || []).filter((c) => normName(c.name) === h);
  if (exact.length === 1) return { community: exact[0], candidates: exact };
  const loose = (data || []).filter((c) => { const cn = normName(c.name); return cn && (h.includes(cn) || cn.includes(h)); }).slice(0, 8);
  if (loose.length === 1) return { community: loose[0], candidates: loose };
  // Try the alias registry (MUD / billing entity / DBA). "North Mission Glen
  // MUD" -> Eaglewood. (Ed 2026-07-16.)
  try {
    const { resolveCommunityByAlias } = require('../email/community_alias');
    const a = await resolveCommunityByAlias(hint);
    if (a && a.community_id) {
      const c = (data || []).find((x) => x.id === a.community_id);
      if (c) return { community: c, candidates: [c], via_alias: true, alias_gl_account_id: a.gl_account_id || null };
    }
  } catch (_) { /* alias table may not be applied yet — fall through */ }
  // Token-overlap: match on shared DISTINCTIVE words, and only when exactly one
  // community wins outright (a tie stays unresolved — never guess between two).
  // "Canyon Gate Blvd" shares {canyon, gate} with "Canyon Gate at Cinco Ranch"
  // and no other community, so it resolves; a bill for the wrong books is worse
  // than one held for review, so the bar is a unique, strict winner.
  const hToks = new Set(toks(hint));
  if (hToks.size) {
    const scored = (data || []).map((c) => {
      const shared = toks(c.name).filter((t) => hToks.has(t));
      return { c, shared: shared.length, distinctive: shared.some((t) => t.length >= 6) };
    }).filter((x) => x.shared >= 2 || (x.shared === 1 && x.distinctive));
    scored.sort((a, b) => b.shared - a.shared);
    if (scored.length === 1 || (scored.length > 1 && scored[0].shared > scored[1].shared)) {
      return { community: scored[0].c, candidates: [scored[0].c], method: 'tokens' };
    }
    if (scored.length > 1) return { community: null, candidates: scored.slice(0, 8).map((x) => x.c), method: 'tokens_ambiguous' };
  }
  return { community: null, candidates: loose };
}

// ---- commit: dedup + insert-or-hold-or-block --------------------------------
// Returns { outcome, invoice_id?, duplicate_of?, matches }
// Did staff explicitly ask, in the forwarding email, to add the ~$1 convenience
// fee? Requires an "add" instruction near a $1 / dollar / convenience-fee
// mention, so a passing reference (e.g. the vendor's own quoted email) doesn't
// trigger it. (Ed 2026-08-27)
function staffAsksForConvenienceFee(text) {
  const t = String(text || '').toLowerCase();
  if (!t) return false;
  return /\badd(?:ing|s|\s+the|\s+a|\s+in)?\b[^.\n]{0,40}(?:\$\s*1(?:\.00)?\b|\bone dollar\b|\ba dollar\b|\bthe dollar\b|convenience\s*fee)/.test(t);
}

// receivedAt: when the bill arrived (the email's received time, an exception's
// capture time); today when omitted. datesConfirmed: a person has looked at the
// bill and confirmed the dates as they stand, so the date check is not re-run.
async function commitInvoice({ extracted, vendorId, communityId, sha256, storagePath, intakeMethod, sourceRef, achHintText, staffNote, staffGl, staffGlSplit, reimbursementSource, extraNotes, forceReview, convenienceFeeHold, receivedAt, datesConfirmed }) {
  if (!vendorId || !communityId) return { outcome: 'needs_review', reason: 'missing vendor or community' };
  if (!extracted.total_cents || extracted.total_cents <= 0) return { outcome: 'needs_review', reason: 'no invoice total' };
  if (!extracted.invoice_date) return { outcome: 'needs_review', reason: 'no invoice date' };
  // ACCOUNTING OWNERSHIP (Ed 2026-10-11). A bill for an association whose books
  // trustEd does not keep (Eaglewood: Vantaca) is never loaded to Payables or
  // accrued. It goes back to a person with the reason; the staged document is kept.
  {
    const own = await require('../accounting/ownership').accountingStatusFor(supabase, communityId);
    if (!own.enabled) {
      console.warn('[ap intake] not loaded, accounting not in trustEd:', JSON.stringify({ communityId, code: own.code, invoice_number: extracted.invoice_number || null }));
      return { outcome: 'needs_review', reason: own.reason, financials_not_enabled: own.code };
    }
  }

  // DATE CHECK (Ed 2026-10-07). The reader returned 2024 for a MUD statement
  // that prints 08/14/26 (the only four-digit year on it was a "10/2024" form
  // revision stamp), and the bill loaded and posted as 2024. Implausible dates
  // never load silently and are never auto-corrected: the bill is held for a
  // person with the specific reason, and the reader's raw output stays on the
  // held record (extracted.raw_extracted). A reimbursement is exempt: it is
  // always forced to human review, and its date is the purchase receipt's.
  if (!datesConfirmed && !reimbursementSource) {
    const { checkInvoiceDates, dateCheckReason } = require('./date_check');
    const dc = checkInvoiceDates(extracted, receivedAt);
    if (!dc.ok) {
      extracted._date_check = dc;
      console.warn('[ap intake] date check held a bill:', JSON.stringify({ vendorId, communityId, invoice_number: extracted.invoice_number || null, problems: dc.problems.map((x) => x.code), received_on: dc.received_on }));
      return { outcome: 'needs_review', reason: dateCheckReason(dc), date_check: dc, raw_extracted: extracted.raw_extracted || null };
    }
  }

  // ACH auto-pay: an auto-drafted bill (bank draft / DO NOT PAY) is paid by the
  // bank, so Emma records it but keeps it OUT of the check run — otherwise it
  // gets a check AND the draft = double payment. Trigger on the vendor flag OR
  // the bill's own text (extractor's auto_draft, or the email/scan hint). When
  // the bill says so but the vendor isn't flagged yet, LEARN it onto the vendor.
  // Whether a bill is paid by auto-draft is the VENDOR's banking arrangement,
  // not something to read off an invoice. Almost every invoice OFFERS ACH /
  // e-check / card as ways to pay — that's a vendor asking to be paid, the
  // OPPOSITE of auto-draft. So the vendor flag is authoritative; invoice text
  // only escalates on UNAMBIGUOUS "this is auto-drafted, do not pay" language,
  // and it NEVER silently flips the vendor to auto-pay (that would suppress
  // every future check). (Ed 2026-08-12: Superior LawnCare offers ACH but is
  // paid by check — Emma wrongly marked it record-only and stopped the check.)
  const vres = await supabase.from('vendors').select('auto_pay_ach').eq('id', vendorId).maybeSingle();
  const vendorFlag = !vres.error && vres.data && vres.data.auto_pay_ach;
  const hay = `${extracted.terms || ''} ${(extracted.line_items || []).map((l) => l.description).join(' ')} ${achHintText || ''}`.toLowerCase();
  const textSaysAutoDraft = extracted.auto_draft === true
    || /\bdo\s*not\s*pay\b/.test(hay)
    || /\bauto[-\s]?draft(?:ed|s|ing)?\b/.test(hay)
    || /\bautomatic(?:ally)?\s+(?:draft|debit|withdraw)/.test(hay)
    || /\b(?:will\s+be|is|are|being)\s+(?:automatically\s+)?drafted\b/.test(hay)
    || /\bdrafted\s+from\s+your\s+(?:bank|account)\b/.test(hay);
  // An Amazon order is charged to the association's debit card when it ships: paid electronically, never a
  // check (Ed 2026-12-01), whatever the vendor's own flag says.
  const amazonCard = !reimbursementSource && !!(amazonDedupKeys(extracted).amazonOrderNumber || require('./marketplace').isAmazonVendorName(extracted.vendor_name));
  const isAch = !!(vendorFlag || textSaysAutoDraft || amazonCard);
  const achConfirmed = isAch ? textSaysAutoDraft : null;

  // Per-vendor convenience fee (MUD water districts: $1 per invoice). Applied to
  // `extracted` BEFORE dedup + coding so total, lines, and the accrual all carry
  // it. Two triggers: (1) the vendor is flagged MUD; (2) staff explicitly ask in
  // the forwarding email body to add the $1 — Emma reads it now, so a MUD bill
  // from a not-yet-flagged vendor still gets the fee when staff say to. (Ed
  // 2026-07-23, extended to read the staff email 2026-08-27.)
  let convenienceFeeCents = 0;
  let convenienceFeeSource = null;
  try {
    const { getVendorConvenienceFee, applyConvenienceFee } = require('./convenience_fee');
    const fee = await getVendorConvenienceFee(supabase, vendorId);
    let cents = fee.cents, label = fee.label, source = fee.cents > 0 ? 'vendor setting' : null;
    if (cents === 0 && staffAsksForConvenienceFee(staffNote)) {
      cents = 100; label = 'MUD convenience fee'; source = 'staff instruction in the email';
    }
    // Hold (Issue #14 recovery): the fee is NOT added until a statement or the
    // actual draft confirms it; the bill is forced to review with a note saying so.
    if (cents > 0 && convenienceFeeHold) {
      forceReview = true;
      extraNotes = `${extraNotes ? extraNotes + ' ' : ''}Convenience fee NOT applied: this vendor is set to $${(cents / 100).toFixed(2)} per bill, but the fee is unconfirmed for this bill. Confirm it against the statement or the actual draft before approval.`;
      convenienceFeeSource = 'held: unconfirmed';
    } else if (cents > 0) {
      applyConvenienceFee(extracted, { cents, label }, 'line_items');
      convenienceFeeCents = cents;
      convenienceFeeSource = source;
    }
  } catch (e) { console.warn('[ap intake] convenience fee skipped:', e.message); }

  const { verdict, matches } = await findDuplicates(supabase, {
    communityId, vendorId, invoiceNumber: extracted.invoice_number,
    totalCents: extracted.total_cents, invoiceDate: extracted.invoice_date, fileSha256: sha256,
    accountNumber: extracted.account_number || null,
    servicePeriodStart: extracted.service_period_start || null, servicePeriodEnd: extracted.service_period_end || null,
    // An Amazon order is compared against every bill of the community by its order number and items
    // subtotal: a revised invoice (address change, modified order) is held, never a new purchase.
    ...amazonDedupKeys(extracted),
  });

  if (verdict === 'certain') {
    return { outcome: 'blocked_duplicate', duplicate_of: matches[0].invoice.id, matches };
  }

  const suspected = verdict === 'suspected';

  // AI-CPA coding: suggest the expense account from vendor default -> history ->
  // budget fit -> description (Ed 2026-07-11). Non-fatal: an unclassified bill
  // still loads, just flagged for review.
  let coded = null;
  try {
    const { suggestClassification } = require('../accounting/gl_classifier');
    const codeDesc = (Array.isArray(extracted.line_items) ? extracted.line_items.map((l) => l.description).filter(Boolean).join('; ') : '') || extracted.vendor_name || null;
    // Pass the amount: it decides WHICH of this vendor's jobs the bill looks
    // like when they're coded to more than one account (see gl_classifier
    // branch 3 — the Swim Houston splash-pad scar).
    coded = await suggestClassification({ communityId, vendorId, description: codeDesc, totalCents: extracted.total_cents });
  } catch (e) { console.warn('[ap intake] auto-code failed:', e.message); }

  // STAFF DIRECTIVE beats the guess. If the Bedrock staffer who forwarded this
  // bill named the account ("code to 5125"), that's an instruction from a
  // colleague, not a suggestion — execute it. staffGl is pre-resolved to THIS
  // community's chart (autoIntake), so it can only ever be a real account. This
  // is the Water Logic #21245 fix: Celina wrote "code to 5125" and Emma still
  // guessed 5120. (Ed 2026-07-31.)
  let codingSignal = 'gl_classifier';
  if (staffGl && staffGl.account_id) {
    coded = { account_id: staffGl.account_id, confidence: 'high', needs_review: false,
      reason: `Staff-directed: code ${staffGl.account_number} ${staffGl.account_name}` };
    codingSignal = 'staff_directive';
  }

  // DEPOSIT invoices: a 50% / progress deposit buys NOTHING yet — it's a PREPAID
  // ASSET, not an expense. Code it to the community's Prepaid Vendor Deposits
  // account so it posts Dr Prepaid / Cr AP (-> Cr Cash on payment). On the
  // completion invoice, staff relieve the prepaid into the project. Held for a
  // human to confirm the treatment. (Ed 2026-08-12: AAA Awning #83793.)
  if (extracted.is_deposit_invoice && !(staffGl && staffGl.account_id)) {
    const { data: dep } = await supabase.from('chart_of_accounts')
      .select('id, account_number, account_name').eq('community_id', communityId).eq('is_active', true)
      .or('account_number.eq.1430,account_name.ilike.%vendor deposit%,account_name.ilike.%prepaid deposit%')
      .order('account_number').limit(1).maybeSingle();
    if (dep && dep.id) {
      const balTxt = extracted.remaining_balance_cents != null ? `$${(extracted.remaining_balance_cents / 100).toFixed(2)}` : '(TBD)';
      coded = { account_id: dep.id, confidence: 'high', needs_review: true,
        reason: `Deposit invoice — prepaid asset (${dep.account_number} ${dep.account_name}), not an expense. Balance ${balTxt} due on completion; reclass to the project then.` };
      codingSignal = 'deposit_prepaid';
    }
  }

  // A later NON-deposit bill from a vendor that has an OUTSTANDING deposit on
  // the books is likely the COMPLETION invoice — surface it so staff apply the
  // deposit (relieve the prepaid into the project) instead of paying full and
  // leaving the deposit stranded as an asset. (Ed 2026-08-12.)
  let openDeposit = null;
  if (!extracted.is_deposit_invoice && vendorId) {
    try {
      const { data: od } = await supabase.from('vendor_deposits')
        .select('id, deposit_invoice_id, deposit_amount_cents, project_description')
        .eq('community_id', communityId).eq('vendor_id', vendorId).eq('status', 'outstanding')
        .order('created_at', { ascending: false }).limit(1).maybeSingle();
      openDeposit = od || null;
    } catch (_) { /* subledger optional until migration 364 lands */ }
  }

  // Decide the approval route NOW and store it, so a manager's queue is a column
  // lookup. Recomputing this live costs ~564ms a bill, which is why nothing was
  // routing bills to managers at all. Non-fatal: a bill with no stored path is
  // treated as manager_review by the queue — unrouted must fail toward MORE
  // scrutiny, never less. (Ed 2026-07-15.)
  let pathRow = {};
  try {
    const { decideApprovalPath } = require('./decide_path');
    pathRow = await decideApprovalPath({
      vendorId, vendorName: extracted.vendor_name || null,
      communityId, totalCents: extracted.total_cents,
    });
  } catch (e) { console.warn('[ap intake] approval path failed:', e.message); }

  // Canonical document retention (library_documents 'vendor_invoice'), the same
  // for every door. Idempotent on the stored file; a failure never drops the
  // bill silently: it loads FLAGGED for review (needs_review, not on hold) with
  // the reason in its notes. (Issue #9.)
  let docResult;
  try {
    const { ensureInvoiceDocument } = require('./invoice_document');
    docResult = await ensureInvoiceDocument(supabase, {
      communityId, vendorName: extracted.vendor_name || null, invoiceNumber: extracted.invoice_number || null,
      invoiceDate: extracted.invoice_date || null, storagePath, sha256,
      filename: extracted._filename || null, sizeBytes: extracted._file_size,
    });
  } catch (e) { docResult = { ok: false, reason: `document index failed: ${e.message}` }; }
  if (!docResult.ok) console.warn('[ap intake] source document not indexed:', docResult.reason);
  if (docResult.ok) extracted.source_document_id = docResult.id; // the accrual JE carries it too

  const row = {
    ...pathRow,
    source_document_id: docResult.ok ? docResult.id : null,
    community_id: communityId, vendor_id: vendorId,
    vendor_invoice_number: extracted.invoice_number || null,
    invoice_date: extracted.invoice_date, due_date: extracted.due_date || null, terms: extracted.terms || null,
    subtotal_cents: extracted.subtotal_cents || 0, tax_cents: extracted.tax_cents || 0, total_cents: extracted.total_cents,
    account_number: extracted.account_number || null,
    service_period_start: extracted.service_period_start || null, service_period_end: extracted.service_period_end || null,
    status: suspected ? 'on_hold' : 'awaiting_approval',
    dedup_status: suspected ? 'suspected_duplicate' : 'unique',
    duplicate_of_invoice_id: suspected ? matches[0].invoice.id : null,
    intake_method: intakeMethod || 'manual_upload', intake_source_ref: sourceRef || null,
    source_storage_path: storagePath || null, source_filename: extracted._filename || null,
    file_sha256: sha256 || null,
    // Only name the column when it's a reimbursement, so a normal bill insert
    // never references a column migration 386 may not have added yet.
    ...(reimbursementSource ? { reimbursement_source: reimbursementSource } : {}),
    is_ach_autopay: isAch, ach_confirmed_by_invoice: achConfirmed,
    auto_coded: !!(coded && coded.account_id),
    auto_coding_confidence: (coded && ['high', 'medium', 'low'].includes(coded.confidence)) ? coded.confidence : 'low',
    auto_coding_signal: codingSignal,
    coded_gl_account_id: (coded && coded.account_id) || null,
    classification_reason: (coded && coded.reason) || null,
    // A bill from a vendor we just created is never "clean" — a never-seen payee
    // is the AP fraud surface, so force a human's eye before it can be released.
    needs_review: suspected || !(coded && coded.account_id) || !!(coded && coded.needs_review) || !!extracted._new_vendor || !!openDeposit || !!forceReview || !docResult.ok,
    notes: suspected
      ? `Emma: possible duplicate of AP ${matches[0].invoice.id} — ${matches[0].reason}. Held for review.`
      : extracted.is_deposit_invoice
        ? `Emma: DEPOSIT invoice (only the deposit is due now) — coded to Prepaid Vendor Deposits (asset), not an expense.${extracted.remaining_balance_cents != null ? ` Balance $${(extracted.remaining_balance_cents / 100).toFixed(2)} due on completion.` : ''} Reclass to the project when it completes. Loaded from ${intakeMethod || 'upload'}.`
        : (isAch
        ? (amazonCard && !textSaysAutoDraft
          ? `Emma: Amazon order, paid by the association's debit card (electronic). Record only, do NOT cut a check. Loaded from ${intakeMethod || 'upload'}.`
          : `Emma: paid by auto-draft — record only, do NOT cut a check.${vendorFlag ? ' Vendor is set to ACH auto-pay.' : ' Invoice states it is auto-drafted (do not pay).'} Loaded from ${intakeMethod || 'upload'}.`)
        : `Emma: loaded from ${intakeMethod || 'upload'}.`),
  };
  if (extraNotes) row.notes += ' ' + String(extraNotes).slice(0, 1500);
  // Amazon marketplace order: the order number is the bill's invoice number; the
  // third-party seller is kept here for reference (the vendor is Amazon).
  if (extracted.marketplace && extracted.marketplace.amazon_billed) row.notes += ' ' + require('./marketplace').marketplaceNote(extracted.marketplace);
  if (!docResult.ok) row.notes += ` Source document not indexed (${docResult.reason}); loaded and flagged for review.`;
  if (convenienceFeeCents > 0) {
    row.notes += ` Added $${(convenienceFeeCents / 100).toFixed(2)} MUD convenience fee (${convenienceFeeSource || 'vendor setting'}) — folded into the bill total, no separate line item.`;
  }
  if (openDeposit) {
    row.notes = `Emma: ⚠ APPLY DEPOSIT — an outstanding $${(openDeposit.deposit_amount_cents / 100).toFixed(2)} deposit is on the books for this vendor${openDeposit.project_description ? ` (${openDeposit.project_description})` : ''}. This looks like the completion invoice — relieve the prepaid and net the deposit before paying. ` + row.notes;
  }

  let { data, error } = await supabase.from('ap_invoices').insert(row).select('id').single();
  // Graceful degrade: if migration 267 (ACH columns) isn't applied yet, strip
  // those fields and load the invoice anyway — never regress the intake over a
  // pending migration. ACH flag simply isn't persisted until 267 lands.
  if (error && /ach_confirmed_by_invoice|is_ach_autopay|coded_gl_account_id|classification_reason|needs_review|account_number|service_period|column .* does not exist/i.test(String(error.message || ''))) {
    delete row.is_ach_autopay; delete row.ach_confirmed_by_invoice;
    delete row.coded_gl_account_id; delete row.classification_reason; delete row.needs_review;
    delete row.account_number; delete row.service_period_start; delete row.service_period_end;
    ({ data, error } = await supabase.from('ap_invoices').insert(row).select('id').single());
  }
  // the fee amount the total includes, as structured state (migration 608); never read back from the notes
  if (!error && data && convenienceFeeCents > 0) await require('./add_convenience_fee').recordFeeCents(supabase, data.id, convenienceFeeCents);
  if (error) {
    // The UNIQUE (community, vendor, invoice#) backstop fired — it IS a duplicate.
    if (String(error.message || '').toLowerCase().includes('duplicate') || error.code === '23505') {
      const { data: orig } = await supabase.from('ap_invoices').select('id')
        .eq('community_id', communityId).eq('vendor_id', vendorId).eq('vendor_invoice_number', extracted.invoice_number).maybeSingle();
      return { outcome: 'blocked_duplicate', duplicate_of: orig ? orig.id : null, matches };
    }
    throw error;
  }

  // Record a deposit into the prepaid subledger so the vendor's COMPLETION
  // invoice can be matched back to it (vendor + invoice + amount + project).
  // (Ed 2026-08-12: "record the vendor and invoice in the prepaid so Emma knows
  // to apply it when it comes in.")
  if (extracted.is_deposit_invoice && data && data.id) {
    try {
      await supabase.from('vendor_deposits').insert({
        community_id: communityId, vendor_id: vendorId, deposit_invoice_id: data.id,
        gl_account_id: (coded && coded.account_id) || null,
        project_description: extracted.community_hint || (extracted.line_items && extracted.line_items[0] && extracted.line_items[0].description) || null,
        deposit_amount_cents: extracted.total_cents || 0,
        remaining_balance_cents: extracted.remaining_balance_cents != null ? extracted.remaining_balance_cents : null,
        status: 'outstanding',
      });
    } catch (e) { console.warn('[ap intake] deposit subledger record skipped:', e.message); }
  }

  // Persist the invoice's OWN LINES and code each from its own words.
  //
  // The extractor has always read these correctly — five lines on Swim Houston
  // 7316, including a -$1,470 credit, summing exactly to the total — and intake
  // threw them away, coding the whole bill to one account by vendor history. The
  // GL saw one lump, the credit was invisible, and Ed was told to chase a credit
  // that was already applied on the bill. (Ed 2026-07-15: "can you look at
  // invoice to code properly. very sloppy.")
  let codedLines = [];
  try {
    // A staff SPLIT directive outranks both the extractor's lines and the
    // classifier. When Celina writes "$700.00 to 5130 / $485.22 to 5140" she has
    // already done the coding; Emma's only job is to execute it exactly.
    //
    // This is the Lake Pro #262093 miss (Ed 2026-08-18). The single-account
    // matcher returned 5130, the extractor's nine lines went in uncoded, and the
    // accrual fell back to putting the whole $1,185.22 in 5130. Celina's $485.22
    // for 5140 was simply lost. It is the second time a written directive was
    // ignored — see the Water Logic #21245 note in staff_directives.js — so it is
    // now covered by tests/test_staff_directives.js.
    //
    // The split must reconcile to the invoice total. If it does not, the staffer
    // and the bill disagree and NEITHER should be posted silently: fall through
    // to normal coding so a human sees it.
    const splitOk = staffGlSplit && Array.isArray(staffGlSplit.lines) && staffGlSplit.lines.length >= 2
      && extracted.total_cents != null && staffGlSplit.total_cents === Number(extracted.total_cents);
    if (staffGlSplit && !splitOk) {
      console.warn('[ap intake] staff split ignored — sums to ' +
        (staffGlSplit.total_cents / 100).toFixed(2) + ' but invoice total is ' +
        (Number(extracted.total_cents || 0) / 100).toFixed(2));
    }
    if (splitOk) {
      // The DESCRIPTION is what the money bought, because it is what the check
      // stub prints and what the payables queue shows the person approving the
      // payment. The account name is the best available answer for a directed
      // split. "Staff-directed" is provenance, so it belongs in notes, not in
      // the line an operator reads. (Ed 2026-08-18.)
      codedLines = staffGlSplit.lines.map((l, i) => ({
        line_number: i + 1,
        description: l.account_name,
        amount_cents: l.amount_cents,
        gl_account_id: l.account_id,
        reason: `Staff-directed: code ${l.account_number} ${l.account_name}`,
      }));
      const rows = codedLines.map((l) => ({
        invoice_id: data.id, line_number: l.line_number, description: l.description.slice(0, 500),
        amount_cents: l.amount_cents, gl_account_id: l.gl_account_id, notes: l.reason,
      }));
      const { error: lerr } = await supabase.from('ap_invoice_lines').insert(rows);
      if (lerr) { console.error('[ap intake] staff-split line insert failed:', lerr.message); codedLines = []; }
    } else if (staffGl && staffGl.account_id && Array.isArray(extracted.line_items) && extracted.line_items.length) {
      // A SINGLE-account staff directive ("code to 5900") codes EVERY line to that
      // account. Without this, the per-line classifier below re-coded each line on
      // its own and, once every line was coded, the accrual posted by those lines,
      // silently overriding the directive. It also accepts lines in cents
      // (amount_cents), which the classifier path dropped: the Issue #3
      // reimbursement payable landed with no line at all. (Ed 2026-09-28.)
      codedLines = staffDirectedLines(extracted.line_items, staffGl);
      if (codedLines.length) {
        const rows = codedLines.map((l) => ({
          invoice_id: data.id, line_number: l.line_number, description: l.description.slice(0, 500),
          amount_cents: l.amount_cents, gl_account_id: l.gl_account_id, notes: l.reason,
        }));
        const { error: lerr } = await supabase.from('ap_invoice_lines').insert(rows);
        if (lerr) { console.error('[ap intake] staff-directed line insert failed:', lerr.message); codedLines = []; }
      }
    } else if (Array.isArray(extracted.line_items) && extracted.line_items.length) {
      const { codeInvoiceLines } = require('./code_lines');
      codedLines = await codeInvoiceLines({
        lineItems: extracted.line_items, communityId, vendorId,
        vendorName: extracted.vendor_name || null,
      });
      if (codedLines.length) {
        const rows = codedLines.map((l) => ({
          invoice_id: data.id, line_number: l.line_number, description: l.description.slice(0, 500),
          amount_cents: l.amount_cents, gl_account_id: l.gl_account_id || null,
          notes: l.reason ? String(l.reason).slice(0, 500) : null,
        }));
        const { error: lerr } = await supabase.from('ap_invoice_lines').insert(rows);
        if (lerr) { console.error('[ap intake] line insert failed:', lerr.message); codedLines = []; }
      }
    }
  } catch (e) { console.error('[ap intake] line coding failed:', e.message); codedLines = []; }

  // A bill whose line items were not extracted (none, or lines that do not add up
  // to the bill) is flagged, never silently coded whole to one account. (Ed 2026-12-01.)
  const lineGap = lineDetailGap({ codedLines, totalCents: extracted.total_cents, taxCents: extracted.tax_cents || 0 });
  if (lineGap) {
    row.needs_review = true;
    row.notes += ` Line items not extracted: ${lineGap} Check the attached invoice and add its lines before approval.`;
    const { error: gerr } = await supabase.from('ap_invoices').update({ needs_review: true, notes: row.notes }).eq('id', data.id);
    if (gerr) console.warn('[ap intake] line-gap flag:', gerr.message);
  }

  // Auto-post the accrual to the GL (Dr coded expense / Cr A/P) so the bill hits
  // the books with no touch — the only human gate is check approval (Ed 2026-07-11).
  // Only for cleanly-loaded, coded invoices; suspected dups + uncoded ones wait.
  // A fully-coded multi-line bill posts SPLIT across its real accounts; anything
  // less falls back to the single-account accrual rather than posting a lie.
  const everyLineCoded = codedLines.length > 0 && codedLines.every((l) => l.gl_account_id);
  let accrualJeId = null;
  // Attorney invoices accrue here like every other bill, dated to the invoice (Ed 2026-10-12):
  // the liability belongs to the period the service was billed, whether or not homeowner
  // recovery has been approved. An approved bill-back later reclassifies the owner share
  // (Dr 1300 / Cr legal expense); the legal review never delays the accrual.
  if (!suspected && ((coded && coded.account_id) || everyLineCoded)) {
    accrualJeId = await postAccrualForInvoice({
      invoiceId: data.id, communityId, vendorId, codedAccountId: coded && coded.account_id,
      glLines: everyLineCoded ? codedLines.map((l) => ({ accountId: l.gl_account_id, cents: l.amount_cents, memo: l.description })) : null,
      // The header tax, so a taxed bill's lines reconcile to its total. Without it the split accrual
      // refused every taxed bill at intake: no journal entry, and it could not be approved.
      totalCents: extracted.total_cents, taxCents: extracted.tax_cents || 0, invoiceDate: extracted.invoice_date,
      vendorInvoiceNumber: extracted.invoice_number, vendorName: extracted.vendor_name,
      sourceDocumentId: extracted.source_document_id || null, sourceDocumentPath: storagePath || null,
      classificationReason: everyLineCoded ? lineClassificationReason(codedLines) : ((coded && coded.reason) || null),
    });
  }

  // On a SPLIT bill the invoice-level coded_gl_account_id is a display fallback,
  // not the truth — the truth is the lines. Point it at the biggest charge so the
  // list/detail show something honest rather than whatever the vendor-level guess
  // was, and flag review if any line needs it.
  // Line-level review can ADD review but never ERASE a header-level hold (a new
  // payee, forceReview, a suspected duplicate, an open deposit, ...). The value
  // written here is the value returned, so the two can never disagree.
  // (ChatGPT review of 4802839b, Issue #3.)
  let finalNeedsReview = !!row.needs_review;
  if (everyLineCoded) {
    const biggest = codedLines.filter((l) => l.amount_cents > 0).sort((a, b) => b.amount_cents - a.amount_cents)[0];
    if (biggest) {
      const merged = mergedNeedsReview(row.needs_review, codedLines);
      const { error: uerr } = await supabase.from('ap_invoices').update({
        coded_gl_account_id: biggest.gl_account_id,
        auto_coded: true,
        needs_review: merged,
        classification_reason: lineClassificationReason(codedLines),
      }).eq('id', data.id);
      if (uerr) console.warn('[ap intake] split display-account update:', uerr.message);
      else finalNeedsReview = merged;
    }
  }
  const result = { outcome: suspected ? 'held_suspected_duplicate' : 'loaded', invoice_id: data.id, status: row.status, needs_review: finalNeedsReview, posting_journal_entry_id: accrualJeId, duplicate_of: suspected ? matches[0].invoice.id : null, matches, lines: codedLines.length };
  // Amanda manager wake (Issue #27 Phase 1): one de-duplicated insert, AFTER the
  // bill is fully loaded. Never throws and never changes this result.
  await emitWake(supabase, { kind: 'ap_invoice', sourceTable: 'ap_invoices', sourceId: data.id, communityId, wakeReason: result.outcome,
    state: { outcome: result.outcome, status: result.status, needs_review: result.needs_review } });
  // Attorney invoice: Emma hands it to the legal team (Emma -> Amanda -> Kat),
  // in the background. Never delays or fails the bill load; never posts.
  if (!suspected) {
    try {
      const { data: v } = await supabase.from('vendors').select('is_legal_counsel').eq('id', vendorId).maybeSingle();
      if (v && v.is_legal_counsel) {
        await emitWake(supabase, { kind: 'legal_invoice', sourceTable: 'ap_invoices', sourceId: data.id, communityId, wakeReason: 'attorney invoice loaded', state: { loaded: true } });
        require('../legal/team').triggerFromIntake(supabase, data.id);
      }
    } catch (e) { console.warn('[ap intake] legal team hand-off skipped:', e.message); }
  }
  return result;
}

// Post the AP accrual (Dr coded expense / Cr Accounts Payable). Heavily guarded
// + non-fatal: a missing precondition (no coding, no AP account, no open period
// for the invoice date — e.g. a community not yet GL-live) just leaves the
// invoice unposted for review; it never breaks intake or posts a bad entry.
// Posts the accrual. Two shapes:
//   * codedAccountId + totalCents         — the whole bill on one account
//   * glLines: [{accountId, cents, memo}] — the bill SPLIT across accounts, which
//     is what a real invoice usually is. Positive cents debit the expense;
//     NEGATIVE cents (a credit line on the bill) credit it. The AP leg is always
//     the NET — what we actually owe. (Ed 2026-07-15, Swim Houston 7316: four
//     expense accounts and a -$1,470 credit on one bill.)
// An attorney line that names an owner or a property ("Keller, Jerry G. - 19711 Bluff Canyon
// Way - ...") may be recoverable from that owner (the legal review decides; it never delays the accrual).
const LEGAL_OWNER_LINE = /\d{2,6}\s+[A-Za-z][A-Za-z .'-]{1,40}\s(?:st|street|dr|drive|ln|lane|ct|court|way|rd|road|blvd|ave|avenue|cir|circle|pl|place|trl|trail|pkwy|loop|cv|cove|ter|terrace)\b/i;
function legalLinesNameAnOwner(lines) {
  return (lines || []).some((l) => !/general matters?/i.test(String(l.description || '')) && LEGAL_OWNER_LINE.test(String(l.description || '')));
}

// Kat's backstop (run from her daily tick, every community): post the ordinary accrual
// (Dr coded expense / Cr AP, dated to the invoice) for any attorney invoice left without one,
// e.g. one loaded before intake stopped holding legal accruals.
// Same poster and the same checks as intake; never for a voided, paid or suspected-
// duplicate bill, an uncoded one, or one with an approved legal review (that approval
// posts its own accrual).
async function accrueHeldLegalInvoices({ today = new Date(), logger = console, post = true } = {}) {
  const { data: vendors, error: ve } = await supabase.from('vendors').select('id').eq('is_legal_counsel', true).limit(500);
  if (ve) throw ve;
  const ids = (vendors || []).map((v) => v.id);
  if (!ids.length) return [];
  const { data: held, error } = await supabase.from('ap_invoices').select('id, community_id, vendor_id, vendor_invoice_number, invoice_date, total_cents, tax_cents, status, dedup_status, voided_at, source_storage_path, vendors(name)')
    .in('vendor_id', ids).is('posting_journal_entry_id', null).is('voided_at', null).limit(500);
  if (error) throw error;
  const out = [];
  const disabled = await require('../accounting/ownership').financialsDisabledIds(supabase, today);
  for (const inv of held || []) {
    if (['paid', 'voided'].includes(inv.status) || inv.dedup_status === 'suspected_duplicate' || disabled.has(inv.community_id)) continue;
    try {
      const { data: rv } = await supabase.from('legal_invoice_reviews').select('status').eq('ap_invoice_id', inv.id).maybeSingle();
      if (rv && rv.status === 'approved') { out.push({ invoice_id: inv.id, skipped: 'approved review posts its own accrual' }); continue; }
      const { data: lines, error: le } = await supabase.from('ap_invoice_lines').select('gl_account_id, amount_cents, description').eq('invoice_id', inv.id);
      if (le) throw le;
      if (!lines || !lines.length || lines.some((l) => !l.gl_account_id)) { out.push({ invoice_id: inv.id, skipped: 'not every line is coded' }); continue; }
      if (!post) { out.push({ invoice_id: inv.id, community_id: inv.community_id, would_accrue_cents: Number(inv.total_cents), invoice: inv.vendor_invoice_number, listed_only: true }); continue; }
      const je = await postAccrualForInvoice({ invoiceId: inv.id, communityId: inv.community_id, vendorId: inv.vendor_id,
        glLines: lines.map((l) => ({ accountId: l.gl_account_id, cents: Number(l.amount_cents), memo: l.description })), totalCents: Number(inv.total_cents), taxCents: Number(inv.tax_cents || 0),
        invoiceDate: inv.invoice_date, vendorInvoiceNumber: inv.vendor_invoice_number, vendorName: inv.vendors && inv.vendors.name, sourceDocumentPath: inv.source_storage_path || null,
        classificationReason: 'Attorney invoice: accrued in its period while the bill-back review is open (any approved owner share is reclassified to 1300 later).' });
      out.push({ invoice_id: inv.id, accrued: je || null });
      if (!je) logger.warn(`[kat] held attorney invoice ${inv.id} could not be accrued (see AP intake log)`);
    } catch (e) { logger.error(`[kat] held attorney invoice ${inv.id}: ${e.message}`); out.push({ invoice_id: inv.id, error: e.message }); }
  }
  return out;
}

// a.invoiceSet: fields of the bill the accrual sets in its own transaction (gl_post_entry ap.updates), e.g. a
// re-coded bill's status kept across the reversal (lib/accounting/correct_entry.js keptInvoiceState).
const invoiceSetOf = (a) => (a && a.invoiceId && a.invoiceSet && Object.keys(a.invoiceSet).length
  ? { ap: { updates: [{ table: 'ap_invoices', id: a.invoiceId, set: a.invoiceSet }] } } : {});

async function postAccrualForInvoice(a) {
  try {
    const gl = (Array.isArray(a.glLines) ? a.glLines : []).filter((l) => l && l.accountId && Number.isFinite(l.cents) && l.cents !== 0);
    if (gl.length) return await postSplitAccrual(a, gl);
    if (!a.codedAccountId || !a.totalCents || a.totalCents <= 0 || !/^\d{4}-\d{2}-\d{2}/.test(String(a.invoiceDate || ''))) return null;
    let ap = null;
    for (const num of ['20100', '2000']) {
      const { data } = await supabase.from('chart_of_accounts').select('id').eq('community_id', a.communityId).eq('account_number', num).eq('is_active', true).maybeSingle();
      if (data) { ap = data; break; }
    }
    if (!ap) { const { data } = await supabase.from('chart_of_accounts').select('id').eq('community_id', a.communityId).ilike('account_name', '%accounts payable%').eq('is_active', true).limit(1).maybeSingle(); ap = data; }
    if (!ap) { console.warn('[ap intake] no A/P account for community — accrual skipped'); return null; }
    const glDate = await cutoverPostingDate(a);   // pre-cutover: review, never auto-post
    if (!glDate) return null;
    const { postJournalEntry } = require('../accounting/posting');
    const je = await postJournalEntry({
      community_id: a.communityId, posting_date: glDate,
      description: `AP invoice ${a.vendorInvoiceNumber || ''} — ${a.vendorName || 'vendor'}${cutoverNote(a, glDate)}`.trim(),
      source_module: 'ap_invoice', source_reference: a.invoiceId, ap_posting: true, ap_invoice_id: a.invoiceId, ap_link_posting: true, ...invoiceSetOf(a),
      lines: [
        { account_id: a.codedAccountId, debit_cents: a.totalCents, credit_cents: 0, memo: `Invoice ${a.vendorInvoiceNumber || ''}`.trim(), vendor_id: a.vendorId },
        { account_id: ap.id, debit_cents: 0, credit_cents: a.totalCents, memo: `AP — ${a.vendorName || 'vendor'}`.trim(), vendor_id: a.vendorId },
      ],
    });
    try { await supabase.from('journal_entries').update({ source_document_id: a.sourceDocumentId || null, source_document_path: a.sourceDocumentPath || null, classification_reason: a.classificationReason || null }).eq('id', je.entry.id); } catch (_) { /* Phase 1 doc-link cols */ }
    await supabase.from('ap_invoices').update({ posting_journal_entry_id: je.entry.id }).eq('id', a.invoiceId);
    return je.entry.id;
  } catch (e) { console.warn('[ap intake] accrual post skipped:', e.message); return null; }
}

// The split-accrual path. Same A/P account resolution as the single-account
// path — deliberately shared, so the two can't drift on which account is A/P.
async function postSplitAccrual(a, gl) {
  if (!/^\d{4}-\d{2}-\d{2}/.test(String(a.invoiceDate || ''))) return null;
  const net = gl.reduce((n, l) => n + l.cents, 0);
  if (net <= 0) { console.warn('[ap intake] split accrual net <= 0 — skipped'); return null; }
  // The line amounts are the pre-tax SUBTOTAL — the extractor itemizes the
  // subtotal and parks sales tax (and non-itemized fees) at the header. So the
  // lines must equal (total - tax); if they don't, something was mis-extracted
  // and we must NOT post a plausible-looking wrong entry to the books. (Before
  // the tax was subtracted here, this refused every tax-bearing bill and left it
  // unposted on any line re-code or split — same tax-balance scar as
  // createInvoice, Ed 2026-08-10.) Utility bills (NRG, Gexa) itemize their taxes as lines, so lines
  // that already equal the total reconcile too (Ed 2026-11-04).
  const taxCents = Number.isFinite(a.taxCents) ? a.taxCents : 0;
  const creditTotal = Number.isFinite(a.totalCents) ? a.totalCents : net;
  const expectedNet = creditTotal - taxCents;
  if (Number.isFinite(a.totalCents) && Math.abs(net - expectedNet) > 1 && Math.abs(net - creditTotal) > 1) {
    console.error(`[ap intake] line sum ${net} != invoice subtotal ${expectedNet} (total ${a.totalCents} - tax ${taxCents}) — refusing to post a split accrual`);
    return null;
  }
  const ap = await findApAccount(a.communityId);
  if (!ap) { console.warn('[ap intake] no A/P account for community — accrual skipped'); return null; }
  const { postJournalEntry } = require('../accounting/posting');
  const lines = gl.map((l) => ({
    account_id: l.accountId,
    debit_cents: l.cents > 0 ? l.cents : 0,
    credit_cents: l.cents < 0 ? -l.cents : 0,   // a credit line on the bill credits the expense
    memo: (l.memo || `Invoice ${a.vendorInvoiceNumber || ''}`).slice(0, 200).trim(),
    vendor_id: a.vendorId,
  }));
  // Fold the header tax (total - net) into the largest expense debit so the JE
  // balances to the invoice TOTAL. Sales tax on a vendor service is part of that
  // expense for the association. Same reconciliation as createInvoice.
  const recon = creditTotal - net;
  if (recon !== 0) {
    let bi = -1;
    for (let i = 0; i < lines.length; i++) { if (lines[i].debit_cents > 0 && (bi < 0 || lines[i].debit_cents > lines[bi].debit_cents)) bi = i; }
    if (bi >= 0) lines[bi].debit_cents += recon;
  }
  lines.push({ account_id: ap.id, debit_cents: 0, credit_cents: creditTotal, memo: `AP — ${a.vendorName || 'vendor'}`.trim(), vendor_id: a.vendorId });
  const glDate = await cutoverPostingDate(a);   // pre-cutover: review, never auto-post
  if (!glDate) return null;
  const je = await postJournalEntry({
    community_id: a.communityId, posting_date: glDate,
    description: `AP invoice ${a.vendorInvoiceNumber || ''} — ${a.vendorName || 'vendor'}${cutoverNote(a, glDate)}`.trim(),
    source_module: 'ap_invoice', source_reference: a.invoiceId, lines, ap_posting: true, ap_invoice_id: a.invoiceId, ap_link_posting: true, ...invoiceSetOf(a),
  });
  try { await supabase.from('journal_entries').update({ source_document_id: a.sourceDocumentId || null, source_document_path: a.sourceDocumentPath || null, classification_reason: a.classificationReason || null }).eq('id', je.entry.id); } catch (_) { /* Phase 1 doc-link cols */ }
  await supabase.from('ap_invoices').update({ posting_journal_entry_id: je.entry.id }).eq('id', a.invoiceId);
  return je.entry.id;
}

// Pre-cutover AP invoice (dated before the community's gl_cutover_date): never
// auto-posted, not even at cutover. It may already be in the converted books;
// it waits in cutover_review = 'PENDING' for a person (lib/ap/cutover_review.js).
const cutoverNote = (a, glDate) => (glDate !== String(a.invoiceDate).slice(0, 10)
  ? ` (invoice dated ${String(a.invoiceDate).slice(0, 10)}; reviewed not in converted books; posted at GL cutover)` : '');

// Returns the GL date to post at, or null to hold. A reviewer's decision stands:
// NOT_IN_CONVERTED_BOOKS posts at the cutover date; ALREADY_IN_CONVERTED_BOOKS /
// NEEDS_REVIEW never post; an undecided invoice is parked as PENDING.
async function cutoverPostingDate(a) {
  const { preCutoverHold, markPendingReview } = require('./cutover_review');
  const invoiceDate = String(a.invoiceDate).slice(0, 10);
  const { hold, cutover } = await preCutoverHold(supabase, a.communityId, invoiceDate);
  if (!hold) return invoiceDate;
  const { data: inv, error } = await supabase.from('ap_invoices').select('cutover_review').eq('id', a.invoiceId).maybeSingle();
  if (error) throw error;
  const decision = inv && inv.cutover_review;
  if (decision === 'NOT_IN_CONVERTED_BOOKS') return cutover;
  if (!decision || decision === 'PENDING') await markPendingReview(supabase, a.invoiceId, cutover, invoiceDate);
  return null;
}

async function findApAccount(communityId) {
  for (const num of ['20100', '2000']) {
    const { data } = await supabase.from('chart_of_accounts').select('id').eq('community_id', communityId).eq('account_number', num).eq('is_active', true).maybeSingle();
    if (data) return data;
  }
  const { data } = await supabase.from('chart_of_accounts').select('id').eq('community_id', communityId).ilike('account_name', '%accounts payable%').eq('is_active', true).limit(1).maybeSingle();
  return data || null;
}

// PURE: why a bill's line detail is incomplete, or null when its lines account for it.
// Lines are the pre-tax subtotal (tax stays on the header); lines that already
// include the tax (utility bills) reconcile too. Same tolerance as postSplitAccrual.
function lineDetailGap({ codedLines = [], totalCents, taxCents = 0 } = {}) {
  if (!codedLines.length) return 'the invoice was loaded with no line items.';
  const total = Number(totalCents);
  if (!Number.isFinite(total)) return null;
  const net = codedLines.reduce((n, l) => n + Number(l.amount_cents || 0), 0);
  const tax = Number(taxCents) || 0;
  if (Math.abs(net - (total - tax)) <= 1 || Math.abs(net - total) <= 1) return null;
  return `the lines add up to $${(net / 100).toFixed(2)}, not the bill's $${((total - tax) / 100).toFixed(2)} before tax ($${(total / 100).toFixed(2)} total).`;
}

// Header review is sticky: lines may raise it, never clear it.
function mergedNeedsReview(headerNeedsReview, codedLines = []) {
  return !!headerNeedsReview || codedLines.some((l) => !!l.needs_review);
}

// Who made the coding decision, for the invoice + JE provenance.
function lineClassificationReason(codedLines = []) {
  const accts = new Set(codedLines.map((l) => l.gl_account_id));
  const staff = codedLines.length && codedLines.every((l) => /^Staff-directed:/.test(String(l.reason || '')));
  if (staff) return `${codedLines[0].reason}: all ${codedLines.length} line(s) coded per the staff instruction.`;
  return `Coded line by line from the invoice: ${codedLines.length} line(s) across ${accts.size} account(s).`;
}

// Lines for a bill a staffer directed to ONE account: every line on that account.
// Accepts extractor lines (amount in dollars) or reimbursement lines (amount_cents).
function staffDirectedLines(lineItems, staffGl) {
  if (!staffGl || !staffGl.account_id || !Array.isArray(lineItems)) return [];
  return lineItems.map((l, i) => {
    const cents = l.amount_cents != null ? Math.round(Number(l.amount_cents)) : Math.round(Number(l.amount) * 100);
    return {
      line_number: i + 1, description: String(l.description || 'Line item').trim() || 'Line item', amount_cents: cents,
      gl_account_id: staffGl.account_id, reason: `Staff-directed: code ${staffGl.account_number} ${staffGl.account_name}`,
    };
  }).filter((l) => Number.isFinite(l.amount_cents) && l.amount_cents !== 0)
    .map((l, i) => ({ ...l, line_number: i + 1 }));
}

// ---- autoIntake: non-interactive channels (email, mail scan) ----------------
// Stage -> resolve -> commit in one shot. Returns the commit outcome, or
// needs_review when the vendor/community/total/date can't be resolved without a
// human. Best-effort: callers should never let this throw into their own flow.
// Find-or-create a REIMBURSEMENT PAYEE — a board/committee member being paid
// back. Matched on name AND kind='reimbursement' so it never collides with a
// real vendor, and flagged out of the vendor directory and 1099s. Canonical
// copy; api/ap.js imports this one so the two channels can't create different
// payees for the same person.
async function findOrCreateReimbursementPayee({ name, contact_id, email }, client = supabase) {
  if (!name || !String(name).trim()) return null;
  const clean = String(name).trim();
  const { data: existing } = await client.from('vendors')
    .select('*')
    .eq('management_company_id', BEDROCK_MGMT_CO_ID)
    .eq('kind', 'reimbursement')
    .ilike('name', clean)
    .maybeSingle();
  if (existing) return { payee: existing, created: false };
  // A REIMBURSEMENT PAYEE (kind='reimbursement'), never a trade vendor: kept out
  // of the vendor directory, pricing and 1099s. Every payable it receives lands
  // awaiting_approval with needs_review, and the caller notes that it was created.
  const { data: created, error } = await client.from('vendors').insert({
    management_company_id: BEDROCK_MGMT_CO_ID,
    name: clean, payee_name: clean, kind: 'reimbursement',
    reimbursee_contact_id: contact_id || null,
    is_active: true, is_1099_vendor: false, category: 'Reimbursement', payment_terms_days: 0,
    account_manager_email: email || null,
  }).select('*').single();
  if (error) { console.warn('[ap intake] reimbursement payee create failed:', error.message); return null; }
  return { payee: created, created: true };
}

// Is this email asking to REIMBURSE a board/committee member for an out-of-
// pocket association expense, rather than pay a vendor bill? Two shapes:
//   1. the member emails directly ("I paid ... please reimburse me"), and their
//      address matches a board_members row, or
//   2. staff forward it ("Emma please reimburse Jane at Waterview for this").
// Gated hard: an AI parse only runs when reimbursement language is present OR
// the sender is a known board member, so ordinary vendor bills skip it entirely.
async function detectReimbursementIntent({ text, senderEmail }) {
  const t = String(text || '');
  const hasLang = /reimburs|out[\s-]?of[\s-]?pocket|paid (for|on behalf|out of)|pay (me|him|her|them|.{1,25}?) back|expense report|i (paid|purchased|bought)|my receipt|receipt for/i.test(t);
  const sender = String(senderEmail || '').trim().toLowerCase();
  let boardMember = null;
  if (sender && !/@bedrocktx\.com$/i.test(sender)) {
    const { data } = await supabase.from('board_members')
      .select('name, community_id, community_name')
      .eq('management_company_id', BEDROCK_MGMT_CO_ID).neq('is_active', false)
      .ilike('email', sender).limit(3);
    if (data && data.length) boardMember = data;
  }
  if (!hasLang && !boardMember) return { is_reimbursement: false };

  let parsed = {};
  try {
    const Anthropic = require('../../lib/ai/anthropic');
    const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
    const c = await anthropic.messages.create({
      model: aiRoute('ap.reimbursement_intent'), max_tokens: 300,
      messages: [{ role: 'user', content: `This email reached an HOA management company's AP assistant with a receipt attached. Decide whether it is asking to REIMBURSE a board or committee member for an out-of-pocket association expense (NOT a normal vendor bill). Return ONLY JSON, no prose:\n{"is_reimbursement": true|false, "reimbursee_name": "the person to be paid back, or null", "community_hint": "the association/community named, or null"}\n\nEmail:\n${t.slice(0, 2000)}` }],
    });
    const raw = (c.content && c.content[0] && c.content[0].text) || '{}';
    parsed = JSON.parse(raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim());
  } catch (e) { console.warn('[ap intake] reimbursement parse failed:', e.message); }

  const isReimb = parsed.is_reimbursement === true || (!!boardMember && hasLang);
  if (!isReimb) return { is_reimbursement: false };
  const reimbursee_name = (parsed.reimbursee_name && String(parsed.reimbursee_name).trim())
    || (boardMember && boardMember[0].name) || null;
  const community_hint = (parsed.community_hint && String(parsed.community_hint).trim())
    || (boardMember && boardMember.length === 1 && boardMember[0].community_name) || null;
  return { is_reimbursement: true, reimbursee_name, community_hint, board_member: boardMember, from_board_member: !!boardMember };
}

// The upload screen's picked community vs the bill's own bill-to (pure; tested
// in tests/test_ap_upload_intake.js). The PDF wins only when it agrees.
function applyPickedCommunity(cid, cidSource, pickedCommunityId) {
  if (!pickedCommunityId) return { cid, cidSource, mismatch: false };
  if (cid && cid !== pickedCommunityId) return { cid, cidSource, mismatch: true };
  return { cid: pickedCommunityId, cidSource: cid ? cidSource : 'staff_picked', mismatch: false };
}

// ---- Association evidence (Ed 2026-10-12) ------------------------------------
// Which association a bill belongs to is decided from ALL the evidence together,
// never from one extracted name. The scar: Amazon order 112-5969175-5104221 was a
// Canyon Gate purchase (shipped to the Canyon Gate clubhouse, paid from Canyon
// Gate's NewFirst 5313, emailed by Canyon Gate's manager with "Canyon Gate" in the
// subject) but posted to Waterview because the receipt's only association text was
// "Placed by Waterview Estates Owners", the Amazon Business ORDERING PROFILE, and
// the bill's own text outranked everything else.
//   strong   bill-to, service location / ship-to, the document's association text,
//            the paying bank account, a picked community (upload screen), a staff
//            directive or named community, the sender's community-owned domain
//   weak     the email-level AI guess and a caller hint (batch inheritance risk:
//            the NRG scar, 2026-07-28); they never override a strong signal
//   ignored  an ordering account / buyer profile ("Placed by ..."): recorded,
//            never decisive
// One community among the strong signals -> selected, with the basis recorded.
// Strong signals that disagree -> held for a person (never silently picked).
const ORDERING_TEXT = /^\s*(placed by|ordered by|order placed by|buyer|purchaser|account( name| holder)?|on behalf of)\b/i;
function isOrderingProfile(text, orderedBy) {
  const t = String(text || '').trim();
  if (!t) return false;
  if (ORDERING_TEXT.test(t)) return true;
  const o = normName(orderedBy || '');
  const n = normName(t);
  return !!(o && n && (n === o || n.includes(o) || o.includes(n)));
}
async function associationEvidence({ extracted = {}, pickedCommunityId = null, directives = { applies: false }, staffSenderEmail = '', emailSubject = '', staffNote = '', communityId = null, communityHint = null }, deps = {}) {
  const resolve = deps.resolveCommunity || resolveCommunity;
  const byDomain = deps.resolveCommunityByEmailDomain || ((e) => require('./community_domain').resolveCommunityByEmailDomain(e));
  const items = [];
  const add = (kind, strength, community, detail) => items.push({ kind, strength, community_id: community ? community.id : null, community_name: community ? community.name : null, detail: detail ? String(detail).slice(0, 200) : null });
  const docFields = [['bill_to', extracted.bill_to], ['service_location', extracted.service_location], ['document', extracted.community_hint]];
  const seenText = new Set();
  for (const [kind, text] of docFields) {
    const t = String(text || '').trim();
    if (!t || seenText.has(normName(t))) continue;
    seenText.add(normName(t));
    if (isOrderingProfile(t, extracted.ordered_by)) { const rc = await resolve(t.replace(ORDERING_TEXT, '')); add('ordering_profile', 'ignored', rc.community, t); continue; }
    const rc = await resolve(t);
    if (rc.community) add(kind, 'strong', rc.community, t);
  }
  if (extracted.ordered_by && !seenText.has(normName(extracted.ordered_by))) { const rc = await resolve(extracted.ordered_by); add('ordering_profile', 'ignored', rc.community, extracted.ordered_by); }
  if (pickedCommunityId) add('picked', 'strong', deps.communityById ? deps.communityById(pickedCommunityId) : await communityById(pickedCommunityId), 'picked on the upload screen');
  if (directives && directives.applies && directives.community) add('staff_directive', 'strong', directives.community, 'staff instruction in the email');
  if (/@bedrocktx\.com$/i.test(String(staffSenderEmail || '').trim())) {
    const envelope = `${emailSubject || ''}\n${staffNote || ''}`.trim();
    if (envelope) { try { const sc = await resolve(envelope, { prose: true }); if (sc.community) add('staff_named', 'strong', sc.community, 'named by a Bedrock staffer in the email'); } catch (_) { /* best effort */ } }
  }
  if (staffSenderEmail) {
    try { const dc = await byDomain(staffSenderEmail); if (dc) add('sender_domain', 'strong', deps.communityById ? deps.communityById(dc) : await communityById(dc), staffSenderEmail); }
    catch (e) { console.warn('[ap intake] domain community resolve skipped:', e.message); }
  }
  // The paying bank account (Ed 2026-10-22). Last four digits are not unique across the
  // portfolio, so they never pick a community on their own: they CONFIRM a community the
  // other strong evidence already names (strong), and alone they are only a weak hint. A
  // former client's account (archived, terminated, past its last day) never matches: only
  // active accounts of communities Bedrock manages are candidates.
  const digits = String(extracted.payment_account_last4 || '').replace(/\D/g, '');
  if (digits.length >= 3) {
    let accts = deps.bankAccounts;
    if (!accts) {
      const { data, error } = await supabase.from('bank_accounts').select('community_id, account_last4, account_nickname, is_active, communities(name, management_status, management_end_date)').eq('management_company_id', BEDROCK_MGMT_CO_ID).eq('is_active', true).limit(1000);
      if (error) throw error;
      accts = data || [];
    }
    const { isOperational } = require('../community/lifecycle');
    const matches = accts.filter((a) => a.is_active !== false && a.account_last4 && String(a.account_last4).replace(/\D/g, '').endsWith(digits));
    const former = matches.filter((a) => a.communities && !isOperational(a.communities));
    for (const a of former) add('payment_account', 'ignored', { id: a.community_id, name: a.communities.name || null }, `${a.account_nickname || 'bank account'} ending ${digits} belongs to a former client`);
    const hits = matches.filter((a) => !former.includes(a));
    const named = new Set(items.filter((i) => i.strength === 'strong' && i.community_id).map((i) => i.community_id));
    const confirming = hits.filter((a) => named.has(a.community_id));
    const label = (a) => `${a.account_nickname || 'bank account'} ending ${digits}`;
    const byId = async (id) => (deps.communityById ? deps.communityById(id) : await communityById(id));
    if (confirming.length && new Set(confirming.map((a) => a.community_id)).size === 1) {
      add('payment_account', 'strong', await byId(confirming[0].community_id), label(confirming[0]));
    } else {
      const comms = [...new Set(hits.map((a) => a.community_id))];
      if (comms.length === 1) add('payment_account', 'weak', await byId(comms[0]), `${label(hits[0])} (last four only, not decisive)`);
    }
  }
  if (communityId) add('email_level', 'weak', deps.communityById ? deps.communityById(communityId) : await communityById(communityId), 'email-level association (AI triage)');
  if (communityHint) { const c = await resolve(communityHint); if (c.community) add('hint', 'weak', c.community, communityHint); }
  return items;
}
async function communityById(id) {
  if (!id) return null;
  const { data, error } = await supabase.from('communities').select('id, name').eq('id', id).maybeSingle();
  if (error) throw error;
  return data || { id, name: null };
}
// Pure. Precedence names the source that downstream guards understand.
const SOURCE_OF = { picked: 'staff_picked', staff_directive: 'directive', bill_to: 'pdf', service_location: 'pdf', document: 'pdf', payment_account: 'payment_account', staff_named: 'staff_named', sender_domain: 'domain', email_level: 'email', hint: 'hint' };
const PRECEDENCE = ['picked', 'staff_directive', 'bill_to', 'service_location', 'document', 'payment_account', 'staff_named', 'sender_domain', 'email_level', 'hint'];
function decideAssociation(items) {
  const list = items || [];
  const strong = list.filter((i) => i.strength === 'strong' && i.community_id);
  const ids = [...new Set(strong.map((i) => i.community_id))];
  const first = (xs) => xs.slice().sort((a, b) => PRECEDENCE.indexOf(a.kind) - PRECEDENCE.indexOf(b.kind))[0];
  const ignored = list.filter((i) => i.strength === 'ignored');
  if (ids.length === 1) {
    const lead = first(strong);
    const overruled = list.filter((i) => i.strength === 'weak' && i.community_id && i.community_id !== ids[0]);
    return { decision: 'selected', community_id: ids[0], community_name: lead.community_name, source: SOURCE_OF[lead.kind], basis: strong.map((i) => i.kind), ignored, overruled };
  }
  if (ids.length > 1) return { decision: 'conflict', community_id: null, candidates: ids, basis: strong.map((i) => i.kind), ignored };
  const weak = list.filter((i) => i.strength === 'weak' && i.community_id);
  if (weak.length) { const lead = first(weak); return { decision: 'weak', community_id: lead.community_id, community_name: lead.community_name, source: SOURCE_OF[lead.kind], basis: [lead.kind], ignored }; }
  return { decision: 'none', community_id: null, basis: [], ignored };
}
const KIND_LABEL = { bill_to: 'bill-to', service_location: 'ship-to / service location', document: 'the bill text', payment_account: 'paying bank account', picked: 'picked on upload', staff_directive: 'staff instruction', staff_named: 'staff email', sender_domain: 'sender email domain', email_level: 'email triage', hint: 'hint', ordering_profile: 'ordering profile (not decisive)' };
function describeEvidence(items) {
  return (items || []).filter((i) => i.community_name).map((i) => `${i.kind === 'payment_account' && i.strength === 'ignored' ? 'paying bank account (former client, not used)' : (KIND_LABEL[i.kind] || i.kind)}: ${i.community_name}`).join('; ');
}

// Staff instructions in a forwarding email (vendor / community / GL), parsed
// only for a Bedrock staff sender. Shared by intake and the replay dry run.
async function staffDirectivesFor({ staffNote, staffSenderEmail }) {
  const isStaffSender = /@bedrocktx\.com$/i.test(String(staffSenderEmail || '').trim().toLowerCase());
  let directives = { applies: false };
  if (isStaffSender && staffNote && String(staffNote).trim()) {
    try {
      const { parseStaffDirectives } = require('./staff_directives');
      const { data: comms } = await supabase.from('communities').select('id, name').limit(1000);
      directives = parseStaffDirectives({ text: staffNote, accounts: [], communities: comms || [], isStaffSender: true });
    } catch (e) { console.warn('[ap intake] staff directive parse failed:', e.message); }
  }
  return directives;
}

// Who to pay, in intake's order: the invoice's own vendor (email, then name);
// the email-level hint only when the bill names no vendor; a vendor the staffer
// named; else CREATE the vendor from the invoice, flagged NEW (Ed 2026-07-15,
// 2026-07-31). dryRun: never writes, reports would_create instead of creating.
// -> { vendor, created, would_create, ambiguous, reason, method }
async function resolveInvoiceVendor({ extracted, vendorIdHint = null, directives = { applies: false }, dryRun = false, context = {} }) {
  // AMAZON MARKETPLACE (Ed 2026-12-01). When Amazon billed the order, the vendor is
  // the EXISTING Amazon vendor record, never the "Sold by" seller and never a new
  // record; the seller is kept on the bill for reference (lib/ap/marketplace.js).
  // Decided before any name match, so a seller already on file is not picked either.
  const MK = require('./marketplace');
  const mk = MK.amazonBilling(extracted, context);
  if (mk.amazon_billed) {
    const { data, error } = await supabase.from('vendors').select('id, name, dba, email, is_active')
      .eq('management_company_id', BEDROCK_MGMT_CO_ID).neq('is_active', false).limit(5000);
    if (error) return { vendor: null, candidates: [], method: 'amazon_marketplace', ambiguous: true, created: false, would_create: null, marketplace: mk, reason: `Amazon order: the vendor list could not be read (${error.message}); no vendor was created.` };
    const pick = MK.pickAmazonVendor(data || []);
    extracted.marketplace = mk;
    if (pick.vendor) {
      if (mk.seller) extracted.marketplace_seller = mk.seller;
      extracted.vendor_name = pick.vendor.name;   // memos, approval path and coding all speak of Amazon
      return { vendor: pick.vendor, candidates: pick.candidates, method: 'amazon_marketplace', created: false, would_create: null, marketplace: mk };
    }
    const reason = pick.ambiguous
      ? `Amazon order${mk.order_number ? ` ${mk.order_number}` : ''}: more than one active Amazon vendor record (${pick.candidates.map((c) => c.name).join(', ')}). Pick the one to use; no new vendor was created.`
      : `Amazon order${mk.order_number ? ` ${mk.order_number}` : ''}: no Amazon vendor record is on file. Set up the one Amazon vendor; no seller vendor was created.`;
    return { vendor: null, candidates: pick.candidates, method: 'amazon_marketplace', ambiguous: true, created: false, would_create: null, marketplace: mk, reason };
  }
  const v = await resolveVendor({ name: extracted.vendor_name, email: extracted.vendor_email });
  // The invoice's OWN vendor name is the authoritative signal for who to pay.
  // Fall back to the email-level hint ONLY when the bill names no vendor of its
  // own: trusting a shared email-level guess mis-booked a Water Logic bill to
  // Sweetwater Pools. When the invoice names a vendor we can't match, CREATE it
  // (flagged NEW, below), never snap to an unrelated payee. (Ed 2026-07-31)
  if (!v.vendor && vendorIdHint && !(extracted.vendor_name && extracted.vendor_name.trim())) {
    v.vendor = { id: vendorIdHint }; v.method = 'email_hint';
  }
  // A staffer who named the vendor gives a second way to match an EXISTING record.
  if (!v.vendor && directives.applies && directives.vendor_name) {
    try { const sv = await resolveVendor({ name: directives.vendor_name }); if (sv.vendor) { v.vendor = sv.vendor; v.method = 'staff_directive'; } }
    catch (e) { console.warn('[ap intake] staff vendor resolve failed:', e.message); }
  }
  // Still unnamed? An AP clerk doesn't bounce the bill: she sets the vendor up
  // from the invoice in front of her. ensureVendorForInvoice resolves uniquely,
  // reports an ambiguity, or CREATES the vendor, flagged NEW so a first payment
  // gets a human's eye. Creating the record isn't paying. (Ed 2026-07-15.)
  let created = false, wouldCreate = null;
  if (!v.vendor) {
    try {
      const { ensureVendorForInvoice } = require('./vendor_master');
      const e = await ensureVendorForInvoice({ extracted, actor: 'Emma (AP)', dryRun });
      if (e.vendor) { v.vendor = e.vendor; created = !!e.created; v.method = v.method || 'vendor_master'; }
      else if (e.would_create) wouldCreate = e.would_create;
      else if (e.ambiguous) return { ...v, vendor: null, ambiguous: true, reason: e.reason };
    } catch (err) { console.warn('[ap intake] ensureVendorForInvoice failed:', err.message); }
  }
  return { ...v, created, would_create: wouldCreate };
}

async function autoIntake({ buffer, filename, file, intakeMethod, sourceRef, communityId, pickedCommunityId, vendorIdHint, achHintText, communityHint, staffNote, staffSenderEmail, emailSubject, convenienceFeeHold = false, receivedAt = null }, _deps = {}) {
  const R = require('./reimbursement');
  const deps = {
    stageInvoice, detectReimbursementIntent, readReceiptAllocation: R.readReceiptAllocation,
    findOrCreateReimbursementPayee, commitInvoice, resolveCommunity,
    // The payee's own remit address, else its linked contact's mailing address (read only).
    payeeAddressOnFile: async (payee) => {
      if (!payee) return null;
      if (payee.remit_address_line1) return { line1: payee.remit_address_line1, city: payee.remit_city || null, state: payee.remit_state || null, zip: payee.remit_zip || null };
      if (!payee.reimbursee_contact_id) return null;
      const { data, error } = await supabase.from('contacts').select('mailing_address').eq('id', payee.reimbursee_contact_id).maybeSingle();
      if (error) throw error;
      const found = data && data.mailing_address ? require('./reimbursement').statedRemitAddresses(data.mailing_address) : [];
      return found[0] || null;
    },
    loadAccounts: async (cid) => {
      const { data, error } = await supabase.from('chart_of_accounts').select('id, account_number, account_name').eq('community_id', cid).eq('is_active', true).limit(2000);
      if (error) throw error;
      return data || [];
    },
    ..._deps,
  };
  const { extracted, sha256, storagePath } = await deps.stageInvoice(buffer, filename, file || null);
  const held = (reason, extra = {}) => ({ outcome: 'needs_review', reason, extracted, storage_path: storagePath, sha256, ...extra });

  // INTENT BEFORE DOCUMENT TYPE (Issue #3). A reimbursement arrives as a PAID
  // receipt, which the invoice extractor rightly calls "not an invoice"; that
  // used to exit here before the reimbursement branch ever ran. Read what the
  // sender asked for first.
  const intentText = `${emailSubject || ''}\n${achHintText || ''}\n${staffNote || ''}`.trim();
  let intent = { is_reimbursement: false };
  try { intent = await deps.detectReimbursementIntent({ text: intentText, senderEmail: staffSenderEmail }); }
  catch (e) { console.warn('[ap intake] reimbursement intent check failed:', e.message); }
  const route = R.routeAfterStage({ looksLikeInvoice: !!extracted.looks_like_invoice, isReimbursement: !!intent.is_reimbursement, paymentIntent: R.hasPaymentIntent(intentText) });
  if (route === 'not_an_invoice') return { outcome: 'not_an_invoice', extracted, storage_path: storagePath, sha256 };
  // Someone asked for a payment and the attachment isn't a bill: never a silent
  // no-op. It becomes a Payables exception a person clears.
  if (route === 'needs_review_not_invoice') return held('payment requested, but the attachment is not an invoice: review in Payables');

  // ── Reimbursement branch ────────────────────────────────────────────────
  // Pay a board/committee member back for an out-of-pocket expense: the payee is
  // the person, not the store, and the store is kept as the source. It ALWAYS
  // lands awaiting_approval (a human reviews and Ed approves before a dollar
  // moves). Amount, community and coding each have to be established from the
  // email and the chart, or it goes to needs_review with every figure shown
  // (lib/ap/reimbursement.js). (Ed 2026-08-25; Issue #3 2026-09-28.)
  if (route === 'reimbursement') {
    try {
      let rcid = communityId || null;
      if (!rcid && intent.community_hint) { const rc = await deps.resolveCommunity(intent.community_hint); rcid = rc.community ? rc.community.id : null; }
      if (!rcid && intent.board_member && intent.board_member.length === 1) rcid = intent.board_member[0].community_id;
      const allocation = await deps.readReceiptAllocation(file && file.kind && file.kind !== 'pdf' ? file : buffer);
      const accounts = rcid ? await deps.loadAccounts(rcid) : [];
      const plan = R.planReimbursement({ intent, staffText: `${emailSubject || ''}\n${staffNote || achHintText || ''}`, staffSenderEmail, communityId: rcid, extracted, allocationCents: allocation.cents, allocationNote: allocation.note, accounts });
      // The mailing address staff typed is kept as EVIDENCE for the reviewer; it is
      // never written to the payee record automatically. (ChatGPT review, Issue #3.)
      const statedAddrs = R.statedRemitAddresses(`${emailSubject || ''}\n${staffNote || achHintText || ''}`);
      extracted.reimbursement = { reimbursee: intent.reimbursee_name || null, community_id: rcid, allocation_note: allocation.note || null,
        requested_remit_address: statedAddrs.length === 1 ? statedAddrs[0] : null, requested_remit_address_candidates: statedAddrs,
        requested_remit_address_source: 'staff instruction (not saved to the payee; confirm before the check run)', ...(plan.provenance || {}) };
      if (plan.outcome === 'needs_review') return held(plan.reason, { reimbursement: true });
      const payeeRes = await deps.findOrCreateReimbursementPayee({ name: intent.reimbursee_name, email: intent.from_board_member ? staffSenderEmail : null });
      if (!payeeRes || !payeeRes.payee) return held('reimbursement: could not set up the reimbursement payee', { reimbursement: true });
      // The store on the receipt. An Amazon marketplace receipt names Amazon (it billed
      // the card), with the third-party seller in brackets for reference.
      const mkR = require('./marketplace').amazonBilling(extracted, { filename, subject: emailSubject || '', text: achHintText || '' });
      const store = mkR.amazon_billed ? `Amazon${mkR.seller ? ` (sold by ${mkR.seller})` : ''}` : (extracted.vendor_name || null);
      // ONE summary line at the REQUESTED amount. The receipt's own total stays
      // on extracted.reimbursement.receipt_total_cents as evidence; it is never
      // the payable amount. (Ed 2026-08-25: one line, not every SKU.)
      extracted.receipt_total_cents = extracted.total_cents || null;
      extracted.line_items = [{
        description: store ? `${store}: reimbursed purchase` : 'Reimbursed purchase',
        quantity: 1, unit_price_cents: plan.amount_cents, amount_cents: plan.amount_cents,
      }];
      extracted.total_cents = plan.amount_cents;
      extracted.subtotal_cents = plan.amount_cents;
      extracted.tax_cents = 0;
      const payeeNote = payeeRes.created
        ? ` New reimbursement payee created for ${intent.reimbursee_name} (not a trade vendor; confirm the mailing address before the check run).`
        : '';
      const onFile = await deps.payeeAddressOnFile(payeeRes.payee);
      if (onFile) extracted.reimbursement.payee_address_on_file = onFile;
      const addrNote = R.remitAddressNote(statedAddrs, onFile);
      const commit = await deps.commitInvoice({
        extracted, vendorId: payeeRes.payee.id, communityId: rcid,
        sha256, storagePath, intakeMethod, sourceRef, achHintText,
        reimbursementSource: store, staffGl: plan.staffGl,
        extraNotes: plan.notes + payeeNote + (addrNote ? ' ' + addrNote : ''), forceReview: true,
      });
      if (commit && commit.outcome === 'needs_review') return { ...commit, extracted, storage_path: storagePath, sha256, reimbursement: true };
      return { ...commit, extracted, reimbursement: true, reimbursee: intent.reimbursee_name, payee_created: !!payeeRes.created };
    } catch (e) {
      // Never fall through to the vendor-bill path with a reimbursement.
      console.warn('[ap intake] reimbursement branch failed:', e.message);
      return held(`reimbursement: could not be processed automatically (${e.message})`, { reimbursement: true });
    }
  }

  // STAFF DIRECTIVES — when a Bedrock colleague forwarded this bill to emma@ with
  // instructions ("for Waterview Estates, vendor is Water Logic, code to 5125"),
  // that note is an order to execute, not a hint to weigh. Only internal senders
  // count (a vendor must not be able to direct its own coding). Community + vendor
  // are parsed here; the GL account is matched after the community is known (its
  // chart is per-community). (Ed 2026-07-31.)
  const directives = await staffDirectivesFor({ staffNote, staffSenderEmail });
  // Vendor resolution is ONE shared function (resolveInvoiceVendor) so the
  // replay dry run predicts exactly what intake does, including creating a
  // NEW vendor from the invoice (Issue #14: the DJ bill).
  const v = await resolveInvoiceVendor({ extracted, vendorIdHint, directives, context: { filename, subject: emailSubject || '', senderEmail: staffSenderEmail || '', text: achHintText || '' } });
  if (v.ambiguous) return { outcome: 'needs_review', reason: v.reason, extracted, storage_path: storagePath, sha256 };
  const newVendorCreated = !!v.created;

  // Backfill the vendor's MAILING ADDRESS from the invoice when the bill carries a
  // remit-to and the record has none — so a check never reaches the run addressless
  // and Emma isn't forced to hunt it later. Only fills an EMPTY record (never
  // overwrites), only from a real street+city/zip. When the bill has no address at
  // all (the RABKA case), nothing to fill — the check-run guard catches it instead.
  // (Ed 2026-09-08.)
  try {
    const ra = extracted.remit_address || null;
    if (v.vendor && v.vendor.id && ra && ra.line1 && (ra.city || ra.zip)) {
      const { data: cur } = await supabase.from('vendors')
        .select('remit_address_line1, remit_city, remit_zip, address').eq('id', v.vendor.id).maybeSingle();
      const hasAddr = cur && (cur.remit_address_line1 || cur.remit_city || cur.remit_zip || cur.address);
      if (!hasAddr) {
        await supabase.from('vendors').update({
          remit_address_line1: ra.line1, remit_address_line2: ra.line2 || null,
          remit_city: ra.city || null, remit_state: ra.state || null, remit_zip: ra.zip || null,
        }).eq('id', v.vendor.id);
        console.log(`[ap intake] backfilled remit address for vendor ${v.vendor.id} from invoice remit-to`);
      }
    }
  } catch (e) { console.warn('[ap intake] vendor address backfill skipped:', e.message); }

  // The bill's OWN bill-to association is the most authoritative signal for which
  // community it belongs to. A utility vendor (NRG, water districts) bills MANY
  // associations, and staff scan a whole stack into ONE email — so the email-level
  // community (passed in as communityId) must NOT override each bill's own bill-to,
  // or every bill in the batch inherits the first one's community. (Ed 2026-07-28:
  // 11 NRG bills for Still Creek Ranch / Lakes of Pine Forest booked to Canyon
  // Gate because the scanned email resolved to Canyon Gate and overrode every
  // attachment.) Read the PDF first; fall back to the caller's community only when
  // the bill names none. This is the multi-community-vendor rule from CLAUDE.md:
  // resolve per-invoice from the PDF, never by a shared email/remit context.
  // Every signal is gathered and decided together (associationEvidence /
  // decideAssociation above). The picked community must still be a real, active
  // Bedrock community before anything relies on it.
  if (pickedCommunityId) {
    const { data: pc, error: pcErr } = await supabase.from('communities').select('id')
      .eq('id', pickedCommunityId).eq('management_company_id', BEDROCK_MGMT_CO_ID).eq('active', true).maybeSingle();
    if (pcErr) throw pcErr;
    if (!pc) return held('the community picked on the upload screen is not an active Bedrock community. Pick it again or confirm it.', { community_unknown: true });
  }
  const assocEvidence = await associationEvidence({ extracted, pickedCommunityId, directives, staffSenderEmail, emailSubject, staffNote, communityId, communityHint }, deps);
  const assoc = decideAssociation(assocEvidence);
  // The auditable record: every signal, what it named, and the decision. It rides
  // on the extraction (held exceptions keep it) and in the invoice notes.
  extracted.association_resolution = { decision: assoc.decision, community_id: assoc.community_id || null, community_name: assoc.community_name || null, source: assoc.source || null, evidence: assocEvidence, at: new Date().toISOString() };
  console.log('[ap intake] association', JSON.stringify({ sourceRef: sourceRef || null, decision: assoc.decision, community: assoc.community_name || null, source: assoc.source || null, evidence: assocEvidence.map((i) => [i.kind, i.strength, i.community_name]) }));
  if (assoc.decision === 'conflict') {
    const pickedClash = pickedCommunityId && assocEvidence.some((i) => i.kind !== 'picked' && i.strength === 'strong' && i.community_id && i.community_id !== pickedCommunityId);
    return held(`the evidence names different associations (${describeEvidence(assocEvidence.filter((i) => i.strength !== 'weak'))}). Confirm which one before it posts.`, { community_conflict: true, community_mismatch: !!pickedClash, association_resolution: extracted.association_resolution, suggested_vendor_id: (v.vendor && v.vendor.id) || null });
  }
  let cid = assoc.community_id || null; let cidSource = assoc.source || null;
  // From here on, a hold carries the vendor resolved (or just CREATED) so the
  // Payables exception links to it instead of making a person find it by name.
  const suggested_vendor_id = (v.vendor && v.vendor.id) || null;
  if (!v.vendor || !cid) return { outcome: 'needs_review', reason: !v.vendor ? 'vendor not matched' : 'association not matched', extracted, storage_path: storagePath, sha256, suggested_vendor_id };

  // Multi-community-vendor guard: the bill did NOT name its own community (no PDF
  // match), so we fell back to the shared email/default community — and for a
  // vendor that serves SEVERAL communities that fallback is a guess, which is
  // exactly how a Quail Ridge bill lands in Waterview (Superior LawnCare #43444,
  // Ed 2026-08-12). When the community wasn't read from the bill itself and this
  // vendor already has bills in more than one community, hold it for review
  // rather than silently guessing the wrong one.
  if ((cidSource === 'email' || cidSource === 'hint') && v.vendor && v.vendor.id) {
    const { data: prevComms } = await supabase.from('ap_invoices').select('community_id').eq('vendor_id', v.vendor.id).not('community_id', 'is', null).limit(100);
    const distinct = new Set((prevComms || []).map((r) => r.community_id));
    if (distinct.size > 1) {
      return { outcome: 'needs_review', reason: 'multi-community vendor — the bill did not name its community; confirm which one before it posts', extracted, storage_path: storagePath, sha256, suggested_vendor_id };
    }
  }

  // Never POST a bill to a GUESSED community. pdf (the bill's own bill-to), a
  // staff directive, and the sender's community-owned domain are authoritative
  // and post as-is. The email/hint tiers are fuzzy AI guesses — exactly how an
  // Amazon bill from canyongateatcincoranch.com posted to Waterview — and "lots
  // of vendors serve multiple communities", so the vendor-history check above
  // can't be the net (a shared vendor's FIRST bills evade the count). For a
  // guessed community, REQUIRE the envelope to corroborate it: the bill text or
  // the email subject/body must resolve to the SAME community. Otherwise hold
  // for a human to confirm which association, rather than post to a guess.
  // (Ed 2026-08-25.)
  // (Ed 2026-10-22) Any WEAK association is a guess too: that includes a paying bank account
  // matched by its last four digits alone, which must never decide the association by itself.
  if (cid && (cidSource === 'email' || cidSource === 'hint' || assoc.decision === 'weak')) {
    let confirmed = false;
    try {
      const envelope = await resolveCommunity(`${extracted.community_hint || ''} ${achHintText || ''} ${staffNote || ''}`, { prose: true });
      confirmed = !!(envelope.community && envelope.community.id === cid);
    } catch (_) { /* resolver best-effort — an error means we could NOT confirm */ }
    if (!confirmed) {
      return { outcome: 'needs_review', reason: 'could not confirm which association this bill belongs to — the bill and the email do not name it. Confirm the community before it posts.', extracted, storage_path: storagePath, sha256, community_unconfirmed: true, suggested_vendor_id };
    }
  }

  if (newVendorCreated) { extracted._new_vendor = true; }  // carry the flag so commit can surface it

  // Resolve the staff GL directive against THIS community's chart (accounts are
  // per-community, so it must wait until the community is known). matchGlDirective
  // can only return a real account on that chart. (Ed 2026-07-31.)
  let staffGl = null;
  let staffGlSplit = null;
  if (directives.applies && cid) {
    try {
      const { data: accts } = await supabase.from('chart_of_accounts').select('id, account_number, account_name').eq('community_id', cid).eq('is_active', true).limit(2000);
      const { matchGlDirective, matchGlSplitDirective } = require('./staff_directives');
      staffGl = matchGlDirective(staffNote, accts || []);
      // A note naming TWO or more accounts with amounts is a split, which
      // matchGlDirective structurally cannot express — it returns one account and
      // the caller applies it to the whole bill.
      staffGlSplit = matchGlSplitDirective(staffNote, accts || []);
    } catch (e) { console.warn('[ap intake] staff GL match failed:', e.message); }
  }

  const assocNote = assoc.decision === 'selected' || assoc.decision === 'weak'
    ? `Association: ${assoc.community_name || 'selected'} (basis: ${describeEvidence(assocEvidence.filter((i) => i.community_id === cid && i.strength !== 'ignored')) || assoc.source}${assoc.ignored && assoc.ignored.length ? `; not decisive: ${describeEvidence(assoc.ignored)}` : ''}${assoc.overruled && assoc.overruled.length ? `; overruled weaker signal: ${describeEvidence(assoc.overruled)}` : ''}).`
    : null;
  const commit = await commitInvoice({ extracted, vendorId: v.vendor.id, communityId: cid, sha256, storagePath, intakeMethod, sourceRef, achHintText, staffNote, staffGl, staffGlSplit, convenienceFeeHold, receivedAt, extraNotes: assocNote });
  // Carry the staged PDF + extraction on a needs_review passthrough (a bill with
  // no total/date) so the inbox->exceptions capture can hold it with its document,
  // not just a reason string. (Ed 2026-08-01.)
  if (commit && commit.outcome === 'needs_review') return { ...commit, extracted, storage_path: storagePath, sha256, suggested_vendor_id };
  return commit;
}

module.exports = { amazonDedupKeys, associationEvidence, decideAssociation, isOrderingProfile, describeEvidence, legalLinesNameAnOwner, accrueHeldLegalInvoices, staffAsksForConvenienceFee, staffDirectivesFor, resolveInvoiceVendor, stageInvoice, resolveVendor, resolveCommunity, commitInvoice, autoIntake, applyPickedCommunity, normName, postAccrualForInvoice, findOrCreateReimbursementPayee, staffDirectedLines, mergedNeedsReview, lineClassificationReason, lineDetailGap };
