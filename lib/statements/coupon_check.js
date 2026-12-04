// ============================================================================
// lib/statements/coupon_check.js  (Ed 2026-12-02: the NewFirst-approved coupon, reproduced exactly)
// ----------------------------------------------------------------------------
// Ed 12/2: "NewFirst has approved our assessment statement and coupon template ... Do not redesign or
// modify the approved coupon or scanline format. The remaining OCR-A issue is ensuring the production
// environment can reproduce the approved template using a properly licensed font."
//
// Read-only checks that a rendered statement PDF reproduces the approved coupon. Nothing here renders,
// changes the template or writes anything:
//   ocrFontFromPdf(pdf)        the OCR-A font embedded in a PDF (the approved sample, or a new build)
//   glyphDiff(a, b)            characters whose outline or advance differ between two fonts (0 = same face)
//   measureScanlines(pdf)      per page: the OCR font, its size, baseline, left edge, right clearance, and the
//                              other (body) fonts on the page
//   checkMeasurements(pages)   problems against the approved values (APPROVED below), [] when it matches
// The approved values were measured on the coupons NewFirst read-tested and approved on 2026-12-01.
// ============================================================================
'use strict';

const APPROVED = Object.freeze({
  ocr_font: /^[A-Z]{6}\+OCRAExtended$/,
  size_pt: 12.0,
  baseline_in: 0.302,
  left_in: 2.867,
  right_clear_in: 0.6,
  body_fonts: /^([A-Z]{6}\+)?Arial/,   // ArialMT (and its bold face) for the statement body
});
const TOL = Object.freeze({ size_pt: 0.01, inch: 0.002, right_clear_in: 0.005 });

// ---------------------------------------------------------------- the embedded OCR font (pdf-lib)
async function ocrFontFromPdf(pdfBytes, { pattern = /OCR/i } = {}) {
  const { PDFDocument, PDFName, PDFDict, decodePDFRawStream, PDFRawStream } = require('pdf-lib');
  const doc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true, updateMetadata: false });
  const ctx = doc.context;
  const look = (o) => (o && o.constructor && o.constructor.name === 'PDFRef' ? ctx.lookup(o) : o);
  for (const page of doc.getPages().slice(0, 3)) {
    const res = look(page.node.Resources());
    const fonts = res && look(res.get(PDFName.of('Font')));
    if (!fonts || !(fonts instanceof PDFDict)) continue;
    for (const [, ref] of fonts.entries()) {
      const f = look(ref);
      const base = String(f.get(PDFName.of('BaseFont')) || '').replace(/^\//, '');
      if (!pattern.test(base)) continue;
      const desc = f.get(PDFName.of('DescendantFonts')) ? look(look(f.get(PDFName.of('DescendantFonts'))).get(0)) : f;
      const fd = look(desc.get(PDFName.of('FontDescriptor')));
      const ff = fd && look(fd.get(PDFName.of('FontFile2')) || fd.get(PDFName.of('FontFile3')) || fd.get(PDFName.of('FontFile')));
      if (!ff) continue;
      const bytes = ff instanceof PDFRawStream ? decodePDFRawStream(ff).decode() : ff.getContents();
      return { base_font: base, bytes: Buffer.from(bytes) };
    }
  }
  return null;
}

// ---------------------------------------------------------------- glyph comparison (fontkit)
function glyphTable(font) {
  const out = new Map();
  for (const cp of font.characterSet || []) {
    const g = font.glyphForCodePoint(cp);
    if (!g || !g.id) continue;
    out.set(cp, { advance: g.advanceWidth, path: g.path ? g.path.toSVG() : '' });
  }
  return { units: font.unitsPerEm, glyphs: out };
}
/** PURE on two glyph tables: the characters of `sub` (an embedded subset) whose advance or outline differ from `ref`. */
function diffTables(sub, ref) {
  const diff = [];
  for (const [cp, g] of sub.glyphs) {
    const r = ref.glyphs.get(cp);
    if (!r || r.advance !== g.advance || r.path !== g.path) diff.push(String.fromCodePoint(cp));
  }
  return { compared: sub.glyphs.size, differ: diff, units_match: sub.units === ref.units, code_points: [...sub.glyphs.keys()] };
}
/** The characters of the embedded font that differ from the reference font file (0 = the same face). */
function glyphDiff(embeddedBytes, referenceBytes) {
  const fontkit = require('fontkit');
  const open = (b) => { const f = fontkit.create(Buffer.from(b)); return f.fonts ? f.fonts[0] : f; };
  return diffTables(glyphTable(open(embeddedBytes)), glyphTable(open(referenceBytes)));
}

// ---------------------------------------------------------------- scanline measurement (pdfjs)
async function measureScanlines(pdfBytes, { ocrPattern = /OCR/i, maxPages = null } = {}) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(pdfBytes), verbosity: 0, isEvalSupported: false }).promise;
  const pages = [];
  const n = maxPages ? Math.min(maxPages, doc.numPages) : doc.numPages;
  for (let p = 1; p <= n; p++) {
    const page = await doc.getPage(p);
    const vp = page.getViewport({ scale: 1 });
    const tc = await page.getTextContent();
    await page.getOperatorList();
    const nameOf = (i) => (page.commonObjs.has(i.fontName) ? page.commonObjs.get(i.fontName).name : i.fontName);
    const items = tc.items.filter((i) => i.str && i.str.trim());
    const ocr = items.filter((i) => ocrPattern.test(nameOf(i) || ''));
    const body = [...new Set(items.filter((i) => !ocrPattern.test(nameOf(i) || '')).map(nameOf))];
    if (!ocr.length) { pages.push({ page: p, ocr: false, body_fonts: body }); page.cleanup(); continue; }
    ocr.sort((a, b) => a.transform[4] - b.transform[4]);
    const x0 = ocr[0].transform[4]; const last = ocr[ocr.length - 1]; const x1 = last.transform[4] + last.width;
    pages.push({ page: p, ocr: true, ocr_font: nameOf(ocr[0]), size_pt: Math.hypot(ocr[0].transform[0], ocr[0].transform[1]),
      baseline_in: ocr[0].transform[5] / 72, left_in: x0 / 72, right_clear_in: (vp.width - x1) / 72,
      chars: ocr.map((i) => i.str).join('').replace(/\s+/g, '').length, body_fonts: body });
    page.cleanup();
  }
  await doc.destroy();
  return pages;
}

/** PURE. Problems with the measured pages against the approved coupon ([] = matches). expectCoupons: how many pages
 *  must carry a scanline (one per statement). */
function checkMeasurements(pages, { expectCoupons = null, approved = APPROVED } = {}) {
  const problems = [];
  const coupons = pages.filter((p) => p.ocr);
  if (!coupons.length) problems.push('no page carries an OCR scanline');
  if (expectCoupons != null && coupons.length !== Number(expectCoupons)) problems.push(`${coupons.length} scanlines for ${expectCoupons} statements`);
  const near = (a, b, t) => Math.abs(Number(a) - Number(b)) <= t;
  for (const p of coupons) {
    const bad = [];
    if (!approved.ocr_font.test(String(p.ocr_font || ''))) bad.push(`font ${p.ocr_font}`);
    if (!near(p.size_pt, approved.size_pt, TOL.size_pt)) bad.push(`size ${p.size_pt.toFixed(2)}pt`);
    if (!near(p.baseline_in, approved.baseline_in, TOL.inch)) bad.push(`baseline ${p.baseline_in.toFixed(3)}in`);
    if (!near(p.left_in, approved.left_in, TOL.inch)) bad.push(`left ${p.left_in.toFixed(3)}in`);
    if (!near(p.right_clear_in, approved.right_clear_in, TOL.right_clear_in)) bad.push(`right clearance ${p.right_clear_in.toFixed(3)}in`);
    const off = (p.body_fonts || []).filter((f) => !approved.body_fonts.test(String(f)));
    if (off.length) bad.push(`body fonts ${off.join(', ')}`);
    if (bad.length) problems.push(`page ${p.page}: ${bad.join('; ')}`);
    if (problems.length > 20) { problems.push('...'); break; }
  }
  return problems;
}

module.exports = { APPROVED, TOL, ocrFontFromPdf, glyphDiff, diffTables, glyphTable, measureScanlines, checkMeasurements };
