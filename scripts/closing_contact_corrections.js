#!/usr/bin/env node
// ============================================================================
// scripts/closing_contact_corrections.js  (Ed 2026-11-29)
// ----------------------------------------------------------------------------
// READ-ONLY. Closings already processed (executed transfers, closed Home Sales rows,
// filed closing packets, pending title-company transfers) whose new homeowner record is
// missing a mailing city / ZIP, an email or a phone that a source document or the
// property record supports. Each proposed correction carries its evidence. NOTHING is
// changed: the list is for Reese (and a person) to apply through the existing paths
// (Homeowner 360 mailing address, contact edit).
//
//   node scripts/closing_contact_corrections.js [--out file.json] [--names]
//
// Without --names, people print as initials.
// ============================================================================
require('dotenv').config({ quiet: true });
const fs = require('fs');
const { createClient } = require('@supabase/supabase-js');
const ING = require('../lib/home_sales/closing_notice_ingest');
const { normalizeAddress } = require('../lib/entity_resolution');
const { fetchAllQuery } = require('../lib/db/fetch_all');

const args = process.argv.slice(2);
const showNames = args.includes('--names');
const outFile = args.includes('--out') ? args[args.indexOf('--out') + 1] : null;
const initials = (s) => (showNames ? s : String(s || '').split(/[\s,&]+/).filter((w) => /^[A-Za-z]/.test(w) && !/^(and|llc|inc|the|of)$/i.test(w)).map((w) => w[0].toUpperCase() + '.').join('') || '?');
const day = (d) => (d == null ? null : String(d).slice(0, 10));
async function must(q, what) { const { data, error } = await q; if (error) throw new Error(`${what}: ${error.message}`); return data; }
const sameStreet = (a, b) => { const x = normalizeAddress(a).canonical; return !!x && x === normalizeAddress(b).canonical; };
const notes = (s) => { try { return JSON.parse(s || '{}') || {}; } catch (_) { return {}; } };
const chunk = (xs, n) => { const out = []; for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n)); return out; };

async function byIds(supabase, table, select, col, ids) {
  const out = [];
  for (const c of chunk([...new Set(ids.filter(Boolean))], 200)) out.push(...await must(supabase.from(table).select(select).in(col, c).limit(1000), table));
  return out;
}

async function main() {
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const proposals = await fetchAllQuery(() => supabase.from('ownership_change_proposals')
    .select('id, community_id, property_id, status, source, effective_start_date, proposed_owner_name, proposed_owner_email, proposed_owner_phone, proposed_mailing_address, home_sale_id, buyer_tenure_id, reviewed_at')
    .in('status', ['approved', 'pending']).in('source', ['title_company', 'estoppel_response', 'manual_entry']), { orderBy: 'id' });
  const sales = await fetchAllQuery(() => supabase.from('home_sales').select('id, community_id, property_id, status, closing_date, buyer_name, buyer_email, buyer_mailing_address, buyer_contact_id, ownership_proposal_id, source_document_id, raw_extraction'), { orderBy: 'id' });
  const packets = await fetchAllQuery(() => supabase.from('library_documents').select('id, community_id, extraction_notes, uploaded_at').eq('category', 'scanned_mail').like('extraction_notes', '%"kind":"closing_packet"%'), { orderBy: 'id' });
  const packetNotes = packets.map((d) => ({ id: d.id, community_id: d.community_id, n: notes(d.extraction_notes) }));
  // Only closings: approved transfers tied to a sale or a packet (or title-company sourced), and pending title-company transfers.
  const saleByProposal = new Map(sales.filter((s) => s.ownership_proposal_id).map((s) => [s.ownership_proposal_id, s]));
  const saleById = new Map(sales.map((s) => [s.id, s]));
  const relevant = proposals.filter((p) => p.source === 'title_company' || p.home_sale_id || saleByProposal.has(p.id));
  const props = new Map((await byIds(supabase, 'properties', 'id, street_address, unit, city, state, zip, vantaca_account_id', 'id', relevant.map((p) => p.property_id))).map((r) => [r.id, r]));
  const owners = await byIds(supabase, 'property_ownerships', 'tenure_id, contact_id, is_primary', 'tenure_id', relevant.map((p) => p.buyer_tenure_id));
  const contacts = new Map((await byIds(supabase, 'contacts', 'id, full_name, mailing_address, mailing_street, mailing_city, mailing_state, mailing_zip, mailing_address_source, primary_email, primary_phone', 'id',
    owners.map((o) => o.contact_id).concat(sales.map((s) => s.buyer_contact_id)))).map((c) => [c.id, c]));
  const comms = new Map((await must(supabase.from('communities').select('id, name').limit(500), 'communities')).map((c) => [c.id, c.name]));

  const out = { generated_at: new Date().toISOString(), reviewed: { transfers_executed: 0, transfers_pending: 0, home_sales: sales.length, closing_packets: packets.length }, corrections: [], needs_a_person: [], complete: 0 };
  for (const p of relevant) {
    const prop = props.get(p.property_id) || {};
    const sale = (p.home_sale_id && saleById.get(p.home_sale_id)) || saleByProposal.get(p.id) || null;
    const raw = (sale && sale.raw_extraction) || {};
    const pk = packetNotes.find((x) => (sale && sale.source_document_id === x.id) || (x.n.property_id === p.property_id && day(x.n.closing_date) === day(p.effective_start_date)));
    const docs = {
      sale_reading: sale ? { buyer_email: raw.buyer_email || null, buyer_phone: raw.buyer_phone || null, buyer_mailing_address: raw.buyer_mailing_address || null, property_address: raw.property_address || null, notes: raw.notes || null, document: raw.source_document_name || null } : null,
      sale_row: sale ? { buyer_email: sale.buyer_email || null, buyer_mailing_address: sale.buyer_mailing_address || null } : null,
      packet: pk ? { id: pk.id, buyer_email: pk.n.buyer_email || null, buyer_phone: pk.n.buyer_phone || null, buyer_mailing_address: pk.n.buyer_mailing_address || null, property_address: pk.n.property_address || null } : null,
      proposal: { email: p.proposed_owner_email || null, phone: p.proposed_owner_phone || null, mailing: p.proposed_mailing_address || null },
    };
    const docEmail = (docs.sale_reading && docs.sale_reading.buyer_email) || (docs.sale_row && docs.sale_row.buyer_email) || (docs.packet && docs.packet.buyer_email) || docs.proposal.email;
    const docPhone = (docs.sale_reading && docs.sale_reading.buyer_phone) || (docs.packet && docs.packet.buyer_phone) || docs.proposal.phone;
    const head = { community: comms.get(p.community_id) || p.community_id, lot: prop.street_address, account: prop.vantaca_account_id || null, settlement: day(p.effective_start_date), transfer: p.id, transfer_status: p.status, home_sale: sale ? sale.id : null, packet: pk ? pk.id : null };

    if (p.status === 'pending') {
      out.reviewed.transfers_pending++;
      const fixes = [];
      const m = ING.deriveBuyerMailing(p.proposed_mailing_address, prop);
      if (m.derivation && m.derivation.derived) fixes.push({ field: 'proposed_mailing_address', from: p.proposed_mailing_address, to: m.address, evidence: `the proposed mailing address is the lot itself (${prop.street_address}); city, state and ZIP from the property record (${prop.city}, ${prop.state} ${prop.zip})` });
      if (!p.proposed_owner_email && docEmail) fixes.push({ field: 'proposed_owner_email', to: docEmail, evidence: 'shown on the closing document reading' });
      if (!p.proposed_owner_phone && docPhone) fixes.push({ field: 'proposed_owner_phone', to: docPhone, evidence: 'shown on the closing document reading' });
      if (fixes.length) out.corrections.push({ ...head, record: 'pending transfer (ownership_change_proposals)', buyer: initials(p.proposed_owner_name), fixes });
      else out.complete++;
      continue;
    }
    out.reviewed.transfers_executed++;
    const own = owners.filter((o) => o.tenure_id === p.buyer_tenure_id).sort((a, b) => Number(!!b.is_primary) - Number(!!a.is_primary));
    const c = contacts.get((own[0] && own[0].contact_id) || (sale && sale.buyer_contact_id));
    if (!c) { out.needs_a_person.push({ ...head, buyer: initials(p.proposed_owner_name), issue: 'no buyer contact found on the buyer tenure' }); continue; }
    const fixes = []; const person = [];
    const mailing = c.mailing_address || [c.mailing_street, c.mailing_city].filter(Boolean).join(', ');
    const missingCityZip = !c.mailing_zip && !ING.hasZip(c.mailing_address);
    if (c.mailing_address_source === 'staff') { /* staff-entered: never proposed */ }
    else if (!mailing) {
      const src = (docs.sale_row && docs.sale_row.buyer_mailing_address) || docs.proposal.mailing || (docs.packet && docs.packet.buyer_mailing_address);
      if (src) { const m = ING.deriveBuyerMailing(src, prop); fixes.push({ field: 'mailing_address', from: null, to: m.address, evidence: `the closing recorded the buyer's mailing address as "${src}"${m.derivation && m.derivation.derived ? `, the lot itself; city, state and ZIP from the property record` : ''}` }); }
      else person.push('no mailing address on the contact and none on the closing documents read');
    } else if (missingCityZip) {
      if (sameStreet(mailing, prop.street_address) && prop.city && prop.zip) {
        const m = ING.deriveBuyerMailing(mailing, prop);
        const said = [docs.sale_row && docs.sale_row.buyer_mailing_address, docs.proposal.mailing].filter(Boolean);
        fixes.push({ field: 'mailing_address', from: mailing, to: m.address,
          evidence: `the buyer's mailing address on file is the lot itself (${prop.street_address}); the closing recorded "${said[0] || mailing}"${docs.sale_reading && /occup/i.test(String(docs.sale_reading.notes || '')) ? ' and the closing document notes the buyer occupies the home' : ''}; city, state and ZIP from the property record (${prop.city}, ${prop.state || 'TX'} ${prop.zip})${docs.sale_reading && docs.sale_reading.property_address ? `, matching the document's property address "${docs.sale_reading.property_address}"` : ''}` });
      } else {
        const full = [docs.sale_reading && docs.sale_reading.buyer_mailing_address, docs.packet && docs.packet.buyer_mailing_address].find((a) => a && sameStreet(a, mailing) && ING.hasZip(a));
        if (full) fixes.push({ field: 'mailing_address', from: mailing, to: full, evidence: 'the closing document shows this street with its city, state and ZIP' });
        else person.push(`mailing address "${mailing}" has no city/ZIP and is not the lot; no document gives it`);
      }
    }
    const docMailing = docs.sale_reading && docs.sale_reading.buyer_mailing_address;
    if (docMailing && mailing && !sameStreet(docMailing, mailing)) person.push(`the document reading gave a different mailing address than the one recorded (recorded: ${sameStreet(mailing, prop.street_address) ? 'the lot' : 'another street'}; read: ${sameStreet(docMailing, prop.street_address) ? 'the lot' : 'another street'}); staff chose the recorded one at closing`);
    if (!c.primary_email && docEmail) fixes.push({ field: 'primary_email', to: docEmail, evidence: 'shown on the closing document reading / the transfer' });
    if (!c.primary_phone && docPhone) fixes.push({ field: 'primary_phone', to: docPhone, evidence: 'shown on the closing document reading / the transfer' });
    if (!c.primary_email && !docEmail) person.push('no email on the contact or on any closing document read');
    if (!c.primary_phone && !docPhone) person.push('no phone on the contact or on any closing document read');
    if (fixes.length) out.corrections.push({ ...head, record: 'buyer contact (contacts)', contact: c.id, buyer: initials(c.full_name), fixes });
    if (person.length) out.needs_a_person.push({ ...head, contact: c.id, buyer: initials(c.full_name), issues: person });
    if (!fixes.length && !person.length) out.complete++;
  }
  out.summary = { corrections: out.corrections.length, fields: out.corrections.reduce((t, x) => t + x.fixes.length, 0),
    by_field: out.corrections.flatMap((x) => x.fixes.map((f) => f.field)).reduce((m, f) => ({ ...m, [f]: (m[f] || 0) + 1 }), {}), needs_a_person: out.needs_a_person.length, complete: out.complete };
  if (outFile) fs.writeFileSync(outFile, JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
}
main().catch((e) => { console.error(e); process.exit(1); });
