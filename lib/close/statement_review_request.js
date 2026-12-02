// ============================================================================
// lib/close/statement_review_request.js  (Ed 2026-12-02: the review runs on demand only)
// ----------------------------------------------------------------------------
// Ed: "Remove the recurring scheduled financial statement review entirely. I want it triggered on demand when Amanda
// or I request it, or when we explicitly initiate a month-end close. The review should be limited to the requested
// association and accounting period ... Even an on-demand review must not be capable of overloading production."
//
// requestReview() is the one entry point. It runs Kat's month-end checklist WITH the financial statement review for
// ONE association and ONE monthly period:
//   * the request names exactly one community id and one period id (a list, a comma or "all" is refused);
//   * the period belongs to that community, is monthly, on or after the GL cutover, and not closed;
//   * one review at a time platform-wide: the lease 'financial_statement_review' (migration 640). Without 640 the
//     review is refused: there is no other platform-wide guarantee;
//   * the read is bounded (lib/close/statement_review ReadBudget): indexed, community- and date-filtered queries,
//     page caps, a per-request deadline, total row and time budgets. Over budget, the run ABORTS with a clear message
//     and nothing is recorded or prepared (the close run is recorded only after the whole read succeeds).
// Who may ask: the owner (API, Command Center) or Amanda (her tool passes requested_by 'Amanda'), or an explicit
// month-end close start. Kat performs the review (provenance teammate_independent); the requester is recorded.
// ============================================================================
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LEASE = 'financial_statement_review';
const LEASE_SECONDS = 300;
const KAT_ACTOR = { name: 'Kat Reed (AI accounting manager)', user_id: null, role: 'staff' };
// claude_code_on_owner_instruction:<the owner's quoted instruction>: Claude Code relays an explicit owner instruction (Ed 12/2). Kat still
// performs the review (teammate_independent); the requester and the quoted instruction are recorded on her runs.
const ALLOWED = /^(owner:|amanda$|close_start:|claude_code_on_owner_instruction:.{12,})/i;

const refuse = (code, message) => Object.assign(new Error(message), { code, refusal: true });

function validate({ community_id, period_id, requested_by }) {
  if (Array.isArray(community_id) || Array.isArray(period_id)) throw refuse('one_association_one_period', 'A financial statement review covers one association and one accounting period. Request each separately.');
  if (typeof community_id !== 'string' || !UUID.test(community_id)) throw refuse('one_association_one_period', 'Name exactly one association (its id) for the review.');
  if (typeof period_id !== 'string' || !UUID.test(period_id)) throw refuse('one_association_one_period', 'Name exactly one accounting period (its id) for the review.');
  if (!ALLOWED.test(String(requested_by || ''))) throw refuse('not_authorized', 'The review is run on request by the owner or Amanda, or when a month-end close is explicitly started.');
}

async function requestReview(supabase, { community_id, period_id, requested_by, holder = null, limits = {} } = {}) {
  validate({ community_id, period_id, requested_by });
  const { data: per, error } = await supabase.from('accounting_periods').select('id, community_id, period_type, period_start, period_end, status').eq('id', period_id).eq('community_id', community_id).maybeSingle();
  if (error) throw new Error(`accounting_periods: ${error.message}`);
  if (!per) throw refuse('one_association_one_period', 'That period does not belong to that association.');
  if ((per.period_type || 'monthly') !== 'monthly') throw refuse('not_monthly', 'The review runs on a monthly period.');
  if (['closed', 'locked'].includes(per.status)) throw refuse('period_closed', 'That month is closed; reopen it before reviewing it again.');
  const who = holder || `${require('os').hostname()}:${process.pid}:${Date.now().toString(36)}`;
  const lease = await supabase.rpc('scheduler_try_lease', { p_job: LEASE, p_holder: who, p_ttl_seconds: LEASE_SECONDS });
  if (lease.error) {
    if (/scheduler_try_lease|schema cache|does not exist|PGRST202/i.test(`${lease.error.message} ${lease.error.code}`)) throw refuse('single_runner_unavailable', 'The financial statement review needs its one-at-a-time control (migration 640), which is not applied yet. It will not run without it.');
    throw new Error(`review lease: ${lease.error.message}`);
  }
  if (lease.data !== true) throw refuse('review_in_progress', 'Another financial statement review is running. Request this one again when it finishes (a few minutes).');
  try {
    const by = { provenance: 'teammate_independent', executor: `kat_review_on_request:${String(requested_by).slice(0, 160)}` };
    return await require('./service').runChecklist(supabase, community_id, period_id, { ...KAT_ACTOR, name: `${KAT_ACTOR.name}, financial statement review requested by ${String(requested_by).replace(/^owner:|^close_start:/i, '').replace(/^claude_code_on_owner_instruction:/i, 'Claude Code on owner instruction: ')}` },
      { statementReview: true, by, limits });
  } finally {
    try { await supabase.rpc('scheduler_release_lease', { p_job: LEASE, p_holder: who }); } catch (_) { /* the lease expires */ }
  }
}

module.exports = { requestReview, validate, LEASE, LEASE_SECONDS };
