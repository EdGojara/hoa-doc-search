// ============================================================================
// lib/comms/broadcast/policy.js  (Ed 2026-12-04, migration 660)
// ----------------------------------------------------------------------------
// The broadcast rules as code, with no database in them, so every rule is
// tested directly (tests/test_broadcast_policy.js).
//
//   * notice classes: essential_statutory, essential_association, optional.
//     Email never satisfies a statutory notice by itself (Ed: "Do not assume
//     email satisfies statutory notice requirements"): every lot of a
//     statutory notice is listed for the legally required delivery method,
//     and the email is a courtesy copy.
//   * which lifecycle service a broadcast needs: optional broadcasts stop
//     while a community winds down (Ed, D11); essential notices continue to
//     the contract end date. lib/community/lifecycle.js decides.
//   * when the owner's approval is required (Ed: "require my approval before
//     community-wide distribution for now").
//   * the per-recipient email decision and its exclusion reason.
//   * homeowner-facing wording rules (no em dashes, no internal case numbers).
//   * the preview hash an approval is bound to.
// ============================================================================
const crypto = require('crypto');

const NOTICE_CLASSES = ['essential_statutory', 'essential_association', 'optional'];
const CHANNELS = ['email', 'portal'];
const AUDIENCES = ['owners_and_residents', 'owners_only', 'residents_only'];
const OPTIONAL_CATEGORIES = ['newsletter', 'events', 'surveys', 'community_news'];
const AI_PREPARERS = ['claire', 'amanda', 'annie', 'paige', 'reese', 'kat', 'emma', 'tessa', 'maggie', 'priya', 'mei', 'isabella', 'miranda', 'darby', 'phoebe'];

const LABELS = {
  essential_statutory: 'Essential notice required by law or the governing documents',
  essential_association: 'Essential association notice',
  optional: 'Optional community communication',
};

const SUPPRESSION_LABELS = {
  no_email: 'No email address on file',
  invalid_email: 'Email address is not usable',
  bounced: 'Email address bounced',
  complained: 'Marked an earlier email as spam',
  opted_out: 'Opted out of optional email',
  duplicate: 'Already receiving this broadcast at another lot or address',
  excluded_lot: 'Lot is excluded from homeowner counts',
  demo_blocked: 'Demo address (never sent)',
  community_not_operational: 'Community is not under management',
};

// Approval threshold for a targeted, staff-prepared broadcast (open decision
// D2 with Ed; conservative until he sets it).
function approvalThreshold(env = process.env) {
  const v = Number(env.BROADCAST_APPROVAL_THRESHOLD);
  return Number.isFinite(v) && v >= 0 ? v : 50;
}

/** Lifecycle service for a broadcast of this class. */
function lifecycleServiceFor(noticeClass) {
  return noticeClass === 'optional' ? 'broadcast_optional' : 'correspondence';
}

/** Is the audience narrowed below a whole community? */
function isTargeted(filter = {}) {
  const f = filter || {};
  return ['sections', 'streets', 'property_ids', 'contact_ids'].some((k) => Array.isArray(f[k]) && f[k].length > 0)
    || (Array.isArray(f.roles) && f.roles.includes('board'));
}

/**
 * Why this broadcast needs the owner's approval ([] = the preparer may release it).
 * Initially conservative: community-wide, statutory, AI-prepared, over the
 * threshold, or portfolio-wide.
 */
function approvalReasons({ campaign = {}, emailRecipients = 0, env = process.env } = {}) {
  const r = [];
  if (campaign.scope === 'all_communities') r.push('portfolio_wide');
  else if (!isTargeted(campaign.audience_filter)) r.push('community_wide');
  if (campaign.notice_class === 'essential_statutory') r.push('statutory_notice');
  if (campaign.prepared_by_persona) r.push('ai_prepared');
  const n = Number(emailRecipients) || 0;
  if (n > approvalThreshold(env)) r.push('over_threshold');
  return r;
}

const APPROVAL_REASON_LABELS = {
  portfolio_wide: 'Goes to every association',
  community_wide: 'Goes to a whole association',
  statutory_notice: 'Notice required by law or the governing documents',
  ai_prepared: 'Prepared by an AI teammate',
  over_threshold: 'More recipients than the approval threshold',
  approval_required_all: 'Every broadcast needs approval (current setting)',
};

/**
 * The email decision for one recipient row.
 * input: { emailStatus: 'valid'|'no_email'|'invalid_email'|'placeholder'|'management_inbox'|'multiple_emails',
 *          bounced, complained, optedOut, duplicate, excludedLot, prefersPaper, role }
 * returns { status: 'queued'|'suppressed'|'skipped', suppression_reason, needs_paper }
 */
function emailDecision(noticeClass, inp = {}) {
  const statutory = noticeClass === 'essential_statutory';
  const essential = noticeClass !== 'optional';
  const ownerLot = inp.role === 'owner' && !inp.excludedLot;
  // Statutory: the legally required method is always owed to each owner lot;
  // email is a courtesy copy (D4: consent and counsel review still open).
  let needsPaper = statutory && ownerLot && !inp.duplicateLot;
  const out = (status, reason, extraPaper = false) => ({ status, suppression_reason: reason, needs_paper: !!(needsPaper || (essential && ownerLot && !inp.duplicateLot && extraPaper)) });
  if (inp.excludedLot) return { status: 'suppressed', suppression_reason: 'excluded_lot', needs_paper: false };
  if (inp.duplicate) return out('skipped', 'duplicate');
  const st = inp.emailStatus || 'no_email';
  if (st === 'no_email') return out('suppressed', 'no_email', true);
  if (st !== 'valid') return out('suppressed', 'invalid_email', true);
  if (inp.bounced) return out('suppressed', 'bounced', true);
  if (inp.complained) return out('suppressed', 'complained', true);
  if (!essential && inp.optedOut) return out('suppressed', 'opted_out');
  // An essential association notice to an owner who asked for paper goes both ways.
  return out('queued', null, noticeClass === 'essential_association' && inp.prefersPaper);
}

// ---------------------------------------------------------------------------
// Homeowner-facing wording rules (Ed: no em dashes, no internal case numbers).
const EM_DASH = /—/;
const CASE_NO = /\b(?:case|violation|matter|ticket|objective|request|file)\s*(?:no\.?|number|#|id)\s*:?\s*[A-Z0-9][A-Z0-9-]{2,}/i;
const INTERNAL_ID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\b(?:VIO|DRV|ACC|ARC|OBJ|CASE)-\d{2,}\b/i;
function stripTags(html) { return String(html || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' '); }
/** Problems in homeowner-facing text. [] = fine. */
function wordingProblems({ subject = '', html = '', text = '' } = {}) {
  const all = [subject, stripTags(html), text].join('\n');
  const p = [];
  if (EM_DASH.test(all)) p.push({ code: 'em_dash', message: 'Homeowner messages do not use em dashes. Use a comma, a colon or two sentences.' });
  if (CASE_NO.test(all) || INTERNAL_ID.test(all)) p.push({ code: 'internal_reference', message: 'Homeowner messages do not show internal case numbers or record ids.' });
  return p;
}

// ---------------------------------------------------------------------------
// The preview hash: content + attachments + channels + class + schedule + the
// exact recipient ledger (who, which lot, which channel, which outcome).
// Approval and release both require it; any change means "preview again".
function canonical(v) {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') return Object.keys(v).sort().reduce((o, k) => { o[k] = canonical(v[k]); return o; }, {});
  return v === undefined ? null : v;
}
function previewHash(campaign = {}, rows = []) {
  const content = {
    subject: campaign.subject_template || '', body: campaign.body_html_template || '', text: campaign.body_text_template || '',
    // The exact files: path (random, never overwritten) plus the bytes' sha256 recorded at upload.
    attachments: (campaign.attachments || []).map((a) => [a.storage_path, a.filename, a.sha256 || '', a.size_bytes || 0]),
    channels: [...(campaign.channels || ['email'])].sort(), notice_class: campaign.notice_class || 'optional',
    notice_category: campaign.notice_category || null, register: campaign.register || null,
    scope: campaign.scope || null, target: campaign.target_community_id || null, audience: campaign.audience || null,
    filter: campaign.audience_filter || {}, scheduled_for: campaign.scheduled_for || null,
    reply_to: campaign.reply_to_mailbox || null,
    // Ed 2026-12-04: the portal presentation is part of what was approved too.
    portal_pinned: !!campaign.portal_pinned, portal_expires_at: campaign.portal_expires_at || null,
  };
  const ledger = rows.map((r) => [r.channel, r.contact_id || '', r.property_id || '', String(r.email || '').toLowerCase(), r.status, r.suppression_reason || '', r.needs_paper ? 1 : 0])
    .map((x) => x.join('|')).sort();
  return crypto.createHash('sha256').update(JSON.stringify(canonical({ content, ledger }))).digest('hex');
}

/** Validate a draft body from the composer. Returns [] or problem codes. */
function draftProblems(b = {}) {
  const p = [];
  if (!b.subject_template || !String(b.subject_template).trim()) p.push('subject_template_required');
  if (!b.body_html_template || !String(b.body_html_template).trim()) p.push('body_html_template_required');
  if (b.notice_class && !NOTICE_CLASSES.includes(b.notice_class)) p.push('invalid_notice_class');
  if (b.channels && (!Array.isArray(b.channels) || !b.channels.length || b.channels.some((c) => !CHANNELS.includes(c)))) p.push('invalid_channels');
  if (b.audience && !AUDIENCES.includes(b.audience)) p.push('invalid_audience');
  if (b.scope && !['single_community', 'all_communities'].includes(b.scope)) p.push('invalid_scope');
  if ((b.scope || 'single_community') === 'single_community' && !b.target_community_id && !b.is_template) p.push('target_community_id_required_for_single_community');
  if (b.notice_class === 'optional' && b.notice_category && !OPTIONAL_CATEGORIES.includes(b.notice_category)) p.push('invalid_optional_category');
  if (b.prepared_by_persona && !AI_PREPARERS.includes(String(b.prepared_by_persona).toLowerCase())) p.push('unknown_ai_preparer');
  if (b.scheduled_for != null && b.scheduled_for !== '' && !/(?:Z|[+-]\d{2}:\d{2})$/.test(String(b.scheduled_for))) p.push('scheduled_for_needs_timezone');
  return p;
}

module.exports = {
  NOTICE_CLASSES, CHANNELS, AUDIENCES, OPTIONAL_CATEGORIES, AI_PREPARERS, LABELS, SUPPRESSION_LABELS, APPROVAL_REASON_LABELS,
  approvalThreshold, lifecycleServiceFor, isTargeted, approvalReasons, emailDecision, wordingProblems, previewHash, draftProblems,
};
