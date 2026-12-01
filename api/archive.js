// ============================================================================
// api/archive.js  (Ed 2026-12-01) - staff reading of the company archive.
// ----------------------------------------------------------------------------
// Historical business correspondence and attachments in the company archive
// mailboxes, READ-ONLY, for staff and the owner. Ed: "Restore read-only access to
// both company archive mailboxes, including historical correspondence and
// attachments." Every request goes through lib/email/archive_reader.js:
//   - a purpose from Ed's list is required (assignments, homeowner_issues,
//     vendor_commitments, board_instructions, outstanding_work, follow_ups);
//   - GET-only reads; nothing here sends, replies, forwards, moves or deletes;
//   - privileged and sensitive mail is screened out before anything is returned
//     (only a count per category comes back);
//   - every read is audited under the signed-in staff member.
// Staff-only (requireStaff, and the server's staff gate). Never the homeowner
// portal, never Claire's homeowner answers. Archive content is internal: do not
// quote or forward it to homeowners or outside parties.
// ============================================================================
const express = require('express');
const { createClient } = require('@supabase/supabase-js');
const { requireStaff } = require('./_require_admin');
const { safeErrorMessage } = require('./_safe_error');
const { createArchiveReader, PURPOSES } = require('../lib/email/archive_reader');
const { isReadOnlyMailbox } = require('../lib/email/mailbox_guard');

const router = express.Router();
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

function readerFor(req, res, staff, route) {
  const q = req.query || {};
  const mailbox = String(q.mailbox || '').trim().toLowerCase();
  if (!isReadOnlyMailbox(mailbox)) { res.status(400).json({ error: 'archive_mailbox_required', detail: 'Name one of the company archive mailboxes.' }); return null; }
  const purpose = String(q.purpose || '').trim();
  if (!PURPOSES.includes(purpose)) { res.status(400).json({ error: 'purpose_required', detail: `Say why you are reading: ${PURPOSES.join(', ')}.` }); return null; }
  return { mailbox, reader: createArchiveReader({ supabase, actor: { userId: staff.user.id, name: staff.full_name || staff.email || null }, job: `api/archive ${route}`, purpose }) };
}

const brief = (m) => ({ id: m.id, internet_message_id: m.internetMessageId || null, subject: m.subject || '', from: (m.from && m.from.emailAddress) || null,
  received_at: m.receivedDateTime || null, preview: String(m.bodyPreview || '').slice(0, 300), has_attachments: !!m.hasAttachments, archive_internal: true });

// GET /api/archive/search?mailbox=&purpose=&q=&top=
router.get('/search', async (req, res) => {
  const staff = await requireStaff(req, res); if (!staff) return;
  const r = readerFor(req, res, staff, 'GET /search'); if (!r) return;
  try {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) return res.status(400).json({ error: 'query_required' });
    const top = Math.min(Math.max(parseInt(req.query.top, 10) || 25, 1), 50);
    const out = await r.reader.list(r.mailbox, { search: q, top, max: top });
    res.json({ ok: true, internal_only: true, messages: out.messages.map(brief), screened_out: out.screen.excluded, screened_out_by_category: out.screen.by_category });
  } catch (err) { console.error('[archive] search failed:', err.message); res.status(err.code === 'audit_failed' ? 503 : 500).json({ error: safeErrorMessage(err) }); }
});

// GET /api/archive/message?mailbox=&purpose=&id=
router.get('/message', async (req, res) => {
  const staff = await requireStaff(req, res); if (!staff) return;
  const r = readerFor(req, res, staff, 'GET /message'); if (!r) return;
  try {
    const out = await r.reader.message(r.mailbox, String(req.query.id || ''));
    if (out.excluded) return res.status(403).json({ error: 'screened_out', categories: out.categories, detail: 'This message is in a privileged or sensitive category and is not shown.' });
    const m = out.message;
    res.json({ ok: true, internal_only: true, message: { ...brief(m), to: (m.toRecipients || []).map((x) => x.emailAddress), cc: (m.ccRecipients || []).map((x) => x.emailAddress),
      body: String((m.body && m.body.content) || m.bodyPreview || ''), attachment_names: m.attachmentNames || [] } });
  } catch (err) { console.error('[archive] message failed:', err.message); res.status(err.code === 'audit_failed' ? 503 : 500).json({ error: safeErrorMessage(err) }); }
});

// GET /api/archive/attachments?mailbox=&purpose=&id=
router.get('/attachments', async (req, res) => {
  const staff = await requireStaff(req, res); if (!staff) return;
  const r = readerFor(req, res, staff, 'GET /attachments'); if (!r) return;
  try {
    const out = await r.reader.attachments(r.mailbox, String(req.query.id || ''));
    if (out.excluded) return res.status(403).json({ error: 'screened_out' });
    res.json({ ok: true, internal_only: true, attachments: out.attachments });
  } catch (err) { console.error('[archive] attachments failed:', err.message); res.status(err.code === 'audit_failed' ? 503 : 500).json({ error: safeErrorMessage(err) }); }
});

// GET /api/archive/attachment?mailbox=&purpose=&id=&attachment_id=  (download)
router.get('/attachment', async (req, res) => {
  const staff = await requireStaff(req, res); if (!staff) return;
  const r = readerFor(req, res, staff, 'GET /attachment'); if (!r) return;
  try {
    const out = await r.reader.attachmentContent(r.mailbox, String(req.query.id || ''), String(req.query.attachment_id || ''));
    if (out.excluded) return res.status(403).json({ error: 'screened_out' });
    res.setHeader('Content-Type', out.contentType || 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${String(out.name || 'attachment').replace(/[^\w.\- ]/g, '_')}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(out.bytes);
  } catch (err) { console.error('[archive] attachment failed:', err.message); res.status(err.code === 'audit_failed' ? 503 : 500).json({ error: safeErrorMessage(err) }); }
});

module.exports = router;
