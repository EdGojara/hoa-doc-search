// Payout bank check (Ed 2026-11-29): Stripe's payout bank last 4 must be the bank
// account mapped to operating cash, with charges and payouts enabled. Read-only.
// lib/payments/payout_bank_check.js, GET /api/payments/connect/status.
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const PB = require('../lib/payments/payout_bank_check');

const queue = [];
const t = (name, fn) => queue.push([name, fn]);

const operating = { id: 'ba-1', community_id: 'c', account_nickname: 'Operating Checking', account_last4: '5961', gl_account_number: '1000', is_active: true };
const bank = (last4, extra = {}) => ({ object: 'bank_account', last4, bank_name: 'NEWFIRST', default_for_currency: true, status: 'new', ...extra });

function fakeSupabase({ role = '1000', banks = [operating], fail = null } = {}) {
  const writes = [];
  const from = (table) => {
    const filters = [];
    const b = {
      select() { return b; },
      eq(c, v) { filters.push([c, v]); return b; },
      maybeSingle() { b.single = true; return b; },
      insert() { writes.push(table); return b; }, update() { writes.push(table); return b; }, upsert() { writes.push(table); return b; }, delete() { writes.push(table); return b; },
      then(res) {
        if (fail === table) return res({ data: null, error: { message: 'boom' } });
        if (table === 'community_account_roles') return res({ data: role ? { chart_of_accounts: { account_number: role } } : null, error: null });
        if (table === 'bank_accounts') return res({ data: banks.filter((x) => filters.every(([c, v]) => String(x[c]) === String(v))), error: null });
        return res({ data: null, error: null });
      },
    };
    return b;
  };
  return { from, writes };
}
const stripeWith = (r) => ({ calls: [], async listExternalBankAccounts(id) { this.calls.push(id); return r; } });

t('match: payout bank last 4 = operating account, charges and payouts on', () => {
  const r = PB.comparePayoutBank({ externalAccounts: [bank('5961')], operating, chargesEnabled: true, payoutsEnabled: true });
  assert.strictEqual(r.status, 'match'); assert.strictEqual(r.ok, true); assert.deepStrictEqual(r.reasons, []);
});
t('mismatch is flagged with both last 4s', () => {
  const r = PB.comparePayoutBank({ externalAccounts: [bank('1234')], operating, chargesEnabled: true, payoutsEnabled: true });
  assert.strictEqual(r.status, 'mismatch'); assert.strictEqual(r.ok, false);
  assert.ok(r.reasons[0].includes('1234') && r.reasons[0].includes('5961'));
});
t('a second payout bank that is not operating is a mismatch', () => {
  assert.strictEqual(PB.comparePayoutBank({ externalAccounts: [bank('5961'), bank('9999', { default_for_currency: false })], operating, chargesEnabled: true, payoutsEnabled: true }).status, 'mismatch');
});
t('no payout bank in Stripe, or no operating account mapped: not ok', () => {
  assert.strictEqual(PB.comparePayoutBank({ externalAccounts: [], operating, chargesEnabled: true, payoutsEnabled: true }).status, 'no_payout_bank');
  assert.strictEqual(PB.comparePayoutBank({ externalAccounts: [bank('5961')], operating: null, chargesEnabled: true, payoutsEnabled: true }).status, 'no_operating_account');
  assert.strictEqual(PB.comparePayoutBank({ externalAccounts: [bank('5961')], operating: { ...operating, account_last4: null } }).ok, false);
});
t('matching bank but payouts or charges not enabled: flagged, not ok', () => {
  const r = PB.comparePayoutBank({ externalAccounts: [bank('5961')], operating, chargesEnabled: true, payoutsEnabled: false });
  assert.strictEqual(r.status, 'match'); assert.strictEqual(r.ok, false); assert.ok(r.reasons.some((x) => /payouts/.test(x)));
  assert.strictEqual(PB.comparePayoutBank({ externalAccounts: [bank('5961')], operating, chargesEnabled: false, payoutsEnabled: true }).ok, false);
});
t('only last 4 digits ever leave the check', () => {
  const r = PB.comparePayoutBank({ externalAccounts: [bank('000123456789')], operating: { ...operating, account_last4: '...5961' }, chargesEnabled: true, payoutsEnabled: true });
  assert.strictEqual(r.payout_banks[0].last4, '6789'); assert.strictEqual(r.operating.last4, '5961');
  assert.ok(!JSON.stringify(r).includes('123456789'));
});
t('verify: reads the operating_cash role account, compares, writes nothing', async () => {
  const sb = fakeSupabase({ role: '1001', banks: [{ ...operating, gl_account_number: '1001' }, { ...operating, account_last4: '2222', gl_account_number: '1005' }] });
  const st = stripeWith({ ok: true, data: [bank('5961')] });
  const r = await PB.verifyPayoutBank({ supabase: sb, stripeLib: st }, { communityId: 'c', accountId: 'acct_1', chargesEnabled: true, payoutsEnabled: true });
  assert.strictEqual(r.status, 'match'); assert.strictEqual(r.operating.gl_account_number, '1001');
  assert.deepStrictEqual(st.calls, ['acct_1']); assert.deepStrictEqual(sb.writes, []);
});
t('verify: no role falls back to 1000; an inactive account is ignored', async () => {
  const sb = fakeSupabase({ role: null, banks: [{ ...operating, is_active: false }] });
  const r = await PB.verifyPayoutBank({ supabase: sb, stripeLib: stripeWith({ ok: true, data: [bank('5961')] }) }, { communityId: 'c', accountId: 'a', chargesEnabled: true, payoutsEnabled: true });
  assert.strictEqual(r.status, 'no_operating_account');
});
t('verify: Stripe or database unreadable is "unavailable", never a match', async () => {
  const a = await PB.verifyPayoutBank({ supabase: fakeSupabase(), stripeLib: stripeWith({ ok: false, error: 'x' }) }, { communityId: 'c', accountId: 'a', chargesEnabled: true, payoutsEnabled: true });
  assert.strictEqual(a.status, 'unavailable'); assert.strictEqual(a.ok, false);
  const b = await PB.verifyPayoutBank({ supabase: fakeSupabase({ fail: 'bank_accounts' }), stripeLib: stripeWith({ ok: true, data: [bank('5961')] }) }, { communityId: 'c', accountId: 'a' });
  assert.strictEqual(b.status, 'unavailable');
});
t('stripe.js lists external bank accounts with a GET only; the status route returns payout_bank; the screen shows it', () => {
  const s = fs.readFileSync(path.join(__dirname, '..', 'lib', 'payments', 'stripe.js'), 'utf8');
  const fn = s.slice(s.indexOf('async function listExternalBankAccounts'), s.indexOf('async function findConnectedAccountByCommunity'));
  assert.ok(/stripeGet\(`\/accounts\/\$\{encodeURIComponent\(accountId\)\}\/external_accounts\?object=bank_account/.test(fn));
  assert.ok(!/stripePost|stripeRequest\(/.test(fn));
  const pay = fs.readFileSync(path.join(__dirname, '..', 'api', 'payments.js'), 'utf8');
  const status = pay.slice(pay.indexOf("router.get('/connect/status'"), pay.indexOf("router.get('/connect/portfolio-status'"));
  assert.ok(status.includes('verifyPayoutBank(') && status.includes('payout_bank });'));
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'accounting.html'), 'utf8');
  assert.ok(html.includes('function opPayoutBankRow(pb, kv)') && html.includes("j.payout_bank ? opPayoutBankRow(j.payout_bank, kv) : ''"));
});

(async () => {
  let fail = 0;
  for (const [name, fn] of queue) {
    try { await fn(); console.log(`PASS  ${name}`); }
    catch (e) { fail++; console.log(`FAIL  ${name}\n    ${e.message}`); }
  }
  console.log(fail ? `\n${fail} FAILED` : `\nall ${queue.length} payout bank checks passed`);
  process.exit(fail ? 1 : 0);
})();
