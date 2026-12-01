// ============================================================================
// tests/test_ap_debit_card_never_check.js  (Ed 2026-12-01)
// ----------------------------------------------------------------------------
// Amazon purchases are paid by the association's debit card. They are recorded
// as paid electronically, drawn on the debit-card account, and NEVER selected
// for a check run, even when the bill's own auto-draft flag was never set.
// Synthetic fixtures; in-memory database fakes only.
// ============================================================================
require('dotenv').config({ quiet: true });
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const tests = []; const check = (n, fn) => tests.push([n, fn]);
const src = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const C = require('../lib/ap/card_payments');

function memDb(tables) {
  return { from(t) {
    const f = []; let lim = 1e9;
    const rows = () => (tables[t] || []).filter((r) => f.every((p) => p(r))).slice(0, lim);
    const q = {
      select() { return q; }, eq(c, v) { f.push((r) => r[c] === v); return q; }, neq(c, v) { f.push((r) => r[c] !== v); return q; },
      in(c, vs) { f.push((r) => vs.includes(r[c])); return q; }, is() { return q; }, not() { return q; }, or() { return q; },
      order() { return q; }, limit(n) { lim = n; return q; }, range() { return q; },
      maybeSingle() { return Promise.resolve({ data: rows()[0] || null, error: null }); },
      single() { return Promise.resolve({ data: rows()[0] || null, error: null }); },
      then(res, rej) { return Promise.resolve({ data: rows(), error: null }).then(res, rej); },
    };
    return q;
  }, rpc: async () => ({ data: null, error: null }) };
}
function withDb(db, modPath, fn) {
  const sbPath = require.resolve('@supabase/supabase-js'); const mp = require.resolve(modPath);
  const saved = [require.cache[sbPath], require.cache[mp]];
  require.cache[sbPath] = { id: sbPath, filename: sbPath, loaded: true, exports: { createClient: () => db } };
  delete require.cache[mp];
  const restore = () => { if (saved[0]) require.cache[sbPath] = saved[0]; else delete require.cache[sbPath]; if (saved[1]) require.cache[mp] = saved[1]; else delete require.cache[mp]; };
  return Promise.resolve().then(() => fn(require(modPath))).finally(restore);
}

const C1 = 'c-1';
const bill = (over) => ({ id: 'b', community_id: C1, vendor_id: 'v', vendor_invoice_number: 'INV-1', invoice_date: '2026-11-02', total_cents: 5000, amount_paid_cents: 0, status: 'approved', is_ach_autopay: false, vendors: { id: 'v', name: 'Example Lawn Co' }, ...over });

check('an Amazon bill is paid electronically even when its auto-draft flag was never set', () => {
  assert.strictEqual(C.paidElectronically(bill({ vendors: { name: 'Amazon.com' } })), true);
  assert.strictEqual(C.paidElectronically(bill({ is_ach_autopay: true })), true);
  assert.strictEqual(C.paidElectronically(bill()), false, 'an ordinary vendor bill is still a check candidate');
});
check('the check-run list never offers an Amazon or debit-card bill', async () => {
  const db = memDb({ communities: [{ id: C1, name: 'Example HOA', management_status: 'active', books_of_record: 'trusted', financials_active: true }], ap_invoices: [
    bill({ id: 'amazon', vendor_invoice_number: '111-2223334-4445556', vendors: { name: 'Amazon.com' } }),
    bill({ id: 'draft', is_ach_autopay: true }),
    bill({ id: 'lawn' }),
  ] });
  await withDb(db, '../lib/accounting/check_run', async ({ listPayableInvoices }) => {
    const r = await listPayableInvoices({ community_id: C1 });
    const ids = (Array.isArray(r) ? r : (r.invoices || r.payable || [])).map((i) => i.id);
    assert.ok(!ids.includes('amazon'), 'Amazon bill offered for a check');
    assert.ok(!ids.includes('draft'), 'auto-draft bill offered for a check');
    assert.ok(ids.includes('lawn'), 'ordinary bill missing from the run');
  });
});
check('a check run refuses an Amazon bill even when the request names it directly', () => {
  const s = src('lib/accounting/check_run.js');
  assert.ok(/const valid = \(invs \|\| \[\]\)\.filter\(\(i\) => [^\n]*!paidElectronically\(i\)\);/.test(s));
  assert.ok(/const candidates = \(data \|\| \[\]\)\.filter\(\(i\) => balanceOf\(i\) > 0 && !paidElectronically\(i\)\);/.test(s));
});
check('intake records an Amazon order as paid electronically (record only), but never a reimbursement', () => {
  const s = src('lib/ap/intake.js');
  assert.ok(/const amazonCard = !reimbursementSource && /.test(s));
  assert.ok(/const isAch = !!\(vendorFlag \|\| textSaysAutoDraft \|\| amazonCard\);/.test(s));
});
check('a card payment with no account named draws on the one debit-card account, never a guess', () => {
  const accts = [{ id: 'op', account_nickname: 'Operating (...1111)' }, { id: 'card', account_nickname: 'Example Debit Card Account (...2222)' }, { id: 'res', account_nickname: 'Reserve' }];
  assert.strictEqual(C.cardAccountFor(accts).id, 'card');
  assert.strictEqual(C.cardAccountFor([...accts, { id: 'card2', account_nickname: 'Second debit card' }]), null, 'two card accounts: no guess');
  assert.strictEqual(C.cardAccountFor([{ id: 'x', account_nickname: 'Debit Card', is_active: false }]), null);
  assert.ok(C.isCardMethod('credit_card') && !C.isCardMethod('check') && !C.isCardMethod('ach'));
  assert.ok(/bank_account_id: bankAccountId,/.test(src('api/ap.js')), 'mark-paid passes the account to the engine');
});

(async () => {
  let pass = 0, fail = 0;
  console.log('Debit-card / Amazon bills are never a check (Ed 2026-12-01)');
  for (const [n, fn] of tests) { try { await fn(); pass++; console.log('  ✓ ' + n); } catch (e) { fail++; console.log('  ✗ ' + n + '\n      ' + e.message); } }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
