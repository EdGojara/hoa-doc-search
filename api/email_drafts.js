// ============================================================================
// api/email_drafts.js  (Ed 2026-07-22)
// ----------------------------------------------------------------------------
// The DRAFT QUEUE surface. Homeowner-facing outbound mail (persona replies, ACC
// acknowledgments, decision letters) is queued here as status='draft' instead
// of sending. Ed reviews, edits the plain body if he wants, and clicks Send —
// POST /:id/send is the ONLY endpoint that calls Graph. Nothing leaves without
// that click.
//
// On send, a persona wrapper (Annie's branded signature + inline logo) is
// re-rendered from the edited plain body, and any stored file attachments are
// pulled from the documents bucket and base64-encoded for Graph.
// ============================================================================
const express = require('express');
const { createClient } = require('@supabase/supabase-js');
const graphSend = require('../lib/email/graph_send');
const ReplyGuard = require('../lib/email/reply_guard');
const { getActingUser } = require('./_acting_user');
const { buildAnnieEmail } = require('../lib/email/annie_signature');
const { buildClaireEmail } = require('../lib/email/claire_signature');
const { buildEmmaEmail } = require('../lib/email/emma_signature');
const { buildMirandaEmail } = require('../lib/email/miranda_signature');
const { buildKatEmail } = require('../lib/email/kat_signature');
const { buildAmandaEmail } = require('../lib/email/amanda_signature');
const { buildReeseEmail } = require('../lib/email/reese_signature');
const { buildPaigeEmail } = require('../lib/email/paige_signature');
const { buildTessaEmail } = require('../lib/email/tessa_signature');

const router = express.Router();
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

function safe(err) { return require('./_safe_error').safeErrorMessage ? require('./_safe_error').safeErrorMessage(err) : 'Something went wrong'; }
function _isMissingTable(err) {
  const m = `${err && err.message || ''} ${err && err.code || ''}`;
  return /could not find|does not exist|42P01|42703|PGRST20[45]|schema cache/i.test(m);
}

// persona -> { mailbox, build(bodyText, communityName) -> {html, attachments} }
// Every AI team member who can send a homeowner-facing reply. Changing a draft's
// persona changes both the FROM mailbox and the branded signature applied at
// send. (Ed 2026-07-23: "I want an AI team member to send it ... adjust who sends.")
const PERSONA = {
  claire:  { mailbox: graphSend.CLAIRE_MAILBOX,  build: buildClaireEmail,   label: 'Claire (front office)' },
  annie:   { mailbox: graphSend.ANNIE_MAILBOX,   build: buildAnnieEmail,    label: 'Annie Reeves (architectural / ACC)' },
  emma:    { mailbox: graphSend.EMMA_MAILBOX,    build: buildEmmaEmail,     label: 'Emma Brooks (accounts payable)' },
  miranda: { mailbox: graphSend.MIRANDA_MAILBOX, build: buildMirandaEmail,  label: 'Miranda Pierce (compliance / DRV)' },
  kat:     { mailbox: graphSend.KAT_MAILBOX,     build: buildKatEmail,      label: 'Kat Reed (accounting manager)' },
  amanda:  { mailbox: graphSend.AMANDA_MAILBOX,  build: buildAmandaEmail,   label: 'Amanda Albright (senior community manager)' },
  reese:   { mailbox: graphSend.REESE_MAILBOX,   build: buildReeseEmail,    label: 'Reese Calloway (resale / closings)' },
  paige:   { mailbox: graphSend.PAIGE_MAILBOX,   build: buildPaigeEmail,    label: 'Paige Chandler (board operations)' },
  tessa:   { mailbox: graphSend.TESSA_MAILBOX,   build: buildTessaEmail,    label: 'Tessa McCall (executive assistant)' },
  // Maggie (Business Development): roster-driven signature, sends from maggie@.
  maggie:  { mailbox: graphSend.MAGGIE_MAILBOX,  build: (body, comm, q) => require('../lib/email/persona_signature').buildPersonaEmail('maggie', body, comm, q), label: 'Maggie Sullivan (business development)' },
};
function personaMailbox(p, fallback) {
  return (PERSONA[p] && PERSONA[p].mailbox) || fallback || graphSend.CLAIRE_MAILBOX;
}
// Every draft a screen shows carries the fingerprint of exactly what is on screen;
// Send must echo it back (lib/email/reply_guard.js packageHash).
const withPackage = (d) => (d ? { ...d, package_sha256: ReplyGuard.packageHash(d) } : d);
const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const fmtWhen = (d) => { try { return new Date(d).toLocaleString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); } catch (_) { return String(d || ''); } }

// GET /api/email-drafts?status=draft&community_id=...
router.get('/', async (req, res) => {
  try {
    let q = supabase.from('outbound_email_drafts')
      .select('id, community_id, community_name, persona, to_email, to_name, cc, subject, body_text, body_html, attachments, source_email_ref, draft_kind, related_type, related_id, draft_reason, status, created_at, sent_at, send_error')
      .order('created_at', { ascending: false }).limit(500);
    const status = (req.query.status || 'draft').toString();
    if (status !== 'all') q = q.eq('status', status);
    if (req.query.community_id) q = q.eq('community_id', req.query.community_id);
    // Per-teammate outbox: each AI team member sees only their own drafts, sent
    // from their own surface, instead of everyone digging the shared queue.
    // (Ed 2026-09-03.)
    if (req.query.persona) q = q.eq('persona', req.query.persona.toString());
    const { data, error } = await q;
    if (error) {
      if (_isMissingTable(error)) return res.json({ drafts: [], migration_pending: true });
      throw error;
    }
    res.json({ drafts: (data || []).map(withPackage) });
  } catch (err) {
    console.error('[email_drafts] list failed:', err.message);
    res.status(500).json({ error: safe(err) });
  }
});

// GET /api/email-drafts/personas — the AI team members that can send a draft.
router.get('/personas', (req, res) => {
  res.json({ personas: Object.keys(PERSONA).map((id) => ({ id, label: PERSONA[id].label, mailbox: PERSONA[id].mailbox })) });
});

// GET /api/email-drafts/counts?status=draft — per-persona draft counts for the
// team outbox hub. Cheap grouping done in JS over the id+persona projection.
router.get('/counts', async (req, res) => {
  try {
    const status = (req.query.status || 'draft').toString();
    let q = supabase.from('outbound_email_drafts').select('persona, status').limit(5000);
    if (status !== 'all') q = q.eq('status', status);
    const { data, error } = await q;
    if (error) { if (_isMissingTable(error)) return res.json({ counts: {}, migration_pending: true }); throw error; }
    const counts = {};
    for (const r of data || []) { const p = r.persona || 'unassigned'; counts[p] = (counts[p] || 0) + 1; }
    res.json({ counts });
  } catch (err) {
    console.error('[email_drafts] counts failed:', err.message);
    res.status(500).json({ error: safe(err) });
  }
});

// GET /api/email-drafts/:id
router.get('/:id', async (req, res) => {
  try {
    const { data, error } = await supabase.from('outbound_email_drafts').select('*').eq('id', req.params.id).maybeSingle();
    if (error) { if (_isMissingTable(error)) return res.status(404).json({ error: 'not_found' }); throw error; }
    if (!data) return res.status(404).json({ error: 'not_found' });
    res.json({ draft: withPackage(data) });
  } catch (err) {
    console.error('[email_drafts] get failed:', err.message);
    res.status(500).json({ error: safe(err) });
  }
});

// GET /api/email-drafts/:id/attachments/:index — the exact bytes that Send will attach,
// so the person can open the document before approving. The stored checksum must
// match the bytes; a mismatch is refused, never served as if it were the approved file.
router.get('/:id/attachments/:index', async (req, res) => {
  try {
    const { data: d, error } = await supabase.from('outbound_email_drafts').select('id, attachments').eq('id', req.params.id).maybeSingle();
    if (error) throw error;
    const list = (d && Array.isArray(d.attachments) ? d.attachments : []).filter((a) => a && a.storage_path);
    const a = list[Number(req.params.index)];
    if (!a) return res.status(404).json({ error: 'attachment_not_found' });
    const { data: blob, error: dErr } = await supabase.storage.from(a.bucket || 'documents').download(a.storage_path);
    if (dErr || !blob) return res.status(502).json({ error: 'attachment_unavailable', message: 'The attached file could not be loaded from storage.' });
    const buf = Buffer.from(await blob.arrayBuffer());
    const got = ReplyGuard.sha256(buf);
    if (a.sha256 && got !== a.sha256) return res.status(409).json({ error: 'attachment_changed', message: 'The stored file no longer matches the attached version.', expected: a.sha256, got });
    const name = String(a.name || 'attachment').replace(/[^\w .()-]/g, '_');
    res.set({ 'Content-Type': a.mime || 'application/octet-stream', 'Content-Disposition': `${req.query.download ? 'attachment' : 'inline'}; filename="${name}"`, 'X-Attachment-SHA256': got, 'Cache-Control': 'no-store' });
    res.send(buf);
  } catch (err) {
    console.error('[email_drafts] attachment open failed:', err.message);
    res.status(500).json({ error: safe(err) });
  }
});

// PUT /api/email-drafts/:id  — edit to/subject/body/cc before sending.
router.put('/:id', async (req, res) => {
  try {
    const patch = {};
    for (const f of ['to_email', 'to_name', 'cc', 'subject', 'body_text', 'body_html', 'persona']) {
      if (req.body[f] !== undefined) patch[f] = req.body[f];
    }
    if (patch.persona !== undefined && patch.persona !== null && !PERSONA[patch.persona]) {
      return res.status(400).json({ error: 'unknown sender' });
    }
    if (!Object.keys(patch).length) return res.status(400).json({ error: 'no_fields' });
    const { data, error } = await supabase.from('outbound_email_drafts')
      .update(patch).eq('id', req.params.id).eq('status', 'draft').select('*').maybeSingle();
    if (error) throw error;
    if (!data) return res.status(409).json({ error: 'not_editable' }); // already sent/discarded
    // The edited draft is what the person now approves: hand back its new fingerprint.
    res.json({ ok: true, package_sha256: ReplyGuard.packageHash(data) });
  } catch (err) {
    console.error('[email_drafts] edit failed:', err.message);
    res.status(500).json({ error: safe(err) });
  }
});

// POST /api/email-drafts/:id/send  — approve + actually send. The gate.
// Record a sent draft on the homeowner timeline (email_messages) so it shows on
// the 360. The Draft Queue is a SEND PATH and every send path must log a
// RESOLVED outbound, or the customer email is invisible on the 360. (Ed
// 2026-07-28: Claire's fee-waiver email to Carlos, sent from here, never
// appeared — same class as the ACC finalize email.) Resolution order: inherit
// from the inbound this answers (source_email_ref → same thread's contact +
// conversation), else resolve the recipient address to a contact + property.
// Best-effort: the mail already went out, so a logging miss never fails the
// send — but it warns loudly.
async function logSentDraftToTimeline(d, from, subject) {
  try {
    let contactId = null, propertyId = null, communityId = d.community_id || null, conversationId = null;
    if (d.source_email_ref) {
      // Resilient thread lookup: a bad/non-uuid ref must NOT abort logging — fall
      // through to recipient resolution. id.eq only when the ref is a real uuid
      // (an id.eq on a non-uuid errors and would skip the whole log).
      try {
        const ref = String(d.source_email_ref);
        const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ref);
        const ors = [`internet_message_id.eq.${ref}`, `graph_id.eq.${ref}`];
        if (isUuid) ors.unshift(`id.eq.${ref}`);
        const { data: src } = await supabase.from('email_messages')
          .select('resolved_contact_id, resolved_property_id, community_id, conversation_id')
          .or(ors.join(',')).limit(1).maybeSingle();
        if (src) {
          contactId = src.resolved_contact_id || null;
          propertyId = src.resolved_property_id || null;
          communityId = communityId || src.community_id || null;
          conversationId = src.conversation_id || null;
        }
      } catch (e) { console.warn('[email_drafts] source thread lookup skipped:', e.message); }
    }
    if (!contactId && d.to_email) {
      const { resolveContact } = require('../lib/entity_resolution');
      const c = await resolveContact(supabase, { email: d.to_email, name: d.to_name, communityId }).catch(() => null);
      if (c && c.id && !c.ambiguous) {
        contactId = c.id;
        const { data: own } = await supabase.from('property_ownerships')
          .select('property_id, properties:property_id(community_id)').eq('contact_id', c.id).is('end_date', null).limit(1).maybeSingle();
        if (own) { propertyId = own.property_id; communityId = communityId || (own.properties && own.properties.community_id); }
      }
    }
    const nm = String((PERSONA[d.persona] && PERSONA[d.persona].label) || '').split(' (')[0].trim();
    const cc = String(d.cc || '').split(',').map((s) => s.trim()).filter(Boolean);
    const { error } = await supabase.from('email_messages').insert({
      mailbox: from, direction: 'outbound', sender_email: from,
      sender_name: nm ? `${nm} (Bedrock AI)` : 'Bedrock', persona: d.persona || null,
      recipients: [d.to_email, ...cc].filter(Boolean),
      subject, body_preview: (d.body_text || '').slice(0, 400), body_full: d.body_text || null,
      classification: 'outbound_reply', classification_confidence: 'high',
      resolved_contact_id: contactId, resolved_property_id: propertyId,
      community_id: communityId, conversation_id: conversationId,
      triage_status: 'handled', record_ownership: 'association_record',
      reviewed_at: new Date().toISOString(), sent_at: new Date().toISOString(), received_at: new Date().toISOString(),
    });
    if (error) console.warn('[email_drafts] timeline log failed:', error.message);
    return { logged: !error, resolved: !!contactId };
  } catch (e) { console.warn('[email_drafts] timeline log skipped:', e.message); return { logged: false, resolved: false }; }
}

router.post('/:id/send', (req, res) => sendHandler(req, res));
// OWNER AUTHORIZATION SERVICE, ARC/ACC (lib/authorization/arc_acc): a message the owner authorized
// in a package is sent through this same handler (every check, the delivery window), with the
// owner as approver as recorded by the verified reply. Set only in-process.
require('../lib/authorization/arc_acc').registerExecutor('draft', {
  async send(id, approver, packageSha) {
    const out = { status: 200, json: null };
    const res = { status(c) { out.status = c; return this; }, json(j) { out.json = j; return this; } };
    await sendHandler({ params: { id }, _approver: approver, body: { approved_package_sha256: packageSha } }, res);
    return out;
  },
  rearm: () => rearmScheduled(),
});
async function sendHandler(req, res) {
  try {
    // The approver is the signed-in person, verified from the session token,
    // never a name the browser supplies (Ed 2026-10-20: two of his approvals
    // were recorded as "staff" because the screen sent no name). No session,
    // no send.
    // A scheduled release (lib/email/delivery_window) carries the approver recorded
    // when the person approved it; it is set only in-process, never from HTTP.
    const approver = req._approver || await getActingUser(req);
    if (!approver || approver.is_active === false || !approver.email) return res.status(401).json({ error: 'not_authenticated', message: 'Sign in to approve and send. Nothing was sent.' });
    const approvedBy = String(approver.email).toLowerCase();
    const { data: d, error } = await supabase.from('outbound_email_drafts').select('*').eq('id', req.params.id).maybeSingle();
    if (error) throw error;
    if (!d) return res.status(404).json({ error: 'not_found' });
    // Amanda's automatic-reply RECEIPTS live in this table (migration 490) but are not drafts
    // to send: the receipt state machine owns that send, and a person replies from
    // Communications, where the receipt guard checks her Sent Items first. (Issue #29.)
    if (d.draft_kind === 'amanda_auto_reply') return res.status(409).json({ error: 'amanda_auto_reply_receipt', message: 'This is Amanda\'s automatic-reply record, not a draft. Reply from Communications, which checks whether Amanda already sent it.' });
    if (d.status === 'sent') return res.status(409).json({ error: 'already_sent' });
    if (d.status === 'discarded') return res.status(409).json({ error: 'discarded' });
    // Part of an owner authorization package (lib/authorization/arc_acc): it goes only when the owner
    // authorizes the package, through the package, never by a separate Send here.
    if (d.policy && d.policy.awaiting_owner_authorization && !(approver.via && approver.via.channel === 'owner_authorization' && d.policy.owner_authorization)) {
      return res.status(409).json({ error: 'awaiting_owner_authorization', message: 'This message is part of an authorization package waiting for Ed. It is sent when he authorizes the package. Nothing was sent.' });
    }
    // An agent's desk approves only its own agent's drafts (Ed 2026-10-22): a draft opened on
    // Kat's desk can never be approved as Maggie's, and the reverse.
    const deskPersona = req.body && req.body.desk_persona ? String(req.body.desk_persona).toLowerCase() : null;
    if (deskPersona && deskPersona !== String(d.persona || '').toLowerCase()) return res.status(409).json({ error: 'wrong_desk', message: `This draft belongs to ${d.persona}'s desk, not ${deskPersona}'s. Nothing was sent.` });
    if (!graphSend.isConfigured()) return res.status(400).json({ error: 'email not connected (Graph credentials missing)' });

    // Send exactly what the person reviewed: the screen echoes the fingerprint of the
    // draft it showed (sender, recipients, subject, body, attachment versions). Any
    // change since then is refused; the person reopens it and reviews again.
    const approved = String((req.body && req.body.approved_package_sha256) || '').trim();
    const currentPackage = ReplyGuard.packageHash(d);
    if (!approved) return res.status(409).json({ error: 'approval_package_required', message: 'This send did not say which version was reviewed. Reopen the draft and send it from the review screen. Nothing was sent.' });
    if (approved !== currentPackage) return res.status(409).json({ error: 'stale_approval', message: 'This draft changed after it was reviewed (recipients, subject, body or attachments). Reopen it and review the current version. Nothing was sent.' });

    // One reply per inbound email across both send paths (Communications and here).
    const inboundId = ReplyGuard.inboundOf(d);
    const guardKey = ReplyGuard.replyKey({ inboundId, draftId: d.id });
    const retryAfterUncertain = !!(req.body && req.body.confirm_after_uncertain === true);
    try {
      const blocked = ReplyGuard.blockedBy(await ReplyGuard.existingClaim(supabase, guardKey), { retryAfterUncertain });
      if (blocked) return res.status(blocked.status).json({ error: blocked.error, message: blocked.message, needs_confirmation: blocked.needs_confirmation || undefined });
    } catch (e) {
      if (e.code === 'send_guard_not_installed') return res.status(503).json({ error: 'send_guard_not_installed', message: 'Sending is paused until the send-safety guard is installed (migration 539). Nothing was sent.' });
      throw e;
    }

    // THE SHARED COMMUNICATION WINDOW (Ed 2026-11-26, lib/email/delivery_window).
    // The work is done and approved now; delivery waits a short window (2 minutes
    // by default) so a newer message from the recipient, or a newer reply from us
    // on the same thread, is accounted for instead of crossing in the mail. Urgent
    // and time-sensitive mail, an explicit "send now", and workflows with their
    // own window are not delayed. The release re-enters this handler and runs every
    // check above again.
    if (!req._deliveryRelease) {
      const DW = require('../lib/email/delivery_window');
      const waitMs = DW.windowFor(d, { sendNow: !!(req.body && req.body.send_now === true) });
      if (waitMs > 0) {
        const approvedAt = new Date().toISOString();
        const sendAt = new Date(Date.now() + waitMs).toISOString();
        const sched = { send_at: sendAt, approved_at: approvedAt, approved_by: approvedBy, approver_name: approver.full_name || null, approver_user_id: approver.id || null, approver_via: approver.via || null,
          package_sha256: currentPackage, confirm_after_uncertain: retryAfterUncertain, confirm_after_amanda: !!(req.body && req.body.confirm_after_amanda === true), desk_persona: deskPersona };
        const { error: sErr } = await supabase.from('outbound_email_drafts').update({ policy: { ...(d.policy || {}), scheduled_send: sched, delivery_hold: null }, send_error: null }).eq('id', d.id).eq('status', 'draft');
        if (sErr) throw sErr;
        DW.arm(d.id, sendAt, releaseScheduled);
        const at = new Date(sendAt).toLocaleTimeString('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit' });
        return res.status(202).json({ ok: true, scheduled: true, send_at: sendAt, to: d.to_email, window_seconds: Math.round(waitMs / 1000),
          message: `Approved. It goes out at ${at} Central, unless the recipient writes again first (then it is held for you with the reason).` });
      }
    }

    // Re-render the branded wrapper from the (possibly edited) plain body, so
    // what Ed edits is what goes out — signature + logo applied at send.
    const p = PERSONA[d.persona];
    let html = d.body_html || null;
    let personaAttachments = [];
    if (p && p.build && d.body_text) {
      const built = p.build(d.body_text, d.community_name);
      html = built.html; personaAttachments = built.attachments || [];
    } else if (!html && d.body_text) {
      // Build real paragraphs. white-space:pre-wrap gets collapsed by Outlook
      // into one blob (Ed 2026-08-25), so emit explicit <p> per blank-line block
      // and <br> per line instead.
      const esc0 = (t) => String(t).replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));
      const paras = d.body_text.replace(/\r\n/g, '\n').split(/\n{2,}/)
        .map((para) => `<p style="margin:0 0 12px;">${esc0(para).replace(/\n/g, '<br>')}</p>`).join('');
      html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.55;color:#1f2430;">${paras}</div>`;
    }

    // Pull any stored file attachments. Default bucket is 'documents'; an
    // attachment may name its own bucket (e.g. a violation letter lives in
    // 'violation-letters'), so honor a.bucket when set. (Ed 2026-08-01.)
    // Fail closed: every attachment the person approved must load and match the
    // version reviewed (stored sha256 / size), or nothing is sent. (Ed 2026-10-20.)
    const fileAttachments = [];
    for (const a of Array.isArray(d.attachments) ? d.attachments : []) {
      if (!a || !a.storage_path) continue;
      let buf = null;
      try {
        const { data: blob, error: dErr } = await supabase.storage.from(a.bucket || 'documents').download(a.storage_path);
        if (!dErr && blob) buf = Buffer.from(await blob.arrayBuffer());
        else console.error('[email_drafts] attachment download failed:', a.storage_path, dErr && dErr.message);
      } catch (e) { console.error('[email_drafts] attachment error:', a.storage_path, e.message); }
      if (!buf) {
        const why = `not sent: the attachment "${a.name || a.storage_path}" could not be loaded`;
        await supabase.from('outbound_email_drafts').update({ send_error: why }).eq('id', d.id);
        return res.status(502).json({ error: 'attachment_unavailable', message: `The attachment "${a.name || 'file'}" could not be loaded, so nothing was sent.` });
      }
      if ((a.sha256 && ReplyGuard.sha256(buf) !== a.sha256) || (a.size != null && Number(a.size) !== buf.length)) {
        const why = `not sent: the attachment "${a.name || a.storage_path}" no longer matches the reviewed version`;
        await supabase.from('outbound_email_drafts').update({ send_error: why }).eq('id', d.id);
        return res.status(409).json({ error: 'attachment_changed', message: `The attachment "${a.name || 'file'}" no longer matches the version that was reviewed, so nothing was sent.` });
      }
      fileAttachments.push({ '@odata.type': '#microsoft.graph.fileAttachment', name: a.name || 'attachment', contentType: a.mime || 'application/octet-stream', contentBytes: buf.toString('base64') });
    }

    const from = personaMailbox(d.persona, d.from_mailbox);
    const subject = d.subject || '(no subject)';

    // Amanda reply drafts (draft_kind 'amanda_reply', staged on her desk against an
    // inbound email_messages row). Same reply rules as Communications' send:
    //   * her double-send guard against the automatic reply runs first;
    //   * the inbound lives in her mailbox, so it goes as a REAL threaded reply
    //     (Graph createReply carries the actual quoted history + threading headers);
    //     otherwise a fresh message with the quoted original inline;
    //   * on success the inbound is marked handled.
    // (Ed 2026-10-06, Amanda inbox.)
    let replyTo = null;
    if (['amanda_reply', 'agent_reply'].includes(d.draft_kind) && d.source_email_ref) {
      const { data: src, error: srcErr } = await supabase.from('email_messages')
        .select('id, mailbox, graph_id, internet_message_id, sender_name, sender_email, subject, body_full, body_preview, received_at, recipients, community:community_id(name)')
        .eq('id', d.source_email_ref).maybeSingle();
      if (srcErr) throw srcErr;
      if (!src) {
        await supabase.from('outbound_email_drafts').update({ send_error: 'The email this replies to is no longer on file.' }).eq('id', d.id);
        return res.status(409).json({ error: 'source_email_missing' });
      }
      replyTo = src;
      if (d.persona === 'amanda' && src.internet_message_id) {
        const autoReply = require('../lib/amanda/auto_reply').getAutoReply();
        let rcpt = null;
        try { rcpt = await autoReply.receiptFor(src.internet_message_id); }
        catch (e) { return res.status(503).json({ error: 'Could not check whether Amanda already replied. Nothing was sent; try again in a moment.' }); }
        const guard = await require('../lib/amanda/auto_reply').humanSendGuard(rcpt, {
          confirmed: !!(req.body && req.body.confirm_after_amanda === true),
          verifyNow: (r) => autoReply.verifyNow(r),
          releaseToHuman: (r) => autoReply.releaseToHuman(r),
        });
        if (!guard.allow) {
          await supabase.from('outbound_email_drafts').update({ send_error: `blocked: ${guard.message || guard.error || 'Amanda\u2019s automatic reply is in progress for this email'}` }).eq('id', d.id);
          return res.status(guard.status || 409).json({ error: guard.error, message: guard.message, blocked: true });
        }
      }
    }
    const threaded = !!(replyTo && replyTo.graph_id && graphSend.sameMailbox(replyTo.mailbox, from));
    if (replyTo && !threaded && p && p.build && d.body_text) {
      // Fresh-message fallback: carry the quoted original inline (Graph only adds it on a threaded reply).
      const { quotedOriginal } = require('../lib/email/quote_original');
      const q = quotedOriginal({ fromName: replyTo.sender_name, fromEmail: replyTo.sender_email, sentAt: replyTo.received_at, to: replyTo.recipients, subject: replyTo.subject, bodyText: replyTo.body_full || replyTo.body_preview });
      const built = p.build(d.body_text, d.community_name, q);
      html = built.html; personaAttachments = built.attachments || [];
    }
    // The atomic claim, right before Graph: a simultaneous or repeated Send for the same
    // reply (from here or from Communications) is refused, never sent twice.
    const claim = await ReplyGuard.claim(supabase, { inboundId, draftId: d.id, path: 'draft_queue', packageSha: currentPackage, actor: approvedBy, retryAfterUncertain });
    if (!claim.ok) return res.status(claim.status).json({ error: claim.error, message: claim.message, needs_confirmation: claim.needs_confirmation || undefined });
    let sent = null;
    try {
      // A threaded reply goes to exactly the recipients reviewed (never createReply's own pick).
      // The builder lot letters an owner-authorized reply carries name their applications, so the
      // transport guard checks them against the recorded decisions.
      const builderApplicationIds = ((d.policy && d.policy.owner_authorization && d.policy.owner_authorization.letter_responses) || []).map((l) => l.application_id).filter(Boolean);
      sent = threaded
        ? await graphSend.sendReplyAs({ from, sourceMailbox: replyTo.mailbox, sourceGraphId: replyTo.graph_id, to: d.to_email, cc: d.cc || undefined, html, attachments: [...personaAttachments, ...fileAttachments], communityId: d.community_id || null, builderApplicationIds })
        : await graphSend.sendAs({ from, to: d.to_email, cc: d.cc || undefined, subject, html, attachments: [...personaAttachments, ...fileAttachments], builderApplicationIds });
      // sendAs RETURNS (does not throw) when the outbound guard suppresses a send.
      // That used to fall through and mark the draft 'sent' although nothing left.
      // Keep it a draft with the reason, so it stays visible as blocked. (Ed 2026-10-06.)
      if (sent && sent.suppressed) {
        const why = `blocked: outbound guard suppressed this send (${sent.reason || 'no reason given'})`;
        await ReplyGuard.finish(supabase, { key: claim.key, token: claim.token, ok: false, err: why, uncertain: false });
        await supabase.from('outbound_email_drafts').update({ send_error: why }).eq('id', d.id);
        return res.status(409).json({ error: why, blocked: true });
      }
    } catch (e) {
      const uncertain = ReplyGuard.failureIsUncertain(e);
      await ReplyGuard.finish(supabase, { key: claim.key, token: claim.token, ok: false, err: e, uncertain });
      await supabase.from('outbound_email_drafts').update({ send_error: e.message }).eq('id', d.id);
      return res.status(502).json({ error: `send failed: ${e.userMessage || e.message}`, uncertain: uncertain || undefined });
    }
    await ReplyGuard.finish(supabase, { key: claim.key, token: claim.token, ok: true });
    const sentAt = new Date().toISOString();
    await supabase.from('outbound_email_drafts').update({
      status: 'sent', sent_at: sentAt, sent_from: from,
      approved_by: approvedBy, send_error: null, sent_internet_message_id: (sent && sent.internetMessageId) || null,
      // The approval record (Ed 2026-10-22): who approved, when, for which agent and mailbox, and
      // the message that went out. Never a generic "staff".
      policy: { ...(d.policy || {}), scheduled_send: null, approval: { approved_by: approvedBy, approved_by_name: approver.full_name || null, approver_user_id: approver.id || null, approved_at: sentAt, ...(approver.via ? { via: approver.via } : {}), agent: d.persona, mailbox: from, message_id: (sent && sent.internetMessageId) || null, in_thread: !!threaded } },
      record_ownership: 'association_record',
    }).eq('id', d.id);
    if (replyTo) {
      // The inbound is answered: mark it handled so Communications and Amanda's inbox agree.
      const { error: hErr } = await supabase.from('email_messages')
        .update({ triage_status: 'handled', reviewed_by: approvedBy, reviewed_at: new Date().toISOString() })
        .eq('id', replyTo.id);
      if (hErr) console.warn('[email_drafts] reply sent but inbound not marked handled:', hErr.message);
    }
    // A staff review only becomes MEMORY once the person actually received it.
    // staff_document_reviews rows are written at draft time with sent_at null;
    // stamping it here is what lets Amanda say "this came back" next month.
    // Without this the history filter would be permanently empty and she would
    // never remember anything. (Ed 2026-08-19.)
    if (d.persona === 'amanda' && d.to_email) {
      try {
        const { error: revErr } = await supabase.from('staff_document_reviews')
          .update({ sent_at: new Date().toISOString() })
          .eq('staff_email', String(d.to_email).toLowerCase())
          .is('sent_at', null);
        if (revErr) console.warn('[email_drafts] could not stamp review as sent:', revErr.message);
      } catch (e) { console.warn('[email_drafts] review stamp failed:', e.message); }
    }

    // A message the owner authorized in an ARC/ACC package (lib/authorization/arc_acc): stamp the
    // decisions it carried, record it on the ledger, and let Amanda verify the package.
    if (d.policy && d.policy.owner_authorization) {
      try { await require('../lib/authorization/arc_acc').afterDraftSent(supabase, d, { sent_at: sentAt, message_id: (sent && sent.internetMessageId) || null }); }
      catch (e) { console.error('[email_drafts] owner-authorized message sent; follow-through failed:', JSON.stringify({ draft: d.id, error: e.message })); }
    }
    // Log the sent email onto the homeowner's 360 (resolved). Best-effort.
    const timeline = await logSentDraftToTimeline(d, from, subject);
    res.json({ ok: true, sent_from: from, to: d.to_email, timeline, threaded_reply: threaded || undefined });
  } catch (err) {
    console.error('[email_drafts] send failed:', err.message);
    res.status(500).json({ error: safe(err) });
  }
}

// Release a scheduled send at the end of its window (lib/email/delivery_window).
// Held, never sent blindly, when the recipient or the thread wrote again, when a
// newer reply on the same thread was approved (this one is superseded), or when
// the draft changed after approval. Otherwise the normal send runs with every
// check, as the person who approved it.
async function releaseScheduled(id) {
  const DW = require('../lib/email/delivery_window');
  const { data: d, error } = await supabase.from('outbound_email_drafts').select('*').eq('id', id).maybeSingle();
  if (error) throw error;
  const sched = d && d.policy && d.policy.scheduled_send;
  if (!d || d.status !== 'draft' || !sched) return { skipped: 'nothing scheduled' };
  const hold = async (reason, extra = {}) => {
    const { error: hErr } = await supabase.from('outbound_email_drafts').update({ policy: { ...(d.policy || {}), scheduled_send: null, delivery_hold: { reason, at: new Date().toISOString(), ...extra } }, send_error: `held: ${reason}` }).eq('id', d.id).eq('status', 'draft');
    if (hErr) console.error(`[delivery_window] hold of ${d.id} not recorded: ${hErr.message}`);
    console.log(`[delivery_window] ${d.persona || 'draft'} ${d.id} held: ${reason}`);
    if (d.policy && d.policy.owner_authorization) { try { await require('../lib/authorization/arc_acc').afterDraftHeld(supabase, d, reason); } catch (e) { console.error(`[delivery_window] owner-authorized hold of ${d.id} not recorded: ${e.message}`); } }
    return { held: reason };
  };
  if (ReplyGuard.packageHash(d) !== sched.package_sha256) return hold('the draft changed after it was approved; review it again');
  // FORMER CLIENTS (Ed 2026-12-04, lib/community/lifecycle): a scheduled send for a community that has ended is
  // held unsent (the draft stays on file for staff), never released.
  if (d.community_id) {
    const lc = await require('../lib/community/lifecycle').canDo('correspondence', d.community_id);
    if (!lc.allowed) { console.warn(`[delivery_window] former client community_id=${d.community_id}: draft ${d.id} not released`); return hold(`community not under management: ${lc.reason}`); }
  }
  let conv = null;
  if (d.source_email_ref) {
    const { data: src } = await supabase.from('email_messages').select('conversation_id').eq('id', d.source_email_ref).maybeSingle();
    conv = (src && src.conversation_id) || null;
  }
  const newer = await DW.newerInbound(supabase, { to: d.to_email, conversationId: conv, since: sched.approved_at });
  if (newer) return hold(`${newer.sender_email || 'the recipient'} wrote again at ${new Date(newer.received_at).toLocaleTimeString('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit' })} ("${String(newer.subject || '').slice(0, 80)}"); answer both together`, { newer_message_id: newer.id });
  const sup = await DW.supersededBy(supabase, d);
  if (sup) {
    const { error: xErr } = await supabase.from('outbound_email_drafts').update({ status: 'discarded', policy: { ...(d.policy || {}), scheduled_send: null, superseded_by: sup.id }, send_error: 'superseded: a newer reply on the same thread was approved' }).eq('id', d.id).eq('status', 'draft');
    if (xErr) console.error(`[delivery_window] supersede of ${d.id} not recorded: ${xErr.message}`);
    if (d.policy && d.policy.owner_authorization) { try { await require('../lib/authorization/arc_acc').afterDraftHeld(supabase, d, 'a newer reply on the same thread was approved'); } catch (e) { console.error(`[delivery_window] owner-authorized supersede of ${d.id} not recorded: ${e.message}`); } }
    return { superseded_by: sup.id };
  }
  const out = { status: 200, json: null };
  const res = { status(c) { out.status = c; return this; }, json(j) { out.json = j; return this; } };
  await sendHandler({ params: { id }, _deliveryRelease: true,
    _approver: { email: sched.approved_by, full_name: sched.approver_name, id: sched.approver_user_id, is_active: true, ...(sched.approver_via ? { via: sched.approver_via } : {}) },
    body: { approved_package_sha256: sched.package_sha256, confirm_after_uncertain: sched.confirm_after_uncertain, confirm_after_amanda: sched.confirm_after_amanda, desk_persona: sched.desk_persona } }, res);
  if (out.status !== 200) return hold(`not sent: ${(out.json && (out.json.message || out.json.error)) || 'status ' + out.status}`);
  return { sent: true };
}

// Re-arm every pending scheduled send after a restart (one-shot timers; no polling).
async function rearmScheduled() {
  const DW = require('../lib/email/delivery_window');
  const list = await DW.pending(supabase);
  for (const d of list) DW.arm(d.id, d.policy.scheduled_send.send_at, releaseScheduled);
  if (list.length) console.log(`[delivery_window] re-armed ${list.length} scheduled send(s)`);
  return list.length;
}


// POST /api/email-drafts/:id/redraft — add comments and let the persona rewrite
// the message body. Returns the revised body for review; does NOT save or send.
router.post('/:id/redraft', async (req, res) => {
  try {
    const notes = String(req.body && req.body.notes || '').trim();
    const currentBody = String(req.body && req.body.body_text || '').trim();
    if (!notes) return res.status(400).json({ error: 'add a note describing what to change' });
    const { data: d, error } = await supabase.from('outbound_email_drafts').select('persona, community_name, to_name').eq('id', req.params.id).maybeSingle();
    if (error) throw error;
    if (!d) return res.status(404).json({ error: 'not_found' });
    const { revisePersonaDraft } = require('../lib/email/compose_draft');
    const out = await revisePersonaDraft({
      persona: d.persona, currentBody, notes,
      ctx: { recipientName: d.to_name, community: d.community_name },
    });
    if (out.degraded) return res.status(503).json({ error: 'the draft assistant is unavailable right now — edit the text directly' });
    res.json({ ok: true, body_text: out.body });
  } catch (err) {
    console.error('[email_drafts] redraft failed:', err.message);
    res.status(500).json({ error: safe(err) });
  }
});

// POST /api/email-drafts/:id/forward — loop a HUMAN teammate in to help. Sends
// the draft PLUS the homeowner's inbound thread to an internal @bedrocktx.com
// address. Internal only (never the homeowner); the click is the release.
router.post('/:id/forward', async (req, res) => {
  try {
    const to_email = String(req.body && req.body.to_email || '').trim();
    const to_name = String(req.body && req.body.to_name || '').trim();
    const note = String(req.body && req.body.note || '').trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to_email)) return res.status(400).json({ error: 'a teammate email is required' });
    // Privacy: only forward internally — homeowner correspondence must not leave
    // the company to an arbitrary outside address from here.
    if (!/@bedrocktx(ai)?\.com$/i.test(to_email)) return res.status(400).json({ error: 'forward is for the internal team only (@bedrocktx.com)' });

    const { data: d, error } = await supabase.from('outbound_email_drafts').select('*').eq('id', req.params.id).maybeSingle();
    if (error) throw error;
    if (!d) return res.status(404).json({ error: 'not_found' });
    if (!graphSend.isConfigured()) return res.status(400).json({ error: 'email not connected (Graph credentials missing)' });

    // The homeowner's inbound messages, oldest first — the chain the teammate
    // needs — AND their PHOTOS/attachments, so the teammate can actually see the
    // issue (a boundary photo, a site sketch), not just read about it. Photos
    // are re-fetched from Graph and attached to the forward. (Ed 2026-07-22 —
    // "how does a team member see the photos Andrea sent?")
    let chainHtml = '';
    const fwdAttachments = [];
    let attachTotal = 0, photosSkipped = 0;
    const MAX_ATTACH_BYTES = 22 * 1024 * 1024; // Graph message ceiling headroom
    try {
      const { data: msgs } = await supabase.from('email_messages')
        .select('subject, received_at, body_full, body_preview, sender_name, direction, has_attachments, graph_id, mailbox')
        .ilike('sender_email', d.to_email).eq('direction', 'inbound')
        .order('received_at', { ascending: true }).limit(12);
      if (msgs && msgs.length) {
        chainHtml = '<hr style="border:0;border-top:1px solid #e4e2db;margin:16px 0;"><p style="color:#6b7a8d;font-size:12px;margin:0 0 6px;">Homeowner\'s messages (for context):</p>' +
          msgs.map((m) => {
            const body = String(m.body_full || m.body_preview || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 1600);
            return `<div style="border-left:3px solid #e4e2db;padding-left:12px;margin:10px 0;"><b>${esc(m.subject || '(no subject)')}</b> <span style="color:#6b7a8d;font-size:12px;">${esc(fmtWhen(m.received_at))}</span><br><span style="white-space:pre-wrap;">${esc(body)}</span></div>`;
          }).join('');
        // Re-fetch attachments from every message that carried one. Best-effort:
        // a filed message whose Graph id went stale just gets skipped + noted.
        const { fetchAllAttachmentBuffers } = require('../lib/email/graph_attachments');
        for (const m of msgs) {
          if (!m.has_attachments || !m.graph_id || !m.mailbox) continue;
          try {
            const atts = await fetchAllAttachmentBuffers(m.mailbox, m.graph_id);
            for (const a of atts || []) {
              if (!a.buffer || !a.buffer.length) continue;
              if (attachTotal + a.buffer.length > MAX_ATTACH_BYTES) { photosSkipped++; continue; }
              attachTotal += a.buffer.length;
              fwdAttachments.push({ '@odata.type': '#microsoft.graph.fileAttachment', name: a.filename || 'attachment', contentType: a.contentType || 'application/octet-stream', contentBytes: a.buffer.toString('base64') });
            }
          } catch (e) { photosSkipped++; console.warn('[email_drafts] forward attach re-fetch failed:', e.message); }
        }
      }
    } catch (e) { console.warn('[email_drafts] forward chain load skipped:', e.message); }

    const attachNote = fwdAttachments.length
      ? `<p style="margin:0 0 12px;color:#2f6f4f;">📎 ${fwdAttachments.length} photo/attachment${fwdAttachments.length === 1 ? '' : 's'} the homeowner sent ${fwdAttachments.length === 1 ? 'is' : 'are'} attached below.${photosSkipped ? ` (${photosSkipped} could not be retrieved — open the original in Outlook.)` : ''}</p>`
      : (photosSkipped ? `<p style="margin:0 0 12px;color:#B7791F;">The homeowner sent attachments, but they couldn't be retrieved automatically — please open the original email in Outlook to view them.</p>` : '');

    const noteHtml = note ? `<p style="margin:0 0 12px;">${esc(note).replace(/\n/g, '<br>')}</p>` : '';
    const draftHtml = `<div style="background:#f7f5ef;border:1px solid #e4e2db;border-radius:8px;padding:12px 14px;margin:6px 0;">
      <p style="color:#6b7a8d;font-size:12px;margin:0 0 6px;">Draft prepared for ${esc(d.to_name || d.to_email)} &lt;${esc(d.to_email)}&gt; — <b>not yet sent</b>:</p>
      <p style="margin:0 0 6px;"><b>Subject:</b> ${esc(d.subject)}</p>
      <div style="white-space:pre-wrap;">${esc(d.body_text || '')}</div></div>`;
    const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.55;color:#1a2230;">
      ${noteHtml}
      <p style="margin:0 0 12px;">Can you take a look and help with this one? This did not go to the homeowner — reply here and we'll fold it into the response.</p>
      ${attachNote}${draftHtml}${chainHtml}
      <p style="color:#6b7a8d;font-size:12px;margin-top:14px;">Forwarded from the Bedrock Draft Queue.</p></div>`;

    const from = personaMailbox(d.persona, d.from_mailbox);
    const subject = `For your help: ${d.subject}`;
    try { await graphSend.sendAs({ from, to: to_email, subject, html, attachments: fwdAttachments.length ? fwdAttachments : undefined }); }
    catch (e) { return res.status(502).json({ error: `forward failed: ${e.message}` }); }
    res.json({ ok: true, forwarded_to: to_email, from, attachments: fwdAttachments.length });
  } catch (err) {
    console.error('[email_drafts] forward failed:', err.message);
    res.status(500).json({ error: safe(err) });
  }
});

// POST /api/email-drafts/:id/discard
router.post('/:id/discard', async (req, res) => {
  try {
    const { data, error } = await supabase.from('outbound_email_drafts')
      .update({ status: 'discarded' }).eq('id', req.params.id).eq('status', 'draft').select('id').maybeSingle();
    if (error) throw error;
    if (!data) return res.status(409).json({ error: 'not_discardable' });
    res.json({ ok: true });
  } catch (err) {
    console.error('[email_drafts] discard failed:', err.message);
    res.status(500).json({ error: safe(err) });
  }
});

module.exports = router;
module.exports.releaseScheduled = releaseScheduled;
module.exports.rearmScheduled = rearmScheduled;
