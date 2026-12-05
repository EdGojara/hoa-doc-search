// tests/test_internal_request.js — a teammate asks ONE named staff member for what she needs to answer a website
// inquiry (Ed 2026-12-05), and the request is tracked on the inquiry until answered: the inquiry waits, a reply sent
// meanwhile is only an acknowledgment, the staff answer is linked back and the teammate is prompted, and a request
// left unanswered is raised to Amanda. Fakes and synthetic data only; nothing is sent.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const IRQ = require('../lib/team/internal_request');
const W = require('../lib/team/website_inquiry_watch');

let pass = 0; let fail = 0;
const check = async (name, fn) => { try { await fn(); pass++; console.log('  ✓ ' + name); } catch (e) { fail++; console.log('  ✗ ' + name + '\n      ' + e.message); } };

const INQ_ID = '11111111-1111-4111-8111-111111111111';
const STAFF = 'pat.staff@bedrocktx.com';
const inquiryRow = () => ({ id: INQ_ID, received_at: '2026-12-04T16:00:00Z', persona: 'claire', community_id: '22222222-2222-4222-8222-222222222222', triage_status: 'needs_review',
  extracted: { website_inquiry: { claimed: true, verified: true, purpose: 'homeowner', owner: 'claire', intent: 'homeowner_inquiry', name: 'Sam Example', email: 'sam@example.test', community: 'Sample Estates' } } });
const objectiveRow = () => ({ id: 'obj-1', title: 'Website inquiry (homeowner) from Sam', status: 'open', owner_persona: 'claire', subject_key: `website_inquiry:${INQ_ID}`,
  subject_refs: { kind: 'website_inquiry', email_message_id: INQ_ID }, depends_on: null, next_action: 'answer', next_action_due: null, created_at: '2026-12-04T16:05:00Z' });

function fakeDb(state) {
  const q = (table) => {
    const f = []; let patch = null; let insert = null; let sel = false;
    const rows = () => (state[table] || []).filter((r) => f.every((fn) => fn(r)));
    const b = {
      select() { sel = true; return b; },
      eq(c, v) { f.push((r) => r[c] === v); return b; }, in(c, v) { f.push((r) => v.includes(r[c])); return b; },
      like(c, v) { const p = v.replace('%', ''); f.push((r) => String(r[c] || '').startsWith(p)); return b; },
      ilike(c, v) { f.push((r) => String(r[c] || '').toLowerCase() === String(v).replace(/%/g, '').toLowerCase()); return b; },
      gte(c, v) { f.push((r) => String(r[c] || '') >= String(v)); return b; }, gt(c, v) { f.push((r) => String(r[c] || '') > String(v)); return b; },
      not() { return b; }, order() { return b; },
      contains(c, v) { const want = JSON.parse(v); f.push((r) => want.every((x) => (r[c] || []).includes(x))); return b; },
      update(p) { patch = p; return b; },
      insert(r) { insert = r; (state[table] = state[table] || []).push({ id: `${table}-${(state[table] || []).length + 1}`, ...r }); return b; },
      limit(n) { return Promise.resolve({ data: rows().slice(0, n), error: null }); },
      single() { if (patch) { for (const r of rows()) Object.assign(r, patch); patch = null; } return Promise.resolve({ data: insert ? state[table][state[table].length - 1] : (rows()[0] || null), error: null }); },
      maybeSingle() { return b.single(); },
      then(res, rej) { if (patch) { for (const r of rows()) Object.assign(r, patch); } return Promise.resolve({ data: sel ? rows() : null, error: null }).then(res, rej); },
    };
    return b;
  };
  return { from: q };
}
const managed = { lifecycle: { canDo: async () => ({ allowed: true }), isEnded: () => false }, businessDays: { addBusinessDays: (iso, n) => new Date(new Date(iso).getTime() + n * 864e5).toISOString() } };
const SOURCE = { channel: 'owner_chat', session_id: 's', message_uuid: 'u', line_sha256: 'a'.repeat(64) };
const ins = (words, params = {}) => ({ kind: 'owner_instruction', persona: 'claire', objective_id: 'oi-1', request: 'Ask Pat about the payment plan', instructions: [{ instruction: words, source: SOURCE }],
  params: { to: STAFF, recipient_name: 'Pat Staff', question: 'What payment plan options can we offer this homeowner for a past-due balance?', website_inquiry_id: INQ_ID, ...params } });
const MG = { isReadOnlyMailbox: (a) => /archive/.test(a), isMailboxAllowed: (a) => /^(claire|amanda|maggie)@/.test(a) };
const gs = { personaMailbox: (p) => `${p}@bedrocktx.com`, ED_MAILBOX: 'ed@bedrocktx.com' };
const CA = { enabled: () => true, loadAuthority: async () => ({ id: 'auth-1' }), screen: () => [], authorityRef: () => 'auth-1', recordSendAudit: async () => ({ id: 'aud-1' }), ROLES: { claire: {} } };

(async () => {
  console.log('\ninternal request');
  await check('spec: one Bedrock staff address, never the owner, a question, the inquiry, no Cc or Bcc', () => {
    const ok = { to: STAFF, recipient_name: 'Pat Staff', question: 'What payment plan options can we offer?', website_inquiry_id: INQ_ID };
    IRQ.validateSpec({ persona: 'claire', params: ok });
    assert.throws(() => IRQ.validateSpec({ persona: 'claire', params: { ...ok, to: 'someone@example.test' } }), /staff address/);
    assert.throws(() => IRQ.validateSpec({ persona: 'claire', params: { ...ok, to: require('../lib/auth/owner_email').OWNER_EMAIL } }), /through Amanda/);
    assert.throws(() => IRQ.validateSpec({ persona: 'claire', params: { ...ok, question: '' } }), /question/);
    assert.throws(() => IRQ.validateSpec({ persona: 'claire', params: { ...ok, website_inquiry_id: 'x' } }), /website_inquiry_id/);
    assert.throws(() => IRQ.validateSpec({ persona: 'claire', params: { ...ok, cc: 'a@bedrocktx.com' } }), /Cc or Bcc/);
  });
  await check('recipient: one active staff profile; never an AI teammate mailbox, an archive or an inactive profile', async () => {
    const db = fakeDb({ user_profiles: [{ id: 'u1', email: STAFF, role: 'staff', is_active: true }, { id: 'u2', email: 'gone@bedrocktx.com', role: 'staff', is_active: false }] });
    assert.strictEqual((await IRQ.staffRecipient(db, STAFF, { mailboxGuard: MG })).ok, true);
    assert.match((await IRQ.staffRecipient(db, 'claire@bedrocktx.com', { mailboxGuard: MG })).why, /ask_teammate/);
    assert.match((await IRQ.staffRecipient(db, 'archive1emails@bedrocktx.com', { mailboxGuard: MG })).why, /archive/);
    assert.match((await IRQ.staffRecipient(db, 'gone@bedrocktx.com', { mailboxGuard: MG })).why, /not an active staff/);
    assert.match((await IRQ.staffRecipient(db, 'nobody@bedrocktx.com', { mailboxGuard: MG })).why, /no single staff profile/);
  });
  const deps = (over = {}) => ({ correspondence: CA, graphSend: gs, mailboxGuard: MG, sendCheck: async () => ({ ok: true, needs_reply: true, issues: [] }), dryRun: true, ...managed, ...over });
  const state = () => ({ user_profiles: [{ id: 'u1', email: STAFF, role: 'staff', is_active: true }], email_messages: [inquiryRow()], outbound_email_drafts: [], objectives: [] });
  await check('refused unless the owner named the staff member', async () => {
    const r = await IRQ.request(fakeDb(state()), ins('Have Claire work directly with the office to get the answer.'), deps());
    assert.strictEqual(r.refused, true); assert.match(r.error, /do not name the recipient/);
  });
  await check('dry run: from her own mailbox to the one staff member, a deterministic question, no Cc', async () => {
    const r = await IRQ.request(fakeDb(state()), ins('Have Claire work directly with Pat to obtain the information needed to respond.'), deps());
    assert.strictEqual(r.would_send, true, JSON.stringify(r));
    assert.strictEqual(r.from, 'claire@bedrocktx.com'); assert.strictEqual(r.to, STAFF);
    assert.match(r.body, /^Hi Pat,/); assert.match(r.body, /What payment plan options/); assert.match(r.body, /Thank you,\nClaire$/);
  });
  await check('a failed send check holds it (nothing sent)', async () => {
    const r = await IRQ.request(fakeDb(state()), ins('Have Claire work directly with Pat.'), deps({ sendCheck: async () => ({ ok: false, needs_reply: true, issues: ['unclear'] }) }));
    assert.strictEqual(r.held, true);
  });
  await check('the send check judges the question, not the owner\'s process directives', async () => {
    let seen = null;
    const words = 'Once deployed, have Claire send Pat the question through the new tracked internal-request workflow. Continue the seven-day rule and exclude Eaglewood.';
    const r = await IRQ.request(fakeDb(state()), ins(words), deps({ sendCheck: async (x) => { seen = x.thread; return { ok: true, needs_reply: true, issues: [] }; } }));
    assert.strictEqual(r.would_send, true, JSON.stringify(r));
    assert.match(seen, /QUESTION: .*What payment plan options/s);
    assert.ok(!/seven-day|Eaglewood|workflow/i.test(seen), 'process directives are not given to the check: ' + seen);
  });
  await check('refused for a former client', async () => {
    const r = await IRQ.request(fakeDb(state()), ins('Have Claire work directly with Pat.'), deps({ lifecycle: { canDo: async () => ({ allowed: false, reason: 'Bedrock no longer manages X' }), isEnded: () => true } }));
    assert.strictEqual(r.refused, true); assert.match(r.error, /former client/);
  });

  console.log('\ninformation request tracking');
  const st = { email_messages: [inquiryRow()], objectives: [objectiveRow()], objective_events: [], outbound_email_drafts: [] };
  const db = fakeDb(st);
  await check('recorded on the inquiry: who, what, when; the objective waits on that person', async () => {
    const r = await W.recordInfoRequest(db, INQ_ID, { askedName: 'Pat Staff', askedEmail: STAFF, question: 'Payment plan options?', askedBy: 'claire', via: 'email', subject: 'Question on a website inquiry', at: '2026-12-05T15:00:00Z' }, { deps: managed });
    assert.ok(r.request_id);
    const o = st.objectives[0];
    assert.strictEqual(o.status, 'waiting_human');
    assert.strictEqual(o.subject_refs.info_requests[0].asked_email, STAFF);
    assert.strictEqual(o.depends_on[0].waiting_on, 'Pat Staff');
    assert.match(o.next_action, /waiting on Pat Staff/);
  });
  await check('a reply to the homeowner while waiting is an acknowledgment: recorded, the inquiry stays open', async () => {
    const r = await W.recordResponse(db, INQ_ID, { kind: 'receipt', receipt_id: 'rc-ack', sent_at: '2026-12-05T15:10:00Z' });
    assert.strictEqual(r.acknowledgment, true);
    assert.ok(!st.email_messages[0].extracted.response, 'not marked answered');
    assert.strictEqual(st.email_messages[0].extracted.acknowledgments.length, 1);
    assert.strictEqual(st.objectives[0].status, 'waiting_human');
    assert.ok(st.objectives[0].subject_refs.acknowledged);
    assert.strictEqual(W.conditionOf(st.objectives[0], { now: '2026-12-08T15:00:00Z', oneBusinessDayAgo: '2026-12-05T15:00:00Z', receivedAt: '2026-12-04T16:00:00Z' }), null, 'acknowledged and waiting: the request is what is watched');
  });
  await check('a request left unanswered past a business day is raised to Amanda naming who it waits on', () => {
    const s = W.staleRequestsOf(st.objectives[0], { now: '2026-12-08T15:00:00Z', oneBusinessDayAgo: '2026-12-07T15:00:00Z' });
    assert.strictEqual(s.length, 1); assert.strictEqual(s[0].cond, 'info_request_waiting'); assert.match(s[0].detail, /follow up with Pat Staff/);
    assert.strictEqual(W.staleRequestsOf(st.objectives[0], { now: '2026-12-05T18:00:00Z', oneBusinessDayAgo: '2026-12-04T18:00:00Z' }).length, 0);
  });
  await check('the staff answer in her mailbox is linked back and the teammate is prompted to respond', async () => {
    const answer = { id: 'em-ans', direction: 'inbound', sender_email: STAFF, mailbox: 'claire@bedrocktx.com', received_at: '2026-12-05T17:00:00Z', subject: 'RE: Question on a website inquiry' };
    assert.strictEqual(W.answersRequest(st.objectives[0].subject_refs.info_requests[0], { ...answer, mailbox: 'someone@bedrocktx.com' }, { ownerMailbox: 'claire@bedrocktx.com' }), false, 'not in her mailbox');
    assert.strictEqual(W.answersRequest(st.objectives[0].subject_refs.info_requests[0], { ...answer, received_at: '2026-12-05T14:00:00Z' }, { ownerMailbox: 'claire@bedrocktx.com' }), false, 'before the ask');
    assert.strictEqual(W.answersRequest(st.objectives[0].subject_refs.info_requests[0], { ...answer, subject: 'Lunch on Friday?' }, { ownerMailbox: 'claire@bedrocktx.com' }), false, 'an unrelated conversation from the same person is not the answer');
    const threaded = { ...st.objectives[0].subject_refs.info_requests[0], conversation_id: 'conv-q' };
    assert.strictEqual(W.answersRequest(threaded, { ...answer, conversation_id: 'conv-other' }, { ownerMailbox: 'claire@bedrocktx.com' }), false, 'a different thread is not the answer, even with the same subject');
    assert.strictEqual(W.answersRequest(threaded, { ...answer, subject: 'anything', conversation_id: 'conv-q' }, { ownerMailbox: 'claire@bedrocktx.com' }), true, 'the question thread is the answer');
    assert.strictEqual(W.answersRequest(threaded, { ...answer, conversation_id: 'conv-q', sender_email: 'someone.else@bedrocktx.com' }, { ownerMailbox: 'claire@bedrocktx.com' }), false, 'only the person asked');
    const r = await W.onInbound(db, answer, { graphSend: gs, ...managed });
    assert.strictEqual(r.answered, 1);
    const o = st.objectives[0];
    assert.strictEqual(o.status, 'open'); assert.match(o.next_action, /Pat Staff answered/); assert.match(o.next_action, /Respond to the sender now/);
    assert.strictEqual(o.subject_refs.info_requests[0].answer_ref, 'em-ans'); assert.deepStrictEqual(o.depends_on, []);
  });
  await check('only a reply after the answer resolves the inquiry', async () => {
    assert.strictEqual(W.finalReplySince(st.objectives[0], '2026-12-04T16:00:00Z'), st.objectives[0].subject_refs.info_requests[0].answered_at);
    const r = await W.recordResponse(db, INQ_ID, { kind: 'receipt', receipt_id: 'rc-final', sent_at: '2026-12-05T18:00:00Z' });
    assert.strictEqual(r.acknowledgment, false);
    assert.strictEqual(st.email_messages[0].extracted.response.receipt_id, 'rc-final');
    assert.strictEqual(st.objectives[0].status, 'resolved');
  });
  await check('wired: owner_instructions action + record-time spec check; ingest links staff answers', () => {
    const OI = require('../lib/team/owner_instructions');
    assert.strictEqual(typeof OI.ACTIONS.internal_request, 'function');
    const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'team', 'owner_instructions.js'), 'utf8');
    assert.ok(/action === 'internal_request'\) require\('\.\/internal_request'\)\.validateSpec/.test(src));
  });
  console.log(`\ninternal_request: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
