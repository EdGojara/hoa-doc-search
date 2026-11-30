// ============================================================================
// tests/test_newfirst_payor_file.js  (Ed 2026-11-29)
// NewFirst iRemit payor/stop file (lib/banking/newfirst_payor_file.js) and the
// one remittance number shared with the coupon scanline. Synthetic data only:
// the bank's spec and sample stay out of this public repo; these vectors are
// fictional and lock the behavior.
// Run: node tests/test_newfirst_payor_file.js
// ============================================================================
const P = require('../lib/banking/newfirst_payor_file');
const { buildScanline, remittanceNumber, LOCKBOXES, lockboxFor } = require('../lib/payments/lockbox');
const { holdFromState } = require('../lib/payments/legal_hold');

let failures = 0;
const check = (name, cond, detail) => { if (cond) console.log(`  \x1b[32m✓\x1b[0m ${name}`); else { failures++; console.log(`  \x1b[31m✗ ${name}\x1b[0m${detail ? '\n      ' + detail : ''}`); } };

console.log('\nRecord layout (17 comma-delimited fields)');
const line = P.payorLine({ remittance: '10199991', name: 'Pat Testerson', association_id: '101' });
check('blank, "remit", "name", blank, STOP slot, U1-U5, "assoc", U7-U10, invoice, checkinfo', line === ',"10199991","Pat Testerson",,,,,,,,"101",,,,,,', line);
check('17 fields', line.split(',').length === 17);
check('STOP in field 5 when stopped', P.payorLine({ remittance: '10199991', name: 'A B', association_id: '101', stop: true }).split(',')[4] === 'STOP');
check('association ID keeps its leading zero', P.payorLine({ remittance: '2019991', name: 'A B', association_id: '020' }).split(',')[10] === '"020"');
check('user fields 1-5 -> fields 6-10, 7-10 -> fields 12-15', (() => { const f = P.payorLine({ remittance: '1', name: 'A', association_id: '101', user: { 1: 'u1', 5: 'u5', 7: 'u7', 10: 'u10' } }).split(','); return f[5] === '"u1"' && f[9] === '"u5"' && f[11] === '"u7"' && f[14] === '"u10"'; })());
let threw = false; try { P.payorLine({ remittance: '1', name: 'A', association_id: '101', user: { 6: 'x' } }); } catch (_) { threw = true; }
check('user field 6 is the association ID: refused as a user field', threw);

console.log('\nNames: ASCII, no embedded quotes, comma-safe');
check('accents folded', P.asciiText('José Peña') === 'Jose Pena');
check('typographic and straight double quotes removed', P.asciiText('Robert “Bob” "Rob" Doe') === 'Robert Bob Rob Doe');
check('comma inside the quoted name survives a read-back', P.parsePayorFile(P.payorLine({ remittance: '10199991', name: 'Doe, Jane & John', association_id: '101' }) + '\r\n').records[0].name === 'Doe, Jane & John');
check('whitespace collapsed, control chars dropped', P.asciiText('  A\t\u0007 B  ') === 'A B');

console.log('\nWhole file');
const rows = [
  { remittance: '10199991', name: 'Pat Testerson', association_id: '101' },
  { remittance: '10199992', name: 'Chris Example', association_id: '101' },
];
const f = P.buildPayorFile(rows);
check('builds', f.ok && f.count === 2, JSON.stringify(f.problems));
check('CRLF after every record, including the last', f.text === rows.map((r) => P.payorLine(r)).join('\r\n') + '\r\n');
check('no header row', !/Remit/i.test(f.text));
check('pure ASCII', /^[\x0D\x0A\x20-\x7E]*$/.test(f.text));
check('reads back to the same records', JSON.stringify(P.parsePayorFile(f.text).records.map((r) => [r.remittance, r.name, r.association_id, r.stop])) === JSON.stringify(rows.map((r) => [r.remittance, r.name, r.association_id, false])));
check('LF-only file also reads', P.parsePayorFile(f.text.replace(/\r\n/g, '\n')).records.length === 2);
check('typographic quotes are read (never written)', P.parsePayorFile(',\u201D10199991\u201D,"Pat Testerson",,,,,,,,101,,,,,,\r\n').records[0].remittance === '10199991');
check('wrong field count is reported, not guessed', P.parsePayorFile('a,b,c\r\n').problems.length === 1);

console.log('\nRefusals (a wrong payor row misroutes or rejects real payments)');
const skip = (r, re) => { const x = P.buildPayorFile([r, { remittance: '10199991', name: 'Pat Testerson', association_id: '101' }]); return x.ok && x.count === 1 && x.excluded.length === 1 && re.test(x.excluded[0].problem) && !x.text.includes(String(r.remittance || 'zz')); };
check('empty remittance number: row excluded and reported, never written blank', skip({ remittance: '', name: 'A', association_id: '101' }, /remittance number/));
check('null remittance number: excluded', skip({ remittance: null, name: 'A', association_id: '101' }, /remittance number/));
check('all zeros: excluded', skip({ remittance: '00000000', name: 'A', association_id: '101' }, /remittance number/));
check('number not beginning with the association ID: excluded and reported', skip({ remittance: '10299991', name: 'A', association_id: '101' }, /does not begin with the association ID 101/));
check('association 020: the 7-digit Vantaca form is refused (NewFirst 2026-11-30)', skip({ remittance: '2019991', name: 'A', association_id: '020' }, /does not begin with the association ID 020/));
const z = P.buildPayorFile([{ remittance: '02019991', name: 'Chris Example', association_id: '020' }]);
check('association 020: "02019991" is filed with its leading zero', z.ok && z.count === 1 && z.text.startsWith(',"02019991",'), z.text);
const zdup = P.buildPayorFile([{ remittance: '10599991', name: 'A', association_id: 'PENDING' }, { remittance: '010599991', name: 'B', association_id: 'PENDING' }], { pendingAssociation: true });
check('two numbers that scan alike are a duplicate', !zdup.ok && /duplicate/.test(zdup.problems[0].problem));
check('dashes / letters: excluded', skip({ remittance: '436-0101', name: 'A', association_id: '101' }, /remittance number/));
check('more than 16 digits: excluded', skip({ remittance: '12345678901234567', name: 'A', association_id: '101' }, /remittance number/));
check('no name: excluded', skip({ remittance: '10199999', name: '  ', association_id: '101' }, /name/));
const badAssoc = P.buildPayorFile([{ remittance: '1', name: 'A', association_id: '20' }]);
check('association ID not 3 digits refuses the WHOLE file', !badAssoc.ok && badAssoc.text === null && /association ID/.test(badAssoc.problems[0].problem));
const dup = P.buildPayorFile([rows[0], { ...rows[0], name: 'Other' }]);
check('duplicate number in one association refuses the WHOLE file', !dup.ok && dup.count === 0 && /duplicate/.test(dup.problems[0].problem));
check('same number in two associations is allowed', P.buildPayorFile([rows[0], { ...rows[0], association_id: '102' }]).ok);
check('stop file refuses a row without STOP', !P.buildPayorFile([rows[0]], { requireStop: true }).ok);
check('empty input builds an empty file (caller reports 0 rows)', P.buildPayorFile([]).ok && P.buildPayorFile([]).text === '');

console.log('\nStops follow the legal-hold rule (one policy for online payment and the lockbox)');
check('at_legal -> stop', !!holdFromState({ state: 'at_legal' }));
check('in_bankruptcy -> stop', !!holdFromState({ state: 'in_bankruptcy' }));
check('payment plan run by management -> no stop', !holdFromState({ state: 'on_payment_plan' }));
check('payment plan administered by counsel -> stop', !!holdFromState({ state: 'on_payment_plan', attorney_firm: 'Example Law PC' }));
check('current -> no stop', !holdFromState({ state: 'current' }));

console.log('\nOne remittance number for coupon, scanline and payor file');
check('Vantaca account first', remittanceNumber({ vantaca_account_id: '10199991', trusted_account_number: '1008123456' }) === '10199991');
check('TrustEd number when no Vantaca account', remittanceNumber({ vantaca_account_id: null, trusted_account_number: '1006123456' }) === '1006123456');
check('nothing -> empty (refused downstream, never invented)', remittanceNumber({}) === '' && remittanceNumber(null) === '');
const WV = { mgmt_code: '0000', association_code: '101' };
const sl = buildScanline(WV, { accountNumber: '10199991', ownerName: 'Pat Testerson', amountCents: 61500 });
check('scanline keys = payor keys', JSON.stringify(P.scanlineKeys(sl)) === JSON.stringify({ association_id: '101', assoc6: '000101', account16: '0000000010199991', remittance: '10199991' }), JSON.stringify(P.scanlineKeys(sl)));
const LP = { mgmt_code: '0000', association_code: '020' };
const sl2 = buildScanline(LP, { accountNumber: '2019991', ownerName: 'Chris Example', amountCents: 71900 });
check('association 020 survives the scanline round trip', P.scanlineKeys(sl2).association_id === '020' && P.scanlineKeys(sl2).assoc6 === '000020', sl2);
console.log('\nLeading zero restored from the association ID (NewFirst 2026-11-30)');
const LPF = LOCKBOXES['Lakes of Pine Forest'];
check('020 + 7-digit Vantaca account -> 8 digits with the leading zero', remittanceNumber({ vantaca_account_id: '2019991' }, LPF) === '02019991');
check('already 8 digits: unchanged (Waterview 101)', remittanceNumber({ vantaca_account_id: '10199991' }, LOCKBOXES['Waterview Estates']) === '10199991');
check('Still Creek 102 and Canyon Gate 105: unchanged', remittanceNumber({ vantaca_account_id: '10299991' }, LOCKBOXES['Still Creek Ranch']) === '10299991' && remittanceNumber({ vantaca_account_id: '10599991' }, LOCKBOXES['Canyon Gate at Cinco Ranch']) === '10599991');
check('a short number that would not begin with the ID is left alone (refused downstream)', remittanceNumber({ vantaca_account_id: '3019991' }, LPF) === '3019991');
check('no lockbox: the stored number as is', remittanceNumber({ vantaca_account_id: '2019991' }) === '2019991');
check('TrustEd number is never padded', remittanceNumber({ trusted_account_number: '1006123456' }, LPF) === '1006123456');
const slz = buildScanline(LP, { accountNumber: '02019991', ownerName: 'Chris Example', amountCents: 71900 });
check('scanline for "02019991" is the same line as before (16-digit field, same check digit)', slz === sl2 && slz === '0000 000020 0000000002019991 EXAMPLE00000 071900 ' + slz.slice(-1), slz);
const zrecs = P.parsePayorFile(z.text).records;
check('cross-check: 020 coupon printed "02019991" matches the payor row', P.crossCheck([{ account_number: '02019991', scanline: slz }], zrecs).ok);
const OLD_ROW = ',"2019991","Chris Example",,,,,,,,"020",,,,,,\r\n';
const old = P.crossCheck([{ account_number: '2019991', scanline: slz }], P.parsePayorFile(OLD_ROW).records);
check('cross-check: the old 7-digit coupon and payor row fail (the defect NewFirst found)', !old.ok && old.problems.some((p) => /does not begin with association ID 020/.test(p.problem)), JSON.stringify(old.problems));
check('cross-check: printed "02019991" against a payor row "2019991" fails', !P.crossCheck([{ account_number: '02019991', scanline: slz }], P.parsePayorFile(OLD_ROW).records).ok);
check('malformed scanline -> null', P.scanlineKeys('nope') === null && P.scanlineKeys(null) === null);

console.log('\nCross-check: every coupon resolves to exactly one payor row');
const recs = P.parsePayorFile(f.text).records;
check('all match', P.crossCheck([{ account_number: '10199991', scanline: sl }], recs).ok);
check('coupon number not in payor file', !P.crossCheck([{ account_number: '10199993', scanline: buildScanline(WV, { accountNumber: '10199993', ownerName: 'X Y', amountCents: 1 }) }], recs).ok);
check('printed account differs from scanline', /differs/.test(P.crossCheck([{ account_number: '10199992', scanline: sl }], recs).problems[0].problem));
check('wrong association on the scanline', !P.crossCheck([{ account_number: '10199991', scanline: buildScanline({ mgmt_code: '0000', association_code: '102' }, { accountNumber: '10199991', ownerName: 'Pat Testerson', amountCents: 1 }) }], recs).ok);
check('missing scanline is a problem, not a pass', !P.crossCheck([{ account_number: '10199991', scanline: '' }], recs).ok);

console.log('\nRerun after changes: diff since the last file the bank received');
const next = P.parsePayorFile(P.buildPayorFile([{ ...rows[0], name: 'New Owner' }, { remittance: '10199995', name: 'New Lot', association_id: '101' }, { ...rows[1], stop: true }].map((r) => r)).text).records;
const d = P.diffPayor(recs, next);
check('renamed on sale', d.renamed.length === 1 && d.renamed[0].to.name === 'New Owner');
check('added lot', d.added.length === 1 && d.added[0].remittance === '10199995');
check('stop added', d.stopAdded.length === 1 && d.stopAdded[0].remittance === '10199992');
check('nothing removed', d.removed.length === 0);
check('removed and stop lifted', (() => { const back = P.diffPayor(next, recs); return back.removed.length === 1 && back.stopLifted.length === 1; })());

console.log('\nAssociation IDs (bank IDs, not Vantaca account prefixes)');
check('Lakes of Pine Forest = 020 (bank files and Research screen), not 201', LOCKBOXES['Lakes of Pine Forest'].association_code === '020');
check('Waterview = 101, Still Creek = 102', LOCKBOXES['Waterview Estates'].association_code === '101' && LOCKBOXES['Still Creek Ranch'].association_code === '102');
check('Canyon Gate = 105 (bank asked for and recorded the ID 2026-04-28)', LOCKBOXES['Canyon Gate at Cinco Ranch'].association_code === '105' && !!lockboxFor('Canyon Gate at Cinco Ranch'));

console.log('\nAssociation ID pending (prepared before the bank gives the ID)');
const pend = P.buildPayorFile([{ remittance: '10599991', name: 'Pat Testerson', association_id: P.PENDING_ASSOCIATION_ID }, { remittance: '10599992', name: 'Chris Example', association_id: 'PENDING', stop: true }], { pendingAssociation: true });
check('builds with field 11 = "PENDING"', pend.ok && pend.text.split('\r\n')[0].split(',')[10] === '"PENDING"', JSON.stringify(pend.problems));
check('pending file reads back', P.parsePayorFile(pend.text).records.every((r) => r.association_id === 'PENDING'));
check('a real ID inside a pending file is refused', !P.buildPayorFile([{ remittance: '1', name: 'A', association_id: '105' }], { pendingAssociation: true }).ok);
check('PENDING outside a pending file is refused (never a silent placeholder)', !P.buildPayorFile([{ remittance: '1', name: 'A', association_id: 'PENDING' }]).ok);
check('pending stop draft keeps STOP', P.buildPayorFile([{ remittance: '10599992', name: 'Chris Example', association_id: 'PENDING', stop: true }], { requireStop: true, pendingAssociation: true }).stops === 1);
const precs = P.parsePayorFile(pend.text).records;
check('account-only cross-check: all coupons match', P.crossCheckAccounts([{ account_number: '10599991' }, { account_number: '10599992' }], precs).ok);
check('account-only cross-check: missing account fails', /not in the payor file/.test(P.crossCheckAccounts([{ account_number: '10599993' }], precs).problems[0].problem));
check('account-only cross-check: blank account fails', !P.crossCheckAccounts([{ account_number: '' }], precs).ok);
check('account-only cross-check: a number listed twice fails', !P.crossCheckAccounts([{ account_number: '10599991' }], [...precs, precs[0]]).ok);
const PS = require('../scripts/newfirst_payor_file');
const a1 = PS.args(['--community', 'X', '--association-id-pending', '--out', 'd']);
check('--association-id-pending is a flag: the next option is not swallowed', a1['association-id-pending'] === true && a1.out === 'd' && a1.community[0] === 'X', JSON.stringify(a1));
check('no lockbox entry is invented for an association without one', lockboxFor('Quail Ridge') === null);

console.log(failures ? `\n${failures} FAILED` : '\nAll passed');
process.exit(failures ? 1 : 0);
