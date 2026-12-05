// ============================================================================
// lib/demo/email_test.js  (Ed 2026-12-04: "Authorize a narrowly restricted Drama Creek
// email test using verified Bedrock-owned test mailboxes only. Do not weaken the general
// demo email protection." Ed 2026-12-05: "Make the authorized test address configurable
// rather than hardcoding it. Keep the exception limited to Drama Creek, the designated
// email address and the specified testing period.")
// ----------------------------------------------------------------------------
// The settings for the demo email test, shared by lib/demo/outbound_guard (which demo
// emails may go out), lib/amanda/auto_reply (exact recipients) and lib/email/mailbox_guard
// (the designated mailbox may be opened through Graph only while the test is on).
//
// Two sources, either one, both validated the same way:
//   * environment: DEMO_EMAIL_TEST_COMMUNITY (uuid), DEMO_EMAIL_TEST_MAILBOXES (comma list),
//     DEMO_EMAIL_TEST_UNTIL (ISO time);
//   * the demo community's own row: communities.profile.demo_email_test =
//     { mailboxes: [...], until: ISO } (read by testFor; honored only when is_demo is true),
//     so the test is switched on and off without a deploy, the way the payment sandbox
//     lot is (properties.payment_sandbox). Removing the key switches it off.
// A designated mailbox must be a Bedrock address and never a role, owner, ingest, vote or
// archive mailbox; one bad entry voids the whole list. The window must end in the future
// and at most 48 hours from now. Nothing here names a specific address.
// ============================================================================

const BEDROCK_DOMAIN = /^[a-z0-9._+-]+@(bedrocktx\.com|bedrocktxai\.com)$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_WINDOW_MS = 48 * 3600e3;
// Graph (teammate mailboxes) and Resend (broadcasts; Ed 2026-12-05: the broadcast reply test reuses this test).
const EMAIL_CHANNELS = new Set(['email_graph', 'email_resend']);
const addrList = (v) => (Array.isArray(v) ? v : String(v || '').split(/[;,]/)).map((x) => String((x && x.address) || x || '').trim().toLowerCase()).filter(Boolean);

// Every mailbox the platform itself uses (teammates, owner, ingest boxes, vote inbox). Constants and env only, no I/O.
function roleMailboxes(env = process.env) {
  const out = new Set();
  try {
    const mb = require('../email/mailboxes');
    for (const v of Object.values(mb)) {
      if (typeof v === 'string' && /@/.test(v)) out.add(v.toLowerCase());
      if (Array.isArray(v)) v.forEach((x) => typeof x === 'string' && out.add(x.toLowerCase()));
    }
  } catch (_) { /* the domain rule still holds */ }
  for (const k of Object.keys(env)) if (/_(MAILBOX|INBOX)$/.test(k) && /@/.test(String(env[k]))) out.add(String(env[k]).trim().toLowerCase());
  out.add(String(env.BOARD_VOTE_INBOX || 'vote@bedrocktx.com').toLowerCase());
  return out;
}
function isArchive(m) {
  try { return require('../email/mailbox_guard').isReadOnlyMailbox(m); } catch (_) { return true; }   // unknown -> refused
}

/** PURE (constants only): a validated config from raw values, or null. */
function validate({ community, mailboxes, until }, env = process.env, now = new Date()) {
  const c = String(community || '').trim().toLowerCase();
  const t = Date.parse(String(until || ''));
  const list = addrList(mailboxes);
  if (!UUID.test(c) || !Number.isFinite(t) || t <= now.getTime() || t - now.getTime() > MAX_WINDOW_MS || !list.length) return null;
  const roles = roleMailboxes(env);
  if (!list.every((m) => BEDROCK_DOMAIN.test(m) && !roles.has(m) && !isArchive(m))) return null;
  return { community: c, until: new Date(t).toISOString(), mailboxes: list };
}

/** The environment-configured test, or null. */
function emailTestConfig(env = process.env, now = new Date()) {
  return validate({ community: env.DEMO_EMAIL_TEST_COMMUNITY, mailboxes: env.DEMO_EMAIL_TEST_MAILBOXES, until: env.DEMO_EMAIL_TEST_UNTIL }, env, now);
}

/**
 * The active test for one community, from the environment or the community's own row (demo communities only).
 * Fails closed: any read error means no test.
 */
async function testFor(communityId, { env = process.env, now = new Date(), supabase = null } = {}) {
  if (!communityId) return null;
  const id = String(communityId).toLowerCase();
  const fromEnv = emailTestConfig(env, now);
  if (fromEnv && fromEnv.community === id) return fromEnv;
  try {
    const db = supabase || require('@supabase/supabase-js').createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
    const { data, error } = await db.from('communities').select('id, is_demo, profile').eq('id', id).maybeSingle();
    if (error || !data || data.is_demo !== true) return null;
    const cfg = data.profile && data.profile.demo_email_test;
    if (!cfg) return null;
    return validate({ community: id, mailboxes: cfg.mailboxes, until: cfg.until }, env, now);
  } catch (e) { console.warn('[demo/email_test] community setting not read (no test):', e.message); return null; }
}

/** PURE: given the active test for the community, may this suppressed Graph email go out? */
function allowedBy(cfg, { channel, communityId, to, cc, bcc, recipientsComplete, reasons }) {
  if (!cfg || !EMAIL_CHANNELS.has(channel) || recipientsComplete !== true) return false;
  if (!Array.isArray(reasons) || reasons.length !== 1 || reasons[0] !== 'demo_community') return false;
  if (String(communityId || '').toLowerCase() !== cfg.community) return false;
  if (addrList(bcc).length) return false;                                     // never a blind copy
  // Resend (broadcasts; Ed 2026-12-05): one designated recipient, no additional recipients, no Cc, no Bcc.
  if (channel === 'email_resend' && (addrList(to).length !== 1 || addrList(cc).length)) return false;
  const all = [...addrList(to), ...addrList(cc)];
  return addrList(to).length > 0 && all.every((a) => cfg.mailboxes.includes(a));
}

/** PURE (environment source only), kept for callers and tests that pass env. */
function emailTestException(args, env = process.env, now = new Date()) { return allowedBy(emailTestConfig(env, now), args); }

module.exports = { addrList, validate, emailTestConfig, testFor, allowedBy, emailTestException, MAX_WINDOW_MS };
