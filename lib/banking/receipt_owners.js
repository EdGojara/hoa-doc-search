// ============================================================================
// lib/banking/receipt_owners.js
// ----------------------------------------------------------------------------
// The current owner of each Vantaca account in one community, for recording a homeowner receipt:
//   { [vantaca_account_id]: { property_id, tenure_id, contact_id, trusted_account_number, address } }
// An account that is not exactly one lot, or a lot without exactly one open owner tenure, is left out
// (the caller holds that receipt; it is never guessed). Shared by the bank reconciliation's coded payouts
// (lib/banking/monthly_rec) and Kat's payment-file intake (lib/banking/payment_file_intake).
// ============================================================================
const must = async (q, w) => { const { data, error } = await q; if (error) throw new Error(`${w}: ${error.message}`); return data; };

async function receiptOwnersFor(supabase, community_id, accounts) {
  const accts = [...new Set((accounts || []).map((a) => String(a)).filter(Boolean))];
  const out = {};
  if (!accts.length) return out;
  const props = await must(supabase.from('properties').select('id, street_address, vantaca_account_id, trusted_account_number').eq('community_id', community_id).in('vantaca_account_id', accts), 'receipt properties');
  const ten = props.length ? await must(supabase.from('ownership_tenures').select('id, property_id').in('property_id', props.map((p) => p.id)).eq('kind', 'owner').is('end_date', null), 'receipt tenures') : [];
  const own = ten.length ? await must(supabase.from('property_ownerships').select('tenure_id, contact_id, is_primary, start_date').in('tenure_id', ten.map((x) => x.id)), 'receipt contacts') : [];
  for (const a of accts) {
    const ps1 = props.filter((p) => String(p.vantaca_account_id) === a); if (ps1.length !== 1) continue;
    const ts = ten.filter((x) => x.property_id === ps1[0].id); if (ts.length !== 1) continue;
    const c = own.filter((o) => o.tenure_id === ts[0].id).sort((x, y) => (y.is_primary ? 1 : 0) - (x.is_primary ? 1 : 0) || String(x.start_date).localeCompare(String(y.start_date)))[0];
    out[a] = { property_id: ps1[0].id, tenure_id: ts[0].id, contact_id: c ? c.contact_id : null, trusted_account_number: ps1[0].trusted_account_number || null, address: ps1[0].street_address || null };
  }
  return out;
}

module.exports = { receiptOwnersFor };
