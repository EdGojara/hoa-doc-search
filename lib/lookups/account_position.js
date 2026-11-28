// ============================================================================
// lib/lookups/account_position.js  (Ed 2026-11-28: research before asking the sender)
// ----------------------------------------------------------------------------
// Ed: "Research available internal records before asking the sender for information.
// Understand current operational and accounting conditions, including outstanding and
// unposted work ... Distinguish historical conversion data from current posted activity."
//
// Two read-only lookups for the shared answer engine, on the existing sources of truth:
//
//   find_property     a street address across EVERY association the asker can see
//                     (properties.street_address, canonical form from entity_resolution),
//                     so a teammate never asks "which community?" when the address is unique.
//   account_position  one owner account as an accountant reads it before answering about a
//                     payment: balance and transactions (each labeled current or pre-conversion
//                     history against the association's GL cutover; a balance brought forward is
//                     current), the association's interest policy (community_accounting_automation)
//                     and interest COMPUTED BUT NOT YET POSTED for recent months (lib/ar/
//                     monthly_interest computeInterest: a month already charged is skipped),
//                     prepared / held accounting runs not yet posted (accounting_runs), checks in
//                     Check Receipts for the lot, and open objectives on the association's books.
// Access: the principal's capability and the property's community, checked before any read. account_position
// is staff-only (homeowner_record AND homeowner_ledger): a homeowner principal never sees internal work.
// ============================================================================
const P = require('./principal');

const money = (c) => (c == null || !Number.isFinite(Number(c))) ? null : Math.round(Number(c)) / 100;
const day = (s) => (s ? String(s).slice(0, 10) : null);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const must = (r, what) => { if (r.error) throw new Error(`${what}: ${r.error.message}`); return r.data; };

/** PURE: is a ledger row pre-conversion history (dated on or before the cutover, not the balance brought forward)? */
function isHistory(row, cutover) {
  if (!cutover || !row || !row.transaction_date) return false;
  if (/\b(bbf|balance brought forward|beginning balance|opening balance|conversion balance)\b/i.test(String(row.description || ''))) return false;
  return day(row.transaction_date) <= day(cutover);
}

/** PURE: the first-of-month run dates of the last `n` months up to `today` (newest last). */
function recentRunDates(today, n = 3) {
  const d = new Date(`${day(today)}T00:00:00Z`); const out = [];
  for (let i = n - 1; i >= 0; i--) { const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - i, 1)); out.push(x.toISOString().slice(0, 10)); }
  return out;
}

// The canonical street without its trailing suffix word ("5830 example evergreen lane" -> "5830 example evergreen").
const STREET_SUFFIXES = new Set(['lane', 'drive', 'street', 'court', 'road', 'way', 'circle', 'trail', 'boulevard', 'avenue', 'place', 'parkway', 'loop', 'bend', 'cove', 'path', 'run', 'ridge', 'hollow', 'terrace', 'crossing', 'point', 'glen', 'landing', 'grove', 'pass', 'square', 'walk', 'row']);
const stripSuffix = (c) => { const w = String(c || '').split(/\s+/).filter(Boolean); return w.length > 2 && STREET_SUFFIXES.has(w[w.length - 1]) ? w.slice(0, -1).join(' ') : w.join(' '); };
async function findProperty(principal, { address, community, account } = {}, { supabase, resolveCommunity } = {}) {
  P.require(principal, 'homeowner_search');
  const { normalizeAddress } = require('../entity_resolution');
  // Robust to how people write addresses (Ed 2026-11-28): "5830 Example Evergreen" with no street suffix, the
  // number after the name, or only an account number. Still unique-or-nothing: an address that fits more
  // than one lot is reported as ambiguous, never guessed.
  let canon = normalizeAddress(address).canonical;
  if (canon && !/^\d+\s/.test(canon)) {
    const n = String(address || '').match(/\b(\d{2,6})\b/);
    if (n) canon = normalizeAddress(`${n[1]} ${String(address).replace(n[0], ' ')}`).canonical;
  }
  const num = canon && (canon.match(/^\d+/) || [])[0];
  const acct = String(account || '').replace(/\D/g, '');
  if ((!canon || !num) && !acct) return { ok: false, error: 'address_required', detail: 'give the street number and street name, or the account number' };
  let comm = null;
  if (community && resolveCommunity) { const r = await resolveCommunity(principal, community); if (r.error) return { ok: false, ...r }; comm = r.community.id; }
  const SEL = 'id, street_address, community_id, communities:community_id(name)';
  let hits = []; let how = 'address';
  if (canon && num) {
    let q = supabase.from('properties').select(SEL).ilike('street_address', `${num} %`).limit(200);
    if (comm) q = q.eq('community_id', comm);
    const rows = must(await q, 'properties').filter((p) => P.canCommunity(principal, p.community_id));
    hits = rows.filter((p) => normalizeAddress(p.street_address).canonical === canon);
    if (!hits.length) { hits = rows.filter((p) => stripSuffix(normalizeAddress(p.street_address).canonical) === stripSuffix(canon)); how = 'address without the street suffix'; }
  }
  if (!hits.length && acct.length >= 5) {
    let q = supabase.from('properties').select(SEL).or(`vantaca_account_id.eq.${acct},trusted_account_number.eq.${acct}`).limit(10);
    if (comm) q = q.eq('community_id', comm);
    hits = must(await q, 'properties').filter((p) => P.canCommunity(principal, p.community_id)); how = 'account number';
  }
  if (how !== 'address' && hits.length === 1) return { ok: true, address: canon || null, matched_by: how, count: 1, unique: true,
    matches: hits.map((p) => ({ property_id: p.id, street_address: p.street_address, community: p.communities && p.communities.name, community_id: p.community_id })),
    note: `One property (matched by ${how}) in the associations you can see: use it; do not ask which association.` };
  return { ok: true, address: canon, count: hits.length, unique: hits.length === 1,
    matches: hits.slice(0, 10).map((p) => ({ property_id: p.id, street_address: p.street_address, community: p.communities && p.communities.name, community_id: p.community_id })),
    note: hits.length === 1 ? 'One property in the associations you can see: use it; do not ask which association.' : hits.length ? 'More than one association has this address: say which ones and ask which is meant.' : 'No property with this address in the associations you can see.' };
}

async function accountPosition(principal, { property_id, months = 3 } = {}, { supabase, today = new Date().toISOString().slice(0, 10) } = {}) {
  P.require(principal, 'homeowner_record');   // staff only: open and unposted accounting work is internal (never the homeowner portal)
  P.require(principal, 'homeowner_ledger');
  if (!property_id || !UUID.test(String(property_id))) return { ok: false, error: 'property_id_required' };
  const prop = must(await supabase.from('properties').select('id, street_address, community_id').eq('id', property_id).maybeSingle(), 'property');
  if (!prop) return { ok: false, error: 'property_not_found' };
  P.assertProperty(principal, { property_id: prop.id, community_id: prop.community_id });
  const comm = must(await supabase.from('communities').select('id, name, gl_cutover_date').eq('id', prop.community_id).maybeSingle(), 'community');
  const cutover = comm && comm.gl_cutover_date;
  const L = require('../ar/current_owner_ledger');
  const rows = await L.currentOwnerActivity(supabase, prop.id, { ascending: false, limit: 60 });
  const bal = await L.currentOwnerBalance(supabase, prop.id);
  const out = {
    ok: true, address: prop.street_address, community: comm && comm.name, gl_cutover_date: day(cutover),
    balance: bal ? money(bal.balance_cents) : null, balance_as_of: bal ? day(bal.most_recent_txn_date) : null,
    transactions: rows.map((t) => ({ date: day(t.transaction_date), description: t.description, type: t.txn_type, category: t.charge_category || null, amount: money(t.amount_cents), running_balance: money(t.running_balance_cents), period: isHistory(t, cutover) ? 'pre-conversion history' : 'current' })),
    note: 'Rows labeled pre-conversion history are the migrated records from before trustEd kept the books; they are history, never current activity. A balance brought forward is current.',
    not_checked: [],
  };
  // The interest policy and interest computed but not yet posted (each month already charged is skipped).
  const auto = await supabase.from('community_accounting_automation').select('enabled, settings').eq('community_id', prop.community_id).eq('process', 'interest').maybeSingle();
  if (auto.error) out.not_checked.push(`interest policy: ${auto.error.message}`);
  else if (!auto.data || !auto.data.settings) out.interest = { policy: null, note: 'No interest policy is configured for this association.' };
  else {
    const MI = require('../ar/monthly_interest');
    try {
      MI.requirePolicy(auto.data.settings);
      const inp = await MI.loadInputs(supabase, prop.community_id);
      const unposted = [];
      for (const run of recentRunDates(today, Math.min(6, Math.max(1, Number(months) || 3)))) {
        const r = MI.computeInterest({ ...inp, cutoverDate: cutover, settings: auto.data.settings, runDate: run });
        for (const it of r.items.filter((i) => i.property_id === prop.id && !i.skip && i.interest_cents > 0)) unposted.push({ run_date: run, interest: money(it.interest_cents), principal: money(it.eligible_principal_cents), basis: it.description, exception: it.exception || undefined });
      }
      out.interest = { policy: { enabled: !!auto.data.enabled, ...auto.data.settings }, computed_not_posted: unposted, computed_not_posted_total: money(unposted.reduce((s, u) => s + Math.round(u.interest * 100), 0)), note: 'Interest computed by the association\'s policy for these months and not yet on the ledger; it is part of what the owner owes once posted.' };
    } catch (e) { out.not_checked.push(`unposted interest: ${String(e.message).slice(0, 160)}`); }
  }
  // Prepared or held accounting runs (not yet posted).
  const runs = await supabase.from('accounting_runs').select('id, process, period_month, status, created_at').eq('community_id', prop.community_id).in('status', ['prepared', 'held', 'failed']).order('created_at', { ascending: false }).limit(20);
  if (runs.error) out.not_checked.push(`accounting runs: ${runs.error.message}`);
  else out.unposted_runs = (runs.data || []).map((r) => ({ process: r.process, period: day(r.period_month), status: r.status, prepared: day(r.created_at) }));
  // Checks scanned for the lot.
  const cr = await supabase.from('homeowner_check_receipts').select('id, status, check_number, amount_cents, check_date, received_date').eq('property_id', prop.id).neq('status', 'voided').order('created_at', { ascending: false }).limit(10);
  if (cr.error) out.not_checked.push(`check receipts: ${cr.error.message}`);
  else out.check_receipts = (cr.data || []).map((r) => ({ receipt_id: r.id, status: r.status, check_number: r.check_number, amount: money(r.amount_cents), check_date: day(r.check_date), received: day(r.received_date) }));
  // Current accounting work on the association.
  const ob = await supabase.from('objectives').select('id, title, status, owner_persona').eq('community_id', prop.community_id).in('status', ['open', 'waiting_human', 'waiting_third_party', 'waiting_resident']).in('owner_persona', ['kat', 'emma']).order('last_activity_at', { ascending: false }).limit(10);
  if (ob.error) out.not_checked.push(`open work: ${ob.error.message}`);
  else out.open_accounting_work = (ob.data || []).map((o) => ({ title: o.title, owner: o.owner_persona, status: o.status }));
  if (!out.not_checked.length) delete out.not_checked;
  return out;
}

module.exports = { findProperty, accountPosition, isHistory, recentRunDates };
