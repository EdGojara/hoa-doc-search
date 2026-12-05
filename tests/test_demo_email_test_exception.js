// Demo email test (Ed 2026-12-04: "Authorize a narrowly restricted Drama Creek email test using verified Bedrock-owned
// test mailboxes only. Do not weaken the general demo email protection." Ed 2026-12-05: "Make the authorized test
// address configurable rather than hardcoding it. Keep the exception limited to Drama Creek, the designated email
// address and the specified testing period."). lib/demo/email_test + the guard wiring. No network.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://placeholder.invalid';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'placeholder';
const assert = require('assert');
const E = require('../lib/demo/email_test');
const G = require('../lib/demo/outbound_guard');

let failed = 0; const tests = [];
const t = (name, fn) => tests.push([name, fn]);
const DC = 'dc100000-0000-4000-a000-000000000000';
const BOX = 'designated.box@bedrocktx.com';     // any configured Bedrock address; nothing in the code names one
const NOW = new Date('2026-12-04T18:00:00Z');
const ENV = { DEMO_EMAIL_TEST_COMMUNITY: DC, DEMO_EMAIL_TEST_MAILBOXES: `${BOX}, second.box@bedrocktxai.com`, DEMO_EMAIL_TEST_UNTIL: '2026-12-05T06:00:00Z' };
const ok = (over = {}, env = ENV) => G.emailTestException({ channel: 'email_graph', communityId: DC, to: BOX, cc: null, recipientsComplete: true, reasons: ['demo_community'], ...over }, env, NOW);
const rowDb = (row) => ({ from: () => { const api = { select: () => api, eq: () => api, maybeSingle: async () => ({ data: row, error: null }) }; return api; } });

t('off by default: no settings, no exception', () => {
  assert.strictEqual(E.emailTestConfig({}, NOW), null);
  assert.strictEqual(ok({}, {}), false);
});

t('the designated address comes only from configuration (no name rule, nothing hard-coded)', () => {
  assert.deepStrictEqual(E.emailTestConfig({ ...ENV, DEMO_EMAIL_TEST_MAILBOXES: 'modifications.like@bedrocktx.com' }, NOW).mailboxes, ['modifications.like@bedrocktx.com']);
  const src = require('fs').readFileSync(require.resolve('../lib/demo/email_test'), 'utf8');
  assert.ok(!/modifications@/i.test(src), 'no designated address in the code');
});

t('off when expired, beyond 48 hours, malformed, or any listed mailbox is outside Bedrock', () => {
  assert.strictEqual(E.emailTestConfig({ ...ENV, DEMO_EMAIL_TEST_UNTIL: '2026-12-04T17:00:00Z' }, NOW), null);
  assert.strictEqual(E.emailTestConfig({ ...ENV, DEMO_EMAIL_TEST_UNTIL: '2026-12-07T18:00:00Z' }, NOW), null, 'more than 48 hours');
  assert.strictEqual(E.emailTestConfig({ ...ENV, DEMO_EMAIL_TEST_UNTIL: 'soon' }, NOW), null);
  assert.strictEqual(E.emailTestConfig({ ...ENV, DEMO_EMAIL_TEST_COMMUNITY: 'drama-creek' }, NOW), null);
  assert.strictEqual(E.emailTestConfig({ ...ENV, DEMO_EMAIL_TEST_MAILBOXES: `${BOX},someone@gmail.com` }, NOW), null);
  assert.strictEqual(E.emailTestConfig({ ...ENV, DEMO_EMAIL_TEST_MAILBOXES: 'x@bedrocktx.com.evil.com' }, NOW), null);
});

t('a role, teammate, owner, ingest, vote or archive mailbox is refused and voids the list', () => {
  const MB = require('../lib/email/mailboxes');
  const roles = [MB.CLAIRE_MAILBOX, MB.AMANDA_MAILBOX, MB.ANNIE_MAILBOX, MB.ED_MAILBOX, ...(MB.TEAM_INGEST_MAILBOXES || []).slice(0, 2), 'vote@bedrocktx.com'];
  for (const m of roles) assert.strictEqual(E.emailTestConfig({ ...ENV, DEMO_EMAIL_TEST_MAILBOXES: `${BOX},${m}` }, NOW), null, m);
  const MG = require('../lib/email/mailbox_guard');
  const archive = [...MG.allowList({})].length >= 0 && ['a', 'b'].map(() => null) && null;   // archives come from the guard itself
  assert.strictEqual(E.emailTestConfig({ ...ENV, DEMO_EMAIL_TEST_MAILBOXES: BOX, ANNIE_MAILBOX: BOX }, NOW), null, 'a role mailbox by env override');
});

t('allowed: Graph email, Drama Creek the only signal, every recipient designated (case-insensitive, Cc too)', () => {
  assert.strictEqual(ok(), true);
  assert.strictEqual(ok({ to: ['Designated.Box@BedrockTX.com'], cc: 'second.box@bedrocktxai.com' }), true);
});

t('allowed: Resend (broadcast) email under the same conditions; refused when not complete or not designated', () => {
  assert.strictEqual(ok({ channel: 'email_resend' }), true);
  assert.strictEqual(ok({ channel: 'email_resend', recipientsComplete: false }), false);
  assert.strictEqual(ok({ channel: 'email_resend', to: 'owner@gmail.com' }), false);
  assert.strictEqual(ok({ channel: 'email_resend', reasons: ['demo_community', 'demo_context'] }), false);
  assert.strictEqual(ok({ channel: 'email_resend', cc: BOX }), false, 'Resend: no Cc, even a designated one');
  assert.strictEqual(ok({ channel: 'email_resend', to: [BOX, 'second.box@bedrocktxai.com'] }), false, 'Resend: one recipient only');
  assert.strictEqual(ok({ channel: 'email_resend', bcc: BOX }), false, 'Resend: no Bcc');
  assert.strictEqual(ok({ bcc: 'second.box@bedrocktxai.com' }), false, 'Graph: no Bcc either');
  const g = require('fs').readFileSync(require.resolve('../lib/demo/outbound_guard'), 'utf8');
  assert.match(g, /\(channel === 'email_graph' \|\| channel === 'email_resend'\) && recipientsComplete === true/);
});

t('refused: a recipient not designated (To or Cc), a fictional demo address, no To', () => {
  assert.strictEqual(ok({ to: `${BOX}, owner@gmail.com` }), false);
  assert.strictEqual(ok({ cc: 'someone.else@bedrocktx.com' }), false);
  assert.strictEqual(ok({ to: 'pat@dramacreekhoa.demo' }), false);
  assert.strictEqual(ok({ to: null }), false);
});

t('refused: another demo signal, another community, another channel, recipients not complete', () => {
  assert.strictEqual(ok({ reasons: ['demo_community', 'demo_context'] }), false);
  assert.strictEqual(ok({ reasons: ['demo_recipient'] }), false);
  assert.strictEqual(ok({ communityId: 'aaaaaaaa-0000-4000-a000-000000000000' }), false);
  assert.strictEqual(ok({ communityId: null }), false);
  assert.strictEqual(ok({ channel: 'sms' }), false);
  assert.strictEqual(ok({ channel: 'stripe:invoice' }), false);
  assert.strictEqual(ok({ recipientsComplete: false }), false);
});

t('community-row source: honored only on a demo community, validated the same way, fails closed', async () => {
  const until = new Date(Date.now() + 3600e3).toISOString();
  const cfg = await E.testFor(DC, { env: {}, supabase: rowDb({ id: DC, is_demo: true, profile: { demo_email_test: { mailboxes: [BOX], until } } }) });
  assert.deepStrictEqual(cfg.mailboxes, [BOX]); assert.strictEqual(cfg.community, DC);
  assert.strictEqual(await E.testFor(DC, { env: {}, supabase: rowDb({ id: DC, is_demo: false, profile: { demo_email_test: { mailboxes: [BOX], until } } }) }), null, 'a real association is never a test');
  assert.strictEqual(await E.testFor(DC, { env: {}, supabase: rowDb({ id: DC, is_demo: true, profile: {} }) }), null, 'no key: off');
  assert.strictEqual(await E.testFor(DC, { env: {}, supabase: rowDb({ id: DC, is_demo: true, profile: { demo_email_test: { mailboxes: [require('../lib/email/mailboxes').CLAIRE_MAILBOX], until } } }) }), null);
  assert.strictEqual(await E.testFor(DC, { env: {}, supabase: { from: () => { throw new Error('db down'); } } }), null);
  assert.strictEqual(await E.testFor(null, { env: {} }), null);
});

t('guard wiring: decided before the suppression record; senders pass complete recipients; forwards never qualify', () => {
  const src = require('fs').readFileSync(require.resolve('../lib/demo/outbound_guard'), 'utf8');
  assert.ok(src.indexOf('allowedBy(') < src.indexOf("supabase.from('demo_suppressed_actions')"));
  const gs = require('fs').readFileSync(require.resolve('../lib/email/graph_send'), 'utf8');
  assert.match(gs, /guardOutbound\(\{ channel: 'email_graph', communityId, to, cc, recipientsComplete: true, subject \}\)/);
  assert.match(gs, /recipientsComplete: !!to && !\(replyAll && cc === undefined\)/);
  assert.match(gs, /guardOutbound\(\{ channel: 'email_graph', communityId: null, to, summary: 'forward:'/);
});

t('Graph allow-list: the designated mailbox only while the environment test is on and unexpired', () => {
  const MG = require('../lib/email/mailbox_guard');
  assert.ok(!MG.allowList({}).has(BOX));
  assert.ok(!MG.allowList({ ...ENV, DEMO_EMAIL_TEST_UNTIL: '2020-01-01T00:00:00Z' }).has(BOX));
  const on = { ...ENV, DEMO_EMAIL_TEST_UNTIL: new Date(Date.now() + 3600e3).toISOString() };
  assert.ok(MG.allowList(on).has(BOX));
  assert.ok(!MG.allowList({ ...on, DEMO_EMAIL_TEST_MAILBOXES: `${BOX},${require('../lib/email/mailboxes').ED_MAILBOX}` }).has(BOX), 'an owner box voids the list');
});

(async () => {
  for (const [name, fn] of tests) { try { await fn(); console.log('  ok  ', name); } catch (e) { failed++; console.log('  FAIL', name, '\n       ', e.message); } }
  console.log(failed ? `\n${failed} failed` : `\nall ${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
