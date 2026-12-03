// ============================================================================
// lib/accounting/kat_queue.js  (Ed 2026-12-02: Kat works her prepared queue under her own authority)
// ----------------------------------------------------------------------------
// Ed: "I do not want to approve routine accounting entries individually. Kat should make those entries within her
// existing authority. Please identify anything that genuinely requires my approval and confirm that Kat is
// handling everything else."
//
// The gap this closes: standing authority (lib/authorization/standing.afterPrepared) decides a run only at the
// moment it is prepared, and only on the paths that call it. A run prepared any other way (the financial-statement
// review, a refresh, a script) sat in 'prepared' with no owner and no decision, and ended up in front of Ed one by one.
//
// workQueue: every prepared non-interest run (journal entries, accruals, reclassifications, recognition, bank
// reconciliations) goes through the SAME standing.authorize call, as Kat, with nothing loosened:
//   execute   within her authority: posted through monthly_runs.approveAndPost (channel standing_authority), then
//             READ BACK (the run is posted and every entry it lists is posted in the GL)
//   review    backdated past the window, unusual: Amanda's independent review queue (an objective she owns; she
//             clears it under Kat's authority or escalates it to Ed as one decision)
//   waiting   missing evidence only (no source document named): waits for it, no review opened (a review could
//             only refuse it); it is decided again on the next sweep
//   write-off a receivable credited against equity, expense or the allowance: escalated to Ed, whatever its process
//   escalate  restricted classes (homeowner credits, waivers, write-offs), over a limit, no authority: collected
//             into ONE owner request for the sweep (owner_run_authorization.requestPackage through the standing
//             escalation), listing only those decisions
//   refuse    invalid (unbalanced, duplicate, closed period, changed): nothing posts; Kat fixes it
// Never: interest (paused for Ed, presented only when verification passes), a run already in a pending owner
// request, a run already in an open review. On demand: inside Amanda's oversight sweep (its single-runner lease),
// bounded (limit), no timer of its own.
// ============================================================================
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const must = async (q, w) => { const { data, error } = await q; if (error) throw new Error(`${w}: ${error.message}`); return data; };
const NOT_HERE = new Set(['interest', 'account_reconciliation']);

/** PURE: what the sweep does with a run before asking standing authority. -> null (decide it) | reason (skip) */
function skipReason(run, { pendingRunIds = new Set(), reviewRunIds = new Set() } = {}) {
  if (!run || run.status !== 'prepared') return 'not prepared';
  if (NOT_HERE.has(run.process)) return run.process === 'interest' ? 'interest is the owner\'s (paused); presented when verification passes' : 'review only, nothing posts';
  if (pendingRunIds.has(run.id)) return 'already in a pending owner request';
  if (reviewRunIds.has(run.id)) return 'in Amanda\'s open review';
  return null;
}

/**
 * PURE: the items of a journal-entry run that are a write-off in substance: no owner on the item, a receivable
 * control account (13xx other than the 1305 allowance) credited, and the offset debited to equity (3xxx), the
 * allowance (1305) or an expense (5xxx-6xxx). E.g. CG-1310-PPA, Dr 3050 / Cr 1310 (Ed's write-offs are restricted).
 */
function writeOffItems(run) {
  if (!run || run.process !== 'journal_entry') return [];
  const acct = (l) => String(l.account_number || '');
  const isRecv = (a) => /^13\d\d$/.test(a) && a !== '1305';
  const isOffset = (a) => /^3\d\d\d$/.test(a) || a === '1305' || /^[56]\d\d\d$/.test(a);
  return (((run.preview || {}).items) || []).filter((i) => i && !i.already && !i.homeowner).filter((i) => (i.entries || []).some((e) => {
    const ls = e.lines || [];
    return ls.some((l) => isRecv(acct(l)) && Number(l.credit_cents || 0) > 0) && ls.some((l) => isOffset(acct(l)) && Number(l.debit_cents || 0) > 0);
  })).map((i) => ({ id: i.id, label: short(i.label || i.id, 160) }));
}

/** Read back a posted run: the run is posted and every entry it names is posted in the GL. */
async function readBack(supabase, runId) {
  const run = (await must(supabase.from('accounting_runs').select('id, status, result').eq('id', runId).limit(1), 'run read-back'))[0];
  if (!run || run.status !== 'posted') return { ok: false, detail: `run is ${run ? run.status : 'missing'}` };
  const r = run.result || {};
  const listed = [...(Array.isArray(r.posted) ? r.posted : []), ...(Array.isArray(r.posted_entries) ? r.posted_entries : [])];
  const ids = [...new Set(listed.map((p) => p && (p.journal_entry_id || p.id)).filter((x) => /^[0-9a-f-]{36}$/i.test(String(x))))];
  const jes = ids.length ? await must(supabase.from('journal_entries').select('id, reference, status').in('id', ids.slice(0, 200)), 'entries read-back') : [];
  const notPosted = jes.filter((j) => j.status !== 'posted');
  return { ok: !notPosted.length && jes.length === ids.length, references: jes.map((j) => j.reference).filter(Boolean), entries: jes.length, detail: notPosted.length ? `${notPosted.length} entr${notPosted.length === 1 ? 'y is' : 'ies are'} not posted` : jes.length !== ids.length ? 'an entry the run lists was not found' : null };
}

/**
 * Work Kat's prepared queue. -> { decided, posted:[{run_id, references}], review:[...], escalated:[...], refused:[...], skipped:[...], owner_request }
 * deps: { standing, rpc, requestEscalation(escalation) } for tests.
 */
async function workQueue(supabase, { limit = 40, dryRun = false, deps = {} } = {}) {
  const ST = deps.standing || require('../authorization/standing');
  const SR = require('../authorization/standing_rules');
  const out = { decided: 0, posted: [], review: [], waiting_evidence: [], waiting_authority: [], escalated: [], refused: [], failed: [], skipped: [], owner_request: null, dry_run: !!dryRun };
  const runs = await must(supabase.from('accounting_runs').select('id, community_id, process, period_month, status, created_at, preview').eq('status', 'prepared').order('created_at', { ascending: true }).limit(500), 'prepared runs');
  const pending = await must(supabase.from('owner_authorizations').select('id, items').eq('status', 'requested').eq('scope', 'accounting_runs').limit(200), 'pending owner requests');
  const pendingRunIds = new Set(pending.flatMap((a) => (a.items || []).map((i) => i.run_id)));
  const reviews = await must(supabase.from('objectives').select('id, subject_refs').like('subject_key', `${ST.REVIEW_PREFIX || 'standing_review:'}%`).in('status', ['open', 'waiting_human', 'waiting_third_party']).limit(500), 'open reviews');
  const reviewRunIds = new Set(reviews.flatMap((o) => ((o.subject_refs && o.subject_refs.standing_review && o.subject_refs.standing_review.items) || []).map((i) => i && i.run_id).filter(Boolean)));
  const escalations = [];
  for (const run of runs) {
    const why = skipReason(run, { pendingRunIds, reviewRunIds });
    if (why) { if (run.process !== 'interest') out.skipped.push({ run_id: run.id, reason: why }); continue; }
    if (out.decided >= limit) { out.skipped.push({ run_id: run.id, reason: 'over this sweep\'s limit; next sweep' }); continue; }
    out.decided++;
    // A write-off in substance is the owner's, whatever the process calls it (never Kat's, never Amanda's review).
    const wo = writeOffItems(run);
    if (wo.length) {
      const reasons = [{ code: 'restricted_class', text: `write-off in substance (${wo.map((w) => w.label).join('; ').slice(0, 300)}): a receivable credited against equity, expense or the allowance is reserved for the owner` }];
      out.escalated.push({ run_id: run.id, reasons: reasons.map((r) => `${r.code}: ${r.text}`) });
      escalations.push({ standing: true, persona: 'kat', action_class: 'write_off', reasons, targets: [run.id], prepared: [{ target_id: run.id, include: null }] });
      continue;
    }
    const cls = SR.PROCESS_CLASS[run.process] || run.process;
    let d;
    try {
      // Decide first without acting: work that fails only for missing evidence waits for it (no review is opened
      // that could only be refused); everything else is acted on through the same call.
      d = await ST.authorize({ supabase, persona: 'kat', action_class: cls, community_id: run.community_id, items: [{ run_id: run.id }], dryRun: true });
      const res0 = (d.results || [])[0] || {};
      const codes = (res0.reasons || []).map((r) => r.code);
      if (d.decision === 'review' && codes.includes('unsupported')) {
        out.waiting_evidence.push({ run_id: run.id, reasons: (res0.reasons || []).map((r) => `${r.code}: ${short(r.text, 200)}`) });
        continue;
      }
      // A policy fee correction whose class is not (yet) granted waits for the owner's grant (Ed 2026-12-03: the authority
      // change itself goes through his recorded instruction); it is not sent to him again as a request to approve the run.
      if (d.decision === 'escalate' && codes.length && codes.every((c) => ['no_standing_authority', 'class_not_covered'].includes(c))
        && (res0.action_class === 'policy_fee_correction' || (res0.reasons || []).every((r) => /policy_fee_correction/.test(String(r.text || '')) || r.code === 'no_standing_authority'))
        && (res0.prepared && (res0.prepared.units || []).length && res0.prepared.units.every((u) => u.cls === 'policy_fee_correction'))) {
        out.waiting_authority.push({ run_id: run.id, reasons: (res0.reasons || []).map((r) => `${r.code}: ${short(r.text, 200)}`) });
        continue;
      }
      if (!dryRun && (d.decision === 'execute' || d.decision === 'review')) d = await ST.authorize({ supabase, persona: 'kat', action_class: cls, community_id: run.community_id, items: [{ run_id: run.id }], dryRun: false });
    } catch (e) { out.failed.push({ run_id: run.id, reason: e.message }); continue; }
    const res = (d.results || [])[0] || {};
    const reasons = (res.reasons || d.reasons || []).map((r) => `${r.code}: ${short(r.text, 200)}`);
    if (d.decision === 'execute' && dryRun) out.posted.push({ run_id: run.id, would_post: true });
    else if (d.decision === 'execute') {
      const rb = await readBack(supabase, run.id);
      (rb.ok ? out.posted : out.failed).push({ run_id: run.id, references: rb.references, entries: rb.entries, ...(rb.ok ? {} : { reason: `posted but not verified: ${rb.detail}` }) });
    } else if (d.decision === 'review') out.review.push({ run_id: run.id, reasons, review_objective: d.review ? d.review.objective_id : null });
    else if (d.decision === 'escalate') { out.escalated.push({ run_id: run.id, reasons }); if (d.escalation) escalations.push(d.escalation); }
    else if (d.decision === 'refuse') out.refused.push({ run_id: run.id, reasons });
    else out.failed.push({ run_id: run.id, reason: `${d.decision}: ${reasons.join('; ') || (res.detail || '')}` });
  }
  // ONE owner request for everything that genuinely needs Ed this sweep (only the escalated runs, with why).
  if (escalations.length && !dryRun) {
    const merged = { standing: true, persona: 'kat', action_class: 'journal_entry', reasons: escalations.flatMap((e) => e.reasons), targets: escalations.flatMap((e) => e.targets), at: new Date().toISOString(), prepared: escalations.flatMap((e) => e.prepared || []) };
    try {
      const send = deps.requestEscalation || ((esc) => require('../authorization/standing').ADAPTERS.journal_entry.escalate({ supabase }, esc.prepared, esc));
      const r = await send(merged);
      out.owner_request = r && r.id ? { id: r.id, subject: r.subject, runs: merged.targets } : null;
    } catch (e) { out.owner_request = { error: e.message, runs: merged.targets }; console.warn('[kat_queue] owner request not sent', JSON.stringify({ runs: merged.targets, error: e.message })); }
  }
  return out;
}

module.exports = { workQueue, skipReason, readBack, writeOffItems, NOT_HERE };
