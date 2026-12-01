// ============================================================================
// lib/ap/card_payments.js  (Ed 2026-12-01) — pure, no database.
// ----------------------------------------------------------------------------
// Ed: "these Amazon purchases are made using debit cards, not credit cards ...
// Emma should recognize these as debit card purchases that are paid
// electronically and should not generate a check for payment."
//
// Two rules:
//   * paidElectronically(bill): a bill already paid by bank draft or by the
//     association's debit card is NEVER a check-run candidate. Today that is a
//     bill flagged auto-draft (is_ach_autopay) or any bill whose vendor is Amazon
//     (every Amazon order is charged to the card when it ships). A bill only stays
//     out of the run on its own flag before this; an Amazon bill whose flag was
//     never set (a vendor corrected after intake) could otherwise be printed.
//   * cardAccountFor(accounts): a card payment recorded without naming the bank
//     account is drawn on the association's one debit-card account (its nickname
//     says "debit card"), not on Operating Cash. A card purchase marked paid in the
//     app once credited 1000 although the card draws on the debit-card account
//     (GL 1010). With no single debit-card account, nothing is guessed.
// ============================================================================
const { isAmazonVendorName } = require('./marketplace');

const CARD_METHODS = new Set(['credit_card', 'debit_card', 'card']);

/** Is this bill paid by draft or by card, so a check must never be cut for it? */
function paidElectronically(inv) {
  if (!inv) return false;
  if (inv.is_ach_autopay === true) return true;
  const vendorName = (inv.vendors && inv.vendors.name) || inv.vendor_name || null;
  return isAmazonVendorName(vendorName);
}

/** The one active debit-card bank account of a community, or null (never a guess between several). */
function cardAccountFor(accounts = []) {
  const cards = (accounts || []).filter((a) => a && a.is_active !== false && /debit\s*card/i.test(String(a.account_nickname || '')));
  return cards.length === 1 ? cards[0] : null;
}

const isCardMethod = (m) => CARD_METHODS.has(String(m || '').toLowerCase());

module.exports = { paidElectronically, cardAccountFor, isCardMethod };
