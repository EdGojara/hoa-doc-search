// ============================================================================
// lib/acc/requirements.js  (Ed 2026-12-01: "Focus on correcting the underlying email intake,
// attachment handling and application tracking deficiencies")
// ----------------------------------------------------------------------------
// Scar (STI-ARC-2026-0005, the Flores pergola): Annie asked for the anchoring detail and a
// placement photo. The homeowner answered the anchoring question in a reply and sent the photo
// (inline, so intake missed it); a later request re-asked the anchoring question, and the
// approval said "That was all I needed" while its conditions still required a submission.
//
// ONE structured tracker per open application:
//   requirementsFrom(letter)     the items an information request asks for, each with a topic
//                                (photo, anchoring, dimensions, materials, color, survey/plot
//                                plan, contractor, drainage, height, setback, other)
//   applyEvidence(reqs, ev)      updates each item: open | answered_by_reply (a reply that
//                                speaks to the topic) | satisfied_by_document (an attachment
//                                that is that kind of document; a photo for a photo)
//   openItems(reqs)              what is still open: the ONLY things Annie may ask for again
//   reAsksAnswered(letter, reqs) a request that asks again for an answered item is held
//   letterIssues(letter, ctx)    A4: an approval that says "that was all I needed" while its
//                                conditions require a submission, or that leaves a direct
//                                homeowner question ("did you receive my picture") unanswered
// The tracker and its clock live on the objectives spine (subject_key acc_requirements:<id>):
// owner Annie, accountable Amanda, next_action_due = the response deadline (5 business days
// after the request), escalation through sweep() (owner first, then Ed's attention list).
// PURE except load/save/sweep.
// ============================================================================
const crypto = require('crypto');
const BD = require('../team/business_days');

const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const RESPONSE_BUSINESS_DAYS = 5;

const TOPICS = [
  ['photo', /\b(photo|picture|image|pic)s?\b/i],
  ['anchoring', /\b(anchor\w*|footing\w*|attach\w* to the (?:house|ground|slab)|bolt\w*|concrete (?:pier|base)s?)\b/i],
  ['dimensions', /\b(dimension\w*|size|measure\w*|square feet|sq\.? ?ft|length|width|\d+\s*(?:ft|feet|')\s*(?:x|by)\s*\d+)\b/i],
  ['height', /\b(height|tall|how high)\b/i],
  ['setback', /\b(setback|distance from (?:the )?(?:property|fence|line)|property line)\b/i],
  ['materials', /\b(material\w*|cedar|vinyl|aluminum|wood|steel|composite|metal)\b/i],
  ['color', /\b(colou?r|stain|paint)\b/i],
  ['survey', /\b(survey|plot plan|site plan|lot plan)\b/i],
  ['contractor', /\b(contractor|builder|installer|company doing)\b/i],
  ['drainage', /\b(drainage|runoff|grade|grading)\b/i],
];
const topicOf = (t) => { for (const [k, re] of TOPICS) if (re.test(String(t || ''))) return k; return 'other'; };
const keyOf = (text) => crypto.createHash('sha256').update(short(text, 300).toLowerCase()).digest('hex').slice(0, 12);

/** PURE: the items an information-request letter asks for -> [{ key, topic, text, status: 'open' }] */
function requirementsFrom(letter) {
  const t = String(letter || '').replace(/\r/g, '');
  const lines = t.split('\n').map((l) => l.trim()).filter(Boolean);
  const items = [];
  // Bulleted / numbered items first.
  for (const l of lines) { const m = l.match(/^(?:[-*•]|\d+[.)]|\([a-z0-9]\))\s+(.{6,})$/i); if (m) items.push(m[1]); }
  // Otherwise the sentences that ask for something.
  if (!items.length) {
    for (const s of t.split(/(?<=[.?!])\s+/)) if (/\b(please (?:send|provide|confirm|share|let us know|include|attach)|could you|can you|we (?:need|will need)|need (?:a|the|to know)|what (?:is|are|will)|how (?:will|is|are)|which)\b/i.test(s) && s.length < 400) items.push(s.trim());
  }
  const seen = new Set();
  return items.map((text) => ({ key: keyOf(text), topic: topicOf(text), text: short(text, 300), status: 'open' }))
    .filter((r) => (seen.has(r.key) ? false : seen.add(r.key)));
}

const IMAGE_RE = /\.(jpe?g|png|gif|heic|heif|webp)$/i;
/**
 * PURE: apply the evidence received since the request.
 * ev: { replies: [{ at, text, id }], documents: [{ at, filename, mime, id }] }
 */
function applyEvidence(reqs, { replies = [], documents = [] } = {}) {
  return (reqs || []).map((r) => {
    if (r.status !== 'open') return r;
    if (r.topic === 'photo') {
      const img = documents.find((d) => IMAGE_RE.test(String(d.filename || '')) || /^image\//i.test(String(d.mime || '')));
      if (img) return { ...r, status: 'satisfied_by_document', evidence: { kind: 'document', id: img.id || null, filename: img.filename, at: img.at || null } };
    }
    if (r.topic === 'survey') {
      const doc = documents.find((d) => /survey|plot|site ?plan/i.test(String(d.filename || '')));
      if (doc) return { ...r, status: 'satisfied_by_document', evidence: { kind: 'document', id: doc.id || null, filename: doc.filename, at: doc.at || null } };
    }
    if (r.topic !== 'other' && r.topic !== 'photo') {
      const re = (TOPICS.find(([k]) => k === r.topic) || [])[1];
      const rep = re && replies.find((x) => re.test(String(x.text || '')));
      if (rep) return { ...r, status: 'answered_by_reply', evidence: { kind: 'reply', id: rep.id || null, at: rep.at || null, excerpt: short(rep.text, 200) } };
    }
    return r;
  });
}

const openItems = (reqs) => (reqs || []).filter((r) => r.status === 'open');

/** PURE: does this new request ask again for an item the tracker shows answered or supplied? -> [items] */
function reAsksAnswered(letter, reqs) {
  const fresh = requirementsFrom(letter);
  const done = (reqs || []).filter((r) => r.status !== 'open' && r.topic !== 'other');
  return done.filter((d) => fresh.some((f) => f.topic === d.topic));
}

const ALL_NEEDED = /\b(that(?:'s| was| is) (?:all|everything) (?:i|we) needed|nothing (?:else|more) (?:is )?needed|no further (?:information|action) (?:is )?(?:needed|required))\b/i;
const CONDITION_SUBMISSION = /\b(?:submit|provide|send|upload|furnish)\b[^.]{0,120}\b(?:before|prior to|within|no later than|once|upon completion|after completion)\b|\bcondition\w*\b[^.]{0,160}\b(?:submit|provide|send)\b/i;
const ASKS_RECEIVED = /\b(?:did|have|has)\s+(?:you|y'all|your team)\s+(?:\w+\s+)?(?:receive|get|see|got)\b[^?]*\?/i;
const ANSWERS_RECEIVED = /\b(?:received|got|have|see|saw)\s+(?:your|the)\s+(?:\w+\s+){0,2}(?:photo|picture|image|pic|email|message|file|document|plan|drawing)s?\b|\bthank(?:s| you) for (?:sending|the)\b/i;
/**
 * PURE (A4): problems in a decision letter, future letters only.
 * ctx: { latestReplyText }
 */
function letterIssues(letter, { latestReplyText = '' } = {}) {
  const t = String(letter || ''); const out = [];
  if (ALL_NEEDED.test(t) && CONDITION_SUBMISSION.test(t)) out.push('the letter says nothing more is needed while its conditions still require a submission');
  if (ASKS_RECEIVED.test(String(latestReplyText || '')) && !ANSWERS_RECEIVED.test(t)) out.push('the homeowner asked whether we received something, and the letter does not answer it');
  return out;
}

// ---- storage on the objectives spine ------------------------------------------------------------
const subjectKey = (id) => `acc_requirements:${id}`;
async function load(supabase, decisionId) {
  const { data, error } = await supabase.from('objectives').select('id, status, subject_refs, next_action_due').eq('subject_key', subjectKey(decisionId)).limit(1);
  if (error) throw new Error(`requirements not read: ${error.message}`);
  const o = (data || [])[0] || null;
  return { objective: o, requirements: (o && o.subject_refs && o.subject_refs.requirements) || [] };
}

/**
 * Record a request that went out (A3/A5): the items, the response deadline, owner Annie, accountable Amanda.
 * Merges with what is already tracked (an item answered stays answered). Never throws.
 */
async function recordRequest(supabase, dec, letter, { now = new Date() } = {}) {
  try {
    const cur = await load(supabase, dec.id);
    const fresh = requirementsFrom(letter);
    const byKey = new Map(cur.requirements.map((r) => [r.key, r]));
    for (const f of fresh) if (!byKey.has(f.key)) byKey.set(f.key, { ...f, asked_at: now.toISOString() });
    const reqs = [...byKey.values()];
    const due = new Date(BD.addBusinessDays(now.toISOString(), RESPONSE_BUSINESS_DAYS)); due.setUTCHours(23, 0, 0, 0);
    const refs = { kind: 'acc_requirements', acc_decision_id: dec.id, reference: dec.reference_number || null, requirements: reqs, requested_at: now.toISOString(), response_due: due.toISOString(), applicant: dec.submitter_email || null };
    const next = `Annie: waiting on ${dec.homeowner_name || 'the homeowner'} for ${openItems(reqs).map((r) => r.topic).join(', ') || 'the requested items'}; response due ${due.toISOString().slice(0, 10)}`;
    if (cur.objective) {
      await supabase.from('objectives').update({ subject_refs: { ...(cur.objective.subject_refs || {}), ...refs }, next_action: short(next, 500), next_action_due: due.toISOString(), status: 'waiting_resident', last_activity_at: now.toISOString() }).eq('id', cur.objective.id);
      return { objective_id: cur.objective.id, requirements: reqs };
    }
    const t = await require('../amanda/request').attachOrOpen(supabase, { subjectKey: subjectKey(dec.id), community: dec.community_id ? { id: dec.community_id } : null, domain: 'acc',
      title: `ACC ${dec.reference_number || ''}: information requested from ${dec.homeowner_name || 'the homeowner'}`.replace(/\s+/g, ' '), nextAction: next, ownerPersona: 'annie', accountablePersona: 'amanda', wakeReason: 'human_request', refs });
    if (!t.obj) return { error: t.reason };
    await supabase.from('objectives').update({ next_action_due: due.toISOString(), status: 'waiting_resident' }).eq('id', t.obj.id);
    return { objective_id: t.obj.id, requirements: reqs };
  } catch (e) { return { error: e.message }; }
}

/** Apply new evidence (a reply, a document) to the tracker; returns the updated items. Never throws. */
async function recordEvidence(supabase, decisionId, ev, { now = new Date() } = {}) {
  try {
    const cur = await load(supabase, decisionId);
    if (!cur.objective) return { requirements: [] };
    const reqs = applyEvidence(cur.requirements, ev);
    const open = openItems(reqs);
    await supabase.from('objectives').update({ subject_refs: { ...(cur.objective.subject_refs || {}), requirements: reqs, last_evidence_at: now.toISOString() },
      ...(open.length ? {} : { status: 'open', next_action: 'Annie: every requested item is answered or supplied; finish the review and decide', next_action_due: now.toISOString() }), last_activity_at: now.toISOString() }).eq('id', cur.objective.id);
    return { objective_id: cur.objective.id, requirements: reqs, open: open.length };
  } catch (e) { return { error: e.message }; }
}

/** Close the tracker when the application is decided or withdrawn. */
async function closeTracker(supabase, decisionId, reason) {
  const cur = await load(supabase, decisionId).catch(() => ({ objective: null }));
  if (!cur.objective || ['resolved', 'closed'].includes(cur.objective.status)) return { closed: false };
  const now = new Date().toISOString();
  await supabase.from('objectives').update({ status: 'resolved', closed_at: now, closed_reason: short(reason, 300), last_activity_at: now }).eq('id', cur.objective.id);
  return { closed: true };
}

/**
 * A5 sweep (in the business-day oversight job): a request past its response deadline with items still open
 * notifies Annie (priority high, Amanda overseeing); one business day later it goes to Ed's attention list once.
 * A decided case closes its tracker. Nothing is sent to the homeowner from here.
 */
async function sweep(supabase, { now = new Date(), send = null } = {}) {
  const out = { checked: 0, closed: 0, owner_notified: 0, alerted: 0, errors: [] };
  try {
    const { data, error } = await supabase.from('objectives').select('id, title, status, subject_refs, next_action_due').like('subject_key', 'acc_requirements:%').in('status', ['open', 'waiting_resident', 'waiting_third_party', 'waiting_human']).limit(300);
    if (error) throw new Error(error.message);
    const late = [];
    for (const o of data || []) {
      out.checked++;
      const refs = o.subject_refs || {};
      const { data: dec } = await supabase.from('acc_decisions').select('id, status').eq('id', refs.acc_decision_id).maybeSingle();
      if (!dec || !['pending_review', 'awaiting_info'].includes(dec.status)) { const c = await closeTracker(supabase, refs.acc_decision_id, `application is ${dec ? dec.status : 'gone'}`); if (c.closed) out.closed++; continue; }
      if (!openItems(refs.requirements).length || !o.next_action_due || Date.parse(o.next_action_due) > now.getTime()) continue;
      const at = now.toISOString();
      if (!refs.owner_notified_at) {
        await supabase.from('objectives').update({ priority: 'high', subject_refs: { ...refs, owner_notified_at: at }, last_activity_at: at }).eq('id', o.id);
        await supabase.from('objective_events').insert({ objective_id: o.id, actor: 'annie', kind: 'escalated', summary: `Response deadline passed with ${openItems(refs.requirements).map((r) => r.topic).join(', ')} still open: Annie decides the follow-up (Amanda overseeing). Still open in one business day, it goes to Ed's attention list.` });
        out.owner_notified++;
      } else if (!refs.overdue_alerted_at && Date.parse(BD.addBusinessDays(refs.owner_notified_at, 1)) <= now.getTime()) late.push(o);
    }
    if (late.length) {
      let ok = !send;
      if (send) { try { const r = await send({ subject: `ACC information requests: ${late.length} past the response deadline`, text: late.map((o) => `- ${o.title}: still open ${openItems(o.subject_refs.requirements).map((r) => r.topic).join(', ')}`).join('\n') }); ok = !!(r && r.ok); } catch (e) { out.errors.push(e.message); } }
      for (const o of late) {
        await supabase.from('objectives').update({ status: 'waiting_human', subject_refs: { ...o.subject_refs, overdue_alerted_at: ok ? now.toISOString() : null } }).eq('id', o.id);
        if (ok && send) out.alerted++;
      }
    }
  } catch (e) { out.errors.push(e.message); }
  return out;
}

module.exports = { TOPICS, topicOf, requirementsFrom, applyEvidence, openItems, reAsksAnswered, letterIssues, recordRequest, recordEvidence, closeTracker, sweep, load, subjectKey, RESPONSE_BUSINESS_DAYS };
