// A bankruptcy trustee / plan payment is held for bankruptcy review; no reconciliation, sweep or
// standing recording clears it until the review is recorded on the receipt (Ed 2026-11-28).
const assert = require('assert');
const CR = require('../lib/payments/check_receipts');
const fake = (tables) => ({ from: (t) => { const q = { _t: t, select() { return q; }, eq() { return q; }, is() { return q; }, limit() { return Promise.resolve({ data: tables[t] || [], error: null }); } }; return q; } });
let pass = 0; let fail = 0;
const t = async (name, fn) => { try { await fn(); pass++; console.log('  ok  ', name); } catch (e) { fail++; console.log('  FAIL', name, '\n       ', e.message); } };
(async () => {
  await t('a Chapter 13 trustee payer is held', async () => {
    const r = await CR.bankruptcyHold(fake({}), { payer_name: 'JANE DOE, CHAPTER 13 TRUSTEE', property_id: 'p1' });
    assert(/^Bankruptcy review:/.test(r));
  });
  await t('a living-trust trustee is not a bankruptcy signal', async () => {
    assert.strictEqual(await CR.bankruptcyHold(fake({}), { payer_name: 'John Smith, Trustee of the Smith Family Trust', property_id: 'p1' }), null);
  });
  await t('an account in bankruptcy (enforcement state or collections) is held', async () => {
    assert(await CR.bankruptcyHold(fake({ property_enforcement_states: [{ state: 'in_bankruptcy' }] }), { payer_name: 'Owner', property_id: 'p1' }));
    assert(await CR.bankruptcyHold(fake({ ar_account_collections: [{ collection_status: 'bankruptcy' }] }), { payer_name: 'Owner', property_id: 'p1' }));
  });
  await t('an earlier bankruptcy hold survives a re-read', async () => {
    assert(await CR.bankruptcyHold(fake({}), { payer_name: 'Owner', exception_reason: 'Bankruptcy review: held 11/28' }));
  });
  await t('a recorded bankruptcy review lifts the hold', async () => {
    assert.strictEqual(await CR.bankruptcyHold(fake({ property_enforcement_states: [{ state: 'in_bankruptcy' }] }), { payer_name: 'CHAPTER 13 TRUSTEE', property_id: 'p1', extracted: { bankruptcy_review: { cleared_at: '2026-11-30', cleared_by: 'Ed' } } }), null);
  });
  await t('reconcileReceipt never re-matches a held bankruptcy receipt', async () => {
    const rc = { id: 'r1', status: 'exception', payer_name: 'CHAPTER 13 TRUSTEE', property_id: 'p1', exception_reason: 'Bankruptcy review: x' };
    const sb = { from: (tb) => { const q = { select() { return q; }, eq() { return q; }, is() { return q; }, single() { return Promise.resolve({ data: rc, error: null }); }, limit() { return Promise.resolve({ data: [], error: null }); }, update() { throw new Error('must not write'); } }; return q; } };
    const out = await CR.reconcileReceipt(sb, 'r1', { actor: 'test' });
    assert.strictEqual(out.status, 'held'); assert.strictEqual(out.changed, false);
  });
  console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
})();
