// ============================================================================
// lib/ai/model_json.js  (Ed 2026-12-01: "Fix the long-thread parsing issue")
// ----------------------------------------------------------------------------
// The ONE reader for a JSON object a model returns as text. Scar: Amanda's
// drafter (lib/amanda/email_console.draftAmandaEmail) failed with draft_unreadable
// 3 times in 4 on long threads. The model wrote a correct object, but a long
// reply body came back with raw line breaks (and sometimes a quoted phrase with
// bare double quotes) inside the JSON string, and JSON.parse rejects both.
//
// parseModelJson(raw, { required, strings }) ->
//   { ok: true,  value, repaired: bool }
//   { ok: false, error: 'no_json' | 'unparseable' | 'missing:<field>' | 'not_string:<field>' }
//
// Order: strict JSON.parse of the object span first (nothing changes when the
// model behaved); then ONE deterministic repair pass and a second parse. The
// repair only touches what JSON forbids and a model commonly emits:
//   * raw control characters inside a string (newline, CR, tab, others) -> escaped
//   * a bare double quote inside a string that is clearly not its end (the next
//     non-space character is not , } ] or :) -> escaped
//   * a trailing comma before } or ]
//   * a // comment outside a string (a model copying the annotations of a JSON template, 12/3 send-check scar)
//   * a code fence or prose around the object
// The result is then VALIDATED: every `required` field present, every `strings`
// field a non-empty string. A repair never invents content.
// PURE.
// ============================================================================

/** PURE: the text of the outermost {...} object in a model answer, or null. */
function objectSpan(raw) {
  const t = String(raw == null ? '' : raw).replace(/^﻿/, '').replace(/```(?:json)?/gi, '').trim();
  const a = t.indexOf('{'); const b = t.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  return t.slice(a, b + 1);
}

/** PURE: one repair pass over a JSON-ish object text (see header). */
function repair(s) {
  let out = ''; let inStr = false; let esc = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) { out += c; esc = false; continue; }
      if (c === '\\') { out += c; esc = true; continue; }
      if (c === '"') {
        // The end of the string only when what follows is structural.
        let j = i + 1; while (j < s.length && /[ \t\r\n]/.test(s[j])) j++;
        const nx = s[j];
        if (nx === undefined || nx === ',' || nx === '}' || nx === ']' || nx === ':' || (nx === '/' && s[j + 1] === '/')) { inStr = false; out += c; }
        else out += '\\"';
        continue;
      }
      const code = c.charCodeAt(0);
      if (c === '\n') out += '\\n';
      else if (c === '\r') out += '\\r';
      else if (c === '\t') out += '\\t';
      else if (code < 0x20) out += '\\u' + code.toString(16).padStart(4, '0');
      else out += c;
      continue;
    }
    if (c === '"') { inStr = true; out += c; continue; }
    // A // comment outside a string (a model echoing a template's annotations) runs to the end of the line.
    if (c === '/' && s[i + 1] === '/') { while (i < s.length && s[i] !== '\n') i++; out += '\n'; continue; }
    if (c === ',') {
      let j = i + 1; while (j < s.length && /\s/.test(s[j])) j++;
      if (s[j] === '}' || s[j] === ']') continue;   // trailing comma
    }
    out += c;
  }
  return out;
}

/**
 * PURE: read and validate a model's JSON object answer.
 * opts.required: field names that must be present; opts.strings: fields that must be non-empty strings.
 */
function parseModelJson(raw, { required = [], strings = [] } = {}) {
  const span = objectSpan(raw);
  if (!span) return { ok: false, error: 'no_json' };
  let value = null; let repaired = false;
  try { value = JSON.parse(span); } catch (_) {
    try { value = JSON.parse(repair(span)); repaired = true; } catch (e) { return { ok: false, error: 'unparseable', detail: String(e.message).slice(0, 160) }; }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, error: 'unparseable' };
  for (const f of required) if (!(f in value)) return { ok: false, error: `missing:${f}` };
  for (const f of strings) if (typeof value[f] !== 'string' || !value[f].trim()) return { ok: false, error: `not_string:${f}` };
  return { ok: true, value, repaired };
}

module.exports = { parseModelJson, objectSpan, repair };
