// ============================================================================
// lib/demo/email_test.js  (Ed 2026-12-04: "Authorize a narrowly restricted Drama Creek
// email test using verified Bedrock-owned test mailboxes only. Do not weaken the general
// demo email protection.")
// ----------------------------------------------------------------------------
// PURE settings check for the Drama Creek email test, shared by lib/demo/outbound_guard
// (which demo emails may go out) and lib/email/mailbox_guard (the test mailboxes may be
// opened through Graph only while the test is on). No database, no network.
// ============================================================================

const BEDROCK_DOMAIN = /^[a-z0-9._+-]+@(bedrocktx\.com|bedrocktxai\.com)$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const addrList = (v) => (Array.isArray(v) ? v : String(v || '').split(/[;,]/)).map((x) => String((x && x.address) || x || '').trim().toLowerCase()).filter(Boolean);

// Every role mailbox the platform knows (teammates, owner, archives, ingest boxes). Read from constants, no I/O.
function roleMailboxes(env = process.env) {
  const out = new Set();
  try {
    const mb = require('../email/mailboxes');
    for (const [k, v] of Object.entries(mb)) {
      if (typeof v === 'string' && /@/.test(v)) out.add(v.toLowerCase());
      if (Array.isArray(v)) v.forEach((x) => typeof x === 'string' && out.add(x.toLowerCase()));
    }
  } catch (_) { /* the domain and name rules still hold */ }
  for (const k of Object.keys(env)) if (/_MAILBOX$/.test(k) && /@/.test(String(env[k]))) out.add(String(env[k]).trim().toLowerCase());
  return out;
}

/** PURE: the configured Drama Creek email test, or null when it is off (any setting missing, malformed or expired). */
function emailTestConfig(env = process.env, now = new Date()) {
  const community = String(env.DEMO_EMAIL_TEST_COMMUNITY || '').trim().toLowerCase();
  const until = Date.parse(String(env.DEMO_EMAIL_TEST_UNTIL || ''));
  const mailboxes = addrList(env.DEMO_EMAIL_TEST_MAILBOXES);
  if (!UUID.test(community) || !Number.isFinite(until) || until <= now.getTime() || !mailboxes.length) return null;
  // A single address that is outside Bedrock, not named as a test mailbox, or a role / owner / archive mailbox voids the
  // whole list: this setting can never open a person's mailbox or a teammate's inbox (protected mailboxes, Ed 2026-12-01).
  if (!mailboxes.every((m) => BEDROCK_DOMAIN.test(m) && /test/.test(m.split('@')[0]) && !roleMailboxes(env).has(m))) return null;
  return { community, until: new Date(until).toISOString(), mailboxes };
}

/** PURE: may this suppressed Graph email go to the configured test mailboxes? */
function emailTestException({ channel, communityId, to, cc, recipientsComplete, reasons }, env = process.env, now = new Date()) {
  const cfg = emailTestConfig(env, now);
  if (!cfg || channel !== 'email_graph' || recipientsComplete !== true) return false;
  if (reasons.length !== 1 || reasons[0] !== 'demo_community') return false;
  if (String(communityId || '').toLowerCase() !== cfg.community) return false;
  const all = [...addrList(to), ...addrList(cc)];
  return addrList(to).length > 0 && all.every((a) => cfg.mailboxes.includes(a));
}

module.exports = { addrList, emailTestConfig, emailTestException };
