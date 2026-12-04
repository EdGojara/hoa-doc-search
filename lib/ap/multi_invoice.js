// ============================================================================
// lib/ap/multi_invoice.js  (Ed 2026-12-04)
// ----------------------------------------------------------------------------
// Ed: "Have Emma process both invoices using Martha's coding instructions, check for duplicates and route them through
// the normal payment approval process. I also want to know whether ... other invoices sent directly to Emma are not
// being processed."
//
// One PDF can hold several invoices (Martha's "LOPF Dec 2026.pdf": High Tech Lawn #34078 on page 1, #34079 on page 2).
// AP intake reads a file as ONE bill, so the second invoice never reached Payables. Here the stored file is read page
// by page with the same invoice reader intake uses, and the page that prints the invoice number asked for gives the
// bill's figures. Nothing is typed in by a person or a teammate: the amount, dates and lines are the reader's.
//
// Read-only. Entering the bill is commitInvoice (lib/ap/intake), with its duplicate checks and approval routing.
// ============================================================================

const BUCKET = 'documents';

/** PURE. The invoice number as a comparable key: letters and digits only, leading zeros dropped, case ignored. */
function invoiceKey(s) { return String(s == null ? '' : s).toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^0+(?=.)/, ''); }

/** Split a PDF into single-page PDFs (Buffers). A file that is not a multi-page PDF comes back as itself. */
async function splitPages(buffer) {
  const { PDFDocument } = require('pdf-lib');
  let src;
  try { src = await PDFDocument.load(buffer, { ignoreEncryption: true }); } catch (_) { return [buffer]; }
  const n = src.getPageCount();
  if (n <= 1) return [buffer];
  const out = [];
  for (let i = 0; i < n; i++) {
    const one = await PDFDocument.create();
    const [pg] = await one.copyPages(src, [i]);
    one.addPage(pg);
    out.push(Buffer.from(await one.save()));
  }
  return out;
}

/**
 * Read every page of a stored bill file. -> [{ page, extracted } | { page, error }]
 * deps: { download(path) -> Buffer, extract(buffer) -> extracted } for tests.
 */
async function readPages(supabase, storagePath, deps = {}) {
  const download = deps.download || (async (p) => {
    const { data, error } = await supabase.storage.from(BUCKET).download(p);
    if (error) throw new Error(`stored bill file: ${error.message}`);
    return Buffer.from(await data.arrayBuffer());
  });
  const extract = deps.extract || require('./invoice_extract').extractInvoice;
  const buf = await download(storagePath);
  const pages = await splitPages(buf);
  const out = [];
  for (let i = 0; i < pages.length; i++) {
    try { out.push({ page: i + 1, extracted: await extract(pages[i]) }); } catch (e) { out.push({ page: i + 1, error: String(e.message).slice(0, 200) }); }
  }
  return out;
}

/** PURE. The page read that prints this invoice number; null when none or more than one with different totals. */
function pageFor(reads, invoiceNumber) {
  const want = invoiceKey(invoiceNumber);
  if (!want) return null;
  const hits = (reads || []).filter((r) => r.extracted && invoiceKey(r.extracted.invoice_number) === want && Number(r.extracted.total_cents) > 0);
  if (!hits.length) return null;
  if (new Set(hits.map((h) => h.extracted.total_cents)).size > 1) return { ambiguous: true, pages: hits.map((h) => h.page) };
  return hits[0];
}

module.exports = { invoiceKey, splitPages, readPages, pageFor };
