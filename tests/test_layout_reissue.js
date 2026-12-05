#!/usr/bin/env node
// tests/test_layout_reissue.js  (Ed 2026-12-04, every association)
// A formatting-only reissue of a withdrawn statement run: the original document's pages byte for byte with the current
// stylesheet, text identical page by page, the same lots and manifest, new holds listed separately; the withdrawn
// original's statements are an owner's audit copy only.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const assert = require('assert');
const LR = require('../lib/statements/layout_reissue');
const SR = require('../lib/statements/statement_runs');

let passed = 0; let failed = 0; const tests = [];
const t = (n, f) => tests.push([n, f]);
const OLD = '11111111-1111-4111-8111-111111111111';

const FACE = "@font-face { font-family: 'StatementOCR'; src: url(data:font/ttf;base64,AAAA) format('truetype'); }";
const doc = (css, body, face = FACE) => `<!doctype html><html><head><meta charset="utf-8"><title>x</title><style>${face}${css}</style></head>\n<body>${body}</body></html>`;
const BODY = '<section class="page"><div class="box">Account Statement 1001</div><p>Pay this amount $615.00</p></section>\n<section class="page"><div class="box">Account Statement 1002</div><p>Pay this amount $615.00</p></section>';
const OLD_CSS = '@page { size: Letter; margin: 0; } section.page { page-break-after: always; height: 10.9in; } .box { width: 3in; }';
const NEW_CSS = '@page { size: Letter; margin: 0; } section.page { page-break-after: always; height: 10.9in; } .box { width: 1.2in; margin-left: 5in; }';

function fakeDb(runs, over = {}) {
  const tables = { statement_runs: runs, ...over }; const log = [];
  return { log, tables, storage: { from: () => ({ createSignedUrl: async (p) => ({ data: { signedUrl: `signed:${p}` }, error: null }) }) },
    from(table) {
      const f = []; let op = 'select'; let payload = null;
      const rows = () => (tables[table] || []).filter((r) => f.every((g) => g(r)));
      const q = {
        select() { return q; }, eq(c, v) { f.push((r) => r[c] === v); return q; }, in(c, v) { f.push((r) => v.includes(r[c])); return q; }, is(c, v) { f.push((r) => (r[c] ?? null) === v); return q; },
        insert(p) { op = 'insert'; payload = p; return q; }, update(p) { op = 'update'; payload = p; return q; },
        single() { return run().then((r) => ({ data: r.data[0] || null, error: r.data[0] ? null : { message: 'no row' } })); }, maybeSingle() { return run().then((r) => ({ data: r.data[0] || null, error: null })); },
        then(a, b) { return run().then(a, b); },
      };
      async function run() {
        if (op === 'insert') { const row = { id: `new${tables[table].length}`, status: 'requested', ...payload }; tables[table].push(row); log.push({ insert: payload }); return { data: [row], error: null }; }
        if (op === 'update') { const hit = rows(); hit.forEach((r) => Object.assign(r, payload, payload.status === 'superseded' ? { withdrawn_at: '2026-12-05T00:00:00Z' } : {})); log.push({ update: payload }); return { data: hit, error: null }; }
        return { data: rows(), error: null };
      }
      return q;
    } };
}
const oldRun = (o = {}) => ({ id: OLD, status: 'released', mode: 'final', community_id: 'c1', fiscal_year: 2027, balance_cutoff: '2026-11-30', batch_number: 1, config_id: 'cfg1',
  params: { rate_cents: 61500, batch: { rule: 'zero_balance_clear', property_ids: ['p1', 'p2'], number: 1 } }, printed_at: null, mailed_at: null, withdrawn_at: null,
  approved_manifest_sha256: 'm1', manifest_sha256: 'm1', files: { 'X_annual.pdf': { path: 'runs/o/X_annual.pdf' }, 'X_annual_manifest.csv': { path: 'runs/o/X_annual_manifest.csv' } }, ...o });

t('restyle: the statement pages and the OCR face are kept byte for byte; only the stylesheet changes', () => {
  const old = doc(OLD_CSS, BODY);
  const r = LR.restyle(old, { statementCss: NEW_CSS, announceCss: '.ann{}' });
  assert.ok(r.html.includes(FACE) && r.html.includes(NEW_CSS) && !r.html.includes(OLD_CSS));
  assert.strictEqual(r.html.slice(r.html.indexOf('</style>')), old.slice(old.indexOf('</style>')));
  assert.ok(r.face && !r.announcement_css);
  const withAnn = LR.restyle(doc(OLD_CSS + '.ann{}', BODY), { statementCss: NEW_CSS, announceCss: '.ann{}' });
  assert.ok(withAnn.announcement_css && withAnn.html.includes(NEW_CSS + '.ann{}'));
});
t('compareTexts: page count and any changed character fail; whitespace does not', () => {
  assert.deepStrictEqual(LR.compareTexts(['ab', 'cd'], ['ab', 'cd']), []);
  assert.ok(/page count/.test(LR.compareTexts(['ab'], ['ab', 'cd'])[0]));
  assert.ok(/page 2/.test(LR.compareTexts(['ab', 'cd'], ['ab', 'ce'])[0]));
});
t('newHolds: only holds placed after the original build on this batch\'s lots', () => {
  const lots = [{ property_id: 'p1', account_number: '1001' }, { property_id: 'p2', account_number: '1002' }];
  const active = [{ id: 'h-old', account_number: '1001' }, { id: 'h-new', account_number: '1002', reason_category: 'accounting', reason: 'r' }, { id: 'h-other', account_number: '9999' }];
  const n = LR.newHolds(active, [{ id: 'h-old' }], lots);
  assert.deepStrictEqual(n.map((h) => h.id), ['h-new']);
});
t('withdrawAndRebuild: withdraws, then requests a reissue of the SAME batch, cutoff and config, naming the source; nothing reselected', async () => {
  const db = fakeDb([oldRun()]);
  const r = await SR.withdrawAndRebuild(db, { run_id: OLD, user_id: 'u1', email: 'owner@example.com', reason: 'envelope window clearance' });
  assert.strictEqual(db.tables.statement_runs[0].status, 'superseded');
  const ins = db.log.find((l) => l.insert).insert;
  assert.strictEqual(ins.params.layout_of, OLD); assert.deepStrictEqual(ins.params.batch, oldRun().params.batch);
  assert.strictEqual(ins.balance_cutoff, '2026-11-30'); assert.strictEqual(ins.config_id, 'cfg1'); assert.strictEqual(ins.batch_number, 1);
  assert.strictEqual(r.of_lots, 2);
  const again = await SR.withdrawAndRebuild(db, { run_id: OLD, user_id: 'u1', email: 'owner@example.com', reason: 'envelope window clearance' });
  assert.ok(again.existing); assert.strictEqual(db.log.filter((l) => l.insert).length, 1, 'never a second reissue');
});
t('withdrawAndRebuild refuses a printed run, an unapproved run and a missing reason', async () => {
  await assert.rejects(SR.withdrawAndRebuild(fakeDb([oldRun({ printed_at: '2026-12-05' })]), { run_id: OLD, email: 'e', reason: 'layout fix' }), /printed or mailed/);
  await assert.rejects(SR.withdrawAndRebuild(fakeDb([oldRun({ status: 'built', approved_manifest_sha256: null })]), { run_id: OLD, email: 'e', reason: 'layout fix' }), /only an approved or released/);
  await assert.rejects(SR.withdrawAndRebuild(fakeDb([oldRun()]), { run_id: OLD, email: 'e', reason: 'no' }), /state why/);
});
t('a withdrawn run\'s statements are an owner audit copy only; its data files stay readable', async () => {
  const db = fakeDb([oldRun({ status: 'superseded', withdrawn_at: '2026-12-05T00:00:00Z' })]);
  await assert.rejects(SR.signedUrl(db, OLD, 'X_annual.pdf'), /withdrawn/);
  await assert.rejects(SR.signedUrl(db, OLD, 'X_annual.pdf', { audit: true, owner: false }), /withdrawn/);
  assert.ok(/signed:/.test(await SR.signedUrl(db, OLD, 'X_annual.pdf', { audit: true, owner: true })));
  assert.ok(/signed:/.test(await SR.signedUrl(db, OLD, 'X_annual_manifest.csv')));
});
t('rebuild (Chrome): new layout, identical text on every page; a stylesheet that hides text is refused', async () => {
  let puppeteer; try { puppeteer = require('puppeteer'); } catch (_) { console.log('        (puppeteer not installed; skipped)'); return; }
  const browser = await puppeteer.launch({ headless: 'new', executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined, args: ['--no-sandbox'] });
  try {
    const old = doc(OLD_CSS, BODY, '');   // no face: the real OCR font is checked by the local renderer
    const p = await browser.newPage(); await p.setContent(old); const oldPdf = Buffer.from(await p.pdf({ format: 'Letter', preferCSSPageSize: true })); await p.close();
    const srcFiles = { 'X_annual.html': Buffer.from(old), 'X_annual.pdf': oldPdf, 'X_annual_manifest.csv': Buffer.from('a,b\n') };
    const out = await LR.rebuild({ srcFiles, browser, statementCss: NEW_CSS, announceCss: '.ann{}' });
    assert.strictEqual(out.report.pages, 2); assert.strictEqual(out.report.text_identical_pages, 2);
    assert.notStrictEqual(out.report.new_pdf_sha256, out.report.old_pdf_sha256);
    assert.ok(out.files['X_annual_manifest.csv'].equals(srcFiles['X_annual_manifest.csv']), 'data files unchanged');
    await assert.rejects(LR.rebuild({ srcFiles, browser, statementCss: NEW_CSS + ' p { display: none; }', announceCss: '' }), /not formatting-only/);
  } finally { await browser.close(); }
});

(async () => {
  for (const [n, f] of tests) { try { await f(); passed++; console.log('  ok  ', n); } catch (e) { failed++; console.log('  FAIL', n, '\n       ', e.message); } }
  console.log(`\n${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
})();
