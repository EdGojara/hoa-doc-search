// ============================================================================
// lib/acc/annie_voice.js  (Ed 2026-11-29)
// ----------------------------------------------------------------------------
// ANNIE'S COMMUNICATION STANDARD, every association. Ed (2026-11-29): "I also
// want Annie's correspondence to be warm, friendly and conversational. When
// homeowners respond to her questions or provide additional information, she
// should naturally acknowledge their response and thank them for their help.
// She should recognize when homeowners have already provided requested
// information and, when appropriate, apologize for any unnecessary
// inconvenience. Avoid canned or repetitive language. Her responses should
// reflect the context of the conversation and make homeowners feel that she is
// genuinely helping them through the architectural review process."
//
// One place for it:
//   VOICE_STANDARD          the prompt text every Annie writer reads (the ACC
//                           review/letter engine in server.js, the email desk
//                           composer in lib/email/compose_draft).
//   acknowledgment(conv)    the reply-aware opening of Annie's email, built from
//                           the conversation facts (lib/acc/correspondence), so
//                           it says what THIS homeowner told her, never a stock
//                           line. Returns [] when there is nothing to acknowledge.
//   alreadyOnFile(items, conv) drops a request for something already on file.
//
// The formal letter's regulated wording (the closing sentence, statutory
// notices from GLOBAL_RULES, conditions) is untouched; this governs the voice
// around it.
// ============================================================================

const VOICE_STANDARD = [
  "ANNIE'S COMMUNICATION STANDARD (every association):",
  '- Warm, friendly and conversational, like a capable person who is on the homeowner\'s side and is helping them through the review. Specific to this application; never a form letter.',
  '- When the homeowner has replied to a question or sent more information, open by acknowledging what they actually said or sent, in your own words, and thank them for it.',
  '- Before asking for anything, check what is already on file (the application, its attachments and photos, a staff note that came with it, and every earlier reply). Never ask again for something already provided.',
  '- If the homeowner says they already provided something and the file shows they did (including information a staff member passed along with the application), say so plainly and apologize once for asking again. Do not over-apologize or blame anyone.',
  '- If they say they sent something that is not in the file, say what you do have and, only if it is still needed, ask for just that, kindly.',
  '- Vary the wording to fit the conversation. Avoid stock phrases ("we are close", "per our records", "at this time", "please be advised", "do not hesitate").',
  '- Keep it short. No em-dashes; use commas. Do not restate the formal letter\'s conditions or legal language in the email.',
].join('\n');

const fmtDate = (iso) => {
  const d = iso ? new Date(iso) : null;
  return d && Number.isFinite(d.getTime()) ? d.toLocaleDateString('en-US', { timeZone: 'America/Chicago', month: 'long', day: 'numeric' }) : null;
};

// The thing they told us, in plain words: "confirming Behr Timid White (PR-W12)".
function describeProvided(p) {
  if (!p) return null;
  if (p.item === 'paint color') return `confirming ${p.value}`;
  if (p.item === 'document') return `sending ${p.value}`;
  return p.value ? `sending ${p.value}` : null;
}

/**
 * Reply-aware opening sentences for Annie's email. conv: lib/acc/correspondence
 * caseConversation() output. Returns an array of paragraphs (possibly empty).
 */
function acknowledgment(conv) {
  if (!conv || !conv.latest_reply || !conv.answered_request) return [];
  const provided = (conv.provided || []).filter((p) => p.where === 'reply');
  const what = provided.map(describeProvided).filter(Boolean);
  const lead = what.length
    ? `Thank you for getting back to me, and for ${what.slice(0, 2).join(' and ')}.`
    : 'Thank you for getting back to me so quickly.';
  const onFile = conv.already_on_file || [];
  const out = [lead];
  if (conv.says_already_sent && onFile.length) {
    const f = onFile[0];
    const when = fmtDate(f.at);
    const how = f.where === 'staff_note' ? `it was noted when your application was passed along to me${when ? ' on ' + when : ''}`
      : f.where === 'application' ? `it was in the application you sent${when ? ' on ' + when : ''}`
        : `it came in${when ? ' on ' + when : ''}`;
    out.push(`You were right that we already had the ${f.item}: ${how}, and I should have caught it instead of asking you again. I'm sorry for the extra step.`);
  } else if (conv.says_already_sent && !onFile.length && provided.length) {
    out.push(`I looked through what we received with your application and didn't find it there, so I appreciate you sending it again. That gives me what I needed.`);
  }
  return out;
}

// Request items (the numbered lines of a request letter) minus anything the
// conversation shows is already on file or just provided.
const ITEM_TOPICS = [
  ['paint color', /\b(?:colou?r|paint|swatch|chip|sample)\b/i],
  ['survey', /\b(?:survey|plot plan|site plan)\b/i],
  ['photos', /\bphoto/i],
  ['dimensions', /\b(?:dimension|measurement|height|width|length|size)\b/i],
  ['contractor', /\bcontractor\b/i],
];
function topicOf(text) { const t = ITEM_TOPICS.find(([, re]) => re.test(String(text || ''))); return t ? t[0] : null; }
function topicsIn(text) { return ITEM_TOPICS.filter(([, re]) => re.test(String(text || ''))).map(([k]) => k); }
function alreadyOnFile(items, conv) {
  const have = new Set([...(conv && conv.already_on_file || []), ...(conv && conv.provided || [])].map((x) => x.item));
  return (items || []).filter((it) => { const t = topicOf(it); return !(t && have.has(t)); });
}

module.exports = { VOICE_STANDARD, acknowledgment, alreadyOnFile, topicOf, topicsIn, describeProvided };
