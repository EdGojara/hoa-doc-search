// Ed 2026-12-05: "If Claire cannot read an attachment, she must not claim to know its contents."
// lib/email/draft_reply: a file the sender attached that the drafter could not see (an unsupported type, too large,
// not downloadable, or rejected so the call retried text-only) is named to the model as NOT read, and the draft is
// held for a person (careful) with a warning naming the file. reply_policy refuses any careful draft on its own.
for (const [k, v] of Object.entries({ SUPABASE_URL: 'http://localhost', SUPABASE_KEY: 'x', OPENAI_API_KEY: 'x', ANTHROPIC_API_KEY: 'x' })) if (!process.env[k]) process.env[k] = v;   // module load only; nothing is called
const assert = require('assert');
const fs = require('fs');
let failures = 0;
const t = (name, fn) => { try { fn(); console.log('  ok   ' + name); } catch (e) { failures++; console.log('  FAIL ' + name + ': ' + e.message); } };

const D = require('../lib/email/draft_reply');
const src = fs.readFileSync(require.resolve('../lib/email/draft_reply'), 'utf8');
const ga = fs.readFileSync(require.resolve('../lib/email/graph_attachments'), 'utf8');
const policy = fs.readFileSync(require.resolve('../lib/amanda/reply_policy'), 'utf8');

t('the note names every unread file and forbids describing it, even as blank', () => {
  const n = D.unreadNote(['plan.pdf', 'survey.docx (application/vnd.openxmlformats)']);
  assert.ok(n.includes('plan.pdf') && n.includes('survey.docx'));
  assert.match(n, /could NOT be read/); assert.match(n, /Do not describe, summarize, judge or guess/); assert.match(n, /blank/);
  assert.strictEqual(D.unreadNote([]), '');
});

t('the attachment fetch reports which files were shown and which were not', () => {
  assert.match(ga, /return \{ blocks, summary, named, skipped \};/);
});

t('skipped files and a text-only retry both count as unread; the retry tells the model so', () => {
  assert.match(src, /attachUnread = \[\.\.\.\(a\.skipped \|\| \[\]\)\]/);
  assert.match(src, /attachUnread\.push\(\.\.\.attachNamed\); attachBlocks = \[\];/);
  assert.ok(src.includes('text: `${ctx}\\n\\n${unreadNote(attachUnread)}`'), 'the text-only retry carries the unread note');
});

t('an unread file holds the draft for a person and names the file in the warning', () => {
  assert.match(src, /careful: careful \|\| hardFlag \|\| attachUnread\.length > 0 \|\| deniesFiles, attachments_unread: attachUnread/);
  assert.match(src, /Not read by the drafter: \$\{attachUnread\.join\(', '\)\}/);
  assert.match(policy, /draft\.careful\) fail\('draft_careful'\)/);
});

// Ed 2026-12-05 after #836: files that could not be loaded were named to the model only on a retry, so the first
// draft never knew a file was attached and said none came through. The first prompt now carries the note too.
t('the first draft prompt names unread files, not only the retries', () => {
  assert.ok(src.includes("${attachSummary ? `\\n${attachSummary}` : ''}${attachUnread.length ? `\\n${unreadNote(attachUnread)}` : ''}"));
});

t('attachments that could not be loaded at all are unread too', () => {
  assert.match(src, /if \(email\.has_attachments\) attachUnread\.push\(unloadedLabel\(email\)\)/);
  assert.strictEqual(D.unloadedLabel({ extracted: { attachment_names: ['fence-plan-portal.pdf'] } }), 'fence-plan-portal.pdf (attached by the sender; could not be loaded)');
  assert.match(D.unloadedLabel({}), /^the attachments on this message \(attached by the sender/);
});

// Ed 2026-12-05 portal test: a portal reply with a PDF drew "I don't see a file attached to this message ...
// Nothing came through on this one". Portal files now reach the drafter, and a draft that denies files is held.
t('a draft that says no file came through is recognized (the live sentence, and common variants)', () => {
  const live = "Hi Test,\n\nI don't see a file attached to this message, so I'm not able to confirm I can read it yet. Nothing came through on this one, if you resend it with the attachment included, I'll check it.";
  for (const s of [live, 'It looks like the plan didn’t come through.', 'No attachment was included with your note.', 'I think you forgot to attach it.', 'Could you resend it with the attachment?', 'The PDF did not come through on our end.',
    // Ed 2026-12-05 post-deploy check, unreadable-file case: the wording the first check missed.
    "Hi Test,\n\nI'm not seeing a file attached to this message, so I can't confirm I can read it yet. Go ahead and resend with the fence plan attached and I'll confirm as soon as it comes through.",
    "I haven't received any attachment from you.", 'The plan was not attached.', 'Could you resend that with the PDF included?',
    // Ed 2026-12-05 after #836 deployed, unreadable-file case again: a new wording, caught by the sentence rule.
    "Hi Test,\n\nThis test thread didn't come through with an attachment on my end, so I'm not able to confirm I can read a fence plan file. If you're testing the portal upload, try resending it and let me know if it shows as attached on your side too.",
    'The upload is missing on our side.', 'No PDF showed up here.', 'Could you try sending the photos again?'])
    assert.ok(D.saysNoAttachment(s), s);
  for (const s of ['Thanks, I have your fence plan and the team will review it.', 'I can see the PDF you attached. The fence is 6 feet.', 'Please attach the survey when you apply.', 'Nothing else is needed from you right now.', '',
    "Yes, I'm able to open the file, it came through fine on our end.", 'Confirming I can read it, yes. The file came through fine on this end.',
    'The plan does not need any changes.', 'Yes, the file came through fine and opened without any issue on our end.', 'The PDF opened with no problems.', 'The fence plan shows a 6 ft cedar fence with no gate on the right side.'])
    assert.ok(!D.saysNoAttachment(s), s);
});

t('a draft denying files on a message that has them is held and says why', () => {
  assert.match(src, /const deniesFiles = \(email\.has_attachments \|\| attachNamed\.length > 0 \|\| attachUnread\.length > 0\) && saysNoAttachment\(body\);/);
  assert.match(src, /careful: careful \|\| hardFlag \|\| attachUnread\.length > 0 \|\| deniesFiles/);
  assert.match(D.unreadNote(['a.pdf']), /do not say that nothing was attached/);
});

t('a portal message (no Graph copy) reads its stored files through the shared builder', () => {
  assert.match(src, /if \(x\.portal_message_id\) \{/);
  assert.match(src, /from\('messages'\)\.select\('attachments_jsonb'\)\.eq\('id', x\.portal_message_id\)/);
  assert.match(src, /require\('\.\.\/comms\/portal_files'\)\.fileBlocks\(supabase, files\)/);
  assert.match(ga, /return blocksFromFiles\(flat\.map\(/, 'Graph email uses the same builder');
});

(async () => {
  const PF = require('../lib/comms/portal_files');
  const pdf = Buffer.from('%PDF-1.4 test');
  const sb = { storage: { from: () => ({ download: async (p) => (p.includes('missing') ? { data: null, error: { message: 'not found' } } : { data: { arrayBuffer: async () => pdf }, error: null }) }) } };
  const r = await PF.fileBlocks(sb, [
    { storage_path: 'portal-messages/t/m/1_plan.pdf', filename: 'plan.pdf', mime: 'application/pdf', size_bytes: pdf.length },
    { storage_path: 'portal-messages/t/m/2_missing.pdf', filename: 'gone.pdf', mime: 'application/pdf', size_bytes: 10 },
    { storage_path: 'portal-messages/t/m/3_photo.png', filename: 'yard.png', mime: 'image/png', size_bytes: pdf.length + 1 },
  ]);
  t('stored portal files become document/photo blocks; one that cannot be downloaded is named as not read', () => {
    assert.strictEqual(r.blocks.length, 2);
    assert.strictEqual(r.blocks[0].type, 'document'); assert.strictEqual(r.blocks[0].source.data, pdf.toString('base64'));
    assert.strictEqual(r.blocks[1].type, 'image'); assert.strictEqual(r.blocks[1].source.media_type, 'image/png');
    assert.deepStrictEqual(r.named, ['plan.pdf (PDF)', 'yard.png (photo)']);
    assert.deepStrictEqual(r.skipped, ["gone.pdf (couldn't download)"]);
    assert.match(r.summary, /READ/);
  });
  const none = await PF.fileBlocks(sb, []);
  t('no stored files: nothing to show', () => { assert.strictEqual(none.blocks.length, 0); assert.strictEqual(none.summary, ''); });
  console.log(failures ? `\n${failures} failed` : '\nall unread-attachment checks passed');
  process.exit(failures ? 1 : 0);
})();
