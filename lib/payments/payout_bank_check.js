// ============================================================================
// lib/payments/payout_bank_check.js  (Ed 2026-11-29, Online payments launch)
// ----------------------------------------------------------------------------
// Does the association's Stripe payout bank match the operating account its
// books post cash to? A Stripe payout is booked Dr operating cash / Cr Stripe
// clearing (lib/banking/stripe_clearing.js), so the money must land in the bank
// account mapped to GL operating cash. If Stripe pays out anywhere else, the
// bank reconciliation can never match it.
//
// READ-ONLY. One Stripe GET for the connected account's bank accounts, one
// database read for the operating account. Nothing is written, nothing is
// changed in Stripe. Only the last 4 digits of any account are handled.
//
// Result (verifyPayoutBank):
//   { status, ok, charges_enabled, payouts_enabled, payout_banks: [{ last4,
//     bank_name, default_for_currency, status }], operating: { last4, nickname,
//     gl_account_number } | null, reasons: [] }
//   status: 'match'            every payout bank is the operating account
//           'mismatch'         a payout bank is not the operating account
//           'no_payout_bank'   Stripe has no bank account for payouts yet
//           'no_operating_account'  no active bank account maps to operating cash
//           'unavailable'      Stripe or the database could not be read
// ============================================================================
'use strict';

const last4Of = (v) => { const d = String(v == null ? '' : v).replace(/\D/g, ''); return d.length >= 4 ? d.slice(-4) : null; };

// PURE. Compare Stripe's payout bank accounts with the operating account.
function comparePayoutBank({ externalAccounts = [], operating = null, chargesEnabled = null, payoutsEnabled = null }) {
  const banks = (externalAccounts || []).filter((x) => x && (x.object === 'bank_account' || x.object == null))
    .map((x) => ({ last4: last4Of(x.last4), bank_name: x.bank_name || null, default_for_currency: x.default_for_currency === true, status: x.status || null }));
  const out = { charges_enabled: chargesEnabled, payouts_enabled: payoutsEnabled, payout_banks: banks,
    operating: operating ? { last4: last4Of(operating.account_last4), nickname: operating.account_nickname || null, gl_account_number: operating.gl_account_number || null } : null,
    reasons: [] };
  if (!out.operating || !out.operating.last4) {
    out.status = 'no_operating_account';
    out.reasons.push('No active bank account with a last 4 is mapped to this association\'s operating cash account.');
  } else if (!banks.length) {
    out.status = 'no_payout_bank';
    out.reasons.push('Stripe has no payout bank account for this association yet.');
  } else {
    const wrong = banks.filter((b) => b.last4 !== out.operating.last4);
    out.status = wrong.length ? 'mismatch' : 'match';
    for (const b of wrong) out.reasons.push(`Stripe pays out to the account ending ${b.last4 || '????'}${b.bank_name ? ` (${b.bank_name})` : ''}, not the operating account ending ${out.operating.last4}.`);
  }
  if (chargesEnabled === false) out.reasons.push('Stripe has not enabled charges on this account.');
  if (payoutsEnabled === false) out.reasons.push('Stripe has not enabled payouts on this account.');
  out.ok = out.status === 'match' && chargesEnabled === true && payoutsEnabled === true;
  return out;
}

// The bank account the books post operating cash to: the community's
// operating_cash account role when set, else the platform default 1000.
async function loadOperatingAccount(supabase, communityId) {
  const { data: role, error: re } = await supabase.from('community_account_roles')
    .select('chart_of_accounts(account_number)').eq('community_id', communityId).eq('role', 'operating_cash').maybeSingle();
  if (re) throw new Error(`operating cash role: ${re.message}`);
  const gl = (role && role.chart_of_accounts && role.chart_of_accounts.account_number) || '1000';
  const { data, error } = await supabase.from('bank_accounts')
    .select('id, account_nickname, account_last4, gl_account_number, is_active')
    .eq('community_id', communityId).eq('gl_account_number', String(gl));
  if (error) throw new Error(`bank accounts: ${error.message}`);
  const active = (data || []).filter((b) => b.is_active !== false);
  return active.length === 1 ? active[0] : (active.length ? { ...active[0], ambiguous: active.length } : null);
}

async function verifyPayoutBank({ supabase, stripeLib }, { communityId, accountId, chargesEnabled = null, payoutsEnabled = null }) {
  let operating;
  try { operating = await loadOperatingAccount(supabase, communityId); }
  catch (e) { return { status: 'unavailable', ok: false, reasons: [`Could not read the operating bank account: ${e.message}`] }; }
  const ext = await stripeLib.listExternalBankAccounts(accountId);
  if (!ext.ok) return { status: 'unavailable', ok: false, charges_enabled: chargesEnabled, payouts_enabled: payoutsEnabled, reasons: ['Could not read the payout bank from Stripe right now.'] };
  const r = comparePayoutBank({ externalAccounts: ext.data, operating, chargesEnabled, payoutsEnabled });
  if (operating && operating.ambiguous) r.reasons.push(`${operating.ambiguous} active bank accounts map to operating cash ${operating.gl_account_number}; compared with ${operating.account_nickname || 'the first'}.`);
  return r;
}

module.exports = { comparePayoutBank, verifyPayoutBank, loadOperatingAccount, last4Of };
