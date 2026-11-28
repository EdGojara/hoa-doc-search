// ============================================================================
// tests/test_legal_prior_billing.js  (Ed 2026-11-28, migration 589)
// ----------------------------------------------------------------------------
// The prior billing control on Legal Review bill-backs (lib/legal/prior_billing.js
// wired into lib/legal/treatment.js approveTreatment). Synthetic fixtures only.
//
//   - an exact prior trustEd posting of the same invoice number to the property
//   - a legacy charge carrying the invoice number (reverted legacy import row,
//     and the conversion's stored source facts)
//   - a legacy legal charge of the same amount with no invoice number
//   - a pre-cutover invoice with no match: verification required, then posts
//   - legacy history unavailable for a pre-cutover invoice: never "not billed"
//   - a post-cutover invoice with no prior billing: posts normally, no record
//   - a detector error: verification required, then posts
//   - a confirmation needs confirmed + reason + the current evidence fingerprint;
//     it is recorded (who, when, reason, evidence); before migration 589 a
//     flagged invoice is refused (409), never posted unrecorded
//   - the invoice's own charge and a reversed bill-back are never cited
// ============================================================================
const assert = require('assert');
const T = require('../lib/legal/treatment');
const PB = require('../lib/legal/prior_billing');

let pass = 0, fail = 0;
const pending = [];
function t(name, fn) { pending.push([name, fn]); }

// ---- in-memory Supabase ----------------------------------------------------
function fakeDb(seed) {
  const db = { tables: JSON.parse(JSON.stringify(seed)), seq: 0, missing: new Set(), failSelect: null };
  const id = (p) => `${p}-${++db.seq}`;
  const get = (row, k) => {
    const m = /^(\w+)->>(\w+)$/.exec(k);
    if (m) return row[m[1]] && row[m[1]][m[2]] != null ? String(row[m[1]][m[2]]) : null;
    return row[k];
  };
  const rowsOf = (tb) => (db.tables[tb] = db.tables[tb] || []);
  db.from = (table) => {
    const st = { op: 'select', filters: [], payload: null, one: false, maybe: false, head: false, returning: false };
    const match = (r) => st.filters.every((f) => f(r));
    const b = {
      select(_c, o) { if (o && o.head) st.head = true; if (st.op !== 'select') st.returning = true; return b; },
      insert(p) { st.op = 'insert'; st.payload = p; return b; },
      update(p) { st.op = 'update'; st.payload = p; return b; },
      eq(k, v) { st.filters.push((r) => get(r, k) === v || (typeof v !== 'string' && get(r, k) == v)); return b; },
      is(k, v) { st.filters.push((r) => (get(r, k) == null) === (v === null)); return b; },
      in(k, vs) { st.filters.push((r) => vs.includes(get(r, k))); return b; },
      like(k, p) { const pre = p.replace(/%$/, ''); st.filters.push((r) => String(get(r, k) || '').startsWith(pre)); return b; },
      ilike(k, p) { const sub = String(p).replace(/%/g, '').toLowerCase(); st.filters.push((r) => String(get(r, k) || '').toLowerCase().includes(sub)); return b; },
      order() { return b; }, limit() { return b; }, range() { return b; },
      single() { st.one = true; return b; }, maybeSingle() { st.maybe = true; return b; },
      then(res, rej) { return Promise.resolve(run()).then(res, rej); },
    };
    function run() {
      if (db.missing.has(table)) return { data: null, error: { code: 'PGRST205', message: `Could not find the table 'public.${table}' in the schema cache` } };
      if (st.op === 'select' && db.failSelect && db.failSelect(table)) return { data: null, error: { message: 'statement timeout' } };
      if (st.op === 'insert') {
        const row = Object.assign({ id: id(table), created_at: new Date(Date.now() + db.seq).toISOString(), confirmed_at: table === PB.VERIFICATION_TABLE ? new Date().toISOString() : undefined }, st.payload);
        rowsOf(table).push(row);
        return { data: st.one || st.maybe ? row : [row], error: null };
      }
      if (st.op === 'update') { const hit = rowsOf(table).filter(match); hit.forEach((r) => Object.assign(r, st.payload)); return { data: st.returning ? hit : null, error: null }; }
      const hit = rowsOf(table).filter(match);
      if (st.head) return { data: null, count: hit.length, error: null };
      if (st.one) return hit.length === 1 ? { data: hit[0], error: null } : { data: null, error: { message: 'not single' } };
      if (st.maybe) return { data: hit[0] || null, error: null };
      return { data: hit, error: null };
    }
    return b;
  };
  db.rpc = async (fn, a) => {
    const reviews = rowsOf('legal_invoice_reviews');
    const postings = rowsOf('legal_invoice_postings');
    if (fn === 'legal_review_approve') {
      const r = reviews.find((x) => x.ap_invoice_id === a.p_ap_invoice_id);
      if (r.revision !== a.p_base_revision) return { data: { ok: false, error: 'stale' }, error: null };
      if (r.status === 'approved') return { data: { ok: true, already: true }, error: null };
      Object.assign(r, { status: 'approved', approved_by: a.p_actor, approved_at: new Date().toISOString() });
      for (const p of a.p_postings) postings.push(Object.assign({ id: id('post'), review_id: r.id, ap_invoice_id: a.p_ap_invoice_id, community_id: r.community_id, review_revision: r.revision, status: 'pending', claim_token: null, claimed_at: null,
        item_id: (rowsOf('legal_invoice_allocations').find((x) => x.id === p.allocation_id) || {}).item_id || null }, p));
      rowsOf('legal_invoice_review_events').push({ review_id: r.id, action: 'treatment_approved', actor: a.p_actor, summary: a.p_summary });
      return { data: { ok: true }, error: null };
    }
    if (fn === 'legal_posting_claim') {
      const p = postings.find((x) => x.id === a.p_posting_id && x.status === a.p_from_status);
      if (!p) return { data: false, error: null };
      Object.assign(p, { claim_token: a.p_token, claimed_at: new Date().toISOString() });
      return { data: true, error: null };
    }
    throw new Error('unexpected rpc ' + fn);
  };
  return db;
}

// ---- a synthetic community and invoice ---------------------------------------
const C = 'comm-x', INV = 'inv-x', LINE = 'line-x', REV = 'rev-x', P1 = 'prop-1', ACCT = '900001';
const OPEN = { closedThrough: async () => null, openPeriod: async () => ({ id: 'per' }) };
const seed = () => ({
  chart_of_accounts: [
    { id: 'a1300', community_id: C, account_number: '1300', account_name: 'Accounts Receivable', is_active: true },
    { id: 'a5870', community_id: C, account_number: '5870', account_name: 'Legal Fees - Collections', is_active: true },
    { id: 'a2000', community_id: C, account_number: '2000', account_name: 'Accounts Payable', is_active: true },
  ],
  communities: [{ id: C, gl_cutover_date: '2026-08-01' }],
  ap_invoices: [{ id: INV, community_id: C, vendor_invoice_number: 'TX-90001', posting_journal_entry_id: 'je-accrual' }],
  ap_invoice_lines: [{ id: LINE, invoice_id: INV, gl_account_id: 'a5870' }],
  journal_entries: [{ id: 'je-accrual', posting_date: '2026-09-20', status: 'posted', reference: 'AP-X' }],
  ownership_tenures: [{ id: 'ten-1', property_id: P1, kind: 'owner', end_date: null, vantaca_account_id: ACCT }],
  legal_invoice_reviews: [{ id: REV, ap_invoice_id: INV, community_id: C, status: 'draft', revision: 2 }],
  legal_invoice_allocations: [], legal_invoice_review_events: [], legal_invoice_postings: [],
  homeowner_transactions: [], transaction_upload_batches: [],
  onboarding_source_fact_sets: [], onboarding_source_facts: [], conversion_batches: [], conversion_staged_rows: [],
  [PB.VERIFICATION_TABLE]: [],
});
function invoice({ number = 'TX-90001', date = '2026-09-15', cents = 4200 } = {}) {
  const alloc = { id: 'al-1', amount_cents: cents, classification: 'homeowner_recoverable', property_id: P1, tenure_id: 'ten-1', tenure_match: 'current', confidence: 'high',
    charge_category: 'attorney_fee', bankruptcy_stop: false, suggested: true, evidence: [], note: null };
  return {
    invoice: { id: INV, community_id: C, vendor: 'Synthetic Law, P.C.', invoice_number: number, invoice_date: date, total_cents: cents, accrued: true },
    invoiceNumber: number,
    lines: [{ id: LINE, line_number: 1, description: 'Legal services', amount_cents: cents }],
    saved: { review: { id: REV, revision: 2, status: 'draft' }, items: [{ id: 'it-1', source_line_ids: [LINE], source_text: null, matter_ref: 'm1', amount_cents: cents, allocations: [alloc] }] },
    readOnly: null, extraction: null, extractionUse: { ok: false },
  };
}
function setup(over = {}, mutate) {
  const db = fakeDb(seed());
  if (mutate) mutate(db);
  const d = invoice(over);
  for (const it of d.saved.items) for (const a of it.allocations) db.tables.legal_invoice_allocations.push(Object.assign({ item_id: it.id, review_id: REV, revision: 2, is_active: true, legal_invoice_items: { matter_ref: it.matter_ref, source_text: null } }, a));
  const calls = { je: [], charge: [] };
  const deps = {
    periods: OPEN,
    postJE: async (o) => { calls.je.push(o); const e = { id: 'je-' + calls.je.length, source_module: o.source_module, source_reference: o.source_reference, status: 'posted' }; db.tables.journal_entries.push(e); return { entry: e }; },
    postCharge: async (_s, o) => { calls.charge.push(o); const row = { id: 'ht-new-' + calls.charge.length, community_id: o.communityId, property_id: o.propertyId, txn_type: 'charge', amount_cents: o.amountCents, transaction_date: o.transactionDate, description: o.description, raw_row_jsonb: o.raw }; db.tables.homeowner_transactions.push(row); return { chargeId: row.id }; },
  };
  return { db, d, calls, deps };
}
const approve = (s, extra) => T.approveTreatment(s.db, s.d, Object.assign({ actor: 'owner@example.test', actorUserId: 'u-owner', baseRevision: 2, deps: s.deps }, extra || {}));
const confirm = (check, reason = 'Checked the owner ledger and the legacy history; this invoice was not billed before.') => ({ priorBillingConfirmation: { confirmed: true, reason, fingerprint: check.fingerprint } });
const owners = [{ kind: 'homeowner_chargeback', property_id: P1, amount_cents: 4200 }];
const codes = (c) => c.reasons.map((r) => r.code).sort();

// ---- (a) an exact prior trustEd posting -----------------------------------------
t('exact prior Legal Review posting of the same invoice number to the property requires verification, then posts', async () => {
  const s = setup({}, (db) => {
    db.tables.ap_invoices.push({ id: 'inv-dup', community_id: C, vendor_invoice_number: 'TX-90001' });
    db.tables.legal_invoice_postings.push({ id: 'post-old', ap_invoice_id: 'inv-dup', property_id: P1, kind: 'homeowner_chargeback', amount_cents: 4200, status: 'posted', posting_date: '2026-08-20' });
  });
  const check = await PB.checkInvoice(s.db, s.d, owners);
  assert.strictEqual(check.status, 'verify');
  assert.deepStrictEqual(codes(check), ['trusted_posting']);
  assert.strictEqual(check.findings[0].id, 'post-old');

  const first = await approve(s);
  assert.strictEqual(first.ok, false); assert.strictEqual(first.error, 'prior_billing_unverified');
  assert.strictEqual(T.approveHttpStatus(first), 409, 'the server refuses with 409');
  assert.ok(first.prior_billing && first.prior_billing.findings.length, 'the 409 carries the evidence');
  assert.strictEqual(s.calls.charge.length, 0); assert.strictEqual(s.db.tables.legal_invoice_reviews[0].status, 'draft', 'nothing locked');

  const ok = await approve(s, confirm(first.prior_billing));
  assert.ok(ok.ok, JSON.stringify(ok));
  assert.strictEqual(s.calls.charge.length, 1, 'a confirmed charge posts');
  const v = s.db.tables[PB.VERIFICATION_TABLE];
  assert.strictEqual(v.length, 1);
  assert.strictEqual(v[0].confirmed_by, 'owner@example.test'); assert.strictEqual(v[0].confirmed_by_user_id, 'u-owner');
  assert.ok(v[0].confirmed_at); assert.ok(/legacy history/.test(v[0].reason));
  assert.strictEqual(v[0].evidence_fingerprint, first.prior_billing.fingerprint);
  assert.strictEqual(v[0].evidence.findings[0].id, 'post-old', 'evidence snapshot recorded');
  assert.strictEqual(v[0].review_revision, 2); assert.deepStrictEqual(v[0].property_ids, [P1]);
  const ev = s.db.tables.legal_invoice_review_events.find((e) => e.action === 'treatment_approved');
  assert.strictEqual(ev.summary.prior_billing.verification_id, v[0].id, 'the approval names the confirmation');
});
t('a ledger charge carrying the invoice number after the cutover is a trustEd charge finding', async () => {
  const s = setup({}, (db) => {
    db.tables.transaction_upload_batches.push({ id: 'b-native', status: 'committed', period_label: 'Sep 2026' });
    db.tables.homeowner_transactions.push({ id: 'ht-1', source_batch_id: 'b-native', community_id: C, property_id: P1, vantaca_account_id: ACCT, transaction_date: '2026-09-02', description: 'Legal Fees - Collections: Attorney services (Attorney Inv. TX-90001)', amount_cents: 4200, raw_row_jsonb: { source: 'manual' } });
  });
  const check = await PB.checkInvoice(s.db, s.d, owners);
  assert.deepStrictEqual(codes(check), ['trusted_charge']);
  assert.strictEqual(check.findings[0].match, 'reference');
});

// ---- (b) legacy history --------------------------------------------------------------
t('a legacy charge carrying the invoice number (reverted legacy import) requires verification', async () => {
  const s = setup({}, (db) => {
    db.tables.transaction_upload_batches.push({ id: 'b-legacy', status: 'reverted', period_label: 'Jun 2026' });
    db.tables.homeowner_transactions.push({ id: 'ht-leg', source_batch_id: 'b-legacy', community_id: C, property_id: null, vantaca_account_id: ACCT, transaction_date: '2026-06-12', description: 'Legal Fees TX-90001', amount_cents: 4200, raw_row_jsonb: { row: 77 } });
  });
  const check = await PB.checkInvoice(s.db, s.d, owners);
  assert.deepStrictEqual(codes(check), ['legacy_charge']);
  assert.strictEqual(check.findings[0].id, 'ht-leg'); assert.ok(/reverted/.test(check.findings[0].detail));
  const first = await approve(s); assert.strictEqual(first.error, 'prior_billing_unverified');
  const ok = await approve(s, confirm(first.prior_billing)); assert.ok(ok.ok); assert.strictEqual(s.calls.charge.length, 1);
});
t('the conversion source facts for the account are read: a source line carrying the number is cited with batch and line', async () => {
  const s = setup({ number: 'PS-INV350881', date: '2026-07-20' }, (db) => {
    db.tables.conversion_batches.push({ id: 'cb-1', community_id: C, batch_code: 'CONV-SYN-20260731', as_of_date: '2026-07-31', status: 'posted' });
    db.tables.onboarding_source_fact_sets.push({ id: 'fs-1', batch_id: 'cb-1', community_id: C, cutoff: '2026-07-31', status: 'sealed' });
    db.tables.onboarding_source_facts.push({ fact_set_id: 'fs-1', seq: 1, artifact_type: 'homeowner_transactions', domain: '_report', source_account_key: null, fact: {} });
    db.tables.onboarding_source_facts.push({ fact_set_id: 'fs-1', seq: 2, artifact_type: 'homeowner_transactions', domain: 'homeowner_txn', source_account_key: ACCT, locator: { line: 12439 }, raw: null,
      fact: { source_account_key: ACCT, date: '2026-07-30', description: 'Legal Fees PS-INV350881', charge_cents: 4200, payment_cents: 0 } });
    db.tables.onboarding_source_facts.push({ fact_set_id: 'fs-1', seq: 3, artifact_type: 'homeowner_transactions', domain: 'homeowner_txn', source_account_key: '900999', locator: { line: 12500 }, raw: null,
      fact: { source_account_key: '900999', date: '2026-07-30', description: 'Legal Fees PS-INV350881', charge_cents: 4200, payment_cents: 0 } });
  });
  const check = await PB.checkInvoice(s.db, s.d, owners);
  assert.deepStrictEqual(codes(check), ['conversion_source', 'pre_cutover']);
  const f = check.findings.filter((x) => x.kind === 'conversion_source');
  assert.strictEqual(f.length, 1, 'another account\'s line is never cited');
  assert.ok(/CONV-SYN-20260731/.test(f[0].detail) && /line 12439/.test(f[0].detail), f[0].detail);
  assert.strictEqual(check.properties[0].legacy_history_available, true);
});
t('a legacy legal charge of the same amount with no invoice number is a possible match', async () => {
  const s = setup({ number: 'TX-55735', date: '2026-07-14', cents: 55735 }, (db) => {
    db.tables.transaction_upload_batches.push({ id: 'b-legacy', status: 'reverted', period_label: 'Jul 2026' });
    db.tables.homeowner_transactions.push({ id: 'ht-amt', source_batch_id: 'b-legacy', community_id: C, property_id: P1, vantaca_account_id: ACCT, transaction_date: '2026-07-14', description: 'Attorney Fees', charge_category: 'attorney_fee', amount_cents: 55735, raw_row_jsonb: {} });
    db.tables.homeowner_transactions.push({ id: 'ht-assess', source_batch_id: 'b-legacy', community_id: C, property_id: P1, vantaca_account_id: ACCT, transaction_date: '2026-07-14', description: 'Assessment', charge_category: 'assessment', amount_cents: 55735, raw_row_jsonb: {} });
  });
  const check = await PB.checkInvoice(s.db, s.d, [{ kind: 'homeowner_chargeback', property_id: P1, amount_cents: 55735 }]);
  const f = check.findings.filter((x) => x.kind === 'legacy_charge');
  assert.strictEqual(f.length, 1, 'only the legal-looking charge'); assert.strictEqual(f[0].id, 'ht-amt'); assert.strictEqual(f[0].match, 'amount');
  assert.ok(codes(check).includes('pre_cutover'));
});

// ---- (c) the cutover -------------------------------------------------------------------
t('a pre-cutover invoice with no match requires verification, then posts', async () => {
  const s = setup({ date: '2026-07-31' }, (db) => {
    db.tables.onboarding_source_fact_sets.push({ id: 'fs-1', batch_id: 'cb-1', community_id: C, cutoff: '2026-07-31', status: 'sealed' });
    db.tables.onboarding_source_facts.push({ fact_set_id: 'fs-1', seq: 1, artifact_type: 'homeowner_transactions', domain: '_report', source_account_key: null, fact: {} });
  });
  const check = await PB.checkInvoice(s.db, s.d, owners);
  assert.deepStrictEqual(codes(check), ['pre_cutover'], 'invoice dated the cutoff day counts as on or before');
  assert.strictEqual(check.cutover.cutoff_date, '2026-07-31'); assert.strictEqual(check.cutover.source, 'communities.gl_cutover_date');
  const first = await approve(s);
  assert.strictEqual(first.error, 'prior_billing_unverified'); assert.strictEqual(s.calls.charge.length, 0);
  const short = await approve(s, confirm(first.prior_billing, 'ok'));
  assert.strictEqual(short.error, 'prior_billing_reason_required');
  const unticked = await approve(s, { priorBillingConfirmation: { confirmed: false, reason: 'Checked everything carefully.', fingerprint: first.prior_billing.fingerprint } });
  assert.strictEqual(unticked.error, 'prior_billing_unverified');
  const ok = await approve(s, confirm(first.prior_billing));
  assert.ok(ok.ok, JSON.stringify(ok)); assert.strictEqual(s.calls.charge.length, 1);
  assert.strictEqual(s.db.tables[PB.VERIFICATION_TABLE].length, 1);
});
t('legacy history unavailable for a pre-cutover invoice is said plainly and never read as "not billed"', async () => {
  const s = setup({ date: '2026-07-10' });   // no fact set, no conversion batch
  const check = await PB.checkInvoice(s.db, s.d, owners);
  assert.deepStrictEqual(codes(check), ['legacy_history_unavailable', 'pre_cutover']);
  assert.ok(/unavailable/i.test(check.reasons.find((r) => r.code === 'legacy_history_unavailable').text));
});
t('no cutover on record at all requires verification', async () => {
  const s = setup({}, (db) => { db.tables.communities[0].gl_cutover_date = null; });
  const check = await PB.checkInvoice(s.db, s.d, owners);
  assert.deepStrictEqual(codes(check), ['cutover_unknown']);
});
t('the cutover falls back to the conversion batch cutoff when the community has no cutover date', async () => {
  const s = setup({ date: '2026-07-31' }, (db) => { db.tables.communities[0].gl_cutover_date = null; db.tables.conversion_batches.push({ id: 'cb-1', community_id: C, batch_code: 'CONV-SYN-20260731', as_of_date: '2026-07-31', status: 'approved' }); });
  const check = await PB.checkInvoice(s.db, s.d, owners);
  assert.strictEqual(check.cutover.cutoff_date, '2026-07-31'); assert.ok(codes(check).includes('pre_cutover'));
});

// ---- clear ------------------------------------------------------------------------------
t('a post-cutover invoice with no prior billing posts normally, with nothing to confirm or record', async () => {
  const s = setup({}, (db) => {
    db.tables.transaction_upload_batches.push({ id: 'b-legacy', status: 'reverted', period_label: 'Jun 2026' });
    db.tables.homeowner_transactions.push({ id: 'ht-other', source_batch_id: 'b-legacy', community_id: C, property_id: P1, vantaca_account_id: ACCT, transaction_date: '2026-06-01', description: 'Legal Fees TX-11111', amount_cents: 9900, raw_row_jsonb: {} });
  });
  const check = await PB.checkInvoice(s.db, s.d, owners);
  assert.strictEqual(check.status, 'clear', JSON.stringify(check.reasons)); assert.strictEqual(check.required, false);
  const ok = await approve(s);
  assert.ok(ok.ok, JSON.stringify(ok)); assert.strictEqual(s.calls.charge.length, 1);
  assert.strictEqual(s.db.tables[PB.VERIFICATION_TABLE].length, 0);
  assert.strictEqual(ok.prior_billing.status, 'clear');
});
t('the invoice\'s own charge and a reversed bill-back are never cited', async () => {
  const s = setup({}, (db) => {
    db.tables.ap_invoices.push({ id: 'inv-dup', community_id: C, vendor_invoice_number: 'TX-90001' });
    db.tables.legal_invoice_postings.push({ id: 'post-rev', ap_invoice_id: 'inv-dup', property_id: P1, kind: 'homeowner_chargeback', amount_cents: 4200, status: 'reversed' });
    db.tables.legal_invoice_postings.push({ id: 'post-own', ap_invoice_id: INV, property_id: P1, kind: 'homeowner_chargeback', amount_cents: 4200, status: 'pending' });
    db.tables.homeowner_transactions.push({ id: 'ht-rev', community_id: C, property_id: P1, transaction_date: '2026-08-20', description: 'Legal Fees (Attorney Inv. TX-90001)', amount_cents: 4200, raw_row_jsonb: { source: 'legal_invoice_review', legal_posting_id: 'post-rev' } });
    db.tables.homeowner_transactions.push({ id: 'ht-own', community_id: C, property_id: P1, transaction_date: '2026-09-20', description: 'Legal Fees (Attorney Inv. TX-90001)', amount_cents: 4200, raw_row_jsonb: { source: 'legal_invoice_review', legal_posting_id: 'post-own', ap_invoice_id: INV } });
  });
  const check = await PB.checkInvoice(s.db, s.d, owners);
  assert.strictEqual(check.status, 'clear', JSON.stringify(check.findings));
});

// ---- detector error, evidence change, migration pending -----------------------------------
t('a detector error requires verification, then a confirmed charge posts', async () => {
  const s = setup({}, (db) => { db.failSelect = (tb) => tb === 'onboarding_source_fact_sets'; });
  const check = await PB.checkInvoice(s.db, s.d, owners);
  assert.strictEqual(check.status, 'error'); assert.strictEqual(check.required, true); assert.deepStrictEqual(codes(check), ['detector_error']);
  const first = await approve(s);
  assert.strictEqual(first.error, 'prior_billing_unverified'); assert.strictEqual(T.approveHttpStatus(first), 409);
  s.db.failSelect = (tb) => tb === 'onboarding_source_fact_sets';
  const ok = await approve(s, confirm(first.prior_billing));
  assert.ok(ok.ok, JSON.stringify(ok)); assert.strictEqual(s.calls.charge.length, 1);
  assert.strictEqual(s.db.tables[PB.VERIFICATION_TABLE][0].detector_status, 'error');
});
t('a throwing injected detector is treated as an error, never as clear', async () => {
  const s = setup();
  s.deps.priorBilling = async () => { throw new Error('boom'); };
  const out = await approve(s);
  assert.strictEqual(out.error, 'prior_billing_unverified'); assert.strictEqual(out.prior_billing.status, 'error');
});
t('a confirmation against evidence that has since changed is refused (409) and nothing posts', async () => {
  const s = setup({ date: '2026-07-20' });
  const first = await approve(s);
  s.db.tables.homeowner_transactions.push({ id: 'ht-late', community_id: C, property_id: P1, vantaca_account_id: ACCT, transaction_date: '2026-07-21', description: 'Legal TX-90001', amount_cents: 4200, raw_row_jsonb: {} });
  const out = await approve(s, confirm(first.prior_billing));
  assert.strictEqual(out.error, 'prior_billing_changed'); assert.strictEqual(T.approveHttpStatus(out), 409);
  assert.strictEqual(s.calls.charge.length, 0); assert.strictEqual(s.db.tables[PB.VERIFICATION_TABLE].length, 0);
});
t('before migration 589: a flagged invoice is refused (409), never posted unrecorded; a clear one still posts', async () => {
  const s = setup({ date: '2026-07-20' }); s.db.missing.add(PB.VERIFICATION_TABLE);
  const first = await approve(s);
  const out = await approve(s, confirm(first.prior_billing));
  assert.strictEqual(out.error, 'prior_billing_unrecordable'); assert.strictEqual(T.approveHttpStatus(out), 409);
  assert.strictEqual(s.calls.charge.length, 0); assert.strictEqual(s.db.tables.legal_invoice_reviews[0].status, 'draft');
  assert.strictEqual(await PB.verificationsReady(s.db), false);
  assert.deepStrictEqual(await PB.loadVerifications(s.db, INV), []);
  const c = setup(); c.db.missing.add(PB.VERIFICATION_TABLE);
  const ok = await approve(c); assert.ok(ok.ok, JSON.stringify(ok)); assert.strictEqual(c.calls.charge.length, 1);
});
t('an invoice with no homeowner chargeback is not applicable', async () => {
  const s = setup();
  const check = await PB.checkInvoice(s.db, s.d, [{ kind: 'bedrock_recovery', property_id: null, amount_cents: 100 }]);
  assert.strictEqual(check.status, 'not_applicable'); assert.strictEqual(check.required, false);
});
t('invoice tokens reuse the bridge reference rule', async () => {
  assert.deepStrictEqual(PB.invoiceTokens('PS-INV350881'), ['PS-INV350881']);
  assert.deepStrictEqual(PB.invoiceTokens('4521'), ['4521']);
  assert.deepStrictEqual(PB.invoiceTokens('12'), []);
  assert.deepStrictEqual(PB.invoiceTokens(null), []);
});

(async () => {
  for (const [name, fn] of pending) {
    try { await fn(); pass++; console.log('  ok  ', name); } catch (e) { fail++; console.log('  FAIL', name, '\n       ', e && e.message); }
  }
  console.log(`\n${pass} passed${fail ? `, ${fail} FAILED` : ''}`);
  if (fail) process.exit(1);
})();
