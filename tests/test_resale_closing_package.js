// Resale closings in the owner closing package (lib/home_sales/transfer_package.js, Ed 2026-11-28):
// a non-builder closing whose packet is on file rides the SAME package under the same authorization,
// with no proration, the seller's balance at settlement, the interest that settles it, the buyer's
// configured transfer fees, and the seller and buyer balances the title company's checks leave.
// Invented data only.
const assert = require('assert');
const P = require('../lib/home_sales/transfer_package');
const SALE = require('../lib/home_sales/closing_sale');
const I = require('../lib/ar/monthly_interest');

let failures = 0;
async function check(name, fn) { try { await fn(); console.log('  ok  ' + name); } catch (e) { failures++; console.log('  FAIL ' + name + ': ' + e.message); } }

function fakeDb(tables, rpcs = {}) {
  const calls = []; const inserts = [];
  function q(table) {
    let rows = (tables[table] || []).slice(); let one = null; let ins = null;
    const api = {
      select() { return api; },
      eq(c, v) { rows = rows.filter((r) => r[c] === v); return api; },
      neq(c, v) { rows = rows.filter((r) => r[c] !== v); return api; },
      in(c, vs) { rows = rows.filter((r) => vs.includes(r[c])); return api; },
      is(c, v) { rows = rows.filter((r) => (r[c] == null) === (v == null)); return api; },
      ilike(c, v) { const re = new RegExp('^' + String(v).replace(/[.*+?^${}()|[\]\\]/g, (m) => (m === '%' ? m : '\\' + m)).replace(/%/g, '.*') + '$', 'i'); rows = rows.filter((r) => re.test(String(r[c] || ''))); return api; },
      gte(c, v) { rows = rows.filter((r) => String(r[c]) >= String(v)); return api; },
      like(c, v) { const parts = String(v).split('%').filter(Boolean); rows = rows.filter((r) => { const s = String(r[c] || ''); let i = 0; return parts.every((p) => { const j = s.indexOf(p, i); if (j < 0) return false; i = j + p.length; return true; }); }); return api; },
      order() { return api; }, limit(n) { rows = rows.slice(0, n); return api; },
      insert(row) { ins = { ...row, id: row.id || `${table}-new-${inserts.length + 1}` }; inserts.push([table, ins]); (tables[table] = tables[table] || []).push(ins); return api; },
      update() { return api; }, delete() { return api; },
      single() { one = 'single'; return api; }, maybeSingle() { one = 'maybe'; return api; },
      then(res, rej) {
        if (ins) return Promise.resolve({ data: ins, error: null }).then(res, rej);
        if (one === 'single') return Promise.resolve(rows.length === 1 ? { data: rows[0], error: null } : { data: null, error: { message: 'not one row' } }).then(res, rej);
        if (one === 'maybe') return Promise.resolve({ data: rows[0] || null, error: null }).then(res, rej);
        return Promise.resolve({ data: rows, error: null }).then(res, rej);
      },
    };
    return api;
  }
  return { calls, inserts, from: q, rpc: async (name, args) => { calls.push([name, args]); return rpcs[name] ? rpcs[name](args) : { data: {}, error: null }; } };
}

const CID = 'c0000000-0000-4000-8000-000000000009';
const POLICY = { rate_bps: 1000, grace_days: 30, calc_cutoff: 'prior_month_end', due_offset_days: 0, income_account_number: '4030' };
const FEES = { enabled: true, settings: { fees: [{ code: 'school_fund', label: 'School Fund', amount_cents: 5000, account_number: '4050', payable_by: 'buyer', applies_to: ['resale'] }] } };
const note = (o) => JSON.stringify({ kind: 'closing_packet', ...o });

// Lot R: a resale settled 10/15. The seller owed a $600 assessment brought forward; 9/1 and 10/1 interest
// were posted ($5.00 each), 11/1 interest ($5.00) was charged to the seller after the sale. The packet's
// two Association checks: $50 (the buyer's fee) and $610 (the seller's payoff).
function world() {
  const ledger = [
    { id: 'h1', tenure_id: 'ten-r', property_id: 'lot-r', transaction_date: '2026-07-31', txn_type: 'balance_brought_forward', charge_category: 'assessment', amount_cents: 60000, description: 'Opening balance' },
    { id: 'h2', tenure_id: 'ten-r', property_id: 'lot-r', transaction_date: '2026-09-01', txn_type: 'charge', charge_category: 'interest', amount_cents: 500, description: 'Interest 2026-09-01' },
    { id: 'h3', tenure_id: 'ten-r', property_id: 'lot-r', transaction_date: '2026-10-01', txn_type: 'charge', charge_category: 'interest', amount_cents: 500, description: 'Interest 2026-10-01' },
    { id: 'h4', tenure_id: null, property_id: 'lot-r', transaction_date: '2026-11-01', txn_type: 'charge', charge_category: 'interest', amount_cents: 500, description: 'Interest 2026-11-01' },
  ];
  return {
    ownership_change_proposals: [
      { id: 'prop-r', community_id: CID, status: 'pending', property_id: 'lot-r', proposed_owner_name: 'Buyer R', effective_start_date: '2026-10-15', properties: { street_address: '200 Sample Rd' } },
      { id: 'prop-n', community_id: CID, status: 'pending', property_id: 'lot-n', proposed_owner_name: 'Buyer N', effective_start_date: '2026-10-20', properties: { street_address: '202 Sample Rd' } },
    ],
    ownership_tenures: [{ id: 'ten-r', property_id: 'lot-r', kind: 'owner', end_date: null, start_date: '2020-01-01' }, { id: 'ten-n', property_id: 'lot-n', kind: 'owner', end_date: null, start_date: '2020-01-01' }],
    property_ownerships: [{ tenure_id: 'ten-r', contact_id: 'ct-seller', is_primary: true, contacts: { full_name: 'Seller R' } }],
    library_documents: [{ id: 'doc-r', community_id: CID, category: 'scanned_mail', uploaded_at: '2026-11-20T15:00:00Z',
      extraction_notes: note({ property_id: 'lot-r', closing_date: '2026-10-15', seller_name: 'Seller R', buyer_name: 'Buyer R',
        checks: [{ check_number: '11', amount_cents: 5000, payee: 'Sample HOA', classification: 'ASSOCIATION_PAYMENT' }, { check_number: '12', amount_cents: 61000, payee: 'Sample HOA', classification: 'ASSOCIATION_PAYMENT' }, { check_number: '13', amount_cents: 35000, payee: 'Bedrock', classification: 'BEDROCK_FEE' }] }) }],
    homeowner_check_receipts: [{ id: 'rc-12', front_document_id: 'doc-r', check_number: '12', amount_cents: 61000, status: 'matched' }],
    v_current_owner_ledger: ledger.map((r) => ({ id: r.id, property_id: r.property_id })),
    community_accounting_automation: [{ community_id: CID, process: 'closing_fees', ...FEES }, { community_id: CID, process: 'interest', enabled: true, settings: POLICY }],
    journal_entries: [], homeowner_transactions: [], communities: [{ id: CID, name: 'Sample HOA' }], accounting_runs: [], home_sales: [],
    _ledger: ledger,
  };
}
// Lot R's interest months on the ledger include another lot's 11/1 interest (the association ran 9, 10 and 11).
const ctxFor = (w) => ({ I, settings: POLICY, today: '2026-11-28', inp: { rows: [...w._ledger, { id: 'o1', tenure_id: 'ten-x', property_id: 'lot-x', transaction_date: '2026-11-01', txn_type: 'charge', charge_category: 'interest', amount_cents: 100 }], collections: [], enforcement: [], plans: [] } });
function deps(w, extra = {}) {
  return {
    cutover: async () => '2026-08-01',
    CS: { loadCapitalization: async () => ({ configured: false, reason: 'annual_assessment_missing' }) },
    TP: { gateTransferProration: async () => ({ proceed: true, plan: { applies: false } }), afterTransfer: async () => null },
    resaleContext: async () => ctxFor(w),
    advance: async () => ({}), onRecordsCompleted: async () => ({}),
    ...extra,
  };
}
const supported = { closing_package_resale_supported: () => ({ data: true, error: null }) };

(async () => {
  console.log('resale closings in the closing package');

  await check('a resale with its packet on file is a package row: no proration, seller balance at settlement, interest to settle, buyer fee, balances after', async () => {
    const w = world();
    const pkg = await P.buildPackage(fakeDb(w, supported), { communityId: CID, deps: deps(w) });
    assert.deepStrictEqual(pkg.rows.map((r) => r.proposal_id), ['prop-r']);
    const r = pkg.rows[0];
    assert.strictEqual(r.path, 'resale');
    assert.deepStrictEqual([r.builder_adjustment_cents, r.homeowner_due_cents, r.capitalization_cents], [0, 0, 0]);   // never a builder proration on a resale
    assert.strictEqual(r.settlement.at_settlement_cents, 61000);                      // $600 + 9/1 + 10/1 interest, before 10/15
    assert.deepStrictEqual(r.settlement.interest.map((i) => [i.month, i.cents]), [['2026-11', -500]]);   // 11/1 charged to the seller after the sale: reversed
    assert.deepStrictEqual(r.fees.map((f) => [f.code, f.amount_cents]), [['school_fund', 5000]]);
    assert.strictEqual(r.settlement.title_paid_cents, 66000);                         // the Bedrock check is not Association money
    assert.deepStrictEqual([r.settlement.title_to_buyer_cents, r.settlement.title_to_seller_cents], [5000, 61000]);
    assert.deepStrictEqual([r.settlement.expected_seller_cents, r.settlement.expected_buyer_cents], [0, 0]);   // 610 + 5 (after) - 5 (credit) - 610
    assert.deepStrictEqual(pkg.totals, { transfers: 1, builder_adjustment_cents: 0, homeowner_due_cents: 0, capitalization_cents: 0, resales: 1, closing_fee_cents: 5000, settlement_interest_cents: -500 });
    assert.match(pkg.excluded.find((x) => x.proposal_id === 'prop-n').reason, /no closing packet is on file/);
  });

  await check('the payoff check recorded in Check Receipts meanwhile does not make the package stale; the balances follow it', async () => {
    const w = world();
    const before = await P.buildPackage(fakeDb(w, supported), { communityId: CID, deps: deps(w) });
    const w2 = world();
    w2.homeowner_check_receipts[0].status = 'recorded';
    const pay = { id: 'h5', tenure_id: 'ten-r', property_id: 'lot-r', transaction_date: '2026-11-25', txn_type: 'payment', charge_category: 'payment', amount_cents: -61000, description: 'Check 12' };
    w2._ledger.push(pay); w2.v_current_owner_ledger.push({ id: 'h5', property_id: 'lot-r' });
    const after = await P.buildPackage(fakeDb(w2, supported), { communityId: CID, deps: deps(w2) });
    assert.strictEqual(after.fingerprint, before.fingerprint);
    assert.deepStrictEqual([after.rows[0].settlement.title_paid_cents, after.rows[0].settlement.expected_seller_cents, after.rows[0].settlement.expected_buyer_cents], [5000, 0, 0]);
    // a changed charge is a different package
    const w3 = world(); w3.community_accounting_automation[0].settings = { fees: [{ ...FEES.settings.fees[0], amount_cents: 6000 }] };
    assert.notStrictEqual((await P.buildPackage(fakeDb(w3, supported), { communityId: CID, deps: deps(w3) })).fingerprint, before.fingerprint);
  });

  await check('without migration 594 the resale is listed, never carried', async () => {
    const w = world();
    const pkg = await P.buildPackage(fakeDb(w), { communityId: CID, deps: deps(w) });
    assert.strictEqual(pkg.rows.length, 0);
    assert.match(pkg.excluded.find((x) => x.proposal_id === 'prop-r').reason, /needs migration 594/);
  });

  await check('the authorization item records the kind of closing and what the resale posts; the email shows it', async () => {
    const w = world();
    const pkg = await P.buildPackage(fakeDb(w, supported), { communityId: CID, deps: deps(w) });
    const [it] = P.authorizationItems(pkg);
    assert.strictEqual(it.closing_kind, 'resale');
    assert.deepStrictEqual(it.fees, [{ code: 'school_fund', label: 'School Fund', amount_cents: 5000, account_number: '4050' }]);
    assert.deepStrictEqual(it.settlement_interest, [{ month: '2026-11', cents: -500 }]);
    assert.deepStrictEqual([it.seller_balance_at_settlement_cents, it.expected_seller_balance_cents, it.expected_buyer_balance_cents, it.seller_tenure_id], [61000, 0, 0, 'ten-r']);
    const mail = P.renderRequest({ subject: P.requestSubject('ABCD1234', 'Sample HOA', pkg.totals), pkg, communityName: 'Sample HOA', expiresAt: 'soon' });
    assert.match(mail.subject, /\$45\.00 in new charges$/);
    assert.match(mail.text, /1 resale whose closing packet is on file/);
    assert.match(mail.text, /Seller balance at settlement \$610\.00/);
    assert.match(mail.text, /Interest to settle 2026-11: credit \$5\.00 on the seller/);
    assert.match(mail.text, /School Fund: Dr 1300 \$50\.00; Cr 4050 \$50\.00/);
    assert.match(mail.text, /Afterwards: seller \$0\.00, buyer \$0\.00/);
    assert.ok(!/—/.test(mail.text + mail.html), 'no em-dashes');
    // a builder row's item says so
    assert.strictEqual(P.authorizationItems({ community_id: CID, fingerprint: 'f'.repeat(64), rows: [{ proposal_id: 'x', builder_adjustment_cents: 0, homeowner_due_cents: 0, capitalization_cents: 0 }] })[0].closing_kind, 'builder');
  });

  await check('execute: the resale transfers through the one path with its packet sale row, then Kat posts the fee and the settlement interest on the seller', async () => {
    const w = world(); const d = deps(w);
    const pkg = await P.buildPackage(fakeDb(w, supported), { communityId: CID, deps: d });
    const prepared = []; const approved = [];
    d.today = '2026-11-28';
    d.R = { KAT: 'Kat', prepare: async (_s, a) => { prepared.push(a); return { run: { id: 'run-1', preview: { items: a.items.map((i) => ({ id: i.id })) } } }; }, approveAndPost: async (_s, a) => { approved.push(a); return {}; } };
    const w2 = world(); w2.accounting_runs.push({ id: 'run-1', status: 'posted', result: { posted: [{}, {}] } });
    const db = fakeDb(w2, supported);
    const auth = { id: 'auth-9', status: 'authorized', scope: 'closing_packages', authorized_by_email: 'owner@example.com', subject: 'Owner authorization X', items: P.authorizationItems(pkg) };
    const out = await P.executeAuthorized({ supabase: db, rpc: async () => ({}), deps: d }, auth);
    assert.strictEqual(out.ok, true);
    const tr = db.calls.find((c) => c[0] === 'approve_ownership_proposal');
    assert.deepStrictEqual([tr[1].p_proposal_id, tr[1].p_settlement_date, !!tr[1].p_home_sale_id], ['prop-r', '2026-10-15', true]);
    assert.ok(db.inserts.some(([t, r]) => t === 'home_sales' && r.source_document_id === 'doc-r'));
    assert.strictEqual(out.results[0].proration, 'not_applicable');
    const items = prepared[0].items;
    assert.deepStrictEqual(items.map((i) => i.id), ['closfee-prop-r-school_fund', 'closint-prop-r-2026-11']);
    assert.deepStrictEqual([items[0].posting_date, items[0].homeowner], ['2026-10-15', { property_id: 'lot-r', charge_category: 'other' }]);
    assert.deepStrictEqual(items[0].lines.map((l) => [l.account_number, l.debit_cents || 0, l.credit_cents || 0]), [['1300', 5000, 0], ['4050', 0, 5000]]);
    assert.deepStrictEqual(items[1].homeowner, { property_id: 'lot-r', charge_category: 'interest', corrects_month: '2026-11', tenure_id: 'ten-r' });
    assert.deepStrictEqual(items[1].lines.map((l) => [l.account_number, l.debit_cents || 0, l.credit_cents || 0]), [['4030', 500, 0], ['1300', 0, 500]]);
    assert.deepStrictEqual(approved[0].approval, { channel: 'owner_closing_package', authorization_id: 'auth-9' });
  });

  await check('execute refuses a resale whose owner of record changed', async () => {
    const w = world(); const d = deps(w);
    const pkg = await P.buildPackage(fakeDb(w, supported), { communityId: CID, deps: d });
    const w2 = world(); w2.ownership_tenures[0].id = 'ten-other';
    w2.v_current_owner_ledger = [];
    d.resaleContext = async () => ({ ...ctxFor(w2), inp: { ...ctxFor(w2).inp, rows: [] } });
    await assert.rejects(P.executePackage(fakeDb(w2, supported), { communityId: CID, fingerprint: pkg.fingerprint, owner: { user_id: 'u', email: 'o@example.com' }, deps: d }), (e) => e.code === 'stale_package');
  });

  await check('settlement interest: a run month the seller owned and was not charged is charged; an exception account is held, never charged', () => {
    const rows = [{ id: 'a', transaction_date: '2026-07-31', txn_type: 'balance_brought_forward', charge_category: 'assessment', amount_cents: 60000 }];
    const base = { sellerRows: rows, sellerTenure: { id: 't', start_date: '2020-01-01' }, propertyId: 'l', settlementDate: '2026-10-15', cutover: '2026-08-01' };
    const st = P.resaleSettlement({ ...base, interest: { engine: I, settings: POLICY, runMonths: ['2026-09', '2026-10', '2026-11'] } });
    assert.deepStrictEqual(st.interest.map((i) => [i.month, i.cents]), [['2026-09', 500], ['2026-10', 500]]);   // 11/1: the buyer owned it
    const held = P.resaleSettlement({ ...base, sellerRows: [...rows, { id: 'b', transaction_date: '2026-07-31', txn_type: 'balance_brought_forward', charge_category: 'other', amount_cents: 100, description: 'Balance Forward - Bankruptcy' }],
      interest: { engine: I, settings: POLICY, runMonths: ['2026-09'] } });
    assert.deepStrictEqual(held.interest, []);
    assert.match(held.interest_held[0].reason, /bankruptcy/);
    // no policy: nothing calculated
    assert.deepStrictEqual(P.resaleSettlement({ ...base, interest: null }).interest, []);
  });

  await check('settlement balances: an overpaid seller keeps a credit; an unpaid buyer fee shows as owed', () => {
    const st = P.resaleSettlement({ sellerRows: [{ id: 'c', transaction_date: '2026-07-31', txn_type: 'credit', charge_category: 'credit', amount_cents: -61500 }], sellerTenure: { id: 't' }, propertyId: 'l',
      settlementDate: '2026-09-21', buyerChargesCents: 6150, titlePaidCents: 6150 });
    assert.deepStrictEqual([st.expected_seller_cents, st.expected_buyer_cents], [-61500, 0]);
    const st2 = P.resaleSettlement({ sellerRows: [], sellerTenure: { id: 't' }, propertyId: 'l', settlementDate: '2026-09-21', buyerChargesCents: 6150, titlePaidCents: 0 });
    assert.strictEqual(st2.expected_buyer_cents, 6150);
  });

  await check('closing fees: only an exactly configured buyer fee charges; anything else is reported', () => {
    assert.deepStrictEqual(P.closingFeesFrom(null), { fees: [], problems: [] });
    assert.deepStrictEqual(P.closingFeesFrom({ enabled: false, settings: FEES.settings }).fees, []);
    assert.strictEqual(P.closingFeesFrom(FEES).fees.length, 1);
    assert.strictEqual(P.closingFeesFrom(FEES, 'builder').fees.length, 0);   // applies_to
    const bad = P.closingFeesFrom({ enabled: true, settings: { fees: [{ code: 'x', label: 'X', amount_cents: 12.5, account_number: '4050', payable_by: 'buyer' }, { code: 'y', label: 'Y', amount_cents: 100, account_number: '4050', payable_by: 'seller' }] } });
    assert.deepStrictEqual([bad.fees.length, bad.problems.length], [0, 2]);
  });

  await check('a fee already on the lot for this closing is not charged again', async () => {
    const w = world(); w.homeowner_transactions.push({ id: 'f1', property_id: 'lot-r', txn_type: 'charge', description: 'School Fund - RE: Ownership Transfer', transaction_date: '2026-10-15' });
    const pkg = await P.buildPackage(fakeDb(w, supported), { communityId: CID, deps: deps(w) });
    assert.deepStrictEqual(pkg.rows[0].fees, []);
    assert.match(pkg.rows[0].fee_notes[0], /already on this lot/);
  });

  await check('interest run months come from the monthly program, never opening balances or special-terms entries', () => {
    const m = P.interestRunMonths([
      { transaction_date: '2026-07-31', txn_type: 'balance_brought_forward', charge_category: 'interest' },
      { transaction_date: '2026-08-17', txn_type: 'charge', charge_category: 'interest', interest_source: 'kat_journal_entry' },
      { transaction_date: '2026-09-01', txn_type: 'charge', charge_category: 'interest' },
      { transaction_date: '2026-11-28', txn_type: 'adjustment', charge_category: 'interest', corrects_month: '2026-10' },
      { transaction_date: '2026-12-01', txn_type: 'charge', charge_category: 'interest' },
    ], '2026-08-01', '2026-11-28');
    assert.deepStrictEqual(m, ['2026-09', '2026-10']);
  });

  // ---- Reese: the pending transfer from a resale packet (the same insert record-closing makes) ----
  const pw = () => ({
    library_documents: [
      { id: 'd1', community_id: CID, extraction_notes: note({ property_id: 'lot-1', closing_date: '2026-09-30', seller_name: 'Sample Realty Investments LLC', buyer_name: 'New Buyer', buyer_mailing_address: '1 Mail St' }) },
      { id: 'd2', community_id: CID, extraction_notes: note({ property_id: 'lot-1', closing_date: '2026-09-30', seller_name: 'Somebody Else', buyer_name: 'New Buyer' }) },
      { id: 'd3', community_id: CID, extraction_notes: note({ property_id: 'lot-1', closing_date: '2026-09-30', seller_name: null, buyer_name: 'New Buyer' }) },
      { id: 'd4', community_id: CID, extraction_notes: note({ property_id: null, closing_date: '2026-09-30', buyer_name: 'X' }) },
    ],
    ownership_change_proposals: [],
    v_current_property_owners: [{ property_id: 'lot-1', owner_contact_id: 'ct-1', owner_name: 'Sample Realty Property Management, LLC', owner_email: 'seller@example.com', tenure_id: 't1' }],
  });

  await check('Reese proposes the transfer from the packet: pending, the settlement date, title company source, buyer email left blank', async () => {
    const w = pw(); const db = fakeDb(w);
    const r = await SALE.proposeFromPacket(db, { documentId: 'd1' });
    assert.strictEqual(r.action, 'created');
    const row = db.inserts[0][1];
    assert.deepStrictEqual([row.status, row.source, row.effective_start_date, row.proposed_owner_name, row.proposed_owner_email, row.current_contact_id, row.proposed_mailing_address],
      ['pending', 'title_company', '2026-09-30', 'New Buyer', null, 'ct-1', '1 Mail St']);
    // a second run finds it pending and writes nothing
    const again = await SALE.proposeFromPacket(db, { documentId: 'd1' });
    assert.strictEqual(again.action, 'already');
    assert.strictEqual(db.inserts.length, 1);
  });

  await check('Reese refuses a packet whose seller is not the owner of record, or that has no lot; a packet naming no seller takes the owner of record', async () => {
    assert.strictEqual((await SALE.proposeFromPacket(fakeDb(pw()), { documentId: 'd2' })).action, 'refused');
    assert.strictEqual((await SALE.proposeFromPacket(fakeDb(pw()), { documentId: 'd4' })).action, 'refused');
    const r = await SALE.proposeFromPacket(fakeDb(pw()), { documentId: 'd3', dryRun: true });
    assert.deepStrictEqual([r.action, r.seller_source], ['would_create', 'owner_of_record']);
  });

  if (failures) { console.log(`${failures} failed`); process.exit(1); }
  console.log('all passed');
})();
