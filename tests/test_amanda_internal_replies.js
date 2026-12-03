// Amanda's standing authority for internal correspondence (lib/amanda/internal_replies).
// Invented data only.
const assert = require('assert');
const IR = require('../lib/amanda/internal_replies');

let failures = 0;
async function check(name, fn) { try { await fn(); console.log('  ok  ' + name); } catch (e) { failures++; console.log('  FAIL ' + name + ': ' + e.message); } }

const AMANDA = 'amanda-test@bedrocktx.com';
const graphSend = { AMANDA_MAILBOX: AMANDA };
function fakeDb({ users = [], autoReplies = 0 } = {}) {
  const updates = [];
  const q = (table) => {
    const st = { table, filters: [] };
    const api = {
      select(cols, o) { st.head = o && o.head; return api; }, ilike(c, v) { st.filters.push([c, v]); return api; }, eq(c, v) { st.filters.push([c, v]); return api; },
      gte() { return api; }, limit() { return api; },
      single() { return Promise.resolve({ data: { extracted: {} }, error: null }); },
      update(p) { updates.push([table, p]); return { eq: () => Promise.resolve({ error: null }) }; },
      then(res) {
        if (table === 'user_profiles') { const e = (st.filters.find((f) => f[0] === 'email') || [])[1]; return Promise.resolve({ data: users.filter((u) => u.email === e), error: null }).then(res); }
        if (table === 'outbound_email_drafts') return Promise.resolve({ count: autoReplies, error: null }).then(res);
        return Promise.resolve({ data: [], error: null }).then(res);
      },
    };
    return api;
  };
  return { from: q, updates };
}
const inbound = (o = {}) => ({ id: 'm1', mailbox: AMANDA, direction: 'inbound', classification: 'internal', sender_email: 'staffer@bedrocktx.com', sender_name: 'Pat Staffer',
  subject: 'Re: deposits', body_full: 'Please check again; I made some deposits.', conversation_id: 'c1', internet_message_id: '<x@y>', ...o });
const draft = { body: 'Hi Pat, thank you. Could you send the deposit confirmations so Kat can match them?', persona: 'amanda', careful: false };
const STAFF = [{ email: 'staffer@bedrocktx.com', role: 'staff', is_active: true }];
const okCheck = async () => ({ ok: true, needs_reply: true, issues: [] });
function deps(o = {}) {
  const sent = [];
  return { sent, graphSend, aiMailboxes: new Set(['kat-test@bedrocktx.com']), sendCheck: okCheck, autoReply: { execute: async (a) => { sent.push(a); return { status: 'sent' }; } }, ...o };
}

(async () => {
  console.log('amanda internal replies');

  await check('an active staff member gets Amanda\'s reply through the existing receipt machinery, once', async () => {
    const d = deps();
    const r = await IR.handleInternal({ supabase: fakeDb({ users: STAFF }), inbound: inbound(), draft, env: {}, deps: d });
    assert.strictEqual(r.action, 'sent');
    assert.strictEqual(d.sent.length, 1);
    assert.strictEqual(d.sent[0].decision.class, 'EXECUTE');
    assert.strictEqual(d.sent[0].decision.sender_kind, 'staff');
    assert.strictEqual(d.sent[0].draft.body, draft.body);
  });

  await check('not sent: an outside sender, an inactive or unknown staff address, a system sender', async () => {
    for (const [who, users] of [['someone@example.com', STAFF], ['former@bedrocktx.com', [{ email: 'former@bedrocktx.com', role: 'staff', is_active: false }]], ['nobody@bedrocktx.com', []], ['no-reply@bedrocktx.com', STAFF]]) {
      const d = deps();
      const r = await IR.handleInternal({ supabase: fakeDb({ users }), inbound: inbound({ sender_email: who }), draft, env: {}, deps: d });
      assert.strictEqual(r.action, 'review', who); assert.strictEqual(d.sent.length, 0, who);
    }
  });

  await check('coordinating restricted topics is routine; a reply that authorizes or executes one stays with a person', async () => {
    for (const t of ['Please approve the payment to the vendor', 'Can you post the entry today?', 'Should we write off the balance?', 'Can we sign the contract with the vendor?', 'A question about her salary']) {
      const d = deps();
      const r = await IR.handleInternal({ supabase: fakeDb({ users: STAFF }), inbound: inbound({ body_full: t }), draft, env: {}, deps: d });
      assert.strictEqual(r.action, 'sent', t);   // the colleague asked about it; Amanda coordinates
    }
    for (const body of ['Hi Pat, I have approved the payment to the vendor.', 'Hi Pat, I just posted the charge and issued the refund.', 'Hi Pat, go ahead and release the payment.', 'Hi Pat, we will sign the contract tomorrow.', 'Hi Pat, the routing number is below.', 'Hi Pat, in my legal opinion the board can do this.']) {
      const d = deps();
      const r = await IR.handleInternal({ supabase: fakeDb({ users: STAFF }), inbound: inbound(), draft: { ...draft, body }, env: {}, deps: d });
      assert.strictEqual(r.action, 'review', body); assert.strictEqual(d.sent.length, 0, body);
    }
    assert.deepStrictEqual(IR.restrictedTopics('Payments are approved by Ed in Payables; I have sent it to Kat to prepare for his approval.'), []);
    assert.deepStrictEqual(IR.restrictedTopics('Thanks, I deposited the checks. The contract renewal is on the board agenda.'), []);
    assert.deepStrictEqual(IR.restrictedTopics('The contract was signed by the board last week.'), []);   // reporting is routine; the send check verifies it is true
  });

  await check('the send check decides: unsupported claims or a curt tone stay drafts; no reply needed is handled silently', async () => {
    const d1 = deps({ sendCheck: async () => ({ ok: false, needs_reply: true, issues: ['claims the check was deposited'] }) });
    const r1 = await IR.handleInternal({ supabase: fakeDb({ users: STAFF }), inbound: inbound(), draft, env: {}, deps: d1 });
    assert.deepStrictEqual([r1.action, r1.reasons, d1.sent.length], ['review', ['claims the check was deposited'], 0]);
    const db = fakeDb({ users: STAFF });
    const d2 = deps({ sendCheck: async () => ({ ok: true, needs_reply: false, issues: ['thank-you only'] }) });
    const r2 = await IR.handleInternal({ supabase: db, inbound: inbound({ body_full: 'Thanks!' }), draft, env: {}, deps: d2 });
    assert.strictEqual(r2.action, 'no_reply_needed'); assert.strictEqual(d2.sent.length, 0);
    assert.ok(db.updates.some(([t, p]) => t === 'email_messages' && p.triage_status === 'handled'), 'marked handled, no acknowledgement sent');
  });

  await check('AI teammates: answered, but never an automatic reply and never past the per-conversation loop cap', async () => {
    const d = deps();
    const r = await IR.handleInternal({ supabase: fakeDb(), inbound: inbound({ sender_email: 'kat-test@bedrocktx.com' }), draft, env: {}, deps: d });
    assert.strictEqual(r.action, 'sent'); assert.strictEqual(d.sent[0].decision.sender_kind, 'ai');
    const d2 = deps();
    const r2 = await IR.handleInternal({ supabase: fakeDb({ autoReplies: IR.LOOP_CAP }), inbound: inbound({ sender_email: 'kat-test@bedrocktx.com' }), draft, env: {}, deps: d2 });
    assert.deepStrictEqual([r2.action, r2.reasons, d2.sent.length], ['review', ['ai_loop_guard'], 0]);
    const d3 = deps();
    const r3 = await IR.handleInternal({ supabase: fakeDb({ users: STAFF }), inbound: inbound({ subject: 'Automatic reply: deposits' }), draft, env: {}, deps: d3 });
    assert.deepStrictEqual([r3.action, d3.sent.length], ['no_reply_needed', 0]);
  });

  await check('careful drafts go to the send check WITH what Amanda held; they send only if the check passes', async () => {
    let seen = null;
    const d = deps({ sendCheck: async (a) => { seen = a.held; return { ok: true, needs_reply: true, issues: [] }; } });
    const r = await IR.handleInternal({ supabase: fakeDb({ users: STAFF }), inbound: inbound(), draft: { ...draft, careful: true, review_hint: 'staff assist: 1 held for a human' }, env: {}, deps: d });
    assert.deepStrictEqual([r.action, seen], ['sent', 'staff assist: 1 held for a human']);
    const d2 = deps({ sendCheck: async () => ({ ok: false, needs_reply: true, supported: true, no_commitments: false, courteous: true, issues: ['decides the held part'] }) });
    const r2 = await IR.handleInternal({ supabase: fakeDb({ users: STAFF }), inbound: inbound(), draft: { ...draft, careful: true }, env: {}, deps: d2 });
    assert.deepStrictEqual([r2.action, d2.sent.length], ['review', 0]);
    assert.match(IR.checkPrompt({ inbound: inbound(), thread: 't', draft: 'd', held: 'X' }), /must leave that part to a person/);
  });

  await check('scope: only internal mail delivered to Amanda; the off switch and an empty draft never send', async () => {
    for (const [o, env, dr] of [[{ classification: 'homeowner_request' }, {}, draft], [{ mailbox: 'claire-test@bedrocktx.com' }, {}, draft], [{}, { AMANDA_INTERNAL_REPLIES: 'off' }, draft], [{}, {}, { body: '' }]]) {
      const d = deps();
      const r = await IR.handleInternal({ supabase: fakeDb({ users: STAFF }), inbound: inbound(o), draft: dr, env, deps: d });
      assert.notStrictEqual(r.action, 'sent'); assert.strictEqual(d.sent.length, 0);
    }
  });

  await check('a duplicate claim is not a second reply', async () => {
    const d = deps({ autoReply: { execute: async () => ({ skipped: 'already_claimed' }) } });
    const r = await IR.handleInternal({ supabase: fakeDb({ users: STAFF }), inbound: inbound(), draft, env: {}, deps: d });
    assert.strictEqual(r.action, 'skipped');
  });

  await check('send-check parsing fails closed on anything unreadable', async () => {
    assert.strictEqual(IR.parseCheck('not json'), null);
    assert.strictEqual(IR.parseCheck('{"needs_reply":true}'), null);
    assert.deepStrictEqual(IR.parseCheck('```json\n{"needs_reply":true,"supported":true,"no_commitments":true,"courteous":false,"responsive":true,"issues":["curt"]}\n```').ok, false);
    assert.strictEqual(IR.parseCheck('{"needs_reply":true,"supported":true,"no_commitments":true,"courteous":true,"responsive":false,"issues":["answers an earlier question"]}').ok, false);
    assert.strictEqual(IR.parseCheck('{"needs_reply":true,"supported":true,"no_commitments":true,"courteous":true}'), null);   // a missing criterion fails closed
    const r = await IR.sendCheck({ inbound: inbound(), thread: 'x', draft: 'y' }, { client: { messages: { create: async () => { throw new Error('down'); } } } });
    assert.strictEqual(r.ok, false);
  });

  await check('one revision: a curt or unsupported draft is rewritten from the thread and sent only if the fresh check passes', async () => {
    let calls = 0;
    const checker = async ({ draft: body }) => { calls += 1; return body === 'REVISED' ? { ok: true, needs_reply: true, supported: true, no_commitments: true, courteous: true, issues: [] } : { ok: false, needs_reply: true, supported: false, no_commitments: true, courteous: true, issues: ['claims a deposit'] }; };
    const d = deps({ sendCheck: checker, reviseDraft: async () => 'REVISED' });
    const r = await IR.handleInternal({ supabase: fakeDb({ users: STAFF }), inbound: inbound(), draft, env: {}, deps: d });
    assert.deepStrictEqual([r.action, calls, d.sent[0].draft.body, d.sent[0].decision.revised], ['sent', 2, 'REVISED', true]);
    const d2 = deps({ sendCheck: async () => ({ ok: false, needs_reply: true, supported: false, no_commitments: true, courteous: true, issues: ['still unsupported'] }), reviseDraft: async () => 'STILL BAD' });
    const r2 = await IR.handleInternal({ supabase: fakeDb({ users: STAFF }), inbound: inbound(), draft, env: {}, deps: d2 });
    assert.deepStrictEqual([r2.action, d2.sent.length], ['review', 0]);
    let revisedAsked = false;
    const d3 = deps({ sendCheck: async () => ({ ok: false, needs_reply: true, supported: true, no_commitments: false, courteous: true, issues: ['promises a refund'] }), reviseDraft: async () => { revisedAsked = true; return 'X'; } });
    const r3 = await IR.handleInternal({ supabase: fakeDb({ users: STAFF }), inbound: inbound(), draft, env: {}, deps: d3 });
    assert.deepStrictEqual([r3.action, revisedAsked, d3.sent.length], ['review', false, 0]);   // a commitment is never revised into a send
  });

  await check('send check: an answer that copies the template comments is read; a cut-off or garbled answer is retried once, then a gate error', async () => {
    const good = '{"needs_reply": true,   // false for a thank-you\n "supported": true, // ok\n "no_commitments": true,\n "courteous": true,\n "responsive": true,\n "focused": true,\n "issues": []}';
    assert.strictEqual(IR.parseCheck(good).ok, true);
    const client = (answers) => { let n = 0; const seen = []; return { seen, messages: { create: async (a) => { seen.push(a); const t = answers[n++]; if (t instanceof Error) throw t; return { stop_reason: t === 'CUT' ? 'max_tokens' : 'end_turn', content: [{ type: 'text', text: t === 'CUT' ? '{"needs_reply": true, "supported": tr' : t }] }; } } }; };
    const args = { inbound: inbound(), thread: 'x', draft: 'y'.repeat(9000), evidence: 'z'.repeat(15000), name: 'Kat' };
    const c1 = client(['CUT', good]);
    const r1 = await IR.sendCheck(args, { client: c1 });
    assert.deepStrictEqual([r1.ok, c1.seen.length, !!r1.gate_error], [true, 2, false]);
    assert.ok(c1.seen[0].max_tokens >= 1500, 'room for a long answer');
    assert.ok(c1.seen[0].messages[0].content.includes('y'.repeat(9000)) && c1.seen[0].messages[0].content.includes('z'.repeat(15000)), 'a long reply and its records are checked whole');
    const c2 = client(['CUT', new Error('overloaded')]);
    const r2 = await IR.sendCheck(args, { client: c2 });
    assert.deepStrictEqual([r2.ok, r2.gate_error, c2.seen.length], [false, true, 2]);
  });

  await check('a gate error is deferred to the teammate (retry), never sent and never queued for a person', async () => {
    const held = { failed: [], queued: [] };
    const heldReplies = { recordHeld: async (_s, a) => { held.failed.push(a.kind); return {}; }, queueForApproval: async () => { held.queued.push(1); return {}; }, closeHeld: async () => ({}) };
    const d = deps({ sendCheck: async () => ({ ok: false, needs_reply: true, gate_error: true, issues: ['send check answer was not readable (cut off at the length limit)'] }), heldReplies });
    const r = await IR.handleInternal({ supabase: fakeDb({ users: STAFF }), inbound: inbound(), draft, env: {}, deps: d });
    assert.deepStrictEqual([r.action, d.sent.length, held.failed, held.queued.length], ['deferred', 0, ['failed'], 0]);
  });

  await check('12/3 (Kat CG 23ff011b): a revision keeps the supported facts; one that swaps them for a vague deferral is not used', async () => {
    const draftText = 'Hi Ed,\nThe October statement for account 3170 is filed and imported.\nThe other two attachments were filed to Canyon Gate as check #620694 receipts.';
    const support = 'statement account 3170 imported; receipts for check 620694 filed';
    const client = (text) => ({ messages: { create: async () => ({ content: [{ text }] }) } });
    const vague = await IR.reviseDraft({ inbound: { sender_name: 'Ed' }, thread: support, draft: draftText, issues: ['tone'] }, { client: client('Hi Ed,\nThe October statement for account 3170 is filed and imported. I will hold off reporting on those here.') });
    assert.strictEqual(vague, null, 'a vague deferral in place of a supported fact is not used');
    const keeps = await IR.reviseDraft({ inbound: { sender_name: 'Ed' }, thread: support, draft: draftText, issues: ['tone'] }, { client: client('Hi Ed,\nThe October statement for account 3170 is filed and imported, and the other two attachments were filed to Canyon Gate as check #620694 receipts.') });
    assert.ok(/#620694/.test(keeps || ''), 'a revision that keeps them is used');
    assert.deepStrictEqual(IR.revisionLosesFacts(draftText, 'Hi Ed,\nThe October statement for account 3170 is filed and imported.', support, ['the reply says the #620694 receipts were filed without a record']), [], 'the sentence the check named may be removed');
  });

  if (failures) { console.log(`${failures} failed`); process.exit(1); }
  console.log('all passed');
})();
