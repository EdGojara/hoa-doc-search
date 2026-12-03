#!/usr/bin/env node
// Reese starts her own backlog and stale-check work; Amanda's release pass; the buttons (Ed 2026-12-02,
// lib/team/reese_backlog). Synthetic data only. No network: the engine, gates and model are stubbed.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const tests = [];
const check = (name, fn) => tests.push([name, fn]);
const RB = require('../lib/team/reese_backlog');
const HR = require('../lib/team/held_replies');

const C = '00000000-0000-4000-8000-0000000000c1';
const P1 = '00000000-0000-4000-8000-0000000000a1';
const P2 = '00000000-0000-4000-8000-0000000000a2';
const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function fakeDb(tables, { lease = true } = {}) {
  const rpcs = [];
  let seq = 1000;
  const like = (v, pat) => new RegExp('^' + String(pat).split('%').map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 's').test(String(v == null ? '' : v));
  const get = (r, k) => k.split('->').map((p) => p.replace(/^>/, '')).reduce((o, p) => (o == null ? undefined : o[p]), r);
  const from = (table) => {
    const st = { f: [], op: 'select', row: null, patch: null, lim: null };
    const ok = (r) => st.f.every(([k, op, v]) => { const x = get(r, k); if (op === 'eq') return String(x) === String(v); if (op === 'is') return x == null; if (op === 'in') return v.includes(x); if (op === 'like') return like(x, v); if (op === 'lte') return x != null && String(x) <= String(v); return true; });
    const exec = (one) => {
      const t = (tables[table] = tables[table] || []);
      if (st.op === 'insert') { const rows = (Array.isArray(st.row) ? st.row : [st.row]).map((r) => ({ id: r.id || uid(++seq), created_at: new Date(Date.now() + seq).toISOString(), ...r }));
        for (const row of rows) { if (table === 'audit_events' && row.idempotency_key && t.some((x) => x.idempotency_key === row.idempotency_key)) return { data: null, error: { code: '23505', message: 'dup' } }; t.push(row); }
        return { data: one ? rows[0] : rows, error: null }; }
      if (st.op === 'update') { const hit = t.filter(ok); hit.forEach((r) => Object.assign(r, JSON.parse(JSON.stringify(st.patch)))); return { data: one ? hit[0] || null : hit, error: null }; }
      let rows = t.filter(ok); if (st.lim != null) rows = rows.slice(0, st.lim); return { data: one ? rows[0] || null : rows, error: null };
    };
    const q = { select() { return q; }, order() { return q; }, limit(n) { st.lim = n; return q; }, contains() { return q; },
      eq(k, v) { st.f.push([k, 'eq', v]); return q; }, neq() { return q; }, is(k) { st.f.push([k, 'is']); return q; }, in(k, v) { st.f.push([k, 'in', v]); return q; },
      like(k, v) { st.f.push([k, 'like', v]); return q; }, ilike(k, v) { st.f.push([k, 'like', v]); return q; }, lte(k, v) { st.f.push([k, 'lte', v]); return q; }, gte() { return q; },
      insert(row) { st.op = 'insert'; st.row = row; return q; }, update(p) { st.op = 'update'; st.patch = p; return q; },
      single() { return Promise.resolve(exec(true)); }, maybeSingle() { return Promise.resolve(exec(true)); }, then(res, rej) { return Promise.resolve(exec(false)).then(res, rej); } };
    return q;
  };
  return { from, tables, rpcs, rpc: async (name, args) => { rpcs.push([name, args]); return name === 'scheduler_try_lease' ? { data: lease, error: null } : { data: true, error: null }; } };
}

// Backlog review items (as intake opens them: held_reply:reese:<hash>, held_kind backlog) and their messages.
function backlogWorld({ n = 8, extra = {} } = {}) {
  const objectives = []; const email_messages = [];
  for (let i = 0; i < n; i++) {
    const e = uid(100 + i);
    email_messages.push({ id: e, mailbox: 'reese@bedrocktx.com', received_at: `2099-01-0${(i % 9) + 1}T1${i % 10}:00:00Z`, has_attachments: i % 2 === 0, community_id: C });
    objectives.push({ id: uid(200 + i), subject_key: `held_reply:reese:${i}`, status: 'open', priority: 'normal', community_id: C, created_at: `2099-01-0${(i % 9) + 1}`, subject_refs: { held_kind: 'backlog', email_id: e } });
  }
  return { objectives, email_messages, homeowner_check_receipts: [], audit_events: [], objective_events: [], ...extra };
}
const workStub = (tables, seen) => async (_s, { emailId, requester }) => {
  seen.push({ emailId, requester });
  const o = tables.objectives.find((x) => x.subject_refs && x.subject_refs.email_id === emailId);
  o.subject_refs.backlog_run = { status: 'done', rule: RB.NEEDS_REPLY_RULE };
  return { ok: true, email_id: emailId, draft_queue_id: null };
};

check('self-start is bounded, takes the job\'s single-runner lease, and works each backlog item once', async () => {
  const t = backlogWorld({ n: 8 });
  const db = fakeDb(t);
  const seen = [];
  const a = await RB.selfStart(db, { now: new Date('2099-02-01T15:00:00Z'), deps: { workBacklog: workStub(t, seen) } });
  assert.strictEqual(a.started, RB.SELF_START_LIMIT); assert.strictEqual(RB.SELF_START_LIMIT, 5);
  assert.deepStrictEqual(db.rpcs.map(([n, x]) => [n, x.p_job]), [['scheduler_try_lease', 'reese_closing_due_wake'], ['scheduler_release_lease', 'reese_closing_due_wake']]);
  const b = await RB.selfStart(db, { now: new Date('2099-02-01T15:00:00Z'), deps: { workBacklog: workStub(t, seen) } });
  assert.strictEqual(b.started, 3);
  const c = await RB.selfStart(db, { now: new Date('2099-02-01T15:00:00Z'), deps: { workBacklog: workStub(t, seen) } });
  assert.strictEqual(c.started, 0, 'nothing worked twice');
  assert.strictEqual(new Set(seen.map((s) => s.emailId)).size, 8);
  const held = fakeDb(backlogWorld({ n: 3 }), { lease: false });
  const d = await RB.selfStart(held, { deps: { workBacklog: async () => { throw new Error('must not run'); } } });
  assert.strictEqual(d.skipped_pass, 'another instance holds the lease');
});

check('no person or session: Reese\'s own principal, audit as reese with provenance teammate_independent', async () => {
  const t = backlogWorld({ n: 2 });
  const db = fakeDb(t);
  const seen = [];
  await RB.selfStart(db, { deps: { workBacklog: workStub(t, seen) } });
  for (const s of seen) {
    assert.strictEqual(s.requester.principal.user_id, 'ai-team:reese'); assert.strictEqual(s.requester.email, null);
    assert.deepStrictEqual(s.requester.principal.communities, [C], 'scoped to the message\'s association');
  }
  assert.strictEqual(t.audit_events.length, 2);
  for (const e of t.audit_events) assert.deepStrictEqual([e.actor_persona, e.actor_user_id, e.provenance, e.authority_class, e.action], ['reese', null, 'teammate_independent', 'closing_coordination', 'backlog.self_started']);
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'team', 'reese_backlog.js'), 'utf8');
  assert.ok(!/Authorization|Bearer|\/api\/team\/backlog|fetch\(/.test(src), 'no route, no token');
});

check('the order: stale-check closings (oldest void first), then backlog by priority, attachments, oldest first', async () => {
  const t = backlogWorld({ n: 4, extra: {
    homeowner_check_receipts: [
      { id: uid(1), community_id: C, property_id: P2, check_number: '7002', check_date: '2098-09-10', status: 'scanned', front_document_id: uid(902), extracted: { source: 'closing_packet' } },
      { id: uid(2), community_id: C, property_id: P1, check_number: '7001', check_date: '2098-08-01', status: 'matched', front_document_id: uid(901), extracted: { source: 'closing_packet' } },
      { id: uid(3), community_id: C, property_id: P1, check_number: '7003', check_date: '2099-01-20', status: 'scanned', front_document_id: uid(903), extracted: { source: 'closing_packet' } },
    ],
    library_documents: [901, 902, 903].map((n, i) => ({ id: uid(n), community_id: C, uploaded_at: '2098-08-02', extraction_notes: JSON.stringify({ kind: 'closing_packet', property_id: [P1, P2, P1][i], closing_date: '2098-08-01',
      checks: [[{ check_number: '7001', amount_cents: 90000, check_date: '2098-08-01', payee: 'Example Creek HOA', classification: 'ASSOCIATION_PAYMENT' }], [{ check_number: '7002', amount_cents: 45000, check_date: '2098-09-10', payee: 'Example Creek HOA', classification: 'ASSOCIATION_PAYMENT' }], [{ check_number: '7003', amount_cents: 30000, check_date: '2099-01-20', payee: 'Example Creek HOA', classification: 'ASSOCIATION_PAYMENT' }]][i] }) })),
    properties: [{ id: P1, street_address: '1 Example Way', community_id: C, trusted_account_number: '9900000001', communities: { name: 'Example Creek' } }, { id: P2, street_address: '2 Example Way', community_id: C, trusted_account_number: '9900000002', communities: { name: 'Example Creek' } }],
    home_sales: [],
  } });
  t.objectives[3].priority = 'high';
  const db = fakeDb(t);
  const refreshClosing = async (_s, { propertyId }) => ({ objective_id: `closing-${propertyId === P1 ? 'one' : 'two'}` });
  t.objectives.push({ id: 'closing-one', subject_key: `closing:${P1}:2098-08-01`, owner_persona: 'reese', status: 'open', subject_refs: {} }, { id: 'closing-two', subject_key: `closing:${P2}:2098-08-01`, owner_persona: 'reese', status: 'open', subject_refs: {} });
  const stale = await RB.staleCheckClosings(db, { now: new Date('2099-01-25T12:00:00Z'), deps: { refreshClosing } });
  assert.deepStrictEqual(stale.map((s) => [s.objective_id, s.void_on]), [['closing-one', '2098-10-30'], ['closing-two', '2098-12-09']], 'only checks past void, oldest void first, resolved by lot identity');
  assert.ok(stale.every((s) => s.lot && s.lot.account_number && s.lot.community_id && s.lot.property_id));
  const backlog = await RB.backlogCandidates(db);
  assert.strictEqual(backlog[0].email_id, t.objectives[3].subject_refs.email_id, 'a high-priority item comes first');
  assert.ok(backlog.slice(1).every((b, i, arr) => i === 0 || b.rank[1] >= arr[i - 1].rank[1]), 'attachments before none');
  const order = RB.selfStartOrder(stale, backlog, 5);
  assert.deepStrictEqual(order.map((o) => o.kind), ['backlog', 'stale_check', 'stale_check', 'backlog', 'backlog'], 'the high-priority assignment first, then stale checks, then the rest');
  assert.strictEqual(order[0].email_id, t.objectives[3].subject_refs.email_id);
  assert.ok(t.audit_events.some((e) => e.action === 'closing.check_status_verified' && e.actor_persona === 'reese'), 'each check\'s rung is recorded');
  // 12/3 (8022): a backlog item the send gate re-recorded as 'held' is still hers and is re-grounded under a new rule;
  // a plain held reply (no backlog run) is not.
  const t2 = { objectives: [
    { id: 'bk-held', subject_key: 'held_reply:reese:aa', status: 'open', created_at: '1', subject_refs: { kind: 'held_reply', held_kind: 'held', email_id: uid(951), backlog_run: { status: 'done', decision: 'outstanding', draft_rule: 'g3', draft_queue_id: uid(952) } } },
    { id: 'plain-held', subject_key: 'held_reply:reese:bb', status: 'open', created_at: '2', subject_refs: { kind: 'held_reply', held_kind: 'held', email_id: uid(953) } }],
    email_messages: [{ id: uid(951), received_at: '2099-01-01' }, { id: uid(953), received_at: '2099-01-02' }] };
  const again = await RB.backlogCandidates(fakeDb(t2));
  assert.deepStrictEqual(again.map((b) => b.objective_id), ['bk-held']);
});

check('a stale-check closing is reviewed once per void date', async () => {
  const t = { objectives: [{ id: 'closing-one', status: 'open', owner_persona: 'reese', community_id: C, subject_key: `closing:${P1}:2098-08-01`, subject_refs: {}, next_action: 'x' }], audit_events: [], homeowner_check_receipts: [], objective_events: [] };
  const db = fakeDb(t);
  const ran = [];
  const c = { kind: 'stale_check', objective_id: 'closing-one', void_on: '2098-10-30', check_number: '7001', receipt_id: uid(2), community_id: C, lot: { lot_identity: '1 Example Way, Example Creek, property_id x, account 9900000001' } };
  const deps = { runReese: async (_s, o) => { ran.push(o.id); return { ok: true }; } };
  // Through selfStart, from the data: run twice, Reese runs once.
  await RB.selfStart(db, { deps: { ...deps, refreshClosing: async () => ({ objective_id: 'closing-one' }) }, leased: true });
  assert.strictEqual(ran.length, 0, 'no receipts in this world');
  t.homeowner_check_receipts.push({ id: uid(2), community_id: C, property_id: P1, check_number: '7001', check_date: '2098-08-01', status: 'scanned', front_document_id: uid(901), extracted: { source: 'closing_packet' } });
  t.library_documents = [{ id: uid(901), community_id: C, extraction_notes: JSON.stringify({ kind: 'closing_packet', property_id: P1, closing_date: '2098-08-01', checks: [{ check_number: '7001', amount_cents: 90000, check_date: '2098-08-01', payee: 'Example Creek HOA', classification: 'ASSOCIATION_PAYMENT' }] }) }];
  t.properties = [{ id: P1, street_address: '1 Example Way', community_id: C, trusted_account_number: '9900000001', communities: { name: 'Example Creek' } }];
  t.home_sales = [];
  await RB.selfStart(db, { now: new Date('2099-01-25T12:00:00Z'), deps: { ...deps, refreshClosing: async () => ({ objective_id: 'closing-one' }) }, leased: true });
  await RB.selfStart(db, { now: new Date('2099-01-25T12:00:00Z'), deps: { ...deps, refreshClosing: async () => ({ objective_id: 'closing-one' }) }, leased: true });
  assert.deepStrictEqual(ran, ['closing-one']);
  assert.ok(t.audit_events.some((e) => e.action === 'closing.stale_check_review_started' && e.actor_persona === 'reese' && e.provenance === 'teammate_independent'));
});

check('a new backlog review item fires the on-demand hook once; an existing item does not', async () => {
  const db = fakeDb({ objectives: [], objective_events: [] });
  const fired = [];
  HR.onBacklogCreated((x) => { fired.push(x.persona); });
  const email = { id: uid(500), internet_message_id: '<m-500@example.test>', mailbox: 'reese@bedrocktx.com', subject: 'x', community_id: C };
  await HR.recordHeld(db, { email, persona: 'reese', kind: 'backlog', reasons: ['before connect'] });
  await HR.recordHeld(db, { email, persona: 'reese', kind: 'backlog', reasons: ['before connect'] });
  await HR.recordHeld(db, { email: { ...email, id: uid(501), internet_message_id: '<m-501@example.test>' }, persona: 'reese', kind: 'held', reasons: ['x'] });
  await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r));
  assert.deepStrictEqual(fired, ['reese']);
  const sched = fs.readFileSync(path.join(__dirname, '..', 'lib', 'scheduler.js'), 'utf8');
  assert.ok(/jobs\.some\(\(j\) => j\.name === 'reese_closing_due_wake'\)[\s\S]{0,300}selfStartOnIntake/.test(sched), 'the hook exists only when the job is enabled');
});

// ---- Amanda's release pass ----------------------------------------------------------------------------------------------
check('Amanda\'s pass releases staff replies Reese reviewed (current text); title-company replies stay for a person', async () => {
  const body = 'Hi Sam, the resale certificate is on file now.';
  const sha = RB.bodySha(body);
  const t = { outbound_email_drafts: [
    { id: uid(601), status: 'draft', persona: 'reese', body_text: body, to_email: 'staffer@bedrocktx.com', inbound_email_id: uid(701), created_at: '1', policy: { backlog: { held: true } } },
    { id: uid(602), status: 'draft', persona: 'reese', body_text: body, to_email: 'staffer@bedrocktx.com', inbound_email_id: uid(702), created_at: '2', policy: { backlog: { held: true } } },
    { id: uid(603), status: 'draft', persona: 'reese', body_text: body, to_email: 'closer@exampletitle.test', inbound_email_id: uid(703), created_at: '3', policy: { backlog: { held: true, external: true } } },
  ], audit_events: [
    { id: 'rv1', entity_type: 'outbound_email_drafts', entity_id: uid(601), action: 'backlog_reply.reviewed', actor_persona: 'reese', new_value: { body_sha256: sha }, created_at: '1' },
    { id: 'rv3', entity_type: 'outbound_email_drafts', entity_id: uid(603), action: 'backlog_reply.reviewed', actor_persona: 'reese', new_value: { body_sha256: sha }, created_at: '1' },
  ], email_messages: [] };
  const db = fakeDb(t);
  const called = [];
  const r = await RB.amandaReleasePass(db, { deps: { verifyAndRelease: async (_s, { draftId, deps }) => { called.push([draftId, deps.releasedBy]); return draftId === uid(603) ? { ok: false, error: 'person_required' } : { ok: true, sent: true }; } } });
  assert.deepStrictEqual(called.map((c) => c[0]), [uid(601), uid(603)], 'the draft without Reese\'s review is not touched');
  assert.ok(/amanda/.test(called[0][1]), 'released by Amanda, recorded');
  assert.deepStrictEqual([r.released, r.waiting_review, r.person], [1, 1, 1]);
  assert.strictEqual(r.review_requested, 1, 'Amanda asks Reese once for the review that is missing');
  // Through the real path: without Reese's review the release refuses; a title-company draft stays held even verified.
  assert.strictEqual((await RB.verifyAndRelease(db, { draftId: uid(602) })).error, 'reese_review_required');
  t.outbound_email_drafts.find((d) => d.id === uid(601)).status = 'sent';
  t.audit_events.push({ id: 'v3', entity_type: 'outbound_email_drafts', entity_id: uid(603), action: 'backlog_reply.verified', actor_persona: 'amanda', new_value: { body_sha256: sha, reese_review_audit_id: 'rv3' }, created_at: '2' });
  let sends = 0;
  const gate = { handleInternal: async () => { sends++; return { action: 'sent' }; }, handleExternal: async () => { sends++; return { action: 'sent' }; } };
  assert.strictEqual((await RB.releaseBacklogReply(db, { draftId: uid(603), deps: { internalReplies: gate } })).error, 'person_required');
  assert.strictEqual(sends, 0);
  const again = await RB.amandaReleasePass(db, { deps: { verifyAndRelease: async (_s, { draftId }) => { called.push([`again:${draftId}`]); return { ok: false, error: 'person_required' }; } } });
  assert.ok(!called.some((c) => c[0] === `again:${uid(603)}`), 'a verified outside reply is left for a person, not retried'); assert.strictEqual(again.person, 1);
  const sched = fs.readFileSync(path.join(__dirname, '..', 'lib', 'scheduler.js'), 'utf8');
  assert.ok(/amandaReleasePass\(supabase\)/.test(sched) && /reeseMonitor\(supabase, \{ send \}\)/.test(sched), 'in Amanda\'s oversight sweep');
});

check('Amanda follows up ONCE on a held draft with no review of its text: Reese reviews it, then it is verified and released', async () => {
  const body = 'Hi Sam, the resale certificate is on file now.';
  const sha = RB.bodySha(body);
  const t = { outbound_email_drafts: [{ id: uid(611), status: 'draft', persona: 'reese', body_text: body, to_email: 'staffer@bedrocktx.com', inbound_email_id: uid(711), created_at: '1', policy: { backlog: { held: true } } }],
    audit_events: [], email_messages: [{ id: uid(711), mailbox: 'reese@bedrocktx.com', direction: 'inbound' }] };
  const db = fakeDb(t);
  let reviews = 0; const released = [];
  const deps = { selfReview: async (_s, { email, draftId }) => { reviews++; assert.strictEqual(email.id, uid(711)); t.audit_events.push({ id: 'rv-n', entity_type: 'outbound_email_drafts', entity_id: draftId, action: 'backlog_reply.reviewed', actor_persona: 'reese', new_value: { body_sha256: sha }, created_at: '5' }); return { ok: true, reviewed: true }; },
    verifyAndRelease: async (_s, { draftId }) => { released.push(draftId); return { ok: true, sent: true }; } };
  const r = await RB.amandaReleasePass(db, { deps });
  assert.deepStrictEqual([reviews, released, r.released, r.review_requested], [1, [uid(611)], 1, 1]);
  // A review that is not recorded is asked for once per text, never in a loop.
  const t2 = { outbound_email_drafts: [{ id: uid(612), status: 'draft', persona: 'reese', body_text: body, to_email: 'staffer@bedrocktx.com', inbound_email_id: uid(712), created_at: '1', policy: { backlog: { held: true } } }], audit_events: [], email_messages: [{ id: uid(712), mailbox: 'reese@bedrocktx.com', direction: 'inbound' }] };
  const db2 = fakeDb(t2); let asked = 0;
  const deps2 = { selfReview: async () => { asked++; return { ok: true, reviewed: false, answer: 'not appropriate yet' }; }, verifyAndRelease: async () => { throw new Error('never'); } };
  await RB.amandaReleasePass(db2, { deps: deps2 }); const again = await RB.amandaReleasePass(db2, { deps: deps2 });
  assert.deepStrictEqual([asked, again.waiting_review], [1, 1]);
});

check('12/3 (8022): a draft the send gate held is released again only when the lot\'s records changed since the hold', async () => {
  const body = 'Hi Sam, the resale certificate is on file now.';
  const sha = RB.bodySha(body);
  const d = { id: uid(621), status: 'draft', persona: 'reese', body_text: body, to_email: 'staffer@bedrocktx.com', inbound_email_id: uid(721), created_at: '1', policy: { backlog: { held: true } } };
  const t = { outbound_email_drafts: [d], audit_events: [
    { id: 'rv', entity_type: 'outbound_email_drafts', entity_id: d.id, action: 'backlog_reply.reviewed', actor_persona: 'reese', new_value: { body_sha256: sha }, created_at: '1' },
    { id: 'vf', entity_type: 'outbound_email_drafts', entity_id: d.id, action: 'backlog_reply.verified', actor_persona: 'amanda', new_value: { body_sha256: sha, reese_review_audit_id: 'rv' }, created_at: '2' }],
  email_messages: [{ id: uid(721), mailbox: 'reese@bedrocktx.com', direction: 'inbound', sender_email: 'staffer@bedrocktx.com', extracted: {} }] };
  const db = fakeDb(t);
  const now = await RB.releaseEvidence(db, d, t.email_messages[0], {});
  t.email_messages[0].extracted.backlog_release_attempt = { draft_queue_id: d.id, body_sha256: sha, evidence_sha256: now.sha, gate: 'review' };
  const tried = [];
  const deps = { verifyAndRelease: async (_s, { draftId }) => { tried.push(draftId); return { ok: true, sent: true }; } };
  const same = await RB.amandaReleasePass(db, { deps });
  assert.deepStrictEqual([tried.length, same.person], [0, 1], 'same records: a person decides, no retry');
  t.email_messages[0].extracted.backlog_release_attempt.evidence_sha256 = 'before-the-hand-off';
  const changed = await RB.amandaReleasePass(db, { deps });
  assert.deepStrictEqual([tried, changed.released], [[d.id], 1], 'the records changed (the check went to Kat): released again through both checks');
});

check('Amanda monitors outcomes per item (not job runs) and raises each condition to Ed once', async () => {
  const now = new Date('2099-01-12T15:00:00Z');
  const t = { objectives: [
    { id: 'o-untouched', subject_key: `closing:${P1}:2098-08-01`, owner_persona: 'reese', status: 'open', title: 'Closing: 1 Example Way', community_id: C, next_action: 'file the certificate', next_action_due: '2099-01-11T23:00:00Z', subject_refs: {} },
    { id: 'o-progressed', subject_key: `closing:${P2}:2098-08-01`, owner_persona: 'reese', status: 'open', title: 'Closing: 2 Example Way', community_id: C, next_action_due: '2099-01-11T23:00:00Z', subject_refs: { progress: { at: '2099-01-12T01:00:00Z', what: 'document filed' } } },
    { id: 'o-blocked', subject_key: `closing:${P2}:2098-09-01`, owner_persona: 'reese', status: 'waiting_third_party', title: 'Closing: 2 Example Way (B)', community_id: C, next_action_due: '2099-01-11T23:00:00Z', subject_refs: { blocker: { what: 'replacement check', needs: 'title company', at: '2099-01-11' } } },
    { id: 'o-backlog', subject_key: 'held_reply:reese:abc', owner_persona: 'reese', status: 'open', title: 'Reese: backlog to review', community_id: C, next_action_due: '2099-01-11T23:00:00Z', subject_refs: { held_kind: 'backlog', email_id: uid(9) } },
  ], objective_events: [], cron_runs: [] };
  const db = fakeDb(t);
  const sent = [];
  const send = async (m) => { sent.push(m); return { ok: true }; };
  const opened = new Map();
  const attachOrOpen = async (_s, a) => { const created = !opened.has(a.subjectKey); if (created) opened.set(a.subjectKey, `m${opened.size + 1}`); if (created) t.objectives.push({ id: opened.get(a.subjectKey), subject_key: a.subjectKey, owner_persona: a.ownerPersona, status: 'open' }); return { obj: { id: opened.get(a.subjectKey), created } }; };
  const a = await RB.reeseMonitor(db, { now, send, deps: { attachOrOpen } });
  const conds = a.conditions.map((c) => `${c.cond}:${c.objective_id}`).sort();
  assert.deepStrictEqual(conds, ['backlog_untouched:o-backlog', 'blocked:o-blocked', 'overdue_untouched:o-untouched'], 'progress since due is an outcome; job runs are not');
  assert.strictEqual(sent.length, 1); assert.ok(/3 closing item/.test(sent[0].subject));
  const b = await RB.reeseMonitor(db, { now, send, deps: { attachOrOpen } });
  assert.strictEqual(sent.length, 1, 'each condition once'); assert.strictEqual(b.escalated, 0);
  assert.ok(t.objective_events.some((e) => e.actor === 'amanda' && e.kind === 'escalated'));
});

// ---- the buttons ------------------------------------------------------------------------------------------------------------
check('the buttons call the existing routes with the signed-in person\'s own session', () => {
  const ob = fs.readFileSync(path.join(__dirname, '..', 'public', 'objectives.html'), 'utf8');
  const dq = fs.readFileSync(path.join(__dirname, '..', 'public', 'draft-queue.html'), 'utf8');
  for (const [name, html] of [['objectives', ob], ['draft-queue', dq]]) {
    assert.ok(/af\('\/api\/team\/backlog\/work'/.test(html), `${name}: Work this item`);
    assert.ok(/af\('\/api\/team\/backlog\/drafts\/'\+encodeURIComponent\([^)]+\)\+'\/verify-release'/.test(html), `${name}: Verify and release`);
    assert.ok(/supa\.auth\.getSession\(\)/.test(html) && /h\.Authorization='Bearer '\+s\.access_token/.test(html), `${name}: the person's own session`);
  }
  // Each page's inline scripts parse (check_inline_scripts runs the full set in npm test).
  for (const html of [ob, dq]) for (const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) new Function(m[1]);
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
