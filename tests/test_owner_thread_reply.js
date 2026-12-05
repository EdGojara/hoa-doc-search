// tests/test_owner_thread_reply.js — an owner-instructed reply goes in the original thread, from the teammate's own
// mailbox, copying only the owner when he asked, and never for a former client. Injected fakes; nothing is sent.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const T = require('../lib/team/owner_thread_reply');
const OWNER = require('../lib/auth/owner_email').OWNER_EMAIL;

let pass = 0; let fail = 0;
const check = async (name, fn) => { try { await fn(); pass++; console.log('  ✓ ' + name); } catch (e) { fail++; console.log('  ✗ ' + name + '\n      ' + e.message); } };

const AMANDA = 'amanda@example.test';
const gs = { AMANDA_MAILBOX: AMANDA, ED_MAILBOX: 'ed@example.test', personaMailbox: () => null };
const INBOUND = { id: '11111111-1111-4111-8111-111111111111', mailbox: AMANDA, direction: 'inbound', internet_message_id: '<m1@x>', conversation_id: 'conv1',
  sender_email: 'staffer@example.test', sender_name: 'Martha Example', subject: 'Fw: Fence replacement', body_full: 'Please see below and advise', community_id: '22222222-2222-4222-8222-222222222222' };
const SOURCE = { channel: 'owner_chat', session_id: 's', message_uuid: 'u', line_sha256: 'a'.repeat(64) };
const ins = (words, extra = {}) => ({ kind: 'owner_instruction', persona: 'amanda', objective_id: 'obj1', request: 'Reply on the fence question', instructions: [{ instruction: words, source: SOURCE }], params: { inbound_email_id: INBOUND.id }, ...extra });

function fakeDb(row = INBOUND) {
  const q = (table) => {
    const b = { _t: table, select() { return b; }, eq() { return b; }, limit() { return Promise.resolve({ data: [], error: null }); }, maybeSingle() { return Promise.resolve({ data: table === 'email_messages' ? row : null, error: null }); } };
    return b;
  };
  return { from: q };
}
const allowed = { canDo: async () => ({ allowed: true }) };
const CA = { screen: () => [] };
const engine = { answer: async () => ({ ok: true, resolved: true, needs: [], answer: 'Hi Martha,\n\nSection 2.27 requires good neighbor style.\n\nThank you,\nAmanda', evidence: [{ doc: 'Declaration 2.27' }] }) };
const base = { graphSend: gs, correspondence: CA, lifecycle: allowed, engine, anthropic: {}, sendCheck: async () => ({ ok: true, needs_reply: true, issues: [] }), dryRun: true };

(async () => {
  console.log('\nowner thread reply');
  await check('spec needs the email being answered, and no hand-set Cc or Bcc', () => {
    assert.throws(() => T.validateSpec({ params: {} }), /inbound_email_id/);
    assert.throws(() => T.validateSpec({ params: { inbound_email_id: INBOUND.id, cc: 'x@y.z' } }), /cc/i);
    T.validateSpec({ params: { inbound_email_id: INBOUND.id } });
  });
  await check('dry run: replies to the sender from her own mailbox, owner copied when he asked', async () => {
    const r = await T.reply(fakeDb(), ins("Have Amanda reply to Martha's original email, copying me."), base);
    assert.strictEqual(r.would_send, true, JSON.stringify(r));
    assert.strictEqual(r.from, AMANDA); assert.strictEqual(r.to, INBOUND.sender_email); assert.deepStrictEqual(r.cc, [OWNER]);
  });
  await check('no Cc when the owner did not ask to be copied', async () => {
    const r = await T.reply(fakeDb(), ins("Have Amanda reply to Martha's email."), base);
    assert.deepStrictEqual(r.cc, []);
  });
  await check('refused when the owner did not name the sender', async () => {
    const r = await T.reply(fakeDb(), ins('Have Amanda reply to that email.'), base);
    assert.strictEqual(r.refused, true);
  });
  await check('refused when the email is not in her own mailbox', async () => {
    const r = await T.reply(fakeDb({ ...INBOUND, mailbox: 'someone.else@example.test' }), ins("Reply to Martha's email."), base);
    assert.strictEqual(r.refused, true); assert.match(r.error, /own mailbox/);
  });
  await check('a former client gets no correspondence (lifecycle is the one source)', async () => {
    const r = await T.reply(fakeDb(), ins("Reply to Martha's email."), { ...base, lifecycle: { canDo: async (svc) => (assert.strictEqual(svc, 'correspondence'), { allowed: false, reason: 'Bedrock stopped managing X' }) } });
    assert.strictEqual(r.refused, true); assert.match(r.error, /stopped managing/);
  });
  await check('unresolved with nothing named is not sent', async () => {
    const r = await T.reply(fakeDb(), ins("Reply to Martha's email."), { ...base, engine: { answer: async () => ({ ok: true, resolved: false, needs: [], answer: 'x' }) } });
    assert.strictEqual(r.held, true); assert.ok(!r.would_send);
  });
  await check('an open item goes to the send check as held, and its refusal holds the reply', async () => {
    let seen = null;
    const r = await T.reply(fakeDb(), ins("Reply to Martha's email."), { ...base, engine: { answer: async () => ({ ok: true, resolved: false, needs: ['Annie to confirm condition 2'], answer: 'Hi Martha, ... I am confirming condition 2 with Annie.' }) },
      sendCheck: async (x) => { seen = x.held; return { ok: false, needs_reply: true, issues: ['decides the open item'] }; } });
    assert.match(String(seen), /Annie to confirm/); assert.strictEqual(r.held, true);
  });
  await check('a failed send check holds it', async () => {
    const r = await T.reply(fakeDb(), ins("Reply to Martha's email."), { ...base, sendCheck: async () => ({ ok: false, needs_reply: true, issues: ['wrong'] }) });
    assert.strictEqual(r.held, true);
  });
  await check('the reply engine copies no one but the owner', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'amanda', 'auto_reply.js'), 'utf8');
    assert.ok(/copies no one but the owner/.test(src));
    assert.ok(/setCc\(mailbox, rec\.graph_draft_id/.test(src), 'the Cc is set on the reply draft itself');
  });
  await check('a covenant citation counts as evidence when the section is in the documents read', () => {
    const { verifyEvidence } = require('../lib/team/answer_engine');
    const corpus = 'SECTION 2.27 LOT PRIVACY FENCES. Six foot high wood fences ... **SECTION 2.28 FENCE MAINTENANCE.** All fences';
    const r = verifyEvidence([{ reference: 'Declaration Section 2.27' }, { reference: 'Declaration § 2.28' }, { reference: 'Declaration Section 2.2' }, { reference: 'Section 2.29' }], corpus);
    assert.deepStrictEqual(r.kept.map((e) => e.reference), ['Declaration Section 2.27', 'Declaration § 2.28']);
    assert.deepStrictEqual(r.dropped.map((e) => e.reference), ['Declaration Section 2.2', 'Section 2.29'], 'a section not read, or a prefix of one, is not evidence');
  });
  await check('owner_instructions runs it', () => {
    const OI = require('../lib/team/owner_instructions');
    assert.strictEqual(typeof OI.ACTIONS.thread_reply, 'function');
  });
  console.log(`\nowner_thread_reply: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
