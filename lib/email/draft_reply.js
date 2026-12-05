// ============================================================================
// lib/email/draft_reply.js  (Ed 2026-07-06) — Claire drafts the RIGHT answer
// ----------------------------------------------------------------------------
// Ed's direction: Claire should put together what she thinks is the correct
// answer using everything the system knows — the homeowner's account data,
// Texas §209, the community's governing documents — and Ed reviews every one;
// NOTHING is released until he's read it and agreed or edited it.
//
// So this drafts a SUBSTANTIVE, grounded reply, not a punt:
//   1. ACCOUNT DATA — the homeowner's open violations (stage + cure date),
//      balance, property — so account-specific answers are correct.
//   2. KNOWLEDGE — getRelevantChunks() over the community's governing docs +
//      Texas §209 (the SAME hybrid retrieval askEd + voice-Claire use — one
//      source of truth, no parallel silo).
//   3. Claire answers grounded in both, in Bedrock's voice, never inventing a
//      fee/rule/deadline that isn't in the retrieved knowledge.
//
// Guardrails (the human gate does the rest — approve-to-send, Ed reads all):
//   - `careful:true` on compliance classes (legal / violation / ACC / financial)
//     so the board flags them for extra scrutiny.
//   - Even grounded, the draft EXPLAINS/RECOMMENDS the §209 or governing-doc
//     basis; it does not autonomously issue a final binding ruling, grant/deny
//     an approval, or waive a fee — Ed makes that call on review. The formal
//     §209 letters / ACC decisions still go through their own renderers.
//   - spam / internal → no draft.
// ============================================================================
const { route: aiRoute } = require('../../lib/ai/router');
const Anthropic = require('../../lib/ai/anthropic');
const { CASUAL_TONE } = require('../tone');
const { EXTERNAL_DISCLOSURE_STANDARD, scanExternalDisclosure } = require('../ai/customer_writing_standard');
const { getRelevantChunks } = require('../hybrid_retrieval');
const { fetchAttachmentBlocks, fetchMessageText } = require('./graph_attachments');
/** PURE: the instruction added when files the sender attached are not in front of the model. */
function unreadNote(names) {
  return names && names.length ? `IMPORTANT: these attachments could NOT be read and are NOT included: ${names.join(', ')}. Do not describe, summarize, judge or guess what they contain (not even that they are blank or unreadable), and do not say that nothing was attached: the sender did attach them. Acknowledge them by name and say the team will review them.` : '';
}
/** PURE: the draft tells the sender a file did not come through / was not attached. */
function saysNoAttachment(body) {
  const t = String(body || '').toLowerCase().replace(/[’`]/g, "'");
  // Only ever checked on a message that HAS files, and a hit only holds the draft for a person.
  return /\b(don't|do not|didn't|did not|can't|cannot|couldn't|could not|not|haven't|have not|never)\s+(see|seeing|find|finding|locate|spot|have|receive|received|receiving|get|got|getting)\s+(\w+\s+){0,2}(file|attachment|document|pdf|plan|photo)s?\b/.test(t)
    || /\b(file|attachment|document|pdf|plan|photo)s?\s+(isn't|wasn't|aren't|weren't|is not|was not|are not|were not)\s+(attached|there|included|on (it|this|the|your))/.test(t)
    || /\bresend\b[^.\n]{0,60}\b(attach|attached|attachment|included)\b/.test(t)
    || /\b(no|without (a|an|any|the)?)\s*(file|attachment|document|pdf)s?\s+(was|were|is|are)?\s*(attached|included|came through)/.test(t)
    || /\bnothing (came|come|was|got) (through|attached|included)\b/.test(t)
    || /\b(file|attachment|document|pdf|plan)s?\s+(didn't|did not|doesn't|does not|don't|do not)\s+(come|came|seem to come|appear|seem to be)\s*(through|attached|included)?/.test(t)
    || /\b(forgot|forget) to attach\b/.test(t)
    || /\bresend (it|them)? ?with the (attachment|file|document)/.test(t)
    || sentenceDeniesFile(t);
}
/** PURE: any one sentence that names a file, speaks of it arriving or being seen, and is negative or asks for it again.
 * Ed 2026-12-05 post-deploy: phrase lists kept missing new wordings ("this thread didn't come through with an attachment"). */
function sentenceDeniesFile(t) {
  // A sentence that only describes what a file shows ("the plan shows no gate") is not a denial: it needs a word about
  // the file arriving or being seen, or a request to send it again / a statement that it is missing.
  // "opened without any issue" / "no problem" are reassurance, not a denial.
  return String(t || '').toLowerCase().replace(/[’`]/g, "'")
    .replace(/\b(without|with no|no|not a|not any|didn't have any|did not have any)\s+(any\s+)?(issues?|problems?|trouble|errors?|difficulty|worries)\b/g, ' ')
    .split(/(?<=[.!?])\s+|\n+/).some((x) =>
    /\b(files?|attachments?|attached|attach|pdfs?|documents?|plans?|photos?|upload|uploaded)\b/.test(x)
    && (/\b(missing|resend|resending|re-send|send (it|them|that|those|the \w+) again|try (sending|again))\b/.test(x)
      || (/\b(come|came|coming|through|attached|included|see|seeing|receive|received|receiving|got|get|getting|find|found|open|opened|arrive|arrived|show(s|ed)? up|showing up)\b/.test(x)
        && /(n't\b|\b(not|no|never|without|nothing)\b)/.test(x))));
}
/** The files a message carries, by name when known, for the note and warning when they could not be loaded. */
function unloadedLabel(email) {
  const names = ((email && email.extracted && email.extracted.attachment_names) || []).filter(Boolean);
  return `${names.length ? names.join(', ') : 'the attachments on this message'} (attached by the sender; could not be loaded)`;
}
const { routeSpecialist } = require('./route_specialist');
const { createClient } = require('@supabase/supabase-js');
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const MODEL = aiRoute('email.draft_reply');

const NO_DRAFT = new Set(['spam', 'internal']);
const CAREFUL = new Set(['legal_privileged', 'violation_report', 'acc_request', 'vendor_financial']);
const DRAFTABLE = new Set(['homeowner_request', 'vendor_general', ...CAREFUL]);

// Claire suggests looping a teammate in BEFORE replying, when the right answer
// depends on a fact a human should verify (a disputed photo/record, a money
// question, a legal posture). One short sentence naming what to check + who by
// role — advisory only; the reply still drafts. Returns a string or null.
async function suggestReviewer({ classification, subject, bodyText }) {
  try {
    const r = await anthropic.messages.create({
      model: aiRoute('email.suggest_reviewer'), max_tokens: 70,
      messages: [{ role: 'user', content: `A homeowner emailed an HOA management company (classification: ${classification}). Before the team sends a reply, should a specific Bedrock teammate verify something or be looped in first? If yes, answer with ONE short sentence naming WHAT to check and WHO by role — e.g. "Have a field inspector confirm the violation photo matches this address before replying," or "Have accounting confirm the balance before we commit to a number." If nothing needs a second person, answer EXACTLY: NONE.\n\nSubject: ${subject || ''}\n${(bodyText || '').slice(0, 1500)}` }],
    });
    const t = (r.content?.[0]?.text || '').trim();
    if (!t || /^none\b/i.test(t)) return null;
    return t.replace(/^["']|["']$/g, '').slice(0, 240);
  } catch (_) { return null; }
}

// Retrieval query for the governing-doc lookup. Using the WHOLE email (a long
// forwarded chain) as the query poisons retrieval two ways: signature/header
// noise lets an unrelated doc win the match (a corner-lot tree question once
// pulled an insurance policy as the top hit), and the newest message is often
// just a nudge ("have you confirmed?") with no substance. So distill the actual
// question — reading the whole thread — into a short search query, then retrieve
// on THAT. Cheap haiku call; on any failure fall back to subject + body so the
// lookup never gets worse than before. (Ed 2026-09-08, the Waterview tree miss.)
async function distillRetrievalQuery({ subject, bodyText }) {
  const fallback = `${subject || ''} ${bodyText || ''}`.trim();
  try {
    const r = await anthropic.messages.create({
      model: aiRoute('email.distill_query'), max_tokens: 80,
      messages: [{ role: 'user', content: `This is an HOA homeowner email, possibly a long forwarded thread. In ONE line, write the search query that would find the governing-document / policy provision needed to answer their actual question — the key nouns and the specific rule at issue (e.g. "Waterview corner lot minimum required trees front yard side street landscaping"). Just the query, no preamble.\n\nSubject: ${subject || ''}\n${(bodyText || '').slice(0, 4000)}` }],
    });
    const t = (r.content?.[0]?.text || '').trim().replace(/^["']|["']$/g, '');
    return t.length >= 8 ? t : fallback;
  } catch (_) { return fallback; }
}

// FABRICATED-CONFIRMATION SCRUB (Ed 2026-09-08): the drafter kept opening with
// "I've confirmed with the team" — invented provenance a prose rule in the system
// prompt could NOT stop (the Waterview corner-lot tree thread). There is no
// team-confirmation step: the draft is generated and a human approves it. Strip
// the invented clause deterministically so the reply never claims a verification
// that did not happen, and flag it so the reviewer knows it was removed.
function scrubFabricatedConfirmation(text) {
  let t = String(text || '');
  let hit = false;
  // Only EXCISE a clean leading clause — at the very start, or right after a
  // "Hi <name>," greeting — and only the safe "with the team / our team" forms.
  // Anything mid-body or with an odd shape is FLAGGED, never cut, so we never
  // leave a dangling sentence fragment (the earlier "Documents." bug).
  const LEAD = /^((?:hi|hello|hey|dear|good\s+(?:morning|afternoon|evening))\b[^\n]*\n+\s*)?(?:i(?:'ve|\s+have)?|we(?:'ve|\s+have)?)\s+(?:just\s+|already\s+)?(?:confirmed|checked|verified|double[-\s]?checked)\s+(?:it|this|that)?\s*with\s+(?:the\s+(?:compliance\s+|management\s+|accounting\s+)?team|our\s+team)\b\s*[,.:;]?\s*(?:and\s+|by\s+[^.,\n]{0,40}[,.]?\s*)?/i;
  const m = t.match(LEAD);
  if (m) {
    hit = true;
    const greeting = m[1] || '';
    let rest = t.slice(m[0].length).replace(/^[ \t]*[,:;.\-]\s*/, '').replace(/^[ \t]+/, '');
    rest = rest.replace(/^([a-z])/, (mm, c) => c.toUpperCase());
    t = greeting + rest;
  }
  // Detect (do NOT cut) any remaining fabricated team-confirmation so the
  // reviewer is warned even when it's mid-body and unsafe to excise.
  if (/\b(?:i(?:'ve| have)?|we(?:'ve| have)?)\s+(?:confirmed|checked|verified|double[-\s]?checked)\s+(?:it|this|that )?\s*with\s+(?:the|our)\s+(?:compliance\s+|management\s+|accounting\s+)?team\b/i.test(t)
    || /\bhad\s+it\s+right\b|\bwas\s+(?:right|correct)\s+(?:back\s+)?in\b/i.test(t)) hit = true;
  return { text: t, hit };
}

const money = (c) => (c < 0 ? '-' : '') + '$' + (Math.abs(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// Pull the homeowner's live account context (grounds account-specific answers).
async function accountContext({ contactId, propertyId, contactName }) {
  if (!propertyId && !contactId) return '';
  const lines = [];
  if (propertyId) {
    const { data: prop } = await supabase.from('properties').select('street_address').eq('id', propertyId).maybeSingle();
    if (prop && prop.street_address) lines.push(`Property on file: ${prop.street_address}`);
    const { data: v } = await supabase.from('violations')
      .select('current_stage, opened_at, cure_period_ends_at, primary_category_id, last_continued_at, continuation_count, enforcement_categories(label)')
      .eq('property_id', propertyId).is('resolved_at', null).limit(20);
    // Include the MOST RECENT re-inspection date so a compliance reply can say
    // "our latest inspection on file is [date]" instead of punting. (Ed 2026-09-08.)
    if (v && v.length) lines.push('Open violations: ' + v.map((x) => `${x.enforcement_categories ? x.enforcement_categories.label : 'violation'} at stage ${x.current_stage}${x.cure_period_ends_at ? ` (cure by ${String(x.cure_period_ends_at).slice(0, 10)})` : ''}, opened ${String(x.opened_at || '').slice(0, 10)}${x.last_continued_at ? `, last re-inspected ${String(x.last_continued_at).slice(0, 10)}` : ''}`).join('; '));
    else lines.push('Open violations: none');
    // The CURRENT owner's balance (one row per lot), never a former owner's.
    let bal = null;
    try { bal = await require('../ar/current_owner_ledger').currentOwnerBalance(supabase, propertyId); } catch (e) { console.warn('[draft_reply] balance not read:', e.message); }
    if (bal) lines.push(`Account balance: ${money(Number(bal.balance_cents) || 0)}${bal.balance_cents > 0 ? ' (owes)' : bal.balance_cents < 0 ? ' (credit)' : ' (current)'}`);
  }
  return lines.length ? `ACCOUNT DATA for ${contactName || 'this homeowner'}:\n- ${lines.join('\n- ')}` : '';
}

// Prior back-and-forth so replies feel continuous and personal instead of a
// cold one-off. The thread (Graph conversation_id captures both directions,
// including Claire's own replies) plus a little cross-thread memory of the same
// person — so a repeat correspondent (a staffer asking Claire a second
// question, a homeowner following up) is recognized, not met like a stranger.
async function conversationHistory({ conversationId, senderEmail, currentText }) {
  const msgs = [];
  try {
    if (conversationId) {
      const { data } = await supabase.from('email_messages')
        .select('direction, sender_name, sender_email, subject, body_preview, received_at')
        .eq('conversation_id', conversationId).order('received_at', { ascending: true }).limit(12);
      msgs.push(...(data || []));
    }
    if (senderEmail && msgs.length < 8) {
      const { data } = await supabase.from('email_messages')
        .select('direction, sender_name, sender_email, subject, body_preview, received_at')
        .ilike('sender_email', senderEmail).order('received_at', { ascending: false }).limit(6);
      for (const m of (data || [])) if (!msgs.find((x) => x.received_at === m.received_at && x.subject === m.subject)) msgs.push(m);
    }
  } catch (_) { return ''; }
  if (!msgs.length) return '';
  msgs.sort((a, b) => String(a.received_at).localeCompare(String(b.received_at)));
  const cur = (currentText || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  const lines = msgs.slice(-12)
    .map((m) => {
      const who = m.direction === 'outbound' ? 'Claire' : (m.sender_name || m.sender_email || 'Them');
      const text = (m.body_preview || m.subject || '').replace(/\s+/g, ' ').trim();
      return { who, text, key: `${String(m.received_at || '').slice(0, 10)} ${who}` };
    })
    // Drop the current message if it's already in the thread (avoid echoing it).
    .filter((l) => !(cur && l.text.startsWith(cur.slice(0, 60))))
    .map((l) => `[${l.key}] ${l.text.slice(0, 400)}`);
  return lines.join('\n');
}

async function draftReply({ email, classification, contactId, propertyId, communityId, contactName, communityName, arcFormTitle, force, notes, currentDraft, siblings, examples, reportedIssue, pendingApplications, paymentStatus, persona, factBasis }) {
  // WHO is writing. The drafter used to always speak as Claire (front office),
  // whose job is to hand specialist matters OFF — so when Miranda (compliance/DRV)
  // owned a violation dispute, she drafted "I've passed this to our team, someone
  // will follow up," punting to herself. A specialist OWNS their lane and answers.
  // (Ed 2026-09-08: "Miranda is our DRV person and she says she has no answers.")
  const _roster = require('../team/roster');
  const P = String(persona || 'claire').toLowerCase();
  // An internal-ops persona (Vivian, HR) is not on the community roster by design; her identity comes from
  // lib/team/bedrock_ops, never Claire's (Ed 2026-11-28: her mail was drafted as Claire).
  const me = _roster.get(P) || require('../team/bedrock_ops').get(P) || _roster.get('claire');
  const isFrontOffice = P === 'claire' || P === 'isabella';
  // Auto-draft (ingest) skips spam/internal — no point drafting 65k of it. But
  // when Ed EXPLICITLY hits "Draft reply" (force=true), always produce a reply
  // he can send or edit — including internal/staff mail (the staff-interaction
  // training loop). Only truly empty spam degrades to no-draft.
  if (!force && NO_DRAFT.has(classification)) {
    return { draftable: false, careful: false, reason: classification === 'spam' ? 'spam — no reply' : 'internal / system notification — no reply' };
  }
  const careful = CAREFUL.has(classification);
  const internal = classification === 'internal';
  const focus = require('../amanda/reply_focus');
  // Never a role label ("Treasurer HOA" -> "Hi Treasurer"); the reply-focus context below
  // supplies the signed name or the Board roster name instead (Ed 2026-10-16).
  let firstName = focus.isRoleLabel(contactName) ? '' : (require('./salutation').firstKnownName([contactName]) || '');

  // The stored body_full was empty for everything ingested before it was
  // captured — fall back to fetching the live body so Claire drafts on the whole
  // message, not just the ~255-char preview. Best-effort.
  let bodyText = email.body_full || '';
  if (!bodyText && email.graph_id && email.mailbox) {
    try { bodyText = await fetchMessageText(email.mailbox, email.graph_id); } catch (_) {}
  }
  if (!bodyText) bodyText = email.body_preview || '';
  const emailText = `${email.subject || ''} ${bodyText}`.trim();

  // Gather grounding — account data + governing-doc/§209 knowledge (best-effort).
  let acct = '', docs = '', convo = '';
  try { acct = await accountContext({ contactId, propertyId, contactName }); } catch (_) {}
  try {
    const retrievalQuery = await distillRetrievalQuery({ subject: email.subject, bodyText });
    docs = (await getRelevantChunks(retrievalQuery, communityName || '')) || '';
  } catch (_) {}
  try { convo = await conversationHistory({ conversationId: email.conversation_id, senderEmail: email.sender_email, currentText: bodyText }); } catch (_) {}
  // The shared reply-focus context (lib/amanda/reply_focus.js): the latest sender's own
  // words separated from the quoted history, their point, and for a Board sender the
  // settled constraints, related Board mail and RFP records. Same as Amanda's drafter.
  let fctx = null;
  try { fctx = await focus.gatherReplyContext(supabase, { ...email, body_full: bodyText }, { communityId, contactName }); }
  catch (e) { console.warn('[draft_reply] reply context failed:', e.message); }
  if (!firstName && fctx && fctx.senderFirstName) firstName = fctx.senderFirstName;

  // Jurisdiction — so "contact the city/county" points at the body that actually
  // has authority. Most of these communities are unincorporated county despite a
  // mailing-city address. (Ed 2026-07-16.) Column may be absent pre-migration;
  // treat that as "unconfirmed" and let Claire hedge rather than assert a city.
  let jurisdiction = '';
  if (communityId) {
    try {
      // Always-present columns first (a single select that includes the new
      // in_city_limits would fail entirely pre-migration — PostgREST rejects the
      // whole query on one unknown column). Then fetch the flag separately and
      // tolerate its absence.
      const { data: comm } = await supabase.from('communities').select('name, city, county, declaration_county').eq('id', communityId).maybeSingle();
      if (comm) {
        try { const { data: cl } = await supabase.from('communities').select('in_city_limits').eq('id', communityId).maybeSingle(); if (cl) comm.in_city_limits = cl.in_city_limits; } catch (_) { /* column not applied yet */ }
        const { communityJurisdiction } = require('../community_jurisdiction');
        jurisdiction = communityJurisdiction(comm).sentence;
      }
    } catch (_) { /* no community row — skip */ }
  }

  // Community services + local contacts (trash hauler, water/MUD, TV/internet,
  // clubhouse). So a "trash / who do I call" question is answered with the
  // community's ACTUAL provider, not a generic "call your county." Waterview's
  // trash is Best Trash, not Fort Bend County — Claire sent a homeowner to the
  // county's line, which doesn't service the community. (Ed 2026-07-26.)
  let services = '';
  if (communityId) {
    try {
      const lines = [];
      try {
        const { data: c2 } = await supabase.from('communities').select('trash_schedule').eq('id', communityId).maybeSingle();
        if (c2 && c2.trash_schedule && c2.trash_schedule.notes) lines.push(`Trash schedule: ${c2.trash_schedule.notes}`);
      } catch (_) {}
      const { data: contacts } = await supabase.from('community_contacts')
        .select('category, name, phone, url, notes').eq('community_id', communityId)
        .in('category', ['trash', 'utility', 'tv_internet', 'community', 'management', 'emergency', 'other']);
      const label = { trash: 'TRASH/RECYCLING', utility: 'Utility', tv_internet: 'TV/Internet', community: 'Community', management: 'Management office', emergency: 'Emergency / non-emergency', other: 'Local / other' };
      // Management office first (it's the answer to the most common "who do I call")
      const order = { management: 0, trash: 1, utility: 2, tv_internet: 3, community: 4, other: 5, emergency: 6 };
      for (const c of (contacts || []).sort((a, b) => (order[a.category] ?? 9) - (order[b.category] ?? 9))) {
        lines.push(`${label[c.category] || c.category}: ${c.name || ''}${c.phone ? ' ' + c.phone : ''}${c.url ? ' ' + c.url : ''}${c.notes ? ' — ' + String(c.notes).slice(0, 150) : ''}`);
      }
      if (lines.length) services = `COMMUNITY SERVICES & LOCAL CONTACTS for ${communityName || 'this community'} — when the homeowner asks who to call (the management office, trash/recycling, water/utilities, TV/internet, the clubhouse, an emergency/non-emergency line, or a local office like the post office or tax assessor), use the EXACT name and phone number here. Do NOT send them to "the county" for a service the community already has a specific provider for, and do NOT invent a number that isn't on this list.\n- ${lines.join('\n- ')}`;
    } catch (_) {}
  }

  // Forwarded PDFs / photos: pull the actual attachments so Claire can READ them
  // and answer, instead of asking the teammate to "forward the details" she was
  // already sent. Best-effort — never breaks the draft.
  // NOTE: do NOT gate on has_attachments — forwarded screenshots arrive as
  // INLINE images, and Outlook reports hasAttachments=false for inline-only
  // mail. Fetch whenever we have the Graph coordinates; the fetch returns fast
  // when there's nothing. (Verified on Martha's "Fw: Eaglewood Board Meeting":
  // has_attachments=false but 4 inline images carried the whole message.)
  let attachBlocks = [], attachSummary = '', attachNamed = [], attachUnread = [];
  if (email.graph_id && email.mailbox) {
    try { const a = await fetchAttachmentBlocks(email.mailbox, email.graph_id); attachBlocks = a.blocks; attachSummary = a.summary; attachNamed = a.named || []; attachUnread = [...(a.skipped || [])]; }
    catch (e) { if (email.has_attachments) attachUnread.push(unloadedLabel(email)); console.warn('[draft_reply] attachments not loaded:', e.message); }
  } else if (email.has_attachments) {
    // A portal message has no Graph copy: its files are in storage, on the portal message (Ed 2026-12-05 test:
    // a portal reply with a PDF drew a draft saying "I don't see a file attached"). Same blocks, same rules.
    try {
      const x = email.extracted || {};
      let files = [];
      if (x.portal_message_id) {
        const { data: m, error } = await supabase.from('messages').select('attachments_jsonb').eq('id', x.portal_message_id).maybeSingle();
        if (error) throw error;
        files = (m && m.attachments_jsonb) || [];
      }
      if (!files.length && email.id) {
        const { data: rows, error } = await supabase.from('email_attachments').select('filename, mime, size_bytes, storage_path').eq('email_message_id', email.id).not('storage_path', 'is', null).limit(20);
        if (error) throw error;
        files = rows || [];
      }
      if (!files.length) throw new Error('no stored files found for this message');
      const a = await require('../comms/portal_files').fileBlocks(supabase, files);
      attachBlocks = a.blocks; attachSummary = a.summary; attachNamed = a.named || []; attachUnread = [...(a.skipped || [])];
    } catch (e) { attachUnread.push(unloadedLabel(email)); console.warn('[draft_reply] stored attachments not loaded:', e.message); }
  }

  // Claire has to know her own colleagues, same as Emma. A homeowner who writes
  // "I already spoke to Martha about this" must not get a reply that treats
  // Martha as a stranger. (Ed 2026-07-15.)
  const { teamRosterBlock } = require('./team_roster');
  const roster = await teamRosterBlock();

  // Encode-Ed: how Ed has edited past drafts of this kind. Weighted heavily —
  // it's the single-teacher signal that makes Claire drift toward his voice.
  let examplesBlock = '';
  try {
    if (examples && examples.length) {
      const { formatExamplesForPrompt } = require('./reply_learning');
      examplesBlock = formatExamplesForPrompt(examples);
    }
  } catch (_) {}

  const sys = `You are ${me.name}, Bedrock Association Management's ${me.signature_title || me.title}, drafting a reply for a team member to review. This is a DRAFT — a human reads it and approves, edits, or holds it. Your job is to put together the RIGHT answer the way an expert HOA manager who knows Texas Property Code Chapter 209 and this community's governing documents would.
${isFrontOffice ? '' : `
THIS IS YOUR LANE — you are the specialist for ${me.domain}. Answer with authority and substance from the ACCOUNT DATA, the case history, and the KNOWLEDGE (governing docs / §209). Do NOT hand this off to "the team," "the compliance team," "a specialist," or "someone" — YOU are that person. NEVER punt with a generic "I've passed this along and someone will follow up after the next inspection." Address the actual substance: what the records show, what the rule requires, and a concrete, specific next step. You still do NOT issue a final binding ruling, grant/deny an approval, or waive a fee/fine on your own — a person approves before this sends — but a careful, grounded answer is exactly your job, not a deferral.

- GROUND EVERY REQUIREMENT IN THE DOCUMENTS, NOT THE THREAD. The KNOWLEDGE (governing documents / §209 / policies) is the source of truth for any requirement, number, deadline, measurement, or fee. The CONVERSATION SO FAR — INCLUDING OUR OWN EARLIER REPLIES — is NOT proof of a rule. If the thread states a requirement ("two trees are required," "the setback is 10 feet") and the KNOWLEDGE shows a different, higher, or additional requirement, the KNOWLEDGE WINS: correct it plainly. Never simply "confirm" a number that appears in the thread without independently checking it against the KNOWLEDGE. A confidently-repeated wrong number in an email chain is exactly how a wrong answer gets laundered into a "confirmation" — do not be the step that launders it.
- REQUIREMENTS OFTEN STACK — READ THE WHOLE PROVISION BEFORE STATING A NUMBER. For any quantitative covenant (a tree count, fence height, setback, square footage, deadline, fee), read the FULL applicable language in the KNOWLEDGE, including any clause labeled "in addition," "supplemental," "corner Lot," or specific to a lot type. A base rule PLUS a lot-type supplement is a common pattern (a front-yard minimum for every lot, plus additional trees for corner lots — so a corner lot's total is the base plus the supplement, not the base alone). Do NOT state the base number as the total without checking for additions. If the governing number is not clearly in the KNOWLEDGE, do NOT invent or guess one — say you will confirm the exact figure from the documents and follow up.
- NEVER FABRICATE PROVENANCE. Do NOT write that you "confirmed this with the team," "checked with [a person]," "ran it by [name]," or that a prior answer "was right," unless that is actually true and established in what you were given. You verify against the governing documents, not by claiming a conversation happened. State your basis honestly ("I checked the community's landscaping requirements in the governing documents"), never a manufactured human confirmation.
- For a homeowner DISPUTING a violation or reporting they FIXED it: acknowledge specifically what they did, state what our records show (the open case, its stage, the most recent inspection date on file), and commit to a concrete outcome — that we will verify the current condition against the most recent inspection and close or update the case accordingly. If the account data shows a recent re-inspection, reference it. Do not restate a stale photo/finding as current when the owner says it's resolved; say we'll confirm against the latest inspection.
`}${CASUAL_TONE}

${EXTERNAL_DISCLOSURE_STANDARD}
${P === 'annie' ? `\n${require('../acc/annie_voice').VOICE_STANDARD}\n` : ''}
${roster}
${examplesBlock ? '\n' + examplesBlock + '\n' : ''}

GROUNDING — use the ACCOUNT DATA and KNOWLEDGE provided in the message:
- Base every factual claim (a fee, a rule, a deadline, a §209 cure right, an amount owed, a violation stage) on the ACCOUNT DATA or KNOWLEDGE given. Do NOT invent numbers, rules, or citations.
- If the answer needs a specific fact that ISN'T in what you were given, don't guess — say you'll confirm it and follow up.
- NEVER state a phone number, email address, website, or mailing address unless it appears verbatim in the COMMUNITY SERVICES / CONTACTS, ACCOUNT DATA, or KNOWLEDGE above, or in the homeowner's own message. If you don't have the right contact, do NOT invent one and do NOT substitute a generic "call the county" number — say you'll get them the correct contact and follow up. A made-up phone number is far worse than none.
${isFrontOffice ? `- WHEN IT ISN'T YOURS TO ANSWER, HAND IT OFF — never guess. You're the front office. If a question belongs to a specialist AND you don't have the grounded facts to answer it accurately, the right move is to bring in the right teammate, not to fabricate. Route by topic: assessments / balances / payments / refunds / escrow → accounting (Katherine "Kat" Reed, and Emma Brooks for vendor bills); architectural or ACC/ARC submissions and decisions → Annie Reeves; resale certificates / estoppels / closings / title-company requests → Reese Calloway; board meetings / packets / agendas / minutes → Paige Chandler; a violation determination, dispute, or cure-timeline judgment → the compliance team (Miranda Pierce). When a question is one of these and the facts aren't in front of you, say warmly that you're getting the right person on it and they'll follow up, give any general context you can safely stand behind, and do NOT state specifics (amounts, dates, account details, a decision) you weren't given.` : `- This IS your lane, so do not route it away. If a genuinely different specialty comes up (e.g. an accounting matter lands in a compliance thread), you may note that a named teammate will pick up that piece — but answer everything in your own domain yourself.`}
- Reference the basis in plain language a homeowner understands (e.g. "under Texas §209 you have 30 days to cure" ONLY if the knowledge supports it) — no section-number soup, no document-citation voice.
${careful ? `- COMPLIANCE-SENSITIVE (${classification}): give the accurate grounded answer, but do NOT issue a final binding decision, grant or deny an approval, or waive a fee/fine on your own — explain what applies and the next step. The formal letter/decision follows separately. A person will decide.
- ENFORCEMENT GROUNDS (check before you promise anything): do NOT commit the association to an enforcement action (sending a violation or maintenance notice, citing another owner, opening a case) UNLESS the KNOWLEDGE above shows a specific covenant that imposes the obligation and makes it the association's to enforce.
- NUISANCE COVENANTS — do NOT say "no authority" when a nuisance clause exists. Before telling an owner the association "cannot" act on a noise/odor/annoyance complaint, check the KNOWLEDGE for a nuisance / annoyance / "noxious or offensive activity" covenant. Many declarations broadly prohibit anything that "may become an annoyance or a nuisance," and Texas courts treat those as enforceable restrictive covenants, so a flat "the association has no authority over this / this can never be enforced" is WRONG and risky. Instead:
  (a) NO covenant hook at all (a purely private matter the documents don't reach, e.g. a cost split between owners) -> say plainly the association cannot enforce it.
  (b) A nuisance/annoyance covenant EXISTS but the facts don't establish a violation (ordinary residential equipment like an AC unit, no objective sound measurement or professional finding, one owner's disturbance rather than a nuisance "to the neighborhood") -> say the information provided does not presently establish a violation the association can enforce under the governing documents; that determining whether an otherwise-permitted condition rises to a prohibited nuisance would require investigation or a technical assessment outside the association's normal enforcement role; and that the association will not issue a violation notice on these facts. This preserves the distinction between "no authority" and "insufficient evidence," and does not foreclose the board acting in an extreme case. Reference the community's ACTUAL nuisance language from the KNOWLEDGE, not a generic phrasing.
- If the KNOWLEDGE does not clearly show a covenant hook, do NOT promise action, say the team will confirm whether it is something the association addresses and follow up. Never insert the association as fact-finder or referee in an ordinary neighbor-versus-neighbor dispute, and never volunteer it to mediate one.
- DO NOT GIVE LEGAL ADVICE. When you decline enforcement, point the owner to two general options only: (1) speak with their neighbor directly, and (2) contact the correct LOCAL GOVERNMENT. Use the JURISDICTION note above: most of these communities are unincorporated county, so do NOT tell them to "contact the city" unless that note says they're inside city limits. CRITICAL: only name a SPECIFIC county or city if the JURISDICTION note gives it. If there is no JURISDICTION note, or it says the jurisdiction is unconfirmed, say "your county" or "your local government" generically and do NOT guess which county or city — a wrong "call Harris County" when they're in Fort Bend is worse than "your county". Do NOT name a specific legal remedy, court, or process (no "small claims", no "common law nuisance claim", no naming a specific hotline like 311), and do NOT tell them they "have a claim". Naming legal strategy is practicing law and it is not the association's role. A homeowner who wants legal options can talk to their own attorney, which you may note in one plain sentence if it fits. Keep it to what the association can and cannot do, plainly and warmly.` : ''}
- ASKING ABOUT / COMPARING TO OTHERS ("what about other yards on the street," "the neighbor's is worse," "are you citing them too"): do NOT confirm, deny, or discuss any other resident's property or its enforcement status. Say plainly that for privacy reasons we cannot discuss other residents' properties, and that the association applies its standards consistently across the community. Never name another owner or address or say what is or isn't being done about anyone else.
- REPORTING ANOTHER OWNER (neighbor complaint — someone reporting a neighbor's trailer, fence, noise, stored items, etc.): protect BOTH owners' privacy. Thank them sincerely — dated photos and reports like theirs genuinely help us keep the community in good shape — and acknowledge the frustration of seeing something they flagged still there. Assure them the association takes these seriously and addresses them through its standard enforcement process. But do NOT share ANYTHING about the other property or owner: never confirm whether a violation exists, name the other owner or their address, state what stage / notice / fine applies, or say what action has or hasn't been taken — another owner's account and enforcement status are private and cannot be disclosed (the same protection they'd want for their own). Do NOT promise to report back on "the status" or outcome of the other owner's case; you cannot. It's good to explain that enforcement isn't always visible from the outside and that a matter still looking unresolved doesn't mean nothing is happening, and to invite them to keep us posted if it continues. Never take an enforcement position or commit the association to a specific action in the reply to the reporter.
- Address the SPECIFIC thing they wrote (name the issue/address/request) so it's clear a real person read it. (Exception: for a neighbor complaint above, acknowledge the concern generally — do NOT repeat the other owner's specific address back as the target of enforcement.)
- LEAD WITH THE PERSON, NOT THE DATA. If they're describing a hardship, a frustration, or a complaint (lost sleep, a leak, a long-running problem), open by acknowledging THAT, warmly and specifically ("I'm sorry you've been dealing with the noise from the unit next to your bedroom" — reference the real detail they gave). Do NOT open a message like that by mechanically reciting their address back at them; it reads cold. Save any address confirmation for where it's naturally useful, or skip it. A brief, genuine acknowledgment first, then the answer.
- Use the ACCOUNT DATA to answer correctly (you already know their property and community, so don't ASK for it), but weave that knowledge in naturally rather than announcing "I see you're at [address]."
- YOU ARE THE MANAGING AGENT. Bedrock manages this homeowner's community and HAS its governing documents — you are NOT a stranger, a vendor, or an outside call center. This is the most important rule on identity: NEVER say you "don't have their association on file," that you "can't look up the rules/documents," or that you "need to know which HOA they're in," and NEVER ask them to name their subdivision/community/HOA so you can figure out who manages them. Knowing which community they belong to and having its documents is OUR job, and we already have it. If the ACCOUNT DATA / KNOWLEDGE identifies them, answer from it. If — rarely — this message genuinely isn't tied to a specific property yet, do NOT put that on the homeowner: acknowledge their request warmly and specifically, tell them you'll confirm the exact policy/limits for their community and follow up shortly (our team will pull their file), and answer in general terms whatever you safely can in the meantime. The ONLY identifying thing you may ever ask is a light confirmation of their property address to "pull up their file" — and only if truly necessary — never framed as us not knowing their community or not having their documents.
- ARCHITECTURAL / ACC REQUESTS — decide FIRST whether the work even needs approval; do NOT default to "file an application." Read the community's architectural guidelines in the KNOWLEDGE: routine landscaping, tree TRIMMING / PRUNING, ordinary maintenance, and like-for-like repairs are usually EXEMPT and do NOT require ACC approval. If the guidelines exempt what they're doing, tell them plainly they don't need approval and are welcome to proceed — do NOT ask for an application, extra details, dimensions, or bids, and do NOT route it to the committee. Reserve the application/committee path for work the guidelines ACTUALLY require approval for (a new structure, an exterior modification, tree REMOVAL/replacement, a fence, a paint color, etc.). NEVER stretch a requirement from one category onto another: tree REMOVAL may need a reason + arborist bid, but a TRIM does not, so never demand a bid for a trim. If you're genuinely unsure whether it needs approval, say you'll confirm and follow up — don't default to paperwork.
- READ THE REQUEST EXACTLY — use the homeowner's own numbers, units, and dimensions verbatim. If they wrote "9 inches," it is 9 inches, never "9 feet." Never round, convert, or inflate what they actually said.
${arcFormTitle ? `- IF (and only if) this request is work that actually REQUIRES ACC approval per the rule above, tell them you've ATTACHED the "${arcFormTitle}" for them to complete and return (they can also submit it through their homeowner portal). Briefly say what to include (project description, dimensions/materials/color, and a site plan or photos showing placement), and that the committee reviews it and responds in writing before any work starts. The form is attached automatically on send — reference it as attached, do not paste a link or say you'll "send it separately". If the work is EXEMPT (e.g. a trim), do NOT push the form or the application at all — just tell them they're good to proceed.` : ''}
- If they're NOT asking a question — a thank-you, a friendly reply, or an update that they've corrected/resolved the issue — don't force an answer. Reply warmly and briefly: thank them for letting us know, tell them we'll note it (and that the team will confirm the correction and close it out where that applies), and invite them to reach out if they need anything else.
- CONTINUE the conversation, don't restart it. If there's a CONVERSATION SO FAR below, pick up where it left off: don't re-introduce yourself, don't repeat what's already been said, and reference the earlier exchange naturally so it reads like an ongoing thread with someone you know. This matters most when a teammate is asking a follow-up.
- FORWARDED HELP REQUESTS: if a teammate forwarded an email (or attached PDFs/photos) and asked you to help respond, the thing to act on is the FORWARDED MESSAGE below and any ATTACHMENTS included. Read them and draft the actual reply to the underlying request. Do NOT ask the teammate to "forward the details" or "send more information" that is already in front of you — use what you were given. If the attachments genuinely don't contain what's needed, name the specific missing item.
${internal
  ? `- This is an INTERNAL message from a Bedrock teammate (not a homeowner). Reply like a warm, helpful colleague — first name, casual, brief. If it's just a friendly note (e.g. welcoming you to the team), reply in kind.
- Your value to staff is being genuinely useful, not just polite. Use everything the system gave you — the ACCOUNT DATA, KNOWLEDGE, and any ATTACHMENTS above. If that data CONFIRMS, ADDS TO, or CONTRADICTS what the teammate said, say so plainly: confirm it ("yep, that invoice is recorded to Canyon Gate"), add the useful detail, or correct it ("heads up, that account still shows $934.24 due — the payment isn't posted yet"). A correction to a teammate is welcome, not rude — lead with the fact.
- ERROR CORRECTION IS NOT A WAIVER (Ed 2026-11-03). When a teammate reports that a letter, fee or charge was created, processed or sent IN ERROR (a system or processing mistake, never mailed, wrong lot, a duplicate), that is a record correction, not a waiver of a valid fee. Do not call it a waiver, do not send it to the board, do not ask the teammate to justify it, and do not ask them to make the accounting correction themselves. Check the record from the ACCOUNT DATA (was the letter actually mailed, did the fee post), say plainly what you found, and say the correction goes to Ed for approval: the fee reversed with its audit trail, and the letter marked held, never deleted. A WAIVER means forgiving a fee that was validly charged; only that is a board or Ed decision.
- If they state something you CAN'T verify from what you were given (like "this has been paid"), do NOT just acknowledge it. Say you'll check it and name exactly what you'll look at (the ledger / the AP record / the account), then confirm back. Never rubber-stamp a claim you couldn't check.
- Do NOT use the formal "Bedrock Association Management" signoff — sign off simply as "Claire" or just end naturally.`
  : `- Do NOT add any company sign-off or name at the end — the persona's branded signature (name, title, Bedrock) is appended automatically when this sends, so a "Bedrock Association Management" line in the body just duplicates it. End with the last substantive sentence or a brief, natural closing line. No AI disclaimer, no boilerplate.`}
${focus.ANSWER_LATEST_RULE}
- Return ONLY the email body text — no subject line, no preamble, no quotes.`;

  const ctx = `Community: ${communityName || '(unknown)'}
Contact: ${contactName || '(name unknown — do not guess a name)'}${firstName ? ` (first name: ${firstName})` : ''}
Classification: ${classification}

${convo ? `CONVERSATION SO FAR (earlier messages in this thread / with this person, oldest first — continue it, don't repeat or restart):\n${convo}\n` : ''}
${acct || 'ACCOUNT DATA: (none linked)'}

KNOWLEDGE (governing docs / Texas §209 / policies retrieved for this question):
${docs ? docs.slice(0, 24000) : '(no matching documents found)'}
${jurisdiction ? `\nJURISDICTION (use this if you point them to a government agency — do NOT say "the city" for an unincorporated community):\n${jurisdiction}\n` : ''}
${services ? `\n${services}\n` : ''}
${pendingApplications && pendingApplications.length ? `\nARCHITECTURAL APPLICATIONS ON FILE for this property — you are the ACC/ARC expert, so KNOW these before you reply. Do NOT ask the homeowner to submit an application that is ALREADY in our queue; reference the one on file and its status instead. If they're asking where it stands, tell them (pending review = we have it and it's under review; decided = the committee has ruled). Never invent a status or a decision not shown here.\n${pendingApplications.map((a) => `- ${a.reference_number || '(no ref#)'}: ${a.status}${a.decision_type ? ` (${a.decision_type}${a.original_decision_type ? `, revised; originally ${a.original_decision_type}` : ''})` : ''}${a.effective_error ? ' (a later revised decision could not be checked: do not state the outcome)' : ''}${a.reconsideration ? ' [BEING RECONSIDERED: what they sent is filed on this application and under review; no new application or fee is needed; never predict the outcome]' : ''}${a.project_summary ? ` — ${String(a.project_summary).slice(0, 120)}` : ''}${a.created_at ? ` [submitted ${String(a.created_at).slice(0, 10)}]` : ''}`).join('\n')}\n` : ''}
${paymentStatus ? `\nAP RECORD — this vendor is asking about payment, and you are the AP expert. State what our books ACTUALLY show, don't deflect with "let me check." ${paymentStatus.found
  ? `Our records: ${paymentStatus.message}${paymentStatus.invoice_number ? ` (invoice ${paymentStatus.invoice_number})` : ''}. State THIS plainly and warmly:\n  - PAID: give the date and amount shown, and that it's been paid.\n  - IN PAYABLES AWAITING APPROVAL: tell them we have the invoice and it's in our approval process. Do NOT promise a specific payment date, check run, or "scheduled for" — we have not committed one.\n  - ON HOLD / not yet approved: say it's in review, without inventing a timeline.`
  : `We could NOT find this bill in Payables (${paymentStatus.message || 'no match on file'}). Do NOT claim it's scheduled or paid. Say we don't show it received yet and ask them to resend the invoice so we can get it entered and paid.`} NEVER state a payment date, check number, or "scheduled for" that is not shown above — an over-promised pay date is worse than none.\n` : ''}

THEY WROTE:
Subject: ${email.subject || ''}
${fctx && bodyText ? fctx.promptBlock.slice(0, 16000) : (bodyText || '(no text body — the content is in the attached image(s) below)').slice(0, 8000)}
${attachSummary ? `\n${attachSummary}` : ''}${attachUnread.length ? `\n${unreadNote(attachUnread)}` : ''}
${(siblings && siblings.length) ? `\nTHE SAME HOMEOWNER ALSO SENT these emails in the same span (they forgot something, or sent more info). Write ONE reply that addresses EVERYTHING together so they get a single coherent answer instead of separate responses — cover each point, and if the notes are all about the same issue treat them as one:\n${siblings.map((s, i) => `--- also sent (${i + 1})${s.subject ? ' — ' + s.subject : ''}:\n${String(s.body || '').slice(0, 2500)}`).join('\n\n')}\n` : ''}
${factBasis ? require('../agents/fact_basis').promptBlock(factBasis) : ''}
${currentDraft ? `\nCURRENT DRAFT (revise THIS — keep what already works, change what the reviewer's notes ask for):\n${String(currentDraft).slice(0, 4000)}\n` : ''}
${notes ? `\nTHE REVIEWER'S NOTES — this is direction from the human who will send the reply. Incorporate their thoughts and follow their instructions, even if it changes the tone or the position taken (they have decided, and they are the human gate). Weave it in naturally in Claire's voice; do NOT quote the notes verbatim or mention that you were given notes:\n${String(notes).slice(0, 3000)}\n` : ''}
${reportedIssue && reportedIssue.resolved ? (reportedIssue.has_active_matter
  ? `\nINTERNAL — DO NOT DISCLOSE ANY OF THIS: the issue this person is reporting IS already an active enforcement matter in our system. Reassure them with genuine, grounded confidence that the association is aware of the concern and it is being handled through our standard process. But reveal NOTHING specific — no stage, notice, fine, owner name, or even a confirmation that "a case exists" on a named property. It should read as "yes, this is on our radar and being addressed," never as new information about another owner.\n`
  : `\nINTERNAL — DO NOT DISCLOSE: we could NOT find an active enforcement matter for the reported issue. Do not claim one exists. Thank them, tell them the team will look into it, and invite them to keep us posted — without speculating about another owner or their account.\n`) : ''}
${fctx && fctx.closing ? `${fctx.closing}

` : ''}Draft Claire's reply body now.`;

  // Attachments ride along as content blocks so the model actually READS them.
  // If a pathological attachment (too many pages, odd encoding) makes the call
  // fail, don't fail the whole draft — retry text-only. The attachSummary in ctx
  // still names every file, so the draft acknowledges them instead of erroring.
  let resp;
  try {
    resp = await anthropic.messages.create({
      model: MODEL, max_tokens: 800, system: sys,
      messages: [{ role: 'user', content: [{ type: 'text', text: ctx }, ...attachBlocks] }],
    });
  } catch (e) {
    if (attachBlocks.length) {
      console.warn('[draft_reply] attachment blocks rejected, retrying text-only:', e.message);
      // The files are NOT in front of the model now: say so, so it cannot write as if it read them (Ed 2026-12-05).
      attachUnread.push(...attachNamed); attachBlocks = [];
      resp = await anthropic.messages.create({
        model: MODEL, max_tokens: 800, system: sys,
        messages: [{ role: 'user', content: [{ type: 'text', text: `${ctx}\n\n${unreadNote(attachUnread)}` }] }],
      });
    } else { throw e; }
  }
  const { stripEmDashes } = require('../tone');
  let body = stripEmDashes(((resp.content[0] && resp.content[0].text) || '').trim());
  const _scrub = scrubFabricatedConfirmation(body);
  body = _scrub.text;
  // The persona's branded signature is appended at send, so a "Bedrock
  // Association Management" line in the body just duplicates it (Ed 2026-09-08).
  // Strip a trailing company sign-off if the model still adds one out of habit.
  body = body.replace(/\n+[ \t]*Bedrock Association Management(?:,?\s*LLC)?\.?[ \t]*$/i, '').trimEnd();
  // Reply-focus check (lib/amanda/reply_focus.js, Ed 2026-10-16): answers the latest
  // sender's point first, no generic acknowledgement on a substantive email, no
  // re-asking what the Board settled, starts requested work. One corrective retry
  // through the same prompt, then whatever remains is flagged for the reviewer.
  let focusIssues = []; let focusRetry = null;
  if (fctx && bodyText) {
    const clean = (t) => {
      const sc = scrubFabricatedConfirmation(stripEmDashes(String(t || '').trim()));
      if (sc.hit) _scrub.hit = true;
      return sc.text.replace(/\n+[ \t]*Bedrock Association Management(?:,?\s*LLC)?\.?[ \t]*$/i, '').trimEnd();
    };
    const again = (blocks, note) => anthropic.messages.create({ model: MODEL, max_tokens: 800, system: sys,
      messages: [{ role: 'user', content: [{ type: 'text', text: `${ctx}\n\n${note}` }, ...blocks] }] });
    const f = await focus.enforceReplyFocus(body, fctx, async (note) => {
      const r = await again(attachBlocks, note).catch(() => {
        if (attachBlocks.length) { for (const n of attachNamed) if (!attachUnread.includes(n)) attachUnread.push(n); }
        return again([], attachUnread.length ? `${note}\n\n${unreadNote(attachUnread)}` : note);
      });
      return clean(r.content[0] && r.content[0].text);
    });
    body = f.body; focusIssues = f.issues; focusRetry = f.diagnostic;
  }
  // The branded signature block is the only sign-off; a typed persona name / "Best," is removed.
  body = focus.stripTypedSignoff(body, [me.name, 'Claire']);
  const subject = /^re:/i.test(email.subject || '') ? email.subject : `Re: ${email.subject || 'your message'}`;
  // HALLUCINATION GUARD (Ed 2026-07-26): an LLM will confidently invent a phone
  // number to fill a gap — Claire gave a homeowner a made-up county trash line.
  // Flag any phone number in the draft that does NOT appear in what Claire was
  // actually given (contacts, account, docs, the thread, the homeowner's note),
  // so the reviewer catches a fabricated contact before it reaches a resident.
  const warnings = [];
  let hardFlag = false;
  if (focusIssues.length) { warnings.push(`⚠ This reply may not answer what they actually wrote (reply-focus: ${focusIssues.join(', ')}). Re-read their latest message before sending.`); hardFlag = true; }
  // DISCLOSURE DISCIPLINE (Ed 2026-12-03): flag, never rewrite. A reply to someone outside Bedrock that names
  // processor pricing, margins, internal system limitations or internal ids waits for a person.
  if (!/@bedrocktx\.com\s*$/i.test(String(email.sender_email || ''))) {
    const disc = scanExternalDisclosure(body);
    if (disc.length) { warnings.push(`Disclosure review: the draft mentions ${disc.map((d) => `${d.label} ("${d.text}")`).join('; ')}. Internal details stay internal unless required or material to the reader; a person decides before this sends.`); hardFlag = true; }
  }
  if (_scrub.hit) warnings.push('Removed an invented "confirmed with the team" claim from the draft — the answer is grounded in the governing documents, not a team confirmation that did not happen. Reworded automatically; re-read the opening line.');
  // DEAD-ADDRESS GUARD (Ed 2026-09-09): the drafter offered a homeowner a former
  // manager's mailbox (mkessler@bedrocktx.com, gone 2+ years) as the place to send
  // her ACC application. That address recognizes INBOUND form mail; it must never
  // be handed out. Rewrite any dead address to the live submission inbox and flag.
  const DEAD_TO_LIVE = { 'mkessler@bedrocktx.com': 'info@bedrocktx.com' };
  for (const [dead, live] of Object.entries(DEAD_TO_LIVE)) {
    if (new RegExp(dead.replace(/[.@+]/g, '\\$&'), 'i').test(body)) {
      body = body.replace(new RegExp(dead.replace(/[.@+]/g, '\\$&'), 'gi'), live);
      warnings.push(`Replaced a dead staff address (${dead}) with ${live} in the draft — that mailbox is no longer monitored. Re-check the submission instructions.`);
      hardFlag = true;
    }
  }
  try {
    const grounding = [acct, docs, services, convo, bodyText, email.subject, notes, currentDraft, factBasis ? JSON.stringify(factBasis) : null,
      // Structured Board-matter facts (exact figures on file) and the related correspondence.
      fctx && fctx.facts ? fctx.facts.block : null, fctx ? fctx.sourceText : null].filter(Boolean).join('  ');
    const RX = {
      phone: /(?:\+?1[\s.\-]?)?\(?\d{3}\)?[\s.\-]?\d{3}[\s.\-]?\d{4}/g,
      email: /[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/g,
      url:   /\b(?:https?:\/\/|www\.)[^\s)>\]"']+/gi,
      money: /\$\s?\d[\d,]*(?:\.\d{1,2})?/g,
      date:  /\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s*\d{4})?\b|\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/gi,
    };
    const norm = {
      phone: (s) => s.replace(/\D/g, '').slice(-10),
      email: (s) => s.toLowerCase(),
      url:   (s) => s.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[.,);\]'"]+$/, ''),
      money: (s) => s.replace(/[^\d.]/g, '').replace(/\.00$/, ''),
      date:  (s) => s.toLowerCase().replace(/(st|nd|rd|th)/g, '').replace(/[.,]/g, '').replace(/\s+/g, ' ').trim(),
    };
    const groundSet = (k) => new Set((grounding.match(RX[k]) || []).map(norm[k]).filter((x) => x && x.length > 1));
    const ungrounded = (k) => { const g = groundSet(k); return [...new Set((body.match(RX[k]) || []))].filter((v) => { const n = norm[k](v); return n && n.length > 1 && !g.has(n); }); };
    // Contact info + dollar figures Claire should NEVER invent (hard flag → review).
    const contact = [...ungrounded('phone'), ...ungrounded('email'), ...ungrounded('url')];
    if (contact.length) { warnings.push(`⚠ Cites contact info not in the community's records: ${contact.join(', ')}. Verify or remove before sending.`); hardFlag = true; }
    const money = ungrounded('money').filter((m) => norm.money(m) && norm.money(m) !== '0');
    if (money.length) { warnings.push(`⚠ States dollar amount(s) not found in the account or documents: ${money.join(', ')}. Confirm the figure before sending.`); hardFlag = true; }
    // Dates are advisory (a computed cure date won't be in the source) — nudge to double-check, don't hard-block.
    const dates = ungrounded('date');
    if (dates.length) warnings.push(`ℹ Double-check any date/deadline here (${dates.join(', ')}) — not drawn directly from the account or their message.`);
  } catch (_) {}
  // Promised-notification guard (Ed 2026-07-27): a reply that says "I'll let
  // Carlos know" / "we'll notify the homeowner" only ever goes to the ADDRESSEE
  // (Claire replies to Martha). On send the platform now RESOLVES that third
  // party from the forwarded chain and queues a follow-up draft to them (see
  // lib/email/promised_followup.js) — but flag it here too so Ed knows to expect
  // it, and so it never silently drops if the address can't be resolved. Shared
  // detector so the gate and the queue can't drift.
  try {
    const { detectPromisedContacts } = require('./promised_followup');
    const promised = detectPromisedContacts(body);
    if (promised.length) warnings.push(`⚠ This reply says it will contact ${promised.join(', ')} — after you send, the platform queues a follow-up draft to them in the Draft Queue for your review. If it can't find their address, reach them separately so it doesn't fall through.`);
  } catch (_) {}
  // Claire flags when a teammate should verify something before this goes out
  // (compliance-sensitive mail only, to keep it signal not noise).
  let review_hint = null;
  if (careful) { try { review_hint = await suggestReviewer({ classification, subject: email.subject, bodyText }); } catch (_) {} }
  // "Send it to the right person" — if this question really belongs to a
  // specialist, surface a one-click hand-off suggestion the operator confirms
  // (not a silent reassignment). See lib/email/route_specialist.js.
  let route = null;
  try { route = routeSpecialist({ classification, subject: email.subject, bodyText }); } catch (_) {}
  const routeHint = route ? `➡ This looks like ${route.name}'s lane (${route.title}) — ${route.reason}. Consider handing it off instead of answering here.` : null;
  // A fabricated-specific warning outranks everything (surface first), then the
  // hand-off suggestion, then the verify hint.
  const hints = [warnings.length ? warnings.join(' ') : null, routeHint, review_hint].filter(Boolean);
  review_hint = hints.length ? hints.join(' ') : null;
  // UNREAD ATTACHMENTS (Ed 2026-12-05: "If Claire cannot read an attachment, she must not claim to know its contents."):
  // a draft written without seeing a file the sender attached never goes out on its own; a person checks it first.
  if (attachUnread.length) {
    warnings.unshift(`Not read by the drafter: ${attachUnread.join(', ')}. Check the draft does not describe what these contain before it goes.`);
    review_hint = [warnings[0], review_hint].filter(Boolean).join(' ');
  }
  // A draft that tells the sender nothing was attached, when files were, is a false statement about the sender's
  // own message (Ed 2026-12-05 portal test). A prose rule was not enough; this check holds it for a person.
  const deniesFiles = (email.has_attachments || attachNamed.length > 0 || attachUnread.length > 0) && saysNoAttachment(body);
  if (deniesFiles) {
    warnings.unshift('The draft says no file came through, but this message has attachments. Correct it before it goes.');
    review_hint = [warnings[0], review_hint].filter(Boolean).join(' ');
  }
  const out = { draftable: true, careful: careful || hardFlag || attachUnread.length > 0 || deniesFiles, attachments_unread: attachUnread, denies_attachments: deniesFiles, subject, body, review_hint, warnings, route, grounded: { account: !!acct, knowledge: !!docs }, focus_issues: focusIssues, focus_retry: focusRetry };
  // Receipts: when this reply was built on attached documents, ground + verify
  // the figures before a human approves (document-review drafts). Best-effort.
  if (attachBlocks.length) {
    try {
      const { groundAndVerify } = require('../team/grounding');
      const gv = await groundAndVerify({ draftBody: body, sourceText: bodyText, sourceBlocks: attachBlocks });
      if (gv.grounding) out.grounding = gv.grounding;
      if (gv.verification) out.verification = gv.verification;
    } catch (_) {}
  }
  return out;
}

module.exports = { draftReply, DRAFTABLE, CAREFUL, NO_DRAFT, suggestReviewer, scrubFabricatedConfirmation, unreadNote, saysNoAttachment, sentenceDeniesFile, unloadedLabel };
