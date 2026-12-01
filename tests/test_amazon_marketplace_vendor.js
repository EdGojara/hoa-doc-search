// ============================================================================
// tests/test_amazon_marketplace_vendor.js  (Ed 2026-12-01)
// ----------------------------------------------------------------------------
// An Amazon order "Sold by" a third-party seller was booked to a NEW vendor
// named for the seller, and the order's "Free Shipping" line was shown as a
// credit the vendor owed us. The rules locked here:
//   * Amazon billed it -> the EXISTING Amazon vendor record; never a new one,
//     never the seller (even a seller already on file); the seller is kept.
//   * A bill the third party issues and bills directly keeps that vendor.
//   * The order number and the source document stay as they came in.
//   * Free shipping / promotions reduce the purchase; they are not credits.
//     A real refund or credit memo is still a credit.
// Synthetic fixtures; in-memory database fakes only.
// ============================================================================
require('dotenv').config({ quiet: true });
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const tests = []; const check = (n, fn) => tests.push([n, fn]);
const src = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const MK = require('../lib/ap/marketplace');
const { detectAppliedCredits } = require('../lib/ap/credit_match');
const { BEDROCK_MGMT_CO_ID } = require('../lib/company');

const ORDER = '111-2223334-4445556';                       // synthetic Amazon-format order number
const AMAZON = { id: 'v-amazon', name: 'Amazon.com', dba: null, email: null, is_active: true, management_company_id: BEDROCK_MGMT_CO_ID };
const SELLER = { id: 'v-seller', name: 'Example Seller Co', dba: null, email: null, is_active: true, management_company_id: BEDROCK_MGMT_CO_ID };
const marketplaceOrder = (over = {}) => ({
  vendor_name: 'Example Seller Co', vendor_email: null, invoice_number: ORDER, invoice_date: '2026-11-02', total_cents: 5000,
  line_items: [{ description: 'Holiday candy (x2)', amount: 47.5 }, { description: 'Shipping & Handling', amount: 6.99 }, { description: 'Free Shipping', amount: -6.99 }, { description: 'Estimated tax', amount: 2.5 }],
  ...over,
});
const ctx = { filename: 'Amazon.Holiday.Candy.pdf', subject: 'Fwd: your order', senderEmail: 'staff@example.test', text: 'please code to events' };

// A tiny in-memory PostgREST, enough for resolveVendor + the Amazon lookup.
function memDb(tables) {
  const writes = [];
  const api = { writes, storage: { from: () => ({ upload: async () => ({}) }) }, from(t) {
    const f = []; let lim = 1e9;
    const rows = () => (tables[t] || []).filter((r) => f.every((p) => p(r))).slice(0, lim);
    const q = {
      select() { return q; }, eq(c, v) { f.push((r) => r[c] === v); return q; }, neq(c, v) { f.push((r) => r[c] !== v); return q; },
      ilike(c, v) { const re = new RegExp('^' + String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*') + '$', 'i'); f.push((r) => re.test(String(r[c] || ''))); return q; },
      in(c, vs) { f.push((r) => vs.includes(r[c])); return q; }, is(c, v) { f.push((r) => (r[c] ?? null) === v); return q; },
      not() { return q; }, or() { return q; }, order() { return q; }, limit(n) { lim = n; return q; }, range() { return q; },
      insert(p) { writes.push({ t, op: 'insert', payload: p }); return q; }, update(p) { writes.push({ t, op: 'update', payload: p }); return q; },
      maybeSingle() { return Promise.resolve({ data: rows()[0] || null, error: null }); },
      single() { return Promise.resolve({ data: rows()[0] || { id: 'new-1' }, error: null }); },
      then(res, rej) { return Promise.resolve({ data: rows(), error: null }).then(res, rej); },
    };
    return q;
  } };
  return api;
}
function withDb(db, modPath, fn) {
  const sbPath = require.resolve('@supabase/supabase-js');
  const mods = [modPath, '../lib/ap/vendor_master'].map((m) => require.resolve(m));
  const saved = [require.cache[sbPath], ...mods.map((m) => require.cache[m])];
  require.cache[sbPath] = { id: sbPath, filename: sbPath, loaded: true, exports: { createClient: () => db } };
  mods.forEach((m) => delete require.cache[m]);
  const restore = () => {
    if (saved[0]) require.cache[sbPath] = saved[0]; else delete require.cache[sbPath];
    mods.forEach((m, i) => { if (saved[i + 1]) require.cache[m] = saved[i + 1]; else delete require.cache[m]; });
  };
  return Promise.resolve().then(() => fn(require(modPath))).finally(restore);
}
const resolve = (db, args) => withDb(db, '../lib/ap/intake', ({ resolveInvoiceVendor }) => resolveInvoiceVendor(args));
const vendorInserts = (db) => db.writes.filter((w) => w.t === 'vendors' && w.op === 'insert');

// ---------------------------------------------------------------- recognition (pure)
check('a marketplace seller billed by Amazon is recognized as Amazon-billed, seller retained', () => {
  const r = MK.amazonBilling(marketplaceOrder(), ctx);
  assert.strictEqual(r.amazon_billed, true);
  assert.strictEqual(r.order_number, ORDER);
  assert.strictEqual(r.seller, 'Example Seller Co');
});
check('the reader saying Amazon billed it is enough, even with no Amazon word elsewhere', () => {
  const r = MK.amazonBilling(marketplaceOrder({ billing_merchant: 'Amazon.com', marketplace_seller: 'Example Seller Co', vendor_name: 'Amazon.com' }), {});
  assert.strictEqual(r.amazon_billed, true); assert.strictEqual(r.seller, 'Example Seller Co');
});
check('an Amazon order whose vendor is Amazon reads the seller off the "Sold by" text', () => {
  const r = MK.amazonBilling({ vendor_name: 'Amazon.com Services LLC', invoice_number: ORDER, line_items: [{ description: 'Widget. Sold by: Example Seller Co, fulfilled by Amazon', amount: 10 }] }, {});
  assert.strictEqual(r.amazon_billed, true); assert.strictEqual(r.seller, 'Example Seller Co');
});
check('a direct third-party bill (its own invoice number, no Amazon) is NOT Amazon-billed', () => {
  const r = MK.amazonBilling(marketplaceOrder({ invoice_number: 'INV-1042' }), { filename: 'Example Seller invoice.pdf', text: 'invoice attached' });
  assert.strictEqual(r.amazon_billed, false);
  assert.strictEqual(r.seller, null);
});
check('an Amazon-format number alone, with Amazon named nowhere, is NOT Amazon-billed', () => {
  assert.strictEqual(MK.amazonBilling(marketplaceOrder(), { filename: 'scan.pdf' }).amazon_billed, false);
});
check('Amazon vendor names: Amazon.com, Amazon Business, AMZN Mktp US match; Amazon Web Services does not', () => {
  for (const n of ['Amazon.com', 'AMAZON.COM, INC.', 'Amazon.com Services LLC', 'Amazon Business', 'AMZN Mktp US']) assert.ok(MK.isAmazonVendorName(n), n);
  for (const n of ['Amazon Web Services', 'Example Seller Co', '', null]) assert.ok(!MK.isAmazonVendorName(n), String(n));
});

// ---------------------------------------------------------------- resolution (intake's one vendor step)
check('intake maps the Amazon-billed order to the EXISTING Amazon vendor; no vendor is created', async () => {
  const db = memDb({ vendors: [AMAZON] });
  const x = marketplaceOrder();
  const r = await resolve(db, { extracted: x, context: ctx });
  assert.strictEqual(r.vendor.id, 'v-amazon'); assert.strictEqual(r.method, 'amazon_marketplace'); assert.strictEqual(r.created, false);
  assert.strictEqual(x.vendor_name, 'Amazon.com', 'memos and the approval path speak of Amazon');
  assert.strictEqual(x.marketplace_seller, 'Example Seller Co', 'the seller is retained');
  assert.strictEqual(x.invoice_number, ORDER, 'the order number is untouched');
  assert.strictEqual(vendorInserts(db).length, 0);
});
check('a seller already on the vendor list does not win over Amazon when Amazon billed the order', async () => {
  const db = memDb({ vendors: [AMAZON, SELLER] });
  const r = await resolve(db, { extracted: marketplaceOrder(), context: ctx });
  assert.strictEqual(r.vendor.id, 'v-amazon');
});
check('a direct third-party purchase keeps its own vendor', async () => {
  const db = memDb({ vendors: [AMAZON, SELLER] });
  const x = marketplaceOrder({ invoice_number: 'INV-1042' });
  const r = await resolve(db, { extracted: x, context: { filename: 'Example Seller invoice.pdf' } });
  assert.strictEqual(r.vendor.id, 'v-seller'); assert.notStrictEqual(r.method, 'amazon_marketplace');
  assert.strictEqual(x.vendor_name, 'Example Seller Co'); assert.strictEqual(x.marketplace, undefined);
});
check('no Amazon vendor on file: held for a person, and NO vendor (Amazon or seller) is created', async () => {
  const db = memDb({ vendors: [SELLER] });
  const r = await resolve(db, { extracted: marketplaceOrder(), context: ctx });
  assert.strictEqual(r.vendor, null); assert.strictEqual(r.ambiguous, true); assert.ok(/no Amazon vendor record/.test(r.reason));
  assert.strictEqual(vendorInserts(db).length, 0);
});
check('two active Amazon records: held to pick one, never a third', async () => {
  const db = memDb({ vendors: [AMAZON, { ...AMAZON, id: 'v-amazon-2', name: 'Amazon Business' }] });
  const r = await resolve(db, { extracted: marketplaceOrder(), context: ctx });
  assert.strictEqual(r.vendor, null); assert.ok(/more than one active Amazon vendor/.test(r.reason));
  assert.strictEqual(vendorInserts(db).length, 0);
});
check('an inactive (merged) Amazon record is never picked', () => {
  const p = MK.pickAmazonVendor([{ ...AMAZON, id: 'old', is_active: false }, AMAZON]);
  assert.strictEqual(p.vendor.id, 'v-amazon');
});

// ---------------------------------------------------------------- the bill keeps the order and the document
check('the bill notes carry the order number and the seller for reference', () => {
  const n = MK.marketplaceNote(MK.amazonBilling(marketplaceOrder(), ctx));
  assert.ok(n.includes(ORDER)); assert.ok(/Sold by Example Seller Co/.test(n)); assert.ok(/Amazon is the vendor/.test(n));
});
check('intake writes that note, and keeps the order number and the source document as they came in', () => {
  const i = src('lib/ap/intake.js');
  assert.ok(/if \(extracted\.marketplace && extracted\.marketplace\.amazon_billed\) row\.notes \+= ' ' \+ require\('\.\/marketplace'\)\.marketplaceNote\(extracted\.marketplace\);/.test(i));
  assert.ok(/vendor_invoice_number: extracted\.invoice_number \|\| null,/.test(i), 'the order number is the bill number');
  assert.ok(/source_storage_path: storagePath \|\| null, source_filename: extracted\._filename \|\| null,/.test(i), 'the original document stays linked');
  assert.ok(/const v = await resolveInvoiceVendor\(\{ extracted, vendorIdHint, directives, context: \{ filename,/.test(i), 'intake hands the file name and email to the vendor step');
});

// ---------------------------------------------------------------- discounts vs credits
check('"Free Shipping" on an order is a purchase discount, not a vendor credit', () => {
  const lines = [{ line_number: 1, description: 'Holiday candy (x2)', amount_cents: 4750 }, { line_number: 2, description: 'Shipping & Handling', amount_cents: 699 }, { line_number: 3, description: 'Free Shipping', amount_cents: -699 }];
  const r = detectAppliedCredits(lines, []);
  assert.strictEqual(r.applied, false, 'never "this bill carries a credit"');
  assert.strictEqual(r.note, null);
  assert.strictEqual(r.discount_cents, 699);
  assert.ok(/not a vendor credit/.test(r.discount_note));
});
check('promotions and coupons are discounts too', () => {
  for (const d of ['Promotion Applied', 'Coupon savings', 'Subscribe & Save discount', 'Promotion']) assert.ok(MK.isPurchaseDiscount(d), d);
});
check('a real Amazon refund, return or credit memo is still a credit', () => {
  for (const d of ['Refund for returned item', 'Refund - Free Shipping', 'Credit memo CM-17', 'Promotional credit', 'credit for days closed in June']) assert.ok(!MK.isPurchaseDiscount(d), d);
  const r = detectAppliedCredits([{ line_number: 1, description: 'Holiday candy', amount_cents: 4750 }, { line_number: 2, description: 'Refund for returned item', amount_cents: -1200 }], []);
  assert.strictEqual(r.applied, true); assert.strictEqual(r.total_credit_cents, 1200);
});
check('an expected credit still matches against a real credit line next to a discount', () => {
  const r = detectAppliedCredits([{ description: 'Service', amount_cents: 10000 }, { description: 'Free Shipping', amount_cents: -500 }, { description: 'credit for missed visit', amount_cents: -2000 }], [{ id: 'c1', expected_cents: 2000 }]);
  assert.strictEqual(r.applied, true); assert.strictEqual(r.amount_matches, true); assert.strictEqual(r.total_credit_cents, 2000);
});
check('the bill detail shows a discount as a discount, and line coding tags it', () => {
  assert.ok(/purchase_discount: purchaseDiscount/.test(src('api/ap.js')));
  assert.ok(/isPurchaseDiscount\(c\.description\)/.test(src('lib/ap/code_lines.js')));
});

// ---------------------------------------------------------------- one Amazon order, many documents (dedup)
const D = require('../lib/ap/dedup');
const WV = 'c-1';
const REVISED = '111-9998887-7776665';                     // synthetic: the reissued order after an address change
const bill = (over) => ({ id: 'b-1', community_id: WV, vendor_id: 'v-amazon', vendor_invoice_number: ORDER, invoice_date: '2026-11-02', total_cents: 16548, subtotal_cents: 15575, status: 'paid', source_filename: 'Amazon.Order.pdf', ...over });
const cand = (over) => ({ communityId: WV, vendorId: 'v-amazon', invoiceNumber: REVISED, totalCents: 16860, invoiceDate: '2026-11-02', fileSha256: 'sha-new', amazonOrderNumber: REVISED, subtotalCents: 15575, ...over });

check('a revised Amazon invoice (new order number, same items subtotal, address change) is HELD as a likely revision', async () => {
  const r = await D.findDuplicates(memDb({ ap_invoices: [bill()] }), cand());
  assert.strictEqual(r.verdict, 'suspected', 'held for review, never a separate purchase and never silently blocked');
  assert.ok(/likely a revised or replacement invoice/.test(r.matches[0].reason));
});
check('the same Amazon order number under a DIFFERENT vendor (seller vs Amazon.com) is held as a duplicate', async () => {
  const r = await D.findDuplicates(memDb({ ap_invoices: [bill({ vendor_id: 'v-seller', vendors: { name: 'Example Seller Co' } })] }), cand({ invoiceNumber: ORDER, amazonOrderNumber: ORDER, totalCents: 16548 }));
  assert.strictEqual(r.verdict, 'suspected');
  assert.ok(/Same Amazon order 111-2223334-4445556 already on file \(under Example Seller Co\)/.test(r.matches[0].reason));
});
check('the order number read from the earlier bill\'s file name also matches', () => {
  assert.ok(D.amazonOrderMatch({ amazonOrderNumber: ORDER }, { vendor_invoice_number: null, source_filename: `Order ${ORDER}.pdf` }));
});
check('a different Amazon order with a different subtotal is a separate purchase', async () => {
  const r = await D.findDuplicates(memDb({ ap_invoices: [bill({ subtotal_cents: 9999 })] }), cand());
  assert.strictEqual(r.verdict, 'unique');
});
check('the same subtotal more than 3 days apart is a separate purchase (a repeat order)', () => {
  assert.strictEqual(D.amazonOrderMatch({ amazonOrderNumber: REVISED, subtotalCents: 15575, invoiceDate: '2026-11-20' }, bill()), null);
});
check('a voided superseded copy never holds the revision', async () => {
  const r = await D.findDuplicates(memDb({ ap_invoices: [bill({ status: 'voided' })] }), cand());
  assert.strictEqual(r.verdict, 'unique');
});
check('intake hands the Amazon keys to dedup only for an Amazon-billed order', async () => {
  await withDb(memDb({}), '../lib/ap/intake', ({ amazonDedupKeys }) => {
    assert.deepStrictEqual(amazonDedupKeys({ ...marketplaceOrder(), subtotal_cents: 15575, _filename: 'Amazon.Order.pdf' }), { amazonOrderNumber: ORDER, subtotalCents: 15575 });
    assert.deepStrictEqual(amazonDedupKeys({ ...marketplaceOrder({ invoice_number: 'INV-1042' }), _filename: 'invoice.pdf' }), {});
  });
  assert.ok(/\.\.\.amazonDedupKeys\(extracted\),/.test(src('lib/ap/intake.js')));
});

(async () => {
  let pass = 0, fail = 0;
  console.log('Amazon marketplace vendor + purchase discounts (Ed 2026-12-01)');
  for (const [n, fn] of tests) { try { await fn(); pass++; console.log('  ✓ ' + n); } catch (e) { fail++; console.log('  ✗ ' + n + '\n      ' + e.message); } }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
