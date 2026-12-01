// ============================================================================
// lib/payments/lockbox.js  (Ed 2026-11-20)
// ----------------------------------------------------------------------------
// BANK LOCKBOX REMITTANCE + COUPON SCANLINE, per association. One place, so
// the printed statement, the portal and the annual billing batch agree.
//
// THE SCANLINE (industry-standard HOA OCR line; the same layout NewFirst reads
// from Vantaca's coupons, and the one the Pacific Premier/Columbia and
// CIT/Mutual of Omaha specs document):
//   MMMM AAAAAA UUUUUUUUUUUUUUUU NNNNNNNNNNNN $$$$$$ C      (50 chars)
//   1-4   management company code, zero-filled left (bank assigned; 0000 at NewFirst)
//   6-11  association code, zero-filled left
//   13-28 homeowner account number, zero-filled left (16)
//   30-41 last name, letters only, zero-filled right (12)
//   43-48 amount due in cents, zero-filled left (6)
//   50    check digit
// Verified against 21 real Vantaca/NewFirst coupons (Waterview, 2025 + 2026):
// the check digit is Luhn mod-10 over every digit on the line, letters skipped,
// 21 of 21 match. Print: OCR-A 12pt, 10 cpi, black non-magnetic ink, inside a
// 0.25-0.5 in band from the bottom edge with a 0.25 in clear border.
//
// STATUS per association (what is verified, and from what record):
//   remittance_verified: the bank's lockbox mailing address is confirmed as the
//     association's CURRENT arrangement (bank record + recent lockbox deposits).
//   scanline_verified:   the bank has accepted coupons with this exact line
//     (management + association code). Until then statements print, but the
//     batch is NOT cleared for mailing: the bank must read-test a proof first
//     (NewFirst tests sample coupons before a new print source goes live).
// Nothing here is assumed from another association: an association with no
// verified entry gets no lockbox, and checks go c/o Bedrock's office.
// ============================================================================

const NEWFIRST_LOCKBOX = {
  bank: 'NewFirst National Bank',
  // NewFirst Lockbox/HOA Services (lockbox@newfirst.com, 832-344-2067),
  // 2023-10-12: "The mailing address for the assessments is ... PO Box 1992,
  // Richmond, TX 77406-0050". Vantaca's 2026-11-20 Waterview statement prints it.
  lines: ['c/o Bedrock Association Management LLC', 'PO Box 1992', 'Richmond, TX 77406-0050'],
  mgmt_code: '0000',
};

// Keyed by communities.name (stable, and what staff read). association_code
// is the Vantaca association number the lockbox routes on; it is also the
// prefix of every Vantaca account number in that association.
const LOCKBOXES = {
  'Waterview Estates': {
    ...NEWFIRST_LOCKBOX, association_code: '101',
    remittance_verified: true, scanline_verified: true,
    evidence: 'NewFirst read test of TrustEd 2027 coupons PASSED 2026-12-01 (written: "All coupons have been tested and approved."); earlier basis: Vantaca statement 2026-11-20 and 20 Waterview coupons 2025-11 read by the bank; lockbox deposits to NewFirst operating x5961 through 2026-09-25',
  },
  'Lakes of Pine Forest': {
    // 020, not 201 (Ed 2026-11-29). 201 is the Vantaca ACCOUNT prefix; the bank's
    // own records route this association as 020 (its iRemit payment files and
    // Research screen, 2026-11). The scanline and the payor file carry the bank's ID.
    ...NEWFIRST_LOCKBOX, association_code: '020',
    remittance_verified: true, scanline_verified: true,
    evidence: 'NewFirst read test of TrustEd 2027 coupons PASSED 2026-12-01 (written: "All coupons have been tested and approved.") (after the 8-digit account-number correction of 2026-11-30); association ID 020 confirmed in writing by NewFirst 2026-11-30; lockbox deposits to NewFirst operating x2449 through 2026-09-16',
  },
  'Still Creek Ranch': {
    ...NEWFIRST_LOCKBOX, association_code: '102',
    remittance_verified: true, scanline_verified: true,
    evidence: 'NewFirst read test of TrustEd 2027 coupons PASSED 2026-12-01 (written: "All coupons have been tested and approved."); association code 102; lockbox deposits to NewFirst operating x1777 through 2026-07-15',
  },
  // Canyon Gate: NewFirst association ID 105 (Ed 2026-11-30, verified by Amanda
  // from our records). On the bank's new-association worksheet (2026-04-28) we
  // requested Lockbox Payment Processing (checks and online) for Canyon Gate;
  // NewFirst (Melody Hess) asked "can you share the Association ID for Canyon
  // Gate and I'll add it?" and Ed answered "Yes, it's 105" the same day, so 105
  // is the ID the bank set the lockbox up under. Lockbox/HOA Services sent the
  // "Canyon Gate At Cinco Ranch ~ New Accounts" setup message 2026-04-30, and on
  // 2026-11-30 NewFirst asked for Canyon Gate coupons with the scan line to test.
  // Same PO Box as the other NewFirst associations. No lockbox item has reached
  // operating x5313 yet (homeowners still paid through the prior processor), so
  // the scan line is not verified until the bank read-tests a Canyon Gate coupon.
  'Canyon Gate at Cinco Ranch': {
    ...NEWFIRST_LOCKBOX, association_code: '105',
    remittance_verified: true, scanline_verified: true,
    evidence: 'NewFirst read test of TrustEd 2027 coupons PASSED 2026-12-01 (written: "All coupons have been tested and approved."); association ID 105 confirmed in writing by NewFirst 2026-11-30. NewFirst association ID 105: lockbox requested on the NewFirst new-association worksheet 2026-04-28, bank asked for the Association ID and was given 105 the same day (verified by ai-team:amanda under Ed chat instruction 2026-11-30); NewFirst operating x5313',
  },
  // Quail Ridge banks at First Citizens; its lockbox address is not on file.
};

// THE REMITTANCE NUMBER: what the coupon prints as "Account Number", what the
// scanline carries in positions 13-28 (zero-filled), and what the bank's payor
// file must list for that homeowner. One function, so the statement and the
// payor file can never disagree. The Vantaca account stays the homeowner-facing
// number until the TrustEd-number cutover; a lot with no Vantaca account uses
// its TrustEd number.
//
// The bank's remittance number is the association ID followed by the 5-digit
// unit number (101 + 10474 = 10110474). Vantaca stores the account as a number,
// so an association whose ID starts with a zero loses it: Lakes of Pine Forest
// (020) comes out of Vantaca as 7 digits, "20xxxxx". NewFirst (2026-11-30): the
// human-readable account number on the coupon and field 2 of the payor file
// must carry the leading zero, "020xxxxx", to match the association ID. Pass
// the association's lockbox and the number is restored to association ID +
// unit; a number that would not then begin with the association ID is left as
// it is (and the payor file and cross-check refuse it, never a guessed fix).
const UNIT_DIGITS = 5;
function remittanceNumber(owner, lockbox = null) {
  if (!owner) return '';
  const vantaca = String(owner.vantaca_account_id || '').trim();
  if (vantaca) return lockbox ? withAssociationId(vantaca, lockbox) : vantaca;
  return String(owner.trusted_account_number || '').trim();
}

function withAssociationId(account, lockbox) {
  const code = String((lockbox && lockbox.association_code) || '');
  const width = code.length + UNIT_DIGITS;
  if (!/^\d+$/.test(code) || !/^\d+$/.test(account) || account.length >= width) return account;
  const full = account.padStart(width, '0');
  return full.startsWith(code) ? full : account;
}

// Does this remittance number belong to the association (begin with its ID)?
function matchesAssociation(remittance, associationId) {
  const r = String(remittance || ''); const a = String(associationId || '');
  return /^\d{3}$/.test(a) && /^\d+$/.test(r) && r.length > a.length && r.startsWith(a);
}

function lockboxFor(communityName) {
  const lb = LOCKBOXES[String(communityName || '').trim()];
  return lb && lb.remittance_verified ? lb : null;
}

// ---- scanline ---------------------------------------------------------------
const SUFFIX = /^(?:JR|SR|II|III|IV|V)$/i;
// Last name of the first owner, as Vantaca prints it: "Brenda Moreno & Anastacio
// Moreno Jr." -> MORENO; "Gary & Linda Litton" -> LITTON; "Richard Dunlap II"
// -> DUNLAPII. Letters only, upper case, 12 max.
//
// Special characters (Ed 2026-12-01): accented letters fold to their plain
// letter (Pena from Peña), and every other character that is not a letter
// ("&", apostrophes, hyphens, periods, digits) is dropped; the key is built from
// the letters that remain. Only the 12-character name field changes; the layout,
// account field, amount and check digit rule do not.
//   "Estate of Pat Q. Example" -> QEXAMPLE: "Estate of" names the owner's
//     estate, not a first name, so it is skipped.
//   "Pat Doe c/o Lee Roe" -> DOE: "c/o" and what follows is a delivery name.
//   "Pat Q. & Lee Example" -> QEXAMPLE: when the first owner is only a
//     first name and initials, the shared last name at the end of the line
//     completes it (never the initial alone).
const ESTATE = /^(?:the\s+)?(?:estate|est\.?)\s+of\s+/i;
const CARE_OF = /\s+(?:c\s*\/\s*o|c\.o\.|care of|%)\s+.*$/i;
const INITIAL = /^[A-Za-z]\.?$/;
const fold = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '');
function scanName(ownerName) {
  const raw = fold(ownerName).replace(/\s+/g, ' ').trim().replace(CARE_OF, '').replace(ESTATE, '').trim();
  if (!raw) return '';
  const segs = raw.split(/\s*(?:&|\band\b|,|\/)\s*/i).filter(Boolean);
  let words = (segs[0] || '').split(' ').filter(Boolean);
  const all = raw.split(' ').filter((w) => !/^(?:&|and)$/i.test(w));
  const tail = all.filter((w) => !SUFFIX.test(w.replace(/\W/g, '')));
  if (words.length < 2) {
    // "Gary & Linda Litton": the shared last name is at the end of the line.
    words = tail.length ? [tail[0], tail[tail.length - 1]] : all;
  } else if (segs.length > 1 && words.slice(1).every((w) => INITIAL.test(w)) && tail.length) {
    // "Pat Q. & Lee Example": first name and initial only; add the shared last name.
    words = [...words, tail[tail.length - 1]];
  }
  const last = words.slice(1).join('');
  return last.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 12);
}

function luhn(digits) {
  let sum = 0;
  const d = String(digits).split('').map(Number).reverse();
  for (let i = 0; i < d.length; i++) { let x = d[i]; if (i % 2 === 0) { x *= 2; if (x > 9) x -= 9; } sum += x; }
  return (10 - (sum % 10)) % 10;
}

// The 50-character line, or null when the association has no verified lockbox
// or the account/amount cannot be encoded (never a guessed line).
function buildScanline(lockbox, { accountNumber, ownerName, amountCents }) {
  if (!lockbox) return null;
  const acct = String(accountNumber || '').replace(/\D/g, '');
  if (!acct || acct.length > 16 || /^0+$/.test(acct)) return null;    // zero-filled to 16: a leading zero is carried
  const cents = Math.max(0, Math.round(Number(amountCents) || 0));
  if (cents > 999999) return null;                                     // 6-digit field: $9,999.99 max
  const name = scanName(ownerName).padEnd(12, '0');
  const body = [
    String(lockbox.mgmt_code).padStart(4, '0').slice(-4),
    String(lockbox.association_code).padStart(6, '0').slice(-6),
    acct.padStart(16, '0'),
    name,
    String(cents).padStart(6, '0'),
  ].join(' ');
  return `${body} ${luhn(body.replace(/\D/g, ''))}`;
}

module.exports = { LOCKBOXES, lockboxFor, buildScanline, scanName, luhn, remittanceNumber, matchesAssociation, UNIT_DIGITS };
