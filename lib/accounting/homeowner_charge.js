// ============================================================================
// lib/accounting/homeowner_charge.js  (Ed 2026-08-30)
// ----------------------------------------------------------------------------
// Post a NATIVE charge onto a homeowner's account (the trustEd ledger,
// `homeowner_transactions`) — the going-forward way to add a charge for a
// community that is on this ledger (Waterview and every not-yet-on-the-ar_engine
// community). It mirrors the exact pattern the transfer-proration path already
// uses: a committed upload batch, the account identity carried from the
// property's existing lines, and a running balance = prior balance + this charge.
//
// CONTROL ACCOUNTS (Ed 2026-11-28, migrations 599 / 600): an owner-ledger row is written ONLY by the
// accounting engine, with its GL lines, in one transaction (lib/accounting/posting.js owner_items /
// line.owner -> gl_post_entry). This helper remains only as the engine's own pre-599 fallback
// (posting.legacyOwnerPost) and for the legal bill-back paths still to move (named follow-up in the PR).
// ============================================================================

const { BEDROCK_MGMT_CO_ID } = require('../company');
const { currentLedgerIdentity, committedAccountBalance } = require('../ar/ledger_identity');

async function postHomeownerCharge(supabase, opts) {
  if (!Number.isFinite(opts && opts.amountCents) || opts.amountCents <= 0) throw new Error('positive amountCents required');
  return postLine(supabase, Object.assign({}, opts, { txnType: 'charge' }));
}

// The offsetting line for a documented correction (e.g. a legal chargeback
// reversed): a negative adjustment, never a deletion of the original charge.
async function postHomeownerCredit(supabase, opts) {
  if (!Number.isFinite(opts && opts.amountCents) || opts.amountCents <= 0) throw new Error('positive amountCents required');
  // An owner's PAYMENT (Ed 2026-11-17: Waterview receipts posted through Kat's approved runs) is recorded as a
  // payment, the way every receipt import records it; every other credit stays a negative adjustment.
  if (opts.chargeCategory === 'payment') return postLine(supabase, Object.assign({}, opts, { txnType: 'payment', chargeCategory: 'payment', amountCents: -opts.amountCents }));
  // A credit that says what it corrects keeps that category, so interest is calculated on the corrected
  // assessment and a month's interest nets its own correction. Any other credit stays 'adjustment'.
  const cat = ['assessment', 'interest'].includes(opts.chargeCategory) ? opts.chargeCategory : 'adjustment';
  return postLine(supabase, Object.assign({}, opts, { txnType: 'adjustment', chargeCategory: cat, amountCents: -opts.amountCents }));
}

async function postLine(supabase, {
  communityId, propertyId, transactionDate, description, chargeCategory, amountCents, notes = null, raw = null, txnType, tenureId = null, _engineLegacy = false,
}) {
  if (!supabase) throw new Error('supabase required');
  if (!communityId || !propertyId) throw new Error('communityId + propertyId required');
  // Still used by modules not yet moved onto the engine (legal bill-backs): the database records the write
  // (migration 599) and refuses it once enforcement is on (600), which cannot be applied while any caller remains.
  if (!_engineLegacy) console.warn('[homeowner_charge] ledger-only owner row written outside the accounting engine (recorded for the control-account cutover)', JSON.stringify({ communityId, propertyId, chargeCategory }));
  const txnDate = String(transactionDate || new Date().toISOString().slice(0, 10)).slice(0, 10);

  // Account identity = the property's CURRENT tenure (the key every reader
  // uses), never the most recent ledger line (which can be a prior owner's).
  const ident = await currentLedgerIdentity(supabase, propertyId);
  const trusted = ident.trusted_account_number;
  const vantaca = ident.vantaca_account_id;
  const contactId = ident.contact_id;

  // Running balance base = this account's committed ledger (same as the view).
  const currentBal = await committedAccountBalance(supabase, communityId, vantaca);

  const { data: comm } = await supabase.from('communities').select('management_company_id').eq('id', communityId).maybeSingle();
  const { data: batch, error: bErr } = await supabase.from('transaction_upload_batches').insert({
    management_company_id: (comm && comm.management_company_id) || BEDROCK_MGMT_CO_ID,
    community_id: communityId, period_label: String(description || 'Charge').slice(0, 60), as_of_date: txnDate,
    source_format: 'manual', status: 'committed', uploaded_by: 'trusted_native_charge',
    row_count: 1, account_count: 1, total_charges_cents: amountCents > 0 ? amountCents : 0, total_payments_cents: txnType === 'payment' ? -amountCents : 0,
    min_transaction_date: txnDate, max_transaction_date: txnDate, committed_at: new Date().toISOString(),
    notes: notes || description,
  }).select('id').single();
  if (bErr) throw bErr;

  const { data: txn, error: tErr } = await supabase.from('homeowner_transactions').insert({
    source_batch_id: batch.id, source_row_index: 0, community_id: communityId, property_id: propertyId,
    contact_id: contactId, trusted_account_number: trusted, vantaca_account_id: vantaca,
    transaction_date: txnDate, description, txn_type: txnType, charge_category: chargeCategory,
    amount_cents: amountCents, running_balance_cents: currentBal + amountCents, is_operator_override: true,
    notes: notes || null, raw_row_jsonb: raw || null,
    // The owner the charge was approved against, when the caller knows it (legal bill-backs
    // verify it is still the current owner). Stamped rows show on every owner ledger reader
    // without relying on the Vantaca-account fallback.
    // Otherwise the current owner's tenure, when the line is dated within it (the closing payoff
    // reads only stamped charges). A line dated before this owner is left for a person.
    ...(tenureId ? { tenure_id: tenureId } : ident.tenure_id && (!ident.tenure_start || String(ident.tenure_start).slice(0, 10) <= txnDate) ? { tenure_id: ident.tenure_id } : {}),
  }).select('id').single();
  if (tErr) throw tErr;

  return { chargeId: txn.id, batchId: batch.id, newBalanceCents: currentBal + amountCents };
}

module.exports = { postHomeownerCharge, postHomeownerCredit };
