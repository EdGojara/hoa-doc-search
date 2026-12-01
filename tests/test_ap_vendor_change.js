// ============================================================================
// tests/test_ap_vendor_change.js  (Ed 2026-12-01)
// ----------------------------------------------------------------------------
// A posted, unpaid bill moved to the right vendor (an Amazon order booked to its
// marketplace seller) by reversal + an identical replacement naming the vendor:
//   one live accrual afterwards; same amount, accounts and lines; status kept;
//   vendor changed on the bill and on every replacement line; the old entry voided
//   and reversed; net GL effect $0; AP subledger = GL; repeat-safe; a paid bill
//   refused; the correction recorded as ap_vendor_change. Synthetic fixtures,
//   in-memory ledger.
// ============================================================================
require('dotenv').config({ quiet: true });
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const tests = []; const check = (n, fn) => tests.push([n, fn]);
const { changeBillVendor } = require('../lib/ap/vendor_change');

// ---- a tiny ledger: tables + the engine's behaviour, enough to observe the correction
function world({ paid = false } = {}) {
  const t = {
    ap_invoices: [{ id: 'bill', community_id: 'c', vendor_id: 'seller', vendors: { name: 'Example Seller Co' }, vendor_invoice_number: '111-2223334-4445556', invoice_date: '2026-11-02',
      total_cents: 7640, tax_cents: 582, amount_paid_cents: paid ? 7640 : 0, paid_at: paid ? '2026-11-05' : null, status: paid ? 'paid' : 'awaiting_approval', posting_journal_entry_id: 'je1',
      coded_gl_account_id: 'exp', source_document_id: 'doc', source_storage_path: 'ap_invoices/x.pdf', notes: 'Emma: loaded from email.' }],
    ap_invoice_lines: [
      { invoice_id: 'bill', line_number: 1, description: 'Holiday candy', amount_cents: 7058, gl_account_id: 'exp' },
      { invoice_id: 'bill', line_number: 2, description: 'Shipping & Handling', amount_cents: 699, gl_account_id: 'exp' },
      { invoice_id: 'bill', line_number: 3, description: 'Free Shipping', amount_cents: -699, gl_account_id: 'exp' },
      { invoice_id: 'bill', line_number: 4, description: 'Estimated tax', amount_cents: 582, gl_account_id: 'exp' }],
    ap_payment_applications: paid ? [{ invoice_id: 'bill', payment_id: 'p', applied_cents: 7640, ap_payments: { status: 'completed' } }] : [],
    vendors: [{ id: 'amazon', name: 'Amazon.com', is_active: true }, { id: 'seller', name: 'Example Seller Co', is_active: true }, { id: 'gone', name: 'Old Co', is_active: false }],
    journal_entries: [{ id: 'je1', status: 'posted', source_module: 'ap_invoice', source_reference: 'bill' }],
    journal_entry_lines: [
      { journal_entry_id: 'je1', account_id: 'exp', debit_cents: 7058, credit_cents: 0, vendor_id: 'seller' },
      { journal_entry_id: 'je1', account_id: 'exp', debit_cents: 699, credit_cents: 0, vendor_id: 'seller' },
      { journal_entry_id: 'je1', account_id: 'exp', debit_cents: 0, credit_cents: 699, vendor_id: 'seller' },
      { journal_entry_id: 'je1', account_id: 'exp', debit_cents: 582, credit_cents: 0, vendor_id: 'seller' },
      { journal_entry_id: 'je1', account_id: 'ap', debit_cents: 0, credit_cents: 7640, vendor_id: 'seller' }],
    corrections: [],
  };
  const db = { from(name) {
    const f = []; let patch = null;
    const rows = () => (t[name] || []).filter((r) => f.every((p) => p(r)));
    const q = {
      select() { return q; }, eq(c, v) { f.push((r) => r[c] === v); if (patch) { rows().forEach((r) => Object.assign(r, patch)); return Promise.resolve({ data: null, error: null }); } return q; },
      order() { return q; }, limit() { return q; },
      update(p) { patch = p; return q; },
      maybeSingle() { return Promise.resolve({ data: rows()[0] || null, error: null }); },
      then(res, rej) { return Promise.resolve({ data: rows(), error: null }).then(res, rej); },
    };
    return q;
  } };
  let n = 1;
  const deps = {
    livePostingsForInvoice: async () => false,
    assertCorrectionLogReady: async () => {},
    keptInvoiceState: require('../lib/accounting/correct_entry').keptInvoiceState,
    ensureInvoiceState: async () => null,
    recordCorrection: async (_s, r) => { t.corrections.push(r); return null; },
    // the engine: reversal of every line, original voided, an unpaid bill voided with it (migration 609)
    voidLiveEntry: async ({ journal_entry_id }) => {
      const id = `rev${++n}`;
      t.journal_entries.push({ id, status: 'posted', reverses_je_id: journal_entry_id });
      t.journal_entry_lines.filter((l) => l.journal_entry_id === journal_entry_id).forEach((l) => t.journal_entry_lines.push({ ...l, journal_entry_id: id, debit_cents: l.credit_cents, credit_cents: l.debit_cents }));
      Object.assign(t.journal_entries.find((j) => j.id === journal_entry_id), { status: 'voided', void_reversal_je_id: id });
      Object.assign(t.ap_invoices[0], { status: 'voided', posting_journal_entry_id: null });
      return { mode: 'voided', corrected_je_id: journal_entry_id, reversal_je_id: id, reversal_reference: id };
    },
    postAccrualForInvoice: async (a) => {
      const id = `je${++n}`;
      t.journal_entries.push({ id, status: 'posted', source_module: 'ap_invoice', source_reference: a.invoiceId });
      (a.glLines || []).forEach((l) => t.journal_entry_lines.push({ journal_entry_id: id, account_id: l.accountId, debit_cents: l.cents > 0 ? l.cents : 0, credit_cents: l.cents < 0 ? -l.cents : 0, vendor_id: a.vendorId }));
      t.journal_entry_lines.push({ journal_entry_id: id, account_id: 'ap', debit_cents: 0, credit_cents: a.totalCents, vendor_id: a.vendorId });
      Object.assign(t.ap_invoices[0], { posting_journal_entry_id: id, ...(a.invoiceSet || {}) });
      return id;
    },
  };
  // GL by account over entries that count (posted, or voided with its reversal posted)
  const gl = () => { const by = {}; for (const l of t.journal_entry_lines) { const j = t.journal_entries.find((x) => x.id === l.journal_entry_id); if (j.status === 'posted' || (j.status === 'voided' && j.void_reversal_je_id)) by[l.account_id] = (by[l.account_id] || 0) + l.debit_cents - l.credit_cents; } return by; };
  return { t, db, deps, gl };
}
const args = { invoice_id: 'bill', vendor_id: 'amazon', actor: 'Emma (AI payables)', reason: 'Amazon billed the order; the seller was booked in error', seller_note: 'Marketplace seller: Example Seller Co.' };

check('the bill moves to the right vendor with ONE live accrual, the same lines and amounts, status kept', async () => {
  const w = world(); const before = w.gl();
  const r = await changeBillVendor(w.db, args, w.deps);
  assert.strictEqual(r.changed, true);
  const bill = w.t.ap_invoices[0];
  assert.strictEqual(bill.vendor_id, 'amazon'); assert.strictEqual(bill.status, 'awaiting_approval'); assert.strictEqual(bill.total_cents, 7640);
  assert.strictEqual(bill.source_document_id, 'doc'); assert.ok(/Example Seller Co/.test(bill.notes) && /Amazon billed the order/.test(bill.notes));
  const live = w.t.journal_entries.filter((j) => j.source_module === 'ap_invoice' && j.source_reference === 'bill' && j.status === 'posted');
  assert.strictEqual(live.length, 1, 'exactly one live accrual');
  const rep = w.t.journal_entry_lines.filter((l) => l.journal_entry_id === live[0].id);
  assert.ok(rep.every((l) => l.vendor_id === 'amazon'), 'every replacement line names the new vendor');
  assert.deepStrictEqual(rep.map((l) => [l.account_id, l.debit_cents, l.credit_cents]), w.t.journal_entry_lines.filter((l) => l.journal_entry_id === 'je1').map((l) => [l.account_id, l.debit_cents, l.credit_cents]), 'identical lines');
  const old = w.t.journal_entries.find((j) => j.id === 'je1');
  assert.strictEqual(old.status, 'voided'); assert.ok(w.t.journal_entries.some((j) => j.reverses_je_id === 'je1' && j.status === 'posted'), 'the original is reversed, never deleted');
  assert.deepStrictEqual(w.gl(), before, 'net GL effect $0 on every account');
  assert.strictEqual(-w.gl().ap, bill.total_cents - bill.amount_paid_cents, 'AP subledger (the open bill) = GL AP');
  assert.strictEqual(w.t.corrections.length, 1); assert.strictEqual(w.t.corrections[0].kind, 'ap_vendor_change');
});
check('repeat-safe: a second run changes nothing and posts nothing', async () => {
  const w = world();
  await changeBillVendor(w.db, args, w.deps);
  const entries = w.t.journal_entries.length;
  const r = await changeBillVendor(w.db, args, w.deps);
  assert.strictEqual(r.unchanged, true); assert.strictEqual(w.t.journal_entries.length, entries); assert.strictEqual(w.t.corrections.length, 1);
});
check('a bill already moved by a record-only change still gets its posted lines corrected', async () => {
  const w = world(); Object.assign(w.t.ap_invoices[0], { vendor_id: 'amazon', vendors: { name: 'Amazon.com' } });
  const r = await changeBillVendor(w.db, args, w.deps);
  assert.strictEqual(r.changed, true);
  const live = w.t.journal_entries.filter((j) => j.source_reference === 'bill' && j.status === 'posted');
  assert.strictEqual(live.length, 1); assert.ok(w.t.journal_entry_lines.filter((l) => l.journal_entry_id === live[0].id).every((l) => l.vendor_id === 'amazon'));
});
check('a paid bill is refused, and nothing moves', async () => {
  const w = world({ paid: true }); const entries = w.t.journal_entries.length;
  await assert.rejects(changeBillVendor(w.db, args, w.deps), (e) => e.code === 'paid_bill');
  assert.strictEqual(w.t.journal_entries.length, entries); assert.strictEqual(w.t.ap_invoices[0].vendor_id, 'seller');
});
check('an inactive target vendor, a voided bill and a missing reason are refused', async () => {
  await assert.rejects(changeBillVendor(world().db, { ...args, vendor_id: 'gone' }, world().deps), (e) => e.code === 'vendor_inactive');
  const w = world(); w.t.ap_invoices[0].status = 'voided';
  await assert.rejects(changeBillVendor(w.db, args, w.deps), (e) => e.code === 'voided');
  await assert.rejects(changeBillVendor(world().db, { ...args, reason: 'x' }, world().deps), (e) => e.code === 'reason_required');
});
check('the correction log accepts the kind (code and migration 621 agree)', () => {
  assert.ok(require('../lib/accounting/correct_entry').CORRECTION_KINDS.includes('ap_vendor_change'));
  assert.ok(/'ap_vendor_change'/.test(fs.readFileSync(path.join(__dirname, '..', 'migrations/621_journal_entry_corrections_vendor_change.sql'), 'utf8')));
  assert.ok(/router\.post\('\/invoices\/:id\/vendor'/.test(fs.readFileSync(path.join(__dirname, '..', 'api/ap.js'), 'utf8')));
});

(async () => {
  let pass = 0, fail = 0;
  console.log('AP vendor change by reversal + identical replacement (Ed 2026-12-01)');
  for (const [n, fn] of tests) { try { await fn(); pass++; console.log('  ✓ ' + n); } catch (e) { fail++; console.log('  ✗ ' + n + '\n      ' + e.message); } }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
