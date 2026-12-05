// ============================================================================
// api/email_campaigns.js — Broadcast Communications (staff)   /api/email-campaigns
// ----------------------------------------------------------------------------
// The ONE broadcast engine (Ed 2026-12-04, migration 660): email blasts,
// newsletters, meeting notices and portal announcements are all campaigns.
// Built 2026-06-07 as Email Blast; completed here rather than replaced.
//
//   GET    /                      list (templates with ?templates=1)
//   GET    /communities           operational communities (lib/community/lifecycle)
//   GET    /filter-options        streets, sections, board count for a community
//   POST   /                      create a draft (sanitized; staff or AI teammate)
//   GET    /:id                   one broadcast + outcome counts
//   PATCH  /:id                   edit a draft (a submitted one returns to draft)
//   POST   /:id/copy              new draft from a template or an earlier broadcast
//   DELETE /:id                   delete a draft or template (never one that was sent)
//   POST   /:id/preview           the full recipient ledger with exclusions and
//                                 reasons, renders per community, approval reasons,
//                                 wording checks, lot-count cross-check, preview_hash
//   GET    /:id/recipients        ledger page (after release), filter by status/reason
//   GET    /:id/recipients.csv    export; ?needs_paper=1 is the mail handoff list
//   POST   /:id/send-test         one render to the signed-in employee or a Resend test address
//   POST   /:id/submit            {preview_hash}: to an approver (every broadcast by default,
//                                 BROADCAST_APPROVAL_SCOPE; see lib/comms/broadcast/controls)
//   POST   /:id/approve           APPROVER (BROADCAST_APPROVERS, default the owner): {preview_hash}
//                                 approve exactly what was previewed (lib/comms/broadcast/approve)
//   POST   /:id/return            APPROVER: back to draft with a note
//   GET    /legacy/report         old Email Blast campaigns sending/scheduled without a bound preview
//   POST   /:id/close-legacy      APPROVER: close one (history kept; never auto-resumed)
//   POST   /:id/cancel            stop a draft, pending, approved or scheduled broadcast
//   POST   /images                upload an image for the body (served by signed link)
//   POST   /:id/attachments       upload an attachment; DELETE /:id/attachments/:idx
//   GET    /history/contact/:id   a homeowner's broadcasts (Homeowner 360)
//   GET    /history/property/:id  a lot's broadcasts (Homeowner 360)
//
// Never unrestricted: nothing reaches homeowners without a preview_hash bound
// approval (owner-only for community-wide, statutory and AI-prepared mail) and
// a release that re-checks lifecycle and the hash.
// ============================================================================
const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const multer = require('multer');
const { createClient } = require('@supabase/supabase-js');
const { safeErrorMessage } = require('./_safe_error');
const { BEDROCK_MGMT_CO_ID } = require('../lib/company');
const P = require('../lib/comms/broadcast/policy');
const A = require('../lib/comms/broadcast/audience');
const R = require('../lib/comms/broadcast/render');
const S = require('../lib/comms/broadcast/send');
const Prep = require('../lib/comms/broadcast/prepare');
const C = require('../lib/comms/broadcast/controls');
const Ap = require('../lib/comms/broadcast/approve');
const { fetchAllQuery } = require('../lib/db/fetch_all');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const json = express.json({ limit: '512kb' });
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1 } });
const EDITABLE = ['subject_template', 'body_html_template', 'body_text_template', 'notice_class', 'notice_category', 'channels', 'audience', 'scope',
  'target_community_id', 'audience_filter', 'scheduled_for', 'portal_pinned', 'portal_expires_at', 'reply_to_mailbox', 'template_id', 'structured_content', 'notes', 'template_name'];

async function staff(req, res) {
  const { getAuthedUser } = require('./_require_admin');
  const u = await getAuthedUser(req);
  if (!u) { res.status(401).json({ error: 'not_authenticated', detail: 'Sign in to trustEd to work on broadcasts.' }); return null; }
  const { isOwnerIdentity } = require('./_require_admin');
  return { id: u.user.id, name: u.full_name || u.email, email: String(u.email || '').toLowerCase(), is_owner: isOwnerIdentity(u), raw: u };
}
/** The signed-in person as an approver (controls.canApprove decides whether they may). */
function asApprover(u) { return { kind: 'user', id: u.id, name: u.name, email: u.email, is_owner: !!u.is_owner }; }
/** Signed in AND an authorized approver for this broadcast (BROADCAST_APPROVERS; default the owner). */
async function approver(req, res, campaign) {
  const u = await staff(req, res); if (!u) return null;
  const ok = C.canApprove(asApprover(u), campaign || {});
  if (!ok.allowed) { res.status(403).json({ error: ok.reason, detail: ok.reason === 'not_an_approver' ? 'Only an authorized broadcast approver can do this.' : 'You cannot approve a broadcast you prepared.' }); return null; }
  return u;
}
async function load(id) {
  const { data, error } = await supabase.from('email_campaigns').select('*').eq('id', id).maybeSingle();
  if (error) throw error;
  return data;
}
function fail(res, e, what) {
  if (e && e.code === 'invalid') return res.status(400).json({ error: 'invalid', problems: e.problems || [e.message] });
  if (e && e.code === 'community_not_operational') return res.status(409).json({ error: 'community_not_operational', detail: e.reason || e.message });
  if (e && /permission denied for table email_campaign|column .* does not exist|schema cache/i.test(e.message || '')) {
    console.error(`[broadcast] ${what}: migration 660 not applied: ${e.message}`);
    return res.status(503).json({ error: 'broadcast_not_ready', detail: 'Broadcasts need migration 660 applied (Admin, Migrations).' });
  }
  console.error(`[broadcast] ${what} failed:`, e && e.message);
  return res.status(500).json({ error: safeErrorMessage(e) });
}
async function audit(c, actor, action, reason, extra = {}) {
  await require('../lib/audit/record_event').recordAuditEvent(supabase, {
    community_id: c.target_community_id || null, actor_user_id: actor.id, actor_name: actor.name,
    entity_type: 'email_campaign', entity_id: c.id, action, reason, record_ownership: 'association_record', ...extra,
  });
}

// ---------------------------------------------------------------- the preview
// Every route here shows homeowner data (recipient lists, mailing addresses,
// 360 history) or changes a broadcast: a signed-in, active staff member only.
// (The public pieces, the webhook, unsubscribe, attachments and the portal
// feed, live in api/broadcast_public.js.)
router.use(async (req, res, next) => {
  const { getAuthedUser, isOwnerIdentity } = require('./_require_admin');
  const u = await getAuthedUser(req);
  if (!u) return res.status(401).json({ error: 'not_authenticated', detail: 'Sign in to trustEd to work on broadcasts.' });
  req.broadcastViewer = { id: u.user.id, name: u.full_name || u.email, email: String(u.email || '').toLowerCase(), is_owner: isOwnerIdentity(u) };
  return next();
});

router.get('/viewer', async (req, res) => {
  const v = req.broadcastViewer;
  const approvers = C.approverEntries();
  res.json({ ...v, approval_threshold: P.approvalThreshold(),
    // Ed 2026-12-04: who approves is configuration (BROADCAST_APPROVERS), and the master switch is BROADCAST_RELEASE.
    can_approve: C.canApprove({ kind: 'user', id: v.id, email: v.email, is_owner: v.is_owner }, {}).allowed,
    approvers: approvers.filter((a) => !a.startsWith('persona:')).map((a) => ({ staff: a })),
    ai_approver: { persona: 'amanda', action_class: 'broadcast_approval', granted: await require('../lib/comms/broadcast/amanda_approval').authorityFor(supabase, {}).then((a) => !!a).catch(() => false) },
    approval_scope: C.approvalScope(), release_mode: C.releaseMode(),
    release_note: C.releaseMode() === 'on' ? null : C.releaseAllowedFor({ is_demo: false }).reason });
});

// Lot picker for the property filter: address search inside one community.
router.get('/property-search', async (req, res) => {
  try {
    const cid = String(req.query.community_id || '');
    const q = String(req.query.q || '').trim().replace(/[%,()*]/g, ' ').slice(0, 60);
    if (!cid || q.length < 2) return res.json({ items: [] });
    const { data, error } = await supabase.from('properties').select('id, street_address, unit')
      .eq('community_id', cid).is('excluded_at', null).ilike('street_address', `%${q}%`).order('street_address').limit(25);
    if (error) throw error;
    res.json({ items: (data || []).map((p) => ({ id: p.id, address: `${p.street_address || ''}${p.unit ? ' #' + p.unit : ''}` })) });
  } catch (e) { fail(res, e, 'property search'); }
});

// Names for the ids already in a filter (so a reopened draft shows people and lots, not ids).
router.post('/filter-labels', json, async (req, res) => {
  try {
    const b = req.body || {};
    const pids = Array.isArray(b.property_ids) ? b.property_ids.slice(0, 500) : [];
    const cids = Array.isArray(b.contact_ids) ? b.contact_ids.slice(0, 500) : [];
    const out = { properties: {}, contacts: {} };
    if (pids.length) {
      const { data, error } = await supabase.from('properties').select('id, street_address, unit').in('id', pids);
      if (error) throw error;
      for (const p of data || []) out.properties[p.id] = `${p.street_address || ''}${p.unit ? ' #' + p.unit : ''}`;
    }
    if (cids.length) {
      const { data, error } = await supabase.from('contacts').select('id, full_name').in('id', cids);
      if (error) throw error;
      for (const c of data || []) out.contacts[c.id] = c.full_name || 'Homeowner';
    }
    res.json(out);
  } catch (e) { fail(res, e, 'filter labels'); }
});

async function previewOf(campaign, { samples = 3 } = {}) {
  const ledger = await A.buildLedger(supabase, campaign, { managementCompanyId: BEDROCK_MGMT_CO_ID });
  const hash = P.previewHash(campaign, ledger.rows);
  const emailRows = ledger.rows.filter((r) => r.channel === 'email');
  const reasons = P.approvalReasons({ campaign, emailRecipients: emailRows.filter((r) => r.status === 'queued').length });
  const wording = P.wordingProblems({ subject: campaign.subject_template, html: campaign.body_html_template, text: campaign.body_text_template });
  const renders = [];
  for (const comm of ledger.communities.slice(0, samples)) {
    const sample = emailRows.find((r) => r.community_id === comm.id) || { community_name: comm.name, community_legal_name: comm.legal_name };
    // eslint-disable-next-line no-await-in-loop
    const logoUrl = await R.resolveLogoUrl(supabase, comm.logo_storage_path);
    const out = R.renderFor(campaign, { ...sample, id: null }, comm, { logoUrl, reply_hint: 'Reply to this email to reach the management team.' });
    renders.push({ community_id: comm.id, community_name: comm.name, subject: out.subject, html: out.html, text: out.text });
  }
  return {
    preview_hash: hash, counts: ledger.counts, cross_check: ledger.cross_check, refused_communities: ledger.refused,
    communities: ledger.communities.map((c) => ({ id: c.id, name: c.name, is_demo: !!c.is_demo, release: C.releaseAllowedFor(c) })),
    release_mode: C.releaseMode(),
    approval_required: reasons.length > 0, approval_reasons: reasons.map((r) => ({ code: r, label: P.APPROVAL_REASON_LABELS[r] })),
    approval_threshold: P.approvalThreshold(), wording_problems: wording,
    notice: { class: campaign.notice_class, label: P.LABELS[campaign.notice_class],
      statutory_note: campaign.notice_class === 'essential_statutory'
        ? 'Email is a courtesy copy. Every owner lot is listed for delivery by the method the law or the governing documents require.' : null },
    renders,
    recipients: ledger.rows.map((r) => ({ ...r, reason_label: r.suppression_reason ? P.SUPPRESSION_LABELS[r.suppression_reason] : null })),
    _rows: ledger.rows,
  };
}

// ---------------------------------------------------------------- lists
router.get('/', async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit || '50', 10) || 50, 200);
    let q = supabase.from('email_campaigns')
      .select('id, scope, target_community_id, subject_template, notice_class, channels, audience, status, total_recipients, delivered_count, failed_count, suppressed_count, bounced_count, paper_needed_count, scheduled_for, sent_at, completed_at, created_by, prepared_by_persona, approved_by_name, approved_at, is_template, template_name, template_id, source_type, created_at')
      .eq('management_company_id', BEDROCK_MGMT_CO_ID).eq('is_template', req.query.templates === '1')
      .order('created_at', { ascending: false }).limit(limit);
    if (req.query.status) q = q.eq('status', String(req.query.status));
    if (req.query.community_id) q = q.eq('target_community_id', String(req.query.community_id));
    const { data, error } = await q;
    if (error) throw error;
    const ids = [...new Set((data || []).map((c) => c.target_community_id).filter(Boolean))];
    const names = {};
    if (ids.length) {
      const r = await supabase.from('communities').select('id, name').in('id', ids);
      if (r.error) throw r.error;
      for (const c of r.data || []) names[c.id] = c.name;
    }
    res.json({ campaigns: (data || []).map((c) => ({ ...c, community_name: c.target_community_id ? names[c.target_community_id] || null : 'All associations' })) });
  } catch (e) { fail(res, e, 'list'); }
});

router.get('/communities', async (req, res) => {
  try {
    const LC = require('../lib/community/lifecycle');
    const rows = await LC.operationalCommunities(supabase);
    res.json({ communities: rows.map((c) => ({ id: c.id, name: c.name, is_demo: !!c.is_demo,
      terminating: c.management_status === 'terminating', optional_allowed: LC.evaluate('broadcast_optional', c).allowed }))
      .sort((a, b) => a.name.localeCompare(b.name)) });
  } catch (e) { fail(res, e, 'communities'); }
});

router.get('/filter-options', async (req, res) => {
  try {
    if (!req.query.community_id) return res.status(400).json({ error: 'community_id_required' });
    res.json(await A.filterOptions(supabase, String(req.query.community_id)));
  } catch (e) { fail(res, e, 'filter options'); }
});

// ---------------------------------------------------------------- history (Homeowner 360)
async function history(col, id, res) {
  const { data, error } = await supabase.from('email_campaign_recipients')
    .select('id, campaign_id, channel, status, suppression_reason, needs_paper, sent_at, delivered_at, bounced_at, portal_read_at, property_id, email, email_campaigns:campaign_id(subject_template, notice_class, sent_at, published_at, status)')
    .eq(col, id).order('created_at', { ascending: false }).limit(200);
  if (error) throw error;
  res.json({ broadcasts: (data || []).filter((r) => r.email_campaigns).map((r) => ({
    recipient_id: r.id, campaign_id: r.campaign_id, channel: r.channel, status: r.status,
    reason: r.suppression_reason ? P.SUPPRESSION_LABELS[r.suppression_reason] : null, needs_paper: r.needs_paper,
    subject: r.email_campaigns.subject_template, notice_class: r.email_campaigns.notice_class,
    at: r.delivered_at || r.sent_at || r.email_campaigns.published_at || r.email_campaigns.sent_at, bounced_at: r.bounced_at, read_at: r.portal_read_at,
    property_id: r.property_id, email: r.email,
  })) });
}
router.get('/history/contact/:id', async (req, res) => { try { await history('contact_id', req.params.id, res); } catch (e) { fail(res, e, 'contact history'); } });
router.get('/history/property/:id', async (req, res) => { try { await history('property_id', req.params.id, res); } catch (e) { fail(res, e, 'property history'); } });

// ---------------------------------------------------------------- images (body)
router.post('/images', upload.single('file'), async (req, res) => {
  try {
    const u = await staff(req, res); if (!u) return;
    const f = req.file;
    if (!f) return res.status(400).json({ error: 'file_required' });
    if (!/^image\/(png|jpe?g|gif|webp)$/.test(f.mimetype)) return res.status(400).json({ error: 'image_type_not_allowed' });
    if (f.size > 5 * 1024 * 1024) return res.status(400).json({ error: 'image_too_large', max_mb: 5 });
    const ext = f.mimetype.split('/')[1].replace('jpeg', 'jpg');
    const path = `broadcasts/images/${crypto.randomUUID()}.${ext}`;
    const up = await supabase.storage.from('documents').upload(path, f.buffer, { contentType: f.mimetype, upsert: false });
    if (up.error) throw up.error;
    const base = require('../lib/portal/public_host').portalLinkBase(req);
    res.json({ ok: true, url: `${base}/api/broadcast/i/${R.sign({ p: path })}`, storage_path: path });
  } catch (e) { fail(res, e, 'image upload'); }
});

// ---------------------------------------------------------------- create / edit
router.post('/', json, async (req, res) => {
  try {
    const u = await staff(req, res); if (!u) return;
    // An employee creates as themselves; an AI teammate prepares through prepareBroadcast() on the server.
    const b = { ...(req.body || {}) }; delete b.prepared_by_persona; delete b.source_type;
    const out = await Prep.prepareBroadcast(supabase, b, { userId: u.id, userName: u.name });
    res.json({ campaign: out.campaign, warnings: out.warnings });
  } catch (e) { fail(res, e, 'create'); }
});

router.get('/:id', async (req, res) => {
  try {
    const c = await load(req.params.id);
    if (!c) return res.status(404).json({ error: 'not_found' });
    const sent = ['sending', 'sent', 'partial_failure', 'failed'].includes(c.status) || (c.status === 'cancelled' && c.sent_at);
    res.json({ campaign: c, outcome: sent ? await S.counts(supabase, c.id) : null, labels: { notice: P.LABELS, reasons: P.SUPPRESSION_LABELS } });
  } catch (e) { fail(res, e, 'get'); }
});

router.patch('/:id', json, async (req, res) => {
  try {
    const u = await staff(req, res); if (!u) return;
    const c = await load(req.params.id);
    if (!c) return res.status(404).json({ error: 'not_found' });
    if (!['draft', 'pending_approval'].includes(c.status)) return res.status(409).json({ error: 'not_editable', status: c.status, detail: 'Only a draft or a broadcast waiting for approval can be edited.' });
    const merged = { ...c };
    for (const k of EDITABLE) if (k in (req.body || {})) merged[k] = req.body[k];
    const row = Prep.draftRow({ ...merged, is_template: c.is_template, source_type: c.source_type, source_id: c.source_id, prepared_by_persona: c.prepared_by_persona }, { userId: c.created_by_user_id, userName: c.created_by });
    if (!Prep.replyToAllowed(row.reply_to_mailbox)) return res.status(400).json({ error: 'invalid', problems: ['reply_to_not_team_mailbox'] });
    const patch = {};
    for (const k of EDITABLE) if (k in row) patch[k] = row[k];
    Object.assign(patch, { register: row.register, status: 'draft', submitted_at: null, submitted_preview_hash: null, approval_reasons: [] });
    const { data, error } = await supabase.from('email_campaigns').update(patch).eq('id', c.id).in('status', ['draft', 'pending_approval']).select('*').single();
    if (error) throw error;
    if (c.status === 'pending_approval' && c.objective_id) {
      await require('../lib/team/objectives').advanceObjective(supabase, c.objective_id, { nextAction: 'Edited after submission: waiting for resubmission', actor: 'amanda', note: `edited by ${u.name}` });
    }
    res.json({ campaign: data, warnings: P.wordingProblems({ subject: data.subject_template, html: data.body_html_template, text: data.body_text_template }) });
  } catch (e) { fail(res, e, 'edit'); }
});

router.post('/:id/copy', json, async (req, res) => {
  try {
    const u = await staff(req, res); if (!u) return;
    const c = await load(req.params.id);
    if (!c) return res.status(404).json({ error: 'not_found' });
    const b = {};
    for (const k of EDITABLE) b[k] = c[k];
    Object.assign(b, { scheduled_for: null, is_template: req.body && req.body.as_template === true, source_type: 'template_copy', source_id: c.id,
      attachments: undefined, target_community_id: (req.body && req.body.target_community_id) || c.target_community_id });
    if (!b.target_community_id && b.scope === 'single_community' && !b.is_template) return res.status(400).json({ error: 'target_community_id_required_for_single_community' });
    const out = await Prep.prepareBroadcast(supabase, b, { userId: u.id, userName: u.name });
    if ((c.attachments || []).length) await supabase.from('email_campaigns').update({ attachments: c.attachments }).eq('id', out.campaign.id);
    res.json({ campaign: out.campaign, warnings: out.warnings });
  } catch (e) { fail(res, e, 'copy'); }
});

router.delete('/:id', async (req, res) => {
  try {
    const u = await staff(req, res); if (!u) return;
    const c = await load(req.params.id);
    if (!c) return res.status(404).json({ error: 'not_found' });
    if (c.status !== 'draft' || c.sent_at) return res.status(409).json({ error: 'only_drafts_can_be_deleted', detail: 'Cancel it instead; a broadcast that was submitted keeps its record.' });
    const { error } = await supabase.from('email_campaigns').delete().eq('id', c.id).eq('status', 'draft');
    if (error) throw error;
    res.json({ ok: true });
  } catch (e) { fail(res, e, 'delete'); }
});

// ---------------------------------------------------------------- attachments
router.post('/:id/attachments', upload.single('file'), async (req, res) => {
  try {
    const u = await staff(req, res); if (!u) return;
    const c = await load(req.params.id);
    if (!c) return res.status(404).json({ error: 'not_found' });
    if (c.status !== 'draft') return res.status(409).json({ error: 'not_editable' });
    const f = req.file;
    if (!f) return res.status(400).json({ error: 'file_required' });
    if (!/^(application\/pdf|image\/(png|jpe?g)|application\/vnd\.openxmlformats-officedocument\.(wordprocessingml\.document|spreadsheetml\.sheet))$/.test(f.mimetype)) return res.status(400).json({ error: 'attachment_type_not_allowed', allowed: 'PDF, PNG, JPG, DOCX, XLSX' });
    if ((c.attachments || []).length >= 5) return res.status(400).json({ error: 'too_many_attachments', max: 5 });
    const safe = String(f.originalname || 'attachment').replace(/[^A-Za-z0-9._ -]/g, '_').slice(0, 120);
    const path = `broadcasts/${c.id}/${crypto.randomUUID()}-${safe}`;
    const up = await supabase.storage.from('documents').upload(path, f.buffer, { contentType: f.mimetype, upsert: false });
    if (up.error) throw up.error;
    const attachments = [...(c.attachments || []), { storage_path: path, filename: safe, mime: f.mimetype, size_bytes: f.size, sha256: crypto.createHash('sha256').update(f.buffer).digest('hex') }];
    const { error } = await supabase.from('email_campaigns').update({ attachments }).eq('id', c.id).eq('status', 'draft');
    if (error) throw error;
    res.json({ ok: true, attachments });
  } catch (e) { fail(res, e, 'attachment upload'); }
});
router.delete('/:id/attachments/:idx', async (req, res) => {
  try {
    const u = await staff(req, res); if (!u) return;
    const c = await load(req.params.id);
    if (!c) return res.status(404).json({ error: 'not_found' });
    if (c.status !== 'draft') return res.status(409).json({ error: 'not_editable' });
    const i = Number(req.params.idx);
    const list = [...(c.attachments || [])];
    if (!Number.isInteger(i) || !list[i]) return res.status(404).json({ error: 'not_found' });
    list.splice(i, 1);
    const { error } = await supabase.from('email_campaigns').update({ attachments: list }).eq('id', c.id).eq('status', 'draft');
    if (error) throw error;
    res.json({ ok: true, attachments: list });
  } catch (e) { fail(res, e, 'attachment delete'); }
});

// ---------------------------------------------------------------- preview
router.post('/:id/preview', json, async (req, res) => {
  try {
    const c = await load(req.params.id);
    if (!c) return res.status(404).json({ error: 'not_found' });
    if (c.is_template) return res.status(409).json({ error: 'template', detail: 'Copy the template into a new broadcast to preview recipients.' });
    const p = await previewOf(c);
    const page = Math.max(0, parseInt(req.query.offset || '0', 10) || 0);
    const size = Math.min(parseInt(req.query.limit || '2000', 10) || 2000, 5000);
    const { _rows, recipients, ...rest } = p;
    res.json({ ...rest, recipients: recipients.slice(page, page + size), recipients_total: recipients.length });
  } catch (e) { fail(res, e, 'preview'); }
});

// ---------------------------------------------------------------- ledger after release
router.get('/:id/recipients', async (req, res) => {
  try {
    let q = supabase.from('email_campaign_recipients')
      .select('id, channel, contact_id, property_id, email, recipient_full_name, recipient_role, community_name, status, suppression_reason, needs_paper, sent_at, delivered_at, bounced_at, bounce_type, complained_at, portal_read_at, error')
      .eq('campaign_id', req.params.id).order('recipient_full_name', { ascending: true, nullsFirst: false })
      .range(Math.max(0, Number(req.query.offset) || 0), Math.max(0, Number(req.query.offset) || 0) + Math.min(Number(req.query.limit) || 500, 1000) - 1); // paginate-ok: one UI page
    if (req.query.status) q = q.eq('status', String(req.query.status));
    if (req.query.reason) q = q.eq('suppression_reason', String(req.query.reason));
    if (req.query.channel) q = q.eq('channel', String(req.query.channel));
    if (req.query.needs_paper === '1') q = q.eq('needs_paper', true);
    const { data, error } = await q;
    if (error) throw error;
    res.json({ recipients: (data || []).map((r) => ({ ...r, reason_label: r.suppression_reason ? P.SUPPRESSION_LABELS[r.suppression_reason] : null })) });
  } catch (e) { fail(res, e, 'recipients'); }
});

router.get('/:id/recipients.csv', async (req, res) => {
  try {
    const c = await load(req.params.id);
    if (!c) return res.status(404).json({ error: 'not_found' });
    let rows;
    if (['draft', 'pending_approval', 'approved', 'scheduled'].includes(c.status)) rows = (await previewOf(c, { samples: 0 }))._rows;
    else {
      rows = await fetchAllQuery(() => {
        let q = supabase.from('email_campaign_recipients').select('channel, contact_id, property_id, email, recipient_full_name, recipient_role, community_name, status, suppression_reason, needs_paper, sent_at, delivered_at, bounced_at').eq('campaign_id', c.id);
        if (req.query.needs_paper === '1') q = q.eq('needs_paper', true);
        return q;
      }, { orderBy: 'id' });
    }
    if (req.query.needs_paper === '1') rows = rows.filter((r) => r.needs_paper);
    // Mailing addresses for the paper list (contacts.mailing_address, never the lot address).
    const addr = {};
    const ids = [...new Set(rows.map((r) => r.contact_id).filter(Boolean))];
    for (let i = 0; i < ids.length; i += 300) {
      // eslint-disable-next-line no-await-in-loop
      const r = await supabase.from('contacts').select('id, mailing_address').in('id', ids.slice(i, i + 300));
      if (r.error) throw r.error;
      for (const x of r.data || []) addr[x.id] = x.mailing_address;
    }
    const lots = {};
    const pids = [...new Set(rows.map((r) => r.property_id).filter(Boolean))];
    for (let i = 0; i < pids.length; i += 300) {
      // eslint-disable-next-line no-await-in-loop
      const r = await supabase.from('properties').select('id, street_address').in('id', pids.slice(i, i + 300));
      if (r.error) throw r.error;
      for (const x of r.data || []) lots[x.id] = x.street_address;
    }
    const cell = (v) => { let s = v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v); if (/^[=+\-@]/.test(s)) s = `'${s}`; return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const head = ['name', 'role', 'community', 'lot_address', 'mailing_address', 'channel', 'email', 'status', 'reason', 'needs_paper', 'sent_at', 'delivered_at', 'bounced_at'];
    const lines = [head.join(',')].concat(rows.map((r) => [r.recipient_full_name, r.recipient_role, r.community_name, lots[r.property_id], addr[r.contact_id], r.channel, r.email, r.status,
      r.suppression_reason ? P.SUPPRESSION_LABELS[r.suppression_reason] : '', r.needs_paper ? 'yes' : '', r.sent_at, r.delivered_at, r.bounced_at].map(cell).join(',')));
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="broadcast-${c.id.slice(0, 8)}${req.query.needs_paper === '1' ? '-needs-paper' : ''}.csv"`);
    res.send(lines.join('\n'));
  } catch (e) { fail(res, e, 'export'); }
});

// ---------------------------------------------------------------- test send
router.post('/:id/send-test', json, async (req, res) => {
  try {
    const u = await staff(req, res); if (!u) return;
    const c = await load(req.params.id);
    if (!c) return res.status(404).json({ error: 'not_found' });
    const to = String((req.body || {}).to_email || u.email).trim().toLowerCase();
    // A test goes only to the signed-in employee or a Resend test address: never to a homeowner.
    if (to !== u.email && !require('../lib/demo/outbound_guard').resendTestRecipient(to)) {
      return res.status(403).json({ error: 'test_recipient_not_allowed', detail: 'A test send goes to your own address or a Resend test address.' });
    }
    const ledger = await A.scopeCommunities(supabase, c);
    const comm = ledger.communities[0];
    if (!comm) return res.status(409).json({ error: 'community_not_operational', detail: (ledger.refused[0] || {}).reason || 'No community in scope.' });
    const out = R.renderFor(c, { community_name: comm.name, community_legal_name: comm.legal_name, recipient_first_name: (u.name || '').split(/\s+/)[0] }, comm,
      { logoUrl: await R.resolveLogoUrl(supabase, comm.logo_storage_path), reply_hint: 'Reply to this email to reach the management team.' });
    const r = await require('../lib/notifications/email').sendEmail({ to, subject: `[TEST] ${out.subject}`, html: out.html, text: out.text,
      tags: [{ name: 'module', value: 'broadcast_test' }] });
    if (!r || !r.ok) return res.status(502).json({ error: r && r.suppressed ? 'suppressed_demo' : 'send_failed', detail: r && (r.error || r.reason) });
    res.json({ ok: true, sent_to: to, rendered_for_community: comm.name, vendor_message_id: r.vendor_message_id });
  } catch (e) { fail(res, e, 'send test'); }
});

// ---------------------------------------------------------------- submit
function dueOf(c) { return c.scheduled_for || new Date(Date.now() + 24 * 3600000).toISOString(); }
router.post('/:id/submit', json, async (req, res) => {
  try {
    const u = await staff(req, res); if (!u) return;
    const c = await load(req.params.id);
    if (!c) return res.status(404).json({ error: 'not_found' });
    if (c.is_template) return res.status(409).json({ error: 'template' });
    if (c.status !== 'draft') return res.status(409).json({ error: 'not_a_draft', status: c.status });
    const b = req.body || {};
    // The schedule is part of what was previewed (set it with PATCH before the preview).
    if (c.scheduled_for && Date.parse(c.scheduled_for) < Date.now() - 60000) return res.status(400).json({ error: 'scheduled_for_in_past' });
    const p = await previewOf(c, { samples: 0 });
    if (!b.preview_hash || b.preview_hash !== p.preview_hash) return res.status(409).json({ error: 'preview_changed', detail: 'The recipients or content changed since the preview. Preview again.', preview_hash: p.preview_hash });
    if (!p.cross_check.ok) return res.status(409).json({ error: 'roster_cross_check_failed', cross_check: p.cross_check });
    if (p.wording_problems.length) return res.status(409).json({ error: 'wording', problems: p.wording_problems });
    if (!p.counts.email.will_send && !p.counts.portal.lots && !p.counts.needs_paper) return res.status(409).json({ error: 'no_recipients' });
    const reasons = p.approval_reasons.map((r) => r.code);
    // Ed 2026-12-04: every broadcast goes to an approver (BROADCAST_APPROVAL_SCOPE 'all', the default).
    if (!reasons.length && C.approvalScope() === 'all') { reasons.push('approval_required_all'); p.approval_reasons.push({ code: 'approval_required_all', label: 'Every broadcast needs approval (current setting)' }); }
    if (reasons.length) {
      const O = require('../lib/team/objectives');
      const obj = c.objective_id ? null : await O.openObjective(supabase, {
        communityId: c.target_community_id || null, title: `Broadcast awaiting approval: ${String(c.subject_template).slice(0, 90)}`,
        goal: `Approve or return the broadcast "${String(c.subject_template).slice(0, 120)}" (${p.counts.email.will_send} emails, ${p.counts.portal.lots} portal lots, ${p.counts.needs_paper} needing the mailed notice). Prepared by ${c.prepared_by_persona || u.name}.`,
        objectiveType: 'other', ownerPersona: 'amanda', nextAction: 'Approval in Communications, Broadcasts', nextActionDue: dueOf(c),
      });
      const { error } = await supabase.from('email_campaigns').update({ status: 'pending_approval', approval_required: true, approval_reasons: reasons,
        submitted_at: new Date().toISOString(), submitted_preview_hash: p.preview_hash, ...(obj ? { objective_id: obj.id } : {}) }).eq('id', c.id).eq('status', 'draft');
      if (error) throw error;
      await audit(c, u, 'broadcast_submitted', `Submitted for approval: ${reasons.join(', ')}`, { new_value: { preview_hash: p.preview_hash, counts: p.counts.email } });
      // Amanda reviews it once, only if Ed has granted her standing broadcast authority (no row = nothing happens).
      setImmediate(async () => {
        try {
          const fresh = await load(c.id);
          const r = await require('../lib/comms/broadcast/amanda_approval').reviewSubmitted(supabase, fresh, { previewOf: (x) => previewOf(x, { samples: 0 }), send: S });
          if (!r.skipped) console.log(`[broadcast] Amanda review ${c.id}: ${JSON.stringify(r)}`);
        } catch (e) { console.error(`[broadcast] Amanda review ${c.id} failed (stays with a person): ${e.message}`); }
      });
      return res.json({ ok: true, status: 'pending_approval', approval_reasons: p.approval_reasons });
    }
    // Only with BROADCAST_APPROVAL_SCOPE 'policy': a targeted, staff-prepared, non-statutory send under the threshold.
    const off = (p.communities || []).filter((x) => !x.release.allowed);
    if (!p.communities.length || off.length) return res.status(409).json({ error: 'broadcast_release_off', detail: C.releaseAllowedFor({ is_demo: false }).reason });
    const sched = c.scheduled_for && Date.parse(c.scheduled_for) > Date.now() + 60000;
    const { data: upd, error } = await supabase.from('email_campaigns').update({ status: sched ? 'scheduled' : 'approved', approval_required: false, approval_reasons: [],
      submitted_at: new Date().toISOString(), submitted_preview_hash: p.preview_hash, approved_at: new Date().toISOString(), approved_by_user_id: u.id,
      approved_by_name: u.name, approved_preview_hash: p.preview_hash }).eq('id', c.id).eq('status', 'draft').select('*').single();
    if (error) throw error;
    await audit(c, u, 'broadcast_released_by_preparer', 'Targeted staff broadcast under the approval threshold', { new_value: { preview_hash: p.preview_hash, counts: p.counts.email } });
    if (sched) S.arm(upd); else setImmediate(() => S.release(c.id).catch((e) => console.error(`[broadcast] release ${c.id}: ${e.message}`)));
    res.json({ ok: true, status: upd.status, scheduled_for: upd.scheduled_for });
  } catch (e) { fail(res, e, 'submit'); }
});

// ---------------------------------------------------------------- owner approval
router.post('/:id/approve', json, async (req, res) => {
  try {
    const u = await staff(req, res); if (!u) return;
    const c = await load(req.params.id);
    if (!c) return res.status(404).json({ error: 'not_found' });
    const p = await previewOf(c, { samples: 0 });
    // One path for every approver (lib/comms/broadcast/approve): bound to this exact preview_hash.
    const out = await Ap.approve(c, asApprover(u), (req.body || {}).preview_hash, { supabase, preview: p, audit, send: S });
    if (!out.ok) { const { status, ok, ...body } = out; return res.status(status || 409).json(body); }
    res.json({ ok: true, status: out.status, scheduled_for: out.scheduled_for });
  } catch (e) { fail(res, e, 'approve'); }
});

router.post('/:id/return', json, async (req, res) => {
  try {
    const c = await load(req.params.id);
    if (!c) return res.status(404).json({ error: 'not_found' });
    const o = await approver(req, res, {}); if (!o) return;
    if (c.status !== 'pending_approval') return res.status(409).json({ error: 'not_pending_approval', status: c.status });
    const note = String((req.body || {}).note || '').trim();
    if (!note) return res.status(400).json({ error: 'note_required' });
    const { error } = await supabase.from('email_campaigns').update({ status: 'draft', submitted_at: null, submitted_preview_hash: null,
      notes: `${c.notes ? c.notes + '\n' : ''}[${new Date().toISOString()}] Returned by ${o.name}: ${note.slice(0, 1000)}` }).eq('id', c.id).eq('status', 'pending_approval');
    if (error) throw error;
    await audit(c, o, 'broadcast_returned', note);
    if (c.objective_id) await require('../lib/team/objectives').advanceObjective(supabase, c.objective_id, { nextAction: `Returned for changes: ${note.slice(0, 200)}`, actor: 'amanda' });
    res.json({ ok: true, status: 'draft' });
  } catch (e) { fail(res, e, 'return'); }
});

router.post('/:id/cancel', json, async (req, res) => {
  try {
    const u = await staff(req, res); if (!u) return;
    const c = await load(req.params.id);
    if (!c) return res.status(404).json({ error: 'not_found' });
    if (!['draft', 'pending_approval', 'approved', 'scheduled'].includes(c.status)) return res.status(409).json({ error: 'not_cancellable', status: c.status, detail: 'A broadcast that is sending or sent cannot be cancelled.' });
    // Cancelling an owner-approved broadcast is the owner's (or the preparer's own targeted send).
    if (['approved', 'scheduled'].includes(c.status) && c.approval_required) { const o = await approver(req, res, {}); if (!o) return; }
    const reason = String((req.body || {}).reason || '').trim() || 'Cancelled';
    const { error } = await supabase.from('email_campaigns').update({ status: 'cancelled', cancelled_reason: reason.slice(0, 500) }).eq('id', c.id).in('status', ['draft', 'pending_approval', 'approved', 'scheduled']);
    if (error) throw error;
    require('../lib/email/delivery_window').disarm(`campaign:${c.id}`);
    await audit(c, u, 'broadcast_cancelled', reason);
    if (c.objective_id) await require('../lib/team/objectives').closeObjective(supabase, c.objective_id, { reason: `Broadcast cancelled: ${reason}`, actor: 'amanda' });
    res.json({ ok: true, status: 'cancelled' });
  } catch (e) { fail(res, e, 'cancel'); }
});

// ---------------------------------------------------------------- legacy campaigns (Ed 2026-12-04)
// Campaigns from the old Email Blast that are mid-send, scheduled or approved without a bound preview.
// Never resumed automatically (send.js). History is kept; an approver may close one, and anyone may copy
// it into a new draft that goes through preview and approval.
const LEGACY_STATUSES = ['sending', 'scheduled', 'approved', 'partial_failure'];
router.get('/legacy/report', async (req, res) => {
  try {
    const { data, error } = await supabase.from('email_campaigns')
      .select('id, target_community_id, scope, subject_template, status, total_recipients, sent_count, delivered_count, failed_count, scheduled_for, sent_at, created_by, created_at, approved_preview_hash, submitted_preview_hash')
      .in('status', LEGACY_STATUSES).order('created_at', { ascending: false }).limit(500);
    if (error) throw error;
    const legacy = (data || []).filter((c) => C.isLegacy(c));
    const ids = [...new Set(legacy.map((c) => c.target_community_id).filter(Boolean))];
    const names = {};
    if (ids.length) { const r = await supabase.from('communities').select('id, name').in('id', ids); if (r.error) throw r.error; for (const x of r.data || []) names[x.id] = x.name; }
    res.json({ legacy: legacy.map(({ approved_preview_hash, submitted_preview_hash, ...c }) => ({ ...c, community_name: c.target_community_id ? names[c.target_community_id] || null : 'All associations' })),
      note: 'Never resumed automatically. Close to keep the history, or copy into a new broadcast for approval.' });
  } catch (e) { fail(res, e, 'legacy report'); }
});
router.post('/:id/close-legacy', json, async (req, res) => {
  try {
    const c = await load(req.params.id);
    if (!c) return res.status(404).json({ error: 'not_found' });
    const u = await approver(req, res, {}); if (!u) return;
    if (!C.isLegacy(c) || !LEGACY_STATUSES.includes(c.status)) return res.status(409).json({ error: 'not_legacy', status: c.status });
    const reason = String((req.body || {}).reason || '').trim() || 'Closed: legacy campaign not released';
    // Sent rows and counts stay; only the status changes, so nothing can release it.
    const { error } = await supabase.from('email_campaigns').update({ status: 'cancelled', cancelled_reason: reason.slice(0, 500),
      notes: `${c.notes ? c.notes + '\n' : ''}[${new Date().toISOString()}] Legacy campaign closed by ${u.name} (was ${c.status})` }).eq('id', c.id).eq('status', c.status);
    if (error) throw error;
    require('../lib/email/delivery_window').disarm(`campaign:${c.id}`);
    await audit(c, u, 'broadcast_legacy_closed', reason, { old_value: { status: c.status } });
    res.json({ ok: true, status: 'cancelled' });
  } catch (e) { fail(res, e, 'close legacy'); }
});

module.exports = router;
module.exports.previewOf = previewOf;
