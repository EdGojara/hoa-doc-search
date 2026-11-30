#!/usr/bin/env node
// scripts/link_expense_history.js — the exact history links for accrued / prepaid expense lines posted before the
// account was a control account (lib/accounting/expense_subledgers.historyLinkPlan; migration 609
// gl_link_expense_history). DRY RUN by default: prints the links (each from exact evidence) and the exceptions
// that need Kat's evidence. --apply records the links (subsidiary detail only; nothing is posted). Never plugs.
//
//   node scripts/link_expense_history.js --community <id> [--apply] [--actor 'Kat (AI accounting manager)']
require('dotenv').config({ quiet: true });
const arg = (k) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : null; };
const money = (c) => `${c < 0 ? '-' : ''}$${(Math.abs(c) / 100).toFixed(2)}`;
(async () => {
  const cid = arg('community'); if (!cid) { console.error('--community <id> is required'); process.exit(2); }
  const { createClient } = require('@supabase/supabase-js');
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const X = require('../lib/accounting/expense_subledgers');
  const F = await X.loadFacts(supabase, cid);
  const plan = X.historyLinkPlan(F);
  for (const k of plan.links) console.log(`link  ${k.posting_date} ${k.reference} ${money(k.amount_cents)} ${k.position} ${k.kind}${k.new_item ? ' (new accrual item)' : ''}${k.recognition_schedule_id ? ` schedule ${k.recognition_schedule_id.slice(0, 8)}` : ''} — ${k.evidence.basis}`);
  for (const e of plan.exceptions) console.log(`EXC   ${e.posting_date} ${e.reference} ${e.account_number} ${money(e.amount_cents)} — ${e.why}`);
  console.log(`\n${plan.links.length} exact link(s), ${plan.exceptions.length} exception(s) for Kat.`);
  if (!process.argv.includes('--apply')) { console.log('DRY RUN: nothing recorded. --apply records the exact links.'); return; }
  if (!plan.links.length) return;
  const links = plan.links.map(({ journal_entry_id, reference, posting_date, account_id, ...k }) => k);
  const { data, error } = await supabase.rpc('gl_link_expense_history', { p: { community_id: cid, created_by: arg('actor') || 'history_link script', links } });
  if (error) { console.error(`not recorded: ${error.message}`); process.exit(1); }
  console.log('recorded', JSON.stringify(data));
})().catch((e) => { console.error(e.stack || e.message); process.exit(1); });
