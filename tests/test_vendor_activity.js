// tests/test_vendor_activity.js — the vendor subsidiary ledger read model (Ed 2026-11-29, lib/accounting/vendor_activity).
// SYNTHETIC fixtures (the repo is public). Offline: lifecycle, rollforward, the AP control tie and its exact
// reconciliation, disbursements outside AP, bank clearance, exceptions, "not available", exports, the close controls.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost'; process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const VA = require('../lib/accounting/vendor_activity');
const { _test: CT } = require('../lib/close/controls');
let pass = 0, fail = 0;
const check = (n, c, x = '') => { if (c) { pass++; console.log('  ok  ', n); } else { fail++; console.log('  FAIL', n, x); } };

const AP = 'ap', EXP = 'exp', CASH = 'cash';
const je = (id, reference, posting_date, o = {}) => ({ id, reference, posting_date, status: 'posted', reverses_je_id: null, void_reversal_je_id: null, source_module: 'manual', source_reference: null, description: reference, ...o });
const ln = (id, journal_entry_id, account_id, debit_cents, credit_cents, vendor_id = null) => ({ id, journal_entry_id, account_id, debit_cents, credit_cents, vendor_id, memo: null });
const F = () => ({
  community: { id: 'c', name: 'Synthetic Association', gl_cutover_date: '2026-08-01' },
  coa: [{ id: AP, account_number: '2000', account_name: 'Accounts Payable', account_type: 'liability', fund_id: 'f' }, { id: EXP, account_number: '5200', account_name: 'Landscape', account_type: 'expense', fund_id: 'f' }, { id: CASH, account_number: '1000', account_name: 'Operating Cash', account_type: 'asset', account_subtype: 'cash', fund_id: 'f' }],
  funds: [{ id: 'f', fund_code: 'OPR' }],
  jes: [
    je('jOpen', 'CONV-SYN-20260731-OPEN-OPR', '2026-07-31', { source_module: 'opening_entry' }),
    je('j1', 'JE-1', '2026-08-05', { source_module: 'ap_invoice' }),
    je('jP1', 'JE-2', '2026-08-20', { source_module: 'payment_intake' }),
    je('j2', 'JE-3', '2026-08-10', { source_module: 'ap_invoice', status: 'voided', void_reversal_je_id: 'j2v' }),
    je('j2v', 'JE-4', '2026-08-15', { source_module: 'reversal', reverses_je_id: 'j2' }),
    je('jGL', 'JE-5', '2026-08-25', { source_module: 'bank_reconciliation', source_reference: 'bankrec:t4' }),
    je('jCard', 'JE-6', '2026-08-26', { source_module: 'bank_reconciliation', source_reference: 'bankrec:t2' }),
    je('j4', 'JE-7', '2026-08-06', { source_module: 'ap_invoice' }),
    je('jP4a', 'JE-8', '2026-08-21', { source_module: 'payment_intake' }), je('jP4b', 'JE-9', '2026-08-22', { source_module: 'payment_intake' }),
  ],
  invoices: [
    { id: 'b0', vendor_id: 'v1', vendor_invoice_number: 'OPEN-1', invoice_date: '2026-07-10', total_cents: 10000, amount_paid_cents: 0, status: 'approved', posting_journal_entry_id: 'jOpen', received_at: null },
    { id: 'b1', vendor_id: 'v1', vendor_invoice_number: 'A-100', invoice_date: '2026-08-04', total_cents: 50000, amount_paid_cents: 50000, status: 'paid', posting_journal_entry_id: 'j1', received_at: '2026-08-04T15:00:00Z', intake_method: 'email', source_document_id: 'doc1', coded_gl_account_id: EXP, service_period_start: '2026-08-01', service_period_end: '2026-08-31' },
    { id: 'b2', vendor_id: 'v1', vendor_invoice_number: 'A-101', invoice_date: '2026-08-09', total_cents: 7000, amount_paid_cents: 0, status: 'voided', posting_journal_entry_id: 'j2', voided_at: '2026-08-15T12:00:00Z', voided_reason: 'Duplicate', received_at: '2026-08-09T12:00:00Z' },
    { id: 'b3', vendor_id: 'v2', vendor_invoice_number: 'Z-9', invoice_date: '2026-08-28', total_cents: 3000, amount_paid_cents: 0, status: 'awaiting_approval', posting_journal_entry_id: null, received_at: '2026-08-28T12:00:00Z' },
    { id: 'b4', vendor_id: 'v2', vendor_invoice_number: 'Z-1', invoice_date: '2026-08-05', total_cents: 20000, amount_paid_cents: 40000, status: 'paid', posting_journal_entry_id: 'j4', received_at: '2026-08-05T12:00:00Z' },
  ],
  lines: [], approvals: [{ id: 'ap1', invoice_id: 'b1', action: 'approved', user_name: 'Manager', created_at: '2026-08-06T12:00:00Z' }], documents: [],
  payments: [
    { id: 'p1', vendor_id: 'v1', payment_date: '2026-08-20', amount_cents: 50000, payment_method: 'check', check_number: '101', posting_journal_entry_id: 'jP1', status: 'completed' },
    { id: 'p4a', vendor_id: 'v2', payment_date: '2026-08-21', amount_cents: 20000, payment_method: 'ach', posting_journal_entry_id: 'jP4a', status: 'completed' },
    { id: 'p4b', vendor_id: 'v2', payment_date: '2026-08-22', amount_cents: 20000, payment_method: 'ach', posting_journal_entry_id: 'jP4b', status: 'completed' },
  ],
  applications: [{ id: 'a1', payment_id: 'p1', invoice_id: 'b1', applied_cents: 50000 }, { id: 'a4a', payment_id: 'p4a', invoice_id: 'b4', applied_cents: 20000 }, { id: 'a4b', payment_id: 'p4b', invoice_id: 'b4', applied_cents: 20000 }],
  credits: [], restorations: [], attachments: [], closeouts: [],
  intake: [{ id: 'ix1', reason: 'no_vendor', status: 'pending', vendor_name: 'Unknown Vendor', invoice_number: 'Q-1', total_cents: 1500, invoice_date: '2026-08-12', created_at: '2026-08-12T12:00:00Z' }],
  apAcct: { id: AP, account_number: '2000' },
  apLines: [ln('l0', 'jOpen', AP, 0, 10000, 'v1'), ln('l1', 'j1', AP, 0, 50000, 'v1'), ln('lp1', 'jP1', AP, 50000, 0, 'v1'), ln('l2', 'j2', AP, 0, 7000, 'v1'), ln('l2v', 'j2v', AP, 7000, 0, 'v1'),
    ln('lgl', 'jGL', AP, 10000, 0, 'v1'), ln('l4', 'j4', AP, 0, 20000, 'v2'), ln('lp4a', 'jP4a', AP, 20000, 0, 'v2'), ln('lp4b', 'jP4b', AP, 20000, 0, 'v2')],
  payable: [{ id: 'd1', journal_entry_id: 'j1', journal_entry_line_id: 'l1', kind: 'ap_invoice', ap_invoice_id: 'b1', amount_cents: -50000 }, { id: 'd2', journal_entry_id: 'jP1', journal_entry_line_id: 'lp1', kind: 'ap_payment', ap_invoice_id: 'b1', amount_cents: 50000 }],
  vendorLines: [ln('vc1', 'jCard', EXP, 4000, 0, 'v2')],
  entryLines: [ln('vc1', 'jCard', EXP, 4000, 0, 'v2'), ln('vc2', 'jCard', CASH, 0, 4000), ln('e1', 'j1', EXP, 50000, 0, 'v1'), ln('e1b', 'j1', AP, 0, 50000, 'v1')],
  bankAccounts: [{ id: 'ba', gl_account_number: '1000' }], imports: [{ id: 'im', bank_account_id: 'ba' }],
  bankTxns: [{ id: 't1', posting_date: '2026-08-22', amount_cents: -50000, description: 'CHECK 101', check_number: '101' }, { id: 't2', posting_date: '2026-08-26', amount_cents: -4000, description: 'POS PURCHASE GARDEN SUPPLY' },
    { id: 't3', posting_date: '2026-08-27', amount_cents: -2500, description: 'ACH DEBIT GREENLEAF MOWING' }, { id: 't4', posting_date: '2026-08-25', amount_cents: -10000, description: 'CHECK 102 GREENLEAF', check_number: '102' }],
  recs: [{ id: 'r8', bank_account_id: 'ba', period_end: '2026-08-31', status: 'approved' }],
  recItems: [{ id: 'ri1', reconciliation_id: 'r8', category: 'matched', gl_ref: 'JE-2', bank_transaction_id: 't1', match_method: 'check_number_exact' }],
  clearing: [],
  vendors: [{ id: 'v1', name: 'Greenleaf Mowing LLC' }, { id: 'v2', name: 'Garden Supply Co' }],
  expense: { error: 'not loaded in this test' },
});

console.log('lifecycle');
const r = VA.build(F(), { from: '2026-08-01', to: '2026-08-31' });
const v1 = r.vendors.find((v) => v.vendor_id === 'v1'); const b1 = v1.invoices.find((i) => i.invoice_id === 'b1');
check('a bill carries its receipt, source document, coding, fund, service period and recorded entry', b1.received.date === '2026-08-04' && b1.received.method === 'email' && b1.source_documents[0].library_document_id === 'doc1'
  && b1.expense_accounts[0].account_number === '5200' && b1.fund === 'OPR' && b1.service_period.start === '2026-08-01' && b1.recorded.journal_entry.reference === 'JE-1', JSON.stringify(b1).slice(0, 500));
check('its approval history and payment: check 101, the entry, cleared at the bank by the saved reconciliation', b1.approval.history[0].action === 'approved' && b1.payments[0].reference === 'check 101'
  && b1.payments[0].journal_entry.reference === 'JE-2' && b1.payments[0].bank.cleared_date === '2026-08-22' && /bank reconciliation 2026-08-31/.test(b1.payments[0].bank.via));
const b0 = v1.invoices.find((i) => i.invoice_id === 'b0');
check('an opening bill from the conversion says its receipt and document are in the prior system: not available, never invented', b0.received.available === false && /prior system/.test(b0.received.why) && b0.source_documents[0].available === false && b0.approval.history.available === false);
const b2 = v1.invoices.find((i) => i.invoice_id === 'b2');
check('a voided bill shows its void (date from the reversal) and both entries', b2.adjustments[0].kind === 'void' && b2.adjustments[0].date === '2026-08-15' && b2.gl_entries.some((e) => e.role === 'void reversal'));
check('a bill not recorded in the GL says so', r.vendors.find((v) => v.vendor_id === 'v2').invoices.find((i) => i.invoice_id === 'b3').recorded.available === false);

console.log('rollforward and the AP control tie');
const f1 = v1.rollforward;
check('vendor 1: beginning 100 (the converted opening bill) + invoices 500 - payments 500 = ending 100, tied', f1.beginning_cents === 10000 && f1.invoices_cents === 50000 && f1.payments_cents === -50000 && f1.ending_cents === 10000 && f1.ties, JSON.stringify(f1));
check('a bill recorded and voided in the period moves nothing', f1.voids_cents === 0);
check('the GL is 100 short of the vendors (a payment posted straight to AP); the difference is named exactly', r.control.ending.difference_cents === -10000 && r.control.unexplained_cents === 0 && r.control.reconciliation.gl_only_cents === -10000, JSON.stringify(r.control.ending));
check('the beginning ties at the conversion date', r.control.beginning.as_of === '2026-07-31' && r.control.beginning.ties);
check('the association does not tie while that payment is unattached', r.summary.ties === false);

console.log('outside AP, bank, exceptions');
const v2 = r.vendors.find((v) => v.vendor_id === 'v2');
check('a debit card purchase recorded from its bank line is a disbursement outside AP, with its bank clearance', v2.disbursements.length === 1 && v2.disbursements[0].method === 'debit card' && v2.disbursements[0].bank.bank_transaction_id === 't2');
const kinds = (k) => r.exceptions.filter((e) => e.kind === k);
check('never recorded: the intake item that never became a bill, and the bill not in the GL', kinds('never_recorded').length === 2 && kinds('never_recorded').some((e) => e.ref.intake_exception_id === 'ix1') && kinds('never_recorded').some((e) => e.ref.invoice_id === 'b3'));
check('a payment posted to AP without naming its bills', kinds('payment_without_invoice').some((e) => /JE-5 pays AP control/.test(e.text) && e.severity === 'block'));
check('a direct payment with no bill on file', kinds('payment_without_invoice').some((e) => /debit card JE-6/.test(e.text)));
check('a bill paid twice is a duplicate payment (and overpaid)', kinds('duplicate_payment').some((e) => e.ref.invoice_id === 'b4') && kinds('overpaid').some((e) => e.ref.invoice_id === 'b4'));
check('an unmatched bank debit to a vendor-looking payee', kinds('unmatched_bank_disbursement').some((e) => e.ref.bank_transaction_id === 't3' && e.vendor_id === 'v1'));
check('the bank line its own entry names is matched (not an exception)', !kinds('unmatched_bank_disbursement').some((e) => e.ref.bank_transaction_id === 't4' || e.ref.bank_transaction_id === 't2' || e.ref.bank_transaction_id === 't1'));
check('stale accruals unknown when the accrued ledger cannot be read: said so, never "none"', kinds('stale_accrual').length === 1 && /unknown, not absent/.test(kinds('stale_accrual')[0].text));
const paidOpen = VA.build({ ...F(), applications: F().applications.filter((a) => a.id !== 'a1') }, { from: '2026-08-01', to: '2026-08-31' });
check('a bill marked paid with no payment applied is a paid bill still open', paidOpen.exceptions.some((e) => e.kind === 'paid_still_open' && e.ref.invoice_id === 'b1'));
const attached = VA.build({ ...F(), attachments: [{ id: 'x', payment_id: 'p9', journal_entry_id: 'jGL', journal_entry_line_id: 'lgl' }] }, { from: '2026-08-01', to: '2026-08-31' });
check('once attached to its bills, that payment is no longer GL-only activity', !attached.control.gl_only_activity.some((g) => g.line_id === 'lgl'));

console.log('exports, summary, review window, close controls');
const csv = VA.toCsv(r);
check('the CSV carries each bill\'s lifecycle and says "not available" where the source is missing', /^section,association,vendor,invoice_number/.test(csv) && /not available: opening bill carried from the prior system/.test(csv) && /rollforward,Synthetic Association,Greenleaf Mowing LLC,100\.00,500\.00/.test(csv));
check('the summary line states the rollforward and the tie', /beginning \$100\.00 \+ invoices \$700\.00 .* = ending \$-100\.00/.test(VA.summarize(r)) && /does not tie GL 2000/.test(VA.summarize(r)), VA.summarize(r));
check('Kat reviews the last full month, never before the books begin', JSON.stringify(VA.reviewWindow('2026-12-01', '2026-08-01')) === JSON.stringify({ from: '2026-11-01', to: '2026-11-30', month: '2026-11' }) && VA.reviewWindow('2026-08-10', '2026-08-01') === null);
check('a reversed range is refused', (() => { try { VA.build(F(), { from: '2026-09-01', to: '2026-08-01' }); return false; } catch (e) { return e.code === 'invalid_input'; } })());
const L = { bills: '/books?view=bills' };
const gathered = { summary: r.summary, control: { account_number: '2000', beginning: r.control.beginning, ending: r.control.ending, unexplained_cents: 0, gl_only: r.control.gl_only_activity }, exceptions: r.exceptions, untied_vendors: [], text: VA.summarize(r) };
const cc = CT.vendorActivityControls(gathered, {}, L);
check('AP-03 BLOCKs while the vendor rollforward does not tie AP control; AP-04 lists the exceptions for review (WARNING)', cc[0].code === 'AP-03' && cc[0].status === 'BLOCK' && cc[1].code === 'AP-04' && cc[1].status === 'WARNING' && cc[1].count === r.exceptions.length, JSON.stringify(cc.map((x) => [x.code, x.status])));
const clean = CT.vendorActivityControls({ ...gathered, control: { ...gathered.control, beginning: { ties: true }, ending: { ties: true, difference_cents: 0 } }, exceptions: [], summary: { exceptions: {} } }, {}, L);
check('a tied month with no exceptions passes both', clean[0].status === 'PASS' && clean[1].status === 'PASS');
check('a failed read BLOCKs AP-03, never "ties"', CT.vendorActivityControls({ error: 'boom' }, {}, L)[0].status === 'BLOCK');
(async () => {
  const pdf = await VA.toPdf(r);
  check('the PDF renders', Buffer.isBuffer(pdf) && pdf.slice(0, 4).toString() === '%PDF');
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
