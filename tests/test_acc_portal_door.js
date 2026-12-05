// ============================================================================
// tests/test_acc_portal_door.js  (Ed 2026-12-04)
// ----------------------------------------------------------------------------
// The portal ARC door enters Annie's workflow (lib/acc/portal_intake) and the
// homeowner sees the one case record (lib/acc/portal_view):
//   * a portal submission creates ONE acc_decisions case through the shared
//     intake (source 'portal', linked to the portal row), then Annie's first
//     contact runs;
//   * the same homeowner with an open case at the same lot joins that case
//     (no second case); an address-only match does not;
//   * an already-linked row is never filed twice; an intake failure is recorded;
//   * the homeowner view carries no reference number, plain status words;
//   * unlinked portal rows surface as "Received, not filed" (not while in flight,
//     not pre-cutoff history);
//   * the re-review reads the typed portal form (lib/acc/correspondence).
// Synthetic names and addresses only (public repo).
// Run: node tests/test_acc_portal_door.js
// ============================================================================
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost:54321';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'test-key';
const PI = require('../lib/acc/portal_intake');
const PV = require('../lib/acc/portal_view');
const C = require('../lib/acc/correspondence');

let failures = 0;
const check = (name, cond, detail) => { if (cond) console.log(`  \x1b[32m✓\x1b[0m ${name}`); else { failures++; console.log(`  \x1b[31m✗ ${name}\x1b[0m${detail ? '\n      ' + detail : ''}`); } };

// Minimal supabase fake for recordOutcome (community_applications select/update).
function fakeSupabase() {
  const updates = [];
  const sb = {
    updates,
    from(table) {
      const q = { _t: table, _patch: null,
        select() { return q; }, eq() { return q; },
        maybeSingle: async () => ({ data: { internal_notes: null }, error: null }),
        update(p) { q._patch = p; updates.push({ table, patch: p }); return { eq: async () => ({ error: null }) }; } };
      return q;
    },
  };
  return sb;
}

function deps({ open = null, pend = { status: 'created', id: 'case-new' }, lifecycleFor = null } = {}) {
  const calls = { create: [], attach: [], reassess: [], first: [], issue: [], soon: [], capture: [] };
  return {
    calls,
    d: {
      pendingIntake: {
        createPendingAccDecision: async (a) => { calls.create.push(a); return pend; },
        attachDocsToApplication: async (a) => { calls.attach.push(a); return { status: 'attached', id: a.applicationId, added: a.files.length }; },
        reassessCase: async (id) => { calls.reassess.push(id); return { status: 'reviewed' }; },
        formatPortalAppForEngine: require('../lib/acc/pending_intake').formatPortalAppForEngine,
      },
      matcher: {
        findOpenAccApplication: async () => open,
        captureCorrespondent: async (_s, a) => { calls.capture.push(a); return { ok: true }; },
      },
      firstContact: { respondToApplication: async (_s, id) => { calls.first.push(id); return { outcome: 'receipt' }; } },
      lifecycle: lifecycleFor || { canDo: async () => ({ allowed: true }) },
      annieIssue: { issueIfReady: async (_s, id) => { calls.issue.push(id); return {}; }, issueIfReadySoon: (_s, id) => { calls.soon.push(id); } },
    },
  };
}

const APP = { id: 'app-1', submitted_at: '2026-12-05T15:00:00Z' };
const COMM = { id: 'comm-1', name: 'Sample Creek Estates' };
const FILES = [
  { buffer: Buffer.from('%PDF'), mimetype: 'application/pdf', originalname: 'form.pdf' },
  { buffer: Buffer.from('img'), mimetype: 'image/jpeg', originalname: 'front.jpg' },
  { buffer: Buffer.from('x'), mimetype: 'text/plain', originalname: 'notes.txt' },
];
const FORM = { description: 'Paint the front door black', color: 'Sample Paint Midnight', contractor: 'Self' };

(async () => {
  console.log('portal door: engine file shape');
  {
    const f = PI.engineFiles(FILES);
    check('PDF -> pdf, image -> images, other files dropped', f.length === 2 && f[0].fieldname === 'pdf' && f[1].fieldname === 'images');
    const t = PI.typedDetailsFor(FORM, { submitterName: 'Pat Sample', propertyAddress: '100 Sample Oak Cir', completenessIssues: [{ ask: 'At least 2 photos' }] });
    check('typed form reaches the engine (description, color, contractor)', /Description: Paint the front door black/.test(t) && /Colors: Sample Paint Midnight/.test(t) && /Contractor: Self/.test(t), t);
    check('checklist gaps are context, not a demand', /did not find: At least 2 photos/.test(t) && /Request only what/.test(t));
  }

  console.log('portal door: new application -> one case + first contact');
  {
    const sb = fakeSupabase(); const { d, calls } = deps();
    const r = await PI.intakePortalApplication(sb, { app: APP, community: COMM, files: FILES, applicationData: FORM, submitterEmail: 'pat.sample@example.com', submitterName: 'Pat Sample', propertyAddress: '100 Sample Oak Cir', reference: 'SAM-ARC-2026-0007' }, d);
    check('created', r.status === 'created' && r.id === 'case-new');
    const c = calls.create[0] || {};
    check('shared intake, source portal, linked to the portal row, idempotency key', c.source === 'portal' && c.communityApplicationId === 'app-1' && c.intakeSourceRef === 'portal:app-1' && c.deferIssue === true);
    check('reference from the shared counter is passed through', c.reference === 'SAM-ARC-2026-0007');
    check("Annie's first contact runs (receipt or receipt with outcome)", calls.first[0] === 'case-new' && calls.soon.length === 0);
    check('portal row linked to the case', sb.updates.some((u) => u.patch.acc_decision_id === 'case-new'));
  }

  console.log('portal door: same homeowner, open case at the same lot -> joins it');
  {
    const sb = fakeSupabase(); const { d, calls } = deps({ open: { id: 'case-open', _match_reasons: ['email', 'address'] } });
    const r = await PI.intakePortalApplication(sb, { app: APP, community: COMM, files: FILES, applicationData: FORM, submitterEmail: 'pat.sample@example.com', propertyAddress: '100 Sample Oak Cir' }, d);
    check('attached, no new case', r.status === 'attached' && r.id === 'case-open' && calls.create.length === 0);
    check('uploads join the open case and Annie takes her next step', calls.attach[0] && calls.attach[0].applicationId === 'case-open' && calls.issue[0] === 'case-open');
    check('portal row linked to the open case', sb.updates.some((u) => u.patch.acc_decision_id === 'case-open'));
  }
  {
    const sb = fakeSupabase(); const { d, calls } = deps({ open: { id: 'case-other', _match_reasons: ['address'] } });
    const r = await PI.intakePortalApplication(sb, { app: APP, community: COMM, files: FILES, applicationData: FORM, submitterEmail: 'pat.sample@example.com', propertyAddress: '100 Sample Oak Cir' }, d);
    check('address-only match (someone else) never joins: a new case', r.status === 'created' && calls.attach.length === 0);
  }
  {
    const sb = fakeSupabase(); const { d, calls } = deps({ open: { id: 'case-open', _match_reasons: ['email', 'address'] } });
    await PI.intakePortalApplication(sb, { app: APP, community: COMM, files: [], applicationData: FORM, submitterEmail: 'pat.sample@example.com', propertyAddress: '100 Sample Oak Cir' }, d);
    check('form-only follow-up on an open case still re-reviews', calls.reassess[0] === 'case-open');
  }

  console.log('portal door: idempotent and failures recorded');
  {
    const sb = fakeSupabase(); const { d, calls } = deps();
    const r = await PI.intakePortalApplication(sb, { app: { ...APP, acc_decision_id: 'case-x' }, community: COMM, files: FILES }, d);
    check('an already-linked row is never filed again', r.status === 'exists' && calls.create.length === 0);
  }
  {
    const sb = fakeSupabase(); const { d } = deps({ pend: { status: 'skipped', reason: 'engine_not_ready' } });
    const r = await PI.intakePortalApplication(sb, { app: APP, community: COMM, files: FILES, applicationData: FORM, submitterEmail: 'pat.sample@example.com' }, d);
    check('engine not ready: reported, recorded on the row, not linked', r.status === 'engine_not_ready' && sb.updates.some((u) => /engine_not_ready/.test(u.patch.internal_notes || '')) && !sb.updates.some((u) => u.patch.acc_decision_id));
  }
  {
    const sb = fakeSupabase(); const { d, calls } = deps();
    await PI.intakePortalApplication(sb, { app: APP, community: COMM, files: FILES, applicationData: FORM, submitterEmail: 'homeowner@unknown.invalid' }, d);
    check('no real homeowner address: no receipt attempt, Annie still takes her next step', calls.first.length === 0 && calls.soon[0] === 'case-new');
  }

  console.log('former clients');
  {
    const sb = fakeSupabase(); const { d, calls } = deps({ lifecycleFor: { canDo: async () => ({ allowed: false, reason: 'ended' }) } });
    const r = await PI.intakePortalApplication(sb, { app: APP, community: COMM, files: FILES, applicationData: FORM, submitterEmail: 'pat.sample@example.com' }, d);
    check('former client: no case, no receipt, the portal row untouched', r.status === 'former_client' && calls.create.length === 0 && calls.first.length === 0 && calls.capture.length === 0 && sb.updates.length === 0);
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'api', 'portal.js'), 'utf8');
    const sub = src.slice(src.indexOf("router.post('/arc/submit'"));
    const gate = sub.indexOf("canDo('arc', community.id)"); const insert = sub.indexOf(".from('community_applications')");
    check('submit route refuses a former client before writing any row, in plain words', gate > 0 && insert > gate && /ARC_NOT_ACCEPTED_MESSAGE/.test(sub.slice(gate, gate + 300)) && !/Bedrock stopped|former/i.test((src.match(/ARC_NOT_ACCEPTED_MESSAGE = '([^']+)'/) || [])[1] || 'missing'));
  }

  console.log('homeowner view: one record, no reference numbers');
  {
    const v = PV.homeownerCaseView({ id: 'c1', reference_number: 'SAM-ARC-2026-0007', status: 'decided', decision_type: 'approved_with_conditions', project_summary: 'Front door paint', created_at: '2026-12-05T15:01:00Z', decided_at: '2026-12-06T10:00:00Z' });
    check('no reference number anywhere in the view', !JSON.stringify(v).includes('SAM-ARC'));
    check('plain status words', v.status_label === 'Approved with conditions' && v.letter_available === true && v.open === false);
    check('information requested', PV.homeownerCaseView({ status: 'awaiting_info' }).status_label === 'Information requested');
    check('denial wording', PV.homeownerCaseView({ status: 'decided', decision_type: 'denied' }).status_label === 'Not approved');
    check('a revised decision shows the decision in effect', PV.homeownerCaseView({ status: 'decided', decision_type: 'denied', effective: { decision_type: 'approved', finalized_at: '2026-12-07' } }).status_label === 'Approved');
    const rv = PV.receivedView({ id: 'a1', reference_number: 'SAM-ARC-2026-0008', application_data: { description: 'New cedar fence' }, submitted_at: '2026-12-05' });
    check('a submission not yet on a case shows as Received, without its reference', rv.status_label === 'Received' && !JSON.stringify(rv).includes('SAM-ARC'));
  }

  console.log('staff: portal rows not on a case are "Received, not filed"');
  {
    const now = Date.parse('2026-12-05T18:00:00Z');
    const rows = PI.portalIntakeExceptions([
      { id: 'p1', service_type: 'arc', final_status: 'pending_review', submitted_at: '2026-12-05T15:00:00Z', internal_notes: '[acc_intake 2026-12-05T15:01:00Z] engine_not_ready: not filed' },
      { id: 'p2', service_type: 'arc', final_status: 'pending_review', submitted_at: '2026-12-05T17:55:00Z' },
      { id: 'p3', service_type: 'arc', final_status: 'pending_review', submitted_at: '2026-07-13T15:00:00Z' },
      { id: 'p4', service_type: 'arc', final_status: 'pending_review', submitted_at: '2026-12-05T15:00:00Z', acc_decision_id: 'c' },
      { id: 'p5', service_type: 'key_fob', final_status: 'pending_review', submitted_at: '2026-12-05T15:00:00Z' },
    ], { now });
    check('only the failed one is listed (not in-flight, not pre-cutoff history, not linked, not fobs)', rows.length === 1 && rows[0].portal_application_id === 'p1' && /engine_not_ready/.test(rows[0].reason), JSON.stringify(rows));
  }

  console.log('re-review reads the portal form');
  {
    const conv = C.buildConversation({ id: 'c1', created_at: '2026-12-05T15:01:00Z' }, [], [{ at: '2026-12-05T15:00:00Z', text: C.portalFormText(FORM) }]);
    const block = C.contextBlock(conv);
    check('the typed form is in the review context', /submitted the application form in the portal/.test(block) && /front door black/.test(block), block);
    check('and counts as evidence', C.evidenceTexts(conv).some((t) => /Midnight/.test(t)));
    check('no submissions, no extra context', C.contextBlock(C.buildConversation({ id: 'c1' }, [], [])) === '');
  }

  console.log('the decision letter (with its conditions) for the current owner');
  {
    const PV = require('../lib/acc/portal_view');
    const PROP = { id: 'p1', community_id: 'com1', street_address: '1 Test Way' };
    const CASE = '11111111-1111-4111-8111-111111111111';
    const letterDb = (dec, stored) => ({
      from() { const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: dec, error: null }) }; return q; },
      storage: { from: () => ({ download: async (p) => (stored && p === dec.letter_pdf_storage_path ? { data: { arrayBuffer: async () => Buffer.from('stored-letter') }, error: null } : { data: null, error: { message: 'missing' } }) }) },
    });
    const decided = { id: CASE, community_id: 'com1', status: 'decided', finalization_id: 'f1', letter_pdf_storage_path: 'acc_decisions/x/letter.pdf' };
    const visible = [{ id: CASE, letter_available: true, status_label: 'Approved with conditions' }];
    const sealed = async () => Buffer.from('sealed-letter');
    const r1 = await PV.decisionLetterFor(letterDb(decided), PROP, CASE, { visible, sealedArtifact: sealed });
    check('serves the sealed letter in effect', r1 && r1.pdf.toString() === 'sealed-letter');
    const r2 = await PV.decisionLetterFor(letterDb(decided, true), PROP, CASE, { visible, sealedArtifact: async () => null });
    check('falls back to the stored letter for an older case', r2 && r2.pdf.toString() === 'stored-letter');
    check('nothing for a case not on this owner\'s lot or tenure', (await PV.decisionLetterFor(letterDb(decided), PROP, CASE, { visible: [], sealedArtifact: sealed })) === null);
    check('nothing before a letter exists', (await PV.decisionLetterFor(letterDb(decided), PROP, CASE, { visible: [{ id: CASE, letter_available: false }], sealedArtifact: sealed })) === null);
    check('nothing for another community\'s case', (await PV.decisionLetterFor(letterDb({ ...decided, community_id: 'other' }), PROP, CASE, { visible, sealedArtifact: sealed })) === null);
    const fs = require('fs'); const path = require('path');
    const portal = fs.readFileSync(path.join(__dirname, '..', 'api', 'portal.js'), 'utf8');
    check('the letter route uses the owner role and lot scope', /router\.get\('\/arc\/:caseId\/letter'[\s\S]{0,900}assertOwnerLikeRole[\s\S]{0,900}resolveScopedProperty[\s\S]{0,900}decisionLetterFor/.test(portal));
    const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'portal-arc.html'), 'utf8');
    check('the page links the letter and says the conditions are in it', /View decision letter/.test(page) && /conditions of your approval are listed in the letter/.test(page));
  }

  if (failures) { console.log(`\n${failures} failed`); process.exit(1); }
  console.log('\nall portal-door checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
