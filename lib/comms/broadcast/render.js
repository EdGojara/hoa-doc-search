// ============================================================================
// lib/comms/broadcast/render.js  (moved from api/email_campaigns.js, 2026-12-04)
// ----------------------------------------------------------------------------
// One render pipeline for a broadcast, email and portal alike: the stored
// (sanitized) body + per-recipient {{variables}} + the community's letterhead.
// Rendering is deterministic, so a recipient's copy is reproduced on demand
// from the one stored body; nothing per-recipient is stored but the subject.
//
// Footers (homeowner-facing, no em dashes, no internal ids):
//   optional              why you got this + one-click unsubscribe link
//   essential_association why you got this; not an unsubscribe-able notice
//   essential_statutory   official notice; the required notice also comes by
//                         the method the law or governing documents require
// ============================================================================
const crypto = require('crypto');

const BEDROCK_PHONE = '(832) 588-2485';
const BEDROCK_EMAIL = 'info@bedrocktx.com';

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function substituteTemplate(template, ctx, { html = false } = {}) {
  if (!template) return '';
  const vars = {
    community_name: ctx.community_name || '',
    community_legal_name: ctx.community_legal_name || ctx.community_name || '',
    recipient_first_name: ctx.first_name || 'there',
    recipient_full_name: ctx.full_name || '',
    bedrock_phone: BEDROCK_PHONE,
    bedrock_email: BEDROCK_EMAIL,
    today_date: new Date().toLocaleDateString('en-US', { timeZone: 'America/Chicago', month: 'long', day: 'numeric', year: 'numeric' }),
  };
  // Values are escaped into HTML bodies: a name is data, never markup.
  return String(template).replace(/\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/g, (_m, key) => {
    const v = vars[key] != null ? String(vars[key]) : '';
    return html ? escapeHtml(v) : v;
  });
}

const REGISTER_EYEBROW = { engagement: 'Community Update', operational: 'Community Notice', compliance: 'Official Notice' };
const CLASS_EYEBROW = { optional: 'Community Update', essential_association: 'Community Notice', essential_statutory: 'Official Notice' };
const DEFAULT_BRAND = { primary_color: '#2A4054', accent_color: '#B5946B', text_on_primary: 'light', logo_height_px: 40 };
const HEX = /^#[0-9a-f]{3,8}$/i;
const color = (v, d) => (HEX.test(String(v || '')) ? v : d);

async function resolveLogoUrl(supabase, storagePath) {
  if (!storagePath) return null;
  try {
    const { data } = await supabase.storage.from('documents').createSignedUrl(storagePath, 60 * 60 * 24 * 7);
    return (data && data.signedUrl) || null;
  } catch (_) { return null; }
}

function footerFor(ctx) {
  const comm = escapeHtml(ctx.community_name || 'your association');
  if (ctx.notice_class === 'essential_statutory') {
    return `You are receiving this official notice as an owner in ${comm}. This email is a courtesy copy; the notice is also delivered by the method the law or the governing documents require. Please keep it for your records.`;
  }
  if (ctx.notice_class === 'essential_association') {
    return `You are receiving this notice as a member of ${comm}. Association notices are sent to every affected owner and are not part of optional email.`;
  }
  const un = ctx.unsubscribe_url ? ` <a href="${escapeHtml(ctx.unsubscribe_url)}" style="color:#6b7280;">Unsubscribe from optional community email</a>. Official association notices will still reach you.` : '';
  return `You are receiving this community update from ${comm}.${un}`;
}

function attachmentBlock(ctx) {
  const list = (ctx.attachment_links || []).filter((a) => a && a.url);
  if (!list.length) return '';
  const items = list.map((a) => `<li style="margin:4px 0;"><a href="${escapeHtml(a.url)}" style="color:#0B1D34;">${escapeHtml(a.filename || 'Attachment')}</a></li>`).join('');
  return `<div style="margin-top:20px; padding:12px 16px; background:#f7f6f1; border-radius:8px;"><div style="font-size:12px; color:#555; font-weight:600; margin-bottom:4px;">Attachments</div><ul style="margin:0; padding-left:18px; font-size:14px;">${items}</ul></div>`;
}

function wrapInLetterhead(bodyHtml, ctx) {
  const brand = ctx.brand || DEFAULT_BRAND;
  const primary = color(brand.primary_color, DEFAULT_BRAND.primary_color);
  const accent = color(brand.accent_color, DEFAULT_BRAND.accent_color);
  const isLight = (brand.text_on_primary || DEFAULT_BRAND.text_on_primary) === 'light';
  const bandText = isLight ? '#ffffff' : '#0a0a0a';
  const subText = isLight ? 'rgba(255,255,255,0.7)' : 'rgba(10,10,10,0.6)';
  const eyebrow = (ctx.notice_class && CLASS_EYEBROW[ctx.notice_class]) || REGISTER_EYEBROW[ctx.register] || REGISTER_EYEBROW.operational;
  const official = ctx.notice_class === 'essential_statutory' || ctx.register === 'compliance';
  const bodyBorder = official ? `2px solid ${accent}` : '1px solid #e5e3da';
  const signoff = ctx.signoff_signature ? escapeHtml(ctx.signoff_signature) : `The ${escapeHtml(ctx.community_name || 'Community')} Board`;
  const logoH = Math.min(Math.max(Number(brand.logo_height_px) || 40, 20), 120);
  const logoBlock = ctx.logo_url
    ? `<img src="${escapeHtml(ctx.logo_url)}" alt="${escapeHtml(ctx.community_name || '')}" style="max-height:${logoH}px; display:block; margin-bottom:12px; max-width:240px;">`
    : '';
  return `<!DOCTYPE html>
<html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="margin:0; padding:0; background:#f5f4ed; font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif; color:#1a1a1a;">
  <div style="max-width:600px; margin:0 auto; padding:24px 16px;">
    <div style="background:${primary}; color:${bandText}; padding:26px 30px; border-radius:10px 10px 0 0;">
      ${logoBlock}
      <div style="font-size:11px; letter-spacing:0.18em; color:${accent}; text-transform:uppercase; margin-bottom:8px; font-weight:600;">${eyebrow}</div>
      <div style="font-family:Georgia,'Times New Roman',serif; font-size:24px; font-weight:500; line-height:1.2; color:${bandText};">${escapeHtml(ctx.community_name || '')}</div>
      ${ctx.community_legal_name && ctx.community_legal_name !== ctx.community_name ? `<div style="font-size:12.5px; color:${subText}; margin-top:6px;">${escapeHtml(ctx.community_legal_name)}</div>` : ''}
    </div>
    <div style="background:#fff; padding:32px 30px; border:${bodyBorder}; border-top:0; border-radius:0 0 10px 10px; font-size:15px; line-height:1.6; color:#222;">
      ${bodyHtml}
      ${attachmentBlock(ctx)}
      <div style="margin-top:24px; padding-top:18px; border-top:1px solid #e5e3da; font-size:14px; color:#555;">
        <div>Thanks,</div>
        <div style="margin-top:4px; font-weight:500; color:#1a1a1a;">${signoff}</div>
      </div>
    </div>
    <div style="text-align:center; padding:22px 16px 4px; font-size:11px; color:#6b7280; line-height:1.7;">
      <div style="margin-bottom:10px;">${footerFor(ctx)}</div>
      <div>Community management by <strong style="color:#0B1D34;">Bedrock Association Management</strong></div>
      <div style="margin-top:6px; font-size:10.5px;">${BEDROCK_PHONE} · <a href="mailto:${BEDROCK_EMAIL}" style="color:#0B1D34;">${BEDROCK_EMAIL}</a></div>
      ${ctx.reply_hint ? `<div style="margin-top:6px; font-size:10.5px;">${escapeHtml(ctx.reply_hint)}</div>` : ''}
    </div>
  </div>
</body></html>`;
}

/** Plain-text alternative from the sanitized body (no markup, no tracking). */
function htmlToText(html) {
  return String(html || '')
    .replace(/<\s*br\s*\/?>/gi, '\n').replace(/<\/(p|div|h[1-6]|li|tr)>/gi, '\n').replace(/<li[^>]*>/gi, '- ')
    .replace(/<a [^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href, t) => `${t.replace(/<[^>]+>/g, '')} (${href})`)
    .replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

// ---------------------------------------------------------------------------
// Signed links in a broadcast email (no sign-in needed, nothing guessable):
//   /api/broadcast/u/<token>   unsubscribe from optional email (recipient row)
//   /api/broadcast/a/<token>   one attachment of one campaign, for one recipient
function linkSecret(env = process.env) {
  return env.BROADCAST_LINK_SECRET || env.PORTAL_COOKIE_SECRET || env.STAFF_GATE_SECRET || null;
}
function sign(payload, env = process.env) {
  const secret = linkSecret(env);
  if (!secret) throw new Error('no link signing secret configured');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const mac = crypto.createHmac('sha256', secret).update(body).digest('base64url').slice(0, 32);
  return `${body}.${mac}`;
}
function verify(token, env = process.env) {
  const secret = linkSecret(env);
  if (!secret || !token || typeof token !== 'string') return null;
  const [body, mac] = token.split('.');
  if (!body || !mac) return null;
  const want = crypto.createHmac('sha256', secret).update(body).digest('base64url').slice(0, 32);
  if (want.length !== mac.length || !crypto.timingSafeEqual(Buffer.from(want), Buffer.from(mac))) return null;
  try { return JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch (_) { return null; }
}

/** The per-recipient render: subject, html, text. `base` is the public link origin. */
function renderFor(campaign, recipient, community, { logoUrl = null, base = '', reply_hint = null } = {}) {
  const ctx = {
    community_name: recipient.community_name || (community && community.name) || '',
    community_legal_name: recipient.community_legal_name || (community && community.legal_name) || '',
    first_name: recipient.recipient_first_name || 'there',
    full_name: recipient.recipient_full_name || '',
    register: campaign.register || 'operational',
    notice_class: campaign.notice_class || 'optional',
    brand: (community && community.brand) || null,
    logo_url: logoUrl,
    signoff_signature: (community && community.signoff_signature) || null,
    reply_hint,
  };
  if (recipient.id && base) {
    if (ctx.notice_class === 'optional') ctx.unsubscribe_url = `${base}/api/broadcast/u/${sign({ r: recipient.id })}`;
    ctx.attachment_links = (campaign.attachments || []).map((a, i) => ({ filename: a.filename, url: `${base}/api/broadcast/a/${sign({ c: campaign.id, r: recipient.id, i })}` }));
  } else {
    ctx.attachment_links = (campaign.attachments || []).map((a) => ({ filename: a.filename, url: '#' }));
  }
  const subject = substituteTemplate(campaign.subject_template, ctx);
  const body = substituteTemplate(campaign.body_html_template, ctx, { html: true });
  const html = wrapInLetterhead(body, ctx);
  const textBody = campaign.body_text_template ? substituteTemplate(campaign.body_text_template, ctx) : htmlToText(body);
  const text = `${textBody}\n\n${htmlToText(footerFor(ctx))}`;
  return { subject, html, text, unsubscribe_url: ctx.unsubscribe_url || null };
}

module.exports = {
  BEDROCK_PHONE, BEDROCK_EMAIL, escapeHtml, substituteTemplate, wrapInLetterhead, resolveLogoUrl, htmlToText, footerFor,
  renderFor, sign, verify, DEFAULT_BRAND,
};
