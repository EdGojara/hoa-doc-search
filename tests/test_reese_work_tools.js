#!/usr/bin/env node
// Reese's closing work tools (Ed 2026-12-02, lib/team/reese_tools). Synthetic data only: no production records,
// no real names, addresses, accounts or amounts. No network: every model, Graph and gate call is stubbed.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const RT = require('../lib/team/reese_tools');
const W = require('../lib/team/work_tools');

const tests = [];
const check = (name, fn) => tests.push([name, fn]);

const C = '00000000-0000-4000-8000-0000000000c1';
const C2 = '00000000-0000-4000-8000-0000000000c2';
const P = '00000000-0000-4000-8000-0000000000a1';
const P2 = '00000000-0000-4000-8000-0000000000a2';
const M = '00000000-0000-4000-8000-0000000000e1';
const M_OTHER = '00000000-0000-4000-8000-0000000000e2';
const ATT = '00000000-0000-4000-8000-0000000000f1';
const ATT_OTHER = '00000000-0000-4000-8000-0000000000f2';
const MT = '00000000-0000-4000-8000-0000000000e3';
const SALE = '00000000-0000-4000-8000-0000000000b1';
const PKT = '00000000-0000-4000-8000-0000000000d1';
const REESE = 'reese@bedrocktx.com';

// ---- a small fake PostgREST ---------------------------------------------------------------------------------
function fakeDb(tables) {
  const log = { inserts: [], updates: [] };
  let seq = 0;
  const like = (v, pat) => new RegExp('^' + String(pat).split('%').map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 's').test(String(v == null ? '' : v));
  const get = (r, k) => k.split('->').reduce((o, p) => (o == null ? o : o[p.replace(/>/g, '')]), r);
  const from = (table) => {
    const st = { f: [], op: 'select', row: null, patch: null, lim: null };
    const ok = (r) => st.f.every(([k, op, v]) => {
      const x = get(r, k);
      if (op === 'eq') return x === v; if (op === 'neq') return x !== v; if (op === 'is') return x == null; if (op === 'in') return v.includes(x);
      if (op === 'like') return like(x, v); if (op === 'ilike') return like(String(x || '').toLowerCase(), String(v).toLowerCase()); return true;
    });
    const exec = (one) => {
      const t = (tables[table] = tables[table] || []);
      if (st.op === 'insert') {
        const rows = (Array.isArray(st.row) ? st.row : [st.row]).map((r) => ({ id: r.id || `${table}-${++seq}`, ...r }));
        for (const row of rows) {
          if (table === 'audit_events' && row.idempotency_key && t.some((x) => x.idempotency_key === row.idempotency_key)) return { data: null, error: { code: '23505', message: 'duplicate' } };
          t.push(row); log.inserts.push([table, row]);
        }
        return { data: one ? rows[0] : rows, error: null };
      }
      if (st.op === 'update') {
        const hit = t.filter(ok); hit.forEach((r) => Object.assign(r, st.patch)); log.updates.push([table, st.patch, hit.map((r) => r.id)]);
        return { data: one ? hit[0] || null : hit, error: null };
      }
      let rows = t.filter(ok); if (st.lim != null) rows = rows.slice(0, st.lim);
      return { data: one ? rows[0] || null : rows, error: null };
    };
    const q = {
      select() { return q; }, order() { return q; }, limit(n) { st.lim = n; return q; }, or() { return q; }, contains() { return q; },
      eq(k, v) { st.f.push([k, 'eq', v]); return q; }, neq(k, v) { st.f.push([k, 'neq', v]); return q; }, is(k) { st.f.push([k, 'is']); return q; },
      in(k, v) { st.f.push([k, 'in', v]); return q; }, like(k, v) { st.f.push([k, 'like', v]); return q; }, ilike(k, v) { st.f.push([k, 'ilike', v]); return q; },
      insert(row) { st.op = 'insert'; st.row = row; return q; }, update(p) { st.op = 'update'; st.patch = p; return q; },
      single() { return Promise.resolve(exec(true)); }, maybeSingle() { return Promise.resolve(exec(true)); },
      then(res, rej) { return Promise.resolve(exec(false)).then(res, rej); },
    };
    return q;
  };
  const storage = { from: () => ({ upload: async () => ({ data: {}, error: null }), download: async () => ({ data: { arrayBuffer: async () => Buffer.from('%PDF-1.4 synthetic') }, error: null }) }) };
  return { from, storage, log, tables, rpc: async () => ({ data: null, error: { message: 'no rpc in this test' } }) };
}

const principal = { kind: 'staff', capabilities: new Set(['homeowner_search']), communities: 'all' };
function world(extra = {}) {
  const tables = {
    communities: [{ id: C, name: 'Example Creek', management_company_id: 'mc-1' }, { id: C2, name: 'Sample Ridge', management_company_id: 'mc-1' }],
    properties: [
      { id: P, street_address: '100 Example Creek Ln', unit: null, community_id: C, trusted_account_number: '9900000001', vantaca_account_id: null, communities: { name: 'Example Creek' } },
      { id: P2, street_address: '100 Sample Ridge Dr', unit: null, community_id: C2, trusted_account_number: '9900000002', vantaca_account_id: null, communities: { name: 'Sample Ridge' } },
    ],
    email_messages: [
      { id: M, mailbox: REESE, direction: 'inbound', graph_id: 'g1', has_attachments: true, community_id: C, sender_email: 'staffer@bedrocktx.com', classification: 'internal', recipients: [REESE], extracted: { recipients: { to: [{ address: REESE }], cc: [{ address: 'amandaalbright@bedrocktx.com' }] } }, subject: 'Closing for 100 Example Creek Ln' },
      { id: M_OTHER, mailbox: 'amandaalbright@bedrocktx.com', direction: 'inbound', graph_id: 'g2', has_attachments: true, community_id: C, sender_email: 'vendor@example.com', classification: 'vendor_general', recipients: ['amandaalbright@bedrocktx.com'], extracted: {} },
    ],
    email_attachments: [
      { id: ATT, email_message_id: M, filename: 'packet.pdf', mime: 'application/pdf', size_bytes: 2048, storage_path: 'email_attachments/m/packet.pdf', is_image: false, community_id: C, resolved_property_id: P },
      { id: ATT_OTHER, email_message_id: M_OTHER, filename: 'other.pdf', mime: 'application/pdf', size_bytes: 1024, storage_path: 'email_attachments/o/other.pdf', is_image: false, community_id: C },
    ],
    home_sales: [], ownership_change_proposals: [], library_documents: [], document_extracted_fields: [], homeowner_check_receipts: [], objectives: [], objective_events: [], audit_events: [],
    v_current_property_owners: [{ property_id: P, owner_contact_id: 'k1', owner_name: 'Pat Example', tenure_id: 't1' }],
    homeowner_transactions: [], journal_entries: [],
    ...extra,
  };
  const db = fakeDb(tables);
  const opened = new Map(); const calls = { attach: [], prepare: [], external: [], internal: [], ocr: 0 };
  const deps = {
    reeseMailbox: REESE,
    attachOrOpen: async (_s, a) => { calls.attach.push(a); if (opened.has(a.subjectKey)) return { obj: { id: opened.get(a.subjectKey), created: false } }; const id = `obj-${opened.size + 1}`; opened.set(a.subjectKey, id); tables.objectives.push({ id, subject_key: a.subjectKey, owner_persona: a.ownerPersona, accountable_persona: a.accountablePersona, status: 'open', subject_refs: a.refs || null }); return { obj: { id, created: true } }; },
    readAttachments: async (files) => files.map((f) => ({ name: f.name, kind: 'pdf', text: '', readable: false })),
    pageCount: async () => 9,
    ocr: async () => { calls.ocr++; return 'CLOSING PACKET page text: Pay to the order of Example Creek HOA $900.00; Pay to Bedrock Association Management $350.00'; },
    financialsGate: async () => {},
    prepareTransfer: async (_s, req) => { calls.prepare.push(req); return { action: 'created', proposal_id: 'prop-1', review_flags: [] }; },
    internalReplies: {
      handleExternal: async (a) => { calls.external.push(a); return { action: a.deps.dryRun ? 'would_send' : 'sent', reasons: [] }; },
      handleInternal: async (a) => { calls.internal.push(a); return { action: a.deps.dryRun ? 'would_send' : 'sent', reasons: [] }; },
    },
  };
  const ctx = (o = {}) => ({ supabase: db, principal, persona: 'reese', asker: { email: 'staffer@bedrocktx.com' }, sourceEmail: tables.email_messages[0], threadSources: [], dryRun: false, deps: { ...deps, ...(o.deps || {}) }, ...o, ...(o.deps ? { deps: { ...deps, ...o.deps } } : {}) });
  return { db, tables, calls, ctx };
}
// The principal check: every synthetic community is visible to staff.
require('../lib/lookups/principal').assertCommunity = () => true;
const run = (name, c, input) => W.runWorkTool(name, c, input);

// ---- scope ---------------------------------------------------------------------------------------------------
check('a message is Reese\'s by mailbox, To/Cc, or the copy held for her; otherwise not', () => {
  assert.ok(RT.isReeseMessage({ mailbox: REESE }, REESE));
  assert.ok(RT.isReeseMessage({ mailbox: 'amandaalbright@bedrocktx.com', extracted: { recipients: { to: [{ address: 'amandaalbright@bedrocktx.com' }], cc: [{ address: REESE }] } } }, REESE));
  assert.ok(RT.isReeseMessage({ mailbox: 'amandaalbright@bedrocktx.com', extracted: { cc_copy: { owner_mailbox: REESE } } }, REESE));
  assert.ok(!RT.isReeseMessage({ mailbox: 'amandaalbright@bedrocktx.com', recipients: ['amandaalbright@bedrocktx.com'], extracted: {} }, REESE));
});

check('read_attachment lists her message\'s files and reads a scanned PDF by OCR', async () => {
  const w = world();
  const list = await run('read_attachment', w.ctx(), {});
  assert.ok(list.ok); assert.deepStrictEqual(list.attachments.map((a) => a.attachment_id), [ATT]);
  const r = await run('read_attachment', w.ctx(), { attachment_id: ATT });
  assert.ok(r.ok, JSON.stringify(r)); assert.strictEqual(r.files[0].method, 'ocr'); assert.ok(/\$900\.00/.test(r.files[0].text)); assert.strictEqual(w.calls.ocr, 1);
});

check('read_attachment refuses a file from a message that is not Reese\'s', async () => {
  const w = world();
  const r = await run('read_attachment', w.ctx(), { attachment_id: ATT_OTHER });
  assert.strictEqual(r.ok, false); assert.strictEqual(r.error, 'not_reese_message');
});

check('read_attachment archives the files itself when ingest has not yet (and not in a dry run)', async () => {
  const w = world();
  w.tables.email_attachments = [];
  let archived = 0;
  const deps = { archive: async (m) => { archived++; w.tables.email_attachments.push({ id: ATT, email_message_id: m.id, filename: 'late.pdf', mime: 'application/pdf', storage_path: 'x', community_id: C }); return { archived: 1 }; } };
  const r = await run('read_attachment', w.ctx({ deps }), {});
  assert.strictEqual(archived, 1); assert.strictEqual(r.attachments.length, 1);
  w.tables.email_attachments = [];
  await run('read_attachment', w.ctx({ deps, dryRun: true }), {});
  assert.strictEqual(archived, 1, 'a dry run archives nothing');
});

// ---- the lot -------------------------------------------------------------------------------------------------
check('closing_lot_record refuses a bare house number and names a lot by association, property_id and account', async () => {
  const w = world();
  const bare = await run('closing_lot_record', w.ctx(), { address: '100' });
  assert.strictEqual(bare.ok, false); assert.strictEqual(bare.error, 'bare_house_number');
  const r = await run('closing_lot_record', w.ctx(), { address: '100 Example Creek Lane' });
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepStrictEqual([r.lot.association, r.lot.property_id, r.lot.account_number], ['Example Creek', P, '9900000001']);
  assert.strictEqual(r.owner_of_record[0].name, 'Pat Example');
});

// ---- record_closing: prepare only --------------------------------------------------------------------------------
check('record_closing prepares the transfer under Reese\'s authority and never approves it', async () => {
  const w = world();
  const r = await run('record_closing', w.ctx(), { property_id: P, settlement_date: '2099-01-15', buyer: { name: 'Sam Buyer' }, evidence: { kind: 'title_notice', title_company: 'Example Title', email_message_id: M }, reason: 'Closing packet from the title company names the buyer' });
  assert.ok(r.ok, JSON.stringify(r)); assert.strictEqual(r.transfer.status, 'pending');
  assert.strictEqual(w.calls.prepare.length, 1);
  assert.strictEqual(w.calls.prepare[0].evidence.provenance, 'teammate_independent');
  assert.ok(!w.db.log.updates.some(([t, p]) => t === 'ownership_change_proposals' || (p && p.status === 'approved')), 'nothing approved');
  assert.ok(!w.db.log.inserts.some(([t]) => ['homeowner_transactions', 'journal_entries', 'ownership_tenures'].includes(t)), 'nothing posted or transferred');
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'team', 'reese_tools.js'), 'utf8');
  for (const forbidden of ['approve_ownership_proposal', 'approveOne', 'approveBatch', 'recordReceipt', 'createDeposit', 'request_owner_authorization', 'executeAuthorized', 'approveAndPost']) {
    assert.ok(!src.includes(forbidden), `Reese's tools never call ${forbidden}`);
  }
});

check('record_closing does not prepare a second transfer and a dry run writes nothing', async () => {
  const w = world({ ownership_change_proposals: [{ id: 'prop-9', property_id: P, status: 'pending', effective_start_date: '2099-01-15' }] });
  const r = await run('record_closing', w.ctx(), { property_id: P, settlement_date: '2099-01-15', buyer: { name: 'Sam Buyer' }, evidence: { kind: 'title_notice', title_company: 'Example Title', email_message_id: M }, reason: 'Closing packet names the buyer' });
  assert.ok(r.already); assert.strictEqual(w.calls.prepare.length, 0);
  const w2 = world();
  const d = await run('record_closing', w2.ctx({ dryRun: true }), { property_id: P, settlement_date: '2099-01-15', buyer: { name: 'Sam Buyer' }, evidence: { kind: 'title_notice', title_company: 'Example Title', email_message_id: M }, reason: 'Closing packet names the buyer' });
  assert.ok(d.dry_run); assert.strictEqual(w2.calls.prepare.length, 0); assert.strictEqual(w2.db.log.inserts.length, 0);
});

check('record_closing reports the database refusal (nothing written)', async () => {
  const w = world();
  const r = await run('record_closing', w.ctx({ deps: { prepareTransfer: async () => ({ action: 'refused', reason: 'Reese has no active ownership_transfer_proposal authority' }) } }), { property_id: P, settlement_date: '2099-01-15', buyer: { name: 'Sam Buyer' }, evidence: { kind: 'title_notice', title_company: 'Example Title', email_message_id: M }, reason: 'Closing packet names the buyer' });
  assert.strictEqual(r.ok, false); assert.strictEqual(r.error, 'transfer_refused');
});

// ---- checks: prepare only, Bedrock fee off the owner ledger ----------------------------------------------------------
const packetNotes = { kind: 'closing_packet', property_id: P, property_address: '100 Example Creek Ln', closing_date: '2099-01-15', buyer_name: 'Sam Buyer', title_company_name: 'Example Title',
  checks: [
    { check_number: '5001', amount_cents: 90000, check_date: '2099-01-15', payee: 'Example Creek HOA, Inc.', memo: 'dues and working capital', classification: 'ASSOCIATION_PAYMENT' },
    { check_number: '5002', amount_cents: 35000, check_date: '2099-01-15', payee: 'Bedrock Association Management, LLC', memo: 'transfer fee', classification: 'BEDROCK_FEE' },
  ] };
check('prepare_closing_check_receipts registers only the Association check; the Bedrock fee stays off the owner ledger', async () => {
  const w = world({ library_documents: [{ id: PKT, community_id: C, uploaded_at: '2099-01-16T00:00:00Z', extraction_notes: JSON.stringify(packetNotes) }],
    home_sales: [{ id: SALE, property_id: P, community_id: C, status: 'closed', closing_date: '2099-01-15', source_document_id: null, management_transfer_fee_cents: null, notes: 'NEEDS REVIEW: closing document / settlement statement not on file.' }] });
  const r = await run('prepare_closing_check_receipts', w.ctx(), { packet_document_id: PKT });
  assert.ok(r.ok, JSON.stringify(r));
  const receipts = w.tables.homeowner_check_receipts;
  assert.strictEqual(receipts.length, 1); assert.strictEqual(receipts[0].amount_cents, 90000); assert.strictEqual(receipts[0].status, 'scanned');
  assert.ok(!receipts.some((x) => /bedrock/i.test(x.payee_name || '')), 'no receipt for the Bedrock check');
  assert.strictEqual(r.bedrock_fee_checks.length, 1);
  assert.strictEqual(w.tables.home_sales[0].management_transfer_fee_cents, 35000, 'the fee is noted on the home sale');
  assert.ok(!w.db.log.inserts.some(([t]) => ['homeowner_transactions', 'journal_entries'].includes(t)), 'nothing posted');
  assert.ok(!receipts.some((x) => ['recorded', 'deposited'].includes(x.status)));
  const ev = w.tables.audit_events.find((e) => e.action === 'closing_checks.receipts_prepared');
  assert.ok(ev); assert.deepStrictEqual([ev.actor_persona, ev.actor_user_id, ev.authority_class, ev.provenance], ['reese', null, 'closing_coordination', 'teammate_independent']);
  // Re-running prepares nothing twice.
  await run('prepare_closing_check_receipts', w.ctx(), { packet_document_id: PKT });
  assert.strictEqual(w.tables.homeowner_check_receipts.length, 1);
});

// ---- filing --------------------------------------------------------------------------------------------------------
check('file_closing_document files a resale certificate on the verified lot with Reese\'s audit and provenance', async () => {
  const w = world();
  const r = await run('file_closing_document', w.ctx({ deps: { initiatedBy: 'claude_code' } }), { attachment_id: ATT, kind: 'resale_certificate', property_id: P });
  assert.ok(r.ok, JSON.stringify(r));
  const doc = w.tables.library_documents[0];
  assert.strictEqual(JSON.parse(doc.extraction_notes).kind, 'resale_certificate'); assert.strictEqual(JSON.parse(doc.extraction_notes).property_id, P);
  assert.deepStrictEqual(w.tables.document_extracted_fields[0].fields.links.property_ids, [P]);
  const ev = w.tables.audit_events.find((e) => e.action === 'closing_document.filed');
  assert.strictEqual(ev.actor_persona, 'reese'); assert.strictEqual(ev.provenance, 'claude_code_assisted', 'a Claude Code session driving Reese is never "independent"');
});

check('file_closing_document refuses an attachment filed to another association and a bare house number', async () => {
  const w = world();
  const a = await run('file_closing_document', w.ctx(), { attachment_id: ATT, kind: 'resale_certificate', property_id: P2 });
  assert.strictEqual(a.error, 'attachment_in_another_association');
  const b = await run('file_closing_document', w.ctx(), { attachment_id: ATT, kind: 'resale_certificate', address: '100' });
  assert.strictEqual(b.error, 'bare_house_number');
  assert.strictEqual(w.tables.library_documents.length, 0);
});

check('file_closing_document links a closing packet to the home sale (blanks only) and refuses a packet for another lot', async () => {
  const mk = (notes) => async () => { const id = PKT; return { ok: true, packet: { id }, extracted: {}, match: {} }; };
  const w = world({ library_documents: [{ id: PKT, community_id: C, extraction_notes: JSON.stringify(packetNotes), uploaded_at: '2099-01-16T00:00:00Z' }],
    home_sales: [{ id: SALE, property_id: P, community_id: C, status: 'closed', closing_date: '2099-01-15', source_document_id: null, management_transfer_fee_cents: null, buyer_name: 'Sam Buyer', notes: 'NEEDS REVIEW: closing document / settlement statement not on file.' }] });
  const r = await run('file_closing_document', w.ctx({ deps: { readAndFileClosingPacket: mk() } }), { attachment_id: ATT, kind: 'closing_packet', property_id: P });
  assert.ok(r.ok, JSON.stringify(r));
  assert.strictEqual(w.tables.home_sales[0].source_document_id, PKT);
  assert.strictEqual(w.tables.home_sales[0].management_transfer_fee_cents, 35000);
  assert.ok(r.packet.checks.find((c) => c.payee.startsWith('Bedrock')).association_money === false);
  const w2 = world({ library_documents: [{ id: PKT, community_id: C, extraction_notes: JSON.stringify({ ...packetNotes, property_id: 'another-lot' }) }],
    home_sales: [{ id: SALE, property_id: P, community_id: C, status: 'closed', closing_date: '2099-01-15', source_document_id: null }] });
  const x = await run('file_closing_document', w2.ctx({ deps: { readAndFileClosingPacket: mk() } }), { attachment_id: ATT, kind: 'closing_packet', property_id: P });
  assert.strictEqual(x.error, 'packet_names_another_lot'); assert.strictEqual(w2.tables.home_sales[0].source_document_id, null);
});

// ---- Kat and the checklist ---------------------------------------------------------------------------------------------
check('request_kat_accounting opens one tracked item owned by Kat, accountable Amanda, with the evidence', async () => {
  const w = world();
  const r = await run('request_kat_accounting', w.ctx(), { property_id: P, summary: 'Record check #5001 $900.00 from the packet: seller dues and buyer working capital', receipt_ids: [SALE] });
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepStrictEqual([w.calls.attach[0].ownerPersona, w.calls.attach[0].accountablePersona], ['kat', 'amanda']);
  assert.ok(/posts/.test(w.calls.attach[0].refs.controls));
  const again = await run('request_kat_accounting', w.ctx(), { property_id: P, summary: 'Record check #5001 $900.00 from the packet: seller dues and buyer working capital' });
  assert.strictEqual(again.objective_id, r.objective_id); assert.strictEqual(again.created, false);
  // A re-run (a resume after a deploy) words the request differently: same receipt, the same item, never a second one.
  const reworded = await run('request_kat_accounting', w.ctx(), { property_id: P, summary: 'Please record the closing check (dues and working capital split) for this lot', receipt_ids: [SALE] });
  assert.strictEqual(reworded.objective_id, r.objective_id); assert.strictEqual(reworded.created, false);
  assert.strictEqual(w.tables.objectives.filter((o) => String(o.subject_key).startsWith(`reese_accounting:${P}:`)).length, 1);
});

check('track_closing keeps ONE checklist per closing (owner Reese, accountable Amanda) with due dates', async () => {
  const w = world({ library_documents: [{ id: PKT, community_id: C, extraction_notes: JSON.stringify(packetNotes), uploaded_at: '2099-01-16T00:00:00Z' }] });
  const a = await run('track_closing', w.ctx(), { property_id: P });
  const b = await run('track_closing', w.ctx(), { property_id: P });
  assert.ok(a.ok && b.ok); assert.strictEqual(a.objective_id, b.objective_id);
  assert.deepStrictEqual([w.calls.attach[0].ownerPersona, w.calls.attach[0].accountablePersona], ['reese', 'amanda']);
  assert.ok(a.items.some((i) => i.key === 'resale_certificate' && i.status === 'open' && i.due));
  assert.ok(a.items.some((i) => i.key.startsWith('bedrock_fee:')));
  assert.ok(a.items.some((i) => i.key === 'receipt:5001' && i.status === 'open'));
  assert.ok(a.next_action_due);
});

check('closingChecklist: complete only when every document, the transfer and every Association check are done', () => {
  const base = { lot: { property_id: P, account_number: '9900000001' }, today: '2099-02-01', next_business_day: '2099-02-02',
    documents: [{ kind: 'resale_certificate' }], packets: [{ id: PKT, notes: packetNotes }], proposal: { id: 'p', status: 'approved' },
    sale: { id: SALE, status: 'closed', source_document_id: PKT, management_transfer_fee_cents: 35000, buyer_contact_id: 'k2' }, kat_requests: [{ id: 'o', status: 'resolved' }] };
  assert.strictEqual(RT.closingChecklist({ ...base, receipts: [{ id: 'r', check_number: '5001', amount_cents: 90000, status: 'recorded' }] }).done, false);
  assert.strictEqual(RT.closingChecklist({ ...base, receipts: [{ id: 'r', check_number: '5001', amount_cents: 90000, status: 'reconciled' }] }).done, true);
  const pending = RT.closingChecklist({ ...base, proposal: { id: 'p', status: 'pending' }, receipts: [] });
  assert.ok(pending.items.find((i) => i.key === 'transfer' && i.owner === 'ed' && i.status === 'waiting'));
});

// ---- correspondence -------------------------------------------------------------------------------------------------
check('reply_to_message never sends a title company a figure, a commitment or a payment instruction', async () => {
  const w = world();
  w.tables.email_messages.push({ id: MT, mailbox: REESE, direction: 'inbound', sender_email: 'closer@exampletitle.com', classification: 'vendor_general', community_id: C, recipients: [REESE], extracted: {} });
  for (const body of ['The transfer fee is $350.00 and we will apply it today.', 'We will release the funds once the deed records.', 'Please wire the payoff to the association account.']) {
    const r = await run('reply_to_message', w.ctx(), { message_id: MT, body });
    assert.strictEqual(r.ok, false, body); assert.strictEqual(r.error, 'not_routine');
  }
  assert.strictEqual(w.calls.external.length, 0);
  const ok = await run('reply_to_message', w.ctx(), { message_id: MT, body: 'Thank you, we received the closing packet and are reviewing it now. I will follow up if anything else is needed.' });
  assert.ok(ok.ok); assert.strictEqual(w.calls.external.length, 1); assert.strictEqual(w.calls.external[0].draft.persona, 'reese');
});

check('reply_to_message answers staff through the internal gate and only from Reese\'s own mailbox', async () => {
  const w = world();
  const r = await run('reply_to_message', w.ctx(), { message_id: M, body: 'I filed the resale certificate on the lot and prepared the checks for Kat.' });
  assert.ok(r.ok); assert.strictEqual(w.calls.internal.length, 1); assert.deepStrictEqual(w.calls.internal[0].draft.cc, ['amandaalbright@bedrocktx.com']);
  const no = await run('reply_to_message', w.ctx(), { message_id: M_OTHER, body: 'I filed the resale certificate on the lot.' });
  assert.strictEqual(no.error, 'not_in_reese_mailbox');
  const d = await run('reply_to_message', w.ctx({ dryRun: true }), { message_id: M, body: 'I filed the resale certificate on the lot and prepared the checks for Kat.' });
  assert.strictEqual(w.calls.internal[1].deps.dryRun, true); assert.strictEqual(d.action, 'would_send');
});

// ---- registry --------------------------------------------------------------------------------------------------------
check('Reese\'s profile lists only tools that exist, and none that approves, records or releases', () => {
  const p = require('../lib/team/capabilities').PROFILES.reese;
  assert.ok(p.work_tools.every((n) => W.isWorkTool(n)));
  for (const n of ['read_attachment', 'closing_lot_record', 'file_closing_document', 'record_closing', 'prepare_closing_check_receipts', 'request_kat_accounting', 'track_closing', 'reply_to_message']) assert.ok(p.work_tools.includes(n), n);
  for (const n of ['request_owner_authorization', 'prepare_check_receipt', 'confirm_check_match', 'release_statement_hold']) assert.ok(!p.work_tools.includes(n), `${n} is not Reese's`);
  assert.ok(W.TOOLS.read_attachment.write === false && W.TOOLS.closing_lot_record.write === false);
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`  ok  ${name}`); }
    catch (e) { failed++; console.error(`  FAIL ${name}\n       ${e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n       ') : e}`); }
  }
  console.log(`\n${tests.length - failed}/${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
