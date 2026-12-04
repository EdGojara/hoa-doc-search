// ============================================================================
// lib/portal/retarget_silent.js  (Ed 2026-12-04)
// ----------------------------------------------------------------------------
// Ed tried to add a Canyon Gate owner to the portal pilot and got "Has an account under another email". The
// account was made by the silent create on 11/29 under an address the owner record no longer carries; it was never
// emailed and never signed in to, so nobody holds it. Refusing left the owner with no way in and staff with no way to
// fix it (the user edit cannot change an email).
//
// An account that NOBODY has used can follow the owner record: when the silent create made it, it is still only
// "invited", nobody signed in, and no other account uses the owner's current address, its email is changed to that
// address, with an audit row naming the old and new address. Anything else (an account someone signed in to, one that
// was emailed, one another account shares the address with) is still refused: a person decides.
// ============================================================================

const { BEDROCK_MGMT_CO_ID } = require('../company');
const { SILENT_CREATE_MARK } = require('./invite_roster');

const norm = (e) => String(e || '').trim().toLowerCase();

/** PURE: may this account follow the owner's current address? -> { ok, why } */
function canRetarget(account, newEmail, others = []) {
  if (!account) return { ok: false, why: 'no_account' };
  if (!norm(newEmail) || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(norm(newEmail))) return { ok: false, why: 'no_usable_email' };
  if (norm(account.email) === norm(newEmail)) return { ok: false, why: 'same_email' };
  if (account.invited_by !== SILENT_CREATE_MARK) return { ok: false, why: 'account_was_emailed_or_made_by_staff' };
  if (account.status !== 'invited') return { ok: false, why: `account_${account.status || 'unknown'}` };
  if (account.first_login_at || account.last_login_at) return { ok: false, why: 'account_has_been_used' };
  if ((others || []).some((o) => o.id !== account.id)) return { ok: false, why: 'email_has_other_portal_account' };
  return { ok: true };
}

/**
 * Point an untouched silent account of this owner contact at the owner's current email.
 * -> { ok, portal_user_id, from, to } | { ok: false, why }
 */
async function retargetUntouchedAccount(supabase, { contactId, email, performedBy }) {
  const cols = 'id, email, contact_id, status, invited_by, first_login_at, last_login_at';
  const { data: accts, error } = await supabase.from('portal_users').select(cols).eq('management_company_id', BEDROCK_MGMT_CO_ID).eq('contact_id', contactId);
  if (error) throw error;
  if ((accts || []).length !== 1) return { ok: false, why: accts && accts.length ? 'several_accounts_for_owner' : 'no_account' };
  const account = accts[0];
  const { data: others, error: oErr } = await supabase.from('portal_users').select('id').eq('management_company_id', BEDROCK_MGMT_CO_ID).ilike('email', norm(email));
  if (oErr) throw oErr;
  const can = canRetarget(account, email, others || []);
  if (!can.ok) return can;
  const from = account.email;
  // Guarded write: only while the account is still untouched (a sign-in or an email between the read and here wins).
  const { data: upd, error: uErr } = await supabase.from('portal_users').update({ email: norm(email) })
    .eq('id', account.id).eq('invited_by', SILENT_CREATE_MARK).eq('status', 'invited').is('first_login_at', null).select('id').maybeSingle();
  if (uErr) throw uErr;
  if (!upd) return { ok: false, why: 'account_changed_meanwhile' };
  const { error: aErr } = await supabase.from('portal_audit_log').insert({ portal_user_id: account.id, action: 'user_email_retargeted', performed_by: performedBy || 'staff',
    notes: `untouched silent account follows the owner record: ${from} -> ${norm(email)} (contact=${contactId})` });
  if (aErr) console.warn('[retarget_silent] audit insert failed:', aErr.message);
  return { ok: true, portal_user_id: account.id, from, to: norm(email) };
}

module.exports = { canRetarget, retargetUntouchedAccount };
