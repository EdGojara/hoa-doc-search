// ============================================================================
// lib/team/website_inquiry_watch.js  (Ed 2026-12-05: website inquiries are owned until resolved; Amanda monitors)
// ----------------------------------------------------------------------------
// Ed 2026-12-05: "Going forward, Amanda should monitor website inquiries and ensure they are addressed promptly. The
// assigned team member should remain responsible until the inquiry is resolved." / "If the assigned team member does
// not know the answer, they should check with me, Martha or the appropriate person and follow up." / "Do not respond
// to any inquiry more than seven days old." / "Do not mark them as having been answered unless there is evidence of a
// response."
//
// Found 12/5: 13 verified website inquiries (Oct 23 to Dec 1) sat in Communications with a draft and no release and
// no follow-up owner. Routing was right (lib/email/website_inquiry assignOwner); nothing kept the owner on the hook.
//
//   open      on ingest (lib/email/graph_ingest, event-driven): ONE objective per verified inquiry, owned by the
//             assigned teammate (row.persona: Claire, Maggie, Reese, Emma or a language face), accountable Amanda,
//             subject_key website_inquiry:<email_messages id> (the open-subject unique index makes it idempotent).
//             Never for: an unverified claim, an internal/test submission, a vendor solicitation, an inquiry older
//             than seven days, one already answered or closed with a recorded reason, or a former client
//             (lib/community/lifecycle canDo('correspondence'); an unresolved inquiry naming an ended community counts).
//   close     ONLY on evidence: extracted.response (a sent receipt or an outbound email to the submitter after the
//             inquiry arrived) or extracted.no_response (a recorded reason). The Communications send records the
//             response at once; Amanda's sweep finds any other sent reply (an owner-instructed message, a reply sent
//             another way that is on record) and records it.
//   monitor   inside Amanda's existing oversight sweep (lib/team/oversight, business days 8/12/16 Central; no new
//             timer): an inquiry unanswered past one business day is raised ONCE as her item with the owner, the age
//             and the next action (reply, or acknowledge and ask Ed, Martha or the right person). One missed at ingest
//             (a deploy, a failure) is opened by the same sweep.
//   never     sends anything. Replies stay under the existing controls (Communications release; a new outside message
//             needs the owner's named instruction, lib/team/initiate_external).
// ============================================================================

const KEY_PREFIX = 'website_inquiry:';
const MAX_AGE_DAYS = 7;
const OPEN = ['open', 'waiting_resident', 'waiting_third_party', 'waiting_human'];
const PERSONA_NAMES = { claire: 'Claire', maggie: 'Maggie', reese: 'Reese', emma: 'Emma', annie: 'Annie', kat: 'Kat', isabella: 'Isabella', mei: 'Mei', priya: 'Priya' };
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const norm = (s) => String(s || '').trim().toLowerCase();
const must = async (q, w) => { const { data, error } = await q; if (error) throw new Error(`${w}: ${error.message}`); return data; };
const subjectKeyFor = (emailId) => `${KEY_PREFIX}${emailId}`;
const nameOf = (p) => PERSONA_NAMES[norm(p)] || (p ? String(p).charAt(0).toUpperCase() + String(p).slice(1) : 'the assigned teammate');

/** PURE: may this email row carry an owned website-inquiry objective at `now`? -> { ok, reason } */
function eligible(row, { now = new Date() } = {}) {
  const x = (row && row.extracted) || {};
  const w = x.website_inquiry;
  if (!w || !w.claimed) return { ok: false, reason: 'not_website_inquiry' };
  if (!w.verified) return { ok: false, reason: 'unverified' };
  if (!w.email || /@bedrocktx(ai)?\.com$/i.test(w.email) || /^test\b/i.test(String(w.name || ''))) return { ok: false, reason: 'internal_or_test' };
  if (w.intent === 'vendor_solicitation') return { ok: false, reason: 'vendor_solicitation' };
  if (x.response) return { ok: false, reason: 'answered' };
  if (x.no_response) return { ok: false, reason: 'closed_with_reason' };
  const at = new Date(row.received_at || row.created_at || 0).getTime();
  if (!at || (new Date(now).getTime() - at) > MAX_AGE_DAYS * 864e5) return { ok: false, reason: 'older_than_seven_days' };
  return { ok: true, reason: null };
}

/** Is Bedrock still managing the community this inquiry is about? Resolved community first; otherwise the name typed. */
async function managedFor(supabase, row, deps = {}) {
  const LC = deps.lifecycle || require('../community/lifecycle');
  if (row.community_id) return LC.canDo('correspondence', row.community_id);
  const typed = short(row.extracted && row.extracted.website_inquiry && row.extracted.website_inquiry.community, 120);
  if (!typed || typed.length < 4) return { allowed: true, reason: null };
  const rows = await must(supabase.from('communities').select('id, name, management_status, management_end_date').ilike('name', `%${typed.replace(/[%_,()]/g, ' ').trim()}%`).limit(5), 'community by name');
  const ended = (rows || []).find((c) => LC.isEnded(c));
  return ended ? { allowed: false, reason: `Bedrock no longer manages ${ended.name}` } : { allowed: true, reason: null };
}

/** PURE: the objective's working text. */
function describe(row) {
  const w = row.extracted.website_inquiry;
  const who = nameOf(row.persona || w.owner);
  const first = short(String(w.name || '').split(/\s+/)[0], 40) || 'the sender';
  const kind = w.purpose === 'prospective' ? 'prospective client' : (w.purpose || 'general');
  return {
    title: short(`Website inquiry (${kind}) from ${first}${w.community ? `, ${w.community}` : ''}`, 200),
    nextAction: short(`${who}: answer ${first}'s website inquiry at the address on the form. If you do not have the answer, acknowledge it now and ask Ed, Martha or the right person, then follow up. You stay responsible until it is resolved.`, 500),
  };
}

/** Open the ONE objective for a verified inquiry (idempotent). -> { opened, objective_id, reason } */
async function openFor(supabase, row, { now = new Date(), deps = {} } = {}) {
  const e = eligible(row, { now });
  if (!e.ok) return { opened: false, reason: e.reason };
  const life = await managedFor(supabase, row, deps);
  if (!life.allowed) return { opened: false, reason: 'former_client', detail: life.reason };
  const w = row.extracted.website_inquiry;
  const owner = norm(row.persona) && norm(row.persona) !== 'general' ? norm(row.persona) : norm(w.owner);
  if (!owner) return { opened: false, reason: 'no_owner' };
  const d = describe({ ...row, persona: owner });
  const R = deps.request || require('../amanda/request');
  const t = await R.attachOrOpen(supabase, { subjectKey: subjectKeyFor(row.id), community: row.community_id ? { id: row.community_id } : null, domain: 'communications',
    title: d.title, nextAction: d.nextAction, ownerPersona: owner, accountablePersona: 'amanda', wakeReason: 'agent_followup', priority: 'high',
    refs: { kind: 'website_inquiry', email_message_id: row.id, purpose: w.purpose || null, intent: w.intent || null, owner, received_at: row.received_at || null } });
  if (!t.obj) return { opened: false, reason: t.reason || 'not_opened' };
  if (t.obj.created) {
    const BD = deps.businessDays || require('./business_days');
    await supabase.from('objectives').update({ next_action_due: BD.addBusinessDays(new Date(row.received_at || now).toISOString(), 1) }).eq('id', t.obj.id);
  }
  return { opened: !!t.obj.created, objective_id: t.obj.id, reason: t.obj.created ? null : 'already_open' };
}

/** Evidence of a reply to the submitter after the inquiry arrived. -> evidence | null */
async function evidenceFor(supabase, row) {
  const w = (row.extracted && row.extracted.website_inquiry) || {};
  if (!w.email) return null;
  const since = row.received_at || row.created_at;
  const out = await must(supabase.from('email_messages').select('id, mailbox, sent_at, received_at, internet_message_id').eq('direction', 'outbound')
    .contains('recipients', JSON.stringify([norm(w.email)])).gte('received_at', since).order('received_at', { ascending: true }).limit(1), 'outbound to submitter');
  if (out && out[0]) return { kind: 'outbound_email', email_message_id: out[0].id, sent_at: out[0].sent_at || out[0].received_at, from: out[0].mailbox, internet_message_id: out[0].internet_message_id || null };
  const rc = await must(supabase.from('outbound_email_drafts').select('id, sent_at, sent_from, sent_internet_message_id, objective_id').ilike('to_email', norm(w.email)).eq('status', 'sent').gte('sent_at', since).order('sent_at', { ascending: true }).limit(1), 'receipt to submitter');
  if (rc && rc[0]) return { kind: 'receipt', receipt_id: rc[0].id, sent_at: rc[0].sent_at, from: rc[0].sent_from, internet_message_id: rc[0].sent_internet_message_id || null, objective_id: rc[0].objective_id || null };
  return null;
}

async function closeOpen(supabase, emailId, reason) {
  const rows = await must(supabase.from('objectives').select('id').eq('subject_key', subjectKeyFor(emailId)).in('status', OPEN).limit(5), 'open inquiry objective');
  const O = require('./objectives');
  for (const o of rows || []) await O.closeObjective(supabase, o.id, { reason, actor: 'amanda' });
  return (rows || []).length;
}

/** Record a reply (with its evidence) on the inquiry and close its objective. Never without evidence. */
async function recordResponse(supabase, emailId, evidence, { by = 'system' } = {}) {
  if (!evidence || !(evidence.email_message_id || evidence.receipt_id)) throw new Error('a response is recorded only with evidence (an outbound email or a sent receipt)');
  const cur = (await must(supabase.from('email_messages').select('id, extracted, triage_status').eq('id', emailId).limit(1), 'inquiry'))[0];
  if (!cur) return { recorded: false, reason: 'not_found' };
  if (!(cur.extracted && cur.extracted.response)) {
    const up = await supabase.from('email_messages').update({ extracted: { ...(cur.extracted || {}), response: { ...evidence, recorded_by: by, recorded_at: new Date().toISOString() } }, triage_status: 'handled' }).eq('id', emailId);
    if (up.error) throw new Error(`record response: ${up.error.message}`);
  }
  const closed = await closeOpen(supabase, emailId, `answered: ${evidence.kind} ${evidence.email_message_id || evidence.receipt_id}`);
  return { recorded: true, closed };
}

/** Record why no reply is sent (a reason is required) and close its objective. Never marks it answered. */
async function recordNoResponse(supabase, emailId, { reason, rule = null, by = 'system' } = {}) {
  if (!short(reason, 200)) throw new Error('a reason is required');
  const cur = (await must(supabase.from('email_messages').select('id, extracted').eq('id', emailId).limit(1), 'inquiry'))[0];
  if (!cur) return { recorded: false, reason: 'not_found' };
  if (cur.extracted && cur.extracted.response) return { recorded: false, reason: 'already_answered' };
  const up = await supabase.from('email_messages').update({ extracted: { ...(cur.extracted || {}), no_response: { reason: short(reason, 500), rule: rule ? short(rule, 1000) : null, answered: false, recorded_by: by, recorded_at: new Date().toISOString() } }, triage_status: 'dismissed' }).eq('id', emailId);
  if (up.error) throw new Error(`record no response: ${up.error.message}`);
  const closed = await closeOpen(supabase, emailId, `no response: ${short(reason, 200)}`);
  return { recorded: true, closed };
}

/** PURE: the oversight condition for one open inquiry objective at `now`. */
function conditionOf(o, { now, oneBusinessDayAgo, receivedAt }) {
  const since = receivedAt || o.created_at;
  if (!since || String(since) >= String(oneBusinessDayAgo)) return null;
  const days = Math.max(1, Math.floor((new Date(now).getTime() - new Date(since).getTime()) / 864e5));
  const who = nameOf(o.owner_persona);
  const stale = days > MAX_AGE_DAYS;
  return { cond: 'unanswered_inquiry', key: o.id,
    detail: stale
      ? `website inquiry received ${String(since).slice(0, 10)} (${days} days) has no reply on record and is past seven days: do not reply now; confirm with ${who} whether it was answered another way and record the evidence or the reason`
      : `website inquiry received ${String(since).slice(0, 10)} (${days} day${days === 1 ? '' : 's'}) is still unanswered; owner ${who}: reply, or acknowledge it and ask Ed, Martha or the right person for the answer` };
}

/**
 * Amanda's sweep step (called from lib/team/oversight): open any verified inquiry of the last seven days that has no
 * objective, close open ones that have evidence, and return the conditions to raise. Bounded.
 */
async function reconcile(supabase, { now = new Date(), oneBusinessDayAgo, deps = {} } = {}) {
  const out = { opened: 0, answered: 0, closed_with_reason: 0, open: 0, conditions: [], errors: [] };
  const since = new Date(new Date(now).getTime() - MAX_AGE_DAYS * 864e5).toISOString();
  const recent = await must(supabase.from('email_messages').select('id, received_at, created_at, persona, community_id, triage_status, extracted')
    .eq('direction', 'inbound').not('extracted->website_inquiry', 'is', null).gte('received_at', since).order('received_at', { ascending: true }).limit(200), 'recent inquiries');
  for (const row of recent || []) {
    try {
      if (!eligible(row, { now }).ok) continue;
      const ev = await evidenceFor(supabase, row);
      if (ev) { await recordResponse(supabase, row.id, ev, { by: 'amanda (website inquiry sweep)' }); out.answered++; continue; }
      const r = await openFor(supabase, row, { now, deps });
      if (r.opened) out.opened++;
    } catch (e) { out.errors.push(`${row.id}: ${e.message}`); }
  }
  const open = await must(supabase.from('objectives').select('id, title, status, owner_persona, community_id, subject_key, subject_refs, next_action, next_action_due, created_at')
    .like('subject_key', `${KEY_PREFIX}%`).in('status', OPEN).order('created_at', { ascending: true }).limit(200), 'open inquiry objectives');
  for (const o of open || []) {
    try {
      const emailId = String(o.subject_key).slice(KEY_PREFIX.length);
      const row = (await must(supabase.from('email_messages').select('id, received_at, created_at, extracted').eq('id', emailId).limit(1), 'inquiry'))[0];
      if (!row) continue;
      if (row.extracted && row.extracted.response) { await closeOpen(supabase, emailId, 'answered (recorded)'); out.answered++; continue; }
      if (row.extracted && row.extracted.no_response) { await closeOpen(supabase, emailId, `no response: ${short(row.extracted.no_response.reason, 200)}`); out.closed_with_reason++; continue; }
      const ev = await evidenceFor(supabase, row);
      if (ev) { await recordResponse(supabase, emailId, ev, { by: 'amanda (website inquiry sweep)' }); out.answered++; continue; }
      out.open++;
      const c = conditionOf(o, { now: new Date(now).toISOString(), oneBusinessDayAgo, receivedAt: row.received_at });
      if (c) out.conditions.push({ ...c, o });
    } catch (e) { out.errors.push(`${o.id}: ${e.message}`); }
  }
  return out;
}

module.exports = { KEY_PREFIX, MAX_AGE_DAYS, subjectKeyFor, eligible, managedFor, describe, openFor, evidenceFor, recordResponse, recordNoResponse, conditionOf, reconcile };
