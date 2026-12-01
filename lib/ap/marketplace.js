// ============================================================================
// lib/ap/marketplace.js  (Ed 2026-12-01) — pure, no database.
// ----------------------------------------------------------------------------
// Who is the vendor on an Amazon marketplace order?
//
// Ed: "For purchases processed and billed through Amazon, use our existing
// Amazon vendor record rather than the individual third-party marketplace
// seller."
//
// THE SCAR. An Amazon order (11/2026) printed "Sold by <seller>".
// The reader took the seller as vendor_name, intake found no such vendor, and
// created a NEW vendor for the seller. The association bought from Amazon:
// Amazon charged the card, Amazon is who we deal with for a return or refund,
// and the vendor history belongs to Amazon. A seller vendor per order also
// scatters one merchant's spend across a dozen one-off payees, each flagged NEW.
//
// The rule:
//   * Amazon is the billing merchant (the vendor is named Amazon, the reader
//     says Amazon billed it, or the document carries an Amazon order number AND
//     names Amazon anywhere: the document, its file name, the email it came in)
//     -> the vendor is the EXISTING Amazon vendor record. Never a new one.
//   * The third-party seller is kept for reference in the bill's notes.
//   * A bill a third party issues and bills directly (no Amazon order, no Amazon
//     billing) keeps that third party as its vendor. Nothing changes for it.
//
// And a negative line on an order is not always a credit. "Free Shipping" is part
// of the price of the order: it reduces the purchase. It is not a
// credit the vendor owes us, and it is never presented as one. Only a credit
// memo, a refund or a return is a credit (lib/ap/credit_match.js).
// ============================================================================
const { normName } = require('./vendor_name');

// Amazon order numbers: 3-7-7 digits ("112-1234567-1234567"); digital orders "D01-1234567-1234567".
const ORDER_RE = /\b((?:\d{3}|D\d{2})-\d{7}-\d{7})\b/;
const AMAZON_WORD = /\bamazon\b|\bamzn\b/i;
// After normName: "Amazon.com" -> "amazon com", "Amazon.com Services LLC" -> "amazon com",
// "Amazon Business" -> "amazon business", "AMZN Mktp US" -> "amzn mktp us".
// Amazon Web Services ("amazon web") is a different, direct vendor and does not match.
const AMAZON_VENDOR_RE = /^(?:amazon|amzn)(?: com)?(?: business| marketplace| mktp| mktplace| digital)?(?: us)?$/;

/** Is this vendor name the Amazon marketplace / retail merchant itself? */
function isAmazonVendorName(name) {
  const n = normName(name);
  return !!n && AMAZON_VENDOR_RE.test(n);
}

const str = (v) => (v == null ? '' : String(v));
const lineTexts = (x) => (Array.isArray(x && x.line_items) ? x.line_items : []).map((l) => str(l && l.description));

/** The Amazon order number on the document, from the invoice number, the PO, a line, or the surrounding text. */
function amazonOrderNumber(extracted = {}, context = {}) {
  const raw = (extracted && extracted.raw_extracted) || {};
  const texts = [extracted.invoice_number, extracted.po_number, raw.order_number, ...lineTexts(extracted), context.filename, context.subject, context.text];
  for (const t of texts) { const m = str(t).match(ORDER_RE); if (m) return m[1]; }
  return null;
}

/** "Sold by: Some Seller Inc" -> "Some Seller Inc" (first one found). */
function soldByFromText(...texts) {
  for (const t of texts) {
    const m = str(t).match(/sold\s+by:?\s*([^\n;|()]{2,80})/i);
    if (m) {
      const s = m[1].replace(/\s*(?:,|\.)?\s*(?:fulfilled|shipped|ships)\s+by\b.*$/i, '').replace(/[\s,.]+$/, '').trim();
      if (s && !isAmazonVendorName(s)) return s;
    }
  }
  return null;
}

/**
 * Is Amazon the billing merchant on this document?
 * @param {object} extracted  the reader's output (vendor_name, vendor_email, invoice_number, line_items,
 *                            billing_merchant, marketplace_seller, ...)
 * @param {object} context    { filename, subject, senderEmail, text } of the door it came through
 * @returns {{ amazon_billed:boolean, order_number:string|null, seller:string|null, evidence:string[] }}
 */
function amazonBilling(extracted = {}, context = {}) {
  const x = extracted || {};
  const c = context || {};
  const evidence = [];
  const vendorIsAmazon = isAmazonVendorName(x.vendor_name);
  const merchantIsAmazon = isAmazonVendorName(x.billing_merchant);
  if (vendorIsAmazon) evidence.push(`the document names ${str(x.vendor_name).trim()} as the vendor`);
  if (merchantIsAmazon) evidence.push(`the reader found ${str(x.billing_merchant).trim()} as the billing merchant`);
  const order = amazonOrderNumber(x, c);
  const mentionFields = [x.vendor_name, x.vendor_email, x.remit_to, x.bill_to, x.billing_merchant, x.ordered_by, ...lineTexts(x), c.filename, c.subject, c.senderEmail, c.text];
  const mention = mentionFields.find((t) => AMAZON_WORD.test(str(t)));
  if (order && mention && !vendorIsAmazon && !merchantIsAmazon) evidence.push(`Amazon order number ${order} and the document or its email names Amazon`);
  const amazon_billed = vendorIsAmazon || merchantIsAmazon || !!(order && mention);
  if (!amazon_billed) return { amazon_billed: false, order_number: order, seller: null, evidence: [] };

  let seller = null;
  if (x.marketplace_seller && !isAmazonVendorName(x.marketplace_seller)) seller = str(x.marketplace_seller).trim();
  else if (x.vendor_name && !vendorIsAmazon) seller = str(x.vendor_name).trim();
  else seller = soldByFromText(...lineTexts(x), c.text);
  return { amazon_billed: true, order_number: order, seller: seller || null, evidence };
}

/** Pick the one existing Amazon vendor record from a vendor list. Never creates one. */
function pickAmazonVendor(vendors = []) {
  const hits = (vendors || []).filter((v) => v && v.is_active !== false && (isAmazonVendorName(v.name) || isAmazonVendorName(v.dba)));
  if (hits.length === 1) return { vendor: hits[0], candidates: hits };
  return { vendor: null, candidates: hits, ambiguous: hits.length > 1, missing: hits.length === 0 };
}

/** The sentence kept on the bill: the order, that Amazon billed it, and the seller for reference. */
function marketplaceNote(mk) {
  if (!mk || !mk.amazon_billed) return '';
  const parts = [`Amazon marketplace order${mk.order_number ? ` ${mk.order_number}` : ''}: billed by Amazon, so Amazon is the vendor.`];
  if (mk.seller) parts.push(`Sold by ${mk.seller} (third-party marketplace seller, kept for reference).`);
  return parts.join(' ');
}

// ---- Purchase discounts vs. vendor credits -----------------------------------------
// A discount printed on the order (free shipping, a promotion, a coupon) is part of the
// price. A credit memo, a refund or a return is a credit. Credit words win: "Promotional
// credit" or "Refund of shipping" stays a credit, so a real credit is never hidden.
const CREDIT_WORDS = /\b(?:credit(?:ed)?|refund(?:ed)?|return(?:ed)?|reimburse(?:d|ment)?|rebate|chargeback|overpay(?:ment)?|adjustment\s+for)\b/i;
const DISCOUNT_WORDS = /\b(?:free\s+shipping|shipping\s+(?:discount|savings|promotion|promo)|promotion(?:al)?|promo(?:\s+code)?|coupon|discount(?:s|ed)?|savings?|subscribe\s*(?:&|and)\s*save|lightning\s+deal|instant\s+savings|deal\s+price|price\s+match)\b/i;

/** Is this negative line a discount on the purchase (not a vendor credit)? */
function isPurchaseDiscount(description) {
  const d = str(description);
  if (!d.trim()) return false;
  if (CREDIT_WORDS.test(d)) return false;
  return DISCOUNT_WORDS.test(d);
}

module.exports = { isAmazonVendorName, amazonOrderNumber, soldByFromText, amazonBilling, pickAmazonVendor, marketplaceNote, isPurchaseDiscount, ORDER_RE };
