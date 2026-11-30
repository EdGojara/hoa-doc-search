// ============================================================================
// lib/migrations/superseded.js  (Ed 2026-11-28)
// ----------------------------------------------------------------------------
// Migration files on main that were replaced before they were ever applied
// (migrations/SUPERSEDED.json). History is immutable, so the file stays; the
// runner reports it as superseded instead of pending, and the owner apply path
// refuses it with the file to apply instead.
// ============================================================================
const fs = require('fs');
const path = require('path');

function load(dir = path.join(__dirname, '..', '..', 'migrations')) {
  const p = path.join(dir, 'SUPERSEDED.json');
  if (!fs.existsSync(p)) return {};
  const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k.startsWith('_')) continue;
    if (!v || typeof v.superseded_by !== 'string' || !v.superseded_by.endsWith('.sql')) throw new Error(`SUPERSEDED.json: ${k} needs superseded_by (a .sql file)`);
    out[k] = v;
  }
  return out;
}

/** -> { superseded_by, reason } or null */
function supersededInfo(filename, dir) { return load(dir)[filename] || null; }

module.exports = { load, supersededInfo };
