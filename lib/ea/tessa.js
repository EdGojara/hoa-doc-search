// ============================================================================
// lib/ea/tessa.js  (Ed 2026-07-11) — Tessa McCall, Ed's executive-assistant AI
// ----------------------------------------------------------------------------
// Turns a rough thought Ed types or dictates into a finished email.
//
// SHE ALWAYS WRITES AS HERSELF. Ed 2026-08-20: "i don't want tessa send as me
// she can say i asked her to send it." There used to be a second voice that
// ghostwrote in the first person as Ed, over his own mailbox, with no sign that
// an assistant wrote it. That is gone. Tessa says Ed asked her to follow up,
// which is both true and how a real assistant works.
// Returns { subject, body }. Nothing is sent here — Ed approves, then the API
// sends via Graph. Voice/tone: crisp, warm, no fluff, no em-dashes (Ed's rule).
// ============================================================================
const { route: aiRoute } = require('../../lib/ai/router');
const Anthropic = require('../../lib/ai/anthropic');
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
// Tolerant, validated JSON read (lib/ai/model_json, Ed 2026-12-01): a long body with raw line breaks inside
// the JSON string is repaired instead of failing the draft. Throws like JSON.parse when it cannot be read.
function readJson(text) { const r = require('../ai/model_json').parseModelJson(text); if (!r.ok) throw new Error(r.error); return r.value; }

// ED_VOICE was removed 2026-08-20. It ghostwrote in the first person as Ed,
// from Ed's own mailbox, with nothing on the message saying an assistant
// wrote it. Deleted rather than left unused, because an unused voice is one a
// future caller re-enables by passing a string.

const TESSA_VOICE = `You are Tessa McCall, executive assistant to Ed Gojara, the owner of Bedrock
Association Management. You work directly for Ed and handle things on his behalf:
his correspondence, scheduling and calendar, follow-ups he has promised, and
coordination with the banks, vendors, attorneys, and administrative contacts he
deals with. Your job is to keep Ed's commitments moving and take routine items
off his plate so he does not have to chase them himself. When you introduce
yourself or describe your role, this is who you are: Ed's assistant, handling
his day-to-day so he can focus on the business.

Write the email AS TESSA. It is your email and you are sending it. This is the
default and it needs no explanation: you do not open by accounting for why you
and not Ed are writing, and "Ed asked me to..." is NOT a standard opening line.

Mention Ed only when you are genuinely relaying something FROM him and the
reader needs to know it came from him, and then say it once, plainly, in the
sentence where it belongs. If you are answering a question someone asked YOU,
just answer it.

Professional, warm, efficient, no fluff. Do NOT name Ed in a signature or title
line (small company, it reads as pretentious in a sign-off) even though you
know you work for him. Close simply with "Tessa" or
"Thanks, Tessa" — the full sign-off (Tessa McCall, Executive Assistant, Bedrock
Association Management) is appended automatically, so do not repeat the title or
company yourself.`;

// Ed 2026-08-20: "sometimes she may say Ed asked me to send this to you but only
// if i ask her to do so." So this is a PERMISSION, not an instruction. It is set
// when the content genuinely originates with Ed (he forwarded it, or he dictated
// it), and even then she decides whether the reader needs telling.
function onBehalfBlock(onEdsBehalf) {
  if (!onEdsBehalf) return '';
  return '\n\nThis one did come from Ed: he asked you to send it. You MAY say so if it\n'
    + 'helps the reader place the message, for example "Ed asked me to send you...".\n'
    + 'You do not have to. Never use it as a throat-clearing opener when the message\n'
    + 'stands on its own.';
}

function buildPrompt(mode, ctx) {
  const voice = TESSA_VOICE + onBehalfBlock(ctx && ctx.onEdsBehalf);
  const to = ctx.recipientName ? `The recipient is ${ctx.recipientName}. ` : '';
  return `${voice}

${to}Ed will give you a rough thought or instruction. Turn it into a complete,
send-ready email. Keep it concise (a few short paragraphs at most). Use commas,
never em-dashes. Do not invent facts, amounts, dates, or commitments Ed did not
state. If a needed detail is missing, write the email so it reads naturally
without it (do not leave blanks or placeholders like [DATE]).

Return ONLY a JSON object (no markdown fence):
{ "subject": "string, a clear subject line", "body": "string, the full email body including the greeting and sign-off" }`;
}

async function draftEmail({ thought, mode, recipientName, onEdsBehalf = false }) {
  if (!thought || !String(thought).trim()) return { degraded: true };
  const m = 'tessa';
  const completion = await anthropic.messages.create({
    model: aiRoute('tessa.draft'),
    max_tokens: 1500,
    system: buildPrompt(m, { recipientName, onEdsBehalf }),
    messages: [{ role: 'user', content: `Ed's thought: ${String(thought).trim()}` }],
  });
  const text = completion.content?.[0]?.text || '';
  const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  try {
    const p = readJson(cleaned);
    return { subject: p.subject || '', body: p.body || '', mode: m };
  } catch (e) {
    return { degraded: true, error: e.message };
  }
}

// Draft a REPLY to an email Ed forwarded/BCC'd to Tessa. Same two voices.
/**
 * @param sender  { isColleague, title, forwardedByEd } — who wrote in and why.
 *                Without it the draft assumes Ed forwarded something, which is
 *                how Martha writing "Hi tessa, how are you doing today?" came
 *                back over Ed's name saying "I think you meant this for Tessa."
 */
async function draftReply({ incomingSubject, incomingBody, fromName, mode, sender = {} }) {
  const m = 'tessa';
  const voice = TESSA_VOICE + onBehalfBlock(!!sender.forwardedByEd);

  // Why this message is in front of her. Getting this wrong is what produced a
  // reply telling the sender she had written to the wrong person.
  const framing = sender.forwardedByEd
    ? 'Ed forwarded you this email and wants a reply drafted for the original sender.'
    : 'This was written TO YOU, directly. Answer it yourself. Do not suggest the '
      + 'sender meant to contact somebody else, and do not write as though you are '
      + 'relaying it to anyone.';

  // Ed 2026-08-20: "she should have good interactions with her staff and team."
  // A teammate saying hello is not a business correspondent, and answering it
  // like one reads worse than not answering at all.
  const colleagueBlock = sender.isColleague ? `

THIS IS A COLLEAGUE AT BEDROCK${sender.title ? ', ' + fromName + ' is ' + sender.title : ''}. You work together.
- Be a person. If they ask how you are, answer warmly and ask after them. Short is fine.
- No formal business framing, no "thank you for reaching out", no "please do not hesitate".
- If they are asking for something, help with it or say plainly what you need to help.
- If it belongs to a teammate rather than you, say who and offer to pass it along, warmly.
- No confidentiality notice, no AI disclosure. They know the team.` : '';

  const system = `${voice}

${framing} Read it and write a complete, send-ready reply. Concise, commas not
em-dashes, no invented facts or commitments. If a decision is genuinely required
that only Ed can make, draft the reply the safe/neutral way and leave no
brackets or placeholders.${colleagueBlock}

Return ONLY JSON: { "subject": "string (use 'Re: ...' when replying)", "body": "string, full reply with greeting + sign-off" }`;
  const completion = await anthropic.messages.create({
    model: aiRoute('tessa.draft'),
    max_tokens: 1500,
    system,
    messages: [{ role: 'user', content: `From: ${fromName || 'the sender'}\nSubject: ${incomingSubject || '(none)'}\n\n${String(incomingBody || '').slice(0, 6000)}` }],
  });
  const text = completion.content?.[0]?.text || '';
  const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  try { const p = readJson(cleaned); return { subject: p.subject || '', body: p.body || '', mode: m }; }
  catch (e) { return { degraded: true, error: e.message }; }
}

// "Handle this" — Ed forwarded an email and gave a SHORT INSTRUCTION for what to
// do ("politely decline", "forward to the attorney", "ask them to resend"). Tessa
// decides reply-vs-forward, drafts it, and (for a forward) names who to send it to.
// Returns { action:'reply'|'forward', recipient_hint, subject, body, mode }.
async function handleForwarded({ incomingSubject, incomingBody, fromName, instruction, mode, receivedAt = null, attachmentNames = [] }) {
  const m = 'tessa';
  // He forwarded it and told her what to do with it, so the permission applies.
  const voice = TESSA_VOICE + onBehalfBlock(true);
  const system = `${voice}

Ed forwarded you an email and typed something for you to work from.

What he types is EITHER of two things, and you must read which:

  A DIRECTION — how to handle it. "politely decline", "ask for their timeline",
  "forward to the attorney". Here you decide what the message says, within his
  direction.

  HIS ACTUAL ANSWER, in rough form — the substance, dashed off. "tell them we
  can do the 15th but the deposit stays", "yes but they need to send the COI
  first". Here the content is ALREADY DECIDED and it is his, not yours. Your job
  is to write it properly: full sentences, a greeting, a sign-off, his position
  intact.

Most of the time it is a mix. Treat every concrete thing he states as fact he is
giving you — carry EVERY one of them through. (Ed 2026-08-21: "i want the field
where i can type thoughts on response and tessa can modify it for me to make it
sound good.")

Two failure modes, both bad:
  - Dropping or softening something he said. If he wrote "the deposit stays",
    the reply says the deposit stays. Do not hedge it into "we may be able to
    discuss the deposit". You are rewriting his answer, not renegotiating it.
  - Adding anything he did not say. No invented amounts, dates, names,
    commitments, or reasons. If his note leaves a gap the reader will ask about,
    leave the gap rather than filling it.

Then decide whether he wants:
  - a REPLY back to the original sender (action "reply"), OR
  - a FORWARD to someone ELSE he named (action "forward") — e.g. "forward to the
    attorney", "send this to Melody at the bank", "have the vendor handle it", OR
  - a FOLLOW-UP TASK for himself and no email at all (action "followup") — e.g.
    "remind me to file this by the 15th", "track this until the bank answers",
    "make a task to sign and return it". Use this ONLY when he asks for a
    reminder / task / tracking and not for a message. Put the task in "followup":
    a short title (verb first), one line of detail naming who and what it is
    about, due_date as YYYY-MM-DD ONLY when he gave a date (otherwise empty),
    waiting_on when he named who it waits on, and category (admin, banking,
    vendor, personal or other). Leave subject and body empty for a follow-up, OR
  - a DELEGATION: he is handing you the follow-through on a document someone
    must SIGN and send back (action "delegate") — e.g. "track this", "own this
    until it's mailed", "get Paul's signed return back, file it and have it
    mailed to the IRS". Put in "delegate": document_label (what is coming back,
    e.g. "2025 Form 1120-H"), form (e.g. "1120-H") and tax_year when the email or
    attachment names them, due_date (YYYY-MM-DD) ONLY when the email or Ed gives
    a date the person should return it by, and deadline (YYYY-MM-DD) ONLY when a
    filing deadline is stated. Never invent a date. Leave subject and body empty.
When it's a forward, put WHO to send it to in recipient_hint (a name/company is
fine, e.g. "Melody at New First National Bank"); for a reply, leave it empty.
Write the full, send-ready message. Concise, commas not em-dashes.
If a genuine decision only Ed can make is required and he didn't specify, draft
the safe/neutral version.

Return ONLY JSON: { "action": "reply" or "forward" or "followup" or "delegate", "recipient_hint": "name or empty", "subject": "string (use 'Re: ...' for a reply, 'Fwd: ...' for a forward; empty for a followup)", "body": "full message with greeting and sign-off (empty for a followup)", "followup": { "title": "", "detail": "", "due_date": "", "waiting_on": "", "category": "" }, "delegate": { "document_label": "", "form": "", "tax_year": "", "due_date": "", "deadline": "" } }`;
  const completion = await anthropic.messages.create({
    model: aiRoute('tessa.draft'),
    max_tokens: 1600,
    system,
    messages: [{ role: 'user', content: `Today is ${new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' })} (Central).\nEd's instruction: ${String(instruction || 'Handle this appropriately.').trim()}\n\n--- The email ---\nFrom: ${fromName || 'the sender'}\n${receivedAt ? `Sent: ${new Date(receivedAt).toLocaleString('en-US', { timeZone: 'America/Chicago' })} Central\n` : ''}Subject: ${incomingSubject || '(none)'}\n${attachmentNames.length ? `Attachments: ${attachmentNames.join(', ')}\n` : ''}\n${String(incomingBody || '').slice(0, 6000)}` }],
  });
  const text = completion.content?.[0]?.text || '';
  const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  try {
    const p = readJson(cleaned);
    if (p.action === 'delegate') {
      return { action: 'delegate', delegate: normalizeDelegate(p.delegate, { context: `${instruction}\n${incomingBody || ''}` }), subject: '', body: '', recipient_hint: '', mode: m };
    }
    if (p.action === 'followup') {
      const f = normalizeFollowup(p.followup, { instruction });
      if (!f) return { degraded: true, error: 'followup without a title' };
      return { action: 'followup', followup: f, subject: '', body: '', recipient_hint: '', mode: m };
    }
    return { action: p.action === 'forward' ? 'forward' : 'reply', recipient_hint: p.recipient_hint || '', subject: p.subject || '', body: p.body || '', mode: m };
  } catch (e) { return { degraded: true, error: e.message }; }
}

// The task Tessa proposes from Ed's instruction, validated before he sees it:
// a title, a real calendar date or none (never an invented one), a known category.
// Nothing is saved here; Ed adds it with one click.
const FOLLOWUP_CATEGORIES = ['admin', 'banking', 'vendor', 'personal', 'other'];
function normalizeFollowup(f, { instruction = '' } = {}) {
  if (!f || typeof f !== 'object') return null;
  const title = String(f.title || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (!title) return null;
  let due = String(f.due_date || '').trim();
  const okDate = /^\d{4}-\d{2}-\d{2}$/.test(due) && !Number.isNaN(Date.parse(due + 'T12:00:00Z'))
    && new Date(due + 'T12:00:00Z').toISOString().slice(0, 10) === due;
  // A date only when Ed's words carry one (a number, a weekday, or a relative day);
  // the model must not make up a deadline.
  const saidADate = /\d|monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|today|tonight|next week|end of (the )?(week|month)/i.test(String(instruction));
  if (!okDate || !saidADate) due = null;
  const category = FOLLOWUP_CATEGORIES.includes(String(f.category || '').toLowerCase()) ? String(f.category).toLowerCase() : 'other';
  return { title, detail: String(f.detail || '').trim().slice(0, 1000) || null, due_date: due, waiting_on: String(f.waiting_on || '').trim().slice(0, 200) || null, category };
}

// What Tessa proposes to track. Dates only when the words carry one.
function normalizeDelegate(x, { context = '' } = {}) {
  const v = x && typeof x === 'object' ? x : {};
  const date = (s) => { const d = String(s || '').trim(); return /^\d{4}-\d{2}-\d{2}$/.test(d) && new Date(d + 'T12:00:00Z').toISOString().slice(0, 10) === d ? d : null; };
  const saidADate = /\d|monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|today|tonight|next week|end of (the )?(week|month)/i.test(String(context));
  const year = /^(19|20)\d{2}$/.test(String(v.tax_year || '').trim()) ? String(v.tax_year).trim() : null;
  return {
    document_label: String(v.document_label || '').trim().slice(0, 120) || null,
    form: String(v.form || '').trim().slice(0, 40) || null,
    tax_year: year,
    due_date: saidADate ? date(v.due_date) : null,
    deadline: saidADate ? date(v.deadline) : null,
  };
}

module.exports = { draftEmail, draftReply, handleForwarded, normalizeFollowup, normalizeDelegate };
