#!/usr/bin/env node
// ============================================================================
// scripts/render_statement_run_local.js  (Ed 2026-12-02)
// ----------------------------------------------------------------------------
// Ed 12/2: "Use the existing Windows statement generation process for tomorrow's printing, provided it
// preserves all production controls ... Record the statement run and generated documents in trustEd.
// Require my final approval before printing and mailing. I do not want a separate manual process
// outside trustEd. The only difference should be where the PDFs are rendered."
//
// EXECUTES one existing statement run that is still 'requested' (Amanda requested it through
// request_statement_run; the server has no licensed OCR-A font yet, so it waits). It never creates a run,
// never approves one and never mails anything. It runs the production build unchanged
// (lib/statements/statement_runs.executeRun): current trustEd owners and posted balances, every active
// mailing hold excluded, counsel and bankruptcy handling, the run's recorded batch inputs, the built
// files with SHA-256 in the private statement-runs bucket, the manifest SHA the owner approves in
// Statement Runs. The only difference is the font source: the licensed OCR-A font on this computer.
//
// Refuses (nothing uploaded) unless:
//   - the run is 'requested';
//   - the local font is the face NewFirst approved: 0 glyph differences against the font embedded in the
//     approved sample PDF (--approved);
//   - the built print PDF reproduces the approved coupon on every statement: OCR-A Extended at 12pt,
//     baseline 0.302 in, left 2.867 in, right clearance 0.600 in, Arial body (lib/statements/coupon_check),
//     one scanline per statement, and its embedded OCR font again 0 glyph differences.
// Records who rendered it (record_provenance_notes, claude_code_assisted).
//
//   node scripts/render_statement_run_local.js --run <statement_run_id> --approved <approved sample .pdf>
//        [--font C:/Windows/Fonts/OCRAEXT.TTF] [--check-only]
// ============================================================================
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
function args(argv = process.argv.slice(2)) {
  const o = {};
  for (let i = 0; i < argv.length; i++) { const a = argv[i]; if (!a.startsWith('--')) continue; const k = a.slice(2); const n = argv[i + 1]; if (n == null || n.startsWith('--')) o[k] = true; else { o[k] = n; i++; } }
  return o;
}

/** The main print PDF of a build (not the counsel notices). */
function printPdfName(files) { return Object.keys(files || {}).find((n) => n.endsWith('.pdf') && !/counsel_notices/i.test(n)) || null; }

/** The font gate: the local font must be the face embedded in the approved sample. -> null | problem */
async function fontGate({ fontBytes, approvedPdf, CC = require('../lib/statements/coupon_check') }) {
  const emb = await CC.ocrFontFromPdf(approvedPdf);
  if (!emb) return { problem: 'the approved sample PDF has no embedded OCR font' };
  const d = CC.glyphDiff(emb.bytes, fontBytes);
  if (!d.units_match || d.compared < 30 || d.differ.length) return { problem: `the local font is not the approved face: ${d.differ.length} of ${d.compared} glyphs differ${d.units_match ? '' : ', units per em differ'}` };
  return { problem: null, approved_font: emb.base_font, glyphs_compared: d.compared };
}

/** The output gate, run on the built files before anything is uploaded. -> null | problem text */
function outputVerifier({ fontBytes, report, CC = require('../lib/statements/coupon_check') }) {
  return async (files, summary) => {
    const name = printPdfName(files);
    if (!name) return 'the build produced no print PDF';
    const pdf = Buffer.isBuffer(files[name]) ? files[name] : Buffer.from(files[name]);
    const emb = await CC.ocrFontFromPdf(pdf);
    if (!emb) return 'the print PDF has no embedded OCR font';
    const d = CC.glyphDiff(emb.bytes, fontBytes);
    if (d.differ.length || !d.units_match) return `the print PDF's OCR font differs from the approved face (${d.differ.join('')})`;
    const pages = await CC.measureScanlines(pdf);
    const problems = CC.checkMeasurements(pages, { expectCoupons: summary && summary.statements != null ? summary.statements : null });
    report.pdf = name; report.pdf_sha256 = sha(pdf); report.pages = pages.length; report.coupons = pages.filter((p) => p.ocr).length;
    report.embedded_font = emb.base_font; report.glyphs_compared = d.compared;
    return problems.length ? `the coupon does not match the approved template: ${problems.slice(0, 8).join(' | ')}` : null;
  };
}

async function main() {
  const o = args();
  if (!o.run || !/^[0-9a-f-]{36}$/i.test(String(o.run))) throw new Error('--run <statement_run_id> is required');
  if (!o.approved) throw new Error('--approved <the NewFirst-approved sample PDF for this association> is required');
  const fontPath = path.resolve(o.font || 'C:/Windows/Fonts/OCRAEXT.TTF');
  const fontBytes = fs.readFileSync(fontPath);
  const approvedPdf = fs.readFileSync(path.resolve(o.approved));
  require('dotenv').config({ path: process.env.DOTENV_CONFIG_PATH || path.join(__dirname, '..', '.env'), quiet: true });
  const { createClient } = require('@supabase/supabase-js');
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, { auth: { persistSession: false } });
  const SR = require('../lib/statements/statement_runs');

  const { data: run, error } = await supabase.from('statement_runs').select('id, community_id, fiscal_year, mode, status, balance_cutoff, requested_by, provenance').eq('id', o.run).maybeSingle();
  if (error) throw new Error(`run: ${error.message}`);
  if (!run) throw new Error('no such statement run');
  if (run.status !== 'requested') throw new Error(`the run is ${run.status}; only a requested run is rendered here (ask Amanda to request a new one)`);

  const fg = await fontGate({ fontBytes, approvedPdf });
  if (fg.problem) throw new Error(`REFUSED: ${fg.problem}`);
  console.log(`font: ${fontPath} is the approved face (${fg.glyphs_compared} glyphs, 0 differences against ${fg.approved_font})`);
  if (o['check-only']) { console.log('check only: the run was not rendered'); return; }

  process.env.OCR_A_FONT_PATH = fontPath;   // executeRun reads the licensed font from here (the only difference)
  // Preflight: the PDF renderer must start BEFORE the run is claimed (a missing browser would otherwise fail the run).
  // Set PUPPETEER_CACHE_DIR to where Chrome is installed (e.g. %USERPROFILE%/.cache/puppeteer) when the repo has none.
  let browser;
  try { browser = await require('puppeteer').launch({ headless: 'new', args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'] }); }
  catch (e) { throw new Error(`REFUSED before claiming the run: the PDF renderer did not start (${String(e.message).split(String.fromCharCode(10))[0]})`); }
  const report = {};
  let r;
  try { r = await SR.executeRun(supabase, run.id, { browser, verify: outputVerifier({ fontBytes, report }) }); }
  finally { try { await browser.close(); } catch (_) { /* closed */ } }
  console.log(JSON.stringify({ run_id: run.id, ...r, ...report }, null, 2));
  if (r.status !== 'built') { process.exitCode = 2; return; }
  const { data: built } = await supabase.from('statement_runs').select('manifest_sha256, files').eq('id', run.id).single();
  const note = await require('../lib/provenance').appendNote(supabase, { subject_table: 'statement_runs', subject_id: run.id, provenance: 'claude_code_assisted', author: 'Claude Code (local renderer)',
    note: `Rendered locally on the owner's computer through the production statement run (server font license pending): the licensed OCR-A Extended from this computer, 0 glyph differences against the NewFirst-approved sample; every coupon measured against the approved template. Requested by ${run.requested_by}; the owner approves it in Statement Runs before printing.`,
    evidence: { renderer: 'scripts/render_statement_run_local.js', font_sha256: sha(fontBytes), approved_sample_sha256: sha(approvedPdf), approved_font: fg.approved_font, glyphs_compared: fg.glyphs_compared, manifest_sha256: built && built.manifest_sha256, print_pdf: report.pdf, print_pdf_sha256: report.pdf_sha256, coupons: report.coupons } });
  if (!note.ok) console.warn(`provenance note not recorded: ${note.error}`);
  console.log(run.mode === 'final' ? `built: run ${run.id}, manifest ${built && built.manifest_sha256}. Waiting for the owner's approval in Statement Runs.` : `built: sample preview ${run.id}, manifest ${built && built.manifest_sha256}. A preview is never approved or mailed.`);
}

if (require.main === module) main().then(() => process.exit(process.exitCode || 0)).catch((e) => { console.error('STOPPED:', e.message); process.exit(1); });

module.exports = { args, printPdfName, fontGate, outputVerifier };
