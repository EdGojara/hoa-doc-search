// ============================================================================
// tests/test_closing_notice_ingest.js  (Ed 2026-11-29)
// ----------------------------------------------------------------------------
// Closing notices and settlement statements emailed to Reese enter the existing
// closing pipeline (lib/home_sales/closing_notice_ingest.js): filed as a closing
// packet with the email as evidence, a PENDING transfer proposed, idempotent per
// email + document and per closing, exceptions to Reese's work queue, nothing
// approved, posted or sent. Synthetic emails, documents and names only.
// ============================================================================
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ING = require('../lib/home_sales/closing_notice_ingest');
const CDR = require('../lib/home_sales/closing_document_read');

let failures = 0;
const tests = [];
const check = (n, fn) => tests.push([n, fn]);

// ---- An in-memory supabase double (unique indexes of migrations 513 + 618 emulated) ----
const CID = 'c0000000-0000-4000-8000-000000000001';
const PID = 'p0000000-0000-4000-8000-000000000001';
const PID2 = 'p0000000-0000-4000-8000-000000000002';
function world() {
  return {
    communities: [{ id: CID, name: 'Sample Glen', legal_name: 'Sample Glen Homeowners Association, Inc.', hoa_legal_name: null, management_company_id: 'm-1' }],
    properties: [
      { id: PID, community_id: CID, street_address: '100 Example Court', unit: null, city: 'Sampleville', state: 'TX', zip: '77000', vantaca_account_id: '90000001' },
      { id: PID2, community_id: CID, street_address: '102 Example Court', unit: null, city: 'Sampleville', state: 'TX', zip: '77000', vantaca_account_id: '90000002' },
    ],
    v_current_property_owners: [
      { property_id: PID, community_id: CID, street_address: '100 Example Court', unit: null, owner_name: 'Pat Seller', owner_contact_id: 'ct-seller', owner_email: 'seller@example.com', tenure_id: 't-1' },
      { property_id: PID2, community_id: CID, street_address: '102 Example Court', unit: null, owner_name: 'Lee Owner', owner_contact_id: 'ct-2', owner_email: null, tenure_id: 't-2' },
    ],
    email_messages: [], library_documents: [], ownership_change_proposals: [], closing_notice_intakes: [], work_items: [], work_item_events: [],
    home_sales: [], homeowner_check_receipts: [], objectives: [], objective_events: [], owner_authorizations: [],
  };
}
function fakeDb(t) {
  let seq = 0; const uploads = []; const rpcs = [];
  const unique = {
    closing_notice_intakes: (rows, r) => rows.some((x) => x.document_key === r.document_key) ? 'duplicate key value violates unique constraint "closing_notice_intakes_document_key_key"'
      : (r.role === 'primary' && rows.some((x) => x.role === 'primary' && x.closing_key === r.closing_key) ? 'duplicate key value violates unique constraint "ux_closing_notice_intakes_primary_closing"' : null),
    work_items: (rows, r) => r.source_ref && rows.some((x) => x.source_ref === r.source_ref && ['new', 'in_progress', 'waiting'].includes(x.status)) ? 'duplicate key value violates unique constraint "ux_work_items_open_source_ref"' : null,
    library_documents: (rows, r) => r.file_hash && rows.some((x) => x.file_hash === r.file_hash) ? 'duplicate file hash' : null,
  };
  const from = (name) => {
    const table = () => { if (!t[name]) t[name] = []; return t[name]; };
    const f = []; let ins = null; let upd = null; let single = false; let lim = null;
    const likeRe = (v) => new RegExp('^' + String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*') + '$', 'is');
    const api = new Proxy({}, { get: (_, k) => {
      if (k === 'then') return (res, rej) => run().then(res, rej);
      if (k === 'eq') return (c, v) => { f.push((r) => r[c] === v); return api; };
      if (k === 'neq') return (c, v) => { f.push((r) => r[c] !== v); return api; };
      if (k === 'is') return (c, v) => { f.push((r) => (r[c] == null) === (v == null)); return api; };
      if (k === 'in') return (c, vs) => { f.push((r) => vs.includes(r[c])); return api; };
      if (k === 'like') return (c, v) => { const re = likeRe(v); f.push((r) => re.test(String(r[c] || ''))); return api; };
      if (k === 'ilike') return (c, v) => { const re = likeRe(v); f.push((r) => re.test(String(r[c] || ''))); return api; };
      if (k === 'contains') return () => { f.push(() => false); return api; };
      if (k === 'limit') return (n) => { lim = n; return api; };
      if (k === 'insert') return (row) => { ins = row; return api; };
      if (k === 'update') return (row) => { upd = row; return api; };
      if (k === 'single' || k === 'maybeSingle') return () => { single = true; return api; };
      return () => api;   // select, order, not, gte, lte, range ...
    } });
    const run = async () => {
      if (ins) {
        const rows = (Array.isArray(ins) ? ins : [ins]).map((r) => ({ id: r.id || `${name}-${++seq}`, created_at: new Date().toISOString(), ...r }));
        for (const r of rows) {
          const u = unique[name] && unique[name](t[name] || [], r);
          if (u) return { data: null, error: { code: '23505', message: u } };
          if (name === 'closing_notice_intakes' && r.status == null) r.status = 'claimed';
          table().push(r);
        }
        return { data: single ? rows[0] : rows, error: null };
      }
      let hit = (t[name] || []).filter((r) => f.every((fn) => fn(r)));
      if (upd) { hit.forEach((r) => Object.assign(r, upd)); return { data: hit.map((r) => ({ ...r })), error: null }; }
      if (lim != null) hit = hit.slice(0, lim);
      return { data: single ? (hit[0] ? { ...hit[0] } : null) : hit.map((r) => ({ ...r })), error: null };
    };
    return api;
  };
  return { t, uploads, rpcs, from,
    rpc: async (fn) => { rpcs.push(fn); throw new Error(`rpc ${fn} must not be called by the intake`); },
    storage: { from: () => ({ upload: async (p) => { uploads.push(p); return { error: null }; } }) } };
}

// The model's reading of a synthetic document (no model call in tests).
function reading(over = {}) {
  const parsed = {
    property_address: '100 Example Court, Sampleville, TX 77000', seller_name: 'Pat Seller', buyer_name: 'Jordan Q. Buyer',
    buyer_mailing_address: '100 Example Court', buyer_email: 'jordan.buyer@example.com', buyer_phone: '555-010-0100', closing_date: '2031-08-17',
    transfer_fee_dollars: 142.5, management_transfer_fee_dollars: 350, check_total_dollars: 492.5,
    checks: [{ check_number: '5001', amount_dollars: 142.5, check_date: '2031-08-18', payee: 'Sample Glen Homeowners Association, Inc.', memo: 'transfer' },
      { check_number: '5002', amount_dollars: 350, check_date: '2031-08-18', payee: 'Bedrock Association Management', memo: 'transfer fee' }],
    hoa_amounts_paid: [{ description: 'HOA dues 8/17-12/31', amount_dollars: 512.33, paid_by: 'buyer', payee: 'Sample Glen HOA' }],
    title_company_name: 'Example Title, LLC', document_type: 'settlement_statement', confidence: 'high', notes: null, ...over,
  };
  return { ok: true, parsed, extracted: CDR.normalizeExtraction(parsed) };
}
let n = 0;
function email(t, over = {}) {
  const m = { id: `e0000000-0000-4000-8000-${String(++n).padStart(12, '0')}`, mailbox: 'info@example.com', graph_id: `g-${n}`, internet_message_id: `<msg-${n}@example.com>`,
    direction: 'inbound', persona: 'reese', subject: 'Closing notice: 100 Example Court', sender_email: 'closer@example-title.com', sender_name: 'Example Title',
    received_at: '2031-08-19T15:00:00Z', body_full: 'The sale of 100 Example Court has closed and funded. Settlement statement attached.', body_preview: '', has_attachments: true, community_id: CID, ...over };
  t.email_messages.push(m);
  return m;
}
const pdf = (s = 'pdf-1') => [{ name: 'ALTA Settlement Statement.pdf', contentType: 'application/pdf', size: 40000, isInline: false, buffer: Buffer.from(`%PDF ${s}`) }];
const deps = (read = reading(), atts = pdf()) => ({ loadAttachments: async () => atts, read: async () => read, anthropic: null });

// ---- Detector ----
check('detector: closing notices and settlement statements in; requests before closing out', () => {
  const D = ING.detectClosingNotice;
  assert.strictEqual(D({ subject: 'Closing notice - 100 Example Court' }).kind, 'closing_notice');
  assert.strictEqual(D({ subject: 'File 123', attachmentNames: ['Final ALTA Settlement Statement.pdf'] }).kind, 'settlement_statement');
  assert.strictEqual(D({ subject: 'File 123', body: 'This transaction has closed and funded today. Buyer information below.' }).kind, 'closing_notice');
  assert.strictEqual(D({ subject: 'HUD-1 for 100 Example Court' }).kind, 'settlement_statement');
  assert.strictEqual(D({ subject: 'HOA Statement of Account - 100 Example Court', body: 'Please provide the statement of account; closing is scheduled for 9/1.' }).is, false);
  assert.strictEqual(D({ subject: 'Resale certificate request', body: 'We need a resale certificate before closing.' }).is, false);
  assert.strictEqual(D({ subject: 'HOA Query - 100 Example Ct', body: 'Our firm is handling the sale of the below referenced property.' }).is, false);
  assert.strictEqual(D({ subject: 'Hello', attachmentNames: ['image001.png'] }).is, false);
  assert.strictEqual(ING.isReeseInbound({ direction: 'inbound', persona: 'reese' }), true);
  assert.strictEqual(ING.isReeseInbound({ direction: 'inbound', persona: 'emma' }), false);
  assert.strictEqual(ING.isReeseInbound({ direction: 'outbound', persona: 'reese' }), false);
});

// ---- Mailing address + names ----
check('mailing address: the lot itself is completed from the property record and the derivation recorded', () => {
  const prop = { id: PID, street_address: '100 Example Court', unit: null, city: 'Sampleville', state: 'TX', zip: '77000' };
  const a = ING.deriveBuyerMailing('100 Example Ct', prop);
  assert.strictEqual(a.address, '100 Example Court, Sampleville, TX 77000');
  assert.deepStrictEqual([a.derivation.derived, a.derivation.rule, a.derivation.document_value, a.derivation.source.table], [true, 'buyer_mailing_is_property', '100 Example Ct', 'properties']);
  assert.deepStrictEqual(ING.deriveBuyerMailing('9 Other Way, Elsewhere, TX 77999', prop), { address: '9 Other Way, Elsewhere, TX 77999', derivation: null });
  assert.deepStrictEqual(ING.deriveBuyerMailing('100 Example Court, Sampleville, TX 77000', prop).derivation, null);
  assert.strictEqual(ING.deriveBuyerMailing('9 Other Way', prop).derivation, null, 'another street without a ZIP is never completed with the lot city');
  assert.strictEqual(ING.deriveBuyerMailing(null, prop).address, null, 'no address is never invented');
  // a five-digit house number is not a ZIP (the 11/17 scar: "20235 ... Court" read as having one)
  const big = { id: PID, street_address: '20235 Example Canyon Court', unit: null, city: 'Sampleville', state: 'TX', zip: '77000' };
  assert.strictEqual(ING.deriveBuyerMailing('20235 Example Canyon Court', big).address, '20235 Example Canyon Court, Sampleville, TX 77000');
  assert.deepStrictEqual([ING.hasZip('20235 Example Canyon Court'), ING.hasZip('20235 Example Canyon Ct, Sampleville, TX 77000'), ING.hasZip('1 Main St, Town, TX 77000-1234'), ING.hasZip('')], [false, true, true, false]);
  const gap = ING.deriveBuyerMailing('100 Example Court', { ...prop, zip: null });
  assert.deepStrictEqual([gap.address, gap.derivation.derived], ['100 Example Court', false]);
});

check('buyer names: same buyer across spellings, different buyer is a conflict', () => {
  assert.strictEqual(ING.buyersMatch('Jordan Q. Buyer', 'Jordan Buyer'), true);
  assert.strictEqual(ING.buyersMatch('Jordan Buyer and Casey Buyer', 'Jordan Buyer'), true);
  assert.strictEqual(ING.buyersMatch('Jordan Buyer', 'Jordan Other'), false);
  assert.strictEqual(ING.buyersMatch('', 'Jordan Buyer'), false);
  assert.strictEqual(ING.closingKey({ propertyId: 'p', closingDate: '2031-08-17', buyerName: 'Jordan Q. Buyer' }), 'p|2031-08-17|buyer jordan');
  assert.strictEqual(ING.closingKey({ propertyId: 'p', closingDate: null, buyerName: 'X Y' }), null);
});

// ---- The pipeline ----
check('ACCEPTANCE (synthetic): a settlement statement emailed to Reese files the packet and a correct PENDING proposal, nothing approved, no receipt', async () => {
  const t = world(); const db = fakeDb(t); const m = email(t);
  const r = await ING.ingestEmail(db, m.id, { deps: deps() });
  assert.strictEqual(r.action, 'ingested');
  assert.strictEqual(r.documents[0].outcome, 'filed_and_proposed', JSON.stringify(r.documents[0]));
  // the packet: one row, the lot, the email + attachment as source evidence, the buyer contact and HOA amounts kept
  assert.strictEqual(t.library_documents.length, 1);
  const notes = JSON.parse(t.library_documents[0].extraction_notes);
  assert.deepStrictEqual([notes.kind, notes.property_id, notes.closing_date, notes.buyer_email, notes.buyer_phone], ['closing_packet', PID, '2031-08-17', 'jordan.buyer@example.com', '555-010-0100']);
  assert.strictEqual(notes.source_evidence[0].email_message_id, m.id);
  assert.strictEqual(notes.source_evidence[0].internet_message_id, m.internet_message_id);
  assert.strictEqual(notes.source_evidence[0].attachment_name, 'ALTA Settlement Statement.pdf');
  assert.match(notes.source_evidence[0].attachment_sha256, /^[0-9a-f]{64}$/);
  assert.strictEqual(notes.buyer_mailing_derivation.derived, true);
  assert.deepStrictEqual(notes.hoa_amounts_paid, [{ description: 'HOA dues 8/17-12/31', amount_cents: 51233, paid_by: 'buyer', payee: 'Sample Glen HOA' }]);
  // the proposal: pending, title company, settlement date, buyer contact, completed mailing address
  assert.strictEqual(t.ownership_change_proposals.length, 1);
  const p = t.ownership_change_proposals[0];
  assert.deepStrictEqual([p.status, p.source, p.effective_start_date, p.proposed_owner_name, p.proposed_owner_email, p.proposed_owner_phone, p.proposed_mailing_address, p.current_contact_id, p.source_filename],
    ['pending', 'title_company', '2031-08-17', 'Jordan Q. Buyer', 'jordan.buyer@example.com', '555-010-0100', '100 Example Court, Sampleville, TX 77000', 'ct-seller', 'ALTA Settlement Statement.pdf']);
  // the ledger: one primary row, done, linking both, the derivation and HOA amounts as data
  assert.strictEqual(t.closing_notice_intakes.length, 1);
  const L = t.closing_notice_intakes[0];
  assert.deepStrictEqual([L.role, L.status, L.packet_document_id, L.proposal_id, L.document_kind], ['primary', 'done', t.library_documents[0].id, p.id, 'settlement_statement']);
  assert.strictEqual(L.derivations[0].rule, 'buyer_mailing_is_property');
  assert.strictEqual(L.hoa_amounts[0].amount_cents, 51233);
  // never: an approval, a receipt (even for the Association check on the statement), a sale row, an exception
  assert.deepStrictEqual(db.rpcs, []);
  assert.strictEqual(t.homeowner_check_receipts.length, 0);
  assert.strictEqual(t.home_sales.length, 0);
  assert.strictEqual(t.work_items.length, 0);
});

check('idempotent per email + document: the same email again creates nothing', async () => {
  const t = world(); const db = fakeDb(t); const m = email(t);
  await ING.ingestEmail(db, m.id, { deps: deps() });
  const again = await ING.ingestEmail(db, m.id, { deps: deps() });
  assert.strictEqual(again.documents[0].action, 'already');
  assert.deepStrictEqual([t.library_documents.length, t.ownership_change_proposals.length, t.closing_notice_intakes.length, t.homeowner_check_receipts.length, t.work_items.length], [1, 1, 1, 0, 0]);
});

check('a duplicate notice for the same lot, date and buyer attaches: no second packet, proposal, transfer, charge or receipt', async () => {
  const t = world(); const db = fakeDb(t);
  await ING.ingestEmail(db, email(t).id, { deps: deps(reading({ buyer_phone: null })) });
  assert.strictEqual(t.ownership_change_proposals[0].proposed_owner_phone, null);
  // the title company re-sends (a different PDF of the same closing, with a phone this time, buyer spelled differently)
  const r = await ING.ingestEmail(db, email(t, { subject: 'RE: Closing notice: 100 Example Court' }).id, { deps: deps(reading({ buyer_name: 'Jordan Buyer' }), pdf('pdf-2')) });
  assert.strictEqual(r.documents[0].action, 'attached', JSON.stringify(r.documents[0]));
  assert.deepStrictEqual([t.library_documents.length, t.ownership_change_proposals.length, t.homeowner_check_receipts.length, t.home_sales.length, t.work_items.length], [1, 1, 0, 0, 0]);
  const notes = JSON.parse(t.library_documents[0].extraction_notes);
  assert.strictEqual(notes.source_evidence.length, 2, 'the second email is evidence on the same packet');
  assert.strictEqual(t.ownership_change_proposals[0].proposed_owner_phone, '555-010-0100', 'a blank on the pending transfer is filled from the later document');
  assert.deepStrictEqual(t.closing_notice_intakes.map((x) => x.role).sort(), ['duplicate', 'primary']);
  assert.deepStrictEqual(db.rpcs, []);
});

check('two notices of one closing at once: one primary, the other attaches (unique closing key)', async () => {
  const t = world(); const db = fakeDb(t);
  const a = email(t); const b = email(t);
  await Promise.all([ING.ingestEmail(db, a.id, { deps: deps(reading(), pdf('a')) }), ING.ingestEmail(db, b.id, { deps: deps(reading(), pdf('b')) })]);
  assert.strictEqual(t.closing_notice_intakes.filter((x) => x.role === 'primary').length, 1);
  assert.strictEqual(t.ownership_change_proposals.length, 1);
});

check('the same PDF sent in two emails is one packet (file hash) and one proposal', async () => {
  const t = world(); const db = fakeDb(t);
  await ING.ingestEmail(db, email(t).id, { deps: deps() });
  await ING.ingestEmail(db, email(t).id, { deps: deps() });
  assert.deepStrictEqual([t.library_documents.length, t.ownership_change_proposals.length], [1, 1]);
});

check('a closing notice with no attachment is read from the email and filed with the email text as the document', async () => {
  const t = world(); const db = fakeDb(t);
  const m = email(t, { has_attachments: false, subject: 'Notice of closing - 100 Example Court' });
  const r = await ING.ingestEmail(db, m.id, { deps: deps(reading({ checks: [], hoa_amounts_paid: [] }), []) });
  assert.strictEqual(r.documents[0].outcome, 'filed_and_proposed');
  assert.match(t.library_documents[0].file_name_original, /^closing-notice-email-2031-08-19\.txt$/);
  assert.strictEqual(JSON.parse(t.library_documents[0].extraction_notes).source_evidence[0].from_email_body, true);
  assert.match(t.ownership_change_proposals[0].source_filename, /^email: Notice of closing/);
});

check('exceptions go to Reese\'s work queue: unreadable attachment, lot not matched, buyer conflict', async () => {
  // unreadable: a Word file only
  let t = world(); let db = fakeDb(t);
  let r = await ING.ingestEmail(db, email(t).id, { deps: deps(reading(), [{ name: 'closing.docx', contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', size: 30000, buffer: Buffer.from('docx') }]) });
  assert.strictEqual(r.documents[0].outcome, 'unreadable');
  assert.deepStrictEqual([t.work_items.length, t.work_items[0].assigned_to, t.work_items[0].module_key, t.library_documents.length, t.ownership_change_proposals.length], [1, 'Reese', 'home_sales', 0, 0]);
  // the model could not read the PDF
  t = world(); db = fakeDb(t);
  r = await ING.ingestEmail(db, email(t).id, { deps: deps({ ok: false, error: 'could_not_parse_document' }) });
  assert.strictEqual(r.documents[0].outcome, 'unreadable');
  assert.strictEqual(t.work_items.length, 1);
  // lot not matched
  t = world(); db = fakeDb(t);
  r = await ING.ingestEmail(db, email(t).id, { deps: deps(reading({ property_address: '999 Nowhere Lane, Sampleville, TX 77000' })) });
  assert.strictEqual(r.documents[0].outcome, 'lot_not_matched');
  assert.deepStrictEqual([t.work_items.length, t.library_documents.length, t.ownership_change_proposals.length], [1, 0, 0]);
  // a buyer conflicting with a pending proposal
  t = world(); db = fakeDb(t);
  t.ownership_change_proposals.push({ id: 'prop-x', property_id: PID, status: 'pending', effective_start_date: '2031-08-17', proposed_owner_name: 'Morgan Different' });
  r = await ING.ingestEmail(db, email(t).id, { deps: deps() });
  assert.strictEqual(r.documents[0].outcome, 'buyer_conflict');
  assert.deepStrictEqual([t.work_items.length, t.work_items[0].urgency, t.library_documents.length, t.ownership_change_proposals.length], [1, 'high', 0, 1]);
  // re-running an exception does not open a second item
  await ING.ingestEmail(db, t.email_messages[0].id, { deps: deps() });
  assert.strictEqual(t.work_items.length, 1);
});

check('the mailed packet already scanned (no transfer yet): the emailed notice attaches to it and the transfer is proposed from THAT packet', async () => {
  const t = world(); const db = fakeDb(t);
  t.library_documents.push({ id: 'doc-mailed', community_id: CID, category: 'scanned_mail', file_hash: 'h-mailed', extraction_notes: JSON.stringify({ kind: 'closing_packet', property_id: PID, closing_date: '2031-08-17', seller_name: 'Pat Seller', buyer_name: 'Jordan Buyer', buyer_mailing_address: null, checks: [] }) });
  const r = await ING.ingestEmail(db, email(t).id, { deps: deps() });
  assert.deepStrictEqual([r.documents[0].action, r.documents[0].outcome, r.documents[0].packet_document_id], ['attached', 'attached_and_proposed', 'doc-mailed'], JSON.stringify(r.documents[0]));
  assert.strictEqual(t.library_documents.length, 1);
  assert.strictEqual(t.ownership_change_proposals.length, 1);
  assert.deepStrictEqual([t.ownership_change_proposals[0].status, t.ownership_change_proposals[0].proposed_mailing_address, t.ownership_change_proposals[0].proposed_owner_phone], ['pending', '100 Example Court, Sampleville, TX 77000', '555-010-0100']);
  assert.strictEqual(JSON.parse(t.library_documents[0].extraction_notes).source_evidence.length, 1, 'the email is evidence on the mailed packet');
  assert.strictEqual(t.homeowner_check_receipts.length, 0);
});

check('a transfer already recorded for this buyer and date: the notice attaches, nothing new', async () => {
  const t = world(); const db = fakeDb(t);
  t.ownership_change_proposals.push({ id: 'prop-done', property_id: PID, status: 'approved', effective_start_date: '2031-08-17', proposed_owner_name: 'Jordan Q. Buyer' });
  const r = await ING.ingestEmail(db, email(t).id, { deps: deps() });
  assert.deepStrictEqual([r.documents[0].action, r.documents[0].outcome, r.documents[0].proposal_id], ['attached', 'attached_to_recorded_transfer', 'prop-done']);
  assert.deepStrictEqual([t.library_documents.length, t.ownership_change_proposals.length, t.homeowner_check_receipts.length], [0, 1, 0]);
});

check('a seller who is not the owner of record: the packet is filed, the proposal refused, Reese gets the item', async () => {
  const t = world(); const db = fakeDb(t);
  const r = await ING.ingestEmail(db, email(t).id, { deps: deps(reading({ seller_name: 'Somebody Else' })) });
  assert.strictEqual(r.documents[0].outcome, 'proposal_refused');
  assert.deepStrictEqual([t.library_documents.length, t.ownership_change_proposals.length, t.work_items.length], [0, 0, 1], 'refused at planning: nothing filed');
});

check('a buyer email that is the title company\'s or another contact\'s is withheld from the proposal (never merges the buyer into someone else)', async () => {
  let t = world(); let db = fakeDb(t);
  await ING.ingestEmail(db, email(t).id, { deps: deps(reading({ buyer_email: 'closer@example-title.com' })) });
  assert.strictEqual(t.ownership_change_proposals[0].proposed_owner_email, null);
  assert.strictEqual(t.closing_notice_intakes[0].derivations.find((d) => d.field === 'buyer_email').reason, "the title company's own domain");
  t = world(); t.contacts = [{ id: 'ct-9', full_name: 'Someone Unrelated', primary_email: 'jordan.buyer@example.com' }]; db = fakeDb(t);
  await ING.ingestEmail(db, email(t).id, { deps: deps() });
  assert.strictEqual(t.ownership_change_proposals[0].proposed_owner_email, null);
  assert.strictEqual(JSON.parse(t.library_documents[0].extraction_notes).buyer_email, 'jordan.buyer@example.com', 'the document value stays on the packet');
  t = world(); t.contacts = [{ id: 'ct-8', full_name: 'Jordan Buyer', primary_email: 'Jordan.Buyer@example.com' }]; db = fakeDb(t);
  await ING.ingestEmail(db, email(t).id, { deps: deps() });
  assert.strictEqual(t.ownership_change_proposals[0].proposed_owner_email, 'jordan.buyer@example.com', 'the same person (buyer owns another lot) keeps the email');
});

check('dry run reads and plans, writes nothing; the plan carries the proposal the write would make', async () => {
  const t = world(); const db = fakeDb(t); const m = email(t);
  const before = JSON.stringify(t);
  const r = await ING.ingestEmail(db, m.id, { dryRun: true, deps: deps() });
  assert.strictEqual(JSON.stringify(t), before, 'no table changed');
  assert.deepStrictEqual([t.library_documents.length, t.ownership_change_proposals.length, t.closing_notice_intakes.length, t.work_items.length, db.uploads.length], [0, 0, 0, 0, 0]);
  const d = r.documents[0];
  assert.deepStrictEqual([d.role, d.outcome, d.proposal_preview.proposed_mailing_address, d.proposal_preview.status], ['primary', 'would_file_and_propose', '100 Example Court, Sampleville, TX 77000', 'pending']);
});

check('not Reese, not a notice, or the ledger not migrated: nothing happens', async () => {
  const t = world(); const db = fakeDb(t);
  assert.strictEqual((await ING.ingestEmail(db, email(t, { persona: 'emma' }).id, { deps: deps() })).action, 'not_reese');
  assert.strictEqual((await ING.ingestEmail(db, email(t, { subject: 'HOA Statement of Account request', body_full: 'Please send the statement of account.', has_attachments: false }).id, { deps: deps() })).action, 'not_a_notice');
  const broken = fakeDb(world()); const orig = broken.from;
  broken.from = (name) => name === 'closing_notice_intakes' ? { select: () => ({ limit: async () => ({ data: null, error: { code: 'PGRST205', message: "Could not find the table 'public.closing_notice_intakes' in the schema cache" } }) }) } : orig(name);
  broken.t.email_messages.push({ ...t.email_messages[0], persona: 'reese', subject: 'Closing notice', id: 'e-x' });
  assert.strictEqual((await ING.ingestEmail(broken, 'e-x', { deps: deps() })).action, 'not_enabled');
  assert.strictEqual(broken.t.library_documents.length, 0);
});

// ---- One reading for every door ----
check('wiring: /scan, Mail Scan and the intake share one reading; graph ingest hands Reese mail to the intake; the intake never approves or posts', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  const api = read('api/home_sales.js');
  assert.ok(/CDR\.readAndFileClosingPacket\(\{ supabase, anthropic/.test(api), '/scan reads through the shared lib');
  assert.ok(!/const SCAN_PROMPT/.test(api), 'no second copy of the reading in the route');
  assert.ok(/require\('\.\/home_sales'\)\.readAndFileClosingPacket/.test(read('api/mail_scan.js')), 'Mail Scan uses the same reading');
  const lib = read('lib/home_sales/closing_notice_ingest.js');
  assert.ok(/CDR\.readClosingDocument\(/.test(lib) && /CP\.fileClosingPacket\(supabase/.test(lib) && /SALE\.proposeFromPacket\(supabase/.test(lib));
  assert.ok(!/approve_ownership_proposal|registerPacketChecks|processFiledPacket|homeowner_check_receipts|postJournalEntry|sendMail|graph_send/.test(lib), 'the intake never approves, registers receipts, posts or sends');
  assert.ok(/require\('\.\.\/home_sales\/closing_notice_ingest'\)\.ingestEmail\(supabase, insId\)/.test(read('lib/email/graph_ingest.js')));
  assert.ok(/row\.persona === 'reese'/.test(read('lib/email/graph_ingest.js')));
  assert.ok(/hoa_amounts_paid/.test(CDR.SCAN_PROMPT) && /settlement statement/i.test(CDR.SCAN_PROMPT));
  const mig = read('migrations/618_closing_notice_intakes.sql');
  assert.ok(/document_key\s+text NOT NULL UNIQUE/.test(mig) && /ux_closing_notice_intakes_primary_closing[\s\S]*WHERE role = 'primary'/.test(mig));
});

check('normalizeExtraction keeps HOA amounts as cents and drops empty lines', () => {
  const e = CDR.normalizeExtraction({ hoa_amounts_paid: [{ description: 'Transfer fee', amount_dollars: '1,250.00', paid_by: 'Seller' }, {}, null] });
  assert.deepStrictEqual(e.hoa_amounts_paid, [{ description: 'Transfer fee', amount_cents: 125000, paid_by: 'seller', payee: null }]);
  assert.deepStrictEqual(CDR.normalizeExtraction({}).hoa_amounts_paid, []);
});

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); console.log('  ok  ', name); }
    catch (e) { failures++; console.log('  FAIL', name); console.log(e && e.message); }
  }
  if (failures) { console.log(`${failures} failed`); process.exit(1); }
  console.log('all passed');
})();
