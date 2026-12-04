// Ed 2026-12-04: "Replace it with our official Bedrock logo using the existing approved brand asset. Do not recreate,
// approximate or redesign the logo. Check that the shared document template uses the correct logo so this issue doesn't
// recur in other correspondence." (He rejected the hand-drawn mark once before, 2026-06-04.)
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const BRAND = require('../lib/brand');
let failed = 0;
const t = (name, fn) => { try { fn(); console.log(`  ok  ${name}`); } catch (e) { failed++; console.error(`  FAIL ${name}: ${e.message}`); } };
const ROOT = path.join(__dirname, '..');

console.log('official Bedrock logo');
t('the logo is the approved file itself, byte for byte (never redrawn)', () => {
  for (const [variant, parts] of Object.entries(BRAND.OFFICIAL_LOGO_FILES)) {
    const img = BRAND.officialLogoImg({ variant });
    const b64 = img.match(/base64,([^"]+)"/)[1];
    assert.ok(Buffer.from(b64, 'base64').equals(fs.readFileSync(path.join(ROOT, 'public', ...parts))), variant);
  }
});
t('the hand-drawn approximation is gone and nothing calls it', () => {
  assert.strictEqual(BRAND.cornerstoneInlineSvg, undefined);
  const hits = [];
  const walk = (d) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) { if (!['node_modules', '.git'].includes(f.name)) walk(p); } else if (/\.(js|html)$/.test(f.name) && /cornerstoneInlineSvg\s*\(/.test(fs.readFileSync(p, 'utf8'))) hits.push(path.relative(ROOT, p)); } };
  for (const d of ['lib', 'api', 'scripts', 'public']) walk(path.join(ROOT, d));
  assert.deepStrictEqual(hits, []);
});
t('the portal insert uses the official light-on-dark lockup', () => {
  const src = fs.readFileSync(path.join(ROOT, 'lib/statements/assessment_statement.js'), 'utf8');
  assert.ok(src.includes("officialLogoImg({ variant: 'reversed'"));
});
if (failed) { console.error(`\n${failed} failed`); process.exit(1); }
console.log('\nall passed');
