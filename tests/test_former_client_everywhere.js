// ============================================================================
// tests/test_former_client_everywhere.js — lifecycle.js is the one rule.
// ----------------------------------------------------------------------------
// Ed 2026-12-04: "Make lifecycle.js the authoritative source for determining
// whether a community is eligible for active management services. All
// operational workflows should use this existing control rather than creating
// separate rules. Preserve historical records and staff access, but prevent new
// operational work, AI processing, homeowner correspondence and scheduled
// communications for former clients."
//
// communities.active stays true on an archived former client, so every
// `.eq('active', true)` path let it through. Each path below must consult
// lib/community/lifecycle before it sends or writes. Source-level checks (the
// paths need a live mailbox / database to run end to end) plus the pure rule.
// ============================================================================
const assert = require('assert');
const fs = require('fs');
const path = require('path');
// npm test gives children no Supabase env; lifecycle.js builds its client at load. Nothing here queries.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost:54321';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'test-key';
const { evaluate, isEnded, isOperational } = require('../lib/community/lifecycle');

let pass = 0; let fail = 0;
const check = (name, fn) => { try { fn(); pass++; console.log('  ✓ ' + name); } catch (e) { fail++; console.log('  ✗ ' + name + '\n      ' + e.message); } };
const src = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const LC = /canDo|assertCanDo|isEnded|isOperational|operationalCommunities/;
// `needle` must appear after a lifecycle reference inside the same file region starting at `anchor`.
function gatedBefore(rel, anchor, needle, span = 4000) {
  const s = src(rel);
  const a = s.indexOf(anchor);
  assert.ok(a >= 0, `${rel}: anchor not found: ${anchor}`);
  const region = s.slice(a, a + span);
  const n = region.indexOf(needle);
  assert.ok(n >= 0, `${rel}: "${needle}" not found after anchor`);
  const m = region.slice(0, n).match(LC);
  assert.ok(m, `${rel}: no lifecycle check before "${needle}"`);
}

// Synthetic rows only (no real community data).
const ENDED = { id: 'c-ended', name: 'Former Client HOA', management_status: 'archived', management_end_date: '2026-06-30', financials_active: true, enforcement_active: true, arc_active: true };
const PAST_END = { id: 'c-past', name: 'Past End HOA', management_status: 'terminating', management_end_date: '2026-01-31' };
const ACTIVE = { id: 'c-active', name: 'Active HOA', management_status: 'active', management_end_date: null };
const PROSPECT = { id: 'c-prospect', name: 'Prospect HOA', management_status: 'prospect' };
const TODAY = '2026-12-04';

console.log('\nThe rule (pure evaluate)');
for (const svc of ['correspondence', 'portal', 'objectives']) {
  check(`${svc}: refused for an ended community`, () => {
    const r = evaluate(svc, ENDED, TODAY);
    assert.strictEqual(r.allowed, false);
    assert.match(r.reason, /stopped managing/);
  });
  check(`${svc}: refused past the last day even while still 'terminating'`, () => assert.strictEqual(evaluate(svc, PAST_END, TODAY).allowed, false));
  check(`${svc}: allowed for an active community`, () => assert.strictEqual(evaluate(svc, ACTIVE, TODAY).allowed, true));
  check(`${svc}: not newly refused for a prospect`, () => assert.strictEqual(evaluate(svc, PROSPECT, TODAY).allowed, true));
  check(`${svc}: fail-open with no row (lookup error)`, () => assert.strictEqual(evaluate(svc, null, TODAY).allowed, true));
}
check('isEnded / isOperational agree on the synthetic rows', () => {
  assert.strictEqual(isEnded(ENDED, TODAY), true);
  assert.strictEqual(isOperational(ENDED, TODAY), false);
  assert.strictEqual(isEnded(ACTIVE, TODAY), false);
  assert.strictEqual(isOperational(ACTIVE, TODAY), true);
});

console.log('\nEvery path consults lifecycle before it sends or writes');
check('graph_ingest: former-client flag set from canDo(correspondence)', () => {
  const s = src('lib/email/graph_ingest.js');
  assert.match(s, /canDo\('correspondence', res\.community_id\)/);
});
check('graph_ingest: generic draftReply is skipped for a former client', () => gatedBefore('lib/email/graph_ingest.js', "canDo('correspondence', res.community_id)", 'await draftReply(', 40000));
check('graph_ingest: handleInternal / handleExternal / external route gated by _formerClient', () => {
  const s = src('lib/email/graph_ingest.js');
  const hi = s.indexOf("require('../amanda/internal_replies').handleInternal(");
  const he = s.indexOf("require('../amanda/internal_replies').handleExternal(");
  const ex = s.indexOf("require('../team/external_reply').prepareExternalReply(");
  for (const [name, at] of [['handleInternal', hi], ['handleExternal', he], ['prepareExternalReply', ex]]) {
    assert.ok(at > 0, `${name} call not found`);
    const block = s.lastIndexOf('if (insId', at);
    assert.ok(block > 0 && /!_formerClient/.test(s.slice(block, s.indexOf('{', block))), `${name}: its guarding if() does not check _formerClient`);
  }
});
check('awaiting_reply: sweep checks lifecycle before the follow-up send', () => gatedBefore('lib/team/awaiting_reply.js', 'async function sweep(', '.handleExternal)('));
check('awaiting_reply: a former client\'s wait is closed, nothing sent', () => assert.match(src('lib/team/awaiting_reply.js'), /if \(!lc\.allowed\) \{[\s\S]{0,300}closeById\(/));
// Broadcasts (Ed 2026-12-04, one engine, migration 660): the audience is built by
// lib/comms/broadcast/audience.js, gated by lifecycle per community (and again at release).
check('broadcast audience: scopeCommunities gates every community by lifecycle before reading lots', () => {
  gatedBefore('lib/comms/broadcast/audience.js', 'async function scopeCommunities(', ".from('communities')");
  assert.match(src('lib/comms/broadcast/audience.js'), /operationalCommunities\(supabase\)/);
});
check('broadcast release: the ledger (with its lifecycle gate) is rebuilt before the claim to sending', () => {
  // buildLedger reads lots only for the communities scopeCommunities (lifecycle-gated, above) allowed.
  assert.match(src('lib/comms/broadcast/audience.js'), /async function buildLedger\([\s\S]{0,400}await scopeCommunities\([\s\S]{0,400}if \(!cids\.length\) return empty;[\s\S]{0,200}from\('properties'\)/);
  const s = src('lib/comms/broadcast/send.js');
  const a = s.indexOf('async function release(');
  assert.ok(s.indexOf('A.buildLedger(', a) < s.indexOf("status: 'sending'", a), 'release must rebuild the ledger before claiming');
});
check('broadcast prepare: a draft for an ended community is refused', () => gatedBefore('lib/comms/broadcast/prepare.js', 'async function prepareBroadcast(', ".from('email_campaigns').insert("));
check('lifecycle: optional broadcasts stop while a community winds down', () => {
  const c = { id: 'x', management_status: 'terminating', management_end_date: '2999-01-01' };
  assert.strictEqual(evaluate('broadcast_optional', c).allowed, false);
  assert.strictEqual(evaluate('correspondence', c).allowed, true);
});
check('newsletters: member flyer broadcast refused for an ended community', () => gatedBefore('api/newsletters.js', "router.post('/issues/:id/send-email'", 'prepareBroadcast(supabase'));
check('agendas: notice blast refused for an ended community', () => gatedBefore('api/agendas.js', "router.post('/:id/notice-blast/send'", 'prepareBroadcast(supabase'));
check('email_drafts: releaseScheduled holds an ended community before sendHandler', () => gatedBefore('api/email_drafts.js', 'async function releaseScheduled(', 'await sendHandler('));
check('certified_fee: _sweep drops communities refused for financials before posting', () => {
  gatedBefore('lib/enforcement/certified_fee.js', 'async function _sweep(', 'postCertifiedViolationFee(supabase, p');
  assert.match(src('lib/enforcement/certified_fee.js'), /canDo\('financials', c\.id\)/);
});
check('portal_admin: bulk invite refused before the roster load', () => gatedBefore('api/portal_admin.js', "router.post('/community/:communityId/bulk-invite'", 'loadInviteRoster(supabase'));
check('invite_roster: loadInviteRoster asserts portal before reading the roster', () => gatedBefore('lib/portal/invite_roster.js', 'async function loadInviteRoster(', "from('v_current_property_owners')"));
check('reconcile: no new objective for an ended community (named skip)', () => {
  gatedBefore('lib/team/reconcile.js', 'async function reconcileForEvent(', 'O.openObjective(');
  assert.match(src('lib/team/reconcile.js'), /skipped: 'community_ended'/);
});
check('objectives: openObjective checks lifecycle before the insert (returns null, callers handle it)', () => gatedBefore('lib/team/objectives.js', 'async function openObjective(', ".from('objectives').insert("));
check('ar_reminder: ended communities excluded', () => gatedBefore('lib/notifications/ar_reminder.js', 'async function computeStaleness(', 'latestByCommunity.get('));
check('inspections: trash-day windows exclude ended communities', () => gatedBefore('api/inspections.js', "'/inspections/trash-inspection-days'", 'computeWindows('));
check('access_request: matchableCommunityIds also excludes isEnded', () => assert.match(src('lib/portal/access_request.js'), /async function matchableCommunityIds[\s\S]{0,600}!isEnded\(c\)/));
check('lifecycle canDo doc lists correspondence, portal, objectives', () => {
  const s = src('lib/community/lifecycle.js');
  for (const w of ['correspondence', 'portal', 'objectives']) assert.match(s, new RegExp(`\\*\\s+${w}\\s`));
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
