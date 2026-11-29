// ============================================================================
// lib/contacts/owner_display_name.js  (2026-11-29)
// ----------------------------------------------------------------------------
// The ONE place an owner name is put in display order for mail and bank files
// (annual assessment statements, coupon scanline, NewFirst payor file).
//
// THE SCAR. Some Vantaca records keep the deed name as "Last, First, Suffix"
// or "Last, Designator, Entity words". Vantaca split those at the FIRST comma
// into LastName / FirstName, so the exported "FirstName LastName" (and the
// contacts.full_name our importer stored from it) comes out with the suffix or
// the entity designator in front:
//
//   deed "Doe, J., III"           -> stored "J., III Doe"          -> "J. Doe III"
//   deed "Doe, Jr. , Pat"         -> stored "Jr. , Pat Doe"        -> "Pat Doe Jr."
//   deed "Widgets, LLC., Acme"    -> stored "LLC., Acme Widgets"   -> "Acme Widgets LLC"
//
// Only those two shapes are touched. Every other name, including correct
// "Pat Doe, Jr. & Lee Doe" and "Acme Widgets, LLC", is returned unchanged
// (whitespace-trimmed only). The stored value is NOT rewritten here; a data
// correction is a separate, approved step.
// ============================================================================

const SUFFIX = '(?:jr|sr|ii|iii|iv)';
// Entity designators that, in the flipped shape, land in front.
const DESIGNATOR = '(?:l\\.?l\\.?c|l\\.?l\\.?p|l\\.?p|inc|ltd|corp|co|trust|pllc|pc)';

// "SUF , Given Last" / "SUF., Given M. Last": suffix first, then the rest.
const LEADING_SUFFIX = new RegExp(`^(${SUFFIX}\\.?)\\s*,\\s*([^,&]+)$`, 'i');
// "Given, SUF Last": one given name (or initials) before the comma, suffix, then
// the surname. Nothing after the suffix may be another person ("&", "and").
const INNER_SUFFIX = new RegExp(`^([^,&]+?)\\s*,\\s*(${SUFFIX}\\.?)\\s+([^,&]+)$`, 'i');
// "DESIG., Entity words": designator first.
const LEADING_DESIGNATOR = new RegExp(`^(${DESIGNATOR}\\.?)\\s*,\\s*([^,]+)$`, 'i');

const squash = (s) => s.replace(/\s+/g, ' ').trim();
const hasAnd = (s) => /\band\b/i.test(s);

function ownerDisplayName(raw) {
  if (raw == null) return raw;
  const s = squash(String(raw));
  if (!s) return s;
  let m = s.match(LEADING_SUFFIX);
  if (m && !hasAnd(m[2])) return squash(`${m[2]} ${m[1]}`);
  m = s.match(INNER_SUFFIX);
  if (m && !hasAnd(m[1]) && !hasAnd(m[3]) && m[1].split(' ').length <= 2) return squash(`${m[1]} ${m[3]} ${m[2]}`);
  m = s.match(LEADING_DESIGNATOR);
  if (m) {
    // "LLC." -> "LLC"; dotted forms ("L.L.C.", "L.P.") keep their dots.
    const desig = /\..+/.test(m[1]) ? m[1] : m[1].replace(/\.$/, '');
    return squash(`${m[2]} ${desig}`);
  }
  return s;
}

module.exports = { ownerDisplayName, SUFFIX, DESIGNATOR };
