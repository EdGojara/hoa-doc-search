// ============================================================================
// lib/home_sales/reese_prepare.js  (Ed 2026-12-01: "Reese is responsible for ownership transfers and
// should have the authority to prepare them without employee intervention ... I should be approving
// the work, not performing the administrative work myself.")
// ----------------------------------------------------------------------------
// Reese prepares a PENDING ownership transfer under her own standing authority (migration 625:
// delegated_authorities reese / ownership_transfer_proposal), through ownership_proposal_prepare_ai().
// The database checks the authority, the lot and its current tenure, the deed date, the evidence (a
// closing packet, a county deed or appraisal-district record, or a title company notice), the seller
// against the owner of record (flagged on a mismatch) and duplicates, then writes the proposal and one
// audit event naming Reese and her authority. No employee is involved or named.
//
// What this module can NOT do, by design: approve, apply, post, or change ownership, contacts or the
// ledger. It calls exactly one function. The owner approves in Ownership Review (single or batch) or
// by a verified owner authorization; migration 625's guard refuses any other approval of her work.
// ============================================================================
const PERSONA = 'reese';
const ACTION_CLASS = 'ownership_transfer_proposal';
const EVIDENCE_KINDS = ['closing_packet', 'county_deed', 'appraisal_district', 'title_notice'];
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Reese's active preparation authority, or null. */
async function activeAuthority(supabase) {
  const { data, error } = await supabase.from('delegated_authorities').select('id, persona, action_class, version')
    .eq('persona', PERSONA).eq('action_class', ACTION_CLASS).is('revoked_at', null).is('superseded_at', null).limit(2);
  if (error) throw new Error(`Reese's authority could not be read: ${error.message}`);
  return data && data.length === 1 ? data[0] : null;
}

/** PURE: what is wrong with a request before it reaches the database (the database re-checks all of it). */
function requestProblems({ propertyId, settlementDate, buyer, evidence, reason, idempotencyKey }) {
  const p = [];
  if (!UUID.test(String(propertyId || ''))) p.push('the lot id is required');
  if (!DAY.test(String(settlementDate || ''))) p.push('the deed or settlement date (YYYY-MM-DD) is required');
  if (!buyer || !String(buyer.name || '').trim()) p.push("the buyer's name is required");
  if (!evidence || !EVIDENCE_KINDS.includes(evidence.kind)) p.push(`evidence.kind must be one of ${EVIDENCE_KINDS.join(', ')}`);
  if (String(reason || '').trim().length < 10) p.push('a reason (10+ characters) is required');
  const k = String(idempotencyKey || '').trim();
  if (k.length < 8 || k.length > 250) p.push('an idempotency key (8 to 250 characters) is required');
  return p;
}

/**
 * Prepare one pending transfer. Returns
 *   { action: 'created', proposal_id, source, review_flags, settlement_date }
 *   { action: 'already', proposal_id, status }          a retried key
 *   { action: 'refused', reason }                       nothing written
 */
async function prepareTransfer(supabase, req) {
  const problems = requestProblems(req || {});
  if (problems.length) return { action: 'refused', reason: problems.join('; ') };
  const auth = await activeAuthority(supabase);
  if (!auth) return { action: 'refused', reason: 'Reese has no active ownership_transfer_proposal authority (migration 625 not applied, or revoked)' };
  const { data, error } = await supabase.rpc('ownership_proposal_prepare_ai', {
    p_authority: auth.id, p_persona: PERSONA, p_property_id: req.propertyId, p_settlement_date: req.settlementDate,
    p_buyer: { name: String(req.buyer.name).trim(), email: req.buyer.email || null, phone: req.buyer.phone || null, mailing_address: req.buyer.mailing_address || null },
    p_evidence: req.evidence, p_idempotency_key: String(req.idempotencyKey).trim(), p_reason: String(req.reason).trim(),
  });
  if (error) {
    // A refusal raised by the function is a business answer (nothing was written), not an outage.
    if (error.code === '23514' || error.code === 'P0001') return { action: 'refused', reason: error.message };
    throw new Error(`the transfer could not be prepared: ${error.message}`);
  }
  return data;
}

module.exports = { prepareTransfer, activeAuthority, requestProblems, PERSONA, ACTION_CLASS, EVIDENCE_KINDS };
