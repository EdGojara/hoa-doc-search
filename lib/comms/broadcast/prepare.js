// ============================================================================
// lib/comms/broadcast/prepare.js  (Ed 2026-12-04, migration 660)
// ----------------------------------------------------------------------------
// The ONE way a broadcast comes into being, for staff (api/email_campaigns.js),
// AI teammates (preparedByPersona), the meeting-notice blast (api/agendas.js)
// and the newsletter/flyer send (api/newsletters.js). It only ever creates a
// DRAFT: sending is a separate, gated step (preview, approval, release).
//
// The body is sanitized here (lib/comms/sanitize), so nothing unsafe is stored.
// Wording problems (em dashes, internal case numbers) are returned as
// warnings on a draft and block submission for approval.
// ============================================================================
const P = require('./policy');
const { cleanHtml, cleanText } = require('../sanitize');
const { BEDROCK_MGMT_CO_ID } = require('../../company');

const TEMPLATE_IDS = ['free_form', 'annual_report', 'monthly_newsletter', 'meeting_notice', 'amenity_announcement', 'board_packet_companion'];
const REGISTER_FOR = { essential_statutory: 'compliance', essential_association: 'operational', optional: 'engagement' };

/** PURE: the row a draft is stored as. Throws { code: 'invalid', problems } on bad input. */
function draftRow(b = {}, { userId = null, userName = null } = {}) {
  const problems = P.draftProblems(b);
  if (b.template_id && !TEMPLATE_IDS.includes(b.template_id)) problems.push('invalid_template_id');
  if (problems.length) throw Object.assign(new Error(problems.join(', ')), { code: 'invalid', problems });
  const notice_class = b.notice_class || 'optional';
  const scope = b.scope || 'single_community';
  const f = b.audience_filter || {};
  const list = (v) => (Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean).slice(0, 2000) : undefined);
  const audience_filter = {};
  for (const k of ['sections', 'streets', 'property_ids', 'contact_ids']) if (list(f[k]) && list(f[k]).length) audience_filter[k] = list(f[k]);
  if (Array.isArray(f.roles) && f.roles.includes('board')) audience_filter.roles = ['board'];
  return {
    management_company_id: BEDROCK_MGMT_CO_ID,
    scope, target_community_id: scope === 'single_community' ? (b.target_community_id || null) : null,
    subject_template: cleanText(b.subject_template).slice(0, 300),
    body_html_template: cleanHtml(b.body_html_template),
    body_text_template: b.body_text_template ? cleanText(b.body_text_template) : null,
    audience: b.audience || 'owners_only',
    register: REGISTER_FOR[notice_class],
    notice_class,
    notice_category: notice_class === 'optional' ? (b.notice_category || null) : (b.notice_category ? String(b.notice_category).slice(0, 60) : null),
    channels: [...new Set(b.channels && b.channels.length ? b.channels : ['email'])],
    audience_filter,
    scheduled_for: b.scheduled_for || null,
    portal_pinned: b.portal_pinned === true,
    portal_expires_at: b.portal_expires_at || null,
    reply_to_mailbox: b.reply_to_mailbox ? String(b.reply_to_mailbox).trim().toLowerCase() : null,
    template_id: b.template_id || null,
    structured_content: b.structured_content && typeof b.structured_content === 'object' ? b.structured_content : {},
    is_template: b.is_template === true,
    template_name: b.is_template ? (cleanText(b.template_name) || cleanText(b.subject_template)).slice(0, 120) : null,
    source_type: b.source_type || 'manual',
    source_id: b.source_id || null,
    prepared_by_persona: b.prepared_by_persona ? String(b.prepared_by_persona).toLowerCase() : null,
    created_by_user_id: userId,
    created_by: userName || (b.prepared_by_persona ? String(b.prepared_by_persona) : null),
    notes: b.notes ? cleanText(b.notes).slice(0, 2000) : null,
    status: 'draft',
  };
}

/** Reply-To must be one of the ingested teammate mailboxes (replies flow into Communications). */
function replyToAllowed(addr, env = process.env) {
  if (!addr) return true;
  const allow = String(env.BROADCAST_REPLY_TO_ALLOWED || 'claire@bedrocktx.com,amanda@bedrocktx.com,annie@bedrocktx.com,paige@bedrocktx.com,info@bedrocktx.com')
    .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return allow.includes(String(addr).trim().toLowerCase());
}

/**
 * Create a broadcast draft. Returns { campaign, warnings }.
 * opts: { userId, userName } for staff; b.prepared_by_persona for an AI teammate.
 */
async function prepareBroadcast(supabase, b = {}, opts = {}) {
  const row = draftRow(b, opts);
  if (!replyToAllowed(row.reply_to_mailbox)) throw Object.assign(new Error('reply_to must be a team mailbox'), { code: 'invalid', problems: ['reply_to_not_team_mailbox'] });
  if (row.target_community_id) {
    const lc = await require('../../community/lifecycle').canDo(P.lifecycleServiceFor(row.notice_class), row.target_community_id);
    if (!lc.allowed) throw Object.assign(new Error(lc.reason), { code: 'community_not_operational', reason: lc.reason });
  }
  const { data, error } = await supabase.from('email_campaigns').insert(row).select('*').single();
  if (error) throw error;
  if (row.prepared_by_persona) console.log(`[broadcast] draft ${data.id} prepared by ${row.prepared_by_persona}`);
  return { campaign: data, warnings: P.wordingProblems({ subject: row.subject_template, html: row.body_html_template, text: row.body_text_template }) };
}

module.exports = { prepareBroadcast, draftRow, replyToAllowed, TEMPLATE_IDS, REGISTER_FOR };
