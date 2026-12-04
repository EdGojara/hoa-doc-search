// ============================================================================
// lib/portal/account_view.js  (Ed 2026-12-01, My Account & Payments)
// ----------------------------------------------------------------------------
// The data behind the homeowner portal's "My Account & Payments" page
// (public/portal-account.html, GET /api/portal/account). It is a VIEW over
// existing sources; it computes no balance of its own and has no payment path:
//
//   balance + history    lib/ar/current_owner_ledger (v_current_owner_balance,
//                        v_current_owner_ledger): the current owner's tenure
//                        only, the same reader as /api/portal/transactions,
//                        statements, Homeowner 360 and Claire.
//   running balance      derived server-side from those same ordered rows; the
//                        last figure must equal the balance view, or the
//                        history is refused (reconciled:false, no numbers).
//   descriptions         lib/statements/homeowner_descriptions (the shared
//                        homeowner label mapper; the printed statement uses
//                        the same function), with a last leak guard.
//   who may see it       the caller passes a property already resolved by
//                        resolveScopedProperty (owner_access + portal_open) and
//                        the financial_access decision for its association.
//   pay / instructions   /portal/pay is the only online payment path; when
//                        payments are off, the mailed-check instructions use
//                        lib/payments/remit_address (same address as the
//                        printed statement coupon).
//   upcoming assessment  lib/portal/upcoming_assessment (shown as upcoming,
//                        never as posted); absent module or error = none.
//   receipts             the payments table, this lot, this person's own
//                        online payments; wording from payment_receipts.
//
// Never writes anything.
// ============================================================================
'use strict';

const { currentOwnerActivity } = require('../ar/current_owner_ledger');

const CONTACT = { email: 'info@bedrocktx.com', phone: '(832) 588-2485' };
const NOT_YET_AVAILABLE = 'Online account balances and payments are not yet available for your association. You can pay by mail using the instructions below, and we are happy to help with any question about your account.';

// ---- transaction type -------------------------------------------------------
// charge | payment | credit | adjustment | balance_forward, from the ledger's
// own txn_type and the sign of the amount (positive = owed).
function kindOf(t) {
  const type = String((t && t.txn_type) || '').toLowerCase();
  const amt = Number((t && t.amount_cents) || 0);
  if (type === 'balance_brought_forward') return 'balance_forward';
  if (type === 'payment') return amt <= 0 ? 'payment' : 'adjustment';
  if (type === 'credit') return amt <= 0 ? 'credit' : 'adjustment';
  if (type === 'adjustment') return 'adjustment';
  if (type === 'charge') return amt >= 0 ? 'charge' : 'credit';
  return amt >= 0 ? 'charge' : 'credit';
}
const KIND_LABEL = { charge: 'Charge', payment: 'Payment', credit: 'Credit', adjustment: 'Adjustment', balance_forward: 'Balance forward' };

// ---- homeowner-facing description ------------------------------------------
// ONE mapper: lib/statements/homeowner_descriptions.js (PR #622), the same
// function the printed statement uses, so a line reads the same in the portal
// and on paper. This page adds no mapping of its own; it only keeps a last
// guard so that if a stored line ever slips past the mapper with an account
// number, an address or a record id, the homeowner sees the plain type instead.
const { homeownerDescription: sharedDescription } = require('../statements/homeowner_descriptions');
const LEAK_RE = /vantaca|\bacct\b|account|\bcase\b|\binv\b|invoice|[0-9a-f]{8}-[0-9a-f]{4}|\b[A-Z]{2,4}-[A-Z]{2,4}-\d|\(VP\)|\bre:|\d{3,6}\s+[A-Z][a-z]+\s+[A-Z]?[a-z]*\s*(street|st|drive|dr|lane|ln|way|court|ct|trail|trl|road|rd|circle|cir|pass|path|cove|bend|place|pl|blvd|parkway|pkwy)\b|\d{7,}/i;
function homeownerDescription(t) {
  const kind = kindOf(t);
  let label = '';
  try { label = (sharedDescription(t || {}) || {}).label || ''; } catch (e) { console.warn('[account_view] description mapper failed:', e.message); }
  const s = String(label).trim().replace(/[–—]/g, '-');
  if (!s || LEAK_RE.test(s) || s.length > 70) return KIND_LABEL[kind] || 'Account activity';
  return s;
}

// ---- history with a running balance ----------------------------------------
// rows: the current owner's ledger in authoritative order (oldest first).
// Returns newest first. reconciled is false when the rows do not foot to the
// balance view; then no rows and no numbers are returned.
function buildHistory(rowsAsc, balanceCents) {
  const rows = rowsAsc || [];
  const total = rows.reduce((a, r) => a + Math.round(Number(r.amount_cents || 0)), 0);
  const expected = balanceCents == null ? 0 : Math.round(Number(balanceCents));
  if (total !== expected) return { reconciled: false, rows: [], final_running_cents: null, expected_cents: expected };
  let run = 0;
  const out = rows.map((t) => {
    const amt = Math.round(Number(t.amount_cents || 0));
    run += amt;
    const kind = kindOf(t);
    return {
      id: t.id, date: String(t.transaction_date || '').slice(0, 10), kind, type_label: KIND_LABEL[kind],
      description: homeownerDescription(t),
      charge_cents: amt > 0 ? amt : 0, credit_cents: amt < 0 ? -amt : 0,
      running_balance_cents: run,
    };
  });
  return { reconciled: true, rows: out.reverse(), final_running_cents: run, expected_cents: expected };
}

// ---- mailed-check instructions ----------------------------------------------
function mailInstructions(remit, accountNumber) {
  const name = (remit && remit.name) || 'your association';
  return {
    payable_to: name,
    account_number: accountNumber || null,
    mail_to: String((remit && remit.block) || '').split(/\n+/).map((l) => l.trim()).filter(Boolean),
    steps: [
      `Make your check payable to ${name}${/\.$/.test(name) ? '' : '.'}`,
      accountNumber ? `Write your account number (${accountNumber}) on the check.` : 'Write your account number on the check. It is printed on your statement.',
      'Mail it with your statement coupon to the address below.',
      'Please allow 10 to 15 business days for mailed checks to be processed.',
    ],
    contact: CONTACT,
  };
}

async function upcomingFor(supabase, communityId, propertyId) {
  try {
    // eslint-disable-next-line global-require
    const mod = require('./upcoming_assessment');
    if (!mod || typeof mod.upcomingAssessmentFor !== 'function') return null;
    const u = await mod.upcomingAssessmentFor(supabase, { communityId, propertyId });
    if (!u || u.billed !== false) return null;   // upcoming only; never anything that reads as posted
    return { fiscal_year: u.fiscal_year || null, amount_cents: u.amount_cents == null ? null : Number(u.amount_cents), due_date: u.due_date || null, label: u.label || null, note: u.note || null,
      current_balance_cents: u.current_balance_cents == null ? null : Number(u.current_balance_cents), total_payable_cents: u.total_payable_cents == null ? null : Number(u.total_payable_cents),
      total_label: u.total_label || null, total_basis: u.total_basis || null,
      pending_payments_cents: u.pending_payments_cents == null ? null : Number(u.pending_payments_cents) };
  } catch (e) {
    if (e && e.code !== 'MODULE_NOT_FOUND') console.warn('[account_view] upcoming assessment unavailable:', e.message);
    return null;
  }
}

// ---- receipts ---------------------------------------------------------------
const RECEIPT_COLS = 'id, community_id, property_id, contact_id, portal_user_id, payment_group_id, product_type, fee_type, amount_cents, payment_method_type, initiated_by, settlement_state, posting_state, settled_at, created_at, confirmation_number, processor_metadata';
function isOwnPayment(p, user, propertyId) {
  if (!p || String(p.property_id) !== String(propertyId)) return false;
  if (p.product_type !== 'assessment_payment' || p.fee_type !== 'assessment') return false;
  if (p.initiated_by === 'live_verification') return false;
  const mine = (p.portal_user_id && String(p.portal_user_id) === String(user.id)) || (p.contact_id && user.contact_id && String(p.contact_id) === String(user.contact_id));
  return !!mine;
}
function receiptStatus(p) {
  if (p.posting_state === 'reversed') return 'refunded';
  if (p.settlement_state === 'settled') return 'paid';
  if (p.settlement_state === 'processing') return 'processing';
  return null;
}
async function ownReceipts(supabase, user, propertyId) {
  const { data, error } = await supabase.from('payments').select(RECEIPT_COLS)
    .eq('property_id', propertyId).eq('product_type', 'assessment_payment').eq('fee_type', 'assessment')
    .order('created_at', { ascending: false }).limit(50);
  if (error) throw new Error('payments read failed: ' + error.message);
  return (data || []).filter((p) => isOwnPayment(p, user, propertyId) && receiptStatus(p)).map((p) => ({
    id: p.id, confirmation_number: p.confirmation_number || null, status: receiptStatus(p),
    amount_cents: Math.abs(Number(p.amount_cents) || 0), date: p.settled_at || p.created_at,
  }));
}

// The printable receipt for one of the caller's own payments on this lot,
// worded by lib/payments/payment_receipts (the emailed receipt). null = not theirs / not available.
async function receiptHtml(supabase, user, propertyId, paymentId) {
  if (!paymentId || !/^[0-9a-zA-Z-]{8,64}$/.test(String(paymentId))) return null;
  const { data: p, error } = await supabase.from('payments').select(RECEIPT_COLS).eq('id', paymentId).maybeSingle();
  if (error) throw new Error('payment read failed: ' + error.message);
  if (!isOwnPayment(p, user, propertyId)) return null;
  const st = receiptStatus(p);
  if (st !== 'paid' && st !== 'processing') return null;
  const [feesR, commR, propR] = await Promise.all([
    supabase.from('payments').select('id, fee_type, amount_cents').eq('payment_group_id', p.payment_group_id),
    supabase.from('communities').select('id, name, hoa_legal_name').eq('id', p.community_id).maybeSingle(),
    supabase.from('properties').select('id, street_address').eq('id', p.property_id).maybeSingle(),
  ]);
  for (const r of [feesR, commR, propR]) if (r.error) throw new Error('receipt read failed: ' + r.error.message);
  const feeCents = (feesR.data || []).filter((r) => r.id !== p.id && r.fee_type !== 'assessment').reduce((s, r) => s + Math.abs(Number(r.amount_cents) || 0), 0);
  const meta = p.processor_metadata || {};
  const { renderPaymentNotice } = require('../payments/payment_receipts');
  const msg = renderPaymentNotice({
    kind: st === 'paid' ? 'receipt' : 'submitted', confirmationNumber: p.confirmation_number || 'Pending',
    associationName: commR.data && (commR.data.hoa_legal_name || commR.data.name), communityName: commR.data && commR.data.name,
    propertyAddress: propR.data && propR.data.street_address, appliedCents: p.amount_cents, feeCents,
    methodType: p.payment_method_type, methodDisplay: meta.method_display || null,
    dateIso: st === 'paid' ? (p.settled_at || p.created_at) : p.created_at,
    submittedIso: p.created_at || null,
  });
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${msg.subject.replace(/[<>&]/g, '')}</title>`
    + '<style>body{background:#F5F4ED;margin:0;padding:28px 16px;}main{background:#fff;max-width:600px;margin:0 auto;padding:28px;border:1px solid #E5E3DA;border-radius:10px;}'
    + '.bar{max-width:600px;margin:0 auto 12px;display:flex;justify-content:space-between;font-family:Inter,Arial,sans-serif;font-size:13px;}.bar a,.bar button{color:#0B1D34;background:#fff;border:1px solid #E5E3DA;border-radius:6px;padding:7px 12px;text-decoration:none;cursor:pointer;font-size:13px;}'
    + '@media print{.bar{display:none;}body{background:#fff;padding:0;}main{border:0;}}</style></head><body>'
    + '<div class="bar"><a href="/portal/account">Back to My Account</a><button type="button" onclick="window.print()">Print or save as PDF</button></div>'
    + `<main>${msg.html}</main></body></html>`;
}

// ---- billing contact (read-only) ---------------------------------------------
async function billingContact(supabase, propertyId) {
  const { data: o, error } = await supabase.from('v_current_property_owners').select('*').eq('property_id', propertyId).maybeSingle();
  if (error) throw new Error('owner read failed: ' + error.message);
  if (!o) return { owner: null, contact: null };
  const { ownerDisplayName } = require('../contacts/owner_display_name');
  const { addresseeOf } = require('../mail/mailing_address');
  const name = ownerDisplayName(o.owner_name) || '';
  const a = addresseeOf(o, o, name || 'Property Owner');
  const lines = [a.street, a.cityline].join('\n').split(/\n+/).map((l) => l.trim()).filter(Boolean);
  return {
    owner: o,
    contact: { name: name || null, mailing_address: lines, email: o.owner_email || null, phone: o.owner_phone || null,
      update_note: `To update your billing or mailing information, email ${CONTACT.email}.` },
  };
}

// ---- the page ---------------------------------------------------------------
// opts: { user, prop (scoped), properties (scoped list), access (financial_access,
//         already narrowed by the connected-account check), zero (noActivityZeroBalance
//         result or null), legalHold ({ ok, hold } from lib/payments/legal_hold) }
//         payAccess: the client copy of lib/payments/homeowner_checkout.paymentAccess for this
//         lot ({ mode: 'pay'|'preview'|'none', message, button_label }); 'none' = no Pay link.
async function accountView(supabase, { user, prop, properties, access, zero, legalHold, payAccess = null }) {
  const community = prop.communities || {};
  const out = {
    property: { id: prop.id, address: prop.street_address || '' },
    community: { id: prop.community_id, name: community.name || null },
    properties: (properties || []).map((p) => ({ id: p.id, address: p.street_address || '', community_name: (p.communities && p.communities.name) || null, selected: String(p.id) === String(prop.id) })),
    balance_available: !!(access && access.balance),
    contact: CONTACT,
  };

  const { data: comm, error: ce } = await supabase.from('communities')
    .select('name, legal_name, hoa_legal_name, letter_pay_to_name, letter_pay_to_address').eq('id', prop.community_id).maybeSingle();
  if (ce) throw new Error('association read failed: ' + ce.message);
  const assocName = (comm && (comm.hoa_legal_name || comm.legal_name || comm.name)) || community.name || 'Your association';
  const remit = require('../payments/remit_address').remitTo(comm || {}, assocName);

  // Both states: the verified lot, its association, the mail-in instructions
  // (same remit source as the statement coupon), the billing contact and the
  // account number to write on a check. None of these is a balance figure.
  out.community.association_name = assocName;
  out.property.lot_number = prop.lot_number || null;
  const { owner, contact } = await billingContact(supabase, prop.id);
  const LBX = require('../payments/lockbox');
  const accountNumber = owner ? LBX.remittanceNumber(owner, LBX.lockboxFor(comm && comm.name)) || null : null;
  out.billing_contact = contact;
  out.account_number = accountNumber;

  // Balances not enabled for this association (Ed 2026-12-01: My Account is
  // always shown): say plainly that online balances and payments are not yet
  // available, and return NO financial data: no balance (not even $0.00), no
  // history, no statement, no upcoming amount, no receipts, no Pay, no AutoPay.
  if (!out.balance_available) {
    out.reason = (access && access.reason) || 'balance_off';
    out.detail = NOT_YET_AVAILABLE;
    out.payments = { online: false, autopay: false, instructions: mailInstructions(remit, accountNumber) };
    out.statement_available = false;
    return out;
  }

  // The balance: the shared resolver behind the portal home and /balance
  // (lib/ar/resolve_current_ar: the current owner's ledger balance view, else
  // the lot's balance snapshot), so this page and the home card always agree.
  // The history: the current owner's ledger rows. Whenever there are rows,
  // they must foot to the balance shown, or nothing is shown.
  const { resolveCurrentAR } = require('../ar/resolve_current_ar');
  const ar = await resolveCurrentAR(supabase, { propertyId: prop.id, vantacaAccountId: prop.vantaca_account_id, communityId: prop.community_id });
  const rows = await currentOwnerActivity(supabase, prop.id, { ascending: true });
  let balanceCents = null; let asOf = null;
  if (ar && ar.balance_cents != null) { balanceCents = Number(ar.balance_cents); asOf = ar.as_of || null; }
  else if (!rows.length && zero) { balanceCents = 0; asOf = zero.as_of; }
  const hist = !rows.length ? { reconciled: true, rows: [], final_running_cents: null } : buildHistory(rows, balanceCents == null ? 0 : balanceCents);
  if (rows.length && balanceCents == null) hist.reconciled = false;
  if (!hist.reconciled) {
    console.error(`[account_view] ledger does not foot for property ${String(prop.id).slice(0, 8)}: rows ${rows.length}, balance view ${balanceCents}`);
    out.reconciled = false;
    out.error = 'account_history_unavailable';
    out.detail = 'Your account details are being reviewed and are not available online right now. Please contact us for your balance.';
    out.payments = { online: false, instructions: mailInstructions(remit, accountNumber) };
    return out;
  }
  out.reconciled = true;
  out.balance = balanceCents == null ? null : {
    balance_cents: balanceCents,
    amount_due_cents: Math.max(0, balanceCents),
    credit_cents: balanceCents < 0 ? -balanceCents : 0,
    due: balanceCents > 0 ? 'due_now' : null,
    as_of: asOf,
  };
  out.shown_through = access.ledger_through || null;
  out.history = hist.rows;
  out.history_final_running_cents = hist.final_running_cents;
  out.upcoming = await upcomingFor(supabase, prop.community_id, prop.id);
  // The summary at the top (Ed 2026-12-04): the same one the home card and /balance send; the balance is
  // "as of" the VERIFIED ledger-through date, never the date of the lot's last transaction.
  out.balance_summary = balanceCents == null ? null
    : await require('./balance_summary').summaryFor(supabase, { communityId: prop.community_id, propertyId: prop.id, balanceCents, access, upcoming: out.upcoming });
  if (out.balance && out.balance_summary && out.balance_summary.as_of) out.balance.as_of = out.balance_summary.as_of;

  // Account with counsel: no Pay, no statement download; the firm instead.
  const hold = legalHold && legalHold.hold;
  if (legalHold && legalHold.ok === false) {
    out.payments = { online: false, unavailable: true, instructions: mailInstructions(remit, accountNumber) };
  } else if (hold) {
    const LH = require('../payments/legal_hold');
    out.legal_hold = LH.legalHoldRefusal(hold).legal_hold;
    out.payments = { online: false, legal_hold: true };
  } else {
    const online = access.payments === true;
    const mayOpen = !payAccess || payAccess.mode !== 'none';
    out.payments = {
      online,
      pay_url: online && mayOpen && balanceCents != null && balanceCents > 0 ? '/portal/pay?property_id=' + encodeURIComponent(prop.id) : null,
      access: payAccess,
      instructions: mailInstructions(remit, accountNumber),
    };
  }
  // The statement prints this owner's ledger. Offered only when that ledger
  // totals the balance shown here (a lot whose balance comes from a snapshot
  // with no ledger rows behind it gets "contact us" instead of a statement that
  // would disagree with this page).
  const ledgerTotal = hist.final_running_cents == null ? 0 : hist.final_running_cents;
  out.statement_available = !hold && ledgerTotal === (balanceCents == null ? 0 : balanceCents);
  try { out.receipts = await ownReceipts(supabase, user, prop.id); }
  catch (e) { console.warn('[account_view] receipts unavailable:', e.message); out.receipts = null; }
  return out;
}

// The statement PDF's HTML: the canonical assessment statement, current
// owner's tenure, homeowner descriptions, refused unless the ledger foots.
async function statementHtml(supabase, propertyId) {
  const S = require('../statements/assessment_statement');
  const d = await S.buildStatementData(supabase, propertyId, { homeownerLabel: homeownerDescription });
  // The statement must show the same balance as the page and the portal home.
  const { data: p, error } = await supabase.from('properties').select('id, vantaca_account_id, community_id').eq('id', propertyId).maybeSingle();
  if (error || !p) throw new Error('property read failed');
  const ar = await require('../ar/resolve_current_ar').resolveCurrentAR(supabase, { propertyId, vantacaAccountId: p.vantaca_account_id, communityId: p.community_id });
  const shown = ar && ar.balance_cents != null ? Number(ar.balance_cents) : 0;
  if (shown !== Number(d.prior_balance_cents)) throw new Error(`statement balance ${d.prior_balance_cents} differs from the portal balance ${shown}: held for review`);
  return S.renderStatementHTML(d);
}

module.exports = { NOT_YET_AVAILABLE, kindOf, KIND_LABEL, homeownerDescription, buildHistory, mailInstructions, accountView, ownReceipts, receiptHtml, statementHtml, isOwnPayment, LEAK_RE };
