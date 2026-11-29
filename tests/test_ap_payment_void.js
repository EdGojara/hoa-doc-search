// tests/test_ap_payment_void.js — voiding a recorded ACH / automatic-draft payment through the engine
// (lib/accounting/ap_payment_void, 2026-11-29). Offline: a PostgREST stand-in and a stub engine void.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost'; process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const { voidPayment } = require('../lib/accounting/ap_payment_void');
let pass = 0, fail = 0;
const check = (n, c, x = '') => { if (c) { pass++; console.log('  ok  ', n); } else { fail++; console.log('  FAIL', n, x); } };

function stub(T, { closedThrough = null, closeErr = null } = {}) {
  const calls = { rpc: [], updates: [] };
  const sb = {
    calls,
    rpc(name, args) { calls.rpc.push([name, args]); if (name === 'close_closed_through') return Promise.resolve(closeErr ? { data: null, error: closeErr } : { data: closedThrough, error: null }); return Promise.resolve({ data: { invoice_id: args.p_invoice, status: 'approved' }, error: null }); },
    from(t) {
      let rows = (T[t] || []).slice(); let patch = null;
      const get = (r, k) => k.split('.').reduce((o, p) => (o == null ? o : o[p]), r);
      const b = {
        select() { return b; }, limit() { return b; },
        update(p) { patch = p; return b; },
        eq(k, v) { rows = rows.filter((r) => get(r, k) === v); return b; }, neq(k, v) { rows = rows.filter((r) => get(r, k) !== v); return b; },
        then(res, rej) { if (patch) { for (const r of rows) Object.assign(r, patch); calls.updates.push([t, patch, rows.map((r) => r.id)]); } return Promise.resolve({ data: rows, error: null }).then(res, rej); },
      };
      return b;
    },
  };
  return sb;
}
const world = () => ({
  ap_payments: [{ id: 'p1', community_id: 'c', status: 'completed', payment_method: 'ach', posting_journal_entry_id: 'je1', amount_cents: 1000 }],
  journal_entries: [{ id: 'je1', reference: 'JE-2026-00900', posting_date: '2026-10-20', status: 'posted' }],
  bank_reconciliation_items: [],
  ap_payment_applications: [{ payment_id: 'p1', invoice_id: 'inv1' }, { payment_id: 'p1', invoice_id: 'inv2' }],
});
const engine = () => { const seen = []; const V = async (o) => { seen.push(o); return { reversal_entry: { reference: 'JE-2026-00950' } }; }; V.seen = seen; return V; };

(async () => {
  {
    const T = world(); const sb = stub(T, { closedThrough: '2026-09-30' }); const V = engine();
    const out = await voidPayment(sb, { payment_id: 'p1', reason: 'recorded at the wrong amount', actor: 'ai-team:emma', voidJE: V, today: '2026-11-29' });
    check('the payment entry is reversed through the engine, dated its own (open) month', V.seen.length === 1 && V.seen[0].journal_entry_id === 'je1' && V.seen[0].reversal_date === '2026-10-20', JSON.stringify(V.seen));
    check('the payment is marked voided with the reason and actor', T.ap_payments[0].status === 'voided' && /wrong amount.*ai-team:emma/.test(T.ap_payments[0].voided_reason));
    check('every bill it paid is reopened from the subsidiary ledger', JSON.stringify(sb.calls.rpc.filter((c) => c[0] === 'gl_ap_reconcile_invoice').map((c) => c[1].p_invoice)) === '["inv1","inv2"]');
    check('the result names the reversal', out.voided && out.reversal_reference === 'JE-2026-00950');
    const again = await voidPayment(sb, { payment_id: 'p1', reason: 'recorded at the wrong amount', voidJE: V });
    check('a second void is a no-op (nothing reversed twice)', again.already_voided && V.seen.length === 1);
  }
  {
    const T = world(); T.journal_entries[0].posting_date = '2026-09-10'; const V = engine();
    await voidPayment(stub(T, { closedThrough: '2026-09-30' }), { payment_id: 'p1', reason: 'recorded at the wrong amount', voidJE: V, today: '2026-11-29' });
    check('an entry in a closed month (not matched to a reconciled line) reverses today', V.seen[0].reversal_date === '2026-11-29');
  }
  {
    const T = world(); T.journal_entries[0].posting_date = '2026-09-10';
    T.bank_reconciliation_items = [{ id: 'i1', gl_ref: 'JE-2026-00900', category: 'matched', bank_reconciliations: { period_end: '2026-09-30', status: 'reconciled', community_id: 'c' } }];
    const V = engine(); let err = null;
    try { await voidPayment(stub(T, { closedThrough: '2026-09-30' }), { payment_id: 'p1', reason: 'recorded at the wrong amount', voidJE: V }); } catch (e) { err = e; }
    check('matched to a reconciled bank line in a closed month: refused, nothing changes', err && err.code === 'period_closed' && !V.seen.length && T.ap_payments[0].status === 'completed', err && err.message);
    const other = world(); other.bank_reconciliation_items = [{ ...T.bank_reconciliation_items[0], bank_reconciliations: { ...T.bank_reconciliation_items[0].bank_reconciliations, community_id: 'other' } }];
    const V2 = engine(); await voidPayment(stub(other, { closedThrough: '2026-09-30' }), { payment_id: 'p1', reason: 'recorded at the wrong amount', voidJE: V2 });
    check('the same reference in another community\'s reconciliation does not block', V2.seen.length === 1);
    const open = world(); open.bank_reconciliation_items = [{ ...T.bank_reconciliation_items[0], bank_reconciliations: { period_end: '2026-10-31', status: 'in_progress', community_id: 'c' } }];
    const V3 = engine(); await voidPayment(stub(open, { closedThrough: '2026-09-30' }), { payment_id: 'p1', reason: 'recorded at the wrong amount', voidJE: V3 });
    check('matched in an open month: allowed (that month re-reconciles)', V3.seen.length === 1);
  }
  {
    const T = world(); T.ap_payments[0].payment_method = 'check'; let err = null;
    try { await voidPayment(stub(T), { payment_id: 'p1', reason: 'recorded at the wrong amount', voidJE: engine() }); } catch (e) { err = e; }
    check('a check payment is refused here (voided from the check register)', err && err.code === 'invalid_state');
    let e2 = null; try { await voidPayment(stub(world()), { payment_id: 'p1', reason: 'x', voidJE: engine() }); } catch (e) { e2 = e; }
    check('a reason is required', e2 && e2.code === 'invalid_input');
    let e3 = null; try { await voidPayment(stub(world()), { payment_id: 'nope', reason: 'recorded at the wrong amount', voidJE: engine() }); } catch (e) { e3 = e; }
    check('an unknown payment is not_found', e3 && e3.code === 'not_found');
    let e4 = null; const T4 = world(); const V4 = engine();
    try { await voidPayment(stub(T4, { closeErr: { code: '57014', message: 'timeout' } }), { payment_id: 'p1', reason: 'recorded at the wrong amount', voidJE: V4 }); } catch (e) { e4 = e; }
    check('an unreadable close date fails closed (nothing reversed)', e4 && !V4.seen.length && T4.ap_payments[0].status === 'completed');
  }
  {
    const T = world(); const V = async () => { throw new Error('already_voided'); }; const sb = stub(T);
    const out = await voidPayment(sb, { payment_id: 'p1', reason: 'recorded at the wrong amount', voidJE: V });
    check('an entry a prior partial run already reversed: the rest of the void completes', out.voided && T.ap_payments[0].status === 'voided' && sb.calls.rpc.filter((c) => c[0] === 'gl_ap_reconcile_invoice').length === 2);
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
