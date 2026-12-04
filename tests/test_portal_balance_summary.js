// Account summary at the top of the homeowner portal (Ed 2026-12-04): "Show the existing balance, upcoming
// annual assessment, assessment due date and total payable together at the top ... Distinguish the amount
// currently due from the upcoming assessment so we don't incorrectly represent it as delinquent ... Make sure
// the assessment is not counted twice once it is officially billed and that prepaid assessments are properly
// reflected ... Use the verified ledger-through date for the balance display rather than the last
// transaction date."  Fictional figures only.
'use strict';
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://127.0.0.1:9';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

// Kat's confirmed cutoff, stubbed (lib/accounting/balance_cutoff.readCutoff) before the module loads.
const cutoffPath = require.resolve('../lib/accounting/balance_cutoff');
let cutoffs = {};
require.cache[cutoffPath] = { id: cutoffPath, filename: cutoffPath, loaded: true,
  exports: { readCutoff: async (_sb, { community_id, fiscal_year }) => cutoffs[`${community_id}:${fiscal_year}`] || null } };
const BS = require('../lib/portal/balance_summary');
const UA = require('../lib/portal/upcoming_assessment');

const up2027 = { fiscal_year: 2027, amount_cents: 150000, due_date: '2027-01-15', billed: false };
const through = { date: '2026-12-03', basis: 'balance_cutoff_confirmed' };
let n = 0; const ok = (name) => { n += 1; console.log('  ok', name); };

(async () => {
  // ---- zero balance + upcoming ----
  let s = BS.summarize({ balanceCents: 0, upcoming: up2027, pendingCents: 0, through });
  assert.strictEqual(s.current.kind, 'zero'); assert.strictEqual(s.current.cents, 0);
  assert.strictEqual(s.current.note, 'Nothing currently due');
  assert.strictEqual(s.upcoming.cents, 150000);
  assert.strictEqual(s.upcoming.note, 'Due January 15, 2027'); assert.strictEqual(s.upcoming.status, 'Not yet due');
  assert.strictEqual(s.total_payable_cents, 150000); assert.strictEqual(s.total_label, 'Total to pay');
  assert.strictEqual(s.as_of_label, 'Account balance as of December 3, 2026');
  ok('zero balance + upcoming: total is the assessment, not yet due');

  // ---- zero balance, nothing upcoming ----
  s = BS.summarize({ balanceCents: 0, upcoming: null, through });
  assert.strictEqual(s.upcoming, null); assert.strictEqual(s.total_payable_cents, 0);
  assert.strictEqual(s.total_label, 'Amount due'); assert.strictEqual(s.total_note, 'Nothing to pay right now.');
  ok('zero balance, nothing upcoming: $0, nothing to pay');

  // ---- past due + upcoming: two separate lines; the upcoming one is never past due ----
  s = BS.summarize({ balanceCents: 2500, upcoming: up2027, through });
  assert.strictEqual(s.current.kind, 'due'); assert.strictEqual(s.current.note, 'Due now');
  assert.ok(s.upcoming.status === 'Not yet due' && !/past due|delinquent|overdue/i.test(JSON.stringify(s.upcoming)));
  assert.strictEqual(s.total_payable_cents, 152500);
  ok('$25 due + upcoming: due now and not yet due kept apart; total $1,525');

  // ---- credit (prepaid) ----
  s = BS.summarize({ balanceCents: -61500, upcoming: up2027, through });
  assert.strictEqual(s.current.kind, 'credit'); assert.strictEqual(s.current.label, 'Credit on account');
  assert.strictEqual(s.total_payable_cents, 150000 - 61500);
  ok('$615 credit: netted against the upcoming assessment');
  s = BS.summarize({ balanceCents: -150000, upcoming: up2027, through });
  assert.strictEqual(s.total_payable_cents, 0, 'prepaid in full: nothing to pay twice');
  assert.strictEqual(s.total_note, 'Your 2027 assessment is covered. Nothing more to pay.');
  s = BS.summarize({ balanceCents: -170000, upcoming: up2027, through });
  assert.strictEqual(s.total_payable_cents, 0, 'credit beyond the assessment: never a negative total');
  ok('prepaid homeowner: total $0, never negative');

  // ---- pending ACH ----
  s = BS.summarize({ balanceCents: 0, upcoming: up2027, pendingCents: 150000, through });
  assert.strictEqual(s.pending.cents, 150000); assert.strictEqual(s.pending.label, 'Payment in process');
  assert.strictEqual(s.total_payable_cents, 0, 'ACH in process for the full amount: not asked to pay again');
  s = BS.summarize({ balanceCents: 2500, upcoming: null, pendingCents: 2500, through });
  assert.strictEqual(s.total_payable_cents, 0);
  s = BS.summarize({ balanceCents: 0, upcoming: up2027, pendingCents: 50000, through });
  assert.strictEqual(s.total_payable_cents, 100000);
  ok('pending ACH: subtracted once; partial ACH leaves the rest');

  // ---- the 2027 charge posted: no upcoming line, no doubled total ----
  // decideUpcoming returns null once the year is billed for the association or charged on the lot ...
  const rate = { fiscal_year: 2027, owner_class: 'homeowner', annual_amount_cents: 150000, effective_date: '2027-01-15' };
  assert.strictEqual(UA.decideUpcoming({ rates: [rate], billedYears: new Set([2027]), today: '2026-12-04' }), null);
  assert.strictEqual(UA.decideUpcoming({ rates: [rate], lotChargeYears: new Set([2027]), today: '2026-12-04' }), null);
  // ... so the posted charge sits in the balance only.
  s = BS.summarize({ balanceCents: 150000, upcoming: null, through });
  assert.strictEqual(s.upcoming, null); assert.strictEqual(s.total_payable_cents, 150000, 'not $3,000');
  // and a line that says it is billed is never added even if handed in.
  s = BS.summarize({ balanceCents: 150000, upcoming: { ...up2027, billed: true }, through });
  assert.strictEqual(s.upcoming, null); assert.strictEqual(s.total_payable_cents, 150000);
  ok('posted 2027 charge: upcoming 0, total not doubled');

  // ---- unknown balance: nothing guessed ----
  assert.strictEqual(BS.summarize({ balanceCents: null, upcoming: up2027 }), null);
  ok('unknown balance: no summary');

  // ---- the "as of" date: verified ledger-through, never a transaction date ----
  assert.deepStrictEqual(BS.verifiedThrough({ ownerStated: '2026-11-30', cutoff: { state: 'confirmed', cutoff_date: '2026-12-03' } }),
    { date: '2026-12-03', basis: 'balance_cutoff_confirmed' }, 'the later of the two verified dates');
  assert.deepStrictEqual(BS.verifiedThrough({ ownerStated: '2026-12-04', cutoff: { state: 'confirmed', cutoff_date: '2026-12-03' } }),
    { date: '2026-12-04', basis: 'owner_verified_ledger_through' });
  assert.deepStrictEqual(BS.verifiedThrough({ ownerStated: '2026-11-30', cutoff: { state: 'not_ready', cutoff_date: '2026-12-03' } }),
    { date: '2026-11-30', basis: 'owner_verified_ledger_through' }, 'an unconfirmed cutoff is not verified');
  assert.deepStrictEqual(BS.verifiedThrough({ ownerVerifiedDay: '2026-11-20' }), { date: '2026-11-20', basis: 'owner_verified_balances' });
  assert.strictEqual(BS.verifiedThrough({}), null);
  cutoffs = { 'cg:2027': { state: 'confirmed', cutoff_date: '2026-12-03' }, 'cg:2026': { state: 'confirmed', cutoff_date: '2026-08-31' } };
  const vt = await BS.verifiedThroughFor({}, { communityId: 'cg', access: { ledger_through: '2026-11-30', balance_as_of: '2026-11-30' }, fiscalYears: [2027, 2026] });
  assert.deepStrictEqual(vt, { date: '2026-12-03', basis: 'balance_cutoff_confirmed' });
  // The lot's last transaction was in August: the summary still reads as of the verified date.
  const sum = await BS.summaryFor({}, { communityId: 'cg', propertyId: 'p1', balanceCents: 0, access: { ledger_through: '2026-11-30' }, upcoming: { ...up2027, pending_payments_cents: 0 } });
  assert.strictEqual(sum.as_of, '2026-12-03'); assert.notStrictEqual(sum.as_of, '2026-08-07');
  ok('as of: the verified ledger-through date (later of owner-stated and Kat\'s confirmed cutoff)');

  // ---- wiring: every balance endpoint sends the same summary and the verified date ----
  const portal = fs.readFileSync(path.join(__dirname, '..', 'api', 'portal.js'), 'utf8');
  assert.ok(/balance_summary: balanceSummary/.test(portal) && (portal.match(/balance_summary'\)\.summaryFor/g) || []).length >= 2, '/me and /balance send balance_summary');
  assert.ok(/current\.snapshot_date = balanceSummary\.as_of/.test(portal), '/balance: "as of" is the verified date');
  assert.ok(/as_of: balanceSummary\.as_of/.test(portal), '/me: "as of" is the verified date');
  const av = fs.readFileSync(path.join(__dirname, '..', 'lib', 'portal', 'account_view.js'), 'utf8');
  assert.ok(/out\.balance_summary = /.test(av) && /out\.balance\.as_of = out\.balance_summary\.as_of/.test(av), 'My Account: summary + verified date');
  for (const page of ['portal.html', 'portal-balance.html', 'portal-account.html']) {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', page), 'utf8');
    assert.ok(html.includes('<script src="/js/balance-summary.js"></script>'), page + ' loads the summary');
    assert.ok(/balance_summary/.test(html), page + ' renders balance_summary');
  }
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'balance-summary.js'), 'utf8');
  assert.ok(/Not yet due/.test(js) && !/past due|delinquent|overdue/i.test(js.replace(/\/\/.*$/gm, '')), 'the card never calls the assessment past due');
  assert.ok(!/innerHTML/.test(js), 'the card builds its DOM with textContent only');
  ok('wiring: /me, /balance, My Account and the three pages');

  // ---- one formula: the card's total and the amount charged come from the same function (Ed 2026-12-04) ----
  for (const [bal, upc, pend] of [[0, 150000, 0], [2500, 150000, 0], [-61500, 150000, 0], [0, 150000, 150000], [2500, 0, 0], [-500, 0, 0], [0, 150000, 50000]]) {
    const upLine = upc ? { fiscal_year: 2027, amount_cents: upc, due_date: '2027-01-15', billed: false } : null;
    const s = BS.summarize({ balanceCents: bal, upcoming: upLine, pendingCents: pend });
    assert.strictEqual(s.total_payable_cents, BS.payableCents({ balanceCents: bal, upcoming: upLine, pendingCents: pend }), `same total for ${bal}/${upc}/${pend}`);
  }
  const co = fs.readFileSync(path.join(__dirname, '..', 'lib', 'payments', 'assessment_checkout.js'), 'utf8');
  assert.ok(/balance_summary'\)\.payableCents\(\{ balanceCents: identity\.balance_cents, upcoming, pendingCents \}\)/.test(co), 'the homeowner Pay amount uses the shared formula');
  ok('one formula: portal total = Pay page amount');

  // ---- no silent Vantaca fallback: a real lot with no ledger row has no balance; a demo lot keeps its snapshot ----
  const ledgerMod = require.resolve('../lib/ar/current_owner_ledger');
  const RCA = require.resolve('../lib/ar/resolve_current_ar');
  const fakeDb = (isDemo) => ({ from(t) {
    const q = { _t: t, select() { return q; }, eq() { return q; }, is() { return q; }, order() { return q; }, limit() { return q; },
      maybeSingle: async () => (t === 'properties' ? { data: { vantaca_account_id: 'V1', community_id: 'c1' } }
        : t === 'owner_ar_snapshots' ? { data: { balance_total: 412.5, snapshot_date: '2026-06-30' } }
        : t === 'communities' ? { data: { is_demo: isDemo } } : { data: null }) };
    return q; } });
  for (const [isDemo, want, src] of [[false, null, 'none'], [true, 41250, 'snapshot']]) {
    delete require.cache[RCA]; require.cache[ledgerMod] = { id: ledgerMod, filename: ledgerMod, loaded: true, exports: { ...require('../lib/ar/current_owner_ledger'), currentOwnerBalance: async () => null } };
    const r = await require('../lib/ar/resolve_current_ar').resolveCurrentAR(fakeDb(isDemo), { propertyId: 'p1' });
    assert.strictEqual(r.balance_cents, want, `demo=${isDemo}: balance ${want}`); assert.strictEqual(r.source, src);
  }
  delete require.cache[RCA]; require.cache[ledgerMod] = { id: ledgerMod, filename: ledgerMod, loaded: true, exports: { ...require('../lib/ar/current_owner_ledger'), currentOwnerBalance: async () => { throw new Error('2 rows'); } } };
  const bad = await require('../lib/ar/resolve_current_ar').resolveCurrentAR(fakeDb(false), { propertyId: 'p1' });
  assert.strictEqual(bad.balance_cents, null); assert.strictEqual(bad.source, 'ledger_unavailable');
  delete require.cache[RCA]; delete require.cache[ledgerMod];
  ok('no silent fallback: real lot without a ledger row -> no balance; unreadable ledger -> no balance; demo keeps its snapshot');

  console.log(`test_portal_balance_summary: ${n} groups passed`);
})().catch((e) => { console.error(e); process.exit(1); });
