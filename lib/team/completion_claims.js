// ============================================================================
// lib/team/completion_claims.js  (Ed Gojara 2026-12-02: a permanent standard across trustEd)
// ----------------------------------------------------------------------------
// Ed: "Amanda must never report that another teammate has completed work without verified
// evidence of completion. Establish this as a permanent standard across trustEd."
//
// Scar (12/2, 1:24 PM): Amanda told Martha "Reese has applied the $350.00 transfer fee check".
// Reese had written "clean to apply"; nothing was posted. The send check passed it because the
// claim was in the engine's own narrative, which it read as evidence.
//
// THE RULE, deterministic and applied before every teammate send: a sentence in the draft that
// says a person or teammate COMPLETED an action (applied, posted, filed, recorded, sent,
// deposited, processed, entered, uploaded, registered, paid, released, approved, voided,
// refunded, mailed) needs a matching EVIDENCE RECORD: a line in the draft's evidence that names
// the same action (or a completed status) AND carries a record identifier (a uuid, a message
// id <...@...>, or a receipt / entry / document / run / check reference). A narrative line
// without an identifier is not evidence. No record -> the send is held for a person.
// Negated or future statements ("has not been applied", "will post", "not yet") are not claims.
// PURE.
// ============================================================================

const VERBS = ['applied', 'posted', 'filed', 'recorded', 'sent', 'deposited', 'processed', 'entered', 'uploaded', 'registered', 'paid', 'released', 'approved', 'voided', 'refunded', 'mailed', 'completed', 'reconciled', 'transferred'];
const VERB_RE = new RegExp(`\\b(${VERBS.join('|')})\\b`, 'i');
// "<subject> has/have/had (already|now|just)? <verb>" or "<subject> <verb> the|it|your|this|that|both|all|\$"
const CLAIM_RE = new RegExp(`\\b([A-Z][a-z]+|I|we|We|he|she|He|She|they|They|it|It)\\s+(?:has|have|had|'s|'ve)?\\s*(?:already\\s+|now\\s+|just\\s+|successfully\\s+)?(${VERBS.join('|')})\\b(?!\\s+to\\b)`, 'g');
const PASSIVE_RE = new RegExp(`\\b(?:has|have|had)\\s+been\\s+(?:already\\s+|now\\s+|successfully\\s+)?(${VERBS.join('|')})\\b|\\b(?:was|were|is|are)\\s+(?:already\\s+|now\\s+|successfully\\s+)?(${VERBS.join('|')})\\b`, 'gi');
const RETRACTION = /\b(was|is|were) (incorrect|wrong|not correct|not accurate|in error|mistaken)\b|\b(correct|retract) (my|our|the) (earlier|previous|prior) (statement|message|note|email)\b|\bI (incorrectly|mistakenly|wrongly) (said|stated|wrote|reported)\b/i;
const NEGATION = /\b(not|never|nothing|none|neither|nor|n't|yet to|no longer|has yet|pending|awaiting|until|once|when|if|after|before|will|would|should|can|could|to be|needs? to|going to|plan to|ready to)\b/i;
const ID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|<[^<>\s]+@[^<>\s]+>|\b(?:receipt|entry|journal entry|je|document|doc|run|check|invoice|payment|message|batch|record)\s*(?:id|no\.?|number|#)?\s*[:#]?\s*[A-Za-z0-9-]{5,}/i;
const STATUS_RE = /\b(status[:= ]+)?(posted|recorded|sent|verified|deposited|applied|filed|processed|completed|cleared|approved|paid|released|mailed|reconciled|voided|refunded|registered|uploaded|entered|transferred)\b/i;

function sentences(text) {
  return String(text || '').replace(/\r/g, '').split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
}

/** PURE: completion claims in a draft -> [{ sentence, verb }] (negated, conditional and future statements excluded). */
function claimsIn(text) {
  const out = [];
  // A statement QUOTED in the draft (for example the earlier statement a correction retracts) is not a claim.
  const unquoted = String(text || '').replace(/"[^"]*"|“[^”]*”/g, '""');
  for (const s of sentences(unquoted)) {
    const hits = [];
    for (const m of s.matchAll(CLAIM_RE)) hits.push({ verb: m[2].toLowerCase(), at: m.index, subject: m[1] });
    for (const m of s.matchAll(PASSIVE_RE)) hits.push({ verb: String(m[1] || m[2]).toLowerCase(), at: m.index, subject: null });
    for (const h of hits) {
      const before = s.slice(0, h.at + 1 + (h.subject ? h.subject.length : 0) + 30);
      // The negation must be in the same clause: "No problem, Kat has posted it" is a claim; "As of today, neither check has been recorded" is not.
      const clause = before.split(/[,;:]/).pop();
      if (NEGATION.test(clause)) continue;
      // A sentence that RETRACTS the statement ("my earlier statement that X has applied ... was incorrect") is not a claim.
      if (RETRACTION.test(s)) continue;
      if (/^(attached|enclosed)$/i.test(h.verb)) continue;
      out.push({ sentence: s.slice(0, 240), verb: h.verb });
    }
  }
  const seen = new Set();
  return out.filter((c) => { const k = `${c.verb}|${c.sentence}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

/** PURE: does the evidence carry a record of this completion (same action or a completed status, with an identifier)? */
function hasRecord(evidence, verb) {
  const stem = String(verb).replace(/(ed|d)$/, '').slice(0, 5).toLowerCase();
  // A line that says something was NOT done is not a record of it being done.
  return sentences(evidence).some((line) => ID_RE.test(line) && !/\b(no|not|never|neither|nor|none|without)\b/i.test(line) && (line.toLowerCase().includes(stem) || STATUS_RE.test(line)));
}

/** PURE: the completion claims a draft makes without evidence. -> [reason, ...]; [] = nothing to hold. */
function unverifiedClaims(draft, evidence) {
  return claimsIn(draft).filter((c) => !hasRecord(evidence, c.verb)).map((c) => `unverified_completion_claim: "${c.sentence}" (no record of it being ${c.verb})`).slice(0, 5);
}

module.exports = { VERBS, claimsIn, hasRecord, unverifiedClaims };
