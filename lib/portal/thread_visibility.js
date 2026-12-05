// ============================================================================
// lib/portal/thread_visibility.js  (Ed Gojara 2026-12-04)
// ----------------------------------------------------------------------------
// WHOSE CONVERSATION. Ed: "Never expose internal correspondence, notes or prior
// owners' private information." Access to a LOT (lib/portal/owner_access) is not
// access to every conversation ever held about it: after a sale the buyer owns the
// lot, not the seller's correspondence. A conversation is shown only to its own
// homeowner (homeowner_threads.primary_contact_id) or a CURRENT co-owner of the lot
// (owner of record on the open tenure). Fails closed to the signed-in person's own
// conversations. The ONE rule for every homeowner-facing conversation read
// (api/portal.js /messages, api/messaging.js /portal/*).
// ============================================================================

/** property_id -> Set(contact_id) of the current owners of record. Throws on a read error. */
async function currentOwnerContacts(supabase, propertyIds) {
  const out = new Map();
  const ids = [...new Set((propertyIds || []).filter(Boolean))];
  if (!ids.length) return out;
  const { data: ten, error } = await supabase.from('ownership_tenures').select('id, property_id').in('property_id', ids).eq('kind', 'owner').is('end_date', null).limit(500);
  if (error) throw new Error(`owner tenure lookup failed: ${error.message}`);
  if (!ten || !ten.length) return out;
  const { data: own, error: e2 } = await supabase.from('property_ownerships').select('tenure_id, contact_id').in('tenure_id', ten.map((t) => t.id)).limit(1000);
  if (e2) throw new Error(`owner contact lookup failed: ${e2.message}`);
  const propOf = new Map(ten.map((t) => [t.id, t.property_id]));
  for (const o of own || []) {
    const p = propOf.get(o.tenure_id);
    if (!p || !o.contact_id) continue;
    if (!out.has(p)) out.set(p, new Set());
    out.get(p).add(o.contact_id);
  }
  return out;
}

/**
 * The conversations this signed-in homeowner may see. viewer: { contact_id, property_ids }.
 * threads need property_id and primary_contact_id.
 */
async function visibleThreads(supabase, viewer, threads) {
  const props = new Set((viewer && viewer.property_ids) || []);
  const me = (viewer && viewer.contact_id) || null;
  let owners = new Map();
  try { owners = await currentOwnerContacts(supabase, (threads || []).map((t) => t.property_id)); }
  catch (e) { console.warn('[thread_visibility] owner lookup failed; showing only the viewer\'s own conversations:', e.message); }
  return (threads || []).filter((t) => props.has(t.property_id) && !!t.primary_contact_id
    && ((me && t.primary_contact_id === me) || (owners.get(t.property_id) || new Set()).has(t.primary_contact_id)));
}

module.exports = { visibleThreads, currentOwnerContacts };
