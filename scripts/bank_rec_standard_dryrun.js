#!/usr/bin/env node
// scripts/bank_rec_standard_dryrun.js  (Ed 2026-11-28)
// READ-ONLY dry run of the bank reconciliation completion standard (lib/banking/monthly_rec) for
// every active account of every association whose books trustEd keeps, for the given months.
// Computes with the live books and each month's stored prior reconciliation; stores, posts and
// sends nothing. Also lists the correcting entries with no explicit link (for Kat to record).
//
//   node --env-file=.env scripts/bank_rec_standard_dryrun.js 2026-08-31 2026-09-30 2026-10-31 [--json out.json]
const { createClient } = require('@supabase/supabase-js');
const W = require('../lib/banking/rec_workpaper');

const money = (c) => (c == null ? 'n/a' : (Number(c) < 0 ? '-' : '') + '$' + (Math.abs(Number(c)) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));

(async () => {
  const args = process.argv.slice(2);
  const ji = args.indexOf('--json'); const jsonOut = ji >= 0 ? args[ji + 1] : null;
  const months = args.filter((a, i) => /^\d{4}-\d{2}-\d{2}$/.test(a) && (ji < 0 || i !== ji + 1));
  if (!months.length) { console.error('usage: bank_rec_standard_dryrun.js <period_end>... [--json file]'); process.exit(2); }
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const all = [];
  for (const pe of months) {
    const p = await W.portfolioStandard(supabase, { period_end: pe, recompute: true });
    all.push(p);
    console.log(`\n================ ${pe}: ${p.summary.accounts} accounts; reconciled ${p.summary.reconciled}, balances not reconciled ${p.summary.balances_not_reconciled}, not balancing ${p.summary.not_balancing}, blocked/other ${p.summary.blocked_or_missing}`);
    for (const a of p.accounts) {
      const s = a.standard;
      console.log(`\n-- ${a.community} | ${a.account} (GL ${a.gl_account_number})${a.kat_reconciles ? '' : ' [not in Kat\'s run]'}: ${a.status_label}`);
      if (s) {
        console.log(`   beginning ${money(s.beginning_reconciled_balance_cents)} (${s.basis}) | bank ending ${money(s.ending_bank_statement_balance_cents)} | DIT ${s.deposits_in_transit.length} ${money(s.deposits_in_transit.reduce((t, i) => t + i.amount_cents, 0))} | OC ${s.outstanding_checks.length} ${money(s.outstanding_checks.reduce((t, i) => t + i.amount_cents, 0))} | bank errors ${s.documented_bank_errors.length} ${money(s.documented_bank_errors.reduce((t, i) => t + i.amount_cents, 0))}`);
        console.log(`   adjusted bank ${money(s.adjusted_bank_balance_cents)} | GL ${money(s.ending_gl_balance_cents)} | unresolved ${money(s.unresolved_difference_cents)} | unrecorded bank ${s.unrecorded_bank_activity.length} ${money(s.unrecorded_bank_activity.reduce((t, i) => t + i.amount_cents, 0))} | GL to correct ${s.gl_entries_to_correct.length} ${money(s.gl_entries_to_correct.reduce((t, i) => t + i.amount_cents, 0))}`);
      }
      for (const r of (a.reasons || []).slice(0, 12)) console.log(`   * ${String(r).slice(0, 260)}`);
    }
  }
  // Correcting entries with no explicit link, as of the last month given (record each through the
  // correction-link path: a run item link_correction, or POST /api/bank-rec/correction-links for an
  // entry posted outside a run). Never paired from the amount alone.
  const last = all[all.length - 1];
  console.log(`\n================ unlinked correcting entries through ${last.period_end}`);
  for (const a of last.accounts) for (const u of a.unlinked_corrections || []) {
    console.log(`-- ${a.community} | ${a.account}: ${u.correcting_reference} ${money(u.amount_cents)} ${u.posting_date} (${u.kind}) names ${u.names.join(', ') || 'no entry'}; corrects ${u.corrected_reference || '?'}${u.corrected_on_this_account ? (u.offsets_here ? ' (offsets on this account)' : ' (on this account, does not offset)') : ' (not on this account)'}`);
  }
  if (jsonOut) require('fs').writeFileSync(jsonOut, JSON.stringify(all, null, 1));
})().catch((e) => { console.error(e); process.exit(1); });
