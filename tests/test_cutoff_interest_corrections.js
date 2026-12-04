// Ed 2026-12-04: "if a homeowner made a payment on or before November 30 and we subsequently charged December
// interest without accounting for that payment, Kat needs to correct the interest. This applies to every interest
// period ... These are accounting corrections, not discretionary interest waivers."
// (1) Kat's balance cutoff lists posted interest the ledger no longer supports (a correction still due) as an open
//     item; an additional charge held for a person is isolated on that account, never holding the association.
// (2) Recording receipts wakes Kat's interest-correction run (the same one a journal-entry or Stripe posting does),
//     and her cutoff check prepares corrections before it evaluates.
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const BC = require('../lib/accounting/balance_cutoff');

const corr = (month, id = `intcorr-t1-${month}-1`) => ({ id, label: `Interest correction ${month} 100 Example Lane: credit $3.90`, homeowner: { property_id: 'p1', corrects_month: month } });

// a correction due for a month on or before the cutoff: not ready
let ev = BC.evaluate({ cutoff_date: '2026-12-03', corrections: { items: [corr('2026-12')], held: [] } });
assert.strictEqual(ev.state, 'not_ready');
assert.strictEqual(ev.open_items[0].code, 'interest_correction_due');
assert.ok(/100 Example Lane/.test(ev.open_items[0].text));

// a month after the cutoff does not hold this cutoff
ev = BC.evaluate({ cutoff_date: '2026-11-30', corrections: { items: [corr('2026-12')], held: [] } });
assert.strictEqual(ev.state, 'confirmed');

// already in an open correction run: listed once, as that run
const run = { id: 'run-1', process: 'journal_entry', status: 'prepared', period_month: '2026-12-01', preview: { submitted: [corr('2026-12')] } };
ev = BC.evaluate({ cutoff_date: '2026-12-03', runs: [run], corrections: { items: [corr('2026-12')], held: [] } });
assert.strictEqual(ev.open_items.length, 1, 'the open run only, not the item again');
assert.notStrictEqual(ev.open_items[0].code, 'interest_correction_due');

// held for a person (an additional charge): isolated on the account, the association is not held
ev = BC.evaluate({ cutoff_date: '2026-12-03', corrections: { items: [], held: [{ month: '2026-08', property_id: 'p2', text: '200 Sample Court 2026-08: posted $5.32, recalculated $8.25; not prepared' }] } });
assert.strictEqual(ev.state, 'confirmed');
assert.strictEqual(ev.isolated_accounts[0].code, 'interest_correction_review');

// nothing due: unchanged behavior
assert.strictEqual(BC.evaluate({ cutoff_date: '2026-12-03' }).state, 'confirmed');

// wiring
const src = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
assert.ok(/interest_corrections'\)\.afterPosting\(supabase, \{ community_id, reason: source \}\)/.test(src('lib/banking/kat_events.js')), 'receipts recorded -> Kat corrects posted interest');
const bc = src('lib/accounting/balance_cutoff.js');
assert.ok(bc.indexOf("interest_corrections').afterPosting") > -1 && bc.indexOf("interest_corrections').afterPosting") < bc.indexOf('const ev = evaluate({ cutoff_date, ...(await facts('), 'the cutoff check prepares corrections before it evaluates');
assert.ok(/interest_corrections'\)\.currentItems\(supabase, community_id\)/.test(bc), 'the cutoff facts read what is still due');
console.log('test_cutoff_interest_corrections: ok');
