// ============================================================================
// lib/comms/broadcast/reply_correlator.js  (Ed 2026-12-04, migration 660)
// ----------------------------------------------------------------------------
// "Route homeowner replies through the shared two-way communications
// infrastructure." A broadcast email is sent from the community name with
// Reply-To a team mailbox (ingested), and each one carries its own Message-ID
// <bc.<recipient id>@bedrocktx.com>. When a homeowner replies, this tells the
// shared conversation layer (lib/comms/threads.js, registerInboundCorrelator)
// which broadcast, homeowner and lot the reply belongs to, so it joins ONE
// conversation anchored on the broadcast (related_type 'email_campaign').
//
// Matching, strongest first, all conventional code (no model):
//   1. In-Reply-To / References carry <bc.<uuid>@...>: exact recipient row.
//   2. No headers: the sender's address got this broadcast's email in the last
//      60 days AND the subject is "Re: <that subject>". Only one candidate
//      may match; an ambiguous match is not guessed.
// The thread layer still checks that the sender is the conversation's own
// homeowner before anything joins a conversation.
// ============================================================================

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const BC_ID = new RegExp(`<bc\\.(${UUID})@[^>\\s]+>`, 'ig');

/** PURE: every broadcast recipient id named in In-Reply-To / References. */
function recipientIdsFromHeaders(headers) {
  if (!headers) return [];
  const get = (name) => {
    if (Array.isArray(headers)) {
      const h = headers.find((x) => x && String(x.name || '').toLowerCase() === name);
      return h ? String(h.value || '') : '';
    }
    const k = Object.keys(headers).find((x) => x.toLowerCase() === name);
    return k ? String(headers[k] || '') : '';
  };
  const text = `${get('in-reply-to')} ${get('references')}`;
  const out = [];
  for (const m of text.matchAll(BC_ID)) if (!out.includes(m[1].toLowerCase())) out.push(m[1].toLowerCase());
  return out;
}

/** PURE: "Re: Fwd: RE: Pool opens" -> "pool opens". */
function baseSubject(s) {
  return String(s || '').replace(/^\s*((re|fw|fwd|aw)\s*:\s*)+/i, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function toCorrelation(row) {
  return {
    contact_id: row.contact_id || null, property_id: row.property_id || null, community_id: row.community_id || null,
    related_type: 'email_campaign', related_id: row.campaign_id,
  };
}

/** fn({ email, headers }) -> { contact_id, property_id, community_id, related_type, related_id } | null */
function makeCorrelator(supabase) {
  return async function broadcastReplyCorrelator({ email, headers } = {}) {
    if (!email || email.direction !== 'inbound') return null;
    const ids = recipientIdsFromHeaders(headers);
    if (ids.length) {
      const { data, error } = await supabase.from('email_campaign_recipients')
        .select('id, campaign_id, contact_id, property_id, community_id, email').in('id', ids.slice(0, 10)).eq('channel', 'email');
      if (error) throw new Error(`broadcast reply lookup failed: ${error.message}`);
      const row = (data || [])[0];
      if (row && row.contact_id) return toCorrelation(row);
    }
    const sender = String(email.sender_email || '').trim().toLowerCase();
    const subj = baseSubject(email.subject);
    if (!sender || !subj || !/^\s*re\s*:/i.test(String(email.subject || ''))) return null;
    const since = new Date(Date.now() - 60 * 86400000).toISOString();
    const { data, error } = await supabase.from('email_campaign_recipients')
      .select('id, campaign_id, contact_id, property_id, community_id, email_campaigns:campaign_id(subject_template)')
      .eq('channel', 'email').eq('email', sender).in('status', ['sent', 'delivered']).gte('sent_at', since)
      .order('sent_at', { ascending: false }).limit(20);
    if (error) throw new Error(`broadcast reply lookup failed: ${error.message}`);
    const hits = (data || []).filter((r) => r.contact_id && r.email_campaigns
      && baseSubject(String(r.email_campaigns.subject_template).replace(/\{\{[^}]*\}\}/g, '')) === subj);
    const campaigns = new Set(hits.map((h) => h.campaign_id));
    if (campaigns.size !== 1) return null;   // none, or ambiguous: never guess
    return toCorrelation(hits[0]);
  };
}

/** Register with the shared conversation layer when it is present. Returns true when registered. */
function register(supabase) {
  let threads = null;
  try { threads = require('../threads'); } catch (e) {
    if (e && e.code !== 'MODULE_NOT_FOUND') console.warn('[broadcast] reply correlator: threads module failed to load:', e.message);
    return false;
  }
  if (!threads || typeof threads.registerInboundCorrelator !== 'function') return false;
  threads.registerInboundCorrelator(makeCorrelator(supabase));
  console.log('[broadcast] reply correlator registered with the shared conversation layer');
  return true;
}

module.exports = { recipientIdsFromHeaders, baseSubject, makeCorrelator, register };
