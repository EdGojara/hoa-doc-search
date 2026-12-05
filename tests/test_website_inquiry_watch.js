// tests/test_website_inquiry_watch.js — a verified website inquiry is owned until resolved (Ed 2026-12-05): one
// objective for the assigned teammate, never for a former client or an inquiry older than seven days, closed only on
// evidence, and raised to Amanda when unanswered past a business day. Fakes only; nothing is sent. Synthetic data.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const W = require('../lib/team/website_inquiry_watch');

let pass = 0; let fail = 0;
const check = async (name, fn) => { try { await fn(); pass++; console.log('  ✓ ' + name); } catch (e) { fail++; console.log('  ✗ ' + name + '\n      ' + e.message); } };

const NOW = new Date('2026-12-07T15:00:00Z');
const inquiry = (over = {}, wi = {}) => ({
  id: '11111111-1111-4111-8111-111111111111', received_at: '2026-12-04T16:00:00Z', persona: 'claire', community_id: '22222222-2222-4222-8222-222222222222',
  extracted: { website_inquiry: { claimed: true, verified: true, purpose: 'homeowner', owner: 'claire', intent: 'homeowner_inquiry', name: 'Pat Example', email: 'pat@example.test', community: 'Sample Estates', ...wi } },
  ...over,
});

// A tiny in-memory stand-in for the objectives / email_messages tables.
function fakeDb(state) {
  const q = (table) => {
    const f = []; let patch = null; let sel = false;
    const rows = () => (state[table] || []).filter((r) => f.every((fn) => fn(r)));
    const b = {
      select() { sel = true; return b; },
      eq(c, v) { f.push((r) => r[c] === v); return b; }, in(c, v) { f.push((r) => v.includes(r[c])); return b; },
      like(c, v) { const p = v.replace('%', ''); f.push((r) => String(r[c] || '').startsWith(p)); return b; },
      ilike(c, v) { f.push((r) => String(r[c] || '').toLowerCase().includes(String(v).replace(/%/g, '').toLowerCase())); return b; },
      gte(c, v) { f.push((r) => String(r[c] || '') >= String(v)); return b; }, not() { return b; }, order() { return b; },
      contains(c, v) { const want = JSON.parse(v); f.push((r) => want.every((x) => (r[c] || []).includes(x))); return b; },
      update(p) { patch = p; return b; },
      limit(n) { return Promise.resolve({ data: rows().slice(0, n), error: null }); },
      single() { return Promise.resolve({ data: rows()[0] || null, error: null }); },
      then(res, rej) { if (patch) { for (const r of rows()) Object.assign(r, patch); } return Promise.resolve({ data: sel ? rows() : null, error: null }).then(res, rej); },
    };
    return b;
  };
  return { from: q };
}
const allowed = { canDo: async () => ({ allowed: true }), isEnded: () => false };
const opened = [];
const request = { attachOrOpen: async (sb, a) => { opened.push(a); return { obj: { id: 'obj-1', created: true } }; } };
const businessDays = { addBusinessDays: (iso, n) => new Date(new Date(iso).getTime() + n * 864e5).toISOString() };

(async () => {
  console.log('\nwebsite inquiry watch');
  await check('eligible: a verified inquiry inside seven days', () => assert.deepStrictEqual(W.eligible(inquiry(), { now: NOW }), { ok: true, reason: null }));
  await check('never: unverified, internal or test, a solicitation, older than seven days, answered, closed with a reason', () => {
    assert.strictEqual(W.eligible(inquiry({}, { verified: false }), { now: NOW }).reason, 'unverified');
    assert.strictEqual(W.eligible(inquiry({}, { email: 'someone@bedrocktx.com' }), { now: NOW }).reason, 'internal_or_test');
    assert.strictEqual(W.eligible(inquiry({}, { name: 'TEST - launch check' }), { now: NOW }).reason, 'internal_or_test');
    assert.strictEqual(W.eligible(inquiry({}, { intent: 'vendor_solicitation' }), { now: NOW }).reason, 'vendor_solicitation');
    assert.strictEqual(W.eligible(inquiry({ received_at: '2026-11-29T15:00:00Z' }), { now: NOW }).reason, 'older_than_seven_days');
    const ans = inquiry(); ans.extracted.response = { kind: 'receipt', receipt_id: 'r1' };
    assert.strictEqual(W.eligible(ans, { now: NOW }).reason, 'answered');
    const nr = inquiry(); nr.extracted.no_response = { reason: 'older_than_seven_days' };
    assert.strictEqual(W.eligible(nr, { now: NOW }).reason, 'closed_with_reason');
  });
  await check('opens ONE objective for the assigned teammate, accountable Amanda, keyed on the email, due in a business day', async () => {
    opened.length = 0;
    const db = fakeDb({ objectives: [] });
    const updates = []; const sb = { from: (t) => { const b = db.from(t); const u = b.update; b.update = (p) => { updates.push([t, p]); return u(p); }; return b; } };
    const r = await W.openFor(sb, inquiry(), { now: NOW, deps: { lifecycle: allowed, request, businessDays } });
    assert.strictEqual(r.opened, true);
    const a = opened[0];
    assert.strictEqual(a.subjectKey, 'website_inquiry:11111111-1111-4111-8111-111111111111');
    assert.strictEqual(a.ownerPersona, 'claire'); assert.strictEqual(a.accountablePersona, 'amanda'); assert.strictEqual(a.domain, 'communications');
    assert.match(a.nextAction, /ask Ed, Martha or the right person/); assert.match(a.nextAction, /stay responsible until it is resolved/);
    assert.ok(!JSON.stringify(a.refs).includes('pat@example.test'), 'the objective refs carry no submitter address');
    assert.ok(updates.some(([t, p]) => t === 'objectives' && p.next_action_due), 'a due date is set');
  });
  await check('a prospect goes to Maggie (the row owner wins over the general catch-all)', async () => {
    opened.length = 0;
    await W.openFor(fakeDb({}), inquiry({ persona: 'maggie' }, { purpose: 'prospective', owner: 'maggie', intent: 'prospective_management_client' }), { now: NOW, deps: { lifecycle: allowed, request, businessDays } });
    assert.strictEqual(opened[0].ownerPersona, 'maggie');
    opened.length = 0;
    await W.openFor(fakeDb({}), inquiry({ persona: 'general' }), { now: NOW, deps: { lifecycle: allowed, request, businessDays } });
    assert.strictEqual(opened[0].ownerPersona, 'claire');
  });
  await check('a former client gets no objective (lifecycle is the one source), resolved or only typed on the form', async () => {
    opened.length = 0;
    const ended = { canDo: async (svc) => (assert.strictEqual(svc, 'correspondence'), { allowed: false, reason: 'Bedrock no longer manages X' }), isEnded: () => true };
    const r = await W.openFor(fakeDb({}), inquiry(), { now: NOW, deps: { lifecycle: ended, request, businessDays } });
    assert.strictEqual(r.reason, 'former_client'); assert.strictEqual(opened.length, 0);
    const typed = await W.openFor(fakeDb({ communities: [{ id: 'c9', name: 'Former Woods', management_status: 'terminated' }] }), inquiry({ community_id: null }, { community: 'Former Woods' }),
      { now: NOW, deps: { lifecycle: { canDo: async () => ({ allowed: true }), isEnded: (c) => c.management_status === 'terminated' }, request, businessDays } });
    assert.strictEqual(typed.reason, 'former_client'); assert.strictEqual(opened.length, 0);
  });
  await check('a response is recorded only with evidence; no-response needs a reason and never marks it answered', async () => {
    const state = { email_messages: [{ ...inquiry(), triage_status: 'needs_review' }], objectives: [] };
    await assert.rejects(() => W.recordResponse(fakeDb(state), inquiry().id, { kind: 'outbound_email' }), /only with evidence/);
    await assert.rejects(() => W.recordNoResponse(fakeDb(state), inquiry().id, { reason: '' }), /reason is required/);
    const r = await W.recordNoResponse(fakeDb(state), inquiry().id, { reason: 'older_than_seven_days' });
    assert.strictEqual(r.recorded, true);
    assert.strictEqual(state.email_messages[0].triage_status, 'dismissed');
    assert.strictEqual(state.email_messages[0].extracted.no_response.answered, false);
    assert.ok(!state.email_messages[0].extracted.response);
  });
  await check('unanswered past one business day is raised to Amanda with owner, age and the ask-Ed-or-Martha step; past seven days says do not reply', () => {
    const o = { id: 'o1', owner_persona: 'claire', created_at: '2026-12-04T16:00:00Z' };
    const c = W.conditionOf(o, { now: NOW.toISOString(), oneBusinessDayAgo: '2026-12-04T15:00:00Z', receivedAt: '2026-12-04T14:00:00Z' });
    assert.strictEqual(c.cond, 'unanswered_inquiry'); assert.match(c.detail, /Claire/); assert.match(c.detail, /ask Ed, Martha/);
    assert.strictEqual(W.conditionOf(o, { now: NOW.toISOString(), oneBusinessDayAgo: '2026-12-04T15:00:00Z', receivedAt: '2026-12-05T14:00:00Z' }), null, 'not yet a business day old');
    const s = W.conditionOf(o, { now: NOW.toISOString(), oneBusinessDayAgo: '2026-12-04T15:00:00Z', receivedAt: '2026-11-25T14:00:00Z' });
    assert.match(s.detail, /do not reply now/);
  });
  await check('wired: ingest opens it, the Communications send records the reply, Amanda\'s oversight sweep reconciles; nothing sends', () => {
    const ing = fs.readFileSync(path.join(__dirname, '..', 'lib', 'email', 'graph_ingest.js'), 'utf8');
    assert.ok(/website_inquiry_watch'\)\.openFor\(/.test(ing));
    const tri = fs.readFileSync(path.join(__dirname, '..', 'api', 'email_triage.js'), 'utf8');
    assert.ok(/website_inquiry_watch'\)\.recordResponse\(/.test(tri));
    const ov = fs.readFileSync(path.join(__dirname, '..', 'lib', 'team', 'oversight.js'), 'utf8');
    assert.ok(/website_inquiry_watch'\)\)\.reconcile\(/.test(ov));
    const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'team', 'website_inquiry_watch.js'), 'utf8');
    assert.ok(!/sendAs|sendDirect|sendReplyAs|setInterval/.test(src.replace(/\/\/.*$/gm, '')), 'the watch never sends and never polls');
    assert.ok(/website_inquiry_watch'\)\.onInbound\(/.test(ing), 'a staff answer is linked on ingest');
  });
  console.log(`\nwebsite_inquiry_watch: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
