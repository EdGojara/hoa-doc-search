#!/usr/bin/env node
// ============================================================================
// tests/test_broadcast_policy.js  (Ed 2026-12-04, migration 660)
// ----------------------------------------------------------------------------
// The broadcast engine's rules, with no database and no network:
//   - who gets an email, who is excluded and why, who needs the mailed notice
//     (statutory notices: email never satisfies the requirement)
//   - when the owner's approval is required
//   - preference facts (opt-out applies to optional mail only)
//   - wording lint (em dashes, internal case numbers)
//   - the preview hash changes when recipients or content change
//   - rendering: values escaped, unsubscribe only on optional mail
//   - sanitizer (defect F4 and every composed body)
//   - Resend webhook signature (Svix) and event effects
//   - signed links, reply correlation, batch-send limits
// ============================================================================
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost:54321';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'test-key';
process.env.BROADCAST_LINK_SECRET = 'test-link-secret';
delete process.env.BROADCAST_APPROVAL_THRESHOLD;

const assert = require('assert');
const crypto = require('crypto');
const P = require('../lib/comms/broadcast/policy');
const Prefs = require('../lib/comms/preferences');
const R = require('../lib/comms/broadcast/render');
const W = require('../lib/comms/broadcast/webhook');
const { cleanHtml, cleanText } = require('../lib/comms/sanitize');
const C = require('../lib/comms/broadcast/reply_correlator');
const Prep = require('../lib/comms/broadcast/prepare');

let pass = 0; let fail = 0;
const tests = [];
const check = (name, fn) => tests.push([name, fn]);

// ---------------------------------------------------------------- emailDecision
check('optional: valid address queued, no paper', () => {
  assert.deepStrictEqual(P.emailDecision('optional', { emailStatus: 'valid', role: 'owner' }), { status: 'queued', suppression_reason: null, needs_paper: false });
});
check('optional: opted out is suppressed with the reason', () => {
  const d = P.emailDecision('optional', { emailStatus: 'valid', role: 'owner', optedOut: true });
  assert.strictEqual(d.status, 'suppressed'); assert.strictEqual(d.suppression_reason, 'opted_out'); assert.strictEqual(d.needs_paper, false);
});
check('essential: opt-out does not apply', () => {
  assert.strictEqual(P.emailDecision('essential_association', { emailStatus: 'valid', role: 'owner', optedOut: true }).status, 'queued');
});
check('essential: owner with no email needs the mailed notice', () => {
  const d = P.emailDecision('essential_association', { emailStatus: 'no_email', role: 'owner' });
  assert.strictEqual(d.suppression_reason, 'no_email'); assert.strictEqual(d.needs_paper, true);
});
check('statutory: every owner lot needs the mailed notice, even when emailed', () => {
  const d = P.emailDecision('essential_statutory', { emailStatus: 'valid', role: 'owner' });
  assert.strictEqual(d.status, 'queued'); assert.strictEqual(d.needs_paper, true);
});
check('statutory: one mailed notice per lot (second owner on the same lot is not doubled)', () => {
  assert.strictEqual(P.emailDecision('essential_statutory', { emailStatus: 'valid', role: 'owner', duplicateLot: true }).needs_paper, false);
});
check('statutory: residents are not owed the owner notice', () => {
  assert.strictEqual(P.emailDecision('essential_statutory', { emailStatus: 'valid', role: 'resident' }).needs_paper, false);
});
check('bounced and complained addresses are suppressed with reasons', () => {
  assert.strictEqual(P.emailDecision('optional', { emailStatus: 'valid', bounced: true }).suppression_reason, 'bounced');
  assert.strictEqual(P.emailDecision('optional', { emailStatus: 'valid', complained: true }).suppression_reason, 'complained');
  assert.strictEqual(P.emailDecision('optional', { emailStatus: 'invalid' }).suppression_reason, 'invalid_email');
});
check('excluded lot is never mailed or emailed', () => {
  assert.deepStrictEqual(P.emailDecision('essential_statutory', { emailStatus: 'valid', role: 'owner', excludedLot: true }), { status: 'suppressed', suppression_reason: 'excluded_lot', needs_paper: false });
});
check('duplicate address is skipped', () => {
  assert.strictEqual(P.emailDecision('optional', { emailStatus: 'valid', duplicate: true }).status, 'skipped');
});
check('every suppression reason has a human label', () => {
  for (const r of ['no_email', 'invalid_email', 'bounced', 'complained', 'opted_out', 'duplicate', 'excluded_lot', 'demo_blocked']) assert.ok(P.SUPPRESSION_LABELS[r], r);
});

// ---------------------------------------------------------------- approval
check('community-wide needs approval; targeted small staff send does not', () => {
  assert.deepStrictEqual(P.approvalReasons({ campaign: { scope: 'single_community', audience_filter: {} }, emailRecipients: 3 }), ['community_wide']);
  assert.deepStrictEqual(P.approvalReasons({ campaign: { scope: 'single_community', audience_filter: { streets: ['Oak Ln'] } }, emailRecipients: 3 }), []);
});
check('statutory, AI-prepared, portfolio-wide and over-threshold each require approval', () => {
  const f = { streets: ['Oak Ln'] };
  assert.ok(P.approvalReasons({ campaign: { audience_filter: f, notice_class: 'essential_statutory' } }).includes('statutory_notice'));
  assert.ok(P.approvalReasons({ campaign: { audience_filter: f, prepared_by_persona: 'amanda' } }).includes('ai_prepared'));
  assert.ok(P.approvalReasons({ campaign: { scope: 'all_communities' } }).includes('portfolio_wide'));
  assert.ok(P.approvalReasons({ campaign: { audience_filter: f }, emailRecipients: 51 }).includes('over_threshold'));
  assert.ok(!P.approvalReasons({ campaign: { audience_filter: f }, emailRecipients: 50 }).includes('over_threshold'));
});
check('approval threshold reads the environment, defaults to 50', () => {
  assert.strictEqual(P.approvalThreshold({}), 50);
  assert.strictEqual(P.approvalThreshold({ BROADCAST_APPROVAL_THRESHOLD: '10' }), 10);
});
check('optional broadcasts use the wind-down lifecycle service', () => {
  assert.strictEqual(P.lifecycleServiceFor('optional'), 'broadcast_optional');
  assert.strictEqual(P.lifecycleServiceFor('essential_statutory'), 'correspondence');
});

// ---------------------------------------------------------------- preferences
check('preferences: suppress or email_opt_out is an optional opt-out; paper only flags', () => {
  assert.strictEqual(Prefs.factsFor({ contact: { email_opt_out: true } }).optedOutOptional, true);
  assert.strictEqual(Prefs.factsFor({ prefs: { general_comm_channel: 'suppress' } }).optedOutOptional, true);
  const paper = Prefs.factsFor({ prefs: { general_comm_channel: 'paper' } });
  assert.strictEqual(paper.optedOutOptional, false); assert.strictEqual(paper.prefersPaper, true);
  assert.strictEqual(Prefs.factsFor({ prefs: { optional_categories_opt_out: ['surveys'] }, category: 'surveys' }).optedOutOptional, true);
  assert.strictEqual(Prefs.factsFor({ prefs: { optional_categories_opt_out: ['surveys'] }, category: 'events' }).optedOutOptional, false);
});
check('preferences: a later restore clears a bounce', () => {
  const s = Prefs.addressStatus([{ email: 'A@x.com', kind: 'bounce', occurred_at: '2026-01-01' }, { email: 'a@x.com', kind: 'restore', occurred_at: '2026-02-01' }, { email: 'b@x.com', kind: 'complaint', occurred_at: '2026-01-01' }]);
  assert.strictEqual(s['a@x.com'].bounced, false); assert.strictEqual(s['b@x.com'].complained, true);
});

// ---------------------------------------------------------------- wording + drafts
check('wording: em dash and internal case numbers are flagged', () => {
  assert.deepStrictEqual(P.wordingProblems({ subject: 'Pool — open' }).map((x) => x.code), ['em_dash']);
  assert.deepStrictEqual(P.wordingProblems({ html: '<p>About case #A1234</p>' }).map((x) => x.code), ['internal_reference']);
  assert.deepStrictEqual(P.wordingProblems({ text: 'See DRV-2026 for details' }).map((x) => x.code), ['internal_reference']);
  assert.deepStrictEqual(P.wordingProblems({ text: 'id 0a1b2c3d-1111-4222-8333-444455556666' }).map((x) => x.code), ['internal_reference']);
  assert.deepStrictEqual(P.wordingProblems({ subject: 'Pool opens Saturday', html: '<p>See you there.</p>' }), []);
});
check('draft: body is sanitized and the subject is plain text on save', () => {
  const row = Prep.draftRow({ target_community_id: '00000000-0000-4000-a000-000000000001', notice_class: 'optional', notice_category: 'events',
    subject_template: '<b>Pool</b> opens', body_html_template: '<p onclick="x()">Hi</p><script>alert(1)</script>' });
  assert.strictEqual(row.subject_template, 'Pool opens');
  assert.strictEqual(row.body_html_template, '<p>Hi</p>');
  assert.strictEqual(row.status, 'draft');
});
check('draft: missing association or subject is refused', () => {
  assert.throws(() => Prep.draftRow({ subject_template: 'x', body_html_template: '<p>x</p>' }), (e) => e.code === 'invalid');
});
check('reply-to must be a team mailbox', () => {
  assert.strictEqual(Prep.replyToAllowed('claire@bedrocktx.com', {}), true);
  assert.strictEqual(Prep.replyToAllowed('someone@gmail.com', {}), false);
});

// ---------------------------------------------------------------- preview hash
check('preview hash: stable for the same input, changes with recipients or content', () => {
  const c = { subject_template: 'A', body_html_template: '<p>B</p>', channels: ['email'], audience_filter: {} };
  const rows = [{ channel: 'email', contact_id: 'c1', property_id: 'p1', email: 'a@x.com', status: 'queued' }];
  const h = P.previewHash(c, rows);
  assert.strictEqual(h, P.previewHash({ ...c }, [...rows]));
  assert.notStrictEqual(h, P.previewHash({ ...c, subject_template: 'A2' }, rows));
  assert.notStrictEqual(h, P.previewHash(c, [...rows, { channel: 'email', contact_id: 'c2', email: 'b@x.com', status: 'queued' }]));
  assert.notStrictEqual(h, P.previewHash(c, [{ ...rows[0], status: 'suppressed', suppression_reason: 'opted_out' }]));
  assert.notStrictEqual(h, P.previewHash({ ...c, scheduled_for: '2026-12-10T15:00:00.000Z' }, rows));
});

// ---------------------------------------------------------------- render
check('render: names are escaped, unsubscribe only on optional mail, statutory footer says courtesy copy', () => {
  const comm = { id: 'c', name: 'Oak Hollow', legal_name: 'Oak Hollow HOA' };
  const rec = { id: '11111111-1111-4111-8111-111111111111', recipient_first_name: '<img src=x onerror=alert(1)>', community_name: 'Oak Hollow' };
  const opt = R.renderFor({ subject_template: 'Hi {{recipient_first_name}}', body_html_template: '<p>Hi {{recipient_first_name}}</p>', notice_class: 'optional' }, rec, comm, { base: 'https://portal.example' });
  assert.ok(!opt.html.includes('<img src=x'), 'first name must be escaped in HTML');
  assert.ok(opt.unsubscribe_url && opt.unsubscribe_url.startsWith('https://portal.example/api/broadcast/u/'));
  const stat = R.renderFor({ subject_template: 'Annual meeting', body_html_template: '<p>Notice</p>', notice_class: 'essential_statutory' }, rec, comm, { base: 'https://portal.example' });
  assert.strictEqual(stat.unsubscribe_url, null);
  assert.ok(/courtesy/i.test(stat.html), 'statutory footer names the email a courtesy copy');
});
check('signed links verify and reject tampering', () => {
  const t = R.sign({ r: 'abc' });
  assert.deepStrictEqual(R.verify(t), { r: 'abc' });
  const [b, m] = t.split('.');
  assert.strictEqual(R.verify(`${Buffer.from(JSON.stringify({ r: 'zzz' })).toString('base64url')}.${m}`), null);
  assert.strictEqual(R.verify(`${b}.AAAA`), null);
});

// ---------------------------------------------------------------- sanitizer (F4)
check('sanitizer: scripts, handlers, iframes and javascript: links removed; formatting kept', () => {
  const out = cleanHtml('<h2 style="text-align:center">Hi</h2><p onclick="x()"><b>bold</b> <a href="javascript:alert(1)">x</a> <a href="https://ok.example">ok</a></p><iframe src="https://e"></iframe><script>1</script><img src="data:image/png;base64,AA">');
  assert.ok(!/script|onclick|iframe|javascript:|data:/i.test(out), out);
  assert.ok(out.includes('<b>bold</b>') && out.includes('href="https://ok.example"') && out.includes('text-align:center'), out);
  assert.strictEqual(cleanText('<b>x</b>'), 'x');
});

// ---------------------------------------------------------------- webhook
function svix(secretB64, id, ts, body) { return 'v1,' + crypto.createHmac('sha256', Buffer.from(secretB64, 'base64')).update(`${id}.${ts}.${body}`).digest('base64'); }
check('webhook: valid Svix signature accepted; wrong, stale or missing rejected', () => {
  const sec = Buffer.from('supersecretkey-for-tests').toString('base64');
  const ts = String(Math.floor(Date.now() / 1000)); const body = '{"type":"email.delivered"}';
  const headers = { 'svix-id': 'msg_1', 'svix-timestamp': ts, 'svix-signature': svix(sec, 'msg_1', ts, body) };
  assert.strictEqual(W.verifySignature({ rawBody: body, headers, secret: 'whsec_' + sec }).ok, true);
  assert.strictEqual(W.verifySignature({ rawBody: body + ' ', headers, secret: 'whsec_' + sec }).ok, false);
  assert.strictEqual(W.verifySignature({ rawBody: body, headers, secret: 'whsec_' + sec, nowMs: Date.now() + 3600e3 }).reason, 'stale_timestamp');
  assert.strictEqual(W.verifySignature({ rawBody: body, headers: {}, secret: 'whsec_' + sec }).reason, 'missing_signature_headers');
  assert.strictEqual(W.verifySignature({ rawBody: body, headers, secret: '' }).reason, 'webhook_secret_not_configured');
});
check('webhook: delivered, hard bounce and complaint map to ledger effects', () => {
  assert.strictEqual(W.effectOf({ type: 'email.delivered', data: {} }).patch.status, 'delivered');
  const b = W.effectOf({ type: 'email.bounced', data: { bounce: { type: 'Permanent', message: 'no such user' } } });
  assert.strictEqual(b.patch.status, 'bounced'); assert.strictEqual(b.store, 'bounce');
  assert.strictEqual(W.effectOf({ type: 'email.bounced', data: { bounce: { type: 'Transient' } } }).store, null);
  assert.strictEqual(W.effectOf({ type: 'email.complained', data: {} }).store, 'complaint');
  assert.strictEqual(W.effectOf({ type: 'email.opened', data: {} }), null);
});

// ---------------------------------------------------------------- reply correlation
check('reply correlation: recipient id read from In-Reply-To / References', () => {
  const id = '22222222-2222-4222-8222-222222222222';
  assert.deepStrictEqual(C.recipientIdsFromHeaders({ 'In-Reply-To': `<bc.${id}@bedrocktx.com>` }), [id]);
  assert.deepStrictEqual(C.recipientIdsFromHeaders([{ name: 'References', value: `<a@b> <bc.${id.toUpperCase()}@bedrocktx.com>` }]), [id]);
  assert.deepStrictEqual(C.recipientIdsFromHeaders({ 'In-Reply-To': '<other@x>' }), []);
  assert.strictEqual(C.baseSubject('RE: Fwd: Pool  opens'), 'pool opens');
});
// A fake database: one broadcast copy went to owner@home.com for contact 'con'; the contact's other address is
// alt@home.com and their portal sign-in is portal@home.com.
function corrDb(rows) {
  const tables = {
    email_campaign_recipients: rows,
    contacts: [{ id: 'con', primary_email: 'Alt@Home.com' }],
    portal_users: [{ contact_id: 'con', email: 'portal@home.com', status: 'active' }],
  };
  return { from(t) {
    let data = tables[t] || []; const q = {
      select() { return q; }, in(col, vals) { data = data.filter((r) => vals.includes(r[col])); return q; },
      eq(col, v) { data = data.filter((r) => r[col] === undefined || r[col] === v); return q; },
      neq(col, v) { data = data.filter((r) => r[col] !== v); return q; }, limit() { return q; },
      maybeSingle: async () => ({ data: data[0] || null, error: null }),
      then(res) { return Promise.resolve({ data, error: null }).then(res); },
    }; return q; } };
}
const CID = '33333333-3333-4333-8333-333333333333';
const ROW = { id: CID, campaign_id: 'camp', contact_id: 'con', property_id: 'prop', community_id: 'com', email: 'owner@home.com', channel: 'email' };
const HDR = { 'in-reply-to': `<bc.${CID}@bedrocktx.com>` };
const ANCHOR = { contact_id: 'con', property_id: 'prop', community_id: 'com', related_type: 'email_campaign', related_id: 'camp' };
check('reply correlation: header match from the homeowner (the address it went to, or their own) links', async () => {
  const fn = C.makeCorrelator(corrDb([ROW]));
  for (const from of ['owner@home.com', 'OWNER@home.com', 'alt@home.com', 'portal@home.com']) {
    assert.deepStrictEqual(await fn({ email: { direction: 'inbound', sender_email: from }, headers: HDR }), ANCHOR, from);
  }
  assert.strictEqual(await fn({ email: { direction: 'outbound', sender_email: 'owner@home.com' }, headers: HDR }), null);
});
check('reply correlation: an unrelated sender with a matching header never attaches (Bedrock, neighbour, blank)', async () => {
  const fn = C.makeCorrelator(corrDb([ROW]));
  for (const from of ['staff.person@bedrocktx.com', 'modifications@bedrocktx.com', 'claire@bedrocktx.com', 'neighbour@else.com', '']) {
    assert.strictEqual(await fn({ email: { direction: 'inbound', sender_email: from, subject: 'Re: Pool opens' }, headers: HDR }), null, from || '(blank)');
  }
});
check('reply correlation: forged References naming several copies attach only to the sender own copy', async () => {
  const other = { ...ROW, id: '44444444-4444-4444-8444-444444444444', contact_id: 'victim', email: 'victim@home.com', campaign_id: 'camp' };
  const fn = C.makeCorrelator(corrDb([other, ROW]));
  const hdr = { references: `<bc.${other.id}@bedrocktx.com> <bc.${CID}@bedrocktx.com>` };
  assert.deepStrictEqual(await fn({ email: { direction: 'inbound', sender_email: 'owner@home.com' }, headers: hdr }), ANCHOR);
  assert.strictEqual(await fn({ email: { direction: 'inbound', sender_email: 'attacker@else.com' }, headers: hdr }), null);
});
check('reply correlation: the Drama Creek test links only because the test contact copy went to modifications@', async () => {
  const testRow = { ...ROW, email: 'modifications@bedrocktx.com' };
  const fn = C.makeCorrelator(corrDb([testRow]));
  assert.deepStrictEqual(await fn({ email: { direction: 'inbound', sender_email: 'modifications@bedrocktx.com' }, headers: HDR }), ANCHOR);
  assert.strictEqual(await fn({ email: { direction: 'inbound', sender_email: 'claire@bedrocktx.com' }, headers: HDR }), null);
});

// ---------------------------------------------------------------- batch send
check('batch send: more than 100 refused; unconfigured provider sends nothing', async () => {
  const E = require('../lib/notifications/email');
  await assert.rejects(() => E.sendEmailBatch(new Array(101).fill({ to: 'a@resend.dev', subject: 's', html: 'h' })));
  const saved = { k: process.env.RESEND_API_KEY, f: process.env.RESEND_FROM_EMAIL };
  delete process.env.RESEND_API_KEY; delete process.env.RESEND_FROM_EMAIL;
  try {
    const r = await E.sendEmailBatch([{ to: 'delivered@resend.dev', subject: 's', html: '<p>h</p>' }, { to: '', subject: 's', html: 'h' }]);
    assert.strictEqual(r.ok, false);
    assert.ok(r.results[0].skipped, 'unconfigured provider: skipped, nothing sent');
    assert.strictEqual(r.results[1].ok, false);
  } finally { if (saved.k) process.env.RESEND_API_KEY = saved.k; if (saved.f) process.env.RESEND_FROM_EMAIL = saved.f; }
});
check('headers: CR/LF injection stripped from custom headers', () => {
  const E = require('../lib/notifications/email');
  const h = E.cleanHeaders({ 'Message-ID': '<bc.x@bedrocktx.com>', 'X-Bad': 'a\r\nBcc: evil@x.com' });
  assert.ok(!/[\r\n]/.test(JSON.stringify(Object.values(h))), JSON.stringify(h));
});

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); pass++; console.log('  ✓ ' + name); } catch (e) { fail++; console.log('  ✗ ' + name + '\n      ' + e.message); }
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
