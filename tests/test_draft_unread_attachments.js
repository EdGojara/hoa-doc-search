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
  assert.match(src, /careful: careful \|\| hardFlag \|\| attachUnread\.length > 0, attachments_unread: attachUnread/);
  assert.match(src, /Not read by the drafter: \$\{attachUnread\.join\(', '\)\}/);
  assert.match(policy, /draft\.careful\) fail\('draft_careful'\)/);
});

t('attachments that could not be loaded at all are unread too', () => {
  assert.match(src, /if \(email\.has_attachments\) attachUnread\.push\('the attachments on this message \(they could not be loaded\)'\)/);
});

console.log(failures ? `\n${failures} failed` : '\nall unread-attachment checks passed');
process.exit(failures ? 1 : 0);
