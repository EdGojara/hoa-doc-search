// tests/test_stripe_connect_onboarding.js  (Ed 2026-12-03)
// "Set up online payments": stale sandbox ids replaced only on Stripe's definite
// "no such account" (old id audited first), new accounts prefilled from records,
// never identity or bank data, and the owner-chat entry point registered as a
// setup action that cannot carry fees, terms, launch or payment switches.
'use strict';
const assert = require('assert');
const CO = require('../lib/payments/connect_onboarding');
const S = require('../lib/authorization/owner_chat_save');

let failed = 0;
const results = [];
const t = (name, fn) => results.push((async () => {
  try { await fn(); console.log('PASS ', name); } catch (e) { failed++; console.log('FAIL ', name, '\n   ', e.stack || e.message); }
})());

const CID = 'a0000000-0000-4000-8000-000000000009';
const MGMT = { contact_email: 'info@bedrocktx.com', contact_phone: '(832) 588-2485', address: '1601 Industrial Blvd, Ste 2880, Sugar Land, TX 77478' };
const COMM = { id: CID, name: 'Waterview Estates', legal_name: 'Waterview Estates Owners Association, Inc', hoa_legal_name: 'Waterview Estates Owners Association, Inc.',
  ein: '20-1234567', website_url: 'https://waterviewestates.info', stripe_connected_account_id: 'acct_OLDSANDBOX', stripe_onboarding_status: 'enabled' };

function fakeSupabase(community, log) {
  return {
    from(table) {
      const q = { _t: table, _op: 'select', _patch: null };
      const api = {
        select() { return api; }, eq() { return api; },
        async maybeSingle() { return table === 'communities' ? { data: community, error: null } : { data: MGMT, error: null }; },
        insert(row) { log.push({ table, insert: row }); return Promise.resolve({ error: null }); },
        update(patch) { q._patch = patch; log.push({ table, update: patch }); return { eq: async () => ({ error: null }) }; },
      };
      return api;
    },
  };
}
function fakeStripe({ lookup, declineGroup } = {}) {
  const calls = { updates: [], created: 0, links: 0 };
  return {
    calls,
    isConfigured: () => true,
    retrieveAccountRequirements: async () => lookup || { ok: false, missing: true, error: 'No such account' },
    findConnectedAccountByCommunity: async () => ({ ok: true, account_id: null }),
    createConnectedAccount: async () => { calls.created++; return { ok: true, account_id: 'acct_NEWLIVE' }; },
    updateAccount: async (id, params) => { calls.updates.push(params); const g = Object.keys(params)[0]; return g === declineGroup ? { ok: false, error: 'declined' } : { ok: true }; },
    createAccountLink: async () => { calls.links++; return { ok: true, url: 'https://connect.stripe.com/setup/e/x', expires_at: 1796400000 }; },
  };
}
const allow = async () => ({ allowed: true });

t('prefill from records: legal name, EIN, address c/o Bedrock, phone, MCC, url, support, descriptor', () => {
  const p = CO.prefillFromRecords(COMM, MGMT);
  assert.deepStrictEqual(p.missing, []);
  assert.strictEqual(p.groups.company.name, 'Waterview Estates Owners Association, Inc.');
  assert.strictEqual(p.groups.company.tax_id, '201234567');
  assert.deepStrictEqual(p.groups.company.address, { line1: '1601 Industrial Blvd', line2: 'Ste 2880', city: 'Sugar Land', state: 'TX', postal_code: '77478', country: 'US' });
  assert.strictEqual(p.groups.company.phone, '+18325882485');
  assert.strictEqual(p.groups.business_profile.mcc, '6513');
  assert.strictEqual(p.groups.business_profile.url, 'https://waterviewestates.info');
  assert.strictEqual(p.groups.business_profile.support_email, 'info@bedrocktx.com');
  assert.strictEqual(p.groups.business_profile.support_phone, '+18325882485');
  assert.ok(p.groups.business_profile.product_description.length > 20);
  assert.strictEqual(p.groups.settings.payments.statement_descriptor, 'WATERVIEW ESTATES');
  assert.strictEqual(p.groups.settings.card_payments.statement_descriptor_prefix, 'WATERVIEW');
});

t('prefill never carries identity or bank data, and reports what records lack', () => {
  const p = CO.prefillFromRecords({ name: 'X', ein: '12-34' }, {});
  const flat = JSON.stringify(p.groups);
  for (const k of ['dob', 'ssn', 'id_number', 'representative', 'external_account', 'routing_number', 'account_number', 'individual', 'tos_acceptance', 'person']) assert.ok(!flat.includes(k), k);
  assert.deepStrictEqual(p.missing, ['legal name', 'EIN', 'business address', 'business phone']);
  assert.ok(!p.groups.business_profile.url, 'no website: product description only');
});

t('statement descriptor follows Stripe rules', () => {
  assert.strictEqual(CO.statementDescriptor('Canyon Gate at Cinco Ranch'), 'CANYON GATE AT CINCO R');
  assert.strictEqual(CO.statementDescriptor('Lakes of Pine Forest'), 'LAKES OF PINE FOREST');
  assert.strictEqual(CO.statementDescriptor("O'Neil <*>"), 'O NEIL');
  assert.strictEqual(CO.statementDescriptor('1234'), null);
  assert.strictEqual(CO.parseUsAddress('no comma'), null);
});

t('stale sandbox id: audited first, replaced by a new account, prefilled, link made', async () => {
  const log = []; const st = fakeStripe();
  const r = await CO.startConnectOnboarding({ supabase: fakeSupabase({ ...COMM }, log), stripeLib: st, communityId: CID, returnBase: 'https://x/admin/accounting', performedBy: S.ONBOARDING_ACTOR, mode: 'live', canDo: allow });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.account_id, 'acct_NEWLIVE'); assert.strictEqual(r.replaced_stale_id, 'acct_OLDSANDBOX'); assert.strictEqual(r.created, true);
  const audit = log.findIndex((x) => x.insert && x.insert.action === 'stripe_connected_account_replaced');
  const upd = log.findIndex((x) => x.update);
  assert.ok(audit >= 0 && audit < upd, 'old id audited before the row changes');
  assert.match(log[audit].insert.notes, /acct_OLDSANDBOX/);
  assert.strictEqual(log[audit].insert.performed_by, S.ONBOARDING_ACTOR);
  assert.deepStrictEqual(log[upd].update, { stripe_connected_account_id: 'acct_NEWLIVE', stripe_onboarding_status: 'in_progress', stripe_onboarded_at: null });
  assert.deepStrictEqual(r.prefill.applied.sort(), ['business_profile', 'company', 'settings']);
  assert.strictEqual(r.onboarding_url, 'https://connect.stripe.com/setup/e/x');
});

t('a lookup that fails for any other reason never replaces the stored id', async () => {
  const log = []; const st = fakeStripe({ lookup: { ok: false, error: 'socket hang up', httpStatus: 500 } });
  const r = await CO.startConnectOnboarding({ supabase: fakeSupabase({ ...COMM }, log), stripeLib: st, communityId: CID, returnBase: 'https://x', mode: 'live', canDo: allow });
  assert.strictEqual(r.ok, false); assert.strictEqual(r.status, 502);
  assert.strictEqual(st.calls.created, 0); assert.strictEqual(log.length, 0);
});

t('an existing live account is reused, not re-prefilled', async () => {
  const log = []; const st = fakeStripe({ lookup: { ok: true, charges_enabled: false } });
  const r = await CO.startConnectOnboarding({ supabase: fakeSupabase({ ...COMM }, log), stripeLib: st, communityId: CID, returnBase: 'https://x', mode: 'live', canDo: allow });
  assert.strictEqual(r.ok, true); assert.strictEqual(r.account_id, 'acct_OLDSANDBOX'); assert.strictEqual(r.created, false);
  assert.strictEqual(st.calls.created, 0); assert.strictEqual(st.calls.updates.length, 0); assert.strictEqual(log.length, 0);
});

t('one prefill group Stripe declines does not drop the others', async () => {
  const log = []; const st = fakeStripe({ declineGroup: 'settings' });
  const r = await CO.startConnectOnboarding({ supabase: fakeSupabase({ ...COMM, stripe_connected_account_id: null }, log), stripeLib: st, communityId: CID, returnBase: 'https://x', mode: 'live', canDo: allow });
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(r.prefill.applied.sort(), ['business_profile', 'company']);
  assert.strictEqual(r.prefill.declined[0].group, 'settings');
});

t('a community not taking payments is refused before any Stripe call', async () => {
  const st = fakeStripe();
  const r = await CO.startConnectOnboarding({ supabase: fakeSupabase({ ...COMM }, []), stripeLib: st, communityId: CID, returnBase: 'https://x', mode: 'live', canDo: async () => ({ allowed: false, reason: 'ended' }) });
  assert.strictEqual(r.status, 409); assert.strictEqual(st.calls.created, 0);
});

t('requirements split: identity, bank and terms are the owner\'s; the rest listed separately', () => {
  const s = CO.splitRequirements(['representative.first_name', 'representative.verification.document', 'external_account', 'tos_acceptance.date', 'company.structure', 'business_profile.url', 'owners.dob.day']);
  assert.deepStrictEqual(s.owner_must_provide, ['representative.first_name', 'representative.verification.document', 'external_account', 'tos_acceptance.date', 'owners.dob.day']);
  assert.deepStrictEqual(s.other, ['company.structure', 'business_profile.url']);
});

t('owner-chat action: registered as setup, server-side only, community ids only', async () => {
  const ok = S.checkAction('stripe_connect_onboarding_start', { community_ids: [CID] });
  assert.deepStrictEqual(ok, { ok: true, kind: 'owner_instructed_setup', refs: ['Stripe onboarding'], server: true });
  assert.strictEqual(S.checkAction('stripe_connect_onboarding_start', { community_id: CID }).ok, true);
  for (const extra of [{ fees: 1 }, { payments: true }, { publish: true }, { launch: true }, { enable_payments: true }, { status: 'enabled' }, { terms: 'x' }]) {
    assert.strictEqual(S.checkAction('stripe_connect_onboarding_start', { community_id: CID, ...extra }).ok, false, JSON.stringify(extra));
  }
  assert.strictEqual(S.checkAction('stripe_connect_onboarding_start', { community_ids: [] }).ok, false);
  assert.strictEqual(S.checkAction('stripe_connect_onboarding_start', { community_ids: ['Waterview'] }).ok, false);
  const sb = { from() { throw new Error('database touched'); } };
  assert.match((await S.runSave(sb, 'stripe_connect_onboarding_start', { community_id: CID }, { channel: 'owner_chat', message_uuid: 'm', line_sha256: 'h' })).error, /runs on the server/);
});

t('ops key: HMAC of the service key, constant-time, empty key never matches', () => {
  const k = S.opsKeyFor('svc');
  assert.match(k, /^[0-9a-f]{64}$/);
  assert.strictEqual(S.opsKeyMatches(k, 'svc'), true);
  assert.strictEqual(S.opsKeyMatches(k, 'other'), false);
  assert.strictEqual(S.opsKeyMatches('', ''), false);
  assert.strictEqual(S.opsKeyMatches(undefined, 'svc'), false);
});

t('evidence shape: verified owner_chat line only', () => {
  const ev = { channel: 'owner_chat', session_id: 's', message_uuid: 'm', message_timestamp: '2026-12-03T23:04:52Z', line_sha256: 'a'.repeat(64), quote: 'Start live Stripe onboarding' };
  assert.strictEqual(S.evidenceShapeOk(ev), true);
  assert.strictEqual(S.evidenceShapeOk({ ...ev, channel: 'email' }), false);
  assert.strictEqual(S.evidenceShapeOk({ ...ev, line_sha256: 'h' }), false);
  assert.strictEqual(S.evidenceShapeOk(null), false);
});

t('the onboarding actor is Claude Code, never the owner', () => {
  assert.strictEqual(S.ONBOARDING_ACTOR, "Claude Code, on Ed's verified chat instruction");
  assert.ok(!/@/.test(S.ONBOARDING_ACTOR));
});

Promise.all(results).then(() => { if (failed) { console.log(`\n${failed} failed`); process.exit(1); } console.log('\nall passed'); });
