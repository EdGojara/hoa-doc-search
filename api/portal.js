// ============================================================================
// Homeowner Portal API
// ----------------------------------------------------------------------------
// Mounted at /api/portal. Powers the showcase landing at /portal.
//
// Auth flow (magic link, no password):
//   POST /request-link    homeowner enters email → token created + emailed
//   POST /consume?token=  link clicked → HMAC cookie set → redirect to /portal
//   GET  /me              read cookie → return user + property + community ctx
//   POST /logout          clear cookie
//
// Cookie scheme (separate from STAFF_GATE used for the staff app):
//   TRUSTED_PORTAL = <portal_user_id>.<timestamp>.<hmac(secret, user_id + ts)>
//
// Hardening:
//   - Tokens single-use (used_at stamped on consume)
//   - 1-hour expiry on tokens, 30-day cookie session
//   - Constant-time HMAC verify
//   - No email enumeration: request-link always returns 200 ok regardless
//     of whether the email is registered
// ============================================================================

const express = require('express');
const crypto = require('crypto');
const { publicUpload } = require('../lib/uploads/public_upload');
const { createClient } = require('@supabase/supabase-js');
const { safeErrorMessage } = require('./_safe_error');
const { sendEmail } = require('../lib/notifications/email');
const { getLivePayload: chamberLive, submitSpeak: chamberSpeak, heartbeat: chamberHeartbeat } = require('./chamber');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const { BEDROCK_MGMT_CO_ID, DEMO_MGMT_CO_ID } = require('../lib/company');

const COOKIE_NAME = 'TRUSTED_PORTAL';
const COOKIE_TTL_DAYS = 30;
// Ed 2026-06-11: bumped from 1 → 2 hours. Real-world feedback (Karla Rutan,
// DRB Group): a 1-hour link can already expire by the time the email
// reaches a busy builder's inbox + they get back to their desk. 2 hours
// covers the typical "I'll get to it after my next call" window without
// extending the attack surface meaningfully.
// 24h, not 2h. (Ed 2026-07-15.)
//
// A 2-hour window assumes email is instant. Corporate mail isn't: DRB's filter
// quarantines, releases on a sweep, and rewrites links — Karla's link issued
// 16:02 was dead by 18:02, and every one of her requests since 6/16 expired
// unused. A link that's reliably dead before the recipient reads it isn't a
// security control, it's an outage, and the "security" it buys is spent on
// someone hammering the request button seven times in fifty minutes.
//
// These stay single-use and are mailed to an address we already verified, which
// is where the actual security lives. The admin invite path has used 7 days for
// months with no issue.
const MAGIC_LINK_TTL_HOURS = 24;

// Mimic session — staff renders the portal as a specific portal_user with
// audit logging. Separate cookie so a staff member's own portal session (if
// any) survives the mimic. 30-min TTL so abandoned sessions auto-expire.
const MIMIC_COOKIE_NAME = 'TRUSTED_PORTAL_MIMIC';
const MIMIC_COOKIE_TTL_MIN = 30;

const router = express.Router();

// Presentation mode. OFF unless a request explicitly asks for it, in which case
// homeowner names, emails, phones and per-account balances are masked SERVER
// SIDE before the response leaves. Staff only, and a non-staff caller passing
// the flag is refused rather than quietly served the real thing.
//
// Ed 2026-08-21: "i need to be able to maintain privacy for the homeowners if
// we go that route" — the route being demoing on Waterview (real, convincing,
// and mostly public information) instead of the fictional community, whose map
// cannot be shown at all. See api/_presentation_mode.js for the reasoning.
//
// resolveUserWithRole is a hoisted function declaration further down this file,
// so referencing it here is fine.
const { presentationMode } = require('./_presentation_mode');
router.use(presentationMode(resolveUserWithRole));

// SINGLE SOURCE OF TRUTH for "which submission page does each builder land on."
// Keyed on builder_companies.company_name; value MUST be a real route in
// server.js. Used by /api/portal/me (real builder sessions) AND the builder
// dashboard's "New submission" link via my-submissions (incl. manager preview,
// which is what was sending Lennar previews to the DRB page — 2026-06-29).
// Add a line when onboarding a new builder/community pair.
const BUILDER_LANDING_URLS = {
  'DRB Group': '/builders/august-meadows-drb',
  'Lennar':    '/builders/still-creek-lennar',
};
// First matching company wins; fall back to the dashboard so a builder is never
// dead-ended.
function resolveBuilderLandingUrl(companyNames) {
  for (const name of (companyNames || [])) {
    if (BUILDER_LANDING_URLS[name]) return BUILDER_LANDING_URLS[name];
  }
  return '/builder-dashboard.html';
}

// ----------------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------------

// The HMAC key that signs BOTH portals' session cookies (the board portal reuses
// this same cookie via resolvePortalUser). The old fallback chain ended in a
// literal 'fallback-do-not-use' — if neither env var was set, every cookie was
// forgeable with a known constant — and used the service-role key (SUPABASE_KEY)
// as the signing secret, which is key reuse. Now: prefer a dedicated secret,
// keep STAFF_PASSWORD as the compatibility fallback so LIVE 30-day sessions
// still verify (no mass logout), drop the forgeable constant, and FAIL LOUD if
// nothing is configured rather than silently signing with a guessable key.
// (Ed 2026-07-28, portal-hardening.)
const PORTAL_SECRET = process.env.PORTAL_COOKIE_SECRET || process.env.STAFF_PASSWORD || process.env.SUPABASE_KEY || null;
if (!PORTAL_SECRET) {
  console.error('[portal] SECURITY: no PORTAL_COOKIE_SECRET or STAFF_PASSWORD set — portal/board cookies cannot be signed securely and sign-in will refuse.');
} else if (!process.env.PORTAL_COOKIE_SECRET && !process.env.STAFF_PASSWORD) {
  console.warn('[portal] Signing portal cookies with SUPABASE_KEY (service-role key reuse). Set PORTAL_COOKIE_SECRET to a dedicated random value.');
}

function portalSecret() {
  if (!PORTAL_SECRET) {
    throw new Error('Portal cookie secret not configured — set PORTAL_COOKIE_SECRET. Refusing to sign a session cookie with a guessable key.');
  }
  return PORTAL_SECRET;
}

function signCookie(portalUserId) {
  const ts = Date.now().toString();
  const sig = crypto.createHmac('sha256', portalSecret())
    .update(`${portalUserId}.${ts}`)
    .digest('hex');
  return `${portalUserId}.${ts}.${sig}`;
}

function verifyCookie(token) {
  if (!token) return null;
  const parts = String(token).split('.');
  if (parts.length !== 3) return null;
  const [portalUserId, ts, sig] = parts;
  if (!ts || !/^\d+$/.test(ts)) return null;
  const age = Date.now() - Number(ts);
  if (age > COOKIE_TTL_DAYS * 86400 * 1000) return null;
  const expected = crypto.createHmac('sha256', portalSecret())
    .update(`${portalUserId}.${ts}`)
    .digest('hex');
  try {
    if (sig.length !== expected.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(expected, 'hex'))) return null;
  } catch (_) { return null; }
  return portalUserId;
}

function readCookie(req, name) {
  const raw = req.headers.cookie || '';
  const m = raw.match(new RegExp(`(?:^|; )${name}=([^;]+)`));
  return m ? decodeURIComponent(m[1]) : null;
}

function setPortalCookie(res, value) {
  const maxAge = COOKIE_TTL_DAYS * 24 * 60 * 60;
  res.setHeader('Set-Cookie',
    `${COOKIE_NAME}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}; Secure`);
}

function clearPortalCookie(res) {
  res.setHeader('Set-Cookie',
    `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

// Mimic cookie helpers. Format: <portal_user_id>.<staff_email_b64>.<ts>.<hmac>
// Same secret as portal cookie. 30-min TTL.
function signMimicCookie(portalUserId, staffEmail) {
  const ts = Date.now().toString();
  const emailB64 = Buffer.from(String(staffEmail), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', portalSecret())
    .update(`${portalUserId}.${emailB64}.${ts}.mimic`)
    .digest('hex');
  return `${portalUserId}.${emailB64}.${ts}.${sig}`;
}

function verifyMimicCookie(token) {
  if (!token) return null;
  const parts = String(token).split('.');
  if (parts.length !== 4) return null;
  const [portalUserId, emailB64, ts, sig] = parts;
  if (!ts || !/^\d+$/.test(ts)) return null;
  const age = Date.now() - Number(ts);
  if (age > MIMIC_COOKIE_TTL_MIN * 60 * 1000) return null;
  const expected = crypto.createHmac('sha256', portalSecret())
    .update(`${portalUserId}.${emailB64}.${ts}.mimic`)
    .digest('hex');
  try {
    if (sig.length !== expected.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(expected, 'hex'))) return null;
  } catch (_) { return null; }
  let staffEmail = '';
  try { staffEmail = Buffer.from(emailB64, 'base64url').toString('utf8'); } catch (_) { return null; }
  return {
    portal_user_id: portalUserId,
    staff_email: staffEmail,
    started_at: new Date(Number(ts)).toISOString(),
    expires_at: new Date(Number(ts) + MIMIC_COOKIE_TTL_MIN * 60 * 1000).toISOString(),
  };
}

function setMimicCookie(res, value) {
  const maxAge = MIMIC_COOKIE_TTL_MIN * 60;
  res.setHeader('Set-Cookie',
    `${MIMIC_COOKIE_NAME}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}; Secure`);
}

function clearMimicCookie(res) {
  res.setHeader('Set-Cookie',
    `${MIMIC_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

// Resolve effective portal user. Mimic cookie takes precedence when present
// (and valid) so staff sees the portal AS the target homeowner.
function resolvePortalUser(req) {
  const mimicCookieValue = readCookie(req, MIMIC_COOKIE_NAME);
  const mimic = mimicCookieValue ? verifyMimicCookie(mimicCookieValue) : null;
  if (mimic) return { portalUserId: mimic.portal_user_id, mimic };
  const cookieValue = readCookie(req, COOKIE_NAME);
  const portalUserId = verifyCookie(cookieValue);
  return { portalUserId, mimic: null };
}

// ============================================================================
// RENTER PORTAL ENFORCEMENT (Ed 2026-06-08, migration 186)
// ----------------------------------------------------------------------------
// Capability matrix lives in the migration comment. Two helpers here:
//
//   resolveUserWithRole(req)
//       Same as resolvePortalUser but ALSO fetches the user's role + status.
//       Returns null and sends 401 if not signed in OR session invalid.
//       Use at the top of any endpoint that needs role-aware behavior.
//
//   assertOwnerLikeRole(req, res)
//       Hard gate. Returns the user if their role is in ('homeowner',
//       'board_member', 'staff', 'admin') — i.e., anyone who can see
//       owner-class data (AR, violations, ACC, financials, meetings).
//       Sends 403 and returns null for 'renter', 'builder', 'franchisee'.
//
// Pattern at sensitive endpoints:
//   const user = await assertOwnerLikeRole(req, res);
//   if (!user) return;
// ============================================================================
const OWNER_LIKE_ROLES = new Set(['homeowner', 'board_member', 'staff', 'admin', 'manager']);

async function resolveUserWithRole(req, res) {
  const { portalUserId, mimic } = resolvePortalUser(req);
  if (!portalUserId) {
    if (res) res.status(401).json({ error: 'not_signed_in' });
    return null;
  }
  try {
    const { data: user } = await supabase
      .from('portal_users')
      .select('id, email, role, status, full_name, contact_id')
      .eq('id', portalUserId)
      .single();
    if (!user || user.status === 'revoked') {
      if (res) {
        clearPortalCookie(res);
        res.status(401).json({ error: 'session_invalid' });
      }
      return null;
    }
    return { user, mimic };
  } catch (e) {
    if (res) res.status(500).json({ error: 'session_lookup_failed' });
    return null;
  }
}

async function assertOwnerLikeRole(req, res) {
  const resolved = await resolveUserWithRole(req, res);
  if (!resolved) return null;
  if (!OWNER_LIKE_ROLES.has(resolved.user.role)) {
    res.status(403).json({
      error: 'role_not_authorized',
      role: resolved.user.role,
      message: 'Renters cannot access this resource. If you are the owner and this is an error, contact Bedrock.',
    });
    return null;
  }
  return resolved;
}

// ----------------------------------------------------------------------------
// resolveScopedProperty(req, supabase, user)
// ----------------------------------------------------------------------------
// Single helper that resolves "which property are we serving data for?"
// across the OWNER path (portal_user_properties) and the MANAGER path
// (portal_manager_scope + ?property_id query param).
//
// Returns:
//   { property: { id, street_address, vantaca_account_id, community_id,
//                 communities: { id, name, slug, hoa_legal_name } } | null,
//     allProperties: array,   // empty for managers (no fixed scope list)
//     isManager: boolean }
//
// Per-endpoint code reads property.id / vantaca_account_id / community_id
// from this without caring whether the user is an owner or a manager.
// ----------------------------------------------------------------------------
// A lot on a verified ledger with no rows for the current owner owes nothing:
// zero-balance lots got no opening row at conversion, and a buyer's tenure starts
// empty (the seller's rows never carry over). Shown as $0.00 as of the date the
// owner verified the ledger complete through, or, for a stamp written before that
// date was required, the day the owner verified the balances (balance_as_of, Ed
// 2026-11-29). Only when balances are verified for the association and the lot is
// on that ledger (has its account); with no verification nothing is claimed.
// (Ed 2026-11-27 balance review.)
function noActivityZeroBalance(prop, access) {
  const asOf = access && (access.ledger_through || access.balance_as_of);
  if (!access || !access.balance || !asOf) return null;
  if (!prop || !prop.vantaca_account_id) return null;
  return { as_of: asOf, source: 'no_activity_verified_ledger' };
}

// E1 (Ed 2026-11-27): Pay shows only if the stored connected account exists in this
// Stripe mode and takes charges (a sandbox account stored 'enabled' is not ready under
// the live key). Cached briefly; fails closed. Shared by /me and /balance so the two
// Pay buttons can never disagree. Mutates access.payments / access.reason.
async function applyConnectedAccountCheck(access, community, where) {
  if (!access || !access.payments) return access;
  if (!community || !community.stripe_connected_account_id) { access.payments = false; access.reason = 'stripe_not_ready'; return access; }
  try {
    const CAC = require('../lib/payments/connected_account_check');
    const chk = await CAC.checkConnectedAccount(require('../lib/payments/stripe'), community.stripe_connected_account_id,
      { mode: require('../lib/payments/stripe_mode').stripeMode() });
    if (CAC.paymentRefusalFor(chk, community)) { access.payments = false; access.reason = 'stripe_not_ready'; }
  } catch (e) {
    console.warn(`[portal] ${where} connected account check failed (Pay hidden):`, e.message);
    access.payments = false; access.reason = 'stripe_not_ready';
  }
  return access;
}

async function resolveScopedProperty(req, supabase, user) {
  const isManager = user.role === 'manager';
  const requestedPropertyId = String(req.query?.property_id || '').trim();

  if (isManager) {
    if (!requestedPropertyId) {
      return { property: null, allProperties: [], isManager: true };
    }
    // Verify the property is in the manager's scope
    const { data: pickedProp } = await supabase
      .from('properties')
      .select(`
        id, street_address, lot_number, vantaca_account_id, community_id,
        communities:community_id (id, name, slug, hoa_legal_name)
      `)
      .eq('id', requestedPropertyId)
      .maybeSingle();
    if (!pickedProp) return { property: null, allProperties: [], isManager: true };

    const { data: scopeRows } = await supabase
      .from('portal_manager_scope')
      .select('community_id')
      .eq('portal_user_id', user.id)
      .is('revoked_at', null);
    const portfolioWide = (scopeRows || []).some(s => s.community_id === null);
    if (!portfolioWide) {
      const allowed = new Set((scopeRows || []).map(s => s.community_id).filter(Boolean));
      if (!allowed.has(pickedProp.community_id)) {
        return { property: null, allProperties: [], isManager: true, error: 'property_outside_manager_scope' };
      }
    }
    return { property: pickedProp, allProperties: [], isManager: true };
  }

  // OWNER path — pull from portal_user_properties
  const { data: scopes } = await supabase
    .from('portal_user_properties')
    .select(`
      property_id,
      properties:property_id (
        id, street_address, lot_number, vantaca_account_id, community_id,
        communities:community_id (id, name, slug, hoa_legal_name, portal_active, is_demo, portal_module_config)
      )
    `)
    .eq('portal_user_id', user.id)
    .is('revoked_at', null);
  // Multi-lot verification (Ed 2026-12-01): a second or later lot with no verified
  // identity link is inert, so it is dropped here (lib/portal/multi_lot_access.js).
  await require('../lib/portal/multi_lot_access').dropInertGrants(supabase, user.id, scopes);

  // Server-side portal gate: only lots whose association's portal is open.
  const { isOpenCommunity } = require('../lib/portal/portal_open');
  const linked = (scopes || []).map(s => s.properties).filter(Boolean);
  const openProps = linked.filter((p) => isOpenCommunity(p.communities, user.id));
  // A grant is history, not ownership (Ed 2026-12-01): serve only lots the user
  // still owns (open ownership on the lot's current tenure). lib/portal/owner_access.js.
  const allowed = await require('../lib/portal/owner_access').authorizedPropertyIds(supabase, user, openProps.map((p) => p.id));
  const props = openProps.filter((p) => allowed.has(String(p.id)));
  if (!props.length) return { property: null, allProperties: [], isManager: false, portalClosed: linked.length > 0 && !openProps.length };

  const focus = (requestedPropertyId && props.find(p => String(p.id) === requestedPropertyId)) || props[0];
  return { property: focus, allProperties: props, isManager: false };
}

// The Make a Payment button's answer for one lot (Ed 2026-12-04): the SAME
// lib/payments/homeowner_checkout.paymentAccess the /pay routes use, on the same
// inputs (the lot id, resolved through resolveScopedProperty), so the button and
// the Pay page never disagree. Fails closed to 'none' with the generic message.
async function paymentAccessForLot(user, mimic, propertyId) {
  const HC = require('../lib/payments/homeowner_checkout');
  try {
    const scoped = await resolveScopedProperty({ query: propertyId ? { property_id: String(propertyId) } : {} }, supabase, user);
    return HC.accessForClient(HC.paymentAccess({ user, mimic, scoped, propertyId }));
  } catch (e) {
    console.warn('[portal] payment access check failed (no Pay button):', e.message);
    return HC.accessForClient(HC.noPaymentAccess('payment_access_unavailable'));
  }
}

function makeMagicToken() {
  return crypto.randomBytes(32).toString('hex');
}

function magicLinkUrl(req, token, { builder = false } = {}) {
  // PUBLIC_PORTAL_URL when set, else portal.bedrocktxai.com; a builder's link keeps the request's host (lib/portal/public_host).
  return `${require('../lib/portal/public_host').portalLinkBase(req, process.env, { builder })}/portal-login.html?token=${token}`;
}

async function logAudit(action, opts = {}) {
  try {
    await supabase.from('portal_audit_log').insert({
      portal_user_id: opts.portal_user_id || null,
      action,
      resource_type: opts.resource_type || null,
      resource_id: opts.resource_id || null,
      ip_address: opts.ip_address || null,
      user_agent: opts.user_agent || null,
      performed_by: opts.performed_by || null,
      notes: opts.notes || null,
    });
  } catch (_) { /* non-fatal */ }
}

// ----------------------------------------------------------------------------
// In-memory rate limiter for /request-link
// ----------------------------------------------------------------------------
// Why in-memory not Redis: at current scale (~few hundred homeowners across
// 7 communities), magic-link request volume is tiny. An in-memory Map with
// periodic prune handles 100K req/hr trivially while adding zero new deps.
// When/if trustEd scales to franchise / multi-instance, this would be the
// time to swap in Redis — the abstraction below makes that a one-function
// change.
//
// Throttle is keyed by email (the abuse vector — attacker spams a target
// email to either DoS them with link emails or fish the response timing).
// Also tracks per-IP as a secondary signal so an attacker can't trivially
// rotate emails from one host.
//
// Limits (configurable via env):
//   RATELIMIT_PORTAL_PER_EMAIL_HOUR  default 5
//   RATELIMIT_PORTAL_PER_IP_HOUR     default 20
// Both windows are rolling 60-minute.
// ----------------------------------------------------------------------------
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000; // 1 hour
const RATE_LIMIT_PER_EMAIL = Number(process.env.RATELIMIT_PORTAL_PER_EMAIL_HOUR || 5);
const RATE_LIMIT_PER_IP = Number(process.env.RATELIMIT_PORTAL_PER_IP_HOUR || 20);
const _rateLimitHits = new Map(); // key -> [ts1, ts2, ...]
let _rateLimitLastPrune = Date.now();

/** Check whether `key` has exceeded `limit` hits within the rolling window.
 *  Returns { allowed: bool, retryAfterSeconds: number }. Increments the
 *  count if allowed (side-effecting on purpose — simpler call sites). */
// The caller's address for rate limits (Ed 2026-12-02). Render serves this app
// behind Cloudflare: Cloudflare sets True-Client-IP / CF-Connecting-IP to the real
// visitor (it overwrites any value a client sends), while req.ip is a Render proxy
// node and the last X-Forwarded-For entry is a Cloudflare edge, both of which vary
// per request (measured 12/2 with /api/portal-admin/request-ip-headers). Limits
// keyed on either never held.
function _clientIp(req) {
  const h = (req && req.headers) || {};
  const v = String(h['true-client-ip'] || h['cf-connecting-ip'] || '').trim();
  if (v) return v;
  const parts = String(h['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean);
  return parts.length ? parts[0] : (req.ip || 'unknown');
}

function _consumeRateLimit(key, limit) {
  const now = Date.now();
  // Periodic prune to prevent unbounded growth (run at most once / 5 min)
  if (now - _rateLimitLastPrune > 5 * 60 * 1000) {
    for (const [k, hits] of _rateLimitHits.entries()) {
      const recent = hits.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
      if (recent.length === 0) _rateLimitHits.delete(k);
      else _rateLimitHits.set(k, recent);
    }
    _rateLimitLastPrune = now;
  }
  const existing = (_rateLimitHits.get(key) || []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (existing.length >= limit) {
    const oldestMs = Math.min(...existing);
    const retryAfterSeconds = Math.ceil((RATE_LIMIT_WINDOW_MS - (now - oldestMs)) / 1000);
    return { allowed: false, retryAfterSeconds: Math.max(retryAfterSeconds, 1) };
  }
  existing.push(now);
  _rateLimitHits.set(key, existing);
  return { allowed: true, retryAfterSeconds: 0 };
}

// ============================================================================
// POST /api/portal/demo-sign-in
// Body: { persona: 'bob' | 'sunny' | 'byron' | ... }
//
// Issues a portal session cookie for a Drama Creek Estates demo persona
// WITHOUT the magic-link email round trip. Used by /try-the-demo so
// prospects (and Ed) can click "Try as homeowner" and land in the portal
// immediately, no email delivery needed.
//
// HARD SAFETY: this endpoint refuses to issue a session for any portal
// user whose scope reaches a non-demo community. The is_demo flag on the
// community is the only ticket through. A misconfiguration that attached
// a Waterview property to a "demo" persona would NOT silently expose
// Waterview — the endpoint returns 403 instead.
//
// Rate-limit posture: leaving the endpoint open at the API layer because
// (a) it cannot escalate to a real community, (b) demo logins are a
// feature signal we want to measure. If abuse shows up in logs, add a
// per-IP token bucket here.
// ============================================================================
router.post('/demo-sign-in', express.json({ limit: '1kb' }), async (req, res) => {
  try {
    const personaRaw = String(req.body?.persona || '').toLowerCase().trim();
    // Persona keys are lowercase letters only, 1-30 chars (matches our seed
    // pattern). Anything else is malformed.
    if (!/^[a-z]{1,30}$/.test(personaRaw)) {
      return res.status(400).json({ error: 'persona_required' });
    }
    const email = `${personaRaw}@dramacreekhoa.demo`;

    const { data: user } = await supabase
      .from('portal_users')
      .select('id, email, role, status, full_name')
      .eq('email', email)
      .eq('management_company_id', BEDROCK_MGMT_CO_ID)
      .maybeSingle();

    if (!user) return res.status(404).json({ error: 'unknown_persona' });
    if (user.status === 'revoked') return res.status(403).json({ error: 'persona_inactive' });

    // SAFETY: verify the user's reachable communities are ALL is_demo=TRUE.
    // Schema-cache-resilient pattern (Ed 2026-06-08): pull community IDs
    // through both scope tables WITHOUT asking PostgREST for is_demo in the
    // nested select (that's the column the cache may not know yet — same
    // issue that broke /me). Then check each ID against a hardcoded demo
    // allowlist + a fallback direct lookup.
    const [{ data: propScopes }, { data: commScopes }] = await Promise.all([
      supabase
        .from('portal_user_properties')
        .select('property:property_id (community_id)')
        .eq('portal_user_id', user.id)
        .is('revoked_at', null),
      supabase
        .from('portal_user_communities')
        .select('community_id')
        .eq('portal_user_id', user.id)
        .is('revoked_at', null),
    ]);

    const reachableCommunityIds = [
      ...(propScopes || []).map(s => s.property?.community_id),
      ...(commScopes || []).map(s => s.community_id),
    ].filter(Boolean);

    if (!reachableCommunityIds.length) {
      return res.status(403).json({ error: 'persona_no_scope' });
    }

    // For each reachable community, verify it is a demo organization by a DIRECT,
    // fail-closed lookup (is_demo=true OR the dedicated demo tenant). No hardcoded
    // UUID list, and deliberately not the cached predicate: a security gate must
    // read live state, never a possibly-stale cache. If ANY community resolves to
    // non-demo (or is unverifiable), refuse. This preserves the exact prior
    // strictness while generalizing to every demo organization.
    for (const cid of reachableCommunityIds) {
      try {
        const { data: row } = await supabase
          .from('communities')
          .select('is_demo, management_company_id')
          .eq('id', cid)
          .maybeSingle();
        if (row && (row.is_demo === true || row.management_company_id === DEMO_MGMT_CO_ID)) continue;
      } catch (e) {
        /* fall through to refusal */
      }
      console.warn(`[portal demo-sign-in] REFUSED — persona "${personaRaw}" reaches non-demo community ${cid}`);
      return res.status(403).json({ error: 'persona_not_demo_scoped' });
    }

    // Touch login tracking (same shape as /consume, abbreviated)
    try {
      const { data: lp } = await supabase
        .from('portal_users')
        .select('login_count, first_login_at')
        .eq('id', user.id)
        .single();
      const updatePayload = {
        status: user.status === 'invited' ? 'active' : user.status,
        last_login_at: new Date().toISOString(),
        login_count: Number(lp?.login_count || 0) + 1,
      };
      if (!lp?.first_login_at) updatePayload.first_login_at = new Date().toISOString();
      await supabase.from('portal_users').update(updatePayload).eq('id', user.id);
    } catch (_) { /* non-fatal */ }

    await logAudit('demo_sign_in', {
      portal_user_id: user.id,
      ip_address: req.ip,
      user_agent: req.headers['user-agent'] || null,
    });

    setPortalCookie(res, signCookie(user.id));

    return res.json({
      ok: true,
      persona: personaRaw,
      full_name: user.full_name,
      role: user.role,
      // Board members default to the board portal; homeowners to /portal.
      // Caller may follow this hint or override.
      redirect: user.role === 'board_member' ? '/board-portal' : '/portal',
    });
  } catch (err) {
    console.error('[portal] demo-sign-in failed:', err.message);
    return res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ============================================================================
// FIRST-TIME REGISTRATION / NO EMAIL ON FILE (Ed 2026-12-02)
// lib/portal/access_request.js decides everything; these routes only rate-limit
// and answer. Nothing here grants access from the form alone, and nothing here
// reveals whether the details matched (Ed: "no disclosure before identity is
// verified"): every submit gets the same answer and the same next screen; on a
// full match the code has already been texted to the phone on file.
// There is NO public association list (Ed 2026-12-02): the property is found
// from the account number and the address together.
//   POST /api/portal/access-request           submit (name, address, account number, email, phone?)
//   POST /api/portal/access-request/send-code send a new code (same answer either way)
//   POST /api/portal/access-request/verify    check the code; apply access
// ============================================================================
const ACCESS_REQUEST_PER_IP = Number(process.env.RATELIMIT_ACCESS_REQUEST_PER_IP_HOUR || 6);
const ACCESS_CODE_PER_IP = Number(process.env.RATELIMIT_ACCESS_CODE_PER_IP_HOUR || 12);
const ACCESS_RECEIVED = 'Thank you. If the details match our records, we have texted a six digit code to the phone number on file for the owner of this property. Enter it below. If no code arrives, our team will follow up with you, usually within two business days.';
const ACCESS_FIELD_ERRORS = new Set(['name_required', 'address_required', 'account_number_required', 'email_invalid']);
// A request id the requester holds back is minted for every submit, matched or not,
// so the next screen is the same. Unmatched ids simply never verify.

router.post('/access-request', express.json({ limit: '8kb' }), async (req, res) => {
  try {
    const ip = _consumeRateLimit(`access_request:ip:${_clientIp(req)}`, ACCESS_REQUEST_PER_IP);
    if (!ip.allowed) { res.setHeader('Retry-After', String(ip.retryAfterSeconds)); return res.status(429).json({ error: 'too_many_requests', detail: 'Too many requests from this connection. Please try again later or call (832) 588-2485.' }); }
    const AR = require('../lib/portal/access_request');
    const v = AR.validateRequest(req.body || {});
    if (!v.ok && ACCESS_FIELD_ERRORS.has(v.error)) return res.status(400).json({ error: v.error });
    if (!v.ok) {   // honeypot: the same answer, nothing recorded
      console.warn(`[portal] access request dropped (${v.error})`);
      return res.json({ ok: true, request_id: require('crypto').randomUUID(), message: ACCESS_RECEIVED });
    }
    const r = await AR.submitRequest(supabase, req.body || {}, { ip: req.ip || null });
    console.log(`[portal] access request ${r.request_id.slice(0, 8)} recorded (${r.route})`);
    res.json({ ok: true, request_id: r.request_id, message: ACCESS_RECEIVED });
  } catch (err) {
    console.error('[portal] access request failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

router.post('/access-request/send-code', express.json({ limit: '2kb' }), async (req, res) => {
  try {
    const ip = _consumeRateLimit(`access_code:ip:${_clientIp(req)}`, ACCESS_CODE_PER_IP);
    if (!ip.allowed) { res.setHeader('Retry-After', String(ip.retryAfterSeconds)); return res.status(429).json({ error: 'too_many_requests' }); }
    const AR = require('../lib/portal/access_request');
    const r = await AR.sendCode(supabase, String((req.body && req.body.request_id) || ''));
    if (!r.ok) console.log(`[portal] access request resend: ${r.error}`);
    res.json({ ok: true, message: 'If the details matched our records, a new code is on its way to the phone number on file. Otherwise our team will follow up with you.' });
  } catch (err) {
    console.error('[portal] access request send-code failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

router.post('/access-request/verify', express.json({ limit: '2kb' }), async (req, res) => {
  try {
    const ip = _consumeRateLimit(`access_code:ip:${_clientIp(req)}`, ACCESS_CODE_PER_IP);
    if (!ip.allowed) { res.setHeader('Retry-After', String(ip.retryAfterSeconds)); return res.status(429).json({ error: 'too_many_requests' }); }
    const AR = require('../lib/portal/access_request');
    const r = await AR.verifyCode(supabase, String((req.body && req.body.request_id) || ''), String((req.body && req.body.code) || ''));
    if (!r.ok) {
      // Wrong code, expired code, no code ever sent, unknown request: one answer.
      return res.status(400).json({ error: 'code_not_accepted', detail: 'That code was not accepted. Check it and try again, or ask for a new code. If you did not receive a code, our team will follow up with you.' });
    }
    res.json({ ok: true, next: r.held ? 'wait_launch' : 'sign_in',
      message: r.held
        ? 'You are verified. Your portal access starts when your association moves to the new portal. We will let you know the date. You will then sign in with this email address.'
        : 'You are verified. You can now sign in: enter this email address on the sign-in page and we will send you a link.' });
  } catch (err) {
    console.error('[portal] access request verify failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ============================================================================
// POST /api/portal/request-link
// Body: { email }
// Anti-enumeration: always returns { ok: true } whether or not the email is on file.
// ============================================================================
router.post('/request-link', express.json({ limit: '8kb' }), async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!email || !email.includes('@')) {
      // Don't reveal what's wrong — same shape as success
      return res.json({ ok: true });
    }

    // ---- Rate limiting (per email + per IP) ----
    // Email throttle is the primary defense (abuse vector: spam a target's
    // inbox with link emails). IP throttle catches an attacker rotating
    // emails from one host. BOTH must pass.
    //
    // On throttle: still return 200 with { ok: true } shape so we don't
    // leak which limit fired, but set Retry-After header for legitimate
    // clients that respect it. Log a warn for visibility — if these fire
    // frequently for a real user, the limits are too tight.
    const ipKey = `ip:${_clientIp(req)}`;
    const emailKey = `email:${email}`;
    const ipCheck = _consumeRateLimit(ipKey, RATE_LIMIT_PER_IP);
    const emailCheck = _consumeRateLimit(emailKey, RATE_LIMIT_PER_EMAIL);
    if (!ipCheck.allowed || !emailCheck.allowed) {
      const retry = Math.max(ipCheck.retryAfterSeconds, emailCheck.retryAfterSeconds);
      console.warn(`[portal] rate-limited request-link email=${email.slice(0, 3)}*** ip=${(req.ip || '').slice(0, 7)}*** retry=${retry}s`);
      res.setHeader('Retry-After', String(retry));
      // Still 200 with anti-enumeration shape — the attacker can't tell us
      // apart from a fresh request. Retry-After leaks nothing useful.
      return res.json({ ok: true });
    }

    // Find a portal_user with that email
    const { data: user } = await supabase
      .from('portal_users')
      .select('id, email, full_name, role, status')
      .eq('management_company_id', BEDROCK_MGMT_CO_ID)
      .eq('email', email)
      .maybeSingle();

    if (!user || user.status === 'revoked') {
      // Silent — no enumeration
      return res.json({ ok: true });
    }

    // Public launch hold (Ed 2026-11-27): an account that exists silently for an
    // association that is not open (portal off, not on its pilot) must not
    // receive a sign-in email; that would be a homeowner communication before
    // launch. Same answer as "not on file", so nothing is revealed. Board
    // members, builders and managers keep their own access rules.
    if (user.role === 'homeowner' || user.role === 'renter') {
      try {
        const { openPropertyIds } = require('../lib/portal/portal_open');
        const ids = [];
        const { data: grants, error: gErr } = await supabase.from('portal_user_properties')
          .select('property_id').eq('portal_user_id', user.id).is('revoked_at', null);
        if (gErr) throw gErr;
        for (const g of grants || []) ids.push(g.property_id);
        if (user.role === 'renter') {
          const { data: rs, error: rErr } = await supabase.from('portal_user_residencies')
            .select('property_residencies:residency_id (property_id, end_date)')
            .eq('portal_user_id', user.id).is('revoked_at', null);
          if (rErr) throw rErr;
          for (const r of rs || []) if (r.property_residencies && !r.property_residencies.end_date) ids.push(r.property_residencies.property_id);
        }
        const open = await openPropertyIds(supabase, ids, user.id);
        if (!open.size) {
          console.log(`[portal] request-link: no open association for ${user.role} ${user.id.slice(0, 8)}; no email sent (launch hold)`);
          return res.json({ ok: true });
        }
        // An open portal is not a launch approval (Ed 2026-12-01): the email goes
        // only where the owner released invitations, or to his pilot homeowner.
        const released = await require('../lib/portal/launch_hold').signInAllowedPropertyIds(supabase, [...open], user.id);
        if (!released.size) {
          console.log(`[portal] request-link: launch hold on for ${user.role} ${user.id.slice(0, 8)}; no email sent`);
          return res.json({ ok: true });
        }
      } catch (e) {
        // Fail closed: when we cannot tell, do not email.
        console.warn('[portal] request-link open-association check failed (no email sent):', e.message);
        return res.json({ ok: true });
      }
    } else {
      // Board / builder accounts (Ed 2026-12-01): one whose only reach is homeowner
      // lots in a held association is held exactly like a homeowner. With board
      // access the link is for the board portal; held lots stay inert at read time
      // (lib/portal/launch_hold.js heldLotIdsForUser). Same silent answer.
      const chk = await require('../lib/portal/launch_hold').checkUserLinkAllowed(supabase, { id: user.id, role: user.role, email: user.email });
      if (!chk.ok) {
        console.log(`[portal] request-link: launch hold on for ${user.role} ${user.id.slice(0, 8)} (homeowner lots only); no email sent`);
        return res.json({ ok: true });
      }
    }

    // Issue token
    const token = makeMagicToken();
    const expiresAt = new Date(Date.now() + MAGIC_LINK_TTL_HOURS * 60 * 60 * 1000).toISOString();
    await supabase.from('portal_magic_links').insert({
      portal_user_id: user.id,
      token,
      purpose: 'login',
      expires_at: expiresAt,
    });

    // Send the email. A builder is not a homeowner — Karla Rutan (DRB) has been
    // getting "your community's homeowner portal" for a builder submissions
    // portal. (Ed 2026-07-15.)
    const isBuilder = user.role === 'builder';
    // The sign-in email (Ed 2026-12-04): the invitation's voice, "Homeowner Portal", the link's real lifetime.
    const url = magicLinkUrl(req, token, { builder: isBuilder });
    const mail = require('../lib/email/homeowner_portal_emails').signin({ toName: user.full_name, link: url, builder: isBuilder, hours: MAGIC_LINK_TTL_HOURS });
    const send = await sendEmail({
      to: user.email,
      subject: mail.subject,
      html: mail.html,
      text: mail.text,
      tags: [
        { name: 'module', value: 'portal_auth' },
        { name: 'event', value: 'magic_link_sent' },
      ],
    });

    // Record what ACTUALLY happened. Logging 'magic_link_sent' on a send that
    // failed is how Karla ended up requesting seven links in fifty minutes while
    // our own audit trail insisted we'd sent them. The response stays {ok:true}
    // either way — telling an unauthenticated caller "that send failed" would
    // confirm the address exists — but staff must be able to see the failure.
    if (send && send.ok) {
      await logAudit('magic_link_sent', { portal_user_id: user.id, ip_address: req.ip, notes: `id=${send.vendor_message_id || '?'}` });
    } else {
      await logAudit('magic_link_send_failed', { portal_user_id: user.id, ip_address: req.ip, notes: `error=${(send && send.error) || 'unknown'}` });
    }

    res.json({ ok: true });
  } catch (err) {
    console.error('[portal] request-link failed:', err.message);
    // Even on error, return ok shape to avoid leaking signal
    res.json({ ok: true });
  }
});

// ============================================================================
// POST /api/portal/board-login-link   (admin only; does NOT email)
// ----------------------------------------------------------------------------
// The board-access "build it, don't invite yet" step (Ed 2026-07-27). Given a
// board member's email (must be on an active board_members seat), ensure a board
// portal_user exists and return a single-use sign-in URL — NOT emailed. Ed can
// open it himself to test the board experience (scoped to that member's
// community), or we wire a "Send invite" button when it's time to release. A
// real invite flow (rate-limited email) is /request-link, unchanged.
// ============================================================================
router.post('/board-login-link', express.json({ limit: '4kb' }), async (req, res) => {
  try {
    const { getActingUser } = require('./_acting_user');
    const actor = await getActingUser(req);
    if (!actor || !['admin', 'staff', 'manager'].includes(actor.role)) return res.status(403).json({ error: 'forbidden' });
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!email || !email.includes('@')) return res.status(400).json({ error: 'email_required' });
    // Must be an ACTIVE board member — that's what grants the board scope.
    const { data: seats } = await supabase.from('board_members')
      .select('community_id, name, community_name').ilike('email', email).eq('is_active', true);
    if (!seats || !seats.length) return res.status(404).json({ error: 'not_a_board_member', detail: 'That email is not on any active board.' });
    // Find or create the board portal_user (idempotent).
    let { data: user } = await supabase.from('portal_users')
      .select('id, status').eq('management_company_id', BEDROCK_MGMT_CO_ID).eq('email', email).maybeSingle();
    if (!user) {
      const { data: created, error: cErr } = await supabase.from('portal_users')
        .insert({ management_company_id: BEDROCK_MGMT_CO_ID, email, full_name: seats[0].name || null, role: 'board_member', status: 'active' })
        .select('id').single();
      if (cErr) throw cErr;
      user = created;
    } else if (user.status === 'revoked') {
      await supabase.from('portal_users').update({ status: 'active' }).eq('id', user.id);
    }
    const token = makeMagicToken();
    const expiresAt = new Date(Date.now() + MAGIC_LINK_TTL_HOURS * 60 * 60 * 1000).toISOString();
    await supabase.from('portal_magic_links').insert({ portal_user_id: user.id, token, purpose: 'login', expires_at: expiresAt });
    res.json({ ok: true, url: magicLinkUrl(req, token), email, board_of: [...new Set((seats || []).map((s) => s.community_name).filter(Boolean))], note: 'Link generated, NOT emailed. Open it yourself to test, or send when you release.' });
  } catch (err) {
    console.error('[portal] board-login-link failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ============================================================================
// POST /api/portal/consume?token=...
// Single-use; sets HMAC cookie; redirects (or returns ok JSON for fetch caller).
// ============================================================================
router.post('/consume', async (req, res) => {
  try {
    const token = req.query.token || req.body?.token;
    if (!token) return res.status(400).json({ error: 'token is required', error_kind: 'invalid' });

    const { data: link } = await supabase
      .from('portal_magic_links')
      .select('id, portal_user_id, purpose, expires_at, used_at')
      .eq('token', token)
      .maybeSingle();

    // Ed 2026-06-11: structured error_kind so the frontend can show clear
    // "your link expired, here's how to get a new one" copy rather than a
    // generic error string. user_email_hint surfaces a masked email only
    // when the token was real (we already confirmed it via .eq) — letting
    // the frontend pre-fill the renewal form so the user doesn't have to
    // remember which email they registered with.
    if (!link) return res.status(400).json({ error: 'sign-in link is invalid', error_kind: 'invalid' });

    let userEmailHint = null;
    if (link.portal_user_id) {
      const { data: u } = await supabase.from('portal_users')
        .select('email').eq('id', link.portal_user_id).maybeSingle();
      if (u && u.email) {
        // Masked form: "kr***@drbgroup.com" — enough to pre-fill, not enough to enumerate.
        const [lhs, rhs] = u.email.split('@');
        userEmailHint = `${lhs.slice(0, 2)}${'*'.repeat(Math.max(1, lhs.length - 2))}@${rhs}`;
      }
    }

    if (link.used_at) {
      return res.status(400).json({
        error: 'sign-in link already used',
        error_kind: 'used',
        renewable: true,
        user_email_hint: userEmailHint,
      });
    }
    if (new Date(link.expires_at) < new Date()) {
      return res.status(400).json({
        error: 'sign-in link has expired',
        error_kind: 'expired',
        renewable: true,
        user_email_hint: userEmailHint,
      });
    }

    // Confirm user still active
    const { data: user } = await supabase
      .from('portal_users')
      .select('id, status')
      .eq('id', link.portal_user_id)
      .single();
    if (!user || user.status === 'revoked') {
      return res.status(403).json({ error: 'account is not active', error_kind: 'revoked', renewable: false });
    }

    // Mark single-use
    await supabase
      .from('portal_magic_links')
      .update({
        used_at: new Date().toISOString(),
        used_ip: req.ip,
        used_user_agent: req.headers['user-agent'] || null,
      })
      .eq('id', link.id);

    // Update portal_users login tracking. login_count must actually increment
    // (was hardcoded to 1 — see fix 2026-05-25). Fetch current value then write
    // value+1 so the count reflects real usage. Race conditions on rapid
    // consecutive logins (highly unlikely with magic links) are acceptable —
    // worst case is a momentary off-by-one in an analytics number, no
    // functional impact. If we ever need atomic increment, swap to a Postgres
    // RPC that does `UPDATE ... SET login_count = login_count + 1 RETURNING *`.
    let currentCount = 0;
    let alreadyLoggedInOnce = false;
    try {
      const { data: lp } = await supabase
        .from('portal_users')
        .select('login_count, first_login_at')
        .eq('id', user.id)
        .single();
      currentCount = Number(lp?.login_count || 0);
      alreadyLoggedInOnce = !!lp?.first_login_at;
    } catch (_) { /* fall through with defaults */ }

    const updatePayload = {
      status: user.status === 'invited' ? 'active' : user.status,
      last_login_at: new Date().toISOString(),
      login_count: currentCount + 1,
    };
    // Stamp first_login_at on the FIRST login only; preserve existing value
    // thereafter so we have a stable "joined the portal" timestamp.
    if (!alreadyLoggedInOnce) {
      updatePayload.first_login_at = new Date().toISOString();
    }
    await supabase
      .from('portal_users')
      .update(updatePayload)
      .eq('id', user.id);

    await logAudit('portal_login', {
      portal_user_id: user.id,
      ip_address: req.ip,
      user_agent: req.headers['user-agent'] || null,
    });

    setPortalCookie(res, signCookie(user.id));
    res.json({ ok: true });
  } catch (err) {
    console.error('[portal] consume failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ============================================================================
// GET /api/portal/me
// Returns the full portal context for the signed-in homeowner.
// 401 if no cookie / expired / invalid.
// When a staff mimic cookie is present, /me resolves the TARGET portal user
// and includes a `mimic` block so the frontend can render the warning banner.
// ============================================================================
// ============================================================================
// POST /api/portal/staff-enter
// Bridge — convert a Bedrock staff Supabase auth session into a portal
// manager session. No magic link needed; the user is already authenticated
// via Microsoft 365.
//
// Flow:
//   1. Client sends Authorization: Bearer <supabase_jwt> from their
//      already-active trustEd staff session
//   2. We validate the JWT via Supabase auth
//   3. Check user_profiles row exists and is_active
//   4. Auto-provision (or update) portal_users row with role='manager'
//      keyed on email — idempotent, same user can re-enter anytime
//   5. Auto-grant portfolio-wide scope (community_id=NULL)
//   6. Set portal cookie pointing at the manager portal_user
//   7. Return ok — client navigates to /portal
//
// Single-tenant lock: rejects any email not under bedrocktx.com.
// ============================================================================
router.post('/staff-enter', async (req, res) => {
  try {
    const auth = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!token) return res.status(401).json({ error: 'missing_bearer_token' });

    // Validate the Supabase JWT
    const { data: { user }, error: userErr } = await supabase.auth.getUser(token);
    if (userErr || !user) return res.status(401).json({ error: 'invalid_supabase_session' });

    // Single-tenant: only bedrocktx.com staff (matches the Azure AD
    // single-tenant lock on the OAuth app)
    const email = String(user.email || '').toLowerCase();
    if (!email.endsWith('@bedrocktx.com')) {
      return res.status(403).json({ error: 'tenant_locked', message: 'Only @bedrocktx.com accounts can use the manager portal.' });
    }

    // Verify active user_profile (same gate as the existing staff-cookie
    // exchange — if the staff account is deactivated, this fails)
    const { data: profile } = await supabase
      .from('user_profiles')
      .select('id, email, role, is_active')
      .eq('id', user.id)
      .maybeSingle();
    if (!profile) {
      return res.status(403).json({ error: 'no_profile', message: 'No user_profiles row. The handle_new_user trigger from migration 039 may not be installed.' });
    }
    if (profile.is_active === false) {
      return res.status(403).json({ error: 'account_inactive' });
    }

    // Find or create the portal_user with role='manager' for this email
    const fullName = user.user_metadata?.full_name
      || user.user_metadata?.name
      || profile.email
      || email;

    let { data: portalUser } = await supabase
      .from('portal_users')
      .select('id, email, role, status')
      .eq('management_company_id', BEDROCK_MGMT_CO_ID)
      .eq('email', email)
      .maybeSingle();

    if (portalUser) {
      // Promote to manager if not already (staff can hold multiple roles
      // implicitly; we always want them as manager for this flow)
      if (portalUser.role !== 'manager' || portalUser.status !== 'active') {
        await supabase
          .from('portal_users')
          .update({ role: 'manager', status: 'active' })
          .eq('id', portalUser.id);
      }
    } else {
      const { data: created, error: createErr } = await supabase
        .from('portal_users')
        .insert({
          management_company_id: BEDROCK_MGMT_CO_ID,
          email,
          full_name: fullName,
          role: 'manager',
          status: 'active',
        })
        .select()
        .single();
      if (createErr) return res.status(500).json({ error: createErr.message });
      portalUser = created;
    }

    // Grant portfolio-wide scope. The PG primary key originally included
    // community_id which forced NOT NULL, silently breaking the NULL
    // (portfolio-wide) insert (migration 207 fixes the schema). We now do
    // an explicit check-then-insert so failures surface AND so we don't
    // re-insert on every staff-enter visit.
    const { data: existingScope, error: scopeReadErr } = await supabase
      .from('portal_manager_scope')
      .select('id')
      .eq('portal_user_id', portalUser.id)
      .is('community_id', null)
      .is('revoked_at', null)
      .maybeSingle();
    if (scopeReadErr) {
      console.warn('[portal] staff-enter scope read failed:', scopeReadErr.message);
    }
    if (!existingScope) {
      const { error: scopeInsertErr } = await supabase
        .from('portal_manager_scope')
        .insert({
          portal_user_id: portalUser.id,
          community_id: null,
          granted_by: 'staff_sso_bridge',
        });
      if (scopeInsertErr) {
        console.error('[portal] staff-enter scope insert failed:', scopeInsertErr.message);
        return res.status(500).json({
          error: 'scope_grant_failed',
          message: scopeInsertErr.message,
        });
      }
    }

    // Mirror the same portfolio-wide grant on the BUILDER side (migration
    // 227). Idempotent; staff who go through staff-enter get both scopes so
    // they can preview both the homeowner portal AND the builder portal.
    const { data: existingBuilderScope } = await supabase
      .from('portal_manager_builder_scope')
      .select('portal_user_id')
      .eq('portal_user_id', portalUser.id)
      .is('builder_company_id', null)
      .is('revoked_at', null)
      .maybeSingle();
    if (!existingBuilderScope) {
      const { error: bScopeErr } = await supabase
        .from('portal_manager_builder_scope')
        .insert({
          portal_user_id: portalUser.id,
          builder_company_id: null,
          granted_by: 'staff_sso_bridge',
        });
      if (bScopeErr) {
        // Don't fail the whole staff-enter on a missing builder-scope table
        // (migration 227 may not have run yet on this deploy). Log and move on.
        console.warn('[portal] staff-enter builder-scope insert skipped:', bScopeErr.message);
      }
    }

    // Set the portal cookie
    setPortalCookie(res, signCookie(portalUser.id));

    await logAudit('manager_session_started', {
      portal_user_id: portalUser.id,
      ip_address: req.ip,
      user_agent: req.headers['user-agent'] || null,
      notes: `Staff SSO bridge for ${email}`,
    });

    res.json({
      ok: true,
      portal_user_id: portalUser.id,
      email,
      redirect: '/portal',
    });
  } catch (err) {
    console.error('[portal] staff-enter failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ============================================================================
// GET /api/portal/manager/properties
// Browse properties available to the manager. Powers the property picker
// on the manager portal landing. Search by address, owner name, or
// vantaca_account_id. Limited to the manager's community scope.
// ============================================================================
// ----------------------------------------------------------------------------
// Presentation mode on/off. Staff only.
//
// Sets a cookie rather than asking 29 portal pages to thread a query param
// through every fetch they make. The cookie rides along on every request to
// this router automatically, so the mask covers pages nobody remembered to
// update — which is the whole point of putting it at the router.
//
// Two hours, then it lapses on its own. An operator who forgets to turn it off
// should not still be masked next week wondering why balances read "—".
// ----------------------------------------------------------------------------
router.post('/presentation', express.json({ limit: '1kb' }), async (req, res) => {
  const resolved = await resolveUserWithRole(req, res);
  if (!resolved) return;
  if (resolved.user.role !== 'manager') {
    return res.status(403).json({ error: 'staff_only', message: 'Presentation mode is for Bedrock staff.' });
  }
  const on = (req.body || {}).on !== false;
  const { COOKIE_NAME } = require('./_presentation_mode');
  const secure = process.env.NODE_ENV === 'production' ? ' Secure;' : '';
  res.setHeader('Set-Cookie', on
    ? `${COOKIE_NAME}=1; Path=/; HttpOnly; SameSite=Lax;${secure} Max-Age=7200`
    : `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax;${secure} Max-Age=0`);
  await logAudit(on ? 'presentation_mode_on' : 'presentation_mode_off', {
    portal_user_id: resolved.user.id, performed_by: resolved.user.email,
  }).catch(() => {});
  res.json({
    ok: true, presentation: on,
    message: on
      ? 'Presentation mode is ON. Homeowner names, emails, phones and balances are hidden for the next 2 hours.'
      : 'Presentation mode is OFF. Real homeowner data is showing again.',
  });
});

// GET /presentation — what state am I in? Used by the banner.
router.get('/presentation', async (req, res) => {
  const { requestedMode } = require('./_presentation_mode');
  const resolved = await resolveUserWithRole(req, null);
  const role = resolved && resolved.user ? resolved.user.role : null;
  const mode = requestedMode(req);
  res.json({ presentation: !!(mode && role === 'manager'), mode, staff: role === 'manager' });
});

router.get('/manager/properties', async (req, res) => {
  try {
    const { portalUserId } = resolvePortalUser(req);
    if (!portalUserId) return res.status(401).json({ error: 'not_signed_in' });

    const { data: user } = await supabase
      .from('portal_users')
      .select('id, email, role, status')
      .eq('id', portalUserId)
      .single();
    if (!user || user.status === 'revoked') return res.status(401).json({ error: 'session_invalid' });
    if (user.role !== 'manager' && user.role !== 'staff' && user.role !== 'admin') {
      return res.status(403).json({ error: 'role_not_authorized' });
    }

    // Manager scope
    const { data: scopeRows } = await supabase
      .from('portal_manager_scope')
      .select('community_id')
      .eq('portal_user_id', user.id)
      .is('revoked_at', null);
    const portfolioWide = (scopeRows || []).some(s => s.community_id === null);
    const allowedCommunityIds = portfolioWide
      ? null
      : (scopeRows || []).map(s => s.community_id).filter(Boolean);

    const q = String(req.query?.q || '').trim();
    const limit = Math.min(parseInt(req.query?.limit || '50', 10), 200);

    let propQuery = supabase
      .from('properties')
      .select(`
        id, street_address, vantaca_account_id, community_id,
        communities:community_id (id, name),
        property_ownerships!inner (
          contact_id, end_date,
          contacts:contact_id (id, full_name, primary_email)
        )
      `)
      .is('property_ownerships.end_date', null)
      .order('street_address')
      .limit(limit);

    if (!portfolioWide && allowedCommunityIds && allowedCommunityIds.length) {
      propQuery = propQuery.in('community_id', allowedCommunityIds);
    }
    if (q) {
      // Match by address OR EITHER account number — the trustEd number (mig 252)
      // and the Vantaca number both resolve the same property until the
      // statement cutover (Ed 2026-07-19). Owner name search would need a
      // separate query; address + both account numbers is enough here.
      propQuery = propQuery.or(`street_address.ilike.%${q}%,vantaca_account_id.ilike.%${q}%,trusted_account_number.ilike.%${q}%`);
    }

    const { data: rows, error } = await propQuery;
    if (error) return res.status(500).json({ error: error.message });

    const items = (rows || []).map(p => {
      const owner = p.property_ownerships?.[0]?.contacts;
      return {
        property_id: p.id,
        street_address: p.street_address,
        vantaca_account_id: p.vantaca_account_id,
        community_id: p.community_id,
        community_name: p.communities?.name || '',
        owner_name: owner?.full_name || '',
        owner_email: owner?.primary_email || '',
      };
    });

    res.json({
      properties: items,
      total: items.length,
      portfolio_wide: portfolioWide,
    });
  } catch (err) {
    console.error('[portal manager/properties] failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

router.get('/me', async (req, res) => {
  try {
    const { portalUserId, mimic } = resolvePortalUser(req);
    if (!portalUserId) return res.status(401).json({ error: 'not signed in' });

    const { data: user, error: uErr } = await supabase
      .from('portal_users')
      .select('id, email, full_name, role, status, contact_id, tutorial_dismissed_at, first_login_at, login_count')
      .eq('id', portalUserId)
      .single();
    if (uErr || !user || user.status === 'revoked') {
      clearPortalCookie(res);
      return res.status(401).json({ error: 'session no longer valid' });
    }

    // RENTER PATH (migration 186) — renters reach their property via
    // portal_user_residencies. Different scope table, scoped response
    // shape (no AR / no compliance / scoped doc categories). The actual
    // security guarantee lives in per-endpoint guards on /balance,
    // /compliance, /meetings — this branch exists so renters get a
    // useful portal experience, not so they're prevented from seeing
    // sensitive data (that's the endpoint guards' job).
    const isRenter = user.role === 'renter';
    if (isRenter) {
      const { data: rscopes } = await supabase
        .from('portal_user_residencies')
        .select(`residency_id, property_residencies:residency_id (
          id, property_id, residency_type, end_date, lease_end_date,
          properties:property_id (id, street_address, community_id)
        )`)
        .eq('portal_user_id', user.id)
        .is('revoked_at', null);
      // CURRENT residencies only — when lease ends (residency.end_date
      // set), the renter loses portal access on next /me. Structural.
      const currentRes = (rscopes || []).filter(s =>
        s.property_residencies && !s.property_residencies.end_date
      );
      if (!currentRes.length) {
        return res.json({
          user: {
            name: user.full_name || user.email,
            email: user.email,
            role: user.role,
            tutorial_dismissed: !!user.tutorial_dismissed_at,
            first_login_at: user.first_login_at,
            login_count: user.login_count || 0,
          },
          property: null,
          properties: [],
          community: { name: 'No Active Lease', slug: '', portal_active: false, is_demo: false },
          balance: { role_restricted: true },
          compliance: { role_restricted: true },
          open_requests: { count: 0, role_restricted: true },
        });
      }
      const renterProps = currentRes.map(s => s.property_residencies.properties).filter(Boolean);
      const focusProp = renterProps[0];
      let focusComm = { id: focusProp.community_id, name: 'Your Community', slug: '', portal_active: false };
      try {
        const { data: cRow } = await supabase
          .from('communities')
          .select('id, name, slug, hoa_legal_name, portal_active, portal_module_config, portal_welcome_message, is_demo, management_company_id')
          .eq('id', focusProp.community_id)
          .maybeSingle();
        if (cRow) focusComm = { ...focusComm, ...cRow };
      } catch (_) {}

      // is_demo derives from the community row (no hardcoded UUID; the demo tenant
      // also counts). Matches the owner-path logic; authorization is unchanged.
      const renterIsDemo = focusComm.is_demo === true || focusComm.management_company_id === DEMO_MGMT_CO_ID;
      focusComm.is_demo = renterIsDemo;
      if (renterIsDemo) focusComm.portal_active = true;

      // Renter-safe tile config — owner-only tiles hidden so the frontend
      // doesn't render them. Renter-OK tiles inherit community config.
      const baseCfg = focusComm.portal_module_config || {};
      const RENTER_HIDDEN_TILES = ['balance', 'compliance', 'arc', 'financials', 'meetings'];
      const renterCfg = { ...baseCfg };
      for (const k of RENTER_HIDDEN_TILES) renterCfg[k] = { status: 'hidden' };
      focusComm.portal_module_config = renterCfg;

      return res.json({
        user: {
          name: user.full_name || user.email,
          email: user.email,
          role: user.role,
          tutorial_dismissed: !!user.tutorial_dismissed_at,
          first_login_at: user.first_login_at,
          login_count: user.login_count || 0,
        },
        property: {
          id: focusProp.id,
          address: focusProp.street_address,
          community_slug: focusComm.slug,
          community_name: focusComm.name,
        },
        properties: renterProps.map(p => ({
          id: p.id,
          address: p.street_address,
          community_id: p.community_id,
          community_name: focusComm.name,
          community_slug: focusComm.slug,
        })),
        community: focusComm,
        balance: { role_restricted: true },
        compliance: { role_restricted: true },
        open_requests: { count: 0, role_restricted: true },
        is_board_member: false,
        board_communities: [],
        mimic: mimic ? {
          active: true,
          staff_email: mimic.staff_email,
          started_at: mimic.started_at,
          expires_at: mimic.expires_at,
        } : null,
      });
    }

    // BUILDER PATH — Ed 2026-06-11 evening, in support of adding Lennar to
    // Still Creek Ranch alongside DRB at August Meadows. Each builder needs
    // to land on THEIR submission page, not a hardcoded one. Look up which
    // builder_companies this portal user has access to via
    // portal_user_builders, then resolve the landing URL from a code-level
    // mapping (single source of truth — extend when onboarding a new
    // builder/community pair).
    //
    // SINGLE SOURCE OF TRUTH for "which page does each builder land on":
    //   - One entry per builder_companies.company_name
    //   - Value MUST be a real route declared in server.js (otherwise the
    //     builder lands on a 404)
    //   - When a builder has multiple active communities, list them in
    //     order of preference; the FIRST match wins
    //   - When NO mapping matches, fall back to the dashboard so the
    //     builder isn't dead-ended — they can navigate from there
    const isBuilder = user.role === 'builder';
    if (isBuilder) {
      const { data: builderLinks } = await supabase
        .from('portal_user_builders')
        .select('builder_companies(id, company_name)')
        .eq('portal_user_id', user.id)
        .is('revoked_at', null);
      const companies = (builderLinks || [])
        .map((b) => b.builder_companies)
        .filter(Boolean);

      const landingUrl = resolveBuilderLandingUrl(companies.map((c) => c.company_name));

      return res.json({
        user: {
          name: user.full_name || user.email,
          email: user.email,
          role: user.role,
          tutorial_dismissed: !!user.tutorial_dismissed_at,
          first_login_at: user.first_login_at,
          login_count: user.login_count || 0,
          landing_url: landingUrl,
          builder_companies: companies.map((c) => c.company_name),
        },
        property: null,
        properties: [],
        community: { name: 'Builder Portal', slug: '', portal_active: false, is_demo: false },
        balance: {},
        compliance: {},
      });
    }

    // MANAGER PATH (migration 201) — Bedrock staff role that can pick ANY
    // property in the portfolio and render its homeowner view. Eliminates
    // per-homeowner portal_user provisioning for support, QA, training,
    // prospect demos.
    //
    // The client passes ?property_id=X to pick a property. If not provided,
    // we return a special "show picker" response shape so the UI knows to
    // render the property browser instead of the standard homeowner view.
    //
    // Once a property_id is provided AND verified to be in the manager's
    // scope, we substitute a synthetic property scope and fall through to
    // the OWNER PATH below — same rendering, same downstream calls. The
    // homeowner experience is identical to what the real homeowner would
    // see when they log in.
    const isManager = user.role === 'manager';
    if (isManager) {
      const requestedPropertyId = String(req.query?.property_id || '').trim();

      // Manager scope — communities they can browse
      const { data: scopeRows } = await supabase
        .from('portal_manager_scope')
        .select('community_id')
        .eq('portal_user_id', user.id)
        .is('revoked_at', null);
      const scopes = scopeRows || [];
      const portfolioWide = scopes.some(s => s.community_id === null);
      const allowedCommunityIds = portfolioWide
        ? null  // null = all communities allowed (Bedrock staff)
        : new Set(scopes.map(s => s.community_id).filter(Boolean));

      if (!requestedPropertyId) {
        // No property picked yet → return picker mode
        return res.json({
          user: {
            name: user.full_name || user.email,
            email: user.email,
            role: 'manager',
            tutorial_dismissed: !!user.tutorial_dismissed_at,
            login_count: user.login_count || 0,
          },
          manager_mode: {
            active: true,
            portfolio_wide: portfolioWide,
            scoped_community_count: portfolioWide ? null : allowedCommunityIds?.size,
            picker_required: true,
          },
          // Empty placeholders so the frontend doesn't render a broken homeowner view
          property: null,
          properties: [],
          community: { name: 'Select a property', slug: '', portal_active: false },
          balance: {},
          compliance: {},
          open_requests: { count: 0 },
        });
      }

      // Property picked → verify it's in scope, then proceed to homeowner render
      const { data: pickedProp } = await supabase
        .from('properties')
        .select('id, street_address, community_id, vantaca_account_id')
        .eq('id', requestedPropertyId)
        .maybeSingle();
      if (!pickedProp) {
        return res.status(404).json({ error: 'property_not_found' });
      }
      if (!portfolioWide && allowedCommunityIds && !allowedCommunityIds.has(pickedProp.community_id)) {
        return res.status(403).json({ error: 'property_outside_manager_scope' });
      }

      // Audit — log every property view in manager mode
      try {
        await supabase.from('portal_manager_view_log').insert({
          portal_user_id: user.id,
          staff_email: user.email,
          viewed_property_id: pickedProp.id,
          viewed_community_id: pickedProp.community_id,
          ip_address: req.ip || null,
          user_agent: req.headers['user-agent'] || null,
        });
      } catch (e) {
        console.warn('[portal /me manager] view log failed (non-fatal):', e.message);
      }

      // Manager has access — fall through with a synthetic property scope so
      // the rest of /me processes exactly as if this property were owned.
      // The picked property gets injected into req.query for downstream code.
      req.query.property_id = pickedProp.id;

      // Look up the CURRENT owner so the greeting + top-right show the
      // homeowner's name (not the manager's). This is what "see what they
      // see" actually requires — staff name in the header makes the
      // preview misleading.
      // contacts has full_name + preferred_name only; no first_name column.
      let homeownerName = null;
      let ownerEmails = [];
      try {
        const { data: ownerRows, error: ownerErr } = await supabase
          .from('property_ownerships')
          .select('is_primary, contacts:contact_id (full_name, preferred_name, primary_email)')
          .eq('property_id', pickedProp.id)
          .is('end_date', null)
          .limit(5);
        if (ownerErr) {
          console.warn('[portal /me manager] owner query error:', ownerErr.message);
        }
        // Pick the primary owner if present; else the first
        const primary = (ownerRows || []).find(r => r.is_primary) || (ownerRows || [])[0];
        const c = primary?.contacts;
        if (c) {
          homeownerName = c.preferred_name || c.full_name || null;
        }
        // Collect ALL current owner emails so the board-lens mirror reflects
        // whichever owner (e.g. a joint owner) actually holds a board seat.
        ownerEmails = [...new Set(
          (ownerRows || [])
            .map((r) => r.contacts?.primary_email)
            .filter(Boolean)
            .map((e) => String(e).trim().toLowerCase())
        )];
      } catch (e) {
        console.warn('[portal /me manager] owner lookup failed (non-fatal):', e.message);
      }

      req._managerView = {
        synthetic_property: pickedProp,
        portfolio_wide: portfolioWide,
        homeowner_name: homeownerName,
        owner_emails: ownerEmails,
        staff_email: user.email,
      };
    }

    // OWNER PATH — original logic continues below.
    // Resolve property scope (homeowners are scoped to one or more properties).
    // We pull the FULL list of accessible properties so the frontend can:
    //   - Render the property picker on first load when length > 1
    //   - Render the header "Switch property" affordance
    //   - Surface a quick balance preview per property on the picker cards
    // The CURRENT focus property is selected via optional ?property_id query;
    // defaults to the first accessible property if omitted (preserves prior
    // single-property behavior for the common case).
    // Minimal SELECT — only columns that definitely exist on properties.
    // block_number / section_number are NOT real columns on properties
    // (they live on builder_arc); including them historically may have
    // been silently tolerated by PostgREST but it's not safe to depend
    // on. Stripped to the essentials so the join cannot fail on a
    // missing-column reference. Extra data (community config etc.) gets
    // looked up in separate queries below.
    const { data: propScopes, error: propScopesErr } = await supabase
      .from('portal_user_properties')
      .select(`
        property_id,
        properties:property_id (
          id,
          street_address,
          lot_number,
          vantaca_account_id,
          community_id
        )
      `)
      .eq('portal_user_id', user.id)
      .is('revoked_at', null);
    if (propScopesErr) {
      console.warn('[portal /me] propScopes query failed:', propScopesErr.message);
    }

    let props = (propScopes || []).map((s) => s.properties).filter(Boolean);
    // Server-side portal gate (Ed 2026-11-21): a homeowner sees only lots whose
    // association's portal is switched on. Manager view below is not gated.
    let closedCommunityId = null;
    if (props.length && !req._managerView?.synthetic_property) {
      const open = await require('../lib/portal/portal_open').openPropertyIds(supabase, props.map((p) => p.id), user.id);
      const closed = props.filter((p) => !open.has(p.id));
      if (closed.length) closedCommunityId = closed[0].community_id;
      props = props.filter((p) => open.has(p.id));
      // Same ownership check as every owner route (lib/portal/owner_access.js).
      const allowed = await require('../lib/portal/owner_access').authorizedPropertyIds(supabase, user, props.map((p) => p.id));
      props = props.filter((p) => allowed.has(String(p.id)));
    }

    // MANAGER MODE — inject the picked property as a synthetic scope.
    // (The manager has no portal_user_properties rows; they were granted
    // access via portal_manager_scope which is checked earlier.)
    if (req._managerView?.synthetic_property) {
      const sp = req._managerView.synthetic_property;
      props = [{
        id: sp.id,
        street_address: sp.street_address,
        community_id: sp.community_id,
        vantaca_account_id: sp.vantaca_account_id,
      }];
    }

    if (!props.length) {
      // User has portal access but no property scope yet — show a polite
      // empty state. Include role + email so the login-page router can tell
      // builders from homeowners (builders have no property scope by design;
      // without role here the post-consume router can't decide between the
      // homeowner portal and /builder-dashboard.html).
      return res.json({
        user: {
          name: user.full_name || user.email,
          email: user.email,
          role: user.role,
          tutorial_dismissed: !!user.tutorial_dismissed_at,
          first_login_at: user.first_login_at,
          login_count: user.login_count || 0,
        },
        property: null,
        properties: [],
        community: await (async () => {
          // An association that has not launched yet: say so by name.
          if (!closedCommunityId) return { name: 'Your Community', slug: '', portal_active: false };
          const { data: cc } = await supabase.from('communities').select('name, slug').eq('id', closedCommunityId).maybeSingle();
          return { name: (cc && cc.name) || 'Your Community', slug: (cc && cc.slug) || '', portal_active: false, not_yet_open: true };
        })(),
        balance: {},
        compliance: {},
        open_requests: { count: 0 },
      });
    }

    // Batch-fetch all unique communities the user touches, so downstream
    // code that expects p.communities (board view, property list, etc.)
    // still works. Single query, IN clause, served from communities table
    // directly. Avoids nested-SELECT failure modes.
    const uniqueCommunityIds = Array.from(new Set(
      props.map(p => p.community_id).filter(Boolean)
    ));
    const communitiesById = {};
    if (uniqueCommunityIds.length) {
      try {
        const { data: cRows, error: cErr } = await supabase
          .from('communities')
          .select('id, name, slug, hoa_legal_name, portal_active, portal_module_config, portal_welcome_message, stripe_connected_account_id, stripe_onboarding_status')
          .in('id', uniqueCommunityIds);
        if (cErr) console.warn('[portal /me] communities batch fetch failed:', cErr.message);
        (cRows || []).forEach(c => { communitiesById[c.id] = c; });
      } catch (e) {
        console.warn('[portal /me] communities batch fetch threw:', e.message);
      }
    }
    // Attach community to each prop so existing downstream code keeps working
    props.forEach(p => { p.communities = communitiesById[p.community_id] || null; });

    // Honor ?property_id if provided AND that property is in the user's
    // accessible list. Otherwise default to the first. Security: NEVER trust
    // the client-supplied property_id without verifying it's in propScopes —
    // that's the community-scoping discipline from CLAUDE.md. The .find()
    // below is that verification.
    const requestedPropertyId = String(req.query?.property_id || '').trim();
    const prop = (requestedPropertyId && props.find((p) => String(p.id) === requestedPropertyId))
      || props[0];

    let community = communitiesById[prop.community_id]
      || { id: prop.community_id, name: 'Your Community', slug: '', portal_active: false };
    // Operate on a shallow copy so the is_demo / portal_active coercion
    // below doesn't mutate the shared map used by other props above.
    community = { ...community };

    // Resolve is_demo via a SEPARATE single-column query (no hardcoded UUID; the
    // dedicated demo tenant also counts). Fail-safe: on a lookup error is_demo
    // stays false, so the portal_active bypass below only ever helps a confirmed
    // demo community. Authorization behavior is unchanged.
    let isDemoCommunity = false;
    try {
      const { data: demoLookup } = await supabase
        .from('communities')
        .select('is_demo, management_company_id')
        .eq('id', community.id)
        .maybeSingle();
      if (demoLookup && (demoLookup.is_demo === true || demoLookup.management_company_id === DEMO_MGMT_CO_ID)) isDemoCommunity = true;
    } catch (e) {
      console.warn(`[portal] is_demo lookup failed: ${e.message}`);
    }
    community.is_demo = isDemoCommunity;

    // Demo communities bypass the portal_active gate by design.
    if (isDemoCommunity) {
      community.portal_active = true;
    } else if (community.portal_active !== true && !req._managerView?.synthetic_property
      && require('../lib/portal/portal_open').isPilotUser(community, user.id)) {
      // Pilot: this association is not launched, but the owner put this
      // homeowner on its pilot list, so the portal opens for them only.
      community.portal_active = true;
      community.pilot = true;
    }

    // Balance — single resolver. Tries v_homeowner_current_balance
    // (canonical post-Jun-2026), falls back to owner_ar_snapshots for
    // legacy data. See lib/ar/resolve_current_ar.js for merge logic.
    let balance = { status: 'unknown', amount_cents: null, as_of: null };
    try {
      const { resolveCurrentAR } = require('../lib/ar/resolve_current_ar');
      const ar = await resolveCurrentAR(supabase, {
        propertyId: prop.id,
        vantacaAccountId: prop.vantaca_account_id,
        communityId: prop.community_id,
      });
      if (ar) {
        const isPastDue = ar.at_legal || ar.in_collections
          || ['certified_209', 'at_legal', 'with_attorney', 'in_collections', 'judgment', 'lien_filed'].includes(ar.enforcement_stage || '');
        balance = {
          amount_cents: ar.balance_cents,
          as_of: ar.as_of,
          source: ar.source,
          status: (ar.balance_cents == null || ar.balance_cents <= 0) ? 'current' : (isPastDue ? 'past_due' : 'open_balance'),
        };
      }
    } catch (_) { /* gracefully degrade */ }
    // Fail-closed per association (lib/portal/financial_access, Ed 2026-11-16): no balance
    // leaves the server unless the association's balances are switched on AND verified.
    const financialAccess = require('../lib/portal/financial_access').decideFinancialAccess({ ...community, is_demo: isDemoCommunity });
    // E1 (Ed 2026-11-27): Pay shows only if the stored connected account exists
    // in this Stripe mode and takes charges (a sandbox account stored 'enabled'
    // is not ready under the live key). Cached briefly; fails closed.
    await applyConnectedAccountCheck(financialAccess, community, '/me');
    if (!financialAccess.balance) balance = { status: 'hidden', amount_cents: null, as_of: null };
    else if (balance.amount_cents == null) {
      const zero = noActivityZeroBalance(prop, financialAccess);
      if (zero) balance = { amount_cents: 0, as_of: zero.as_of, source: zero.source, status: 'current' };
    }
    // Upcoming assessment (Ed 2026-12-01): a separate, labeled "not yet billed" line,
    // never added to the balance; only where balances are shown. lib/portal/upcoming_assessment.js.
    const upcomingAssessment = financialAccess.balance
      ? await require('../lib/portal/upcoming_assessment').upcomingAssessmentFor(supabase, { communityId: prop.community_id, propertyId: prop.id })
      : null;
    // The summary at the top of the portal (Ed 2026-12-04, lib/portal/balance_summary): current balance, upcoming
    // assessment and due date, payments in process and the total, with the VERIFIED ledger-through date. The balance's
    // as-of date is that verified date, never the lot's last transaction date.
    const balanceSummary = financialAccess.balance && balance.amount_cents != null
      ? await require('../lib/portal/balance_summary').summaryFor(supabase, { communityId: prop.community_id, propertyId: prop.id, balanceCents: balance.amount_cents, access: financialAccess, upcoming: upcomingAssessment })
      : null;
    if (balanceSummary && balanceSummary.as_of) balance = { ...balance, as_of: balanceSummary.as_of, as_of_basis: balanceSummary.as_of_basis };

    // Compliance — count of open notices we ACTUALLY MAILED the homeowner.
    // Same accuracy gate as GET /compliance: the raw violations table is heavily
    // phantom/unreviewed (opens with no letter ever sent), so a bare open-count
    // would over-report notices we never sent — and disagree with the tile page.
    // No mailed outbound letter -> not counted. Under-reporting is the safe
    // direction here; over-reporting a phantom notice is not.
    let compliance = { open_count: 0, status: 'good' };
    try {
      const { data: openV } = await supabase
        .from('violations')
        .select('id')
        .eq('property_id', prop.id)
        .in('current_stage', ['courtesy_1', 'courtesy_2', 'certified_209', 'fine_assessed']);
      const openIds = (openV || []).map((v) => v.id);
      let mailedCount = 0;
      if (openIds.length) {
        const { data: ls } = await supabase
          .from('interactions')
          .select('violation_id')
          .in('violation_id', openIds)
          .in('type', ['letter_courtesy_1', 'letter_courtesy_2', 'letter_209', 'letter_other'])
          .eq('direction', 'outbound')
          .not('sent_at', 'is', null);
        mailedCount = new Set((ls || []).map((l) => l.violation_id)).size;
      }
      compliance = { open_count: mailedCount, status: mailedCount === 0 ? 'good' : 'open' };
    } catch (_) { /* fall through */ }

    // Open requests — ACC applications still in flight + builder applications (if any)
    let openRequests = { count: 0, label: 'No active requests' };
    try {
      // From the one case record (lib/acc/portal_view): open cases at this lot.
      const apps = await require('../lib/acc/portal_view').applicationsForLot(supabase, prop);
      const count = apps.filter((a) => a.open).length;
      if (count > 0) {
        openRequests = { count, label: `${count} architectural request${count === 1 ? '' : 's'} in review` };
      }
    } catch (_) { /* skip if schema differs */ }

    // Board-member determination — supports the dual-portal pattern
    // (project_board_portal memory note). Drives the "🏛️ Board View →" switch
    // in the homeowner portal header.
    //
    // SINGLE SOURCE OF TRUTH: board access is an ACTIVE board_members seat by
    // email — the *exact* signal lib/portal/board_access.js uses to admit a
    // session to the board portal. We compute the switch off that same signal
    // (not off portal_users.role) so the two can never diverge: the button
    // appears iff the board portal would actually let them in, and it vanishes
    // the instant the seat is deactivated. That makes board_members.is_active
    // the ONE on/off toggle — add a seat → both access and switch light up;
    // set is_active=false when they leave the board → both disappear next
    // request, no token to expire, no portal role to keep in sync.
    //
    // Why this matters concretely: a board member who is ALSO a homeowner is
    // typically onboarded via a homeowner invite, which stamps role='renter'
    // (api/contacts.js). Gating the switch on role would leave them with board
    // access but no visible way to reach it. Alexis Geissler is exactly this
    // case.
    // WHOSE board membership does this view reflect?
    //   - Manager view: the VIEWED HOMEOWNER's — a TRUE mirror, so staff can
    //     tell whether that owner would see a board lens (and catch issues).
    //     Show it iff an owner of the viewed property actually holds a seat;
    //     mirroring a non-board homeowner correctly shows nothing.
    //   - Staff/admin/manager on their OWN portal: broad (all their communities).
    //   - Everyone else: their own email's active seats — the one authority.
    let boardCommunities = [];
    // In manager view, the email that actually holds the seat — passed as
    // ?view_as on the board switch so staff land on the board member's OWN
    // scoped board view, not staff god-mode (all communities).
    let boardAsEmail = null;
    const mirrorEmails = req._managerView
      ? (req._managerView.owner_emails || [])
      : (['admin', 'staff', 'manager'].includes(user.role) ? null : [user.email]);

    if (mirrorEmails === null) {
      // Staff/admin/manager viewing their own portal — broad access (board view
      // scope is determined inside the board portal endpoints, not here).
      boardCommunities = props.map(p => p.communities).filter(Boolean).map(c => ({
        id: c.id, name: c.name, slug: c.slug,
      }));
    } else {
      // Seat-based: the SAME active-seat signal the board portal uses to grant
      // access, so the switch can never diverge from actual access.
      try {
        const { boardCommunitiesForEmail } = require('../lib/portal/board_access');
        const seatIds = new Set();
        for (const em of mirrorEmails) {
          const s = await boardCommunitiesForEmail(em); // is_active seats only
          if (s.size && !boardAsEmail) boardAsEmail = em; // first seat-holder
          s.forEach((id) => seatIds.add(id));
        }
        if (seatIds.size) {
          // Enrich with name/slug. A board member need not own property in the
          // community they serve, so fall back to a direct communities lookup
          // for any seat community not covered by their properties.
          const communityById = {};
          props.forEach(p => { if (p.communities) communityById[p.communities.id] = p.communities; });
          const missing = [...seatIds].filter((id) => !communityById[id]);
          if (missing.length) {
            const { data: comms } = await supabase
              .from('communities').select('id, name, slug').in('id', missing);
            (comms || []).forEach((c) => { communityById[c.id] = c; });
          }
          boardCommunities = [...seatIds].map((id) => ({
            id,
            name: communityById[id]?.name || '',
            slug: communityById[id]?.slug || '',
          }));
        }
      } catch (e) {
        console.warn('[portal /me] board-seat lookup failed (non-fatal):', e.message);
      }
    }
    const isBoardMember = boardCommunities.length > 0;

    // Owner of record for the focus property — used for the greeting so a joint
    // owner ("Brett & Alexis Geissler") is never reduced to one name. This is
    // the canonical contact name, independent of which individual logged in.
    // Prefer full_name (carries both joint owners) over preferred_name.
    let ownerOfRecordName = null;
    try {
      const { data: ownerRows } = await supabase
        .from('property_ownerships')
        .select('is_primary, contacts:contact_id (full_name, preferred_name)')
        .eq('property_id', prop.id)
        .is('end_date', null)
        .limit(5);
      const primaryOwner = (ownerRows || []).find((r) => r.is_primary) || (ownerRows || [])[0];
      const oc = primaryOwner && primaryOwner.contacts;
      if (oc) ownerOfRecordName = oc.full_name || oc.preferred_name || null;
    } catch (e) {
      console.warn('[portal /me] owner-of-record lookup failed (non-fatal):', e.message);
    }

    // Light summary array of ALL accessible properties (for the picker UI
    // and the header switcher). We keep the per-property payload SMALL —
    // address + community name + property id — so the picker can render
    // instantly without N+1 lookups. The currently-focused property gets
    // the full balance/compliance/requests payload below; switching
    // properties triggers a fresh /me?property_id=<X> fetch to load the
    // full context for that one.
    const propertiesList = props.map((p) => ({
      id: p.id,
      address: p.street_address,
      lot_block_section: [
        p.lot_number && `Lot ${p.lot_number}`,
        p.block_number && `Block ${p.block_number}`,
        p.section_number && `Section ${p.section_number}`,
      ].filter(Boolean).join(', '),
      community_id: p.community_id,
      community_name: p.communities?.name || '',
      community_slug: p.communities?.slug || '',
    }));

    // In manager mode, show the actual homeowner's name in the portal
    // header/greeting — that's what "see what they see" means. Staff email
    // is preserved on the manager banner for audit/identity context.
    const displayName = (req._managerView?.homeowner_name)
      || user.full_name
      || user.email;

    res.json({
      user: {
        name: displayName,
        email: req._managerView ? (req._managerView.homeowner_name || 'Homeowner') : user.email,
        staff_email: req._managerView ? req._managerView.staff_email : null,
        role: user.role,
        // Tutorial state — true means "user has dismissed/completed the
        // first-login tutorial, don't auto-show again." Frontend reads this
        // to decide whether to render the overlay automatically on load.
        tutorial_dismissed: !!user.tutorial_dismissed_at,
        first_login_at: user.first_login_at,
        login_count: user.login_count || 0,
      },
      property: {
        id: prop.id,
        address: prop.street_address,
        owner_name: req._managerView ? (req._managerView.homeowner_name || ownerOfRecordName) : ownerOfRecordName,
        lot_block_section: [
          prop.lot_number && `Lot ${prop.lot_number}`,
          prop.block_number && `Block ${prop.block_number}`,
          prop.section_number && `Section ${prop.section_number}`,
        ].filter(Boolean).join(', '),
        community_slug: community.slug,
        community_name: community.name,
      },
      // Full list of accessible properties — used by the frontend picker
      // and header switcher. Always present (may be length 1).
      properties: propertiesList,
      community: {
        id: community.id,
        slug: community.slug,
        name: community.name,
        hoa_legal_name: community.hoa_legal_name || community.name,
        // F4 (Ed 2026-12-04): rendered as HTML in the portal, so only the shared allow-list reaches it.
        welcome_message: require('../lib/comms/sanitize').cleanHtml(community.portal_welcome_message || ''),
        portal_active: community.portal_active === true,
        portal_module_config: require('../lib/portal/financial_access').presentedModuleConfig(community.portal_module_config, financialAccess),
        // Demo community flag — drives watermark ribbon. Migration 184
        // adds Drama Creek Estates as the canonical demo community.
        is_demo: community.is_demo === true,
        // Can this community actually ACCEPT an online payment right now?
        // The homeowner-facing "Pay now" button gates on this. Without it the
        // portal offers a payment path the server refuses at
        // api/payments.js createAssessmentCheckout (503
        // community_stripe_not_onboarded) — the homeowner commits to paying and
        // hits a wall. Same shape as amenities.js `stripe_ready`. Boolean only;
        // the account id never goes to the browser.
        // A connected account alone never enables Pay (lib/portal/financial_access).
        payments_enabled: financialAccess.payments,
      },
      // Who may pay this lot online: 'pay' | 'preview' | 'none' + the button label / message.
      payment_access: await paymentAccessForLot(user, mimic, prop.id),
      balance,
      upcoming_assessment: upcomingAssessment,
      balance_summary: balanceSummary,
      compliance,
      open_requests: openRequests,
      // Board-portal switcher hints (consumed by portal.html header)
      is_board_member: isBoardMember,
      board_communities: boardCommunities,
      // Manager-view only: the seat-holder email to pass as ?view_as so the
      // board switch lands on the board member's OWN scoped view (not staff
      // god-mode). Null outside manager view (a real board member's own portal
      // cookie already carries their scope).
      board_as_email: req._managerView ? boardAsEmail : null,
      // Mimic block — present (with active:true) ONLY when a staff member
      // is rendering the portal as this homeowner via /mimic/start. Frontend
      // uses this to render the persistent "you are in mimic mode" banner.
      mimic: mimic ? {
        active: true,
        staff_email: mimic.staff_email,
        started_at: mimic.started_at,
        expires_at: mimic.expires_at,
      } : null,
      // Manager mode flag — surfaced even on the picked-property branch
      // so the frontend can bypass the portal_active gate (staff are
      // intentionally previewing communities that haven't gone live yet)
      // and so the navy "MANAGER VIEW" banner renders.
      manager_mode: req._managerView ? {
        active: true,
        portfolio_wide: !!req._managerView.portfolio_wide,
      } : null,
    });
  } catch (err) {
    console.error('[portal] /me failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ============================================================================
// POST /api/portal/mimic/start
// Staff renders the portal as a specific portal_user. Sets a separate
// TRUSTED_PORTAL_MIMIC cookie (30-min TTL) that takes precedence over the
// normal session cookie. Logs to portal_audit_log so the audit trail
// captures who, when, and for whom.
//
// Body: { portal_user_id, staff_email }
// Trust model: the trustEd app this is called from is gated by staff auth at
// the network/app layer. The staff_email passed in is recorded for audit.
// Future hardening: cross-check req.headers against a staff session.
// ============================================================================
router.post('/mimic/start', express.json({ limit: '4kb' }), async (req, res) => {
  try {
    const portalUserId = String(req.body?.portal_user_id || '').trim();
    const staffEmail = String(req.body?.staff_email || '').trim().toLowerCase();
    if (!portalUserId || !staffEmail) {
      return res.status(400).json({ error: 'portal_user_id_and_staff_email_required' });
    }
    if (!staffEmail.includes('@')) {
      return res.status(400).json({ error: 'staff_email_invalid' });
    }

    // Confirm target portal user exists + is active
    const { data: user } = await supabase
      .from('portal_users')
      .select('id, email, full_name, role, status')
      .eq('id', portalUserId)
      .maybeSingle();
    if (!user) return res.status(404).json({ error: 'portal_user_not_found' });
    if (user.status === 'revoked') return res.status(403).json({ error: 'portal_user_revoked' });

    setMimicCookie(res, signMimicCookie(portalUserId, staffEmail));

    await logAudit('mimic_start', {
      portal_user_id: portalUserId,
      performed_by: staffEmail,
      ip_address: req.ip,
      user_agent: req.headers['user-agent'] || null,
      notes: `Staff ${staffEmail} started mimic session as ${user.full_name || user.email} (${user.email})`,
    });

    res.json({
      ok: true,
      target_email: user.email,
      target_name: user.full_name,
      expires_in_minutes: MIMIC_COOKIE_TTL_MIN,
    });
  } catch (err) {
    console.error('[portal] mimic/start failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ============================================================================
// POST /api/portal/mimic/stop
// Clears the mimic cookie. Does NOT touch the normal portal session cookie
// (so if staff had their own portal login, they return to their own session).
// ============================================================================
router.post('/mimic/stop', async (req, res) => {
  try {
    const mimicCookieValue = readCookie(req, MIMIC_COOKIE_NAME);
    const mimic = mimicCookieValue ? verifyMimicCookie(mimicCookieValue) : null;
    clearMimicCookie(res);
    if (mimic) {
      await logAudit('mimic_end', {
        portal_user_id: mimic.portal_user_id,
        performed_by: mimic.staff_email,
        ip_address: req.ip,
        user_agent: req.headers['user-agent'] || null,
      });
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('[portal] mimic/stop failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ============================================================================
// GET /api/portal/map/:community-slug
// Returns map data for the amenity map: community center + boundary +
// rentable + non-rentable amenities. PUBLIC (no auth) so it can be embedded
// in a community-landing page or shared via the portal map tile equally.
//
// Returns:
//   {
//     community: { name, slug, center: { lat, lng } },
//     boundary: GeoJSON Feature OR null,
//     amenities: [{ id, name, type, lat, lng, hours_structured, hours_text,
//                   contact_phone, contact_email, photo_url, rentable,
//                   street_address, description, rules_url }]
//   }
// ============================================================================
// Deploy-safety: security_details ships in migration 390. Naming it in the
// select before the migration is applied would 403 the WHOLE public map query
// (CLAUDE.md: PostgREST fails the whole query on an unknown column), and
// select('*') would leak management_contract_notes on a public endpoint. Probe
// once, cache, and include the column only when it exists.
let _hasSecurityDetails = null;
async function hasSecurityDetails() {
  if (_hasSecurityDetails !== null) return _hasSecurityDetails;
  const { error } = await supabase.from('amenities').select('security_details').limit(1);
  _hasSecurityDetails = !error;
  return _hasSecurityDetails;
}

router.get('/map/:slug', async (req, res) => {
  try {
    const { data: community, error: cErr } = await supabase
      .from('communities')
      .select('id, name, slug, hoa_legal_name')
      .eq('management_company_id', BEDROCK_MGMT_CO_ID)
      .eq('slug', req.params.slug)
      .maybeSingle();
    if (cErr) throw cErr;
    if (!community) return res.status(404).json({ error: 'community_not_found' });

    // Boundary via RPC (GeoJSON)
    let boundary = null;
    let center = null;
    try {
      const { data: bData } = await supabase
        .rpc('community_boundary_geojson', { p_community_id: community.id });
      if (bData && bData.boundary) {
        boundary = {
          type: 'Feature',
          geometry: bData.boundary,
          properties: { name: community.name },
        };
        // Map center comes from PostGIS (ST_PointOnSurface) via the RPC — works
        // for Polygon AND MultiPolygon, no GeoJSON-nesting assumptions. Falls
        // through to the amenity-average below if the RPC didn't supply one.
        const c = bData.center;
        if (c && Number.isFinite(c.lat) && Number.isFinite(c.lng)) {
          center = { lat: c.lat, lng: c.lng };
        }
      }
    } catch (_) { /* boundary RPC not critical */ }

    // Amenities (everything visible, rentable or not — the map shows all)
    const { data: amenities, error: aErr } = await supabase
      .from('amenities')
      .select(`
        id, amenity_type, name, description, street_address, capacity,
        hours_text, hours_structured, contact_name, contact_phone, contact_email,
        rules_url, photo_storage_path, lat, lng,
        is_rentable, rental_max_attendees, rental_min_lead_time_days, rental_max_lead_time_days,
        status, seasonal_open_month, seasonal_close_month,
        season_rule, season_open_md, season_close_md, offseason_status, offseason_hours_text,
        management_vendor_name${(await hasSecurityDetails()) ? ', security_details' : ''}
      `)
      .eq('community_id', community.id)
      .in('status', ['active', 'seasonal_closed', 'maintenance'])
      .order('display_order');
    if (aErr) throw aErr;

    // If no boundary-derived center, use average of amenity coords; if neither, null
    if (!center && amenities && amenities.length) {
      const withCoords = amenities.filter((a) => a.lat != null && a.lng != null);
      if (withCoords.length) {
        center = {
          lat: withCoords.reduce((s, a) => s + Number(a.lat), 0) / withCoords.length,
          lng: withCoords.reduce((s, a) => s + Number(a.lng), 0) / withCoords.length,
        };
      }
    }

    res.json({
      community: {
        id: community.id,
        name: community.name,
        slug: community.slug,
        hoa_legal_name: community.hoa_legal_name || community.name,
        center,
      },
      boundary,
      amenities: amenities || [],
    });
  } catch (err) {
    console.error('[portal] map lookup failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ============================================================================
// GET /api/portal/compliance
// Returns the auth'd homeowner's compliance state for their property:
//   - status (good | has_open_notices)
//   - open notices (active violations) with observation summary + cure date +
//     letter PDFs (signed URLs) + governing-doc citation
//   - past notices (resolved/cured in last 18 months)
//   - never includes community-aggregated data
//
// Vocabulary is staff-internal here (violation, courtesy, cure) — the page
// translates to homeowner-facing vocabulary at render time per the
// feedback_compliance_facing_tone memory.
// ============================================================================
router.get('/compliance', async (req, res) => {
  try {
    // Renter sessions REFUSED — compliance/violations are owner-class data.
    // Migration 186 capability matrix.
    const roleCheck = await assertOwnerLikeRole(req, res);
    if (!roleCheck) return;

    // Owner-or-manager scope resolution
    const scoped = await resolveScopedProperty(req, supabase, roleCheck.user);
    if (scoped.error === 'property_outside_manager_scope') {
      return res.status(403).json({ error: scoped.error });
    }
    const prop = scoped.property;
    if (!prop) {
      return res.json({
        status: 'unscoped',
        property: null,
        community: null,
        open: [],
        resolved: [],
      });
    }

    // Load violations for this property.
    // NOTE: violations has NO voided_at / severity / governing_doc_reference_id
    // columns — a voided case is current_stage='voided', a resolved one is
    // current_stage='cured'. Selecting non-existent columns made PostgREST fail
    // the WHOLE query (the tile 500'd for every real property; only demo mode
    // ever rendered). Real columns only.
    const { data: violations, error: vErr } = await supabase
      .from('violations')
      .select(`
        id, current_stage, cure_period_ends_at, opened_at, resolved_at, resolved_via,
        quality_status, opened_from_observation_id, primary_category_id
      `)
      .eq('property_id', prop.id)
      .order('opened_at', { ascending: false })
      .limit(50);
    if (vErr) throw vErr;

    // ACCURACY GATE (Ed 2026-08-27): a homeowner's compliance tile must show
    // ONLY notices we ACTUALLY MAILED them. The violations table is ~76%
    // phantom/unreviewed opens (AI + Vantaca imports with no letter ever sent) —
    // surfacing those would show homeowners "active notices" we never sent,
    // including phantom certified §209. So the open/resolved split is computed
    // first, then filtered to violations that have a real outbound letter below
    // (after lettersByViolation is built). Voided cases never surface.
    const openStages = ['courtesy_1', 'courtesy_2', 'certified_209', 'fine_assessed'];
    const openRaw = (violations || []).filter((v) => openStages.includes(v.current_stage));
    const resolvedRaw = (violations || []).filter((v) => v.current_stage === 'cured');

    // Load related observations + letters in parallel
    const observationIds = (violations || []).map((v) => v.opened_from_observation_id).filter(Boolean);
    const violationIds = (violations || []).map((v) => v.id);

    const [obsResp, lettersResp, photosResp] = await Promise.all([
      observationIds.length
        ? supabase.from('property_observations')
            .select('id, ai_description, category_id, ai_confidence, reviewer_status, created_at, inspection_photo_id')
            .in('id', observationIds)
        : Promise.resolve({ data: [] }),
      violationIds.length
        ? supabase.from('interactions')
            .select('id, violation_id, type, subject, sent_at, attachments, content')
            .in('violation_id', violationIds)
            .in('type', ['letter_courtesy_1', 'letter_courtesy_2', 'letter_209', 'letter_other'])
            .eq('direction', 'outbound')
            .order('sent_at', { ascending: false })
        : Promise.resolve({ data: [] }),
      Promise.resolve({ data: [] }),   // photos load below, from each observation's photo
    ]);
    if (obsResp.error) console.warn('[portal/compliance] observations lookup failed:', obsResp.error.message);
    if (lettersResp.error) console.warn('[portal/compliance] letters lookup failed:', lettersResp.error.message);
    // An observation points at its photo (property_observations.inspection_photo_id);
    // inspection_photos has no observation_id, so the old query returned nothing
    // and homeowners never saw the photo behind a notice (Ed 2026-11-21).
    const photoIds = (obsResp.data || []).map((o) => o.inspection_photo_id).filter(Boolean);
    if (photoIds.length) {
      const { data: ph, error: phErr } = await supabase.from('inspection_photos')
        .select('id, storage_path, captured_at').in('id', photoIds);
      if (phErr) console.warn('[portal/compliance] photos lookup failed:', phErr.message);
      const obsByPhoto = Object.fromEntries((obsResp.data || []).map((o) => [o.inspection_photo_id, o.id]));
      photosResp.data = (ph || []).map((p) => ({ ...p, observation_id: obsByPhoto[p.id] }));
    }

    const obsById = Object.fromEntries((obsResp.data || []).map((o) => [o.id, o]));
    const lettersByViolation = (lettersResp.data || []).reduce((m, l) => {
      (m[l.violation_id] = m[l.violation_id] || []).push(l);
      return m;
    }, {});
    const photosByObs = (photosResp.data || []).reduce((m, p) => {
      (m[p.observation_id] = m[p.observation_id] || []).push(p);
      return m;
    }, {});

    // The accuracy gate: keep only violations we actually MAILED the homeowner
    // (≥1 outbound letter with a sent_at). Phantom / internal-only opens with no
    // letter simply do not appear — the homeowner sees exactly the notices they
    // received, nothing we never sent.
    const wasMailed = (v) => (lettersByViolation[v.id] || []).some((l) => l.sent_at);
    const open = openRaw.filter(wasMailed);
    const resolved = resolvedRaw.filter(wasMailed);

    const enrich = async (v) => {
      const obs = v.opened_from_observation_id ? obsById[v.opened_from_observation_id] : null;
      const letters = lettersByViolation[v.id] || [];
      const photos = obs ? (photosByObs[obs.id] || []) : [];

      // Generate signed URLs for letter PDFs (best-effort)
      const letterLinks = [];
      for (const l of letters) {
        const att = Array.isArray(l.attachments) ? l.attachments : [];
        for (const a of att) {
          if (a.type === 'pdf' && a.storage_path) {
            try {
              const { data: signed } = await supabase.storage
                .from(a.bucket || 'violation-letters')
                .createSignedUrl(a.storage_path, 60 * 60 * 24 * 7);
              if (signed?.signedUrl) {
                letterLinks.push({
                  type: l.type,
                  subject: l.subject,
                  sent_at: l.sent_at,
                  url: signed.signedUrl,
                });
              }
            } catch (_) { /* skip */ }
          }
        }
      }

      // Photo signed URLs (only first photo to keep payload light; viewer can request more)
      const photoLinks = [];
      for (const p of photos.slice(0, 3)) {
        try {
          const { data: signed } = await supabase.storage
            .from('documents')
            .createSignedUrl(p.storage_path, 60 * 60 * 24 * 7);
          if (signed?.signedUrl) photoLinks.push({ url: signed.signedUrl, captured_at: p.captured_at });
        } catch (_) { /* skip */ }
      }

      // Compute days until cure
      let daysUntilCure = null;
      if (v.cure_period_ends_at) {
        const ms = new Date(v.cure_period_ends_at).getTime() - Date.now();
        daysUntilCure = Math.ceil(ms / 86400000);
      }

      return {
        id: v.id,
        stage: v.current_stage,
        opened_at: v.opened_at,
        resolved_at: v.resolved_at,
        cure_period_ends_at: v.cure_period_ends_at,
        days_until_cure: daysUntilCure,
        observation_summary: (obs?.ai_description || '').trim() || null,
        letters: letterLinks,
        photos: photoLinks,
      };
    };

    const enrichedOpen = await Promise.all(open.map(enrich));
    const enrichedResolved = await Promise.all(resolved.slice(0, 12).map(enrich));

    res.json({
      status: enrichedOpen.length ? 'has_open_notices' : 'in_good_standing',
      property: {
        id: prop.id,
        street_address: prop.street_address,
        lot_block_section: [
          prop.lot_number && `Lot ${prop.lot_number}`,
          prop.block_number && `Block ${prop.block_number}`,
          prop.section_number && `Section ${prop.section_number}`,
        ].filter(Boolean).join(', '),
      },
      community: {
        name: prop.communities?.name,
        slug: prop.communities?.slug,
        hoa_legal_name: prop.communities?.hoa_legal_name,
      },
      open: enrichedOpen,
      resolved: enrichedResolved,
    });
  } catch (err) {
    console.error('[portal] compliance failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ============================================================================
// GET /api/portal/documents
// Returns the auth'd homeowner's community's documents that are appropriate
// for homeowner viewing. Filters by category (no insurance, W9, litigation,
// management agreement, unit ledgers, etc.) and status='current'.
// Each doc gets a 24-hour signed URL for download.
// ============================================================================
const HOMEOWNER_DOC_CATEGORIES = [
  // Governing
  'declaration_ccrs', 'bylaws', 'rules_and_regulations',
  'resolutions_and_policies', 'design_document', 'articles_of_incorporation',
  // Financial
  'annual_budget', 'annual_financial_statements', 'current_unaudited_financials',
  // Meetings
  'annual_board_meeting_minutes', 'regular_meeting_minutes',
  // Reserves
  'reserve_study', 'reserve_report',
  // Forms
  'arc_application', 'key_fob_form', 'forms_and_applications',
  // Welcome
  'welcome_package',
];

// Renter-scoped document categories (migration 186 capability matrix).
// Renters see rules they need to follow + forms they may need + welcome
// info. They do NOT see governing documents (CCRs/bylaws are member-only
// in many states), financials, meeting minutes, or reserve studies.
const RENTER_DOC_CATEGORIES = [
  'rules_and_regulations',
  'design_document',          // architectural guidelines — they need to know what they CAN'T do to the property
  'forms_and_applications',   // amenity rental, fob, etc.
  'key_fob_form',
  'welcome_package',
];

const HOMEOWNER_DOC_GROUPS = {
  governing: {
    label: 'Governing Documents',
    icon: '📜',
    categories: ['declaration_ccrs', 'bylaws', 'articles_of_incorporation',
                 'rules_and_regulations', 'resolutions_and_policies', 'design_document'],
  },
  financial: {
    label: 'Financials',
    icon: '💵',
    categories: ['annual_budget', 'annual_financial_statements', 'current_unaudited_financials'],
  },
  meetings: {
    label: 'Meeting Minutes',
    icon: '📅',
    categories: ['annual_board_meeting_minutes', 'regular_meeting_minutes'],
  },
  reserves: {
    label: 'Reserves',
    icon: '🏦',
    categories: ['reserve_study', 'reserve_report'],
  },
  forms: {
    label: 'Forms',
    icon: '📋',
    categories: ['arc_application', 'key_fob_form', 'forms_and_applications'],
  },
  welcome: {
    label: 'Welcome',
    icon: '👋',
    categories: ['welcome_package'],
  },
};

const CATEGORY_LABELS = {
  declaration_ccrs: 'Declaration (CC&Rs)',
  bylaws: 'Bylaws',
  articles_of_incorporation: 'Articles of Incorporation',
  rules_and_regulations: 'Rules & Regulations',
  resolutions_and_policies: 'Resolutions & Policies',
  design_document: 'Architectural Guidelines',
  annual_budget: 'Annual Budget',
  annual_financial_statements: 'Annual Financial Statements',
  current_unaudited_financials: 'Recent Financials (Unaudited)',
  annual_board_meeting_minutes: 'Annual Meeting Minutes',
  regular_meeting_minutes: 'Board Meeting Minutes',
  reserve_study: 'Reserve Study',
  reserve_report: 'Reserve Report',
  arc_application: 'ARC Application Form',
  key_fob_form: 'Pool & Gate Access Form',
  forms_and_applications: 'Other Forms',
  welcome_package: 'Welcome Package',
};

router.get('/documents', async (req, res) => {
  try {
    // Role-aware: renters see a SCOPED subset of doc categories. The
    // assertOwnerLikeRole gate would over-restrict (renters DO get docs,
    // just fewer of them). So resolve user first, then pick category list.
    const roleCheck = await resolveUserWithRole(req, res);
    if (!roleCheck) return;
    const portalUserId = roleCheck.user.id;
    const isRenter = roleCheck.user.role === 'renter';
    const allowedCategories = isRenter ? RENTER_DOC_CATEGORIES : HOMEOWNER_DOC_CATEGORIES;

    // Renters reach their property via portal_user_residencies, not
    // portal_user_properties. Try both — single source: the residency
    // path takes precedence for renters.
    let prop = null;
    if (isRenter) {
      const { data: rscopes } = await supabase
        .from('portal_user_residencies')
        .select(`residency_id, property_residencies:residency_id (
          property_id, end_date,
          properties:property_id (community_id, communities:community_id (id, name, slug))
        )`)
        .eq('portal_user_id', portalUserId)
        .is('revoked_at', null)
        .limit(1);
      const r = rscopes && rscopes[0]?.property_residencies;
      // Renter access only valid while the residency is current
      if (r && !r.end_date && r.properties) {
        prop = r.properties;
      }
    } else {
      // Owner or manager — single helper handles both scope paths
      const scoped = await resolveScopedProperty(req, supabase, roleCheck.user);
      if (scoped.error === 'property_outside_manager_scope') {
        return res.status(403).json({ error: scoped.error });
      }
      // resolveScopedProperty returns a richer property shape; we only need
      // the community linkage downstream, so map to the same shape the
      // renter path produces.
      prop = scoped.property ? {
        community_id: scoped.property.community_id,
        communities: scoped.property.communities,
      } : null;
    }
    if (!prop) return res.json({ community: null, groups: {} });

    const community = prop.communities || {};

    // Pull homeowner-appropriate library_documents for this community
    const { data: docs, error } = await supabase
      .from('library_documents')
      .select('id, category, title, period_label, effective_date, file_path, file_name_normalized, status, approval_status, uploaded_at')
      .eq('management_company_id', BEDROCK_MGMT_CO_ID)
      .eq('community_id', community.id)
      .eq('status', 'current')
      .in('category', allowedCategories)
      .order('effective_date', { ascending: false, nullsFirst: false });
    if (error) throw error;

    // Generate signed URLs (24h)
    const enriched = [];
    for (const d of docs || []) {
      let signedUrl = null;
      if (d.file_path) {
        try {
          const { data: signed } = await supabase.storage
            .from('documents')
            .createSignedUrl(d.file_path, 60 * 60 * 24);
          signedUrl = signed?.signedUrl || null;
        } catch (_) { /* skip */ }
      }
      enriched.push({
        id: d.id,
        category: d.category,
        category_label: CATEGORY_LABELS[d.category] || d.category,
        title: d.title || d.file_name_normalized || CATEGORY_LABELS[d.category],
        period_label: d.period_label,
        effective_date: d.effective_date,
        download_url: signedUrl,
      });
    }

    // Group by section
    const groups = {};
    for (const [key, group] of Object.entries(HOMEOWNER_DOC_GROUPS)) {
      const items = enriched.filter((d) => group.categories.includes(d.category));
      if (items.length) {
        groups[key] = { label: group.label, icon: group.icon, items };
      }
    }

    res.json({
      community: { id: community.id, name: community.name, slug: community.slug },
      groups,
      total: enriched.length,
    });
  } catch (err) {
    console.error('[portal] documents failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ============================================================================
// GET /api/portal/property
// Returns property details + owner-of-record contacts + unified recent activity
// timeline (last 10 items across ARC apps, compliance, clubhouse rentals).
// ============================================================================
router.get('/property', async (req, res) => {
  try {
    const roleCheck = await assertOwnerLikeRole(req, res);
    if (!roleCheck) return;

    // Owner-or-manager scope resolution
    const scoped = await resolveScopedProperty(req, supabase, roleCheck.user);
    if (scoped.error === 'property_outside_manager_scope') {
      return res.status(403).json({ error: scoped.error });
    }
    if (!scoped.property) return res.json({ property: null });
    // Re-query for the full property details (extra columns not in helper)
    const { data: prop } = await supabase
      .from('properties')
      .select(`
        id, street_address, unit, city, state, zip, property_type, lot_number,
        community_id, vantaca_account_id, notes, created_at,
        communities:community_id (id, name, slug, hoa_legal_name)
      `)
      .eq('id', scoped.property.id)
      .maybeSingle();
    if (!prop) return res.json({ property: null });

    // Owners of record (current — end_date IS NULL)
    const { data: ownerships } = await supabase
      .from('property_ownerships')
      .select(`
        id, start_date, end_date, vesting, is_primary, source,
        contacts:contact_id (id, primary_email, primary_phone, full_name)
      `)
      .eq('property_id', prop.id)
      .is('end_date', null)
      .order('is_primary', { ascending: false });

    const owners = (ownerships || []).map((o) => ({
      name: o.contacts?.full_name || '—',
      email: o.contacts?.primary_email || null,
      phone: o.contacts?.primary_phone || null,
      is_primary: o.is_primary,
      start_date: o.start_date,
      vesting: o.vesting,
    }));

    // Unified activity timeline (best-effort across modules)
    const activity = [];
    try {
      // From the one case record (lib/acc/portal_view); no reference numbers.
      const arc = (await require('../lib/acc/portal_view').applicationsForLot(supabase, prop)).slice(0, 4);
      for (const a of arc) {
        activity.push({
          type: 'arc',
          icon: '🏗️',
          date: a.decided_at || a.submitted_at,
          summary: `Architectural request ${a.status_label.toLowerCase()}: ${a.project}`,
        });
      }
    } catch (_) { /* skip */ }

    try {
      const { data: viols } = await supabase
        .from('violations')
        .select('id, current_stage, opened_at, resolved_at')
        .eq('property_id', prop.id)
        .order('opened_at', { ascending: false })
        .limit(4);
      for (const v of viols || []) {
        if (v.resolved_at) {
          activity.push({
            type: 'compliance',
            icon: '✅',
            date: v.resolved_at,
            summary: 'Compliance notice resolved',
          });
        } else if (['courtesy_1', 'courtesy_2', 'certified_209', 'fine_assessed'].includes(v.current_stage)) {
          activity.push({
            type: 'compliance',
            icon: '⚠️',
            date: v.opened_at,
            summary: 'Active compliance notice opened',
          });
        }
      }
    } catch (_) { /* skip */ }

    try {
      const { data: rentals } = await supabase
        .from('amenity_rentals')
        .select('id, reference_number, event_date, status, amenity:amenities(name)')
        .eq('property_id', prop.id)
        .order('event_date', { ascending: false })
        .limit(4);
      for (const r of rentals || []) {
        activity.push({
          type: 'rental',
          icon: '🎉',
          date: r.event_date,
          summary: `${r.amenity?.name || 'Clubhouse'} reservation · ${r.reference_number} (${r.status.replace(/_/g, ' ')})`,
        });
      }
    } catch (_) { /* skip */ }

    activity.sort((a, b) => (b.date || '').localeCompare(a.date || ''));

    res.json({
      property: {
        id: prop.id,
        street_address: prop.street_address,
        unit: prop.unit,
        city: prop.city,
        state: prop.state,
        zip: prop.zip,
        property_type: prop.property_type,
        lot_number: prop.lot_number,
        vantaca_account_id: prop.vantaca_account_id,
        on_record_since: prop.created_at,
      },
      community: {
        id: prop.communities?.id,
        name: prop.communities?.name,
        slug: prop.communities?.slug,
        hoa_legal_name: prop.communities?.hoa_legal_name,
      },
      owners,
      activity: activity.slice(0, 10),
    });
  } catch (err) {
    console.error('[portal] property failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ============================================================================
// GET /api/portal/balance
// Returns current balance + last 12 snapshots + payment plan info if active.
// Driven by owner_ar_snapshots which is fed by drag-drop Vantaca AR PDFs.
// Real-time balance lives in Vantaca; we mirror for visibility per single-
// source-of-truth discipline (Vantaca is the GL of record).
// ============================================================================
router.get('/balance', async (req, res) => {
  try {
    // Renter sessions REFUSED at this endpoint — AR data is owner-class
    // financial info. Migration 186 capability matrix.
    const roleCheck = await assertOwnerLikeRole(req, res);
    if (!roleCheck) return;

    // Resolve target property — handles both owner and manager scope
    const scoped = await resolveScopedProperty(req, supabase, roleCheck.user);
    if (scoped.error === 'property_outside_manager_scope') {
      return res.status(403).json({ error: scoped.error });
    }
    const prop = scoped.property;
    if (!prop) return res.json({ property: null });
    const FA = require('../lib/portal/financial_access');
    const access = await FA.financialAccessFor(supabase, prop.community_id);
    if (!access.balance) return res.status(403).json({ error: 'balance_not_available', reason: access.reason, detail: FA.HIDDEN_REASON });
    // Whether this page may offer "Pay online": the same decision as the home Pay now
    // (financial_access + the connected account in this Stripe mode). Fail-closed.
    if (access.payments) {
      const { data: sc, error: scErr } = await supabase.from('communities').select('name, hoa_legal_name, stripe_connected_account_id').eq('id', prop.community_id).maybeSingle();
      if (scErr || !sc) { access.payments = false; access.reason = 'stripe_not_ready'; }
      else await applyConnectedAccountCheck(access, sc, '/balance');
    }

    const community = prop.communities || {};

    // Current balance via the unified resolver — single source of truth
    // across the transactions view + owner_ar_snapshots + enforcement state.
    const { resolveCurrentAR } = require('../lib/ar/resolve_current_ar');
    const ar = await resolveCurrentAR(supabase, {
      propertyId: prop.id,
      vantacaAccountId: prop.vantaca_account_id,
      communityId: prop.community_id,
    });

    // Snapshot history — still useful for the 12-month aging chart even
    // when the current balance comes from transactions. Empty array is fine.
    const { data: snaps } = await supabase
      .from('owner_ar_snapshots')
      .select(`
        id, snapshot_date, balance_total,
        bucket_0_30, bucket_31_60, bucket_61_90, bucket_91_120, bucket_over_120,
        at_legal, in_collections, payment_plan_active, payment_plan_terms_text,
        enforcement_stage
      `)
      .eq('property_id', prop.id)
      .order('snapshot_date', { ascending: false })
      .limit(12);

    let statusKey = 'no_data';
    let currentBlock = null;
    if (ar && ar.balance_cents != null) {
      const cents = Number(ar.balance_cents);
      const isPastDue = !!(ar.at_legal || ar.in_collections
        || ['certified_209', 'at_legal', 'with_attorney', 'in_collections', 'judgment', 'lien_filed']
            .includes(String(ar.enforcement_stage || '').toLowerCase()));
      statusKey = cents <= 0 ? 'current' : (isPastDue ? 'past_due' : 'open_balance');

      // Aging buckets come from the latest snapshot if present; transactions
      // doesn't carry aging metadata. So we surface them when we have them.
      const snapBuckets = (snaps && snaps[0]) || null;
      currentBlock = {
        snapshot_date: ar.as_of,
        balance_total: cents / 100,
        bucket_0_30: Number(snapBuckets?.bucket_0_30 || 0),
        bucket_31_60: Number(snapBuckets?.bucket_31_60 || 0),
        bucket_61_90: Number(snapBuckets?.bucket_61_90 || 0),
        bucket_91_120: Number(snapBuckets?.bucket_91_120 || 0),
        bucket_over_120: Number(snapBuckets?.bucket_over_120 || 0),
        at_legal: !!ar.at_legal,
        in_collections: !!ar.in_collections,
        payment_plan_active: !!ar.payment_plan_active,
        payment_plan_terms_text: ar.payment_plan_terms_text || null,
        enforcement_stage: ar.enforcement_stage || null,
        source: ar.source,
      };
    } else {
      const zero = noActivityZeroBalance(prop, access);
      if (zero) {
        statusKey = 'current';
        currentBlock = {
          snapshot_date: zero.as_of, balance_total: 0,
          bucket_0_30: 0, bucket_31_60: 0, bucket_61_90: 0, bucket_91_120: 0, bucket_over_120: 0,
          at_legal: false, in_collections: false, payment_plan_active: false,
          payment_plan_terms_text: null, enforcement_stage: (ar && ar.enforcement_stage) || null, source: zero.source,
        };
      }
    }
    const current = currentBlock;
    // One summary for the top of the page (Ed 2026-12-04): current / upcoming (not yet due) / in process / total,
    // "as of" the VERIFIED ledger-through date (never the lot's last transaction date).
    const upcomingLine = await require('../lib/portal/upcoming_assessment').upcomingAssessmentFor(supabase, { communityId: prop.community_id, propertyId: prop.id });
    const balanceSummary = current
      ? await require('../lib/portal/balance_summary').summaryFor(supabase, { communityId: prop.community_id, propertyId: prop.id, balanceCents: Math.round((Number(current.balance_total) || 0) * 100), access, upcoming: upcomingLine })
      : null;
    if (current && balanceSummary && balanceSummary.as_of) current.snapshot_date = balanceSummary.as_of;

    res.json({
      property: {
        id: prop.id,
        street_address: prop.street_address,
      },
      community: {
        id: prop.community_id,
        name: community.name,
        slug: community.slug,
        hoa_legal_name: community.hoa_legal_name,
        // Online payment open for this association right now (boolean only).
        payments_enabled: access.payments === true,
        // Who may pay this lot: the same answer as the Pay page (paymentAccessForLot).
        payment_access: await paymentAccessForLot(roleCheck.user, roleCheck.mimic, prop.id),
        // Where to mail a check: the association's lockbox / PO Box if it has
        // one, else c/o Bedrock's office (same source as the printed statement).
        remit: await (async () => {
          const { data: pc, error: pe } = await supabase.from('communities').select('name, legal_name, hoa_legal_name, letter_pay_to_name, letter_pay_to_address').eq('id', prop.community_id).maybeSingle();
          if (pe) console.warn('[portal balance] pay-to lookup failed:', pe.message);
          const src = pc || community;
          const r = require('../lib/payments/remit_address').remitTo(src, src.hoa_legal_name || src.legal_name || src.name);
          return { name: r.name, block: r.block };
        })(),
      },
      status: statusKey,
      // Separate from the current balance (Ed 2026-12-01): the coming year's confirmed
      // assessment, labeled not yet billed; null when none. Pay stays the current balance.
      upcoming_assessment: upcomingLine,
      balance_summary: balanceSummary,
      current: current ? {
        snapshot_date: current.snapshot_date,
        balance_total: Number(current.balance_total) || 0,
        bucket_0_30: Number(current.bucket_0_30) || 0,
        bucket_31_60: Number(current.bucket_31_60) || 0,
        bucket_61_90: Number(current.bucket_61_90) || 0,
        bucket_91_120: Number(current.bucket_91_120) || 0,
        bucket_over_120: Number(current.bucket_over_120) || 0,
        at_legal: current.at_legal,
        in_collections: current.in_collections,
        payment_plan_active: current.payment_plan_active,
        payment_plan_terms_text: current.payment_plan_terms_text,
        enforcement_stage: current.enforcement_stage,
      } : null,
      history: (snaps || []).slice(1).map((s) => ({
        snapshot_date: s.snapshot_date,
        balance_total: Number(s.balance_total) || 0,
        enforcement_stage: s.enforcement_stage,
      })),
    });
  } catch (err) {
    console.error('[portal] balance failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ============================================================================
// ============================================================================
// GET /api/portal/transactions
// Returns the signed-in homeowner's transaction history + running balance
// for the property they're scoped to. Plus the freshness disclosure —
// "Financial activity current as of [date]" — pulled from the latest
// committed upload batch for the community.
//
// Renters refused (per migration 186 capability matrix — financial data
// is owner-class).
//
// Query params:
//   property_id — optional, defaults to the user's first property
//   limit       — optional, default 100
// ============================================================================
router.get('/transactions', async (req, res) => {
  try {
    const roleCheck = await assertOwnerLikeRole(req, res);
    if (!roleCheck) return;

    // Owner-or-manager scope resolution
    const scoped = await resolveScopedProperty(req, supabase, roleCheck.user);
    if (scoped.error === 'property_outside_manager_scope') {
      return res.status(403).json({ error: scoped.error });
    }
    const prop = scoped.property;
    if (!prop) return res.json({ property: null, transactions: [], balance: null, freshness: null });
    const FA = require('../lib/portal/financial_access');
    const access = await FA.financialAccessFor(supabase, prop.community_id);
    if (!access.balance) return res.status(403).json({ error: 'balance_not_available', reason: access.reason, detail: FA.HIDDEN_REASON });

    const community = prop.communities || {};
    const vantacaAccountId = prop.vantaca_account_id;   // displayed only; not the key

    if (!vantacaAccountId) {
      // Native (trustEd-numbered) lot: unchanged in this deployment. Showing
      // native ledgers in the portal is a separate decision.
      return res.json({
        property: { id: prop.id, address: prop.street_address, community_name: community.name },
        transactions: [],
        balance: null,
        freshness: null,
        note: 'This property has no Vantaca account number on file. Transaction history is not available until that linkage is set.',
      });
    }

    const limit = Math.min(parseInt(req.query.limit || '100', 10), 500);

    // The CURRENT OWNER's tenure only (committed batches, on the lot's current
    // account), newest first with a deterministic tiebreak. A prior owner's
    // rows and legacy accounts never appear here.
    const { currentOwnerActivity, currentOwnerBalance } = require('../lib/ar/current_owner_ledger');
    const visibleTxns = await currentOwnerActivity(supabase, prop.id, { ascending: false, limit });
    const balance = await currentOwnerBalance(supabase, prop.id);

    // "Shown through" = the date the owner verified this association's homeowner
    // ledger complete through (balances switch). Never the latest import batch:
    // its date says nothing about completeness, and its label is another owner's
    // transaction text (e.g. a closing payoff check number). (Ed 2026-11-27.)
    const freshness = access.ledger_through ? { as_of_date: access.ledger_through } : null;

    // Running balance computed from this owner's own ledger, newest first: the
    // balance after the newest row is the current balance, and each older row's
    // is the newer one minus the newer row's amount. Vantaca's imported running
    // balance is not used: it is absent on native rows and spans prior owners.
    const runningAfter = [];
    if (balance && balance.balance_cents != null) {
      let rb = Number(balance.balance_cents);
      for (const t of visibleTxns) { runningAfter.push(rb); rb -= Number(t.amount_cents || 0); }
    }

    res.json({
      property: {
        id: prop.id,
        address: prop.street_address,
        community_id: community.id,
        community_name: community.name,
        vantaca_account_id: vantacaAccountId,
      },
      transactions: visibleTxns.map((t, i) => ({
        id: t.id,
        date: t.transaction_date,
        description: t.description,
        type: t.txn_type,
        amount_cents: t.amount_cents,
        running_balance_cents: runningAfter.length ? runningAfter[i] : null,
      })),
      balance: balance ? {
        balance_cents: balance.balance_cents,
        most_recent_txn_date: balance.most_recent_txn_date,
      } : null,
      freshness,
    });
  } catch (err) {
    console.error('[portal/transactions] failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ============================================================================
// GET /api/portal/meetings
// Returns upcoming meetings (from events table where event_type contains
// 'meeting') + past meeting minutes (library_documents with meeting categories).
// ============================================================================
// ---- CHAMBER (live meetings) — member-only, community resolved server-side --
// The homeowner never sees a stream link or a community_id in the client;
// access + attendance are enforced here off the authenticated session.
async function _portalChamberScope(req, res) {
  const roleCheck = await assertOwnerLikeRole(req, res);   // renters refused (§209)
  if (!roleCheck) return null;
  const scoped = await resolveScopedProperty(req, supabase, roleCheck.user);
  if (scoped.error === 'property_outside_manager_scope') { res.status(403).json({ error: scoped.error }); return null; }
  const prop = scoped.property;
  if (!prop) { res.json({ broadcast: null }); return null; }
  return { user: roleCheck.user, prop, community_id: prop.community_id };
}
router.get('/chamber', async (req, res) => {
  try {
    const s = await _portalChamberScope(req, res); if (!s) return;
    res.json(await chamberLive({ community_id: s.community_id, contact_id: s.user.id, audience: 'homeowner' }));
  } catch (err) { console.error('[portal] chamber live failed:', err.message); res.status(500).json({ error: safeErrorMessage(err) }); }
});
router.post('/chamber/:broadcastId/speak', express.json(), async (req, res) => {
  try {
    const s = await _portalChamberScope(req, res); if (!s) return;
    const name = req.body?.display_name || s.prop.street_address || 'Homeowner';
    res.json(await chamberSpeak({ broadcast_id: req.params.broadcastId, contact_id: s.user.id, display_name: name, property_address: s.prop.street_address, topic: req.body?.topic, audience: 'homeowner', community_id: s.community_id }));
  } catch (err) {
    if (err.code === 'notfound') return res.status(404).json({ error: err.message });
    console.error('[portal] chamber speak failed:', err.message); res.status(500).json({ error: safeErrorMessage(err) });
  }
});
router.post('/chamber/:broadcastId/viewer', express.json(), async (req, res) => {
  try {
    const s = await _portalChamberScope(req, res); if (!s) return;
    res.json(await chamberHeartbeat({ broadcast_id: req.params.broadcastId, contact_id: s.user.id, display_name: s.prop.street_address, audience: 'homeowner', community_id: s.community_id }));
  } catch (err) {
    if (err.code === 'notfound') return res.status(404).json({ error: err.message });
    console.error('[portal] chamber viewer failed:', err.message); res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ----------------------------------------------------------------------------
// GET /api/portal/community-calendar
// One calendar for the community: social events, board meetings, and the dates
// the clubhouse is already taken.
//
// Ed 2026-08-20: "i want to also add events tile in portal" and "we need to
// connect it to our calendar for each community."
//
// It READS the three sources rather than copying them into a calendar table.
// A rental copied into an events row is a second copy of a fact that then
// drifts when the booking moves or cancels, which is the parallel-silo problem
// this codebase has already paid for twice. The booking stays the one true
// record; the calendar is a view over it.
//
// PRIVACY: a clubhouse booking shows as "Clubhouse reserved" and nothing else.
// Neighbours need to know the date is taken so they do not try to book it. They
// do not need the renter's name, their party, or how many people are coming.
// The renter never agreed to be published to their neighbours.
// ----------------------------------------------------------------------------
router.get('/community-calendar', async (req, res) => {
  try {
    const roleCheck = await assertOwnerLikeRole(req, res);
    if (!roleCheck) return;

    const scoped = await resolveScopedProperty(req, supabase, roleCheck.user);
    if (scoped.error === 'property_outside_manager_scope') {
      return res.status(403).json({ error: scoped.error });
    }
    const prop = scoped.property;
    if (!prop) return res.json({ community: null, items: [] });
    const community = prop.communities || {};

    // A calendar is only useful looking forward, with a little history so an
    // empty month does not read as broken.
    // One calendar for the tile and for Claire (lib/portal/community_calendar).
    const items = await require('../lib/portal/community_calendar').communityCalendarItems(supabase, community.id);

    res.json({
      community: { id: community.id, name: community.name, slug: community.slug },
      items,
      counts: {
        events: items.filter((i) => i.kind === 'event').length,
        meetings: items.filter((i) => i.kind === 'meeting').length,
        bookings: items.filter((i) => i.kind === 'amenity_booking').length,
      },
    });
  } catch (err) {
    console.error('[portal.community-calendar]', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

router.get('/meetings', async (req, res) => {
  try {
    // Renter sessions REFUSED — meetings are owner/member-only (statutory
    // in TX § 209). Migration 186 capability matrix.
    const roleCheck = await assertOwnerLikeRole(req, res);
    if (!roleCheck) return;

    // Owner-or-manager scope resolution
    const scoped = await resolveScopedProperty(req, supabase, roleCheck.user);
    if (scoped.error === 'property_outside_manager_scope') {
      return res.status(403).json({ error: scoped.error });
    }
    const prop = scoped.property;
    if (!prop) return res.json({ community: null, upcoming: [], past: [] });

    const community = prop.communities || {};

    // Upcoming meetings — events table, future-dated, meeting-type
    const today = new Date().toISOString();
    let upcoming = [];
    try {
      const { data: events } = await supabase
        .from('events')
        .select('id, name, event_type, description, location, scheduled_start_at, status')
        .eq('community_id', community.id)
        .in('event_type', ['annual_meeting', 'board_meeting', 'special_meeting', 'meeting'])
        .gte('scheduled_start_at', today)
        .order('scheduled_start_at', { ascending: true })
        .limit(6);
      upcoming = (events || []).map((e) => ({
        id: e.id,
        name: e.name,
        type: e.event_type,
        type_label: meetingTypeLabel(e.event_type),
        description: e.description,
        location: e.location,
        scheduled_start_at: e.scheduled_start_at,
        status: e.status,
      }));
    } catch (_) { /* skip */ }

    // Past meeting minutes — library_documents in meeting categories
    let past = [];
    try {
      const { data: docs } = await supabase
        .from('library_documents')
        .select('id, category, title, period_label, effective_date, file_path, file_name_normalized, uploaded_at')
        .eq('management_company_id', BEDROCK_MGMT_CO_ID)
        .eq('community_id', community.id)
        .eq('status', 'current')
        .in('category', ['annual_board_meeting_minutes', 'regular_meeting_minutes'])
        .order('effective_date', { ascending: false, nullsFirst: false })
        .limit(12);

      for (const d of docs || []) {
        let url = null;
        if (d.file_path) {
          try {
            const { data: signed } = await supabase.storage
              .from('documents')
              .createSignedUrl(d.file_path, 60 * 60 * 24);
            url = signed?.signedUrl || null;
          } catch (_) { /* skip */ }
        }
        past.push({
          id: d.id,
          type: d.category,
          type_label: d.category === 'annual_board_meeting_minutes' ? 'Annual Meeting' : 'Board Meeting',
          title: d.title || d.file_name_normalized,
          period_label: d.period_label,
          effective_date: d.effective_date,
          minutes_url: url,
        });
      }
    } catch (_) { /* skip */ }

    res.json({
      community: {
        id: community.id,
        name: community.name,
        slug: community.slug,
        hoa_legal_name: community.hoa_legal_name,
      },
      upcoming,
      past,
    });
  } catch (err) {
    console.error('[portal] meetings failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

function meetingTypeLabel(t) {
  return ({
    annual_meeting: 'Annual Meeting',
    board_meeting: 'Board Meeting',
    special_meeting: 'Special Meeting',
    meeting: 'Meeting',
  })[t] || 'Meeting';
}

// ============================================================================
// POST /api/portal/tutorial-dismissed
// ----------------------------------------------------------------------------
// Called by the frontend overlay when a homeowner dismisses or completes the
// first-login tutorial. Sets portal_users.tutorial_dismissed_at = now() so
// the overlay doesn't auto-show on subsequent logins. The user can still
// re-launch the tutorial manually via the "Tour" link in the portal header —
// that path doesn't re-update the timestamp (we don't track repeat views).
//
// Idempotent: re-calling has no effect after the first call (already
// dismissed). Safe to call on every dismissal attempt without checking
// state first.
// ============================================================================
router.post('/tutorial-dismissed', async (req, res) => {
  try {
    const { portalUserId } = resolvePortalUser(req);
    if (!portalUserId) return res.status(401).json({ error: 'not signed in' });
    await supabase
      .from('portal_users')
      .update({ tutorial_dismissed_at: new Date().toISOString() })
      .eq('id', portalUserId)
      .is('tutorial_dismissed_at', null); // only set on first dismissal
    await logAudit('tutorial_dismissed', { portal_user_id: portalUserId, ip_address: req.ip });
    res.json({ ok: true });
  } catch (err) {
    console.error('[portal] tutorial-dismissed failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ============================================================================
// POST /api/portal/logout
// ============================================================================
router.post('/logout', async (req, res) => {
  const { portalUserId, mimic } = resolvePortalUser(req);
  // Always clear both cookies on logout — if staff was mimicking, end mimic
  // session too so we don't leave a stale mimic cookie that takes precedence
  // on next visit.
  clearMimicCookie(res);
  if (mimic) {
    await logAudit('mimic_end', {
      portal_user_id: mimic.portal_user_id,
      performed_by: mimic.staff_email,
      ip_address: req.ip,
      notes: 'mimic ended via logout',
    });
  }
  if (portalUserId) {
    await logAudit('portal_logout', { portal_user_id: portalUserId, ip_address: req.ip });
  }
  clearPortalCookie(res);
  res.json({ ok: true });
});

// ============================================================================
// MESSAGES — Phase 1 homeowner-side endpoints
// ----------------------------------------------------------------------------
// Wired to homeowner_threads + messages tables (migration 161). Auth via
// portal cookie. Homeowner sees threads anchored to ANY property they have
// access to (via portal_user_properties).
// ============================================================================

// Resolve the contact_id + accessible property_ids for the signed-in
// portal user. Returns null if not authenticated. Manager-aware: if the
// user is a manager and ?property_id is passed AND the property is in
// scope, that property_id is returned so the manager sees the same
// messages a real homeowner would.
async function resolveHomeownerScope(req) {
  const { portalUserId } = resolvePortalUser(req);
  if (!portalUserId) return null;

  // portal_users -> contact_id + role
  const { data: user } = await supabase
    .from('portal_users')
    .select('id, contact_id, email, full_name, role, status')
    .eq('id', portalUserId)
    .maybeSingle();
  if (!user || user.status === 'revoked') return null;   // a revoked user's live cookie reads nothing

  let propertyIds = [];

  if (user.role === 'manager') {
    // Manager path — read property_id from query (or stored). Verify scope.
    const requestedPid = String(req.query?.property_id || '').trim();
    if (requestedPid) {
      const { data: prop } = await supabase
        .from('properties')
        .select('id, community_id')
        .eq('id', requestedPid)
        .maybeSingle();
      if (prop) {
        const { data: scopeRows } = await supabase
          .from('portal_manager_scope')
          .select('community_id')
          .eq('portal_user_id', user.id)
          .is('revoked_at', null);
        const portfolioWide = (scopeRows || []).some(s => s.community_id === null);
        const allowed = new Set((scopeRows || []).map(s => s.community_id).filter(Boolean));
        if (portfolioWide || allowed.has(prop.community_id)) {
          propertyIds = [prop.id];
        }
      }
    }
  } else {
    // Owner / renter / board: unrevoked grants, open association, and (owner
    // class) still the owner of record. One helper for every owner route.
    propertyIds = await require('../lib/portal/owner_access').portalPropertyIds(supabase, user);
  }

  return { portal_user_id: portalUserId, contact_id: user.contact_id, full_name: user.full_name, email: user.email, role: user.role, property_ids: propertyIds };
}

// ----------------------------------------------------------------------------
// Portal messages enter the Communications hub directly (Ed 2026-12-04).
// They used to reach staff only as a Resend email to info@, which ingest files as
// dismissed when it comes from a no-reply sender, so a homeowner's message could
// disappear unseen. lib/comms/portal_intake writes the hub work item (routed to the
// right teammate, Claire by default) and opens Amanda's tracked item. It throws on
// failure, and the routes below then undo the portal row and tell the homeowner the
// message was not sent: nothing is accepted and then lost.
// ----------------------------------------------------------------------------
const PORTAL_NOT_SENT = 'Your message could not be delivered to our team just now, so it was not sent. Please try again in a few minutes, or call (832) 588-2485.';
// Whose conversation: lib/portal/thread_visibility (a prior owner's correspondence never shows to a later owner).
const visibleThreads = (scope, threads) => require('../lib/portal/thread_visibility').visibleThreads(supabase, scope, threads);

// A former client association (Ed 2026-12-04 standing rule): its conversations stay readable, but no new message
// is taken, routed or answered. -> the refusal body, or null when messages are open.
async function formerClientRefusal(communityId) {
  const life = await require('../lib/comms/threads').correspondenceAllowed(communityId);
  if (life.allowed) return null;
  const name = (life.row && life.row.name) || 'this association';
  return { error: 'former_client', message: `Bedrock no longer manages ${name}, so new messages cannot be sent here. Your past conversations stay available to read. For help now, please contact your association's current management company.` };
}

// Homeowner attachments on portal messages (Ed 2026-12-04, lib/comms/portal_files): the cookie is checked before
// the multipart body is parsed, publicUpload() applies every limit, and portal_files checks the bytes.
const PF = require('../lib/comms/portal_files');
const portalMessageUpload = publicUpload({
  route: 'POST /api/portal/messages',
  fileSize: PF.MAX_FILE_BYTES,
  files: PF.MAX_FILES,
  maxTotalBytes: PF.MAX_TOTAL_BYTES,
});

async function recordInHub({ threadId, messageId, propertyId, communityId, contactId, scope, subject, body, isReply, files = [] }) {
  const rec = await require('../lib/comms/portal_intake').recordPortalMessage(supabase, {
    threadId, messageId, sender: { email: scope.email || null, name: scope.full_name || null },
    subject, body, communityId, propertyId, contactId, isReply, attachments: files,
  });
  if (rec && !rec.existing && files.length) await PF.recordInHub(supabase, { emailId: rec.email_id, files, communityId, propertyId, contactId, senderEmail: scope.email });
  // The event that starts the answer (Ed 2026-12-04: event driven, nothing polls). After the response is
  // sent: a conversation about a record (an ACC application) goes to that record's workflow (its registered
  // hook); any other message is answered by its teammate under the same rules as email
  // (lib/comms/portal_responder). Either way the hub row and Amanda's item already exist.
  if (rec && !rec.existing) {
    setImmediate(async () => {
      try {
        const T = require('../lib/comms/threads');
        const { data: th } = await supabase.from('homeowner_threads').select('id, community_id, property_id, primary_contact_id, subject, related_type, related_id, assigned_persona').eq('id', threadId).maybeSingle();
        if (th && th.related_type && T.hasThreadHooks(th.related_type)) {
          await T.runThreadHooks(supabase, { thread: th, message: { id: messageId, body_text: body, channel: 'portal' }, files: files.map(({ storage_path, filename, mime, size_bytes }) => ({ storage_path, filename, mime, size_bytes })) });
          return;
        }
        await require('../lib/comms/portal_responder').respond(supabase, { emailId: rec.email_id, threadId, messageId });
      } catch (e) { console.warn('[portal/messages] answer step failed (the message is in the hub with its Amanda item):', e.message); }
    });
  }
  return rec;
}

// ----------------------------------------------------------------------------
// GET /api/portal/messages
// List the homeowner's open threads across all accessible properties.
// Query params:
//   property_id  (optional) — filter to one property
//   include_closed=true     — include closed threads
// ----------------------------------------------------------------------------
router.get('/messages', async (req, res) => {
  try {
    const scope = await resolveHomeownerScope(req);
    if (!scope) return res.status(401).json({ error: 'not_signed_in' });
    if (scope.property_ids.length === 0) return res.json({ threads: [] });

    let q = supabase
      .from('homeowner_threads')
      .select(`
        id, community_id, property_id, primary_contact_id, subject, topic_tag, next_action_status,
        last_message_at, last_responder_type, created_at, closure_proposed_at,
        properties:property_id(street_address, lot_number),
        communities:community_id(name)
      `)
      .in('property_id', scope.property_ids)
      .order('last_message_at', { ascending: false, nullsFirst: false })
      .limit(200);

    const propertyFilter = req.query.property_id ? String(req.query.property_id) : null;
    if (propertyFilter) {
      if (!scope.property_ids.includes(propertyFilter)) return res.status(403).json({ error: 'forbidden' });
      q = q.eq('property_id', propertyFilter);
    }
    if (String(req.query.include_closed || 'false') !== 'true') q = q.neq('next_action_status', 'closed');

    const { data: all, error } = await q;
    if (error) return res.status(500).json({ error: 'list_failed' });
    const data = (await visibleThreads(scope, all)).map(({ primary_contact_id: _c, ...t }) => t);

    // Compute unread count per thread for the homeowner side. A message is
    // "unread by homeowner" if direction='outbound' and read_at is null.
    const threadIds = (data || []).map((t) => t.id);
    const unreadByThread = {};
    if (threadIds.length > 0) {
      const { data: unread } = await supabase
        .from('messages')
        .select('thread_id')
        .in('thread_id', threadIds)
        .eq('direction', 'outbound')
        .is('read_at', null);
      for (const row of (unread || [])) {
        unreadByThread[row.thread_id] = (unreadByThread[row.thread_id] || 0) + 1;
      }
    }

    const decorated = (data || []).map((t) => ({ ...t, unread_count: unreadByThread[t.id] || 0 }));
    res.json({ threads: decorated, properties: scope.property_ids });
  } catch (err) {
    console.error('[portal/messages] list failed:', err.message);
    res.status(500).json({ error: 'list_failed' });
  }
});

// ----------------------------------------------------------------------------
// GET /api/portal/messages/:threadId — thread detail + messages
// Marks all outbound (homeowner-bound) messages as read_at = now.
// ----------------------------------------------------------------------------
router.get('/messages/:threadId', async (req, res) => {
  try {
    const scope = await resolveHomeownerScope(req);
    if (!scope) return res.status(401).json({ error: 'not_signed_in' });

    const { data: thread, error: thErr } = await supabase
      .from('homeowner_threads')
      .select(`
        id, community_id, property_id, primary_contact_id, subject, next_action_status,
        last_message_at, closure_proposed_at, closed_at,
        properties:property_id(street_address, lot_number),
        communities:community_id(name)
      `)
      .eq('id', req.params.threadId)
      .maybeSingle();
    if (thErr) return res.status(500).json({ error: 'fetch_failed' });
    if (!thread) return res.status(404).json({ error: 'not_found' });
    if (!scope.property_ids.includes(thread.property_id)) return res.status(403).json({ error: 'forbidden' });
    if (!(await visibleThreads(scope, [thread])).length) return res.status(404).json({ error: 'not_found' });
    delete thread.primary_contact_id;

    const { data: messages } = await supabase
      .from('messages')
      .select('id, direction, sender_type, sender_display_name, body_text, channel, created_at, read_at, attachments_jsonb')
      .eq('thread_id', thread.id)
      .order('created_at', { ascending: true });
    // Files as short-lived links, never storage paths (lib/comms/portal_files).
    for (const m of messages || []) { m.attachments = await PF.signedForHomeowner(supabase, m.attachments_jsonb); delete m.attachments_jsonb; }

    // Mark all outbound messages as read by the homeowner
    try {
      await supabase
        .from('messages')
        .update({ read_at: new Date().toISOString(), read_count: 1, last_read_at: new Date().toISOString() })
        .eq('thread_id', thread.id)
        .eq('direction', 'outbound')
        .is('read_at', null);
    } catch (_) {}

    res.json({ thread, messages: messages || [] });
  } catch (err) {
    console.error('[portal/messages] detail failed:', err.message);
    res.status(500).json({ error: 'fetch_failed' });
  }
});

// ----------------------------------------------------------------------------
// POST /api/portal/messages — create a new thread (homeowner-initiated)
// Body: { property_id, subject, body_text }
// ----------------------------------------------------------------------------
router.post('/messages', requirePortalCookie, express.json({ limit: '256kb' }), portalMessageUpload.any(), async (req, res) => {
  try {
    const scope = await resolveHomeownerScope(req);
    if (!scope) return res.status(401).json({ error: 'not_signed_in' });

    const propertyId = String(req.body?.property_id || '').trim();
    const subject = String(req.body?.subject || '').trim().slice(0, 200);
    const fv = PF.validate(req.files);
    if (!fv.ok) return res.status(400).json({ error: fv.error, message: fv.message });
    const body = String(req.body?.body_text || '').trim() || (fv.files.length ? '(attached files)' : '');
    if (!propertyId) return res.status(400).json({ error: 'property_id_required' });
    if (!subject) return res.status(400).json({ error: 'subject_required' });
    if (!body) return res.status(400).json({ error: 'body_text_required' });
    if (!scope.property_ids.includes(propertyId)) return res.status(403).json({ error: 'forbidden' });

    // Look up community + computed first-response due
    const { data: prop } = await supabase
      .from('properties')
      .select('community_id')
      .eq('id', propertyId)
      .maybeSingle();
    if (!prop) return res.status(404).json({ error: 'property_not_found' });
    const closed = await formerClientRefusal(prop.community_id);
    if (closed) return res.status(409).json(closed);

    // SLA target: 8 business hours via the shared sla_engine helper.
    const { computeFirstResponseDueAt } = require('../lib/messaging/sla_engine');
    const dueAt = computeFirstResponseDueAt(new Date()).toISOString();

    // A thread needs a contact. A portal user invited with an email that does
    // not match their contact record has none, and every message they sent
    // failed with a bare create_failed (Ed 2026-11-21 portal testing). Fall
    // back to the lot's current owner of record (same source as payments).
    let contactId = scope.contact_id;
    if (!contactId) {
      const { data: ten, error: tenErr } = await supabase.from('ownership_tenures')
        .select('id').eq('property_id', propertyId).eq('kind', 'owner').is('end_date', null).limit(1).maybeSingle();
      if (tenErr) console.warn('[portal/messages] owner tenure lookup failed:', tenErr.message);
      if (ten) {
        const { data: own, error: ownErr } = await supabase.from('property_ownerships')
          .select('contact_id').eq('tenure_id', ten.id).order('is_primary', { ascending: false }).limit(1).maybeSingle();
        if (ownErr) console.warn('[portal/messages] owner contact lookup failed:', ownErr.message);
        contactId = own ? own.contact_id : null;
      }
    }
    if (!contactId) {
      console.warn(`[portal/messages] no contact for portal user ${scope.portal_user_id} on property ${propertyId}`);
      return res.status(409).json({ error: 'no_contact_on_file', message: 'We could not match your account to this home. Please call (832) 588-2485 or email info@bedrocktx.com and we will fix it.' });
    }

    const { data: thread, error: thErr } = await supabase
      .from('homeowner_threads')
      .insert({
        community_id: prop.community_id,
        property_id: propertyId,
        primary_contact_id: contactId,
        subject,
        next_action_status: 'awaiting_staff_first_response',
        first_response_due_at: dueAt,
      })
      .select()
      .single();
    if (thErr) {
      console.error('[portal/messages] thread insert failed:', thErr.message);
      return res.status(500).json({ error: 'create_failed' });
    }

    // First message — the body the homeowner just typed.
    const { data: firstMsg, error: msgErr } = await supabase.from('messages').insert({
      thread_id: thread.id,
      direction: 'inbound',
      sender_type: 'homeowner',
      sender_id: contactId,
      sender_display_name: scope.full_name || scope.email,
      channel: 'portal',
      body_text: body,
    }).select('id').single();
    if (msgErr) {
      // Never leave a thread with no message: the homeowner would think it sent.
      console.error('[portal/messages] first message insert failed:', msgErr.message);
      await supabase.from('homeowner_threads').delete().eq('id', thread.id);
      return res.status(500).json({ error: 'create_failed' });
    }
    let files = [];
    try {
      files = await PF.store(supabase, { threadId: thread.id, messageId: firstMsg.id, files: fv.files });
      if (files.length) {
        const { error: aErr } = await supabase.from('messages').update({ attachments_jsonb: files.map(({ is_image: _i, ...f }) => f) }).eq('id', firstMsg.id);
        if (aErr) throw new Error(`attachments not recorded: ${aErr.message}`);
      }
    } catch (e) {
      console.error(`[portal/messages] ATTACHMENTS NOT STORED, thread ${thread.id} withdrawn:`, e.message);
      await PF.remove(supabase, files.map((f) => f.storage_path));
      await supabase.from('homeowner_threads').delete().eq('id', thread.id);
      return res.status(503).json({ error: 'not_delivered', message: PORTAL_NOT_SENT });
    }
    try {
      await recordInHub({ threadId: thread.id, messageId: firstMsg.id, propertyId, communityId: prop.community_id, contactId, scope, subject, body, isReply: false, files });
    } catch (e) {
      console.error(`[portal/messages] HUB INTAKE FAILED, thread ${thread.id} withdrawn:`, e.message);
      await PF.remove(supabase, files.map((f) => f.storage_path));
      const { error: delErr } = await supabase.from('homeowner_threads').delete().eq('id', thread.id);
      if (delErr) console.error(`[portal/messages] thread ${thread.id} could not be withdrawn:`, delErr.message);
      return res.status(503).json({ error: 'not_delivered', message: PORTAL_NOT_SENT });
    }

    res.status(201).json({ thread });
  } catch (err) {
    console.error('[portal/messages] create failed:', err.message);
    res.status(500).json({ error: 'create_failed' });
  }
});

// ----------------------------------------------------------------------------
// POST /api/portal/messages/:threadId/reply — homeowner reply
// ----------------------------------------------------------------------------
router.post('/messages/:threadId/reply', requirePortalCookie, express.json({ limit: '256kb' }), portalMessageUpload.any(), async (req, res) => {
  try {
    const scope = await resolveHomeownerScope(req);
    if (!scope) return res.status(401).json({ error: 'not_signed_in' });

    const fv = PF.validate(req.files);
    if (!fv.ok) return res.status(400).json({ error: fv.error, message: fv.message });
    const body = String(req.body?.body_text || '').trim() || (fv.files.length ? '(attached files)' : '');
    if (!body) return res.status(400).json({ error: 'body_text_required' });

    // Verify ownership of the thread
    const { data: thread } = await supabase
      .from('homeowner_threads')
      .select('id, property_id, community_id, primary_contact_id, subject')
      .eq('id', req.params.threadId)
      .maybeSingle();
    if (!thread) return res.status(404).json({ error: 'not_found' });
    if (!scope.property_ids.includes(thread.property_id)) return res.status(403).json({ error: 'forbidden' });
    if (!(await visibleThreads(scope, [thread])).length) return res.status(404).json({ error: 'not_found' });
    const closed = await formerClientRefusal(thread.community_id);
    if (closed) return res.status(409).json(closed);

    const { data: msg, error } = await supabase
      .from('messages')
      .insert({
        thread_id: thread.id,
        direction: 'inbound',
        sender_type: 'homeowner',
        sender_id: scope.contact_id,
        sender_display_name: scope.full_name || scope.email,
        channel: 'portal',
        body_text: body,
      })
      .select()
      .single();
    if (error) return res.status(500).json({ error: 'reply_failed' });
    let files = [];
    try {
      files = await PF.store(supabase, { threadId: thread.id, messageId: msg.id, files: fv.files });
      if (files.length) {
        const { error: aErr } = await supabase.from('messages').update({ attachments_jsonb: files.map(({ is_image: _i, ...f }) => f) }).eq('id', msg.id);
        if (aErr) throw new Error(`attachments not recorded: ${aErr.message}`);
      }
    } catch (e) {
      console.error(`[portal/messages] ATTACHMENTS NOT STORED, reply ${msg.id} on thread ${thread.id} withdrawn:`, e.message);
      await PF.remove(supabase, files.map((f) => f.storage_path));
      const { error: delErr } = await supabase.from('messages').delete().eq('id', msg.id);
      if (delErr) console.error(`[portal/messages] reply ${msg.id} could not be withdrawn:`, delErr.message);
      return res.status(503).json({ error: 'not_delivered', message: PORTAL_NOT_SENT });
    }
    try {
      await recordInHub({ threadId: thread.id, messageId: msg.id, propertyId: thread.property_id, communityId: thread.community_id, contactId: scope.contact_id || thread.primary_contact_id, scope, subject: thread.subject, body, isReply: true, files });
    } catch (e) {
      console.error(`[portal/messages] HUB INTAKE FAILED, reply ${msg.id} on thread ${thread.id} withdrawn:`, e.message);
      await PF.remove(supabase, files.map((f) => f.storage_path));
      const { error: delErr } = await supabase.from('messages').delete().eq('id', msg.id);
      if (delErr) console.error(`[portal/messages] reply ${msg.id} could not be withdrawn:`, delErr.message);
      return res.status(503).json({ error: 'not_delivered', message: PORTAL_NOT_SENT });
    }

    // Status auto-flips via the thread-activity-sync trigger:
    // homeowner reply during closure_pending -> cancels close offer
    // homeowner reply to closed thread -> reopens
    // otherwise -> awaiting_staff_followup

    res.status(201).json({ message: msg });
  } catch (err) {
    console.error('[portal/messages] reply failed:', err.message);
    res.status(500).json({ error: 'reply_failed' });
  }
});

// ----------------------------------------------------------------------------
// ============================================================================
// ARC SUBMISSIONS FROM THE PORTAL — drag-drop friendly
// ----------------------------------------------------------------------------
// Ed 2026-06-09 — Homeowners who are signed into the portal can submit an
// ARC application without re-typing their property + email. Drag-drop of
// the form PDF + photos goes through the same completeness + assessment
// pipeline as /apply/<slug> public submissions.
//
// Endpoints:
//   POST  /api/portal/arc/submit  — multipart upload (form file + photos
//                                   + JSON application_data field)
//   GET   /api/portal/arc         — list MY applications (open + past)
// ============================================================================
// These two upload routes pass the staff gate on the portal cookie alone, so
// the multipart body must not be parsed for an anonymous caller: the cookie is
// checked first (cheap HMAC, no DB), then publicUpload() applies every limit
// (CLAUDE.md "Upload routes reachable without login"). The handler still runs
// its full role + lot check.
function requirePortalCookie(req, res, next) {
  if (!resolvePortalUser(req).portalUserId) return res.status(401).json({ error: 'not_signed_in' });
  return next();
}
const portalArcUpload = publicUpload({
  route: 'POST /api/portal/arc/submit',
  fileSize: 12 * 1024 * 1024,
  files: 20,
  maxTotalBytes: 100 * 1024 * 1024,
});

// Plain words for a homeowner of a community Bedrock no longer manages.
const ARC_NOT_ACCEPTED_MESSAGE = 'Architectural applications for your community are not accepted here. Please contact your association’s management company.';
router.post('/arc/submit', requirePortalCookie, portalArcUpload.any(), async (req, res) => {
  try {
    const roleCheck = await assertOwnerLikeRole(req, res);
    if (!roleCheck) return;

    // Owner-or-manager scope resolution — same helper as the rest of the
    // portal subpages. property_id can come via ?property_id or stored.
    const scoped = await resolveScopedProperty(req, supabase, roleCheck.user);
    if (scoped.error === 'property_outside_manager_scope') {
      return res.status(403).json({ error: scoped.error });
    }
    if (!scoped.property) return res.status(400).json({ error: 'no_property_scope' });
    const prop = scoped.property;
    const community = prop.communities || {};
    if (!community.id) return res.status(400).json({ error: 'community_lookup_failed' });
    // Former clients (Ed 2026-12-04, standing rule): no new applications, no row written.
    {
      const lc = await require('../lib/community/lifecycle').canDo('arc', community.id);
      if (!lc.allowed) return res.status(409).json({ error: ARC_NOT_ACCEPTED_MESSAGE, code: 'arc_not_accepted' });
    }

    // Parse application_data + service type
    const b = req.body || {};
    let applicationData = {};
    if (b.application_data) {
      try { applicationData = JSON.parse(b.application_data); }
      catch (_) { return res.status(400).json({ error: 'application_data_must_be_json' }); }
    } else {
      // Allow top-level fields too — convenient for simple drag-drop UX
      for (const k of Object.keys(b)) {
        if (!['service_type', 'description', 'signature_name', 'agreed_to_indemnification'].includes(k)) continue;
        applicationData[k] = b[k];
      }
    }

    // The homeowner's choice (paint, fence, roof...) is the PROJECT type: it picks
    // the completeness checklist and goes to Annie in the form. The row's
    // service_type is always 'arc', so every ARC guard (the legacy decision
    // paths refuse service_type 'arc'; the ACC queue owns the decision) applies.
    const projectType = String(b.service_type || applicationData.service_type || 'arc').toLowerCase().replace(/[^a-z_]/g, '').slice(0, 30) || 'arc';
    if (projectType !== 'arc') applicationData.project_type = projectType;
    const serviceType = 'arc';

    // Find the corresponding community_service for this community + ARC.
    // Schema uses community_services to scope ARC vs fob vs clubhouse per
    // community; for ARC we expect type='arc' (or arc_application — depends
    // on community).
    // `name` is not a column on community_services: selecting it failed the
    // whole query, so EVERY portal ARC submission returned
    // arc_not_configured_for_community (Ed 2026-11-21 portal testing).
    const { data: service, error: svcErr } = await supabase
      .from('community_services')
      .select('id, service_type, display_name_override')
      .eq('community_id', community.id)
      .in('service_type', ['arc', 'arc_application'])
      .limit(1)
      .maybeSingle();
    if (svcErr) {
      console.error('[portal/arc/submit] service lookup failed:', svcErr.message);
      return res.status(500).json({ error: 'arc_lookup_failed' });
    }
    if (!service) {
      return res.status(400).json({ error: 'arc_not_configured_for_community' });
    }

    // Reference number from the ONE shared counter every ACC door uses
    // (next_application_counter, service 'resident_acc'), so a portal case can
    // never collide with an email or web case. Internal only: the homeowner is
    // never shown it (Ed 2026-12-04).
    const prefix = (community.name || 'APP').replace(/[^A-Z]/gi, '').slice(0, 3).toUpperCase() + '-ARC';
    const reference = await require('./applications').nextReferenceNumber(community.id, 'resident_acc', prefix);

    // Look up portal user for submitter info
    const { portalUserId } = resolvePortalUser(req);
    const { data: pu } = await supabase
      .from('portal_users')
      .select('full_name, email')
      .eq('id', portalUserId)
      .maybeSingle();
    const submitterName = applicationData.signed_by_name
      || (b.signature_name && b.signature_name.trim())
      || pu?.full_name
      || pu?.email
      || 'Portal Homeowner';
    const submitterEmail = pu?.email || 'homeowner@unknown.invalid';

    // Stamp signature into application_data (same shape as public flow)
    applicationData.signature = {
      signed_by_name: submitterName,
      signed_at: new Date().toISOString(),
      agreed_to_indemnification: String(b.agreed_to_indemnification || '').toLowerCase() === 'true',
      source: 'portal_drag_drop',
    };

    // Insert as draft, will flip to incomplete/pending_review after
    // completeness check
    const { data: app, error: insErr } = await supabase
      .from('community_applications')
      .insert({
        management_company_id: BEDROCK_MGMT_CO_ID,
        community_id: community.id,
        community_service_id: service.id,
        reference_number: reference,
        service_type: serviceType,
        submitter_name: submitterName,
        submitter_email: submitterEmail,
        property_address: prop.street_address,
        application_data: applicationData,
        final_status: 'draft',
        submitted_at: new Date().toISOString(),
        client_ip: (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim() || null,
        user_agent: req.headers['user-agent'] || null,
      })
      .select()
      .single();
    if (insErr) throw insErr;

    // Save uploaded files (form PDF and/or photos) to storage
    const files = req.files || [];
    const savedAttachments = [];
    for (const f of files) {
      try {
        const isPhoto = /^image\//i.test(f.mimetype);
        const isPdf = /pdf$/i.test(f.mimetype) || /\.pdf$/i.test(f.originalname || '');
        if (!isPhoto && !isPdf) continue;
        const safeName = (f.originalname || 'upload').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80) || 'upload';
        const storagePath = `applications/${app.id}/${Date.now()}_${safeName}`;
        const { error: stErr } = await supabase.storage
          .from('documents')
          .upload(storagePath, f.buffer, { contentType: f.mimetype, upsert: false });
        if (stErr) { console.warn('[portal/arc] storage upload failed:', stErr.message); continue; }
        const { data: attRow } = await supabase.from('application_attachments').insert({
          application_id: app.id,
          attachment_type: isPdf ? 'application_form' : 'photo_current',
          file_path: storagePath,
          original_filename: f.originalname,
          file_size_bytes: f.size,
          file_mime_type: f.mimetype,
        }).select('id').single();
        savedAttachments.push({
          id: attRow?.id,
          name: f.originalname,
          kind: isPdf ? 'application_form' : 'photo_current',
          mime: f.mimetype,
        });
      } catch (e) {
        console.warn('[portal/arc] attachment record failed:', e.message);
      }
    }

    // Run completeness check
    const { checkCompleteness } = require('../lib/applications/completeness');
    const completeness = checkCompleteness({
      service_type: projectType,
      application_data: applicationData,
      attachments: savedAttachments,
      channel: 'portal',
    });

    const stagedStatus = completeness.passed ? 'pending_review' : 'incomplete';
    await supabase
      .from('community_applications')
      .update({
        completeness_passed: completeness.passed,
        completeness_checked_at: new Date().toISOString(),
        completeness_issues: completeness.issues,
        completeness_message: completeness.message,
        final_status: stagedStatus,
      })
      .eq('id', app.id);

    // Audit
    try {
      await supabase.from('application_state_log').insert({
        application_id: app.id,
        from_status: 'draft',
        to_status: stagedStatus,
        actor_kind: 'homeowner',
        actor_id: portalUserId,
        actor_display_name: submitterName,
        reason: completeness.passed ? 'completeness_passed' : 'completeness_failed',
        metadata: { source: 'portal_drag_drop', files: savedAttachments.length },
      });
    } catch (_) {}

    // Into Annie's workflow (lib/acc/portal_intake): the same intake as the
    // email and web doors, one case, linked both ways. Every submission goes,
    // complete or not: Annie asks for what is missing. Runs after the response
    // (the review is a model pass); the outcome is recorded on the row and a
    // failure shows on the ACC queue as "Received, not filed".
    const capturedFiles = req.files || [];
    Promise.resolve().then(() => require('../lib/acc/portal_intake').intakePortalApplication(supabase, {
      app: { ...app, acc_decision_id: null }, community: { id: community.id, name: community.name },
      files: capturedFiles, applicationData, submitterEmail, submitterName,
      propertyAddress: prop.street_address, reference, completenessIssues: completeness.passed ? [] : completeness.issues,
    })).then((r) => console.log(`[portal/arc/submit] ${app.id} -> ACC intake ${r.status}${r.id ? ' case ' + r.id : ''}`))
      .catch((e) => console.error(`[portal/arc/submit] ${app.id} ACC intake failed:`, e.message));

    res.json({
      ok: true,
      application_id: app.id,
      receipt: {
        kind: completeness.passed ? 'received' : 'needs_more',
        title: 'We received your application',
        message: completeness.passed
          ? 'Annie will review it and keep you posted here and by email.'
          : 'Annie will review it. Our checklist did not find everything below; she will let you know if she needs any of it.',
        submitted_at_iso: app.submitted_at,
        submitted_at_human: new Date(app.submitted_at).toLocaleString('en-US', {
          timeZone: 'America/Chicago', dateStyle: 'long', timeStyle: 'short',
        }) + ' Central',
        issues: completeness.passed ? null : completeness.issues,
      },
      files_uploaded: savedAttachments.length,
    });
  } catch (err) {
    console.error('[portal/arc/submit] failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ============================================================================
// ACC COMMITTEE REVIEW ENDPOINTS (Phase 1C)
// ----------------------------------------------------------------------------
// Portal user with contact_id matching a community_arc_committee row sees a
// queue of applications awaiting their vote. Reviewers see only the
// application package (form + photos) + the proposed decision letter — never
// Bedrock's internal multi-persona AI analysis.
// ============================================================================

// GET /api/portal/acc-reviews — list applications I need to vote on
router.get('/acc-reviews', async (req, res) => {
  try {
    const { portalUserId } = resolvePortalUser(req);
    if (!portalUserId) return res.status(401).json({ error: 'not_signed_in' });
    const { data: pu } = await supabase
      .from('portal_users')
      .select('contact_id, email')
      .eq('id', portalUserId)
      .maybeSingle();
    if (!pu?.contact_id) return res.json({ applications: [] });

    // Find committees this user serves on
    const { data: committees } = await supabase
      .from('community_arc_committee')
      .select('community_id, is_chair')
      .eq('contact_id', pu.contact_id)
      .eq('is_active', true)
      .is('removed_at', null);
    const communityIds = (committees || []).map(c => c.community_id);
    if (!communityIds.length) return res.json({ applications: [] });

    // Pull applications in pending_committee_review for those communities
    const { data: apps } = await supabase
      .from('community_applications')
      .select(`
        id, reference_number, service_type, property_address, submitter_name,
        submitted_at, forwarded_to_committee_at, final_status,
        community:communities(id, name, slug)
      `)
      .in('community_id', communityIds)
      .eq('final_status', 'pending_committee_review')
      .order('forwarded_to_committee_at', { ascending: true })
      .limit(100);

    // Exclude apps I've already voted on
    const appIds = (apps || []).map(a => a.id);
    let myVotes = [];
    if (appIds.length) {
      const { data } = await supabase
        .from('application_committee_votes')
        .select('application_id, vote, voted_at')
        .eq('committee_member_contact_id', pu.contact_id)
        .in('application_id', appIds);
      myVotes = data || [];
    }
    const votedSet = new Set(myVotes.map(v => v.application_id));

    res.json({
      applications: (apps || []).map(a => ({
        ...a,
        already_voted: votedSet.has(a.id),
        my_vote: myVotes.find(v => v.application_id === a.id)?.vote || null,
      })),
    });
  } catch (err) {
    console.error('[portal/acc-reviews] failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// GET /api/portal/acc-reviews/:appId — load the review package
router.get('/acc-reviews/:appId', async (req, res) => {
  try {
    const { portalUserId } = resolvePortalUser(req);
    if (!portalUserId) return res.status(401).json({ error: 'not_signed_in' });
    const { data: pu } = await supabase
      .from('portal_users')
      .select('contact_id, email, full_name')
      .eq('id', portalUserId)
      .maybeSingle();
    if (!pu?.contact_id) return res.status(403).json({ error: 'no_contact_linkage' });

    const { data: app, error } = await supabase
      .from('community_applications')
      .select(`
        id, reference_number, service_type, property_address, submitter_name,
        submitted_at, forwarded_to_committee_at, final_status, application_data,
        decision_letter_html, decision_letter_subject,
        community_id, community:communities(id, name, slug)
      `)
      .eq('id', req.params.appId)
      .maybeSingle();
    if (error) throw error;
    if (!app) return res.status(404).json({ error: 'application_not_found' });

    // Authorize — must be an active committee member for this community
    const { data: scope } = await supabase
      .from('community_arc_committee')
      .select('id, is_chair')
      .eq('community_id', app.community_id)
      .eq('contact_id', pu.contact_id)
      .eq('is_active', true)
      .is('removed_at', null)
      .maybeSingle();
    if (!scope) return res.status(403).json({ error: 'not_authorized_to_review' });

    // Attachments (homeowner's submission package)
    const { data: attachments } = await supabase
      .from('application_attachments')
      .select('id, attachment_type, original_filename, file_path, file_mime_type, file_size_bytes')
      .eq('application_id', app.id);

    // Generate signed URLs for each attachment for secure viewing
    const attachmentsWithUrls = await Promise.all((attachments || []).map(async (a) => {
      try {
        const { data: signed } = await supabase.storage
          .from('documents')
          .createSignedUrl(a.file_path, 3600);
        return { ...a, signed_url: signed?.signedUrl || null };
      } catch (_) {
        return { ...a, signed_url: null };
      }
    }));

    // My existing vote (if any)
    const { data: myVote } = await supabase
      .from('application_committee_votes')
      .select('vote, comments, voted_at')
      .eq('application_id', app.id)
      .eq('committee_member_contact_id', pu.contact_id)
      .maybeSingle();

    res.json({
      application: {
        id: app.id,
        reference_number: app.reference_number,
        service_type: app.service_type,
        property_address: app.property_address,
        submitter_name: app.submitter_name,
        submitted_at: app.submitted_at,
        forwarded_to_committee_at: app.forwarded_to_committee_at,
        application_data: app.application_data,
        community: app.community,
      },
      // Reviewer sees the proposed letter — they verify Bedrock's analysis
      // matches the application materials.
      proposed_decision_letter_html: app.decision_letter_html,
      proposed_decision_subject: app.decision_letter_subject,
      attachments: attachmentsWithUrls,
      my_vote: myVote || null,
      reviewer: { contact_id: pu.contact_id, full_name: pu.full_name, is_chair: scope.is_chair },
    });
  } catch (err) {
    console.error('[portal/acc-reviews/:id] failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// POST /api/portal/acc-reviews/:appId/vote — cast or update my vote
router.post('/acc-reviews/:appId/vote', express.json({ limit: '16kb' }), async (req, res) => {
  try {
    const { portalUserId } = resolvePortalUser(req);
    if (!portalUserId) return res.status(401).json({ error: 'not_signed_in' });
    const { vote, comments } = req.body || {};
    if (!['approve','deny','request_more_info','abstain'].includes(vote)) {
      return res.status(400).json({ error: 'invalid_vote' });
    }
    const { data: pu } = await supabase
      .from('portal_users')
      .select('contact_id, email, full_name')
      .eq('id', portalUserId)
      .maybeSingle();
    if (!pu?.contact_id) return res.status(403).json({ error: 'no_contact_linkage' });

    // Load app + community workflow
    const { data: app } = await supabase
      .from('community_applications')
      .select('id, community_id, final_status, community:communities(id, name, slug, arc_approval_workflow, arc_acc_min_approvals)')
      .eq('id', req.params.appId)
      .maybeSingle();
    if (!app) return res.status(404).json({ error: 'application_not_found' });
    if (app.final_status !== 'pending_committee_review') {
      return res.status(409).json({ error: 'application_not_in_committee_review' });
    }

    // Verify reviewer is on the committee
    const { data: scope } = await supabase
      .from('community_arc_committee')
      .select('id')
      .eq('community_id', app.community_id)
      .eq('contact_id', pu.contact_id)
      .eq('is_active', true)
      .is('removed_at', null)
      .maybeSingle();
    if (!scope) return res.status(403).json({ error: 'not_authorized' });

    // Upsert vote
    const { error: voteErr } = await supabase
      .from('application_committee_votes')
      .upsert({
        application_id: app.id,
        committee_member_contact_id: pu.contact_id,
        vote,
        comments: comments || null,
        voted_at: new Date().toISOString(),
        vote_source: 'portal',
        ip_address: req.ip || null,
      }, { onConflict: 'application_id,committee_member_contact_id' });
    if (voteErr) throw voteErr;

    // Tally + evaluate quorum
    const { getActiveCommitteeMembers, tallyVotes, evaluateQuorum } = require('../lib/applications/committee');
    const members = await getActiveCommitteeMembers(supabase, app.community_id);
    const { counts } = await tallyVotes(supabase, app.id);
    const quorum = evaluateQuorum({
      workflow: app.community.arc_approval_workflow,
      minApprovals: app.community.arc_acc_min_approvals || 0,
      activeMemberCount: members.length,
      counts,
    });

    // If quorum reached approve → auto-send to homeowner
    // If denial → stay in pending_committee_review (Bedrock staff decides)
    // If pending → no further action
    let triggered = null;
    if (quorum.outcome === 'approved') {
      try {
        // Internal callback to send-decision endpoint with skip_committee=true
        // so it bypasses this check and actually delivers the email.
        const finalStatus = 'approved';
        const internalReq = {
          params: { id: app.id },
          body: { final_status: finalStatus, skip_committee: true },
          headers: req.headers,
          ip: req.ip,
        };
        // We can't call the endpoint directly without auth machinery; instead
        // mark the application back to pending_send and let Bedrock staff
        // confirm + click send. The committee approved; staff still owns the
        // physical send button (the audit chain is cleaner this way).
        await supabase
          .from('community_applications')
          .update({ final_status: 'pending_send' })
          .eq('id', app.id);
        triggered = { action: 'quorum_met_pending_send' };
      } catch (e) {
        console.warn('[portal/acc-reviews/vote] quorum trigger failed (non-fatal):', e.message);
      }
    }

    // Audit
    try {
      await supabase.from('application_state_log').insert({
        application_id: app.id,
        from_status: 'pending_committee_review',
        to_status: triggered ? 'pending_send' : 'pending_committee_review',
        actor_kind: 'committee_member',
        actor_id: pu.contact_id,
        actor_display_name: pu.full_name || pu.email,
        reason: `vote_${vote}`,
        metadata: { counts, quorum_outcome: quorum.outcome, quorum_reason: quorum.reason },
      });
    } catch (_) {}

    res.json({
      ok: true,
      vote,
      counts,
      quorum,
      triggered,
    });
  } catch (err) {
    console.error('[portal/acc-reviews/vote] failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// GET /api/portal/arc — this owner's architectural applications for the lot in
// scope, from the one case record (lib/acc/portal_view): the same cases Annie,
// the ACC queue and Homeowner 360 use, whatever door they came in through. No
// reference numbers; only this owner's tenure (Ed 2026-12-04).
router.get('/arc', async (req, res) => {
  try {
    const roleCheck = await assertOwnerLikeRole(req, res);
    if (!roleCheck) return;

    const scoped = await resolveScopedProperty(req, supabase, roleCheck.user);
    if (scoped.error === 'property_outside_manager_scope') {
      return res.status(403).json({ error: scoped.error });
    }
    const prop = scoped.property;
    if (!prop?.id) return res.json({ applications: [] });
    const applications = await require('../lib/acc/portal_view').applicationsForLot(supabase, prop);
    res.json({ applications });
  } catch (err) {
    console.error('[portal/arc] list failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// GET /api/portal/arc/:caseId/letter — the decision letter in effect (with any
// conditions) for one of this owner's decided applications at this lot. Same role
// and lot/tenure scope as the list; anything else is a plain 404.
router.get('/arc/:caseId/letter', async (req, res) => {
  try {
    if (!/^[0-9a-f-]{36}$/i.test(String(req.params.caseId || ''))) return res.status(404).json({ error: 'not_found' });
    const roleCheck = await assertOwnerLikeRole(req, res);
    if (!roleCheck) return;
    const scoped = await resolveScopedProperty(req, supabase, roleCheck.user);
    if (scoped.error === 'property_outside_manager_scope') return res.status(403).json({ error: scoped.error });
    const prop = scoped.property;
    if (!prop?.id) return res.status(404).json({ error: 'not_found' });
    const letter = await require('../lib/acc/portal_view').decisionLetterFor(supabase, prop, req.params.caseId);
    if (!letter) return res.status(404).json({ error: 'not_found' });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="Decision letter.pdf"');
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(letter.pdf);
  } catch (err) {
    console.error(`[portal/arc] letter ${req.params.caseId} failed:`, err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ----------------------------------------------------------------------------
// VENDOR DIRECTORY — Ed 2026-06-11 evening
// ----------------------------------------------------------------------------
// Foundation for the homeowner-data-only vendor directory described in
// memory project_vendor_directory_pricing_intelligence. Three endpoints
// at this layer:
//
//   GET  /vendor-categories        — public list of categories (no auth)
//   POST /vendor-experiences       — homeowner submits an experience
//   GET  /vendor-experiences/mine  — homeowner sees their own submissions
//
// Display endpoints (community-scoped lists, vendor detail pages) come in
// a later phase once we have data to display. The priority right now is
// the data-collection mechanism — empty UIs train homeowners that the
// feature is broken.
//
// Policy reminders baked into the code:
//   - No "rating" column. would_hire_again BOOLEAN is the only signal.
//   - Vendor names are free-text. We don't pre-curate a vendor list.
//   - Submissions are PERMANENT. No edit-after-submit, no delete. Per
//     strategy: "BAM does not edit, remove, or influence vendor ratings."
//     If we ever need a soft-hide for abuse, add it as an admin-only flag
//     column LATER, not exposed to the submitter.
// ----------------------------------------------------------------------------

router.get('/vendor-categories', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('vendor_categories')
      .select('id, slug, label, display_order')
      .eq('active', true)
      .order('display_order', { ascending: true })
      .order('label', { ascending: true });
    if (error) return res.status(500).json({ error: safeErrorMessage(error) });
    res.json({ categories: data || [] });
  } catch (err) {
    console.error('[portal.vendor-categories]', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

router.post('/vendor-experiences', express.json({ limit: '32kb' }), async (req, res) => {
  try {
    const roleCheck = await assertOwnerLikeRole(req, res);
    if (!roleCheck) return;
    const user = roleCheck.user;

    // Resolve the user's property to pin the community context. We don't
    // trust a client-supplied community_id — the experience belongs to the
    // submitter's home community.
    const scoped = await resolveScopedProperty(req, supabase, user);
    if (!scoped.property || !scoped.property.community_id) {
      return res.status(403).json({
        error: 'no_property_scope',
        message: 'Vendor experiences can only be submitted by homeowners linked to a property in a Bedrock-managed community.',
      });
    }

    const body = req.body || {};
    const required = {
      vendor_name:        String(body.vendor_name || '').trim(),
      vendor_category_id: String(body.vendor_category_id || '').trim(),
      would_hire_again:   body.would_hire_again,
    };
    if (!required.vendor_name)        return res.status(400).json({ error: 'vendor_name_required' });
    if (!required.vendor_category_id) return res.status(400).json({ error: 'vendor_category_id_required' });
    if (typeof required.would_hire_again !== 'boolean') {
      return res.status(400).json({ error: 'would_hire_again_required', message: 'Must be true or false.' });
    }

    // Optional fields — validate shape but accept null/missing
    const project_type    = body.project_type ? String(body.project_type).trim().slice(0, 500) : null;
    const did_well        = body.did_well ? String(body.did_well).trim().slice(0, 1500) : null;
    const could_improve   = body.could_improve ? String(body.could_improve).trim().slice(0, 1500) : null;

    // Price — accept dollars from the client, store cents server-side. Reject
    // negative / NaN / wildly-large values.
    let price_paid_cents = null;
    if (body.price_paid_dollars != null && body.price_paid_dollars !== '') {
      const dollars = Number(body.price_paid_dollars);
      if (!Number.isFinite(dollars) || dollars < 0 || dollars > 5000000) {
        return res.status(400).json({ error: 'price_paid_dollars_invalid', message: 'Enter a price between $0 and $5,000,000 (or leave blank).' });
      }
      price_paid_cents = Math.round(dollars * 100);
    }

    const completed_month = body.completed_month != null && body.completed_month !== ''
      ? Number(body.completed_month) : null;
    const completed_year  = body.completed_year != null && body.completed_year !== ''
      ? Number(body.completed_year) : null;
    // Required, unlike price. Without a date a submission cannot be compared
    // to anything and the recency weighting has nothing to weigh. Enforced
    // here as well as in the form, because the form is not a control.
    // (Ed 2026-08-20.) The COLUMNS stay nullable: rows submitted before this
    // have no date and a NOT NULL would have to invent one for them.
    if (completed_month == null || completed_year == null) {
      return res.status(400).json({ error: 'completed_date_required' });
    }
    if (completed_month != null && !(completed_month >= 1 && completed_month <= 12)) {
      return res.status(400).json({ error: 'completed_month_invalid' });
    }
    if (completed_year != null && !(completed_year >= 2020 && completed_year <= 2050)) {
      return res.status(400).json({ error: 'completed_year_invalid' });
    }

    // How to reach them. All optional: a homeowner writing up a job from
    // months ago may not have the number to hand, and a required field there
    // costs us the whole submission. Stored as typed rather than normalised,
    // because a mangled number is worse than an oddly formatted one.
    const clean = (v, max) => {
      const t = String(v == null ? '' : v).trim();
      return t ? t.slice(0, max) : null;
    };
    const vendor_contact_name = clean(body.vendor_contact_name, 120);
    const vendor_phone = clean(body.vendor_phone, 40);
    const vendor_email = clean(body.vendor_email, 200);
    // Shape check only. Rejecting a real address for looking unusual helps
    // nobody, but a value with no @ is a typo the neighbour will never reach.
    if (vendor_email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(vendor_email)) {
      return res.status(400).json({ error: 'vendor_email_invalid' });
    }

    const { data: inserted, error: insErr } = await supabase
      .from('vendor_experiences')
      .insert({
        community_id:        scoped.property.community_id,
        portal_user_id:      user.id,
        property_id:         scoped.property.id,
        vendor_name:         required.vendor_name.slice(0, 200),
        vendor_category_id:  required.vendor_category_id,
        project_type,
        price_paid_cents,
        would_hire_again:    required.would_hire_again,
        did_well,
        could_improve,
        completed_month,
        completed_year,
        vendor_contact_name,
        vendor_phone,
        vendor_email,
      })
      .select('id, vendor_name, submitted_at')
      .single();
    if (insErr) {
      console.error('[portal.vendor-experiences] insert failed:', insErr.message);
      return res.status(500).json({ error: safeErrorMessage(insErr) });
    }

    res.json({
      ok: true,
      experience: inserted,
      message: 'Thanks — submission recorded. Your neighbors will see this when they look up this vendor or category.',
    });
  } catch (err) {
    console.error('[portal.vendor-experiences] failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

router.get('/vendor-experiences/mine', async (req, res) => {
  try {
    const roleCheck = await assertOwnerLikeRole(req, res);
    if (!roleCheck) return;
    const user = roleCheck.user;

    const { data, error } = await supabase
      .from('vendor_experiences')
      .select(`
        id, vendor_name, project_type, price_paid_cents, would_hire_again,
        did_well, could_improve, completed_month, completed_year, submitted_at,
        vendor_contact_name, vendor_phone, vendor_email,
        vendor_categories:vendor_category_id (slug, label)
      `)
      .eq('portal_user_id', user.id)
      .order('submitted_at', { ascending: false })
      .limit(100);
    if (error) return res.status(500).json({ error: safeErrorMessage(error) });
    res.json({ experiences: data || [] });
  } catch (err) {
    console.error('[portal.vendor-experiences.mine]', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ----------------------------------------------------------------------------
// DISPLAY ENDPOINTS — Ed 2026-06-11 evening, focus-group prep build.
//
//   GET /vendor-directory/feed            — recency-ordered vendor cards
//                                            scoped to user's community
//   GET /vendor-directory/categories      — categories with counts
//   GET /vendor-directory/vendor          — full detail for one vendor
//                                            ?name=Carlos+Painting&category_id=xxx
//
// All scoped to the authenticated portal user's community via
// resolveScopedProperty — never trusts a client-supplied community_id.
//
// Aggregation policy (per project_vendor_directory_pricing_intelligence):
//   - Vendor "card" = group of submissions sharing same vendor_name +
//     category_id within the same community. Exact-match grouping for v1
//     (Carlos Painting vs Carlos Painting LLC are separate vendors). Name
//     normalization is a known future feature.
//   - Pricing summary requires 5+ submissions to display (avoids
//     "one neighbor's $4,800 outlier looks authoritative").
//   - "% would hire again" is rounded over ALL submissions for that
//     vendor — bad submissions stay permanently, no editorial removal.
//   - Recency weighting is NOT applied in v1 — feed shows all; sorting
//     by submitted_at DESC gives the natural recency-first behavior the
//     strategy memo describes.
// ----------------------------------------------------------------------------

function _slugifyVendorKey(vendor_name, vendor_category_id) {
  // Group-by key for aggregating submissions into "vendor cards." Same vendor
  // name in two different categories = two different cards (a handyman doing
  // landscaping is treated separately from a handyman doing electrical).
  return String(vendor_name || '').toLowerCase().trim() + '|' + String(vendor_category_id || '');
}

function _aggregateVendorCards(rows, opts = {}) {
  const minPricingThreshold = opts.minPricingThreshold || 5;
  const groups = new Map();
  for (const r of rows) {
    const key = _slugifyVendorKey(r.vendor_name, r.vendor_category_id);
    if (!groups.has(key)) {
      groups.set(key, {
        vendor_name:   r.vendor_name,
        category:      r.vendor_categories || null,
        submissions:   [],
      });
    }
    groups.get(key).submissions.push(r);
  }
  const cards = [];
  for (const g of groups.values()) {
    // Sort each vendor's submissions newest-first for any display surface.
    g.submissions.sort((a, b) => new Date(b.submitted_at) - new Date(a.submitted_at));
    const n = g.submissions.length;
    const wouldHireCount = g.submissions.filter((s) => s.would_hire_again === true).length;
    const pctWouldHire = Math.round((wouldHireCount / n) * 100);
    const mostRecent = g.submissions[0];
    // Pricing summary — group by project_type, only show ranges when 5+
    // for the same project type. Avoids one outlier becoming "the price."
    const pricingByType = {};
    for (const s of g.submissions) {
      const pt = (s.project_type || 'General work').slice(0, 60);
      if (!pricingByType[pt]) pricingByType[pt] = [];
      if (s.price_paid_cents != null) pricingByType[pt].push(s.price_paid_cents);
    }
    const pricing_summary = [];
    for (const [pt, prices] of Object.entries(pricingByType)) {
      if (prices.length >= minPricingThreshold) {
        prices.sort((a, b) => a - b);
        pricing_summary.push({
          project_type: pt,
          n: prices.length,
          min_cents: prices[0],
          max_cents: prices[prices.length - 1],
          median_cents: prices[Math.floor(prices.length / 2)],
        });
      }
    }
    // How to reach them. Several neighbours submitting the same company will
    // not all fill these in, and the newest number is the one most likely to
    // still work, so each field is taken from the most recent submission that
    // actually has it rather than from one row. (Ed 2026-08-20.)
    const newestFirst = g.submissions.slice()
      .sort((a, b) => String(b.submitted_at || '').localeCompare(String(a.submitted_at || '')));
    const firstWith = (field) => {
      const hit = newestFirst.find((s) => s[field] && String(s[field]).trim());
      return hit ? String(hit[field]).trim() : null;
    };

    cards.push({
      vendor_name: g.vendor_name,
      category:    g.category,
      n_submissions: n,
      pct_would_hire_again: pctWouldHire,
      most_recent_at: mostRecent.submitted_at,
      most_recent_project_type: mostRecent.project_type || null,
      contact: {
        name:  firstWith('vendor_contact_name'),
        phone: firstWith('vendor_phone'),
        email: firstWith('vendor_email'),
      },
      pricing_summary,
      submissions: g.submissions,
    });
  }
  return cards;
}

router.get('/vendor-directory/feed', async (req, res) => {
  try {
    const roleCheck = await assertOwnerLikeRole(req, res);
    if (!roleCheck) return;
    const scoped = await resolveScopedProperty(req, supabase, roleCheck.user);
    if (!scoped.property || !scoped.property.community_id) {
      return res.json({ vendors: [], community: null, empty_reason: 'no_property_scope' });
    }

    // Optional ?category_id= filter — when the homeowner taps a category chip.
    const categoryFilter = req.query.category_id ? String(req.query.category_id) : null;

    let q = supabase
      .from('vendor_experiences')
      .select(`
        id, vendor_name, project_type, price_paid_cents, would_hire_again,
        did_well, could_improve, completed_month, completed_year, submitted_at,
        vendor_contact_name, vendor_phone, vendor_email,
        vendor_category_id, vendor_categories:vendor_category_id (id, slug, label)
      `)
      .eq('community_id', scoped.property.community_id)
      .order('submitted_at', { ascending: false })
      .limit(500);
    if (categoryFilter) q = q.eq('vendor_category_id', categoryFilter);
    const { data, error } = await q;
    if (error) return res.status(500).json({ error: safeErrorMessage(error) });

    const cards = _aggregateVendorCards(data || []);
    // Cards arrive grouped — sort by most-recent-submission across vendors.
    cards.sort((a, b) => new Date(b.most_recent_at) - new Date(a.most_recent_at));
    // Strip the full submission list from feed cards — feed is a summary view.
    // Detail endpoint returns the full submissions.
    const feed = cards.map((c) => ({ ...c, submissions: undefined }));

    res.json({
      vendors: feed,
      community_id: scoped.property.community_id,
    });
  } catch (err) {
    console.error('[portal.vendor-directory.feed]', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ============================================================================
// Assessment autopay — the homeowner's own standing authorisation.
//
// ON THE PORTAL ROUTER, NOT api/payments.js, and that is the point. These
// endpoints were first written there and took property_id from the request
// body, checking only that the lot belonged to the stated community. Behind the
// staff gate that is invisible; allowlisted for homeowners it would have meant
// anyone could read whether a property has autopay and the last four digits of
// its bank account, and anyone could CANCEL a neighbour's authorisation and
// quietly stop their assessments being paid.
//
// assertOwnerLikeRole + resolveScopedProperty live here and answer "which
// property is THIS caller's" from the cookie. The property is never taken from
// the request. (Caught before shipping, 2026-08-22.)
// ============================================================================
router.get('/autopay', async (req, res) => {
  try {
    const roleCheck = await assertOwnerLikeRole(req, res);
    if (!roleCheck) return;
    const scoped = await resolveScopedProperty(req, supabase, roleCheck.user);
    if (!scoped.property) return res.json({ autopay: null });
    const { statusForProperty, scheduleOptions } = require('../lib/payments/autopay');
    const AI = require('../lib/payments/assessment_intent');
    const autopay = await statusForProperty(scoped.property.id);
    // Account at legal (Ed 2026-11-22): no enrollment, and an existing
    // arrangement is shown as on hold; the homeowner is sent to counsel.
    const LH = require('../lib/payments/legal_hold');
    const lh = await LH.legalHoldFor(supabase, scoped.property.id);
    if (!lh.ok) return res.status(503).json({ error: 'legal_status_unavailable', hint: 'Automatic payments are temporarily unavailable. Please try again later.' });
    if (lh.hold) {
      const refusal = LH.legalHoldRefusal(lh.hold);
      return res.json({ ok: true, autopay, legal_hold: refusal.legal_hold,
        enrollment: { available: false, reason: lh.hold.message, legal_hold: true } });
    }
    // What the enrollment screen shows BEFORE the homeowner authorises: the fee
    // schedule and the recurring-payment disclosure, decided by the server.
    let enrollment = { available: false, reason: 'Automatic payments are not available for this account. Please use Pay now.' };
    let manage = null;
    const property = { id: scoped.property.id, street_address: scoped.property.street_address || null };
    // Enrollment is offered when there is none, an unfinished one, or one that
    // stopped (status failed: a new authorization with a working method).
    if (!autopay || autopay.status === 'pending_setup' || autopay.status === 'failed') {
      const t = await AI.autopayEnrollmentTerms(intentDeps(), { propertyId: scoped.property.id });
      if (t.ok && AI.autopayAllowedFor(t.pr.community)) {
        const options = await scheduleOptions(intentDeps(), { communityId: t.pr.community.id, propertyId: scoped.property.id });
        enrollment = options.available
          ? { available: true, terms: t.terms, options, association_name: t.pr.community.hoa_legal_name || t.pr.community.name }
          : { available: false, reason: options.reason };
      } else if (!t.ok && AI.autopayChargesEnabled()) {
        enrollment = { available: false, reason: t.hint || 'Automatic payments are not available for this account.' };
      }
    } else {
      enrollment = { available: false, reason: 'Automatic payments are already set up.' };
      // Active or paused: the current terms and schedule choices, to change the
      // schedule or maximum, or accept updated terms (renewed authorization).
      if (autopay.status === 'active' || autopay.status === 'paused') {
        const t = await AI.autopayEnrollmentTerms(intentDeps(), { propertyId: scoped.property.id });
        if (t.ok && AI.autopayAllowedFor(t.pr.community)) {
          const options = await scheduleOptions(intentDeps(), { communityId: t.pr.community.id, propertyId: scoped.property.id });
          manage = { terms: t.terms, options, association_name: t.pr.community.hoa_legal_name || t.pr.community.name,
            terms_current: autopay.authorized_terms_version === t.terms.version };
        }
      }
    }
    res.json({ ok: true, autopay, enrollment, manage, property });
  } catch (err) {
    console.error('[portal] autopay status failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// POST /api/portal/pay/checkout  RETIRED (Ed 2026-12-01).
// It opened a Stripe Checkout with its own fee rules (none on ACH, a fixed card
// gross-up) and no review step. Every homeowner payment now runs through
// /portal/pay (setup / quote / confirm below): the fee comes only from the
// association's schedule (lib/payments/fee_quote.js, fail-closed) and the
// homeowner sees the assessment, the fee and the total before authorizing.
// Nothing here reads the session, the body or the database, so no charge can start.
router.post('/pay/checkout', (req, res) => {
  res.status(410).json({ error: 'endpoint_retired', detail: 'Pay from /portal/pay, where the amount, payment service fee and total are shown before you authorize payment.', pay_url: '/portal/pay' });
});

// ============================================================================
// Funding-aware assessment payment (Ed 2026-11-21): public/portal-pay.html at /portal/pay.
//   POST /pay/setup    { property_id? }                         -> Payment Element options + fee schedule
//   POST /pay/quote    { property_id?, payment_method_id }       -> assessment / fee / disclosure / total + quote_token
//   POST /pay/confirm  { property_id?, payment_method_id, quote_token } -> creates + confirms the PaymentIntent
// The homeowner gates (session scope, portal open via
// resolveScopedProperty, paying role, lifecycle canDo('payments')); the
// payment gates (mode, financial_access, connected account, balance, fee
// config) live in lib/payments/assessment_intent.js. The fee and total are
// decided ONLY on the server (lib/payments/fee_quote.js); confirm recomputes
// them and never reads a client total.
// ============================================================================
// Who may use the Pay page is ONE decision (Ed 2026-12-04): lib/payments/
// homeowner_checkout.paymentAccess, the same one /me and /account use for the
// Make a Payment button. 'pay' = the owner (homeowner or board member) of the lot.
// 'preview' = a staff "view as homeowner" session or a manager with the lot in
// scope: allowed ONLY on /pay/setup (allowPreview), which then reads and writes
// nothing; /pay/quote and /pay/confirm refuse it here, whatever the browser sends.
async function authorizeIntentPayment(req, res, { allowPreview = false } = {}) {
  const resolved = await resolveUserWithRole(req, res);
  if (!resolved) return null;
  const askedId = (req.body && req.body.property_id) ? String(req.body.property_id) : null;
  // The manager path scopes the lot from property_id (checked against portal_manager_scope).
  const scoped = await resolveScopedProperty({ query: askedId ? { property_id: askedId } : {} }, supabase, resolved.user);
  const HC = require('../lib/payments/homeowner_checkout');
  const access = HC.paymentAccess({ user: resolved.user, mimic: resolved.mimic, scoped, propertyId: askedId });
  const refuse = (status, error, hint) => { res.status(status).json({ error, message: HC.friendlyPaymentMessage(error, hint), preview: access.mode === 'preview' || undefined }); return null; };
  if (access.mode === 'none') return refuse(access.status, access.reason);
  if (access.mode === 'preview' && !allowPreview) return refuse(403, 'preview_only');
  const { data: prop, error: pErr } = await supabase.from('properties').select('community_id').eq('id', access.propertyId).maybeSingle();
  if (pErr) throw pErr;
  if (!prop) return refuse(404, 'no_property');
  const { canDo } = require('../lib/community/lifecycle');
  const gate = await canDo('payments', prop.community_id);
  if (!gate.allowed) return refuse(409, 'community_not_taking_payments');
  return { user: resolved.user, propertyId: access.propertyId, preview: access.mode === 'preview' };
}
const intentDeps = () => ({ supabase, stripeLib: require('../lib/payments/stripe') });
// Partial payment (Ed 2026-12-03): amount_cents in the body, absent/null = full balance.
const requestedCentsOf = (b) => (b && b.amount_cents != null && b.amount_cents !== '' ? b.amount_cents : null);
// Every refusal carries homeowner words in `message` (the page shows it, never the code).
// allowHint: quote/confirm hints (amount checks, a decline) are already homeowner words.
const sendIntentResult = (res, r, { allowHint = true } = {}) => (r.ok ? res.json(r) : res.status(r.status || 500).json({ error: r.error, hint: r.hint,
  message: require('../lib/payments/homeowner_checkout').friendlyPaymentMessage(r.error, r.hint, { allowHint }), quote: r.quote, legal_hold: r.legal_hold, terms: r.terms }));

// GET /payment-terms: the published Payment Terms, readable by anyone at any
// time (public page /portal/payment-terms; no homeowner data). 404 until the
// owner publishes a version.
router.get('/payment-terms', async (req, res) => {
  try {
    const T = require('../lib/payments/terms');
    const pub = await T.publishedTerms(supabase);
    if (!pub.ok) return res.status(pub.error === 'payment_terms_not_published' ? 404 : (pub.status || 503)).json({ error: pub.error });
    const t = pub.terms;
    res.set('Cache-Control', 'no-store');
    res.json({ version_id: t.id, version_label: t.version_label, effective_date: t.effective_date, body: t.body,
      one_time_consent_text: t.one_time_consent_text, autopay_consent_text: t.autopay_consent_text, esign_consent_text: t.esign_consent_text });
  } catch (err) {
    console.error('[portal] payment terms failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

router.post('/pay/setup', express.json({ limit: '4kb' }), async (req, res) => {
  try {
    const a = await authorizeIntentPayment(req, res, { allowPreview: true });
    if (!a) return;
    // setupAssessmentPayment only READS (payable amount, fee schedule, terms; no
    // Stripe object, no payments row), so a preview runs the identical code and
    // shows exactly what the homeowner would see. In preview the publishable key
    // is withheld, so the page cannot even start Stripe.
    const { setupAssessmentPayment } = require('../lib/payments/assessment_intent');
    const r = await setupAssessmentPayment(intentDeps(), { propertyId: a.propertyId, initiatedBy: 'homeowner_portal' });
    if (!r.ok) return sendIntentResult(res, r, { allowHint: false });
    if (a.preview) {
      const { publishable_key: _pk, ...shown } = r;
      return res.json({ ...shown, property_id: a.propertyId, preview: true, preview_notice: require('../lib/payments/homeowner_checkout').PREVIEW_NOTICE });
    }
    sendIntentResult(res, { ...r, property_id: a.propertyId });
  } catch (err) {
    console.error('[portal] pay setup failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

router.post('/pay/quote', express.json({ limit: '4kb' }), async (req, res) => {
  try {
    const a = await authorizeIntentPayment(req, res);
    if (!a) return;
    const { quoteAssessmentPayment } = require('../lib/payments/assessment_intent');
    const r = await quoteAssessmentPayment(intentDeps(), { propertyId: a.propertyId, initiatedBy: 'homeowner_portal',
      paymentMethodId: String((req.body && req.body.payment_method_id) || ''), requestedCents: requestedCentsOf(req.body) });
    sendIntentResult(res, r);
  } catch (err) {
    console.error('[portal] pay quote failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

router.post('/pay/confirm', express.json({ limit: '8kb' }), async (req, res) => {
  try {
    const a = await authorizeIntentPayment(req, res);
    if (!a) return;
    const b = req.body || {};
    const origin = require('../lib/portal/public_host').homeownerOrigin(req);  // stay on the homeowner's host (host-only portal cookie)
    const { confirmAssessmentPayment } = require('../lib/payments/assessment_intent');
    const r = await confirmAssessmentPayment(intentDeps(), {
      propertyId: a.propertyId, initiatedBy: 'homeowner_portal',
      paymentMethodId: String(b.payment_method_id || ''), quoteToken: String(b.quote_token || ''),
      acceptedTermsVersionId: String(b.accepted_terms_version_id || ''),
      requestedCents: requestedCentsOf(b),
      payer: { email: a.user.email, name: a.user.full_name }, portalUserId: a.user.id,
      returnUrl: `${origin}/portal/pay?returned=1`,
      mandate: { ip: String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim(), userAgent: String(req.headers['user-agent'] || '').slice(0, 500) },
    });
    sendIntentResult(res, r);
  } catch (err) {
    console.error('[portal] pay confirm failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

router.post('/autopay/begin', express.json({ limit: '16kb' }), async (req, res) => {
  // Enrollment (Ed 2026-11-21): the homeowner has read the terms from GET /autopay
  // and accepted that exact version. Same paying-homeowner gates as Pay now; the
  // payment gates, fee rules and the platform Customer + on_behalf_of setup
  // session live in lib/payments/autopay.js + assessment_intent.js. Refused unless
  // AUTOPAY_CHARGES_ENABLED=true.
  try {
    const roleCheck = await assertOwnerLikeRole(req, res);
    if (!roleCheck) return;
    const scoped = await resolveScopedProperty(req, supabase, roleCheck.user);
    if (!scoped.property) return res.status(404).json({ error: 'no_property' });
    // A staff "view as" session, a manager, or a non-paying role cannot authorise debits.
    const { authorizeHomeownerPayment } = require('../lib/payments/homeowner_checkout');
    const auth = authorizeHomeownerPayment({ user: roleCheck.user, mimic: roleCheck.mimic, scoped, requestedPropertyId: scoped.property.id });
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error, detail: auth.detail });

    const { canDo } = require('../lib/community/lifecycle');
    const gate = await canDo('payments', scoped.property.community_id);
    if (!gate.allowed) return res.status(409).json({ error: 'community_not_taking_payments', detail: gate.reason });

    const b = req.body || {};
    const origin = require('../lib/portal/public_host').homeownerOrigin(req);  // stay on the homeowner's host (host-only portal cookie)
    const { beginEnrollment } = require('../lib/payments/autopay');
    const r = await beginEnrollment({
      propertyId: scoped.property.id,
      payer: { name: roleCheck.user.full_name, email: roleCheck.user.email },
      maxAmountCents: Number(b.max_amount_cents) > 0 ? Math.round(Number(b.max_amount_cents)) : null,
      frequency: String(b.frequency || ''),
      chargeDay: b.charge_day === 'due_date' ? 'due_date' : Number(b.charge_day),
      // The SEPARATE recurring authorization checkbox (terms: Payment Consent).
      recurringAuthorized: b.recurring_authorized === true,
      acceptedTermsVersion: String(b.accepted_terms_version || ''),
      // Never from the client: where Stripe sends the homeowner back.
      successUrl: `${origin}/portal?autopay=1&session_id={CHECKOUT_SESSION_ID}`,
      cancelUrl: `${origin}/portal/autopay?cancelled=1`,
      portalUserId: roleCheck.user.id,
      authorizedIp: String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim() || null,
    }, intentDeps());
    if (!r.ok) return res.status(r.status || 500).json({ error: r.error, hint: r.hint, terms: r.terms, legal_hold: r.legal_hold });
    res.json({ ok: true, setup_url: r.setup_url });
  } catch (err) {
    console.error('[portal] autopay begin failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

router.post('/autopay/complete', express.json({ limit: '8kb' }), async (req, res) => {
  try {
    const roleCheck = await assertOwnerLikeRole(req, res);
    if (!roleCheck) return;
    const scoped = await resolveScopedProperty(req, supabase, roleCheck.user);
    if (!scoped.property) return res.status(404).json({ error: 'no_property' });

    const { session_id } = req.body || {};
    if (!session_id) return res.status(400).json({ error: 'session_id_required' });

    // An enrollment begun before the account went to counsel is not activated.
    const LH = require('../lib/payments/legal_hold');
    const lh = await LH.legalHoldFor(supabase, scoped.property.id);
    if (!lh.ok) return res.status(503).json({ error: 'legal_status_unavailable' });
    if (lh.hold) { const rf = LH.legalHoldRefusal(lh.hold); return res.status(rf.status).json({ error: rf.error, hint: rf.hint, legal_hold: rf.legal_hold }); }

    // The enrolment must be the one on THIS caller's property — never an id
    // handed in by the client.
    const { statusForProperty, completeEnrollment } = require('../lib/payments/autopay');
    const existing = await statusForProperty(scoped.property.id);
    if (!existing) return res.status(404).json({ error: 'no_enrollment_in_progress' });

    const r = await completeEnrollment({ autopayId: existing.id, sessionId: String(session_id) }, intentDeps());
    if (!r.ok) return res.status(400).json({ error: r.error, ...(r.hint ? { hint: r.hint } : {}) });
    res.json({ ok: true, autopay: await statusForProperty(scoped.property.id) });
  } catch (err) {
    console.error('[portal] autopay complete failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// Renewed authorization / change of schedule or maximum (terms 11.2). Same
// paying-homeowner gates as enrollment; the property comes from the cookie.
router.post('/autopay/reauthorize', express.json({ limit: '8kb' }), async (req, res) => {
  try {
    const roleCheck = await assertOwnerLikeRole(req, res);
    if (!roleCheck) return;
    const scoped = await resolveScopedProperty(req, supabase, roleCheck.user);
    if (!scoped.property) return res.status(404).json({ error: 'no_property' });
    const { authorizeHomeownerPayment } = require('../lib/payments/homeowner_checkout');
    const auth = authorizeHomeownerPayment({ user: roleCheck.user, mimic: roleCheck.mimic, scoped, requestedPropertyId: scoped.property.id });
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error, detail: auth.detail });
    const LH = require('../lib/payments/legal_hold');
    const lh = await LH.legalHoldFor(supabase, scoped.property.id);
    if (!lh.ok) return res.status(503).json({ error: 'legal_status_unavailable' });
    if (lh.hold) { const rf = LH.legalHoldRefusal(lh.hold); return res.status(rf.status).json({ error: rf.error, hint: rf.hint, legal_hold: rf.legal_hold }); }
    const b = req.body || {};
    const { reauthorize } = require('../lib/payments/autopay');
    const r = await reauthorize({
      propertyId: scoped.property.id,
      acceptedTermsVersion: String(b.accepted_terms_version || ''),
      recurringAuthorized: b.recurring_authorized === true,
      frequency: String(b.frequency || ''),
      chargeDay: b.charge_day === 'due_date' ? 'due_date' : Number(b.charge_day),
      maxAmountCents: Number(b.max_amount_cents) > 0 ? Math.round(Number(b.max_amount_cents)) : null,
      authorizedIp: String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim() || null,
    }, intentDeps());
    if (!r.ok) return res.status(r.status || 500).json({ error: r.error, hint: r.hint, terms: r.terms });
    const { statusForProperty } = require('../lib/payments/autopay');
    res.json({ ok: true, autopay: await statusForProperty(scoped.property.id) });
  } catch (err) {
    console.error('[portal] autopay reauthorize failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

router.post('/autopay/cancel', express.json({ limit: '8kb' }), async (req, res) => {
  try {
    const roleCheck = await assertOwnerLikeRole(req, res);
    if (!roleCheck) return;
    const scoped = await resolveScopedProperty(req, supabase, roleCheck.user);
    if (!scoped.property) return res.status(404).json({ error: 'no_property' });

    // The page names the property it is cancelling; refuse if that is not the
    // caller's scoped property (an owner of two lots must cancel the one shown).
    const b = req.body || {};
    if (b.property_id && String(b.property_id) !== String(scoped.property.id)) {
      return res.status(409).json({ error: 'property_mismatch', hint: 'Please reload the page and try again.' });
    }
    const { statusForProperty, cancel } = require('../lib/payments/autopay');
    const existing = await statusForProperty(scoped.property.id);
    if (!existing) return res.json({ ok: true, already: true });

    const r = await cancel({ autopayId: existing.id, by: 'homeowner', channel: 'portal', reason: b.reason ? String(b.reason).slice(0, 500) : null }, intentDeps());
    if (!r.ok) return res.status(500).json({ error: r.error });
    res.json({ ok: true, property: { id: scoped.property.id, street_address: scoped.property.street_address || null },
      in_flight: r.in_flight || null, confirmation: r.confirmation || null });
  } catch (err) {
    console.error('[portal] autopay cancel failed:', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

router.get('/vendor-directory/categories', async (req, res) => {
  try {
    const roleCheck = await assertOwnerLikeRole(req, res);
    if (!roleCheck) return;
    const scoped = await resolveScopedProperty(req, supabase, roleCheck.user);
    if (!scoped.property || !scoped.property.community_id) {
      return res.json({ categories: [], community: null });
    }

    // Get all active categories
    const { data: cats } = await supabase
      .from('vendor_categories')
      .select('id, slug, label, display_order')
      .eq('active', true)
      .order('display_order', { ascending: true });

    // Get submission counts per category in this community
    const { data: experiences } = await supabase
      .from('vendor_experiences')
      .select('vendor_category_id, vendor_name')
      .eq('community_id', scoped.property.community_id);

    const submissionCountByCategory = new Map();
    const distinctVendorsByCategory = new Map();
    for (const e of experiences || []) {
      submissionCountByCategory.set(e.vendor_category_id, (submissionCountByCategory.get(e.vendor_category_id) || 0) + 1);
      const key = e.vendor_category_id;
      if (!distinctVendorsByCategory.has(key)) distinctVendorsByCategory.set(key, new Set());
      distinctVendorsByCategory.get(key).add(String(e.vendor_name || '').toLowerCase().trim());
    }

    const enriched = (cats || []).map((c) => ({
      ...c,
      n_submissions: submissionCountByCategory.get(c.id) || 0,
      n_vendors: distinctVendorsByCategory.has(c.id) ? distinctVendorsByCategory.get(c.id).size : 0,
    }));
    res.json({ categories: enriched });
  } catch (err) {
    console.error('[portal.vendor-directory.categories]', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

router.get('/vendor-directory/vendor', async (req, res) => {
  try {
    const roleCheck = await assertOwnerLikeRole(req, res);
    if (!roleCheck) return;
    const scoped = await resolveScopedProperty(req, supabase, roleCheck.user);
    if (!scoped.property || !scoped.property.community_id) {
      return res.status(403).json({ error: 'no_property_scope' });
    }

    const vendorName = String(req.query.name || '').trim();
    const categoryId = String(req.query.category_id || '').trim();
    if (!vendorName) return res.status(400).json({ error: 'name_required' });
    if (!categoryId) return res.status(400).json({ error: 'category_id_required' });

    // Case-insensitive exact match on vendor_name + exact category + community.
    // Future: normalize vendor names so "Carlos Painting" and "Carlos Painting LLC"
    // merge. For v1 the operator submits exact strings as-typed.
    const { data, error } = await supabase
      .from('vendor_experiences')
      .select(`
        id, vendor_name, project_type, price_paid_cents, would_hire_again,
        did_well, could_improve, completed_month, completed_year, submitted_at,
        vendor_contact_name, vendor_phone, vendor_email,
        vendor_categories:vendor_category_id (id, slug, label)
      `)
      .eq('community_id', scoped.property.community_id)
      .eq('vendor_category_id', categoryId)
      .ilike('vendor_name', vendorName)
      .order('submitted_at', { ascending: false });
    if (error) return res.status(500).json({ error: safeErrorMessage(error) });

    if (!data || data.length === 0) return res.status(404).json({ error: 'vendor_not_found' });

    const cards = _aggregateVendorCards(data, { minPricingThreshold: 5 });
    if (cards.length === 0) return res.status(404).json({ error: 'vendor_not_found' });

    res.json({ vendor: cards[0] });
  } catch (err) {
    console.error('[portal.vendor-directory.vendor]', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ----------------------------------------------------------------------------
// GET /api/portal/builder/master-plan-approvals
// Builder-facing read: the builder's currently-approved master plans grouped by
// community, plus the latest grouped approval letter (download link) per
// community. This is what makes a builder's approved plan library VISIBLE in
// the portal — Teresa @ Lennar reported (2026-06-30) she could not see her
// master-plan approvals. Scoped to the logged-in builder's own companies only.
// ----------------------------------------------------------------------------
router.get('/builder/master-plan-approvals', async (req, res) => {
  try {
    const { portalUserId } = resolvePortalUser(req);
    if (!portalUserId) return res.status(401).json({ error: 'not signed in' });
    const { data: user } = await supabase
      .from('portal_users')
      .select('id, role, status, email')
      .eq('id', portalUserId)
      .single();
    if (!user || user.status === 'revoked') return res.status(401).json({ error: 'session no longer valid' });

    let companies = [];
    const isManager = user.role === 'manager' && user.status === 'active';
    const asBuilderId = (req.query.as_builder_id || '').toString().trim() || null;

    if (user.role === 'builder') {
      const { data: builderLinks } = await supabase
        .from('portal_user_builders')
        .select('builder_companies(id, company_name)')
        .eq('portal_user_id', user.id)
        .is('revoked_at', null);
      companies = (builderLinks || []).map((b) => b.builder_companies).filter(Boolean);
    } else if (isManager && asBuilderId) {
      // Manager preview — same scope check as my-submissions (migration 227).
      const { data: scopeRows } = await supabase
        .from('portal_manager_builder_scope')
        .select('builder_company_id')
        .eq('portal_user_id', portalUserId)
        .is('revoked_at', null);
      const scope = scopeRows || [];
      const inScope = scope.some((s) => s.builder_company_id === null) || scope.some((s) => s.builder_company_id === asBuilderId);
      if (!inScope) return res.status(403).json({ error: 'builder_not_in_manager_scope' });
      const { data: bc } = await supabase
        .from('builder_companies')
        .select('id, company_name')
        .eq('id', asBuilderId)
        .maybeSingle();
      if (!bc) return res.status(404).json({ error: 'builder_not_found' });
      companies = [bc];
    } else if (isManager && !asBuilderId) {
      // Manager without a builder picked — nothing to scope to; UI hides section.
      return res.json({ ok: true, groups: [], manager_picker_required: true });
    } else {
      return res.status(403).json({ error: 'builder access required' });
    }

    if (!companies.length) return res.json({ ok: true, groups: [] });
    const companyIds = companies.map((c) => c.id);
    const companyNameById = new Map(companies.map((c) => [c.id, c.company_name]));

    // Approved (non-retired) master plans for these builders, with the
    // community on each approval row.
    const { data: rows, error: rErr } = await supabase
      .from('master_plans')
      .select('id, builder_company_id, plan_number, plan_name, elevation, square_footage, stories, status, master_plan_community_approvals!inner(community_id, retired_at, communities:community_id(id, name, slug))')
      .in('builder_company_id', companyIds)
      .is('master_plan_community_approvals.retired_at', null)
      .neq('status', 'retired')
      .limit(2000);
    if (rErr) throw rErr;

    // Group by (builder_company, community).
    const { groupMasterPlansForLetter } = require('../lib/builder_letter');
    const groupsMap = new Map();
    for (const row of (rows || [])) {
      const approvals = Array.isArray(row.master_plan_community_approvals)
        ? row.master_plan_community_approvals
        : (row.master_plan_community_approvals ? [row.master_plan_community_approvals] : []);
      for (const ap of approvals) {
        if (!ap || ap.retired_at) continue;
        const comm = ap.communities;
        if (!comm) continue;
        const key = `${row.builder_company_id}::${comm.id}`;
        if (!groupsMap.has(key)) {
          groupsMap.set(key, {
            community: { id: comm.id, name: comm.name, slug: comm.slug },
            builder_company_id: row.builder_company_id,
            builder_company_name: companyNameById.get(row.builder_company_id) || '',
            _rows: [],
          });
        }
        groupsMap.get(key)._rows.push({
          plan_number: row.plan_number,
          plan_name: row.plan_name,
          elevation: row.elevation,
          square_footage: row.square_footage,
          stories: row.stories,
        });
      }
    }

    // Latest approval letter per (builder, community) for the download link.
    const { data: letters } = await supabase
      .from('master_plan_approval_letters')
      .select('id, community_id, builder_company_id, reference_number, generated_at, email_sent_at, letter_pdf_path')
      .in('builder_company_id', companyIds)
      .order('generated_at', { ascending: false })
      .limit(1000);
    const latestLetterByKey = new Map();
    for (const l of (letters || [])) {
      const k = `${l.builder_company_id}::${l.community_id}`;
      if (!latestLetterByKey.has(k)) latestLetterByKey.set(k, l);
    }

    const groups = await Promise.all(Array.from(groupsMap.values()).map(async (g) => {
      const plans = groupMasterPlansForLetter(g._rows);
      const key = `${g.builder_company_id}::${g.community.id}`;
      const l = latestLetterByKey.get(key);
      let letter = null;
      if (l) {
        let download_url = null;
        if (l.letter_pdf_path) {
          const { data: signed } = await supabase.storage.from('documents').createSignedUrl(l.letter_pdf_path, 60 * 60);
          download_url = signed?.signedUrl || null;
        }
        letter = {
          reference_number: l.reference_number,
          generated_at: l.generated_at,
          sent: !!l.email_sent_at,
          download_url,
        };
      }
      return {
        community: g.community,
        builder_company_name: g.builder_company_name,
        plan_count: plans.length,
        elevation_count: plans.reduce((n, p) => n + p.elevations.length, 0),
        plans,
        letter,
      };
    }));
    // Stable order: by community name.
    groups.sort((a, b) => String(a.community.name || '').localeCompare(String(b.community.name || '')));

    res.json({ ok: true, groups });
  } catch (err) {
    console.error('[portal.builder.master-plan-approvals]', err.message);
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

// ----------------------------------------------------------------------------
// ============================================================================
// POST /newsletter-submissions — a resident contributes community content for
// the newsletter (a neighbor/family accomplishment, a local business worth
// knowing, an idea, an event). Lands in newsletter_submissions for staff to
// curate into an issue in Newsletter Studio — never auto-published. Any
// authenticated portal member (owner or renter — all community members).
// (Ed 2026-09-06 — resident-sourced newsletter.)
// ============================================================================
// Residents may attach a few photos so staff can USE the image if they pick
// the submission. Images only, capped — same memoryStorage pattern as ARC.
const newsletterPhotoUpload = publicUpload({
  route: 'POST /api/portal/newsletter-submissions',
  fileSize: 10 * 1024 * 1024,
  files: 6,
  maxTotalBytes: 61 * 1024 * 1024,
});
router.post('/newsletter-submissions', requirePortalCookie, newsletterPhotoUpload.array('photos', 6), async (req, res) => {
  try {
    const roleCheck = await resolveUserWithRole(req, res);
    if (!roleCheck) return; // 401 already sent
    const scoped = await resolveScopedProperty(req, supabase, roleCheck.user);
    const prop = scoped.property;
    if (!prop || !prop.community_id) return res.status(400).json({ error: 'no_community_scope' });
    const b = req.body || {}; // multipart text fields arrive as strings
    const CATS = ['neighbor_spotlight', 'local_business', 'idea', 'event', 'other'];
    const category = CATS.includes(b.category) ? b.category : null;
    if (!category) return res.status(400).json({ error: 'category_required' });
    const body = String(b.body || '').trim().slice(0, 4000);
    if (!body) return res.status(400).json({ error: 'body_required' });
    const row = {
      community_id: prop.community_id, property_id: prop.id || null,
      submitted_by_name: (String(b.submitted_by_name || '').trim() || (roleCheck.user && roleCheck.user.full_name) || '').slice(0, 120) || null,
      submitted_by_email: (roleCheck.user && roleCheck.user.email) || null,
      category, subject: String(b.subject || '').trim().slice(0, 200) || null, body,
      contact_info: String(b.contact_info || '').trim().slice(0, 300) || null,
      link: String(b.link || '').trim().slice(0, 500) || null,
      photos: [],
      status: 'new',
    };
    const { data: inserted, error } = await supabase.from('newsletter_submissions').insert(row).select('id').single();
    if (error) throw error;

    // Upload any attached photos into the documents bucket, keyed by the row id
    // so a submission's images are self-contained. Non-images are skipped.
    const files = (req.files || []).filter(f => /^image\//i.test(f.mimetype || ''));
    const photos = [];
    for (const f of files) {
      try {
        const safeName = (f.originalname || 'photo').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80) || 'photo';
        const storagePath = `newsletter-submissions/${prop.community_id}/${inserted.id}/${Date.now()}_${safeName}`;
        const { error: stErr } = await supabase.storage
          .from('documents')
          .upload(storagePath, f.buffer, { contentType: f.mimetype, upsert: false });
        if (stErr) { console.warn('[portal] newsletter photo upload failed:', stErr.message); continue; }
        photos.push({ path: storagePath, name: f.originalname || safeName, mime: f.mimetype, size: f.size });
      } catch (e) { console.warn('[portal] newsletter photo record failed:', e.message); }
    }
    if (photos.length) {
      const { error: upErr } = await supabase.from('newsletter_submissions').update({ photos }).eq('id', inserted.id);
      if (upErr) console.warn('[portal] newsletter photos manifest update failed:', upErr.message);
    }
    res.json({ ok: true, photos: photos.length });
  } catch (err) { console.error('[portal] newsletter submission failed:', err.message); res.status(500).json({ error: 'submission_failed' }); }
});

// Helpers
// ----------------------------------------------------------------------------
function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// My Account & Payments (Ed 2026-12-01): GET /account, /account/statement,
// /account/receipt/:id (api/portal_account.js), behind the same owner gates.
require('./portal_account').mountAccountRoutes(router, { supabase, assertOwnerLikeRole, resolveScopedProperty, applyConnectedAccountCheck, noActivityZeroBalance, paymentAccessForLot });

module.exports = {
  router,
  // Auth helper — used by builder-applications dashboard to authenticate
  // the same portal-user cookie that homeowners use. Builder reviewers are
  // linked to builder_companies via the portal_user_builders join table
  // (migration 080). Exported here so the linkage table is the single
  // source of truth for "what does this portal user have access to."
  resolvePortalUser,
  resolveBuilderLandingUrl,
  // The owner-route property gate (Ed 2026-12-01): exported so the read-only
  // production check can call the exact resolver the routes use.
  resolveScopedProperty,
};
