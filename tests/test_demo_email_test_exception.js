// Drama Creek email test (Ed 2026-12-04: "Authorize a narrowly restricted Drama Creek email test using verified
// Bedrock-owned test mailboxes only. Do not weaken the general demo email protection."). lib/demo/outbound_guard
// emailTestConfig / emailTestException: pure checks, no database, no Graph.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://placeholder.invalid';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'placeholder';
const assert = require('assert');
const G = require('../lib/demo/outbound_guard');

let failed = 0; const tests = [];
const t = (name, fn) => tests.push([name, fn]);
const DC = 'dc100000-0000-4000-a000-000000000000';
const NOW = new Date('2026-12-04T18:00:00Z');
const ENV = { DEMO_EMAIL_TEST_COMMUNITY: DC, DEMO_EMAIL_TEST_MAILBOXES: 'dc.test.homeowner1@bedrocktx.com, dc.test.homeowner2@bedrocktxai.com', DEMO_EMAIL_TEST_UNTIL: '2026-12-05T06:00:00Z' };
const ok = (over = {}, env = ENV) => G.emailTestException({ channel: 'email_graph', communityId: DC, to: 'dc.test.homeowner1@bedrocktx.com', cc: null, recipientsComplete: true, reasons: ['demo_community'], ...over }, env, NOW);

t('off by default: no settings, no exception', () => {
  assert.strictEqual(G.emailTestConfig({}, NOW), null);
  assert.strictEqual(ok({}, {}), false);
});

t('off when expired, when the community is not a uuid, or when any listed mailbox is outside Bedrock', () => {
  assert.strictEqual(G.emailTestConfig({ ...ENV, DEMO_EMAIL_TEST_UNTIL: '2026-12-04T17:00:00Z' }, NOW), null);
  assert.strictEqual(G.emailTestConfig({ ...ENV, DEMO_EMAIL_TEST_UNTIL: 'soon' }, NOW), null);
  assert.strictEqual(G.emailTestConfig({ ...ENV, DEMO_EMAIL_TEST_COMMUNITY: 'drama-creek' }, NOW), null);
  assert.strictEqual(G.emailTestConfig({ ...ENV, DEMO_EMAIL_TEST_MAILBOXES: 'dc.test.homeowner1@bedrocktx.com,someone@gmail.com' }, NOW), null);
  assert.strictEqual(G.emailTestConfig({ ...ENV, DEMO_EMAIL_TEST_MAILBOXES: 'x@bedrocktx.com.evil.com' }, NOW), null);
  assert.strictEqual(G.emailTestConfig({ ...ENV, DEMO_EMAIL_TEST_MAILBOXES: 'homeowner@bedrocktx.com' }, NOW), null, 'not named as a test mailbox');
  for (const staff of ['egojara@bedrocktx.com', 'claire@bedrocktx.com', 'archive1emails@bedrocktx.com']) {
    assert.strictEqual(G.emailTestConfig({ ...ENV, DEMO_EMAIL_TEST_MAILBOXES: staff }, NOW), null, staff);
  }
  assert.strictEqual(G.emailTestConfig({ ...ENV, DEMO_EMAIL_TEST_MAILBOXES: 'qa.test@bedrocktx.com', ANNIE_MAILBOX: 'qa.test@bedrocktx.com' }, NOW), null, 'a role mailbox, even one named test');
});

t('allowed: Graph email, Drama Creek only signal, every recipient a listed test mailbox (case-insensitive, cc too)', () => {
  assert.strictEqual(ok(), true);
  assert.strictEqual(ok({ to: ['DC.Test.Homeowner1@BedrockTX.com'], cc: 'dc.test.homeowner2@bedrocktxai.com' }), true);
});

t('refused: a recipient not on the list, in To or Cc, or a fictional demo address', () => {
  assert.strictEqual(ok({ to: 'dc.test.homeowner1@bedrocktx.com, owner@gmail.com' }), false);
  assert.strictEqual(ok({ cc: 'egojara@bedrocktx.com' }), false, 'a Bedrock address not on the list');
  assert.strictEqual(ok({ to: 'pat@dramacreekhoa.demo' }), false);
  assert.strictEqual(ok({ to: null }), false);
});

t('refused: another demo signal (demo context, demo recipient), another community, another channel, recipients not complete', () => {
  assert.strictEqual(ok({ reasons: ['demo_community', 'demo_context'] }), false);
  assert.strictEqual(ok({ reasons: ['demo_recipient'] }), false);
  assert.strictEqual(ok({ communityId: 'aaaaaaaa-0000-4000-a000-000000000000' }), false);
  assert.strictEqual(ok({ communityId: null }), false);
  assert.strictEqual(ok({ channel: 'email_resend' }), false);
  assert.strictEqual(ok({ channel: 'sms' }), false);
  assert.strictEqual(ok({ recipientsComplete: false }), false, 'a reply-all whose Cc comes from the thread');
});

t('guardOutbound: a demo email outside the test still records and suppresses (general protection unchanged)', async () => {
  const src = require('fs').readFileSync(require.resolve('../lib/demo/outbound_guard'), 'utf8');
  assert.ok(src.indexOf('emailTestException(') < src.indexOf("supabase.from('demo_suppressed_actions')"), 'exception decided before the suppression record');
  const gs = require('fs').readFileSync(require.resolve('../lib/email/graph_send'), 'utf8');
  assert.match(gs, /guardOutbound\(\{ channel: 'email_graph', communityId, to, cc, recipientsComplete: true, subject \}\)/);
  assert.match(gs, /recipientsComplete: !!to && !\(replyAll && cc === undefined\)/);
  assert.match(gs, /guardOutbound\(\{ channel: 'email_graph', communityId: null, to, summary: 'forward:'/, 'forwards never qualify');
});

t('Graph allow-list: test mailboxes only while the test is on and unexpired', () => {
  const MG = require('../lib/email/mailbox_guard');
  assert.ok(!MG.allowList({}).has('dc.test.homeowner1@bedrocktx.com'));
  assert.ok(!MG.allowList({ ...ENV, DEMO_EMAIL_TEST_UNTIL: '2020-01-01T00:00:00Z' }).has('dc.test.homeowner1@bedrocktx.com'));
  const on = { ...ENV, DEMO_EMAIL_TEST_UNTIL: new Date(Date.now() + 3600e3).toISOString() };
  assert.ok(MG.allowList(on).has('dc.test.homeowner1@bedrocktx.com'));
  assert.ok(!MG.allowList({ ...on, DEMO_EMAIL_TEST_MAILBOXES: 'dc.test.homeowner1@bedrocktx.com,egojara@bedrocktx.com' }).has('dc.test.homeowner1@bedrocktx.com'), 'a staff box voids the list');
});

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); console.log('  ok  ', name); } catch (e) { failed++; console.log('  FAIL', name, '\n       ', e.message); }
  }
  console.log(failed ? `\n${failed} failed` : `\nall ${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
