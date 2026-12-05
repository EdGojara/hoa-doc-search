// Two-way homeowner messaging: the shared conversation layer and its notification email
// (lib/comms/threads, lib/comms/notify; Ed 2026-12-04). Invented data and an in-memory database.
const assert = require('assert');
process.env.PORTAL_PUBLIC_BASE_URL = process.env.PORTAL_PUBLIC_BASE_URL || 'https://my.example.test';
// lib/messaging/sla_engine builds a client when loaded; the tests never touch it.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost:54321';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'test';
// lib/community/lifecycle stand-in: community 'c-gone' is a former client (Ed 2026-12-04 standing rule).
const LIFE_PATH = require.resolve('../lib/community/lifecycle');
require.cache[LIFE_PATH] = { id: LIFE_PATH, filename: LIFE_PATH, loaded: true, exports: {
  canDo: async (_svc, id) => (id === 'c-gone' ? { allowed: false, reason: 'Bedrock stopped managing Gone Glen on 2026-09-30.', row: { name: 'Gone Glen' } } : { allowed: true, reason: null }),
} };
// lib/comms/release stand-in (Ed 2026-12-04 release gate): community 'c-real' is a real association not yet released.
const REL_PATH = require.resolve('../lib/comms/release');
require.cache[REL_PATH] = { id: REL_PATH, filename: REL_PATH, loaded: true, exports: {
  released: async (id) => (id === 'c-real' ? { released: false, why: 'not_released' } : { released: true, why: 'released' }), releasedEverywhere: () => false,
} };
const T = require('../lib/comms/threads');
const N = require('../lib/comms/notify');

let failures = 0;
async function check(name, fn) { try { await fn(); console.log('  ok  ' + name); } catch (e) { failures++; console.log('  FAIL ' + name + ': ' + e.message); } }

// A small in-memory PostgREST stand-in: select/eq/neq/in/is/order/limit/single/maybeSingle/insert/update.
function memDb(seed = {}, { uniqueOpenAnchor = true, failTables = [] } = {}) {
  const tables = {}; for (const [k, v] of Object.entries(seed)) tables[k] = v.map((r) => ({ ...r }));
  let n = 0;
  const from = (table) => {
    tables[table] = tables[table] || [];
    const st = { filters: [], op: 'select', limit: null };
    const match = (r) => st.filters.every((f) => f(r));
    const run = () => {
      if (failTables.includes(table) && st.op !== 'select') return { data: null, error: { message: 'boom' } };
      if (st.op === 'insert') {
        const rows = (Array.isArray(st.row) ? st.row : [st.row]).map((r) => ({ id: `${table}-${++n}`, created_at: new Date().toISOString(), ...r }));
        if (table === 'homeowner_threads' && uniqueOpenAnchor) {
          for (const r of rows) if (r.related_type && tables[table].some((x) => x.related_type === r.related_type && x.related_id === r.related_id && x.primary_contact_id === r.primary_contact_id && x.next_action_status !== 'closed')) return { data: null, error: { code: '23505', message: 'duplicate' } };
        }
        tables[table].push(...rows);
        return { data: rows.map((r) => ({ ...r })), error: null };
      }
      if (st.op === 'update') { const hit = tables[table].filter(match); hit.forEach((r) => Object.assign(r, st.patch)); return { data: hit, error: null }; }
      let rows = tables[table].filter(match);
      if (st.count) return { data: null, count: rows.length, error: null };
      if (st.limit != null) rows = rows.slice(0, st.limit);
      return { data: rows.map((r) => ({ ...r })), error: null };
    };
    const api = {
      select(_c, o) { if (o && o.count) st.count = true; return api; }, order() { return api; },
      eq(c, v) { st.filters.push((r) => r[c] === v); return api; },
      neq(c, v) { st.filters.push((r) => r[c] !== v); return api; },
      in(c, vs) { st.filters.push((r) => vs.includes(r[c])); return api; },
      is(c, v) { st.filters.push((r) => (r[c] == null ? null : r[c]) === v); return api; },
      limit(k) { st.limit = k; return api; },
      insert(row) { st.op = 'insert'; st.row = row; return api; },
      update(patch) { st.op = 'update'; st.patch = patch; return api; },
      single() { const r = run(); return Promise.resolve(r.error ? r : { data: (r.data || [])[0] || null, error: (r.data || [])[0] ? null : { message: 'no rows' } }); },
      maybeSingle() { const r = run(); return Promise.resolve(r.error ? r : { data: (r.data || [])[0] || null, error: null }); },
      then(res, rej) { return Promise.resolve(run()).then(res, rej); },
    };
    return api;
  };
  return { from, tables };
}

const seed = () => ({
  properties: [{ id: 'p-1', community_id: 'c-1', street_address: '101 Sample Lane' }],
  communities: [{ id: 'c-1', name: 'Sample Creek' }],
  contacts: [{ id: 'k-1', full_name: 'Pat Owner', preferred_name: null, primary_email: 'pat@example.com' }],
  portal_users: [{ id: 'u-1', contact_id: 'k-1', email: 'pat.portal@example.com', status: 'active', full_name: 'Pat Owner', created_at: '2026-01-01' }],
  ownership_tenures: [{ id: 'ten-1', property_id: 'p-1', kind: 'owner', end_date: null }],
  property_ownerships: [{ tenure_id: 'ten-1', contact_id: 'k-1', is_primary: true }],
  homeowner_threads: [], messages: [], email_messages: [], audit_events: [],
});
const heldLog = { held: [], closed: [] };
const heldReplies = { recordHeld: async (_d, a) => { heldLog.held.push(a); return { objective_id: 'o' }; }, closeHeld: async (_d, a) => { heldLog.closed.push(a); return { closed: true }; } };
const sent = [];
const deps = (over = {}) => ({ heldReplies, sendAs: async (m) => { sent.push(m); return { sent: true, internetMessageId: '<abc@x>' }; }, sentConversationId: async () => 'CONV-1', ...over });

(async () => {
  // ---- notify ----
  await check('sensitivity: a routine answer is not sensitive', () => {
    const s = N.sensitivity('The pool opens at 8 AM and your tag is at the front office.', { recipientEmail: 'pat@example.com', propertyAddress: '101 Sample Lane' });
    assert.strictEqual(s.sensitive, false, s.reasons.join(','));
  });
  await check('sensitivity: money, legal, enforcement, another owner, own address', () => {
    assert.ok(N.sensitivity('Your balance is $412.50.').reasons.includes('money'));
    assert.ok(N.sensitivity('This was referred to our attorney.').reasons.includes('legal'));
    assert.ok(N.sensitivity('The violation hearing is Tuesday.').reasons.includes('enforcement'));
    assert.ok(N.sensitivity('Your neighbor kim@other.com asked too.', { recipientEmail: 'pat@example.com' }).reasons.includes('another_email_address'));
    assert.ok(N.sensitivity('The fence at 205 Oak Bend Drive is fine.', { propertyAddress: '101 Sample Lane' }).reasons.includes('another_street_address'));
    assert.strictEqual(N.sensitivity('Your fence at 101 Sample Lane is approved.', { propertyAddress: '101 Sample Lane' }).sensitive, false);
    assert.ok(N.sensitivity('Hello', { relatedType: 'violation' }).sensitive);
  });
  await check('notice: routine carries the full text and the portal link, no em dash', () => {
    const r = N.renderHomeownerNotice({ subject: 'Pool tag', bodyText: 'Your tag is ready — pick it up anytime.', name: 'Pat Owner', threadId: 't-9' });
    assert.strictEqual(r.mode, 'full');
    assert.ok(r.text.includes('Hi Pat,') && r.text.includes('pick it up') && r.text.includes('portal-messages.html?thread=t-9'));
    assert.ok(!/[—–]/.test(r.text + r.html));
    assert.strictEqual(r.subject, 'Re: Pool tag');
  });
  await check('notice: sensitive carries only a sign-in notice', () => {
    const r = N.renderHomeownerNotice({ subject: 'Account', bodyText: 'Your balance is $412.50.', sensitive: true, threadId: 't-9' });
    assert.strictEqual(r.mode, 'notice');
    assert.ok(!r.text.includes('412') && !r.html.includes('412'));
    assert.ok(r.text.includes('sign in'));
  });

  // ---- ensureThread ----
  await check('ensureThread: opens one conversation per record and homeowner, then reuses it', async () => {
    const db = memDb(seed());
    const a = await T.ensureThread(db, { related_type: 'acc_decision', related_id: 'acc-1', community_id: 'c-1', property_id: 'p-1', subject: 'Your fence application', assigned_persona: 'annie' });
    const b = await T.ensureThread(db, { related_type: 'acc_decision', related_id: 'acc-1', community_id: 'c-1', property_id: 'p-1', subject: 'again' });
    assert.ok(a.created && a.id); assert.strictEqual(b.created, false); assert.strictEqual(b.id, a.id);
    assert.strictEqual(db.tables.homeowner_threads.length, 1);
    assert.strictEqual(db.tables.homeowner_threads[0].primary_contact_id, 'k-1', 'falls back to the owner of record');
    assert.strictEqual(db.tables.homeowner_threads[0].assigned_persona, 'annie');
  });
  await check('ensureThread: no owner on file -> no_contact, nothing written', async () => {
    const s = seed(); s.ownership_tenures = [];
    const db = memDb(s);
    const r = await T.ensureThread(db, { related_type: 'acc_decision', related_id: 'acc-2', community_id: 'c-1', property_id: 'p-1', subject: 'x' });
    assert.deepStrictEqual([r.id, r.reason], [null, 'no_contact']);
    assert.strictEqual(db.tables.homeowner_threads.length, 0);
  });
  await check('ensureThread: half an anchor or an unknown type is refused', async () => {
    const db = memDb(seed());
    await assert.rejects(() => T.ensureThread(db, { related_type: 'acc_decision', community_id: 'c-1', property_id: 'p-1' }));
    await assert.rejects(() => T.ensureThread(db, { related_type: 'invoice', related_id: 'x', community_id: 'c-1', property_id: 'p-1' }));
  });

  // ---- postToThread ----
  await check('postToThread: a teammate reply is saved, emailed in full from her mailbox, linked to one hub row, Amanda item closed', async () => {
    sent.length = 0; heldLog.closed.length = 0;
    const s = seed();
    s.homeowner_threads = [{ id: 't-1', community_id: 'c-1', property_id: 'p-1', primary_contact_id: 'k-1', subject: 'Pool tag', next_action_status: 'awaiting_staff_first_response', assigned_persona: null }];
    s.email_messages = [{ id: 'e-in', mailbox: 'portal', conversation_id: 'portal-thread:t-1', direction: 'inbound', triage_status: 'needs_review', internet_message_id: 'portal-message:m-0', persona: 'claire' }];
    const db = memDb(s);
    const r = await T.postToThread(db, { thread_id: 't-1', author: { persona: 'claire' }, body: 'Your pool tag is at the front office.', deps: deps() });
    assert.strictEqual(r.notification.sent, true); assert.strictEqual(r.notification.mode, 'full');
    assert.strictEqual(sent.length, 1); assert.strictEqual(sent[0].to, 'pat.portal@example.com', 'portal sign-in email first');
    assert.ok(sent[0].text.includes('front office') && sent[0].text.includes('?thread=t-1'));
    assert.strictEqual(sent[0].communityId, 'c-1', 'demo guard sees the community');
    const m = db.tables.messages[0];
    assert.strictEqual(m.sender_type, 'claire'); assert.strictEqual(m.notice_mode, 'full');
    assert.strictEqual(m.external_event_id, `graph:${sent[0].from.toLowerCase()}:CONV-1`);
    const hubOut = db.tables.email_messages.filter((e) => e.direction === 'outbound');
    assert.strictEqual(hubOut.length, 1); assert.strictEqual(m.email_message_id, hubOut[0].id); assert.strictEqual(hubOut[0].thread_id, 't-1');
    assert.strictEqual(db.tables.email_messages.find((e) => e.id === 'e-in').triage_status, 'handled');
    assert.strictEqual(heldLog.closed.length, 1);
    assert.strictEqual(db.tables.homeowner_threads[0].assigned_persona, 'claire');
    assert.ok(db.tables.audit_events.some((a) => a.actor_persona === 'claire'));
  });
  await check('postToThread: Annie is an ai_teammate; a sensitive message emails a sign-in notice only', async () => {
    sent.length = 0;
    const s = seed(); s.homeowner_threads = [{ id: 't-2', community_id: 'c-1', property_id: 'p-1', primary_contact_id: 'k-1', subject: 'Fee question', next_action_status: 'awaiting_homeowner', assigned_persona: 'annie' }];
    const db = memDb(s);
    const r = await T.postToThread(db, { thread_id: 't-2', author: { persona: 'annie' }, body: 'The review fee of $75.00 was applied to your account.', deps: deps() });
    assert.strictEqual(r.notification.mode, 'notice');
    assert.ok(!sent[0].text.includes('75'));
    const m = db.tables.messages[0];
    assert.strictEqual(m.sender_type, 'ai_teammate'); assert.strictEqual(m.sender_persona, 'annie');
    assert.ok(m.body_text.includes('$75.00'), 'the portal keeps the full message');
  });
  await check('postToThread: staff can start a conversation; staff audit names the person', async () => {
    sent.length = 0;
    const db = memDb(seed());
    const t = await T.ensureThread(db, { community_id: 'c-1', property_id: 'p-1', subject: 'Gate code update' });
    const r = await T.postToThread(db, { thread_id: t.id, author: { staff: { id: 'staff-1', email: 'laurie@bedrocktx.com', name: 'Laurie' } }, body: 'The new gate code is posted in the portal.', deps: deps() });
    assert.ok(r.message_id);
    assert.strictEqual(db.tables.messages[0].sender_type, 'staff');
    assert.ok(db.tables.audit_events.some((a) => a.actor_user_id === 'staff-1' && a.action === 'portal_message_sent'));
  });
  await check('postToThread: a demo community send is suppressed, not an error, and opens no item', async () => {
    heldLog.held.length = 0;
    const s = seed(); s.homeowner_threads = [{ id: 't-3', community_id: 'c-1', property_id: 'p-1', primary_contact_id: 'k-1', subject: 'Hi', next_action_status: 'awaiting_staff_first_response' }];
    const db = memDb(s);
    const r = await T.postToThread(db, { thread_id: 't-3', author: { persona: 'claire' }, body: 'Thanks!', deps: deps({ sendAs: async () => ({ sent: false, suppressed: true, reason: 'demo_community' }) }) });
    assert.strictEqual(r.notification.suppressed, true);
    assert.strictEqual(heldLog.held.length, 0);
  });
  await check('postToThread: a failed email keeps the message and opens an Amanda item', async () => {
    heldLog.held.length = 0;
    const s = seed(); s.homeowner_threads = [{ id: 't-4', community_id: 'c-1', property_id: 'p-1', primary_contact_id: 'k-1', subject: 'Hi', next_action_status: 'awaiting_staff_first_response' }];
    const db = memDb(s);
    const r = await T.postToThread(db, { thread_id: 't-4', author: { persona: 'claire' }, body: 'Thanks!', deps: deps({ sendAs: async () => { throw new Error('graph 503'); } }) });
    assert.ok(r.message_id); assert.strictEqual(r.notification.sent, false);
    assert.strictEqual(heldLog.held.length, 1); assert.ok(/not sent/.test(heldLog.held[0].reasons[0]));
  });
  await check('postToThread: notify false + ACC email row links that row instead of writing a second', async () => {
    sent.length = 0;
    const s = seed(); s.homeowner_threads = [{ id: 't-5', community_id: 'c-1', property_id: 'p-1', primary_contact_id: 'k-1', subject: 'Decision', related_type: 'acc_decision', related_id: 'acc-5', next_action_status: 'awaiting_staff_first_response', assigned_persona: 'annie' }];
    s.email_messages = [{ id: 'e-acc', mailbox: 'annie@bedrocktx.com', direction: 'outbound' }];
    const db = memDb(s);
    await T.postToThread(db, { related_type: 'acc_decision', related_id: 'acc-5', author: { persona: 'annie' }, body: 'Your application is approved.', notify: false, email_message_id: 'e-acc', deps: deps() });
    assert.strictEqual(sent.length, 0);
    assert.strictEqual(db.tables.email_messages.length, 1);
    assert.strictEqual(db.tables.email_messages[0].thread_id, 't-5');
    assert.strictEqual(db.tables.messages[0].notice_mode, 'none');
  });
  await check('postToThread: a message that cannot be recorded throws (nothing is emailed)', async () => {
    sent.length = 0;
    const s = seed(); s.homeowner_threads = [{ id: 't-6', community_id: 'c-1', property_id: 'p-1', primary_contact_id: 'k-1', subject: 'Hi', next_action_status: 'awaiting_staff_first_response' }];
    const db = memDb(s, { failTables: ['messages'] });
    await assert.rejects(() => T.postToThread(db, { thread_id: 't-6', author: { persona: 'claire' }, body: 'x', deps: deps() }), /not recorded/);
    assert.strictEqual(sent.length, 0);
  });

  // ---- former clients (Ed 2026-12-04) ----
  await check('former client: no new conversation, no message, no email, no hook; the record stays', async () => {
    sent.length = 0; T._resetRegistry(); let hooked = 0;
    T.registerThreadHook('acc_decision', async () => { hooked++; });
    const s = seed(); s.properties.push({ id: 'p-g', community_id: 'c-gone', street_address: '9 Gone Way' });
    s.homeowner_threads = [{ id: 't-g', community_id: 'c-gone', property_id: 'p-g', primary_contact_id: 'k-1', subject: 'Old', related_type: 'acc_decision', related_id: 'acc-g', next_action_status: 'awaiting_homeowner' }];
    const db = memDb(s);
    const e = await T.ensureThread(db, { related_type: 'acc_decision', related_id: 'acc-new', community_id: 'c-gone', property_id: 'p-g', subject: 'x' });
    assert.deepStrictEqual([e.id, e.reason], [null, 'former_client']);
    const r = await T.postToThread(db, { thread_id: 't-g', author: { persona: 'annie' }, body: 'hello', deps: deps() });
    assert.strictEqual(r.refused, 'former_client'); assert.strictEqual(r.message_id, null);
    assert.strictEqual(db.tables.messages.length, 0); assert.strictEqual(sent.length, 0);
    const h = await T.runThreadHooks(db, { thread: s.homeowner_threads[0], message: { id: 'm' } });
    assert.strictEqual(hooked, 0); assert.strictEqual(h[0].skipped, 'former_client');
    assert.strictEqual(db.tables.homeowner_threads.length, 1, 'the existing conversation is kept');
  });
  // ---- release gate (Ed 2026-12-04: "Do not enable the new functionality for actual homeowners until I authorize the release.") ----
  await check('before release: a real association gets no AI message and no email; a staff reply is recorded without the email', async () => {
    sent.length = 0;
    const s = seed(); s.properties.push({ id: 'p-r', community_id: 'c-real', street_address: '5 Real Road' });
    s.homeowner_threads = [{ id: 't-r', community_id: 'c-real', property_id: 'p-r', primary_contact_id: 'k-1', subject: 'Pool', next_action_status: 'awaiting_staff_first_response' }];
    const db = memDb(s);
    const ai = await T.postToThread(db, { thread_id: 't-r', author: { persona: 'claire' }, body: 'The pool opens Saturday.', deps: deps() });
    assert.strictEqual(ai.refused, 'not_released'); assert.strictEqual(ai.message_id, null);
    assert.strictEqual(db.tables.messages.length, 0); assert.strictEqual(sent.length, 0);
    const st = await T.postToThread(db, { thread_id: 't-r', author: { staff: { id: 'u-1', email: 'staff@bedrocktx.com', name: 'Staff' } }, body: 'The pool opens Saturday.', deps: deps() });
    assert.ok(st.message_id); assert.strictEqual(st.notification.mode, 'none'); assert.strictEqual(sent.length, 0, 'no email before release');
    assert.strictEqual(db.tables.messages[0].notice_mode, 'none');
  });
  await check('ACC mirror: an object provenance is kept on the message; no second send audit for a mirrored email', async () => {
    const s = seed(); s.homeowner_threads = [{ id: 't-8', community_id: 'c-1', property_id: 'p-1', primary_contact_id: 'k-1', subject: 'Decision', related_type: 'acc_decision', related_id: 'acc-8', next_action_status: 'awaiting_staff_first_response', assigned_persona: 'annie' }];
    s.email_messages = [{ id: 'e-acc8', mailbox: 'annie@bedrocktx.com', direction: 'outbound' }];
    const db = memDb(s);
    const prov = { source: 'acc_case', kind: 'decision', acc_decision_id: 'acc-8' };
    await T.postToThread(db, { thread_id: 't-8', author: { persona: 'annie' }, body: 'Approved.', provenance: prov, notify: false, email_message_id: 'e-acc8', deps: deps() });
    assert.deepStrictEqual(db.tables.messages[0].claire_metadata_jsonb.provenance, prov);
    assert.strictEqual(db.tables.audit_events.length, 0);
  });

  // ---- inbound email ----
  const withSent = () => {
    const s = seed();
    s.homeowner_threads = [{ id: 't-7', community_id: 'c-1', property_id: 'p-1', primary_contact_id: 'k-1', subject: 'Fence', related_type: 'acc_decision', related_id: 'acc-7', next_action_status: 'awaiting_homeowner', assigned_persona: 'annie' }];
    s.messages = [{ id: 'm-out', thread_id: 't-7', direction: 'outbound', external_event_id: 'graph:annie@bedrocktx.com:CONV-7' }];
    return s;
  };
  await check('linkInboundEmail: the homeowner\'s emailed reply joins the conversation and runs the record hook', async () => {
    T._resetRegistry(); const seen = [];
    T.registerThreadHook('acc_decision', async ({ thread, message }) => { seen.push([thread.id, message.body_text]); });
    const db = memDb(withSent());
    const email = { id: 'e-r', direction: 'inbound', mailbox: 'annie@bedrocktx.com', conversation_id: 'CONV-7', sender_email: 'PAT@example.com', body_full: 'Thanks, attached is the revised plan.\n\nOn Mon, Annie wrote:\n> old text' };
    const r = await T.linkInboundEmail(db, email, { deps: { heldReplies } });
    assert.strictEqual(r.linked, true); assert.strictEqual(r.thread_id, 't-7');
    const m = db.tables.messages.find((x) => x.id === r.message_id);
    assert.strictEqual(m.channel, 'email'); assert.strictEqual(m.email_message_id, 'e-r');
    assert.ok(!m.body_text.includes('old text'), 'quoted history is left out');
    assert.deepStrictEqual(seen, [['t-7', m.body_text]]);
    const again = await T.linkInboundEmail(db, email, { deps: { heldReplies } });
    assert.strictEqual(again.existing, true);
  });
  await check('linkInboundEmail: someone else on the email never writes into the homeowner\'s portal', async () => {
    const db = memDb(withSent());
    const r = await T.linkInboundEmail(db, { id: 'e-x', direction: 'inbound', mailbox: 'annie@bedrocktx.com', conversation_id: 'CONV-7', sender_email: 'builder@other.com', body_full: 'hi' });
    assert.deepStrictEqual([r.linked, r.reason], [false, 'sender_not_owner']);
    assert.strictEqual(db.tables.messages.length, 1);
  });
  await check('linkInboundEmail: a broadcast reply finds its conversation through a registered correlator', async () => {
    T._resetRegistry();
    T.registerInboundCorrelator(async ({ email }) => (email.subject === 'Re: Pool closing' ? { related_type: 'email_campaign', related_id: 'camp-1', community_id: 'c-1', property_id: 'p-1', contact_id: 'k-1' } : null));
    const db = memDb(seed());
    const r = await T.linkInboundEmail(db, { id: 'e-b', direction: 'inbound', mailbox: 'claire@bedrocktx.com', conversation_id: 'NEW', subject: 'Re: Pool closing', sender_email: 'pat@example.com', body_full: 'When does it reopen?' });
    assert.strictEqual(r.linked, true);
    assert.strictEqual(db.tables.homeowner_threads[0].related_type, 'email_campaign');
  });
  await check('linkInboundEmail: headers are read once, only when needed, and reach the correlator by lower-cased name', async () => {
    T._resetRegistry(); let loads = 0; let seen = null;
    T.registerInboundCorrelator(async ({ headers }) => { seen = headers; return headers && /<bc\.r-1@/.test(headers['in-reply-to'] || '') ? { related_type: 'email_campaign', related_id: 'camp-2', community_id: 'c-1', property_id: 'p-1', contact_id: 'k-1' } : null; });
    const loadHeaders = async () => { loads++; return [{ name: 'In-Reply-To', value: '<bc.r-1@bedrocktx.com>' }, { name: 'References', value: '<bc.r-1@bedrocktx.com>' }]; };
    const db = memDb(seed());
    const r = await T.linkInboundEmail(db, { id: 'e-h', direction: 'inbound', mailbox: 'claire@bedrocktx.com', conversation_id: 'NEW2', subject: 'Thanks', sender_email: 'pat@example.com', body_full: 'ok' }, { loadHeaders });
    assert.strictEqual(r.linked, true); assert.strictEqual(loads, 1);
    assert.strictEqual(seen['in-reply-to'], '<bc.r-1@bedrocktx.com>'); assert.strictEqual(seen.references, '<bc.r-1@bedrocktx.com>');
    T._resetRegistry(); loads = 0;
    await T.linkInboundEmail(memDb(seed()), { id: 'e-n', direction: 'inbound', mailbox: 'claire@bedrocktx.com', conversation_id: 'NEW3', subject: 'x', sender_email: 'pat@example.com' }, { loadHeaders });
    assert.strictEqual(loads, 0, 'no correlator registered: no Graph read');
    T.registerInboundCorrelator(async ({ headers }) => { seen = headers; return null; });
    const r2 = await T.linkInboundEmail(memDb(seed()), { id: 'e-f', direction: 'inbound', mailbox: 'claire@bedrocktx.com', conversation_id: 'NEW4', subject: 'x', sender_email: 'pat@example.com' }, { loadHeaders: async () => { throw new Error('graph 503'); } });
    assert.strictEqual(r2.linked, false); assert.strictEqual(seen, null, 'a failed read falls back to the subject match');
    T._resetRegistry();
  });
  // ---- Drama Creek end-to-end findings (Ed 2026-12-05) ----
  await check('subject: the first message of a conversation is not "Re:"; a later one is', async () => {
    sent.length = 0;
    const s = seed();
    s.homeowner_threads = [{ id: 't-s', community_id: 'c-1', property_id: 'p-1', primary_contact_id: 'k-1', subject: 'Pool hours', next_action_status: 'open', assigned_persona: 'claire' }];
    const db = memDb(s);
    await T.postToThread(db, { thread_id: 't-s', author: { persona: 'claire' }, body: 'The pool opens Saturday.', deps: deps() });
    assert.strictEqual(sent[0].subject, 'Pool hours');
    assert.strictEqual(db.tables.email_messages.find((e) => e.direction === 'outbound').subject, 'Pool hours');
    await T.postToThread(db, { thread_id: 't-s', author: { persona: 'claire' }, body: 'And closes at 8.', deps: deps() });
    assert.strictEqual(sent[1].subject, 'Re: Pool hours');
    assert.strictEqual(db.tables.email_messages.filter((e) => e.direction === 'outbound')[1].subject, 'Re: Pool hours');
    assert.strictEqual(N.renderHomeownerNotice({ subject: 'Re: Pool hours', bodyText: 'x', isReply: false }).subject, 'Pool hours');
  });

  await check('authority: an AI teammate\'s message and its audit row record the standing authority; staff carry none', async () => {
    const s = seed();
    s.homeowner_threads = [{ id: 't-a', community_id: 'c-1', property_id: 'p-1', primary_contact_id: 'k-1', subject: 'Gate', next_action_status: 'open', assigned_persona: 'claire' }];
    const db = memDb(s);
    const auth = { id: 'auth-1', persona: 'claire', action_class: 'routine_correspondence', version: 1, granted_via: 'in_app' };
    await T.postToThread(db, { thread_id: 't-a', author: { persona: 'claire' }, body: 'The gate code is in the portal.', deps: deps({ loadAuthority: async () => auth }) });
    const a = db.tables.audit_events.find((x) => x.actor_persona === 'claire');
    assert.strictEqual(a.delegated_authority_id, 'auth-1');
    assert.strictEqual(db.tables.messages[0].claire_metadata_jsonb.authority.id, 'auth-1');
    await T.postToThread(db, { thread_id: 't-a', author: { staff: { id: 's-1', email: 'x@bedrocktx.com', name: 'X' } }, body: 'Following up.', deps: deps({ loadAuthority: async () => { throw new Error('staff must not look one up'); } }) });
    assert.ok(!('authority' in db.tables.messages[1].claire_metadata_jsonb));
  });

  await check('emailed reply: tied to the conversation\'s lot and homeowner; its files show on the conversation; existing values kept', async () => {
    T._resetRegistry();
    const s = withSent();
    s.email_messages = [{ id: 'e-f', direction: 'inbound', mailbox: 'annie@bedrocktx.com', conversation_id: 'CONV-7', sender_email: 'pat@example.com', body_full: 'Plan attached.', resolved_property_id: null, resolved_contact_id: null, community_id: null }];
    s.email_attachments = [{ id: 'a-1', email_message_id: 'e-f', filename: 'plan.pdf', mime: 'application/pdf', size_bytes: 1200, storage_path: 'email_attachments/e-f/plan.pdf', resolved_property_id: null, resolved_contact_id: null, community_id: null }];
    const db = memDb(s);
    const r = await T.linkInboundEmail(db, { ...s.email_messages[0] }, { deps: { heldReplies } });
    const hub = db.tables.email_messages.find((e) => e.id === 'e-f');
    assert.strictEqual(hub.resolved_property_id, 'p-1'); assert.strictEqual(hub.resolved_contact_id, 'k-1'); assert.strictEqual(hub.community_id, 'c-1'); assert.strictEqual(hub.thread_id, 't-7');
    const att = db.tables.email_attachments[0];
    assert.strictEqual(att.resolved_property_id, 'p-1'); assert.strictEqual(att.resolved_contact_id, 'k-1');
    const m = db.tables.messages.find((x) => x.id === r.message_id);
    assert.deepStrictEqual(m.attachments_jsonb, [{ storage_path: 'email_attachments/e-f/plan.pdf', filename: 'plan.pdf', mime: 'application/pdf', size_bytes: 1200 }]);
    // Files archived after the link (the ingest order) arrive by the second sync; running it again changes nothing.
    db.tables.email_attachments.push({ id: 'a-2', email_message_id: 'e-f', filename: 'photo.jpg', mime: 'image/jpeg', size_bytes: 900, storage_path: 'email_attachments/e-f/photo.jpg', resolved_property_id: 'p-other', resolved_contact_id: null, community_id: null });
    const th = await T.loadThread(db, { thread_id: 't-7' });
    await T.syncEmailedFiles(db, { emailId: 'e-f', messageId: r.message_id, thread: th });
    await T.syncEmailedFiles(db, { emailId: 'e-f', messageId: r.message_id, thread: th });
    assert.strictEqual(m.attachments_jsonb.length, 2);
    assert.strictEqual(db.tables.email_attachments[1].resolved_property_id, 'p-other', 'a value the sender match found is never overwritten');
    assert.strictEqual(db.tables.email_attachments[1].resolved_contact_id, 'k-1');
  });

  await check('emailed reply already in the conversation: linking again repairs its lot, homeowner and files', async () => {
    T._resetRegistry();
    const s = withSent();
    s.email_messages = [{ id: 'e-old', direction: 'inbound', mailbox: 'annie@bedrocktx.com', conversation_id: 'CONV-7', sender_email: 'pat@example.com', body_full: 'x', resolved_property_id: null, resolved_contact_id: null, community_id: null, thread_id: 't-7' }];
    s.messages.push({ id: 'm-old', thread_id: 't-7', direction: 'inbound', email_message_id: 'e-old', attachments_jsonb: [] });
    s.email_attachments = [{ id: 'a-o', email_message_id: 'e-old', filename: 'plan.pdf', mime: 'application/pdf', size_bytes: 10, storage_path: 'email_attachments/e-old/plan.pdf', resolved_property_id: null, resolved_contact_id: null, community_id: null }];
    const db = memDb(s);
    const r = await T.linkInboundEmail(db, { ...s.email_messages[0] }, { deps: { heldReplies } });
    assert.strictEqual(r.existing, true);
    const hub = db.tables.email_messages[0];
    assert.strictEqual(hub.resolved_property_id, 'p-1'); assert.strictEqual(hub.resolved_contact_id, 'k-1');
    assert.strictEqual(db.tables.messages.find((m) => m.id === 'm-old').attachments_jsonb.length, 1);
    assert.strictEqual(db.tables.email_attachments[0].resolved_property_id, 'p-1');
  });

  await check('emailed reply: a lot the sender match already found is kept', async () => {
    T._resetRegistry();
    const s = withSent();
    const db = memDb(s);
    const email = { id: 'e-k', direction: 'inbound', mailbox: 'annie@bedrocktx.com', conversation_id: 'CONV-7', sender_email: 'pat@example.com', body_full: 'ok', resolved_property_id: 'p-found', resolved_contact_id: 'k-found', community_id: 'c-1' };
    s.email_messages = [{ ...email }]; db.tables.email_messages = [{ ...email }];
    await T.linkInboundEmail(db, email, { deps: { heldReplies } });
    const hub = db.tables.email_messages[0];
    assert.strictEqual(hub.resolved_property_id, 'p-found'); assert.strictEqual(hub.resolved_contact_id, 'k-found');
  });

  await check('runThreadHooks: a failing hook becomes an Amanda item, never an exception', async () => {
    T._resetRegistry(); heldLog.held.length = 0;
    T.registerThreadHook('acc_decision', async () => { throw new Error('case closed'); });
    const r = await T.runThreadHooks(memDb(seed()), { thread: { id: 't', related_type: 'acc_decision', subject: 's', assigned_persona: 'annie' }, message: { id: 'm' }, deps: { heldReplies } });
    assert.strictEqual(r[0].ok, false); assert.strictEqual(heldLog.held.length, 1); assert.strictEqual(heldLog.held[0].persona, 'annie');
  });

  console.log(failures ? `\n${failures} FAILED` : '\nall conversation layer checks passed');
  process.exit(failures ? 1 : 0);
})();
