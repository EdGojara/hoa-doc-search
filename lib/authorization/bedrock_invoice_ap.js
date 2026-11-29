// ============================================================================
// lib/authorization/bedrock_invoice_ap.js  (2026-11-29, migration 614)
// ----------------------------------------------------------------------------
// The Owner Authorization Service for recording ONE Bedrock invoice (Bedrock's
// own management or activity bill to an association) in that association's
// payables. Until now the only path was the owner's "approved" reply to a Tessa
// billing-package review, which posts the whole package; a single invoice could
// not be approved on its own, so a one-invoice question had no answerable form.
//
// The request names exactly one invoice (owner_authorization_request_bedrock_
// invoice_ap builds the item and its fingerprint in the database, and refuses a
// void, builder or zero invoice, one already in the association's payables, or a
// second open request). The subject carries the code ("Owner authorization CODE:
// ..."), so the owner can authorize it by email reply or in chat
// (scripts/record_owner_chat_authorization.js --request CODE).
//
// Execution posts that one invoice through the SAME postBedrockInvoiceToAP the
// email path uses (cutoff, books of record, fee commencement, duplicate check),
// only if it is exactly what the owner saw (bedrock_invoice_ap_sha256). Nothing
// else in its package is posted. Recording only: the payable lands awaiting
// approval; paying it is the separate tier-3 payment release, never done here.
// Posting an invoice that is already in the payables is a no-op.
// ============================================================================
const crypto = require('crypto');

const SCOPE = 'bedrock_invoice_ap_postings';
const AGENT_ID = 'ai-team:tessa';
const ALREADY = new Set(['already_posted', 'already_posted_race']);
const must = async (q, w) => { const { data, error } = await q; if (error) throw new Error(`${w}: ${error.message}`); return data; };
const usd = (c) => (Number(c) < 0 ? '-' : '') + '$' + (Math.abs(Number(c)) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const esc = (x) => String(x == null ? '' : x).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** PURE: the request subject. The code comes first, so every channel finds the request by it. */
function requestSubject(code, { invoice_number, community_name, amount_cents }) {
  if (!/^[0-9A-F]{8}$/.test(String(code || ''))) throw new Error('the request code is 8 hex characters');
  return `Owner authorization ${code}: record Bedrock invoice ${invoice_number}${community_name ? ` in ${community_name} payables` : ''} (${usd(amount_cents)})`;
}

/** PURE: the request email (used only when the request is sent by email). */
function renderRequest({ subject, item, communityName, expiresAt }) {
  const what = `Bedrock invoice ${item.invoice_number} (${item.invoice_type === 'fixed' ? 'management fees' : 'activity and reimbursables'}, period beginning ${item.service_period_start}), ${usd(item.amount_cents)}, to ${communityName || 'the association'}.`;
  const how = `Reply "approved" to authorize recording exactly this one invoice in the association's payables. Tessa records it through the same path as the billing-package approval; the bill lands awaiting approval and is NOT paid: payment stays a separate approval. No other invoice in its package is recorded. If the invoice changes before then, it is not recorded. Reply anything else (or nothing) and nothing happens. This request expires ${expiresAt}.`;
  const text = ['Ed,', '', what, '', how, '', 'Tessa'].join('\n');
  return { subject, text, html: `<p>Ed,</p><p>${esc(what)}</p><p>${esc(how)}</p><p>Tessa</p>` };
}

/**
 * Create the request for ONE Bedrock invoice. Returns { id, code, subject, item }.
 * send (optional): a Graph-style sender; without it the request is created for the owner to
 * authorize in chat by its code, and no email is sent.
 */
async function requestAuthorization({ supabase, rpc, invoiceId, ownerEmail, requestedBy = AGENT_ID, hours = 72, summary = null, send = null, fromMailbox = null, code = null }) {
  if (!invoiceId) throw Object.assign(new Error('one Bedrock invoice id is required'), { code: 'invalid_input' });
  if (Array.isArray(invoiceId)) throw Object.assign(new Error('a request names exactly one Bedrock invoice'), { code: 'invalid_input' });
  const inv = (await must(supabase.from('invoices').select('id, community_id, invoice_number, invoice_type, status, total, service_period_start').eq('id', invoiceId).limit(1), 'invoice'))[0];
  if (!inv) throw Object.assign(new Error(`Bedrock invoice ${invoiceId} not found`), { code: 'not_found' });
  const comm = (await must(supabase.from('communities').select('id, name').eq('id', inv.community_id).limit(1), 'community'))[0] || {};
  await require('./standing').assertRequestAllowed(supabase, { scope: SCOPE, communityIds: [inv.community_id], persona: 'tessa' });
  const c = code || crypto.randomBytes(4).toString('hex').toUpperCase();
  const amount = Math.round(Number(inv.total || 0) * 100);
  const subject = requestSubject(c, { invoice_number: inv.invoice_number, community_name: comm.name, amount_cents: amount });
  const sum = summary || `Record Bedrock invoice ${inv.invoice_number} (${usd(amount)}) in ${comm.name || 'the association'}'s payables. Recording only; payment is a separate approval.`;
  const r = await rpc('owner_authorization_request_bedrock_invoice_ap', { p_subject: subject, p_summary: sum, p_invoice_id: inv.id, p_owner_email: ownerEmail, p_requested_by: requestedBy, p_hours: hours });
  const item = (r.items || [])[0];
  const AZ = require('./index');
  const ev = (event, channel, evidence) => ({ community_id: inv.community_id, authority_kind: 'request', authorization_id: r.id, action_type: 'bedrock_invoice_ap_posting', target_id: inv.id,
    fingerprint: item && item.fingerprint, event, channel, requested_by: requestedBy, evidence });
  await AZ.recordEvents(supabase, [ev('requested', send ? 'email' : 'system', { summary: sum, invoice_number: inv.invoice_number, amount_cents: amount })]);
  if (send) {
    const expiresAt = new Date(Date.now() + hours * 3600e3).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
    const mail = renderRequest({ subject, item, communityName: comm.name, expiresAt });
    const sent = await send({ from: fromMailbox, to: ownerEmail, subject: mail.subject, text: mail.text, html: mail.html });
    if (!sent || !sent.internetMessageId || !sent.conversationId) throw new Error('the request email was not sent with a message identity; nothing can authorize it');
    await rpc('owner_authorization_sent', { p_id: r.id, p_message_id: sent.internetMessageId, p_conversation_id: sent.conversationId });
    await AZ.recordEvents(supabase, [ev('sent', 'email', { subject, request_message_id: sent.internetMessageId, conversation_id: sent.conversationId })]);
  }
  return { id: r.id, code: c, subject, item };
}

/** PURE: is this postBedrockInvoiceToAP result a success for the authorization? */
function resultOk(out) { return !!(out && (out.posted || (out.skipped && ALREADY.has(out.reason)))); }

/**
 * Execute an AUTHORIZED request: the ONE invoice through postBedrockInvoiceToAP, only if unchanged.
 * ctx.postBedrockInvoiceToAP may be injected (tests); nothing else is called.
 */
async function executeAuthorized(ctx, authorization) {
  const { supabase } = ctx;
  if (!authorization || authorization.status !== 'authorized' || authorization.scope !== SCOPE || !authorization.authorized_by_email) {
    throw Object.assign(new Error('no authorized Bedrock invoice authorization'), { code: 'approval_required' });
  }
  const items = authorization.items || [];
  if (items.length !== 1 || !items[0].invoice_id) throw Object.assign(new Error('a Bedrock invoice authorization names exactly one invoice'), { code: 'approval_required' });
  const item = items[0];
  const post = ctx.postBedrockInvoiceToAP || require('../billing/post_fee_to_ap').postBedrockInvoiceToAP;
  const approvedBy = require('./owner_chat').ownerAuthLabel(authorization, 'Tessa');
  const res = { invoice_id: item.invoice_id, invoice_number: item.invoice_number, amount_cents: item.amount_cents };
  try {
    const { data: fp, error } = await supabase.rpc('bedrock_invoice_ap_sha256', { p_invoice_id: item.invoice_id });
    if (error) throw new Error(error.message);
    if (!fp || fp !== item.fingerprint) throw new Error('the invoice changed after the owner authorized it; not recorded');
    const out = await post(supabase, { invoiceId: item.invoice_id, approvedBy, via: 'owner_authorization' });
    res.ok = resultOk(out);
    Object.assign(res, { posted: !!out.posted, reason: out.reason || null, ap_invoice_id: out.ap_invoice_id || null, coded: out.coded || null });
    if (!res.ok) res.error = `not recorded: ${out.reason || 'unknown'}${out.detail ? ` (${out.detail})` : ''}`;
  } catch (e) { res.ok = false; res.error = e.message; }
  if (res.ok && ctx.rpc) await ctx.rpc('owner_authorization_mark_executed', { p_id: authorization.id, p_execution: { results: [res], executed_by: AGENT_ID } });
  return { ok: res.ok, posted: res.posted ? 1 : 0, failed: res.ok ? 0 : 1, results: [res] };
}

function renderCompletion(authorization, out) {
  const r = out.results[0] || {};
  const line = r.ok ? (r.posted ? `recorded in the association's payables (awaiting approval; not paid)` : 'was already in the association\'s payables; nothing was posted twice') : `NOT recorded: ${r.error}`;
  const text = ['Ed,', '', `Tessa carried out your authorization ${String(authorization.id).slice(0, 8)}: Bedrock invoice ${r.invoice_number} ${usd(r.amount_cents || 0)} ${line}.`, '', 'No payment was made, and no other invoice was recorded.', '', 'Tessa'].join('\n');
  return { subject: `Done: ${authorization.subject}`, text, html: `<pre style="font-family:Consolas,monospace;font-size:12px;white-space:pre-wrap">${esc(text)}</pre>` };
}

module.exports = { SCOPE, AGENT_ID, requestSubject, renderRequest, requestAuthorization, executeAuthorized, renderCompletion, resultOk };
