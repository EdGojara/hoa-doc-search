// ============================================================================
// lib/team/owner_instructions.js  (Ed 2026-12-02: work Ed instructed, carried out by the teammate it belongs to)
// ----------------------------------------------------------------------------
// An owner instruction is recorded as an objective (subject_key owner_instruction:<action>:<target>, owner the
// teammate, accountable Amanda, subject_refs { kind: 'owner_instruction', action, target_id, instruction (Ed's
// words, verbatim), state }). The teammate's own code carries it out, under its own provenance, never Claude Code:
//   charge_correction            Kat's one correction in a charge request's thread (kat_charge_requests.correction)
//   portfolio_interest_review    Kat's portfolio interest review (lib/accounting/interest_review)
// Picked up by Amanda's oversight sweep (builder_arc_deadlines, 640 lease) and once after a start: ONE indexed read,
// nothing done when nothing is pending; single runner through its own lease.
// ============================================================================
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const must = async (q, w) => { const { data, error } = await q; if (error) throw new Error(`${w}: ${error.message}`); return data; };

const ACTIONS = {
  async charge_correction(supabase, ins) { return require('./kat_charge_requests').correction(supabase, ins.target_id, { instruction: ins.instruction }); },
  async portfolio_interest_review(supabase) {
    const IR = require('../accounting/interest_review');
    const r = await IR.runReview(supabase, { fiscal_year: 2027 });
    const cutoffs = await IR.confirmCutoffs(supabase, { fiscal_year: 2027, report: r.report });
    return { ok: true, objective_id: r.objective_id, associations: r.report.associations.map((a) => ({ code: a.code, status: a.status || 'reviewed', authorization_id: a.authorization_id || null, catch_up: a.catch_up && a.catch_up.run_id, runs: (a.runs || []).map((x) => x.run_id) })), cutoffs };
  },
};

async function runPending(supabase, { limit = 5 } = {}) {
  const rows = await must(supabase.from('objectives').select('id, subject_refs').like('subject_key', 'owner_instruction:%').in('status', ['open', 'waiting_human']).order('created_at', { ascending: true }).limit(limit), 'owner instructions');
  const pending = rows.filter((o) => o.subject_refs && o.subject_refs.kind === 'owner_instruction' && o.subject_refs.state === 'pending' && ACTIONS[o.subject_refs.action]);
  if (!pending.length) return { pending: 0 };
  const holder = `owner_instructions:${process.pid}:${require('crypto').randomUUID()}`;
  const lease = await supabase.rpc('scheduler_try_lease', { p_job: 'owner_instructions', p_holder: holder, p_ttl_seconds: 1800 });
  if (lease.error || lease.data !== true) return { pending: pending.length, skipped: 'another runner holds the lease' };
  const out = [];
  try {
    for (const o of pending) {
      const ins = o.subject_refs;
      // Claimed before it runs (compare-and-set on the state): never twice.
      const claim = await supabase.from('objectives').update({ subject_refs: { ...ins, state: 'running', started_at: new Date().toISOString() } }).eq('id', o.id).eq('subject_refs->>state', 'pending').select('id');
      if (claim.error || !(claim.data || []).length) continue;
      let result;
      try { result = await ACTIONS[ins.action](supabase, ins); } catch (e) { result = { ok: false, error: short(e.message, 500) }; }
      const now = new Date().toISOString();
      const done = result && result.ok !== false;
      await supabase.from('objectives').update({ subject_refs: { ...ins, state: done ? 'done' : 'failed', finished_at: now, result }, status: done ? 'resolved' : 'open', ...(done ? { closed_at: now, closed_reason: short(`done: ${ins.action}`, 200), next_action: null, next_action_due: null } : { next_action: short(`retry: ${result && result.error}`, 300) }), updated_at: now }).eq('id', o.id);
      await supabase.from('objective_events').insert({ objective_id: o.id, actor: ins.persona || 'kat', kind: 'status_change', summary: short(`${ins.action} ${done ? 'done' : 'failed'}: ${JSON.stringify(result)}`, 2000) });
      out.push({ id: o.id, action: ins.action, done, result });
    }
  } finally { try { await supabase.rpc('scheduler_release_lease', { p_job: 'owner_instructions', p_holder: holder }); } catch (_) { /* expires */ } }
  return { pending: pending.length, ran: out };
}

/** Once after a start: one read; nothing when nothing is pending. */
function startPending(supabase) {
  const t = setTimeout(() => { runPending(supabase).then((r) => { if (r.ran) console.log('[owner_instructions] after start', JSON.stringify(r.ran.map((x) => ({ id: x.id, action: x.action, done: x.done })))); }).catch((e) => console.warn('[owner_instructions] failed:', e.message)); }, 30000);
  if (t.unref) t.unref();
}

module.exports = { ACTIONS, runPending, startPending };
