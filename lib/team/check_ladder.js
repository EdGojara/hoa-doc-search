// ============================================================================
// lib/team/check_ladder.js  (Ed 2026-12-02: "verify the four potentially stale checks, including checking available
// deposit records rather than relying solely on Check Receipts")
// ----------------------------------------------------------------------------
// Where a closing check stands on Ed's check status ladder (11/30: "Distinguish between checks documented, physically
// located, deposited, cleared and posted"), from the records already ingested, each rung with the ids that prove it:
//
//   DOCUMENTED  the closing packet on file names the check (library_documents, kind closing_packet)
//   LOCATED     the physical check was scanned into Check Receipts (homeowner_check_receipts)
//   DEPOSITED   a deposit is recorded: the receipt deposited (homeowner_check_deposits), or the bank's deposit register
//               (bank_rec_deposits: check number and amount, or the amount alone near the date)
//   CLEARED     the bank statement shows it (bank_statement_transactions deposit line, or a matched
//               bank_reconciliation_items line), or the receipt / deposit is reconciled
//   POSTED      the receipt is recorded on the owner ledger (receipt recorded with a journal entry, or a receipt identity
//               for the check: homeowner_receipt_identities)
//
// Matching never rests on a house number: the community and the lot come from the verified lot identity; a bank line
// matches on the check number when the bank shows one, else on the exact amount within the window after the check date
// (reported as an amount match, weaker evidence). A check inside a combined deposit cannot be matched by amount alone:
// "no deposit evidence located; deposit not established either way" (Ed 2026-12-02: the absence of deposit evidence does
// not establish that a check was never deposited). Read only. Bounded reads.
// ============================================================================
const RUNGS = ['documented', 'located', 'deposited', 'cleared', 'posted'];
const day = (d) => (d == null ? null : String(d).slice(0, 10));
const addDays = (d, n) => new Date(Date.parse(`${String(d).slice(0, 10)}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const digits = (s) => String(s == null ? '' : s).replace(/\D/g, '').replace(/^0+/, '');
async function rows(q, what) { const { data, error } = await q; if (error) throw new Error(`${what}: ${error.message}`); return data || []; }

/**
 * check: { check_number, amount_cents, check_date, packet_document_id?, receipt_id? }; lot: verified identity
 * ({ community_id, property_id, account_number }). -> { rung, rungs: { <rung>: [evidence] }, collected: bool, note }
 */
async function checkLadder(supabase, { check, lot, windowDays = 120 } = {}) {
  const ev = Object.fromEntries(RUNGS.map((r) => [r, []]));
  const num = digits(check.check_number);
  const amt = Number(check.amount_cents);
  const from = day(check.check_date) || null;
  const to = from ? addDays(from, windowDays) : null;
  const C = lot.community_id;
  if (check.packet_document_id) ev.documented.push({ table: 'library_documents', id: check.packet_document_id, detail: 'closing packet names the check' });

  // Check Receipts: the physical check, and what happened to it.
  let receipts = [];
  if (check.receipt_id) receipts = await rows(supabase.from('homeowner_check_receipts').select('id, status, check_number, amount_cents, journal_entry_id, deposit_id, property_id').eq('id', check.receipt_id).limit(1), 'receipt');
  if (!receipts.length && num) receipts = await rows(supabase.from('homeowner_check_receipts').select('id, status, check_number, amount_cents, journal_entry_id, deposit_id, property_id').eq('community_id', C).eq('check_number', String(check.check_number)).eq('amount_cents', amt).neq('status', 'voided').limit(5), 'receipts by check');
  for (const r of receipts) {
    ev.located.push({ table: 'homeowner_check_receipts', id: r.id, detail: `scanned into Check Receipts (status ${r.status})` });
    if (['recorded', 'deposited', 'reconciled'].includes(r.status) && r.journal_entry_id) ev.posted.push({ table: 'journal_entries', id: r.journal_entry_id, detail: `receipt ${r.id} recorded on the owner ledger` });
    if (['deposited', 'reconciled'].includes(r.status)) ev.deposited.push({ table: 'homeowner_check_receipts', id: r.id, detail: `receipt status ${r.status}` });
    if (r.status === 'reconciled') ev.cleared.push({ table: 'homeowner_check_receipts', id: r.id, detail: 'receipt reconciled to the bank' });
    if (r.deposit_id) {
      const deps = await rows(supabase.from('homeowner_check_deposits').select('id, status, deposit_date, bank_reference, bank_statement_transaction_id').eq('id', r.deposit_id).limit(1), 'deposit');
      for (const d of deps) {
        ev.deposited.push({ table: 'homeowner_check_deposits', id: d.id, detail: `deposited ${d.deposit_date} (bank reference ${d.bank_reference})` });
        if (d.status === 'reconciled' || d.bank_statement_transaction_id) ev.cleared.push({ table: d.bank_statement_transaction_id ? 'bank_statement_transactions' : 'homeowner_check_deposits', id: d.bank_statement_transaction_id || d.id, detail: 'deposit matched to the bank statement' });
      }
    }
  }
  // The bank's deposit register (remote-deposit and lockbox detail as ingested for the bank rec).
  if (from && amt > 0) {
    const reg = await rows(supabase.from('bank_rec_deposits').select('id, deposit_date, check_number, amount_cents, description, source_filename').eq('community_id', C).eq('amount_cents', amt).gte('deposit_date', from).lte('deposit_date', to).order('deposit_date', { ascending: true }).limit(10), 'deposit register');
    const byNum = num ? reg.filter((d) => digits(d.check_number) === num) : [];
    for (const d of (byNum.length ? byNum : reg.filter((x) => !digits(x.check_number)))) ev.deposited.push({ table: 'bank_rec_deposits', id: d.id, detail: `${byNum.length ? 'check number and amount' : 'amount only (weaker)'} on the deposit register ${d.deposit_date}${d.source_filename ? ` (${d.source_filename})` : ''}` });
    // The bank statement itself.
    const lines = await rows(supabase.from('bank_statement_transactions').select('id, posting_date, amount_cents, check_number, transaction_type, description, bank_statement_imports!inner(community_id)')
      .eq('bank_statement_imports.community_id', C).eq('amount_cents', amt).gte('posting_date', from).lte('posting_date', to).in('transaction_type', ['deposit', 'other', 'adjustment']).order('posting_date', { ascending: true }).limit(10), 'bank statement');
    for (const l of lines) ev.cleared.push({ table: 'bank_statement_transactions', id: l.id, detail: `${l.transaction_type} of the exact amount on the statement ${l.posting_date}${num && digits(l.check_number) === num ? ' (check number matches)' : ' (amount match)'}` });
  }
  // The posted receipt's identity (the posting writer records the check as the receipt's source).
  if (num) {
    const ids = await rows(supabase.from('homeowner_receipt_identities').select('id, source_system, source_reference, payment_date, amount_cents, homeowner_transaction_id').eq('community_id', C).in('source_system', ['check', 'closing', 'lockbox', 'iremit', 'bank']).ilike('source_reference', `%${num}%`).eq('amount_cents', amt).limit(5), 'receipt identities');
    for (const i of ids) ev.posted.push({ table: 'homeowner_receipt_identities', id: i.id, detail: `posted to the owner ledger (${i.source_system} ${i.source_reference}, ${i.payment_date})` });
  }
  const rung = [...RUNGS].reverse().find((r) => ev[r].length) || null;
  const collected = ev.deposited.length > 0 || ev.cleared.length > 0;
  return { rung, rungs: ev, collected,
    note: collected ? 'Deposit evidence found: the check reached the bank (see the evidence ids).' : 'No deposit evidence located; deposit not established either way. A check inside a combined deposit does not show by its own amount: Kat investigates the combined deposits and the deposit detail.' };
}

module.exports = { checkLadder, RUNGS };
