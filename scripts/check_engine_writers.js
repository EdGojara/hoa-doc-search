#!/usr/bin/env node
// ============================================================================
// scripts/check_engine_writers.js  (control accounts, 2026-11-29)
// ----------------------------------------------------------------------------
// One accounting engine: application code never inserts journal entries, journal lines, owner-ledger rows or
// native charges itself; it hands the engine the business event (lib/accounting/posting.js -> gl_post_entry).
// The database refuses such a write on a control account (migration 600) for every writer; this check stops a
// NEW writer from being added at all. Each file listed in ALLOWED is a known writer with its reason; a writer
// in any other file fails the build.
// ============================================================================
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const ALLOWED = {
  'lib/accounting/posting.js': 'the engine entry point; its pre-599 legacy path inserts header + lines',
  'lib/accounting/homeowner_charge.js': 'the engine\'s own pre-599 fallback for owner rows',
  'lib/accounting/assessment_billing.js': 'pre-599 branch only; on the engine when control accounts are registered',
  'lib/accounting/late_fee_interest.js': 'pre-599 branch only; on the engine when control accounts are registered',
  'lib/accounting/ar_engine.js': 'pre-599 branch only (createCharge); recordPayment posts no control line (12000 chart)',
  'lib/accounting/assessment_proration.js': 'ledger-only path, refused for associations on the GL (control_account)',
  'lib/accounting/record_payment.js': 'no callers (retired)',
  'lib/ar/monthly_interest.js': 'pre-599 branch only; on the engine when control accounts are registered',
  'lib/payments/check_receipts.js': 'DRAFT owner rows (uncounted) that the engine commits with their entry',
  'lib/banking/monthly_rec.js': 'DRAFT reversal rows the engine commits; pre-599 receipt rows',
  'lib/collections/notices.js': 'DRAFT fee row the engine commits with its entry',
  'lib/ap/early_prepay.js': 'direct prepaid-recognition fallback for a closed period (no control-account line)',
  'lib/payments/assessment_posting.js': 'no callers (retired; Stripe payments post through payment_store)',
  'api/transactions.js': 'owner-ledger uploads for associations NOT on the GL; committing one for a registered association is refused by the database',
  'lib/vantaca/extractors/transaction_history.js': 'history import for associations NOT on the GL; refused by the database for registered ones',
};
const PAT = /\.from\(\s*['"](journal_entries|journal_entry_lines|homeowner_transactions|ar_charges)['"]\s*\)\s*\.insert\(/g;
const files = [];
const walk = (d) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) { if (f.name !== 'node_modules') walk(p); } else if (p.endsWith('.js')) files.push(p); } };
walk(path.join(ROOT, 'lib')); walk(path.join(ROOT, 'api')); files.push(path.join(ROOT, 'server.js'));
const bad = [];
for (const f of files) {
  const rel = path.relative(ROOT, f).replace(/\\/g, '/');
  const s = fs.readFileSync(f, 'utf8');
  const hits = [...s.matchAll(PAT)].map((m) => m[1]);
  if (hits.length && !ALLOWED[rel]) bad.push(`${rel}: inserts into ${[...new Set(hits)].join(', ')} directly; hand the engine the business event (postJournalEntry owner_items / line.owner)`);
}
if (bad.length) { console.error(`FAIL  ${bad.length} file(s) write accounting records outside the engine:\n  ${bad.join('\n  ')}`); process.exit(1); }
console.log(`✓ no new accounting writer outside the engine (${Object.keys(ALLOWED).length} known, each with its reason)`);
