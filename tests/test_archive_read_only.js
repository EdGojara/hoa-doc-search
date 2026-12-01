// tests/test_archive_read_only.js  (Ed 2026-12-01)
// The company archive mailboxes are READ-ONLY to trustEd. Proves, with Graph, the
// database and the model all stubbed (no network, no production):
//   - the confidentiality screen runs BEFORE content reaches anything: the reader's
//     callers, search, the project-decision summary, Amanda's identification and her
//     follow-up generation;
//   - every read writes an append-only audit row (who, job, purpose, ids, screen
//     counts; no content) BEFORE content is returned, and a failed audit returns nothing;
//   - only GET reads are ever issued; nothing sends, moves, flags or deletes;
//   - Amanda's run records each step (read, screen, identify, associate, assign,
//     follow-up) under her own identity with provenance teammate_independent, and
//     never under a person's name.
const assert = require('assert');
process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'test-key';
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost:1';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'test-key';
delete process.env.AMANDA_ARCHIVE_REVIEW;

const S = require('../lib/email/archive_screen');
const AR = require('../lib/email/archive_reader');
const tests = []; const check = (n, fn) => tests.push([n, fn]);
const quiet = async (fn) => { const w = console.warn; const l = console.log; console.warn = () => {}; console.log = () => {}; try { return await fn(); } finally { console.warn = w; console.log = l; } };

const A1 = 'archive1emails@bedrocktx.com';
const mk = (id, subject, body, extra = {}) => ({ id, internetMessageId: `<${id}@example.test>`, subject, bodyPreview: body.slice(0, 80), body: { contentType: 'text', content: body },
  from: { emailAddress: { address: 'manager@bedrocktx.com' } }, toRecipients: [{ emailAddress: { address: 'vendor@example.test' } }], receivedDateTime: '2026-11-30T15:00:00Z', hasAttachments: false, ...extra });
const BUSINESS = mk('m1', 'Waterview irrigation repair follow-up', 'Please follow up with the vendor on the Waterview irrigation repair; the estimate was approved and the start date is still open.');
const HR = mk('m2', 'Payroll change for next week', 'Salary adjustment and direct deposit form attached. SECRET-HR-TEXT');
const PRIV = mk('m3', 'Re: collection matter', 'This communication is privileged and confidential attorney-client. SECRET-PRIV-TEXT');
const MED = mk('m4', 'Out next week', 'Doctor\'s note: surgery scheduled. SECRET-MED-TEXT');
const PERS = mk('m5', 'Weekend', 'see you then SECRET-PERSONAL-TEXT', { sensitivity: 'private' });

// A Graph stub that serves the given messages and records every request.
function graph(messages, { nextLink = null } = {}) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url: String(url), method: opts.method || 'GET' });
    const u = new URL(url);
    const path = decodeURIComponent(u.pathname);
    const json = (j) => ({ ok: true, status: 200, json: async () => j, arrayBuffer: async () => Buffer.from('PDFBYTES') });
    if (/\/attachments\/[^/]+\/\$value$/.test(path)) return json({});
    if (/\/attachments\/[^/]+$/.test(path)) return json({ id: 'att1', name: 'estimate.pdf', contentType: 'application/pdf', size: 8 });
    if (/\/attachments$/.test(path)) return json({ value: [{ id: 'att1', name: 'estimate.pdf' }] });
    const one = path.match(/\/messages\/([^/]+)$/);
    if (one) return json(messages.find((m) => m.id === one[1]) || {});
    return json({ value: messages, ...(nextLink ? { '@odata.nextLink': nextLink } : {}) });
  };
  return { fetchImpl, calls };
}

// A database stub: audit_events inserts are kept in order; everything else answers empty.
function db({ failAudit = false } = {}) {
  const audit = []; const writes = [];
  const from = (table) => {
    let op = 'select'; let row = null; const filters = [];
    const q = {
      select() { return q; }, eq(c, v) { filters.push([c, v]); return q; }, in(c, v) { filters.push([c, v]); return q; }, is() { return q; }, or() { return q; }, ilike() { return q; },
      limit() { return q; }, order() { return q; }, maybeSingle() { return q; },
      insert(r) { op = 'insert'; row = r; return q; }, update(r) { op = 'update'; row = r; writes.push({ table, op, row }); return q; },
      single() { return q; },
      then(res, rej) {
        let out = { data: [], error: null };
        if (table === 'audit_events' && op === 'insert') {
          if (failAudit) out = { data: null, error: { message: 'audit store unavailable' } };
          else { const id = `ae${audit.length + 1}`; audit.push({ id, ...row }); out = { data: { id, created_at: new Date().toISOString() }, error: null }; }
        } else if (table === 'audit_events') {
          const keys = (filters.find(([c]) => c === 'idempotency_key') || [null, []])[1];
          out = { data: audit.filter((a) => keys.includes(a.idempotency_key)).map((a) => ({ idempotency_key: a.idempotency_key })), error: null };
        } else if (op === 'insert') { writes.push({ table, op, row }); out = { data: { id: 'x' }, error: null }; }
        return Promise.resolve(out).then(res, rej);
      },
    };
    return q;
  };
  return { from, audit, writes };
}

const human = { userId: '11111111-1111-1111-1111-111111111111', name: 'Staff Member' };
const token = async () => 'token';

check('the screen excludes each privileged and sensitive category, and keeps plain business mail', () => {
  assert.strictEqual(S.screenMessage(BUSINESS).excluded, false);
  assert.deepStrictEqual(S.screenMessage(HR).categories, ['hr_personnel']);
  assert.ok(S.screenMessage(PRIV).categories.includes('attorney_client'));
  assert.ok(S.screenMessage(MED).categories.includes('medical'));
  assert.deepStrictEqual(S.screenMessage(PERS).categories, ['personal']);
  assert.ok(S.screenMessage(mk('x', 'CONFIDENTIAL: plan', 'x')).categories.includes('confidential_marked'));
  assert.ok(S.screenMessage(mk('x', 'info', 'SSN 123-45-6789')).categories.includes('sensitive_identifiers'));
  assert.ok(S.screenMessage(mk('x', 'info', 'Account number: 12345678901 routing 111000025')).categories.includes('sensitive_identifiers'));
  assert.ok(S.screenMessage(mk('x', 'scan', 'see attached'), { attachmentNames: ['W-4 2026.pdf'] }).categories.includes('hr_personnel'));
  const counsel = mk('x', 'status', 'update on the account', { from: { emailAddress: { address: 'lawyer@counsel.example' } } });
  assert.ok(S.screenMessage(counsel, { env: { ARCHIVE_COUNSEL_DOMAINS: 'counsel.example' } }).categories.includes('attorney_client'));
});

check('the reader needs a purpose from Ed\'s list and exactly one actor', () => {
  const d = db();
  assert.throws(() => AR.createArchiveReader({ supabase: d, actor: human, job: 't' }), /purpose/);
  assert.throws(() => AR.createArchiveReader({ supabase: d, actor: human, job: 't', purpose: 'curiosity' }), /purpose/);
  assert.throws(() => AR.createArchiveReader({ supabase: d, actor: {}, job: 't', purpose: 'follow_ups' }), /actor/);
  assert.throws(() => AR.createArchiveReader({ supabase: d, actor: { ...human, persona: 'amanda', authorityClass: 'x' }, job: 't', purpose: 'follow_ups' }), /actor/);
  assert.throws(() => AR.createArchiveReader({ supabase: d, actor: { persona: 'amanda' }, job: 't', purpose: 'follow_ups' }), /authority/);
});

check('list: only screened-in messages come back; the audit row is written first, with ids and counts and no content', async () => {
  const d = db(); const g = graph([BUSINESS, HR, PRIV, MED, PERS]);
  const r = AR.createArchiveReader({ supabase: d, actor: human, job: 'test', purpose: 'follow_ups', fetchImpl: g.fetchImpl, getToken: token });
  const out = await quiet(() => r.list(A1, { sinceISO: '2026-11-29T00:00:00Z' }));
  assert.deepStrictEqual(out.messages.map((m) => m.id), ['m1']);
  assert.ok(out.messages.every((m) => m.archive_internal === true && m.archive_mailbox === A1));
  assert.deepStrictEqual(out.screen, { kept: 1, excluded: 4, by_category: { hr_personnel: 1, attorney_client: 1, medical: 1, personal: 1 } });
  assert.strictEqual(d.audit.length, 1);
  const a = d.audit[0];
  assert.strictEqual(a.action, 'archive_read'); assert.strictEqual(a.entity_id, A1); assert.strictEqual(a.actor_user_id, human.userId);
  assert.deepStrictEqual(a.new_value.message_ids, ['<m1@example.test>']);
  assert.deepStrictEqual(a.new_value.screen.by_category, out.screen.by_category);
  const txt = JSON.stringify(a);
  for (const secret of ['SECRET-HR-TEXT', 'SECRET-PRIV-TEXT', 'SECRET-MED-TEXT', 'SECRET-PERSONAL-TEXT', 'Payroll', 'irrigation repair; the estimate']) assert.ok(!txt.includes(secret), 'audit holds no content: ' + secret);
  assert.ok(g.calls.every((c) => c.method === 'GET'), 'GET only');
});

check('a failed audit write returns nothing (fail closed)', async () => {
  const d = db({ failAudit: true }); const g = graph([BUSINESS]);
  const r = AR.createArchiveReader({ supabase: d, actor: human, job: 'test', purpose: 'follow_ups', fetchImpl: g.fetchImpl, getToken: token });
  await assert.rejects(() => quiet(() => r.list(A1)), (e) => e.code === 'audit_failed');
});

check('an AI read is audited under the teammate (actor_persona), never a user id', async () => {
  const d = db(); const g = graph([BUSINESS]);
  const r = AR.createArchiveReader({ supabase: d, actor: { persona: 'amanda', authorityClass: 'archive_business_review' }, job: 'test', purpose: AR.PURPOSES, fetchImpl: g.fetchImpl, getToken: token, provenance: 'teammate_independent' });
  await quiet(() => r.list(A1));
  const a = d.audit[0];
  assert.strictEqual(a.actor_user_id, null); assert.strictEqual(a.actor_persona, 'amanda'); assert.strictEqual(a.authority_class, 'archive_business_review');
  assert.strictEqual(a.evidence.provenance, 'teammate_independent');
});

check('a screened-out message, and its attachments, are never returned', async () => {
  const d = db(); const g = graph([BUSINESS, HR]);
  const r = AR.createArchiveReader({ supabase: d, actor: human, job: 'test', purpose: 'follow_ups', fetchImpl: g.fetchImpl, getToken: token });
  const m = await quiet(() => r.message(A1, 'm2'));
  assert.deepStrictEqual(m.excluded, true); assert.ok(!JSON.stringify(m).includes('SECRET-HR-TEXT'));
  const att = await quiet(() => r.attachmentContent(A1, 'm2', 'att1'));
  assert.strictEqual(att.excluded, true); assert.ok(!att.bytes);
  assert.ok(!g.calls.some((c) => /\$value/.test(c.url)), 'no attachment bytes fetched for an excluded message');
  const ok = await quiet(() => r.attachmentContent(A1, 'm1', 'att1'));
  assert.strictEqual(ok.excluded, false); assert.ok(ok.bytes.length > 0);
});

check('paging that leaves the archive mailbox is refused', async () => {
  const d = db(); const g = graph([BUSINESS], { nextLink: 'https://graph.microsoft.com/v1.0/users/someone%40bedrocktx.com/messages?$skip=10' });
  const r = AR.createArchiveReader({ supabase: d, actor: human, job: 'test', purpose: 'follow_ups', fetchImpl: g.fetchImpl, getToken: token });
  await assert.rejects(() => quiet(() => r.list(A1, { max: 100 })), (e) => e.code === 'bad_next_link');
  assert.ok(!g.calls.some((c) => c.url.includes('someone')), 'never requested');
});

check('project-decision scan: screened-out mail never reaches the summary model', async () => {
  const PD = require('../lib/events/project_decisions');
  const d = db(); const g = graph([mk('p1', 'Waterview irrigation estimate approved', 'Waterview: the board approved the irrigation estimate of $4,200.'), HR, PRIV]);
  const r = AR.createArchiveReader({ supabase: d, actor: human, job: 'test', purpose: PD.PURPOSE, fetchImpl: g.fetchImpl, getToken: token });
  const out = await quiet(() => PD.gatherStaffThreads({ communityName: 'Waterview', reader: r, terms: ['estimate'] }));
  const txt = JSON.stringify(out.threads);
  assert.ok(txt.includes('irrigation estimate'));
  for (const s of ['SECRET-HR-TEXT', 'SECRET-PRIV-TEXT']) assert.ok(!txt.includes(s), 'excluded content reached the summary input');
  assert.strictEqual(out.screen.excluded, 4);   // 2 excluded x 2 archive mailboxes
});

check('Amanda: read, screen, identify, associate, assign, follow-up; each step audited as hers; excluded mail never reaches her model', async () => {
  const ARV = require('../lib/amanda/archive_review');
  const d = db(); const g = graph([BUSINESS, HR, PRIV]);
  let prompt = '';
  const anthropic = { messages: { create: async (req) => { prompt = JSON.stringify(req); return { content: [{ text: JSON.stringify({ issues: [{ source_index: 0, purpose: 'vendor_commitments', domain: 'ops', title: 'Confirm the irrigation repair start date', next_action: 'Get a start date from the vendor.', community_name: 'Waterview', homeowner_email: null, property_address: null, due_in_days: 5, priority: 'normal' }] }) }] }; } } };
  const opened = [];
  const request = {
    resolveCommunity: async () => ({ community: { id: 'c-wv', name: 'Waterview Estates', is_demo: false } }),
    attachOrOpen: async (_sb, o) => { opened.push(o); return { obj: { id: 'obj-1', created: true } }; },
  };
  const out = await quiet(() => ARV.run({ supabase: d, logger: { log() {} }, mailboxes: [A1], now: Date.parse('2026-12-01T13:00:00Z'), deps: { fetchImpl: g.fetchImpl, getToken: token, anthropic, aiRoute: () => 'model', request } }));
  for (const s of ['SECRET-HR-TEXT', 'SECRET-PRIV-TEXT', 'Payroll change']) assert.ok(!prompt.includes(s), 'excluded mail reached Amanda\'s model: ' + s);
  assert.ok(prompt.includes('irrigation repair'));
  assert.strictEqual(out.screened_out, 2); assert.strictEqual(out.identified, 1); assert.strictEqual(out.follow_ups.length, 1);
  const actions = d.audit.map((a) => a.action);
  assert.deepStrictEqual(actions, ['archive_read', 'archive_screen', 'archive_message_reviewed', 'archive_issue_identified', 'archive_issue_associated', 'archive_issue_assigned', 'archive_follow_up_created']);
  for (const a of d.audit) {
    assert.strictEqual(a.actor_user_id, null, 'never a person'); assert.strictEqual(a.actor_persona, 'amanda');
    assert.strictEqual(a.evidence.provenance, 'teammate_independent', a.action);
  }
  assert.deepStrictEqual(d.audit.find((a) => a.action === 'archive_screen').evidence.by_category, { hr_personnel: 1, attorney_client: 1 });
  assert.strictEqual(opened[0].ownerPersona, 'amanda'); assert.strictEqual(opened[0].accountablePersona, 'amanda');
  assert.strictEqual(opened[0].refs.archive_internal, true); assert.strictEqual(opened[0].refs.provenance, 'teammate_independent');
  const due = d.writes.find((w) => w.table === 'objectives' && w.op === 'update');
  assert.ok(due && due.row.next_action_due, 'the follow-up has a deadline');
  assert.ok(g.calls.every((c) => c.method === 'GET'), 'Amanda only reads');
  // A second run does not review the same message again.
  const before = d.audit.length;
  const again = await quiet(() => ARV.run({ supabase: d, logger: { log() {} }, mailboxes: [A1], now: Date.parse('2026-12-01T13:00:00Z'), deps: { fetchImpl: g.fetchImpl, getToken: token, anthropic, aiRoute: () => 'model', request } }));
  assert.strictEqual(again.skipped_seen, 1); assert.strictEqual(again.identified, 0);
  assert.ok(d.audit.slice(before).every((a) => ['archive_read', 'archive_screen'].includes(a.action)));
});

check('Amanda opens no follow-up when nothing can be associated', async () => {
  const ARV = require('../lib/amanda/archive_review');
  const d = db(); const g = graph([BUSINESS]);
  const anthropic = { messages: { create: async () => ({ content: [{ text: JSON.stringify({ issues: [{ source_index: 0, purpose: 'follow_ups', domain: 'ops', title: 'Something', next_action: 'Do it.', community_name: null, due_in_days: 3 }] }) }] }) } };
  const request = { resolveCommunity: async () => ({ community: null }), attachOrOpen: async () => { throw new Error('must not open'); } };
  const out = await quiet(() => ARV.run({ supabase: d, logger: { log() {} }, mailboxes: [A1], deps: { fetchImpl: g.fetchImpl, getToken: token, anthropic, aiRoute: () => 'model', request } }));
  assert.strictEqual(out.unassociated, 1); assert.strictEqual(out.follow_ups.length, 0);
  assert.ok(d.audit.some((a) => a.action === 'archive_issue_unassociated'));
});

check('AMANDA_ARCHIVE_REVIEW=off stops the run before any read', async () => {
  const ARV = require('../lib/amanda/archive_review');
  process.env.AMANDA_ARCHIVE_REVIEW = 'off';
  try {
    const g = graph([BUSINESS]);
    const out = await ARV.run({ supabase: db(), deps: { fetchImpl: g.fetchImpl, getToken: token } });
    assert.match(out.skipped, /off/); assert.strictEqual(g.calls.length, 0);
  } finally { delete process.env.AMANDA_ARCHIVE_REVIEW; }
});

check('archive-derived follow-ups never reach resident correspondence drafters (findOpenObjectiveFor)', async () => {
  const O = require('../lib/team/objectives');
  const rows = [
    { id: 'arch', subject_key: 'archive:abc:0', subject_refs: { archive_internal: true }, title: 'internal from archive' },
    { id: 'normal', subject_key: 'resident:x', subject_refs: null, title: 'resident matter' },
  ];
  const sb = { from: () => { const q = { select: () => q, in: () => q, order: () => q, limit: () => q, ilike: () => q, eq: () => q, then: (r) => Promise.resolve({ data: rows, error: null }).then(r) }; return q; } };
  const got = await O.findOpenObjectiveFor(sb, { residentEmail: 'owner@example.test' });
  assert.strictEqual(got.id, 'normal');
  assert.strictEqual(O.isArchiveDerived(rows[0]), true); assert.strictEqual(O.isArchiveDerived(rows[1]), false);
  const onlyArchive = { from: () => { const q = { select: () => q, in: () => q, order: () => q, limit: () => q, ilike: () => q, eq: () => q, then: (r) => Promise.resolve({ data: [rows[0]], error: null }).then(r) }; return q; } };
  assert.strictEqual(await O.findOpenObjectiveFor(onlyArchive, { residentEmail: 'owner@example.test' }), null);
});

check('the scheduler registers the review (opt-in like every job) and the staff viewer is staff-gated', () => {
  const fs = require('fs'); const path = require('path'); const root = path.join(__dirname, '..');
  const sch = fs.readFileSync(path.join(root, 'lib', 'scheduler.js'), 'utf8');
  assert.match(sch, /name: 'amanda_archive_review'[\s\S]{0,200}archive_review'\)\.run\(/);
  const api = fs.readFileSync(path.join(root, 'api', 'archive.js'), 'utf8');
  for (const route of ['/search', '/message', '/attachments', '/attachment']) assert.match(api, new RegExp(`router\\.get\\('${route}', async \\(req, res\\) => \\{\\s*const staff = await requireStaff`));
  assert.ok(!/router\.(post|patch|put|delete)\(/.test(api), 'the viewer has no write routes');
  const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  assert.ok(!/_STAFF_GATE_PUBLIC = \[[\s\S]*?\/api\\\/archive[\s\S]*?\];/.test(server.slice(server.indexOf('_STAFF_GATE_PUBLIC = ['), server.indexOf('_STAFF_GATE_PUBLIC = [') + 20000).split('];')[0] + '];'), 'not a public route');
});

(async () => {
  let pass = 0, fail = 0;
  for (const [n, fn] of tests) {
    try { await fn(); pass += 1; console.log('  ✓ ' + n); }
    catch (e) { fail += 1; console.log('  ✗ ' + n + '\n    ' + (e.stack || e.message).split('\n').slice(0, 4).join('\n    ')); }
  }
  console.log(`\narchive_read_only: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
