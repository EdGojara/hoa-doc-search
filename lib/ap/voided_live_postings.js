// ============================================================================
// lib/ap/voided_live_postings.js  (Ed 2026-11-30)
// ----------------------------------------------------------------------------
// The accounting exception "a VOIDED bill whose posting entry is still live (posted)". The GL carries the payable;
// the AP subsidiary ledger (open bills) does not; staff cannot approve or pay the bill. It is how a re-code left
// three Canyon Gate bills on 11/30 (the reversal voided the bill, the replacement posted, nothing restored the status).
// READ ONLY. It finds and describes; it never repairs. Kat investigates each one; Amanda monitors it to resolution
// (close control AP-05, which Mission Control lists for Kat). A bill a re-code left this way is repaired with
// scripts/repair_recoded_voided_bills.js after per-bill verification; any other cause is Kat's investigation.
// ============================================================================
const RECODE = /^(Re-coded |Line \d+ re-coded )/;

async function must(q, what) { const { data, error } = await q; if (error) throw new Error(`${what}: ${error.message}`); return data || []; }

/** PURE: the flagged bills, from voided bills with a posting pointer and the status of those entries. */
function classifyVoidedLive(bills, entriesById) {
  return (bills || []).filter((b) => b.status === 'voided' && b.posting_journal_entry_id && (entriesById[b.posting_journal_entry_id] || {}).status === 'posted').map((b) => {
    const je = entriesById[b.posting_journal_entry_id];
    const owed = Number(b.total_cents || 0) - Number(b.amount_paid_cents || 0);
    return { invoice_id: b.id, community_id: b.community_id, vendor: (b.vendors && b.vendors.name) || null, vendor_invoice_number: b.vendor_invoice_number || null,
      total_cents: Number(b.total_cents || 0), open_cents: owed, voided_at: b.voided_at || null, voided_reason: b.voided_reason || null,
      posting_reference: je.reference || null, posting_journal_entry_id: b.posting_journal_entry_id,
      cause: RECODE.test(b.voided_reason || '') ? 're_code' : 'unknown',
      next: RECODE.test(b.voided_reason || '')
        ? 'A re-code left the bill voided with its replacement live. Kat verifies the entries, then it is repaired with scripts/repair_recoded_voided_bills.js (posts nothing).'
        : 'Kat investigates why the bill was voided while its accrual stayed live: either the void was right (reverse the accrual) or the bill is owed (restore it). Nothing is repaired automatically.' };
  });
}

/** Voided bills whose posting entry is live, for one community (or all when communityId is null). */
async function findVoidedBillsWithLivePostings(supabase, communityId = null) {
  let q = supabase.from('ap_invoices').select('id, community_id, status, vendor_invoice_number, total_cents, amount_paid_cents, voided_at, voided_reason, posting_journal_entry_id, vendors:vendor_id(name)')
    .eq('status', 'voided').not('posting_journal_entry_id', 'is', null);
  if (communityId) q = q.eq('community_id', communityId);
  const bills = await must(q.order('id').limit(1000), 'voided bills with a posting');
  const ids = [...new Set(bills.map((b) => b.posting_journal_entry_id))];
  const byId = {};
  for (let i = 0; i < ids.length; i += 200) {
    for (const j of await must(supabase.from('journal_entries').select('id, reference, status').in('id', ids.slice(i, i + 200)), 'their posting entries')) byId[j.id] = j;
  }
  return classifyVoidedLive(bills, byId);
}

module.exports = { findVoidedBillsWithLivePostings, classifyVoidedLive, RECODE };
