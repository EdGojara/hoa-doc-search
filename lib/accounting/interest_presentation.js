// ============================================================================
// lib/accounting/interest_presentation.js  (Ed 2026-12-02: Kat presents the prepared interest runs to the owner)
// ----------------------------------------------------------------------------
// Ed: "Have Kat present the five prepared interest runs for my review and approval, including any outstanding
// receipt or reconciliation issues that could affect the calculations."
//
// Interest posting is PAUSED under standing authority (lib/authorization/standing_rules PAUSED). Nothing here
// posts. Kat:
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
      if (!pending && String(run.created_at || '') < POLICY_AT) {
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
  const summary = short([`Kat refreshed the prepared interest runs on the current books under your 12/2 policy (collections counsel and payment plans no longer exclude an account; a hold needs a recorded reason). Interest posting stays paused: each run posts only on your approval.`,
    ...out.runs.filter((r) => r.run_id).map((r) => line(r, `${day(r.run_date).slice(0, 7)} interest`)),
    ...out.catch_up.filter((c) => c.run_id).map((c) => line(c, `held-owner catch-up (${(c.items || []).length} owner-months, ${usd((c.items || []).reduce((t, i) => t + Number(i.interest_cents || 0), 0))})`)),
    ...out.catch_up.filter((c) => !c.run_id && c.status === 'blocked').map((c) => `${names[c.community_id] || ''} held-owner catch-up not prepared: ${(c.issues || []).map((i) => i.text).join('; ')}`),
    ...(deps.extraSummary ? [deps.extraSummary] : [])].join(' | '), 1900);
  out.summary = summary;
  if (!ok.length) {
    out.not_requested_reason = 'no run passes verification (each is blocked by a control listed above); it waits in Kat\'s queue until the control clears';
    // Presented to the owner anyway (Ed 2026-12-02: "present the five prepared interest runs for my review ... including any
    // outstanding receipt or reconciliation issues"): ONE review note from Tessa per set of runs, nothing to approve yet.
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
async function reviewNotice(supabase, { runs, names, summary, deps = {} }) {
  const ids = runs.map((r) => r.run_id).sort();
  if (!ids.length) return { sent: false, reason: 'no prepared run to present (the report lists what blocks preparation)' };
  const coms = [...new Set(runs.map((r) => r.community_id))].sort();
  const key = `interest_presentation:${require('crypto').createHash('sha256').update(`${coms.join(',')}|${ids.join(',')}`).digest('hex').slice(0, 20)}`;
  const R = require('../amanda/request');
  const t = await R.attachOrOpen(supabase, { subjectKey: key, community: null, domain: 'accounting', title: `Interest runs presented to Ed for review (${ids.length})`, nextAction: 'kat: request Ed\'s approval as soon as the blocking controls clear', refs: { kind: 'interest_presentation', run_ids: ids }, ownerPersona: 'kat', accountablePersona: 'amanda', wakeReason: 'agent_followup' });
  if (!t.obj) return { sent: false, error: t.reason };
  if (!t.obj.created) return { sent: false, already: true, objective_id: t.obj.id };
  const lines = runs.map((r) => `- ${names[r.community_id] || ''} ${r.run_date ? `${String(r.run_date).slice(0, 7)} interest` : 'held-owner catch-up'}, run ${String(r.run_id).slice(0, 8)}: ${(r.issues || []).map((i) => `${i.blocking ? 'BLOCKING: ' : ''}${i.text}`).join(' ') || 'no open issue'}`);
  const text = ['Ed,', '', 'Kat refreshed the prepared interest runs under your 12/2 policy and presents them for your review. None can be approved yet: each is blocked by the receipt or reconciliation item listed with it. As soon as those clear, Kat sends them for your approval; interest stays paused until then.', '', ...lines, '', short(summary, 600), '', 'Tessa'].join('\n');
  const g = require('../email/graph_send'); const OA = require('../onboarding/owner_authorization');
  const sent = await (deps.sendNotice || ((m) => OA.graphSendTracked(g, m)))({ from: g.TESSA_MAILBOX, to: g.ED_MAILBOX, subject: `For review: ${ids.length} prepared interest runs and what blocks them`, text, html: `<pre style="font-family:inherit;white-space:pre-wrap">${text.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</pre>` });
  const BD = require('../team/business_days');
  await supabase.from('objectives').update({ status: 'waiting_third_party', next_action_due: BD.addBusinessDays(new Date().toISOString(), 1), subject_refs: { kind: 'interest_presentation', run_ids: ids, sent_message_id: (sent && sent.internetMessageId) || null, sent_at: new Date().toISOString() } }).eq('id', t.obj.id);
  return { sent: !!sent, objective_id: t.obj.id, message_id: (sent && sent.internetMessageId) || null };
}

function strip(out) { return { ...out, runs: out.runs.map(({ run, ...r }) => r), catch_up: out.catch_up.map(({ run, ...c }) => c) }; }

module.exports = { POLICY_AT, reviewNotice, runIssues, pendingRequestFor, latestInterestRun, prepareHeldCatchUp, presentInterestRuns };
