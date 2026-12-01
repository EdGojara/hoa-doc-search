// tests/test_mailbox_guard.js  (Ed 2026-12-01): the central Graph mailbox access guard.
// The app's application Mail permission can reach every mailbox in the tenant; lib/email/
// mailbox_guard.js is the one place a /users/{mailbox}/ URL is built and it refuses anything
// off the allow-list, logging the caller. scripts/check_mailbox_guard.js fails the build when
// a file builds such a URL itself; this test proves it catches a planted violation.
// No network: fetch is stubbed. No real staff addresses: placeholders only.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

delete process.env.GRAPH_ALLOWED_MAILBOXES;
const G = require('../lib/email/mailbox_guard');
const gs = require('../lib/email/graph_send');
const checker = require('../scripts/check_mailbox_guard');

const PERSONAL = 'staff.member@example-tenant.test';   // stands in for any personal staff mailbox
const tests = []; const check = (n, fn) => tests.push([n, fn]);
const quiet = async (fn) => { const w = console.warn; const seen = []; console.warn = (...a) => seen.push(a.join(' ')); try { await fn(); } finally { console.warn = w; } return seen; };
const withEnv = async (k, v, fn) => { const old = process.env[k]; if (v == null) delete process.env[k]; else process.env[k] = v; try { return await fn(); } finally { if (old == null) delete process.env[k]; else process.env[k] = old; } };

check('default allow-list covers every platform mailbox the code uses', () => {
  const list = G.defaultAllowList();
  const roles = Object.entries(gs).filter(([k, v]) => /_MAILBOX$/.test(k) && typeof v === 'string').map(([, v]) => v.toLowerCase());
  assert.ok(roles.length >= 18, 'role constants found');
  for (const m of [...roles, ...gs.TEAM_INGEST_MAILBOXES.map((x) => x.toLowerCase())]) assert.ok(list.has(m), 'missing ' + m);
  assert.ok(list.has(String(process.env.BOARD_VOTE_INBOX || 'vote@bedrocktx.com').toLowerCase()), 'board vote inbox');
  assert.ok(list.has(require('../lib/email/website_inquiry').INTAKE_MAILBOX), 'website intake');
  for (const a of G.ARCHIVE_MAILBOXES) assert.ok(list.has(a), 'archive ' + a);
  assert.ok(list.has(gs.ED_MAILBOX.toLowerCase()), 'owner mailbox (owner-only EA surfaces)');
});

check('default allow-list holds nothing but those platform mailboxes', () => {
  const known = new Set([
    ...Object.entries(gs).filter(([k, v]) => /_MAILBOX$/.test(k) && typeof v === 'string').map(([, v]) => v.toLowerCase()),
    ...gs.TEAM_INGEST_MAILBOXES.map((x) => x.toLowerCase()),
    String(process.env.BOARD_VOTE_INBOX || 'vote@bedrocktx.com').toLowerCase(),
    require('../lib/email/website_inquiry').INTAKE_MAILBOX, ...G.ARCHIVE_MAILBOXES,
  ]);
  for (const m of G.defaultAllowList()) assert.ok(known.has(m), 'unexpected default entry ' + m);
  assert.ok(!G.defaultAllowList().has(PERSONAL));
});

check('an allowed mailbox yields the encoded Graph URL (case-insensitive)', () => {
  assert.strictEqual(G.mailboxUrl('INFO@bedrocktx.com', 't', '/messages'), 'https://graph.microsoft.com/v1.0/users/info%40bedrocktx.com/messages');
  assert.strictEqual(G.mailboxUrl(gs.TESSA_MAILBOX, 't'), 'https://graph.microsoft.com/v1.0/users/' + encodeURIComponent(gs.TESSA_MAILBOX.toLowerCase()));
  assert.strictEqual(G.mailboxResource(gs.CLAIRE_MAILBOX, 't', "/mailFolders('inbox')/messages"), `users/${gs.CLAIRE_MAILBOX}/mailFolders('inbox')/messages`);
});

check('a personal mailbox is refused, and the refusal is logged with the caller', async () => {
  G._resetRefusals();
  let err;
  const logged = await quiet(() => { try { G.mailboxUrl(PERSONAL, 'scripts/some_research.js', '/messages'); } catch (e) { err = e; } });
  assert.ok(err instanceof G.MailboxNotAllowedError);
  assert.strictEqual(err.code, 'mailbox_not_allowed');
  assert.strictEqual(err.mailbox, PERSONAL);
  assert.ok(logged.some((l) => l.includes('REFUSED') && l.includes(PERSONAL) && l.includes('scripts/some_research.js')), 'console.warn names mailbox and caller');
  const r = G.recentRefusals();
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].caller, 'scripts/some_research.js');
  assert.ok(r[0].site && r[0].site !== 'unknown', 'records the calling stack frame');
  assert.throws(() => G.mailboxResource(PERSONAL, 'x'), /mailbox_not_allowed/);
  assert.strictEqual(G.isMailboxAllowed(PERSONAL), false);
});

check('the list cannot be side-stepped by another spelling of a mailbox', async () => {
  await quiet(() => {
    for (const bad of ['', null, undefined, '00000000-1111-2222-3333-444444444444', 'info@bedrocktx.com/../x', 'info@bedrocktx.com?x', ' info@bedrocktx.com#', 'info']) {
      assert.throws(() => G.mailboxUrl(bad, 't'), /mailbox_not_allowed/, 'should refuse ' + bad);
    }
  });
  assert.ok(G.isMailboxAllowed('  Info@BedrockTX.com '), 'surrounding space and case are normalised');
});

check('GRAPH_ALLOWED_MAILBOXES replaces the default when set', async () => {
  await withEnv('GRAPH_ALLOWED_MAILBOXES', 'info@bedrocktx.com, ' + gs.TESSA_MAILBOX, async () => {
    assert.ok(G.isMailboxAllowed('info@bedrocktx.com'));
    assert.ok(G.isMailboxAllowed(gs.TESSA_MAILBOX));
    assert.ok(!G.isMailboxAllowed(gs.CLAIRE_MAILBOX), 'default entries are not added back');
    await quiet(() => assert.throws(() => G.mailboxUrl(gs.CLAIRE_MAILBOX, 't'), /GRAPH_ALLOWED_MAILBOXES/));
  });
  await withEnv('GRAPH_ALLOWED_MAILBOXES', '   ', async () => { assert.ok(G.isMailboxAllowed(gs.CLAIRE_MAILBOX), 'blank falls back to the default'); });
});

check('a real call site refuses before any request reaches the mailbox', async () => {
  const seen = [];
  const realFetch = global.fetch;
  global.fetch = async (url) => { seen.push(String(url)); return { ok: true, status: 200, json: async () => ({ access_token: 't', expires_in: 3600, value: [] }), text: async () => '{"value":[]}' }; };
  try {
    await withEnv('GRAPH_TENANT_ID', 'tid', () => withEnv('GRAPH_CLIENT_ID', 'cid', () => withEnv('GRAPH_CLIENT_SECRET', 's', async () => {
      const { searchMailbox } = require('../lib/email/graph_search');
      let err;
      await quiet(async () => { try { await searchMailbox(PERSONAL, 'anything'); } catch (e) { err = e; } });
      assert.ok(err && err.code === 'mailbox_not_allowed', 'searchMailbox refused');
      assert.ok(!seen.some((u) => u.includes('/users/')), 'no Graph /users/ request was made: ' + seen.join(', '));
      await searchMailbox('info@bedrocktx.com', 'anything');
      assert.ok(seen.some((u) => u.startsWith('https://graph.microsoft.com/v1.0/users/info%40bedrocktx.com/messages')), 'allowed mailbox goes through');
    })));
  } finally { global.fetch = realFetch; }
});

check('mail a staff member forwards INTO an allowed mailbox is unaffected (sender is not a mailbox read)', () => {
  // The guard keys on the mailbox the app opens, never on a message's sender or recipients.
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'email', 'mailbox_guard.js'), 'utf8');
  assert.ok(!/sender|from\.emailAddress/i.test(src.replace(/\/\/.*$/gm, '')), 'guard code never inspects senders');
  assert.ok(G.isMailboxAllowed('info@bedrocktx.com'));
});

check('CI check: the repository has no Graph mailbox URL outside the guard', () => {
  const hits = checker.scan(checker.listFiles());
  assert.deepStrictEqual(hits, [], hits.map((h) => `${h.file}:${h.line} ${h.rule}`).join('\n'));
});

check('CI check: a planted violation of each kind is caught', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbx-guard-'));
  try {
    fs.mkdirSync(path.join(dir, 'scripts'));
    fs.mkdirSync(path.join(dir, 'lib', 'email'), { recursive: true });
    const planted = path.join(dir, 'scripts', 'planted.js');
    fs.writeFileSync(planted, [
      "const u = `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(box)}/messages`;",
      "const b = 'https://graph.microsoft.com/beta/users/' + box;",
      "const root = 'https://graph.microsoft.com/v1.0'; const v = `${root}/users/${box}`;",
      "const sub = { resource: `users/${box}/mailFolders('inbox')/messages` };",
      "const fine = mailboxUrl(box, 'scripts/planted.js', '/messages');",
    ].join('\n'));
    // The guard file itself is the one sanctioned place.
    fs.writeFileSync(path.join(dir, 'lib', 'email', 'mailbox_guard.js'), "const GRAPH_ROOT = 'https://graph.microsoft.com/v1.0'; const x = `${GRAPH_ROOT}/users/`;");
    const files = checker.listFiles(dir);
    const hits = checker.scan(files, dir);
    const rules = hits.map((h) => `${h.line}:${h.rule}`).sort();
    assert.deepStrictEqual(rules, ['1:graph-users-url', '2:graph-users-url', '3:graph-root', '4:subscription-resource'].sort());
    assert.ok(hits.every((h) => h.file === 'scripts/planted.js'), 'guard file exempt, only the planted file flagged');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

(async () => {
  let pass = 0, fail = 0;
  for (const [n, fn] of tests) {
    try { await fn(); pass += 1; console.log('  ✓ ' + n); }
    catch (e) { fail += 1; console.log('  ✗ ' + n + '\n    ' + (e.stack || e.message).split('\n').slice(0, 4).join('\n    ')); }
  }
  console.log(`\nmailbox_guard: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
