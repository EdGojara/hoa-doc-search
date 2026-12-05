// ============================================================================
// lib/comms/sanitize.js  (Ed 2026-12-04)
// ----------------------------------------------------------------------------
// The ONE allow-list for homeowner-facing rich text that staff or AI compose:
// broadcast bodies (email and portal announcements) and the portal welcome
// message (defect F4: it was rendered as raw innerHTML). Applied on save, so
// the stored body is already safe, and again where a stored value is shown.
//
// Allowed: text formatting, headings, lists, links (https/mailto/tel only),
// images from https URLs, simple tables, inline color/alignment styles.
// Never: scripts, event handlers, iframes, forms, data: or javascript: URLs.
// Not blocked here: an https image from another site (composer images are
// uploads to our own storage, served through a signed link).
// ============================================================================
const sanitizeHtml = require('sanitize-html');

const OPTIONS = {
  allowedTags: ['p', 'br', 'b', 'strong', 'i', 'em', 'u', 's', 'h1', 'h2', 'h3', 'h4', 'blockquote', 'ul', 'ol', 'li',
    'a', 'img', 'hr', 'pre', 'span', 'div', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'sup', 'sub'],
  allowedAttributes: {
    a: ['href', 'title', 'target', 'rel'],
    img: ['src', 'alt', 'width', 'height', 'style'],
    '*': ['style'],
    td: ['colspan', 'rowspan', 'style'], th: ['colspan', 'rowspan', 'style'],
  },
  allowedSchemes: ['https', 'mailto', 'tel'],
  allowedSchemesByTag: { img: ['https'] },
  allowProtocolRelative: false,
  allowedStyles: {
    '*': {
      color: [/^#[0-9a-f]{3,8}$/i, /^rgb\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*\)$/i],
      'background-color': [/^#[0-9a-f]{3,8}$/i],
      'text-align': [/^(left|right|center|justify)$/],
      'font-weight': [/^(bold|normal|[1-9]00)$/],
      'font-style': [/^(italic|normal)$/],
      'text-decoration': [/^(underline|line-through|none)$/],
      'white-space': [/^(pre-wrap|pre-line|normal)$/],
      'max-width': [/^\d{1,4}(px|%)$/], width: [/^\d{1,4}(px|%)$/], height: [/^(auto|\d{1,4}px)$/],
    },
  },
  transformTags: {
    a: (tag, attribs) => ({ tagName: 'a', attribs: { ...attribs, target: '_blank', rel: 'noopener noreferrer' } }),
  },
  disallowedTagsMode: 'discard',
};

/** Clean composer HTML. Returns '' for empty input. */
function cleanHtml(html) {
  if (html == null) return '';
  return sanitizeHtml(String(html), OPTIONS).trim();
}

/** Plain text only (for a welcome line or a subject): every tag removed. */
function cleanText(s) {
  if (s == null) return '';
  return sanitizeHtml(String(s), { allowedTags: [], allowedAttributes: {} }).trim();
}

module.exports = { cleanHtml, cleanText, OPTIONS };
