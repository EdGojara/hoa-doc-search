#!/usr/bin/env node
// Statement runs in trustEd (Ed 2026-12-01, migration 629): per-lot holds, the build at a stated cutoff, the owner's
// approval package, owner-only approval and the mailing release after it. Synthetic only: no production data.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const SR = require('../lib/statements/statement_runs');
const B = require('../lib/statements/annual_batch');

let pass = 0, fail = 0;
const tests = [];
const check = (name, fn) => tests.push([name, fn]);
const src = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

check('a signed-in person acts under their email with no AI provenance', () => { assert.ok(SR.assertBy({ who: 'staff@bedrocktx.com', provenance: null })); });
check('anything that is not a person must state a provenance', () => { assert.throws(() => SR.assertBy({ who: 'Amanda (AI COO)', provenance: null }), /signed-in person/); });
check('Claude Code work must say it is Claude Code, and only Claude Code work may', () => {
  assert.throws(() => SR.assertBy({ who: 'Claude Code (engineering)', provenance: 'teammate_independent' }), /claude_code/);
  assert.throws(() => SR.assertBy({ who: 'Amanda (AI COO)', provenance: 'claude_code_direct' }), /claude_code/);
  assert.ok(SR.assertBy({ who: 'Claude Code (engineering, import of the 12/1 held lists)', provenance: 'claude_code_direct' }));
});
check('hold categories follow the reason words of the existing lists', () => {
  assert.strictEqual(SR.categorize('ownership mapping under review'), 'ownership');
  assert.strictEqual(SR.categorize('Release (after Ed approves the address)'), 'address');
  assert.strictEqual(SR.categorize('D&F deed-restriction matter (2706.0004): counsel to confirm'), 'counsel_review');
  assert.strictEqual(SR.categorize('D&F: payoff to title company 8/31; nonsuit and lien release 10/6'), 'legal');
  assert.strictEqual(SR.categorize('Ed open decision: bill recorded owner rule (8 lots)'), 'owner_decision');
});
check('a hold reaches the build as the deferred reason, with its category and who resolves it', () => {
  const m = SR.holdsMap([{ account_number: '10516749', reason_category: 'ownership', reason: 'ownership mapping under review', resolution_owner: 'Ed' }]);
  assert.strictEqual(m.get('10516749'), 'ownership: ownership mapping under review (resolves: Ed)');
});
check('a held account is never in the print file (applyDefer)', () => {
  const r = B.applyDefer([{ account_number: '1' }, { account_number: '2' }], new Map([['2', 'held']]));
  assert.deepStrictEqual(r.mail.map((d) => d.account_number), ['1']); assert.strictEqual(r.deferred.length, 1);
});
check('a run needs a valid balance cutoff', async () => {
  await assert.rejects(SR.requestRun({}, { community_id: 'c', fiscal_year: 2027, balance_cutoff: '12/1/2026', by: { who: 'a@b.com', provenance: null } }), /balance_cutoff/);
});
check('interest not yet posted is listed as not included (interest runs and interest journal entries only)', async () => {
  const rows = [
    { id: 'r1', process: 'interest', run_date: '2026-11-01', status: 'prepared', preview: { items: [{ interest_cents: 1000 }, { interest_cents: 0 }, { skip: true, interest_cents: 50 }] } },
    { id: 'r2', process: 'journal_entry', run_date: '2026-12-01', status: 'prepared', preview: { submitted: [{ homeowner: { charge_category: 'interest' }, lines: [{ debit_cents: 2329, credit_cents: 0 }, { debit_cents: 0, credit_cents: 2329 }] }] } },
    { id: 'r3', process: 'journal_entry', run_date: '2026-12-01', status: 'prepared', preview: { submitted: [{ homeowner: { charge_category: 'legal' }, lines: [{ debit_cents: 12000, credit_cents: 0 }] }] } },
  ];
  const q = { select() { return q; }, eq() { return q; }, in() { return q; }, lte() { return q; }, limit() { return Promise.resolve({ data: rows, error: null }); } };
  const out = await B.unpostedInterest({ from: () => q }, 'c', '2026-12-01');
  assert.deepStrictEqual(out.map((x) => [x.run_id, x.owners, x.interest_cents]), [['r1', 1, 1000], ['r2', 1, 2329]]);
});
check('only the owner approves: the route is owner-gated and the database checks his account and the manifest', () => {
  const api = src('api/statement_runs.js');
  assert.ok(/router\.post\('\/runs\/:id\/approve'[\s\S]{0,120}requireOwner\(req, res\)/.test(api));
  const lib = src('lib/statements/statement_runs.js');
  assert.ok(/approved_manifest_sha256: run\.manifest_sha256/.test(lib));
});
check('a run is released for mailing only after approval, and releasing sends nothing', () => {
  const lib = src('lib/statements/statement_runs.js');
  const at = lib.indexOf('async function releaseRun'); const body = lib.slice(at, at + 900);
  assert.ok(/\.eq\('status', 'approved'\)/.test(body) && !/sendMail|graph|newfirst/i.test(body));
});
check('Amanda coordinates the mailing with her own tools and can never approve', () => {
  const caps = require('../lib/team/capabilities');
  const names = ['statement_mailing_status', 'record_statement_hold', 'release_statement_hold', 'request_statement_run', 'record_statement_mailing_release'];
  const W = require('../lib/team/work_tools');
  for (const n of names) assert.ok(W.isWorkTool(n), n);
  assert.ok(/amanda: \{[^\n]*work_tools: \['statement_mailing_status', 'record_statement_hold', 'release_statement_hold', 'request_statement_run', 'record_statement_mailing_release'\]/.test(src('lib/team/capabilities.js')));
  assert.ok(!Object.keys(W.TOOLS).some((n) => /approve_statement/.test(n)));
  assert.ok(caps);
});
check('Amanda\'s statement work is recorded as hers (teammate_independent), never as a person or as Claude Code', () => {
  assert.ok(/const amandaBy = \(ctx\) => \(\{ who: `Amanda \(AI COO\)/.test(src('lib/team/work_tools.js')) && /provenance: 'teammate_independent', executor: 'teammate:amanda'/.test(src('lib/team/work_tools.js')));
});
check('the production build and the command line share one build (annual_batch)', () => {
  assert.ok(/B\.buildBatch\(s, o, ctx\)/.test(src('scripts/build_annual_statements.js')) && /B\.buildBatch\(supabase, o, ctx\)/.test(src('lib/statements/statement_runs.js')));
});
check('the page has no em-dashes and approves through the owner route', () => {
  const html = src('public/statement-runs.html');
  assert.ok(!/—/.test(html) && /\/api\/statement-runs\/runs\/'\+id\+'\/approve'/.test(html));
});

(async () => {
  for (const [name, fn] of tests) { try { await fn(); pass++; console.log('  ✓ ' + name); } catch (e) { fail++; console.log('  ✗ ' + name + ' :: ' + e.message); } }
  console.log(`statement runs: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
