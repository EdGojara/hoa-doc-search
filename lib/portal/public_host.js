// ============================================================================
// lib/portal/public_host.js  (Ed 2026-12-02)
// ----------------------------------------------------------------------------
// "Use portal.bedrocktx.com as our permanent public homeowner address,
// redirecting to trustEd at the appropriate cutover."
//
// Ed 2026-12-02 (refined): "Keep portal.bedrocktx.com as our permanent
// homeowner-facing address and redirect it to https://app.bedrocktxai.com/portal
// at cutover. Make sure existing bookmarked URLs, including /public, redirect
// correctly." So a homeowner host is REDIRECTED, never served: every request on
// it is answered by redirectFor() (server.js, first middleware) with a permanent
// redirect to the app host. It is inert until the domain's DNS points at this
// Render service and the domain is added to it (cutover); before that, requests
// for portal.bedrocktx.com never reach this server.
//   trustEd homeowner paths (/portal, /portal/*, /portal-login.html,
//     /portal-register.html, /pay/<token>) keep their path and query
//     (a sign-in link token survives);
//   everything else (/, /public, /public/*, any old Vantaca bookmark) goes to
//     /portal, without the old query string.
// Return addresses a homeowner's browser is sent back to (Stripe payment and
// AutoPay returns) use the host the homeowner is on when it is a known host.
// Only hosts on the known list are trusted from the Host header; anything else
// falls back to APP_BASE_URL, so a forged Host header can never pick a return URL.
// Override the homeowner host list with PORTAL_PUBLIC_HOSTS (comma separated).
// ============================================================================
'use strict';

const DEFAULT_HOMEOWNER_HOSTS = ['portal.bedrocktx.com'];
const APP_HOSTS = ['app.bedrocktxai.com', 'my.bedrocktxai.com'];

const bare = (h) => String(h || '').trim().toLowerCase().replace(/:\d+$/, '');

function homeownerHosts(env = process.env) {
  const raw = String(env.PORTAL_PUBLIC_HOSTS || '').trim();
  return raw ? raw.split(',').map(bare).filter(Boolean) : DEFAULT_HOMEOWNER_HOSTS;
}

function isHomeownerHost(host, env = process.env) {
  return homeownerHosts(env).includes(bare(host));
}

function isKnownHost(host, env = process.env) {
  const h = bare(host);
  return isHomeownerHost(h, env) || APP_HOSTS.includes(h);
}

/** The https origin for a homeowner-facing return URL. */
function homeownerOrigin(req, env = process.env) {
  const host = req && typeof req.get === 'function' ? req.get('host') : null;
  if (host && isKnownHost(host, env)) return `https://${bare(host)}`;
  return String(env.APP_BASE_URL || (host ? `${req.protocol}://${host}` : '')).replace(/\/+$/, '');
}

const KEEP_PATH = [/^\/portal$/, /^\/portal\/[A-Za-z0-9/_-]*$/, /^\/portal-login\.html$/, /^\/portal-register\.html$/, /^\/pay\/[A-Za-z0-9._-]+$/];

/** PURE: where a request on a homeowner host goes. -> { status, location } | null */
function redirectFor(host, originalUrl, env = process.env) {
  if (!isHomeownerHost(host, env)) return null;
  const target = String(env.PORTAL_REDIRECT_TARGET || 'https://app.bedrocktxai.com').replace(/\/+$/, '');
  const status = Number(env.PORTAL_REDIRECT_STATUS) === 302 ? 302 : 301;
  const raw = String(originalUrl || '/');
  const q = raw.indexOf('?');
  const path = q >= 0 ? raw.slice(0, q) : raw;
  const query = q >= 0 ? raw.slice(q) : '';
  if (KEEP_PATH.some((re) => re.test(path))) return { status, location: target + path + query };
  return { status, location: `${target}/portal` };
}

module.exports = { redirectFor, homeownerHosts, isHomeownerHost, isKnownHost, homeownerOrigin, DEFAULT_HOMEOWNER_HOSTS, APP_HOSTS };
