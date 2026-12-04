// tests/test_portal_access_request.js — first-time registration / no email on file
// (Ed 2026-12-02). Synthetic data, fake Supabase, fake Twilio. No network.
// Run: node tests/test_portal_access_request.js
'use strict';
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://127.0.0.1:9';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
process.env.TWILIO_ACCOUNT_SID = 'ACtest'; process.env.TWILIO_AUTH_TOKEN = 'tok'; process.env.TWILIO_VERIFY_SERVICE_SID = 'VAtest';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const AR = require('../lib/portal/access_request');
const PH = require('../lib/portal/public_host');
const MGMT = require('../lib/company').BEDROCK_MGMT_CO_ID;

let failed = 0;
const t = (name, fn) => Promise.resolve().then(fn).then(() => console.log('  ok  ', name)).catch((e) => { failed++; console.log('  FAIL', name, '\n       ', e.stack || e.message); });

// ---- a small fake Supabase: filters eq/is/in/like/not-in; joins pre-embedded ----
function fakeDb(seed) {
  const db = JSON.parse(JSON.stringify(seed));
  let n = 0;
  return { db, from(table) {
    db[table] = db[table] || [];
    const f = []; let op = 'select'; let payload = null; let single = null; let upsertOpts = null; let lim = null;
    const q = {
      select() { return q; }, order() { return q; }, limit(k) { lim = k; return q; },
      eq(c, v) { f.push((r) => r[c] === v); return q; }, is(c, v) { f.push((r) => (r[c] == null) === (v == null)); return q; },
      in(c, vs) { f.push((r) => vs.includes(r[c])); return q; }, like(c, pat) { const p = pat.replace(/%$/, ''); f.push((r) => String(r[c] || '').startsWith(p)); return q; },
      ilike(c, pat) { const re = new RegExp('^' + pat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*') + '$', 'i'); f.push((r) => re.test(String(r[c] || ''))); return q; },
      or(expr) { const parts = expr.split(',').map((x) => x.split('.eq.')); f.push((r) => parts.some(([c, v]) => String(r[c]) === v)); return q; },
      not(c, o, v) { const vs = v.replace(/[()"]/g, '').split(','); f.push((r) => !vs.includes(r[c])); return q; },
      insert(rows) { op = 'insert'; payload = Array.isArray(rows) ? rows : [rows]; return q; },
      update(p) { op = 'update'; payload = p; return q; },
      upsert(rows, o) { op = 'upsert'; payload = Array.isArray(rows) ? rows : [rows]; upsertOpts = o; return q; },
      maybeSingle() { single = 'maybe'; return q; }, single() { single = 'one'; return q; },
      then(res, rej) {
        let data;
        if (op === 'insert') { data = payload.map((r) => ({ id: r.id || `${table}-${++n}`, ...r })); db[table].push(...data); }
        else if (op === 'update') { data = db[table].filter((r) => f.every((g) => g(r))); data.forEach((r) => Object.assign(r, payload)); }
        else if (op === 'upsert') {
          const keys = upsertOpts.onConflict.split(',');
          data = payload.map((p) => { const ex = db[table].find((r) => keys.every((k) => r[k] === p[k])); if (ex) return Object.assign(ex, p); const row = { id: `${table}-${++n}`, ...p }; db[table].push(row); return row; });
        } else { data = db[table].filter((r) => f.every((g) => g(r))); if (lim) data = data.slice(0, lim); }
        if (single) data = data[0] || null;
        return Promise.resolve({ data, error: null }).then(res, rej);
      },
    };
    return q;
  } };
}

const C_REL = 'aaaaaaaa-0000-4000-8000-000000000001';
const C_HELD = 'aaaaaaaa-0000-4000-8000-000000000002';
const contact = (id, name, phone, email) => ({ id, full_name: name, preferred_name: null, primary_email: email, primary_phone: phone, secondary_phone: null, notification_phone: null });
const own = (pid, c) => ({ property_id: pid, contact_id: c.id, end_date: null, tenure_id: `ten-${pid}`, ownership_tenures: { end_date: null, kind: 'owner' }, contacts: c });
function seed() {
  const pat = contact('c-pat', 'Patricia Q. Sample', '(832) 555-0142', 'old@example.com');
  const llc = contact('c-llc', 'Sample Holdings LLC', '(832) 555-0150', null);
  const nophone = contact('c-np', 'Lee Example', null, null);
  return {
    communities: [
      { id: C_REL, name: 'Released HOA', is_demo: false, management_status: 'active', financials_active: true, portal_module_config: { invitation_release: { released: true, released_by: 'owner@example.com', released_at: '2026-12-01' } } },
      { id: C_HELD, name: 'Held HOA', is_demo: false, management_status: 'active', financials_active: true, portal_module_config: {} },
    ],
    properties: [
      { id: 'p1', community_id: C_REL, street_address: '100 Oak Lane', normalized_address: '100 oak lane', trusted_account_number: '1009001001', vantaca_account_id: null, communities: { name: 'Released HOA' } },
      { id: 'p2', community_id: C_REL, street_address: '200 Elm Street', normalized_address: '200 elm street', trusted_account_number: '1009001002', vantaca_account_id: null, communities: { name: 'Released HOA' } },
      { id: 'p3', community_id: C_HELD, street_address: '300 Pine Court', normalized_address: '300 pine court', trusted_account_number: '1009002003', vantaca_account_id: null, communities: { name: 'Held HOA' } },
      { id: 'p4', community_id: C_REL, street_address: '400 Ash Way', normalized_address: '400 ash way', trusted_account_number: '1009001004', vantaca_account_id: null, communities: { name: 'Released HOA' } },
      { id: 'p5', community_id: C_HELD, street_address: '100 Oak Lane', normalized_address: '100 oak lane', trusted_account_number: '1009002005', vantaca_account_id: null, communities: { name: 'Held HOA' } },
    ],
    property_ownerships: [own('p1', pat), own('p2', llc), own('p3', pat), own('p4', nophone)],
    ownership_change_proposals: [],
    contacts: [pat, llc, nophone],
    contact_methods: [], portal_users: [], portal_user_properties: [], portal_audit_log: [], objectives: [], objective_events: [],
  };
}
// Normalization must match production (entity_resolution) for these test addresses.
const { normalizeAddress } = require('../lib/entity_resolution');

function fakeTwilio(goodCode = '123456') {
  const calls = [];
  return { calls, fetchImpl: async (url, opts) => {
    const body = new URLSearchParams(opts.body || '');
    calls.push({ url, to: body.get('To') });
    if (/VerificationCheck$/.test(url)) return { ok: true, status: 200, text: async () => JSON.stringify({ status: body.get('Code') === goodCode ? 'approved' : 'pending' }) };
    return { ok: true, status: 201, text: async () => JSON.stringify({ status: 'pending' }) };
  } };
}
const form = (o) => ({ name: 'Patricia Sample', address: '100 Oak Lane', account_number: '1009001001', email: 'new@example.com', ...o });

(async () => {
  console.log('portal access requests');

  await t('normalizer agrees with the seeded normalized addresses', () => {
    assert.strictEqual(normalizeAddress('100 Oak Lane, Houston TX').canonical, '100 oak lane');
  });

  await t('validation: honeypot, required fields, email', () => {
    assert.strictEqual(AR.validateRequest(form({ website: 'x' })).error, 'bot');
    assert.strictEqual(AR.validateRequest(form({ account_number: '12' })).error, 'account_number_required');
    assert.strictEqual(AR.validateRequest(form({ email: 'nope' })).error, 'email_invalid');
    assert.strictEqual(AR.validateRequest(form()).ok, true, 'no association is asked for');
    assert.ok(AR.validateRequest(form()).ok);
  });

  await t('name match needs the owner-of-record last name and first name or initial', () => {
    assert.ok(AR.nameMatches('Patricia Sample', 'Patricia Q. Sample'));
    assert.ok(AR.nameMatches('P Sample', 'Patricia Q. Sample'));
    assert.ok(!AR.nameMatches('Sample', 'Patricia Q. Sample'));
    assert.ok(!AR.nameMatches('Robert Sample', 'Patricia Q. Sample'));
    assert.ok(!AR.nameMatches('Patricia Smith', 'Patricia Q. Sample'));
  });

  await t('public information alone (address, no correct account number) never offers a code', async () => {
    const sb = fakeDb(seed());
    const r = await AR.submitRequest(sb, form({ account_number: '99999' }));
    assert.strictEqual(r.route, 'review');
    const o = sb.db.objectives[0];
    assert.strictEqual(o.subject_refs.match.lot_id, null);
    assert.strictEqual(o.subject_refs.match.reasons.length, 1);
    assert.strictEqual(o.owner_persona, 'claire');
    assert.strictEqual(o.accountable_persona, 'amanda');
    assert.ok(o.next_action_due);
    assert.strictEqual(sb.db.portal_users.length, 0);
  });

  await t('address + account number but a different name: review, no code', async () => {
    const sb = fakeDb(seed());
    const r = await AR.submitRequest(sb, form({ name: 'Robert Stranger' }));
    assert.strictEqual(r.route, 'review');
    assert.ok(sb.db.objectives[0].subject_refs.match.reasons.includes('name_not_owner_of_record'));
  });

  await t('entity owner and no phone on file are exceptions for Claire', async () => {
    const sb = fakeDb(seed());
    const a = await AR.submitRequest(sb, form({ name: 'Sample Holdings', address: '200 Elm Street', account_number: '1009001002' }));
    assert.strictEqual(a.route, 'review');
    assert.ok(sb.db.objectives[0].subject_refs.match.reasons.includes('entity_owner'));
    const b = await AR.submitRequest(sb, form({ name: 'Lee Example', address: '400 Ash Way', account_number: '1009001004' }));
    assert.strictEqual(b.route, 'review');
    assert.ok(sb.db.objectives[1].subject_refs.match.reasons.includes('no_phone_on_file'));
  });

  await t('a pending sale is an exception', async () => {
    const s = seed(); s.ownership_change_proposals.push({ id: 'x', property_id: 'p1', status: 'pending' });
    const sb = fakeDb(s);
    assert.strictEqual((await AR.submitRequest(sb, form())).route, 'review');
    assert.ok(sb.db.objectives[0].subject_refs.match.reasons.includes('pending_sale'));
  });

  await t('full match: code goes ONLY to the phone on file; wrong code applies nothing', async () => {
    const sb = fakeDb(seed());
    const tw = fakeTwilio();
    const r = await AR.submitRequest(sb, form({ phone: '7135550199' }), { deps: { fetchImpl: tw.fetchImpl, awaitSend: true } });
    assert.strictEqual(r.route, 'code');
    assert.strictEqual(tw.calls.length, 1, 'the code is texted at submit; the answer is the same either way');
    assert.strictEqual(tw.calls[0].to, '+18325550142', 'the code went to the number on file, not the one typed');
    const bad = await AR.verifyCode(sb, r.request_id, '000000', { deps: { fetchImpl: tw.fetchImpl } });
    assert.strictEqual(bad.ok, false);
    assert.strictEqual(sb.db.portal_users.length, 0);
    assert.strictEqual(sb.db.contacts.find((c) => c.id === 'c-pat').primary_email, 'old@example.com');
  });

  await t('correct code (released association): email added with history, account created, lot granted, audited', async () => {
    const sb = fakeDb(seed());
    const tw = fakeTwilio();
    const r = await AR.submitRequest(sb, form(), { deps: { fetchImpl: tw.fetchImpl, awaitSend: true } });
    const v = await AR.verifyCode(sb, r.request_id, '123456', { deps: { fetchImpl: tw.fetchImpl } });
    assert.ok(v.ok, JSON.stringify(v));
    assert.strictEqual(v.held, false);
    const c = sb.db.contacts.find((x) => x.id === 'c-pat');
    assert.strictEqual(c.primary_email, 'new@example.com');
    const methods = sb.db.contact_methods.filter((m) => m.contact_id === 'c-pat');
    assert.ok(methods.some((m) => m.value === 'old@example.com' && m.is_primary === false), 'old email kept as history');
    assert.ok(methods.some((m) => m.value === 'new@example.com' && m.is_primary === true && m.verified_via === 'sms_code_to_number_on_file'));
    assert.strictEqual(sb.db.portal_users.length, 1);
    assert.strictEqual(sb.db.portal_users[0].email, 'new@example.com');
    assert.deepStrictEqual(sb.db.portal_user_properties.map((g) => g.property_id), ['p1']);
    assert.ok(sb.db.portal_audit_log.some((a) => a.action === 'access_request_verified' && /email_changed_from=old@example.com/.test(a.notes)));
    assert.strictEqual(sb.db.objectives[0].status, 'resolved');
  });

  await t('held association: verified and recorded, waits for the launch release', async () => {
    const sb = fakeDb(seed());
    const tw = fakeTwilio();
    const r = await AR.submitRequest(sb, form({ address: '300 Pine Court', account_number: '1009002003' }), { deps: { fetchImpl: tw.fetchImpl, awaitSend: true } });
    const v = await AR.verifyCode(sb, r.request_id, '123456', { deps: { fetchImpl: tw.fetchImpl } });
    assert.ok(v.ok);
    assert.strictEqual(v.held, true);
    assert.strictEqual(sb.db.objectives[0].status, 'waiting_human');
    assert.strictEqual(sb.db.objectives[0].subject_refs.state, 'verified_waiting_launch');
  });

  await t('staff path needs a recorded non-public fact and an owner of record', async () => {
    const sb = fakeDb(seed());
    const r = await AR.submitRequest(sb, form({ name: 'Lee Example', address: '400 Ash Way', account_number: '1009001004' }));
    assert.strictEqual((await AR.staffApprove(sb, r.request_id, { staffEmail: 'staff@example.com', fact: '' })).error, 'verified_fact_required');
    assert.strictEqual((await AR.staffApprove(sb, r.request_id, { staffEmail: 'staff@example.com', fact: 'Confirmed Oct payment of $615.00 on 10/14', contactId: 'c-pat' })).error, 'not_owner_of_record');
    const ok = await AR.staffApprove(sb, r.request_id, { staffEmail: 'staff@example.com', fact: 'Confirmed Oct payment of $615.00 on 10/14' });
    assert.ok(ok.ok, JSON.stringify(ok));
    assert.ok(sb.db.portal_audit_log.some((a) => /method=staff_verified_fact/.test(a.notes) && /fact=Confirmed Oct payment/.test(a.notes) && a.performed_by === 'staff@example.com'));
    assert.strictEqual((await AR.staffApprove(sb, r.request_id, { staffEmail: 'staff@example.com', fact: 'again and again' })).error, 'already_verified');
  });

  await t('an email already used by another account is refused, not merged', async () => {
    const s = seed(); s.portal_users.push({ id: 'u-other', management_company_id: MGMT, email: 'new@example.com', contact_id: 'c-other', role: 'homeowner', status: 'invited' });
    const sb = fakeDb(s);
    const r = await AR.submitRequest(sb, form({ name: 'Lee Example', address: '400 Ash Way', account_number: '1009001004' }));
    const v = await AR.staffApprove(sb, r.request_id, { staffEmail: 'staff@example.com', fact: 'Confirmed by statement mailing code' });
    assert.strictEqual(v.error, 'email_in_use_by_another_account');
  });

  await t('decline closes the request with the reason', async () => {
    const sb = fakeDb(seed());
    const r = await AR.submitRequest(sb, form({ account_number: '99999' }));
    assert.ok((await AR.decline(sb, r.request_id, { staffEmail: 'staff@example.com', reason: 'Not the owner of record (tenant)' })).ok);
    assert.strictEqual(sb.db.objectives[0].status, 'resolved');
    assert.strictEqual(sb.db.objectives[0].subject_refs.state, 'declined');
  });

  await t('hosts: portal host and redirect host are recognized; return origins only from known hosts', () => {
    assert.ok(PH.isPortalHost('portal.bedrocktxai.com'));
    assert.ok(PH.isPortalHost('PORTAL.bedrocktxai.com:443'));
    assert.ok(PH.isRedirectHost('portal.bedrocktx.com'));
    assert.ok(!PH.isPortalHost('app.bedrocktxai.com'));
    const req = (host) => ({ get: () => host, protocol: 'https', headers: {} });
    assert.strictEqual(PH.homeownerOrigin(req('portal.bedrocktxai.com'), { APP_BASE_URL: 'https://app.bedrocktxai.com' }), 'https://portal.bedrocktxai.com');
    assert.strictEqual(PH.homeownerOrigin(req('evil.example.com'), { APP_BASE_URL: 'https://app.bedrocktxai.com' }), 'https://app.bedrocktxai.com');
    assert.strictEqual(PH.portalLinkBase(req('app.bedrocktxai.com'), { PUBLIC_PORTAL_URL: 'https://portal.bedrocktxai.com' }), 'https://portal.bedrocktxai.com', 'the one config wins');
    assert.strictEqual(PH.portalLinkBase(req('app.bedrocktxai.com'), {}), 'https://portal.bedrocktxai.com', 'homeowner links go to the portal address (Ed 2026-12-04)');
    assert.strictEqual(PH.portalLinkBase(null, {}), 'https://portal.bedrocktxai.com');
    assert.strictEqual(PH.portalLinkBase(req('app.bedrocktxai.com'), {}, { builder: true }), 'https://app.bedrocktxai.com', 'a builder link keeps the request host (builder pages are not on the portal host)');
    assert.strictEqual(PH.portalLinkBase(req('evil.example.com'), {}, { builder: true }), 'https://app.bedrocktxai.com');
    assert.strictEqual(PH.portalLinkBase({ get: () => 'localhost:3000', protocol: 'http' }, {}), 'http://localhost:3000', 'local development keeps its origin');
    assert.strictEqual(PH.portalLinkBase(req('evil.example.com'), { PUBLIC_PORTAL_URL: 'javascript:alert(1)' }).startsWith('https://evil'), false, 'a bad config value is ignored and an unknown host is not trusted for https');
    assert.strictEqual(PH.publicAddress({}), 'portal.bedrocktxai.com');
  });

  await t('portal host serves the portal only (Host-header routing)', () => {
    const route = (path, o = {}) => PH.hostRouting({ host: 'portal.bedrocktxai.com', method: o.method || 'GET', path, originalUrl: path + (o.q || ''), accept: o.accept || 'text/html' }, {}, o.gate || (() => false));
    assert.deepStrictEqual(route('/'), { action: 'rewrite', url: '/portal' });
    assert.deepStrictEqual(route('/', { q: '?demo=1' }), { action: 'rewrite', url: '/portal?demo=1' });
    for (const p of ['/portal', '/portal/account', '/portal/pay', '/portal-login.html', '/portal-register.html', '/board-portal', '/community-map.html', '/pay/abc.def', '/brand.css', '/api/portal/me', '/api/portal/access-request', '/api/board-portal/communities']) {
      assert.deepStrictEqual(route(p), { action: 'next' }, p);
    }
    assert.deepStrictEqual(route('/api/board-motions/portfolio', { gate: () => true }), { action: 'next' }, 'gate-public board APIs are served');
    // staff and internal never on the portal host
    assert.strictEqual(route('/login.html').action, 'redirect');
    assert.strictEqual(route('/login.html').location, 'https://app.bedrocktxai.com/login.html');
    assert.strictEqual(route('/portal-adoption.html').action, 'redirect');
    assert.strictEqual(route('/accounting').action, 'redirect');
    assert.deepStrictEqual(route('/api/portal-admin/communities'), { action: 'not_found' });
    assert.deepStrictEqual(route('/api/portal/staff-enter', { method: 'POST' }), { action: 'not_found' });
    assert.deepStrictEqual(route('/api/portal/mimic/start', { method: 'POST' }), { action: 'not_found' });
    assert.deepStrictEqual(route('/api/payments/webhook', { method: 'POST', gate: () => true }), { action: 'not_found' }, 'the Stripe webhook stays on the app host');
    assert.deepStrictEqual(route('/api/voice/incoming', { method: 'POST', gate: () => true }), { action: 'not_found' });
    // the app host is untouched
    assert.deepStrictEqual(PH.hostRouting({ host: 'app.bedrocktxai.com', method: 'GET', path: '/', originalUrl: '/' }, {}), { action: 'next' });
  });


  await t('the same address in two associations: the account number picks the one lot', async () => {
    const sb = fakeDb(seed());
    const tw = fakeTwilio();
    // 100 Oak Lane exists in both associations (p1 and p5); account 1009001001 is p1's.
    const r = await AR.submitRequest(sb, form(), { deps: { fetchImpl: tw.fetchImpl, awaitSend: true } });
    assert.strictEqual(r.route, 'code');
    assert.strictEqual(sb.db.objectives[0].subject_refs.match.lot_id, 'p1');
    // p5's account with p1's street: the account's lot, but the owner of p5 is not Patricia: review.
    const r2 = await AR.submitRequest(sb, form({ account_number: '1009002005' }));
    assert.strictEqual(r2.route, 'review');
  });

  await t('an account number with the wrong address, or an address with no account match, never matches', async () => {
    const sb = fakeDb(seed());
    const a = await AR.submitRequest(sb, form({ address: '999 Nowhere Road' }));
    assert.strictEqual(a.route, 'review');
    assert.strictEqual(sb.db.objectives[0].subject_refs.match.lot_id, null);
    const b = await AR.submitRequest(sb, form({ address: '100 Elm Street', account_number: '1009001001' }));
    assert.strictEqual(b.route, 'review', 'the account number with another street never matches');
    const c = await AR.submitRequest(sb, form({ address: '100', account_number: '1009001001' }));
    assert.strictEqual(c.route, 'review', 'a house number alone never matches');
  });

  await t('lot code limit: an owner\'s phone gets at most 3 codes an hour', async () => {
    AR._lotSends.clear();
    const sb = fakeDb(seed());
    const tw = fakeTwilio();
    for (let i = 0; i < 4; i++) await AR.submitRequest(sb, form(), { deps: { fetchImpl: tw.fetchImpl, awaitSend: true } });
    assert.strictEqual(tw.calls.length, 3);
    assert.ok(sb.db.objectives[3].subject_refs.match.reasons.includes('code_too_many_codes_for_lot'));
    AR._lotSends.clear();
  });

  // ---- welcome email ----
  const W = require('../lib/portal/welcome_email');
  function fakeSender() { const sent = []; return { sent, send: async (m) => { sent.push(m); return { ok: true, vendor: 'resend', vendor_message_id: `msg-${sent.length}` }; } }; }

  await t('welcome: sent on the grant (released association), first name, confirm-page link, no dashes', async () => {
    process.env.RESEND_FROM_EMAIL = 'Bedrock Association Management <notices@bedrocktx.com>';
    AR._lotSends.clear();
    const sb = fakeDb(seed()); const tw = fakeTwilio(); const mail = fakeSender();
    const r = await AR.submitRequest(sb, form(), { deps: { fetchImpl: tw.fetchImpl, awaitSend: true } });
    const v = await AR.verifyCode(sb, r.request_id, '123456', { deps: { fetchImpl: tw.fetchImpl, sendEmail: mail.send } });
    assert.ok(v.ok && v.welcome && v.welcome.state === 'sent', JSON.stringify(v.welcome));
    assert.strictEqual(mail.sent.length, 1);
    const m = mail.sent[0];
    assert.strictEqual(m.to, 'new@example.com');
    assert.ok(m.text.startsWith('Hi Patricia,'), 'the invitation greeting');
    assert.ok(/portal\.bedrocktxai\.com/.test(m.text) && /expires in seven days/.test(m.text) && /Homeowner Portal/.test(m.subject));
    assert.ok(/\/portal-login\.html\?token=[0-9a-f]{64}/.test(m.text), 'the link opens the confirm page');
    assert.ok(/\(832\) 588-2485/.test(m.text) && /info@bedrocktx\.com/.test(m.text));
    assert.ok(!/[–—]/.test(m.text + m.html), 'no en or em dashes');
    assert.ok(!/claude|\bAI\b|anthropic/i.test(m.text + m.html), 'no AI branding');
    const w = sb.db.objectives[0].subject_refs.welcome;
    assert.strictEqual(w.state, 'sent'); assert.strictEqual(w.message_id, 'msg-1');
    assert.strictEqual(sb.db.portal_magic_links.length, 1);
    assert.strictEqual(sb.db.portal_magic_links[0].purpose, 'invite');
  });

  await t('welcome: resend issues a fresh link, supersedes the old one, audited', async () => {
    const sb = fakeDb(seed()); const mail = fakeSender();
    const r = await AR.submitRequest(sb, form({ name: 'Lee Example', address: '400 Ash Way', account_number: '1009001004' }));
    await AR.staffApprove(sb, r.request_id, { staffEmail: 'staff@example.com', fact: 'Confirmed the October payment amount', sendEmail: mail.send });
    const obj = await AR.loadRequest(sb, r.request_id);
    const again = await W.sendWelcome(sb, obj, { actor: 'staff@example.com', resend: true, sendEmail: mail.send });
    assert.ok(again.ok);
    assert.strictEqual(mail.sent.length, 2);
    assert.strictEqual(sb.db.portal_magic_links.filter((l) => !l.used_at).length, 1, 'only the newest link works');
    assert.strictEqual(sb.db.objectives[0].subject_refs.welcome.attempts, 2);
    assert.ok(sb.db.portal_audit_log.some((a) => a.action === 'welcome_email_resent' && a.performed_by === 'staff@example.com'));
  });

  await t('welcome: held association queues and sends nothing, even on resend', async () => {
    AR._lotSends.clear();
    const sb = fakeDb(seed()); const tw = fakeTwilio(); const mail = fakeSender();
    const r = await AR.submitRequest(sb, form({ address: '300 Pine Court', account_number: '1009002003' }), { deps: { fetchImpl: tw.fetchImpl, awaitSend: true } });
    const v = await AR.verifyCode(sb, r.request_id, '123456', { deps: { fetchImpl: tw.fetchImpl, sendEmail: mail.send } });
    assert.strictEqual(v.welcome.state, 'queued_launch_hold');
    const obj = await AR.loadRequest(sb, r.request_id);
    assert.strictEqual((await W.sendWelcome(sb, obj, { resend: true, sendEmail: mail.send })).state, 'queued_launch_hold');
    assert.strictEqual(mail.sent.length, 0);
    assert.strictEqual((sb.db.portal_magic_links || []).length, 0, 'no sign-in link is even created while held');
  });

  await t('welcome: a sender that is not bedrocktx.com fails visibly, nothing sent', async () => {
    process.env.RESEND_FROM_EMAIL = 'Bedrock <notices@bedrocktx.com.evil.example>';
    const sb = fakeDb(seed()); const mail = fakeSender();
    const r = await AR.submitRequest(sb, form({ name: 'Lee Example', address: '400 Ash Way', account_number: '1009001004' }));
    const v = await AR.staffApprove(sb, r.request_id, { staffEmail: 'staff@example.com', fact: 'Confirmed the October payment amount', sendEmail: mail.send });
    assert.strictEqual(v.welcome.state, 'not_sent');
    assert.strictEqual(v.welcome.error, 'sender_not_bedrock');
    assert.strictEqual(sb.db.objectives[0].subject_refs.welcome.error, 'sender_not_bedrock');
    assert.strictEqual(mail.sent.length, 0);
    process.env.RESEND_FROM_EMAIL = 'Bedrock Association Management <notices@bedrocktx.com>';
  });

  await t('sender policy: Bedrock verified domains only (portal@bedrocktxai.com allowed)', () => {
    const SP = require('../lib/email/sender_policy');
    assert.ok(SP.isBedrockSender('Bedrock Association Management <portal@bedrocktxai.com>'));
    assert.ok(SP.isBedrockSender('notices@bedrocktx.com'));
    for (const bad of ['notices@gmail.com', 'x@bedrocktxai.com.evil.example', 'x@evilbedrocktx.com', 'x@mail.bedrocktx.com', '', null, 'Bedrock <>']) assert.ok(!SP.isBedrockSender(bad), String(bad));
  });

  await t('demo guard exception: only when every recipient is a Resend test address', () => {
    const { resendTestRecipient } = require('../lib/demo/outbound_guard');
    assert.ok(resendTestRecipient('delivered@resend.dev'));
    assert.ok(resendTestRecipient(['delivered@resend.dev', 'bounced@resend.dev']));
    for (const bad of ['bob@dramacreekhoa.demo', ['delivered@resend.dev', 'real@example.com'], 'x@resend.dev.evil.com', 'x@notresend.dev', '', null]) assert.ok(!resendTestRecipient(bad), JSON.stringify(bad));
  });

  await t('welcome greeting: an entity or unknown name gets a neutral Hello,', () => {
    assert.ok(W.renderWelcome({ personName: 'Lennar Homes of Texas', associationName: 'X', email: 'a@b.co', link: 'https://x' }).text.startsWith('Hello,\n'));
    assert.ok(W.renderWelcome({ personName: null, associationName: 'X', email: 'a@b.co', link: 'https://x' }).text.startsWith('Hello,\n'));
  });

  await t('welcome delivery status asks Resend on demand', async () => {
    const d = await W.deliveryStatus('msg-1', { env: { RESEND_API_KEY: 'k' }, fetchImpl: async () => ({ ok: true, json: async () => ({ last_event: 'delivered' }) }) });
    assert.strictEqual(d.last_event, 'delivered');
    assert.strictEqual((await W.deliveryStatus('msg-1', { env: {} })).error, 'not_configured');
  });

  await t('portal.bedrocktx.com redirects: root, /public, deep paths; sign-in token kept', () => {
    const env = {};
    assert.deepStrictEqual(PH.redirectFor('portal.bedrocktx.com', '/', env), { status: 301, location: 'https://portal.bedrocktxai.com/' });
    assert.strictEqual(PH.redirectFor('portal.bedrocktx.com', '/public', env).location, 'https://portal.bedrocktxai.com/');
    assert.strictEqual(PH.redirectFor('portal.bedrocktx.com', '/public/login?ReturnUrl=%2Fpublic%2Faccount', env).location, 'https://portal.bedrocktxai.com/');
    assert.strictEqual(PH.redirectFor('portal.bedrocktx.com', '/account/statements/123', env).location, 'https://portal.bedrocktxai.com/');
    assert.strictEqual(PH.redirectFor('portal.bedrocktx.com', '/portal-login.html?token=abc', env).location, 'https://portal.bedrocktxai.com/portal-login.html?token=abc');
    assert.strictEqual(PH.redirectFor('portal.bedrocktx.com', '/portal-register.html', env).location, 'https://portal.bedrocktxai.com/portal-register.html');
    assert.strictEqual(PH.redirectFor('portal.bedrocktx.com', '/portal/account', env).location, 'https://portal.bedrocktxai.com/portal/account');
    assert.strictEqual(PH.redirectFor('portal.bedrocktxai.com', '/', env), null, 'the portal host itself is served, not redirected');
    assert.strictEqual(PH.redirectFor('app.bedrocktxai.com', '/', env), null, 'the app host is untouched');
    assert.strictEqual(PH.redirectFor('portal.bedrocktx.com', '/', { PORTAL_REDIRECT_STATUS: '302' }).status, 302);
  });

  await t('routes are public, rate limited, no association list, and the login page links to the request form', () => {
    const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    assert.ok(server.includes('/^\\/api\\/portal\\/access-request(\\/send-code|\\/verify)?$/'));
    assert.ok(!/access-request\\?\/associations/.test(server), 'no public association list');
    assert.ok(server.includes('/^\\/portal-register\\.html$/'));
    const ri = server.indexOf('PH.hostRouting(');
    assert.ok(ri > 0 && ri < server.indexOf('express.json()(req, res, next)'), 'the portal.bedrocktx.com redirect runs first');
    const portal = fs.readFileSync(path.join(__dirname, '..', 'api', 'portal.js'), 'utf8');
    assert.ok(!portal.includes("router.get('/access-request/associations'"), 'no association list route');
    const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'portal-register.html'), 'utf8');
    assert.ok(!/id="assoc"|associations/.test(page), 'the page has no association field or list');
    for (const r of ["router.post('/access-request',", "router.post('/access-request/send-code'", "router.post('/access-request/verify'"]) {
      const i = portal.indexOf(r); assert.ok(i > 0, r);
      assert.ok(/_consumeRateLimit\(/.test(portal.slice(i, i + 500)), `${r} is rate limited`);
    }
    assert.ok(/function _clientIp\(req\)[\s\S]{0,200}true-client-ip[\s\S]{0,40}cf-connecting-ip/.test(portal), 'rate limits key on the Cloudflare client address');
    assert.ok(!/access_(request|code):ip:\$\{req\.ip/.test(portal), 'no access-request limit keyed on req.ip');
    const login = fs.readFileSync(path.join(__dirname, '..', 'public', 'portal-login.html'), 'utf8');
    assert.ok(login.includes('href="/portal-register.html"'));
  });

  if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
  console.log('\nall passed');
})();
