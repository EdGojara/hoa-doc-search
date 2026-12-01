// ============================================================================
// lib/email/archive_screen.js  (Ed 2026-12-01)
// ----------------------------------------------------------------------------
// The deterministic confidentiality screen for archived company correspondence.
// Ed: archived business correspondence may be used "to identify assignments,
// homeowner issues, vendor commitments, board instructions, outstanding work and
// follow-up requirements"; privileged and sensitive categories are flagged or
// skipped, never extracted from.
//
// screenMessage(m) runs on every message lib/email/archive_reader.js reads, BEFORE
// its content reaches anything else (an AI teammate, a search result, a summary,
// task or objective generation). It is plain rules, no model: the same message
// always gets the same answer, and it can be tested.
//
// A message is EXCLUDED when any category matches:
//   attorney_client       privilege markers, counsel correspondence (law firm
//                         markers, ARCHIVE_COUNSEL_DOMAINS)
//   hr_personnel          payroll, compensation, performance, discipline, hiring,
//                         termination, benefits, leave, personnel files
//   medical               health, diagnosis, treatment, medical leave
//   personal              Outlook "personal"/"private" sensitivity, plainly
//                         personal (non-business) mail
//   confidential_marked   Outlook "confidential" sensitivity, or a confidential
//                         or do-not-forward marking in the subject
//   sensitive_identifiers SSNs, bank account or routing numbers, card numbers,
//                         passwords or sign-in codes
// Excluded messages leave the reader as a count per category, nothing else: no
// subject, no sender, no body, no attachment.
//
// Over-blocking is the safe direction: a business email that happens to trip a
// rule is skipped (and counted), never shown. Tune the rules here, with a test.
// ============================================================================

const SCREEN_VERSION = 'archive_screen.v1';

const RULES = {
  attorney_client: [
    /\battorney[\s-]+client\b/i, /\bprivileged\b/i, /\bwork[\s-]+product\b/i, /\blegal advice\b/i,
    /\bconfidential(ity)? (legal )?communication\b/i, /\battorney at law\b/i, /\besq\.?(\s|,|$)/i,
    /\blaw (firm|office|group)s?\b/i, /\b(pllc|l\.l\.p\.|llp)\b/i, /\bsubject to (a )?(litigation )?hold\b/i,
    /\blawsuit\b|\blitigation\b|\bsubpoena\b|\bdeposition\b/i,
  ],
  hr_personnel: [
    /\bpayroll\b/i, /\bpay ?stubs?\b/i, /\bsalar(y|ies)\b/i, /\bcompensation\b/i, /\bbonus(es)?\b/i, /\bpay (raise|increase|rate)\b/i,
    /\bperformance (review|evaluation|improvement plan)\b/i, /\bdisciplin(e|ary)\b/i, /\bwrite[\s-]?up\b/i,
    /\btermination of employment\b|\b(was|been|being) terminated\b|\bfired\b|\blet go\b/i, /\bresign(ation|ing|ed)?\b/i,
    /\boffer letter\b|\bjob offer\b|\bbackground check\b|\breference check\b/i, /\bI-9\b|\bW-4\b/,
    /\bbenefits? enrollment\b|\b401\(?k\)?\b|\bhealth insurance enrollment\b/i, /\bpersonnel (file|matter)\b/i,
    /\bharass(ment|ed|ing)\b|\bgrievance\b|\bhostile work\b/i, /\bworkers'? comp(ensation)?\b/i,
    /\bPTO\b|\bpaid time off\b|\btime[\s-]off request\b|\bsick (leave|day)\b|\bleave of absence\b/i, /\bdirect deposit\b/i,
  ],
  medical: [
    /\bmedical\b/i, /\bdiagnos(is|ed|es)\b/i, /\bdoctor'?s? (note|appointment)\b|\bphysician\b/i, /\bhospital(ized)?\b/i,
    /\bsurgery\b|\bprescription\b|\btherapy\b|\btreatment plan\b/i, /\bFMLA\b|\bHIPAA\b/, /\bdisabilit(y|ies)\b/i, /\bpregnan(t|cy)\b/i,
    /\billness\b|\bchemo(therapy)?\b|\bcancer\b/i,
  ],
  personal: [
    /\bpersonal (matter|email|note|business)\b/i, /\bnot work[\s-]related\b/i, /\bfamily emergency\b/i,
    /\bmy (wife|husband|son|daughter|kids?|mom|dad|mother|father)\b/i, /\bbirthday (party|dinner)\b/i,
  ],
  confidential_marked: [
    /^\s*(\[?\s*)?(confidential|private|do not forward)\b/i,
  ],
  sensitive_identifiers: [
    /\b\d{3}-\d{2}-\d{4}\b/,                                              // SSN shape
    /\b(account|acct)\.?\s*(number|no\.?|#)\s*[:#]?\s*\d{6,}/i,           // bank account number
    /\brouting\s*(number|no\.?|#)?\s*[:#]?\s*\d{9}\b/i,                   // ABA routing
    /\b(?:\d[ -]?){15,16}\b/,                                             // card number shape
    /\b(password|passcode|one[\s-]time (code|password)|verification code|security code)\b/i,
  ],
};

const SENSITIVITY_CATEGORY = { personal: 'personal', private: 'personal', confidential: 'confidential_marked' };

function counselDomains(env = process.env) {
  return String(env.ARCHIVE_COUNSEL_DOMAINS || '').split(/[,;\s]+/).map((d) => d.trim().toLowerCase().replace(/^@/, '')).filter(Boolean);
}

function textOf(html) {
  return String(html || '').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
}

const addr = (x) => String((x && x.emailAddress && x.emailAddress.address) || '').toLowerCase();

// m: a Graph message (subject, bodyPreview, body, from, toRecipients, ccRecipients,
// sensitivity) plus optional attachmentNames. -> { excluded, categories, version }
function screenMessage(m, { env = process.env, attachmentNames = null } = {}) {
  const msg = m || {};
  const categories = new Set();
  const sens = String(msg.sensitivity || '').toLowerCase();
  if (SENSITIVITY_CATEGORY[sens]) categories.add(SENSITIVITY_CATEGORY[sens]);
  const subject = String(msg.subject || '');
  const body = msg.body && msg.body.contentType === 'html' ? textOf(msg.body.content) : String((msg.body && msg.body.content) || '');
  const names = (attachmentNames || msg.attachmentNames || []).join(' ');
  const hay = [subject, msg.bodyPreview || '', body, names].join('\n');
  for (const [cat, res] of Object.entries(RULES)) {
    if (cat === 'confidential_marked') { if (res.some((re) => re.test(subject))) categories.add(cat); continue; }
    if (res.some((re) => re.test(hay))) categories.add(cat);
  }
  const domains = counselDomains(env);
  if (domains.length) {
    const people = [msg.from, msg.sender, ...(msg.toRecipients || []), ...(msg.ccRecipients || [])].map(addr).filter(Boolean);
    if (people.some((a) => domains.some((d) => a.endsWith('@' + d) || a.endsWith('.' + d)))) categories.add('attorney_client');
  }
  const list = [...categories].sort();
  return { excluded: list.length > 0, categories: list, version: SCREEN_VERSION };
}

// Count per category for a batch of screen results (what the audit records).
function tally(results) {
  const out = { kept: 0, excluded: 0, by_category: {} };
  for (const r of results || []) {
    if (!r.excluded) { out.kept += 1; continue; }
    out.excluded += 1;
    for (const c of r.categories) out.by_category[c] = (out.by_category[c] || 0) + 1;
  }
  return out;
}

module.exports = { screenMessage, tally, SCREEN_VERSION, RULES, CATEGORIES: Object.keys(RULES) };
