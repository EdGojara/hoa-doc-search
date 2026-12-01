#!/usr/bin/env node
// ============================================================================
// scripts/closing_notice_dry_run.js  (Ed 2026-11-29)
// ----------------------------------------------------------------------------
// READ-ONLY. What the closing notice intake (lib/home_sales/closing_notice_ingest.js)
// would do with the email routed to Reese: every inbound Reese email in the window is
// run through the detector, and each notice through the same reading and plan the
// intake uses (mailbox attachments + the model read; nothing is written anywhere).
//
//   node scripts/closing_notice_dry_run.js [--days 60] [--email <email_messages id>]...
//        [--replay-sale <home_sales id>]... [--out <file.json>]
//
// --replay-sale runs a closing already recorded from a staff scan (home_sales.raw_extraction)
// through the same plan, twice: as it stands today, and as of the notice's arrival (before the
// transfer was recorded: that lot's transfer hidden and the seller shown as the owner of record),
// so the proposal the intake would have made is visible. Names print as initials.
// ============================================================================
require('dotenv').config({ quiet: true });
const fs = require('fs');
const { createClient } = require('@supabase/supabase-js');
const ING = require('../lib/home_sales/closing_notice_ingest');
const CDR = require('../lib/home_sales/closing_document_read');
const { fetchAllQuery } = require('../lib/db/fetch_all');

const initials = (s) => String(s || '').split(/[\s,&]+/).filter((w) => /^[A-Za-z]/.test(w) && !/^(and|llc|inc|the|of)$/i.test(w)).map((w) => w[0].toUpperCase() + '.').join('') || '?';
const arg = (k) => { const out = []; process.argv.forEach((a, i) => { if (a === k && process.argv[i + 1]) out.push(process.argv[i + 1]); }); return out; };
async function must(q, what) { const { data, error } = await q; if (error) throw new Error(`${what}: ${error.message}`); return data; }

// A read-only view of the database as of a notice's arrival: the lot's transfers hidden, the seller of
// record restored. Every other read passes through unchanged (planDocument only reads).
function asOfArrival(supabase, { propertyId, seller }) {
  return { storage: null, rpc: () => { throw new Error('dry run: rpc refused'); }, from: (name) => {
    if (name === 'ownership_change_proposals') {
      let real = supabase.from(name); let lot = null;
      const p = new Proxy({}, { get: (_, k) => {
        if (k === 'eq') return (c, v) => { if (c === 'property_id') lot = v; real = real.eq(c, v); return p; };
        if (k === 'then') return (res, rej) => (lot === propertyId ? Promise.resolve({ data: [], error: null }) : real).then(res, rej);
        if (['insert', 'update', 'delete', 'upsert'].includes(k)) return () => { throw new Error('dry run: write refused'); };
        return (...a) => { real = real[k](...a); return p; };
      } });
      return p;
    }
    if (name === 'v_current_property_owners') {
      let real = supabase.from(name); let lot = null;
      const p = new Proxy({}, { get: (_, k) => {
        if (k === 'eq') return (c, v) => { if (c === 'property_id') lot = v; real = real.eq(c, v); return p; };
        if (k === 'then') return (res, rej) => (lot === propertyId ? Promise.resolve({ data: [seller], error: null }) : real).then(res, rej);
        return (...a) => { real = real[k](...a); return p; };
      } });
      return p;
    }
    return supabase.from(name);
  } };
}

function summarize(d) {
  const pv = d.proposal_preview || {};
  return { outcome: d.outcome || d.action, role: d.role || null, kind: d.kind || null, document: d.doc_name || null, reason: d.reason || null,
    lot: d.property ? `${d.property.street_address} (acct ${d.property.vantaca_account_id || '?'})` : null, closing_date: d.closing_date || null,
    buyer: d.buyer_name ? initials(d.buyer_name) : null, proposal_id: d.proposal_id || null,
    would_propose: d.proposal_preview ? { status: pv.status, effective_start_date: pv.effective_start_date, seller: initials(pv.current_owner_name), buyer: initials(pv.proposed_owner_name),
      mailing_address: pv.proposed_mailing_address ? String(pv.proposed_mailing_address).replace(/^\d+\s+[^,]+/, '<lot street>') : null, mailing_is_lot: !!(d.derivations || []).some((x) => x.rule === 'buyer_mailing_is_property'),
      email_on_file: !!pv.proposed_owner_email, phone_on_file: !!pv.proposed_owner_phone } : null,
    derivations: (d.derivations || []).map((x) => ({ field: x.field, rule: x.rule, derived: x.derived, completed: x.completed || null, reason: x.reason || null })),
    hoa_amounts: (d.hoa_amounts || []).length };
}

async function main() {
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const days = Number(arg('--days')[0] || 60);
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const rows = await fetchAllQuery(() => supabase.from('email_messages')
    .select('id, mailbox, graph_id, internet_message_id, direction, persona, subject, sender_email, sender_name, received_at, body_full, body_preview, has_attachments, community_id, classification')
    .eq('persona', 'reese').gte('received_at', since), { orderBy: 'received_at' });
  const extra = arg('--email');
  for (const id of extra) if (!rows.some((r) => r.id === id)) { const m = await must(supabase.from('email_messages').select('*').eq('id', id).maybeSingle(), 'email'); if (m) rows.push(m); }
  const report = { window_days: days, since, reese_emails: rows.length, inbound: 0, notices: 0, would_file: 0, would_attach: 0, exceptions: 0, emails: [], replays: [] };
  for (const m of rows) {
    if (m.direction !== 'inbound') continue;
    report.inbound++;
    const r = await ING.ingestEmail(supabase, m, { dryRun: true, force: extra.includes(m.id) });
    const e = { received: String(m.received_at).slice(0, 10), from_domain: String(m.sender_email || '').split('@')[1] || null, subject_shape: String(m.subject || '').replace(/\d{3,}[^,|-]*/g, '<n>').slice(0, 80), action: r.action, detect: r.detect ? r.detect.why : null };
    if (r.action === 'planned') {
      report.notices++;
      e.documents = (r.documents || []).map(summarize);
      for (const d of r.documents || []) { if (d.role === 'primary') report.would_file++; else if (d.role === 'duplicate') report.would_attach++; else report.exceptions++; }
    }
    report.emails.push(e);
  }
  for (const saleId of arg('--replay-sale')) {
    const sale = await must(supabase.from('home_sales').select('id, community_id, property_id, closing_date, buyer_name, buyer_email, buyer_mailing_address, closing_notice_received_at, ownership_proposal_id, raw_extraction, seller_contact_id, seller_name').eq('id', saleId).maybeSingle(), 'home sale');
    if (!sale) { report.replays.push({ sale: saleId, error: 'not found' }); continue; }
    const raw = sale.raw_extraction || {};
    // The notice as it reached Bedrock: the recorded reading, with the buyer's mailing address as recorded (the lot).
    const parsed = { ...raw, buyer_mailing_address: sale.buyer_mailing_address || raw.buyer_mailing_address, checks: raw.checks || [] };
    const read = { ok: true, parsed, extracted: CDR.normalizeExtraction(parsed) };
    const email = { id: null, internet_message_id: `replay:home_sale:${sale.id}`, mailbox: null, sender_email: null, subject: raw.source_document_name || 'closing documents', received_at: `${sale.closing_notice_received_at}T12:00:00Z`, community_id: sale.community_id };
    const doc = { key: `replay:${sale.id}`, name: raw.source_document_name || 'closing.pdf', mime: 'application/pdf', sha: 'replay' };
    const today = await ING.planDocument(supabase, { email, doc, kind: 'closing_notice', read });
    const prop = await must(supabase.from('ownership_change_proposals').select('current_contact_id, current_owner_name, current_owner_email, seller_tenure_id').eq('id', sale.ownership_proposal_id).maybeSingle(), 'recorded transfer');
    const seller = { property_id: sale.property_id, owner_contact_id: prop && prop.current_contact_id, owner_name: prop && prop.current_owner_name, owner_email: prop && prop.current_owner_email, tenure_id: prop && prop.seller_tenure_id };
    const atArrival = await ING.planDocument(asOfArrival(supabase, { propertyId: sale.property_id, seller }), { email, doc, kind: 'closing_notice', read });
    report.replays.push({ sale: sale.id, today: summarize(today), as_of_arrival: summarize(atArrival), recorded_mailing_address_has_zip: ING.hasZip(sale.buyer_mailing_address) });
  }
  const out = arg('--out')[0];
  if (out) fs.writeFileSync(out, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}
main().catch((e) => { console.error(e); process.exit(1); });
