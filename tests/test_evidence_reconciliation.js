// tests/test_evidence_reconciliation.js  (Ed 2026-11-28)
// "Document extraction is one source of evidence, not the final authority. Our AI employees must consider all
// available information, resolve discrepancies through independent research and exercise sound judgment
// before asking our human employees for assistance."
//
// Check Receipts weighs the reader's output against the request that came with the check and the records:
//   - a money order whose reader misread the address and the account number by one character, while the
//     email names the lot: matched without asking, the raw reading kept and the reconciliation recorded
//   - a money order's printed issue-date code (Western Union / HEB "D MMDDYY"; MoneyGram; USPS): parsed
//   - no readable date: recorded as of the received date, never a hold and never a question
//   - a TRUE conflict (the account number is lot A, the email says lot B): one specific question
//   - a resume after the sender answered: the existing receipt is used and confirmed, the work goes on, no
//     teammate is asked
//   - "This image was already scanned": resolves to that receipt and continues
//   - money orders are not personal checks: the MICR check digit, the printed D-code date (never a misread
//     year), "payment for" text is a memo not a payer, distinct serials are distinct payments
//   - find_property without a street suffix or by account number; the earlier-message check PDF and the
//     unposted interest that explains an overage (the earlier cases, kept as fixtures)
// Synthetic data only. Offline: no network, no model, no database.
const assert = require('assert');
const crypto = require('crypto');
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost:1';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'test';

const CR = require('../lib/payments/check_receipts');
const WR = require('../lib/team/work_requests');
const WT = require('../lib/team/work_tools');
const IA = require('../lib/team/inbox_answer');
const E = require('../lib/team/answer_engine');
const P = require('../lib/lookups/principal');
const { namesAreEquivalent, normalizeAddress } = require('../lib/entity_resolution');
const H = { namesAreEquivalent, normalizeAddress };

let failed = 0; const queue = [];
const check = (name, fn) => queue.push([name, fn]);

// ---- an in-memory Supabase ------------------------------------------------------------------------
function getPath(row, col) {
  if (!col.includes('->')) return col.includes('.') ? col.split('.').reduce((o, k) => (o == null ? o : o[k]), row) : row[col];
  const parts = col.split(/->>?/);
  let v = row[parts[0]];
  for (const k of parts.slice(1)) v = v == null ? v : v[k];
  return v == null ? null : (col.includes('->>') ? String(v) : v);
}
function memDb(tables = {}) {
  const t = (n) => (tables[n] = tables[n] || []);
  let seq = 0;
  function from(name) {
    const filters = []; let op = 'select'; let payload = null; let single = null; let lim = null; let rng = null;
    const b = {};
    const add = (f) => { filters.push(f); return b; };
    b.select = () => b; b.order = () => b;
    // or('a.eq.1,b.eq.2'): any of the equalities
    b.or = (expr) => add((r) => String(expr).split(',').some((part) => { const [c, op, ...v] = part.split('.'); return op === 'eq' && String(r[c]) === v.join('.'); }));
    b.range = (a, z) => { rng = [a, z]; return b; };
    b.limit = (n) => { lim = n; return b; };
    b.eq = (c, v) => add((r) => (c.includes('.') && !c.includes('->') && getPath(r, c) === undefined ? true : String(getPath(r, c)) === String(v)));
    b.neq = (c, v) => add((r) => String(getPath(r, c)) !== String(v));
    b.in = (c, vs) => add((r) => vs.map(String).includes(String(getPath(r, c))));
    b.is = (c, v) => add((r) => (v === null ? getPath(r, c) == null : getPath(r, c) === v));
    b.ilike = (c, v) => { const re = new RegExp('^' + String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*') + '$', 'i'); return add((r) => re.test(String(getPath(r, c) || ''))); };
    b.like = (c, v) => { const re = new RegExp('^' + String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*') + '$'); return add((r) => re.test(String(getPath(r, c) || ''))); };
    b.gt = (c, v) => add((r) => String(getPath(r, c)) > String(v));
    b.gte = (c, v) => add((r) => String(getPath(r, c)) >= String(v));
    b.lte = (c, v) => add((r) => String(getPath(r, c)) <= String(v));
    b.lt = (c, v) => add((r) => String(getPath(r, c)) < String(v));
    b.insert = (row) => { op = 'insert'; payload = row; return b; };
    b.update = (row) => { op = 'update'; payload = row; return b; };
    b.single = () => { single = 'one'; return b; };
    b.maybeSingle = () => { single = 'maybe'; return b; };
    b.then = (res, rej) => {
      let out;
      if (op === 'insert') {
        const rows = (Array.isArray(payload) ? payload : [payload]).map((r) => ({ id: r.id || `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`, created_at: new Date().toISOString(), ...r }));
        t(name).push(...rows); out = { data: single ? rows[0] : rows, error: null };
      } else {
        let rows = t(name).filter((r) => filters.every((f) => f(r)));
        if (op === 'update') { for (const r of rows) Object.assign(r, JSON.parse(JSON.stringify(payload))); }
        if (rng) rows = rows.slice(rng[0], rng[1] + 1);
        if (lim != null) rows = rows.slice(0, lim);
        out = { data: single ? (rows[0] || null) : rows, error: single === 'one' && !rows[0] ? { message: 'not found' } : null };
      }
      return Promise.resolve(out).then(res, rej);
    };
    return b;
  }
  return { from, tables, rpc: async () => ({ data: null, error: { message: 'no rpc' } }), storage: { from: () => ({ upload: async () => ({ error: null }) }) } };
}

// ---- synthetic association ------------------------------------------------------------------------
const CID = '22222222-2222-4222-8222-222222222222';
const LOT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';   // 4402 Heron Bend Lane, account 20450118
const LOT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';   // 4408 Heron Bend Lane, account 20450119
const LOT_C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';   // 2402 Heron Bend Lane, account 20450301
const KAT = 'kat@bedrocktx.com';
const seed = (extra = {}) => memDb({
  communities: [{ id: CID, name: 'Example Ranch', legal_name: 'Example Ranch Homeowners Association', hoa_legal_name: 'Example Ranch Homeowners Association', management_company_id: 'm1' }],
  properties: [
    { id: LOT_A, community_id: CID, street_address: '4402 Heron Bend Lane', vantaca_account_id: '20450118', trusted_account_number: null },
    { id: LOT_B, community_id: CID, street_address: '4408 Heron Bend Lane', vantaca_account_id: '20450119', trusted_account_number: null },
    { id: LOT_C, community_id: CID, street_address: '2402 Heron Bend Lane', vantaca_account_id: '20450301', trusted_account_number: null },
  ],
  ownership_tenures: [
    { id: 't-a', property_id: LOT_A, community_id: CID, kind: 'owner', end_date: null, vantaca_account_id: '20450118' },
    { id: 't-b', property_id: LOT_B, community_id: CID, kind: 'owner', end_date: null, vantaca_account_id: '20450119' },
    { id: 't-c', property_id: LOT_C, community_id: CID, kind: 'owner', end_date: null, vantaca_account_id: '20450301' },
  ],
  v_current_property_owners: [
    { property_id: LOT_A, community_id: CID, owner_name: 'Pat Example', street_address: '4402 Heron Bend Lane', owner_mailing_street: '4402 Heron Bend Lane' },
    { property_id: LOT_B, community_id: CID, owner_name: 'Lee Sample', street_address: '4408 Heron Bend Lane', owner_mailing_street: '4408 Heron Bend Lane' },
    { property_id: LOT_C, community_id: CID, owner_name: 'Jo Test', street_address: '2402 Heron Bend Lane', owner_mailing_street: '2402 Heron Bend Lane' },
  ],
  v_current_owner_balance: [], homeowner_check_receipts: [], homeowner_transactions: [], ar_payments: [], library_documents: [], homeowner_check_receipt_allocations: [],
  user_profiles: [{ id: 'u-1', email: 'cm@bedrocktx.com', role: 'staff', is_active: true, full_name: 'Casey Manager' }],
  ...extra,
});
const REQUEST = { subject: '4402 Heron Bend Ln |Example Ranch', body_full: 'Please process the 95.00 payment to 4402 Heron Bend LN for Example Ranch. I just deposited this payment.' };
const context = { stated_property_text: `${REQUEST.subject}\n${REQUEST.body_full}`, stated_community: 'Example Ranch', sender: 'cm@bedrocktx.com', source_message_id: 'msg-1' };
// What a reader returns for a money order: the handwriting misread by one character in the address
// (4 -> 1, "Heron" -> "Herin") and the account number (5 -> 6); the date only as the printed code.
const MISREAD = { is_check: true, instrument_type: 'money_order', issuer: 'Western Union / HEB', check_number: '19-000000001', amount_numeric: 95, amount_written_value: 95,
  payee_name: 'Example Ranch Homeowners Assn', memo: '1402 Herin Bend Ln', property_address_written: '1402 Herin Bend Ln', written_account_number: '20460118',
  printed_codes: 'A 123456 D 101326', check_date: null, signed: true, legibility: 'partial' };
const extractOf = (raw) => async () => ({ ...CR.normalizeCheckExtraction(raw), raw_extracted: { ...raw } });
const page = (tag) => ({ buffer: Buffer.from(`%PDF-1.4 synthetic money order ${tag}`), mimetype: 'application/pdf', originalname: `${tag}.pdf` });
const intake = (db, raw, { ctx = context, tag = 'mo1' } = {}) => CR.intakeCheck(db, { communityId: CID, front: page(tag), scanBatchId: crypto.randomUUID(), actor: 'test', context: ctx, extract: extractOf(raw), gate: async () => {} });
const mail = (over = {}) => ({ id: 'msg-1', mailbox: KAT, direction: 'inbound', classification: 'internal', conversation_id: 'conv-9', internet_message_id: '<imid-9>', graph_id: 'g9', sender_email: 'cm@bedrocktx.com', sender_name: 'Casey Manager', ...REQUEST, has_attachments: true, community_id: CID, received_at: '2026-11-28T15:00:00Z', ...over });
const baseDeps = (over = {}) => ({ anthropic: {}, attachmentBlocks: [], thread: { messages: [], attachment_sources: [] }, recipients: async () => ({ to: [], cc: [] }), findInRecords: async () => ({ receipts: [], scans: [] }), resume: null, ...over });

// ---- 1. the evidence rules (pure) --------------------------------------------------------------------
check('rules: a street number one confusable digit off on the same (fuzzy) street is near; an account one edit off is near; exact stays exact', () => {
  assert.ok(CR.nearStreetNumber('1402', '4402') && CR.nearStreetNumber('7507', '1507') && CR.nearStreetNumber('3080', '3000'));
  assert.ok(!CR.nearStreetNumber('2402', '4402'), '2 and 4 are not a confusable pair');
  assert.ok(!CR.nearStreetNumber('1302', '4402'), 'two digits off is not a misread');
  assert.ok(CR.streetNameClose(['herin', 'bend', 'lane'], ['heron', 'bend', 'lane']) && !CR.streetNameClose(['oak', 'bend', 'lane'], ['heron', 'bend', 'lane']));
  assert.deepStrictEqual(CR.addressSignal('4402 heron bend lane', '4402 heron bend lane'), { kind: 'exact' });
  assert.strictEqual(CR.addressSignal('1402 herin bend lane', '4402 heron bend lane').kind, 'near');
  assert.strictEqual(CR.addressSignal('1402 herin bend drive', '4402 heron bend lane'), null, 'a different street suffix is a different street');
  assert.deepStrictEqual(CR.accountSignal('20450118', ['20450118']), { kind: 'exact', account: '20450118' });
  assert.deepStrictEqual(CR.accountSignal('20460118', ['20450118']), { kind: 'near', account: '20450118' });
  assert.strictEqual(CR.accountSignal('20460119', ['20450118']), null, 'two digits off is not the account');
  assert.strictEqual(CR.accountSignal('555', ['556']), null, 'too short to call one digit a misread');
});

check('rules: the request alone never matches a payment; with the document it raises confidence; account + address + stated lot = high', () => {
  const cands = [{ property_id: LOT_A, tenure_id: 't-a', street_address: '4402 Heron Bend Lane', owner_names: [], vantaca_account_ids: ['20450118'] }, { property_id: LOT_B, tenure_id: 't-b', street_address: '4408 Heron Bend Lane', owner_names: [], vantaca_account_ids: ['20450119'] }];
  const blank = CR.decideMatch(CR.scoreCandidates({ amount_cents: 9500 }, cands, H, { context }));
  assert.strictEqual(blank.status, 'exception', 'a check that identifies nothing is not matched on the email alone');
  assert.ok(blank.unsupported_stated && blank.unsupported_stated.property_id === LOT_A && /request alone is not a match/.test(blank.reason));
  const x = CR.normalizeCheckExtraction(MISREAD);
  const s = CR.scoreCandidates(x, cands, H, { context });
  const d = CR.decideMatch(s);
  assert.strictEqual(d.status, 'matched'); assert.strictEqual(d.property_id, LOT_A); assert.strictEqual(d.confidence, 'high');
  for (const sig of ['account_number_near', 'property_address_near', 'request_stated_lot', 'reconciled_misread']) assert.ok(d.evidence.some((e) => e.signal === sig), sig);
  assert.ok(/Reader misread corrected by the account number, the address and the sender's email/.test(d.reconciliation.note), d.reconciliation.note);
  assert.deepStrictEqual(d.reconciliation.corrected.map((c) => c.read), ['20460118', '1402 Herin Bend Ln']);
});

// ---- 2. money-order dates --------------------------------------------------------------------------
check('dates: Western Union / HEB D-code (MMDDYY), MoneyGram labelled date and USPS boxes are parsed; a non-date code is not', () => {
  const wu = CR.normalizeCheckExtraction(MISREAD);
  assert.strictEqual(wu.check_date, '2026-10-13'); assert.strictEqual(wu.check_date_source, 'money_order_d_code'); assert.ok(!wu.issues.includes('no_date'));
  assert.strictEqual(CR.moneyOrderDate({ instrument_type: 'money_order', issuer: 'MoneyGram', printed_codes: 'SERIAL 0000000 DATE 10/13/2026' }).date, '2026-10-13');
  assert.strictEqual(CR.moneyOrderDate({ instrument_type: 'money_order', issuer: 'USPS', printed_codes: 'YEAR MONTH DAY 2026 10 13' }).date, '2026-10-13');
  assert.strictEqual(CR.moneyOrderDate({ instrument_type: 'money_order', printed_codes: 'A 123456 D 131326' }), null, 'month 13 is not a date');
  assert.strictEqual(CR.moneyOrderDate({ instrument_type: 'check', printed_codes: 'D 101326' }), null, 'only money orders carry the D-code');
  assert.strictEqual(CR.statedDate('The date of this money order is 10/13/2026.'), '2026-10-13');
  assert.strictEqual(CR.statedDate('10/13/2026 or 10/14/2026'), null, 'two dates is not a stated date');
});

// ---- 3. intake: matched without asking ------------------------------------------------------------
check('intake: the misread money order with the email naming the lot is MATCHED (no exception, no ask); the raw reading is kept and the reconciliation recorded', async () => {
  const db = seed();
  const out = await intake(db, MISREAD);
  const rc = out.receipt;
  assert.strictEqual(rc.status, 'matched', rc.exception_reason); assert.strictEqual(rc.property_id, LOT_A); assert.strictEqual(rc.tenure_id, 't-a'); assert.strictEqual(rc.match_confidence, 'high');
  assert.strictEqual(rc.check_date, '2026-10-13'); assert.strictEqual(rc.extracted.check_date_source, 'money_order_d_code');
  assert.strictEqual(rc.extracted.memo, '1402 Herin Bend Ln', 'never silently overwritten'); assert.strictEqual(rc.extracted.written_account_number, '20460118');
  assert.ok(rc.extracted.reconciliation && /Reader misread corrected/.test(rc.extracted.reconciliation.note));
  assert.strictEqual(rc.extracted.request_context.source_message_id, 'msg-1');
  assert.ok(rc.match_evidence.some((e) => e.signal === 'reconciled_misread'));
});

check('intake through Kat\'s tool: the request email is the context, so the same money order is matched on the first pass', async () => {
  const db = seed();
  const L = require('../lib/lookups');
  const keep = { split: CR.splitUpload, rc: L.resolveCommunity };
  CR.splitUpload = async (f) => [{ originalname: 'p1.pdf', buffer: f.buffer, mimetype: 'application/pdf' }];
  L.resolveCommunity = async () => ({ community: { id: CID, name: 'Example Ranch' } });
  try {
    const ctx = { supabase: db, principal: P.staffPrincipal({ user_id: 'u-1', verified: true }), asker: { email: 'cm@bedrocktx.com' }, sourceEmail: mail(), deps: { attachments: async () => [{ filename: 'mo.pdf', buffer: Buffer.from('%PDF-1.4 kat tool money order') }], extractCheck: extractOf(MISREAD), financialsGate: async () => {} } };
    const out = await WT.runWorkTool('prepare_check_receipt', ctx, { community: 'Example Ranch', treatment: 'payment on account' });
    assert.strictEqual(out.ok, true, JSON.stringify(out)); assert.strictEqual(out.status, 'matched'); assert.strictEqual(out.property_id, LOT_A);
    assert.ok(/Reader misread corrected/.test(out.reconciled || ''), 'the tool tells the engine what was reconciled');
  } finally { CR.splitUpload = keep.split; L.resolveCommunity = keep.rc; }
});

// ---- 4. no date ---------------------------------------------------------------------------------
check('no readable date: recorded as of the received date, not held; confirmMatch never holds for a date; the engine never asks for one', async () => {
  const db = seed();
  const { printed_codes, ...noCode } = MISREAD;
  const out = await intake(db, { ...noCode, memo: '4402 Heron Bend Ln', property_address_written: '4402 Heron Bend Ln', written_account_number: '20450118' }, { tag: 'nodate' });
  const rc = out.receipt;
  assert.strictEqual(rc.status, 'matched', rc.exception_reason); assert.ok(!/date/i.test(rc.exception_reason || ''));
  assert.strictEqual(rc.check_date, rc.received_date); assert.strictEqual(rc.extracted.check_date_source, 'received_date');
  assert.ok(rc.extracted.issues.includes('no_date'), 'the raw reading still says no date was read');
  // An older receipt with no date: confirming it fills the received date, never a "Missing check date" hold.
  db.tables.homeowner_check_receipts.push({ id: 'old-1', community_id: CID, status: 'exception', check_number: '77', amount_cents: 9500, check_date: null, received_date: '2026-11-20', property_id: LOT_A, tenure_id: 't-a', extracted: {}, match_candidates: [] });
  const c = await CR.confirmMatch(db, 'old-1', { actor: 'test' });
  assert.strictEqual(c.status, 'matched', c.exception_reason); assert.strictEqual(c.check_date, '2026-11-20'); assert.strictEqual(c.extracted.check_date_source, 'received_date');
  const g = WR.guardMissing([{ item: 'A usable date for the money order (or the deposit date)', why: 'the money order carries no legible date' }, { item: 'the HOA closing date', why: 'for the resale certificate' }], { text: 'x' });
  assert.deepStrictEqual(g.kept.map((k) => k.item), ['the HOA closing date'], 'a check date is never asked; other dates still can be');
  assert.ok(/received date/.test(g.dropped[0].reason));
});

// ---- 5. a true conflict ---------------------------------------------------------------------------
check('true conflict: the account number on the check is lot B, the email names lot A: held, and ONE specific question naming both', async () => {
  const db = seed();
  const conflicting = { ...MISREAD, memo: null, property_address_written: null, written_account_number: '20450119' };
  const out = await intake(db, conflicting, { tag: 'conflict' });
  assert.strictEqual(out.receipt.status, 'exception'); assert.strictEqual(out.receipt.property_id, null, 'neither source wins alone');
  assert.ok(out.conflict && out.conflict.stated.property_id === LOT_A && out.conflict.document.property_id === LOT_B);
  assert.ok(/account number on the check belongs to 4408 Heron Bend Lane, but your email says 4402 Heron Bend Lane\. Which lot/i.test(out.question), out.question);
  // Through the inbox: the engine's vague item becomes that one question; nothing about the date is asked.
  const rc = out.receipt;
  const db2 = seed({ homeowner_check_receipts: [{ ...rc, extracted: { ...rc.extracted, request_context: undefined, conflict: undefined } }] });
  const engine = async () => ({ ok: true, kind: 'work_request', answer: 'I need to confirm the property.', evidence: [], resolved: false, needs: [], handoffs: [], proposed_actions: [], tool_calls: 2,
    work: { status: 'needs_info', missing: [{ item: 'Confirmation of which property the money order is for', why: 'the account number does not match the address' }, { item: 'A usable date for the money order', why: 'no legible date' }], done: [] }, work_steps: [], work_records: { receipt_ids: [rc.id] }, corpus: '' });
  const d = await IA.answerInbound({ supabase: db2, persona: 'kat', email: mail(), deps: baseDeps({ answer: engine }) });
  assert.deepStrictEqual(d.needs_from_them.length, 1, JSON.stringify(d.needs_from_them));
  assert.ok(/belongs to 4408 Heron Bend Lane, but your email says 4402 Heron Bend Lane/.test(d.body) && /Which lot should this payment go to\?/.test(d.body), d.body);
  assert.ok(/^Hi Casey,\n\nQuick question on 4402 Heron Bend Ln, Example Ranch\./.test(d.body), d.body);
  assert.ok(!/I have started on|Please process the 95\.00|date/i.test(d.body), 'short, specific, no quoted request, no date ask');
  assert.strictEqual(db2.tables.homeowner_check_receipts[0].status, 'exception', 'a conflict is never resolved by a guess');
});

// ---- 6. resume after the sender answers -----------------------------------------------------------
check('resume: the sender\'s answer and the EXISTING receipt are used (no re-scan), confirmMatch applies the correction and the date, no teammate is asked, the work goes on to authorization', async () => {
  // The receipt as intake left it before this fix: the address misread, no context, held.
  const RID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const raw = { ...MISREAD, written_account_number: null, printed_codes: null };
  const db = seed({ homeowner_check_receipts: [{ id: RID, community_id: CID, status: 'exception', exception_reason: 'No matching homeowner account found. Choose the account.', check_number: '19000000001', amount_cents: 9500, check_date: null, received_date: '2026-11-28',
    memo: raw.memo, written_account_number: null, property_id: null, tenure_id: null, front_sha256: 'f'.repeat(64), extracted: { ...raw, issues: ['no_date'] }, match_candidates: [] }] });
  const objective = { id: 'obj-1', owner_persona: 'kat', status: 'waiting_third_party', community_id: CID, subject_refs: { request: { state: 'waiting_on_sender', owner: 'kat', requester: { email: 'cm@bedrocktx.com', name: 'Casey Manager', kind: 'staff' }, cc: [],
    thread: { mailbox: KAT, inbound_id: 'msg-1', conversation_id: 'conv-9', subject: REQUEST.subject }, summary: `${REQUEST.subject}: ${REQUEST.body_full}`, records: { receipt_ids: [RID] },
    asked: { items: [{ item: 'Confirmation that the money order is for 4402 Heron Bend Lane', why: 'the handwritten address does not match' }], asked_at: '2026-11-28T16:00:00Z', followups: 0 }, history: [] } } };
  db.tables.objectives = [objective]; db.tables.objective_events = [];
  let seen = null;
  const engine = async (args) => { seen = args; return { ok: true, kind: 'work_request', answer: 'The money order is matched to 4402 Heron Bend Ln and I have asked for its recording to be authorized.', evidence: [], resolved: false, needs: [], handoffs: [], proposed_actions: [], tool_calls: 1,
    work: { status: 'awaiting_authorization', done: ['confirmed receipt to 4402 Heron Bend Lane'], pending: ['authorization'] }, work_steps: [], work_records: { authorization_id: 'auth-1' }, corpus: '' }; };
  const reply = mail({ id: 'msg-2', internet_message_id: '<imid-10>', subject: `RE: ${REQUEST.subject}`, body_full: 'The address is correct. 4402 Heron Bend Ln. The date of this money order is 10/13/2026.', has_attachments: false });
  const d = await IA.answerInbound({ supabase: db, persona: 'kat', email: reply, deps: baseDeps({ resume: objective, answer: engine }) });
  const rc = db.tables.homeowner_check_receipts[0];
  assert.strictEqual(rc.status, 'matched', rc.exception_reason); assert.strictEqual(rc.property_id, LOT_A); assert.strictEqual(rc.check_date, '2026-10-13'); assert.strictEqual(rc.extracted.check_date_source, 'confirmed');
  assert.ok(/Reconciled by Kat/.test(rc.override_note) && /request that came with the check names this lot/.test(rc.override_note), rc.override_note);
  assert.strictEqual(db.tables.homeowner_check_receipts.length, 1, 'no second receipt');
  assert.ok(seen.deps.resume === true, 'a resumed request runs without teammate asks');
  assert.ok(/ALREADY RECONCILED/.test(seen.question) && new RegExp(`receipt_id ${RID}: matched`).test(seen.question), 'the engine starts from the reconciled receipt');
  assert.ok(/ALREADY ON THIS REQUEST: Check Receipts receipt_id/.test(seen.question) && /do not scan the check again/.test(seen.question));
  assert.strictEqual(objective.subject_refs.request.state, 'awaiting_authorization');
  assert.ok(objective.subject_refs.request.records.receipt_ids.includes(RID));
  assert.ok(!db.tables.objectives.some((o) => o.owner_persona === 'tessa'), 'no question for Tessa');
  assert.ok(!d.needs_from_them.length);
  // And the engine itself offers no ask_teammate tool on a resume.
  const tools = []; const model = { messages: { create: async (a) => { tools.push((a.tools || []).map((x) => x.name)); return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ answer: 'ok', resolved: false, kind: 'work_request', work: { status: 'prepared' } }) }] }; } } };
  await E.answer({ supabase: memDb(), anthropic: model, persona: 'kat', principal: P.staffPrincipal({ user_id: 'u', verified: true }), question: 'continue', deps: { resume: true } });
  await E.answer({ supabase: memDb(), anthropic: model, persona: 'kat', principal: P.staffPrincipal({ user_id: 'u', verified: true }), question: 'new request' });
  assert.ok(!tools[0].includes('ask_teammate') && tools[0].includes('confirm_check_match'), JSON.stringify(tools[0]));
  assert.ok(tools[1].includes('ask_teammate'), 'a new request may still ask a teammate');
});

// ---- 7. "already scanned" -------------------------------------------------------------------------
check('"This image was already scanned" resolves to the existing receipt (reconciled with the request) and the work continues', async () => {
  const bytes = Buffer.from('%PDF-1.4 the same money order again');
  const sha = crypto.createHash('sha256').update(bytes).digest('hex');
  const RID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const raw = { ...MISREAD };
  const db = seed({ homeowner_check_receipts: [{ id: RID, community_id: CID, status: 'exception', exception_reason: 'No matching homeowner account found. Choose the account.', check_number: '19000000001', amount_cents: 9500, check_date: '2026-10-13', received_date: '2026-11-28',
    memo: raw.memo, written_account_number: raw.written_account_number, property_id: null, tenure_id: null, front_sha256: sha, extracted: { ...raw, issues: [] }, match_candidates: [] }] });
  const L = require('../lib/lookups');
  const keep = { split: CR.splitUpload, rc: L.resolveCommunity };
  CR.splitUpload = async (f) => [{ originalname: 'p1.pdf', buffer: f.buffer, mimetype: 'application/pdf' }];
  L.resolveCommunity = async () => ({ community: { id: CID, name: 'Example Ranch' } });
  try {
    const ctx = { supabase: db, principal: P.staffPrincipal({ user_id: 'u-1', verified: true }), asker: { email: 'cm@bedrocktx.com' }, sourceEmail: mail(), deps: { attachments: async () => [{ filename: 'mo.pdf', buffer: bytes }], extractCheck: async () => { throw new Error('must not re-read an image already scanned'); }, financialsGate: async () => {} } };
    const out = await WT.runWorkTool('prepare_check_receipt', ctx, { community: 'Example Ranch', treatment: 'payment on account' });
    assert.strictEqual(out.ok, true, JSON.stringify(out)); assert.strictEqual(out.receipt_id, RID); assert.strictEqual(out.already_scanned, true);
    assert.strictEqual(out.status, 'matched'); assert.strictEqual(out.property_id, LOT_A);
    assert.deepStrictEqual(out.records, { receipt_ids: [RID] });
    assert.strictEqual(db.tables.homeowner_check_receipts.length, 1, 'never a second receipt');
    // confirm_check_match on the same receipt is idempotent: already matched, nothing re-decided.
    const again = await WT.runWorkTool('confirm_check_match', ctx, { receipt_id: RID });
    assert.strictEqual(again.ok, true); assert.strictEqual(again.status, 'matched'); assert.strictEqual(again.reconcile, 'matched');
  } finally { CR.splitUpload = keep.split; L.resolveCommunity = keep.rc; }
});

check('confirm_check_match: an explicit lot needs its basis; against a document conflict it needs the sender\'s answer; a document hold is never cleared', async () => {
  const db = seed();
  const out = await intake(db, { ...MISREAD, memo: null, property_address_written: null, written_account_number: '20450119' }, { tag: 'conflict2' });
  const ctx = { supabase: db, principal: P.staffPrincipal({ user_id: 'u-1', verified: true }), asker: { email: 'cm@bedrocktx.com' }, sourceEmail: mail(), deps: {} };
  const noBasis = await WT.runWorkTool('confirm_check_match', ctx, { receipt_id: out.receipt.id, property_id: LOT_A });
  assert.strictEqual(noBasis.ok, false); assert.strictEqual(noBasis.error, 'basis_required');
  const guess = await WT.runWorkTool('confirm_check_match', ctx, { receipt_id: out.receipt.id, property_id: LOT_A, basis: 'the email names 4402 Heron Bend Ln' });
  assert.strictEqual(guess.ok, false); assert.strictEqual(guess.error, 'conflict_unresolved'); assert.ok(/Which lot/.test(guess.ask));
  const answered = await WT.runWorkTool('confirm_check_match', ctx, { receipt_id: out.receipt.id, property_id: LOT_A, basis: 'Casey confirmed in her reply that it is for 4402 Heron Bend Ln; the owner wrote the neighbor\'s account number' });
  assert.strictEqual(answered.ok, true, JSON.stringify(answered)); assert.strictEqual(answered.status, 'matched'); assert.strictEqual(answered.property_id, LOT_A);
  // A document problem (the amounts disagree) stays for a person even when the lot is clear.
  const db2 = seed();
  const bad = await intake(db2, { ...MISREAD, amount_numeric: 59, amount_written_value: 95 }, { tag: 'amounts' });
  assert.strictEqual(bad.receipt.status, 'exception');
  const rec = await CR.reconcileReceipt(db2, bad.receipt.id, { context, actor: 'test' });
  assert.ok(['held', 'matched'].includes(rec.status));
  if (rec.status === 'matched') assert.fail('a document hold was cleared');
});

// ---- 8. the ask itself ---------------------------------------------------------------------------
check('the ask is short and human: the item and why, no "I have started on <subject>: <quoted body>"', () => {
  const req = { requester: { name: 'Casey Manager' }, summary: `${REQUEST.subject}: ${REQUEST.body_full}`, topic: REQUEST.subject };
  const one = WR.replyText(req, 'waiting_on_sender', { items: [{ item: 'Which lot should this payment go to?', why: 'the account number on it belongs to 4408 Heron Bend Ln, but your email says 4402 Heron Bend Ln' }] });
  assert.ok(/^Hi Casey,\n\nQuick question on 4402 Heron Bend Ln, Example Ranch\. The account number on it belongs to 4408 Heron Bend Ln, but your email says 4402 Heron Bend Ln\. Which lot should this payment go to\?/.test(one), one);
  assert.ok(!/I have started on|Please process/.test(one));
  assert.ok(one.split(/\s+/).length < 60, 'short');
  const two = WR.replyText(req, 'waiting_on_sender', { items: [{ item: 'the back of the check', why: 'the endorsement is needed' }, { item: 'Which lot is it for?', why: '' }] });
  assert.ok(/A couple of things on 4402 Heron Bend Ln, Example Ranch before I can finish it:/.test(two) && /- the back of the check \(the endorsement is needed\)/.test(two) && /- Which lot is it for\?/.test(two), two);
});

check('the engine is told: extraction is evidence, reconcile before asking, never ask for an unreadable date, "already scanned" is the receipt', () => {
  const sys = E.systemPrompt(require('../lib/team/capabilities').personaFor('kat'), { asker: { kind: 'staff', name: 'Casey' }, channel: 'email', canAsk: true, workTools: ['prepare_check_receipt', 'confirm_check_match'] });
  for (const re of [/EVIDENCE, NOT AUTHORITY/, /confirm_check_match/, /truly conflicts/, /date that cannot be read is never a reason to ask/, /"already scanned"\) IS that receipt/, /Never ask a teammate what your own tools or the records answer/]) assert.ok(re.test(sys), String(re));
  assert.ok(require('../lib/team/capabilities').personaFor('kat').work_tools.includes('confirm_check_match'));
});

// ---- 9. money orders are not personal checks (Ed 2026-11-28) ---------------------------------------
// Three Western Union / HEB money orders for one lot, same amount, consecutive months: the MICR is the
// printed serial plus one check digit; the issue date is the printed D-code (one reading got the year
// wrong); the "payment for" line ("HOA Fees") was read as a person.
const MO3 = [
  { serial: '19-700000001', micr: '197000000014', code: 'D 091526', read: '2026-09-15', want: '2026-09-15' },
  { serial: '19-700000188', micr: '197000001883', code: 'D 101526', read: '2020-10-15', want: '2026-10-15' },
  { serial: '19-711111222', micr: '197111112227', code: 'D 110926', read: null, want: '2026-11-09' },
];
const moRaw = (m) => ({ is_check: true, instrument_type: 'money_order', issuer: 'Western Union / HEB', check_number: m.serial, micr_check_number: m.micr, micr_routing: '000000000', micr_account: '1234567890',
  printed_codes: `A 222222 ${m.code}`, check_date: m.read, amount_numeric: 350, amount_written_value: 350, payee_name: 'Example Ranch Homeowners Assn', payer_name: 'Hollie Fenn', payment_for: 'HOA Fees',
  property_address_written: '4402 Heron Bend Ln', written_account_number: '20450118', signed: false, legibility: 'clear' });

check('money orders: MICR = serial + check digit is consistent; the D-code date governs (a misread year is not used); "payment for" text is a memo, never a payer; no bank-account or signature rules', () => {
  for (const m of MO3) {
    const x = CR.normalizeCheckExtraction(moRaw(m));
    assert.strictEqual(x.instrument_type, 'money_order');
    assert.ok(!x.issues.includes('check_number_mismatch'), `${m.serial}: ${x.issues}`); assert.strictEqual(x.serial_check_digit, true);
    assert.strictEqual(x.check_number, m.serial.replace(/\D/g, ''));
    assert.strictEqual(x.check_date, m.want, m.serial); assert.strictEqual(x.check_date_source, 'money_order_d_code');
    assert.strictEqual(x.payer_name, null, 'a money order has a purchaser, not a payer; "HOA Fees" is not a person'); assert.strictEqual(x.memo, 'HOA Fees');
    assert.strictEqual(x.micr_fingerprint, null); assert.strictEqual(x.routing_number, null); assert.strictEqual(x.account_last4, null);
    assert.ok(!x.issues.includes('unsigned') && !x.issues.includes('no_date'), String(x.issues));
  }
  assert.strictEqual(CR.normalizeCheckExtraction({ ...moRaw(MO3[0]), purchaser_name: 'Pat Example' }).payer_name, 'Pat Example', 'the purchaser line is the payer');
  // Without a code, an implausible read year is not used (the received date then applies).
  const old = CR.normalizeCheckExtraction({ ...moRaw(MO3[1]), printed_codes: null });
  assert.strictEqual(old.check_date, null); assert.ok(old.issues.includes('implausible_date_read') && old.issues.includes('no_date'));
  // A personal check keeps the personal-check rules: a MICR number one digit longer IS a mismatch, unsigned is flagged.
  const pc = CR.normalizeCheckExtraction({ check_number: '1042', micr_check_number: '10425', check_date: '2026-10-09', amount_numeric: 10, micr_routing: '111000025', micr_account: '000123456789', signed: false });
  assert.ok(pc.issues.includes('check_number_mismatch') && pc.issues.includes('unsigned')); assert.ok(pc.micr_fingerprint);
  assert.ok(CR.serialConsistent('19700000001', '197000000014') && !CR.serialConsistent('19700000001', '197000000024'));
});

check('money orders: three distinct serials for the same lot and amount are three receipts, none a duplicate; the same serial again is', async () => {
  const db = seed();
  const out = [];
  for (const [i, m] of MO3.entries()) out.push(await intake(db, moRaw(m), { tag: `mo3-${i}` }));
  for (const o of out) {
    assert.ok(o.receipt, JSON.stringify(o)); assert.strictEqual(o.receipt.status, 'matched', o.receipt.exception_reason);
    assert.ok(!(o.receipt.duplicate_findings || []).length, JSON.stringify(o.receipt.duplicate_findings));
  }
  assert.deepStrictEqual(out.map((o) => o.receipt.check_date), MO3.map((m) => m.want));
  assert.strictEqual(new Set(out.map((o) => o.receipt.check_number)).size, 3);
  // The same serial on a new scan (another image, a different amount read) is the same instrument: blocked.
  const again = await intake(db, { ...moRaw(MO3[1]), amount_numeric: 35, amount_written_value: 35 }, { tag: 'mo3-rescan' });
  assert.strictEqual(again.receipt.status, 'exception'); assert.ok(again.receipt.duplicate_findings.some((d) => d.kind === 'same_serial' && d.severity === 'blocking'));
  // A recorded money order with a different serial on the ledger is not a "possible duplicate" of this one.
  const f = CR.classifyDuplicates({ check: { id: 'x', check_number: '19700000188', amount_cents: 35000 }, ledger: [
    { id: 'h1', amount_cents: -35000, transaction_date: '2026-11-10', description: 'Money order', raw_row_jsonb: { source: 'check_receipt', check_receipt_id: 'other', check_number: '19700000001' } },
    { id: 'h2', amount_cents: -35000, transaction_date: '2026-11-11', description: 'Imported payment', raw_row_jsonb: { source: 'vantaca' } }] });
  assert.deepStrictEqual(f.map((x) => x.homeowner_txn_id), ['h2'], 'distinct serial skipped; an import without a number still holds for a reason');
  // And the engine never asks the sender whether they are "the same item".
  const g = WR.guardMissing([{ item: 'Whether the 9/15 and 10/15 money orders are the same item', why: 'same amount and lot' }], { text: 'x' });
  assert.strictEqual(g.kept.length, 0); assert.ok(/distinct serials are distinct payments/.test(g.dropped[0].reason));
});

// ---- 10. find_property robustness ------------------------------------------------------------------
check('find_property: an address with no street suffix, the number after the name, or an account number resolves uniquely; still never a guess between two', async () => {
  const AP = require('../lib/lookups/account_position');
  const db = memDb({ properties: [
    { id: 'p-ev', street_address: '5830 Example Evergreen Lane', community_id: CID, vantaca_account_id: '30111222', communities: { name: 'Example Ranch' } },
    { id: 'p-x', street_address: '5830 Other Way', community_id: CID, communities: { name: 'Example Ranch' } },
    { id: 'p-t1', street_address: '700 Twin Oak Court', community_id: CID, communities: { name: 'Example Ranch' } },
    { id: 'p-t2', street_address: '700 Twin Oak Drive', community_id: CID, communities: { name: 'Example Ranch' } }] });
  const me = P.staffPrincipal({ user_id: 'u', verified: true });
  const a = await AP.findProperty(me, { address: '5830 Example Evergreen' }, { supabase: db });
  assert.strictEqual(a.unique, true, JSON.stringify(a)); assert.strictEqual(a.matches[0].property_id, 'p-ev');
  const b = await AP.findProperty(me, { address: 'Example Evergreen 5830' }, { supabase: db });
  assert.strictEqual(b.unique, true, JSON.stringify(b));
  const c = await AP.findProperty(me, { account: '30111222' }, { supabase: db });
  assert.strictEqual(c.unique, true); assert.strictEqual(c.matched_by, 'account number');
  const d = await AP.findProperty(me, { address: '700 Twin Oak' }, { supabase: db });
  assert.strictEqual(d.unique, false); assert.strictEqual(d.count, 2, 'two lots fit: reported, never guessed');
});

// ---- 11. the earlier cases, as regression fixtures -------------------------------------------------
check('Tuck Trail shape: the check PDF is on the EARLIER message (the follow-up has none) and is read; interest computed but not posted explains a payment above the balance', async () => {
  const db = seed();
  const L = require('../lib/lookups');
  const keep = { split: CR.splitUpload, rc: L.resolveCommunity };
  CR.splitUpload = async (f) => [{ originalname: 'p1.pdf', buffer: f.buffer, mimetype: 'application/pdf' }];
  L.resolveCommunity = async () => ({ community: { id: CID, name: 'Example Ranch' } });
  const fetched = [];
  try {
    const followUp = mail({ id: 'msg-3', subject: 'RE: 4402 Heron Bend Ln', body_full: 'It is for Example Ranch.', has_attachments: false });
    const earlier = mail({ id: 'msg-1', has_attachments: true, graph_id: 'g-first' });
    const ctx = { supabase: db, principal: P.staffPrincipal({ user_id: 'u-1', verified: true }), asker: { email: 'cm@bedrocktx.com' }, sourceEmail: followUp, threadSources: [earlier],
      deps: { attachments: async (m) => { fetched.push(m.id); return [{ filename: 'check.pdf', buffer: Buffer.from('%PDF-1.4 personal check') }]; },
        extractCheck: extractOf({ check_number: '2210', micr_check_number: '2210', check_date: '2026-11-20', amount_numeric: 490, amount_written_value: 490, payer_name: 'Pat Example', property_address_written: '4402 Heron Bend Lane', micr_routing: '111000025', micr_account: '000222333444', signed: true }) } };
    const r = await WT.runWorkTool('read_attached_check', ctx, { community: 'Example Ranch' });
    assert.strictEqual(r.ok, true, JSON.stringify(r)); assert.deepStrictEqual(fetched, ['msg-1']); assert.strictEqual(r.from_earlier_message, true);
    assert.strictEqual(r.match.status, 'matched'); assert.strictEqual(r.match.property_id, LOT_A);
  } finally { CR.splitUpload = keep.split; L.resolveCommunity = keep.rc; }
  // $490.00 against a $475.00 balance: three months of interest computed but not yet posted ($15.00).
  const AP = require('../lib/lookups/account_position'); const LG = require('../lib/ar/current_owner_ledger'); const MI = require('../lib/ar/monthly_interest');
  const k = { a: LG.currentOwnerActivity, b: LG.currentOwnerBalance, c: MI.loadInputs, d: MI.computeInterest };
  LG.currentOwnerActivity = async () => [{ transaction_date: '2026-07-31', description: 'Balance brought forward', txn_type: 'charge', amount_cents: 47500 }];
  LG.currentOwnerBalance = async () => ({ balance_cents: 47500, most_recent_txn_date: '2026-07-31' });
  MI.loadInputs = async () => ({});
  MI.computeInterest = ({ runDate }) => ({ items: [{ property_id: LOT_A, interest_cents: 500, eligible_principal_cents: 47500, description: `Interest ${runDate}`, skip: false }] });
  const adb = memDb({ properties: [{ id: LOT_A, street_address: '4402 Heron Bend Lane', community_id: CID }], communities: [{ id: CID, name: 'Example Ranch', gl_cutover_date: '2026-07-31' }], community_accounting_automation: [{ community_id: CID, process: 'interest', enabled: true, settings: { rate_bps: 1000, grace_days: 30 } }], accounting_runs: [], homeowner_check_receipts: [], objectives: [] });
  try {
    const pos = await AP.accountPosition(P.staffPrincipal({ user_id: 'u', verified: true }), { property_id: LOT_A }, { supabase: adb, today: '2026-11-28' });
    assert.strictEqual(pos.ok, true, JSON.stringify(pos));
    assert.strictEqual(Math.round((pos.balance + pos.interest.computed_not_posted_total) * 100) / 100, 490, 'the overage is the unposted interest');
  } finally { LG.currentOwnerActivity = k.a; LG.currentOwnerBalance = k.b; MI.loadInputs = k.c; MI.computeInterest = k.d; }
});

// ---- 12. the account number read as the check number (Ed 2026-11-28) --------------------------------
// A Western Union money order whose reader stored the handwritten account (one digit misread) as the check
// number and returned no date and no address; the MICR carries the serial plus its check digit.
const ACCT_AS_NUMBER = { is_check: true, instrument_type: 'money_order', issuer: 'Western Union', check_number: '20450128', micr_check_number: '195550001117',
  amount_numeric: 38, amount_written_value: 38, payee_name: 'Example Ranch Homeowners Assn', memo: null, property_address_written: null, written_account_number: null, check_date: null, printed_codes: null };

check('account read as the check number: matched with the email, the instrument number becomes the MICR serial, no mismatch hold, no date ask', async () => {
  const db = seed();
  const out = await intake(db, ACCT_AS_NUMBER, { tag: 'acct-as-number' });
  const rc = out.receipt;
  assert.strictEqual(rc.status, 'matched', rc.exception_reason); assert.strictEqual(rc.property_id, LOT_A);
  assert.strictEqual(rc.check_number, '19555000111', 'the MICR serial without its check digit');
  assert.strictEqual(rc.extracted.check_number_was_account, '20450128');
  assert.ok(rc.match_evidence.some((e) => e.signal === 'check_number_is_account'));
  assert.strictEqual(rc.check_date, rc.received_date); assert.strictEqual(rc.extracted.check_date_source, 'received_date');
  // With the printed D-code the date is the code's.
  const withCode = await intake(seed(), { ...ACCT_AS_NUMBER, printed_codes: 'A 333333 D 090626' }, { tag: 'acct-as-number-code' });
  assert.strictEqual(withCode.receipt.check_date, '2026-09-06');
  // Already held (an older intake, no request context): Kat resolves it through confirmMatch, never asks.
  const held = await intake(seed(), ACCT_AS_NUMBER, { tag: 'acct-held', ctx: null });
  assert.strictEqual(held.receipt.status, 'exception');
  const db2 = seed({ homeowner_check_receipts: [held.receipt] });
  const rec = await CR.reconcileReceipt(db2, held.receipt.id, { context, actor: 'test' });
  assert.strictEqual(rec.status, 'matched', rec.reason); assert.strictEqual(rec.receipt.check_number, '19555000111');
  // The engine's "confirm the account" item is never asked of a person.
  const g = WR.guardMissing([{ item: 'Confirmation that account 20450118 / 4402 Heron Bend Ln is the correct account', why: 'the money order came back as an exception' }], { text: 'x' });
  assert.strictEqual(g.kept.length, 0, JSON.stringify(g)); assert.ok(/already identified from the evidence/.test(g.dropped[0].reason));
});

// ---- 13. the memo names the lot with a slightly wrong street name ------------------------------------
check('memo address: same street number + first street word, unique in the association, with the payer as the owner of record = strong; not unique = held', async () => {
  const check1 = { check_number: '3001', micr_check_number: '3001', check_date: '2026-11-20', amount_numeric: 475, amount_written_value: 475, payer_name: 'Pat Example & Sam Example', memo: 'Annual Assessment 4402 Heron River',
    micr_routing: '111000025', micr_account: '000555666777', signed: true };
  const out = await intake(seed(), check1, { tag: 'memo-partial', ctx: null });
  assert.strictEqual(out.receipt.status, 'matched', out.receipt.exception_reason); assert.strictEqual(out.receipt.property_id, LOT_A); assert.strictEqual(out.receipt.match_confidence, 'high');
  assert.ok(out.receipt.match_evidence.some((e) => e.signal === 'property_address_partial' && e.strength === 'strong'));
  // Without the owner's name it is not enough alone.
  const anon = await intake(seed(), { ...check1, payer_name: 'Someone Else' }, { tag: 'memo-partial-anon', ctx: null });
  assert.strictEqual(anon.receipt.status, 'exception');
  // Two lots share "4402 Heron ...": the memo does not identify one lot.
  const db = seed();
  db.tables.properties.push({ id: 'ffffffff-ffff-4fff-8fff-ffffffffffff', community_id: CID, street_address: '4402 Heron Glen Lane', vantaca_account_id: '20450999' });
  const two = await intake(db, check1, { tag: 'memo-partial-two', ctx: null });
  assert.ok(!two.receipt.match_evidence || !two.receipt.match_evidence.some((e) => e.signal === 'property_address_partial'));
});

// ---- 14. Kat owns every Check Receipts exception; Amanda oversees ------------------------------------
check('receipt exceptions: the sweep resolves what the evidence settles, keeps the rest as Kat\'s objectives by cause, flags Amanda after 1 business day, never Ed', async () => {
  const RX = require('../lib/team/receipt_exceptions');
  const base = { community_id: CID, amount_cents: 9500, received_date: '2026-11-20', match_candidates: [], duplicate_findings: [] };
  const resolvable = { ...base, id: '10000000-0000-4000-8000-000000000001', status: 'exception', check_number: '19000000001', check_date: '2026-10-13', memo: MISREAD.memo, written_account_number: MISREAD.written_account_number, created_at: '2026-11-20T15:00:00Z',
    exception_reason: 'No matching homeowner account found. Choose the account.', extracted: { ...MISREAD, issues: [], request_context: context } };
  const conflict = { ...base, id: '10000000-0000-4000-8000-000000000002', status: 'exception', check_number: '19000000002', check_date: '2026-10-13', created_at: '2026-11-20T15:00:00Z',
    exception_reason: 'No matching homeowner account found.', extracted: { ...MISREAD, memo: null, property_address_written: null, written_account_number: '20450119', issues: [], request_context: context } };
  const document = { ...base, id: '10000000-0000-4000-8000-000000000003', status: 'exception', check_number: '19000000003', check_date: '2026-10-13', created_at: '2026-11-02T15:00:00Z',
    exception_reason: 'The numeric and written amounts disagree; confirm the amount (the written amount governs).', extracted: { ...MISREAD, issues: ['amounts_disagree'], request_context: context } };
  const stuck = { ...base, id: '10000000-0000-4000-8000-000000000004', status: 'scanned', check_number: '19000000004', check_date: '2026-10-13', created_at: '2026-11-03T15:00:00Z', exception_reason: null, extracted: { ...MISREAD, request_context: context } };
  const db = seed({ homeowner_check_receipts: [resolvable, conflict, document, stuck], objectives: [], objective_events: [] });
  await RX.openException(db, { receipt: resolvable, cause: 'no_match', detail: resolvable.exception_reason });
  const out = await RX.sweep(db, { now: new Date('2026-11-24T15:00:00Z') });
  assert.deepStrictEqual({ checked: out.checked, resolved: out.resolved, open: out.open, conflicts: out.conflicts }, { checked: 4, resolved: 2, open: 2, conflicts: 1 }, JSON.stringify(out));
  const rc = (id) => db.tables.homeowner_check_receipts.find((x) => x.id === id);
  assert.strictEqual(rc(resolvable.id).status, 'matched'); assert.strictEqual(rc(stuck.id).status, 'matched'); assert.strictEqual(rc(document.id).status, 'exception', 'a document hold is never cleared');
  const objs = db.tables.objectives.filter((o) => /^receipt_exception:/.test(o.subject_key));
  const of = (id) => objs.find((o) => o.subject_key === `receipt_exception:${id}`);
  assert.strictEqual(of(resolvable.id).status, 'resolved', 'resolved from the evidence, objective closed');
  assert.strictEqual(of(conflict.id).subject_refs.cause, 'conflict'); assert.strictEqual(of(document.id).subject_refs.cause, 'document');
  for (const o of objs) { assert.strictEqual(o.owner_persona, 'kat'); assert.strictEqual(o.accountable_persona, 'amanda'); assert.strictEqual(o.subject_refs.kind, 'receipt_exception'); }
  assert.ok(of(document.id).subject_refs.amanda_flagged_at, 'unresolved past 1 business day: flagged to Amanda');
  assert.ok(db.tables.objective_events.some((e) => e.actor === 'amanda' && e.kind === 'escalated' && /Ed is not involved/.test(e.summary)));
  const again = await RX.sweep(db, { now: new Date('2026-11-24T16:00:00Z') });
  assert.strictEqual(again.flagged, 0, 'flagged once');
  const st = await RX.exceptionStatus(db, { now: new Date('2026-11-24T15:00:00Z').getTime() });
  assert.strictEqual(st.ok, true); assert.deepStrictEqual(st.open.map((r) => r.cause).sort(), ['conflict', 'document']);
  assert.ok(st.open[0].age_business_days >= st.open[1].age_business_days, 'oldest first');
  const brief = RX.exceptionBriefing(st);
  assert.ok(/CHECK RECEIPT EXCEPTIONS \(Kat owns them/.test(brief) && /FLAGGED to you/.test(brief) && /Ed is not involved/.test(brief));
  assert.strictEqual(RX.causeOf({ status: 'exception', exception_reason: 'Ambiguous: 2 accounts fit' }), 'ambiguous');
});

check('receipt exceptions: a Check Receipts tool failure in a request becomes Kat\'s own objective (tool_failure), never a question to staff', async () => {
  const db = seed({ email_messages: [], objectives: [], objective_events: [] });
  const engine = async () => ({ ok: true, kind: 'work_request', answer: 'I am processing the money order.', evidence: [], resolved: false, needs: [], handoffs: [], proposed_actions: [], tool_calls: 1,
    work: { status: 'blocked', blocker: { what: 'registering the check', why: 'tool failed', needs: 'the tool fixed' }, done: [] }, work_steps: [{ tool: 'prepare_check_receipt', ok: false, failure: 'tool', error: 'Check Receipts intake failed: timeout' }],
    tool_failures: [{ tool: 'prepare_check_receipt', ok: false, failure: 'tool', error: 'Check Receipts intake failed: timeout' }], work_records: {}, corpus: '' });
  const d = await IA.answerInbound({ supabase: db, persona: 'kat', email: mail(), deps: baseDeps({ answer: engine }) });
  const o = db.tables.objectives.find((x) => /^receipt_exception:/.test(x.subject_key || ''));
  assert.ok(o, 'tracked'); assert.strictEqual(o.owner_persona, 'kat'); assert.strictEqual(o.subject_refs.cause, 'tool_failure'); assert.ok(/nothing is asked of staff/.test(o.next_action));
  assert.deepStrictEqual(d.needs_from_them, [], 'no question for the staff member');
  // The sweep lives in the existing business-day oversight job; no new timer; Amanda's views read it.
  const rd = (p) => require('fs').readFileSync(require('path').join(__dirname, '..', p), 'utf8');
  const sched = rd('lib/scheduler.js'); const job = sched.slice(sched.indexOf("name: 'builder_arc_deadlines'"), sched.indexOf("name: 'builder_assessment_accrual'"));
  assert.ok(/receipt_exceptions'\)\.sweep\(supabase\)/.test(job));
  assert.ok(!/setInterval|setTimeout\(/.test(rd('lib/team/receipt_exceptions.js')));
  assert.ok(/receipt_exceptions'\)\.exceptionStatus/.test(rd('lib/amanda/context.js')) && /exceptionBriefing/.test(rd('lib/amanda/conversation.js')));
  assert.ok(!/notifyEd|sendSms|graphSend/.test(rd('lib/team/receipt_exceptions.js')), 'Ed is never notified from here');
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); console.log(`  ok  ${name}`); }
    catch (e) { failed++; console.log(`  FAIL ${name}: ${e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e.message}`); }
  }
  console.log(failed ? `\n${failed} failed` : `\nall ${queue.length} passed`);
  process.exit(failed ? 1 : 0);
})();
