// ============================================================================
// lib/lookups/lot_identity.js  (Ed 2026-12-01: verify the lot before concluding)
// ----------------------------------------------------------------------------
// Ed: "Require accounting and ownership investigations to verify the association,
// unique lot ID and homeowner account number before drawing conclusions. Never rely
// on a house number alone."
//
// The scar: an investigation looked up "6227" in one association and mixed two
// different lots (same house number, two different streets, two different owners).
//
// THE ONE RULE for resolving a property from free text or an address. Every
// address-based lookup the AI team uses (find_property, find_homeowner, the inbox
// address resolution, the email archive review) calls resolveLot here, so the rule
// cannot drift between callers:
//
//   - The address must carry the house number AND the full street name. The street
//     suffix may be omitted ("6227 Example Canyon") or abbreviated (Ct / Court, Dr /
//     Drive); case and punctuation never matter.
//   - It resolves only when exactly ONE lot fits. Several fits: every one is returned
//     as an ambiguity, none picked. A suffix that disagrees ("Ct" when only "Drive"
//     exists) or only part of a street name is never a match: those lots come back
//     as candidates to verify, never as the answer.
//   - A bare house number is refused, with the lots carrying that number listed.
//   - Every lot named (resolved or candidate) carries its identity: association
//     name and community_id, property_id and the account number
//     (properties.trusted_account_number, plus vantaca_account_id where present).
//
// Pure parsing / classification is exported for tests; resolveLot and
// identifyProperties do the reads (errors are thrown, never read as "no lot").
// ============================================================================

const SUFFIXES = {
  ln: 'lane', lane: 'lane', st: 'street', str: 'street', street: 'street', ave: 'avenue', av: 'avenue', avenue: 'avenue',
  rd: 'road', road: 'road', dr: 'drive', drv: 'drive', drive: 'drive', blvd: 'boulevard', boulevard: 'boulevard',
  ct: 'court', crt: 'court', court: 'court', cir: 'circle', circ: 'circle', circle: 'circle', pl: 'place', place: 'place',
  pkwy: 'parkway', parkway: 'parkway', ter: 'terrace', terr: 'terrace', terrace: 'terrace', trl: 'trail', tr: 'trail', trail: 'trail',
  way: 'way', wy: 'way', hwy: 'highway', highway: 'highway', cv: 'cove', cove: 'cove', loop: 'loop', lp: 'loop',
  xing: 'crossing', crossing: 'crossing', sq: 'square', square: 'square', bnd: 'bend', bend: 'bend', rdg: 'ridge', ridge: 'ridge',
  vw: 'view', view: 'view', hl: 'hill', hill: 'hill', mdw: 'meadow', meadow: 'meadow', path: 'path', run: 'run', walk: 'walk',
  holw: 'hollow', hollow: 'hollow', pt: 'point', point: 'point', gln: 'glen', glen: 'glen', lndg: 'landing', landing: 'landing',
  grv: 'grove', grove: 'grove', pass: 'pass', row: 'row', spur: 'spur', pkway: 'parkway',
};
const DIRECTIONS = { n: 'n', north: 'n', s: 's', south: 's', e: 'e', east: 'e', w: 'w', west: 'w', ne: 'ne', northeast: 'ne', nw: 'nw', northwest: 'nw', se: 'se', southeast: 'se', sw: 'sw', southwest: 'sw' };
const HOUSE_NUMBER = /^\d{1,6}[a-z]?$/;
const MAX_CANDIDATES = 25;

/**
 * PURE. Parse address text into { number, name: [tokens], suffix, unit, canonical }.
 * name is the street name without its suffix; canonical is "number name suffix".
 * A number written after the street ("Example Canyon Ct 6227") is moved to the front.
 */
function parseAddress(text) {
  const empty = { number: null, name: [], suffix: null, unit: null, canonical: null };
  if (text == null) return empty;
  let s = String(text).toLowerCase().trim();
  if (!s) return empty;
  s = s.split(',')[0];
  let unit = null;
  const um = s.match(/(?:^|\s)(?:#|apt\.?|apartment|unit|ste\.?|suite)\s*([0-9a-z-]+)\s*$/i);
  if (um) { unit = um[1].toUpperCase(); s = s.slice(0, um.index); }
  s = s.replace(/['’`]/g, '').replace(/[^a-z0-9\s-]/g, ' ').replace(/(\d)-([a-z])\b/g, '$1$2').replace(/-/g, ' ');
  let toks = s.split(/\s+/).filter(Boolean);
  if (!toks.length) return empty;
  let number = null;
  if (HOUSE_NUMBER.test(toks[0])) { number = toks[0]; toks = toks.slice(1); } else {
    const i = toks.findIndex((t) => /^\d{2,6}[a-z]?$/.test(t));
    if (i >= 0) { number = toks[i]; toks = toks.filter((_, j) => j !== i); }
  }
  // Directionals at either end of the street name ("N", "North") compare as one form.
  if (toks.length > 1 && DIRECTIONS[toks[0]]) toks[0] = DIRECTIONS[toks[0]];
  let trailingDir = null;
  if (toks.length > 1 && DIRECTIONS[toks[toks.length - 1]]) trailingDir = DIRECTIONS[toks.pop()];
  let suffix = null;
  if (toks.length >= 2 && SUFFIXES[toks[toks.length - 1]]) suffix = SUFFIXES[toks.pop()];
  const name = trailingDir ? [...toks, trailingDir] : toks;
  const canonical = [number, ...name, suffix].filter(Boolean).join(' ') || null;
  return { number, name, suffix, unit, canonical };
}

const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
/** PURE: are all of `part`'s tokens found, in order, in `whole`? */
function inOrder(part, whole) { let j = 0; for (const w of whole) if (w === part[j]) j++; return part.length > 0 && j === part.length; }

/** PURE: the identity every tool output carries for a lot. Row: a properties row (communities joined or a name given). */
function identityOf(row, communityName = null) {
  if (!row) return null;
  const association = communityName || (row.communities && row.communities.name) || row.community || row.association || null;
  const account = row.trusted_account_number || null;
  const vantaca = row.vantaca_account_id || null;
  const pid = row.property_id || row.id;
  return {
    property_id: pid,
    street_address: row.street_address || row.address || null,
    unit: row.unit || null,
    association, community: association, community_id: row.community_id || null,
    account_number: account,
    vantaca_account_id: vantaca,
    lot_identity: `${row.street_address || row.address || 'address not on file'}${row.unit ? ` #${row.unit}` : ''}, ${association || 'association unknown'} (community_id ${row.community_id || 'unknown'}), property_id ${pid}, account ${account || 'not on file'}${vantaca && vantaca !== account ? `, Vantaca account ${vantaca}` : ''}`,
  };
}

/**
 * PURE. Classify candidate rows (each { id, street_address, unit, ... }) against an address.
 * -> { status: 'resolved'|'ambiguous'|'not_found'|'refused', reason, lot, candidates }
 *    lot is set only when status is 'resolved'. Never picks between two lots.
 */
function classifyAddress(rows, addressText) {
  const q = parseAddress(addressText);
  if (!q.canonical) return { status: 'refused', reason: 'address_required', query: null, lot: null, candidates: [] };
  const seen = new Set();
  const list = (rows || []).filter((r) => { const id = r.property_id || r.id; if (!id || seen.has(id)) return false; seen.add(id); return true; })
    .map((r) => ({ r, a: parseAddress(r.street_address || r.address) }))
    .filter((x) => q.number && x.a.number === q.number);
  if (!q.number) return { status: 'refused', reason: 'no_house_number', query: q.canonical, lot: null, candidates: [] };
  if (!q.name.length) return { status: 'refused', reason: 'bare_house_number', query: q.canonical, lot: null, candidates: list.map((x) => x.r) };
  // A full street name: the same name (and the same street type when one was given). A query with no
  // street type whose last word is itself a suffix word ("Heron Bend" for "Heron Bend Lane") also counts.
  const rawLast = (x) => x.a.name[x.a.name.length - 1];
  let full = list.filter((x) => (same(x.a.name, q.name) && (!q.suffix || x.a.suffix === q.suffix))
    || (q.suffix && x.a.name.length === q.name.length + 1 && same(x.a.name.slice(0, -1), q.name) && SUFFIXES[rawLast(x)] === q.suffix));
  if (q.unit && full.length > 1) { const byUnit = full.filter((x) => String(x.r.unit || x.a.unit || '').toUpperCase() === q.unit); if (byUnit.length) full = byUnit; }
  if (full.length === 1) return { status: 'resolved', reason: 'full_street_name', query: q.canonical, lot: full[0].r, candidates: [] };
  if (full.length > 1) return { status: 'ambiguous', reason: 'several_lots_fit', query: q.canonical, lot: null, candidates: full.map((x) => x.r) };
  // No full match: a different suffix, or only part of the street name. Shown to verify, never picked.
  const partial = list.filter((x) => same(x.a.name, q.name) || inOrder(q.name, [...x.a.name, x.a.suffix].filter(Boolean)));
  if (partial.length) return { status: 'ambiguous', reason: partial.every((x) => same(x.a.name, q.name)) ? 'street_suffix_differs' : 'partial_street_name', query: q.canonical, lot: null, candidates: partial.map((x) => x.r) };
  return { status: 'not_found', reason: 'no_lot_with_this_address', query: q.canonical, lot: null, candidates: [], same_number_elsewhere: list.length };
}

const NOTES = {
  resolved: 'Exactly one lot fits. Name it by its association, property_id and account number, not by the house number.',
  bare_house_number: 'A house number alone never identifies a lot: several streets and associations share numbers. Ask for (or find in the records) the full street name, or the account number. The lots with this number are listed only to verify against.',
  no_house_number: 'No house number was given. A street name alone never identifies a lot: give the house number and street name, or the account number.',
  address_required: 'Give the house number and full street name, or the account number.',
  several_lots_fit: 'More than one lot fits. None was picked. Verify which one with the association, the property_id or the account number before drawing any conclusion.',
  street_suffix_differs: 'No lot has exactly this street. Lots with the same name and a different street type are listed to verify; none was picked.',
  partial_street_name: 'Only part of a street name was given. The lots it could mean are listed; none was picked. Give the full street name or the account number.',
  no_lot_with_this_address: 'No lot with this address in the associations you can see.',
  account_number: 'Exactly one lot carries this account number. Name it by its association, property_id and account number.',
  account_conflict: 'The address and the account number point to different lots. Nothing was picked: resolve the conflict from the records before drawing any conclusion.',
  account_ambiguous: 'More than one lot carries this account number. None was picked.',
};

/**
 * Resolve ONE lot from an address and/or an account number, among the communities the caller can see.
 *   opts: { address, account, communityId, canCommunity(community_id) => bool }
 * -> { status, reason, matched_by, query, lot (identity or null), candidates: [identity], candidate_count, note }
 * Reads throw on error (never read as "no lot").
 */
async function resolveLot(supabase, { address = null, account = null, communityId = null, canCommunity = () => true } = {}) {
  const SEL = 'id, street_address, unit, community_id, trusted_account_number, vantaca_account_id, communities:community_id(name)';
  const must = (r, what) => { if (r.error) throw new Error(`${what}: ${r.error.message}`); return r.data || []; };
  const visible = (rows) => rows.filter((p) => canCommunity(p.community_id) && (!communityId || p.community_id === communityId));
  const q = parseAddress(address);
  let byAddr = null;
  if (address && String(address).trim()) {
    let rows = [];
    if (q.number) {
      let qq = supabase.from('properties').select(SEL).ilike('street_address', `${q.number} %`).limit(500);
      if (communityId) qq = qq.eq('community_id', communityId);
      rows = visible(must(await qq, 'properties by house number'));
    }
    byAddr = classifyAddress(rows, address);
  }
  const acct = String(account || '').replace(/\D/g, '');
  let byAcct = null;
  if (acct.length >= 5) {
    let qa = supabase.from('properties').select(SEL).or(`trusted_account_number.eq.${acct},vantaca_account_id.eq.${acct}`).limit(10);
    if (communityId) qa = qa.eq('community_id', communityId);
    byAcct = visible(must(await qa, 'properties by account number'));
  }
  const out = (status, reason, matched_by, lot, cands) => {
    const all = (cands || []).map((r) => identityOf(r));
    return { status, reason, matched_by, query: q.canonical || (acct || null), lot: lot ? identityOf(lot) : null,
      candidates: all.slice(0, MAX_CANDIDATES), candidate_count: all.length, note: NOTES[reason] || NOTES[status] || null };
  };
  if (byAddr && byAddr.status === 'resolved') {
    if (byAcct && byAcct.length && !byAcct.some((p) => p.id === byAddr.lot.id)) return out('ambiguous', 'account_conflict', 'address', null, [byAddr.lot, ...byAcct]);
    return out('resolved', 'resolved', 'address', byAddr.lot, []);
  }
  if (byAcct && byAcct.length === 1) {
    // The account disambiguates an ambiguous address only when its lot is one of the candidates.
    if (byAddr && byAddr.status === 'ambiguous' && !byAddr.candidates.some((c) => c.id === byAcct[0].id)) return out('ambiguous', 'account_conflict', 'account number', null, [...byAddr.candidates, byAcct[0]]);
    return out('resolved', 'account_number', 'account number', byAcct[0], []);
  }
  if (byAcct && byAcct.length > 1) return out('ambiguous', 'account_ambiguous', 'account number', null, byAcct);
  if (!byAddr) return out('refused', 'address_required', null, null, []);
  const r = out(byAddr.status, byAddr.reason, 'address', null, byAddr.candidates);
  if (byAddr.same_number_elsewhere) r.other_lots_with_this_house_number = byAddr.same_number_elsewhere;
  return r;
}

/** The identity of each property id given (association, property_id, account numbers). -> Map(id -> identity). */
async function identifyProperties(supabase, ids) {
  const uniq = [...new Set((ids || []).filter(Boolean).map(String))];
  const map = new Map();
  for (let i = 0; i < uniq.length; i += 200) {
    const { data, error } = await supabase.from('properties').select('id, street_address, unit, community_id, trusted_account_number, vantaca_account_id, communities:community_id(name)').in('id', uniq.slice(i, i + 200));
    if (error) throw new Error(`property identity: ${error.message}`);
    for (const p of data || []) map.set(p.id, identityOf(p));
  }
  return map;
}

/** Merge a lot's identity into an object that names it (keeps the object's own fields, adds what is missing). */
function withIdentity(obj, ident) {
  if (!ident) return { ...obj, account_number: obj.account_number || null, lot_identity: obj.lot_identity || null };
  return { ...obj, property_id: ident.property_id, association: ident.association, community_id: ident.community_id, account_number: ident.account_number, vantaca_account_id: ident.vantaca_account_id, lot_identity: ident.lot_identity };
}

module.exports = { parseAddress, classifyAddress, identityOf, resolveLot, identifyProperties, withIdentity, NOTES };
