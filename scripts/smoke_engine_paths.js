#!/usr/bin/env node
// ============================================================================
// scripts/smoke_engine_paths.js  (control accounts, 2026-11-28)
// ----------------------------------------------------------------------------
// Read-only smoke test of the accounting engine against the REAL database constraints. Each payload is the
// one a module sends (check receipt, bank-rec receipt, interest, certified fee, AP invoice, AP payment,
// classification, unsupported-line correction). The payload ends with a sentinel step the engine refuses
// ("the engine does not update smoke_rollback"), so the database rolls the whole call back: nothing is
// written. If the reply is the sentinel, every insert and check before it passed in production. Any other
// error is the refusal that module would hit. Commit-time (deferred) proofs never run here; the e2e covers them.
//   node scripts/smoke_engine_paths.js [--community <id>]
// ============================================================================
require('dotenv').config();
const SENTINEL = { table: 'smoke_rollback', id: '00000000-0000-0000-0000-000000000000', set: {} };
const isSentinel = (e) => e && /the engine does not update smoke_rollback/.test(e.message || '');

async function must(q, w) { const { data, error } = await q; if (error) throw new Error(`${w}: ${error.message}`); return data; }

async function run(supabase, cid) {
  const today = new Date().toISOString().slice(0, 10);
  const per = (await must(supabase.from('accounting_periods').select('id').eq('community_id', cid).lte('period_start', today).gte('period_end', today).in('status', ['open', 'reopened']).limit(1), 'period'))[0];
  if (!per) return [{ path: 'all', ok: false, error: 'no open period today' }];
  const roles = Object.fromEntries((await must(supabase.from('community_account_roles').select('role, account_id').eq('community_id', cid), 'roles')).map((r) => [r.role, r.account_id]));
  const coa = Object.fromEntries((await must(supabase.from('chart_of_accounts').select('id, account_number').eq('community_id', cid).eq('is_active', true).limit(2000), 'chart')).map((a) => [a.account_number, a.id]));
  const ctl = await must(supabase.from('gl_control_accounts').select('account_id, position').eq('community_id', cid), 'registry');
  const ap = (ctl.find((c) => c.position === 'payable') || {}).account_id;
  const ten = (await must(supabase.from('ownership_tenures').select('id, property_id').eq('community_id', cid).is('end_date', null).eq('kind', 'owner').limit(1), 'tenure'))[0];
  const inv = (await must(supabase.from('ap_invoices').select('id, vendor_id, total_cents, amount_paid_cents').eq('community_id', cid).in('status', ['approved', 'awaiting_approval']).not('posting_journal_entry_id', 'is', null).limit(1), 'open invoice'))[0];
  const vendor = (await must(supabase.from('vendors').select('id').limit(1), 'vendor'))[0];
  const expense = coa['5000'] || coa['6000'] || Object.entries(coa).find(([n]) => /^[56]\d{3}$/.test(n))?.[1];
  const income = coa['4030'] || coa['4000'] || Object.entries(coa).find(([n]) => /^4\d{3}$/.test(n))?.[1];
  const base = (n, extra) => ({ community_id: cid, period_id: per.id, posting_date: today, reference: `SMOKE-${Date.now()}-${n}`, description: `Engine smoke test ${n} (rolled back)`, created_by: 'smoke', ...extra,
    ap: { ...((extra && extra.ap) || {}), updates: [...(((extra && extra.ap) || {}).updates || []), SENTINEL] } });
  const owner = (amt, cat, type, receipt) => ({ property_id: ten.property_id, tenure_id: ten.id, amount_cents: amt, charge_category: cat, txn_type: type, ...(receipt ? { receipt } : {}) });
  const cases = [
    ['check receipt', base('check', { source_module: 'payment_intake', lines: [{ account_id: roles.undeposited_funds, debit_cents: 100 }], owner_items: [owner(-100, 'payment', 'payment', { source_system: 'check', source_reference: `smoke-${Date.now()}` })] })],
    ['bank-rec receipt', base('bank', { source_module: 'bank_reconciliation', lines: [{ account_id: roles.undeposited_funds || roles.operating_cash, debit_cents: 100 }], owner_items: [owner(-100, 'payment', 'payment', { source_system: 'bank', source_reference: `smoke-${Date.now()}` })] })],
    ['interest', base('interest', { source_module: 'assessment_billing', lines: [{ account_id: income, credit_cents: 100 }], owner_items: [owner(100, 'interest', 'charge')] })],
    ['certified fee', base('fee', { source_module: 'certified_letter_fee', lines: [{ account_id: coa['2300'] || income, credit_cents: 3500 }], owner_items: [owner(3500, 'certified_letter', 'charge')] })],
    ['classification', base('class', { source_module: 'manual', lines: [], classifications: [{ tenure_id: ten.id, property_id: ten.property_id, debit_position: 'receivable', credit_position: 'prepaid', amount_cents: 100 }] })],
  ];
  // a real committed payment of this owner, for the return / chargeback shape (reverses_txn_id)
  const pay = (await must(supabase.from('homeowner_transactions').select('id, property_id, tenure_id, amount_cents, transaction_upload_batches!inner(status)').eq('community_id', cid).eq('txn_type', 'payment').lt('amount_cents', 0)
    .eq('transaction_upload_batches.status', 'committed').not('property_id', 'is', null).limit(20), 'a payment'))
    .find((x) => true);
  if (pay) {
    const { data: rev } = await supabase.from('homeowner_transactions').select('id').eq('reverses_txn_id', pay.id).limit(1);
    if (!(rev || []).length) cases.push(['returned check / Stripe reversal', base('ret', { source_module: 'payment_intake', lines: [{ account_id: roles.undeposited_funds || roles.operating_cash, credit_cents: -Number(pay.amount_cents) }],
      owner_items: [{ property_id: pay.property_id, tenure_id: pay.tenure_id, amount_cents: -Number(pay.amount_cents), charge_category: 'payment_reversal', txn_type: 'charge', reverses_txn_id: pay.id }] })]);
  }
  cases.push(['Stripe payment', base('stripe', { source_module: 'payment_intake', lines: [{ account_id: roles.stripe_clearing || roles.undeposited_funds, debit_cents: 100 }], owner_items: [owner(-100, 'payment', 'payment', { source_system: 'stripe', source_reference: `smoke-${Date.now()}` })] })]);
  cases.push(['transfer proration (charge due later)', base('prora', { source_module: 'assessment_billing', lines: [{ account_id: income, credit_cents: 5000 }], owner_items: [{ ...owner(5000, 'assessment', 'charge'), due_date: '2027-01-01' }] })]);
  cases.push(['Kat JE / reclassification / cutoff (ordinary lines)', base('katje', { source_module: 'manual', lines: [{ account_id: expense, debit_cents: 100 }, { account_id: roles.operating_cash, credit_cents: 100 }] })]);
  cases.push(['manual direct line to 1300 is refused (expected refusal)', base('manual1300', { source_module: 'manual', lines: [{ account_id: roles.homeowner_ar, debit_cents: 100, property_id: ten.property_id }, { account_id: income, credit_cents: 100 }] }), /control_account/]);
  // a draft owner row this entry commits (the check-receipt / Stripe / proration / collection-fee shape), when one exists
  const draft = (await must(supabase.from('homeowner_transactions').select('id, property_id, tenure_id, amount_cents, txn_type, transaction_upload_batches!inner(status)').eq('community_id', cid).eq('transaction_upload_batches.status', 'draft').not('property_id', 'is', null).limit(5), 'draft row'))[0];
  if (draft) {
    const a = Number(draft.amount_cents);
    cases.push(['draft owner row committed with its entry', base('draft', { source_module: 'payment_intake', lines: [{ account_id: roles.undeposited_funds || roles.operating_cash, ...(a < 0 ? { debit_cents: -a } : { credit_cents: a }) }],
      owner_items: [{ property_id: draft.property_id, tenure_id: draft.tenure_id, amount_cents: a, homeowner_transaction_id: draft.id, charge_category: a < 0 ? 'payment' : 'other', txn_type: draft.txn_type, ...(a < 0 && draft.txn_type === 'payment' ? { receipt: { source_system: 'other', source_reference: `smoke-${Date.now()}` } } : {}) }] })]);
  }
  // correction of a pre-engine line with no owner detail (prepaid credited with no owner) -> 2420
  if (roles.unidentified_receipts) {
    const { data: det } = await supabase.from('gl_subledger_details').select('journal_entry_line_id').eq('community_id', cid).limit(1);
    const pre = (ctl.find((c) => c.position === 'prepaid') || {}).account_id;
    const l = pre ? (await must(supabase.from('journal_entry_lines').select('id, credit_cents, property_id, journal_entries!inner(status, source_module, community_id)').eq('account_id', pre).eq('journal_entries.community_id', cid).eq('journal_entries.status', 'posted').eq('journal_entries.source_module', 'manual').is('property_id', null).gt('credit_cents', 0).limit(1), 'unsupported line'))[0] : null;
    if (l && !(det || []).length) cases.push(['unsupported-line correction (prepaid -> 2420)', base('corr', { source_module: 'manual', lines: [{ account_id: pre, debit_cents: Number(l.credit_cents), corrects_line_id: l.id, evidence: { basis: 'smoke test of the correction procedure' } }, { account_id: roles.unidentified_receipts, credit_cents: Number(l.credit_cents) }] })]);
  }
  if (ap && expense && vendor) {
    const id = require('crypto').randomUUID();
    cases.push(['AP invoice', base('apinv', { source_module: 'ap_invoice', lines: [{ account_id: expense, debit_cents: 1000, vendor_id: vendor.id }, { account_id: ap, credit_cents: 1000, ap_invoice_id: id, vendor_id: vendor.id }],
      ap: { inserts: [{ table: 'ap_invoices', row: { id, community_id: cid, vendor_id: vendor.id, invoice_date: today, total_cents: 1000, amount_paid_cents: 0, status: 'awaiting_approval' } }], updates: [{ table: 'ap_invoices', id, set: { posting_journal_entry_id: '$JE' } }] } })]);
  }
  if (ap && inv) cases.push(['AP payment', base('appay', { source_module: 'payment_intake', lines: [{ account_id: ap, debit_cents: 1, ap_invoice_id: inv.id, vendor_id: inv.vendor_id }, { account_id: roles.operating_cash, credit_cents: 1 }], ap: { apply: [{ invoice_id: inv.id, applied_cents: 1 }] } })]);
  const out = [];
  for (const [path, p, expectRefusal] of cases) {
    const { error } = await supabase.rpc('gl_post_entry', { p });
    if (expectRefusal) { out.push({ path, ok: !!(error && expectRefusal.test(error.message || '')), error: error && expectRefusal.test(error.message || '') ? null : `expected a refusal, got ${error ? error.message : 'none'}` }); continue; }
    out.push({ path, ok: isSentinel(error), error: isSentinel(error) ? null : (error ? error.message : 'NO ERROR: the sentinel did not fire; check for a committed SMOKE entry') });
  }
  return out;
}

async function main() {
  const { createClient } = require('@supabase/supabase-js');
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const i = process.argv.indexOf('--community');
  const ids = i > 0 ? [process.argv[i + 1]] : [...new Set((await must(supabase.from('gl_control_accounts').select('community_id'), 'registry')).map((r) => r.community_id))];
  for (const cid of ids) for (const r of await run(supabase, cid)) console.log(`${cid.slice(-4)} ${r.ok ? 'PASS' : 'FAIL'} ${r.path}${r.error ? `: ${r.error}` : ''}`);
}
if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
module.exports = { run, isSentinel };
