// ============================================================================
// lib/homeowner/lots.js  (Ed 2026-12-01: the homeowner is the relationship, the lot is the account)
// ----------------------------------------------------------------------------
// Ed: "The homeowner is the contact and relationship record. The lot is the
// accounting, assessment and compliance record. ... Each property has its own
// account, and a credit on one property does not offset a delinquency on another."
//
// PURE rules shared by Homeowner 360 (api/homeowner_360.js) and the shared
// lookups every teammate uses (lib/lookups). Nothing here reads or writes data.
//
//   lotsOfContact         a contact's lots from property_ownerships rows: current
//                         lots and former lots (ended tenures), one entry per lot,
//                         never a combined figure.
//   lotBalances           each lot's balance listed on its own. There is no total:
//                         a sum across lots is not anyone's balance.
//   activityBuckets       one lot's ledger rows grouped as assessments, payments,
//                         credits, collection charges, opening balances, other.
//                         Every row lands in exactly one bucket, so the buckets
//                         add back to that lot's balance.
//   inTenure              whether a dated record falls inside an owner's period
//                         on the lot (a prior owner's history stays theirs).
//   ownerRecordGrouping   how strongly the lots on ONE contact are tied together:
//                         single lot, verified, or on one record but not
//                         separately verified (an import that reused a contact by
//                         exact name, for example).
//   possibleMatchReasons  why ANOTHER contact may be the same person (name, email,
//                         phone). A possible match is never merged or confirmed.
// ============================================================================

const { categorizeChargeDescription } = require('../ar/categorize');

const day = (s) => (s ? String(s).slice(0, 10) : null);

/**
 * property_ownerships rows (with properties + communities joined) -> lots.
 * A lot appears once. When the contact owned a lot, sold it and bought it back,
 * the current period wins and earlier periods ride along in `periods`.
 */
function lotsOfContact(rows) {
  const byLot = new Map();
  for (const o of rows || []) {
    if (!o || !o.property_id || !o.properties) continue;
    const p = o.properties;
    const period = { tenure_id: o.tenure_id || null, start_date: day(o.start_date), end_date: day(o.end_date), source: o.source || null, is_primary: !!o.is_primary };
    const cur = byLot.get(o.property_id);
    const entry = cur || {
      property_id: o.property_id,
      address: String(p.street_address || '') + (p.unit ? ' #' + p.unit : ''),
      community_id: p.community_id || null,
      community: p.communities ? p.communities.name : null,
      periods: [],
    };
    entry.periods.push(period);
    byLot.set(o.property_id, entry);
  }
  const out = [...byLot.values()].map((l) => {
    l.periods.sort((a, b) => Number(!a.end_date) - Number(!b.end_date) || String(a.start_date || '').localeCompare(String(b.start_date || '')));
    const current = l.periods.find((x) => !x.end_date) || null;
    const latest = current || l.periods[l.periods.length - 1];
    return {
      ...l,
      current: !!current,
      is_primary: latest.is_primary,
      tenure_id: latest.tenure_id,
      start_date: latest.start_date,
      end_date: current ? null : latest.end_date,
      source: latest.source,
    };
  });
  // Current lots first, then by association and address, so the order is stable.
  out.sort((a, b) => Number(b.current) - Number(a.current)
    || String(a.community || '').localeCompare(String(b.community || ''))
    || String(a.address).localeCompare(String(b.address)));
  return out;
}

/**
 * Each lot's balance, on its own. Deliberately returns no total.
 * balances: { property_id: { balance_cents, most_recent_txn_date } } for current lots.
 */
function lotBalances(lots, balances) {
  return (lots || []).map((l) => {
    const b = balances ? balances[l.property_id] : null;
    return {
      property_id: l.property_id, address: l.address, community: l.community,
      balance_cents: b && b.balance_cents != null ? Number(b.balance_cents) : null,
      as_of: b ? day(b.most_recent_txn_date) : null,
    };
  });
}

const COLLECTION_CATS = new Set(['late_fee', 'interest', 'attorney_fee', 'attorney_fee_other', 'collection_fee', 'certified_letter', 'nsf_fee', 'admin_fee', 'fine', 'payment_reversal']);

/** Which bucket one ledger row belongs to. Exactly one, always. */
function bucketOf(t) {
  const type = String(t.txn_type || '').toLowerCase();
  const amt = Number(t.amount_cents) || 0;
  const cat = String(t.charge_category || categorizeChargeDescription(t.description, { txn_type: type, amount_cents: amt }) || 'other').toLowerCase();
  if (type === 'balance_brought_forward' || cat === 'prior_balance') return 'opening_balance';
  if (type === 'payment' || (cat === 'payment' && amt < 0)) return 'payments';
  if (type === 'credit' || ((type === 'adjustment' || cat === 'credit' || cat === 'adjustment') && amt < 0)) return 'credits';
  if (cat === 'assessment') return amt < 0 ? 'credits' : 'assessments';
  if (COLLECTION_CATS.has(cat)) return 'collection_charges';
  return 'other';
}

const BUCKETS = ['assessments', 'payments', 'credits', 'collection_charges', 'opening_balance', 'other'];

/** One lot's rows grouped; totals per bucket in cents. The buckets add back to the lot's balance. */
function activityBuckets(rows) {
  const out = Object.fromEntries(BUCKETS.map((b) => [b, { count: 0, total_cents: 0, rows: [] }]));
  for (const t of rows || []) {
    const b = bucketOf(t);
    out[b].count += 1;
    out[b].total_cents += Number(t.amount_cents) || 0;
    out[b].rows.push(t);
  }
  return out;
}

/** Does a dated record fall inside an owner's period on the lot? Undated records are kept. */
function inTenure(when, { start_date, end_date } = {}) {
  const d = day(when);
  if (!d) return true;
  if (start_date && d < day(start_date)) return false;
  if (end_date && d > day(end_date)) return false;
  return true;
}

// Ownership sources written by a bulk data import. An import may reuse an
// existing contact by exact name (scripts/import_canyon_gate.js does), so lots
// that share a contact only because of an import are on one record without
// anyone having confirmed it is one person.
const IMPORT_SOURCE = /^(import|vantaca|backfill|bulk|migration|conversion)/i;

/**
 * How strongly the lots on one contact are tied to one person.
 *   level 'single_lot'                     one lot: nothing to group
 *   level 'verified'                       staff verified the contact's data, or every
 *                                          lot came from a recorded closing / ownership
 *                                          change for this contact (not an import)
 *   level 'owner_record_not_verified'      one owner record, but the link came from a
 *                                          data import and nobody confirmed it
 * Evidence is listed either way; nothing here changes a record.
 */
function ownerRecordGrouping({ contact = {}, lots = [], tenures = [], verifications = [], portalLinks = [] } = {}) {
  const current = lots.filter((l) => l.current);
  const evidence = [];
  const sources = [...new Set(current.map((l) => l.source || 'unknown'))];
  evidence.push(`ownership records: ${sources.join(', ')}`);
  if (contact.data_verified_at) evidence.push(`contact details verified ${day(contact.data_verified_at)}${contact.verified_source ? ' (' + contact.verified_source + ')' : ''}`);
  const tById = new Map((tenures || []).map((t) => [t.id, t]));
  const byClosing = current.filter((l) => {
    const t = tById.get(l.tenure_id);
    return t && t.created_by_proposal_id && !IMPORT_SOURCE.test(l.source || '');
  });
  if (byClosing.length) evidence.push(`${byClosing.length} lot(s) recorded from a closing / ownership change`);
  const same = (verifications || []).filter((v) => v.result === 'same_person');
  if (same.length) evidence.push(`staff verified this record as the same person as ${same.length} other record(s)`);
  const covered = current.filter((l) => (portalLinks || []).some((p) => p.property_id === l.property_id));
  if (current.length && covered.length === current.length) evidence.push('one portal sign-in is linked to every lot');
  if (current.length <= 1) return { level: 'single_lot', label: 'One property', verified: true, evidence };
  const verified = !!contact.data_verified_at || byClosing.length === current.length;
  return verified
    ? { level: 'verified', label: 'Verified: same owner on every lot', verified: true, evidence }
    : { level: 'owner_record_not_verified', label: 'On one owner record (not separately verified)', verified: false, evidence,
      note: 'These lots share one owner record from the ownership records. The link was made by a data import and has not been separately verified. Each lot is still its own account.' };
}

const normName = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const normEmail = (s) => String(s || '').toLowerCase().trim();
const digits = (s) => { const d = String(s || '').replace(/\D+/g, ''); return d.length >= 10 ? d.slice(-10) : ''; };

/** Why another contact might be this person. [] = not a match. Never a merge. */
function possibleMatchReasons(contact, other, { otherMethods = [], myMethods = [] } = {}) {
  if (!contact || !other || contact.id === other.id) return [];
  const reasons = [];
  if (normName(contact.full_name) && normName(contact.full_name) === normName(other.full_name)) reasons.push('same name');
  const emails = (c, ms) => new Set([c.primary_email, c.secondary_email, ...ms.filter((m) => m.method_type === 'email').map((m) => m.value)].map(normEmail).filter(Boolean));
  const phones = (c, ms) => new Set([c.primary_phone, c.secondary_phone, ...ms.filter((m) => m.method_type === 'phone').map((m) => m.value)].map(digits).filter(Boolean));
  const mine = emails(contact, myMethods); const theirs = emails(other, otherMethods);
  if ([...mine].some((e) => theirs.has(e))) reasons.push('same email');
  const mp = phones(contact, myMethods); const tp = phones(other, otherMethods);
  if ([...mp].some((p) => tp.has(p))) reasons.push('same phone');
  return reasons;
}

module.exports = { lotsOfContact, lotBalances, activityBuckets, bucketOf, BUCKETS, inTenure, ownerRecordGrouping, possibleMatchReasons, IMPORT_SOURCE };
