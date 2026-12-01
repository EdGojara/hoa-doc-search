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
//   descriptions         lib/statements/assessment_statement activityLabel (the
//                        homeowner wording on printed statements), plus a
//                        stricter clean-up for portal lines (no record ids,
//                        no account or case numbers, no addresses).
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

const { currentOwnerBalance, currentOwnerActivity } = require('../ar/current_owner_ledger');
const { activityLabel } = require('../statements/assessment_statement');

const CONTACT = { email: 'info@bedrocktx.com', phone: '(832) 588-2485' };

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
// Internal posting text must never reach a homeowner: record ids, account or
// case numbers, invoice numbers, street addresses, processor references.
const LEAK_RE = /vantaca|\bacct\b|account|\bcase\b|\binv\b|invoice|attorney inv|[0-9a-f]{8}-[0-9a-f]{4}|\b[A-Z]{2,4}-[A-Z]{2,4}-\d|\(VP\)|\bVP\b|\bre:|\d{3,6}\s+[A-Z][a-z]+\s+[A-Z]?[a-z]*\s*(street|st|drive|dr|lane|ln|way|court|ct|trail|trl|road|rd|circle|cir|pass|path|cove|bend|place|pl|blvd|parkway|pkwy)\b|\d{5,}/i;
const CATEGORY_WORDS = {
  late_fee: 'Late fees', interest: 'Late interest', assessment: 'Assessment', admin_fee: 'Administrative fee',
  certified_letter: 'Certified letter fee', attorney_fee: 'Legal fees', attorney_fee_other: 'Legal fees', fine: 'Fines',
  payment: 'Payment', other: null, prepaid: 'Prepaid credit',
};
function tidyCategory(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (Object.prototype.hasOwnProperty.call(CATEGORY_WORDS, s.toLowerCase())) return CATEGORY_WORDS[s.toLowerCase()];
  const v = s.replace(/^balance forward\s*-\s*/i, '').split(/\s+-\s+/)[0].replace(/_/g, ' ').trim();
  if (!v || LEAK_RE.test(v) || v.length > 40 || /^[A-Z]{2,5}-?\d+$/i.test(v) || /\d{3,}/.test(v)) return null;
  if (/^bankruptcy$/i.test(v)) return null;
  return v.charAt(0).toUpperCase() + v.slice(1);
}
function homeownerDescription(t) {
  const kind = kindOf(t);
  const raw = String((t && t.description) || '').trim();
  let s;
  try { s = activityLabel(t || {}); } catch (_) { s = raw; }
  s = String(s || '').trim();
  const initial = /-\s*initial balance\b/i.test(s);
  const rules = [
    [/^opening prepaid|^opening balance .*\(prepaid\)/i, () => 'Prepaid credit forward'],
    [/^opening balance\b/i, () => { const m = /\(([^)]*)\)\s*$/.exec(s); const c = tidyCategory(m && m[1]); return c ? `Balance forward: ${c}` : 'Balance forward'; }],
    [/^prior balance$|^balance forward\b|^initial balance$/i, () => 'Balance forward'],
    [/late interest adjustment|interest correction/i, () => 'Late interest adjustment'],
    [/^(late )?interest\b/i, () => 'Late interest'],
    [/^late fees?\b/i, () => 'Late fee'],
    [/^nsf\b|insufficient funds|returned payment fee/i, () => 'Returned payment fee'],
    [/^returned (check|payment)/i, () => 'Returned payment'],
    [/^payment refunded|customer requested refund/i, () => 'Payment refunded'],
    [/^legal fees?\b.*correction/i, () => 'Legal fees adjustment'],
    [/^legal fees?\b/i, () => 'Legal fees'],
    [/^capitalization fee/i, () => 'Capitalization fee'],
    [/^certified letter/i, () => 'Certified letter fee'],
    [/^acc application/i, () => 'ACC application fee'],
    [/builder assessment/i, () => 'Builder assessment'],
    [/^prorated \d{4} annual assessment/i, () => 'Prorated annual assessment'],
    [/^(\d{4} )?annual assessment/i, () => { const y = /^(\d{4}) /.exec(s); return `${y ? y[1] + ' ' : ''}Annual assessment`; }],
    [/^payment plan fee/i, () => 'Payment plan fee'],
    [/^pool card|^pool key/i, () => 'Pool card'],
    [/^force mow/i, () => 'Force mow fee'],
    [/^administrative fee|^admin fee/i, () => 'Administrative fee'],
    [/^unable to locate account/i, () => 'Returned payment fee'],
    [/^online payment/i, () => s.replace(/\s*\((settled|deposited)[^)]*\)/ig, '')],
    [/^payment received/i, () => s],
  ];
  let out = null;
  for (const [re, fn] of rules) { if (re.test(s)) { out = fn(); break; } }
  if (!out) {
    // Generic: the charge name before any internal qualifier.
    out = s.replace(/\s*-\s*initial balance\b.*$/i, '').split(/\s+-\s+|\s*[:,(]\s*/)[0].trim();
  }
  if (initial && !/balance forward/i.test(out)) out += ' (opening balance)';
  const ownCheck = /^Payment received \(check #\d{1,12}\)$/.test(out);   // the homeowner's own check number
  if (!out || (!ownCheck && LEAK_RE.test(out)) || out.length > 70) out = KIND_LABEL[kind] || 'Account activity';
  return out.replace(/[–—]/g, '-');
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
      `Make your check payable to ${name}.`,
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
    return { fiscal_year: u.fiscal_year || null, amount_cents: u.amount_cents == null ? null : Number(u.amount_cents), due_date: u.due_date || null, label: u.label || null, note: u.note || null };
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
async function accountView(supabase, { user, prop, properties, access, zero, legalHold }) {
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

  // Fail closed: balances not enabled for this association. Nothing financial
  // (no balance, no history, no account number, no statements, no receipts).
  if (!out.balance_available) {
    out.reason = (access && access.reason) || 'balance_off';
    out.detail = require('./financial_access').HIDDEN_REASON;
    out.payments = { online: false, instructions: mailInstructions(remit, null) };
    return out;
  }

  const { owner, contact } = await billingContact(supabase, prop.id);
  const LBX = require('../payments/lockbox');
  const accountNumber = owner ? LBX.remittanceNumber(owner, LBX.lockboxFor(comm && comm.name)) || null : null;
  out.billing_contact = contact;
  out.account_number = accountNumber;

  // Authoritative balance and ledger (current owner's tenure only).
  const bal = await currentOwnerBalance(supabase, prop.id);
  const rows = await currentOwnerActivity(supabase, prop.id, { ascending: true });
  let balanceCents = null; let asOf = null;
  if (bal && bal.balance_cents != null) { balanceCents = Number(bal.balance_cents); asOf = access.ledger_through || bal.most_recent_txn_date || null; }
  else if (!rows.length && zero) { balanceCents = 0; asOf = zero.as_of; }
  const hist = balanceCents == null && !rows.length ? { reconciled: true, rows: [], final_running_cents: null } : buildHistory(rows, balanceCents == null ? 0 : balanceCents);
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
    out.payments = {
      online,
      pay_url: online && balanceCents != null && balanceCents > 0 ? '/portal/pay?property_id=' + encodeURIComponent(prop.id) : null,
      instructions: mailInstructions(remit, accountNumber),
    };
  }
  out.statement_available = !hold;
  try { out.receipts = await ownReceipts(supabase, user, prop.id); }
  catch (e) { console.warn('[account_view] receipts unavailable:', e.message); out.receipts = null; }
  return out;
}

// The statement PDF's HTML: the canonical assessment statement, current
// owner's tenure, homeowner descriptions, refused unless the ledger foots.
async function statementHtml(supabase, propertyId) {
  const S = require('../statements/assessment_statement');
  const d = await S.buildStatementData(supabase, propertyId, { homeownerLabel: homeownerDescription });
  return S.renderStatementHTML(d);
}

module.exports = { kindOf, KIND_LABEL, homeownerDescription, buildHistory, mailInstructions, accountView, ownReceipts, receiptHtml, statementHtml, isOwnPayment, LEAK_RE };
