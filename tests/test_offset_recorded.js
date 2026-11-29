// tests/test_offset_recorded.js — an entry offset by a linked correction or a reversal no longer counts as
// recording a bank line, but only when the pair nets to zero on that bank line's cash account (2026-11-29). Offline.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost'; process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const { offsetOnAccount } = require('../lib/accounting/je_status');
const AD = require('../lib/authorization/ap_autodrafts');
let pass = 0, fail = 0;
const check = (n, c, x = '') => { if (c) { pass++; console.log('  ok  ', n); } else { fail++; console.log('  FAIL', n, x); } };

// a tiny PostgREST stand-in over in-memory tables (eq / neq / in / or / ilike / limit / maybeSingle / single)
function stub(T) {
  return { from(t) {
    let rows = (T[t] || []).slice();
    const b = {
      select() { return b; }, order() { return b; },
      eq(k, v) { rows = rows.filter((r) => r[k] === v); return b; }, neq(k, v) { rows = rows.filter((r) => r[k] !== v); return b; },
      in(k, vs) { rows = rows.filter((r) => vs.includes(r[k])); return b; }, gt() { return b; }, ilike(k, pat) { const re = new RegExp(pat.replace(/%/g, '.*'), 'i'); rows = rows.filter((r) => re.test(String(r[k] || ''))); return b; },
      or(expr) { const m = /source_reference\.eq\.([^,]+),source_reference\.like\.([^%]+)%/.exec(expr); if (m) rows = rows.filter((r) => r.source_reference === m[1] || String(r.source_reference || '').startsWith(m[2])); return b; },
      limit() { return b; }, maybeSingle() { return Promise.resolve({ data: rows[0] || null, error: null }); }, single() { return Promise.resolve({ data: rows[0] || null, error: rows[0] ? null : { message: 'none' } }); },
      then(res, rej) { return Promise.resolve({ data: rows, error: null }).then(res, rej); },
    };
    return b;
  } };
}
const base = () => ({
  journal_entries: [{ id: 'je1', community_id: 'c', reference: 'JE-2026-01032', status: 'posted', source_reference: 'bank:L1' }, { id: 'jc', community_id: 'c', reference: 'JE-2026-01100', status: 'posted', source_reference: 'katje' }],
  journal_entry_corrections: [{ corrected_je_id: 'je1', correcting_je_id: 'jc' }],
  journal_entry_lines: [{ journal_entry_id: 'je1', account_id: 'cash', debit_cents: 0, credit_cents: 96434 }, { journal_entry_id: 'je1', account_id: 'exp', debit_cents: 96434, credit_cents: 0 },
    { journal_entry_id: 'jc', account_id: 'cash', debit_cents: 96434, credit_cents: 0 }, { journal_entry_id: 'jc', account_id: 'exp', debit_cents: 0, credit_cents: 96434 }],
  ap_payments: [], ap_invoices: [], bank_statement_imports: [{ id: 'imp', bank_account_id: 'ba' }], bank_accounts: [{ id: 'ba', gl_account_number: '1000', account_name: 'Operating' }],
  chart_of_accounts: [{ id: 'cash', community_id: 'c', account_number: '1000' }],
});

(async () => {
  check('a linked correction netting to zero on the cash account offsets the entry', await offsetOnAccount(stub(base()), 'je1', 'cash'));
  const partial = base(); partial.journal_entry_lines[2].debit_cents = 50000;
  check('a correction that does not net to zero on the cash account does not', !(await offsetOnAccount(stub(partial), 'je1', 'cash')));
  const other = base(); other.journal_entry_lines[2].account_id = 'cash2';
  check('a correction that offsets on another account does not count for this cash account', !(await offsetOnAccount(stub(other), 'je1', 'cash')));
  const none = base(); none.journal_entry_corrections = [];
  check('an entry with no partner still records the bank line', !(await offsetOnAccount(stub(none), 'je1', 'cash')));
  const rev = base(); rev.journal_entry_corrections = []; rev.journal_entries[1].reverses_je_id = 'je1';
  check('a posted reversal (reverses_je_id) netting to zero offsets the entry', await offsetOnAccount(stub(rev), 'je1', 'cash'));
  const vd = base(); vd.journal_entry_corrections = []; vd.journal_entries[0].status = 'voided'; vd.journal_entries[0].void_reversal_je_id = 'jc';
  check('a void with its reversal offsets the entry', await offsetOnAccount(stub(vd), 'je1', 'cash'));

  const bill = { id: 'b1', community_id: 'c', vendor_id: 'v', vendors: { name: 'Vendor A' }, vendor_invoice_number: 'INV-1001', total_cents: 96434, amount_paid_cents: 0, status: 'awaiting_approval', posting_journal_entry_id: null };
  const line = { id: 'L1', posting_date: '2026-09-24', amount_cents: -96434, description: 'POS VENDOR A', bank_statement_import_id: 'imp' };
  check('draftFacts: the corrected card entry no longer marks the bank line recorded', (await AD.draftFacts(stub(base()), bill, line)).lineRecorded === null);
  check('draftFacts: without the correction the bank line is still recorded', (await AD.draftFacts(stub(none), bill, line)).lineRecorded === 'JE-2026-01032');
  check('the bank\'s signature / PIN card purchase format is a card purchase', AD.isCardLine({ description: 'XX9240 DDA PURCHASESIG 09/22 09:47 VENDOR HOUSTON TX' }) && AD.isCardLine({ description: 'DDA PURCHASEPIN 10/01 STORE' }) && !AD.isCardLine({ description: 'ACH DEBIT UTILITY' }));
  // A standing recording of a debit-card draft is paid from the CARD account (the bank line's own bank
  // account), never the community's operating cash (2026-11-29: two card bills once credited 1000).
  {
    const T = base();
    T.journal_entries = []; T.journal_entry_corrections = [];
    T.bank_accounts = [{ id: 'ba', community_id: 'c', gl_account_number: '1000', account_name: 'Operating' }, { id: 'card', community_id: 'c', gl_account_number: '1010', account_name: 'Debit card' }];
    T.bank_statement_imports = [{ id: 'imp', bank_account_id: 'ba' }, { id: 'impc', bank_account_id: 'card' }];
    T.chart_of_accounts.push({ id: 'cardgl', community_id: 'c', account_number: '1010' });
    T.ap_invoices = [{ id: 'b1', community_id: 'c', vendor_id: 'v', vendors: { name: 'Vendor A' }, vendor_invoice_number: 'INV-2001', total_cents: 22725, amount_paid_cents: 0, status: 'approved', posting_journal_entry_id: null }];
    T.bank_statement_transactions = [{ id: 'LC', posting_date: '2026-10-03', amount_cents: -22725, description: 'DDA PURCHASESIG 10/02 STORE', bank_statement_import_id: 'impc' },
      { id: 'LX', posting_date: '2026-10-03', amount_cents: -22725, description: 'DDA PURCHASESIG 10/02 STORE', bank_statement_import_id: null }];
    T.communities = [{ id: 'c', name: 'Test', management_status: 'active', books_of_record: 'trusted', financials_active: true }];
    const sb = stub(T); sb.rpc = async () => ({ data: 'fp', error: null });
    const paid = [];
    const ctx = { supabase: sb, recordPayment: async (o) => { paid.push(o); return { payment: { id: 'p1', posting_journal_entry_id: 'je9' } }; } };
    const actor = 'ai-team:emma under standing authority 11111111-2222-4333-8444-555555555555';
    const out = await AD.executeStanding(ctx, { items: [{ invoice_id: 'b1', bank_transaction_id: 'LC', fingerprint: 'fp', amount_cents: 22725, posting_date: '2026-10-03', mode: 'record' }], actor });
    check('a card-account draft is recorded against the card bank account (its GL 1010), not operating cash', out.recorded === 1 && paid.length === 1 && paid[0].bank_account_id === 'card', JSON.stringify({ out, paid }));
    const out2 = await AD.executeStanding(ctx, { items: [{ invoice_id: 'b1', bank_transaction_id: 'LX', fingerprint: 'fp', amount_cents: 22725, posting_date: '2026-10-03', mode: 'record' }], actor });
    check('a bank line with no bank account is refused (never defaults to operating cash)', out2.failed === 1 && paid.length === 1 && /no bank account/.test(out2.results[0].error), JSON.stringify(out2));
  }
  {
    const src = require('fs').readFileSync(require('path').join(__dirname, '../lib/accounting/ap_engine.js'), 'utf8');
    check('ap_engine.recordPayment: a named bank account never falls back to operating cash', /never falls back to Operating Cash/.test(src) && /bank_account_not_in_community/.test(src));
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
