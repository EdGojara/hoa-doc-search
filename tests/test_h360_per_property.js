// tests/test_h360_per_property.js  (Ed 2026-12-01)
// "The homeowner is the contact and relationship record. The lot is the accounting,
// assessment and compliance record. ... Each property has its own account, and a
// credit on one property does not offset a delinquency on another."
//
// THE SCAR. Homeowner 360 assembled every lot on a contact into one record: one
// summed balance (a credit on one lot netted against a balance on another), one
// activity list, one violation list, one AI recap. The shared lookups every teammate
// uses (Amanda, Kat, Miranda, Annie, Reese, Darby) read that same assembly, so they
// answered with the combined number too.
//
// These checks run the real 360 assembly and router, and the real shared lookup,
// against an in-memory Supabase (synthetic fixtures; no network, no database):
//   single-property owner, two lots in one association, lots in two associations,
//   an unverified same-name / same-email record, an ownership change (seller and
//   buyer each see only their own period), and a credit that never offsets.
const assert = require('assert');
process.env.SUPABASE_URL = 'http://localhost:1'; process.env.SUPABASE_KEY = 'test-key';

// ── synthetic fixtures ─────────────────────────────────────────────────────
const CM_A = 'aaaaaaaa-0000-4000-8000-00000000000a';
const CM_B = 'bbbbbbbb-0000-4000-8000-00000000000b';
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const C = { single: id(1), multi: id(2), cross: id(3), twin: id(4), seller: id(5), buyer: id(6) };
const P = { single: id(11), m1: id(12), m2: id(13), x1: id(14), x2: id(15), twin: id(16), sold: id(17) };
const T = { single: id(21), m1: id(22), m2: id(23), x1: id(24), x2: id(25), twin: id(26), seller: id(27), buyer: id(28) };
const prop = (pid, addr, cm) => ({ id: pid, street_address: addr, unit: null, community_id: cm, communities: { name: cm === CM_A ? 'Alpha Creek' : 'Beta Lakes' } });
const own = (cid, pid, addr, cm, tid, start, end = null, source = 'import_alpha') => ({ contact_id: cid, property_id: pid, tenure_id: tid, is_primary: true, start_date: start, end_date: end, source, properties: prop(pid, addr, cm) });
const led = (pid, tid, date, desc, type, cat, cents, n) => ({ id: `${pid.slice(-4)}-${n}`, property_id: pid, tenure_id: tid, community_id: CM_A, transaction_date: date, description: desc, txn_type: type, charge_category: cat, amount_cents: cents, created_at: date + 'T00:00:00Z', running_balance_cents: null });

let DB;
function resetDb() {
  DB = {
    contacts: [
      { id: C.single, full_name: 'Sam Single', primary_email: 'sam@example.test', primary_phone: '(555) 000-0001' },
      { id: C.multi, full_name: 'Pat Example', primary_email: 'pat@example.test', primary_phone: '(555) 000-0002' },
      { id: C.cross, full_name: 'Casey Cross', primary_email: 'casey@example.test', primary_phone: '(555) 000-0003', data_verified_at: '2026-10-01T00:00:00Z', verified_source: 'owner call' },
      // A DIFFERENT owner record that shares the name and email with Pat: possible match only.
      { id: C.twin, full_name: 'Pat Example', primary_email: 'pat@example.test', primary_phone: '(555) 999-0004' },
      { id: C.seller, full_name: 'Sally Seller', primary_email: 'sally@example.test', primary_phone: '(555) 000-0005' },
      { id: C.buyer, full_name: 'Bob Buyer', primary_email: 'bob@example.test', primary_phone: '(555) 000-0006' },
    ],
    property_ownerships: [
      own(C.single, P.single, '1 Single Way', CM_A, T.single, '2019-01-01'),
      own(C.multi, P.m1, '10 First Court', CM_A, T.m1, '2022-07-01'),
      own(C.multi, P.m2, '20 Second Drive', CM_A, T.m2, '2020-11-01'),
      own(C.cross, P.x1, '3000 Alpha Lane', CM_A, T.x1, '2018-05-01'),
      own(C.cross, P.x2, '4000 Beta Road', CM_B, T.x2, '2021-03-01'),
      own(C.twin, P.twin, '50 Twin Street', CM_B, T.twin, '2017-01-01'),
      own(C.seller, P.sold, '60 Sold Circle', CM_A, T.seller, '2020-01-01', '2026-08-15', 'import_alpha'),
      own(C.buyer, P.sold, '60 Sold Circle', CM_A, T.buyer, '2026-08-16', null, 'ownership_proposal'),
    ].map((o) => ({ ...o, contacts: null })),
    ownership_tenures: [
      { id: T.seller, property_id: P.sold, kind: 'owner', start_date: '2020-01-01', end_date: '2026-08-15', vantaca_account_id: '900001', origin: 'backfill_current', created_by_proposal_id: null },
      { id: T.buyer, property_id: P.sold, kind: 'owner', start_date: '2026-08-16', end_date: null, vantaca_account_id: null, origin: 'proposal', created_by_proposal_id: id(99) },
      { id: T.m1, property_id: P.m1, kind: 'owner', start_date: '2022-07-01', end_date: null, created_by_proposal_id: null },
      { id: T.m2, property_id: P.m2, kind: 'owner', start_date: '2020-11-01', end_date: null, created_by_proposal_id: null },
    ],
    // Current-owner ledgers, one per lot (the v_current_owner_* views).
    v_current_owner_ledger: [
      led(P.single, T.single, '2026-01-01', 'Annual Assessment', 'charge', 'assessment', 100000, 1),
      led(P.single, T.single, '2026-02-01', 'Payment', 'payment', 'payment', -90000, 2),
      // Lot 1: a CREDIT of $80 (prepaid)
      led(P.m1, T.m1, '2026-07-31', 'Opening balance (Prepaid)', 'balance_brought_forward', 'payment', -8000, 1),
      // Lot 2: OWES $250
      led(P.m2, T.m2, '2026-01-01', 'Annual Assessment', 'charge', 'assessment', 142500, 1),
      led(P.m2, T.m2, '2026-02-01', 'Payment', 'payment', 'payment', -125000, 2),
      led(P.m2, T.m2, '2026-03-01', 'Late fee', 'charge', 'late_fee', 2500, 3),
      led(P.m2, T.m2, '2026-04-01', 'Courtesy credit', 'credit', 'credit', -1000, 4),
      led(P.m2, T.m2, '2026-05-01', 'Interest', 'charge', 'interest', 6000, 5),
      led(P.x1, T.x1, '2026-01-01', 'Annual Assessment', 'charge', 'assessment', 50000, 1),
      led(P.x2, T.x2, '2026-01-01', 'Annual Assessment', 'charge', 'assessment', 70000, 1),
      led(P.twin, T.twin, '2026-01-01', 'Annual Assessment', 'charge', 'assessment', 99900, 1),
      led(P.sold, T.buyer, '2026-09-01', 'Prorated Assessment', 'charge', 'assessment', 30000, 1),
    ],
    v_current_owner_balance: [],
    // The seller's period on the sold lot (homeowner_transactions): one committed row, one in a pending batch.
    homeowner_transactions: [
      { id: 'ht-s1', source_batch_id: 'b-ok', tenure_id: T.seller, property_id: P.sold, transaction_date: '2026-06-01', description: 'Annual Assessment', txn_type: 'charge', charge_category: 'assessment', amount_cents: 40000, created_at: '2026-06-01T00:00:00Z' },
      { id: 'ht-s2', source_batch_id: 'b-ok', tenure_id: T.seller, property_id: P.sold, transaction_date: '2026-08-10', description: 'Closing payoff', txn_type: 'payment', charge_category: 'payment', amount_cents: -40000, created_at: '2026-08-10T00:00:00Z' },
      { id: 'ht-s3', source_batch_id: 'b-pending', tenure_id: T.seller, property_id: P.sold, transaction_date: '2026-08-12', description: 'Not live', txn_type: 'charge', charge_category: 'other', amount_cents: 777, created_at: '2026-08-12T00:00:00Z' },
    ],
    transaction_upload_batches: [{ id: 'b-ok', status: 'committed' }, { id: 'b-pending', status: 'pending' }],
    v_former_owner_ledger_balances: [{ tenure_id: T.seller, property_id: P.sold, vantaca_account_id: '900001', balance_cents: 0, most_recent_txn_date: '2026-08-10' }],
    violations: [
      { id: 'v-m2', property_id: P.m2, current_stage: 'courtesy_1', opened_at: '2026-09-01T00:00:00Z', resolved_at: null, primary_category_id: 'cat-trash' },
      { id: 'v-m1', property_id: P.m1, current_stage: 'cured', opened_at: '2026-06-01T00:00:00Z', resolved_at: '2026-06-20T00:00:00Z', primary_category_id: 'cat-lawn' },
      { id: 'v-sold-seller', property_id: P.sold, current_stage: 'cured', opened_at: '2026-03-01T00:00:00Z', resolved_at: '2026-03-20T00:00:00Z', primary_category_id: 'cat-lawn' },
      { id: 'v-sold-buyer', property_id: P.sold, current_stage: 'courtesy_1', opened_at: '2026-09-10T00:00:00Z', resolved_at: null, primary_category_id: 'cat-trash' },
    ],
    enforcement_categories: [{ id: 'cat-trash', label: 'Trash cans' }, { id: 'cat-lawn', label: 'Lawn' }],
    interactions: [
      { id: 'i-m1', type: 'letter_courtesy_1', direction: 'outbound', subject: 'Lawn notice for lot 1', property_id: P.m1, contact_id: C.multi, created_at: '2026-06-02T00:00:00Z' },
      { id: 'i-m2', type: 'email_inbound', direction: 'inbound', subject: 'Complaint about lot 2 neighbor', property_id: P.m2, contact_id: C.multi, created_at: '2026-09-05T00:00:00Z' },
      { id: 'i-home', type: 'internal_note', direction: 'internal', subject: 'Prefers email', content: 'Prefers email', property_id: null, contact_id: C.multi, created_at: '2026-10-01T00:00:00Z' },
      { id: 'i-sold-seller', type: 'letter_courtesy_1', direction: 'outbound', subject: 'Seller-period notice', property_id: P.sold, contact_id: C.seller, created_at: '2026-03-02T00:00:00Z' },
      { id: 'i-sold-buyer', type: 'letter_courtesy_1', direction: 'outbound', subject: 'Buyer-period notice', property_id: P.sold, contact_id: C.buyer, created_at: '2026-09-11T00:00:00Z' },
    ],
    email_messages: [
      { direction: 'inbound', subject: 'Question about lot 2', received_at: '2026-09-06T00:00:00Z', resolved_property_id: P.m2, resolved_contact_id: C.multi },
      { direction: 'inbound', subject: 'General hello', received_at: '2026-10-02T00:00:00Z', resolved_property_id: null, resolved_contact_id: C.multi },
    ],
    account_attachments: [{ id: 'att-m2', property_id: P.m2, kind: 'photo', file_path: 'x/m2.jpg', captured_at: '2026-09-02T00:00:00Z' }],
    identity_verifications: [], portal_users: [], portal_user_properties: [],
    ar_account_collections: [{ property_id: P.m2, collection_status: 'late_notice', status_since: '2026-06-01' }],
    property_enforcement_states: [], payment_plans: [], pool_access: [], inspection_photos: [], email_attachments: [],
    property_observations: [], home_sales: [{ id: 'hs1', property_id: P.sold, status: 'closed', closing_date: '2026-08-15', seller_name: 'Sally Seller', buyer_name: 'Bob Buyer', seller_final_balance_cents: 0, created_at: '2026-08-01' }],
    homeowner_calls: [], user_profiles: [],
  };
  // Balances = SUM of each lot's own ledger (what the real view does).
  const byLot = {};
  for (const r of DB.v_current_owner_ledger) (byLot[r.property_id] = byLot[r.property_id] || { property_id: r.property_id, tenure_id: r.tenure_id, community_id: CM_A, balance_cents: 0, most_recent_txn_date: null, txn_count: 0 });
  for (const r of DB.v_current_owner_ledger) { const b = byLot[r.property_id]; b.balance_cents += r.amount_cents; b.txn_count += 1; if (!b.most_recent_txn_date || r.transaction_date > b.most_recent_txn_date) b.most_recent_txn_date = r.transaction_date; }
  DB.v_current_owner_balance = Object.values(byLot);
  // owners of each lot (embedded contact names for ownership history)
  DB.property_ownerships.forEach((o) => { const c = DB.contacts.find((x) => x.id === o.contact_id); o.contacts = c ? { full_name: c.full_name } : null; });
}

// ── in-memory Supabase ─────────────────────────────────────────────────────
const READS = [];
const likeRe = (v) => new RegExp('^' + String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*') + '$', 'i');
function orFilter(expr) {
  const parts = String(expr).split(/,(?![^()]*\))/).map((p) => p.trim()).filter(Boolean);
  const tests = parts.map((p) => {
    const m = p.match(/^([a-z_0-9]+)\.(eq|ilike|is|in)\.(.*)$/i);
    if (!m) return () => false;
    const [, col, op, val] = m;
    if (op === 'eq') return (r) => String(r[col]) === val;
    if (op === 'is') return (r) => (r[col] == null) === (val === 'null');
    if (op === 'in') { const vs = val.replace(/^\(|\)$/g, '').split(','); return (r) => vs.includes(String(r[col])); }
    const re = likeRe(val); return (r) => r[col] != null && re.test(String(r[col]));
  });
  return (r) => tests.some((t) => t(r));
}
let seq = 0;
function from(table) {
  const st = { op: 'select', filters: [], payload: null, range: null };
  const match = () => (DB[table] || []).filter((r) => st.filters.every((f) => f(r)));
  async function exec() {
    if (st.op === 'insert') {
      const rows = (Array.isArray(st.payload) ? st.payload : [st.payload]).map((p) => ({ id: 'new-' + (++seq), created_at: new Date().toISOString(), ...p }));
      (DB[table] = DB[table] || []).push(...rows); return { data: rows, error: null };
    }
    READS.push(table);
    let rows = match();
    if (st.range) rows = rows.slice(st.range[0], st.range[1] + 1);
    return { data: rows.map((r) => ({ ...r })), error: null };
  }
  const one = () => exec().then(({ data, error }) => ({ data: Array.isArray(data) ? (data[0] || null) : data, error }));
  const q = {
    select() { return q; },
    insert(p) { st.op = 'insert'; st.payload = p; return q; },
    eq(c, v) { st.filters.push((r) => r[c] === v); return q; },
    neq(c, v) { st.filters.push((r) => r[c] !== v); return q; },
    is(c, v) { st.filters.push((r) => (r[c] === undefined ? null : r[c]) === v); return q; },
    in(c, vs) { st.filters.push((r) => vs.includes(r[c])); return q; },
    not(c, op, v) { if (op === 'is' && v === null) st.filters.push((r) => r[c] != null); return q; },
    or(expr) { st.filters.push(orFilter(expr)); return q; },
    ilike(c, v) { const re = likeRe(v); st.filters.push((r) => r[c] != null && re.test(String(r[c]))); return q; },
    gte(c, v) { st.filters.push((r) => String(r[c]) >= String(v)); return q; },
    lte(c, v) { st.filters.push((r) => String(r[c]) <= String(v)); return q; },
    order() { return q; }, limit() { return q; },
    range(a, b) { st.range = [a, b]; return q; },
    maybeSingle: one, single: one,
    then(res, rej) { return exec().then(res, rej); },
  };
  return q;
}
const stub = (rel, exports) => { const p = require.resolve(rel); require.cache[p] = { id: p, filename: p, loaded: true, exports }; };
stub('@supabase/supabase-js', { createClient: () => ({
  auth: { getUser: async () => ({ data: { user: null }, error: { message: 'no session' } }) },
  from, rpc: async () => ({ data: null, error: { message: 'no rpc in test' } }),
  storage: { from: () => ({ createSignedUrl: async () => ({ data: { signedUrl: 'https://signed.example/x' }, error: null }) }) },
}) });
// ACC cases by lot address; amenity gate; the AI call (captured, never sent).
stub('../lib/acc/address_cases', { accCasesForAddress: async (_sb, { address }) => (address === '20 Second Drive' ? [{ id: 'acc-m2', status: 'decided', decision_type: 'approved', project_summary: 'Fence on lot 2', created_at: '2026-04-01' }] : []) });
stub('../lib/ar/amenity_access', { evaluateAmenityAccess: async () => ({ allowed: true }) });
const AI_CALLS = [];
class FakeAnthropic { constructor() { this.messages = { create: async (req) => { AI_CALLS.push(req); return { content: [{ text: 'briefing' }] }; } }; } }
stub('../lib/ai/anthropic', FakeAnthropic);

const H = require('../api/homeowner_360');
const L = require('../lib/lookups');
const Pr = require('../lib/lookups/principal');
const Lots = require('../lib/homeowner/lots');
const express = require('express');

let passed = 0; let failed = 0;
const check = async (name, fn) => {
  resetDb();
  try { await fn(); passed++; console.log('  ✓', name); } catch (e) { failed++; console.error('  ✗', name, '\n     ', e.stack.split('\n').slice(0, 3).join('\n      ')); }
};
const deepKeys = (o, out = []) => { if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) { out.push(k); deepKeys(v, out); } return out; };
const sumBuckets = (b) => Object.values(b).reduce((s, x) => s + x.total_cents, 0);

(async () => {
  console.log('h360_per_property:');
  const app = express(); app.use('/api/homeowner', H.router);
  const srv = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${srv.address().port}/api/homeowner`;
  const get = async (p) => { const r = await fetch(base + p); return { status: r.status, body: await r.json() }; };
  const post = async (p, body) => { const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };

  await check('single-property owner: one property card with its own balance; recap without naming the property works', async () => {
    const h = await H.assembleHomeowner(C.single);
    assert.strictEqual(h.lots.length, 1);
    assert.strictEqual(h.lots[0].balance_cents, 10000);
    assert.strictEqual(h.grouping.level, 'single_lot');
    assert.ok(!('ar' in h), 'the homeowner record carries no account');
    const r = await get(`/recap/${C.single}`);
    assert.strictEqual(r.status, 200); assert.strictEqual(r.body.property_id, P.single);
  });

  await check('two lots, same association: each lot has its own balance and NO combined balance exists anywhere', async () => {
    const r = await get(`/profile/${C.multi}`);
    assert.strictEqual(r.status, 200);
    const h = r.body;
    const bal = Object.fromEntries(h.lots.map((l) => [l.property_id, l.balance_cents]));
    assert.deepStrictEqual(bal, { [P.m1]: -8000, [P.m2]: 25000 });
    const keys = deepKeys(h);
    assert.ok(!keys.includes('ar') && !keys.includes('total_balance_cents') && !keys.includes('combined_balance_cents'), 'no account-level field on the homeowner');
    assert.ok(!JSON.stringify(h).includes('17000'), 'the netted figure (-80 + 250 = 170) appears nowhere');
    assert.strictEqual(h.lots[1].collection_status, 'late_notice', 'collections stays on its lot');
    assert.strictEqual(h.lots[0].collection_status, null);
  });

  await check('a credit on one lot never offsets the other: each lot view reads only its own ledger', async () => {
    const a = (await get(`/profile/${C.multi}/lot/${P.m1}`)).body;
    const b = (await get(`/profile/${C.multi}/lot/${P.m2}`)).body;
    assert.strictEqual(a.ar.balance_cents, -8000);
    assert.strictEqual(b.ar.balance_cents, 25000);
    assert.ok(a.ar.transactions.every((t) => t.property_id === P.m1) && a.ar.transactions.length === 1);
    assert.ok(b.ar.transactions.every((t) => t.property_id === P.m2) && b.ar.transactions.length === 5, 'complete activity, not a top-N');
    assert.strictEqual(sumBuckets(b.ar.buckets), 25000, 'assessments + payments + credits + collection charges add back to the lot balance');
    assert.strictEqual(b.ar.buckets.assessments.total_cents, 142500);
    assert.strictEqual(b.ar.buckets.payments.total_cents, -125000);
    assert.strictEqual(b.ar.buckets.credits.total_cents, -1000);
    assert.strictEqual(b.ar.buckets.collection_charges.total_cents, 8500);
    assert.strictEqual(sumBuckets(a.ar.buckets), -8000);
  });

  await check('violations, ACC, files, collections and correspondence stay on their own lot; general correspondence is homeowner-level', async () => {
    const a = (await get(`/profile/${C.multi}/lot/${P.m1}`)).body;
    const b = (await get(`/profile/${C.multi}/lot/${P.m2}`)).body;
    assert.deepStrictEqual(a.violations.map((v) => v.id), ['v-m1']);
    assert.deepStrictEqual(b.violations.map((v) => v.id), ['v-m2']);
    assert.deepStrictEqual(a.arc, []); assert.deepStrictEqual(b.arc.map((x) => x.id), ['acc-m2']);
    assert.deepStrictEqual(a.attachments, []); assert.strictEqual(b.attachments.length, 1);
    assert.deepStrictEqual(a.collections, []); assert.strictEqual(b.collections.length, 1);
    assert.deepStrictEqual(a.interactions.map((i) => i.id), ['i-m1']);
    assert.deepStrictEqual(b.interactions.map((i) => i.id), ['i-m2']);
    assert.deepStrictEqual(b.emails.map((e) => e.subject), ['Question about lot 2']);
    const h = await H.assembleHomeowner(C.multi);
    assert.deepStrictEqual(h.homeowner_correspondence.interactions.map((i) => i.id), ['i-home']);
    assert.deepStrictEqual(h.homeowner_correspondence.emails.map((e) => e.subject), ['General hello']);
  });

  await check('a lot that is not on this homeowner\'s ownership records is refused (404), never shown', async () => {
    const r = await get(`/profile/${C.multi}/lot/${P.single}`);
    assert.strictEqual(r.status, 404);
    assert.strictEqual(r.body.error, 'not_this_homeowners_property');
    assert.strictEqual((await get(`/recap/${C.multi}/lot/${P.twin}`)).status, 404);
  });

  await check('AI recap is per lot: an owner of several must name the property; the facts hold only that lot', async () => {
    const r = await get(`/recap/${C.multi}`);
    assert.strictEqual(r.status, 400); assert.strictEqual(r.body.error, 'property_required'); assert.strictEqual(r.body.lots.length, 2);
    AI_CALLS.length = 0;
    const ok = await get(`/recap/${C.multi}/lot/${P.m1}`);
    assert.strictEqual(ok.status, 200);
    const facts = AI_CALLS[0].messages[0].content[0].text;
    assert.ok(/This property's balance: -\$80\.00 \(credit\)/.test(facts), facts);
    assert.ok(!/\$250\.00|\$170\.00|Trash cans|Fence on lot 2|lot 2 neighbor/.test(facts), 'nothing from the other lot');
    assert.ok(/20 Second Drive/.test(facts) && /separate accounts/.test(facts), 'the other lot is named as a separate account only');
    assert.ok(/Never combine, add or net balances across properties/.test(AI_CALLS[0].system));
  });

  await check('owner across two associations: verified grouping, each lot scoped to its own association', async () => {
    const h = await H.assembleHomeowner(C.cross);
    assert.strictEqual(h.grouping.level, 'verified');
    assert.deepStrictEqual(h.lots.map((l) => [l.community, l.balance_cents]), [['Alpha Creek', 50000], ['Beta Lakes', 70000]]);
    const x2 = await H.assembleLot(C.cross, P.x2);
    assert.strictEqual(x2.lot.community_id, CM_B);
    assert.strictEqual(x2.ar.balance_cents, 70000);
  });

  await check('unverified match: same name + email on another record is a separate, unconfirmed possible match; nothing merged', async () => {
    const before = JSON.stringify(DB.contacts) + JSON.stringify(DB.property_ownerships.map(({ contacts, ...o }) => o));
    const h = await H.assembleHomeowner(C.multi);
    assert.strictEqual(h.grouping.level, 'owner_record_not_verified', 'lots on one record from an import are not called verified');
    assert.strictEqual(h.grouping.verified, false);
    assert.strictEqual(h.possible_matches.length, 1);
    const m = h.possible_matches[0];
    assert.strictEqual(m.contact_id, C.twin);
    assert.deepStrictEqual(m.matched_on, ['same name', 'same email']);
    assert.deepStrictEqual(m.lots.map((l) => l.address), ['50 Twin Street']);
    assert.ok(!('balance_cents' in m.lots[0]) && !JSON.stringify(h).includes('99900'), 'the match\'s balance is never pulled in');
    assert.ok(!h.lots.some((l) => l.property_id === P.twin), 'their lot is not one of this homeowner\'s lots');
    const after = JSON.stringify(DB.contacts) + JSON.stringify(DB.property_ownerships.map(({ contacts, ...o }) => o));
    assert.strictEqual(after, before, 'no contact or ownership record changed');
  });

  await check('ownership change: buyer sees only their period; seller sees their former period, committed rows only', async () => {
    const buyer = await H.assembleLot(C.buyer, P.sold);
    assert.strictEqual(buyer.lot.current, true);
    assert.strictEqual(buyer.ar.balance_cents, 30000);
    assert.deepStrictEqual(buyer.ar.transactions.map((t) => t.description), ['Prorated Assessment']);
    assert.deepStrictEqual(buyer.violations.map((v) => v.id), ['v-sold-buyer'], 'the seller\'s closed case stays with the seller');
    assert.deepStrictEqual(buyer.interactions.map((i) => i.id), ['i-sold-buyer']);
    assert.ok(buyer.ownership_history.periods.find((p) => p.tenure_id === T.buyer).this_owner);
    assert.strictEqual(buyer.ownership_history.sales[0].status, 'closed');

    const seller = await H.assembleLot(C.seller, P.sold);
    assert.strictEqual(seller.lot.current, false);
    assert.strictEqual(seller.ar.kind, 'former_owner');
    assert.deepStrictEqual(seller.ar.transactions.map((t) => t.id).sort(), ['ht-s1', 'ht-s2'], 'a row in an uncommitted batch is not live');
    assert.strictEqual(seller.ar.balance_cents, 0);
    assert.deepStrictEqual(seller.violations.map((v) => v.id), ['v-sold-seller']);
    assert.deepStrictEqual(seller.interactions.map((i) => i.id), ['i-sold-seller']);
    const sh = await H.assembleHomeowner(C.seller);
    assert.strictEqual(sh.lots.length, 0); assert.strictEqual(sh.former_lots.length, 1);
    assert.strictEqual(sh.former_lots[0].balance_cents, 0);
  });

  await check('teammates\' homeowner_record: lot context required for several lots; balances listed per lot, never summed', async () => {
    const owner = Pr.ownerPrincipal({ user: { id: 'u-owner' }, full_name: 'Owner' });
    const list = await L.runLookup('homeowner_record', owner, { contact_id: C.multi });
    assert.strictEqual(list.ok, true); assert.strictEqual(list.property_required, true);
    assert.deepStrictEqual(list.properties.map((p) => [p.address, p.balance]), [['10 First Court', -80], ['20 Second Drive', 250]]);
    assert.ok(!('balance' in list) && !('total' in list), 'no homeowner-level balance');
    assert.strictEqual(list.possible_matches_on_other_records.length, 1);
    const one = await L.runLookup('homeowner_record', owner, { contact_id: C.multi, property_id: P.m1 });
    assert.strictEqual(one.balance.amount, -80);
    assert.deepStrictEqual(one.other_properties_of_this_owner.map((p) => p.address), ['20 Second Drive']);
    assert.ok(!('balance' in one.other_properties_of_this_owner[0]));
    assert.strictEqual(one.violations.open_count, 0);
    const two = await L.runLookup('homeowner_record', owner, { property_id: P.m2 });
    assert.strictEqual(two.balance.amount, 250, 'property_id alone resolves the current owner and that lot');
    assert.strictEqual(two.violations.open_count, 1);
    const wrong = await L.runLookup('homeowner_record', owner, { contact_id: C.multi, property_id: P.twin });
    assert.strictEqual(wrong.error, 'not_this_homeowners_property');
  });

  await check('teammates\' homeowner_record: a principal scoped to one lot is refused the other lot BEFORE anything about it is read', async () => {
    const scoped = Object.freeze({ kind: 'staff', user_id: 'u', communities: [CM_A], properties: [P.m1], capabilities: new Set(['homeowner_record', 'homeowner_ledger']) });
    READS.length = 0;
    const r = await L.runLookup('homeowner_record', scoped, { contact_id: C.multi, property_id: P.m2 });
    assert.strictEqual(r.error, 'forbidden');
    assert.ok(!READS.some((t) => ['v_current_owner_ledger', 'violations', 'interactions'].includes(t)), `read ${READS.join(',')}`);
    const ok = await L.runLookup('homeowner_record', scoped, { contact_id: C.multi, property_id: P.m1 });
    assert.strictEqual(ok.balance.amount, -80);
  });

  await check('a note is filed to the property it was written on, or to the homeowner; never to "the primary" of several', async () => {
    const a = await post(`/${C.multi}/note`, { content: 'about lot 2', property_id: P.m2 });
    assert.strictEqual(a.status, 200);
    assert.strictEqual(DB.interactions.find((i) => i.id === a.body.note.id).property_id, P.m2);
    const b = await post(`/${C.multi}/note`, { content: 'general' });
    assert.strictEqual(DB.interactions.find((i) => i.id === b.body.note.id).property_id, null);
    const c = await post(`/${C.multi}/note`, { content: 'x', property_id: P.twin });
    assert.strictEqual(c.status, 400);
    const s = await post(`/${C.single}/note`, { content: 'single' });
    assert.strictEqual(DB.interactions.find((i) => i.id === s.body.note.id).property_id, P.single, 'a one-lot owner\'s note goes to that lot');
  });

  await check('inbound email: a sender who owns several lots is not pinned to one by identity; the address in the email picks the lot', async () => {
    const { resolveEntities } = require('../lib/email/triage');
    DB.communities = [{ id: CM_A, name: 'Alpha Creek', management_status: 'active' }, { id: CM_B, name: 'Beta Lakes', management_status: 'active' }];
    DB.properties = [prop(P.x1, '3000 Alpha Lane', CM_A), prop(P.x2, '4000 Beta Road', CM_B), prop(P.single, '1 Single Way', CM_A)];
    DB.contact_methods = [];
    const sbx = { from };
    const single = await resolveEntities({ addresses: [], person_names: [] }, { sender_email: 'sam@example.test' }, sbx);
    assert.strictEqual(single.contact_id, C.single); assert.strictEqual(single.property_id, P.single, 'one lot: that lot');
    const several = await resolveEntities({ addresses: [], person_names: [] }, { sender_email: 'casey@example.test' }, sbx);
    assert.strictEqual(several.contact_id, C.cross);
    assert.strictEqual(several.property_id, null, 'several lots and no address: no lot guessed');
    const withAddr = await resolveEntities({ addresses: ['4000 Beta Road'], person_names: [] }, { sender_email: 'casey@example.test' }, sbx);
    assert.strictEqual(withAddr.property_id, P.x2, "the address in the email names the lot");
  });

  await check('pure rules: buckets add back; grouping levels; match reasons', async () => {
    const rows = DB.v_current_owner_ledger.filter((r) => r.property_id === P.m2);
    assert.strictEqual(sumBuckets(Lots.activityBuckets(rows)), rows.reduce((s, r) => s + r.amount_cents, 0));
    assert.strictEqual(Lots.bucketOf({ txn_type: 'balance_brought_forward', charge_category: 'late_fee', amount_cents: 500 }), 'opening_balance');
    assert.strictEqual(Lots.bucketOf({ txn_type: 'adjustment', charge_category: 'assessment', amount_cents: -500 }), 'credits');
    const lots = [{ property_id: 'a', current: true, source: 'import_x', tenure_id: 't1' }, { property_id: 'b', current: true, source: 'import_x', tenure_id: 't2' }];
    assert.strictEqual(Lots.ownerRecordGrouping({ contact: {}, lots }).level, 'owner_record_not_verified');
    assert.strictEqual(Lots.ownerRecordGrouping({ contact: { data_verified_at: '2026-01-01' }, lots }).level, 'verified');
    assert.strictEqual(Lots.ownerRecordGrouping({ contact: {}, lots, tenures: [{ id: 't1', created_by_proposal_id: 'p' }, { id: 't2', created_by_proposal_id: 'q' }] }).level, 'owner_record_not_verified', 'import-sourced ownership is never closing evidence');
    assert.deepStrictEqual(Lots.possibleMatchReasons({ id: 1, full_name: 'A B', primary_email: 'x@y.test' }, { id: 2, full_name: 'C D', primary_email: 'z@y.test' }), []);
    assert.deepStrictEqual(Lots.possibleMatchReasons({ id: 1, full_name: 'A B', primary_phone: '555-111-2222' }, { id: 2, full_name: 'a  b', primary_phone: '(555) 111 2222' }), ['same name', 'same phone']);
    assert.strictEqual(Lots.inTenure('2026-01-01', { start_date: '2026-02-01' }), false);
    assert.strictEqual(Lots.inTenure('2026-03-01', { start_date: '2026-02-01', end_date: null }), true);
  });

  srv.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
