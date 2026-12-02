// ============================================================================
// lib/statements/attribution.js  (Ed 2026-12-02: the presentation standard)
// ----------------------------------------------------------------------------
// The one preparer attribution on every client-facing financial report Kat produces, for every
// association: statements, budgets, bank reconciliation workpapers, their PDFs and Excel files.
//   Prepared by Kat Reed | Accounting Manager
//   Bedrock Association Management | trustEd
// Technical attribution (which AI teammate or engineering session prepared or compiled what, with
// provenance) belongs in the internal audit records (accounting_runs provenance, audit events),
// never on a client-facing page.
// ============================================================================
const LINE1 = 'Prepared by Kat Reed | Accounting Manager';
const LINE2 = 'Bedrock Association Management | trustEd';
const LINES = [LINE1, LINE2];
const escHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// Two lines of HTML (a header/footer template or a printed foot).
const html = (sep = '<br>') => LINES.map(escHtml).join(sep);

module.exports = { LINE1, LINE2, LINES, html };
