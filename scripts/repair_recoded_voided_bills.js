#!/usr/bin/env node
// ============================================================================
// scripts/repair_recoded_voided_bills.js  (2026-11-30, migration 620)
// ----------------------------------------------------------------------------
// Lists, verifies and (with --apply) repairs the bills a re-code left VOIDED: status voided, voided_reason a
// re-code's ('Re-coded ...' or 'Line N re-coded ...'), and a live posted posting entry (the replacement). The
// repair is gl_ap_restore_recoded_status (migration 620): back to awaiting approval, void fields cleared, header
// account = the posting's single expense account, an ap_invoice_restorations record. It posts NOTHING.
//
// For each bill, before anything is written, it prints the evidence: the replacement (posted, its lines, its
// total), every other accrual naming the bill (voided, and the reversal that offsets it), the live accrual count,
// and the function's own dry run. With --apply it snapshots the community's journal-entry count, the balances of
// every account the bill's entries touch and of AP, and the AP payable detail, BEFORE and AFTER, and fails loudly
// if any of them moved.
//
//   node scripts/repair_recoded_voided_bills.js                       list + verify + dry run (writes nothing)
//   node scripts/repair_recoded_voided_bills.js --invoice <id>        one bill
//   node scripts/repair_recoded_voided_bills.js --apply --actor <who> --reason <why> [--authorization <text>] [--invoice <id>]
// Exits 2 when migration 620 is not applied (the function is absent): nothing is written.
// ============================================================================
require('dotenv').config({ quiet: true });
const { createClient } = require('@supabase/supabase-js');

const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
const APPLY = process.argv.includes('--apply');
const RECODE = /^(Re-coded |Line \d+ re-coded )/;

async function must(q, what) { const { data, error } = await q; if (error) throw new Error(`${what}: ${error.message}`); return data; }
// every row, a page at a time (the API returns at most 1,000 per request)
async function all(make, what) { const out = []; for (let from = 0; ; from += 1000) { const page = await must(make().order('id').range(from, from + 999), what); out.push(...page); if (page.length < 1000) return out; } }

async function candidates(s, onlyId) {
  let q = s.from('ap_invoices').select('id, community_id, status, total_cents, amount_paid_cents, paid_at, posting_journal_entry_id, coded_gl_account_id, voided_at, voided_reason, vendor_invoice_number, approval_path')
    .eq('status', 'voided').not('posting_journal_entry_id', 'is', null);
  if (onlyId) q = q.eq('id', onlyId);
  const rows = await must(q.limit(1000), 'voided bills');
  const out = [];
  for (const r of rows) {
    if (!RECODE.test(r.voided_reason || '')) continue;
    const je = (await must(s.from('journal_entries').select('id, status').eq('id', r.posting_journal_entry_id).limit(1), 'posting'))[0];
    if (je && je.status === 'posted') out.push(r);
  }
  return out;
}

async function evidence(s, inv) {
  const entries = await must(s.from('journal_entries').select('id, reference, status, posting_date, total_debits_cents, total_credits_cents, reverses_je_id, void_reversal_je_id, source_module')
    .eq('community_id', inv.community_id).eq('source_module', 'ap_invoice').eq('source_reference', inv.id), 'accruals');
  const ids = entries.map((e) => e.id).concat(entries.map((e) => e.void_reversal_je_id).filter(Boolean));
  const reversals = ids.length ? await must(s.from('journal_entries').select('id, reference, status, reverses_je_id, total_debits_cents').in('id', ids).not('reverses_je_id', 'is', null), 'reversals') : [];
  const lines = ids.length ? await must(s.from('journal_entry_lines').select('journal_entry_id, account_id, debit_cents, credit_cents, chart_of_accounts(account_number)').in('journal_entry_id', ids), 'lines') : [];
  const fmt = (id) => lines.filter((l) => l.journal_entry_id === id).map((l) => `${l.debit_cents ? 'Dr' : 'Cr'} ${l.chart_of_accounts && l.chart_of_accounts.account_number} ${((l.debit_cents || l.credit_cents) / 100).toFixed(2)}`).join(' / ');
  const live = entries.filter((e) => e.status === 'posted');
  const others = entries.filter((e) => e.id !== inv.posting_journal_entry_id).map((e) => {
    const rev = reversals.find((r) => r.id === e.void_reversal_je_id && r.reverses_je_id === e.id);
    return { reference: e.reference, status: e.status, lines: fmt(e.id), reversed_by: rev ? `${rev.reference} (${rev.status}): ${fmt(rev.id)}` : null, offset: !!(e.status === 'voided' && rev && rev.status === 'posted' && Number(rev.total_debits_cents) === Number(e.total_debits_cents)) };
  });
  const rep = entries.find((e) => e.id === inv.posting_journal_entry_id);
  const accounts = [...new Set(lines.map((l) => l.account_id))];
  return { replacement: rep && { reference: rep.reference, status: rep.status, total: Number(rep.total_credits_cents), lines: fmt(rep.id) }, others, live_accruals: live.length,
    ok: !!rep && rep.status === 'posted' && Number(rep.total_credits_cents) === Number(inv.total_cents) && live.length === 1 && others.every((o) => o.offset), accounts, entry_ids: ids };
}

async function snapshot(s, communityId, accounts) {
  const { count: je } = await s.from('journal_entries').select('id', { count: 'exact', head: true }).eq('community_id', communityId);
  const bal = {};
  for (const a of accounts) {
    const ls = await all(() => s.from('journal_entry_lines').select('id, debit_cents, credit_cents, journal_entries!inner(status)').eq('account_id', a).in('journal_entries.status', ['posted', 'voided']), 'balance');
    bal[a] = ls.reduce((t, l) => t + Number(l.debit_cents || 0) - Number(l.credit_cents || 0), 0);
  }
  const det = await all(() => s.from('gl_subledger_details').select('id, amount_cents').eq('community_id', communityId).eq('position', 'payable'), 'payable detail');
  return { journal_entries: je, balances: bal, ap_payable_detail_cents: -det.reduce((t, d) => t + Number(d.amount_cents), 0) };
}

(async () => {
  const s = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const list = await candidates(s, arg('--invoice'));
  console.log(`Bills a re-code left voided with a live replacement: ${list.length}`);
  const results = [];
  for (const inv of list) {
    const ev = await evidence(s, inv);
    const { data: dry, error: dryErr } = await s.rpc('gl_ap_restore_recoded_status', { p_invoice: inv.id, p_actor: arg('--actor') || 'dry-run', p_reason: arg('--reason') || 'dry run: verify the repair', p_evidence: { check: 'dry run' }, p_dry_run: true });
    if (dryErr && /gl_ap_restore_recoded_status|function .* does not exist|schema cache/i.test(dryErr.message)) {
      console.log('Migration 620 is not applied (gl_ap_restore_recoded_status is absent). Nothing was written.');
      process.exit(2);
    }
    console.log(JSON.stringify({ invoice: inv.id, number: inv.vendor_invoice_number, total_cents: Number(inv.total_cents), status: inv.status, voided_reason: inv.voided_reason, evidence: ev, dry_run: dryErr ? `REFUSED: ${dryErr.message}` : dry }, null, 1));
    results.push({ inv, ev, dryOk: !dryErr && dry && dry.ok });
  }
  if (!APPLY) return;
  const actor = arg('--actor'); const reason = arg('--reason');
  if (!actor || !reason) { console.error('--apply needs --actor and --reason'); process.exit(1); }
  let bad = 0;
  for (const { inv, ev, dryOk } of results) {
    if (!ev.ok || !dryOk) { console.log(`SKIP ${inv.id}: verification did not pass`); bad++; continue; }
    const before = await snapshot(s, inv.community_id, ev.accounts);
    const { data, error } = await s.rpc('gl_ap_restore_recoded_status', { p_invoice: inv.id, p_actor: actor, p_reason: reason,
      p_evidence: { authorization: arg('--authorization') || null, replacement: ev.replacement, offset_entries: ev.others, live_accruals: ev.live_accruals, script: 'scripts/repair_recoded_voided_bills.js' }, p_dry_run: false });
    const after = await snapshot(s, inv.community_id, ev.accounts);
    const row = (await must(s.from('ap_invoices').select('status, voided_at, voided_reason, posting_journal_entry_id, coded_gl_account_id').eq('id', inv.id).limit(1), 'bill'))[0];
    const unchanged = JSON.stringify(before) === JSON.stringify(after);
    console.log(JSON.stringify({ invoice: inv.id, repaired: !error, error: error && error.message, result: data, bill_after: row, unchanged, before, after }, null, 1));
    if (error || !unchanged || row.status !== 'awaiting_approval') bad++;
  }
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e.message); process.exit(1); });
