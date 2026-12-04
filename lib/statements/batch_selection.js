// ============================================================================
// lib/statements/batch_selection.js  (Ed 2026-12-04, migration 653)
// ----------------------------------------------------------------------------
// Ed: "The first batch should include homeowners with a verified zero prior balance, no pending accounting
// transactions, no ownership issues and no mailing holds ... Subsequent batches would include homeowners with
// outstanding balances, prepaid credits and resolved exceptions ... prevent duplicate inclusion in subsequent
// batches." Then: "Yes, build batches".
//
// Which lots a final statement run (a batch) builds. The selection is made when the run is requested and frozen into
// the run's inputs (params.batch.property_ids, which migration 629 never lets change), so the approved build is exactly
// the lots that were selected. Every rule leaves out a lot already ISSUED in a live batch of the same association-year
// (statement_run_lots, migration 653; the database also refuses a second issue with a unique index).
//
//   zero_balance_clear  the first batch: ledger balance exactly zero at the cutoff and today; no active mailing hold;
//                       no active enforcement state; not named in an open accounting run; no charge in a legal invoice
//                       review not yet approved; not a lot an open unidentified receipt could belong to; owner name,
//                       mailing address and an account number on file.
//   property_list       the lots named (a later batch: resolved exceptions, balances, credits), less any already issued.
//   all_remaining       every current lot not already issued (a whole association, or the last batch).
//
// Read-only. Nothing here changes a balance, a hold or a run.
// ============================================================================

const RULES = ['zero_balance_clear', 'property_list', 'all_remaining'];
const REASONS = ['already_issued', 'nonzero_balance', 'activity_after_cutoff', 'mailing_hold', 'enforcement', 'pending_accounting_run', 'pending_legal_review', 'unidentified_receipt_candidate', 'owner_or_address_incomplete', 'not_in_association'];

const { fetchAllQuery } = require('../db/fetch_all');
// Every row (paged, stably ordered by orderBy). q must return a fresh query with no order or range.
async function all(q, what, orderBy = 'id') {
  try { return await fetchAllQuery(q, { orderBy }); } catch (e) { throw Object.assign(new Error(`${what}: ${e.message}`), { code: e.code }); }
}

/** Lots already issued in a live batch of this association-year: Map property_id -> { batch_number, run_id }. */
async function alreadyIssued(supabase, { community_id, fiscal_year, ignoreRunIds = [] }) {
  const rows = await all(() => supabase.from('statement_run_lots').select('id, property_id, run_id, batch_number')
    .eq('community_id', community_id).eq('fiscal_year', Number(fiscal_year)).eq('status', 'issued').eq('active', true), 'issued lots');
  const skip = new Set(ignoreRunIds.map(String));
  return new Map(rows.filter((r) => !skip.has(String(r.run_id))).map((r) => [String(r.property_id), { batch_number: r.batch_number, run_id: r.run_id }]));
}

const blank = (s) => !String(s || '').trim();
/**
 * PURE: why one lot is left out of a zero-balance batch ([] = it qualifies).
 * lot: { owner: { owner_name, owner_mailing_street, owner_mailing_city, owner_mailing_zip, trusted_account_number, vantaca_account_id },
 *        balance_at_cutoff_cents, balance_now_cents, hold, enforcement, pending_run, pending_legal, unidentified_candidate }
 */
function zeroBalanceReasons(lot) {
  const r = [];
  if (Number(lot.balance_at_cutoff_cents) !== 0) r.push('nonzero_balance');
  else if (Number(lot.balance_now_cents) !== 0) r.push('activity_after_cutoff');
  if (lot.hold) r.push('mailing_hold');
  if (lot.enforcement) r.push('enforcement');
  if (lot.pending_run) r.push('pending_accounting_run');
  if (lot.pending_legal) r.push('pending_legal_review');
  if (lot.unidentified_candidate) r.push('unidentified_receipt_candidate');
  const o = lot.owner || {};
  if (blank(o.owner_name) || /^property owner$/i.test(String(o.owner_name).trim()) || blank(o.owner_mailing_street) || blank(o.owner_mailing_city) || blank(o.owner_mailing_zip) || !(o.vantaca_account_id || o.trusted_account_number)) r.push('owner_or_address_incomplete');
  return r;
}

async function zeroBalanceFacts(supabase, { community_id, cutoff, today }) {
  const ledger = await all(() => supabase.from('v_current_owner_ledger').select('id, property_id, amount_cents, transaction_date').eq('community_id', community_id), 'ledger');
  const atCut = new Map(); const now = new Map();
  for (const l of ledger) {
    const p = String(l.property_id); const c = Number(l.amount_cents) || 0;
    now.set(p, (now.get(p) || 0) + c);
    if (String(l.transaction_date).slice(0, 10) <= cutoff) atCut.set(p, (atCut.get(p) || 0) + c);
  }
  const holds = new Set((await all(() => supabase.from('statement_mail_holds').select('id, property_id').eq('community_id', community_id).eq('status', 'active'), 'holds')).map((h) => String(h.property_id)));
  const enf = new Set((await all(() => supabase.from('property_enforcement_states').select('id, property_id').eq('community_id', community_id).is('ended_at', null), 'enforcement')).map((h) => String(h.property_id)));
  const runs = await all(() => supabase.from('accounting_runs').select('id, preview').eq('community_id', community_id).in('status', ['prepared', 'approved', 'held', 'failed']), 'open accounting runs');
  const runText = runs.map((r) => JSON.stringify(r.preview || {})).join(' ');
  const openReviews = new Set((await all(() => supabase.from('legal_invoice_reviews').select('id, status').eq('community_id', community_id).neq('status', 'approved'), 'legal reviews')).map((r) => r.id));
  const legal = new Set((await all(() => supabase.from('legal_invoice_allocations').select('id, property_id, review_id').eq('community_id', community_id).eq('is_active', true).is('superseded_at', null), 'legal allocations'))
    .filter((a) => a.property_id && openReviews.has(a.review_id)).map((a) => String(a.property_id)));
  const UG = require('../ar/unidentified_receipts_gate');
  const iso = await UG.isolate(supabase, { community_id, cutoff: today });
  const unid = new Set((iso.lots || []).map((l) => String(l.property_id)));
  return { atCut, now, holds, enf, runText, legal, unid, unidentified_unnarrowed: (iso.blocking || []).length };
}

/**
 * The lots a batch builds. -> { rule, property_ids (sorted), counts: { lots_on_file, selected, excluded: { reason: n } },
 *    already_issued, unidentified_unnarrowed }
 */
async function selectLots(supabase, { community_id, fiscal_year, cutoff, rule = 'all_remaining', property_ids = null, ignoreRunIds = [], today = null }) {
  if (!RULES.includes(rule)) throw Object.assign(new Error(`batch rule must be one of ${RULES.join(', ')}`), { code: 'invalid_input' });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(cutoff || ''))) throw Object.assign(new Error('a batch selection needs the balance cutoff (YYYY-MM-DD)'), { code: 'invalid_input' });
  const owners = await all(() => supabase.from('v_current_property_owners')
    .select('property_id, owner_name, owner_mailing_street, owner_mailing_city, owner_mailing_zip, trusted_account_number, vantaca_account_id, is_primary').eq('community_id', community_id), 'owners', 'property_id');
  const lots = new Map();
  for (const o of owners) { const k = String(o.property_id); const l = lots.get(k) || []; l.push(o); lots.set(k, l); }
  const issued = await alreadyIssued(supabase, { community_id, fiscal_year, ignoreRunIds });
  const excluded = {}; const bump = (k) => { excluded[k] = (excluded[k] || 0) + 1; };
  let candidates = [...lots.keys()];
  if (rule === 'property_list') {
    const want = [...new Set((property_ids || []).map(String).filter(Boolean))];
    if (!want.length) throw Object.assign(new Error('a property_list batch names its lots'), { code: 'invalid_input' });
    for (const p of want) if (!lots.has(p)) bump('not_in_association');
    candidates = want.filter((p) => lots.has(p));
  }
  const fresh = [];
  for (const p of candidates) { if (issued.has(p)) bump('already_issued'); else fresh.push(p); }
  let selected = fresh; let unnarrowed = null;
  if (rule === 'zero_balance_clear') {
    const F = await zeroBalanceFacts(supabase, { community_id, cutoff, today: today || new Date().toISOString().slice(0, 10) });
    unnarrowed = F.unidentified_unnarrowed;
    selected = [];
    for (const p of fresh) {
      const os = lots.get(p);
      const why = zeroBalanceReasons({ owner: os.find((o) => o.is_primary) || os[0], balance_at_cutoff_cents: F.atCut.get(p) || 0, balance_now_cents: F.now.get(p) || 0,
        hold: F.holds.has(p), enforcement: F.enf.has(p), pending_run: F.runText.includes(p), pending_legal: F.legal.has(p), unidentified_candidate: F.unid.has(p) });
      if (why.length) why.forEach(bump); else selected.push(p);
    }
  }
  return { rule, cutoff, property_ids: selected.sort(), counts: { lots_on_file: lots.size, selected: selected.length, excluded }, already_issued: issued.size, unidentified_unnarrowed: unnarrowed };
}

module.exports = { RULES, REASONS, selectLots, alreadyIssued, zeroBalanceReasons };
