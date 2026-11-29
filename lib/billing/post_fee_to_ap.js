// ============================================================================
// lib/billing/post_fee_to_ap.js
// ----------------------------------------------------------------------------
// Post a Bedrock invoice (our own management/activity bill) into the
// ASSOCIATION's Accounts Payable, so the association pays Bedrock. This is the
// other side of the invoices table: Bedrock's AR ↔ the association's AP.
//
// Ed 2026-08-25: approve the package by email → Tessa posts it to AP. HARD
// CUTOFF at 2026-08-01: invoices for periods before the cutoff, and communities
// whose books stayed in Vantaca (books_of_record <> 'trusted', e.g. Eaglewood),
// do NOT post here — Vantaca handles those. New bills for trustEd-books
// communities post to trustEd AP.
//
// Reuses the normal AP engine, so the payable lands AWAITING_APPROVAL and posts
// its accrual JE exactly like any bill. Idempotent: the (community, vendor,
// vendor_invoice_number) unique constraint makes a double-post impossible, and
// we pre-check it for a clean skip.
//
// Ed 2026-11-29 (three defects on the first owner-authorized bill):
//   dates    the bill carries the Bedrock invoice's own date (activity invoice
//            with none: its service period end), never the posting day, and its
//            service period (ap_invoices.service_period_start/end), so the
//            month-end cutoff review sees it in its service month. A closed
//            month is never posted into (see billDates).
//   coding   activity lines code by rate-card category to account roles
//            resolved by name (lib/ap/line_rules codeActivityLine); a line that
//            cannot be coded is held for review, never sent to 5810 silently.
// ============================================================================

const CUTOFF_DATE = '2026-08-01';                 // hard cutover to trustEd books
const { BEDROCK_MGMT_CO_ID } = require('../company');
const BEDROCK_PAYEE_NAME = 'Bedrock Association Management';

// The association's expense account for the management fee. Prefer an exact
// "Management Fees" account; fall back to the closest management/admin expense;
// null lets the AP engine auto-code and flag for review.
async function findManagementFeeAccount(supabase, communityId) {
  const { data } = await supabase.from('chart_of_accounts')
    .select('id, account_number, account_name')
    .eq('community_id', communityId).eq('account_type', 'expense')
    .eq('is_active', true).eq('is_summary', false)
    .limit(500);
  const accounts = data || [];
  const pick = (re) => accounts.find((a) => re.test(String(a.account_name || '')));
  return (pick(/management\s*fee/i) || pick(/\bmanagement\b/i) || pick(/administrativ/i) || null);
}

// Bedrock as a PAYEE in the association's vendor list (mgmt-co level, shared).
async function findOrCreateBedrockPayee(supabase) {
  const { data: existing } = await supabase.from('vendors')
    .select('id, name')
    .eq('management_company_id', BEDROCK_MGMT_CO_ID)
    // "Bedrock Association Management" or "..., LLC" (the record that exists): never a second payee.
    .ilike('name', `${BEDROCK_PAYEE_NAME}%`).order('created_at', { ascending: true }).limit(1).maybeSingle();
  if (existing) return existing;
  const { data: created, error } = await supabase.from('vendors').insert({
    management_company_id: BEDROCK_MGMT_CO_ID,
    name: BEDROCK_PAYEE_NAME, payee_name: BEDROCK_PAYEE_NAME,
    category: 'Management', is_active: true, is_1099_vendor: false, payment_terms_days: 0,
  }).select('id, name').single();
  if (error) { console.warn('[post_fee_to_ap] payee create failed:', error.message); return null; }
  return created;
}

const day = (d) => (d ? String(d).slice(0, 10) : null);
const nextDay = (d) => { const x = new Date(`${day(d)}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + 1); return x.toISOString().slice(0, 10); };

/**
 * PURE. The AP bill's dates from the Bedrock invoice (Ed 2026-11-29: never the posting day).
 *   invoice_date  the Bedrock invoice's own date (invoices.invoice_date); an invoice with none
 *                 (an activity invoice) uses its service period end
 *   posting_date  the accrual's GL date: the invoice date, unless the books are closed through
 *                 it, then the first open day after the close. A closed month is never posted
 *                 into (the GL poster refuses it anyway); the bill keeps its own date and service
 *                 period, so it reads as a prior-period item rather than vanishing.
 * Accrual close policy: when the service month is still open and the invoice is dated after it,
 * the bill posts on its invoice date and the month-end cutoff review (lib/close/gather
 * gatherCutoff CUT-01, lib/accounting/cutoff_adjustments) sees it by its service period as a late
 * bill and proposes the accrual into the service month. Nothing here posts into another period.
 */
function billDates(inv, closedThrough = null) {
  const invoice_date = day(inv.invoice_date) || day(inv.service_period_end);
  if (!invoice_date) return { error: 'no_invoice_date' };
  const closed = day(closedThrough);
  const posting_date = closed && invoice_date <= closed ? nextDay(closed) : invoice_date;
  return { invoice_date, posting_date, closed_through: closed, moved_out_of_closed_period: posting_date !== invoice_date };
}

/**
 * PURE. The AP lines for a Bedrock invoice. Returns { lines, review: [reasons], coded: [labels] }.
 *  - management-fee lines (a fixed invoice, or a contract_fixed line) use the community's contract
 *    line rules (vendor_line_rules) and otherwise the management-fee account, as before;
 *  - activity lines (reimbursables, owner charges) use lib/ap/line_rules codeActivityLine: contract
 *    rule, else the built-in category role resolved by account name. A line that cannot be coded is
 *    held for review (no account, never a silent management-fee fallback).
 *  - the lines must add to the invoice total. A fixed invoice that does not posts one management-fee
 *    line, as before; an activity invoice that does not (or has no lines) posts one line held for review.
 */
function buildLines({ inv, items, totalCents, rules = [], accounts = [], community = {}, mgmtAccount = null }) {
  const LR = require('../ap/line_rules');
  const isFixed = inv.invoice_type === 'fixed';
  const label = isFixed ? 'Bedrock management fee' : 'Bedrock activity & reimbursables';
  const review = []; const coded = [];
  const mgmtLine = (li) => {
    const r = LR.ruleForLine(rules, li.description);
    if (r && !r.ambiguous && r.gl_account_id) { coded.push(`contract rule /${r.pattern}/`); return r.gl_account_id; }
    if (mgmtAccount) coded.push(`management fee: ${mgmtAccount.account_number} ${mgmtAccount.account_name}`);
    return mgmtAccount ? mgmtAccount.id : null;   // null: the AP engine auto-codes and flags it, as before
  };
  const single = (why) => {
    if (isFixed) return { lines: [{ description: `${label} — ${inv.invoice_number} (${inv.service_period_start})`, amount_cents: totalCents, gl_account_id: mgmtAccount ? mgmtAccount.id : null }], review, coded: mgmtAccount ? [`management fee: ${mgmtAccount.account_number} ${mgmtAccount.account_name}`] : [] };
    review.push(why);
    return { lines: [{ description: `${label} — ${inv.invoice_number} (${inv.service_period_start})`, amount_cents: totalCents, gl_account_id: null, review_reason: why }], review, coded: [] };
  };
  const list = (items || []).filter((li) => Math.round(Number(li.amount || 0) * 100) !== 0);
  if (!list.length) return single('the activity invoice has no line items to code');
  // A fixed invoice with no contract rules keeps its one-line posting (unchanged behaviour).
  if (isFixed && !rules.length) return single(null);
  const lines = list.map((li) => {
    const amount_cents = Math.round(Number(li.amount || 0) * 100);
    const description = `${li.description} — ${inv.invoice_number}`;
    if (isFixed || li.source === 'contract_fixed') return { description, amount_cents, gl_account_id: mgmtLine(li) };
    const c = LR.codeActivityLine({ category: li.category, description: li.description }, { rules, accounts, community });
    if (c.gl_account_id) { coded.push(c.coded); return { description, amount_cents, gl_account_id: c.gl_account_id }; }
    review.push(c.review);
    return { description, amount_cents, gl_account_id: null, review_reason: c.review };
  });
  if (lines.reduce((t, l) => t + l.amount_cents, 0) !== totalCents) {
    console.warn('[post_fee_to_ap] line items do not add to the invoice total', { invoice: inv.invoice_number, total_cents: totalCents });
    review.length = 0; coded.length = 0;
    return single('the line items do not add to the invoice total');
  }
  return { lines, review, coded };
}

/**
 * Post one Bedrock invoice into the association's AP. Returns a result object;
 * never throws for a business skip (pre-cutoff, Vantaca books, void, already posted).
 * Two callers, one path: the owner's "approved" reply to a billing-package review
 * (lib/ea/tessa_inbox, the whole package, via 'email'), and an owner authorization of
 * ONE invoice (lib/authorization/bedrock_invoice_ap, via 'owner_authorization').
 * Recording only: the payable lands awaiting approval; nothing here pays it.
 * deps (tests): { createInvoice, closedThroughDate }.
 */
async function postBedrockInvoiceToAP(supabase, { invoiceId, approvedBy, via = 'email' }, deps = {}) {
  const { data: inv, error } = await supabase.from('invoices')
    .select('id, community_id, invoice_number, invoice_type, invoice_date, service_period_start, service_period_end, total, status')
    .eq('id', invoiceId).maybeSingle();
  if (error) throw error;
  if (!inv) return { invoiceId, skipped: true, reason: 'invoice_not_found' };
  if (inv.status === 'void') return { invoiceId, invoice_number: inv.invoice_number, skipped: true, reason: 'invoice_void' };

  // Cutoff by the invoice's own service period. A package can mix a post-cutoff
  // management fee (→ trustEd) and a pre-cutoff activity bill (→ Vantaca).
  if (!inv.service_period_start || inv.service_period_start < CUTOFF_DATE) {
    return { invoiceId, invoice_number: inv.invoice_number, skipped: true, reason: 'pre_cutoff_goes_to_vantaca', period: inv.service_period_start };
  }

  const { data: comm } = await supabase.from('communities')
    .select('id, name, books_of_record').eq('id', inv.community_id).maybeSingle();
  if (!comm) return { invoiceId, skipped: true, reason: 'community_not_found' };
  if ((comm.books_of_record || 'trusted') !== 'trusted') {
    return { invoiceId, invoice_number: inv.invoice_number, skipped: true, reason: `books_in_${comm.books_of_record}_goes_to_vantaca` };
  }

  // Management fees before their commencement (Ed 2026-11-29, lib/billing/fee_commencement) never reach the
  // association's AP: a fixed (management-fee) invoice for a period the fees had not begun is skipped, loudly.
  if (inv.invoice_type === 'fixed') {
    const FC = require('./fee_commencement');
    const gate = FC.feesForPeriod(await FC.forCommunity(supabase, inv.community_id), inv.service_period_start, inv.service_period_end || inv.service_period_start);
    if (!gate.allowed) { console.warn('[post_fee_to_ap] management fee before commencement not posted', JSON.stringify({ invoice: inv.invoice_number, reason: gate.reason })); return { invoiceId, invoice_number: inv.invoice_number, skipped: true, reason: 'management_fees_not_commenced', detail: gate.reason }; }
  }

  const totalCents = Math.round(Number(inv.total || 0) * 100);   // invoices.total is DOLLARS
  if (totalCents <= 0) return { invoiceId, invoice_number: inv.invoice_number, skipped: true, reason: 'zero_total' };

  const payee = await findOrCreateBedrockPayee(supabase);
  if (!payee) return { invoiceId, skipped: true, reason: 'no_payee' };

  // Idempotency: the AP (community, vendor, vendor_invoice_number) unique
  // constraint makes a double-post impossible; pre-check for a clean skip.
  const { data: existingAp } = await supabase.from('ap_invoices')
    .select('id').eq('community_id', inv.community_id).eq('vendor_id', payee.id)
    .eq('vendor_invoice_number', inv.invoice_number).maybeSingle();
  if (existingAp) return { invoiceId, invoice_number: inv.invoice_number, skipped: true, reason: 'already_posted', ap_invoice_id: existingAp.id };

  // Dates: the Bedrock invoice's own date, never the posting day; a closed month is never posted into.
  const closedThroughDate = deps.closedThroughDate || require('../accounting/posting').closedThroughDate;
  const dates = billDates(inv, await closedThroughDate(inv.community_id));
  if (dates.error) return { invoiceId, invoice_number: inv.invoice_number, skipped: true, reason: dates.error };

  // Coding (Ed 2026-10-14 contract split + 2026-11-29 activity roles): one AP line per Bedrock line.
  const glId = await findManagementFeeAccount(supabase, inv.community_id);
  const LR = require('../ap/line_rules');
  const rules = await LR.loadRules(supabase, { communityId: inv.community_id, vendorId: payee.id });
  const { data: items } = await supabase.from('invoice_line_items').select('description, amount, sort_order, category, source').eq('invoice_id', inv.id).order('sort_order', { ascending: true }).limit(200);
  let accounts = []; let settings = {};
  if (inv.invoice_type !== 'fixed') {
    const { data: coa, error: coaErr } = await supabase.from('chart_of_accounts')
      .select('id, account_number, account_name, account_type, is_active, is_summary')
      .eq('community_id', inv.community_id).in('account_type', ['expense', 'liability']).eq('is_active', true).limit(2000);
    if (coaErr) throw new Error(`chart of accounts: ${coaErr.message}`);
    accounts = coa || [];
    // Owner-charge settings decide whether an ARC fee / certified letter is recovered from the owner (clearing).
    const { data: s, error: sErr } = await supabase.from('communities').select('acc_fee_payer, certified_fee_autopost').eq('id', inv.community_id).maybeSingle();
    if (sErr) console.warn('[post_fee_to_ap] owner-charge settings unreadable; owner-recovered lines will be held for review', { community: inv.community_id, error: sErr.message });
    settings = s || {};
  }
  const built = buildLines({ inv, items, totalCents, rules, accounts, community: settings, mgmtAccount: glId });
  const needsReview = built.review.length > 0;
  if (needsReview) console.warn('[post_fee_to_ap] Bedrock invoice lines held for review (not coded)', JSON.stringify({ invoice: inv.invoice_number, community: inv.community_id, review: built.review }));

  const createInvoice = deps.createInvoice || require('../accounting/ap_engine').createInvoice;
  const notes = [
    `Bedrock ${inv.invoice_type} invoice ${inv.invoice_number}, approved by ${approvedBy || 'Ed'} via ${via === 'owner_authorization' ? 'owner authorization' : 'email'}. Posted to the association's AP for payment.`,
    `Service ${inv.service_period_start} to ${inv.service_period_end || inv.service_period_start}; invoice dated ${dates.invoice_date}.`,
    dates.moved_out_of_closed_period ? `The books are closed through ${dates.closed_through}, so the accrual posts ${dates.posting_date} (a prior-period item), not in the closed month.` : null,
    needsReview ? `Held for review, not coded: ${built.review.join('; ')}.` : null,
  ].filter(Boolean).join(' ');
  try {
    const result = await createInvoice({
      community_id: inv.community_id,
      vendor_id: payee.id,
      vendor_invoice_number: inv.invoice_number,
      invoice_date: dates.invoice_date,
      posting_date: dates.posting_date,
      service_period_start: day(inv.service_period_start),
      service_period_end: day(inv.service_period_end) || day(inv.service_period_start),
      subtotal_cents: totalCents,
      total_cents: totalCents,
      lines: built.lines,
      ...(needsReview ? { needs_review: true } : {}),
      notes,
    });
    return { invoiceId, invoice_number: inv.invoice_number, posted: true, community: comm.name, amount_cents: totalCents, ap_invoice_id: result && result.invoice ? result.invoice.id : null,
      invoice_date: dates.invoice_date, posting_date: dates.posting_date, service_period_start: day(inv.service_period_start), service_period_end: day(inv.service_period_end),
      needs_review: needsReview, review: built.review,
      coded: needsReview ? `needs review: ${built.review.join('; ')}` : ([...new Set(built.coded)].join('; ') || 'auto (needs review)') };
  } catch (e) {
    // Unique-constraint race → already posted; anything else is a real error.
    if (/duplicate key|unique/i.test(e.message || '')) return { invoiceId, invoice_number: inv.invoice_number, skipped: true, reason: 'already_posted_race' };
    throw e;
  }
}

module.exports = { postBedrockInvoiceToAP, findOrCreateBedrockPayee, findManagementFeeAccount, billDates, buildLines, CUTOFF_DATE, BEDROCK_PAYEE_NAME };
