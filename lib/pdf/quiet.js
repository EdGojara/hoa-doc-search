// Ed 2026-12-02: pdf-parse 1.1.1 bundles pdf.js v1.10.100, which prints
// "Warning: TT: undefined function: N" (and similar font-hinting notices) for
// every PDF with unusual embedded fonts. Text extraction is unaffected; the
// lines only flood the Render logs. pdf-parse exposes no option for this, so we
// set the bundled pdf.js to errors-only once at startup. Errors still log.
// The worker half (in-process in Node) receives this level on 'configure'.
// pdfjs-dist call sites already pass verbosity: 0 themselves.
function quietPdfWarnings() {
  try {
    const P = require('pdf-parse/lib/pdf.js/v1.10.100/build/pdf.js');
    P.verbosity = 0; // VERBOSITY_LEVELS.errors
    return P.verbosity;
  } catch (e) {
    console.warn('[pdf] could not set pdf.js verbosity:', e.message);
    return null;
  }
}
module.exports = { quietPdfWarnings };
