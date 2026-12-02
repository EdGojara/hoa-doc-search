// ============================================================================
// lib/statements/status.js  (Ed 2026-12-02: the reporting standard for every association)
// ----------------------------------------------------------------------------
// Routine management financial reports (statements, budgets, management reports, bank
// reconciliation workpapers; PDF and Excel) carry ONE status designation:
//   DRAFT  while the report is not final (its period is not closed, its budget not adopted);
//   none   once final.
// No preliminary or unaudited language, no references to unclosed months or pending
// reconciliations, no redundant disclaimers. Explanations, material uncertainties and budget
// assumptions stay. The status comes from the report's own finalized state, never from a
// per-association setting. Close controls and audit records are unchanged: the model still carries
// closed_through / closed_at for them; only the printed designation follows this standard.
// ============================================================================
const DRAFT = 'DRAFT';
const FINAL_STATES = new Set(['closed', 'final', 'adopted', 'approved']);
const isFinal = (lifecycle) => !!(lifecycle && FINAL_STATES.has(String(lifecycle.status || '').toLowerCase()));
// The printed designation: 'DRAFT' or '' (final).
const label = (lifecycle) => (isFinal(lifecycle) ? '' : DRAFT);

// Phrases the standard removes from client-facing reports.
const BANNED = [
  { code: 'preliminary', re: /\bpreliminary\b/i },
  { code: 'unaudited', re: /\bunaudited\b/i },
  { code: 'subject_to_close', re: /subject to (the )?(completion|close|month-end|account reconciliation)/i },
  { code: 'period_not_closed', re: /period not closed|this period is still open|no month has been closed|month-end review/i },
  { code: 'not_approved_status', re: /PROPOSED\s*[–-]\s*NOT APPROVED|DRAFT\s*[–-]\s*(PERIOD|PROPOSED)/i },
  { code: 'engineering_attribution', re: /claude|compiled by/i },
  // Ed 2026-12-02 content standard: no negative observations about missing documentation, and no internal
  // accounting, control, conversion or system commentary in client-facing reports (internal workpapers only).
  { code: 'missing_documentation', re: /not documented|not located|no evidence|unable to (locate|find|confirm)|could not (be )?(locate|located|find|found|verif)|approval (is |was )?not|missing documentation|no record of/i },
  { code: 'deferral_without_evidence', re: /\b(deferred|carried (over|forward)) from (19|20)\d{2}\b|no deposit has been paid/i },
  { code: 'internal_control_or_system', re: /internal control|control deficienc|statement engine|ledger engine|prior system|conversion|Vantaca|system (issue|error|defect)|tie-?out|do not distribute/i },
];
const ATTR = require('./attribution');

// Scan the rendered text of one client-facing report. -> { ok, issues: [{ code, text }] }
function scanReportText(text, { final = false } = {}) {
  const t = String(text || '');
  const issues = [];
  for (const b of BANNED) { const m = t.match(b.re); if (m) issues.push({ code: b.code, text: m[0] }); }
  const flat = t.replace(/\s+/g, ' ');
  if (!(flat.includes(ATTR.LINE1) && flat.includes(ATTR.LINE2))) issues.push({ code: 'attribution_missing', text: ATTR.LINES.join(' / ') });
  const hasDraft = /\bDRAFT\b/.test(t);
  if (!final && !hasDraft) issues.push({ code: 'draft_missing', text: DRAFT });
  if (final && hasDraft) issues.push({ code: 'draft_on_final', text: DRAFT });
  return { ok: !issues.length, issues };
}

module.exports = { DRAFT, isFinal, label, BANNED, scanReportText };
