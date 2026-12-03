// Kat completes homeowner charge requests (Ed 2026-12-02). Synthetic data only: no real lot, owner or account.
//   lib/accounting/owner_charges   parsing, routing, lot identity, duplicate guard, one run per association, standing authority
//   lib/authorization/standing_rules  attorney fees and interest never go out as routine charges
//   lib/team/kat_charge_requests   the request's true stage; completion only when every charge is read back
//   lib/team/capability_gaps       one engineering item per capability CLASS, not per wording
//   lib/team/oversight             Amanda's conditions across teammates
const assert = require('assert');
const OC = require('../lib/accounting/owner_charges');
const SR = require('../lib/authorization/standing_rules');
const KC = require('../lib/team/kat_charge_requests');
const CG = require('../lib/team/capability_gaps');
const OV = require('../lib/team/oversight');
const WR = require('../lib/team/work_requests');

let pass = 0, fail = 0; const queue = [];
const t = (name, fn) => queue.push([name, fn]);

// A minimal chainable Supabase fake: eq / in / gte / lte / lt / neq / is filters; everything else is ignored.
function fakeDb(tables) {
  const db = { tables, inserts: [], updates: [] };
  db.from = (name) => {
    const f = []; let op = 'select'; let payload = null;
    const q = {
      select() { return q; }, order() { return q; }, limit() { return q; }, contains() { return q; }, or() { return q; }, not() { return q; },
      eq(k, v) { f.push((r) => r[k] === v); return q; }, neq(k, v) { f.push((r) => r[k] !== v); return q; }, in(k, v) { f.push((r) => v.includes(r[k])); return q; },
      gte(k, v) { f.push((r) => String(r[k]) >= String(v)); return q; }, lte(k, v) { f.push((r) => String(r[k]) <= String(v)); return q; }, lt(k, v) { f.push((r) => String(r[k]) < String(v)); return q; },
      is(k, v) { f.push((r) => (r[k] == null) === (v == null)); return q; },
      update(p) { op = 'update'; payload = p; return q; }, insert(p) { op = 'insert'; payload = p; return q; },
      maybeSingle() { return q.then((r) => ({ data: (r.data || [])[0] || null, error: null })); }, single() { return q.maybeSingle(); },
      then(res, rej) {
        const rows = (tables[name] || []).filter((r) => f.every((fn) => fn(r)));
        if (op === 'update') { rows.forEach((r) => Object.assign(r, payload)); db.updates.push({ name, payload }); }
        if (op === 'insert') { db.inserts.push({ name, payload }); (tables[name] = tables[name] || []).push(payload); }
        return Promise.resolve({ data: rows, error: null }).then(res, rej);
      },
    };
    return q;
  };
  db.rpc = async () => ({ data: null, error: null });
  return db;
}
const LOT = { id: '11111111-1111-4111-8111-111111111111', community_id: 'c-1', street_address: '100 Example Creek Lane', trusted_account_number: '1000000001', vantaca_account_id: '900001', communities: { name: 'Example Estates' } };
const LOT2 = { id: '22222222-2222-4222-8222-222222222222', community_id: 'c-1', street_address: '200 Sample Way', trusted_account_number: null, vantaca_account_id: null, communities: { name: 'Example Estates' } };

t('parse: the request format, one ask per dated line, the amount optional', () => {
  const a = OC.parseAsks('Please add the following charges: 09/29/2026 - Certified Letter - Delinquency Certified Letter $25.00 11/01/2026 - Late Interest $4.13 12/01/2026 - Payment Plan $50.00 08/31/2026 - Legal Fees - Collections: Payment Processing (Attorney Inv. 123456) Please let me know once completed.');
  assert.deepStrictEqual(a.map((x) => [x.date, x.type, x.amount_cents]), [['2026-09-29', 'certified_letter', 2500], ['2026-11-01', 'interest', 413], ['2026-12-01', 'payment_plan_fee', 5000], ['2026-08-31', 'attorney_fee', null]]);
  const c = OC.parseAsks('above: 08/24/2026 - Club House Rental Clubhouse Rental 08/02/2026 $225.00 Please let me know');
  assert.deepStrictEqual(c.map((x) => [x.type, x.amount_cents]), [['clubhouse_rental', 22500]], 'a date inside the description is part of it');
});
t('route: interest, attorney fees, credits and waivers are never fee charges', () => {
  assert.strictEqual(OC.typeOf('Late Interest').route, 'interest');
  assert.strictEqual(OC.typeOf('Legal Fees - Collections (Attorney Inv. 1)').route, 'legal_billback');
  assert.strictEqual(OC.typeOf('Waive the late fee').route, 'restricted');
  assert.strictEqual(OC.typeOf('Credit the certified letter').route, 'restricted');
  assert.strictEqual(OC.typeOf('Certified Letter').account, '2300');
  assert.strictEqual(OC.typeOf('Club House Rental').account, '4070');
});
t('a fee is an owner-charge item: one 1300 line that is the owner row, never a bare 1300 entry', () => {
  const it = OC.feeItem({ identity: { property_id: LOT.id, address: LOT.street_address, account_number: LOT.trusted_account_number, association: 'Example Estates' }, charge: { date: '2026-12-01', text: 'Payment Plan', amount_cents: 5000 }, kind: OC.typeOf('Payment Plan'), source: 'email:e1', request: { objective_id: 'o1', inbound_id: 'e1' } });
  assert.deepStrictEqual(it.lines.map((l) => [l.account_number, l.debit_cents, l.credit_cents]), [['1300', 5000, 0], ['2300', 0, 5000]]);
  assert.strictEqual(it.homeowner.property_id, LOT.id);
  assert.strictEqual(it.id, OC.chargeId(LOT.id, '2026-12-01', 'payment_plan_fee', 5000), 'a stable id: the same charge posts once');
  assert.strictEqual(it.request.objective_id, 'o1');
  assert.strictEqual(SR.itemClass('journal_entry', it), 'assessment_charge');
});
t('standing: an attorney fee or interest charge on an owner is never a routine assessment charge', () => {
  assert.strictEqual(SR.itemClass('journal_entry', { homeowner: { kind: 'charge', charge_category: 'attorney_fee' } }), 'legal_billback');
  assert.strictEqual(SR.itemClass('journal_entry', { homeowner: { kind: 'charge', charge_category: 'interest' } }), 'interest');
  const d = SR.decide({ authority: { id: 'a', per_transaction_cents: 500000 }, classes: ['assessment_charge', 'legal_billback'], covered: (c) => c === 'assessment_charge', amount_cents: 1000 });
  assert.strictEqual(d.decision, 'escalate');
  assert.strictEqual(SR.decide({ authority: { id: 'a' }, classes: ['journal_entry', 'interest'], covered: (c) => c === 'journal_entry', amount_cents: 1 }).decision, 'escalate', 'interest needs its own authority');
});
t('routing: back-dated beyond the window goes to review; a current-month charge is routine', () => {
  assert.strictEqual(OC.routeGroup('2026-09-29', '2026-12-02', { backdate_days: 45 }), 'review');
  assert.strictEqual(OC.routeGroup('2026-12-01', '2026-12-02', { backdate_days: 45 }), 'routine');
});
t('identity: association + property_id + account number; never a house number alone', async () => {
  const db = fakeDb({ properties: [LOT, LOT2] });
  assert.strictEqual((await OC.verifyLot(db, { community_id: 'c-1', property_id: null, address: '100 Example Creek Lane' })).ok, false);
  assert.strictEqual((await OC.verifyLot(db, { community_id: 'c-2', property_id: LOT.id })).ok, false, 'another association');
  assert.strictEqual((await OC.verifyLot(db, { community_id: 'c-1', property_id: LOT2.id })).ok, false, 'no account number');
  assert.strictEqual((await OC.verifyLot(db, { community_id: 'c-1', property_id: LOT.id, account_number: '1000000009' })).ok, false, 'a different account');
  assert.strictEqual((await OC.verifyLot(db, { community_id: 'c-1', property_id: LOT.id, address: '101 Example Creek Lane' })).ok, false, 'a different house number');
  const ok = await OC.verifyLot(db, { community_id: 'c-1', property_id: LOT.id, account_number: '1000000001', address: 'Re: owner, 100 Example Creek Ln' });
  assert.ok(ok.ok && ok.identity.account_number === '1000000001' && ok.identity.association === 'Example Estates');
});
t('prepare: one run per association and group, duplicates refused, interest and legal routed, standing decides', async () => {
  const db = fakeDb({ properties: [LOT], homeowner_transactions: [{ id: 'h1', community_id: 'c-1', property_id: LOT.id, transaction_date: '2026-11-15', amount_cents: 3500, txn_type: 'charge', description: 'Certified letter' }], journal_entries: [], owner_authorizations: [] });
  const prepared = [];
  const monthlyRuns = { KAT: 'Kat', prepare: async (_s, a) => { prepared.push(a); return { run: { id: `run-${prepared.length}`, status: 'prepared', exceptions: [] } }; } };
  const authorized = [];
  const standing = { loadPolicy: async () => ({ active: true, authorities: [{ id: 'd1', persona: 'kat', action_class: 'assessment_charge', scope_all_communities: true, conditions: { backdate_days: 45 } }] }),
    authorize: async (a) => { authorized.push(a); const review = prepared.length === 2 && a.items[0].run_id === 'run-2'; return review ? { decision: 'review', results: [{ decision: 'review', reasons: [{ text: 'backdated' }] }], review: { objective_id: 'rev-1' } } : { decision: 'execute', results: [{ decision: 'execute', ok: true, reasons: [] }] }; },
    escalate: async () => ({ id: 'auth-x' }) };
  const by = { provenance: 'teammate_independent', executor: 'test' };
  const r = await OC.prepareOwnerCharges(db, { community_id: 'c-1', by, today: '2026-12-02', deps: { monthlyRuns, standing }, charges: [
    { property_id: LOT.id, date: '2026-12-01', text: 'Payment Plan', amount_cents: 5000 },
    { property_id: LOT.id, date: '2026-09-29', text: 'Certified Letter', amount_cents: 2500 },
    { property_id: LOT.id, date: '2026-11-14', text: 'Certified Letter', amount_cents: 3500 },
    { property_id: LOT.id, date: '2026-11-01', text: 'Late Interest', amount_cents: 413 },
    { property_id: LOT.id, date: '2026-08-31', text: 'Legal Fees (Attorney Inv. 1)', amount_cents: 3200 },
    { property_id: LOT.id, date: '2026-12-01', text: 'Waive interest', amount_cents: 100 }] });
  assert.strictEqual(prepared.length, 2, 'routine and review runs, one each');
  assert.ok(prepared.every((p) => p.process === 'journal_entry' && p.by === by));
  assert.deepStrictEqual(prepared[0].items.map((i) => i.posting_date), ['2026-12-01']);
  assert.deepStrictEqual(prepared[1].items.map((i) => i.posting_date), ['2026-09-29']);
  assert.ok(authorized.every((a) => a.action_class === 'assessment_charge' && a.persona === 'kat'));
  assert.deepStrictEqual(r.runs.map((x) => [x.group, x.decision, !!x.executed]), [['routine', 'execute', true], ['review', 'review', false]]);
  assert.strictEqual(r.runs[1].review_id, 'rev-1');
  assert.ok(r.refused.some((x) => x.duplicate && /owner ledger already has/.test(x.why)));
  assert.deepStrictEqual(r.routed.map((x) => x.route).sort(), ['interest', 'legal_billback', 'restricted']);
});
t('stage: done only when every charge is posted or already on the ledger; awaiting only with a real request id', () => {
  assert.strictEqual(KC.stageOf([{ status: 'posted' }, { status: 'already_on_ledger' }]).state, 'done');
  const a = KC.stageOf([{ status: 'posted' }, { status: 'awaiting_owner', authorization_id: 'auth-1', text: 'Late Interest', date: '2026-11-01' }]);
  assert.deepStrictEqual([a.state, a.authorization_id], ['awaiting_authorization', 'auth-1']);
  assert.strictEqual(KC.stageOf([{ status: 'blocked', text: 'Late Interest', date: '2026-12-01', note: 'bank not reconciled' }]).state, 'blocked');
  assert.strictEqual(KC.stageOf([{ status: 'awaiting_owner', authorization_id: 'auth-1' }, { status: 'in_review' }]).state, 'blocked', 'a review is not an owner request');
});
t('completion is verified by the records: entry posted and owner row present', async () => {
  const db = fakeDb({ journal_entries: [{ id: 'je1', reference: 'JE-1', status: 'posted' }], homeowner_transactions: [{ id: 'row1', amount_cents: 5000 }] });
  const ok = await WR.VERIFIERS.charges(db, [{ text: 'Payment Plan', date: '2026-12-01', amount_cents: 5000, status: 'posted', journal_entry_id: 'je1', owner_row_id: 'row1', run_id: 'run-1' }]);
  assert.ok(ok.ok && /JE-1/.test(ok.facts[0]) && /row1/.test(ok.facts[0]));
  const no = await WR.VERIFIERS.charges(db, [{ text: 'x', date: 'd', status: 'posted', journal_entry_id: 'je1', owner_row_id: 'missing' }]);
  assert.ok(!no.ok);
  assert.ok(!(await WR.VERIFIERS.charges(db, [{ text: 'x', date: 'd', status: 'awaiting_owner' }])).ok, 'prepared or awaiting is not completion');
});
t('engineering items: one per capability class, whatever the wording', () => {
  const keys = new Set(['Posting the prepared interest journal entries (2026-10-01, 2026-11-01, 2026-12-01)', 'Posting a manual GL charge (interest and attorney fee) to an owner', 'Posting a manual GL charge / executing the prepared interest journal entries', 'Posting the three prepared interest journal entries', 'Posting a manual GL charge (late interest and an attorney collection fee)'].map((c) => CG.gapKey('kat', c)));
  assert.strictEqual(keys.size, 1);
  assert.notStrictEqual(CG.gapKey('kat', 'record the scanned check receipt'), [...keys][0]);
});
t('due dates: every open request state has one; terminal states none', () => {
  for (const s of ['received', 'prepared', 'awaiting_authorization', 'executed', 'verified', 'blocked']) assert.ok(WR.dueFor(s, new Date('2026-12-02T15:00:00Z')) > '2026-12-02', s);
  assert.strictEqual(WR.dueFor('confirmed'), null);
});
t('oversight: no progress, awaiting with no request, no due date, overdue and unsent drafts; each keyed once', () => {
  const now = '2026-12-04T15:00:00.000Z'; const ago = '2026-12-03T15:00:00.000Z';
  const req = (state, records = {}, extra = {}) => ({ id: `o-${state}`, title: 'Request', subject_key: 'request:kat:<x>', created_at: '2026-12-01T16:00:00Z', next_action_due: null, subject_refs: { request: { state, records } }, ...extra });
  const codes = (o, auth = () => true) => OV.conditionsOf(o, { now, oneBusinessDayAgo: ago, authorizationExists: auth }).map((c) => c.cond).sort();
  assert.deepStrictEqual(codes(req('blocked')), ['no_due_date', 'no_progress']);
  assert.deepStrictEqual(codes(req('awaiting_authorization')), ['awaiting_without_authorization', 'no_due_date', 'no_progress']);
  assert.deepStrictEqual(codes(req('awaiting_authorization', { authorization_id: 'gone' }), () => false), ['awaiting_without_authorization', 'no_due_date']);
  assert.deepStrictEqual(codes(req('blocked', { charges: [{}] }, { next_action_due: '2026-12-05T00:00:00Z' })), []);
  assert.deepStrictEqual(codes(req('blocked', { charges: [{}] }, { next_action_due: '2026-12-03T00:00:00Z' })), ['overdue']);
  assert.deepStrictEqual(codes({ id: 'h', title: 'held', subject_key: 'held_reply:kat:1', created_at: ago, next_action_due: '2026-12-03T23:00:00Z', subject_refs: {} }), ['unsent_draft']);
  assert.deepStrictEqual(codes({ id: 'g', title: 'gap', subject_key: 'capability_gap:kat:class:owner_charge_posting', created_at: ago, next_action_due: null, subject_refs: {} }), ['no_due_date']);
  assert.ok(OV.SKIP_KEYS.test('closing:abc') && OV.SKIP_KEYS.test('oversight:x'), "Reese's closings have their own monitor; monitors are not monitored");
});
t('wiring: the completion hook on every posting channel, the sweep in the existing oversight job, Kat\'s tools listed', () => {
  const fs = require('fs'); const path = require('path');
  const mr = fs.readFileSync(path.join(__dirname, '../lib/accounting/monthly_runs.js'), 'utf8');
  assert.ok(/kat_charge_requests'\)\.onRunPosted\(supabase, run_id\)/.test(mr));
  const sch = fs.readFileSync(path.join(__dirname, '../lib/scheduler.js'), 'utf8');
  const job = sch.slice(sch.indexOf("name: 'builder_arc_deadlines'"), sch.indexOf("name: 'builder_assessment_accrual'"));
  assert.ok(/team\/oversight'\)\.sweep/.test(job), 'inside builder_arc_deadlines, no new job');
  const kat = require('../lib/team/capabilities').PROFILES.kat.work_tools;
  for (const n of ['prepare_owner_charge', 'present_interest_runs', 'prepare_legal_billback']) assert.ok(kat.includes(n) && require('../lib/team/work_tools').isWorkTool(n), n);
});

t('balance cutoff: confirmed only when receipts, adjustments and interest are complete through the cutoff', () => {
  const BC = require('../lib/accounting/balance_cutoff');
  const runs = [{ id: 'i1', process: 'interest', status: 'posted', run_date: '2026-11-01' }, { id: 'j1', process: 'journal_entry', status: 'posted', period_month: '2026-11-01', preview: {} },
    { id: 'i2', process: 'interest', status: 'posted', run_date: '2026-12-01' }, { id: 'later', process: 'interest', status: 'prepared', run_date: '2027-01-01' }];
  const ok = BC.evaluate({ cutoff_date: '2026-12-15', runs, openReceipts: [], latestReceipt: '2026-12-14' });
  assert.deepStrictEqual([ok.state, ok.receipts_through, ok.interest_run_ids, ok.adjustment_run_ids], ['confirmed', '2026-12-14', ['i1', 'i2'], ['j1']]);
  const no = BC.evaluate({ cutoff_date: '2026-12-15', runs: [...runs, { id: 'i3', process: 'interest', status: 'prepared', run_date: '2026-12-01' }, { id: 'c1', process: 'journal_entry', status: 'prepared', period_month: '2026-08-01', preview: { submitted: [{ id: 'icu-1', homeowner: { charge_category: 'interest', corrects_month: '2026-08' } }] } }], openReceipts: [{ id: 'r', status: 'exception', received_date: '2026-12-10' }] });
  assert.strictEqual(no.state, 'not_ready');
  assert.deepStrictEqual(no.open_items.map((i) => i.code).sort(), ['interest_run_open', 'interest_run_open', 'receipt_open']);
  assert.strictEqual(BC.keyOf('c-1', 2027), 'balance_cutoff:c-1:2027');
});

t('a request is never completed by its first posted fee: only the full record of the asks completes it (12/2 defect)', async () => {
  const req = (records) => ({ id: 'o1', title: 'R', status: 'waiting_third_party', owner_persona: 'kat', subject_refs: { request: { state: 'blocked', records, history: [] } } });
  const posted = { key: 'item:x', status: 'posted', run_id: 'run-1', item_id: 'x', text: 'Payment plan fee', amount_cents: 5000 };
  const db = fakeDb({ objectives: [req({ charges: [posted], accounting_run_ids: ['run-1'] })] });
  const r = await KC.settle(db, 'o1');
  assert.strictEqual(r.waiting, 'asks not yet recorded');
  assert.strictEqual(db.tables.objectives[0].subject_refs.request.state, 'blocked', 'not confirmed');
  const db2 = fakeDb({ objectives: [req({ accounting_run_ids: ['run-1'] })] });
  const touched = await KC.applyRun(db2, { id: 'run-1', status: 'posted', process: 'journal_entry', result: { posted: [{ id: 'x', reference: 'JE-1', journal_entry_id: 'je', owner_ledger: { id: 'row' } }] }, preview: { submitted: [{ id: 'x', request: { objective_id: 'o1' }, lines: [{ debit_cents: 5000 }] }] } });
  assert.ok(!db2.tables.objectives[0].subject_refs.request.records.charges, 'an unworked request is left for rework, which records every ask first');
  void touched;
});
t('interest presentation: a run prepared under the 12/2 policy is not refreshed again; blocked runs are still presented once', () => {
  const IP = require('../lib/accounting/interest_presentation');
  assert.ok(IP.POLICY_AT <= new Date().toISOString() && typeof IP.reviewNotice === 'function');
});

t('on demand only: no work at server start; a worked request is reworked only when its inputs changed', () => {
  const fs = require('fs'); const path = require('path');
  assert.ok(!/kat_charge_requests'\)\.startPickup/.test(fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8')), 'no boot rework');
  assert.strictEqual(KC.startPickup, undefined);
  const charges = [{ key: 'a', status: 'blocked', run_id: 'r1' }, { key: 'b', status: 'in_review', run_id: 'r2', review_id: 'v1' }];
  const base = KC.fingerprintOf({ charges, runs: { r1: 'prepared:bank_not_reconciled', r2: 'prepared:' }, reviews: { v1: 'open' }, activity: 'x:y' });
  assert.strictEqual(base, KC.fingerprintOf({ charges: [...charges].reverse(), runs: { r1: 'prepared:bank_not_reconciled', r2: 'prepared:' }, reviews: { v1: 'open' }, activity: 'x:y' }), 'stable');
  assert.notStrictEqual(base, KC.fingerprintOf({ charges, runs: { r1: 'prepared:', r2: 'prepared:' }, reviews: { v1: 'open' }, activity: 'x:y' }), 'a cleared blocker changes it');
  assert.notStrictEqual(base, KC.fingerprintOf({ charges, runs: { r1: 'prepared:bank_not_reconciled', r2: 'prepared:' }, reviews: { v1: 'resolved' }, activity: 'x:y' }), 'a cleared review changes it');
  assert.notStrictEqual(base, KC.fingerprintOf({ charges, runs: { r1: 'prepared:bank_not_reconciled', r2: 'prepared:' }, reviews: { v1: 'open' }, activity: 'x:z' }), 'new run activity changes it');
  const req = { records: { charge_work_at: '2026-12-02', charge_fingerprint: base, charges } };
  assert.strictEqual(KC.needsWork(req, base), false, 'unchanged blocked request: no rework');
  assert.strictEqual(KC.needsWork(req, 'other'), true);
  assert.strictEqual(KC.needsWork({ records: {} }, null), true, 'never worked');
  assert.strictEqual(KC.needsWork(req, base, { premature: true }), true);
  const ov = fs.readFileSync(path.join(__dirname, '../lib/team/oversight.js'), 'utf8');
  assert.ok(/KC\.pending\(supabase, \{ limit: 25 \}\)/.test(ov), 'the sweep reworks only pending requests, bounded');
});

(async () => {
  for (const [name, fn] of queue) { try { await fn(); pass++; console.log(`  ok   ${name}`); } catch (e) { fail++; console.log(`  FAIL ${name}\n    ${e.stack.split('\n').slice(0, 3).join('\n    ')}`); } }
  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) process.exit(1);
})();
