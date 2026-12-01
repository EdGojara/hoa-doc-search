// ============================================================================
// lib/team/reply_route.js  (Ed 2026-12-01: "An internal email that includes external
// recipients must be routed according to the intended response and authorization,
// not simply the sender's identity.")
// ----------------------------------------------------------------------------
// Scar: Ed wrote to Amanda with Melody Hess (NewFirst) in To and Nancy Hoffmann
// (NewFirst) in Cc: "Please look at this email string ... and work with Melody and
// Nancy." It was routed as internal mail because Ed sent it, so Amanda answered Ed,
// and the reply to the bank she proposed was recorded and never prepared.
//
// decideRoute() is the ONE decision, for every AI teammate, on mail from a Bedrock
// sender (staff or Ed):
//
//   external_reply  the intended response goes OUTSIDE Bedrock: the instruction names
//                   an external person ("reply to Melody", "work with Melody and Nancy",
//                   "let Nancy know"), or the message itself has external To / Cc
//                   recipients. The reply is drafted TO them and waits in the Draft Queue
//                   for a person's approval (the existing external-send rule: no
//                   automatic external send; no authority is widened here).
//   internal        nothing points outside Bedrock: the existing internal path (the
//                   teammate's internal-send gate) applies unchanged.
//   not_applicable  an external sender: the existing homeowner / vendor paths apply.
//
// Recipients follow the instruction: the external people it names are To; the other
// people it names, the sender (unless they said not to copy them: "don't cc me") and
// the other external people already on the message are Cc. "cc me", "copy Nancy" put
// those people in Cc. A name that matches nobody on the thread is reported as
// unresolved, never guessed. PURE.
// ============================================================================

const R = require('../email/recipients');
const norm = (a) => String(a || '').trim().toLowerCase();

// The verbs that hand the teammate a response to someone: "reply to X", "respond to X", "write to X",
// "work with X", "coordinate with X", "get back to X", "follow up with X", "reach out to X", "email X",
// "send X ...", "let X know", "tell X", "answer X", "update X".
const DIRECT = /\b(?:reply(?:\s+back)?\s+to|respond\s+to|write\s+(?:back\s+)?to|work\s+with|coordinate\s+with|get\s+back\s+to|follow\s+up\s+with|reach\s+out\s+to|e-?mail|send|tell|answer|update|let|loop\s+in|copy|cc|bcc)\s+(.{1,140}?)(?=(?:\s+(?:know|on|about|regarding|with\s+the|that|to\s+(?:get|confirm|ask|let|make|see|provide)|and\s+(?:provide|get|send|confirm|ask|let|tell|make|see)|so|once|when|if|please|thanks)\b)|[.;!?\n]|$)/gi;
const CC_ME = /\b(?:cc|copy|keep)\s+me\b|\bcc:\s*me\b|\bkeep\s+me\s+(?:copied|in\s+the\s+loop|posted)\b/i;
const NO_CC_ME = /\b(?:don'?t|do\s+not|no\s+need\s+to)\s+(?:cc|copy|include)\s+me\b/i;
const CC_VERB = /^(?:copy|cc|bcc|loop\s+in)$/i;

/** PURE: the people a clause names, matched to the thread's participants -> { matched:[{address,name}], unresolved:[name] } */
function namesIn(clause, participants) {
  const parts = String(clause || '').replace(/\b(?:me|us|him|her|them|it|this|the\s+bank|the\s+board|everyone|all)\b/gi, ' ').split(/\s*(?:,|&|\band\b|\bor\b|\/)\s*/i).map((s) => s.trim()).filter(Boolean);
  const matched = []; const unresolved = [];
  for (const raw of parts) {
    const word = raw.replace(/[^A-Za-z@.\s'-]/g, ' ').trim();
    if (!word) continue;
    if (/@/.test(word)) { const a = norm(word.match(/\S+@\S+/)[0]); const p = participants.find((x) => x.address === a); matched.push(p || { address: a, name: null }); continue; }
    // Only capitalised words name a person ("Melody", "Nancy Hoffmann"); "the scope" is not a name.
    const caps = raw.split(/\s+/).filter((w) => /^[A-Z][a-zA-Z'-]+$/.test(w));
    if (!caps.length) continue;
    const want = caps.map((w) => w.toLowerCase());
    const hit = participants.filter((p) => {
      const n = String(p.name || '').toLowerCase().split(/[\s,]+/).filter(Boolean);
      const local = String(p.address || '').split('@')[0].toLowerCase();
      return want.every((w) => n.includes(w) || local === w || local.includes(w));
    });
    if (hit.length === 1) matched.push(hit[0]);
    else if (hit.length > 1) { const withAddr = hit.filter((h) => h.address); if (withAddr.length === 1) matched.push(withAddr[0]); else unresolved.push(`${caps.join(' ')} (more than one match)`); }
    else unresolved.push(caps.join(' '));
  }
  return { matched, unresolved };
}

/** PURE: the response the instruction asks for -> { to:[p], cc:[p], unresolved:[name], phrases:[string], ccMe, noCcMe } */
function readInstruction(text, participants) {
  const t = String(text || '');
  const to = []; const cc = []; const unresolved = []; const phrases = [];
  DIRECT.lastIndex = 0; let m;
  while ((m = DIRECT.exec(t))) {
    const verb = m[0].slice(0, m[0].length - m[1].length).trim();
    const r = namesIn(m[1], participants);
    if (!r.matched.length && !r.unresolved.length) continue;
    phrases.push(m[0].trim());
    (CC_VERB.test(verb) ? cc : to).push(...r.matched);
    unresolved.push(...r.unresolved);
  }
  return { to, cc, unresolved: [...new Set(unresolved)], phrases, ccMe: CC_ME.test(t), noCcMe: NO_CC_ME.test(t) };
}

const uniq = (ps) => { const seen = new Set(); return ps.filter((p) => p && p.address && !seen.has(p.address) && seen.add(p.address)); };

/**
 * Decide how the response to one inbound message is routed.
 * email: the inbound row (sender_email, mailbox, recipients / extracted.recipients, body_full); persona: the teammate
 * thread: lib/team/thread_context.loadThread result (optional; quoted participants come from the body anyway)
 * text: the request text (above the quoted history); defaults to the message's new text.
 * -> { kind: "external_reply" | "internal" | "not_applicable", to:[address], cc:[address], to_people, cc_people, externals_on_message:[address], unresolved:[name],
 *      instruction:[phrase], reason, header_complete }
 */
function decideRoute({ email, persona = null, thread = null, text = null } = {}) {
  const TC = require('./thread_context');
  const sender = norm(email && email.sender_email);
  const mailbox = norm(email && email.mailbox);
  const base = { to: [], cc: [], to_people: [], cc_people: [], externals_on_message: [], unresolved: [], instruction: [] };
  if (!sender || !R.isInternal(sender)) return { ...base, kind: 'not_applicable', reason: 'the sender is outside Bedrock (existing homeowner and vendor paths)' };
  const rec = R.ofRow(email);
  const onMessage = R.externals(rec, { mailbox });
  const participants = TC.threadParticipants(email, thread).filter((p) => norm(p.address) !== mailbox);
  const ask = readInstruction(text != null ? text : TC.newText(email.body_full || email.body_preview, 4000), participants);
  const namedExternal = ask.to.filter((p) => p.address && !R.isInternal(p.address));
  const ccExternal = ask.cc.filter((p) => p.address && !R.isInternal(p.address));
  const senderP = participants.find((p) => p.address === sender) || { address: sender, name: email.sender_name || null };
  const common = { externals_on_message: onMessage.map((p) => p.address), unresolved: ask.unresolved, instruction: ask.phrases, header_complete: rec.complete };
  if (!namedExternal.length && !ccExternal.length && !onMessage.length) {
    // A name the thread does not identify (a colleague, a teammate) does not move mail outside Bedrock; it is
    // reported on the route so the reply can ask rather than guess an address.
    return { ...base, ...common, kind: 'internal', reason: `no external recipient on the message and none named in the instruction${ask.unresolved.length ? ` (named but not on the thread: ${ask.unresolved.join(', ')})` : ''}` };
  }
  // A colleague writing to outside people with the teammate only COPIED, and no response asked of it, is not a
  // request for the teammate to reply to them (a staff reply to a homeowner with Amanda on Cc).
  const own = (a) => a === mailbox || (persona && String(a).split('@')[0] === String(persona).toLowerCase() && R.isInternal(a));
  if (!namedExternal.length && !ccExternal.length && rec.complete && !rec.to.some((p) => own(p.address))) {
    return { ...base, ...common, kind: 'internal', reason: `the teammate is only copied on mail to ${onMessage.map((p) => p.address).join(', ')}; no response to them was asked` };
  }
  // To: the external people the instruction names; with none named, the external people the sender addressed (To),
  // else everyone external on the message; failing those, the people the instruction names, else the sender.
  let toPeople = namedExternal.length ? namedExternal : (rec.to.filter((p) => !R.isInternal(p.address) && p.address !== mailbox).length ? rec.to.filter((p) => !R.isInternal(p.address) && p.address !== mailbox) : onMessage);
  if (!toPeople.length) toPeople = ask.to.filter((p) => p.address).length ? ask.to.filter((p) => p.address) : [senderP];
  toPeople = uniq(toPeople.map((p) => participants.find((x) => x.address === p.address) || p));
  const toSet = new Set(toPeople.map((p) => p.address));
  let ccPeople = [
    ...ccExternal, ...ask.cc.filter((p) => p.address && R.isInternal(p.address)),
    ...ask.to.filter((p) => p.address && R.isInternal(p.address) && p.address !== sender),
    ...onMessage.filter((p) => !toSet.has(p.address)),
    ...(!ask.noCcMe ? [senderP] : []),
  ];
  ccPeople = uniq(ccPeople.map((p) => participants.find((x) => x.address === p.address) || p)).filter((p) => !toSet.has(p.address) && p.address !== mailbox);
  const why = namedExternal.length
    ? `the instruction asks for a response to ${toPeople.map((p) => p.name || p.address).join(' and ')} (outside Bedrock)`
    : `the message has recipients outside Bedrock (${onMessage.map((p) => p.address).join(', ')}), so any reply reaches them`;
  return { ...base, ...common, kind: 'external_reply', to: toPeople.map((p) => p.address), cc: ccPeople.map((p) => p.address), to_people: toPeople, cc_people: ccPeople, reason: `${why}; external mail waits in the Draft Queue for approval` };
}

module.exports = { decideRoute, readInstruction, namesIn };
