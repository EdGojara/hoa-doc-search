#!/usr/bin/env node
// ============================================================================
// scripts/retire_routine_authorizations.js  (Ed 2026-11-28, migration 596)
// ----------------------------------------------------------------------------
// Ed: "Review existing pending authorizations, revalidate and execute those covered
// by standing authority, and retire redundant requests."
//
//   node --env-file=.env scripts/retire_routine_authorizations.js --dry-run [--runs] [--json]
//   node --env-file=.env scripts/retire_routine_authorizations.js --apply   [--runs]
//
// For every owner_authorizations row still 'requested' (or 'authorized' and not executed):
//   1. revalidate each item: the record still exists, is unchanged (its database fingerprint
//      equals the one in the request), is still pending (not posted / recorded / superseded);
//   2. decide each still-pending item under standing authority (lib/authorization/standing:
//      restricted classes, evidence, validation, open period, limits, the unusual detector);
//   3. RETIRE the request (status 'superseded', owner_authorization_supersede) when its class is
//      covered and every item is either already done, no longer valid, or executes now under
//      standing authority (executed with --apply);
//   4. KEEP it pending otherwise (restricted, escalated, for review, refused, not covered) and list why.
// --runs also covers Kat's prepared runs that wait in her queue for an in-app approval and are in no
// request: the same decision, executed with --apply.
//
// --apply refuses to run until migration 596 is applied (the policy must be the recorded one).
// --dry-run before then simulates the policy from the migration's own seed rows (standing_seed).
// It writes nothing, sends nothing.
// ============================================================================
const SA = require('../lib/authorization/standing');
const SR = require('../lib/authorization/standing_rules');

const SCOPE_PERSONA = { accounting_runs: 'kat', check_receipt_records: 'kat', check_receipt_allocations: 'kat', ap_autodraft_records: 'emma', closing_packages: 'reese' };
const usd = (c) => `$${(Number(c || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const must = async (q, w) => { const { data, error } = await q; if (error) throw new Error(`${w}: ${error.message}`); return data; };

/** Item state before any decision: done | no_longer_valid | changed | pending. */
async function itemState(supabase, scope, item) {
  const fp = async (fn, args) => { const { data, error } = await supabase.rpc(fn, args); return error ? null : data; };
  if (scope === 'accounting_runs') {
    const r = await must(supabase.from('accounting_runs').select('*').eq('id', item.run_id).maybeSingle(), 'run');
    if (!r) return { state: 'no_longer_valid', why: 'run not found' };
    if (r.status === 'posted') return { state: 'done', why: 'already posted' };
    if (r.status !== 'prepared') return { state: 'no_longer_valid', why: `run is ${r.status}` };
    const now = await fp('accounting_run_fingerprint', { p_run: r.id });
    if (now && item.fingerprint && now !== item.fingerprint) return { state: 'changed', why: 'run changed since the request', run: r };
    return { state: 'pending', run: r, cls: SR.PROCESS_CLASS[r.process], amount_cents: SA.runAmounts(r, item.include && item.include.length ? item.include : null).total };
  }
  if (scope === 'check_receipt_records' || scope === 'check_receipt_allocations') {
    const rc = await must(supabase.from('homeowner_check_receipts').select('id, status, amount_cents, community_id').eq('id', item.receipt_id).maybeSingle(), 'receipt');
    if (!rc) return { state: 'no_longer_valid', why: 'receipt not found' };
    if (['recorded', 'deposited', 'reconciled'].includes(rc.status)) return { state: 'done', why: `receipt is ${rc.status}` };
    if (rc.status !== 'matched') return { state: 'no_longer_valid', why: `receipt is ${rc.status}` };
    const now = await fp(scope === 'check_receipt_records' ? 'check_receipt_record_sha256' : 'check_receipt_allocation_sha256', { p_receipt_id: rc.id });
    if (now && item.fingerprint && now !== item.fingerprint) return { state: 'changed', why: 'receipt changed since the request' };
    return { state: 'pending', cls: scope === 'check_receipt_records' ? 'check_receipt_record' : 'check_allocation', amount_cents: Number(rc.amount_cents) };
  }
  if (scope === 'ap_autodraft_records') {
    const b = await must(supabase.from('ap_invoices').select('id, status, total_cents, amount_paid_cents').eq('id', item.invoice_id).maybeSingle(), 'bill');
    if (!b) return { state: 'no_longer_valid', why: 'bill not found' };
    if (b.status === 'paid') return { state: 'done', why: 'bill is paid' };
    const now = await fp('ap_autodraft_sha256', { p_invoice_id: item.invoice_id, p_bank_transaction_id: item.bank_transaction_id });
    if (now && item.fingerprint && now !== item.fingerprint) return { state: 'changed', why: 'bill or bank line changed since the request' };
    return { state: 'pending', cls: 'ap_autodraft_record', amount_cents: Number(b.total_cents) - Number(b.amount_paid_cents || 0) };
  }
  if (scope === 'closing_packages') {
    const p = await must(supabase.from('ownership_change_proposals').select('id, status').eq('id', item.proposal_id).maybeSingle(), 'proposal');
    if (!p) return { state: 'no_longer_valid', why: 'proposal not found' };
    if (p.status === 'approved') return { state: 'done', why: 'transfer recorded' };
    if (p.status !== 'pending') return { state: 'no_longer_valid', why: `proposal is ${p.status}` };
    return { state: 'pending', cls: 'ownership_transfer', amount_cents: Number(item.capitalization_cents || 0) + Number(item.homeowner_due_cents || 0) + Number(item.builder_adjustment_cents || 0) };
  }
  return { state: 'not_covered', why: `${scope} is not a standing-authority class` };
}

/** Decide (and with apply, execute) one request. -> { action: execute|retire|keep, items, reasons, amount_cents, by_class } */
async function processRequest(supabase, a, { apply, policyOverride }) {
  const persona = SCOPE_PERSONA[a.scope];
  const items = [];
  for (const it of a.items || []) items.push({ item: it, ...(persona ? await itemState(supabase, a.scope, it) : { state: 'not_covered', why: `${a.scope} is not covered by standing authority` }) });
  const pending = items.filter((i) => i.state === 'pending');
  const keepReasons = items.filter((i) => ['changed', 'not_covered'].includes(i.state)).map((i) => `${i.state}: ${i.why}`);
  // Decide the pending items under standing authority, as the module would group them.
  const decisions = [];
  if (pending.length && !keepReasons.length) {
    if (a.scope === 'accounting_runs') for (const p of pending) decisions.push({ p, d: await SA.authorize({ supabase, persona, action_class: p.cls, community_id: p.run.community_id, items: [{ run_id: p.run.id, include: p.item.include && p.item.include.length ? p.item.include : null }], dryRun: !apply, policyOverride }) });
    else if (a.scope === 'closing_packages') decisions.push({ p: pending[0], d: await SA.authorize({ supabase, persona, action_class: 'ownership_transfer', items: [{ community_id: a.items[0].community_id, fingerprint: a.items[0].fingerprint }], dryRun: !apply, policyOverride }) });
    else {
      const its = pending.map((p) => (a.scope === 'ap_autodraft_records' ? { invoice_id: p.item.invoice_id, bank_transaction_id: p.item.bank_transaction_id } : p.item.receipt_id));
      decisions.push({ p: pending[0], d: await SA.authorize({ supabase, persona, action_class: pending[0].cls, items: its, dryRun: !apply, policyOverride, evidence: { explanation: `Owner authorization request ${a.id} (${a.subject}) revalidated and recorded under standing authority`, source: `owner_authorization:${a.id}` } }) });
    }
  }
  for (const { d } of decisions) for (const r of d.results || []) if (!['execute'].includes(r.decision)) keepReasons.push(`${r.decision}: ${(r.reasons || []).map((x) => x.text).join('; ') || r.detail || ''}`);
  for (const { d } of decisions) if (d.decision === 'not_active') keepReasons.push('standing authority is not active');
  const amount = pending.reduce((t, p) => t + Number(p.amount_cents || 0), 0);
  const cls = [...new Set(pending.map((p) => p.cls).concat(items.map((i) => i.cls)).filter(Boolean))];
  const action = keepReasons.length ? 'keep' : pending.length ? 'execute_and_retire' : 'retire';
  return { id: a.id, scope: a.scope, status: a.status, subject: a.subject, action, amount_cents: action === 'keep' ? amount : amount, classes: cls.length ? cls : [a.scope],
    items: items.map((i) => ({ target: i.item.run_id || i.item.receipt_id || i.item.invoice_id || i.item.proposal_id || i.item.community_id || i.item.posting_id, state: i.state, why: i.why || null })),
    decisions: decisions.map(({ d }) => ({ decision: d.decision, results: (d.results || []).map((r) => ({ target: r.target_id, decision: r.decision, ok: r.ok, reasons: (r.reasons || []).map((x) => x.code) })) })), reasons: keepReasons };
}

async function main() {
  const apply = process.argv.includes('--apply'); const dry = !apply;
  const { createClient } = require('@supabase/supabase-js');
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const live = await SA.loadPolicy(supabase);
  if (apply && !live.active) throw new Error('migration 596 is not applied: the standing-authority policy is not recorded. Nothing was changed.');
  const policyOverride = live.active ? null : require('../lib/authorization/standing_seed').seedPolicy();
  console.log(`${dry ? 'DRY RUN' : 'APPLY'} · policy: ${live.active ? 'recorded (migration 596 applied)' : 'SIMULATED from the migration 596 seed (not applied yet)'}\n`);
  const reqs = await must(supabase.from('owner_authorizations').select('*').in('status', ['requested', 'authorized']).order('requested_at'), 'authorizations');
  const out = [];
  for (const a of reqs) {
    const r = await processRequest(supabase, a, { apply, policyOverride });
    if (apply && r.action !== 'keep') {
      const auth = (live.authorities || []).find((x) => x.persona === SCOPE_PERSONA[a.scope] && r.classes.includes(x.action_class)) || (live.authorities || []).find((x) => x.persona === SCOPE_PERSONA[a.scope]);
      const { error } = await supabase.rpc('owner_authorization_supersede', { p_id: a.id, p_authority: auth.id, p_execution: { note: `Retired: standing authority covers ${r.classes.join(', ')}; ${r.action === 'retire' ? 'nothing left to execute' : 'pending items executed under standing authority'}.`, items: r.items, decisions: r.decisions } });
      r.retired = !error; if (error) r.retire_error = error.message;
    }
    out.push(r);
  }
  let runs = [];
  if (process.argv.includes('--runs')) {
    const inReq = new Set(reqs.filter((a) => a.scope === 'accounting_runs').flatMap((a) => (a.items || []).map((i) => i.run_id)));
    const prepared = await must(supabase.from('accounting_runs').select('*').eq('status', 'prepared').order('created_at').limit(500), 'prepared runs');
    for (const r of prepared.filter((x) => !inReq.has(x.id))) {
      const d = await SA.authorize({ supabase, persona: 'kat', action_class: SR.PROCESS_CLASS[r.process], community_id: r.community_id, items: [{ run_id: r.id }], dryRun: dry, policyOverride });
      const res = (d.results || [])[0] || {};
      runs.push({ run_id: r.id, process: r.process, period_month: r.period_month, community_id: r.community_id, decision: res.decision || d.decision, amount_cents: SA.runAmounts(r).total, reasons: (res.reasons || d.reasons || []).map((x) => `${x.code}: ${x.text}`) });
    }
  }
  // Summary by action and class.
  const sum = {};
  const add = (action, cls, cents) => { const k = `${action}|${cls}`; sum[k] = sum[k] || { action, class: cls, count: 0, amount_cents: 0 }; sum[k].count++; sum[k].amount_cents += Number(cents || 0); };
  for (const r of out) add(r.action, r.classes.join('+'), r.amount_cents);
  for (const r of runs) add(r.decision === 'execute' ? 'execute_prepared_run' : `keep_prepared_run:${r.decision}`, SR.PROCESS_CLASS[r.process], r.amount_cents);
  if (process.argv.includes('--json')) { console.log(JSON.stringify({ requests: out, runs, summary: Object.values(sum) }, null, 2)); return; }
  for (const r of out) {
    console.log(`${r.action.toUpperCase().padEnd(18)} ${r.id.slice(0, 8)} ${r.scope} (${r.status}) ${usd(r.amount_cents)} ${r.subject.slice(0, 90)}`);
    for (const i of r.items) console.log(`    item ${String(i.target).slice(0, 8)}: ${i.state}${i.why ? ` (${i.why})` : ''}`);
    for (const x of r.reasons) console.log(`    keep: ${x}`);
    if (r.retired !== undefined) console.log(`    ${r.retired ? 'retired (superseded by standing authority)' : `NOT retired: ${r.retire_error}`}`);
  }
  if (runs.length) { console.log('\nPrepared runs in no request:'); for (const r of runs) console.log(`  ${r.decision.padEnd(9)} ${r.run_id.slice(0, 8)} ${r.process} ${String(r.period_month).slice(0, 7)} ${usd(r.amount_cents)}${r.reasons.length ? ` · ${r.reasons.join(' | ').slice(0, 220)}` : ''}`); }
  console.log('\nSummary:'); for (const s of Object.values(sum)) console.log(`  ${s.action.padEnd(34)} ${String(s.class).padEnd(28)} ${String(s.count).padStart(3)}  ${usd(s.amount_cents)}`);
  if (dry) console.log('\nDry run: nothing was executed, retired or sent.');
}

if (require.main === module) main().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
module.exports = { itemState, processRequest, SCOPE_PERSONA };
