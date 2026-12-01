#!/usr/bin/env node
// ============================================================================
// scripts/remediate_future_autodrafts.js  (Ed 2026-12-01, after migration 622)
// ----------------------------------------------------------------------------
// Ed: "address the 13 scheduled autodrafts totaling $13,678.71 that have been
// prematurely recorded as payments. Preserve the invoice accruals and scheduled
// payment information."
//
// For each named payment that is a live ACH payment dated AFTER today (a draft
// recorded before it happened):
//   1. void it through the sanctioned path (lib/accounting/ap_payment_void.voidPayment):
//      the payment entry is reversed on its own date, the payment is marked voided,
//      and its bill is reopened by gl_ap_reconcile_invoice, which (migration 622)
//      keeps the bill's real approval state;
//   2. keep the bill's accrual (nothing touches it);
//   3. record the draft as SCHEDULED on the bill (autodraft_scheduled_date = the
//      payment's date; the open amount is unchanged), which posts nothing.
// Refuses unless migration 622 is applied, the set is exactly the expected count
// and total, every payment is future-dated, ACH, live and fully applies to one bill.
// Dry run by default: prints before / after per association (cash GL, AP GL, AP
// subledger open total and the tie) using the as-of-month-end balances.
//
//   node scripts/remediate_future_autodrafts.js --ids=a0831013,... [--expect-count=13 --expect-cents=1367871] [--apply]
// ============================================================================
require('dotenv').config({ quiet: true });
const { createClient } = require('@supabase/supabase-js');

const arg = (k) => { const a = process.argv.find((x) => x.startsWith(`--${k}=`)); return a ? a.slice(k.length + 3) : null; };
const APPLY = process.argv.includes('--apply');
const ACTOR = 'payment-controls remediation (trusted builder, under Ed 2026-12-01 instruction)';
const day = (d) => String(d || '').slice(0, 10);
const usd = (c) => (Number(c) < 0 ? '-' : '') + '$' + (Math.abs(Number(c)) / 100).toFixed(2);
async function must(q, w) { const { data, error } = await q; if (error) throw new Error(`${w}: ${error.message}`); return data; }

async function balances(supabase, cid, asOf, cashGls) {
  const { glBalanceAsOf } = require('../lib/close/gather');
  const { loadOpenApAsOf } = require('../lib/accounting/ap_as_of');
  const cash = {};
  for (const gl of cashGls) cash[gl] = await glBalanceAsOf(supabase, cid, gl, asOf);
  let apNo = null; let ap = null;
  for (const n of ['20100', '2000']) { const b = await glBalanceAsOf(supabase, cid, n, asOf); if (b != null) { apNo = n; ap = -b; break; } }
  const open = (await loadOpenApAsOf(supabase, cid, asOf)).reduce((t, r) => t + Number(r.balance_cents || 0), 0);
  return { as_of: asOf, cash, ap_account: apNo, ap_gl_cents: ap, ap_subledger_open_cents: open, ap_tie_difference_cents: ap == null ? null : open - ap };
}

(async () => {
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const prefixes = String(arg('ids') || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!prefixes.length) throw new Error('--ids=<payment id prefixes> required');
  const expectCount = Number(arg('expect-count') || 13); const expectCents = Number(arg('expect-cents') || 1367871);
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date());

  // migration 622 applied?
  { const { error } = await supabase.from('ap_invoices').select('autodraft_scheduled_date').limit(1); if (error) throw new Error(`migration 622 is not applied (${error.message}); nothing done`); }

  const live = await must(supabase.from('ap_payments').select('id, community_id, vendor_id, payment_date, amount_cents, payment_method, status, bank_account_id, posting_journal_entry_id').gt('payment_date', today).neq('status', 'voided').limit(500), 'future payments');
  const picked = prefixes.map((p) => { const m = live.filter((x) => x.id.startsWith(p)); if (m.length !== 1) throw new Error(`payment ${p}: ${m.length} live future-dated matches (expected exactly 1)`); return m[0]; });
  const total = picked.reduce((t, p) => t + Number(p.amount_cents), 0);
  if (picked.length !== expectCount || total !== expectCents) throw new Error(`expected ${expectCount} payments totaling ${usd(expectCents)}; found ${picked.length} totaling ${usd(total)}`);

  const plan = [];
  for (const p of picked) {
    if (p.payment_method !== 'ach') throw new Error(`${p.id}: method ${p.payment_method}, not an automatic draft`);
    const apps = await must(supabase.from('ap_payment_applications').select('invoice_id, applied_cents').eq('payment_id', p.id), 'applications');
    if (apps.length !== 1 || Number(apps[0].applied_cents) !== Number(p.amount_cents)) throw new Error(`${p.id}: not one full application`);
    const bill = (await must(supabase.from('ap_invoices').select('id, community_id, vendor_invoice_number, total_cents, amount_paid_cents, status, approved_at, approved_by_user_id, posting_journal_entry_id, is_ach_autopay, autodraft_scheduled_date').eq('id', apps[0].invoice_id).limit(1), 'bill'))[0];
    const rel = await must(supabase.from('ap_invoice_approvals').select('id').eq('invoice_id', bill.id).eq('action', 'released_for_payment').limit(1), 'release');
    const approved = !!(bill.approved_at || bill.approved_by_user_id || rel.length);
    plan.push({ payment: p, bill, approved, expected_status_after: approved ? 'approved' : 'awaiting_approval' });
  }
  const byCommunity = {};
  for (const x of plan) (byCommunity[x.payment.community_id] = byCommunity[x.payment.community_id] || []).push(x);
  // the cash account each payment credited, read from its own entry (several were recorded with no bank account)
  const cashGlOf = new Map();
  for (const p of picked) {
    const lines = await must(supabase.from('journal_entry_lines').select('credit_cents, chart_of_accounts:account_id(account_number)').eq('journal_entry_id', p.posting_journal_entry_id).gt('credit_cents', 0), 'payment entry lines');
    cashGlOf.set(p.id, [...new Set(lines.map((l) => l.chart_of_accounts && l.chart_of_accounts.account_number).filter(Boolean))]);
  }
  const monthEnd = (d) => { const x = new Date(`${day(d).slice(0, 7)}-01T00:00:00Z`); x.setUTCMonth(x.getUTCMonth() + 1); x.setUTCDate(0); return x.toISOString().slice(0, 10); };
  const asOf = monthEnd(picked.map((p) => p.payment_date).sort().pop());

  const out = { mode: APPLY ? 'APPLY' : 'DRY RUN', today, as_of: asOf, count: picked.length, total: usd(total), communities: {} };
  for (const [cid, items] of Object.entries(byCommunity)) {
    const gls = [...new Set(items.flatMap((x) => cashGlOf.get(x.payment.id) || []))];
    const before = { month_end: await balances(supabase, cid, asOf, gls), today: await balances(supabase, cid, today, gls) };
    const results = [];
    for (const x of items) {
      const r = { payment_id: x.payment.id, cash_gl: (cashGlOf.get(x.payment.id) || []).join(','), bank_account_id: x.payment.bank_account_id, bill: x.bill.vendor_invoice_number, amount: usd(x.payment.amount_cents), draft_date: x.payment.payment_date, bill_status_before: x.bill.status, bill_approved: x.approved, expected_status_after: x.expected_status_after };
      if (APPLY) {
        const v = await require('../lib/accounting/ap_payment_void').voidPayment(supabase, { payment_id: x.payment.id, reason: `Recorded before the draft occurred (dated ${x.payment.payment_date}); reversed and scheduled instead. Accrual kept.`, actor: ACTOR });
        const after = (await must(supabase.from('ap_invoices').select('status, amount_paid_cents, approved_at, posting_journal_entry_id').eq('id', x.bill.id).limit(1), 'bill after'))[0];
        if (after.posting_journal_entry_id !== x.bill.posting_journal_entry_id) throw new Error(`${x.bill.id}: accrual changed; stop`);
        if (after.approved_at !== x.bill.approved_at) throw new Error(`${x.bill.id}: approval changed; stop`);
        await must(supabase.from('ap_invoices').update({ autodraft_scheduled_date: x.payment.payment_date, autodraft_scheduled_by: ACTOR, autodraft_scheduled_at: new Date().toISOString() }).eq('id', x.bill.id).select('id'), 'schedule');
        Object.assign(r, { reversal: v.reversal_reference, bill_status_after: after.status, open_after: usd(Number(x.bill.total_cents) - Number(after.amount_paid_cents)), scheduled: x.payment.payment_date });
      }
      results.push(r);
    }
    const afterBal = APPLY ? { month_end: await balances(supabase, cid, asOf, gls), today: await balances(supabase, cid, today, gls) } : null;
    out.communities[cid] = { before, after: afterBal, expected_change: { cash_up_cents: items.reduce((t, x) => t + Number(x.payment.amount_cents), 0), ap_up_cents: items.reduce((t, x) => t + Number(x.payment.amount_cents), 0) }, items: results };
  }
  console.log(JSON.stringify(out, null, 2));
})().catch((e) => { console.error('REFUSED:', e.message); process.exit(1); });
