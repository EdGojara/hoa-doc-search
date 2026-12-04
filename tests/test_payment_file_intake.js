// ============================================================================
// tests/test_payment_file_intake.js
// ----------------------------------------------------------------------------
// Kat's payment file intake (lib/banking/payment_file_intake.js): Vantaca Pay
// Payout Contents PDFs (as pdf-parse reads them) and NewFirst iRemit lockbox
// files (TXT + Detail/Summary reports, inside a ZIP) -> receipts planned onto
// Kat's existing journal-entry path. FICTIONAL data only: made-up associations,
// accounts, names and amounts. No database.
//
// Run: node tests/test_payment_file_intake.js   (exit 1 on failure)
// ============================================================================
const assert = require('assert');
const crypto = require('crypto');
const P = require('../lib/banking/payment_file_intake');
const VP = require('../lib/banking/extractors/vantaca_pay_payouts');
const X = require('../lib/banking/extractors/newfirst_iremit');
const T = require('../lib/banking/extractors/iremit_report_text');

let failures = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

// ---- fictional files ------------------------------------------------------------------------------------------
const vantacaText = (rows, totals) => [
  'Vantaca Pay Payout Contents', 'Trxn DatePayout DateDescriptionType',
  'Assoc: Example Meadows HOA (900) - Operating ...4321',
  ...rows.map((r) => `${r.t}${r.p}${r.acct} ${r.kind}${r.type}`),
  'Amount', ...rows.map((r) => r.amt), ...totals,
].join('\n');
const VROWS = [
  { t: '12/01/2026', p: '12/03/2026', acct: '90000011', kind: 'Card', type: 'Payment', amt: '$150.00' },
  { t: '12/02/2026', p: '12/03/2026', acct: '90000022', kind: 'eCheck', type: 'Payment', amt: '$275.50' },
  { t: '12/02/2026', p: '12/03/2026', acct: 'Dispute', kind: 'Fee', type: 'Fee', amt: '-$15.00' },
];

const pad = (s, n) => String(s).padStart(n, '0');
const txtLine = (date, assoc, acct, cents, check) => `${date}${pad(assoc, 6)}${pad(acct, 12)}${pad(cents, 10)}${check}${' '.repeat(20)}`;
const TXT = [
  txtLine('20261202', '901', '7001', 12000, X.ECHECK),
  txtLine('20261202', '901', '7002', 8000, X.CARD),
  txtLine('20261202', '901', '7003', 5000, '00004455'),
].join('\r\n');
const epayDetail = ['ECHECK Detail', 'Report Date : 12/02/2026',
  'PAT EXAMPLE111111 120.007001 120.00ACH', 'ECK',
  'SAM SAMPLE999999 80.007002 80.00ACH', 'CC',
  '2 checksTotals :', ' 200.00 200.00'].join('\n');
const epaySummary = ['ECHECK Summary Report', 'Report Date : 12/02/2026', 'xx4321 200.00 2EXAMPLE MEADOWS HOA901', 'Totals :', ' 200.00 2'].join('\n');
const chkDetail = ['Detail', 'Report Date : 12/02/2026', 'LEE PLACEHOLDER4455 50.007003 50.00', '1 checksTotals :', ' 50.00 50.00'].join('\n');
const chkSummary = ['Summary Report', 'Report Date : 12/02/2026', 'xx4321 50.00 1EXAMPLE MEADOWS HOA', '901', 'Totals :', ' 50.00 1'].join('\n');

// ---- extractors ------------------------------------------------------------------------------------------------
test('a bank file covering several associations is filed once and every association refers to it', async () => {
  const PFI = require('../lib/banking/payment_file_intake');
  const docs = []; let inserts = 0;
  const q = (rows) => { const filters = []; const b = { select: () => b, eq: (k, v) => { filters.push([k, v]); return b; }, limit: async () => ({ data: rows.filter((r) => filters.every(([k, v]) => r[k] === v)), error: null }) }; return b; };
  const supabase = {
    storage: { from: () => ({ upload: async () => ({ error: null }) }) },
    from: () => ({ select: (...a) => q(docs).select(...a), insert: (row) => ({ select: () => ({ single: async () => {
      inserts++;
      if (docs.some((d) => d.management_company_id === row.management_company_id && d.file_hash === row.file_hash)) return { error: { code: '23505', message: 'duplicate key value violates unique constraint "ux_docs_file_hash"' } };
      const d = { id: `doc-${docs.length + 1}`, ...row }; docs.push(d); return { data: { id: d.id }, error: null };
    } }) }) }),
  };
  const file = { sha: 'f'.repeat(64), filename: 'example.ZIP', buffer: Buffer.from('x') };
  const a = await PFI.fileOriginal(supabase, { community_id: 'c-one', community_name: 'One', file, label: 'iRemit' });
  const b = await PFI.fileOriginal(supabase, { community_id: 'c-two', community_name: 'Two', file, label: 'iRemit' });
  assert.strictEqual(a, b, 'the second association refers to the same original');
  assert.strictEqual(docs.length, 1); assert.strictEqual(inserts, 1, 'no second insert, so no exception');
});

test('a pass left unprocessed (unread or unfiled file) is retried; one with only held payments is not', () => {
  const PFI = require('../lib/banking/payment_file_intake');
  const m = (pf, pr) => ({ extracted: { payment_file_intake: { status: pf }, payment_report_intake: { status: pr } } });
  assert.strictEqual(PFI.retryable(m('exceptions', 'exceptions')), true, 'filing failed: retry');
  assert.strictEqual(PFI.retryable(m('exceptions', 'processed')), false, 'only held payments: done');
  assert.strictEqual(PFI.retryable(m('done', 'processed')), false);
  assert.strictEqual(PFI.retryable({ extracted: {} }), false);
});

test('Vantaca Pay text: rows pair with amounts and tie to the printed totals', () => {
  const r = VP.parsePayoutContentsText(vantacaText(VROWS, ['$410.50', '$410.50']));
  assert.deepStrictEqual(r.defects, []);
  assert.strictEqual(r.association_code, '900'); assert.strictEqual(r.bank_last4, '4321');
  assert.deepStrictEqual(r.payments.map((p) => [p.trxn_date, p.account_ref, p.type, p.amount_cents]),
    [['2026-12-01', '90000011', 'Payment', 15000], ['2026-12-02', '90000022', 'Payment', 27550], ['2026-12-02', null, 'Fee', -1500]]);
});
test('Vantaca Pay text: a total that does not tie refuses the whole file', () => {
  const r = VP.parsePayoutContentsText(vantacaText(VROWS, ['$999.00']));
  assert.ok(r.defects.length > 0); assert.strictEqual(r.payments.length, 0);
});
test('Vantaca Pay text: not a payout report is refused', () => {
  assert.ok(VP.parsePayoutContentsText('Some other statement').defects.length > 0);
});
test('iRemit TXT ties to its Detail and Summary reports; names and bank last4 carried', () => {
  const txt = X.parseTxt(Buffer.from(TXT), { filename: 'Lockbox_HOU_20261202_NFB.txt' });
  assert.deepStrictEqual(txt.defects, []);
  const tie = T.tieOutText(txt, { epay_detail: T.parseDetailText(epayDetail), epay_summary: T.parseSummaryText(epaySummary), check_detail: T.parseDetailText(chkDetail), check_summary: T.parseSummaryText(chkSummary) });
  assert.deepStrictEqual(tie.problems, []);
  assert.deepStrictEqual(tie.records.map((r) => [r.account, r.kind, r.amount_cents, r.bank_name, r.bank_last4]),
    [['7001', 'echeck', 12000, 'PAT EXAMPLE', '4321'], ['7002', 'card', 8000, 'SAM SAMPLE', '4321'], ['7003', 'check', 5000, 'LEE PLACEHOLDER', '4321']]);
});
test('iRemit: a lockbox check Detail whose header mentions e-checks is still read as checks (side comes from the file name)', () => {
  const d = T.parseDetailText(chkDetail.replace('Detail', 'Lockbox / ECHECK Detail'), { epay: false });
  assert.deepStrictEqual(d.defects, []); assert.strictEqual(d.rows[0].kind, 'check'); assert.strictEqual(d.rows[0].check, '00004455');
});
test('iRemit: a missing report or a different amount refuses the TXT', () => {
  const txt = X.parseTxt(Buffer.from(TXT), { filename: 'Lockbox_HOU_20261202_NFB.txt' });
  assert.ok(!T.tieOutText(txt, { epay_detail: T.parseDetailText(epayDetail), epay_summary: T.parseSummaryText(epaySummary) }).ok);
  const bad = T.parseDetailText(epayDetail.replace('SAM SAMPLE999999 80.007002 80.00ACH', 'SAM SAMPLE999999 81.007002 81.00ACH'));
  assert.ok(!T.tieOutText(txt, { epay_detail: bad, epay_summary: T.parseSummaryText(epaySummary), check_detail: T.parseDetailText(chkDetail), check_summary: T.parseSummaryText(chkSummary) }).ok);
});

// ---- recognition -----------------------------------------------------------------------------------------------
test('fileKind / delivery recognition', () => {
  assert.strictEqual(P.fileKind('EXAMPLE_VANTACA_PAY_20261203.pdf'), 'vantaca_pay_pdf');
  assert.strictEqual(P.fileKind('Lockbox_HOU_20261202_NFB.txt'), 'iremit_txt');
  assert.strictEqual(P.fileKind('BEDROCK ECHECK Detail1202.pdf'), 'iremit_report');
  assert.strictEqual(P.fileKind('123456789012.ZIP'), 'zip');
  assert.strictEqual(P.fileKind('invoice.pdf'), null);
  const env = { ...process.env };
  const email = { direction: 'inbound', mailbox: 'kat@example.test', sender_email: 'staff@bedrocktx.com', subject: 'Please see attached', body_preview: '' };
  assert.ok(P.looksLikePaymentFileDelivery(email, { mailbox: 'kat@example.test', katMailbox: 'kat@example.test', names: ['123456789012.ZIP'], env }));
  assert.ok(!P.looksLikePaymentFileDelivery(email, { mailbox: 'kat@example.test', katMailbox: 'kat@example.test', names: ['photos.zip'], env }));
  assert.ok(!P.looksLikePaymentFileDelivery({ ...email, sender_email: 'someone@outside.example' }, { mailbox: 'kat@example.test', katMailbox: 'kat@example.test', names: ['123456789012.ZIP'], env }));
  assert.ok(P.onlyPaymentReports(['A_VANTACA_PAY_1.pdf', 'B_VANTACA_PAY_2.pdf']));
  assert.ok(!P.onlyPaymentReports(['A_VANTACA_PAY_1.pdf', 'Operating 4321 Nov.pdf']));
});
test('a ZIP is opened, and every file inside it is listed as opened', async () => {
  const JSZip = require('jszip'); const z = new JSZip();
  z.file('Lockbox_HOU_20261202_NFB.txt', TXT);
  const buf = await z.generateAsync({ type: 'nodebuffer' });
  const read = await P.readFiles([{ filename: '123456789012.ZIP', buffer: buf }], { pdfText: async () => '' });
  assert.deepStrictEqual(read.opened, ['123456789012.ZIP/Lockbox_HOU_20261202_NFB.txt']);
  assert.strictEqual(read.iremit.length, 0);   // no reports alongside: refused, never a partial read
  assert.strictEqual(read.refused.length, 1);
});

// ---- the plan --------------------------------------------------------------------------------------------------
const facts = (over = {}) => ({
  community_id: 'c-example', cash_account: '1000', cash_ok: true, cutover_date: '2026-07-31', email_id: 'e-1',
  owners: { 90000011: { property_id: 'p1', tenure_id: 't1', address: '1 Example Ln' }, 90000022: { property_id: 'p2', tenure_id: 't2', address: '2 Example Ln' } },
  prior: {}, owner_names: {}, identities: new Set(), ledger: [], open_runs: [], open_item_ids: new Set(), bankruptcy: {},
  unidentified_account: '2420', unidentified_posted: new Set(), documents: {}, ...over,
});
const vCands = () => P.candidatesFrom({ vantaca: [{ file: { filename: 'X_VANTACA_PAY_1.pdf', sha: 'abc' }, parsed: VP.parsePayoutContentsText(vantacaText(VROWS, ['$410.50'])) }], iremit: [] });

test('matched payments post Dr cash / Cr 1300 on the payment date with a receipt identity; fees are not receipts', () => {
  const { candidates, notReceipts } = vCands();
  assert.strictEqual(candidates.length, 2); assert.strictEqual(notReceipts.length, 1);
  const p = P.plan(candidates, facts());
  assert.strictEqual(p.items.length, 2); assert.strictEqual(p.held.length, 0);
  const it = p.items[0];
  assert.ok(it.id.startsWith(P.PREFIX));
  assert.strictEqual(it.posting_date, '2026-12-01');
  assert.deepStrictEqual(it.lines.map((l) => [l.account_number, l.debit_cents, l.credit_cents]), [['1000', 15000, 0], ['1300', 0, 15000]]);
  assert.strictEqual(it.homeowner.property_id, 'p1'); assert.strictEqual(it.homeowner.receipt.source_system, 'vantaca');
  // deterministic item ids: a re-sent file plans the same ids (KATJE srcRef idempotency)
  assert.deepStrictEqual(P.plan(vCands().candidates, facts()).items.map((i) => i.id), p.items.map((i) => i.id));
});
test('already posted: same receipt identity, or the same payment already on the ledger that day (e.g. the payout spreadsheet)', () => {
  const { candidates } = vCands();
  const key = `${candidates[0].identity.source_system}|${candidates[0].identity.source_reference}`;
  const p = P.plan(candidates, facts({ identities: new Set([key]), ledger: [{ id: 'h1', property_id: 'p2', transaction_date: '2026-12-02', amount_cents: -27550, source: 'vantaca_pay' }] }));
  assert.strictEqual(p.items.length, 0); assert.strictEqual(p.already.length, 2);
});
test('a same-amount payment a few days away is held as a possible duplicate (not posted, not sent to 2420)', () => {
  const p = P.plan(vCands().candidates, facts({ ledger: [{ id: 'h1', property_id: 'p1', transaction_date: '2026-11-28', amount_cents: -15000 }] }));
  assert.strictEqual(p.items.length, 1);
  assert.deepStrictEqual(p.held.map((h) => [h.code, !!h.unidentified_item_id]), [['possible_duplicate', false]]);
});
test('an unknown account is isolated: recorded to unidentified receipts (2420); the rest still post', () => {
  const p = P.plan(vCands().candidates, facts({ owners: { 90000022: { property_id: 'p2', tenure_id: 't2' } } }));
  assert.strictEqual(p.held.length, 1); assert.strictEqual(p.held[0].code, 'account_not_on_file');
  const u = p.items.find((i) => i.id === p.held[0].unidentified_item_id);
  assert.ok(u && !u.homeowner);
  assert.deepStrictEqual(u.lines.map((l) => [l.account_number, l.debit_cents, l.credit_cents]), [['1000', 15000, 0], ['2420', 0, 15000]]);
  assert.ok(p.items.some((i) => i.homeowner && i.homeowner.property_id === 'p2'));
  // re-run after the 2420 entry posted: never a second cash entry
  const again = P.plan(vCands().candidates, facts({ owners: { 90000022: { property_id: 'p2', tenure_id: 't2' } }, unidentified_posted: new Set([u.id]) }));
  assert.ok(!again.items.some((i) => i.id === u.id)); assert.ok(again.already.some((a) => a.reason.includes('unidentified')));
  // and once the account is identified, Kat applies it from 2420 to the owner: no cash line, the original receipt identity
  const known = P.plan(vCands().candidates, facts({ unidentified_posted: new Set([u.id]) }));
  const app = known.items.find((i) => i.applies_unidentified_item_id === u.id);
  assert.ok(app, 'application item'); assert.strictEqual(known.items.length, 2);
  assert.deepStrictEqual(app.lines.map((l) => [l.account_number, l.debit_cents, l.credit_cents]), [['2420', 15000, 0], ['1300', 0, 15000]]);
  assert.ok(!app.lines.some((l) => l.account_number === '1000'), 'never a second cash entry');
  assert.strictEqual(app.homeowner.property_id, 'p1'); assert.strictEqual(app.homeowner.charge_category, 'payment'); assert.ok(app.homeowner.receipt.source_reference);
  // applied once: the receipt identity posted (or the application waiting in an open run) stops a second one
  const key = `${app.homeowner.receipt.source_system}|${app.homeowner.receipt.source_reference}`;
  assert.ok(!P.plan(vCands().candidates, facts({ unidentified_posted: new Set([u.id]), identities: new Set([key]) })).items.some((i) => i.applies_unidentified_item_id));
  assert.ok(!P.plan(vCands().candidates, facts({ unidentified_posted: new Set([u.id]), open_item_ids: new Set([app.id]) })).items.some((i) => i.applies_unidentified_item_id));
  // a same-amount payment already on the account: held for a person, not applied
  const dup = P.plan(vCands().candidates, facts({ unidentified_posted: new Set([u.id]), ledger: [{ id: 'h9', property_id: 'p1', transaction_date: '2026-11-29', amount_cents: -15000 }] }));
  assert.ok(!dup.items.some((i) => i.applies_unidentified_item_id) && dup.held.some((h) => h.code === 'possible_duplicate'));
});
test('an unverified bank account holds every payment and records nothing', () => {
  const p = P.plan(vCands().candidates, facts({ cash_ok: false }));
  assert.strictEqual(p.items.length, 0); assert.ok(p.held.every((h) => h.code === 'cash_account_unverified'));
});
test('iRemit: a lockbox paper check goes to 2420 for image review; a remittance number matched by a prior receipt and name posts', () => {
  const txt = X.parseTxt(Buffer.from(TXT), { filename: 'Lockbox_HOU_20261202_NFB.txt' });
  const tie = T.tieOutText(txt, { epay_detail: T.parseDetailText(epayDetail), epay_summary: T.parseSummaryText(epaySummary), check_detail: T.parseDetailText(chkDetail), check_summary: T.parseSummaryText(chkSummary) });
  const { candidates } = P.candidatesFrom({ vantaca: [], iremit: [{ file: { filename: 'Lockbox_HOU_20261202_NFB.txt', sha: 'def' }, txt, tie }] });
  const f = facts({ owners: {}, prior: { 7001: { property_id: 'p7', tenure_id: 't7', current: true }, 7003: { property_id: 'p9', tenure_id: 't9', current: true } }, owner_names: { p7: ['Pat Example'], p9: ['Lee Placeholder'] } });
  const p = P.plan(candidates, f);
  const posted = p.items.filter((i) => i.homeowner);
  assert.deepStrictEqual(posted.map((i) => i.homeowner.property_id), ['p7']);
  assert.deepStrictEqual(p.held.map((h) => h.code).sort(), ['account_not_on_file', 'check_image_review']);
  assert.ok(p.held.every((h) => h.unidentified_item_id));
  assert.strictEqual(p.items.filter((i) => !i.homeowner).length, 2);
  // a name that does not agree is not posted to the lot
  const q = P.plan(candidates, { ...f, owner_names: { p7: ['Someone Different'], p9: [] } });
  assert.ok(q.held.some((h) => h.code === 'bank_name_differs'));
});

test('crosswalk merge: one confirmed lot per old number; a different lot than an earlier receipt is a conflict', () => {
  const t = [{ id: 't5', property_id: 'p5' }];
  const pr = P.mergeCrosswalk({}, [{ remittance_account: '5001', property_id: 'p5', vantaca_account_id: '90000055', evidence: 'example evidence' }], { tenures: t, addresses: { p5: '5 Example Ln' } });
  assert.deepStrictEqual({ p: pr['5001'].property_id, t: pr['5001'].tenure_id, cur: pr['5001'].current, via: pr['5001'].via }, { p: 'p5', t: 't5', cur: true, via: 'c3_crosswalk' });
  assert.ok(P.mergeCrosswalk({ 5001: { property_id: 'p6', tenure_id: 't6', current: true } }, [{ remittance_account: '5001', property_id: 'p5' }], { tenures: t })['5001'].conflict, 'earlier receipt on another lot');
  assert.ok(P.mergeCrosswalk({}, [{ remittance_account: '5001', property_id: 'p5' }, { remittance_account: '5001', property_id: 'p6' }])['5001'].conflict, 'two lots');
  assert.strictEqual(P.mergeCrosswalk({}, [{ remittance_account: '5001', property_id: 'p5' }], { tenures: [] })['5001'].current, false, 'no open owner tenure');
  const same = P.mergeCrosswalk({ 5001: { property_id: 'p5', tenure_id: 't5', current: true } }, [{ remittance_account: '5001', property_id: 'p5' }], { tenures: t })['5001'];
  assert.ok(same.crosswalk && same.via === undefined, 'an earlier receipt on the same lot keeps its own basis');
});
test('iRemit: a crosswalk match posts only when the bank name agrees; a number recorded to 2420 earlier is applied, never posted again', () => {
  const txt = X.parseTxt(Buffer.from(TXT), { filename: 'Lockbox_HOU_20261202_NFB.txt' });
  const tie = T.tieOutText(txt, { epay_detail: T.parseDetailText(epayDetail), epay_summary: T.parseSummaryText(epaySummary), check_detail: T.parseDetailText(chkDetail), check_summary: T.parseSummaryText(chkSummary) });
  const { candidates } = P.candidatesFrom({ vantaca: [], iremit: [{ file: { filename: 'Lockbox_HOU_20261202_NFB.txt', sha: 'def' }, txt, tie }] });
  const xw = P.mergeCrosswalk({}, [{ remittance_account: '7001', property_id: 'p7', vantaca_account_id: '90000077', evidence: 'example evidence' }], { tenures: [{ id: 't7', property_id: 'p7' }], addresses: { p7: '7 Example Ln' } });
  const f = facts({ owners: {}, prior: xw, owner_names: { p7: ['Pat Example'] } });
  const p = P.plan(candidates, f);
  const posted = p.items.filter((i) => i.homeowner);
  assert.deepStrictEqual(posted.map((i) => i.homeowner.property_id), ['p7']);
  assert.ok(/confirmed pre-Vantaca account crosswalk \(Vantaca 90000077\)/.test(posted[0].evidence.basis));
  // the number may be a prior owner's: a name that does not agree is held, not posted
  const q = P.plan(candidates, { ...f, owner_names: { p7: ['Someone Different'] } });
  assert.ok(!q.items.some((i) => i.homeowner) && q.held.some((h) => h.code === 'bank_name_differs'));
  // already recorded to unidentified receipts: Kat applies it from 2420 (no new cash entry)
  const c7 = candidates.find((c) => c.account === '7001');
  const uid = `${P.PREFIX}u-${crypto.createHash('sha256').update(`${f.community_id}|${c7.identity.source_system}|${c7.identity.source_reference}`).digest('hex').slice(0, 22)}`;
  const r = P.plan([c7], { ...f, unidentified_posted: new Set([uid]) });
  assert.strictEqual(r.items.length, 1); assert.strictEqual(r.items[0].applies_unidentified_item_id, uid);
  assert.deepStrictEqual(r.items[0].lines.map((l) => l.account_number), ['2420', '1300'], 'no second cash entry');
  assert.strictEqual(r.held.length, 0);
  const s = P.plan([c7], { ...f, owner_names: { p7: ['Someone Different'] }, unidentified_posted: new Set([uid]) });
  assert.strictEqual(s.items.length, 0); assert.strictEqual(s.held.length, 0, 'name disagrees: stays in unidentified receipts');
});

test('newPayoutRows: insert-only multiset difference', () => {
  const a = { trxn_date: '2026-12-01', payout_date: '2026-12-03', account_ref: '1', amount_cents: 100, type: 'Payment' };
  const out = P.newPayoutRows([a, a, { ...a, amount_cents: 200 }], [a]);
  assert.strictEqual(out.length, 2);
});

(async () => {
  console.log('Payment file intake:');
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { failures++; console.log(`  ✗ ${name}\n      ${e.message}`); }
  }
  if (failures) { console.log(`\n${failures} failure(s)`); process.exit(1); }
  console.log(`\nall ${tests.length} passed`);
})();
