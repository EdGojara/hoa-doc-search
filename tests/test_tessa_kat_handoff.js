// Tessa hands accounting work to Kat, never to Ed (Ed 2026-12-02). Synthetic data only.
//   lib/team/tessa_kat_handoff     classify, hand-off as a tracked request, Kat's reply recorded
//   lib/team/owner_email_guard     an accounting email to Ed needs a real owner authorization
//   lib/onboarding/owner_authorization.graphSendTracked  the guard runs before anything is sent
//   lib/accounting/interest_presentation.reviewNotice    blocked runs stay on Kat's objective, no email
//   lib/team/inbox_answer          Tessa is accepted as requester only on an open hand-off
//   lib/team/work_requests         Kat's confirmation goes to Tessa in the same thread
//   lib/team/oversight             one owner item at a time, only his decision, never a digest
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'test';
const assert = require('assert');
const fs = require('fs'); const path = require('path');
const TK = require('../lib/team/tessa_kat_handoff');
const G = require('../lib/team/owner_email_guard');
const SR = require('../lib/authorization/standing_rules');
const OV = require('../lib/team/oversight');
const gs = require('../lib/email/graph_send');

let pass = 0, fail = 0; const queue = [];
const t = (name, fn) => queue.push([name, fn]);

function fakeDb(tables) {
  const db = { tables, inserts: [], updates: [] };
  db.from = (name) => {
    const f = []; let op = 'select'; let payload = null;
    const q = {
      select() { return q; }, order() { return q; }, limit() { return q; }, like() { return q; }, not() { return q; }, ilike() { return q; },
      eq(k, v) { f.push((r) => getPath(r, k) === v); return q; }, in(k, v) { f.push((r) => v.includes(getPath(r, k))); return q; },
      update(p) { op = 'update'; payload = p; return q; }, insert(p) { op = 'insert'; payload = p; return q; },
      maybeSingle() { return q.then((r) => ({ data: (r.data || [])[0] || null, error: null })); }, single() { return q.maybeSingle(); },
      then(res, rej) {
        const rows = (tables[name] || []).filter((r) => f.every((fn) => fn(r)));
        if (op === 'update') { rows.forEach((r) => Object.assign(r, payload)); db.updates.push({ name, payload }); }
        if (op === 'insert') { db.inserts.push({ name, payload }); (tables[name] = tables[name] || []).push(payload); }
        return Promise.resolve({ data: rows, error: null }).then(res, rej);
      },
    };
    return q;
  };
  return db;
}
// "subject_refs->request->>state" style paths.
function getPath(r, k) { const parts = String(k).split(/->>?/); let v = r; for (const p of parts) v = v == null ? undefined : v[p]; return v; }

const COMS = [{ id: 'c-1', name: 'Example Estates' }, { id: 'c-2', name: 'Sample Creek Ranch' }];
const TESSA = String(gs.TESSA_MAILBOX).toLowerCase(); const KAT = String(gs.KAT_MAILBOX).toLowerCase(); const ED = String(gs.ED_MAILBOX).toLowerCase();

t('classify: association accounting support goes to Kat; personal mail, approvals and ambiguity stay with Tessa', () => {
  const hit = TK.classify({ subject: 'Fwd: Example Estates deposit slip', body: 'Please post these receipts to the owner ledger.', attachmentNames: ['deposit.pdf'] }, COMS);
  assert.deepStrictEqual(hit, { community: { id: 'c-1', name: 'Example Estates' } });
  assert.ok(TK.classify({ subject: 'Sample Creek invoice', body: 'Attached is the landscaping invoice for Sample Creek.' }, COMS), 'short name matches');
  assert.strictEqual(TK.classify({ subject: 'Your personal bank statement', body: 'Statement for your checking account' }, COMS), null, 'no association: Ed\'s own mail never leaves Tessa');
  assert.strictEqual(TK.classify({ subject: 'Lunch Friday?', body: 'Example Estates board lunch' }, COMS), null, 'no accounting cue');
  assert.strictEqual(TK.classify({ subject: 'RE: Owner authorization 1A2B3C4D: 1 accounting run (Example Estates)', body: 'approved' }, COMS), null, 'owner approvals are Tessa\'s own hook');
  assert.strictEqual(TK.classify({ subject: 'Invoices', body: 'Example Estates and Sample Creek invoices attached' }, COMS), null, 'two associations: not guessed');
});

t('hand-off: forwarded to Kat with the documents, a tracked request owned by Kat for Tessa; nothing to Ed', async () => {
  const sends = []; const opened = [];
  const r = await TK.handOff(fakeDb({}), { source: { graphId: 'g-1', subject: 'Fwd: Example Estates receipts', documents: ['deposit.pdf'] }, community: COMS[0], summary: 'Deposit for Example Estates',
    deps: { graphSend: gs, forward: async (id, comment) => { sends.push({ id, comment }); return { internetMessageId: '<m1@x>', conversationId: 'conv-1', subject: 'FW: Example Estates receipts' }; },
      send: async () => { throw new Error('a hand-off with a message is forwarded, never re-sent'); },
      workRequests: { openRequest: async (_sb, a) => { opened.push(a); return { objective: { id: 'o-1' }, created: true }; } } } });
  assert.deepStrictEqual(r, { objective_id: 'o-1', created: true, message_id: '<m1@x>' });
  assert.strictEqual(sends[0].id, 'g-1');
  assert.ok(/record the entries within your authority, verify the postings/.test(sends[0].comment) && /confirm to me in this thread/.test(sends[0].comment));
  const a = opened[0];
  assert.strictEqual(a.owner, 'kat'); assert.strictEqual(a.requester.email, TESSA); assert.strictEqual(a.requester.kind, 'teammate');
  assert.strictEqual(a.thread.mailbox, gs.KAT_MAILBOX); assert.strictEqual(a.thread.internet_message_id, '<m1@x>', 'same key as Kat\'s inbox engine: one request');
  assert.deepStrictEqual(a.records.documents, ['deposit.pdf']);
  // No message: a new internal email from Tessa to Kat (never to Ed).
  const mails = [];
  await TK.handOff(fakeDb({}), { source: { subject: 'For Kat: blocked interest runs' }, summary: 'Clear the 2420 receipts', deps: { graphSend: gs, send: async (m) => { mails.push(m); return { internetMessageId: '<m2@x>', conversationId: 'conv-2' }; }, workRequests: { openRequest: async () => ({ objective: { id: 'o-2' }, created: true }) } } });
  assert.strictEqual(mails[0].from, gs.TESSA_MAILBOX); assert.strictEqual(mails[0].to, gs.KAT_MAILBOX);
  // The request opener itself: accountable Amanda, a due date.
  const src = fs.readFileSync(path.join(__dirname, '../lib/team/work_requests.js'), 'utf8');
  assert.ok(/accountablePersona: 'amanda'/.test(src) && /next_action_due: dueFor\('received'\)/.test(src));
});

t('guard: Tessa\'s "for review" interest email to Ed is held; a real owner authorization still reaches him', async () => {
  const none = { graphSend: gs, authorizationExists: async () => false };
  const blocked = await G.check({ from: gs.TESSA_MAILBOX, to: gs.ED_MAILBOX, subject: 'For review: 5 prepared interest runs and what blocks them', text: 'None can be approved yet: 1 unidentified receipt in 2420' }, none);
  assert.strictEqual(blocked.allow, false);
  const fyi = await G.check({ from: gs.TESSA_MAILBOX, to: gs.ED_MAILBOX, subject: 'For your awareness', text: 'Kat posted the journal entries JE-2026-00001 today.' }, none);
  assert.strictEqual(fyi.allow, false, 'FYI about entries: held');
  const katToEd = await G.check({ from: gs.KAT_MAILBOX, to: gs.ED_MAILBOX, subject: 'Interest runs', text: 'interest runs ready soon' }, none);
  assert.strictEqual(katToEd.allow, false, 'Kat is held the same way');
  const real = await G.check({ from: gs.TESSA_MAILBOX, to: gs.ED_MAILBOX, subject: 'Owner authorization 1A2B3C4D: 2 accounting runs (Example Estates)', text: 'Homeowner credits: apply unidentified receipts' }, { graphSend: gs, authorizationExists: async (c) => c === '1A2B3C4D' });
  assert.strictEqual(real.allow, true, 'a restricted approval (homeowner credit) still goes to Ed');
  const interestAsk = await G.check({ from: gs.TESSA_MAILBOX, to: gs.ED_MAILBOX, subject: 'Owner authorization 1A2B3C4D: 2 accounting runs (Example Estates)', text: '   - Interest charged to 12 owner accounts: $40.00 total. Homeowner interest' }, { graphSend: gs, authorizationExists: async () => true });
  assert.strictEqual(interestAsk.allow, false, 'Ed 12/2: no interest email of any kind, approval requests included');
  assert.strictEqual((await G.check({ from: gs.TESSA_MAILBOX, to: gs.ED_MAILBOX, subject: 'Done: Owner authorization 1A2B3C4D: interest runs', text: 'Kat posted the interest runs' }, { graphSend: gs, authorizationExists: async () => true })).allow, false);
  const done = await G.check({ from: gs.TESSA_MAILBOX, to: gs.ED_MAILBOX, subject: 'Done: Owner authorization 1A2B3C4D: 2 accounting runs', text: 'posted (2 journal entries)' }, { graphSend: gs, authorizationExists: async () => true });
  assert.strictEqual(done.allow, true, 'the result of his own decision');
  const fake = await G.check({ from: gs.TESSA_MAILBOX, to: gs.ED_MAILBOX, subject: 'Owner authorization FFFFFFFF: interest runs', text: 'interest runs' }, none);
  assert.strictEqual(fake.allow, false, 'a code with no request behind it');
  assert.strictEqual((await G.check({ from: gs.TESSA_MAILBOX, to: gs.KAT_MAILBOX, subject: 'For Kat: interest runs', text: 'journal entries' }, none)).allow, true, 'to Kat: not this guard');
  assert.strictEqual((await G.check({ from: gs.TESSA_MAILBOX, to: gs.ED_MAILBOX, subject: 'Lunch on Friday', text: 'Booked for noon' }, none)).allow, true, 'not accounting');
});

t('graphSendTracked: a held accounting email to Ed never reaches Graph', async () => {
  const OA = require('../lib/onboarding/owner_authorization');
  let touched = false;
  const fakeGs = { ...gs, isConfigured: () => { touched = true; return true; }, getToken: async () => { touched = true; return 'x'; } };
  await assert.rejects(OA.graphSendTracked(fakeGs, { from: gs.TESSA_MAILBOX, to: gs.ED_MAILBOX, subject: 'For review: 3 prepared interest runs and what blocks them', text: 'unidentified receipts' }, { ownerGuard: { authorizationExists: async () => false } }), (e) => e.code === 'held_owner_accounting_email');
  assert.strictEqual(touched, false);
});

t('blocked interest runs: kept on Kat\'s objective (accountable Amanda, due date), no email to Ed', async () => {
  const IP = require('../lib/accounting/interest_presentation');
  const db = fakeDb({ objectives: [{ id: 'obj-1', status: 'waiting_third_party' }], objective_events: [] });
  let opened = null;
  const r = await IP.reviewNotice(db, { runs: [{ community_id: 'c-1', run_date: '2026-12-01', run_id: 'run-aaaaaaaa', issues: [{ blocking: true, text: '1 unidentified receipt in 2420' }] }], names: { 'c-1': 'Example Estates' }, summary: 's',
    deps: { request: { attachOrOpen: async (_sb, a) => { opened = a; return { obj: { id: 'obj-1', created: true } }; } }, sendNotice: async () => { throw new Error('Ed must not be emailed'); } } });
  assert.strictEqual(r.sent, false); assert.strictEqual(r.kept_with_kat, true);
  assert.strictEqual(opened.ownerPersona, 'kat'); assert.strictEqual(opened.accountablePersona, 'amanda');
  const o = db.tables.objectives[0];
  assert.strictEqual(o.status, 'open'); assert.ok(o.next_action_due); assert.strictEqual(o.subject_refs.owner_emailed, false);
  assert.ok(/unidentified receipt/.test(o.subject_refs.blockers[0]));
  const src = fs.readFileSync(path.join(__dirname, '../lib/accounting/interest_presentation.js'), 'utf8');
  assert.ok(!/For review: \$\{ids\.length\} prepared interest runs/.test(src), 'the "for review" email is gone');
  assert.ok(/OR\.requestPackage\)\(\{ supabase, rpc, list: ok\.map/.test(src) && /ownerEmail: g\.ED_MAILBOX/.test(src), 'verified runs still go to Ed for approval');
});

t('authority preserved: interest and restricted classes still escalate to Ed; routine charges are Kat\'s', () => {
  // Interest is automated under Kat's standing authority since 12/2 (Ed): with authority it executes; it never emails Ed.
  assert.strictEqual(SR.decide({ authority: null, classes: ['interest'] }).decision, 'escalate', 'no authority, no posting');
  const restricted = [...SR.RESTRICTED][0];
  if (restricted) assert.strictEqual(SR.decide({ authority: { action_class: restricted }, classes: [restricted] }).decision, 'escalate');
  assert.strictEqual(SR.decide({ authority: { action_class: 'assessment_charge' }, classes: ['assessment_charge'], amount_cents: 2500 }).decision, 'execute');
});

t('Kat\'s inbox: Tessa is a requester only on an open hand-off, with staff access, never the owner\'s', async () => {
  const IA = require('../lib/team/inbox_answer');
  const ctx = require('../lib/amanda/context'); const orig = ctx.ownerUserId; ctx.ownerUserId = async () => 'owner-uid';
  try {
    const email = { id: 'e1', mailbox: gs.KAT_MAILBOX, sender_email: gs.TESSA_MAILBOX, internet_message_id: '<m1@x>' };
    const db = fakeDb({ objectives: [{ id: 'o-1', owner_persona: 'kat', subject_key: 'request:kat:<m1@x>', subject_refs: { request: { requester: { email: TESSA } } } }] });
    const ok = await IA.senderPrincipal(db, email);
    assert.strictEqual(ok.principal.kind, 'staff'); assert.strictEqual(ok.asker.kind, 'teammate'); assert.strictEqual(ok.asker.email, TESSA);
    const none = await IA.senderPrincipal(fakeDb({ objectives: [] }), email);
    assert.strictEqual(none.error, 'teammate_without_handoff');
  } finally { ctx.ownerUserId = orig; }
});

t('Kat\'s confirmation reaches Tessa in the same thread through the internal send gate', async () => {
  const WR = require('../lib/team/work_requests');
  const inbound = { id: 'e1', mailbox: gs.KAT_MAILBOX, direction: 'inbound', sender_email: gs.TESSA_MAILBOX, internet_message_id: '<m1@x>', conversation_id: 'conv-1' };
  const db = fakeDb({ email_messages: [inbound], objective_events: [] });
  const objective = { id: 'o-1', owner_persona: 'kat', subject_refs: { request: { owner: 'kat', requester: { email: TESSA, name: 'Tessa McCall', kind: 'teammate' }, cc: [], thread: { mailbox: gs.KAT_MAILBOX, internet_message_id: '<m1@x>', conversation_id: 'conv-1' } } } };
  let gate = null;
  const r = await WR.sendInThread(db, objective, { text: 'Tessa, posted JE-2026-00001 and read back the owner row.', suffix: 'request:o-1:confirmed', evidence: 'JE-2026-00001', label: 'completion',
    deps: { backlogDeps: { isBacklog: () => false }, handleInternal: async (a) => { gate = a; return { action: 'sent' }; } } });
  assert.strictEqual(r.sent, true);
  assert.strictEqual(gate.inbound.id, 'e1', 'the hand-off message in Kat\'s mailbox'); assert.strictEqual(gate.draft.persona, 'kat'); assert.strictEqual(gate.draft.work_report, true);
  // Kat's reply in Tessa's mailbox is recorded on the request and not drafted for Ed.
  const db2 = fakeDb({ objectives: [{ id: 'o-1', owner_persona: 'kat', status: 'resolved', subject_refs: { request: { channel: 'teammate', state: 'confirmed', thread: { conversation_id: 'conv-1' } } } }], objective_events: [] });
  const kr = await TK.onKatReply(db2, { fromEmail: gs.KAT_MAILBOX, conversationId: 'conv-1', subject: 'RE: Example Estates receipts', text: 'Posted JE-2026-00001' });
  assert.deepStrictEqual(kr, { objective_id: 'o-1', state: 'confirmed' });
  assert.strictEqual(await TK.onKatReply(db2, { fromEmail: 'someone@bedrocktx.com', conversationId: 'conv-1' }), null);
  const inbox = fs.readFileSync(path.join(__dirname, '../lib/ea/tessa_inbox.js'), 'utf8');
  assert.ok(/onKatReply/.test(inbox) && /TK\.handOff\(supabase/.test(inbox), 'Tessa\'s inbox hands off and files Kat\'s replies');
});

t('oversight: only a decision that is Ed\'s, one at a time, never a digest', () => {
  const now = '2026-12-02T12:00:00Z';
  const mk = (id, state, auth, created) => ({ cond: 'overdue', key: id, o: { id, created_at: created, title: `request ${id}`, subject_refs: { request: { state, records: { authorization_id: auth } } } } });
  const fresh = [mk('a', 'blocked', null, '2026-11-01'), mk('b', 'awaiting_authorization', 'auth-2', '2026-11-20'), mk('c', 'awaiting_authorization', 'auth-1', '2026-11-10'), mk('d', 'awaiting_authorization', 'missing', '2026-11-01'),
    { cond: 'no_progress', key: 'e', o: { id: 'e', created_at: '2026-10-01', subject_refs: {} } }];
  const pick = OV.ownerEscalation(fresh, { authorizationExists: (id) => id !== 'missing' });
  assert.strictEqual(pick.o.id, 'c', 'the oldest overdue request waiting on a REAL owner authorization');
  assert.strictEqual(OV.ownerEscalation(fresh.filter((x) => x.o.id === 'a' || x.o.id === 'e')), null, 'a stall is Amanda\'s to move, not Ed\'s');
  const src = fs.readFileSync(path.join(__dirname, '../lib/team/oversight.js'), 'utf8');
  assert.ok(!/need attention`/.test(src) && !/by\[c\.o\.owner_persona\]/.test(src), 'no digest to Ed');
  assert.ok(/!require\('\.\/owner_email_guard'\)\.isInterest\(\{ subject: a\.subject \}\)/.test(src), 'never an interest item to Ed');
  assert.ok(/kat_interest_review:/.test(src) && /interest_review'\)\.runIfDue/.test(src) && /owner_instructions'\)\.runPending/.test(src), 'Kat\'s accounting conditions and the sweep\'s other work are kept');
  void now;
});

t('Kat\'s queue: routine posts and is read back, the unsupported go to Amanda, only Ed\'s decisions go to Ed in ONE request, interest worked under Kat authority and never sent to Ed', async () => {
  const KQ = require('../lib/accounting/kat_queue');
  const runs = [
    { id: 'r-post', process: 'journal_entry', status: 'prepared', community_id: 'c-1', created_at: '1' },
    { id: 'r-review', process: 'journal_entry', status: 'prepared', community_id: 'c-1', created_at: '2' },
    { id: 'r-credit1', process: 'journal_entry', status: 'prepared', community_id: 'c-1', created_at: '3' },
    { id: 'r-credit2', process: 'journal_entry', status: 'prepared', community_id: 'c-2', created_at: '4' },
    { id: 'r-interest', process: 'interest', status: 'prepared', community_id: 'c-1', created_at: '5' },
    { id: 'r-pending', process: 'journal_entry', status: 'prepared', community_id: 'c-1', created_at: '6' },
    { id: 'r-inreview', process: 'bank_reconciliation', status: 'prepared', community_id: 'c-1', created_at: '7' },
    { id: 'r-evidence', process: 'journal_entry', status: 'prepared', community_id: 'c-1', created_at: '8' },
    { id: 'r-writeoff', process: 'journal_entry', status: 'prepared', community_id: 'c-1', created_at: '9', preview: { items: [{ id: 'X-1310-PPA', label: 'remove unsupported receivable', entries: [{ lines: [{ account_number: '3050', debit_cents: 162970 }, { account_number: '1310', credit_cents: 162970 }] }] }] } },
  ];
  const JE = '33333333-3333-4333-8333-333333333333';
  const db = fakeDb({ accounting_runs: runs, owner_authorizations: [{ id: 'oa-1', status: 'requested', scope: 'accounting_runs', items: [{ run_id: 'r-pending' }] }],
    objectives: [{ id: 'rv', status: 'open', subject_key: 'standing_review:kat:x', subject_refs: { standing_review: { items: [{ run_id: 'r-inreview' }] } } }], journal_entries: [{ id: JE, reference: 'JE-2026-09999', status: 'posted' }] });
  const asked = []; const requests = [];
  const acted = [];
  const standing = { REVIEW_PREFIX: 'standing_review:', authorize: async ({ items, persona, dryRun }) => {
    const id = items[0].run_id; asked.push([id, persona]); if (!dryRun) acted.push(id);
    if (id === 'r-evidence') return { decision: 'review', results: [{ reasons: [{ code: 'unsupported', text: 'no supporting source or document' }] }] };
    if (id === 'r-post') { const r = runs.find((x) => x.id === id); r.status = 'posted'; r.result = { posted: [{ journal_entry_id: JE }] }; return { decision: 'execute', results: [{ decision: 'execute' }] }; }
    if (id === 'r-review') return { decision: 'review', results: [{ reasons: [{ code: 'backdated', text: 'more than 45 days' }] }], review: { objective_id: 'rev-1' } };
    return { decision: 'escalate', results: [{ reasons: [{ code: 'restricted_class', text: 'homeowner_credit is reserved for the owner' }] }], escalation: { reasons: [{ code: 'restricted_class', text: 'homeowner_credit' }], targets: [id], prepared: [{ target_id: id }] } };
  } };
  const out = await KQ.workQueue(db, { deps: { standing, requestEscalation: async (esc) => { requests.push(esc); return { id: 'oa-new', subject: 'Owner authorization ABCDEF12: 2 accounting runs' }; } } });
  assert.ok(asked.every(([, p]) => p === 'kat'), 'decided as Kat, through standing authority');
  assert.ok(!asked.some(([id]) => ['r-pending', 'r-inreview'].includes(id)), 'pending owner requests and open reviews are never re-decided');
  assert.ok(asked.some(([id]) => id === 'r-interest'), 'interest runs are worked under Kat interest authority (Ed 12/2-12/3)');
  assert.ok(out.refused.some((x) => x.run_id === 'r-interest'), 'an interest run standing authority will not post is held with its reasons, never put in an owner request');
  assert.deepStrictEqual(out.posted, [{ run_id: 'r-post', references: ['JE-2026-09999'], entries: 1 }], 'posted and read back with the JE reference');
  assert.strictEqual(out.review[0].run_id, 'r-review');
  assert.strictEqual(requests.length, 1, 'ONE owner request'); assert.deepStrictEqual(requests[0].targets, ['r-credit1', 'r-credit2', 'r-writeoff']);
  assert.ok(!asked.some(([id]) => id === 'r-writeoff'), 'a write-off in substance is never decided as routine Kat work or an Amanda review');
  assert.deepStrictEqual(out.waiting_evidence.map((x) => x.run_id), ['r-evidence'], 'missing evidence waits; no review that could only refuse it');
  assert.ok(!acted.includes('r-evidence') && !acted.includes('r-credit1') && acted.includes('r-post') && acted.includes('r-review'), 'only execute and review act');
  assert.deepStrictEqual(KQ.writeOffItems({ process: 'journal_entry', preview: { items: [{ id: 'a', entries: [{ lines: [{ account_number: '1305', debit_cents: 5 }, { account_number: '1300', credit_cents: 5 }] }] }, { id: 'b', homeowner: { property_id: 'p' }, entries: [{ lines: [{ account_number: '3050', debit_cents: 5 }, { account_number: '1300', credit_cents: 5 }] }] }, { id: 'c', entries: [{ lines: [{ account_number: '1300', debit_cents: 5 }, { account_number: '4010', credit_cents: 5 }] }] }] } }).map((x) => x.id), ['a'], 'allowance write-off caught; an owner item or a charge is not');
  assert.strictEqual(out.owner_request.id, 'oa-new');
  assert.strictEqual(KQ.skipReason({ id: 'r-i2', process: 'interest', status: 'prepared' }), null, 'interest is decided, not skipped');
  const dry = await KQ.workQueue(fakeDb({ accounting_runs: [{ id: 'r9', process: 'journal_entry', status: 'prepared', community_id: 'c-1' }], owner_authorizations: [], objectives: [] }), { dryRun: true, deps: { standing: { authorize: async () => ({ decision: 'escalate', results: [{ reasons: [] }], escalation: { reasons: [], targets: ['r9'] } }) }, requestEscalation: async () => { throw new Error('a dry run asks nobody'); } } });
  assert.strictEqual(dry.owner_request, null);
  const ov = fs.readFileSync(path.join(__dirname, '../lib/team/oversight.js'), 'utf8');
  assert.ok(/kat_queue'\)\)\.workQueue\(supabase, \{ limit: 40 \}\)/.test(ov), 'inside Amanda\'s existing sweep, bounded');
});

t('routing: an open assignment, or a reply on its thread, always reaches the owner\'s working engine as work', async () => {
  const WR = require('../lib/team/work_requests');
  const req = (state, conv) => ({ request: { state, owner: 'kat', thread: { mailbox: gs.KAT_MAILBOX, conversation_id: conv, internet_message_id: '<m1@x>' } } });
  const db = fakeDb({ objectives: [{ id: 'o-1', owner_persona: 'kat', subject_key: 'request:kat:<m1@x>', subject_refs: req('received', 'conv-1') }, { id: 'o-2', owner_persona: 'kat', subject_key: 'request:kat:<m9@x>', subject_refs: req('confirmed', 'conv-9') }] });
  const orig = await WR.openRequestForEmail(db, { direction: 'inbound', internet_message_id: '<m1@x>', conversation_id: 'conv-1', mailbox: gs.KAT_MAILBOX, subject: 'For Kat: reconcile the 2420 receipts' }, 'kat');
  assert.strictEqual(orig.objective.id, 'o-1'); assert.strictEqual(orig.original, true);
  const reply = await WR.openRequestForEmail(db, { direction: 'inbound', internet_message_id: '<m2@x>', conversation_id: 'conv-1', mailbox: gs.KAT_MAILBOX, subject: 'RE: For Kat' }, 'kat');
  assert.strictEqual(reply.objective.id, 'o-1'); assert.strictEqual(reply.original, false);
  assert.strictEqual(await WR.openRequestForEmail(db, { direction: 'inbound', internet_message_id: '<m3@x>', conversation_id: 'conv-9', mailbox: gs.KAT_MAILBOX, subject: 'RE: done' }, 'kat'), null, 'a confirmed request is closed');
  // Graph conversation ids differ per mailbox: the hand-off stored Tessa's; Kat's copy has its own.
  db.tables.email_messages = [{ mailbox: gs.KAT_MAILBOX, conversation_id: 'kat-conv-1', internet_message_id: '<m1@x>' }];
  const cross = await WR.openRequestForEmail(db, { direction: 'inbound', internet_message_id: '<m5@x>', conversation_id: 'kat-conv-1', mailbox: gs.KAT_MAILBOX, subject: 'RE: For Kat' }, 'kat');
  assert.strictEqual(cross && cross.objective.id, 'o-1', 'a reply matches through the original message in this mailbox');
  const K = require('../lib/accounting/kat_reply');
  assert.strictEqual(K.isRecStatusRequest('where do the Waterview books stand?'), true);
  assert.strictEqual(K.isRecStatusRequest('identify and apply the receipts, complete the reconciliations and confirm here with the ids'), false, 'work that mentions reconciliations is work');
  assert.strictEqual(await WR.openRequestForEmail(db, { direction: 'inbound', internet_message_id: '<m1@x>', conversation_id: 'conv-1', mailbox: gs.KAT_MAILBOX }, 'amanda'), null, 'only the owner');
  const gi = fs.readFileSync(path.join(__dirname, '../lib/email/graph_ingest.js'), 'utf8');
  assert.ok(/\(_work && _work\.owner_persona === _qPersona\) \|\| \(!recStatus/.test(gi), 'the open assignment bypasses the books-status and engine-mail gates');
  assert.ok((gi.match(/!_work && email\.direction === 'inbound'/g) || []).length + (gi.match(/!light && !_work && email/g) || []).length >= 2, 'document-review flows do not take an open assignment');
  assert.ok(/draft\.generic_drafter && !_ownAutomated[\s\S]{0,300}recordHeld/.test(gi), 'a generic draft in a teammate mailbox becomes a held item');
  const kr = fs.readFileSync(path.join(__dirname, '../lib/accounting/kat_reply.js'), 'utf8');
  const ACCT = new RegExp(kr.match(/const ACCT_INTENT = \/(.+)\/i;/)[1], 'i');
  assert.ok(ACCT.test('please reconcile the account') && ACCT.test('the reconciliations for November'), '"reconcile" and "reconciliations" are accounting intent');
  const ia = fs.readFileSync(path.join(__dirname, '../lib/team/inbox_answer.js'), 'utf8');
  assert.ok(/\} else if \(matched\) \{/.test(ia), 'the result attaches to the matched request whatever the label');
});

t('Amanda manages: one re-run per state through the owner\'s engine and send gate; unchanged work is skipped', async () => {
  const AM = require('../lib/team/amanda_manage');
  const old = '2026-11-30T00:00:00Z';
  const o = { id: 'o-1', owner_persona: 'kat', created_at: old, updated_at: old, last_activity_at: old, subject_refs: { request: { state: 'received', owner: 'kat', summary: 'clear the 2420 receipts', thread: { inbound_id: 'e1' }, records: {}, history: [{}] } } };
  const db = fakeDb({ objectives: [o], objective_events: [], email_messages: [{ id: 'e1', direction: 'inbound', mailbox: gs.KAT_MAILBOX, sender_email: gs.TESSA_MAILBOX }] });
  let engine = 0, gate = 0;
  const deps = { inboxAnswer: { draftFields: () => ({}), answerInbound: async (a) => { engine++; assert.strictEqual(a.persona, 'kat'); assert.ok(/AMANDA/.test(a.text)); return { draftable: true, body: 'Tessa, applied JE-2026-01200; read back.', answer_engine: { request: { state: 'confirmed' } } }; } },
    handleInternal: async (a) => { gate++; assert.strictEqual(a.draft.persona, 'kat'); return { action: 'sent' }; } };
  const r1 = await AM.intervene(db, { rows: [o], oneBusinessDayAgo: '2026-12-02T00:00:00Z', deps });
  assert.strictEqual(r1.rerun, 1); assert.strictEqual(r1.results[0].action, 'sent'); assert.strictEqual(engine, 1); assert.strictEqual(gate, 1);
  const again = db.tables.objectives[0];
  const r2 = await AM.intervene(db, { rows: [again], oneBusinessDayAgo: '2026-12-02T00:00:00Z', deps });
  assert.strictEqual(r2.rerun, 0); assert.strictEqual(r2.skipped_unchanged, 1, 'no retry on an unchanged state'); assert.strictEqual(engine, 1);
  assert.strictEqual(AM.candidateOf({ ...o, owner_persona: 'tessa' }, { oneBusinessDayAgo: '2026-12-02' }), null, 'Tessa keeps her own rules');
  assert.strictEqual(AM.candidateOf({ ...o, last_activity_at: '2026-12-02T12:00:00Z' }, { oneBusinessDayAgo: '2026-12-02T00:00:00Z', now: '2026-12-02T12:30:00Z' }), null, 'recent work is not stalled');
  const failed = await AM.intervene(fakeDb({ objectives: [], email_messages: [] }), { rows: [{ ...o, id: 'o-9', subject_refs: { request: { ...o.subject_refs.request } } }], oneBusinessDayAgo: '2026-12-02T00:00:00Z', deps });
  assert.strictEqual(failed.results[0].action, 'escalate', 'no original message: escalated, not retried');
  const ov = fs.readFileSync(path.join(__dirname, '../lib/team/oversight.js'), 'utf8');
  assert.ok(/amanda_manage'\)\)\.intervene\(supabase, \{ rows, oneBusinessDayAgo: back\.toISOString\(\), now, limit: 24, budgetMs: 30 \* 60000 \}\)/.test(ov) && /oversight:rerun_failed:/.test(ov));
});

t('Amanda manages (12/3): a hand-off never worked is re-run within the hour; held follow-ups are worked ONCE as their request, earliest due first, and closed when the reply goes out', async () => {
  const AM = require('../lib/team/amanda_manage');
  const now = '2026-12-03T18:14:00Z'; const dayAgo = '2026-12-02T18:14:00Z';
  // Received at 02:59, nothing since: not stalled by the business-day rule, but never worked.
  const fresh = { id: 'r-1', owner_persona: 'kat', created_at: '2026-12-03T02:59:00Z', last_activity_at: '2026-12-03T02:59:00Z', next_action_due: '2026-12-04T03:00:00Z',
    subject_refs: { request: { state: 'received', owner: 'kat', summary: 'clear the blocked interest runs', thread: { internet_message_id: '<h1@x>' }, records: {}, history: [{ state: 'received' }] } } };
  const c = AM.candidateOf(fresh, { oneBusinessDayAgo: dayAgo, now });
  assert.ok(c && c.why === 'never_worked', 'never worked: a candidate the same day');
  assert.strictEqual(AM.candidateOf(fresh, { oneBusinessDayAgo: dayAgo, now: '2026-12-03T03:30:00Z' }), null, 'not within its first hour');
  assert.strictEqual(AM.candidateOf({ ...fresh, subject_refs: { request: { ...fresh.subject_refs.request, state: 'prepared', history: [{}, {}] } } }, { oneBusinessDayAgo: dayAgo, now }), null, 'worked today: not stalled');
  // A request worked once (prepared), with two of Kat's replies to Tessa's follow-ups held: ONE candidate, on the latest follow-up.
  const prepared = { id: 'r-2', owner_persona: 'kat', created_at: '2026-12-03T03:13:00Z', last_activity_at: '2026-12-03T03:14:00Z', next_action_due: '2026-12-04T03:14:00Z',
    subject_refs: { request: { state: 'prepared', owner: 'kat', summary: 'reconcile the $32.40', thread: { internet_message_id: '<p1@x>' }, records: { ap_invoice_ids: ['i-1'] }, history: [{}, {}] } } };
  const older = { id: 'r-0', owner_persona: 'kat', created_at: '2026-12-01T00:00:00Z', last_activity_at: '2026-12-03T10:00:00Z', next_action_due: '2026-12-05T00:00:00Z',
    subject_refs: { request: { state: 'prepared', owner: 'kat', summary: 'older work', thread: { internet_message_id: '<o1@x>' }, records: {}, history: [{}, {}] } } };
  const held = (id, email, at) => ({ id, owner_persona: 'kat', status: 'open', subject_key: `held_reply:kat:${id}`, created_at: at, subject_refs: { kind: 'held_reply', held_kind: 'held', email_id: email, reasons: [`the generic drafter answered (${id})`] } });
  const emails = [
    { id: 'e-f1', direction: 'inbound', mailbox: gs.KAT_MAILBOX, received_at: '2026-12-03T03:43:00Z', internet_message_id: '<f1@x>', conversation_id: 'cv-2' },
    { id: 'e-f2', direction: 'inbound', mailbox: gs.KAT_MAILBOX, received_at: '2026-12-03T03:53:00Z', internet_message_id: '<f2@x>', conversation_id: 'cv-2' },
    { id: 'e-o', direction: 'inbound', mailbox: gs.KAT_MAILBOX, received_at: '2026-12-03T03:50:00Z', internet_message_id: '<of@x>', conversation_id: 'cv-0' },
    { id: 'e-h1', direction: 'inbound', mailbox: gs.KAT_MAILBOX, received_at: '2026-12-03T02:59:00Z', internet_message_id: '<h1@x>', conversation_id: 'cv-1' }];
  const H = [held('h-1', 'e-f1', '2026-12-03T03:44:00Z'), held('h-2', 'e-f2', '2026-12-03T03:54:00Z'), held('h-3', 'e-o', '2026-12-03T03:51:00Z')];
  const db = fakeDb({ objectives: [fresh, prepared, older, ...H], objective_events: [], email_messages: emails });
  const owner = { 'e-f1': prepared, 'e-f2': prepared, 'e-o': older };
  const workRequests = { openRequestForEmail: async (_db, m) => (owner[m.id] ? { objective: owner[m.id], original: false } : null) };
  const dry = await AM.intervene(db, { rows: [older, fresh, prepared], oneBusinessDayAgo: dayAgo, now, dryRun: true, deps: { workRequests } });
  assert.deepStrictEqual(dry.candidates.map((x) => [x.objective_id, x.why, x.held]), [['r-1', 'never_worked', 0], ['r-2', 'follow_up', 2], ['r-0', 'follow_up', 1]], 'earliest due first; held replies folded into their request, never re-run one by one');
  assert.strictEqual(dry.folded, 3);
  const ran = []; const closed = [];
  const deps = { workRequests, heldReplies: { closeById: async (_db, id) => { closed.push(id); return { closed: true }; } },
    inboxAnswer: { draftFields: () => ({}), answerInbound: async (a) => { ran.push([a.email.id, /unanswered follow-up/.test(a.text), /generic drafter answered \(h-1\)/.test(a.text) && /\(h-2\)/.test(a.text)]); return { draftable: true, body: 'Tessa, reconciled; ids attached.' }; } },
    handleInternal: async () => ({ action: 'sent' }) };
  const r = await AM.intervene(db, { rows: [older, fresh, prepared], oneBusinessDayAgo: dayAgo, now, limit: 2, deps });
  assert.deepStrictEqual([r.rerun, r.deferred], [2, 1], 'bounded: the rest waits for the next sweep');
  assert.deepStrictEqual(ran, [['e-h1', false, false], ['e-f2', true, true]], 'the never-worked hand-off on its own message; the follow-ups on the LATEST one, every held reason fed in');
  assert.deepStrictEqual(closed.sort(), ['h-1', 'h-2'], 'the reply that went out closes the held replies it answered');
  const again = await AM.intervene(db, { rows: db.tables.objectives.filter((o) => o.id.startsWith('r-')), oneBusinessDayAgo: dayAgo, now, limit: 2, deps });
  assert.deepStrictEqual([again.skipped_unchanged >= 2, ran.length], [true, 3], 'once per state: only the deferred request runs next');
});

t('Amanda manages (12/3 pm): the gate\'s reasons are fed into the next re-run but never re-trigger one; a correct hold is not retried every sweep', async () => {
  const AM = require('../lib/team/amanda_manage');
  const req = { state: 'blocked', owner: 'kat', summary: 'add late interest', thread: { internet_message_id: '<g1@x>' }, records: { objective_ids: ['x'] }, history: [{}, {}], blocker: { what: 'run blocked', why: 'the 2420 receipt' } };
  const held = (reason) => [{ objective: { id: 'h-9', created_at: '1', subject_refs: { kind: 'held_reply', email_id: 'e-9', reasons: [reason] } }, email: { id: 'e-9', received_at: '1' } }];
  const o = { id: 'r-9', owner_persona: 'kat', subject_refs: { request: req } };
  const a = AM.followUpCandidate(o, held('the draft overclaims (wording one)'));
  const b = AM.followUpCandidate(o, held('the draft overclaims, worded differently'));
  assert.strictEqual(a.fp, b.fp, 'the same state with differently worded reasons is the same state');
  const withGate = AM.followUpCandidate({ ...o, subject_refs: { request: req, amanda_rerun: { fp: a.fp, gate_reasons: ['records do not show the check with Kat'] } } }, held('x'));
  assert.strictEqual(withGate.fp, a.fp);
  assert.ok(withGate.reasons.some((r) => /last re-run held: records do not show the check with Kat/.test(r)), 'the next re-run is told what the gate said');
  const moved = AM.followUpCandidate({ ...o, subject_refs: { request: { ...req, records: { objective_ids: ['x', 'y'] } } } }, held('x'));
  assert.notStrictEqual(moved.fp, a.fp, 'new records are a new state');
});

t('financial reporting history: delivery found from our own records, recorded only with re-read evidence, reviews decided by Amanda', async () => {
  const SD = require('../lib/team/statement_delivery_tools');
  assert.strictEqual(SD.periodHint('Waterview October 2026 Financial Statements.pdf'), '2026-10-31');
  assert.deepStrictEqual(SD.namesOf('Canyon Gate at Cinco Ranch'), ['canyon gate at cinco ranch', 'canyon gate']);
  const L = require('../lib/lookups'); const origR = L.resolveCommunity; L.resolveCommunity = async () => ({ community: { id: 'c-1', name: 'Example Estates' } });
  try {
    const db = fakeDb({ objectives: [], library_documents: [{ id: 'doc-1', community_id: 'c-1', title: 'Example Estates October 2026 financials', category: 'financial_statement' }] });
    db.from = ((orig) => (name) => { const q = orig(name); q.like = () => q; return q; })(db.from);
    const R = require('../lib/amanda/request'); const origA = R.attachOrOpen; let opened = null;
    R.attachOrOpen = async (_sb, a) => { opened = a; db.tables.objectives.push({ id: 'del-1' }); return { obj: { id: 'del-1', created: true } }; };
    try {
      const bad = await SD.recordDelivery({ supabase: db, persona: 'amanda', principal: {} }, { community: 'Example Estates', period_end: '2026-10-30', delivered_on: '2026-11-10', evidence_type: 'document', evidence_id: 'doc-1' });
      assert.strictEqual(bad.ok, false, 'a period end must be a month end');
      const none = await SD.recordDelivery({ supabase: db, persona: 'amanda', principal: {} }, { community: 'Example Estates', period_end: '2026-10-31', delivered_on: '2026-11-10', evidence_type: 'document', evidence_id: 'missing' });
      assert.strictEqual(none.ok, false, 'no evidence, no record');
      const ok = await SD.recordDelivery({ supabase: db, persona: 'amanda', principal: {} }, { community: 'Example Estates', period_end: '2026-10-31', delivered_on: '2026-11-10', evidence_type: 'document', evidence_id: 'doc-1' });
      assert.strictEqual(ok.ok, true);
      assert.strictEqual(opened.subjectKey, 'report_delivery:history:c-1:2026-10-31', 'read by statements_delivered (report_delivery:%)');
      const d = db.tables.objectives[0].subject_refs.delivery;
      assert.strictEqual(d.state, 'verified'); assert.strictEqual(d.period_end, '2026-10-31'); assert.strictEqual(d.evidence.document_id, 'doc-1');
      assert.strictEqual(require('../lib/accounting/statements_delivered').deliveredThroughOf([{ title: 'x', created_at: '2026-12-03', subject_refs: { delivery: d } }]), '2026-10-31');
    } finally { R.attachOrOpen = origA; }
  } finally { L.resolveCommunity = origR; }
  const caps = require('../lib/team/capabilities').PROFILES;
  assert.ok(caps.amanda.work_tools.includes('record_statements_delivery') && caps.amanda.work_tools.includes('decide_delivery_review') && caps.kat.work_tools.includes('find_statement_deliveries'));
  assert.ok(require('../lib/email/archive_reader').PURPOSES.includes('financial_reporting_history'));
  const short = await SD.decideReview({ supabase: fakeDb({}), persona: 'amanda', principal: {} }, { review_id: 'x', decision: 'clear', note: 'ok' });
  assert.strictEqual(short.ok, false, 'a decision needs a real note');
});

(async () => {
  for (const [name, fn] of queue) { try { await fn(); pass++; console.log(`  ok   ${name}`); } catch (e) { fail++; console.log(`  FAIL ${name}\n    ${e.stack.split('\n').slice(0, 16).join('\n    ')}`); } }
  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) process.exit(1);
})();
