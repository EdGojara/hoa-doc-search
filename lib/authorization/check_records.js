// ============================================================================
// lib/authorization/check_records.js  (Ed 2026-11-28, migration 590)
// ----------------------------------------------------------------------------
// The Owner Authorization Service for recording an ORDINARY scanned check (one
// owner account, no split). Until now the only way to finish one was the staff-only
// Record button in Check Receipts, so a teammate asked to "process this payment"
// could register it and then had no authorized path to completion.
//
// Tessa emails the owner ONE request listing each check: payer, property, check
// number, date, amount, how it applies (Tex. Prop. Code 209.0063: open charges first,
// the rest an unapplied credit on that owner's own account) and the requester's
// treatment ("2027 assessment prepayment: unapplied credit"). The owner replies
// "approved"; Kat records each check through the SAME function the staff Record
// button uses (lib/payments/check_receipts recordReceipt -> post_check_receipt_payment),
// only if the receipt is exactly what the owner saw (check_receipt_record_sha256),
// and recordReceipt re-runs every duplicate check at execution. Attributed to the
// owner's authorization. Recording never deposits or moves money.
// ============================================================================
const crypto = require('crypto');
const CR = require('../payments/check_receipts');

const AGENT_ID = 'ai-team:kat';
const SCOPE = 'check_receipt_records';
const must = async (q, w) => { const { data, error } = await q; if (error) throw new Error(`${w}: ${error.message}`); return data; };
const usd = (c) => (Number(c) < 0 ? '-' : '') + '$' + (Math.abs(Number(c)) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const esc = (x) => String(x == null ? '' : x).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Every receipt verified exactly as the request would show it. */
async function buildPackage(supabase, receiptIds, { treatments = {} } = {}) {
  const checks = []; const problems = [];
  for (const id of receiptIds) {
    const rc = await must(supabase.from('homeowner_check_receipts').select('*, properties(street_address)').eq('id', id).single(), 'receipt');
    const pr = [];
    if (rc.status !== 'matched') pr.push(`status is ${rc.status}, not matched`);
    { const bk = await CR.bankruptcyHold(supabase, rc); if (bk) pr.push(bk); }
    if (!rc.property_id || !rc.tenure_id) pr.push('not matched to one owner account');
    if ((await CR.allocationLines(supabase, id, ['prepared'])).length) pr.push('it has a split allocation; request it as a check allocation');
    let preview = null;
    try { preview = await CR.previewRecording(supabase, id); } catch (e) { pr.push(`cannot preview: ${e.message}`); }
    const dupes = await CR.findDuplicates(supabase, rc);
    if (dupes.some((d) => d.severity === 'blocking')) pr.push(dupes.filter((d) => d.severity === 'blocking').map((d) => d.detail).join(' '));
    if (dupes.some((d) => d.severity === 'possible') && !String(rc.override_note || '').trim()) pr.push('possible duplicate without a recorded reason: ' + dupes.filter((d) => d.severity === 'possible').map((d) => d.detail).join(' '));
    if (pr.length) problems.push({ receipt_id: id, check_number: rc.check_number, problems: pr });
    checks.push({ receipt: rc, preview, address: rc.properties && rc.properties.street_address, treatment: treatments[id] || null });
  }
  return { ok: !problems.length, problems, checks };
}

function requestSubject(code, checks) {
  const total = checks.reduce((t, c) => t + Number(c.receipt.amount_cents), 0);
  return `Owner authorization ${code}: record ${checks.length} check${checks.length === 1 ? '' : 's'} (${usd(total)})`;
}

/** PURE: Tessa's request email. */
function renderRequest({ subject, checks, communityName, expiresAt }) {
  const blocks = checks.map((c, i) => {
    const r = c.receipt; const p = c.preview || {};
    const applied = p.applied_cents != null ? `applied to open charges ${usd(p.applied_cents)}${p.unapplied_cents ? `, unapplied credit ${usd(p.unapplied_cents)} on this owner's account` : ''}` : 'applied in the 209.0063 order';
    return [`${i + 1}. ${c.address || 'owner account'}: check #${r.check_number}, ${usd(r.amount_cents)}, dated ${r.check_date || '(no date read)'}${r.payer_name ? `, from ${r.payer_name}` : ''}`,
      `   How it applies (Tex. Prop. Code 209.0063): ${applied}`, ...(c.treatment ? [`   Treatment requested: ${c.treatment}`] : [])].join('\n');
  });
  const intro = `${checks.length} check${checks.length === 1 ? ' is' : 's are'} registered in ${communityName} Check Receipts, matched to one owner account each, and ready to record. Recording is the step the staff Record button performs.`;
  const how = `Reply "approved" to authorize recording exactly these checks. Kat records each through Check Receipts (Dr Undeposited Funds / Cr Accounts Receivable), re-running every duplicate check first, and reports back. If a check changes before then, it is not recorded. Recording does not deposit or move money: the bank deposit is recorded separately when the bank confirms it. Reply anything else (or nothing) and nothing happens. This request expires ${expiresAt}.`;
  const text = ['Ed,', '', intro, '', how, '', ...blocks, '', 'Tessa'].join('\n');
  const html = `<p>Ed,</p><p>${esc(intro)}</p><p>${esc(how)}</p><pre style="font-family:Consolas,monospace;font-size:12px;white-space:pre-wrap">${esc(blocks.join('\n\n'))}</pre><p>Tessa</p>`;
  return { subject, text, html };
}

async function requestAuthorization({ supabase, rpc, send, receiptIds, ownerEmail, fromMailbox, summary, treatments = {}, requestedBy = 'ai-team:kat', hours = 72, escalation = null }) {
  const pkg = await buildPackage(supabase, receiptIds, { treatments });
  // Standing authority (migration 596): a covered class is executed by the teammate, never requested of the owner,
  // unless standing.authorize escalated it (over a limit, unusual, restricted) and the caller passes that escalation.
  await require('./standing').assertRequestAllowed(supabase, { scope: SCOPE, communityIds: [...new Set(pkg.checks.map((c) => c.receipt.community_id))], escalation });
  if (!pkg.ok) throw Object.assign(new Error('not requested; fix first: ' + pkg.problems.map((p) => `#${p.check_number} ${p.problems.join('; ')}`).join(' | ')), { code: 'verification_failed', problems: pkg.problems });
  const open = await must(supabase.from('owner_authorizations').select('id, subject, items').in('scope', [SCOPE, 'check_receipt_allocations']).in('status', ['requested', 'authorized']).limit(100), 'open requests');
  const dup = open.find((a) => (a.items || []).some((i) => receiptIds.includes(i.receipt_id)));
  if (dup) throw Object.assign(new Error(`an open request already covers these checks: ${dup.subject}`), { code: 'duplicate_request', authorization_id: dup.id });
  const cids = [...new Set(pkg.checks.map((c) => c.receipt.community_id))];
  const comms = await must(supabase.from('communities').select('id, name').in('id', cids), 'communities');
  const code = crypto.randomBytes(4).toString('hex').toUpperCase();
  const subject = requestSubject(code, pkg.checks);
  const r = await rpc('owner_authorization_request_check_records', { p_subject: subject, p_summary: summary, p_receipts: receiptIds, p_owner_email: ownerEmail, p_requested_by: requestedBy, p_hours: hours, p_treatments: treatments });
  const expiresAt = new Date(Date.now() + hours * 3600e3).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  const mail = renderRequest({ subject, checks: pkg.checks, communityName: comms.map((c) => c.name).join(', '), expiresAt });
  const sent = await send({ from: fromMailbox, to: ownerEmail, subject: mail.subject, text: mail.text, html: mail.html });
  if (!sent || !sent.internetMessageId || !sent.conversationId) throw new Error('the request email was not sent with a message identity; nothing can authorize it');
  await rpc('owner_authorization_sent', { p_id: r.id, p_message_id: sent.internetMessageId, p_conversation_id: sent.conversationId });
  const AZ = require('./index');
  await AZ.recordEvents(supabase, (r.items || []).flatMap((i) => ['requested', 'sent'].map((event) => ({ community_id: i.community_id, authority_kind: 'request', authorization_id: r.id,
    action_type: 'check_receipt_record', target_id: i.receipt_id, fingerprint: i.fingerprint, event, channel: 'email', requested_by: requestedBy,
    evidence: event === 'sent' ? { subject, request_message_id: sent.internetMessageId, conversation_id: sent.conversationId } : { summary, check_number: i.check_number, amount_cents: i.amount_cents } }))));
  return { id: r.id, subject, checks: pkg.checks.length, items_sha256: r.items_sha256 };
}

/** Execute an AUTHORIZED request: each check through recordReceipt, only if unchanged. */
async function executeAuthorized(ctx, authorization) {
  const { supabase } = ctx;
  if (authorization.status !== 'authorized' || authorization.scope !== SCOPE || !authorization.authorized_by_email) throw Object.assign(new Error('no authorized check record authorization'), { code: 'approval_required' });
  const actor = require('./owner_chat').ownerAuthLabel(authorization, 'Kat');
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
  const { results } = await recordItems(ctx, items, actor);
  const failed = results.filter((r) => !r.ok).length;
  return { ok: !failed, recorded: results.length - failed, failed, results };
}

async function recordItems(ctx, items, actor) {
  const { supabase } = ctx;
  const record = ctx.recordReceipt || CR.recordReceipt;
  const results = [];
  for (const item of items) {
    const res = { receipt_id: item.receipt_id, check_number: item.check_number, amount_cents: item.amount_cents };
    try {
      const { data: fp, error } = await supabase.rpc('check_receipt_record_sha256', { p_receipt_id: item.receipt_id });
      if (error) throw new Error(error.message);
      if (fp !== item.fingerprint) throw new Error('the check changed after the owner authorized it; not recorded');
      const out = await record(supabase, item.receipt_id, { actor });   // re-runs findDuplicates; refuses a blocking or unexplained duplicate
      res.ok = out.status === 'recorded' || out.status === 'already_recorded';
      Object.assign(res, { status: out.status, journal_reference: out.journal_reference || null, applied_cents: out.applied_cents, unapplied_cents: out.unapplied_cents });
    } catch (e) { res.ok = false; res.error = e.message; }
    results.push(res);
  }
  return { results };
}

function renderCompletion(authorization, out) {
  const lines = out.results.map((r) => `- check #${r.check_number} ${usd(r.amount_cents)}: ${r.ok ? `recorded (${r.journal_reference || r.status}); applied ${usd(r.applied_cents || 0)}${r.unapplied_cents ? `, unapplied credit ${usd(r.unapplied_cents)}` : ''}` : 'NOT recorded: ' + r.error}`);
  const text = ['Ed,', '', `Kat carried out your authorization ${authorization.id.slice(0, 8)}: ${out.recorded} check(s) recorded, ${out.failed} not.`, '', ...lines, '',
    'Recording is not a deposit: each check moves to cash when the bank deposit is recorded. Nothing was refunded.', '', 'Tessa'].join('\n');
  return { subject: `Done: ${authorization.subject}`, text, html: `<pre style="font-family:Consolas,monospace;font-size:12px;white-space:pre-wrap">${esc(text)}</pre>` };
}

module.exports = { AGENT_ID, SCOPE, buildPackage, requestSubject, renderRequest, requestAuthorization, executeAuthorized, executeStanding, renderCompletion };
