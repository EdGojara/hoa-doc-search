// ============================================================================
// lib/ap/vendor_change.js  (Ed 2026-12-01)
// ----------------------------------------------------------------------------
// Move a POSTED, UNPAID AP bill to the right vendor, the way a re-code corrects
// an account: the live accrual is reversed (lib/accounting/correct_entry.js
// voidLiveEntry; never deleted), and a replacement with the SAME lines, accounts
// and amounts is posted naming the right vendor, with the bill's status kept in
// the same engine transaction (keptInvoiceState). The link is recorded as data
// in journal_entry_corrections (kind 'ap_vendor_change', migration 621).
//
// Ed: "Have Emma change the vendor from RNBF INC to our existing Amazon.com
// vendor through the controlled reversal and reposting process. Preserve the
// invoice amount, GL coding, supporting documents, original marketplace seller
// information and awaiting-approval status."
//
// Refused: a voided bill; a PAID or partly paid bill (its payment names the old
// vendor; that is a different correction); a target vendor that is not active;
// homeowner legal postings live from the bill; an entry the correction machinery
// refuses (a conversion opening entry, a shared entry). Repeat-safe: a bill whose
// live accrual already names the target vendor on every line is left alone.
// Net GL effect of a correction: $0 (reversal + identical replacement).
// ============================================================================
const fail = (code, detail) => Object.assign(new Error(code), { code, detail, userMessage: detail });

async function must(q, what) { const { data, error } = await q; if (error) throw fail('read_failed', `${what}: ${error.message}. Nothing was changed.`); return data; }

/**
 * @param supabase
 * @param {{ invoice_id, vendor_id, actor, actor_user_id?, reason, seller_note? }} o
 * @param deps  injectable for tests: { voidLiveEntry, postAccrualForInvoice, assertCorrectionLogReady, recordCorrection, keptInvoiceState, ensureInvoiceState, livePostingsForInvoice }
 * @returns {Promise<{ changed:boolean, unchanged?:boolean, invoice_id, from_vendor, to_vendor, corrected_je_id?, reversal_je_id?, replacement_je_id?, warning? }>}
 */
async function changeBillVendor(supabase, o = {}, deps = {}) {
  const CE = require('../accounting/correct_entry');
  const d = {
    voidLiveEntry: CE.voidLiveEntry, assertCorrectionLogReady: CE.assertCorrectionLogReady, recordCorrection: CE.recordCorrection,
    keptInvoiceState: CE.keptInvoiceState, ensureInvoiceState: CE.ensureInvoiceState,
    postAccrualForInvoice: (a) => require('./intake').postAccrualForInvoice(a),
    livePostingsForInvoice: (sb, id) => require('../legal/treatment').livePostingsForInvoice(sb, id),
    ...deps,
  };
  const { invoice_id, vendor_id, actor, actor_user_id = null } = o;
  const reason = String(o.reason || '').trim();
  if (!invoice_id || !vendor_id) throw fail('invalid_input', 'Name the bill and the vendor. Nothing was changed.');
  if (!actor || !String(actor).trim()) throw fail('invalid_input', 'A vendor correction needs the actor. Nothing was changed.');
  if (reason.length < 10) throw fail('reason_required', 'Say why the vendor is being corrected. Nothing was changed.');

  const inv = await must(supabase.from('ap_invoices').select('*, vendors(name)').eq('id', invoice_id).maybeSingle(), 'the bill');
  if (!inv) throw fail('not_found', 'The bill was not found. Nothing was changed.');
  if (inv.status === 'voided') throw fail('voided', 'This bill is voided. Nothing was changed.');
  const apps = await must(supabase.from('ap_payment_applications').select('payment_id, applied_cents, ap_payments(status)').eq('invoice_id', invoice_id), 'the bill\'s payments');
  const livePaid = (apps || []).filter((a) => !(a.ap_payments && a.ap_payments.status === 'voided')).reduce((t, a) => t + Number(a.applied_cents || 0), 0);
  if (inv.paid_at || Number(inv.amount_paid_cents || 0) > 0 || livePaid > 0 || ['paid', 'partially_paid'].includes(inv.status)) {
    throw fail('paid_bill', 'This bill has a payment, which names the vendor it was paid to. A paid bill\'s vendor is not changed here. Nothing was changed.');
  }
  const to = await must(supabase.from('vendors').select('id, name, is_active').eq('id', vendor_id).maybeSingle(), 'the vendor');
  if (!to || to.is_active === false) throw fail('vendor_inactive', 'The vendor to move the bill to is not an active vendor record. Nothing was changed.');
  const fromName = (inv.vendors && inv.vendors.name) || null;

  // The live accrual and the vendor its lines name.
  const posting = inv.posting_journal_entry_id;
  let jeLines = [];
  if (posting) jeLines = await must(supabase.from('journal_entry_lines').select('id, vendor_id').eq('journal_entry_id', posting), 'the posted entry');
  const alreadyRight = inv.vendor_id === vendor_id && (!posting || (jeLines.length && jeLines.every((l) => l.vendor_id === vendor_id)));
  if (alreadyRight) return { changed: false, unchanged: true, invoice_id, from_vendor: fromName, to_vendor: to.name };

  const noteAdd = `Vendor corrected to ${to.name}${fromName && inv.vendor_id !== vendor_id ? ` from ${fromName}` : ''} by ${actor}: ${reason}${o.seller_note ? ` ${String(o.seller_note).trim()}` : ''}`.slice(0, 1500);
  const notes = String(inv.notes || '').includes(noteAdd) ? inv.notes : `${inv.notes ? `${inv.notes} ` : ''}${noteAdd}`;

  // An unposted bill has no ledger lines: the vendor is the bill's own field.
  if (!posting) {
    const { error } = await supabase.from('ap_invoices').update({ vendor_id, notes, updated_at: new Date().toISOString() }).eq('id', invoice_id);
    if (error) throw fail('update_refused', `The vendor could not be changed (${error.message}). Nothing was changed.`);
    return { changed: true, invoice_id, from_vendor: fromName, to_vendor: to.name, posted: false };
  }

  if (await d.livePostingsForInvoice(supabase, invoice_id)) throw fail('legal_postings_live', 'Homeowner legal charges were posted from this bill. Reverse them in Legal Invoice Review first. Nothing was changed.');
  await d.assertCorrectionLogReady(supabase);
  // The replacement is the bill's own lines, unchanged: read them BEFORE anything moves.
  const lines = await must(supabase.from('ap_invoice_lines').select('line_number, description, amount_cents, gl_account_id').eq('invoice_id', invoice_id).order('line_number'), 'the bill\'s lines');
  const allCoded = (lines || []).length > 0 && lines.every((l) => l.gl_account_id);
  if (!allCoded && !inv.coded_gl_account_id) throw fail('not_coded', 'The bill is not fully coded, so an identical replacement cannot be posted. Nothing was changed.');
  const keep = d.keptInvoiceState(inv, {});

  // 1) reverse the live accrual (dated its own date while the month is open)
  const corrected = await d.voidLiveEntry({ supabase, journal_entry_id: posting, uncommitted: true, posted_by_user_id: actor_user_id,
    void_reason: `Vendor corrected ${fromName || '(none)'} -> ${to.name} by ${actor}: ${reason}`.slice(0, 500) });
  // 2) the bill's vendor (a field the control guard leaves to the bill) and the note
  { const { error } = await supabase.from('ap_invoices').update({ vendor_id, notes, updated_at: new Date().toISOString() }).eq('id', invoice_id);
    if (error) console.error('[vendor_change] CRITICAL: accrual reversed but the bill vendor could not be set:', invoice_id, error.message); }
  // 3) the identical replacement, naming the right vendor, the bill's state set back in the same transaction
  const base = { invoiceId: invoice_id, communityId: inv.community_id, vendorId: vendor_id, vendorName: to.name, totalCents: inv.total_cents, taxCents: inv.tax_cents || 0,
    invoiceDate: inv.invoice_date, vendorInvoiceNumber: inv.vendor_invoice_number, sourceDocumentId: inv.source_document_id || null, sourceDocumentPath: inv.source_storage_path || null,
    classificationReason: inv.classification_reason || null, invoiceSet: keep };
  const replacement = allCoded
    ? await d.postAccrualForInvoice({ ...base, glLines: lines.map((l) => ({ accountId: l.gl_account_id, cents: l.amount_cents, memo: l.description })) })
    : await d.postAccrualForInvoice({ ...base, codedAccountId: inv.coded_gl_account_id });
  let warning = replacement ? null : 'The original entry was reversed but the replacement could not be posted; the bill is not on the books until it is re-posted. Tell Ed.';
  const stateWarning = replacement ? await d.ensureInvoiceState(supabase, invoice_id, keep) : null;
  const linkWarning = await d.recordCorrection(supabase, {
    kind: 'ap_vendor_change', community_id: inv.community_id, invoice_id, original_je_id: posting,
    corrected_je_id: corrected && corrected.corrected_je_id, correcting_je_id: corrected && corrected.reversal_je_id, replacement_je_id: replacement || null,
    actor_user_id, actor_name: actor, reason: `Vendor ${fromName || '(none)'} -> ${to.name}: ${reason}`,
  });
  warning = [warning, stateWarning, linkWarning].filter(Boolean).join(' ') || null;
  return { changed: true, invoice_id, from_vendor: fromName, to_vendor: to.name, corrected_je_id: corrected && corrected.corrected_je_id,
    reversal_je_id: corrected && corrected.reversal_je_id, reversal_reference: corrected && corrected.reversal_reference, replacement_je_id: replacement || null, warning };
}

module.exports = { changeBillVendor };
