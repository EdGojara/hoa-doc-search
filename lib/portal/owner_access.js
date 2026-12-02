// ============================================================================
// lib/portal/owner_access.js  (Ed 2026-12-01, former-owner portal access fix)
// ----------------------------------------------------------------------------
// ONE answer to "may this portal user still see this lot?" for every owner
// portal route: resolveScopedProperty and /me (api/portal.js), the message
// scope (resolveHomeownerScope, api/messaging.js) and the Claire / Ask Amanda
// scope (lib/claire/scope.js).
//
// WHY: a portal_user_properties grant is a historical fact ("we gave this
// person access on this date"). It is not proof that the person still owns
// the lot. Before this, every owner route trusted the grant alone, so the
// first sale on a lot whose seller had a portal account would have left the
// seller reading the buyer's balance, ledger, messages and Claire answers.
//
// Owner-class access to a lot requires ALL of:
//   * an unrevoked grant (the caller supplies the lot ids from unrevoked grants);
//   * an unrevoked portal user;
//   * the user's contact holding an OPEN ownership row (end_date null) on the
//     lot, on the lot's CURRENT owner tenure (tenure end_date null).
// Checked on every request; nothing is cached. Lots the person still owns keep
// access, so a multi-lot owner who sells one lot keeps the others.
//
// A PENDING closing changes nothing: ownership and tenures move only when
// approve_ownership_proposal records a settled transfer (it refuses a future
// settlement date), so a seller keeps access until the sale is completed.
//
// Renters are unchanged: their access rests on portal_user_residencies and
// the residency end_date (api/portal.js renter path); this helper passes their
// lots through as before. Staff manager view never uses grants.
//
// FAIL-CLOSED: a lookup error means no access.
//
// Revocation at the source: revokeSellerGrantsForTransfer() is called right
// after approve_ownership_proposal succeeds (Ownership Review, Home Sales
// record-closing, the owner transfer package). It revokes the seller's grants
// on that lot with revoked_by 'system:ownership-transfer <proposal id>' and a
// portal_audit_log 'property_revoked' row. The request-time check above is the
// main control; the revoke keeps the grant table truthful.
// ============================================================================
'use strict';

// Roles whose lot access does not rest on ownership: renters (residency path)
// and managers (portal_manager_scope). Every other role is owner-class.
const NON_OWNER_ROLES = new Set(['renter', 'manager']);

function isOwnerClassRole(role) {
  return !NON_OWNER_ROLES.has(String(role || ''));
}

// The user's identity row (status, role, contact). Uses the caller's copy when
// it already carries contact_id, else reads it.
async function loadPortalUser(supabase, user) {
  if (user && user.id && Object.prototype.hasOwnProperty.call(user, 'contact_id') && user.status !== undefined && user.role !== undefined) return user;
  const id = user && (user.id || user);
  if (!id) return null;
  const { data, error } = await supabase.from('portal_users')
    .select('id, role, status, contact_id').eq('id', String(id)).maybeSingle();
  if (error) throw new Error('portal user read failed: ' + error.message);
  return data || null;
}

// Of propertyIds (lots on the user's unrevoked grants), the ones the user is
// still authorized for. Returns a Set. Never throws: errors mean no access.
async function authorizedPropertyIds(supabase, user, propertyIds) {
  const ids = [...new Set((propertyIds || []).filter(Boolean).map(String))];
  if (!ids.length) return new Set();
  try {
    const u = await loadPortalUser(supabase, user);
    if (!u || u.status === 'revoked') return new Set();
    if (!isOwnerClassRole(u.role)) return new Set(ids);   // renter path unchanged
    if (!u.contact_id) return new Set();                  // no person, no ownership
    const { data, error } = await supabase.from('property_ownerships')
      .select('property_id, tenure_id, end_date, ownership_tenures:tenure_id (end_date, kind)')
      .eq('contact_id', u.contact_id)
      .in('property_id', ids)
      .is('end_date', null);
    if (error) throw new Error(error.message);
    const ok = new Set();
    for (const o of data || []) {
      if (o.end_date) continue;
      const t = o.ownership_tenures;
      // An open ownership row on the lot's current owner tenure. A row with no
      // tenure stamped is the open owner row itself (the transfer stamps it).
      if (o.tenure_id && (!t || t.end_date || t.kind !== 'owner')) continue;
      ok.add(String(o.property_id));
    }
    return ok;
  } catch (e) {
    console.warn('[owner_access] authorization lookup failed (treating as no access):', e.message);
    return new Set();
  }
}

async function isAuthorizedForProperty(supabase, user, propertyId) {
  if (!propertyId) return false;
  return (await authorizedPropertyIds(supabase, user, [propertyId])).has(String(propertyId));
}

// The lots a signed-in portal user may be served right now, in grant order:
// unrevoked grants, on an association whose portal is open for them, that they
// are still authorized for. The message scope and Claire scope use this; the
// property routes apply authorizedPropertyIds to resolveScopedProperty's rows.
async function portalPropertyIds(supabase, user) {
  try {
    const u = await loadPortalUser(supabase, user);
    if (!u || u.status === 'revoked') return [];
    const { data: links, error } = await supabase.from('portal_user_properties')
      .select('property_id, granted_at').eq('portal_user_id', u.id).is('revoked_at', null)
      .order('granted_at', { ascending: true }).limit(200);
    if (error) throw new Error(error.message);
    const linked = [...new Set((links || []).map((l) => l.property_id).filter(Boolean).map(String))];
    if (!linked.length) return [];
    const open = await require('./portal_open').openPropertyIds(supabase, linked, u.id);
    const allowed = await authorizedPropertyIds(supabase, u, linked.filter((id) => open.has(id)));
    return linked.filter((id) => open.has(id) && allowed.has(id));
  } catch (e) {
    console.warn('[owner_access] portal scope lookup failed (treating as no access):', e.message);
    return [];
  }
}

// THE ONE WAY a portal grant on a lot is revoked (Ed 2026-12-02): the portal-admin revoke-property route, the transfer
// follow-through below and Reese's revoke_former_owner_access all call it. Sets revoked_at / revoked_by on the unrevoked
// grant and writes the portal_audit_log 'property_revoked' row. Revoke only: it never grants, invites or re-opens.
// -> { revoked: bool }. Throws on a write failure (the caller decides; the audit row failure is logged, never silent).
async function revokePropertyGrant(supabase, { portalUserId, propertyId, revokedBy, notes = null, onlyOpen = true } = {}) {
  if (!portalUserId || !propertyId) throw new Error('portal user and property are required');
  let q = supabase.from('portal_user_properties').update({ revoked_at: new Date().toISOString(), revoked_by: revokedBy || null })
    .eq('portal_user_id', portalUserId).eq('property_id', propertyId);
  if (onlyOpen) q = q.is('revoked_at', null);
  const { data, error } = await q.select('portal_user_id');
  if (error) throw new Error('grant revoke failed: ' + error.message);
  const { error: aErr } = await supabase.from('portal_audit_log').insert({
    portal_user_id: portalUserId, action: 'property_revoked', resource_type: 'property', resource_id: propertyId, performed_by: revokedBy || null, notes: notes || null,
  });
  if (aErr) console.warn('[owner_access] revoke audit row failed (grant revoked):', aErr.message);
  return { revoked: (data || []).length > 0 };
}

// After a completed transfer: revoke the SELLER's grants on the lot. Seller =
// every contact on the proposal's seller tenure. A seller who is still an
// owner of the lot (also on the buyer tenure) keeps access. Idempotent; never
// touches ownership, tenures, contacts or accounting. Returns a summary.
async function revokeSellerGrantsForTransfer(supabase, { proposalId }) {
  const out = { proposal_id: proposalId || null, revoked: [], kept: [], skipped: null };
  if (!proposalId) { out.skipped = 'no_proposal'; return out; }
  const { data: p, error: pErr } = await supabase.from('ownership_change_proposals')
    .select('id, status, property_id, seller_tenure_id').eq('id', proposalId).maybeSingle();
  if (pErr) throw new Error('transfer read failed: ' + pErr.message);
  if (!p) { out.skipped = 'no_transfer'; return out; }
  // Only a COMPLETED transfer revokes. A pending closing never does.
  if (p.status !== 'approved') { out.skipped = 'transfer_not_completed'; return out; }
  if (!p.property_id || !p.seller_tenure_id) { out.skipped = 'no_seller_tenure'; return out; }
  const { data: own, error: oErr } = await supabase.from('property_ownerships')
    .select('contact_id').eq('tenure_id', p.seller_tenure_id);
  if (oErr) throw new Error('seller owners read failed: ' + oErr.message);
  const sellerContacts = [...new Set((own || []).map((o) => o.contact_id).filter(Boolean))];
  if (!sellerContacts.length) { out.skipped = 'no_seller_contacts'; return out; }
  const { data: users, error: uErr } = await supabase.from('portal_users')
    .select('id, role, status, contact_id').in('contact_id', sellerContacts);
  if (uErr) throw new Error('seller portal users read failed: ' + uErr.message);
  const owners = (users || []).filter((u) => isOwnerClassRole(u.role));
  if (!owners.length) return out;
  const { data: grants, error: gErr } = await supabase.from('portal_user_properties')
    .select('portal_user_id').eq('property_id', p.property_id).is('revoked_at', null)
    .in('portal_user_id', owners.map((u) => u.id));
  if (gErr) throw new Error('seller grants read failed: ' + gErr.message);
  const byId = new Map(owners.map((u) => [u.id, u]));
  const revokedBy = `system:ownership-transfer ${p.id}`;
  for (const g of grants || []) {
    const u = byId.get(g.portal_user_id);
    if (await isAuthorizedForProperty(supabase, u, p.property_id)) { out.kept.push(g.portal_user_id); continue; }
    await revokePropertyGrant(supabase, { portalUserId: g.portal_user_id, propertyId: p.property_id, revokedBy,
      notes: 'Ownership ended: completed transfer recorded; the seller no longer owns this lot' });
    out.revoked.push(g.portal_user_id);
  }
  return out;
}

// Call-site wrapper: the transfer stands even if the revoke write fails (the
// request-time check already refuses the seller); the failure is logged loudly.
async function revokeAfterTransfer(supabase, proposalId, where) {
  try {
    const r = await revokeSellerGrantsForTransfer(supabase, { proposalId });
    if (r.revoked.length) console.log(`[owner_access] ${where}: revoked ${r.revoked.length} seller portal grant(s) for transfer ${String(proposalId).slice(0, 8)}`);
    return r;
  } catch (e) {
    console.error(`[owner_access] ${where}: seller grant revoke failed (request-time check still refuses the seller):`, e.message);
    return { proposal_id: proposalId, revoked: [], kept: [], error: e.message };
  }
}

module.exports = { revokePropertyGrant, loadPortalUser, authorizedPropertyIds, isAuthorizedForProperty, portalPropertyIds, isOwnerClassRole, revokeSellerGrantsForTransfer, revokeAfterTransfer };
