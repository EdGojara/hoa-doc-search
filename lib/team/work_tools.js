// ============================================================================
// lib/team/work_tools.js  (Ed 2026-11-28: natural-language work requests run the EXISTING workflows)
// ----------------------------------------------------------------------------
// Ed: "Every AI employee needs to understand not only natural-language questions
// but also natural-language work requests within their area of responsibility ...
// translate ordinary staff instructions into their existing operational workflows
// ... Preserve existing accounting controls, authorization requirements and
// duplicate-posting protections."
//
// The WORK tools a teammate's answer engine may call for a work request in their
// lane. Each one is a thin adapter over an existing workflow; none is a new path:
//
//   read_attached_check      Check Receipts' own reader (lib/payments/check_receipts
//                            splitUpload + extractCheck) and owner matching
//                            (loadCandidates + scoreCandidates + decideMatch), on the
//                            PDF attached to the requester's email. Read-only.
//   check_prior_posting      Check Receipts' duplicate finder (findDuplicates: same
//                            image, same MICR check, same number + amount, a same-amount
//                            payment on the owner ledger or entered by hand). Read-only.
//   prepare_check_receipt    Check Receipts intake (intakeCheck): registers the scanned
//                            check, matched or held as an exception. Its own guards
//                            (same image, unique MICR) are authoritative. PREPARES only:
//                            nothing is recorded to the ledger or the GL here.
//   confirm_check_match      Check Receipts' confirm step (reconcileReceipt -> confirmMatch) on an EXISTING
//                            receipt: a reader misread the request and the records correct, the sender's
//                            answer, a stated date. PREPARES only; the duplicate checks re-run.
//   request_owner_authorization  records prepared checks. Standing authority first (Ed 2026-11-28,
//                            migration 596, lib/authorization/standing): Kat records them herself
//                            through the same Check Receipts executor when her authority covers them;
//                            unusual ones go to Amanda's review; only an escalation (over a limit,
//                            restricted) or an inactive policy uses the Owner Authorization Service
//                            (Tessa emails Ed; his approval executes through the existing executor).
//
// Every write tool honors ctx.dryRun (returns what it WOULD do, writes and sends
// nothing), and the tool result names the records it touched so the engine can
// put them on the tracked request (lib/team/work_requests).
// ============================================================================

const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const usd = (c) => (c == null ? null : Math.round(Number(c)) / 100);

// The files of the request: this message's attachments, else those of the EARLIER messages in the same
// conversation (Ed 2026-11-28: a follow-up "it is for <association>" carries no file, the check is on
// the first message; lib/team/thread_context lists them as ctx.threadSources, newest first).
// -> { files, source, error, failure }   failure 'none' (nothing attached anywhere) | 'tool' (a fetch failed:
// OUR problem, never reported to the sender as a document problem).
async function attachedPdfs(ctx) {
  const sources = [ctx.sourceEmail, ...((ctx.threadSources || []).filter((m) => m && m.id !== (ctx.sourceEmail && ctx.sourceEmail.id)))].filter((m) => m && m.has_attachments && m.graph_id).slice(0, 4);
  if (!sources.length) return { files: [], error: 'no message in this conversation has an attachment', failure: 'none' };
  const fetch = (ctx.deps && ctx.deps.attachments) || ((m) => require('../email/graph_attachments').fetchAttachmentBuffers(m.mailbox, m.graph_id));
  const failed = [];
  for (const m of sources) {
    try { const files = await fetch(m); if ((files || []).length) return { files, source: { message_id: m.id || null, earlier: m !== ctx.sourceEmail } }; failed.push(`${m.id || 'message'}: no file returned`); }
    catch (e) { failed.push(`${m.id || 'message'}: ${String(e.message).slice(0, 120)}`); }
  }
  return { files: [], error: `the attachment could not be fetched from the mailbox (${failed.join('; ')})`, failure: 'tool' };
}
// A tool failure, labeled so the engine never passes it to the sender as a problem with their document.
const toolFailure = (detail) => ({ ok: false, error: 'tool_failed', failure: 'tool', detail: short(detail, 240), note: 'This is a trustEd tool failure, not a problem with the document the sender provided. Do not tell the sender it is unreadable or ask them to resend it; it is held for a person.' });

// The request that came with the check, as EVIDENCE for Check Receipts' matching (Ed 2026-11-28: "Document
// extraction is one source of evidence, not the final authority"). The lot the sender named in this message
// and the earlier messages of the conversation; never a match on its own (lib/payments/check_receipts).
function requestContext(ctx, com) {
  const e = ctx.sourceEmail || {};
  const earlier = (ctx.threadSources || []).filter((m) => m && m.id !== e.id).map((m) => `${m.subject || ''}\n${m.body_full || m.body_preview || ''}`);
  const text = [`${e.subject || ''}\n${e.body_full || e.body_preview || ''}`, ...earlier].join('\n').slice(0, 4000);
  return { stated_property_text: text, stated_community: com ? com.name : null, sender: (ctx.asker && (ctx.asker.email || ctx.asker.name)) || e.sender_email || null, source_message_id: e.id || null };
}
const actorFor = (ctx) => `Kat Reed (AI accounting manager), from ${ctx.asker && (ctx.asker.email || ctx.asker.name) || 'a staff request'} email${ctx.sourceEmail && ctx.sourceEmail.id ? ` ${ctx.sourceEmail.id}` : ''}`;
/** What a reconciled / existing receipt looks like to the engine. */
const receiptView = (rc, extra = {}) => ({ ok: true, receipt_id: rc.id, status: rc.status, exception_reason: rc.exception_reason || null, amount: usd(rc.amount_cents), check_number: rc.check_number, check_date: rc.check_date || null,
  check_date_source: (rc.extracted && rc.extracted.check_date_source) || null, property_id: rc.property_id || null, evidence: (rc.match_evidence || []).map((x) => x.detail).slice(0, 8), records: { receipt_ids: [rc.id] }, ...extra });

async function communityFor(ctx, community) {
  const r = await require('../lookups').resolveCommunity(ctx.principal, community || (ctx.sourceEmail && ctx.sourceEmail.community_id));
  return r.community || null;
}

const TOOLS = {
  read_attached_check: {
    def: { name: 'read_attached_check', description: 'Read the check scanned and attached to the requester\'s email with Check Receipts\' own reader, and match it to the owner account (address, account number, payer). Returns amount, check number, check date, payer, memo and the matched property, or why it could not match. Read-only.', input_schema: { type: 'object', properties: { community: { type: 'string' } }, required: ['community'] } },
    write: false,
    async run(ctx, input) {
      const com = await communityFor(ctx, input.community);
      if (!com) return { ok: false, error: 'community_not_found_or_outside_access' };
      const { files, error, failure, source } = await attachedPdfs(ctx);
      if (!files.length) return failure === 'tool' ? toolFailure(error) : { ok: false, error: 'no_attachment', failure: 'none', detail: error };
      const CR = require('../payments/check_receipts');
      let pages;
      try { pages = await CR.splitUpload({ buffer: files[0].buffer, mimetype: 'application/pdf', originalname: files[0].filename }); } catch (e) { return toolFailure(`the file could not be split into pages: ${e.message}`); }
      const front = pages[0];
      const x = await (ctx.deps && ctx.deps.extractCheck ? ctx.deps.extractCheck : CR.extractCheck)({ front: { name: front.originalname, buffer: front.buffer, mediaType: 'application/pdf', kind: 'pdf' } });
      const { namesAreEquivalent, normalizeAddress } = require('../entity_resolution');
      const context = requestContext(ctx, com);
      const scored = CR.scoreCandidates(x, await CR.loadCandidates(ctx.supabase, com.id, x, { context }), { namesAreEquivalent, normalizeAddress }, { context });
      const m = CR.decideMatch(scored);
      const top = scored.find((c) => c.property_id === m.property_id) || scored[0] || null;
      return { ok: true, community: com.name, pages: pages.length,
        check: { amount: usd(x.amount_cents), check_number: x.check_number || null, check_date: x.check_date || null, check_date_source: x.check_date_source || null, instrument: x.instrument_type || null, payer: x.payer_name || null, memo: x.memo || null, account_last4: x.account_last4 || null, issues: (x.issues || []).filter((i) => i !== 'no_date') },
        match: m.status === 'matched' ? { status: 'matched', property_id: m.property_id, address: top && top.street_address, owners: top && top.owner_names, confidence: m.confidence, evidence: (m.evidence || []).map((e) => e.detail), reconciled: m.reconciliation ? m.reconciliation.note : undefined }
          : m.conflict ? { status: 'conflict', reason: m.reason, ask: m.question, stated: m.conflict.stated, document: m.conflict.document }
            : { status: 'not_matched', reason: m.reason, candidates: scored.slice(0, 3).map((c) => ({ property_id: c.property_id, address: c.street_address, confidence: c.confidence })) },
        from_earlier_message: !!(source && source.earlier) || undefined,
        note: `Pages after the first may be a letter or the back of the check; the first page is read as the check front. Only check.issues (e.g. no_amount, not_a_check) are problems with the document itself. The reading is one source of evidence: the sender's email and the records were weighed with it.${x.check_date ? '' : ' No date could be read: it is recorded as of the received date (the posting date in any case); never ask the sender for it.'}` };
    },
  },
  check_prior_posting: {
    def: { name: 'check_prior_posting', description: 'Before preparing a payment: has this check or a same-amount payment already been recorded for this owner account? Uses Check Receipts\' duplicate protections (same check, same number and amount, same-amount payment on the owner ledger or entered by hand in the last two weeks). Read-only.', input_schema: { type: 'object', properties: { community: { type: 'string' }, property_id: { type: 'string' }, amount: { type: 'number' }, check_number: { type: 'string' }, check_date: { type: 'string' } }, required: ['community', 'property_id', 'amount'] } },
    write: false,
    async run(ctx, input) {
      const com = await communityFor(ctx, input.community);
      if (!com) return { ok: false, error: 'community_not_found_or_outside_access' };
      const CR = require('../payments/check_receipts');
      const findings = await CR.findDuplicates(ctx.supabase, { id: null, community_id: com.id, property_id: input.property_id, amount_cents: Math.round(Number(input.amount) * 100), check_number: input.check_number || null, received_date: input.check_date || null });
      return { ok: true, community: com.name, blocking: findings.filter((f) => f.severity === 'blocking').map((f) => f.detail), possible: findings.filter((f) => f.severity === 'possible').map((f) => f.detail), clear: !findings.length };
    },
  },
  prepare_check_receipt: {
    def: { name: 'prepare_check_receipt', description: 'Register the attached scanned check in Check Receipts (intake: stored, read, matched to the owner account, duplicate-checked). This PREPARES the receipt; it records nothing to the owner ledger or the GL. Call only after check_prior_posting shows nothing blocking. The sender\'s email is weighed as evidence with the reading (a one-character misread corrected by the account number and the email is matched). If the check is already in Check Receipts, this returns THAT receipt (already_scanned) reconciled with the request: carry on from it, never stop on it.', input_schema: { type: 'object', properties: { community: { type: 'string' }, check_date: { type: 'string', description: 'YYYY-MM-DD, only when the sender stated the date' }, treatment: { type: 'string', description: 'how it should apply, e.g. "2027 assessment prepayment: applied to open charges first, the rest stays as the owner\'s prepaid credit"' } }, required: ['community', 'treatment'] } },
    write: true,
    async run(ctx, input) {
      const com = await communityFor(ctx, input.community);
      if (!com) return { ok: false, error: 'community_not_found_or_outside_access' };
      if (ctx.dryRun) return { ok: true, dry_run: true, would: `register the attached check in Check Receipts for ${com.name} (intake reads, matches and duplicate-checks it); treatment: ${short(input.treatment, 300)}`, receipt_id: null };
      const { files, error, failure } = await attachedPdfs(ctx);
      if (!files.length) return failure === 'tool' ? toolFailure(error) : { ok: false, error: 'no_attachment', failure: 'none', detail: error };
      const CR = require('../payments/check_receipts');
      let pages;
      try { pages = await CR.splitUpload({ buffer: files[0].buffer, mimetype: 'application/pdf', originalname: files[0].filename }); } catch (e) { return toolFailure(`the file could not be split into pages: ${e.message}`); }
      const actor = actorFor(ctx);
      const context = requestContext(ctx, com);
      // scan_batch_id is NOT NULL on homeowner_check_receipts: a batch of one, exactly as the Check Receipts
      // scan API mints it (api/check_receipts.js POST /scan). Without it every AI intake failed (Ed 2026-11-28).
      let out;
      const extra = { ...(ctx.deps && ctx.deps.extractCheck ? { extract: ctx.deps.extractCheck } : {}), ...(ctx.deps && ctx.deps.financialsGate ? { gate: ctx.deps.financialsGate } : {}) };
      // Any throw here (the reader's malformed answer included) is OUR failure: held, never "your scan is unreadable".
      try { out = await CR.intakeCheck(ctx.supabase, { communityId: com.id, front: pages[0], scanBatchId: require('crypto').randomUUID(), actor, context, ...extra }); }
      catch (e) { return toolFailure(`Check Receipts intake failed: ${e.message}`); }
      if (out.duplicate) {
        // "This image was already scanned" is the receipt, not a dead end (Ed 2026-11-28): resolve to it and
        // continue, reconciling it with this request and anything the sender has stated since.
        if (!out.receipt_id) return { ok: false, error: 'already_in_trusted', detail: out.detail, receipt_id: null };
        let rec;
        try { rec = await CR.reconcileReceipt(ctx.supabase, out.receipt_id, { context, corrections: { check_date: input.check_date || null }, actor }); }
        catch (e) { return toolFailure(`Check Receipts reconcile failed for the existing receipt ${out.receipt_id}: ${e.message}`); }
        return receiptView(rec.receipt, { already_scanned: true, reconcile: rec.status, ask: rec.question || undefined, reason: rec.reason || undefined, treatment: short(input.treatment, 300),
          note: 'This check was already in Check Receipts: this is that receipt (no second receipt). Carry on from its status.' });
      }
      const rc = out.receipt;
      return receiptView(rc, { treatment: short(input.treatment, 300), ask: out.question || undefined, reconciled: rc.extracted && rc.extracted.reconciliation ? rc.extracted.reconciliation.note : undefined });
    },
  },
  confirm_check_match: {
    def: { name: 'confirm_check_match', description: 'Confirm an EXISTING Check Receipts receipt (by receipt_id) to its owner account, through Check Receipts\' own confirm step (duplicate checks re-run; nothing is recorded to the ledger or GL). Use it when the reading conflicted with the sender\'s email and the records support the sender (a one-character misread of the address or account number), when the sender has answered your question, or to apply a date the sender stated. Without property_id it reconciles the receipt\'s raw reading with the request and the records; with property_id it selects that lot and needs the basis (what in the email, the sender\'s answer or the records identifies it). Returns the receipt status, or the one specific question when the evidence truly conflicts.', input_schema: { type: 'object', properties: { receipt_id: { type: 'string' }, property_id: { type: 'string' }, check_date: { type: 'string', description: 'YYYY-MM-DD as the sender stated it, or omit' }, basis: { type: 'string', description: 'the evidence: e.g. "the sender\'s email names 100 Example Creek Ln; the account number on the check is one digit from that lot\'s account"' } }, required: ['receipt_id'] } },
    write: true,
    async run(ctx, input) {
      const id = String(input.receipt_id || '').trim();
      if (!/^[0-9a-f-]{36}$/i.test(id)) return { ok: false, error: 'receipt_id_required' };
      const { data: rc, error } = await ctx.supabase.from('homeowner_check_receipts').select('id, community_id, status, property_id').eq('id', id).maybeSingle();
      if (error) throw new Error(`homeowner_check_receipts: ${error.message}`);
      if (!rc) return { ok: false, error: 'receipt_not_found' };
      require('../lookups/principal').assertCommunity(ctx.principal, rc.community_id);
      const date = /^\d{4}-\d{2}-\d{2}$/.test(String(input.check_date || '')) ? input.check_date : null;
      if (ctx.dryRun) return { ok: true, dry_run: true, would: `confirm receipt ${id.slice(0, 8)} ${input.property_id ? `to property ${String(input.property_id).slice(0, 8)}` : 'by reconciling it with the request and the records'}${date ? `, check date ${date}` : ''}`, records: { receipt_ids: [id] } };
      const CR = require('../payments/check_receipts');
      const actor = actorFor(ctx);
      const context = requestContext(ctx, null);
      const rec = await CR.reconcileReceipt(ctx.supabase, id, { context, corrections: { check_date: date }, actor });
      if (!input.property_id || rec.status === 'matched' || !['conflict', 'unresolved'].includes(rec.status)) {
        if (input.property_id && rec.status === 'matched' && rec.receipt.property_id !== input.property_id) return { ok: false, error: 'evidence_points_elsewhere', detail: `The evidence matches this receipt to ${rec.receipt.property_id}, not ${input.property_id}; nothing was changed. Say why, or ask the sender.`, records: { receipt_ids: [id] } };
        return receiptView(rec.receipt, { reconcile: rec.status, ask: rec.question || undefined, reason: rec.reason || undefined, reconciled: rec.reconciliation ? rec.reconciliation.note : undefined });
      }
      // An explicit selection: a staff selection through confirmMatch, with its basis on the receipt. When the
      // document points to ANOTHER lot, the selection needs the sender's answer to that specific question.
      const basis = short(input.basis || '', 600);
      if (basis.length < 15) return { ok: false, error: 'basis_required', detail: 'Selecting the lot needs the basis: what in the email, the sender\'s answer or the records identifies it.', ask: rec.question || undefined };
      if (rec.status === 'conflict' && rec.conflict && rec.conflict.document && rec.conflict.document.property_id !== input.property_id && !/(?:confirm|answer|repl|said|says|correct|wrote)/i.test(basis)) {
        return { ok: false, error: 'conflict_unresolved', detail: rec.reason, ask: rec.question, records: { receipt_ids: [id] } };
      }
      try {
        const upd = await CR.confirmMatch(ctx.supabase, id, { property_id: input.property_id, fields: date ? { check_date: date } : {}, note: `${basis} (${actor})`, actor });
        return receiptView(upd, { reconcile: 'selected' });
      } catch (e) { return { ok: false, error: e.code || 'not_confirmed', detail: e.message, records: { receipt_ids: [id] } }; }
    },
  },
  request_owner_authorization: {
    def: { name: 'request_owner_authorization', description: 'Send the prepared check receipt(s) to Ed for authorization through the Owner Authorization Service (Tessa emails him the exact recording: check, payer, property, amount and your treatment). An ordinary check (one owner account) goes as a check recording, a split check as a check allocation. His approval records them through the existing executor with every duplicate check re-run; you never record them yourself. Returns the authorization id, the problems to fix first, or `blocked` naming the staff step when no authorization path exists.', input_schema: { type: 'object', properties: { receipt_ids: { type: 'array', items: { type: 'string' } }, summary: { type: 'string' }, treatment: { type: 'string', description: 'how it applies, e.g. "2027 assessment prepayment: unapplied credit on the owner account"' } }, required: ['receipt_ids', 'summary'] } },
    write: true,
    async run(ctx, input) {
      const ids = (input.receipt_ids || []).filter((x) => /^[0-9a-f-]{36}$/i.test(String(x)));
      if (ctx.dryRun) return { ok: true, dry_run: true, would: `ask Ed (Tessa's authorization email) to authorize recording ${ids.length || 'the prepared'} receipt(s): ${short(input.summary, 300)}`, authorization_id: null };
      if (!ids.length) return { ok: false, error: 'receipt_ids_required' };
      const CR = require('../payments/check_receipts');
      const split = []; const single = [];
      for (const id of ids) ((await CR.allocationLines(ctx.supabase, id, ['prepared'])).length >= 2 ? split : single).push(id);
      if (split.length && single.length) return { ok: false, error: 'mixed_request', detail: 'request split checks and ordinary checks separately' };
      const CA = split.length ? require('../authorization/check_allocations') : require('../authorization/check_records');
      // Standing authority first: routine recording is Kat's, not Ed's.
      let escalation = null;
      try {
        const SA = require('../authorization/standing');
        const sa = await SA.authorize({ supabase: ctx.supabase, persona: 'kat', action_class: split.length ? 'check_allocation' : 'check_receipt_record', items: ids,
          evidence: { explanation: short(`${input.summary}${input.treatment ? `; treatment: ${input.treatment}` : ''}`, 600), source: ctx.sourceEmail && ctx.sourceEmail.id ? `email:${ctx.sourceEmail.id}` : 'staff request', email_id: ctx.sourceEmail && ctx.sourceEmail.id || null } });
        if (sa.decision === 'execute') return { ok: true, executed: true, standing_authority: true, recorded: sa.results.map((r) => ({ receipt_id: r.target_id, ok: r.ok, detail: r.detail })), note: 'Recorded by Kat under her standing authority (no owner approval needed). Report the work as completed once the records show it.', records: { receipt_ids: ids, treatment: input.treatment ? short(input.treatment, 300) : undefined } };
        if (sa.decision === 'review') return { ok: true, review: true, review_id: sa.review && sa.review.objective_id, reasons: sa.results.flatMap((r) => r.reasons.map((x) => x.text)), note: 'Unusual or unsupported: routed to Amanda\'s independent review; nothing is recorded until she clears it. Not completed.', records: { receipt_ids: ids } };
        if (sa.decision === 'refuse' || sa.decision === 'failed' || sa.decision === 'mixed') return { ok: false, error: 'not_recorded', detail: sa.results.flatMap((r) => (r.reasons || []).map((x) => x.text).concat(r.detail ? [r.detail] : [])).join('; '), records: { receipt_ids: ids } };
        if (sa.decision === 'escalate') escalation = sa.escalation;
      } catch (e) { console.warn('[work_tools] standing authority check failed; using the request path', e.message); }
      const g = require('../email/graph_send');
      const OA = require('../onboarding/owner_authorization');
      const rpc = async (name, a) => { const { data, error } = await ctx.supabase.rpc(name, a); if (error) throw new Error(`${name}: ${error.message}`); return data; };
      try {
        const treatments = input.treatment ? Object.fromEntries(ids.map((id) => [id, short(input.treatment, 300)])) : {};
        const r = await CA.requestAuthorization({ supabase: ctx.supabase, rpc, receiptIds: ids, ownerEmail: g.ED_MAILBOX, fromMailbox: g.TESSA_MAILBOX, summary: short(`${escalation ? `Escalated from standing authority (${escalation.reasons.map((x) => x.text).join('; ')}). ` : ''}${input.summary}`, 600), treatments, requestedBy: 'ai-team:kat', send: (m) => OA.graphSendTracked(g, m), escalation });
        return { ok: true, authorization_id: r.id, subject: r.subject, records: { authorization_id: r.id, receipt_ids: ids, treatment: input.treatment ? short(input.treatment, 300) : undefined } };
      } catch (e) {
        // No authorization path (migration 590 not applied): the last step is staff-only. Blocked, named exactly.
        if (/owner_authorization_request_check_records|check_receipt_record_sha256|function .* does not exist|PGRST202/i.test(String(e.message))) return { ok: false, error: 'no_authorization_path', blocked: { what: 'recording the check to the owner ledger', why: 'recording an ordinary check is the staff Record step in Check Receipts, and the owner-authorization path for it (migration 590) is not applied yet', needs: 'a signed-in Bedrock staff member to press Record on this receipt in Check Receipts (or Ed to apply migration 590, after which I request his authorization)' }, records: { receipt_ids: ids } };
        return { ok: false, error: e.code || 'not_requested', detail: e.message, problems: e.problems || undefined, existing_authorization_id: e.authorization_id || undefined };
      }
    },
  },
};

// ---- Payables (Emma) ----------------------------------------------------------------
// The existing AP records and controls: ap_invoices (AP intake creates them), the autopay flag that
// keeps a bill out of check runs (lib/accounting/check_run excludes is_ach_autopay; the same rule as
// POST /api/ap/invoices/:id/payment-method), and the bank-rec match that records the draft against the
// open bill when it clears (lib/accounting/record_vendor_payment matchOpenPayables -> ap_engine.recordPayment,
// which refuses a second payment on an autopay bill).
Object.assign(TOOLS, {
  find_ap_invoice: {
    def: { name: 'find_ap_invoice', description: 'Find the bill in Payables (AP intake records every emailed bill): by association, vendor name, invoice or account number, and amount. Returns each matching invoice with status, amount, paid so far, due date, whether it is set as an automatic (ACH) draft, and any other bill for the same vendor and amount (a possible duplicate). Read-only.', input_schema: { type: 'object', properties: { community: { type: 'string' }, vendor: { type: 'string' }, invoice_number: { type: 'string' }, amount: { type: 'number' } }, required: ['community'] } },
    write: false,
    async run(ctx, input) {
      const com = await communityFor(ctx, input.community);
      if (!com) return { ok: false, error: 'community_not_found_or_outside_access' };
      let q = ctx.supabase.from('ap_invoices').select('id, vendor_invoice_number, account_number, invoice_date, due_date, total_cents, amount_paid_cents, status, is_ach_autopay, posting_journal_entry_id, created_at, vendors!inner(id, name, auto_pay_ach)').eq('community_id', com.id).neq('status', 'voided');
      if (input.vendor) q = q.ilike('vendors.name', `%${String(input.vendor).replace(/[^A-Za-z0-9 ]/g, ' ').trim().split(/\s+/)[0]}%`);
      if (input.amount != null) q = q.eq('total_cents', Math.round(Number(input.amount) * 100));
      const { data, error } = await q.order('invoice_date', { ascending: false }).limit(25);
      if (error) throw new Error(`ap_invoices: ${error.message}`);
      const norm = (s) => String(s || '').replace(/[^A-Za-z0-9]/g, '').replace(/^0+/, '').toLowerCase();
      const want = input.invoice_number ? norm(input.invoice_number) : null;
      const rows = (data || []).map((i) => ({ invoice_id: i.id, vendor: i.vendors && i.vendors.name, invoice_number: i.vendor_invoice_number, account_last4: i.account_number ? String(i.account_number).replace(/\D/g, '').slice(-4) : null, invoice_date: i.invoice_date, due_date: i.due_date, amount: usd(i.total_cents), paid: usd(i.amount_paid_cents || 0), status: i.status, automatic_draft: i.is_ach_autopay === true, vendor_default_autopay: !!(i.vendors && i.vendors.auto_pay_ach), posted_to_gl: !!i.posting_journal_entry_id, exact_number_match: want ? norm(i.vendor_invoice_number) === want : undefined }));
      const exact = want ? rows.filter((r) => r.exact_number_match) : rows;
      const sameAmount = rows.filter((r) => !exact.includes(r) && exact.some((e) => e.amount === r.amount && e.vendor === r.vendor));
      return { ok: true, community: com.name, invoices: exact.slice(0, 10), possible_duplicates: sameAmount.slice(0, 5), records: exact.length === 1 ? { ap_invoice_ids: [exact[0].invoice_id] } : undefined, note: rows.length ? undefined : 'No bill in Payables matches; AP intake may not have recorded it yet.' };
    },
  },
  set_invoice_autopay: {
    def: { name: 'set_invoice_autopay', description: 'Mark a Payables bill as an automatic (ACH) draft so it is kept OUT of check runs and is recorded as paid only when the draft clears the bank (never a second payment). Optionally make it the vendor default for future bills. Refused for a bill already paid or closed.', input_schema: { type: 'object', properties: { invoice_id: { type: 'string' }, apply_to_vendor: { type: 'boolean' } }, required: ['invoice_id'] } },
    write: true,
    async run(ctx, input) {
      if (!/^[0-9a-f-]{36}$/i.test(String(input.invoice_id || ''))) return { ok: false, error: 'invoice_id_required' };
      const { data: inv, error } = await ctx.supabase.from('ap_invoices').select('id, vendor_id, status, amount_paid_cents, is_ach_autopay, community_id').eq('id', input.invoice_id).maybeSingle();
      if (error) throw new Error(`ap_invoices: ${error.message}`);
      if (!inv) return { ok: false, error: 'not_found' };
      require('../lookups/principal').assertCommunity(ctx.principal, inv.community_id);
      if ((inv.amount_paid_cents || 0) > 0 || ['paid', 'void', 'voided', 'cancelled'].includes(inv.status)) return { ok: false, error: 'already_settled', detail: 'This bill is already paid or closed; its payment method is locked.' };
      if (inv.is_ach_autopay === true && !input.apply_to_vendor) return { ok: true, already: true, invoice_id: inv.id, automatic_draft: true, records: { ap_invoice_ids: [inv.id] } };
      if (ctx.dryRun) return { ok: true, dry_run: true, would: `set bill ${inv.id.slice(0, 8)} to automatic draft (out of check runs)${input.apply_to_vendor ? ' and make it the vendor default' : ''}`, records: { ap_invoice_ids: [inv.id] } };
      const up = await ctx.supabase.from('ap_invoices').update({ is_ach_autopay: true, updated_at: new Date().toISOString() }).eq('id', inv.id).select('id, is_ach_autopay').maybeSingle();
      if (up.error) throw new Error(`ap_invoices update: ${up.error.message}`);
      let vendor_updated = false;
      if (input.apply_to_vendor && inv.vendor_id) { const v = await ctx.supabase.from('vendors').update({ auto_pay_ach: true }).eq('id', inv.vendor_id); vendor_updated = !v.error; }
      return { ok: true, invoice_id: inv.id, automatic_draft: true, vendor_updated, records: { ap_invoice_ids: [inv.id] } };
    },
  },
});

// ---- Homeowner records (Amanda, Reese, Claire) and closings (Reese) -------------------------
// Ed 2026-11-29: "Routine homeowner record maintenance supported by verified documentation should not
// require human intervention." Both record tools run the standing-authority channel (lib/authorization/standing)
// for the class homeowner_record_update: execute through the migration 619 record functions, Amanda's
// independent review for a staff-entered address or a conflicting value, Amanda's queue for Ed when the
// owner is at legal. Opt-outs are always honoured; an opt-in needs the homeowner's own message.
const RECORD_PERSONAS = ['amanda', 'reese', 'claire'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function recordEvidence(ctx, input) {
  const ev = { basis: short(input.basis || input.reason || '', 600) };
  if (UUID_RE.test(String(input.document_id || ''))) ev.document_id = input.document_id;
  if (UUID_RE.test(String(input.email_message_id || ''))) ev.email_message_id = input.email_message_id;
  else if (!input.document_id && !input.document_path && ctx.sourceEmail && UUID_RE.test(String(ctx.sourceEmail.id || ''))) ev.email_message_id = ctx.sourceEmail.id;
  if (String(input.document_path || '').trim()) ev.document_path = short(input.document_path, 300);
  if (/^\d{4}-\d{2}-\d{2}/.test(String(input.dated_at || ''))) ev.dated_at = String(input.dated_at).slice(0, 25);
  return ev;
}
const evidenceSource = (ev) => (ev.document_id ? `document:${ev.document_id}` : ev.email_message_id ? `email:${ev.email_message_id}` : ev.document_path ? `document:${ev.document_path}` : '');
async function contactCommunity(ctx, contactId) {
  const { data, error } = await ctx.supabase.from('property_ownerships').select('properties!inner(community_id)').eq('contact_id', contactId).is('end_date', null).limit(1);
  if (error) throw new Error(`property_ownerships: ${error.message}`);
  return data && data[0] && data[0].properties ? data[0].properties.community_id : null;
}
async function runRecordUpdate(ctx, item) {
  const persona = ctx.persona;
  if (!RECORD_PERSONAS.includes(persona)) return { ok: false, error: 'not_in_lane', detail: `${persona || 'this teammate'} does not maintain homeowner records (Amanda, Reese and Claire do).` };
  if (!UUID_RE.test(String(item.contact_id || ''))) return { ok: false, error: 'contact_id_required' };
  const cid = await contactCommunity(ctx, item.contact_id);
  if (ctx.principal && cid) require('../lookups/principal').assertCommunity(ctx.principal, cid);
  const SA = (ctx.deps && ctx.deps.standing) || require('../authorization/standing');
  const sa = await SA.authorize({ supabase: ctx.supabase, persona, action_class: 'homeowner_record_update', community_id: cid, items: [item],
    evidence: { explanation: item.evidence.basis, source: evidenceSource(item.evidence) }, dryRun: !!ctx.dryRun, ctx: (ctx.deps && ctx.deps.standingCtx) || {} });
  const r = sa.results[0] || {};
  const reasons = (sa.reasons || r.reasons || []).map((x) => x.text);
  const records = { contact_ids: [item.contact_id] };
  if (sa.decision === 'not_active' || sa.decision === 'not_adapted') return { ok: false, error: 'no_standing_authority', blocked: { what: 'a homeowner record update by the AI team', why: reasons.join('; ') || 'standing authority for homeowner records is not active', needs: 'Ed approves the homeowner_record_update policy request (migrations 617 and 619 applied first); until then a staff member makes the change in Homeowner 360' }, records };
  if (ctx.dryRun) return { ok: true, dry_run: true, would: `${r.decision || sa.decision}: ${item.kind === 'mailing_address' ? 'set the mailing address' : `contact change ${item.change.op}`}${reasons.length ? ` (${reasons.join('; ')})` : ''}`, records };
  if (sa.decision === 'execute') return { ok: true, executed: true, standing_authority: true, status: r.result && r.result.status, change_id: r.result && r.result.change_id, note: 'Recorded under standing authority with its source and an audit event.', records };
  if (sa.decision === 'review') return { ok: true, review: true, review_id: sa.review && sa.review.objective_id, reasons, note: "Routed to Amanda's independent review; nothing changed yet. Not completed.", records };
  if (sa.decision === 'escalate') {
    let esc = null;
    if (!(sa.escalation && sa.escalation.reasons || []).some((x) => x.code === 'no_standing_authority')) {
      try { esc = await SA.escalate({ supabase: ctx.supabase, action_class: 'homeowner_record_update', escalation: sa.escalation }); } catch (e) { console.warn('[work_tools] homeowner record escalation not queued', e.message); }
    } else return { ok: false, error: 'no_standing_authority', blocked: { what: 'a homeowner record update by the AI team', why: reasons.join('; '), needs: `Ed approves the homeowner_record_update policy request for ${persona}; until then a staff member makes the change in Homeowner 360` }, records };
    return { ok: true, escalated: true, queue_id: esc && esc.id, reasons, note: "Held for Ed in Amanda's queue; nothing changed. Not completed.", records };
  }
  return { ok: false, error: r.decision === 'failed' ? 'not_recorded' : 'refused', detail: [...reasons, r.detail].filter(Boolean).join('; '), records };
}

Object.assign(TOOLS, {
  update_mailing_address: {
    def: { name: 'update_mailing_address', description: "Change a homeowner's MAILING address (where statements and letters go; never the lot address) from a verified source: a document on file (document_id), the homeowner's email (email_message_id, defaults to the message you are answering) or a document path, with the basis. Runs under your standing authority: recorded with its source and an audit event; letters already generated for them are flagged. An address an employee entered goes to Amanda's independent review instead; an owner at legal is held for Ed.", input_schema: { type: 'object', properties: { contact_id: { type: 'string' }, street: { type: 'string' }, unit: { type: 'string' }, city: { type: 'string' }, state: { type: 'string' }, zip: { type: 'string' }, country: { type: 'string' }, reason: { type: 'string' }, basis: { type: 'string', description: "what in the source shows this address, e.g. \"the homeowner's email of 11/20 gives the new address\"" }, document_id: { type: 'string' }, email_message_id: { type: 'string' }, document_path: { type: 'string' }, dated_at: { type: 'string', description: 'the date of the source, YYYY-MM-DD' } }, required: ['contact_id', 'street', 'city', 'reason', 'basis'] } },
    write: true,
    async run(ctx, input) {
      return runRecordUpdate(ctx, { kind: 'mailing_address', contact_id: input.contact_id, reason: short(input.reason, 500),
        address: { street: input.street, unit: input.unit || null, city: input.city, state: input.state || null, zip: input.zip || null, country: input.country || null }, evidence: recordEvidence(ctx, input) });
    },
  },
  update_contact_method: {
    def: { name: 'update_contact_method', description: "Add a homeowner's email or phone (optionally as primary), or record an opt-out (sms or email) or an SMS opt-in, from a verified source. An opt-out is always honoured. An opt-in needs the homeowner's own message (an email from an address on file). Replacing a different primary email or phone needs the homeowner's own message, otherwise it goes to Amanda's independent review. Nothing on file is deleted.", input_schema: { type: 'object', properties: { contact_id: { type: 'string' }, op: { type: 'string', enum: ['add_email', 'add_phone', 'opt_out', 'opt_in'] }, value: { type: 'string' }, channel: { type: 'string', enum: ['sms', 'email'] }, make_primary: { type: 'boolean' }, label: { type: 'string' }, reason: { type: 'string' }, basis: { type: 'string' }, document_id: { type: 'string' }, email_message_id: { type: 'string' }, document_path: { type: 'string' } }, required: ['contact_id', 'op', 'reason', 'basis'] } },
    write: true,
    async run(ctx, input) {
      const change = { op: input.op, ...(input.value ? { value: String(input.value).trim() } : {}), ...(input.channel ? { channel: input.channel } : {}), ...(input.make_primary ? { make_primary: true } : {}), ...(input.label ? { label: short(input.label, 80) } : {}) };
      return runRecordUpdate(ctx, { kind: 'contact_method', contact_id: input.contact_id, reason: short(input.reason, 500), change, evidence: recordEvidence(ctx, input) });
    },
  },
  record_closing_package: {
    def: { name: 'record_closing_package', description: "Reese: record the association's pending ownership transfers (completed closings with their settlement documents on file) under your standing ownership_transfer authority, through the closing package (the Ownership Review path; Kat posts the capitalization and closing fees under her closing-package authority). Then the follow-on: the seller's portal access to the lot ends, the buyer's portal access is set up as invite-pending (nothing is sent), and every exception goes to your queue. A duplicate closing document never makes a second transfer or charge.", input_schema: { type: 'object', properties: { community: { type: 'string' } }, required: ['community'] } },
    write: true,
    async run(ctx, input) {
      if (ctx.persona !== 'reese') return { ok: false, error: 'not_in_lane', detail: "Recording closings is Reese's standing authority." };
      const com = await communityFor(ctx, input.community);
      if (!com) return { ok: false, error: 'community_not_found_or_outside_access' };
      const SA = (ctx.deps && ctx.deps.standing) || require('../authorization/standing');
      const sa = await SA.authorize({ supabase: ctx.supabase, persona: 'reese', action_class: 'ownership_transfer', community_id: com.id, items: [{ community_id: com.id }],
        evidence: { explanation: `Ownership transfers of ${com.name} at their recorded settlement dates, from the closing documents on file`, source: `closing_package:${com.id}` }, dryRun: !!ctx.dryRun, ctx: (ctx.deps && ctx.deps.standingCtx) || {} });
      const r = sa.results[0] || {};
      const reasons = (sa.reasons || r.reasons || []).map((x) => x.text);
      const records = { community_id: com.id };
      if (sa.decision === 'not_active') return { ok: false, error: 'no_standing_authority', detail: reasons.join('; '), records };
      if (ctx.dryRun) return { ok: true, dry_run: true, would: `${r.decision || sa.decision}: ${reasons.join('; ') || 'record the package'}`, records };
      if (sa.decision === 'execute') return { ok: true, executed: true, standing_authority: true, community: com.name, result: r.result, note: 'Recorded under standing authority. Follow-on exceptions, if any, are in your queue.', records };
      if (sa.decision === 'review') return { ok: true, review: true, review_id: sa.review && sa.review.objective_id, reasons, note: "Routed to Amanda's independent review; nothing recorded. Not completed.", records };
      if (sa.decision === 'escalate') {
        // Exceptions stay in Reese's queue (Ed 2026-11-29); no automatic email to the owner from a tool.
        const q = await require('../amanda/request').attachOrOpen(ctx.supabase, { subjectKey: `reese_closing_package:${com.id}`, community: { id: com.id }, domain: 'ops', title: `Closing package needs Ed: ${com.name}`.slice(0, 140),
          nextAction: `Reese: bring to Ed (${reasons.join('; ')})`.slice(0, 500), refs: { closing_package: { community_id: com.id, reasons } }, ownerPersona: 'reese', accountablePersona: 'reese', wakeReason: 'agent_followup' });
        return { ok: true, escalated: true, queue_id: q.obj && q.obj.id, reasons, note: 'Held in your queue for Ed; nothing recorded. Not completed.', records };
      }
      return { ok: false, error: r.decision === 'failed' ? 'not_recorded' : 'refused', detail: [...reasons, r.detail].filter(Boolean).join('; '), records };
    },
  },
});

/** Tool definitions for these names. */
function defs(names) { return (names || []).filter((n) => TOOLS[n]).map((n) => TOOLS[n].def); }
function isWorkTool(name) { return Object.prototype.hasOwnProperty.call(TOOLS, name); }
async function runWorkTool(name, ctx, input) {
  const t = TOOLS[name];
  if (!t) return { ok: false, error: `unknown work tool ${name}` };
  try { return await t.run(ctx, input || {}); }
  catch (e) { console.warn('[work_tools] failed', JSON.stringify({ tool: name, error: e.message })); return toolFailure(e.message); }
}

module.exports = { TOOLS, defs, isWorkTool, runWorkTool, attachedPdfs, toolFailure };
