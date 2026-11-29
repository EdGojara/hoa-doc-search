// ============================================================================
// lib/contacts/owner_name_parse.js  (2026-11-29)
// ----------------------------------------------------------------------------
// The ONE parser that turns a Vantaca owner name into owner / co-owner names.
// Every importer that reads a Vantaca homeowner row uses it:
//   lib/contacts/vantaca_import.js          (contacts upload: owner_name)
//   lib/contacts/mailing_delta.js           (mailing export, shape B: owner_name)
//   lib/onboarding/community/resolve.js     (onboarding: owner + co-owner parties)
//   scripts/import_canyon_gate.js           (legacy CG import: contact full_name)
//
// THE SCAR. Vantaca keeps the deed name as "Last, First & Spouse" and derives
// FirstName / LastName / SpouseFirstName from it by splitting at the FIRST comma
// and at "&". That is right for people ("Doe, Pat & Lee") and wrong for two
// other deed shapes:
//
//   "Doe, J., III & K."              First "J., III"   -> "J., III Doe"
//   "Widgets, LLC., AB & CD"         First "LLC., AB", Spouse "CD"
//                                    -> "LLC., AB Widgets" + a co-owner "CD"
//   "Acme Homes, LLC, A&B"           First "LLC, A", Spouse "B"
//
// This parser reads the deed shape back:
//   - "Last, Suffix, First" and "Last, First, Suffix" (Jr/Sr/II/III/IV): the
//     suffix goes after the surname ("J. Doe III").
//   - "Last, Designator, Entity words" (LLC/Inc/LP/Ltd/Trust/Co. ...): ONE owner
//     in natural order; an "&" inside an entity name stays in it
//     ("AB & CD Widgets LLC", "A&B Acme Homes LLC").
//   - people joined by "&" stay separate owners, exactly as Vantaca has them.
// A shape it does not recognise returns null, and the caller keeps its own
// fallback (never a guess).
//
// Display order for an already-stored name is lib/contacts/owner_display_name.js;
// both share the suffix / designator vocabulary below.
// ============================================================================

const { ownerDisplayName, SUFFIX, DESIGNATOR } = require('./owner_display_name');

const squash = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
const SUFFIX_ONLY = new RegExp(`^${SUFFIX}\\.?$`, 'i');
const DESIGNATOR_ONLY = new RegExp(`^${DESIGNATOR}\\.?$`, 'i');
const TRAILING_SUFFIX = new RegExp(`^(.+?)\\s+(${SUFFIX}\\.?)$`, 'i');
// A legal-entity word anywhere in the name. Bare "Co" counts only as the last
// word after another word ("Example Maintenance Co."), never a given name ("Co & Ha").
const ENTITY_WORD = /\b(?:l\.?l\.?c|l\.?l\.?p|l\.?p|inc|incorporated|ltd|limited|corp|corporation|company|trust|pllc|partnership)\b\.?/i;
const ENTITY_CO_AT_END = /\S\s+co\.?$/i;
const INITIAL = /^[a-z]\.?$/i;

const isEntityText = (s) => ENTITY_WORD.test(s) || ENTITY_CO_AT_END.test(s);
// "LLC." -> "LLC"; dotted forms ("L.L.C.", "L.P.") keep their dots.
const cleanDesignator = (d) => (/\..+/.test(d) ? d : d.replace(/\.$/, ''));
const tokens = (s) => squash(s).toLowerCase().split(/[\s,&.]+/).filter(Boolean).sort().join(' ');

function person(given, last, suffix) {
  return { name: squash([given, last, suffix].filter(Boolean).join(' ')), first: given || null, last: last || null, suffix: suffix || null };
}

// One "&" part of a person deed tail: "Pat", "J., III", "Jr. , Pat", "Pat Jr.".
function splitGivenSuffix(part) {
  const pieces = part.split(/\s*,\s*/).filter(Boolean);
  const suffixes = pieces.filter((p) => SUFFIX_ONLY.test(p));
  const given = pieces.filter((p) => !SUFFIX_ONLY.test(p));
  if (given.length !== 1 || suffixes.length > 1) return null;
  let g = given[0]; let suffix = suffixes[0] || null;
  if (!suffix) { const m = g.match(TRAILING_SUFFIX); if (m) { g = m[1]; suffix = m[2]; } }
  return { given: g, suffix };
}

/**
 * Parse one Vantaca deed-style name.
 * @returns {null | { kind: 'organization'|'person', name: string,
 *   owner: { name, first, last, suffix }, co_owners: Array<{ name, name_with_owner_surname, first, last, suffix, surname_given }> }}
 *   name: the record's display name (owner, then co-owners as given, joined " & ").
 */
function parseDeedName(raw) {
  let s = squash(raw).replace(/\s*&\s*$/, '');
  if (!s) return null;
  const segs = s.split(/\s*,\s*/);
  const org = (name) => ({ kind: 'organization', name, owner: { name, first: null, last: null, suffix: null }, co_owners: [] });

  if (segs.length === 1) {
    // No comma: already natural order. Never split it.
    if (isEntityText(s)) return org(s);
    return { kind: 'person', name: s, owner: { name: s, first: null, last: null, suffix: null }, co_owners: [] };
  }
  if (segs[0] === '' && segs.length === 2 && segs[1]) return parseDeedName(segs[1]);   // ", Name"
  if (segs.some((x) => !x)) return null;

  const entity = segs.some((x) => DESIGNATOR_ONLY.test(x)) || isEntityText(s);
  if (entity) {
    if (segs.length === 3 && DESIGNATOR_ONLY.test(segs[1]) && !DESIGNATOR_ONLY.test(segs[0]) && !DESIGNATOR_ONLY.test(segs[2])) {
      // "Last, LLC., Entity first words" -> "Entity first words Last LLC"
      return org(squash(`${segs[2]} ${segs[0]} ${cleanDesignator(segs[1])}`));
    }
    if (segs.length === 2) {
      // Natural "Name, LLC" / "Name LLC, A Delaware ..." / "Name LLC, Tx Limited ...": as given.
      if (DESIGNATOR_ONLY.test(segs[0])) return org(squash(`${segs[1]} ${segs[0]}`));   // "LLC, Example"
      if (DESIGNATOR_ONLY.test(segs[1]) || /^an?\s/i.test(segs[1]) || isEntityText(segs[0]) && !/^an?\s/i.test(segs[0])) return org(s);
      // Vantaca "Last, First": "a Texas limited liability company, Example Ventures LLC".
      return org(squash(`${segs[1]} ${segs[0]}`));
    }
    return null;
  }

  // People: "Last, First[, Suffix][ & Second[ Surname]]...". "and" is free text, not a deed shape.
  if (/\band\b/i.test(s)) return null;
  const last = segs[0];
  const parts = segs.slice(1).join(', ').split(/\s*&\s*/).filter(Boolean);
  if (!parts.length) return null;
  const head = splitGivenSuffix(parts[0]);
  if (!head) return null;
  const owner = person(head.given, last, head.suffix);
  const co_owners = [];
  for (const p of parts.slice(1)) {
    const c = splitGivenSuffix(p);
    if (!c) return null;
    const words = c.given.split(' ');
    const surnameGiven = words.length >= 2 && !INITIAL.test(words[words.length - 1]);
    const first = surnameGiven ? words.slice(0, -1).join(' ') : c.given;
    const lastName = surnameGiven ? words[words.length - 1] : null;
    co_owners.push({
      name: squash([c.given, c.suffix].filter(Boolean).join(' ')),            // exactly as the deed gives it
      name_with_owner_surname: surnameGiven ? squash([c.given, c.suffix].filter(Boolean).join(' ')) : person(c.given, last, c.suffix).name,
      first, last: lastName, suffix: c.suffix, surname_given: surnameGiven,
    });
  }
  return { kind: 'person', name: [owner.name, ...co_owners.map((c) => c.name)].join(' & '), owner, co_owners };
}

// HomeownerName as Vantaca composes it from the columns: "First Last & SpouseFirst SpouseLast".
function composedHomeownerName(r) {
  const primary = squash([r.first, r.last].filter((x) => squash(x)).join(' '));
  const spouse = squash([r.spouse_first, r.spouse_last].filter((x) => squash(x)).join(' '));
  return squash([primary, spouse].filter(Boolean).join(' & ')) || null;
}

/**
 * Parse a Vantaca owner row into owner / co-owners.
 * @param {{ first?, last?, spouse_first?, spouse_last?, business?, deed_name? }} r
 *   first/last/spouse_*: FirstName / LastName / SpouseFirstName / SpouseLastName.
 *   The current name columns govern. Vantaca's split is right unless FirstName
 *   carries a comma (the flipped suffix / designator); only that is repaired.
 *   DeedName is used when it is the same name (it keeps an entity's "K&B"
 *   spacing) or when the row has no name columns.
 * @returns parsed (see parseDeedName) plus `source`, or null when the shape is not recognised.
 */
function parseVantacaOwner(r) {
  const row = r || {};
  const business = squash(row.business);
  if (business) return { kind: 'organization', name: business, owner: { name: business, first: null, last: null, suffix: null }, co_owners: [], source: 'business_name' };
  const first = squash(row.first); const last = squash(row.last);
  const sFirst = squash(row.spouse_first); const sLast = squash(row.spouse_last);
  const spouse = squash([sFirst, sLast].filter(Boolean).join(' '));
  const deed = squash(row.deed_name);
  if (!first && !last) {
    const p = deed ? parseDeedName(deed) : null;
    return p ? { ...p, source: 'deed_name' } : null;
  }
  const coOwner = () => (spouse ? [{ name: spouse, name_with_owner_surname: sLast || !last ? spouse : squash(`${sFirst} ${last}`), first: sFirst || null, last: sLast || null, suffix: null, surname_given: !!sLast }] : []);
  const result = (kind, owner, co_owners) => ({ kind, name: [owner.name, ...co_owners.map((c) => c.name)].join(' & '), owner, co_owners, source: 'name_columns' });

  if (first.includes(',')) {
    const pieces = first.split(/\s*,\s*/).filter(Boolean);
    const desig = pieces.filter((x) => DESIGNATOR_ONLY.test(x));
    const sufs = pieces.filter((x) => SUFFIX_ONLY.test(x));
    const rest = pieces.filter((x) => !DESIGNATOR_ONLY.test(x) && !SUFFIX_ONLY.test(x));
    if (rest.length !== 1 || desig.length + sufs.length !== 1 || !last) return null;
    if (desig.length) {
      // Deed "Last, LLC., Words[ & More]": ONE entity; the "spouse" is part of its name.
      const fromDeed = deed && tokens(deed) === tokens(`${last} ${first} ${spouse}`) ? parseDeedName(deed) : null;
      if (fromDeed && fromDeed.kind === 'organization') return { ...fromDeed, source: 'deed_name' };
      const words = spouse ? `${rest[0]} & ${spouse}` : rest[0];
      const name = squash(`${words} ${last} ${cleanDesignator(desig[0])}`);
      return result('organization', { name, first: null, last: null, suffix: null }, []);
    }
    return result('person', person(rest[0], last, sufs[0]), coOwner());
  }
  const composed = composedHomeownerName(row);
  if (isEntityText(composed)) return result('organization', { name: composed, first: null, last: null, suffix: null }, []);
  return result('person', { name: squash(`${first} ${last}`), first: first || null, last: last || null, suffix: null }, coOwner());
}

/**
 * The record's owner name for an importer that stores one name per owner record.
 * HomeownerName is kept as given unless it is Vantaca's mechanical composition of
 * the name columns (where the split went wrong); then the parsed name is used.
 * Falls back to HomeownerName, then the composed columns, then the display formatter.
 */
function vantacaOwnerRecordName(r) {
  const row = r || {};
  const given = squash(row.name);
  const composed = composedHomeownerName(row);
  if (given && given !== composed) return given;
  const p = parseVantacaOwner(row);
  if (p) return p.name;
  return ownerDisplayName(given || composed || squash(row.deed_name)) || null;
}

module.exports = { parseDeedName, parseVantacaOwner, vantacaOwnerRecordName, composedHomeownerName };
