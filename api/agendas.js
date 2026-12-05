// ============================================================================
// api/agendas.js — saved meeting agendas (Ed 2026-07-02)
// ----------------------------------------------------------------------------
// Persist an agenda so it can be (1) emailed to the membership with the meeting
// notice, (2) auto-pulled into the board packet's Agenda section later, (3)
// kept as the association record. Matched to a packet on community + meeting
// date. The agenda body itself is produced by the existing /generate-agenda
// endpoint; this just stores/serves the result.
//
// Mounted at /api/agendas:
//   GET    /            ?community_id      list (newest first)
//   POST   /            save an agenda
//   GET    /:id
//   PATCH  /:id
//   DELETE /:id
// ============================================================================

const express = require('express');
const { createClient } = require('@supabase/supabase-js');

const router = express.Router();
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const { BEDROCK_MGMT_CO_ID } = require('../lib/company');
const TYPES = ['regular', 'annual', 'special', 'budget', 'emergency', 'executive', 'organizational'];

const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const TYPE_LABEL = { regular: 'Regular Board Meeting', annual: 'Annual Meeting', special: 'Special Meeting', budget: 'Budget Meeting', emergency: 'Emergency Meeting', executive: 'Executive Session', organizational: 'Organizational Meeting' };

// Render the member-facing notice + agenda email (community-branded, plain and
// clear). The agenda body is monospace-preserved so its formatting survives.
function renderNoticeEmailHtml(agenda, communityName) {
  const typeLabel = TYPE_LABEL[agenda.meeting_type] || 'Meeting';
  const dateLabel = agenda.meeting_date ? new Date(agenda.meeting_date + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }) : '(date to be announced)';
  return `<div style="font-family:Arial,Helvetica,sans-serif;color:#1a1a1a;max-width:640px;margin:0 auto;">
    <div style="border-bottom:3px solid #D4AF37;padding-bottom:10px;margin-bottom:16px;">
      <div style="font-size:12px;letter-spacing:.12em;text-transform:uppercase;color:#0B1D34;font-weight:700;">${esc(communityName)}</div>
      <h2 style="margin:6px 0 2px;color:#0B1D34;">Notice of ${esc(typeLabel)}</h2>
    </div>
    <p style="font-size:14px;line-height:1.6;">You are hereby notified of the following meeting of ${esc(communityName)}:</p>
    <table style="font-size:14px;line-height:1.7;margin:0 0 16px;">
      <tr><td style="padding-right:12px;color:#555;"><strong>Date</strong></td><td>${esc(dateLabel)}</td></tr>
      ${agenda.meeting_time ? `<tr><td style="padding-right:12px;color:#555;"><strong>Time</strong></td><td>${esc(agenda.meeting_time)}</td></tr>` : ''}
      ${agenda.location ? `<tr><td style="padding-right:12px;color:#555;"><strong>Location</strong></td><td>${esc(agenda.location)}</td></tr>` : ''}
    </table>
    <h3 style="color:#0B1D34;border-bottom:1px solid #e5e7eb;padding-bottom:4px;">Agenda</h3>
    <pre style="font-family:Arial,Helvetica,sans-serif;font-size:13.5px;line-height:1.6;white-space:pre-wrap;">${esc(agenda.full_text || '')}</pre>
    <div style="margin-top:22px;border-top:1px solid #e5e7eb;padding-top:8px;font-size:11px;color:#94a3b8;">Sent on behalf of ${esc(communityName)} by Bedrock Association Management.</div>
  </div>`;
}

// ---------------------------------------------------------------------------
// Meeting notice -> Broadcast (Ed 2026-12-04, one broadcast engine). The notice
// is prepared as an essential_statutory broadcast DRAFT (email + portal) and is
// sent only through Communications > Broadcasts: full recipient list with
// exclusions, the owner's approval, and the mailed notice listed for every
// owner lot (email never substitutes for the method the law requires).
function noticeSubject(agenda, communityName) {
  return `Notice of ${TYPE_LABEL[agenda.meeting_type] || 'Meeting'}: ${communityName}`;
}

// --- POST /:id/notice-blast/preview: the rendered notice, NO send -------------
router.post('/:id/notice-blast/preview', async (req, res) => {
  try {
    const { data: agenda, error } = await supabase.from('meeting_agendas').select('*, communities:community_id(name)').eq('id', req.params.id).maybeSingle();
    if (error) throw error;
    if (!agenda) return res.status(404).json({ error: 'not_found' });
    const communityName = (agenda.communities && agenda.communities.name) || 'the Association';
    res.json({ ok: true, community_name: communityName, subject: noticeSubject(agenda, communityName), email_html: renderNoticeEmailHtml(agenda, communityName) });
  } catch (err) {
    console.error('[agendas] notice preview failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// --- POST /:id/notice-blast/send: prepare the broadcast (never sends) --------
router.post('/:id/notice-blast/send', express.json(), async (req, res) => {
  try {
    const { getAuthedUser } = require('./_require_admin');
    const u = await getAuthedUser(req);
    if (!u) return res.status(401).json({ error: 'not_authenticated' });
    const { data: agenda, error } = await supabase.from('meeting_agendas').select('*, communities:community_id(name)').eq('id', req.params.id).maybeSingle();
    if (error) throw error;
    if (!agenda) return res.status(404).json({ error: 'not_found' });
    // FORMER CLIENTS (Ed 2026-12-04, lib/community/lifecycle): no notice for a community that has ended.
    const lc = await require('../lib/community/lifecycle').canDo('correspondence', agenda.community_id);
    if (!lc.allowed) {
      console.warn(`[agendas] notice refused, former client community_id=${agenda.community_id}`);
      return res.status(409).json({ error: 'community_not_operational', message: lc.reason });
    }
    const communityName = (agenda.communities && agenda.communities.name) || 'the Association';
    const { prepareBroadcast } = require('../lib/comms/broadcast/prepare');
    const out = await prepareBroadcast(supabase, {
      scope: 'single_community', target_community_id: agenda.community_id, audience: 'owners_only',
      notice_class: 'essential_statutory', notice_category: 'meeting_notice', template_id: 'meeting_notice', channels: ['email', 'portal'],
      subject_template: noticeSubject(agenda, communityName), body_html_template: renderNoticeEmailHtml(agenda, communityName),
      source_type: 'agenda', source_id: agenda.id,
    }, { userId: u.user.id, userName: u.full_name || u.email });
    res.json({ ok: true, campaign_id: out.campaign.id, warnings: out.warnings,
      next: 'Prepared as a broadcast. Review the recipients and submit it for approval in Communications, Broadcasts.',
      url: `/admin/broadcasts?id=${out.campaign.id}` });
  } catch (err) {
    console.error('[agendas] notice prepare failed:', err.message);
    res.status(err.code === 'invalid' ? 400 : 500).json({ error: err.message });
  }
});

router.get('/', async (req, res) => {
  try {
    let q = supabase.from('meeting_agendas')
      .select('id, community_id, meeting_date, meeting_type, meeting_time, location, title, status, updated_at, communities:community_id(name)')
      .order('meeting_date', { ascending: false, nullsFirst: false }).order('updated_at', { ascending: false }).limit(500);
    if (req.query.community_id) q = q.eq('community_id', req.query.community_id);
    const { data, error } = await q;
    if (error) throw error;
    res.json({ agendas: (data || []).map((a) => ({ ...a, community_name: a.communities ? a.communities.name : null })) });
  } catch (err) {
    console.error('[agendas] list failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.post('/', express.json({ limit: '256kb' }), async (req, res) => {
  try {
    const b = req.body || {};
    if (!b.full_text || !String(b.full_text).trim()) return res.status(400).json({ error: 'agenda_text_required' });
    const type = TYPES.includes(b.meeting_type) ? b.meeting_type : 'regular';
    // Accept community_id OR community_name (the nav dropdown passes the name).
    let communityId = b.community_id || null;
    let comm = null;
    if (communityId) {
      ({ data: comm } = await supabase.from('communities').select('name, management_company_id').eq('id', communityId).maybeSingle());
    } else if (b.community_name) {
      ({ data: comm } = await supabase.from('communities').select('id, name, management_company_id').eq('management_company_id', BEDROCK_MGMT_CO_ID).ilike('name', b.community_name).maybeSingle());
      communityId = comm && comm.id;
    }
    if (!communityId) return res.status(400).json({ error: 'community_required', hint: 'Provide community_id or a valid community_name.' });
    b.community_id = communityId;
    const row = {
      management_company_id: (comm && comm.management_company_id) || BEDROCK_MGMT_CO_ID,
      community_id: b.community_id,
      meeting_date: b.meeting_date || null,
      meeting_type: type,
      meeting_time: b.meeting_time || null,
      location: b.location || null,
      title: b.title || `${type[0].toUpperCase() + type.slice(1)} Meeting Agenda`,
      full_text: String(b.full_text),
      items: Array.isArray(b.items) ? b.items : null,
      status: b.status === 'final' ? 'final' : 'draft',
      created_by: b.created_by || 'staff',
    };
    const { data, error } = await supabase.from('meeting_agendas').insert(row).select('*').single();
    if (error) throw error;
    res.json({ agenda: data });
  } catch (err) {
    console.error('[agendas] create failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.get('/:id', async (req, res) => {
  try {
    const { data, error } = await supabase.from('meeting_agendas').select('*, communities:community_id(name)').eq('id', req.params.id).maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'not_found' });
    res.json({ agenda: { ...data, community_name: data.communities ? data.communities.name : null } });
  } catch (err) {
    console.error('[agendas] get failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.patch('/:id', express.json({ limit: '256kb' }), async (req, res) => {
  try {
    const allowed = ['meeting_date', 'meeting_type', 'meeting_time', 'location', 'title', 'full_text', 'items', 'status'];
    const patch = {};
    for (const k of allowed) if (k in (req.body || {})) patch[k] = req.body[k];
    if (patch.status && !['draft', 'final'].includes(patch.status)) return res.status(400).json({ error: 'bad_status' });
    if (!Object.keys(patch).length) return res.status(400).json({ error: 'nothing_to_update' });
    const { data, error } = await supabase.from('meeting_agendas').update(patch).eq('id', req.params.id).select('*').single();
    if (error) throw error;
    res.json({ agenda: data });
  } catch (err) {
    console.error('[agendas] patch failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.delete('/:id', async (req, res) => {
  try {
    const { error } = await supabase.from('meeting_agendas').delete().eq('id', req.params.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (err) {
    console.error('[agendas] delete failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

module.exports = { router };
