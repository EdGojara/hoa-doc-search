// tests/test_inactive_teammate_mailboxes.js  (Ed 2026-12-02: "we arent activating these ai team members yet")
// Isabella, Mei and Priya are not activated: their mailboxes are never subscribed, synced or ingested, and staff see
// "not activated". Activating is a config flip (roster active). A 403 from the tenant access policy backs off a day,
// logged once. Synthetic data only. Offline.
const assert = require('assert');
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost:1';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'test';
process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'test';
const fs = require('fs'); const path = require('path');
const R = require('../lib/team/roster');
const GP = require('../lib/email/graph_push');
const GI = require('../lib/email/graph_ingest');

let failed = 0; const queue = [];
const check = (name, fn) => queue.push([name, fn]);
const LANG = ['isabella@bedrocktx.com', 'mei@bedrocktx.com', 'priya@bedrocktx.com'];

check('not activated: the three language faces are off; everyone else stays active', () => {
  for (const p of ['isabella', 'mei', 'priya']) assert.strictEqual(R.isActive(p), false, p);
  for (const p of ['reese', 'kat', 'amanda', 'claire', 'paige', 'darby']) assert.strictEqual(R.isActive(p), true, p);
  assert.deepStrictEqual(R.inactiveMailboxes().sort(), LANG);
});

check('connectivity: never subscribed or synced, even when an env list names them; reese@ and the rest still are', () => {
  assert.ok(!GP.teammateMailboxes().some((m) => LANG.includes(m)));
  const reg = GP.resolveRegistry('isabella@bedrocktx.com, mei@bedrocktx.com', undefined, { includeDesks: true }).mailboxes.map((m) => m.toLowerCase());
  assert.ok(!reg.some((m) => LANG.includes(m)));
  assert.ok(reg.includes('reese@bedrocktx.com') && reg.includes('paige@bedrocktx.com'));
});

check('ingest: a not-activated mailbox is never read (no Graph call, no row)', async () => {
  const r = await GI.ingestMailbox('isabella@bedrocktx.com', { sinceISO: '2026-12-01T00:00:00Z' });
  assert.strictEqual(r.not_activated, true); assert.strictEqual(r.scanned, 0);
});

check('activation is a config flip: roster active true connects her again', () => {
  const m = R.ROSTER.find((x) => x.persona === 'mei');
  const was = m.active;
  try { m.active = true; assert.ok(GP.teammateMailboxes().includes('mei@bedrocktx.com')); assert.ok(!R.inactiveMailboxes().includes('mei@bedrocktx.com')); }
  finally { m.active = was; }
});

check('tenant access policy 403: one log line and one record, then nothing for a day (subscription and delta)', async () => {
  const logs = []; const recs = []; let calls = 0;
  const policy = Object.assign(new Error('Graph POST subscriptions failed (403): {"error":{"code":"ExtensionError","message":"Blocked by tenant configured AppOnly AccessPolicy"}}'), { status: 403 });
  assert.ok(GP.tenantPolicyBlock(policy));
  assert.ok(!GP.tenantPolicyBlock(Object.assign(new Error('Graph POST subscriptions failed (500): boom'), { status: 500 })));
  let t = Date.parse('2026-12-02T20:00:00Z');
  const push = GP.createGraphPush({ mailboxes: ['kat@bedrocktx.com'], secret: 'x'.repeat(40), baseUrl: 'https://app.example.com', now: () => t,
    log: { log: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) },
    graph: { list: async () => { calls++; throw policy; }, create: async () => { throw policy; }, renew: async () => { throw policy; }, remove: async () => {}, readDelta: async () => { calls++; throw Object.assign(new Error('Graph delta failed (403): ErrorAccessDenied'), { status: 403 }); } },
    supabase: { from: () => ({ insert: async (row) => { recs.push(row); return { error: null }; } }) }, setTimeout: () => { throw new Error('no retry timer may be scheduled'); },
    loadDeltaLink: async () => null, storedIds: async () => new Set(), ingestMailbox: async () => ({ kept: 0 }) });
  const a = await push.ensureSubscription('kat@bedrocktx.com');
  assert.strictEqual(a.blocked, true);
  const b = await push.ensureSubscription('kat@bedrocktx.com');
  assert.strictEqual(b.blocked, true);
  assert.strictEqual(calls, 1, 'the second attempt inside the backoff makes no Graph call');
  assert.strictEqual(logs.filter((l) => /tenant access policy/.test(l)).length, 1, 'logged once');
  assert.strictEqual(recs.filter((r) => r.summary && r.summary.action === 'tenant_policy_blocked').length, 1);
  t += 25 * 3600e3;
  await push.ensureSubscription('kat@bedrocktx.com');
  assert.strictEqual(calls, 2, 'tried again after the day');
  assert.strictEqual(logs.filter((l) => /tenant access policy/.test(l)).length, 1, 'still one line: the backoff was already known');
});

check('staff see one status per teammate mailbox ("not activated" for the three) on Systems Admin', () => {
  const api = fs.readFileSync(path.join(__dirname, '../api/system.js'), 'utf8');
  assert.ok(/router\.get\('\/mailboxes'/.test(api) && /status = 'not activated'/.test(api) && /requireAdmin/.test(api));
  const page = fs.readFileSync(path.join(__dirname, '../public/systems-admin.html'), 'utf8');
  assert.ok(/<h2>Teammate mailboxes<\/h2>/.test(page) && /\/api\/system\/mailboxes/.test(page));
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); console.log(`  ok  ${name}`); }
    catch (e) { failed++; console.log(`  FAIL ${name}: ${e.message.split('\n').join(' | ')} @ ${String(e.stack || '').split('\n').find((l) => /test_inactive/.test(l)) || ''}`); }
  }
  console.log(failed ? `\n${failed} failed` : `\nall ${queue.length} passed`);
  process.exit(failed ? 1 : 0);
})();
