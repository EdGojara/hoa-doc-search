#!/usr/bin/env node
// Statement batches (Ed 2026-12-04, migration 653): a final run is a numbered batch; a lot issued in one live batch is
// never selected again; the first batch is zero balance with nothing pending; the cutoff gate is scoped to the batch's
// lots; printing and mailing are recorded separately. Synthetic only: no production data.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
process.env.OWNER_EMAIL = 'owner@example.test';
const UG = require('../lib/ar/unidentified_receipts_gate');
const BS = require('../lib/statements/batch_selection');
const SR = require('../lib/statements/statement_runs');
// The live cutoff re-check reads the bank and receipts; tests give its answer directly (one test sets items).
let LIVE = [];
SR.hooks.liveCutoff = async () => ({ state: LIVE.length ? 'not_ready' : 'confirmed', open_items: LIVE });

let pass = 0, fail = 0;
const tests = [];
const check = (name, fn) => tests.push([name, fn]);
const src = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

// A small in-memory Supabase: select/filters/order/range/limit/single, insert and update with filters.
function fakeDb(tables) {
  const T = (n) => (tables[n] = tables[n] || []);
  return {
    tables,
    from(name) {
      const f = []; let op = 'select'; let payload = null; let lim = null; let rng = null; let single = false;
      const q = {
        select() { return q; }, order() { return q; },
        eq(k, v) { f.push((r) => String(r[k]) === String(v)); return q; },
        neq(k, v) { f.push((r) => String(r[k]) !== String(v)); return q; },
        in(k, vs) { f.push((r) => vs.map(String).includes(String(r[k]))); return q; },
        is(k, v) { f.push((r) => (r[k] == null) === (v == null)); return q; },
        not(k, o, v) { f.push((r) => (r[k] == null) !== (v == null)); return q; },
        lte(k, v) { f.push((r) => String(r[k]) <= String(v)); return q; },
        gt(k, v) { f.push((r) => String(r[k]) > String(v)); return q; },
        limit(n) { lim = n; return q; }, range(a, b) { rng = [a, b]; return q; },
        single() { single = true; return q; }, maybeSingle() { single = true; return q; },
        insert(rows) { op = 'insert'; payload = Array.isArray(rows) ? rows : [rows]; return q; },
        update(p) { op = 'update'; payload = p; return q; },
        then(res, rej) { return Promise.resolve(run()).then(res, rej); },
      };
      function run() {
        if (op === 'insert') { const rows = payload.map((r) => ({ id: r.id || `${name}-${T(name).length + 1}`, created_at: new Date().toISOString(), ...r })); T(name).push(...rows); return { data: single ? rows[0] : rows, error: null }; }
        let rows = T(name).filter((r) => f.every((p) => p(r)));
        if (op === 'update') { rows.forEach((r) => Object.assign(r, payload)); return { data: rows, error: null }; }
        if (rng) rows = rows.slice(rng[0], rng[1] + 1);
        if (lim != null) rows = rows.slice(0, lim);
        return { data: single ? rows[0] || null : rows, error: null };
      }
      return q;
    },
  };
}
const C = 'c0000000-0000-4000-8000-00000000000c';
const owner = (pid, extra = {}) => ({ community_id: C, property_id: pid, owner_name: `Owner ${pid}`, owner_mailing_street: '1 Test Way', owner_mailing_city: 'Testville', owner_mailing_zip: '77000', trusted_account_number: `T${pid}`, vantaca_account_id: null, is_primary: true, street_address: `${pid} Test Way`, ...extra });
const issued = (pid, run_id, batch_number = 1, active = true) => ({ community_id: C, fiscal_year: 2027, property_id: pid, run_id, batch_number, status: 'issued', active });

check('zero-balance rule: a lot qualifies only with nothing outstanding and a complete owner and address', () => {
  const ok = { owner: owner('p1'), balance_at_cutoff_cents: 0, balance_now_cents: 0 };
  assert.deepStrictEqual(BS.zeroBalanceReasons(ok), []);
  assert.deepStrictEqual(BS.zeroBalanceReasons({ ...ok, balance_at_cutoff_cents: 61500 }), ['nonzero_balance']);
  assert.deepStrictEqual(BS.zeroBalanceReasons({ ...ok, balance_at_cutoff_cents: -61500 }), ['nonzero_balance']);
  assert.deepStrictEqual(BS.zeroBalanceReasons({ ...ok, balance_now_cents: -61500 }), ['activity_after_cutoff']);
  assert.deepStrictEqual(BS.zeroBalanceReasons({ ...ok, hold: true, enforcement: true, pending_run: true, pending_legal: true, unidentified_candidate: true }),
    ['mailing_hold', 'enforcement', 'pending_accounting_run', 'pending_legal_review', 'unidentified_receipt_candidate']);
  assert.deepStrictEqual(BS.zeroBalanceReasons({ ...ok, owner: owner('p1', { owner_name: 'Property Owner' }) }), ['owner_or_address_incomplete']);
  assert.deepStrictEqual(BS.zeroBalanceReasons({ ...ok, owner: owner('p1', { owner_mailing_zip: '' }) }), ['owner_or_address_incomplete']);
  assert.deepStrictEqual(BS.zeroBalanceReasons({ ...ok, owner: owner('p1', { trusted_account_number: null }) }), ['owner_or_address_incomplete']);
});

check('every rule leaves out a lot already issued in a live batch; a retired (superseded) issue does not count', async () => {
  const db = fakeDb({ v_current_property_owners: ['p1', 'p2', 'p3'].map((p) => owner(p)), statement_run_lots: [issued('p1', 'r1'), issued('p2', 'r0', 1, false)] });
  const s = await BS.selectLots(db, { community_id: C, fiscal_year: 2027, cutoff: '2026-12-01', rule: 'all_remaining' });
  assert.deepStrictEqual(s.property_ids, ['p2', 'p3']);
  assert.deepStrictEqual(s.counts.excluded, { already_issued: 1 });
  const again = await BS.selectLots(db, { community_id: C, fiscal_year: 2027, cutoff: '2026-12-01', rule: 'all_remaining', ignoreRunIds: ['r1'] });
  assert.deepStrictEqual(again.property_ids, ['p1', 'p2', 'p3'], 'a rebuild of the same batch may select its own lots again');
});

check('a property-list batch takes only lots of the association that were not already issued', async () => {
  const db = fakeDb({ v_current_property_owners: ['p1', 'p2'].map((p) => owner(p)), statement_run_lots: [issued('p1', 'r1')] });
  const s = await BS.selectLots(db, { community_id: C, fiscal_year: 2027, cutoff: '2026-12-01', rule: 'property_list', property_ids: ['p1', 'p2', 'px'] });
  assert.deepStrictEqual(s.property_ids, ['p2']);
  assert.deepStrictEqual(s.counts.excluded, { not_in_association: 1, already_issued: 1 });
  await assert.rejects(BS.selectLots(db, { community_id: C, fiscal_year: 2027, cutoff: '2026-12-01', rule: 'property_list', property_ids: [] }), /names its lots/);
  await assert.rejects(BS.selectLots(db, { community_id: C, fiscal_year: 2027, cutoff: '2026-12-01', rule: 'nope' }), /batch rule/);
});

check('the first batch (zero balance, nothing pending) reads the ledger at the cutoff and every pending source', async () => {
  const pids = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9'];
  const db = fakeDb({
    v_current_property_owners: pids.map((p) => owner(p, p === 'p9' ? { owner_mailing_street: '' } : {})),
    statement_run_lots: [],
    v_current_owner_ledger: [
      { id: 1, community_id: C, property_id: 'p2', amount_cents: 61500, transaction_date: '2026-10-01' },
      { id: 2, community_id: C, property_id: 'p3', amount_cents: 61500, transaction_date: '2026-10-01' }, { id: 3, community_id: C, property_id: 'p3', amount_cents: -61500, transaction_date: '2026-11-01' },
      { id: 4, community_id: C, property_id: 'p4', amount_cents: -61500, transaction_date: '2026-12-03' },
    ],
    statement_mail_holds: [{ id: 'h', community_id: C, property_id: 'p5', status: 'active' }],
    property_enforcement_states: [{ id: 'e', community_id: C, property_id: 'p6', ended_at: null }],
    accounting_runs: [{ id: 'a', community_id: C, status: 'prepared', preview: { items: [{ property_id: 'p7' }] } }],
    legal_invoice_reviews: [{ id: 'rv', community_id: C, status: 'ready' }],
    legal_invoice_allocations: [{ id: 'al', community_id: C, property_id: 'p8', review_id: 'rv', is_active: true, superseded_at: null }],
  });
  const saved = UG.isolate;
  UG.isolate = async () => ({ lots: [], blocking: [{ code: 'unidentified_receipts_open' }] });
  try {
    const s = await BS.selectLots(db, { community_id: C, fiscal_year: 2027, cutoff: '2026-12-01', rule: 'zero_balance_clear', today: '2026-12-04' });
    assert.deepStrictEqual(s.property_ids, ['p1', 'p3']);
    assert.deepStrictEqual(s.counts.excluded, { nonzero_balance: 1, activity_after_cutoff: 1, mailing_hold: 1, enforcement: 1, pending_accounting_run: 1, pending_legal_review: 1, owner_or_address_incomplete: 1 });
    assert.strictEqual(s.unidentified_unnarrowed, 1);
  } finally { UG.isolate = saved; }
});

check('batch-scoped cutoff gate: an open item blocks only when it could touch a lot in the batch', async () => {
  const db = fakeDb({ accounting_runs: [{ id: 'run-a', preview: { items: [{ property_id: 'p9' }] } }, { id: 'run-b', preview: { items: [{ property_id: 'p1' }] } }] });
  const items = [{ code: 'receipt_open', property_id: 'p9', text: 'other lot receipt' }, { code: 'adjustment_run_open', run_id: 'run-a', text: 'run a' },
    { code: 'adjustment_run_open', run_id: 'run-b', text: 'run b' }, { code: 'interest_correction_due', property_id: 'p1', text: 'p1 interest' }, { code: 'deposit_unmatched', text: 'a deposit' }];
  const t = await SR.openItemsTouching(db, items, new Set(['p1', 'p2']));
  assert.deepStrictEqual(t.map((i) => i.text), ['run b', 'p1 interest', 'a deposit']);
});

function gateDb(cutoffBlock, extra = {}) {
  return fakeDb({
    email_messages: [{ id: 'em1' }], community_assessment_rate_history: [],
    objectives: [{ id: 'ob', subject_key: `balance_cutoff:${C}:2027`, subject_refs: { balance_cutoff: cutoffBlock } }],
    accounting_runs: [], ...extra,
  });
}
const P = { rate_approval: { type: 'email', id: 'em1' } };
check('the gate: a whole-association run still needs a clean confirmation; a batch passes when no open item touches it', async () => {
  const notReady = { state: 'not_ready', cutoff_date: '2026-12-01', open_items: [{ code: 'receipt_open', property_id: 'p9', text: 'p9 receipt' }] };
  assert.ok((await SR.finalRunGate(gateDb(notReady), { community_id: C, fiscal_year: 2027, balance_cutoff: '2026-12-01', params: P })).length);
  assert.deepStrictEqual(await SR.finalRunGate(gateDb(notReady), { community_id: C, fiscal_year: 2027, balance_cutoff: '2026-12-01', params: P, lots: new Set(['p1']) }), []);
  const touching = await SR.finalRunGate(gateDb(notReady), { community_id: C, fiscal_year: 2027, balance_cutoff: '2026-12-01', params: P, lots: new Set(['p9']) });
  assert.ok(/could touch lots in this batch: p9 receipt/.test(touching.join()));
  const other = await SR.finalRunGate(gateDb({ ...notReady, cutoff_date: '2026-11-30' }), { community_id: C, fiscal_year: 2027, balance_cutoff: '2026-12-01', params: P, lots: new Set(['p1']) });
  assert.ok(/checked the balance cutoff 2026-11-30, not 2026-12-01/.test(other.join()));
  const none = await SR.finalRunGate(fakeDb({ email_messages: [{ id: 'em1' }], community_assessment_rate_history: [], objectives: [] }), { community_id: C, fiscal_year: 2027, balance_cutoff: '2026-12-01', params: P, lots: new Set(['p1']) });
  assert.ok(/not confirmed by Kat/.test(none.join()), 'a batch still needs Kat to have checked this cutoff');
});

check('a cutoff confirmation is stale when ledger entries dated on or before it were recorded after it (batch: on its lots)', async () => {
  const conf = { state: 'confirmed', cutoff_date: '2026-12-01', confirmed_at: '2026-12-04T03:00:00Z', open_items: [] };
  const tx = [{ id: 't1', community_id: C, property_id: 'p9', transaction_date: '2026-11-10', created_at: '2026-12-04T20:10:00Z' },
    { id: 't2', community_id: C, property_id: 'p1', transaction_date: '2026-11-10', created_at: '2026-12-03T20:10:00Z' }];
  const args = { community_id: C, fiscal_year: 2027, balance_cutoff: '2026-12-01', params: P };
  assert.deepStrictEqual(await SR.finalRunGate(gateDb(conf, { homeowner_transactions: tx }), { ...args, lots: new Set(['p1']) }), [], 'an entry on another lot does not stale this batch');
  const stale = await SR.finalRunGate(gateDb(conf, { homeowner_transactions: tx }), { ...args, lots: new Set(['p9']) });
  assert.ok(/1 owner-ledger entry dated on or before 2026-12-01 was recorded after Kat confirmed the cutoff \(on lots in this batch\)/.test(stale.join()), stale.join());
  assert.ok((await SR.finalRunGate(gateDb(conf, { homeowner_transactions: tx }), args)).length, 'a whole-association check counts every lot');
});

check('a batch re-runs Kat\'s cutoff check now: a deposit with no posted receipts (any lot\'s possible prepayment) blocks it; a lot item elsewhere does not', async () => {
  const conf = { state: 'confirmed', cutoff_date: '2026-12-01', open_items: [] };
  const args = { community_id: C, fiscal_year: 2027, balance_cutoff: '2026-12-01', params: P, lots: new Set(['p1']) };
  try {
    LIVE = [{ code: 'receipt_open', property_id: 'p9', text: 'p9 check' }];
    assert.deepStrictEqual(await SR.finalRunGate(gateDb(conf), args), []);
    LIVE = [{ code: 'deposit_unposted', text: 'lockbox deposit of $71.90 on 2026-11-03: no posted receipts' }];
    assert.ok(/run now finds 1 item\(s\) that could touch lots in this batch: lockbox deposit of \$71\.90/.test((await SR.finalRunGate(gateDb(conf), args)).join()));
    const saved = SR.hooks.liveCutoff; SR.hooks.liveCutoff = async () => { throw new Error('bank lines unreadable'); };
    try { assert.ok(/could not be re-checked now \(bank lines unreadable\)/.test((await SR.finalRunGate(gateDb(conf), args)).join())); } finally { SR.hooks.liveCutoff = saved; }
  } finally { LIVE = []; }
});

function runDb(runs, lots = []) {
  return gateDb({ state: 'confirmed', cutoff_date: '2026-12-01', open_items: [] }, {
    statement_batch_configs: [{ id: 'cfg', community_id: C, fiscal_year: 2027, status: 'active', params: { rate_cents: 61500, due_date: '2027-01-31', ...P } }],
    statement_runs: runs, statement_run_lots: lots, v_current_property_owners: ['p1', 'p2', 'p3'].map((p) => owner(p)),
  });
}
const OWNER = { who: 'owner@example.test', provenance: null };
check('a final run is a numbered batch: the next number after approved batches, with its lots frozen into its inputs', async () => {
  const db = runDb([{ id: 'r1', community_id: C, fiscal_year: 2027, mode: 'final', status: 'approved', batch_number: 1 }], [issued('p1', 'r1')]);
  const r = await SR.requestRun(db, { community_id: C, fiscal_year: 2027, mode: 'final', balance_cutoff: '2026-12-01', by: OWNER, batch: { rule: 'all_remaining' } });
  assert.strictEqual(r.run.batch_number, 2);
  assert.deepStrictEqual(r.run.params.batch.property_ids, ['p2', 'p3']);
  assert.strictEqual(r.run.params.batch.rule, 'all_remaining');
  assert.strictEqual(db.tables.statement_runs.find((x) => x.id === 'r1').status, 'approved', 'an approved batch is never superseded by the next');
});
check('an approved batch number is never reused; a build in progress is returned, not duplicated; only the owner requests a final', async () => {
  const db = runDb([{ id: 'r1', community_id: C, fiscal_year: 2027, mode: 'final', status: 'released', batch_number: 1 }]);
  await assert.rejects(SR.requestRun(db, { community_id: C, fiscal_year: 2027, mode: 'final', balance_cutoff: '2026-12-01', by: OWNER, batch: { rule: 'all_remaining', number: 1 } }), /already approved/);
  const busy = runDb([{ id: 'r2', community_id: C, fiscal_year: 2027, mode: 'final', status: 'building', batch_number: 2 }]);
  assert.deepStrictEqual(await SR.requestRun(busy, { community_id: C, fiscal_year: 2027, mode: 'final', balance_cutoff: '2026-12-01', by: OWNER }), { existing: true, run_id: 'r2', status: 'building', batch_number: 2 });
  await assert.rejects(SR.requestRun(db, { community_id: C, fiscal_year: 2027, mode: 'final', balance_cutoff: '2026-12-01', by: { who: 'Amanda (AI COO)', provenance: 'teammate_independent' } }), /only by the owner/);
});
check('a rebuild supersedes only the built run of the same batch, and may select its lots again', async () => {
  const db = runDb([{ id: 'r1', community_id: C, fiscal_year: 2027, mode: 'final', status: 'approved', batch_number: 1 }, { id: 'r2', community_id: C, fiscal_year: 2027, mode: 'final', status: 'built', batch_number: 2 }],
    [issued('p1', 'r1'), issued('p2', 'r2', 2)]);
  const r = await SR.requestRun(db, { community_id: C, fiscal_year: 2027, mode: 'final', balance_cutoff: '2026-12-01', by: OWNER });
  assert.strictEqual(r.run.batch_number, 2);
  assert.deepStrictEqual(r.run.params.batch.property_ids, ['p2', 'p3']);
  assert.strictEqual(db.tables.statement_runs.find((x) => x.id === 'r2').status, 'superseded');
  assert.strictEqual(db.tables.statement_runs.find((x) => x.id === 'r1').status, 'approved');
});
check('an empty batch is refused', async () => {
  const db = runDb([], ['p1', 'p2', 'p3'].map((p) => issued(p, 'r1')));
  await assert.rejects(SR.requestRun(db, { community_id: C, fiscal_year: 2027, mode: 'final', balance_cutoff: '2026-12-01', by: OWNER }), /no lots qualify/);
});

check('each lot of a build is recorded: mailed becomes issued with its PDF pages; held and exception lots are kept too', () => {
  const rows = SR.lotRows({ id: 'r', community_id: C, fiscal_year: 2027, batch_number: 3 }, { lots: [
    { status: 'mailed', seq: 0, property_id: 'p1', remittance_account_number: '101', pdf_pages: { first: 1, last: 1 }, prior_balance_cents: 0, assessment_cents: 61500, pay_this_amount_cents: 61500 },
    { status: 'exception', reason: 'prior balance is 5.00 at the build, not zero', seq: null, property_id: 'p2', pdf_pages: null, prior_balance_cents: 500, assessment_cents: 61500, pay_this_amount_cents: 62000 },
  ] });
  assert.deepStrictEqual(rows.map((r) => [r.property_id, r.status, r.batch_number, r.pdf_first_page, r.pdf_last_page]), [['p1', 'issued', 3, 1, 1], ['p2', 'exception', 3, null, null]]);
});
check('printing and mailing are recorded separately, in order, and record only', async () => {
  const db = fakeDb({ statement_runs: [{ id: 'r', status: 'released', printed_at: null, mailed_at: null }, { id: 'a', status: 'approved', printed_at: null, mailed_at: null }] });
  const by = { who: 'staff@example.test', provenance: null };
  await assert.rejects(SR.recordMailed(db, { run_id: 'r', by }), /only a printed run/);
  await assert.rejects(SR.recordPrinted(db, { run_id: 'a', by }), /released for mailing/);
  await SR.recordPrinted(db, { run_id: 'r', by, note: 'Martha, office printer' });
  await assert.rejects(SR.recordPrinted(db, { run_id: 'r', by }), /not yet recorded as printed/);
  await SR.recordMailed(db, { run_id: 'r', by });
  const lib = src('lib/statements/statement_runs.js');
  const body = lib.slice(lib.indexOf('async function recordPrinted'), lib.indexOf('async function signedUrl'));
  assert.ok(!/sendMail|graph|newfirst/i.test(body));
});

check('the database enforces it: a lot issued once per association-year, never deleted, retired with its run; print before mail', () => {
  const m = src('migrations/653_statement_batches.sql');
  assert.ok(/CREATE UNIQUE INDEX IF NOT EXISTS uq_statement_run_lots_issued_once ON statement_run_lots \(community_id, fiscal_year, property_id\)\s+WHERE active AND status = 'issued'/.test(m));
  assert.ok(/statement_run_lots: never deleted/.test(m) && /a retired lot stays retired/.test(m));
  assert.ok(/NEW.status IN \('superseded', 'failed', 'blocked'\)[\s\S]{0,120}UPDATE statement_run_lots SET active = false/.test(m));
  assert.ok(/uq_statement_runs_one_open_final_batch ON statement_runs \(community_id, fiscal_year, batch_number\)/.test(m) && /DROP INDEX IF EXISTS uq_statement_runs_one_open_final;/.test(m));
  assert.ok(/record printing before mailing/.test(m) && /only a run released for mailing is printed/.test(m));
  assert.ok(/a run's batch number never changes|a run''s batch number never changes/.test(m));
  assert.ok(/security_invoker = true/.test(m));
});
check('the build takes only the batch\'s lots, and a zero-balance batch turns a lot with a balance into an exception', () => {
  const b = src('lib/statements/annual_batch.js');
  assert.ok(/pick = owners\.filter\(\(x\) => batchLots\.has\(String\(x\.property_id\)\)\)/.test(b));
  assert.ok(/ctx\.batchRule === 'zero_balance_clear'[\s\S]{0,200}prior_balance_cents\) \|\| 0\) !== 0/.test(b));
  const r = src('lib/statements/statement_runs.js');
  assert.ok(/if \(run\.mode === 'final'\) await recordLots\(supabase, run, r\.files\);[\s\S]{0,200}const files = \{\};/.test(r), 'lots are recorded before the files and the built status');
});
check('the page has no em-dashes', () => { assert.ok(!/—/.test(src('public/statement-runs.html')) && !/—/.test(src('lib/statements/batch_selection.js'))); });

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); pass++; console.log(`  ok  ${name}`); } catch (e) { fail++; console.log(`  FAIL ${name}\n       ${e.stack.split('\n').slice(0, 3).join('\n       ')}`); }
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
