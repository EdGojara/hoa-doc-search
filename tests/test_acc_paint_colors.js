// ============================================================================
// tests/test_acc_paint_colors.js  (Ed 2026-11-29)
// ----------------------------------------------------------------------------
// Manufacturer paint colors as ACC evidence (lib/acc/paint_colors): parsing
// brand + name + code in any order, color math (Lab, LRV, CIEDE2000), the
// family / undertone classification, the association's own standards, page
// parsing, and the resolver (cache first, manufacturer page, then a secondary
// public reference; never invented). Offline: fetch and the database are fakes.
// Run: node tests/test_acc_paint_colors.js
// ============================================================================
const P = require('../lib/acc/paint_colors');

let failures = 0;
const check = (name, cond, detail) => { if (cond) console.log(`  \x1b[32m✓\x1b[0m ${name}`); else { failures++; console.log(`  \x1b[31m✗ ${name}\x1b[0m${detail ? '\n      ' + detail : ''}`); } };
const near = (a, b, tol) => Math.abs(a - b) <= tol;

(async () => {
  console.log('\nParsing: brand, name and code in any order, five manufacturers');
  const one = (t) => P.parseColorMentions(t).map((m) => [m.brand, m.name, m.code, m.role]);
  check('homeowner reply: Behr Timid White (PR-W12), proposed', JSON.stringify(one('Our chosen color is Behr Timid White (PR-W12), which is similar to our current color.')) === JSON.stringify([['Behr', 'Timid White', 'PR-W12', 'proposed']]));
  check('staff note: "Timid White from Behr" (name before brand, no code)', JSON.stringify(one('The paint color this homeowner is using is Timid White from Behr.')) === JSON.stringify([['Behr', 'Timid White', null, 'proposed']]));
  const sw = one('Body SW 7005 Pure White by Sherwin-Williams, trim Sherwin Williams Tricorn Black SW 6258');
  check('two Sherwin-Williams colors in one sentence keep their own codes', JSON.stringify(sw.map((x) => [x[1], x[2]])) === JSON.stringify([['Pure White', 'SW7005'], ['Tricorn Black', 'SW6258']]), JSON.stringify(sw));
  check('Benjamin Moore numeric code next to the brand', JSON.stringify(one('Benjamin Moore Barbados Sand 1094 (match existing)')) === JSON.stringify([['Benjamin Moore', 'Barbados Sand', '1094', 'proposed']]));
  check('brand named earlier in the sentence carries to the color', one('We will paint with Benjamin Moore, Barbados Sand 1094.')[0][1] === 'Barbados Sand');
  check('Benjamin Moore OC code', one('Exterior repaint, Benjamin Moore OC-17 White Dove')[0][2] === 'OC-17');
  check('PPG self-identifying code', JSON.stringify(one('PPG1061-1 Irish Cream from PPG')) === JSON.stringify([['PPG', 'Irish Cream', 'PPG1061-1', 'unknown']]));
  check('Valspar', one('Valspar Humble Beginnings V170')[0][2] === 'V170');
  const ex = one('Existing color is Behr Swiss Coffee. The new body color will be Behr Timid White PR-W12.');
  check('existing vs proposed roles', ex[0][3] === 'existing' && ex[1][3] === 'proposed', JSON.stringify(ex));
  check('a number without a paint brand is not a color', one('I paid 1094 dollars for paint at Home Depot.').length === 0);
  check('empty / null input', P.parseColorMentions(null).length === 0 && P.parseColorMentions('').length === 0);
  check('"similar to our current color" is recognized', P.claimsSimilarToExisting('Behr Timid White (PR-W12), which is similar to our current color.'));
  check('no similarity claim in an unrelated sentence', !P.claimsSimilarToExisting('We will paint the trim white.'));

  console.log('\nColor math');
  const lab = P.rgbToLab(P.hexToRgb('#EDE7E0'));
  check('Lab of #EDE7E0 is about L*91.9 a*0.8 b*4.1', near(lab[0], 91.9, 0.2) && near(lab[1], 0.8, 0.3) && near(lab[2], 4.1, 0.3), lab.join(','));
  check('LRV from the hex (relative luminance) is about 80.5', near(P.lrvFromRgb(P.hexToRgb('#EDE7E0')), 80.5, 0.3));
  check('LRV of pure white is 100 and black is 0', P.lrvFromRgb([255, 255, 255]) === 100 && P.lrvFromRgb([0, 0, 0]) === 0);
  // Sharma, Wu & Dalal (2005) CIEDE2000 test pairs.
  check('CIEDE2000 reference pair 1 = 2.0425', near(P.deltaE2000([50, 2.6772, -79.7751], [50, 0, -82.7485]), 2.0425, 0.0001));
  check('CIEDE2000 reference pair 17 = 27.1492', near(P.deltaE2000([50, 2.5, 0], [73, 25, -18]), 27.1492, 0.0001));
  check('identical colors: 0', P.deltaE2000(lab, lab) === 0);
  check('bad hex is rejected', P.hexToRgb('#12') === null && P.hexToRgb('zzzzzz') === null && P.characterize({ hex: 'nope' }) === null);

  console.log('\nClassification (color science, not any association\'s rule)');
  const tw = P.characterize({ hex: '#EDE7E0' });
  check('Behr Timid White: off-white, warm', tw.family === 'off-white' && /^warm/.test(tw.undertone), JSON.stringify(tw));
  check('pure white: white', P.characterize({ hex: '#FFFFFF' }).family === 'white');
  check('a tan/brown: earth tone', P.characterize({ hex: '#A0805A' }).family === 'earth tone');
  check('a bright red: saturated', P.characterize({ hex: '#E0201A' }).family === 'saturated');
  check('a mid gray: neutral', /neutral/.test(P.characterize({ hex: '#808080' }).family));
  check('a manufacturer LRV is kept over the computed one', P.characterize({ hex: '#EDE7E0', lrv: 79, lrv_source: 'manufacturer' }).lrv === 79);

  console.log('\nThe association\'s own standards (configuration, never hard-coded)');
  check('no standards configured -> nothing checked', P.checkAgainstStandards(tw, null).configured === false);
  const std = { citation: 'Design Guidelines Sec. 4.2', lrv_min: 20, lrv_max: 85, families_allowed: ['white', 'off-white', 'earth tone'], families_prohibited: ['saturated'] };
  const ok = P.checkAgainstStandards(tw, std);
  check('Timid White meets an LRV 20-85, earth-tone/white palette', ok.configured && ok.pass === true, JSON.stringify(ok.checks));
  const bad = P.checkAgainstStandards(P.characterize({ hex: '#E0201A' }), std);
  check('a saturated red fails, with the citation', bad.pass === false && bad.checks.some((c) => c.pass === false && c.citation === 'Design Guidelines Sec. 4.2'));
  const bright = P.checkAgainstStandards(P.characterize({ hex: '#FFFFFF' }), { lrv_max: 85 });
  check('an LRV cap fails a pure white', bright.pass === false);
  const de = P.checkAgainstStandards(tw, { max_delta_e_from_existing: 5 }, { existing: P.characterize({ hex: '#EAE4DA' }) });
  check('delta-E to the existing color is checked when the existing color is known', de.pass === true && typeof de.checks[0].value === 'number');
  const deUnknown = P.checkAgainstStandards(tw, { max_delta_e_from_existing: 5 });
  check('delta-E rule with no existing color cannot be checked (not a pass)', deUnknown.pass === null);
  const pal = P.checkAgainstStandards(tw, { approved_palettes: [{ brand: 'Sherwin-Williams', codes: ['SW 7005'] }] }, { color: { brand: 'Behr', code: 'PR-W12' } });
  check('approved palette: a color not on it fails', pal.pass === false);

  console.log('\nColor pages');
  const page = '<html><head><meta name="description" content="Timid White is a warm off-white with soft rosy undertones."></head><body><div>Hex value: #ede7e0</div><div>RGB: 237, 231, 224</div><div>LRV ≈ 81</div></body></html>';
  const pp = P.parseColorPage(page);
  check('hex, LRV and description from a color page', pp && pp.hex === '#EDE7E0' && pp.lrv === 81 && /rosy/.test(pp.description), JSON.stringify(pp));
  check('JSON data on a page', P.parseColorPage('<script type="application/ld+json">{"hex":"#F2F0EB","lrv":"84.0","colorFamily":"White"}</script>').lrv === 84);
  check('RGB only', P.parseColorPage('<p>RGB 240, 237, 233</p>').hex === '#F0EDE9');
  check('a page with no color data -> null', P.parseColorPage('<p>Access denied</p>') === null);

  console.log('\nResolver: cache, manufacturer page, then a secondary reference; never invented');
  const writes = [];
  const fakeDb = (rows = []) => ({
    from: () => {
      const q = { _f: {}, select() { return q; }, eq(k, v) { q._f[k] = v; return q; }, limit() { return q; },
        then(res, rej) { return Promise.resolve({ data: rows.filter((r) => Object.entries(q._f).every(([k, v]) => r[k] === v)), error: null }).then(res, rej); },
        upsert(row) { writes.push(row); return Promise.resolve({ error: null }); } };
      return q;
    },
  });
  const calls = [];
  const fakeFetch = (pages) => async (url) => { calls.push(url); const p = pages[url]; return p ? { ok: true, status: 200, text: async () => p } : { ok: false, status: 403, text: async () => '' }; };
  const mention = P.parseColorMentions('Behr Timid White (PR-W12)')[0];
  const r1 = await P.resolveColor(fakeDb(), mention, { network: true, _fetch: fakeFetch({ 'https://www.matchmypaintcolor.com/behr/timid-white-pr-w12': page }) });
  check('manufacturer refused (403) -> secondary reference used, source recorded', r1.resolved && r1.source_kind === 'secondary' && r1.source_url === 'https://www.matchmypaintcolor.com/behr/timid-white-pr-w12' && r1.attempts[0].status === 403, JSON.stringify(r1));
  check('first use writes the cache row with its source URL', writes.length === 1 && writes[0].source_url && writes[0].lookup_key === 'PR-W12' && writes[0].lrv_source === 'secondary');
  calls.length = 0;
  const cached = await P.resolveColor(fakeDb([{ brand_key: 'behr', code_key: 'PR-W12', code: 'PR-W12', name: 'Timid White', hex: '#EDE7E0', lrv: 81, lrv_source: 'secondary', source_url: 'https://example.test/c', source_kind: 'secondary' }]), mention, { network: true, _fetch: fakeFetch({}) });
  check('a cached color is used without any network call', cached.resolved && cached.from_cache && calls.length === 0);
  const none = await P.resolveColor(fakeDb(), mention, { network: true, _fetch: fakeFetch({}) });
  check('nothing readable -> unresolved, with what was tried', none.resolved === false && none.attempts.length >= 2);
  const off = await P.resolveColor(fakeDb(), mention, { network: false });
  check('lookup turned off -> unresolved, no fetch', off.resolved === false && /off/.test(off.reason));

  console.log('\nEvidence block');
  const ev = await P.evidenceFor(fakeDb(), { texts: ['Our chosen color is Behr Timid White (PR-W12), which is similar to our current color.'], network: true, _fetch: fakeFetch({ 'https://www.matchmypaintcolor.com/behr/timid-white-pr-w12': page }) });
  check('evidence names hex, LRV, family, undertone and source', /#EDE7E0/.test(ev.text) && /LRV 81/.test(ev.text) && /off-white/.test(ev.text) && /warm/.test(ev.text) && /matchmypaintcolor/.test(ev.text));
  check('evidence says no measurable standards are configured', /no measurable paint standards configured/.test(ev.text));
  check('evidence weighs the similar-to-current claim against the photos', ev.claims_similar_to_existing && /similar to the home's current color/.test(ev.text));
  const ev2 = await P.evidenceFor(fakeDb(), { texts: ['Repaint with Behr Timid White (PR-W12).'], standards: std, network: true, _fetch: fakeFetch({ 'https://www.matchmypaintcolor.com/behr/timid-white-pr-w12': page }) });
  check('configured standards are checked and cited in the evidence', /Design Guidelines Sec\. 4\.2/.test(ev2.text) && /meets/.test(ev2.text) && !/DOES NOT MEET/.test(ev2.text), ev2.text);
  const ev3 = await P.evidenceFor(fakeDb(), { texts: ['We are adding a fence.'] });
  check('no color named -> empty evidence', ev3.text === '' && ev3.colors.length === 0);
  const ev4 = await P.evidenceFor(fakeDb(), { texts: ['Behr Timid White (PR-W12)'], network: false });
  check('unresolved color: evidence never states an LRV or hex', /NOT verified/.test(ev4.text) && !/LRV \d/.test(ev4.text) && !/#[0-9A-F]{6}/.test(ev4.text));

  console.log('\nNo community is hard-coded');
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'lib', 'acc', 'paint_colors.js'), 'utf8');
  check('paint_colors.js names no community', !/canyon\s*gate|waterview|lakes of pine|quail ridge|still creek|august meadows|eaglewood/i.test(src));

  console.log(failures ? `\n${failures} FAILED\n` : '\nall passed\n');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
