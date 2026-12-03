// pdf-parse's bundled pdf.js is set to errors-only, so font-hinting warnings
// ("TT: undefined function") don't flood the logs; text extraction still works.
const assert = require('assert');
const { quietPdfWarnings } = require('../lib/pdf/quiet');
(async () => {
  assert.strictEqual(quietPdfWarnings(), 0, 'pdf.js verbosity is errors-only');
  const P = require('pdf-parse/lib/pdf.js/v1.10.100/build/pdf.js');
  assert.strictEqual(P.verbosity, 0);
  // The in-process (fake) worker parses fonts; pdf.js never configures its verbosity in Node, so setup is wrapped.
  const W = require('pdf-parse/lib/pdf.js/v1.10.100/build/pdf.worker.js');
  assert.strictEqual(W.WorkerMessageHandler.setup.name, 'setupQuiet', 'worker setup is wrapped');
  quietPdfWarnings(); assert.strictEqual(W.WorkerMessageHandler.setup.name, 'setupQuiet', 'idempotent, not double-wrapped');
  // A fake-worker setup receives configure with errors-only.
  let got = null; const handler = { actionHandler: Object.create(null), on(n, f, sc) { if (n === 'configure') { const g = f; f = function (d) { got = d.verbosity; return g.call(this, d); }; } this.actionHandler[n] = [f, sc]; }, send() {} };
  W.WorkerMessageHandler.setup(handler, { addEventListener() {}, postMessage() {} });
  assert.strictEqual(got, 0, 'fake worker configured errors-only');
  // Same module instance pdf-parse uses (require cache), and parsing still works.
  const buf = require('fs').readFileSync(require('path').join(__dirname, 'fixtures/vantaca-violations/lakes-pine-forest-2026-05.pdf'));
  const logs = []; const orig = console.log; console.log = (...a) => { logs.push(a.join(' ')); };
  let text; try { text = (await require('pdf-parse')(buf)).text; } finally { console.log = orig; }
  assert.ok(String(text).trim().length > 100, 'text still extracted');
  assert.ok(!logs.some((l) => /^Warning:/.test(l)), 'no pdf.js warnings printed');
  assert.strictEqual(P.verbosity, 0, 'still errors-only after a parse');
  console.log('  \u2713 pdf.js warnings silenced, extraction intact\n\n1 passed, 0 failed');
})().catch((e) => { console.error(e); process.exit(1); });
