// ============================================================================
// lib/home_sales/owner_of_record.js  (Ed 2026-12-01)
// ----------------------------------------------------------------------------
// Owner-of-record corrections (migrations 626 / 630 / 635): the owner's approval, and the execution
// that follows it with no further step from anyone.
//
// Ed: "Once I approve, the system should execute the approved transactions without further
// administrative involvement from me." So:
//   * in the app (Ownership Review, signed-in owner): approveInApp records the owner's in-app
//     authorization of exactly the request shown (its fingerprint) and executes it at once;
//   * in verified chat: scripts/record_owner_chat_authorization.js records the owner_chat
//     authorization and executes it at once (the adapter in lib/authorization/actions.js).
// Execution is ALWAYS the database apply function (owner_of_record_correction_apply or
// owner_of_record_correction_set_apply) with Reese as executor. Every refusal stays in the database:
// only the owner's in_app / owner_chat authorization of exactly this correction or set, not expired,
// not used, records unchanged since approval; all members or none; re-runs are no-ops. A refusal is
// recorded as execution_failed and reported, never retried around.
//
// Requests are created with requestApproval (one correction or one set per request). Proposals are
// created by the 626/630/635 functions, whose provenance argument says who prepared them.
// ============================================================================

const SCOPE = 'owner_of_record_corrections';
const EXECUTOR = 'ai-team:reese';
const ACTION = 'owner_of_record_correction';
// The approval card shows at most this many owner-ledger rows per lot (a capped read on page load).
const LEDGER_ROWS_SHOWN = 200;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function must(q, what) {
  const { data, error } = await q;
  if (error) throw new Error(`${what}: ${error.message}`);
  return data;
}
function rpcOf(supabase) {
  return async (name, args) => { const { data, error } = await supabase.rpc(name, args); if (error) throw Object.assign(new Error(error.message), { code: 'refused', rpc: name }); return data; };
}

/** The item of a request: { kind: 'set'|'correction', id, fingerprint }. Throws on a malformed request. */
function targetOf(authorization) {
  const items = (authorization && authorization.items) || [];
  if (!authorization || authorization.scope !== SCOPE || items.length !== 1) throw Object.assign(new Error('not an owner-of-record correction request'), { code: 'bad_request' });
  const it = items[0];
  if (it.set_id && UUID.test(it.set_id)) return { kind: 'set', id: it.set_id, fingerprint: it.fingerprint, item: it };
  if (it.correction_id && UUID.test(it.correction_id)) return { kind: 'correction', id: it.correction_id, fingerprint: it.fingerprint, item: it };
  throw Object.assign(new Error('the request names no correction or set'), { code: 'bad_request' });
}

/** Put one proposed correction, or one proposed set, to the owner. Returns { id, code, subject, items }. */
async function requestApproval(supabase, { correctionId = null, setId = null, requestedBy = EXECUTOR, hours = 168, label = '' } = {}) {
  if (!!correctionId === !!setId) throw Object.assign(new Error('name exactly one correction or one set'), { code: 'bad_id' });
  const id = correctionId || setId;
  if (!UUID.test(String(id))) throw Object.assign(new Error('not an id'), { code: 'bad_id' });
  const code = require('crypto').randomBytes(4).toString('hex').toUpperCase();
  const subject = `Owner authorization ${code}: owner-of-record correction${setId ? ' set' : ''}${label ? `, ${label}` : ''}`;
  const rpc = rpcOf(supabase);
  const out = setId
    ? await rpc('owner_authorization_request_owner_of_record_correction_set', { p_set: setId, p_subject: subject, p_owner_email: require('../auth/owner_email').OWNER_EMAIL, p_requested_by: requestedBy, p_hours: hours })
    : await rpc('owner_authorization_request_owner_of_record_correction', { p_correction: correctionId, p_subject: subject, p_owner_email: require('../auth/owner_email').OWNER_EMAIL, p_requested_by: requestedBy, p_hours: hours });
  return { id: out.id, code, subject, items: out.items };
}

/**
 * Execute an AUTHORIZED request (in_app or owner_chat). The database apply function does the work and
 * every check; this records the owner's authorization event first and a failure afterwards. Never throws
 * for a refusal: returns { ok:false, error }.
 */
async function executeAuthorized(ctx, authorization, deps = {}) {
  const supabase = ctx.supabase;
  const E = deps.events || require('../authorization/events');
  const P = require('../authorization/policy');
  const rpc = ctx.rpc || rpcOf(supabase);
  if (!authorization || authorization.status !== 'authorized') throw Object.assign(new Error('the owner has not authorized this request'), { code: 'approval_required' });
  const t = targetOf(authorization);
  const channel = (authorization.evidence || {}).channel === 'owner_chat' ? 'owner_chat' : 'in_app';
  const base = { community_id: t.item.community_id || null, authority_kind: channel === 'in_app' ? 'in_app' : 'request', authorization_id: authorization.id, action_type: ACTION,
    target_id: t.id, fingerprint: t.fingerprint || null, channel, requested_by: authorization.requested_by || null, coordinator: authorization.coordinator || P.COORDINATOR,
    authorized_by_user_id: authorization.authorized_by_user_id || null, authorized_by_email: authorization.authorized_by_email || null };
  // The central executor (lib/authorization/actions) records 'authorized' itself; the in-app path records it here.
  if (!deps.authorizedRecorded) await E.recordEvents(supabase, [{ ...base, event: 'authorized', evidence: { channel, kind: t.kind, request_subject: authorization.subject || null } }]);
  try {
    const result = t.kind === 'set'
      ? await rpc('owner_of_record_correction_set_apply', { p_set: t.id, p_authorization: authorization.id, p_executed_by: EXECUTOR })
      : await rpc('owner_of_record_correction_apply', { p_correction: t.id, p_authorization: authorization.id, p_executed_by: EXECUTOR });
    // The database wrote the 'executed' events (one per applied correction) in the same transaction.
    return { ok: true, kind: t.kind, target_id: t.id, no_op: !!(result && result.no_op), result };
  } catch (e) {
    await E.recordEvents(supabase, [{ ...base, event: 'execution_failed', executed_by: EXECUTOR, result: { ok: false, error: e.message } }]).catch(() => {});
    return { ok: false, kind: t.kind, target_id: t.id, error: e.message };
  }
}

/**
 * The signed-in owner approves one request in the app: exactly what was shown (its fingerprint), then it
 * executes at once. owner = { user_id, email } from the session (never from the body).
 */
async function approveInApp(supabase, { authorizationId, fingerprint, owner }, deps = {}) {
  if (!UUID.test(String(authorizationId || ''))) throw Object.assign(new Error('not a request id'), { code: 'bad_id' });
  if (!owner || !owner.user_id || !owner.email) throw Object.assign(new Error('the signed-in owner is required'), { code: 'approval_required' });
  const a = await must(supabase.from('owner_authorizations').select('*').eq('id', authorizationId).maybeSingle(), 'request');
  if (!a || a.scope !== SCOPE) throw Object.assign(new Error('no such owner-of-record request'), { code: 'not_found' });
  if (a.status !== 'requested') throw Object.assign(new Error(`this request is already ${a.status}`), { code: 'stale' });
  const t = targetOf(a);
  if (String(fingerprint || '') !== String(t.fingerprint || '')) throw Object.assign(new Error('the request changed since it was shown; review it again'), { code: 'stale' });
  const rpc = rpcOf(supabase);
  await rpc('owner_authorization_record_in_app', { p_id: a.id, p_user_id: owner.user_id, p_email: owner.email,
    p_evidence: { channel: 'in_app', source: 'owner_panel', user_id: owner.user_id, surface: 'Ownership Review', fingerprint_shown: t.fingerprint } });
  const auth = await must(supabase.from('owner_authorizations').select('*').eq('id', a.id).single(), 'request after approval');
  return executeAuthorized({ supabase, rpc }, auth, deps);
}

/** What the owner sees: each open request, its lots, who is named before and after, and whether it is still current. */
/** PURE: is the request's proposal still live (every correction it names, and its set, still 'proposed')? */
function isLive(t, corr, ids, set = null) {
  if (t.kind === 'set' && (!set || set.status !== 'proposed')) return false;
  return ids.length > 0 && ids.every((id) => (corr || []).some((c) => c.id === id && c.status === 'proposed'));
}

async function listPending(supabase) {
  const reqs = await must(supabase.from('owner_authorizations').select('id, scope, subject, summary, items, status, requested_at, expires_at, requested_by')
    .eq('scope', SCOPE).eq('status', 'requested').order('requested_at', { ascending: true }).limit(50), 'requests');
  const out = [];
  for (const a of reqs || []) {
    if (Date.parse(a.expires_at) < Date.now()) continue;
    let t; try { t = targetOf(a); } catch (_) { continue; }
    const ids = t.kind === 'set' ? (t.item.members || []).map((m) => m.correction_id) : [t.id];
    const corr = await must(supabase.from('owner_of_record_corrections').select('id, status, property_id, operation, spec, evidence, reason, planned, provenance, proposed_by, proposed_by_name').in('id', ids), 'corrections');
    // ONE request per live proposal (Ed 2026-12-02: "so I don't approve the same correction twice"): a request whose
    // correction or set is no longer 'proposed' (withdrawn, or applied under another request), or whose set has a
    // member that is no longer proposed, can never be applied and is not shown (migration 644 retires it).
    if (!isLive(t, corr, ids, t.kind === 'set' ? await must(supabase.from('owner_of_record_correction_sets').select('id, status').eq('id', t.id).maybeSingle(), 'correction set') : null)) continue;
    const contactIds = new Set();
    for (const c of corr) for (const side of ['before', 'after']) for (const o of ((c.planned || {})[side] || {}).ownerships || []) contactIds.add(o.contact_id);
    const names = new Map((await must(supabase.from('contacts').select('id, full_name').in('id', [...contactIds]), 'contacts')).map((c) => [c.id, c.full_name]));
    // Page load reads only stored request and proposal data (2026-12-02 production incident): no dry run, no
    // fingerprint function, nothing community-wide. Whether the records are still what the owner is shown is
    // re-checked by the database apply function at the moment he approves; a changed lot is refused then.
    const notes = await must(supabase.from('record_provenance_notes').select('subject_id, provenance, note').in('subject_id', [t.id, ...ids]), 'provenance notes');
    const lots = [];
    for (const c of ids.map((id) => corr.find((x) => x.id === id)).filter(Boolean)) {
      const p = c.planned || {};
      // A contact the correction creates exists only in the (rolled-back) plan: its name is in the planned write.
      const planned = new Map((p.writes || []).filter((w) => w.table === 'contacts' && w.op === 'insert').map((w) => [w.id, w.full_name]));
      const nameOf = (cid) => names.get(cid) || (planned.has(cid) ? `${planned.get(cid)} (new contact)` : 'new contact');
      const who = (side) => ((p[side] || {}).ownerships || []).map((o) => ({ name: nameOf(o.contact_id), start_date: o.start_date, end_date: o.end_date }));
      // Whose period each owner period is, before and after (the names on its ownership rows).
      const periodOwners = (side) => { const m = new Map(); for (const o of ((p[side] || {}).ownerships || [])) { if (!o.tenure_id) continue; m.set(o.tenure_id, [...(m.get(o.tenure_id) || []), nameOf(o.contact_id)]); } return m; };
      const ownersBefore = periodOwners('before'); const ownersAfter = periodOwners('after');
      const resolvedAfter = new Map(((p.after || {}).ledger || []).map((l) => [l.id, l.resolved_owner]));
      // Every owner-ledger row on the lot, the ledger of record (committed) and superseded history (Ed 2026-12-01:
      // the approval shows every row, and whose balance it is before and after).
      const rows = await must(supabase.from('homeowner_transactions').select('id, transaction_date, amount_cents, description, tenure_id, source_batch_id')
        .eq('property_id', c.property_id).order('transaction_date', { ascending: true }).order('id', { ascending: true }).limit(LEDGER_ROWS_SHOWN + 1), 'lot ledger rows');
      const bids = [...new Set((rows || []).map((r) => r.source_batch_id))];
      const batches = new Map(bids.length ? (await must(supabase.from('transaction_upload_batches').select('id, status, period_label').in('id', bids), 'ledger batches')).map((b) => [b.id, b]) : []);
      const truncated = (rows || []).length > LEDGER_ROWS_SHOWN;
      const ledger = (rows || []).slice(0, LEDGER_ROWS_SHOWN).map((r) => { const b = batches.get(r.source_batch_id) || {}; const inLedger = b.status === 'committed';
        const after = inLedger ? resolvedAfter.get(r.id) || r.tenure_id : null;
        return { id: r.id, date: r.transaction_date, amount_cents: Number(r.amount_cents), description: r.description, in_ledger: inLedger,
          batch: `${b.status || 'unknown'}: ${b.period_label || ''}`.trim(), owner_after: inLedger ? (ownersAfter.get(after) || []).join(' and ') || null : null };
      });
      const byOwner = (bal, owners) => Object.entries(bal || {}).map(([tid, cents]) => ({ period: tid, owners: (owners.get(tid) || []).join(' and ') || null, cents: Number(cents) }));
      const addr = ((t.kind === 'set' ? (t.item.members || []).find((m) => m.correction_id === c.id) : t.item) || {}).address || null;
      lots.push({ correction_id: c.id, property_id: c.property_id, address: addr, operation: c.operation, reason: c.reason, evidence: c.evidence, before: who('before'), after: who('after'),
        balances_before: (p.before || {}).balances || {}, balances_after: (p.after || {}).balances || {},
        balance_owners_before: byOwner((p.before || {}).balances, ownersBefore), balance_owners_after: byOwner((p.after || {}).balances, ownersAfter),
        ledger_rows: ((p.before || {}).ledger || []).length, ledger, ledger_truncated: truncated, history_rows: ledger.filter((r) => !r.in_ledger).length,
        restamps: (p.writes || []).filter((w) => w.op === 'restamp').length, provenance: c.provenance || null });
    }
    const current = null;   // not computed on page load; checked at approval
    out.push({ id: a.id, code: (String(a.subject).match(/^Owner authorization ([0-9A-F]{8})/) || [])[1] || null, subject: a.subject, summary: a.summary, kind: t.kind, target_id: t.id,
      fingerprint: t.fingerprint, expires_at: a.expires_at, requested_by: a.requested_by, lots, current, dry_run_error: null,
      provenance_notes: (notes || []).map((n) => ({ subject_id: n.subject_id, provenance: n.provenance, note: n.note })) });
  }
  return out;
}

// Who prepared a proposal (migration 635; lib/provenance mirrors the type). Never defaulted: a caller names it.
const PROVENANCES = new Set(['teammate_independent', 'teammate_with_human_approval', 'claude_code_assisted', 'claude_code_direct']);
/**
 * Propose one correction, or a set (members: [{ property_id, operation, spec, restamp_row_ids?, evidence, reason? }]).
 * `provenance` is REQUIRED for an AI principal and has no default. `via` says where the call comes from:
 * 'cli' (a script, i.e. a Claude Code session or a person at a terminal) may never record a teammate provenance,
 * because a script run is not the production teammate's own work.
 */
async function propose(supabase, { set = false, propertyId, operation, spec, restampRowIds = [], evidence, reason, members, proposedBy, provenance, via }) {
  if (!['server', 'cli'].includes(via)) throw Object.assign(new Error('say where the proposal comes from (via: server or cli)'), { code: 'provenance_required' });
  const ai = String(proposedBy || '').startsWith('ai-team:');
  if (ai && !PROVENANCES.has(provenance)) throw Object.assign(new Error("an AI principal's proposal states who prepared it (provenance)"), { code: 'provenance_required' });
  if (provenance && !PROVENANCES.has(provenance)) throw Object.assign(new Error(`unknown provenance ${provenance}`), { code: 'provenance_required' });
  if (via === 'cli' && String(provenance || '').startsWith('teammate_')) {
    throw Object.assign(new Error("a script run is not the teammate's own work: record claude_code_direct or claude_code_assisted"), { code: 'provenance_required' });
  }
  const rpc = rpcOf(supabase);
  return set
    ? rpc('owner_of_record_correction_set_propose', { p_members: members, p_reason: reason, p_proposed_by: proposedBy, p_provenance: provenance || null })
    : rpc('owner_of_record_correction_propose', { p_property: propertyId, p_operation: operation, p_spec: spec, p_restamp_row_ids: restampRowIds, p_evidence: evidence, p_reason: reason,
        p_proposed_by: proposedBy, p_provenance: provenance || null });
}

module.exports = { isLive, propose, PROVENANCES, SCOPE, EXECUTOR, ACTION, targetOf, requestApproval, executeAuthorized, approveInApp, listPending };
