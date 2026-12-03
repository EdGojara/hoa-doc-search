// ============================================================================
// lib/team/closing_reply.js  (2026-12-02, Reese's replies to staff on a closing)
// ----------------------------------------------------------------------------
// Scar (12/2, held draft on 8022): Reese's reply to the title-coordinator contradicted its own evidence. It said:
//   - a check's allocation split "still needs a person to decide, since the memo does not state the split", but the
//     packet and the memo stated it (dues $450 + working capital $450);
//   - "the deed was already on file", but the document was the resale certificate and closing packet, filed that same day;
// and it was long, technical, showed raw system ids, and carried no Cc.
//
// The fix is the extract -> validate -> render rule (CLAUDE.md):
//   closingFacts       EXTRACT what the records say about the lot: each filed document's kind (from the record, never a
//                      guess) and when it was filed (the filing audit time, against the run and today), the closing's
//                      state, each check with its stated split (prepared allocation lines, else the check memo or the
//                      packet), Bedrock's fee check, Kat's item. Every fact carries its record id for the evidence only.
//   draftIssues        VALIDATE a draft against those facts, deterministically: a split called unknown or undecided when
//                      the records state it; a document type the records do not show; "already on file" for a document
//                      filed in this run or today; raw system ids (lib/email/staff_send_rules); too long for staff.
//   renderReply        RENDER the short, plain completion reply from the facts alone (about five lines).
// Reads are bounded (limit on every query). Nothing here writes.
// ============================================================================

const SR = require('../email/staff_send_rules');

const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const usd = (c) => `$${(Number(c || 0) / 100).toFixed(2)}`;
const ymd = (d) => (d ? String(d).slice(0, 10) : null);
// The calendar day in Central time (Bedrock's day): "filed today" means the same Central day as the reply.
const centralDay = (d) => { if (!d) return null; const t = new Date(d); if (Number.isNaN(t.getTime())) return null; return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(t); };
const parse = (s) => { try { return JSON.parse(s || 'null') || {}; } catch (_) { return {}; } };
async function must(q, what) { const { data, error } = await q; if (error) throw new Error(`${what}: ${error.message}`); return data; }
const isBedrockCheck = (c) => !!c && (c.classification === 'BEDROCK_FEE' || /bedrock/i.test(String(c.payee || c.payee_name || '')));

// ---- document types ---------------------------------------------------------
const TYPE_LABEL = { resale_certificate: 'resale certificate', closing_packet: 'closing packet', statement_of_account: 'statement of account', closing_document: 'closing documents', deed: 'deed' };
// The words a draft can use for a document type, and the record type each one means.
const TYPE_WORDS = [
  ['deed', /\b(warranty |special warranty |recorded )?deed\b(?! of trust)/i],
  ['resale_certificate', /\bresale cert(ificate)?s?\b/i],
  ['closing_packet', /\bclosing packet\b/i],
  ['statement_of_account', /\bstatement of account\b/i],
];
/** PURE: the record's own type for a filed document (its filing kind, the packet reader's document type, the title). */
// A document is called a DEED only when the filed document is only a deed (2026-12-02: a closing packet that contains a
// deed is "the closing packet"); a packet whose reading carries checks is a closing packet. senderTypes: the types the
// sender named for a document filed from their own message ("describe it the way the sender did").
function docTypes(row, notes, senderTypes = []) {
  const out = new Set();
  const kind = String(notes.kind || '').toLowerCase();
  if (TYPE_LABEL[kind] && kind !== 'closing_document') out.add(kind);
  if (Array.isArray(notes.checks) && notes.checks.length) out.add('closing_packet');
  const dt = String(notes.document_type || '').toLowerCase();
  if (/resale/.test(dt)) out.add('resale_certificate');
  if (/closing (packet|package|documents?)|settlement statement|closing disclosure/.test(dt)) out.add('closing_packet');
  if (/statement of account/.test(dt)) out.add('statement_of_account');
  const title = String(row.title || '').toLowerCase();
  if (/^resale certificate/.test(title)) out.add('resale_certificate');
  if (/^closing packet/.test(title)) out.add('closing_packet');
  for (const t of senderTypes) if (TYPE_LABEL[t] && t !== 'deed') out.add(t);
  const deedOnly = (/\bdeed\b/.test(dt) && !/deed of trust/.test(dt)) || /^deed\b/.test(title) || kind === 'deed';
  if (deedOnly && !out.size) out.add('deed');
  if (!out.size) out.add('closing_document');
  return [...out];
}
/** PURE: the document types a sender's own words name ("resale certificate", "closing packet"); never "deed". */
function typesNamed(text) {
  return TYPE_WORDS.filter(([t, re]) => t !== 'deed' && re.test(String(text || ''))).map(([t]) => t);
}

// ---- check split --------------------------------------------------------------
const PURPOSE_LABEL = { assessment: 'dues', capitalization_fee: 'working capital', other: 'other charges', excess: 'excess', held: 'held' };
// A packet reader's sentence names the purpose after a verb ("covers HOA Dues - Seller ($450, buyer's share $225)"): the
// verb is not part of the label (12/3, 8022: the split was on file but read as unknown).
const cleanLabel = (l) => short(String(l || '').replace(/^[\s+&,;]+|^(and)\s+/i, '').replace(/^(covers?|covering|includes?|including|for|is|are|of)\s+/i, '').replace(/\bHOA\b/gi, '').replace(/[-\s(]*(seller|buyer)\)?\s*$/i, '').replace(/[-:\s]+$/, ''), 40).toLowerCase();
// "Label ($450, buyer's share $225)": the first amount in the parentheses is the label's; the rest (a share, a note) is
// not a separate part of the check.
const firstAmountOnly = (t) => String(t).replace(/\(\s*(\$\s?\d[\d,]*(?:\.\d{2})?)[^)]*\)/g, ' $1');
/** PURE: the sentences of a text that name a check number (a packet's notes describe every check in one paragraph). */
function sentencesNaming(text, checkNumber) {
  if (!text || !checkNumber) return null;
  const hit = String(text).split(/(?<=\.)\s+(?=[A-Z])|\n+/).filter((x) => x.includes(String(checkNumber)));
  return hit.length ? hit.join(' ') : null;
}
/**
 * PURE: the split a text states for a check: "HOA Dues-Seller $450 + HOA Working Capital $450" -> [{label, amount_cents}].
 * Only labelled amounts that add up exactly to the check (two or more parts); otherwise null.
 */
function splitFrom(text, amountCents) {
  const total = Number(amountCents || 0);
  if (!text || !(total > 0)) return null;
  const parts = [];
  const re = /([A-Za-z][A-Za-z /&-]{1,48}?)\s*[-:=]?\s*\$\s?(\d{1,3}(?:,\d{3})*(?:\.\d{2})?|\d+(?:\.\d{2})?)(?!\d)|([A-Za-z][A-Za-z /&-]{1,48}?)\s*[-:=]?\s+(\d{1,3}(?:,\d{3})*\.\d{2})(?!\d)/g;
  for (const m of firstAmountOnly(text).matchAll(re)) {
    const label = cleanLabel(m[1] || m[3]);
    const cents = Math.round(Number(String(m[2] || m[4]).replace(/,/g, '')) * 100);
    if (label && /[a-z]/.test(label) && cents > 0 && cents < total) parts.push({ label, amount_cents: cents });
  }
  for (let i = 0; i < parts.length; i++) {
    let sum = 0;
    for (let j = i; j < parts.length; j++) { sum += parts[j].amount_cents; if (sum === total && j > i) return parts.slice(i, j + 1); if (sum > total) break; }
  }
  return null;
}

// ---- facts --------------------------------------------------------------------
/**
 * What the records say about a closing lot. runStartedAt: when this run began (a document filed after it was filed
 * in this run). -> { property_id, address, documents, closing, checks, bedrock_fee_checks, kat_items, evidence, records }
 */
async function closingFacts(supabase, { propertyId, communityId, runStartedAt = null, messageIds = [], senderText = '', now = new Date() } = {}) {
  if (!propertyId) return null;
  const prop = await must(supabase.from('properties').select('id, street_address, community_id').eq('id', propertyId).maybeSingle(), 'property');
  const cid = communityId || (prop && prop.community_id);
  const today = centralDay(now);
  const named = typesNamed(senderText);
  const docsRaw = cid ? await must(supabase.from('library_documents').select('id, title, category, uploaded_at, extraction_notes').eq('community_id', cid).like('extraction_notes', `%"property_id":"${propertyId}"%`).order('uploaded_at', { ascending: true }).limit(20), 'documents') : [];
  const docIds = docsRaw.map((d) => d.id);
  const filings = docIds.length ? await must(supabase.from('audit_events').select('entity_id, created_at, evidence').eq('entity_type', 'library_document').eq('action', 'closing_document.filed').in('entity_id', docIds).order('created_at', { ascending: true }).limit(100), 'filing audit') : [];
  const firstFiled = new Map(); const fromMsg = new Set(); const msgs = new Set((messageIds || []).map(String));
  for (const f of filings) { if (!firstFiled.has(f.entity_id)) firstFiled.set(f.entity_id, f.created_at); if (f.evidence && f.evidence.email_message_id && msgs.has(String(f.evidence.email_message_id))) fromMsg.add(f.entity_id); }
  const packets = [];
  const documents = docsRaw.map((d) => {
    const notes = parse(d.extraction_notes);
    if (notes.kind === 'closing_packet' || Array.isArray(notes.checks)) packets.push({ id: d.id, notes });
    const filedAt = firstFiled.get(d.id) || d.uploaded_at || null;
    // filed_from_message: filed from an attachment of this very conversation (what the sender sent), so never "already on file".
    const fromThisThread = fromMsg.has(d.id) || (String(notes.email_message_id || '') !== '' && msgs.has(String(notes.email_message_id)));
    return { id: d.id, types: docTypes(d, notes, fromThisThread ? named : []), filed_at: filedAt, filed_today: centralDay(filedAt) === today, filed_this_run: !!(runStartedAt && filedAt && Date.parse(filedAt) >= Date.parse(runStartedAt)), filed_from_message: fromThisThread };
  });

  const sales = await must(supabase.from('home_sales').select('id, status, closing_date').eq('property_id', propertyId).order('closing_date', { ascending: false }).limit(5), 'home sales');
  const props = await must(supabase.from('ownership_change_proposals').select('id, status, effective_start_date').eq('property_id', propertyId).in('status', ['pending', 'approved']).order('created_at', { ascending: false }).limit(5), 'transfers');
  const sale = sales.find((s) => s.status === 'closed') || sales[0] || null;
  const approved = props.find((p) => p.status === 'approved') || null;
  const pending = props.find((p) => p.status === 'pending') || null;
  const closing = { recorded: !!((sale && sale.status === 'closed') || approved), pending_transfer: !approved && !!pending, home_sale_id: sale ? sale.id : null, proposal_id: (approved || pending || {}).id || null };

  const receipts = await must(supabase.from('homeowner_check_receipts').select('id, status, check_number, amount_cents, payee_name, memo, front_document_id, created_at').eq('property_id', propertyId).neq('status', 'voided').limit(20), 'check receipts');
  // Only Reese's accounting hand-offs (request_kat_accounting) put a check "with Kat". A question Reese asked Kat is not a
  // hand-off (12/3, 8022: counting one let the reply say the $900 check was with Kat when Kat had received nothing).
  const katItems = await must(supabase.from('objectives').select('id, status, subject_refs').like('subject_key', `reese_accounting:${propertyId}:%`).limit(10), 'Kat items');
  const katOpen = katItems.filter((o) => ['open', 'waiting_resident', 'waiting_third_party', 'waiting_human'].includes(o.status));
  const packetCheck = (c) => { for (const p of packets) { const x = (p.notes.checks || []).find((k) => String(k.check_number || '') === String(c.check_number || '') && Number(k.amount_cents) === Number(c.amount_cents)); if (x) return { check: x, notes: p.notes }; } return null; };
  const checks = [];
  for (const r of receipts) {
    let split = null; let splitSource = null;
    let lines = [];
    try { lines = await require('../payments/check_receipts').allocationLines(supabase, r.id); } catch (_) { lines = []; }
    if (lines.length > 1) { split = lines.map((l) => ({ label: PURPOSE_LABEL[l.purpose] || l.purpose, amount_cents: Number(l.amount_cents) })); splitSource = 'prepared allocation'; }
    const pc = packetCheck(r);
    if (!split) { split = splitFrom(r.memo, r.amount_cents); if (split) splitSource = 'check memo'; }
    if (!split && pc) { split = splitFrom(pc.check.memo, r.amount_cents) || splitFrom(sentencesNaming(pc.notes.notes, r.check_number), r.amount_cents) || splitFrom(pc.notes.notes, r.amount_cents); if (split) splitSource = 'closing packet'; }
    if (!split) { for (const o of katItems) { split = splitFrom(o.subject_refs && o.subject_refs.treatment, r.amount_cents); if (split) { splitSource = 'Kat item treatment'; break; } } }
    // The item that names this receipt; else the one item that names none (a hand-off of the lot's accounting as a whole).
    const general = katOpen.filter((o) => !((o.subject_refs && o.subject_refs.receipt_ids) || []).length);
    const kat = katOpen.find((o) => ((o.subject_refs && o.subject_refs.receipt_ids) || []).includes(r.id)) || (katOpen.length === 1 ? katOpen[0] : null) || (general.length ? general[0] : null);
    checks.push({ receipt_id: r.id, check_number: r.check_number || null, amount_cents: Number(r.amount_cents), status: r.status, split, split_source: splitSource, kat_item_id: kat ? kat.id : null,
      prepared_today: centralDay(r.created_at) === today });
  }
  const bedrock = [];
  for (const p of packets) for (const c of p.notes.checks || []) if (isBedrockCheck(c) && Number(c.amount_cents) > 0 && !bedrock.some((b) => b.check_number === c.check_number && b.amount_cents === Number(c.amount_cents))) bedrock.push({ check_number: c.check_number || null, amount_cents: Number(c.amount_cents), document_id: p.id });

  const evidence = [];
  for (const d of documents) evidence.push(`document ${d.id} filed ${ymd(d.filed_at) || '?'}: ${d.types.map((t) => TYPE_LABEL[t]).join(', ')}`);
  if (closing.home_sale_id) evidence.push(`home sale ${closing.home_sale_id}: ${closing.recorded ? 'closing recorded' : 'not recorded'}`);
  if (closing.proposal_id) evidence.push(`ownership transfer ${closing.proposal_id}: ${approved ? 'approved' : 'pending, prepared for the owner'}`);
  for (const c of checks) evidence.push(`receipt ${c.receipt_id}: check ${c.check_number || '?'} ${usd(c.amount_cents)} status ${c.status}${c.split ? `; split ${c.split.map((s) => `${s.label} ${usd(s.amount_cents)}`).join(' + ')} (${c.split_source})` : ''}${c.kat_item_id ? `; with Kat, item ${c.kat_item_id}` : ''}`);
  for (const b of bedrock) evidence.push(`check ${b.check_number || '?'} ${usd(b.amount_cents)} is Bedrock's management transfer fee (closing packet document ${b.document_id})`);
  return {
    property_id: propertyId, address: (prop && prop.street_address) || null, documents, closing, checks, bedrock_fee_checks: bedrock, kat_item_ids: katOpen.map((o) => o.id),
    evidence: evidence.join('\n'),
    records: { library_document_ids: docIds, home_sale_ids: closing.home_sale_id ? [closing.home_sale_id] : [], ownership_proposal_ids: closing.proposal_id ? [closing.proposal_id] : [], receipt_ids: checks.map((c) => c.receipt_id), objective_ids: katOpen.map((o) => o.id) },
  };
}

// ---- validate -----------------------------------------------------------------
const SPLIT_UNKNOWN = /\b(split|allocation|allocate)\b[^.\n]{0,120}\b(not (stated|state|shown|show|clear|known|specified|indicated)|does(n't| not) (state|show|say|specify|indicate)|unknown|undecided|unclear|needs? (a person|someone|a decision|to be decided)|to decide|for a person to decide|be decided)\b|\b(decide|decision on|determine)\b[^.\n]{0,60}\b(split|allocation)\b/i;
const isFresh = (d) => !!(d.filed_this_run || d.filed_today);
const WITH_KAT = /\bwith kat\b|\b(?:handed|passed|sent|given|routed) (?:it |this )?(?:off )?to kat\b|\bkat (?:has|is recording|will record|is handling)\b/i;
const ALREADY_ON_FILE = /\b(already (on file|filed|in the file|in our records|uploaded)|was (already )?on file|previously filed|had (already )?been filed|on file already)\b/i;
const STAFF_MAX_LINES = 7;
const STAFF_MAX_CHARS = 700;

/** PURE: what in a staff reply contradicts the facts or the staff rules. -> [reason, ...]; [] = consistent. */
function draftIssues(body, facts, { staff = true } = {}) {
  const text = String(body || '');
  const out = [...SR.bodyIssues(text)];
  if (facts) {
    if (facts.checks.some((c) => c.split) && SPLIT_UNKNOWN.test(text)) {
      const c = facts.checks.find((x) => x.split);
      out.push(`contradicts_records: the reply says the split of a check is not known or still to be decided, but the ${c.split_source} states it (${c.split.map((s) => `${s.label} ${usd(s.amount_cents)}`).join(' + ')} on check ${c.check_number || '?'})`);
    }
    const onFile = new Set(facts.documents.flatMap((d) => d.types));
    for (const [type, re] of TYPE_WORDS) {
      if (re.test(text) && !onFile.has(type)) out.push(`contradicts_records: the reply names a ${TYPE_LABEL[type]}, but no ${TYPE_LABEL[type]} is on file for this lot (on file: ${[...onFile].map((t) => TYPE_LABEL[t]).join(', ') || 'nothing'})`);
    }
    for (const s of text.split(/(?<=[.!?])\s+|\n+/)) {
      if (!ALREADY_ON_FILE.test(s)) continue;
      const named = TYPE_WORDS.filter(([, re]) => re.test(s)).map(([t]) => t);
      // The documents the sentence names; a type not on file at all (a "deed" that is really the certificate) means the documents on file.
      const namedDocs = facts.documents.filter((d) => d.types.some((t) => named.includes(t)));
      const docs = namedDocs.length ? namedDocs : facts.documents;
      const fresh = docs.filter(isFresh);
      if (fresh.length && fresh.length === docs.length) out.push(`contradicts_records: the reply says a document was already on file, but the ${fresh.map((d) => d.types.map((t) => TYPE_LABEL[t]).join('/')).join(', ')} was filed ${fresh.some((d) => d.filed_this_run) ? 'in this run' : 'today (the same Central day as this reply)'}`);
    }
  }
  if (facts) {
    const sentencesOf = text.split(/(?<=[.!?])\s+|\n+/);
    const mentions = (s, c) => s.includes(usd(c.amount_cents)) || s.includes(`$${Math.round(Number(c.amount_cents) / 100)}`) || (c.check_number && s.includes(String(c.check_number)));
    for (const c of facts.checks) {
      const ss = sentencesOf.filter((s) => mentions(s, c));
      // (2) a check whose split is known: the reply states it ($450 dues and $450 working capital).
      if (c.split && ss.length && !c.split.every((part) => text.includes(usd(part.amount_cents)) || text.includes(`$${Math.round(part.amount_cents / 100)}`))) {
        out.push(`split_missing: the reply mentions the ${usd(c.amount_cents)} check but not its split from the ${c.split_source} (${c.split.map((x) => `${usd(x.amount_cents)} ${x.label}`).join(' and ')})`);
      }
      // A receipt prepared today is not "already in Check Receipts", and one with Kat is not "nothing further was done".
      if (c.prepared_today && ss.some((s) => /\balready (in|registered|prepared|recorded|entered)\b|\bwas already\b/i.test(s))) out.push(`contradicts_records: the reply says the ${usd(c.amount_cents)} check was already in Check Receipts, but its receipt was prepared today`);
      // "With Kat" needs Kat's hand-off item for this check in the records.
      if (!c.kat_item_id && ss.some((s) => WITH_KAT.test(s))) out.push(`unsupported: the reply says the ${usd(c.amount_cents)} check${c.check_number ? ` #${c.check_number}` : ''} is with Kat, but no hand-off to Kat for it is in the records`);
      if (c.kat_item_id && ss.some((s) => /\bnothing (further|else|more) (was|has been|is) (done|needed)\b|\bno (further )?action\b/i.test(s))) out.push(`contradicts_records: the reply says nothing further was done with the ${usd(c.amount_cents)} check, but it is prepared and with Kat to record`);
    }
    // (3) Bedrock's fee check never enters Check Receipts: it is handled through Bedrock's own receipts, no association receipt.
    for (const b of facts.bedrock_fee_checks) {
      const ss = sentencesOf.filter((s) => mentions(s, b));
      if (ss.some((s) => /\bcheck receipts\b|\bprepar(e|es|ed|ing)\b|\bassociation('s)? (receipt|account)\b|\bowner('s)? (account|ledger)\b|\bfor kat to (route|record)\b/i.test(s) && !/\bno association receipt\b/i.test(s))) {
        out.push(`contradicts_records: the reply says the ${usd(b.amount_cents)} Bedrock fee check is being prepared in Check Receipts or for an association account; it is Bedrock's transfer fee, handled through Bedrock's own receipts, with no association receipt`);
      }
    }
  }
  if (staff) {
    const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines.length > STAFF_MAX_LINES || text.length > STAFF_MAX_CHARS) out.push(`too_long_for_staff: ${lines.length} lines, ${text.length} characters; a completion reply to staff is about five short lines`);
  }
  return [...new Set(out)];
}

// ---- render -------------------------------------------------------------------
const joinAnd = (xs) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);
const CHECK_STAGE = { scanned: 'is prepared and with Kat to record', matched: 'is prepared and with Kat to record', exception: 'is with Kat to resolve before it is recorded', recorded: 'is recorded', deposited: 'is recorded and deposited', reconciled: 'is recorded and cleared the bank' };

/** PURE: the short, plain completion reply from the facts alone. -> body text, or null when there is nothing to say. */
function renderReply(facts, { firstName = null } = {}) {
  if (!facts) return null;
  const where = facts.address || 'the property';
  const lines = [];
  const ORDER = ['resale_certificate', 'closing_packet', 'statement_of_account', 'deed', 'closing_document'];
  const docTypesOnFile = [...new Set(facts.documents.flatMap((d) => d.types))].filter((t) => ORDER.includes(t)).sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b));
  const fresh = facts.documents.filter(isFresh);
  const docWords = joinAnd(docTypesOnFile.map((t) => TYPE_LABEL[t]));
  let first = '';
  if (docTypesOnFile.length) first = `The ${docWords} for ${where} ${docTypesOnFile.length > 1 ? 'are' : 'is'} ${fresh.length === facts.documents.length ? 'filed' : 'on file'}`;
  if (facts.closing.recorded) first = first ? `${first}, and the closing is recorded.` : `The closing for ${where} is recorded.`;
  else if (facts.closing.pending_transfer) first = first ? `${first}. The ownership transfer is prepared and waiting for approval.` : `The ownership transfer for ${where} is prepared and waiting for approval.`;
  else if (first) first = `${first}.`;
  if (first) lines.push(first);
  for (const c of facts.checks) {
    const stage = c.status === 'scanned' || c.status === 'matched' ? (c.kat_item_id ? CHECK_STAGE.scanned : 'is prepared in Check Receipts, not yet recorded')
      : c.status === 'exception' && !c.kat_item_id ? 'is in Check Receipts with an exception to resolve before it is recorded' : (CHECK_STAGE[c.status] || `is ${c.status}`);
    lines.push(`The ${usd(c.amount_cents)} check${c.check_number ? ` (#${c.check_number}` : ''}${c.split ? `${c.check_number ? ', ' : ' ('}${joinAnd(c.split.map((s) => `${usd(s.amount_cents)} ${s.label}`))})` : (c.check_number ? ')' : '')} ${stage}.`);
  }
  for (const b of facts.bedrock_fee_checks) lines.push(`The ${usd(b.amount_cents)} check${b.check_number ? ` (#${b.check_number})` : ''} is Bedrock's transfer fee, handled through Bedrock's own receipts, with no association receipt.`);
  if (!lines.length) return null;
  return `${firstName ? `Hi ${firstName},` : 'Hello,'}\n\n${lines.join('\n')}`;
}

// The lot a message is about: the message's resolved lot, else the ONE lot the run's records point to (receipts, home
// sales, transfers, filed documents), else the ONE lot a document filed from this conversation was filed on.
async function lotOf(supabase, email, records = {}, messageIds = []) {
  if (email && email.resolved_property_id) return email.resolved_property_id;
  const ids = (k) => (Array.isArray(records[k]) ? records[k] : []).filter((x) => /^[0-9a-f-]{36}$/i.test(String(x))).slice(0, 25);
  const found = new Set();
  const take = async (table, key, cols = 'property_id') => { const list = ids(key); if (!list.length) return; const rows = await must(supabase.from(table).select(`id, ${cols}`).in('id', list).limit(25), table); for (const x of rows) if (x.property_id) found.add(x.property_id); };
  await take('homeowner_check_receipts', 'receipt_ids');
  await take('home_sales', 'home_sale_ids');
  await take('ownership_change_proposals', 'ownership_proposal_ids');
  const docs = ids('library_document_ids');
  if (docs.length) for (const d of await must(supabase.from('library_documents').select('id, extraction_notes').in('id', docs).limit(25), 'documents')) { const n = parse(d.extraction_notes); if (n.property_id) found.add(n.property_id); }
  if (!found.size && messageIds.length) {
    const filed = await must(supabase.from('audit_events').select('entity_id, new_value').eq('action', 'closing_document.filed').in('evidence->>email_message_id', messageIds.map(String)).limit(25), 'filings from this conversation');
    for (const f of filed) if (f.new_value && f.new_value.property_id) found.add(f.new_value.property_id);
  }
  return found.size === 1 ? [...found][0] : null;
}

module.exports = { closingFacts, draftIssues, renderReply, splitFrom, docTypes, typesNamed, lotOf, centralDay, TYPE_LABEL, STAFF_MAX_LINES };
