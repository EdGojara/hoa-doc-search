// ============================================================================
// lib/acc/paint_colors.js  (Ed 2026-11-29)
// ----------------------------------------------------------------------------
// MANUFACTURER PAINT COLORS AS EVIDENCE. Ed: Annie "should be capable of
// researching manufacturer paint colors by name and code, understanding their
// color characteristics and determining whether they comply with the
// association's architectural guidelines ... a standard capability across all
// associations."
//
// What it does, for any application text that names a paint color:
//   1. PARSE    find "<brand> <name> (<code>)" mentions (Behr, Sherwin-Williams,
//               Benjamin Moore, PPG/Glidden, Valspar), in any order ("Timid
//               White from Behr", "SW 7005 Pure White", "Behr PR-W12").
//   2. RESOLVE  name and/or code -> hex, RGB, LRV, family, undertone, from the
//               cache (acc_paint_colors, migration 611) or, on first use, from
//               the manufacturer's public color page (then a secondary public
//               reference), with the source URL recorded on the row. Nothing is
//               invented: an unresolved color is reported as unresolved.
//   3. COMPUTE  CIE Lab from the hex, LRV from relative luminance when the
//               source gives none (labelled "computed"), a white / off-white /
//               neutral / earth tone / saturated classification, undertone, and
//               CIEDE2000 distance to an existing or reference color.
//   4. CHECK    the association's own paint standards
//               (communities.acc_paint_standards, migration 611): LRV range,
//               allowed / prohibited families, closeness to the existing color,
//               approved palettes, each with its document citation. Nothing is
//               hard-coded to a community; with no standards configured the
//               block says so and the reviewer applies the governing documents
//               retrieved for the review.
//   5. EVIDENCE a plain-text block the ACC engine reads with the application.
//
// The math and parsing are pure (no DB, no network) and unit-tested
// (tests/test_acc_paint_colors.js). Network lookups are off in tests and can be
// turned off in production with ACC_PAINT_LOOKUP=off. Fetches identify this
// client honestly; a manufacturer site that refuses automated requests is not
// worked around, the next public reference is tried and the source recorded.
// ============================================================================

// ---------------------------------------------------------------- brands
// key, display name, how it is written, its code shapes, and where its public
// color pages live. Code patterns are anchored to the brand nearby, so a bare
// number is never read as a color code.
const BRANDS = [
  {
    key: 'behr', name: 'Behr',
    alias: /\bbehr\b/i,
    code: /\b(?:PPU\d{1,2}-\d{1,2}[A-Z]?|PPL-\d{1,3}|PWN-\d{1,3}|PR-[A-Z]\d{1,2}|[A-Z]{2}-W\d{1,2}|HDC-[A-Z]{2,4}-\d{1,2}[A-Z]?|MQ\d{1,2}-\d{1,2}[A-Z]?|[MNST]\d{3}-\d[A-Z]?|DC-\d{3}|ECC-\d{1,2}-\d|UL\d{3}-\d{1,2}|BXC-\d{1,2}|W-[A-Z]-\d{3}|W-[A-Z]\d{3}|YL-W\d{1,2}|GR-W\d{1,2}|BL-W\d{1,2}|OR-W\d{1,2}|RD-W\d{1,2})\b/i,
    urls: (c) => [c.code && `https://www.behr.com/consumer/ColorDetailView/${c.code.toUpperCase()}`].filter(Boolean),
    secondary: (c) => [c.code && c.name && `https://www.matchmypaintcolor.com/behr/${slug(c.name)}-${c.code.toLowerCase()}`].filter(Boolean),
  },
  {
    key: 'sherwin_williams', name: 'Sherwin-Williams',
    alias: /\bsherwin[\s-]*williams?\b|\bS-?W\b(?=\s*-?\s*\d{4})/i,
    code: /\bSW\s?-?\s?\d{4}\b/i,
    urls: (c) => [c.code && `https://www.sherwin-williams.com/en-us/color/color-family/${c.code.replace(/\W/g, '').toLowerCase()}`].filter(Boolean),
    secondary: (c) => [c.code && c.name && `https://www.matchmypaintcolor.com/sherwin-williams/${slug(c.name)}-${c.code.replace(/\W/g, '').toLowerCase()}`].filter(Boolean),
  },
  {
    key: 'benjamin_moore', name: 'Benjamin Moore',
    alias: /\bbenjamin\s*moore\b|\bBM\b(?=\s*(?:OC|HC|AF|CSP|CC|\d))/i,
    code: /\b(?:OC-\d{1,3}|HC-\d{1,3}|AF-\d{1,3}|CSP-\d{1,4}|CC-\d{1,3}|2\d{3}-\d{2}|\d{3,4})\b/i,
    urls: (c) => [c.code && `https://www.benjaminmoore.com/en-us/paint-colors/color/${c.code.toLowerCase()}${c.name ? '/' + slug(c.name) : ''}`].filter(Boolean),
    secondary: (c) => [c.code && c.name && `https://www.matchmypaintcolor.com/benjamin-moore/${slug(c.name)}-${c.code.toLowerCase()}`].filter(Boolean),
  },
  {
    key: 'ppg', name: 'PPG',
    alias: /\bPPG\b|\bglidden\b|\bppg\s*pittsburgh\b/i,
    code: /\bPPG\d{4}-\d\b/i,
    urls: (c) => [c.code && `https://www.ppgpaints.com/color/color-families/${c.code.toLowerCase()}`].filter(Boolean),
    secondary: (c) => [c.code && c.name && `https://www.matchmypaintcolor.com/ppg/${slug(c.name)}-${c.code.toLowerCase()}`].filter(Boolean),
  },
  {
    key: 'valspar', name: 'Valspar',
    alias: /\bvalspar\b/i,
    code: /\b(?:\d{4}-\d{1,2}[A-Z]?|V\d{3}|CI\s?\d{3})\b/i,
    urls: (c) => [c.name && `https://www.valspar.com/en/colors/browse-colors/${slug(c.name)}`].filter(Boolean),
    secondary: (c) => [c.code && c.name && `https://www.matchmypaintcolor.com/valspar/${slug(c.name)}-${c.code.toLowerCase()}`].filter(Boolean),
  },
];
const BRAND_BY_KEY = Object.fromEntries(BRANDS.map((b) => [b.key, b]));

function slug(s) { return String(s || '').toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''); }
function normCode(code) { return String(code || '').toUpperCase().replace(/\s+/g, '').replace(/^SW-?/, 'SW'); }
function normName(name) { return String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); }

// ---------------------------------------------------------------- parsing
// Words that end a color name or are never part of one.
const STOP = new Set(['we', 'i', 'they', 'he', 'she', 'you', 'us', 'hi', 'hello', 'dear', 'thanks', 'please', 'the', 'a', 'an', 'our', 'my', 'is', 'was', 'and', 'or', 'with', 'for', 'paint', 'color', 'colour', 'in', 'by', 'from', 'of', 'to', 'which', 'that', 'will', 'be', 'all', 'one', 'chosen', 'using', 'use', 'exterior', 'interior', 'premium', 'plus', 'ultra', 'marquee', 'dynasty', 'satin', 'flat', 'eggshell', 'gloss', 'semi', 'duration', 'emerald', 'superpaint', 'aura', 'regal', 'select', 'body', 'trim', 'siding', 'house', 'shutters', 'door', 'doors', 'garage', 'proposed', 'existing', 'current', 'new', 'this', 'it', 'similar', 'match', 'matching', 'homeowner', 'brand', 'name', 'code', 'number']);

function titleRun(tokens, fromEnd) {
  // Capitalized run of up to 4 words, read away from the brand/code anchor.
  const seq = fromEnd ? tokens.slice().reverse() : tokens;
  const out = [];
  for (const t of seq) {
    const w = t.replace(/[^A-Za-z'’&-]/g, '');
    if (!w) { if (out.length) break; else continue; }
    if (STOP.has(w.toLowerCase())) { if (out.length) break; else continue; }
    if (!/^[A-Z]/.test(w)) { if (out.length) break; else continue; }
    // A shouted label ("ALREADY ON FILE", "NOTE") is not a color name; a code-like
    // token is removed before this point.
    if (w.length > 1 && w === w.toUpperCase()) { if (out.length) break; else continue; }
    out.push(w);
    if (out.length >= 4) break;
  }
  return (fromEnd ? out.reverse() : out).join(' ') || null;
}

// Role of a mention: the proposed color, or the home's existing color.
const EXISTING_CUE = /\b(?:existing|current(?:ly)?|presently|today|original|was painted|is painted|now)\b/i;
const PROPOSED_CUE = /\b(?:propos\w*|chosen|choose|chose|selected|new\s+(?:\w+\s+)?colou?r|will be|will (?:be )?(?:paint|use)\w*|repaint\w*|using|apply|match(?:es|ing)?\s+(?:the\s+)?(?:existing|current))\b/i;

/**
 * Find paint color mentions in free text.
 * Returns [{ brand, brand_key, name, code, role: 'proposed'|'existing'|'unknown', text }]
 * Deduplicated by brand + code (or brand + name).
 */
// Codes that name their brand on their own ("SW 7005", "PPG1061-1").
const SELF_IDENTIFYING = [['sherwin_williams', /\bSW\s?-?\s?\d{4}\b/i], ['ppg', /\bPPG\d{4}-\d\b/i]];
const CLEAN_ALIAS = new RegExp(BRANDS.map((b) => b.alias.source).join('|'), 'gi');

// One clause ("Body SW 7005 Pure White by Sherwin-Williams") -> one mention.
// Brand from the clause, else the clause's own self-identifying code, else the
// brand named earlier in the same sentence ("Benjamin Moore, Barbados Sand 1094").
function mentionInClause(clause, inheritedBrand) {
  let b = BRANDS.find((x) => x.alias.test(clause)) || null;
  let codeM = null;
  if (!b) for (const [key, re] of SELF_IDENTIFYING) { const m = clause.match(re); if (m) { b = BRAND_BY_KEY[key]; codeM = m; break; } }
  const named = !!b;
  if (!b) b = inheritedBrand;
  if (!b) return null;
  if (!codeM) codeM = clause.match(new RegExp(b.code.source, 'i'));
  // A bare number is a code only next to a brand named in this sentence.
  if (codeM && /^\d+$/.test(codeM[0]) && !named && !inheritedBrand) codeM = null;
  const code = codeM ? normCode(codeM[0]) : null;
  const rest = clause.replace(CLEAN_ALIAS, ' | ').replace(new RegExp(b.code.source, 'gi'), ' | ').replace(/[()"“”]/g, ' ');
  // The longest capitalized run in what is left is the color name.
  let name = null;
  for (const seg of rest.split('|')) {
    const run = titleRun(seg.split(/\s+/), false) || titleRun(seg.split(/\s+/), true);
    if (run && !/^(?:Pro|Paint|Paints|Company|Co|Exterior|Interior)$/i.test(run) && (!name || run.length > name.length)) name = run;
  }
  if (!code && !name) return { brandOnly: b };
  return { b, code, name };
}

function parseColorMentions(text) {
  const src = String(text || '').replace(/\r/g, '');
  const out = [];
  const seen = new Set();
  for (const sentence of src.split(/(?<=[.!?])\s+|\n+/)) {
    if (!sentence.trim()) continue;
    let inherited = null;
    for (const clause of sentence.split(/[;,]|\s+\band\b\s+(?=[A-Z])/)) {
      if (!clause.trim()) continue;
      const m = mentionInClause(clause, inherited);
      if (!m) continue;
      if (m.brandOnly) { inherited = m.brandOnly; continue; }
      inherited = m.b;
      const cueText = clause + ' ' + sentence;
      const role = EXISTING_CUE.test(clause) && !PROPOSED_CUE.test(clause) ? 'existing'
        : PROPOSED_CUE.test(cueText) || /\b(?:our|my) (?:chosen|new)\b/i.test(cueText) ? 'proposed' : 'unknown';
      const key = `${m.b.key}|${m.code || normName(m.name)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ brand: m.b.name, brand_key: m.b.key, name: m.name || null, code: m.code, role, text: sentence.replace(/\s+/g, ' ').trim().slice(0, 240) });
    }
  }
  // The same color named by code in one place and by name in another is one color.
  return out.filter((x, i) => !(x.code == null && out.some((y, j) => j !== i && y.brand_key === x.brand_key && y.code && normName(y.name) === normName(x.name))));
}

/** "similar to our current color", "matches the existing", "same color". */
function claimsSimilarToExisting(text) {
  return /\b(?:similar|close|comparable|almost the same|nearly the same|same|match(?:es|ing)?|like)\b[^.\n]{0,40}\b(?:current|existing|present|original)\s+(?:color|colour|paint)\b|\bsame\s+(?:color|colour)\b|\b(?:current|existing)\s+(?:color|colour)\b[^.\n]{0,30}\b(?:similar|same|match)/i.test(String(text || ''));
}

// ---------------------------------------------------------------- color math
function hexToRgb(hex) {
  const h = String(hex || '').trim().replace(/^#/, '');
  if (!/^[0-9a-f]{6}$/i.test(h)) return null;
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
}
function rgbToHex(rgb) { return '#' + rgb.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('').toUpperCase(); }
const lin = (v) => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
function rgbToXyz(rgb) {
  const [r, g, b] = rgb.map(lin);
  return [0.4124564 * r + 0.3575761 * g + 0.1804375 * b, 0.2126729 * r + 0.7151522 * g + 0.0721750 * b, 0.0193339 * r + 0.1191920 * g + 0.9503041 * b];
}
function xyzToLab([x, y, z]) {
  const W = [0.95047, 1.0, 1.08883];
  const f = (t) => (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116);
  const [fx, fy, fz] = [x / W[0], y / W[1], z / W[2]].map(f);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}
function rgbToLab(rgb) { return xyzToLab(rgbToXyz(rgb)); }
/** LRV (0-100) as relative luminance Y x 100. Manufacturer LRVs are measured; this is an estimate from the hex. */
function lrvFromRgb(rgb) { return Math.round(rgbToXyz(rgb)[1] * 1000) / 10; }
function lch(lab) { const [L, a, b] = lab; const C = Math.hypot(a, b); let h = Math.atan2(b, a) * 180 / Math.PI; if (h < 0) h += 360; return { L, C, h }; }

/** CIEDE2000 colour difference. ~1 barely perceptible, 2-3 close, 5+ clearly different, 10+ a different color. */
function deltaE2000(lab1, lab2) {
  const [L1, a1, b1] = lab1; const [L2, a2, b2] = lab2;
  const rad = Math.PI / 180;
  const C1 = Math.hypot(a1, b1); const C2 = Math.hypot(a2, b2); const Cb = (C1 + C2) / 2;
  const G = 0.5 * (1 - Math.sqrt(Cb ** 7 / (Cb ** 7 + 25 ** 7)));
  const a1p = (1 + G) * a1; const a2p = (1 + G) * a2;
  const C1p = Math.hypot(a1p, b1); const C2p = Math.hypot(a2p, b2);
  const hp = (a, b) => { if (a === 0 && b === 0) return 0; const h = Math.atan2(b, a) / rad; return h >= 0 ? h : h + 360; };
  const h1p = hp(a1p, b1); const h2p = hp(a2p, b2);
  const dLp = L2 - L1; const dCp = C2p - C1p;
  let dhp = 0;
  if (C1p * C2p !== 0) { dhp = h2p - h1p; if (dhp > 180) dhp -= 360; else if (dhp < -180) dhp += 360; }
  const dHp = 2 * Math.sqrt(C1p * C2p) * Math.sin((dhp / 2) * rad);
  const Lbp = (L1 + L2) / 2; const Cbp = (C1p + C2p) / 2;
  let hbp = h1p + h2p;
  if (C1p * C2p !== 0) { if (Math.abs(h1p - h2p) > 180) hbp = (h1p + h2p < 360) ? (h1p + h2p + 360) / 2 : (h1p + h2p - 360) / 2; else hbp = (h1p + h2p) / 2; }
  const T = 1 - 0.17 * Math.cos((hbp - 30) * rad) + 0.24 * Math.cos(2 * hbp * rad) + 0.32 * Math.cos((3 * hbp + 6) * rad) - 0.20 * Math.cos((4 * hbp - 63) * rad);
  const dTheta = 30 * Math.exp(-(((hbp - 275) / 25) ** 2));
  const Rc = 2 * Math.sqrt(Cbp ** 7 / (Cbp ** 7 + 25 ** 7));
  const Sl = 1 + (0.015 * (Lbp - 50) ** 2) / Math.sqrt(20 + (Lbp - 50) ** 2);
  const Sc = 1 + 0.045 * Cbp; const Sh = 1 + 0.015 * Cbp * T;
  const Rt = -Math.sin(2 * dTheta * rad) * Rc;
  return Math.sqrt((dLp / Sl) ** 2 + (dCp / Sc) ** 2 + (dHp / Sh) ** 2 + Rt * (dCp / Sc) * (dHp / Sh));
}
function describeDeltaE(d) {
  if (d == null || !Number.isFinite(d)) return null;
  if (d < 1) return 'indistinguishable';
  if (d < 3) return 'very close (a difference most people would not notice on a house)';
  if (d < 6) return 'close (a noticeable but subtle shift)';
  if (d < 12) return 'related but clearly different';
  return 'a different color';
}

// White / off-white / neutral / earth tone / saturated, and undertone, from Lab.
// Thresholds are color-science conventions, not any association's rule: the
// association's own standards (below) decide what is allowed.
function classify(lab) {
  const { L, C, h } = lch(lab);
  let family;
  if (L >= 90 && C <= 4) family = 'white';
  else if (L >= 82 && C <= 12) family = 'off-white';
  else if (C <= 6) family = L >= 70 ? 'light neutral' : L >= 35 ? 'neutral' : 'dark neutral';
  else if (C <= 35 && h >= 20 && h <= 110 && L >= 20 && L <= 85) family = 'earth tone';
  else if (C <= 18 && L >= 20) family = 'muted';
  else if (C > 40) family = 'saturated';
  else family = 'color';
  let undertone = null;
  if (C >= 1.5) {
    const warmth = (h <= 110 || h >= 330) ? 'warm' : (h >= 180 && h <= 300) ? 'cool' : 'neutral';
    const hueWord = (h < 25 || h >= 330) ? 'pink/rose' : h < 60 ? 'peach/tan' : h < 105 ? 'cream/yellow' : h < 165 ? 'green' : h < 260 ? 'blue/gray' : 'violet';
    undertone = `${warmth} (${hueWord})`;
  } else undertone = 'neutral (no visible undertone)';
  return { family, undertone, L: round1(L), C: round1(C), h: Math.round(h) };
}
const round1 = (n) => Math.round(n * 10) / 10;

/** Characteristics of a resolved color. color: { hex, lrv?, lrv_source? } */
function characterize(color) {
  const rgb = color.rgb || hexToRgb(color.hex);
  if (!rgb) return null;
  const lab = rgbToLab(rgb);
  const cls = classify(lab);
  const computed = lrvFromRgb(rgb);
  const lrv = Number.isFinite(Number(color.lrv)) && color.lrv !== null && color.lrv !== '' ? Number(color.lrv) : computed;
  return {
    hex: rgbToHex(rgb), rgb, lab: lab.map(round1), lrv, lrv_source: Number.isFinite(Number(color.lrv)) && color.lrv !== null && color.lrv !== '' ? (color.lrv_source || 'source') : 'computed_from_hex',
    lrv_computed: computed, family: color.family_override || cls.family, undertone: cls.undertone, lch: { L: cls.L, C: cls.C, h: cls.h },
  };
}

// ---------------------------------------------------------------- standards
// An association's paint standards (communities.acc_paint_standards). Shape:
// { citation, library_document_id, applies_to: ['body','trim',...],
//   lrv_min, lrv_max, families_allowed: [...], families_prohibited: [...],
//   max_delta_e_from_existing, approved_palettes: [{ brand, codes: [...] }],
//   notes }
function checkAgainstStandards(ch, standards, { existing = null, color = null } = {}) {
  const s = standards && typeof standards === 'object' ? standards : null;
  const checks = [];
  if (!s) return { configured: false, checks, pass: null };
  const cite = s.citation || null;
  const num = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
  if (num(s.lrv_min) != null) checks.push({ rule: `LRV at least ${num(s.lrv_min)}`, value: ch.lrv, pass: ch.lrv >= num(s.lrv_min), citation: cite });
  if (num(s.lrv_max) != null) checks.push({ rule: `LRV at most ${num(s.lrv_max)}`, value: ch.lrv, pass: ch.lrv <= num(s.lrv_max), citation: cite });
  const fam = String(ch.family || '').toLowerCase();
  const famList = (a) => (Array.isArray(a) ? a.map((x) => String(x).toLowerCase()) : []);
  const famMatch = (list) => list.some((f) => fam === f || fam.includes(f) || (f === 'white' && fam === 'off-white' && false));
  if (famList(s.families_allowed).length) checks.push({ rule: `family is one of: ${famList(s.families_allowed).join(', ')}`, value: ch.family, pass: famMatch(famList(s.families_allowed)), citation: cite });
  if (famList(s.families_prohibited).length) checks.push({ rule: `family is not: ${famList(s.families_prohibited).join(', ')}`, value: ch.family, pass: !famMatch(famList(s.families_prohibited)), citation: cite });
  if (num(s.max_delta_e_from_existing) != null) {
    const d = existing && existing.lab ? deltaE2000(ch.lab, existing.lab) : null;
    checks.push({ rule: `within ΔE ${num(s.max_delta_e_from_existing)} of the existing color`, value: d == null ? 'existing color not identified' : round1(d), pass: d == null ? null : d <= num(s.max_delta_e_from_existing), citation: cite });
  }
  if (Array.isArray(s.approved_palettes) && s.approved_palettes.length && color) {
    const onPalette = s.approved_palettes.some((p) => normName(p.brand).replace(/\s/g, '') === normName(color.brand).replace(/\s/g, '') && (p.codes || []).map(normCode).includes(normCode(color.code)));
    checks.push({ rule: 'on the approved palette', value: color.code || color.name, pass: onPalette, citation: cite });
  }
  const decided = checks.filter((c) => c.pass !== null);
  return { configured: true, checks, pass: decided.length ? decided.every((c) => c.pass) : null, citation: cite, notes: s.notes || null };
}

// ---------------------------------------------------------------- lookup
function lookupEnabled() { return !/^(0|false|off|no|disabled)$/i.test(String(process.env.ACC_PAINT_LOOKUP || '').trim()); }
const UA = 'trustEd-ACC-paint-lookup/1.0 (architectural review reference lookup)';

/** Pull hex / LRV / family from a color page's HTML. Pure; unit-tested. */
function parseColorPage(html) {
  const t = String(html || '');
  if (!t) return null;
  const text = t.replace(/<script[\s\S]*?<\/script>/gi, (s) => (/ld\+json|__NEXT_DATA__|colorData|"hex"/i.test(s) ? s : ' ')).replace(/<style[\s\S]*?<\/style>/gi, ' ');
  let hex = null; let lrv = null; let family = null; let description = null;
  const hexM = text.match(/"hex(?:Code|Value)?"\s*:\s*"#?([0-9a-f]{6})"/i) || text.match(/\bhex(?:\s*code)?\b[^#<]{0,40}#\s?([0-9a-f]{6})\b/i) || text.match(/\bHEX\b[^A-Za-z0-9]{0,20}([0-9a-f]{6})\b/i);
  if (hexM) hex = '#' + hexM[1].toUpperCase();
  if (!hex) { const rgbM = text.match(/\bRGB\b[^0-9]{0,20}(\d{1,3})\s*[,/ ]\s*(\d{1,3})\s*[,/ ]\s*(\d{1,3})/i); if (rgbM) hex = rgbToHex([+rgbM[1], +rgbM[2], +rgbM[3]]); }
  const lrvM = text.match(/"lrv"\s*:\s*"?(\d{1,2}(?:\.\d+)?)/i) || text.match(/\b(?:LRV|Light Reflectance Value)\b[^0-9]{0,30}(\d{1,2}(?:\.\d+)?)/i);
  if (lrvM) { const v = Number(lrvM[1]); if (v > 0 && v <= 100) lrv = v; }
  const famM = text.match(/"(?:colorFamily|family)"\s*:\s*"([^"]{3,40})"/i) || text.match(/\b([A-Z][a-z]+)\s+Color Family\b/);
  if (famM) family = famM[1].trim();
  const descM = text.match(/<meta\s+name="description"\s+content="([^"]{20,400})"/i);
  if (descM) description = descM[1].replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'").trim();
  if (!hex) return null;
  return { hex, lrv, family, description };
}

async function fetchPage(url, { _fetch } = {}) {
  const f = _fetch || (typeof fetch === 'function' ? fetch : null);
  if (!f) return { ok: false, status: 0, error: 'fetch unavailable' };
  const ctl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), 8000) : null;
  try {
    const r = await f(url, { headers: { 'User-Agent': UA, Accept: 'text/html,application/json' }, redirect: 'follow', signal: ctl ? ctl.signal : undefined });
    const body = r.ok ? await r.text() : '';
    return { ok: r.ok, status: r.status, body };
  } catch (e) { return { ok: false, status: 0, error: e.message }; }
  finally { if (timer) clearTimeout(timer); }
}

async function cacheGet(supabase, brandKey, code, name) {
  if (!supabase) return null;
  try {
    let q = supabase.from('acc_paint_colors').select('*').eq('brand_key', brandKey).limit(1);
    q = code ? q.eq('code_key', normCode(code)) : q.eq('name_key', normName(name));
    const { data, error } = await q;
    if (error) { if (!/acc_paint_colors|does not exist|schema cache/i.test(error.message || '')) console.warn('[acc paint] cache read failed:', error.message); return null; }
    return data && data[0] ? data[0] : null;
  } catch (e) { console.warn('[acc paint] cache read failed:', e.message); return null; }
}
async function cachePut(supabase, row) {
  if (!supabase) return { stored: false };
  try {
    const { error } = await supabase.from('acc_paint_colors').upsert(row, { onConflict: 'brand_key,lookup_key' });
    if (error) { console.warn('[acc paint] cache write skipped (apply migration 611?):', error.message); return { stored: false, error: error.message }; }
    return { stored: true };
  } catch (e) { console.warn('[acc paint] cache write skipped:', e.message); return { stored: false, error: e.message }; }
}

/**
 * Resolve one mention to manufacturer data. Returns
 * { resolved: true, brand, code, name, hex, lrv, lrv_source, family, description, source_url, source_kind, characteristics }
 * or { resolved: false, brand, code, name, attempts: [{ url, status }] }.
 */
async function resolveColor(supabase, mention, { _fetch, network = lookupEnabled() } = {}) {
  const b = BRAND_BY_KEY[mention.brand_key];
  if (!b) return { resolved: false, ...mention, attempts: [], reason: 'unknown brand' };
  const cached = await cacheGet(supabase, b.key, mention.code, mention.name);
  const fromRow = (row, extra = {}) => {
    const ch = characterize({ hex: row.hex, lrv: row.lrv, lrv_source: row.lrv_source, family_override: null });
    return { resolved: true, brand: b.name, brand_key: b.key, code: row.code || mention.code || null, name: row.name || mention.name || null, hex: ch.hex, lrv: ch.lrv, lrv_source: ch.lrv_source,
      manufacturer_family: row.family || null, description: row.description || null, source_url: row.source_url, source_kind: row.source_kind, fetched_at: row.fetched_at || null, characteristics: ch, role: mention.role, ...extra };
  };
  if (cached && cached.hex) return fromRow(cached, { from_cache: true });
  const attempts = [];
  if (!network) return { resolved: false, ...mention, brand: b.name, attempts, reason: 'lookup turned off' };
  const tries = [...b.urls(mention).map((u) => ({ url: u, kind: 'manufacturer' })), ...b.secondary(mention).map((u) => ({ url: u, kind: 'secondary' }))];
  for (const t of tries) {
    const r = await fetchPage(t.url, { _fetch });
    attempts.push({ url: t.url, status: r.status, ok: r.ok });
    if (!r.ok) continue;
    const parsed = parseColorPage(r.body);
    if (!parsed) continue;
    const row = {
      brand: b.name, brand_key: b.key, code: mention.code || null, code_key: mention.code ? normCode(mention.code) : null,
      name: mention.name || null, name_key: mention.name ? normName(mention.name) : null,
      lookup_key: mention.code ? normCode(mention.code) : normName(mention.name),
      hex: parsed.hex, lrv: parsed.lrv, lrv_source: parsed.lrv != null ? (t.kind === 'manufacturer' ? 'manufacturer' : 'secondary') : 'computed_from_hex',
      family: parsed.family, description: parsed.description, source_url: t.url, source_kind: t.kind, fetched_at: new Date().toISOString(),
    };
    if (row.lrv == null) row.lrv = null;
    await cachePut(supabase, row);
    return fromRow(row, { attempts });
  }
  return { resolved: false, ...mention, brand: b.name, attempts, reason: 'no public color page could be read' };
}

// ---------------------------------------------------------------- evidence
const fmtRgb = (rgb) => (rgb ? rgb.join(', ') : '');
function colorLine(c) {
  if (!c.resolved) {
    const tried = (c.attempts || []).map((a) => `${a.url} (${a.status || 'no response'})`).join('; ');
    return `- ${c.brand} ${c.name || ''}${c.code ? ` (${c.code})` : ''}: identified by brand and ${c.code ? 'code' : 'name'}, manufacturer data NOT verified (${c.reason || 'unresolved'}${tried ? '; tried ' + tried : ''}). Do not state its LRV or hex; the brand and color name/code are still a complete color specification.`;
  }
  const ch = c.characteristics;
  return `- ${c.brand} ${c.name || ''}${c.code ? ` (${c.code})` : ''}${c.role && c.role !== 'unknown' ? ` [${c.role}]` : ''}: hex ${ch.hex} (RGB ${fmtRgb(ch.rgb)}), LRV ${ch.lrv}${ch.lrv_source === 'computed_from_hex' ? ' (computed from the hex; the manufacturer LRV was not available)' : ch.lrv_source === 'secondary' ? ' (as published by a secondary reference; computed from the hex: ' + ch.lrv_computed + ')' : ''}, family: ${ch.family}${c.manufacturer_family ? ` (manufacturer: ${c.manufacturer_family})` : ''}, undertone: ${ch.undertone}. Lab L*${ch.lab[0]} a*${ch.lab[1]} b*${ch.lab[2]}. Source: ${c.source_url} (${c.source_kind}${c.fetched_at ? ', retrieved ' + String(c.fetched_at).slice(0, 10) : ''}${c.source_kind === 'secondary' && (c.attempts || []).some((a) => !a.ok) ? '; the manufacturer page did not answer an automated lookup: ' + c.attempts.filter((a) => !a.ok).map((a) => `${a.url} (${a.status || 'no response'})`).join(', ') : ''}).${c.description ? ` Manufacturer description: "${c.description.slice(0, 200)}"` : ''}`;
}

/**
 * The paint-color evidence for an application. texts: every text about the
 * application (extracted details, typed details, the homeowner's replies, a
 * staff cover note). standards: the community's acc_paint_standards (or null).
 * Returns { colors, claims_similar_to_existing, standards_check, text } ; text is '' when no color is named.
 */
async function evidenceFor(supabase, { texts = [], standards = null, _fetch, network } = {}) {
  const all = (Array.isArray(texts) ? texts : [texts]).filter(Boolean).join('\n\n');
  const mentions = parseColorMentions(all);
  if (!mentions.length) return { colors: [], claims_similar_to_existing: false, standards_check: null, text: '' };
  const colors = [];
  for (const m of mentions.slice(0, 6)) colors.push(await resolveColor(supabase, m, { _fetch, network }));
  const similar = claimsSimilarToExisting(all);
  const proposed = colors.filter((c) => c.role !== 'existing');
  const existing = colors.find((c) => c.role === 'existing' && c.resolved) || null;
  const lines = ['PAINT COLOR EVIDENCE (manufacturer data, lib/acc/paint_colors; use it, do not re-ask for what it identifies):'];
  for (const c of colors) lines.push(colorLine(c));
  let standardsCheck = null;
  for (const c of proposed.filter((x) => x.resolved)) {
    if (existing) {
      const d = deltaE2000(c.characteristics.lab, existing.characteristics.lab);
      lines.push(`- Closeness to the existing ${existing.brand} ${existing.name || existing.code}: ΔE2000 ${round1(d)}, ${describeDeltaE(d)}.`);
    }
    standardsCheck = checkAgainstStandards(c.characteristics, standards, { existing: existing && existing.characteristics, color: c });
    if (standardsCheck.configured) {
      lines.push(`- The association's paint standards${standardsCheck.citation ? ' (' + standardsCheck.citation + ')' : ''}: ${standardsCheck.checks.length ? standardsCheck.checks.map((k) => `${k.rule}: ${k.value} -> ${k.pass === null ? 'cannot be checked' : k.pass ? 'meets' : 'DOES NOT MEET'}`).join('; ') : 'no measurable rule configured'}.${standardsCheck.notes ? ' Notes: ' + standardsCheck.notes : ''}`);
    }
  }
  if (!standards) lines.push("- This association has no measurable paint standards configured (no palette, LRV range or family list on file). Decide under the governing-document provisions retrieved for this review (for example, color and harmony with existing structures), using the color data above.");
  if (similar) lines.push(`- The homeowner states the proposed color is similar to the home's current color. Weigh that against the photos: if the photos show a light/neutral body consistent with the proposed color's family and undertone, the statement is corroborated; note any color cast in scanned or printed photos before concluding otherwise.`);
  return { colors, claims_similar_to_existing: similar, standards_check: standardsCheck, text: lines.join('\n') };
}

/** The community's configured paint standards (migration 611), or null. Tolerant before 611. */
async function standardsFor(supabase, communityId) {
  if (!supabase || !communityId) return null;
  try {
    const { data, error } = await supabase.from('communities').select('acc_paint_standards').eq('id', communityId).maybeSingle();
    if (error) { if (!/acc_paint_standards|does not exist|schema cache/i.test(error.message || '')) console.warn('[acc paint] standards read failed:', error.message); return null; }
    const s = data && data.acc_paint_standards;
    return s && typeof s === 'object' && Object.keys(s).length ? s : null;
  } catch (e) { console.warn('[acc paint] standards read failed:', e.message); return null; }
}

module.exports = {
  BRANDS, parseColorMentions, claimsSimilarToExisting, hexToRgb, rgbToHex, rgbToLab, lrvFromRgb, deltaE2000, describeDeltaE,
  classify, characterize, checkAgainstStandards, parseColorPage, resolveColor, evidenceFor, standardsFor, normCode, normName,
};
