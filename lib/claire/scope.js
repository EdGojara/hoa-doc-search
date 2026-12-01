// ============================================================================
// lib/claire/scope.js  (Ed 2026-08-16)
// ----------------------------------------------------------------------------
// WHO IS AT THE DOOR.
//
// Virtual Claire has three audiences — homeowners, board members, staff — and
// they are NOT three Claires. Building a second reasoning path per audience is
// the parallel-silo failure this codebase has already paid for twice (vector vs
// keyword retrieval; per-surface search). There is ONE Claire. What changes per
// visitor is (a) which communities she can see, (b) which property is "theirs",
// and (c) what she is permitted to do — never how she thinks.
//
// This module is the single gate that answers "who is this." Every Claire
// surface calls resolveVisitor() and gets one normalized shape back. No endpoint
// re-derives identity from the request, and no endpoint trusts a client-supplied
// community_id without running it through canAccessCommunity().
//
// It deliberately reuses the three auth systems that already exist rather than
// minting a fourth:
//   staff  → Supabase JWT / staff portal session   (api/_acting_user)
//   board  → board magic-link session, seat-scoped (lib/portal/board_access)
//   owner  → homeowner portal cookie               (api/portal resolvePortalUser)
// ============================================================================
const { createClient } = require('@supabase/supabase-js');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

// How long a single visit may run before the server ends it, per role. This is
// the cost kill switch, not a UX preference: a streaming photoreal avatar bills
// by the minute, so a forgotten open tab is a bill. Staff/board get longer
// because their sessions are working sessions; a homeowner question is short by
// nature and can always be extended by a human.
const SECONDS_CAP = Object.freeze({ homeowner: 600, board: 1800, staff: 1800 });

/**
 * Resolve the visitor across all three doors. Returns null when nobody is
 * signed in — Claire is never anonymous, because an anonymous face that answers
 * questions about a specific community is a data-leak surface.
 *
 * Shape:
 *   { role, name, email, communityIds: 'all' | [uuid], propertyId, portalUserId,
 *     staffUserId, secondsCap, actingAs }
 */
async function resolveVisitor(req) {
  // 0) MIMIC WINS, ALWAYS. When a staffer is viewing the platform as a specific
  //    homeowner or board member, they must see exactly what that person sees
  //    and nothing more.
  //
  //    This runs FIRST for a reason that is not cosmetic. Ed used "view as" on a
  //    Waterview board member to check that community isolation held, and Claire
  //    showed her a picker containing all eight communities — because the staff
  //    check below ran first, matched his own session, and returned scope 'all'.
  //    The isolation was in fact fine; the TEST was lying. A view-as that does
  //    not constrain the view is worse than having none, because it is used
  //    precisely when someone is trying to verify a boundary and it answers with
  //    false confidence.
  const mimicked = await _mimickedVisitor(req);
  if (mimicked) return mimicked;

  // 1) Staff and board both resolve through the board-access gate, which already
  //    understands staff JWTs, staff portal sessions, board seats, and staff
  //    "view as" down-scoping. Reusing it means the Claire door can never drift
  //    from the board portal's notion of who may see what.
  let viewer = null;
  try {
    const { resolveBoardViewer } = require('../portal/board_access');
    viewer = await resolveBoardViewer(req);
  } catch (err) {
    console.warn('[claire/scope] board viewer resolve failed:', err.message);
  }

  if (viewer && viewer.kind === 'staff') {
    return {
      role: 'staff',
      name: viewer.name || viewer.email,
      email: viewer.email,
      communityIds: 'all',
      propertyId: null,
      properties: [],
      portalUserId: null,
      staffUserId: null,
      secondsCap: SECONDS_CAP.staff,
      actingAs: viewer.acting_as || null,
    };
  }

  if (viewer && viewer.kind === 'board') {
    // A board member is also a homeowner. Attach their own property when their
    // portal session carries one, so "what's my balance" works in the same visit
    // as "what's the reserve position" — one login, two lenses.
    const own = await _ownProperty(req);
    return {
      role: 'board',
      name: viewer.name || viewer.email,
      fullName: own.fullName || viewer.name || null,
      email: viewer.email,
      communityIds: [...(viewer.scope || [])],
      propertyId: own.propertyId,
      properties: own.properties,
      contactId: own.contactId,
      portalUserId: own.portalUserId,
      portalRole: own.portalRole,
      staffUserId: null,
      secondsCap: SECONDS_CAP.board,
      actingAs: viewer.acting_as || null,
    };
  }

  // 2) Homeowner — the portal cookie.
  const own = await _ownProperty(req);
  if (!own.portalUserId) return null;
  return {
    role: 'homeowner',
    name: own.name,
    fullName: own.fullName,
    email: own.email,
    communityIds: _communitiesOf(own.properties),
    propertyId: own.propertyId,
    properties: own.properties,
    contactId: own.contactId,
    portalUserId: own.portalUserId,
    portalRole: own.portalRole,
    staffUserId: null,
    secondsCap: SECONDS_CAP.homeowner,
    actingAs: own.mimic ? { mimic: true } : null,
  };
}

/**
 * When a staff "view as" mimic cookie is active, resolve the visitor as the
 * MIMICKED person and never as staff. Returns null when no mimic is in play.
 *
 * The mimicked user is scoped the same way a real sign-in would be: their board
 * seats if they hold any (a homeowner who sits on a board is both), otherwise
 * their own property and community. Nothing here can widen to 'all'.
 */
async function _mimickedVisitor(req) {
  const own = await _ownProperty(req);
  if (!own.portalUserId || !own.mimic) return null;

  const seats = await _boardSeats(own.email);
  const isBoard = seats.length > 0;
  return {
    role: isBoard ? 'board' : 'homeowner',
    name: own.name,
    fullName: own.fullName,
    email: own.email,
    communityIds: isBoard ? seats : _communitiesOf(own.properties),
    propertyId: own.propertyId,
    properties: own.properties,
    contactId: own.contactId,
    portalUserId: own.portalUserId,
    portalRole: own.portalRole,
    staffUserId: null,
    secondsCap: isBoard ? SECONDS_CAP.board : SECONDS_CAP.homeowner,
    actingAs: { mimic: true, by: own.mimic.email || null },
  };
}

/** Community ids where this email holds an active board seat. Never throws. */
async function _boardSeats(email) {
  if (!email) return [];
  try {
    const { boardCommunitiesForEmail } = require('../portal/board_access');
    return [...(await boardCommunitiesForEmail(email))];
  } catch (err) {
    // Deny rather than widen: an unreadable seat list must never fall back to
    // "everything", it falls back to "just their own property".
    console.warn('[claire/scope] board seat lookup failed:', err.message);
    return [];
  }
}

// The homeowner's own identity + EVERY lot they are authorized for, from the portal
// cookie. Returns an all-null shape when there's no valid portal session (never
// throws: a missing cookie is the normal case for a staff visitor).
//
// properties: [{ id, community_id, community_name, address }], only lots linked to
// this portal user (portal_user_properties, not revoked) whose association's portal is
// open (server-side portal gate). The visit anchors on the first; a homeowner with more
// than one may pick among exactly these (Ed 2026-12-01), never any other lot.
async function _ownProperty(req) {
  const empty = { portalUserId: null, propertyId: null, communityId: null, properties: [], name: null, fullName: null, email: null, contactId: null, mimic: null, portalRole: null };
  let portalUserId = null, mimic = null;
  try {
    const { resolvePortalUser } = require('../../api/portal');
    ({ portalUserId, mimic } = resolvePortalUser(req) || {});
  } catch (err) {
    console.warn('[claire/scope] portal user resolve failed:', err.message);
  }
  if (!portalUserId) return empty;

  const { data: u, error } = await supabase
    .from('portal_users')
    .select('id, email, full_name, status, role, contact_id')
    .eq('id', portalUserId)
    .maybeSingle();
  if (error) { console.warn('[claire/scope] portal_users read failed:', error.message); return empty; }
  if (!u || u.status === 'revoked') return empty;

  const { data: links, error: linkErr } = await supabase
    .from('portal_user_properties')
    .select('property_id, granted_at')
    .eq('portal_user_id', portalUserId)
    .is('revoked_at', null)
    .order('granted_at', { ascending: true })
    .limit(50);
  if (linkErr) console.warn('[claire/scope] property link read failed:', linkErr.message);
  const openIds = links && links.length
    ? await require('../portal/portal_open').openPropertyIds(supabase, links.map((l) => l.property_id), portalUserId) : new Set();
  const order = [...new Set((links || []).map((l) => l.property_id).filter((id) => openIds.has(id)))];
  let properties = [];
  if (order.length) {
    const { data: rows, error: pErr } = await supabase
      .from('properties').select('id, community_id, street_address, communities:community_id(name)').in('id', order);
    if (pErr) console.warn('[claire/scope] property read failed:', pErr.message);
    const byId = new Map((rows || []).map((r) => [r.id, r]));
    properties = order.map((id) => byId.get(id)).filter(Boolean).map((r) => ({
      id: r.id, community_id: r.community_id, community_name: (r.communities && r.communities.name) || null, address: r.street_address || null,
    }));
  }
  const first = properties[0] || null;
  return {
    portalUserId,
    propertyId: first ? first.id : null,
    communityId: first ? first.community_id : null,
    properties,
    name: u.full_name || u.email,
    fullName: u.full_name || null,
    email: u.email,
    contactId: u.contact_id || null,
    mimic: mimic || null,
    portalRole: u.role || null,
  };
}

/** A homeowner's own community set: the associations of their authorized lots. */
function _communitiesOf(properties) {
  return [...new Set((properties || []).map((p) => p.community_id).filter(Boolean))];
}

/**
 * Which of the visitor's OWN lots this visit is about. A visitor may name one of their
 * authorized lots (the property picker) and nothing else; with no lot named, their lot
 * in the requested community, else their first. Returns the lot, or null when the
 * request names a lot (or lot + community pair) outside their authorization: callers
 * answer 403. Staff carry no lots and always get null.
 */
function resolveVisitProperty(visitor, { propertyId, communityId } = {}) {
  if (!visitor) return null;
  const mine = Array.isArray(visitor.properties) ? visitor.properties : [];
  const pid = String(propertyId || '').trim();
  const cid = String(communityId || '').trim();
  if (pid) {
    const hit = mine.find((p) => p.id === pid) || null;
    if (!hit) return null;
    if (cid && hit.community_id !== cid) return null;
    return hit;
  }
  if (cid) return mine.find((p) => p.community_id === cid) || null;
  return mine[0] || null;
}

/** A first name for a greeting, by the shared salutation rule: a person's name, never an email or an entity. */
function greetingFirstName(visitor) {
  if (!visitor) return null;
  try {
    return require('../email/salutation').personFirstNames(visitor.fullName || visitor.name || '') || null;
  } catch (_) { return null; }
}

/**
 * The one community check. Never infer access from the request body — a visitor
 * hands us a community_id and this decides whether they may have it.
 */
function canAccessCommunity(visitor, communityId) {
  if (!visitor || !communityId) return false;
  if (visitor.communityIds === 'all') return true;
  return Array.isArray(visitor.communityIds) && visitor.communityIds.includes(communityId);
}

/**
 * Resolve which community THIS visit is about. Homeowners get theirs and cannot
 * ask for another. Staff/board may name one they're entitled to; if they name
 * nothing and hold exactly one seat, we pick it rather than making them choose.
 * Returns null when the request names a community the visitor may not see —
 * callers must treat null as a 403, not as "unscoped".
 */
function resolveVisitCommunity(visitor, requestedId) {
  if (!visitor) return null;
  const requested = (requestedId || '').trim() || null;
  if (visitor.role === 'homeowner') {
    // Their own associations only (the associations of their authorized lots). A
    // community_id they hold no lot in is refused, never swapped for theirs.
    const own = Array.isArray(visitor.communityIds) ? visitor.communityIds : [];
    if (requested) return own.includes(requested) ? requested : null;
    return own[0] || null;
  }
  if (requested) return canAccessCommunity(visitor, requested) ? requested : null;
  if (Array.isArray(visitor.communityIds) && visitor.communityIds.length === 1) return visitor.communityIds[0];
  return null; // staff/board with many seats must name one
}

module.exports = { resolveVisitor, canAccessCommunity, resolveVisitCommunity, resolveVisitProperty, greetingFirstName, SECONDS_CAP };
