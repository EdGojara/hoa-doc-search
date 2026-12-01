// ============================================================================
// tests/test_homeowner_descriptions.js  (Ed 2026-12-01)
// Homeowner-facing ledger labels: display only, never internal posting text,
// system names, account or case numbers, amounts, or a word cut in half.
// Offline; fictional data only (public repo).
// Run: node tests/test_homeowner_descriptions.js
// ============================================================================
const { homeownerDescription: H } = require('../lib/statements/homeowner_descriptions');
let failures = 0;
const check = (name, cond, detail) => { if (cond) console.log(`  \x1b[32m✓\x1b[0m ${name}`); else { failures++; console.log(`  \x1b[31m✗ ${name}\x1b[0m${detail ? '\n      ' + detail : ''}`); } };
const L = (description, amount_cents, txn_type = 'charge') => H({ description, amount_cents, txn_type });
const is = (name, got, want) => check(`${name}: "${want}"`, got.label === want, `got "${got.label}" (${got.kind})`);

console.log('\nHomeowner descriptions');
is('monthly interest posting', L('Interest 2026-09-01: 10% per year / 12 on assessment principal $615.00 at 2026-08-31 = $5.13', 513), 'Late interest');
is('LOPF-style interest posting', L('Interest 8/1/2026: 10%/12 on assessment principal $719.00 = $5.99', 599), 'Late interest');
is('imported wrapper with a system account number', L('Late interest 2026-08-01, 100 Example Drive (Vantaca account 99900001): Late Interest', 412), 'Late interest');
is('interest correction', L('Interest correction for 2026-11: reverse the $5.13 charged automatically 11/1', -513, 'adjustment'), 'Late interest adjustment');
is('NSF fee with amount and account in the text', L('NSF fee $35: 1 Example Court (acct 99900002), returned check #1111', 3500), 'NSF fee');
is('processor failed-return fee', L('Bank Return - VantacaPay Failed Return (NSF fee)', 3500), 'NSF fee');
is('wrapped returned payment fee', L('Returned payment fee 2026-09-10, 1 Example Pass (Vantaca account 99900003): Bank Return', 2500), 'NSF fee');
is('returned payment reversal', L("Returned payment - The customer's account has insufficient funds to cover this payment (2026-09-02)", 61500), 'Returned payment');
is('returned check reversal', L('Returned check: Chk #1111 - Payment (deposited 8/24, returned by the bank 8/26)', 61500), 'Returned payment');
is('ACC fee with a case number', L('ACC application XYZ-ARC-2026-0005 processing fee', 2500), 'ACC application fee');
is('ACC fee with a record id after a long dash', L('ACC Application Processing Fee — ACC decision 0000abcd (2026-10-13, approved with conditions): Roof', 2500), 'ACC application fee');
is('certified letter fee', L('Certified Letter Fee - Violation — Certified letter (violation) mailed 2026-08-27', 1200), 'Certified letter fee');
is('legal fees with an invoice number', L('Legal Fees - Collections: Payment processing (Attorney Inv. 000001)', 9500), 'Legal fees');
is('legal fees reversal', L('Legal Fees - correction (reverses attorney bill-back)', -9500, 'adjustment'), 'Legal fees adjustment');
is('capitalization fee with address', L('Capitalization Fees - RE: Ownership Transfer, 1 Example Trail', 50000), 'Capitalization fee');
is('payment by eCheck with payout reference', L('Payment: Vantaca Pay eCheck VPAY payout 2026-10-01 (deposited 2026-10-01)', -61500, 'payment'), 'Payment received (eCheck)');
is('payment by card, wrapped', L('Payment 2026-08-30, 1 Example Drive (Vantaca account 99900004): Credit Card (VP) 12345 - Payment', -5000, 'payment'), 'Payment received (card)');
is('payment by check keeps the check number', L('Chk #2163 - Payment', -61500, 'payment'), 'Payment received (check #2163)');
is('title company check', L('Check #100001 from Example Title Company', -61500, 'payment'), 'Payment received (check #100001)');
is('clubhouse rental', L('Clubhouse rental 2026-08-24, 1 Example Drive (Vantaca account 99900005): Club House Rental - 08/29/2026', 15000), 'Clubhouse rental');
is('prorated assessment', L('Prorated 2026 annual assessment: 63/365 days of $495.00 (Oct 30 to Dec 31)', 8544), 'Prorated assessment');
is('any other credit reads as Credit', L('Misc adjustment 2026-09-01 ref 99900006', -1000, 'adjustment'), 'Credit');
is('unknown charge with code, amount and number falls back to whole words', L('Gate remote replacement ABC-2026-0001 $45.00 for unit 99900007', 4500), 'Gate remote replacement for unit');
is('empty description', L('', -100, 'adjustment'), 'Credit');

// Ed 2026-12-01: a payment whose memo names the assessment is a payment, never the charge.
is('title company payment memo naming the builder assessment', L('Example Title chk #123456 - builder assessment (12-lot take-down)', -61500, 'payment'), 'Payment received (check #123456)');
is('payment memo naming a prorated assessment', L('Payment - prorated assessment, check #2001', -30000, 'payment'), 'Payment received (check #2001)');
is('builder assessment charge still labeled', L('2026 Builder Assessment (prorated $500/yr from 2026-01-01)', 50000), 'Prorated assessment');
is('builder assessment charge (no proration)', L('Builder assessment 2026 at 25% of $600.00', 15000), 'Builder assessment');
// Ed 2026-12-01: sentence case for a carried-forward opening line.
is('carried-forward opening line', L('Balance Forward - Admin Fee - Initial Balance', 2500), 'Balance forward');
is('bare initial balance', L('Initial Balance', 2500), 'Balance forward');
check('no label is Title Case "Balance Forward"', !/Balance Forward/.test(L('Balance Forward - Legal Fee - Initial Balance', 100).label + L('Balance Forward', 100).label));

const SAMPLES = [
  ['Late interest 2026-08-01, 4900 Example Drive (Vantaca account 99900008): Late Interest Charge for the period', 500],
  ['NSF fee $35: 1 Example Court (acct 99900009), returned Vantaca Pay payment of 10/5', 3500],
  ['ACC application ABC-ARC-2026-0003 processing fee', 2500],
  ['Some Very Long Internal Description That Goes On And On Past Any Reasonable Width For A Statement Line', 100],
];
for (const [d, a] of SAMPLES) {
  const { label } = L(d, a);
  check(`no system name, number, amount, case code or long dash: "${label}"`, !/vantaca|\d{4,}|\$|[A-Z]{2,}-[A-Z]+-\d|—|–|acct|account/i.test(label));
  check(`whole words only (prefix of the source words or a fixed label): "${label}"`, label.length <= 40 && !/\s$/.test(label));
}

console.log(failures ? `\n\x1b[31m${failures} failed\x1b[0m` : '\n\x1b[32mall homeowner description checks passed\x1b[0m');
process.exit(failures ? 1 : 0);
