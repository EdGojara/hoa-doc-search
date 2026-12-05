// ============================================================================
// lib/team/awaiting_reply.js  (Ed Gojara 2026-12-01: teammates manage the relationship,
// including the follow-up)
// ----------------------------------------------------------------------------
// When a teammate's routine reply to an outside contact ASKS that contact for something
// (a question, a document, a confirmation), the teammate owns getting the answer:
//
//   open    one objective per teammate + conversation (subject_key awaiting_reply:<persona>:<hash>),
//           status waiting_third_party, next_action_due = 2 business days after the send.
//   sweep   (inside the existing business-day oversight job; no new timer)
//           * answered: an inbound message in the conversation after the send closes it;
//           * past due, no follow-up yet: the teammate sends ONE short follow-up in the same
//             thread through the same routine-correspondence gate (screen, send check, receipt,
//             audit); the due time moves 2 business days;
//           * past due after the follow-up: a held item for a person (lib/team/held_replies);
//             the teammate never chases a second time on her own.
// A reply that asks nothing opens nothing (a status update does not need an answer).
// ============================================================================
const crypto = require('crypto');
const BD = require('./business_days');

const OPEN = ['open', 'waiting_resident', 'waiting_third_party', 'waiting_human'];
const DUE_BUSINESS_DAYS = 2;
const MAX_FOLLOW_UPS = 1;
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
// The reply asks the recipient for something.
const ASKS = /\?|\b(please (send|confirm|let (me|us) know|advise|provide|share|review|reply)|could you|can you|would you|let (me|us) know (if|when|whether)|i (would|'d) appreciate|we need)\b/i;

function keyOf(persona, inbound) {
  const ref = (inbound && (inbound.conversation_id || inbound.internet_message_id || inbound.id)) || 'unknown';
  return `awaiting_reply:${String(persona || 'teammate').toLowerCase()}:${crypto.createHash('sha256').update(String(ref)).digest('hex').slice(0, 20)}`;
}
const asks = (body) => ASKS.test(String(body || ''));
const dueFrom = (now) => { const d = new Date(BD.addBusinessDays(new Date(now).toISOString(), DUE_BUSINESS_DAYS)); d.setUTCHours(17, 0, 0, 0); return d.toISOString(); };   // 11 AM Central

function teammateName(persona) {
  try { const r = require('./roster').get(persona); if (r && r.name) return r.name.split(' ')[0]; } catch (_) {}
  const p = String(persona || 'teammate'); return p.charAt(0).toUpperCase() + p.slice(1);
}
const firstName = (n, email) => { const f = String(n || '').trim().split(/[\s,]+/)[0]; return f && /^[A-Za-z][A-Za-z'-]+$/.test(f) ? f : null; };

/** PURE: the follow-up text (no model; the gate still screens and checks it). */
function followUpText({ inbound, sentAt }) {
  const when = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', weekday: 'long', month: 'long', day: 'numeric' }).format(new Date(sentAt || Date.now()));
  const first = firstName(inbound && inbound.sender_name);
  const subj = short(String((inbound && inbound.subject) || '').replace(/^(re|fw|fwd):\s*/ig, ''), 120);
  return `${first ? `Hi ${first},` : 'Hello,'}\n\nI wanted to follow up on my email of ${when}${subj ? ` about ${subj}` : ''}. Whenever you have a moment, could you let me know where this stands?\n\nThank you,`;
}

async function event(supabase, id, actor, kind, summary) {
  const { error } = await supabase.from('objective_events').insert({ objective_id: id, actor, kind, summary: short(summary, 2000) });
  if (error) console.warn('[awaiting_reply] event failed', JSON.stringify({ objective_id: id, error: error.message }));
}

/** Open (or move forward) the wait after a send. Never throws. -> { objective_id } | { skipped } | { error } */
async function open(supabase, { persona, inbound, receiptId = null, body, followUp = null, now = new Date() }) {
  try {
    if (!followUp && !asks(body)) return { skipped: 'nothing_asked' };
    const subjectKey = keyOf(persona, inbound);
    const due = dueFrom(now);
    const refs = { kind: 'awaiting_reply', persona, email_id: inbound.id, internet_message_id: inbound.internet_message_id || null, conversation_id: inbound.conversation_id || null,
      mailbox: inbound.mailbox || null, party: inbound.sender_email || null, party_name: inbound.sender_name || null, subject: short(inbound.subject, 200), sent_at: now.toISOString(), receipt_id: receiptId };
    const name = teammateName(persona);
    const next = `${name} waits for ${inbound.sender_name || inbound.sender_email}'s answer. If none arrives by the due time, ${name} follows up once in the same thread; after that a person decides.`;
    const t = await require('../amanda/request').attachOrOpen(supabase, { subjectKey, community: inbound.community_id ? { id: inbound.community_id } : null, domain: 'ops',
      title: `${name}: awaiting reply from ${short(inbound.sender_name || inbound.sender_email, 60)}: ${short(inbound.subject || '(no subject)', 100)}`, nextAction: next, ownerPersona: persona, accountablePersona: 'amanda', wakeReason: 'human_request', refs });
    if (!t.obj) return { error: t.reason || 'not opened' };
    const { data: cur } = await supabase.from('objectives').select('subject_refs').eq('id', t.obj.id).maybeSingle();
    const prev = (cur && cur.subject_refs) || {};
    const follow_ups = (prev.follow_ups || 0) + (followUp ? 1 : 0);
    const up = await supabase.from('objectives').update({ status: 'waiting_third_party', next_action: next, next_action_due: due, subject_refs: { ...prev, ...refs, email_id: prev.email_id || refs.email_id, first_sent_at: prev.first_sent_at || refs.sent_at, follow_ups }, last_activity_at: now.toISOString(), updated_at: now.toISOString() }).eq('id', t.obj.id);
    if (up.error) console.warn('[awaiting_reply] wait not stamped', JSON.stringify({ objective_id: t.obj.id, error: up.error.message }));
    await event(supabase, t.obj.id, persona, followUp ? 'message_out' : 'note', followUp ? `Followed up with ${refs.party} (receipt ${receiptId || 'n/a'}). Next check ${due}.` : `Sent to ${refs.party} (receipt ${receiptId || 'n/a'}); waiting for the answer. Follow-up due ${due}.`);
    return { objective_id: t.obj.id, due };
  } catch (e) { console.warn('[awaiting_reply] open failed', e.message); return { error: e.message }; }
}

async function closeById(supabase, id, actor, summary) {
  const at = new Date().toISOString();
  const up = await supabase.from('objectives').update({ status: 'resolved', closed_at: at, closed_reason: short(summary, 500), last_activity_at: at, updated_at: at }).eq('id', id).in('status', OPEN).select('id');
  if (!up.error) await event(supabase, id, actor || 'amanda', 'closed', `Resolved: ${short(summary, 600)}`);
  return !up.error;
}

/**
 * The sweep. deps: { handleExternal, heldReplies, now }. Never throws. -> { checked, answered, followed_up, raised, errors }
 */
async function sweep(supabase, deps = {}) {
  const now = deps.now || new Date();
  const res = { checked: 0, answered: 0, followed_up: 0, raised: 0, errors: [] };
  try {
    const { data, error } = await supabase.from('objectives').select('id, owner_persona, community_id, next_action_due, subject_refs').like('subject_key', 'awaiting_reply:%').in('status', OPEN).order('next_action_due', { ascending: true }).limit(200);
    if (error) throw new Error(error.message);
    for (const o of data || []) {
      res.checked++;
      const refs = o.subject_refs || {};
      try {
        if (refs.conversation_id && refs.mailbox) {
          const { data: inb, error: ie } = await supabase.from('email_messages').select('id, received_at').eq('conversation_id', refs.conversation_id).eq('mailbox', refs.mailbox).eq('direction', 'inbound').gt('received_at', refs.sent_at || refs.first_sent_at).order('received_at', { ascending: true }).limit(1);
          if (ie) throw new Error(ie.message);
          if (inb && inb[0]) { if (await closeById(supabase, o.id, o.owner_persona, `${refs.party_name || refs.party} replied (${inb[0].id}, ${inb[0].received_at})`)) res.answered++; continue; }
        }
        if (!o.next_action_due || Date.parse(o.next_action_due) > now.getTime()) continue;
        // FORMER CLIENTS (Ed 2026-12-04, lib/community/lifecycle): no follow-up for a community Bedrock no longer
        // manages; the wait is closed as not applicable and nothing is sent. The thread stays on file for staff.
        if (o.community_id) {
          const lc = await (deps.canDo || require('../community/lifecycle').canDo)('correspondence', o.community_id);
          if (!lc.allowed) {
            console.warn(`[awaiting_reply] former client community_id=${o.community_id}: follow-up not sent, objective ${o.id} closed`);
            if (await closeById(supabase, o.id, o.owner_persona, `not applicable: ${lc.reason} No follow-up sent.`)) res.closed_ended = (res.closed_ended || 0) + 1;
            continue;
          }
        }
        if ((refs.follow_ups || 0) < MAX_FOLLOW_UPS) {
          const { data: m, error: me } = await supabase.from('email_messages').select('*').eq('id', refs.email_id).maybeSingle();
          if (me || !m) throw new Error(me ? me.message : 'source message not found');
          const r = await (deps.handleExternal || require('../amanda/internal_replies').handleExternal)({ supabase, inbound: m, draft: { body: followUpText({ inbound: m, sentAt: refs.first_sent_at || refs.sent_at }), persona: o.owner_persona },
            claimSuffix: `followup:${(refs.follow_ups || 0) + 1}`, followUp: { party: refs.party_name || refs.party, since: refs.sent_at } });
          if (r.action === 'sent') res.followed_up++;
          else { await closeById(supabase, o.id, o.owner_persona, `follow-up not sent (${(r.reasons || []).join('; ') || r.action}); the held item owns it`); res.raised++; }
          continue;
        }
        const m = { id: refs.email_id, internet_message_id: refs.internet_message_id, conversation_id: refs.conversation_id, mailbox: refs.mailbox, subject: refs.subject, sender_email: refs.party };
        await (deps.heldReplies || require('./held_replies')).recordHeld(supabase, { email: m, persona: o.owner_persona, kind: 'held', reasons: [`no reply from ${refs.party_name || refs.party} after ${refs.follow_ups} follow-up(s); a person decides the next step`] });
        if (await closeById(supabase, o.id, o.owner_persona, 'no reply after the follow-up; raised for a person')) res.raised++;
      } catch (e) { res.errors.push(`${o.id}: ${e.message}`); }
    }
  } catch (e) { res.errors.push(e.message); console.warn('[awaiting_reply] sweep failed', e.message); }
  return res;
}

module.exports = { open, sweep, keyOf, asks, followUpText, DUE_BUSINESS_DAYS, MAX_FOLLOW_UPS };
