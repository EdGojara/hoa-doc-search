// ============================================================================
// lib/portal/launch_hold.js  (Ed 2026-12-01: the PUBLIC LAUNCH HOLD, enforced)
// ----------------------------------------------------------------------------
// Ed: "Ensure individual invitation buttons cannot bypass the launch hold."
//
// The hold (CLAUDE.md, Ed 2026-11-28) was a standing instruction only. The bulk
// send refused while portal_active was false, but the per-user buttons (create +
// invite, magic link, resend), the renter grant and the sign-in-link request did
// not look at it, and portal_active itself is not a launch approval (Waterview's
// portal is on for internal testing; nobody has released its invitations).
//
// The hold is now a recorded state per association, ON BY DEFAULT:
//   communities.portal_module_config.invitation_release
//     { released: true, released_at, released_by, note, authorization_event_id }
// Absent, malformed, or released !== true  -> the hold is ON.
// Only the owner's release route writes it (POST /api/portal-admin/community/:id/
// invitation-release, requireOwner, recorded in authorization_events as an in_app
// owner decision); every other config write carries it forward unchanged
// (financial_access.carryFinancialStamp), so a tile edit can neither forge nor
// wipe it. Putting the hold back ON is open to staff (the emergency stop).
//
// Every path that creates or sends a homeowner/renter sign-in or invitation link
// asks checkUserLinkAllowed / heldCommunityIds first and refuses while the hold is
// on. FAIL-CLOSED: a lookup error, a user with no association, or an unknown
// association means HELD. Board members, builders and managers are not homeowner
// invitations and keep their own rules. The owner's pilot route (owner-only,
// returns a link for the owner to hand over himself, nothing emailed) is the
// controlled internal test the hold permits, and the pilot homeowner's own
// sign-in request is allowed for the same reason.
// ============================================================================
'use strict';

const KEY = 'invitation_release';

// Roles whose invitation is a homeowner communication under the hold. Fail-closed:
// every role that is not explicitly a non-homeowner role is held.
const NOT_HELD_ROLES = new Set(['board_member', 'builder', 'manager', 'staff', 'admin', 'franchisee']);
function roleIsHeld(role) { return !NOT_HELD_ROLES.has(String(role || '')); }

const HOLD_DETAIL = 'The public launch hold is on for this association: no homeowner invitation or sign-in link can be created or sent until the owner releases invitations for it (Portal adoption, Launch hold).';

/** PURE: is this association's invitation hold released? Anything but an explicit owner release = held. */
function isReleased(community) {
  const cfg = community && community.portal_module_config;
  const r = cfg && typeof cfg === 'object' ? cfg[KEY] : null;
  return !!(r && typeof r === 'object' && r.released === true
    && String(r.released_by || '').trim() && String(r.released_at || '').trim());
}

/** PURE: the hold state the admin screen shows. */
function holdState(community) {
  const r = community && community.portal_module_config && community.portal_module_config[KEY];
  if (isReleased(community)) return { held: false, released_at: r.released_at, released_by: r.released_by, note: r.note || null };
  return { held: true, released_at: null, released_by: null,
    held_again_at: (r && r.held_at) || null, held_again_by: (r && r.held_by) || null };
}

/** PURE: config with the owner's release recorded. */
function releaseConfig(cfg, { by, at, note, eventId }) {
  return { ...(cfg || {}), [KEY]: { released: true, released_by: by, released_at: at, note: note || null, authorization_event_id: eventId || null } };
}

/** PURE: config with the hold back on (keeps who put it back, drops the release). */
function holdConfig(cfg, { by, at }) {
  return { ...(cfg || {}), [KEY]: { released: false, held_by: by, held_at: at } };
}

/**
 * Of communityIds, the ones still HELD. Unknown ids and lookup failures are held.
 * Returns a Set of ids (strings).
 */
async function heldCommunityIds(supabase, communityIds) {
  const ids = [...new Set((communityIds || []).filter(Boolean).map(String))];
  if (!ids.length) return new Set();
  try {
    const { data, error } = await supabase.from('communities').select('id, portal_module_config').in('id', ids);
    if (error) throw new Error(error.message);
    const released = new Set((data || []).filter(isReleased).map((c) => String(c.id)));
    return new Set(ids.filter((id) => !released.has(id)));
  } catch (e) {
    console.warn('[launch_hold] lookup failed (treating as held):', e.message);
    return new Set(ids);
  }
}

// The associations a portal user's sign-in would reach: lots on unrevoked grants,
// plus (renters) open residencies. Throws on a lookup error (caller fails closed).
async function userCommunityIds(supabase, portalUserId) {
  const { data: grants, error: gErr } = await supabase.from('portal_user_properties')
    .select('property_id').eq('portal_user_id', portalUserId).is('revoked_at', null);
  if (gErr) throw new Error(gErr.message);
  const pids = (grants || []).map((g) => g.property_id).filter(Boolean);
  const { data: rs, error: rErr } = await supabase.from('portal_user_residencies')
    .select('property_residencies:residency_id (property_id, end_date)').eq('portal_user_id', portalUserId).is('revoked_at', null);
  if (rErr && !/portal_user_residencies|does not exist|schema cache/i.test(rErr.message || '')) throw new Error(rErr.message);
  for (const r of rs || []) if (r.property_residencies && !r.property_residencies.end_date) pids.push(r.property_residencies.property_id);
  return communitiesOfProperties(supabase, pids);
}

async function communitiesOfProperties(supabase, propertyIds) {
  const ids = [...new Set((propertyIds || []).filter(Boolean).map(String))];
  if (!ids.length) return [];
  const { data, error } = await supabase.from('properties').select('id, community_id').in('id', ids);
  if (error) throw new Error(error.message);
  if ((data || []).length !== ids.length) throw new Error('a granted lot was not found');
  return [...new Set((data || []).map((p) => p.community_id).filter(Boolean).map(String))];
}

/**
 * May a sign-in / invitation link be created or sent for this portal user?
 *   user: { id, role }  (role read when missing)
 *   extraPropertyIds / extraCommunityIds: scope about to be granted in the same request
 * -> { ok: true } | { ok: false, reason, held_community_ids }
 * Non-homeowner roles pass. A held role with no association at all is refused
 * (there is nothing released to invite them to).
 */
async function checkUserLinkAllowed(supabase, user, { extraPropertyIds = [], extraCommunityIds = [] } = {}) {
  try {
    let role = user && user.role;
    if (user && user.id && role === undefined) {
      const { data, error } = await supabase.from('portal_users').select('role').eq('id', user.id).maybeSingle();
      if (error) throw new Error(error.message);
      role = data ? data.role : null;
    }
    if (!roleIsHeld(role)) return { ok: true };
    const comms = new Set((extraCommunityIds || []).filter(Boolean).map(String));
    if (user && user.id) for (const c of await userCommunityIds(supabase, user.id)) comms.add(c);
    for (const c of await communitiesOfProperties(supabase, extraPropertyIds)) comms.add(c);
    if (!comms.size) return { ok: false, reason: 'no_association', held_community_ids: [] };
    const held = await heldCommunityIds(supabase, [...comms]);
    return held.size ? { ok: false, reason: 'launch_hold', held_community_ids: [...held] } : { ok: true };
  } catch (e) {
    console.warn('[launch_hold] check failed (refusing):', e.message);
    return { ok: false, reason: 'launch_hold_check_failed', held_community_ids: [] };
  }
}

/**
 * The homeowner's own sign-in request (/api/portal/request-link): of propertyIds
 * (lots already open for this user), those where a link may be emailed: the
 * association's invitations are released, or this user is on the owner's pilot
 * list there. Returns a Set. Fail-closed: a lookup error returns none.
 */
async function signInAllowedPropertyIds(supabase, propertyIds, portalUserId) {
  const ids = [...new Set((propertyIds || []).filter(Boolean).map(String))];
  if (!ids.length) return new Set();
  try {
    const { isPilotUser } = require('./portal_open');
    const { data, error } = await supabase.from('properties')
      .select('id, communities:community_id(id, portal_module_config)').in('id', ids);
    if (error) throw new Error(error.message);
    return new Set((data || []).filter((p) => p.communities && (isReleased(p.communities) || isPilotUser(p.communities, portalUserId)))
      .map((p) => String(p.id)));
  } catch (e) {
    console.warn('[launch_hold] sign-in check failed (no link):', e.message);
    return new Set();
  }
}

/** The 409 body every refusing route returns. */
function refusal(check) {
  return { error: 'launch_hold', reason: check.reason, held_community_ids: check.held_community_ids || [], detail: HOLD_DETAIL };
}

module.exports = { KEY, isReleased, holdState, releaseConfig, holdConfig, heldCommunityIds, checkUserLinkAllowed, signInAllowedPropertyIds, roleIsHeld, refusal, HOLD_DETAIL };
