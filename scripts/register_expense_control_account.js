#!/usr/bin/env node
// scripts/register_expense_control_account.js — make an association's accrued-expense or prepaid-expense account a
// control account (migration 609 gl_control_register_expense). The database refuses while any line on the account
// lacks its subsidiary detail, so an account is registered only when its subsidiary ledger already equals its GL.
// DRY RUN by default: shows the account's tie and what is unsupported. --apply registers it.
//
//   node scripts/register_expense_control_account.js --community <id> --account <account number> [--apply] --actor '<who>'
require('dotenv').config({ quiet: true });
const arg = (k) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : null; };
const money = (c) => `${c < 0 ? '-' : ''}$${(Math.abs(c) / 100).toFixed(2)}`;
(async () => {
  const cid = arg('community'); const num = arg('account');
  if (!cid || !num) { console.error('--community <id> and --account <number> are required'); process.exit(2); }
  const { createClient } = require('@supabase/supabase-js');
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const X = require('../lib/accounting/expense_subledgers');
  const F = await X.loadFacts(supabase, cid);
  const a = F.accounts.find((x) => String(x.account_number) === String(num));
  if (!a) { console.error(`GL ${num} is not an accrued-expense or prepaid-expense account of this association`); process.exit(2); }
  const d = X.drilldown(F, a.id, new Date().toISOString().slice(0, 10));
  console.log(`${a.account_number} ${a.account_name} (${a.position}${a.registered ? ', already registered' : ''}): GL ${money(d.gl_cents)}; ${d.unsupported_lines.length} line(s) without subsidiary detail`);
  for (const u of d.unsupported_lines.slice(0, 30)) console.log(`   ${u.posting_date} ${u.reference} ${money(u.unsupported_cents)}`);
  if (!process.argv.includes('--apply')) { console.log('DRY RUN: not registered. --apply registers it (the database refuses while any line is unsupported).'); return; }
  if (!arg('actor')) { console.error('--actor is required to register'); process.exit(2); }
  const { data, error } = await supabase.rpc('gl_control_register_expense', { p_community: cid, p_account: a.id, p_actor: arg('actor') });
  if (error) { console.error(`not registered: ${error.message}`); process.exit(1); }
  console.log(JSON.stringify(data));
})().catch((e) => { console.error(e.stack || e.message); process.exit(1); });
