// Ed 2026-12-02: pdf-parse 1.1.1 bundles pdf.js v1.10.100, which prints
// "Warning: TT: undefined function: N" (and similar font-hinting notices) for
// every PDF with unusual embedded fonts. Text extraction is unaffected; the
// lines only flood the Render logs. pdf-parse exposes no option for this, so we
// set the bundled pdf.js to errors-only once at startup. Errors still log.
//
// Two halves need it. The main pdf.js module takes `verbosity` directly. The
// font parsing happens in the worker half, which in Node runs in-process as a
// "fake worker": pdf.js only sends the worker its verbosity ('configure') for a
// real web worker, so the fake worker stays at "warnings" unless we hand it the
// level ourselves. We wrap WorkerMessageHandler.setup so every fake worker is
// configured to errors-only the moment it is created.
// pdfjs-dist (v5) call sites already pass verbosity: 0 themselves.
const BUILD = 'pdf-parse/lib/pdf.js/v1.10.100/build/';
const ERRORS_ONLY = 0;
let workerPatched = false;

function quietPdfWarnings() {
  try {
    const P = require(BUILD + 'pdf.js');
    P.verbosity = ERRORS_ONLY;
  } catch (e) {
    console.warn('[pdf] could not set pdf.js verbosity:', e.message);
    return null;
  }
  try {
    const W = require(BUILD + 'pdf.worker.js'); // same module pdf.js loads for its fake worker
    const h = W && W.WorkerMessageHandler;
    if (h && !workerPatched && typeof h.setup === 'function') {
      const orig = h.setup;
      h.setup = function setupQuiet(handler, port) {
        const r = orig.apply(this, arguments);
        try {
          const cfg = handler && handler.actionHandler && handler.actionHandler.configure;
          if (cfg) cfg[0].call(cfg[1], { verbosity: ERRORS_ONLY });
        } catch (e) { console.warn('[pdf] could not quiet the pdf.js worker:', e.message); }
        return r;
      };
      workerPatched = true;
    }
  } catch (e) {
    console.warn('[pdf] could not patch the pdf.js worker:', e.message);
  }
  return ERRORS_ONLY;
}
module.exports = { quietPdfWarnings };
