// ============================================================================
// tests/test_acc_correspondence.js  (Ed 2026-11-29)
// ----------------------------------------------------------------------------
// Annie answers the conversation she is in (lib/acc/correspondence,
// lib/acc/annie_voice, lib/email/acc_cover_note):
//   * a reply that follows the homeowner's answer acknowledges it, specifically,
//     and thanks them;
//   * when the homeowner already provided what was asked (including a staff note
//     that came with the application), Annie says so and apologizes once;
//   * a request never repeats an item already on file;
//   * the review engine is given the conversation (staff note + replies);
//   * no stock "we are close" line.
// Synthetic names and addresses only (public repo).
// Run: node tests/test_acc_correspondence.js
// ============================================================================
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost:54321';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'test-key';
const fs = require('fs');
const path = require('path');
const C = require('../lib/acc/correspondence');
const V = require('../lib/acc/annie_voice');
const N = require('../lib/email/acc_cover_note');
const { stripQuoted } = require('../lib/email/forward_hygiene');

let failures = 0;
const check = (name, cond, detail) => { if (cond) console.log(`  \x1b[32m✓\x1b[0m ${name}`); else { failures++; console.log(`  \x1b[31m✗ ${name}\x1b[0m${detail ? '\n      ' + detail : ''}`); } };

const DEC = {
  id: 'case-1', created_at: '2026-11-17T18:12:34Z', submitter_email: 'pat.lee@example.com', correspondent_emails: ['pat.lee@example.com'],
  intake_source_ref: 'email:GID-INTAKE', conversation_id: 'CONV-STAFF', decision_type: 'request_more_info', status: 'pending_review',
  homeowner_name: 'Pat and Sam Lee', homeowner_address: '100 Example Ct., Katy TX 77450', project_summary: 'Exterior painting of upper siding, all one color',
  letter_body: 'Dear Mr. and Mrs. Lee,\n\nWe are missing one piece before the committee can issue approval: the paint color. Please send the paint brand and color name.\n\nPlease retain a copy of this letter for your records.',
};
const STAFF = { id: 'm1', internet_message_id: '<a@x>', direction: 'inbound', sender_email: 'staffer@bedrocktx.com', sender_name: 'A Staffer', received_at: '2026-11-17T18:10:27Z', graph_id: 'GID-INTAKE',
  body_full: 'Hi Annie,\n\nPlease process this form. The paint color this homeowner is using is Timid White from Behr.\n\nA Staffer' };
const REPLY = { id: 'm2', internet_message_id: '<b@x>', direction: 'inbound', sender_email: 'pat.lee@example.com', sender_name: 'Pat', received_at: '2026-11-29T19:16:54Z', graph_id: 'GID-REPLY',
  body_full: 'Hello Annie,\n\nWe received your letter. We did submit a color swatch with our application. Our chosen color is Behr Timid White (PR-W12), which is similar to our current color.\n\nRegards,\nPat & Sam\n\nOn November 25, 2026 6:59:47 PM UTC, Annie Reeves <annie@bedrocktx.com> wrote:\nHi Pat and Sam,\nThanks for submitting your exterior painting. We have reviewed it and we are close.' };
const REPLY_COPY = { ...REPLY, id: 'm3', graph_id: 'GID-REPLY-INFO' };   // the same message in a second mailbox

(async () => {
  console.log('\nQuoted history is removed from a reply (Outlook mobile / Hotmail header)');
  check('"On November 25, 2026 6:59:47 PM UTC, ... wrote:" cuts the quote', !/we are close/.test(stripQuoted(REPLY.body_full)) && /Timid White/.test(stripQuoted(REPLY.body_full)));

  console.log('\nThe conversation, as facts');
  const conv = C.buildConversation(DEC, [REPLY, STAFF, REPLY_COPY]);
  check('the staff cover note that came with the application', conv.staff_notes.length === 1 && /Timid White from Behr/.test(conv.staff_notes[0].text));
  check('the homeowner reply, once (deduplicated across mailboxes)', conv.replies.length === 1);
  check('the reply answers the outstanding request', conv.answered_request === true);
  check('the homeowner says they already sent it', conv.says_already_sent === true);
  check('the paint color was already on file (staff note) when Annie asked', conv.already_on_file.length === 1 && conv.already_on_file[0].item === 'paint color' && conv.already_on_file[0].where === 'staff_note');
  check('what the reply provided: Behr Timid White (PR-W12)', conv.provided.some((p) => p.where === 'reply' && p.value === 'Behr Timid White (PR-W12)'));
  const stranger = C.buildConversation(DEC, [{ ...REPLY, id: 'm9', internet_message_id: '<z@x>', sender_email: 'someone.else@example.com' }]);
  check('a message from an address not on the case is not treated as the homeowner', stranger.replies.length === 0);
  const noReq = C.buildConversation({ ...DEC, decision_type: null, letter_body: null }, [REPLY]);
  check('no outstanding request -> nothing is "answered"', noReq.answered_request === false);

  console.log('\nThe review engine is given the conversation');
  const ctx = C.contextBlock(conv);
  check('context includes the staff note, the request and the reply', /staff member/.test(ctx) && /asked the homeowner/.test(ctx) && /Behr Timid White \(PR-W12\)/.test(ctx));
  check('context says the color was already on file and must not be requested again', /Already on file/.test(ctx) && /Do not request anything/.test(ctx));
  check('context tells the letter to acknowledge, and to apologize once', /thanking them for their reply/.test(ctx) && /apologize once/.test(ctx));
  check('nothing beyond the application -> no block', C.contextBlock(C.buildConversation({ ...DEC, decision_type: null, letter_body: null }, [])) === '');
  const intake = C.intakeContext(STAFF);
  check('at intake, a staff cover note is part of the application', /staff member/.test(intake) && /Timid White from Behr/.test(intake));
  check('at intake, an empty body adds nothing', C.intakeContext({ body_full: '' }) === '');

  console.log('\nAnnie\'s email after the homeowner answered (approval)');
  const ok = N.composeAccDecisionEmail({ decisionType: 'approved_with_conditions', homeownerName: DEC.homeowner_name, homeownerAddress: DEC.homeowner_address, projectSummary: DEC.project_summary, letterBody: 'Dear Mr. and Mrs. Lee,\n\n...', communityName: 'Example HOA', conversation: conv });
  check('greets both homeowners by first name', /^Hi Pat and Sam,/.test(ok.text), ok.text);
  check('thanks them for the reply and names what they sent', /Thank you for getting back to me, and for confirming Behr Timid White \(PR-W12\)\./.test(ok.text), ok.text);
  check('says they were right that it was already on file, and apologizes once', /You were right that we already had the paint color/.test(ok.text) && (ok.text.match(/sorry/gi) || []).length === 1, ok.text);
  check('states the result and points to the letter', /is approved, with a few conditions/.test(ok.text) && /attached approval letter/.test(ok.text));
  check('no stock phrases, no em-dashes', !/we are close|per our records|please be advised|do not hesitate/i.test(ok.text) && !/—/.test(ok.text));
  const plain = N.composeAccDecisionEmail({ decisionType: 'approved_with_conditions', homeownerName: DEC.homeowner_name, homeownerAddress: DEC.homeowner_address, projectSummary: DEC.project_summary, letterBody: 'Dear Mr. and Mrs. Lee,\n\n...', communityName: 'Example HOA' });
  check('without a reply, the existing short decision email is unchanged', /^Dear Mr\. and Mrs\. Lee,/.test(plain.text) && !/getting back to me/.test(plain.text));

  console.log('\nA request for more information after the homeowner answered');
  const conv2 = C.buildConversation({ ...DEC, letter_body: 'Dear Mr. and Mrs. Lee,\n\nWe need two things:\n\n1. The paint color (brand and name).\n2. A survey showing the house on the lot.\n\nPlease retain a copy.' }, [STAFF, REPLY]);
  const req = N.composeAccDecisionEmail({ decisionType: 'request_more_info', homeownerName: DEC.homeowner_name, homeownerAddress: DEC.homeowner_address, projectSummary: DEC.project_summary, letterBody: 'Dear Mr. and Mrs. Lee,\n\n1. The paint color (brand and name).\n2. A survey showing the house on the lot.\n\nPlease retain a copy.', communityName: 'Example HOA', conversation: conv2 });
  check('acknowledges the reply first', /Thank you for getting back to me/.test(req.text), req.text);
  check('does not ask again for the paint color already on file', !/paint color \(brand and name\)/i.test(req.text), req.text);
  check('asks only for what is still missing (the survey)', /1\. A survey showing the house on the lot\./.test(req.text) && /one thing/.test(req.text), req.text);
  check('V.alreadyOnFile drops on-file items', JSON.stringify(V.alreadyOnFile(['The paint color sample', 'A survey'], conv)) === JSON.stringify(['A survey']));

  console.log('\nThe first request, no reply yet: specific, not a stock line');
  const first = N.composeAccCoverNote({ decisionType: 'request_more_info', homeownerName: 'Pat Lee', projectSummary: 'Backyard fence', letterBody: '1. A survey showing the fence line.' });
  check('no "we are close"', !/we are close/i.test(first), first);
  check('names the project and the one missing item', /your Backyard fence|your backyard fence/i.test(first) && /1\. A survey showing the fence line\./.test(first), first);

  console.log('\nThe standard is one definition, used by every Annie writer');
  const root = path.join(__dirname, '..');
  const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
  check('the ACC engine (server.js) reads VOICE_STANDARD', /annie_voice'\)\.VOICE_STANDARD/.test(read('server.js')));
  check('the email desk composer reads it for Annie', /annie_voice'\)\.VOICE_STANDARD/.test(read('lib/email/compose_draft.js')));
  check('the reply drafter reads it for Annie', /annie_voice'\)\.VOICE_STANDARD/.test(read('lib/email/draft_reply.js')));
  check('finalize gives the email composer the conversation', /caseConversation\(supabase, dec\)/.test(read('server.js')) && /firstContact, conversation \}/.test(read('server.js')));
  check('re-review passes the conversation to the engine', /conversationContext/.test(read('lib/acc/documents.js')));
  check('a body-only reply on an open case is answered (graph_ingest)', /answerReplyOnOpenCase/.test(read('lib/email/graph_ingest.js')));
  check('acc_cover_note no longer carries "we are close"', !/we are close/i.test(read('lib/email/acc_cover_note.js').replace(/^\s*\/\/.*$/gm, '')));

  console.log(failures ? `\n${failures} FAILED\n` : '\nall passed\n');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
