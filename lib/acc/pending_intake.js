// ============================================================================
// lib/acc/pending_intake.js  (Ed 2026-07-13)
// ----------------------------------------------------------------------------
// The ONE intake path all three doors use to drop an application into the
// working decision engine's queue. Runs the shared engine (unchanged), captures
// its drafted recommendation + letter, and lands an acc_decisions row in
// status='pending_review' for a human to review, accept/adjust, and send.
// Idempotent via intake_source_ref. Best-effort file archival to storage.
// ============================================================================
const { route: aiRoute } = require('../../lib/ai/router');
const { createClient } = require('@supabase/supabase-js');
const Anthropic = require('../../lib/ai/anthropic');
const { runEngine, isReady } = require('./engine_registry');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const { BEDROCK_MGMT_CO_ID } = require('../company');

const DECISIONS = ['approved_no_conditions', 'approved_with_conditions', 'request_more_info', 'incomplete', 'denied'];

// Classify the engine's own recommendation into a structured decision_type so
// the queue can show it as an accept-or-change suggestion. Advisory only.
async function classifyRecommendation(reviewText, letterBody) {
  const src = `${reviewText || ''}\n\nLETTER:\n${letterBody || ''}`.slice(0, 8000);
  try {
    const r = await anthropic.messages.create({
      model: aiRoute('acc.pending_intake_classify'), max_tokens: 20,
      messages: [{ role: 'user', content: `An HOA ACC reviewer wrote the analysis + letter below. What did they RECOMMEND? Answer with EXACTLY one token: approved_no_conditions, approved_with_conditions, request_more_info, or denied.\n\n${src}` }],
    });
    const t = (r.content?.[0]?.text || '').trim().toLowerCase().replace(/[^a-z_]/g, '');
    if (t === 'incomplete') return 'request_more_info';
    return DECISIONS.includes(t) ? t : 'request_more_info';
  } catch (_) { return 'request_more_info'; }
}

async function resolveCommunityId(communityId, communityName) {
  if (communityId) return communityId;
  if (!communityName) return null;
  try {
    const { data } = await supabase.from('communities').select('id').eq('management_company_id', BEDROCK_MGMT_CO_ID).ilike('name', communityName).maybeSingle();
    return data ? data.id : null;
  } catch (_) { return null; }
}

// Duplicate guard (Ed 2026-07-17). A homeowner emailing an application for a
// project staff ALREADY decided directly would otherwise create a redundant
// pending review — and a second decision on it re-bills the ARC fee. Return the
// most recent DECIDED decision for the same property (address-matched within
// the community) in the last `withinDays`, so the reviewer is warned. We FLAG,
// never drop — a genuinely new project must still get its review.
const normAddr = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
async function findRecentDecisionForAddress(cid, address, withinDays = 120) {
  if (!cid || !address) return null;
  const target = normAddr(address);
  if (!target) return null;
  const sinceIso = new Date(Date.now() - withinDays * 86400000).toISOString();
  try {
    const { data } = await supabase.from('acc_decisions')
      .select('id, created_at, decision_type, project_summary, homeowner_address')
      .eq('community_id', cid).eq('status', 'decided')
      .gte('created_at', sinceIso).order('created_at', { ascending: false }).limit(50);
    return (data || []).find((d) => {
      const a = normAddr(d.homeowner_address);
      return a && (a === target || a.includes(target) || target.includes(a));
    }) || null;
  } catch (_) { return null; }
}

// Format the portal's structured application_data into the same plain-text shape
// the system engine already reads from `typedDetails` (staff door). This is what
// lets the PORTAL go through the ONE brain: its typed form fields become engine
// input alongside any uploaded files, instead of a second assessment engine.
function formatPortalAppForEngine(applicationData = {}, meta = {}) {
  const d = applicationData || {};
  const line = (label, v) => (v == null || v === '' ? null : `${label}: ${typeof v === 'object' ? JSON.stringify(v) : v}`);
  const rows = [
    line('Project type', d.project_type),
    line('Description', d.project_description),
    line('Materials', d.materials),
    line('Colors', d.colors),
    line('Dimensions', d.dimensions),
    line('Location on property', d.location_on_property),
    line('Setbacks / distance from lot lines', d.setbacks),
    line('Contractor', d.contractor),
    line('Estimated cost', d.estimated_cost != null ? `$${d.estimated_cost}` : null),
    line('Expected start', d.start_date),
    line('Expected completion', d.completion_date),
    line('Homeowner', meta.submitterName),
    line('Property address', meta.propertyAddress),
  ].filter(Boolean);
  return rows.length ? `HOMEOWNER-SUBMITTED PORTAL APPLICATION (structured form):\n${rows.join('\n')}` : '';
}

// files: [{ fieldname:'pdf'|'images', buffer, mimetype, originalname }] (engine shape).
// Returns { status:'created'|'exists'|'skipped'|'error', id?, ai_recommendation?, ... }.
// typedDetails: optional plain-text application facts (portal form data) fed to
//   the engine alongside files — lets a form-only portal app (no PDF) run.
// communityApplicationId: link back to the portal intake row for status sync-out.
async function createPendingAccDecision({ community, communityId, files = [], submitterEmail = null, submitterName = null, source = 'email', intakeSourceRef = null, propertyAddress = null, reference = null, typedDetails = null, conversationContext = null, communityApplicationId = null, intakeErrors = [], receivedAt = null, receivedAtBasis = null, deferIssue = false }) {
  if (!isReady()) return { status: 'skipped', reason: 'engine_not_ready' };
  if (!community) return { status: 'skipped', reason: 'no_community' };
  // A portal app can be form-only (no upload). Require files OR typed details.
  if (!files.length && !(typedDetails && typedDetails.trim())) return { status: 'skipped', reason: 'no_input' };

  // Former clients (Ed 2026-12-04, standing rule for every former client association): "Preserve all historical
  // records and exclude [it] from active workflows, automated processing and communications going forward." Every
  // intake door (email, portal, web form) comes through here, so a former client's application opens no case, runs
  // no engine and sends no receipt (EAG-ARC-2026-0011 was opened on 10/22, three weeks after Eaglewood's last day).
  // The inbound email or form itself is kept where it arrived. lib/community/lifecycle is fail-open on a lookup error.
  const lifeCid = await resolveCommunityId(communityId, community);
  if (lifeCid) {
    const life = await require('../community/lifecycle').canDo('arc', lifeCid);
    if (!life.allowed) {
      console.warn('[acc_pending] former client: no case opened', JSON.stringify({ community_id: lifeCid, source, intake_source_ref: intakeSourceRef }));
      return { status: 'skipped', reason: 'former_client', detail: life.reason };
    }
  }

  // Idempotency.
  if (intakeSourceRef) {
    const { data: existing } = await supabase.from('acc_decisions').select('id').eq('intake_source_ref', intakeSourceRef).limit(1);
    if (existing && existing.length) return { status: 'exists', id: existing[0].id };
  }

  // Run the shared engine (isAdmin so we get the workpaper to store). Pass the
  // portal's typed form facts as typedDetails so a form-only app still assesses.
  let out;
  // What trustEd already knows about the lot (violations, other ACC cases), so an
  // application filed in response to a violation is reviewed as one (Ed 2026-11-19).
  const history = await require('./property_history').propertyHistory(supabase, { communityId: await resolveCommunityId(communityId, community), address: propertyAddress });
  try { out = await runEngine({ community, files, typedDetails: typedDetails || undefined, additionalContext: history || undefined, conversationContext: conversationContext || undefined, isAdmin: true }); }
  catch (e) { console.error('[acc_pending] engine failed:', e.message); return { status: 'error', error: e.message }; }

  const ex = out.extracted || {};
  const reviewText = (out.review || '').replace(/^\*\*\*[^\n]*\n+/, '').replace(/\n+\*\*\* END[^\n]*$/, '').trim();
  const ai_recommendation = await classifyRecommendation(reviewText, out.letter_body);
  const cid = await resolveCommunityId(communityId, community);

  // Duplicate guard: warn the reviewer if this property already has a recent
  // decided decision (prepended to the review text so it's impossible to miss).
  let dupNote = '';
  const dupOf = await findRecentDecisionForAddress(cid, ex.homeowner_address || propertyAddress);
  if (dupOf) {
    dupNote = `⚠️ POSSIBLE DUPLICATE — ${dupOf.homeowner_address || 'this property'} already has a DECIDED ACC decision from ${String(dupOf.created_at).slice(0, 10)} (${dupOf.decision_type || 'decided'}) for: "${(dupOf.project_summary || '').slice(0, 160)}". If this is the same request, DISMISS this instead of issuing a new decision or letter — a second decision re-bills the ARC fee.\n\n`;
  }

  const baseRow = {
    management_company_id: BEDROCK_MGMT_CO_ID,
    community_id: cid, community_name: community,
    homeowner_name: ex.homeowner_name || submitterName || null,
    homeowner_address: ex.homeowner_address || propertyAddress || null,
    project_summary: ex.project_summary || null,
    reference_number: reference || ex.reference_number || null,
    status: 'pending_review', source, submitter_email: submitterEmail,
    ai_recommendation, ai_review_text: (dupNote + (reviewText || '')) || null, ai_letter_body: out.letter_body || null,
    intake_source_ref: intakeSourceRef,
  };
  // When the homeowner submitted it (migration 579). Degrades: until 579 is
  // applied the insert is retried without it, so an application is never lost.
  const RECEIVED = receivedAt ? { received_at: receivedAt, received_at_basis: receivedAtBasis || null } : null;
  // Include the portal link when we have one — but degrade gracefully if
  // migration 333 (community_application_id) isn't applied yet: PostgREST fails
  // the WHOLE insert on an unknown column, which would silently drop the app from
  // the queue. On that specific error, retry WITHOUT the link so the app still
  // reaches staff (unlinked); once the migration is applied it links normally.
  let rec, error;
  {
    const withLink = communityApplicationId ? { ...baseRow, community_application_id: communityApplicationId } : baseRow;
    ({ data: rec, error } = await supabase.from('acc_decisions').insert(RECEIVED ? { ...withLink, ...RECEIVED } : withLink).select('id').single());
    if (error && RECEIVED && /received_at/.test(error.message || '')) {
      console.warn('[acc_pending] received_at column missing (apply migration 579); inserting without the original receipt date.');
      ({ data: rec, error } = await supabase.from('acc_decisions').insert(withLink).select('id').single());
    }
    if (error && communityApplicationId && /community_application_id/.test(error.message || '')) {
      console.warn('[acc_pending] community_application_id column missing (apply migration 333) — inserting unlinked.');
      ({ data: rec, error } = await supabase.from('acc_decisions').insert(baseRow).select('id').single());
    }
  }
  if (error) {
    if (String(error.code) === '23505') return { status: 'exists' };
    console.error('[acc_pending] insert failed:', error.message);
    return { status: 'error', error: error.message };
  }
  const id = rec.id;

  // Back-link the portal intake row to its canonical decision so the portal
  // status page can find the outcome without a scan (best-effort).
  if (communityApplicationId) {
    try { await supabase.from('community_applications').update({ acc_decision_id: id }).eq('id', communityApplicationId); } catch (_) {}
  }

  // Archive source files under the decision with their ORIGINAL names; every
  // upload is checked and a failure is recorded on the case, never dropped
  // (lib/acc/documents.js; Issue #14). The form stays at application.pdf;
  // other PDFs (a survey, a plot plan) are supporting documents, not "photos".
  const D = require('./documents');
  const arch = await D.archiveCaseFiles(supabase, { decisionId: id, files, sourceRef: intakeSourceRef, newCase: true });
  {
    const { error: pErr } = await supabase.from('acc_decisions').update({ application_pdf_storage_path: arch.applicationPath, photo_storage_paths: arch.photos, supporting_docs_storage_paths: arch.supporting, updated_at: new Date().toISOString() }).eq('id', id);
    if (pErr) console.error(`[acc_pending] case ${id}: document paths not recorded: ${pErr.message}`);
  }
  try { await D.recordCaseDocuments(supabase, id, { manifest: arch.manifest, errors: (intakeErrors || []).concat(arch.errors) }); }
  catch (e) { console.error(`[acc_pending] case ${id}: document manifest not recorded: ${e.message}`); }

  // Annie issues a routine decision herself once it is hers to issue (Ed
  // 2026-11-18); anything else stays in the queue (lib/acc/annie_issue).
  // A door that sends its own receipt first (email) defers this and calls it after.
  if (!deferIssue) require('./annie_issue').issueIfReadySoon(supabase, id, { source: 'intake' });

  return { status: 'created', id, ai_recommendation, community_name: community, homeowner_name: ex.homeowner_name || null, project_summary: ex.project_summary || null };
}

// Attach follow-up documents to an EXISTING open application — a homeowner emails
// in the rest of their package after we asked for more. PDFs append to
// supporting_docs_storage_paths, images to photo_storage_paths, the contributing
// email is recorded, and the case flips back to 'pending_review' (a fresh doc
// means it's ready to look at again). Tolerant: if migration 326 isn't applied
// yet the update errors and the caller falls back to creating a new record.
async function attachDocsToApplication({ applicationId, files = [], sourceRef = null, intakeErrors = [], reassess = true, deferIssue = false }) {
  if (!applicationId || (!files.length && !intakeErrors.length)) return { status: 'skipped', reason: 'nothing_to_attach' };
  const { data: app, error } = await supabase.from('acc_decisions')
    .select('status, photo_storage_paths, supporting_docs_storage_paths, source_email_refs')
    .eq('id', applicationId).maybeSingle();
  if (error || !app) return { status: 'error', error: error ? error.message : 'application_not_found' };
  // Documents never attach to a finalized / closed case: its record is history (Issue #14).
  if (!['pending_review', 'awaiting_info'].includes(app.status)) return { status: 'not_open', case_status: app.status };
  const photos = Array.isArray(app.photo_storage_paths) ? app.photo_storage_paths.slice() : [];
  const docs = Array.isArray(app.supporting_docs_storage_paths) ? app.supporting_docs_storage_paths.slice() : [];
  const refs = Array.isArray(app.source_email_refs) ? app.source_email_refs.slice() : [];
  // Original names kept, every upload checked (lib/acc/documents.js; Issue #14).
  const D = require('./documents');
  const arch = await D.archiveCaseFiles(supabase, { decisionId: applicationId, files, sourceRef, newCase: false });
  photos.push(...arch.photos); docs.push(...arch.supporting);
  if (sourceRef && !refs.includes(sourceRef)) refs.push(sourceRef);
  const { error: uErr } = await supabase.from('acc_decisions').update({
    photo_storage_paths: photos,
    supporting_docs_storage_paths: docs,
    source_email_refs: refs,
    last_document_added_at: new Date().toISOString(),
    status: 'pending_review',
    updated_at: new Date().toISOString(),
  }).eq('id', applicationId).in('status', ['pending_review', 'awaiting_info']);
  if (uErr) return { status: 'error', error: uErr.message };
  try { await D.recordCaseDocuments(supabase, applicationId, { manifest: arch.manifest, errors: (intakeErrors || []).concat(arch.errors) }); }
  catch (e) { console.error(`[acc_pending] case ${applicationId}: document manifest not recorded: ${e.message}`); }
  const added = arch.manifest.length;

  // New evidence -> a CURRENT review against everything now on the case, so the
  // case stops saying "survey missing" after the survey arrives. The original
  // intake analysis stays as history. The review itself decides nothing; a
  // routine case Annie may decide is then issued by lib/acc/annie_issue.
  let review = null;
  if (reassess && added > 0 && isReady()) {
    try { review = await reassessCase(applicationId, 'documents_received', { deferIssue }); }
    catch (e) { review = { status: 'error', error: e.message }; console.error(`[acc_pending] case ${applicationId}: current review not refreshed: ${e.message}`); }
  }
  return { status: 'attached', id: applicationId, added, failed: arch.errors.length + (intakeErrors || []).length, review };
}

// Re-run the review on a case's CURRENT documents (lib/acc/documents.js).
async function reassessCase(decisionId, trigger = 'staff', { deferIssue = false } = {}) {
  return require('./documents').reassessAccCase(supabase, decisionId, {
    runEngine, classifyRecommendation, trigger, deferIssue,
    download: async (path) => {
      const { data, error } = await supabase.storage.from('documents').download(path);
      if (error) throw new Error(error.message || 'download failed');
      return Buffer.from(await data.arrayBuffer());
    },
  });
}

module.exports = { createPendingAccDecision, attachDocsToApplication, formatPortalAppForEngine, reassessCase, classifyRecommendation };
