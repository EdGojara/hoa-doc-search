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
// ============================================================================
const crypto = require('crypto');

const AGENT_ID = 'ai-team:emma';
const SCOPE = 'ap_autodraft_records';
const must = async (q, w) => { const { data, error } = await q; if (error) throw new Error(`${w}: ${error.message}`); return data; };
const usd = (c) => (Number(c) < 0 ? '-' : '') + '$' + (Math.abs(Number(c)) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const esc = (x) => String(x == null ? '' : x).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** PURE: does this bank line clear this bill? exact open amount, a debit, within `days` of the due date. */
function clears(bill, line, { days = 10 } = {}) {
  const owed = Number(bill.total_cents || 0) - Number(bill.amount_paid_cents || 0);
  if (owed <= 0 || Number(line.amount_cents) !== -owed) return false;
  const anchor = bill.due_date || bill.invoice_date;
  if (!anchor) return true;
  const diff = Math.abs(new Date(`${String(line.posting_date).slice(0, 10)}T00:00:00Z`) - new Date(`${String(anchor).slice(0, 10)}T00:00:00Z`)) / 864e5;
  return diff <= days;
}

/** Bank lines on the bill's association that clear it (completed statements only). */
async function clearingLines(supabase, bill, { days = 10 } = {}) {
  const owed = Number(bill.total_cents || 0) - Number(bill.amount_paid_cents || 0);
  if (owed <= 0) return [];
  const { fetchAll } = require('../db/fetch_all');
  const imports = await fetchAll(supabase, 'bank_statement_imports', { select: 'id', filters: { community_id: bill.community_id, status: 'completed' } });
  if (!imports.length) return [];
  const rows = await must(supabase.from('bank_statement_transactions').select('id, posting_date, amount_cents, description, bank_statement_import_id').in('bank_statement_import_id', imports.map((i) => i.id).slice(0, 300)).eq('amount_cents', -owed).limit(20), 'bank lines');
  return rows.filter((l) => clears(bill, l, { days }));
}

async function buildPackage(supabase, items) {
  const checks = []; const problems = [];
  for (const it of items) {
    const bill = await must(supabase.from('ap_invoices').select('*, vendors(name)').eq('id', it.invoice_id).single(), 'bill');
    const line = await must(supabase.from('bank_statement_transactions').select('id, posting_date, amount_cents, description').eq('id', it.bank_transaction_id).single(), 'bank line');
    const pr = [];
    if (bill.is_ach_autopay !== true) pr.push('the bill is not marked as an automatic draft');
    if (!bill.posting_journal_entry_id) pr.push('the bill is not accrued (posted) yet');
    if (['voided', 'paid'].includes(bill.status)) pr.push(`the bill is ${bill.status}`);
    if (!clears(bill, line, { days: 15 })) pr.push('the bank line does not clear this bill (amount or date)');
    if (pr.length) problems.push({ invoice_id: it.invoice_id, problems: pr });
    checks.push({ bill, line });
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
  const { results } = await recordItems(ctx, authorization.items || [], actor);
  const failed = results.filter((r) => !r.ok).length;
  if (!failed && ctx.rpc) await ctx.rpc('owner_authorization_mark_executed', { p_id: authorization.id, p_execution: { recorded: results.length, results, executed_by: AGENT_ID } });
  return { ok: !failed, recorded: results.length - failed, failed, results };
}

// Standing authority (migration 596, lib/authorization/standing): the same recording under the teammate's
// recorded authority, the same fingerprint check and every duplicate check re-run; the actor names the AI
// employee and the authority <id>, never a person.
async function executeStanding(ctx, { items, actor }) {
  if (!/under standing authority [0-9a-f-]{36}/.test(String(actor || '')) || /@/.test(String(actor))) throw Object.assign(new Error('a standing-authority recording names the AI employee and the authority, never a person'), { code: 'approval_required' });
  const { results } = await recordItems(ctx, items, `recorded by ${actor}`);
  const failed = results.filter((r) => !r.ok).length;
  return { ok: !failed, recorded: results.length - failed, failed, results };
}

async function recordItems(ctx, items, recordedBy) {
  const { supabase } = ctx;
  const recordPayment = ctx.recordPayment || require('../accounting/ap_engine').recordPayment;
  const results = [];
  for (const item of items) {
    const res = { invoice_id: item.invoice_id, amount_cents: item.amount_cents };
    try {
      const { data: fp, error } = await supabase.rpc('ap_autodraft_sha256', { p_invoice_id: item.invoice_id, p_bank_transaction_id: item.bank_transaction_id });
      if (error) throw new Error(error.message);
      if (fp !== item.fingerprint) throw new Error('the bill or the bank line changed after the owner authorized it; not recorded');
      const bill = await must(supabase.from('ap_invoices').select('id, community_id, vendor_id, total_cents, amount_paid_cents, status').eq('id', item.invoice_id).single(), 'bill');
      const own = await require('../accounting/ownership').accountingStatusFor(supabase, bill.community_id);
      if (!own.enabled) throw new Error(own.reason || 'financials are not enabled for this association');
      const owed = Number(bill.total_cents) - Number(bill.amount_paid_cents || 0);
      if (owed !== Number(item.amount_cents)) throw new Error('the open amount changed; not recorded');
      const out = await recordPayment({ community_id: bill.community_id, vendor_id: bill.vendor_id, amount_cents: owed, payment_date: item.posting_date, payment_method: 'ach', applications: [{ invoice_id: bill.id, applied_cents: owed }],
        notes: `Automatic draft cleared the bank ${item.posting_date} (bank line ${String(item.bank_transaction_id).slice(0, 8)}); ${recordedBy}` });
      res.ok = true; res.payment_id = out.payment && out.payment.id; res.journal_entry_id = out.payment && out.payment.posting_journal_entry_id;
    } catch (e) { res.ok = false; res.error = e.message; res.code = e.code || null; }
    results.push(res);
  }
  return { results };
}

function renderCompletion(authorization, out) {
  const lines = out.results.map((r) => `- bill ${String(r.invoice_id).slice(0, 8)} ${usd(r.amount_cents)}: ${r.ok ? 'recorded as paid by automatic draft' : 'NOT recorded: ' + r.error}`);
  const text = ['Ed,', '', `Emma carried out your authorization ${authorization.id.slice(0, 8)}: ${out.recorded} automatic draft(s) recorded, ${out.failed} not.`, '', ...lines, '', 'Tessa'].join('\n');
  return { subject: `Done: ${authorization.subject}`, text, html: `<pre style="font-family:Consolas,monospace;font-size:12px;white-space:pre-wrap">${esc(text)}</pre>` };
}

module.exports = { AGENT_ID, SCOPE, clears, clearingLines, buildPackage, requestSubject, renderRequest, requestAuthorization, executeAuthorized, executeStanding, renderCompletion };
