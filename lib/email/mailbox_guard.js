// ============================================================================
// lib/email/mailbox_guard.js  (Ed 2026-12-01)
// ----------------------------------------------------------------------------
// THE ONE PLACE a Microsoft Graph URL that targets a mailbox (/users/{mailbox}/)
// is built. Every server and script call that reads, searches, moves, sends from,
// subscribes to, or books on a mailbox goes through mailboxUrl() (or
// mailboxResource() for a change-notification subscription), and both refuse any
// mailbox that is not on the allow-list.
//
// WHY. The app registration holds APPLICATION Mail permissions, which can reach
// every mailbox in the tenant. An instruction in an agent's brief is not a
// control. The real control is the tenant (Exchange RBAC for Applications /
// Application Access Policy); this guard is the second layer, in code, so a
// script or a new feature cannot quietly point the app at a personal mailbox
// even where the tenant scope is wider than it should be.
//
// THE ALLOW-LIST lives in configuration, not at the call sites:
//   GRAPH_ALLOWED_MAILBOXES  comma list. When set, it IS the complete list
//                            (replaces the default).
//   unset                    the default: the platform's own mailboxes, derived
//                            from lib/email/mailboxes (every *_MAILBOX role
//                            constant and TEAM_INGEST_MAILBOXES, which includes
//                            the website intake inbox) and the board vote inbox.
//                            Personal staff mailboxes are never on it. The owner's
//                            mailbox (ED_MAILBOX) is, because the owner-only EA
//                            surfaces use it (Ed has not decided otherwise).
//
// TWO ACCESS CLASSES:
//   full       the allow-list above: read, send, move, draft, subscribe, calendar.
//   read-only  the company archive mailboxes (archive1emails@, archive2@). Ed,
//              2026-12-01: "Restore read-only access to both company archive
//              mailboxes ... Do not allow TrustEd to send from, modify or delete
//              anything in the archive mailboxes." Fixed here in code, never by a
//              setting: GRAPH_ALLOWED_MAILBOXES cannot give an archive full access.
//              mailboxUrl() and mailboxResource() REFUSE them. The only way in is
//              readOnlyUrl(): GET only, and only a read path (messages, one
//              message, its attachments, folders). Any send, reply, forward, move,
//              copy, update, flag, category change, delete or subscription is
//              refused before a request is made. Only lib/email/archive_reader.js
//              calls readOnlyUrl (scripts/check_mailbox_guard.js enforces it); the
//              reader screens every message for confidentiality and writes the
//              audit record before any content is returned.
// Staff personal mailboxes are in neither class.
//
// Addresses only. A Graph object id (GUID), a path, or anything that is not a
// plain address is refused, so the list cannot be side-stepped by naming the
// same mailbox another way.
//
// Mail that a staff member FORWARDS INTO an allowed mailbox is unaffected: that
// person is a sender, not a mailbox the app opens.
//
// Every refusal is logged with the caller and kept in recentRefusals().
// tests/test_mailbox_guard.js locks the behaviour; scripts/check_mailbox_guard.js
// fails CI if any file builds a Graph /users/ URL without this module.
// ============================================================================

const GRAPH_ROOT = 'https://graph.microsoft.com/v1.0';
const ADDRESS_RE = /^[a-z0-9._%+'-]+@[a-z0-9.-]+\.[a-z]{2,}$/;

// The company archive mailboxes (a tenant journal / BCC rule copies business mail
// there). READ-ONLY by owner decision 2026-12-01 (clarified the same day).
const ARCHIVE_MAILBOXES = ['archive1emails@bedrocktx.com', 'archive2@bedrocktx.com'];
const READ_ONLY = new Set(ARCHIVE_MAILBOXES);

// The only Graph paths a read-only mailbox may be asked for, and only with GET.
const ID = '[A-Za-z0-9=_%+-]+';
const Q = '(\\?[^/]*)?';
const READ_PATHS = [
  new RegExp(`^/messages${Q}$`),                                       // list / search
  new RegExp(`^/messages/${ID}${Q}$`),                                  // one message
  new RegExp(`^/messages/${ID}/attachments${Q}$`),                      // its attachments (metadata)
  new RegExp(`^/messages/${ID}/attachments/${ID}(/\\$value)?${Q}$`),    // one attachment, or its bytes
  new RegExp(`^/mailFolders${Q}$`),                                    // folders
  new RegExp(`^/mailFolders/${ID}${Q}$`),
  new RegExp(`^/mailFolders/${ID}/(childFolders|messages)${Q}$`),
];

class MailboxNotAllowedError extends Error {
  constructor(mailbox, caller, reason) {
    super(`mailbox_not_allowed: ${caller || 'unknown caller'} may not access ${mailbox || '(none)'} (${reason}). `
      + (/read-only/.test(String(reason))
        ? 'The archive mailboxes are read-only: GET reads through lib/email/archive_reader.js only.'
        : 'Add it to GRAPH_ALLOWED_MAILBOXES only with the owner\'s authorization.'));
    this.name = 'MailboxNotAllowedError';
    this.code = 'mailbox_not_allowed';
    this.mailbox = mailbox;
    this.caller = caller;
    this.reason = reason;
  }
}

function canonical(mailbox) { return String(mailbox == null ? '' : mailbox).trim().toLowerCase(); }

function parseList(raw) {
  return String(raw || '').split(/[,;\s]+/).map(canonical).filter(Boolean);
}

// The default list, derived from the role constants so an env override of a role
// mailbox (CLAIRE_MAILBOX=...) carries over by itself. Read at call time.
// lib/email/mailboxes holds the constants (graph_send re-exports them), so a test
// that stubs graph_send cannot change the list.
function defaultAllowList(mb = require('./mailboxes')) {
  const out = new Set();
  for (const [k, v] of Object.entries(mb)) {
    if (/_MAILBOX$/.test(k) && typeof v === 'string' && v) out.add(canonical(v));
  }
  for (const m of mb.TEAM_INGEST_MAILBOXES || []) out.add(canonical(m));   // includes welcome@, the website intake
  out.add(canonical(process.env.BOARD_VOTE_INBOX || 'vote@bedrocktx.com'));
  out.delete('');
  return out;
}

// Full-access list. A read-only mailbox is never on it, whatever the setting says.
function allowList(env = process.env) {
  const configured = parseList(env.GRAPH_ALLOWED_MAILBOXES);
  const list = configured.length ? new Set(configured) : defaultAllowList();
  // The Drama Creek email test's Bedrock-owned homeowner mailboxes, only while the test is on and unexpired
  // (lib/demo/email_test): its replies are sent and its deliveries read through Graph. Never ingested.
  const test = require('../demo/email_test').emailTestConfig(env);
  if (test) for (const m of test.mailboxes) list.add(canonical(m));
  for (const m of READ_ONLY) list.delete(m);
  return list;
}

function source() { return canonical(process.env.GRAPH_ALLOWED_MAILBOXES) ? 'GRAPH_ALLOWED_MAILBOXES' : 'default'; }

// The first stack frame outside this file: who actually asked.
function callSite() {
  const lines = String(new Error().stack || '').split('\n').slice(1);
  const frame = lines.find((l) => !/[\\/]email[\\/]mailbox_guard\.js/.test(l));
  return frame ? frame.trim().replace(/^at\s+/, '') : 'unknown';
}

const REFUSALS = [];
const MAX_REFUSALS = 200;

function refuse(mailbox, caller, reason) {
  const entry = { at: new Date().toISOString(), mailbox: canonical(mailbox) || null, caller: caller || null, site: callSite(), reason, list: source() };
  REFUSALS.push(entry);
  if (REFUSALS.length > MAX_REFUSALS) REFUSALS.shift();
  console.warn('[mailbox_guard] REFUSED Graph mailbox access', JSON.stringify(entry));
  return new MailboxNotAllowedError(entry.mailbox, entry.caller || entry.site, reason);
}

function check(mailbox) {
  const m = canonical(mailbox);
  if (!m) return { ok: false, mailbox: m, reason: 'no mailbox named' };
  if (!ADDRESS_RE.test(m)) return { ok: false, mailbox: m, reason: 'not a plain mailbox address' };
  if (READ_ONLY.has(m)) return { ok: false, mailbox: m, reason: 'read-only mailbox: only GET reads through the archive reader' };
  if (!allowList().has(m)) return { ok: false, mailbox: m, reason: `not on the allow-list (${source()})` };
  return { ok: true, mailbox: m };
}

// Full access only. A read-only (archive) mailbox answers false here.
function isMailboxAllowed(mailbox) { return check(mailbox).ok; }

function isReadOnlyMailbox(mailbox) { return READ_ONLY.has(canonical(mailbox)); }

// Throws MailboxNotAllowedError (and logs) unless `mailbox` has full access. Returns
// the canonical address.
function assertMailboxAllowed(mailbox, caller) {
  const c = check(mailbox);
  if (!c.ok) throw refuse(mailbox, caller, c.reason);
  return c.mailbox;
}

// GRAPH_ROOT + /users/<mailbox><path>, only for a full-access mailbox.
function mailboxUrl(mailbox, caller, path = '') {
  const m = assertMailboxAllowed(mailbox, caller);
  return `${GRAPH_ROOT}/users/${encodeURIComponent(m)}${path || ''}`;
}

// users/<mailbox><path>: the `resource` of a Graph change-notification subscription.
// Uses the address as given (Graph compares it case-insensitively), after the check.
// A read-only mailbox is refused: no subscriptions on the archives.
function mailboxResource(mailbox, caller, path = '') {
  assertMailboxAllowed(mailbox, caller);
  return `users/${String(mailbox).trim()}${path || ''}`;
}

// GRAPH_ROOT + /users/<archive><path> for a READ of a read-only mailbox. Refuses any
// method but GET and any path that is not a read path (send, reply, forward, move,
// copy, update, flag, categories, delete, subscriptions, calendar, settings ...).
// Only lib/email/archive_reader.js may call this (enforced by the CI check).
function readOnlyUrl(mailbox, caller, method, path = '') {
  const m = canonical(mailbox);
  if (!READ_ONLY.has(m)) throw refuse(mailbox, caller, 'not a read-only mailbox');
  const verb = String(method || '').toUpperCase();
  if (verb !== 'GET') throw refuse(mailbox, caller, `read-only mailbox: ${verb || '(no method)'} refused`);
  const p = String(path || '');
  if (!READ_PATHS.some((re) => re.test(p))) throw refuse(mailbox, caller, `read-only mailbox: path refused (${p.split('?')[0] || '/'})`);
  return `${GRAPH_ROOT}/users/${encodeURIComponent(m)}${p}`;
}

function recentRefusals() { return REFUSALS.slice(); }
function _resetRefusals() { REFUSALS.length = 0; }

module.exports = {
  GRAPH_ROOT, ARCHIVE_MAILBOXES, MailboxNotAllowedError,
  mailboxUrl, mailboxResource, assertMailboxAllowed, isMailboxAllowed, isReadOnlyMailbox, readOnlyUrl,
  allowList, defaultAllowList, recentRefusals, _resetRefusals,
};
