// =============================================================================
// lib/brand.js — Bedrock brand single source of truth (server-side)
// =============================================================================
//
// To rebrand the entire system: edit this file. Every PDF, email subject,
// generated letter, server-rendered HTML page reads from BRAND.
//
// Frontend equivalent: public/brand.css (color/font tokens as CSS variables
// and reusable wordmark/cornerstone classes). When you change colors here,
// update them in public/brand.css too.
//
// 2026-05-31 brand refresh — three-division architecture:
//   BRAND.parent  = Bedrock (master brand, corporate/website use)
//   BRAND.service = Bedrock Association Management (BAM) — the management firm
//   BRAND.tech    = Bedrock Intelligence (BI)            — the technology arm,
//                   which builds + ships trustEd
//
// Master mark: a gold "B" letterform with stepped-column internals — captures
// "bedrock = foundation + structure" without being heavy-handed. Heritage Gold
// (#D4AF37) preserved from the previous brand so all existing customer
// recognition equity carries forward.
//
// =============================================================================

// The approved logo files (see BRAND.officialLogoImg). Read once per process.
const OFFICIAL_LOGO_FILES = Object.freeze({
  standard: ['logos', 'bedrock_logo.png'],
  reversed: ['brand-assets', 'bedrock-lockup-reversed.png'],
});
const _officialLogoCache = new Map();
function officialLogoDataUri(variant) {
  const f = OFFICIAL_LOGO_FILES[variant];
  if (!f) throw new Error(`unknown logo variant ${variant}`);
  if (_officialLogoCache.has(variant)) return _officialLogoCache.get(variant);
  let uri = '';
  try {
    const path = require('path');
    uri = `data:image/png;base64,${require('fs').readFileSync(path.join(__dirname, '..', 'public', ...f)).toString('base64')}`;
  } catch (e) { console.warn('[brand] official logo not readable:', variant, e.message); }
  _officialLogoCache.set(variant, uri);
  return uri;
}

const BRAND = ({
  // ---------------------------------------------------------------------------
  // Parent brand — Bedrock (the master entity). Use on website, corporate
  // marketing material, press, deck title slides. The three divisions
  // (BAM, BI, trustEd) ladder up to this.
  // ---------------------------------------------------------------------------
  parent: Object.freeze({
    name: 'Bedrock',
    descriptor: 'Built on a foundation of trust.',
    longTagline: 'Built on a foundation of trust. Driven by clarity. Powered by intelligence.',
    pillars: ['Trust', 'Clarity', 'Intelligence'],
    pillarsUpper: 'TRUST · CLARITY · INTELLIGENCE',
    threeDivisionsUpper: 'ONE BRAND. THREE DIVISIONS. ENDLESS POSSIBILITIES.',
  }),

  // ---------------------------------------------------------------------------
  // Service side — Bedrock Association Management (the management firm)
  // Use on: homeowner correspondence, board letters, budgets, estoppels,
  // coupon books, ARC decision letters, vendor RFPs (when issued on behalf
  // of the management firm), invoices.
  // ---------------------------------------------------------------------------
  service: Object.freeze({
    legal: 'Bedrock Association Management, LLC',
    name: 'Bedrock Association Management',
    short: 'Bedrock',
    descriptor: 'Association Management',
    tagline: 'Community. Simplified.',
    taglineUpper: 'COMMUNITY. SIMPLIFIED.',
    city: 'Sugar Land, Texas',
    cityShort: 'Sugar Land, TX',
    serviceArea: 'Houston-area HOAs',
    address: '1601 Industrial Blvd, Ste 2880',   // office moved Nov 2026 (Ed 2026-11-20); format "Ste 2880" (Ed 2026-12-02)
    addressCityStateZip: 'Sugar Land, TX 77478',
    addressInline: '1601 Industrial Blvd, Ste 2880, Sugar Land, TX 77478',
    phone: '(832) 588-2485',
    phoneRaw: '8325882485',
    email: 'info@bedrocktx.com',
    website: 'bedrocktx.com',
    websiteUrl: 'https://bedrocktx.com',
  }),

  // ---------------------------------------------------------------------------
  // Technology side — Bedrock Intelligence (ships trustEd)
  // Use on: trustEd app UI, login screens, board pitch decks, vendor
  // benchmarking output, anything that's product-of-Bedrock-Intelligence.
  // ---------------------------------------------------------------------------
  tech: Object.freeze({
    name: 'Bedrock Intelligence',
    short: 'Bedrock Intelligence',
    descriptor: 'Intelligence',
    product: 'trustEd',
    productDescriptor: 'operations platform',
    productSubtitle: 'A Bedrock Intelligence platform',
    tagline: 'Calm in the chaos.',
    taglineUpper: 'CALM IN THE CHAOS',
    website: 'bedrocktxai.com',
    websiteUrl: 'https://bedrocktxai.com',
    appUrl: 'https://app.bedrocktxai.com',
  }),

  // ---------------------------------------------------------------------------
  // Color tokens — 2026-05-31 refresh.
  //   Heritage Gold (#D4AF37) preserved exactly to retain recognition equity.
  //   Deep Navy shifted slightly cooler (#0B1424 → #0B1D34) per the new
  //     brand guidelines.
  //   Stone (#6B7280) and Light Gray (#F2F4F7) introduced as new tertiary
  //     surface tokens. Use Stone for muted UI text on light backgrounds and
  //     Light Gray for low-contrast surface fills.
  // ---------------------------------------------------------------------------
  colors: Object.freeze({
    navy: '#0B1D34',          // primary deep navy — wordmark + dark surfaces
    navyDeep: '#0B1D34',      // alias retained for backward-compat callers
    navySoft: '#142A4A',      // softer navy for cards/panels on navy bg
    gold: '#D4AF37',          // Heritage Gold — unchanged from prior brand
    goldBright: '#e8c96e',    // hover/highlight gold
    stone: '#6B7280',         // muted UI text on light bg, secondary labels
    lightGray: '#F2F4F7',     // subtle surface fill, light card bg
    ink: '#e8ecf3',           // primary text on DARK bg
    inkSoft: '#a8b2c4',       // secondary text on dark bg
    inkFaint: '#5a6680',      // tertiary/labels on dark bg
    cream: '#F2F4F7',         // BAM background, light body (alias of lightGray)
    grey: '#6B7280',          // legacy alias for Stone
    rule: 'rgba(232, 236, 243, 0.08)',
    ruleStrong: 'rgba(232, 236, 243, 0.16)',
  }),

  // ---------------------------------------------------------------------------
  // Trusted product surface tokens — Issue #6 v3 canonical direction
  // (2026-09-29). Mirror of the --tx-* block in public/brand.css; change both.
  // ---------------------------------------------------------------------------
  productColors: Object.freeze({
    ivory: '#FAF8F4', surface: '#FFFFFF', quiet: '#F4F1EA', subtle: '#F1EEE7',
    rule: '#E4DFD4', ruleSoft: '#EFEBE2',
    text: '#15181D', text2: '#4A5260', muted: '#6E6A60',
    goldInk: '#8C6D1F', goldWash: '#F7F0DA',
    ok: '#1F5A3E', okBg: '#E6F0EA', warn: '#7A4A0E', warnBg: '#FBF0DE',
    info: '#244B73', infoBg: '#E7EEF7', bad: '#8A2A1F', badBg: '#F8E5E2',
    side: '#0B1D34', sideActive: '#16305A', sideText: '#AEB7C6',
    consoleBg: '#081527', consolePanel: '#0E2140', consoleRule: '#16294A',
  }),

  // ---------------------------------------------------------------------------
  // Typography — 2026-05-31 refresh.
  //   Cormorant family replaces Playfair Display for the serif. Semibold is
  //   the canonical wordmark weight; Garamond style with refined letterforms.
  //   Inter (sans) and JetBrains Mono (mono) retained.
  // ---------------------------------------------------------------------------
  fonts: Object.freeze({
    serif: "'Cormorant Garamond', 'Playfair Display', Georgia, 'Times New Roman', serif",
    sans: "'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
    mono: "'JetBrains Mono', ui-monospace, monospace",
    googleFontsUrl: 'https://fonts.googleapis.com/css2?family=Cormorant+Garamond:ital,wght@0,400;0,500;0,600;0,700;1,400&family=Inter:wght@300;400;500;600;700&family=JetBrains+Mono:wght@400;500&display=swap',
  }),

  // ---------------------------------------------------------------------------
  // Logo / mark file paths under /public/brand-assets/
  // ---------------------------------------------------------------------------
  logos: Object.freeze({
    fullLockup:     '/brand-assets/bedrock-lockup.svg',      // B-mark + BEDROCK wordmark, horizontal
    markEmail1x:    '/brand-assets/bedrock-mark-email-1x.png', // raster fallback for email clients
    markEmail2x:    '/brand-assets/bedrock-mark-email-2x.png',
    // Light-on-dark lockup (Ed 2026-10-21): built from bedrock-lockup.svg with only the
    // navy lettering (BEDROCK, tagline) set in brand cream colors.cream #F2F4F7; every gold element
    // is unchanged. Transparent PNG for navy / dark backgrounds. The original stays as is.
    fullLockupReversed:        '/brand-assets/bedrock-lockup-reversed.png',
    // Same, tagline omitted: polos, embroidery and other small uses where it would be unreadable.
    fullLockupReversedCompact: '/brand-assets/bedrock-lockup-reversed-compact.png',
    // Legacy aliases — older callers reference these keys; point at the new lockup
    bamFull:        '/brand-assets/bedrock-lockup.svg',
    bamMinimal:     '/brand-assets/bedrock-lockup.svg',
  }),

  // ---------------------------------------------------------------------------
  // Cornerstone mark — the new "B" letterform with stepped-column internals.
  // Inline SVG so it ships in every PDF / email without an external fetch.
  // Scales cleanly from favicon size (16px) up to letterhead hero (200px+).
  // ---------------------------------------------------------------------------

  /**
   * Renders the Bedrock B master mark. Returns an <img> tag referencing the
   * designer-produced SVG at /brand-assets/bedrock-mark.svg — the canonical
   * mark. The SVG is cached by the browser after first fetch and embeds
   * cleanly into puppeteer-rendered PDFs.
   *
   * The `opts.fill` / `opts.cutout` parameters are accepted for backward
   * compatibility but ignored — the master mark is gold-on-transparent and
   * works on any background.
   *
   * @param {object} [opts]
   * @param {number} [opts.height=36] - height in px
   * @param {string} [opts.label='Bedrock mark']
   * @returns {string} HTML-safe markup
   */
  cornerstoneSvg(opts = {}) {
    const height = opts.height || 36;
    const label = opts.label || 'Bedrock mark';
    return `<img src="/brand-assets/bedrock-mark.svg" alt="${label}" style="height:${height}px; width:auto; display:inline-block; vertical-align:middle;">`;
  },

  /**
   * The OFFICIAL Bedrock logo for generated documents (PDFs, letters, inserts), embedded as a data URI so a
   * puppeteer setContent render has no network dependency. Ed 2026-12-04: "Replace it with our official
   * Bedrock logo using the existing approved brand asset. Do not recreate, approximate or redesign the logo."
   * The files are the approved assets themselves, never redrawn:
   *   standard  public/logos/bedrock_logo.png                 the shared lockup every letter uses (Ed 2026-07-10)
   *   reversed  public/brand-assets/bedrock-lockup-reversed.png  the light-on-dark lockup for navy bars (Ed 2026-10-21)
   * (The former hand-drawn cornerstoneInlineSvg approximation was removed: Ed rejected it on 2026-06-04 and
   * again on 2026-12-04. tests/test_brand_official_logo.js keeps it from coming back.)
   * @param {object} [opts]
   * @param {'standard'|'reversed'} [opts.variant='standard']
   * @param {string} [opts.height='0.5in'] CSS height; width follows the file's own proportions
   * @returns {string} an <img> tag, or '' when the file cannot be read (logged; the document still renders)
   */
  officialLogoImg(opts = {}) {
    const uri = officialLogoDataUri(opts.variant || 'standard');
    if (!uri) return '';
    const height = opts.height || '0.5in';
    return `<img class="bedrock-official-logo" src="${uri}" alt="${opts.label || 'Bedrock Association Management'}" style="height:${height}; width:auto; display:block;">`;
  },

  // ---------------------------------------------------------------------------
  // Pre-rendered HTML lockups for the most common surfaces. The system has
  // three named lockups (parent / service / tech) per the 2026-05-31 brand
  // architecture; each renderer picks the lockup matching its audience.
  // ---------------------------------------------------------------------------

  /**
   * Parent-brand vertical lockup — for corporate/marketing surfaces.
   * Mark above "BEDROCK" wordmark in serif + the three-pillar strapline.
   */
  parentLockupVertical() {
    return `<div class="bedrock-lockup-vertical" style="display:flex; flex-direction:column; align-items:center; gap:14px;">
  ${this.cornerstoneSvg({ height: 72 })}
  <div style="font-family:${this.fonts.serif}; font-weight:600; font-size:32px; letter-spacing:0.04em; color:#fff; line-height:1;">
    BEDROCK
  </div>
  <div style="font-family:${this.fonts.sans}; font-size:11px; letter-spacing:0.18em; color:${this.colors.gold}; text-transform:uppercase;">
    ${this.parent.pillarsUpper}
  </div>
</div>`;
  },

  /**
   * Tech-side vertical lockup — Bedrock Intelligence + trustEd product.
   * Use for login screens, deck title slides, app loading screens.
   */
  techLockupVertical() {
    return `<div class="bi-lockup-vertical">
  ${this.cornerstoneSvg({ height: 64 })}
  <div class="bi-wordmark" style="font-family:${this.fonts.serif}; font-size:24px; font-weight:600; color:var(--ink, ${this.colors.ink}); margin-top:14px; letter-spacing:0.02em;">
    BEDROCK <span style="color:${this.colors.gold};">INTELLIGENCE</span>
  </div>
  <div class="bi-tagline" style="margin-top:6px; font-family:${this.fonts.sans}; font-size:11px; letter-spacing:0.16em; color:var(--ink-faint, ${this.colors.inkFaint}); text-transform:uppercase;">
    ${this.tech.product} · ${this.tech.productDescriptor}
  </div>
</div>`;
  },

  /**
   * Tech-side horizontal lockup — cornerstone left of wordmark.
   * Use for app top nav, header bars, email signatures.
   */
  techLockupHorizontal(opts = {}) {
    const productLine = opts.includeProduct !== false
      ? `<div class="bi-product-line" style="font-family:${this.fonts.sans}; font-size:11px; color:var(--ink-faint, ${this.colors.inkFaint}); letter-spacing:0.10em; text-transform:uppercase; margin-top:3px;">
           ${this.tech.product} · ${this.tech.productDescriptor}
         </div>`
      : '';
    return `<div class="bi-lockup-horizontal" style="display:flex; align-items:center; gap:14px;">
  ${this.cornerstoneSvg({ height: 40 })}
  <div>
    <div class="bi-wordmark" style="font-family:${this.fonts.serif}; font-size:20px; font-weight:600; line-height:1.1; color:var(--ink, ${this.colors.ink}); letter-spacing:0.02em;">
      BEDROCK <span style="color:${this.colors.gold};">INTELLIGENCE</span>
    </div>
    ${productLine}
  </div>
</div>`;
  },

  /**
   * Service-side horizontal lockup — Bedrock Association Management.
   * Use for homeowner letters, board correspondence, BAM letterhead.
   */
  serviceLockupHorizontal() {
    return `<div class="bam-lockup-horizontal" style="display:flex; align-items:center; gap:14px;">
  ${this.cornerstoneSvg({ height: 40, cutout: '#FFFFFF' })}
  <div>
    <div class="bam-wordmark" style="font-family:${this.fonts.serif}; font-size:20px; font-weight:600; line-height:1.1; color:${this.colors.navy}; letter-spacing:0.02em;">
      BEDROCK <span style="color:${this.colors.gold};">ASSOCIATION MANAGEMENT</span>
    </div>
    <div class="bam-tagline" style="font-family:${this.fonts.mono}; font-size:10px; color:${this.colors.stone}; letter-spacing:0.18em; text-transform:uppercase; margin-top:3px;">
      ${this.service.taglineUpper}
    </div>
  </div>
</div>`;
  },

  // ---------------------------------------------------------------------------
  // Email + document footers — pre-formatted multi-line strings for plaintext.
  // ---------------------------------------------------------------------------

  /**
   * Plaintext signature block for BAM email/letter footers.
   */
  serviceEmailSignature() {
    return `${this.service.name}
${this.service.city}
${this.service.phone}
${this.service.email}
${this.service.website}`;
  },

  /**
   * Plaintext signature block for BI / trustEd product correspondence.
   */
  techEmailSignature() {
    return `${this.tech.name}  —  ${this.tech.product}
${this.tech.website}
${this.service.phone}`;
  },
});

// Export the BRAND object as the default AND expose it as a named property
// on the same export. This way both import styles work:
//   const BRAND = require('./lib/brand');         (3+ callers — server.js etc.)
//   const { BRAND } = require('./lib/brand');     (4 callers — meeting_checkin,
//                                                  violation_letter, ar_reminder,
//                                                  postcard_reminder)
// Without the named-property exposure, the destructured callers got undefined
// and any access like BRAND.service crashed (Canyon Gate meeting-finalize HTTP
// 500, 2026-06-04). The dual-form export defends against the next caller
// guessing the wrong style without having to grep every renderer.
// Both named properties are defined BEFORE the freeze (non-enumerable): assigning them after Object.freeze failed
// silently, so `const { BRAND } = require('../brand')` was undefined (found 2026-12-04).
Object.defineProperty(BRAND, 'BRAND', { value: BRAND });
Object.defineProperty(BRAND, 'OFFICIAL_LOGO_FILES', { value: OFFICIAL_LOGO_FILES });
Object.freeze(BRAND);
module.exports = BRAND;
