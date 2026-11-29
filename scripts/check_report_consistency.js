#!/usr/bin/env node
// scripts/check_report_consistency.js — READ-ONLY. For every association whose books trustEd keeps
// and each month end given, runs the income statement, budget vs actual, rolling 12-month statement,
// balance sheet and trial balance and checks that comparable amounts agree to the cent
// (lib/accounting/report_consistency.js). Writes nothing.
//
//   node scripts/check_report_consistency.js [--months 2026-08,2026-09,2026-10,2026-11] [--community <id>] [--json]
// Exit 1 when any comparison fails. "explained" (a fund-balance roll explained by direct
// fund-balance entries) and "skipped" (not available in trustEd) are reported, never failures.
// CI runs the same check on a synthetic association (tests/test_gl_activity.js).
require('dotenv').config({ quiet: true });
const arg = (k) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : null; };
const lastDay = (ym) => { const [y, m] = ym.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };
const money = (c) => (c == null ? 'n/a' : `${c < 0 ? '-' : ''}$${(Math.abs(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);

(async () => {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_KEY) { console.log('SKIP  report consistency (live): no database configured; CI runs it on fixtures (tests/test_gl_activity.js)'); return; }
  const { createClient } = require('@supabase/supabase-js');
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const GA = require('../lib/accounting/gl_activity');
  const RC = require('../lib/accounting/report_consistency');
  const TBD = require('../lib/accounting/trial_balance_detail');
  const months = (arg('months') || '2026-08,2026-09,2026-10,2026-11').split(',').map((m) => lastDay(m.trim()));
  let q = supabase.from('communities').select('id, name, books_of_record, financials_active').order('name');
  if (arg('community')) q = q.eq('id', arg('community'));
  const { data: comms, error } = await q;
  if (error) throw error;
  const out = []; let failures = 0;
  for (const c of comms || []) {
    if (c.books_of_record && c.books_of_record !== 'trusted') { out.push({ community: c.name, skipped: `books kept in ${c.books_of_record}` }); continue; }
    if (c.financials_active === false) { out.push({ community: c.name, skipped: 'financials not active' }); continue; }
    const ledger = await GA.loadLedger(supabase, c.id, { to: months[months.length - 1] });
    if (!ledger.lines.length) { out.push({ community: c.name, skipped: 'no journal entries' }); continue; }
    const tbInputs = await TBD.loadCommunityTrialBalanceInputs(supabase, c.id);
    const r = await RC.checkCommunity({ ledger, tbInputs, monthEnds: months });
    failures += r.failures.length;
    out.push({ community: c.name, passed: r.passed, failures: r.failures, explained: r.explained, skipped: r.skipped.length });
  }
  if (process.argv.includes('--json')) { console.log(JSON.stringify(out, null, 2)); process.exit(failures ? 1 : 0); }
  for (const o of out) {
    if (o.skipped && typeof o.skipped === 'string') { console.log(`-     ${o.community}: skipped (${o.skipped})`); continue; }
    console.log(`${o.failures.length ? 'FAIL ' : 'ok   '} ${o.community}: ${o.passed} comparisons agree to the cent, ${o.failures.length} differ, ${o.explained.length} explained, ${o.skipped} not available`);
    for (const f of o.failures) console.log(`        ${f.month_end} ${f.label}: ${money(f.a)} vs ${money(f.b)} (difference ${money(f.diff)})`);
    for (const x of o.explained) console.log(`        ${x.month_end} explained: ${x.label}; ${money(x.diff)} posted straight to fund balance (${(x.explained_by.references || []).join(', ')})`);
  }
  console.log(failures ? `\n${failures} comparison(s) differ` : '\nAll comparable amounts agree across the reports.');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e.stack || e.message); process.exit(1); });
