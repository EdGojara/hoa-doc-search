// ============================================================================
// lib/comms/broadcast/webhook.js  (Ed 2026-12-04, migration 660)
// ----------------------------------------------------------------------------
// Resend delivery events -> the broadcast ledger and the ONE address-status
// store (ea_email_events). Event-driven: Resend calls us; nothing polls.
//
//   email.delivered   delivered_at, status delivered
//   email.bounced     bounced_at + bounce_type; a hard (Permanent) bounce also
//                     records an ea_email_events 'bounce' so EVERY later send
//                     skips the address until a person restores it
//   email.complained  complained_at; ea_email_events 'complaint' (no more email
//                     to the address; essential notices go by mail)
//   email.delivery_delayed / sent / opened / clicked: ignored (no tracking)
//
// Signature: Resend signs with Svix. HMAC-SHA256 over "<id>.<timestamp>.<raw body>"
// with the base64 secret after "whsec_"; header "svix-signature: v1,<b64> ...".
// Refused when the secret is unset, the signature does not match, or the
// timestamp is more than 5 minutes off.
// ============================================================================
const crypto = require('crypto');

function verifySignature({ rawBody, headers = {}, secret = process.env.RESEND_WEBHOOK_SECRET, nowMs = Date.now() }) {
  if (!secret) return { ok: false, reason: 'webhook_secret_not_configured' };
  const id = headers['svix-id'] || headers['webhook-id'];
  const ts = headers['svix-timestamp'] || headers['webhook-timestamp'];
  const sig = headers['svix-signature'] || headers['webhook-signature'];
  if (!id || !ts || !sig) return { ok: false, reason: 'missing_signature_headers' };
  if (!/^\d+$/.test(String(ts)) || Math.abs(nowMs / 1000 - Number(ts)) > 300) return { ok: false, reason: 'stale_timestamp' };
  const key = Buffer.from(String(secret).replace(/^whsec_/, ''), 'base64');
  const want = crypto.createHmac('sha256', key).update(`${id}.${ts}.${Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || '')}`).digest('base64');
  const ok = String(sig).split(/\s+/).some((part) => {
    const [ver, val] = part.split(',');
    if (ver !== 'v1' || !val || val.length !== want.length) return false;
    return crypto.timingSafeEqual(Buffer.from(val), Buffer.from(want));
  });
  return ok ? { ok: true, id } : { ok: false, reason: 'bad_signature' };
}

/** PURE: what an event does to a ledger row. null = ignore. */
function effectOf(event) {
  const t = event && event.type;
  const d = (event && event.data) || {};
  const at = event.created_at || d.created_at || new Date().toISOString();
  if (t === 'email.delivered') return { patch: { status: 'delivered', delivered_at: at }, onlyFrom: ['sent', 'sending'] };
  if (t === 'email.bounced') {
    const type = (d.bounce && (d.bounce.type || d.bounce.subType)) || 'unknown';
    const hard = /permanent|hard/i.test(String(type));
    return { patch: { status: 'bounced', bounced_at: at, bounce_type: String(type).slice(0, 40), error: String((d.bounce && d.bounce.message) || 'bounced').slice(0, 500) }, store: hard ? 'bounce' : null, at };
  }
  if (t === 'email.complained') return { patch: { status: 'complained', complained_at: at }, store: 'complaint', at };
  return null;
}

async function handle(supabase, event) {
  const eff = effectOf(event);
  if (!eff) return { ignored: event && event.type };
  const emailId = event.data && event.data.email_id;
  if (!emailId) return { ignored: 'no_email_id' };
  const { data: rec, error } = await supabase.from('email_campaign_recipients').select('id, campaign_id, email, status').eq('resend_message_id', emailId).maybeSingle();
  if (error) throw error;
  if (!rec) return { ignored: 'not_a_broadcast' };   // other Resend mail (receipts, invites) is not ours to record here
  if (eff.onlyFrom && !eff.onlyFrom.includes(rec.status)) return { ignored: `already_${rec.status}` };
  const u = await supabase.from('email_campaign_recipients').update(eff.patch).eq('id', rec.id);
  if (u.error) throw u.error;
  if (eff.store && rec.email) {
    const ins = await supabase.from('ea_email_events').upsert({
      email: String(rec.email).toLowerCase().trim(), kind: eff.store, message_ref: `resend:${emailId}`, occurred_at: eff.at,
      actor: 'system', detail: { source: 'broadcast', campaign_id: rec.campaign_id, recipient_id: rec.id, type: event.type },
    }, { onConflict: 'email,kind,message_ref', ignoreDuplicates: true });
    if (ins.error) console.error(`[broadcast] address status not recorded for recipient ${rec.id}: ${ins.error.message}`);
  }
  return { recipient_id: rec.id, applied: event.type };
}

module.exports = { verifySignature, effectOf, handle };
