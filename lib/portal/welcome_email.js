// ============================================================================
// lib/portal/welcome_email.js  (Ed 2026-12-02)
// ----------------------------------------------------------------------------
// "Once a homeowner's registration is verified and portal access is approved,
// automatically send a welcome email with a secure sign-in link and brief
// instructions. ... Respect the association's launch hold. Claire should be able
// to see whether the email was successfully delivered and resend it if necessary."
//
// EVENT-DRIVEN: called from the access grant (lib/portal/access_request.js
// applyVerifiedAccess) and from the staff resend; never from a poll.
//
// LAUNCH HOLD: for a held association nothing is sent. The welcome is recorded
// as queued on the request and stays queued. When the owner releases the
// association, the queued welcomes are sent only by his separate send action
// (POST /api/portal-admin/community/:id/access-request-welcomes/send, owner only,
// refused while held): a release never blasts on its own.
//
// SENDER: Bedrock's bedrocktx.com sender through the one Resend path
// (lib/notifications/email.js). With any other sender configured the email is
// NOT sent and the request shows "not sent: sender is not a bedrocktx.com
// address" (visible, never silent). Demo associations are suppressed by the demo
// outbound guard and show "suppressed (demo)".
//
// LINK: a fresh 7-day invitation sign-in link (portal_magic_links, the same
// mechanism as staff invitations). It opens the confirm page (portal-login.html
// "Sign in" button), so an email scanner that follows links cannot use it up.
//
// STATUS for Claire: the send result is stored on the request (subject_refs.welcome:
// state, message id, error, attempts). deliveryStatus() asks Resend for the
// message's latest event (delivered, bounced, ...) on demand when staff open it.
// ============================================================================
'use strict';
const crypto = require('crypto');

const { isBedrockSender } = require('../email/sender_policy');   // bedrocktx.com or bedrocktxai.com (Ed 2026-12-02)
const LINK_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// The printed address and the link base come from the ONE portal config
// (lib/portal/public_host): PORTAL_PUBLIC_ADDRESS (default portal.bedrocktxai.com)
// and PUBLIC_PORTAL_URL (unset before the domain is live: the app host).
const PH = require('./public_host');
function publicAddress(env = process.env) { return PH.publicAddress(env); }
function signInBase(env = process.env) { return PH.portalLinkBase(null, env); }

/** PURE: the welcome email. */
function renderWelcome({ personName, associationName, email, link, env = process.env }) {
  const first = require('../email/salutation').firstKnownName([personName]);
  const hello = first ? `Hello ${first},` : 'Hello,';
  const assoc = associationName || 'your association';
  const addr = publicAddress(env);
  const subject = `Your ${assoc} homeowner portal access is ready`;
  const text = `${hello}

Your request for access to the ${assoc} homeowner portal is approved.

Sign in now with this secure link (it works once and expires in 7 days):
${link}

Next time, go to ${addr}, enter ${email}, and select Send sign-in link. We will email you a new link each time. No password is needed.

Questions? Call (832) 588-2485 or email info@bedrocktx.com.

Bedrock Association Management`;
  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#f1f3f6;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f1f3f6;padding:28px 12px;"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:14px;overflow:hidden;border:1px solid #e6e9ee;">
<tr><td style="background:#0B1D34;padding:24px 30px;"><div style="color:#ffffff;font-family:Georgia,'Times New Roman',serif;font-size:19px;font-weight:700;">Bedrock Association Management</div>
<div style="color:#D4AF37;font-family:Arial,Helvetica,sans-serif;font-size:12px;letter-spacing:1.5px;text-transform:uppercase;margin-top:4px;">${esc(assoc)}</div></td></tr>
<tr><td style="padding:28px 30px 6px;font-family:Arial,Helvetica,sans-serif;color:#334155;font-size:15px;line-height:1.6;">
<p style="margin:0 0 14px;">${esc(hello)}</p>
<p style="margin:0 0 14px;">Your request for access to the ${esc(assoc)} homeowner portal is approved.</p>
<p style="margin:0 0 22px;">Sign in now with this secure link. It works once and expires in 7 days.</p></td></tr>
<tr><td align="center" style="padding:0 30px 24px;"><a href="${esc(link)}" style="display:inline-block;background:#D4AF37;color:#0B1D34;font-family:Arial,Helvetica,sans-serif;font-size:15px;font-weight:700;text-decoration:none;padding:13px 32px;border-radius:9px;">Sign in to your portal</a></td></tr>
<tr><td style="padding:0 30px 24px;font-family:Arial,Helvetica,sans-serif;color:#334155;font-size:14px;line-height:1.6;">
<p style="margin:0 0 10px;"><b>Next time:</b> go to <b>${esc(addr)}</b>, enter ${esc(email)}, and select Send sign-in link. We email you a new link each time. No password is needed.</p>
<p style="margin:0;">Questions? Call (832) 588-2485 or email <a href="mailto:info@bedrocktx.com" style="color:#0B1D34;">info@bedrocktx.com</a>.</p></td></tr>
</table><div style="font-family:Arial,Helvetica,sans-serif;color:#94a3b8;font-size:11px;margin-top:14px;">Bedrock Association Management</div>
</td></tr></table></body></html>`;
  return { subject, html, text };
}

async function must(q, what) { const { data, error } = await q; if (error) throw new Error(`${what}: ${error.message}`); return data; }

async function record(supabase, obj, welcome, summary, actor) {
  const refs = { ...(obj.subject_refs || {}), welcome };
  const { error } = await supabase.from('objectives').update({ subject_refs: refs, last_activity_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq('id', obj.id);
  if (error) throw new Error(`welcome status: ${error.message}`);
  obj.subject_refs = refs;
  const { error: e2 } = await supabase.from('objective_events').insert({ objective_id: obj.id, actor: actor || 'system', kind: 'note', summary });
  if (e2) console.warn('[welcome_email] event not recorded:', e2.message);
}

/**
 * Send (or queue) the welcome for a verified request. obj: the request objective
 * (subject_refs.portal_user_id set). opts.force: the owner's post-release send
 * or a staff resend (still refused while held). Never throws for a send failure:
 * the failure is recorded and returned.
 */
async function sendWelcome(supabase, obj, { actor = 'system', resend = false, env = process.env, sendEmail = null } = {}) {
  const r = obj.subject_refs || {};
  if (!r.portal_user_id) return { ok: false, state: 'not_verified' };
  const prev = r.welcome || {};
  const attempts = (prev.attempts || 0) + 1;
  const communityId = obj.community_id || (r.match && r.match.community_id) || null;
  const LH = require('./launch_hold');
  // A demo association has no real homeowners: not held (the same exemption as its
  // sign-in links, lib/portal/launch_hold). Its emails still pass the demo guard.
  const { data: cRow, error: cErr } = communityId ? await supabase.from('communities').select('is_demo').eq('id', communityId).maybeSingle() : { data: null, error: null };
  if (cErr) throw new Error(`association: ${cErr.message}`);
  const held = !communityId || (!(cRow && cRow.is_demo === true) && (await LH.heldCommunityIds(supabase, [communityId])).size > 0);
  if (held) {
    const w = { ...prev, state: 'queued_launch_hold', queued_at: prev.queued_at || new Date().toISOString(), attempts: prev.attempts || 0 };
    await record(supabase, obj, w, 'welcome email queued: the association\'s launch hold is on', actor);
    return { ok: true, state: w.state };
  }
  const users = await must(supabase.from('portal_users').select('id, email, full_name, status, contact_id').eq('id', r.portal_user_id).limit(1), 'portal account');
  const user = users[0];
  if (!user || user.status === 'revoked') {
    const w = { ...prev, state: 'not_sent', error: 'account_not_active', attempts };
    await record(supabase, obj, w, 'welcome email not sent: the portal account is not active', actor);
    return { ok: false, state: w.state, error: w.error };
  }
  const from = String(env.RESEND_FROM_EMAIL || '');
  if (!isBedrockSender(from)) {
    const w = { ...prev, state: 'not_sent', error: 'sender_not_bedrock', attempts, last_attempt_at: new Date().toISOString() };
    await record(supabase, obj, w, 'welcome email NOT sent: the configured sender is not a Bedrock verified sender (RESEND_FROM_EMAIL)', actor);
    console.error('[welcome_email] not sent: RESEND_FROM_EMAIL is not a Bedrock verified sender');
    return { ok: false, state: w.state, error: w.error };
  }
  // A fresh sign-in link; earlier unused links for this account stop working.
  const now = new Date();
  const { error: supErr } = await supabase.from('portal_magic_links').update({ used_at: now.toISOString(), used_user_agent: 'superseded_by_welcome' }).eq('portal_user_id', user.id).is('used_at', null);
  if (supErr) throw new Error(`supersede links: ${supErr.message}`);
  const token = crypto.randomBytes(32).toString('hex');
  await must(supabase.from('portal_magic_links').insert({ portal_user_id: user.id, token, purpose: 'invite', expires_at: new Date(now.getTime() + LINK_TTL_MS).toISOString(), created_by: `access_request_welcome:${actor}` }).select('id'), 'sign-in link');
  const link = `${signInBase(env)}/portal-login.html?token=${token}`;
  const comm = communityId ? (await must(supabase.from('communities').select('name').eq('id', communityId).limit(1), 'association'))[0] : null;
  let personName = user.full_name || null;
  if (user.contact_id) {
    const c = await must(supabase.from('contacts').select('full_name, preferred_name').eq('id', user.contact_id).limit(1), 'contact');
    if (c[0]) personName = c[0].preferred_name || c[0].full_name || personName;
  }
  const msg = renderWelcome({ personName, associationName: comm && comm.name, email: user.email, link, env });
  const send = sendEmail || require('../notifications/email').sendEmail;
  const res = await send({ to: user.email, subject: msg.subject, html: msg.html, text: msg.text, communityId,
    tags: [{ name: 'module', value: 'portal_welcome' }], idempotencyKey: `portal-welcome-${r.request_id}-${attempts}` });
  const state = res && res.ok ? 'sent' : (res && res.suppressed ? 'suppressed_demo' : 'failed');
  const w = { state, message_id: (res && res.vendor_message_id) || null, error: res && !res.ok ? String(res.error || res.reason || 'send failed').slice(0, 200) : null,
    sent_at: state === 'sent' ? now.toISOString() : prev.sent_at || null, attempts, last_attempt_at: now.toISOString(), delivery: null, queued_at: prev.queued_at || null };
  await record(supabase, obj, w, `welcome email ${resend ? 're' : ''}${state === 'sent' ? 'sent' : state === 'suppressed_demo' ? 'suppressed (demo association)' : `failed (${w.error})`}`, actor);
  const { error: aErr } = await supabase.from('portal_audit_log').insert({ portal_user_id: user.id, action: resend ? 'welcome_email_resent' : 'welcome_email_sent', performed_by: actor,
    notes: `request=${r.request_id} state=${state}${w.message_id ? ` id=${w.message_id}` : ''}${w.error ? ` error=${w.error}` : ''}` });
  if (aErr) console.warn('[welcome_email] audit not recorded:', aErr.message);
  return { ok: state === 'sent', state, message_id: w.message_id, error: w.error };
}

/** Ask Resend for the message's latest event (on demand). Never throws. */
async function deliveryStatus(messageId, { env = process.env, fetchImpl = fetch } = {}) {
  if (!messageId) return { ok: false, error: 'no_message' };
  if (!env.RESEND_API_KEY) return { ok: false, error: 'not_configured' };
  try {
    const r = await fetchImpl(`https://api.resend.com/emails/${encodeURIComponent(messageId)}`, { headers: { Authorization: `Bearer ${env.RESEND_API_KEY}` } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return { ok: false, error: j.message || `HTTP ${r.status}` };
    return { ok: true, last_event: j.last_event || null, checked_at: new Date().toISOString() };
  } catch (e) { return { ok: false, error: e.message }; }
}

module.exports = { renderWelcome, sendWelcome, deliveryStatus, publicAddress, signInBase };
