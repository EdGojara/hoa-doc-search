// ============================================================================
// lib/home_sales/transfer_batch.js  (Ed 2026-12-01: "Ideally, give me the ability to review and
// approve all five together. I should be approving the work, not performing the administrative
// work myself." Approved scope: "Support batch approval with individual transaction audit records.
// Recognize verified chat authorization as an approval source.")
// ----------------------------------------------------------------------------
// ONE path for approving pending ownership transfers, used by:
//   - Ownership Review's single Approve button (api/ownership_proposals.js /:id/approve),
//   - Ownership Review's batch approval (POST /batch/approve, the signed-in owner only),
//   - a verified owner authorization of scope ownership_transfers (email reply or chat, through
//     lib/authorization executeAuthorized; the recorder is scripts/record_owner_chat_authorization.js).
//
//   summarize        READ ONLY: what each approval will do (seller end, buyer start, rows re-stamped,
//                    transfer exceptions, GL, portal grants, proration), with the proposal's fingerprint.
//   approveOne       one transfer: the proration gate, the person's authorization event (in_app) when
//                    the caller is the signed-in owner, approve_ownership_proposal (atomic, one
//                    transaction), then the follow-on steps (seller portal grants, proration, the
//                    Home Sales row) and an executed / execution_failed event.
//   approveBatch     the signed-in owner's ONE confirmation of the rows he saw; each row still runs
//                    through approveOne with its OWN authorization event. One failure is reported and
//                    never blocks or undoes the others.
//   executeAuthorized  the same per row under an authorized owner_authorizations request.
//
// Migration 627's guard refuses to approve a proposal an AI teammate prepared unless a person's
// 'authorized' event names exactly that proposal and fingerprint. This module never writes one for
// anyone but the signed-in owner, and never for an AI identity.
// Nothing here posts GL directly; the only accounting is the community's existing proration path.
// ============================================================================
const crypto = require('crypto');

const MAX_BATCH = 25;
const ACTION = 'ownership_transfer';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const QUEUE_COLS = 'id, community_id, community_name, property_id, street_address, unit, current_owner_name, current_contact_id, proposed_owner_name, proposed_owner_email, proposed_mailing_address, source, status, effective_start_date, created_at, created_by_principal, created_authority_id, created_authority_basis, preparation_notes, evidence, review_flags, fingerprint';

async function must(q, what) {
  const { data, error } = await q;
  if (error) throw new Error(`${what}: ${error.message}`);
  return data;
}
const day = (d) => (d ? String(d).slice(0, 10) : null);
function dayBefore(ymd) { const [y, m, d] = String(ymd).split('-').map(Number); return new Date(Date.UTC(y, m - 1, d) - 86400000).toISOString().slice(0, 10); }
const sha = (o) => crypto.createHash('sha256').update(JSON.stringify(o)).digest('hex');

// PURE: the reviewer label written to reviewed_by (true to the channel; the owner is named only for his own act).
function reviewerLabel({ owner, authorization, batchId }) {
  if (authorization) return require('../authorization/owner_chat').ownerAuthLabel(authorization, 'Reese');
  return `${owner.email} (owner, Ownership Review${batchId ? ` batch ${String(batchId).slice(0, 8)}` : ''})`;
}

// PURE: the batch fingerprint over exactly the rows shown (ids and per-row fingerprints, in order).
function batchFingerprint(rows) { return sha(rows.map((r) => [r.proposal_id, r.fingerprint])); }

/**
 * READ ONLY. The summary Ed sees for each pending proposal, in the given order.
 * Rows that cannot be approved carry `blocked` (a reason) and are excluded from the confirmation.
 * deps: { TP } for tests.
 */
async function summarize(supabase, ids, deps = {}) {
  const TP = deps.TP || require('../accounting/transfer_proration');
  const list = [...new Set((ids || []).map(String))];
  if (!list.length) throw Object.assign(new Error('choose at least one proposal'), { code: 'empty' });
  if (list.length > MAX_BATCH) throw Object.assign(new Error(`at most ${MAX_BATCH} transfers in one batch`), { code: 'too_many' });
  if (list.some((id) => !UUID.test(id))) throw Object.assign(new Error('a proposal id is malformed'), { code: 'bad_id' });
  const props = await must(supabase.from('v_ownership_proposals_queue').select(QUEUE_COLS).in('id', list).limit(MAX_BATCH), 'proposals');
  const byId = new Map(props.map((p) => [p.id, p]));
  const rows = [];
  for (const id of list) {
    const p = byId.get(id);
    if (!p) { rows.push({ proposal_id: id, blocked: 'not found' }); continue; }
    rows.push(await summarizeOne(supabase, p, TP));
  }
  const ready = rows.filter((r) => !r.blocked);
  return { rows, ready: ready.length, blocked: rows.length - ready.length, batch_fingerprint: batchFingerprint(ready) };
}

async function summarizeOne(supabase, p, TP) {
  const settle = day(p.effective_start_date);
  const row = {
    proposal_id: p.id, community_id: p.community_id, community: p.community_name, property_id: p.property_id,
    address: `${p.street_address || ''}${p.unit ? ' #' + p.unit : ''}`, seller: p.current_owner_name, buyer: p.proposed_owner_name,
    settlement_date: settle, source: p.source, prepared_by: p.created_by_principal || null, review_flags: p.review_flags || [],
    evidence: p.evidence || null, preparation_notes: p.preparation_notes || null, fingerprint: p.fingerprint || null,
    gl: 'none',
  };
  if (p.status !== 'pending') return { ...row, blocked: `already ${p.status}` };
  if (!settle) return { ...row, blocked: 'no settlement date' };
  if (!p.fingerprint) return { ...row, blocked: 'migration 627 is not applied (no fingerprint)' };
  const ten = await must(supabase.from('ownership_tenures').select('id, start_date, origin').eq('property_id', p.property_id).eq('kind', 'owner').is('end_date', null).limit(2), 'seller tenure');
  if (ten.length !== 1) return { ...row, blocked: ten.length ? 'more than one current tenure' : 'no current tenure' };
  const t = ten[0];
  const sameDay = t.start_date && day(t.start_date) === settle;
  if (t.start_date && settle < day(t.start_date)) return { ...row, blocked: `settlement ${settle} is before the seller's start ${day(t.start_date)}` };
  if (sameDay && t.origin !== 'transfer') return { ...row, blocked: `settlement ${settle} is the seller's start date` };
  Object.assign(row, { seller_tenure_id: t.id, seller_start: day(t.start_date), seller_end: sameDay ? settle : dayBefore(settle), buyer_start: settle });

  // Rows re-stamped to the seller tenure (the same predicates approve_ownership_proposal uses).
  const head = { count: 'exact', head: true };
  const cnt = async (q, what) => { const { count, error } = await q; if (error) throw new Error(`${what}: ${error.message}`); return count || 0; };
  const unstamped = await cnt(supabase.from('v_current_owner_ledger').select('id', head).eq('property_id', p.property_id).eq('stamped', false), 'unstamped ledger rows');
  const arC = await cnt(supabase.from('ar_charges').select('id', head).eq('property_id', p.property_id).is('tenure_id', null), 'unstamped charges');
  const arP = await cnt(supabase.from('ar_payments').select('id', head).eq('property_id', p.property_id).is('tenure_id', null), 'unstamped payments');
  row.rows_restamped = { ledger: unstamped, ar_charges: arC, ar_payments: arP };
  // Transfer exceptions: rows dated on/after settlement that will sit on the seller (listed, never moved).
  const exL = await cnt(supabase.from('v_current_owner_ledger').select('id', head).eq('property_id', p.property_id).gte('transaction_date', settle), 'ledger rows after settlement');
  const exC = await cnt(supabase.from('ar_charges').select('id', head).eq('property_id', p.property_id).or(`tenure_id.is.null,tenure_id.eq.${t.id}`).gte('charge_date', settle), 'charges after settlement');
  const exP = await cnt(supabase.from('ar_payments').select('id', head).eq('property_id', p.property_id).or(`tenure_id.is.null,tenure_id.eq.${t.id}`).gte('payment_date', settle), 'payments after settlement');
  row.transfer_exceptions = exL + exC + exP;
  row.grants_affected = await sellerGrantCount(supabase, p.property_id);
  // A historical conversion correction (Ed 2026-12-02, lib/home_sales/conversion): no proration, no fee, no entry.
  const CONV = require('./conversion');
  if (CONV.isConversionCorrection(p)) {
    row.conversion_correction = true;
    row.proration = { applies: false, text: CONV.SKIP_NOTE };
    row.gl = 'none (historical conversion correction)';
    return row;
  }
  // Proration: the community's plan (most communities: not applicable, no GL).
  try {
    const plan = await TP.previewTransferProration(supabase, { propertyId: p.property_id, sellerTenureId: t.id, settlementDate: settle, buyerName: p.proposed_owner_name });
    if (!plan || !plan.applies) row.proration = { applies: false, text: 'not configured for this community' };
    else if (plan.blocked) { row.proration = { applies: true, blocked: true, text: (plan.blocked_text || []).join('; ') }; row.gl = 'none now (proration held for a person)'; }
    else {
      row.proration = { applies: true, builder_adjustment_cents: Number(plan.builder_adjustment_cents || 0), homeowner_due_cents: Number(plan.homeowner_due_cents || 0) };
      row.gl = 'proration entry (builder unbilled days and buyer share)';
    }
  } catch (e) {
    if (/does not exist|Could not find|PGRST202|42883/.test(`${e.code || ''} ${e.message || ''}`)) row.proration = { applies: false, text: 'not installed' };
    else return { ...row, blocked: `proration cannot be planned: ${e.message}` };
  }
  return row;
}

// Active portal grants on the lot held by the current owners' owner-class portal accounts (what the
// approval revokes; lib/portal/owner_access.revokeSellerGrantsForTransfer).
async function sellerGrantCount(supabase, propertyId) {
  const own = await must(supabase.from('property_ownerships').select('contact_id').eq('property_id', propertyId).is('end_date', null).limit(20), 'current owners');
  const contacts = [...new Set(own.map((o) => o.contact_id).filter(Boolean))];
  if (!contacts.length) return 0;
  const { isOwnerClassRole } = require('../portal/owner_access');
  const users = (await must(supabase.from('portal_users').select('id, role').in('contact_id', contacts).limit(50), 'portal users')).filter((u) => isOwnerClassRole(u.role));
  if (!users.length) return 0;
  const grants = await must(supabase.from('portal_user_properties').select('portal_user_id').eq('property_id', propertyId).is('revoked_at', null).in('portal_user_id', users.map((u) => u.id)).limit(50), 'portal grants');
  return grants.length;
}

// The person's authorization of exactly this row (in_app). Required to have been saved before the approval.
async function recordInAppAuthorization(supabase, { row, owner, batchId, batchFp }) {
  const E = require('../authorization/events');
  const P = require('../authorization/policy');
  const ev = E.buildEvent({ community_id: row.community_id, authority_kind: 'in_app', action_type: ACTION, target_id: row.proposal_id, fingerprint: row.fingerprint,
    event: 'authorized', channel: 'in_app', requested_by: row.prepared_by || null, coordinator: P.COORDINATOR,
    authorized_by_user_id: owner.user_id, authorized_by_email: owner.email,
    evidence: { surface: 'Ownership Review', batch_id: batchId || null, batch_fingerprint: batchFp || null,
      shown: { address: row.address, seller: row.seller, buyer: row.buyer, settlement_date: row.settlement_date, seller_end: row.seller_end, buyer_start: row.buyer_start,
        rows_restamped: row.rows_restamped, transfer_exceptions: row.transfer_exceptions, gl: row.gl, grants_affected: row.grants_affected, proration: row.proration, review_flags: row.review_flags } } });
  const { data, error } = await supabase.from('authorization_events').insert(ev).select('id').single();
  if (error || !data) throw new Error(`the approval record could not be saved: ${error ? error.message : 'no row'}`);
  return data.id;
}

async function recordOutcome(supabase, { row, owner, authorization, ok, detail, result }) {
  const E = require('../authorization/events');
  const P = require('../authorization/policy');
  await E.recordEvents(supabase, [{ community_id: row.community_id, authority_kind: authorization ? 'request' : 'in_app', authorization_id: authorization ? authorization.id : null,
    action_type: ACTION, target_id: row.proposal_id, fingerprint: row.fingerprint, event: ok ? 'executed' : 'execution_failed',
    channel: authorization ? ((authorization.evidence || {}).channel === 'owner_chat' ? 'owner_chat' : 'email') : 'in_app',
    requested_by: row.prepared_by || null, coordinator: P.COORDINATOR,
    authorized_by_user_id: authorization ? authorization.authorized_by_user_id : owner.user_id, authorized_by_email: authorization ? authorization.authorized_by_email : owner.email,
    executed_by: authorization ? P.TEAMMATES.reese.id : `in_app:${owner.email}`, result: { ok, detail: detail || null, ...(result || {}) } }]);
}

/**
 * One transfer. `row` is a summarize() row (blocked rows are refused). Exactly one of `owner` (the signed-in
 * owner, who authorizes here) or `authorization` (an authorized ownership_transfers request) is given.
 * `prorationAck`: the proration shown was confirmed (blocked ones are recorded now, resolved later).
 * Returns { proposal_id, ok, ... } and never throws for a business refusal.
 */
async function approveOne(supabase, { row, owner = null, authorization = null, batchId = null, batchFp = null, notes = null, deps = {} }) {
  const TP = deps.TP || require('../accounting/transfer_proration');
  const SALE = deps.SALE || require('./closing_sale');
  const out = { proposal_id: row.proposal_id, address: row.address, settlement_date: row.settlement_date, ok: false };
  if (row.blocked) return { ...out, error: row.blocked };
  if (!!owner === !!authorization) return { ...out, error: 'an approval needs exactly one authority: the signed-in owner or an owner authorization' };
  const reviewer = reviewerLabel({ owner, authorization, batchId });
  let approved = false;
  try {
    // The row must still be exactly what was shown.
    const cur = await must(supabase.from('v_ownership_proposals_queue').select('status, fingerprint').eq('id', row.proposal_id).maybeSingle(), 'proposal');
    if (!cur || cur.status !== 'pending') throw new Error(`the proposal is ${cur ? cur.status : 'gone'}; nothing was applied`);
    if (cur.fingerprint !== row.fingerprint) throw new Error('the proposal changed after it was shown; review it again (nothing was applied)');
    // A historical conversion correction never runs the proration gate (no proration, no entry).
    const conv = !!row.conversion_correction;
    const gate = conv ? { proceed: true, conversion_correction: true } : await TP.gateTransferProration(supabase, { propertyId: row.property_id, sellerTenureId: row.seller_tenure_id, settlementDate: row.settlement_date, buyerName: row.buyer, confirmed: true, blockedAck: true });
    if (!gate.proceed) throw new Error((gate.body && gate.body.error) || 'the proration gate refused');
    if (owner) out.authorization_event_id = await recordInAppAuthorization(supabase, { row, owner, batchId, batchFp });
    const { data, error } = await supabase.rpc('approve_ownership_proposal', { p_proposal_id: row.proposal_id, p_reviewed_by: reviewer, p_notes: notes, p_settlement_date: row.settlement_date });
    if (error) throw new Error(error.message);
    approved = true;
    Object.assign(out, { ok: true, seller_end_date: data.seller_end_date, buyer_tenure_id: data.buyer_tenure_id, seller_rows_attributed: data.seller_rows_attributed,
      transfer_exceptions: Array.isArray(data.transfer_exceptions) ? data.transfer_exceptions.length : 0 });
    // Follow-on steps never undo the transfer; each failure is reported.
    const pa = await require('../portal/owner_access').revokeAfterTransfer(supabase, row.proposal_id, 'transfer-batch');
    out.portal_grants_revoked = pa.revoked.length;
    const pr = conv ? null : await TP.afterTransfer(supabase, gate, { proposalId: row.proposal_id, postedBy: reviewer });
    out.proration = conv ? 'skipped_conversion_correction' : (pr ? (pr.status || 'posted') : 'not_applicable');
    if (data.home_sale_id) out.home_sale_id = data.home_sale_id;
    else if (conv) out.home_sale = 'skipped_conversion_correction';   // no sale row: nothing for fees or closing correspondence to follow
    else {
      try { const hs = await SALE.ensureSaleForTransfer(supabase, { proposalId: row.proposal_id, recordedBy: reviewer, origin: 'Recorded from the transfer approved in Ownership Review' }); out.home_sale_id = hs.sale_id || null; out.home_sale = hs.action; }
      catch (e) { out.home_sale = 'pending'; console.error('[transfer-batch] sale row not recorded (transfer stands)', JSON.stringify({ proposal: row.proposal_id, error: e.message })); }
    }
  } catch (e) {
    out.ok = approved; out.error = e.message;
    if (!approved) console.warn('[transfer-batch] not approved', JSON.stringify({ proposal: row.proposal_id, error: e.message }));
  }
  try { await recordOutcome(supabase, { row, owner, authorization, ok: approved, detail: out.error || null, result: { seller_end_date: out.seller_end_date || null, proration: out.proration || null } }); }
  catch (e) { console.error('[transfer-batch] outcome event not recorded', JSON.stringify({ proposal: row.proposal_id, error: e.message })); }
  return out;
}

/**
 * The signed-in owner's batch: re-summarize, check it is exactly what he saw (batch fingerprint), then
 * apply each row with its own authorization event. Returns { batch_id, results, approved, failed }.
 */
async function approveBatch(supabase, { ids, batchFingerprint: seen, owner, deps = {} }) {
  if (!owner || !owner.user_id || !owner.email) throw Object.assign(new Error('the signed-in owner is required'), { code: 'approval_required' });
  const sum = await summarize(supabase, ids, deps);
  if (sum.batch_fingerprint !== seen) throw Object.assign(new Error('the proposals changed since they were shown; review them again'), { code: 'stale_batch', summary: sum });
  const batchId = crypto.randomUUID();
  const results = [];
  for (const row of sum.rows) {
    if (row.blocked) { results.push({ proposal_id: row.proposal_id, address: row.address, ok: false, error: row.blocked, skipped: true }); continue; }
    results.push(await approveOne(supabase, { row, owner, batchId, batchFp: seen, deps }));
  }
  return { batch_id: batchId, results, approved: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length };
}

/** An AUTHORIZED owner_authorizations request of scope ownership_transfers (email reply or verified chat). */
async function executeAuthorized(ctx, authorization, deps = {}) {
  const { supabase } = ctx;
  if (!authorization || authorization.status !== 'authorized' || authorization.scope !== 'ownership_transfers' || !authorization.authorized_by_email) {
    throw Object.assign(new Error('no authorized ownership transfer authorization'), { code: 'approval_required' });
  }
  const items = authorization.items || [];
  const sum = await summarize(supabase, items.map((i) => i.proposal_id), deps);
  const byId = new Map(sum.rows.map((r) => [r.proposal_id, r]));
  const results = [];
  for (const it of items) {
    let row = byId.get(it.proposal_id);
    if (row && !row.blocked && row.fingerprint !== it.fingerprint) row = { ...row, blocked: 'the proposal changed after the owner authorized it; not applied' };
    // The authorization's items do not show an assessment proration, so a lot whose community prorates is
    // approved in Ownership Review, where the owner sees the numbers first.
    if (row && !row.blocked && row.proration && row.proration.applies) row = { ...row, blocked: 'this community prorates assessments at transfer; approve it in Ownership Review, where the proration is shown' };
    results.push(await approveOne(supabase, { row: row || { proposal_id: it.proposal_id, blocked: 'not found' }, authorization, deps }));
  }
  const ok = results.every((r) => r.ok);
  if (ok && ctx.rpc) await ctx.rpc('owner_authorization_mark_executed', { p_id: authorization.id, p_execution: { results, executed_by: 'ai-team:reese' } });
  return { ok, approved: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, results };
}

module.exports = { summarize, approveOne, approveBatch, executeAuthorized, reviewerLabel, batchFingerprint, MAX_BATCH, ACTION };
