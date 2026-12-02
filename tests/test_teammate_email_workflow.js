// tests/test_teammate_email_workflow.js  (Ed 2026-12-01)
// The shared email workflow for every AI teammate: the full header (To, Cc) stored and read; the complete
// authorized thread (quoted history, recipients, dates, attachment names; protected mailboxes excluded);
// routing on the intended response (internal mail with external recipients -> the external reply path,
// Draft Queue, a person approves); nothing silently disappears (held, failed and external replies are open
// items with a reason, an owner, a follow-up and a due time; overdue alerted once); long-thread JSON parsing;
// computed dates and the date-claim send check.
// Synthetic data only. Offline: no network, no model, no database.
const assert = require('assert');
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost:1';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'test';
process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'test';

const J = require('../lib/ai/model_json');
const D = require('../lib/team/dates');
const R = require('../lib/email/recipients');
const MA = require('../lib/email/mailbox_access');
const TC = require('../lib/team/thread_context');
const RR = require('../lib/team/reply_route');
const HR = require('../lib/team/held_replies');
const XR = require('../lib/team/external_reply');
const IR = require('../lib/amanda/internal_replies');
const gs = require('../lib/email/graph_send');

let passed = 0; let failed = 0; const queue = [];
const check = (name, fn) => queue.push([name, fn]);

// ---- an in-memory Supabase (eq / in / neq / is / gte / lte / lt / like / json paths) -------------------
function getPath(row, col) {
  const c = String(col).split(':').pop();
  if (!c.includes('->')) return row[c];
  const parts = c.split(/->>?/); let v = row[parts[0]];
  for (const k of parts.slice(1)) v = v == null ? v : v[k];
  return v == null ? null : v;
}
function memDb(tables = {}) {
  const t = (n) => (tables[n] = tables[n] || []);
  let seq = 0; const log = [];
  function from(name) {
    const filters = []; let op = 'select'; let payload = null; let single = null; let lim = null; let head = false;
    const b = {};
    const add = (f) => { filters.push(f); return b; };
    b.select = (_c, o) => { if (o && o.head) head = true; return b; }; b.order = () => b; b.range = () => b; b.or = () => b;
    b.limit = (n) => { lim = n; return b; };
    b.eq = (c, v) => add((r) => String(getPath(r, c)) === String(v));
    b.neq = (c, v) => add((r) => String(getPath(r, c)) !== String(v));
    b.in = (c, vs) => add((r) => vs.map(String).includes(String(getPath(r, c))));
    b.is = (c, v) => add((r) => (v === null ? getPath(r, c) == null : getPath(r, c) === v));
    b.not = () => b;
    b.like = (c, v) => { const re = new RegExp('^' + String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*') + '$'); return add((r) => re.test(String(getPath(r, c) || ''))); };
    b.ilike = (c, v) => { const re = new RegExp('^' + String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*') + '$', 'i'); return add((r) => re.test(String(getPath(r, c) || ''))); };
    b.gte = (c, v) => add((r) => String(getPath(r, c)) >= String(v));
    b.lte = (c, v) => add((r) => String(getPath(r, c)) <= String(v));
    b.lt = (c, v) => add((r) => String(getPath(r, c)) < String(v));
    b.insert = (row) => { op = 'insert'; payload = row; return b; };
    b.update = (row) => { op = 'update'; payload = row; return b; };
    b.single = () => { single = 'one'; return b; };
    b.maybeSingle = () => { single = 'maybe'; return b; };
    b.then = (res, rej) => {
      log.push({ name, op, payload });
      let out;
      if (op === 'insert') {
        const rows = (Array.isArray(payload) ? payload : [payload]).map((r) => ({ id: r.id || `id-${name}-${++seq}`, created_at: r.created_at || new Date().toISOString(), ...r }));
        t(name).push(...rows); out = { data: single ? rows[0] : rows, error: null };
      } else {
        let rows = t(name).filter((r) => filters.every((f) => f(r)));
        if (op === 'update') for (const r of rows) Object.assign(r, payload);
        if (lim != null) rows = rows.slice(0, lim);
        out = head ? { count: rows.length, error: null } : { data: single ? (rows[0] || null) : rows, error: single === 'one' && !rows[0] ? { message: 'not found' } : null };
      }
      return Promise.resolve(out).then(res, rej);
    };
    return b;
  }
  return { from, tables, log, rpc: async () => ({ data: null, error: { message: 'no rpc' } }) };
}

// ---- the 12/1 shape (synthetic names and addresses) ---------------------------------------------------
const OWNER = 'owner@bedrocktx.com';
const CHAIN = `Hi Amanda,

Please look at this email string and provide the necessary information to get this process started and work with Melody and Nancy.

Thanks,

Ed Owner

Confidentiality Notice: This email and any attachments are intended only for the recipient(s) named.

From: Banker,Melody <mbanker@examplebank.com>
Sent: Monday, November 30, 2026 1:19 PM
To: Ed Owner <owner@bedrocktx.com>
Cc: Teller, Nancy <nteller@examplebank.com>
Subject: FW: Integration discussion and requirements


Good afternoon, Ed,

If you're just interested in starting with the Validation/stop files, we can do that.

**This material is proprietary to Example Bank and is not to be reproduced, used or disclosed without written permission.**

From: Banker,Melody
Sent: Tuesday, July 14, 2026 12:26 PM
To: Ed Owner ( owner@bedrocktx.com ) < owner@bedrocktx.com >
Cc: Risser,Joel < jrisser@examplebank.com >
Subject: Integration discussion and requirements


Good afternoon, Ed,

Our IT group will require a naming scheme for each file, an IP address, and the format of the validation / stop file.
`;
const HEADER = { to: [{ address: 'mbanker@examplebank.com', name: 'Banker,Melody' }, { address: gs.AMANDA_MAILBOX, name: 'Amanda Albright' }], cc: [{ address: 'nteller@examplebank.com', name: 'Teller, Nancy' }], bcc: [], complete: true };
const inbound = (over = {}) => ({ id: 'in-1', mailbox: gs.AMANDA_MAILBOX, direction: 'inbound', classification: 'internal', internet_message_id: '<imid-1@x>', conversation_id: 'conv-1', graph_id: 'g-1',
  sender_email: OWNER, sender_name: 'Ed Owner', subject: 'RE: Integration discussion and requirements', body_full: CHAIN, received_at: '2026-12-01T20:09:01Z',
  recipients: ['mbanker@examplebank.com', gs.AMANDA_MAILBOX], extracted: { recipients: HEADER }, ...over });

// ---- 1. long-thread JSON parsing ----------------------------------------------------------------------
check('model JSON: a long multi-line body with raw line breaks, bare quotes, a fence and a trailing comma is read and validated', () => {
  const body = Array.from({ length: 60 }, (_, i) => `Paragraph ${i + 1}: the "validation / stop" file goes first,\tthen the rest.`).join('\n\n');
  const raw = '```json\n{"subject": "Re: Integration", "body": "' + body + '",}\n```';
  assert.throws(() => JSON.parse(raw.replace(/```(json)?/g, '')));
  const r = J.parseModelJson(raw, { strings: ['body'] });
  assert.ok(r.ok && r.repaired, JSON.stringify(r).slice(0, 200));
  assert.strictEqual(r.value.body, body);
  assert.strictEqual(r.value.subject, 'Re: Integration');
  assert.strictEqual(J.parseModelJson('{"subject":"x"}', { strings: ['body'] }).error, 'not_string:body');
  assert.strictEqual(J.parseModelJson('no json here').error, 'no_json');
  assert.ok(J.parseModelJson('Sure! {"a": 1} hope that helps').ok, 'prose around the object');
});

check('model JSON: Amanda\'s drafter no longer returns draft_unreadable on a long thread (the 12/1 failure, 3 of 4)', async () => {
  const desk = require('../lib/amanda/email_console');
  const longBody = `Hi Melody and Nancy,\n\n${Array.from({ length: 40 }, (_, i) => `Line ${i}: "naming" scheme BEDROCK_<TYPE>_<YYYYMMDD>.`).join('\n')}\n\nThank you,\nAmanda`;
  const anthropic = { messages: { create: async () => ({ content: [{ text: `{"subject": "RE: Integration", "body": "${longBody}"}` }] }) } };
  const d = await desk.draftAmandaEmail({ thought: `Reply to this long thread:\n${CHAIN.repeat(4)}` }, { anthropic });
  assert.ok(!d.degraded, JSON.stringify(d));
  assert.strictEqual(d.body, longBody);
  const bad = await desk.draftAmandaEmail({ thought: 'x' }, { anthropic: { messages: { create: async () => ({ content: [{ text: '{"subject": "only"}' }] }) } } });
  assert.strictEqual(bad.degraded, true); assert.strictEqual(bad.error, 'draft_unreadable');
});

check('model JSON: the internal send check reads an answer with raw line breaks in its issues', () => {
  const c = IR.parseCheck('{"needs_reply": true, "supported": false, "no_commitments": true, "courteous": true, "responsive": true, "focused": true, "issues": ["line one\nline two"]}');
  assert.ok(c && c.supported === false && c.issues[0].includes('line two'));
});

// ---- 2. dates ------------------------------------------------------------------------------------------
check('dates: every written date found, ages computed from the Central calendar', () => {
  const ds = D.datesIn(CHAIN);
  assert.deepStrictEqual(ds.map((d) => d.day), ['2026-11-30', '2026-07-14']);
  assert.strictEqual(D.daysBetween('2026-07-14', '2026-12-01'), 140);
  assert.ok(/140 days before today, about 4\.6 months/.test(D.ageText(140)));
  const blk = D.datesBlock({ now: new Date('2026-12-01T20:10:00Z'), text: CHAIN });
  assert.ok(/TODAY: Tuesday 2026-12-01/.test(blk) && /2026-07-14, 140 days before today/.test(blk), blk);
  assert.strictEqual(D.centralDay('2026-12-02T03:00:00Z'), '2026-12-01', 'evening UTC is still the Central day');
  assert.deepStrictEqual(D.datesIn('original July 2026 and 7/14/2026').map((d) => [d.day, d.precision]), [['2026-07-01', 'month'], ['2026-07-14', 'day']]);
});

check('dates: the send check flags "nearly a year and a half old" for a 140-day-old email, and passes true claims', () => {
  const now = new Date('2026-12-01T20:02:00Z');
  const bad = D.ageClaimIssues('Her email is nearly a year and a half old content-wise (original July 2026, revived now).', { now, sources: [CHAIN] });
  assert.strictEqual(bad.length, 1); assert.ok(/does not match/.test(bad[0]) && /140 days/.test(bad[0]), bad[0]);
  assert.deepStrictEqual(D.ageClaimIssues('Her original note is about 4 months old.', { now, sources: [CHAIN] }), []);
  assert.deepStrictEqual(D.ageClaimIssues('Melody wrote a day ago.', { now, sources: [CHAIN] }), []);
  assert.deepStrictEqual(D.ageClaimIssues('Nothing about age here.', { now, sources: [CHAIN] }), []);
  assert.deepStrictEqual(D.ageClaimIssues('This is 3 years old.', { now, sources: [] }), [], 'no dated source: nothing to check against');
  assert.strictEqual(D.ageClaims('two weeks ago and over a year old').length, 2);
});

// ---- 3. recipients -------------------------------------------------------------------------------------
check('recipients: the full Graph header is kept (To, Cc, Bcc), names as people say them; old rows fall back To-only', () => {
  const g = R.fromGraph({ toRecipients: [{ emailAddress: { address: 'MBanker@ExampleBank.com', name: 'Banker,Melody' } }], ccRecipients: [{ emailAddress: { address: 'nteller@examplebank.com', name: 'Teller, Nancy' } }], bccRecipients: [] });
  assert.deepStrictEqual(g.to, [{ address: 'mbanker@examplebank.com', name: 'Melody Banker' }]);
  assert.deepStrictEqual(g.cc, [{ address: 'nteller@examplebank.com', name: 'Nancy Teller' }]);
  assert.strictEqual(g.complete, true);
  const old = R.ofRow({ recipients: ['a@bedrocktx.com'] });
  assert.strictEqual(old.complete, false); assert.deepStrictEqual(old.cc, []);
  assert.deepStrictEqual(R.externals(R.ofRow(inbound()), { mailbox: gs.AMANDA_MAILBOX }).map((p) => p.address), ['mbanker@examplebank.com', 'nteller@examplebank.com']);
  assert.ok(R.isInternal('x@bedrocktxai.com') && !R.isInternal('x@examplebank.com'));
  assert.ok(/To: Melody Banker <mbanker@examplebank.com>.*Cc: Nancy Teller <nteller@examplebank.com>/.test(R.headerLine(R.ofRow(inbound()))));
});

check('ingest: Graph is asked for Cc and Bcc and the header is stored as extracted.recipients (plus attachment names and the route)', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '../lib/email/graph_ingest.js'), 'utf8');
  assert.ok(/toRecipients,ccRecipients,bccRecipients/.test(src));
  assert.ok(/recipients: email\.recipients_full/.test(src) && /attachment_names: \(email\.attachment_names/.test(src) && /reply_route: _route/.test(src));
  assert.ok(/recipients_full: require\('\.\/recipients'\)\.fromGraph\(m\)/.test(src));
});

// ---- 4. the complete authorized thread -------------------------------------------------------------------
check('thread: the quoted history is parsed into messages with From, Sent, To, Cc; legal footers dropped', () => {
  const p = TC.parseQuoted(CHAIN);
  assert.ok(/work with Melody and Nancy/.test(p.top));
  assert.strictEqual(p.quoted.length, 2);
  assert.deepStrictEqual(p.quoted[0].from, { name: 'Melody Banker', address: 'mbanker@examplebank.com' });
  assert.deepStrictEqual(p.quoted[0].cc, [{ name: 'Nancy Teller', address: 'nteller@examplebank.com' }]);
  assert.ok(/November 30, 2026/.test(p.quoted[0].sent));
  assert.ok(!/proprietary/.test(p.quoted[0].text), 'footer removed');
  assert.ok(/naming scheme/.test(p.quoted[1].text));
  assert.strictEqual(p.quoted[1].from.name, 'Melody Banker', '"Last,First" without an address is the same person');
});

check('thread: stored messages from protected mailboxes are never read; quoted copies of stored messages listed once; rendered with recipients and computed ages', async () => {
  const db = memDb({ email_messages: [
    { id: 'm0', conversation_id: 'conv-1', direction: 'inbound', mailbox: 'mbravo@bedrocktx.com', sender_email: 'x@examplebank.com', body_full: 'PERSONAL MAILBOX COPY', received_at: '2026-11-30T19:00:00Z' },
    { id: 'm1', conversation_id: 'conv-1', direction: 'inbound', mailbox: gs.AMANDA_MAILBOX, sender_email: 'mbanker@examplebank.com', sender_name: 'Melody Banker', body_full: "Good afternoon, Ed,\n\nIf you're just interested in starting with the Validation/stop files, we can do that.", received_at: '2026-11-30T19:19:00Z', extracted: { recipients: { to: [{ address: OWNER }], cc: [{ address: 'nteller@examplebank.com' }], bcc: [], complete: true }, attachment_names: ['spec.pdf'] } },
    { id: 'm9', conversation_id: 'conv-1', direction: 'inbound', mailbox: gs.TESSA_MAILBOX, sender_email: OWNER, body_full: 'OWNER-PRIVATE', received_at: '2026-11-30T20:00:00Z' },
  ] });
  const th = await TC.loadThread(db, inbound(), { persona: 'amanda' });
  assert.deepStrictEqual(th.messages.map((m) => m.text.slice(0, 16)), ['Good afternoon, ']);
  assert.strictEqual(th.dropped_unreadable, 2);
  assert.strictEqual(th.current.quoted.length, 1, 'the Nov 30 quote is the stored message; only the July one remains');
  const text = TC.renderThread(th, { email: inbound(), now: new Date('2026-12-01T20:10:00Z') });
  assert.ok(!/PERSONAL MAILBOX COPY|OWNER-PRIVATE/.test(text));
  assert.ok(/Attachments: spec\.pdf/.test(text));
  assert.ok(/Cc: Nancy Teller <nteller@examplebank\.com>/.test(text), 'Cc on the message now');
  assert.ok(/2026-07-14 \(140 days before today/.test(text), 'the July message dated with its computed age');
  assert.ok(/TODAY: Tuesday 2026-12-01/.test(text));
  assert.ok(MA.canTeammateRead('amanda', 'info@bedrocktx.com') && !MA.canTeammateRead('amanda', 'mbravo@bedrocktx.com') && !MA.canTeammateRead('amanda', gs.ED_MAILBOX) && MA.canTeammateRead('tessa', gs.TESSA_MAILBOX) && !MA.canTeammateRead('kat', gs.TESSA_MAILBOX));
});

check('thread: a very long conversation is bounded, oldest trimmed first with a note', () => {
  const th = { messages: Array.from({ length: 30 }, (_, i) => ({ when: `2026-11-${String(i % 28 + 1).padStart(2, '0')}T10:00:00Z`, from: `P${i}`, text: `message ${i} `.repeat(200), recipients: R.ofRow({ recipients: [] }) })), current: TC.currentOf(inbound()) };
  const text = TC.renderThread(th, { email: inbound(), max: 8000 });
  assert.ok(text.length < 9000);
  assert.ok(/oldest message\(s\) of a long conversation left out/.test(text));
  assert.ok(/THE MESSAGE NOW/.test(text), 'the message now is always kept');
});

check('answer engine: given the rendered thread, its prompt carries the complete conversation and the computed-dates rule', async () => {
  const E = require('../lib/team/answer_engine');
  const P = require('../lib/lookups/principal');
  let seen = '';
  const anthropic = { messages: { create: async (req) => { seen = typeof req.messages[0].content === 'string' ? req.messages[0].content : req.messages[0].content[0].text; return { content: [{ type: 'text', text: '{"kind":"question","answer":"ok","resolved":true,"evidence":[],"needs":[]}' }], stop_reason: 'end_turn' }; } } };
  await E.answer({ supabase: memDb(), anthropic, persona: 'amanda', principal: P.staffPrincipal({ user_id: 'u', name: 'S', verified: true }), question: 'Subject: x\nwork with Melody', deps: { threadText: TC.renderThread({ messages: [], current: TC.currentOf(inbound()) }, { email: inbound() }) } });
  assert.ok(/THE COMPLETE CONVERSATION/.test(seen) && /never say a chain or forward "has not come through"/.test(seen), seen.slice(0, 300));
  assert.ok(/Our IT group will require/.test(seen), 'the quoted July message is in the prompt');
  assert.ok(/use the ages computed/.test(seen));
});

// ---- 5. routing on the intended response ---------------------------------------------------------------
check('route: the 12/1 email (owner, external To + Cc, "work with Melody and Nancy") goes to the external reply path, To Melody and Nancy, Cc the owner', () => {
  const r = RR.decideRoute({ email: inbound() });
  assert.strictEqual(r.kind, 'external_reply');
  assert.deepStrictEqual(r.to, ['mbanker@examplebank.com', 'nteller@examplebank.com']);
  assert.deepStrictEqual(r.cc, [OWNER]);
  assert.ok(/Draft Queue/.test(r.reason));
  // The same email ingested before the full header was stored (To only): the instruction and quoted headers still route it.
  const old = RR.decideRoute({ email: inbound({ extracted: {} }) });
  assert.strictEqual(old.kind, 'external_reply'); assert.ok(old.to.includes('nteller@examplebank.com'));
});

check('route: recipients follow the instruction ("reply to Melody and cc me"; "don\'t cc me"); internal-only mail stays internal; an external sender is not routed here', () => {
  const body = `Hi Amanda,\nPlease reply to Melody and cc me.\n\n${CHAIN.slice(CHAIN.indexOf('From: Banker'))}`;
  const r = RR.decideRoute({ email: inbound({ body_full: body, recipients: [gs.AMANDA_MAILBOX], extracted: { recipients: { to: [{ address: gs.AMANDA_MAILBOX }], cc: [], bcc: [], complete: true } } }) });
  assert.strictEqual(r.kind, 'external_reply'); assert.deepStrictEqual(r.to, ['mbanker@examplebank.com']); assert.deepStrictEqual(r.cc, [OWNER]);
  const r2 = RR.decideRoute({ email: inbound({ body_full: body.replace('and cc me', ". Don't cc me"), recipients: [gs.AMANDA_MAILBOX], extracted: { recipients: { to: [{ address: gs.AMANDA_MAILBOX }], cc: [], bcc: [], complete: true } } }) });
  assert.deepStrictEqual(r2.cc, []);
  const i = RR.decideRoute({ email: inbound({ sender_email: 'cm@bedrocktx.com', body_full: 'Hi Amanda, can you work with Kat on the IRS payment?', recipients: [gs.AMANDA_MAILBOX], extracted: { recipients: { to: [{ address: gs.AMANDA_MAILBOX }], cc: [{ address: 'kat@bedrocktx.com' }], bcc: [], complete: true } } }) });
  assert.strictEqual(i.kind, 'internal');
  assert.strictEqual(RR.decideRoute({ email: inbound({ sender_email: 'mbanker@examplebank.com' }) }).kind, 'not_applicable');
  // External recipients on the message with no instruction naming anyone: reply to the external To, Cc the rest.
  const n = RR.decideRoute({ email: inbound({ body_full: 'Amanda, please take this from here.' }) });
  assert.strictEqual(n.kind, 'external_reply'); assert.deepStrictEqual(n.to, ['mbanker@examplebank.com']); assert.deepStrictEqual(n.cc.sort(), ['nteller@examplebank.com', OWNER].sort());
  // A colleague replying to a homeowner with the teammate only on Cc, asking nothing of it: not an external reply.
  const ccOnly = RR.decideRoute({ persona: 'amanda', email: inbound({ body_full: 'Hi Mrs. Smith, the gate is fixed.', extracted: { recipients: { to: [{ address: 'smith@example.com' }], cc: [{ address: gs.AMANDA_MAILBOX }], bcc: [], complete: true } } }) });
  assert.strictEqual(ccOnly.kind, 'internal'); assert.ok(/only copied/.test(ccOnly.reason));
  // Written to the alias (amanda@) rather than the mailbox identity still counts as addressed to her.
  const alias = RR.decideRoute({ persona: 'amanda', email: inbound({ body_full: 'Amanda, please take this from here.', extracted: { recipients: { to: [{ address: 'amanda@bedrocktx.com' }, { address: 'mbanker@examplebank.com' }], cc: [], bcc: [], complete: true } } }) });
  assert.strictEqual(alias.kind, 'external_reply'); assert.deepStrictEqual(alias.to, ['mbanker@examplebank.com']);
});

check('internal gate: mail with external recipients is never sent as internal mail; it is held with the external route and recorded', async () => {
  const recorded = [];
  const deps = { dryRun: false, heldReplies: { recordHeld: async (_s, a) => { recorded.push(a); return { objective_id: 'o1' }; }, closeHeld: async () => ({}) },
    aiMailboxes: new Set(), sendCheck: async () => { throw new Error('the send check must not run'); }, autoReply: { execute: async () => { throw new Error('must not send'); } } };
  const db = memDb({ email_messages: [inbound()], user_profiles: [{ email: OWNER, role: 'owner', is_active: true }] });
  const r = await IR.handleInternal({ supabase: db, inbound: inbound(), draft: { body: 'Hi Ed, here is where it stands.', persona: 'amanda' }, deps });
  assert.strictEqual(r.action, 'review');
  assert.ok(/external_reply_route/.test(r.reasons[0]));
  assert.strictEqual(recorded.length, 1); assert.strictEqual(recorded[0].kind, 'external'); assert.strictEqual(recorded[0].persona, 'amanda');
});

check('internal gate: a reply with a wrong relative age is not sent; the date reason is on the held item', async () => {
  const recorded = [];
  const plain = inbound({ recipients: [gs.AMANDA_MAILBOX], extracted: { recipients: { to: [{ address: gs.AMANDA_MAILBOX }], cc: [], bcc: [], complete: true } }, body_full: `Hi Amanda, what do you make of this?\n\n${CHAIN.slice(CHAIN.indexOf('From: Banker'))}` });
  const db = memDb({ email_messages: [plain], user_profiles: [{ email: OWNER, role: 'owner', is_active: true }] });
  const okCheck = async () => ({ ok: true, needs_reply: true, supported: true, no_commitments: true, courteous: true, responsive: true, focused: true, issues: [] });
  const deps = { heldReplies: { recordHeld: async (_s, a) => { recorded.push(a); return { objective_id: 'o2' }; }, closeHeld: async () => ({}) }, aiMailboxes: new Set(), sendCheck: okCheck, reviseDraft: async () => null, autoReply: { execute: async () => { throw new Error('must not send'); } } };
  const r = await IR.handleInternal({ supabase: db, inbound: plain, draft: { body: 'Hi Ed,\n\nMelody\'s note is nearly a year and a half old, so confirm scope first.', persona: 'amanda' }, deps });
  assert.strictEqual(r.action, 'review');
  assert.ok(r.reasons.some((x) => /date claim "nearly a year and a half old" does not match/.test(x)), r.reasons.join(' | '));
  assert.strictEqual(recorded[0].kind, 'held');
  // The same draft with a true age goes through the (stubbed) check to the send.
  const sent = [];
  const deps2 = { ...deps, autoReply: { execute: async (a) => { sent.push(a); return { status: 'sent' }; } } };
  const r2 = await IR.handleInternal({ supabase: db, inbound: plain, draft: { body: "Hi Ed,\n\nMelody's original note is about 4 months old, so confirm scope first.", persona: 'amanda' }, deps: deps2 });
  assert.strictEqual(r2.action, 'sent'); assert.strictEqual(sent.length, 1);
});

// ---- 6. the external reply path ----------------------------------------------------------------------------
check('external reply: drafted to the external people from the complete thread, staged in the Draft Queue (threaded, To/Cc per the instruction), tracked; nothing sent', async () => {
  const db = memDb({ email_messages: [inbound()] });
  let prompt = '';
  const anthropic = { messages: { create: async (req) => { prompt = req.messages[0].content; return { content: [{ text: '{"subject": "RE: Integration discussion and requirements", "body": "Hi Melody and Nancy,\n\nThank you for the July 14 requirements.\n\nThank you,\nAmanda"}' }] }; } } };
  const route = RR.decideRoute({ email: inbound() });
  const r = await XR.prepareExternalReply({ supabase: db, persona: 'amanda', email: inbound(), route, notes: 'internal notes', deps: { anthropic } });
  assert.strictEqual(r.action, 'staged', JSON.stringify(r));
  const d = db.tables.outbound_email_drafts[0];
  assert.strictEqual(d.status, 'draft'); assert.strictEqual(d.draft_kind, 'amanda_reply'); assert.strictEqual(d.source_email_ref, 'in-1');
  assert.strictEqual(d.to_email, 'mbanker@examplebank.com, nteller@examplebank.com'); assert.strictEqual(d.cc, OWNER);
  assert.ok(/EXTERNAL reply/.test(d.draft_reason) && /waiting for a person to review and send/.test(d.draft_reason));
  assert.ok(/Our IT group will require/.test(prompt) && /140 days before today/.test(prompt), 'the drafter saw the quoted chain and computed ages');
  const o = db.tables.objectives[0];
  assert.strictEqual(o.owner_persona, 'amanda'); assert.strictEqual(o.status, 'waiting_human'); assert.ok(o.next_action_due);
  assert.strictEqual(o.subject_refs.held_kind, 'external'); assert.strictEqual(o.subject_refs.draft_queue_id, d.id); assert.strictEqual(o.subject_refs.email_id, 'in-1');
});

check('external reply: never a duplicate when the reply already went out (a sent Draft Queue row or an outbound message in the conversation)', async () => {
  const sentDraft = { id: 'dq-sent', status: 'sent', to_email: 'mbanker@examplebank.com', cc: 'nteller@examplebank.com', subject: 'RE: Integration discussion and requirements', created_at: '2026-12-01T22:10:48Z', persona: 'amanda' };
  const db = memDb({ email_messages: [inbound()], outbound_email_drafts: [sentDraft] });
  const r = await XR.prepareExternalReply({ supabase: db, persona: 'amanda', email: inbound(), route: RR.decideRoute({ email: inbound() }), deps: { draft: async () => { throw new Error('must not draft'); } } });
  assert.strictEqual(r.action, 'already_replied'); assert.strictEqual(db.tables.outbound_email_drafts.length, 1);
  const db2 = memDb({ email_messages: [inbound(), { id: 'out-1', conversation_id: 'conv-1', direction: 'outbound', mailbox: gs.AMANDA_MAILBOX, recipients: ['mbanker@examplebank.com', 'nteller@examplebank.com'], created_at: '2026-12-01T22:23:19Z' }] });
  const r2 = await XR.prepareExternalReply({ supabase: db2, persona: 'amanda', email: inbound(), route: RR.decideRoute({ email: inbound() }), deps: { draft: async () => { throw new Error('must not draft'); } } });
  assert.strictEqual(r2.action, 'already_replied'); assert.ok(!(db2.tables.outbound_email_drafts || []).length);
});

check('external reply: a drafter failure (draft_unreadable) is an open item for the teammate, never silent', async () => {
  const db = memDb({ email_messages: [inbound()] });
  const anthropic = { messages: { create: async () => ({ content: [{ text: 'I could not do that.' }] }) } };
  const r = await XR.prepareExternalReply({ supabase: db, persona: 'amanda', email: inbound(), route: RR.decideRoute({ email: inbound() }), deps: { anthropic } });
  assert.strictEqual(r.action, 'failed'); assert.ok(/draft_unreadable/.test(r.reason));
  const o = db.tables.objectives[0];
  assert.strictEqual(o.subject_refs.held_kind, 'failed'); assert.strictEqual(o.priority, 'high');
  assert.ok(Date.parse(o.next_action_due) - Date.now() <= 4 * 3600e3 + 5000);
});

// ---- 7. nothing silently disappears ----------------------------------------------------------------------
check('held items: one per teammate and message (a re-run updates it), with reason, owner, follow-up, due time and links', async () => {
  const db = memDb();
  const now = new Date('2026-12-01T20:10:00Z');
  const a = await HR.recordHeld(db, { email: inbound(), persona: 'kat', kind: 'held', reasons: ['send check: unsupported claim'], workObjectiveId: 'w1', now });
  const b = await HR.recordHeld(db, { email: { ...inbound(), id: 'in-1-reingested' }, persona: 'kat', kind: 'held', reasons: ['again'], now });
  assert.ok(a.created && !b.created && a.objective_id === b.objective_id);
  assert.strictEqual(db.tables.objectives.length, 1);
  const o = db.tables.objectives[0];
  assert.strictEqual(o.owner_persona, 'kat'); assert.strictEqual(o.accountable_persona, 'amanda');
  assert.ok(/held, not sent/.test(o.next_action));
  assert.strictEqual(o.next_action_due, '2026-12-02T23:00:00.000Z', 'next business day');
  assert.strictEqual(o.subject_refs.work_objective_id, 'w1', 'link kept across the re-run');
  assert.strictEqual(o.subject_refs.email_id, 'in-1-reingested');
  assert.ok((db.tables.objective_events || []).length >= 2);
  const fri = HR.followUpFor({ kind: 'held', persona: 'kat', now: new Date('2026-12-04T20:00:00Z') });
  assert.strictEqual(fri.due.slice(0, 10), '2026-12-07', 'Friday -> Monday');
});

check('held items: the sweep closes what was answered and alerts once for what is past due', async () => {
  const db = memDb({ outbound_email_drafts: [{ id: 'dq1', status: 'sent', approved_by: 'owner' }] });
  const past = new Date('2026-12-01T10:00:00Z');
  await HR.recordHeld(db, { email: inbound({ internet_message_id: '<a>' }), persona: 'amanda', kind: 'external', draftQueueId: 'dq1', reasons: ['external'], now: past });
  await HR.recordHeld(db, { email: inbound({ internet_message_id: '<b>', conversation_id: 'conv-b', id: 'in-b' }), persona: 'emma', kind: 'held', reasons: ['send check failed'], now: past });
  const sent = [];
  const send = async (m) => { sent.push(m); return { ok: true }; };
  const later = new Date('2026-12-03T15:00:00Z');
  const r = await HR.sweep(db, { now: later, send });
  assert.strictEqual(r.settled, 1); assert.strictEqual(r.overdue, 1); assert.strictEqual(r.owner_notified, 1); assert.strictEqual(r.alerted, 0);
  const emma = db.tables.objectives.find((o) => o.owner_persona === 'emma');
  assert.strictEqual(emma.priority, 'high'); assert.ok(emma.subject_refs.owner_notified_at); assert.strictEqual(sent.length, 0, 'the owner first');
  const same = await HR.sweep(db, { now: later, send });
  assert.strictEqual(same.owner_notified, 0); assert.strictEqual(same.alerted, 0);
  const nextDay = new Date('2026-12-04T16:00:00Z');
  const r2 = await HR.sweep(db, { now: nextDay, send });
  assert.strictEqual(r2.alerted, 1); assert.strictEqual(sent.length, 1);
  assert.ok(/1 held item\(s\) past due/.test(sent[0].subject) && /Emma/.test(sent[0].text));
  assert.ok(emma.subject_refs.overdue_alerted_at); assert.strictEqual(emma.status, 'waiting_human');
  const r3 = await HR.sweep(db, { now: nextDay, send });
  assert.strictEqual(r3.alerted, 0); assert.strictEqual(sent.length, 1, "Ed's attention list once");
  assert.strictEqual(db.tables.objectives.find((o) => o.owner_persona === 'amanda').status, 'resolved');
});

check('approval queue: a draft that needs approval gets a Draft Queue row (threaded, owner, due) once; an answered message is not queued', async () => {
  const bank = inbound({ id: 'nf-1', sender_email: 'nteller@examplebank.com', sender_name: 'Nancy Teller', classification: 'vendor_general', internet_message_id: '<nf-1>', conversation_id: 'conv-nf',
    extracted: { recipients: { to: [{ address: gs.AMANDA_MAILBOX }], cc: [{ address: 'mbanker@examplebank.com' }, { address: OWNER }], bcc: [], complete: true } } });
  const db = memDb({ email_messages: [bank] });
  const a = await HR.queueForApproval(db, { email: bank, draft: { body: 'Hi Nancy,\n\nThank you.\n\nAmanda', persona: 'amanda' }, persona: 'amanda', reasons: ['external mail needs approval'] });
  assert.strictEqual(a.action, 'queued');
  const d = db.tables.outbound_email_drafts[0];
  assert.strictEqual(d.to_email, 'nteller@examplebank.com'); assert.strictEqual(d.cc, `mbanker@examplebank.com, ${OWNER}`);
  assert.strictEqual(d.source_email_ref, 'nf-1'); assert.strictEqual(d.draft_kind, 'amanda_reply'); assert.strictEqual(d.status, 'draft');
  assert.ok(/Needs approval/.test(d.draft_reason));
  const o = db.tables.objectives[0];
  assert.strictEqual(o.owner_persona, 'amanda'); assert.ok(o.next_action_due); assert.strictEqual(o.subject_refs.draft_queue_id, d.id);
  const b = await HR.queueForApproval(db, { email: bank, draft: { body: 'again', persona: 'amanda' }, persona: 'amanda' });
  assert.strictEqual(b.action, 'exists'); assert.strictEqual(db.tables.outbound_email_drafts.length, 1);
  const db2 = memDb({ email_messages: [bank, { id: 'o1', conversation_id: 'conv-nf', direction: 'outbound', mailbox: gs.AMANDA_MAILBOX, received_at: '2026-12-01T21:00:00Z' }] });
  assert.strictEqual((await HR.queueForApproval(db2, { email: bank, draft: { body: 'x' }, persona: 'amanda' })).action, 'already_replied');
  assert.ok(!(db2.tables.outbound_email_drafts || []).length);
});

check('inline images: decided on the raw HTML; real photos kept, our own signature images and small logos dropped; ingest and archive wired', () => {
  const G = require('../lib/email/graph_attachments');
  assert.ok(G.htmlHasInlineImage('<div>See photo</div><img src="cid:ii_m3x" alt="IMG_9966.jpeg">'));
  assert.ok(!G.htmlHasInlineImage('See photo IMG_9966.jpeg'), 'converted text never decides it');
  assert.ok(!G.htmlHasInlineImage('<img src="https://example.com/a.png">'));
  const kept = G.realInlineImages([
    { name: 'IMG_9966.jpeg', contentType: 'image/jpeg', size: 249568, isInline: true },
    { name: 'headshot.png', contentType: 'image/png', size: 9000, isInline: true, contentId: 'headshot' },
    { name: 'bedrock-logo.png', contentType: 'image/png', size: 9000, isInline: true, contentId: 'bedrocklogo' },
    { name: 'image001.png', contentType: 'image/png', size: 4000, isInline: true },
    { name: 'image002.png', contentType: 'image/png', size: 240000, isInline: true },
    { name: 'plan.pdf', contentType: 'application/pdf', size: 90000, isInline: false },
  ]).map((a) => a.name);
  assert.deepStrictEqual(kept, ['IMG_9966.jpeg', 'image002.png']);
  const fs = require('fs'); const path = require('path');
  const ing = fs.readFileSync(path.join(__dirname, '../lib/email/graph_ingest.js'), 'utf8');
  assert.ok(/has_inline_images: !!\(m\.body && m\.body\.contentType === 'html' && require\('\.\/graph_attachments'\)\.htmlHasInlineImage\(m\.body\.content\)\)/.test(ing));
  assert.ok(/fetchInlineImages\(mailbox, email\.graph_id\)/.test(ing) && /email\.has_attachments = true/.test(ing), 'a message with real inline images counts as having attachments for every reader');
  assert.ok(!/test\(email\.body_full \|\| ''\);/.test(ing.slice(ing.indexOf('_hasInlineImages'), ing.indexOf('_hasInlineImages') + 120)), 'the archive gate no longer reads converted text');
  assert.ok(/OWN_SIGNATURE_IMAGES\.has/.test(fs.readFileSync(path.join(__dirname, '../lib/email/archive_attachments.js'), 'utf8')));
});

check('already-sent and received questions are recognized ("did you receive my picture", "I sent a picture before")', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '../lib/acc/correspondence.js'), 'utf8');
  const re = eval(src.match(/const SAYS_ALREADY = (.*);\r?\n/)[1]);   // the module's own expression
  for (const t of ['I sent a picture before, did you receive it?', 'did you receive my picture', 'Did you get the photo?', 'I already sent it']) assert.ok(re.test(t), t);
  assert.ok(!re.test('Here is the paint color: Agreeable Gray.'));
});

check('a sent receipt marks the triage draft sent only when its body is the one that went out', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '../lib/amanda/auto_reply.js'), 'utf8');
  assert.ok(/sameBody\(ex\.draft\)/.test(src) && /status: 'superseded', superseded_by_receipt: rec\.id/.test(src));
});

check('held items: the internal gate records every hold (not only the send check) and wiring is in place', () => {
  const fs = require('fs'); const path = require('path');
  const ir = fs.readFileSync(path.join(__dirname, '../lib/amanda/internal_replies.js'), 'utf8');
  assert.ok(/patch\.action === 'review'/.test(ir) && /recordHeld/.test(ir) && /closeHeld/.test(ir));
  const ing = fs.readFileSync(path.join(__dirname, '../lib/email/graph_ingest.js'), 'utf8');
  assert.ok(/prepareExternalReply/.test(ing) && /kind: 'failed', reasons: _draftFailures/.test(ing));
  assert.ok(/draft_unreadable\|empty_draft/.test(ing), 'staff-assist unreadable drafts are recorded as failures');
  const sch = fs.readFileSync(path.join(__dirname, '../lib/scheduler.js'), 'utf8');
  assert.ok(/held_replies'\)\.sweep\(supabase, \{ send \}\)/.test(sch));
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log(`  ok  ${name}`); }
    catch (e) { failed++; console.log(`  FAIL ${name}: ${e.stack.split('\n').slice(0, 3).join(' | ')}`); }
  }
  console.log(failed ? `\n${failed} failed` : `\nall ${passed} passed`);
  process.exit(failed ? 1 : 0);
})();
