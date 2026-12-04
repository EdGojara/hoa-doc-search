#!/usr/bin/env node
// tests/test_statement_run_records.js (Ed 2026-12-04): the permanent per-lot record and rules copy of a statement run.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const RR = require('../lib/statements/run_records');

let n = 0; const ok = (m) => { n++; console.log('  ok', m); };

const billing = { year: '2027', assessment_cents: 150000, due_date: '2027-01-15', balance_cutoff: '2026-12-03', activity_from: '2026-08-01' };
const lot = (i, prior, extra = {}) => ({
  property_id: `p${i}`, property_address: `${100 + i} Example Lane`, account_number: `0300000${i}`, balance_cents: prior + 150000, prior_balance_cents: prior,
  billing_due_date: '2027-01-15', balance_cutoff: '2026-12-03', scanline: `SCAN${i}`, addressee_source: 'owner_mailing',
  addressee: { name: `Owner ${i}`, street: `${100 + i} Example Lane`, cityline: 'Katy TX 77494' },
  owner_record: { contact_id: `c${i}`, tenure_id: `t${i}`, name: `Owner ${i}`, owned_since: '2020-01-01', trusted_account_number: `T${i}` },
  ledger_lines: [{ id: `l${i}a`, date: '2026-07-31', amount_cents: prior + 2500, description: 'Opening balance' }, { id: `l${i}b`, date: '2026-09-01', amount_cents: -2500, description: 'Payment' }],
  activity: [{ date: null, description: '-- Balance Forward --', charge_cents: 0, payment_cents: 0, total_cents: prior + 2500 }, { date: '2026-09-01', description: 'Payment', charge_cents: 0, payment_cents: 2500, total_cents: prior }],
  ...extra,
});

(async () => {
  // Page ranges: insert then statement per lot, in PDF order.
  const good = [lot(1, 0), lot(2, 2500), lot(3, -61500)];
  const rec = RR.buildRecords({ community: { id: 'cg', name: 'Canyon Gate' }, year: 2027, mode: 'final', balanceCutoff: '2026-12-03', billing, hasInsert: true, good,
    deferred: [{ d: lot(4, 9900), reason: 'ownership: transfer pending' }], held: [{ d: lot(5, 50000), reason: 'counsel hold: at_legal' }],
    exceptions: [{ d: lot(6, 0), why: ['no mailing address'] }, { d: null, row: {}, why: ['property_not_found'] }], pdfPages: 6, pdfName: 'cg_2027_annual.pdf' });
  assert.strictEqual(rec.schema, RR.RECORD_SCHEMA);
  assert.deepStrictEqual(rec.lots.filter((l) => l.status === 'mailed').map((l) => l.pdf_pages), [
    { first: 1, last: 2, insert: 1, statement: 2 }, { first: 3, last: 4, insert: 3, statement: 4 }, { first: 5, last: 6, insert: 5, statement: 6 }]);
  assert.deepStrictEqual(RR.lotRecord(lot(1, 0), { status: 'mailed', seq: 2, billing, hasInsert: false }).pdf_pages, { first: 3, last: 3, statement: 3 });
  ok('page ranges: insert + statement per lot, in PDF order (and one page without an insert)');

  // Amounts, credits, ownership, mailing, ledger lines.
  const l3 = rec.lots[2];
  assert.strictEqual(l3.prior_balance_cents, -61500); assert.strictEqual(l3.credit_on_account_cents, 61500);
  assert.strictEqual(l3.assessment_cents, 150000); assert.strictEqual(l3.total_billed_cents, 150000); assert.strictEqual(l3.total_due_cents, 88500);
  assert.strictEqual(l3.printed_payments_and_credits_cents, 2500);
  const l2 = rec.lots[1];
  assert.strictEqual(l2.total_due_cents, 152500); assert.strictEqual(l2.pay_this_amount_cents, 152500); assert.strictEqual(l2.credit_on_account_cents, 0);
  assert.deepStrictEqual(l2.ownership, { contact_id: 'c2', tenure_id: 't2', owner_name: 'Owner 2', owned_since: '2020-01-01', vesting: null, vantaca_account_id: null });
  assert.deepStrictEqual(l2.mailing, { name: 'Owner 2', street: '102 Example Lane', cityline: 'Katy TX 77494', source: 'owner_mailing' });
  assert.strictEqual(l2.ledger_lines.length, 2); assert.strictEqual(l2.assessment_due_date, '2027-01-15'); assert.strictEqual(l2.trusted_account_number, 'T2');
  ok('per lot: ownership, mailing, ledger lines, prior balance, credit, assessment, total billed, pay amount');

  // Held and exceptions are kept with their reasons and no pages; totals cover mailed lots.
  const st = rec.lots.map((l) => [l.status, l.reason || null, l.pdf_pages]);
  assert.deepStrictEqual(st.slice(3), [['held', 'ownership: transfer pending', null], ['held', 'counsel hold: at_legal', null], ['exception', 'no mailing address', null]]);
  assert.deepStrictEqual(rec.totals, { lots: 6, mailed: 3, held: 2, exceptions: 1, mailed_assessment_cents: 450000, mailed_prior_balance_cents: -59000, mailed_pay_this_amount_cents: 391000 });
  assert.deepStrictEqual(rec.pdf, { file: 'cg_2027_annual.pdf', pages: 6, pages_per_lot: 2 });
  ok('excluded lots kept with their reasons; totals');

  // A snapshot: later changes to the source objects do not change the record once serialized.
  const json = JSON.stringify(rec); good[0].ledger_lines.push({ id: 'later', amount_cents: -150000 }); good[0].owner_record.name = 'New Owner';
  assert.ok(!json.includes('New Owner') && !json.includes('"later"'));
  ok('the record is a copy at build time');

  // Page count and the page check.
  const { PDFDocument } = require('pdf-lib');
  const doc = await PDFDocument.create(); for (let i = 0; i < 4; i++) doc.addPage();
  assert.strictEqual(await RR.pdfPageCount(Buffer.from(await doc.save({ useObjectStreams: true }))), 4);
  assert.strictEqual(RR.pageProblem({ pdfPages: 4, mailed: 2, hasInsert: true }), null);
  assert.ok(/expected 6/.test(RR.pageProblem({ pdfPages: 5, mailed: 3, hasInsert: true })));
  ok('page count; a statement running over one page stops the build');

  // Rules copy.
  const rules = RR.buildRules({ community: { id: 'cg', name: 'Canyon Gate' }, year: 2027, mode: 'final', balanceCutoff: '2026-12-03', config: { id: 'cfg1', params: { rate_cents: 150000 } }, billing,
    confirmedRate: { fiscal_year: 2027, annual_amount_cents: 150000, source_citation: 'Board minutes 2026-10' }, dueDateRules: [{ section: '8', due_month: 1, due_day: 1 }], announcement: { year: 2027 } });
  assert.strictEqual(rules.schema, RR.RULES_SCHEMA); assert.strictEqual(rules.statement_config.id, 'cfg1'); assert.strictEqual(rules.confirmed_rate.source_citation, 'Board minutes 2026-10');
  assert.strictEqual(rules.due_date_rules.length, 1); assert.deepStrictEqual(rules.insert, { year: 2027 });
  ok('rules: statement config, billing, confirmed rate with citation, due-date rules, insert');

  // Wiring: the build writes both files next to the PDF; the run passes its config; statement data carries the snapshot.
  const root = path.join(__dirname, '..');
  const ab = fs.readFileSync(path.join(root, 'lib', 'statements', 'annual_batch.js'), 'utf8');
  assert.ok(ab.includes('_statements.json') && ab.includes('_rules.json') && /RR\.pageProblem/.test(ab));
  assert.ok(/config: \{ id: run\.config_id/.test(fs.readFileSync(path.join(root, 'lib', 'statements', 'statement_runs.js'), 'utf8')));
  const as = fs.readFileSync(path.join(root, 'lib', 'statements', 'assessment_statement.js'), 'utf8');
  assert.ok(/owner_record: \{ contact_id/.test(as) && /ledger_lines: cutoffLedger/.test(as));
  ok('wiring: build files, run config, statement snapshot');

  console.log(`test_statement_run_records: ${n} groups passed`);
})().catch((e) => { console.error(e); process.exit(1); });
