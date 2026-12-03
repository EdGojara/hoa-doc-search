// ============================================================================
// lib/authorization/ap_autodrafts.js  (Ed 2026-11-28, migration 590)
// ----------------------------------------------------------------------------
// The Owner Authorization Service for recording a CLEARED automatic (ACH) draft
// against its Payables bill: the step the staff "Record autodraft" / mark-paid
// button performs (POST /api/ap/invoices/:id/mark-paid -> ap_engine.recordPayment).
// Ed: "We should not require a staff member to press Record simply because the AI
// lacks access to that function", "using the appropriate existing accounting and
// authorization controls."
//
// Each item is one bill + the bank line that shows the draft cleared. The request
// is built in the database (owner_authorization_request_ap_autodrafts): the bill
// must be marked as an automatic draft, accrued (posted to the GL), not voided,
// with the exact open amount equal to the bank debit on the association's own
// statement. Tessa emails the owner the vendor, bill, amount and bank line; on
// "approved", Emma records it through the SAME ap_engine.recordPayment (with its
// opening-AP guard, the financials-enabled gate and the autopay double-payment
// rule), only if the bill and the bank line are unchanged (ap_autodraft_sha256).
// Attributed to the owner's authorization. Moves no money (the bank already did).
//
// Emma's standing authority (Ed 2026-11-28): "approve and record recurring utility invoices that have already
// been paid through automatic bank drafts, provided the invoice and bank transaction agree ... includes other
// routine recurring expenses already paid through authorized automatic drafts ... check for existing invoices,
// expenses and payments to prevent duplicate recording ... Unusual, unsupported or disputed transactions should
// be escalated to Amanda. Authorization to initiate new payments remains unchanged."
// So a bill AWAITING APPROVAL or ON HOLD (never disputed) whose draft already cleared is, in one standing
// execution: approved and accrued through the existing ap_engine path, then its cleared bank line recorded as
// the payment. Every condition below must hold (draftChecks); anything else goes to Amanda's review with the
// reason. Nothing here initiates a payment: it records a bank line that already cleared.
// ============================================================================
const crypto = require('crypto');

const AGENT_ID = 'ai-team:emma';
const SCOPE = 'ap_autodraft_records';
const must = async (q, w) => { const { data, error } = await q; if (error) throw new Error(`${w}: ${error.message}`); return data; };
const usd = (c) => (Number(c) < 0 ? '-' : '') + '$' + (Math.abs(Number(c)) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const esc = (x) => String(x == null ? '' : x).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** PURE: does this bank line clear this bill? exact open amount, a debit, within `days` of the due date. */
// A card purchase is paid at the point of sale, often before the invoice is dated (2026-11-29): a card bank line
// may be up to CARD_DAYS_BEFORE days before the invoice date, plus the usual window after the due / invoice date.
const CARD_DAYS_BEFORE = 30;
const CARD_RE = /\b(POS|POINT OF SALE|DEBIT CARD|DEBIT CRD|DBT CRD|DBT CARD|CHECK ?CARD|CARD PURCHASE|PURCHASE AUTHORIZED|VISA|MASTERCARD|MC DEBIT|DDA PURCHASE\w*|PURCHASE ?(?:SIG|PIN))\b/i;   // the bank prints card purchases as "DDA PURCHASESIG" / "PURCHASEPIN"
/** PURE: is this bank line a card purchase (the card account, or a POS / debit-card description)? */
function isCardLine(line, account = null) {
  if (account && /card/i.test([account.account_name, account.nickname, account.label, account.description, account.account_type].filter(Boolean).join(' '))) return true;
  return CARD_RE.test(String(line.description || ''));
}
const dayDiff = (a, b) => (new Date(`${String(a).slice(0, 10)}T00:00:00Z`) - new Date(`${String(b).slice(0, 10)}T00:00:00Z`)) / 864e5;
function clears(bill, line, { days = 10, card = false } = {}) {
  const owed = Number(bill.total_cents || 0) - Number(bill.amount_paid_cents || 0);
  if (owed <= 0 || Number(line.amount_cents) !== -owed) return false;
  const anchor = bill.due_date || bill.invoice_date;
  if (!anchor) return true;
  if (Math.abs(dayDiff(line.posting_date, anchor)) <= days) return true;
  // card purchase: from CARD_DAYS_BEFORE days before the invoice date up to the usual window after the due / invoice date
  if (card && bill.invoice_date) return dayDiff(line.posting_date, bill.invoice_date) >= -CARD_DAYS_BEFORE && dayDiff(line.posting_date, anchor) <= days;
  return false;
}

/** Bank lines on the bill's association that clear it (completed statements only). */
async function clearingLines(supabase, bill, { days = 10 } = {}) {
  const owed = Number(bill.total_cents || 0) - Number(bill.amount_paid_cents || 0);
  if (owed <= 0) return [];
  const { fetchAll } = require('../db/fetch_all');
  const imports = await fetchAll(supabase, 'bank_statement_imports', { select: 'id', filters: { community_id: bill.community_id, status: 'completed' } });
  if (!imports.length) return [];
  const rows = await must(supabase.from('bank_statement_transactions').select('id, posting_date, amount_cents, description, bank_statement_import_id').in('bank_statement_import_id', imports.map((i) => i.id).slice(0, 300)).eq('amount_cents', -owed).limit(20), 'bank lines');
  return rows.filter((l) => clears(bill, l, { days, card: isCardLine(l) }));
}

const words = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length >= 3 && !['THE', 'LLC', 'INC', 'CORP', 'CO', 'COMPANY', 'OF', 'AND', 'ACH', 'DEBIT', 'PAYMENT', 'BILL'].includes(w));

/**
 * PURE. Emma's conditions for recording a cleared automatic draft against a bill. facts:
 *   { bill, line, priorDraftBills (count of this vendor's earlier bills paid by draft), duplicates (other live bills with the
 *     same vendor, invoice number and amount), lineRecorded (the bank line already in the GL as an expense or payment), accrual
 *     (the bill's posting entry: { status, ap_credit_cents, own } or null) }
 * Returns { mode: 'record' | 'approve_accrue_record', problems: [...] } ; problems go to Amanda's review.
 */
// ON HOLD (Ed 2026-12-03, superseding the 12/02 refusal): "The cleared-bank-draft exception remains authorized. Emma can
// record a payment that has already cleared the bank, even if the invoice was on hold, provided the payment is verified
// and cannot be duplicated. This does not authorize releasing funds or removing an existing hold on future payments."
// So a bill on hold whose draft ALREADY CLEARED is recorded (mode 'record_on_hold'): accrued if it is not yet, the cleared
// bank line recorded as the payment (activity 'recorded', the bank line as evidence), and NOTHING ELSE. It is never
// approved or released (approveInvoice is not called), and the hold is kept: payment_hold_kept_at (migration 645) makes a
// later payment void return the bill to on_hold, never to awaiting approval or approved.
// "Verified and cannot be duplicated" is strict here: every condition must hold. Any unmet condition REFUSES the item
// (it is never routed to a review that could clear it), and a bill held as a suspected duplicate is never recorded.
const ON_HOLD_REFUSAL = 'the bill is on hold: only a verified, cleared automatic draft is recorded against it, and this one is not verified';
const ON_HOLD_DUPLICATE = 'the bill is held as a suspected duplicate: nothing is recorded against it until a person clears the duplicate flag';
function draftChecks(f) {
  const { bill, line } = f; const pr = []; let refusals = [];
  const status = bill.status;
  const mode = status === 'awaiting_approval' ? 'approve_accrue_record' : status === 'on_hold' ? 'record_on_hold' : 'record';
  if (status === 'on_hold' && ['on_hold', 'suspected_duplicate'].includes(String(bill.dedup_status || ''))) refusals.push(ON_HOLD_DUPLICATE);
  else if (status === 'disputed') pr.push('the bill is disputed');
  else if (!['awaiting_approval', 'approved', 'partially_paid', 'on_hold'].includes(status)) pr.push(`the bill is ${status}`);
  const vendorWords = words(bill.vendors && bill.vendors.name);
  const desc = String(line.description || '').toUpperCase();
  const namesVendor = vendorWords.length && vendorWords.some((w) => desc.includes(w));
  const card = f.card === true || isCardLine(line);
  const inWindow = clears(bill, line, { days: 15 });
  const cardWindow = !inWindow && card && clears(bill, line, { days: 15, card: true });
  if (!inWindow && !cardWindow) pr.push('the bank line does not equal the bill\'s open amount within the date window');
  // a card purchase dated before the invoice is accepted only when the bank description names the vendor
  if (cardWindow && !namesVendor) pr.push('a card purchase made before the invoice date must name the vendor in the bank description');
  const acctKey = String(bill.account_number || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const namesAccount = acctKey.length >= 4 && desc.replace(/[^A-Z0-9]/g, '').includes(acctKey);
  if (bill.is_ach_autopay !== true && !(f.priorDraftBills > 0) && !namesVendor && !namesAccount) pr.push('the vendor is not shown to be a recurring draft payee (no earlier bill paid by draft, and the bank line names neither the vendor nor its account)');
  if (f.duplicates > 0) pr.push(`${f.duplicates} other bill(s) have the same vendor, invoice number and amount`);
  if (f.lineRecorded) pr.push(`the bank line is already recorded (${f.lineRecorded})`);
  if (bill.posting_journal_entry_id && !(f.accrual && f.accrual.own)) pr.push('the bill\'s posting is not exactly its own accrual');
  if (mode === 'record' && !bill.posting_journal_entry_id) pr.push('the bill is approved but not accrued');
  // On hold: verified means every condition holds; an unmet one refuses (nothing a review could clear).
  if (mode === 'record_on_hold' && pr.length) { refusals = [...refusals, ...pr.map((t) => `${ON_HOLD_REFUSAL} (${t})`)]; return { mode, problems: refusals, refusals }; }
  return { mode, problems: [...refusals, ...pr], refusals };
}

async function draftFacts(supabase, bill, line) {
  const id = line.id;
  // the bank line already recorded: an entry naming it, or a payment noting it
  // the bank line's cash account (its statement's bank account -> GL account), for the offset rule below
  let cashAccountId = null; let ba = null;
  if (line.bank_statement_import_id) {
    const { data: imp } = await supabase.from('bank_statement_imports').select('bank_account_id').eq('id', line.bank_statement_import_id).maybeSingle();
    if (imp && imp.bank_account_id) ({ data: ba } = await supabase.from('bank_accounts').select('*').eq('id', imp.bank_account_id).maybeSingle());
    if (ba && ba.gl_account_number) { const { data: a } = await supabase.from('chart_of_accounts').select('id').eq('community_id', bill.community_id).eq('account_number', ba.gl_account_number).maybeSingle(); cashAccountId = a ? a.id : null; }
  }
  // An entry offset by a linked correction or a reversal, netting to zero on the line's cash account, no longer records it.
  const { offsetOnAccount } = require('../accounting/je_status');
  const { data: jeAll } = await supabase.from('journal_entries').select('id, reference').eq('community_id', bill.community_id).neq('status', 'voided')
    .or(`source_reference.eq.bank:${id},source_reference.like.bankrec:${id}%`).limit(10);
  const je = [];
  for (const j of jeAll || []) if (!(await offsetOnAccount(supabase, j.id, cashAccountId))) je.push(j);
  const { data: pay } = await supabase.from('ap_payments').select('id').eq('community_id', bill.community_id).neq('status', 'voided').ilike('notes', `%${id}%`).limit(1);
  const lineRecorded = (je && je[0] && je[0].reference) || (pay && pay[0] && `payment ${pay[0].id.slice(0, 8)}`) || null;
  let duplicates = 0;
  if (bill.vendor_invoice_number) {
    const { data: d } = await supabase.from('ap_invoices').select('id').eq('community_id', bill.community_id).eq('vendor_id', bill.vendor_id).eq('vendor_invoice_number', bill.vendor_invoice_number)
      .eq('total_cents', bill.total_cents).neq('status', 'voided').neq('id', bill.id).limit(5);
    duplicates = (d || []).length;
  }
  // earlier bills of this vendor paid by an automatic draft
  const { data: prior } = await supabase.from('ap_payments').select('id').eq('community_id', bill.community_id).eq('vendor_id', bill.vendor_id).eq('payment_method', 'ach').neq('status', 'voided').limit(3);
  let accrual = null;
  if (bill.posting_journal_entry_id) {
    const { data: j } = await supabase.from('journal_entries').select('id, status, source_module, source_reference').eq('id', bill.posting_journal_entry_id).maybeSingle();
    const { data: ls } = await supabase.from('journal_entry_lines').select('debit_cents, credit_cents, chart_of_accounts(account_number)').eq('journal_entry_id', bill.posting_journal_entry_id);
    const apCredit = (ls || []).filter((l) => l.chart_of_accounts && ['2000', '20100'].includes(String(l.chart_of_accounts.account_number))).reduce((t, l) => t + Number(l.credit_cents || 0) - Number(l.debit_cents || 0), 0);
    accrual = j ? { status: j.status, ap_credit_cents: apCredit, own: j.status === 'posted' && apCredit === Number(bill.total_cents) && (j.source_reference === bill.id || j.source_module === 'ap_invoice' || j.source_module === 'manual') } : null;
  }
  // the bank account the line is on: a card account makes the line a card purchase
  const card = isCardLine(line, ba || null);
  return { bill, line, priorDraftBills: (prior || []).length, duplicates, lineRecorded, accrual, card: card || isCardLine(line) };
}

async function buildPackage(supabase, items) {
  const checks = []; const problems = [];
  for (const it of items) {
    const bill = await must(supabase.from('ap_invoices').select('*, vendors(name)').eq('id', it.invoice_id).single(), 'bill');
    const line = await must(supabase.from('bank_statement_transactions').select('id, posting_date, amount_cents, description, bank_statement_import_id').eq('id', it.bank_transaction_id).single(), 'bank line');
    const d = draftChecks(await draftFacts(supabase, bill, line));
    if (d.problems.length) problems.push({ invoice_id: it.invoice_id, problems: d.problems });
    checks.push({ bill, line, mode: d.mode });
  }
  return { ok: !problems.length, problems, checks };
}

function requestSubject(code, checks) {
  const total = checks.reduce((t, c) => t + (Number(c.bill.total_cents) - Number(c.bill.amount_paid_cents || 0)), 0);
  return `Owner authorization ${code}: record ${checks.length} cleared automatic draft${checks.length === 1 ? '' : 's'} (${usd(total)})`;
}

function renderRequest({ subject, checks, communityName, expiresAt }) {
  const blocks = checks.map((c, i) => `${i + 1}. ${(c.bill.vendors && c.bill.vendors.name) || 'vendor'} bill ${c.bill.vendor_invoice_number || ''}, ${usd(Number(c.bill.total_cents) - Number(c.bill.amount_paid_cents || 0))} open, due ${c.bill.due_date || '(no due date)'}\n   Cleared the bank ${String(c.line.posting_date).slice(0, 10)}: "${String(c.line.description || '').slice(0, 80)}" ${usd(c.line.amount_cents)}`);
  const intro = `${checks.length} automatic draft${checks.length === 1 ? ' has' : 's have'} cleared ${communityName}'s bank account and match${checks.length === 1 ? 'es' : ''} the bill exactly. Recording it is the step the staff "Record autodraft" button performs.`;
  const how = `Reply "approved" to authorize recording exactly these payments. Emma records each through Payables (Dr Accounts Payable / Cr Cash, ACH), with every existing Payables control re-run, only if the bill and the bank line are unchanged, and reports back. Nothing is paid by this: the bank already drafted it. Reply anything else (or nothing) and nothing happens. This request expires ${expiresAt}.`;
  const text = ['Ed,', '', intro, '', how, '', ...blocks, '', 'Tessa'].join('\n');
  return { subject, text, html: `<p>Ed,</p><p>${esc(intro)}</p><p>${esc(how)}</p><pre style="font-family:Consolas,monospace;font-size:12px;white-space:pre-wrap">${esc(blocks.join('\n\n'))}</pre><p>Tessa</p>` };
}

async function requestAuthorization({ supabase, rpc, send, items, ownerEmail, fromMailbox, summary, requestedBy = AGENT_ID, hours = 72, escalation = null }) {
  const pkg = await buildPackage(supabase, items);
  // Standing authority (migration 596): a covered class is executed by the teammate, never requested of the owner,
  // unless standing.authorize escalated it (over a limit, unusual, restricted) and the caller passes that escalation.
  await require('./standing').assertRequestAllowed(supabase, { scope: SCOPE, communityIds: [...new Set(pkg.checks.map((c) => c.bill.community_id))], escalation });
  if (!pkg.ok) throw Object.assign(new Error('not requested; fix first: ' + pkg.problems.map((p) => p.problems.join('; ')).join(' | ')), { code: 'verification_failed', problems: pkg.problems });
  const open = await must(supabase.from('owner_authorizations').select('id, subject, items').eq('scope', SCOPE).in('status', ['requested', 'authorized']).limit(100), 'open requests');
  const ids = items.map((i) => i.invoice_id);
  const dup = open.find((a) => (a.items || []).some((i) => ids.includes(i.invoice_id)));
  if (dup) return { id: dup.id, subject: dup.subject, existing: true };
  const comms = await must(supabase.from('communities').select('id, name').in('id', [...new Set(pkg.checks.map((c) => c.bill.community_id))]), 'communities');
  const subject = requestSubject(crypto.randomBytes(4).toString('hex').toUpperCase(), pkg.checks);
  const r = await rpc('owner_authorization_request_ap_autodrafts', { p_subject: subject, p_summary: summary, p_items: items, p_owner_email: ownerEmail, p_requested_by: requestedBy, p_hours: hours });
  const expiresAt = new Date(Date.now() + hours * 3600e3).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  const mail = renderRequest({ subject, checks: pkg.checks, communityName: comms.map((c) => c.name).join(', '), expiresAt });
  const sent = await send({ from: fromMailbox, to: ownerEmail, subject: mail.subject, text: mail.text, html: mail.html });
  if (!sent || !sent.internetMessageId || !sent.conversationId) throw new Error('the request email was not sent with a message identity; nothing can authorize it');
  await rpc('owner_authorization_sent', { p_id: r.id, p_message_id: sent.internetMessageId, p_conversation_id: sent.conversationId });
  await require('./index').recordEvents(supabase, (r.items || []).flatMap((i) => ['requested', 'sent'].map((event) => ({ community_id: i.community_id, authority_kind: 'request', authorization_id: r.id,
    action_type: 'ap_autodraft_record', target_id: i.invoice_id, fingerprint: i.fingerprint, event, channel: 'email', requested_by: requestedBy,
    evidence: event === 'sent' ? { subject, request_message_id: sent.internetMessageId, conversation_id: sent.conversationId } : { summary, amount_cents: i.amount_cents } }))));
  return { id: r.id, subject, items: (r.items || []).length };
}

async function executeAuthorized(ctx, authorization) {
  const { supabase } = ctx;
  if (authorization.status !== 'authorized' || authorization.scope !== SCOPE || !authorization.authorized_by_email) throw Object.assign(new Error('no authorized automatic-draft authorization'), { code: 'approval_required' });
  const e = authorization.evidence || {};
  const actor = `recorded by Emma under owner authorization ${authorization.id} (${authorization.authorized_by_email}${e.channel === 'owner_chat' ? `, authorized in chat ${e.message_timestamp}` : ''})`;
  const { results } = await recordItems(ctx, authorization.items || [], actor, 'autodraft_owner_authorization');
  const failed = results.filter((r) => !r.ok).length;
  if (!failed && ctx.rpc) await ctx.rpc('owner_authorization_mark_executed', { p_id: authorization.id, p_execution: { recorded: results.length, results, executed_by: AGENT_ID } });
  return { ok: !failed, recorded: results.length - failed, failed, results };
}

// Standing authority (migration 596, lib/authorization/standing): the same recording under the teammate's
// recorded authority, the same fingerprint check and every duplicate check re-run; the actor names the AI
// employee and the authority <id>, never a person.
async function executeStanding(ctx, { items, actor }) {
  if (!/under standing authority [0-9a-f-]{36}/.test(String(actor || '')) || /@/.test(String(actor))) throw Object.assign(new Error('a standing-authority recording names the AI employee and the authority, never a person'), { code: 'approval_required' });
  const { results } = await recordItems(ctx, items, `recorded by ${actor}`, 'autodraft_standing_authority');
  const failed = results.filter((r) => !r.ok).length;
  return { ok: !failed, recorded: results.length - failed, failed, results };
}

async function recordItems(ctx, items, recordedBy, via = 'autodraft') {
  const { supabase } = ctx;
  const recordPayment = ctx.recordPayment || require('../accounting/ap_engine').recordPayment;
  const results = [];
  for (const item of items) {
    const res = { invoice_id: item.invoice_id, amount_cents: item.amount_cents };
    try {
      const { data: fp, error } = await supabase.rpc('ap_autodraft_sha256', { p_invoice_id: item.invoice_id, p_bank_transaction_id: item.bank_transaction_id });
      if (error) throw new Error(error.message);
      if (fp !== item.fingerprint) throw new Error('the bill or the bank line changed after the owner authorized it; not recorded');
      let bill = await must(supabase.from('ap_invoices').select('id, community_id, vendor_id, total_cents, amount_paid_cents, status, posting_journal_entry_id, vendor_invoice_number, coded_gl_account_id').eq('id', item.invoice_id).single(), 'bill');
      // The bill as it is NOW must still be in the state the item was prepared for: an on-hold bill is recorded only
      // under 'record_on_hold' (never approved), and an item prepared to approve a bill that is no longer awaiting
      // approval is refused.
      if (bill.status === 'on_hold' && item.mode !== 'record_on_hold') throw Object.assign(new Error('the bill is on hold: it is recorded only as a verified cleared draft (record_on_hold), never approved; not recorded'), { code: 'bill_on_hold' });
      if (item.mode === 'record_on_hold' && bill.status !== 'on_hold') throw Object.assign(new Error(`the bill is ${bill.status}, no longer on hold; prepare it again`), { code: 'bill_status_changed' });
      if (item.mode === 'approve_accrue_record' && bill.status !== 'awaiting_approval') throw Object.assign(new Error(`the bill is ${bill.status}, not awaiting approval; not approved or recorded`), { code: 'bill_status_changed' });
      // Never the same bank line twice, whatever the approval path (a review cannot clear this).
      { const full = await must(supabase.from('ap_invoices').select('*, vendors(name)').eq('id', item.invoice_id).single(), 'bill');
        const ln = await must(supabase.from('bank_statement_transactions').select('id, posting_date, amount_cents, description, bank_statement_import_id').eq('id', item.bank_transaction_id).single(), 'bank line');
        const f = await (ctx.draftFacts || draftFacts)(supabase, full, ln);
        if (f.lineRecorded) throw new Error(`the bank line is already recorded (${f.lineRecorded}); not recorded twice`);
        // the payment's cash account is the bank line's own bank account (its statement import), never
        // the community's operating cash: a debit-card draft is paid from the card account
        const imp = ln.bank_statement_import_id ? (await must(supabase.from('bank_statement_imports').select('bank_account_id').eq('id', ln.bank_statement_import_id).limit(1), 'statement import'))[0] : null;
        if (!imp || !imp.bank_account_id) throw new Error('the bank line has no bank account (statement import); not recorded');
        res.bank_account_id = imp.bank_account_id;
        if (f.duplicates) throw new Error(`${f.duplicates} other bill(s) have the same vendor, invoice number and amount; not recorded`);
        // On hold: re-verify every condition on the bill and the bank line as they are now (verified, never duplicated).
        if (item.mode === 'record_on_hold') { const c = draftChecks({ ...f, bill: full, line: ln }); if (c.refusals.length) throw Object.assign(new Error(`${c.refusals.join('; ')}; not recorded`), { code: 'bill_on_hold' }); } }
      // Everything that can refuse is checked BEFORE the bill is approved, so a refusal never leaves it approved.
      const own = await (ctx.ownership || require('../accounting/ownership')).accountingStatusFor(supabase, bill.community_id);
      if (!own.enabled) throw new Error(own.reason || 'financials are not enabled for this association');
      if (Number(bill.total_cents) - Number(bill.amount_paid_cents || 0) !== Number(item.amount_cents)) throw new Error('the open amount changed; not recorded');
      const AE = ctx.apEngine || require('../accounting/ap_engine');
      if (item.mode === 'record_on_hold' && !bill.posting_journal_entry_id) { const acc = await AE.accrueInvoice({ invoice_id: bill.id }); res.accrual_journal_entry_id = acc && acc.journal_entry_id; }
      let approvedHere = false;
      if (item.mode === 'approve_accrue_record') {
        // the bill awaits approval: approve and accrue it through the existing ap_engine path first. Approval is not
        // release: released_for_payment is never written here, so the bill can never be paid by a check run from this.
        if (!bill.posting_journal_entry_id) { const acc = await AE.accrueInvoice({ invoice_id: bill.id }); res.accrual_journal_entry_id = acc && acc.journal_entry_id; }
        await AE.approveInvoice({ invoice_id: bill.id, user_name: `Emma (${recordedBy})`.slice(0, 200), notes: `Approved and accrued: its automatic draft already cleared the bank ${item.posting_date} (bank line ${String(item.bank_transaction_id).slice(0, 8)}); ${recordedBy}` });
        approvedHere = true;
        bill = await must(supabase.from('ap_invoices').select('id, community_id, vendor_id, total_cents, amount_paid_cents, status').eq('id', item.invoice_id).single(), 'bill');
        res.approved = true;
      }
      const owed = Number(bill.total_cents) - Number(bill.amount_paid_cents || 0);
      let out;
      try {
        out = await recordPayment({ community_id: bill.community_id, vendor_id: bill.vendor_id, amount_cents: owed, payment_date: item.posting_date, payment_method: 'ach', bank_account_id: res.bank_account_id, applications: [{ invoice_id: bill.id, applied_cents: owed }],
        source_reference: `bank:${item.bank_transaction_id}`,
        // payment controls (migration 622): Emma records it under her own identity, with the cleared bank line as evidence
        actor: { kind: 'ai_teammate', id: AGENT_ID, name: `Emma (AI teammate): ${recordedBy}`.slice(0, 200) }, activity: 'recorded', recorded_via: via,
        evidence: { bank_transaction_id: item.bank_transaction_id },
        notes: `Automatic draft cleared the bank ${item.posting_date} (bank line ${item.bank_transaction_id}); ${recordedBy}${item.mode === 'record_on_hold' ? '; recorded on a bill ON HOLD (cleared draft only): not approved, not released, the hold is kept' : ''}` });
      } catch (e) {
        // Approve + record are one action: when the recording fails, the approval made for it is undone, so the bill is
        // never left approved without its payment (Ed 2026-12-03). Only a bill this call approved, still unpaid.
        if (approvedHere) {
          const { error: rbErr } = await supabase.from('ap_invoices').update({ status: 'awaiting_approval', approved_at: null, approved_by_user_id: null })
            .eq('id', bill.id).eq('status', 'approved').eq('amount_paid_cents', 0);
          res.approval_undone = !rbErr;
          if (rbErr) console.error('[ap_autodrafts] approval not undone after a failed recording', JSON.stringify({ invoice_id: bill.id, error: rbErr.message }));
        }
        throw e;
      }
      // The hold is kept (migration 645): a later void of this payment returns the bill to on_hold.
      if (item.mode === 'record_on_hold') {
        const { error: hkErr } = await supabase.from('ap_invoices').update({ payment_hold_kept_at: new Date().toISOString() }).eq('id', bill.id);
        res.hold_kept = !hkErr;
        if (hkErr) console.warn('[ap_autodrafts] hold marker not written (migration 645 not applied?)', JSON.stringify({ invoice_id: bill.id, error: hkErr.message }));
      }
      res.ok = true; res.payment_id = out.payment && out.payment.id; res.journal_entry_id = out.payment && out.payment.posting_journal_entry_id;
    } catch (e) { res.ok = false; res.error = e.message; res.code = e.code || null; }
    results.push(res);
  }
  return { results };
}

/**
 * Read-only: per association, bills marked paid (or partially paid) whose paid amount is not backed by payment
 * applications, or whose payments have no posting entry / are not matched to a bank line, for Emma and Kat to
 * investigate ("If an invoice is incorrectly marked paid, Emma and Kat should investigate and correct the accounting").
 */
async function paidWithoutEvidence(supabase, { community_id = null } = {}) {
  const { fetchAllQuery } = require('../db/fetch_all');
  const bills = await fetchAllQuery(() => { let q = supabase.from('ap_invoices').select('id, community_id, vendor_id, vendor_invoice_number, total_cents, amount_paid_cents, status, paid_at, is_ach_autopay').in('status', ['paid', 'partially_paid']); if (community_id) q = q.eq('community_id', community_id); return q; });
  const out = [];
  for (let i = 0; i < bills.length; i += 100) {
    const chunk = bills.slice(i, i + 100);
    const apps = await fetchAllQuery(() => supabase.from('ap_payment_applications').select('id, invoice_id, applied_cents, ap_payments!inner(id, status, posting_journal_entry_id, payment_method, notes)').in('invoice_id', chunk.map((b) => b.id)));
    for (const b of chunk) {
      const live = apps.filter((a) => a.invoice_id === b.id && a.ap_payments && a.ap_payments.status !== 'voided');
      const applied = live.reduce((t, a) => t + Number(a.applied_cents || 0), 0);
      const reasons = [];
      if (!live.length) reasons.push('no payment application');
      else if (applied !== Number(b.amount_paid_cents || 0)) reasons.push(`paid ${usd(b.amount_paid_cents)} but applications total ${usd(applied)}`);
      if (live.some((a) => !a.ap_payments.posting_journal_entry_id)) reasons.push('a payment has no posting entry');
      if (live.length && live.every((a) => a.ap_payments.payment_method === 'ach' && !/bank line [0-9a-f-]{8}/i.test(String(a.ap_payments.notes || '')))) reasons.push('the draft payment names no bank line');
      if (reasons.length) out.push({ community_id: b.community_id, invoice_id: b.id, vendor_invoice_number: b.vendor_invoice_number, status: b.status, total_cents: b.total_cents, amount_paid_cents: b.amount_paid_cents, reasons });
    }
  }
  const by = {};
  for (const r of out) (by[r.community_id] = by[r.community_id] || []).push(r);
  return { bills_checked: bills.length, flagged: out.length, by_community: by };
}

function renderCompletion(authorization, out) {
  const lines = out.results.map((r) => `- bill ${String(r.invoice_id).slice(0, 8)} ${usd(r.amount_cents)}: ${r.ok ? 'recorded as paid by automatic draft' : 'NOT recorded: ' + r.error}`);
  const text = ['Ed,', '', `Emma carried out your authorization ${authorization.id.slice(0, 8)}: ${out.recorded} automatic draft(s) recorded, ${out.failed} not.`, '', ...lines, '', 'Tessa'].join('\n');
  return { subject: `Done: ${authorization.subject}`, text, html: `<pre style="font-family:Consolas,monospace;font-size:12px;white-space:pre-wrap">${esc(text)}</pre>` };
}

module.exports = { ON_HOLD_REFUSAL, ON_HOLD_DUPLICATE, AGENT_ID, SCOPE, clears, isCardLine, CARD_DAYS_BEFORE, clearingLines, buildPackage, draftChecks, draftFacts, words, paidWithoutEvidence, requestSubject, renderRequest, requestAuthorization, executeAuthorized, executeStanding, renderCompletion };
