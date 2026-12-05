// ============================================================================
// api/broadcast_public.js  (Ed 2026-12-04, migration 660)   mounted /api/broadcast
// ----------------------------------------------------------------------------
// The broadcast routes a homeowner, a mail client or Resend reaches without a
// staff session. Each one authenticates itself:
//
//   POST /webhooks/resend          Svix-signed Resend delivery events (raw body)
//   GET  /u/:token                 unsubscribe page (optional email only)
//   POST /u/:token                 apply it (also RFC 8058 one-click)
//   GET  /a/:token                 one attachment, for one recipient, via a
//                                  5-minute signed storage URL
//   GET  /i/:token                 an image in a broadcast body
//   GET  /portal/announcements     the signed-in homeowner's announcements
//   GET  /portal/announcements/:id one announcement (marks it read)
//
// Tokens are HMAC-signed (lib/comms/broadcast/render.sign) and name one
// recipient row: nothing is guessable, nothing lists other recipients.
// ============================================================================
const express = require('express');
const router = express.Router();
const { createClient } = require('@supabase/supabase-js');
const { safeErrorMessage } = require('./_safe_error');
const R = require('../lib/comms/broadcast/render');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

function page(title, body) {
  const t = R.escapeHtml(title);
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${t}</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#f5f4ed;color:#1a1a1a;margin:0;padding:40px 16px}
.card{max-width:520px;margin:0 auto;background:#fff;border:1px solid #e5e3da;border-radius:12px;padding:28px}
h1{font-family:Georgia,serif;font-weight:500;font-size:22px;margin:0 0 12px}p{line-height:1.6;color:#333}
button{background:#0B1D34;color:#fff;border:0;border-radius:8px;padding:12px 18px;font-size:15px;cursor:pointer}</style></head>
<body><div class="card"><h1>${t}</h1>${body}</div></body></html>`;
}

// ---------------------------------------------------------------- webhook
router.post('/webhooks/resend', express.raw({ type: '*/*', limit: '256kb' }), async (req, res) => {
  const W = require('../lib/comms/broadcast/webhook');
  const v = W.verifySignature({ rawBody: req.body, headers: req.headers });
  if (!v.ok) {
    console.warn(`[broadcast] webhook refused: ${v.reason}`);
    return res.status(v.reason === 'webhook_secret_not_configured' ? 503 : 401).json({ error: v.reason });
  }
  let event;
  try { event = JSON.parse(Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body || '')); } catch (_) { return res.status(400).json({ error: 'bad_json' }); }
  try {
    const r = await W.handle(supabase, event);
    return res.json({ ok: true, ...r });
  } catch (e) {
    console.error('[broadcast] webhook handling failed:', e.message);
    return res.status(500).json({ error: 'handling_failed' });   // Resend retries
  }
});

// ---------------------------------------------------------------- unsubscribe
async function recipientFromToken(token) {
  const t = R.verify(token);
  if (!t || !t.r) return null;
  const { data, error } = await supabase.from('email_campaign_recipients')
    .select('id, contact_id, email, community_name, campaign_id, email_campaigns:campaign_id(id, notice_class, status, attachments)')
    .eq('id', t.r).maybeSingle();
  if (error) throw error;
  return data ? { ...data, token: t } : null;
}

router.get('/u/:token', async (req, res) => {
  try {
    const rec = await recipientFromToken(req.params.token);
    if (!rec) return res.status(404).send(page('Link not recognized', '<p>This link is not valid. Please contact the management office if you need help with your email preferences.</p>'));
    const comm = R.escapeHtml(rec.community_name || 'your association');
    return res.send(page('Optional community email', `<p>You can stop optional community email from ${comm}, such as newsletters, events and surveys.</p>
<p>Official association notices, such as meeting notices and notices the governing documents require, will still reach you.</p>
<form method="post"><button type="submit">Unsubscribe from optional email</button></form>`));
  } catch (e) { console.error('[broadcast] unsubscribe page failed:', e.message); return res.status(500).send(page('Something went wrong', '<p>Please try again in a few minutes.</p>')); }
});

router.post('/u/:token', express.urlencoded({ extended: false, limit: '4kb' }), async (req, res) => {
  try {
    const rec = await recipientFromToken(req.params.token);
    if (!rec) return res.status(404).send(page('Link not recognized', '<p>This link is not valid.</p>'));
    if (!rec.contact_id) return res.send(page('Contact the office', '<p>We could not match this address to an owner record. Please reply to the email and the team will update your preferences.</p>'));
    await require('../lib/comms/preferences').optOutOptional(supabase, rec.contact_id, { source: 'broadcast_unsubscribe_link' });
    console.log(`[broadcast] optional email opt-out recorded contact=${rec.contact_id} via recipient=${rec.id}`);
    return res.send(page('You are unsubscribed', '<p>You will no longer receive optional community email. Official association notices will still reach you. You can turn optional email back on in the homeowner portal under My Account.</p>'));
  } catch (e) { console.error('[broadcast] unsubscribe failed:', e.message); return res.status(500).send(page('Something went wrong', '<p>Please try again in a few minutes.</p>')); }
});

// ---------------------------------------------------------------- attachments
router.get('/a/:token', async (req, res) => {
  try {
    const t = R.verify(req.params.token);
    if (!t || !t.r || !t.c || !Number.isInteger(t.i)) return res.status(404).json({ error: 'not_found' });
    const rec = await recipientFromToken(req.params.token);
    const c = rec && rec.email_campaigns;
    if (!rec || rec.campaign_id !== t.c || !c || !['sending', 'sent', 'partial_failure'].includes(c.status)) return res.status(404).json({ error: 'not_found' });
    const a = (c.attachments || [])[t.i];
    if (!a || !a.storage_path) return res.status(404).json({ error: 'not_found' });
    const { data, error } = await supabase.storage.from('documents').createSignedUrl(a.storage_path, 300, { download: a.filename || true });
    if (error || !data) throw new Error(error ? error.message : 'no signed url');
    return res.redirect(302, data.signedUrl);
  } catch (e) { console.error('[broadcast] attachment failed:', e.message); return res.status(500).json({ error: safeErrorMessage(e) }); }
});

// ---------------------------------------------------------------- body images
// An image in a broadcast body is linked through here, so the email keeps
// showing it after any one signed storage URL would have expired.
router.get('/i/:token', async (req, res) => {
  try {
    const t = R.verify(req.params.token);
    if (!t || typeof t.p !== 'string' || !/^broadcasts\/images\/[0-9a-f-]{36}\.(png|jpg|gif|webp)$/.test(t.p)) return res.status(404).end();
    const { data, error } = await supabase.storage.from('documents').createSignedUrl(t.p, 3600);
    if (error || !data) return res.status(404).end();
    res.set('Cache-Control', 'public, max-age=1800');
    return res.redirect(302, data.signedUrl);
  } catch (e) { console.error('[broadcast] image failed:', e.message); return res.status(500).end(); }
});

// ---------------------------------------------------------------- portal feed
async function portalLots(req, res) {
  const { resolvePortalUser } = require('./portal');
  const { portalUserId, mimic } = resolvePortalUser(req);
  if (!portalUserId) { res.status(401).json({ error: 'not_signed_in' }); return null; }
  const { data: user, error } = await supabase.from('portal_users').select('id, role, status, full_name').eq('id', portalUserId).maybeSingle();
  if (error) throw error;
  if (!user || user.status === 'revoked') { res.status(401).json({ error: 'session_invalid' }); return null; }
  const ids = [];
  const g = await supabase.from('portal_user_properties').select('property_id').eq('portal_user_id', user.id).is('revoked_at', null).limit(200);
  if (g.error) throw g.error;
  for (const x of g.data || []) ids.push(x.property_id);
  const r = await supabase.from('portal_user_residencies').select('property_residencies:residency_id (property_id, end_date)').eq('portal_user_id', user.id).is('revoked_at', null).limit(50);
  if (r.error) throw r.error;
  for (const x of r.data || []) if (x.property_residencies && !x.property_residencies.end_date) ids.push(x.property_residencies.property_id);
  return { user, mimic, propertyIds: [...new Set(ids)] };
}

router.get('/portal/announcements', async (req, res) => {
  try {
    const who = await portalLots(req, res);
    if (!who) return;
    if (!who.propertyIds.length) return res.json({ announcements: [] });
    const { data, error } = await supabase.from('email_campaign_recipients')
      .select('id, property_id, portal_read_at, email_campaigns:campaign_id(id, subject_template, published_at, portal_pinned, portal_expires_at, notice_class, status, target_community_id)')
      .eq('channel', 'portal').eq('status', 'published').in('property_id', who.propertyIds).order('created_at', { ascending: false }).limit(200);
    if (error) throw error;
    const nowIso = new Date().toISOString();
    const seen = new Set();
    const list = [];
    for (const r of data || []) {
      const c = r.email_campaigns;
      if (!c || !c.published_at || c.status === 'cancelled' || (c.portal_expires_at && c.portal_expires_at < nowIso) || seen.has(c.id)) continue;
      seen.add(c.id);
      list.push({ id: c.id, subject: c.subject_template.replace(/\{\{[^}]*\}\}/g, '').trim(), published_at: c.published_at, pinned: !!c.portal_pinned,
        official: c.notice_class !== 'optional', unread: !r.portal_read_at });
    }
    list.sort((a, b) => (b.pinned - a.pinned) || String(b.published_at).localeCompare(String(a.published_at)));
    return res.json({ announcements: list.slice(0, 50) });
  } catch (e) { console.error('[broadcast] portal feed failed:', e.message); return res.status(500).json({ error: safeErrorMessage(e) }); }
});

router.get('/portal/announcements/:id', async (req, res) => {
  try {
    const who = await portalLots(req, res);
    if (!who) return;
    if (!who.propertyIds.length) return res.status(404).json({ error: 'not_found' });
    const { data: rows, error } = await supabase.from('email_campaign_recipients')
      .select('id, property_id, portal_read_at, recipient_first_name, recipient_full_name, community_name, community_legal_name')
      .eq('campaign_id', req.params.id).eq('channel', 'portal').eq('status', 'published').in('property_id', who.propertyIds).limit(5);
    if (error) throw error;
    const row = (rows || [])[0];
    if (!row) return res.status(404).json({ error: 'not_found' });
    const { data: c, error: cErr } = await supabase.from('email_campaigns').select('id, subject_template, body_html_template, published_at, notice_class, status, attachments, portal_expires_at').eq('id', req.params.id).maybeSingle();
    if (cErr) throw cErr;
    if (!c || !c.published_at || c.status === 'cancelled') return res.status(404).json({ error: 'not_found' });
    const ctx = { community_name: row.community_name, community_legal_name: row.community_legal_name,
      first_name: (who.user.full_name || '').split(/\s+/)[0] || row.recipient_first_name, full_name: who.user.full_name || row.recipient_full_name };
    // A staff "view as" session never marks a homeowner's announcement read.
    if (!row.portal_read_at && !who.mimic) {
      const u = await supabase.from('email_campaign_recipients').update({ portal_read_at: new Date().toISOString() }).eq('id', row.id);
      if (u.error) console.warn(`[broadcast] portal read not recorded for ${row.id}: ${u.error.message}`);
    }
    return res.json({ announcement: {
      id: c.id, subject: R.substituteTemplate(c.subject_template, ctx), published_at: c.published_at, official: c.notice_class !== 'optional',
      // The stored body was sanitized on save; it is sanitized again here, and names are escaped.
      body_html: require('../lib/comms/sanitize').cleanHtml(R.substituteTemplate(c.body_html_template, ctx, { html: true })),
      attachments: (c.attachments || []).map((a, i) => ({ filename: a.filename, url: `/api/broadcast/a/${R.sign({ c: c.id, r: row.id, i })}` })),
    } });
  } catch (e) { console.error('[broadcast] portal announcement failed:', e.message); return res.status(500).json({ error: safeErrorMessage(e) }); }
});

module.exports = router;
