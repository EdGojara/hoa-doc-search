#!/usr/bin/env node
// ============================================================================
// scripts/prepare_subledger_corrections.js  (Ed 2026-11-28: control accounts)
// ----------------------------------------------------------------------------
// Kat's preparation of the subsidiary-ledger corrections, from owner detail and evidence only (never a plug):
//   1. History links: the owner detail of every pre-engine control line (gl_record_history_links; link only,
//      no GL change, no posted entry edited).
//   2. AR vs prepaid classification at EACH month end (conversion date, then every month end through --through),
//      one Kat journal_entry run item per association per month, CUMULATIVE: each month's item moves only what
//      the owner detail (after the earlier months' items) still has in the wrong position. Permanent, not
//      reversing: every month's balance sheet is then right AND the owner detail is right when the engine
//      takes over, so continuous classification starts from a correct state.
//   3. Pre-engine control lines with no owner detail, each its own item:
//        - a line whose owner row is missing: attach_owner_row (the GL is already right), linking the native
//          charge it mirrors (Quail Ridge / Still Creek certified fees: one homeowner ledger);
//        - a receipt with no owner credited to prepaid: reclassified to Unidentified Receipts (corrects_line_id);
//        - a former owner's check credited with no owner row: attach_owner_row to the former owner's tenure.
//      Anything else (e.g. a conversion amount with no owner anywhere in the source) is REPORTED, not corrected.
//
//   node scripts/prepare_subledger_corrections.js                     dry run: prints everything, writes nothing
//   node scripts/prepare_subledger_corrections.js --link              records the history links (needs migration 599)
//   node scripts/prepare_subledger_corrections.js --prepare           prepares the Kat runs (needs 599 + this code
//                                                                     deployed); standing authority decides each
//   node scripts/prepare_subledger_corrections.js --receipts [--record]
//                                                                     receipt identities: lists (or, with --record, records
//                                                                     through gl_record_receipt_identities) the source identity
//                                                                     of every existing receipt row whose own record carries one
//                                                                     (Vantaca receipt / payout ref, check number, closing check);
//                                                                     the database links only an exact, single-candidate match
//   --community <id>  --through YYYY-MM-DD (default: the last month end)
// Never posts with a server key outside the run path; never names a person as approver; sends nothing.
// ============================================================================
require('dotenv').config();
const SC = require('../lib/accounting/subledger_control');

const arg = (k, d = null) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const has = (k) => process.argv.includes(k);
const money = (c) => `${c < 0 ? '-' : ''}$${(Math.abs(c) / 100).toFixed(2)}`;
const day = (d) => String(d || '').slice(0, 10);
const monthEnds = (from, through) => { const out = []; let d = new Date(`${from}T00:00:00Z`); while (day(d.toISOString()) <= through) { out.push(day(d.toISOString())); d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 2, 0)); } return out; };

const COMMUNITIES = ['a0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000003', 'a0000000-0000-4000-8000-000000000005', 'a0000000-0000-4000-8000-000000000006'];

async function planCommunity(supabase, cid, through) {
  const F = await SC.loadFacts(supabase, cid);
  const plan = await SC.historyLinkPlan(supabase, cid, F);
  const items = []; const report = [];
  const convLine = plan.conversion[0] && F.lines.find((l) => plan.conversion[0].references.includes(l.je.reference));
  const convDate = convLine ? convLine.posting_date : null;
  // month-end classifications, cumulative
  const extra = [];
  if (convDate) {
    for (const d of monthEnds(convDate, through)) {
      const r = await SC.invariant(supabase, cid, d, { facts: F, plan, apInvoices: false, extraDetail: extra });
      // A conversion owner with no tenure record ('vantaca:<account>') cannot be classified through the engine (a
      // classification names a tenure): reported for Kat to record the tenure first, never sent as an invalid id.
      for (const m of r.classification_moves.filter((x) => !SC.linkPayload(x).tenure_id)) report.push({ kind: 'owner_without_tenure', as_of: d, owner: m.tenure_id, property_id: m.property_id || null, cents: m.amount_cents, from: m.credit_position, to: m.debit_position });
      const moves = r.classification_moves.filter((x) => SC.linkPayload(x).tenure_id);
      if (!moves.length) continue;
      const total = moves.reduce((t, m) => t + m.amount_cents, 0);
      items.push({ id: `slcls-${d.slice(0, 7)}`, label: `AR / prepaid classification at ${d} (owner level, ${moves.length} owner accounts)`, posting_date: d,
        description: `Owner-level AR / prepaid classification at ${d}: each owner's credit balance presented as prepaid, each owner's debit as receivable`,
        classifications: moves.map((m) => ({ tenure_id: m.tenure_id, property_id: m.property_id, debit_position: m.debit_position, credit_position: m.credit_position, amount_cents: m.amount_cents, memo: `Classification at ${d}` })),
        evidence: { basis: `Owner detail as of ${d} (lib/accounting/subledger_control invariant): ${moves.length} owner account(s) whose balance sat in the wrong control account (receivable vs prepaid / former-owner accounts), ${money(total)} moved between positions; no owner balance changes. Cumulative after the earlier month ends.`, source: 'subledger_control.invariant' } });
      for (const m of moves) { extra.push({ position: m.debit_position, tenure_id: m.tenure_id, amount_cents: m.amount_cents, date: d }); extra.push({ position: m.credit_position, tenure_id: m.tenure_id, amount_cents: -m.amount_cents, date: d }); }
      for (const o of r.owner_exceptions.filter((e) => e.owner_difference_cents)) report.push({ kind: 'owner_level_difference', as_of: d, tenure_id: o.tenure_id, cents: o.owner_difference_cents });
    }
  }
  // pre-engine lines with no owner detail
  for (const u of plan.unsupported) {
    const line = F.lines.find((l) => l.id === u.journal_entry_line_id);
    const { data: charges } = await supabase.from('ar_charges').select('id, property_id, tenure_id, original_amount_cents, status').eq('posting_journal_entry_id', u.journal_entry_id);
    const ch = (charges || []).find((c) => Number(c.original_amount_cents) === u.unsupported_cents && c.status === 'open');
    if (u.position === 'receivable' && u.unsupported_cents > 0 && ch) {
      items.push({ id: `slatt-${u.reference}`, label: `Owner ledger row for ${u.reference} (native charge only)`, attach_owner_row: { journal_entry_line_id: u.journal_entry_line_id, property_id: ch.property_id, tenure_id: ch.tenure_id || null,
        amount_cents: u.unsupported_cents, charge_category: 'certified_letter', txn_type: 'charge', ar_charge_id: ch.id, transaction_date: u.posting_date },
        evidence: { basis: `${u.reference} posted the fee to GL and to the native charge table (ar_charges ${ch.id}) but never to the owner ledger; the owner ledger is the one homeowner subsidiary ledger, so the row is attached to the existing line (no GL change) and the charge is linked to it.`, source: `ar_charges:${ch.id}` } });
      continue;
    }
    if (u.position === 'prepaid' && u.unsupported_cents < 0 && !u.property_id && line && line.je.source_module === 'manual') {
      const { data: unid } = await supabase.from('community_account_roles').select('chart_of_accounts(account_number)').eq('community_id', cid).eq('role', 'unidentified_receipts').maybeSingle();
      const num = unid && unid.chart_of_accounts && unid.chart_of_accounts.account_number;
      if (num) {
        items.push({ id: `slunid-${u.reference}`, label: `${u.reference}: unidentified receipt moved from prepaid to ${num}`, posting_date: u.posting_date, description: `Reclassify the unidentified receipt in ${u.reference} from Prepaid Owners to Unidentified Receipts`,
          lines: [{ account_number: SC_NUM(F, 'prepaid'), debit_cents: -u.unsupported_cents, credit_cents: 0, corrects_line_id: u.journal_entry_line_id, memo: `Correct ${u.reference}: receipt has no owner` },
            { account_number: num, debit_cents: 0, credit_cents: -u.unsupported_cents, memo: `Unidentified receipt from ${u.reference}` }],
          evidence: { basis: `${u.reference} credited prepaid assessments for a receipt with no owner account (no owner-ledger row exists for it). A credit with no owner is an unidentified receipt (suspense), not an owner prepayment; it is moved, dated as the original, so every month end presents it correctly.`, source: `journal_entry:${u.journal_entry_id}` } });
        continue;
      }
    }
    // A former owner's receipt the entry itself attributes to a tenure ("seller tenure (<id prefix>"): the owner row is attached there.
    if (['former_payable', 'former_receivable'].includes(u.position) && line && line.je.source_module === 'manual') {
      const { data: je } = await supabase.from('journal_entries').select('notes').eq('id', u.journal_entry_id).maybeSingle();
      const m = /seller tenure \(([0-9a-f]{8})/i.exec((je && je.notes) || '');
      const t = m ? F.tenures.filter((x) => x.id.startsWith(m[1])) : [];
      if (t.length === 1 && t[0].end_date && day(t[0].end_date) < u.posting_date) {
        items.push({ id: `slatt-${u.reference}`, label: `Owner ledger row for ${u.reference} (former owner's receipt)`, attach_owner_row: { journal_entry_line_id: u.journal_entry_line_id, property_id: t[0].property_id, tenure_id: t[0].id,
          amount_cents: u.unsupported_cents, charge_category: 'payment', txn_type: 'payment', transaction_date: u.posting_date },
          evidence: { basis: `${u.reference} credited the former-owner account for a check received after the closing on the seller's tenure (${t[0].id.slice(0, 8)}, ended ${day(t[0].end_date)}), as its own notes record; the seller's owner ledger never got the row. Attached to the existing line (no GL change).`, source: `journal_entry:${u.journal_entry_id}` } });
        continue;
      }
    }
    report.push({ kind: 'unsupported_line', reference: u.reference, posting_date: u.posting_date, account: u.account, position: u.position, unsupported_cents: u.unsupported_cents, source_module: u.source_module });
  }
  return { community_id: cid, links: plan.links.length, conversion: plan.conversion, unlinked_rows: plan.unlinked_rows.length, items, report, plan };
}
const SC_NUM = (F, pos) => F.registry.numbers[pos];

// The identity an existing receipt row's own record carries (never inferred from amount or date alone).
function receiptIdentityOf(r) {
  const raw = r.raw_row_jsonb || {};
  const amt = -Number(r.amount_cents); const d = day(r.transaction_date);
  const base = { homeowner_transaction_id: r.id, payment_date: d, amount_cents: amt, account_ref: r.vantaca_account_id };
  if (raw.vantaca_ref) return { ...base, source_system: 'vantaca', source_reference: String(raw.vantaca_ref), basis: `the row's own Vantaca reference (${raw.source})` };
  if (raw.source === 'bank_reconciliation_receipt' && raw.reference) return { ...base, source_system: 'vantaca', source_reference: String(raw.reference), basis: 'the Vantaca payout reference the bank reconciliation recorded' };
  if (raw.source === 'check_receipt' && raw.check_number) return { ...base, source_system: 'check', source_reference: `check:${String(raw.check_number).trim()}|${d}|${amt}|${r.property_id}`, basis: `check receipt ${raw.check_receipt_id}` };
  if (raw.source === 'check_receipt_allocation' && raw.check_number) return { ...base, source_system: 'check', source_reference: `check:${String(raw.check_number).trim()}|split|${r.tenure_id}|${amt}`, basis: `split check receipt ${raw.check_receipt_id}` };
  if (raw.home_sale_id && raw.check_number) return { ...base, source_system: 'closing', source_reference: `closing:${raw.home_sale_id}:${String(raw.check_number).trim()}`, basis: 'the closing payoff check' };
  if (raw.source === 'stripe_payment' && raw.payment_id) return { ...base, source_system: 'stripe', source_reference: `stripe:pay:${raw.payment_id}`, basis: 'the Stripe payment' };
  return null;
}

async function receipts(supabase, cid, record) {
  const { fetchAllQuery } = require('../lib/db/fetch_all');
  const batches = await fetchAllQuery(() => supabase.from('transaction_upload_batches').select('id, status').eq('community_id', cid).eq('status', 'committed'));
  const ok = new Set(batches.map((b) => b.id));
  const rows = (await fetchAllQuery(() => supabase.from('homeowner_transactions').select('id, source_batch_id, property_id, tenure_id, vantaca_account_id, transaction_date, amount_cents, txn_type, raw_row_jsonb').eq('community_id', cid).eq('txn_type', 'payment')))
    .filter((r) => ok.has(r.source_batch_id) && Number(r.amount_cents) < 0);
  const ids = rows.map(receiptIdentityOf);
  const withId = ids.filter(Boolean); const without = rows.filter((r, i) => !ids[i]);
  const bySrc = {}; for (const r of without) { const k = (r.raw_row_jsonb && r.raw_row_jsonb.source) || 'conversion / import'; bySrc[k] = (bySrc[k] || 0) + 1; }
  console.log(`   receipts: ${rows.length} rows; ${withId.length} carry their own source identity; ${without.length} carry none ${JSON.stringify(bySrc)}`);
  if (!record) return;
  let linked = 0; const refused = [];
  for (const x of withId) {
    const { data, error } = await supabase.rpc('gl_record_receipt_identities', { p: { created_by: 'kat:receipt_identities', links: [x] } });
    if (error) refused.push(`${x.homeowner_transaction_id}: ${error.message}`); else linked += data.linked;
  }
  console.log(`   recorded ${linked}; refused ${refused.length}${refused.length ? `: ${refused.slice(0, 5).join(' | ')}` : ''}`);
}

async function main() {
  const { createClient } = require('@supabase/supabase-js');
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const today = new Date().toISOString().slice(0, 10);
  const through = arg('--through', SC_lastMonthEnd(today));
  const ids = arg('--community') ? [arg('--community')] : COMMUNITIES;
  for (const cid of ids) {
    if (has('--receipts')) { console.log(`\n## ${cid}`); await receipts(supabase, cid, has('--record')); continue; }
    const p = await planCommunity(supabase, cid, through);
    console.log(`\n## ${cid}: ${p.links} history links, ${p.unlinked_rows} unlinked owner rows, ${p.items.length} correction items`);
    for (const c of p.conversion) console.log(`   conversion ${c.account} (${c.rule}): line ${money(c.line_cents)}, owner rows ${money(c.rows_cents)}, without owner detail ${money(c.difference_cents)}`);
    for (const it of p.items) console.log(`   item ${it.id}: ${it.label}${it.classifications ? ` (${money(it.classifications.reduce((t, x) => t + x.amount_cents, 0))})` : ''}`);
    for (const r of p.report) console.log(`   REPORT ${JSON.stringify(r)}`);
    if (has('--link')) {
      // tenure_id is a uuid: a conversion owner with no tenure record ('vantaca:<account>') is sent without one; the
      // database takes the owner row's tenure (none), and the invariant reads the owner from the owner row.
      const links = p.plan.links.map(({ _ref, _pos, _date, ...k }) => SC.linkPayload(k));
      for (let i = 0; i < links.length; i += 200) {
        const { data, error } = await supabase.rpc('gl_record_history_links', { p: { created_by: 'kat:history_links', links: links.slice(i, i + 200) } });
        if (error) throw new Error(`history links: ${error.message}`);
        console.log(`   linked ${data.linked}, already ${data.already_linked}`);
      }
    }
    if (has('--prepare')) {
      const M = require('../lib/accounting/monthly_runs');
      for (const it of p.items) {
        const r = await M.prepare(supabase, { community_id: cid, process: 'journal_entry', period_month: `${(it.posting_date || today).slice(0, 7)}-01`, items: [it], actor: M.claudeCodeActor('subledger corrections script'), by: M.scriptBy('scripts/prepare_subledger_corrections.js') });
        const sa = r.run && !r.existing ? await require('../lib/authorization/standing').afterPrepared(supabase, r.run) : null;
        console.log(`   run ${r.run ? r.run.id : '-'} ${it.id}: ${r.run ? r.run.status : r.skipped || r.error}${sa ? `; standing authority: ${sa.decision}` : ''}`);
      }
    }
  }
}
function SC_lastMonthEnd(d) { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(0); return x.toISOString().slice(0, 10); }

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
module.exports = { planCommunity, monthEnds, receiptIdentityOf };
