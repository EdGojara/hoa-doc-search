// ============================================================================
// tests/test_payment_controls.js  (Ed 2026-12-01, migration 622)
// ----------------------------------------------------------------------------
// Every AP payment path names who recorded it, the actual payment date, the bank
// account and its evidence; authorizing a purchase, initiating a payment and
// recording a payment that already happened stay three separate activities.
// Paths: check run, debit card, ACH, automatic draft (scheduled vs recorded),
// manual mark-paid, the /payments API and Emma's automatic-draft recording.
// Synthetic fixtures; in-memory database fakes only (no network, no database).
// ============================================================================
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const Module = require('module');

const tests = []; const check = (n, fn) => tests.push([n, fn]);
const src = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

// ---------------------------------------------------------------- in-memory database
let db;
let idSeq = 0;
const newId = () => `00000000-0000-4000-8000-${String(++idSeq).padStart(12, '0')}`;
function memDb() {
  const writes = [];
  const api = {
    writes,
    from(t) {
      const f = []; let lim = 1e9; let op = 'select'; let payload = null;
      const rows = () => (db.tables[t] || []).filter((r) => f.every((p) => p(r)));
      const run = () => {
        if (op === 'insert') {
          const list = (Array.isArray(payload) ? payload : [payload]).map((r) => ({ id: newId(), ...r }));
          if (t === 'ap_payments' && db.columns622 === false && list.some((r) => 'actor_kind' in r)) return { data: null, error: { code: 'PGRST204', message: "Could not find the 'actor_kind' column" } };
          db.tables[t] = db.tables[t] || []; db.tables[t].push(...list); writes.push({ t, op, rows: list });
          return { data: Array.isArray(payload) ? list : list[0], error: null };
        }
        if (op === 'update') {
          const hit = rows(); for (const r of hit) Object.assign(r, payload); writes.push({ t, op, rows: hit, payload });
          return { data: hit, error: null };
        }
        if (t === 'ap_payments' && db.columns622 === false && f.selectCols && /actor_kind/.test(f.selectCols)) return { data: null, error: { code: '42703', message: 'column ap_payments.actor_kind does not exist' } };
        return { data: rows().slice(0, lim), error: null };
      };
      const q = {
        select(c) { f.selectCols = c; return q; }, insert(p) { op = 'insert'; payload = p; return q; }, update(p) { op = 'update'; payload = p; return q; },
        eq(c, v) { f.push((r) => r[c] === v); return q; }, neq(c, v) { f.push((r) => r[c] !== v); return q; },
        in(c, vs) { f.push((r) => vs.includes(r[c])); return q; }, like(c, pat) { const re = new RegExp('^' + pat.replace(/%/g, '.*') + '$'); f.push((r) => re.test(String(r[c] || ''))); return q; },
        gte(c, v) { f.push((r) => String(r[c]) >= v); return q; }, lte(c, v) { f.push((r) => String(r[c]) <= v); return q; },
        is() { return q; }, not() { return q; }, or() { return q; }, ilike() { return q; }, order() { return q; }, range() { return q; }, limit(n) { lim = n; return q; },
        maybeSingle() { const r = run(); return Promise.resolve({ data: Array.isArray(r.data) ? (r.data[0] || null) : r.data, error: r.error }); },
        single() { const r = run(); return Promise.resolve({ data: Array.isArray(r.data) ? (r.data[0] || null) : r.data, error: r.error }); },
        then(res, rej) { return Promise.resolve(run()).then(res, rej); },
      };
      return q;
    },
    rpc: async (fn, args) => { writes.push({ t: 'rpc', fn, args }); if (fn === 'reserve_next_check_number') return { data: 1000 + (++db.checkSeq), error: null }; return { data: null, error: { code: 'PGRST202', message: 'not in fake' } }; },
  };
  return api;
}

const C1 = '00000000-0000-4000-8000-0000000000c1';
const STAFF_ID = '11111111-1111-4111-8111-111111111111';
const STAFF = { kind: 'staff', id: STAFF_ID, name: 'Example Staff' };
const OP = '00000000-0000-4000-8000-0000000000b1';
const CARD = '00000000-0000-4000-8000-0000000000b2';
const BANK_LINE = '00000000-0000-4000-8000-0000000000e1';
const TODAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date());
const DAY_AGO = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date(Date.now() - 86400e3));
const FUTURE = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date(Date.now() + 9 * 86400e3));
const INV_DATE = DAY_AGO.slice(0, 8) + '01';   // same month as the payment: never an early prepayment

function seed({ columns622 = true } = {}) {
  idSeq = 100; const bill = (id, over = {}) => ({ id, community_id: C1, vendor_id: 'v1', vendor_invoice_number: `INV-${id}`, invoice_date: INV_DATE, total_cents: 5000, amount_paid_cents: 0,
    status: 'approved', approved_at: '2026-11-01T00:00:00Z', approved_by_user_id: STAFF_ID, posting_journal_entry_id: 'je-acc', is_ach_autopay: false, autodraft_scheduled_date: null,
    vendors: { id: 'v1', name: 'Example Lawn Co', payee_name: 'Example Lawn Co', remit_address_line1: '1 Main St', remit_city: 'Houston', remit_state: 'TX', remit_zip: '77001' }, ...over });
  db = { columns622, checkSeq: 0, tables: {
    communities: [{ id: C1, name: 'Example HOA', management_status: 'active', books_of_record: 'trusted', financials_active: true }],
    chart_of_accounts: [{ id: 'acct-1000', community_id: C1, account_number: '1000' }, { id: 'acct-1010', community_id: C1, account_number: '1010' }, { id: 'acct-2000', community_id: C1, account_number: '2000' }],
    bank_accounts: [{ id: OP, community_id: C1, gl_account_number: '1000', account_nickname: 'Operating (...1111)', is_active: true, is_check_disbursement: true },
      { id: CARD, community_id: C1, gl_account_number: '1010', account_nickname: 'Example Debit Card Account (...2222)', is_active: true }],
    ap_invoices: [bill('released'), bill('released2', { vendor_id: 'v2', vendors: { id: 'v2', name: 'Example Pool Co', remit_address_line1: '2 Main St', remit_city: 'Houston', remit_state: 'TX', remit_zip: '77001' } }),
      bill('unapproved', { status: 'awaiting_approval', approved_at: null, approved_by_user_id: null }),
      bill('flipped', { status: 'approved', approved_at: null, approved_by_user_id: null }),
      bill('draft', { is_ach_autopay: true, status: 'awaiting_approval', approved_at: null, approved_by_user_id: null, autodraft_scheduled_date: null })],
    ap_invoice_approvals: [{ invoice_id: 'released', action: 'released_for_payment' }, { invoice_id: 'released2', action: 'released_for_payment' }], ap_payments: [], ap_payment_applications: [], journal_entries: [], onboarding_execution_writes: [], check_register: [],
  } };
  return memDb();
}

// ---------------------------------------------------------------- stubs
const posted = [];
const postingStub = {
  postJournalEntry: async (je) => { const entry = { id: `je-${posted.length + 1}`, reference: `JE-${posted.length + 1}` }; posted.push(je); return { entry }; },
  voidJournalEntry: async () => ({}), controlAccounts: async () => null,
};
const taxStub = { evaluateRecordedPayment: async () => ({ decision: 'not_reportable' }), auditNote: () => null, checkRunW9Status: async () => ({ needs_w9: [] }), projectBills: async () => new Map(), FLAG: new Set() };
let authUser = null;
const realLoad = Module._load;
let client;
Module._load = function (request, parent) {
  if (request === '@supabase/supabase-js') return { createClient: () => new Proxy({}, { get: (_, k) => client[k] }) };
  if (/(^|\/)posting$/.test(request) && parent && /accounting/.test(parent.filename)) return postingStub;
  if (/tax\/payment_gate$/.test(request)) return taxStub;
  if (/team\/work_requests$/.test(request)) return { onPaymentRecorded: async () => null };
  if (request === './_require_admin' && parent && /[\\/]api[\\/](ap|checks)\.js$/.test(parent.filename)) {
    return { getAuthedUser: async () => authUser, requireAdmin: async () => authUser, requireStaff: async () => authUser, requireOwner: async () => null };
  }
  if (request === '@anthropic-ai/sdk') { const B = function () { this.messages = { create: async () => { throw new Error('network blocked in test'); } }; }; B.default = B; return B; }
  return realLoad.apply(this, arguments);
};
client = seed();
const PC = require('../lib/ap/payment_controls');
const AE = require('../lib/accounting/ap_engine');
const CR = require('../lib/accounting/check_run');
const AD = require('../lib/authorization/ap_autodrafts');
const pays = () => db.tables.ap_payments;
const reset = (o) => { client = seed(o); posted.length = 0; PC._resetProbe(); };

// ---------------------------------------------------------------- pure rules
check('actor required: no actor, a forged staff id, or an unregistered AI or automation is refused', () => {
  const base = { activity: 'recorded', payment_date: DAY_AGO, bank_account_id: OP, evidence: { confirmation_ref: 'X' }, invoices: [] };
  assert.throws(() => PC.checkPayment({ ...base, actor: null }), /payment_actor_required/);
  assert.throws(() => PC.checkPayment({ ...base, actor: { kind: 'staff', id: 'someone@example.com' } }), /payment_actor_required/);
  assert.throws(() => PC.checkPayment({ ...base, actor: { kind: 'ai_teammate', id: 'ai-team:nobody' } }), /not_registered/);
  assert.throws(() => PC.checkPayment({ ...base, actor: { kind: 'automation', id: 'cron' } }), /not_registered/);
  assert.strictEqual(PC.checkPayment({ ...base, actor: { kind: 'ai_teammate', id: 'ai-team:emma' } }).actor.id, 'ai-team:emma');
  assert.strictEqual(PC.staffActor({ user: { id: STAFF_ID }, role: 'assistant' }), null, 'the read-only tier cannot record payments');
  assert.strictEqual(PC.staffActor({ user: { id: STAFF_ID }, role: 'staff', full_name: 'Example Staff' }).id, STAFF_ID);
});
check('future payment date refused; payment date required', () => {
  const base = { activity: 'recorded', actor: STAFF, bank_account_id: OP, evidence: { confirmation_ref: 'X' }, invoices: [] };
  assert.throws(() => PC.checkPayment({ ...base, payment_date: FUTURE }), /future_payment_date/);
  assert.throws(() => PC.checkPayment({ ...base, payment_date: '' }), /payment_date_required/);
  assert.ok(PC.checkPayment({ ...base, payment_date: TODAY }));
});
check('bank account required (no silent default); recorded payment needs evidence', () => {
  const base = { activity: 'recorded', actor: STAFF, payment_date: DAY_AGO, invoices: [] };
  assert.throws(() => PC.checkPayment({ ...base, bank_account_id: null, evidence: { confirmation_ref: 'X' } }), /bank_account_required/);
  assert.throws(() => PC.checkPayment({ ...base, bank_account_id: OP, evidence: {} }), /payment_evidence_required/);
  for (const ev of [{ bank_transaction_id: BANK_LINE }, { receipt_document_id: BANK_LINE }, { confirmation_ref: 'TRACE 1' }, { check_number: '1001' }]) assert.ok(PC.checkPayment({ ...base, bank_account_id: OP, evidence: ev }), JSON.stringify(ev));
});
check('three activities: initiating needs a released bill; recording an unapproved bill is allowed and flagged', () => {
  const unapproved = { id: 'u', status: 'awaiting_approval' }; const released = { id: 'r', status: 'approved', approved_at: '2026-11-01' };
  const flipped = { id: 'f', status: 'approved', approved_at: null };   // the void defect: status says approved, nobody approved it
  const base = { actor: STAFF, payment_date: DAY_AGO, bank_account_id: OP, evidence: { check_number: '1' } };
  assert.throws(() => PC.checkPayment({ ...base, activity: 'initiated', invoices: [unapproved] }), /bill_not_released/);
  assert.throws(() => PC.checkPayment({ ...base, activity: 'initiated', invoices: [flipped] }), /bill_not_released/, 'a status alone is not an approval');
  assert.ok(PC.checkPayment({ ...base, activity: 'initiated', invoices: [flipped], approvals: [{ invoice_id: 'f', action: 'released_for_payment' }] }), 'a release record is an approval');
  // Ed 2026-12-03: approved and released are separate states. approved_at alone (a manager's approval, Emma approving a
  // bill whose draft already cleared) never releases funds; only a release record does.
  assert.throws(() => PC.checkPayment({ ...base, activity: 'initiated', invoices: [released] }), /bill_not_released/, 'approved_at alone is not a release');
  assert.deepStrictEqual(PC.checkPayment({ ...base, activity: 'initiated', invoices: [released], approvals: [{ invoice_id: 'r', action: 'released_for_payment' }] }).unapproved, []);
  assert.ok(!PC.billReleased(released, [{ invoice_id: 'r', action: 'approved' }]), 'a manager approval record is not a release');
  assert.deepStrictEqual(PC.checkPayment({ ...base, activity: 'recorded', invoices: [unapproved, released] }).unapproved, ['u']);
  assert.throws(() => PC.checkPayment({ ...base, activity: undefined, invoices: [] }), /payment_activity_required/);
  // conversion opening AP is released by its clearance (migration 504), not the two-key approval
  assert.ok(PC.checkPayment({ ...base, activity: 'initiated', invoices: [flipped], approvals: [{ invoice_id: 'f', action: 'opening_ap_cleared' }] }));
});
check('release records: an opening-AP clearance (latest decision) counts as the release; a revoked one does not', async () => {
  const rows = { ap_invoice_approvals: [{ invoice_id: 'a', action: 'released_for_payment' }],
    opening_ap_payment_clearances: [{ invoice_id: 'o1', decision: 'cleared_for_payment', created_at: '2026-10-01' }, { invoice_id: 'o2', decision: 'cleared_for_payment', created_at: '2026-10-01' }, { invoice_id: 'o2', decision: 'revoked', created_at: '2026-10-05' }] };
  const sb = { from: (t) => { const f = []; const q = { select: () => q, eq: (c, v) => { f.push((r) => r[c] === v); return q; }, in: (c, vs) => { f.push((r) => vs.includes(r[c])); return q; },
    then: (res) => Promise.resolve({ data: (rows[t] || []).filter((r) => f.every((p) => p(r))), error: null }).then(res) }; return q; } };
  const rel = await PC.releaseRecords(sb, ['a', 'o1', 'o2', 'x']);
  assert.ok(PC.billApproved({ id: 'a' }, rel) && PC.billApproved({ id: 'o1' }, rel));
  assert.ok(!PC.billApproved({ id: 'o2' }, rel), 'a revoked clearance is not a release'); assert.ok(!PC.billApproved({ id: 'x' }, rel));
});

// ---------------------------------------------------------------- engine paths
check('check run: initiated by the signed-in staff member, check number as evidence, released bills only', async () => {
  reset();
  const r = await CR.createCheckRun({ community_id: C1, bank_account_id: OP, payment_date: DAY_AGO, invoice_ids: ['released', 'released2'], memo: 'Nov', actor: STAFF });
  assert.strictEqual(r.check_count, 2);
  for (const p of pays()) {
    assert.strictEqual(p.actor_kind, 'staff'); assert.strictEqual(p.actor_id, STAFF_ID); assert.strictEqual(p.payment_activity, 'initiated');
    assert.strictEqual(p.recorded_via, 'check_run'); assert.ok(p.check_number); assert.strictEqual(p.bank_account_id, OP); assert.strictEqual(p.created_by_user_id, STAFF_ID);
    assert.strictEqual(p.recorded_on_unapproved_bill, false);
  }
});
check('check run: an unreleased bill (or one the void defect flipped to approved) refuses the WHOLE run before any check number', async () => {
  for (const id of ['flipped']) {
    reset();
    await assert.rejects(CR.createCheckRun({ community_id: C1, bank_account_id: OP, payment_date: DAY_AGO, invoice_ids: ['released', id], actor: STAFF }), /bill_not_released/);
    assert.ok(!client.writes.some((w) => w.fn === 'reserve_next_check_number'), 'no check number reserved'); assert.strictEqual(pays().length, 0); assert.strictEqual(posted.length, 0);
  }
  reset();
  await assert.rejects(CR.createCheckRun({ community_id: C1, bank_account_id: OP, payment_date: DAY_AGO, invoice_ids: ['released'] }), /payment_actor_required/, 'no actor, no run');
  await assert.rejects(CR.createCheckRun({ community_id: C1, bank_account_id: OP, payment_date: FUTURE, invoice_ids: ['released'], actor: STAFF }), /future_payment_date/);
  assert.strictEqual(posted.length, 0);
});
check('debit card: recorded on the debit-card account with its receipt, never Operating Cash', async () => {
  reset();
  const out = await AE.recordPayment({ community_id: C1, vendor_id: 'v1', amount_cents: 5000, payment_date: DAY_AGO, payment_method: 'credit_card', bank_account_id: CARD,
    applications: [{ invoice_id: 'released', applied_cents: 5000 }], actor: STAFF, activity: 'recorded', evidence: { confirmation_ref: 'CARD RECEIPT 77' }, recorded_via: 'mark_paid' });
  assert.strictEqual(out.payment.bank_account_id, CARD);
  const cashLine = posted[0].lines.find((l) => l.credit_cents > 0);
  assert.strictEqual(cashLine.account_id, 'acct-1010', 'the card account GL, not 1000');
  assert.strictEqual(out.payment.confirmation_ref, 'CARD RECEIPT 77');
});
check('ACH recorded with its bank line; no bank account refused before anything posts', async () => {
  reset();
  const out = await AE.recordPayment({ community_id: C1, vendor_id: 'v1', amount_cents: 5000, payment_date: DAY_AGO, payment_method: 'ach', bank_account_id: OP,
    applications: [{ invoice_id: 'released', applied_cents: 5000 }], actor: STAFF, activity: 'recorded', evidence: { bank_transaction_id: BANK_LINE } });
  assert.strictEqual(out.payment.bank_transaction_id, BANK_LINE); assert.ok(out.payment.recorded_at === undefined || out.payment.recorded_at === null, 'recorded_at is the database clock, never sent');
  reset();
  await assert.rejects(AE.recordPayment({ community_id: C1, vendor_id: 'v1', amount_cents: 5000, payment_date: DAY_AGO, payment_method: 'ach', bank_account_id: null,
    applications: [{ invoice_id: 'released', applied_cents: 5000 }], actor: STAFF, activity: 'recorded', evidence: { bank_transaction_id: BANK_LINE } }), /bank_account_required/);
  assert.strictEqual(posted.length, 0, 'nothing posted'); assert.strictEqual(pays().length, 0);
});
check('recording on an unapproved bill: allowed, flagged, approval fields untouched', async () => {
  reset();
  const before = JSON.stringify(db.tables.ap_invoices.find((i) => i.id === 'unapproved'));
  const out = await AE.recordPayment({ community_id: C1, vendor_id: 'v1', amount_cents: 5000, payment_date: DAY_AGO, payment_method: 'ach', bank_account_id: OP,
    applications: [{ invoice_id: 'unapproved', applied_cents: 5000 }], actor: STAFF, activity: 'recorded', evidence: { confirmation_ref: 'TRACE 9' } });
  assert.strictEqual(out.payment.recorded_on_unapproved_bill, true);
  assert.deepStrictEqual(out.escalation, { needs_approval_after_payment: ['unapproved'] });
  const inv = db.tables.ap_invoices.find((i) => i.id === 'unapproved');
  assert.strictEqual(inv.approved_at, null); assert.strictEqual(inv.approved_by_user_id, null);
  assert.strictEqual(db.tables.ap_invoice_approvals.filter((a) => a.invoice_id === 'unapproved').length, 0, 'no approval row written');
  assert.ok(/BILL NOT APPROVED/.test(out.payment.notes));
  const after = JSON.parse(before); const now = db.tables.ap_invoices.find((i) => i.id === 'unapproved');
  for (const k of ['approved_at', 'approved_by_user_id']) assert.strictEqual(now[k], after[k]);
});
check('an approver can approve after payment; it is recorded as approved AFTER payment and the paid status stays', async () => {
  reset();
  const inv = db.tables.ap_invoices.find((i) => i.id === 'unapproved'); Object.assign(inv, { status: 'paid', amount_paid_cents: 5000 });
  const r = await AE.approveInvoice({ invoice_id: 'unapproved', user_id: STAFF_ID, user_name: 'Example Approver', action: 'released_for_payment' });
  assert.strictEqual(r.approved_after_payment, true); assert.strictEqual(inv.status, 'paid'); assert.ok(inv.approved_at);
  assert.ok(/Approved AFTER payment/.test((db.tables.ap_invoice_approvals.find((a) => a.invoice_id === 'unapproved') || {}).notes));
});
check('manual /payments API without an actor or activity is refused before anything posts', async () => {
  reset();
  await assert.rejects(AE.recordPayment({ community_id: C1, vendor_id: 'v1', amount_cents: 5000, payment_date: DAY_AGO, payment_method: 'ach', bank_account_id: OP, applications: [{ invoice_id: 'released', applied_cents: 5000 }] }), /payment_actor_required|payment_activity_required/);
  assert.strictEqual(posted.length, 0);
});
check('before migration 622: the payment still records (no control columns sent) and the actor is in its note', async () => {
  reset({ columns622: false });
  const out = await AE.recordPayment({ community_id: C1, vendor_id: 'v1', amount_cents: 5000, payment_date: DAY_AGO, payment_method: 'ach', bank_account_id: OP,
    applications: [{ invoice_id: 'released', applied_cents: 5000 }], actor: STAFF, activity: 'recorded', evidence: { confirmation_ref: 'T1' } });
  assert.ok(!('actor_kind' in out.payment)); assert.ok(/Recorded by Example Staff \(staff /.test(out.payment.notes));
});
check('the AI path: Emma records a cleared draft as ai-team:emma with the bank line as evidence', async () => {
  const calls = [];
  const sb = { rpc: async (fn) => ({ data: fn === 'ap_autodraft_sha256' ? 'fp1' : null, error: null }),
    from: (t) => { const one = { ap_invoices: { id: 'draft', community_id: C1, vendor_id: 'v1', total_cents: 5000, amount_paid_cents: 0, status: 'approved', posting_journal_entry_id: 'je', vendor_invoice_number: 'D1', invoice_date: INV_DATE, vendors: { name: 'Example Utility' } },
      bank_statement_transactions: { id: BANK_LINE, posting_date: DAY_AGO, amount_cents: -5000, description: 'ACH DEBIT EXAMPLE UTILITY', bank_statement_import_id: 'imp' }, bank_statement_imports: { bank_account_id: OP },
      communities: { id: C1, name: 'Example HOA', management_status: 'active', books_of_record: 'trusted', financials_active: true } }[t];
      const q = { select: () => q, eq: () => q, in: () => q, neq: () => q, not: () => q, is: () => q, gte: () => q, lte: () => q, order: () => q, limit: () => q, ilike: () => q, or: () => q,
        single: async () => ({ data: one, error: null }), maybeSingle: async () => ({ data: one, error: null }), then: (r) => Promise.resolve({ data: one && t === 'bank_statement_imports' ? [one] : [], error: null }).then(r) }; return q; } };
  const out = await AD.executeStanding({ supabase: sb, recordPayment: async (o) => { calls.push(o); return { payment: { id: 'p', posting_journal_entry_id: 'je' } }; } },
    { items: [{ invoice_id: 'draft', bank_transaction_id: BANK_LINE, fingerprint: 'fp1', amount_cents: 5000, posting_date: DAY_AGO }], actor: 'Emma under standing authority 12345678-1234-1234-1234-123456789012' });
  if (!calls.length) { assert.fail('recordPayment not reached: ' + JSON.stringify(out.results)); }
  assert.deepStrictEqual(calls[0].actor.kind, 'ai_teammate'); assert.strictEqual(calls[0].actor.id, 'ai-team:emma');
  assert.strictEqual(calls[0].activity, 'recorded'); assert.strictEqual(calls[0].evidence.bank_transaction_id, BANK_LINE); assert.strictEqual(calls[0].recorded_via, 'autodraft_standing_authority');
  assert.strictEqual(calls[0].bank_account_id, OP);
});

// ---------------------------------------------------------------- routes (session actor, scheduled drafts)
let base; let server;
async function post(p, body, headers = {}) {
  const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body || {}) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
check('routes: every payment route refuses an unsigned caller (no body-named actor)', async () => {
  reset(); authUser = null;
  for (const [p, b] of [['/api/ap/invoices/released/mark-paid', { payment_date: DAY_AGO, bank_account_id: OP, confirmation_ref: 'X', actor: 'someone' }], ['/api/ap/payments', { actor: STAFF }],
    ['/api/ap/invoices/draft/payment-method', { autopay: true }], ['/api/ap/invoices/draft/schedule-autodraft', { draft_date: FUTURE }], ['/api/ap/payments/attach-existing', { actor: 'x' }],
    ['/api/ap/payments/p1/void', { reason: 'a reason here', actor: 'x' }], ['/api/ap/vendor-credits/vc1/apply', { actor: 'x' }], ['/api/checks/run', { community_id: C1, user: STAFF_ID }]]) {
    const r = await post(p, b); assert.strictEqual(r.status, 403, `${p} -> ${r.status}`);
  }
  authUser = { user: { id: STAFF_ID }, role: 'assistant', email: 'assistant@example.com' };
  assert.strictEqual((await post('/api/ap/invoices/released/mark-paid', { payment_date: DAY_AGO })).status, 403, 'read-only tier refused');
  assert.strictEqual(pays().length, 0); assert.strictEqual(posted.length, 0);
});
check('routes: manual mark-paid records the signed-in staff member, ignores a body actor, requires date and evidence', async () => {
  reset(); authUser = { user: { id: STAFF_ID }, role: 'staff', full_name: 'Example Staff', email: 'staff@example.com' };
  assert.strictEqual((await post('/api/ap/invoices/released/mark-paid', { bank_account_id: OP, confirmation_ref: 'X' })).body.error, 'payment_date_required');
  assert.ok(/payment_evidence_required/.test((await post('/api/ap/invoices/released/mark-paid', { payment_date: DAY_AGO, bank_account_id: OP })).body.error));
  const r = await post('/api/ap/invoices/released/mark-paid', { payment_date: DAY_AGO, bank_account_id: OP, confirmation_ref: 'TRACE 5', actor: { kind: 'staff', id: '22222222-2222-4222-8222-222222222222' }, posted_by_user_id: '22222222-2222-4222-8222-222222222222' });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.strictEqual(pays()[0].actor_id, STAFF_ID); assert.strictEqual(pays()[0].created_by_user_id, STAFF_ID); assert.strictEqual(pays()[0].payment_activity, 'recorded');
});
check('routes: a future-dated autodraft is refused as a payment and scheduled instead, with no cash or AP effect', async () => {
  reset(); authUser = { user: { id: STAFF_ID }, role: 'staff', full_name: 'Example Staff', email: 'staff@example.com' };
  const r = await post('/api/ap/invoices/draft/mark-paid', { payment_date: FUTURE, bank_account_id: OP, confirmation_ref: 'X' });
  assert.strictEqual(r.status, 409); assert.strictEqual(r.body.error, 'future_payment_date'); assert.strictEqual(r.body.schedule_instead, true);
  const s = await post('/api/ap/invoices/draft/schedule-autodraft', { draft_date: FUTURE });
  assert.strictEqual(s.status, 200, JSON.stringify(s.body)); assert.strictEqual(s.body.posts_nothing, true);
  const bill = db.tables.ap_invoices.find((i) => i.id === 'draft');
  assert.strictEqual(bill.autodraft_scheduled_date, FUTURE); assert.ok(/Example Staff/.test(bill.autodraft_scheduled_by));
  assert.strictEqual(bill.amount_paid_cents, 0); assert.strictEqual(bill.status, 'awaiting_approval', 'scheduling neither pays nor approves');
  assert.strictEqual(posted.length, 0, 'no journal entry: no cash, no AP'); assert.strictEqual(pays().length, 0, 'no payment row');
  assert.strictEqual((await post('/api/ap/invoices/released/schedule-autodraft', { draft_date: FUTURE })).body.error, 'not_autopay');
  // when the draft clears, it is recorded with its bank line and the schedule clears
  const p = await post('/api/ap/invoices/draft/mark-paid', { payment_date: DAY_AGO, bank_account_id: OP, bank_transaction_id: BANK_LINE });
  assert.strictEqual(p.status, 200, JSON.stringify(p.body)); assert.strictEqual(pays()[0].bank_transaction_id, BANK_LINE); assert.strictEqual(pays()[0].recorded_on_unapproved_bill, true);
  assert.strictEqual(bill.autodraft_scheduled_date, null);
});
check('routes: /payments takes the actor from the session and needs an activity', async () => {
  reset(); authUser = { user: { id: STAFF_ID }, role: 'admin', full_name: 'Example Admin', email: 'admin@example.com' };
  const body = { community_id: C1, vendor_id: 'v1', amount_cents: 5000, payment_date: DAY_AGO, payment_method: 'ach', bank_account_id: OP, applications: [{ invoice_id: 'released', applied_cents: 5000 }], evidence: { confirmation_ref: 'W1' } };
  assert.ok(/payment_activity_required/.test((await post('/api/ap/payments', body)).body.error));
  const r = await post('/api/ap/payments', { ...body, activity: 'recorded', actor: { kind: 'ai_teammate', id: 'ai-team:emma' } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body)); assert.strictEqual(pays()[0].actor_id, STAFF_ID, 'the body actor is ignored');
});

// ---------------------------------------------------------------- close control + void + migration
check('close control AP-06 (report only): no actor, no evidence, recorded early, unapproved bill; pre-control counted, never attributed', () => {
  const { _test } = require('../lib/close/controls');
  const f = PC.paymentFindings({
    payments: [
      { id: 'p1', status: 'completed', payment_method: 'ach', payment_date: '2026-12-10', created_at: '2026-11-20T10:00:00Z', recorded_at: '2026-11-20T10:00:00Z', actor_kind: 'unrecorded_pre_control', payment_activity: 'pre_control', amount_cents: 100 },
      { id: 'p2', status: 'completed', payment_method: 'ach', payment_date: '2026-11-05', recorded_at: '2026-11-06T10:00:00Z', actor_kind: 'unattributed', payment_activity: 'unattributed', amount_cents: 200 },
      { id: 'p3', status: 'completed', payment_method: 'ach', payment_date: '2026-11-05', recorded_at: '2026-11-06T10:00:00Z', actor_kind: 'staff', actor_id: STAFF_ID, payment_activity: 'recorded', confirmation_ref: 'X', amount_cents: 300 },
      { id: 'p4', status: 'voided', payment_method: 'ach', payment_date: '2026-11-05', actor_kind: null, amount_cents: 400 },
    ],
    apps: [{ payment_id: 'p3', invoice_id: 'b-unapproved' }, { payment_id: 'p1', invoice_id: 'b-ok' }],
    invoices: [{ id: 'b-unapproved', approved_at: null }, { id: 'b-ok', approved_at: '2026-11-01' }], approvals: [] });
  assert.deepStrictEqual(f.no_actor.map((p) => p.id), ['p2']); assert.deepStrictEqual(f.no_evidence.map((p) => p.id), ['p2']);
  assert.deepStrictEqual(f.recorded_before_payment_date.map((p) => p.id), ['p1']); assert.deepStrictEqual(f.unapproved_bill.map((p) => p.id), ['p3']);
  assert.strictEqual(f.pre_control.length, 1); assert.strictEqual(f.checked, 3, 'a voided payment is not reviewed');
  const L = { bills: { label: 'Bills', href: '/x' } };
  const r = _test.apControls({ open_rows: [], gl_ap_cents: 0, ap_account_number: '2000', payment_controls: f }, L).find((c) => c.code === 'AP-06');
  assert.strictEqual(r.status, 'WARNING', 'report only: never a block'); assert.strictEqual(r.count, 3);
  assert.ok(/before payment controls existed/.test(r.explanation) && /not attributed/.test(r.explanation));
  const clean = _test.apControls({ open_rows: [], gl_ap_cents: 0, payment_controls: PC.paymentFindings({}) }, L).find((c) => c.code === 'AP-06');
  assert.strictEqual(clean.status, 'PASS');
  assert.ok(!_test.apControls({ open_rows: [], gl_ap_cents: 0 }, L).some((c) => c.code === 'AP-06'), 'absent facts: no AP-06');
});
check('a payment void never approves a bill: the engine reopens to the real approval state (migration 622)', () => {
  const sql = src('migrations/622_ap_payment_controls.sql');
  const fn = sql.slice(sql.indexOf('CREATE OR REPLACE FUNCTION gl_ap_reconcile_invoice'), sql.indexOf('REVOKE ALL ON FUNCTION gl_ap_reconcile_invoice'));
  assert.ok(/was_approved := i\.approved_at IS NOT NULL OR i\.approved_by_user_id IS NOT NULL\s+OR EXISTS \(SELECT 1 FROM ap_invoice_approvals x WHERE x\.invoice_id = i\.id AND x\.action = 'released_for_payment'\)/.test(fn));
  assert.ok(/st := CASE WHEN was_approved THEN 'approved' WHEN je_source = 'opening_entry' THEN 'conversion_review' ELSE 'awaiting_approval' END;/.test(fn));
  assert.ok(!/ELSIF i\.status IN \('paid', 'partially_paid'\) THEN st := 'approved';/.test(fn), 'the unconditional reopen-as-approved is gone');
  assert.ok(!/approved_at\s*=/.test(fn), 'the void never writes approval fields');
  // the repair: refusals and posts nothing
  const rep = sql.slice(sql.indexOf('CREATE OR REPLACE FUNCTION gl_ap_restore_unapproved_status'));
  for (const s of ['not_approved', 'approval_recorded', 'no_voided_payment', 'posts_nothing', 'p_dry_run boolean DEFAULT true']) assert.ok(rep.includes(s), s);
  assert.ok(!/INSERT INTO journal_entr|gl_post_entry/.test(rep), 'the repair posts nothing');
});
check('migration 622: historical payments are marked pre-control, never attributed; pre-622 writers are stamped, not refused', () => {
  const sql = src('migrations/622_ap_payment_controls.sql');
  assert.ok(/UPDATE ap_payments SET actor_kind = 'unrecorded_pre_control', actor_name = 'unrecorded \(pre-control\)', payment_activity = 'pre_control', recorded_at = created_at\s+WHERE actor_kind IS NULL;/.test(sql));
  assert.ok(/DISABLE TRIGGER trg_ap_payments_updated_at[\s\S]*ENABLE TRIGGER trg_ap_payments_updated_at/.test(sql));
  assert.ok(/NEW\.recorded_at := now\(\);/.test(sql), 'recorded_at is the database clock');
  assert.ok(/NEW\.actor_kind := 'unattributed'/.test(sql));
  const checks = JSON.parse(src('migrations/checks/622_ap_payment_controls.json'));
  assert.ok(checks.verify.some((v) => /actor_kind <> 'unrecorded_pre_control' OR actor_id IS NOT NULL/.test(v.sql)), 'verify: nobody attributed');
});
check('UI: Approve, Pay (check run) and Record payment already made are separate; history shows the actor; escalation shown', () => {
  const h = src('public/index.html');
  assert.ok(/🧾 Record payment already made/.test(h) && /📅 Schedule draft/.test(h) && !/⚡ Record autodraft/.test(h));
  assert.ok(/Payment History/.test(h) && /apPaymentHistoryHtml/.test(h) && /payload\.payment_escalation/.test(h));
  assert.ok(/ap-paid-bank-\$\{inv\.id\}/.test(h) && /ap-paid-conf-\$\{inv\.id\}/.test(h));
  assert.ok(/\(window\._authFetch \|\| fetch\)\('\/api\/ap\/invoices\/' \+ encodeURIComponent\(id\) \+ '\/mark-paid'/.test(h), 'mark-paid sends the sign-in');
  assert.ok(/fetch\('\/api\/checks\/run',\{method:'POST',headers:Object\.assign\(\{'Content-Type':'application\/json'\}, await chkAuthHeader\(\)\)/.test(src('public/accounting.html')), 'check run sends the sign-in');
});

(async () => {
  const express = require('express');
  const app = express();
  app.use('/api/ap', require('../api/ap').router);
  app.use('/api/checks', require('../api/checks').router || require('../api/checks'));
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const realErr = console.error; const realWarn = console.warn; console.error = () => {}; console.warn = () => {};
  let passed = 0; let failed = 0;
  for (const [n, fn] of tests) {
    try { await fn(); passed++; console.log('  ok  ', n); } catch (e) { failed++; realErr('  FAIL', n, '\n       ', e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n        ') : e); }
  }
  console.error = realErr; console.warn = realWarn;
  server.close(); Module._load = realLoad;
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
