// ============================================================================
// lib/ea/tessa_request.js — one box: tell Tessa what you want done.
// ----------------------------------------------------------------------------
// Ed 2026-08-21: "can we maybe add request for tessa somewhere where she can do
// what i ask for example tessa please send email to canyon gate board and ask
// if they want us to set up a follow up virtual meeting with security company
// the one with Grant as the contact" and "she should be able to find the email
// in my inbox or sent item for this when i talk to her, i want her to be really
// a true executive assistant that knows me the best on the team."
//
// The old flow made Ed do the assistant's work: look up the board's addresses,
// paste them into a To field, then describe the message. A real EA is handed
// the sentence and comes back with a draft.
//
// Four steps, in this order, because each one feeds the next:
//   1. PARSE   the sentence into who / what / search terms
//   2. LOOK UP the thread in Ed's own mailbox (inbox AND sent), so the draft
//      references what was actually said rather than a generic ask
//   3. RESOLVE the people, groups included
//   4. DRAFT   grounded in 2, addressed to 3
//
// Nothing is sent and nothing is booked. Ed reviews and clicks.
//
// THE RULE THAT MATTERS: she never invents an address and never quietly drops a
// recipient she could not find. Anything unresolved comes back as a question.
// Ed: "i want the AI team to ask for what they need to do their job."
// ============================================================================
const { route: aiRoute } = require('../../lib/ai/router');
const Anthropic = require('../../lib/ai/anthropic');
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const { resolveBoardGroup, parseGroupHint } = require('./tessa_resolve');
const { resolveKnownIdentity } = require('./tessa_identity');
const { parseGroupWord, resolveStaffGroup, resolveAiTeamGroup, teamFactsForPrompt } = require('./tessa_groups');
const { draftEmail } = require('./tessa');
const { stripEmDashes } = require('../tone');
const { classifyCalendarIntent, durationMinutes, phonesIn, teamsLinkFor, interviewContextFor, asksForEmail, dateFromText, addressFrom } = require('./tessa_calendar_intent');

const MODEL = aiRoute('tessa.request');

const PARSE_PROMPT = `You are the intake step for Ed Gojara's executive assistant at Bedrock
Association Management (an HOA management company in Texas). Ed speaks or types
a single instruction. Turn it into JSON. You are NOT writing the email here.

Return ONLY this JSON, no prose, no code fence:
{
  "action": "email" | "email_and_meeting" | "meeting" | "unclear",
  "to_hints": ["<each recipient exactly as Ed referred to them>"],
  "cc_hints": ["<any he said to copy>"],
  "mention_hints": ["<people referred to in the message but NOT recipients>"],
  "provided_emails": { "<recipient hint>": "<the email address Ed gave for that person>" },
  "create_contacts": [ { "name": "<full name>", "email": "<email>" } ],
  "instruction": "<what Ed wants the email to accomplish, one or two sentences>",
  "search_terms": ["<2-4 short phrases to find the relevant thread in Ed's mailbox>"],
  "meeting": {
    "direct_invite": true,
    "date": "<today | tomorrow | a weekday like 'Thursday' | YYYY-MM-DD>",
    "start_time": "<e.g. 3:00 PM>",
    "end_time": "<e.g. 5:00 PM, or blank if he only gave a start>",
    "title": "<a short, real meeting subject, e.g. 'Technology platforms discussion' — NOT the word-for-word instruction>",
    "topic": "<what it is about in a few words, as Ed said it, e.g. 'Lakes of Pine Forest'; blank if he did not say>",
    "message": "<what Ed wants the invitation to SAY, in plain terms, e.g. 'setting this up for Ed to discuss our technology platforms' — the substance, not his phrasing about you>",
    "wants_intro": false,
    "location": "<'Microsoft Teams' for a teams/virtual meeting, else what he said, else blank>"
  },
  "unclear": ["<anything genuinely ambiguous that a good assistant would ask about>"]
}

Rules:
- ACTION: "meeting" when the only outreach is a calendar invite ("send him an
  invite", "set up a Teams meeting with X at 3") — the invitation IS the message,
  so do NOT also treat it as an email. "email_and_meeting" ONLY when Ed wants a
  written email AND, separately, a meeting. "email" when there is no meeting.
- Keep the recipient hints in Ed's own words. "canyon gate board" stays
  "canyon gate board". Do not guess an email address, ever.
- If Ed GIVES an email for a recipient ("Dan Morton his email is dan@x.com",
  "email Sam at sam@y.com"), keep the person in to_hints in his words AND put
  the address in provided_emails keyed by that exact hint. This is not guessing —
  he handed you the address, so use it.
- If Ed says to create/add/save someone as a contact, add {name, email} to
  create_contacts (email only if he gave one).
- A person described by role and company ("the security company, the one with
  Grant") goes in mention_hints if the email is ABOUT them, or to_hints if the
  email is TO them. Read the sentence carefully; getting this backwards sends
  association business to the vendor.
- search_terms are for finding the existing thread. Use distinctive nouns from
  the request (company names, community names, the subject matter). Do not
  include generic words like "email", "meeting", "follow up".
- MEETING: fill "meeting" ONLY when Ed wants a calendar meeting. Set
  "direct_invite": true when he is scheduling a specific meeting at a stated time
  with named people ("send an invite to Dan for a Teams meeting tomorrow 3-5") —
  that invite gets STAGED for his release. Set it to false when he is merely
  asking a group whether they WANT to meet (no time yet) — then it is an email
  first, no invite. Leave "meeting" as null when no meeting is involved. Never
  invent a time; if he gave none, leave start_time blank.
- A call or meeting Ed asks to ADD to his calendar ("add my call with X",
  "put this on my calendar") is a "meeting" action even with nobody to invite.
  Put the person in to_hints in his words; their address goes in provided_emails
  if he gave one. It is NOT an email.
- meeting.wants_intro: set TRUE only when Ed explicitly asks her to send an
  introduction / intro / introductory email first, to "introduce yourself", or
  to email the person before/ahead of the invite. Otherwise FALSE — she does NOT
  send an intro email by default, only the invite.
- Put something in "unclear" ONLY if you genuinely cannot proceed. A slightly
  loose instruction is normal and is not unclear.`;

async function parseRequest(text) {
  const completion = await anthropic.messages.create({
    model: MODEL,
    max_tokens: 900,
    system: PARSE_PROMPT + `\n\nToday is ${new Date().toLocaleDateString('en-US', { timeZone: 'America/Chicago', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })} (Central).`,
    messages: [{ role: 'user', content: String(text).trim() }],
  });
  const raw = completion.content?.[0]?.text || '';
  const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  try {
    const p = JSON.parse(cleaned);
    // Provided emails: normalize keys to lowercased/trimmed hints, keep valid
    // addresses only. Ed handing over an address is not guessing — we use it.
    const provided_emails = {};
    if (p.provided_emails && typeof p.provided_emails === 'object') {
      for (const [k, v] of Object.entries(p.provided_emails)) {
        const email = String(v || '').trim();
        if (k && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) provided_emails[String(k).trim().toLowerCase()] = email;
      }
    }
    const create_contacts = Array.isArray(p.create_contacts)
      ? p.create_contacts
          .filter((c) => c && c.name && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(c.email || '').trim()))
          .map((c) => ({ name: String(c.name).trim(), email: String(c.email).trim() }))
      : [];
    // Meeting: keep only when a real meeting was parsed with a start time.
    let meeting = null;
    if (p.meeting && typeof p.meeting === 'object' && (p.meeting.start_time || p.meeting.date)) {
      meeting = {
        direct_invite: p.meeting.direct_invite !== false, // default to a direct invite
        date: String(p.meeting.date || '').trim() || null,
        start_time: String(p.meeting.start_time || '').trim() || null,
        end_time: String(p.meeting.end_time || '').trim() || null,
        title: String(p.meeting.title || '').trim() || null,
        topic: String(p.meeting.topic || '').trim() || null,
        message: String(p.meeting.message || '').trim() || null,
        wants_intro: p.meeting.wants_intro === true,
        location: String(p.meeting.location || '').trim() || null,
      };
    }
    return {
      action: p.action || 'email',
      to_hints: Array.isArray(p.to_hints) ? p.to_hints.filter(Boolean) : [],
      cc_hints: Array.isArray(p.cc_hints) ? p.cc_hints.filter(Boolean) : [],
      mention_hints: Array.isArray(p.mention_hints) ? p.mention_hints.filter(Boolean) : [],
      provided_emails,
      create_contacts,
      meeting,
      instruction: p.instruction || String(text).trim(),
      search_terms: Array.isArray(p.search_terms) ? p.search_terms.filter(Boolean).slice(0, 4) : [],
      unclear: Array.isArray(p.unclear) ? p.unclear.filter(Boolean) : [],
    };
  } catch (e) {
    return { degraded: true, error: e.message, raw: cleaned.slice(0, 400) };
  }
}

// Search Ed's own mailbox for the thread this request is about.
//
// Reads live and stores nothing. Tessa is owner-only, so pulling Ed's
// correspondence into the shared email_messages table (which every staff
// surface reads) would break that; the search happens at request time and the
// result lives only in this response.
async function findContext(searchTerms, { searchMailbox, mailboxes, perTerm = 8 }) {
  const byThread = new Map();
  const errors = [];
  for (const term of searchTerms) {
    for (const mb of mailboxes) {
      if (!mb) continue;
      try {
        // 1200 chars, not the 300-char default: the draft is grounded in these,
        // and a teaser that stops mid-sentence grounds nothing.
        const r = await searchMailbox(mb, term, { top: perTerm, previewChars: 1200 });
        for (const m of (r.messages || [])) {
          // SCAR: these were read as m.receivedDateTime / m.conversationId /
          // m.bodyPreview — the RAW Graph names. searchMailbox already maps them
          // to received_at / conversation_id / preview, so every field came back
          // undefined: previews were empty strings, the recency sort was a no-op
          // on all-null dates, and dedup fell back to message id so one thread
          // could fill the whole list. The draft looked fine because the contact
          // book supplied the names, which is exactly how a silent context
          // failure hides. (Found 2026-08-21.)
          const key = m.conversation_id || m.id;
          if (!key) continue;
          const prev = byThread.get(key);
          if (prev) { prev.terms.add(term); continue; }
          byThread.set(key, {
            subject: m.subject || '(no subject)',
            from: (m.from && (m.from.name || m.from.email)) || null,
            from_email: (m.from && m.from.email) || null,
            received: m.received_at || null,
            preview: m.preview || '',
            mailbox: mb,
            terms: new Set([term]),
          });
        }
      } catch (e) {
        // A blocked mailbox is a configuration answer, not "no results". Surface
        // it rather than letting an empty context read as "nothing on file".
        errors.push({ mailbox: mb, term, error: String(e.message).slice(0, 160) });
      }
    }
  }

  // Rank by how many DISTINCT search terms a thread matched, then recency.
  //
  // Without this, one broad term ("Canyon Gate") floods the list with budget and
  // ACC mail while the thread that matched three terms — the one Ed is actually
  // talking about — never makes the cut.
  const threads = [...byThread.values()]
    .map((t) => ({ ...t, hits: t.terms.size, matched: [...t.terms] }))
    .sort((a, b) => (b.hits - a.hits)
      || String(b.received || '').localeCompare(String(a.received || '')))
    .slice(0, 6)
    .map(({ terms, ...rest }) => rest);

  return { threads, errors };
}

// Who do we ACTUALLY deal with at this company?
//
// Ed 2026-08-21: "yeah maybe not grant, need to find who have been
// communicating with at that company." He was right to doubt it. The address
// book had two people at United Protective and the parse picked the one Ed
// happened to name from memory; the mail showed Haley Bellanger wrote more
// recently and more often than Grant.
//
// So a company reference is answered from correspondence, not from whichever
// name surfaced first. Ranking is: how recently they were in a thread, then how
// many messages they are in. Both people come back with the evidence attached —
// she leads with the likeliest and shows the alternative rather than silently
// choosing, because "who is our contact there" is a question Ed can answer in
// one glance and a wrong guess emails the wrong person at a vendor.
async function rankByCorrespondence(people, { searchMailbox, mailboxes, terms }) {
  if (!people.length || !searchMailbox || !mailboxes || !mailboxes.length) return people;
  const wanted = new Map();
  for (const p of people) {
    if (p.email) wanted.set(p.email.toLowerCase(), { ...p, wrote: 0, addressed: 0, last: null });
  }
  if (!wanted.size) return people;

  for (const term of terms) {
    for (const mb of mailboxes) {
      if (!mb) continue;
      try {
        const r = await searchMailbox(mb, term, { top: 25 });
        for (const m of (r.messages || [])) {
          const parties = [m.from, ...(m.to || []), ...(m.cc || [])].filter(Boolean);
          for (const party of parties) {
            const k = String(party.email || '').toLowerCase();
            const hit = wanted.get(k);
            if (!hit) continue;
            if (m.from && String(m.from.email || '').toLowerCase() === k) hit.wrote++;
            else hit.addressed++;
            if (!hit.last || String(m.received_at || '') > hit.last) hit.last = m.received_at || null;
          }
        }
      } catch (_) { /* a blocked mailbox just means no evidence from it */ }
    }
  }

  const ranked = [...wanted.values()].sort((a, b) => {
    // Someone who WROTE to us is a live contact; being cc'd is weaker evidence.
    const seen = (x) => (x.wrote * 2) + x.addressed;
    return String(b.last || '').localeCompare(String(a.last || '')) || (seen(b) - seen(a));
  });
  // No evidence either way? Leave the original order rather than inventing one.
  if (!ranked.some((x) => x.wrote || x.addressed)) return people;
  return ranked;
}

// Resolve one hint to addressees. Groups first (a board is not one person),
// then the individual resolver the caller supplies.
// ---------------------------------------------------------------------------
// MAILBOX-HISTORY FALLBACK (Ed 2026-10-06). When the address book has NOBODY for a
// name, look in recent mail before saying "not on file". Ed: "Tessa could find
// Alishba in mailbox history, but because Alishba wasn't already in Tessa's
// address book, 'Email Alishba Khan…' failed unless you supplied the Indeed relay
// address." A real assistant uses the correspondence she can already see.
//
// Credible = a person who SENT, RECEIVED or was COPIED on a message, whose DISPLAY
// NAME matches what Ed said, word for word. An email address fragment or domain
// never counts (the "ed" inside "bedrocktx.com" scar), automated senders never
// count, and our own mailboxes never count. Exactly one person -> use them and
// save them to the address book. Several -> ask which. None -> ask for the address.
// It runs only after every existing rule (known identities, group words, board
// groups, an address Ed gave, the address book) has found no one.
// ---------------------------------------------------------------------------
const AUTOMATED_ADDR = /no-?reply|do-?not-?reply|noreply|mailer-daemon|postmaster|notifications?@|bounce|@.*(mailchimp|constantcontact|sendgrid|salesforce|hubspot)/i;
const nameWords = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').split(/[^a-z0-9]+/).filter(Boolean);

/** Does a participant's display name match the hint, word for word? Pure. */
function nameMatchesHint(displayName, hint) {
  const want = nameWords(hint).filter((w) => w.length >= 2);
  if (!want.length) return false;
  const have = new Set(nameWords(displayName));
  return want.every((w) => have.has(w));
}

/**
 * People in mail whose display name matches the hint, one entry per address,
 * with evidence. Pure.
 * @param messages  graph_search messages ({ from, to, cc, subject, received_at })
 * @param exclude   addresses that are never candidates (our own mailboxes)
 */
function mailboxCandidates(hint, messages = [], exclude = []) {
  const skip = new Set(exclude.map((e) => String(e || '').toLowerCase()).filter(Boolean));
  const byEmail = new Map();
  for (const m of messages) {
    const people = [m.from && { ...m.from, role: 'wrote' }, ...(m.to || []).map((x) => ({ ...x, role: 'received' })), ...(m.cc || []).map((x) => ({ ...x, role: 'copied' }))].filter(Boolean);
    for (const x of people) {
      const email = String(x.email || '').toLowerCase();
      if (!email || skip.has(email) || AUTOMATED_ADDR.test(email)) continue;
      if (!nameMatchesHint(x.name, hint)) continue;
      const c = byEmail.get(email) || { name: x.name, email, source: 'mailbox_history', messages: 0, last: null, subject: null };
      c.messages += 1;
      if (!c.last || String(m.received_at || '') > c.last) { c.last = m.received_at || c.last; c.subject = m.subject || c.subject; c.name = x.name || c.name; }
      byEmail.set(email, c);
    }
  }
  return [...byEmail.values()].sort((a, b) => String(b.last || '').localeCompare(String(a.last || '')));
}

async function resolveFromMailbox(hint, mailCtx) {
  if (!mailCtx || !mailCtx.searchMailbox || !(mailCtx.mailboxes || []).length) return { candidates: [], searched: false };
  const msgs = [];
  for (const mb of mailCtx.mailboxes) {
    try { const r = await mailCtx.searchMailbox(mb, hint, { top: 25 }); msgs.push(...((r && r.messages) || [])); }
    catch (e) { console.warn('[tessa] mailbox name search failed for', mb, e.message); }
  }
  const exclude = [...(mailCtx.mailboxes || []), ...(mailCtx.ownAddresses || [])];
  return { candidates: mailboxCandidates(hint, msgs, exclude), searched: true };
}

// Every resolved person's address is checked before Tessa uses it (Ed 2026-10-07,
// Nicole Hill): a hard-bounced address is swapped for the verified address that
// replaced it, or dropped with a question. Never sent to again unless a human
// restores it. See lib/ea/address_status.js.
async function resolveOne(hint, resolveRecipient, mailCtx = null, providedEmails = {}) {
  const r = await resolveOneRaw(hint, resolveRecipient, mailCtx, providedEmails);
  if (!mailCtx || !mailCtx.addressStore) return r;
  const checked = await require('./address_status').checkResolved(r, mailCtx);
  if (checked !== r && checked.address_notes && checked.address_notes.length) {
    checked.evidence = [r.evidence, ...checked.address_notes].filter(Boolean).join(' ');
  }
  return checked;
}

async function resolveOneRaw(hint, resolveRecipient, mailCtx = null, providedEmails = {}) {
  // The people she should never have to look up: Ed himself, first-person
  // references to him, and the AI team.
  //
  // Ed 2026-08-21: "tessa is having a hard time understanding me, she doesn't
  // know who Ed is." He asked her to copy "ed and martha" and she came back
  // asking which of five people he meant. This runs first because it is both
  // the cheapest check and the most certain answer — no search, no ambiguity,
  // no question.
  const known = resolveKnownIdentity(hint);
  if (known) {
    return { hint, kind: 'person', people: [known], question: null, picked_by: 'known_identity' };
  }

  // A word that names a GROUP must never resolve to an individual.
  //
  // Ed 2026-08-21: "this is totally wrong." He asked her to "send email to
  // staff to introduce them to ai team" and she addressed it to Stafford Beck
  // at vantaca.com — "staff" was the only ILIKE %staff% match in the book, a
  // single match auto-fills the To field, and an internal note about our own
  // team was one click from a Vantaca employee.
  //
  // This runs BEFORE any person search, and it never falls through to one. If
  // the group cannot be resolved she asks: "who do you mean by staff" costs a
  // sentence, mailing the wrong company costs a great deal more.
  const groupWord = parseGroupWord(hint);
  if (groupWord) {
    if (groupWord.kind === 'ai_team') {
      const t = resolveAiTeamGroup();
      return { hint, kind: 'group', group: 'ai_team', people: t.people, question: t.people.length ? null : 'I could not load the AI team roster.' };
    }
    const s = await resolveStaffGroup();
    if (s.people && s.people.length) {
      return { hint, kind: 'group', group: 'staff', people: s.people, question: null };
    }
    return {
      hint, kind: 'group', group: 'staff', people: [],
      question: `I could not work out who "${hint}" means. Name the people and I'll send it.`,
    };
  }

  if (parseGroupHint(hint)) {
    const g = await resolveBoardGroup(hint);
    if (g.ok) {
      return {
        hint, kind: 'group', community: g.community ? g.community.name : null,
        people: g.people, question: null,
      };
    }
    return {
      hint, kind: 'group', people: [],
      question: g.detail || `I could not work out who "${hint}" is.`,
      reason: g.reason,
      options: (g.ambiguous || []).map((c) => c.name),
    };
  }
  // Ed handed her the address for this person ("his email is dan@x.com"). Use it
  // directly rather than punting with "not on file" — a real EA uses the email
  // you gave her. Not guessing: the address came from Ed. (Ed 2026-09-10.)
  const provided = providedEmails && providedEmails[String(hint).trim().toLowerCase()];
  if (provided) {
    const cleanName = String(hint).replace(/\s*(his|her|their)\b.*$/i, '').replace(/[<(].*$/, '').trim() || hint;
    return { hint, kind: 'person', people: [{ name: cleanName, email: provided, source: 'provided' }], question: null, picked_by: 'provided_email' };
  }

  const r = await resolveRecipient(hint);
  if (r && r.best) {
    return {
      hint, kind: 'person',
      people: [{ name: r.best.name, email: r.best.email, position: r.best.role || null, source: r.best.source }],
      question: null,
    };
  }
  let matches = (r && r.matches) || [];

  // Several people matched. If they are at the same company, the mail decides
  // who we actually deal with there — see rankByCorrespondence above.
  if (matches.length > 1 && mailCtx) {
    const ranked = await rankByCorrespondence(
      matches.map((c) => ({ name: c.name, email: c.email, position: c.role || null, org: c.org || null, source: c.source })),
      { ...mailCtx, terms: [hint, ...(mailCtx.terms || [])].slice(0, 3) }
    );
    if (ranked.length && (ranked[0].wrote || ranked[0].addressed)) {
      const [top, ...rest] = ranked;
      return {
        hint, kind: 'person', people: [top],
        question: null,
        picked_by: 'correspondence',
        evidence: `${top.name} is who we have been dealing with${top.last ? ' (last on the thread ' + String(top.last).slice(0, 10) + ')' : ''}.`,
        alternates: rest.filter((x) => x.wrote || x.addressed).map((x) => ({
          name: x.name, email: x.email,
          note: `${x.wrote} sent, ${x.addressed} copied${x.last ? ', last ' + String(x.last).slice(0, 10) : ''}`,
        })),
      };
    }
    matches = ranked.length ? ranked : matches;
  }

  // Nobody in the address book: look in recent mail before giving up.
  if (!matches.length) {
    const mh = await resolveFromMailbox(hint, mailCtx);
    if (mh.candidates.length === 1) {
      const c = mh.candidates[0];
      return {
        hint, kind: 'person', people: [{ name: c.name || hint, email: c.email, source: 'mailbox_history' }],
        question: null, picked_by: 'mailbox_history', save_contact: { name: c.name || hint, email: c.email },
        evidence: `Found ${c.name || hint} <${c.email}> in your mail${c.subject ? ' ("' + String(c.subject).slice(0, 80) + '"' + (c.last ? ', ' + String(c.last).slice(0, 10) : '') + ')' : ''}.`,
      };
    }
    if (mh.candidates.length > 1) {
      return {
        hint, kind: 'person', people: [],
        question: `I found more than one "${hint}" in your mail. Which one did you mean?`,
        options: mh.candidates.slice(0, 6).map((c) => `${c.name || hint} <${c.email}>${c.last ? ' (last ' + String(c.last).slice(0, 10) + ')' : ''}`),
        reason: 'ambiguous_mailbox',
      };
    }
    return {
      hint, kind: 'person', people: [],
      question: `I do not have anyone on file for "${hint}"${mh.searched ? ' and could not find them in your recent mail' : ''}. What is their email address?`,
      options: [], reason: 'not_found',
    };
  }

  return {
    hint, kind: 'person', people: [],
    question: matches.length
      ? `Which one did you mean by "${hint}"?`
      : `I do not have anyone on file for "${hint}".`,
    options: matches.map((c) => `${c.name}${c.org ? ' at ' + c.org : ''} <${c.email}>`),
    reason: matches.length ? 'ambiguous' : 'not_found',
  };
}

function contextBlock(threads) {
  if (!threads.length) return '';
  return '\n\nRelevant messages already in Ed\'s mailbox (most recent first). Use these '
    + 'for facts, names and where things stand. Do NOT quote them verbatim and do not '
    + 'invent anything that is not here:\n'
    + threads.map((t, i) => `${i + 1}. [${(t.received || '').slice(0, 10)}] "${t.subject}"`
      + `${t.from ? ' from ' + t.from : ''}\n   ${t.preview}`).join('\n');
}

// The whole flow.
// `drafter` lets another teammate reuse the parse + recipient resolution with their
// own voice (Amanda's email console passes hers). Defaults to Tessa's drafter, so
// Tessa's behaviour is unchanged. `onEdsBehalf` is Tessa-specific, default true.
// (Named `drafter`, not `draft`: the function body's result variable is `draft`;
// sharing the name was a SyntaxError that broke Ask Tessa, 2026-10-06.)
async function runRequest(text, { resolveRecipient, searchMailbox, mailboxes, drafter = draftEmail, onEdsBehalf = true, parser = parseRequest, schedule = null, addressStore = null, ownAddresses = [] }) {
  const parsed = await parser(text);
  if (parsed.degraded) return { degraded: true, error: parsed.error };

  // What kind of calendar entry, from Ed's own words by rule (never the model's
  // guess): calendar_only / invite / online. See lib/ea/tessa_calendar_intent.js.
  if (parsed.meeting) {
    const intent = classifyCalendarIntent(text);
    parsed.meeting.mode = intent.mode;
    parsed.meeting.method = intent.method;
    parsed.meeting.mode_reasons = intent.reasons;
    parsed.meeting.phones = phonesIn(text);
    parsed.meeting.interview = !!intent.interview;
    parsed.meeting.confirm = !!intent.confirm;
    const addr = intent.method === 'in_person' ? addressFrom(text) : null;
    if (addr) parsed.meeting.address = addr;
    const mins = durationMinutes(text);
    if (mins) parsed.meeting.duration_minutes = mins;   // "for 15 minutes" beats the model's end time
    else if (intent.interview) parsed.meeting.duration_minutes = 30;   // an interview is 30 minutes unless Ed says otherwise
    // The day comes from Ed's words by rule, never the model's guess at the year
    // (it wrote 2025-10-07 for "Wednesday, October 7" once). 'unreadable' stages
    // nothing and says so.
    const day = dateFromText(text);
    if (day) parsed.meeting.date = day;
    // An entry on Ed's own calendar is staged whatever the model called it.
    if (intent.mode === 'calendar_only') { parsed.meeting.direct_invite = true; parsed.meeting.wants_intro = false; parsed.action = 'meeting'; }
  }
  let calendarOnly = !!(parsed.meeting && parsed.meeting.mode === 'calendar_only');
  let contextScheduling = false;   // an interview found from a hiring thread that Ed asked Tessa to set up

  const mailCtx = { searchMailbox, mailboxes, terms: parsed.search_terms, addressStore, ownAddresses };

  const pe = parsed.provided_emails || {};
  const [toResolved, ccResolved, mentionResolved, ctx] = await Promise.all([
    Promise.all(parsed.to_hints.map((h) => resolveOne(h, resolveRecipient, mailCtx, pe))),
    Promise.all(parsed.cc_hints.map((h) => resolveOne(h, resolveRecipient, mailCtx, pe))),
    Promise.all(parsed.mention_hints.map((h) => resolveOne(h, resolveRecipient, mailCtx, pe))),
    findContext(parsed.search_terms, { searchMailbox, mailboxes }),
  ]);

  // Every hint she could not pin down becomes a question. She does not silently
  // drop a recipient and send to whoever is left.
  const questions = [];
  for (const r of [...toResolved, ...ccResolved]) {
    // A calendar-only entry invites nobody, so an address she cannot find is not
    // a blocker; the name still goes on the entry.
    // A bounced address is different: the confirmation email still has to reach them.
    if (calendarOnly && r.kind !== 'group' && r.reason !== 'bounced') continue;
    if (r.question) questions.push({ about: r.hint, ask: r.question, options: r.options || [] });
  }
  for (const u of parsed.unclear) questions.push({ about: null, ask: u, options: [] });

  const to = toResolved.flatMap((r) => r.people);
  const cc = ccResolved.flatMap((r) => r.people);

  // "Add my Teams call with X to my calendar": reuse the link from the related
  // thread if there is one; never create a new Teams meeting for it.
  // An existing hiring / interview thread keeps the meeting an INTERVIEW (Ed 2026-10-07):
  // "Confirm Juanita Friday at 3 PM in person" continues her interview scheduling.
  // Evidence only (her thread / the contact evidence); a generic confirmation stays a meeting.
  if (parsed.meeting && !parsed.meeting.interview) {
    const ev = interviewContextFor(ctx.threads || [], to, parsed.to_hints, toResolved.map((r) => r.evidence).filter(Boolean));
    if (ev) {
      parsed.meeting.interview = true; parsed.meeting.interview_context = ev;
      if (!durationMinutes(text)) parsed.meeting.duration_minutes = 30;
      parsed.meeting.mode_reasons = [...(parsed.meeting.mode_reasons || []), 'an interview from context: ' + (ev.subject || ev.text || 'hiring thread')];
      // "Set up Juanita Friday afternoon" (Ed 2026-10-07): the hiring thread says how the
      // interview happens when Ed does not. Teams / video only when said (by Ed or the
      // thread); an attendee invite only when Ed asks; otherwise Ed's calendar + a
      // confirmation email, exactly like "confirm X ...".
      const mine = (ctx.threads || []).filter((t) => to.some((p) => String(p.email || '').toLowerCase() === String(t.from_email || '').toLowerCase())
        || [...to.map((p) => p.name), ...parsed.to_hints].filter(Boolean).some((n) => `${t.subject} ${t.preview}`.toLowerCase().includes(String(n).toLowerCase())));
      const threadText = mine.map((t) => `${t.subject || ''}. ${t.preview || ''}`).join('\n');
      const tIntent = classifyCalendarIntent(threadText);
      const edSaidHow = !!parsed.meeting.method;
      if (!edSaidHow && tIntent.method) {
        parsed.meeting.method = tIntent.method;
        if (tIntent.method === 'in_person') { const a = addressFrom(threadText); if (a) parsed.meeting.address = a; }
      }
      const scheduling = /\b(?:set\s*up|schedule|book|arrange|line\s+up|confirm|find\s+(?:a\s+)?time)\b/i.test(text);
      if (scheduling && parsed.meeting.mode === 'online' && parsed.meeting.method !== 'teams') {
        parsed.meeting.mode = 'calendar_only'; parsed.meeting.direct_invite = true; parsed.meeting.wants_intro = false; parsed.action = 'meeting';
        parsed.meeting.confirm = true; contextScheduling = true; calendarOnly = true;
        parsed.meeting.mode_reasons = [...parsed.meeting.mode_reasons, 'an interview: Ed\u2019s calendar + a confirmation email (no Teams unless asked, no invite to the candidate)'];
      } else if (parsed.meeting.method === 'teams' && parsed.meeting.mode !== 'online' && !edSaidHow && !calendarOnly) {
        parsed.meeting.mode = 'online';
      }
    }
  }

  // WHEN (Ed 2026-10-07): never a blind booking. Ed's calendar + Tessa's held slots
  // decide the time BEFORE anything is drafted, so the confirmation names the real
  // slot. A conflict, or no opening in the window, stages nothing and returns the
  // best alternatives. The person's own latest email supplies offered times.
  let schedulingBlocked = false;
  if (parsed.meeting && schedule) {
    const offeredBy = new Set(to.map((p) => String(p.email || '').toLowerCase()).filter(Boolean));
    const proposalText = (ctx.threads || []).filter((t) => offeredBy.has(String(t.from_email || '').toLowerCase())).map((t) => t.preview || '').join('\n');
    const pick = await schedule({ text, meeting: parsed.meeting, proposalText, durationMinutes: parsed.meeting.duration_minutes || 30 });
    if (pick && pick.result) {
      const r = pick.result;
      parsed.meeting.schedule = { kind: pick.spec.kind, status: r.status, reasons: r.reasons, alternatives: r.alternatives, conflicts: r.conflicts || [] };
      if (r.status === 'ok') {
        const mins = Math.round((Date.parse(r.slot.end + 'Z') - Date.parse(r.slot.start + 'Z')) / 60000);
        parsed.meeting.date = r.slot.start.slice(0, 10); parsed.meeting.start_time = r.slot.start.slice(11, 16); parsed.meeting.end_time = null;
        parsed.meeting.duration_minutes = mins; parsed.meeting.when_label = require('./tessa_slots').labelOf(r.slot.start);
      } else schedulingBlocked = true;
    }
  }
  if (calendarOnly && parsed.meeting.method === 'teams') {
    parsed.meeting.teams_link = teamsLinkFor(ctx.threads || [], to, parsed.to_hints);
  }

  // Who the email is ABOUT, so the draft names Grant correctly instead of
  // writing "the security company representative".
  const mentions = mentionResolved.flatMap((r) => r.people.map((p) => ({
    ...p, hint: r.hint, evidence: r.evidence || null, alternates: r.alternates || [],
  })));

  // The meeting-staging path handles a direct invite (and, only when Ed asks for
  // it, an intro email). So skip the old email draft here when this is a pure
  // invite OR an intro Ed requested — otherwise it produced a redundant second
  // intro with no dismiss (Ed 2026-09-10). A SUBSTANTIVE email alongside a
  // meeting (email_and_meeting without an intro request), and a group "do they
  // want to meet?", still draft.
  // A calendar-only entry is never an email (the time is already agreed).
  // HARD RULE (Ed 2026-10-06): a calendar-only entry drafts NO email, unless Ed
  // separately asked for one ("...and send her an email"). The time is agreed.
  const emailAsked = !schedulingBlocked && (asksForEmail(text) || (contextScheduling && asksForEmail(text + ' confirm')));
  // A calendar-only entry drafts an email exactly when Ed asked for one or said
  // "confirm" (Ed 2026-10-07: the email and the calendar entry are two separate
  // actions). An interview with attendees: the invitation is the communication,
  // so no separate email unless Ed asked for one.
  const interviewInvite = !!(parsed.meeting && parsed.meeting.interview && !calendarOnly && parsed.meeting.direct_invite && !emailAsked);
  const pureInvite = schedulingBlocked || (calendarOnly ? !emailAsked : (interviewInvite || !!(parsed.meeting && parsed.meeting.direct_invite
    && (parsed.action === 'meeting' || parsed.meeting.wants_intro))));
  let draft = null;
  if (to.length && !pureInvite) {
    const audience = toResolved.map((r) => (r.kind === 'group'
      ? `the ${r.community || ''} board (${r.people.length} people)`.trim()
      : r.people.map((p) => p.name).join(', '))).filter(Boolean).join('; ');
    const mentionLine = mentions.length
      ? '\n\nPeople this email is about (use their real names and companies): '
        + mentions.map((m) => `${m.name}${m.position ? ', ' + m.position : ''}`
          + `${m.email ? ' <' + m.email + '>' : ''}`).join('; ')
      : '';
    // When the email is ABOUT the AI team, hand her the roster.
    //
    // Ed 2026-08-21, asked for an introduction to the AI team, got: "Kat Reed
    // works with board members, helping them stay informed and engaged" — Kat is
    // the ACCOUNTING MANAGER — and an introduction to "Daniel Ibarra", who does
    // not exist. Claire, Emma, Annie, Miranda, Amanda, Reese and Paige were left
    // out entirely.
    //
    // She invented her own colleagues because nothing put the roster in front of
    // her. lib/team/roster.js is the source of truth for who works here and what
    // they do, and this is what actually shows it to her. Same shape as every
    // other bug today: the data existed and nothing read it.
    const aboutTheTeam = /\b(ai\s+team|the\s+team|each\s+of\s+you|who\s+(?:you|we)\s+are|introduce\s+(?:them|everyone|the\s+team))\b/i
      .test(`${parsed.instruction} ${String(text || '')}`);
    const teamBlock = aboutTheTeam ? `\n\n${teamFactsForPrompt()}` : '';

    // A recipient found in mail: tell the drafter who they are from that mail
    // (e.g. "New Message from Alishba Khan - Part-Time Community Operations
    // Assistant"), so the email is written to a candidate, not to a stranger.
    const foundInMail = toResolved.filter((r) => r.picked_by === 'mailbox_history' && r.evidence)
      .map((r) => `\n\nWho ${(r.people[0] && r.people[0].name) || r.hint} is, from Ed's mail: ${r.evidence} Use this to understand the relationship; do not quote it.`).join('');
    // A CONFIRMATION (Ed 2026-10-07): Tessa arranges it on Ed's behalf; Ed is the one
    // meeting / interviewing them, never Tessa. The calendar entry is Ed's own and
    // separate, so the email never promises an invitation or a Teams link.
    const m = parsed.meeting;
    const confirmBrief = (calendarOnly && m && m.confirm) ? '\n\nThis is a CONFIRMATION email from Tessa McCall, who is arranging this on Ed Gojara\'s behalf. Ed is the one '
      + (m.interview ? 'interviewing them' : 'meeting with them') + ', not Tessa. Confirm the '
      + (m.interview ? (m.method === 'phone' ? 'phone interview' : m.method === 'in_person' ? 'in-person interview' : 'interview') : (m.method === 'phone' ? 'phone call' : m.method === 'in_person' ? 'meeting' : 'appointment'))
      + ` with Ed on ${m.when_label || [m.date, m.start_time].filter(Boolean).join(' at ') || 'the agreed day and time'} (Central)`
      + (m.method === 'phone' ? '; Ed will call them at the number they gave' + (m.phones && m.phones.length ? ` (${m.phones[0]})` : '') : '')
      + (m.method === 'in_person' && m.address ? `; the address is ${m.address}` : '')
      + '. Do not mention a calendar invitation, a Teams or video link, or a meeting request: none is being sent. Ask them to reply if the time no longer works.'
      : '';
    const thought = `${parsed.instruction}\n\nThis email goes to: ${audience}.`
      + confirmBrief + foundInMail + mentionLine + teamBlock + contextBlock(ctx.threads);
    const d = await drafter({
      thought,
      recipientName: toResolved[0] && toResolved[0].kind === 'group'
        ? `the ${toResolved[0].community || ''} board`.trim()
        : (to[0] && to[0].name) || null,
      onEdsBehalf,
    });
    if (!d.degraded) draft = { subject: d.subject, body: d.body };
  }

  return {
    parsed, to, cc, mentions, questions, draft,
    resolved: { to: toResolved, cc: ccResolved, mentions: mentionResolved },
    context: ctx.threads,
    context_errors: ctx.errors,
    create_contacts: (() => {
      const list = [...(parsed.create_contacts || [])];
      for (const r of [...toResolved, ...ccResolved]) {
        if (r.save_contact && !list.some((c) => String(c.email || '').toLowerCase() === r.save_contact.email)) list.push({ ...r.save_contact, source: 'mailbox_history' });
      }
      return list;
    })(),
    meeting: parsed.meeting || null,
    wants_meeting: parsed.action === 'email_and_meeting' || parsed.action === 'meeting',
  };
}

// Write the BODY of a Teams meeting invitation, in Tessa's voice, on Ed's
// behalf. The parsed instruction is a description of what Ed wants — never the
// invitation itself — so putting it in the invite reads as meta-noise ("The
// assistant should include a message that..."). This drafts a real message.
// (Ed 2026-09-10.)
async function draftMeetingInvite({ title, message, attendeeNames = [] }) {
  const who = attendeeNames.map((n) => require('../email/salutation').personFirstNames(n)).filter(Boolean).join(' and ') || 'there';
  const purpose = [title, message].filter(Boolean).join(', ') || 'a quick discussion';
  const sys = `You are Tessa McCall, Ed Gojara's executive assistant at Bedrock Association Management. Write ONLY the body of a Microsoft Teams meeting invitation you are sending on Ed's behalf. The Teams join link is added by the calendar automatically, so do not write one.

Rules:
- 2 to 3 short sentences, warm and professional.
- Greet the attendee by first name.
- Say plainly what the meeting is about and that you are setting it up on Ed's behalf so they can meet with Ed.
- Use commas or periods, never em dashes or en dashes. Em dashes read as machine-written.
- No subject line, no "Dear", no sign-off or signature, no placeholders or brackets, and no meta-commentary about being an assistant or about "including a message".
Return only the body text.`;
  try {
    const c = await anthropic.messages.create({
      model: MODEL, max_tokens: 300, system: sys,
      messages: [{ role: 'user', content: `Attendee first name(s): ${who}\nWhat the meeting is about / what Ed wants it to convey: ${purpose}` }],
    });
    return stripEmDashes((c.content?.[0]?.text || '').trim()) || null;
  } catch (_) { return null; }
}

// A short introductory email Tessa sends to a NEW external guest BEFORE the
// calendar invite: introduces herself, says why Ed wants to connect, and that a
// Teams invite is coming (Ed 2026-09-10). Returns { subject, body }. The branded
// signature is added by the send path, so no sign-off here.
async function draftIntroEmail({ attendeeNames = [], title, message, whenLabel }) {
  const who = attendeeNames.map((n) => require('../email/salutation').personFirstNames(n)).filter(Boolean).join(' and ') || 'there';
  const purpose = [title, message].filter(Boolean).join(', ') || 'connect';
  const sys = `You are Tessa McCall, Ed Gojara's executive assistant at Bedrock Association Management. Write a brief introduction email to a new contact of Ed's. This goes out BEFORE the calendar invite.

Rules:
- 3 to 4 short sentences, warm and professional.
- Greet the recipient by first name.
- Introduce yourself as Ed's executive assistant.
- Say Ed would like to connect${' (' + purpose + ')'}, and that you will send a Microsoft Teams invite shortly${whenLabel ? ' for ' + whenLabel : ''}.
- Use commas or periods, never em dashes or en dashes. Em dashes read as machine-written.
- No sign-off or signature (added automatically), no placeholders or brackets, no meta-commentary.
Return ONLY JSON: {"subject":"<short subject>","body":"<the email body>"}`;
  try {
    const c = await anthropic.messages.create({
      model: MODEL, max_tokens: 400, system: sys,
      messages: [{ role: 'user', content: `Recipient first name(s): ${who}\nWhat Ed wants to discuss: ${purpose}` }],
    });
    const raw = (c.content?.[0]?.text || '').replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    const j = JSON.parse(raw);
    if (j && j.body) return { subject: stripEmDashes(String(j.subject || 'Introduction from Bedrock').trim()), body: stripEmDashes(String(j.body).trim()) };
  } catch (_) { /* fall through to template */ }
  const body = `Hi ${who},\n\nI'm Tessa, Ed Gojara's executive assistant at Bedrock. Ed would like to connect with you${purpose && purpose !== 'connect' ? ' to ' + purpose : ''}. I'll send you a Microsoft Teams invite shortly${whenLabel ? ' for ' + whenLabel : ''}.\n\nPlease let me know if any questions in the meantime.`;
  return { subject: 'Introduction from Bedrock', body };
}

// ---- questions (Ed 2026-11-28): Tessa answers Ed's questions with the AI team's shared answer engine ----
// A question (not an email to write or a meeting to stage) is answered as Tessa from the records she
// may read (the team's work, what is waiting for Ed) and by asking a teammate (ask_teammate), under
// Ed's owner principal. Nothing is drafted, sent or booked; her draft-for-Ed rule is unchanged.
const MEETING_WORDS = /\b(meeting|invite|calendar|schedule|reschedule|book|call with|teams)\b/i;
function isQuestionForTessa(text) {
  const t = String(text || '').trim();
  if (!t || asksForEmail(t) || MEETING_WORDS.test(t)) return false;
  return require('../amanda/request').screenIntent(t).intent === 'query';
}
async function answerForEd(text, { supabase, owner, client = anthropic, deps = {} }) {
  const P = require('../lookups/principal');
  const principal = P.ownerPrincipal(owner);
  const asker = { kind: 'owner', user_id: owner.user.id, name: owner.full_name || 'Ed', email: owner.email || null };
  const r = await require('../team/answer_engine').answer({ supabase, anthropic: client, persona: 'tessa', principal, question: text, asker, channel: 'app', deps });
  const held = (r.handoffs || []).some((h) => h.tracked && h.objective && h.objective.status !== 'resolved');
  const tracking = !r.resolved && !held ? await require('../team/ask_teammate').trackQuestion(supabase, { owner: 'tessa', accountable: 'tessa', question: text, asker, channel: 'app', findings: r.ok ? r : { ...r, answer: r.answer || 'not answered yet' }, dryRun: !!deps.dryRun }) : null;
  return { ...r, tracking };
}

module.exports = { isQuestionForTessa, answerForEd, runRequest, parseRequest, findContext, resolveOne, draftMeetingInvite, draftIntroEmail, mailboxCandidates, nameMatchesHint };
