#!/usr/bin/env node
// Reese's historical (backlog) mail, one objective per closing, and the wake on due (Ed 2026-12-02,
// lib/team/reese_backlog, lib/team/reese_tools). Synthetic data only: no production records, names, addresses or amounts.
// No network: the engine, the send gates and the model are stubbed.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const tests = [];
const check = (name, fn) => tests.push([name, fn]);
require('../lib/lookups/principal').assertCommunity = () => true;

const C = '00000000-0000-4000-8000-0000000000c1';
const P = '00000000-0000-4000-8000-0000000000a1';
const M = '00000000-0000-4000-8000-0000000000e1';
const MX = '00000000-0000-4000-8000-0000000000e2';
const PKT = '00000000-0000-4000-8000-0000000000d1';
const DOC = '00000000-0000-4000-8000-0000000000d7';
const REESE = 'reese@bedrocktx.com';

function fakeDb(tables) {
  const log = { inserts: [], updates: [] };
  let seq = 0;
  const like = (v, pat) => new RegExp('^' + String(pat).split('%').map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 's').test(String(v == null ? '' : v));
  const get = (r, k) => k.split('->').map((p) => p.replace(/^>/, '')).reduce((o, p) => (o == null ? undefined : o[p]), r);
  const from = (table) => {
    const st = { f: [], op: 'select', row: null, patch: null, lim: null };
    const ok = (r) => st.f.every(([k, op, v]) => {
      const x = get(r, k);
      if (op === 'eq') return String(x) === String(v); if (op === 'neq') return x !== v; if (op === 'is') return x == null; if (op === 'in') return v.includes(x);
      if (op === 'like') return like(x, v); if (op === 'lte') return x != null && String(x) <= String(v); if (op === 'gte') return x != null && String(x) >= String(v); return true;
    });
    const exec = (one) => {
      const t = (tables[table] = tables[table] || []);
      if (st.op === 'insert') {
        const rows = (Array.isArray(st.row) ? st.row : [st.row]).map((r) => ({ id: r.id || `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`, created_at: new Date(Date.now() + seq).toISOString(), ...r }));
        for (const row of rows) {
          if (table === 'audit_events' && row.idempotency_key && t.some((x) => x.idempotency_key === row.idempotency_key)) return { data: null, error: { code: '23505', message: 'duplicate' } };
          if (table === 'objectives' && row.subject_key && t.some((x) => x.subject_key === row.subject_key && ['open', 'waiting_human', 'waiting_third_party'].includes(x.status))) return { data: null, error: { code: '23505', message: 'open subject' } };
          t.push(row); log.inserts.push([table, row]);
        }
        return { data: one ? rows[0] : rows, error: null };
      }
      if (st.op === 'update') { const hit = t.filter(ok); hit.forEach((r) => Object.assign(r, JSON.parse(JSON.stringify(st.patch)))); log.updates.push([table, st.patch, hit.map((r) => r.id)]); return { data: one ? hit[0] || null : hit, error: null }; }
      let rows = t.filter(ok); if (st.lim != null) rows = rows.slice(0, st.lim);
      return { data: one ? rows[0] || null : rows, error: null };
    };
    const q = {
      select() { return q; }, order() { return q; }, limit(n) { st.lim = n; return q; }, contains() { return q; }, or() { return q; },
      eq(k, v) { st.f.push([k, 'eq', v]); return q; }, neq(k, v) { st.f.push([k, 'neq', v]); return q; }, is(k) { st.f.push([k, 'is']); return q; },
      in(k, v) { st.f.push([k, 'in', v]); return q; }, like(k, v) { st.f.push([k, 'like', v]); return q; }, ilike(k, v) { st.f.push([k, 'like', v]); return q; },
      lte(k, v) { st.f.push([k, 'lte', v]); return q; }, gte(k, v) { st.f.push([k, 'gte', v]); return q; },
      insert(row) { st.op = 'insert'; st.row = row; return q; }, update(p) { st.op = 'update'; st.patch = p; return q; },
      single() { return Promise.resolve(exec(true)); }, maybeSingle() { return Promise.resolve(exec(true)); },
      then(res, rej) { return Promise.resolve(exec(false)).then(res, rej); },
    };
    return q;
  };
  return { from, log, tables, storage: { from: () => ({ upload: async () => ({ error: null }), download: async () => ({ data: { arrayBuffer: async () => Buffer.from('x') }, error: null }) }) } };
}

const backlogRow = (o = {}) => ({ id: M, mailbox: REESE, direction: 'inbound', sender_email: 'staffer@bedrocktx.com', sender_name: 'Sam Staffer', classification: 'internal', community_id: C, subject: 'Closing for 100 Example Creek Ln', body_full: 'Please add the resale certificate to this account and apply the checks.', received_at: '2099-01-15T15:00:00Z', conversation_id: 'conv-1',
  internet_message_id: '<backlog-1@example.test>', recipients: [REESE], extracted: { recipients: { to: [{ address: REESE }], cc: [{ address: 'amandaalbright@bedrocktx.com' }] }, backlog_review: { connected_at: '2099-01-20T00:00:00Z', at: '2099-01-20T00:00:00Z', reason: 'before connect' } }, ...o });
function world(extra = {}) {
  const tables = { email_messages: [backlogRow()], outbound_email_drafts: [], objectives: [], objective_events: [], audit_events: [], library_documents: [], homeowner_check_receipts: [], home_sales: [], ownership_change_proposals: [],
    properties: [{ id: P, street_address: '100 Example Creek Ln', community_id: C, trusted_account_number: '9900000001', communities: { name: 'Example Creek' } }], ...extra };
  return { db: fakeDb(tables), tables };
}
const RB = require('../lib/team/reese_backlog');
const HR = require('../lib/team/held_replies');
const staff = { kind: 'staff', email: 'staffer@bedrocktx.com', name: 'Sam Staffer', principal: { kind: 'staff', user_id: 'u1', communities: 'all', properties: 'all', capabilities: new Set(['homeowner_search']) } };
function engineStub(body, records = {}) {
  const calls = { answered: 0 };
  return { calls, inboxAnswer: { senderPrincipal: async () => ({ principal: staff.principal, asker: staff }), answerInbound: async () => { calls.answered++; return { draftable: true, body, evidence: '- read the packet', cc: ['amandaalbright@bedrocktx.com'], work_records: records, answer_engine: { work: { status: 'prepared' }, work_steps: [{ tool: 'file_closing_document', ok: true }] } }; } } };
}

// ---- 1. the backlog run --------------------------------------------------------------------------------------------
check('a backlog run creates only a HELD draft on the message\'s review item, and sends nothing', async () => {
  const w = world();
  // The review item intake opened (held_replies kind backlog).
  await HR.recordHeld(w.db, { email: w.tables.email_messages[0], persona: 'reese', kind: 'backlog', reasons: ['received before connect'] });
  const reviewId = w.tables.objectives[0].id;
  const e = engineStub(`Hi Sam,\n\nI filed the resale certificate on the lot (document ${DOC}).`, { library_document_ids: [DOC] });
  let sends = 0;
  const r = await RB.workBacklogItem(w.db, { emailId: M, requester: staff, deps: { inboxAnswer: e.inboxAnswer, selfReview: false, internalReplies: { handleInternal: async () => { sends++; return { action: 'sent' }; } } } });
  assert.ok(r.ok, JSON.stringify(r)); assert.strictEqual(e.calls.answered, 1);
  assert.strictEqual(r.review_objective_id, reviewId, 'attached to the review item intake opened');
  const drafts = w.tables.outbound_email_drafts;
  assert.strictEqual(drafts.length, 1); assert.strictEqual(drafts[0].status, 'draft'); assert.ok(drafts[0].policy.backlog.held);
  assert.deepStrictEqual(drafts[0].policy.backlog.records.library_document_ids, [DOC]);
  assert.strictEqual(sends, 0);
  assert.strictEqual(w.tables.objectives.filter((o) => o.subject_key === HR.keyOf('reese', w.tables.email_messages[0])).length, 1, 'still one review item');
  assert.strictEqual(w.tables.objectives[0].subject_refs.backlog_run.status, 'done');
});

check('a backlog run refuses a message that is not backlog, and outside mail without a requester principal', async () => {
  const w = world({ email_messages: [backlogRow({ extracted: {} }), backlogRow({ id: MX, sender_email: 'closer@exampletitle.test', classification: 'vendor_general' })] });
  const a = await RB.workBacklogItem(w.db, { emailId: M, requester: staff });
  assert.strictEqual(a.error, 'not_backlog');
  const b = await RB.workBacklogItem(w.db, { emailId: MX, requester: null, deps: { inboxAnswer: { senderPrincipal: async () => ({ error: 'not_internal' }) } } });
  assert.strictEqual(b.error, 'requester_principal_required');
  assert.strictEqual(w.tables.outbound_email_drafts.length, 0);
});

// ---- 2. release needs Reese's review AND Amanda's verification ---------------------------------------------------------
async function heldDraft(w, body, { to = 'staffer@bedrocktx.com', records = {} } = {}) {
  const h = await RB.holdIfBacklog(w.db, w.tables.email_messages[0], { body, persona: 'reese', cc: [] }, { records });
  const d = w.tables.outbound_email_drafts.find((x) => x.id === h.draft_queue_id);
  d.to_email = to; if (to.endsWith('.test')) d.policy.backlog.external = true;
  return d;
}
check('release refuses without Reese\'s review, and without Amanda\'s verification; then sends once through the gate', async () => {
  const w = world({ library_documents: [{ id: DOC, title: 'resale certificate: 100 Example Creek Ln' }] });
  const d = await heldDraft(w, `Hi Sam,\n\nI filed the resale certificate on the lot (document ${DOC}).`, { records: { library_document_ids: [DOC] } });
  const sent = [];
  const deps = { internalReplies: { handleInternal: async (a) => { sent.push(a); return { action: 'sent' }; } } };
  assert.strictEqual((await RB.releaseBacklogReply(w.db, { draftId: d.id, deps })).error, 'reese_review_required');
  assert.strictEqual((await RB.amandaVerify(w.db, { draftId: d.id })).error, 'reese_review_required', 'Amanda verifies only after Reese reviewed');
  const rv = await RB.recordReeseReview(w.db, { draftId: d.id, circumstances: 'Message is from 11/30; the certificate is now filed and nothing later changed it.', authority: 'internal correspondence within my role' });
  assert.ok(rv.ok, JSON.stringify(rv));
  const ev = w.tables.audit_events.find((x) => x.action === 'backlog_reply.reviewed');
  assert.deepStrictEqual([ev.actor_persona, ev.actor_user_id, ev.authority_class], ['reese', null, 'closing_coordination']);
  assert.strictEqual((await RB.releaseBacklogReply(w.db, { draftId: d.id, deps })).error, 'amanda_verification_required');
  assert.strictEqual(sent.length, 0);
  const r = await RB.verifyAndRelease(w.db, { draftId: d.id, deps });
  assert.ok(r.ok && r.sent, JSON.stringify(r)); assert.strictEqual(sent.length, 1); assert.strictEqual(sent[0].draft.persona, 'reese');
  assert.ok(w.tables.audit_events.some((x) => x.action === 'backlog_reply.verified' && x.actor_persona === 'amanda'));
  assert.ok(RB.isReleased(w.tables.email_messages[0]));
});

check('Amanda\'s verification refuses a completion the records do not back, and a draft edited after the review', async () => {
  const w = world();
  const d = await heldDraft(w, 'Hi Sam,\n\nI have applied the transfer fee check.');
  await RB.recordReeseReview(w.db, { draftId: d.id, circumstances: 'Old message; I believe the check was handled since then.', authority: 'internal correspondence within my role' });
  const v = await RB.amandaVerify(w.db, { draftId: d.id });
  assert.strictEqual(v.error, 'unverified_completion_claims'); assert.ok(/applied/.test(v.unverified[0]));
  assert.ok(w.tables.audit_events.some((x) => x.action === 'backlog_reply.verification_failed' && x.actor_persona === 'amanda'));
  d.body_text = 'Hi Sam,\n\nThe certificate is filed.';
  assert.strictEqual((await RB.amandaVerify(w.db, { draftId: d.id })).error, 'reese_review_required', 'a changed text needs a new review');
});

check('a title-company reply on historical mail stays held for a PERSON even after review and verification', async () => {
  const w = world({ email_messages: [backlogRow({ sender_email: 'closer@exampletitle.test', classification: 'vendor_general' })] });
  const d = await heldDraft(w, 'Thank you, we received the closing packet and are reviewing it.', { to: 'closer@exampletitle.test' });
  assert.ok(d.draft_reason.includes('a person reviews and sends it'));
  await RB.recordReeseReview(w.db, { draftId: d.id, circumstances: 'Routine acknowledgment of an older message; still accurate.', authority: 'routine_correspondence (migration 631)' });
  let sends = 0;
  const r = await RB.verifyAndRelease(w.db, { draftId: d.id, deps: { internalReplies: { handleInternal: async () => { sends++; return { action: 'sent' }; }, handleExternal: async () => { sends++; return { action: 'sent' }; } } } });
  assert.strictEqual(r.error, 'person_required'); assert.strictEqual(sends, 0);
  assert.strictEqual(w.tables.outbound_email_drafts[0].status, 'draft');
});

check('every automatic send path holds backlog mail: reply_to_message and the work-request thread reply', async () => {
  const w = world();
  const W = require('../lib/team/work_tools');
  let sends = 0;
  const gate = { handleInternal: async () => { sends++; return { action: 'sent' }; }, handleExternal: async () => { sends++; return { action: 'sent' }; } };
  const r = await W.runWorkTool('reply_to_message', { supabase: w.db, principal: staff.principal, persona: 'reese', deps: { reeseMailbox: REESE, internalReplies: gate } }, { message_id: M, body: 'I filed the resale certificate on the lot.' });
  assert.ok(r.held, JSON.stringify(r)); assert.strictEqual(sends, 0);
  const WR = require('../lib/team/work_requests');
  const obj = { id: 'o1', owner_persona: 'reese', subject_refs: { request: { requester: { email: 'staffer@bedrocktx.com' }, cc: [], thread: { inbound_id: M } } } };
  const s = await WR.sendInThread(w.db, obj, { text: 'The certificate is filed.', suffix: 'x', deps: { handleInternal: gate.handleInternal } });
  assert.strictEqual(s.sent, false); assert.strictEqual(s.reason, 'backlog_hold'); assert.strictEqual(sends, 0);
  assert.strictEqual(w.tables.outbound_email_drafts.length, 1, 'one held draft per message, never a second');
});

// ---- 3. one objective per closing ---------------------------------------------------------------------------------------
const notes = { kind: 'closing_packet', property_id: P, property_address: '100 Example Creek Ln', closing_date: '2099-01-15', checks: [{ check_number: '5001', amount_cents: 90000, payee: 'Example Creek HOA', classification: 'ASSOCIATION_PAYMENT', check_date: '2099-01-15' }] };
check('the packet intake and track_closing find and update the SAME closing objective; an older packet item converges into it', async () => {
  const w = world({ library_documents: [{ id: PKT, community_id: C, uploaded_at: '2099-01-16T00:00:00Z', extraction_notes: JSON.stringify(notes) }],
    objectives: [{ id: 'legacy-1', subject_key: `closing_packet:${PKT}`, status: 'open', owner_persona: 'reese', accountable_persona: 'reese', subject_refs: { stage: 'filed' } }] });
  const CP = require('../lib/home_sales/closing_packets');
  const a = await CP.trackPacket(w.db, PKT, 'closing_packet_filed');
  assert.ok(a && a.objective_id, JSON.stringify(a)); assert.strictEqual(a.subject_key, `closing:${P}:2099-01-15`);
  assert.strictEqual(w.tables.objectives.find((o) => o.id === 'legacy-1').status, 'resolved', 'the packet item merged into the closing objective');
  const W = require('../lib/team/work_tools');
  const b = await W.runWorkTool('track_closing', { supabase: w.db, principal: staff.principal, persona: 'reese', deps: {} }, { property_id: P, settlement_date: '2099-01-15' });
  assert.strictEqual(b.objective_id, a.objective_id);
  const open = w.tables.objectives.filter((o) => String(o.subject_key || '').startsWith('closing') && o.status === 'open');
  assert.strictEqual(open.length, 1);
  assert.deepStrictEqual([open[0].owner_persona, open[0].accountable_persona], ['reese', 'amanda']);
  const events = w.tables.objective_events.length;
  await CP.trackPacket(w.db, PKT, 'check_receipt_stage_change');
  assert.strictEqual(w.tables.objective_events.length, events, 'an unchanged closing writes nothing');
});

check('a packet with no lot keeps its own packet item until it is matched', async () => {
  const w = world({ library_documents: [{ id: PKT, community_id: C, uploaded_at: '2099-01-16T00:00:00Z', extraction_notes: JSON.stringify({ ...notes, property_id: null }) }] });
  const r = await require('../lib/home_sales/closing_packets').trackPacket(w.db, PKT, 'closing_packet_filed');
  assert.ok(w.tables.objectives.some((o) => o.subject_key === `closing_packet:${PKT}`), JSON.stringify(r));
});

// ---- 4. the wake on due ---------------------------------------------------------------------------------------------------
check('the wake pass is bounded, runs only DUE items, never twice on an unchanged fingerprint, and a blocked item is recorded, not retried', async () => {
  const past = '2099-01-10T23:00:00Z';
  const objs = Array.from({ length: 20 }, (_, i) => ({ id: `c${i}`, subject_key: `closing:${P}:d${i}`, owner_persona: 'reese', status: 'open', community_id: C, next_action_due: past, subject_refs: { checklist_hash: `h${i}` } }));
  objs.push({ id: 'k1', subject_key: `reese_accounting:${P}:abc`, owner_persona: 'kat', status: 'open', community_id: C, next_action_due: past, subject_refs: {} });
  objs.push({ id: 'future', subject_key: `closing:${P}:later`, owner_persona: 'reese', status: 'open', community_id: C, next_action_due: '2099-12-31T23:00:00Z', subject_refs: {} });
  const w = world({ objectives: objs, email_messages: [] });
  const ran = [];
  const progressed = { ok: true, work_steps: [{ tool: 'file_closing_document', ok: true }] };
  const deps = { selfStart: async () => ({ started: 0 }), runReese: async (_s, o) => { ran.push(o.id); return progressed; } };
  const now = new Date('2099-01-11T00:00:00Z');
  const a = await RB.wakeDueClosings(w.db, { now, limit: 5, deps });
  assert.strictEqual(a.woken, 5); assert.ok(!ran.includes('future'), 'only what is due');
  await RB.wakeDueClosings(w.db, { now, limit: 25, deps });
  await RB.wakeDueClosings(w.db, { now, limit: 25, deps });
  assert.strictEqual(new Set(ran).size, ran.length, 'never twice on the same fingerprint');
  assert.ok(ran.includes('k1'), 'her Kat item wakes too');
  const again = await RB.wakeDueClosings(w.db, { now, limit: 25, deps });
  assert.strictEqual(again.woken, 0); assert.ok(again.unchanged >= 21);
  w.tables.objectives.find((o) => o.id === 'c0').subject_refs.checklist_hash = 'changed';
  assert.strictEqual((await RB.wakeDueClosings(w.db, { now, limit: 25, deps })).woken, 1, 'a changed item runs once more');
  // Blocked: recorded on the objective, then skipped until its records change.
  w.tables.objectives.find((o) => o.id === 'c1').subject_refs.checklist_hash = 'changed-too';
  const blockedDeps = { ...deps, runReese: async (_s, o) => { ran.push(`b:${o.id}`); return { ok: true, work: { status: 'blocked', blocker: { what: 'the title company has not reissued the voided check', why: 'void date passed', needs: 'a replacement check' } }, work_steps: [] }; } };
  const b = await RB.wakeDueClosings(w.db, { now, limit: 25, deps: blockedDeps });
  assert.strictEqual(b.blocked, 1);
  const c1 = w.tables.objectives.find((o) => o.id === 'c1');
  assert.strictEqual(c1.status, 'waiting_third_party'); assert.ok(/reissued/.test(c1.subject_refs.blocker.what));
  assert.ok(w.tables.objective_events.some((e) => e.objective_id === 'c1' && e.kind === 'status_change' && /Blocked/.test(e.summary)));
  await RB.wakeDueClosings(w.db, { now, limit: 25, deps: blockedDeps });
  assert.strictEqual(ran.filter((x) => x === 'b:c1').length, 1, 'a blocked item is not retried');
  const sched = fs.readFileSync(path.join(__dirname, '..', 'lib', 'scheduler.js'), 'utf8');
  const block = sched.slice(sched.indexOf("name: 'reese_closing_due_wake'"), sched.indexOf("name: 'reese_closing_due_wake'") + 400).split('});')[0];
  assert.ok(!/lease:\s*false/.test(block), 'the job keeps the default single-runner lease');
  assert.ok(/targetHours: \[8, 9, 10, 11, 12, 13, 14, 15, 16, 17\]/.test(block) && /businessDaysOnly: true/.test(block), 'every business hour, 8 AM to 5 PM');
  assert.ok(!/minIntervalMin/.test(block), 'time-based, not a polling interval');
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
