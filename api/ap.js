// ============================================================================
// Accounts Payable API
// ----------------------------------------------------------------------------
// Mounted at /api/ap.
//
// Phase 1 surface (this ship):
//   POST   /invoices/upload         multipart PDF -> extract -> auto-code -> JE post -> queue
//   POST   /invoices                manual JSON entry (for testing or non-PDF sources)
//   GET    /invoices                list with filters (status, vendor, due range)
//   GET    /invoices/:id            detail + lines + approval history + source PDF
//   PATCH  /invoices/:id            edit lines / re-code GL / amount adjust
//   POST   /invoices/:id/approve    transition to approved
//   POST   /invoices/:id/void       void with reason (creates offsetting JE)
//   POST   /payments                record a payment (one payment, many invoices)
//   GET    /aging?community_id      portfolio AP aging summary
//
// Auto-coding: vendor.default_gl_account_id → vendor.category mapping →
// description keywords. Confidence-gated. Low-confidence routes to
// 'needs_review' status; operator picks GL before approval.
// ============================================================================

const { route: aiRoute } = require('../lib/ai/router');
const express = require('express');
const multer = require('multer');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');
const Anthropic = require('../lib/ai/anthropic');
const { createInvoice, attachSourceAndRecode, approveInvoice, recordPayment, autoCodeGlAccount } = require('../lib/accounting/ap_engine');
const { safeErrorMessage } = require('./_safe_error');
const { voidLiveEntry, assertCorrectionLogReady, recordCorrection, describeCorrection, keptInvoiceState, ensureInvoiceState } = require('../lib/accounting/correct_entry');
const { captureServerError } = require('../lib/capture_error');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const { BEDROCK_MGMT_CO_ID } = require('../lib/company');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });
const router = express.Router();

// Reference of a journal entry, for audit notes (null-safe; never throws).
async function jeReference(id) {
  if (!id) return null;
  const { data, error } = await supabase.from('journal_entries').select('reference').eq('id', id).maybeSingle();
  if (error) { console.warn('[ap] jeReference:', error.message); return null; }
  return data ? data.reference : null;
}

// Payment controls (Ed 2026-12-01, migration 622): every payment route takes WHO from the signed-in session
// (Bearer token -> user_profiles), never the request body. Read-only 'assistant' accounts cannot record payments.
// Returns the staff actor { kind: 'staff', id, name, email } or sends 403 and returns null.
async function paymentActor(req, res) {
  const { getAuthedUser } = require('./_require_admin');
  const u = await getAuthedUser(req);
  const a = require('../lib/ap/payment_controls').staffActor(u);
  if (!a) { res.status(403).json({ error: 'sign_in_required', detail: 'Sign in as staff to record, initiate or change a payment. Who records a payment is taken from your sign-in.' }); return null; }
  return { ...a, email: u.email || null };
}

// ---------------------------------------------------------------------------
// Invoice extraction prompt — Claude binary PDF read
// ---------------------------------------------------------------------------
const INVOICE_EXTRACTION_PROMPT = `You are reading a vendor invoice PDF for an HOA management company. Extract the structured invoice data.

Return ONLY valid JSON, no preamble, no markdown fences:

{
  "vendor_name":            "string — vendor's legal name from header",
  "vendor_address_line1":   "string or empty",
  "vendor_address_line2":   "string or empty",
  "vendor_city":            "string or empty",
  "vendor_state":           "string or empty",
  "vendor_zip":             "string or empty",
  "vendor_phone":           "string or empty",
  "vendor_email":           "string or empty",

  "bill_to_name":           "string — bill-to name as printed (often 'Community Name C/O Bedrock')",
  "ship_to_name":           "string or empty",

  "vendor_invoice_number":  "string — invoice number as printed",
  "invoice_date":           "YYYY-MM-DD",
  "due_date":               "YYYY-MM-DD or empty",
  "terms":                  "string — 'Net 30', 'Due on Receipt', etc.",
  "account_manager":        "string — vendor-side account manager / contact name",

  "lines": [
    {
      "description":        "string — full line item description",
      "quantity":           <number — default 1 if not shown>,
      "unit_price_cents":   <integer or null>,
      "amount_cents":       <integer — line total in cents>,
      "is_taxable":         <boolean — true if line has tax indicator like 'T'>
    }
  ],

  "subtotal_cents":         <integer in cents>,
  "tax_cents":              <integer in cents — total sales tax>,
  "total_cents":            <integer in cents — balance due>,

  "suggested_category":     "landscaping | pool | janitorial | security | utilities_electric | utilities_water | utilities_gas | utilities_trash | insurance | management | legal | audit_tax | repairs | supplies | other — best guess from vendor name + line items",

  "warnings": ["string"]
}

CRITICAL:
- All money values are INTEGER CENTS. "$440.00" → 44000. "$36.30" → 3630. "$476.30" → 47630. Never strings, never decimals.
- vendor_invoice_number: capture exactly as printed (e.g. "34529").
- For 'Bedrock Association Management' as the bill-to: the COMMUNITY is whatever is BEFORE 'C/O Bedrock Association Management' (e.g. "Quail Ridge C/O Bedrock Association Management" → community is "Quail Ridge").
- suggested_category: based on vendor name AND line items. If the vendor is "Superior LawnCare" and lines say "Landscaping Maintenance", category is "landscaping".
- warnings: anomalies like 'total doesn't tie' or 'partial payment shown' or 'vendor address differs from remit-to'.

Return ONLY the JSON.`;

async function extractInvoice(pdfBuffer) {
  const t0 = Date.now();
  const response = await anthropic.messages.create({
    model: aiRoute('ap.invoice_extract'),
    max_tokens: 4000,
    messages: [{
      role: 'user',
      content: [
        { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdfBuffer.toString('base64') } },
        { type: 'text', text: INVOICE_EXTRACTION_PROMPT },
      ],
    }],
  });
  const raw = (response.content || []).map((b) => b.text || '').join('').trim();
  console.log('[ap.extract] raw first 1000:', raw.slice(0, 1000));
  let parsed;
  try {
    const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    parsed = JSON.parse(cleaned);
  } catch (e) {
    throw new Error(`Invoice extraction returned malformed JSON: ${e.message}`);
  }
  // Coerce money fields
  const coerceM = (v) => {
    if (v == null || v === '') return null;
    if (typeof v === 'number') return Math.round(v);
    const n = Number(String(v).replace(/[$,\s]/g, ''));
    return Number.isFinite(n) ? Math.round(n) : null;
  };
  parsed.subtotal_cents = coerceM(parsed.subtotal_cents) ?? 0;
  parsed.tax_cents = coerceM(parsed.tax_cents) ?? 0;
  parsed.total_cents = coerceM(parsed.total_cents) ?? 0;
  parsed.lines = (parsed.lines || []).map((ln) => ({
    description: ln.description || '',
    quantity: Number(ln.quantity) || 1,
    unit_price_cents: coerceM(ln.unit_price_cents),
    amount_cents: coerceM(ln.amount_cents) ?? 0,
    is_taxable: !!ln.is_taxable,
  }));
  parsed.warnings = parsed.warnings || [];
  return { ...parsed, duration_ms: Date.now() - t0 };
}

// Match the bill_to_name to a community in trustEd
async function matchCommunity(bill_to_name) {
  if (!bill_to_name) return null;
  // Strip "C/O Bedrock Association Management" and similar suffixes
  let name = String(bill_to_name).replace(/c\/o\s+bedrock.*$/i, '').trim();
  name = name.replace(/\s+(homeowners?\s+association|hoa|owners?\s+association|association)$/i, '').trim();
  if (!name) return null;
  // Try exact case-insensitive
  const { data: exact } = await supabase.from('communities')
    .select('id, name, slug').ilike('name', name).limit(1).maybeSingle();
  if (exact) return exact;
  // Try substring
  const { data: subs } = await supabase.from('communities')
    .select('id, name, slug').ilike('name', `%${name}%`).limit(1);
  return subs?.[0] || null;
}

// Find or create vendor by name (vendors are MGMT-CO level, shared across
// all communities — Superior LawnCare is ONE vendor row even if it services
// both Quail Ridge AND August Meadows. Year-end 1099 prep groups by vendor
// across the portfolio, which is why vendors aren't community-scoped.)
async function findOrCreateVendor({ vendor_name, vendor_email, vendor_phone, suggested_category, vendor_addr }) {
  if (!vendor_name) return null;
  // Try existing vendor by mgmt-co + name (case-insensitive)
  const { data: existing } = await supabase.from('vendors')
    .select('*')
    .eq('management_company_id', BEDROCK_MGMT_CO_ID)
    .ilike('name', vendor_name)
    .maybeSingle();
  if (existing) return { vendor: existing, created: false };
  // Create new — mgmt-co level, no community_id
  const { data: created, error } = await supabase.from('vendors').insert({
    management_company_id: BEDROCK_MGMT_CO_ID,
    name: vendor_name,
    category: suggested_category || null,
    is_active: true,
    is_1099_vendor: false,
    payment_terms_days: 30,
    account_manager_email: vendor_email || null,
    account_manager_phone: vendor_phone || null,
    remit_address_line1: vendor_addr?.line1 || null,
    remit_city: vendor_addr?.city || null,
    remit_state: vendor_addr?.state || null,
    remit_zip: vendor_addr?.zip || null,
  }).select('*').single();
  if (error) {
    console.warn('[ap.vendor.create] failed:', error.message);
    return null;
  }
  return { vendor: created, created: true };
}

// Find-or-create a reimbursement PAYEE — canonical helper in lib/ap/intake.js so
// the manual endpoint and Emma's email intake create the same payee for a person.
const { findOrCreateReimbursementPayee } = require('../lib/ap/intake');

// ---------------------------------------------------------------------------
// POST /api/ap/invoices/upload — the main intake endpoint
// ---------------------------------------------------------------------------
router.post('/invoices/upload', upload.single('pdf'), async (req, res) => {
  // ONE door (Issue #9 prerequisite). This used to be a second intake with its
  // own extractor, exact-name vendor find-or-create, no stored SHA and a JE
  // posted before the invoice insert (an orphan JE on a unique-violation retry).
  // It now runs the SAME rail as Emma's email intake: lib/ap/intake.js
  // autoIntake → stageInvoice (stored PDF + SHA) → vendor/community resolution →
  // commitInvoice (dedup, review flags, approval path, canonical AP accrual).
  // The community a staffer picks on this screen is authoritative when the bill
  // names none; a disagreement with the bill's bill-to is held for a person.
  //
  // Stage marker so a failure names WHERE it broke, captured to the admin error
  // log (Ed 2026-07-28).
  let stage = 'received';
  const fileName = (req.file && req.file.originalname) || 'unknown.pdf';
  try {
    if (!req.file) return res.status(400).json({ error: 'pdf_required' });
    if (req.file.mimetype !== 'application/pdf') {
      return res.status(400).json({ error: 'must_be_pdf' });
    }
    const pickedCommunityId = req.body?.community_id || null;
    if (pickedCommunityId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(pickedCommunityId)) {
      return res.status(400).json({ error: 'community_id_invalid' });
    }
    const sha = crypto.createHash('sha256').update(req.file.buffer).digest('hex');
    const sourceRef = `upload:${sha.slice(0, 16)}`;

    stage = 'intake';
    const { autoIntake } = require('../lib/ap/intake');
    const result = await autoIntake({
      buffer: req.file.buffer, filename: req.file.originalname || 'invoice.pdf',
      intakeMethod: 'manual_upload', sourceRef, pickedCommunityId,
    });

    const { mapUploadOutcome } = require('../lib/ap/upload_outcome');
    const ctx = {};
    if (result && (result.outcome === 'needs_review' || result.outcome === 'not_an_invoice')) {
      // Same straggler list as email: the PDF and the reason wait in Payables
      // exceptions for a person, never a dead-end message on this screen.
      stage = 'record_exception';
      const { recordException } = require('../lib/ap/intake_exceptions');
      const ex = await recordException({
        sourceRef, reason: result.outcome === 'not_an_invoice' ? 'not an invoice' : result.reason,
        extracted: result.extracted || {}, storagePath: result.storage_path || null, sha256: result.sha256 || sha,
        communityId: pickedCommunityId, suggestedVendorId: result.suggested_vendor_id || null,
      });
      if (!ex.ok) console.warn('[ap] upload exception not recorded:', ex.reason);
      ctx.exceptionId = ex.ok ? ex.id : null;
    } else if (result && result.invoice_id) {
      stage = 'load_result';
      const { data: inv, error: ie } = await supabase.from('ap_invoices')
        .select('id, community_id, vendor_id, vendor_invoice_number, invoice_date, total_cents, status, needs_review, auto_coded, auto_coding_confidence, posting_journal_entry_id, source_storage_path, intake_method, vendors(id, name)')
        .eq('id', result.invoice_id).maybeSingle();
      if (ie) throw ie;
      ctx.invoice = inv || { id: result.invoice_id };
      ctx.vendor = inv && inv.vendors ? inv.vendors : null;
      const { data: lines, error: le } = await supabase.from('ap_invoice_lines')
        .select('id, line_number, description, amount_cents, gl_account_id').eq('invoice_id', result.invoice_id).order('line_number');
      if (le) throw le;
      ctx.lines = lines || [];
    }
    const out = mapUploadOutcome(result, ctx);
    return res.status(out.http).json(out.body);
  } catch (err) {
    console.error(`[ap] invoice upload failed at stage=${stage} file=${fileName}:`, err);
    captureServerError({
      method: 'POST', path: '/api/ap/invoices/upload',
      statusCode: 500, message: `stage=${stage} file=${fileName} :: ${err && err.message}`,
      userAgent: req.headers['user-agent'],
    });
    res.status(500).json({ error: safeErrorMessage(err), stage });
  }
});

// ---------------------------------------------------------------------------
// GET /api/ap/invoices/:id/documents/:docId — open one of the documents filed
// against a bill.
//
// Keyed on the DOCUMENT ROW, never on a client-supplied storage path. Signing
// whatever path arrives in a query string would hand out a signed URL for any
// object in the bucket to anyone who can reach this route.
// ---------------------------------------------------------------------------
// Auth: /api/ap sits behind the app-wide staff gate in server.js (it is not in
// the public allowlist), which is why no route in this file imports its own
// guard. My first version called requireStaff, which this file never imports —
// it would have thrown ReferenceError on the first request.
router.get('/invoices/:id/documents/:docId', async (req, res) => {
  try {
    const { data: doc, error } = await supabase.from('ap_invoice_documents')
      .select('storage_path, file_name')
      .eq('id', req.params.docId).eq('invoice_id', req.params.id)
      .maybeSingle();
    if (error) throw error;
    if (!doc || !doc.storage_path) return res.status(404).json({ error: 'not_found' });
    const { data, error: sErr } = await supabase.storage.from('documents')
      .createSignedUrl(doc.storage_path, 60 * 60);
    if (sErr || !data || !data.signedUrl) return res.status(404).json({ error: 'file_not_found' });
    if (req.query.json) return res.json({ url: data.signedUrl, name: doc.file_name });
    res.redirect(data.signedUrl);
  } catch (err) {
    console.error('[ap] invoice document fetch failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// GET /invoices/:id/source-pdf — open the ORIGINAL vendor invoice PDF (stored on
// the bill as source_storage_path), distinct from ap_invoice_documents which
// holds EXTRA attachments and is usually empty. This is the actual invoice a
// reviewer wants to see before releasing. (Ed 2026-08-29.)
router.get('/invoices/:id/source-pdf', async (req, res) => {
  try {
    const { data: inv, error } = await supabase.from('ap_invoices')
      .select('source_storage_path, source_filename').eq('id', req.params.id).maybeSingle();
    if (error) throw error;
    if (!inv || !inv.source_storage_path) return res.status(404).json({ error: 'no_source_pdf' });
    const { data, error: sErr } = await supabase.storage.from('documents')
      .createSignedUrl(inv.source_storage_path, 60 * 60);
    if (sErr || !data || !data.signedUrl) return res.status(404).json({ error: 'file_not_found' });
    if (req.query.json) return res.json({ url: data.signedUrl, name: inv.source_filename || 'invoice.pdf' });
    res.redirect(data.signedUrl);
  } catch (err) {
    console.error('[ap] source pdf fetch failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---------------------------------------------------------------------------
// POST /api/ap/invoices/:id/attach-pdf — attach a source PDF to an EXISTING bill
// and re-run extraction + coding. For bills whose invoice arrived without the
// attachment (email "click to download" link), so intake made the header but no
// lines. This does NOT create a new invoice — it fills in the one that exists.
// ---------------------------------------------------------------------------
router.post('/invoices/:id/attach-pdf', upload.single('pdf'), async (req, res) => {
  try {
    const { id } = req.params;
    if (!req.file) return res.status(400).json({ error: 'pdf_required' });
    if (req.file.mimetype !== 'application/pdf') return res.status(400).json({ error: 'must_be_pdf' });

    const { data: inv } = await supabase.from('ap_invoices')
      .select('*, vendors(name), communities(id, name, management_company_id)')
      .eq('id', id).maybeSingle();
    if (!inv) return res.status(404).json({ error: 'not_found' });
    if (inv.status === 'voided') return res.status(400).json({ error: 'voided' });

    // Attaching the DOCUMENT and re-running the CODING are two different things,
    // and treating them as one locked the invoice out of every posted bill.
    //
    // Ed 2026-08-21, on the Barker Cypress M.U.D. bill: "you can see pdf invoice
    // if its there but if not we may need to upload sometime." That bill shows
    // "JE: ✓ Posted", so posting_journal_entry_id is set, so this handler 409'd
    // and the UI hid the upload button entirely. All he saw was "No source PDF
    // on file" and no way to fix it.
    //
    // The 409 is right about re-extraction: replacing the lines of a bill whose
    // accrual is on the books desyncs the ledger. It is wrong about the file.
    // A posted bill needs its supporting document MORE than an unposted one —
    // that is the evidence behind a journal entry that already exists, and an
    // auditor asking "what is this $470.25" is the whole reason to keep it.
    //
    // document_only stores and links the PDF and touches nothing else: no
    // extraction, no lines, no coding, no re-post. The ledger cannot move.
    const documentOnly = req.body?.document_only === 'true' || req.body?.document_only === true;
    if (inv.posting_journal_entry_id && !documentOnly) {
      return res.status(409).json({
        error: 'already_posted',
        detail: 'This bill\'s accrual is already on the books. Re-attaching and replacing its lines would desync the ledger — change the coding from the invoice detail instead.',
      });
    }
    // A bill that already has its invoice can still take MORE documents.
    //
    // Ed 2026-08-21, on a bill showing "View original PDF": "is there a way to
    // add invoice to this screen so it goes to this invoices?"
    //
    // Earlier today this returned already_has_document, reasoning that swapping
    // the evidence under a posted entry is a silent rewrite. That reasoning
    // holds for REPLACING the primary invoice; it was never an argument against
    // ADDING to the file, which is the ordinary case — a two-page invoice sent
    // as two files, the work order the bill references, the approved proposal,
    // before-and-after photos, a corrected copy.
    //
    // Append is not edit. The primary stays exactly where it is on ap_invoices,
    // so every existing reader is untouched; extra documents go to
    // ap_invoice_documents (migration 381).
    const asAdditional = !!inv.source_storage_path;
    if (asAdditional && !documentOnly) {
      return res.status(409).json({
        error: 'already_has_document',
        detail: 'This bill already has its invoice. Re-running extraction would replace the lines it produced — add a supporting document instead.',
      });
    }

    const fileBuffer = req.file.buffer;
    const postedByUserId = req.body?.posted_by_user_id || null;

    // 1. Store PDF in storage + library_documents (same retention path as upload)
    const sha = crypto.createHash('sha256').update(fileBuffer).digest('hex');
    const safeName = (req.file.originalname || 'invoice.pdf').replace(/[^a-zA-Z0-9._-]/g, '_');
    const storagePath = `ap-invoices/${sha.slice(0, 12)}-${safeName}`;
    try {
      await supabase.storage.from('documents').upload(storagePath, fileBuffer, {
        contentType: 'application/pdf', upsert: false,
      });
    } catch (_) { /* non-fatal — may already exist */ }

    // DOCUMENT ONLY — file it against the bill and stop.
    //
    // No extraction, no lines, no coding, no posting. The bill's numbers are
    // whatever they already were; all that changes is that the evidence behind
    // them now exists. This is the path a posted bill takes, and it is the only
    // path that can run against one.
    //
    // Also warns when this exact file is already on ANOTHER bill: identical
    // bytes on two payables is how the same invoice gets paid twice, and the
    // moment somebody is attaching it by hand is the moment to say so. It warns
    // rather than refuses — a vendor really can send one PDF covering two bills,
    // and a person looking at both can tell.
    if (documentOnly) {
      // library_documents has a UNIQUE index on file_hash (ux_docs_file_hash),
      // so a file already in the library cannot be inserted a second time —
      // which happens whenever the same PDF is filed against another bill, or
      // somebody clicks upload twice. The insert failed, libDoc came back null,
      // and the document was left with no library row behind it.
      //
      // The right answer is to REUSE the existing row: the document is already
      // in the library, and that is where it should stay. Look first, insert
      // only if it is genuinely new.
      const commMgmt = inv.communities ? inv.communities.management_company_id : null;
      let libDoc = null;
      const { data: existingDoc } = await supabase.from('library_documents')
        .select('id').eq('file_hash', sha).maybeSingle();
      if (existingDoc) {
        libDoc = existingDoc;
      } else {
        const { data: created, error: libErr } = await supabase.from('library_documents').insert({
          management_company_id: commMgmt,
          community_id: inv.community_id,
          category: 'vendor_invoice',
          title: `AP Invoice — ${(inv.vendors && inv.vendors.name) || ''} #${inv.vendor_invoice_number || ''}`.trim(),
          file_name_original: req.file.originalname || null,
          file_path: storagePath,
          file_hash: sha,
          file_size_bytes: req.file.size,
          created_by_mgmt_company: 'Bedrock',
        }).select('id').single();
        if (libErr) console.warn('[ap] attach-pdf (document only) library_documents insert failed:', libErr.message);
        libDoc = created || null;
      }

      // The FIRST document becomes the bill's invoice; anything after it is
      // filed alongside. Only the first touches ap_invoices, so every existing
      // reader — check runs, the payables list, /invoice-file — is untouched.
      if (!asAdditional) {
        const { error: upErr } = await supabase.from('ap_invoices').update({
          source_storage_path: storagePath,
          source_filename: req.file.originalname || null,
          source_document_id: libDoc?.id || null,
          file_sha256: sha,
        }).eq('id', id);
        if (upErr) return res.status(500).json({ error: 'attach_failed', detail: safeErrorMessage(upErr) });
      }

      // Every document, primary included, is also recorded here so one query
      // answers "what is filed against this bill" instead of two.
      const kind = ['invoice', 'supporting', 'work_order', 'proposal', 'photo', 'correspondence', 'other']
        .includes(req.body?.kind) ? req.body.kind : (asAdditional ? 'supporting' : 'invoice');
      const { error: docErr } = await supabase.from('ap_invoice_documents').insert({
        invoice_id: id,
        library_document_id: libDoc?.id || null,
        kind,
        label: req.body?.label || null,
        storage_path: storagePath,
        file_name: req.file.originalname || null,
        file_sha256: sha,
        file_size_bytes: req.file.size || null,
        added_by: req.body?.posted_by_user_id || null,
      });
      // A unique-index hit means this exact file is already on this bill — the
      // person clicked twice. That is a no-op, not an error worth showing.
      if (docErr && !/duplicate key|unique constraint/i.test(docErr.message)) {
        console.warn('[ap] ap_invoice_documents insert failed:', docErr.message);
      }

      let duplicateOf = null;
      try {
        const { data: same } = await supabase.from('ap_invoices')
          .select('id, vendor_invoice_number, total_cents, status, vendors(name)')
          .eq('file_sha256', sha).neq('id', id).limit(3);
        if (same && same.length) duplicateOf = same;
      } catch (_) { /* the warning is a bonus, never a blocker */ }

      console.log(`[ap] invoice document attached to posted bill ${id} (${sha.slice(0, 12)})`);
      return res.json({
        ok: true, document_only: true, posted: !!inv.posting_journal_entry_id,
        storage_path: storagePath,
        // additional=true means the bill already had its invoice and this was
        // filed alongside it, so the screen can say which happened rather than
        // implying the bill's invoice was replaced.
        additional: asAdditional, kind,
        duplicate_of: duplicateOf,
      });
    }

    // 2. Extract via Claude
    const extracted = await extractInvoice(fileBuffer);
    if (!extracted || !Array.isArray(extracted.lines) || extracted.lines.length === 0) {
      return res.status(422).json({
        error: 'no_lines_extracted',
        detail: 'Could not read any line items from that PDF. Confirm it is the actual invoice (not a cover page or remittance stub).',
        extraction: extracted || null,
      });
    }

    // 3. Retention row — links the PDF to the bill via source_document_id
    const commMgmt = inv.communities ? inv.communities.management_company_id : null;
    const { data: libDoc, error: libErr } = await supabase.from('library_documents').insert({
      management_company_id: commMgmt,
      community_id: inv.community_id,
      category: 'vendor_invoice',
      title: `AP Invoice — ${(inv.vendors && inv.vendors.name) || inv.vendor_name} #${inv.vendor_invoice_number || ''}`.trim(),
      file_name_original: req.file.originalname || null,
      file_name_normalized: `${((inv.communities && inv.communities.name) || '').trim()} - Vendor Invoice - ${(inv.vendors && inv.vendors.name) || inv.vendor_name} - ${inv.vendor_invoice_number || inv.invoice_date || ''}.pdf`.replace(/\s+/g, ' '),
      file_path: storagePath,
      file_hash: sha,
      file_size_bytes: req.file.size,
      created_by_mgmt_company: 'Bedrock',
    }).select('id').single();
    if (libErr) console.warn('[ap] attach-pdf library_documents insert failed:', libErr.message);

    // 4. Attach lines to the existing bill + code + post (engine enforces
    //    not-already-posted and total reconciliation).
    const result = await attachSourceAndRecode({
      invoice_id: id,
      source_document_id: libDoc?.id || null,
      source_filename: req.file.originalname || null,
      source_storage_path: storagePath,
      posted_by_user_id: postedByUserId,
      lines: extracted.lines.map((ln) => ({
        description: ln.description,
        quantity: ln.quantity,
        unit_price_cents: ln.unit_price_cents,
        amount_cents: ln.amount_cents,
        is_taxable: ln.is_taxable,
        tax_amount_cents: 0,
      })),
    });

    res.json({
      status: 'ok',
      invoice: result.invoice,
      lines: result.lines,
      auto_coded: result.auto_coded,
      coding_confidence: result.coding_confidence,
      posted: !!result.posting_journal_entry_id,
      total_mismatch: result.total_mismatch,
      warning: result.warning,
      extraction_warnings: extracted.warnings || [],
      source_document_id: libDoc?.id || null,
    });
  } catch (err) {
    if (err.code === 'invalid_input' || err.code === 'invalid_state' || err.code === 'before_gl_cutover') {
      return res.status(400).json({ error: err.message, code: err.code });
    }
    console.error('[ap] attach-pdf failed:', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---------------------------------------------------------------------------
// POST /api/ap/invoices — manual JSON entry
// ---------------------------------------------------------------------------
router.post('/invoices', express.json(), async (req, res) => {
  try {
    const result = await createInvoice(req.body || {});
    res.json(result);
  } catch (err) {
    if (require('../lib/accounting/ownership').isBooksClosed(err)) return res.status(409).json({ error: 'books_closed', detail: err.message });
    if (require('../lib/accounting/ownership').isPostedEntryPermanent(err)) return res.status(409).json({ error: 'posted_entry_permanent', detail: 'A posted journal entry is permanent. Post a correcting entry (or void it, which posts a reversal) instead.' });
    if (err.code === 'invalid_input' || err.code === 'invalid_state' || err.code === 'period_closed' || err.code === 'before_gl_cutover') {
      return res.status(400).json({ error: err.message, code: err.code });
    }
    console.error('[ap] create invoice failed:', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---------------------------------------------------------------------------
// GET /api/ap/expense-accounts?community_id  — the community's expense accounts,
// for coding a reimbursement (or any manual entry) at intake.
// ---------------------------------------------------------------------------
router.get('/expense-accounts', async (req, res) => {
  try {
    const { community_id } = req.query;
    if (!community_id) return res.status(400).json({ error: 'community_id_required' });
    const { data, error } = await supabase.from('chart_of_accounts')
      .select('id, account_number, account_name')
      .eq('community_id', community_id)
      .eq('account_type', 'expense')
      .eq('is_active', true)
      .eq('is_summary', false)
      .order('account_number')
      .limit(500);
    if (error) throw error;
    res.json({ accounts: data || [] });
  } catch (err) {
    console.error('[ap] expense-accounts failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---------------------------------------------------------------------------
// GET /api/ap/reimbursement-payees?q=  — the board-member payee picker.
// ---------------------------------------------------------------------------
router.get('/reimbursement-payees', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    let query = supabase.from('vendors')
      .select('id, name, payee_name, reimbursee_contact_id')
      .eq('management_company_id', BEDROCK_MGMT_CO_ID)
      .eq('kind', 'reimbursement')
      .order('name').limit(25);
    if (q) query = query.ilike('name', `%${q}%`);
    const { data, error } = await query;
    if (error) throw error;
    res.json({ payees: data || [] });
  } catch (err) {
    console.error('[ap] reimbursement-payees failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---------------------------------------------------------------------------
// POST /api/ap/reimbursements — a board/committee member reimbursement.
//   body: { community_id, reimbursee_name, reimbursee_contact_id?, source,
//           invoice_date, total_cents, gl_account_id?, description?, notes?,
//           source_document_id?, source_filename? }
//   The expense codes normally (gl_account_id, or auto-coded); the payable is to
//   the reimbursee (a kind='reimbursement' payee); the real store is kept as
//   reimbursement_source. Always lands 'awaiting_approval' — a payment to a
//   board member is a related-party transaction and never auto-pays. The
//   response says whether BOARD approval is required (community threshold).
// ---------------------------------------------------------------------------
router.post('/reimbursements', express.json(), async (req, res) => {
  try {
    const b = req.body || {};
    if (!b.community_id) return res.status(400).json({ error: 'community_id_required' });
    if (!b.reimbursee_name || !String(b.reimbursee_name).trim()) return res.status(400).json({ error: 'reimbursee_name_required' });
    if (!b.invoice_date || !/^\d{4}-\d{2}-\d{2}$/.test(b.invoice_date)) return res.status(400).json({ error: 'invoice_date_required' });
    const total = Math.round(Number(b.total_cents) || 0);
    if (!total || total <= 0) return res.status(400).json({ error: 'total_cents_must_be_positive' });

    const payeeRes = await findOrCreateReimbursementPayee({
      name: b.reimbursee_name, contact_id: b.reimbursee_contact_id || null, email: b.reimbursee_email || null,
    });
    if (!payeeRes || !payeeRes.payee) return res.status(500).json({ error: 'could_not_create_payee' });

    const store = b.source ? String(b.source).trim() : null;
    const desc = String(b.description || '').trim() || (store ? `Reimbursement — ${store}` : 'Reimbursement');

    const result = await createInvoice({
      community_id: b.community_id,
      vendor_id: payeeRes.payee.id,
      invoice_date: b.invoice_date,
      subtotal_cents: total,
      total_cents: total,
      reimbursement_source: store,
      source_document_id: b.source_document_id || null,
      source_filename: b.source_filename || null,
      notes: b.notes || null,
      posted_by_user_id: b.posted_by_user_id || null,
      lines: [{
        description: desc,
        amount_cents: total,
        gl_account_id: b.gl_account_id || null,   // null -> auto-code from the description
      }],
    });

    // Does this one need BOARD sign-off (not just manager)? Advisory in the
    // response; the approval routing enforces "never auto-pay" regardless.
    let boardApprovalRequired = false;
    try {
      const { data: comm } = await supabase.from('communities')
        .select('reimbursement_board_approval_over_cents').eq('id', b.community_id).maybeSingle();
      const thr = comm && comm.reimbursement_board_approval_over_cents;
      boardApprovalRequired = thr != null && total > thr;
    } catch (_) { /* threshold optional */ }

    res.json({
      ...result,
      payee: { id: payeeRes.payee.id, name: payeeRes.payee.name, created: payeeRes.created },
      reimbursement_source: store,
      board_approval_required: boardApprovalRequired,
      related_party: true,
    });
  } catch (err) {
    if (require('../lib/accounting/ownership').isBooksClosed(err)) return res.status(409).json({ error: 'books_closed', detail: err.message });
    if (require('../lib/accounting/ownership').isPostedEntryPermanent(err)) return res.status(409).json({ error: 'posted_entry_permanent', detail: 'A posted journal entry is permanent. Post a correcting entry (or void it, which posts a reversal) instead.' });
    if (err.code === 'invalid_input' || err.code === 'invalid_state' || err.code === 'period_closed' || err.code === 'before_gl_cutover') {
      return res.status(400).json({ error: err.message, code: err.code });
    }
    console.error('[ap] reimbursement failed:', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---------------------------------------------------------------------------
// GET /api/ap/invoices — list
// ---------------------------------------------------------------------------
router.get('/invoices', async (req, res) => {
  try {
    const { community_id, vendor_id, status, due_before, limit = '100' } = req.query;
    if (!community_id) return res.status(400).json({ error: 'community_id_required' });
    // Approvals ride along so the list can show WHO approved in the status —
    // "Awaiting Approval" doesn't tell you whether it's waiting on a manager or
    // on Ed. (Ed 2026-07-15.)
    let q = supabase.from('ap_invoices')
      .select('*, vendors(name, category), ap_invoice_approvals(action, user_name, created_at)')
      .eq('community_id', community_id)
      .order('due_date', { ascending: true, nullsFirst: false })
      .limit(Math.min(parseInt(limit, 10) || 100, 500));
    if (vendor_id) q = q.eq('vendor_id', vendor_id);
    if (status) q = q.eq('status', status);
    if (due_before) q = q.lte('due_date', due_before);
    const { data, error } = await q;
    if (error) throw error;
    res.json({ invoices: data || [] });
  } catch (err) {
    console.error('[ap] list invoices failed:', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// GET /ed-queue — the owner's approval to-do: every bill a manager has already
// approved that is now waiting on Ed to release for payment, across ALL
// communities, on one screen. Owner-only. (Ed 2026-08-29.)
router.get('/ed-queue', async (req, res) => {
  const { requireOwner } = require('./_require_admin');
  const owner = await requireOwner(req, res);
  if (!owner) return;
  try {
    const { data: invs, error } = await supabase.from('ap_invoices')
      .select('id, community_id, vendor_id, vendor_invoice_number, invoice_date, due_date, total_cents, posting_journal_entry_id, status, vendors(name), communities(name), ap_invoice_approvals(action, user_name, created_at)')
      .eq('status', 'awaiting_approval')
      .order('due_date', { ascending: true, nullsFirst: false })
      .limit(500);
    if (error) throw error;
    const waiting = [];
    // Only associations whose books trustEd keeps (lib/accounting/ownership).
    const notOurs = await require('../lib/accounting/ownership').financialsDisabledIds(supabase);
    for (const inv of (invs || [])) {
      if (notOurs.has(inv.community_id)) continue;
      const appr = inv.ap_invoice_approvals || [];
      const mgr = appr.find((a) => a.action === 'approved');
      const released = appr.find((a) => a.action === 'released_for_payment');
      if (!mgr || released) continue; // only manager-approved, not yet released
      waiting.push({
        id: inv.id,
        community_id: inv.community_id || null,
        community: (inv.communities && inv.communities.name) || null,
        vendor: (inv.vendors && inv.vendors.name) || null,
        invoice_number: inv.vendor_invoice_number || null,
        invoice_date: inv.invoice_date || null,
        due_date: inv.due_date || null,
        total_cents: Number(inv.total_cents || 0),
        manager: mgr.user_name || null,
        manager_at: mgr.created_at || null,
      });
    }
    const total = waiting.reduce((a, i) => a + i.total_cents, 0);

    // Cash to release: does each community's operating cash cover the bills
    // waiting on Ed there? Answered at the moment of release, because that's the
    // only moment it can stop a payment the account can't cover. (Ed 2026-08-29.)
    const byCommunity = {};
    for (const w of waiting) {
      const key = w.community_id || w.community || 'unknown';
      if (!byCommunity[key]) byCommunity[key] = { community: w.community, community_id: w.community_id, pending_cents: 0, count: 0, operating_cash_cents: null };
      byCommunity[key].pending_cents += w.total_cents;
      byCommunity[key].count += 1;
    }
    try {
      const ids = [...new Set(waiting.map((w) => w.community_id).filter(Boolean))];
      if (ids.length) {
        // Available cash = operating PLUS the ICS operating sweep (Ed 2026-08-29).
        // Match by name (operating + cash) so it survives the 4-digit vs 5-digit
        // account numbering across migrated communities, and excludes reserve
        // cash, ICS reserve, money market, and expense accounts.
        const { data: coa } = await supabase.from('chart_of_accounts')
          .select('community_id, account_number')
          .in('community_id', ids).ilike('account_name', '%operating%').ilike('account_name', '%cash%');
        const opNums = {}; // community_id -> Set(account_number)
        for (const a of (coa || [])) { (opNums[a.community_id] = opNums[a.community_id] || new Set()).add(String(a.account_number)); }
        const allNums = [...new Set((coa || []).map((a) => String(a.account_number)))];
        if (allNums.length) {
          const { data: tb } = await supabase.from('v_trial_balance')
            .select('community_id, account_number, total_debits_cents, total_credits_cents')
            .in('community_id', ids).in('account_number', allNums);
          for (const r of (tb || [])) {
            const set = opNums[r.community_id];
            const b = byCommunity[r.community_id];
            if (b && set && set.has(String(r.account_number))) {
              b.operating_cash_cents = (b.operating_cash_cents || 0) + (Number(r.total_debits_cents || 0) - Number(r.total_credits_cents || 0));
            }
          }
        }
      }
    } catch (e) { /* cash context best-effort */ }
    const cash = Object.values(byCommunity)
      .map((b) => ({ ...b, covered: b.operating_cash_cents != null ? b.operating_cash_cents >= b.pending_cents : null }))
      .sort((a, b) => (a.covered === false ? -1 : 1) - (b.covered === false ? -1 : 1) || b.pending_cents - a.pending_cents);

    res.json({ count: waiting.length, total_cents: total, invoices: waiting, cash });
  } catch (err) {
    console.error('[ap] ed-queue failed:', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// GET /manager-queue — "what is waiting on ME, across every community."
//
// Ed: "where is the manager review button". It was on staff screens, but the AP
// queue is community-scoped and nothing computed the approval path outside the
// detail modal — so a manager had to open every bill in all seven communities
// to find the four that needed them. Nobody does that, so nothing ever got
// approved and every bill fell through to "release anyway". A control nobody is
// routed to isn't a control. This is the route. (Ed 2026-07-15.)
// GET /w9-queue (Issue #14): the W-9 compliance queue, one row per vendor with
// association detail. Read-only and derived from stored facts (lib/tax/w9_queue);
// informational, never blocks a payment. ?year= defaults to the current year.
router.get('/w9-queue', async (req, res) => {
  try {
    const year = Number(req.query.year) || new Date().getFullYear();
    if (year < 2020 || year > 2100) return res.status(400).json({ error: 'invalid_year' });
    const q = await require('../lib/tax/w9_queue').loadW9Queue(supabase, { year });
    res.json({ ok: true, ...q });
  } catch (err) {
    console.error('[ap] w9-queue failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

router.get('/manager-queue', async (req, res) => {
  try {
    const { data: invs, error } = await supabase.from('ap_invoices')
      .select('id, community_id, vendor_id, vendor_invoice_number, invoice_date, due_date, total_cents, approval_path, approval_path_reason, approval_path_why, coded_gl_account_id, posting_journal_entry_id, vendors(name), communities(name), ap_invoice_approvals(action, user_name, created_at)')
      .eq('status', 'awaiting_approval')
      .order('due_date', { ascending: true, nullsFirst: false })
      .limit(500);
    if (error) throw error;

    // Credits are a LIVE overlay, never baked into the stored path: a credit
    // recorded today must hold a bill that was stored as 'release' last week.
    // One query for every open credit beats one per invoice.
    const { data: credits } = await supabase.from('vendor_credits_expected')
      .select('id, community_id, vendor_id, vendor_name, reason, expected_cents')
      .eq('status', 'expected');
    const creditFor = (inv) => (credits || []).filter((c) => c.community_id === inv.community_id
      && (c.vendor_id ? c.vendor_id === inv.vendor_id
        : (c.vendor_name && inv.vendors && String(inv.vendors.name || '').toLowerCase().includes(String(c.vendor_name).toLowerCase().slice(0, 12)))));

    const { approvalPath } = require('../lib/ap/approval_policy');
    const out = [];
    const notOurs = await require('../lib/accounting/ownership').financialsDisabledIds(supabase);
    for (const inv of (invs || [])) {
      if (notOurs.has(inv.community_id)) continue; // books not kept in trustEd
      if ((inv.ap_invoice_approvals || []).some((a) => a.action === 'approved')) continue; // a manager already vouched
      const open = creditFor(inv);
      let path = inv.approval_path;
      let reason = inv.approval_path_reason;
      let why = inv.approval_path_why;
      let creditHold = false;
      if (open.length) {
        // A credit outranks the stored verdict, always.
        const p = approvalPath(null, open);
        path = 'manager_review'; reason = p.reason; why = p.why; creditHold = true;
      } else if (!path) {
        // Never routed (pre-migration bill, or the intake decision failed).
        // Unrouted fails toward MORE scrutiny, not less.
        path = 'manager_review';
        reason = 'This bill was never routed — no approval path was recorded for it. A manager confirms it before release.';
        why = 'no approval path on record';
      }
      if (path !== 'manager_review') continue;
      out.push({
        id: inv.id, community_id: inv.community_id, community: inv.communities && inv.communities.name,
        vendor: (inv.vendors && inv.vendors.name) || null, vendor_invoice_number: inv.vendor_invoice_number,
        invoice_date: inv.invoice_date, due_date: inv.due_date, total_cents: inv.total_cents,
        reason, why, credit_hold: creditHold,
        coded: !!inv.coded_gl_account_id, posted: !!inv.posting_journal_entry_id,
      });
    }
    res.json({ ok: true, count: out.length, invoices: out });
  } catch (err) { console.error('[ap] manager-queue failed:', err); res.status(500).json({ error: safeErrorMessage(err) }); }
});

router.get('/invoices/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const [{ data: invoice }, { data: lines }, { data: approvals }] = await Promise.all([
      // coded_account: "✓ coded" without naming the account is useless — you
      // can't confirm a coding you can't see. (Ed 2026-07-15.)
      supabase.from('ap_invoices').select('*, vendors(name, category, payee_name, remit_address_line1, remit_city, remit_state, remit_zip), coded_account:coded_gl_account_id(account_number, account_name, account_type)').eq('id', id).maybeSingle(),
      supabase.from('ap_invoice_lines').select('*, chart_of_accounts(account_number, account_name)').eq('invoice_id', id).order('line_number'),
      supabase.from('ap_invoice_approvals').select('*').eq('invoice_id', id).order('created_at'),
    ]);
    if (!invoice) return res.status(404).json({ error: 'not_found' });
    // What IS this bill, per the community's own books? A recurring landscaping
    // charge and a first-time $11k invoice are different risks — say which this
    // is, and flag it when a recurring bill isn't like the others. (Ed 2026-07-15.)
    let recurrence = null;
    try {
      const { getRecurrenceProfile } = require('../lib/ap/recurring');
      recurrence = await getRecurrenceProfile({
        vendorId: invoice.vendor_id || null,
        vendorName: (invoice.vendors && invoice.vendors.name) || invoice.vendor_name || null,
        communityId: invoice.community_id,
        totalCents: invoice.total_cents,
      });
    } catch (e) { console.warn('[ap] recurrence profile skipped:', e.message); }
    // Does this vendor owe this community a credit? Asked HERE, at the moment of
    // payment, because that's the only moment it can still stop the money.
    let openCredits = [];
    try {
      const { openCreditsFor } = require('../lib/ap/vendor_credits');
      openCredits = await openCreditsFor({
        communityId: invoice.community_id, vendorId: invoice.vendor_id || null,
        vendorName: (invoice.vendors && invoice.vendors.name) || invoice.vendor_name || null,
      });
    } catch (e) { console.warn('[ap] open credits lookup skipped:', e.message); }
    // ...and did the vendor already APPLY it, right there on the bill? Telling Ed
    // to chase a credit that's on the invoice in front of him is how a control
    // gets ignored. (Ed 2026-07-15.)
    let appliedCredit = null;
    // A discount printed on the order (free shipping, a promotion) reduces the purchase.
    // It is shown as a discount, never as a credit the vendor owes us. (Ed 2026-12-01.)
    let purchaseDiscount = null;
    try {
      const { detectAppliedCredits } = require('../lib/ap/credit_match');
      const r = detectAppliedCredits(lines || [], openCredits);
      if (r.applied) appliedCredit = r;
      if (r.discount_lines && r.discount_lines.length) purchaseDiscount = { cents: r.discount_cents, note: r.discount_note, lines: r.discount_lines.map((l) => ({ line_number: l.line_number, description: l.description, amount_cents: l.amount_cents })) };
    } catch (e) { console.warn('[ap] applied-credit check skipped:', e.message); }
    // Which approval path: consistent + recurring -> Ed releases directly;
    // anything else (or an owed credit) -> a manager vouches first. (Ed 2026-07-15.)
    // Vantaca-cutover statement? If the bill lists prior payments (already posted
    // in Vantaca) that net to the balance due, those negatives are NOT credits —
    // they're history. Label them so, record only the balance due, and don't
    // frame them as a vendor credit we're owed. (Ed 2026-07-28.)
    let statement = { is_statement: false };
    let outLines = lines || [];
    try {
      const { classifyStatement } = require('../lib/ap/statement_lines');
      const cl = classifyStatement(lines || []);
      if (cl.is_statement) {
        outLines = (lines || []).map((l) => cl.isPriorLine(l)
          ? { ...l, prior_payment: true, prior_payment_note: 'Prior payment already recorded in Vantaca — not posted here. We record only the balance due.' }
          : l);
        statement = {
          is_statement: true,
          prior_payment_cents: cl.prior_payment_cents,        // negative
          balance_due_cents: invoice.total_cents,
          note: `This bill is a statement carrying prior payments already recorded in Vantaca (${(cl.prior_payment_cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' })}). We record only the balance due, ${(invoice.total_cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' })}; the rest stays as posted in Vantaca.`,
        };
        // A prior payment is not a vendor credit we're owed — drop that framing.
        openCredits = [];
        appliedCredit = null;
      }
    } catch (e) { console.warn('[ap] statement classify skipped:', e.message); }
    let policy = null;
    try { policy = require('../lib/ap/approval_policy').approvalPath(recurrence, openCredits); }
    catch (e) { console.warn('[ap] approval policy skipped:', e.message); }
    // Everything filed against this bill, not just the primary invoice.
    // Best-effort: the table arrives with migration 381, and a bill with no
    // extra documents is the normal case, so its absence must not break the
    // detail screen. (Ed 2026-08-21: "is there a way to add invoice to this
    // screen so it goes to this invoices?")
    let documents = [];
    try {
      const { data: docs, error: dErr } = await supabase.from('ap_invoice_documents')
        .select('id, kind, label, storage_path, file_name, file_size_bytes, added_at')
        .eq('invoice_id', invoice.id)
        .order('added_at', { ascending: true });
      if (dErr) throw dErr;
      documents = docs || [];
    } catch (e) {
      if (!/does not exist|schema cache/i.test(e.message || '')) {
        console.warn('[ap] invoice documents lookup failed:', e.message);
      }
    }

    // Prior-period restatement (vendor restacks paid prior months as positive
    // "Outstanding Invoice" lines). Surface it so the detail can offer the
    // one-click "pay current month only" hold. Only meaningful while unpaid.
    let restatement = { is_restatement: false };
    try {
      const { classifyRestatement } = require('../lib/ap/statement_lines');
      const rr = classifyRestatement(lines || []);
      if (rr.is_restatement && !invoice.paid_at) {
        restatement = {
          is_restatement: true,
          held_line_numbers: [...rr.held_line_numbers],
          current_cents: rr.current_cents,
          held_cents: rr.held_cents,
          prior_period_count: rr.prior_period_count,
          has_adjustment: rr.has_adjustment,
        };
      }
    } catch (e) { console.warn('[ap] restatement classify skipped:', e.message); }

    // Payment history with who recorded each payment (migration 622) and the unapproved-paid escalation.
    let payments = [];
    try {
      const { data: apps, error: apErr } = await supabase.from('ap_payment_applications').select('payment_id, applied_cents').eq('invoice_id', id);
      if (apErr) throw apErr;
      const pids = [...new Set((apps || []).map((a) => a.payment_id).filter(Boolean))];
      if (pids.length) {
        const { data: pays, error: pErr } = await supabase.from('ap_payments').select('*').in('id', pids);
        if (pErr) throw pErr;
        payments = (pays || []).map((p) => ({ id: p.id, payment_date: p.payment_date, amount_cents: p.amount_cents, applied_cents: (apps.find((a) => a.payment_id === p.id) || {}).applied_cents,
          payment_method: p.payment_method, check_number: p.check_number, bank_account_id: p.bank_account_id, status: p.status,
          actor_kind: p.actor_kind || null, actor_name: p.actor_name || (p.actor_kind ? null : 'not recorded'), recorded_at: p.recorded_at || p.created_at, payment_activity: p.payment_activity || null,
          bank_transaction_id: p.bank_transaction_id || null, receipt_document_id: p.receipt_document_id || null, confirmation_ref: p.confirmation_ref || null,
          recorded_on_unapproved_bill: p.recorded_on_unapproved_bill === true })).sort((a, b) => String(a.payment_date).localeCompare(String(b.payment_date)));
      }
    } catch (e) { console.warn('[ap] payment history read failed', { invoice_id: id, error: e.message }); }
    // The association's bank accounts, so "Record payment already made" names the account the money left from.
    let bank_accounts = [];
    try {
      const { data: bas, error: baErr } = await supabase.from('bank_accounts').select('id, account_nickname, account_last4, gl_account_number, is_active').eq('community_id', invoice.community_id);
      if (baErr) throw baErr;
      bank_accounts = (bas || []).filter((b) => b.is_active !== false).sort((a, b) => String(a.account_nickname || '').localeCompare(String(b.account_nickname || '')));
    } catch (e) { console.warn('[ap] bank accounts read failed', { invoice_id: id, error: e.message }); }
    const paidLive = payments.some((p) => p.status !== 'voided');
    let releases = approvals || [];
    try { releases = [...releases, ...(await require('../lib/ap/payment_controls').releaseRecords(supabase, [id])).filter((r) => r.action === 'opening_ap_cleared')]; } catch (e) { console.warn('[ap] release records read failed', { invoice_id: id, error: e.message }); }
    const payment_escalation = paidLive && !require('../lib/ap/payment_controls').billApproved(invoice, releases)
      ? { needs_approval_after_payment: true, detail: 'A payment was recorded on this bill before anyone approved it. It is escalated for approval; recording the payment did not approve the bill.' } : null;
    res.json({ invoice, lines: outLines, approvals: approvals || [], recurrence, policy, open_credits: openCredits, applied_credit: appliedCredit, purchase_discount: purchaseDiscount, statement, restatement, documents, payments, payment_escalation, bank_accounts });
  } catch (err) {
    console.error('[ap] invoice detail failed:', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// 1099 W-9 projection for a bill being approved (Issue #14): approval never
// blocks; if PAYING this bill would need a W-9 first, say so now. Never throws.
async function approvalTaxNote(id) {
  try {
    const { data: b, error } = await supabase.from('ap_invoices').select('id, vendor_id, community_id, total_cents, amount_paid_cents').eq('id', id).maybeSingle();
    if (error || !b) return null;
    const m = await require('../lib/tax/payment_gate').projectBills(supabase, [{ id: b.id, vendor_id: b.vendor_id, community_id: b.community_id, balance_cents: (b.total_cents || 0) - (b.amount_paid_cents || 0) }], { initiation: 'approve' });
    const ev = m.get(b.id);
    return ev && require('../lib/tax/payment_gate').FLAG.has(ev.decision) ? { decision: ev.decision, reason: ev.reason } : null;
  } catch (_) { return null; }
}

// POST /invoices/:id/tax-category  { category | null, note }  (Issue #14)
// The bill's 1099 reporting category decides which threshold applies (e.g.
// attorney fees for services: $2,000 NEC in 2026; gross proceeds paid to an
// attorney, IRC 6045(f): $600 MISC). NULL = the vendor default. Admin only;
// not for paid/partially paid/voided bills (history stays as it was). Every
// change is audited by migration 477's trigger.
router.post('/invoices/:id/tax-category', express.json(), async (req, res) => {
  const { requireAdmin } = require('./_require_admin');
  const admin = await requireAdmin(req, res); if (!admin) return;
  try {
    const { CATEGORIES } = require('../lib/tax/info_reporting');
    const cat = (req.body || {}).category == null || (req.body || {}).category === '' ? null : String(req.body.category);
    if (cat !== null && !CATEGORIES[cat]) return res.status(400).json({ error: 'invalid_category', detail: `category must be one of ${Object.keys(CATEGORIES).join(', ')}, or empty for the vendor default` });
    const { data: inv, error: ie } = await supabase.from('ap_invoices').select('id, status, amount_paid_cents').eq('id', req.params.id).maybeSingle();
    if (ie) throw ie;
    if (!inv) return res.status(404).json({ error: 'not_found' });
    // Locked once ANY payment has been applied, whatever the status says (a stale
    // status must not reopen history). Migration 477 enforces the same in the DB.
    const { data: apps, error: ae } = await supabase.from('ap_payment_applications').select('id').eq('invoice_id', inv.id).limit(1);
    if (ae) throw ae;
    if (['paid', 'partially_paid', 'voided'].includes(inv.status) || (inv.amount_paid_cents || 0) > 0 || (apps && apps.length)) {
      return res.status(409).json({ error: 'category_locked', detail: 'This bill has a payment recorded (or is voided); its 1099 category is part of history and is not changed here.' });
    }
    const { data, error } = await supabase.from('ap_invoices').update({ tax_reporting_category: cat }).eq('id', inv.id).select('id, tax_reporting_category').single();
    if (error) throw error;
    console.log(`[ap] tax category for ${inv.id} -> ${cat || '(vendor default)'} by ${admin.email || admin.full_name || 'admin'}${req.body && req.body.note ? ': ' + String(req.body.note).slice(0, 200) : ''}`);
    res.json({ ok: true, invoice: data });
  } catch (err) { console.error('[ap] tax category failed:', err.message); res.status(500).json({ error: safeErrorMessage(err) }); }
});

// POST /invoices/:id/approve — TWO-KEY approval (Ed 2026-07-15).
//   Key 1 (manager: staff/assistant) — attests the bill is legitimate. Records
//     WHO and WHEN. Does NOT release money.
//   Key 2 (admin: Ed) — releases it for payment. Requires key 1 first, so one
//     person can never both vouch for a bill and pay it. That separation IS the
//     control; the rest is bookkeeping.
//
// The approver is taken from the SESSION, never req.body. This endpoint used to
// accept user_id/user_name from the request body, so "who approved" was whatever
// the client claimed — a forgeable audit trail makes a two-key control theater.
router.post('/invoices/:id/approve', express.json(), async (req, res) => {
  try {
    const { id } = req.params;
    const { resolveUserRole } = require('./users');
    const ctx = await resolveUserRole(req);
    if (!ctx || !ctx.supabaseUserId) return res.status(401).json({ error: 'sign_in_required', detail: 'Sign in to approve invoices.' });
    if (ctx.user && ctx.user.is_active === false) return res.status(403).json({ error: 'account_deactivated' });
    const userId = (ctx.user && ctx.user.id) || null;
    const userName = (ctx.user && (ctx.user.full_name || ctx.user.email)) || 'staff';
    const isAdmin = ctx.role === 'admin';
    const notes = (req.body || {}).notes || null;

    const { data: inv } = await supabase.from('ap_invoices').select('id, community_id, status, total_cents, posting_journal_entry_id').eq('id', id).maybeSingle();
    if (!inv) return res.status(404).json({ error: 'not_found' });
    if (inv.status === 'voided') return res.status(400).json({ error: 'voided', detail: 'This invoice was voided.' });
    { const own = await require('../lib/accounting/ownership').accountingStatusFor(supabase, inv.community_id);
      if (!own.enabled) return res.status(409).json({ error: 'financials_not_enabled', code: own.code, detail: own.reason }); }
    if (!inv.posting_journal_entry_id) return res.status(400).json({ error: 'not_coded', detail: 'Code the expense account first — an uncoded bill has no journal entry to approve.' });

    const { data: prior } = await supabase.from('ap_invoice_approvals')
      .select('action, user_id, user_name, created_at').eq('invoice_id', id).order('created_at');
    const mgr = (prior || []).find((a) => a.action === 'approved');

    // ---- Key 1: manager ----
    if (!isAdmin) {
      if (mgr) return res.json({ ok: true, stage: 'manager_approved', already: true, manager: mgr });
      if (String((req.body || {}).decision || '').toLowerCase() === 'no') {
        await supabase.from('ap_invoice_approvals').insert({ invoice_id: id, action: 'rejected', user_id: userId, user_name: userName, amount_at_time_cents: inv.total_cents, notes });
        await supabase.from('ap_invoices').update({ status: 'disputed' }).eq('id', id);
        return res.json({ ok: true, stage: 'manager_rejected', by: userName });
      }
      await supabase.from('ap_invoice_approvals').insert({ invoice_id: id, action: 'approved', user_id: userId, user_name: userName, amount_at_time_cents: inv.total_cents, notes });
      return res.json({ ok: true, stage: 'manager_approved', by: userName, at: new Date().toISOString(), tax_reporting: await approvalTaxNote(id) });
    }

    // ---- Key 2: admin release ----
    // Ed releases every payment before a check is cut or an ACH goes out. He CAN
    // release without a manager approval — but WHY that was fine differs, and the
    // audit note has to say which:
    //   * recurring + consistent  -> the light path is the DESIGNED route, not a
    //                                deviation. Record the reason it qualified.
    //   * one-off / not consistent -> this IS a deviation from the two-key path.
    //                                Record it plainly as one.
    // A trail that says "released without manager approval" on a routine
    // landscaping bill is noise; a trail that says nothing on a $11k one-off is
    // a lie. (Ed 2026-07-15.)
    const solo = !mgr;
    let policy = null;
    if (solo) {
      try {
        const { getRecurrenceProfile } = require('../lib/ap/recurring');
        const { data: full } = await supabase.from('ap_invoices').select('vendor_id, community_id, total_cents, vendors(name)').eq('id', id).maybeSingle();
        const rec = await getRecurrenceProfile({
          vendorId: full && full.vendor_id, vendorName: full && full.vendors && full.vendors.name,
          communityId: full && full.community_id, totalCents: full && full.total_cents,
        });
        policy = require('../lib/ap/approval_policy').approvalPath(rec);
      } catch (e) { console.warn('[ap] release policy note skipped:', e.message); }
    }
    const soloNote = policy && policy.path === 'release'
      ? `Released by admin on the light path — ${policy.why}.`
      : `Released by admin WITHOUT a manager approval${policy ? ` — ${policy.why}` : ''}.`;
    const finalNotes = solo ? [notes, soloNote].filter(Boolean).join(' — ') : notes;
    const result = await approveInvoice({ invoice_id: id, user_id: userId, user_name: userName, notes: finalNotes, action: 'released_for_payment' });
    return res.json({
      ...result, stage: 'released_for_payment', by: userName, tax_reporting: await approvalTaxNote(id),
      manager_approved_by: mgr ? (mgr.user_name || null) : null,
      solo_release: solo, path: policy ? policy.path : null,
    });
  } catch (err) {
    if (err.code === 'invalid_input' || err.code === 'invalid_state' || err.code === 'not_found' || err.code === 'before_gl_cutover') {
      return res.status(400).json({ error: err.message, code: err.code });
    }
    console.error('[ap] approve invoice failed:', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// POST /invoices/:id/void — discard a duplicate / erroneous invoice (vendor sent
// another copy). Reverses the AP accrual with an offsetting entry (never a hard
// delete) and marks it voided, so it drops out of payables and never hits a check
// run. Cannot void something already paid. (Ed 2026-07-14.)
// POST /invoices/:id/add-convenience-fee — staff adds the (usually $1) fee to an
// invoice by hand, so they don't have to wait for the auto path (MUD ACH bills).
// Idempotent; posts the GL delta if the bill already accrued. (Ed 2026-09-03.)
// Pre-cutover review (mig 458): an invoice dated before the community's GL
// cutover was not auto-posted. The reviewer decides:
//   ALREADY_IN_CONVERTED_BOOKS  no GL posting
//   NOT_IN_CONVERTED_BOOKS      post the accrual effective gl_cutover_date
//   NEEDS_REVIEW                undecided; stays out of the GL
router.post('/invoices/:id/cutover-review', express.json(), async (req, res) => {
  try {
    const { resolveUserRole } = require('./users');
    const ctx = await resolveUserRole(req);
    if (!ctx || !ctx.supabaseUserId) return res.status(401).json({ error: 'sign_in_required', detail: 'Sign in to review invoices.' });
    if (ctx.user && ctx.user.is_active === false) return res.status(403).json({ error: 'account_deactivated' });
    const reviewedBy = (ctx.user && (ctx.user.full_name || ctx.user.email)) || 'staff';
    const { decision, notes } = req.body || {};
    const { reviewPreCutoverInvoice } = require('../lib/ap/cutover_review');
    const out = await reviewPreCutoverInvoice(supabase, { invoiceId: req.params.id, decision, reviewedBy, notes });
    res.json(out);
  } catch (err) {
    if (['invalid_input', 'invalid_state', 'not_found', 'before_gl_cutover'].includes(err.code)) {
      return res.status(err.code === 'not_found' ? 404 : 400).json({ error: err.message, code: err.code });
    }
    console.error('[ap] cutover review failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

router.post('/invoices/:id/add-convenience-fee', express.json(), async (req, res) => {
  try {
    const { id } = req.params;
    let by = 'staff';
    try { const { resolveUserRole } = require('./users'); const ctx = await resolveUserRole(req); by = (ctx && ctx.user && (ctx.user.full_name || ctx.user.email)) || 'staff'; } catch (_) {}
    const amountCents = (req.body && Number(req.body.amount_cents)) || 0;   // 0 = use vendor setting / $1
    const { addConvenienceFeeToInvoice } = require('../lib/ap/add_convenience_fee');
    const out = await addConvenienceFeeToInvoice(supabase, { invoiceId: id, amountCents, by, confirmNotIncluded: !!(req.body && req.body.confirm_not_included), evidence: (req.body && req.body.evidence) || null });
    if (!out.ok) return res.status(out.error === 'not_found' ? 404 : 400).json({ error: out.error });
    res.json(out);
  } catch (err) {
    console.error('[ap] add convenience fee failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /vendor-credits { community_id, vendor_id, credit_reference, credit_date, amount_cents, credit_account_id, reason, evidence }
// A credit the vendor gave the association (credit memo, or a prior credit netted on a statement). Posts nothing.
router.post('/vendor-credits', express.json({ limit: '32kb' }), async (req, res) => {
  try {
    const b = req.body || {};
    const actor = (req.session && req.session.user && req.session.user.email) || b.actor_name || null;
    if (!actor) return res.status(400).json({ error: 'actor_required' });
    const out = await require('../lib/accounting/ap_vendor_credits').recordVendorCredit(supabase, { ...b, actor_name: actor, actor_user_id: (req.user && req.user.id) || null });
    res.json({ ok: true, credit: out });
  } catch (err) {
    if (err.code === 'invalid_input') return res.status(400).json({ error: err.message });
    console.error('[ap] record vendor credit failed:', err.message); res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// POST /vendor-credits/:id/apply { invoice_id, amount_cents, posting_date, reason, evidence }
// Applies the credit to one posted, open bill of the same vendor through the engine (Dr AP / Cr the credit's account).
router.post('/vendor-credits/:id/apply', express.json({ limit: '32kb' }), async (req, res) => {
  try {
    const b = req.body || {};
    const who = await paymentActor(req, res); if (!who) return;
    const actor = who.email || who.name;
    const out = await require('../lib/accounting/ap_vendor_credits').applyVendorCredit(supabase, { vendor_credit_id: req.params.id, invoice_id: b.invoice_id, amount_cents: Number(b.amount_cents), posting_date: b.posting_date, actor, reason: b.reason, evidence: b.evidence });
    await require('../lib/ap/payment_controls').nameEngineActor(supabase, out && out.payment_id, who);
    res.json({ ok: true, ...out });
  } catch (err) {
    const code = err.code === 'not_found' ? 404 : ['invalid_input', 'invalid_state', 'period_closed', 'control_account'].includes(err.code) ? 409 : 500;
    if (code === 500) console.error('[ap] apply vendor credit failed:', err.message);
    res.status(code).json({ error: code === 500 ? safeErrorMessage(err) : err.message, code: err.code || null });
  }
});

// POST /payments/:id/void — void a recorded ACH / automatic-draft / card payment through the engine (reversal,
// payment voided, its bills reopened from the subsidiary ledger). Checks are voided from the check register.
// POST /invoices/:id/restore { reason, evidence, posting_date? } — a bill voided in error re-posted through the engine
// (the void kept and linked; a pre-cutover bill posts at the cutover flagged prior-period). Migration 610.
router.post('/invoices/:id/restore', express.json({ limit: '32kb' }), async (req, res) => {
  try {
    const b = req.body || {};
    const actor = (req.session && req.session.user && req.session.user.email) || b.actor || null;
    if (!actor) return res.status(400).json({ error: 'actor_required' });
    const out = await require('../lib/accounting/ap_restore').restoreVoidedInvoice(supabase, { invoice_id: req.params.id, actor, reason: b.reason, evidence: b.evidence, posting_date: b.posting_date || null });
    res.json({ ok: true, ...out });
  } catch (err) {
    const code = err.code === 'not_found' ? 404 : ['invalid_input', 'invalid_state', 'period_closed', 'control_account'].includes(err.code) ? 409 : 500;
    if (code === 500) console.error('[ap] restore bill failed:', err.message);
    res.status(code).json({ error: code === 500 ? safeErrorMessage(err) : err.message });
  }
});

// POST /payments/attach-existing { community_id, journal_entry_line_id, payment: { payment_method, check_number, bank_account_id, payment_date }, applications: [{ invoice_id, applied_cents }], reason, evidence }
// A payment already in the GL (posted to AP before the engine) attached to its bills; posts nothing. Migration 610.
router.post('/payments/attach-existing', express.json({ limit: '32kb' }), async (req, res) => {
  try {
    const b = req.body || {};
    const who = await paymentActor(req, res); if (!who) return;
    const actor = who.email || who.name;
    const out = await require('../lib/accounting/ap_restore').attachExistingPayment(supabase, { community_id: b.community_id, journal_entry_line_id: b.journal_entry_line_id, payment: b.payment || {}, applications: b.applications, actor, reason: b.reason, evidence: b.evidence });
    await require('../lib/ap/payment_controls').nameEngineActor(supabase, out && (out.payment_id || out.id), who);
    res.json({ ok: true, ...out });
  } catch (err) {
    const code = err.code === 'invalid_input' ? 409 : 500;
    if (code === 500) console.error('[ap] attach existing payment failed:', err.message);
    res.status(code).json({ error: code === 500 ? safeErrorMessage(err) : err.message });
  }
});

router.post('/payments/:id/void', express.json({ limit: '8kb' }), async (req, res) => {
  try {
    const reason = String((req.body || {}).reason || '').trim();
    if (reason.length < 5) return res.status(400).json({ error: 'reason_required' });
    const who = await paymentActor(req, res); if (!who) return;
    const actor = who.email || who.name;
    const out = await require('../lib/accounting/ap_payment_void').voidPayment(supabase, { payment_id: req.params.id, reason, actor });
    res.json({ ok: true, ...out });
  } catch (err) {
    const code = err.code === 'not_found' ? 404 : ['invalid_state', 'period_closed', 'invalid_input'].includes(err.code) ? 409 : 500;
    if (code === 500) console.error('[ap] payment void failed:', err.message);
    res.status(code).json({ error: code === 500 ? safeErrorMessage(err) : err.message, code: err.code || null });
  }
});

router.post('/invoices/:id/void', express.json(), async (req, res) => {
  try {
    const { id } = req.params;
    const { data: inv } = await supabase.from('ap_invoices').select('*').eq('id', id).maybeSingle();
    if (!inv) return res.status(404).json({ error: 'not_found' });
    if (inv.status === 'voided') return res.json({ ok: true, already_voided: true });
    if (inv.status === 'paid' || (inv.amount_paid_cents || 0) > 0) return res.status(400).json({ error: 'cannot_void_paid', detail: 'A payment is recorded on this invoice — void the payment first.' });
    // A legal bill-back posted from this invoice would survive the void and
    // leave the owner charged for a voided bill (migration 508).
    if (await require('../lib/legal/treatment').livePostingsForInvoice(supabase, id)) return res.status(409).json({ error: 'legal_postings_live', detail: 'Homeowner legal charges were posted from this invoice. Reverse them in Legal Invoice Review first.' });
    const reason = String((req.body || {}).reason || 'Duplicate / discarded').slice(0, 200);
    if (inv.posting_journal_entry_id) {
      try { const { voidJournalEntry } = require('../lib/accounting/posting'); await voidJournalEntry({ journal_entry_id: inv.posting_journal_entry_id, void_reason: `AP invoice voided: ${reason}` }); }
      catch (e) { console.warn('[ap] void accrual reversal failed:', e.message); }
    }
    // Control accounts (2026-11-29): the void is recorded by the engine from the subsidiary ledger (nothing paid, accrual voided).
    const { error: rcErr } = await supabase.rpc('gl_ap_reconcile_invoice', { p_invoice: id, p_void: true, p_reason: reason });
    if (rcErr && /gl_ap_reconcile_invoice|PGRST202|42883/.test(`${rcErr.code} ${rcErr.message}`)) await supabase.from('ap_invoices').update({ status: 'voided', voided_at: new Date().toISOString(), voided_reason: reason }).eq('id', id);
    else if (rcErr) return res.status(409).json({ error: 'void_refused', detail: rcErr.message });
    res.json({ ok: true });
  } catch (err) { console.error('[ap] void failed:', err); res.status(500).json({ error: safeErrorMessage(err) }); }
});

// POST /invoices/:id/mark-paid — RECORD a payment that ALREADY HAPPENED outside a check run (ACH, automatic draft,
// debit/credit card, wire). Records the payment (Dr AP / Cr Cash) so the payable clears; no check is cut.
// (Ed 2026-07-14.) Payment controls (Ed 2026-12-01, migration 622):
//   * who records it is the signed-in staff member (never the request body);
//   * payment_date is the ACTUAL date the money moved: required, never in the future. A future automatic draft is
//     SCHEDULED on the bill (POST /invoices/:id/schedule-autodraft) and posts nothing until it clears;
//   * bank_account_id is required (a card payment with none named draws on the association's one debit-card
//     account; never Operating Cash by default);
//   * evidence is required: bank_transaction_id (the bank line), receipt_document_id, confirmation_ref or check_number;
//   * an unapproved bill may be recorded (the money already left), and is flagged for approval: the bill is NOT
//     approved by this, and its approval fields are never touched.
router.post('/invoices/:id/mark-paid', express.json(), async (req, res) => {
  try {
    const { id } = req.params;
    const actor = await paymentActor(req, res); if (!actor) return;
    const b = req.body || {};
    const method = ['ach', 'credit_card', 'wire', 'cash', 'other'].includes(b.method) ? b.method : 'ach';
    const { data: inv } = await supabase.from('ap_invoices').select('*').eq('id', id).maybeSingle();
    if (!inv) return res.status(404).json({ error: 'not_found' });
    if (inv.status === 'voided') return res.status(400).json({ error: 'voided', detail: 'This invoice was voided.' });
    { const own = await require('../lib/accounting/ownership').accountingStatusFor(supabase, inv.community_id);
      if (!own.enabled) return res.status(409).json({ error: 'financials_not_enabled', code: own.code, detail: own.reason }); }
    const owed = (inv.total_cents || 0) - (inv.amount_paid_cents || 0);
    if (owed <= 0) return res.status(400).json({ error: 'nothing_due', detail: 'This invoice is already fully paid.' });
    const PCm = require('../lib/ap/payment_controls');
    const paymentDate = /^\d{4}-\d{2}-\d{2}$/.test(String(b.payment_date || '')) ? String(b.payment_date) : null;
    if (!paymentDate) return res.status(400).json({ error: 'payment_date_required', detail: 'Enter the date the payment actually left the bank.' });
    if (paymentDate > PCm.todayCentral()) {
      return res.status(409).json({ error: 'future_payment_date', code: 'future_payment_date',
        detail: `${paymentDate} has not happened yet. ${inv.is_ach_autopay ? 'Schedule the automatic draft instead: it posts nothing until the draft clears the bank.' : 'Record the payment on or after the day it is made.'}`,
        schedule_instead: !!inv.is_ach_autopay });
    }
    // Staff can override the amount when a credit/debit adjusts what was actually
    // paid (e.g. a vendor credit reduces the check). Defaults to the full owed.
    const override = Number(b.amount_cents);
    const amt = Number.isInteger(override) && override > 0 ? override : owed;
    // The bank account the payment left: the one named, else for a card payment the association's one
    // debit-card account (never Operating Cash by default; Ed 2026-12-01: the card draws on GL 1010).
    let bankAccountId = b.bank_account_id || null;
    if (!bankAccountId && require('../lib/ap/card_payments').isCardMethod(method)) {
      const { data: accts, error: aErr } = await supabase.from('bank_accounts').select('id, account_nickname, is_active').eq('community_id', inv.community_id);
      if (aErr) throw aErr;
      const card = require('../lib/ap/card_payments').cardAccountFor(accts || []);
      if (card) bankAccountId = card.id;
    }
    const result = await recordPayment({
      community_id: inv.community_id, vendor_id: inv.vendor_id, amount_cents: amt,
      payment_date: paymentDate, check_number: b.check_number || null,
      payment_method: method, applications: [{ invoice_id: id, applied_cents: amt }], bank_account_id: bankAccountId,
      actor, activity: 'recorded', recorded_via: inv.is_ach_autopay ? 'mark_paid_autodraft' : 'mark_paid',
      evidence: { bank_transaction_id: b.bank_transaction_id || null, receipt_document_id: b.receipt_document_id || null, confirmation_ref: b.confirmation_ref || null },
      source_reference: b.bank_transaction_id ? `bank:${b.bank_transaction_id}` : null,
      notes: `Already paid via ${method} (recorded, not check-printed)${amt !== owed ? ` — adjusted from ${(owed / 100).toFixed(2)}` : ''}`,
    });
    // The scheduled draft (if any) has now happened: clear the schedule (only when migration 622 is applied).
    if (inv.autodraft_scheduled_date) {
      const { error: sErr } = await supabase.from('ap_invoices').update({ autodraft_scheduled_date: null }).eq('id', id);
      if (sErr) console.warn('[ap] clearing the draft schedule failed', { invoice_id: id, error: sErr.message });
    }
    res.json({ ok: true, method, amount_cents: amt, ...result });
  } catch (err) {
    if (err.code === 'opening_ap_not_cleared') return res.status(409).json({ error: err.message, code: err.code, invoices: err.invoices || [] });
    if (err.code === 'invalid_input' || err.code === 'invalid_state' || err.code === 'before_gl_cutover') return res.status(400).json({ error: err.message, code: err.code });
    console.error('[ap] mark-paid failed:', err); res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// POST /invoices/:id/schedule-autodraft { draft_date } — the vendor will draft this bill on draft_date. SCHEDULED
// only: no payment row, no cash, no AP effect (Ed 2026-12-01: "Scheduled autodrafts must not reduce cash or Accounts
// Payable before the payment occurs"). The payment is recorded when the draft clears: from its bank line (Emma's
// automatic-draft recording) or with mark-paid on/after the date with evidence. { draft_date: null } clears it.
router.post('/invoices/:id/schedule-autodraft', express.json({ limit: '8kb' }), async (req, res) => {
  try {
    const actor = await paymentActor(req, res); if (!actor) return;
    const raw = (req.body || {}).draft_date;
    const draft = raw == null || raw === '' ? null : (/^\d{4}-\d{2}-\d{2}$/.test(String(raw)) ? String(raw) : undefined);
    if (draft === undefined) return res.status(400).json({ error: 'draft_date_invalid', detail: 'Use YYYY-MM-DD.' });
    const { data: inv, error } = await supabase.from('ap_invoices').select('*').eq('id', req.params.id).maybeSingle();
    if (error) throw error;
    if (!inv) return res.status(404).json({ error: 'not_found' });
    if (!('autodraft_scheduled_date' in inv)) return res.status(409).json({ error: 'migration_pending', detail: 'Scheduled drafts arrive with migration 622, which is not applied yet.' });
    if (['voided', 'paid'].includes(inv.status)) return res.status(409).json({ error: 'already_settled', detail: `This bill is ${inv.status}.` });
    if (draft && !inv.is_ach_autopay) return res.status(409).json({ error: 'not_autopay', detail: 'Only a bill paid by automatic draft can be scheduled. Switch it to ACH auto-draft first.' });
    const { data, error: uErr } = await supabase.from('ap_invoices').update({ autodraft_scheduled_date: draft, autodraft_scheduled_by: draft ? `${actor.name} (${actor.id})` : null, autodraft_scheduled_at: draft ? new Date().toISOString() : null })
      .eq('id', inv.id).select('id, autodraft_scheduled_date, autodraft_scheduled_by, autodraft_scheduled_at').maybeSingle();
    if (uErr) throw uErr;
    res.json({ ok: true, scheduled: data, posts_nothing: true });
  } catch (err) { console.error('[ap] schedule-autodraft failed:', err.message); res.status(500).json({ error: safeErrorMessage(err) }); }
});

// POST /invoices/:id/code — manually set (or change) the GL expense account when
// auto-coding didn't (no learned vendor mapping). Posts the accrual (Dr expense /
// Cr AP) so the bill is real, re-coding voids the prior accrual first, and teaches
// the vendor->GL map so it auto-codes next time. (Ed 2026-07-14.)
// POST /invoices/:id/change-community — move a bill to the right association
// when the platform (or the operator) put it on the wrong one. Clears the GL
// coding (it was on the old community's chart) so it re-codes, and LEARNS the
// account/vendor -> community map so the next one self-resolves. Blocks if the
// bill already posted a JE (void + re-enter instead). (Ed 2026-07-20.)
router.post('/invoices/:id/change-community', express.json(), async (req, res) => {
  try {
    const { id } = req.params;
    const community_id = (req.body || {}).community_id;
    const reviewed_by = (req.body || {}).reviewed_by || 'staff';
    if (!community_id) return res.status(400).json({ error: 'community_id_required' });
    const { data: inv } = await supabase.from('ap_invoices')
      .select('id, community_id, vendor_id, account_number, posting_journal_entry_id').eq('id', id).maybeSingle();
    if (!inv) return res.status(404).json({ error: 'not_found' });
    if (inv.posting_journal_entry_id) return res.status(409).json({ error: 'already_posted', detail: 'This bill already posted to the GL under the current association. Void it, then re-enter under the right one.' });
    if (inv.community_id === community_id) return res.json({ ok: true, unchanged: true });
    const { data, error } = await supabase.from('ap_invoices')
      .update({ community_id, coded_gl_account_id: null, updated_at: new Date().toISOString() })
      .eq('id', id).select('id, community_id').maybeSingle();
    if (error) throw error;
    try {
      const { learnMapping } = require('../lib/ap/vendor_community');
      await learnMapping({ accountNumber: inv.account_number, vendorId: inv.vendor_id, communityId: community_id, taughtByName: reviewed_by });
    } catch (e) { console.warn('[ap] learn on change-community skipped:', e.message); }
    res.json({ ok: true, invoice: data });
  } catch (err) { console.error('[ap] change-community failed:', err.message); res.status(500).json({ error: safeErrorMessage(err) }); }
});

// POST /invoices/:id/payment-method — switch a bill between check (manual) and
// ACH autopay. Autopay bills are EXCLUDED from check runs and can only be
// "recorded as auto-drafted", so a vendor wrongly flagged auto_pay_ach makes
// every one of its bills unpayable-by-check with no way for staff to correct it
// (Superior LawnCare — "we cut checks to Superior", Ed 2026-08-10). The flag
// lives on both the invoice (is_ach_autopay) and the vendor default
// (auto_pay_ach); a bill that already paid must not be re-routed. By default the
// correction also fixes the vendor default so future bills follow — autopay is a
// vendor-level reality, and correcting one bill without the source just repeats.
router.post('/invoices/:id/payment-method', express.json(), async (req, res) => {
  try {
    const actor = await paymentActor(req, res); if (!actor) return;
    const { id } = req.params;
    const b = req.body || {};
    const autopay = b.autopay === true || b.autopay === 'true';
    const applyToVendor = b.apply_to_vendor !== false; // default: also fix the vendor default
    const { data: inv } = await supabase.from('ap_invoices')
      .select('id, vendor_id, status, amount_paid_cents, is_ach_autopay').eq('id', id).maybeSingle();
    if (!inv) return res.status(404).json({ error: 'not_found' });
    if ((inv.amount_paid_cents || 0) > 0 || ['paid', 'void', 'cancelled'].includes(inv.status)) {
      return res.status(409).json({ error: 'already_settled', detail: 'This bill is already paid or closed — its payment method is locked.' });
    }
    const { data, error } = await supabase.from('ap_invoices')
      .update({ is_ach_autopay: autopay, updated_at: new Date().toISOString() })
      .eq('id', id).select('id, is_ach_autopay').maybeSingle();
    if (error) throw error;
    let vendor_updated = false;
    if (applyToVendor && inv.vendor_id) {
      const { error: ve } = await supabase.from('vendors').update({ auto_pay_ach: autopay }).eq('id', inv.vendor_id);
      if (ve) console.warn('[ap] payment-method vendor default update skipped:', ve.message);
      else vendor_updated = true;
    }
    res.json({ ok: true, invoice: data, vendor_updated });
  } catch (err) { console.error('[ap] payment-method failed:', err.message); res.status(500).json({ error: safeErrorMessage(err) }); }
});

router.post('/invoices/:id/code', express.json(), async (req, res) => {
  try {
    const { id } = req.params;
    const gl_account_id = (req.body || {}).gl_account_id;
    const reason = String(((req.body || {}).reason) || '').trim();
    if (!gl_account_id) return res.status(400).json({ error: 'gl_account_id_required' });
    const { data: inv } = await supabase.from('ap_invoices').select('*, vendors(name)').eq('id', id).maybeSingle();
    if (!inv) return res.status(404).json({ error: 'not_found' });
    if (inv.status === 'voided') return res.status(400).json({ error: 'voided' });
    const { data: acct } = await supabase.from('chart_of_accounts')
      .select('id, account_number, account_name').eq('id', gl_account_id).eq('community_id', inv.community_id).maybeSingle();
    if (!acct) return res.status(400).json({ error: 'invalid_account', detail: 'That account is not on this community\'s chart.' });
    // Same account AND already posted = truly nothing to do. But an invoice that
    // was auto-coded at low confidence has coded_gl_account_id set with NO posted
    // JE — re-applying the SAME account must fall through and POST the accrual, or
    // the bill is stuck (coded, unapprovable, no way forward). Scar (Ed 2026-07-27):
    // Saifee Signs showed "5250 · not posted" with only a Change button and a
    // banner saying it wasn't coded — the coding was right, but nothing could post
    // or approve it. Only short-circuit when it's genuinely done (posted).
    if (inv.coded_gl_account_id === gl_account_id && inv.posting_journal_entry_id) {
      return res.json({ ok: true, unchanged: true, gl_account: `${acct.account_number} ${acct.account_name}`, posting_journal_entry_id: inv.posting_journal_entry_id, posted: true });
    }

    // FIRST coding is routine. CHANGING a coding whose accrual is already on the
    // books is the exception (Ed 2026-07-15): it reverses a posted journal entry
    // and posts a replacement, so it must carry a name and a reason. Without
    // this, the one action that rewrites the ledger is the only one that leaves
    // no trace on the invoice.
    // A SPLIT bill's truth is its lines. Invoice-level coding would collapse four
    // real accounts into one and re-post the whole $11k as a single lump — the
    // exact thing we just stopped doing. Refuse unless the caller says plainly
    // that's what they want. (Ed 2026-07-15.)
    const { data: invLines } = await supabase.from('ap_invoice_lines')
      .select('id, gl_account_id, amount_cents, description').eq('invoice_id', id);
    const codedAccts = [...new Set((invLines || []).filter((l) => l.gl_account_id).map((l) => l.gl_account_id))];
    if (codedAccts.length > 1 && !(req.body || {}).collapse_split) {
      const { data: named } = await supabase.from('chart_of_accounts').select('account_number, account_name').in('id', codedAccts);
      return res.status(409).json({
        error: 'invoice_is_split',
        detail: `This bill is coded line by line across ${codedAccts.length} accounts (${(named || []).map((a) => a.account_number + ' ' + a.account_name).join(', ')}). Setting one account for the whole invoice would collapse that split and re-post ${'$' + ((inv.total_cents || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })} as a single lump. Change the individual line instead — or confirm you want to collapse it.`,
        accounts: named || [],
      });
    }

    // A POSTED accrual is permanent, paid or not, open period or closed (Ed
    // 2026-10-09). Changing its account posts an explicit correcting entry (a
    // reversal of the live entry + a replacement) and records who, when, why and
    // which entries in journal_entry_corrections. The original is never deleted.
    // Scar: LOPF JE-2026-00169..00172, 2026-09-28 (lines deleted, header kept).
    const isRecode = !!inv.posting_journal_entry_id;
    const notYetPaid = !inv.paid_at;
    let ctx = null;
    if (isRecode) {
      if (!reason) return res.status(400).json({ error: 'reason_required', detail: notYetPaid
        ? 'This bill is already posted. Changing the account posts a correcting entry; the original stays on the books. Say why.'
        : 'This bill has been paid, so its accrual is committed. Changing the account posts a correcting entry; the original stays on the books. Say why.' });
      const { resolveUserRole } = require('./users');
      ctx = await resolveUserRole(req);
      if (!ctx || !ctx.supabaseUserId) return res.status(401).json({ error: 'sign_in_required', detail: 'Sign in to change the account on a posted bill.' });
      if (ctx.user && ctx.user.is_active === false) return res.status(403).json({ error: 'account_deactivated' });
    }
    const who = (ctx && ctx.user && (ctx.user.full_name || ctx.user.email)) || 'Staff';
    const { data: prevAcct } = inv.coded_gl_account_id
      ? await supabase.from('chart_of_accounts').select('account_number, account_name').eq('id', inv.coded_gl_account_id).maybeSingle()
      : { data: null };
    const prevLabel = prevAcct ? `${prevAcct.account_number} ${prevAcct.account_name}` : '(uncoded)';

    // lib/accounting/correct_entry.js reverses the LIVE entry (never deletes; never
    // reverses an entry a conversion already neutralized a second time). If it
    // throws, the old entry is still on the books and re-posting would
    // double-count. Stop.
    const originalJeId = inv.posting_journal_entry_id;
    let jeId = originalJeId;
    let corrected = null;
    // The bill keeps its state across the re-code: captured BEFORE the reversal (which voids an unpaid bill),
    // set back by the replacement accrual in the same engine transaction (Ed 2026-11-30).
    const keep = isRecode ? keptInvoiceState(inv, { coded_gl_account_id: gl_account_id }) : null;
    if (isRecode) {
      try {
        await assertCorrectionLogReady(supabase);
        corrected = await voidLiveEntry({ supabase, journal_entry_id: originalJeId, uncommitted: notYetPaid, posted_by_user_id: (ctx && ctx.user && ctx.user.id) || null,
          void_reason: `Re-coded ${prevLabel} -> ${acct.account_number} ${acct.account_name} by ${who}: ${reason}` });
      } catch (e) {
        console.error('[ap] recode: correcting the posted accrual FAILED, refusing to re-post:', e.code || '', e.message);
        return res.status(409).json({ error: e.code || 'correction_failed', detail: `${e.detail || 'Could not reverse the existing entry.'} The account was not changed.` });
      }
      jeId = null;
    }
    // The posting pointer is the engine's (the accrual links it in its own transaction). Writing it here was
    // refused by the control-account guard on a re-code, which threw away the account change with it.
    { const { error: codeErr } = await supabase.from('ap_invoices').update({ coded_gl_account_id: gl_account_id, auto_coded: false, needs_review: false, updated_at: new Date().toISOString() }).eq('id', id);
      if (codeErr) console.error('[ap] recode: header account not saved:', codeErr.message); }
    // Sync the LINE-level GL accounts to the invoice-level change, so the Line
    // Items table matches the posted entry — no more hand-editing each line after
    // an invoice-level recode. The split guard above already blocked a genuine
    // multi-account split (unless collapse was confirmed), so setting every line
    // to the new account here is intended; lines can still be recoded
    // individually afterward. (Ed 2026-07-28.)
    try { await supabase.from('ap_invoice_lines').update({ gl_account_id }).eq('invoice_id', id); }
    catch (e) { console.warn('[ap] line GL sync after recode skipped:', e.message); }

    if (!jeId) {
      const { postAccrualForInvoice } = require('../lib/ap/intake');
      jeId = await postAccrualForInvoice({
        codedAccountId: gl_account_id, totalCents: inv.total_cents, invoiceDate: inv.invoice_date,
        communityId: inv.community_id, vendorInvoiceNumber: inv.vendor_invoice_number,
        vendorName: (inv.vendors && inv.vendors.name) || inv.vendor_name, vendorId: inv.vendor_id, invoiceId: inv.id,
        classificationReason: 'Manually coded by staff', sourceDocumentPath: inv.source_storage_path || null,
        invoiceSet: keep || undefined,
      });
    }
    const stateWarning = isRecode && jeId ? await ensureInvoiceState(supabase, id, keep) : null;
    // Teach the vendor->community->GL map so the next identical bill auto-codes.
    try { const { learnMapping } = require('../lib/ap/vendor_community'); await learnMapping({ accountNumber: inv.account_number || null, vendorId: inv.vendor_id || null, vendorName: (inv.vendors && inv.vendors.name) || inv.vendor_name || null, communityId: inv.community_id, glAccountId: gl_account_id }); } catch (e) { console.warn('[ap] learn map:', e.message); }

    // The exception lands on the invoice's own audit trail, next to the
    // approvals — so anyone looking at this bill sees the account was changed
    // after posting, by whom, and why, without digging into the GL.
    let auditWarning = null;
    if (isRecode) {
      const replacementRef = await jeReference(jeId);
      auditWarning = await recordCorrection(supabase, {
        kind: 'ap_recode', community_id: inv.community_id, invoice_id: id, original_je_id: originalJeId,
        corrected_je_id: corrected.corrected_je_id, correcting_je_id: corrected.reversal_je_id, replacement_je_id: jeId || null,
        actor_user_id: (ctx.user && ctx.user.id) || null, actor_name: who,
        reason: `${prevLabel} -> ${acct.account_number} ${acct.account_name}: ${reason}`,
      });
      if (!jeId) auditWarning = [auditWarning, 'The original entry was reversed but the replacement could not be posted; the bill is not on the books until it is re-posted.'].filter(Boolean).join(' ');
      if (stateWarning) auditWarning = [auditWarning, stateWarning].filter(Boolean).join(' ');
      const { error: audErr } = await supabase.from('ap_invoice_approvals').insert({
        invoice_id: id, action: 'recoded', user_id: (ctx.user && ctx.user.id) || null, user_name: who,
        amount_at_time_cents: inv.total_cents,
        notes: `Expense account changed from ${prevLabel} to ${acct.account_number} ${acct.account_name} ${notYetPaid ? 'before' : 'after'} payment. ${describeCorrection(corrected, replacementRef)} Reason: ${reason}`,
      });
      if (audErr) {
        // Never let this fail silently — an unrecorded exception is the whole
        // problem this endpoint is trying to solve.
        console.error('[ap] recode audit insert FAILED:', audErr.message);
        auditWarning = [auditWarning, 'The audit note on the bill could not be saved. Tell Ed.'].filter(Boolean).join(' ');
      }
    }

    res.json({ ok: true, gl_account: `${acct.account_number} ${acct.account_name}`, gl_account_number: acct.account_number, gl_account_name: acct.account_name, posting_journal_entry_id: jeId, posted: !!jeId, recoded: isRecode, previous_gl_account: isRecode ? prevLabel : null, warning: auditWarning });
  } catch (err) { console.error('[ap] code failed:', err); res.status(500).json({ error: safeErrorMessage(err) }); }
});

// POST /invoices/:id/vendor { vendor_id, reason } — move a posted, unpaid bill to the right vendor by
// reversal and an identical replacement naming that vendor (lib/ap/vendor_change.js; migration 621).
// Signed-in staff, with a reason. A paid bill is refused. (Ed 2026-12-01.)
router.post('/invoices/:id/vendor', express.json(), async (req, res) => {
  try {
    const { resolveUserRole } = require('./users');
    const ctx = await resolveUserRole(req);
    if (!ctx || !ctx.supabaseUserId) return res.status(401).json({ error: 'sign_in_required', detail: 'Sign in to change the vendor on a bill.' });
    if (ctx.user && ctx.user.is_active === false) return res.status(403).json({ error: 'account_deactivated' });
    const who = (ctx.user && (ctx.user.full_name || ctx.user.email)) || 'Staff';
    const r = await require('../lib/ap/vendor_change').changeBillVendor(supabase, {
      invoice_id: req.params.id, vendor_id: (req.body || {}).vendor_id, reason: (req.body || {}).reason,
      actor: who, actor_user_id: (ctx.user && ctx.user.id) || null,
    });
    res.json({ ok: true, ...r });
  } catch (err) {
    if (err && err.detail) return res.status(['not_found'].includes(err.code) ? 404 : 409).json({ error: err.code, detail: err.detail });
    console.error('[ap] vendor change failed:', err); res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// POST /invoices/:id/lines/:lineId/code — change ONE line's expense account and
// re-post the split accrual. A bill coded line by line has to be correctable line
// by line, or the split is a cage: the invoice-level control can only collapse it.
// (Ed 2026-07-15: "can you look at invoice to code properly".)
router.post('/invoices/:id/lines/:lineId/code', express.json(), async (req, res) => {
  try {
    const { id, lineId } = req.params;
    const gl_account_id = (req.body || {}).gl_account_id;
    const reason = String(((req.body || {}).reason) || '').trim();
    if (!gl_account_id) return res.status(400).json({ error: 'gl_account_id_required' });

    const { data: inv } = await supabase.from('ap_invoices').select('*, vendors(name)').eq('id', id).maybeSingle();
    if (!inv) return res.status(404).json({ error: 'not_found' });
    if (inv.status === 'voided') return res.status(400).json({ error: 'voided' });
    const { data: line } = await supabase.from('ap_invoice_lines').select('*').eq('id', lineId).eq('invoice_id', id).maybeSingle();
    if (!line) return res.status(404).json({ error: 'line_not_found' });
    const { data: acct } = await supabase.from('chart_of_accounts')
      .select('id, account_number, account_name').eq('id', gl_account_id).eq('community_id', inv.community_id).maybeSingle();
    if (!acct) return res.status(400).json({ error: 'invalid_account', detail: 'That account is not on this community\'s chart.' });
    if (line.gl_account_id === gl_account_id) return res.json({ ok: true, unchanged: true });

    // Same rule as the invoice-level control: an unpaid accrual is just the
    // system's coding (Emma's auto-guess or a staff pick), so a wrong line is a
    // mis-code to REPLACE in place — no reversal, no ceremony. A reverse-and-
    // repost trail on the platform's own guess reads like the books are wrong.
    // Once the bill is PAID the entry is a committed cash transaction: correct it
    // by reversal, with a name and a reason. (Ed 2026-09-04.)
    const posted = !!inv.posting_journal_entry_id;
    if (await require('../lib/legal/treatment').livePostingsForInvoice(supabase, id)) return res.status(409).json({ error: 'legal_postings_live', detail: 'Homeowner legal charges were posted from this invoice. Reverse them in Legal Invoice Review before re-coding its lines.' });
    const notYetPaid = !inv.paid_at;
    let ctx = null;
    if (posted) {
      // Posted = permanent, paid or not (Ed 2026-10-09): a correcting entry, with a reason.
      if (!reason) return res.status(400).json({ error: 'reason_required', detail: 'This bill is already posted. Changing a line posts a correcting entry; the original stays on the books. Say why.' });
      const { resolveUserRole } = require('./users');
      ctx = await resolveUserRole(req);
      if (!ctx || !ctx.supabaseUserId) return res.status(401).json({ error: 'sign_in_required' });
      try { await assertCorrectionLogReady(supabase); }
      catch (e) { return res.status(409).json({ error: e.code, detail: e.detail }); }
    }
    const who = (ctx && ctx.user && (ctx.user.full_name || ctx.user.email)) || 'Staff';
    const { data: prev } = line.gl_account_id
      ? await supabase.from('chart_of_accounts').select('account_number, account_name').eq('id', line.gl_account_id).maybeSingle()
      : { data: null };
    const prevLabel = prev ? `${prev.account_number} ${prev.account_name}` : '(uncoded)';

    await supabase.from('ap_invoice_lines').update({ gl_account_id, notes: posted ? `Re-coded by ${who}: ${reason}`.slice(0, 500) : line.notes }).eq('id', lineId);

    // Re-post the whole split from the (now updated) lines.
    const { data: lines } = await supabase.from('ap_invoice_lines').select('*').eq('invoice_id', id).order('line_number');
    const allCoded = (lines || []).length > 0 && lines.every((l) => l.gl_account_id);
    const originalJeId = inv.posting_journal_entry_id;
    let jeId = originalJeId;
    let corrected = null;
    const biggest = (lines || []).filter((l) => l.amount_cents > 0).sort((a, b) => b.amount_cents - a.amount_cents)[0];
    // The bill keeps its state across the re-code (see the invoice-level route; Ed 2026-11-30).
    const keep = posted ? keptInvoiceState(inv, { coded_gl_account_id: biggest ? biggest.gl_account_id : null }) : null;
    if (posted) {
      // Same shared rule as the invoice-level control above
      // (lib/accounting/correct_entry.js): reverse the live entry, never delete.
      try {
        corrected = await voidLiveEntry({
          supabase, journal_entry_id: originalJeId, uncommitted: notYetPaid, posted_by_user_id: (ctx && ctx.user && ctx.user.id) || null,
          void_reason: `Line ${line.line_number} re-coded ${prevLabel} -> ${acct.account_number} ${acct.account_name} by ${who}: ${reason}`,
        });
      } catch (e) {
        console.error('[ap] line recode: correcting the posted accrual FAILED, refusing to re-post:', e.code || '', e.message);
        const { error: backErr } = await supabase.from('ap_invoice_lines').update({ gl_account_id: line.gl_account_id, notes: line.notes }).eq('id', lineId);   // put it back
        if (backErr) console.error('[ap] line recode: could not put the line account back:', backErr.message);
        return res.status(409).json({ error: e.code || 'correction_failed', detail: `${e.detail || 'Could not reverse the existing entry.'} The line was not changed.${backErr ? ' Its account could not be put back; re-check it.' : ''}` });
      }
      jeId = null;
    }
    if (allCoded) {
      const { postAccrualForInvoice } = require('../lib/ap/intake');
      jeId = await postAccrualForInvoice({
        invoiceId: id, communityId: inv.community_id, vendorId: inv.vendor_id,
        glLines: lines.map((l) => ({ accountId: l.gl_account_id, cents: l.amount_cents, memo: l.description })),
        totalCents: inv.total_cents, taxCents: inv.tax_cents, invoiceDate: inv.invoice_date,
        vendorInvoiceNumber: inv.vendor_invoice_number, vendorName: (inv.vendors && inv.vendors.name) || inv.vendor_name,
        sourceDocumentPath: inv.source_storage_path || null,
        classificationReason: `Coded line by line from the invoice — ${lines.length} lines across ${new Set(lines.map((l) => l.gl_account_id)).size} account(s).`,
        invoiceSet: keep || undefined,
      });
    }
    // The posting pointer is the engine's (see the invoice-level route).
    { const { error: codeErr } = await supabase.from('ap_invoices').update({ coded_gl_account_id: biggest ? biggest.gl_account_id : null, updated_at: new Date().toISOString() }).eq('id', id);
      if (codeErr) console.error('[ap] line recode: header account not saved:', codeErr.message); }
    const stateWarning = posted && jeId ? await ensureInvoiceState(supabase, id, keep) : null;

    let auditWarning = null;
    if (posted) {
      auditWarning = await recordCorrection(supabase, {
        kind: 'ap_line_recode', community_id: inv.community_id, invoice_id: id, original_je_id: originalJeId,
        corrected_je_id: corrected.corrected_je_id, correcting_je_id: corrected.reversal_je_id, replacement_je_id: jeId || null,
        actor_user_id: (ctx.user && ctx.user.id) || null, actor_name: who,
        reason: `Line ${line.line_number} ${prevLabel} -> ${acct.account_number} ${acct.account_name}: ${reason}`,
      });
      if (!jeId) auditWarning = [auditWarning, 'The original entry was reversed but no replacement was posted (every line must be coded, and the lines must add up to the bill); the bill is not on the books until it is re-posted.'].filter(Boolean).join(' ');
      if (stateWarning) auditWarning = [auditWarning, stateWarning].filter(Boolean).join(' ');
      const { error: audErr } = await supabase.from('ap_invoice_approvals').insert({
        invoice_id: id, action: 'recoded', user_id: (ctx.user && ctx.user.id) || null, user_name: who,
        amount_at_time_cents: line.amount_cents,
        notes: `Line ${line.line_number} ("${String(line.description || '').slice(0, 120)}") re-coded from ${prevLabel} to ${acct.account_number} ${acct.account_name} ${notYetPaid ? 'before' : 'after'} payment. ${describeCorrection(corrected, await jeReference(jeId))} Reason: ${reason}`,
      });
      if (audErr) { console.error('[ap] line recode audit FAILED:', audErr.message); auditWarning = [auditWarning, 'The audit note on the bill could not be saved.'].filter(Boolean).join(' '); }
    }
    res.json({ ok: true, gl_account: `${acct.account_number} ${acct.account_name}`, posting_journal_entry_id: jeId, posted: !!jeId, previous_gl_account: prevLabel, warning: auditWarning });
  } catch (err) { console.error('[ap] line code failed:', err); res.status(500).json({ error: safeErrorMessage(err) }); }
});

// POST /invoices/:id/post-coded — post the journal entry straight from the
// invoice's coded lines, AS-IS, respecting a line-by-line split. This is the
// correct "post" for a split bill; the single-account apply path would collapse
// the split into one lump. Idempotent if already posted. (Ed 2026-08-29 — the
// split bill showed a misleading single-account "Apply & post"; staff shouldn't
// have to guess. Toward: Emma posts, Kat reviews.)
router.post('/invoices/:id/post-coded', async (req, res) => {
  try {
    const { id } = req.params;
    const { data: inv, error: invErr } = await supabase.from('ap_invoices')
      .select('id, status, community_id, vendor_id, total_cents, tax_cents, invoice_date, vendor_invoice_number, source_storage_path, posting_journal_entry_id, vendors(name)')
      .eq('id', id).maybeSingle();
    if (invErr) { console.error('[ap] post-coded load failed:', invErr.message); return res.status(500).json({ error: safeErrorMessage(invErr) }); }
    if (!inv) return res.status(404).json({ error: 'not_found' });
    if (inv.status === 'voided') return res.status(400).json({ error: 'voided', detail: 'This invoice was voided.' });
    if (inv.posting_journal_entry_id) return res.json({ ok: true, already_posted: true, posting_journal_entry_id: inv.posting_journal_entry_id });

    const { data: lines } = await supabase.from('ap_invoice_lines').select('*').eq('invoice_id', id).order('line_number');
    if (!lines || !lines.length) return res.status(400).json({ error: 'no_lines', detail: 'This bill has no line items to post.' });
    const uncoded = lines.filter((l) => !l.gl_account_id);
    if (uncoded.length) return res.status(400).json({ error: 'lines_uncoded', detail: `${uncoded.length} line(s) still need an account before this can post.` });

    const { postAccrualForInvoice } = require('../lib/ap/intake');
    const jeId = await postAccrualForInvoice({
      invoiceId: id, communityId: inv.community_id, vendorId: inv.vendor_id,
      glLines: lines.map((l) => ({ accountId: l.gl_account_id, cents: l.amount_cents, memo: l.description })),
      totalCents: inv.total_cents, taxCents: inv.tax_cents, invoiceDate: inv.invoice_date,
      vendorInvoiceNumber: inv.vendor_invoice_number, vendorName: (inv.vendors && inv.vendors.name) || null,
      sourceDocumentPath: inv.source_storage_path || null,
      classificationReason: `Posted as coded — ${lines.length} line(s) across ${new Set(lines.map((l) => l.gl_account_id)).size} account(s).`,
    });
    const biggest = lines.filter((l) => l.amount_cents > 0).sort((a, b) => b.amount_cents - a.amount_cents)[0];
    // The posting pointer is the engine's (the accrual links it); writing it here is refused on the engine.
    await supabase.from('ap_invoices').update({ coded_gl_account_id: biggest ? biggest.gl_account_id : null, updated_at: new Date().toISOString() }).eq('id', id);
    res.json({ ok: true, posting_journal_entry_id: jeId, posted: !!jeId, accounts: new Set(lines.map((l) => l.gl_account_id)).size });
    if (jeId) require('../lib/onboarding/resume').resumeAfter({ communityId: inv.community_id, reason: 'AP bill posted' });
  } catch (err) { console.error('[ap] post-coded failed:', err); res.status(500).json({ error: safeErrorMessage(err) }); }
});

// POST /invoices/:id/hold-prior-periods — for a vendor that restacks prior months
// as positive "Outstanding Invoice" lines and re-lists an adjustment (true-up)
// every bill (Fort Bend County Sheriff). Hold those lines, pay only the current
// month. Detection is lib/ap/statement_lines.classifyRestatement; this applies it:
// zero + annotate the held lines, set the payable to the current-month sum, and
// re-post the accrual at that amount. Unpaid bills only (replace, no reversal),
// same rule as line recode. (Ed 2026-09-04: "emma should only pay the current
// month.")
router.post('/invoices/:id/hold-prior-periods', express.json(), async (req, res) => {
  try {
    const { id } = req.params;
    const { data: inv } = await supabase.from('ap_invoices').select('*, vendors(name)').eq('id', id).maybeSingle();
    if (!inv) return res.status(404).json({ error: 'not_found' });
    if (inv.status === 'voided') return res.status(400).json({ error: 'voided' });
    if (inv.paid_at) return res.status(400).json({ error: 'already_paid', detail: 'This bill is paid — a restatement correction on a paid bill would need a reversal, not an in-place hold.' });

    const { data: lines } = await supabase.from('ap_invoice_lines').select('*').eq('invoice_id', id).order('line_number');
    const { classifyRestatement } = require('../lib/ap/statement_lines');
    const r = classifyRestatement(lines || []);
    if (!r.is_restatement) return res.status(400).json({ error: 'not_a_restatement', detail: 'No prior-period restatement lines detected on this bill (nothing to hold).' });
    if (!(r.current_cents > 0)) return res.status(400).json({ error: 'no_current_amount', detail: 'Could not identify a current-month amount to pay.' });

    const { resolveUserRole } = require('./users');
    const ctx = await resolveUserRole(req);
    if (!ctx || !ctx.supabaseUserId) return res.status(401).json({ error: 'sign_in_required', detail: 'Sign in to adjust a posted bill.' });
    const who = (ctx.user && (ctx.user.full_name || ctx.user.email)) || 'Staff';

    // Current-month lines drive the new accrual (before we zero the held ones).
    const currentLines = (lines || []).filter((l) => Number(l.amount_cents) > 0 && !r.isHeldLine(l));
    const glLines = currentLines
      .filter((l) => l.gl_account_id)
      .map((l) => ({ accountId: l.gl_account_id, cents: l.amount_cents, memo: l.description }));
    if (!glLines.length && inv.coded_gl_account_id) glLines.push({ accountId: inv.coded_gl_account_id, cents: r.current_cents, memo: 'Current month' });
    if (!glLines.length) return res.status(400).json({ error: 'current_line_uncoded', detail: 'Code the current-month line to an expense account first.' });

    // Correct the over-stated accrual: a posted entry is permanent (Ed
    // 2026-10-09), so it is reversed (lib/accounting/correct_entry.js) and the
    // current month posted as its replacement, with the link recorded below.
    const originalJeId = inv.posting_journal_entry_id;
    const holdReason = `Prior-period restatement: ${r.prior_period_count} prior invoice(s)${r.has_adjustment ? ' + re-listed adjustment' : ''} held; current month ${(r.current_cents / 100).toFixed(2)} only.${(req.body || {}).reason ? ' ' + String(req.body.reason).trim() : ''}`;
    let corrected = null;
    const singleAcct = new Set(glLines.map((g) => g.accountId)).size === 1 ? glLines[0].accountId : (inv.coded_gl_account_id || null);
    // The new payable and the bill's state are set by the replacement accrual, in its own transaction
    // (a direct write of the total is refused on the engine; the reversal voids the unpaid bill). Ed 2026-11-30.
    const keep = keptInvoiceState(inv, { total_cents: r.current_cents, coded_gl_account_id: singleAcct });
    if (originalJeId) {
      try {
        await assertCorrectionLogReady(supabase);
        corrected = await voidLiveEntry({ supabase, journal_entry_id: originalJeId, uncommitted: true, posted_by_user_id: (ctx.user && ctx.user.id) || null, void_reason: `${holdReason} (${who})` });
      } catch (e) {
        console.error('[ap] hold-prior: correcting the over-stated accrual FAILED, refusing to re-post:', e.code || '', e.message);
        return res.status(409).json({ error: e.code || 'correction_failed', detail: `${e.detail || 'Could not reverse the over-stated entry.'} Nothing was changed.` });
      }
      const { error: ptrErr } = await supabase.from('ap_invoices').update({ posting_journal_entry_id: null }).eq('id', id);
      if (ptrErr) console.warn('[ap] hold-prior: could not clear the old posting pointer (it is replaced below):', ptrErr.message);
    }
    const { postAccrualForInvoice } = require('../lib/ap/intake');
    const newJe = await postAccrualForInvoice({
      glLines, totalCents: r.current_cents, invoiceDate: inv.invoice_date,
      communityId: inv.community_id, vendorInvoiceNumber: inv.vendor_invoice_number,
      vendorName: (inv.vendors && inv.vendors.name) || inv.vendor_name, vendorId: inv.vendor_id, invoiceId: inv.id,
      classificationReason: `Prior-period restatement — current month only; ${r.prior_period_count} prior invoice(s)${r.has_adjustment ? ' + re-listed adjustment' : ''} held (${who})`,
      sourceDocumentPath: inv.source_storage_path || null,
      invoiceSet: keep,
    });
    if (!newJe) {
      if (corrected) {
        const w = await recordCorrection(supabase, { kind: 'ap_hold_prior_periods', community_id: inv.community_id, invoice_id: id, original_je_id: originalJeId, corrected_je_id: corrected.corrected_je_id, correcting_je_id: corrected.reversal_je_id, replacement_je_id: null, actor_user_id: (ctx.user && ctx.user.id) || null, actor_name: who, reason: holdReason });
        return res.status(500).json({ error: 'repost_failed', detail: `The over-stated entry was reversed, but the current-month accrual could not be posted, so this bill is not on the books. Nothing else changed; re-post it.${w ? ' ' + w : ''}` });
      }
      return res.status(500).json({ error: 'repost_failed', detail: 'Could not post the current-month accrual; nothing was changed.' });
    }

    // Hold the prior-period + adjustment lines: zero the amount, keep the record.
    let heldCount = 0;
    for (const l of (lines || [])) {
      if (!r.isHeldLine(l)) continue;
      const orig = (Number(l.amount_cents) / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
      const note = Number(l.amount_cents) < 0
        ? `HELD ${new Date().toISOString().slice(0, 10)}: re-listed adjustment (${orig}) — already taken on a prior bill, not applied again (${who}).`
        : `HELD ${new Date().toISOString().slice(0, 10)}: prior-period invoice restated by vendor (${orig}) — excluded from payment pending history (${who}).`;
      const { error: le } = await supabase.from('ap_invoice_lines').update({ amount_cents: 0, notes: note }).eq('id', l.id);
      if (!le) heldCount += 1; else console.warn('[ap] hold line skip:', le.message);
    }

    const stateWarning = await ensureInvoiceState(supabase, id, keep);

    // The correction link (data) and the audit trail on the bill.
    let auditWarning = stateWarning;
    if (corrected) {
      auditWarning = await recordCorrection(supabase, {
        kind: 'ap_hold_prior_periods', community_id: inv.community_id, invoice_id: id, original_je_id: originalJeId,
        corrected_je_id: corrected.corrected_je_id, correcting_je_id: corrected.reversal_je_id, replacement_je_id: newJe,
        actor_user_id: (ctx.user && ctx.user.id) || null, actor_name: who, reason: holdReason,
      });
    }
    const { error: audErr } = await supabase.from('ap_invoice_approvals').insert({
      invoice_id: id, action: 'recoded', user_id: (ctx.user && ctx.user.id) || null, user_name: who,
      amount_at_time_cents: inv.total_cents,
      notes: `Prior-period restatement corrected: payable reduced from ${(inv.total_cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' })} to ${(r.current_cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' })} (current month only). ${heldCount} line(s) held (prior invoices${r.has_adjustment ? ' + re-listed adjustment' : ''}). ${corrected ? describeCorrection(corrected, await jeReference(newJe)) : 'Accrual posted.'}`,
    });
    if (audErr) { console.error('[ap] hold-prior audit FAILED:', audErr.message); auditWarning = [auditWarning, 'Adjusted, but the audit note could not be saved.'].filter(Boolean).join(' '); }

    res.json({ ok: true, held_count: heldCount, current_cents: r.current_cents, previous_total_cents: inv.total_cents, posting_journal_entry_id: newJe, warning: auditWarning });
  } catch (err) { console.error('[ap] hold-prior-periods failed:', err); res.status(500).json({ error: safeErrorMessage(err) }); }
});

// POST /invoices/:id/lines/:lineId/split — break ONE line into several, each with
// its own GL account, when the extractor lumped multiple charges into one line or
// couldn't read the line-item table at all. The parts must sum to the original
// line's pre-tax amount, so the invoice total never moves; header tax reconciles
// at post time. Reuses the recode repost path. (Ed 2026-08-10 — High Tech Lawn
// #34006 lumped monthly landscape (5200) + bi-weekly MUD (5205) into one line.)
router.post('/invoices/:id/lines/:lineId/split', express.json(), async (req, res) => {
  try {
    const { id, lineId } = req.params;
    const parts = Array.isArray((req.body || {}).parts) ? req.body.parts : [];
    const reason = String(((req.body || {}).reason) || '').trim();
    if (parts.length < 2) return res.status(400).json({ error: 'need_two_parts', detail: 'A split needs at least two lines.' });

    const { data: inv } = await supabase.from('ap_invoices').select('*, vendors(name)').eq('id', id).maybeSingle();
    if (!inv) return res.status(404).json({ error: 'not_found' });
    if (inv.status === 'voided') return res.status(400).json({ error: 'voided' });
    const { data: line } = await supabase.from('ap_invoice_lines').select('*').eq('id', lineId).eq('invoice_id', id).maybeSingle();
    if (!line) return res.status(404).json({ error: 'line_not_found' });

    // Validate each part: positive amount, description, a valid account on this chart.
    const clean = [];
    for (const p of parts) {
      const cents = Math.round(Number(p.amount_cents));
      if (!Number.isFinite(cents) || cents <= 0) return res.status(400).json({ error: 'bad_amount', detail: 'Every split line needs a positive amount.' });
      const desc = String(p.description || '').trim();
      if (!desc) return res.status(400).json({ error: 'description_required', detail: 'Every split line needs a description.' });
      const acctId = p.gl_account_id || null;
      if (acctId) {
        const { data: acct } = await supabase.from('chart_of_accounts').select('id').eq('id', acctId).eq('community_id', inv.community_id).maybeSingle();
        if (!acct) return res.status(400).json({ error: 'invalid_account', detail: "A chosen account is not on this community's chart." });
      }
      clean.push({ description: desc, amount_cents: cents, gl_account_id: acctId });
    }
    const sum = clean.reduce((s, p) => s + p.amount_cents, 0);
    if (Math.abs(sum - line.amount_cents) > 0) {
      return res.status(400).json({ error: 'sum_mismatch', detail: `The split lines must add up to $${(line.amount_cents / 100).toFixed(2)} (they add to $${(sum / 100).toFixed(2)}).` });
    }

    const posted = !!inv.posting_journal_entry_id;
    if (await require('../lib/legal/treatment').livePostingsForInvoice(supabase, id)) return res.status(409).json({ error: 'legal_postings_live', detail: 'Homeowner legal charges were posted from this invoice. Reverse them in Legal Invoice Review before splitting its lines.' });
    let ctx = null;
    if (posted) {
      if (!reason) return res.status(400).json({ error: 'reason_required', detail: "This bill's accrual is already posted. Splitting a line reverses that entry and posts a new one — say why." });
      const { resolveUserRole } = require('./users');
      ctx = await resolveUserRole(req);
      if (!ctx || !ctx.supabaseUserId) return res.status(401).json({ error: 'sign_in_required' });
    }
    const who = (ctx && ctx.user && (ctx.user.full_name || ctx.user.email)) || 'Staff';

    // Replace the original line with the parts, then renumber every line 1..N.
    await supabase.from('ap_invoice_lines').delete().eq('id', lineId);
    const ins = clean.map((p, i) => ({ invoice_id: id, line_number: 10000 + i, description: p.description, quantity: 1, unit_price_cents: p.amount_cents, amount_cents: p.amount_cents, gl_account_id: p.gl_account_id, tax_amount_cents: 0, is_taxable: false }));
    await supabase.from('ap_invoice_lines').insert(ins);
    const { data: allRows } = await supabase.from('ap_invoice_lines').select('id, line_number').eq('invoice_id', id).order('line_number');
    let n = 1; for (const l of (allRows || [])) { await supabase.from('ap_invoice_lines').update({ line_number: n++ }).eq('id', l.id); }

    // Re-post the JE from all lines (same path as a line re-code).
    const { data: lines } = await supabase.from('ap_invoice_lines').select('*').eq('invoice_id', id).order('line_number');
    const allCoded = (lines || []).length > 0 && lines.every((l) => l.gl_account_id);
    let jeId = inv.posting_journal_entry_id;
    const biggest = (lines || []).filter((l) => l.amount_cents > 0).sort((a, b) => b.amount_cents - a.amount_cents)[0];
    // The bill keeps its state across the re-post (see the invoice-level re-code; Ed 2026-11-30).
    const keep = posted ? keptInvoiceState(inv, { coded_gl_account_id: biggest ? biggest.gl_account_id : null }) : null;
    if (posted) {
      try { const { voidJournalEntry } = require('../lib/accounting/posting'); await voidJournalEntry({ journal_entry_id: jeId, void_reason: `Line ${line.line_number} split into ${clean.length} by ${who}: ${reason}` }); }
      catch (e) { console.error('[ap] split reversal FAILED — refusing to re-post:', e.message); return res.status(500).json({ error: 'reversal_failed', detail: 'Could not reverse the existing journal entry, so nothing was posted (re-posting would double-count the expense).' }); }
      jeId = null;
    }
    if (allCoded) {
      const { postAccrualForInvoice } = require('../lib/ap/intake');
      jeId = await postAccrualForInvoice({
        invoiceId: id, communityId: inv.community_id, vendorId: inv.vendor_id,
        glLines: lines.map((l) => ({ accountId: l.gl_account_id, cents: l.amount_cents, memo: l.description })),
        totalCents: inv.total_cents, taxCents: inv.tax_cents, invoiceDate: inv.invoice_date,
        vendorInvoiceNumber: inv.vendor_invoice_number, vendorName: (inv.vendors && inv.vendors.name) || inv.vendor_name,
        classificationReason: `Line split — ${lines.length} lines across ${new Set(lines.map((l) => l.gl_account_id)).size} account(s).`,
        invoiceSet: keep || undefined,
      });
    }
    // The posting pointer is the engine's (the accrual links it).
    await supabase.from('ap_invoices').update({ coded_gl_account_id: biggest ? biggest.gl_account_id : null, auto_coded: allCoded, updated_at: new Date().toISOString() }).eq('id', id);
    const stateWarning = posted && jeId ? await ensureInvoiceState(supabase, id, keep) : null;

    if (posted) {
      await supabase.from('ap_invoice_approvals').insert({
        invoice_id: id, action: 'recoded', user_id: (ctx.user && ctx.user.id) || null, user_name: who,
        amount_at_time_cents: line.amount_cents,
        notes: `Line ${line.line_number} ("${String(line.description || '').slice(0, 100)}") split into ${clean.length} lines after posting. Entry reversed and re-posted. Reason: ${reason}`,
      });
    }
    res.json({ ok: true, parts: clean.length, posting_journal_entry_id: jeId, posted: !!jeId, warning: stateWarning || undefined });
  } catch (err) { console.error('[ap] line split failed:', err); res.status(500).json({ error: safeErrorMessage(err) }); }
});

// GET /invoices/:id/suggest-code — infer the expense account for an uncoded bill
// from the community's own ledger (how this vendor has been coded before), so
// staff don't hand-code a recurring vendor the books already answer. (Ed 2026-07-14.)
router.get('/invoices/:id/suggest-code', async (req, res) => {
  try {
    const { id } = req.params;
    const { data: inv } = await supabase.from('ap_invoices').select('*, vendors(name)').eq('id', id).maybeSingle();
    if (!inv) return res.status(404).json({ error: 'not_found' });
    const { suggestClassification } = require('../lib/accounting/gl_classifier');
    const vendorName = (inv.vendors && inv.vendors.name) || inv.vendor_name || null;
    const suggestion = await suggestClassification({
      communityId: inv.community_id, vendorId: inv.vendor_id, vendorName,
      description: vendorName || inv.vendor_invoice_number || null,
      totalCents: inv.total_cents,
      // Don't let this bill's own accrual count as precedent for coding itself.
      excludeJournalEntryId: inv.posting_journal_entry_id || null,
    });
    res.json({ ok: true, suggestion });
  } catch (err) { console.error('[ap] suggest-code failed:', err); res.status(500).json({ error: safeErrorMessage(err) }); }
});

// POST /credits — record a credit a vendor OWES this community, captured from
// wherever it was promised (usually an email thread). This is what makes "please
// make sure we get credit for this on the Swim Houston bill" real: the promise
// becomes a hold on that vendor's next invoice instead of a memory. (Ed 2026-07-15.)
router.post('/credits', express.json(), async (req, res) => {
  try {
    const b = req.body || {};
    const { resolveUserRole } = require('./users');
    const ctx = await resolveUserRole(req);
    if (!ctx || !ctx.supabaseUserId) return res.status(401).json({ error: 'sign_in_required' });
    const { createExpectedCredit } = require('../lib/ap/vendor_credits');
    const out = await createExpectedCredit({
      communityId: b.community_id, vendorId: b.vendor_id || null, vendorName: b.vendor_name || null,
      reason: b.reason, expectedCents: Number.isInteger(b.expected_cents) ? b.expected_cents : null,
      servicePeriodStart: b.service_period_start || null, servicePeriodEnd: b.service_period_end || null,
      sourceEmailId: b.source_email_id || null, sourceRef: b.source_ref || null, sourceQuote: b.source_quote || null,
      requestedBy: (ctx.user && (ctx.user.full_name || ctx.user.email)) || 'staff',
    });
    if (out.error) return res.status(400).json({ error: out.error });
    res.json(out);
  } catch (err) { console.error('[ap] create credit failed:', err); res.status(500).json({ error: safeErrorMessage(err) }); }
});

// GET /credits?community_id=&status= — the open-credit register: everything
// vendors owe us that hasn't been collected yet.
router.get('/credits', async (req, res) => {
  try {
    let q = supabase.from('vendor_credits_expected')
      .select('*, vendors:vendor_id(name), communities:community_id(name)')
      .order('created_at', { ascending: false }).limit(300);
    if (req.query.community_id) q = q.eq('community_id', req.query.community_id);
    q = q.eq('status', req.query.status || 'expected');
    const { data, error } = await q;
    if (error) throw error;
    res.json({ credits: data || [] });
  } catch (err) { res.status(500).json({ error: safeErrorMessage(err) }); }
});

// POST /credits/:id/resolve — applied to a bill / waived / disputed.
router.post('/credits/:id/resolve', express.json(), async (req, res) => {
  try {
    const { resolveUserRole } = require('./users');
    const ctx = await resolveUserRole(req);
    if (!ctx || !ctx.supabaseUserId) return res.status(401).json({ error: 'sign_in_required' });
    const { resolveCredit } = require('../lib/ap/vendor_credits');
    const out = await resolveCredit({
      creditId: req.params.id, status: (req.body || {}).status,
      appliedInvoiceId: (req.body || {}).applied_invoice_id || null,
      appliedCents: Number.isInteger((req.body || {}).applied_cents) ? req.body.applied_cents : null,
      appliedBy: (ctx.user && (ctx.user.full_name || ctx.user.email)) || 'staff',
      notes: (req.body || {}).notes || null,
    });
    if (out.error) return res.status(400).json({ error: out.error });
    res.json(out);
  } catch (err) { res.status(500).json({ error: safeErrorMessage(err) }); }
});

// POST /payments { community_id, vendor_id, amount_cents, payment_date, payment_method, bank_account_id, check_number,
//   applications, activity: 'initiated'|'recorded', evidence: { bank_transaction_id, receipt_document_id, confirmation_ref } }
// The actor is the signed-in staff member; any actor / posted_by in the body is ignored (migration 622).
router.post('/payments', express.json(), async (req, res) => {
  try {
    const actor = await paymentActor(req, res); if (!actor) return;
    const { actor: _a, posted_by_user_id: _p, recorded_via: _r, ...body } = req.body || {};
    const result = await recordPayment({ ...body, actor, recorded_via: 'payments_api' });
    res.json(result);
  } catch (err) {
    if (err.code === 'opening_ap_not_cleared') return res.status(409).json({ error: err.message, code: err.code, invoices: err.invoices || [] });
    if (err.code === 'invalid_input' || err.code === 'invalid_state' || err.code === 'before_gl_cutover') {
      return res.status(400).json({ error: err.message, code: err.code });
    }
    console.error('[ap] record payment failed:', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// Vendor activity (Ed 2026-11-29): the vendor subsidiary ledger and transaction history, a read model over
// bills, payments, credits, the GL, the accrued / prepaid ledgers and the bank reconciliation
// (lib/accounting/vendor_activity). Read-only; every field links its source or says "not available".
//   GET /vendor-activity?community_id=&from=YYYY-MM-DD&to=YYYY-MM-DD[&vendor_id=][&format=csv|pdf]
//   GET /vendor-activity/portfolio?from=&to=     every association: the rollforward tie and exception counts
const vaDay = (d) => (/^\d{4}-\d{2}-\d{2}$/.test(String(d || '')) ? String(d) : null);
const vaToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date());
router.get('/vendor-activity', async (req, res) => {
  try {
    const VA = require('../lib/accounting/vendor_activity');
    const { community_id, vendor_id } = req.query;
    if (!community_id) return res.status(400).json({ error: 'community_id_required' });
    const { data: com, error: ce } = await supabase.from('communities').select('id, gl_cutover_date').eq('id', community_id).maybeSingle();
    if (ce) throw ce;
    if (!com) return res.status(404).json({ error: 'community_not_found' });
    const to = vaDay(req.query.to) || vaToday();
    const from = vaDay(req.query.from) || (com.gl_cutover_date ? String(com.gl_cutover_date).slice(0, 10) : `${to.slice(0, 4)}-01-01`);
    if (from > to) return res.status(400).json({ error: 'from_after_to' });
    const r = await VA.vendorActivity(supabase, { communityId: community_id, from, to, vendorId: vendor_id || null });
    const fmt = String(req.query.format || 'json');
    const name = `vendor-activity-${String(r.community.name || 'association').replace(/[^A-Za-z0-9]+/g, '-')}-${from}-to-${to}`;
    if (fmt === 'csv') { res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.setHeader('Content-Disposition', `attachment; filename="${name}.csv"`); return res.send(VA.toCsv(r)); }
    if (fmt === 'pdf') { const buf = await VA.toPdf(r); res.setHeader('Content-Type', 'application/pdf'); res.setHeader('Content-Disposition', `attachment; filename="${name}.pdf"`); return res.send(buf); }
    res.json({ ...r, summary_text: VA.summarize(r) });
  } catch (err) {
    console.error('[ap] vendor activity failed:', err.message);
    res.status(err.code === 'invalid_input' ? 400 : 500).json({ error: safeErrorMessage(err) });
  }
});
router.get('/vendor-activity/portfolio', async (req, res) => {
  try {
    const VA = require('../lib/accounting/vendor_activity');
    const to = vaDay(req.query.to) || vaToday();
    const out = [];
    for (const c of await VA.liveCommunities(supabase)) {
      const from = vaDay(req.query.from) || String(c.gl_cutover_date).slice(0, 10);
      try {
        const r = await VA.vendorActivity(supabase, { communityId: c.id, from, to });
        out.push({ community_id: c.id, name: c.name, from, to, ties: r.summary.ties, ending_cents: r.summary.ending_cents, gl_cents: r.control && r.control.ending ? r.control.ending.gl_cents : null,
          difference_cents: r.control && r.control.ending ? r.control.ending.difference_cents : null, exceptions: r.summary.exceptions, blocking: r.summary.blocking });
      } catch (e) { out.push({ community_id: c.id, name: c.name, from, to, error: e.message }); }
    }
    res.json({ to, associations: out });
  } catch (err) {
    console.error('[ap] vendor activity portfolio failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

router.get('/aging', async (req, res) => {
  try {
    const { community_id } = req.query;
    if (!community_id) return res.status(400).json({ error: 'community_id_required' });
    const { data, error } = await supabase
      .from('v_ap_aging')
      .select('*, vendors(name, category)')
      .eq('community_id', community_id)
      .order('total_balance_cents', { ascending: false });
    if (error) throw error;
    const totals = (data || []).reduce((acc, r) => {
      acc.total += Number(r.total_balance_cents || 0);
      acc.current += Number(r.current_cents || 0);
      acc.b1_30 += Number(r.bucket_1_30_cents || 0);
      acc.b31_60 += Number(r.bucket_31_60_cents || 0);
      acc.b61_90 += Number(r.bucket_61_90_cents || 0);
      acc.over_90 += Number(r.over_90_cents || 0);
      return acc;
    }, { total: 0, current: 0, b1_30: 0, b31_60: 0, b61_90: 0, over_90: 0 });
    res.json({ rows: data || [], totals });
  } catch (err) {
    console.error('[ap] aging failed:', err);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ---------------------------------------------------------------------------
// Prepaid amortization. A bill coded to a prepaid asset (e.g. 1400 Prepaid
// Insurance) must amortize to expense over its applicable period. GET returns
// whether this is a prepaid bill, the suggested period + expense account, and
// any schedule already set up; POST creates the recognition schedule (the
// recognition engine then posts ~1/12 monthly, Dr expense / Cr prepaid).
// (Ed 2026-09-03, Celina's LOPF Harned insurance ACH.)
// ---------------------------------------------------------------------------
async function loadInvoiceForAmortization(id) {
  const { data: inv } = await supabase.from('ap_invoices')
    .select('id, community_id, total_cents, invoice_date, vendor_invoice_number, coded_gl_account_id, posting_journal_entry_id, coded_account:coded_gl_account_id(account_number, account_name, account_type)')
    .eq('id', id).maybeSingle();
  return inv;
}

router.get('/invoices/:id/amortization', async (req, res) => {
  try {
    const { suggestForInvoice } = require('../lib/accounting/prepaid_amortization');
    const inv = await loadInvoiceForAmortization(req.params.id);
    if (!inv) return res.status(404).json({ error: 'invoice_not_found' });
    const suggestion = inv.coded_account ? await suggestForInvoice({ supabase, invoice: inv }) : { is_prepaid: false };

    // An existing schedule for this prepaid + amount (best-effort match).
    let schedule = null;
    if (inv.coded_account && suggestion.is_prepaid) {
      const { data: sch } = await supabase.from('recognition_schedules')
        .select('id, status, start_month, term_months, monthly_amount_cents, period_start, period_end, balance_account_number')
        .eq('community_id', inv.community_id).eq('schedule_type', 'prepaid_expense')
        .eq('balance_account_number', inv.coded_account.account_number).eq('recognize_amount_cents', inv.total_cents)
        .in('status', ['active', 'fully_recognized']).order('created_at', { ascending: false }).limit(1).maybeSingle();
      if (sch) {
        const { data: seg } = await supabase.from('recognition_schedule_segments').select('income_account_number').eq('schedule_id', sch.id).limit(1).maybeSingle();
        schedule = { ...sch, expense_account_number: seg ? seg.income_account_number : null };
      }
    }
    res.json({ is_prepaid: !!suggestion.is_prepaid, coded: !!inv.coded_gl_account_id, community_id: inv.community_id, suggestion, schedule });
  } catch (err) {
    console.error('[ap] amortization get failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

router.post('/invoices/:id/amortization', express.json(), async (req, res) => {
  try {
    const { setupPrepaidAmortization } = require('../lib/accounting/prepaid_amortization');
    const inv = await loadInvoiceForAmortization(req.params.id);
    if (!inv) return res.status(404).json({ error: 'invoice_not_found' });
    const b = req.body || {};
    const result = await setupPrepaidAmortization({
      supabase, invoice: inv,
      expenseAccountNumber: b.expense_account_number,
      periodStart: b.period_start, periodEnd: b.period_end, label: b.label,
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    console.error('[ap] amortization setup failed:', err.message);
    res.status(400).json({ error: safeErrorMessage(err), detail: err.message });
  }
});

module.exports = { router };
