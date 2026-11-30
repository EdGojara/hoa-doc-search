// Closing packets processed to completion (Ed 2026-11-28): packets recorded when the package runs,
// the capitalization fee on every recorded closing, a package path for pre-cutover and held builder
// closings from the engine's own plan, Kat's split of a closing check, and Reese's stages.
// Invented data only.
// The proration module loads the posting client at require time; no request is ever made here.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'test-key';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const P = require('../lib/home_sales/transfer_package');
const SALE = require('../lib/home_sales/closing_sale');
const CC = require('../lib/home_sales/closing_completion');
const CP = require('../lib/home_sales/closing_packets');
const TP = require('../lib/accounting/transfer_proration');
const JE = require('../lib/accounting/journal_entry_runs');

let failures = 0;
async function check(name, fn) { try { await fn(); console.log('  ok  ' + name); } catch (e) { failures++; console.log('  FAIL ' + name + ': ' + e.message); } }

// An in-memory PostgREST stand-in: select / insert / update / delete with eq, neq, is, in, like,
// ilike, gte, lte, contains, order, limit, single, maybeSingle.
function fakeDb(tables = {}, rpcs = {}) {
  const t = tables; const calls = [];
  let seq = 0;
  function q(table) {
    t[table] = t[table] || [];
    let mode = 'select'; let payload = null; const filters = []; let one = null; let lim = null; let returning = false;
    const like = (v) => new RegExp('^' + String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*') + '$', 's');
    const api = {
      select() { if (mode !== 'select') returning = true; return api; },
      insert(row) { mode = 'insert'; payload = row; return api; },
      update(row) { mode = 'update'; payload = row; return api; },
      delete() { mode = 'delete'; return api; },
      eq(c, v) { filters.push((r) => r[c] === v); return api; },
      neq(c, v) { filters.push((r) => r[c] !== v); return api; },
      is(c, v) { filters.push((r) => (r[c] == null) === (v == null)); return api; },
      in(c, vs) { filters.push((r) => vs.includes(r[c])); return api; },
      like(c, v) { const re = like(v); filters.push((r) => re.test(String(r[c] || ''))); return api; },
      ilike(c, v) { const re = new RegExp(like(v).source, 'is'); filters.push((r) => re.test(String(r[c] || ''))); return api; },
      gte(c, v) { filters.push((r) => String(r[c]) >= String(v)); return api; },
      lte(c, v) { filters.push((r) => String(r[c]) <= String(v)); return api; },
      contains(c, v) { const want = typeof v === 'string' ? JSON.parse(v) : v; filters.push((r) => JSON.stringify(r[c] || '').includes(JSON.stringify(want[0] || want).slice(1, -1))); return api; },
      order() { return api; }, limit(n) { lim = n; return api; },
      single() { one = 'single'; return api; }, maybeSingle() { one = 'maybe'; return api; },
      then(res, rej) {
        let out;
        const match = () => t[table].filter((r) => filters.every((f) => f(r)));
        if (mode === 'insert') { const rows = [].concat(payload).map((r) => ({ id: r.id || `${table}-${++seq}`, ...r })); t[table].push(...rows); calls.push(['insert', table, rows]); out = rows; }
        else if (mode === 'update') { const m = match(); m.forEach((r) => Object.assign(r, payload)); calls.push(['update', table, payload, m.map((r) => r.id)]); out = m; }
        else if (mode === 'delete') { const m = match(); t[table] = t[table].filter((r) => !m.includes(r)); calls.push(['delete', table, m.map((r) => r.id)]); out = m; }
        else out = match();
        if (lim != null) out = out.slice(0, lim);
        if (one === 'single') return Promise.resolve(out.length === 1 ? { data: out[0], error: null } : { data: null, error: { message: 'not one row' } }).then(res, rej);
        if (one === 'maybe') return Promise.resolve({ data: out[0] || null, error: null }).then(res, rej);
        return Promise.resolve({ data: out, error: null }).then(res, rej);
      },
    };
    return api;
  }
  return { t, calls, from: q, rpc: async (name, args) => { calls.push(['rpc', name, args]); return rpcs[name] ? rpcs[name](args) : { data: null, error: { message: `function ${name} does not exist` } }; } };
}

const CID = 'c0000000-0000-4000-8000-000000000009';
const CUT = '2031-08-01';
// An invented engine plan for a builder closing settled before the cutover (annual $600, builder 50%).
function prePlan(over = {}) {
  const months = [
    { month: '2031-05-01', from: '2031-05-13', through: '2031-05-31', days: 19, cents: 3124 },
    { month: '2031-06-01', from: '2031-06-01', through: '2031-06-30', days: 30, cents: 4932 },
    { month: '2031-07-01', from: '2031-07-01', through: '2031-07-31', days: 31, cents: 5096 },
    { month: '2031-08-01', from: '2031-08-01', through: '2031-08-31', days: 31, cents: 5097 },
    { month: '2031-09-01', from: '2031-09-01', through: '2031-09-30', days: 30, cents: 4932 },
    { month: '2031-10-01', from: '2031-10-01', through: '2031-10-31', days: 31, cents: 5096 },
    { month: '2031-11-01', from: '2031-11-01', through: '2031-11-30', days: 30, cents: 4932 },
    { month: '2031-12-01', from: '2031-12-01', through: '2031-12-31', days: 31, cents: 5097 },
  ];
  return { applies: true, blocked: true, blocked_reasons: ['settlement_before_conversion_baseline', 'builder_coverage_missing'], blocked_text: ['pre-baseline'],
    builder: 'Example Builder', seller_names: ['Example Builder LLC'], settlement_date: '2031-05-13', fiscal_year: 2031, year_start: '2031-01-01', year_end: '2031-12-31',
    builder_rate_pct: 50, homeowner_rate_pct: 100, builder_due_cents: 10849, builder_adjustment_cents: 10849, builder_prior_billed_cents: 0,
    homeowner_period_start: '2031-05-13', homeowner_period_end: '2031-12-31', homeowner_days: 233, homeowner_due_cents: 38306,
    ar_account: '1300', income_account: '4000', deferral_account: '2205',
    homeowner_recognition: { method: 'covered_days', start_month: '2031-05-01', term_months: 8, period_start: '2031-05-13', period_end: '2031-12-31', months }, ...over };
}

(async () => {
  console.log('closing completion');

  await check('pre-cutover accounting comes from the engine plan: builder stands, buyer share split at the posting month', async () => {
    const a = P.preCutoverAccounting(prePlan(), { postingDate: CUT, legacyCents: 10930, glLines: TP.glLines });
    assert.ok(!a.error, a.error);
    assert.strictEqual(a.builder_adjustment_cents, 0);                       // previously billed stands: no new builder charge
    assert.strictEqual(a.homeowner_due_cents, 38306);                        // the plan's own buyer share
    assert.strictEqual(a.recognized_now_cents, 3124 + 4932 + 5096);           // May to Jul: earned before the cutover
    assert.strictEqual(a.deferred_cents, 38306 - 13152);
    assert.deepStrictEqual(a.lines.map((l) => [l.account_number, l.debit_cents || 0, l.credit_cents || 0]), [['1300', 38306, 0], ['4000', 0, 13152], ['2205', 0, 25154]]);
    assert.strictEqual(a.lines.reduce((t, l) => t + (l.debit_cents || 0) - (l.credit_cents || 0), 0), 0);
    assert.deepStrictEqual([a.recognition.start_month, a.recognition.term_months, a.recognition.period_start, a.recognition.amount_cents], ['2031-08-01', 5, '2031-08-01', 25154]);
    assert.strictEqual(a.posting_date, CUT);
    assert.ok(a.lines.every((l) => /2031-05-13/.test(l.memo)), 'every line names the settlement');
  });

  await check('pre-cutover accounting refuses anything it would have to guess', async () => {
    assert.match(P.preCutoverAccounting(prePlan({ blocked_reasons: ['settlement_before_conversion_baseline', 'buyer_already_billed'] }), { postingDate: CUT, legacyCents: 1, glLines: TP.glLines }).error, /another reason \(buyer_already_billed\)/);
    assert.match(P.preCutoverAccounting(prePlan(), { postingDate: CUT, legacyCents: 0, glLines: TP.glLines }).error, /no builder assessment/);
    assert.match(P.preCutoverAccounting(prePlan(), { postingDate: null, legacyCents: 5, glLines: TP.glLines }).error, /no open accounting period/);
    assert.match(P.preCutoverAccounting(prePlan({ blocked_reasons: ['builder_coverage_invalid'] }), { postingDate: CUT, legacyCents: 5, glLines: TP.glLines }).error, /another reason/);
    // No deferral account: the whole share is income at posting, no schedule.
    const nd = P.preCutoverAccounting(prePlan({ deferral_account: null }), { postingDate: CUT, legacyCents: 5, glLines: TP.glLines });
    assert.deepStrictEqual([nd.recognized_now_cents, nd.deferred_cents, nd.recognition], [38306, 0, null]);
  });

  // The package world: one standard closing, one pre-cutover closing with its packet, one held closing.
  function world() {
    return {
      ownership_change_proposals: [
        { id: 'prop-std', community_id: CID, status: 'pending', property_id: 'lot-std', proposed_owner_name: 'Buyer S', effective_start_date: '2031-09-10', properties: { street_address: '200 Sample Road' } },
        { id: 'prop-pre', community_id: CID, status: 'pending', property_id: 'lot-pre', proposed_owner_name: 'Buyer P', effective_start_date: '2031-05-13', properties: { street_address: '202 Sample Road' } },
        { id: 'prop-held', community_id: CID, status: 'pending', property_id: 'lot-held', proposed_owner_name: 'Buyer H', effective_start_date: '2031-10-02', properties: { street_address: '204 Sample Road' } },
      ],
      ownership_tenures: ['std', 'pre', 'held'].map((k) => ({ id: `ten-${k}`, property_id: `lot-${k}`, kind: 'owner', end_date: null })),
      library_documents: [{ id: 'doc-pre', community_id: CID, category: 'scanned_mail', uploaded_at: '2031-11-20T15:00:00Z', uploaded_by: 'user-scanner',
        extraction_notes: JSON.stringify({ kind: 'closing_packet', property_id: 'lot-pre', property_address: '202 Sample Road', closing_date: '2031-05-13',
          checks: [{ check_number: '777', amount_cents: 102380, payee: 'Sample HOA', memo: 'HOA Dues; HOA Seller Balance; HOA Working Capital', classification: 'ASSOCIATION_PAYMENT' }] }) }],
      home_sales: [], journal_entries: [], homeowner_transactions: [], communities: [{ id: CID, name: 'Sample HOA' }], accounting_runs: [], property_ownerships: [],
    };
  }
  function deps(extra = {}) {
    const gateCalls = []; const after = []; const staged = []; const advanced = []; const recog = []; const completed = [];
    return {
      gateCalls, after, staged, advanced, recog, completed,
      cutover: async () => CUT,
      firstOpenDate: async () => CUT,
      legacyBuilderBilling: async () => ({ cents: 10930, rows: [{ id: 'h-legacy', amount_cents: 10930 }] }),
      CS: { loadCapitalization: async () => ({ configured: true, amount_cents: 60000 }) },
      TP: {
        glLines: TP.glLines,
        gateTransferProration: async (_s, a) => { gateCalls.push(a);
          if (a.propertyId === 'lot-pre') return a.blockedAck ? { proceed: true, plan: prePlan() } : { proceed: false, status: 409, body: { code: 'proration_blocked', proration: prePlan() } };
          if (a.propertyId === 'lot-held') { const p = { applies: true, blocked: true, blocked_reasons: ['builder_coverage_invalid'], blocked_text: ['coverage has a gap'], seller_names: ['Example Builder LLC'] }; return a.blockedAck ? { proceed: true, plan: p } : { proceed: false, status: 409, body: { code: 'proration_blocked', proration: p } }; }
          const p = { applies: true, builder_adjustment_cents: 2500, homeowner_due_cents: 18000, seller_names: ['Example Builder LLC'] };
          return a.confirmed ? { proceed: true, plan: p } : { proceed: false, status: 409, body: { code: 'proration_confirmation_required', proration: p } }; },
        afterTransfer: async (_s, _g, a) => { after.push(a.proposalId); return { status: 'posted' }; },
        postTransferProration: async (_s, a) => { staged.push(a.proposalId); return { status: 'staged' }; },
        recognitionScheduleRow: TP.recognitionScheduleRow,
      },
      advance: async (_s, id) => { advanced.push(id); return { stage: 'executed' }; },
      ensureRecognition: async (_s, a) => { recog.push(a.row.proposal_id); return { status: 'created' }; },
      onRecordsCompleted: async (_s, a) => { completed.push(...a.closingDocumentIds); return { handled: 0 }; },
      ...extra,
    };
  }
  const ready = { closing_package_entries_supported: () => ({ data: true, error: null }) };

  await check('package: a pre-cutover closing with its packet joins the package on the engine plan; a held one is recorded for a person', async () => {
    const pkg = await P.buildPackage(fakeDb(world(), ready), { communityId: CID, deps: deps() });
    const by = Object.fromEntries(pkg.rows.map((r) => [r.proposal_id, r]));
    assert.deepStrictEqual(Object.keys(by).sort(), ['prop-held', 'prop-pre', 'prop-std']);
    assert.strictEqual(by['prop-std'].path, undefined);
    const pre = by['prop-pre'];
    assert.deepStrictEqual([pre.path, pre.posting_date, pre.builder_adjustment_cents, pre.homeowner_due_cents, pre.capitalization_cents, pre.builder_prior_billed_cents, pre.packet_document_id], ['pre_cutover', CUT, 0, 38306, 60000, 10930, 'doc-pre']);
    const held = by['prop-held'];
    assert.deepStrictEqual([held.path, held.builder_adjustment_cents, held.homeowner_due_cents, held.capitalization_cents], ['held', 0, 0, 60000]);
    assert.deepStrictEqual(pkg.totals, { transfers: 3, builder_adjustment_cents: 2500, homeowner_due_cents: 18000 + 38306, capitalization_cents: 180000, resales: 0, closing_fee_cents: 0, settlement_interest_cents: 0 });
    // The request lists each line, amount and date; Ed's "approved" reply is the review.
    const mail = P.renderRequest({ subject: P.requestSubject('ABCD1234', 'Sample HOA', pkg.totals), pkg, communityName: 'Sample HOA', expiresAt: 'soon' });
    assert.match(mail.text, /202 Sample Road, settled 5\/13\/2031, to Buyer P: builder \$0\.00, buyer \$383\.06, capitalization \$600\.00/);
    assert.match(mail.text, /legacy books \(\$109\.30 on the builder's account\) and that billing stands: no new builder charge/);
    assert.match(mail.text, /Posted 8\/1\/2031 \(the first open date\), each entry naming the 5\/13\/2031 settlement/);
    assert.match(mail.text, /Dr 1300 \$383\.06; Cr 4000 \$131\.52; Cr 2205 \$251\.54/);
    assert.match(mail.text, /Released from 2205 to 4000 by days: 2031-08 \$50\.97, 2031-09 \$49\.32/);
    assert.match(mail.text, /Capitalization fee: Dr 1300 \$600\.00; Cr 4020 \$600\.00/);
    assert.match(mail.text, /Proration held for a person: coverage has a gap/);
    assert.ok(!/—/.test(mail.text + mail.html), 'no em-dashes');
    // The authorization item carries what migration 592 checks.
    const items = P.authorizationItems(pkg);
    const it = items.find((i) => i.proposal_id === 'prop-pre');
    assert.deepStrictEqual([it.accounting_path, it.proration_entry_cents, it.homeowner_due_cents, it.posting_date], ['package_entry', 38306, 38306, CUT]);
    assert.ok(!('accounting_path' in items.find((i) => i.proposal_id === 'prop-std')), 'a standard item is unchanged');
  });

  await check('package: a pre-cutover closing without its packet, or before migration 592, stays excluded with the reason', async () => {
    const w = world(); w.library_documents = [];
    const a = await P.buildPackage(fakeDb(w, ready), { communityId: CID, deps: deps() });
    assert.match(a.excluded.find((x) => x.proposal_id === 'prop-pre').reason, /before the GL cutover .*no closing packet is on file/);
    const b = await P.buildPackage(fakeDb(world()), { communityId: CID, deps: deps() });   // marker function missing
    assert.match(b.excluded.find((x) => x.proposal_id === 'prop-pre').reason, /needs migration 592/);
    const c = await P.buildPackage(fakeDb(world(), ready), { communityId: CID, deps: deps({ legacyBuilderBilling: async () => ({ cents: 0, rows: [] }) }) });
    assert.match(c.excluded.find((x) => x.proposal_id === 'prop-pre').reason, /no builder assessment/);
  });

  await check('fingerprint: a standard package hashes exactly as before; a pre-cutover split change is a different package', async () => {
    const rows = [{ proposal_id: 'x', settlement_date: '2031-09-10', buyer: 'B', builder_adjustment_cents: 1, homeowner_due_cents: 2, capitalization_cents: 3 }];
    const legacy = crypto.createHash('sha256').update(JSON.stringify(rows.map((r) => [r.proposal_id, r.settlement_date, r.buyer, r.builder_adjustment_cents, r.homeowner_due_cents, r.capitalization_cents]))).digest('hex');
    assert.strictEqual(P.fingerprint(rows), legacy);
    const pre = { ...rows[0], path: 'pre_cutover', posting_date: CUT, accounting: { recognized_now_cents: 1, deferred_cents: 1, legacy_builder_billed_cents: 9 } };
    assert.notStrictEqual(P.fingerprint([pre]), P.fingerprint([{ ...pre, posting_date: '2031-09-01' }]));
    assert.notStrictEqual(P.fingerprint([pre]), P.fingerprint([{ ...pre, accounting: { ...pre.accounting, deferred_cents: 2 } }]));
  });

  await check('Kat items: the fee and the buyer share of a pre-cutover closing pass Kat validation, dated the first open date', async () => {
    const pkg = await P.buildPackage(fakeDb(world(), ready), { communityId: CID, deps: deps() });
    const pre = pkg.rows.filter((r) => r.proposal_id === 'prop-pre');
    const items = [...P.capitalizationItems(pre, { communityName: 'Sample HOA' }), ...P.prorationItems(pre, { communityName: 'Sample HOA' })];
    assert.deepStrictEqual(items.map((i) => [i.id, i.posting_date]), [['capfee-prop-pre', CUT], ['clospro-prop-pre', CUT]]);
    assert.match(items[0].description, /\(settled 2031-05-13\)$/);
    const facts = { community_id: CID, cutover_date: CUT, posted_refs: new Set(), properties: { 'lot-pre': { id: 'lot-pre', street_address: '202 Sample Road' } },
      accounts: { 1300: { id: 'a1' }, 2205: { id: 'a2' }, 4000: { id: 'a3' }, 4020: { id: 'a4' } } };
    const v = JE.buildProposals(facts, items);
    assert.deepStrictEqual(v.exceptions, []);
    assert.deepStrictEqual(v.items.map((p) => [p.id, p.amount_cents, p.homeowner.kind, p.homeowner.amount_cents]), [['capfee-prop-pre', 60000, 'charge', 60000], ['clospro-prop-pre', 38306, 'charge', 38306]]);
    // Dated at the settlement instead, Kat refuses it (never before the cutover).
    const early = JE.buildProposals(facts, [{ ...items[1], posting_date: '2031-05-13' }]);
    assert.match(early.exceptions[0].text, /before the GL cutover/);
  });

  await check('execute: packets are recorded by the transfer itself; a pre-cutover row gets no engine post, one Kat run, its schedule, and Reese advances', async () => {
    const w = world(); w.accounting_runs.push({ id: 'run-9', status: 'posted', result: { posted: [{}, {}, {}, {}] } });
    const db = fakeDb(w, { ...ready, approve_ownership_proposal: () => ({ data: {}, error: null }) });
    const d = deps();
    const pkg = await P.buildPackage(db, { communityId: CID, deps: d });
    const prepared = []; const approved = [];
    d.R = { KAT: 'Kat', prepare: async (_s, a) => { prepared.push(a); return { run: { id: 'run-9', preview: { items: a.items.map((i) => ({ id: i.id })) } } }; }, approveAndPost: async (_s, a) => { approved.push(a); return {}; } };
    const out = await P.executePackage(db, { communityId: CID, fingerprint: pkg.fingerprint, owner: { user_id: 'u', email: 'owner@example.com' }, deps: d });
    assert.strictEqual(out.transferred, 3);
    const approves = db.calls.filter((c) => c[0] === 'rpc' && c[1] === 'approve_ownership_proposal').map((c) => c[2]);
    const preCall = approves.find((a) => a.p_proposal_id === 'prop-pre');
    assert.ok(preCall.p_home_sale_id, 'the packet sale is closed by the transfer');
    assert.ok(!approves.find((a) => a.p_proposal_id === 'prop-std').p_home_sale_id, 'no packet, no sale row');
    const sale = w.home_sales.find((s) => s.id === preCall.p_home_sale_id);
    assert.deepStrictEqual([sale.status, sale.source_document_id, sale.property_id], ['requested', 'doc-pre', 'lot-pre']);   // approve closes it in the same transaction
    assert.deepStrictEqual(d.gateCalls.filter((g) => g.blockedAck).map((g) => g.propertyId).sort(), ['lot-held', 'lot-pre']);
    assert.deepStrictEqual(d.after, ['prop-std']);           // the engine posts only the standard proration
    assert.deepStrictEqual(d.staged, ['prop-held']);         // the held one is staged for a person
    assert.deepStrictEqual(prepared[0].items.map((i) => i.id).sort(), ['capfee-prop-held', 'capfee-prop-pre', 'capfee-prop-std', 'clospro-prop-pre']);
    assert.deepStrictEqual(d.recog, ['prop-pre']);
    assert.deepStrictEqual(d.advanced, ['doc-pre']);
    assert.deepStrictEqual(d.completed, ['doc-pre']);   // the shared send gate (work_requests) is told, never a send from here
    assert.strictEqual(out.results.find((r) => r.proposal_id === 'prop-pre').proration, 'package_entry');
  });

  await check('execute: a refused transfer removes the sale row it opened and gets no charges', async () => {
    const w = world();
    const db = fakeDb(w, { ...ready, approve_ownership_proposal: (a) => (a.p_proposal_id === 'prop-pre' ? { data: null, error: { message: 'seller changed' } } : { data: {}, error: null }) });
    const d = deps();
    const pkg = await P.buildPackage(db, { communityId: CID, deps: d });
    const prepared = [];
    d.R = { KAT: 'Kat', prepare: async (_s, a) => { prepared.push(a); return { run: { id: 'r', preview: { items: [] } } }; }, approveAndPost: async () => ({}) };
    const out = await P.executePackage(db, { communityId: CID, fingerprint: pkg.fingerprint, owner: { user_id: 'u', email: 'owner@example.com' }, deps: d });
    assert.match(out.results.find((r) => r.proposal_id === 'prop-pre').error, /seller changed/);
    assert.strictEqual(w.home_sales.length, 0);
    assert.ok(!prepared[0].items.some((i) => /prop-pre/.test(i.id)));
  });

  await check('backfill: an executed transfer with its packet gets ONE closed sale row linked both ways; dry run writes nothing', async () => {
    const w = {
      library_documents: [{ id: 'doc-x', community_id: CID, uploaded_at: '2031-11-20T15:00:00Z', extraction_notes: JSON.stringify({ kind: 'closing_packet', property_id: 'lot-x', closing_date: '2031-09-22', buyer_name: 'Buyer X', checks: [{ check_number: '5', amount_cents: 35000, classification: 'BEDROCK_FEE' }] }) }],
      home_sales: [], ownership_change_proposals: [{ id: 'prop-x', community_id: CID, property_id: 'lot-x', status: 'approved', effective_start_date: '2031-09-22', proposed_owner_name: 'Buyer X', home_sale_id: null, seller_tenure_id: 'ts', buyer_tenure_id: 'tb', reviewed_at: '2031-11-27T21:00:00Z' }],
      property_ownerships: [{ tenure_id: 'ts', contact_id: 'c-seller', is_primary: true, contacts: { full_name: 'Example Builder LLC' } }, { tenure_id: 'tb', contact_id: 'c-buyer', is_primary: true, contacts: { full_name: 'Buyer X' } }],
    };
    const db = fakeDb(w);
    const dry = await SALE.recordExecutedClosing(db, { documentId: 'doc-x', dryRun: true });
    assert.strictEqual(dry.action, 'would_create');
    assert.strictEqual(w.home_sales.length, 0);
    const r = await SALE.recordExecutedClosing(db, { documentId: 'doc-x' });
    assert.strictEqual(r.action, 'created');
    const s = w.home_sales[0];
    assert.deepStrictEqual([s.status, s.closing_date, s.ownership_proposal_id, s.source_document_id, s.buyer_contact_id, s.seller_contact_id, s.management_transfer_fee_cents, s.seller_final_balance_cents],
      ['closed', '2031-09-22', 'prop-x', 'doc-x', 'c-buyer', 'c-seller', 35000, null]);
    assert.strictEqual(w.ownership_change_proposals[0].home_sale_id, s.id);
    assert.strictEqual((await SALE.recordExecutedClosing(db, { documentId: 'doc-x' })).action, 'already');
    assert.strictEqual(w.home_sales.length, 1);
    // A transfer not yet approved is never recorded here.
    w.home_sales = []; w.ownership_change_proposals[0].status = 'pending';
    assert.match((await SALE.recordExecutedClosing(fakeDb(w), { documentId: 'doc-x' })).reason, /no approved transfer/);
  });

  await check('stages advance by event: filed, package requested, authorized, executed, checks deposited, reconciled', async () => {
    const notes = { property_id: 'lot-1', property_address: '206 Sample Road', closing_date: '2031-05-13', checks: [{ check_number: '9', amount_cents: 1000, payee: 'Sample HOA', classification: 'ASSOCIATION_PAYMENT' }] };
    const base = { notes, recorded: false, proposal: { id: 'p', status: 'pending' }, receipts: [{ check_number: '9', amount_cents: 1000, status: 'scanned' }] };
    assert.strictEqual(CC.stageOf(base).stage, 'filed');
    assert.match(CC.stageOf(base).next_action, /next closing package/);
    assert.strictEqual(CC.stageOf({ ...base, authorization: { status: 'requested', subject: 'Owner authorization X' } }).stage, 'package_requested');
    assert.strictEqual(CC.stageOf({ ...base, authorization: { status: 'authorized' } }).stage, 'authorized');
    const ex = { ...base, recorded: true, proposal: { id: 'p', status: 'approved' }, capitalization: { status: 'prepared', run_id: 'run-abcdef12' } };
    const e1 = CC.stageOf(ex);
    assert.deepStrictEqual([e1.stage, e1.done], ['executed', false]);
    assert.match(e1.next_action, /capitalization fee waits for the owner's authorization/);
    assert.match(e1.next_action, /Kat records check #9 \$10\.00/);
    const dep = CC.stageOf({ ...ex, capitalization: { status: 'posted' }, receipts: [{ check_number: '9', amount_cents: 1000, status: 'deposited' }] });
    assert.deepStrictEqual([dep.stage, dep.done], ['checks_deposited', false]);
    const rec = CC.stageOf({ ...ex, capitalization: { status: 'posted' }, receipts: [{ check_number: '9', amount_cents: 1000, status: 'reconciled' }] });
    assert.deepStrictEqual([rec.stage, rec.done], ['reconciled', true]);
    // Reconciled but the fee is still missing: not done.
    assert.strictEqual(CC.stageOf({ ...ex, capitalization: { status: 'missing' }, receipts: [{ check_number: '9', amount_cents: 1000, status: 'reconciled' }] }).done, false);
    // The scanner's notice is staged once the closing is recorded, never before.
    assert.strictEqual(CC.noticeFor(base, CC.stageOf(base)), null);
    const nt = CC.noticeFor({ ...ex, scanned_by: 'user-scanner', document_id: 'doc-1' }, e1);
    assert.deepStrictEqual([nt.kind, nt.to.user_id, nt.to.role], ['closing_recorded', 'user-scanner', 'closing_packet_scanner']);
    assert.match(nt.subject, /^Closing recorded: 206 Sample Road \(settled 5\/13\/2031\)$/);
  });

  await check('Reese owns the packet item; Amanda keeps oversight; the stage and notice ride on the objective', async () => {
    const row = { id: 'doc-1', community_id: 'c1', recorded: true, today: '2031-11-26', notes: { kind: 'closing_packet', property_id: 'p1', property_address: '208 Sample Road', closing_date: '2031-09-22', checks: [] },
      receipts: [], closing: { proposal: { id: 'p', status: 'approved' }, authorization: null, capitalization: { status: 'prepared', run_id: 'r1' }, scanned_by: null } };
    const c = CP.evaluatePacket(row);
    assert.deepStrictEqual([c.action, c.accountable_persona, c.subject_refs.stage], ['track', 'reese', 'reconciled']);
    assert.ok(c.subject_refs.notice && c.subject_refs.notice.kind === 'closing_recorded');
    assert.match(c.next_action, /capitalization fee waits/);
    const done = CP.evaluatePacket({ ...row, closing: { ...row.closing, capitalization: { status: 'posted' } } });
    assert.deepStrictEqual([done.action, done.outcome], ['clear', 'resolved']);
    // Without closing facts the item behaves exactly as before.
    assert.strictEqual(CP.evaluatePacket({ ...row, closing: undefined }).action, 'clear');
    const db = fakeDb({ objectives: [{ subject_key: 'closing_packet:doc-1', status: 'open', title: 'Closing recorded: 208 Sample Road', next_action: 'x', accountable_persona: 'reese', subject_refs: { stage: 'executed' } }, { subject_key: 'ap_invoice:z', status: 'open', title: 'other' }] });
    assert.deepStrictEqual((await CC.outstandingClosings(db)).map((o) => [o.stage, o.accountable]), [['executed', 'reese']]);
  });

  await check('Kat splits one closing check by what each account owes, only as the check says', async () => {
    const chk = { check_number: '777', amount_cents: 102380, memo: 'HOA Dues; HOA Seller Balance; HOA Working Capital' };
    const plan = CC.planCheckAllocation({ check: chk, propertyId: 'lot-pre', documentId: 'doc-pre', sellerTenureId: 'ts', buyerTenureId: 'tb', sellerOpenCents: 10930, capitalizationCents: 60000 });
    assert.deepStrictEqual(plan.lines.map((l) => [l.tenure_id, l.funding_party, l.purpose, l.amount_cents]), [['ts', 'seller', 'assessment', 10930], ['tb', 'buyer', 'capitalization_fee', 60000], ['tb', 'buyer', 'assessment', 31450]]);
    assert.strictEqual(plan.lines.reduce((t, l) => t + l.amount_cents, 0), chk.amount_cents);
    assert.ok(plan.lines.every((l) => l.basis.length >= 10 && l.evidence_document_id === 'doc-pre'));
    // The memo does not mention the seller: a person decides.
    assert.strictEqual(CC.planCheckAllocation({ check: { ...chk, memo: 'Working capital' }, propertyId: 'l', documentId: 'd', sellerTenureId: 'ts', buyerTenureId: 'tb', sellerOpenCents: 500, capitalizationCents: 60000 }).single, true);
    // One account only (a resale's fee check): the single-receipt path, not a split.
    assert.strictEqual(CC.planCheckAllocation({ check: { check_number: '1', amount_cents: 60000, memo: 'Working capital' }, propertyId: 'l', documentId: 'd', sellerTenureId: 'ts', buyerTenureId: 'tb', sellerOpenCents: 0, capitalizationCents: 60000 }).single, true);
  });

  await check('Kat prepares the split only after the transfer, only once, and never for a check already in Check Receipts twice', async () => {
    const tables = () => ({
      homeowner_check_receipt_allocations: [], homeowner_check_receipts: [{ id: 'rc-1', community_id: CID, check_number: '777', amount_cents: 102380, status: 'scanned' }],
      homeowner_transactions: [{ tenure_id: 'ts', amount_cents: 10930, transaction_upload_batches: { status: 'committed' }, 'transaction_upload_batches.status': 'committed' }],
    });
    const facts = { document_id: 'doc-pre', community_id: CID, notes: JSON.parse(world().library_documents[0].extraction_notes), receipts: [{ id: 'rc-1', check_number: '777', amount_cents: 102380, status: 'scanned' }],
      proposal: { id: 'prop-pre', status: 'approved', seller_tenure_id: 'ts', buyer_tenure_id: 'tb' } };
    const CSmod = require('../lib/accounting/closing_statement');
    const orig = CSmod.loadCapitalization; CSmod.loadCapitalization = async () => ({ configured: true, amount_cents: 60000 });
    try {
      const r = await CC.prepareCheckAllocation(fakeDb(tables()), facts, { dryRun: true });
      assert.deepStrictEqual([r.status, r.lines.map((l) => l.amount_cents)], ['would_prepare', [10930, 60000, 31450]]);
      assert.strictEqual((await CC.prepareCheckAllocation(fakeDb(tables()), { ...facts, proposal: { ...facts.proposal, status: 'pending' } }, { dryRun: true })).status, 'not_applicable');
      const twin = tables(); twin.homeowner_check_receipts.push({ id: 'rc-2', community_id: CID, check_number: '777', amount_cents: 102380, status: 'matched' });
      assert.strictEqual((await CC.prepareCheckAllocation(fakeDb(twin), facts, { dryRun: true })).status, 'needs_person');
      const has = tables(); has.homeowner_check_receipt_allocations.push({ receipt_id: 'rc-1', status: 'prepared', line_no: 1 });
      assert.strictEqual((await CC.prepareCheckAllocation(fakeDb(has), facts, { dryRun: true })).status, 'already_prepared');
    } finally { CSmod.loadCapitalization = orig; }
  });

  await check('record-closing: the resale capitalization fee is PREPARED in Kat\'s queue (same item id and guards), never posted', async () => {
    const prepared = [];
    const R = { KAT: 'Kat', prepare: async (_s, a) => { prepared.push(a); return { run: { id: 'run-r' } }; } };
    const db = fakeDb({ journal_entries: [], homeowner_transactions: [], communities: [{ id: CID, name: 'Sample HOA' }], accounting_periods: [] });
    const CS = { loadCapitalization: async () => ({ configured: true, amount_cents: 60000 }) };
    const r = await P.prepareClosingCapitalization(db, { communityId: CID, proposalId: 'prop-r', propertyId: 'lot-r', address: '210 Sample Road', settlementDate: '2031-10-01', buyer: 'Buyer R', deps: { R, CS, cutover: async () => CUT } });
    assert.deepStrictEqual([r.status, r.item_id, r.posting_date], ['prepared', 'capfee-prop-r', '2031-10-01']);
    assert.match(prepared[0].items[0].evidence.basis, /^Resale of the lot/);
    assert.ok(!('approveAndPost' in R));
    // Already charged for this closing: no second fee.
    db.t.homeowner_transactions.push({ id: 'h', property_id: 'lot-r', txn_type: 'charge', description: 'Capitalization Fees - RE: Ownership Transfer', transaction_date: '2031-10-01' });
    assert.strictEqual((await P.prepareClosingCapitalization(db, { communityId: CID, proposalId: 'prop-r', propertyId: 'lot-r', settlementDate: '2031-10-01', deps: { R, CS, cutover: async () => CUT } })).status, 'already');
    // Settled before the cutover: dated the first open date.
    const r2 = await P.prepareClosingCapitalization(fakeDb({ journal_entries: [], homeowner_transactions: [], communities: [] }), { communityId: CID, proposalId: 'prop-q', propertyId: 'lot-q', settlementDate: '2031-05-01', deps: { R, CS, cutover: async () => CUT, firstOpenDate: async () => CUT } });
    assert.strictEqual(r2.posting_date, CUT);
    const api = fs.readFileSync(path.join(__dirname, '..', 'api', 'home_sales.js'), 'utf8');
    assert.ok(/TPKG\.prepareClosingCapitalization\(supabase/.test(api), 'record-closing prepares the fee');
    assert.ok(/SALE\.openClosingSale\(supabase/.test(api), 'record-closing opens its sale through the shared helper');
    assert.ok(/work_requests'\)\.onRecordsCompleted\(supabase, \{ closingDocumentIds/.test(api), 'record-closing tells the shared send gate');
    // The shared build verifies through advance() and sends its notice: the interface it relies on.
    const WR = fs.readFileSync(path.join(__dirname, '..', 'lib', 'team', 'work_requests.js'), 'utf8');
    assert.ok(/CC\.advance\(supabase, id\)/.test(WR) && typeof CC.advance === 'function');
  });

  await check('migration 592: the package approval adds the pre-cutover buyer share under exact checks; nothing else is accepted', () => {
    const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', '592_closing_package_pre_cutover_entries.sql'), 'utf8');
    assert.ok(/'\^capfee-'/.test(sql) && /'\^clospro-'/.test(sql));
    assert.ok(/ELSE RAISE EXCEPTION 'entry % is not a capitalization fee or a pre-cutover buyer share/.test(sql), 'any other entry is refused');
    assert.ok(/item->>'accounting_path'.*'package_entry'/.test(sql));
    assert.ok(/\(e->>'amount_cents'\) IS DISTINCT FROM \(item->>'capitalization_cents'\)/.test(sql), 'the fee is still checked to the cent');
    assert.ok(/\(e->>'amount_cents'\) IS DISTINCT FROM \(item->>'proration_entry_cents'\)/.test(sql));
    assert.ok(/st IS DISTINCT FROM 'approved'/.test(sql), 'the transfer must be completed');
    assert.ok(/^BEGIN;/m.test(sql) && /^COMMIT;/m.test(sql));
  });

  if (failures) { console.log(`${failures} failed`); process.exit(1); }
  console.log('all passed');
})();
