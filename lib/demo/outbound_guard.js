// ============================================================================
// lib/demo/outbound_guard.js  (Ed 2026-09-20)
// ----------------------------------------------------------------------------
// THE final outbound-action enforcement boundary. Every real-world sender
// (Microsoft Graph email, Resend email, Twilio SMS, Lob certified mail, Stripe
// money) calls guardOutbound() before it touches the vendor. If the action
// belongs to a demo organization, the real call is SUPPRESSED and a
// would-have-sent record is written to demo_suppressed_actions so it can be
// inspected inside the demo. This is defense in depth: even if every upstream
// filter is forgotten, a demo-originated action cannot leave the system here.
//
// Three independent demo signals — ANY one blocks (fail closed toward "demo"):
//   1. explicit community id resolves to a demo community (Lob, Stripe, and any
//      sender given a communityId),
//   2. the ambient demo execution context is active (a demo workflow), or
//   3. the recipient matches a reserved demo pattern (fictional demo contact).
// Production sends trip none of these and pass through unchanged.
//
// ONE narrow exception (Ed 2026-09-27): Stripe TEST-mode checkout / connected
// account for the single payment-sandbox lot (lib/payments/payment_sandbox.js).
// Live mode, refunds, off-session charges and every other demo action stay
// blocked.
// SECOND narrow exception (Ed 2026-12-02, end-to-end email verification): a
// Resend email whose EVERY recipient is a Resend test address (@resend.dev, e.g.
// delivered@resend.dev, bounced@resend.dev). Those addresses belong to Resend,
// reach no person, and report delivered / bounced, so the demo association's
// homeowner emails can be verified end to end. Nothing else is excepted.
// THIRD narrow exception (Ed 2026-12-04: "Authorize a narrowly restricted Drama Creek
// email test using verified Bedrock-owned test mailboxes only. Do not weaken the general
// demo email protection."). OFF unless all three settings are present:
//   DEMO_EMAIL_TEST_COMMUNITY  the one demo community under test (a uuid),
//   DEMO_EMAIL_TEST_MAILBOXES  comma-separated Bedrock-owned test mailboxes
//                              (@bedrocktx.com / @bedrocktxai.com only; anything else voids the list),
//   DEMO_EMAIL_TEST_UNTIL      an ISO time; after it the exception is off by itself.
// Then a Microsoft Graph email is let through only when: the ONLY demo signal is that
// community (no demo execution context, no fictional demo recipient), the sender passed
// its complete recipient list, and EVERY To and Cc recipient is on that list. Every other
// demo email, channel and community stays suppressed exactly as before.
// ============================================================================
const { createClient } = require('@supabase/supabase-js');
const guard = require('./demo_guard');
const { isDemoContextActive } = require('./demo_context');
const { sandboxException } = require('../payments/payment_sandbox');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

// Decide whether an outbound action is a demo action and, if so, record it.
// Returns { blocked:boolean, reason?:string }. Never throws into the sender.
// Every recipient is a Resend-owned test address (never a person).
function resendTestRecipient(to) {
  const list = (Array.isArray(to) ? to : [to]).map((x) => String(x || '').trim().toLowerCase()).filter(Boolean);
  return list.length > 0 && list.every((x) => /^[a-z0-9._+-]+@resend\.dev$/.test(x));
}

const { addrList, emailTestConfig, emailTestException, testFor, allowedBy } = require('./email_test');

async function guardOutbound({ channel, communityId = null, to = null, cc = null, bcc = null, recipientsComplete = false, subject = null, summary = null, payload = null, sandboxPropertyId = null } = {}, deps = {}) {
  const reasons = [];
  try {
    if (communityId && await guard.isDemoCommunity(communityId)) reasons.push('demo_community');
  } catch (e) { console.warn('[outbound_guard] community check failed:', e.message); } // fall back to other signals
  try { if (isDemoContextActive()) reasons.push('demo_context'); } catch (_) {}
  try { if (guard.recipientIsDemo(to)) reasons.push('demo_recipient'); } catch (_) {}

  if (!reasons.length) return { blocked: false };
  if (channel === 'email_resend' && resendTestRecipient(to) && !reasons.includes('demo_context')) {
    console.log('[outbound_guard] ALLOWED demo email to a Resend test address', JSON.stringify({ communityId }));
    return { blocked: false, resend_test: true };
  }
  // The demo email test (lib/demo/email_test): looked up only for a Graph or Resend email whose sole demo signal is its community.
  const testArgs = { channel, communityId, to, cc, bcc, recipientsComplete, reasons };
  if ((channel === 'email_graph' || channel === 'email_resend') && recipientsComplete === true && reasons.length === 1 && reasons[0] === 'demo_community'
      && allowedBy(await testFor(communityId, { env: deps.env || process.env, supabase: deps.supabase || supabase }), testArgs)) {
    console.log('[outbound_guard] ALLOWED Drama Creek email test to a Bedrock test mailbox', JSON.stringify({ communityId, to: addrList(to), cc: addrList(cc) }));
    return { blocked: false, email_test: true };
  }
  if (String(channel || '').startsWith('stripe:')) {
    const ex = await sandboxException({ channel, communityId, sandboxPropertyId, reasons, key: deps.stripeKey, supabase: deps.supabase || supabase });
    if (ex.allowed) {
      console.log('[outbound_guard] ALLOWED payment-sandbox test action', JSON.stringify({ channel, communityId, sandboxPropertyId }));
      return { blocked: false, sandbox: true };
    }
  }

  const reason = reasons.join('+');
  // Record the suppressed action (best effort; a logging failure must not turn a
  // blocked demo action into a real send).
  try {
    await supabase.from('demo_suppressed_actions').insert({
      channel: String(channel || 'unknown'),
      community_id: communityId || null,
      recipient: to ? String(to).slice(0, 400) : null,
      subject: subject ? String(subject).slice(0, 500) : null,
      summary: summary ? String(summary).slice(0, 1000) : null,
      reason,
      payload: payload || null,
    });
  } catch (e) {
    console.warn('[outbound_guard] could not record suppressed action:', e.message);
  }
  console.log('[outbound_guard] SUPPRESSED demo action', JSON.stringify({ channel, communityId, to: to ? String(to).slice(0, 80) : null, reason }));
  return { blocked: true, reason };
}

module.exports = { guardOutbound, resendTestRecipient, emailTestConfig, emailTestException };
