// Reese executes her ownership_transfer standing authority through a work tool, then completes the record
// (Ed 2026-11-29). The ACCEPTANCE SCENARIO in the test world, with invented data only (the repo is public):
// a resale closing notice is filed for one lot, Reese records the transfer under her own authority (no
// human login, no script), Kat posts the buyer's closing fee under her closing-package authority, the
// seller's portal access to the lot ends, the buyer is set up invite-pending (nothing sent), every step
// is in the audit trail under Reese's identity and authority, and a DUPLICATE closing document makes no
// second transfer, charge, fee, receipt, grant or audit event.
//   node tests/test_reese_closing_standing.js
const assert = require('assert');
const SA = require('../lib/authorization/standing');
const SALE = require('../lib/home_sales/closing_sale');
const IR = require('../lib/portal/invite_roster');
const FO = require('../lib/home_sales/transfer_followon');
const W = require('../lib/team/work_tools');
const C = require('../lib/team/capabilities');
const I = require('../lib/ar/monthly_interest');

let failures = 0;
async function check(name, fn) { try { await fn(); console.log('  ok  ' + name); } catch (e) { failures++; console.log('  FAIL ' + name + ': ' + (e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e)); } }

// ---- a small in-memory PostgREST ------------------------------------------------------
function fakeDb(tables, rpcs = {}) {
  const calls = []; let seq = 0;
  const uniques = { audit_events: ['idempotency_key'], portal_users: ['email'] };
  function q(table) {
    tables[table] = tables[table] || [];
    const filters = []; let one = null; let op = null; let payload = null; let opts = {}; let lim = null;
    const match = (r) => filters.every((f) => f(r));
    const api = {
      select() { return api; },
      eq(c, v) { filters.push((r) => r[c] === v); return api; },
      neq(c, v) { filters.push((r) => r[c] !== v); return api; },
      in(c, vs) { filters.push((r) => (vs || []).includes(r[c])); return api; },
      is(c, v) { filters.push((r) => (r[c] == null) === (v == null)); return api; },
      ilike(c, v) { const re = new RegExp('^' + String(v).replace(/[.*+?^${}()|[\]\\]/g, (m) => (m === '%' ? m : '\\' + m)).replace(/%/g, '.*') + '$', 'i'); filters.push((r) => re.test(String(r[c] || ''))); return api; },
      gte(c, v) { filters.push((r) => String(r[c]) >= String(v)); return api; },
      lte(c, v) { filters.push((r) => String(r[c]) <= String(v)); return api; },
      like(c, v) { const parts = String(v).split('%').filter(Boolean); filters.push((r) => { const s = String(r[c] || ''); let i = 0; return parts.every((p) => { const j = s.indexOf(p, i); if (j < 0) return false; i = j + p.length; return true; }); }); return api; },
      order() { return api; }, limit(n) { lim = n; return api; },
      insert(rows) { op = 'insert'; payload = rows; return api; },
      update(patch) { op = 'update'; payload = patch; return api; },
      upsert(rows, o = {}) { op = 'upsert'; payload = rows; opts = o; return api; },
      delete() { op = 'delete'; return api; },
      single() { one = 'single'; return api; }, maybeSingle() { one = 'maybe'; return api; },
      then(res, rej) {
        const t = tables[table];
        let result;
        if (op === 'insert') {
          const list = (Array.isArray(payload) ? payload : [payload]).map((r) => ({ id: r.id || `${table}-${++seq}`, created_at: new Date().toISOString(), ...r }));
          for (const r of list) for (const k of uniques[table] || []) if (r[k] != null && t.some((x) => x[k] === r[k])) return Promise.resolve({ data: null, error: { code: '23505', message: `duplicate key value violates unique constraint on ${table}.${k}` } }).then(res, rej);
          t.push(...list); result = list;
        } else if (op === 'update') { result = t.filter(match); result.forEach((r) => Object.assign(r, payload)); }
        else if (op === 'upsert') {
          const keys = String(opts.onConflict || 'id').split(','); result = [];
          for (const r of (Array.isArray(payload) ? payload : [payload])) {
            const ex = t.find((x) => keys.every((k) => x[k] === r[k]));
            if (ex) { if (!opts.ignoreDuplicates) Object.assign(ex, r); } else { const row = { id: `${table}-${++seq}`, ...r }; t.push(row); result.push(row); }
          }
        } else if (op === 'delete') { const keep = t.filter((r) => !match(r)); tables[table] = keep; result = []; }
        else { result = t.filter(match); if (lim != null) result = result.slice(0, lim); }
        if (one === 'single') return Promise.resolve(result.length === 1 ? { data: result[0], error: null } : { data: null, error: { message: `not one row (${result.length}) in ${table}` } }).then(res, rej);
        if (one === 'maybe') return Promise.resolve({ data: result[0] || null, error: null }).then(res, rej);
        return Promise.resolve({ data: result, error: null }).then(res, rej);
      },
    };
    return api;
  }
  return { tables, calls, from: q, rpc: async (name, args) => { calls.push([name, args]); return rpcs[name] ? rpcs[name](args, tables) : { data: {}, error: null }; } };
}

const CID = 'c0000000-0000-4000-8000-0000000000c1';
const AUTH_REESE = 'd0000000-0000-4000-8000-0000000000b1';
const AUTH_KAT = 'd0000000-0000-4000-8000-0000000000a1';
const FEES = { enabled: true, settings: { fees: [{ code: 'school_fund', label: 'School Fund', amount_cents: 5000, account_number: '4050', payable_by: 'buyer', applies_to: ['resale'] }] } };
const note = (o) => JSON.stringify({ kind: 'closing_packet', ...o });
const PACKET = (id) => ({ id, community_id: CID, category: 'scanned_mail', uploaded_at: '2026-11-18T15:00:00Z',
  extraction_notes: note({ property_id: 'lot-1', closing_date: '2026-11-17', seller_name: 'Sample Seller', buyer_name: 'Sample Buyer',
    checks: [{ check_number: '501', amount_cents: 5000, payee: 'Sample HOA', classification: 'ASSOCIATION_PAYMENT' }] }) });

// The test world: lot 1 (account "T-0001") owned by Sample Seller, who has a portal account with the lot;
// the 11/17 resale closing notice is on file. Synthetic stand-in for the Canyon Gate acceptance case.
function world() {
  return {
    communities: [{ id: CID, name: 'Sample HOA', slug: 'sample-hoa' }],
    properties: [{ id: 'lot-1', community_id: CID, street_address: '100 Sample Court', trusted_account_number: 'T-0001', excluded_at: null }],
    contacts: [{ id: 'ct-seller', full_name: 'Sample Seller', primary_email: 'seller@example.test' }],
    ownership_tenures: [{ id: 'ten-1', property_id: 'lot-1', kind: 'owner', end_date: null, start_date: '2020-01-01', origin: 'import' }],
    property_ownerships: [{ id: 'po-1', property_id: 'lot-1', tenure_id: 'ten-1', contact_id: 'ct-seller', is_primary: true, start_date: '2020-01-01', end_date: null, contacts: { full_name: 'Sample Seller' } }],
    v_current_property_owners: [{ property_id: 'lot-1', community_id: CID, street_address: '100 Sample Court', owner_contact_id: 'ct-seller', owner_name: 'Sample Seller', owner_email: 'seller@example.test', tenure_id: 'ten-1' }],
    library_documents: [PACKET('doc-notice-1')],
    ownership_change_proposals: [],
    portal_users: [{ id: 'pu-seller', email: 'seller@example.test', contact_id: 'ct-seller', status: 'active', invited_by: null }],
    portal_user_properties: [{ id: 'pup-1', portal_user_id: 'pu-seller', property_id: 'lot-1', revoked_at: null }],
    portal_audit_log: [], audit_events: [], authorization_events: [], objectives: [], objective_events: [], home_sales: [], homeowner_check_receipts: [],
    v_current_owner_ledger: [{ id: 'h1', property_id: 'lot-1' }],
    community_accounting_automation: [{ community_id: CID, process: 'closing_fees', ...FEES }],
    journal_entries: [], homeowner_transactions: [], accounting_runs: [],
    delegated_authorities: [
      { id: AUTH_REESE, persona: 'reese', action_class: 'ownership_transfer', version: 1, executes: true, scope_all_communities: true, scope_community_ids: [], per_transaction_cents: null, per_day_cents: null, conditions: { requires_settlement_document: true, requires_validation: true, max_transfers_per_package: 25 }, revoked_at: null, superseded_at: null },
      { id: AUTH_KAT, persona: 'kat', action_class: 'closing_package_accounting', version: 1, executes: true, scope_all_communities: true, scope_community_ids: [], per_transaction_cents: 2500000, per_day_cents: 10000000, conditions: {}, revoked_at: null, superseded_at: null },
    ],
    _ledger: [{ id: 'h1', tenure_id: 'ten-1', property_id: 'lot-1', transaction_date: '2026-07-31', txn_type: 'balance_brought_forward', charge_category: 'assessment', amount_cents: 0, description: 'Opening balance' }],
  };
}
// approve_ownership_proposal as the database does it (migration 459/460), in miniature: the seller's tenure and
// ownership end the day before settlement; the buyer is a new contact, ownership and tenure; approved ONCE.
const prevDay = (d) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() - 1); return x.toISOString().slice(0, 10); };
const RPCS = {
  closing_package_resale_supported: () => ({ data: true, error: null }),
  approve_ownership_proposal: (a, t) => {
    const p = t.ownership_change_proposals.find((x) => x.id === a.p_proposal_id);
    if (!p || p.status !== 'pending') return { data: null, error: { message: `proposal is already ${p && p.status}; a transfer is approved once` } };
    const cur = t.ownership_tenures.find((x) => x.property_id === p.property_id && x.end_date == null);
    if (cur.start_date && a.p_settlement_date <= cur.start_date) return { data: null, error: { message: 'seller_changed: the seller on this proposal is no longer the current owner' } };
    cur.end_date = prevDay(a.p_settlement_date);
    t.property_ownerships.filter((o) => o.property_id === p.property_id && o.end_date == null).forEach((o) => { o.end_date = prevDay(a.p_settlement_date); });
    t.contacts.push({ id: 'ct-buyer', full_name: p.proposed_owner_name, primary_email: 'buyer@example.test' });
    t.ownership_tenures.push({ id: 'ten-2', property_id: p.property_id, kind: 'owner', start_date: a.p_settlement_date, end_date: null, origin: 'transfer' });
    t.property_ownerships.push({ id: 'po-2', property_id: p.property_id, tenure_id: 'ten-2', contact_id: 'ct-buyer', is_primary: true, start_date: a.p_settlement_date, end_date: null, contacts: { full_name: p.proposed_owner_name } });
    t.v_current_property_owners = [{ property_id: p.property_id, community_id: CID, street_address: '100 Sample Court', owner_contact_id: 'ct-buyer', owner_name: p.proposed_owner_name, owner_email: 'buyer@example.test', tenure_id: 'ten-2' }];
    p.status = 'approved';
    return { data: { status: 'approved' }, error: null };
  },
};
// The transfer package's own engines, as the resale tests use them (no proration; the interest engine with no policy).
function txDeps(w, posted) {
  return {
    cutover: async () => '2026-08-01', today: '2026-11-29',
    CS: { loadCapitalization: async () => ({ configured: true, amount_cents: 30000 }) },
    TP: { gateTransferProration: async () => ({ proceed: true, plan: { applies: false } }), afterTransfer: async () => null },
    resaleContext: async () => ({ I, settings: null, today: '2026-11-29', inp: { rows: w._ledger, collections: [], enforcement: [], plans: [] } }),
    R: { KAT: 'Kat', prepare: async (_s, a) => { posted.prepared.push(a); const id = `run-${posted.prepared.length}`; w.accounting_runs.push({ id, status: 'prepared', result: null }); return { run: { id, preview: { items: a.items.map((i) => ({ id: i.id })) } } }; },
      approveAndPost: async (_s, a) => { posted.approved.push(a); const r = w.accounting_runs.find((x) => x.id === a.run_id); r.status = 'posted'; r.result = { posted: a.include.map((id) => ({ id })) };
        for (const id of a.include) w.journal_entries.push({ id: `je-${id}`, source_reference: `KATJE:${CID}:${id}`, status: 'posted' });
        const pr = posted.prepared[posted.prepared.length - 1];
        for (const it of pr.items.filter((i) => a.include.includes(i.id))) w.homeowner_transactions.push({ id: `ht-${it.id}`, property_id: it.homeowner.property_id, txn_type: 'charge', description: it.description, transaction_date: it.posting_date, amount_cents: it.lines[0].debit_cents });
        return {}; } },
    advance: async () => ({}), onRecordsCompleted: async () => ({}),
  };
}
const followonDeps = (w) => ({ inviteRoster: { ...IR, loadInviteRoster: async (_s, cid, opts) => ({ community: w.communities[0], roster: IR.buildRoster(w.v_current_property_owners.filter((r) => r.community_id === cid), w.portal_users, opts) }) } });
const toolCtx = (db, w, posted, extra = {}) => ({ supabase: db, persona: 'reese', principal: null, dryRun: false,
  deps: { standingCtx: { deps: txDeps(w, posted), followonDeps: followonDeps(w) } }, ...extra });
// communityFor resolves through lib/lookups with the principal; the test resolves the one association directly.
const lookups = require('../lib/lookups');
const realResolve = lookups.resolveCommunity;
lookups.resolveCommunity = async (_p, c) => ({ community: c === CID || c === 'Sample HOA' ? { id: CID, name: 'Sample HOA' } : null });

(async () => {
  console.log('Reese: closing package under standing authority, with the follow-on');

  await check('the record_closing_package tool is Reese\'s; Amanda, Reese and Claire carry the record tools', async () => {
    assert.deepStrictEqual(C.PROFILES.reese.work_tools, ['update_mailing_address', 'update_contact_method', 'record_closing_package']);
    for (const p of ['amanda', 'claire']) { assert.ok(C.PROFILES[p].work_tools.includes('update_mailing_address') && C.PROFILES[p].work_tools.includes('update_contact_method')); assert.ok(!C.PROFILES[p].work_tools.includes('record_closing_package')); }
    for (const p of ['kat', 'emma', 'annie', 'miranda', 'paige']) assert.ok(!(C.PROFILES[p].work_tools || []).some((t) => ['update_mailing_address', 'update_contact_method', 'record_closing_package'].includes(t)), p);
    const w = world(); const db = fakeDb(w, RPCS);
    const r = await W.runWorkTool('record_closing_package', toolCtx(db, w, { prepared: [], approved: [] }, { persona: 'amanda' }), { community: CID });
    assert.strictEqual(r.error, 'not_in_lane');
  });

  // ---- ACCEPTANCE: closing notice -> completed record ----------------------------------------
  const w = world(); const db = fakeDb(w, RPCS); const posted = { prepared: [], approved: [] };
  await check('intake (the ingestion builder\'s side, here the existing packet path): the notice becomes ONE pending transfer', async () => {
    const r = await SALE.proposeFromPacket(db, { documentId: 'doc-notice-1' });
    assert.strictEqual(r.action, 'created', JSON.stringify(r));
    // the same notice again: no second proposal
    assert.strictEqual((await SALE.proposeFromPacket(db, { documentId: 'doc-notice-1' })).action, 'already');
    assert.strictEqual(w.ownership_change_proposals.filter((p) => p.status === 'pending').length, 1);
    const p = w.ownership_change_proposals[0];
    assert.deepStrictEqual([p.effective_start_date, p.property_id, p.proposed_owner_name], ['2026-11-17', 'lot-1', 'Sample Buyer']);
  });

  await check('a dry run decides without writing anything', async () => {
    const before = JSON.stringify(w);
    const r = await W.runWorkTool('record_closing_package', toolCtx(db, w, posted, { dryRun: true }), { community: CID });
    assert.ok(r.ok && r.dry_run && /^execute/.test(r.would), JSON.stringify(r));
    assert.strictEqual(JSON.stringify(w), before);
  });

  let first;
  await check('Reese records the transfer under her own standing authority (no human, no script)', async () => {
    first = await W.runWorkTool('record_closing_package', toolCtx(db, w, posted), { community: CID });
    assert.ok(first.ok && first.executed && first.standing_authority, JSON.stringify(first));
    const tr = db.calls.filter((c) => c[0] === 'approve_ownership_proposal');
    assert.strictEqual(tr.length, 1);
    assert.match(tr[0][1].p_reviewed_by, /^Reese \(AI resale and closings\) under standing authority d0000000-0000-4000-8000-0000000000b1/);
    assert.ok(!/@/.test(tr[0][1].p_reviewed_by), 'never a person');
    assert.strictEqual(tr[0][1].p_settlement_date, '2026-11-17');
    assert.ok(w.home_sales.some((s) => s.source_document_id === 'doc-notice-1'), 'recorded in Home Sales from the notice');
  });

  await check('accounting: the seller/buyer split is the transfer\'s; Kat posts the capitalization and the configured transfer fee on the buyer under HER authority', async () => {
    assert.strictEqual(posted.prepared.length, 1);
    assert.deepStrictEqual(posted.prepared[0].items.map((i) => i.id).sort(), ['capfee-' + w.ownership_change_proposals[0].id, 'closfee-' + w.ownership_change_proposals[0].id + '-school_fund'].sort());
    assert.deepStrictEqual(posted.approved[0].approval.channel, 'standing_authority');
    assert.strictEqual(posted.approved[0].approval.authority_id, AUTH_KAT);
    assert.strictEqual(posted.approved[0].approval.persona, 'kat');
    assert.strictEqual(first.result.capitalization_status, 'posted');
  });

  await check('portal: the seller\'s access to THIS lot ends (account kept); the buyer is set up invite-pending and nothing is sent', async () => {
    const g = w.portal_user_properties.find((x) => x.portal_user_id === 'pu-seller');
    assert.ok(g.revoked_at && /^ai-team:reese \(standing authority /.test(g.revoked_by));
    assert.strictEqual(w.portal_users.find((u) => u.id === 'pu-seller').status, 'active');
    const buyer = w.portal_users.find((u) => u.contact_id === 'ct-buyer');
    assert.ok(buyer && buyer.status === 'invited' && buyer.invited_by === IR.SILENT_CREATE_MARK, JSON.stringify(buyer));
    assert.ok(w.portal_user_properties.some((x) => x.portal_user_id === buyer.id && x.property_id === 'lot-1' && !x.revoked_at));
    assert.ok(w.portal_audit_log.some((x) => x.action === 'user_invited' && /email=not_sent/.test(x.notes)));
    assert.ok(!w.portal_audit_log.some((x) => /magic|sent=1|email=sent/.test(String(x.notes))));
  });

  await check('audit: every step is an AI event under Reese\'s identity and authority, never an employee', async () => {
    const acts = w.audit_events.map((e) => e.action).sort();
    assert.deepStrictEqual(acts, ['ownership_transfer.recorded', 'portal.buyer_invite_pending', 'portal.seller_access_revoked']);
    for (const e of w.audit_events) { assert.strictEqual(e.actor_user_id, null); assert.strictEqual(e.actor_persona, 'reese'); assert.strictEqual(e.delegated_authority_id, AUTH_REESE); assert.ok(e.idempotency_key && e.reason); }
    const ev = w.authorization_events.find((e) => e.event === 'executed');
    assert.ok(ev && ev.executed_by === 'ai-team:reese' && ev.delegated_authority_id === AUTH_REESE && ev.action_type === 'ownership_transfer', JSON.stringify(w.authorization_events));
  });

  await check('a clean closing leaves nothing in Reese\'s queue', async () => {
    assert.strictEqual(w.objectives.filter((o) => String(o.subject_key).startsWith('reese_closing_followup:')).length, 0, JSON.stringify(w.objectives));
    assert.deepStrictEqual(first.result.followon.map((f) => [f.revoked, f.buyer_invite_pending, f.exceptions.length]), [[1, 1, 0]]);
  });

  await check('DUPLICATE closing document: a second copy of the notice makes no second transfer, charge, fee, receipt, grant or audit event', async () => {
    const snapshot = { je: w.journal_entries.length, ht: w.homeowner_transactions.length, runs: w.accounting_runs.length, pu: w.portal_users.length, pup: w.portal_user_properties.length, ae: w.audit_events.length, hs: w.home_sales.length, rc: w.homeowner_check_receipts.length };
    w.library_documents.push(PACKET('doc-notice-2'));
    // the intake side: a second proposal for the same lot and date (the worst case the ingestion could produce)
    w.ownership_change_proposals.push({ id: 'prop-dup', community_id: CID, status: 'pending', property_id: 'lot-1', proposed_owner_name: 'Sample Buyer', effective_start_date: '2026-11-17', created_at: '2026-11-29T00:00:00Z', properties: { street_address: '100 Sample Court' } });
    const again = await W.runWorkTool('record_closing_package', toolCtx(db, w, posted), { community: CID });
    assert.ok(!again.executed, JSON.stringify(again));
    assert.strictEqual(db.calls.filter((c) => c[0] === 'approve_ownership_proposal').length, 1, 'still one transfer');
    assert.deepStrictEqual({ je: w.journal_entries.length, ht: w.homeowner_transactions.length, runs: w.accounting_runs.length, pu: w.portal_users.length, pup: w.portal_user_properties.length, ae: w.audit_events.length, hs: w.home_sales.length, rc: w.homeowner_check_receipts.length }, snapshot);
    assert.strictEqual(posted.prepared.length, 1, 'no second charges run');
  });

  await check('the package excludes a duplicate proposal (same lot and settlement date) with the reason', async () => {
    const TP = require('../lib/home_sales/transfer_package');
    const w2 = world(); w2.library_documents = [];
    w2.ownership_change_proposals = [
      { id: 'p1', community_id: CID, status: 'pending', property_id: 'lot-1', proposed_owner_name: 'Sample Buyer', effective_start_date: '2026-11-17', properties: { street_address: '100 Sample Court' } },
      { id: 'p2', community_id: CID, status: 'pending', property_id: 'lot-1', proposed_owner_name: 'Sample Buyer', effective_start_date: '2026-11-17', properties: { street_address: '100 Sample Court' } },
    ];
    const pkg = await TP.buildPackage(fakeDb(w2, RPCS), { communityId: CID, deps: txDeps(w2, { prepared: [], approved: [] }) });
    const why = Object.fromEntries(pkg.excluded.map((x) => [x.proposal_id, x.reason]));
    assert.match(why.p2, /^duplicate: transfer p1 /);
    assert.ok(!pkg.rows.some((r) => r.proposal_id === 'p2'));
    w2.ownership_change_proposals[0].status = 'approved';
    const pkg2 = await TP.buildPackage(fakeDb(w2, RPCS), { communityId: CID, deps: txDeps(w2, { prepared: [], approved: [] }) });
    assert.match(pkg2.excluded.find((x) => x.proposal_id === 'p2').reason, /already approved/);
  });

  // ---- the follow-on on its own -------------------------------------------------------------
  await check('follow-on: a seller balance, a fee not posted and a buyer with no email go to Reese\'s queue; nothing is sent', async () => {
    const w3 = world();
    w3.contacts.push({ id: 'ct-b2', full_name: 'Buyer Two', primary_email: null });
    w3.property_ownerships[0].end_date = '2026-11-16';
    w3.property_ownerships.push({ id: 'po-b2', property_id: 'lot-1', contact_id: 'ct-b2', is_primary: true, start_date: '2026-11-17', end_date: null });
    w3.v_current_property_owners = [{ property_id: 'lot-1', community_id: CID, street_address: '100 Sample Court', owner_contact_id: 'ct-b2', owner_name: 'Buyer Two', owner_email: null }];
    const db3 = fakeDb(w3);
    const row = { proposal_id: 'p9', property_id: 'lot-1', address: '100 Sample Court', settlement_date: '2026-11-17', settlement: { expected_seller_cents: 12345, expected_buyer_cents: 0, interest_held: [] } };
    const out = await FO.afterTransfers(db3, { communityId: CID, rows: [row], results: [{ proposal_id: 'p9', transferred: true, settlement_date: '2026-11-17', path: 'resale' }], authority: { id: AUTH_REESE }, capitalization: { error: 'period closed' }, deps: followonDeps(w3) });
    const ex = out[0].exceptions.join(' | ');
    assert.match(ex, /former owner still owes \$123\.45/);
    assert.match(ex, /not posted: period closed/);
    assert.match(ex, /buyer portal not set up: no email/);
    const obj = w3.objectives.find((o) => o.subject_key === 'reese_closing_followup:p9');
    assert.ok(obj && obj.owner_persona === 'reese' && obj.accountable_persona === 'reese', JSON.stringify(w3.objectives));
    assert.strictEqual(w3.portal_users.filter((u) => u.contact_id === 'ct-b2').length, 0);
    // run again: the same queue item, no second audit event or revocation
    const n = w3.audit_events.length;
    await FO.afterTransfers(db3, { communityId: CID, rows: [row], results: [{ proposal_id: 'p9', transferred: true, settlement_date: '2026-11-17', path: 'resale' }], authority: { id: AUTH_REESE }, capitalization: { error: 'period closed' }, deps: followonDeps(w3) });
    assert.strictEqual(w3.objectives.filter((o) => o.subject_key === 'reese_closing_followup:p9').length, 1);
    assert.strictEqual(w3.audit_events.length, n);
  });

  await check('follow-on: a buyer who already has a portal account gets the lot added (a revoked grant stays revoked)', async () => {
    const w4 = world();
    w4.property_ownerships[0].end_date = '2026-11-16';
    w4.contacts.push({ id: 'ct-b3', full_name: 'Buyer Three', primary_email: 'b3@example.test' });
    w4.property_ownerships.push({ id: 'po-b3', property_id: 'lot-1', contact_id: 'ct-b3', is_primary: true, start_date: '2026-11-17', end_date: null });
    w4.v_current_property_owners = [{ property_id: 'lot-1', community_id: CID, street_address: '100 Sample Court', owner_contact_id: 'ct-b3', owner_name: 'Buyer Three', owner_email: 'b3@example.test' }];
    w4.portal_users.push({ id: 'pu-b3', email: 'b3@example.test', contact_id: 'ct-b3', status: 'active', invited_by: null, first_login_at: '2026-01-01' });
    const out = await FO.afterTransfers(fakeDb(w4), { communityId: CID, rows: [{ proposal_id: 'p10', property_id: 'lot-1' }], results: [{ proposal_id: 'p10', transferred: true, settlement_date: '2026-11-17' }], authority: { id: AUTH_REESE }, deps: followonDeps(w4) });
    assert.deepStrictEqual(out[0].buyer_granted.map((g) => g.portal_user_id), ['pu-b3']);
    assert.ok(w4.portal_user_properties.some((x) => x.portal_user_id === 'pu-b3' && x.property_id === 'lot-1'));
    assert.ok(w4.audit_events.some((e) => e.action === 'portal.buyer_lot_granted'));
  });

  await check('follow-on: a failed transfer is queued for Reese; nothing else happens for it', async () => {
    const w5 = world();
    const out = await FO.afterTransfers(fakeDb(w5), { communityId: CID, rows: [], results: [{ proposal_id: 'p11', transferred: false, error: 'seller changed', settlement_date: '2026-11-17' }], authority: { id: AUTH_REESE }, deps: followonDeps(w5) });
    assert.match(out[0].exceptions[0], /not recorded: seller changed/);
    assert.strictEqual(w5.portal_user_properties.find((x) => x.portal_user_id === 'pu-seller').revoked_at, null);
    assert.strictEqual(w5.audit_events.length, 0);
  });

  await check('follow-on needs Reese\'s authority', async () => {
    await assert.rejects(FO.afterTransfers(fakeDb(world()), { communityId: CID, results: [], authority: null }), (e) => e.code === 'approval_required');
  });

  await check('without an active ownership_transfer authority the tool records nothing', async () => {
    const w6 = world(); w6.delegated_authorities = w6.delegated_authorities.filter((a) => a.persona !== 'reese');
    w6.ownership_change_proposals.push({ id: 'p12', community_id: CID, status: 'pending', property_id: 'lot-1', proposed_owner_name: 'Sample Buyer', effective_start_date: '2026-11-17', properties: { street_address: '100 Sample Court' } });
    const db6 = fakeDb(w6, RPCS);
    const r = await W.runWorkTool('record_closing_package', toolCtx(db6, w6, { prepared: [], approved: [] }), { community: CID });
    assert.ok(r.escalated && !r.executed, JSON.stringify(r));
    assert.strictEqual(db6.calls.filter((c) => c[0] === 'approve_ownership_proposal').length, 0);
    assert.ok(w6.objectives.some((o) => o.subject_key === `reese_closing_package:${CID}` && o.owner_persona === 'reese'));
  });

  lookups.resolveCommunity = realResolve;
  console.log(failures ? `\n${failures} failed` : '\nall passed');
  process.exit(failures ? 1 : 0);
})();
