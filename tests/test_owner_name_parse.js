// ============================================================================
// tests/test_owner_name_parse.js  (2026-11-29)
// lib/contacts/owner_name_parse.js: the one parser that turns a Vantaca owner
// row (DeedName / FirstName / LastName / Spouse* / HomeownerName) into owner and
// co-owner names, and every importer that uses it.
// Synthetic names only (public repo).
// Run: node tests/test_owner_name_parse.js
// ============================================================================
const assert = require('assert');
const XLSX = require('xlsx');
const P = require('../lib/contacts/owner_name_parse');
const { ownerDisplayName } = require('../lib/contacts/owner_display_name');

let failures = 0;
const check = (label, fn) => {
  try { fn(); console.log(`  \x1b[32m✓\x1b[0m ${label}`); }
  catch (e) { failures++; console.log(`  \x1b[31m✗ ${label}\x1b[0m\n      ${e.message}`); }
};
const deed = (s) => P.parseDeedName(s);
// The columns Vantaca derives from a deed: split at the first comma and at "&".
const cols = (first, last, spouse_first = '', spouse_last = '', extra = {}) => ({ first, last, spouse_first, spouse_last, ...extra });

console.log('\nDeed names (DeedName read back)');
check('entity with an ampersand and spaces: one owner, natural order', () => {
  const p = deed('Widgets, LLC., AB & CD');
  assert.deepStrictEqual([p.kind, p.name, p.co_owners.length], ['organization', 'AB & CD Widgets LLC', 0]);
});
check('entity with an ampersand and no spaces keeps "A&B"', () => {
  assert.strictEqual(deed('Sample Homes, LLC, A&B').name, 'A&B Sample Homes LLC');
});
check('entity with a designator (no ampersand): LLC / Ltd / Inc / L.P. / Trust / Co.', () => {
  assert.strictEqual(deed('Testco Rentals, LLC., Example').name, 'Example Testco Rentals LLC');
  assert.strictEqual(deed('Maintenance Co., Ltd, Example').name, 'Example Maintenance Co. Ltd');
  assert.strictEqual(deed('Holdings, Inc., Fictional').name, 'Fictional Holdings Inc');
  assert.strictEqual(deed('Residential, L.P., Testco').name, 'Testco Residential L.P.');
  assert.strictEqual(deed('a Texas limited liability company, Example Ventures 2 LLC').name, 'Example Ventures 2 LLC a Texas limited liability company');
});
check('natural-order entity names are unchanged', () => {
  for (const n of ['Acme Widgets, LLC', 'Example Property Trust I, A Delaware Statutory Trust', 'Sample TJR LLC, Tx Limited Liability', 'Acme Widgets LLC', 'Example Bank & Trust'])
    assert.strictEqual(deed(n).name, n);
});
check('person with a suffix: "Last, First, Suffix" and "Last, Suffix, First" and "Last, First Suffix"', () => {
  const a = deed('Testerson, Q., III');
  assert.deepStrictEqual([a.kind, a.name, a.owner.first, a.owner.last, a.owner.suffix], ['person', 'Q. Testerson III', 'Q.', 'Testerson', 'III']);
  assert.strictEqual(deed('Placeholder, Jr. , Robin').name, 'Robin Placeholder Jr.');
  assert.strictEqual(deed('Sampleton, Dana Sr.').name, 'Dana Sampleton Sr.');
  assert.strictEqual(deed('Fictio, Pat, IV').name, 'Pat Fictio IV');
});
check('person co-owners with "&": owner + co-owner (name as given, surname inferred separately)', () => {
  const p = deed('Testerson, Q., III & K.');
  assert.strictEqual(p.owner.name, 'Q. Testerson III');
  assert.strictEqual(p.co_owners.length, 1);
  assert.deepStrictEqual([p.co_owners[0].name, p.co_owners[0].name_with_owner_surname, p.co_owners[0].surname_given], ['K.', 'K. Testerson', false]);
  assert.strictEqual(p.name, 'Q. Testerson III & K.');
  const q = deed('Doe, Pat & Lee Roe');
  assert.deepStrictEqual([q.owner.name, q.co_owners[0].name, q.co_owners[0].last, q.co_owners[0].surname_given], ['Pat Doe', 'Lee Roe', 'Roe', true]);
});
check('a given name "Co" is not an entity designator', () => {
  const p = deed('Sampleton, Co & Ha');
  assert.deepStrictEqual([p.kind, p.owner.name, p.co_owners[0].name_with_owner_surname], ['person', 'Co Sampleton', 'Ha Sampleton']);
});
check('plain "Last, First" and plain "First Last"', () => {
  assert.strictEqual(deed('Testerson, Pat').name, 'Pat Testerson');
  assert.strictEqual(deed('Pat Testerson').name, 'Pat Testerson');
  assert.strictEqual(deed('Roe, Pat Lee &').name, 'Pat Lee Roe');   // Vantaca's trailing "&" with nothing after it
});
check('unrecognised shapes return null (the caller keeps its fallback)', () => {
  for (const n of ['Doe, A. B., C. D.', 'Doe, Kim and husband, Lee Doe', 'Doe,', '', null]) assert.strictEqual(deed(n), null, String(n));
});

console.log('\nVantaca name columns (FirstName / LastName / Spouse*)');
check('entity split at its "&": the spouse column is part of the entity name, no co-owner', () => {
  const p = P.parseVantacaOwner(cols('LLC., AB', 'Widgets', 'CD'));
  assert.deepStrictEqual([p.kind, p.name, p.co_owners.length], ['organization', 'AB & CD Widgets LLC', 0]);
});
check('entity "A&B": DeedName that is the same name restores the no-space ampersand', () => {
  const p = P.parseVantacaOwner(cols('LLC, A', 'Sample Homes', 'B', '', { deed_name: 'Sample Homes, LLC, A&B' }));
  assert.deepStrictEqual([p.name, p.source], ['A&B Sample Homes LLC', 'deed_name']);
  assert.strictEqual(P.parseVantacaOwner(cols('LLC, A', 'Sample Homes', 'B')).name, 'A & B Sample Homes LLC');
});
check('person with a flipped suffix + co-owner', () => {
  const p = P.parseVantacaOwner(cols('Q., III', 'Testerson', 'K.'));
  assert.deepStrictEqual([p.kind, p.owner.name, p.owner.first, p.owner.last, p.co_owners[0].name, p.co_owners[0].name_with_owner_surname, p.name],
    ['person', 'Q. Testerson III', 'Q.', 'Testerson', 'K.', 'K. Testerson', 'Q. Testerson III & K.']);
  assert.strictEqual(P.parseVantacaOwner(cols('Jr. , Robin', 'Placeholder')).name, 'Robin Placeholder Jr.');
});
check('ordinary columns stay exactly Vantaca\'s "First Last & Spouse"', () => {
  assert.strictEqual(P.parseVantacaOwner(cols('Pat', 'Testerson', 'Lee')).name, 'Pat Testerson & Lee');
  assert.strictEqual(P.parseVantacaOwner(cols('Pat', 'Testerson', 'Lee', 'Roe')).co_owners[0].name, 'Lee Roe');
  assert.strictEqual(P.parseVantacaOwner(cols('Example Realty', '& Investments LLC')).name, 'Example Realty & Investments LLC');
});
check('a stale DeedName never overrides the current name columns', () => {
  assert.strictEqual(P.parseVantacaOwner(cols('Pat', 'Testerson', '', '', { deed_name: 'Previous, Owner &' })).name, 'Pat Testerson');
});
check('business name wins; no columns -> DeedName; nothing -> null', () => {
  assert.strictEqual(P.parseVantacaOwner({ business: 'Acme Widgets LLC', first: 'LLC., Acme', last: 'Widgets' }).name, 'Acme Widgets LLC');
  assert.strictEqual(P.parseVantacaOwner({ deed_name: 'Widgets, LLC., AB & CD' }).name, 'AB & CD Widgets LLC');
  assert.strictEqual(P.parseVantacaOwner({}), null);
});

console.log('\nRecord name (HomeownerName as given unless it is Vantaca\'s own composition)');
check('composition with a flipped shape is repaired', () => {
  assert.strictEqual(P.vantacaOwnerRecordName({ name: 'LLC., AB Widgets & CD ', ...cols('LLC., AB', 'Widgets', 'CD') }), 'AB & CD Widgets LLC');
  assert.strictEqual(P.vantacaOwnerRecordName({ name: 'Q., III Testerson & K. ', ...cols('Q., III', 'Testerson', 'K.') }), 'Q. Testerson III & K.');
});
check('an already-correct name does not change', () => {
  assert.strictEqual(P.vantacaOwnerRecordName({ name: 'Sam & Jo Sample', ...cols('Sam', 'Sample', 'Jo', 'Sample') }), 'Sam & Jo Sample');
  assert.strictEqual(P.vantacaOwnerRecordName({ name: 'Pat Testerson', ...cols('Pat', 'Testerson') }), 'Pat Testerson');
  assert.strictEqual(P.vantacaOwnerRecordName({ name: 'AB & CD Widgets LLC' }), 'AB & CD Widgets LLC');
  assert.strictEqual(P.vantacaOwnerRecordName({ name: 'Doe, A. B., C. D. & E.', ...cols('A. B., C. D.,', 'Doe', 'E.') }), 'Doe, A. B., C. D. & E.');
});
check('every repaired name is a fixed point of the display formatter (stored names never change again)', () => {
  for (const n of ['AB & CD Widgets LLC', 'A&B Sample Homes LLC', 'Q. Testerson III', 'Q. Testerson III & K.', 'Robin Placeholder Jr.', 'Example Maintenance Co. Ltd', 'Pat Testerson & Lee'])
    assert.strictEqual(ownerDisplayName(n), n);
});

console.log('\nImporters use the one parser');
const book = (rows, sheet = 'Sheet1') => { const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), sheet); return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }); };
const ROWS = [
  { Account: '9101', HomeownerName: 'LLC., AB Widgets & CD ', FirstName: 'LLC., AB', LastName: 'Widgets', SpouseFirstName: 'CD', SpouseLastName: '', BusinessName: '', DeedName: 'Widgets, LLC., AB & CD', MailingNameOverride: '', MailStreetNo: '1', MailAddress1: 'Example Lane', MailCity: 'Exampleton', MailState: 'TX', MailZip: '77000' },
  { Account: '9102', HomeownerName: 'LLC, A Sample Homes & B ', FirstName: 'LLC, A', LastName: 'Sample Homes', SpouseFirstName: 'B', SpouseLastName: '', BusinessName: '', DeedName: 'Sample Homes, LLC, A&B', MailingNameOverride: '', MailStreetNo: '2', MailAddress1: 'Example Lane', MailCity: 'Exampleton', MailState: 'TX', MailZip: '77000' },
  { Account: '9103', HomeownerName: 'Q., III Testerson & K. ', FirstName: 'Q., III', LastName: 'Testerson', SpouseFirstName: 'K.', SpouseLastName: '', BusinessName: '', DeedName: 'Testerson, Q., III & K.', MailingNameOverride: '', MailStreetNo: '3', MailAddress1: 'Example Lane', MailCity: 'Exampleton', MailState: 'TX', MailZip: '77000' },
  { Account: '9104', HomeownerName: 'Sam & Jo Sample', FirstName: 'Sam', LastName: 'Sample', SpouseFirstName: 'Jo', SpouseLastName: 'Sample', BusinessName: '', DeedName: 'Sample, Sam & Jo', MailingNameOverride: '', MailStreetNo: '4', MailAddress1: 'Example Lane', MailCity: 'Exampleton', MailState: 'TX', MailZip: '77000' },
  { Account: '9105', HomeownerName: 'Pat Testerson', FirstName: 'Pat', LastName: 'Testerson', SpouseFirstName: '', SpouseLastName: '', BusinessName: '', DeedName: 'Testerson, Pat', MailingNameOverride: '', MailStreetNo: '5', MailAddress1: 'Example Lane', MailCity: 'Exampleton', MailState: 'TX', MailZip: '77000' },
];
const WANT = { 9101: 'AB & CD Widgets LLC', 9102: 'A&B Sample Homes LLC', 9103: 'Q. Testerson III & K.', 9104: 'Sam & Jo Sample', 9105: 'Pat Testerson' };

check('lib/contacts/vantaca_import.js parseVantacaExport: owner_name', () => {
  const { parseVantacaExport } = require('../lib/contacts/vantaca_import');
  const { rows } = parseVantacaExport(book(ROWS), 'All Addresses Export.xlsx');
  for (const r of rows) assert.strictEqual(r.owner_name, WANT[r.account_id], r.account_id);
  assert.strictEqual(rows.length, 5);
});
check('lib/contacts/vantaca_import.js: a DeedName-only export is read back, not stored as "Last, First"', () => {
  const { parseVantacaExport } = require('../lib/contacts/vantaca_import');
  const { rows } = parseVantacaExport(book([{ Account: '9201', DeedName: 'Testerson, Pat & Lee', 'Property Address': '9 Example Lane' }, { Account: '9202', DeedName: 'Widgets, LLC., AB & CD', 'Property Address': '10 Example Lane' }]), 'deeds.xlsx');
  assert.deepStrictEqual(rows.map((r) => r.owner_name), ['Pat Testerson & Lee', 'AB & CD Widgets LLC']);
});
check('lib/contacts/mailing_delta.js parseVantacaMailingExport (shape B): owner_name, no doubled spouse', () => {
  const { parseVantacaMailingExport } = require('../lib/contacts/mailing_delta');
  const m = parseVantacaMailingExport(book(ROWS.map((r) => ({ ...r, StreetNo: r.MailStreetNo, Address1: r.MailAddress1, City: r.MailCity }))));
  for (const [acct, want] of Object.entries(WANT)) assert.strictEqual(m.get(acct).owner_name, want, acct);
});
check('lib/onboarding/community/resolve.js: entity is one organization party (no "spouse"); a person keeps the co-owner as given', () => {
  const R = require('../lib/onboarding/community/vantaca_roster');
  const { buildCommunityGraph } = require('../lib/onboarding/community/resolve');
  const roster = ROWS.map((r, i) => ({ 'Assoc Code': 'EX', 'Homeowner ID': `H${i + 1}`, MailAddress2: '', 'Unit No': '', GeneralPreference: 'Paper', BillingPreference: 'Paper', ...r }));
  const G = buildCommunityGraph(R.combine([R.readWorkbook(XLSX, book(roster), 'All Addresses (Current Resident) Export.xlsx')]), { observed_as_of: '2026-10-01' });
  const party = (k) => G.parties.find((p) => p.key === k);
  assert.deepStrictEqual([party('party:hid:H1').name, party('party:hid:H1').kind, party('party:hid:H1').first], ['AB & CD Widgets LLC', 'organization_by_name_pattern', null]);
  assert.ok(!party('party:hid:H1#spouse') && !party('party:hid:H2#spouse'), 'no co-owner made from an entity name fragment');
  assert.strictEqual(party('party:hid:H2').name, 'A&B Sample Homes LLC');
  assert.deepStrictEqual([party('party:hid:H3').name, party('party:hid:H3').first, party('party:hid:H3').last], ['Q. Testerson III & K.', 'Q.', 'Testerson']);
  assert.deepStrictEqual([party('party:hid:H3#spouse').name, party('party:hid:H3#spouse').surname_given], ['K.', false]);   // R3: surname never copied
  assert.deepStrictEqual([party('party:hid:H4').name, party('party:hid:H4#spouse').name], ['Sam & Jo Sample', 'Jo Sample']);
  assert.strictEqual(party('party:hid:H5').name, 'Pat Testerson');
});
check('scripts/import_canyon_gate.js reads the owner through the shared parser (no parallel name logic)', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '../scripts/import_canyon_gate.js'), 'utf8');
  assert.ok(/require\('\.\.\/lib\/contacts\/owner_name_parse'\)/.test(src) && /parseVantacaOwner\(/.test(src));
});

console.log(failures ? `\n\x1b[31m${failures} failed\x1b[0m` : '\nall passed');
process.exit(failures ? 1 : 0);
