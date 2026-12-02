// ============================================================================
// lib/email/staff_send_rules.js  (2026-12-02, every teammate's mail to Bedrock staff)
// ----------------------------------------------------------------------------
// Scar (12/2): Reese's held reply to Martha on 8022 put raw system ids in the body (property_id, home_sale_id,
// document_id, a receipt uuid). The draft's cc was also null, so a plain reply would have dropped Amanda, who was
// copied on the original. These are the shared, deterministic rules the internal send gate
// (lib/amanda/internal_replies handleInternal) applies to every teammate:
//   1. NO RAW SYSTEM IDS in the body. Plain references instead: the property address, the check number,
//      "the resale certificate". The ids belong in the evidence and the audit trail, never in a person's mail.
//   2. REPLY-ALL KEEPS THE ORIGINAL CC: the people on the original message (To and Cc, minus the replying mailbox
//      and the sender) plus any the draft names. Reply-all only when every one of them is inside Bedrock (Graph
//      createReplyAll then carries the original To and Cc itself); a person outside Bedrock is never added by the gate.
// PURE.
// ============================================================================

const INTERNAL = /@(bedrocktx\.com|bedrocktxai\.com)$/i;
const norm = (a) => String(a || '').trim().toLowerCase();

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
const FIELD_RE = /\b(property_id|home_sale_id|document_id|receipt_id|journal_entry_id|objective_id|draft_queue_id|email_id|message_id|tenure_id|contact_id|proposal_id|audit_event_id|community_id)\b/i;
// A short id (the first 8+ characters of a uuid, as in "draft 1f2e3d4c"): hex with both a digit and a letter.
const SHORT_ID_RE = /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{8,32}\b/i;

// A BUSINESS IDENTIFIER people use is kept (Ed 2026-12-02: "Preserve legitimate business identifiers such as homeowner
// account numbers, invoice numbers and payment confirmation numbers when relevant"): a number introduced by its label.
const BUSINESS_LABEL = /(?:account|acct|invoice|inv|check|chk|ck|confirmation|conf|receipt|reference|ref|order|policy|claim|escrow|loan|case|ticket|transaction|payment|lot|unit|permit|po)\s*(?:no\.?|number|#|num)?\s*[:#]?\s*$/i;
// Technical implementation detail no staff member needs (internal run / objective / draft ids, platform and code terms).
const JARGON_RE = /\b(run[_ ]id|objective[_ ]id|draft[_ ]id|subject[_ ]key|supabase|postgres(?:ql)?|database row|cron(?:_runs)?|webhook|api (?:call|endpoint)|json|stack trace|null value|migration \d{3}|graph api|internet_message_id|outbound_email_drafts|email_messages|answer engine|work tool|send check)\b/i;

/** PURE: is this short hex token introduced by a business label ("Invoice #4f3a2b1c", "confirmation 9a8b7c6d")? */
function businessId(text, index) {
  return BUSINESS_LABEL.test(String(text).slice(Math.max(0, index - 30), index));
}

/** PURE: what in a staff reply's body breaks the rules. -> [reason, ...]; [] = nothing. */
function bodyIssues(body) {
  const text = String(body || '');
  const out = [];
  const u = text.match(UUID_RE);
  if (u) out.push(`raw_system_id: the reply shows a system id (${u[0].slice(0, 8)}...); name the record plainly (the property address, the check number, "the resale certificate")`);
  const f = text.match(FIELD_RE);
  if (f) out.push(`raw_system_field: the reply names the system field "${f[0]}"; say what it is in plain words`);
  if (!u) {
    const re = new RegExp(SHORT_ID_RE.source, 'gi'); let s;
    while ((s = re.exec(text))) { if (!businessId(text, s.index)) { out.push(`raw_system_id: the reply shows a short system id (${s[0]}); name the record plainly`); break; } }
  }
  const j = text.match(JARGON_RE);
  if (j) out.push(`technical_detail: the reply mentions "${j[0]}"; staff mail says what happened in plain business terms`);
  return out;
}

/**
 * PURE: who a staff reply goes to. inbound: the stored message (lib/email/recipients ofRow reads its To and Cc);
 * cc: the draft's own list (string or array); ownMailbox: the replying mailbox.
 * -> { cc: [address], replyAll, external: [address], from_original: [address] }
 */
function replyAllRecipients({ inbound, cc = [], ownMailbox = '' } = {}) {
  // Amanda's alias resolves to her mailbox first (as addressedTeammate in lib/amanda/internal_replies), so the alias
  // never lands in her own Cc.
  let alias = {};
  try { alias = { 'amanda@bedrocktx.com': norm(require('./graph_send').AMANDA_MAILBOX) }; } catch (_) { alias = {}; }
  const canon = (a) => alias[norm(a)] || norm(a);
  const me = canon(ownMailbox || (inbound && inbound.mailbox));
  const sender = canon(inbound && inbound.sender_email);
  let original = [];
  try {
    const rec = require('./recipients').ofRow(inbound || {});
    original = [...(rec.to || []), ...(rec.cc || [])].map((p) => canon(p && (p.address || p)));
  } catch (_) { original = []; }
  const drafted = (Array.isArray(cc) ? cc : String(cc || '').split(/[;,]/)).map(canon);
  const all = [...new Set([...original, ...drafted])].filter((a) => a && a.includes('@') && a !== me && a !== sender);
  const external = all.filter((a) => !INTERNAL.test(a));
  return { cc: all, replyAll: all.length > 0 && external.length === 0, external, from_original: original.filter((a) => all.includes(a)) };
}

module.exports = { bodyIssues, replyAllRecipients, businessId, INTERNAL };
