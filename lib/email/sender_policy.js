// ============================================================================
// lib/email/sender_policy.js  (Ed 2026-12-02)
// ----------------------------------------------------------------------------
// Which configured sender a homeowner email may go out from. Homeowner portal
// email (welcome emails, payment receipts) is sent only from a Bedrock-owned
// domain verified in Resend. Ed's choice (12/2): automated portal email from
// "Bedrock Association Management <portal@bedrocktxai.com>", reply-to
// info@bedrocktx.com (RESEND_REPLY_TO, honored by lib/notifications/email.js).
//
// Allowed sender domains: bedrocktx.com and bedrocktxai.com, exactly (no
// look-alike, no other subdomain). Anything else, or no sender, is refused, and
// each caller records the refusal visibly (sender_not_bedrock).
// Override only with BEDROCK_SENDER_DOMAINS (comma separated).
// ============================================================================
'use strict';

const DEFAULT_DOMAINS = ['bedrocktx.com', 'bedrocktxai.com'];

function allowedDomains(env = process.env) {
  const l = String(env.BEDROCK_SENDER_DOMAINS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return l.length ? l : DEFAULT_DOMAINS;
}

/** The address inside a sender like 'Name <a@b.com>' or 'a@b.com', lowercased; null if none. */
function senderAddress(from) {
  const s = String(from || '').trim();
  const m = s.match(/<\s*([^<>\s]+@[^<>\s]+)\s*>\s*$/) || s.match(/^([^<>\s]+@[^<>\s]+)$/);
  return m ? m[1].toLowerCase() : null;
}

/** PURE: is this configured sender a Bedrock-owned verified sender? */
function isBedrockSender(from, env = process.env) {
  const addr = senderAddress(from);
  if (!addr) return false;
  const domain = addr.slice(addr.lastIndexOf('@') + 1);
  return allowedDomains(env).includes(domain);
}

module.exports = { isBedrockSender, senderAddress, allowedDomains, DEFAULT_DOMAINS };
