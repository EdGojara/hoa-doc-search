// ============================================================================
// lib/team/correction_request.js  (Ed Gojara 2026-12-02: a teammate corrects her own statement)
// ----------------------------------------------------------------------------
// Ed: "Have Amanda correct her statement to Martha regarding the $350 check. Verify its current
// status before responding. Keep the correction short and factual, and include Reese."
//
// A correction is ONE request (an objective owned by the teammate, accountable Amanda):
//   the message to answer (in the teammate's own mailbox, in the thread where the wrong statement
//   was made), the statement being corrected, the VERIFIED current status with its evidence (what
//   the records show, read when the request was made, with the record ids or "no record"), who is
//   copied (Bedrock staff only), and who asked, with the owner's words.
// runOne(): claimed once ('requested' -> 'drafting'); the teammate's own drafter writes the
//   correction from those facts; it goes out through the internal-send gate
//   (lib/amanda/internal_replies.handleInternal): the restricted screen, the completion-evidence
//   rule, the send check against the evidence, then the receipt machinery replies in the same
//   thread (reply-all: the people already on that message plus the internal cc), verified in
//   Sent Items. Anything held stays a draft for a person. Never sent twice (claim suffix).
// ============================================================================
const crypto = require('crypto');

const KIND = 'correction';
const OPEN = ['open', 'waiting_resident', 'waiting_third_party', 'waiting_human'];
const INTERNAL = /@bedrocktx\.com$/i;
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const norm = (a) => String(a || '').trim().toLowerCase();

/** Record one correction request. Never sends. -> { objective_id, created } | { error } */
async function requestCorrection(supabase, { persona = 'amanda', inboundId, cc = [], wrongStatement, verifiedStatus, evidence, instruction, requestedBy, ownerWords, triggerProvenance = 'claude_code_assisted' }) {
  if (!inboundId) return { error: 'the message to answer is required' };
  for (const [k, v] of [['wrongStatement', wrongStatement], ['verifiedStatus', verifiedStatus], ['evidence', evidence], ['requestedBy', requestedBy], ['ownerWords', ownerWords]]) if (!String(v || '').trim()) return { error: `${k} required` };
  const ccs = (cc || []).map(norm).filter(Boolean);
  if (ccs.some((a) => !INTERNAL.test(a))) return { error: 'a correction copies Bedrock staff only' };
  const { data: m, error } = await supabase.from('email_messages').select('id, mailbox, direction, sender_email, subject, conversation_id, community_id').eq('id', inboundId).maybeSingle();
  if (error || !m) return { error: error ? error.message : 'message not found' };
  const gs = require('../email/graph_send');
  const own = persona === 'amanda' ? gs.AMANDA_MAILBOX : gs.personaMailbox(persona);
  if (norm(m.mailbox) !== norm(own) || m.direction !== 'inbound') return { error: `the message is not inbound mail in ${own}` };
  const subjectKey = `${KIND}:${crypto.createHash('sha256').update(JSON.stringify([persona, inboundId, wrongStatement])).digest('hex').slice(0, 24)}`;
  const refs = { kind: KIND, correction: { state: 'requested', persona, inbound_id: inboundId, conversation_id: m.conversation_id || null, cc: ccs, wrong_statement: wrongStatement,
    verified_status: verifiedStatus, evidence, instruction: instruction || null, requested_by: requestedBy, owner_words: ownerWords, trigger_provenance: triggerProvenance, requested_at: new Date().toISOString() } };
  const name = String((require('./roster').get(persona) || {}).name || persona).split(' ')[0];
  const r = await require('../amanda/request').attachOrOpen(supabase, { subjectKey, community: m.community_id ? { id: m.community_id } : null, domain: 'communications',
    title: `${name}: correct her statement to ${m.sender_email}: ${short(wrongStatement, 100)}`, nextAction: `${name} sends a short factual correction in the same thread${ccs.length ? `, copying ${ccs.join(', ')}` : ''}.`,
    ownerPersona: persona, accountablePersona: 'amanda', wakeReason: 'human_request', refs });
  if (!r.obj) return { error: r.reason || 'not opened' };
  if (r.obj.created) await supabase.from('objective_events').insert({ objective_id: r.obj.id, actor: 'amanda', kind: 'note', summary: short(`Requested by ${requestedBy}. The owner's words: "${ownerWords}". Verified status: ${verifiedStatus}`, 2000) });
  return { objective_id: r.obj.id, created: !!r.obj.created };
}

function correctionThought({ c, recipient }) {
  return `Write a short correction to ${recipient} in this thread. Facts only, from the verified status below. Rules: say plainly that your earlier statement was incorrect, quoting it in double quotes; state the current status exactly as verified; say who owns the matter and that they will confirm once it is recorded (never say anyone WILL record, post, apply or pay anything, and promise no date); no new commitments, no apology paragraph, no mention of tools or how this was checked; at most 90 words; no em-dashes.
Earlier statement that was wrong: "${c.wrong_statement}"
Verified current status (checked in the records): ${c.verified_status}
${c.instruction ? `Owner's direction: ${c.instruction}\n` : ''}${c.cc && c.cc.length ? `Copied on this reply: ${c.cc.join(', ')}.\n` : ''}`;
}

/** Run ONE correction request (claimed once). -> { state, result? } */
async function runOne(supabase, objectiveId, deps = {}) {
  const { data: o, error } = await supabase.from('objectives').select('id, owner_persona, subject_refs, status').eq('id', objectiveId).maybeSingle();
  if (error || !o) return { state: 'error', error: error ? error.message : 'request not found' };
  const c = (o.subject_refs || {}).correction || {};
  if (c.state !== 'requested') return { state: 'skipped', current: c.state || 'unknown', error: 'not in requested state' };
  const now = new Date().toISOString();
  const claim = await supabase.from('objectives').update({ subject_refs: { ...o.subject_refs, correction: { ...c, state: 'drafting', claimed_at: now } }, updated_at: now })
    .eq('id', o.id).eq('subject_refs->correction->>state', 'requested').select('id');
  if (claim.error || !claim.data || !claim.data.length) return { state: 'lost_claim' };
  const setState = async (state, patch = {}, extra = {}) => {
    const { data: cur } = await supabase.from('objectives').select('subject_refs').eq('id', o.id).maybeSingle();
    const refs = (cur && cur.subject_refs) || o.subject_refs;
    await supabase.from('objectives').update({ subject_refs: { ...refs, correction: { ...refs.correction, state, ...patch } }, updated_at: new Date().toISOString(), ...extra }).eq('id', o.id);
  };
  const { data: m, error: me } = await supabase.from('email_messages').select('*').eq('id', c.inbound_id).maybeSingle();
  if (me || !m) { await setState('held', { held_reasons: ['the message to answer is not on file'] }, { status: 'waiting_human' }); return { state: 'held', reasons: ['message not on file'] }; }
  const recipient = String(m.sender_name || m.sender_email || '').trim();
  const d = await (deps.draft || require('../amanda/email_console').draftAmandaEmail)({ thought: correctionThought({ c, recipient }), recipientName: (m.sender_name || '').split(' ')[0] || null }, deps);
  if (!d || d.degraded || !String(d.body || '').trim()) { await setState('held', { held_reasons: [`drafter: ${(d && d.error) || 'no draft'}`] }, { status: 'waiting_human' }); return { state: 'held', reasons: ['drafter failed'] }; }
  // Her signature block is added at send: a bare sign-off with her own name would print it twice.
  const ownName = String((require('./roster').get(c.persona || 'amanda') || {}).name || 'Amanda').split(' ')[0];
  d.body = String(d.body).replace(new RegExp(`\\n+\\s*(?:(?:thanks|thank you|best|regards)[,!.]?\\s*\\n+\\s*)?${ownName}\\s*$`, 'i'), '').trim();
  const evidence = `VERIFIED STATUS (checked in the records when the correction was requested): ${c.verified_status}\nRECORDS: ${c.evidence}\nTHE EARLIER STATEMENT, WHICH WAS WRONG: "${c.wrong_statement}"`;
  const IR = require('../amanda/internal_replies');
  const r = await (deps.handleInternal || IR.handleInternal)({ supabase, inbound: m, draft: { body: d.body, persona: c.persona || 'amanda', careful: false, cc: c.cc || [], work_report: true, evidence, correction: { wrong_statement: c.wrong_statement } },
    claimSuffix: `correction:${o.id}`, deps: { ...(deps.gateDeps || {}), initiatedBy: c.trigger_provenance === 'claude_code_assisted' ? 'claude_code' : null } });
  if (r.action === 'sent') {
    await setState('sent', { receipt: r.result || null, body: d.body }, { status: 'resolved', closed_at: new Date().toISOString(), closed_reason: short(`Correction sent in the thread: ${d.body}`, 500) });
    await supabase.from('objective_events').insert({ objective_id: o.id, actor: 'amanda', kind: 'message_out', summary: short(`Correction sent in the same thread${(c.cc || []).length ? `, copying ${c.cc.join(', ')}` : ''}: ${d.body}`, 2000) });
  } else {
    await setState('held', { held_reasons: r.reasons || [r.action], body: d.body }, { status: 'waiting_human', priority: 'high' });
    await supabase.from('objective_events').insert({ objective_id: o.id, actor: 'amanda', kind: 'escalated', summary: short(`Correction not sent (${r.action}): ${(r.reasons || []).join('; ')}. Draft: ${d.body}`, 2000) });
  }
  return { state: r.action === 'sent' ? 'sent' : 'held', gate: r, body: d.body };
}

module.exports = { KIND, requestCorrection, runOne, correctionThought };
