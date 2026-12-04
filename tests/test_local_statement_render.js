#!/usr/bin/env node
// Local rendering of a requested statement run (Ed 2026-12-02, scripts/render_statement_run_local.js): the production
// run path unchanged, the licensed font from this computer, refused unless the coupon reproduces the NewFirst-approved
// template. Synthetic data only; no font file or production record is used.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const CC = require('../lib/statements/coupon_check');
const L = require('../scripts/render_statement_run_local');

const tests = [];
const check = (name, fn) => tests.push([name, fn]);
const src = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

const good = (page) => ({ page, ocr: true, ocr_font: 'DAAAAA+OCRAExtended', size_pt: 11.9999995, baseline_in: 0.30208, left_in: 2.8667, right_clear_in: 0.59994, chars: 45, body_fonts: ['AAAAAA+ArialMT', 'BAAAAA+Arial-BoldMT'] });

check('the approved measurements pass', () => {
  assert.deepStrictEqual(CC.checkMeasurements([good(1), good(2)], { expectCoupons: 2 }), []);
});
check('a substituted font, a wrong size, a moved scanline or a non-Arial body is refused', () => {
  const cases = [
    [{ ocr_font: 'AAAAAA+Consolas' }, /font/], [{ size_pt: 11 }, /size/], [{ baseline_in: 0.31 }, /baseline/],
    [{ left_in: 2.9 }, /left/], [{ right_clear_in: 0.55 }, /right clearance/], [{ body_fonts: ['AAAAAA+Helvetica'] }, /body fonts/],
  ];
  for (const [patch, re] of cases) {
    const p = CC.checkMeasurements([{ ...good(1), ...patch }], { expectCoupons: 1 });
    assert.ok(p.length === 1 && re.test(p[0]), JSON.stringify(patch));
  }
});
check('one scanline per statement: a missing coupon is refused', () => {
  const p = CC.checkMeasurements([good(1), { page: 2, ocr: false, body_fonts: [] }], { expectCoupons: 2 });
  assert.ok(p.some((x) => /1 scanlines for 2 statements/.test(x)));
  assert.ok(CC.checkMeasurements([], {}).some((x) => /no page/.test(x)));
});
check('glyph comparison: identical faces have 0 differences; a changed outline or advance is named', () => {
  const t = (rows) => ({ units: 2048, glyphs: new Map(rows.map(([c, a, p]) => [c.codePointAt(0), { advance: a, path: p }])) });
  const ref = t([['0', 1237, 'M0 0L1 1'], ['1', 1237, 'M0 0L2 2'], ['A', 1237, 'M0 0L3 3']]);
  assert.deepStrictEqual(CC.diffTables(t([['0', 1237, 'M0 0L1 1'], ['A', 1237, 'M0 0L3 3']]), ref).differ, []);
  assert.deepStrictEqual(CC.diffTables(t([['0', 1200, 'M0 0L1 1'], ['1', 1237, 'M9 9'], ['Z', 1237, 'M0']]), ref).differ, ['0', '1', 'Z']);
});
check('the print PDF is the statement file, never the counsel notices', () => {
  assert.strictEqual(L.printPdfName({ 'X_counsel_notices.pdf': 1, 'X_manifest.csv': 1, 'X.pdf': 1 }), 'X.pdf');
  assert.strictEqual(L.printPdfName({ 'X_manifest.csv': 1 }), null);
});
check('the font gate compares all approved samples together: every glyph exact, at least 27 in all (Ed 12/3)', async () => {
  const cps = (s) => [...s].map((c) => c.codePointAt(0));
  const stub = (rows) => { let i = 0; return { ocrFontFromPdf: async () => ({ base_font: 'DAAAAA+OCRAExtended', bytes: Buffer.from('x') }), glyphDiff: () => rows[i++] }; };
  const ok = (s) => ({ compared: s.length, differ: [], units_match: true, code_points: cps(s) });
  const four = [ok(' 0123459ACEILNS'), ok(' 012456789ADILNOTV'), ok(' 012459BCEKLORX'), ok(' 01234689ENORST')];
  const g = await L.fontGate({ fontBytes: Buffer.from('f'), approvedPdfs: [1, 2, 3, 4].map(() => Buffer.from('p')), CC: stub(four) });
  assert.ok(/0 of 26 glyphs differ.*at least 27/.test(g.problem)); assert.strictEqual(L.MIN_GLYPHS, 27);
  // the same four plus one more distinct glyph reach 27
  const g27 = await L.fontGate({ fontBytes: Buffer.from('f'), approvedPdfs: [1, 2, 3, 4].map(() => Buffer.from('p')), CC: stub([...four.slice(0, 3), ok(' 01234689ENORSTZ')]) });
  assert.strictEqual(g27.problem, null); assert.strictEqual(g27.glyphs_compared, 27); assert.strictEqual(g27.samples, 4);
  // one sample alone is too few glyphs
  assert.ok(/at least 27 glyphs/.test((await L.fontGate({ fontBytes: Buffer.from('f'), approvedPdf: Buffer.from('p'), CC: stub([four[0]]) })).problem));
  // any difference in any sample refuses
  assert.ok(/1 of [0-9]+ glyphs differ/.test((await L.fontGate({ fontBytes: Buffer.from('f'), approvedPdfs: [1, 2, 3, 4].map(() => Buffer.from('p')), CC: stub([four[0], four[1], { ...four[2], differ: ['K'] }, ok(' 01234689ENORSTZ')]) })).problem));
  // units per em must match
  assert.ok(/units per em/.test((await L.fontGate({ fontBytes: Buffer.from('f'), approvedPdfs: [Buffer.from('p')], CC: stub([{ ...four[0], units_match: false }]) })).problem));
  assert.ok((await L.fontGate({ fontBytes: Buffer.from('f'), approvedPdf: Buffer.from('p'), CC: { ocrFontFromPdf: async () => null } })).problem);
});
check('the output gate measures the built print PDF before anything is uploaded', async () => {
  const report = {};
  const stub = (pages) => ({ ocrFontFromPdf: async () => ({ base_font: 'DAAAAA+OCRAExtended', bytes: Buffer.from('x') }), glyphDiff: () => ({ compared: 37, differ: [], units_match: true }), measureScanlines: async () => pages, checkMeasurements: CC.checkMeasurements });
  const v = L.outputVerifier({ fontBytes: Buffer.from('f'), report, CC: stub([good(1), good(2)]) });
  assert.strictEqual(await v({ 'S.pdf': Buffer.from('pdf'), 'S_manifest.csv': 'x' }, { statements: 2 }), null);
  assert.strictEqual(report.coupons, 2);
  const bad = L.outputVerifier({ fontBytes: Buffer.from('f'), report: {}, CC: stub([{ ...good(1), ocr_font: 'AAAAAA+Consolas' }]) });
  assert.ok(/does not match the approved template/.test(await bad({ 'S.pdf': Buffer.from('pdf') }, { statements: 1 })));
});

// executeRun with the verify hook: a refused build fails the run and uploads nothing.
function fakeDb(run) {
  const uploads = [];
  const from = (table) => {
    const st = { patch: null, f: [] };
    const q = { select() { return q; }, order() { return q; }, limit() { return q; }, eq(k, v) { st.f.push([k, v]); return q; }, single() { return q; },
      update(p) { st.patch = p; return q; },
      then(res, rej) {
        let data = [];
        if (table === 'statement_runs') {
          const hit = st.f.every(([k, v]) => run[k] === v);
          if (st.patch && hit) Object.assign(run, st.patch);
          data = hit ? [run] : [];
        }
        return Promise.resolve({ data, error: null }).then(res, rej);
      } };
    return q;
  };
  return { db: { from, storage: { from: () => ({ upload: async (p) => { uploads.push(p); return { error: null }; }, download: async () => ({ data: null, error: { message: 'none' } }) }) } }, uploads };
}
check('executeRun: the verify hook fails the run before upload; without a problem the run is built as before', async () => {
  const B = require('../lib/statements/annual_batch');
  const SR = require('../lib/statements/statement_runs');
  const orig = B.buildBatch;
  B.buildBatch = async () => ({ files: { 'S.pdf': Buffer.from('pdf'), 'S_manifest.csv': 'a,b' }, summary: { statements: 1, verification: { reconciles: true } } });
  try {
    let f = fakeDb({ id: 'r1', status: 'requested', community_id: 'c', fiscal_year: 2027, mode: 'final', balance_cutoff: '2026-12-02', params: { rate_cents: 61500, due_date: '2027-01-01' } });
    let out = await SR.executeRun(f.db, 'r1', { verify: async () => 'font differs' });
    assert.strictEqual(out.status, 'failed');
    assert.strictEqual(f.uploads.length, 0);
    f = fakeDb({ id: 'r2', status: 'requested', community_id: 'c', fiscal_year: 2027, mode: 'final', balance_cutoff: '2026-12-02', params: { rate_cents: 61500, due_date: '2027-01-01' } });
    out = await SR.executeRun(f.db, 'r2', { verify: async () => null });
    assert.strictEqual(out.status, 'built');
    assert.strictEqual(f.uploads.length, 2);
  } finally { B.buildBatch = orig; }
});
check('a request leaves the run requested (for the local renderer) when the server has no licensed font', () => {
  for (const f of ['api/statement_runs.js', 'lib/team/work_tools.js']) {
    assert.ok(/const font = r\.run \? await SR\.fontAvailable\([^)]*\) : true;\s*\n\s*if \(r\.run && font\) setImmediate/.test(src(f)), f);
  }
});
check('the renderer only executes a requested run and never approves or mails', () => {
  const s = src('scripts/render_statement_run_local.js');
  assert.ok(/run\.status !== 'requested'/.test(s));
  assert.ok(!/approveRun|releaseRun|requestRun\(|sendEmail/.test(s));
  assert.ok(/SR\.executeRun\(supabase, run\.id, \{ browser, verify/.test(s));
  assert.ok(s.indexOf("require('puppeteer').launch") < s.indexOf('SR.executeRun('), 'the renderer starts before the run is claimed');
});
// The final-run gate: owner only, Kat's cutoff confirmation, verified rate approval. Sample previews for everyone else.
function gateDb(T) {
  const inserted = [];
  const from = (table) => {
    const st = { f: [], ins: null };
    const rows = () => (T[table] || []).filter((r) => st.f.every(([k, op, v]) => (op === 'in' ? v.includes(r[k]) : r[k] === v)));
    const q = { select() { return q; }, order() { return q; }, limit() { return q; }, neq() { return q; }, eq(k, v) { st.f.push([k, 'eq', v]); return q; }, in(k, v) { st.f.push([k, 'in', v]); return q; },
      insert(r) { st.ins = r; return q; }, update() { return q; }, single() { return q; }, maybeSingle() { return q; },
      then(res, rej) { if (st.ins) { const row = { id: 'run-new', status: 'requested', ...st.ins }; inserted.push(row); return Promise.resolve({ data: row, error: null }).then(res, rej); } return Promise.resolve({ data: rows(), error: null }).then(res, rej); } };
    return q;
  };
  return { db: { from }, inserted };
}
const OWNER = require('../lib/auth/owner_email').OWNER_EMAIL;
const cfg = (params) => ({ statement_batch_configs: [{ id: 'cfg', community_id: 'c', fiscal_year: 2027, status: 'active', params: { rate_cents: 61500, due_date: '2027-01-01', ...params } }], statement_runs: [] });
check('final runs: only the owner, and only with a verified rate approval and the confirmed Kat cutoff at that date', async () => {
  const SR = require('../lib/statements/statement_runs');
  const amanda = { who: 'Amanda (AI COO)', provenance: 'teammate_independent' };
  await assert.rejects(SR.requestRun(gateDb(cfg({})).db, { community_id: 'c', fiscal_year: 2027, mode: 'final', balance_cutoff: '2026-12-02', by: amanda }), (e) => e.code === 'owner_only');
  const ed = { who: OWNER, provenance: null };
  await assert.rejects(SR.requestRun(gateDb(cfg({})).db, { community_id: 'c', fiscal_year: 2027, mode: 'final', balance_cutoff: '2026-12-02', by: ed }), (e) => e.code === 'final_gate' && /rate approval unverified/.test(e.message) && /not confirmed/.test(e.message));
  const T = { ...cfg({ rate_approval: { type: 'document', id: 'doc-1' } }), library_documents: [{ id: 'doc-1' }],
    objectives: [{ id: 'o', subject_key: 'balance_cutoff:c:2027', subject_refs: { balance_cutoff: { state: 'confirmed', cutoff_date: '2026-12-01', open_items: [] } } }] };
  await assert.rejects(SR.requestRun(gateDb(T).db, { community_id: 'c', fiscal_year: 2027, mode: 'final', balance_cutoff: '2026-12-02', by: ed }), (e) => e.code === 'final_gate' && /2026-12-01, not 2026-12-02/.test(e.message));
  T.objectives[0].subject_refs.balance_cutoff.cutoff_date = '2026-12-02';
  const g = gateDb(T);
  const r = await SR.requestRun(g.db, { community_id: 'c', fiscal_year: 2027, mode: 'final', balance_cutoff: '2026-12-02', by: ed });
  assert.strictEqual(r.run.mode, 'final');
  const missing = { ...T, library_documents: [] };
  await assert.rejects(SR.requestRun(gateDb(missing).db, { community_id: 'c', fiscal_year: 2027, mode: 'final', balance_cutoff: '2026-12-02', by: ed }), (e) => /does not exist/.test(e.message));
});
check('a rate-approval note on the confirmed rate satisfies the gate; a note without sources does not', async () => {
  const SR = require('../lib/statements/statement_runs');
  const ed = { who: OWNER, provenance: null };
  const T = { ...cfg({}), community_assessment_rate_history: [{ id: 'rh-1', community_id: 'c', fiscal_year: 2027, owner_class: 'homeowner' }],
    record_provenance_notes: [{ id: 'n-1', subject_table: 'community_assessment_rate_history', subject_id: 'rh-1', note: 'board adopted', evidence: { kind: 'rate_approval', sources: [] }, created_at: '2026-12-02' }],
    objectives: [{ id: 'o', subject_key: 'balance_cutoff:c:2027', subject_refs: { balance_cutoff: { state: 'confirmed', cutoff_date: '2026-12-02', open_items: [] } } }] };
  await assert.rejects(SR.requestRun(gateDb(T).db, { community_id: 'c', fiscal_year: 2027, mode: 'final', balance_cutoff: '2026-12-02', by: ed }), (e) => /rate approval unverified/.test(e.message));
  T.record_provenance_notes[0].evidence.sources = [{ type: 'email', id: 'm-1' }];
  const r = await SR.requestRun(gateDb(T).db, { community_id: 'c', fiscal_year: 2027, mode: 'final', balance_cutoff: '2026-12-02', by: ed });
  assert.strictEqual(r.run.mode, 'final');
});
check('a sample preview is a few lots (default 5, at most 25), recorded on the run', async () => {
  const SR = require('../lib/statements/statement_runs');
  const amanda = { who: 'Amanda (AI COO)', provenance: 'teammate_independent' };
  const g = gateDb(cfg({}));
  const r = await SR.requestRun(g.db, { community_id: 'c', fiscal_year: 2027, mode: 'preview', balance_cutoff: '2026-12-02', by: amanda });
  assert.deepStrictEqual(r.run.params.sample_preview, { count: 5 });
  await assert.rejects(SR.requestRun(gateDb(cfg({})).db, { community_id: 'c', fiscal_year: 2027, mode: 'preview', balance_cutoff: '2026-12-02', by: amanda, sample: { count: 40 } }), (e) => e.code === 'invalid_input');
  assert.ok(/request_statement_run[\s\S]{0,400}SAMPLE PREVIEW/.test(src('lib/team/work_tools.js')) && /mode: 'preview', balance_cutoff: input\.balance_cutoff, by: amandaBy\(ctx\), sample/.test(src('lib/team/work_tools.js')), 'Amanda only requests sample previews');
});
check('measurement reads a real PDF (synthetic, built-in fonts)', async () => {
  const PDFDocument = require('pdfkit');
  const doc = new PDFDocument({ size: 'LETTER', margin: 0 });
  const chunks = []; doc.on('data', (c) => chunks.push(c));
  const done = new Promise((r) => doc.on('end', r));
  doc.font('Helvetica').fontSize(10).text('Statement body', 72, 72);
  doc.font('Courier').fontSize(12).text('0000 000101 0000000010110001 EXAMPLE00000 061500 7', 2.867 * 72, 700, { lineBreak: false });
  doc.end(); await done;
  const pages = await CC.measureScanlines(Buffer.concat(chunks), { ocrPattern: /Courier/ });
  assert.strictEqual(pages.length, 1);
  assert.ok(pages[0].ocr && Math.abs(pages[0].size_pt - 12) < 0.01 && Math.abs(pages[0].left_in - 2.867) < 0.002);
  assert.ok(pages[0].body_fonts.some((f) => /Helvetica/.test(f)));
});

(async () => {
  let fail = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`  ok  ${name}`); } catch (e) { fail += 1; console.log(`  FAIL ${name}\n       ${String(e.stack).split('\n').slice(0, 3).join('\n       ')}`); }
  }
  console.log(`\nlocal statement render: ${tests.length - fail}/${tests.length} passed`);
  process.exit(fail ? 1 : 0);
})();
