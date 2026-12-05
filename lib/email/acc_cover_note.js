// ============================================================================
// lib/email/acc_cover_note.js  (Ed 2026-07-25)
// ----------------------------------------------------------------------------
// The EMAIL body for an ACC decision is a short, warm cover note from Annie —
// NOT a restatement of the formal letter. The formal letter (all conditions,
// legal language) is the attached PDF and the sealed record. The email says
// what happened, points to the attachment, and thanks them.
//
// Decision-aware: an APPROVAL doesn't restate conditions (they're in the PDF),
// but REQUEST-MORE-INFO must surface the actual items in the email, because the
// homeowner has to act and may not open the attachment.
//
// Bedrock voice: warm, personal, brief. No em-dashes in customer copy (commas).
//
// CONVERSATION-AWARE (Ed 2026-11-29, lib/acc/annie_voice): every composer takes
// the case conversation (lib/acc/correspondence). When the homeowner has
// replied, Annie's email opens by acknowledging what they told her; when they
// already provided what she asked for, she says so and apologizes once; a
// request never repeats an item already on file.
// ============================================================================
const V = require('../acc/annie_voice');

// Pull the homeowner's first name for a personal greeting. Falls back to a
// friendly generic. Never "Dear Homeowner".
function firstName(homeownerName) {
  const n = String(homeownerName || '').trim();
  if (!n) return null;
  // Skip a leading courtesy title if present (Mr./Ms./Dr.).
  const parts = n.replace(/^(mr|mrs|ms|dr|mx)\.?\s+/i, '').split(/\s+/);
  return parts[0] || null;
}

// Greeting name: when the application is in TWO names ("Simon and Maria Lopez",
// "Michael & Danya Martin", "A + B Smith"), address BOTH first names; a joint
// homeowner shouldn't be greeted as only one of them (Ed 2026-08-03).
// PERSON, NEVER AN ENTITY (Ed 2026-11-30, lib/email/salutation): when the
// applicant is a company ("Lennar Homes"), greet the human we are writing to
// (recipientName: resolved from who wrote to us, the named contact, the display
// name). No person known: null, and the composer opens "Hello,".
function greetingName(homeownerName, recipientName = null) {
  const S = require('./salutation');
  return S.personFirstNames(homeownerName) || (S.isPersonName(homeownerName) ? null : S.firstKnownName([recipientName]));
}

// Extract the numbered items from the formal letter body so request-more-info
// can list them in the email. Returns up to `max` short lines, or [] if none.
function extractNumberedItems(letterBody, max = 6) {
  const t = String(letterBody || '');
  const items = [];
  // Match lines like "1. ..." / "2) ..." up to the next number or blank block.
  const re = /^\s*(\d{1,2})[.)]\s+(.+?)\s*$/gm;
  let m;
  while ((m = re.exec(t)) && items.length < max) {
    const line = m[2].replace(/\s+/g, ' ').trim();
    if (line) items.push(line);
  }
  return items;
}

function projectPhrase(projectSummary) {
  let p = String(projectSummary || '').trim();
  // Summaries look like "8x8 storage shed — backyard (wood/shingles)". For prose
  // we want just the head noun ("8x8 storage shed"), then prefix "your".
  p = p.split(/\s[—–-]\s|\(/)[0].replace(/\s+/g, ' ').trim();
  return p ? `your ${p}` : 'your application';
}

// Returns the plain-text cover-note body (buildAnnieEmail turns it into HTML +
// signature). decisionType: approved_no_conditions | approved_with_conditions |
// request_more_info | denied.
function composeAccCoverNote({ decisionType, homeownerName, projectSummary, letterBody, conversation = null, recipientName = null }) {
  const fn = greetingName(homeownerName, recipientName);
  const hi = fn ? `Hi ${fn},` : 'Hello,';
  const proj = projectPhrase(projectSummary);
  const dt = String(decisionType || '').trim();

  if (dt === 'approved_no_conditions') {
    return [
      hi,
      `Good news, ${proj} has been approved. Thanks for submitting it for review before getting started, that is exactly how it is supposed to work.`,
      `Your approval letter is attached for your records. If you have any questions, just reply to this email or give us a call.`,
    ].join('\n\n');
  }

  if (dt === 'approved_with_conditions') {
    return [
      hi,
      `Good news, ${proj} has been approved, subject to a few conditions. Thanks for going through the process before starting.`,
      `The conditions are part of your approval, so please review the attached letter carefully before you begin. If anything about your plans changes, or if you have any questions, just reply to this email or give us a call.`,
    ].join('\n\n');
  }

  if (dt === 'denied') {
    return [
      hi,
      `Thank you for submitting ${proj} for review. After looking it over, we are not able to approve it as submitted.`,
      `The attached letter explains the specific reason and what a revised application would need. We would genuinely be glad to take another look, so please reply or call us if you would like to talk it through.`,
    ].join('\n\n');
  }

  // request_more_info (default). Context-driven (Ed 2026-11-29, lib/acc/annie_voice):
  // a reply is acknowledged first, and nothing already on file is asked for again.
  const ack = V.acknowledgment(conversation);
  const items = V.alreadyOnFile(extractNumberedItems(letterBody), conversation);
  const one = items.length === 1;
  const needBlock = items.length
    ? `${ack.length ? 'There is' : `I've been through ${proj}, and there is`} ${one ? 'one thing' : 'a short list of things'} I still need before I can finish the review:\n\n${items.map((it, i) => `${i + 1}. ${it}`).join('\n')}`
    : `${ack.length ? 'There is' : `I've been through ${proj}, and there is`} still a little information I need before I can finish the review; the attached letter spells it out.`;
  return [
    hi,
    ...(ack.length ? ack : [`Thanks for sending in ${proj}.`]),
    needBlock,
    `Just reply to this email with ${one ? 'it' : 'what you have'}, and I'll pick the review right back up. If anything in the letter is unclear, reply or give me a call and I'll walk you through it.`,
  ].join('\n\n');
}

// ---------------------------------------------------------------------------
// The email that carries an ACC decision (Issue #14, Ed 2026-10-02).
//
// FINAL decisions (approve / approve with conditions / deny): SHORT. The
// attached letter is the one authoritative statement of the decision, the
// conditions and the reasons; the email states the result and points to it.
// It never restates conditions or reasons, so there are never two slightly
// different versions. Generated from the case; nothing is hard-coded.
// REQUEST MORE INFORMATION is not final: it stays conversational and lists the
// items the homeowner needs to send (composeAccCoverNote).
//
// Returns { subject, text }. The signature (name, title, Bedrock + community)
// is added by buildAnnieEmail.
const street = (addr) => String(addr || '').split(',')[0].trim();
// The final-decision email keeps the letter's own salutation when it addresses a
// person ("Dear Mr. Doe and Ms. Roe,"). A letter addressed to an entity ("Dear
// Lennar Homes,") never sets the email's greeting: the person we are writing to
// is greeted by first name, or "Hello," when no person is known (Ed 2026-11-30).
function salutation(letterBody, homeownerName, recipientName = null) {
  const S = require('./salutation');
  const first = String(letterBody || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '';
  const m = /^Dear\s(.+),$/.exec(first);
  if (m && first.length <= 160 && S.isPersonName(m[1])) return first;
  const n = String(homeownerName || '').trim();
  if (n && (S.isPersonName(n) || (/\s/.test(n) && !S.isOrganizationName(n) && !/@/.test(n)))) return `Dear ${n},`;
  return S.greeting([recipientName], { casual: false });
}
function projectNoun(projectSummary) {
  const p = String(projectSummary || '').split(/\s[—–-]\s|\(/)[0].replace(/\s+/g, ' ').trim();
  return p ? p.charAt(0).toLowerCase() + p.slice(1) : 'project';
}
// FIRST CONTACT (Ed 2026-11-26). When this is the first email the homeowner gets
// about the application (no receipt went out yet), it also confirms receipt: the
// date we received it. One natural message instead of
// "we received it" followed seconds later by "we reviewed it" (6331 Clear Canyon).
// firstContact: { reference, receivedAt } or null. The reference is internal: the
// homeowner knows the application by its address and project (Ed 2026-12-05), and a
// reply finds the case by its conversation (lib/acc/sent_thread).
function receivedOn(iso) {
  const d = iso ? new Date(iso) : null;
  return d && Number.isFinite(d.getTime()) ? d.toLocaleDateString('en-US', { timeZone: 'America/Chicago', year: 'numeric', month: 'long', day: 'numeric' }) : null;
}
function receiptSentence({ receivedAt } = {}, projectSummary, where) {
  const on = receivedOn(receivedAt);
  const what = `your architectural application for the ${projectNoun(projectSummary)}${where ? ' at ' + where : ''}`;
  return `Thank you for ${what}. We received it${on ? ' on ' + on : ''}.`;
}
function composeAccDecisionEmail({ decisionType, homeownerName, homeownerAddress, projectSummary, letterBody, communityName, firstContact = null, conversation = null, recipientName = null }) {
  const dt = String(decisionType || '').trim();
  const where = street(homeownerAddress);
  const ack = V.acknowledgment(conversation);
  if (dt === 'request_more_info' || !['approved', 'approved_no_conditions', 'approved_with_conditions', 'denied'].includes(dt)) {
    if (firstContact && !ack.length) {
      const items = extractNumberedItems(letterBody);
      const fn = greetingName(homeownerName, recipientName);
      const need = items.length
        ? `We have already reviewed it, and before we can complete the review we need a few things from you:\n\n${items.map((it, i) => `${i + 1}. ${it}`).join('\n')}`
        : 'We have already reviewed it, and before we can complete the review we need a little more information (the specifics are in the attached letter).';
      return {
        subject: `We received your architectural application${where ? ' for ' + where : ''}: a few details needed`,
        text: [fn ? `Hi ${fn},` : 'Hello,', receiptSentence(firstContact, projectSummary, where), need,
          'The attached letter has the full details. Once you send these over, we will keep your application moving. Just reply to this email or give us a call if anything is unclear.'].join('\n\n'),
      };
    }
    return {
      subject: `${communityName || 'Your'} architectural request – More information needed`,
      text: composeAccCoverNote({ decisionType: 'request_more_info', homeownerName, projectSummary, letterBody, conversation, recipientName }),
    };
  }
  // A final decision that answers the homeowner's reply: a personal note that
  // acknowledges what they told Annie, then the result (Ed 2026-11-29).
  if (ack.length) {
    const fn = greetingName(homeownerName, recipientName);
    const noun = projectNoun(projectSummary).split(/,\s/)[0];
    // After an apology for asking again, "that was all I needed" would contradict it.
    const lead = ack.length > 1 ? "I've finished the review, and" : 'That was all I needed, and';
    const result = dt === 'denied' ? `I've finished the review, and I'm not able to approve the ${noun} as submitted.`
      : dt === 'approved_with_conditions' ? `${lead} the ${noun}${where ? ' at ' + where : ''} is approved, with a few conditions.`
        : `${lead} the ${noun}${where ? ' at ' + where : ''} is approved.`;
    const pointer = dt === 'denied'
      ? 'The attached decision letter explains the reason and what a revised application would need. I would be glad to look at a revised plan with you.'
      : dt === 'approved_with_conditions'
        ? 'The attached approval letter is your official approval and lists the conditions, so please keep it with your records and look it over before work begins.'
        : 'The attached approval letter is your official approval; please keep it with your records.';
    return {
      subject: `ACC Application Decision – ${where || communityName || 'your application'}`,
      text: [fn ? `Hi ${fn},` : 'Hello,', ...ack, result, pointer,
        dt === 'denied' ? "If you'd like to talk it through, just reply here or give me a call." : "If any questions come up as you get started, just reply here and I'll help.", 'Best,'].join('\n\n'),
    };
  }
  // When the receipt sentence already named the application, don't name it twice.
  const app = firstContact ? 'We have reviewed it, and it' : `Your architectural application for the ${projectNoun(projectSummary)}${where ? ' at ' + where : ''}`;
  const result = dt === 'denied' ? `${app} was not approved.`
    : dt === 'approved_with_conditions' ? `${app} has been approved with conditions.`
    : `${app} has been approved.`;
  const pointer = dt === 'denied'
    ? 'Please see the attached decision letter for the complete decision, including the reasons.'
    : dt === 'approved_with_conditions'
      ? 'Please see the attached approval letter for the complete approval, including the applicable conditions and project requirements.'
      : 'Please see the attached approval letter for the complete approval and any project requirements.';
  return {
    subject: `ACC Application Decision – ${where || communityName || 'your application'}`,
    text: [salutation(letterBody, homeownerName, recipientName), ...(firstContact ? [receiptSentence(firstContact, projectSummary, where)] : []), result, pointer, "If you have any questions, please reply to this email and I'll be happy to help.", 'Best,'].join('\n\n'),
  };
}

// ONE email for an application with several improvements and different outcomes
// (Ed 2026-11-26, lib/acc/multi_item): each improvement, its status, what is
// missing, and the next steps; the letters are attached.
// items: [{ title, status, missing[] }]
function composeMultiItemEmail({ homeownerName, homeownerAddress, communityName, reference, items = [], firstContact = null, recipientName = null }) {
  const fn = greetingName(homeownerName, recipientName);
  const where = street(homeownerAddress);
  const lines = items.map((it, i) => {
    const miss = (it.missing || []).length ? ` We need: ${it.missing.join('; ')}.` : '';
    return `${i + 1}. ${it.title}: ${it.status}.${miss}`;
  });
  const anyMissing = items.some((it) => (it.missing || []).length);
  const anyApproved = items.some((it) => /^approved/.test(it.status));
  return {
    subject: `${communityName || 'Your'} architectural application${where ? ' for ' + where : ''}: review status for each improvement`,
    text: [
      fn ? `Hi ${fn},` : 'Hello,',
      firstContact
        ? `Thank you for your architectural application${where ? ' for ' + where : ''}. We received it${receivedOn(firstContact.receivedAt) ? ' on ' + receivedOn(firstContact.receivedAt) : ''}.`
        : `Thank you for your architectural application${where ? ' for ' + where : ''}.`,
      `We have reviewed each improvement separately:\n\n${lines.join('\n')}`,
      [anyApproved ? 'An approved improvement may proceed under the conditions in its attached letter.' : null,
        anyMissing ? 'For the others, please reply to this email with the items listed; we will complete the review as soon as they arrive.' : null].filter(Boolean).join(' '),
      'The attached letters have the full details. Just reply to this email or give us a call if anything is unclear.',
    ].filter(Boolean).join('\n\n'),
  };
}

// The file name a homeowner sees on an attached letter: the street address and what it
// is ("123_Example_Ln_ACC_decision.pdf"), never the internal reference (Ed 2026-12-05).
// project names one improvement of several ("..._patio_cover_ACC_decision.pdf").
function letterFileName({ address, project = null, kind = 'ACC_decision' } = {}) {
  const slug = (t) => String(t || '').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  const parts = [slug(street(address)), project ? slug(projectNoun(project)).slice(0, 40).replace(/_+$/, '') : '', slug(kind) || 'letter'].filter(Boolean);
  return `${parts.join('_')}.pdf`;
}

// An internal ACC reference ("WAT-ARC-2026-0070") removed from homeowner text, with
// the parentheses or "reference number" label that carried it (Ed 2026-12-05).
function withoutAccReference(text) {
  const REF = '[A-Z]{2,5}-ARC-\\d{4}-\\d{3,6}';
  return String(text || '')
    // "(WAT-ARC-2026-0070)", "(reference: WAT-ARC-2026-0070)"
    .replace(new RegExp(`[ \\t]*\\((?:ref(?:erence)?(?:\\s*(?:no\\.?|number|#))?:?\\s*)?${REF}\\)`, 'gi'), '')
    // a sentence that only states the number: "Your reference number is WAT-ARC-2026-0070."
    .replace(new RegExp(`(^|[.!?]\\s+|\\n)[^.!?\\n]*\\bref(?:erence)?\\b[^.!?\\n]*\\b${REF}\\b[^.!?\\n]*[.!?]?[ \\t]*`, 'gi'), '$1')
    // "application WAT-ARC-2026-0070" -> "application"; elsewhere -> "your application"
    .replace(new RegExp(`(\\bapplication)\\s+${REF}\\b`, 'gi'), '$1')
    .replace(new RegExp(`\\b${REF}\\b`, 'gi'), 'your application')
    .replace(/[ \t]{2,}/g, ' ').replace(/ +([.,;:])/g, '$1').replace(/^\s+|\s+$/g, '');
}

module.exports = { withoutAccReference, letterFileName, salutation, street, composeAccCoverNote, composeAccDecisionEmail, composeMultiItemEmail, extractNumberedItems, firstName, greetingName, receiptSentence };
