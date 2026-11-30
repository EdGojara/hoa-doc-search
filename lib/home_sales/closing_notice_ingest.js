// ============================================================================
// lib/home_sales/closing_notice_ingest.js  (Ed 2026-11-29)
// ----------------------------------------------------------------------------
// Title-company closing notices and settlement statements (HUD-1 / ALTA /
// closing disclosure) emailed to Bedrock are routed to Reese
// (lib/email/persona.js). Until now nothing turned them into a closing: the only
// door was a staff upload in Home Sales. This module puts them through the SAME
// pipeline, with no parallel path:
//
//   read      lib/home_sales/closing_document_read.readClosingDocument (the /scan reading)
//   match     the same lot match (matchLot), within the email's community
//   file      closing_packets.fileClosingPacket, with the email (message id) and the
//             attachment (name + sha256) as source evidence on the packet
//   propose   closing_sale.proposeFromPacket: the PENDING ownership change proposal with
//             the buyer, mailing address, email and phone the document shows
//   track     closing_completion.advance (Reese's objective; Amanda oversees)
//
// Never here: approving or executing the transfer (Reese's ownership_transfer standing
// authority or a person does that through the existing path), registering or posting a
// check receipt (an emailed document is not money in hand; HOA amounts a settlement
// statement shows paid are recorded as DATA for Reese and Kat to verify against the owner
// ledger), sending anything.
//
// Mailing address: when the buyer's mailing address is the lot itself and the document
// gives no city/ZIP, the city, state and ZIP come from the property record, and the
// derivation is recorded (packet notes + the intake ledger). Scar: a Canyon Gate closing
// on 11/17 named the buyer at the property address and no city or ZIP ever reached the
// record.
//
// Idempotent (migration 618, closing_notice_intakes):
//   per email + document  document_key = sha256(internet message id | attachment sha256), UNIQUE
//   per closing           closing_key = lot | settlement date | buyer name words, one PRIMARY;
//                         a second notice of the same closing (re-sent, or the settlement
//                         statement after the notice) attaches to the first one's packet and
//                         proposal: no second packet, proposal, transfer, charge or receipt.
// Exceptions go to Reese's work queue (work_items, assigned Reese): an unreadable
// attachment, a lot that does not match, a buyer that conflicts with a pending or recorded
// transfer, a reading without a settlement date or buyer, a proposal the transfer rules refuse.
//
// dryRun: reads (mailbox + model) and plans; writes nothing anywhere.
// ============================================================================
const crypto = require('crypto');
const CP = require('./closing_packets');
const SALE = require('./closing_sale');
const CDR = require('./closing_document_read');
const { normalizeAddress } = require('../entity_resolution');

const ACTOR = 'reese (closing notice intake)';
const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex');
const day = (d) => (d == null ? null : String(d).slice(0, 10));
const isYmd = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ''));
async function must(q, what) { const { data, error } = await q; if (error) { const e = new Error(`${what}: ${error.message}`); e.code = error.code; throw e; } return data; }

// ---- Detector (PURE) ---------------------------------------------------------
// Narrow on purpose: Reese's mail is mostly REQUESTS before a closing (statement of account,
// resale certificate, estoppel, payoff). Only a document that says the sale closed, or a
// settlement statement, is a closing.
const SETTLEMENT_RX = /\b(settlement statement|closing statement|closing disclosure|hud[- ]?1\b|alta (settlement )?statement|final (settlement|closing) statement|(buyer|seller|borrower)'?s? (final )?(cd|closing disclosure|statement))\b/i;
const NOTICE_RX = /\b(closing notice|notice of (closing|sale|transfer)|transfer (letter|notice)|(has|have|was|were) (closed|funded|recorded)|closed and funded|funded and (closed|recorded)|(closing|transfer) (package|packet|docs|documents)|post[- ]closing|new owner (info|information|details|contact)|buyer'?s? (contact )?information|deed (has been |was )?recorded|recorded (warranty )?deed|sale (has )?closed)\b/i;
const REQUEST_RX = /\b(statement of account|resale cert(ificate)?|estoppel|questionnaire|payoff (request|statement|letter)|hoa (query|cert(ification)?|information request|info request)|information request|upcoming closing|scheduled to close|closing (is |has been )?scheduled|set to close|prior to closing|before closing)\b/i;
const LOGO_RX = /^(image|logo|signature|outlook-)[-_0-9]*\.(png|jpe?g|gif)$/i;

function detectClosingNotice({ subject = '', body = '', attachmentNames = [] } = {}) {
  const head = `${subject || ''}\n${(attachmentNames || []).filter((n) => !LOGO_RX.test(String(n || ''))).join('\n')}`;
  const text = `${head}\n${body || ''}`;
  if (SETTLEMENT_RX.test(head)) return { is: true, kind: 'settlement_statement', why: `settlement statement named: "${(head.match(SETTLEMENT_RX) || [])[0]}"` };
  if (NOTICE_RX.test(head)) return { is: true, kind: 'closing_notice', why: `closing named: "${(head.match(NOTICE_RX) || [])[0]}"` };
  const req = REQUEST_RX.test(text);
  if (!req && SETTLEMENT_RX.test(body || '')) return { is: true, kind: 'settlement_statement', why: `settlement statement in the message: "${(String(body).match(SETTLEMENT_RX) || [])[0]}"` };
  if (!req && NOTICE_RX.test(body || '')) return { is: true, kind: 'closing_notice', why: `closing in the message: "${(String(body).match(NOTICE_RX) || [])[0]}"` };
  return { is: false, kind: null, why: req ? 'a request before closing (statement of account / resale / estoppel), not a closing' : 'no closing or settlement statement named' };
}

function isReeseInbound(m) {
  return !!m && m.direction === 'inbound' && String(m.persona || '').toLowerCase() === 'reese';
}

// ---- Buyer names, closing key, mailing address (PURE) -------------------------
function buyerKey(name) { return [...new Set(SALE.nameWords(name))].sort().join(' '); }
// Two buyer names are the same buyer when they share at least two name words (or every word of
// the shorter one): "Pat Q. Buyer" = "Pat Buyer"; "Pat Buyer" != "Pat Seller".
function buyersMatch(a, b) {
  const A = new Set(SALE.nameWords(a)); const B = new Set(SALE.nameWords(b));
  if (!A.size || !B.size) return false;
  const shared = [...A].filter((w) => B.has(w)).length;
  return shared >= Math.min(2, A.size, B.size);
}
function closingKey({ propertyId, closingDate, buyerName }) {
  const b = buyerKey(buyerName);
  return propertyId && isYmd(day(closingDate)) && b ? `${propertyId}|${day(closingDate)}|${b}` : null;
}

// A ZIP ends the address ("..., TX 77450"); a five-digit HOUSE NUMBER at the start is not one
// ("20235 Chelsea Canyon Court": the scar this module exists for).
const ZIP_RX = /\S\s*,?\s+\d{5}(-\d{4})?\s*$/;
const STATE_ZIP_RX = /\b([A-Z]{2}|texas)\.?,?\s+\d{5}(-\d{4})?\b/i;   // "TX 77084, Harris County"
const hasZip = (v) => { const s = String(v || '').trim(); return ZIP_RX.test(s) || STATE_ZIP_RX.test(s); };
// When the buyer's mailing address is the lot itself and carries no ZIP, complete it from the
// property record (the whole city/state/ZIP block, never a mix). Returns { address, derivation }.
function deriveBuyerMailing(buyerMailing, property) {
  const raw = String(buyerMailing || '').trim();
  if (!raw) return { address: null, derivation: null };
  if (!property || !property.street_address) return { address: raw, derivation: null };
  const a = normalizeAddress(raw); const p = normalizeAddress(property.street_address);
  const sameLot = !!a.canonical && a.canonical === p.canonical && String(a.unit || '') === String(property.unit || p.unit || '').toUpperCase();
  if (!sameLot || hasZip(raw)) return { address: raw, derivation: null };
  if (!property.city || !property.zip) return { address: raw, derivation: { field: 'buyer_mailing_address', rule: 'buyer_mailing_is_property', derived: false, gap: 'the property record has no city or ZIP', document_value: raw } };
  const street = [property.street_address, property.unit].filter(Boolean).join(' ');
  const address = `${street}, ${property.city}, ${property.state || 'TX'} ${property.zip}`;
  return { address, derivation: { field: 'buyer_mailing_address', rule: 'buyer_mailing_is_property', derived: true,
    document_value: raw, completed: { city: property.city, state: property.state || 'TX', zip: property.zip }, source: { table: 'properties', id: property.id || null } } };
}

// ---- Documents in an email ---------------------------------------------------
function readable(a) { return /pdf/i.test(`${a.contentType || ''}`) || /\.pdf$/i.test(a.name || '') || /^image\//i.test(a.contentType || ''); }
function isLogo(a) { return a.isInline || LOGO_RX.test(String(a.name || '')) || (/^image\//i.test(a.contentType || '') && Number(a.size || (a.buffer && a.buffer.length) || 0) < 15000); }
function emailText(m) {
  return `Subject: ${m.subject || ''}\nFrom: ${m.sender_name || ''} <${m.sender_email || ''}>\nReceived: ${m.received_at || ''}\n\n${m.body_full || m.body_preview || ''}`;
}
// The documents to read: every readable attachment; else the email text itself. An attachment
// that is not readable (bytes missing, a .docx, a corrupt file) is reported, never dropped.
function documentsFor(m, attachments) {
  const files = (attachments || []).filter((a) => a && !isLogo(a));
  const docs = []; const unreadable = [];
  for (const a of files) {
    if (!a.buffer || !readable(a)) { unreadable.push({ name: a.name || 'attachment', reason: !a.buffer ? (a.unavailable || 'the attachment bytes could not be downloaded') : `not a PDF or image (${a.contentType || 'unknown type'})` }); continue; }
    docs.push({ name: a.name || 'attachment.pdf', mime: a.contentType || (/\.pdf$/i.test(a.name || '') ? 'application/pdf' : ''), buffer: a.buffer, sha: sha256(a.buffer) });
  }
  if (!docs.length && !unreadable.length) {
    const text = emailText(m);
    docs.push({ name: `closing-notice-email-${day(m.received_at) || 'undated'}.txt`, mime: 'text/plain', text, buffer: Buffer.from(text, 'utf8'), sha: sha256(Buffer.from(text, 'utf8')), from_body: true });
  }
  return { docs, unreadable };
}
const docKey = (m, sha) => sha256(`${m.internet_message_id || `email:${m.id}`}|${sha}`);

// ---- Lookups -----------------------------------------------------------------
async function propertyRecord(supabase, propertyId) {
  return must(supabase.from('properties').select('id, community_id, street_address, unit, city, state, zip, vantaca_account_id').eq('id', propertyId).maybeSingle(), 'property');
}
// The lot when the email carries no community: a single exact match across communities by house
// number, never a guess.
async function matchAcrossCommunities(supabase, propertyAddress) {
  const n = normalizeAddress(propertyAddress);
  const num = (String(n.canonical || '').match(/^\d+/) || [])[0];
  if (!num) return { status: 'none', reason: 'no_house_number', matches: [] };
  const rows = await must(supabase.from('properties').select('id, community_id, street_address, unit').ilike('street_address', `${num} %`).limit(200), 'properties by house number');
  const { matchAddress } = require('../entity_resolution');
  const r = matchAddress((rows || []).map((p) => ({ ...p, property_id: p.id })), propertyAddress);
  return r;
}
async function packetsForLotAndDate(supabase, { communityId, propertyId, closingDate }) {
  const docs = await must(supabase.from('library_documents').select('id, community_id, extraction_notes').eq('community_id', communityId).eq('category', 'scanned_mail')
    .like('extraction_notes', '%"kind":"closing_packet"%').like('extraction_notes', `%"property_id":"${propertyId}"%`).limit(20), 'closing packets for the lot');
  return (docs || []).map((d) => { let n = {}; try { n = JSON.parse(d.extraction_notes || '{}') || {}; } catch (_) { n = {}; } return { id: d.id, notes: n }; })
    .filter((d) => d.notes.kind === 'closing_packet' && d.notes.property_id === propertyId && day(d.notes.closing_date) === day(closingDate));
}
async function transfersForLot(supabase, propertyId) {
  return must(supabase.from('ownership_change_proposals').select('id, status, effective_start_date, proposed_owner_name, proposed_owner_email, proposed_owner_phone, proposed_mailing_address')
    .eq('property_id', propertyId).in('status', ['pending', 'approved']).limit(50), 'transfers for the lot');
}
async function intakeByKey(supabase, key) {
  const rows = await must(supabase.from('closing_notice_intakes').select('*').eq('document_key', key).limit(1), 'closing notice intake');
  return rows[0] || null;
}
async function primaryIntake(supabase, ck) {
  if (!ck) return null;
  const rows = await must(supabase.from('closing_notice_intakes').select('*').eq('closing_key', ck).eq('role', 'primary').limit(1), 'primary closing intake');
  return rows[0] || null;
}
const missingTable = (e) => /closing_notice_intakes/.test(String(e && e.message)) && /(does not exist|schema cache|PGRST205|42P01)/i.test(`${e.message} ${e.code || ''}`);

// ---- Plan one document (reads only) -------------------------------------------
async function planDocument(supabase, { email, doc, kind, read, anthropic }) {
  const evidence = { key: doc.key, channel: 'email', email_message_id: email.id || null, internet_message_id: email.internet_message_id || null,
    mailbox: email.mailbox || null, sender: email.sender_email || null, received_at: email.received_at || null, subject: email.subject || null,
    attachment_name: doc.from_body ? null : doc.name, attachment_sha256: doc.sha, from_email_body: !!doc.from_body, document_kind: kind };
  const base = { document_key: doc.key, kind, evidence, doc_name: doc.name };
  const r = read || await CDR.readClosingDocument({ anthropic, buffer: doc.from_body ? null : doc.buffer, text: doc.from_body ? doc.text : null, originalname: doc.name, mimetype: doc.mime });
  if (!r.ok) return { ...base, role: 'exception', outcome: 'unreadable', reason: `the ${doc.from_body ? 'email' : `attachment "${doc.name}"`} could not be read (${r.error})` };
  const ex = r.extracted || {};
  // The document's own kind: a settlement statement (by the reading or its file name) even when the
  // email around it is a closing notice.
  if (ex.document_type === 'settlement_statement' || (!doc.from_body && SETTLEMENT_RX.test(doc.name || ''))) { kind = 'settlement_statement'; base.kind = kind; evidence.document_kind = kind; }

  // Community + lot.
  let communityId = email.community_id || null; let match; let lots = null;
  if (communityId) match = await CDR.matchLot(supabase, communityId, ex.property_address);
  if (!communityId || (match && match.status === 'none')) {
    const x = ex.property_address ? await matchAcrossCommunities(supabase, ex.property_address) : { status: 'none', reason: 'no_address', matches: [] };
    if (x.status === 'matched') { communityId = x.matches[0].community_id; match = { ...x, matches: x.matches.map((m) => ({ ...m, property_id: m.id })) }; }
    else if (!match) match = x;
  }
  const read2 = await (communityId ? CDR.readClosingPacket({ supabase, community_id: communityId, read: r }) : Promise.resolve(null));
  const extracted = read2 ? { ...read2.extracted } : { ...ex, checks: [] };
  const plan = { ...base, community_id: communityId, extracted, match: { status: match.status, reason: match.reason, options: (match.matches || []).length } };
  if (!communityId) return { ...plan, role: 'exception', outcome: 'lot_not_matched', reason: `the property on the document (${ex.property_address || 'none read'}) does not match a lot we manage` };
  if (match.status !== 'matched' || match.matches.length !== 1) return { ...plan, role: 'exception', outcome: 'lot_not_matched', reason: `the property on the document (${ex.property_address || 'none read'}) does not match exactly one lot (${match.reason})` };
  const propertyId = match.matches[0].property_id || match.matches[0].id;
  const property = await propertyRecord(supabase, propertyId);
  plan.property_id = propertyId; plan.property = property ? { street_address: property.street_address, city: property.city, state: property.state, zip: property.zip, vantaca_account_id: property.vantaca_account_id } : null;
  if (!isYmd(day(ex.closing_date)) || !String(ex.buyer_name || '').trim()) {
    return { ...plan, role: 'exception', outcome: 'incomplete_reading', reason: `the document gives no ${!isYmd(day(ex.closing_date)) ? 'settlement date' : 'buyer'}` };
  }

  // Mailing address completed from the property record when it is the lot itself.
  const mailing = deriveBuyerMailing(ex.buyer_mailing_address, property);
  plan.mailing_address = mailing.address;
  plan.derivations = mailing.derivation ? [mailing.derivation] : [];
  extracted.buyer_mailing_derivation = mailing.derivation || undefined;
  extracted.source_evidence = [evidence];
  plan.closing_date = day(ex.closing_date); plan.buyer_name = String(ex.buyer_name).trim();
  plan.closing_key = closingKey({ propertyId, closingDate: plan.closing_date, buyerName: plan.buyer_name });
  plan.hoa_amounts = extracted.hoa_amounts_paid || [];
  // The buyer email: the transfer approval links the buyer to an existing contact in the
  // community with the same email. An email that is the title company's own, or that belongs to
  // someone else, is withheld (left blank on the proposal, kept on the packet) and the reason recorded.
  plan.buyer_email = await safeBuyerEmail(supabase, { email: ex.buyer_email, buyerName: plan.buyer_name, senderEmail: email.sender_email, derivations: plan.derivations });

  // The same closing already in the pipeline?
  let prior = null;
  try { prior = await primaryIntake(supabase, plan.closing_key); } catch (e) { if (!missingTable(e)) throw e; }
  const packets = await packetsForLotAndDate(supabase, { communityId, propertyId, closingDate: plan.closing_date });
  const transfers = await transfersForLot(supabase, propertyId);
  const conflictPacket = packets.find((p) => p.notes.buyer_name && !buyersMatch(p.notes.buyer_name, plan.buyer_name));
  const samePackets = packets.filter((p) => !p.notes.buyer_name || buyersMatch(p.notes.buyer_name, plan.buyer_name));
  const pending = transfers.filter((t) => t.status === 'pending');
  const recorded = transfers.find((t) => t.status === 'approved' && day(t.effective_start_date) === plan.closing_date);
  const conflictTransfer = pending.find((t) => !buyersMatch(t.proposed_owner_name, plan.buyer_name))
    || (recorded && !buyersMatch(recorded.proposed_owner_name, plan.buyer_name) ? recorded : null);
  if (conflictTransfer) return { ...plan, role: 'exception', outcome: 'buyer_conflict', proposal_id: conflictTransfer.id,
    reason: `the document's buyer does not match the ${conflictTransfer.status === 'pending' ? 'pending' : 'recorded'} transfer for this lot (${conflictTransfer.status === 'pending' ? 'pending' : `recorded ${day(conflictTransfer.effective_start_date)}`})` };
  if (conflictPacket) return { ...plan, role: 'exception', outcome: 'buyer_conflict', packet_document_id: conflictPacket.id, reason: 'a closing packet for this lot and settlement date names a different buyer' };
  const sameTransfer = pending.find((t) => buyersMatch(t.proposed_owner_name, plan.buyer_name)) || recorded || null;
  if (prior || samePackets.length || sameTransfer) {
    return { ...plan, role: 'duplicate', outcome: sameTransfer && sameTransfer.status === 'approved' ? 'attached_to_recorded_transfer' : 'attached_to_existing',
      primary_intake_id: prior ? prior.id : null, packet_document_id: (prior && prior.packet_document_id) || (samePackets.length === 1 ? samePackets[0].id : null),
      proposal_id: (prior && prior.proposal_id) || (sameTransfer && sameTransfer.id) || null, transfer_status: sameTransfer ? sameTransfer.status : null,
      fill: sameTransfer && sameTransfer.status === 'pending' ? fillFor(sameTransfer, { email: plan.buyer_email, phone: ex.buyer_phone, mailing: mailing.address }) : {},
      // A packet already on file (e.g. the mailed packet, scanned) with no transfer yet: the pending
      // transfer is proposed from THAT packet, never from a second one.
      propose_on_existing: !prior && !sameTransfer && samePackets.length === 1,
      reason: prior ? 'this closing was already ingested from an earlier notice' : sameTransfer ? `a ${sameTransfer.status === 'approved' ? 'recorded' : 'pending'} transfer for this buyer is already on file` : 'a closing packet for this lot, date and buyer is already on file' };
  }
  // A new closing: the pending proposal this reading would make (the same function the write uses).
  const preview = await SALE.proposeFromPacket(supabase, { packet: { community_id: communityId, notes: CP.packetNotes({ extracted, match, propertyId, fileName: doc.name }) },
    buyerEmail: plan.buyer_email, buyerPhone: ex.buyer_phone || null, mailingAddress: mailing.address, sourceFilename: doc.from_body ? `email: ${email.subject || ''}` : doc.name, dryRun: true });
  if (preview.action === 'refused') return { ...plan, role: 'exception', outcome: 'proposal_refused', reason: preview.reason };
  return { ...plan, role: 'primary', outcome: 'would_file_and_propose', proposal_preview: preview.row || null, seller_source: preview.seller_source || null };
}

async function safeBuyerEmail(supabase, { email, buyerName, senderEmail, derivations }) {
  const raw = String(email || '').trim(); const e = raw.toLowerCase();
  if (!e) return null;
  const withhold = (why) => { derivations.push({ field: 'buyer_email', rule: 'withheld_from_proposal', reason: why, document_value: e }); return null; };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) return withhold('not an email address');
  const senderDomain = String(senderEmail || '').toLowerCase().split('@')[1] || '';
  if (senderDomain && e.endsWith(`@${senderDomain}`)) return withhold("the title company's own domain");
  const others = await must(supabase.from('contacts').select('id, full_name').ilike('primary_email', e.replace(/[\\%_]/g, (c) => '\\' + c)).limit(10), 'contacts with the buyer email');
  if ((others || []).some((c) => !buyersMatch(c.full_name, buyerName))) return withhold('the email belongs to another contact on file');
  return raw;
}

// Fields a later document supplies that a PENDING transfer for the same buyer lacks (never overwrites).
function fillFor(t, { email, phone, mailing }) {
  const f = {};
  if (!t.proposed_owner_email && email) f.proposed_owner_email = email;
  if (!t.proposed_owner_phone && phone) f.proposed_owner_phone = phone;
  if (mailing && (!t.proposed_mailing_address || (!hasZip(t.proposed_mailing_address) && hasZip(mailing)
    && normalizeAddress(t.proposed_mailing_address).canonical === normalizeAddress(mailing).canonical))) f.proposed_mailing_address = mailing;
  return f;
}

// ---- Reese's work queue --------------------------------------------------------
const NEXT = {
  unreadable: 'Open the email, read the closing document, and file it in Home Sales (Scan closing packet). If the title company sent the wrong file, ask them to resend it.',
  lot_not_matched: 'Find the lot in Home Sales and file the packet against it (Scan closing packet), or confirm it is not a property we manage.',
  buyer_conflict: 'Compare this document with the pending or recorded transfer for the lot. Correct or withdraw the transfer that is wrong; nothing was filed or proposed from this document.',
  incomplete_reading: 'Read the document for the settlement date and buyer and file it in Home Sales.',
  proposal_refused: 'The packet is filed; record the earlier transfer or the seller of record first, then propose this transfer from the packet.',
};
async function openException(supabase, plan, email) {
  const ref = `closing_notice:${plan.document_key}`;
  const open = await must(supabase.from('work_items').select('id').eq('source_ref', ref).in('status', ['new', 'in_progress', 'waiting']).limit(1), 'work item lookup');
  if (open.length) return open[0].id;
  const row = {
    source_type: 'email', workspace: 'operations', item_type: 'task', module_key: 'home_sales', horizon: 'now', status: 'new',
    assigned_to: 'Reese', requested_by: email.sender_email || 'title company', created_by: 'Reese Calloway (AI resale specialist)',
    community_id: plan.community_id || null, library_document_id: plan.packet_document_id || null, source_ref: ref, record_ownership: 'workpaper',
    urgency: plan.outcome === 'buyer_conflict' ? 'high' : 'normal', action_url: '/home_sales.html',
    title: `Closing ${plan.kind === 'settlement_statement' ? 'settlement statement' : 'notice'} needs a person: ${String(plan.outcome).replace(/_/g, ' ')}`.slice(0, 300),
    summary: `${plan.reason}. Email "${String(email.subject || '').slice(0, 160)}" from ${email.sender_email || 'unknown'} received ${day(email.received_at) || '?'}${plan.doc_name ? `, document ${plan.doc_name}` : ''}.`.slice(0, 2000),
    next_step: NEXT[plan.outcome] || 'Review the closing document and file it in Home Sales.',
    why: 'A title company told us a home sold. Until it is filed and the transfer is proposed, the old owner stays on the account and the buyer gets no notices.',
    links: [{ kind: 'email', email_message_id: email.id || null, internet_message_id: email.internet_message_id || null }].concat(plan.proposal_id ? [{ kind: 'ownership_change_proposal', id: plan.proposal_id }] : []),
  };
  const { data, error } = await supabase.from('work_items').insert(row).select('id').single();
  if (error) {
    if (String(error.code) === '23505') { const again = await must(supabase.from('work_items').select('id').eq('source_ref', ref).in('status', ['new', 'in_progress', 'waiting']).limit(1), 'work item lookup'); return again[0] ? again[0].id : null; }
    throw new Error(`work item: ${error.message}`);
  }
  await supabase.from('work_item_events').insert({ work_item_id: data.id, event: 'created', actor: ACTOR, detail: { source_ref: ref, outcome: plan.outcome } }).then(({ error: e }) => { if (e) console.warn('[closing-notice] work item event not recorded:', e.message); });
  return data.id;
}

// ---- Apply one plan (writes) ---------------------------------------------------
function ledgerRow(plan, email) {
  const ex = plan.extracted || {};
  return {
    document_key: plan.document_key, email_message_id: email.id || null, internet_message_id: email.internet_message_id || `email:${email.id}`,
    attachment_name: plan.evidence.attachment_name, attachment_sha256: plan.evidence.attachment_sha256, document_kind: plan.kind,
    community_id: plan.community_id || null, property_id: plan.property_id || null, closing_date: plan.closing_date || null, buyer_name: plan.buyer_name || null,
    closing_key: plan.role === 'primary' ? plan.closing_key : (plan.closing_key || null), role: plan.role, status: 'claimed', outcome: plan.outcome, reason: plan.reason || null,
    primary_intake_id: plan.primary_intake_id || null, derivations: plan.derivations || [], hoa_amounts: plan.hoa_amounts || [],
    extracted: { ...ex, source_evidence: undefined, checks: ex.checks || [] }, created_by: ACTOR,
  };
}
async function claim(supabase, plan, email) {
  const { data, error } = await supabase.from('closing_notice_intakes').insert(ledgerRow(plan, email)).select('*').single();
  if (!error) return { row: data };
  if (String(error.code) === '23505') return { conflict: /closing_key|primary_closing/.test(error.message || '') ? 'closing' : 'document' };
  throw new Error(`closing notice intake: ${error.message}`);
}
async function finish(supabase, id, patch) {
  await must(supabase.from('closing_notice_intakes').update({ ...patch, status: 'done' }).eq('id', id).select('id'), 'closing notice intake update');
}

async function applyPlan(supabase, plan, email, doc) {
  let claimed = await claim(supabase, plan, email);
  if (claimed.conflict === 'document') return { action: 'already', document_key: plan.document_key, intake: await intakeByKey(supabase, plan.document_key) };
  if (claimed.conflict === 'closing') {
    // Another notice of this closing won the race: this one attaches to it.
    const prior = await primaryIntake(supabase, plan.closing_key);
    plan = { ...plan, role: 'duplicate', outcome: 'attached_to_existing', primary_intake_id: prior && prior.id, packet_document_id: prior && prior.packet_document_id, proposal_id: prior && prior.proposal_id, reason: 'another notice of this closing was ingested first', fill: {} };
    claimed = await claim(supabase, plan, email);
    if (claimed.conflict) return { action: 'already', document_key: plan.document_key, intake: await intakeByKey(supabase, plan.document_key) };
  }
  return carryOut(supabase, claimed.row, plan, email, doc);
}

// The claimed row's work. Every step is idempotent, so a row left 'claimed' by a crash is resumed.
async function carryOut(supabase, row, plan, email, doc) {
  if (plan.role === 'exception') {
    const wi = await openException(supabase, plan, email);
    await finish(supabase, row.id, { work_item_id: wi, packet_document_id: plan.packet_document_id || null, proposal_id: plan.proposal_id || null });
    return { action: 'exception', outcome: plan.outcome, reason: plan.reason, work_item_id: wi, intake_id: row.id };
  }
  if (plan.role === 'duplicate') {
    if (plan.packet_document_id) await CP.attachEvidence(supabase, plan.packet_document_id, plan.evidence);
    const filled = plan.proposal_id && plan.fill && Object.keys(plan.fill).length
      ? await must(supabase.from('ownership_change_proposals').update(plan.fill).eq('id', plan.proposal_id).eq('status', 'pending').select('id'), 'fill pending transfer') : [];
    if (plan.propose_on_existing && plan.packet_document_id && !plan.proposal_id) {
      const p = await SALE.proposeFromPacket(supabase, { documentId: plan.packet_document_id, buyerEmail: plan.buyer_email || null, buyerPhone: (plan.extracted && plan.extracted.buyer_phone) || null,
        mailingAddress: plan.mailing_address, sourceFilename: doc && !doc.from_body ? doc.name : `email: ${email.subject || ''}` });
      if (p.action === 'refused') {
        const wi = await openException(supabase, { ...plan, outcome: 'proposal_refused', reason: p.reason }, email);
        await finish(supabase, row.id, { packet_document_id: plan.packet_document_id, outcome: 'attached_proposal_refused', reason: p.reason, work_item_id: wi });
        return { action: 'attached', outcome: 'attached_proposal_refused', reason: p.reason, packet_document_id: plan.packet_document_id, work_item_id: wi, intake_id: row.id };
      }
      plan = { ...plan, proposal_id: p.proposal_id || null, outcome: p.action === 'created' ? 'attached_and_proposed' : plan.outcome };
    }
    await finish(supabase, row.id, { outcome: plan.outcome, packet_document_id: plan.packet_document_id || null, proposal_id: plan.proposal_id || null,
      derivations: [...(plan.derivations || []), ...(filled.length ? [{ field: Object.keys(plan.fill), rule: 'filled_blank_on_pending_transfer_from_later_document' }] : [])] });
    return { action: 'attached', outcome: plan.outcome, packet_document_id: plan.packet_document_id || null, proposal_id: plan.proposal_id || null, filled: filled.length ? plan.fill : {}, intake_id: row.id };
  }
  // primary: file the packet with its evidence, then the pending transfer.
  const { data: cm, error: cmErr } = await supabase.from('communities').select('management_company_id').eq('id', plan.community_id).maybeSingle();
  if (cmErr) throw new Error(cmErr.message);
  const packet = await CP.fileClosingPacket(supabase, { communityId: plan.community_id, managementCompanyId: (cm && cm.management_company_id) || null,
    buffer: doc.buffer, fileName: doc.name, mime: doc.mime || 'application/pdf', extracted: plan.extracted, match: { status: 'matched' }, propertyId: plan.property_id });
  if (packet.deduped) await CP.attachEvidence(supabase, packet.id, plan.evidence);
  await must(supabase.from('closing_notice_intakes').update({ packet_document_id: packet.id }).eq('id', row.id).select('id'), 'intake packet link');
  const p = await SALE.proposeFromPacket(supabase, { documentId: packet.id, buyerEmail: plan.buyer_email || null, buyerPhone: plan.extracted.buyer_phone || null,
    mailingAddress: plan.mailing_address, sourceFilename: doc.from_body ? `email: ${email.subject || ''}` : doc.name });
  // Reese's objective for the packet (no check receipts from an email: closing_completion.advance only tracks).
  await require('./closing_completion').advance(supabase, packet.id, { wakeReason: 'closing_notice_ingested' }).catch((e) => console.warn('[closing-notice] packet follow-through not refreshed:', e.message));
  if (p.action === 'refused') {
    const wi = await openException(supabase, { ...plan, outcome: 'proposal_refused', reason: p.reason, packet_document_id: packet.id }, email);
    await finish(supabase, row.id, { outcome: 'filed_proposal_refused', reason: p.reason, work_item_id: wi });
    return { action: 'filed', outcome: 'filed_proposal_refused', reason: p.reason, packet_document_id: packet.id, work_item_id: wi, intake_id: row.id };
  }
  await finish(supabase, row.id, { proposal_id: p.proposal_id || null, outcome: p.action === 'created' ? 'filed_and_proposed' : 'filed_transfer_already_pending' });
  return { action: 'filed', outcome: p.action === 'created' ? 'filed_and_proposed' : 'filed_transfer_already_pending', packet_document_id: packet.id, proposal_id: p.proposal_id || null, intake_id: row.id };
}

// ---- Entry points --------------------------------------------------------------
async function loadEmail(supabase, emailId) {
  return must(supabase.from('email_messages').select('id, mailbox, graph_id, internet_message_id, direction, persona, subject, sender_email, sender_name, received_at, body_full, body_preview, has_attachments, community_id, classification')
    .eq('id', emailId).maybeSingle(), 'email');
}
function defaultAttachments(m) {
  if (!m.has_attachments || !m.graph_id) return Promise.resolve([]);
  return require('../email/graph_attachments').listAndFetchAttachments(m.mailbox, m.graph_id);
}

/**
 * Ingest one email routed to Reese. Returns { action, detect, documents: [...] }.
 * deps: { anthropic, loadAttachments(m), read(doc) } (tests). dryRun writes nothing.
 */
async function ingestEmail(supabase, emailOrId, { dryRun = false, deps = {}, force = false } = {}) {
  if (!dryRun && String(process.env.CLOSING_NOTICE_INGEST || '').toLowerCase() === 'off') return { action: 'disabled' };
  const email = typeof emailOrId === 'string' ? await loadEmail(supabase, emailOrId) : emailOrId;
  if (!email) return { action: 'not_found' };
  if (!force && !isReeseInbound(email)) return { action: 'not_reese' };
  let attachments = null;
  const names = async () => { if (attachments == null) attachments = await (deps.loadAttachments || defaultAttachments)(email); return attachments; };
  let det = detectClosingNotice({ subject: email.subject, body: email.body_full || email.body_preview, attachmentNames: [] });
  if (!det.is && email.has_attachments) det = detectClosingNotice({ subject: email.subject, body: email.body_full || email.body_preview, attachmentNames: (await names()).map((a) => a.name) });
  if (!det.is) return { action: 'not_a_notice', detect: det };
  // The ledger must exist (migration 618) before anything is written.
  if (!dryRun) {
    const { error } = await supabase.from('closing_notice_intakes').select('id').limit(1);
    if (error) { console.warn('[closing-notice] intake ledger unavailable; nothing filed:', JSON.stringify({ email: email.id, error: error.message })); return { action: 'not_enabled', detect: det, error: error.message }; }
  }
  let atts;
  try { atts = email.has_attachments ? await names() : []; }
  catch (e) { atts = [{ name: '(attachments)', buffer: null, unavailable: `attachments could not be fetched from the mailbox (${String(e.message).slice(0, 80)})` }]; }
  const { docs, unreadable } = documentsFor(email, atts);
  const out = [];
  for (const u of unreadable) {
    const key = docKey(email, sha256(`unreadable:${u.name}`));
    const plan = { document_key: key, kind: det.kind, doc_name: u.name, role: 'exception', outcome: 'unreadable', reason: `the attachment "${u.name}" could not be read (${u.reason})`,
      community_id: email.community_id || null, evidence: { key, attachment_name: u.name, attachment_sha256: sha256(`unreadable:${u.name}`) } };
    out.push(dryRun ? plan : await applyOrResume(supabase, plan, email, null));
  }
  for (const d of docs) {
    const doc = { ...d, key: docKey(email, d.sha) };
    if (!dryRun) {
      const existing = await intakeByKey(supabase, doc.key);
      if (existing && existing.status === 'done') { out.push({ action: 'already', document_key: doc.key, outcome: existing.outcome, intake_id: existing.id, packet_document_id: existing.packet_document_id, proposal_id: existing.proposal_id }); continue; }
    }
    let plan;
    try {
      const read = deps.read ? await deps.read(doc) : null;
      plan = await planDocument(supabase, { email, doc, kind: det.kind, read, anthropic: deps.anthropic || defaultAnthropic() });
    } catch (e) {
      console.error('[closing-notice] planning failed:', JSON.stringify({ email: email.id, doc: doc.name, error: e.message }));
      out.push({ action: 'error', document_key: doc.key, error: e.message }); continue;
    }
    out.push(dryRun ? plan : await applyOrResume(supabase, plan, email, doc));
  }
  return { action: dryRun ? 'planned' : 'ingested', detect: det, documents: out };
}

async function applyOrResume(supabase, plan, email, doc) {
  try {
    const existing = await intakeByKey(supabase, plan.document_key);
    if (existing && existing.status === 'claimed') return carryOut(supabase, existing, { ...plan, role: existing.role }, email, doc);
    if (existing) return { action: 'already', document_key: plan.document_key, outcome: existing.outcome, intake_id: existing.id };
    return await applyPlan(supabase, plan, email, doc);
  } catch (e) {
    console.error('[closing-notice] apply failed:', JSON.stringify({ email: email.id, doc: plan.doc_name, error: e.message }));
    return { action: 'error', document_key: plan.document_key, error: e.message };
  }
}

let _anthropic = null;
function defaultAnthropic() {
  if (!_anthropic) { const Anthropic = require('../ai/anthropic'); _anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY }); }
  return _anthropic;
}

module.exports = { hasZip, ingestEmail, planDocument, detectClosingNotice, isReeseInbound, deriveBuyerMailing, buyersMatch, buyerKey, closingKey, documentsFor, docKey, fillFor, ACTOR };
