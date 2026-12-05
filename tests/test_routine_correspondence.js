// Routine business correspondence under standing authority (Ed 2026-12-01): authority to COMMUNICATE is not
// authority to EXECUTE. lib/amanda/internal_replies handleExternal + screenCorrespondence,
// lib/team/correspondence_authority, lib/provenance, lib/team/awaiting_reply. Invented data only.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const IR = require('../lib/amanda/internal_replies');
const CA = require('../lib/team/correspondence_authority');
const P = require('../lib/provenance');
const AW = require('../lib/team/awaiting_reply');

let failures = 0;
async function check(name, fn) { try { await fn(); console.log('  ok  ' + name); } catch (e) { failures++; console.log('  FAIL ' + name + ': ' + e.message); } }

const AMANDA = 'amanda-test@bedrocktx.com';
const graphSend = { AMANDA_MAILBOX: AMANDA, personaMailbox: (p) => `${p}-test@bedrocktx.com` };
const AUTH = { id: 'auth-amanda-1', persona: 'amanda', action_class: 'routine_correspondence', version: 1, granted_via: '631_routine_correspondence_and_provenance.sql' };

// A chainable fake database that records every insert and update.
function fakeDb({ autoReplies = 0 } = {}) {
  const inserts = []; const updates = [];
  const from = (table) => {
    const st = { table };
    const api = {
      select(c, o) { st.head = o && o.head; return api; }, eq() { return api; }, neq() { return api; }, gte() { return api; }, gt() { return api; }, ilike() { return api; }, is() { return api; }, in() { return api; }, like() { return api; }, order() { return api; }, limit() { return api; },
      maybeSingle() { return Promise.resolve({ data: null, error: null }); },
      single() { return Promise.resolve(st.insert ? { data: { id: `${table}-row-${inserts.length}` }, error: null } : { data: { extracted: {} }, error: null }); },
      insert(row) { inserts.push([table, row]); st.insert = true; return api; },
      update(p) { updates.push([table, p]); return api; },
      then(res, rej) {
        if (st.head && table === 'outbound_email_drafts') return Promise.resolve({ count: autoReplies, error: null }).then(res, rej);
        return Promise.resolve({ data: [], error: null }).then(res, rej);
      },
    };
    return api;
  };
  return { from, inserts, updates };
}
const inbound = (o = {}) => ({ id: 'm1', mailbox: AMANDA, direction: 'inbound', classification: 'vendor_general', sender_email: 'nancy@examplebank.com', sender_name: 'Nancy Banker',
  subject: 'RE: Lockbox format validation', body_full: 'Following up on the stop file, is it ready for review?', body_preview: 'Following up on the stop file, is it ready for review?',
  conversation_id: 'conv1', internet_message_id: '<n1@examplebank.com>', received_at: new Date().toISOString(),
  extracted: { recipients: { to: [{ address: AMANDA }], cc: [{ address: 'melody@examplebank.com' }, { address: 'owner@bedrocktx.com' }], complete: true } }, ...o });
const STATUS = 'Hi Nancy,\n\nThank you for following up. The stop file is not ready yet; we are still finishing our review of which accounts, if any, should carry a stop. We will send it for your review as soon as that review is complete.\n\nThank you,';
const okCheck = async () => ({ ok: true, needs_reply: true, issues: [] });
function deps(o = {}) {
  const sent = []; const held = []; const opened = [];
  return {
    sent, held, opened, graphSend, authority: AUTH, sendCheck: okCheck,
    autoReply: { execute: async (a) => { sent.push(a); return { status: 'sent', receipt_id: 'rcpt-1' }; }, receiptFor: async () => ({ id: 'rcpt-1' }) },
    heldReplies: { queueForApproval: async (_s, a) => { held.push(a); return { action: 'queued', draft_queue_id: 'dq-1', objective_id: 'obj-held' }; }, recordHeld: async () => ({}), closeHeld: async () => ({}) },
    awaitingReply: { open: async (_s, a) => { opened.push(a); return { objective_id: 'obj-wait' }; } },
    ...o,
  };
}
const run = (o = {}) => { const db = o.db || fakeDb(); const d = o.deps || deps(); return IR.handleExternal({ supabase: db, inbound: inbound(o.inbound), draft: { body: STATUS, persona: 'amanda', careful: false, ...(o.draft || {}) }, env: o.env || {}, deps: d }).then((r) => ({ r, db, d })); };

(async () => {
  console.log('routine correspondence (authority to communicate, not to execute)');

  await check('a routine external acknowledgment or status update ("still working on it") sends from her own mailbox, threaded, reply-all to the thread', async () => {
    const { r, d } = await run();
    assert.strictEqual(r.action, 'sent');
    assert.strictEqual(d.sent.length, 1);
    const dec = d.sent[0].decision;
    assert.strictEqual(dec.class, 'EXECUTE');
    assert.strictEqual(dec.policy_version, 'routine_correspondence.v1');
    assert.strictEqual(dec.audience, 'external');
    assert.strictEqual(dec.standing_authority.id, AUTH.id);
    assert.strictEqual(dec.screen, 'routine');
    assert.strictEqual(dec.provenance, 'teammate_independent');
    assert.strictEqual(dec.reply_all, true);
    const ack = await run({ draft: { body: 'Hi Nancy,\n\nThank you, we received your note and will review it today.\n\nThank you,' } });
    assert.strictEqual(ack.r.action, 'sent');
  });

  await check('attribution: one audit_events row names the teammate, the authority id, the screen result and the provenance', async () => {
    const { db } = await run();
    const audit = db.inserts.filter(([t]) => t === 'audit_events').map(([, row]) => row);
    assert.strictEqual(audit.length, 1);
    assert.strictEqual(audit[0].actor_persona, 'amanda');
    assert.strictEqual(audit[0].actor_user_id, null);
    assert.strictEqual(audit[0].delegated_authority_id, AUTH.id);
    assert.strictEqual(audit[0].authority_class, null);   // exactly one authority reference (617 CHECK)
    assert.strictEqual(audit[0].new_value.screen, 'routine');
    assert.strictEqual(audit[0].provenance, 'teammate_independent');
    assert.strictEqual(audit[0].action, 'email_sent_under_standing_authority');
  });

  await check('a Claude Code-initiated run is never recorded as independent', async () => {
    const { r, d } = await run({ deps: deps({ initiatedBy: 'claude_code' }) });
    assert.strictEqual(r.action, 'sent');
    assert.strictEqual(d.sent[0].decision.provenance, 'claude_code_assisted');
  });

  await check('a financial commitment is held in the Draft Queue with its reason, never sent', async () => {
    for (const body of ['Hi Nancy, we will refund the $250 fee to the account this week.', 'Hi Nancy, we can offer a payment plan of $100 a month.', 'Hi Nancy, we will waive the late fee.', 'Hi Nancy, I have approved the payment to the vendor.']) {
      const { r, d } = await run({ draft: { body } });
      assert.strictEqual(r.action, 'review', body);
      assert.strictEqual(d.sent.length, 0, body);
      assert.ok(r.reasons.some((x) => /financial_commitment|authorizes_or_executes/.test(x)), body + ' ' + r.reasons);
      assert.strictEqual(r.draft_queue_id, 'dq-1');   // the ONE approval door: Draft Queue row + owned item
      assert.strictEqual(d.held.length, 1);
      assert.strictEqual(d.held[0].kind, 'held');
      assert.deepStrictEqual(d.held[0].reasons, r.reasons);
      assert.strictEqual(d.held[0].draft.body, body);
    }
  });

  await check('a stop, payor or positive pay file (attached or named) is held', async () => {
    for (const a of [[{ name: 'Still_Creek_Ranch_payor_2026-11-29.txt' }], [{ name: 'stop_file.csv' }], [{ name: 'positive_pay_exceptions.xlsx' }]]) {
      const { r, d } = await run({ draft: { attachments: a } });
      assert.strictEqual(r.action, 'review', a[0].name); assert.strictEqual(d.sent.length, 0);
      assert.ok(r.reasons.includes('restricted:bank_file'), r.reasons.join());
    }
    const body = await run({ draft: { body: 'Hi Nancy, attached is the stop file for your review.' } });
    assert.strictEqual(body.r.action, 'review');
    const any = await run({ draft: { attachments: [{ name: 'notes.pdf' }] } });
    assert.ok(any.r.reasons.includes('restricted:attachment'));
    const sig = await run({ draft: { attachments: [{ name: 'headshot.png', isInline: true }] } });
    assert.strictEqual(sig.r.action, 'sent');   // her own signature image is not a file
  });

  await check('a sensitive disclosure, an executing instruction, credentials, a contract acceptance or a legal notice is held', async () => {
    for (const body of ['Hi Nancy, the owner at 5322 Main is delinquent and owes $1,200 on the account.', 'Hi Nancy, the homeowner filed bankruptcy, so counsel is involved.',
      'Hi Nancy, please process the stop payment on check 1234.', 'Hi Nancy, the login is: amanda / pw', 'Hi Nancy, we accept the terms of your proposal.', 'Hi Nancy, this is a notice of violation.']) {
      const { r, d } = await run({ draft: { body } });
      assert.strictEqual(r.action, 'review', body); assert.strictEqual(d.sent.length, 0, body);
    }
    // Talking ABOUT a stop file, payments or a contract is routine.
    assert.deepStrictEqual(IR.screenCorrespondence(STATUS, { external: true }), []);
    assert.deepStrictEqual(IR.screenCorrespondence('Until we send the stop file, accepting all payments is fine with us. We will send the file once our review is done.', { external: true }), []);
    assert.deepStrictEqual(IR.screenCorrespondence('Could you send the coupon read test results for 101 and 102?', { external: true }), []);
  });

  await check('out of role is held: a homeowner request to Amanda, a non-scheduling message to Tessa', async () => {
    const { r, d } = await run({ inbound: { classification: 'homeowner_request' } });
    assert.strictEqual(r.action, 'review'); assert.strictEqual(d.sent.length, 0);
    assert.ok(/out_of_role/.test(r.reasons[0]));
    assert.strictEqual(CA.inRole('tessa', { classification: 'vendor_general', subject: 'Invoice', body: 'Here is the invoice', draft: 'Thanks' }).ok, false);
    assert.strictEqual(CA.inRole('tessa', { classification: 'vendor_general', subject: 'Meeting', body: 'Can we schedule a call next week?', draft: '' }).ok, true);
    assert.strictEqual(CA.inRole('claire', { classification: 'homeowner_request' }).ok, true);   // Ed 2026-12-04, migration 658
    assert.strictEqual(CA.inRole('claire', { classification: 'violation_report' }).ok, false);
    assert.strictEqual(CA.inRole('miranda', { classification: 'homeowner_request' }).ok, false);
    const legal = await run({ inbound: { classification: 'legal_privileged' } });
    assert.strictEqual(legal.r.action, 'review');
  });

  await check('the quality check still applies: unsupported, curt or unresponsive drafts are held, one revision only, re-screened', async () => {
    const d1 = deps({ sendCheck: async () => ({ ok: false, needs_reply: true, supported: false, no_commitments: true, courteous: true, responsive: true, issues: ['claims the file was sent'] }), reviseDraft: async () => null });
    const a = await run({ deps: d1 });
    assert.strictEqual(a.r.action, 'review'); assert.strictEqual(d1.sent.length, 0);
    let calls = 0;
    const d2 = deps({ sendCheck: async () => (++calls === 1 ? { ok: false, needs_reply: true, supported: false, no_commitments: true, courteous: true, responsive: true, issues: ['x'] } : { ok: true, needs_reply: true, issues: [] }), reviseDraft: async () => 'Hi Nancy, we will refund the fee.' });
    const b = await run({ deps: d2 });
    assert.strictEqual(b.r.action, 'review');   // the revision promised money: re-screened and refused
    const seen = [];
    const d3 = deps({ sendCheck: async (args) => { seen.push(args); return { ok: true, needs_reply: true, issues: [] }; } });
    await run({ deps: d3 });
    assert.strictEqual(seen[0].audience, 'external');
    assert.ok(/OUTSIDE business contact/.test(IR.checkPrompt({ inbound: inbound(), thread: '', draft: STATUS, audience: 'external' })));
    assert.ok(/never promises money/.test(IR.checkPrompt({ inbound: inbound(), thread: '', draft: STATUS, audience: 'external' })));
    assert.ok(/Bedrock colleague/.test(IR.checkPrompt({ inbound: inbound(), thread: '', draft: STATUS })));   // internal prompt unchanged
  });

  await check('nothing changes until the authority is granted, and one switch turns it off', async () => {
    const none = await run({ deps: deps({ authority: null }) });
    assert.deepStrictEqual([none.r.action, none.r.reasons[0], none.d.sent.length], ['skipped', 'routine_correspondence_not_granted', 0]);
    const off = await run({ env: { TEAM_ROUTINE_CORRESPONDENCE: 'off' } });
    assert.deepStrictEqual([off.r.action, off.d.sent.length], ['skipped', 0]);
    const claire = await run({ draft: { persona: 'claire' } });
    assert.strictEqual(claire.r.action, 'skipped');
  });

  await check('loop and automatic-message protection; internal mail stays on the internal gate', async () => {
    const loop = await run({ db: fakeDb({ autoReplies: IR.LOOP_CAP }) });
    assert.strictEqual(loop.r.action, 'review'); assert.ok(loop.r.reasons.includes('loop_guard'));
    const ooo = await run({ inbound: { subject: 'Automatic reply: Lockbox format validation' } });
    assert.strictEqual(ooo.r.action, 'no_reply_needed');
    const sys = await run({ inbound: { sender_email: 'no-reply@examplebank.com' } });
    assert.strictEqual(sys.r.action, 'no_reply_needed');
    const internal = await run({ inbound: { classification: 'internal', sender_email: 'staff@bedrocktx.com' } });
    assert.strictEqual(internal.r.action, 'skipped');
    const wrongBox = await run({ inbound: { mailbox: 'someone-else@bedrocktx.com' } });
    assert.strictEqual(wrongBox.r.action, 'skipped');
  });

  await check('a reply that asks the contact for something opens a follow-up; a status update does not', async () => {
    assert.strictEqual(AW.asks(STATUS), false);
    assert.strictEqual(AW.asks('Hi Nancy, could you send the read test results?'), true);
    const { d } = await run({ draft: { body: 'Hi Nancy,\n\nCould you send the coupon read test results when you have them?\n\nThank you,' } });
    assert.strictEqual(d.opened.length, 1);
    const t = AW.followUpText({ inbound: inbound(), sentAt: '2026-12-01T18:00:00Z' });
    assert.ok(/^Hi Nancy,/.test(t)); assert.ok(!/\u2014/.test(t));
    assert.deepStrictEqual(IR.screenCorrespondence(t, { external: true }), []);   // the follow-up itself is routine
  });

  await check('ONE provenance definition: lib/provenance equals the migration 631 ENUM; the role scope equals the 631 grants', async () => {
    const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', '631_routine_correspondence_and_provenance.sql'), 'utf8');
    const m = /CREATE TYPE work_provenance AS ENUM \(([^)]+)\)/.exec(sql);
    assert.ok(m, 'enum in migration');
    assert.deepStrictEqual(m[1].split(',').map((s) => s.trim().replace(/'/g, '')), [...P.PROVENANCE]);
    for (const [persona, role] of Object.entries(CA.ROLES)) {
      const row = new RegExp(`\\('${persona}', '[^]*?',\\s*'(\\{[^']+\\})'\\)`).exec(`${sql}\n${fs.readFileSync(path.join(__dirname, '..', 'migrations', '658_two_way_homeowner_messaging.sql'), 'utf8')}`);   // Claire: 658
      assert.ok(row, `grant for ${persona}`);
      assert.deepStrictEqual(JSON.parse(row[1]).classifications, role.classifications, persona);
    }
    assert.strictEqual(P.ofSend({}), 'teammate_independent');
    assert.strictEqual(P.ofSend({ approvedBy: 'someone' }), 'teammate_with_human_approval');
    assert.strictEqual(P.ofSend({ initiatedBy: 'claude_code', approvedBy: 'x' }), 'claude_code_assisted');
  });

  await check('correcting notes are append-only and validated', async () => {
    const db = fakeDb();
    const ok = await P.appendNote(db, { subject_table: 'outbound_email_drafts', subject_id: 'c0d198ad', provenance: 'claude_code_direct', recorded_provenance: 'standing authority (internal correspondence)', note: 'Sent by a Claude Code script, not production Amanda.', evidence: { session_id: 's', script: 'q92.js' } });
    assert.strictEqual(ok.ok, true);
    assert.strictEqual(db.updates.length, 0);   // never an edit
    assert.strictEqual((await P.appendNote(db, { subject_table: 'x', subject_id: 'y', provenance: 'nope', note: 'a long enough note here', evidence: {} })).ok, false);
    const mig = fs.readFileSync(path.join(__dirname, '..', 'migrations', '631_routine_correspondence_and_provenance.sql'), 'utf8');
    assert.ok(/BEFORE UPDATE OR DELETE ON record_provenance_notes/.test(mig) && /BEFORE TRUNCATE ON record_provenance_notes/.test(mig));
  });

  await check('Sent Items reconciliation: a send no production path recorded is detectable; a correcting note overrides; receipts classify by path', async () => {
    const SR = require('../lib/team/sent_items_reconcile');
    const sent = [
      { id: 'g1', internetMessageId: '<a@x>', sentDateTime: '2026-11-30T15:00:00Z', subject: 'RE: Lockbox', to: ['nancy@examplebank.com'], cc: [] },
      { id: 'g2', internetMessageId: '<b@x>', sentDateTime: '2026-11-30T16:00:00Z', subject: 'RE: Deposits', to: ['staff@bedrocktx.com'], cc: [] },
      { id: 'g3', internetMessageId: '<c@x>', sentDateTime: '2026-11-30T17:00:00Z', subject: 'RE: Vendor', to: ['v@vendor.com'], cc: [] },
      { id: 'g4', internetMessageId: '<d@x>', sentDateTime: '2026-11-30T18:00:00Z', subject: 'RE: Staged', to: ['v@vendor.com'], cc: [] },
      { id: 'g5', internetMessageId: '<e@x>', sentDateTime: '2026-11-30T19:00:00Z', subject: 'RE: Old row', to: ['staff@bedrocktx.com'], cc: [] },
    ];
    const receipts = [
      { id: 'r2', draft_kind: 'amanda_auto_reply', sent_internet_message_id: '<b@x>' },
      { id: 'r3', draft_kind: 'amanda_reply', approved_by: 'owner@bedrocktx.com', sent_internet_message_id: '<c@x>' },
      { id: 'r4', draft_kind: 'amanda_reply', approved_by: 'owner@bedrocktx.com', created_by: 'claude-code', sent_internet_message_id: '<d@x>' },
      { id: 'r5', draft_kind: 'amanda_reply', approved_by: 'standing authority (internal correspondence)', to_email: 'staff@bedrocktx.com', subject: 'RE: Old row', sent_at: '2026-11-30T19:00:05Z' },
    ];
    const c = SR.classify(sent, receipts, [{ id: 'n1', subject_table: 'outbound_email_drafts', subject_id: 'r5', provenance: 'claude_code_direct' }]);
    assert.deepStrictEqual(c.map((m) => m.provenance), ['unknown_external_to_pipeline', 'teammate_independent', 'teammate_with_human_approval', 'claude_code_assisted', 'claude_code_direct']);
    assert.ok(/correcting note n1/.test(c[4].basis));
    const rec = SR.classify([sent[0]], [], [], new Map([['<a@x>', { id: 'em1', classification: 'outbound_reply' }]]));
    assert.strictEqual(rec[0].provenance, null);   // a production record without provenance is shown as such, never guessed
    assert.ok(!SR.teammateMailboxes().includes('egojara@bedrocktx.com'));
  });

  await check('information only (Ed 12/2): a teammate only on Cc never replies; a marked thread is kept and never replied to, switch on or off', async () => {
    const ccRec = { recipients: { to: [{ address: 'owner@bedrocktx.com' }, { address: 'board1@example.org' }], cc: [{ address: AMANDA }], complete: true } };
    assert.strictEqual(CA.ccOnly({ extracted: ccRec }, AMANDA), true);
    assert.strictEqual(CA.ccOnly({ extracted: { recipients: { to: [{ address: AMANDA }], cc: [], complete: true } } }, AMANDA), false);
    assert.strictEqual(CA.ccOnly({ extracted: { recipients: { to: [], cc: [{ address: AMANDA }] } } }, AMANDA), false);   // unknown header: not assumed
    for (const env of [{}, { TEAM_ROUTINE_CORRESPONDENCE: 'off' }]) {
      const { r, d } = await run({ inbound: { extracted: ccRec }, env });
      assert.deepStrictEqual([r.action, r.reasons[0], d.sent.length, d.held.length], ['no_reply_needed', 'cc_for_information', 0, 0]);
    }
    // copied AND asked by name: routed to a person (Draft Queue with the reason), never sent
    const named = await run({ inbound: { extracted: ccRec, body_full: 'Amanda, can you confirm the reserve balance before Thursday?', body_preview: 'Amanda, can you confirm the reserve balance before Thursday?' } });
    assert.deepStrictEqual([named.r.action, named.r.reasons[0], named.d.sent.length, named.d.held.length], ['review', 'cc_addressed_by_name', 0, 1]);
    assert.ok(/asked by name; a person decides/.test(named.d.held[0].reasons[0]));
    assert.strictEqual(CA.addressedByName('Thanks all. Copying Amanda for her records.', 'Amanda'), false);
    assert.strictEqual(CA.addressedByName('Amanda, please send the updated statements.', 'Amanda'), true);
    // a thread marked information-only is absolute: a reply-all, even one naming her with a question, is kept and logged,
    // never sent and never queued; the attention goes to Amanda's oversight
    const threadDb = () => { const db = fakeDb(); const from0 = db.from; db.from = (t) => { const a = from0(t); if (t === 'objectives') { const th = a.then; a.then = (res, rej) => (a.__upd ? th(res, rej) : Promise.resolve({ data: [{ id: 'watch1', subject_refs: {} }], error: null }).then(res, rej)); const up = a.update; a.update = (p) => { a.__upd = true; return up(p); }; } return a; }; return db; };
    for (const [body, kind] of [['Thanks, noted.', 'message_in'], ['Amanda, can you send the reserve study to the whole board?', 'escalated']]) {
      const db = threadDb();
      const { r, d } = await run({ db, inbound: { body_full: body, body_preview: body } });
      assert.deepStrictEqual([r.action, r.reasons[0], d.sent.length, d.held.length], ['no_reply_needed', 'information_only_thread', 0, 0], body);
      const kept = db.inserts.find(([t, row]) => t === 'objective_events' && row.objective_id === 'watch1');
      assert.ok(kept && kept[1].kind === kind && /^Kept \(information only\)/.test(kept[1].summary), body);
      // anything already staged for this message or thread is superseded (closed with the reason, not deleted)
      const sup = db.updates.filter(([t, p]) => t === 'outbound_email_drafts' && p.status === 'discarded' && /superseded: information_only_thread/.test(p.disposition_reason));
      assert.ok(sup.length >= 1, body);
    }
    // marking a thread supersedes the drafts already staged on it
    const mdb = fakeDb();
    await CA.markInformationOnly(mdb, { persona: 'kat', mailbox: 'kat@bedrocktx.com', conversationId: 'conv-board', subject: 'Board', by: 'Claude Code on owner instruction', words: 'Kat is copied for information only.' });
    assert.ok(mdb.updates.some(([t, p]) => t === 'outbound_email_drafts' && p.status === 'discarded'));
    // the backlog sweep goes through the same gate: a copied message is never sent from the sweep either
    const sweepDb = fakeDb();
    const sf = sweepDb.from; sweepDb.from = (t) => { const a = sf(t); if (t === 'email_messages') { a.then = (res, rej) => Promise.resolve({ data: [inbound({ triage_status: 'needs_review', extracted: { ...ccRec, draft: { status: 'pending', persona: 'amanda', body: STATUS } } })], error: null }).then(res, rej); } return a; };
    const sent = [];
    const sw = await IR.adoptPendingExternal(sweepDb, { deps: { graphSend, correspondence: { ...CA, loadAuthority: async (_s, p) => (p === 'amanda' ? AUTH : null) }, sentSince: async () => false, sendCheck: okCheck, autoReply: { execute: async (a) => { sent.push(a); return { status: 'sent' }; } }, heldReplies: deps().heldReplies, awaitingReply: deps().awaitingReply } });
    assert.strictEqual(sw.checked, 1, JSON.stringify(sw)); assert.strictEqual(sent.length, 0); assert.strictEqual(sw.sent, 0);
    assert.ok(/^info_only:kat:[0-9a-f]{24}$/.test(CA.infoKey('kat', 'AAQkAD-conv')));
    assert.ok((await CA.markInformationOnly(fakeDb(), { persona: 'kat', mailbox: 'kat@bedrocktx.com', conversationId: '', by: 'x', words: 'y' })).error);
    assert.ok((await CA.markInformationOnly(fakeDb(), { persona: 'miranda', mailbox: 'c', conversationId: 'c1', by: 'x', words: 'y' })).error);
  });

  if (failures) { console.log(`\n${failures} failure(s)`); process.exit(1); }
  console.log('\nall routine correspondence tests passed');
})();
