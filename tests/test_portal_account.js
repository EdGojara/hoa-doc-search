// =============================================================================
// tests/test_portal_account.js  (Ed 2026-12-01, My Account & Payments)
// -----------------------------------------------------------------------------
// GET /api/portal/account (+ /statement, /receipt/:id) through the real
// /api/portal router and its gates:
//   * a forged property_id (someone else's lot) is refused with 403 and leaks
//     nothing; a former owner gets nothing for the sold lot; a renter is refused;
//   * a multi-lot owner sees only their own verified lots and can switch;
//   * balances disabled for the association: nothing financial, fail-closed,
//     statement and receipt refused;
//   * payments disabled: the mailed-check instructions, no Make a Payment link;
//     payments enabled: Make a Payment links to /portal/pay for the selected lot;
//   * the history's final running balance equals the authoritative balance
//     view; a ledger that does not foot shows the error state with no numbers;
//   * homeowner descriptions never carry account numbers, addresses or ids;
//   * a receipt is served only for the caller's own payment on the lot.
//
// Synthetic data only, in-memory database. No network, no credentials.
// Run: node tests/test_portal_account.js   (wired into npm test)
// =============================================================================
'use strict';
process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_KEY = 'test-key-not-a-secret';
process.env.PORTAL_COOKIE_SECRET = 'test-portal-cookie-secret-synthetic';
const assert = require('assert');
const path = require('path');
const crypto = require('crypto');

// ---------------------------------------------------------------- synthetic data
const C_ON = 'comm-pay-on', C_NOPAY = 'comm-pay-off', C_OFF = 'comm-bal-off';
const P_A = 'prop-multi-a01', P_B = 'prop-multi-b02', P_OTHER = 'prop-other-c03', P_SOLD = 'prop-sold-d04',
  P_NP = 'prop-nopay-e05', P_OFF = 'prop-baloff-f06', P_BAD = 'prop-nofoot-g07', P_RENT = 'prop-rent-h08', P_INERT = 'prop-inert-i09';
const ADDR = { [P_A]: '101 Alphamarker Way', [P_B]: '102 Betamarker Way', [P_OTHER]: '103 Othermarker Way', [P_SOLD]: '104 Soldmarker Way',
  [P_NP]: '105 Nopaymarker Way', [P_OFF]: '106 Offmarker Way', [P_BAD]: '107 Badmarker Way', [P_RENT]: '108 Rentmarker Way', [P_INERT]: '109 Inertmarker Way' };
const COMM_OF = { [P_A]: C_ON, [P_B]: C_ON, [P_OTHER]: C_ON, [P_SOLD]: C_ON, [P_NP]: C_NOPAY, [P_OFF]: C_OFF, [P_BAD]: C_ON, [P_RENT]: C_ON, [P_INERT]: C_ON };
const U_MULTI = 'pu-multi', U_OTHER = 'pu-other', U_SELLER = 'pu-seller', U_BUYER = 'pu-buyer', U_NP = 'pu-nopay', U_OFF = 'pu-off', U_BAD = 'pu-bad', U_RENT = 'pu-renter';
const VERIFIED = { verified_at: '2026-11-30T12:00:00Z', verified_by: 'owner@example.test', ledger_through: '2026-11-30' };
const MC = '00000000-0000-0000-0000-000000000001';

const owners = [[P_A, 'c-multi'], [P_B, 'c-multi'], [P_OTHER, 'c-other'], [P_SOLD, 'c-buyer'], [P_NP, 'c-np'], [P_OFF, 'c-off'], [P_BAD, 'c-bad'], [P_INERT, 'c-other']];
const db = {
  communities: [
    { id: C_ON, name: 'Synthetic Pay Association', slug: 'syn-on', hoa_legal_name: 'Synthetic Pay Owners Association', portal_active: true, is_demo: false,
      stripe_connected_account_id: 'acct_synthetic', stripe_onboarding_status: 'enabled', letter_pay_to_name: null, letter_pay_to_address: null,
      portal_module_config: { balance: { status: 'live' }, homeowner_financials: { ...VERIFIED, payments: true }, payment_fees: { card_fee_bps: 350, ach_fee_cents: 295 } } },
    { id: C_NOPAY, name: 'Synthetic Check Association', slug: 'syn-nopay', hoa_legal_name: 'Synthetic Check Owners Association', portal_active: true, is_demo: false,
      stripe_connected_account_id: null, stripe_onboarding_status: null, letter_pay_to_name: null, letter_pay_to_address: 'Synthetic Check Owners Association\nc/o Bedrock Association Management LLC\nPO Box 1992\nRichmond, TX 77406-0050',
      portal_module_config: { balance: { status: 'live' }, homeowner_financials: { ...VERIFIED, payments: false } } },
    { id: C_OFF, name: 'Synthetic Hidden Association', slug: 'syn-off', hoa_legal_name: 'Synthetic Hidden Owners Association', portal_active: true, is_demo: false,
      stripe_connected_account_id: null, portal_module_config: { balance: { status: 'hidden' } } },
  ],
  properties: Object.keys(ADDR).map((id, i) => ({ id, street_address: ADDR[id], lot_number: String(i + 1), vantaca_account_id: '9000000' + (i + 1), trusted_account_number: null, community_id: COMM_OF[id] })),
  contacts: ['c-multi', 'c-other', 'c-seller', 'c-buyer', 'c-np', 'c-off', 'c-bad', 'c-rent'].map((id) => ({ id, full_name: 'Synthetic ' + id }))
    // Verified multi-lot: each of the multi owner's lots has its own account record with the sign-in email
    // (lib/portal/multi_lot_access.js rule 1). The other owner's extra lot has no such link: inert.
    .concat([P_A, P_B].map((pid) => ({ id: 'c-acct-' + pid, full_name: 'Account record', vantaca_account_id: db_acct(pid), primary_email: 'pu-multi@example.test' }))),
  contact_methods: [],
  // A confirmed future rate (a synthetic year far ahead so the test never ages out): upcoming only.
  community_assessment_rate_history: [C_ON, C_OFF].map((cid) => ({ community_id: cid, owner_class: 'homeowner', fiscal_year: 2099, annual_amount_cents: 61500, effective_date: '2099-01-01' })),
  journal_entries: [],
  // A stale snapshot on a lot with ledger rows: the ledger balance wins (resolve_current_ar),
  // the same figure the portal home shows.
  // A lot with only a snapshot (no ledger rows): the snapshot is the balance, as on the portal home.
  owner_ar_snapshots: [{ id: 'snap-a', property_id: P_A, snapshot_date: '2026-06-02', balance_total: 4321.00 },
    { id: 'snap-sold', property_id: P_SOLD, snapshot_date: '2026-06-02', balance_total: 300.00 }],
  homeowner_transactions: [],
  identity_verifications: [],
  ownership_tenures: [
    ...owners.map(([pid]) => ({ id: 't-' + pid, property_id: pid, kind: 'owner', start_date: '2020-01-01', end_date: null })),
    { id: 't-sold-old', property_id: P_SOLD, kind: 'owner', start_date: '2015-01-01', end_date: '2026-06-30' },
  ],
  property_ownerships: [
    ...owners.map(([pid, cid], i) => ({ id: 'o' + i, property_id: pid, contact_id: cid, tenure_id: 't-' + pid, start_date: '2020-01-01', end_date: null })),
    { id: 'o-seller', property_id: P_SOLD, contact_id: 'c-seller', tenure_id: 't-sold-old', start_date: '2015-01-01', end_date: '2026-06-30' },
  ],
  property_residencies: [{ id: 'r-rent', property_id: P_RENT, contact_id: 'c-rent', residency_type: 'renter', start_date: '2025-01-01', end_date: null }],
  portal_users: [
    [U_MULTI, 'c-multi'], [U_OTHER, 'c-other'], [U_SELLER, 'c-seller'], [U_BUYER, 'c-buyer'], [U_NP, 'c-np'], [U_OFF, 'c-off'], [U_BAD, 'c-bad'],
  ].map(([id, cid]) => ({ id, email: id + '@example.test', full_name: 'Synthetic ' + id, role: 'homeowner', status: 'active', contact_id: cid, management_company_id: MC }))
    .concat([{ id: U_RENT, email: 'renter@example.test', full_name: 'Synthetic renter', role: 'renter', status: 'active', contact_id: 'c-rent', management_company_id: MC }]),
  portal_user_properties: [
    [U_MULTI, P_A], [U_MULTI, P_B], [U_OTHER, P_OTHER], [U_OTHER, P_INERT], [U_SELLER, P_SOLD], [U_BUYER, P_SOLD], [U_NP, P_NP], [U_OFF, P_OFF], [U_BAD, P_BAD],
  ].map(([u, p], i) => ({ portal_user_id: u, property_id: p, granted_at: `2025-01-0${(i % 9) + 1}T00:00:00Z`, revoked_at: null })),
  portal_user_residencies: [{ portal_user_id: U_RENT, residency_id: 'r-rent', revoked_at: null }],
  property_enforcement_states: [],
  // Ledger (authoritative views), oldest first by date.
  v_current_owner_ledger: [],
  v_current_owner_balance: [],
  v_current_property_owners: owners.map(([pid, cid]) => ({ property_id: pid, community_id: COMM_OF[pid], street_address: ADDR[pid], owner_contact_id: cid, owner_name: 'Synthetic Owner ' + pid.slice(-3),
    owner_email: cid + '@example.test', owner_phone: '555-0100', owner_mailing_street: '900 Mailmarker Road', owner_mailing_city: 'Sampletown', owner_mailing_state: 'TX', owner_mailing_zip: '77000',
    vantaca_account_id: db_acct(pid), trusted_account_number: null, tenure_id: 't-' + pid })),
  payments: [
    { id: 'pay-own-0001-aaaa', community_id: C_ON, property_id: P_A, contact_id: 'c-multi', portal_user_id: U_MULTI, payment_group_id: 'g1', product_type: 'assessment_payment', fee_type: 'assessment',
      amount_cents: 50000, payment_method_type: 'card', initiated_by: 'homeowner_portal', settlement_state: 'settled', posting_state: 'posted', settled_at: '2026-02-01T15:00:00Z', created_at: '2026-02-01T15:00:00Z',
      confirmation_number: 'BR-SYN-0001', processor_metadata: { method_display: 'visa ending 4242' } },
    { id: 'pay-fee-0001-aaaa', community_id: C_ON, property_id: P_A, contact_id: 'c-multi', portal_user_id: U_MULTI, payment_group_id: 'g1', product_type: 'assessment_payment', fee_type: 'processing_fee',
      amount_cents: 1500, payment_method_type: 'card', settlement_state: 'settled', created_at: '2026-02-01T15:00:00Z' },
    { id: 'pay-prior-0002-bbbb', community_id: C_ON, property_id: P_A, contact_id: 'c-prior-owner', portal_user_id: 'pu-prior', payment_group_id: 'g2', product_type: 'assessment_payment', fee_type: 'assessment',
      amount_cents: 7777, payment_method_type: 'card', initiated_by: 'homeowner_portal', settlement_state: 'settled', posting_state: 'posted', settled_at: '2019-02-01T15:00:00Z', created_at: '2019-02-01T15:00:00Z', confirmation_number: 'BR-SYN-PRIOR' },
  ],
};
function db_acct(pid) { return '9000000' + (Object.keys(ADDR).indexOf(pid) + 1); }

let seq = 0;
function ledger(pid, date, type, desc, cents) {
  seq += 1;
  db.v_current_owner_ledger.push({ id: `l-${String(seq).padStart(4, '0')}`, community_id: COMM_OF[pid], property_id: pid, tenure_id: 't-' + pid, vantaca_account_id: db_acct(pid),
    transaction_date: date, description: desc, txn_type: type, amount_cents: cents, running_balance_cents: null, charge_category: null, created_at: date + 'T00:00:00Z', stamped: true });
}
ledger(P_A, '2026-01-01', 'balance_brought_forward', 'Opening balance 2026-07-31 (Balance Forward - Legal Fees)', 10000);
ledger(P_A, '2026-01-15', 'charge', '2026 Annual Assessment', 50000);
ledger(P_A, '2026-02-01', 'payment', 'Payment received (card)', -50000);
ledger(P_A, '2026-08-01', 'charge', 'Late interest 2026-08-01, 101 Alphamarker Way (Vantaca account 90000001): Late', 1234);
ledger(P_A, '2026-08-05', 'charge', 'NSF fee $35: 101 Alphamarker Way (acct 90000001), returned check 4455', 3500);
ledger(P_A, '2026-08-06', 'charge', 'Legal Fees - Collections: Payment processing (Attorney Inv. 123456)', 2000);
ledger(P_A, '2026-08-07', 'charge', 'Customer requested refund on Acct: 90000001 eCheck (VP) 2026', 900);
ledger(P_A, '2026-09-01', 'adjustment', 'Late interest adjustment', -1234);
ledger(P_B, '2026-01-15', 'charge', '2026 Annual Assessment', 30000);
ledger(P_B, '2026-03-01', 'credit', 'Opening prepaid/credit 3/1/2026', -500);
ledger(P_OTHER, '2026-01-15', 'charge', '2026 Annual Assessment', 44400);
ledger(P_INERT, '2026-01-15', 'charge', '2026 Annual Assessment', 66600);
ledger(P_NP, '2026-01-15', 'charge', '2026 Annual Assessment', 12300);
ledger(P_OFF, '2026-01-15', 'charge', '2026 Annual Assessment', 55500);
ledger(P_BAD, '2026-01-15', 'charge', '2026 Annual Assessment', 10000);
function sumOf(pid) { return db.v_current_owner_ledger.filter((r) => r.property_id === pid).reduce((a, r) => a + r.amount_cents, 0); }
for (const pid of [P_A, P_B, P_OTHER, P_NP, P_OFF, P_INERT]) db.v_current_owner_balance.push({ community_id: COMM_OF[pid], property_id: pid, tenure_id: 't-' + pid, balance_cents: sumOf(pid), most_recent_txn_date: '2026-09-01', txn_count: 1, unstamped_count: 0 });
// The balance view disagrees with the ledger lines for this lot.
db.v_current_owner_balance.push({ community_id: C_ON, property_id: P_BAD, tenure_id: 't-' + P_BAD, balance_cents: 99999, most_recent_txn_date: '2026-01-15', txn_count: 1, unstamped_count: 0 });
const BAL_A = sumOf(P_A), BAL_B = sumOf(P_B);

// ---------------------------------------------------------------- in-memory PostgREST
const FK_TABLE = { property_id: 'properties', community_id: 'communities', tenure_id: 'ownership_tenures', residency_id: 'property_residencies', contact_id: 'contacts' };
function embeds(sel) {
  const out = []; const re = /(\w+)(?:!\w+)?\s*:\s*(\w+)(?:!\w+)?\s*\(/g; let m;
  while ((m = re.exec(sel))) {
    let depth = 1, i = re.lastIndex;
    for (; i < sel.length && depth; i++) { if (sel[i] === '(') depth++; else if (sel[i] === ')') depth--; }
    out.push({ alias: m[1], fk: m[2], inner: sel.slice(re.lastIndex, i - 1) });
    re.lastIndex = i;
  }
  return out;
}
function attach(row, sel) {
  if (!sel || !row) return row;
  const r = { ...row };
  for (const e of embeds(sel)) {
    const t = FK_TABLE[e.fk]; if (!t) continue;
    const hit = (db[t] || []).find((x) => x.id === row[e.fk]) || null;
    r[e.alias] = hit ? attach(hit, e.inner) : null;
  }
  return r;
}
function from(table) {
  const st = { filters: [], sel: '*', one: null, ords: [], off: 0, lim: null };
  const run = () => {
    let rows = (db[table] || []).filter((r) => st.filters.every((f) => f(r)));
    if (st.ords.length) {
      rows = rows.slice().sort((a, b) => {
        for (const o of st.ords) { const x = String(a[o.c]), y = String(b[o.c]); if (x !== y) return (x < y ? -1 : 1) * (o.asc ? 1 : -1); }
        return 0;
      });
    }
    rows = rows.slice(st.off, st.lim == null ? undefined : st.off + st.lim);
    const shaped = rows.map((r) => attach(r, st.sel));
    if (st.one === 'single') return Promise.resolve(shaped.length === 1 ? { data: shaped[0], error: null } : { data: null, error: { message: 'not single' } });
    if (st.one === 'maybe') return Promise.resolve({ data: shaped[0] || null, error: null });
    return Promise.resolve({ data: shaped, error: null });
  };
  const q = new Proxy({}, {
    get(_, k) {
      if (k === 'then') return (ok, bad) => run().then(ok, bad);
      if (k === 'select') return (s) => { st.sel = s || '*'; return q; };
      if (k === 'eq') return (c, v) => { st.filters.push((r) => String(r[c]) === String(v)); return q; };
      if (k === 'is') return (c, v) => { st.filters.push((r) => (v === null ? r[c] == null : r[c] === v)); return q; };
      if (k === 'in') return (c, vs) => { const s = new Set((vs || []).map(String)); st.filters.push((r) => s.has(String(r[c]))); return q; };
      if (k === 'order') return (c, o) => { st.ords.push({ c, asc: !o || o.ascending !== false }); return q; };
      if (k === 'limit') return (n) => { st.lim = n; return q; };
      if (k === 'range') return (a, b) => { st.off = a; st.lim = b - a + 1; return q; };
      if (k === 'single') return () => { st.one = 'single'; return run(); };
      if (k === 'maybeSingle') return () => { st.one = 'maybe'; return run(); };
      if (['insert', 'upsert', 'update', 'delete'].includes(k)) return () => { throw new Error(`write to ${table} attempted: this page must never write`); };
      return () => q; // gte/lte/or/not/...: no-op filter
    },
  });
  return q;
}
let writes = 0;
const fake = { from: (t) => from(t), rpc: async () => { writes += 1; return { data: null, error: null }; }, storage: { from: () => ({}) }, auth: { getUser: async () => ({ data: { user: null }, error: { message: 'no' } }) } };
const stub = (rel, exports) => { const p = require.resolve(path.join(__dirname, '..', rel)); require.cache[p] = { id: p, filename: p, loaded: true, exports }; };
const sbPath = require.resolve('@supabase/supabase-js');
require.cache[sbPath] = { id: sbPath, filename: sbPath, loaded: true, exports: { createClient: () => fake } };
stub('lib/notifications/email.js', { sendEmail: async () => { throw new Error('no email may be sent'); }, isConfigured: () => true });
stub('lib/payments/connected_account_check.js', { checkConnectedAccount: async () => ({ ok: true }), paymentRefusalFor: () => null });
stub('lib/collections/notices.js', { renderPdf: async (html) => Buffer.from('%PDF-synthetic\n' + html) });

const express = require('express');
const portal = require('../api/portal');
const AV = require('../lib/portal/account_view');

function cookieFor(uid) {
  const ts = Date.now().toString();
  const sig = crypto.createHmac('sha256', process.env.PORTAL_COOKIE_SECRET).update(`${uid}.${ts}`).digest('hex');
  return `TRUSTED_PORTAL=${encodeURIComponent(`${uid}.${ts}.${sig}`)}`;
}
let failures = 0;
async function check(name, fn) {
  try { await fn(); console.log(`  PASS  ${name}`); } catch (e) { failures += 1; console.log(`  FAIL  ${name}\n        ${e.message}`); }
}

(async () => {
  const app = express();
  app.use('/api/portal', portal.router);
  const server = app.listen(0); const port = server.address().port;
  const call = async (uid, url) => {
    const r = await fetch(`http://127.0.0.1:${port}${url}`, { headers: { cookie: uid ? cookieFor(uid) : '' } });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch (_) {}
    return { status: r.status, text, json };
  };
  try {
    console.log('\nMy Account & Payments\n');

    console.log('Pure parts (lib/portal/account_view.js)');
    await check('running balance: final figure equals the balance; newest first', async () => {
      const rows = db.v_current_owner_ledger.filter((r) => r.property_id === P_A);
      const h = AV.buildHistory(rows, BAL_A);
      assert.strictEqual(h.reconciled, true);
      assert.strictEqual(h.final_running_cents, BAL_A);
      assert.strictEqual(h.rows[0].running_balance_cents, BAL_A);
      assert.strictEqual(h.rows[h.rows.length - 1].date, '2026-01-01');
    });
    await check('lines that do not foot to the balance: refused, no rows, no numbers', async () => {
      const h = AV.buildHistory([{ amount_cents: 100, transaction_date: '2026-01-01' }], 250);
      assert.strictEqual(h.reconciled, false); assert.deepStrictEqual(h.rows, []); assert.strictEqual(h.final_running_cents, null);
    });
    await check('types: charge, payment, credit, adjustment, balance forward', async () => {
      assert.strictEqual(AV.kindOf({ txn_type: 'charge', amount_cents: 5 }), 'charge');
      assert.strictEqual(AV.kindOf({ txn_type: 'payment', amount_cents: -5 }), 'payment');
      assert.strictEqual(AV.kindOf({ txn_type: 'credit', amount_cents: -5 }), 'credit');
      assert.strictEqual(AV.kindOf({ txn_type: 'charge', amount_cents: -5 }), 'credit');
      assert.strictEqual(AV.kindOf({ txn_type: 'adjustment', amount_cents: -5 }), 'adjustment');
      assert.strictEqual(AV.kindOf({ txn_type: 'payment', amount_cents: 5 }), 'adjustment');
      assert.strictEqual(AV.kindOf({ txn_type: 'balance_brought_forward', amount_cents: 5 }), 'balance_forward');
    });
    await check('descriptions never carry account numbers, addresses, invoice or processor references', async () => {
      for (const r of db.v_current_owner_ledger) {
        const d = AV.homeownerDescription(r);
        assert.ok(!/\d{5,}|alphamarker|vantaca|acct|account|attorney inv|\(VP\)/i.test(d), `leaked: "${d}" from "${r.description}"`);
        assert.ok(!/[–—]/.test(d), 'no long dashes in homeowner text');
      }
      assert.strictEqual(AV.homeownerDescription({ txn_type: 'charge', amount_cents: 1, description: 'Late interest 2026-08-01, 101 Alphamarker Way (Vantaca account 90000001): Late' }), 'Late interest');
      assert.strictEqual(AV.homeownerDescription({ txn_type: 'charge', amount_cents: 1, description: 'NSF fee $35: 101 Alphamarker Way (acct 90000001), returned check 4455' }), 'NSF fee');
      assert.strictEqual(AV.homeownerDescription({ txn_type: 'payment', amount_cents: -1, description: 'Payment received (check #4455)' }), 'Payment received (check #4455)');
    });

    console.log('\nAccess');
    await check('multi-lot owner: both verified lots listed, first selected, others never', async () => {
      const r = await call(U_MULTI, '/api/portal/account');
      assert.strictEqual(r.status, 200, r.text.slice(0, 200));
      assert.deepStrictEqual(r.json.properties.map((p) => p.id).sort(), [P_A, P_B].sort());
      assert.ok(!r.text.includes(P_OTHER) && !r.text.includes(ADDR[P_OTHER]));
    });
    await check('multi-lot owner switches to the second lot: its own balance and history', async () => {
      const r = await call(U_MULTI, `/api/portal/account?property_id=${P_B}`);
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.json.property.id, P_B);
      assert.strictEqual(r.json.balance.balance_cents, BAL_B);
      assert.strictEqual(r.json.history[0].running_balance_cents, BAL_B);
      assert.ok(r.json.properties.find((p) => p.id === P_B).selected);
    });
    await check('forged property_id (another owner\'s lot): 403, nothing about that lot', async () => {
      const r = await call(U_MULTI, `/api/portal/account?property_id=${P_OTHER}`);
      assert.strictEqual(r.status, 403); assert.strictEqual(r.json.error, 'property_not_available');
      assert.ok(!r.text.includes(ADDR[P_OTHER]) && !r.text.includes('44400'));
      for (const sub of ['/statement', '/receipt/pay-own-0001-aaaa']) {
        const x = await call(U_MULTI, `/api/portal/account${sub}?property_id=${P_OTHER}`);
        assert.strictEqual(x.status, 403, `${sub}: ${x.status}`);
      }
    });
    await check('unverified extra lot stays inert: not listed, refused, nothing shown', async () => {
      const r = await call(U_OTHER, '/api/portal/account');
      assert.strictEqual(r.status, 200, r.text.slice(0, 200));
      assert.deepStrictEqual(r.json.properties.map((p) => p.id), [P_OTHER]);
      assert.ok(!r.text.includes(ADDR[P_INERT]));
      const f = await call(U_OTHER, `/api/portal/account?property_id=${P_INERT}`);
      assert.strictEqual(f.status, 403); assert.ok(!f.text.includes(ADDR[P_INERT]) && !f.text.includes('66600'));
    });
    await check('former owner (completed sale): the sold lot is refused and never served', async () => {
      const r = await call(U_SELLER, `/api/portal/account?property_id=${P_SOLD}`);
      assert.strictEqual(r.status, 403); assert.ok(!r.text.includes(ADDR[P_SOLD]));
      const d = await call(U_SELLER, '/api/portal/account');
      assert.strictEqual(d.status, 200); assert.strictEqual(d.json.property, null); assert.ok(!d.text.includes(ADDR[P_SOLD]));
      const b = await call(U_BUYER, `/api/portal/account?property_id=${P_SOLD}`);
      assert.strictEqual(b.status, 200); assert.strictEqual(b.json.property.id, P_SOLD);
    });
    await check('renter and signed-out callers are refused', async () => {
      assert.strictEqual((await call(U_RENT, '/api/portal/account')).status, 403);
      assert.strictEqual((await call(null, '/api/portal/account')).status, 401);
      assert.strictEqual((await call(null, '/api/portal/account/statement')).status, 401);
    });

    console.log('\nAssociation controls');
    await check('balances disabled: the page stays, with property, mail-in instructions and billing contact, and NO financial data', async () => {
      const r = await call(U_OFF, '/api/portal/account');
      assert.strictEqual(r.status, 200);
      const j = r.json;
      assert.strictEqual(j.balance_available, false);
      assert.strictEqual(j.detail, AV.NOT_YET_AVAILABLE);
      // What it shows
      assert.strictEqual(j.property.id, P_OFF); assert.strictEqual(j.property.address, ADDR[P_OFF]);
      assert.strictEqual(j.community.association_name, 'Synthetic Hidden Owners Association');
      assert.ok(j.billing_contact && j.billing_contact.name && j.billing_contact.mailing_address.length, 'billing contact');
      assert.ok(/info@bedrocktx\.com/.test(j.billing_contact.update_note));
      const ins = j.payments.instructions;
      assert.ok(ins && ins.mail_to.length && ins.steps.some((x) => /payable to/i.test(x)) && ins.steps.some((x) => /10 to 15 business days/.test(x)));
      // What it never returns: no balance (not even zero), history, statement, upcoming, receipts, Pay or AutoPay
      for (const k of ['balance', 'history', 'history_final_running_cents', 'receipts', 'upcoming', 'legal_hold', 'shown_through', 'reconciled']) assert.ok(!(k in j), `${k} present`);
      assert.strictEqual(j.statement_available, false);
      assert.strictEqual(j.payments.online, false); assert.strictEqual(j.payments.autopay, false); assert.ok(!('pay_url' in j.payments));
      assert.ok(!r.text.includes('55500') && !r.text.includes('61500') && !/balance_cents|amount_due|running_balance/.test(r.text));
      assert.strictEqual((await call(U_OFF, '/api/portal/account/statement')).status, 403);
      assert.strictEqual((await call(U_OFF, '/api/portal/account/receipt/pay-own-0001-aaaa')).status, 403);
    });
    await check('balances enabled: unchanged (balance, history, statement, Pay as before)', async () => {
      const r = await call(U_MULTI, `/api/portal/account?property_id=${P_A}`);
      assert.strictEqual(r.json.balance_available, true);
      assert.strictEqual(r.json.balance.balance_cents, BAL_A);
      assert.ok(r.json.history.length > 0 && r.json.statement_available === true && r.json.payments.online === true);
    });
    await check('payments disabled: mailed-check instructions, no Make a Payment link', async () => {
      const r = await call(U_NP, '/api/portal/account');
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.json.payments.online, false); assert.ok(!r.json.payments.pay_url);
      const ins = r.json.payments.instructions;
      assert.ok(ins.mail_to.includes('PO Box 1992') && ins.mail_to.includes('Richmond, TX 77406-0050'), JSON.stringify(ins.mail_to));
      assert.ok(ins.steps.some((s) => /payable to/i.test(s)) && ins.steps.some((s) => /account number/i.test(s)) && ins.steps.some((s) => /10 to 15 business days/.test(s)) && ins.steps.some((s) => /coupon/i.test(s)));
      assert.strictEqual(ins.contact.email, 'info@bedrocktx.com'); assert.strictEqual(ins.contact.phone, '(832) 588-2485');
    });
    await check('payments enabled: Make a Payment links to /portal/pay for the selected lot', async () => {
      const r = await call(U_MULTI, `/api/portal/account?property_id=${P_A}`);
      assert.strictEqual(r.json.payments.online, true);
      assert.strictEqual(r.json.payments.pay_url, `/portal/pay?property_id=${P_A}`);
    });

    console.log('\nBalance and history');
    await check('the final running balance equals the authoritative balance', async () => {
      const r = await call(U_MULTI, `/api/portal/account?property_id=${P_A}`);
      assert.strictEqual(r.json.reconciled, true);
      assert.strictEqual(r.json.balance.balance_cents, BAL_A);
      assert.strictEqual(r.json.history_final_running_cents, BAL_A);
      assert.strictEqual(r.json.history[0].running_balance_cents, BAL_A);
      assert.strictEqual(r.json.balance.amount_due_cents, Math.max(0, BAL_A));
      const kinds = new Set(r.json.history.map((h) => h.kind));
      for (const k of ['charge', 'payment', 'adjustment', 'balance_forward']) assert.ok(kinds.has(k), `missing ${k}`);
      assert.ok(!/vantaca|acct|90000001|Alphamarker/i.test(JSON.stringify(r.json.history)));
    });
    await check('a ledger that does not foot: error state, no numbers', async () => {
      const r = await call(U_BAD, '/api/portal/account');
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.json.reconciled, false);
      assert.ok(!('balance' in r.json) && !('history' in r.json));
      assert.ok(!r.text.includes('99999') && !r.text.includes('10000'));
      const s = await call(U_BAD, '/api/portal/account/statement');
      assert.strictEqual(s.status, 409);
    });

    await check('snapshot-only lot: the ledger balance, never the old snapshot', async () => {
      // Ed 2026-12-04: "Do not silently fall back to an old Vantaca balance." The buyer's own ledger has no lines, so the
      // balance is the ledger's $0 for this owner, never the old snapshot's $300 (which dated from the seller's tenure).
      const r = await call(U_BUYER, `/api/portal/account?property_id=${P_SOLD}`);
      assert.notStrictEqual(r.json.balance && r.json.balance.balance_cents, 30000, 'the old snapshot balance is not shown');
      assert.ok(!r.json.balance || r.json.balance.balance_cents === 0 || r.json.balance.balance_cents == null);
      assert.deepStrictEqual(r.json.history, []);
      // The ledger ($0, no lines) and the balance shown now agree, so the statement matches the page (it was refused
      // before only because the snapshot's $300 disagreed with the ledger).
      assert.strictEqual(r.json.statement_available, r.json.balance != null && r.json.balance.balance_cents === 0);
      const a = await call(U_MULTI, `/api/portal/account?property_id=${P_A}`);
      assert.strictEqual(a.json.statement_available, true);
    });
    await check('upcoming assessment: shown separately, not billed, never added to the balance', async () => {
      const r = await call(U_MULTI, `/api/portal/account?property_id=${P_A}`);
      assert.ok(r.json.upcoming, 'no upcoming line');
      assert.strictEqual(r.json.upcoming.amount_cents, 61500); assert.strictEqual(r.json.upcoming.due_date, '2099-01-01');
      assert.strictEqual(r.json.balance.balance_cents, BAL_A);
      assert.ok(!r.json.history.some((h) => h.date.startsWith('2099')));
      const off = await call(U_OFF, '/api/portal/account');
      assert.ok(!('upcoming' in off.json), 'upcoming shown where balances are off');
    });

    console.log('\nStatements and receipts');
    await check('statement: the canonical statement for the caller\'s own lot, clean descriptions', async () => {
      const r = await call(U_MULTI, `/api/portal/account/statement?property_id=${P_A}`);
      assert.strictEqual(r.status, 200, r.text.slice(0, 200));
      assert.ok(r.text.startsWith('%PDF-synthetic'));
      assert.ok(r.text.includes(ADDR[P_A]) && !r.text.includes(ADDR[P_B]));
      assert.ok(!/vantaca account|attorney inv/i.test(r.text));
    });
    await check('receipts: only the caller\'s own payments on the lot', async () => {
      const r = await call(U_MULTI, `/api/portal/account?property_id=${P_A}`);
      assert.deepStrictEqual(r.json.receipts.map((x) => x.confirmation_number), ['BR-SYN-0001']);
      const ok = await call(U_MULTI, `/api/portal/account/receipt/pay-own-0001-aaaa?property_id=${P_A}`);
      assert.strictEqual(ok.status, 200); assert.ok(ok.text.includes('BR-SYN-0001') && ok.text.includes('$15.00'));
      const prior = await call(U_MULTI, `/api/portal/account/receipt/pay-prior-0002-bbbb?property_id=${P_A}`);
      assert.strictEqual(prior.status, 404);
      const wrongLot = await call(U_MULTI, `/api/portal/account/receipt/pay-own-0001-aaaa?property_id=${P_B}`);
      assert.strictEqual(wrongLot.status, 404);
    });
    console.log('\nPortal home: card and header link always shown to owner-class users');
    await check('portal.html: My Account card is always live, first under Your account, shown to owners not renters', async () => {
      const html = require('fs').readFileSync(path.join(__dirname, '..', 'public', 'portal.html'), 'utf8');
      const fnSrc = html.slice(html.indexOf('const MY_ACCOUNT_ROLES'), html.indexOf('const MODULES = ['));
      // eslint-disable-next-line no-new-func
      const showsMyAccount = new Function(fnSrc + '; return showsMyAccount;')();
      for (const role of ['homeowner', 'board_member', 'manager']) assert.strictEqual(showsMyAccount({ user: { role } }), true, role);
      for (const role of ['renter', 'builder', '']) assert.strictEqual(showsMyAccount({ user: { role } }), false, role);
      assert.strictEqual(showsMyAccount({ demo: true, user: {} }), true);
      const mods = html.slice(html.indexOf('const MODULES = ['));
      assert.ok(mods.indexOf("key: 'my_account'") < mods.indexOf("key: 'claire'"), 'card before Ask Claire');
      const card = mods.slice(mods.indexOf("key: 'my_account'"), mods.indexOf("key: 'claire'"));
      assert.ok(/alwaysLive: true/.test(card) && !/configKey/.test(card), 'card does not depend on the balance module');
      assert.ok(/mod\.alwaysLive \? \{ status: 'live' \}/.test(html), 'renderTiles honors alwaysLive');
      assert.ok(/if \(showsMyAccount\(ctx\)\) topRight\.insertBefore\(acctEl/.test(html), 'header link uses the same rule');
    });
    await check('nothing was written', async () => { assert.strictEqual(writes, 0); });
  } finally {
    if (server.closeAllConnections) server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
  console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll My Account & Payments checks passed');
  process.exit(failures ? 1 : 0);
})();
