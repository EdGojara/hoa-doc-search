#!/usr/bin/env node
// ============================================================================
// scripts/build_annual_statements.js  (Ed 2026-11-20; preview + announcement 2026-11-22)
// ----------------------------------------------------------------------------
// ANNUAL ASSESSMENT STATEMENT BATCH: print-ready PDFs + a manifest, per
// association. Builds files only; it never mails, emails, posts a charge or
// writes to the database. Distribution waits for Ed.
//
//   node scripts/build_annual_statements.js --community "Waterview Estates" \
//        --year 2027 --due 2027-01-01 --rate-cents 64000 --out <dir> \
//        [--announce <announcement.json>] [--notice-text "..."] [--office-remit]
//   node scripts/build_annual_statements.js ... --preview       (review copy)
//        [--activity-from 2026-10-01]   balance forward, then each payment, credit and charge since
//        [--disclosure "..."]           informational note under the activity (never a charge)
//        [--counsel-add <file>]         accounts counsel is handling but not recorded: "account,state,firm" per line
//        [--counsel-notices <firms.json>]  separate notices (no balance, no coupon) for held accounts
//        [--defer <file>]               leave these out pending review: "account,reason" per line
//   node scripts/build_annual_statements.js --community "Waterview Estates" \
//        --sample 20 --out <dir>          (bank scanline read-test proofs)
//
// A FINAL billing batch REFUSES to build unless:
//   * --rate-cents is given and equals the association's CONFIRMED annual
//     assessment for --year in community_assessment_rate_history (homeowner
//     class, with its source citation). Ed 2026-11-28: the rate is confirmed
//     separately from the budget, and budget review must not delay statement
//     preparation, so the budget's status is reported, never a gate. Without a
//     confirmed rate, an approved budget for the year is accepted instead.
//     Never inferred from a prior year;
//   * --due YYYY-MM-DD is given;
//   * the statement notice (delinquency wording from the association's
//     collection policy) is given: --notice-text, or notice_text in --announce;
//   * the association has a VERIFIED lockbox (lib/payments/lockbox.js) or the
//     operator passes --office-remit to send checks c/o Bedrock's office;
//   * with --announce: the announcement validates with NO placeholders, every
//     listed portal feature is live, and the association's payment fees are
//     configured (communities.portal_module_config.payment_fees). A v2
//     "portal transition" announcement (Ed 2026-12-01) has no dates, fees or
//     features to gate: it says homeowners get an email with portal access
//     instructions as the portal becomes available, and checks to the lockbox
//     stay the payment instruction.
// Building a batch is never authorization to mail it: distribution is a separate,
// owner-only release (hold_reason below).
// --preview skips ONLY the confirmed-rate refusal and allows announcement
// placeholders and the proposed (pending) fee schedule; every page is
// watermarked PREVIEW - NOT FOR MAILING and the output is never cleared for
// mailing. Every other gate still applies.
// Every statement is validated (mailing address, account number, encodable
// amount, scanline present when the lockbox is verified); failures go to the
// exceptions list and are left out of the print file, never printed blank.
// A sample run prints current balances only, watermarked NOT FOR MAILING.
// COUNSEL HOLD (Ed 2026-11-22): an account with an active enforcement state
// (property_enforcement_states: bankruptcy, with counsel, in collections,
// lien, judgment, payment plan) is never put in the print file. A statement
// demanding a pre-petition balance from a debtor in bankruptcy can violate the
// 11 U.S.C. 362 stay, and an owner represented by collections counsel is
// contacted through counsel. Held accounts go to <stem>_counsel_hold.csv for
// Ed and counsel to decide. Accounts carrying legal fees with NO state on file
// are listed as warnings (possible counsel accounts not yet recorded).
//
// Print: the PDF embeds the OCR-A face installed on the machine that runs it
// (Windows "OCR A Extended"); the run stops if no OCR-A face loads, because a
// scanline in a fallback font will not read at the bank.
// ============================================================================
require('dotenv').config({ quiet: true });
const fs = require('fs');
const path = require('path');


// The OCR-A TrueType file to embed (never committed: licensed per machine).
// OCR_A_FONT_PATH overrides; else the Windows OCR A Extended face.
function ocrFontDataUri() {
  const cands = [process.env.OCR_A_FONT_PATH, 'C:/Windows/Fonts/OCRAEXT.TTF', '/usr/share/fonts/truetype/ocr-a/OCRA.ttf'].filter(Boolean);
  const f = cands.find((p) => { try { return fs.statSync(p).isFile(); } catch (_) { return false; } });
  if (!f) throw new Error('no OCR-A font file found; set OCR_A_FONT_PATH to an OCR-A .ttf');
  return 'data:font/ttf;base64,' + fs.readFileSync(f).toString('base64');
}

function args(argv = process.argv.slice(2)) {
  const a = argv; const o = {};
  for (let i = 0; i < a.length; i++) {
    const k = a[i].replace(/^--/, '');
    if (['office-remit', 'dry-run', 'preview'].includes(k)) o[k] = true; else { o[k] = a[i + 1]; i++; }
  }
  return o;
}

const B = require('../lib/statements/annual_batch');
const { billingGates, validate, PREVIEW_LABEL, applyCounselHolds, printedLegalFees, counselHoldReason, COUNSEL_HOLD, parseAccountList, applyDefer, counselNotices } = B;

// The command-line build: reads the local input files, builds through lib/statements/annual_batch (the same build the
// production statement run uses) and writes the files. Production runs go through trustEd (Finance -> Statement Runs);
// this script is an engineering tool.
async function main() {
  const { createClient } = require('@supabase/supabase-js');
  const o = args();
  if (!o.community) throw new Error('--community "<name>" is required');
  const out = path.resolve(o.out || '.');
  fs.mkdirSync(out, { recursive: true });
  const s = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const read = (f) => fs.readFileSync(path.resolve(f), 'utf8');
  let announcementRaw = null;
  if (o.announce) { try { announcementRaw = JSON.parse(read(o.announce)); } catch (e) { throw new Error(`--announce ${o.announce}: ${e.message}`); } }
  const ctx = {
    announcementRaw,
    counselAdd: o['counsel-add'] ? parseAccountList(read(o['counsel-add'])) : new Map(),
    firms: o['counsel-notices'] ? JSON.parse(read(o['counsel-notices'])) : null,
    signoff: o['legal-fee-signoff'] ? new Set(parseAccountList(read(o['legal-fee-signoff'])).keys()) : new Set(),
    defer: o.defer ? parseAccountList(read(o.defer)) : new Map(),
    ocrFontDataUri,
  };
  const r = await B.buildBatch(s, o, ctx);
  if (r.blocked) {
    fs.writeFileSync(path.join(out, `${r.slug}_${r.preview ? 'PREVIEW_' : ''}BLOCKED.json`), JSON.stringify(r.blocked, null, 2));
    console.log(JSON.stringify(r.blocked, null, 2));
    process.exit(2);
  }
  for (const [name, body] of Object.entries(r.files)) fs.writeFileSync(path.join(out, name), body);
  console.log(JSON.stringify({ ...r.summary, exceptions_detail: r.summary.exceptions_detail.slice(0, 10), counsel_hold_detail: undefined, deferred_detail: undefined }, null, 2));
}

if (require.main === module) main().catch((e) => { console.error('STOPPED:', e.message); process.exit(1); });

module.exports = { billingGates, validate, args, PREVIEW_LABEL, applyCounselHolds, printedLegalFees, counselHoldReason, COUNSEL_HOLD, parseAccountList, applyDefer, counselNotices };
