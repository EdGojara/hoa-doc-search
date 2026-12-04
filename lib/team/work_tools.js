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

// Amanda's statement-mailing work: a production teammate on her own, named with who asked her (Ed 2026-12-01 provenance).
const amandaBy = (ctx) => ({ who: `Amanda (AI COO)${ctx.asker && (ctx.asker.email || ctx.asker.name) ? `, at the request of ${ctx.asker.email || ctx.asker.name}` : ''}`, provenance: 'teammate_independent', executor: 'teammate:amanda' });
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
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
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

// Check Receipts rows by receipt id or by check number within one association (find_check_receipt, check_prior_posting).
// -> { ok, community, receipts } | an input error. Bounded; the principal's association access is enforced.
const RECEIPT_SEL = 'id, community_id, status, exception_reason, check_number, amount_cents, check_date, received_date, payer_name, property_id, match_confidence, match_candidates, duplicate_findings, journal_entry_id, deposit_id, created_at';
async function receiptsFor(ctx, input) {
  const must = ({ data, error }, what) => { if (error) throw new Error(`${what}: ${error.message}`); return data || []; };
  const id = String(input.receipt_id || '').trim();
  if (id) {
    if (!UUID_RE.test(id)) return { ok: false, error: 'receipt_id_invalid', failure: 'input', detail: 'a receipt_id is the receipt\'s full id (find_check_receipt lists it)' };
    const rows = must(await ctx.supabase.from('homeowner_check_receipts').select(RECEIPT_SEL).eq('id', id).limit(1), 'homeowner_check_receipts');
    if (!rows.length) return { ok: false, error: 'receipt_not_found', failure: 'input' };
    require('../lookups/principal').assertCommunity(ctx.principal, rows[0].community_id);
    const com = await communityFor(ctx, rows[0].community_id);
    if (input.community) { const named = await communityFor(ctx, input.community); if (named && com && named.id !== com.id) return { ok: false, error: 'receipt_in_another_association', failure: 'input', detail: `receipt ${id} belongs to ${com.name}, not ${named.name}` }; }
    return { ok: true, community: com, receipts: rows };
  }
  const raw = String(input.check_number || '').replace(/^\s*#?\s*/, '').trim();
  if (!raw) return { ok: false, error: 'check_number_or_receipt_id_required', failure: 'input' };
  const com = await communityFor(ctx, input.community);
  if (!com) return { ok: false, error: 'community_not_found_or_outside_access' };
  // The number as written, its digits, and its digits without leading zeros (a reader may keep or drop them).
  const digits = raw.replace(/\D/g, '');
  const variants = [...new Set([raw, digits, digits.replace(/^0+/, '')].filter(Boolean))];
  const rows = must(await ctx.supabase.from('homeowner_check_receipts').select(RECEIPT_SEL).eq('community_id', com.id).in('check_number', variants).order('created_at', { ascending: false }).limit(10), 'homeowner_check_receipts');
  return { ok: true, community: com, receipts: rows };
}
/** What Kat sees of each receipt: status, amounts, payer, exception reason, the matched lot and the candidates, each lot
 *  with its association, property_id and account number (lib/lookups/lot_identity). One bounded property read. */
async function receiptDetails(ctx, receipts) {
  const pids = [...new Set(receipts.flatMap((r) => [r.property_id, ...((r.match_candidates || []).slice(0, 3).map((c) => c && c.property_id))]).filter((x) => UUID_RE.test(String(x || ''))))].slice(0, 40);
  const props = {};
  if (pids.length) {
    const { data, error } = await ctx.supabase.from('properties').select('id, street_address, unit, community_id, trusted_account_number, vantaca_account_id, communities:community_id(name)').in('id', pids).limit(40);
    if (error) throw new Error(`properties: ${error.message}`);
    for (const p of data || []) props[p.id] = p;
  }
  const ident = (pid, cid) => { const p = props[pid]; return p && p.community_id === cid ? require('../lookups/lot_identity').identityOf(p) : { property_id: pid, lot_identity: `property_id ${pid} (not found in this association)` }; };
  return receipts.map((r) => ({ receipt_id: r.id, status: r.status, check_number: r.check_number, amount: usd(r.amount_cents), check_date: r.check_date || null, received_date: r.received_date || null, payer: r.payer_name || null,
    exception_reason: r.exception_reason || null, recorded_entry_id: r.journal_entry_id || null, deposit_id: r.deposit_id || null,
    matched_lot: r.property_id ? ident(r.property_id, r.community_id) : null, match_confidence: r.match_confidence || null,
    candidates: (r.match_candidates || []).slice(0, 3).filter((c) => c && c.property_id).map((c) => ({ ...ident(c.property_id, r.community_id), confidence: c.confidence || null, evidence: (c.evidence || []).map((e) => e && e.detail).filter(Boolean).slice(0, 4) })),
    duplicate_findings: (r.duplicate_findings || []).map((f) => f && (f.detail || f)).slice(0, 5) }));
}

async function communityFor(ctx, community) {
  const r = await require('../lookups').resolveCommunity(ctx.principal, community || (ctx.sourceEmail && ctx.sourceEmail.community_id));
  return r.community || null;
}

// Text attachments (.csv / .txt / .json) of the request's conversation, newest message first, with the file's SHA-256 and
// the message it came from: the record of where a held list or a batch input came from.
async function attachedTextFiles(ctx) {
  const sources = [ctx.sourceEmail, ...((ctx.threadSources || []).filter((m) => m && m.id !== (ctx.sourceEmail && ctx.sourceEmail.id)))].filter((m) => m && m.has_attachments && m.graph_id).slice(0, 4);
  const list = (ctx.deps && ctx.deps.listAttachments) || ((m) => require('../email/graph_attachments').listAndFetchAttachments(m.mailbox, m.graph_id));
  const out = [];
  for (const m of sources) {
    let all = []; try { all = await list(m); } catch (_) { continue; }
    for (const a of all || []) {
      if (!a.buffer || a.isInline || !/\.(csv|txt|json)$/i.test(a.name || '')) continue;
      const sha = require('crypto').createHash('sha256').update(a.buffer).digest('hex');
      out.push({ name: a.name, text: a.buffer.toString('utf8').replace(/^﻿/, ''), sha256: sha, source: `${a.name} (sha256 ${sha.slice(0, 12)}, email ${m.id || 'request'})` });
    }
  }
  return out;
}
async function attachedTextFile(ctx, re, name = null) {
  const files = (await attachedTextFiles(ctx)).filter((f) => re.test(f.name) && (!name || f.name === name));
  if (!files.length) return { ok: false, error: 'no_list_attached', failure: 'none', detail: 'No held list (.csv or .txt) is attached to this request or the earlier messages in the conversation.' };
  if (files.length > 1 && !name) return { ok: false, error: 'several_lists_attached', detail: `Name the file to read: ${files.map((f) => f.name).join(', ')}` };
  return { ok: true, ...files[0] };
}
// A held list as "account,reason" lines: the plain format as is; a CSV with account_number and hold_reason (or reason)
// columns is converted (quoted fields, commas inside quotes).
function holdListText(text) {
  // RFC-4180 rows: quoted fields may hold commas and line breaks (Reese's list quotes multi-line addresses).
  const rows = []; let row = []; let cur = ''; let q = false; const t = String(text || '').replace(/^﻿/, '');
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (q) { if (ch === '"' && t[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch; continue; }
    if (ch === '"') q = true;
    else if (ch === ',') { row.push(cur.trim()); cur = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && t[i + 1] === '\n') i++; row.push(cur.trim()); rows.push(row); row = []; cur = ''; }
    else cur += ch;
  }
  if (cur || row.length) { row.push(cur.trim()); rows.push(row); }
  const head = (rows[0] || []).map((h) => h.toLowerCase());
  const ai = head.indexOf('account_number'); const ri = head.indexOf('hold_reason') >= 0 ? head.indexOf('hold_reason') : head.indexOf('reason');
  if (ai < 0 || ri < 0) return text;
  return rows.slice(1).filter((r) => r[ai]).map((r) => `${r[ai]},${String(r[ri] || 'held').replace(/,/g, ';').replace(/\s+/g, ' ')}`).join('\n');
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
      // Every lot named carries its association, property_id and account number (lib/lookups/lot_identity, Ed 2026-12-01).
      const lotIdent = (c) => require('../lookups/lot_identity').identityOf({ ...c, community_id: com.id, vantaca_account_id: (c.vantaca_account_ids || [])[0] || null }, com.name);
      const top = scored.find((c) => c.property_id === m.property_id) || scored[0] || null;
      return { ok: true, community: com.name, pages: pages.length,
        check: { amount: usd(x.amount_cents), check_number: x.check_number || null, check_date: x.check_date || null, check_date_source: x.check_date_source || null, instrument: x.instrument_type || null, payer: x.payer_name || null, memo: x.memo || null, account_last4: x.account_last4 || null, issues: (x.issues || []).filter((i) => i !== 'no_date') },
        match: m.status === 'matched' ? { status: 'matched', ...lotIdent(top || { property_id: m.property_id }), property_id: m.property_id, address: top && top.street_address, owners: top && top.owner_names, confidence: m.confidence, evidence: (m.evidence || []).map((e) => e.detail), reconciled: m.reconciliation ? m.reconciliation.note : undefined }
          : m.conflict ? { status: 'conflict', reason: m.reason, ask: m.question, stated: m.conflict.stated, document: m.conflict.document }
            : { status: 'not_matched', reason: m.reason, candidates: scored.slice(0, 3).map((c) => ({ ...lotIdent(c), address: c.street_address, confidence: c.confidence })) },
        from_earlier_message: !!(source && source.earlier) || undefined,
        note: `Pages after the first may be a letter or the back of the check; the first page is read as the check front. Only check.issues (e.g. no_amount, not_a_check) are problems with the document itself. The reading is one source of evidence: the sender's email and the records were weighed with it.${x.check_date ? '' : ' No date could be read: it is recorded as of the received date (the posting date in any case); never ask the sender for it.'}` };
    },
  },
  // Ed 2026-12-03: Kat had no way to find a Check Receipts receipt by its check number (the balance cutoff names checks,
  // and check_prior_posting needed a lot first). The same rows the Check Receipts screen lists, read-only, bounded.
  find_check_receipt: {
    def: { name: 'find_check_receipt', description: 'Find the Check Receipts receipt(s) for a check number (or one receipt by receipt_id) in an association. Returns each receipt\'s status (scanned / matched / exception / recorded / deposited / reconciled), amount, check and received dates, payer, the exception reason, the matched lot and the lot candidates the matcher weighed (each with association, property_id and account number). Read-only.', input_schema: { type: 'object', properties: { community: { type: 'string' }, check_number: { type: 'string' }, receipt_id: { type: 'string' } }, required: [] } },
    write: false,
    async run(ctx, input) {
      const r = await receiptsFor(ctx, input);
      if (!r.ok) return r;
      return { ok: true, community: r.community ? r.community.name : undefined, count: r.receipts.length, receipts: await receiptDetails(ctx, r.receipts),
        records: { receipt_ids: r.receipts.map((x) => x.id) }, note: r.receipts.length ? undefined : 'No receipt with that check number in Check Receipts for this association.' };
    },
  },
  check_prior_posting: {
    def: { name: 'check_prior_posting', description: 'Before preparing a payment: has this check or a same-amount payment already been recorded for this owner account? Uses Check Receipts\' duplicate protections (same check, same number and amount, same-amount payment on the owner ledger or entered by hand in the last two weeks). Give the lot (property_id or account_number) and amount, OR a Check Receipts receipt_id, OR a check_number alone: the receipt supplies its lot and amount (and is not counted as its own duplicate). Read-only.', input_schema: { type: 'object', properties: { community: { type: 'string' }, receipt_id: { type: 'string', description: 'a Check Receipts receipt id (find_check_receipt)' }, property_id: { type: 'string', description: 'the lot property_id (a UUID from find_property or account_position); give account_number instead when you only have the account number' }, account_number: { type: 'string' }, amount: { type: 'number' }, check_number: { type: 'string' }, check_date: { type: 'string' } }, required: ['community'] } },
    write: false,
    async run(ctx, input) {
      let com = input.community ? await communityFor(ctx, input.community) : null;
      // A receipt (by id, or by check number when no lot is given) supplies the lot, the amount and the check.
      let rc = null;
      const byReceipt = UUID_RE.test(String(input.receipt_id || '')) || (input.check_number && !input.property_id && !input.account_number);
      if (byReceipt) {
        const r = await receiptsFor(ctx, input);
        if (!r.ok) return r;
        if (!r.receipts.length) return { ok: false, error: 'receipt_not_found', failure: 'input', detail: `no Check Receipts receipt for ${input.receipt_id ? `receipt ${input.receipt_id}` : `check #${input.check_number}`}; give the lot and amount instead` };
        if (r.receipts.length > 1) return { ok: false, error: 'several_receipts', failure: 'input', detail: 'more than one receipt has that check number: give the receipt_id', receipts: await receiptDetails(ctx, r.receipts) };
        rc = r.receipts[0]; com = r.community;
      }
      if (!com) return { ok: false, error: 'community_not_found_or_outside_access' };
      // The lot must be a real property_id (or an account number resolved here). A made-up or placeholder id is the
      // caller's input error, not a trustEd tool failure (2026-12-03: "placeholder" reached the ledger query as a uuid).
      let propertyId = rc ? rc.property_id : (UUID_RE.test(String(input.property_id || '')) ? String(input.property_id) : null);
      if (!propertyId && !rc) {
        const acct = String(input.account_number || input.property_id || '').replace(/\D/g, '');
        if (acct.length >= 5) {
          const r = await require('../lookups/lot_identity').resolveLot(ctx.supabase, { account: acct, communityId: com.id });
          if (r.status === 'resolved' && r.lot) propertyId = r.lot.property_id;
        }
      }
      if (!propertyId) {
        if (rc) return { ok: false, error: 'receipt_not_matched', failure: 'input', detail: `receipt ${rc.id} (${rc.status}) is not matched to a lot; the duplicate check needs the lot. Its candidates are listed.`, receipts: await receiptDetails(ctx, [rc]) };
        return { ok: false, error: 'property_id_required', failure: 'input', detail: 'give the lot property_id from find_property or account_position, or its account number, or the receipt_id' };
      }
      const amountCents = input.amount != null && Number.isFinite(Number(input.amount)) ? Math.round(Number(input.amount) * 100) : (rc ? Number(rc.amount_cents) : null);
      if (!amountCents) return { ok: false, error: 'amount_required', failure: 'input', detail: 'give the amount of the payment' };
      const CR = require('../payments/check_receipts');
      const findings = await CR.findDuplicates(ctx.supabase, { id: rc ? rc.id : null, community_id: com.id, property_id: propertyId, amount_cents: amountCents,
        check_number: input.check_number || (rc && rc.check_number) || null, received_date: input.check_date || (rc && (rc.check_date || rc.received_date)) || null });
      return { ok: true, community: com.name, ...(rc ? { receipt_id: rc.id, property_id: propertyId, amount: usd(amountCents) } : {}), blocking: findings.filter((f) => f.severity === 'blocking').map((f) => f.detail), possible: findings.filter((f) => f.severity === 'possible').map((f) => f.detail), clear: !findings.length };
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
const BILL_SELECT = 'id, vendor_invoice_number, account_number, invoice_date, due_date, total_cents, amount_paid_cents, status, voided_reason, is_ach_autopay, posting_journal_entry_id, created_at, vendors!inner(id, name, auto_pay_ach)';
/** PURE: a bill number compared on its letters and digits ("INV-RS-BK-1180" = "inv rs bk 1180"; "0010697" = "10697"). */
const billNo = (s) => String(s || '').replace(/[^A-Za-z0-9]/g, '').replace(/^0+/, '').toLowerCase();
/**
 * The association's bills with this invoice number (or account number), any status, voided included. Narrowed in
 * the database on the number's letter/digit runs, then compared exactly. -> rows + matched_on.
 */
async function billsByNumber(supabase, communityId, number, { limit = 50 } = {}) {
  const want = billNo(number);
  if (!supabase || !communityId || want.length < 3) return [];
  const runs = (String(number).match(/[A-Za-z0-9]+/g) || []).map((r, i) => (i === 0 ? r.replace(/^0+(?=.)/, '') : r));
  const pat = `%${runs.join('%')}%`;
  const { data, error } = await supabase.from('ap_invoices').select(BILL_SELECT).eq('community_id', communityId)
    .or(`vendor_invoice_number.ilike.${pat},account_number.ilike.${pat}`).order('invoice_date', { ascending: false }).limit(limit);
  if (error) throw new Error(`ap_invoices by number: ${error.message}`);
  const out = [];
  for (const i of data || []) {
    if (billNo(i.vendor_invoice_number) === want) out.push({ ...i, matched_on: 'invoice_number' });
    else if (billNo(i.account_number) === want) out.push({ ...i, matched_on: 'account_number' });
  }
  return out;
}

Object.assign(TOOLS, {
  find_ap_invoice: {
    def: { name: 'find_ap_invoice', description: 'Find the bill in Payables (AP intake records every emailed bill): by association, vendor name, invoice or account number, and amount. Returns each matching invoice with status, amount, paid so far, due date, whether it is set as an automatic (ACH) draft, and any other bill for the same vendor and amount (a possible duplicate). Read-only.', input_schema: { type: 'object', properties: { community: { type: 'string' }, vendor: { type: 'string' }, invoice_number: { type: 'string' }, amount: { type: 'number' } }, required: ['community'] } },
    write: false,
    async run(ctx, input) {
      const com = await communityFor(ctx, input.community);
      if (!com) return { ok: false, error: 'community_not_found_or_outside_access' };
      let q = ctx.supabase.from('ap_invoices').select(BILL_SELECT).eq('community_id', com.id).neq('status', 'voided');
      if (input.vendor) q = q.ilike('vendors.name', `%${String(input.vendor).replace(/[^A-Za-z0-9 ]/g, ' ').trim().split(/\s+/)[0]}%`);
      if (input.amount != null) q = q.eq('total_cents', Math.round(Number(input.amount) * 100));
      const { data, error } = await q.order('invoice_date', { ascending: false }).limit(25);
      if (error) throw new Error(`ap_invoices: ${error.message}`);
      const want = input.invoice_number ? billNo(input.invoice_number) : null;
      const view = (i) => ({ invoice_id: i.id, vendor: i.vendors && i.vendors.name, invoice_number: i.vendor_invoice_number, account_last4: i.account_number ? String(i.account_number).replace(/\D/g, '').slice(-4) : null, invoice_date: i.invoice_date, due_date: i.due_date, amount: usd(i.total_cents), paid: usd(i.amount_paid_cents || 0), status: i.status, voided_reason: i.status === 'voided' ? (i.voided_reason || null) : undefined, automatic_draft: i.is_ach_autopay === true, vendor_default_autopay: !!(i.vendors && i.vendors.auto_pay_ach), posted_to_gl: !!i.posting_journal_entry_id, exact_number_match: want ? (i.matched_on === 'invoice_number' || billNo(i.vendor_invoice_number) === want) : undefined, matched_on: i.matched_on });
      const rows = (data || []).map(view);
      // A number is the bill's key (Ed 2026-12-01): searched in the database across the association's bills, voided
      // ones included, on the invoice number or the account number, never only among the 25 newest. Celina's
      // "unvoid INV-RS-BK-1180 and 10697" found nothing because both bills were voided and the voided ones were
      // filtered out before the number was compared.
      const exact = want ? (await billsByNumber(ctx.supabase, com.id, input.invoice_number)).map(view) : rows;
      const sameAmount = rows.filter((r) => !exact.some((e) => e.invoice_id === r.invoice_id) && exact.some((e) => e.status !== 'voided' && e.amount === r.amount && e.vendor === r.vendor));
      const voided = exact.filter((r) => r.status === 'voided');
      return { ok: true, community: com.name, invoices: exact.slice(0, 10), possible_duplicates: sameAmount.slice(0, 5), records: exact.length === 1 ? { ap_invoice_ids: [exact[0].invoice_id] } : undefined,
        note: exact.length ? (voided.length ? 'A voided bill is shown with its void reason. Restoring it is a correction for Kat or staff, not a new bill; never ask the requester for its vendor or amount.' : undefined)
          : want ? `No bill in ${com.name} Payables has invoice or account number ${input.invoice_number} (voided bills included); AP intake may not have recorded it yet.` : 'No bill in Payables matches; AP intake may not have recorded it yet.' };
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
  // ---- Emma: enter an emailed bill AP intake could not (Ed 2026-12-04) ----
  // Martha forwarded High Tech Lawn #34078 and #34079 (one PDF) with GL coding; intake held the first as a false
  // association conflict and never saw the second, and Emma had no way to enter either, so she asked Martha to "log
  // into Payables". This is the AP clerk's step: find the bill's file in intake's records, read the page that prints
  // the invoice number with intake's own reader (the figures are the reader's, never typed), check the association,
  // code it to the staff-directed account, and load it through commitInvoice: the same duplicate checks, and the bill
  // lands awaiting approval. Nothing is approved or paid here.
  enter_bill_from_file: {
    def: { name: 'enter_bill_from_file', description: 'Enter a vendor bill into Payables from a file AP intake already received (an emailed invoice that was held or never recorded, including a second invoice inside the same PDF). Give the association, the invoice number and the GL account number staff said to code it to. The amount, dates and lines are read from the bill itself; the duplicate checks run and the bill goes to the normal payment approval. Never approves or pays.', input_schema: { type: 'object', properties: { community: { type: 'string' }, invoice_number: { type: 'string' }, gl_account: { type: 'string', description: 'GL account number from the staff instruction, e.g. 5200' }, vendor: { type: 'string', description: 'Vendor name as on the bill (helps find the file)' }, expected_total: { type: 'number', description: 'Amount staff stated, in dollars; the bill is refused if it differs' } }, required: ['community', 'invoice_number', 'gl_account'] } },
    write: true,
    async run(ctx, input) {
      const MI = require('../ap/multi_invoice');
      const com = await communityFor(ctx, input.community);
      if (!com) return { ok: false, error: 'community_not_found_or_outside_access' };
      const want = MI.invoiceKey(input.invoice_number);
      if (!want) return { ok: false, error: 'invoice_number_required' };
      const sb = ctx.supabase;
      // Already in Payables? (any status but voided): never a second bill.
      const existing = (await billsByNumber(sb, com.id, input.invoice_number)).filter((b) => b.status !== 'voided' && b.matched_on === 'invoice_number');
      if (existing.length) {
        return { ok: true, already_in_payables: true, invoices: existing.map((b) => ({ invoice_id: b.id, vendor: b.vendors && b.vendors.name, invoice_number: b.vendor_invoice_number, amount: usd(b.total_cents), status: b.status })), records: { ap_invoice_ids: existing.map((b) => b.id) }, note: 'This invoice is already in Payables; nothing was entered.' };
      }
      // GL account on THIS association's chart only.
      const acct = String(input.gl_account || '').trim();
      const { data: accts, error: aErr } = await sb.from('chart_of_accounts').select('id, account_number, account_name').eq('community_id', com.id).eq('account_number', acct).eq('is_active', true);
      if (aErr) throw new Error(`chart_of_accounts: ${aErr.message}`);
      if ((accts || []).length !== 1) return { ok: false, error: 'gl_account_not_on_chart', detail: `${com.name} has ${accts && accts.length ? 'more than one' : 'no'} active account ${acct}.` };
      const gl = accts[0];
      // The file: intake's records of bills received by email (held, resolved or dismissed), this conversation first,
      // then any with this invoice number or vendor in the last 120 days.
      const convo = [ctx.sourceEmail, ...(ctx.threadSources || [])].filter(Boolean).map((m) => m.id).filter(Boolean);
      const since = new Date(Date.now() - 120 * 86400000).toISOString();
      const COLS = 'id, status, reason, email_message_id, intake_source_ref, storage_path, file_sha256, vendor_name, invoice_number, total_cents, suggested_vendor_id, community_id, created_at, notes, extracted';
      const found = [];
      if (convo.length) { const r = await sb.from('ap_intake_exceptions').select(COLS).in('email_message_id', convo); if (r.error) throw new Error(`ap_intake_exceptions: ${r.error.message}`); found.push(...(r.data || [])); }
      { const r = await sb.from('ap_intake_exceptions').select(COLS).gte('created_at', since).ilike('invoice_number', `%${want}%`).limit(20); if (r.error) throw new Error(`ap_intake_exceptions: ${r.error.message}`); found.push(...(r.data || [])); }
      const vword = String(input.vendor || '').replace(/[^A-Za-z0-9 ]/g, ' ').trim().split(/\s+/).filter((w) => w.length > 2).slice(0, 2).join('%');
      if (vword) { const r = await sb.from('ap_intake_exceptions').select(COLS).gte('created_at', since).ilike('vendor_name', `%${vword}%`).limit(20); if (r.error) throw new Error(`ap_intake_exceptions: ${r.error.message}`); found.push(...(r.data || [])); }
      const byId = new Map(found.map((x) => [x.id, x]));
      const files = new Map();
      for (const x of byId.values()) if (x.storage_path && x.file_sha256 && !files.has(x.file_sha256)) files.set(x.file_sha256, x);
      if (!files.size) return { ok: false, error: 'no_file_on_record', detail: `AP intake has no stored file for invoice ${input.invoice_number}${input.vendor ? ` from ${input.vendor}` : ''}. Engineering needs to look at why the attachment was not stored.`, failure: 'tool' };
      let hit = null; let fileRec = null; const looked = [];
      for (const x of [...files.values()].slice(0, 4)) {
        const reads = await MI.readPages(sb, x.storage_path, ctx.deps && ctx.deps.multiInvoice);
        looked.push({ file: x.extracted && x.extracted._filename, pages: reads.length, read: reads.map((r) => (r.extracted ? r.extracted.invoice_number : `unread: ${r.error}`)) });
        const p = MI.pageFor(reads, input.invoice_number);
        if (p && p.ambiguous) return { ok: false, error: 'invoice_read_twice_with_different_totals', detail: `Pages ${p.pages.join(', ')} each print invoice ${input.invoice_number} with a different total; a person must read it.` };
        if (p) { if (hit) return { ok: false, error: 'invoice_in_more_than_one_file', detail: 'The invoice number appears in more than one stored file; a person must choose.' }; hit = p; fileRec = x; }
      }
      if (!hit) return { ok: false, error: 'invoice_not_in_file', detail: `No page of the stored file(s) prints invoice ${input.invoice_number}.`, looked };
      const ex = { ...hit.extracted, _filename: (fileRec.extracted && fileRec.extracted._filename) || null, _page: hit.page };
      if (input.expected_total != null && Math.round(Number(input.expected_total) * 100) !== ex.total_cents) {
        return { ok: false, error: 'amount_differs', detail: `The bill reads $${usd(ex.total_cents).toFixed(2)}, not $${Number(input.expected_total).toFixed(2)}. Nothing was entered.` };
      }
      // The bill's own association evidence must not name a different association.
      const I = (ctx.deps && ctx.deps.intake) || require('../ap/intake');
      const assoc = I.decideAssociation(await I.associationEvidence({ extracted: ex }));
      if (assoc.decision === 'selected' && assoc.community_id !== com.id) return { ok: false, error: 'bill_names_another_association', detail: `The bill names ${assoc.community_name}, not ${com.name}. Nothing was entered.` };
      if (assoc.decision === 'conflict') return { ok: false, error: 'bill_names_several_associations', detail: 'The bill itself names more than one association; a person must confirm.' };
      // Vendor: the one intake suggested for this file, else the bill's printed vendor.
      let vendorId = fileRec.suggested_vendor_id || null;
      if (!vendorId && ex.vendor_name) { const rv = await I.resolveVendor({ name: ex.vendor_name }); vendorId = rv.vendor ? rv.vendor.id : null; }
      if (!vendorId) return { ok: false, error: 'vendor_not_found', detail: `No single active vendor matches "${ex.vendor_name || input.vendor || ''}".` };
      const by = `Emma (AP)${ctx.asker && (ctx.asker.email || ctx.asker.name) ? `, at the request of ${ctx.asker.email || ctx.asker.name}` : ''}`;
      const sameNumberPending = [...byId.values()].find((x) => x.status === 'pending' && x.file_sha256 === fileRec.file_sha256 && MI.invoiceKey(x.invoice_number) === want);
      const plan = { community: com.name, vendor_id: vendorId, invoice_number: ex.invoice_number, invoice_date: ex.invoice_date, due_date: ex.due_date, service_period: [ex.service_period_start, ex.service_period_end], amount: usd(ex.total_cents), tax: usd(ex.tax_cents), gl: `${gl.account_number} ${gl.account_name}`, page: hit.page, file: ex._filename, via: sameNumberPending ? 'held intake record' : 'new from the file' };
      if (ctx.dryRun) return { ok: true, dry_run: true, would: plan };
      let res;
      if (sameNumberPending && sameNumberPending.total_cents === ex.total_cents) {
        const IE = (ctx.deps && ctx.deps.intakeExceptions) || require('../ap/intake_exceptions');
        res = await IE.promoteException(sameNumberPending.id, { communityId: com.id, vendorId, resolvedBy: by, accountId: gl.id });
        if (!res.ok) return { ok: false, error: res.error, detail: res.detail, plan };
        res = { outcome: res.outcome, invoice_id: res.invoice_id };
      } else {
        const r = await I.commitInvoice({ extracted: ex, vendorId, communityId: com.id, sha256: fileRec.file_sha256, storagePath: fileRec.storage_path, intakeMethod: 'email', sourceRef: fileRec.intake_source_ref || null,
          staffGl: { account_id: gl.id, account_number: gl.account_number, account_name: gl.account_name },
          extraNotes: `Entered by ${by} from page ${hit.page} of ${ex._filename || 'the emailed file'}${hit.page > 1 ? ' (a further invoice in the same file)' : ''}; amount and dates as read from the bill; coded ${gl.account_number} per the staff instruction.`,
          receivedAt: fileRec.created_at || null });
        if (!['loaded', 'held_suspected_duplicate', 'blocked_duplicate'].includes(r.outcome)) return { ok: false, error: r.outcome || 'not_loaded', detail: r.reason || 'Payables did not accept the bill.', plan };
        res = { outcome: r.outcome, invoice_id: r.invoice_id || r.duplicate_of || null, needs_review: r.needs_review };
      }
      // An unreadable copy of the same file held on another email of this request is now handled.
      const fname = ex._filename;
      const cleared = [];
      if (fname && res.outcome === 'loaded') {
        for (const x of byId.values()) {
          if (x.status !== 'pending' || x.file_sha256 || x.total_cents || x.reason !== 'unreadable_attachment' || !String(x.notes || '').includes(`[${fname}]`)) continue;
          const { error } = await sb.from('ap_intake_exceptions').update({ status: 'dismissed', resolved_by: by, resolved_at: new Date().toISOString(), resolved_invoice_id: res.invoice_id, notes: `${x.notes} | Entered from the stored copy of ${fname} by ${by}.`.slice(0, 1000) }).eq('id', x.id).eq('status', 'pending');
          if (!error) cleared.push(x.id);
        }
      }
      const inv = res.invoice_id ? (await sb.from('ap_invoices').select('id, status, total_cents, needs_review, vendor_invoice_number').eq('id', res.invoice_id).maybeSingle()).data : null;
      return { ok: true, outcome: res.outcome, ...plan, invoice_id: res.invoice_id, status: inv && inv.status, needs_review: inv && inv.needs_review, duplicate: res.outcome !== 'loaded', cleared_unreadable_copies: cleared.length,
        records: res.invoice_id ? { ap_invoice_ids: [res.invoice_id] } : undefined,
        note: res.outcome === 'loaded' ? 'In Payables awaiting the normal payment approval.' : res.outcome === 'blocked_duplicate' ? 'Blocked as a duplicate of a bill already in Payables; nothing new was entered.' : 'Held as a suspected duplicate for review.' };
    },
  },
  // ---- Amanda: the assessment statement mailing (Ed 2026-12-01, migration 629, lib/statements/statement_runs) ----
  // Amanda coordinates the mailing through trustEd: she reads the package, records and releases per-lot holds with
  // their reasons, requests builds at the verified cutoff and records the mailing release AFTER the owner approved.
  // She never approves a run (only the owner can, in the app) and nothing here mails anything.
  statement_mailing_status: {
    def: { name: 'statement_mailing_status', description: 'The assessment statement approval package for a year: per association the latest final run (status, balance cutoff, statements, total due, mailing holds by category, counsel holds, exceptions, verification, interest not included because it is not posted, whether the owner can approve it now). Read-only.', input_schema: { type: 'object', properties: { year: { type: 'number' } }, required: ['year'] } },
    async run(ctx, input) {
      const SR = require('../statements/statement_runs');
      if (!(await SR.ready(ctx.supabase))) return { ok: false, error: 'migration_629_not_applied', detail: 'Statement runs are not available until the owner applies migration 629.' };
      const p = await SR.approvalPackage(ctx.supabase, { fiscal_year: Number(input.year) });
      return { ok: true, ...p, associations: p.associations.map((a) => ({ ...a, detail: { deferred: a.detail.deferred.length, counsel: a.detail.counsel.length, exceptions: a.detail.exceptions.length } })) };
    },
  },
  // Amanda's consolidated assessment readiness report (Ed 2026-12-02, lib/statements/readiness): per association what is
  // complete, outstanding, who owns it, what blocks print / mail / portal, due against the 12/3-12/7 schedule; and the
  // owner's decision list. refresh regenerates it now (otherwise the stored report is read).
  assessment_readiness_report: {
    def: { name: 'assessment_readiness_report', description: 'The consolidated assessment statement readiness report by association (and the portfolio roll-up): each item complete or outstanding, who is responsible (Kat, Reese, Amanda, builder or Ed), what blocks printing, mailing or portal activation, and its due date against the print 12/3-12/4, mail 12/7 schedule; plus the list of decisions that need Ed. Read-only; refresh: true regenerates it from the current records first.', input_schema: { type: 'object', properties: { year: { type: 'number' }, community: { type: 'string', description: 'optional: one association' }, refresh: { type: 'boolean' } } } },
    async run(ctx, input) {
      const RD = require('../statements/readiness');
      const year = Number(input.year) || RD.YEAR;
      if (input.refresh && !ctx.dryRun) await RD.refresh(ctx.supabase, { year });
      const r = await RD.stored(ctx.supabase, { year });
      let associations = r.associations;
      if (input.community) { const c = await communityFor(ctx, input.community); associations = associations.filter((a) => c && a.community_id === c.id); }
      return { ok: true, year, generated_at: r.portfolio && r.portfolio.generated_at, portfolio: r.portfolio, associations, records: { objective_ids: [r.portfolio && r.portfolio.objective_id, ...associations.map((a) => a.objective_id)].filter(Boolean) } };
    },
  },
  record_statement_hold: {
    def: { name: 'record_statement_hold', description: 'Hold one lot out of the assessment statement mailing, with the reason, its category (ownership, address, legal, counsel_review, owner_decision, data_correction, other) and the person who resolves it. The lot stays out of every build until the hold is released.', input_schema: { type: 'object', properties: { community: { type: 'string' }, account_number: { type: 'string' }, year: { type: 'number' }, category: { type: 'string' }, reason: { type: 'string' }, resolution_owner: { type: 'string' } }, required: ['community', 'account_number', 'category', 'reason', 'resolution_owner'] } },
    write: true,
    async run(ctx, input) {
      const SR = require('../statements/statement_runs');
      const c = await communityFor(ctx, input.community); if (!c) return { ok: false, error: 'community_not_found', detail: 'Name the association.' };
      if (ctx.dryRun) return { ok: true, dry_run: true, would: `hold account ${input.account_number} (${input.category}: ${input.reason})` };
      const r = await SR.addHold(ctx.supabase, { community_id: c.id, account_number: input.account_number, fiscal_year: input.year ? Number(input.year) : null, reason_category: input.category, reason: input.reason, resolution_owner: input.resolution_owner, by: amandaBy(ctx), source: 'teammate' });
      return { ok: true, existing: !!r.existing, hold_id: r.hold && r.hold.id, records: { statement_mail_hold_ids: r.hold ? [r.hold.id] : [] } };
    },
  },
  release_statement_hold: {
    def: { name: 'release_statement_hold', description: 'Release a lot\'s mailing hold once its issue is resolved, citing the EVIDENCE: evidence_type (email, audit_event, document, owner_of_record_correction, owner_of_record_correction_set, ownership_transfer, accounting_run, owner_authorization) and its id, plus how it was resolved. The database checks the evidence exists and concerns that lot. Counsel, legal, ownership, owner-decision and owner-reserved holds release only on the owner\'s approval (his owner authorization, an applied correction, a transfer or a posted run he approved); otherwise ask him. The next build includes the lot; the owner sees every release in the package.', input_schema: { type: 'object', properties: { hold_id: { type: 'string' }, evidence_type: { type: 'string' }, evidence_id: { type: 'string' }, resolution: { type: 'string' } }, required: ['hold_id', 'evidence_type', 'evidence_id', 'resolution'] } },
    write: true,
    async run(ctx, input) {
      const SR = require('../statements/statement_runs');
      if (!/^[0-9a-f-]{36}$/i.test(String(input.hold_id || ''))) return { ok: false, error: 'hold_id_required' };
      if (input.evidence_type === 'owner_in_app') return { ok: false, error: 'owner_only', detail: 'Only the owner releases a hold on his own signed-in approval.' };
      if (ctx.dryRun) return { ok: true, dry_run: true, would: `release hold ${input.hold_id} on ${input.evidence_type} ${input.evidence_id}` };
      try {
        const r = await SR.releaseHold(ctx.supabase, { hold_id: input.hold_id, reason: input.resolution, evidence_type: input.evidence_type, evidence_id: input.evidence_id, by: amandaBy(ctx) });
        return { ok: true, hold_id: r.hold.id, records: { statement_mail_hold_ids: [r.hold.id] } };
      } catch (e) { return { ok: false, error: e.code || 'release_refused', detail: e.message }; }
    },
  },

  request_statement_run: {
    def: { name: 'request_statement_run', description: 'Build a SAMPLE PREVIEW of an association\'s assessment statements (1 to 25 lots, default 5) at a balance cutoff (YYYY-MM-DD) from its recorded batch inputs and the current mailing holds, to validate the path: print PDF, manifest, holds, exceptions and verification, labeled preview and never approvable. A FINAL run is initiated only by the owner himself in Statement Runs, after Kat confirms the balance cutoff and the rate approval is verified. Builds files only; it never mails.', input_schema: { type: 'object', properties: { community: { type: 'string' }, year: { type: 'number' }, balance_cutoff: { type: 'string' }, sample_count: { type: 'number' }, sample_property_ids: { type: 'array', items: { type: 'string' } } }, required: ['community', 'year', 'balance_cutoff'] } },
    write: true,
    async run(ctx, input) {
      const SR = require('../statements/statement_runs');
      const c = await communityFor(ctx, input.community); if (!c) return { ok: false, error: 'community_not_found', detail: 'Name the association.' };
      const sample = { count: Math.min(25, Number(input.sample_count) || 5), property_ids: Array.isArray(input.sample_property_ids) ? input.sample_property_ids.slice(0, 25) : [] };
      if (ctx.dryRun) return { ok: true, dry_run: true, would: `build a ${input.year} sample preview at cutoff ${input.balance_cutoff}` };
      let r;
      try { r = await SR.requestRun(ctx.supabase, { community_id: c.id, fiscal_year: Number(input.year), mode: 'preview', balance_cutoff: input.balance_cutoff, by: amandaBy(ctx), sample }); }
      catch (e) { return { ok: false, error: e.code || 'request_refused', detail: e.message }; }
      const font = r.run ? await SR.fontAvailable(ctx.supabase) : true;
      if (r.run && font) setImmediate(() => SR.executeRun(ctx.supabase, r.run.id).catch((e) => console.error('[work_tools] statement build failed:', e.message)));
      return { ok: true, run_id: r.run ? r.run.id : r.run_id, status: r.run ? 'requested' : r.status, note: font ? 'Building now; check statement_mailing_status for the result.' : 'Requested. The server has no licensed OCR-A font yet, so the run waits to be rendered locally through this same run (scripts/render_statement_run_local.js); check statement_mailing_status after that.', records: { statement_run_ids: [r.run ? r.run.id : r.run_id] } };
    },
  },
  // Amanda loads a held list or a batch's inputs from the FILES ATTACHED to a staff work request (Ed 2026-12-01: the
  // held lists and the batch inputs were local files; production records them, attributed to Amanda, with the file's
  // name and SHA-256 and the email it came from). Nothing mails; a build still waits for the owner's approval.
  import_statement_holds: {
    def: { name: 'import_statement_holds', description: 'Hold every lot on a held list attached to the staff request (a .csv or .txt: "account,reason" per line, or a CSV with account_number and hold_reason columns). Each lot gets its own hold with the reason from the list, a category read from the reason (ownership, address, legal, counsel review, owner decision, data correction) and the person who resolves it. Refused as a whole if any account is not a current account of the association.', input_schema: { type: 'object', properties: { community: { type: 'string' }, year: { type: 'number' }, file_name: { type: 'string', description: 'the attachment to read, when more than one is attached' }, resolution_owner: { type: 'string', description: 'who resolves these holds (e.g. Ed, Reese, counsel)' } }, required: ['community', 'year', 'resolution_owner'] } },
    write: true,
    async run(ctx, input) {
      const SR = require('../statements/statement_runs');
      const c = await communityFor(ctx, input.community); if (!c) return { ok: false, error: 'community_not_found', detail: 'Name the association.' };
      const f = await attachedTextFile(ctx, /\.(csv|txt)$/i, input.file_name); if (!f.ok) return f;
      const text = holdListText(f.text);
      if (ctx.dryRun) return { ok: true, dry_run: true, would: `hold the lots listed in ${f.name}` };
      const r = await SR.importHolds(ctx.supabase, { community_id: c.id, fiscal_year: Number(input.year), text, source_file: f.source, resolution_owner: input.resolution_owner, by: amandaBy(ctx), categorize: SR.categorize });
      return { ok: true, ...r, file: f.name };
    },
  },
  record_statement_batch_config: {
    def: { name: 'record_statement_batch_config', description: 'Record an association\'s assessment statement batch inputs for a year, from the staff request: the confirmed per-lot rate (cents), the due date, the activity window start, the delinquency notice wording, an optional disclosure with who approved it, the record that shows the rate was approved (rate_approval_type: document, email or authorization_event, and its id; a final run is refused without it), the owner\'s approval of the insert wording (insert_approved_evidence), and the attached files: the insert page (a .json whose name contains "announcement"), the counsel list (.txt "account,state,firm") and the counsel firms (.json whose name contains "firm"). A change records a new version; the build still checks the rate against the confirmed rate and waits for the owner\'s approval.', input_schema: { type: 'object', properties: { community: { type: 'string' }, year: { type: 'number' }, rate_cents: { type: 'number' }, due_date: { type: 'string' }, activity_from: { type: 'string' }, notice_text: { type: 'string' }, disclosure: { type: 'string' }, disclosure_approved: { type: 'string' }, office_remit: { type: 'boolean' }, rate_approval_type: { type: 'string' }, rate_approval_id: { type: 'string' }, rate_approval_note: { type: 'string' }, insert_approved_evidence: { type: 'string', description: 'the email or authorization id where the owner approved the insert wording' } }, required: ['community', 'year', 'rate_cents', 'due_date'] } },
    write: true,
    async run(ctx, input) {
      const SR = require('../statements/statement_runs');
      const B = require('../statements/annual_batch');
      const c = await communityFor(ctx, input.community); if (!c) return { ok: false, error: 'community_not_found', detail: 'Name the association.' };
      const files = await attachedTextFiles(ctx);
      const pick = (re) => files.find((x) => re.test(x.name));
      const params = { rate_cents: Math.round(Number(input.rate_cents)), due_date: input.due_date, ...(input.activity_from ? { activity_from: input.activity_from } : {}), ...(input.notice_text ? { notice_text: input.notice_text } : {}),
        ...(input.disclosure ? { disclosure: input.disclosure, disclosure_approved: input.disclosure_approved || '' } : {}), ...(input.office_remit ? { office_remit: true } : {}),
        ...(input.rate_approval_type && input.rate_approval_id ? { rate_approval: { type: String(input.rate_approval_type), id: String(input.rate_approval_id), note: input.rate_approval_note || null } } : {}),
        ...(input.insert_approved_evidence ? { announcement_approved: { evidence: String(input.insert_approved_evidence) } } : {}) };
      const sources = [];
      try {
        const ann = pick(/announce.*\.json$/i); if (ann) { params.announcement = JSON.parse(ann.text); sources.push(ann.source); }
        const firms = pick(/firm.*\.json$/i); if (firms) { params.counsel_firms = JSON.parse(firms.text); sources.push(firms.source); }
        const cadd = pick(/counsel.*\.txt$/i); if (cadd) { params.counsel_add = Object.fromEntries(B.parseAccountList(cadd.text)); sources.push(cadd.source); }
      } catch (e) { return { ok: false, error: 'attachment_unreadable', detail: `an attached file is not valid: ${e.message}` }; }
      if (ctx.dryRun) return { ok: true, dry_run: true, would: `record the ${input.year} batch inputs (${Object.keys(params).join(', ')})` };
      const r = await SR.saveConfig(ctx.supabase, { community_id: c.id, fiscal_year: Number(input.year), params, note: sources.length ? `from ${sources.join('; ')}` : null, by: amandaBy(ctx) });
      return { ok: true, config_id: r.config.id, superseded: r.superseded, inputs: Object.keys(params), files: sources };
    },
  },
  satisfy_statement_hold_requirement: {
    def: { name: 'satisfy_statement_hold_requirement', description: 'Record the evidence for one release requirement of a statement mailing hold (for example the address-change audit on the owner contact, Kat\'s balance verification, the rebuilt statement run). The database checks the evidence exists, concerns that lot and matches the requirement. Satisfying every requirement does NOT release the hold: the owner releases it himself.', input_schema: { type: 'object', properties: { requirement_id: { type: 'string' }, evidence_type: { type: 'string' }, evidence_id: { type: 'string' } }, required: ['requirement_id', 'evidence_type', 'evidence_id'] } },
    write: true,
    async run(ctx, input) {
      const SR = require('../statements/statement_runs');
      if (!/^[0-9a-f-]{36}$/i.test(String(input.requirement_id || ''))) return { ok: false, error: 'requirement_id_required' };
      if (ctx.dryRun) return { ok: true, dry_run: true, would: `satisfy requirement ${input.requirement_id} with ${input.evidence_type} ${input.evidence_id}` };
      try { const r = await SR.satisfyRequirement(ctx.supabase, { requirement_id: input.requirement_id, evidence_type: input.evidence_type, evidence_id: input.evidence_id, by: amandaBy(ctx) }); return { ok: true, requirement_id: r.id, status: r.status }; }
      catch (e) { return { ok: false, error: e.code || 'requirement_refused', detail: e.message }; }
    },
  },
  record_statement_mailing_release: {
    def: { name: 'record_statement_mailing_release', description: 'Record that an association\'s statement run the OWNER APPROVED was handed to print and mail (vendor, date). Refused for a run he has not approved. Records only; it sends nothing.', input_schema: { type: 'object', properties: { run_id: { type: 'string' }, note: { type: 'string' } }, required: ['run_id', 'note'] } },
    write: true,
    async run(ctx, input) {
      const SR = require('../statements/statement_runs');
      if (!/^[0-9a-f-]{36}$/i.test(String(input.run_id || ''))) return { ok: false, error: 'run_id_required' };
      if (ctx.dryRun) return { ok: true, dry_run: true, would: `record the mailing release of run ${input.run_id}` };
      const r = await SR.releaseRun(ctx.supabase, { run_id: input.run_id, by: amandaBy(ctx), note: input.note });
      return { ok: true, run_id: r.id, released_at: r.released_at, records: { statement_run_ids: [r.id] } };
    },
  },
  // Reese reviews the recorded deed a statement hold names (Ed 2026-12-01, lib/home_sales/county_deed): the county record
  // is filed on the lot; a match releases a routine hold on her review as evidence; a discrepancy becomes an ownership
  // hold reserved for the owner. Always under Reese's own identity, whoever asked.
  review_recorded_deed: {
    def: { name: 'review_recorded_deed', description: 'Obtain and review the recorded deed a statement mailing hold names (Fort Bend County: the appraisal district roll record for the instrument; the clerk\'s deed image is not fetched automatically). Files the county record on the lot, compares the grantee and recording date with the trustEd owner, ownership period and contact, then: on a match releases a routine hold with the review as evidence; on a discrepancy reclassifies it to an ownership hold reserved for the owner; otherwise leaves it and reports why. Name the hold, or the association and account number.', input_schema: { type: 'object', properties: { hold_id: { type: 'string' }, community: { type: 'string' }, account_number: { type: 'string' }, instrument: { type: 'string' } } } },
    write: true,
    async run(ctx, input) {
      const CD = require('../home_sales/county_deed');
      let holdId = String(input.hold_id || '').trim();
      if (!/^[0-9a-f-]{36}$/i.test(holdId)) {
        const c = await communityFor(ctx, input.community); if (!c) return { ok: false, error: 'community_not_found', detail: 'Name the association (and the account number), or the hold.' };
        const acct = String(input.account_number || '').trim(); if (!acct) return { ok: false, error: 'account_required' };
        const { data, error } = await ctx.supabase.from('statement_mail_holds').select('id').eq('community_id', c.id).eq('account_number', acct).eq('status', 'active').limit(2);
        if (error) return toolFailure(error.message);
        if (!data || data.length !== 1) return { ok: false, error: 'hold_not_found', detail: `no single active hold on account ${acct} in that association` };
        holdId = data[0].id;
      }
      try {
        const r = await CD.reviewDeedHold(ctx.supabase, { hold_id: holdId, instrument: input.instrument || null, dryRun: !!ctx.dryRun });
        return { ok: true, ...r, records: { statement_mail_hold_ids: [holdId], library_document_ids: r.document ? [r.document.library_document_id] : [], audit_event_ids: r.audit_event_ids || [] } };
      } catch (e) { return { ok: false, error: e.code || 'review_failed', detail: e.message }; }
    },
  },
});

// Reese, the closing and ownership transfer specialist (Ed 2026-12-02): lib/team/reese_tools, each a thin adapter
// over the existing Home Sales, Check Receipts, objectives and teammate-send paths. Loaded lazily so the two modules
// can share helpers (toolFailure) without a load-order cycle.
for (const [name, tool] of Object.entries(require('./reese_tools').TOOLS)) {
  if (TOOLS[name]) throw new Error(`work tool ${name} defined twice`);
  TOOLS[name] = tool;
}

// Kat's homeowner charge requests (Ed 2026-12-02): lib/team/kat_charge_tools, thin adapters over the controlled runs,
// the interest presentation and Legal Invoice Review.
for (const [name, tool] of Object.entries(require('./kat_charge_tools').TOOLS)) {
  if (TOOLS[name]) throw new Error(`work tool ${name} defined twice`);
  TOOLS[name] = tool;
}

// Financial reporting history (Ed 2026-12-03): lib/team/statement_delivery_tools, read-only search of Bedrock's own records
// for delivered statements, the verified-delivery record, and Amanda's decision on the reviews it affects.
for (const [name, tool] of Object.entries(require('./statement_delivery_tools').TOOLS)) {
  if (TOOLS[name]) throw new Error(`work tool ${name} defined twice`);
  TOOLS[name] = tool;
}

// Delegation (Ed 2026-12-04): Amanda hands a transaction her tools cannot do to Kat or Emma and sees it through
// (lib/team/delegations; run by lib/team/owner_instructions, verified on the ledger).
for (const [name, tool] of Object.entries(require('./delegations').TOOLS)) {
  if (TOOLS[name]) throw new Error(`work tool ${name} defined twice`);
  TOOLS[name] = tool;
}

/** Tool definitions for these names. */
function defs(names) { return (names || []).filter((n) => TOOLS[n]).map((n) => TOOLS[n].def); }
function isWorkTool(name) { return Object.prototype.hasOwnProperty.call(TOOLS, name); }
async function runWorkTool(name, ctx, input) {
  const t = TOOLS[name];
  if (!t) return { ok: false, error: `unknown work tool ${name}` };
  try {
    const r = await t.run(ctx, input || {});
    // A statement hold, batch input or run changed: refresh Amanda's readiness report (debounced; Ed 2026-12-02).
    if (r && r.ok && !r.dry_run && /^(record|release|import|request|satisfy)_statement/.test(name) && ctx && ctx.supabase) {
      try { require('../statements/readiness').refreshSoon(ctx.supabase, `work tool ${name}`); } catch (_) { /* the oversight sweep refreshes it */ }
    }
    return r;
  } catch (e) { console.warn('[work_tools] failed', JSON.stringify({ tool: name, error: e.message })); return toolFailure(e.message); }
}

module.exports = { holdListText, attachedTextFiles, TOOLS, defs, isWorkTool, runWorkTool, attachedPdfs, toolFailure, billsByNumber, billNo };
