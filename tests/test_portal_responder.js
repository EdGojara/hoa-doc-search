// Answering a homeowner's portal message (Ed 2026-12-04): lib/comms/portal_responder and the portal channel of
// lib/amanda/internal_replies.handleExternal. Same authority, role, screen and send check as email; only the
// delivery differs. Invented data and fake databases only.
const assert = require('assert');
// lib/comms/release stand-in (Ed 2026-12-04 release gate): community 'c-real' is a real association not yet released.
const REL_PATH = require.resolve('../lib/comms/release');
require.cache[REL_PATH] = { id: REL_PATH, filename: REL_PATH, loaded: true, exports: {
  released: async (id) => (id === 'c-real' ? { released: false, why: 'not_released' } : { released: true, why: 'released' }), releasedEverywhere: () => false,
} };
const IR = require('../lib/amanda/internal_replies');
const PR = require('../lib/comms/portal_responder');

let failures = 0;
async function check(name, fn) { try { await fn(); console.log('  ok  ' + name); } catch (e) { failures++; console.log('  FAIL ' + name + ': ' + e.message); } }

// ---- handleExternal, portal channel ----
function gateDb({ recentPortalReplies = 0 } = {}) {
  const inserts = []; const updates = [];
  const from = (table) => {
    const st = { table };
    const api = {
      select(c, o) { st.head = o && o.head; return api; }, eq() { return api; }, neq() { return api; }, gte() { return api; }, gt() { return api; }, ilike() { return api; }, is() { return api; }, in() { return api; }, like() { return api; }, order() { return api; }, limit() { return api; },
      maybeSingle() { return Promise.resolve({ data: null, error: null }); },
      single() { return Promise.resolve(st.insert ? { data: { id: `${table}-row` }, error: null } : { data: { extracted: {} }, error: null }); },
      insert(row) { inserts.push([table, row]); st.insert = true; return api; },
      update(p) { updates.push([table, p]); return api; },
      then(res, rej) {
        if (st.head && table === 'email_messages') return Promise.resolve({ count: recentPortalReplies, error: null }).then(res, rej);
        if (st.head) return Promise.resolve({ count: 0, error: null }).then(res, rej);
        return Promise.resolve({ data: [], error: null }).then(res, rej);
      },
    };
    return api;
  };
  return { from, inserts, updates };
}
const AUTH = { id: 'auth-claire-1', persona: 'claire', action_class: 'routine_correspondence', version: 1, granted_via: '658_two_way_homeowner_messaging.sql' };
const portalInbound = (o = {}) => ({ id: 'e-1', mailbox: 'portal', direction: 'inbound', classification: 'homeowner_request', sender_email: 'pat@example.com', sender_name: 'Pat Owner',
  subject: 'Pool tag', body_full: 'How do I get a pool tag?', body_preview: 'How do I get a pool tag?', conversation_id: 'portal-thread:t-1', internet_message_id: 'portal-message:m-1',
  received_at: new Date().toISOString(), community_id: 'c-1', extracted: { channel: 'portal' }, ...o });
const ANSWER = 'Hi Pat,\n\nPool tags are issued at the front office during business hours. Please bring a photo ID and proof of address.\n\nThank you,';
function gateDeps(o = {}) {
  const posted = []; const portalHeld = []; const queued = []; const emailed = []; const opened = [];
  return {
    posted, portalHeld, queued, emailed, opened,
    graphSend: { AMANDA_MAILBOX: 'amanda-test@bedrocktx.com', personaMailbox: (p) => `${p}-test@bedrocktx.com` },
    authority: AUTH, sendCheck: async () => ({ ok: true, needs_reply: true, issues: [] }), thread: { messages: [], current: { quoted: [], recipients: { to: [], cc: [], bcc: [], complete: false } } },
    portalSend: async (a) => { posted.push(a); return { receipt_id: 'msg-out-1', status: 'sent' }; },
    portalHold: async (a) => { portalHeld.push(a); },
    autoReply: { execute: async (a) => { emailed.push(a); return { status: 'sent', receipt_id: 'r' }; }, receiptFor: async () => null },
    heldReplies: { queueForApproval: async (_s, a) => { queued.push(a); return { draft_queue_id: 'dq-1' }; }, recordHeld: async () => ({}), closeHeld: async () => ({}) },
    awaitingReply: { open: async (_s, a) => { opened.push(a); return {}; } },
    ...o,
  };
}
const gate = (o = {}) => { const db = o.db || gateDb(); const d = o.deps || gateDeps(); return IR.handleExternal({ supabase: db, inbound: portalInbound(o.inbound), draft: { body: ANSWER, persona: 'claire', careful: false, ...(o.draft || {}) }, env: {}, deps: d }).then((r) => ({ r, d, db })); };

// ---- responder ----
function responderDb(inbound) {
  const updates = [];
  const from = (table) => {
    const st = { table };
    const api = {
      select() { return api; }, eq() { return api; }, order() { return api; }, limit() { return api; },
      update(p) { updates.push([table, p]); st.update = true; return api; },
      single() { return Promise.resolve({ data: table === 'email_messages' ? inbound : null, error: null }); },
      maybeSingle() { return Promise.resolve({ data: table === 'contacts' ? { preferred_name: 'Pat' } : table === 'communities' ? { name: 'Sample Creek' } : { extracted: inbound.extracted }, error: null }); },
      then(res, rej) { return Promise.resolve({ data: table === 'messages' ? [{ id: 'm-0', direction: 'outbound', sender_display_name: 'Claire', body_text: 'Earlier answer', created_at: '2026-12-01T00:00:00Z' }] : [], error: null }).then(res, rej); },
    };
    return api;
  };
  return { from, updates };
}
function responderDeps(o = {}) {
  const drafts = []; const gates = []; const held = [];
  return {
    drafts, gates, held,
    draftReply: async (a) => { drafts.push(a); return { draftable: true, subject: 'Re: Pool tag', body: ANSWER }; },
    internalReplies: { handleExternal: async (a) => { gates.push(a); const s = await a.deps.portalSend({ inbound: a.inbound, draft: a.draft, decision: { provenance: 'teammate_independent' } }); return { action: 'sent', reasons: [], receipt_id: s.receipt_id }; } },
    postToThread: async (_db, a) => { gates.push(['post', a]); return { message_id: 'msg-9', notification: { sent: true } }; },
    heldReplies: { recordHeld: async (_d, a) => { held.push(a); return {}; } },
    drv: { findOpenCaseForProperty: async () => null, looksLikeDrvResponse: () => false },
    lifecycle: { canDo: async (_s, id) => (id === 'c-gone' ? { allowed: false, reason: 'ended' } : { allowed: true }) },
    ...o,
  };
}

(async () => {
  console.log('portal replies (same gate as email, portal delivery)');

  await check('gate: a routine portal answer is posted to the conversation, not emailed by the mail path, no Draft Queue, no email follow-up chase', async () => {
    const { r, d } = await gate();
    assert.strictEqual(r.action, 'sent', JSON.stringify(r.reasons));
    assert.strictEqual(d.posted.length, 1);
    assert.strictEqual(d.emailed.length, 0);
    assert.strictEqual(d.queued.length, 0);
    assert.strictEqual(d.opened.length, 0);
    assert.strictEqual(d.posted[0].decision.standing_authority.id, AUTH.id);
  });
  await check('gate: without a portal sender a portal row is skipped (email path unchanged)', async () => {
    const d = gateDeps(); delete d.portalSend;
    const { r } = await gate({ deps: d });
    assert.strictEqual(r.action, 'skipped');
  });
  await check('gate: restricted content is held for a person in the hub, never queued as an email', async () => {
    const { r, d } = await gate({ draft: { body: 'Hi Pat,\n\nWe will waive the late fee on your account this time.\n\nThank you,' } });
    assert.strictEqual(r.action, 'review');
    assert.strictEqual(d.posted.length, 0);
    assert.strictEqual(d.portalHeld.length, 1);
    assert.strictEqual(d.queued.length, 0);
  });
  await check('gate: out of Claire\'s role (an ACC request) is held', async () => {
    const { r, d } = await gate({ inbound: { classification: 'acc_request' } });
    assert.strictEqual(r.action, 'review'); assert.strictEqual(d.posted.length, 0);
  });
  await check('gate: loop guard holds after two automatic portal replies in a day', async () => {
    const { r, d } = await gate({ db: gateDb({ recentPortalReplies: 2 }) });
    assert.strictEqual(r.action, 'review'); assert.ok(r.reasons.includes('loop_guard')); assert.strictEqual(d.posted.length, 0);
  });

  await check('triage: an explicit request for a person, enforcement and legal go to a person', () => {
    assert.strictEqual(PR.triagePerson({ email: { body_full: 'Can I please talk to a real person about this?' }, classification: 'homeowner_request' }).draft, false);
    assert.strictEqual(PR.triagePerson({ email: { body_full: 'My neighbor parks on the grass.' }, classification: 'violation_report' }).person, true);
    assert.strictEqual(PR.triagePerson({ email: { body_full: 'Question about my lawyer letter' }, classification: 'legal_privileged' }).person, true);
    assert.strictEqual(PR.triagePerson({ email: { body_full: 'When does the pool open?' }, classification: 'homeowner_request' }).person, false);
    const att = PR.triagePerson({ email: { body_full: 'Here are my fence plans.', has_attachments: true }, classification: 'homeowner_request' });
    assert.strictEqual(att.person, true, 'attached files go to a person'); assert.strictEqual(att.draft, true, 'drafted for that person, never sent');
    assert.strictEqual(PR.triagePerson({ email: { body_full: 'Please have someone call me. Plans attached.', has_attachments: true }, classification: 'homeowner_request' }).draft, false, 'a request for a person still wins');
  });
  await check('respond: before release, a real association gets no AI draft, no gate, no reply (its intake item stands)', async () => {
    const inbound = portalInbound({ body_full: 'When does the pool open?', resolved_property_id: 'p-1', community_id: 'c-real' });
    const db = responderDb(inbound); const d = responderDeps();
    const r = await PR.respond(db, { emailId: 'e-1', threadId: 't-1', messageId: 'm-1', deps: d });
    assert.deepStrictEqual(r.reasons, ['not_released']);
    assert.strictEqual(d.drafts.length, 0); assert.strictEqual(d.gates.length, 0);
  });
  await check('respond: asked for a person -> no AI draft, high priority, Amanda item', async () => {
    const inbound = portalInbound({ body_full: 'I would like to speak to a person please.', resolved_property_id: 'p-1' });
    const db = responderDb(inbound); const d = responderDeps();
    const r = await PR.respond(db, { emailId: 'e-1', threadId: 't-1', messageId: 'm-1', deps: d });
    assert.strictEqual(r.action, 'person');
    assert.strictEqual(d.drafts.length, 0);
    assert.ok(db.updates.some(([t, p]) => t === 'email_messages' && p.priority === 'high'));
    assert.strictEqual(d.held.length, 1);
  });
  await check('respond: routine -> drafted once as the owning teammate with the conversation, gated, posted without a second audit', async () => {
    const inbound = portalInbound({ persona: 'claire', resolved_contact_id: 'k-1', resolved_property_id: 'p-1' });
    const db = responderDb(inbound); const d = responderDeps();
    const r = await PR.respond(db, { emailId: 'e-1', threadId: 't-1', messageId: 'm-1', deps: d });
    assert.strictEqual(r.action, 'sent');
    assert.strictEqual(d.drafts.length, 1);
    assert.strictEqual(d.drafts[0].persona, 'claire');
    assert.ok(d.drafts[0].email.body_full.includes('> Earlier answer'), 'earlier messages are quoted history');
    const post = d.gates.find((g) => Array.isArray(g) && g[0] === 'post')[1];
    assert.strictEqual(post.author.persona, 'claire'); assert.strictEqual(post.audit, false); assert.strictEqual(post.thread_id, 't-1');
    assert.strictEqual(d.gates[0].draft.generic_drafter, false);
  });
  await check('respond: a reply on an open violation case is drafted by Miranda and held for a person', async () => {
    const inbound = portalInbound({ persona: 'claire', resolved_property_id: 'p-1', body_full: 'I fixed the fence you wrote me about.' });
    const db = responderDb(inbound); const d = responderDeps({ drv: { findOpenCaseForProperty: async () => ({ id: 'v-1' }), looksLikeDrvResponse: () => true } });
    const r = await PR.respond(db, { emailId: 'e-1', threadId: 't-1', messageId: 'm-1', deps: d });
    assert.strictEqual(r.action, 'person');
    assert.strictEqual(d.drafts[0].persona, 'miranda');
    assert.strictEqual(d.gates.length, 0, 'never reaches the send gate');
  });
  await check('respond: another teammate\'s draft from the shared drafter is generic (held by the gate)', async () => {
    const inbound = portalInbound({ persona: 'kat', classification: 'homeowner_request' });
    const db = responderDb(inbound); const d = responderDeps();
    await PR.respond(db, { emailId: 'e-1', threadId: 't-1', messageId: 'm-1', deps: d });
    assert.strictEqual(d.gates[0].draft.generic_drafter, true);
  });
  await check('respond: a former client association gets no AI draft and no reply', async () => {
    const inbound = portalInbound({ community_id: 'c-gone' });
    const db = responderDb(inbound); const d = responderDeps();
    const r = await PR.respond(db, { emailId: 'e-1', threadId: 't-1', messageId: 'm-1', deps: d });
    assert.deepStrictEqual([r.action, r.reasons[0]], ['skipped', 'former_client']);
    assert.strictEqual(d.drafts.length, 0); assert.strictEqual(d.gates.length, 0); assert.strictEqual(d.held.length, 0);
  });
  await check('respond: never throws (a broken read is reported, the Amanda item stands)', async () => {
    const r = await PR.respond({ from: () => { throw new Error('db down'); } }, { emailId: 'e-1', threadId: 't-1', messageId: 'm-1', deps: responderDeps() });
    assert.strictEqual(r.action, 'skipped');
  });

  console.log(failures ? `\n${failures} FAILED` : '\nall portal reply checks passed');
  process.exit(failures ? 1 : 0);
})();
