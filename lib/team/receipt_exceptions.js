// ============================================================================
// lib/team/receipt_exceptions.js  (Ed 2026-11-28: Kat owns every Check Receipts exception)
// ----------------------------------------------------------------------------
// Ed: "Kat should be responsible for resolving software exceptions, not simply forwarding
// them to Martha. Amanda should be monitoring these failures and ensuring they are resolved
// without my intervention."
//
// A Check Receipts receipt in `exception` (or still `scanned` past 1 business day) is Kat's
// work, the way an accounting manager owns the unapplied-cash list:
//
//   resolve   the same reconciliation the engine uses (lib/payments/check_receipts
//             reconcileReceipt): the raw reading re-weighed against the request that came
//             with the check and the records; a supported lot is confirmed through confirmMatch
//             with the evidence as the note. Nothing is recorded to the ledger or the GL here.
//   own       what she cannot resolve stays an objective she owns (subject_refs.kind
//             'receipt_exception', accountable Amanda), with its cause: a true conflict only the
//             sender can settle (asked once, as one specific question, by the request flow), a
//             document problem (amounts disagree, unsigned check, payable elsewhere), a duplicate,
//             or a software failure (a tool failed: Kat's to fix, never a question for staff).
//   oversee   anything not resolved within 1 business day is flagged to Amanda (an objective
//             note, her briefing and team status). Ed is never notified for these.
//
// EVENT + EXISTING SWEEP, never a new timer: the engine opens / resolves an exception when its
// work touches a receipt (lib/team/inbox_answer); sweep() runs inside the existing business-day
// oversight job (scheduler builder_arc_deadlines), beside the waiting-on-sender follow-ups.
// ============================================================================
const BD = require('./business_days');

const KAT = 'kat';
const ACTOR = 'Kat Reed (AI accounting manager), receipt exception review';
const OPEN = ['open', 'waiting_resident', 'waiting_third_party', 'waiting_human'];
const MAX_SWEEP = 100;
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const keyOf = (receiptId) => `receipt_exception:${receiptId}`;

/** PURE: the cause of a receipt exception, from its reason and findings. */
function causeOf(rc) {
  const r = String((rc && rc.exception_reason) || '');
  const x = (rc && rc.extracted) || {};
  if (rc && rc.status === 'scanned') return 'not_matched_yet';
  if (x.conflict || /^Conflict:/i.test(r)) return 'conflict';
  if ((rc.duplicate_findings || []).some((d) => d.severity === 'blocking') || /already (?:scanned|receipt)/i.test(r)) return 'duplicate';
  if (/disagree|unsigned|payable to|does not look like a check|No amount|No check number|post-dated/i.test(r)) return 'document';
  if (/Ambiguous/i.test(r)) return 'ambiguous';
  if (/no current owner account|Resolve ownership/i.test(r)) return 'ownership';
  if (/No matching|corroborat|Choose the account|request alone/i.test(r)) return 'no_match';
  return 'other';
}

/** PURE: business days from `from` to `now` (whole days, Central business calendar). */
function businessDaysSince(from, now = Date.now()) {
  if (!from) return 0;
  let k = 0; const d = new Date(from); const end = new Date(now).getTime();
  while (d.getTime() + 864e5 <= end) { d.setTime(d.getTime() + 864e5); if (BD.isBusinessDay(d)) k++; }
  return k;
}

async function event(supabase, objectiveId, actor, kind, summary) {
  const { error } = await supabase.from('objective_events').insert({ objective_id: objectiveId, actor, kind, summary: short(summary, 2000) });
  if (error) console.warn('[receipt_exceptions] event failed', JSON.stringify({ objective_id: objectiveId, error: error.message }));
}

/**
 * Open (or keep) Kat's objective for a receipt exception or a Check Receipts software failure.
 * receipt: the receipt row (or null for a failure before a receipt existed); key: a stable subject key
 * for a failure with no receipt (e.g. the source message). -> { objective_id, created } | { error }
 */
async function openException(supabase, { receipt = null, cause, detail, key = null, sourceMessageId = null } = {}) {
  const R = require('../amanda/request');
  const subjectKey = receipt ? keyOf(receipt.id) : `receipt_exception:${key || sourceMessageId || 'unknown'}`;
  const what = receipt ? `check #${receipt.check_number || '?'}${receipt.amount_cents ? ` for $${(Number(receipt.amount_cents) / 100).toFixed(2)}` : ''}` : 'a check from a staff request';
  const next = cause === 'tool_failure'
    ? `Kat to fix the Check Receipts failure and re-run the step (nothing is asked of staff): ${short(detail, 300)}`
    : cause === 'conflict'
      ? `Kat: the evidence conflicts; the one question is with the sender. ${short(detail, 300)}`
      : `Kat to resolve from the evidence (records, email and thread, document) and confirm the match: ${short(detail, 300)}`;
  const t = await R.attachOrOpen(supabase, { subjectKey, community: receipt && receipt.community_id ? { id: receipt.community_id } : null, domain: 'accounting',
    title: `Receipt exception (${cause}): ${what}`, nextAction: next, ownerPersona: KAT, accountablePersona: 'amanda', wakeReason: 'human_request',
    refs: { kind: 'receipt_exception', receipt_id: receipt ? receipt.id : null, cause, detail: short(detail, 500), source_message_id: sourceMessageId || null, opened_at: new Date().toISOString() } });
  if (!t.obj) return { error: t.reason || 'not opened' };
  if (!t.obj.created) await event(supabase, t.obj.id, KAT, 'note', `Still open (${cause}): ${short(detail, 400)}`);
  return { objective_id: t.obj.id, created: !!t.obj.created };
}

/** Close Kat's objective for a receipt once the receipt is matched (or resolved elsewhere). */
async function closeException(supabase, receiptId, summary) {
  const { data, error } = await supabase.from('objectives').select('id, status').eq('subject_key', keyOf(receiptId)).in('status', OPEN).limit(1);
  if (error) { console.warn('[receipt_exceptions] close lookup failed', error.message); return { closed: false, error: error.message }; }
  const o = (data || [])[0];
  if (!o) return { closed: false };
  const now = new Date().toISOString();
  const up = await supabase.from('objectives').update({ status: 'resolved', closed_at: now, closed_reason: short(summary, 500), last_activity_at: now, updated_at: now }).eq('id', o.id).in('status', OPEN).select('id');
  if (up.error) return { closed: false, error: up.error.message };
  await event(supabase, o.id, KAT, 'closed', `Resolved: ${short(summary, 600)}`);
  return { closed: true, objective_id: o.id };
}

/**
 * Resolve one receipt exception the way an accounting manager would. Never throws.
 * -> { receipt_id, outcome: 'resolved'|'conflict'|'open', cause, question?, objective_id? }
 */
async function resolveOne(supabase, rc, { deps = {} } = {}) {
  const CR = require('../payments/check_receipts');
  let rec;
  try { rec = await (deps.reconcile || CR.reconcileReceipt)(supabase, rc.id, { context: (rc.extracted && rc.extracted.request_context) || null, actor: ACTOR }); }
  catch (e) {
    const o = await openException(supabase, { receipt: rc, cause: 'tool_failure', detail: `reconciling the receipt failed: ${e.message}` });
    return { receipt_id: rc.id, outcome: 'open', cause: 'tool_failure', objective_id: o.objective_id || null };
  }
  if (rec.status === 'matched') {
    await closeException(supabase, rc.id, `matched to the owner account from the evidence${rec.reconciliation ? ` (${rec.reconciliation.note})` : ''}`);
    return { receipt_id: rc.id, outcome: 'resolved', cause: causeOf(rc) };
  }
  if (['recorded', 'deposited', 'reconciled', 'returned', 'voided'].includes(rec.status)) {
    await closeException(supabase, rc.id, `the receipt is ${rec.status}`);
    return { receipt_id: rc.id, outcome: 'resolved', cause: causeOf(rc) };
  }
  const now = (rec.receipt && { ...rc, ...rec.receipt, exception_reason: rec.reason || (rec.receipt && rec.receipt.exception_reason) || rc.exception_reason }) || rc;
  const cause = rec.status === 'conflict' ? 'conflict' : rec.status === 'held' ? 'document' : causeOf(now);
  const o = await openException(supabase, { receipt: now, cause, detail: rec.reason || now.exception_reason || 'not matched' });
  return { receipt_id: rc.id, outcome: rec.status === 'conflict' ? 'conflict' : 'open', cause, question: rec.question || undefined, objective_id: o.objective_id || null };
}

/** The cutoff for "stuck in scanned": 1 business day before now. */
function oneBusinessDayAgo(now) {
  const d = new Date(now);
  let k = 0;
  while (k < 1) { d.setTime(d.getTime() - 864e5); if (BD.isBusinessDay(d)) k++; }
  return d.toISOString();
}

/**
 * The sweep (inside the existing business-day oversight job): every receipt in exception, and every one
 * still `scanned` past 1 business day, gets the same resolution; anything open past 1 business day is
 * flagged to Amanda once. Bounded; never throws. deps: { reconcile }.
 */
async function sweep(supabase, { now = new Date(), deps = {} } = {}) {
  const out = { checked: 0, resolved: 0, open: 0, conflicts: 0, flagged: 0, errors: [] };
  try {
    const sel = 'id, community_id, status, check_number, amount_cents, exception_reason, extracted, duplicate_findings, created_at';
    const ex = await supabase.from('homeowner_check_receipts').select(sel).eq('status', 'exception').order('created_at', { ascending: true }).limit(MAX_SWEEP);
    if (ex.error) throw new Error(`exceptions: ${ex.error.message}`);
    const sc = await supabase.from('homeowner_check_receipts').select(sel).eq('status', 'scanned').lte('created_at', oneBusinessDayAgo(now)).order('created_at', { ascending: true }).limit(MAX_SWEEP);
    if (sc.error) throw new Error(`scanned: ${sc.error.message}`);
    for (const rc of [...(ex.data || []), ...(sc.data || [])].slice(0, MAX_SWEEP)) {
      out.checked++;
      const r = await resolveOne(supabase, rc, { deps });
      if (r.outcome === 'resolved') { out.resolved++; continue; }
      out.open++; if (r.outcome === 'conflict') out.conflicts++;
      if (r.objective_id && businessDaysSince(rc.created_at, now.getTime()) >= 1) { if (await flagAmanda(supabase, r.objective_id, rc, r)) out.flagged++; }
    }
  } catch (e) { out.errors.push(e.message); console.warn('[receipt_exceptions] sweep failed', e.message); }
  return out;
}

/** Flag an unresolved exception to Amanda once (compare-and-set on subject_refs.amanda_flagged_at). Ed is not notified. */
async function flagAmanda(supabase, objectiveId, rc, r) {
  const { data, error } = await supabase.from('objectives').select('id, subject_refs').eq('id', objectiveId).maybeSingle();
  if (error || !data) return false;
  const refs = data.subject_refs || {};
  if (refs.amanda_flagged_at) return false;
  const at = new Date().toISOString();
  const up = await supabase.from('objectives').update({ subject_refs: { ...refs, amanda_flagged_at: at }, wake_reason: 'human_request', last_activity_at: at }).eq('id', objectiveId).select('id');
  if (up.error) return false;
  await event(supabase, objectiveId, 'amanda', 'escalated', `Flagged to Amanda: Kat has not resolved this receipt exception within 1 business day (${r.cause}): ${short(rc.exception_reason || r.question || '', 300)}. Amanda is overseeing it; Ed is not involved.`);
  return true;
}

/**
 * For Amanda's briefing and team status: open receipt exceptions by age and cause. -> { ok, open:[...], by_cause, flagged }
 */
async function exceptionStatus(supabase, { now = Date.now() } = {}) {
  const sel = 'id, community_id, status, check_number, amount_cents, exception_reason, extracted, duplicate_findings, created_at';
  const ex = await supabase.from('homeowner_check_receipts').select(sel).in('status', ['exception', 'scanned']).order('created_at', { ascending: true }).limit(200);
  if (ex.error) return { ok: false, error: ex.error.message };
  const objs = await supabase.from('objectives').select('id, subject_key, subject_refs, status').like('subject_key', 'receipt_exception:%').in('status', OPEN).limit(500);
  const byKey = Object.fromEntries(((objs && objs.data) || []).map((o) => [o.subject_key, o]));
  const rows = (ex.data || []).filter((rc) => rc.status === 'exception' || businessDaysSince(rc.created_at, now) >= 1).map((rc) => {
    const o = byKey[keyOf(rc.id)];
    return { receipt_id: rc.id, check_number: rc.check_number, amount: rc.amount_cents != null ? Number(rc.amount_cents) / 100 : null, cause: (o && o.subject_refs && o.subject_refs.cause) || causeOf(rc), age_business_days: businessDaysSince(rc.created_at, now),
      reason: short(rc.exception_reason, 200), objective_id: o ? o.id : null, amanda_flagged: !!(o && o.subject_refs && o.subject_refs.amanda_flagged_at) };
  }).sort((a, b) => b.age_business_days - a.age_business_days);
  const failures = ((objs && objs.data) || []).filter((o) => o.subject_refs && o.subject_refs.cause === 'tool_failure' && !o.subject_refs.receipt_id).map((o) => ({ objective_id: o.id, cause: 'tool_failure', reason: short(o.subject_refs.detail, 200) }));
  const by_cause = {};
  for (const r of [...rows, ...failures]) by_cause[r.cause] = (by_cause[r.cause] || 0) + 1;
  return { ok: true, open: rows, software_failures: failures, by_cause, flagged: rows.filter((r) => r.amanda_flagged).length };
}

/** PURE: the receipt-exception block of Amanda's briefing ('' when none). */
function exceptionBriefing(st) {
  if (!st || !st.ok || (!(st.open || []).length && !(st.software_failures || []).length)) return '';
  const lines = (st.open || []).slice(0, 12).map((r) => `- check #${r.check_number || '?'}${r.amount != null ? ` $${r.amount.toFixed(2)}` : ''}: ${r.cause}, ${r.age_business_days} business day(s)${r.amanda_flagged ? ' (FLAGGED to you)' : ''}: ${r.reason}`);
  for (const f of (st.software_failures || []).slice(0, 6)) lines.push(`- software failure (Kat fixing): ${f.reason}`);
  return `CHECK RECEIPT EXCEPTIONS (Kat owns them; flagged to you after 1 business day; Ed is not involved):\n${lines.join('\n')}`;
}

module.exports = { causeOf, businessDaysSince, openException, closeException, resolveOne, sweep, exceptionStatus, exceptionBriefing, oneBusinessDayAgo, keyOf };
