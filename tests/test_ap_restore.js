// tests/test_ap_restore.js — restore a bill voided in error, and attach a payment already in the GL (migration 610).
// Offline: the pure date rule, the engine payload, and every refusal. The database side is the 599 e2e (610 block).
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost'; process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const R = require('../lib/accounting/ap_restore');
let pass = 0, fail = 0;
const check = (n, c, x = '') => { if (c) { pass++; console.log('  ok  ', n); } else { fail++; console.log('  FAIL', n, x); } };

function stub(T, rpc = null) {
  return { rpc: rpc || (async () => ({ data: { payment_id: 'p1', posted: false }, error: null })), from(t) {
    let rows = (T[t] || []).slice();
    const b = { select() { return b; }, limit() { return b; }, order() { return b; },
      eq(k, v) { rows = rows.filter((r) => r[k] === v); return b; }, neq(k, v) { rows = rows.filter((r) => r[k] !== v); return b; },
      gte(k, v) { rows = rows.filter((r) => String(r[k]) >= v); return b; }, lte(k, v) { rows = rows.filter((r) => String(r[k]) <= v); return b; },
      maybeSingle() { return Promise.resolve({ data: rows[0] || null, error: null }); },
      then(res, rej) { return Promise.resolve({ data: rows, error: null }).then(res, rej); } };
    return b;
  } };
}

(async () => {
  console.log('dates');
  check('a bill dated before the cutover posts at the cutover, prior-period through the day before', JSON.stringify(R.restoreDates({ invoice_date: '2026-07-08', cutover: '2026-08-01' })) === JSON.stringify({ posting_date: '2026-08-01', prior_period_through: '2026-07-31' }));
  check('a bill after the cutover posts on its own date, no flag', JSON.stringify(R.restoreDates({ invoice_date: '2026-09-04', cutover: '2026-08-01' })) === JSON.stringify({ posting_date: '2026-09-04', prior_period_through: null }));
  let e = null; try { R.restoreDates({ invoice_date: '2026-07-08', cutover: '2026-08-01', posting_date: '2026-07-31' }); } catch (x) { e = x; }
  check('an explicit posting date before the cutover is refused', e && /books begin/.test(e.message));

  console.log('restore');
  const T = () => ({
    ap_invoices: [{ id: 'b17112', community_id: 'cg', vendor_id: 'v', vendor_invoice_number: '17112', invoice_date: '2026-07-08', total_cents: 616478, amount_paid_cents: 0, status: 'voided', voided_at: '2026-07-30T00:00:00Z', voided_reason: 'Duplicate', posting_journal_entry_id: 'je163', coded_gl_account_id: 'land' }],
    ap_invoice_lines: [], chart_of_accounts: [{ id: 'ap', community_id: 'cg', account_number: '2000' }], journal_entries: [{ id: 'je163', status: 'voided', reference: 'JE-2026-00163' }],
    communities: [{ id: 'cg', gl_cutover_date: '2026-08-01' }],
  });
  const seen = []; const postJE = async (o) => { seen.push(o); return { entry: { id: 'jeR', reference: 'JE-2026-01300' } }; };
  const args = { invoice_id: 'b17112', actor: 'ai-team:amanda', reason: 'voided in error as a duplicate; no original exists and the vendor sent a past-due notice', evidence: { notice: 'past-due notice 11/2026', original_search: 'none' }, postJE };
  const out = await R.restoreVoidedInvoice(stub(T()), args);
  const o = seen[0] || {};
  check('one engine entry: Dr the bill\'s expense / Cr AP naming the same invoice, at the cutover, prior-period through 7/31', o.posting_date === '2026-08-01' && o.prior_period_through === '2026-07-31'
    && o.lines[0].account_id === 'land' && o.lines[0].debit_cents === 616478 && o.lines[1].account_id === 'ap' && o.lines[1].credit_cents === 616478 && o.lines[1].ap_invoice_id === 'b17112', JSON.stringify(o).slice(0, 600));
  check('the same transaction re-opens the invoice and records the restoration linked to the void', o.ap.updates[0].set.status === 'awaiting_approval' && o.ap.updates[0].set.posting_journal_entry_id === '$JE'
    && o.ap.after_inserts[0].table === 'ap_invoice_restorations' && o.ap.after_inserts[0].row.voided_journal_entry_id === 'je163' && o.ap.after_inserts[0].row.voided_reason === 'Duplicate' && o.ap.after_inserts[0].row.evidence.notice);
  check('the result names the new entry and the void it reverses', out.restored && out.reference === 'JE-2026-01300' && out.voided_entry === 'JE-2026-00163');
  const refuse = async (name, mut, re) => { const t = T(); mut(t); let x = null; try { await R.restoreVoidedInvoice(stub(t), args); } catch (err) { x = err; } check(name, x && re.test(x.message), x && x.message); };
  await refuse('a bill that is not voided is refused', (t) => { t.ap_invoices[0].status = 'approved'; }, /not voided/);
  await refuse('a paid bill is refused', (t) => { t.ap_invoices[0].amount_paid_cents = 100; }, /paid bill/);
  await refuse('a live bill of the same vendor and amount nearby: refused (the void may have been right)', (t) => { t.ap_invoices.push({ ...t.ap_invoices[0], id: 'twin', vendor_invoice_number: '17112-A', status: 'approved', invoice_date: '2026-07-15' }); }, /void may have been right/);
  let x = null; try { await R.restoreVoidedInvoice(stub(T()), { ...args, evidence: {} }); } catch (err) { x = err; }
  check('no evidence: refused', x && /evidence/.test(x.message));

  console.log('attach');
  let got = null; const sb = stub({}, async (n, a) => { got = [n, a]; return { data: { payment_id: 'p1', posted: false, applications: a.p.applications }, error: null }; });
  const r = await R.attachExistingPayment(sb, { community_id: 'cg', journal_entry_line_id: 'l762', payment: { payment_method: 'check', check_number: '30' }, applications: [{ invoice_id: 'a', applied_cents: '21000' }, { invoice_id: 'b', applied_cents: 535000 }],
    actor: 'ai-team:amanda', reason: 'the bank reconciliation posted check 30 straight to AP', evidence: { bank_line: 'check 30' } });
  check('the attach goes to the database function with numeric amounts (it validates and posts nothing)', got[0] === 'gl_ap_attach_payment' && got[1].p.applications[0].applied_cents === 21000 && r.posted === false);
  let y = null; try { await R.attachExistingPayment(sb, { community_id: 'cg', journal_entry_line_id: 'l', applications: [{ invoice_id: 'a', applied_cents: 1 }], actor: 'x', reason: 'xxxxxxxxxxxx', evidence: {} }); } catch (err) { y = err; }
  check('no evidence: refused before the database', y && /evidence/.test(y.message));
  const sbe = stub({}, async () => ({ data: null, error: { message: 'the applications total 556000 cents; the payment line is 585856 cents (they must be equal)' } }));
  let z = null; try { await R.attachExistingPayment(sbe, { community_id: 'cg', journal_entry_line_id: 'l', applications: [{ invoice_id: 'a', applied_cents: 1 }], actor: 'x', reason: 'xxxxxxxxxxxx', evidence: { a: 1 } }); } catch (err) { z = err; }
  check('a database refusal comes back as invalid input (409 at the route)', z && z.code === 'invalid_input' && /must be equal/.test(z.message));
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
