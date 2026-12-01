// ============================================================================
// lib/statements/homeowner_descriptions.js  (Ed 2026-12-01)
// ----------------------------------------------------------------------------
// HOMEOWNER-FACING TRANSACTION LABELS. One mapper for every surface a homeowner
// reads (the printed statement, the portal's account activity), so a ledger
// line reads the same everywhere.
//
// DISPLAY ONLY. The ledger row, its GL lines and the description stored in the
// database never change; this turns the stored text into a short, plain label
// at render time.
//
// A label never carries:
//   * internal posting text ("10% per year / 12 on assessment principal ...",
//     "(settled ...)", "VPAY payout ...", "RE: Ownership Transfer ...");
//   * a system name ("Vantaca account ...") or any account number;
//   * a case or record number (CAN-ARC-2026-0005, attorney invoice numbers);
//   * a dollar amount (the amount is already in its own column);
//   * a word cut off in the middle (labels are whole phrases, never sliced).
// A check number the homeowner wrote is kept ("Payment received (check #1042)")
// because it helps them match their own records.
//
// homeownerDescription({ description, txn_type, amount_cents })
//   -> { label, kind }   kind is the category (for counts and tests); 'other'
//                        means no rule matched and the safe fallback was used.
// ============================================================================

// Vantaca's imported lines wrap the real text: "Late interest 2026-08-01,
// 100 Example Drive (Vantaca account 99900001): Late Interest". Keep the part
// after the wrapper.
function unwrap(text) {
  const m = /\((?:vantaca )?(?:account|acct)\.?\s*#?\s*\d+\)\s*:\s*([\s\S]*)$/i.exec(text);
  return m && m[1].trim() ? m[1].trim() : text;
}

function paymentMethod(d) {
  if (/\bcard\b/i.test(d)) return 'card';
  if (/e-?check|\bach\b|\(VP\)/i.test(d)) return 'eCheck';
  const chk = /(?:\bchk|\bcheck)\s*#?\s*(\d{1,6})(?!\d)(?![-\d])/i.exec(d);
  if (chk) return `check #${chk[1]}`;
  if (/\b(?:chk|check|lockbox)\b/i.test(d)) return 'check';
  return null;
}

// Ordered rules: the first match wins. Each test sees the whole stored text.
const RULES = [
  { kind: 'interest_adjustment', test: (d) => /\binterest correction\b|\binterest (?:reversal|adjustment|waive)/i.test(d), label: () => 'Late interest adjustment' },
  { kind: 'interest', test: (d) => /\binterest\b/i.test(d) && !/\binterest(?:ed)? party\b/i.test(d), label: () => 'Late interest' },
  // The fee charged for a returned payment, never the reversal of the payment itself.
  { kind: 'nsf_fee', test: (d, t) => t.amount_cents > 0 && (/\bnsf fee\b|\(nsf fee\)|\breturned (?:payment|check|item) fee\b|\bfailed return\b/i.test(d) || (/\bfee\b/i.test(d) && /\bnsf\b|insufficient funds/i.test(d))), label: () => 'NSF fee' },
  { kind: 'returned_payment', test: (d) => /\breturned (?:payment|check|item|deposit item)\b|\bbank return\b|\bpayment returned\b|\bchargeback\b|\bnsf\b|insufficient funds/i.test(d), label: () => 'Returned payment' },
  { kind: 'acc_fee', test: (d) => /\b(?:acc|arc)\b.*\b(?:application|processing|review)\b|\b(?:architectural|modification) (?:application|review)\b/i.test(d), label: () => 'ACC application fee' },
  { kind: 'certified_letter_fee', test: (d) => /\bcertified letter\b/i.test(d), label: () => 'Certified letter fee' },
  { kind: 'legal_fees', test: (d) => /\blegal fees?\b|\battorney\b|\bcollection costs?\b/i.test(d), label: (d, t) => (t.amount_cents < 0 ? 'Legal fees adjustment' : 'Legal fees') },
  { kind: 'capitalization_fee', test: (d) => /\bcapitali[sz]ation\b|\bworking capital\b/i.test(d), label: () => 'Capitalization fee' },
  { kind: 'transfer_fee', test: (d) => /\btransfer fee\b|\bresale\b|\bresale certificate\b/i.test(d), label: () => 'Transfer fee' },
  { kind: 'adopt_a_school', test: (d) => /\badopt[- ]a[- ]school\b/i.test(d), label: () => 'Adopt A School Fund' },
  { kind: 'pool_card', test: (d) => /\bpool card\b|\baccess card\b|\bkey ?fob\b/i.test(d), label: (d) => (/\bpool card\b/i.test(d) ? 'Pool card' : 'Access card') },
  { kind: 'payment_plan_fee', test: (d) => /\bpayment plan (?:administrative |admin |setup )?fee\b/i.test(d), label: () => 'Payment plan fee' },
  { kind: 'clubhouse_rental', test: (d) => /\bclub ?house rental\b|\bamenity rental\b|\bpavilion rental\b/i.test(d), label: () => 'Clubhouse rental' },
  { kind: 'builder_adjustment', test: (d) => /\bbuilder[- ]rate\b/i.test(d), label: () => 'Builder assessment adjustment' },
  { kind: 'fine', test: (d) => /\bfine\b|\bviolation fee\b/i.test(d), label: () => 'Violation fine' },
  { kind: 'waiver', test: (d, t) => t.amount_cents < 0 && /\bwaive[sd]?\b|\bwaiver\b|\bforgive/i.test(d), label: () => 'Fee waiver' },
  // Charges only (Ed 2026-12-01): a builder's or title company's PAYMENT whose
  // memo names the assessment ("... chk #1234 - builder assessment ...") is a
  // payment received, never labeled as the charge it pays.
  { kind: 'prorated_assessment', test: (d, t) => t.amount_cents > 0 && /\bprorat/i.test(d) && /\bassessment\b/i.test(d), label: () => 'Prorated assessment' },
  { kind: 'builder_assessment', test: (d, t) => t.amount_cents > 0 && /\bbuilder assessment\b/i.test(d), label: () => 'Builder assessment' },
  { kind: 'assessment', test: (d, t) => t.amount_cents > 0 && /\bassessment\b|\bdues\b/i.test(d), label: () => 'Assessment' },
  // A carried-forward opening line no rule above names ("Balance Forward -
  // Admin Fee - Initial Balance"): sentence case, like every other label.
  { kind: 'balance_forward', test: (d, t) => t.amount_cents > 0 && /^\s*(?:balance forward|initial balance)\b/i.test(d), label: () => 'Balance forward' },
  {
    kind: 'payment',
    test: (d, t) => t.amount_cents < 0 && (t.txn_type === 'payment' || /^\s*(?:payment|chk|check|lockbox|credit card|e-?check)\b/i.test(d)),
    label: (d) => { const how = paymentMethod(d); return how ? `Payment received (${how})` : 'Payment received'; },
  },
  { kind: 'credit', test: (d, t) => t.amount_cents < 0, label: () => 'Credit' },
];

function homeownerDescription(t = {}) {
  const raw = String((t && t.description) || '').replace(/\s+/g, ' ').trim();
  const row = { txn_type: t && t.txn_type, amount_cents: Number(t && t.amount_cents) || 0 };
  // Categorize on the whole stored text (an imported wrapper's own heading,
  // "Returned payment fee 2026-09-10, ...", carries meaning); read a payment's
  // method from the inner text only.
  const d = unwrap(raw);
  for (const r of RULES) if (r.test(raw, row)) return { label: r.label(d, row), kind: r.kind };
  return { label: fallbackLabel(d, row), kind: 'other' };
}

// No rule matched: keep the charge name only. Drop everything after the first
// separator that starts internal detail, then any number, amount or code, and
// stop at a whole word. Nothing left: a neutral word.
function fallbackLabel(d, row) {
  let s = String(d || '')
    .split(/\s+[-–—]\s+|\s*:\s+|\s*\(|\s*;\s*|\s+RE\b/i)[0]
    .replace(/\$\s?[\d,]+(?:\.\d+)?/g, ' ')
    .replace(/\b[A-Z]{2,}-[A-Z0-9-]*\d[A-Z0-9-]*\b/g, ' ')
    .replace(/#?\s?\d[\d/.,-]*/g, ' ')
    .replace(/\bvantaca(?:\s?pay)?\b/ig, ' ')
    .replace(/[^A-Za-z&' ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (s.length > 40) {
    const words = s.split(' '); let out = '';
    for (const w of words) { if ((out + ' ' + w).trim().length > 40) break; out = (out + ' ' + w).trim(); }
    s = out;
  }
  if (!s || s.length < 3) return row.amount_cents < 0 ? 'Credit' : 'Charge';
  return s.charAt(0).toUpperCase() + s.slice(1);
}

module.exports = { homeownerDescription, unwrap, paymentMethod, RULES };
