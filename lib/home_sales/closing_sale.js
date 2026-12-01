// ============================================================================
// lib/home_sales/closing_sale.js  (Ed 2026-11-28: closing packets are recorded, not only transferred)
// ----------------------------------------------------------------------------
// The ONE place a closing's home_sales row is opened (record-closing and the owner closing
// package both use it). A closing is "recorded" in Home Sales when a home_sales row closed by
// approve_ownership_proposal points at the scanned packet (source_document_id).
//
// WHY: the owner closing package transferred 14 builder lots through approve_ownership_proposal
// but never opened a home_sales row, so the two lots whose packets were on file still listed as
// "Closing packets not yet recorded" and their oversight items never advanced.
//
//   openClosingSale       record-closing's sale row (status requested), or the existing request
//   packetForClosing      the filed packet for a lot and settlement date (exactly one, or none)
//   saleFieldsFromPacket  the sale fields a packet supplies (PURE)
//   recordExecutedClosing for a transfer ALREADY approved without a sale row: the closed row,
//                         linked to the proposal and the packet (the backfill and Reese's
//                         follow-through). Record-keeping only: no ledger, GL or ownership row.
//   proposeFromPacket     a RESALE packet on file with no transfer yet: the pending transfer
//                         (ownership_change_proposals, the same insert record-closing makes) at the
//                         packet's settlement date, for the owner closing package (Ed 2026-11-28).
//                         Nothing is approved here; the package's one authorization approves it.
// Nothing here posts anything.
// ============================================================================
async function must(q, what) { const { data, error } = await q; if (error) throw new Error(`${what}: ${error.message}`); return data; }
const day = (d) => (d == null ? null : String(d).slice(0, 10));
const parseNotes = (s) => { try { return JSON.parse(s || '{}') || {}; } catch (_) { return {}; } };

// The sale row for a closing being recorded now: the existing open request for the lot, or a new
// row (status requested; approve_ownership_proposal closes it in the transfer transaction).
// Returns { saleId, created } or { error, status } for the caller to report.
async function openClosingSale(supabase, { communityId, propertyId, saleId = null, fields }) {
  if (saleId) {
    const existing = await must(supabase.from('home_sales').select('id, property_id, status').eq('id', saleId).maybeSingle(), 'home sale');
    if (!existing || existing.property_id !== propertyId) return { error: 'home_sale_not_found_for_this_property', status: 404 };
    if (!['requested', 'disclosed'].includes(existing.status)) return { error: 'home_sale_already_' + existing.status, status: 409 };
    await must(supabase.from('home_sales').update(fields).eq('id', saleId).select('id'), 'home sale update');
    return { saleId, created: false };
  }
  const created = await must(supabase.from('home_sales').insert({ community_id: communityId, property_id: propertyId, status: 'requested', request_source: 'other', ...fields }).select('id').single(), 'home sale insert');
  return { saleId: created.id, created: true };
}

// A sale row this request created is removed when the transfer is refused (never a closed one).
async function removeUnclosedSale(supabase, saleId) {
  if (!saleId) return;
  const { error } = await supabase.from('home_sales').delete().eq('id', saleId).neq('status', 'closed');
  if (error) console.warn('[home-sales] could not remove unclosed sale row', saleId, error.message);
}

// The closing packet filed for this lot and settlement date. Two packets for one closing is
// ambiguous: none is linked (a person picks), never a guess.
async function packetForClosing(supabase, { communityId, propertyId, settlementDate }) {
  if (!propertyId || !settlementDate) return null;
  const docs = await must(supabase.from('library_documents').select('id, uploaded_at, uploaded_by, extraction_notes').eq('community_id', communityId).eq('category', 'scanned_mail')
    .like('extraction_notes', '%"kind":"closing_packet"%').like('extraction_notes', `%"property_id":"${propertyId}"%`).limit(20), 'closing packets');
  const hits = (docs || []).map((d) => ({ id: d.id, uploaded_at: d.uploaded_at, uploaded_by: d.uploaded_by || null, notes: parseNotes(d.extraction_notes) }))
    .filter((d) => d.notes.kind === 'closing_packet' && d.notes.property_id === propertyId && day(d.notes.closing_date) === day(settlementDate));
  if (hits.length > 1) { console.warn('[home-sales] two closing packets for one closing; none linked', JSON.stringify({ propertyId, settlementDate, ids: hits.map((h) => h.id) })); return null; }
  return hits[0] || null;
}

// PURE: what a filed packet supplies to the sale row. Association checks stay in Check Receipts;
// only the management company's fee (not Association money) is noted on the sale.
function saleFieldsFromPacket({ packet, sellerContactId = null, sellerName = null, buyerName, recordedBy }) {
  const n = (packet && packet.notes) || {};
  const checks = Array.isArray(n.checks) ? n.checks : [];
  const mgmt = checks.filter((c) => c && c.classification === 'BEDROCK_FEE' && Number(c.amount_cents) > 0).reduce((t, c) => t + Number(c.amount_cents), 0);
  return {
    seller_contact_id: sellerContactId, seller_name: sellerName,
    closing_notice_received_at: day(packet && packet.uploaded_at) || new Date().toISOString().slice(0, 10),
    buyer_name: String(buyerName || n.buyer_name || '').trim() || null,
    buyer_mailing_address: n.buyer_mailing_address || null,
    management_transfer_fee_cents: mgmt || null,
    source_document_id: packet ? packet.id : null,
    raw_extraction: { source: 'closing_packet', closing_packet_document_id: packet ? packet.id : null, closing_checks: checks, title_company_name: n.title_company_name || null,
      seller_on_document: n.seller_name || null, buyer_on_document: n.buyer_name || null, recorded_by: recordedBy || null },
    notes: 'Recorded from the scanned closing packet on file',
  };
}

// The seller named on a tenure (first owner by primary flag), for the sale row.
async function tenureOwner(supabase, tenureId) {
  if (!tenureId) return { contact_id: null, name: null };
  const rows = await must(supabase.from('property_ownerships').select('contact_id, is_primary, contacts(full_name)').eq('tenure_id', tenureId).limit(10), 'tenure owners');
  const sorted = (rows || []).slice().sort((a, b) => Number(!!b.is_primary) - Number(!!a.is_primary));
  return { contact_id: sorted[0] ? sorted[0].contact_id : null, name: sorted.map((r) => r.contacts && r.contacts.full_name).filter(Boolean).join(' & ') || null };
}

/**
 * A transfer already approved (e.g. the 14 Lennar closings of authorization 39D32973) whose packet
 * no sale points at: write the CLOSED home_sales row approve_ownership_proposal would have closed,
 * linked to the proposal and the packet. Idempotent: an existing link, or a closed sale for the lot
 * and date, is reported and nothing is written. dryRun writes nothing.
 * Returns { action: 'created'|'already'|'skipped'|'would_create', sale_id?, reason?, row? }.
 */
async function recordExecutedClosing(supabase, { documentId, dryRun = false, recordedBy = 'reese (closing packet follow-through)' }) {
  const doc = await must(supabase.from('library_documents').select('id, community_id, uploaded_at, uploaded_by, extraction_notes').eq('id', documentId).maybeSingle(), 'packet');
  if (!doc) return { action: 'skipped', reason: 'packet not found' };
  const notes = parseNotes(doc.extraction_notes);
  if (notes.kind !== 'closing_packet') return { action: 'skipped', reason: 'not a closing packet' };
  if (!notes.property_id || !notes.closing_date) return { action: 'skipped', reason: 'packet has no matched lot or settlement date' };
  const linked = await must(supabase.from('home_sales').select('id, status').eq('source_document_id', documentId).limit(1), 'linked sale');
  if (linked.length) return { action: 'already', sale_id: linked[0].id, reason: `a ${linked[0].status} sale already points at the packet` };
  const closed = await must(supabase.from('home_sales').select('id').eq('property_id', notes.property_id).eq('closing_date', day(notes.closing_date)).eq('status', 'closed').limit(1), 'closed sale');
  if (closed.length) return { action: 'already', sale_id: closed[0].id, reason: 'a closed sale for this lot and settlement date exists' };
  const props = await must(supabase.from('ownership_change_proposals').select('id, community_id, property_id, status, effective_start_date, proposed_owner_name, home_sale_id, seller_tenure_id, buyer_tenure_id, reviewed_at')
    .eq('property_id', notes.property_id).eq('status', 'approved').eq('effective_start_date', day(notes.closing_date)).limit(5), 'approved transfer');
  if (props.length !== 1) return { action: 'skipped', reason: props.length ? 'more than one approved transfer for this lot and date' : 'no approved transfer for this lot and settlement date yet' };
  const p = props[0];
  if (p.home_sale_id) return { action: 'already', sale_id: p.home_sale_id, reason: 'the transfer already names a sale' };
  if (p.community_id !== doc.community_id) return { action: 'skipped', reason: 'the transfer is in another community' };
  const seller = await tenureOwner(supabase, p.seller_tenure_id);
  const buyer = await tenureOwner(supabase, p.buyer_tenure_id);
  const packet = { id: doc.id, uploaded_at: doc.uploaded_at, notes };
  const row = { community_id: p.community_id, property_id: p.property_id, status: 'closed', request_source: 'title_company', closing_date: day(p.effective_start_date),
    ...saleFieldsFromPacket({ packet, sellerContactId: seller.contact_id, sellerName: seller.name, buyerName: p.proposed_owner_name, recordedBy }),
    buyer_contact_id: buyer.contact_id, ownership_proposal_id: p.id, ownership_updated_at: p.reviewed_at || null,
    seller_final_balance_cents: null,   // not captured when the transfer ran; never shown as "cleared"
    notes: 'Recorded from the scanned closing packet after the owner-authorized transfer (the transfer had no sale row)' };
  if (dryRun) return { action: 'would_create', row, proposal_id: p.id };
  const ins = await must(supabase.from('home_sales').insert(row).select('id').single(), 'closed sale insert');
  // The transfer names its sale (only when it named none: never re-pointed).
  const upd = await must(supabase.from('ownership_change_proposals').update({ home_sale_id: ins.id }).eq('id', p.id).is('home_sale_id', null).select('id'), 'transfer link');
  if (!upd.length) console.warn('[home-sales] transfer already named a sale; sale row kept for the packet', JSON.stringify({ proposal: p.id, sale: ins.id }));
  return { action: 'created', sale_id: ins.id, proposal_id: p.id, row };
}

// The seller named on a closing document must be the owner of record (record-closing's rule, shared).
const NAME_NOISE = new Set(['llc', 'inc', 'co', 'corp', 'company', 'ltd', 'lp', 'llp', 'homes', 'home', 'trust', 'trustee', 'trustees',
  'revocable', 'living', 'family', 'estate', 'the', 'and', 'of', 'et', 'al', 'ux', 'mr', 'mrs', 'ms', 'jr', 'sr']);
function nameWords(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter((w) => w.length >= 2 && !NAME_NOISE.has(w));
}
function sellerMatchesOwner(docSeller, ownerName) {
  const owner = new Set(nameWords(ownerName));
  return nameWords(docSeller).some((w) => owner.has(w));
}

/**
 * The pending transfer for a resale whose closing packet is on file (Reese, Ed 2026-11-28): the same
 * ownership_change_proposals insert record-closing makes (source title_company, status pending, the
 * packet's settlement date), without approving it. The owner closing package carries it under one
 * authorization; approve_ownership_proposal then records it with the packet's sale row.
 * Refused (nothing written): a packet that is not matched to a lot or has no settlement date, a lot
 * without exactly one current owner, a packet seller who is not the owner of record (the sequential
 * closing rule), a transfer already pending or recorded for this lot and date.
 * A packet that names no seller takes the owner of record and says so (seller_source).
 * buyerEmail: null leaves the buyer email blank (e.g. a contact collision). mailingAddress overrides the
 * packet's reading (closing notice ingestion completes it from the property record). dryRun writes nothing.
 * Returns { action: 'created'|'would_create'|'already'|'refused', proposal_id?, reason?, row? }.
 */
async function proposeFromPacket(supabase, { documentId, packet = null, buyerEmail = null, buyerPhone = null, mailingAddress = undefined, sourceFilename = null, dryRun = false }) {
  // packet: a reading not yet filed ({ community_id, notes }), for a dry run only (the closing notice
  // ingestion's preview runs this same function before anything is on file).
  if (packet && !dryRun) throw new Error('proposeFromPacket: an unfiled packet is for a dry run only');
  const doc = packet ? { id: null, community_id: packet.community_id, extraction_notes: JSON.stringify(packet.notes || {}) }
    : await must(supabase.from('library_documents').select('id, community_id, extraction_notes').eq('id', documentId).maybeSingle(), 'packet');
  if (!doc) return { action: 'refused', reason: 'packet not found' };
  const n = parseNotes(doc.extraction_notes);
  if (n.kind !== 'closing_packet') return { action: 'refused', reason: 'not a closing packet' };
  const settle = day(n.closing_date);
  if (!n.property_id || !/^\d{4}-\d{2}-\d{2}$/.test(String(settle || ''))) return { action: 'refused', reason: 'the packet has no matched lot or settlement date' };
  if (!String(n.buyer_name || '').trim()) return { action: 'refused', reason: 'the packet names no buyer' };
  const props = await must(supabase.from('ownership_change_proposals').select('id, status, effective_start_date').eq('property_id', n.property_id).in('status', ['pending', 'approved']).limit(50), 'transfers');
  const pending = props.filter((p) => p.status === 'pending');
  const same = props.find((p) => p.status === 'approved' && day(p.effective_start_date) === settle);
  if (same) return { action: 'already', proposal_id: same.id, reason: 'a transfer for this lot and settlement date is already recorded' };
  if (pending.length) return { action: 'already', proposal_id: pending[0].id, reason: `a transfer is already pending for this lot (${day(pending[0].effective_start_date) || 'no date'})` };
  const own = await must(supabase.from('v_current_property_owners').select('owner_contact_id, owner_name, owner_email, tenure_id').eq('property_id', n.property_id).limit(2), 'owner of record');
  if (own.length !== 1 || !own[0].owner_contact_id) return { action: 'refused', reason: own.length ? 'more than one current owner on file' : 'no current owner on file; record the seller first' };
  const o = own[0];
  let sellerSource = 'packet';
  if (String(n.seller_name || '').trim()) {
    if (!sellerMatchesOwner(n.seller_name, o.owner_name)) return { action: 'refused', reason: `the packet's seller is not the owner on file; if this lot sold more than once, record the earlier closing first` };
  } else sellerSource = 'owner_of_record';
  const row = {
    property_id: n.property_id, community_id: doc.community_id,
    current_contact_id: o.owner_contact_id, current_owner_name: o.owner_name, current_owner_email: o.owner_email || null,
    proposed_owner_name: String(n.buyer_name).trim(), proposed_owner_email: buyerEmail || null, proposed_owner_phone: buyerPhone || null,
    // mailingAddress: the completed address (e.g. city/state/ZIP from the property record when the
    // buyer's mailing address is the lot itself); else the packet's reading.
    proposed_mailing_address: (mailingAddress !== undefined ? mailingAddress : n.buyer_mailing_address) || null,
    source: 'title_company', status: 'pending', effective_start_date: settle,
    ...(sourceFilename ? { source_filename: String(sourceFilename).slice(0, 300) } : {}),
  };
  if (dryRun) return { action: 'would_create', row, seller_source: sellerSource };
  const ins = await must(supabase.from('ownership_change_proposals').insert(row).select('id').single(), 'transfer insert');
  return { action: 'created', proposal_id: ins.id, seller_source: sellerSource };
}

// ============================================================================
// Every recorded transfer has exactly one sale row (Ed 2026-11-30).
// ----------------------------------------------------------------------------
// WHY: approve_ownership_proposal closes a sale row only when one is handed to it. Ownership Review
// approvals and the owner transfer package's lots without a filed packet passed none, so those
// closings changed ownership but never reached Home Sales.
// ensureSaleForTransfer runs after every approval that did not close a sale, and the backfill uses
// it for transfers already approved. Record-keeping only: it writes home_sales and the proposal's
// home_sale_id link, never ownership, contacts, ledger, charges, fees or GL.
//
// Money is never assumed: balance_cents, seller_final_balance_cents, transfer_fee_cents and
// management_transfer_fee_cents stay NULL unless a filed document supplies them, and the row's notes
// say what is missing (NEEDS_REVIEW_PREFIX) so the list shows "UNKNOWN / needs review", not $0.
//
// One row per transfer: the proposal's home_sale_id is set with a compare-and-set (only while it is
// NULL), so two concurrent runs cannot both link a sale; the loser removes the row it inserted.
// ============================================================================
const NEEDS_REVIEW_PREFIX = 'NEEDS REVIEW:';

// PURE: what a closed transfer's sale row is still missing (labels for notes and Reese's report).
function missingSaleInfo(sale) {
  const s = sale || {};
  const out = [];
  if (s.seller_final_balance_cents == null) out.push('seller final balance');
  if (s.transfer_fee_cents == null) out.push('association transfer fee');
  if (s.management_transfer_fee_cents == null) out.push('management transfer fee');
  if (!s.source_document_id) out.push('closing document / settlement statement');
  if (!String(s.buyer_mailing_address || '').trim() && !s.buyer_contact_id) out.push('buyer contact or mailing address');
  return out;
}

// PURE: the review note for a sale row recorded from a transfer.
function reviewNote(missing, origin) {
  const why = origin || 'Recorded from the approved ownership transfer';
  return missing.length ? `${NEEDS_REVIEW_PREFIX} ${missing.join('; ')} not on file. ${why}; nothing was assumed to be zero.` : why + '.';
}

/**
 * The sale row for an APPROVED transfer: created when it has none, completed (blank, non-money
 * fields only) when it has one. Idempotent; dryRun writes nothing.
 * Returns { action: 'created'|'would_create'|'updated'|'would_update'|'already'|'skipped'|'duplicate', sale_id?, reason?, row? }.
 */
async function ensureSaleForTransfer(supabase, { proposalId, dryRun = false, recordedBy = 'ownership transfer', origin = null }) {
  const p = await must(supabase.from('ownership_change_proposals')
    .select('id, community_id, property_id, status, source, effective_start_date, reviewed_at, current_owner_name, proposed_owner_name, proposed_owner_email, proposed_mailing_address, home_sale_id, seller_tenure_id, buyer_tenure_id')
    .eq('id', proposalId).maybeSingle(), 'transfer');
  if (!p) return { action: 'skipped', reason: 'transfer not found' };
  if (p.status !== 'approved') return { action: 'skipped', reason: `transfer is ${p.status}, not approved` };
  const closing = day(p.effective_start_date);
  if (!closing) return { action: 'skipped', reason: 'approved transfer has no settlement date' };

  // 1) A sale already tied to this transfer (by its link or the sale's back-reference).
  const byProposal = await must(supabase.from('home_sales').select('id, status, property_id, closing_date, buyer_name, buyer_contact_id, seller_name, seller_contact_id, ownership_proposal_id, ownership_updated_at, buyer_mailing_address')
    .eq('ownership_proposal_id', p.id).limit(5), 'sale for transfer');
  if (byProposal.length > 1) return { action: 'duplicate', sale_id: byProposal[0].id, reason: `${byProposal.length} sale rows point at this transfer; a person must merge them` };
  let sale = byProposal[0] || null;
  if (!sale && p.home_sale_id) {
    sale = await must(supabase.from('home_sales').select('id, status, property_id, closing_date, buyer_name, buyer_contact_id, seller_name, seller_contact_id, ownership_proposal_id, ownership_updated_at, buyer_mailing_address').eq('id', p.home_sale_id).maybeSingle(), 'linked sale');
  }
  const seller = await tenureOwner(supabase, p.seller_tenure_id);
  const buyer = await tenureOwner(supabase, p.buyer_tenure_id);
  if (sale) {
    if (sale.property_id !== p.property_id) return { action: 'skipped', sale_id: sale.id, reason: 'the linked sale is for another lot' };
    // Fill blanks only; never overwrite, never a money field.
    const want = { closing_date: closing, buyer_name: p.proposed_owner_name || null, buyer_contact_id: buyer.contact_id,
      seller_name: seller.name || p.current_owner_name || null, seller_contact_id: seller.contact_id, ownership_proposal_id: p.id,
      ownership_updated_at: p.reviewed_at || null, buyer_mailing_address: p.proposed_mailing_address || null };
    const patch = {};
    for (const [k, v] of Object.entries(want)) if (v != null && sale[k] == null) patch[k] = v;
    const needLink = p.home_sale_id !== sale.id && !p.home_sale_id;
    if (!Object.keys(patch).length && !needLink) return { action: 'already', sale_id: sale.id, reason: 'the transfer already has its sale row' };
    if (dryRun) return { action: 'would_update', sale_id: sale.id, patch, link: needLink };
    if (Object.keys(patch).length) await must(supabase.from('home_sales').update(patch).eq('id', sale.id).select('id'), 'sale update');
    if (needLink) await must(supabase.from('ownership_change_proposals').update({ home_sale_id: sale.id }).eq('id', p.id).is('home_sale_id', null).select('id'), 'transfer link');
    return { action: 'updated', sale_id: sale.id, patch, link: needLink };
  }

  // 2) A closed sale for this lot and date that names no transfer: the same closing, link it.
  const unlinked = await must(supabase.from('home_sales').select('id').eq('property_id', p.property_id).eq('closing_date', closing).eq('status', 'closed').is('ownership_proposal_id', null).limit(2), 'closed sale for lot');
  if (unlinked.length === 1) {
    if (dryRun) return { action: 'would_update', sale_id: unlinked[0].id, patch: { ownership_proposal_id: p.id }, link: true };
    await must(supabase.from('home_sales').update({ ownership_proposal_id: p.id }).eq('id', unlinked[0].id).is('ownership_proposal_id', null).select('id'), 'sale link');
    await must(supabase.from('ownership_change_proposals').update({ home_sale_id: unlinked[0].id }).eq('id', p.id).is('home_sale_id', null).select('id'), 'transfer link');
    return { action: 'updated', sale_id: unlinked[0].id, patch: { ownership_proposal_id: p.id }, link: true };
  }

  // 2b) The lot's one open resale request (logged before the closing, never tied to a transfer): this
  // closing is that sale, so it is closed and linked rather than a second row opened beside it.
  const open = await must(supabase.from('home_sales').select('id, request_received_at, seller_name, seller_contact_id, buyer_name, buyer_mailing_address').eq('property_id', p.property_id).in('status', ['requested', 'disclosed']).is('ownership_proposal_id', null).limit(2), 'open request for lot');
  if (open.length === 1 && (!open[0].request_received_at || day(open[0].request_received_at) <= closing)) {
    const o = open[0];
    const patch = { status: 'closed', closing_date: closing, ownership_proposal_id: p.id, ownership_updated_at: p.reviewed_at || null, buyer_contact_id: buyer.contact_id };
    if (!o.buyer_name && p.proposed_owner_name) patch.buyer_name = p.proposed_owner_name;
    if (!o.buyer_mailing_address && p.proposed_mailing_address) patch.buyer_mailing_address = p.proposed_mailing_address;
    if (!o.seller_name && (seller.name || p.current_owner_name)) patch.seller_name = seller.name || p.current_owner_name;
    if (!o.seller_contact_id && seller.contact_id) patch.seller_contact_id = seller.contact_id;
    if (dryRun) return { action: 'would_update', sale_id: o.id, patch, link: true };
    const upd = await must(supabase.from('home_sales').update(patch).eq('id', o.id).in('status', ['requested', 'disclosed']).is('ownership_proposal_id', null).select('id'), 'request close');
    if (upd.length) {
      await must(supabase.from('ownership_change_proposals').update({ home_sale_id: o.id }).eq('id', p.id).is('home_sale_id', null).select('id'), 'transfer link');
      return { action: 'updated', sale_id: o.id, patch, link: true };
    }
  }

  // 3) A new closed row from what is on file: the transfer, its tenures, and the filed packet if exactly one.
  let packet = null;
  try { packet = await packetForClosing(supabase, { communityId: p.community_id, propertyId: p.property_id, settlementDate: closing }); }
  catch (e) { console.warn('[home-sales] packet lookup failed; sale recorded without it', JSON.stringify({ proposal: p.id, error: e.message })); }
  if (packet) {
    const taken = await must(supabase.from('home_sales').select('id').eq('source_document_id', packet.id).limit(1), 'packet sale');
    if (taken.length) packet = null;   // the packet already belongs to another sale row: never two rows on one document
  }
  const fromPacket = packet ? saleFieldsFromPacket({ packet, sellerContactId: seller.contact_id, sellerName: seller.name, buyerName: p.proposed_owner_name, recordedBy }) : null;
  const row = {
    community_id: p.community_id, property_id: p.property_id, status: 'closed',
    request_source: p.source === 'title_company' ? 'title_company' : 'other',
    seller_contact_id: seller.contact_id, seller_name: seller.name || p.current_owner_name || null,
    closing_date: closing, buyer_name: p.proposed_owner_name || null, buyer_email: p.proposed_owner_email || null,
    buyer_mailing_address: p.proposed_mailing_address || (fromPacket && fromPacket.buyer_mailing_address) || null,
    buyer_contact_id: buyer.contact_id,
    closing_notice_received_at: fromPacket ? fromPacket.closing_notice_received_at : null,
    // Unknown money stays NULL (never 0). Only a filed packet's management-fee check is taken.
    balance_cents: null, seller_final_balance_cents: null, transfer_fee_cents: null,
    management_transfer_fee_cents: fromPacket ? fromPacket.management_transfer_fee_cents : null,
    source_document_id: packet ? packet.id : null,
    raw_extraction: { source: 'ownership_transfer', ownership_proposal_id: p.id, proposal_source: p.source, recorded_by: recordedBy,
      ...(fromPacket ? { closing_packet: fromPacket.raw_extraction } : {}) },
    ownership_proposal_id: p.id, ownership_updated_at: p.reviewed_at || null,
  };
  row.notes = reviewNote(missingSaleInfo(row), origin);
  if (dryRun) return { action: 'would_create', row };
  const ins = await must(supabase.from('home_sales').insert(row).select('id').single(), 'sale insert');
  const linked = await must(supabase.from('ownership_change_proposals').update({ home_sale_id: ins.id }).eq('id', p.id).is('home_sale_id', null).select('id'), 'transfer link');
  if (!linked.length) {
    // Another run linked a sale first: keep theirs, remove ours (it was just written, nothing points at it).
    await must(supabase.from('home_sales').delete().eq('id', ins.id).select('id'), 'duplicate sale removal');
    const again = await must(supabase.from('ownership_change_proposals').select('home_sale_id').eq('id', p.id).maybeSingle(), 'transfer');
    return { action: 'already', sale_id: again && again.home_sale_id, reason: 'another run recorded the sale first' };
  }
  return { action: 'created', sale_id: ins.id, row };
}

// Communities whose transfers are reconciled: active clients only (no demo/sandbox tenant, no
// prospect, nothing archived; Eaglewood is archived and also excluded by name as a guard).
function reconcilableCommunity(c) {
  if (!c) return false;
  if (c.is_demo === true) return false;
  let demoCo = null; try { demoCo = require('../company').DEMO_MGMT_CO_ID; } catch (_) { demoCo = null; }
  if (demoCo && String(c.management_company_id || '') === demoCo) return false;
  if (['archived', 'prospect'].includes(String(c.management_status || ''))) return false;
  if (/eaglewood|bedrock|sandbox|demo/i.test(`${c.name || ''} ${c.slug || ''}`)) return false;
  return true;
}

/**
 * Reconciliation: every transfer approved on or after its community's cutover has exactly one sale
 * row (by ownership_proposal_id) and names it. Read-only.
 * Returns { checked, ok, missing: [...], duplicates: [...], unlinked: [...], communities }.
 */
async function reconcileTransfersToSales(supabase) {
  const comms = await must(supabase.from('communities').select('id, name, slug, is_demo, management_company_id, management_status, gl_cutover_date'), 'communities');
  const inScope = new Map(comms.filter(reconcilableCommunity).map((c) => [c.id, c]));
  const props = await must(supabase.from('ownership_change_proposals').select('id, community_id, property_id, effective_start_date, reviewed_at, home_sale_id, source').eq('status', 'approved').limit(5000), 'approved transfers');
  const scoped = props.filter((p) => {
    const c = inScope.get(p.community_id); if (!c) return false;
    return !c.gl_cutover_date || day(p.reviewed_at) >= day(c.gl_cutover_date);
  });
  const sales = scoped.length ? await must(supabase.from('home_sales').select('id, ownership_proposal_id').in('ownership_proposal_id', scoped.map((p) => p.id)).limit(10000), 'sales') : [];
  const byP = new Map(); for (const s of sales) byP.set(s.ownership_proposal_id, [...(byP.get(s.ownership_proposal_id) || []), s.id]);
  const missing = []; const duplicates = []; const unlinked = [];
  for (const p of scoped) {
    const ids = byP.get(p.id) || [];
    const c = inScope.get(p.community_id);
    const tag = { proposal_id: p.id, community: c.name, property_id: p.property_id, closing_date: day(p.effective_start_date), source: p.source };
    if (!ids.length) missing.push(tag);
    else if (ids.length > 1) duplicates.push({ ...tag, sale_ids: ids });
    else if (p.home_sale_id !== ids[0]) unlinked.push({ ...tag, sale_id: ids[0], proposal_names: p.home_sale_id || null });
  }
  const perCommunity = {};
  for (const p of scoped) { const n = inScope.get(p.community_id).name; perCommunity[n] = (perCommunity[n] || 0) + 1; }
  return { checked: scoped.length, ok: !missing.length && !duplicates.length && !unlinked.length, missing, duplicates, unlinked, communities: perCommunity, scoped };
}

module.exports = { openClosingSale, removeUnclosedSale, packetForClosing, saleFieldsFromPacket, recordExecutedClosing, tenureOwner, proposeFromPacket, sellerMatchesOwner, nameWords,
  ensureSaleForTransfer, reconcileTransfersToSales, reconcilableCommunity, missingSaleInfo, reviewNote, NEEDS_REVIEW_PREFIX };
