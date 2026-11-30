// ============================================================================
// lib/accounting/ap_vendor_credits.js  (2026-11-29, migration 608)
// ----------------------------------------------------------------------------
// Vendor credits (credit memos) applied to bills through the engine.
//
//   recordVendorCredit  a credit the vendor gave the association: a credit memo, or a
//                       prior credit the vendor netted on a statement (e.g. a utility
//                       district's draft that is the bill less a credit). Names the
//                       vendor, the amount, the account the credit belongs to (never
//                       a control account), the vendor's reference, the reason and the
//                       evidence. Posts nothing by itself: the AP subledger is kept
//                       per bill, so the credit reaches the GL when it is applied.
//   applyVendorCredit   applies (part of) a credit to one open, posted bill of the same
//                       vendor: ONE engine entry, Dr AP naming the bill / Cr the
//                       credit's account, with an ap_payments row of method
//                       'vendor_credit' naming the credit and its application, the
//                       bill's paid amount moving in the same transaction. The
//                       database refuses an application beyond the credit, of another
//                       vendor or community, or whose entry does not credit the
//                       credit's account by exactly the amount (migration 608).
//                       Undone with ap_payment_void.voidPayment, like any payment.
// Nothing here moves cash.
// ============================================================================
const crypto = require('crypto');
const day = (d) => String(d || '').slice(0, 10);
const bad = (m, code = 'invalid_input') => Object.assign(new Error(m), { code });
async function must(q, w) { const { data, error } = await q; if (error) throw new Error(`${w}: ${error.message}`); return data; }
const isEvidence = (e) => !!e && typeof e === 'object' && !Array.isArray(e) && Object.keys(e).length > 0;

// PURE: the credit row, or throws with the reason.
function vendorCreditRow({ community_id, vendor_id, credit_reference, credit_date, amount_cents, credit_account_id, reason, evidence, actor_name, actor_user_id = null }) {
  if (!community_id || !vendor_id) throw bad('the community and the vendor are required');
  if (!String(credit_reference || '').trim()) throw bad("the vendor's credit reference (credit memo number or statement reference) is required");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day(credit_date))) throw bad('credit_date (YYYY-MM-DD) is required');
  if (!Number.isInteger(Number(amount_cents)) || Number(amount_cents) <= 0) throw bad('amount_cents must be a positive whole number of cents');
  if (!credit_account_id) throw bad('the account the credit belongs to is required');
  if (String(reason || '').trim().length < 10) throw bad('the reason is required');
  if (!isEvidence(evidence)) throw bad('the evidence is required (an object naming the credit memo, statement or draft it was checked against)');
  if (!String(actor_name || '').trim()) throw bad('who records the credit is required');
  return { community_id, vendor_id, credit_reference: String(credit_reference).trim().slice(0, 200), credit_date: day(credit_date), amount_cents: Number(amount_cents), credit_account_id,
    reason: String(reason).trim().slice(0, 2000), evidence, actor_name: String(actor_name).trim().slice(0, 300), actor_user_id };
}

async function recordVendorCredit(supabase, args) {
  const row = vendorCreditRow(args);
  const acct = (await must(supabase.from('chart_of_accounts').select('id, community_id, account_number').eq('id', row.credit_account_id).limit(1), 'credit account'))[0];
  if (!acct || acct.community_id !== row.community_id) throw bad('the credit account is not an account of this community');
  const { data, error } = await supabase.from('ap_vendor_credits').insert(row).select('id, credit_reference, amount_cents').single();
  if (error) {
    console.error('[vendor credits] record failed', JSON.stringify({ community_id: row.community_id, vendor_id: row.vendor_id, error: error.message }));
    if (/duplicate|unique/i.test(error.message)) throw bad(`credit ${row.credit_reference} is already recorded for this vendor`);
    if (/control account|not an account/i.test(error.message)) throw bad(error.message);
    throw new Error(`vendor credit: ${error.message}`);
  }
  return data;
}

// PURE: the application's checks against the loaded credit, its prior applications and the bill.
function applicationProblems({ credit, used_cents, bill, amount_cents }) {
  const amt = Number(amount_cents);
  if (!credit) return ['the vendor credit was not found'];
  if (!bill) return ['the bill was not found'];
  const out = [];
  if (!Number.isInteger(amt) || amt <= 0) out.push('amount_cents must be a positive whole number of cents');
  if (bill.community_id !== credit.community_id || bill.vendor_id !== credit.vendor_id) out.push('the credit and the bill are not of the same community and vendor');
  if (!bill.posting_journal_entry_id) out.push('the bill is not posted (accrue it first)');
  if (['voided', 'paid', 'disputed'].includes(bill.status)) out.push(`the bill is ${bill.status}`);
  const open = Number(bill.total_cents) - Number(bill.amount_paid_cents || 0);
  if (amt > open) out.push(`the bill has ${open} cents open; ${amt} cannot be applied`);
  const left = Number(credit.amount_cents) - Number(used_cents || 0);
  if (amt > left) out.push(`the credit has ${left} cents left; ${amt} cannot be applied`);
  return out;
}

async function applyVendorCredit(supabase, { vendor_credit_id, invoice_id, amount_cents, posting_date, actor, reason, evidence, postJE = null, controlAccountsFn = null }) {
  if (!vendor_credit_id || !invoice_id) throw bad('the vendor credit and the bill are required');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day(posting_date))) throw bad('posting_date (YYYY-MM-DD) is required');
  if (!String(actor || '').trim()) throw bad('who applies the credit is required');
  if (String(reason || '').trim().length < 10) throw bad('the reason is required');
  if (!isEvidence(evidence)) throw bad('the evidence is required (an object naming what the application was checked against)');
  const credit = (await must(supabase.from('ap_vendor_credits').select('*').eq('id', vendor_credit_id).limit(1), 'vendor credit'))[0] || null;
  const bill = (await must(supabase.from('ap_invoices').select('id, community_id, vendor_id, total_cents, amount_paid_cents, status, posting_journal_entry_id, vendor_invoice_number').eq('id', invoice_id).limit(1), 'bill'))[0] || null;
  const prior = credit ? await must(supabase.from('ap_payments').select('amount_cents, status').eq('vendor_credit_id', credit.id), 'prior applications') : [];
  const used = prior.filter((p) => p.status !== 'voided').reduce((t, p) => t + Number(p.amount_cents || 0), 0);
  const problems = applicationProblems({ credit, used_cents: used, bill, amount_cents });
  if (problems.length) throw bad(`not applied: ${problems.join('; ')}`, problems[0].includes('not found') ? 'not_found' : 'invalid_input');
  const amt = Number(amount_cents);
  let ap = null;
  for (const n of ['20100', '2000']) { ap = (await must(supabase.from('chart_of_accounts').select('id').eq('community_id', bill.community_id).eq('account_number', n).limit(1), 'AP account'))[0]; if (ap) break; }
  if (!ap) throw bad('the AP account was not found', 'invalid_state');
  const P = require('./posting');
  const ctlFn = controlAccountsFn || (typeof P.controlAccounts === 'function' ? P.controlAccounts : null);
  const ctl = ctlFn ? await ctlFn(bill.community_id) : null;
  if (!(ctl && ctl.get(ap.id))) throw bad('a vendor credit is applied only through the posting engine (the AP control account is not registered for this association)', 'invalid_state');
  const payId = crypto.randomUUID();
  const note = `Vendor credit ${credit.credit_reference} applied to bill ${bill.vendor_invoice_number || bill.id.slice(0, 8)}: ${String(reason).trim()} (${String(actor).trim()})`.slice(0, 1000);
  const post = postJE || P.postJournalEntry;
  const je = await post({
    community_id: bill.community_id, posting_date: day(posting_date), ap_posting: true,
    description: `Vendor credit ${credit.credit_reference} applied to ${bill.vendor_invoice_number || 'bill'}`.slice(0, 300),
    source_module: 'ap_invoice', source_reference: `vendorcredit:${credit.id}:${bill.id}`, created_by: String(actor).trim(),
    notes: `Evidence: ${JSON.stringify(evidence).slice(0, 1500)}`,
    lines: [
      { account_id: ap.id, debit_cents: amt, credit_cents: 0, memo: `Vendor credit ${credit.credit_reference}`, vendor_id: bill.vendor_id, ap_invoice_id: bill.id },
      { account_id: credit.credit_account_id, debit_cents: 0, credit_cents: amt, memo: `Vendor credit ${credit.credit_reference}`, vendor_id: bill.vendor_id },
    ],
    ap: {
      apply: [{ invoice_id: bill.id, applied_cents: amt }],
      after_inserts: [
        { table: 'ap_payments', row: { id: payId, community_id: bill.community_id, vendor_id: bill.vendor_id, payment_date: day(posting_date), amount_cents: amt, payment_method: 'vendor_credit', vendor_credit_id: credit.id, posting_journal_entry_id: '$JE', status: 'completed', notes: note } },
        { table: 'ap_payment_applications', row: { payment_id: payId, invoice_id: bill.id, applied_cents: amt } },
      ],
    },
  });
  return { applied: true, payment_id: payId, journal_entry_id: je && je.entry && je.entry.id, reference: je && je.entry && je.entry.reference, credit_left_cents: Number(credit.amount_cents) - used - amt };
}

module.exports = { vendorCreditRow, recordVendorCredit, applicationProblems, applyVendorCredit };
