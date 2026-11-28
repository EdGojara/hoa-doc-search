// ============================================================================
// lib/accounting/homeowner_payment.js
// ----------------------------------------------------------------------------
// The DRY RUN of a homeowner payment to an EXPLICIT owner tenure (never "the property"),
// applied to that tenure's charges in the approved Tex. Prop. Code 209.0063 order
// (post_homeowner_tenure_payment, mig 461, p_dry_run = true). Home Sales shows staff how a
// closing payoff would apply before the transfer runs.
//
// CONTROL (2026-11-28): the posting half of this module was removed. Recording a closing
// used to post the payoff here (Dr 1000 / Cr 1300 plus the owner-ledger payment) with no
// person approving it: JE-2026-00234, JE-2026-00425, JE-2026-00707. A payoff check is now
// prepared as a Check Receipt (lib/payments/check_receipts prepareClosingPayoff) and posts
// only through Check Receipts recordReceipt. Do not add a posting function back here;
// tests/test_home_sales_closing_checks.js fails the build if one appears.
// ============================================================================
const CASH = '1000', AR = '1300';

function _args(o, dryRun) {
  return {
    p_community_id: o.communityId, p_property_id: o.propertyId, p_tenure_id: o.tenureId,
    p_amount_cents: o.amountCents, p_payment_date: o.paymentDate, p_check_number: String(o.checkNumber || '').trim(),
    p_payee: o.payee || null, p_source: o.source || {}, p_approved_by: o.approvedBy || null, p_dry_run: dryRun,
  };
}

async function _accounts(supabase, communityId) {
  const { data, error } = await supabase.from('chart_of_accounts').select('id, account_number')
    .eq('community_id', communityId).in('account_number', [CASH, AR]);
  if (error) throw error;
  const by = Object.fromEntries((data || []).map((a) => [a.account_number, a.id]));
  if (!by[CASH] || !by[AR]) throw new Error(`accounts ${CASH}/${AR} missing`);
  return by;
}

function _glLines(acct, o, label) {
  return [
    { account_id: acct[CASH], debit_cents: o.amountCents, credit_cents: 0, memo: `Closing payoff check ${o.checkNumber} (${o.payee || 'title company'})` },
    { account_id: acct[AR], debit_cents: 0, credit_cents: o.amountCents, property_id: o.propertyId,
      memo: `Seller payoff ${label}: tenure ${o.tenureId}, check ${o.checkNumber}` },
  ];
}

// Dry run: the application plan plus the exact rows/entry a post would write.
async function planTenurePayment(supabase, o) {
  const { data, error } = await supabase.rpc('post_homeowner_tenure_payment', _args(o, true));
  if (error) throw Object.assign(new Error(error.message), { code: error.code });
  if (data && data.already_posted) return data;
  const acct = await _accounts(supabase, o.communityId);
  return {
    ...data,
    proposed_payment_row: {
      tenure_id: o.tenureId, property_id: o.propertyId, transaction_date: o.paymentDate, txn_type: 'payment',
      charge_category: 'payment', amount_cents: -o.amountCents, reduction_source: 'cash_payment',
      check_number: String(o.checkNumber).trim(), payee: o.payee || null, source: o.source || {},
    },
    proposed_gl: { posting_date: o.paymentDate, source_module: 'payment_intake', lines: _glLines(acct, o, o.label || '') },
  };
}

module.exports = { planTenurePayment };
