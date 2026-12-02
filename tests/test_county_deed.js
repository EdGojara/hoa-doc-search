#!/usr/bin/env node
// Reese's recorded-deed review of a statement hold (Ed 2026-12-01, lib/home_sales/county_deed). Synthetic only: no
// production data, no real names, addresses, accounts or instrument numbers.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const CD = require('../lib/home_sales/county_deed');

const tests = [];
const check = (name, fn) => tests.push([name, fn]);

const C = '00000000-0000-4000-8000-0000000000c1';
const P = '00000000-0000-4000-8000-0000000000a1';
const P2 = '00000000-0000-4000-8000-0000000000a2';
const T = '00000000-0000-4000-8000-0000000000b1';
const H = '00000000-0000-4000-8000-0000000000d1';
const INST = '2099000111';

// A small fake PostgREST: eq / is / in / limit / order / select / insert / single, plus storage.
function fakeDb(tables) {
  const inserted = [];
  const from = (table) => {
    const st = { f: [], op: 'select', row: null };
    const ok = (r) => st.f.every(([k, op, v]) => (op === 'eq' ? r[k] === v : op === 'is' ? r[k] == null : op === 'in' ? v.includes(r[k]) : true));
    const exec = () => {
      if (st.op === 'insert') { const row = { id: `${table}-${inserted.length + 1}`, ...st.row }; (tables[table] = tables[table] || []).push(row); inserted.push([table, row]); return { data: row, error: null }; }
      return { data: (tables[table] || []).filter(ok), error: null };
    };
    const q = { select() { return q; }, order() { return q; }, limit() { return q; }, eq(k, v) { st.f.push([k, 'eq', v]); return q; }, is(k) { st.f.push([k, 'is']); return q; }, in(k, v) { st.f.push([k, 'in', v]); return q; },
      insert(row) { st.op = 'insert'; st.row = row; return q; }, single() { return Promise.resolve(exec()); }, then(res, rej) { return Promise.resolve(exec()).then(res, rej); } };
    return q;
  };
  return { from, inserted, storage: { from: () => ({ upload: async () => ({ data: {}, error: null }) }) } };
}

function world({ hold = {}, ownerName = 'Pat Example', tenureStart = '2099-01-10', corr = true, rollInstrument = INST, appraisal = null, accountProperty = P, contactMailing = '1 Test Way' } = {}) {
  const tables = {
    statement_mail_holds: [{ id: H, community_id: C, property_id: P, account_number: '99000001', reason_category: 'other', reserved_for_owner: false, status: 'active', reason: `Needs recorded deed ${INST}, 1 Test Way`, ...hold }],
    ownership_tenures: [{ id: T, property_id: P, kind: 'owner', end_date: null, start_date: tenureStart, start_date_basis: 'county_deed' }],
    property_ownerships: [{ id: 'o1', property_id: P, contact_id: 'k1', end_date: null, tenure_id: T }],
    contacts: [{ id: 'k1', full_name: ownerName, mailing_street: contactMailing }],
    ownership_start_date_corrections: corr ? [{ id: 'r1', property_id: P, tenure_id: T, action: 'county_deed_date', reason: 'county_deed_date', created_at: '2099-02-01T00:00:00Z',
      evidence: { roll: 'certified_test', instrument: rollInstrument, deed_date: '2099-01-10', cad_reference: 'R000001', property_number: '0000-00', checked: [{ roll: 'certified_test', file: 'roll.dbf', source_url: 'https://www.fbcad.org/x.zip', dbf_sha256: 'abc' }] } }] : [],
    appraisal_records: appraisal ? [appraisal] : [],
    library_documents: [], document_extracted_fields: [],
  };
  const db = fakeDb(tables);
  const calls = { release: [], reclassify: [], satisfy: [], audits: [] };
  const deps = {
    managementCompanyId: '00000000-0000-4000-8000-00000000000f',
    statementRuns: {
      accountIndex: async () => new Map([['99000001', { property_id: accountProperty }]]),
      requirementsFor: async () => ({}),
      releaseHold: async (_s, a) => { calls.release.push(a); return { hold: { id: a.hold_id, status: 'released' } }; },
      reclassifyHold: async (_s, a) => { calls.reclassify.push(a); return { hold: { id: a.hold_id } }; },
      satisfyRequirement: async (_s, a) => { calls.satisfy.push(a); return { id: a.requirement_id, status: 'satisfied' }; },
    },
    audit: { recordAiAuditEvent: async (_s, e) => { require('../lib/audit/record_event').buildAiAuditEvent(e); calls.audits.push(e); return { id: `ae-${calls.audits.length}` }; } },
  };
  return { db, tables, calls, deps };
}

check('the instrument is read from the hold reason', () => {
  assert.strictEqual(CD.instrumentFromReason(`Needs recorded deed ${INST}, 1 Test Way`), INST);
  assert.strictEqual(CD.instrumentFromReason('Instrument No. 2099000222'), '2099000222');
  assert.strictEqual(CD.instrumentFromReason('ownership mapping under review'), null);
});
check('county dates in both roll formats', () => {
  assert.strictEqual(CD.isoDate('2099-01-10'), '2099-01-10');
  assert.strictEqual(CD.isoDate('Feb 24 2023 12:00AM'), '2023-02-24');
  assert.strictEqual(CD.isoDate(''), null);
});
check('names: first and last on the county name match; a shared surname alone does not', () => {
  assert.strictEqual(CD.compareNames('EXAMPLE PAT & SAM', ['Pat Example']), 'match');
  assert.strictEqual(CD.compareNames('EXAMPLE JORDAN', ['Pat Example']), 'partial');
  assert.strictEqual(CD.compareNames('OTHER PERSON', ['Pat Example']), 'differs');
  assert.strictEqual(CD.compareNames(null, ['Pat Example']), null);
});

check('match: a routine hold is released by Reese with her review audit event as the evidence', async () => {
  const w = world();
  const r = await CD.reviewDeedHold(w.db, { hold_id: H, deps: w.deps, now: new Date('2099-03-01T15:00:00Z') });
  assert.strictEqual(r.outcome, 'match'); assert.strictEqual(r.action, 'released');
  assert.strictEqual(w.calls.release.length, 1);
  const rel = w.calls.release[0];
  assert.deepStrictEqual([rel.evidence_type, rel.evidence_id, rel.by.provenance], ['audit_event', 'ae-1', 'teammate_independent']);
  assert.ok(!/claude/i.test(rel.by.who) && /Reese/.test(rel.by.who));
  const review = w.calls.audits[0];
  assert.deepStrictEqual([review.actor_persona, review.authority_class, review.entity_type, review.entity_id], ['reese', 'statement_hold_review', 'property', P]);
  assert.strictEqual(review.evidence.library_document_id, r.document.library_document_id);
  assert.strictEqual(w.calls.reclassify.length, 0);
  // The county record is filed on the lot, internal only, with its SHA-256, source and retrieval time.
  const doc = w.tables.library_documents[0];
  assert.strictEqual(doc.category, 'county_record'); assert.strictEqual(doc.member_scope, 'internal_only'); assert.strictEqual(doc.community_id, C);
  assert.strictEqual(doc.file_hash, r.document.sha256); assert.match(doc.file_hash, /^[0-9a-f]{64}$/);
  const notes = JSON.parse(doc.extraction_notes);
  assert.deepStrictEqual([notes.property_id, notes.instrument, notes.retrieved_at], [P, INST, '2099-03-01T15:00:00.000Z']);
  assert.deepStrictEqual(w.tables.document_extracted_fields[0].fields.links.property_ids, [P]);
  assert.strictEqual(r.recording_date, '2099-01-10'); assert.strictEqual(r.grantor, null);
  assert.ok(r.gaps.some((g) => /robots/.test(g)));
});
check('the same county record is filed once (same bytes, same hash)', async () => {
  const w = world();
  await CD.reviewDeedHold(w.db, { hold_id: H, deps: w.deps, dryRun: false });
  w.tables.statement_mail_holds[0].status = 'active';
  const again = await CD.reviewDeedHold(w.db, { hold_id: H, deps: w.deps });
  assert.strictEqual(w.tables.library_documents.length, 1); assert.strictEqual(again.document.created, false);
});
check('discrepancy: a different owner on the county roll reclassifies to an ownership hold reserved for Ed; nothing is released', async () => {
  const w = world({ corr: false, appraisal: { id: 'ap1', property_id: P, county_source: 'FBCAD', parcel_number: 'R000001', owner_name_appraisal: 'OTHER PERSON', acquisition_date: '2099-01-10', pull_date: '2099-01-01', raw_extraction: { Instrument: INST } } });
  const r = await CD.reviewDeedHold(w.db, { hold_id: H, deps: w.deps });
  assert.strictEqual(r.outcome, "discrepancy", JSON.stringify(r.checks)); assert.strictEqual(r.action, "reclassified");
  assert.strictEqual(w.calls.release.length, 0);
  const rc = w.calls.reclassify[0];
  assert.deepStrictEqual([rc.category, rc.reserved_for_owner, rc.resolution_owner, rc.by.provenance], ['ownership', true, 'Ed', 'teammate_independent']);
  assert.ok(w.calls.audits.every((e) => e.actor_persona === 'reese'));
  assert.ok(w.calls.audits.some((e) => e.action === 'reclassified_ownership_reserved'));
});
check('discrepancy: the roll lists a different instrument for the parcel', async () => {
  const w = world({ rollInstrument: '2099000999' });
  const r = await CD.reviewDeedHold(w.db, { hold_id: H, deps: w.deps });
  assert.strictEqual(r.outcome, 'discrepancy'); assert.ok(r.problems.some((p) => /2099000999/.test(p)));
});
check('discrepancy: the ownership period began long before the deed was recorded (a later sale we do not hold)', () => {
  const out = CD.compare({ instrument: INST, roll: { instrument: INST, deed_date: '2099-06-01', owner_name: 'EXAMPLE PAT' }, current: { tenure_id: 'x', start_date: '2090-01-01', owners: ['Pat Example'], contact_ids: ['k'], mailing: true } });
  assert.strictEqual(out.outcome, 'discrepancy');
});
check('a closing settled a few days before recording agrees with the deed', () => {
  const out = CD.compare({ instrument: INST, roll: { instrument: INST, deed_date: '2099-01-20', owner_name: 'EXAMPLE PAT' }, current: { tenure_id: 'x', start_date: '2099-01-15', owners: ['Pat Example'], contact_ids: ['k'], mailing: true } });
  assert.strictEqual(out.outcome, 'match');
});
check('unverifiable: no county record for the lot leaves the hold untouched and records the finding', async () => {
  const w = world({ corr: false });
  const r = await CD.reviewDeedHold(w.db, { hold_id: H, deps: w.deps });
  assert.strictEqual(r.outcome, 'unverifiable'); assert.strictEqual(r.action, 'left_unchanged');
  assert.strictEqual(w.calls.release.length + w.calls.reclassify.length, 0);
  assert.strictEqual(w.calls.audits.length, 1);
});
check('a restricted or owner-reserved hold is never released by Reese, even on a match', async () => {
  for (const hold of [{ reason_category: 'ownership' }, { reserved_for_owner: true }]) {
    const w = world({ hold });
    const r = await CD.reviewDeedHold(w.db, { hold_id: H, deps: w.deps });
    assert.strictEqual(r.outcome, 'match'); assert.strictEqual(r.action, 'left_for_owner'); assert.strictEqual(w.calls.release.length, 0);
  }
});
check('a hold with release requirements (638): Reese satisfies a matching requirement, the owner releases', async () => {
  const w = world();
  w.deps.statementRuns.requirementsFor = async () => ({ [H]: [{ id: 'q1', label: 'recorded deed reviewed', status: 'open', spec: { types: ['audit_event'], actor_persona: 'reese' } }, { id: 'q2', label: 'mailing address', status: 'open', spec: { types: ['audit_event'], actor_persona: 'kat' } }] });
  const r = await CD.reviewDeedHold(w.db, { hold_id: H, deps: w.deps });
  assert.strictEqual(r.action, 'requirement_satisfied'); assert.strictEqual(w.calls.release.length, 0);
  assert.deepStrictEqual(w.calls.satisfy.map((s) => s.requirement_id), ['q1']);
});
check('the lot is resolved by association + property + account: an account that maps elsewhere is refused', async () => {
  const w = world({ accountProperty: P2 });
  await assert.rejects(CD.reviewDeedHold(w.db, { hold_id: H, deps: w.deps }), (e) => e.code === 'lot_identity');
  assert.strictEqual(w.calls.audits.length + w.calls.release.length + w.calls.reclassify.length, 0);
});
check('the instrument must be the one the hold names', async () => {
  const w = world();
  await assert.rejects(CD.reviewDeedHold(w.db, { hold_id: H, instrument: '2099000555', deps: w.deps }), (e) => e.code === 'invalid_input');
});
check('dry run writes nothing', async () => {
  const w = world();
  const r = await CD.reviewDeedHold(w.db, { hold_id: H, deps: w.deps, dryRun: true });
  assert.strictEqual(r.action, 'would_released'); assert.strictEqual(w.db.inserted.length + w.calls.audits.length + w.calls.release.length, 0);
});
check('the county clerk site is never fetched (its robots.txt disallows automated access)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'home_sales', 'county_deed.js'), 'utf8');
  assert.ok(!/\bfetch\(|https?\.get\(|axios/.test(src)); assert.strictEqual(CD.CLERK.automated, false);
});
check('Reese has the work tool; the business-day sweep is registered', () => {
  assert.ok(require('../lib/team/capabilities').PROFILES.reese.work_tools.includes('review_recorded_deed'));
  assert.ok(require('../lib/team/work_tools').isWorkTool('review_recorded_deed'));
  assert.ok(/reese_recorded_deed_review/.test(fs.readFileSync(path.join(__dirname, '..', 'lib', 'scheduler.js'), 'utf8')));
});

(async () => {
  let fail = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`  ok  ${name}`); } catch (e) { fail += 1; console.log(`  FAIL ${name}\n       ${e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n       ') : e}`); }
  }
  console.log(`${tests.length - fail}/${tests.length} passed`);
  process.exit(fail ? 1 : 0);
})();
