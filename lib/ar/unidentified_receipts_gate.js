// ============================================================================
// lib/ar/unidentified_receipts_gate.js  (Ed 2026-12-01)
// ----------------------------------------------------------------------------
// Ed: "Add the unidentified-receipts safeguard to interest posting." An interest run
// (including a catch-up) is BLOCKED while the association's unidentified-receipts
// account (role unidentified_receipts, e.g. 2420 Unidentified Receipts) holds any
// OPEN receipt dated on or before the run's calculation cutoff: money received whose
// owner is not yet known may be an owner's payment, and that owner would be charged
// interest on principal already paid. The open items are listed on the run.
//
// In addition to (never instead of) the existing payment-history guards
// (monthly_runs.paymentHistoryGate: receipt gap, bank reconciliations).
// Enforced when an interest run or a catch-up is prepared AND again at approval
// (monthly_runs.approveAndPost), so a receipt recorded after preparation still blocks.
//
// Open item: a counted credit to the account whose amount has not been cleared by a
// counted debit to it (any date: an item identified since is no longer open). Debits
// clear the credit of the same amount first (oldest first), then the oldest credits.
// ============================================================================
const { fetchAllQuery } = require('../db/fetch_all');

const day = (d) => String(d || '').slice(0, 10);
const money = (c) => `$${(Number(c) / 100).toFixed(2)}`;

// PURE. lines: [{ id, debit_cents, credit_cents, posting_date, reference, memo }] (counted only)
// -> open credits [{ id, posting_date, reference, memo, amount_cents, open_cents }], oldest first.
function openItems(lines) {
  const byDate = (a, b) => day(a.posting_date).localeCompare(day(b.posting_date)) || String(a.reference || '').localeCompare(String(b.reference || '')) || String(a.id).localeCompare(String(b.id));
  const credits = lines.filter((l) => Number(l.credit_cents || 0) > 0).sort(byDate)
    .map((l) => ({ id: l.id, posting_date: day(l.posting_date), reference: l.reference || null, memo: l.memo || null, amount_cents: Number(l.credit_cents), open_cents: Number(l.credit_cents) }));
  const debits = lines.filter((l) => Number(l.debit_cents || 0) > 0).sort(byDate).map((l) => Number(l.debit_cents));
  const rest = [];
  for (const d of debits) {
    const exact = credits.find((c) => c.open_cents === d && c.open_cents === c.amount_cents);
    if (exact) exact.open_cents = 0; else rest.push(d);
  }
  for (let d of rest) for (const c of credits) { if (d <= 0) break; const take = Math.min(d, c.open_cents); c.open_cents -= take; d -= take; }
  return credits.filter((c) => c.open_cents > 0);
}

// PURE. The run's exception for the open items dated on or before the cutoff (null when none).
function gateException(items, cutoff, accountLabel = '2420 Unidentified Receipts') {
  const hit = items.filter((i) => i.posting_date <= day(cutoff));
  if (!hit.length) return null;
  const total = hit.reduce((t, i) => t + i.open_cents, 0);
  return { code: 'unidentified_receipts_open', severity: 'blocking', cutoff: day(cutoff), total_cents: total,
    items: hit.map((i) => ({ line_id: i.id, posting_date: i.posting_date, reference: i.reference, open_cents: i.open_cents, memo: i.memo })),
    text: `${hit.length} unidentified receipt(s) totaling ${money(total)} in ${accountLabel} are dated on or before ${day(cutoff)} and still open (${hit.slice(0, 10).map((i) => `${i.reference || 'entry'} ${i.posting_date} ${money(i.open_cents)}`).join('; ')}${hit.length > 10 ? '; ...' : ''}). Any of them may be an owner's payment: identify and apply them, then refresh this run. Interest is not charged until then.` };
}

// The unidentified-receipts accounts of a community: the account role, else account 2420.
async function accountsFor(supabase, community_id) {
  const { data: roles, error } = await supabase.from('community_account_roles').select('account_id').eq('community_id', community_id).eq('role', 'unidentified_receipts').limit(5);
  if (error) throw new Error(`unidentified receipts role: ${error.message}`);
  const ids = (roles || []).map((r) => r.account_id).filter(Boolean);
  if (ids.length) return ids;
  const { data: coa, error: ce } = await supabase.from('chart_of_accounts').select('id').eq('community_id', community_id).eq('account_number', '2420').limit(5);
  if (ce) throw new Error(`account 2420: ${ce.message}`);
  return (coa || []).map((a) => a.id);
}

/** Open unidentified receipts (any date) for a community, from the GL as it stands. */
async function loadOpenItems(supabase, community_id) {
  const ids = await accountsFor(supabase, community_id);
  if (!ids.length) return { configured: false, items: [] };
  const tbd = require('../accounting/trial_balance_detail');
  const raw = await fetchAllQuery(() => supabase.from('journal_entry_lines')
    .select('id, account_id, debit_cents, credit_cents, memo, journal_entries!inner(community_id, posting_date, status, void_reversal_je_id, reference)')
    .in('account_id', ids).eq('journal_entries.community_id', community_id));
  const lines = raw.map((l) => tbd.flatten(l)).filter((l) => tbd.counted(l));
  return { configured: true, items: openItems(lines) };
}

/** The blocking exceptions for a run whose calculation cutoff is `cutoff` ([] when clear). */
async function gate(supabase, { community_id, cutoff }) {
  const { items } = await loadOpenItems(supabase, community_id);
  const x = gateException(items, cutoff);
  return x ? [x] : [];
}

module.exports = { openItems, gateException, loadOpenItems, gate, accountsFor };
