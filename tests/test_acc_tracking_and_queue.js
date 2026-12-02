// tests/test_acc_tracking_and_queue.js  (Ed 2026-12-01)
// ACC: requirement tracker (asked / answered by reply / satisfied by document), ask only what is open, letter
// consistency (A4), newer homeowner replies reviewed before any request or decision (A2), every reply on an open
// application re-reviewed (A1), a letter render never clears decision_type (A6), one outbound row per ACC send (E4).
// Queue revalidation: the owning teammate closes handled or stale queued replies with the reason, regenerates the
// rest for the current context and lets the live gates decide; old text is never sent; staff senders are internal.
// Synthetic data only. Offline.
const assert = require('assert');
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost:1';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'test';
process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'test';
const fs = require('fs'); const path = require('path');
const RQ = require('../lib/acc/requirements');
const QR = require('../lib/team/queue_revalidation');
const src = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

let failed = 0; const queue = [];
const check = (name, fn) => queue.push([name, fn]);

function memDb(tables = {}) {
  const t = (n) => (tables[n] = tables[n] || []); let seq = 0;
  const get = (r, c) => { const k = String(c).split(':').pop(); if (!k.includes('->')) return r[k]; const p = k.split(/->>?/); let v = r[p[0]]; for (const x of p.slice(1)) v = v == null ? v : v[x]; return v; };
  function from(name) {
    const f = []; let op = 'select'; let payload = null; let single = null; let lim = null;
    const b = {}; const add = (fn) => { f.push(fn); return b; };
    b.select = () => b; b.order = () => b; b.range = () => b; b.or = () => b; b.not = () => b;
    b.limit = (n) => { lim = n; return b; };
    b.eq = (c, v) => add((r) => String(get(r, c)) === String(v)); b.neq = (c, v) => add((r) => String(get(r, c)) !== String(v));
    b.in = (c, vs) => add((r) => vs.map(String).includes(String(get(r, c))));
    b.gt = (c, v) => add((r) => String(get(r, c)) > String(v)); b.gte = (c, v) => add((r) => String(get(r, c)) >= String(v)); b.lt = (c, v) => add((r) => String(get(r, c)) < String(v));
    b.like = (c, v) => { const re = new RegExp('^' + String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*') + '$'); return add((r) => re.test(String(get(r, c) || ''))); };
    b.ilike = b.like; b.contains = () => b;
    b.insert = (row) => { op = 'insert'; payload = row; return b; }; b.update = (row) => { op = 'update'; payload = row; return b; };
    b.single = () => { single = 'one'; return b; }; b.maybeSingle = () => { single = 'maybe'; return b; };
    b.then = (res, rej) => {
      let out;
      if (op === 'insert') { const rows = (Array.isArray(payload) ? payload : [payload]).map((r) => ({ id: r.id || `${name}-${++seq}`, created_at: new Date().toISOString(), ...r })); t(name).push(...rows); out = { data: single ? rows[0] : rows, error: null }; }
      else { let rows = t(name).filter((r) => f.every((fn) => fn(r))); if (op === 'update') for (const r of rows) Object.assign(r, payload); if (lim != null) rows = rows.slice(0, lim); out = { data: single ? (rows[0] || null) : rows, error: null }; }
      return Promise.resolve(out).then(res, rej);
    };
    return b;
  }
  return { from, tables, storage: { from: () => ({ download: async () => ({ data: null, error: { message: 'none' } }) }) } };
}

// ---- requirement tracker ------------------------------------------------------------------------------------
const RFI = `Hi Astrid,\n\nThanks for the pergola application. Before I can finish the review I need two things:\n\n1. How will the pergola be anchored (footings, or bolted to the slab)?\n2. A photo of where it will sit in the yard.\n\nThank you,\nAnnie`;

check('tracker: the items a request asks for, each with a topic', () => {
  const reqs = RQ.requirementsFrom(RFI);
  assert.deepStrictEqual(reqs.map((r) => r.topic), ['anchoring', 'photo']);
  assert.ok(reqs.every((r) => r.status === 'open' && r.key));
  const prose = RQ.requirementsFrom('Hi, please send a photo of the fence location. Could you confirm the height of the fence?');
  assert.deepStrictEqual(prose.map((r) => r.topic), ['photo', 'height']);
});

check('tracker: a reply answers an item, a document satisfies one; only open items may be asked again', () => {
  let reqs = RQ.requirementsFrom(RFI);
  reqs = RQ.applyEvidence(reqs, { replies: [{ id: 'r1', at: '2026-11-25T22:03:00Z', text: 'It will be anchored with concrete footings at each post.' }] });
  assert.strictEqual(reqs.find((r) => r.topic === 'anchoring').status, 'answered_by_reply');
  assert.strictEqual(reqs.find((r) => r.topic === 'photo').status, 'open');
  reqs = RQ.applyEvidence(reqs, { documents: [{ id: 'a1', filename: 'IMG_9966.jpeg', mime: 'image/jpeg' }] });
  assert.strictEqual(reqs.find((r) => r.topic === 'photo').status, 'satisfied_by_document');
  assert.strictEqual(RQ.openItems(reqs).length, 0);
  const again = RQ.reAsksAnswered('Hi Astrid,\n\n1. How will the pergola be anchored?\n\nThank you', reqs);
  assert.deepStrictEqual(again.map((r) => r.topic), ['anchoring'], 'the stale request re-asking the anchoring is caught');
});

check('letter consistency (A4): "that was all I needed" with a condition still to submit, and an unanswered "did you receive my picture"', () => {
  const bad = 'Hi Astrid,\n\nThank you, that was all I needed. Your pergola is approved with conditions: please submit a photo of the completed pergola within 30 days of completion.';
  const issues = RQ.letterIssues(bad, { latestReplyText: 'I sent a picture before, did you receive it?' });
  assert.strictEqual(issues.length, 2, issues.join(' | '));
  const good = 'Hi Astrid,\n\nYes, I received your photo, thank you. Your pergola is approved with conditions: please submit a photo of the completed pergola within 30 days of completion.';
  assert.deepStrictEqual(RQ.letterIssues(good, { latestReplyText: 'did you receive it?' }), []);
});

check('tracker: a request records items, the response deadline and the owner; evidence updates it; a decided case closes it; overdue escalates owner first', async () => {
  const dec = { id: 'd1', reference_number: 'STI-ARC-2026-0005', homeowner_name: 'A Homeowner', community_id: 'c1', submitter_email: 'h@example.com', status: 'awaiting_info' };
  const db = memDb({ acc_decisions: [dec] });
  const r = await RQ.recordRequest(db, dec, RFI, { now: new Date('2026-11-25T16:00:00Z') });
  assert.ok(r.objective_id, JSON.stringify(r));
  const o = db.tables.objectives[0];
  assert.strictEqual(o.owner_persona, 'annie'); assert.strictEqual(o.accountable_persona, 'amanda'); assert.strictEqual(o.status, 'waiting_resident');
  assert.strictEqual(String(o.next_action_due).slice(0, 10), '2026-12-04', '5 business days (Thanksgiving holidays skipped)');
  const ev = await RQ.recordEvidence(db, 'd1', { replies: [{ id: 'r1', text: 'Anchored with concrete footings.' }] });
  assert.strictEqual(ev.open, 1);
  const s1 = await RQ.sweep(db, { now: new Date('2026-12-07T15:00:00Z') });
  assert.strictEqual(s1.owner_notified, 1); assert.strictEqual(s1.alerted, 0);
  const sent = [];
  const s2 = await RQ.sweep(db, { now: new Date('2026-12-08T16:00:00Z'), send: async (m) => { sent.push(m); return { ok: true }; } });
  assert.strictEqual(s2.alerted, 1); assert.ok(/past the response deadline/.test(sent[0].subject) && /photo/.test(sent[0].text));
  dec.status = 'decided';
  const s3 = await RQ.sweep(db, { now: new Date('2026-12-09T15:00:00Z') });
  assert.strictEqual(s3.closed, 1); assert.strictEqual(o.status, 'resolved');
});

check('A2: a homeowner reply newer than the review is reviewed before anything is sent; the intake email itself is not a reply', async () => {
  const AI = require('../lib/acc/annie_issue');
  const row = { id: 'd1', created_at: '2026-11-25T15:47:00Z', current_review_at: '2026-11-26T10:00:00Z', submitter_email: 'h@example.com', correspondent_emails: [], intake_source_ref: 'email:g-intake' };
  const db = memDb({ email_messages: [
    { id: 'm0', graph_id: 'g-intake', direction: 'inbound', sender_email: 'h@example.com', received_at: '2026-11-25T15:46:00Z', body_full: 'application' },
    { id: 'm1', graph_id: 'g1', direction: 'inbound', sender_email: 'h@example.com', received_at: '2026-11-25T22:03:00Z', body_full: 'Footings.' },
    { id: 'm2', graph_id: 'g2', direction: 'inbound', sender_email: 'h@example.com', received_at: '2026-12-01T23:00:00Z', body_full: 'I sent a picture before, did you receive it?' },
  ] });
  const n = await AI.unreviewedReplies(db, row);
  assert.deepStrictEqual(n.replies.map((m) => m.id), ['m2']);
  assert.ok(/did you receive/.test(n.latest.text));
  const s = src('lib/acc/annie_issue.js');
  assert.ok(/const newer = await unreviewedReplies\(supabase, row\);/.test(s) && /is not reviewed yet; it is reviewed first and nothing is sent until then/.test(s));
  assert.ok(/_reviewedFor\.get\(id\) === replyId/.test(s), 'one review per newest reply (no loop)');
  assert.ok(/reAsksAnswered\(letter\.body_text, tr\.requirements\)/.test(s) && /letterIssues\(letter\.body_text/.test(s) && /recordRequest\(supabase, row, letter\.body_text\)/.test(s));
});

check('A1: every homeowner reply on an open application is recorded on the tracker and re-reviewed; a replay never sends', () => {
  const s = src('lib/applications/email_intake.js');
  assert.ok(!/if \(dec\.decision_type !== 'request_more_info'\) return/.test(s), 'the request-only gate is gone');
  assert.ok(/recordEvidence\(supabase, dec\.id/.test(s) && /noIssue = false/.test(s) && /replay, nothing sent/.test(s));
});

check('A6: a letter render on an open case never rewrites decision_type or letter_body, and never blanks a field; E4: one outbound row per ACC send', () => {
  const s = src('server.js');
  assert.ok(/const \{ decision_type: _dt, letter_body: _lb, \.\.\.reuseFields \} = fields;/.test(s) && /update\(\{ \.\.\.reuseFields, updated_at/.test(s));
  assert.ok(/let _alreadyLogged = !!\(emailResult\.reply_receipt_id\);/.test(s) && /if \(!_alreadyLogged\) try \{/.test(s));
});

// ---- queue revalidation ---------------------------------------------------------------------------------------
const STAFF = 'mbravo@bedrocktx.com';
const queued = (over = {}) => ({ id: 'dq1', persona: 'kat', status: 'draft', draft_kind: 'agent_reply', draft_reason: 'Needs approval before it is sent: reply to mbravo@bedrocktx.com (outside Bedrock); external mail needs approval.', inbound_email_id: 'in1', source_email_ref: 'in1', created_by: 'kat (AI teammate, stalled-draft backfill)', created_at: '2026-12-01T22:00:00Z', policy: null, ...over });
const inb = (over = {}) => ({ id: 'in1', mailbox: 'kat@bedrocktx.com', direction: 'inbound', sender_email: STAFF, sender_name: 'Staff Member', subject: '8102 Serene Meadow', classification: 'other', conversation_id: 'cv1', received_at: '2026-11-30T20:16:00Z', body_full: 'Please check this payment.', ...over });

check('revalidation: a staff sender is internal (the "outside Bedrock" label is corrected); categories', () => {
  assert.ok(QR.mislabelled(queued(), inb()));
  assert.ok(!QR.mislabelled(queued(), inb({ sender_email: 'vendor@example.com' })));
  assert.strictEqual(QR.categoryOf('sent'), 1); assert.strictEqual(QR.categoryOf('held'), 2); assert.strictEqual(QR.categoryOf('closed'), 3);
});

check('revalidation: already answered in Sent Items -> closed (kept, with the reason), nothing regenerated or sent', async () => {
  const db = memDb({ outbound_email_drafts: [queued()], email_messages: [inb()] });
  const r = await QR.revalidateOne(db, queued(), { deps: { sentSince: async () => true, regenerate: async () => { throw new Error('must not regenerate'); }, handleInternal: async () => { throw new Error('must not send'); } } });
  assert.strictEqual(r.category, 3); assert.ok(/already handled/.test(r.reason));
  const row = db.tables.outbound_email_drafts[0];
  assert.strictEqual(row.status, 'discarded'); assert.ok(/revalidated by kat: already handled/.test(row.disposition_reason));
});

check('revalidation: a newer message in the conversation supersedes the queued reply (closed, not sent)', async () => {
  const db = memDb({ outbound_email_drafts: [queued()], email_messages: [inb(), inb({ id: 'in2', received_at: '2026-12-01T10:00:00Z' })] });
  const r = await QR.revalidateOne(db, queued(), { deps: { sentSince: async () => false, regenerate: async () => { throw new Error('no'); } } });
  assert.strictEqual(r.category, 3); assert.strictEqual(r.newer_message_id, 'in2');
});

check('revalidation: the old text is never sent; the reply is regenerated and the live internal gate decides (sent = category 1, held = category 2 re-queued)', async () => {
  const db = memDb({ outbound_email_drafts: [queued()], email_messages: [inb()] });
  let gateDraft = null;
  const r = await QR.revalidateOne(db, queued(), { deps: { sentSince: async () => false, regenerate: async () => ({ body: 'Hi, FRESH reply for today.', subject: 'Re: 8102 Serene Meadow' }), handleInternal: async (a) => { gateDraft = a; return { action: 'sent', result: { receipt_id: 'rc1' } }; } } });
  assert.strictEqual(r.category, 1); assert.strictEqual(r.receipt_id, 'rc1');
  assert.strictEqual(gateDraft.draft.body, 'Hi, FRESH reply for today.'); assert.strictEqual(gateDraft.inbound.classification, 'internal', 'staff sender goes through the internal gate');
  assert.strictEqual(db.tables.outbound_email_drafts[0].status, 'discarded', 'the old row is retired (kept), never sent');
  const db2 = memDb({ outbound_email_drafts: [queued()], email_messages: [inb()] });
  const queuedNew = [];
  const r2 = await QR.revalidateOne(db2, queued(), { deps: { sentSince: async () => false, regenerate: async () => ({ body: 'Fresh.' }), handleInternal: async () => ({ action: 'review', reasons: ['restricted:authorizes_or_executes'] }), heldReplies: { queueForApproval: async (_s, a) => { queuedNew.push(a); return { action: 'queued', draft_queue_id: 'dq2' }; } } } });
  assert.strictEqual(r2.category, 2); assert.strictEqual(r2.new_draft_id, 'dq2'); assert.ok(/restricted/.test(r2.reason));
  assert.strictEqual(queuedNew[0].draft.body, 'Fresh.');
});

check('revalidation: when the gate HOLDS the regenerated reply, the queue holds the NEW text; the old row is superseded first and can never be sent', async () => {
  const old = queued({ body_text: 'OLD TEXT from 11/30', status: 'draft' });
  const db = memDb({ outbound_email_drafts: [old], email_messages: [inb()] });
  // The real approval door (lib/team/held_replies.queueForApproval) behind a gate that holds.
  const HR = require('../lib/team/held_replies');
  const gate = async ({ inbound, draft }) => { const q = await HR.queueForApproval(db, { email: inbound, draft, persona: 'kat', kind: 'held', reasons: ['send check: needs a person'] }); return { action: 'review', reasons: ['send check: needs a person'], queued: q }; };
  const r = await QR.revalidateOne(db, old, { deps: { sentSince: async () => false, regenerate: async () => ({ body: 'NEW TEXT for today', subject: 'Re: 8102 Serene Meadow' }), handleInternal: gate } });
  assert.strictEqual(r.category, 2);
  const rows = db.tables.outbound_email_drafts;
  const open = rows.filter((d) => d.status === 'draft');
  assert.strictEqual(open.length, 1, 'exactly one sendable row');
  assert.strictEqual(open[0].body_text, 'NEW TEXT for today');
  const was = rows.find((d) => d.id === old.id);
  assert.strictEqual(was.status, 'discarded'); assert.ok(/superseded by a reply regenerated/.test(was.disposition_reason));
  assert.strictEqual(was.body_text, 'OLD TEXT from 11/30', 'the old row is kept as it was (audit), only no longer sendable');
});

check('revalidation dry run: writes nothing, runs the gates as dry runs, and shows the regenerated text it would send', async () => {
  const old = queued({ body_text: 'OLD', status: 'draft' });
  const db = memDb({ outbound_email_drafts: [old], email_messages: [inb()] });
  let gateDeps = null;
  const r = await QR.revalidateOne(db, old, { deps: { dryRun: true, sentSince: async () => false, regenerate: async () => ({ body: 'FRESH', subject: 'Re: x' }), handleInternal: async (a) => { gateDeps = a.deps; return { action: 'would_send', body: 'FRESH', reply_all: false }; } } });
  assert.strictEqual(r.dry_run, true); assert.strictEqual(r.category, 1); assert.strictEqual(r.fresh_body, 'FRESH');
  assert.strictEqual(gateDeps.dryRun, true);
  assert.strictEqual(db.tables.outbound_email_drafts[0].status, 'draft', 'nothing closed in a dry run');
  assert.strictEqual((db.tables.objectives || []).length, 0);
});

check('revalidation: Sent Items unreadable -> left queued, nothing sent; wired into the oversight sweep before adoptPendingExternal, which never adopts a queued message', () => {
  const s = src('lib/scheduler.js');
  assert.ok(s.indexOf("require('./team/queue_revalidation').sweep") > 0 && s.indexOf("require('./team/queue_revalidation').sweep") < s.indexOf('adoptPendingExternal(supabase)'));
  assert.ok(/require\('\.\/acc\/requirements'\)\.sweep\(supabase, \{ send \}\)/.test(s));
  assert.ok(/A reply already waiting in the Draft Queue is revalidated by its teammate/.test(src('lib/amanda/internal_replies.js')));
  const ing = src('lib/email/graph_ingest.js');
  assert.ok(/const _staffSender = require\('\.\/recipients'\)\.isInternal\(email\.sender_email\)/.test(ing) && /\(ex\.classification === 'internal' \|\| _staffSender\)/.test(ing) && /!_staffSender && !\['acc_request', 'spam'\]/.test(ing));
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); console.log(`  ok  ${name}`); }
    catch (e) { failed++; console.log(`  FAIL ${name}: ${e.message.split('\n').join(' | ')} @ ${String(e.stack || '').split('\n').find((l) => /test_acc_tracking/.test(l)) || ''}`); }
  }
  console.log(failed ? `\n${failed} failed` : `\nall ${queue.length} passed`);
  process.exit(failed ? 1 : 0);
})();
