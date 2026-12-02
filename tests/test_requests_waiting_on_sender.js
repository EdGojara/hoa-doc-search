// tests/test_requests_waiting_on_sender.js  (Ed 2026-11-28)
// Every AI teammate, when a request cannot be completed for missing information: look first (records,
// thread, attachments), ask once in the thread through the internal-send gate, keep ownership as
// waiting_on_sender, resume on the reply or on the record appearing, follow up on business days, flag
// Amanda, confirm only after verification. Plus the shared-engine fixes of the same day: the check
// intake batch id, attachments on earlier messages, an address with no association, research before
// asking (unposted interest), unrelated findings kept out of replies, "no invoice" not a defect, a tool
// failure never reported as the sender's document problem.
// Synthetic data only. Offline: no network, no model, no database.
const assert = require('assert');
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost:1';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'test';

const P = require('../lib/lookups/principal');
const E = require('../lib/team/answer_engine');
const IA = require('../lib/team/inbox_answer');
const WR = require('../lib/team/work_requests');
const BD = require('../lib/team/business_days');
const IR = require('../lib/amanda/internal_replies');
const WT = require('../lib/team/work_tools');
const TC = require('../lib/team/thread_context');
const AP = require('../lib/lookups/account_position');

let failed = 0; const queue = [];
const check = (name, fn) => queue.push([name, fn]);

// ---- an in-memory Supabase (filters eq / in / neq / is / ilike / gt / gte / lte / lt / json paths / contains) --
function getPath(row, col) {
  if (!col.includes('->')) return col.includes('.') ? col.split('.').reduce((o, k) => (o == null ? o : o[k]), row) : row[col];
  const parts = col.split(/->>?/);
  let v = row[parts[0]];
  for (const k of parts.slice(1)) v = v == null ? v : v[k];
  return v == null ? null : (col.includes('->>') ? String(v) : v);
}
const contains = (a, b) => { if (b == null || typeof b !== 'object') return a === b; if (Array.isArray(b)) return Array.isArray(a) && b.every((x) => a.includes(x)); return a && typeof a === 'object' && Object.keys(b).every((k) => contains(a[k], b[k])); };
function memDb(tables = {}, { notNull = {} } = {}) {
  const t = (n) => (tables[n] = tables[n] || []);
  let seq = 0;
  function from(name) {
    const filters = []; let op = 'select'; let payload = null; let single = null; let lim = null;
    const b = {};
    const add = (f) => { filters.push(f); return b; };
    b.select = () => b; b.order = () => b; b.range = () => b; b.or = () => b;
    b.limit = (n) => { lim = n; return b; };
    b.eq = (c, v) => add((r) => String(getPath(r, c)) === String(v));
    b.neq = (c, v) => add((r) => String(getPath(r, c)) !== String(v));
    b.in = (c, vs) => add((r) => vs.map(String).includes(String(getPath(r, c))));
    b.is = (c, v) => add((r) => (v === null ? getPath(r, c) == null : getPath(r, c) === v));
    b.not = (c, o, v) => add((r) => (o === 'is' && v === null ? getPath(r, c) != null : true));
    b.ilike = (c, v) => { const re = new RegExp('^' + String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*') + '$', 'i'); return add((r) => re.test(String(getPath(r, c) || ''))); };
    b.gt = (c, v) => add((r) => String(getPath(r, c)) > String(v));
    b.gte = (c, v) => add((r) => String(getPath(r, c)) >= String(v));
    b.lte = (c, v) => add((r) => String(getPath(r, c)) <= String(v));
    b.lt = (c, v) => add((r) => String(getPath(r, c)) < String(v));
    b.contains = (c, v) => add((r) => contains(r[c], v));
    b.insert = (row) => { op = 'insert'; payload = row; return b; };
    b.update = (row) => { op = 'update'; payload = row; return b; };
    b.single = () => { single = 'one'; return b; };
    b.maybeSingle = () => { single = 'maybe'; return b; };
    b.then = (res, rej) => {
      let out;
      if (op === 'insert') {
        const rows = (Array.isArray(payload) ? payload : [payload]).map((r) => ({ id: r.id || `id-${name}-${++seq}`, created_at: new Date().toISOString(), ...r }));
        const missing = (notNull[name] || []).filter((c) => rows.some((r) => r[c] == null));
        if (missing.length) out = { data: null, error: { code: '23502', message: `null value in column "${missing[0]}" of relation "${name}" violates not-null constraint` } };
        else { t(name).push(...rows); out = { data: single ? rows[0] : rows, error: null }; }
      } else {
        let rows = t(name).filter((r) => filters.every((f) => f(r)));
        if (op === 'update') { for (const r of rows) Object.assign(r, JSON.parse(JSON.stringify(payload))); }
        if (lim != null) rows = rows.slice(0, lim);
        out = { data: single ? (rows[0] || null) : rows, error: single === 'one' && !rows[0] ? { message: 'not found' } : null };
      }
      return Promise.resolve(out).then(res, rej);
    };
    return b;
  }
  return { from, tables, rpc: async () => ({ data: null, error: { message: 'no rpc' } }), storage: { from: () => ({ upload: async () => ({ error: null }) }) } };
}

const CID = '11111111-1111-4111-8111-111111111111';
const PID = '44444444-4444-4444-8444-444444444444';
const KAT = 'kat@bedrocktx.com';
const staffDb = (extra = {}) => memDb({ user_profiles: [{ id: 'u-1', email: 'cm@bedrocktx.com', role: 'staff', is_active: true, full_name: 'Casey Manager' }], ...extra });
const mail = (over = {}) => ({ id: 'e1', mailbox: KAT, direction: 'inbound', classification: 'internal', conversation_id: 'conv-1', internet_message_id: '<imid-1>', graph_id: 'g1', sender_email: 'cm@bedrocktx.com', sender_name: 'Casey Manager', subject: '100 Example Creek Lane', body_full: 'Hi Kat,\n\nPlease record the payment for 100 Example Creek Lane as received 11/03.', has_attachments: false, community_id: CID, received_at: '2026-11-27T15:00:00Z', ...over });
const needsInfo = (missing, over = {}) => async () => ({ ok: true, kind: 'work_request', answer: 'I need the check to record it.', evidence: [], resolved: false, needs: [], handoffs: [], proposed_actions: [], tool_calls: 2, work: { status: 'needs_info', missing, done: [] }, work_steps: [], work_records: {}, corpus: '', ...over });
const baseDeps = (over = {}) => ({ anthropic: {}, thread: { messages: [], attachment_sources: [] }, recipients: async () => ({ to: [], cc: [] }), findInRecords: async () => ({ receipts: [], scans: [] }), resume: null, ...over });
const CHECK_ITEM = { item: 'a scan or photo of the check (front)', why: 'your email has no image of the check and it is not in Check Receipts yet, so I cannot see the amount or check number' };

// ---- 1. states ----------------------------------------------------------------------------------
check('states: waiting_on_sender from received / prepared / blocked; onward to the working states; maps to waiting_third_party', () => {
  for (const f of ['received', 'prepared', 'blocked']) assert.ok(WR.canTransition(f, 'waiting_on_sender'), f);
  for (const t of ['received', 'prepared', 'awaiting_authorization', 'executed', 'blocked', 'cannot_complete']) assert.ok(WR.canTransition('waiting_on_sender', t), t);
  assert.ok(!WR.canTransition('waiting_on_sender', 'confirmed') && !WR.canTransition('waiting_on_sender', 'verified'), 'never straight to completion');
  assert.ok(!WR.canTransition('awaiting_authorization', 'waiting_on_sender') && !WR.canTransition('confirmed', 'waiting_on_sender'));
  assert.strictEqual(WR.OBJECTIVE_STATUS.waiting_on_sender, 'waiting_third_party');
  assert.ok(WR.STATES.includes('waiting_on_sender'));
});

// ---- 2. ask once ---------------------------------------------------------------------------------
check('ask once: a needs_info request opens in waiting_on_sender with what was asked; the draft is the specific ask; the same message again opens nothing new', async () => {
  const db = staffDb({ email_messages: [mail()] });
  const d = await IA.answerInbound({ supabase: db, persona: 'kat', email: mail(), deps: baseDeps({ answer: needsInfo([CHECK_ITEM]) }) });
  assert.ok(!d.hold, 'the ask is sendable');
  // Short and human: the item and why, never the request quoted back (Ed 2026-11-28).
  assert.ok(/I need a scan or photo of the check \(front\), because your email has no image/.test(d.body) && /Once you reply here I will finish it/.test(d.body), d.body);
  assert.ok(!/I have started on/.test(d.body) && !/Please record the payment/.test(d.body), 'the request is not quoted back');
  assert.strictEqual(db.tables.objectives.length, 1);
  const o = db.tables.objectives[0]; const r = o.subject_refs.request;
  assert.strictEqual(r.state, 'waiting_on_sender'); assert.strictEqual(o.status, 'waiting_third_party');
  assert.strictEqual(r.asked.items.length, 1); assert.strictEqual(r.asked.followups, 0); assert.strictEqual(r.asked.message_id, 'e1');
  assert.ok(o.next_action_due, 'the follow-up clock is on the objective');
  assert.deepStrictEqual(d.needs_from_them, [CHECK_ITEM.item]);
  // Re-processing the same inbound (ingest retry): still one request.
  await IA.answerInbound({ supabase: db, persona: 'kat', email: mail(), deps: baseDeps({ answer: needsInfo([CHECK_ITEM]) }) });
  assert.strictEqual(db.tables.objectives.length, 1);
});

check('ask once: a reply that still lacks an item already asked is NOT asked again (held, noted); a new item is asked alone', async () => {
  const db = staffDb({ email_messages: [mail()] });
  await IA.answerInbound({ supabase: db, persona: 'kat', email: mail(), deps: baseDeps({ answer: needsInfo([CHECK_ITEM]) }) });
  const o = db.tables.objectives[0];
  const reply = mail({ id: 'e2', internet_message_id: '<imid-2>', body_full: 'Will send it Monday.' });
  const d = await IA.answerInbound({ supabase: db, persona: 'kat', email: reply, deps: baseDeps({ resume: o, answer: needsInfo([{ item: 'the check image', why: 'still not attached' }]) }) });
  assert.ok(/already asked/.test(d.hold), 'no second ask');
  assert.ok(db.tables.objective_events.some((e) => /not asked again/.test(e.summary)));
  assert.strictEqual(o.subject_refs.request.asked.items.length, 1);
  const d2 = await IA.answerInbound({ supabase: db, persona: 'kat', email: mail({ id: 'e3', body_full: 'Here is the photo.', has_attachments: true }), deps: baseDeps({ resume: o, answer: needsInfo([{ item: 'the check image', why: 'the photo is blurry, the amount cannot be read' }, { item: 'the payment plan fee amount', why: 'the plan fee is not stated' }]) }) });
  assert.ok(!d2.hold, d2.hold);
  assert.ok(/payment plan fee amount/.test(d2.body) && !/check image/.test(d2.body), 'only the new item');
  assert.strictEqual(o.subject_refs.request.asked.items.length, 2);
  assert.strictEqual(db.tables.objectives.length, 1, 'never a second request');
});

// ---- 3. no ask when it is already there ---------------------------------------------------------------
check('guard: nothing already in the message, thread, attachments or records is asked for; what is truly absent is', () => {
  const G = WR.guardMissing;
  assert.strictEqual(G([CHECK_ITEM], { attachments: 1 }).kept.length, 0, 'an attachment was provided');
  assert.strictEqual(G([{ item: 'a readable scan of the check', why: 'the scan is blurry and the amount cannot be read' }], { attachments: 1 }).kept.length, 1, 'unreadable is a real ask');
  assert.strictEqual(G([CHECK_ITEM], { found: { receipts: [{ id: 'r1', amount_cents: 50000 }] } }).kept.length, 0, 'in Check Receipts');
  assert.strictEqual(G([{ item: 'the scanned letter', why: 'not attached' }], { found: { scans: [{ id: 'd1' }] } }).kept.length, 0, 'in Mail Scan');
  assert.strictEqual(G([{ item: 'the payment plan fee amount', why: 'not stated' }], { text: 'Please add the payment plan fee of $50 to the account.' }).kept.length, 0, 'the amount is in the message');
  assert.strictEqual(G([{ item: 'the payment plan fee amount', why: 'not stated' }], { text: 'Please add the payment plan fee to the account.' }).kept.length, 1, 'a fee with no amount is asked');
  assert.strictEqual(G([{ item: 'the property address', why: 'not given' }], { text: 'payment for 100 Example Creek Lane' }).kept.length, 0, 'the address is in the message');
  assert.strictEqual(G([{ item: 'which association the property is in', why: 'not named' }], { text: 'payment for 100 Example Creek Lane' }).kept.length, 1, 'genuinely ambiguous stays (which)');
  assert.strictEqual(G([{ item: 'the owner account', why: 'not given' }], { corpus: `{"property_id":"${PID}"}` }).kept.length, 0, 'the records identified it');
});

check('records first: a check already scanned into Check Receipts is not asked for; the engine runs again with it in hand', async () => {
  const db = staffDb({ email_messages: [mail()] });
  const prompts = [];
  let n = 0;
  const answer = async (a) => { prompts.push(a.question); n++; return n === 1 ? needsInfo([CHECK_ITEM])() : { ok: true, kind: 'work_request', answer: 'The check is in Check Receipts; I have sent it for authorization.', evidence: [], resolved: false, needs: [], handoffs: [], proposed_actions: [], tool_calls: 3, work: { status: 'awaiting_authorization', done: ['requested authorization'] }, work_steps: [], work_records: { receipt_ids: ['r1'], authorization_id: 'auth-1' }, corpus: '' }; };
  const found = { receipts: [{ id: 'r1', status: 'matched', check_number: '1001', amount_cents: 50000, created_at: '2026-11-27', properties: { street_address: '100 Example Creek Lane' } }], scans: [] };
  const d = await IA.answerInbound({ supabase: db, persona: 'kat', email: mail(), deps: baseDeps({ answer, findInRecords: async () => found }) });
  assert.strictEqual(n, 2); assert.ok(/ALREADY IN TRUSTED/.test(prompts[1]) && /receipt_id r1/.test(prompts[1]));
  assert.ok(!/need one thing/.test(d.body));
  assert.strictEqual(db.tables.objectives[0].subject_refs.request.state, 'awaiting_authorization');
});

check('records first: when everything asked for is already available, nothing is asked: the draft is held and the request blocked internally', async () => {
  const db = staffDb({ email_messages: [mail()] });
  const d = await IA.answerInbound({ supabase: db, persona: 'kat', email: mail({ has_attachments: true }), deps: baseDeps({ attachmentBlocks: [{ type: 'document' }], answer: needsInfo([CHECK_ITEM]) }) });
  assert.ok(/already has/.test(d.hold));
  assert.strictEqual(db.tables.objectives[0].subject_refs.request.state, 'blocked');
});

// ---- 4. resume on a reply -------------------------------------------------------------------------
async function waitingRequest(db, over = {}) {
  db.tables.email_messages = db.tables.email_messages || [mail()];
  const o = await WR.openRequest(db, { owner: 'kat', requester: { email: 'cm@bedrocktx.com', name: 'Casey Manager', kind: 'staff' }, cc: ['peer@bedrocktx.com'], thread: mail(), community: { id: CID }, summary: 'the payment for 100 Example Creek Lane', ...over });
  const asked = WR.askedBlock([CHECK_ITEM], { messageId: 'e1', now: '2026-11-27T15:30:00.000Z' });
  await WR.transition(db, o.objective.id, 'waiting_on_sender', { asked, blocker: { what: CHECK_ITEM.item } });
  return db.tables.objectives.find((x) => x.id === o.objective.id);
}

check('resume: a reply in the same conversation from the requester or a cc finds the waiting request; an outsider, another mailbox, the original or an out-of-office does not', async () => {
  const db = staffDb();
  const o = await waitingRequest(db);
  assert.strictEqual((await WR.waitingRequestFor(db, mail({ id: 'e2' }))).id, o.id);
  assert.strictEqual((await WR.waitingRequestFor(db, mail({ id: 'e2', sender_email: 'peer@bedrocktx.com' }))).id, o.id, 'cc');
  assert.strictEqual(await WR.waitingRequestFor(db, mail({ id: 'e2', sender_email: 'someone@gmail.com' })), null, 'external');
  assert.strictEqual(await WR.waitingRequestFor(db, mail({ id: 'e2', sender_email: 'other@bedrocktx.com' })), null, 'not on the thread');
  assert.strictEqual(await WR.waitingRequestFor(db, mail({ id: 'e2', mailbox: 'emma@bedrocktx.com' })), null, 'other mailbox');
  assert.strictEqual(await WR.waitingRequestFor(db, mail()), null, 'the original message itself');
  assert.strictEqual(await WR.waitingRequestFor(db, mail({ id: 'e2', subject: 'Automatic reply: out of office' })), null, 'automatic reply');
});

check('resume: the reply re-runs the engine on the request (summary + what was asked + the new message) and moves it forward; no second request', async () => {
  const db = staffDb();
  const o = await waitingRequest(db);
  let q = null;
  const answer = async (a) => { q = a.question; return { ok: true, kind: 'work_request', answer: 'Thanks, the check is registered and sent for authorization.', evidence: [], resolved: false, needs: [], handoffs: [], proposed_actions: [], tool_calls: 3, work: { status: 'awaiting_authorization', done: ['registered the check', 'requested authorization'] }, work_steps: [], work_records: { receipt_ids: ['r9'], authorization_id: 'auth-9' }, corpus: '' }; };
  const d = await IA.answerInbound({ supabase: db, persona: 'kat', email: mail({ id: 'e2', body_full: 'Sorry, attached.', has_attachments: true }), deps: baseDeps({ resume: o, answer }) });
  assert.ok(/CONTINUES AN OPEN REQUEST/.test(q) && /You asked them for: a scan or photo of the check/.test(q) && /Sorry, attached/.test(q));
  assert.strictEqual(db.tables.objectives.length, 1);
  const r = o.subject_refs.request;
  assert.strictEqual(r.state, 'awaiting_authorization'); assert.ok(r.asked.answered_at, 'the ask is marked answered'); assert.ok(o.next_action_due && o.next_action_due > new Date().toISOString(), 'the follow-up clock is replaced by the step own due date (Ed 2026-12-02)');
  assert.ok(r.records.receipt_ids.includes('r9'));
  assert.ok(d.answer_engine.request.resumed);
});

// ---- 5. resume on the record appearing --------------------------------------------------------------
check('resume: a check scanned for the request property resumes it (once per matching request); another lot does not', async () => {
  const db = staffDb({ properties: [{ id: PID, street_address: '100 Example Creek Ln' }, { id: 'p2', street_address: '200 Other Way' }] });
  const o = await waitingRequest(db);
  o.community_id = CID;
  const calls = [];
  const deps = { resume: async (a) => { calls.push(a); return { resumed: true }; } };
  const r1 = await WR.onRecordAppeared(db, { kind: 'check_receipt', communityId: CID, propertyId: 'p2', receiptId: 'rx' }, deps);
  assert.strictEqual(r1.handled, 0); assert.strictEqual(calls.length, 0);
  const r2 = await WR.onRecordAppeared(db, { kind: 'check_receipt', communityId: CID, propertyId: PID, receiptId: 'r1' }, deps);
  assert.strictEqual(r2.handled, 1); assert.strictEqual(calls[0].objective.id, o.id); assert.ok(/receipt_id r1/.test(calls[0].record));
  assert.strictEqual((await WR.onRecordAppeared(db, { kind: 'check_receipt', communityId: null, propertyId: PID }, deps)).handled, 0, 'no association, no match');
});

check('resume on record: replies in the original thread through the send gate with its own claim (request:<id>:resume:<n>)', async () => {
  const db = staffDb({ email_messages: [mail()] });
  const o = await waitingRequest(db);
  const gate = [];
  const answer = async () => ({ ok: true, kind: 'work_request', answer: 'The check is now in Check Receipts; I have sent it for authorization.', evidence: [], resolved: false, needs: [], handoffs: [], proposed_actions: [], tool_calls: 2, work: { status: 'awaiting_authorization', done: ['requested authorization'] }, work_steps: [], work_records: { authorization_id: 'auth-2' }, corpus: '' });
  const r = await IA.resumeOnRecord({ supabase: db, objective: o, record: 'A check was just scanned (receipt_id r1).', deps: { ...baseDeps({ answer }), resume: undefined, handleInternal: async (a) => { gate.push(a); return { action: 'sent' }; } } });
  assert.strictEqual(r.resumed, true); assert.strictEqual(gate.length, 1);
  assert.ok(/^request:.+:resume:\d+$/.test(gate[0].claimSuffix)); assert.strictEqual(gate[0].draft.persona, 'kat');
  assert.strictEqual(o.subject_refs.request.state, 'awaiting_authorization');
});

// ---- 6. follow-up timing and the business-day calendar ---------------------------------------------
check('calendar: weekends, US federal holidays (observed) and Bedrock office holidays are not business days', () => {
  const h26 = BD.usFederalHolidays(2026);
  for (const d of ['2026-01-01', '2026-01-19', '2026-05-25', '2026-06-19', '2026-07-03', '2026-09-07', '2026-11-11', '2026-11-26', '2026-12-25']) assert.ok(h26.has(d), d);
  assert.ok(BD.usFederalHolidays(2027).has('2027-12-31'), 'New Year 2028 (a Saturday) is observed Friday 12/31/2027');
  assert.ok(!BD.isBusinessDay('2026-11-28T18:00:00Z'), 'Saturday');
  assert.ok(!BD.isBusinessDay('2026-11-27T18:00:00Z'), 'Bedrock office holiday (day after Thanksgiving)');
  assert.ok(!BD.isBusinessDay('2026-12-25T18:00:00Z'));
  assert.ok(BD.isBusinessDay('2026-11-30T18:00:00Z'));
  assert.strictEqual(BD.addBusinessDays('2026-11-25T18:00:00Z', 1), '2026-11-30T18:00:00.000Z', 'Wed before Thanksgiving + 1 = Monday');
  assert.strictEqual(BD.addBusinessDays('2026-12-24T18:00:00Z', 1), '2026-12-28T18:00:00.000Z');
});

check('follow-ups: first after 1 business day, second after 2 more with Amanda flagged, then no more; each claimed once; never on a weekend', async () => {
  const db = staffDb({ email_messages: [mail()] });
  const o = await waitingRequest(db);   // asked Fri 11/27 15:30Z (a Bedrock holiday) -> due Mon 11/30 15:30Z
  assert.strictEqual(WR.followupDue(o.subject_refs.request.asked), '2026-11-30T15:30:00.000Z');
  const sends = [];
  const deps = { handleInternal: async (a) => { sends.push(a); return { action: 'sent' }; } };
  assert.strictEqual((await WR.followUpWaiting(db, { now: new Date('2026-11-28T16:00:00Z'), deps })).skipped, 'not a business day');
  let t = await WR.followUpWaiting(db, { now: new Date('2026-11-30T15:00:00Z'), deps });
  assert.strictEqual(t.not_due, 1); assert.strictEqual(sends.length, 0);
  t = await WR.followUpWaiting(db, { now: new Date('2026-11-30T16:00:00Z'), deps });
  assert.strictEqual(t.followups_sent, 1); assert.strictEqual(sends.length, 1);
  assert.strictEqual(sends[0].claimSuffix, `request:${o.id}:followup:1`);
  assert.ok(/Following up on my note of November 27/.test(sends[0].draft.body) && /a scan or photo of the check/.test(sends[0].draft.body));
  assert.strictEqual(sends[0].inbound.id, 'e1', 'in the original thread');
  // The same sweep again (or a second instance): the follow-up is already claimed.
  t = await WR.followUpWaiting(db, { now: new Date('2026-11-30T16:05:00Z'), deps });
  assert.strictEqual(sends.length, 1);
  const a = o.subject_refs.request.asked;
  assert.strictEqual(a.followups, 1); assert.strictEqual(WR.followupDue(a), '2026-12-02T16:00:00.000Z');
  t = await WR.followUpWaiting(db, { now: new Date('2026-12-02T17:00:00Z'), deps });
  assert.strictEqual(t.followups_sent, 1); assert.strictEqual(t.amanda_flagged, 1); assert.strictEqual(sends.length, 2);
  assert.strictEqual(sends[1].claimSuffix, `request:${o.id}:followup:2`);
  assert.ok(/If someone else should send it/.test(sends[1].draft.body));
  assert.ok(db.tables.objective_events.some((e) => e.actor === 'amanda' && /I am overseeing it/.test(e.summary) && /Ed is not involved/.test(e.summary)));
  assert.ok(o.subject_refs.request.asked.amanda_flagged_at);
  t = await WR.followUpWaiting(db, { now: new Date('2026-12-10T17:00:00Z'), deps });
  assert.strictEqual(t.exhausted, 1); assert.strictEqual(sends.length, 2, 'no third email');
});

check('follow-ups: two sweeps racing on the same follow-up send it once (compare-and-set on asked.followups)', async () => {
  const db = staffDb({ email_messages: [mail()] });
  await waitingRequest(db);
  const sends = [];
  const deps = { handleInternal: async (a) => { sends.push(a); return { action: 'sent' }; } };
  await Promise.all([WR.followUpWaiting(db, { now: new Date('2026-11-30T16:00:00Z'), deps }), WR.followUpWaiting(db, { now: new Date('2026-11-30T16:00:00Z'), deps })]);
  assert.strictEqual(sends.length, 1);
});

check('follow-ups: a follow-up the send gate refuses is recorded for a person, not retried as a second email', async () => {
  const db = staffDb({ email_messages: [mail()] });
  const o = await waitingRequest(db);
  let n = 0;
  const deps = { handleInternal: async () => { n++; return { action: 'review', reasons: ['send check failed'] }; } };
  const t = await WR.followUpWaiting(db, { now: new Date('2026-11-30T16:00:00Z'), deps });
  assert.strictEqual(t.held, 1);
  await WR.followUpWaiting(db, { now: new Date('2026-11-30T17:00:00Z'), deps });
  assert.strictEqual(n, 1);
  assert.ok(db.tables.objective_events.some((e) => e.objective_id === o.id && /follow-up 1 not sent \(review/.test(e.summary)));
});

// ---- 7. Amanda's oversight --------------------------------------------------------------------------
check('Amanda: requestStatus and her briefing list waiting requests with what was asked, age, follow-ups and overdue', async () => {
  const db = staffDb({ email_messages: [mail()] });
  const o = await waitingRequest(db);
  const s = await WR.requestStatus(db, { now: Date.parse('2026-12-03T18:00:00Z') });
  assert.strictEqual(s.waiting_on_sender.length, 1);
  const w = s.waiting_on_sender[0];
  assert.strictEqual(w.id, o.id); assert.deepStrictEqual(w.asked, [CHECK_ITEM.item]); assert.strictEqual(w.followups, 0);
  assert.strictEqual(w.overdue, true, 'the first follow-up was due 11/30 and none was sent');
  assert.ok(w.age_business_days >= 3);
  assert.deepStrictEqual(s.outstanding.kat[0].waiting_on, [CHECK_ITEM.item]);
  const b = WR.waitingBriefing(s.waiting_on_sender);
  assert.ok(/REQUESTS WAITING ON THE SENDER/.test(b) && /OVERDUE/.test(b) && /Ed is not involved/.test(b));
  assert.strictEqual(WR.waitingBriefing([]), '');
});

// ---- 8. external senders, NEVER_SENDS, the gate's claim --------------------------------------------
check('external: an outside sender is never answered or asked automatically; a follow-up to an outside requester waits for a person', async () => {
  assert.strictEqual(await IA.answerInbound({ supabase: staffDb(), persona: 'kat', email: mail({ sender_email: 'owner@gmail.com' }), deps: baseDeps({ answer: needsInfo([CHECK_ITEM]) }) }), null);
  const db = staffDb({ email_messages: [mail()] });
  const o = await waitingRequest(db, { requester: { email: 'owner@gmail.com', name: 'An Owner' } });
  let n = 0;
  const r = await WR.sendInThread(db, o, { text: 'Hi', suffix: 'x', deps: { handleInternal: async () => { n++; return { action: 'sent' }; } } });
  assert.strictEqual(r.sent, false); assert.strictEqual(n, 0);
});

check('NEVER_SENDS: the front office and Tessa never send a follow-up or a notice automatically; the gate refuses them even with a claim suffix', async () => {
  const db = staffDb({ email_messages: [mail()] });
  const o = await waitingRequest(db, { owner: 'tessa' });
  let n = 0;
  const r = await WR.sendInThread(db, o, { text: 'Hi', suffix: 'x', deps: { handleInternal: async () => { n++; return { action: 'sent' }; } } });
  assert.strictEqual(r.reason, 'never_sends'); assert.strictEqual(n, 0);
  const sends = [];
  const nr = await WR.notify(db, { ...o, subject_refs: { request: { ...o.subject_refs.request, state: 'blocked', blocker: { what: 'a' } } } }, { deps: { send: async (x) => { sends.push(x); return {}; } } });
  assert.strictEqual(nr.sent, false); assert.strictEqual(sends.length, 0);
  const gs = require('../lib/email/graph_send');
  const g = await IR.handleInternal({ supabase: staffDb(), inbound: { id: 'i', mailbox: gs.CLAIRE_MAILBOX, direction: 'inbound', classification: 'internal', sender_email: 'cm@bedrocktx.com' }, draft: { body: 'Hi', persona: 'claire' }, claimSuffix: 'request:x:followup:1', deps: { dryRun: true } });
  assert.strictEqual(g.action, 'skipped');
});

check('send gate: a follow-up keeps every check (send check, restricted screen) and claims its own receipt key', async () => {
  const gs = require('../lib/email/graph_send');
  const inbound = { id: 'e1', mailbox: gs.KAT_MAILBOX, direction: 'inbound', classification: 'internal', sender_email: 'cm@bedrocktx.com', internet_message_id: '<imid-1>', subject: 'Payment' };
  const exec = [];
  const ok = await IR.handleInternal({ supabase: staffDb(), inbound, draft: { body: 'Hi Casey, following up: I still need the check scan.', persona: 'kat' }, claimSuffix: 'request:o1:followup:1', deps: { sendCheck: async () => ({ ok: true, needs_reply: true, issues: [] }), autoReply: { execute: async (a) => { exec.push(a); return { status: 'sent' }; } } } });
  assert.strictEqual(ok.action, 'sent'); assert.strictEqual(exec[0].claimSuffix, 'request:o1:followup:1');
  const restricted = await IR.handleInternal({ supabase: staffDb(), inbound, draft: { body: 'I have approved the payment to the vendor.', persona: 'kat' }, claimSuffix: 'request:o1:followup:2', deps: { sendCheck: async () => ({ ok: true, needs_reply: true, issues: [] }), autoReply: { execute: async () => { throw new Error('must not send'); } } } });
  assert.strictEqual(restricted.action, 'review');
  const unfocused = IR.parseCheck(JSON.stringify({ needs_reply: true, supported: true, no_commitments: true, courteous: true, responsive: true, focused: false, issues: ['unrelated vendor duplicate'] }));
  assert.strictEqual(unfocused.ok, false, 'an unfocused reply is not sent');
  assert.strictEqual(IR.parseCheck(JSON.stringify({ needs_reply: true, supported: true, no_commitments: true, courteous: true, responsive: true, issues: [] })).ok, true, 'unchanged without the new field');
});

// ---- 9. completion -------------------------------------------------------------------------------
check('completion: a resumed payment request is confirmed only after the records show it recorded, never because the email was answered', async () => {
  const db = staffDb({ email_messages: [mail()], homeowner_check_receipts: [{ id: 'r1', status: 'matched', check_number: '1001', amount_cents: 50000, journal_entry_id: null }], journal_entries: [] });
  const o = await waitingRequest(db);
  const answer = async () => ({ ok: true, kind: 'work_request', answer: 'Thanks, received.', evidence: [], resolved: true, needs: [], handoffs: [], proposed_actions: [], tool_calls: 1, work: { status: 'completed', done: ['received the check'] }, work_steps: [], work_records: { receipt_ids: ['r1'] }, corpus: '' });
  await IA.answerInbound({ supabase: db, persona: 'kat', email: mail({ id: 'e2' }), deps: baseDeps({ resume: o, answer }) });
  assert.strictEqual(o.subject_refs.request.state, 'prepared', 'completed is downgraded: the receipt is not recorded');
  assert.notStrictEqual(o.status, 'resolved');
});

// ---- 10. the shared-engine fixes ---------------------------------------------------------------------
check('check intake through the tool: a batch id is always passed (scan_batch_id is NOT NULL); a failure is a TOOL failure, never "unreadable"', async () => {
  const db = memDb({ communities: [{ id: CID, name: 'Example Estates', management_company_id: 'm1' }], library_documents: [], homeowner_check_receipts: [] }, { notNull: { homeowner_check_receipts: ['scan_batch_id'] } });
  const CR = require('../lib/payments/check_receipts');
  const keep = { splitUpload: CR.splitUpload, loadCandidates: CR.loadCandidates, findDuplicates: CR.findDuplicates };
  CR.splitUpload = async (f) => [{ originalname: 'p1.pdf', buffer: f.buffer, mimetype: 'application/pdf' }];
  const L = require('../lib/lookups');
  const keepRC = L.resolveCommunity; L.resolveCommunity = async () => ({ community: { id: CID, name: 'Example Estates' } });
  const extract = async () => ({ amount_cents: 12345, check_number: '2001', check_date: '2026-11-20', payer_name: 'A Payer', issues: [], raw_extracted: {} });
  const ctx = { supabase: db, principal: P.staffPrincipal({ user_id: 'u', verified: true }), asker: { email: 'cm@bedrocktx.com' }, sourceEmail: mail({ has_attachments: true }), deps: { attachments: async () => [{ filename: 'check.pdf', buffer: Buffer.from('%PDF-1.4 synthetic') }], extractCheck: extract, financialsGate: async () => {} } };
  try {
    const out = await WT.runWorkTool('prepare_check_receipt', ctx, { community: 'Example Estates', treatment: 'payment on account' });
    assert.strictEqual(out.ok, true, JSON.stringify(out));
    const row = db.tables.homeowner_check_receipts[0];
    assert.ok(/^[0-9a-f-]{36}$/.test(row.scan_batch_id), 'a batch of one, like the Check Receipts API');
    assert.strictEqual(row.amount_cents, 12345);
    // The same intake with the batch id missing would fail the NOT NULL: such a failure is a tool failure.
    const failing = await WT.runWorkTool('prepare_check_receipt', { ...ctx, supabase: memDb({ communities: [{ id: CID, management_company_id: 'm1' }] }, { notNull: { homeowner_check_receipts: ['scan_batch_id', 'never_set'] } }) }, { community: 'Example Estates', treatment: 'x' });
    assert.strictEqual(failing.ok, false); assert.strictEqual(failing.failure, 'tool'); assert.ok(!/unreadable/.test(failing.error));
  } finally { Object.assign(CR, keep); L.resolveCommunity = keepRC; }
});

check('tool failure: the engine never passes it to the sender as a document problem; the request is blocked and the draft held', async () => {
  const model = { messages: { create: (() => { let i = 0; return async () => (i++ === 0 ? { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'prepare_check_receipt', input: { community: 'Example Estates', treatment: 'x' } }] } : { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ answer: 'The PDF you sent is unreadable; please resend it.', resolved: false, kind: 'work_request', work: { status: 'needs_info', missing: [{ item: 'a readable copy of the check', why: 'the PDF is unreadable' }] } }) }] }); })() } };
  const r = await E.answer({ supabase: memDb(), anthropic: model, persona: 'kat', principal: P.staffPrincipal({ user_id: 'u', verified: true }), question: 'record this', deps: { runWorkTool: async () => WT.toolFailure('Check Receipts intake failed: null value in column "scan_batch_id"') } });
  assert.strictEqual(r.work.status, 'blocked'); assert.deepStrictEqual(r.work.missing, []);
  assert.ok(/nothing is needed from the sender/.test(r.work.blocker.needs));
  const db = staffDb({ email_messages: [mail()] });
  const d = await IA.answerInbound({ supabase: db, persona: 'kat', email: mail({ has_attachments: true }), deps: baseDeps({ attachmentBlocks: [], answer: async () => r }) });
  assert.ok(/tool failed/.test(d.hold), d.hold);
  assert.strictEqual(db.tables.objectives[0].subject_refs.request.state, 'blocked');
});

check('earlier attachments: the thread lists earlier messages with files; the check tool reads the first message when the follow-up has none', async () => {
  const db = memDb({ email_messages: [
    { id: 'm1', conversation_id: 'c', direction: 'inbound', mailbox: KAT, sender_email: 'cm@bedrocktx.com', body_full: 'Please record this check.', received_at: '2026-11-27T10:00:00Z', has_attachments: true, graph_id: 'g-m1' },
    { id: 'm2', conversation_id: 'c', direction: 'outbound', mailbox: KAT, body_full: 'Which association?', received_at: '2026-11-27T10:05:00Z' },
  ] });
  const t = await TC.loadThread(db, { id: 'm3', conversation_id: 'c', received_at: '2026-11-27T11:00:00Z' });
  assert.deepStrictEqual(t.attachment_sources.map((s) => s.id), ['m1']);
  assert.ok(t.messages[0].has_attachments);
  const fetched = [];
  const got = await WT.attachedPdfs({ sourceEmail: { id: 'm3', has_attachments: false }, threadSources: t.attachment_sources, deps: { attachments: async (m) => { fetched.push(m.id); return [{ filename: 'check.pdf', buffer: Buffer.from('x') }]; } } });
  assert.strictEqual(got.files.length, 1); assert.ok(got.source.earlier); assert.deepStrictEqual(fetched, ['m1']);
  const none = await WT.attachedPdfs({ sourceEmail: { id: 'm3' }, threadSources: [] });
  assert.strictEqual(none.failure, 'none');
  const broken = await WT.attachedPdfs({ sourceEmail: { id: 'm3', has_attachments: true, graph_id: 'g' }, deps: { attachments: async () => { throw new Error('graph 503'); } } });
  assert.strictEqual(broken.failure, 'tool', 'a fetch failure is ours');
});

check('address with no association: resolved across the associations the asker can see; the engine is told; never asked', async () => {
  const db = memDb({ properties: [{ id: PID, street_address: '100 Example Creek Ln', community_id: CID, communities: { name: 'Example Estates' } }, { id: 'p2', street_address: '100 Other Way', community_id: CID }] });
  const f = await AP.findProperty(P.staffPrincipal({ user_id: 'u', verified: true }), { address: '100 Example Creek Lane' }, { supabase: db });
  assert.strictEqual(f.unique, true); assert.strictEqual(f.matches[0].property_id, PID); assert.strictEqual(f.matches[0].community, 'Example Estates');
  // Another association's staff view: the property is outside what the asker can see, so it is not returned.
  const other = { ...P.staffPrincipal({ user_id: 'u2', verified: true }), communities: ['99999999-9999-4999-8999-999999999999'] };
  const none = await AP.findProperty(other, { address: '100 Example Creek Lane' }, { supabase: db });
  assert.strictEqual(none.count, 0);
  let q = null;
  const d = await IA.answerInbound({ supabase: staffDb({ email_messages: [] }), persona: 'kat', email: mail({ community_id: null }), deps: baseDeps({ findProperty: async () => f, answer: async (a) => { q = a.question; return needsInfo([{ item: 'which community the property is in', why: 'no association named' }])(); } }) });
  assert.ok(/ADDRESS RESOLVED IN TRUSTED: 100 Example Creek Ln is in Example Estates/.test(q));
  assert.ok(!/which community/.test(d.body), 'the association is never asked for');
});

check('research before asking: account_position shows interest computed but not posted, labeled history, and checks on the lot', async () => {
  const L = require('../lib/ar/current_owner_ledger'); const MI = require('../lib/ar/monthly_interest');
  const keep = { a: L.currentOwnerActivity, b: L.currentOwnerBalance, c: MI.loadInputs, d: MI.computeInterest };
  L.currentOwnerActivity = async () => [{ transaction_date: '2026-11-03', description: 'Payment plan fee', txn_type: 'charge', amount_cents: 2500, running_balance_cents: 50000 }, { transaction_date: '2026-07-31', description: 'Balance brought forward', txn_type: 'charge', amount_cents: 47500 }, { transaction_date: '2026-05-01', description: '2026 assessment', txn_type: 'charge', amount_cents: 47500 }];
  L.currentOwnerBalance = async () => ({ balance_cents: 47500, most_recent_txn_date: '2026-11-03' });
  MI.loadInputs = async () => ({});
  MI.computeInterest = ({ runDate }) => ({ items: [{ property_id: PID, interest_cents: 500, eligible_principal_cents: 47500, description: `Interest ${runDate}`, skip: false }] });
  const db = memDb({ properties: [{ id: PID, street_address: '100 Example Creek Ln', community_id: CID }], communities: [{ id: CID, name: 'Example Estates', gl_cutover_date: '2026-07-31' }], community_accounting_automation: [{ community_id: CID, process: 'interest', enabled: true, settings: { rate_bps: 1000, grace_days: 30 } }], accounting_runs: [{ community_id: CID, process: 'journal_entry', period_month: '2026-11-01', status: 'prepared' }], homeowner_check_receipts: [], objectives: [] });
  try {
    const r = await AP.accountPosition(P.staffPrincipal({ user_id: 'u', verified: true }), { property_id: PID }, { supabase: db, today: '2026-11-28' });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.interest.computed_not_posted.length, 3); assert.strictEqual(r.interest.computed_not_posted_total, 15);
    assert.strictEqual(r.balance, 475); assert.strictEqual(Math.round((r.balance + r.interest.computed_not_posted_total + 25) * 100) / 100, 515, 'a payment of $515.00 is the balance + 3 months of unposted interest + the $25 fee');
    assert.deepStrictEqual(r.transactions.map((t) => t.period), ['current', 'current', 'pre-conversion history'], 'BBF is current; before the cutover is history');
    assert.strictEqual(r.unposted_runs.length, 1);
  } finally { L.currentOwnerActivity = keep.a; L.currentOwnerBalance = keep.b; MI.loadInputs = keep.c; MI.computeInterest = keep.d; }
  assert.deepStrictEqual(AP.recentRunDates('2026-11-28', 3), ['2026-09-01', '2026-10-01', '2026-11-01']);
  // Internal accounting work is never exposed to the homeowner portal: account_position is staff-only.
  const own = P.homeownerPrincipal({ portalUserId: 'p1', communityId: CID, propertyIds: [PID], financials: true });
  assert.ok(!require('../lib/lookups').toolsFor(own).some((t) => t.name === 'account_position' || t.name === 'find_property'));
  assert.strictEqual((await require('../lib/lookups').runLookup('account_position', own, { property_id: PID })).error, 'forbidden');
  const kat = require('../lib/team/capabilities').personaFor('kat');
  assert.ok(kat.tools.includes('account_position') && kat.tools.includes('find_property'));
});

check('focus: unrelated exceptions are kept out of the reply (held) and filed as objectives for the right teammate when checked outstanding; "no invoice" is not a defect', async () => {
  assert.ok(E.NO_INVOICE_ONLY('25 GL entries with no invoice'));
  assert.ok(E.NO_INVOICE_ONLY('convenience fee posted without an AP invoice'));
  assert.ok(!E.NO_INVOICE_ONLY('vendor invoice 123 posted twice to two associations'));
  const issues = E.replyIssues({ answer: 'The payment is recorded as prepared. Separately, a landscaping invoice is posted twice and the imports are stale.', context: 'Please record the payment for 100 Example Creek Lane' });
  assert.ok(issues.some((i) => /unrelated/.test(i)));
  assert.deepStrictEqual(E.replyIssues({ answer: 'The duplicate invoice you asked about is posted twice.', context: 'Is the duplicate invoice posted twice?' }), []);
  const db = staffDb({ email_messages: [mail()] });
  const answer = async () => ({ ok: true, kind: 'work_request', answer: 'I registered the check and sent it for authorization.', evidence: [], resolved: false, needs: [], handoffs: [], proposed_actions: [], tool_calls: 3, work: { status: 'awaiting_authorization', done: ['registered'] }, work_steps: [], work_records: {}, corpus: '',
    side_findings: [{ teammate: 'emma', finding: 'A vendor bill appears posted to two associations', checked_outstanding: true, evidence: 'open in Payables today' }, { teammate: 'kat', finding: 'An old import looks stale', checked_outstanding: false }] });
  const d = await IA.answerInbound({ supabase: db, persona: 'kat', email: mail(), deps: baseDeps({ answer }) });
  assert.ok(!d.hold, d.hold);
  assert.ok(!/vendor bill|stale/.test(d.body), 'not in the reply');
  const filed = db.tables.objectives.filter((o) => /^finding:/.test(o.subject_key || ''));
  assert.strictEqual(filed.length, 1); assert.strictEqual(filed[0].owner_persona, 'emma'); assert.strictEqual(filed[0].accountable_persona, 'amanda');
  // The engine drops a "no invoice" finding before it is ever filed.
  const model = { messages: { create: async () => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ answer: 'Done looking.', resolved: false, kind: 'question', side_findings: [{ teammate: 'kat', finding: '25 GL entries with no invoice', checked_outstanding: true }] }) }] }) } };
  const r = await E.answer({ supabase: memDb(), anthropic: model, persona: 'kat', principal: P.staffPrincipal({ user_id: 'u', verified: true }), question: 'q' });
  assert.deepStrictEqual(r.side_findings, []);
});

check('honesty guards: "posted / done" without an executed tracked request, and asking for an attachment already provided, are held', async () => {
  assert.ok(E.replyIssues({ answer: 'I have recorded the payment to the account.', tracked: 'prepared' }).some((i) => /posted or done/.test(i)));
  assert.deepStrictEqual(E.replyIssues({ answer: 'I am processing it now and will confirm here once it is recorded.', tracked: 'prepared' }), [], 'a brief acknowledgment is fine');
  assert.deepStrictEqual(E.replyIssues({ answer: 'This is done: recorded, JE-2026-00001.', tracked: 'confirmed' }), []);
  assert.ok(E.replyIssues({ answer: 'Could you please resend the check scan?', attachments: 1 }).length);
  assert.deepStrictEqual(E.replyIssues({ answer: 'The scan is cut off; could you resend the check scan with the amount visible?', attachments: 1 }), []);
  const db = staffDb({ email_messages: [mail()] });
  const d = await IA.answerInbound({ supabase: db, persona: 'kat', email: mail(), deps: baseDeps({ answer: async () => ({ ok: true, kind: 'question', answer: 'I have posted it to the ledger.', evidence: [], resolved: true, needs: [], handoffs: [], proposed_actions: [], tool_calls: 1, work: { status: 'none' }, work_steps: [], work_records: {}, corpus: '' }) }) });
  assert.ok(/reply guard/.test(d.hold));
});

check('payment documents go to the engine, not the statement review (which reported unrelated book exceptions)', () => {
  const KR = require('../lib/accounting/kat_review');
  assert.ok(KR.isPaymentDocument({ filename: '100 Example Creek Payment on Acct.pdf', subject: 'Re: payment' }));
  assert.ok(KR.isPaymentDocument({ filename: 'scan.pdf', text: 'Please record this check as a prepayment' }));
  assert.ok(!KR.isPaymentDocument({ filename: 'October Balance Sheet.pdf', subject: 'financials' }));
  assert.ok(!KR.isPaymentDocument({ filename: 'Bank Rec Oct.pdf', text: 'payment cleared' }), 'a reconciliation is still reviewed');
});

// ---- 11. adopting an existing blocked request ---------------------------------------------------------
check('adopt: a request blocked on the sender (ask already sent) becomes waiting_on_sender without re-sending; replies after the ask are reported', async () => {
  const db = staffDb({ email_messages: [mail(), mail({ id: 'e2', received_at: '2026-11-27T16:00:00Z', has_attachments: true })] });
  const o = await WR.openRequest(db, { owner: 'kat', requester: { email: 'cm@bedrocktx.com', name: 'Casey Manager' }, thread: mail(), community: { id: CID }, summary: 'the payment' });
  await WR.transition(db, o.objective.id, 'blocked', { blocker: { what: 'the check itself', why: 'no image', needs: 'please scan the check into Check Receipts, or reply here with a photo of it' } });
  db.tables.objective_events.push({ objective_id: o.objective.id, at: '2026-11-27T15:30:00Z', kind: 'message_out', summary: 'Replied in the original thread (blocked).' });
  const dry = await WR.adoptBlockedAsWaiting(db, o.objective.id, { dryRun: true });
  assert.strictEqual(dry.ok, true); assert.strictEqual(dry.would.ask_resent, false);
  assert.strictEqual(dry.would.asked.asked_at, '2026-11-27T15:30:00Z'); assert.strictEqual(dry.would.next_followup_due, '2026-11-30T15:30:00.000Z');
  assert.deepStrictEqual(dry.would.replies_after_ask.map((x) => x.id), ['e2']);
  assert.strictEqual(db.tables.objectives[0].subject_refs.request.state, 'blocked', 'dry run writes nothing');
  const sendsBefore = db.tables.objective_events.filter((e) => e.kind === 'message_out').length;
  const app = await WR.adoptBlockedAsWaiting(db, o.objective.id, { dryRun: false });
  assert.strictEqual(app.ok, true); assert.strictEqual(db.tables.objectives[0].subject_refs.request.state, 'waiting_on_sender');
  assert.strictEqual(db.tables.objective_events.filter((e) => e.kind === 'message_out').length, sendsBefore, 'no ask re-sent');
  assert.strictEqual((await WR.adoptBlockedAsWaiting(db, o.objective.id, { dryRun: true })).ok, false, 'only a blocked request');
  const db2 = staffDb({ email_messages: [mail()] });
  const o2 = await WR.openRequest(db2, { owner: 'kat', requester: { email: 'cm@bedrocktx.com' }, thread: mail(), summary: 's' });
  await WR.transition(db2, o2.objective.id, 'blocked', { blocker: { what: 'x', needs: 'please send the check' } });
  assert.ok(/no record that the ask was sent/.test((await WR.adoptBlockedAsWaiting(db2, o2.objective.id)).error));
});

// ---- 12. wiring ---------------------------------------------------------------------------------
check('wiring: the follow-up sweep rides Amanda\'s existing oversight job; ingest resumes; record intake hooks; no new timers', () => {
  const fs = require('fs'); const path = require('path'); const ROOT = path.join(__dirname, '..');
  const rd = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
  const sch = rd('lib/scheduler.js');
  const job = sch.slice(sch.indexOf("name: 'builder_arc_deadlines'"), sch.indexOf("name: 'builder_assessment_accrual'"));
  assert.ok(/followUpWaiting/.test(job) && /businessDaysOnly: true/.test(job));
  assert.strictEqual((sch.match(/followUpWaiting/g) || []).length, 1, 'one place');
  const gi = rd('lib/email/graph_ingest.js');
  assert.ok(/waitingRequestFor/.test(gi) && /resume: _resume/.test(gi));
  assert.ok(/onRecordAppeared/.test(rd('api/check_receipts.js')) && /onRecordAppeared/.test(rd('api/mail_scan.js')));
  assert.ok(/waitingBriefing/.test(rd('lib/amanda/conversation.js')));
  for (const f of ['lib/team/work_requests.js', 'lib/team/business_days.js', 'lib/team/inbox_answer.js', 'lib/lookups/account_position.js', 'lib/team/work_tools.js']) assert.ok(!/setInterval|setTimeout\(/.test(rd(f)), f);
  assert.ok(/waiting on the sender|Waiting on sender/i.test(rd('scripts/seed_platform_knowledge.js')));
  assert.ok(/scanBatchId: require\('crypto'\)\.randomUUID\(\)/.test(rd('lib/team/work_tools.js')));
});

// ---- capability gaps (Ed 2026-12-01: never ask staff to compensate for a missing tool) ---------------------
const CG = require('../lib/team/capability_gaps');
const CAP_ITEM = { item: 'Who will execute the manual charge posting (no posting tool is available to me for arbitrary GL charges)', why: 'my tools prepare check receipts only' };

check('capability gap: a missing tool or executor is never missing information (guardMissing drops it as the teammate\'s own blocker)', () => {
  assert.ok(CG.isCapabilityItem(CAP_ITEM));
  assert.ok(!CG.isCapabilityItem({ item: 'the amount of the legal fee' }) && !CG.isCapabilityItem({ item: 'which lot is it for?' }));
  const g = WR.guardMissing([CAP_ITEM, { item: 'the date of the legal work', why: 'not in the email' }], { text: 'Please add the charges' });
  assert.deepStrictEqual(g.kept.map((k) => k.item), ['the date of the legal work']);
  assert.ok(g.dropped[0].capability && /capability_gap/.test(g.dropped[0].reason));
  assert.ok(CG.handsBack('Hi Celina,\n\nWho will execute the manual charge posting for these two items?'));
  assert.ok(CG.handsBack('Could you please post the late interest charge to the ledger?'));
  assert.ok(!CG.handsBack('Hi Celina,\n\nI added both charges.'));
});

check('capability gap: the request stays the teammate\'s (blocked, not waiting on the sender), the gap is filed, the reply asks nothing and never hands the work back', async () => {
  const db = staffDb({ email_messages: [mail({ body_full: 'Hi Kat,\n\nPlease add 08/01/2026 Late Interest $23.29 to 100 Example Creek Lane.' })] });
  const gaps = [];
  const d = await IA.answerInbound({ supabase: db, persona: 'kat', email: mail({ body_full: 'Hi Kat,\n\nPlease add 08/01/2026 Late Interest $23.29 to 100 Example Creek Lane.' }), deps: baseDeps({ answer: needsInfo([CAP_ITEM], { answer: 'Who will execute the manual charge posting?', work: { status: 'needs_info', missing: [CAP_ITEM], done: ['Confirmed the interest amount from the Declaration'] } }), recordGap: async (_s, a) => { gaps.push(a); return { objective_id: 'gap-1' }; } }) });
  assert.ok(!/who will/i.test(d.body), d.body);
  assert.ok(/Nothing is needed from you/.test(d.body) && /engineering item/.test(d.body) && /Confirmed the interest amount/.test(d.body), d.body);
  assert.deepStrictEqual(d.needs_from_them, []);
  const r = db.tables.objectives[0].subject_refs.request;
  assert.strictEqual(r.state, 'blocked'); assert.ok(!r.asked || !(r.asked.items || []).length, 'nothing asked of the sender');
  assert.ok(!r.asked && db.tables.objectives[0].next_action_due, 'no follow-up clock to the sender; the blocked work carries its own due date (Ed 2026-12-02)');
  assert.strictEqual(gaps.length, 1); assert.strictEqual(gaps[0].persona, 'kat'); assert.ok(/manual charge posting/.test(gaps[0].capability) && !/who will/i.test(gaps[0].capability));
});

check('capability gap: an existing request waiting on the sender for a capability question is not followed up; it becomes the teammate\'s blocker', async () => {
  const db = staffDb({ email_messages: [mail()] });
  const o = await WR.openRequest(db, { owner: 'kat', requester: { email: 'cm@bedrocktx.com', name: 'Casey Manager', kind: 'staff' }, thread: mail(), community: { id: CID }, summary: 'add charges' });
  await WR.transition(db, o.objective.id, 'waiting_on_sender', { asked: WR.askedBlock([CAP_ITEM], { messageId: 'e1', now: '2026-12-01T22:54:40.000Z' }), blocker: { what: CAP_ITEM.item } });
  const sends = [];
  const t = await WR.followUpWaiting(db, { now: new Date('2026-12-03T14:00:00Z'), deps: { handleInternal: async (a) => { sends.push(a); return { action: 'sent' }; } } });
  assert.strictEqual(sends.length, 0, 'no follow-up to the requester');
  assert.strictEqual(t.capability_gaps, 1);
  const x = db.tables.objectives.find((y) => y.id === o.objective.id);
  assert.strictEqual(x.subject_refs.request.state, 'blocked'); assert.strictEqual(x.owner_persona, 'kat');
  assert.ok(db.tables.objectives.some((y) => /^capability_gap:kat:/.test(y.subject_key || '') && y.status === 'waiting_human'), 'engineering item on the attention queue');
});

check('awaiting authorization needs a real authorization id; the engine\'s word alone leaves the work prepared', async () => {
  const db = staffDb({ email_messages: [mail()] });
  const o = await WR.openRequest(db, { owner: 'kat', requester: { email: 'cm@bedrocktx.com', name: 'Casey Manager', kind: 'staff' }, thread: mail(), community: { id: CID }, summary: 'x' });
  await WR.transition(db, o.objective.id, 'prepared', {});
  const bad = await WR.transition(db, o.objective.id, 'awaiting_authorization', {});
  assert.strictEqual(bad.ok, false); assert.ok(/real authorization id/.test(bad.error));
  const good = await WR.transition(db, o.objective.id, 'awaiting_authorization', { records: { authorization_id: 'auth-1' } });
  assert.strictEqual(good.ok, true);
});

check('internal gate: a reply handing the teammate\'s own work back to a colleague is held', async () => {
  const IR = require('../lib/amanda/internal_replies');
  const gs = require('../lib/email/graph_send');
  const recorded = [];
  const inbound = { id: 'e9', mailbox: gs.KAT_MAILBOX, direction: 'inbound', classification: 'internal', sender_email: 'cm@bedrocktx.com', subject: 'add charges', body_full: 'Please add the charges.', recipients: [gs.KAT_MAILBOX], extracted: { recipients: { to: [{ address: gs.KAT_MAILBOX }], cc: [], bcc: [], complete: true } } };
  const r = await IR.handleInternal({ supabase: staffDb({ email_messages: [inbound] }), inbound, draft: { body: 'Hi Casey,\n\nWho will execute the manual charge posting?', persona: 'kat' }, deps: { aiMailboxes: new Set(), heldReplies: { recordHeld: async (_s, a) => { recorded.push(a); return {}; } }, sendCheck: async () => { throw new Error('not reached'); } } });
  assert.strictEqual(r.action, 'review'); assert.ok(/hands_back_own_work/.test(r.reasons[0])); assert.strictEqual(recorded.length, 1);
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); console.log(`  ok  ${name}`); }
    catch (e) { failed++; console.log(`  FAIL ${name}: ${e.message.split('\n').join(' | ')} @ ${String(e.stack || '').split('\n').find((l) => /test_requests_waiting_on_sender\.js/.test(l)) || ''}`); }
  }
  console.log(failed ? `\n${failed} failed` : `\nall ${queue.length} passed`);
  process.exit(failed ? 1 : 0);
})();
