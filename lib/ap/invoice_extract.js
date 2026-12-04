// ============================================================================
// lib/ap/invoice_extract.js  (Ed 2026-07-08)
// ----------------------------------------------------------------------------
// Extract the fields Emma needs off a vendor invoice PDF, so it can be loaded
// into ap_invoices and deduped. Returns cents (like the rest of the ledger).
// Amounts and dates are what the dedup engine keys on, so they matter most —
// if the model can't find a total or a date, the intake holds the invoice for
// manual entry rather than guessing (a wrong amount is worse than a hold).
// ============================================================================
const { route: aiRoute } = require('../../lib/ai/router');
const Anthropic = require('../../lib/ai/anthropic');
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const PROMPT = `You are reading a single vendor INVOICE (or bill/statement) that an HOA
management company received for payment. Extract ONLY what is printed. Return a
JSON object of exactly this shape (no prose, no markdown fence):

{
  "vendor_name":      "string — the company billing us (the 'from' / remit-to company), or null. On a marketplace order (Amazon), this is the marketplace that charged the payment (e.g. 'Amazon.com'), NOT the 'Sold by' seller",
  "billing_merchant": "string — the merchant that charged the payment for this order (e.g. 'Amazon.com' for any Amazon order, including one 'Sold by' a third party), or null",
  "marketplace_seller": "string — the third-party seller printed as 'Sold by' on a marketplace order, when it is not the marketplace itself, or null",
  "order_number":     "string — the marketplace order number exactly as printed (e.g. an Amazon 'Order #'), or null",
  "vendor_email":     "string — vendor email if shown, else null",
  "remit_to":         "string — the vendor's full remit/payment mailing address as printed, else null",
  "remit_address":    { "line1": "street or PO Box, else null", "line2": "suite/unit/building, else null", "city": "string or null", "state": "2-letter state, else null", "zip": "ZIP, else null" },
                  // the VENDOR's OWN remit-to / return mailing address (where a
                  // paper check is mailed) — NOT the bill-to / customer (the HOA
                  // or its management company / Bedrock). Null fields if absent.
  "invoice_number":   "string — the vendor's invoice/bill number exactly as printed, or null if none",
  "invoice_date":     "YYYY-MM-DD — the invoice date, or null",
  "due_date":         "YYYY-MM-DD — the due date if shown, or null",
  "terms":            "string — payment terms e.g. 'Net 30', 'Due on Receipt', or null",
  "po_number":        "string — purchase order number if shown, else null",
  "account_number":   "string — the utility/vendor ACCOUNT number this bill is for (common on utility bills like water/electric), exactly as printed, or null",
  "service_period_start": "YYYY-MM-DD — start of the billing/service period this bill covers, or null",
  "service_period_end":   "YYYY-MM-DD — end of the billing/service period this bill covers, or null",
  "auto_draft":       <true|false — does the bill say it is paid by bank draft / auto-pay / ACH / 'DO NOT PAY' / automatic withdrawal? true only if clearly stated>,
  "subtotal":         <number — dollars, or null>,
  "tax":              <number — dollars, or null>,
  "total":            <number — dollars, the AMOUNT DUE NOW / invoice total (the single most important field)>,
  "is_deposit_invoice": <true|false — is this a DEPOSIT / progress invoice where only a PORTION is due now (says "DEPOSIT INVOICE", "X% deposit due upon order", "DEPOSIT AMOUNT DUE", "balance due upon completion")? A normal full bill is false>,
  "deposit_amount":   <number dollars — the amount DUE NOW (the deposit) when is_deposit_invoice, else null>,
  "remaining_balance":<number dollars — the balance due later / on completion when is_deposit_invoice, else null>,
  "project_total":    <number dollars — the full project total (with tax) the deposit is a portion of, else null>,
  "property_or_community_hint": "string — the association / community / property the work or goods were FOR (its bill-to association, service location or ship-to), or null. NEVER the ordering account, buyer profile or 'Placed by' name: put that in ordered_by",
  "bill_to":          "string — the bill-to name and address exactly as printed, or null",
  "service_location": "string — the service address, ship-to or delivery location exactly as printed, or null",
  "ordered_by":       "string — the ordering account, buyer profile or 'Placed by' / 'Ordered by' / account-holder name (e.g. an Amazon Business account name), or null. This names who placed the order, NOT who the expense belongs to",
  "payment_account_last4": "string — the last digits of the bank account or card the bill says paid it (e.g. 'Bank account ***313' -> '313'), digits only, or null",
  "line_items": [ { "description":"string", "amount": <number dollars> } ],
                  // EVERY line on the bill, in order, including NEGATIVE lines
                  // (credits, discounts, adjustments) — a credit line is the most
                  // important line on a bill, never drop it. The lines must sum to
                  // 'total'. If the bill has a "Product or service" column as well
                  // as a description, combine them: "Lifeguard Service — credit for
                  // days closed in June". The product name is what tells us which
                  // expense account the line belongs to.
  "looks_like_invoice": <true|false — is this actually a bill/invoice/statement to pay, vs. something else?>
}

Rules:
- Amounts are plain dollars (no $ or commas). 'total' is the amount we owe.
- If the document is clearly NOT an invoice/bill (e.g. a letter, a receipt already paid, a contract), set looks_like_invoice=false and fill what you can.
- Never invent an invoice number, amount, or date. Use null when it isn't printed.
- DATES AND YEARS: every date comes from the bill's OWN statement/invoice date, due date and service/meter-read period. Bills often print two-digit years (08/14/26): a two-digit year YY means 20YY, read from that same date, so 08/14/26 is 2026-08-14. NEVER take a year from anywhere else: not from a page footer, a form or revision stamp ("Rev. 10/2024", "10/2024"), a rate schedule, a printed insert, a copyright line or a prior-period history table. If a date's year is not printed with that date, use the year of the statement date. The due date and service period belong to the same billing cycle as the statement date.
- Multi-page bills: the account number and statement/invoice number are the ones printed on the FIRST page (the statement header). A later page (remittance stub, rate insert, usage history) repeating them in smaller or fainter print does not override page 1.
- MARKETPLACE ORDERS (Amazon): Amazon charges the payment for every Amazon order, including items "Sold by" a third-party seller. vendor_name and billing_merchant are the marketplace (e.g. "Amazon.com"); the third party goes in marketplace_seller; invoice_number is the order number. Discounts printed on the order ("Free Shipping", "Promotion Applied", a coupon) are NEGATIVE line items, described exactly as printed: they reduce the purchase.
- auto_draft: set true ONLY when the bill explicitly says it's auto-drafted / bank draft / do-not-pay / auto-pay. Otherwise false.
- DEPOSIT / PROGRESS invoices: some bills charge only a PORTION now ("50% deposit due upon order", "DEPOSIT AMOUNT DUE", "balance due upon completion"). When so: set is_deposit_invoice=true, put the amount DUE NOW in BOTH 'total' and 'deposit_amount' (we pay only the deposit), the later balance in 'remaining_balance', and the full figure in 'project_total'. line_items should be ONE line describing the deposit for the amount due now (e.g. "50% deposit — 2 shade structures @ 20227 Memorial Pass") — the project total and tax are context, NOT separately payable now, so do not list them as payable lines.`;

const toCents = (n) => (n == null || isNaN(Number(n))) ? null : Math.round(Number(n) * 100);

// Structured vendor remit address → clean fields, or null if no street/PO box.
function normalizeRemit(a) {
  if (!a || typeof a !== 'object') return null;
  const clean = (s) => { const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return t || null; };
  const line1 = clean(a.line1);
  if (!line1) return null;
  let state = clean(a.state);
  if (state && /^texas$/i.test(state)) state = 'TX';
  if (state) state = state.toUpperCase().slice(0, 2);
  return { line1, line2: clean(a.line2), city: clean(a.city), state, zip: clean(a.zip) };
}

// PURE. The reader's JSON object. The reader sometimes says something before the object ("This document contains two
// invoices ..." on Martha's two-invoice High Tech Lawn scan, Ed 2026-12-04, which stranded the bill as unreadable):
// when the whole reply is not JSON, the first balanced {...} object in it is taken. Nothing is guessed: no object, or
// one that does not parse, is still an error.
function parseReaderJson(text) {
  const cleaned = String(text || '').replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  try { return JSON.parse(cleaned); } catch (first) {
    const start = cleaned.indexOf('{');
    if (start >= 0) {
      let depth = 0; let inStr = false; let esc = false;
      for (let i = start; i < cleaned.length; i++) {
        const ch = cleaned[i];
        if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
        if (ch === '"') inStr = true;
        else if (ch === '{') depth++;
        else if (ch === '}' && --depth === 0) {
          try { return JSON.parse(cleaned.slice(start, i + 1)); } catch (_) { break; }
        }
      }
    }
    throw new Error(`Invoice extraction returned malformed JSON: ${first.message}`);
  }
}

// input: a PDF Buffer (every existing caller), or a bill file from
// lib/ap/bill_files.js ({ kind: 'pdf'|'image'|'docx', buffer, mediaType, text }).
async function extractInvoice(input) {
  const t0 = Date.now();
  const { contentBlockFor } = require('./bill_files');
  const completion = await anthropic.messages.create({
    model: aiRoute('ap.invoice_extract'),
    max_tokens: 4000,
    messages: [{
      role: 'user',
      content: [
        contentBlockFor(input),
        { type: 'text', text: PROMPT },
      ],
    }],
  });
  const text = completion.content?.[0]?.text || '';
  const p = parseReaderJson(text);
  // The model's output BEFORE any post-processing, kept with the extraction so a
  // held bill shows what the reader actually said (CLAUDE.md: raw_extracted).
  const raw_extracted = JSON.parse(JSON.stringify(p));
  console.log('[ap.invoice_extract] model returned:', JSON.stringify({ invoice_number: p.invoice_number ?? null, invoice_date: p.invoice_date ?? null, due_date: p.due_date ?? null, account_number: p.account_number ?? null, service_period_start: p.service_period_start ?? null, service_period_end: p.service_period_end ?? null, total: p.total ?? null }));

  return {
    vendor_name: p.vendor_name || null,
    billing_merchant: p.billing_merchant || null,
    marketplace_seller: p.marketplace_seller || null,
    vendor_email: p.vendor_email || null,
    remit_to: p.remit_to || null,
    remit_address: normalizeRemit(p.remit_address),
    invoice_number: p.invoice_number ? String(p.invoice_number).trim() : null,
    invoice_date: p.invoice_date || null,
    due_date: p.due_date || null,
    terms: p.terms || null,
    po_number: p.po_number || null,
    account_number: p.account_number ? String(p.account_number).trim() : null,
    service_period_start: /^\d{4}-\d{2}-\d{2}/.test(p.service_period_start || '') ? p.service_period_start.slice(0, 10) : null,
    service_period_end: /^\d{4}-\d{2}-\d{2}/.test(p.service_period_end || '') ? p.service_period_end.slice(0, 10) : null,
    auto_draft: p.auto_draft === true,
    subtotal_cents: toCents(p.subtotal),
    tax_cents: toCents(p.tax),
    total_cents: toCents(p.total),
    is_deposit_invoice: p.is_deposit_invoice === true,
    deposit_amount_cents: toCents(p.deposit_amount),
    remaining_balance_cents: toCents(p.remaining_balance),
    project_total_cents: toCents(p.project_total),
    community_hint: p.property_or_community_hint || null,
    bill_to: p.bill_to || null,
    service_location: p.service_location || null,
    ordered_by: p.ordered_by || null,
    payment_account_last4: p.payment_account_last4 ? String(p.payment_account_last4).replace(/\D/g, '') || null : null,
    line_items: Array.isArray(p.line_items) ? p.line_items : [],
    looks_like_invoice: p.looks_like_invoice !== false,
    raw_extracted,
    _duration_ms: Date.now() - t0,
  };
}

module.exports = { extractInvoice, toCents, parseReaderJson };
