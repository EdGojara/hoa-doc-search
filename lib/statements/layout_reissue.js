// ============================================================================
// lib/statements/layout_reissue.js  (Ed Gojara 2026-12-04, every association)
// ----------------------------------------------------------------------------
// "For a formatting-only correction, preserve the original approved accounting data, cutoff date, account numbers and
// property list. Do not recalculate balances or change the batch population. If a new hold affects a property, identify
// it separately before release. Preserve the original PDF and approval history for audit purposes, but disable the old
// file for printing and mailing. This should be a permanent capability available for all associations."
//
// A LAYOUT REISSUE re-renders a withdrawn statement run's own approved document with the current statement stylesheet.
// Nothing is selected or computed again:
//   - the statement pages (every <section>, its text, amounts, account numbers and scanlines) are the old run's HTML,
//     byte for byte; only the <style> block is replaced (the embedded OCR font face is kept);
//   - the manifest, per-lot records, rules, exceptions and summary files are copied unchanged, so the property list,
//     balances and manifest SHA are the original's;
//   - the new PDF must have the same page count and, page by page, the same text (whitespace aside) as the original PDF,
//     or the reissue fails and nothing is uploaded;
//   - holds placed on a batch lot after the original build are listed separately (new_holds) for the owner before
//     release; the population is not changed.
// The original run stays on file (superseded, withdrawn, with its approval and release history); its print file is
// served only as an owner's audit copy (statement_runs.signedUrl).
// ============================================================================
const crypto = require('crypto');
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

/** PURE: the old document with the current stylesheet. -> { html, css_sha256, body_sha256, face } */
function restyle(oldHtml, { statementCss, announceCss }) {
  const s = oldHtml.indexOf('<style>'); const e = oldHtml.indexOf('</style>', s);
  if (s < 0 || e < 0) throw new Error('the original document has no stylesheet block');
  const style = oldHtml.slice(s + 7, e);
  const m = /^@font-face \{[^}]*\}/.exec(style);
  const face = m ? m[0] : '';
  const ann = announceCss && style.endsWith(announceCss);
  const css = `${statementCss}${ann ? announceCss : ''}`;
  const html = `${oldHtml.slice(0, s)}<style>${face}${css}${oldHtml.slice(e)}`;
  return { html, css_sha256: sha256(css), body_sha256: sha256(oldHtml.slice(e)), face: !!face, announcement_css: !!ann };
}

/** Text of each page of a PDF, whitespace removed (wrapping may move; the characters and their order may not). */
async function pageTexts(pdfBytes) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(pdfBytes), verbosity: 0, isEvalSupported: false }).promise;
  const out = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const tc = await page.getTextContent();
    out.push(tc.items.map((i) => i.str || '').join('').replace(/\s+/g, ''));
    page.cleanup();
  }
  await doc.destroy();
  return out;
}

/** PURE: compare two page-text lists. -> [] or problems */
function compareTexts(a, b) {
  if (a.length !== b.length) return [`the page count changed: ${a.length} before, ${b.length} after`];
  const diff = [];
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) diff.push(i + 1);
  return diff.length ? [`the text changed on ${diff.length} page(s), first page ${diff[0]}`] : [];
}

/** PURE: active holds on the batch's lots that were not in the original build's hold snapshot. */
function newHolds(active, snapshot, lots) {
  const had = new Set((snapshot || []).map((h) => h.id));
  const accts = new Set(); const props = new Set();
  for (const l of lots || []) { if (l.account_number) accts.add(String(l.account_number)); if (l.property_id) props.add(String(l.property_id)); }
  return (active || []).filter((h) => !had.has(h.id) && (accts.has(String(h.account_number)) || (h.property_id && props.has(String(h.property_id)))))
    .map((h) => ({ id: h.id, account_number: h.account_number, property_id: h.property_id || null, category: h.reason_category, reason: h.reason, created_at: h.created_at }));
}

/** The reissue's files from the source run's files (buffers). -> { files, report } or throws */
async function rebuild({ srcFiles, browser, statementCss, announceCss }) {
  const htmlName = Object.keys(srcFiles).find((n) => n.endsWith('.html'));
  const pdfName = Object.keys(srcFiles).find((n) => n.endsWith('.pdf') && !/counsel_notices/i.test(n));
  if (!htmlName || !pdfName) throw new Error('the original run has no statement document and print PDF to reissue');
  const oldHtml = srcFiles[htmlName].toString('utf8');
  const r = restyle(oldHtml, { statementCss, announceCss });
  const page = await browser.newPage();
  let pdf;
  try {
    await page.setContent(r.html, { waitUntil: 'load', timeout: 0 });
    await page.evaluate(() => document.fonts.ready);
    if (r.face) {
      const ok = await page.evaluate(() => [...document.fonts].some((f) => f.family.replace(/["']/g, '') === 'StatementOCR' && f.status === 'loaded'));
      if (!ok) throw new Error('the OCR-A font embedded in the original document did not load');
    }
    pdf = Buffer.from(await page.pdf({ format: 'Letter', printBackground: true, preferCSSPageSize: true, margin: { top: 0, right: 0, bottom: 0, left: 0 }, timeout: 0 }));
  } finally { await page.close(); }
  const before = await pageTexts(srcFiles[pdfName]);
  const after = await pageTexts(pdf);
  const problems = compareTexts(before, after);
  if (problems.length) throw new Error(`the reissue is not formatting-only: ${problems.join('; ')}`);
  const files = { ...srcFiles, [htmlName]: Buffer.from(r.html), [pdfName]: pdf };
  const report = { html: htmlName, pdf: pdfName, pages: after.length, text_identical_pages: after.length, old_pdf_sha256: sha256(srcFiles[pdfName]), new_pdf_sha256: sha256(pdf),
    old_html_sha256: sha256(srcFiles[htmlName]), new_html_sha256: sha256(Buffer.from(r.html)), statement_body_sha256: r.body_sha256, css_sha256: r.css_sha256, ocr_face_kept: r.face };
  return { files, report };
}

module.exports = { restyle, pageTexts, compareTexts, newHolds, rebuild, sha256 };
