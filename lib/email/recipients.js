// ============================================================================
// lib/email/recipients.js  (Ed 2026-12-01: "They must have access to the complete
// authorized email thread, To and Cc recipients ...")
// ----------------------------------------------------------------------------
// Scar: Ed's 12/1 email to Amanda had Melody Hess (NewFirst) in To and Nancy
// Hoffmann (NewFirst) in Cc. Ingest kept only the To list (email_messages.recipients,
// addresses only), so Nancy was not on the row, nothing downstream could see that
// the message had external recipients, and it was routed as plain internal mail.
//
// The full header is now stored on ingest as extracted.recipients:
//   { to: [{ address, name }], cc: [...], bcc: [...], complete: true }
// (Bcc is only visible on mail the mailbox itself sent; for received mail it is
// empty.) email_messages.recipients keeps its existing shape (To addresses), so
// every existing reader is unchanged.
//
// ofRow(row) reads the stored header, falling back to the To-only column (marked
// complete: false) for rows ingested before this change.
// PURE except fetchFor (Graph read, used by the backfill).
// ============================================================================

const OWN_DOMAINS = ['bedrocktx.com', 'bedrocktxai.com'];
const norm = (a) => String(a || '').trim().toLowerCase();
const domainOf = (a) => norm(a).split('@')[1] || '';
/** PURE: is this one of Bedrock's own addresses? */
function isInternal(a) { const d = domainOf(a); return !!d && OWN_DOMAINS.includes(d); }

/** PURE: a directory display name as people say it: "Hess,Melody" / "Hoffmann, Nancy" -> "Melody Hess". */
function displayName(n) {
  const s = String(n || '').replace(/["']/g, '').trim();
  const m = s.match(/^([^,\s]+),\s*([^,\s]+)$/);
  return m ? `${m[2]} ${m[1]}` : s;
}

/** PURE: a Graph recipient list -> [{ address, name }] (lowercased, deduped). */
function list(v) {
  const out = []; const seen = new Set();
  for (const r of Array.isArray(v) ? v : []) {
    const e = (r && r.emailAddress) || r || {};
    const address = norm(typeof e === 'string' ? e : e.address);
    if (!address || !address.includes('@') || seen.has(address)) continue;
    seen.add(address); out.push({ address, name: (typeof e === 'object' && e.name && norm(e.name) !== address) ? displayName(e.name) : null });
  }
  return out;
}

/** PURE: the full header of a Graph message. */
function fromGraph(m) {
  return { to: list(m && m.toRecipients), cc: list(m && m.ccRecipients), bcc: list(m && m.bccRecipients), complete: true };
}

/** PURE: the stored header of an email_messages row (or the To-only fallback, complete: false). */
function ofRow(row) {
  const x = row && row.extracted && row.extracted.recipients;
  if (x && Array.isArray(x.to)) return { to: list(x.to), cc: list(x.cc), bcc: list(x.bcc), complete: x.complete !== false };
  if (row && row.recipients_full && Array.isArray(row.recipients_full.to)) return { to: list(row.recipients_full.to), cc: list(row.recipients_full.cc), bcc: list(row.recipients_full.bcc), complete: row.recipients_full.complete !== false };
  return { to: list((row && row.recipients) || []), cc: [], bcc: [], complete: false };
}

/** PURE: every address on the header plus the sender -> [{ address, name, role }]. */
function participants(row, rec = ofRow(row)) {
  const out = []; const seen = new Set();
  const push = (p, role) => { if (!p || !p.address || seen.has(p.address)) return; seen.add(p.address); out.push({ ...p, role }); };
  if (row && row.sender_email) push({ address: norm(row.sender_email), name: row.sender_name || null }, 'from');
  for (const p of rec.to) push(p, 'to');
  for (const p of rec.cc) push(p, 'cc');
  for (const p of rec.bcc) push(p, 'bcc');
  return out;
}

/** PURE: the external (non-Bedrock) addresses on the header (To + Cc), never the mailbox itself. */
function externals(rec, { mailbox = null } = {}) {
  const me = norm(mailbox);
  return [...rec.to, ...rec.cc].filter((p) => p.address !== me && !isInternal(p.address));
}

/** PURE: a one-line rendering for a prompt: "To: Melody Hess <mhess@x>; Cc: Nancy Hoffmann <...>". */
function headerLine(rec) {
  const fmt = (ps) => ps.map((p) => (p.name ? `${p.name} <${p.address}>` : p.address)).join(', ');
  return [rec.to.length ? `To: ${fmt(rec.to)}` : null, rec.cc.length ? `Cc: ${fmt(rec.cc)}` : null, rec.bcc.length ? `Bcc: ${fmt(rec.bcc)}` : null].filter(Boolean).join('; ') || 'To: (not recorded)';
}

/** Graph read of one message's header (the backfill). -> { to, cc, bcc, complete } */
async function fetchFor(mailbox, graphId, deps = {}) {
  // Only the teammate or shared mailbox the message lives in, through the mailbox guard (lib/email/mailbox_guard)
  // and the teammate read rule (lib/email/mailbox_access): never a personal, owner or archive mailbox.
  if (!require('./mailbox_access').canTeammateRead(deps.persona || null, mailbox)) throw new Error(`mailbox_not_readable_by_teammates: ${mailbox}`);
  const url = `${require('./mailbox_guard').mailboxUrl(mailbox, 'lib/email/recipients.js')}/messages/${encodeURIComponent(graphId)}?$select=toRecipients,ccRecipients,bccRecipients`;
  const gs = deps.graphSend || require('./graph_send');
  const token = await gs.getToken();
  const r = await (deps.fetch || fetch)(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok) throw new Error(`graph ${r.status}`);
  return fromGraph(await r.json());
}

module.exports = { OWN_DOMAINS, isInternal, domainOf, displayName, list, fromGraph, ofRow, participants, externals, headerLine, fetchFor };
