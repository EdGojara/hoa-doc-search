// ============================================================================
// lib/billing/credit_memos.js  (2026-11-29, migration 614)
// ----------------------------------------------------------------------------
// Bedrock credit memos: the append-only correction to Bedrock's own issued
// invoice (the invoices table is Bedrock's receivable from the associations).
// A void rewrites history and a paid invoice cannot be voided; a credit memo
// leaves the issued invoice exactly as it was and nets it in every view.
//
// What a memo does on the ASSOCIATION's side (association_effect), decided here
// and enforced again in the database (bedrock_credit_memos_guard):
//   linked_vendor_credit    the association already recorded this credit
//                           (ap_vendor_credits, migration 608, typically already
//                           applied to a bill). The memo only links to it and
//                           posts NOTHING, so the association is never credited twice.
//   vendor_credit_recorded  the invoice is (or will be) in the association's trustEd
//                           payables and no credit exists there yet: the memo records
//                           the association's vendor credit in the same transaction
//                           (it posts nothing until applied to a bill through the engine).
//   none_not_in_trusted_ap  the invoice's period is before the cutover or the
//                           association's books are in Vantaca: nothing on the
//                           association side here. Refused by the database when the
//                           invoice IS in the payables.
// Recording is idempotent on its key: the same key returns the memo already recorded.
// ============================================================================
const PFA = require('./post_fee_to_ap');

const bad = (m, code = 'invalid_input') => Object.assign(new Error(m), { code });
const day = (d) => String(d || '').slice(0, 10);
const must = async (q, w) => { const { data, error } = await q; if (error) throw new Error(`${w}: ${error.message}`); return data; };
const cents = (dollars) => Math.round(Number(dollars || 0) * 100);
const isEvidence = (e) => !!e && typeof e === 'object' && !Array.isArray(e) && Object.keys(e).length > 0;
const isBedrockVendor = (v) => !!v && /^bedrock association management/i.test(String(v.name || ''));

/**
 * PURE: what the memo does on the association's side, or the problems that stop it.
 *   invoice        { community_id, invoice_type, status, total, service_period_start }
 *   community      { books_of_record }
 *   apBillId       the association's payable for this invoice, or null
 *   linkCredit     the ap_vendor_credits row to link (with vendor), or null
 *   priorCents     credit memos already issued on the invoice
 */
function planAssociationEffect({ invoice, community, apBillId = null, linkCredit = null, amountCents, priorCents = 0 }) {
  const problems = [];
  const amt = Number(amountCents);
  if (!invoice) return { problems: ['the Bedrock invoice was not found'] };
  if (!Number.isInteger(amt) || amt <= 0) problems.push('amount_cents must be a positive whole number of cents');
  if (!['fixed', 'activity'].includes(invoice.invoice_type)) problems.push(`a ${invoice.invoice_type} invoice is not credited here`);
  if (['draft', 'review', 'void'].includes(invoice.status)) problems.push(`the invoice is ${invoice.status}; only an issued invoice is credited (correct a draft directly)`);
  const left = cents(invoice.total) - Number(priorCents || 0);
  if (Number.isInteger(amt) && amt > left) problems.push(`the invoice has ${left} cents left to credit; ${amt} cannot be credited`);
  let effect;
  if (linkCredit) {
    effect = 'linked_vendor_credit';
    if (linkCredit.community_id !== invoice.community_id) problems.push('the vendor credit is not of the invoice\'s association');
    if (linkCredit.vendor && !isBedrockVendor(linkCredit.vendor)) problems.push('the vendor credit is not a credit from Bedrock');
    if (Number(linkCredit.amount_cents) !== amt) problems.push(`the memo (${amt} cents) and the association's vendor credit (${linkCredit.amount_cents} cents) must be the same credit`);
  } else {
    const inTrustedAp = !!apBillId || ((community && (community.books_of_record || 'trusted') === 'trusted') && !!invoice.service_period_start && invoice.service_period_start >= PFA.CUTOFF_DATE);
    effect = inTrustedAp ? 'vendor_credit_recorded' : 'none_not_in_trusted_ap';
  }
  return { effect, problems };
}

/** Load everything the plan needs. linkVendorCreditId may be a full id or its 8-character prefix. */
async function loadContext(supabase, { invoiceId, linkVendorCreditId = null }) {
  const invoice = (await must(supabase.from('invoices').select('id, management_company_id, community_id, invoice_number, invoice_type, status, total, service_period_start, service_period_end').eq('id', invoiceId).limit(1), 'invoice'))[0] || null;
  if (!invoice) return { invoice: null };
  const community = (await must(supabase.from('communities').select('id, name, books_of_record').eq('id', invoice.community_id).limit(1), 'community'))[0] || null;
  const { data: bill, error: bErr } = await supabase.rpc('bedrock_invoice_ap_bill', { p_invoice_id: invoice.id });
  if (bErr) throw new Error(`payable lookup: ${bErr.message}`);
  const prior = await must(supabase.from('bedrock_credit_memos').select('id, memo_number, amount_cents, ap_vendor_credit_id, idempotency_key').eq('invoice_id', invoice.id).limit(200), 'prior credit memos');
  let linkCredit = null;
  if (linkVendorCreditId) {
    const id = String(linkVendorCreditId).trim().toLowerCase();
    const rows = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)
      ? await must(supabase.from('ap_vendor_credits').select('id, community_id, vendor_id, credit_reference, amount_cents').eq('id', id).limit(1), 'vendor credit')
      : (await must(supabase.from('ap_vendor_credits').select('id, community_id, vendor_id, credit_reference, amount_cents').eq('community_id', invoice.community_id).limit(1000), 'vendor credits')).filter((r) => r.id.startsWith(id));
    if (rows.length !== 1) throw bad(`no single association vendor credit ${linkVendorCreditId} for this invoice's association`, 'not_found');
    linkCredit = rows[0];
    linkCredit.vendor = (await must(supabase.from('vendors').select('id, name, management_company_id').eq('id', linkCredit.vendor_id).limit(1), 'vendor'))[0] || null;
  }
  return { invoice, community, apBillId: bill || null, prior, linkCredit };
}

/**
 * Record one credit memo. dryRun returns the plan without writing.
 * creditAccountId (optional) overrides the association account a recorded vendor credit belongs to
 * (default: the association's management-fee account, the account the invoice was coded to).
 */
async function recordCreditMemo(supabase, { invoiceId, amountCents, memoDate, reason, evidence, actorName, actorUserId = null, linkVendorCreditId = null, creditAccountId = null, idempotencyKey = null, dryRun = false }) {
  if (!invoiceId) throw bad('the Bedrock invoice is required');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day(memoDate))) throw bad('memo_date (YYYY-MM-DD) is required');
  if (String(reason || '').trim().length < 10) throw bad('the reason is required');
  if (!isEvidence(evidence)) throw bad('the evidence is required (an object naming what the credit was checked against)');
  if (!String(actorName || '').trim()) throw bad('who records the credit memo is required');
  const ctx = await loadContext(supabase, { invoiceId, linkVendorCreditId });
  if (!ctx.invoice) throw bad(`Bedrock invoice ${invoiceId} not found`, 'not_found');
  const priorCents = (ctx.prior || []).reduce((t, m) => t + Number(m.amount_cents || 0), 0);
  const plan = planAssociationEffect({ invoice: ctx.invoice, community: ctx.community, apBillId: ctx.apBillId, linkCredit: ctx.linkCredit, amountCents: Number(amountCents), priorCents });
  const key = String(idempotencyKey || (ctx.linkCredit ? `bedrock-credit:${ctx.invoice.id}:vendor-credit:${ctx.linkCredit.id}` : '')).trim();
  if (!key) throw bad('an idempotency key is required for a memo not linked to an association vendor credit (e.g. the credit request reference)');
  const already = (ctx.prior || []).find((m) => m.idempotency_key === key);
  let newVendorCredit = null;
  if (!already && !plan.problems.length && plan.effect === 'vendor_credit_recorded') {
    const payee = dryRun ? null : await PFA.findOrCreateBedrockPayee(supabase);
    const acct = creditAccountId ? { id: creditAccountId } : await PFA.findManagementFeeAccount(supabase, ctx.invoice.community_id);
    if (!acct) plan.problems.push('the association has no management-fee account for the vendor credit; pass the account it belongs to');
    else if (!dryRun && !payee) plan.problems.push('the Bedrock payee was not found');
    else newVendorCredit = { vendor_id: payee ? payee.id : null, credit_account_id: acct.id };
  }
  const summary = { invoice_id: ctx.invoice.id, invoice_number: ctx.invoice.invoice_number, amount_cents: Number(amountCents), association_effect: plan.effect,
    link_vendor_credit_id: ctx.linkCredit ? ctx.linkCredit.id : null, in_association_payables: ctx.apBillId, prior_credit_cents: priorCents,
    net_after_cents: cents(ctx.invoice.total) - priorCents - (already ? 0 : Number(amountCents)), idempotency_key: key, already_recorded: !!already };
  if (already) return { ...summary, recorded: false, memo: already };
  if (plan.problems.length) throw Object.assign(bad(`not recorded: ${plan.problems.join('; ')}`), { problems: plan.problems, plan: summary });
  if (dryRun) return { ...summary, recorded: false, dry_run: true };
  const { data, error } = await supabase.rpc('bedrock_credit_memo_record', {
    p_invoice_id: ctx.invoice.id, p_amount_cents: Number(amountCents), p_memo_date: day(memoDate), p_reason: String(reason).trim(), p_evidence: evidence,
    p_actor_name: String(actorName).trim(), p_actor_user_id: actorUserId, p_idempotency_key: key,
    p_link_vendor_credit_id: ctx.linkCredit ? ctx.linkCredit.id : null, p_new_vendor_credit: newVendorCredit,
  });
  if (error) {
    console.error('[credit memos] record failed', JSON.stringify({ invoice: ctx.invoice.invoice_number, error: error.message }));
    throw bad(`not recorded: ${error.message}`);
  }
  return { ...summary, recorded: !data.already_recorded, memo: data };
}

/** Credit memos for these invoices, grouped by invoice id. */
async function memosForInvoices(supabase, invoiceIds) {
  const ids = [...new Set((invoiceIds || []).filter(Boolean))];
  const out = new Map(ids.map((id) => [id, []]));
  for (let i = 0; i < ids.length; i += 200) {
    const rows = await must(supabase.from('bedrock_credit_memos').select('id, invoice_id, memo_number, memo_date, amount_cents, reason, association_effect, ap_vendor_credit_id, actor_name, created_at')
      .in('invoice_id', ids.slice(i, i + 200)).order('created_at', { ascending: true }).limit(2000), 'credit memos');
    for (const r of rows) out.get(r.invoice_id).push(r);
  }
  return out;
}

/** PURE: an invoice row with its credits and net (cents). */
function netInvoice(inv, memos = []) {
  const total = cents(inv.total);
  const credited = memos.reduce((t, m) => t + Number(m.amount_cents || 0), 0);
  return { ...inv, total_cents: total, credited_cents: credited, net_cents: total - credited, net: (total - credited) / 100, credit_memos: memos };
}

/**
 * PURE: Bedrock's revenue for a period and receivable at its end, by association.
 *   Revenue: issued invoices dated in the period (void excluded), less credit memos dated in the period
 *            (a memo reduces the period it is issued in; the original period is never restated).
 *   Receivable at period end: each issued invoice dated on or before the end that is not paid, net of its
 *            memos dated on or before the end. Credits on a paid invoice are listed separately (they are
 *            settled through the association's vendor credit, or owed back), never netted twice.
 */
function revenueAndReceivable({ invoices = [], memos = [], start, end }) {
  const issued = invoices.filter((i) => !['draft', 'review', 'void'].includes(i.status));
  const byInv = new Map(issued.map((i) => [i.id, i]));
  const by = new Map();
  const row = (cid, name) => { if (!by.has(cid)) by.set(cid, { community_id: cid, community: name || null, billed_cents: 0, credits_cents: 0, revenue_cents: 0, receivable_cents: 0, credits_on_paid_cents: 0, open_invoices: [] }); return by.get(cid); };
  for (const i of issued) {
    const r = row(i.community_id, i.community && i.community.name);
    if (day(i.invoice_date) >= start && day(i.invoice_date) <= end) r.billed_cents += cents(i.total);
  }
  for (const m of memos) {
    const inv = byInv.get(m.invoice_id); if (!inv) continue;
    const r = row(inv.community_id, inv.community && inv.community.name);
    if (day(m.memo_date) >= start && day(m.memo_date) <= end) r.credits_cents += Number(m.amount_cents);
  }
  for (const i of issued) {
    if (day(i.invoice_date) > end) continue;
    const r = row(i.community_id, i.community && i.community.name);
    const credited = memos.filter((m) => m.invoice_id === i.id && day(m.memo_date) <= end).reduce((t, m) => t + Number(m.amount_cents), 0);
    if (i.status === 'paid') { r.credits_on_paid_cents += credited; continue; }
    const net = cents(i.total) - credited;
    r.receivable_cents += net;
    r.open_invoices.push({ invoice_id: i.id, invoice_number: i.invoice_number, total_cents: cents(i.total), credited_cents: credited, net_cents: net, status: i.status });
  }
  const rows = [...by.values()].map((r) => ({ ...r, revenue_cents: r.billed_cents - r.credits_cents })).sort((a, b) => String(a.community || '').localeCompare(String(b.community || '')));
  const sum = (k) => rows.reduce((t, r) => t + r[k], 0);
  return { start, end, rows, totals: { billed_cents: sum('billed_cents'), credits_cents: sum('credits_cents'), revenue_cents: sum('revenue_cents'), receivable_cents: sum('receivable_cents'), credits_on_paid_cents: sum('credits_on_paid_cents') } };
}

module.exports = { planAssociationEffect, loadContext, recordCreditMemo, memosForInvoices, netInvoice, revenueAndReceivable, isBedrockVendor };
