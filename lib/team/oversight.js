// ============================================================================
// lib/team/oversight.js  (Ed 2026-12-02: Amanda monitors every teammate's outstanding assignments)
// ----------------------------------------------------------------------------
// Ed: "Amanda needs to take responsibility for monitoring outstanding assignments across all teammates. The fact
// that Kat received 23 requests without completing any or obtaining the necessary approvals should have been
// identified and escalated without my involvement."
//
// ONE sweep inside Amanda's existing oversight job (scheduler builder_arc_deadlines: business days 8 / 12 / 16
// Central; no new timer or setting). Bounded reads of every AI teammate's open work (requests, engineering items,
// held replies). Conditions:
//   no_progress           a work request older than one business day with nothing done (no run, receipt, request
//                         to the owner or charge recorded) and no approval requested
//   no_due_date           a request or engineering item without a due date: Amanda sets one (the step's due date)
//   overdue               the due date has passed
//   awaiting_without_authorization   marked awaiting the owner with no real owner request behind it
//   unsent_draft          a teammate's held reply past its due time
// Payment records (Ed 12/4): lib/team/payment_intake_watch opens Kat's items for unprocessed payment reports, missing
// iRemit / Vantaca Pay reports and missing or stale bank statements; their overdue items are raised like Kat's others.
// Each condition is raised ONCE (a monitor objective keyed by condition + item, Amanda's, which she works with the
// teammate). No digest to Ed (Ed 2026-12-02): he gets ONE item at a time, and only a decision that is his. Reese's closings have their own monitor (lib/team/reese_backlog) and are skipped.
// Kat's charge requests never worked or whose inputs changed are handed back to her (kat_charge_requests.pending/rework) and their
// completion is verified by the records (a posted run is applied: entry + owner row read back).
// ============================================================================
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const must = async (q, w) => { const { data, error } = await q; if (error) throw new Error(`${w}: ${error.message}`); return data; };
const OPEN = ['open', 'waiting_human', 'waiting_third_party'];
const SKIP_KEYS = /^(oversight:|reese_monitor:|closing:|reese_accounting:|held_reply:reese:)/;
const TERMINAL = ['confirmed', 'cannot_complete'];

/** PURE: the conditions of one objective at `now` (ISO). refs: { authorizationExists(id) -> bool }. */
function conditionsOf(o, { now, oneBusinessDayAgo, authorizationExists = () => true }) {
  const out = [];
  const key = String(o.subject_key || '');
  const req = o.subject_refs && o.subject_refs.request;
  const isRequest = !!req && !TERMINAL.includes(req.state);
  const isGap = key.startsWith('capability_gap:');
  const isHeld = key.startsWith('held_reply:');
  // Kat's interest review, presentation and balance-cutoff items are owned and dated; a stall past the due date is raised (Ed 12/2).
  // Kat's payment exceptions (ACH returns, disputes, payouts that do not tie, settled payments not on the books, homeowner
  // payment-problem reports; lib/payments/payment_exceptions, Ed 12/3) are dated the same way.
  const isKatAccounting = key.startsWith('kat_interest_review:') || key.startsWith('balance_cutoff:') || key.startsWith('interest_presentation:') || key.startsWith('kat_payment:') || key.startsWith('kat_payment_intake:');
  if (isKatAccounting && o.next_action_due && String(o.next_action_due) < now) out.push({ cond: 'overdue', key: `${o.id}:${String(o.next_action_due).slice(0, 16)}`, detail: `due ${String(o.next_action_due).slice(0, 16)}${o.next_action ? `; next: ${short(o.next_action, 200)}` : ''}` });
  if (isKatAccounting && !o.next_action_due) out.push({ cond: 'no_due_date', key: o.id, detail: 'no due date', fix: true });
  if (isRequest) {
    const r = req.records || {};
    const hasWork = !!(r.authorization_id || (r.accounting_run_ids || []).length || (r.receipt_ids || []).length || (r.charges || []).length || (r.ap_invoice_ids || []).length || (r.closing_document_ids || []).length);
    if (!hasWork && req.state !== 'waiting_on_sender' && String(o.created_at) < oneBusinessDayAgo) out.push({ cond: 'no_progress', key: o.id, detail: `${req.state} since ${String(o.created_at).slice(0, 16)}: nothing done and no approval requested` });
    if (req.state === 'awaiting_authorization' && (!r.authorization_id || !authorizationExists(r.authorization_id))) out.push({ cond: 'awaiting_without_authorization', key: o.id, detail: r.authorization_id ? `authorization ${r.authorization_id} does not exist` : 'marked awaiting the owner with no owner request id' });
  }
  if ((isRequest || isGap) && !o.next_action_due) out.push({ cond: 'no_due_date', key: o.id, detail: 'no due date', fix: true });
  if ((isRequest || isGap || isHeld) && o.next_action_due && String(o.next_action_due) < now) out.push({ cond: isHeld ? 'unsent_draft' : 'overdue', key: `${o.id}:${String(o.next_action_due).slice(0, 16)}`, detail: `due ${String(o.next_action_due).slice(0, 16)}${o.next_action ? `; next: ${short(o.next_action, 200)}` : ''}` });
  return out;
}

async function sweep(supabase, { now = new Date(), send = null, deps = {} } = {}) {
  const BD = require('./business_days');
  const WR = require('./work_requests');
  const nowIso = new Date(now).toISOString();
  let back = new Date(now); do { back = new Date(back.getTime() - 864e5); } while (!BD.isBusinessDay(back));
  const out = { checked: 0, conditions: 0, raised: 0, due_dates_set: 0, kat_rework: null, completions: 0, errors: [] };
  const teammates = Object.keys(require('./capabilities').PROFILES).filter((p) => !['amanda', 'claire'].includes(p));
  const rows = await must(supabase.from('objectives').select('id, title, status, owner_persona, community_id, subject_key, subject_refs, next_action, next_action_due, created_at, updated_at, last_activity_at').in('owner_persona', teammates).in('status', OPEN).order('created_at', { ascending: true }).limit(500), 'teammate work');
  const authIds = [...new Set(rows.map((o) => o.subject_refs && o.subject_refs.request && o.subject_refs.request.records && o.subject_refs.request.records.authorization_id).filter(Boolean))];
  const known = new Set();
  for (let i = 0; i < authIds.length; i += 100) for (const a of await must(supabase.from('owner_authorizations').select('id').in('id', authIds.slice(i, i + 100)), 'authorizations')) known.add(a.id);
  const conds = [];
  for (const o of rows) {
    if (SKIP_KEYS.test(String(o.subject_key || ''))) continue;
    out.checked++;
    for (const c of conditionsOf(o, { now: nowIso, oneBusinessDayAgo: back.toISOString(), authorizationExists: (id) => known.has(id) })) conds.push({ ...c, o });
  }
  // Amanda gives every open request and engineering item a due date (the step's own).
  for (const c of conds.filter((x) => x.fix)) {
    const st = c.o.subject_refs && c.o.subject_refs.request ? c.o.subject_refs.request.state : 'blocked';
    const up = await supabase.from('objectives').update({ next_action_due: WR.dueFor(st, now) || BD.addBusinessDays(nowIso, 2) }).eq('id', c.o.id).is('next_action_due', null);
    if (!up.error) out.due_dates_set++;
  }
  // Kat's stalled charge requests go back to Kat; posted runs are applied (completion verified by the records).
  try {
    const KC = deps.katCharges || require('./kat_charge_requests');
    // Only requests never worked, confirmed prematurely, or whose inputs changed (fingerprint); bounded. Unchanged blocked
    // requests are left as they are: their blocker is already recorded and raised once above.
    const due = await KC.pending(supabase, { limit: 25 });
    if (due.length) out.kat_rework = KC.summarize(await KC.rework(supabase, { ids: due }));
    const runIds = [...new Set(rows.filter((o) => o.owner_persona === 'kat').flatMap((o) => ((o.subject_refs && o.subject_refs.request && o.subject_refs.request.records && o.subject_refs.request.records.accounting_run_ids) || [])))];
    if (runIds.length) for (const r of await must(supabase.from('accounting_runs').select('id').in('id', runIds.slice(0, 100)).eq('status', 'posted'), 'posted runs')) { const h = await KC.onRunPosted(supabase, r.id); out.completions += h.handled || 0; }
  } catch (e) { out.errors.push(`kat: ${e.message}`); }
  // Kat works her prepared queue under her own standing authority (Ed 12/2: "I do not want to approve routine accounting
  // entries individually"): routine posts and is read back, the unsupported go to Amanda's review, and only what genuinely
  // needs Ed goes to him as ONE request. Interest posts through the interest review under Kat's standing authority. Bounded; inside this sweep's lease.
  try { out.kat_queue = await (deps.katQueue || require('../accounting/kat_queue')).workQueue(supabase, { limit: 40 }); } catch (e) { out.errors.push(`kat queue: ${e.message}`); }
  // Owner instructions waiting for their teammate (Ed's words recorded; the teammate's own code carries them out).
  try { out.owner_instructions = await require('./owner_instructions').runPending(supabase); } catch (e) { out.errors.push(`owner instructions: ${e.message}`); }
  // Kat's bank-statement intake (Ed 12/3): any statement delivery to kat@ whose intake did not finish (ingest missed it,
  // a failure, a restart) is run now through her own intake, bounded; idempotent and under its per-message lease.
  try { out.statement_intake = await (deps.statementIntake || require('../banking/statement_intake')).pending(supabase, { limit: 5 }); } catch (e) { out.errors.push(`statement intake: ${e.message}`); }
  // Every homeowner payment record (Ed 12/4): payment reports left unprocessed, missing iRemit / Vantaca Pay reports and
  // missing or stale bank statements each open ONE item for Kat (lib/team/payment_intake_watch); cleared ones are resolved.
  try { out.payment_intake = await (deps.paymentIntake || require('./payment_intake_watch')).watch(supabase, { now }); } catch (e) { out.errors.push(`payment intake: ${e.message}`); }
  // The bank payment-account crosswalk (Ed 12/4): Kat confirms proposed mappings where the records agree and holds the
  // conflicts; Amanda gets one review item per association for the held ones (lib/banking/remittance_accounts). Bounded.
  try { out.remittance_accounts = await (deps.remittanceAccounts || require('../banking/remittance_accounts')).sweep(supabase, { now }); } catch (e) { out.errors.push(`remittance accounts: ${e.message}`); }
  // Kat's portfolio interest review, at most once a business day (Ed 12/2): runs, blockers worked, the report refreshed.
  try { out.interest_review = await require('../accounting/interest_review').runIfDue(supabase, { now }); } catch (e) { out.errors.push(`interest review: ${e.message}`); }
  // Amanda MANAGES (Ed 2026-12-03): a stalled assignment or a held reply is re-run through its owner's engine and send
  // gate ONCE per state (fingerprinted; unchanged work is skipped). A re-run that fails is escalated as her own item.
  try {
    out.intervention = await (deps.amandaManage || require('./amanda_manage')).intervene(supabase, { rows, oneBusinessDayAgo: back.toISOString(), now, limit: 24, budgetMs: 30 * 60000 });
    const R0 = require('../amanda/request');
    for (const x of (out.intervention.results || []).filter((y) => y.action === 'escalate')) {
      await ((deps.attachOrOpen) || R0.attachOrOpen)(supabase, { subjectKey: `oversight:rerun_failed:${x.objective_id}`, community: null, domain: 'ops', title: short(`Re-run did not finish: ${x.objective_id.slice(0, 8)}`, 200),
        nextAction: short(`Amanda: the owner's engine was re-run and it did not complete (${x.reason || 'unknown'}). Decide it, unblock it, or name the missing tool.`, 500), ownerPersona: 'amanda', accountablePersona: 'amanda', wakeReason: 'agent_followup', priority: 'high',
        refs: { kind: 'oversight', condition: 'rerun_failed', objective_id: x.objective_id, detail: short(x.reason || '', 1000) } });
    }
  } catch (e) { out.errors.push(`intervention: ${e.message}`); }
  // Website inquiries (Ed 2026-12-05): the assigned teammate stays responsible until an inquiry is resolved; one
  // unanswered past a business day is raised here (lib/team/website_inquiry_watch). Missed objectives are opened and
  // answered ones are closed on evidence.
  try {
    const wi = await (deps.websiteInquiries || require('./website_inquiry_watch')).reconcile(supabase, { now, oneBusinessDayAgo: back.toISOString() });
    out.website_inquiries = { opened: wi.opened, answered: wi.answered, closed_with_reason: wi.closed_with_reason, open: wi.open, unanswered: wi.conditions.length, errors: wi.errors.slice(0, 10) };
    conds.push(...wi.conditions);
  } catch (e) { out.errors.push(`website inquiries: ${e.message}`); }
  // Raise each condition once.
  const R = require('../amanda/request');
  const fresh = [];
  for (const c of conds.slice(0, 80)) {
    out.conditions++;
    const t = await ((deps.attachOrOpen) || R.attachOrOpen)(supabase, { subjectKey: `oversight:${c.cond}:${c.key}`, community: c.o.community_id ? { id: c.o.community_id } : null, domain: 'ops',
      title: short(`${c.cond.replace(/_/g, ' ')}: ${c.o.owner_persona} — ${c.o.title}`, 200), nextAction: short(`Amanda: ${c.detail}. Get it moving with ${c.o.owner_persona}, or decide it.`, 500), ownerPersona: 'amanda', accountablePersona: 'amanda', wakeReason: 'agent_followup', priority: c.cond === 'no_due_date' ? 'normal' : 'high',
      refs: { kind: 'oversight', condition: c.cond, objective_id: c.o.id, teammate: c.o.owner_persona, detail: short(c.detail, 1000) } });
    if (t.obj && t.obj.created) { fresh.push(c); if (!c.fix) await supabase.from('objectives').update({ next_action_due: BD.addBusinessDays(nowIso, 1) }).eq('id', t.obj.id); }
  }
  out.raised = fresh.length;
  // Ed is involved only for a decision that is his (Ed 2026-12-02), ONE item at a time, never a digest: a stall is
  // Amanda's to move with the teammate (the monitor objective above). Only an overdue request that waits on a real
  // owner authorization goes to him, the oldest first, and only when no earlier escalation is still open.
  const pick = ownerEscalation(fresh, { authorizationExists: (id) => known.has(id) });
  if (pick && send) {
    try {
      const open = await must(supabase.from('objectives').select('id').like('subject_key', 'oversight:%').in('status', OPEN).not('subject_refs->>escalated_to_ed_at', 'is', null).limit(1), 'open escalation');
      if (open.length) out.escalation_waiting = open[0].id;
      else {
        const authId = pick.o.subject_refs.request.records.authorization_id;
        const a = (await must(supabase.from('owner_authorizations').select('id, subject, status').eq('id', authId).limit(1), 'authorization'))[0];
        // Never an interest item (Ed 12/2: interest is automated; no interest email to him of any kind).
        if (a && a.status === 'requested' && !require('./owner_email_guard').isInterest({ subject: a.subject })) {
          await send({ subject: `Re: ${a.subject}`, text: `Ed,

${short(pick.o.title, 160)} is waiting only on your decision on ${a.subject}. Reply "approved" to that email to authorize it, or tell me what to change; nothing posts until then.

Amanda` });
          const mon = await must(supabase.from('objectives').select('id, subject_refs').eq('subject_key', `oversight:${pick.cond}:${pick.key}`).limit(1), 'monitor');
          if (mon[0]) await supabase.from('objectives').update({ subject_refs: { ...(mon[0].subject_refs || {}), escalated_to_ed_at: new Date().toISOString(), authorization_id: authId } }).eq('id', mon[0].id);
          out.escalated = pick.o.id;
        }
      }
    } catch (e) { out.errors.push(`escalation: ${e.message}`); }
  }
  return out;
}

/** PURE: the ONE fresh condition that needs Ed (an overdue request waiting on a real owner authorization), oldest first. */
function ownerEscalation(fresh, { authorizationExists = () => false } = {}) {
  const c = (fresh || []).filter((x) => x.cond === 'overdue' && x.o && x.o.subject_refs && x.o.subject_refs.request && x.o.subject_refs.request.state === 'awaiting_authorization'
    && x.o.subject_refs.request.records && x.o.subject_refs.request.records.authorization_id && authorizationExists(x.o.subject_refs.request.records.authorization_id));
  return c.sort((a, b) => String(a.o.created_at).localeCompare(String(b.o.created_at)))[0] || null;
}

module.exports = { conditionsOf, sweep, ownerEscalation, SKIP_KEYS };
