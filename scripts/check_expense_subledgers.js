#!/usr/bin/env node
// scripts/check_expense_subledgers.js — READ-ONLY. For every association whose books trustEd keeps, the accrued-expense
// and prepaid-expense subsidiary ledgers vs their GL accounts at each month end, by account and fund
// (lib/accounting/expense_subledgers.js): what is supported by recorded detail, what the exact history links
// would support (evidence-based, not yet written), and the exceptions that need Kat's evidence. Writes nothing.
//
//   node scripts/check_expense_subledgers.js [--months 2026-08,2026-09,2026-10,2026-11] [--community <id>] [--json] [--exceptions]
require('dotenv').config({ quiet: true });
const arg = (k) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : null; };
const lastDay = (ym) => { const [y, m] = ym.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };
const money = (c) => (c == null ? 'n/a' : `${c < 0 ? '-' : ''}$${(Math.abs(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
(async () => {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_KEY) { console.log('SKIP  expense subledgers (live): no database configured'); return; }
  const { createClient } = require('@supabase/supabase-js');
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const X = require('../lib/accounting/expense_subledgers');
  const months = (arg('months') || '2026-08,2026-09,2026-10,2026-11').split(',').map((m) => lastDay(m.trim()));
  let q = supabase.from('communities').select('id, name, books_of_record, financials_active').order('name');
  if (arg('community')) q = q.eq('id', arg('community'));
  const { data: comms, error } = await q; if (error) throw error;
  const out = [];
  for (const c of comms || []) {
    if ((c.books_of_record && c.books_of_record !== 'trusted') || c.financials_active === false) continue;
    const F = await X.loadFacts(supabase, c.id);
    if (!F.accounts.length || !F.lines.length) { out.push({ community: c.name, accounts: F.accounts.map((a) => a.account_number), none: true }); continue; }
    const plan = X.historyLinkPlan(F);
    const monthsOut = months.map((e) => {
      const rec = X.invariant(F, e); const pl = X.invariant(F, e, { plan });
      const row = (k) => ({ gl_cents: pl[k].gl_cents, recorded_cents: rec[k].subledger_cents, with_exact_links_cents: pl[k].subledger_cents, unsupported_cents: pl[k].gl_cents - pl[k].subledger_cents,
        by_account_fund: pl[k].by_account_fund.map((r) => ({ account: r.account_number, fund: r.fund_code, registered: r.registered, gl_cents: r.gl_cents, supported_cents: r.subledger_cents, unsupported_cents: r.difference_cents })) });
      return { month_end: e, accrued: row('accrued'), prepaid: row('prepaid'), open_items: pl.items.filter((i) => i.open_cents).length, stale_items: pl.stale_items.length, schedule_flags: pl.schedules.filter((s) => s.flags.length).length };
    });
    out.push({ community: c.name, accounts: F.accounts.map((a) => `${a.account_number}${a.registered ? '*' : ''}`), links: plan.links.length, exceptions: plan.exceptions, months: monthsOut });
  }
  if (process.argv.includes('--json')) { console.log(JSON.stringify(out, null, 2)); return; }
  for (const o of out) {
    if (o.none) { console.log(`-     ${o.community}: no accrued / prepaid expense activity (${o.accounts.join(', ') || 'no such accounts'})`); continue; }
    console.log(`\n${o.community}  accounts ${o.accounts.join(', ')}  exact links ${o.links}  exceptions ${o.exceptions.length}`);
    for (const m of o.months) {
      const f = (x) => `GL ${money(x.gl_cents)} | supported ${money(x.with_exact_links_cents)} (recorded ${money(x.recorded_cents)}) | unsupported ${money(x.unsupported_cents)}`;
      console.log(`  ${m.month_end}  accrued: ${f(m.accrued)}`);
      console.log(`  ${m.month_end}  prepaid: ${f(m.prepaid)}   open accruals ${m.open_items}, stale ${m.stale_items}, schedule flags ${m.schedule_flags}`);
    }
    if (process.argv.includes('--exceptions')) for (const x of o.exceptions) console.log(`     EXC ${x.posting_date} ${x.reference} ${x.account_number} ${money(x.amount_cents)} [${x.source_module}] ${x.description.slice(0, 80)} — ${x.why}`);
  }
})().catch((e) => { console.error(e.stack || e.message); process.exit(1); });
