// ============================================================================
// lib/comms/notify.js  (Ed Gojara 2026-12-04)
// ----------------------------------------------------------------------------
// The email a homeowner receives when Bedrock writes in their portal conversation.
// Sent from the writing teammate's OWN mailbox (graph_send adds her signature), so
// a reply to it reaches her and threads back (lib/comms/threads.linkInboundEmail).
//
// Ed: "Include routine responses in email notifications, but require secure portal
// access for sensitive information." Routine replies carry the full text plus a
// portal link. Sensitive ones carry only "you have a new message, sign in to view".
// SENSITIVE is decided by conventional code, never a model (cheap, auditable):
//   money          dollar amounts, balances, ledgers, payments, account numbers
//   legal          attorneys, liens, collections, foreclosure, lawsuits, Chapter 209
//   enforcement    violations, fines, hearings, courtesy or certified notices
//   another owner  an email address or street address that is not the recipient's
//   by record      the conversation is about a violation, or the message was
//                  classified legal or violation, or the caller marks it sensitive
// One exported renderer, shared with broadcasts. No em dashes; no case numbers.
// ============================================================================

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const noDash = (s) => String(s == null ? '' : s).replace(/\s*[—–]\s*/g, ', ');

const MONEY = /\$\s?\d|\b\d[\d,]*\.\d{2}\b|\b(balance|past due|delinquen\w*|ledger|statement of account|payment plan|account number|routing number|amount due|owed?|refund|late fee|interest charge)\b/i;
const LEGAL = /\b(attorney|lawyer|counsel|lien|collections?|foreclos\w*|lawsuit|litigation|sue|subpoena|bankruptcy|209\.\d+|chapter 209|demand letter)\b/i;
const ENFORCEMENT = /\b(violation|fine[sd]?|hearing|courtesy (letter|notice)|certified (letter|mail|notice)|enforcement|cure period|self-help)\b/i;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const STREET_RE = /\b\d{2,6}\s+[A-Z][A-Za-z]+(?:\s+[A-Z][A-Za-z]+){0,3}\s+(?:Street|St|Drive|Dr|Lane|Ln|Court|Ct|Road|Rd|Way|Trail|Trl|Circle|Cir|Boulevard|Blvd|Avenue|Ave|Place|Pl|Bend|Cove|Loop|Parkway|Pkwy|Terrace)\b\.?/g;
const OWN_DOMAINS = /@(bedrocktx|bedrocktxai)\.com$/i;
const normAddr = (a) => String(a || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** PURE: is this message sensitive? -> { sensitive, reasons[] } */
function sensitivity(text, { recipientEmail = null, propertyAddress = null, relatedType = null, classification = null, force = false } = {}) {
  const t = String(text || '');
  const reasons = [];
  if (force) reasons.push('marked_sensitive');
  if (relatedType === 'violation') reasons.push('violation_conversation');
  if (['legal_privileged', 'violation_report'].includes(String(classification || ''))) reasons.push(`classified_${classification}`);
  if (MONEY.test(t)) reasons.push('money');
  if (LEGAL.test(t)) reasons.push('legal');
  if (ENFORCEMENT.test(t)) reasons.push('enforcement');
  const me = String(recipientEmail || '').toLowerCase();
  const others = (t.match(EMAIL_RE) || []).map((e) => e.toLowerCase()).filter((e) => e !== me && !OWN_DOMAINS.test(e));
  if (others.length) reasons.push('another_email_address');
  const own = normAddr(propertyAddress);
  const streets = (t.match(STREET_RE) || []).filter((a) => !own || !own.startsWith(normAddr(a)) && !normAddr(a).startsWith(own));
  if (streets.length) reasons.push('another_street_address');
  return { sensitive: reasons.length > 0, reasons };
}

/** The portal page a homeowner opens to read a conversation (they sign in there if needed). */
function portalUrl({ threadId = null, env = process.env } = {}) {
  const base = require('../portal/public_host').portalLinkBase(null, env);
  return `${base}/portal-messages.html${threadId ? `?thread=${encodeURIComponent(threadId)}` : ''}`;
}

/** The one line every homeowner email carries (also used by the ACC path's own emails). */
function portalLinkBlock({ threadId = null, env = process.env } = {}) {
  const url = portalUrl({ threadId, env });
  return {
    html: `<p style="margin:16px 0 0 0;">You can read and reply to this conversation in your homeowner portal: <a href="${esc(url)}">${esc(url.replace(/^https?:\/\//, ''))}</a></p>`,
    text: `You can read and reply to this conversation in your homeowner portal: ${url}`,
  };
}

/**
 * The notification body. sensitive -> sign-in notice only. Returns { subject, html, text, mode }.
 * name: the homeowner's name for the greeting (first name only, shared salutation rule).
 */
function renderHomeownerNotice({ subject, bodyText, sensitive = false, name = null, threadId = null, communityName = null, isReply = true, env = process.env }) {
  const first = require('../email/salutation').firstKnownName([name]);
  const hello = first ? `Hi ${first},` : 'Hello,';
  const link = portalLinkBlock({ threadId, env });
  // The first message of a conversation is not a reply (Ed 2026-12-05: appropriate subject lines): no "Re:".
  const subj = noDash(subject ? (!isReply ? subject.replace(/^\s*re:\s*/i, '') : (/^re:/i.test(subject) ? subject : `Re: ${subject}`)) : `A message from Bedrock${communityName ? ` about ${communityName}` : ''}`).slice(0, 200);
  if (sensitive) {
    const line = 'You have a new message from Bedrock in your homeowner portal. Because it may include account or other private details, please sign in to read it.';
    return { subject: subj, mode: 'notice',
      html: `<div><p style="margin:0 0 14px 0;">${esc(hello)}</p><p style="margin:0 0 14px 0;">${esc(line)}</p>${link.html}</div>`,
      text: `${hello}\n\n${line}\n\n${link.text}` };
  }
  const body = noDash(bodyText).trim();
  const paras = body.split(/\n{2,}/).map((p) => `<p style="margin:0 0 14px 0;">${esc(p).replace(/\n/g, '<br>')}</p>`).join('');
  const greeted = /^(hi|hello|dear|good (morning|afternoon|evening))\b/i.test(body);
  return { subject: subj, mode: 'full',
    html: `<div>${greeted ? '' : `<p style="margin:0 0 14px 0;">${esc(hello)}</p>`}${paras}${link.html}</div>`,
    text: `${greeted ? '' : `${hello}\n\n`}${body}\n\n${link.text}` };
}

module.exports = { sensitivity, portalUrl, portalLinkBlock, renderHomeownerNotice, noDash };
