// ============================================================================
// lib/accounting/interest_presentation.js  (Ed 2026-12-02: Kat presents the prepared interest runs to the owner)
// ----------------------------------------------------------------------------
// Ed: "Have Kat present the five prepared interest runs for my review and approval, including any outstanding
// receipt or reconciliation issues that could affect the calculations."
//
// Nothing here posts: callers post verified runs under Kat's standing interest authority (restored 12/2;
// interest_review, kat_charge_tools present_interest_runs). Kat:
//   1. refreshes each named monthly interest run on the current books (monthly_runs.refresh: the run is
//      re-prepared, so accounts newly eligible under the 12/2 exception policy are included); a run already in a
//      pending owner request is left as it is (never two requests for one run)
//   2. prepares the held-exception catch-up: owners HELD as exceptions in an already-posted monthly run (never
//      charged that month) that the current policy charges, as interest_catchup items (icu-<lot>-<month>) in one
//      journal-entry run per association; refused while that month's payment history is incomplete
//   3. lists, per run, what could affect the calculation: blocking controls (bank not reconciled, payment history
//      incomplete or unverified), receipts not matched, unidentified receipts (2420) open at the cutoff
//   4. sends ONE owner request (owner_run_authorization.requestPackage, Tessa's email) for the runs that pass
//      verification, with every run and its issues in the summary; Ed may approve in the app as well. A blocked
//      run cannot be approved by anyone until its control clears: it is listed with what clears it.
// ============================================================================
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const day = (d) => String(d || '').slice(0, 10);
const usd = (c) => `$${(Number(c) / 100).toFixed(2)}`;
// Ed's 12/2 exception policy went live with this deploy: a run prepared before it is refreshed once, never again.
const POLICY_AT = '2026-12-02T22:40:00.000Z';
const must = async (q, w) => { const { data, error } = await q; if (error) throw new Error(`${w}: ${error.message}`); return data; };

/** PURE: the issues of a prepared run that could affect its calculation. */
function runIssues(run) {
  const ex = run.exceptions || [];
  const out = [];
  for (const e of ex) {
    if (!e || e.code === 'owner_exception' || e.code === 'posted_interest_differs') continue;
    out.push({ code: e.code, blocking: e.severity === 'blocking' || ['period_closed', 'balance_mismatch'].includes(e.code), text: short(e.text, 300) });
  }
  return out;
}

/** The pending owner request (if any) that already lists one of these runs. */
async function pendingRequestFor(supabase, runIds) {
  const rows = await must(supabase.from('owner_authorizations').select('id, items, requested_at, subject').eq('status', 'requested').eq('scope', 'accounting_runs').order('requested_at', { ascending: false }).limit(50), 'pending owner requests');
  const want = new Set(runIds);
  return (rows || []).find((a) => (a.items || []).some((i) => want.has(i.run_id))) || null;
}

/** The latest unposted monthly interest run of a community for a run date (YYYY-MM-01). */
async function latestInterestRun(supabase, community_id, runDate) {
  const rows = await must(supabase.from('accounting_runs').select('*').eq('community_id', community_id).eq('process', 'interest').eq('run_date', runDate).in('status', ['prepared', 'held', 'failed', 'posted']).order('created_at', { ascending: false }).limit(1), 'interest run');
  return rows[0] || null;
}

/**
 * Owners held as exceptions in a POSTED monthly run that the current policy charges: catch-up items.
 * months: ['YYYY-MM'] -> { run_id, status, items, blocking, held } (no run when there is nothing or it is blocked)
 */
async function prepareHeldCatchUp(supabase, { community_id, months, by, deps = {} }) {
  const M = deps.monthlyRuns || require('./monthly_runs');
  const C = require('../ar/interest_catchup');
  const ms = [...new Set(months)].sort();
  if (!ms.length) return { status: 'nothing_to_prepare', items: [] };
  const heldProps = {};
  for (const ym of ms) {
    const run = await latestInterestRun(supabase, community_id, `${ym}-01`);
    if (!run || run.status !== 'posted') continue;   // an unposted month belongs to its own run
    const held = new Set(((run.result || {}).held_exceptions || []).map((h) => h.tenure_id));
    heldProps[ym] = new Set(((run.preview || {}).items || []).filter((i) => i.exception && held.has(i.tenure_id)).map((i) => i.property_id));
  }
  const use = ms.filter((ym) => heldProps[ym] && heldProps[ym].size);
  if (!use.length) return { status: 'nothing_to_prepare', items: [] };
  const { plan } = await C.planCatchUp(supabase, { community_id, from: use[0], through: use[use.length - 1], prefix: 'icu' });
  plan.items = plan.items.filter((i) => { const ym = String(i.posting_date).slice(0, 7); return heldProps[ym] && heldProps[ym].has(i.homeowner.property_id); });
  const blocking = plan.blocking.filter((b) => use.includes(b.month));
  if (blocking.length) return { status: 'blocked', items: [], blocking: blocking.map((b) => ({ month: b.month, code: b.code, text: b.text })) };
  if (!plan.items.length) return { status: 'nothing_to_prepare', items: [] };
  const r = await M.prepare(supabase, { community_id, process: 'journal_entry', period_month: `${use[use.length - 1]}-01`, actor: `${M.KAT} (interest for owners held in the posted ${use.join(', ')} runs, now eligible under the 12/2 policy)`, items: C.runItems(plan), by });
  if (!r.run) return { status: r.failed ? 'failed' : 'skipped', error: r.error || r.skipped, items: [] };
  return { status: r.existing ? 'existing' : 'prepared', run_id: r.run.id, run: r.run, items: plan.items.map((i) => ({ id: i.id, property_id: i.homeowner.property_id, month: String(i.posting_date).slice(0, 7), interest_cents: i._interest_cents })) };
}

/**
 * Present the interest runs to the owner. spec: [{ community_id, run_dates: ['YYYY-MM-01'], catch_up_months: ['YYYY-MM'] }]
 * -> { runs: [{ community_id, run_date, previous_run_id, run_id, status, issues, verified }], catch_up: [...], authorization_id, already_requested }
 */
async function presentInterestRuns(supabase, { spec = [], extraRunIds = [], by, requested_by = 'Kat Reed (AI accounting manager)', send = true, deps = {} }) {
  const M = deps.monthlyRuns || require('./monthly_runs');
  const OR = require('./owner_run_authorization');
  const out = { runs: [], catch_up: [], authorization_id: null, already_requested: false, not_requested_reason: null };
  for (const s of spec) {
    for (const rd of s.run_dates || []) {
      let run = await latestInterestRun(supabase, s.community_id, rd);
      if (!run) { out.runs.push({ community_id: s.community_id, run_date: rd, status: 'none', issues: [{ code: 'no_run', blocking: true, text: `no interest run is prepared for ${rd}` }] }); continue; }
      const prev = run.id;
      if (run.status === 'posted') { out.runs.push({ community_id: s.community_id, run_date: rd, run_id: run.id, status: 'posted', issues: [] }); continue; }
      const pending = await pendingRequestFor(supabase, [run.id]);
      // Refreshed once under the 12/2 exception policy; a run prepared since then is current (no churn of run ids).
      // Also refreshed: a run still held by a receipt-evidence exception that no longer holds interest (Ed 2026-12-03, post
      // then reverse; monthly_runs.POST_THEN_REVERSE), so its stored exceptions match the current rule.
      const retiredHold = (run.exceptions || []).some((e) => e && e.severity === 'blocking' && (M.POST_THEN_REVERSE || new Set()).has(e.code));
      if (!pending && (String(run.created_at || '') < POLICY_AT || retiredHold)) {
        const r = await M.refresh(supabase, { run_id: run.id, requested_by, by });
        if (r && r.run) run = r.run;
        else if (r && (r.failed || r.skipped)) { out.runs.push({ community_id: s.community_id, run_date: rd, previous_run_id: prev, run_id: r.run_id || null, status: r.failed ? 'failed' : 'skipped', issues: [{ code: 'refresh', blocking: true, text: r.error || r.skipped }] }); continue; }
      }
      out.runs.push({ community_id: s.community_id, run_date: rd, previous_run_id: prev !== run.id ? prev : undefined, run_id: run.id, status: run.status, run, issues: runIssues(run), pending_request: pending ? pending.id : undefined });
    }
    if ((s.catch_up_months || []).length) {
      const c = await prepareHeldCatchUp(supabase, { community_id: s.community_id, months: s.catch_up_months, by, deps });
      out.catch_up.push({ community_id: s.community_id, ...c, issues: c.run ? runIssues(c.run) : (c.blocking || []).map((b) => ({ code: b.code, blocking: true, text: `${b.month}: ${b.text}` })) });
    }
  }
  // Runs Kat prepared elsewhere for the same package (the portfolio review's catch-up run).
  for (const id of extraRunIds || []) {
    const run = (await must(supabase.from('accounting_runs').select('*').eq('id', id).limit(1), 'extra run'))[0];
    if (run) out.catch_up.push({ community_id: run.community_id, status: run.status, run_id: run.id, run, items: ((run.preview || {}).items || []).map((i) => ({ id: i.id, interest_cents: i.amount_cents })), issues: runIssues(run) });
  }
  const candidates = [...out.runs.filter((r) => r.run && r.status === 'prepared'), ...out.catch_up.filter((c) => c.run && c.run.status === 'prepared').map((c) => ({ ...c, run: c.run }))];
  const already = await pendingRequestFor(supabase, candidates.map((c) => c.run.id));
  if (already) { out.authorization_id = already.id; out.already_requested = true; return strip(out); }
  const verified = candidates.length ? await OR.verifyPackage(supabase, candidates.map((c) => ({ run_id: c.run.id, include: null }))) : [];
  const ok = verified.filter((v) => v.ok);
  for (const v of verified) { const r = [...out.runs, ...out.catch_up].find((x) => x.run_id === v.run.id); if (r) { r.verified = v.ok; if (!v.ok) r.verification_problems = v.problems; } }
  const names = Object.fromEntries((await must(supabase.from('communities').select('id, name').in('id', [...new Set(spec.map((s) => s.community_id))]), 'communities')).map((c) => [c.id, c.name]));
  const line = (r, what) => `${names[r.community_id] || ''} ${what} run ${String(r.run_id || '').slice(0, 8)}: ${r.verified ? 'ready for your approval' : 'cannot be approved yet'}${(r.issues || []).length ? `; ${r.issues.map((i) => `${i.blocking ? 'BLOCKING ' : ''}${i.text}`).join('; ')}` : ''}`;
  const summary = short([`Kat refreshed the prepared interest runs on the current books under your 12/2 policy (collections counsel and payment plans no longer exclude an account; a hold needs a recorded reason). Each verified run posts under Kat's standing interest authority; only individual exception accounts are held.`,
    ...out.runs.filter((r) => r.run_id).map((r) => line(r, `${day(r.run_date).slice(0, 7)} interest`)),
    ...out.catch_up.filter((c) => c.run_id).map((c) => line(c, `held-owner catch-up (${(c.items || []).length} owner-months, ${usd((c.items || []).reduce((t, i) => t + Number(i.interest_cents || 0), 0))})`)),
    ...out.catch_up.filter((c) => !c.run_id && c.status === 'blocked').map((c) => `${names[c.community_id] || ''} held-owner catch-up not prepared: ${(c.issues || []).map((i) => i.text).join('; ')}`),
    ...(deps.extraSummary ? [deps.extraSummary] : [])].join(' | '), 1900);
  out.summary = summary;
  if (!ok.length) {
    out.not_requested_reason = 'no run passes verification (each is blocked by a control listed above); it waits in Kat\'s queue until the control clears';
    // Nothing Ed can approve: the blocked runs stay on Kat's objective (no email to Ed; Ed 2026-12-02).
    if (send) out.review_notice = await reviewNotice(supabase, { runs: [...out.runs, ...out.catch_up].filter((r) => r.run_id), names, summary, deps });
    return strip(out);
  }
  if (!send) return strip(out);
  const g = require('../email/graph_send'); const OA = require('../onboarding/owner_authorization');
  const rpc = async (name, a) => { const { data, error } = await supabase.rpc(name, a); if (error) throw new Error(`${name}: ${error.message}`); return data; };
  const r = await (deps.requestPackage || OR.requestPackage)({ supabase, rpc, list: ok.map((v) => ({ run_id: v.run.id, include: v.include })), ownerEmail: g.ED_MAILBOX, fromMailbox: g.TESSA_MAILBOX, summary, send: (m) => OA.graphSendTracked(g, m) });
  out.authorization_id = r.id;
  out.requested_runs = ok.map((v) => v.run.id);
  return strip(out);
}
// Blocked runs stay with Kat (Ed 2026-12-02: "I should only be involved when a specific decision or approval is
// required"). Nothing Ed can approve means nothing goes to Ed: no "for review" note. The runs and what blocks
// them (unidentified receipts in 2420, unreconciled payment accounts, missing receipt imports) are Kat's own
// tracked objective, accountable Amanda, with a due date; Amanda's oversight sweep raises it when it stalls.
// Ed is asked only when a run passes verification, through requestPackage (a real owner authorization).
async function reviewNotice(supabase, { runs, names, summary, deps = {} }) {
  const ids = runs.map((r) => r.run_id).filter(Boolean).sort();
  if (!ids.length) return { sent: false, reason: 'no prepared run (the report lists what blocks preparation)' };
  const coms = [...new Set(runs.map((r) => r.community_id))].sort();
  const key = `interest_presentation:${require('crypto').createHash('sha256').update(`${coms.join(',')}|${ids.join(',')}`).digest('hex').slice(0, 20)}`;
  const R = deps.request || require('../amanda/request');
  const BD = require('../team/business_days');
  const blockers = runs.map((r) => `${names[r.community_id] || ''} ${r.run_date ? `${String(r.run_date).slice(0, 7)} interest` : 'held-owner catch-up'} run ${String(r.run_id).slice(0, 8)}: ${(r.issues || []).filter((i) => i.blocking).map((i) => short(i.text, 240)).join(' ') || 'no blocking issue recorded'}`);
  const nextAction = 'Kat: clear what blocks each run within your authority (identify and apply the open 2420 receipts, complete the payment-account reconciliations, import missing receipts), refresh the runs, and ask Ed for approval only when a run passes verification. No email to Ed until then.';
  const t = await R.attachOrOpen(supabase, { subjectKey: key, community: coms.length === 1 ? { id: coms[0] } : null, domain: 'accounting', title: `Interest runs blocked: Kat clears the controls (${ids.length})`, nextAction, refs: { kind: 'interest_presentation', run_ids: ids }, ownerPersona: 'kat', accountablePersona: 'amanda', wakeReason: 'agent_followup' });
  if (!t.obj) return { sent: false, error: t.reason };
  const up = await supabase.from('objectives').update({ status: 'open', next_action: nextAction, next_action_due: BD.addBusinessDays(new Date().toISOString(), 1), subject_refs: { kind: 'interest_presentation', run_ids: ids, blockers, owner_emailed: false } }).eq('id', t.obj.id);
  if (up.error) console.warn('[interest_presentation] blocked-run objective not updated', JSON.stringify({ objective_id: t.obj.id, error: up.error.message }));
  if (t.obj.created) await supabase.from('objective_events').insert({ objective_id: t.obj.id, actor: 'kat', kind: 'note', summary: short(`Blocked interest runs kept as Kat's work (not sent to Ed): ${blockers.join(' | ')} ${summary ? `| ${summary}` : ''}`, 2000) });
  return { sent: false, kept_with_kat: true, objective_id: t.obj.id, already: !t.obj.created };
}

function strip(out) { return { ...out, runs: out.runs.map(({ run, ...r }) => r), catch_up: out.catch_up.map(({ run, ...c }) => c) }; }

module.exports = { POLICY_AT, reviewNotice, runIssues, pendingRequestFor, latestInterestRun, prepareHeldCatchUp, presentInterestRuns };
