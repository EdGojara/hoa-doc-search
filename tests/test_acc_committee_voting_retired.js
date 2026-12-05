// ============================================================================
// tests/test_acc_committee_voting_retired.js  (Ed 2026-12-04)
// The legacy portal committee vote is retired in favor of Annie's ACC workflow.
//   * a community set to committee voting (acc_majority / acc_unanimous) never
//     delegates a decision to Annie: the committee's documented decision rules;
//   * bedrock_only keeps the written delegation as before;
//   * the vote endpoint answers 410, the read-only GETs remain;
//   * the portal home no longer offers the committee tile.
// Run: node tests/test_acc_committee_voting_retired.js
// ============================================================================
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost:54321';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'test-key';
const fs = require('fs');
const path = require('path');
const AI = require('../lib/acc/annie_issue');

let failures = 0;
const check = (name, cond, detail) => { if (cond) console.log(`  ok  ${name}`); else { failures++; console.log(`  FAIL  ${name}${detail ? '\n        ' + detail : ''}`); } };

function sb(row) {
  return { from() { const q = { select() { return q; }, eq() { return q; }, maybeSingle: async () => ({ data: row, error: null }) }; return q; } };
}
const DEL = { allowed: ['approve'], effective_from: '2026-01-01' };

(async () => {
  check('committee majority: Annie never decides', (await AI.delegationFor(sb({ acc_delegation: DEL, arc_approval_workflow: 'acc_majority' }), 'c')) === null);
  check('committee unanimous: Annie never decides', (await AI.delegationFor(sb({ acc_delegation: DEL, arc_approval_workflow: 'acc_unanimous' }), 'c')) === null);
  check('bedrock_only keeps the written delegation', (await AI.delegationFor(sb({ acc_delegation: DEL, arc_approval_workflow: 'bedrock_only' }), 'c')) === DEL);
  check('no delegation stays none', (await AI.delegationFor(sb({ acc_delegation: null, arc_approval_workflow: 'bedrock_only' }), 'c')) === null);
  check('committeeVoteRequired', AI.committeeVoteRequired({ arc_approval_workflow: 'acc_majority' }) && !AI.committeeVoteRequired({ arc_approval_workflow: 'bedrock_only' }) && !AI.committeeVoteRequired(null));

  const portal = fs.readFileSync(path.join(__dirname, '..', 'api', 'portal.js'), 'utf8');
  const vote = portal.slice(portal.indexOf("router.post('/acc-reviews/:appId/vote'"));
  check('vote endpoint answers 410 and writes nothing', /status\(410\)/.test(vote.slice(0, 400)) && !/application_committee_votes/.test(vote.slice(0, 400)));
  check('historical reads stay', portal.includes("router.get('/acc-reviews'") && portal.includes("router.get('/acc-reviews/:appId'"));
  const home = fs.readFileSync(path.join(__dirname, '..', 'public', 'portal.html'), 'utf8');
  check('portal home has no committee tile', !/acc_reviews/.test(home));
  const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'portal-acc-review.html'), 'utf8');
  check('review page casts no vote', !/\/vote'/.test(page) && !/cast-btn/.test(page));

  if (failures) { console.log(`\n${failures} failed`); process.exit(1); }
  console.log('\ncommittee voting retired: all passed');
})().catch((e) => { console.error(e); process.exit(1); });
