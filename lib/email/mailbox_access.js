// ============================================================================
// lib/email/mailbox_access.js  (Ed 2026-12-01: "the complete AUTHORIZED email thread")
// ----------------------------------------------------------------------------
// Which stored mailboxes an AI teammate may read when it gathers the rest of a
// conversation. An ALLOWLIST, so a mailbox nobody listed is never read:
//
//   * the AI teammates' own mailboxes (lib/email/graph_send *_MAILBOX)
//   * the shared role inboxes the team works (info@, welcome@, violations@,
//     accounting@, billing@)
//   * Tessa's mailbox (Ed's executive assistant, owner-private) only for Tessa
//
// Never: a staff member's personal mailbox (Martha's included), Ed's own mailbox,
// the archive / journaling mailbox, or anything else. A conversation row from a
// mailbox outside the list is dropped from the thread, with a count, never read.
// PURE.
// ============================================================================

const SHARED_ROLE_INBOXES = ['info@bedrocktx.com', 'welcome@bedrocktx.com', 'violations@bedrocktx.com', 'accounting@bedrocktx.com', 'billing@bedrocktx.com'];
const norm = (a) => String(a || '').trim().toLowerCase();

function teammateMailboxes() {
  const gs = require('./graph_send');
  const out = new Set();
  for (const [k, v] of Object.entries(gs)) if (/_MAILBOX$/.test(k) && typeof v === 'string' && !/^(ED|TESSA)_MAILBOX$/.test(k)) out.add(norm(v));
  return out;
}

/** PURE (given the configured mailboxes): may `persona` read stored mail from `mailbox`? */
function canTeammateRead(persona, mailbox) {
  const m = norm(mailbox);
  if (!m) return false;
  // Always inside the platform mailbox guard (lib/email/mailbox_guard): this rule only ever narrows it.
  if (!require('./mailbox_guard').isMailboxAllowed(m)) return false;
  const gs = require('./graph_send');
  if (m === norm(gs.ED_MAILBOX)) return false;
  if (m === norm(gs.TESSA_MAILBOX)) return norm(persona) === 'tessa';
  return teammateMailboxes().has(m) || SHARED_ROLE_INBOXES.includes(m);
}

module.exports = { canTeammateRead, teammateMailboxes, SHARED_ROLE_INBOXES };
