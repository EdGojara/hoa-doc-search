// Ed 2026-12-02: Amanda greets naturally and lets Ed lead. The opening line must never
// carry an operational summary (accomplishments, waiting decisions, approvals).
const assert = require('assert');
const C = require('../lib/amanda/conversation');
(async () => {
  let pass = 0, fail = 0;
  const t = async (name, fn) => { try { await fn(); console.log('  \u2713', name); pass++; } catch (e) { console.log('  \u2717', name, '\n   ', e.message); fail++; } };
  const state = { owner: { name: 'Ed Gojara' }, briefing: { unreported_count: 7, last_conversation: { at: new Date(Date.now() - 5 * 3600e3).toISOString(), summary: 'WV statements' }, status: { result: { status: { counts: { now: 4, waiting: 3, policy: 5 } } } } } };
  let seen = '';
  const fake = { messages: { create: async ({ messages }) => { seen = messages[0].content; return { content: [{ text: 'Good afternoon, Ed. How is your day going?' }] }; } } };
  await t('greeting prompt carries only the clock and time since last spoke, no work facts', async () => {
    const line = await C.openingLine(fake, state, { now: Date.UTC(2026, 11, 2, 20, 0) });
    assert.strictEqual(line, 'Good afternoon, Ed. How is your day going?');
    assert.ok(/afternoon/.test(seen));
    assert.ok(!/finished since then|Decisions of his|that are waiting: \d|WV statements/.test(seen), 'operational facts leaked into the greeting prompt');
    assert.ok(/ONLY a greeting/.test(seen));
  });
  await t('system prompt: let him lead, no unrequested summary, urgent-only exception', async () => {
    const p = C.systemPrompt({ ownerName: 'Ed', channel: 'voice' });
    assert.ok(/HOW A CONVERSATION STARTS/.test(p) && /let him lead/.test(p) && /genuinely urgent/.test(p));
  });
  await t('conversational style (Ed 2026-12-02) stays in every channel prompt', async () => {
    for (const ch of ['voice', 'chat', 'phone']) {
      const p = C.systemPrompt({ ownerName: 'Ed', channel: ch });
      for (const re of [/SOUND LIKE A PERSON, NOT A SPOKESPERSON/, /contractions/, /simple question gets a simple answer/, /Say your piece and stop/, /I see it differently/, /READ THE ROOM/, /never a sales pitch/]) assert.ok(re.test(p), ch + ' missing ' + re);
    }
  });
  await t('fallback greeting is plain when the model fails', async () => {
    const bad = { messages: { create: async () => { throw new Error('down'); } } };
    const line = await C.openingLine(bad, state);
    assert.ok(/^Hi Ed, it's Amanda\.$/.test(line));
  });
  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) process.exit(1);
})();
