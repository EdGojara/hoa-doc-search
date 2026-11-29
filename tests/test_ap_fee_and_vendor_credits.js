// tests/test_ap_fee_and_vendor_credits.js — (1) the convenience-fee guard decides from structured state only
// (ap_invoices.convenience_fee_cents, posted convfee entries), never from the notes; (2) vendor credits are
// recorded with evidence and applied to a bill through the engine (2026-11-29, migration 608). Offline.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost'; process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const FEE = require('../lib/ap/add_convenience_fee');
const VC = require('../lib/accounting/ap_vendor_credits');
let pass = 0, fail = 0;
const check = (n, c, x = '') => { if (c) { pass++; console.log('  ok  ', n); } else { fail++; console.log('  FAIL', n, x); } };

function stub(T) {
  const writes = [];
  return { writes, rpc: async () => ({ data: null, error: null }), from(t) {
    let rows = (T[t] || []).slice(); let patch = null; let ins = null;
    const b = {
      select() { return b; }, order() { return b; }, limit() { return b; },
      eq(k, v) { rows = rows.filter((r) => r[k] === v); return b; }, neq(k, v) { rows = rows.filter((r) => r[k] !== v); return b; }, ilike() { return b; },
      update(p) { patch = p; return b; }, insert(r) { ins = r; return b; },
      maybeSingle() { return b.then((x) => ({ data: (x.data || [])[0] || null, error: x.error })); }, single() { return b.then((x) => ({ data: Array.isArray(x.data) ? x.data[0] : x.data, error: x.error })); },
      then(res, rej) {
        if (patch) { for (const r of rows) Object.assign(r, patch); writes.push([t, 'update', patch]); }
        if (ins) { const row = { id: `new-${t}`, ...ins }; (T[t] = T[t] || []).push(row); writes.push([t, 'insert', ins]); return Promise.resolve({ data: [row], error: null }).then(res, rej); }
        return Promise.resolve({ data: rows, error: null }).then(res, rej);
      },
    };
    return b;
  } };
}

(async () => {
  console.log('the convenience-fee guard reads structured state, never the notes');
  check('feeState: a recorded fee or a posted fee entry is "included"', FEE.feeState({ convenience_fee_cents: 100 }) === 'included' && FEE.feeState({ convenience_fee_cents: 0, fee_entries: 1 }) === 'included');
  check('feeState: 0 is "none"; NULL (recorded before 608) is "unknown"', FEE.feeState({ convenience_fee_cents: 0 }) === 'none' && FEE.feeState({ convenience_fee_cents: null }) === 'unknown');
  const bill = (o) => ({ ap_invoices: [{ id: 'b1', community_id: 'c', vendor_id: 'v', total_cents: 618420, subtotal_cents: 0, status: 'approved', notes: 'Convenience fee NOT applied: unconfirmed for this bill.', posting_journal_entry_id: null, coded_gl_account_id: null, invoice_date: '2026-09-01', vendor_invoice_number: 'INV-1', ...o }],
    journal_entries: [], vendors: [{ id: 'v', convenience_fee_cents: 100 }], ap_invoice_lines: [] });
  {
    const T = bill({ convenience_fee_cents: 0 }); const out = await FEE.addConvenienceFeeToInvoice(stub(T), { invoiceId: 'b1', by: 'Kat' });
    check('a note saying "Convenience fee NOT applied" no longer refuses the fee (state says none)', out.ok && !out.already && T.ap_invoices[0].total_cents === 618520 && T.ap_invoices[0].convenience_fee_cents === 100, JSON.stringify(out));
  }
  {
    const T = bill({ convenience_fee_cents: 0, notes: 'Added $1.00 MUD convenience fee (vendor setting) — folded into the bill total.' });
    const out = await FEE.addConvenienceFeeToInvoice(stub(T), { invoiceId: 'b1', by: 'Kat' });
    check('a note that claims the fee was added does not decide it either (state says none: added)', out.ok && !out.already && T.ap_invoices[0].total_cents === 618520);
  }
  {
    const T = bill({ convenience_fee_cents: 100, notes: '' }); const out = await FEE.addConvenienceFeeToInvoice(stub(T), { invoiceId: 'b1', by: 'Kat' });
    check('a recorded fee: already, nothing changes', out.ok && out.already && T.ap_invoices[0].total_cents === 618420);
  }
  {
    const T = bill({ convenience_fee_cents: 0 }); T.journal_entries.push({ id: 'jf', community_id: 'c', source_reference: 'convfee:b1', status: 'posted' });
    const out = await FEE.addConvenienceFeeToInvoice(stub(T), { invoiceId: 'b1', by: 'Kat' });
    check('a posted fee entry: already, nothing changes', out.ok && out.already && T.ap_invoices[0].total_cents === 618420);
  }
  {
    const T = bill({ convenience_fee_cents: null }); const out = await FEE.addConvenienceFeeToInvoice(stub(T), { invoiceId: 'b1', by: 'Kat' });
    check('a bill recorded before 608 (not tracked) is refused without a confirmation and evidence', !out.ok && /confirm the fee is not already in its total/.test(out.error) && T.ap_invoices[0].total_cents === 618420);
    const out2 = await FEE.addConvenienceFeeToInvoice(stub(T), { invoiceId: 'b1', by: 'Kat', confirmNotIncluded: true, evidence: 'district statement: bill amount excludes the fee' });
    check('...and added once confirmed, the confirmation and evidence recorded on the bill', out2.ok && T.ap_invoices[0].total_cents === 618520 && T.ap_invoices[0].convenience_fee_cents === 100 && /Confirmed not already in the total: district statement/.test(T.ap_invoices[0].notes));
  }
  {
    const src = require('fs').readFileSync(require('path').join(__dirname, '../lib/ap/add_convenience_fee.js'), 'utf8');
    check('the guard has no text test on the notes', !/FEE_MARKER|notes\s*&&\s*\/convenience/i.test(src));
  }

  console.log('vendor credits: recorded with evidence, applied through the engine');
  const base = { community_id: 'c', vendor_id: 'v', credit_reference: 'CR-1', credit_date: '2026-09-01', amount_cents: 3240, credit_account_id: 'exp', reason: 'prior credit netted on this bill', evidence: { statement: 'district statement' }, actor_name: 'Emma' };
  check('a valid credit row', VC.vendorCreditRow(base).amount_cents === 3240);
  for (const [n, o, re] of [['no evidence', { evidence: {} }, /evidence/], ['no reason', { reason: 'x' }, /reason/], ['a non-positive amount', { amount_cents: 0 }, /positive/], ['no reference', { credit_reference: ' ' }, /reference/], ['no actor', { actor_name: '' }, /records/]]) {
    let e = null; try { VC.vendorCreditRow({ ...base, ...o }); } catch (x) { e = x; } check(`refused: ${n}`, e && e.code === 'invalid_input' && re.test(e.message), e && e.message);
  }
  const credit = { id: 'cr', community_id: 'c', vendor_id: 'v', amount_cents: 3240, credit_reference: 'CR-1', credit_account_id: 'exp' };
  const openBill = { id: 'b1', community_id: 'c', vendor_id: 'v', total_cents: 621660, amount_paid_cents: 0, status: 'approved', posting_journal_entry_id: 'jb', vendor_invoice_number: 'INV-1' };
  check('applicationProblems: none for a valid application', VC.applicationProblems({ credit, used_cents: 0, bill: openBill, amount_cents: 3240 }).length === 0);
  check('applicationProblems: beyond the credit', VC.applicationProblems({ credit, used_cents: 3000, bill: openBill, amount_cents: 3240 }).some((p) => /credit has 240/.test(p)));
  check('applicationProblems: another vendor', VC.applicationProblems({ credit, used_cents: 0, bill: { ...openBill, vendor_id: 'w' }, amount_cents: 3240 }).some((p) => /same community and vendor/.test(p)));
  check('applicationProblems: an unposted or paid bill', VC.applicationProblems({ credit, used_cents: 0, bill: { ...openBill, posting_journal_entry_id: null }, amount_cents: 1 }).some((p) => /not posted/.test(p)) && VC.applicationProblems({ credit, used_cents: 0, bill: { ...openBill, status: 'paid' }, amount_cents: 1 }).some((p) => /paid/.test(p)));
  {
    const T = { ap_vendor_credits: [credit], ap_invoices: [openBill], ap_payments: [], chart_of_accounts: [{ id: 'ap', community_id: 'c', account_number: '2000' }] };
    const seen = [];
    const out = await VC.applyVendorCredit(stub(T), { vendor_credit_id: 'cr', invoice_id: 'b1', amount_cents: 3240, posting_date: '2026-09-10', actor: 'ai-team:emma', reason: 'district netted the prior credit', evidence: { draft: 'bank line 9/10' },
      postJE: async (o) => { seen.push(o); return { entry: { id: 'je1', reference: 'JE-2026-01200' } }; }, controlAccountsFn: async () => new Map([['ap', { position: 'ap' }]]) });
    const o = seen[0] || {};
    check('one engine entry: Dr AP naming the bill / Cr the credit\'s account, by the amount', o.lines && o.lines[0].account_id === 'ap' && o.lines[0].debit_cents === 3240 && o.lines[0].ap_invoice_id === 'b1' && o.lines[1].account_id === 'exp' && o.lines[1].credit_cents === 3240, JSON.stringify(o.lines));
    check('...applying it to the bill and writing the vendor_credit payment and its application in the same transaction', o.ap && o.ap.apply[0].applied_cents === 3240 && o.ap.after_inserts[0].row.payment_method === 'vendor_credit' && o.ap.after_inserts[0].row.vendor_credit_id === 'cr' && o.ap.after_inserts[0].row.posting_journal_entry_id === '$JE' && o.ap.after_inserts[1].table === 'ap_payment_applications');
    check('the result names the entry and the credit left', out.applied && out.reference === 'JE-2026-01200' && out.credit_left_cents === 0);
    let e = null; try { await VC.applyVendorCredit(stub(T), { vendor_credit_id: 'cr', invoice_id: 'b1', amount_cents: 3240, posting_date: '2026-09-10', actor: 'x', reason: 'district netted the prior credit', evidence: {}, postJE: async () => ({}) }); } catch (x) { e = x; }
    check('an application without evidence is refused', e && /evidence/.test(e.message));
    let e2 = null; try { await VC.applyVendorCredit(stub(T), { vendor_credit_id: 'cr', invoice_id: 'b1', amount_cents: 3240, posting_date: '2026-09-10', actor: 'x', reason: 'district netted the prior credit', evidence: { a: 1 }, postJE: async () => ({}), controlAccountsFn: async () => new Map() }); } catch (x) { e2 = x; }
    check('without the AP control account on the engine, it is refused (never posted outside the engine)', e2 && /posting engine/.test(e2.message));
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
