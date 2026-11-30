// ============================================================================
// lib/accounting/ap_payment_void.js  (2026-11-29)
// ----------------------------------------------------------------------------
// Void a recorded ACH / automatic-draft / card AP payment (a check is voided with check_run.voidCheck): the
// payment's entry is reversed through the engine (gl_void_entry: reversal, subsidiary detail and any line
// without detail reversed together), the payment is marked voided, and every bill it paid is reopened from the
// subsidiary ledger (gl_ap_reconcile_invoice). Refused when the payment's entry is matched to a bank line in a
// reconciliation of a CLOSED month (that month's reconciliation would no longer hold). Moves no money: it
// corrects how a payment that already left the bank was recorded (e.g. re-recorded at the drafted amount).
// ============================================================================
const day = (d) => String(d || '').slice(0, 10);
async function must(q, w) { const { data, error } = await q; if (error) throw new Error(`${w}: ${error.message}`); return data; }

async function voidPayment(supabase, { payment_id, reason, actor, voidJE = null, today = new Date().toISOString().slice(0, 10) }) {
  if (!payment_id) throw Object.assign(new Error('payment_id_required'), { code: 'invalid_input' });
  if (String(reason || '').trim().length < 5) throw Object.assign(new Error('a reason is required'), { code: 'invalid_input' });
  const pay = (await must(supabase.from('ap_payments').select('id, community_id, status, payment_method, posting_journal_entry_id, amount_cents').eq('id', payment_id).limit(1), 'payment'))[0];
  if (!pay) throw Object.assign(new Error('payment_not_found'), { code: 'not_found' });
  if (pay.status === 'voided') return { already_voided: true, payment_id };
  if (String(pay.payment_method || '').toLowerCase() === 'check') throw Object.assign(new Error('a check payment is voided from the check register (voidCheck)'), { code: 'invalid_state' });
  const je = pay.posting_journal_entry_id ? (await must(supabase.from('journal_entries').select('id, reference, posting_date, status').eq('id', pay.posting_journal_entry_id).limit(1), 'payment entry'))[0] : null;
  // matched to a bank line in a reconciliation of a closed month: refused
  let closedThrough = null;
  { // fail closed: an unreadable close date is never read as "nothing is closed" (the function absent = no close module yet)
    const { data, error } = await supabase.rpc('close_closed_through', { p_community: pay.community_id });
    if (error && error.code !== 'PGRST202' && error.code !== '42883') throw new Error(`close date: ${error.message}`);
    if (!error && data) closedThrough = day(data); }
  if (je && je.reference) {
    const items = await must(supabase.from('bank_reconciliation_items').select('id, category, reconciliation_id, bank_reconciliations!inner(period_end, status, community_id)').eq('gl_ref', je.reference).eq('bank_reconciliations.community_id', pay.community_id).eq('category', 'matched').limit(20), 'reconciliation matches');
    const locked = items.filter((i) => i.bank_reconciliations && i.bank_reconciliations.status !== 'voided' && closedThrough && day(i.bank_reconciliations.period_end) <= closedThrough);
    if (locked.length) throw Object.assign(new Error(`${je.reference} is matched to a bank line in the reconciliation of ${day(locked[0].bank_reconciliations.period_end)}, a closed month; reopen the month first`), { code: 'period_closed' });
  }
  let reversal = null;
  if (je && je.status === 'posted') {
    const V = voidJE || require('./posting').voidJournalEntry;
    // dated the payment's own date while its month is open, so the pair nets out in that month; otherwise today
    const date = closedThrough && day(je.posting_date) <= closedThrough ? today : day(je.posting_date);
    try {
      const r = await V({ journal_entry_id: je.id, reversal_date: date, void_reason: `AP payment voided: ${String(reason).trim()} (${actor || 'staff'})`.slice(0, 500) });
      reversal = r && r.reversal_entry ? r.reversal_entry.reference : null;
    } catch (e) { if (!(e && e.message === 'already_voided')) throw e; } // a prior partial run reversed it: finish the rest
  }
  await must(supabase.from('ap_payments').update({ status: 'voided', voided_at: new Date().toISOString(), voided_reason: `${String(reason).trim()} (${actor || 'staff'})`.slice(0, 500) }).eq('id', pay.id).neq('status', 'voided').select('id'), 'mark payment voided');
  const apps = await must(supabase.from('ap_payment_applications').select('invoice_id').eq('payment_id', pay.id), 'applications');
  const reopened = [];
  for (const invoice_id of [...new Set(apps.map((a) => a.invoice_id).filter(Boolean))]) {
    const { data, error } = await supabase.rpc('gl_ap_reconcile_invoice', { p_invoice: invoice_id });
    if (error) throw new Error(`payment voided but bill ${invoice_id} could not be reopened: ${error.message}`);
    reopened.push(data);
  }
  return { voided: true, payment_id: pay.id, reversal_reference: reversal, bills: reopened };
}

module.exports = { voidPayment };
