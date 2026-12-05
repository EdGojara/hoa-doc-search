// ============================================================================
// lib/email/graph_ingest.js  (Ed 2026-07-05) — pull Outlook mail into the 360
// ----------------------------------------------------------------------------
// Reads a mailbox via Microsoft Graph (application permissions) and files each
// message into email_messages through the triage pipeline (classify + resolve),
// so it shows on the Homeowner 360. Originally built for the archive journal
// mailbox (no longer read: owner decision 2026-12-01; lib/email/mailbox_guard refuses it), the
// journaling mailbox that holds ALL sent + received company mail (~65k msgs,
// 1yr+). That archive is a firehose (homeowner, vendor, internal, personal), so
// backfill runs with onlyLinked=true: a message is only KEPT if it resolves to a
// homeowner (contact or property). Vendor/internal/personal noise is skipped, so
// email_messages stays homeowner-correspondence, not 65k rows.
//
// Two modes:
//   backfill    ingestMailbox(mbx, { sinceISO: oneYearAgo, light:true, onlyLinked:true })
//   incremental ingestMailbox(mbx, { sinceISO: lastRun, light:false })  (current mail)
//
// Needs the Azure app (Mail.Read, scoped to include the mailbox) + GRAPH_* env.
// isConfigured() is false until then. `light` skips the AI classify (heuristic)
// to keep a 1-year backfill cheap; incremental/current mail gets full AI triage.
// ============================================================================
const { mailboxUrl } = require('./mailbox_guard');
const { getToken, isConfigured } = require('./graph_send');
const { htmlToText, fetchAttachmentBuffers, fetchAllAttachmentBuffers } = require('./graph_attachments');
const { persistDraftAttachments } = require('./draft_attachments');
const { classifyAndExtract, resolveEntities } = require('./triage');
const { draftReply } = require('./draft_reply');
const { createClient } = require('@supabase/supabase-js');
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

// Look up display names for a resolved draft ("Hey Janelle" / community voice).
async function resolveNames(contactId, communityId) {
  let contactName = null, communityName = null;
  if (contactId) { const { data } = await supabase.from('contacts').select('full_name').eq('id', contactId).maybeSingle(); contactName = data && data.full_name; }
  if (communityId) { const { data } = await supabase.from('communities').select('name').eq('id', communityId).maybeSingle(); communityName = data && data.name; }
  return { contactName, communityName };
}

function heuristic(email) {
  const s = ((email.subject || '') + ' ' + (email.body_preview || '')).toLowerCase();
  const from = (email.sender_email || '').toLowerCase();
  const isSpam = /loan offer|\bseo\b|improve your (online|website)|ready.to.buy|unsubscribe|bonus points/.test(s);
  const isVendorFin = /donotreply|no-?reply|billing|invoice|receipt|quickbooks|statement|past due/.test(from + ' ' + s);
  const isInternal = /@bedrocktx\.com$/.test(from) || /vantaca|zendesk|nextiva|opentable|anthropic/.test(from);
  const classification = isSpam ? 'spam' : isVendorFin ? 'vendor_financial' : isInternal ? 'internal' : 'other';
  return { classification, classification_confidence: 'low', is_spam: isSpam, priority: 'normal', summary: email.subject || '(email)', requested_action: '', community_hint: '', person_names: [], addresses: [], amounts: [], ticket_ref: '', vendor_name: '', _fallback: true };
}

function mapGraphMessage(m, mailbox) {
  const from = (m.from && m.from.emailAddress) || (m.sender && m.sender.emailAddress) || {};
  const toList = (m.toRecipients || []).map((r) => r.emailAddress && r.emailAddress.address).filter(Boolean);
  // Direction is relative to THIS mailbox: outbound only if the mailbox itself
  // sent it; everything else received here is inbound — including mail from
  // other bedrocktx.com staff (a staffer emailing claire@ is an inbound message
  // to Claire, and must stay eligible for a draft). The old "any @bedrocktx.com
  // = outbound" rule mis-tagged those and suppressed their drafts.
  const fromAddr = (from.address || '').toLowerCase();
  const direction = fromAddr === String(mailbox).toLowerCase() ? 'outbound' : 'inbound';
  return {
    mailbox,
    graph_id: m.id || null,
    internet_message_id: m.internetMessageId || null,
    conversation_id: m.conversationId || null,
    direction,
    sender_email: from.address || null,
    sender_name: from.name || null,
    recipients: toList,
    // The full header (To, Cc, Bcc where visible), stored as extracted.recipients (Ed 2026-12-01: Nancy's Cc was
    // dropped and an internal email with external recipients was routed on the sender alone). lib/email/recipients.
    recipients_full: require('./recipients').fromGraph(m),
    subject: m.subject || null,
    body_preview: (m.bodyPreview || '').slice(0, 2000),
    // Full body as readable text so Claire drafts on the WHOLE message, not just
    // the ~255-char preview. Was previously never stored (body not requested).
    body_full: ((m.body && m.body.contentType === 'html' ? htmlToText(m.body.content) : (m.body && m.body.content) || m.bodyPreview || '') || '').slice(0, 40000) || null,
    received_at: m.receivedDateTime || null,
    sent_at: m.sentDateTime || null,
    has_attachments: !!m.hasAttachments,
    // Decided on the RAW HTML (Ed 2026-12-01): body_full is converted text, where the <img src="cid:"> tags are gone.
    has_inline_images: !!(m.body && m.body.contentType === 'html' && require('./graph_attachments').htmlHasInlineImage(m.body.content)),
  };
}

// Ingest one mailbox since a date. Returns { scanned, kept, skipped, linked }.
// Single flight per mailbox (Issue #29 W1). Every caller (Pull inbox, the scheduler, the
// Amanda wake timer) goes through here, so two runs can never ingest the same mailbox at once
// and both pass the already-processed check (duplicate classify/draft calls and side effects).
// A caller that would rather not wait (the wake timer) passes skipIfBusy.
const _mailboxRuns = new Map(); // lowercased mailbox -> promise of the run in flight / queued
// A push test is Ed's own email with this exact subject prefix; anything else is ordinary mail.
const PUSH_TEST_PREFIX = '[TrustEd push test]';
function isPushTest(email) {
  const ed = String(require('./graph_send').ED_MAILBOX || '').toLowerCase();
  return !!ed && email.direction === 'inbound' && String(email.sender_email || '').toLowerCase() === ed
    && String(email.subject || '').startsWith(PUSH_TEST_PREFIX);
}

// From a bank domain AND about signing in: user ID, password, PIN, passcode, security or
// verification code, one-time code, token. Positive Pay notices and bankers' replies don't match.
const CREDENTIAL_TEXT = /\b(user ?id|username|login id|access id|password|passcode|pass code|\bpin\b|security code|verification code|one[- ]time (?:code|passcode|password)|authentication code|secure ?token|temporary credentials?)\b/i;
function isBankCredentialEmail(email) {
  if (email.direction !== 'inbound') return false;
  const domain = String(email.sender_email || '').toLowerCase().split('@')[1] || '';
  const banks = require('./persona').BANK_SENDER_DOMAINS || new Set();
  const isBank = [...banks].some((d) => domain === d || domain.endsWith('.' + d));
  return isBank && CREDENTIAL_TEXT.test([email.subject, email.body_full, email.body_preview].filter(Boolean).join('\n'));
}

// Shared inboxes staff work directly in Outlook: trustEd reads them and never changes them there.
const SHARED_INBOXES = new Set(['info@bedrocktx.com']);
const isSharedInbox = (mailbox) => SHARED_INBOXES.has(String(mailbox || '').toLowerCase());

// The connected teammate mailbox that OWNS a message: the first one in To (aliases resolved). -> { owner, thisInTo } | null
// Only mailboxes trustEd is connected to count (lib/email/graph_push config), so a To mailbox nobody reads never strands a
// message: the copied mailbox then processes it as before.
function ownerMailboxOf(rec, mailbox) {
  if (!rec || !Array.isArray(rec.to)) return null;
  const gs = require('./graph_send');
  const alias = { 'amanda@bedrocktx.com': String(gs.AMANDA_MAILBOX).toLowerCase() };
  let connected;
  try { connected = new Set(require('./graph_push').config().mailboxes.map((m) => String(m).toLowerCase())); } catch (_) { connected = new Set(); }
  const to = rec.to.map((p) => alias[String(p.address).toLowerCase()] || String(p.address).toLowerCase());
  const me = String(mailbox).toLowerCase();
  const owner = to.find((a) => connected.has(a)) || null;
  return owner ? { owner, thisInTo: to.includes(me) } : null;
}

// When trustEd was first connected to a mailbox (its first push subscription on record), cached 10 minutes.
const _connected = new Map();
async function mailboxConnectedAt(mailbox) {
  const k = String(mailbox || '').toLowerCase(); const hit = _connected.get(k);
  if (hit && Date.now() - hit.t < 600e3) return hit.v;
  let v = null;
  try {
    const { data, error } = await supabase.from('cron_runs').select('started_at').eq('job_name', 'graph_push_subscription').eq('ok', true).eq('summary->>mailbox', mailbox).order('started_at', { ascending: true }).limit(1);
    if (!error && data && data[0]) v = data[0].started_at;
  } catch (_) { v = null; }
  _connected.set(k, { t: Date.now(), v });
  return v;
}

async function ingestMailbox(mailbox, opts = {}) {
  const key = String(mailbox || '').toLowerCase();
  if (require('../team/roster').inactiveMailboxes().includes(key)) return { scanned: 0, kept: 0, skipped: 0, linked: 0, not_activated: true };   // Ed 2026-12-02
  const inflight = _mailboxRuns.get(key);
  if (inflight && opts.skipIfBusy) return { scanned: 0, kept: 0, skipped: 0, linked: 0, busy: true };
  const run = (inflight ? inflight.catch(() => {}) : Promise.resolve()).then(() => ingestMailboxOnce(mailbox, opts));
  _mailboxRuns.set(key, run);
  try { return await run; } finally { if (_mailboxRuns.get(key) === run) _mailboxRuns.delete(key); }
}

async function ingestMailboxOnce(mailbox, opts = {}) {
  if (!isConfigured()) throw new Error('graph_not_configured');
  // fileBacklog: also file already-processed mail still sitting in the Inbox. Pull inbox does
  // this housekeeping; the Amanda wake timer passes false so it only ingests new mail.
  const { sinceISO, light = false, onlyLinked = false, max = 5000, force = false, fileBacklog = true } = opts;
  // BACKLOG (Ed 2026-12-02): mail that reached a mailbox before trustEd was connected to it is filed for the teammate to
  // review, never auto-processed or answered. The connect time is the caller's (a first delta sync) or the mailbox's
  // first push subscription on record.
  const backlogBefore = light ? null : (opts.backlogBefore || await mailboxConnectedAt(mailbox));
  const token = await getToken();
  const sel = 'id,internetMessageId,conversationId,subject,bodyPreview,body,from,sender,toRecipients,ccRecipients,bccRecipients,receivedDateTime,sentDateTime,hasAttachments,parentFolderId';
  const filter = sinceISO ? `&$filter=receivedDateTime ge ${sinceISO}` : '';
  let url = `${mailboxUrl(mailbox, 'lib/email/graph_ingest.js')}/messages?$select=${sel}&$top=50&$orderby=receivedDateTime desc${filter}`;
  const stats = { scanned: 0, kept: 0, skipped: 0, linked: 0, failed: 0, errors: [] };
  // Zero-inbox: after taking a message into trustEd, move it out of the Outlook
  // Inbox into the filed folder. On for live pulls unless FILE_PROCESSED_MAIL=false.
  // A shared inbox people work in Outlook (info@) is read only: never moved, never marked read
  // (Ed 2026-11-15). Zero-inbox filing is for the AI teammates' own mailboxes.
  const fileProcessed = !light && process.env.FILE_PROCESSED_MAIL !== 'false' && !isSharedInbox(mailbox);
  let inboxId = null;
  if (fileProcessed) { try { inboxId = await require('./graph_move').getInboxId(mailbox); } catch (_) {} }
  // Per-message work fires up to 2 AI calls (classify + draft); run a handful of
  // messages at once instead of strictly one-at-a-time. Each message still does
  // its own two calls sequentially, so peak concurrent AI calls == CONCURRENCY.
  const CONCURRENCY = 5;

  // BACKLOG: stored with the full header and archived attachments, classified cheaply (no model), owned by the teammate
  // whose mailbox it is, and tracked as ONE review item per message (lib/team/held_replies, kind 'backlog'). Nothing is
  // drafted, sent, posted or started. The message stays in the Outlook Inbox.
  async function recordBacklog(email, gm) {
    const ex = heuristic(email);
    const row = {
      mailbox: email.mailbox, graph_id: email.graph_id, internet_message_id: email.internet_message_id,
      conversation_id: email.conversation_id, direction: email.direction, sender_email: email.sender_email,
      sender_name: email.sender_name, recipients: email.recipients, subject: email.subject,
      body_preview: email.body_preview, body_full: email.body_full || null,
      received_at: email.received_at, sent_at: email.sent_at, has_attachments: email.has_attachments,
      classification: ex.classification, classification_confidence: 'low', ai_summary: `Backlog for review: received before trustEd was connected to ${email.mailbox}.`,
      extracted: { recipients: email.recipients_full || undefined, backlog_review: { connected_at: backlogBefore, at: new Date().toISOString(), reason: 'received before the mailbox was connected; reviewed by its teammate, never auto-answered' } },
      triage_status: 'needs_review', priority: 'normal',
    };
    const persona = require('./persona').directIdentityPersona(email.mailbox);
    try { row.persona = persona || require('./persona').personaForMessage(row) || 'general'; } catch (_) { row.persona = persona || 'general'; }
    if (row.internet_message_id) await supabase.from('email_messages').delete().eq('internet_message_id', row.internet_message_id).eq('mailbox', row.mailbox);
    const { data: ins, error } = await supabase.from('email_messages').insert(row).select('id').single();
    if (error) throw new Error('backlog message not stored: ' + error.message);
    if (email.graph_id && (email.has_attachments || email.has_inline_images)) {
      try { await require('./archive_attachments').archiveInboundAttachments({ id: ins.id, mailbox: email.mailbox, graph_id: email.graph_id, has_attachments: !!email.has_attachments, sender_email: email.sender_email || null }); }
      catch (e) { console.warn('[graph_ingest] backlog attachment archive skipped:', e.message); }
    }
    try {
      await require('../team/held_replies').recordHeld(supabase, { email: { ...row, id: ins.id }, persona: row.persona, kind: 'backlog',
        reasons: [`received ${String(email.received_at).slice(0, 16)} before trustEd was connected to ${email.mailbox} (${String(backlogBefore).slice(0, 16)})`] });
    } catch (e) { console.warn('[graph_ingest] backlog review item not recorded:', e.message); }
    console.log('[graph_ingest] backlog', JSON.stringify({ mailbox, persona: row.persona, received_at: email.received_at, subject: String(email.subject || '').slice(0, 60) }));
    return { r: 'kept', linked: false, filed: 0 };
  }

  // A COPY THIS MAILBOX ONLY SEES ON CC, while a connected teammate's mailbox is in To: stored (the record of who saw what),
  // marked as the owner's, with one oversight item owned by the To-teammate (accountable Amanda, a due time) when this
  // mailbox is Amanda's. Never drafted or answered from here.
  async function recordCcCopy(email, gm, own) {
    const ex = heuristic(email);
    const ownerPersona = require('./persona').directIdentityPersona(own.owner) || null;
    const row = {
      mailbox: email.mailbox, graph_id: email.graph_id, internet_message_id: email.internet_message_id,
      conversation_id: email.conversation_id, direction: email.direction, sender_email: email.sender_email,
      sender_name: email.sender_name, recipients: email.recipients, subject: email.subject,
      body_preview: email.body_preview, body_full: email.body_full || null,
      received_at: email.received_at, sent_at: email.sent_at, has_attachments: email.has_attachments,
      classification: ex.classification, classification_confidence: 'low', ai_summary: `Copied for information; owned by ${own.owner} (To).`,
      extracted: { recipients: email.recipients_full || undefined, cc_copy: { owner_mailbox: own.owner, owner_persona: ownerPersona, at: new Date().toISOString() } },
      triage_status: 'handled', reviewed_by: `${require('./persona').directIdentityPersona(email.mailbox) || 'teammate'} (copied; owned by ${ownerPersona || own.owner})`, reviewed_at: new Date().toISOString(), priority: 'normal',
      persona: require('./persona').directIdentityPersona(email.mailbox) || 'general',
    };
    if (row.internet_message_id) await supabase.from('email_messages').delete().eq('internet_message_id', row.internet_message_id).eq('mailbox', row.mailbox);
    const { data: ins, error } = await supabase.from('email_messages').insert(row).select('id').single();
    if (error) throw new Error('copied message not stored: ' + error.message);
    // Amanda's oversight: at most a tracking item, owned by the To-teammate.
    if (String(email.mailbox).toLowerCase() === String(require('./graph_send').AMANDA_MAILBOX).toLowerCase() && ownerPersona) {
      try {
        await require('../team/held_replies').recordHeld(supabase, { email: { ...row, id: ins.id, mailbox: own.owner }, persona: ownerPersona, kind: 'tracked',
          reasons: [`addressed to ${ownerPersona} (To); Amanda copied for oversight only`] });
      } catch (e) { console.warn('[graph_ingest] oversight item not recorded:', e.message); }
    }
    console.log('[graph_ingest] copied for information', JSON.stringify({ mailbox, owner: own.owner, subject: String(email.subject || '').slice(0, 60) }));
    return { r: 'kept', linked: false, filed: 0 };
  }

  // PUSH TEST (Ed 2026-10-22): proves delivery, routing, processing time and deduplication with a
  // real email, without classifying, drafting, replying or starting any workflow. The message is
  // stored with the owner routing gives it, dismissed, filed, and nothing else runs.
  async function recordPushTest(email, gm) {
    const processedAt = new Date().toISOString();
    const row = {
      mailbox: email.mailbox, graph_id: email.graph_id, internet_message_id: email.internet_message_id,
      conversation_id: email.conversation_id, direction: email.direction, sender_email: email.sender_email,
      sender_name: email.sender_name, recipients: email.recipients, subject: email.subject,
      body_preview: email.body_preview, body_full: email.body_full || null,
      received_at: email.received_at, sent_at: email.sent_at, has_attachments: email.has_attachments,
      classification: 'internal', classification_confidence: 'high', ai_summary: 'TrustEd push test (no workflow runs).',
      extracted: { push_test: { received_at: email.received_at, processed_at: processedAt,
        latency_ms: email.received_at ? Date.parse(processedAt) - Date.parse(email.received_at) : null } },
      triage_status: 'dismissed', priority: 'normal',
    };
    try { row.persona = require('./persona').personaForMessage(row) || 'general'; } catch (_) { row.persona = 'general'; }
    if (row.internet_message_id) await supabase.from('email_messages').delete().eq('internet_message_id', row.internet_message_id).eq('mailbox', row.mailbox);
    const { data: ins, error } = await supabase.from('email_messages').insert(row).select('id').single();
    if (error) throw new Error('push test not stored: ' + error.message);
    let filed = 0;
    if (fileProcessed && inboxId && gm.parentFolderId === inboxId) {
      try {
        const mv = await require('./graph_move').fileMessage(mailbox, gm.id);
        if (mv.moved) { filed = 1; if (mv.new_id) await supabase.from('email_messages').update({ graph_id: mv.new_id }).eq('id', ins.id); }
      } catch (e) { console.warn('[graph_ingest] push test file-to-folder skipped:', e.message); }
    }
    console.log('[graph_ingest] push test', JSON.stringify({ mailbox, persona: row.persona, latency_ms: row.extracted.push_test.latency_ms }));
    return { r: 'kept', linked: false, filed };
  }

  // BANK CREDENTIALS (Ed 2026-10-23): a bank's sign-in email (user ID, temporary password,
  // passcode, security code) is never stored, classified, drafted, summarized or shown. TrustEd
  // keeps a placeholder so the arrival is visible; the original stays in the Outlook mailbox.
  // Scar: NewFirst's two E-Corp credential emails for Kat reached the classifier and the drafter
  // seconds after push delivered them, and their text sat on Kat's desk until removed by hand.
  async function recordCredentialWithheld(email, gm) {
    const note = `Bank sign-in or security email from ${email.sender_email}. Its content is not stored in TrustEd and was not sent to AI; open it in the ${email.mailbox} Outlook mailbox.`;
    const row = {
      mailbox: email.mailbox, graph_id: email.graph_id, internet_message_id: email.internet_message_id,
      conversation_id: email.conversation_id, direction: email.direction, sender_email: email.sender_email,
      sender_name: email.sender_name, recipients: email.recipients, subject: email.subject,
      body_preview: note, body_full: note, received_at: email.received_at, sent_at: email.sent_at, has_attachments: email.has_attachments,
      classification: 'internal', classification_confidence: 'high', ai_summary: 'Bank sign-in or security email (content withheld).',
      extracted: { credential_withheld: { at: new Date().toISOString(), reason: 'bank_credentials' } },
      triage_status: 'needs_review', priority: 'normal', persona: 'kat',
    };
    if (row.internet_message_id) await supabase.from('email_messages').delete().eq('internet_message_id', row.internet_message_id).eq('mailbox', row.mailbox);
    const { error } = await supabase.from('email_messages').insert(row).select('id').single();
    if (error) throw new Error('credential placeholder not stored: ' + error.message);
    console.log('[graph_ingest] bank credential email withheld', JSON.stringify({ mailbox, sender: email.sender_email }));
    return { r: 'kept', linked: false, filed: 0 };
  }

  // The full per-message pipeline: classify, resolve, draft, upsert, and (Emma
  // only) AP-intake attachments. Returns a small delta so the batch runner can
  // merge stats without shared-state races.
  async function handleMessage(gm) {
    const email = mapGraphMessage(gm, mailbox);
    // Skip the mailbox's OWN sent items. /messages spans all folders incl. Sent,
    // so claire@ would otherwise flood Communications with Claire's own outbound
    // (her sends are logged separately). Only triage mail RECEIVED by this box.
    if (email.sender_email && email.sender_email.toLowerCase() === mailbox.toLowerCase()) return { r: 'skipped' };
    if (isPushTest(email)) return recordPushTest(email, gm);
    if (isBankCredentialEmail(email)) return recordCredentialWithheld(email, gm);
    if (email.direction === 'inbound' && backlogBefore && email.received_at && Date.parse(email.received_at) < Date.parse(backlogBefore)) return recordBacklog(email, gm);
    // THE TO-ADDRESSEE OWNS THE MESSAGE (Ed 2026-12-02): "the intended recipient owns the assignment, regardless of which
    // mailbox receives or processes the message first." When another connected teammate mailbox is in To and this one is
    // not, this copy is recorded for oversight only: no draft, no reply, no workflow; the owner's copy does the work.
    if (!light && email.direction === 'inbound') {
      const own = ownerMailboxOf(email.recipients_full, mailbox);
      if (own && own.owner !== String(mailbox).toLowerCase() && !own.thisInTo) return recordCcCopy(email, gm, own);
    }
    // Attachment NAMES (metadata only), fetched BEFORE classification and entity
    // resolution: the intent detectors below read them (see "What somebody
    // ATTACHED is part of what they said"), and resolveEntities' vendor-evidence
    // check needs them, or a vendor named only in a filename loses its link.
    // INLINE IMAGES (Ed 2026-12-01): a photo pasted into the body is an attachment like any other. When Graph says
    // hasAttachments=false but the HTML references cid: images, the real ones (not our own signature images) make the
    // message one WITH attachments, so every reader (thread sources, ACC intake, the archive) sees them.
    if (!light && email.direction === 'inbound' && !email.has_attachments && email.has_inline_images && email.graph_id) {
      try {
        const inl = await require('./graph_attachments').fetchInlineImages(mailbox, email.graph_id);
        if (inl.length) { email.has_attachments = true; email.inline_images = inl.map((a) => a.name); console.log(`[graph_ingest] inline images on "${String(email.subject || '').slice(0, 50)}": ${email.inline_images.join(' | ')}`); }
      } catch (e) { console.warn('[graph_ingest] inline images not read:', e.message); }
    }
    if (!light && email.direction === 'inbound' && email.has_attachments && email.graph_id) {
      try {
        const { fetchAttachmentNames } = require('./graph_attachments');
        email.attachment_names = await fetchAttachmentNames(mailbox, email.graph_id);
        if (email.attachment_names.length) {
          console.log(`[graph_ingest] attachments on "${String(email.subject || '').slice(0, 50)}": ${email.attachment_names.join(' | ')}`);
        }
      } catch (e) { console.warn('[graph_ingest] attachment names skipped:', e.message); }
    }
    // VERIFIED WEBSITE INQUIRY (PR #224): the bedrocktx.com Contact form mails welcome@ from
    // notifications@bedrocktxai.com. Only a message that passes DKIM + the strict form format is
    // trusted (lib/email/website_inquiry.js); a claim that fails stays visible, untrusted.
    let webInq = null;
    if (!light && email.direction === 'inbound') {
      const WI = require('./website_inquiry');
      if (WI.claimsWebsiteInquiry(email)) {
        try { webInq = await WI.verifyWebsiteInquiry(email, { fetchHeaders: WI.graphHeaderFetcher(mailbox, email.graph_id) }); }
        catch (e) { webInq = { claimed: true, verified: false, reasons: ['verification_error'], warning: 'Website-inquiry verification failed: ' + e.message }; }
        console.log('[graph_ingest] website inquiry', JSON.stringify({ mailbox, internet_message_id: email.internet_message_id, verified: webInq.verified, purpose: webInq.purpose, owner: webInq.owner || null, reasons: webInq.reasons || [] }));
      }
    }
    let ex, classificationError = null;
    try { ex = light ? heuristic(email) : await classifyAndExtract(email); }
    catch (e) { ex = heuristic(email); classificationError = `classifier failed: ${String(e.message || e).slice(0, 200)}`; }
    // The model's own parse failure comes back as a quiet 'other': record it explicitly.
    if (!classificationError && /could not parse classification/i.test(String(ex.summary || ''))) classificationError = 'classifier output could not be parsed';
    if (classificationError) console.warn('[graph_ingest] classification failure recorded:', { mailbox, internet_message_id: email.internet_message_id, error: classificationError });
    if (webInq && webInq.verified) {
      // A verified inquiry is never dropped as spam: the form already screens bots. Its owner comes
      // from the CONTENT, with the visitor's chosen purpose as one input (website_inquiry.js). The
      // model's verdict is a second signal: a sales pitch it calls spam is a Vendor Solicitation
      // for Maggie to review, labeled and outside the prospect pipeline (Ed 2026-10-23).
      const WI = require('./website_inquiry');
      if (webInq.intent !== 'vendor_solicitation' && webInq.purpose !== 'vendor' && (ex.is_spam || ex.classification === 'spam')
        && WI.isVendorSolicitation({ message: webInq.message, community: webInq.community }, { aiSpam: true })) Object.assign(webInq, WI.SOLICITATION);
      const solicitation = webInq.intent === 'vendor_solicitation';
      ex = { ...ex, ai_classification: ex.classification, classification: solicitation ? 'vendor_general' : 'website_inquiry', is_spam: false,
        summary: solicitation ? `Vendor Solicitation: ${ex.summary || 'a sales pitch submitted through the website form'}` : ex.summary,
        website_inquiry: WI.publicRecord(webInq) };
    } else if (webInq) {
      ex = { ...ex, website_inquiry: require('./website_inquiry').publicRecord(webInq) };
    }
    // Resolve the person by the SUBMITTER's address (the relay address matches no one).
    const _resolveEmail = webInq && webInq.verified && webInq.email ? { ...email, sender_email: webInq.email, sender_name: webInq.name || email.sender_name } : email;
    const res = ex.is_spam ? { community_id: null, contact_id: null, property_id: null, vendor_id: null, confidence: 'none', candidates: [] } : await resolveEntities(ex, _resolveEmail, supabase);
    const isLinked = !!(res.contact_id || res.property_id);
    if (onlyLinked && !isLinked) return { r: 'skipped' };

    // FORMER CLIENTS (Ed 2026-12-04, lib/community/lifecycle is the one rule): mail about a community Bedrock no
    // longer manages is stored for staff as usual, but gets no AI reply draft and no autonomous send.
    let _formerClient = false;
    if (!light && res.community_id && email.direction === 'inbound') {
      try {
        const _lc = await require('../community/lifecycle').canDo('correspondence', res.community_id);
        if (!_lc.allowed) { _formerClient = true; console.warn(`[graph_ingest] former client community_id=${res.community_id}: no AI draft or send (${_lc.reason})`); }
      } catch (e) { console.warn('[graph_ingest] lifecycle check skipped:', e.message); }
    }

    // Auto-draft on CURRENT mail only (not the historical backfill). Claire
    // pre-drafts every non-spam/internal reply so the team just reviews-and-
    // approves; compliance types come out conservative + flagged.
    let draft = null, drvContext = null;
    // Why a drafter produced nothing (Ed 2026-11-28): a failed drafter must leave its reason on the
    // message (extracted.draft_failures), never a silent needs_review with no draft.
    const _draftFailures = [];
    const _draftFailed = (drafter, e) => { _draftFailures.push({ drafter, error: String((e && e.message) || e).slice(0, 240), at: new Date().toISOString() }); console.warn(`[graph_ingest] ${drafter} skipped:`, (e && e.message) || e); };

    // What somebody ATTACHED is part of what they said.
    //
    // Ed 2026-08-21 had Martha send Paige an annual-meeting request with two
    // files: "Call for Nominations LOPF.2026.docx" and "Minutes of Annual
    // Meeting LOPF.2025.pdf". Paige replied that there were "no finalized prior
    // minutes on record" — while holding the minutes, attached to that email.
    //
    // Cause: every intent detector reads [subject, body, body_preview] and
    // nothing else. Martha's message never types the words "minutes" or
    // "nominations" — both are in the FILENAMES, and no code path in the repo
    // had ever looked at a filename. So the nominations path and the document
    // path both declined and she fell through to a generic readiness report.
    //
    // Names only (metadata, no file bodies), so this is cheap enough to run on
    // every message that has an attachment. With the filenames included, that
    // same email reads as nomination intent AND document intent, which is what
    // Martha plainly meant. (The names are fetched above, before entity
    // resolution, so the vendor-evidence check can see them too: Issue #14.)

    // Did they ask for a HUMAN? Every AI signature promises "Want a person
    // instead? Just reply and I'll pass you to the team" — this is what finally
    // keeps that promise. Two consequences: the item is flagged + prioritized
    // for a person, and NO AI drafts a reply to it. Answering "I want to talk to
    // a real person" with another AI email is the single fastest way to convince
    // a homeowner we're hiding behind robots. (Ed 2026-07-15.)
    // A bank's Positive Pay exception notice is Kat's accounting work, not an email to
    // answer (lib/banking/positive_pay_notice): every item is matched to the issued-check
    // register, unexpected recipients and unmatched items go to Ed, and NO reply is drafted
    // by anyone (Ed 2026-10-14: a drafter told the bank "Ed will review and release").
    let ppNotice = false, ppReview = null;
    if (email.direction === 'inbound') {
      try {
        const PP = require('../banking/positive_pay_notice');
        ppNotice = PP.isPositivePayNotice(email);
        if (ppNotice && !light) ppReview = await PP.reviewNotice(supabase, email);
        // (An unfamiliar recipient is found by the shared vigilance engine after the row is
        // stored, like any other change from the established record: lib/vigilance.)
      } catch (e) { console.warn('[graph_ingest] positive pay review failed (still routed to Kat, no reply drafted):', e.message); }
    }
    let handoff = { wants: false, matched: null };
    if (email.direction === 'inbound') {
      try { handoff = require('./wants_human').wantsHuman(email); }
      catch (e) { console.warn('[graph_ingest] wants-human check skipped:', e.message); }
    }
    if (handoff.wants) console.log(`[graph_ingest] HUMAN REQUESTED by ${email.sender_email}: "${handoff.matched}" — holding for a person, no AI draft`);

    // A REPLY TO A TEAMMATE'S OWN "I NEED X" (Ed 2026-11-28, lib/team/work_requests waiting_on_sender): mail in
    // the conversation of an open request waiting on the sender, from the requester or a cc'd internal
    // person, resumes THAT request through the shared answer engine (the question branch below). The
    // document-review flows do not take it: a check scan sent back to Kat is the payment she asked
    // for, not a statement to review.
    let _resume = null;
    // The AI teammate whose mailbox this is (lib/team/capabilities registry), for the question branch and the reply route.
    const _teammate = require('../team/capabilities').inboxPersona(mailbox);
    if (!light && !handoff.wants && email.direction === 'inbound' && email.conversation_id) {
      try { _resume = await require('../team/work_requests').waitingRequestFor(supabase, { ...email, mailbox }); }
      catch (e) { console.warn('[graph_ingest] waiting-request lookup skipped:', e.message); }
      if (_resume) console.log(`[graph_ingest] reply resumes waiting request ${_resume.id} (${_resume.owner_persona})`);
    }
    // AN OPEN ASSIGNMENT ALWAYS REACHES ITS OWNER'S WORKING ENGINE (Ed 2026-12-03): a hand-off message or a reply in the
    // thread of an open request owned by this mailbox's teammate is work, whatever its wording ("reconcile" must not
    // turn it into a books-status report, an attachment must not turn it into a document review).
    let _openReq = null;
    if (!light && !handoff.wants && !_resume && _teammate && email.direction === 'inbound') {
      try { _openReq = await require('../team/work_requests').openRequestForEmail(supabase, { ...email, mailbox }, _teammate); }
      catch (e) { console.warn('[graph_ingest] open-request lookup skipped:', e.message); }
      if (_openReq) console.log(`[graph_ingest] ${_openReq.original ? 'assignment' : 'reply on open request'} ${_openReq.objective.id} goes to ${_teammate}'s engine as work`);
    }
    const _work = _resume || (_openReq && _openReq.objective) || null;

    // BANK STATEMENTS TO KAT ARE WORK, NOT A QUESTION (Ed 2026-12-03, lib/banking/statement_intake): a statement delivery
    // to kat@ (PDF / activity export named for an account on file, or "statements" with a PDF) is filed, imported and
    // reconciled by Kat's deterministic intake once the message and its attachments are stored (below). No drafter
    // answers it: Kat replies from what the intake did. Scar: Martha's 12/3 statements went to the document review and
    // the answer engine, and the send gate judged them FYI; nothing was filed or imported.
    // Homeowner payment files to Kat (Vantaca Pay payouts, NewFirst iRemit lockbox ZIPs) go to her payment file intake the
    // same way: parsed, posted to each homeowner on the payment date, exceptions isolated (payment_file_intake.js).
    let _katStatements = false; let _katPayFiles = false;
    if (!light && !handoff.wants && email.direction === 'inbound' && email.has_attachments
        && String(mailbox).toLowerCase() === String(require('./graph_send').KAT_MAILBOX || '').toLowerCase()) {
      try { _katPayFiles = await require('../banking/payment_file_intake').isPaymentFileDelivery(supabase, { ...email, mailbox }, { mailbox }); }
      catch (e) { console.warn('[graph_ingest] payment file check skipped:', e.message); }
      if (_katPayFiles) console.log(`[graph_ingest] payment files to Kat from ${email.sender_email}: "${String(email.subject || '').slice(0, 60)}" goes to her payment file intake`);
    }
    if (!_katPayFiles && !light && !handoff.wants && email.direction === 'inbound' && email.has_attachments
        && String(mailbox).toLowerCase() === String(require('./graph_send').KAT_MAILBOX || '').toLowerCase()) {
      try { _katStatements = await require('../banking/statement_intake').isStatementDelivery(supabase, { ...email, mailbox }, { mailbox }); }
      catch (e) { console.warn('[graph_ingest] statement delivery check skipped:', e.message); }
      if (_katStatements) console.log(`[graph_ingest] bank statements to Kat from ${email.sender_email}: "${String(email.subject || '').slice(0, 60)}" goes to her statement intake`);
    }
    // A reply in a statement thread confirming one statement's ending balance (Martha 12/3: "41,710.19") is Kat's too:
    // she notes it on that statement and answers from the record (statement_intake.confirmBalance). Exact match only.
    let _katConfirm = false;
    if (!light && !handoff.wants && !_katStatements && email.direction === 'inbound' && !email.has_attachments
        && String(mailbox).toLowerCase() === String(require('./graph_send').KAT_MAILBOX || '').toLowerCase()) {
      try { _katConfirm = !!(await require('../banking/statement_intake').balanceConfirmation(supabase, { ...email, mailbox }, { mailbox })); }
      catch (e) { console.warn('[graph_ingest] balance confirmation check skipped:', e.message); }
      if (_katConfirm) console.log(`[graph_ingest] balance confirmation to Kat from ${email.sender_email}: goes to her statement intake`);
    }

    // Paige — a staffer sent her a DOCUMENT to look at.
    //
    // Runs before every other Paige path, same reasoning Kat and Amanda already
    // carry: a staffer emailing paige@ a drafted call for nominations is asking
    // to be checked, not asking for a readiness report. Sending it through the
    // package path means she never opens the file — which is exactly what
    // happened to Martha on 2026-08-21.
    //
    // includeDocs: her form was a .docx, and fetchAllAttachmentBuffers dropped
    // Word files before any reviewer saw them.
    //
    // Ed: "in the future i want paige preparing it, i think right now we are
    // just in the transition phase." Martha writes, Paige checks and offers
    // better; the comparison underneath is the same one that lets Paige write
    // it herself later.
    if (!light && !handoff.wants && !_work && email.direction === 'inbound' && email.has_attachments && email.graph_id
        && String(mailbox).toLowerCase() === String(require('./graph_send').PAIGE_MAILBOX || '').toLowerCase()
        && /@bedrocktx\.com$/i.test(String(email.sender_email || ''))) {
      try {
        const { draftPaigeDocReview } = require('../board_package/paige_doc_review');
        const { matchCommunityForPaige } = require('../board_package/paige_reply');
        const atts = await fetchAllAttachmentBuffers(mailbox, email.graph_id, { includeDocs: true });
        const comm = typeof matchCommunityForPaige === 'function'
          ? await matchCommunityForPaige([email.subject, email.body_full, email.body_preview].concat(email.attachment_names || []).filter(Boolean).join('\n'), supabase)
          : null;
        const d = await draftPaigeDocReview({ email, attachments: atts, supabase, community: comm });
        if (d && d.draftable) {
          draft = { subject: d.subject, body: d.body, careful: !!d.careful, status: 'pending', persona: 'paige', review_hint: d.review_hint || null };
          console.log(`[graph_ingest] paige reviewed ${d.reviewed}: ${(d.findings || []).length} findings`);
        }
      } catch (e) { console.warn('[graph_ingest] paige doc review skipped:', e.message); }
    }

    // Paige — board operations. Mail to paige@ asking to build a board package:
    // run the readiness engine and draft a reply-first response (queued for
    // review like every other agent reply). Keyed on the mailbox, not the
    // classification, since a staff request often classifies as internal/other.
    if (!light && !handoff.wants && !_work && email.direction === 'inbound'
        && String(mailbox).toLowerCase() === String(require('./graph_send').PAIGE_MAILBOX || '').toLowerCase()) {
      try {
        const { draftPaigeReply } = require('../board_package/paige_reply');
        const d = await draftPaigeReply({ email, supabase, mailbox });
        if (d && d.draftable) {
          draft = { subject: d.subject, body: d.body, careful: !!d.careful, status: 'pending', persona: 'paige', review_hint: d.review_hint || null };
          // Keep the file she generated.
          //
          // handleNominationRequest builds the call-for-nominations PDF and
          // returns it on d.attachments. That key was simply not copied here, so
          // every PDF Paige ever generated was built and discarded one line
          // later — while her reply said "attached". (Ed 2026-08-21.)
          draft.attachments = await persistDraftAttachments(d.attachments, { keyPrefix: email.graph_id || email.conversation_id });
        }
      } catch (e) { _draftFailed('paige draft', e); }
    }

    // Kat — Accounting Manager. Mail to kat@ ("where do the books stand /
    // reconcile / close [community]"): run the reconciliation dashboard and
    // draft a reply-first status. Keyed on the mailbox (staff requests classify
    // as internal/other). Kat reports + recommends; never posts or moves money.
    // FINANCIAL DOCUMENT REVIEW comes FIRST, same reasoning as Amanda's: a
    // staffer emailing kat@ a balance sheet is asking to be reviewed, not
    // asking for a status report. Running it through the status path below
    // means she never opens the attachment. (Ed 2026-08-19.)
    if (!draft && !ppNotice && !light && !_work && !_katStatements && !_katPayFiles && !_katConfirm && email.direction === 'inbound' && email.has_attachments && email.graph_id
        && String(mailbox).toLowerCase() === String(require('./graph_send').KAT_MAILBOX || '').toLowerCase()
        && /@bedrocktx\.com$/i.test(String(email.sender_email || ''))) {
      try {
        const { draftKatFinancialReview, recordReview: recordKat } = require('../accounting/kat_review');
        const atts = await fetchAllAttachmentBuffers(mailbox, email.graph_id);
        const d = await draftKatFinancialReview({ email, attachments: atts, supabase });
        if (d && d.draftable) {
          draft = { subject: d.subject, body: d.body, careful: false, status: 'pending', persona: 'kat',
                    review_hint: 'financial review: ' + d.docType + ' (' + d.reviewed + ')'
                                 + (d.book_findings ? ' · ' + d.book_findings + ' from the ledger' : '')
                                 + (d.priorReviews ? ' · ' + d.priorReviews + ' prior' : ' · first review') };
          await recordKat({ email, docType: d.docType, filename: d.reviewed, findings: d.findings,
            reply: { subject: d.subject, body: d.body },
            communityId: (d.community && d.community.id) || res.community_id || null });
          console.log('[graph_ingest] kat reviewed ' + d.docType + ': ' + d.reviewed
            + ' (' + (d.findings || []).length + ' findings, ' + d.book_findings + ' from ledger)');
        }
      } catch (e) { console.warn('[graph_ingest] kat financial review skipped:', e.message); }
    }

    // QUESTIONS TO ANY TEAMMATE (Ed 2026-11-28): a natural-language question from an authorized
    // Bedrock person (the owner or an active staff account) to a teammate's own mailbox is answered by
    // that teammate through the AI team's shared answer engine (lib/team/inbox_answer -> answer_engine):
    // live records under the asker's access, other teammates asked when needed, unresolved questions
    // tracked as their open work. ONE branch, driven by the registry (lib/team/capabilities inboxPersona).
    // Runs after the document-review flows (attachments) and before the persona branches; anything that
    // is not a question (drafting asks, decisions, work requests, Kat's books-status report, Amanda's
    // exact status / request contract) falls through to them unchanged. Amanda's own branch below calls
    // the same engine. Sending follows each teammate's existing rule (drafts, except Amanda internal).
    if (!draft && !ppNotice && !light && !handoff.wants && !_katStatements && !_katPayFiles && !_katConfirm && email.direction === 'inbound') {
      const _qPersona = _teammate;
      // A resumed request runs here for every teammate, Amanda included (her own branch would not resume it).
      if (_qPersona && (_qPersona !== 'amanda' || (_work && _work.owner_persona === 'amanda'))) {
        try {
          const IA = require('../team/inbox_answer');
          const _qText = require('../community/amanda_staff_assist').requestTextFrom(email);
          const recStatus = _qPersona === 'kat' && require('../accounting/kat_reply').isRecStatusRequest(_qText);
          if ((_work && _work.owner_persona === _qPersona) || (!recStatus && IA.isEngineMail(email, _qText, _qPersona))) {
            const nm = await resolveNames(res.contact_id, res.community_id);
            const d = await IA.answerInbound({ supabase, persona: _qPersona, email: { ...email, mailbox, community_id: email.community_id || res.community_id || null }, text: _qText, communityName: nm.communityName, deps: { resume: _resume && _resume.owner_persona === _qPersona ? _resume : (_openReq && !_openReq.original && _openReq.objective.owner_persona === _qPersona ? _openReq.objective : null) } });
            if (d && d.draftable) {
              draft = { subject: d.subject, body: d.body, careful: !!d.careful, status: 'pending', persona: _qPersona, review_hint: d.review_hint || null, ...IA.draftFields(d) };
              console.log(`[graph_ingest] ${_qPersona} answered a question from ${email.sender_email}: ${d.review_hint || ''}`);
            }
          }
        } catch (e) { _draftFailed(`${_qPersona} question answer`, e); }
      }
    }

    if (!draft && !ppNotice && !light && !handoff.wants && !_katStatements && !_katPayFiles && !_katConfirm && email.direction === 'inbound'
        && String(mailbox).toLowerCase() === String(require('./graph_send').KAT_MAILBOX || '').toLowerCase()) {
      try {
        const { draftKatReply } = require('../accounting/kat_reply');
        const d = await draftKatReply({ email, supabase });
        if (d && d.draftable) draft = { subject: d.subject, body: d.body, careful: !!d.careful, status: 'pending', persona: 'kat', review_hint: d.review_hint || null, ...require('../team/inbox_answer').draftFields(d) };
      } catch (e) { _draftFailed('kat draft', e); }
    }

    // Amanda — Senior Community Manager (escalation tier). Mail to amanda@, or a
    // hot/cross-domain thread handed up to her: pull the whole-property picture
    // and draft a coordinated, ownership-taking reply. Coordinates + recommends;
    // never waives a fine, adjusts a balance, or takes a legal position.
    // STAFF DOCUMENT REVIEW comes FIRST. A manager emailing amanda@ a draft is
    // asking to be reviewed, not escalating a homeowner issue. Running it
    // through the escalation path below means she never opens the attachment
    // and answers warmly about a community problem that does not exist.
    // (Ed 2026-08-19.)
    if (!draft && !ppNotice && !light && email.direction === 'inbound' && email.has_attachments && email.graph_id
        && String(mailbox).toLowerCase() === String(require('./graph_send').AMANDA_MAILBOX || '').toLowerCase()
        && /@bedrocktx\.com$/i.test(String(email.sender_email || ''))) {
      try {
        const { draftAmandaDocumentReview, recordReview } = require('../community/amanda_review');
        // includeDocs — the documents Amanda reviews are Word/Excel (minutes,
        // notices, contracts, budgets); without this she never received the bytes
        // and returned "no readable document" (Ed 2026-09-01, the Canyon Gate
        // contract review). Pairs with the archive-all-types fix.
        const atts = await fetchAllAttachmentBuffers(mailbox, email.graph_id, { includeDocs: true });
        const d = await draftAmandaDocumentReview({ email, attachments: atts, communityId: res.community_id || null });
        if (d && d.draftable) {
          draft = { subject: d.subject, body: d.body, careful: false, status: 'pending', persona: 'amanda',
                    review_hint: (d.comparison ? 'revision review: ' : 'document review: ') + d.docType + ' (' + d.reviewed + ')'
                                 + (d.comparison && d.priorVersion ? ' · vs ' + d.priorVersion : '')
                                 + (d.priorReviews ? ' · ' + d.priorReviews + ' prior' : ' · first review') };
          // Remember what she found, so the NEXT one can say "still missing".
          await recordReview({ email, docType: d.docType, filename: d.reviewed,
            findings: d.findings, reply: { subject: d.subject, body: d.body },
            communityId: res.community_id || null, sourceEmailId: email.id || null });
          console.log('[graph_ingest] amanda reviewed ' + d.docType + ': ' + d.reviewed
            + ' (' + (d.findings || []).length + ' findings, ' + d.priorReviews + ' prior)');
        }
      } catch (e) { console.warn('[graph_ingest] amanda document review skipped:', e.message); }
    }

    // A COLLEAGUE asking for help, with nothing attached. Sits between the
    // document review above (which needs an attachment) and the escalation path
    // below (which is a form letter for upset homeowners).
    //
    // Without this branch, Martha's "Hi Amanda, Please help me with a response
    // to Alexis" fell through to escalation and came back as "I'm sorry this
    // has been frustrating, I've pulled the full history on your property" —
    // to a community manager, about a board thread, claiming records that were
    // never opened. (Ed 2026-08-20.)
    // Insurance renewal proposal to amanda@ — extract the proposal, compare it
    // to the community's policy-of-record, and draft the parity re-quote reply
    // (the Lakes of Pine Forest analysis, done before anyone opens the email).
    // Takes precedence over the generic Amanda reply. (Ed 2026-08-28.)
    if (!draft && !ppNotice && !light && email.direction === 'inbound' && email.has_attachments && res.community_id
        && String(mailbox).toLowerCase() === String(require('./graph_send').AMANDA_MAILBOX || '').toLowerCase()) {
      try {
        const { looksLikeInsuranceProposal, reviewRenewalFromFiles } = require('../insurance_renewal_review');
        const pdfHint = (email.attachment_names || []).map((n) => ({ name: n, mime: /\.pdf$/i.test(n) ? 'application/pdf' : '' }));
        if (looksLikeInsuranceProposal(email, pdfHint)) {
          const bufs = await fetchAllAttachmentBuffers(mailbox, email.graph_id);
          const files = (bufs || []).filter((a) => /pdf/i.test(a.contentType || '')).map((a) => ({ name: a.filename, buffer: a.buffer }));
          if (files.length) {
            const nm = await resolveNames(res.contact_id, res.community_id);
            const anthropic = new (require('../../lib/ai/anthropic'))({ apiKey: process.env.ANTHROPIC_API_KEY });
            const review = await reviewRenewalFromFiles({ supabase, anthropic, communityId: res.community_id, communityName: nm.communityName, files, senderName: String(email.sender_name || '').trim().split(/\s+/)[0] || null });
            if (review && review.status === 'ok') {
              draft = { subject: review.draftSubject, body: review.draftBody, careful: true, status: 'pending', persona: 'amanda', review_hint: review.reason };
              console.log('[graph_ingest] amanda insurance-renewal review drafted for community ' + res.community_id);
            } else if (review && review.status === 'no_policy_of_record') {
              console.warn('[graph_ingest] insurance proposal received but no policy-of-record on file: ' + review.message);
            }
          }
        }
      } catch (e) { console.warn('[graph_ingest] insurance renewal review skipped:', e.message); }
    }

    // PREPARE an insurance RFP on request. A staffer emails amanda@ "prepare the
    // insurance RFP for <community>" (no attachment) and gets the finished RFP
    // PDF back — built from the community's policy of record, with the
    // completeness guard in front so a half program never goes out. Distinct from
    // the renewal-review branch above (which needs an attached proposal), so it
    // runs after it and only if nothing has drafted yet. (Ed 2026-09-03)
    if (!draft && !ppNotice && !light && email.direction === 'inbound'
        && String(mailbox).toLowerCase() === String(require('./graph_send').AMANDA_MAILBOX || '').toLowerCase()) {
      try {
        const { isInsuranceRfpRequest, draftAmandaInsuranceRfp } = require('../community/amanda_insurance_rfp');
        if (isInsuranceRfpRequest(email)) {
          const nm = await resolveNames(res.contact_id, res.community_id);
          const d = await draftAmandaInsuranceRfp({ email, supabase, communityId: res.community_id, communityName: nm.communityName });
          if (d && d.draftable) {
            draft = { subject: d.subject, body: d.body, careful: !!d.careful, status: 'pending', persona: 'amanda', review_hint: d.review_hint || null };
            if (d.attachments && d.attachments.length) {
              draft.attachments = await persistDraftAttachments(d.attachments, { keyPrefix: email.graph_id || email.conversation_id });
            }
            console.log('[graph_ingest] amanda insurance RFP: ' + (d.review_hint || ''));
          }
        }
      } catch (e) { console.warn('[graph_ingest] amanda insurance RFP skipped:', e.message); }
    }

    if (!draft && !ppNotice && !light && email.direction === 'inbound'
        && String(mailbox).toLowerCase() === String(require('./graph_send').AMANDA_MAILBOX || '').toLowerCase()) {
      try {
        const { draftAmandaStaffAssist, isStaffAskingForHelp } = require('../community/amanda_staff_assist');
        if (isStaffAskingForHelp(email)) {
          const nm = await resolveNames(res.contact_id, res.community_id);
          // Phase 2B (Issue #29): operational staff requests go through the shared Amanda
          // request contract (channel 'email', one model call max); the result is still a
          // pending draft for review. Nothing is sent from here.
          const d = await draftAmandaStaffAssist({ email: { ...email, mailbox: email.mailbox || mailbox }, communityName: nm.communityName,
            contract: { supabase, communityId: res.community_id || null } });
          if (d && !d.draftable && /draft_unreadable|empty_draft/.test(String(d.reason || ''))) _draftFailed('amanda staff assist', d.reason);
          if (d && d.draftable) {
            draft = { subject: d.subject, body: d.body, careful: !!d.careful, status: 'pending',
                      persona: 'amanda', review_hint: d.review_hint || null };
            if (d.amanda_request) draft.amanda_request = d.amanda_request;   // objective / intent: the send links back to the work
            if (d.answer_engine) Object.assign(draft, require('../team/inbox_answer').draftFields(d));   // records evidence + hold for the send gate
            // No automatic send for external mail (Ed 2026-10-22). Internal correspondence is answered
            // under Ed's standing authority of 2026-11-28 (lib/amanda/internal_replies, after the insert).
            console.log('[graph_ingest] amanda helped ' + email.sender_email + ' (' + d.assist_type + ')');
          }
          // ONE Amanda memory (Ed 2026-11-28): what Ed tells her by email is kept the same way as what
          // he tells her by voice (lib/amanda/context rememberFrom, channel 'email'). Fire and forget:
          // a memory failure never touches the reply.
          if (String(email.sender_email || '').trim().toLowerCase() === require('../auth/owner_email').OWNER_EMAIL) {
            (async () => {
              const AC = require('../amanda/context');
              const ownerId = await AC.ownerUserId(supabase);
              const body = String(email.body_full || email.body || email.body_preview || '').slice(0, 12000);
              const transcript = `Ed (email, subject "${String(email.subject || '').slice(0, 200)}"): ${body}${d && d.body ? `\nAmanda (reply draft): ${String(d.body).slice(0, 3000)}` : ''}`;
              const Anthropic = require('../ai/anthropic');
              const r = await AC.rememberFrom(supabase, new Anthropic(), { ownerUserId: ownerId, transcript, sourceChannel: 'email', attribution: { email_id: email.id || null } });
              console.log('[graph_ingest] amanda memory from owner email', JSON.stringify({ kept: r.kept, done: r.done, error: r.error }));
            })().catch((e) => console.warn('[graph_ingest] amanda owner-email memory skipped:', e.message));
          }
        }
      } catch (e) { _draftFailed('amanda staff assist', e); }
    }

    if (!draft && !ppNotice && !light && !handoff.wants && email.direction === 'inbound'
        && String(mailbox).toLowerCase() === String(require('./graph_send').AMANDA_MAILBOX || '').toLowerCase()) {
      try {
        const { draftAmandaReply } = require('../community/amanda_reply');
        const nm = await resolveNames(res.contact_id, res.community_id);
        const d = await draftAmandaReply({ email, supabase, propertyId: res.property_id, communityId: res.community_id, contactName: nm.contactName, communityName: nm.communityName });
        if (d && d.draftable) draft = { subject: d.subject, body: d.body, careful: !!d.careful, status: 'pending', persona: 'amanda', review_hint: d.review_hint || null, disposition: d.disposition || null, confidence: d.confidence || null, disposition_reason: d.disposition_reason || null };
      } catch (e) { _draftFailed('amanda draft', e); }
    }

    // No auto-draft for: the General inbox (solicitations/junk), spam, OR
    // vendor/AP mail — a bill or payment confirmation gets FILED (to Payables or
    // the GL), not answered. Ed drafts those on demand. Real front-office / ACC /
    // DRV mail drafts — UNLESS they asked for a person. INTERNAL staff mail now
    // auto-drafts too (Ed 2026-07-23: "turn on auto-drafting for internal"), so a
    // teammate emailing an AI member gets a reply waiting for review.
    // The resident's language for THIS message (detected below or already stored
    // on their contact). Used to route front-office mail to the matching-language
    // face — Spanish -> Isabella, Mandarin -> Mei, Hindi -> Priya — so the same
    // resident consistently hears from one person. Declared out here so the
    // persona stamp below can see it. (Ed 2026-09-13.)
    let residentLang = null;
    // Maggie (Business Development) drafts every verified prospective-management inquiry
    // through her own growth engine; a human reviews and releases it.
    if (!draft && !light && webInq && webInq.verified && webInq.owner === 'maggie' && webInq.intent !== 'vendor_solicitation') {
      try {
        const { OPS_CONFIGS } = require('../team/bedrock_ops_configs');
        const { draftBedrockOpsReply } = require('../team/bedrock_ops_reply');
        const ctx = [`Website inquiry from the bedrocktx.com Contact form (purpose: ${webInq.purpose}; ${webInq.intent === 'board_seeking_new_management' ? 'a board looking for new management' : 'a prospective management client'}).`,
          webInq.community ? `Community they named: ${webInq.community}.` : 'They did not name a community.', webInq.phone ? `Phone they gave: ${webInq.phone}.` : ''].filter(Boolean).join(' ');
        const d = await draftBedrockOpsReply(OPS_CONFIGS.maggie, { inbound: { subject: 'Inquiry from the Bedrock website', body: webInq.message, sender_name: webInq.name }, contactName: webInq.name, contextHint: ctx });
        if (d && d.draftable) draft = { subject: d.subject, body: d.body, careful: true, status: 'pending', persona: 'maggie', review_hint: [d.review_hint, 'Prospective management opportunity from the website.'].filter(Boolean).join(' · ') };
      } catch (e) { console.warn('[graph_ingest] maggie website draft skipped:', e.message); }
    }
    if (!light && !_formerClient && !handoff.wants && !_katStatements && !_katPayFiles && !_katConfirm && email.direction === 'inbound' && !['spam', 'other', 'vendor_financial', 'vendor_general'].includes(ex.classification) && !(webInq && !webInq.verified)) {
      try {
        const nm = await resolveNames(res.contact_id, res.community_id);
        // Internal mail: greet the SENDER (a teammate), not a homeowner the thread
        // happens to resolve to — Martha's "help me respond re James" must open
        // "Hi Martha", not "Hi James".
        const draftContactName = ex.classification === 'internal' ? (email.sender_name || nm.contactName) : nm.contactName;
        // DRV handoff to Miranda: if the sender's property has an OPEN enforcement
        // case and this reads like a response to it, Miranda drafts the reply
        // (careful, holds the decision) instead of Claire. Else Claire drafts.
        if (res.property_id) {
          try {
            const { findOpenCaseForProperty, looksLikeDrvResponse, draftMirandaReply } = require('../enforcement/drv_reply');
            const openCase = await findOpenCaseForProperty(res.property_id);
            if (openCase && looksLikeDrvResponse(email, ex.classification)) {
              const d = await draftMirandaReply({ email, contactName: nm.contactName, openCase });
              if (d && d.draftable) {
                draft = { subject: d.subject, body: d.body, careful: true, status: 'pending', persona: 'miranda' };
                drvContext = { persona: 'miranda', violation_id: openCase.id, community_id: openCase.community_id, current_stage: openCase.current_stage };
              }
            }
          } catch (e) { _draftFailed('miranda draft', e); }
        }
        // Auto-detect the resident's language from what they wrote and record it
        // on their contact (only when not already set), so replies — and later
        // the portal and voice — default to their language with no manual step.
        // Best-effort; never affects ingest. (Ed 2026-09-13.)
        if (res.contact_id) {
          try {
            const { data: _c } = await supabase.from('contacts').select('preferred_language').eq('id', res.contact_id).maybeSingle();
            if (_c && _c.preferred_language) {
              residentLang = _c.preferred_language;   // returning speaker — route by the stored preference
            } else if (_c) {
              const { detectLanguage } = require('./translate');
              const _lang = await detectLanguage(email.body_full || email.body_preview || email.subject || '');
              if (_lang && _lang !== 'en') {
                await supabase.from('contacts').update({ preferred_language: _lang }).eq('id', res.contact_id);
                console.log(`[graph_ingest] detected ${_lang}; set preferred_language for contact ${res.contact_id}`);
                residentLang = _lang;
              }
            }
          } catch (e) { console.warn('[graph_ingest] language detect skipped:', e.message); }
        }
        if (!draft && !ppNotice) {
          // force the draft for internal (the drafter otherwise skips it as a
          // no-reply class); other classes draft normally.
          // Draft AS the teammate who will own this email, so a specialist answers
          // in their own lane instead of speaking as the front office and handing
          // off to themselves. (Ed 2026-09-08.)
          let _draftPersona = 'claire';
          try { _draftPersona = require('./persona').personaForMessage({ mailbox: email.mailbox, classification: ex.classification, sender_email: email.sender_email, subject: email.subject, extracted: ex, resolved_vendor_id: res.vendor_id }); } catch (_) {}
          const d = await draftReply({ email: webInq && webInq.verified ? { ...email, sender_email: webInq.email, sender_name: webInq.name || email.sender_name } : email, classification: webInq && webInq.verified ? webInq.draft_classification : ex.classification, contactId: res.contact_id, propertyId: res.property_id, communityId: res.community_id, contactName: draftContactName, communityName: nm.communityName, force: ex.classification === 'internal', persona: _draftPersona });
          if (d.draftable) draft = { subject: d.subject, body: d.body, careful: d.careful, review_hint: d.review_hint || null, status: 'pending', persona: ex.classification === 'internal' ? (_draftPersona || 'claire') : undefined, generic_drafter: true, drafted_as: _draftPersona || null, ...(webInq && webInq.verified ? { web_inquiry: true } : {}) };
        }
      } catch (e) { _draftFailed('reply draft', e); /* best-effort: never fails ingest */ }
    }

    // Vendor accounting: resolve the community from the LEARNED map when triage
    // couldn't (by service account number, or a vendor that serves one
    // community), so the bill is pre-coded and can auto-record below.
    let vcMapping = null;
    if (!light && !ppNotice && email.direction === 'inbound' && ['vendor_financial', 'vendor_general'].includes(ex.classification)) {
      try {
        const { resolveMapping } = require('../ap/vendor_community');
        vcMapping = await resolveMapping({ accountNumber: ex.account_number, vendorId: res.vendor_id, vendorName: ex.vendor_name || email.sender_name });
        if (vcMapping.community_id && !res.community_id) { res.community_id = vcMapping.community_id; res.confidence = res.confidence === 'high' ? 'high' : 'medium'; }
      } catch (e) { console.warn('[graph_ingest] vendor-community resolve skipped:', e.message); }
    }

    // Vendor payment FOLLOW-UP: is this a chase (not a new bill), and if so what
    // is the bill's live AP status? Surface urgency + the history so the operator
    // answers at a glance — already paid / awaiting approval / on hold / not on
    // file. (Ed 2026-07-20.)
    let followUp = { is_follow_up: false }, chasedInvoice = null, alreadyPaid = null;
    if (!light && !ppNotice && email.direction === 'inbound' && ['vendor_financial', 'vendor_general'].includes(ex.classification)) {
      try {
        const fu = require('../ap/followup');
        followUp = fu.detectFollowUp({ subject: email.subject, body: email.body_full || email.body_preview });
        if (followUp.is_follow_up) {
          chasedInvoice = await fu.matchChasedInvoice(supabase, { communityId: res.community_id, vendorId: res.vendor_id, accountNumber: ex.account_number, invoiceNumber: ex.invoice_number || null });
        }
        // "Did we already pay this?" — flag a bill whose amount already posted as
        // paid on this account recently, so no one double-pays a utility.
        const { singleAmountCents } = require('../accounting/record_vendor_payment');
        const amt = singleAmountCents(ex.amounts);
        if (amt) { const ap = await fu.checkAlreadyPaid(supabase, { communityId: res.community_id, vendorId: res.vendor_id, accountNumber: ex.account_number, amountCents: amt }); if (ap && ap.already_paid) alreadyPaid = ap; }
      } catch (e) { console.warn('[graph_ingest] follow-up detect skipped:', e.message); }
    }

    // Our OWN automated confirmations (submission receipts, portal notifications
    // from no-reply@bedrocktxai.com / bedrocktx.com) loop back into monitored
    // mailboxes and never need review — auto-file them so they don't clog a
    // teammate's inbox. (Ed 2026-07-22: 27 "Got it — new construction submission
    // received" builder receipts were sitting in Annie's queue.)
    const _ownAutomated = /(no-?reply|do-?not-?reply|noreply)@(bedrocktxai|bedrocktx)\.com/i.test(email.sender_email || '');

    // ACC: if this reply tells the homeowner the architectural application is
    // attached, actually STAGE the community's verified-blank form onto the draft
    // now — so the claim is true and durable: visible on the card, survives a
    // reload, and sends. Never claim an attachment we don't stage (the 9/8 scar;
    // the re-draft path re-opened it, Ed 2026-09-10). getArcApplicationForm fails
    // closed, so if there's no verified blank we stage nothing.
    if (draft && ex.classification === 'acc_request' && res.community_id
        && /\b(attach|application|the form)\b/i.test(draft.body || '')) {
      try {
        const { stageArcFormAttachment } = require('./arc_application');
        const att = await stageArcFormAttachment(res.community_id);
        if (att) draft.attachments = [att];
      } catch (e) { console.warn('[graph_ingest] ARC form staging skipped:', e.message); }
    }

    // Completion acknowledgment from a real person ("you're all set", "good to
    // go", "it's set up") -> draft a brief thank-you for review, so it's a
    // one-click close-the-loop instead of vanishing into Handled. Never auto-
    // sends; the detector vetoes bots and anything still asking us for action.
    // (Ed 2026-09-11: "should we thank her once she says it's complete" — yes,
    // selectively.)
    try {
      const { isCompletionAck, draftThankYouBody } = require('./completion_thanks');
      // Never over Amanda's draft: hers answers the person with the thread and Board
      // context and runs the reply-focus check. The template replaced her reply to
      // Kevin Thoms with "We're all set on our end" (Ed 2026-10-16).
      if (!ppNotice && isCompletionAck(email) && !(draft && draft.persona === 'amanda')) {
        draft = {
          subject: email.subject || 'Re: your message',
          body: draftThankYouBody(email),
          careful: false, status: 'pending',
          persona: (draft && draft.persona) || undefined,
          review_hint: 'Completion confirmed — a brief thank-you is drafted. Send it to close the loop, or dismiss.',
        };
      }
    } catch (e) { console.warn('[graph_ingest] completion thank-you skipped:', e.message); }

    // ROUTE ON THE INTENDED RESPONSE (Ed 2026-12-01, lib/team/reply_route): mail from a Bedrock sender to an AI
    // teammate that has external recipients, or asks the teammate to respond to someone outside Bedrock, goes to
    // the external reply path (drafted to them, staged in the Draft Queue for approval, tracked) after the row is
    // stored. The teammate's own draft stays on the message as its internal notes, never sent to the sender.
    let _route = null;
    const _routePersona = !light && email.direction === 'inbound' ? _teammate : null;
    if (_routePersona && !ppNotice && !handoff.wants) {
      try { _route = require('../team/reply_route').decideRoute({ email: { ...email, mailbox, extracted: { recipients: email.recipients_full } }, persona: _routePersona }); }
      catch (e) { console.warn('[graph_ingest] reply route not decided:', e.message); }
      if (_route && _route.kind === 'external_reply') {
        console.log('[graph_ingest] external reply route', JSON.stringify({ mailbox, persona: _routePersona, to: _route.to, cc: _route.cc, reason: _route.reason }));
        if (draft) draft = { ...draft, route: { kind: _route.kind, to: _route.to, cc: _route.cc, reason: _route.reason }, review_hint: [`EXTERNAL REPLY ROUTE: the reply to ${_route.to.join(', ')} is prepared in the Draft Queue; this draft is ${draft.persona || _routePersona}'s internal notes`, draft.review_hint].filter(Boolean).join(' · ') };
      }
    }

    // Website inquiry drafts go to the SUBMITTER, under a customer-facing subject.
    if (draft && webInq && webInq.verified) {
      draft = { ...draft, to: webInq.email, subject: require('./website_inquiry').REPLY_SUBJECT,
        review_hint: [draft.review_hint, webInq.hint].filter(Boolean).join(' · ') || null };
    }
    const row = {
      mailbox: email.mailbox, graph_id: email.graph_id, internet_message_id: email.internet_message_id,
      conversation_id: email.conversation_id, direction: email.direction, sender_email: email.sender_email,
      sender_name: email.sender_name, recipients: email.recipients, subject: email.subject,
      body_preview: email.body_preview,
      // body_full was COMPUTED in mapGraphMessage and then never written (Ed
      // 2026-08-20). Drafts made during the ingest run saw the whole email
      // because it was still in memory, but everything that read the message
      // back afterwards — a redraft, Amanda's or Kat's review, Tessa's search,
      // any diagnostic — got body_preview, which Graph caps at 255 characters.
      //
      // 94% of inbound mail had no stored body: 3 of 109 in June, 53 of 549 in
      // July, 3 of 317 in August. Martha's forward to Amanda is 23,933
      // characters from Graph and 255 in our table, so the thread she wanted
      // help replying to was simply not there.
      //
      // The nastiest part is that it never looked broken: a model handed the
      // first 255 characters still writes fluent, confident, plausible prose.
      body_full: email.body_full || null,
      received_at: email.received_at, sent_at: email.sent_at, has_attachments: email.has_attachments,
      classification: ex.classification, classification_confidence: ex.classification_confidence || 'low', ai_summary: ex.summary || null,
      extracted: { recipients: email.recipients_full || undefined, inline_images: (email.inline_images || []).length ? email.inline_images : undefined, attachment_names: (email.attachment_names || []).length ? email.attachment_names : undefined,
        reply_route: _route ? { kind: _route.kind, to: _route.to, cc: _route.cc, reason: _route.reason, instruction: _route.instruction, unresolved: _route.unresolved.length ? _route.unresolved : undefined } : undefined,
        draft_failures: _draftFailures.length ? _draftFailures : undefined, requested_action: ex.requested_action, community_hint: ex.community_hint, person_names: ex.person_names, addresses: ex.addresses, amounts: ex.amounts, ticket_ref: ex.ticket_ref, vendor_name: ex.vendor_name, account_number: ex.account_number || null, backfill: !!light, draft, drv: drvContext, wants_human: handoff.wants ? { matched: handoff.matched, at: new Date().toISOString() } : null, follow_up: followUp.is_follow_up ? { urgency: followUp.urgency, chased: chasedInvoice } : null, already_paid: alreadyPaid || null, positive_pay: ppNotice ? (ppReview || { pending_review: true }) : undefined },
      community_id: res.community_id, resolved_contact_id: res.contact_id, resolved_property_id: res.property_id, resolved_vendor_id: res.vendor_id,
      resolution_confidence: res.confidence, resolution_candidates: res.candidates,
      // Someone asking for a person never sits in 'new' — a human must see it.
      triage_status: ppNotice ? (ppReview && ppReview.routine ? 'linked' : 'needs_review') : _ownAutomated ? 'dismissed' : (ex.is_spam ? 'spam' : (handoff.wants ? 'needs_review' : (res.confidence === 'high' ? 'linked' : (res.candidates.length ? 'needs_review' : 'new')))),
      priority: handoff.wants ? 'high' : (followUp.is_follow_up && followUp.urgency === 'high' ? 'high' : (ex.priority || 'normal')),
    };
    // Website inquiries and classifier failures are never silently dismissed: they stay in the
    // review queue with the inquiry record / the failure on the row.
    if (ex.website_inquiry) row.extracted = { ...row.extracted, website_inquiry: ex.website_inquiry, ...(ex.ai_classification ? { ai_classification: ex.ai_classification } : {}) };
    if (classificationError) row.extracted = { ...row.extracted, classification_error: classificationError };
    if ((ex.website_inquiry || classificationError) && ['new', 'linked', 'spam', 'dismissed'].includes(row.triage_status)) row.triage_status = 'needs_review';
    // Stamp the owning AI team member (Claire/Emma/Annie/Miranda) for the roster.
    // NEVER leave persona unset: an inbound with no owner is invisible in every
    // teammate's inbox and falls on the floor — the exact thing Ed is closing off
    // ("everything other than staff email should go to some AI team inbox"). On any
    // routing error, land it in the general catch-all so a human still sees it.
    try { row.persona = require('./persona').personaForMessage(row) || 'general'; } catch (_) { row.persona = 'general'; }
    // Language face: a GENERAL front-office message from a Spanish/Mandarin/Hindi
    // resident goes to that language's face so they consistently hear from one
    // person. Only overrides the front-office default (Claire) — a specialist
    // lane (ACC->Annie, DRV->Miranda, AP->Emma) keeps its owner and still replies
    // in the resident's language via the translate-at-send bridge. (Ed 2026-09-13.)
    if (row.persona === 'claire' && residentLang) {
      const LANG_FACE = { es: 'isabella', zh: 'mei', hi: 'priya' };
      if (LANG_FACE[residentLang]) row.persona = LANG_FACE[residentLang];
    }
    // THREAD CONTINUITY. A reply inherits whoever already owns its conversation, so
    // a homeowner is never bounced between teammates as the content classifier
    // shifts mid-thread. Ed 2026-09-07: Noreen wrote to Claire and got Claire, then
    // her follow-up classified as an ACC request and was pulled into Annie's queue —
    // three different names on one simple question. The owner is whoever ACTUALLY
    // engaged the thread first: prefer the earliest teammate who SENT a reply, else
    // the earliest working-persona message. Owner-private (tessa) and the general
    // catch-all never claim or get overridden here.
    try {
      // Direct mailbox identity is not overridden by thread continuity either: a
      // reply sent TO Amanda's own mailbox stays Amanda's even if an earlier message
      // in the thread was filed under someone else. (Ed 2026-10-06, Canyon Gate.)
      const _direct = require('./persona').directIdentityPersona(row.mailbox);
      if (row.conversation_id && row.persona !== 'tessa' && row.persona !== 'general' && !(_direct && _direct === row.persona)) {
        const { data: prior } = await supabase.from('email_messages')
          .select('persona, direction, received_at, created_at')
          .eq('conversation_id', row.conversation_id).not('persona', 'is', null)
          .order('received_at', { ascending: true }).limit(30);
        const working = (p) => p && p !== 'general' && p !== 'tessa';
        const rows = prior || [];
        const owner = (rows.find((p) => p.direction === 'outbound' && working(p.persona)) || {}).persona
          || (rows.find((p) => working(p.persona)) || {}).persona;
        if (owner && owner !== row.persona) row.persona = owner;
      }
    } catch (_) { /* continuity is best-effort — never block ingest */ }
    if (ppNotice) row.persona = 'kat';   // Positive Pay is the accounting manager's, in any mailbox or thread
    if (_katStatements) { row.persona = 'kat'; row.extracted = { ...row.extracted, bank_statement_intake: { status: 'queued', at: new Date().toISOString() } }; }
    if (_katPayFiles) { row.persona = 'kat'; row.extracted = { ...row.extracted, payment_file_intake: { status: 'queued', at: new Date().toISOString() } }; }
    // Idempotent by internet_message_id (partial unique index on graph_id can't
    // be targeted by upsert, so delete-then-insert on the stable id).
    if (row.internet_message_id) await supabase.from('email_messages').delete().eq('internet_message_id', row.internet_message_id).eq('mailbox', row.mailbox);
    const { data: ins, error } = await supabase.from('email_messages').insert(row).select('id').single();
    if (error) return { r: 'skipped' };
    const insId = ins && ins.id;

    let _threadLink = null;
    // TWO-WAY MESSAGING (Ed 2026-12-04): a homeowner's emailed reply to a portal conversation joins that
    // conversation, so the portal, the hub and Homeowner 360 show it once (lib/comms/threads). Matched by
    // the conversation of the notification we sent (or a registered correlator); only the conversation's
    // own homeowner is ever added. No model call. Best-effort: never blocks ingest.
    if (insId && email.direction === 'inbound' && !ex.is_spam && row.conversation_id) {
      try {
        const _mb = row.mailbox || mailbox;
        const lk = _threadLink = await require('../comms/threads').linkInboundEmail(supabase, { ...row, id: insId, mailbox: _mb },
          { loadHeaders: row.graph_id ? require('./website_inquiry').graphHeaderFetcher(_mb, row.graph_id) : null });
        if (lk.linked) console.log(`[graph_ingest] ${insId} joined portal conversation ${lk.thread_id}`);
        else if (lk.reason === 'sender_not_owner') console.log(`[graph_ingest] ${insId} is on portal conversation ${lk.thread_id} but not from its homeowner; left in the hub`);
      } catch (e) { console.warn('[graph_ingest] portal conversation link failed (the email is in the hub):', e.message); }
    }

    // WEBSITE INQUIRIES (Ed 2026-12-05): a verified inquiry is owned until it is resolved. ONE objective for the
    // assigned teammate (row.persona), accountable Amanda, closed only on evidence of a reply or a recorded reason
    // (lib/team/website_inquiry_watch). Never for a former client or an inquiry older than seven days. Nothing is sent.
    if (insId && email.direction === 'inbound' && ex.website_inquiry && ex.website_inquiry.verified) {
      try {
        const wo = await require('../team/website_inquiry_watch').openFor(supabase, { ...row, id: insId });
        if (wo.opened) console.log(`[graph_ingest] website inquiry ${insId}: objective ${wo.objective_id} for ${row.persona}`);
        else if (wo.reason !== 'already_open') console.log(`[graph_ingest] website inquiry ${insId}: no objective (${wo.reason}${wo.detail ? `: ${wo.detail}` : ''})`);
      } catch (e) { console.warn('[graph_ingest] website inquiry objective not opened (Amanda\'s sweep opens it):', e.message); }
    }
    // A staff member's answer to a teammate's information request on a website inquiry (lib/team/internal_request):
    // linked back to the inquiry, and the teammate is prompted to answer the sender. Best-effort; Amanda's sweep is the backstop.
    if (insId && email.direction === 'inbound' && /@bedrocktx\.com$/i.test(String(row.sender_email || ''))) {
      try {
        const ia = await require('../team/website_inquiry_watch').onInbound(supabase, { ...row, id: insId });
        if (ia.answered) console.log(`[graph_ingest] ${insId} answered ${ia.answered} website inquiry information request(s)`);
      } catch (e) { console.warn('[graph_ingest] information request answer not linked (Amanda\'s sweep links it):', e.message); }
    }

    // A homeowner reporting a payment error (charged twice, unauthorized, wrong amount, not applied; Ed's payment
    // terms 6.1-6.4) becomes ONE Kat objective per message with the payment linked (lib/payments/payment_exceptions).
    // The reply itself is the existing draft above. Best-effort: never blocks ingest.
    if (insId && !light && email.direction === 'inbound' && !ex.is_spam && !['internal', 'vendor_financial', 'vendor_general', 'spam'].includes(ex.classification) && (res.property_id || res.contact_id)) {
      try {
        const pr = await require('../payments/payment_exceptions').routeEmailReport(supabase, { email_id: insId, subject: row.subject, body: email.body_full || email.body || email.body_preview || '',
          community_id: res.community_id || null, property_id: res.property_id || null, contact_id: res.contact_id || null, sender_email: email.sender_email || null });
        if (pr.action !== 'not_a_report') console.log(`[graph_ingest] payment problem report ${insId}: ${pr.action} ${pr.objective_id || ''}`);
      } catch (e) { console.warn('[graph_ingest] payment problem report not routed to Kat:', e.message); }
    }

    // Positive Pay on arrival (Ed 2026-11-04): Kat's watch runs now for the notice (or the bank's
    // reply) instead of waiting for a scheduler tick, so an exception reaches Ed at once. Its own
    // record keeps each alert to once. Best-effort: never blocks ingest.
    if (insId && !light && email.direction === 'inbound' && /positive pay/i.test(String(row.subject || ''))) {
      try { await require('../banking/positive_pay_watch').tick({ supabase }); }
      catch (e) { console.warn('[graph_ingest] positive pay watch on arrival failed (the cutoff slots still run):', e.message); }
    }

    // VIGILANCE (Ed 2026-10-14): every inbound message is compared with the established record
    // (recipients on a recurring series, payment-instruction changes, lookalike senders, amounts)
    // and anything material is investigated, assessed, acted on within the owner's permissions,
    // escalated only when needed, and tracked to completion on the objectives spine. Prepared
    // correspondence waits for a person's approval. Best-effort: never blocks ingest.
    let _vigilanceFlagged = false;
    if (insId && !light && email.direction === 'inbound') {
      try {
        const vr = await require('../vigilance/engine').evaluate(supabase, { ...row, id: insId });
        _vigilanceFlagged = vr.results.some((x) => !x.reattached);
        const vpatch = { ...(row.extracted || {}), vigilance_checked_at: vr.checked_at, vigilance: vr.results.map((x) => ({ detector: x.signal.detector, case_id: x.case_id, reattached: !!x.reattached })) };
        if (vr.draft && !draft) vpatch.draft = vr.draft;
        await supabase.from('email_messages').update({ extracted: vpatch, ...(vr.results.some((x) => !x.reattached) ? { triage_status: 'needs_review' } : {}) }).eq('id', insId);
        if (vr.errors.length) console.warn('[graph_ingest] vigilance detector errors:', vr.errors.join('; '));
      } catch (e) { console.warn('[graph_ingest] vigilance skipped:', e.message); }
    }

    // AMANDA'S STANDING AUTHORITY FOR INTERNAL CORRESPONDENCE (Ed 2026-11-28): a routine email to
    // Amanda from a Bedrock employee or AI teammate is answered by Amanda without waiting for Ed,
    // through the Issue #29 receipt machinery, when the sender, restricted-topic screen and send
    // check all pass (lib/amanda/internal_replies). Anything else stays a pending draft. Runs after
    // the row exists, off the ingest critical path; never blocks or fails ingest.
    // The external reply path (see ROUTE above): drafted to the external people, staged in the Draft Queue for
    // approval and tracked as a held item. Off the ingest critical path; never blocks or fails ingest.
    if (insId && !_formerClient && _route && _route.kind === 'external_reply' && _routePersona) {
      setImmediate(async () => {
        // Information only (Ed 2026-12-02): on a thread marked information-only, or a message on which the teammate is only
        // copied for information, no external reply is drafted or staged. Copied but asked by name still goes to a person.
        try {
          const CA = require('../team/correspondence_authority');
          if (CA.ROLES[_routePersona]) {
            const ownR = _routePersona === 'amanda' ? require('./graph_send').AMANDA_MAILBOX : require('./graph_send').personaMailbox(_routePersona);
            const io = await CA.informationOnly(supabase, { persona: _routePersona, mailbox: ownR, inbound: { ...row, id: insId, mailbox: row.mailbox || mailbox } });
            if (io && io.route !== 'person') { console.log(`[graph_ingest] external reply route skipped ${insId} (${_routePersona}): ${io.why}`); return; }
          }
        } catch (e) { console.warn('[graph_ingest] information-only check failed before the external route:', e.message); }
        try {
          const notes = draft ? [`${draft.persona || _routePersona}'s internal reply draft (to the sender): ${String(draft.body || '').slice(0, 3000)}`, draft.evidence ? `Records: ${String(draft.evidence).slice(0, 2000)}` : null].filter(Boolean).join('\n') : '';
          const r = await require('../team/external_reply').prepareExternalReply({ supabase, persona: _routePersona, email: { ...row, id: insId, mailbox: row.mailbox || mailbox }, route: _route, notes,
            instructionText: require('../community/amanda_staff_assist').requestTextFrom(email),
            deps: { workObjectiveId: (draft && draft.answer_engine && draft.answer_engine.request && draft.answer_engine.request.objective_id) || null } });
          console.log(`[graph_ingest] external reply ${insId}: ${r.action}${r.draft_queue_id ? ' draft ' + r.draft_queue_id : ''} (${r.reason || ''})`);
          const { data: cur } = await supabase.from('email_messages').select('extracted').eq('id', insId).maybeSingle();
          await supabase.from('email_messages').update({ triage_status: 'needs_review', extracted: { ...((cur && cur.extracted) || {}), external_reply: { at: new Date().toISOString(), action: r.action, draft_queue_id: r.draft_queue_id || null, held_objective_id: (r.held && r.held.objective_id) || null, reason: r.reason || null } } }).eq('id', insId);
        } catch (e) {
          console.warn('[graph_ingest] external reply path failed:', e.message);
          await require('../team/held_replies').recordHeld(supabase, { email: { ...row, id: insId }, persona: _routePersona, kind: 'failed', reasons: [`external reply path failed: ${e.message}`], route: _route });
        }
      });
    }

    // A DRAFTER THAT FAILED with nothing drafted (draft_unreadable, an exception) is an open item for the teammate,
    // never a silent needs_review (Ed 2026-12-01, lib/team/held_replies).
    if (insId && !light && email.direction === 'inbound' && !draft && _draftFailures.length && !_ownAutomated && !ex.is_spam) {
      setImmediate(() => require('../team/held_replies').recordHeld(supabase, { email: { ...row, id: insId }, persona: _routePersona || row.persona || 'general', kind: 'failed', reasons: _draftFailures.map((f) => `${f.drafter}: ${f.error}`) })
        .catch((e) => console.warn('[graph_ingest] failed-draft item not recorded:', e.message)));
    }

    if (insId && !light && !_formerClient && !_vigilanceFlagged && !(_route && _route.kind === 'external_reply') && email.direction === 'inbound' && ex.classification === 'internal' && draft && draft.persona && !draft.generic_drafter
        && !require('../amanda/internal_replies').NEVER_SENDS.includes(draft.persona)
        && String(row.mailbox || mailbox).toLowerCase() === String(draft.persona === 'amanda' ? require('./graph_send').AMANDA_MAILBOX : require('./graph_send').personaMailbox(draft.persona)).toLowerCase()) {
      setImmediate(async () => {
        try {
          const r = await require('../amanda/internal_replies').handleInternal({ supabase, inbound: { ...row, id: insId, mailbox: row.mailbox || mailbox }, draft });
          console.log(`[graph_ingest] amanda internal reply ${insId}: ${r.action}${r.reasons && r.reasons.length ? ' (' + r.reasons.join('; ') + ')' : ''}`);
        } catch (e) { console.warn('[graph_ingest] amanda internal reply skipped (stays a draft):', e.message); }
      });
    }

    // A GENERIC DRAFT IN AN AI TEAMMATE'S MAILBOX IS NEVER SILENT (Ed 2026-12-03): internal mail the teammate's working
    // engine did not answer (the generic drafter wrote it) becomes a held item she owns, under Amanda's oversight.
    if (insId && !light && _teammate && email.direction === 'inbound' && ex.classification === 'internal' && draft && draft.generic_drafter && !_ownAutomated
        && !require('../amanda/internal_replies').NEVER_SENDS.includes(_teammate)) {
      setImmediate(() => require('../team/held_replies').recordHeld(supabase, { email: { ...row, id: insId, mailbox: row.mailbox || mailbox }, persona: _teammate, kind: 'held',
        reasons: [`the generic drafter answered, not ${_teammate}'s working engine; nothing was sent`] }).catch((e) => console.warn('[graph_ingest] generic-draft held item not recorded:', e.message)));
    }

    // EVERY OUTSIDE REPLY IS DECIDED, NONE WAITS UNSEEN (Ed 2026-12-01). A teammate's reply to mail from outside
    // Bedrock (not the internal gate, not the external route above):
    //   * ROUTINE BUSINESS CORRESPONDENCE (lib/team/correspondence_authority): in a teammate's role, her own mailbox,
    //     her own drafter -> internal_replies.handleExternal sends it under her standing authority when the
    //     restricted-content screen and the send check pass, and queues what it holds (reasons attached);
    //   * everything else, or before the authority is granted / when it is switched off, is queued for approval
    //     (lib/team/held_replies.queueForApproval): Draft Queue row + owned item + escalation.
    // Off the ingest critical path; never blocks or fails ingest.
    if (insId && !light && !_formerClient && _teammate && email.direction === 'inbound' && ex.classification !== 'internal' && !['acc_request', 'spam'].includes(ex.classification)
        && !(_route && _route.kind === 'external_reply') && draft && draft.status === 'pending' && String(draft.body || '').trim() && !drvContext && !ppNotice && !_ownAutomated
        && !require('../amanda/internal_replies').AUTO_SUBJECT.test(String(email.subject || '').trim()) && !/^(mailer-daemon|postmaster)@/i.test(String(email.sender_email || ''))) {
      setImmediate(async () => {
        const persona = draft.persona || _teammate;
        const inbound = { ...row, id: insId, mailbox: row.mailbox || mailbox, classification: ex.classification };
        try {
          const own = String(persona === 'amanda' ? require('./graph_send').AMANDA_MAILBOX : require('./graph_send').personaMailbox(persona)).toLowerCase();
          if (!_vigilanceFlagged && !draft.generic_drafter && require('../team/correspondence_authority').ROLES[persona] && String(inbound.mailbox).toLowerCase() === own) {
            const r = await require('../amanda/internal_replies').handleExternal({ supabase, inbound, draft: { ...draft, persona } });
            console.log(`[graph_ingest] routine correspondence ${insId} (${persona}): ${r.action}${r.reasons && r.reasons.length ? ' (' + r.reasons.join('; ') + ')' : ''}`);
            if (r.action !== 'skipped') return;   // sent, held (queued with its reasons) or no reply needed
          }
        } catch (e) { console.warn('[graph_ingest] routine correspondence failed (queued for approval):', e.message); }
        // Information only (Ed 2026-12-02): kept, never queued as a reply either.
        try {
          const own2 = persona === 'amanda' ? require('./graph_send').AMANDA_MAILBOX : require('./graph_send').personaMailbox(persona);
          const io = await require('../team/correspondence_authority').informationOnly(supabase, { persona, mailbox: own2, inbound });
          if (io && io.route !== 'person') { console.log(`[graph_ingest] information only ${insId} (${persona}): ${io.why}; kept, no reply queued`); return; }
        } catch (e) { console.warn('[graph_ingest] information-only check failed (queued for approval):', e.message); }
        const r = await require('../team/held_replies').queueForApproval(supabase, { email: inbound, draft: { ...draft, persona }, persona, reasons: [`reply to ${email.sender_email} (outside Bedrock); external mail needs approval`] });
        console.log(`[graph_ingest] approval queue ${insId}: ${r.action}${r.draft_queue_id ? ' draft ' + r.draft_queue_id : ''}${r.error ? ' (' + r.error + ')' : ''}`);
      });
    }

    // CLAIRE ANSWERS HOMEOWNER EMAIL (Ed 2026-12-04: "Extend Claire's routine correspondence authority to homeowner
    // emails as originally authorized, using the same safeguards as portal correspondence."). Claire's mailbox is not a
    // teammate inbox, so the branch above never sees it; lib/comms/claire_email applies the portal's safeguards and the
    // same routine-correspondence gate. Off the ingest critical path.
    if (insId && !light && !_teammate && email.direction === 'inbound' && ex.classification === 'homeowner_request' && draft && !draft.web_inquiry
        && !_vigilanceFlagged && !(_route && _route.kind === 'external_reply') && !drvContext && !ppNotice && !_ownAutomated
        && !require('../amanda/internal_replies').AUTO_SUBJECT.test(String(email.subject || '').trim()) && !/^(mailer-daemon|postmaster)@/i.test(String(email.sender_email || ''))) {
      const _ce = require('../comms/claire_email');
      const _inb = { ...row, id: insId, mailbox: row.mailbox || mailbox, classification: ex.classification, identified_by_email: require('../identity_safety').mayEnrichFromMessage(res) };
      if (_ce.eligible({ inbound: _inb, draft })) {
        setImmediate(() => _ce.respond(supabase, { inbound: _inb, draft })
          .then((r) => console.log(`[graph_ingest] claire email ${insId}: ${r.action}${r.reasons && r.reasons.length ? ' (' + r.reasons.join('; ') + ')' : ''}`))
          .catch((e) => console.warn('[graph_ingest] claire email skipped:', e.message)));
      }
    }

    // Capture the sender's own contact details (their email + the phone in their
    // signature) onto their record when we're SURE who they are (high-confidence
    // link). Enriches the 360 from what the homeowner told us — never on
    // medium/low (uncertain identity), never on the historical backfill.
    // Issue #15: only when the sender was identified by their exact email on file; a
    // name-based "high" match never writes contact details onto someone.
    if (insId && !light && email.direction === 'inbound' && require('../identity_safety').mayEnrichFromMessage(res)) {
      try {
        const { enrichContactFromEmail } = require('./contact_enrich');
        await enrichContactFromEmail(supabase, res.contact_id, { email: email.sender_email, phone: ex.sender_phone });
      } catch (_) { /* enrichment best-effort */ }
    }

    let invoices = 0, acc = 0, drv = 0, autoGl = 0, filed = 0;
    // HANDS-OFF RECORDING: an exact service-account match to a mapping Ed already
    // TAUGHT (high confidence) records the payment to the GL by itself, flagged
    // needs_review. First-time vendors/accounts are NOT auto-posted — they stay
    // as an exception for Ed to code, and that coding teaches the map. So nothing
    // auto-posts that Ed hasn't coded once. (system-as-operator / single-teacher.)
    // Only from an email that SAYS a payment was made, never from a request to
    // process a bill (Issue #14: three Cinco MUD invoices posted $1.00 "payments"
    // and skipped Payables). A blocked one flows on to AP intake below.
    let payGate = { ok: false };
    if (insId && vcMapping && vcMapping.confidence === 'high' && vcMapping.gl_account_id && ex.classification === 'vendor_financial') {
      const { paymentConfirmationGate } = require('../accounting/payment_confirmation');
      payGate = paymentConfirmationGate({ subject: email.subject, body: email.body_full || email.body_preview, from: email.sender_email, hasAttachments: email.has_attachments });
      if (!payGate.ok) console.log(`[graph_ingest] auto-record declined for "${String(email.subject || '').slice(0, 50)}": ${payGate.reason}`);
    }
    if (payGate.ok) {
      try {
        const { recordVendorPaymentToGL, singleAmountCents } = require('../accounting/record_vendor_payment');
        const cents = singleAmountCents(ex.amounts);
        if (cents && res.community_id) {
          const out = await recordVendorPaymentToGL({
            communityId: res.community_id, amountCents: cents, glAccountId: vcMapping.gl_account_id,
            vendorId: res.vendor_id, vendorName: ex.vendor_name || email.sender_name,
            description: `Auto: ${email.subject || 'Vendor payment'}`,
            postingDate: (email.received_at ? String(email.received_at).slice(0, 10) : undefined),
            sourceRef: `email:${email.graph_id || insId}`, notes: 'Auto-recorded from a learned vendor mapping. Flagged for month-end review.',
          });
          if (out.error === 'open_payable') {
            const bills = (out.invoices || []).map((i) => ({ invoice_id: i.id, vendor: i.vendors && i.vendors.name, invoice_number: i.vendor_invoice_number, invoice_date: i.invoice_date, total_cents: i.total_cents }));
            console.log(`[graph_ingest] auto-record held: "${String(email.subject || '').slice(0, 50)}" pays an open bill in Payables (${bills.length})`);
            await supabase.from('email_messages').update({ triage_status: 'needs_review', extracted: { ...row.extracted, auto_gl_held: { reason: 'open_payable', amount_cents: cents, bills, at: new Date().toISOString(), next: 'Record this payment on the bill in Payables (Mark paid, ACH) so the bill clears; do not post it to expense.' } } }).eq('id', insId);
          }
          if (out.error === 'paid_in_payables') {
            const pays = (out.payments || []).map((p) => ({ ap_payment_id: p.id, vendor: p.vendors && p.vendors.name, payment_date: p.payment_date, method: p.payment_method, amount_cents: p.amount_cents }));
            console.log(`[graph_ingest] auto-record held: "${String(email.subject || '').slice(0, 50)}" matches a payment already recorded in Payables (${pays.length})`);
            await supabase.from('email_messages').update({ triage_status: 'needs_review', extracted: { ...row.extracted, auto_gl_held: { reason: 'paid_in_payables', amount_cents: cents, payments: pays, at: new Date().toISOString(), next: 'This payment is already recorded in Payables. Confirm it is the same draft; do not post it to expense.' } } }).eq('id', insId);
          }
          if (out.ok && out.linked) {
            console.log(`[graph_ingest] auto-record linked: "${String(email.subject || '').slice(0, 50)}" is the Payables payment ${out.ap_payment_id}; nothing posted`);
            await supabase.from('email_messages').update({ triage_status: 'handled', extracted: { ...row.extracted, auto_gl: { linked_ap_payment_id: out.ap_payment_id, je_id: out.je_id, amount_cents: cents, posted: false } } }).eq('id', insId);
          } else if (out.ok) {
            autoGl = 1;
            await supabase.from('email_messages').update({ triage_status: 'handled', extracted: { ...row.extracted, auto_gl: { je_id: out.je_id, amount_cents: cents } } }).eq('id', insId);
            try { const { learnMapping } = require('../ap/vendor_community'); await learnMapping({ accountNumber: ex.account_number, vendorId: res.vendor_id, vendorName: ex.vendor_name || email.sender_name, communityId: res.community_id, glAccountId: vcMapping.gl_account_id }); } catch (_) {}
          }
        }
      } catch (e) { console.warn('[graph_ingest] auto-record skipped:', e.message); }
    }
    // Miranda's DRV handoff: log the homeowner's response (and photos) ONTO the
    // open case, plus her held draft, so it lives in the case history instead of
    // an inbox. She changes no enforcement state — a human reviews + sends.
    if (drvContext) {
      try {
        const { logDrvInbound } = require('../enforcement/drv_reply');
        await logDrvInbound({ email, openCase: { id: drvContext.violation_id, community_id: drvContext.community_id, property_id: res.property_id }, propertyId: res.property_id, contactId: res.contact_id, draft });
        drv = 1;
      } catch (e) { console.warn('[graph_ingest] drv case-log skipped:', e.message); }
    }
    // Emma's WORK, not Emma's mailbox: a vendor invoice flows through the SAME AP
    // intake as uploads and scans — extracted, deduped, loaded to the payables
    // queue. Best-effort, idempotent via the source ref so repeat pulls don't
    // re-process.
    //
    // Gated on the PERSONA, not the physical mailbox. persona.js is the single
    // source of truth for "whose email is this", and its own header says so:
    // "Attribution is by ROUTING, not just physical mailbox — a DRV response or
    // an ACC application physically arrives at info@ but belongs to Miranda /
    // Annie." Annie's ACC block below already honours that (it keys on
    // classification). This one didn't, so it fired only for the 2 bills mailed
    // straight to emma@ and skipped the 8 that arrive at info@ and route to her —
    // which is nearly all of them, because vendors bill through QuickBooks,
    // firstbilling.com and Comcast, not to a named inbox. Emma owned the work and
    // the auto-file ignored it. (Ed 2026-07-15.)
    //
    // Fails safe: if the persona stamp above threw, row.persona is undefined and
    // nothing auto-files, rather than auto-posting the wrong thing.
    // Skip when this email already auto-recorded a PAYMENT to the GL (autoGl): a
    // payment confirmation must not ALSO be filed as a payable, or the expense
    // posts twice (the accrual here + the payment above). They're mutually
    // exclusive intents. (Ed 2026-08-01.)
    if (!light && email.direction === 'inbound' && email.has_attachments && email.graph_id
        && row.persona === 'emma' && !autoGl) {
      try {
        const srcRef = `email:${email.graph_id}`;
        const { data: already } = await supabase.from('ap_invoices').select('id').eq('intake_source_ref', srcRef).limit(1);
        if (!already || !already.length) {
          const { autoIntake } = require('../ap/intake');
          const { recordException } = require('../ap/intake_exceptions');
          // Every attachment, every common bill format (Issue #14): PDFs, JPG/PNG
          // photos and exports, Word .docx, and ZIPs of those, fetched by id so a
          // large file is not lost. Anything unreadable comes back as a SKIPPED file
          // with a specific reason, never silently dropped.
          const { fetchBillAttachments } = require('./graph_attachments');
          const { prepareBillFiles } = require('../ap/bill_files');
          const { decideOutcome, intakeRecord } = require('../ap/email_intake_outcome');
          let prepared = { seen: 0, files: [], skipped: [] };
          try { prepared = await prepareBillFiles(await fetchBillAttachments(mailbox, email.graph_id)); }
          catch (e) { prepared = { seen: 1, files: [], skipped: [{ name: '(attachments)', reason: `attachments could not be fetched from the mailbox (${String(e.message).slice(0, 80)}): open the email and enter the bill` }] }; }
          const filedIds = []; let exceptioned = 0; let filedNeedsReview = false;
          const exceptionIds = [];
          const { hasPaymentIntent, stateAwarePaymentDraft } = require('../ap/reimbursement');
          const paymentAsked = hasPaymentIntent(`${email.subject || ''}\n${email.body_full || email.body_preview || ''}`);
          const results = [];
          for (const f of prepared.files) {
            let out;
            try {
              out = await autoIntake({ buffer: f.buffer, filename: f.name, file: f, intakeMethod: 'email', sourceRef: srcRef, communityId: res.community_id || null, vendorIdHint: res.vendor_id || null, achHintText: `${email.subject || ''} ${email.body_full || email.body_preview || ''}`, staffNote: email.body_full || email.body_preview || '', staffSenderEmail: email.sender_email || '', emailSubject: email.subject || '', receivedAt: email.received_at || null });
            } catch (e) { out = { outcome: 'error', reason: e.message }; }
            results.push({ file: f.name, kind: f.kind, outcome: (out && out.outcome) || 'error', invoice_id: out && out.invoice_id, duplicate_of: out && out.duplicate_of, reason: out && out.reason, needs_review: out && out.needs_review, _out: out });
            if (out && (out.outcome === 'loaded' || out.outcome === 'held_suspected_duplicate')) { invoices += 1; if (out.invoice_id) filedIds.push(out.invoice_id); if (out.needs_review || out.outcome === 'held_suspected_duplicate') filedNeedsReview = true; }
          }
          // One outcome for the email. A real bill we couldn't PLACE, a held
          // reimbursement, a payment request whose attachment isn't a bill, or an
          // attachment the reader couldn't take: each becomes a Payables exception
          // with its specific reason (and the stored file + extraction when there is
          // one), so Payables has one list of stragglers to clear. (Issues #3, #14.)
          // A file the reader called "not an invoice" that names a vendor we pay
          // plus an invoice # / amount / account # is still raised (the 9/29
          // Waterview MUD bill was labeled "internal").
          await require('../ap/bill_signal').annotateNotInvoiceResults(supabase, results);
          const decision = decideOutcome({ filesSeen: prepared.seen, results, skipped: prepared.skipped, paymentAsked, classification: ex.classification });
          for (const x of decision.exceptions) {
            const o = x.fromReader && x.result && x.result._out ? x.result._out : null;
            try {
              const r = await recordException({ emailMessageId: insId, sourceRef: srcRef, reason: `${x.reason}${x.file ? ` [${x.file}]` : ''}`, extracted: (o && o.extracted) || {}, storagePath: o && o.storage_path, sha256: o && o.sha256, communityId: res.community_id || null, suggestedVendorId: (o && o.suggested_vendor_id) || null });
              if (r.ok) { exceptioned += 1; if (r.id) exceptionIds.push(r.id); }
            } catch (e) { console.warn('[graph_ingest] AP exception capture skipped:', e.message); }
          }
          const apIntake = intakeRecord(decision, { results: results.map(({ _out, ...r }) => r), skipped: prepared.skipped, exceptionIds });
          // Filed to Payables, captured as an exception, or already on file -> the
          // email's accounting work is done; clear it from Emma's review queue.
          // Approval / assignment happens in Payables (Emma is low-risk: caught
          // before a dollar moves). The reply was drafted BEFORE intake ran. A new
          // payable is only awaiting approval (often held for review), so the reply
          // may not promise posting, payment or a check; it states the real AP state.
          let draftFixed = null;
          const d0 = row.extracted && row.extracted.draft;
          if (d0 && d0.body) {
            const state = filedIds.length
              ? { payable: true, status: 'awaiting_approval', needs_review: filedNeedsReview }
              : { payable: false, needs_review: exceptioned > 0 };
            const fixed = stateAwarePaymentDraft(d0.body, state);
            if (fixed.changed) draftFixed = { ...d0, body: fixed.body, review_hint: [d0.review_hint, 'Payment promise replaced with the actual Payables state.'].filter(Boolean).join(' ') };
          }
          if (insId) {
            const patch = { ...row.extracted, ap_intake: apIntake };
            if (filedIds.length) patch.auto_filed = { invoice_ids: filedIds, at: new Date().toISOString() };
            if (exceptioned) patch.ap_exception = { count: exceptioned, at: new Date().toISOString() };
            if (draftFixed) patch.draft = draftFixed;
            const upd = { extracted: patch };
            if (decision.handled && (filedIds.length || exceptioned || decision.outcome === 'duplicate')) upd.triage_status = 'handled';
            const { error: ue } = await supabase.from('email_messages').update(upd).eq('id', insId);
            if (ue) console.warn(`[graph_ingest] could not record AP intake outcome on email ${insId}: ${ue.message}`);
          }
          if (decision.outcome === 'exception' && !exceptioned) {
            console.warn(`[graph_ingest] email ${insId || srcRef} needed a Payables exception but none could be recorded; it will show as a straggler`);
          }
        }
      } catch (e) { console.warn('[graph_ingest] emma AP intake skipped:', e.message); }
    }

    // Claire's front-desk handoff to Annie (ACC/ARC specialist): an inbound
    // email Claire classified as an architectural application, WITH the form
    // attached, runs through the SAME ACC pipeline as a web submission
    // (community_applications -> completeness -> AI assessment -> review queue)
    // and the homeowner gets a receipt. Best-effort, idempotent via
    // intake_source_ref, and it HOLDS the decision for a human to finalize.
    //
    // ALSO fire when the mail simply LANDED in Annie's (or acc@) mailbox, even
    // if the classifier tagged it 'internal'. Scar (Ed 2026-07-27): Martha
    // FORWARDED a homeowner's "Still Creek ACC 2025 Updated Form.pdf" to annie@;
    // a staff-to-staff forward reads as 'internal', so the acc_request gate
    // skipped it and the application never appeared in the ACC queue — invisible,
    // not pending. The intake itself is fully self-validating (returns
    // no_address / no_community / no_arc_service / no_attachments WITHOUT creating
    // a record) and already special-cases an internal forwarder, so widening the
    // trigger to "routed to Annie + has an attachment" can't manufacture junk.
    const _mbx = String(email.mailbox || '').toLowerCase();
    const _routedToAcc = _mbx === String(require('./graph_send').ANNIE_MAILBOX || '').toLowerCase() || /^acc@/.test(_mbx);
    if (!light && email.direction === 'inbound' && email.has_attachments && email.graph_id
        && (ex.classification === 'acc_request' || _routedToAcc)) {
      // Every outcome is stamped on the email (extracted.acc_intake) and a not-filed one is held
      // for staff in the ACC queue's "Received, not filed" list (Ed 2026-11-17: no silent drops).
      const { recordIntakeOutcome } = require('../acc/intake_exceptions');
      try {
        const { intakeApplicationFromEmail } = require('../applications/email_intake');
        const out = await intakeApplicationFromEmail({ email: { ...email, id: insId }, extracted: ex, communityId: res.community_id || null });
        if (out && (out.status === 'created' || out.status === 'attached')) acc = 1;
        await recordIntakeOutcome(supabase, insId, out);
      } catch (e) {
        console.warn('[graph_ingest] ACC application intake skipped:', e.message);
        await recordIntakeOutcome(supabase, insId, { status: 'error', detail: e.message });
      }
    } else if (!light && insId && email.direction === 'inbound' && !email.has_attachments && email.graph_id
        && (ex.classification === 'acc_request' || _routedToAcc)) {
      // A reply with nothing attached, about an application already decided: file
      // it on that application (Ed 2026-11-24). Anything else stays in triage.
      // A reply about an OPEN application (Ed 2026-11-29): filed on it, re-reviewed
      // with the conversation, and Annie's next step goes out (email_intake
      // answerReplyOnOpenCase). Anything else stays in triage.
      try {
        const EI = require('../applications/email_intake');
        const filed = await EI.fileReplyOnDecidedCase({ email: { ...email, id: insId } })
          || await EI.answerReplyOnOpenCase({ email: { ...email, id: insId, community_id: res.community_id || email.community_id || null } });
        if (filed) await require('../acc/intake_exceptions').recordIntakeOutcome(supabase, insId, filed);
      } catch (e) { console.warn('[graph_ingest] ACC reply not filed on its application:', e.message); }
    }
    // Archive the homeowner's attachments (photos, sketches, PDFs) into the
    // platform while the Graph id is still valid — the zero-inbox move below
    // rotates the id and the attachments can't be re-fetched after. So a
    // teammate can see what was sent on the record later. Best-effort, idempotent.
    // Also run when the body carries INLINE images (cid:/<img>) even though
    // Graph left has_attachments false — that's how homeowner evidence photos
    // arrive, and they must land on the record.
    const _hasInlineImages = !!email.has_inline_images;   // decided on the raw HTML in mapGraphMessage (Ed 2026-12-01)
    if (!light && insId && email.direction === 'inbound' && email.graph_id && (email.has_attachments || _hasInlineImages)) {
      try {
        const { archiveInboundAttachments } = require('./archive_attachments');
        await archiveInboundAttachments({
          id: insId, mailbox: email.mailbox, graph_id: email.graph_id, has_attachments: !!email.has_attachments,
          community_id: res.community_id || null, resolved_property_id: res.property_id || null,
          resolved_contact_id: res.contact_id || null, sender_email: email.sender_email || null,
        });
      } catch (e) { console.warn('[graph_ingest] attachment archive skipped:', e.message); }
      // A reply that joined a portal conversation: its files, now stored, go on the conversation and its lot (Ed 2026-12-05).
      if (_threadLink && _threadLink.linked && !_threadLink.existing && _threadLink.message_id) {
        try {
          const T = require('../comms/threads');
          const th = await T.loadThread(supabase, { thread_id: _threadLink.thread_id });
          const files = await T.syncEmailedFiles(supabase, { emailId: insId, messageId: _threadLink.message_id, thread: th });
          if (files.length) console.log(`[graph_ingest] ${insId}: ${files.length} file(s) added to portal conversation ${_threadLink.thread_id}`);
        } catch (e) { console.warn('[graph_ingest] files not added to the portal conversation:', e.message); }
      }
    }
    // Kat's statement intake (above): runs on the stored copies, off the ingest path, under its own lease. A failure is
    // stamped on the message and becomes Kat's held item; Amanda's sweep picks up anything that did not finish.
    if (_katPayFiles && insId) {
      setImmediate(() => require('../banking/payment_file_intake').processEmail(supabase, insId)
        .catch((e) => console.warn('[graph_ingest] payment file intake failed (the oversight sweep retries it):', e.message)));
    }
    if (_katStatements && insId) {
      setImmediate(() => require('../banking/statement_intake').processEmail(supabase, insId)
        .catch((e) => console.warn('[graph_ingest] statement intake failed (the oversight sweep retries it):', e.message)));
    }
    if (_katConfirm && insId) {
      setImmediate(() => require('../banking/statement_intake').confirmBalance(supabase, insId)
        .catch((e) => console.warn('[graph_ingest] balance confirmation failed (the oversight sweep retries it):', e.message)));
    }

    // Zero-inbox move — LAST, after every attachment-dependent step above (which
    // needs the current message id). Only for messages actually in the Inbox, so
    // mail filed on a prior pull isn't touched again. Best-effort.
    if (fileProcessed && inboxId && insId && gm.parentFolderId === inboxId) {
      try {
        const { fileMessage } = require('./graph_move');
        const mv = await fileMessage(mailbox, gm.id);
        if (mv.moved) {
          filed = 1;
          if (mv.new_id) {
            try { await supabase.from('email_messages').update({ graph_id: mv.new_id }).eq('id', insId); } catch (_) {}
            // Moving the message gives it a NEW Graph id. Everything stamped with
            // the OLD id above — an ARC application's intake_source_ref, an AP
            // invoice's — is instantly orphaned from its source email.
            // Scar (Ed 2026-07-15): WAT-ARC-2026-0003 pointed at "email:AQMk..."
            // while the email itself had been rewritten to "AAMk...", so the
            // application couldn't be traced back to the email that created it
            // ("I don't even see where the email came in"). It also breaks the
            // srcRef idempotency key, so a re-scan could re-create the
            // application and re-acknowledge the homeowner. Re-point them.
            const oldRef = `email:${gm.id}`;
            const newRef = `email:${mv.new_id}`;
            for (const tbl of ['acc_decisions', 'ap_invoices']) {
              try { await supabase.from(tbl).update({ intake_source_ref: newRef }).eq('intake_source_ref', oldRef); }
              catch (e) { console.warn(`[graph_ingest] srcRef re-point (${tbl}) skipped:`, e.message); }
            }
          }
        }
      } catch (e) { console.warn('[graph_ingest] file-to-folder skipped:', e.message); }
    }

    // Amanda -> Emma operational follow-through (Ed 2026-10-06): a routine receipt
    // or reimbursement sent to Amanda goes into Emma's AP intake (archived,
    // deduped, linked, never paid automatically; the email stays open for
    // Amanda's reply). Runs AFTER filing so it reads the final message id;
    // eligibility and the one-item-per-receipt guard live in emma_handoff.js.
    // Not awaited; a failure is logged and never blocks ingest.
    if (!light && insId && email.direction === 'inbound' && row.persona === 'amanda' && email.has_attachments) {
      require('../amanda/emma_handoff').handoffToEmma(supabase, insId)
        .then((h) => { if (h.status === 'handed' || h.status === 'no_item') console.log('[graph_ingest] amanda->emma handoff', insId, h.status); })
        .catch((e) => console.warn('[graph_ingest] amanda->emma handoff failed (email unaffected):', e.message));
    }
    return { r: 'kept', linked: isLinked, invoices, acc, drv, autoGl, filed };
  }

  while (url && stats.scanned < max) {
    const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!r.ok) throw new Error(`Graph messages failed (${r.status}): ${(await r.text().catch(() => '')).slice(0, 160)}`);
    const j = await r.json();
    let page = j.value || [];
    if (stats.scanned + page.length > max) page = page.slice(0, max - stats.scanned);
    stats.scanned += page.length;

    // THE big speedup: skip mail we've already fully processed. One cheap batch
    // query per page instead of re-running two AI calls on every already-seen
    // message. Backfill placeholders (light pass, no draft) are NOT skipped, so
    // they still get a full-fidelity pass once. `force` re-processes everything.
    let toProcess = page;
    if (!force) {
      const ids = page.map((m) => m.internetMessageId).filter(Boolean);
      if (ids.length) {
        const { data: existing, error: seenErr } = await supabase
          .from('email_messages').select('internet_message_id, extracted').eq('mailbox', mailbox).in('internet_message_id', ids);   // this mailbox's own copy (Ed 2026-12-02)
        // Fail closed: a failed lookup reads as "nothing seen" and would re-run classify, draft
        // and every side effect on mail already handled. Abort the run before any of it.
        if (seenErr) {
          console.error('[graph_ingest] already-processed lookup failed; aborting ' + mailbox + ' with nothing processed:', seenErr.message);
          const e = new Error('dedupe_lookup_failed: ' + seenErr.message); e.code = 'dedupe_lookup_failed'; throw e;
        }
        const done = new Set((existing || [])
          .filter((e) => !(e.extracted && e.extracted.backfill === true))
          .map((e) => e.internet_message_id));
        if (done.size) {
          const before = page.length;
          toProcess = page.filter((m) => !(m.internetMessageId && done.has(m.internetMessageId)));
          stats.skipped += before - toProcess.length;
          // Backlog drain: mail already processed but STILL in the Outlook Inbox
          // (e.g. everything ingested before this feature) gets filed now, so a
          // pull empties the inbox instead of only handling new arrivals.
          if (fileProcessed && fileBacklog && inboxId) {
            const stale = page.filter((m) => m.parentFolderId === inboxId && m.internetMessageId && done.has(m.internetMessageId));
            const { fileMessage } = require('./graph_move');
            for (let i = 0; i < stale.length; i += CONCURRENCY) {
              const outs = await Promise.all(stale.slice(i, i + CONCURRENCY).map((gm) => fileMessage(mailbox, gm.id).catch(() => ({ moved: false }))));
              for (const o of outs) if (o && o.moved) stats.filed = (stats.filed || 0) + 1;
            }
          }
        }
      }
    }

    // Process the genuinely-new messages a few at a time.
    for (let i = 0; i < toProcess.length; i += CONCURRENCY) {
      const chunk = toProcess.slice(i, i + CONCURRENCY);
      // A message that throws is a FAILURE, not a skip: it is not stored, so the next pull
      // retries it, but the run must say so (mailbox + message id + error), never hide it
      // inside "skipped" next to the duplicates.
      const outs = await Promise.all(chunk.map((gm) => handleMessage(gm).catch((e) => {
        console.error('[graph_ingest] message failed (not stored; the next pull retries it):', { mailbox, internet_message_id: gm.internetMessageId || null, error: e && e.message });
        return { r: 'failed', error: (e && e.message) || String(e), internet_message_id: gm.internetMessageId || null, subject: gm.subject || null };
      })));
      for (const o of outs) {
        if (o && o.r === 'kept') { stats.kept += 1; if (o.linked) stats.linked += 1; if (o.invoices) stats.invoices_loaded = (stats.invoices_loaded || 0) + o.invoices; if (o.acc) stats.acc_apps = (stats.acc_apps || 0) + o.acc; if (o.drv) stats.drv_replies = (stats.drv_replies || 0) + o.drv; if (o.autoGl) stats.auto_gl = (stats.auto_gl || 0) + o.autoGl; if (o.filed) stats.filed = (stats.filed || 0) + o.filed; }
        else if (o && o.r === 'failed') { stats.failed += 1; if (stats.errors.length < 20) stats.errors.push({ internet_message_id: o.internet_message_id, subject: o.subject, error: String(o.error).slice(0, 300) }); }
        else stats.skipped += 1;
      }
    }
    url = j['@odata.nextLink'] || null;
  }
  return stats;
}

module.exports = { ownerMailboxOf, mailboxConnectedAt, ingestMailbox, isConfigured, isPushTest, PUSH_TEST_PREFIX, isBankCredentialEmail, isSharedInbox, SHARED_INBOXES };
