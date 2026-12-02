#!/usr/bin/env node
// Reese decides whether older mail needs a reply, and verifies stale checks from the deposit records (Ed 2026-12-02,
// lib/team/needs_reply, lib/team/check_ladder, lib/team/reese_backlog). Synthetic data only. No network.
const assert = require('assert');

const tests = [];
const check = (name, fn) => tests.push([name, fn]);
require('../lib/lookups/principal').assertCommunity = () => true;
const NR = require('../lib/team/needs_reply');
const RB = require('../lib/team/reese_backlog');
const LAD = require('../lib/team/check_ladder');

const C = '00000000-0000-4000-8000-0000000000c1';
const P = '00000000-0000-4000-8000-0000000000a1';
const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const REESE = 'reese@bedrocktx.com';
const AMANDA = 'amandaalbright@bedrocktx.com';

function fakeDb(tables) {
  let seq = 5000;
  const like = (v, pat) => new RegExp('^' + String(pat).split('%').map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'si').test(String(v == null ? '' : v));
  const get = (r, k) => (k in r ? r[k] : k.split('->').map((p) => p.replace(/^>/, '')).reduce((o, p) => (o == null ? undefined : o[p]), r));
  const from = (table) => {
    const st = { f: [], op: 'select', row: null, patch: null, lim: null };
    const ok = (r) => st.f.every(([k, op, v]) => { const x = get(r, k); if (op === 'eq') return String(x) === String(v); if (op === 'neq') return String(x) !== String(v); if (op === 'is') return x == null; if (op === 'in') return v.includes(x); if (op === 'like') return like(x, v); if (op === 'lte') return x != null && String(x) <= String(v); if (op === 'gte') return x != null && String(x) >= String(v); return true; });
    const exec = (one) => {
      const t = (tables[table] = tables[table] || []);
      if (st.op === 'insert') { const rows = (Array.isArray(st.row) ? st.row : [st.row]).map((r) => ({ id: r.id || uid(++seq), created_at: new Date(Date.now() + seq).toISOString(), ...r })); for (const row of rows) { if (table === 'audit_events' && row.idempotency_key && t.some((x) => x.idempotency_key === row.idempotency_key)) return { data: null, error: { code: '23505', message: 'dup' } }; t.push(row); } return { data: one ? rows[0] : rows, error: null }; }
      if (st.op === 'update') { const hit = t.filter(ok); hit.forEach((r) => Object.assign(r, JSON.parse(JSON.stringify(st.patch)))); return { data: one ? hit[0] || null : hit, error: null }; }
      let rows = t.filter(ok); if (st.lim != null) rows = rows.slice(0, st.lim); return { data: one ? rows[0] || null : rows, error: null };
    };
    const q = { select() { return q; }, order() { return q; }, limit(n) { st.lim = n; return q; }, contains() { return q; }, or() { return q; },
      eq(k, v) { st.f.push([k, 'eq', v]); return q; }, neq(k, v) { st.f.push([k, 'neq', v]); return q; }, is(k) { st.f.push([k, 'is']); return q; }, in(k, v) { st.f.push([k, 'in', v]); return q; },
      like(k, v) { st.f.push([k, 'like', v]); return q; }, ilike(k, v) { st.f.push([k, 'like', v]); return q; }, lte(k, v) { st.f.push([k, 'lte', v]); return q; }, gte(k, v) { st.f.push([k, 'gte', v]); return q; },
      insert(row) { st.op = 'insert'; st.row = row; return q; }, update(p) { st.op = 'update'; st.patch = p; return q; },
      single() { return Promise.resolve(exec(true)); }, maybeSingle() { return Promise.resolve(exec(true)); }, then(res, rej) { return Promise.resolve(exec(false)).then(res, rej); } };
    return q;
  };
  return { from, tables, rpc: async () => ({ data: true, error: null }), storage: { from: () => ({ upload: async () => ({ error: null }) }) } };
}

const ask = (o = {}) => ({ id: uid(1), mailbox: REESE, direction: 'inbound', sender_email: 'staffer@bedrocktx.com', sender_name: 'Sam Staffer', classification: 'internal', community_id: C, resolved_property_id: P,
  subject: '100 Example Creek Ln', body_full: 'Please add this resale certificate to the account and apply the checks. I am depositing checks today.', received_at: '2099-01-15T19:09:00Z',
  internet_message_id: '<ask-1@example.test>', conversation_id: 'conv-r', recipients: [REESE], extracted: { recipients: { to: [{ address: REESE }], cc: [{ address: AMANDA }] }, backlog_review: { at: 'x' } }, ...o });
const reply = (o = {}) => ({ id: uid(2), mailbox: AMANDA, direction: 'outbound', sender_email: AMANDA, subject: 'RE: 100 Example Creek Ln', body_full: 'Thanks Sam, the team is working on it.', received_at: '2099-01-15T19:10:00Z', conversation_id: 'conv-a', community_id: C, internet_message_id: '<r-1@example.test>', ...o });
const classify = (email, messages, evidence = '') => NR.classify({ email, facts: { messages, sent_drafts: [] }, evidence, reeseMailbox: REESE, aiMailboxes: new Set([AMANDA, REESE]) });

check('a matter already answered in the thread (any mailbox) is already_addressed; an informational message needs no response', () => {
  const e = ask();
  const DOC = uid(80);
  const done = reply({ body_full: `Hi Sam, I have filed the resale certificate on the lot (document ${DOC}).` });
  const a = classify(e, [e, done], `document ${DOC} filed: resale certificate`);
  assert.strictEqual(a.decision, 'already_addressed'); assert.ok(/reported the ask completed/.test(a.reason));
  // A status or correction message does not address the ask (Ed 12/2).
  assert.strictEqual(classify(e, [e, reply()]).decision, 'outstanding', 'a status reply is not completion');
  const correction = reply({ id: uid(5), body_full: 'Correction: the check has not been applied yet.', received_at: '2099-01-15T20:05:00Z', internet_message_id: '<c@x>' });
  assert.strictEqual(classify(e, [e, correction]).decision, 'outstanding', 'a correction is not completion');
  // A later note from an AI teammate in Reese's mailbox never supersedes the requester's ask.
  const note = ask({ id: uid(6), sender_email: AMANDA, body_full: 'Reese, please handle the request below.', received_at: '2099-01-15T21:05:00Z', internet_message_id: '<n@x>' });
  assert.strictEqual(classify(e, [e, note]).decision, 'outstanding', 'only a later message from the requester supersedes');
  const info = ask({ body_full: 'Its the statement of account.' });
  assert.strictEqual(classify(info, [info]).decision, 'no_response_needed');
  const copied = ask({ extracted: { recipients: { to: [{ address: AMANDA }], cc: [{ address: REESE }] } } });
  assert.strictEqual(classify(copied, [copied]).decision, 'no_response_needed', 'Reese only copied');
  assert.strictEqual(classify(e, [e]).decision, 'outstanding', 'no reply yet');
  const followUp = ask({ id: uid(9), mailbox: AMANDA, body_full: 'Any update?', received_at: '2099-01-15T19:30:00Z', internet_message_id: '<f@x>', extracted: { recipients: { to: [{ address: AMANDA }], cc: [{ address: REESE }] } } });
  assert.strictEqual(classify(e, [e, done, followUp], `document ${DOC} filed: resale certificate`).decision, 'outstanding', 'the requester wrote again after the completion reply');
});

check('a false prior completion claim in the thread is outstanding and must be corrected', () => {
  const e = ask();
  const claim = reply({ id: uid(3), body_full: 'Thanks Sam. Reese has applied the $350.00 transfer fee check.', received_at: '2099-01-15T19:24:00Z', internet_message_id: '<r-3@example.test>' });
  const r = classify(e, [e, reply(), claim], `receipt ${uid(70)}: check 620694 status scanned`);
  assert.strictEqual(r.decision, 'outstanding'); assert.ok(/corrected/.test(r.reason)); assert.ok(/applied/.test(r.corrections[0].claim));
  const backed = classify(e, [e, claim], `receipt ${uid(71)}: the $350.00 transfer fee check applied, journal entry ${uid(72)} posted`);
  // Strict: a filed document or another check's receipt never backs "applied the $350 check".
  assert.strictEqual(classify(e, [e, claim], `document ${uid(73)} filed: closing packet\nreceipt ${uid(74)}: check 620694 $900.00 recorded`).decision, 'outstanding');
  assert.strictEqual(backed.decision, 'already_addressed', 'a claim the records back is not corrected');
  const corrected = reply({ id: uid(7), body_full: 'Correction: the $350.00 transfer fee check has not been applied.', received_at: '2099-01-15T20:05:00Z', internet_message_id: '<c2@x>' });
  const r2 = classify(e, [e, claim, corrected], `receipt ${uid(70)}: check 620694 status scanned`);
  assert.deepStrictEqual([r2.decision, r2.corrections.length], ['outstanding', 0], 'already corrected: not corrected twice, but the ask is still open');
});

check('only the latest message from Reese\'s mailbox in a thread gets the one reply (duplicates suppressed)', () => {
  const first = ask();
  const second = ask({ id: uid(4), body_full: 'Please see attached as well.', received_at: '2099-01-15T19:20:00Z', internet_message_id: '<ask-2@example.test>' });
  const claim = reply({ id: uid(3), body_full: 'Reese has applied the $350.00 transfer fee check.', received_at: '2099-01-15T19:24:00Z' });
  const a = classify(first, [first, second, claim]);
  assert.strictEqual(a.decision, 'already_addressed'); assert.ok(/passed on/.test(a.reason));
  assert.strictEqual(classify(second, [first, second, claim]).decision, 'outstanding', 'the correction goes on the latest message');
});

check('pass-on rule v3: a later Cc-only message keeps the ask on the original; a later To-Reese message takes it; the requester\'s own answer closes it', () => {
  const first = ask();
  const ccOnly = ask({ id: uid(11), body_full: 'Please see attached as well.', received_at: '2099-01-15T19:20:00Z', internet_message_id: '<cc@x>', extracted: { recipients: { to: [{ address: AMANDA }], cc: [{ address: REESE }] } } });
  const o1 = classify(first, [first, ccOnly]);
  assert.strictEqual(o1.decision, 'outstanding', 'the original gets the reply');
  assert.strictEqual(classify(ccOnly, [first, ccOnly]).decision, 'no_response_needed', 'Reese only copied on the later one');
  const toReese = ask({ id: uid(12), body_full: 'Please also add the statement.', received_at: '2099-01-15T19:25:00Z', internet_message_id: '<to@x>' });
  const o2 = classify(first, [first, toReese]);
  assert.deepStrictEqual([o2.decision, /passed on/.test(o2.reason)], ['already_addressed', true]);
  assert.strictEqual(classify(toReese, [first, toReese]).decision, 'outstanding');
  const own = ask({ id: uid(13), body_full: 'Never mind, I took care of it.', received_at: '2099-01-15T19:40:00Z', internet_message_id: '<own@x>', extracted: { recipients: { to: [{ address: AMANDA }] } } });
  const o3 = classify(first, [first, own]);
  assert.deepStrictEqual([o3.decision, /answered the ask themselves/.test(o3.reason)], ['already_addressed', true]);
});

// ---- through the backlog run --------------------------------------------------------------------------------------------
function engine(body) {
  const seen = [];
  return { seen, inboxAnswer: { senderPrincipal: async () => ({ principal: { kind: 'staff', communities: 'all', properties: 'all', capabilities: new Set() }, asker: {} }), answerInbound: async (a) => { seen.push(a.text); return { draftable: true, body, evidence: '', cc: [], answer_engine: { work: { status: 'prepared' }, work_steps: [{ tool: 'file_closing_document', ok: true }] } }; } } };
}
const DOCF = uid(81);
const base = (msgs) => ({ email_messages: msgs, outbound_email_drafts: [], objectives: [], objective_events: [], audit_events: [], homeowner_check_receipts: [],
  library_documents: [{ id: DOCF, community_id: C, title: 'resale certificate', extraction_notes: JSON.stringify({ kind: 'resale_certificate', property_id: P }) }] });

check('already_addressed and no_response_needed produce NO draft, and the decision is Reese\'s recorded audit; the work still runs', async () => {
  for (const msgs of [[ask(), reply({ body_full: `I have filed the resale certificate on the lot (document ${DOCF}).` })], [ask({ body_full: 'Its the statement of account.' })]]) {
    const t = base(msgs);
    const db = fakeDb(t);
    const e = engine('Hi Sam, done.');
    const r = await RB.workBacklogItem(db, { emailId: uid(1), requester: null, deps: { inboxAnswer: e.inboxAnswer, selfReview: false, reeseMailbox: REESE, aiMailboxes: new Set([AMANDA]) } });
    assert.ok(r.ok, JSON.stringify(r)); assert.notStrictEqual(r.needs_reply.decision, 'outstanding');
    assert.strictEqual(t.outbound_email_drafts.length, 0, 'no draft');
    assert.strictEqual(e.seen.length, 1, 'the work still runs'); assert.ok(/DO NOT DRAFT A REPLY/.test(e.seen[0]));
    const ev = t.audit_events.find((x) => x.action === 'backlog.needs_reply_determined');
    assert.deepStrictEqual([ev.actor_persona, ev.new_value.decision !== 'outstanding'], ['reese', true]);
  }
});

check('a correction is drafted (held) with the instruction to correct; a title-company reply stays held for a person', async () => {
  const t = base([ask(), reply({ id: uid(3), body_full: 'Reese has applied the $350.00 transfer fee check.', received_at: '2099-01-15T19:24:00Z' })]);
  const db = fakeDb(t);
  const e = engine('Hi Sam, correction: the $350 check is Bedrock\'s transfer fee; nothing was applied to the owner account.');
  const r = await RB.workBacklogItem(db, { emailId: uid(1), requester: null, deps: { inboxAnswer: e.inboxAnswer, selfReview: false, reeseMailbox: REESE, aiMailboxes: new Set([AMANDA]) } });
  assert.strictEqual(r.needs_reply.decision, 'outstanding'); assert.ok(/say plainly what the records show/.test(e.seen[0]) && /reply ONCE with what you did/.test(e.seen[0]) && /Bedrock's management transfer fee/.test(e.seen[0]));
  assert.strictEqual(t.outbound_email_drafts.length, 1); assert.strictEqual(t.outbound_email_drafts[0].status, 'draft');
  // Title company: outstanding, but held for a person (#697 rule unchanged).
  const tt = base([ask({ sender_email: 'closer@exampletitle.test', classification: 'vendor_general' })]);
  const dbt = fakeDb(tt);
  const r2 = await RB.workBacklogItem(dbt, { emailId: uid(1), requester: { kind: 'staff', principal: { kind: 'staff', communities: [C], properties: 'all', capabilities: new Set() } },
    deps: { inboxAnswer: { senderPrincipal: async () => ({ error: 'not_internal' }) }, answerEngine: { answer: async () => ({ ok: true, answer: 'Thank you, we received the packet.', work_steps: [] }) }, thread: { messages: [], attachment_sources: [] }, selfReview: false, reeseMailbox: REESE, aiMailboxes: new Set() } });
  assert.ok(r2.held, JSON.stringify(r2)); assert.ok(tt.outbound_email_drafts[0].draft_reason.includes('a person reviews and sends it'));
});

// ---- the check status ladder, from the deposit records ------------------------------------------------------------------------
const lot = { community_id: C, property_id: P, account_number: '9900000001', lot_identity: '100 Example Creek Ln, Example Creek, property_id x, account 9900000001' };
check('a check never registered in Check Receipts is found from the deposit records, with its rung and evidence ids', async () => {
  const t = { homeowner_check_receipts: [], homeowner_check_deposits: [], homeowner_receipt_identities: [],
    bank_rec_deposits: [{ id: 'dep-1', community_id: C, deposit_date: '2098-08-05', check_number: '7001', amount_cents: 90000, source_filename: 'deposits-aug.csv' }],
    bank_statement_transactions: [{ id: 'stmt-1', 'bank_statement_imports.community_id': C, posting_date: '2098-08-06', amount_cents: 90000, transaction_type: 'deposit', check_number: null }] };
  const db = fakeDb(t);
  const a = await LAD.checkLadder(db, { check: { check_number: '7001', amount_cents: 90000, check_date: '2098-08-01', packet_document_id: 'pkt-1' }, lot });
  assert.strictEqual(a.rung, 'cleared'); assert.ok(a.collected);
  assert.deepStrictEqual([a.rungs.documented[0].id, a.rungs.deposited[0].id, a.rungs.cleared[0].id], ['pkt-1', 'dep-1', 'stmt-1']);
  assert.strictEqual(a.rungs.located.length, 0, 'never registered: not located in Check Receipts');
  const none = await LAD.checkLadder(fakeDb({}), { check: { check_number: '7009', amount_cents: 12300, check_date: '2098-08-01', packet_document_id: 'pkt-2' }, lot });
  assert.deepStrictEqual([none.rung, none.collected], ['documented', false]);
});

check('the stale-check pass finds an unregistered check from the closing objective\'s packet and records its rung', async () => {
  const pkt = uid(901);
  const t = { homeowner_check_receipts: [], homeowner_check_deposits: [], homeowner_receipt_identities: [], bank_rec_deposits: [], bank_statement_transactions: [], audit_events: [], objective_events: [], home_sales: [],
    objectives: [{ id: 'closing-one', subject_key: `closing:${P}:2098-08-01`, owner_persona: 'reese', status: 'open', created_at: '1', subject_refs: { packet_ids: [pkt] } }],
    library_documents: [{ id: pkt, community_id: C, uploaded_at: '2098-08-02', extraction_notes: JSON.stringify({ kind: 'closing_packet', property_id: P, closing_date: '2098-08-01', checks: [{ check_number: '7001', amount_cents: 90000, check_date: '2098-08-01', payee: 'Example Creek HOA', classification: 'ASSOCIATION_PAYMENT' }] }) }],
    properties: [{ id: P, street_address: '100 Example Creek Ln', community_id: C, trusted_account_number: '9900000001', communities: { name: 'Example Creek' } }] };
  const db = fakeDb(t);
  const stale = await RB.staleCheckClosings(db, { now: new Date('2099-01-25T12:00:00Z'), deps: { refreshClosing: async () => ({ objective_id: 'closing-one' }) } });
  assert.strictEqual(stale.length, 1); assert.deepStrictEqual([stale[0].registered, stale[0].ladder.rung, stale[0].void_on], [false, 'documented', '2098-10-30']);
  const st = t.objectives[0].subject_refs.check_status['7001:90000'];
  assert.strictEqual(st.rung, 'documented');
  assert.ok(t.audit_events.some((e) => e.action === 'closing.check_status_verified' && e.actor_persona === 'reese' && e.provenance === 'teammate_independent'));
  // With deposit evidence it is verified collected, not stale.
  t.bank_rec_deposits.push({ id: 'dep-2', community_id: C, deposit_date: '2098-08-04', check_number: '7001', amount_cents: 90000 });
  const again = await RB.staleCheckClosings(db, { now: new Date('2099-01-25T12:00:00Z'), deps: { refreshClosing: async () => ({ objective_id: 'closing-one' }) } });
  assert.strictEqual(again.length, 0); assert.strictEqual(t.objectives[0].subject_refs.check_status['7001:90000'].rung, 'deposited');
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`  ok  ${name}`); }
    catch (e) { failed++; console.error(`  FAIL ${name}\n       ${e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n       ') : e}`); }
  }
  console.log(`\n${tests.length - failed}/${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
