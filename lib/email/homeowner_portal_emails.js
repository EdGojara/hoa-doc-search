// ============================================================================
// lib/email/homeowner_portal_emails.js  (Ed 2026-12-04)
// ----------------------------------------------------------------------------
// Ed: "Make the welcome, resend and sign-in emails consistent with the invitation email." One voice, one layout, one
// set of facts for every email that gives a homeowner a link to the Homeowner Portal:
//   invitation   the portal invitation (owner's bulk invite, create-user, staff invite)   link: 7 days
//   resend       a staff resend of the invitation                                          link: 7 days
//   welcome      after an access request is verified                                       link: 7 days
//   signin       the homeowner asked for a sign-in link on the sign-in page                link: 24 hours
// "Homeowner Portal" everywhere; the printed address is the ONE portal address (lib/portal/public_host.publicAddress,
// portal.bedrocktxai.com); features are only those the association shows (lib/portal/homeowner_features, fail-closed);
// no dashes; a plain-text part always. PURE: nothing here sends.
// ============================================================================
'use strict';

const NAVY = '#0B1D34';
const GOLD = '#D4AF37';
const INK = '#334155';
const FAINT = '#94a3b8';
const PHONE = '(832) 588-2485';
const EMAIL = 'info@bedrocktx.com';
const INVITE_DAYS = 7;
const SIGNIN_HOURS = 24;

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const address = (env = process.env) => require('../portal/public_host').publicAddress(env);
function greeting(name) { const f = require('./salutation').firstKnownName([name]); return f ? `Hi ${f},` : 'Hello,'; }

/** PURE: the feature sentence, naming only what this association shows. null when nothing beyond the basics. */
function featureSentence(f) {
  const x = f || {};
  const parts = [];
  if (x.balance) parts.push('view your account balance', 'review your transaction history');
  if (x.balance && x.payments) parts.push('pay your annual assessment');
  if (x.compliance) parts.push('view property compliance notices');
  if (x.arc) parts.push('submit architectural requests');
  if (!parts.length) return null;
  return `You can now ${require('../portal/homeowner_features').joinList(parts)}, all in one place.`;
}

function layout({ header, paras, button, after, env }) {
  const p = (t) => `<p style="margin:0 0 14px 0;">${t}</p>`;
  return `<!doctype html>
<html>
<body style="margin:0; padding:0; background:#f1f3f6;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f1f3f6; padding:32px 12px;">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:540px; background:#ffffff; border-radius:14px; overflow:hidden; border:1px solid #e6e9ee;">
        <tr><td style="background:${NAVY}; padding:26px 32px;">
          <div style="color:#ffffff; font-family:Georgia,'Times New Roman',serif; font-size:19px; font-weight:700; letter-spacing:0.2px;">Bedrock Association Management</div>
          <div style="color:${GOLD}; font-family:Arial,Helvetica,sans-serif; font-size:12px; letter-spacing:1.5px; text-transform:uppercase; margin-top:4px;">${esc(header)}</div>
        </td></tr>
        <tr><td style="padding:30px 32px 6px 32px; font-family:Arial,Helvetica,sans-serif; color:${INK}; font-size:15px; line-height:1.6;">
          ${paras.map(p).join('\n          ')}
        </td></tr>
        <tr><td align="center" style="padding:8px 32px 26px 32px;">
          <a href="${esc(button.href)}" style="display:inline-block; background:${GOLD}; color:${NAVY}; font-family:Arial,Helvetica,sans-serif; font-size:15px; font-weight:700; text-decoration:none; padding:13px 34px; border-radius:9px;">${esc(button.label)}</a>
        </td></tr>
        <tr><td style="padding:0 32px 8px 32px; font-family:Arial,Helvetica,sans-serif; color:${INK}; font-size:14px; line-height:1.6;">
          ${after.map(p).join('\n          ')}
        </td></tr>
        <tr><td style="padding:0 32px 28px 32px; font-family:Arial,Helvetica,sans-serif; color:${INK}; font-size:14px; line-height:1.6;">
          <p style="margin:6px 0 0 0;">Thank you,<br>Bedrock Association Management</p>
        </td></tr>
        <tr><td style="padding:14px 32px 22px 32px; font-family:Arial,Helvetica,sans-serif; color:${FAINT}; font-size:12px; line-height:1.6; border-top:1px solid #eef1f5;">
          If the button does not work, copy this link into your browser:<br><span style="word-break:break-all;">${esc(button.href)}</span>
        </td></tr>
      </table>
      <div style="font-family:Arial,Helvetica,sans-serif; color:${FAINT}; font-size:11px; margin-top:16px;">Bedrock Association Management &middot; ${PHONE} &middot; ${EMAIL} &middot; ${esc(address(env))}</div>
    </td></tr>
  </table>
</body>
</html>`;
}

const strip = (s) => String(s).replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
function plain({ hello, paras, button, after }) {
  return [hello, ...paras.slice(1).map(strip), `${button.label}: ${button.href}`, ...after.map(strip), 'Thank you,\nBedrock Association Management'].join('\n\n');
}

const futureVisits = (env) => `For future visits, simply go to <b>${esc(address(env))}</b>, enter your email address and select "Send sign-in link."`;
const contact = `If you have any questions or need assistance, please contact our office at ${PHONE} or <a href="mailto:${EMAIL}" style="color:${NAVY};">${EMAIL}</a>.`;

function build({ subject, header, hello, paras, button, after, env }) {
  const all = [esc(hello), ...paras];
  return { subject, html: layout({ header, paras: all, button, after, env }), text: plain({ hello, paras: all, button, after }) };
}

/** The invitation (Ed's text, 2026-12-04). */
function invitation({ toName, associationName, link, features, env = process.env }) {
  const a = associationName || 'your community';
  const feat = featureSentence(features);
  return build({
    subject: `Welcome to Your ${a} Homeowner Portal`, header: a, hello: greeting(toName), env,
    paras: [`We're pleased to introduce your new ${esc(a)} Homeowner Portal.`, ...(feat ? [esc(feat)] : [])],
    button: { label: 'Access Your Homeowner Portal', href: link },
    after: [`Your access link is personal to you and expires in seven days. No password is required.`, futureVisits(env), contact],
  });
}

/** A staff resend of the invitation: the same email with a new link. */
function resend({ toName, associationName, link, features, env = process.env }) {
  const a = associationName || 'your community';
  const feat = featureSentence(features);
  return build({
    subject: `Your ${a} Homeowner Portal access link`, header: a, hello: greeting(toName), env,
    paras: [`Here is a new personal link to your ${esc(a)} Homeowner Portal.`, ...(feat ? [esc(feat)] : [])],
    button: { label: 'Access Your Homeowner Portal', href: link },
    after: [`Your access link is personal to you and expires in seven days. No password is required. Any earlier link we sent you no longer works.`, futureVisits(env), contact],
  });
}

/** After an access request is verified. */
function welcome({ toName, associationName, link, features, env = process.env }) {
  const a = associationName || 'your community';
  const feat = featureSentence(features);
  return build({
    subject: `Welcome to Your ${a} Homeowner Portal`, header: a, hello: greeting(toName), env,
    paras: [`Your request for access to the ${esc(a)} Homeowner Portal is approved.`, ...(feat ? [esc(feat)] : [])],
    button: { label: 'Access Your Homeowner Portal', href: link },
    after: [`Your access link is personal to you and expires in seven days. No password is required.`, futureVisits(env), contact],
  });
}

/** The sign-in link a homeowner requested. A builder gets the same email for the Builder Portal, without the
 *  homeowner address line (builders sign in where their DRB letters point them). */
function signin({ toName, link, builder = false, hours = SIGNIN_HOURS, env = process.env }) {
  const portalName = builder ? 'Builder Portal' : 'Homeowner Portal';
  const unit = hours === 1 ? 'hour' : 'hours';
  return build({
    subject: `Your ${portalName} sign-in link`, header: portalName, hello: greeting(toName), env,
    paras: [`Here is the secure sign-in link you requested for your ${portalName}${builder ? ', where you can review your submissions and approval letters' : ''}.`],
    button: { label: `Sign In to Your ${portalName}`, href: link },
    after: [`This link is personal to you and expires in ${hours} ${unit}. No password is required. If you did not request this link, you can ignore this email.`, ...(builder ? [] : [futureVisits(env)]), contact],
  });
}

module.exports = { invitation, resend, welcome, signin, featureSentence, INVITE_DAYS, SIGNIN_HOURS, PHONE, EMAIL };
