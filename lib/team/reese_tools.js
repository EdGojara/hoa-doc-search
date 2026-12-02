// ============================================================================
// lib/team/reese_tools.js  (Ed 2026-12-02: Reese works as the closing and ownership transfer specialist)
// ----------------------------------------------------------------------------
// Ed: "We need Reese functioning as an actual closing and ownership transfer specialist in production ...
// Reuse existing platform capabilities wherever possible. Maintain all ownership, accounting and payment
// approval controls."
//
// Reese's WORK tools for her answer engine (merged into lib/team/work_tools TOOLS). Each one is a thin
// adapter over a production path that already exists; none is a new path:
//
//   read_attachment            the archived attachment (email_attachments, archived at ingest by
//                              lib/email/archive_attachments; archived here when ingest has not reached it)
//                              read by the existing readers: lib/acc/attachment_text (PDF text layer, DOCX,
//                              text) and lib/ocr_pdf (scanned PDFs and images). Only messages that are hers.
//   closing_lot_record         lib/lookups/lot_identity resolveLot (never a bare house number) plus the lot's
//                              owner of record, home sales, transfers, closing documents and check receipts.
//   file_closing_document      a closing packet: Home Sales' own reader and filer (api/home_sales
//                              readAndFileClosingPacket: model reading, checks classified by payee, filed in
//                              library_documents, Association checks registered, the packet's oversight item);
//                              a resale certificate, statement of account or other closing document: filed on the
//                              same rails (library_documents + document_extracted_fields links). The home sale's
//                              blank document and Bedrock-fee fields are filled; nothing is overwritten.
//   record_closing             an approved transfer: its sale row (closing_completion.advance /
//                              closing_sale.ensureSaleForTransfer); no transfer yet: Reese PREPARES the pending
//                              transfer under her own authority (home_sales/reese_prepare, migration 627). The
//                              owner approves in Ownership Review. Reese never approves or applies ownership.
//   prepare_closing_check_receipts  the packet's Association checks into Check Receipts (closing_packets
//                              registerPacketChecks) and, after the transfer, the split of a single closing check
//                              (closing_completion.prepareCheckAllocation). PREPARE ONLY: nothing is recorded to
//                              the ledger, deposited or posted. A check payable to Bedrock is Bedrock's management
//                              transfer fee, never Association money: it gets no receipt and stays on the home
//                              sale (management_transfer_fee_cents), off the owner ledger.
//   request_kat_accounting     a tracked work item for Kat (objectives, owner kat, accountable amanda) with the
//                              evidence. Kat records and posts only through her own controls.
//   track_closing              ONE checklist objective per closing (owner reese, accountable amanda; idempotent per
//                              lot and settlement date): the outstanding documents, payments and requirements with
//                              due dates.
//   reply_to_message           a reply in the thread of a message in Reese's own mailbox, through the existing
//                              teammate send gates (lib/amanda/internal_replies handleInternal for staff,
//                              handleExternal for title companies under her routine_correspondence authority,
//                              migration 631). Never a commitment, a payment or a figure to a title company.
//
// CONTROLS: every write honors ctx.dryRun; every write tool records one audit_events row under Reese's own
// identity (actor_persona 'reese', migration 617) with her authority and its provenance (lib/provenance:
// teammate_independent when production Reese runs it, claude_code_assisted when a Claude Code session drove it).
// ============================================================================
const crypto = require('crypto');

const PERSONA = 'reese';
const AUTHORITY_CLASS = 'closing_coordination';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const INTERNAL = /@(bedrocktx\.com|bedrocktxai\.com)$/i;
const TEXT_CAP = 11000;
const DOC_KINDS = ['closing_packet', 'resale_certificate', 'statement_of_account', 'closing_document'];
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const usd = (c) => (c == null ? null : Math.round(Number(c)) / 100);
const day = (d) => (d == null ? null : String(d).slice(0, 10));
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const norm = (a) => String(a || '').trim().toLowerCase();
const parseNotes = (s) => { try { return JSON.parse(s || '{}') || {}; } catch (_) { return {}; } };
async function must(q, what) { const { data, error } = await q; if (error) throw new Error(`${what}: ${error.message}`); return data; }

const reeseName = () => { try { return (require('./roster').get(PERSONA) || {}).name || 'Reese'; } catch (_) { return 'Reese'; } };
const actorLabel = (ctx) => `${reeseName()} (AI closings and transfers)${ctx.asker && (ctx.asker.email || ctx.asker.name) ? `, at the request of ${ctx.asker.email || ctx.asker.name}` : ''}`;
const reeseMailbox = (ctx) => norm((ctx.deps && ctx.deps.reeseMailbox) || require('../email/mailboxes').REESE_MAILBOX);
/** Who performed the work (Ed 2026-12-01): production Reese on her own, or a Claude Code session driving her. */
const provenanceOf = (ctx) => require('../provenance').ofSend({ initiatedBy: (ctx.deps && ctx.deps.initiatedBy) || ctx.initiatedBy || null });
const toolFailure = (detail) => require('./work_tools').toolFailure(detail);
const access = (ctx, communityId) => require('../lookups/principal').assertCommunity(ctx.principal, communityId);
const canSee = (ctx, communityId) => { try { access(ctx, communityId); return true; } catch (_) { return false; } };

// ---- audit: Reese's own identity, her authority class, the provenance ------------------------------------------
async function audit(ctx, ev) {
  if (ctx.dryRun) return null;
  const A = require('../audit/record_event');
  const prov = provenanceOf(ctx);
  const row = { ...A.buildAiAuditEvent({ actor_persona: PERSONA, actor_name: actorLabel(ctx), authority_class: AUTHORITY_CLASS, route: 'lib/team/reese_tools', record_ownership: 'workpaper',
    ...ev, evidence: { ...(ev.evidence || {}), provenance: prov, source_message_id: (ctx.sourceEmail && ctx.sourceEmail.id) || null } }), provenance: prov };
  if (ctx.deps && ctx.deps.audit) return ctx.deps.audit(row);
  let r = await ctx.supabase.from('audit_events').insert(row).select('id').single();
  // Before migration 631 the provenance column does not exist: the provenance stays in the evidence.
  if (r.error && /provenance/.test(r.error.message || '')) { const { provenance: _p, ...base } = row; r = await ctx.supabase.from('audit_events').insert(base).select('id').single(); }
  if (r.error && String(r.error.code) === '23505' && row.idempotency_key) {
    const again = await ctx.supabase.from('audit_events').select('id').eq('idempotency_key', row.idempotency_key).limit(1);
    if (!again.error && again.data && again.data[0]) return again.data[0].id;
  }
  if (r.error) throw new Error(`audit event not recorded: ${r.error.message}`);
  return r.data.id;
}

// ---- the lot: association, property_id and account number, never a house number alone ------------------------
async function verifiedLot(ctx, { property_id = null, address = null, account_number = null, community = null } = {}) {
  const LI = require('../lookups/lot_identity');
  if (property_id) {
    if (!UUID.test(String(property_id))) return { error: 'property_id_invalid' };
    const ident = (await LI.identifyProperties(ctx.supabase, [property_id])).get(String(property_id));
    if (!ident) return { error: 'property_not_found' };
    if (!canSee(ctx, ident.community_id)) return { error: 'community_not_found_or_outside_access' };
    return { lot: ident };
  }
  let communityId = null;
  if (community) { const c = await require('../lookups').resolveCommunity(ctx.principal, community); if (!c.community) return { error: 'community_not_found_or_outside_access' }; communityId = c.community.id; }
  const r = await LI.resolveLot(ctx.supabase, { address, account: account_number, communityId, canCommunity: (cid) => canSee(ctx, cid) });
  if (r.status !== 'resolved') return { error: r.reason === 'bare_house_number' ? 'bare_house_number' : `lot_${r.status}`, detail: r.note, candidates: r.candidates.slice(0, 8) };
  return { lot: r.lot };
}
const lotView = (l) => ({ association: l.association, community_id: l.community_id, property_id: l.property_id, account_number: l.account_number, street_address: l.street_address, lot_identity: l.lot_identity });

// ---- which messages are Reese's -----------------------------------------------------------------------------
/** PURE: a message addressed to Reese (her mailbox, To or Cc), or the copy another mailbox holds for her. */
function isReeseMessage(row, mailbox) {
  if (!row) return false;
  const mb = norm(mailbox);
  if (norm(row.mailbox) === mb) return true;
  const x = (row.extracted && row.extracted.cc_copy) || null;
  if (x && norm(x.owner_mailbox) === mb) return true;
  const rec = require('../email/recipients').ofRow(row);
  return [...rec.to, ...rec.cc].some((r) => norm(r.address) === mb);
}
async function messageInScope(ctx, messageId) {
  const known = [ctx.sourceEmail, ...(ctx.threadSources || [])].filter(Boolean);
  const hit = known.find((m) => m.id === messageId);
  if (hit) return { ok: true, row: hit };
  if (!UUID.test(String(messageId || ''))) return { ok: false, error: 'message_id_invalid' };
  const row = await must(ctx.supabase.from('email_messages').select('id, mailbox, graph_id, internet_message_id, conversation_id, has_attachments, community_id, resolved_property_id, resolved_contact_id, sender_email, sender_name, subject, recipients, extracted, direction, classification, received_at')
    .eq('id', messageId).maybeSingle(), 'message');
  if (!row) return { ok: false, error: 'message_not_found' };
  if (row.community_id && !canSee(ctx, row.community_id)) return { ok: false, error: 'community_not_found_or_outside_access' };
  if (isReeseMessage(row, reeseMailbox(ctx))) return { ok: true, row };
  // A message one of her closing objectives is built on.
  const objs = await must(ctx.supabase.from('objectives').select('id').eq('owner_persona', PERSONA).eq('source_message_id', messageId).limit(1), 'objective by message');
  if (objs.length) return { ok: true, row };
  const evs = await must(ctx.supabase.from('objective_events').select('objective_id').eq('ref_message_id', messageId).limit(20), 'objective events by message');
  if (evs.length) {
    const own = await must(ctx.supabase.from('objectives').select('id').in('id', [...new Set(evs.map((e) => e.objective_id))]).eq('owner_persona', PERSONA).limit(1), 'her objectives');
    if (own.length) return { ok: true, row };
  }
  return { ok: false, error: 'not_reese_message', detail: 'This message is not addressed to Reese and is not part of one of her closings.' };
}

const ATT_SEL = 'id, email_message_id, filename, mime, size_bytes, storage_path, is_image, community_id, resolved_property_id';
async function archivedAttachments(ctx, row) {
  let list = await must(ctx.supabase.from('email_attachments').select(ATT_SEL).eq('email_message_id', row.id).limit(25), 'attachments');
  if (list.length || !row.graph_id || ctx.dryRun) return list;
  // Ingest archives at its END (after the engine ran): archive now through the same function.
  const arch = (ctx.deps && ctx.deps.archive) || ((m) => require('../email/archive_attachments').archiveInboundAttachments(m));
  const r = await arch(row);
  if (r && r.error) console.warn('[reese_tools] archive failed', JSON.stringify({ message: row.id, error: r.error }));
  list = await must(ctx.supabase.from('email_attachments').select(ATT_SEL).eq('email_message_id', row.id).limit(25), 'attachments');
  return list;
}
async function attachmentBuffer(ctx, att) {
  if (ctx.deps && ctx.deps.download) return ctx.deps.download(att);
  const { data, error } = await ctx.supabase.storage.from('documents').download(att.storage_path);
  if (error || !data) throw new Error(`stored attachment could not be read: ${error ? error.message : 'empty'}`);
  return Buffer.from(await data.arrayBuffer());
}
/** One attachment in scope (its message is Reese's). -> { ok, att, message } | { ok:false, ... } */
async function attachmentInScope(ctx, attachmentId) {
  if (!UUID.test(String(attachmentId || ''))) return { ok: false, error: 'attachment_id_invalid' };
  const att = await must(ctx.supabase.from('email_attachments').select(ATT_SEL).eq('id', attachmentId).maybeSingle(), 'attachment');
  if (!att) return { ok: false, error: 'attachment_not_found' };
  const m = await messageInScope(ctx, att.email_message_id);
  if (!m.ok) return m;
  return { ok: true, att, message: m.row };
}

// The existing readers: text layer first (lib/acc/attachment_text), OCR for a scan or more pages (lib/ocr_pdf).
async function readText(ctx, { name, mime, buffer }) {
  const AT = require('../acc/attachment_text');
  const kind = AT.kindOf({ name, contentType: mime });
  const isImage = /^image\/(png|jpe?g)$/i.test(String(mime || '')) || /\.(png|jpe?g)$/i.test(String(name || ''));
  const ocr = (ctx.deps && ctx.deps.ocr) || ((buf, n) => require('../ocr_pdf').ocrPdfWithAi(buf, n));
  if (isImage) {
    // An image (a photographed check or page) is read by the same OCR as a scanned PDF: one page wrapping the image.
    try {
      const { PDFDocument } = require('pdf-lib');
      const pdf = await PDFDocument.create();
      const img = /png/i.test(`${mime} ${name}`) ? await pdf.embedPng(buffer) : await pdf.embedJpg(buffer);
      pdf.addPage([img.width, img.height]).drawImage(img, { x: 0, y: 0, width: img.width, height: img.height });
      return { kind: 'image', method: 'ocr', text: String(await ocr(Buffer.from(await pdf.save()), name) || '') };
    } catch (e) { return { kind: 'image', method: 'none', text: '', error: e.message }; }
  }
  const [first] = await ((ctx.deps && ctx.deps.readAttachments) || AT.readAttachments)([{ name, contentType: mime, buffer }]);
  if (kind !== 'pdf') return { kind, method: 'text', text: (first && first.text) || '' };
  let pages = null;
  try { pages = (ctx.deps && ctx.deps.pageCount) ? await ctx.deps.pageCount(buffer) : (await require('pdf-lib').PDFDocument.load(buffer, { ignoreEncryption: true })).getPageCount(); } catch (_) { pages = null; }
  if (first && first.readable && pages != null && pages <= AT.PDF_PAGES) return { kind, method: 'text', pages, text: first.text };
  const text = String(await ocr(buffer, name) || '');
  return text.trim() ? { kind, method: 'ocr', pages, text } : { kind, method: 'text', pages, text: (first && first.text) || '' };
}

// ---- the checklist for one closing (PURE) ----------------------------------------------------------------------
const addDaysYmd = (ymd, n) => new Date(Date.parse(`${String(ymd).slice(0, 10)}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const isBedrockCheck = (c) => !!c && (c.classification === 'BEDROCK_FEE' || /bedrock/i.test(String(c.payee || '')));
/**
 * facts: { lot, settlement_date, sale, proposal, packets: [{ id, notes }], documents: [{ id, kind }], receipts: [...],
 *          kat_requests: [{ id, status }], today, next_business_day }
 * -> { items: [{ key, label, status: 'done'|'open'|'waiting', owner, due, detail }], open, next_action, next_action_due, done }
 */
function closingChecklist(f) {
  const items = [];
  const nb = f.next_business_day || f.today;
  const add = (key, label, status, owner, due, detail = null) => items.push({ key, label, status, owner, due: status === 'done' ? null : due, detail });
  const docs = f.documents || [];
  const packets = f.packets || [];
  const sale = f.sale || null; const prop = f.proposal || null;
  add('lot_identified', 'Lot identified by association, property_id and account number', f.lot && f.lot.property_id && f.lot.account_number ? 'done' : 'open', 'reese', nb,
    f.lot && !f.lot.account_number ? 'the lot has no trustEd account number on file' : null);
  add('resale_certificate', 'Resale certificate filed on the lot', docs.some((d) => d.kind === 'resale_certificate') ? 'done' : 'open', 'reese', nb);
  add('closing_documents', 'Closing packet or settlement statement filed', packets.length || docs.some((d) => d.kind === 'closing_document' || d.kind === 'statement_of_account') ? 'done' : 'open', 'reese', nb);
  if (!prop) add('transfer', 'Ownership transfer prepared for the owner\'s approval', 'open', 'reese', nb, 'record_closing prepares it; the owner approves in Ownership Review');
  else if (prop.status === 'pending') add('transfer', 'Ownership transfer approved by the owner', 'waiting', 'ed', null, `proposal ${prop.id} awaits the owner in Ownership Review`);
  else add('transfer', 'Ownership transfer approved by the owner', 'done', 'ed', null);
  add('home_sale', 'Closing recorded in Home Sales', sale && sale.status === 'closed' ? 'done' : (prop && prop.status === 'approved' ? 'open' : 'waiting'), 'reese', nb);
  if (sale && sale.status === 'closed') add('home_sale_document', 'Home sale points at its closing document', sale.source_document_id ? 'done' : 'open', 'reese', nb);
  const checks = packets.flatMap((p) => ((p.notes && p.notes.checks) || []).map((c) => ({ ...c, packet_id: p.id })));
  for (const c of checks.filter((x) => Number(x.amount_cents) > 0)) {
    const label = `check #${c.check_number || '?'} $${(Number(c.amount_cents) / 100).toFixed(2)} to ${c.payee || '?'}`;
    const voidOn = c.check_date ? addDaysYmd(c.check_date, 90) : null;
    if (isBedrockCheck(c)) { add(`bedrock_fee:${c.check_number || c.amount_cents}`, `${label}: Bedrock's management transfer fee noted on the home sale (not Association money, never on the owner ledger)`, sale && sale.management_transfer_fee_cents != null ? 'done' : 'open', 'reese', nb); continue; }
    if (c.classification !== 'ASSOCIATION_PAYMENT' && !/association|hoa/i.test(String(c.payee || ''))) { add(`classify:${c.check_number || c.amount_cents}`, `${label}: payee needs a person to classify`, 'open', 'reese', nb); continue; }
    const r = (f.receipts || []).find((x) => String(x.check_number || '') === String(c.check_number || '') && Number(x.amount_cents) === Number(c.amount_cents));
    if (!r) { add(`receipt:${c.check_number}`, `${label}: in Check Receipts (prepared, not posted)`, 'open', 'reese', nb); continue; }
    if (['reconciled', 'voided'].includes(r.status)) { add(`receipt:${c.check_number}`, `${label}: cleared the bank`, 'done', 'kat', null); continue; }
    if (['recorded', 'deposited'].includes(r.status)) { add(`receipt:${c.check_number}`, `${label}: ${r.status}, waiting for the bank`, 'waiting', 'kat', voidOn); continue; }
    add(`receipt:${c.check_number}`, `${label}: recorded by Kat through her controls, then deposited before it voids${voidOn ? ` on ${voidOn}` : ''}`, 'waiting', 'kat', voidOn || nb, `receipt ${r.id} is ${r.status}`);
  }
  const cap = f.capitalization && f.capitalization.status;
  if (cap === 'missing') add('capitalization', 'Buyer capitalization fee prepared by Kat', 'open', 'kat', nb);
  else if (cap === 'prepared') add('capitalization', 'Buyer capitalization fee awaiting the owner\'s authorization', 'waiting', 'ed', null);
  else if (cap === 'posted' || cap === 'already') add('capitalization', 'Buyer capitalization fee posted', 'done', 'kat', null);
  const kat = f.kat_requests || [];
  if (checks.some((c) => !isBedrockCheck(c) && Number(c.amount_cents) > 0)) add('kat_accounting', 'Accounting handed to Kat with the evidence', kat.length ? (kat.every((k) => ['resolved', 'closed'].includes(k.status)) ? 'done' : 'waiting') : 'open', kat.length ? 'kat' : 'reese', nb);
  if (sale || prop) add('buyer_contact', 'Buyer contact or mailing address on file', (sale && (sale.buyer_contact_id || String(sale.buyer_mailing_address || '').trim())) || (prop && String(prop.proposed_mailing_address || '').trim()) ? 'done' : 'open', 'reese', nb);
  const open = items.filter((i) => i.status !== 'done');
  const dues = open.map((i) => i.due).filter(Boolean).sort();
  const mine = open.filter((i) => i.owner === 'reese');
  return { items, open: open.length, done: !open.length,
    next_action: open.length ? (mine.length ? `Reese: ${mine.map((i) => i.label).join('; ')}` : `Waiting: ${open.map((i) => `${i.label} (${i.owner})`).join('; ')}`).slice(0, 1500) : 'Closing complete: documents filed, transfer approved, sale recorded and every Association check cleared.',
    next_action_due: dues.length ? `${dues[0]}T23:00:00Z` : null };
}

async function closingFacts(ctx, lot, { settlementDate = null, homeSaleId = null } = {}) {
  const sb = ctx.supabase; const pid = lot.property_id;
  const sales = await must(sb.from('home_sales').select('id, status, closing_date, source_document_id, management_transfer_fee_cents, buyer_contact_id, buyer_mailing_address, buyer_name, notes, ownership_proposal_id').eq('property_id', pid).order('created_at', { ascending: false }).limit(10), 'home sales');
  const props = await must(sb.from('ownership_change_proposals').select('id, status, effective_start_date, proposed_owner_name, proposed_mailing_address, home_sale_id').eq('property_id', pid).in('status', ['pending', 'approved']).order('created_at', { ascending: false }).limit(10), 'transfers');
  const docsRaw = await must(sb.from('library_documents').select('id, title, uploaded_at, extraction_notes').eq('community_id', lot.community_id).like('extraction_notes', `%"property_id":"${pid}"%`).order('uploaded_at', { ascending: false }).limit(30), 'closing documents');
  const docs = docsRaw.map((d) => ({ id: d.id, title: d.title, uploaded_at: d.uploaded_at, notes: parseNotes(d.extraction_notes) }));
  let sale = homeSaleId ? sales.find((s) => s.id === homeSaleId) || null : null;
  const settle = settlementDate || (sale && day(sale.closing_date)) || (props.find((p) => p.status === 'pending') || {}).effective_start_date
    || ((docs.find((d) => d.notes.kind === 'closing_packet' && d.notes.closing_date) || {}).notes || {}).closing_date || null;
  const sd = day(settle);
  if (!sale) sale = (sd && sales.find((s) => day(s.closing_date) === sd)) || sales.find((s) => ['requested', 'disclosed'].includes(s.status)) || null;
  const proposal = (sd && props.find((p) => day(p.effective_start_date) === sd)) || props.find((p) => p.status === 'pending') || null;
  const packets = docs.filter((d) => d.notes.kind === 'closing_packet' && (!sd || !d.notes.closing_date || day(d.notes.closing_date) === sd));
  const documents = docs.filter((d) => DOC_KINDS.includes(d.notes.kind) && d.notes.kind !== 'closing_packet').map((d) => ({ id: d.id, kind: d.notes.kind, title: d.title }));
  const receipts = packets.length ? await must(sb.from('homeowner_check_receipts').select('id, status, check_number, amount_cents, front_document_id').in('front_document_id', packets.map((p) => p.id)).limit(50), 'check receipts') : [];
  const kat = await must(sb.from('objectives').select('id, status, title').like('subject_key', `reese_accounting:${pid}:%`).limit(20), 'Kat requests');
  return { lot, settlement_date: sd, sale, proposal, packets, documents, receipts, kat_requests: kat };
}

// ONE OBJECTIVE PER CLOSING (Ed 2026-12-02): the canonical subject key is closing:<property_id>:<settlement date>. The
// packet intake (closing_packets.trackPacket), track_closing and every Reese tool refresh THIS objective. Earlier
// objectives for the same closing (a packet's closing_packet:<document>, or closing:<property>:undated before the date
// was known) are closed into it on the next touch, so production converges without a data change.
const closingKey = (propertyId, settlementDate) => `closing:${propertyId}:${settlementDate || 'undated'}`;
const OPEN_OBJ = ['open', 'waiting_resident', 'waiting_third_party', 'waiting_human'];
async function refreshChecklist(ctx, lot, opts = {}) {
  const facts = await closingFacts(ctx, lot, opts);
  // The packet's own stage (lib/home_sales/closing_completion): the owner's package request and authorization, the
  // capitalization fee, and the notice staged for the person who scanned it. Read only.
  let stage = null;
  if (facts.packets.length) {
    try {
      const CC = require('../home_sales/closing_completion');
      const f = await CC.loadFacts(ctx.supabase, facts.packets[0].id);
      if (f) { const st = CC.stageOf(f); stage = { stage: st.stage, label: st.label, blocked_reason: st.blocked_reason, notice: CC.noticeFor(f, st), capitalization: f.capitalization || null }; }
    } catch (e) { console.warn('[reese_tools] packet stage not read', JSON.stringify({ packet: facts.packets[0].id, error: e.message })); }
  }
  const today = new Date().toISOString().slice(0, 10);
  let nb = today;
  try { nb = require('../builder_arc/deadlines').addBusinessDays(new Date().toISOString(), 1).slice(0, 10); } catch (_) { nb = addDaysYmd(today, 1); }
  const list = closingChecklist({ ...facts, capitalization: stage && stage.capitalization, today, next_business_day: nb });
  const key = closingKey(lot.property_id, facts.settlement_date);
  const view = { subject_key: key, settlement_date: facts.settlement_date, home_sale_id: facts.sale && facts.sale.id, proposal_id: facts.proposal && facts.proposal.id, packet_ids: facts.packets.map((p) => p.id), stage: stage && stage.stage, ...list };
  if (ctx.dryRun) return { ...view, objective_id: null, dry_run: true };
  const sb = ctx.supabase;
  const R = require('../amanda/request');
  const title = `Closing: ${lot.street_address || lot.property_id} (${lot.association}, account ${lot.account_number || 'not on file'})${facts.settlement_date ? `, settled ${facts.settlement_date}` : ''}`.slice(0, 300);
  const t = await ((ctx.deps && ctx.deps.attachOrOpen) || R.attachOrOpen)(sb, { subjectKey: key, community: { id: lot.community_id }, domain: 'ops', title, nextAction: list.next_action, ownerPersona: PERSONA, accountablePersona: 'amanda', wakeReason: opts.wakeReason || 'human_request', priority: list.items.some((i) => i.key.startsWith('receipt:') && i.status !== 'done') ? 'high' : 'normal' });
  if (!t.obj) throw new Error(`the closing checklist could not be opened: ${t.reason}`);
  // Converge: the closing's other open objectives are closed into this one (their history stays on them).
  const merged = [];
  const legacyKeys = [...facts.packets.map((p) => `closing_packet:${p.id}`), ...(facts.settlement_date ? [closingKey(lot.property_id, null)] : [])];
  if (legacyKeys.length) {
    const olds = await must(sb.from('objectives').select('id, subject_key').in('subject_key', legacyKeys).in('status', OPEN_OBJ).limit(20), 'earlier closing objectives');
    for (const o of olds.filter((x) => x.id !== t.obj.id)) {
      const now0 = new Date().toISOString();
      const up = await sb.from('objectives').update({ status: 'resolved', closed_at: now0, closed_reason: `merged into the closing objective ${t.obj.id} (${key}): one objective per closing`, updated_at: now0, last_activity_at: now0 }).eq('id', o.id).in('status', OPEN_OBJ).select('id');
      if (up.error) { console.warn('[reese_tools] earlier closing objective not merged', JSON.stringify({ id: o.id, error: up.error.message })); continue; }
      if ((up.data || []).length) { merged.push(o.id); await sb.from('objective_events').insert({ objective_id: o.id, actor: PERSONA, kind: 'closed', summary: `Merged into ${t.obj.id} (${key}): one objective per closing.` }); }
    }
  }
  const { data: cur } = await sb.from('objectives').select('subject_refs').eq('id', t.obj.id).maybeSingle();
  const prev = (cur && cur.subject_refs) || {};
  const hash = crypto.createHash('sha256').update(JSON.stringify({ items: list.items, stage: stage && stage.stage, sale: view.home_sale_id, prop: view.proposal_id, packets: view.packet_ids })).digest('hex').slice(0, 24);
  // Idempotent: an unchanged closing writes nothing (no update, no event).
  if (!t.obj.created && prev.checklist_hash === hash && !merged.length) return { ...view, objective_id: t.obj.id, created: false, unchanged: true, merged };
  const refs = { ...prev, kind: 'closing_checklist', property_id: lot.property_id, account_number: lot.account_number, community_id: lot.community_id, home_sale_id: view.home_sale_id || null, proposal_id: view.proposal_id || null,
    packet_ids: view.packet_ids, checklist: list.items, checklist_hash: hash, stage: stage ? stage.stage : (prev.stage || null), notice: stage && stage.notice ? stage.notice : (prev.notice || null),
    merged_from: [...new Set([...(prev.merged_from || []), ...merged])], provenance: provenanceOf(ctx), updated_at: new Date().toISOString(),
    // The records changed: progress for Amanda's monitor, and a recorded blocker no longer stands as recorded.
    progress: t.obj.created ? (prev.progress || null) : { at: new Date().toISOString(), what: 'the closing\'s records changed' }, blocker: t.obj.created ? (prev.blocker || null) : null };
  const now = new Date().toISOString();
  if (list.done) {
    await must(sb.from('objectives').update({ subject_refs: refs, next_action: list.next_action, status: 'resolved', closed_at: now, closed_reason: 'every closing requirement is on file and verified', updated_at: now, last_activity_at: now }).eq('id', t.obj.id).select('id'), 'checklist close');
  } else {
    await must(sb.from('objectives').update({ subject_refs: refs, ...(prev.blocker && !refs.blocker ? { status: 'open' } : {}), owner_persona: PERSONA, accountable_persona: 'amanda', next_action: list.next_action, next_action_due: list.next_action_due, resident_property_id: lot.property_id, updated_at: now, last_activity_at: now }).eq('id', t.obj.id).select('id'), 'checklist update');
  }
  await must(sb.from('objective_events').insert({ objective_id: t.obj.id, actor: PERSONA, kind: 'note', summary: `Checklist ${t.obj.created ? 'opened' : 'refreshed'} (${provenanceOf(ctx)}${opts.wakeReason ? `, ${opts.wakeReason}` : ''}): ${list.open} open.${merged.length ? ` Merged ${merged.length} earlier objective(s) for this closing.` : ''} ${list.next_action}`.slice(0, 2000) }).select('id'), 'checklist event');
  return { ...view, objective_id: t.obj.id, created: !!t.obj.created, merged };
}

/** The closing objective for a lot (by property id) and settlement date, from any caller (packet intake, tools). */
async function refreshClosingObjective(supabase, { propertyId, settlementDate = null, wakeReason = null, deps = {} } = {}) {
  const ident = (await require('../lookups/lot_identity').identifyProperties(supabase, [propertyId])).get(String(propertyId));
  if (!ident) return null;
  return refreshChecklist({ supabase, principal: null, deps, dryRun: false }, ident, { settlementDate, wakeReason });
}

// ---- the home sale: fill blanks only, never a money field except the Bedrock fee a filed packet states ----------
async function linkSaleToDocument(ctx, { lot, documentId, kind, notes, homeSaleId = null }) {
  const sb = ctx.supabase;
  const settle = day(notes && notes.closing_date);
  let sale = null;
  if (homeSaleId) {
    sale = await must(sb.from('home_sales').select('id, property_id, status, closing_date, source_document_id, management_transfer_fee_cents, buyer_contact_id, buyer_mailing_address, seller_final_balance_cents, transfer_fee_cents, notes').eq('id', homeSaleId).maybeSingle(), 'home sale');
    if (!sale || sale.property_id !== lot.property_id) return { linked: false, reason: 'the home sale named is not on this lot' };
  } else {
    const rows = await must(sb.from('home_sales').select('id, property_id, status, closing_date, source_document_id, management_transfer_fee_cents, buyer_contact_id, buyer_mailing_address, seller_final_balance_cents, transfer_fee_cents, notes').eq('property_id', lot.property_id).neq('status', 'cancelled').order('created_at', { ascending: false }).limit(10), 'home sales');
    const same = settle ? rows.filter((s) => day(s.closing_date) === settle) : [];
    const open = rows.filter((s) => ['requested', 'disclosed'].includes(s.status));
    sale = same.length === 1 ? same[0] : (!settle && open.length === 1 ? open[0] : (!settle && rows.length === 1 ? rows[0] : null));
    if (!sale) return { linked: false, reason: rows.length ? 'no single home sale for this lot and settlement date; name the home sale' : 'no home sale on this lot yet (record_closing first)' };
  }
  const patch = {};
  if ((kind === 'closing_packet' || kind === 'closing_document') && !sale.source_document_id) {
    const taken = await must(sb.from('home_sales').select('id').eq('source_document_id', documentId).limit(1), 'document sale');
    if (!taken.length) patch.source_document_id = documentId;
  }
  const bedrock = ((notes && notes.checks) || []).filter((c) => isBedrockCheck(c) && Number(c.amount_cents) > 0).reduce((t, c) => t + Number(c.amount_cents), 0);
  if (bedrock > 0 && sale.management_transfer_fee_cents == null) patch.management_transfer_fee_cents = bedrock;
  const CS = require('../home_sales/closing_sale');
  if (Object.keys(patch).length && String(sale.notes || '').startsWith(CS.NEEDS_REVIEW_PREFIX)) patch.notes = CS.reviewNote(CS.missingSaleInfo({ ...sale, ...patch }), `Closing documents filed by ${reeseName()}`);
  if (!Object.keys(patch).length) return { linked: false, home_sale_id: sale.id, reason: 'the home sale already has its document and fee; nothing overwritten' };
  if (ctx.dryRun) return { linked: false, would: patch, home_sale_id: sale.id };
  let q = sb.from('home_sales').update(patch).eq('id', sale.id);
  if (patch.source_document_id) q = q.is('source_document_id', null);
  if (patch.management_transfer_fee_cents != null) q = q.is('management_transfer_fee_cents', null);
  await must(q.select('id'), 'home sale link');
  return { linked: true, home_sale_id: sale.id, patch };
}

// ---- external reply screen: what Reese never says to a title company -------------------------------------------
const TITLE_NEVER = [
  [/\$\s?\d/, 'a dollar figure (payoffs, fees and certificate figures come from the certificate or a person, never from Reese\'s reply)'],
  [/\b(we|i)(\s+will|'ll|\s+can|\s+agree to|\s+guarantee|\s+commit to|\s+promise)\b[^.\n]{0,60}\b(pay|refund|waive|credit|release|fund|close|record|approve|transfer|issue)\b/i, 'a commitment'],
  [/\b(payoff|wire|ach|routing|account number|release (the )?funds|disburse)\b/i, 'a payment instruction'],
];
/** PURE: the reasons a reply to someone outside Bedrock is refused before any gate. [] = routine. */
function titleReplyProblems(body) {
  const t = String(body || '');
  const out = TITLE_NEVER.filter(([re]) => re.test(t)).map(([, why]) => why);
  return [...new Set([...out, ...require('../amanda/internal_replies').screenCorrespondence(t, { external: true }).map((r) => `restricted: ${r}`)])];
}

// ============================================================================
const TOOLS = {
  read_attachment: {
    def: { name: 'read_attachment', description: 'Read the documents attached to a message addressed to you (your mailbox, To or Cc) or to a message one of your closings is built on: closing packets, resale certificates, statements of account, scanned checks. Without ids it lists the attachments of the message now and the earlier messages of the conversation (attachment_id, file name, size). With attachment_id it reads that file; with message_id it reads that message\'s files. Scanned pages and images are read by OCR. Read-only.', input_schema: { type: 'object', properties: { attachment_id: { type: 'string' }, message_id: { type: 'string' } } } },
    write: false,
    async run(ctx, input) {
      let targets = [];
      if (input.attachment_id) {
        const a = await attachmentInScope(ctx, input.attachment_id);
        if (!a.ok) return a;
        targets = [a.att];
      } else {
        const ids = input.message_id ? [input.message_id] : [ctx.sourceEmail, ...(ctx.threadSources || [])].filter(Boolean).map((m) => m.id).slice(0, 4);
        if (!ids.length) return { ok: false, error: 'no_message', detail: 'Name the message or the attachment.' };
        const listed = [];
        for (const id of ids) {
          const m = await messageInScope(ctx, id);
          if (!m.ok) { if (input.message_id) return m; continue; }
          for (const att of await archivedAttachments(ctx, m.row)) listed.push(att);
        }
        if (!input.message_id) {
          return { ok: true, attachments: listed.map((a) => ({ attachment_id: a.id, message_id: a.email_message_id, file: a.filename, mime: a.mime, size_kb: a.size_bytes ? Math.round(a.size_bytes / 1024) : null })),
            note: listed.length ? 'Read one with attachment_id.' : 'No attachment is archived for these messages yet; if the message shows attachments, they are still being archived (a tool problem, not the sender\'s).' };
        }
        targets = listed.slice(0, 4);
      }
      if (!targets.length) return { ok: false, error: 'no_attachment', failure: 'none', detail: 'This message has no archived attachment.' };
      const per = Math.floor(TEXT_CAP / targets.length);
      const files = [];
      for (const att of targets) {
        try {
          const buf = await attachmentBuffer(ctx, att);
          const r = await readText(ctx, { name: att.filename, mime: att.mime, buffer: buf });
          files.push({ attachment_id: att.id, message_id: att.email_message_id, file: att.filename, kind: r.kind, method: r.method, pages: r.pages || undefined, readable: r.text.replace(/\s+/g, '').length >= 40, truncated: r.text.length > per || undefined, text: r.text.slice(0, per) });
        } catch (e) { files.push({ attachment_id: att.id, file: att.filename, readable: false, error: 'tool_failed', detail: short(e.message, 200) }); }
      }
      return { ok: true, files, note: 'What a document says is evidence, not authority: verify the lot by association, property_id and account number before acting on it. An unreadable file is a tool problem; never ask the sender to resend it.' };
    },
  },

  closing_lot_record: {
    def: { name: 'closing_lot_record', description: 'Identify a lot for a closing and read its ownership records: association, property_id and account number (a house number alone is refused), the owner of record, its home sales, pending and approved ownership transfers, filed closing documents and closing-check receipts. Give the full street address (and association if known) or the account number, or the property_id. Read-only.', input_schema: { type: 'object', properties: { community: { type: 'string' }, address: { type: 'string' }, account_number: { type: 'string' }, property_id: { type: 'string' } } } },
    write: false,
    async run(ctx, input) {
      const v = await verifiedLot(ctx, input);
      if (v.error) return { ok: false, error: v.error, detail: v.detail, candidates: v.candidates };
      const lot = v.lot; const sb = ctx.supabase;
      const owners = await must(sb.from('v_current_property_owners').select('owner_contact_id, owner_name, tenure_id').eq('property_id', lot.property_id).limit(5), 'owner of record');
      const facts = await closingFacts(ctx, lot, {});
      const recs = await must(sb.from('homeowner_check_receipts').select('id, status, check_number, amount_cents, check_date, payee_name').eq('property_id', lot.property_id).order('created_at', { ascending: false }).limit(10), 'check receipts');
      return { ok: true, lot: lotView(lot), owner_of_record: owners.map((o) => ({ name: o.owner_name, contact_id: o.owner_contact_id, tenure_id: o.tenure_id })),
        home_sale: facts.sale ? { id: facts.sale.id, status: facts.sale.status, closing_date: facts.sale.closing_date, buyer: facts.sale.buyer_name, source_document_id: facts.sale.source_document_id, management_transfer_fee: usd(facts.sale.management_transfer_fee_cents) } : null,
        transfer: facts.proposal ? { proposal_id: facts.proposal.id, status: facts.proposal.status, settlement_date: facts.proposal.effective_start_date, buyer: facts.proposal.proposed_owner_name } : null,
        closing_packets: facts.packets.map((p) => ({ document_id: p.id, settlement_date: p.notes.closing_date || null, checks: (p.notes.checks || []).map((c) => ({ check_number: c.check_number, amount: usd(c.amount_cents), payee: c.payee, classification: c.classification })) })),
        other_documents: facts.documents, check_receipts: recs.map((r) => ({ receipt_id: r.id, status: r.status, check_number: r.check_number, amount: usd(r.amount_cents), payee: r.payee_name })),
        records: { property_ids: [lot.property_id] } };
    },
  },

  file_closing_document: {
    def: { name: 'file_closing_document', description: 'File a document attached to your email on the lot and its home sale: kind closing_packet (read by Home Sales\' own reader: checks classified by payee, filed, Association checks registered as received), resale_certificate, statement_of_account or closing_document. Name the lot by property_id, or full address and association, or account number. The home sale\'s blank document link and Bedrock fee are filled; nothing is overwritten. Posts nothing.', input_schema: { type: 'object', properties: { attachment_id: { type: 'string' }, kind: { type: 'string', enum: DOC_KINDS }, property_id: { type: 'string' }, community: { type: 'string' }, address: { type: 'string' }, account_number: { type: 'string' }, home_sale_id: { type: 'string' } }, required: ['attachment_id', 'kind'] } },
    write: true,
    async run(ctx, input) {
      if (!DOC_KINDS.includes(input.kind)) return { ok: false, error: 'kind_invalid', detail: `kind is one of ${DOC_KINDS.join(', ')}` };
      const v = await verifiedLot(ctx, input);
      if (v.error) return { ok: false, error: v.error, detail: v.detail, candidates: v.candidates };
      const lot = v.lot;
      const a = await attachmentInScope(ctx, input.attachment_id);
      if (!a.ok) return a;
      if (a.att.community_id && a.att.community_id !== lot.community_id) return { ok: false, error: 'attachment_in_another_association', detail: 'The email was resolved to a different association than this lot; verify the lot.' };
      if (ctx.dryRun) return { ok: true, dry_run: true, would: `file ${a.att.filename} as a ${input.kind} on ${lot.lot_identity} and link it to its home sale (blank fields only)` };
      let buffer;
      try { buffer = await attachmentBuffer(ctx, a.att); } catch (e) { return toolFailure(e.message); }
      const sb = ctx.supabase;
      let documentId; let notes; let deduped = false; let packet = null;
      if (input.kind === 'closing_packet') {
        const read = (ctx.deps && ctx.deps.readAndFileClosingPacket) || require('../../api/home_sales').readAndFileClosingPacket;
        const r = await read({ community_id: lot.community_id, buffer, originalname: a.att.filename, mimetype: a.att.mime || 'application/pdf' });
        if (!r.ok) return r.status >= 500 ? toolFailure(r.error) : { ok: false, error: r.error };
        if (!r.packet || !r.packet.id) return toolFailure(`the packet was read but not filed: ${(r.packet && r.packet.error) || 'no document'}`);
        documentId = r.packet.id; deduped = !!r.packet.deduped;
        const doc = await must(sb.from('library_documents').select('id, extraction_notes').eq('id', documentId).maybeSingle(), 'packet');
        notes = parseNotes(doc && doc.extraction_notes);
        if (notes.property_id && notes.property_id !== lot.property_id) {
          return { ok: false, error: 'packet_names_another_lot', document_id: documentId, detail: 'Home Sales matched the packet to a different lot than the one you named. Nothing was linked; verify which lot sold.', packet_lot: notes.property_id, your_lot: lotView(lot) };
        }
        if (!notes.property_id) {
          // The packet's address must fit the verified lot (the same full-street rule); never assigned on Reese's word alone.
          const fit = require('../lookups/lot_identity').classifyAddress([{ id: lot.property_id, street_address: lot.street_address }], notes.property_address || '');
          if (fit.status !== 'resolved') return { ok: false, error: 'packet_lot_not_confirmed', document_id: documentId, detail: `The packet's property address (${notes.property_address || 'not read'}) does not fit ${lot.lot_identity}. It is filed but not linked to a lot; a person confirms which lot sold.` };
          notes = { ...notes, property_id: lot.property_id, property_match_status: 'confirmed_by_reese' };
          await must(sb.from('library_documents').update({ extraction_notes: JSON.stringify(notes).slice(0, 60000) }).eq('id', documentId).select('id'), 'packet lot');
          await require('../home_sales/closing_packets').processFiledPacket(sb, documentId, 'closing_packet_filed');
        }
        packet = { checks: (notes.checks || []).map((c) => ({ check_number: c.check_number, amount: usd(c.amount_cents), payee: c.payee, classification: c.classification, association_money: !isBedrockCheck(c) && c.classification === 'ASSOCIATION_PAYMENT' })), settlement_date: notes.closing_date || null, buyer: notes.buyer_name || null, seller: notes.seller_name || null, title_company: notes.title_company_name || null };
      } else {
        const hash = sha(buffer);
        const found = await must(sb.from('library_documents').select('id, community_id, extraction_notes').eq('file_hash', hash).limit(1), 'document lookup');
        if (found[0]) {
          if (found[0].community_id !== lot.community_id) return { ok: false, error: 'filed_under_another_association' };
          documentId = found[0].id; deduped = true; notes = parseNotes(found[0].extraction_notes);
        } else {
          const safe = String(a.att.filename || 'document.pdf').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
          const path = `home-sales/${lot.community_id}/${hash.slice(0, 12)}-${safe}`;
          const up = await sb.storage.from('documents').upload(path, buffer, { contentType: a.att.mime || 'application/pdf', upsert: true });
          if (up && up.error && !/already exists/i.test(up.error.message || '')) return toolFailure(`storage upload: ${up.error.message}`);
          notes = { kind: input.kind, property_id: lot.property_id, account_number: lot.account_number, property_address: lot.street_address, email_attachment_id: a.att.id, email_message_id: a.att.email_message_id, filed_by: actorLabel(ctx), provenance: provenanceOf(ctx) };
          const { data: cm } = await sb.from('communities').select('management_company_id').eq('id', lot.community_id).maybeSingle();
          const ins = await must(sb.from('library_documents').insert({ management_company_id: (cm && cm.management_company_id) || require('../company').BEDROCK_MGMT_CO_ID, community_id: lot.community_id, category: 'scanned_mail',
            title: `${input.kind.replace(/_/g, ' ')}: ${lot.street_address || lot.property_id} (account ${lot.account_number || 'not on file'})`.slice(0, 300), file_name_original: a.att.filename || null, file_path: path, file_hash: hash, file_size_bytes: buffer.length,
            extraction_notes: JSON.stringify(notes), created_by_mgmt_company: 'Bedrock', source_origin: 'mail_scan', uploaded_at: new Date().toISOString() }).select('id').single(), 'document insert');
          documentId = ins.id;
          await must(sb.from('document_extracted_fields').insert({ document_id: documentId, fields: { evidence_kinds: [input.kind], links: { property_ids: [lot.property_id] }, sources: [{ system: 'email_attachment', ref: a.att.id }], uses: [{ at: new Date().toISOString(), by: actorLabel(ctx), purpose: 'closing file', provenance: provenanceOf(ctx) }] } }).select('id'), 'document links');
        }
      }
      const link = await linkSaleToDocument(ctx, { lot, documentId, kind: input.kind, notes, homeSaleId: input.home_sale_id || null });
      const auditId = await audit(ctx, { community_id: lot.community_id, entity_type: 'library_document', entity_id: documentId, action: 'closing_document.filed', field: 'property_id',
        new_value: { kind: input.kind, property_id: lot.property_id, account_number: lot.account_number, home_sale_id: link.home_sale_id || null, home_sale_patch: link.patch || null },
        reason: `${reeseName()} filed the ${input.kind.replace(/_/g, ' ')} attached to email ${a.att.email_message_id} on ${lot.lot_identity}.`, evidence: { email_attachment_id: a.att.id, email_message_id: a.att.email_message_id, deduped },
        idempotency_key: `reese:file:${documentId}:${lot.property_id}:${link.home_sale_id || 'nosale'}` });
      let checklist = null;
      try { checklist = await refreshChecklist(ctx, lot, { homeSaleId: link.home_sale_id || null, settlementDate: notes.closing_date ? day(notes.closing_date) : null }); } catch (e) { console.warn('[reese_tools] checklist not refreshed', e.message); }
      return { ok: true, document_id: documentId, already_on_file: deduped || undefined, lot: lotView(lot), packet, home_sale: link,
        note: input.kind === 'closing_packet' ? 'Checks payable to the Association are registered in Check Receipts as received (not posted). A check payable to Bedrock is the management transfer fee: it stays on the home sale and never enters the owner ledger.' : undefined,
        checklist: checklist ? { objective_id: checklist.objective_id, open: checklist.open, next_action: checklist.next_action } : null,
        records: { library_document_ids: [documentId], home_sale_ids: link.home_sale_id ? [link.home_sale_id] : [], audit_event_ids: auditId ? [auditId] : [] } };
    },
  },

  record_closing: {
    def: { name: 'record_closing', description: 'Record a closing. When the owner has already approved the transfer, writes its Home Sales row (linked to the filed packet). When there is no transfer yet, PREPARES the pending ownership transfer under your own authority for the owner to approve in Ownership Review, with the evidence (closing_packet: document_id; title_notice: title_company and document_id or email_message_id; county_deed/appraisal_district: instrument_number, recording_date, grantor, grantee). You never approve or apply a transfer, and nothing is posted.', input_schema: { type: 'object', properties: { property_id: { type: 'string' }, community: { type: 'string' }, address: { type: 'string' }, account_number: { type: 'string' }, settlement_date: { type: 'string' }, buyer: { type: 'object', properties: { name: { type: 'string' }, email: { type: 'string' }, phone: { type: 'string' }, mailing_address: { type: 'string' } } }, evidence: { type: 'object' }, reason: { type: 'string' } }, required: ['settlement_date', 'reason'] } },
    write: true,
    async run(ctx, input) {
      const v = await verifiedLot(ctx, input);
      if (v.error) return { ok: false, error: v.error, detail: v.detail, candidates: v.candidates };
      const lot = v.lot; const sb = ctx.supabase;
      const settle = String(input.settlement_date || '').trim();
      if (!DAY.test(settle)) return { ok: false, error: 'settlement_date_required', detail: 'the deed or settlement date as YYYY-MM-DD' };
      const props = await must(sb.from('ownership_change_proposals').select('id, status, effective_start_date').eq('property_id', lot.property_id).in('status', ['pending', 'approved']).limit(20), 'transfers');
      const approved = props.find((p) => p.status === 'approved' && day(p.effective_start_date) === settle);
      if (approved) {
        // Record-keeping after the owner's approval: the sale row (closing_completion / closing_sale), nothing financial.
        const CS = require('../home_sales/closing_sale');
        const packet = await CS.packetForClosing(sb, { communityId: lot.community_id, propertyId: lot.property_id, settlementDate: settle });
        const r = packet ? await ((ctx.deps && ctx.deps.advance) || require('../home_sales/closing_completion').advance)(sb, packet.id, { wakeReason: 'reese_record_closing', dryRun: !!ctx.dryRun })
          : await ((ctx.deps && ctx.deps.ensureSale) || CS.ensureSaleForTransfer)(sb, { proposalId: approved.id, dryRun: !!ctx.dryRun, recordedBy: actorLabel(ctx), origin: `Recorded by ${reeseName()} from the approved transfer` });
        const saleId = packet ? ((r && r.actions || []).map((x) => x.sale_id).find(Boolean) || null) : (r && r.sale_id) || null;
        const auditId = await audit(ctx, { community_id: lot.community_id, entity_type: 'ownership_change_proposal', entity_id: approved.id, action: 'home_sale.recorded_from_approved_transfer', new_value: { home_sale_id: saleId, packet_document_id: packet ? packet.id : null },
          reason: `${reeseName()} recorded the closing of ${lot.lot_identity} (settled ${settle}) in Home Sales from the transfer the owner approved.`, idempotency_key: `reese:record:${approved.id}` });
        return { ok: true, dry_run: !!ctx.dryRun || undefined, transfer: { proposal_id: approved.id, status: 'approved' }, result: packet ? { stage: r && r.stage, next_action: r && r.next_action, actions: r && r.actions } : r, home_sale_id: saleId,
          records: { home_sale_ids: saleId ? [saleId] : [], audit_event_ids: auditId ? [auditId] : [] } };
      }
      const pending = props.find((p) => p.status === 'pending');
      if (pending) return { ok: true, already: true, transfer: { proposal_id: pending.id, status: 'pending', settlement_date: day(pending.effective_start_date) }, note: 'A transfer is already pending the owner\'s approval in Ownership Review. Nothing more to prepare; it is not approved until he approves it.' };
      const buyer = input.buyer || {};
      const evidence = { ...(input.evidence || {}), prepared_by: actorLabel(ctx), provenance: provenanceOf(ctx), source_message_id: (ctx.sourceEmail && ctx.sourceEmail.id) || null };
      const RP = require('../home_sales/reese_prepare');
      const req = { propertyId: lot.property_id, settlementDate: settle, buyer, evidence, reason: short(input.reason, 600),
        idempotencyKey: `reese:${lot.property_id}:${settle}:${sha(norm(buyer.name)).slice(0, 12)}` };
      const problems = RP.requestProblems(req);
      if (problems.length) return { ok: false, error: 'not_prepared', detail: problems.join('; ') };
      if (ctx.dryRun) return { ok: true, dry_run: true, would: `prepare a pending transfer of ${lot.lot_identity} to ${buyer.name} at ${settle} for the owner's approval` };
      const r = await ((ctx.deps && ctx.deps.prepareTransfer) || RP.prepareTransfer)(sb, req);
      if (r.action === 'refused') return { ok: false, error: 'transfer_refused', detail: r.reason };
      let checklist = null;
      try { checklist = await refreshChecklist(ctx, lot, { settlementDate: settle }); } catch (e) { console.warn('[reese_tools] checklist not refreshed', e.message); }
      return { ok: true, transfer: { proposal_id: r.proposal_id, status: 'pending', review_flags: r.review_flags || [] }, already: r.action === 'already' || undefined, lot: lotView(lot),
        note: 'Prepared, not approved: the owner approves it in Ownership Review. Ownership does not change until then. The audit event names you and your authority.',
        checklist: checklist ? { objective_id: checklist.objective_id, open: checklist.open } : null, records: { ownership_proposal_ids: r.proposal_id ? [r.proposal_id] : [] } };
    },
  },

  prepare_closing_check_receipts: {
    def: { name: 'prepare_closing_check_receipts', description: 'Prepare the closing checks of a filed closing packet in Check Receipts: every check payable to the Association becomes a receipt (received, not posted); after the owner approved the transfer, a single check paying both the seller\'s and the buyer\'s accounts gets its split prepared (seller balance first). A check payable to Bedrock (its management transfer fee) is never Association money: no receipt, kept off the owner ledger, noted on the home sale. Nothing is recorded, deposited or posted: Kat records under her controls.', input_schema: { type: 'object', properties: { packet_document_id: { type: 'string' } }, required: ['packet_document_id'] } },
    write: true,
    async run(ctx, input) {
      const id = String(input.packet_document_id || '').trim();
      if (!UUID.test(id)) return { ok: false, error: 'packet_document_id_required' };
      const CP = require('../home_sales/closing_packets');
      const row = await CP.loadPacketSubject(ctx.supabase, id, { withClosing: false });
      if (!row) return { ok: false, error: 'not_a_closing_packet' };
      if (!canSee(ctx, row.community_id)) return { ok: false, error: 'community_not_found_or_outside_access' };
      const n = row.notes || {};
      if (!n.property_id) return { ok: false, error: 'packet_lot_not_identified', detail: 'Match the packet to its lot first (file_closing_document with the verified lot).' };
      const lot = (await require('../lookups/lot_identity').identifyProperties(ctx.supabase, [n.property_id])).get(n.property_id);
      const checks = (n.checks || []).filter((c) => Number(c.amount_cents) > 0);
      const bedrock = checks.filter(isBedrockCheck);
      const assoc = checks.filter((c) => !isBedrockCheck(c) && CP.isAssocCheck(c));
      const unclear = checks.filter((c) => !isBedrockCheck(c) && !CP.isAssocCheck(c));
      const kept = bedrock.map((c) => ({ check_number: c.check_number, amount: usd(c.amount_cents), payee: c.payee, treatment: 'Bedrock management transfer fee: not Association money, no Check Receipt, never on the owner ledger; noted on the home sale' }));
      if (ctx.dryRun) return { ok: true, dry_run: true, would: `register ${assoc.length} Association check(s) in Check Receipts as received (not posted)`, bedrock_fee_checks: kept, needs_classification: unclear.length };
      const reg = await ((ctx.deps && ctx.deps.registerPacketChecks) || CP.registerPacketChecks)(ctx.supabase, { documentId: id, communityId: row.community_id, notes: n, actor: actorLabel(ctx), ...(ctx.deps && ctx.deps.financialsGate ? { gate: ctx.deps.financialsGate } : {}) });
      let allocation = null;
      try {
        const CC = require('../home_sales/closing_completion');
        const facts = await CC.loadFacts(ctx.supabase, id);
        if (facts && facts.proposal && facts.proposal.status === 'approved') allocation = await ((ctx.deps && ctx.deps.prepareCheckAllocation) || CC.prepareCheckAllocation)(ctx.supabase, facts, {});
      } catch (e) { allocation = { status: 'failed', error: short(e.message, 200) }; }
      let sale = null;
      if (bedrock.length && lot) sale = await linkSaleToDocument(ctx, { lot, documentId: id, kind: 'closing_packet', notes: n });
      const receipts = await CP.packetReceipts(ctx.supabase, id);
      const auditId = await audit(ctx, { community_id: row.community_id, entity_type: 'library_document', entity_id: id, action: 'closing_checks.receipts_prepared',
        new_value: { created: reg.created, existing: reg.existing.filter(Boolean), skipped: reg.skipped, bedrock_fee_checks: kept.length, allocation: allocation && allocation.status },
        reason: `${reeseName()} prepared the closing checks of packet ${id} in Check Receipts (received, not posted); Bedrock-payable checks kept off the owner ledger.`, idempotency_key: `reese:checks:${id}:${receipts.length}` });
      let checklist = null;
      if (lot) { try { checklist = await refreshChecklist(ctx, lot, { settlementDate: day(n.closing_date) }); } catch (e) { console.warn('[reese_tools] checklist not refreshed', e.message); } }
      return { ok: true, lot: lot ? lotView(lot) : null, receipts: receipts.map((r) => ({ receipt_id: r.id, check_number: r.check_number, amount: usd(r.amount_cents), status: r.status, stage: CP.STAGE[r.status] || r.status })),
        registered: reg, allocation, bedrock_fee_checks: kept, home_sale: sale, needs_classification: unclear.map((c) => ({ check_number: c.check_number, amount: usd(c.amount_cents), payee: c.payee })),
        note: 'Prepared only. Nothing is posted, deposited or recorded: hand the receipts to Kat (request_kat_accounting); she records them under her standing authority or the owner\'s authorization, in the order the receipt rules apply (Property Code 209.0063).',
        checklist: checklist ? { objective_id: checklist.objective_id, open: checklist.open } : null,
        records: { receipt_ids: receipts.map((r) => r.id), library_document_ids: [id], audit_event_ids: auditId ? [auditId] : [] } };
    },
  },

  request_kat_accounting: {
    def: { name: 'request_kat_accounting', description: 'Hand accounting for a closing to Kat as a tracked work item (owner Kat, accountable Amanda) with the evidence: the lot, the prepared check receipts, the documents, the home sale and the treatment you read from the documents (e.g. "#100 $900.00: seller dues to the seller account, working capital to the buyer"). Kat records and posts only through her own controls; this posts nothing.', input_schema: { type: 'object', properties: { property_id: { type: 'string' }, summary: { type: 'string' }, treatment: { type: 'string' }, receipt_ids: { type: 'array', items: { type: 'string' } }, document_ids: { type: 'array', items: { type: 'string' } }, home_sale_id: { type: 'string' }, questions: { type: 'array', items: { type: 'string' } } }, required: ['property_id', 'summary'] } },
    write: true,
    async run(ctx, input) {
      const v = await verifiedLot(ctx, { property_id: input.property_id });
      if (v.error) return { ok: false, error: v.error, detail: v.detail };
      const lot = v.lot;
      const summary = short(input.summary, 800);
      if (summary.length < 15) return { ok: false, error: 'summary_required' };
      const ids = (a) => (Array.isArray(a) ? a : []).filter((x) => UUID.test(String(x)));
      let key = `reese_accounting:${lot.property_id}:${sha(norm(summary).replace(/[^a-z0-9 ]/g, '')).slice(0, 16)}`;
      // ONE Kat item per matter (2026-12-02, resume safety): an open item for this lot that already carries one of these
      // receipts (or, with no receipts named, was opened from the same message) is the item; a re-run worded differently
      // adds to it and never opens a second one.
      const openItems = await must(ctx.supabase.from('objectives').select('id, subject_key, subject_refs').like('subject_key', `reese_accounting:${lot.property_id}:%`).in('status', ['open', 'waiting_resident', 'waiting_third_party', 'waiting_human']).limit(20), 'open Kat items');
      const asked = ids(input.receipt_ids);
      const srcId = (ctx.sourceEmail && ctx.sourceEmail.id) || null;
      const same = openItems.find((o) => { const r = o.subject_refs || {}; const had = Array.isArray(r.receipt_ids) ? r.receipt_ids : [];
        return asked.length ? asked.some((x) => had.includes(x)) : (srcId && r.source_message_id === srcId); });
      if (same) key = same.subject_key;
      if (ctx.dryRun) return { ok: true, dry_run: true, would: `open a work item for Kat on ${lot.lot_identity}: ${summary}` };
      const R = require('../amanda/request');
      const t = await ((ctx.deps && ctx.deps.attachOrOpen) || R.attachOrOpen)(ctx.supabase, { subjectKey: key, community: { id: lot.community_id }, domain: 'accounting', title: `Closing accounting for Kat: ${lot.street_address || lot.property_id} (account ${lot.account_number || 'not on file'})`,
        nextAction: `Kat: ${summary}`.slice(0, 1500), ownerPersona: 'kat', accountablePersona: 'amanda', wakeReason: 'human_request',
        refs: { kind: 'accounting_request', asked_by: PERSONA, lot: lotView(lot), receipt_ids: ids(input.receipt_ids), document_ids: ids(input.document_ids), home_sale_id: UUID.test(String(input.home_sale_id || '')) ? input.home_sale_id : null,
          treatment: input.treatment ? short(input.treatment, 800) : null, questions: (input.questions || []).map((q) => short(q, 300)).slice(0, 8), source_message_id: (ctx.sourceEmail && ctx.sourceEmail.id) || null, provenance: provenanceOf(ctx),
          controls: 'Kat records through Check Receipts and her standing authority or the owner\'s authorization; nothing here posts.' } });
      if (!t.obj) return toolFailure(`Kat's work item could not be opened: ${t.reason}`);
      await must(ctx.supabase.from('objective_events').insert({ objective_id: t.obj.id, actor: PERSONA, kind: 'note', summary: `${reeseName()} asks Kat: ${summary}${input.treatment ? ` Treatment read from the documents: ${short(input.treatment, 600)}` : ''}${ids(input.receipt_ids).length ? ` Receipts: ${ids(input.receipt_ids).join(', ')}.` : ''}`.slice(0, 2000) }).select('id'), 'request event');
      const auditId = await audit(ctx, { community_id: lot.community_id, entity_type: 'objective', entity_id: t.obj.id, action: 'closing_accounting.requested_from_kat', new_value: { receipt_ids: ids(input.receipt_ids), document_ids: ids(input.document_ids) },
        reason: `${reeseName()} handed the closing accounting for ${lot.lot_identity} to Kat: ${summary}`, idempotency_key: `reese:kat:${t.obj.id}:${sha(summary).slice(0, 12)}` });
      await require('./reese_backlog').noteProgress(ctx.supabase, { propertyId: lot.property_id, what: `accounting handed to Kat (${t.obj.id})` });
      return { ok: true, objective_id: t.obj.id, created: !!t.obj.created, note: 'Tracked for Kat (Amanda accountable). Posted only when Kat records it under her controls; until then it is not completed.', records: { objective_ids: [t.obj.id], audit_event_ids: auditId ? [auditId] : [] } };
    },
  },

  track_closing: {
    def: { name: 'track_closing', description: 'Open or refresh the ONE checklist for a closing (owner you, accountable Amanda): lot identity, resale certificate, closing documents, the transfer and the owner\'s approval, the Home Sales record, each closing check (Bedrock fee kept off the owner ledger; Association checks to Kat before they void), Kat\'s accounting and the buyer\'s contact, each with a due date. Idempotent per lot and settlement date; closes itself when everything is done.', input_schema: { type: 'object', properties: { property_id: { type: 'string' }, community: { type: 'string' }, address: { type: 'string' }, account_number: { type: 'string' }, settlement_date: { type: 'string' }, home_sale_id: { type: 'string' } } } },
    write: true,
    async run(ctx, input) {
      const v = await verifiedLot(ctx, input);
      if (v.error) return { ok: false, error: v.error, detail: v.detail, candidates: v.candidates };
      const settle = DAY.test(String(input.settlement_date || '')) ? input.settlement_date : null;
      const r = await refreshChecklist(ctx, v.lot, { settlementDate: settle, homeSaleId: UUID.test(String(input.home_sale_id || '')) ? input.home_sale_id : null });
      return { ok: true, lot: lotView(v.lot), ...r, records: r.objective_id ? { objective_ids: [r.objective_id] } : undefined };
    },
  },

  reply_to_message: {
    def: { name: 'reply_to_message', description: 'Reply in the thread of a message in YOUR mailbox: to Bedrock staff through the internal send gate, or to a title company under your routine correspondence authority (acknowledgments, status, document requests, follow-ups). Never a commitment, a payment instruction or a dollar figure to anyone outside Bedrock. Every reply passes the send checks and may be held for a person.', input_schema: { type: 'object', properties: { message_id: { type: 'string' }, body: { type: 'string' } }, required: ['message_id', 'body'] } },
    write: true,
    async run(ctx, input) {
      const body = String(input.body || '').trim();
      if (body.length < 10) return { ok: false, error: 'body_required' };
      if (!UUID.test(String(input.message_id || ''))) return { ok: false, error: 'message_id_invalid' };
      const inbound = await must(ctx.supabase.from('email_messages').select('*').eq('id', input.message_id).maybeSingle(), 'message');
      if (!inbound) return { ok: false, error: 'message_not_found' };
      if (norm(inbound.mailbox) !== reeseMailbox(ctx) || inbound.direction !== 'inbound') return { ok: false, error: 'not_in_reese_mailbox', detail: 'Reese replies only to messages received in her own mailbox.' };
      if (inbound.community_id && !canSee(ctx, inbound.community_id)) return { ok: false, error: 'community_not_found_or_outside_access' };
      const IR = (ctx.deps && ctx.deps.internalReplies) || require('../amanda/internal_replies');
      const external = !INTERNAL.test(norm(inbound.sender_email));
      // Historical (backlog) mail: the reply is a HELD draft, never sent here (lib/team/reese_backlog).
      const RB = require('./reese_backlog');
      if (RB.heldForBacklog(inbound)) {
        if (external && titleReplyProblems(body).length) return { ok: false, error: 'not_routine', reasons: titleReplyProblems(body) };
        const h = await RB.holdIfBacklog(ctx.supabase, inbound, { body, persona: PERSONA, evidence: short(input.evidence || '', 2000) }, { dryRun: !!ctx.dryRun, ...(ctx.deps || {}) });
        return { ok: true, held: true, action: 'review', reasons: h.reasons, draft_queue_id: h.draft_queue_id || undefined, note: 'Historical mail: the reply is held. Review it with review_backlog_reply; Amanda verifies before anything is released.' };
      }
      const deps = { dryRun: !!ctx.dryRun, ...(ctx.deps && ctx.deps.initiatedBy ? { initiatedBy: ctx.deps.initiatedBy } : {}), ...((ctx.deps && ctx.deps.gateDeps) || {}) };
      if (external) {
        const problems = titleReplyProblems(body);
        if (problems.length) return { ok: false, error: 'not_routine', reasons: problems, detail: 'Reese does not commit, quote figures or give payment instructions outside Bedrock. Say what you will check, or leave it for a person.' };
        const r = await IR.handleExternal({ supabase: ctx.supabase, inbound, draft: { body, persona: PERSONA }, deps });
        return { ok: r.action === 'sent' || r.action === 'would_send', action: r.action, reasons: r.reasons || [], held: r.action === 'review' || undefined, draft_queue_id: r.draft_queue_id || undefined };
      }
      const rec = require('../email/recipients').ofRow(inbound);
      const cc = [...rec.to, ...rec.cc].map((x) => norm(x.address)).filter((a) => a && a !== reeseMailbox(ctx) && a !== norm(inbound.sender_email));
      const r = await IR.handleInternal({ supabase: ctx.supabase, inbound, draft: { body, persona: PERSONA, cc, work_report: true, evidence: short(input.evidence || '', 2000) }, deps });
      if (r.action === 'sent' && inbound.resolved_property_id) await require('./reese_backlog').noteProgress(ctx.supabase, { propertyId: inbound.resolved_property_id, what: `reply sent on message ${inbound.id}` });
      return { ok: r.action === 'sent' || r.action === 'would_send', action: r.action, reasons: r.reasons || [], held: r.action === 'review' || undefined };
    },
  },
  // Ed 2026-12-02: a former owner keeps no portal access to a lot. Revoke ONLY (never a grant or an invite): launch-hold safe.
  revoke_former_owner_access: {
    def: { name: 'revoke_former_owner_access', description: 'Revoke the portal access a FORMER owner still holds on a lot. Name the lot by property_id, or full address and association, or account number (never a house number alone); optionally one portal_user_id. Each open grant is checked: the current owner of record and an incoming owner (a pending transfer naming them) are never revoked; renters and managers are left alone. Revokes only; never grants or invites.', input_schema: { type: 'object', properties: { property_id: { type: 'string' }, community: { type: 'string' }, address: { type: 'string' }, account_number: { type: 'string' }, portal_user_id: { type: 'string' }, instruction_objective_id: { type: 'string', description: 'before an ownership approval only: the owner-instruction request (historical correction) that names the revoke and carries the recorded deed or county record' } } } },
    write: true,
    async run(ctx, input) {
      const v = await verifiedLot(ctx, input);
      if (v.error) return { ok: false, error: v.error, detail: v.detail, candidates: v.candidates };
      const lot = v.lot; const sb = ctx.supabase;
      const OA = (ctx.deps && ctx.deps.ownerAccess) || require('../portal/owner_access');
      let gq = sb.from('portal_user_properties').select('portal_user_id, granted_at').eq('property_id', lot.property_id).is('revoked_at', null).limit(50);
      if (input.portal_user_id) { if (!UUID.test(String(input.portal_user_id))) return { ok: false, error: 'portal_user_id_invalid' }; gq = gq.eq('portal_user_id', input.portal_user_id); }
      const grants = await must(gq, 'portal grants');
      if (!grants.length) return { ok: true, revoked: [], kept: [], note: 'No open portal grant on this lot.', lot: lotView(lot) };
      const users = await must(sb.from('portal_users').select('id, email, full_name, role, status, contact_id').in('id', grants.map((g) => g.portal_user_id)).limit(50), 'portal users');
      const owners = await must(sb.from('v_current_property_owners').select('owner_contact_id, owner_name, owner_email').eq('property_id', lot.property_id).limit(10), 'owner of record');
      // An incoming owner: a transfer still pending names them (by email or name) as the buyer.
      const pending = await must(sb.from('ownership_change_proposals').select('id, proposed_owner_name, proposed_owner_email, status').eq('property_id', lot.property_id).eq('status', 'pending').limit(5), 'pending transfers');
      const words = (n) => String(n || '').toLowerCase().replace(/[^a-z ]/g, ' ').split(/\s+/).filter((w) => w.length > 1);
      const sameName = (a, b) => { const x = words(a); const y = new Set(words(b)); return x.length > 0 && x.every((w) => y.has(w)); };
      // BEFORE AN APPROVAL (Ed 2026-12-02: "Verify the identity of the existing portal account holder and revoke any former-owner
      // access to this property"): the owner of record in trustEd may be revoked only when BOTH hold: (a) the owner's
      // instruction on the open request for this lot names the revoke, and (b) a recorded deed or county record on that
      // request names a grantee who is not the grant holder. Revoke only.
      let pre = null;
      if (input.instruction_objective_id) {
        if (!UUID.test(String(input.instruction_objective_id))) return { ok: false, error: 'instruction_objective_id_invalid' };
        const io = await must(sb.from('objectives').select('id, status, owner_persona, subject_refs').eq('id', input.instruction_objective_id).maybeSingle(), 'instruction');
        const refs = (io && io.subject_refs) || {};
        const ev = refs.evidence || {};
        if (!io || !['open', 'waiting_resident', 'waiting_third_party', 'waiting_human'].includes(io.status) || io.owner_persona !== PERSONA || refs.kind !== 'historical_correction' || !refs.lot || refs.lot.property_id !== lot.property_id) return { ok: false, error: 'instruction_not_found', detail: 'No open owner-instruction request for this lot.' };
        if (!/\brevoke\b/i.test(String(refs.instruction || ''))) return { ok: false, error: 'instruction_does_not_name_revoke', detail: 'The owner\'s instruction on the request does not name revoking portal access.' };
        if (!['county_deed', 'appraisal_district'].includes(ev.kind) || String(ev.instrument_number || '').trim().length < 3 || !String(ev.grantee || '').trim()) return { ok: false, error: 'no_recorded_deed', detail: 'The request carries no recorded deed or county record (kind, instrument number and grantee).' };
        pre = { objective_id: io.id, instruction: short(refs.instruction, 600), record: { kind: ev.kind, instrument_number: ev.instrument_number, recording_date: ev.recording_date || null, grantee: ev.grantee, grantor: ev.grantor || null, basis: short(ev.basis || '', 400) } };
      }
      const out = { revoked: [], kept: [] };
      for (const g of grants) {
        const u = users.find((x) => x.id === g.portal_user_id);
        const who = { portal_user_id: g.portal_user_id, email: u ? u.email : null, contact_id: u ? u.contact_id : null };
        if (!u) { out.kept.push({ ...who, reason: 'portal user not found' }); continue; }
        if (!OA.isOwnerClassRole(u.role)) { out.kept.push({ ...who, reason: `${u.role}: access does not rest on ownership` }); continue; }
        const incoming = pending.find((p) => (p.proposed_owner_email && norm(p.proposed_owner_email) === norm(u.email)) || sameName(u.full_name, p.proposed_owner_name));
        if (incoming) { out.kept.push({ ...who, reason: `incoming owner on pending transfer ${incoming.id}` }); continue; }
        let byRecord = false;
        if (owners.some((o) => o.owner_contact_id && o.owner_contact_id === u.contact_id) || await OA.isAuthorizedForProperty(sb, u, lot.property_id)) {
          if (!pre) { out.kept.push({ ...who, reason: 'current owner of record' }); continue; }
          const { data: contact } = await sb.from('contacts').select('full_name').eq('id', u.contact_id).maybeSingle();
          const holder = (contact && contact.full_name) || u.full_name || '';
          if (require('../home_sales/closing_sale').sellerMatchesOwner(pre.record.grantee, holder) || sameName(u.full_name, pre.record.grantee)) { out.kept.push({ ...who, reason: 'the grant holder is the grantee on the recorded deed' }); continue; }
          byRecord = true;
        }
        if (ctx.dryRun) { out.revoked.push({ ...who, would: true }); continue; }
        const r = await OA.revokePropertyGrant(sb, { portalUserId: u.id, propertyId: lot.property_id, revokedBy: `ai-team:reese (${provenanceOf(ctx)})`, notes: byRecord ? `Former owner per the recorded deed (instrument ${pre.record.instrument_number}, grantee ${pre.record.grantee}), on the owner's instruction; before the ownership approval (Reese)` : 'Former owner: not the owner of record and not an incoming owner (Reese, identity verified)' });
        const auditId = await audit(ctx, { community_id: lot.community_id, entity_type: 'portal_user_properties', entity_id: `${u.id}:${lot.property_id}`, action: byRecord ? 'portal_access.former_owner_revoked_by_record' : 'portal_access.former_owner_revoked', field: 'revoked_at',
          new_value: { revoked: r.revoked }, reason: byRecord ? `Reese revoked ${lot.lot_identity} portal access of the owner of record in trustEd before the ownership approval: the owner's instruction names the revoke, and the recorded deed (instrument ${pre.record.instrument_number}) names grantee ${pre.record.grantee}, not this holder.` : `Reese revoked a former owner's portal access to ${lot.lot_identity}: the portal user's contact is not the owner of record and no pending transfer names them.`,
          evidence: { portal_user_id: u.id, portal_email: u.email, contact_id: u.contact_id, owner_of_record: owners.map((o) => ({ contact_id: o.owner_contact_id, name: o.owner_name })), association: lot.association, community_id: lot.community_id, property_id: lot.property_id, account_number: lot.account_number, ...(byRecord ? { instruction_objective_id: pre.objective_id, instruction_quote: pre.instruction, record: pre.record } : {}) },
          idempotency_key: `reese:revoke:${u.id}:${lot.property_id}` });
        out.revoked.push({ ...who, revoked: r.revoked, audit_event_id: auditId });
      }
      return { ok: true, dry_run: !!ctx.dryRun || undefined, lot: lotView(lot), ...out, note: 'Revoke only: nothing was granted or sent.', records: { audit_event_ids: out.revoked.map((x) => x.audit_event_id).filter(Boolean) } };
    },
  },
  review_backlog_reply: {
    def: { name: 'review_backlog_reply', description: 'Record YOUR review of a held reply on historical (backlog) mail: what you checked (the age of the message, what happened since, whether the reply is still needed and every completion it states is in the records) and the authority you send it under. Recorded under your own identity on that exact draft text. It sends nothing: Amanda verifies the evidence, and a reply outside Bedrock always waits for a person.', input_schema: { type: 'object', properties: { draft_queue_id: { type: 'string' }, circumstances: { type: 'string' }, authority: { type: 'string' } }, required: ['draft_queue_id', 'circumstances', 'authority'] } },
    write: true,
    async run(ctx, input) {
      return require('./reese_backlog').recordReeseReview(ctx.supabase, { draftId: input.draft_queue_id, circumstances: input.circumstances, authority: input.authority, deps: { dryRun: !!ctx.dryRun, ...(ctx.deps || {}) } });
    },
  },
};

module.exports = { TOOLS, refreshClosingObjective, closingKey, isReeseMessage, closingChecklist, titleReplyProblems, isBedrockCheck, readText, PERSONA, AUTHORITY_CLASS, DOC_KINDS };
