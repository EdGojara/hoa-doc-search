// ============================================================================
// lib/banking/kat_events.js  (Ed 2026-12-01)
// ----------------------------------------------------------------------------
// The data events that wake Kat, shared by every upload and recording path, so no
// path silently skips her (before 12/1 only one of three statement upload routes did):
//
//   afterStatementImported  a bank statement was stored (Bank Rec upload, Statement
//                           Tracker upload or smart upload): Kat prepares (or
//                           re-prepares a blocked) reconciliation for that month and
//                           the Positive Pay watch runs.
//   afterReceiptsRecorded   homeowner receipts were recorded (a check recorded, payout
//                           contents ingested): every interest run waiting on the payment
//                           history is re-checked with its own gate, and a bank
//                           reconciliation run blocked or held for the month is re-prepared
//                           so the new receipts are proposed.
//
// Best-effort: the upload or recording is already saved, so a failure here is returned
// and logged, never turned into a failed upload. Preparation only: nothing approves or posts.
// ============================================================================

async function afterStatementImported(supabase, { bank_account_id, statement_period_end }) {
  const out = {};
  try { out.reconciliation = await require('../accounting/monthly_runs').onStatementImported(supabase, { bank_account_id, statement_period_end }); }
  catch (e) { console.error('[kat_events] reconciliation after statement import failed:', e.message); out.reconciliation = { status: 'failed', error: e.message }; }
  try { out.positive_pay = await require('./positive_pay_watch').tick({ supabase }); }
  catch (e) { console.error('[kat_events] Positive Pay check after statement import failed:', e.message); out.positive_pay = { status: 'failed' }; }
  return out;
}

async function afterReceiptsRecorded(supabase, { community_id, source = 'homeowner receipts were recorded', period_months = [] } = {}) {
  if (!community_id) return { status: 'skipped', reason: 'no community' };
  const M = require('../accounting/monthly_runs');
  const out = {};
  // Bank reconciliation runs for the month that could not finish (blocked or held): re-prepare so the receipts are proposed.
  try {
    let q = supabase.from('accounting_runs').select('id, status, period_month, exceptions').eq('community_id', community_id).eq('process', 'bank_reconciliation').in('status', ['prepared', 'held']);
    if (period_months.length) q = q.in('period_month', period_months);
    const { data: runs, error } = await q.limit(20);
    if (error) throw error;
    out.bank_reconciliations = [];
    for (const r of runs || []) {
      const blocked = r.status === 'held' || (r.exceptions || []).some((e) => e.severity === 'blocking');
      if (!blocked) continue;
      try { const x = await M.refresh(supabase, { run_id: r.id, requested_by: source, by: M.KAT_EVENT }); out.bank_reconciliations.push({ from: r.id, to: x.run && x.run.id, status: x.run && x.run.status }); }
      catch (e) { out.bank_reconciliations.push({ from: r.id, error: e.message }); }
    }
  } catch (e) { console.error('[kat_events] bank reconciliation refresh after receipts failed:', e.message); out.bank_reconciliations = { error: e.message }; }
  try { out.interest = await M.onReceiptsRecorded(supabase, { community_id, source }); }
  catch (e) { console.error('[kat_events] interest wake after receipts failed:', e.message); out.interest = { error: e.message }; }
  return out;
}

module.exports = { afterStatementImported, afterReceiptsRecorded };
