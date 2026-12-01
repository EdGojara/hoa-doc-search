#!/usr/bin/env node
// ============================================================================
// scripts/check_mailbox_guard.js  (Ed 2026-12-01)
// ----------------------------------------------------------------------------
// FAILS THE BUILD if any server or script file builds a Microsoft Graph URL that
// targets a mailbox (/users/{mailbox}/...) without lib/email/mailbox_guard.js.
//
// Why: the app registration holds application Mail permissions that can reach
// every mailbox in the tenant. lib/email/mailbox_guard.js is the one place a
// mailbox URL is built, and it refuses any mailbox not on the allow-list. A file
// that builds the URL itself bypasses that, so it is not allowed to exist.
//
// Flags, outside lib/email/mailbox_guard.js:
//   1. a Graph users URL: graph.microsoft.com/<v1.0|beta>/users
//   2. a bare Graph version root (graph.microsoft.com/v1.0 or /beta followed by a
//      quote, backtick or "${"), which is how a URL gets assembled piecemeal
//   3. a subscription resource built by hand: resource: `users/...` or 'users/...'
//   4. a read of a read-only (archive) mailbox outside lib/email/archive_reader.js
//
// Scans server.js, root *.js, api/, lib/, scripts/ (not tests/, node_modules/).
// Uses only Node built-ins so CI runs it without npm install.
//   node scripts/check_mailbox_guard.js
// ============================================================================
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const GUARD = path.join('lib', 'email', 'mailbox_guard.js');
const SELF = path.join('scripts', 'check_mailbox_guard.js');
const SCAN_DIRS = ['api', 'lib', 'scripts'];
const SKIP_DIRS = new Set(['node_modules', '.git', 'tests', '.cache', 'public']);

const RULES = [
  { id: 'graph-users-url', re: /graph\.microsoft\.com\/(?:v1\.0|beta)\/users\b/i,
    why: 'builds a Graph /users/ URL directly; use mailboxUrl() from lib/email/mailbox_guard' },
  { id: 'graph-root', re: /graph\.microsoft\.com\/(?:v1\.0|beta)\/?(?:['"`]|\$\{)/i,
    why: 'a bare Graph version root lets a /users/ URL be assembled without the guard; use mailboxUrl()' },
  { id: 'subscription-resource', re: /resource\s*:\s*['"`]\/?users\//i,
    why: 'builds a subscription resource by hand; use mailboxResource() from lib/email/mailbox_guard' },
  // Archive mailboxes are read-only (Ed 2026-12-01): only the archive reader may build their
  // URLs, so every read is screened and audited.
  { id: 'archive-read-outside-reader', re: /\breadOnlyUrl\s*\(/, only: 'lib/email/archive_reader.js',
    why: 'archive mailboxes are read only through lib/email/archive_reader.js (screened + audited); do not call readOnlyUrl elsewhere' },
];

function listFiles(root = ROOT) {
  const out = [];
  for (const f of fs.readdirSync(root)) {
    if (/\.(c|m)?js$/.test(f) && fs.statSync(path.join(root, f)).isFile()) out.push(path.join(root, f));
  }
  const walk = (dir) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(path.join(dir, e.name)); }
      else if (/\.(c|m)?js$/.test(e.name)) out.push(path.join(dir, e.name));
    }
  };
  for (const d of SCAN_DIRS) walk(path.join(root, d));
  return out;
}

// Returns [{ file, line, rule, why, text }] for every violation in `files`.
function scan(files, root = ROOT) {
  const hits = [];
  for (const file of files) {
    const rel = path.relative(root, file);
    if (rel === GUARD || rel === SELF) continue;
    let src;
    try { src = fs.readFileSync(file, 'utf8'); } catch (_) { continue; }
    const lines = src.split(/\r?\n/);
    lines.forEach((text, i) => {
      for (const r of RULES) {
        if (r.only && rel.split(path.sep).join('/') === r.only) continue;
        if (r.re.test(text)) hits.push({ file: rel.split(path.sep).join('/'), line: i + 1, rule: r.id, why: r.why, text: text.trim().slice(0, 160) });
      }
    });
  }
  return hits;
}

function main() {
  const files = listFiles();
  const hits = scan(files);
  if (hits.length) {
    console.error(`\n  check_mailbox_guard: ${hits.length} Graph mailbox access path(s) bypass lib/email/mailbox_guard.js\n`);
    for (const h of hits) console.error(`  ${h.file}:${h.line}  [${h.rule}] ${h.why}\n      ${h.text}`);
    console.error('');
    process.exit(1);
  }
  console.log(`check_mailbox_guard: ok (${files.length} files scanned; every Graph /users/ URL goes through mailbox_guard)`);
}

if (require.main === module) main();
module.exports = { scan, listFiles, RULES };
