// ============================================================================
// lib/team/owner_email_guard.js  (Ed 2026-12-02: "I should not be the intermediary between our AI teammates.")
// ----------------------------------------------------------------------------
// Ed: "Tessa should send the supporting information directly to Kat. Kat should review it, make the
// appropriate accounting entries within her existing authority, verify the postings and confirm completion to
// Tessa. Amanda should oversee the process ... I should only be involved when a specific decision or approval is
// required that falls outside Kat's authority."
//
// The guard on every AI-teammate email to the owner about accounting (Tessa's and Kat's mail to Ed through
// lib/onboarding/owner_authorization.graphSendTracked). Such an email goes out ONLY when it carries a real owner
// authorization: its subject names "Owner authorization XXXXXXXX" and that request exists in owner_authorizations
// (the request itself, created by the database before the email, or the acknowledgment / completion / update of
// a decision he made). Interest runs, credits and waivers, restricted transactions and every other escalation from
// lib/authorization/standing still reach him that way, unchanged. Anything else about accounting (a "for review",
// "for your awareness" or status note, blocked runs he cannot approve) is HELD: the work stays with Kat, overseen
// by Amanda. Mail that is not about accounting is not this guard's concern.
// ============================================================================
const AUTH_CODE = /\bowner authorization ([0-9a-f]{8})\b/i;
// Accounting entries and their supporting work, as they appear in a subject or body.
const ACCOUNTING = /\b(?:interest (?:runs?|charges?|posting)|accounting (?:runs?|entr(?:y|ies))|journal entr(?:y|ies)|JE-\d{4}-\d+|post(?:ed|ing)? (?:the |these |an? )?(?:entr(?:y|ies)|runs?|charges?)|unidentified receipts?|bank reconciliations?|reconciliations? for|general ledger|owner ledger|receipts? (?:not matched|to apply)|reclassifications?|accruals?|write-?offs?)\b/i;
// Interest is automated under Kat's standing authority (Ed 2026-12-02: "Stop Tessa's interest approval and blocked-run
// emails to me."): NO interest email to the owner of any kind, approval request included.
const INTEREST = /\b(?:(?:homeowner|late|monthly) interest|interest (?:runs?|charges?|posting|catch-?up|corrections?|approval|review))\b/i;
const norm = (a) => String(a || '').trim().toLowerCase();

/** PURE: is this message about accounting entries? */
function isAccounting({ subject = '', text = '' } = {}) { return ACCOUNTING.test(String(subject)) || ACCOUNTING.test(String(text).slice(0, 6000)); }

/** PURE: is this message about homeowner interest? */
function isInterest({ subject = '', text = '' } = {}) { return INTEREST.test(String(subject)) || INTEREST.test(String(text).slice(0, 6000)); }

/** PURE: the owner authorization code a subject carries, or null. */
function authorizationCode(subject) { const m = String(subject || '').match(AUTH_CODE); return m ? m[1].toUpperCase() : null; }

/** PURE: does this send fall under the guard (an AI teammate writing to the owner)? */
function applies({ from, to }, gs) {
  const owner = norm(gs.ED_MAILBOX);
  const tos = (Array.isArray(to) ? to : [to]).map(norm);
  return !!owner && tos.includes(owner) && [gs.TESSA_MAILBOX, gs.KAT_MAILBOX].map(norm).includes(norm(from));
}

/**
 * Decide one send. -> { allow: true } | { allow: false, reason }
 * deps.authorizationExists(code) -> bool (default: owner_authorizations read).
 */
async function check({ from, to, subject, text }, { graphSend = null, authorizationExists = null, supabase = null } = {}) {
  const gs = graphSend || require('../email/graph_send');
  if (!applies({ from, to }, gs)) return { allow: true };
  if (isInterest({ subject, text })) return { allow: false, reason: 'interest is automated under Kat\'s standing authority: no interest email to the owner (Ed 2026-12-02)' };
  if (!isAccounting({ subject, text })) return { allow: true };
  const code = authorizationCode(subject);
  if (code) {
    const exists = authorizationExists || (async (c) => {
      const sb = supabase || require('@supabase/supabase-js').createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
      const { data, error } = await sb.from('owner_authorizations').select('id').ilike('subject', `Owner authorization ${c}%`).limit(1);
      if (error) throw new Error(`owner authorization lookup: ${error.message}`);
      return !!(data && data.length);
    });
    if (await exists(code)) return { allow: true, authorization_code: code };
    return { allow: false, reason: `names owner authorization ${code}, which does not exist` };
  }
  return { allow: false, reason: 'an accounting email to the owner without a pending owner authorization: the work stays with Kat (Amanda oversees); Ed is asked only for a specific approval' };
}

module.exports = { check, isInterest, INTEREST, isAccounting, authorizationCode, applies, ACCOUNTING };
