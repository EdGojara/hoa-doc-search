// ============================================================================
// tests/test_owner_display_name.js  (2026-11-29)
// lib/contacts/owner_display_name.js: the one display-order formatter for
// owner names on statements, the coupon scanline and the NewFirst payor file.
// Synthetic names only (public repo).
// Run: node tests/test_owner_display_name.js
// ============================================================================
const { ownerDisplayName: f } = require('../lib/contacts/owner_display_name');

let failures = 0;
const eq = (input, want) => {
  const got = f(input);
  if (got === want) console.log(`  \x1b[32m✓\x1b[0m ${JSON.stringify(input)} -> ${JSON.stringify(got)}`);
  else { failures++; console.log(`  \x1b[31m✗ ${JSON.stringify(input)}\x1b[0m\n      want ${JSON.stringify(want)}, got ${JSON.stringify(got)}`); }
};

console.log('\nFlipped personal suffix: suffix goes after the surname');
eq('Q., III Testerson', 'Q. Testerson III');
eq('Dana, Jr. Sampleton', 'Dana Sampleton Jr.');
eq('C., Jr Fakename', 'C. Fakename Jr');
eq('Jr. , Robin Placeholder', 'Robin Placeholder Jr.');
eq('Jr., Avery Q. Examplar', 'Avery Q. Examplar Jr.');
eq('Sr., Lee Mockford', 'Lee Mockford Sr.');
eq('Kim, II Dummyton', 'Kim Dummyton II');
eq('Pat, IV Fictio', 'Pat Fictio IV');
eq('jr. , robin placeholder', 'robin placeholder jr.');

console.log('\nFlipped entity designator: natural order');
eq('LLC., Acme Widget Properties', 'Acme Widget Properties LLC');
eq('LLC, Sample Home Buyer', 'Sample Home Buyer LLC');
eq('Ltd, Example Maintenance Co.', 'Example Maintenance Co. Ltd');
eq('Inc., Fictional Holdings', 'Fictional Holdings Inc');
eq('L.P., Testco Residential', 'Testco Residential L.P.');
eq('LP, Testco Rentals 3', 'Testco Rentals 3 LP');
eq('Trust, Placeholder Family', 'Placeholder Family Trust');

console.log('\nAlready correct: unchanged');
[
  'Pat Testerson', 'Pat Testerson Jr.', 'Pat Testerson III', 'Q. Testerson III',
  'Acme Widgets LLC', 'Acme Widgets, LLC', 'Acme Widgets,LLC', 'Testco Residential, L.P.',
  'Sample Homes 7 LP, A Delaware Limited Partnership', 'Fictional Trust I, A Delaware Statutory Trust',
  'Robin Placeholder, Jr. & Dana Placeholder', 'Dana Sampleton & Lee Sampleton, Sr.',
  'Avery Lee Examplar, Jr. & Kim Doe', 'Kim Doe and husband, Lee Doe',
  'Pat Doe, Lee Roe', 'Lee, Kim, Doe', 'A. B., C. D., Roe', ', Sample Homes 4 Rent',
  'Pat Doe c/o Example Management Group, LLC', 'Testco LLC, Tx Limited Liability',
  'Jr Testerson', 'Junior Properties LLC', 'Coley Fakename', 'Inca Sampleton',
].forEach((n) => eq(n, n));

console.log('\nEmpty / null / whitespace');
eq(null, null);
eq(undefined, undefined);
eq('', '');
eq('   ', '');
eq('  Pat   Testerson  ', 'Pat Testerson');
eq('  Jr. ,   Robin   Placeholder ', 'Robin Placeholder Jr.');

console.log(failures ? `\n\x1b[31m${failures} failed\x1b[0m` : '\nall passed');
process.exit(failures ? 1 : 0);
