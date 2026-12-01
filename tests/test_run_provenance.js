#!/usr/bin/env node
// Ed 2026-12-01: "the system must distinguish between work performed independently by a production AI teammate,
// with human approval, initiated or assisted by Claude Code, and performed directly by Claude Code." Every accounting
// run names who prepared it; Claude Code work can never read as Kat's. Kat prepares missed-month interest herself.
// Synthetic only: no production data, no database.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const M = require('../lib/accounting/monthly_runs');

let pass = 0, fail = 0;
const check = (name, fn) => { try { fn(); pass++; console.log('  ✓ ' + name); } catch (e) { fail++; console.log('  ✗ ' + name + ' :: ' + e.message); } };
const throwsCode = (fn, code) => { try { fn(); } catch (e) { assert.strictEqual(e.code, code, e.message); return; } throw new Error(`expected ${code}`); };
const src = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

console.log('provenance on every run');
check('a run with no provenance is refused', () => throwsCode(() => M.assertProvenance(null, M.KAT), 'provenance_required'));
check('an unknown provenance value is refused', () => throwsCode(() => M.assertProvenance({ provenance: 'kat', executor: 'x' }, M.KAT), 'provenance_required'));
check('Kat\'s tick is teammate_independent with executor kat_tick', () => assert.deepStrictEqual(M.assertProvenance(M.KAT_TICK, M.KAT), { provenance: 'teammate_independent', prepared_executor: 'kat_tick' }));
check('a script is Claude Code direct, and its actor says Claude Code', () => {
  const by = M.scriptBy('scripts/x.js');
  assert.deepStrictEqual(M.assertProvenance(by, M.claudeCodeActor('test')), { provenance: 'claude_code_direct', prepared_executor: 'claude_code:scripts/x.js' });
  assert.ok(/Claude Code/.test(M.claudeCodeActor('test')) && /not Kat/.test(M.claudeCodeActor('test')));
});
check('Claude Code work under Kat\'s label is refused', () => throwsCode(() => M.assertProvenance(M.scriptBy('scripts/x.js'), M.KAT), 'provenance_mismatch'));
check('a teammate provenance with an actor naming Claude is refused', () => throwsCode(() => M.assertProvenance(M.KAT_TICK, `${M.KAT} (prepared by Claude Code doing Kat's research)`), 'provenance_mismatch'));
check('a claude_code executor with a teammate provenance is refused', () => throwsCode(() => M.assertProvenance({ provenance: 'teammate_independent', executor: 'claude_code:scripts/x.js' }, M.claudeCodeActor()), 'provenance_mismatch'));

console.log('every caller says who it is');
check('every prepare() call outside monthly_runs passes by:', () => {
  const files = ['api/accounting_runs.js', 'lib/accounting/interest_corrections.js', 'lib/home_sales/transfer_package.js', 'scripts/prepare_interest_catchup.js', 'scripts/prepare_neutralization_corrections.js', 'scripts/prepare_subledger_corrections.js', 'scripts/void_lineless_headers.js'];
  for (const f of files) {
    const s = src(f);
    const calls = s.match(/\b(?:M|R)\.prepare\(supabase, \{[^\n]*\}\);?/g) || [];
    assert.ok(calls.length, `${f}: no prepare call found`);
    for (const c of calls) assert.ok(/\bby\b/.test(c), `${f}: ${c.slice(0, 120)}`);
  }
});
check('scripts never prepare under Kat\'s name', () => {
  for (const f of ['scripts/prepare_interest_catchup.js', 'scripts/prepare_neutralization_corrections.js', 'scripts/prepare_subledger_corrections.js', 'scripts/void_lineless_headers.js']) {
    const s = src(f); assert.ok(/scriptBy\(/.test(s) && /claudeCodeActor\(/.test(s) && !/actor: `\$\{M\.KAT\}/.test(s), f);
  }
});
check('the staff API records the signed-in person as the requester, Kat as the preparer', () => { const s = src('api/accounting_runs.js'); assert.ok(/staffBy = \(u\) => \(\{ provenance: 'teammate_independent', executor: `staff_request:/.test(s)); });
check('the Command Center shows who prepared a run and any provenance correction', () => { const s = src('public/ed.html'); assert.ok(/Who prepared it:/.test(s) && /Provenance correction:/.test(s) && /prepareInterestNow\(/.test(s)); });

console.log('Kat prepares missed-month interest herself');
check('the tick prepares the catch-up through last month after the monthly interest run', () => { const s = src('lib/accounting/monthly_runs.js'); assert.ok(/a\.process === 'interest'[\s\S]{0,400}prepareInterestCatchUp\(supabase, \{ community_id: a\.community_id, through: prevYm, by: KAT_TICK \}\)/.test(s)); });
check('a catch-up run is recognised by its stable owner-month ids', () => {
  assert.ok(M.isCatchUpRun({ preview: { submitted: [{ id: 'icu-1a2b3c4d-2026-09' }] } }));
  assert.ok(!M.isCatchUpRun({ preview: { submitted: [{ id: 'icorr-1a2b3c4d-2026-09' }] } }));
});
check('the catch-up leaves months that have a monthly run to that run, and never posts', () => {
  const s = src('lib/accounting/monthly_runs.js'); const at = s.indexOf('async function prepareInterestCatchUp'); const body = s.slice(at, at + 4000);
  assert.ok(/owned\.has\(ym\)/.test(body) && !/approveAndPost\(|afterPrepared\(/.test(body));
});
check('Prepare now and catch-up are staff routes that only prepare', () => { const s = src('api/accounting_runs.js'); assert.ok(/interest\/prepare-now/.test(s) && /interest\/catch-up/.test(s) && /prepareInterestNow\(/.test(s) && /prepareInterestCatchUp\(/.test(s)); });

check('Kat reviews interest corrections on request (route and button), preparing only', () => {
  const s2 = src('api/accounting_runs.js'); assert.ok(/interest\/review-corrections[\s\S]{0,600}prepareCorrections\(supabase, \{ community_id: req\.params\.cid, reason: `review requested by/.test(s2));
  const at = s2.indexOf("router.post('/community/:cid/interest/review-corrections'"); const body = s2.slice(at, s2.indexOf('router.post(', at + 10)); assert.ok(at > 0 && !/approveAndPost\(/.test(body));
  assert.ok(/reviewCorrections\(/.test(src('public/ed.html')));
});

console.log(`run provenance: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
