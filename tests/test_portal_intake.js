// Portal messages and Claire chat handoffs enter the Communications hub directly (Ed 2026-12-04).
// lib/comms/portal_intake. Invented data and a fake database only.
const assert = require('assert');
const PI = require('../lib/comms/portal_intake');

let failures = 0;
async function check(name, fn) { try { await fn(); console.log('  ok  ' + name); } catch (e) { failures++; console.log('  FAIL ' + name + ': ' + e.message); } }

// rows: email_messages rows already present. failInsert: the hub insert errors.
function fakeDb({ rows = [], failInsert = false } = {}) {
  const inserts = [];
  const from = (table) => {
    const st = { table, filters: [] };
    const api = {
      select() { return api; }, eq(c, v) { st.filters.push([c, v]); return api; }, order() { return api; }, limit() { return api; },
      insert(row) { st.insert = row; inserts.push([table, row]); return api; },
      single() {
        if (st.insert && failInsert) return Promise.resolve({ data: null, error: { message: 'permission denied' } });
        return Promise.resolve({ data: { id: `${table}-${inserts.length}` }, error: null });
      },
      then(res, rej) {
        const data = table === 'email_messages' ? rows.filter((r) => st.filters.every(([c, v]) => r[c] === v)) : [];
        return Promise.resolve({ data, error: null }).then(res, rej);
      },
    };
    return api;
  };
  return { from, inserts };
}
const held = [];
const heldReplies = { recordHeld: async (_db, a) => { held.push(a); return { objective_id: 'obj-1', created: true }; } };
const base = { threadId: 't-1', messageId: 'm-1', sender: { email: 'Owner@Example.com', name: 'Pat Owner' }, subject: 'Pool tag', body: 'How do I get a pool tag?', communityId: 'c-1', propertyId: 'p-1', contactId: 'k-1' };

(async () => {
  await check('buildRow: channel, ids, verified resolution, inbound, needs review', () => {
    const r = PI.buildRow(base);
    assert.strictEqual(r.mailbox, 'portal');
    assert.strictEqual(r.conversation_id, 'portal-thread:t-1');
    assert.strictEqual(r.internet_message_id, 'portal-message:m-1');
    assert.strictEqual(r.sender_email, 'owner@example.com');
    assert.strictEqual(r.direction, 'inbound');
    assert.strictEqual(r.triage_status, 'needs_review');
    assert.strictEqual(r.resolution_confidence, 'high');
    assert.strictEqual(r.record_ownership, 'association_record');
    assert.strictEqual(r.extracted.portal_thread_id, 't-1');
  });
  await check('buildRow: attachments flag the row and name the files; none means no flag', () => {
    const r = PI.buildRow({ ...base, attachments: [{ filename: 'Site Plan.pdf' }, { filename: 'photo.jpg' }] });
    assert.strictEqual(r.has_attachments, true);
    assert.deepStrictEqual(r.extracted.attachment_names, ['Site Plan.pdf', 'photo.jpg']);
    const n = PI.buildRow({ ...base });
    assert.strictEqual(n.has_attachments, false); assert.ok(!('attachment_names' in n.extracted));
  });
  await check('buildRow refuses without thread or message id', () => { assert.throws(() => PI.buildRow({ ...base, messageId: null })); });

  await check('new message: classified once, routed, recorded, Amanda item opened', async () => {
    held.length = 0; let calls = 0;
    const db = fakeDb();
    const r = await PI.recordPortalMessage(db, { ...base, deps: { heldReplies, classify: async () => { calls++; return { classification: 'homeowner_request', classification_confidence: 'high', priority: 'normal', summary: 'Pool tag request' }; } } });
    assert.strictEqual(calls, 1);
    assert.strictEqual(r.persona, 'claire');
    const [, row] = db.inserts.find(([t]) => t === 'email_messages');
    assert.strictEqual(row.classification, 'homeowner_request');
    assert.strictEqual(held.length, 1);
    assert.strictEqual(held[0].kind, 'portal');
    assert.strictEqual(held[0].persona, 'claire');
  });

  await check('a signed-in homeowner is never filed as spam or vendor mail', async () => {
    const db = fakeDb();
    await PI.recordPortalMessage(db, { ...base, deps: { heldReplies, classify: async () => ({ classification: 'spam', is_spam: true }) } });
    const [, row] = db.inserts.find(([t]) => t === 'email_messages');
    assert.strictEqual(row.classification, 'homeowner_request');
    assert.notStrictEqual(row.persona, 'general');
  });

  await check('reply: reuses the conversation classification and teammate, no model call', async () => {
    let calls = 0;
    const db = fakeDb({ rows: [{ id: 'e-0', mailbox: 'portal', conversation_id: 'portal-thread:t-1', classification: 'acc_request', classification_confidence: 'high', persona: 'annie' }] });
    const r = await PI.recordPortalMessage(db, { ...base, messageId: 'm-2', isReply: true, deps: { heldReplies, classify: async () => { calls++; return {}; } } });
    assert.strictEqual(calls, 0);
    assert.strictEqual(r.persona, 'annie');
    const [, row] = db.inserts.find(([t]) => t === 'email_messages');
    assert.ok(/^Re: /.test(row.subject));
  });

  await check('idempotent: the same portal message is never recorded twice', async () => {
    const db = fakeDb({ rows: [{ id: 'e-9', mailbox: 'portal', internet_message_id: 'portal-message:m-1', persona: 'claire' }] });
    const r = await PI.recordPortalMessage(db, { ...base, deps: { heldReplies, classify: async () => ({}) } });
    assert.strictEqual(r.existing, true);
    assert.strictEqual(db.inserts.length, 0);
  });

  await check('model failure still records the message (heuristic), never drops it', async () => {
    const db = fakeDb();
    const r = await PI.recordPortalMessage(db, { ...base, deps: { heldReplies, classify: async () => { throw new Error('overloaded'); } } });
    assert.ok(r.email_id);
  });

  await check('hub write failure throws (the route then withdraws the portal row)', async () => {
    const db = fakeDb({ failInsert: true });
    await assert.rejects(() => PI.recordPortalMessage(db, { ...base, deps: { heldReplies, classify: async () => ({ classification: 'homeowner_request' }) } }), /hub record not written/);
  });

  await check('chat handoff: Claire, high priority, transcript kept, Amanda item opened', async () => {
    held.length = 0;
    const db = fakeDb();
    const r = await PI.recordChatHandoff(db, { sessionId: 's-1', reason: 'wants a person', visitor: { name: 'Pat', email: 'p@example.com' }, communityId: 'c-1', transcript: [{ speaker: 'visitor', text: 'Can I talk to someone?' }], deps: { heldReplies, lifecycle: { canDo: async () => ({ allowed: true }) } } });
    assert.ok(r.email_id);
    const [, row] = db.inserts.find(([t]) => t === 'email_messages');
    assert.strictEqual(row.persona, 'claire');
    assert.strictEqual(row.priority, 'high');
    assert.ok(row.body_full.includes('Can I talk to someone?'));
    assert.strictEqual(row.conversation_id, 'claire-chat:s-1');
    assert.strictEqual(held[0].kind, 'portal');
  });

  await check('chat handoff for a former client association: nothing routed, no Amanda item', async () => {
    held.length = 0;
    const db = fakeDb();
    const r = await PI.recordChatHandoff(db, { sessionId: 's-2', reason: 'help', communityId: 'c-gone', deps: { heldReplies, lifecycle: { canDo: async () => ({ allowed: false }) } } });
    assert.strictEqual(r.skipped, 'former_client'); assert.strictEqual(db.inserts.length, 0); assert.strictEqual(held.length, 0);
  });

  console.log(failures ? `\n${failures} FAILED` : '\nall portal intake checks passed');
  process.exit(failures ? 1 : 0);
})();
