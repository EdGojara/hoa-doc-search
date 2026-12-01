// ============================================================================
// lib/portal/multi_lot_access.js  (Ed 2026-12-01: verify multi-property ownership)
// ----------------------------------------------------------------------------
// Ed: "Verify multi-property ownership before granting access to multiple
// properties."
//
// Portal accounts were created with grants on every lot of an owner CONTACT, and
// some contacts hold several lots only because an import reused a contact by
// exact name (lib/homeowner/lots.js ownerRecordGrouping). If two people share a
// name, one account would show the other person's balance, notices and requests.
//
// RULE. A portal account's FIRST lot (its primary) is served as before. Each
// second or later lot is served only when a verified identity link backs it:
//   1. account_email     the lot's own Vantaca account record (a contact carrying
//                        that lot's vantaca_account_id) has the account's sign-in
//                        email: Vantaca's own data for that lot.
//   2. owner_record      the account's contact is the lot's owner of record AND
//                        that contact's lots are a verified grouping
//                        (ownerRecordGrouping: staff-verified contact data, or
//                        every lot recorded from a closing, never an import).
//   3. staff_decision    a signed-in staff member decided this contact is the
//                        owner of record on this lot (portal_lot_identity_decisions,
//                        migration 624), after reviewing the evidence.
//   4. identity_match    staff recorded the account's contact and the lot's owner
//                        contact as the same person (identity_verifications).
//   (demo)              a lot in a demo community (is_demo: fictional data, the
//                        Drama Creek personas) is never a real person's lot.
// A name match alone never counts. A staff not_same_person decision always wins.
// An unverified extra lot is INERT: no portal route serves it, it is never part
// of an invitation or sign-in, and nothing about it is shown. The grant, the
// contact and the ownership rows are never changed here.
//
// Primary lot: among lots the person still owns of record, the lot whose own
// account email matches (1), else the lot of the contact's own Vantaca account,
// else the earliest grant (then lot id), so one owner with one lot is never
// affected (a sold lot never displaces the lot they kept) and the choice is stable.
//
// FAIL-CLOSED: a lookup error means no lot is served (the caller sees none).
// Before migration 624 the decisions table is absent: rule 3 simply has no rows.
// ============================================================================
'use strict';

const Lots = require('../homeowner/lots');

const NON_GROUPED_ROLES = new Set(['manager']);
const MISSING_TABLE = /portal_lot_identity_decisions|does not exist|schema cache|relation .* does not exist/i;
const normEmail = (s) => String(s || '').trim().toLowerCase();

async function rows(q, what) {
  const { data, error } = await q;
  if (error) throw new Error(`${what}: ${error.message}`);
  return data || [];
}

// Live staff decisions for these (contact, lot) pairs. [] before migration 624.
async function liveDecisions(supabase, contactIds, propertyIds) {
  if (!contactIds.length || !propertyIds.length) return [];
  const { data, error } = await supabase.from('portal_lot_identity_decisions')
    .select('id, contact_id, property_id, result, basis, decided_by_name, decided_at')
    .in('contact_id', contactIds).in('property_id', propertyIds).is('superseded_at', null);
  if (error) {
    if (MISSING_TABLE.test(error.message || '')) return [];
    throw new Error('identity decisions: ' + error.message);
  }
  return data || [];
}

/**
 * PURE: decide each lot of one grouping.
 *   lots: [{ property_id, granted_at|null, vantaca_account_id, address, community_id }]
 *   contact: { id, vantaca_account_id, data_verified_at, verified_source } | null
 *   email: the portal account's sign-in email (or null for a contact with no account)
 *   evidence: { accountEmailLots:Set, ownerLots:Set (contact is owner of record),
 *               groupingVerified:bool, decisions:[{property_id,result,...}],
 *               identityMatchLots:Set }
 * -> { primary_property_id, lots: [{ property_id, primary, verified, inert, basis[] , refused }] }
 */
function decideGrouping({ lots, contact, evidence }) {
  const ev = evidence || {};
  const decisionBy = new Map((ev.decisions || []).map((d) => [String(d.property_id), d]));
  const rank = (l) => [
    // A lot the person no longer owns (a completed sale, lib/portal/owner_access.js) never
    // takes the primary place from one they still own.
    ev.ownerLots && ev.ownerLots.size && !ev.ownerLots.has(String(l.property_id)) ? 1 : 0,
    ev.accountEmailLots && ev.accountEmailLots.has(String(l.property_id)) ? 0 : 1,
    contact && contact.vantaca_account_id && String(contact.vantaca_account_id) === String(l.vantaca_account_id || '') ? 0 : 1,
    l.granted_at ? String(l.granted_at) : '9999',
    String(l.property_id),
  ];
  const cmp = (a, b) => { const ra = rank(a); const rb = rank(b); for (let i = 0; i < ra.length; i++) { if (ra[i] < rb[i]) return -1; if (ra[i] > rb[i]) return 1; } return 0; };
  const ordered = [...(lots || [])].sort(cmp);
  const primaryId = ordered.length ? String(ordered[0].property_id) : null;
  const out = ordered.map((l) => {
    const id = String(l.property_id);
    const basis = [];
    const d = decisionBy.get(id);
    if (ev.accountEmailLots && ev.accountEmailLots.has(id)) basis.push('account_email');
    if (ev.groupingVerified && ev.ownerLots && ev.ownerLots.has(id)) basis.push('owner_record');
    if (d && d.result === 'same_person') basis.push('staff_decision');
    if (ev.identityMatchLots && ev.identityMatchLots.has(id)) basis.push('identity_match');
    if (ev.demoLots && ev.demoLots.has(id)) basis.push('demo_community');
    const refused = !!(d && d.result === 'not_same_person');
    const primary = id === primaryId;
    const verified = !refused && basis.length > 0;
    return { ...l, property_id: id, primary, verified, refused, basis, inert: refused || (!primary && !verified),
      decision: d ? { result: d.result, basis: d.basis, decided_by: d.decided_by_name, decided_at: d.decided_at } : null };
  });
  return { primary_property_id: primaryId, lots: out };
}

// Evidence for one person (contact) on a set of lots. email: the sign-in email, if any.
async function gatherEvidence(supabase, { contact, email, propertyIds, properties }) {
  const pids = propertyIds.map(String);
  const ev = { accountEmailLots: new Set(), ownerLots: new Set(), groupingVerified: false, decisions: [], identityMatchLots: new Set() };
  // 1. The lot's own Vantaca account record carries the sign-in email.
  const accts = [...new Set(properties.map((p) => p.vantaca_account_id).filter(Boolean).map(String))];
  if (email && accts.length) {
    const recs = await rows(supabase.from('contacts').select('id, vantaca_account_id, primary_email, secondary_email').in('vantaca_account_id', accts), 'account contacts');
    const recIds = recs.map((r) => r.id);
    const methods = recIds.length ? await rows(supabase.from('contact_methods').select('contact_id, value').in('contact_id', recIds).eq('method_type', 'email'), 'account emails') : [];
    const emailsOf = new Map();
    for (const r of recs) emailsOf.set(r.id, new Set([r.primary_email, r.secondary_email].map(normEmail).filter(Boolean)));
    for (const m of methods) { const s = emailsOf.get(m.contact_id); if (s && normEmail(m.value)) s.add(normEmail(m.value)); }
    const matchedAccts = new Set(recs.filter((r) => emailsOf.get(r.id).has(normEmail(email))).map((r) => String(r.vantaca_account_id)));
    for (const p of properties) if (p.vantaca_account_id && matchedAccts.has(String(p.vantaca_account_id))) ev.accountEmailLots.add(String(p.id));
  }
  if (!contact) return ev;
  // 2. The contact's own owner-of-record lots and whether that grouping is verified.
  const owns = await rows(supabase.from('property_ownerships')
    .select('property_id, tenure_id, start_date, end_date, source, is_primary, properties:property_id(id, street_address, unit, community_id, communities:community_id(name))')
    .eq('contact_id', contact.id).is('end_date', null), 'ownerships');
  for (const o of owns) ev.ownerLots.add(String(o.property_id));
  const tenureIds = [...new Set(owns.map((o) => o.tenure_id).filter(Boolean))];
  const tenures = tenureIds.length ? await rows(supabase.from('ownership_tenures').select('id, created_by_proposal_id').in('id', tenureIds), 'tenures') : [];
  const grouping = Lots.ownerRecordGrouping({ contact, lots: Lots.lotsOfContact(owns), tenures });
  ev.groupingVerified = grouping.level === 'verified';
  // 3. Staff decisions on (this contact, these lots).
  ev.decisions = await liveDecisions(supabase, [contact.id], pids);
  // 4. A recorded same-person decision between this contact and the lot's owner contact.
  const otherOwners = await rows(supabase.from('property_ownerships').select('property_id, contact_id').in('property_id', pids).is('end_date', null), 'lot owners');
  const others = otherOwners.filter((o) => o.contact_id && o.contact_id !== contact.id);
  if (others.length) {
    const ids = [...new Set(others.map((o) => o.contact_id))];
    const { data: vs, error } = await supabase.from('identity_verifications').select('contact_id_1, contact_id_2, result')
      .or(`contact_id_1.eq.${contact.id},contact_id_2.eq.${contact.id}`);
    if (error && !/identity_verifications|does not exist|schema cache/i.test(error.message || '')) throw new Error('identity verifications: ' + error.message);
    const same = new Set((vs || []).filter((v) => v.result === 'same_person').map((v) => (v.contact_id_1 === contact.id ? v.contact_id_2 : v.contact_id_1)));
    for (const o of others) if (ids.includes(o.contact_id) && same.has(o.contact_id)) ev.identityMatchLots.add(String(o.property_id));
  }
  return ev;
}

/**
 * The full decision for one portal account. Single-lot accounts short-circuit.
 * -> { user, grouping: null | { primary_property_id, lots }, inert: Set }
 * Throws on a lookup error (callers fail closed).
 */
async function evaluateUser(supabase, portalUserId) {
  const grants = await rows(supabase.from('portal_user_properties').select('property_id, granted_at')
    .eq('portal_user_id', portalUserId).is('revoked_at', null), 'grants');
  const byLot = new Map();
  for (const g of grants) if (g.property_id && !byLot.has(String(g.property_id))) byLot.set(String(g.property_id), g);
  if (byLot.size <= 1) return { grouping: null, inert: new Set() };
  const users = await rows(supabase.from('portal_users').select('id, email, full_name, role, contact_id').eq('id', portalUserId), 'portal user');
  const user = users[0];
  if (!user) throw new Error('portal user not found');
  if (NON_GROUPED_ROLES.has(String(user.role || ''))) return { user, grouping: null, inert: new Set() };
  const pids = [...byLot.keys()];
  const properties = await rows(supabase.from('properties').select('id, street_address, unit, community_id, vantaca_account_id').in('id', pids), 'lots');
  const commIds = [...new Set(properties.map((p) => p.community_id).filter(Boolean))];
  const demoComms = new Set(commIds.length ? (await rows(supabase.from('communities').select('id, is_demo').in('id', commIds), 'communities'))
    .filter((c) => c.is_demo === true).map((c) => String(c.id)) : []);
  let contact = null;
  if (user.contact_id) {
    const cs = await rows(supabase.from('contacts').select('id, full_name, vantaca_account_id, data_verified_at, verified_source').eq('id', user.contact_id), 'contact');
    contact = cs[0] || null;
  }
  const evidence = await gatherEvidence(supabase, { contact, email: user.email, propertyIds: pids, properties });
  evidence.demoLots = new Set(properties.filter((p) => demoComms.has(String(p.community_id))).map((p) => String(p.id)));
  const lots = properties.map((p) => ({ property_id: String(p.id), granted_at: byLot.get(String(p.id)).granted_at || null,
    vantaca_account_id: p.vantaca_account_id || null, address: String(p.street_address || '') + (p.unit ? ' #' + p.unit : ''), community_id: p.community_id }));
  const grouping = decideGrouping({ lots, contact, evidence });
  return { user, contact, grouping, inert: new Set(grouping.lots.filter((l) => l.inert).map((l) => l.property_id)) };
}

/**
 * Of propertyIds (lots on this user's grants), those that may be served.
 * Returns a Set. NEVER throws: a lookup error returns an empty Set (no access).
 */
async function servableLotIds(supabase, portalUserId, propertyIds) {
  const ids = [...new Set((propertyIds || []).filter(Boolean).map(String))];
  if (!ids.length || !portalUserId) return new Set(ids);
  try {
    const { inert } = await evaluateUser(supabase, String(portalUserId));
    // A board-role account's homeowner lots honor the public launch hold (Ed 2026-12-01).
    const held = await require('./launch_hold').heldLotIdsForUser(supabase, String(portalUserId), ids);
    return new Set(ids.filter((id) => !inert.has(id) && !held.has(id)));
  } catch (e) {
    console.warn('[multi_lot_access] verification lookup failed (serving no lot):', e.message);
    return new Set();
  }
}

/**
 * In place: drop inert lots from a list of grant rows ({ property_id, ... }) so a
 * resolver that already holds them serves only verified lots. On a lookup error
 * the list is emptied (no access). Returns the list.
 */
async function dropInertGrants(supabase, portalUserId, grantRows) {
  if (!Array.isArray(grantRows) || !grantRows.length) return grantRows;   // one lot too: a board account's held lot (launch hold)
  const keep = await servableLotIds(supabase, portalUserId, grantRows.map((g) => g && g.property_id));
  for (let i = grantRows.length - 1; i >= 0; i--) if (!grantRows[i] || !keep.has(String(grantRows[i].property_id))) grantRows.splice(i, 1);
  return grantRows;
}

// ---- Staff review: every multi-lot grouping, verified or not -----------------
async function fetchAll(build, what, orderKeys) {
  const out = []; const page = 1000;
  for (let from = 0; ; from += page) {
    let q = build();
    for (const k of orderKeys) q = q.order(k);   // a stable order on every page
    const chunk = await rows(q.range(from, from + page - 1), what);
    out.push(...chunk);
    if (chunk.length < page) break;
  }
  return out;
}

/**
 * Every grouping staff should look at:
 *   * portal accounts holding unrevoked grants on 2+ lots (existing access), and
 *   * owner contacts holding 2+ current lots in one association (what an
 *     invitation would group), whether or not an account exists yet.
 * opts: { communityId, excludeCommunityIds, onlyUnverified }
 * -> [{ kind, portal_user_id, email, name, contact_id, community_id, community, status, lots:[...] }]
 */
async function listGroupings(supabase, { communityId = null, excludeCommunityIds = [], onlyUnverified = false } = {}) {
  const exclude = new Set((excludeCommunityIds || []).map(String));
  const grants = await fetchAll(() => supabase.from('portal_user_properties').select('portal_user_id, property_id').is('revoked_at', null), 'grants', ['portal_user_id', 'property_id']);
  const byUser = new Map();
  for (const g of grants) { if (!byUser.has(g.portal_user_id)) byUser.set(g.portal_user_id, new Set()); byUser.get(g.portal_user_id).add(String(g.property_id)); }
  const multiUsers = [...byUser.entries()].filter(([, s]) => s.size > 1).map(([u]) => u);

  // Owner contacts only in associations where portal accounts exist (the ones an
  // invitation can reach); builder inventory elsewhere is not a homeowner grouping.
  const grantLots = [...new Set(grants.map((g) => String(g.property_id)))];
  const portalComms = new Set();
  for (let i = 0; i < grantLots.length; i += 300) {
    for (const p of await rows(supabase.from('properties').select('id, community_id').in('id', grantLots.slice(i, i + 300)), 'granted lots')) portalComms.add(String(p.community_id));
  }
  const owns = (await fetchAll(() => supabase.from('property_ownerships').select('contact_id, property_id, properties:property_id(community_id)').is('end_date', null), 'ownerships', ['id']))
    .filter((o) => o.properties && portalComms.has(String(o.properties.community_id)));
  const byContactComm = new Map();
  for (const o of owns) {
    const cid = o.properties && o.properties.community_id;
    if (!o.contact_id || !cid) continue;
    const k = `${o.contact_id}|${cid}`;
    if (!byContactComm.has(k)) byContactComm.set(k, new Set());
    byContactComm.get(k).add(String(o.property_id));
  }
  const multiContacts = [...byContactComm.entries()].filter(([, s]) => s.size > 1).map(([k]) => k.split('|')[0]);

  const out = [];
  const seenContacts = new Set();
  for (const uid of multiUsers) {
    const r = await evaluateUser(supabase, uid);
    if (!r.grouping) continue;
    const comms = [...new Set(r.grouping.lots.map((l) => l.community_id))];
    if (comms.some((c) => exclude.has(String(c)))) continue;
    if (communityId && !comms.includes(communityId)) continue;
    if (r.user.contact_id) seenContacts.add(r.user.contact_id);
    out.push({ kind: 'portal_account', portal_user_id: r.user.id, email: r.user.email, name: r.user.full_name || (r.contact && r.contact.full_name) || null,
      contact_id: r.user.contact_id || null, community_id: comms.length === 1 ? comms[0] : null,
      status: r.grouping.lots.some((l) => l.inert) ? 'unverified' : 'verified', lots: r.grouping.lots });
  }
  for (const contactId of [...new Set(multiContacts)]) {
    if (seenContacts.has(contactId)) continue;
    const cs = await rows(supabase.from('contacts').select('id, full_name, primary_email, vantaca_account_id, data_verified_at, verified_source').eq('id', contactId), 'contact');
    const contact = cs[0];
    if (!contact) continue;
    for (const [k, set] of byContactComm.entries()) {
      if (!k.startsWith(contactId + '|') || set.size < 2) continue;
      const comm = k.split('|')[1];
      if (exclude.has(comm) || (communityId && comm !== communityId)) continue;
      const pids = [...set];
      const properties = await rows(supabase.from('properties').select('id, street_address, unit, community_id, vantaca_account_id').in('id', pids), 'lots');
      const evidence = await gatherEvidence(supabase, { contact, email: contact.primary_email || null, propertyIds: pids, properties });
      const lots = properties.map((p) => ({ property_id: String(p.id), granted_at: null, vantaca_account_id: p.vantaca_account_id || null,
        address: String(p.street_address || '') + (p.unit ? ' #' + p.unit : ''), community_id: p.community_id }));
      const g = decideGrouping({ lots, contact, evidence });
      out.push({ kind: 'owner_contact', portal_user_id: null, email: contact.primary_email || null, name: contact.full_name || null, contact_id: contact.id,
        community_id: comm, status: g.lots.some((l) => l.inert) ? 'unverified' : 'verified', lots: g.lots });
    }
  }
  const names = new Map();
  const commIds = [...new Set(out.map((o) => o.community_id).filter(Boolean))];
  if (commIds.length) for (const c of await rows(supabase.from('communities').select('id, name').in('id', commIds), 'communities')) names.set(c.id, c.name);
  for (const o of out) o.community = names.get(o.community_id) || null;
  const filtered = onlyUnverified ? out.filter((o) => o.status === 'unverified') : out;
  return filtered.sort((a, b) => String(a.community || '').localeCompare(String(b.community || '')) || String(a.name || '').localeCompare(String(b.name || '')));
}

/**
 * Record a staff decision for (contact, lot). Supersedes the live one, if any.
 * actor: { id, name } from the signed-in staff member. Throws { code } on refusal.
 */
async function recordDecision(supabase, { contactId, propertyId, result, basis, actor }) {
  if (!contactId || !propertyId) throw Object.assign(new Error('contact and lot required'), { code: 'bad_request' });
  if (!['same_person', 'not_same_person'].includes(result)) throw Object.assign(new Error('result must be same_person or not_same_person'), { code: 'bad_request' });
  const b = String(basis || '').trim();
  if (b.length < 10) throw Object.assign(new Error('state the evidence you relied on (at least 10 characters); a matching name alone is not evidence'), { code: 'bad_request' });
  if (!actor || !actor.id || !String(actor.name || '').trim()) throw Object.assign(new Error('a signed-in staff member must decide'), { code: 'sign_in_required' });
  const owner = await rows(supabase.from('property_ownerships').select('id').eq('contact_id', contactId).eq('property_id', propertyId).is('end_date', null).limit(1), 'ownership');
  if (!owner.length && result === 'same_person') throw Object.assign(new Error('this contact is not an owner of record on this lot; a same-person decision needs a current ownership'), { code: 'not_owner_of_record' });
  const { data: prior, error: pErr } = await supabase.from('portal_lot_identity_decisions').select('id')
    .eq('contact_id', contactId).eq('property_id', propertyId).is('superseded_at', null).maybeSingle();
  if (pErr) throw Object.assign(new Error(pErr.message), { code: MISSING_TABLE.test(pErr.message || '') ? 'migration_pending' : 'lookup_failed' });
  if (prior) {
    // Close the live one first (the unique live index allows one live decision), then insert.
    // The closed row keeps who decided what and when; the append-only guard allows only this stamp.
    const { error: sErr } = await supabase.from('portal_lot_identity_decisions').update({ superseded_at: new Date().toISOString() }).eq('id', prior.id).is('superseded_at', null);
    if (sErr) throw new Error('supersede failed: ' + sErr.message);
  }
  const { data, error } = await supabase.from('portal_lot_identity_decisions').insert({
    contact_id: contactId, property_id: propertyId, result, basis: b.slice(0, 2000), decided_by_user_id: actor.id, decided_by_name: String(actor.name).slice(0, 120),
  }).select('id, contact_id, property_id, result, basis, decided_by_name, decided_at').single();
  if (error) throw Object.assign(new Error(error.message), { code: MISSING_TABLE.test(error.message || '') ? 'migration_pending' : 'insert_failed' });
  return { decision: data, superseded_id: prior ? prior.id : null };
}

/**
 * Invitation preview (bulk-invite dry run): for each roster row on 2+ lots, which
 * lots are NOT verified for that owner, so staff see before sending that those
 * lots will not be part of the invitation or the account until confirmed.
 * Mutates each multi-lot row: row.lots_not_verified = [property_id]. Never throws:
 * on a lookup error every lot but the first is marked not verified.
 */
async function annotateRosterRows(supabase, rosterRows) {
  for (const r of rosterRows || []) {
    const props = (r.properties || []).filter((p) => p && p.property_id);
    if (props.length < 2) continue;
    try {
      const pids = props.map((p) => String(p.property_id));
      const properties = await rows(supabase.from('properties').select('id, street_address, unit, community_id, vantaca_account_id').in('id', pids), 'lots');
      const cs = r.contact_id ? await rows(supabase.from('contacts').select('id, full_name, vantaca_account_id, data_verified_at, verified_source').eq('id', r.contact_id), 'contact') : [];
      const evidence = await gatherEvidence(supabase, { contact: cs[0] || null, email: r.email || null, propertyIds: pids, properties });
      const g = decideGrouping({ lots: properties.map((p) => ({ property_id: String(p.id), granted_at: null, vantaca_account_id: p.vantaca_account_id || null })), contact: cs[0] || null, evidence });
      r.lots_not_verified = g.lots.filter((l) => l.inert).map((l) => l.property_id);
    } catch (e) {
      console.warn('[multi_lot_access] roster annotation failed (marking extra lots not verified):', e.message);
      r.lots_not_verified = props.slice(1).map((p) => String(p.property_id));
    }
  }
  return rosterRows;
}

module.exports = { annotateRosterRows, decideGrouping, gatherEvidence, evaluateUser, servableLotIds, dropInertGrants, listGroupings, recordDecision };
