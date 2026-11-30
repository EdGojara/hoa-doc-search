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

module.exports = { openClosingSale, removeUnclosedSale, packetForClosing, saleFieldsFromPacket, recordExecutedClosing, tenureOwner, proposeFromPacket, sellerMatchesOwner, nameWords };
