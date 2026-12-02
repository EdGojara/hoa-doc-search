// tests/test_staff_send_rules_all_teammates.js  (Ed 2026-12-02)
// "Exclude internal database IDs, UUIDs, run IDs and technical implementation details from ordinary staff emails.
// Preserve legitimate business identifiers such as homeowner account numbers, invoice numbers and payment confirmation
// numbers when relevant ... Preserve the correct recipients and copies." Applied by the ONE internal send gate
// (lib/amanda/internal_replies.handleInternal) to every teammate. Synthetic data only. Offline.
const assert = require('assert');
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost:1';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'test';
process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'test';
const IR = require('../lib/amanda/internal_replies');
const SR = require('../lib/email/staff_send_rules');
const gs = require('../lib/email/graph_send');

let failed = 0; const queue = [];
const check = (name, fn) => queue.push([name, fn]);

const STAFF = 'staffer@bedrocktx.com';
// A minimal store: the sender is an active staff member; everything else reads empty.
const db = () => ({ from: () => { const q = { select: () => q, eq: () => q, ilike: () => q, in: () => q, lt: () => q, gte: () => q, order: () => q, limit: () => q, update: () => q,
  single: async () => ({ data: { extracted: {} }, error: null }), maybeSingle: async () => ({ data: null, error: null }),
  then: (res) => Promise.resolve({ data: [{ email: STAFF, role: 'staff', is_active: true }], error: null, count: 0 }).then(res) }; return q; } });
const okCheck = async () => ({ ok: true, needs_reply: true, supported: true, no_commitments: true, courteous: true, responsive: true, focused: true, issues: [] });
const inbound = (mailbox, over = {}) => ({ id: 'in1', mailbox, direction: 'inbound', classification: 'internal', sender_email: STAFF, sender_name: 'Staff Member', subject: 'Account question',
  body_full: 'Hi, can you confirm the payment on account 1006866876?', received_at: '2026-12-02T15:00:00Z', recipients: [mailbox],
  extracted: { recipients: { to: [{ address: mailbox }], cc: [{ address: 'manager@bedrocktx.com' }, { address: 'amanda@bedrocktx.com' }], bcc: [], complete: true } }, ...over });
const run = (persona, body, extra = {}) => {
  const mailbox = persona === 'amanda' ? gs.AMANDA_MAILBOX : gs.personaMailbox(persona);
  const sent = []; const held = [];
  const deps = { aiMailboxes: new Set(), sendCheck: okCheck, reviseDraft: extra.revise || (async () => null), thread: { messages: [], current: { recipients: { to: [], cc: [], bcc: [], complete: false }, quoted: [] } },
    heldReplies: { recordHeld: async (_s, a) => { held.push(a); return {}; }, queueForApproval: async (_s, a) => { held.push(a); return { action: 'queued' }; } },
    autoReply: { execute: async (a) => { sent.push(a); return { status: 'sent' }; } } };
  return IR.handleInternal({ supabase: db(), inbound: inbound(mailbox, extra.inbound || {}), draft: { body, persona, cc: extra.cc || [] }, deps }).then((r) => ({ r, sent, held }));
};

check('rules: uuids, system fields, short internal ids and technical detail are flagged; business identifiers are kept', () => {
  assert.ok(SR.bodyIssues('Updated 3d33d6bf-1234-4abc-8def-0123456789ab.').length);
  assert.ok(SR.bodyIssues('I set the property_id.').length);
  assert.ok(SR.bodyIssues('See draft 1f2e3d4c.').length);
  assert.ok(SR.bodyIssues('The answer engine ran and wrote to supabase.').length);
  for (const ok of ['Account 1006866876 shows the $350 check #620695.', 'Invoice #4f3a2b1c is in Payables.', 'Payment confirmation 9a8b7c6d2e was received.', 'Receipt number 7a7b7c7d is on file.', 'Check number 620694 for $900.']) assert.deepStrictEqual(SR.bodyIssues(ok), [], ok);
});

check('every teammate: a reply with a uuid is redrafted, never sent as written; if it still has one it is held', async () => {
  for (const persona of ['amanda', 'kat', 'emma', 'annie', 'reese']) {
    const { r, sent } = await run(persona, `Hi, I am reviewing receipt 3d33d6bf-1234-4abc-8def-0123456789ab and will reply here.`);
    assert.strictEqual(r.action, 'review', persona); assert.ok(r.reasons.some((x) => /raw_system_id/.test(x)), persona); assert.strictEqual(sent.length, 0, persona);
    const fixed = await run(persona, `Hi, I am reviewing receipt 3d33d6bf-1234-4abc-8def-0123456789ab and will reply here.`, { revise: async () => 'Hi, I am reviewing the $350 check #620695 for account 1006866876 and will reply here.' });
    assert.strictEqual(fixed.r.action, 'sent', persona); assert.ok(/check #620695/.test(fixed.sent[0].draft.body) && !/3d33d6bf/.test(fixed.sent[0].draft.body), persona);
  }
});

check('every teammate: account, invoice and confirmation numbers pass; reply-all keeps the original To and Cc (alias resolved, never the own mailbox)', async () => {
  const { r, sent } = await run('kat', 'Hi, for account 1006866876 I am checking invoice #392131 against payment confirmation 9a8b7c6d2e and will reply here.');
  assert.strictEqual(r.action, 'sent');
  assert.deepStrictEqual(sent[0].draft.cc.sort(), ['amandaalbright@bedrocktx.com', 'manager@bedrocktx.com'].sort(), 'the original Cc is kept even when the draft has none');
  const a = await run('amanda', 'Hi, I am checking invoice #392131 and will reply here.');
  assert.strictEqual(a.r.action, 'sent'); assert.deepStrictEqual(a.sent[0].draft.cc, ['manager@bedrocktx.com'], 'Amanda never copies herself (alias resolved)');
  const ext = await run('kat', 'Hi, I am checking invoice #392131 and will reply here.', { inbound: { extracted: { recipients: { to: [{ address: gs.KAT_MAILBOX }], cc: [{ address: 'vendor@example.com' }], bcc: [], complete: true } } } });
  assert.ok(ext.r.action !== 'sent' || ext.sent[0].draft.cc.includes('vendor@example.com') === false, 'never reply-all to someone outside Bedrock from the internal gate');
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); console.log(`  ok  ${name}`); }
    catch (e) { failed++; console.log(`  FAIL ${name}: ${e.message.split('\n').join(' | ')} @ ${String(e.stack || '').split('\n').find((l) => /test_staff_send_rules_all/.test(l)) || ''}`); }
  }
  console.log(failed ? `\n${failed} failed` : `\nall ${queue.length} passed`);
  process.exit(failed ? 1 : 0);
})();
