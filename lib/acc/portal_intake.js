// ============================================================================
// lib/acc/portal_intake.js  (Ed 2026-12-04)
// ----------------------------------------------------------------------------
// THE PORTAL DOOR INTO ANNIE'S WORKFLOW. Scar: the signed-in portal route
// (POST /api/portal/arc/submit) wrote only community_applications and ran a
// completeness check. It never created an acc_decisions case, so a portal
// application got no review, no receipt, no request for information and no
// decision, and no staff screen showed it. The public web form had the bridge
// (createPendingAccDecision); the portal did not.
//
// intakePortalApplication() is the portal's one path into the SAME intake every
// other door uses:
//   1. already linked (community_applications.acc_decision_id)  -> nothing to do
//   2. the same homeowner has an OPEN case at this lot (lib/acc/
//      match_open_application, the matcher the email door uses) -> the upload
//      joins that case (attachDocsToApplication), the portal row links to it,
//      the case is re-reviewed and Annie's next step runs. No second case.
//   3. otherwise a new case through createPendingAccDecision (source 'portal',
//      linked both ways by migration 333), then Annie's first contact
//      (lib/acc/first_contact), exactly as the email door does.
// Nothing here decides an application: decisions stay behind
// lib/acc/decision_authority (Annie only within a written delegation, else Ed or
// the Committee/Board). Every outcome is recorded on the portal row so a failure
// is visible on the ACC queue ("Received, not filed"), never silent.
// Event-driven: runs once per submission (and on a staff "File" click). No poll.
// ============================================================================
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const isInternalAddr = (e) => /@(?:bedrocktx\.com|bedrocktxai\.com)$/i.test(String(e || '')) || /no-?reply|donotreply|\.invalid$/i.test(String(e || ''));

// Portal uploads -> the engine's file shape ({fieldname:'pdf'|'images', ...}).
// Anything that is neither a PDF nor an image is not evidence the engine reads.
function engineFiles(files = []) {
  const out = [];
  for (const f of files || []) {
    if (!f || !f.buffer) continue;
    const isPdf = /pdf$/i.test(f.mimetype || '') || /\.pdf$/i.test(f.originalname || '');
    const isImage = /^image\//i.test(f.mimetype || '');
    if (!isPdf && !isImage) continue;
    out.push({ fieldname: isPdf ? 'pdf' : 'images', buffer: f.buffer, mimetype: f.mimetype || (isPdf ? 'application/pdf' : 'image/jpeg'), originalname: f.originalname || (isPdf ? 'application.pdf' : 'photo.jpg') });
  }
  return out;
}

// The portal form's own field names (description, color, contractor) mapped onto
// the engine's typed-details shape (lib/acc/pending_intake formatPortalAppForEngine).
function portalFormForEngine(applicationData = {}) {
  const d = applicationData || {};
  return {
    ...d,
    project_description: d.project_description || d.description || null,
    colors: d.colors || d.color || null,
    contractor: d.contractor || null,
  };
}

function typedDetailsFor(applicationData, { submitterName = null, propertyAddress = null, completenessIssues = [] } = {}) {
  const { formatPortalAppForEngine } = require('./pending_intake');
  let text = formatPortalAppForEngine(portalFormForEngine(applicationData), { submitterName, propertyAddress });
  const asks = (completenessIssues || []).map((i) => i && i.ask).filter(Boolean);
  if (asks.length) text += `\nThe portal's checklist did not find: ${asks.join('; ')}. Request only what the application and documents do not already provide.`;
  return text;
}

// Record what happened on the portal row (internal_notes is staff-only). The
// homeowner-facing status comes from the case, never from this note.
async function recordOutcome(supabase, appId, outcome) {
  if (!appId) return;
  const line = `[acc_intake ${new Date().toISOString()}] ${outcome.status}${outcome.reason ? `: ${outcome.reason}` : ''}${outcome.id ? ` case ${outcome.id}` : ''}`;
  try {
    const { data: row, error } = await supabase.from('community_applications').select('internal_notes').eq('id', appId).maybeSingle();
    if (error) throw error;
    const patch = { internal_notes: [row && row.internal_notes, line].filter(Boolean).join('\n').slice(-4000), updated_at: new Date().toISOString() };
    if (outcome.id && ['created', 'attached', 'exists'].includes(outcome.status)) patch.acc_decision_id = outcome.id;
    const { error: uErr } = await supabase.from('community_applications').update(patch).eq('id', appId);
    if (uErr) throw uErr;
  } catch (e) {
    console.error(`[portal_intake] outcome NOT recorded on portal application ${appId}: ${e.message}`);
  }
}

/**
 * app: the community_applications row just written (id, acc_decision_id?).
 * community: { id, name }. files: multer files (buffer, mimetype, originalname).
 * Returns { status: 'created'|'attached'|'exists'|<skip reason>|'error', id?, reason? }.
 */
async function intakePortalApplication(supabase, { app, community, files = [], applicationData = {}, submitterEmail = null, submitterName = null, propertyAddress = null, reference = null, completenessIssues = [] } = {}, deps = {}) {
  const P = deps.pendingIntake || require('./pending_intake');
  const M = deps.matcher || require('./match_open_application');
  const FC = deps.firstContact || require('./first_contact');
  const AI = deps.annieIssue || require('./annie_issue');
  if (!app || !app.id) return { status: 'error', reason: 'no portal application' };
  if (app.acc_decision_id) return { status: 'exists', id: app.acc_decision_id };
  // Former clients (Ed 2026-12-04): no case, no correspondence.
  const lc = await (deps.lifecycle || require('../community/lifecycle')).canDo('arc', (community && community.id) || app.community_id);
  // The portal row is left exactly as it is (historical records are not modified).
  if (!lc.allowed) { console.warn(`[portal_intake] portal application ${app.id} not filed: former client`); return { status: 'former_client' }; }
  if (!community || !community.id) { const o = { status: 'no_community', reason: 'community not resolved' }; await recordOutcome(supabase, app.id, o); return o; }

  const efiles = engineFiles(files);
  const email = submitterEmail && EMAIL_RE.test(String(submitterEmail).trim()) && !isInternalAddr(submitterEmail) ? String(submitterEmail).trim() : null;
  const srcRef = `portal:${app.id}`;
  const typedDetails = typedDetailsFor(applicationData, { submitterName, propertyAddress, completenessIssues });

  // 2. The same homeowner already has an open case at this lot: join it.
  let open = null;
  try {
    open = await M.findOpenAccApplication({ supabase, communityId: community.id, applicantEmail: email, applicantName: submitterName, propertyAddress });
  } catch (e) { console.warn(`[portal_intake] open-case match skipped for ${app.id}: ${e.message}`); }
  // Portal identity is verified (signed-in owner of this lot), so the match must
  // be this lot AND this homeowner, never a name or address alone.
  if (open && Array.isArray(open._match_reasons) && open._match_reasons.includes('address') && open._match_reasons.includes('email')) {
    await M.captureCorrespondent(supabase, { decisionId: open.id, emails: [email].filter(Boolean), name: submitterName, isInternalAddr });
    // Link first: the typed form on the portal row is read by the re-review
    // (lib/acc/correspondence portal submissions).
    await recordOutcome(supabase, app.id, { status: 'attached', id: open.id, reason: `joined the open case (${open._match_reasons.join('+')})` });
    let at = { status: 'skipped' };
    if (efiles.length) {
      try { at = await P.attachDocsToApplication({ applicationId: open.id, files: efiles, sourceRef: srcRef, deferIssue: true }); }
      catch (e) { at = { status: 'error', error: e.message }; }
    }
    if (at.status !== 'attached') {
      // Form-only follow-up, or nothing new attached: still re-review with the form.
      try { await P.reassessCase(open.id, 'homeowner_reply', { deferIssue: true }); }
      catch (e) { console.error(`[portal_intake] case ${open.id}: re-review after portal submission failed: ${e.message}`); }
    }
    try { await AI.issueIfReady(supabase, open.id, { source: 'portal_submission' }); }
    catch (e) { console.warn(`[portal_intake] case ${open.id}: next step after portal submission failed: ${e.message}`); }
    return { status: 'attached', id: open.id, match: open._match_reasons };
  }

  // 3. A new case through the one intake.
  let pend;
  try {
    pend = await P.createPendingAccDecision({
      community: community.name, communityId: community.id, files: efiles,
      submitterEmail: email, submitterName, source: 'portal', intakeSourceRef: srcRef,
      propertyAddress, reference, typedDetails, communityApplicationId: app.id,
      // When the homeowner pressed Submit (the review runs after). Migration 579's
      // basis CHECK has no portal value, so the basis stays null.
      receivedAt: app.submitted_at || null, receivedAtBasis: null,
      deferIssue: true,
    });
  } catch (e) { pend = { status: 'error', error: e.message }; }
  if (pend.status === 'exists') { const o = { status: 'exists', id: pend.id || null }; await recordOutcome(supabase, app.id, o); return o; }
  if (pend.status !== 'created') {
    const o = { status: pend.status === 'skipped' ? (pend.reason || 'skipped') : 'error', reason: pend.error || pend.reason || 'not filed' };
    console.error(`[portal_intake] portal application ${app.id} NOT filed: ${o.status} ${o.reason}`);
    await recordOutcome(supabase, app.id, o);
    return o;
  }
  await recordOutcome(supabase, app.id, { status: 'created', id: pend.id });
  try { await M.captureCorrespondent(supabase, { decisionId: pend.id, emails: [email].filter(Boolean), name: submitterName, isInternalAddr }); }
  catch (e) { console.warn(`[portal_intake] case ${pend.id}: correspondent link skipped: ${e.message}`); }

  // Annie's first contact (receipt, or receipt with her outcome), same as email.
  let firstContact = null;
  if (email) {
    try { firstContact = await FC.respondToApplication(supabase, pend.id, { source: 'intake' }); }
    catch (e) { firstContact = { outcome: 'error', detail: e.message }; console.error(`[portal_intake] case ${pend.id}: first contact failed: ${e.message}`); }
  } else {
    AI.issueIfReadySoon(supabase, pend.id, { source: 'intake' });
  }
  return { status: 'created', id: pend.id, first_contact: firstContact };
}

// Portal submissions from this date on go through intakePortalApplication.
// Older unlinked rows are history, reconciled separately (never auto-filed).
const PORTAL_DOOR_SINCE = '2026-12-04T00:00:00Z';
// A submission younger than this may still be in its review: not an exception yet.
const IN_FLIGHT_MS = 15 * 60 * 1000;

/** Pure: unlinked portal ARC rows that should be on the ACC queue's "Received, not filed". */
function portalIntakeExceptions(apps = [], { now = Date.now() } = {}) {
  const out = [];
  for (const a of apps || []) {
    if (!a || a.acc_decision_id || !/arc/i.test(a.service_type || '')) continue;
    if (['withdrawn', 'closed', 'draft'].includes(a.final_status)) continue;
    const at = Date.parse(a.submitted_at || a.created_at || '');
    if (!(at >= Date.parse(PORTAL_DOOR_SINCE))) continue;
    const notes = String(a.internal_notes || '').split('\n').filter((l) => l.startsWith('[acc_intake'));
    const last = notes[notes.length - 1] || null;
    if (!last && now - at < IN_FLIGHT_MS) continue;
    const reason = last ? `Portal application not filed: ${last.replace(/^\[acc_intake [^\]]*\]\s*/, '')}.` : 'Portal application with no intake result recorded.';
    out.push({ kind: 'portal', portal_application_id: a.id, subject: 'Portal application', from: a.submitter_name || a.submitter_email || '', received_at: a.submitted_at || a.created_at, community_id: a.community_id, property_address: a.property_address || null, reason, has_attachments: true, messages: 1 });
  }
  return out;
}

// Staff "File to ACC queue" on a portal exception: re-run the one intake from
// the stored row and its stored uploads (application_attachments).
async function refilePortalApplication(supabase, appId) {
  const { data: app, error } = await supabase.from('community_applications')
    .select('id, community_id, service_type, submitter_name, submitter_email, property_address, application_data, completeness_issues, submitted_at, reference_number, acc_decision_id, communities:community_id(id, name)')
    .eq('id', appId).maybeSingle();
  if (error) throw new Error(error.message);
  if (!app) return { status: 'not_found' };
  if (app.acc_decision_id) return { status: 'exists', id: app.acc_decision_id };
  const { data: atts, error: aErr } = await supabase.from('application_attachments')
    .select('file_path, original_filename, file_mime_type').eq('application_id', app.id).limit(40);
  if (aErr) throw new Error(aErr.message);
  const files = [];
  for (const a of atts || []) {
    const { data, error: dErr } = await supabase.storage.from('documents').download(a.file_path);
    if (dErr) { console.warn(`[portal_intake] refile ${app.id}: ${a.original_filename} not downloaded: ${dErr.message}`); continue; }
    files.push({ buffer: Buffer.from(await data.arrayBuffer()), mimetype: a.file_mime_type, originalname: a.original_filename });
  }
  return intakePortalApplication(supabase, {
    app, community: app.communities || { id: app.community_id }, files, applicationData: app.application_data || {},
    submitterEmail: app.submitter_email, submitterName: app.submitter_name, propertyAddress: app.property_address,
    reference: app.reference_number, completenessIssues: Array.isArray(app.completeness_issues) ? app.completeness_issues : [],
  });
}

module.exports = { intakePortalApplication, refilePortalApplication, portalIntakeExceptions, PORTAL_DOOR_SINCE, engineFiles, typedDetailsFor, portalFormForEngine, isInternalAddr };
