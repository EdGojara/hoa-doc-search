// ============================================================================
// lib/portal/public_host.js  (Ed 2026-12-02)
// ----------------------------------------------------------------------------
// Ed (final, 12/2): "establish portal.bedrocktxai.com as our official homeowner
// and board portal address. Keep app.bedrocktxai.com as our internal management
// platform. Configure portal.bedrocktxai.com to serve the existing portal
// directly, without duplicating the application. ... At cutover,
// portal.bedrocktx.com will redirect to portal.bedrocktxai.com."
//
// ONE Render service answers every host. This module is the one place that
// knows the hosts and what each may show (server.js runs hostRouting() first):
//
//   PORTAL HOST (portal.bedrocktxai.com, env PORTAL_HOST)
//     serves the homeowner and board portal only: "/" is the homeowner portal,
//     plus the portal pages, sign-in and registration pages, /pay/<token>, the
//     board portal, the community map, and their APIs (/api/portal/*,
//     /api/board-portal/*, /api/community-map/*, the public local-contacts read).
//     Everything else (the staff app, staff sign-in, admin APIs, webhooks) is not
//     reachable there: a page request is sent to the same path on the app host,
//     anything else gets 404.
//   REDIRECT HOSTS (portal.bedrocktx.com, env PORTAL_REDIRECT_HOSTS)
//     every request is a permanent redirect to the portal host: "/", /public,
//     /public/* and any old Vantaca bookmark go to the portal home; trustEd
//     portal paths keep their path and query (a sign-in token survives).
//     Inert until that domain's DNS points at this service (cutover).
//   APP HOST (app.bedrocktxai.com) and my.bedrocktxai.com: unchanged.
//
// PUBLIC_PORTAL_URL (e.g. https://portal.bedrocktxai.com) is the ONE base URL for
// links Bedrock sends homeowners (sign-in and invitation links, welcome emails).
// Unset, homeowner and board links use the portal host (Ed 2026-12-04); a builder's
// link uses the host the request came in on, as before. PORTAL_PUBLIC_ADDRESS is the printed address (statements, emails).
// Only hosts on the known list are trusted from the Host header.
// ============================================================================
'use strict';

const DEFAULT_PORTAL_HOST = 'portal.bedrocktxai.com';
const DEFAULT_REDIRECT_HOSTS = ['portal.bedrocktx.com'];
const APP_HOSTS = ['app.bedrocktxai.com', 'my.bedrocktxai.com'];
const APP_ORIGIN = 'https://app.bedrocktxai.com';

const bare = (h) => String(h || '').trim().toLowerCase().replace(/:\d+$/, '');
const list = (v) => String(v || '').split(',').map(bare).filter(Boolean);

function portalHost(env = process.env) { return bare(env.PORTAL_HOST) || DEFAULT_PORTAL_HOST; }
function redirectHosts(env = process.env) { const l = list(env.PORTAL_REDIRECT_HOSTS); return l.length ? l : DEFAULT_REDIRECT_HOSTS; }
function isPortalHost(host, env = process.env) { return bare(host) === portalHost(env); }
function isRedirectHost(host, env = process.env) { return redirectHosts(env).includes(bare(host)); }
// Back-compat name: a host homeowners use that is not the internal app.
function isHomeownerHost(host, env = process.env) { return isPortalHost(host, env) || isRedirectHost(host, env); }
function isKnownHost(host, env = process.env) { const h = bare(host); return isPortalHost(h, env) || APP_HOSTS.includes(h); }

/** The printed portal address (statements, inserts, emails). */
function publicAddress(env = process.env) { return String(env.PORTAL_PUBLIC_ADDRESS || DEFAULT_PORTAL_HOST).replace(/^https?:\/\//, '').replace(/\/+$/, ''); }

/** The https origin for a homeowner-facing return URL (Stripe, AutoPay): the host they are on, when known. */
function homeownerOrigin(req, env = process.env) {
  const host = req && typeof req.get === 'function' ? req.get('host') : null;
  if (host && isKnownHost(host, env)) return `https://${bare(host)}`;
  return String(env.APP_BASE_URL || (host ? `${req.protocol}://${host}` : '')).replace(/\/+$/, '');
}

/** Base URL for links Bedrock SENDS a homeowner or board member (sign-in, invitation, welcome).
 *  Ed 2026-12-04: homeowner-facing links go to portal.bedrocktxai.com. PUBLIC_PORTAL_URL wins when set; local
 *  development keeps its own origin; otherwise the portal host. A BUILDER's link keeps the old rule (the request's
 *  known host, else the app host): builder pages (/builders/*) are not served on the portal host. */
function portalLinkBase(req = null, env = process.env, { builder = false } = {}) {
  const configured = String(env.PUBLIC_PORTAL_URL || '').trim().replace(/\/+$/, '');
  if (/^https:\/\/[a-z0-9.-]+$/i.test(configured)) return configured;
  const host = req && typeof req.get === 'function' ? req.get('host') : null;
  // Local development only: a loopback host keeps its own origin.
  if (host && /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(String(host))) return `${req.protocol || 'http'}://${host}`;
  if (!builder) return `https://${portalHost(env)}`;
  if (host && isKnownHost(host, env)) return `https://${bare(host)}`;
  return APP_ORIGIN;   // never an unknown Host header in a link we email
}

// trustEd portal paths kept as they are when redirecting or serving.
const KEEP_PATH = [/^\/portal$/, /^\/portal\/[A-Za-z0-9/_-]*$/, /^\/portal-[a-z0-9-]+\.html$/, /^\/board-portal(\.html)?$/, /^\/pay\/[A-Za-z0-9._-]+$/];

/** PURE: a request on a REDIRECT host -> { status, location } | null */
function redirectFor(host, originalUrl, env = process.env) {
  if (!isRedirectHost(host, env)) return null;
  const target = String(env.PORTAL_REDIRECT_TARGET || `https://${portalHost(env)}`).replace(/\/+$/, '');
  const status = Number(env.PORTAL_REDIRECT_STATUS) === 302 ? 302 : 301;
  const raw = String(originalUrl || '/');
  const q = raw.indexOf('?');
  const path = q >= 0 ? raw.slice(0, q) : raw;
  const query = q >= 0 ? raw.slice(q) : '';
  if (KEEP_PATH.some((re) => re.test(path))) return { status, location: target + path + query };
  return { status, location: `${target}/` };
}

// What the PORTAL host may serve: the portal pages and APIs below, any other path
// the staff gate already treats as homeowner-public (gatePublic, passed in by
// server.js, e.g. the board portal's motion and thread APIs and ARC/fob forms),
// and static files. Never the staff app, staff sign-in, webhooks, voice/phone
// endpoints, vendor/builder intake, or staff-only portal pages.
const PORTAL_HOST_ALLOW = [
  /^\/$/, /^\/portal$/, /^\/portal\/[A-Za-z0-9/_-]*$/, /^\/portal(-[a-z0-9-]+)?\.html$/,
  /^\/board-portal(\.html)?$/, /^\/community-map\.html$/, /^\/pay\/[A-Za-z0-9._-]+$/,
  /^\/api\/portal\//, /^\/api\/board-portal\//, /^\/api\/community-map\//,
];
const STATIC_FILE = /^\/[A-Za-z0-9/_.-]+\.(css|js|mjs|svg|png|jpe?g|gif|webp|ico|woff2?|ttf|json|txt|webmanifest)$/i;
const PORTAL_HOST_DENY = [
  /^\/portal-(adoption|tiles-admin|arc-admin|staff-enter|staff-enter-builder)\.html$/,
  /^\/api\/portal\/(staff-enter|mimic\/(start|stop)|manager)\b/,
  /^\/(login|staff-login|agent-training)\.html$/, /^\/login-next\.js$/, /^\/api\/staff-login$/, /^\/api\/auth\/exchange-supabase-session$/,
  /^\/api\/payments\//, /^\/api\/(voice|phone|vapi)\b/, /^\/api\/amanda\//,
  /^\/ach\//, /^\/api\/ach\//, /^\/builders\//, /^\/api\/builder-applications\b/, /^\/api\/master-plan-submissions\b/, /^\/api\/bd\//,
  /^\/app(\/|$)/, /^\/app-landing\.js$/,
];

/**
 * PURE: routing for one request. gatePublic(path, method): the staff gate's public test.
 * -> { action: 'next' } | { action: 'redirect', status, location } | { action: 'rewrite', url } | { action: 'not_found' }
 */
function hostRouting({ host, method, path, originalUrl, accept = '' }, env = process.env, gatePublic = () => false) {
  const r = redirectFor(host, originalUrl, env);
  if (r) return { action: 'redirect', ...r };
  if (!isPortalHost(host, env)) return { action: 'next' };
  const denied = PORTAL_HOST_DENY.some((re) => re.test(path));
  const allowed = !denied && (PORTAL_HOST_ALLOW.some((re) => re.test(path)) || STATIC_FILE.test(path) || !!gatePublic(path, method));
  if (!allowed) {
    const page = String(method || 'GET').toUpperCase() === 'GET' && !/^\/api\//.test(path) && !STATIC_FILE.test(path);
    return page ? { action: 'redirect', status: 302, location: APP_ORIGIN + (originalUrl || path) } : { action: 'not_found' };
  }
  if (path === '/') {
    const q = String(originalUrl || '').indexOf('?');
    return { action: 'rewrite', url: '/portal' + (q >= 0 ? String(originalUrl).slice(q) : '') };
  }
  return { action: 'next' };
}

module.exports = { hostRouting, redirectFor, portalHost, redirectHosts, isPortalHost, isRedirectHost, isHomeownerHost, isKnownHost,
  homeownerOrigin, portalLinkBase, publicAddress, APP_HOSTS, APP_ORIGIN, DEFAULT_PORTAL_HOST, PORTAL_HOST_ALLOW, PORTAL_HOST_DENY };
