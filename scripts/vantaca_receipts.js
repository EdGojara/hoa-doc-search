// ============================================================================
// scripts/vantaca_receipts.js — Vantaca homeowner receipts: reconcile, then post only the missing ones
// ----------------------------------------------------------------------------
//   node scripts/vantaca_receipts.js --community=lpf --from=2026-08-01 --to=2026-11-30 \
//        --files="C:/Users/edget/Downloads/VantacaPayPayoutContents (6).pdf|..." --out=<dir>
//
// Default: DRY RUN. Reads the original Vantaca PDFs (Payout Contents and/or Deposit Register; a file for another
// association is rejected), reads trustEd (read-only) and writes <out>/<slug>.json + <slug>.md: every receipt in
// one bucket (a already in trustEd, b missing, c duplicate in the Vantaca data, d unmatched deposit, e incomplete
// evidence), the settlements with their bank and GL evidence, and the effect on owner balances.
//   --record            also stores the run as a workpaper (vantaca_receipt_reconciliation_runs / _items, mig 598)
//   --post --actor=...  posts bucket (b) only, through the accounting engine (lib/ar/vantaca_receipts.postMissing),
//                       and records the run. Idempotent: a second run finds every posted receipt in bucket (a).
// Reports go to a local folder outside the repo (they carry homeowner account numbers).
// ============================================================================
require('dotenv').config({ quiet: true });
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');
const V = require('../lib/onboarding/adapters/vantaca');
const { pdfToLayoutText } = require('../lib/onboarding/pdf_layout');
const R = require('../lib/ar/vantaca_receipts');

const { BUCKET_LETTER } = R;
const arg = (k, d) => { const a = process.argv.find((x) => x.startsWith(`--${k}=`)); return a ? a.slice(k.length + 3) : d; };
const money = (c) => `${c < 0 ? '-' : ''}$${(Math.abs(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const words = (s) => new Set(String(s || '').toLowerCase().replace(/homeowners?|association|owners|inc\b|the\b|at\b|of\b|hoa\b|[^a-z ]/g, ' ').split(/\s+/).filter((w) => w.length > 2).map((w) => w.replace(/s$/, '')));
function sameCommunity(reportName, community) {
  const a = words(reportName); const b = words(community.name);
  if (!a.size || !b.size) return false;
  const hit = [...b].filter((w) => a.has(w)).length;
  return hit / b.size >= 0.6;
}

async function readSources(files, community) {
  const payouts = []; const registers = []; const sources = []; const problems = [];
  for (const f of files) {
    const buffer = fs.readFileSync(f);
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    const text = await pdfToLayoutText(buffer);
    const id = V.identify(text);
    if (!id || !['vantaca_pay_payouts', 'deposit_register'].includes(id.type)) { problems.push({ file: path.basename(f), problem: `not a Payout Contents or Deposit Register report (${id ? id.type : 'unrecognized'})` }); continue; }
    const parsed = V.parse(id.type, text, { sha256 });
    const name = id.type === 'vantaca_pay_payouts' ? (parsed.associations[0] || {}).name : parsed.community;
    const src = { name: path.basename(f), path: f, sha256, bytes: buffer.length, buffer, report_type: id.type, period: parsed.period, period_end: parsed.period && parsed.period.end,
      report_community: name, row_count: parsed.rows.length, parsed_cents: parsed.rows.reduce((s, r) => s + r.amount_cents, 0),
      printed_cents: id.type === 'vantaca_pay_payouts' ? parsed.printed.total_payout_cents : parsed.printed.total_cents, defects: parsed.defects };
    if (!sameCommunity(name, community)) { src.rejected = `report is for "${name}", not ${community.name}`; sources.push(src); continue; }
    if (parsed.defects.length) { src.rejected = 'report did not read cleanly (see defects)'; problems.push({ file: src.name, problem: src.rejected, defects: parsed.defects }); sources.push(src); continue; }
    if (sources.some((s) => !s.rejected && s.sha256 === sha256)) { src.rejected = 'same file as another source (identical bytes)'; sources.push(src); continue; }
    sources.push(src);
    (id.type === 'vantaca_pay_payouts' ? payouts : registers).push(parsed);
  }
  return { payouts, registers, sources, problems };
}

const LABEL = {
  already_in_trusted: '(a) Already in trustEd', missing: '(b) Missing: post', duplicate_in_source: '(c) Duplicate in the Vantaca data',
  unmatched_deposit: '(d) Unmatched deposit', incomplete_evidence: '(e) Incomplete evidence',
  before_cutover: 'Out of scope: before the cutover', outside_window: 'Out of scope: outside the window', not_homeowner_receipt: 'Out of scope: processor fee',
};

function markdown(r) {
  const L = []; const c = r.community; const t = r.reconciliation;
  L.push(`# ${c.name}: Vantaca homeowner receipts reconciliation (${r.mode})`, '');
  L.push(`Window ${r.window.from} to ${r.window.to} (settlement date). GL cutover ${c.gl_cutover_date}. Generated ${r.generated_at}.${r.mode === 'dry run' ? ' Nothing was written.' : ''}`, '');
  L.push('## Source files', '', '| File | Report | Period | Rows | Parsed | Printed | Used | SHA-256 |', '|---|---|---|---|---|---|---|---|');
  for (const s of r.sources) L.push(`| ${s.name} | ${s.report_type} | ${s.period ? s.period.start + ' to ' + s.period.end : '?'} | ${s.row_count} | ${money(s.parsed_cents)} | ${s.printed_cents == null ? 'n/a' : money(s.printed_cents)} | ${s.rejected ? 'no: ' + s.rejected : (s.parsed_cents === s.printed_cents ? 'yes, ties' : 'NO, does not tie')} | ${s.sha256.slice(0, 12)} |`);
  L.push('', '## Buckets', '', '| Bucket | Lines | Amount |', '|---|---|---|');
  for (const [b, x] of Object.entries(t.by_bucket)) L.push(`| ${LABEL[b] || b} | ${x.count} | ${money(x.cents)} |`);
  L.push(`| (d) Bank side: deposits with no receipt detail | ${t.bank_only.count} | ${money(t.bank_only.cents)} |`);
  L.push('', `Source lines ${t.source_count} / ${money(t.source_cents)}; every line in exactly one bucket: **${t.every_item_in_one_bucket ? 'yes' : 'NO'}**. Non-receipt register lines (bank interest) excluded: ${t.excluded_non_receipt.count} / ${money(t.excluded_non_receipt.cents)}.`, '');
  L.push(`Effect on owner balances if (b) posts: ${r.balance_effect.accounts_changed} accounts, ${money(r.balance_effect.total_cents)} in total.`, '');
  L.push('## Reasons', '', '| Bucket | Reason | Lines | Amount | Sample refs |', '|---|---|---|---|---|');
  const by = {};
  for (const i of r.items) { const k = `${i.bucket}|${i.reason || ''}`; (by[k] = by[k] || []).push(i); }
  for (const [k, list] of Object.entries(by).sort()) { const [b, why] = k.split('|'); L.push(`| ${BUCKET_LETTER[b] || '-'} | ${why} | ${list.length} | ${money(list.reduce((s, i) => s + i.amount_cents, 0))} | ${list.slice(0, 3).map((i) => i.vantaca_ref).join('<br>')} |`); }
  const show = (b, title) => {
    const list = r.items.filter((i) => i.bucket === b); if (!list.length) return;
    L.push('', `## ${title}`, '', '| Ref | Account | Transaction | Settled | Amount | Reason | Evidence |', '|---|---|---|---|---|---|---|');
    for (const i of list) L.push(`| ${i.vantaca_ref} | ${i.vantaca_account || '-'} | ${i.transaction_date} | ${i.settlement_date || '-'} | ${money(i.amount_cents)} | ${i.reason} | ${[i.evidence.deposit_reference, i.evidence.bank_date && 'bank ' + i.evidence.bank_date, i.evidence.apply_to && 'apply to ' + i.evidence.apply_to].filter(Boolean).join(', ')} |`);
  };
  show('missing', '(b) Missing receipts to post'); show('unmatched_deposit', '(d) Unmatched deposits'); show('incomplete_evidence', '(e) Incomplete evidence');
  if (r.bank_only.length) { L.push('', '## (d) Bank deposits with no Vantaca receipt detail in the window', ''); for (const b of r.bank_only) L.push(`- ${b.date} ${money(b.amount_cents)} ${b.description}: ${b.gl_reference ? 'in the GL as ' + b.gl_reference : 'NOT in the GL'}`); }
  if (r.coverage_gaps.length) { L.push('', '## Source coverage', ''); for (const g of r.coverage_gaps) L.push(`- ${g}`); }
  if (r.results && r.results.length) { L.push('', '## Posting results', ''); for (const x of r.results) L.push(`- ${x.vantaca_ref}: ${x.status}${x.reference ? ' ' + x.reference : ''}${x.error ? ' (' + x.error + ')' : ''}`); }
  return L.join('\n') + '\n';
}

async function run({ community: key, from, to, files, out, post = false, record = false, actor = null }) {
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const q = /^[0-9a-f-]{36}$/.test(key) ? supabase.from('communities').select('id, slug, name').eq('id', key) : supabase.from('communities').select('id, slug, name').eq('slug', key);
  const { data: cs, error } = await q; if (error) throw error;
  if (!cs || cs.length !== 1) throw new Error(`community ${key} not found`);
  const facts = await R.loadFacts(supabase, cs[0].id, { from });
  const src = await readSources(files, facts.community);
  const normalized = R.normalizeReceipts({ payouts: src.payouts, registers: src.registers });
  const plan = R.planReceipts(normalized, facts, { from, to });
  const gaps = [];
  const span = (t) => src.sources.filter((s) => !s.rejected && s.report_type === t).map((s) => s.period);
  for (const [t, label] of [['vantaca_pay_payouts', 'Vantaca Pay Payout Contents (online payments)'], ['deposit_register', 'Deposit Register (checks)']]) {
    const ps = span(t);
    if (!ps.length) { gaps.push(`No ${label} on file for ${from} to ${to}.`); continue; }
    const covEnd = ps.map((p) => p.end).sort().pop(); const covStart = ps.map((p) => p.start).sort()[0];
    if (covStart > from) gaps.push(`${label} starts ${covStart}; ${from} up to ${covStart} is not covered.`);
    if (covEnd < to) gaps.push(`${label} ends ${covEnd}; after ${covEnd} through ${to} is not covered.`);
  }
  if (record || post) {
    // Migration 598 first: the workpaper and the one-entry-per-receipt index. Refuse before anything posts.
    const { error: m598 } = await supabase.from('vantaca_receipt_reconciliation_runs').select('id').limit(1);
    if (m598) throw new Error(`migration 598 is not applied (${m598.message}); nothing was posted`);
  }
  let results = [];
  if (post) results = await R.postMissing(supabase, plan, facts, { actor, sourceFiles: src.sources.filter((s) => !s.rejected) });
  const rows = R.runRows(plan, { communityId: facts.community.id, window: { from, to }, sources: src.sources, actor: actor || 'dry_run', mode: post ? 'post' : 'dry_run', results });
  if (record || post) {
    const { data: runRow, error: e1 } = await supabase.from('vantaca_receipt_reconciliation_runs').insert(rows.run).select('id').single();
    if (e1) throw new Error(`record run: ${e1.message}`);
    for (let i = 0; i < rows.items.length; i += 500) {
      const { error: e2 } = await supabase.from('vantaca_receipt_reconciliation_items').insert(rows.items.slice(i, i + 500).map((x) => ({ ...x, run_id: runRow.id })));
      if (e2) throw new Error(`record items: ${e2.message}`);
    }
    rows.run.id = runRow.id;
  }
  const report = {
    generated_at: new Date().toISOString(), mode: post ? 'posted' : 'dry run', window: { from, to }, run_id: rows.run.id || null,
    community: { id: facts.community.id, slug: facts.community.slug, name: facts.community.name, gl_cutover_date: facts.community.gl_cutover_date },
    gl_accounts: facts.gl, closed_through: facts.closedThrough, sources: src.sources.map(({ buffer, ...s }) => s), problems: src.problems, coverage_gaps: gaps,
    reconciliation: plan.reconciliation, balance_effect: R.balanceEffect(plan), settlements: plan.settlements, bank_only: plan.bank_only,
    postings: plan.postings, results, items: rows.items,
  };
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, `${facts.community.slug}.json`), JSON.stringify(report, null, 2));
  fs.writeFileSync(path.join(out, `${facts.community.slug}.md`), markdown(report));
  return report;
}

if (require.main === module) {
  const post = process.argv.includes('--post'); const record = process.argv.includes('--record');
  const actor = arg('actor', null);
  if (post && !actor) { console.error('--post needs --actor=<who runs it>; it posts only bucket (b) through the accounting engine.'); process.exit(2); }
  const files = (arg('files', '') || '').split('|').map((s) => s.trim()).filter(Boolean);
  run({ community: arg('community'), from: arg('from'), to: arg('to'), files, out: arg('out', 'vantaca_receipts_dry_run'), post, record, actor })
    .then((r) => { const b = r.reconciliation.by_bucket; console.log(`${r.community.name}: ${Object.entries(b).map(([k, v]) => `${BUCKET_LETTER[k] || k} ${v.count}/${money(v.cents)}`).join('; ')}; d bank side ${r.reconciliation.bank_only.count}/${money(r.reconciliation.bank_only.cents)}; ties ${r.reconciliation.every_item_in_one_bucket}; balance effect ${r.balance_effect.accounts_changed} accounts ${money(r.balance_effect.total_cents)}${r.results.length ? '; posted ' + r.results.filter((x) => x.status === 'posted').length : ''}`); })
    .catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
}

module.exports = { run, readSources, sameCommunity, markdown };
