#!/usr/bin/env node
// A bill loaded with no line items, or with lines that do not add up to it, is flagged for review
// ("Line items not extracted") instead of being coded whole to one account in silence. (Ed 2026-12-01.)
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost:1';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const fs = require('fs');
const path = require('path');
let pass = 0, fail = 0;
const check = (name, ok) => { if (ok) { pass++; console.log('  ✓ ' + name); } else { fail++; console.log('  ✗ ' + name); } };

const { lineDetailGap } = require('../lib/ap/intake');
const L = (...c) => c.map((amount_cents) => ({ amount_cents }));

check('no lines is a gap', /no line items/.test(lineDetailGap({ codedLines: [], totalCents: 616478, taxCents: 46983 }) || ''));
check('one pre-tax line plus header tax reconciles', lineDetailGap({ codedLines: L(569495), totalCents: 616478, taxCents: 46983 }) === null);
check('lines that already include the tax reconcile', lineDetailGap({ codedLines: L(500000, 116478), totalCents: 616478, taxCents: 46983 }) === null);
check('a credit line is part of the sum', lineDetailGap({ codedLines: L(161787, 55700, 1029000, 7000, -147000), totalCents: 1106487, taxCents: 0 }) === null);
check('a one-cent rounding difference is tolerated', lineDetailGap({ codedLines: L(569494), totalCents: 616478, taxCents: 46983 }) === null);
check('lines short of the bill are a gap', /add up to \$3,?000\.00|add up to \$3000\.00/.test(lineDetailGap({ codedLines: L(300000), totalCents: 616478, taxCents: 46983 }) || ''));

const src = fs.readFileSync(path.join(__dirname, '..', 'lib/ap/intake.js'), 'utf8').split(String.fromCharCode(13)).join('');
const gapAt = src.indexOf('const lineGap = lineDetailGap(');
const accrualAt = src.indexOf('accrualJeId = await postAccrualForInvoice({');
const mergeAt = src.indexOf('const merged = mergedNeedsReview(row.needs_review, codedLines);');
check('intake checks the line detail after coding and before the accrual', gapAt > 0 && gapAt < accrualAt);
check('a gap flags the bill for review with the reason', /row\.needs_review = true;\s*\n\s*row\.notes \+= ` Line items not extracted:/.test(src) && /update\(\{ needs_review: true, notes: row\.notes \}\)/.test(src));
check('the later split update cannot clear the flag (it merges row.needs_review)', mergeAt > gapAt);

console.log(`\nap line detail gap: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
