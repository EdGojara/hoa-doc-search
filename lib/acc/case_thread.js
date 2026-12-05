// ============================================================================
// lib/acc/case_thread.js  (Ed 2026-12-04)
// ----------------------------------------------------------------------------
// Annie's correspondence on an application also appears in the homeowner's
// portal, on that application's thread, through the shared messaging layer
// (lib/comms/threads: ensureThread / postToThread / registerThreadHook). One
// record, two rails:
//   * Annie's email stays the one notification per event (it threads with the
//     applicant's own mail). The thread copy is posted with notify:false and the
//     sent email's internet message id, so the portal sends nothing extra and
//     the conversation reader can de-duplicate the two.
//   * A homeowner's reply in the portal thread reaches the case through the
//     'acc_decision' thread hook: documents join the application and Annie
//     re-reviews it, the same as an emailed reply (lib/acc/pending_intake).
//   * Escalation is not decided here. The shared reply core runs the email
//     path's own checks (an explicit request for a person; legal, violation,
//     waiver) and hands a hit to the existing assignment and Amanda oversight.
//     Matters beyond Annie's authority already stop at decision_authority.
// Event-driven only: each post rides a send that just happened. A posting
// failure is logged and never undoes or blocks the email.
// No case or reference numbers in anything the homeowner sees.
// ============================================================================
'use strict';

function threadsModule(deps) {
  if (deps && deps.threads) return deps.threads;
  try { return require('../comms/threads'); }
  catch (e) { if (e && e.code === 'MODULE_NOT_FOUND') return null; throw e; }
}

// The homeowner-facing thread subject: the project, never a reference number.
function threadSubject(dec) {
  const p = String((dec && (dec.project_summary || dec.project_type)) || '').replace(/\s+/g, ' ').trim();
  const base = p ? `Architectural application: ${p}` : 'Architectural application';
  return base.length > 120 ? base.slice(0, 117) + '...' : base;
}

// Strip reference numbers from text shown in the portal (the email keeps its own form
// until the separate subject/body change lands).
function withoutReferences(text, dec) {
  let t = String(text || '');
  const ref = dec && dec.reference_number;
  if (ref) t = t.split(` (${ref})`).join('').split(ref).join('');
  return t.replace(/\b[A-Z]{2,4}-ARC-\d{4}-\d{3,5}\b/g, '').replace(/[ \t]{2,}/g, ' ').replace(/\(\s*\)/g, '');
}

/**
 * Post one piece of Annie's case correspondence to the case thread.
 * @param {object} supabase
 * @param {object} a { decisionId, dec?, kind, text, attachments?, emailMessageId?, emailRowId?, contactId? }
 *   emailRowId: Annie's email_messages row for this send (preferred); emailMessageId: its internet id
 *   kind: 'receipt' | 'reply' | 'information_request' | 'decision' | 'reconsideration'
 *   attachments: [{ storage_path, filename, mime, size_bytes? }] already in storage
 * @returns {Promise<{posted:boolean, reason?:string, thread_id?:string, message_id?:string}>}
 */
async function postCaseCorrespondence(supabase, a = {}, deps = {}) {
  const T = threadsModule(deps);
  if (!T || typeof T.postToThread !== 'function') return { posted: false, reason: 'messaging_layer_unavailable' };
  if (!a.decisionId || !String(a.text || '').trim()) return { posted: false, reason: 'nothing_to_post' };
  try {
    let dec = a.dec || null;
    if (!dec || !dec.community_id) {
      const { data, error } = await supabase.from('acc_decisions')
        .select('id, community_id, property_id, reference_number, project_summary, project_type, intake_source_ref')
        .eq('id', a.decisionId).maybeSingle();
      if (error) throw new Error(`case lookup failed: ${error.message}`);
      if (!data) return { posted: false, reason: 'case_not_found' };
      dec = { ...data, ...(dec || {}) };
    }
    // Former clients (Ed 2026-12-04): nothing new on a community Bedrock no longer manages.
    const lc = await (deps.lifecycle || require('../community/lifecycle')).canDo('arc', dec.community_id);
    if (!lc.allowed) return { posted: false, reason: 'former_client' };
    const th = await T.ensureThread(supabase, {
      related_type: 'acc_decision', related_id: dec.id || a.decisionId, community_id: dec.community_id,
      property_id: dec.property_id || null, contact_id: a.contactId || null,
      subject: threadSubject(dec), assigned_persona: 'annie', topic_tag: 'arc',
    });
    if (!th || !th.id) return { posted: false, reason: (th && th.reason) || 'no_thread' };
    // Link Annie's own sent-mail row (the hub keeps one row per email); found by its message id
    // when the caller did not have it.
    let emailRowId = a.emailRowId || null;
    if (!emailRowId && a.emailMessageId && supabase) {
      const { data: er, error: eErr } = await supabase.from('email_messages').select('id').eq('internet_message_id', a.emailMessageId).eq('direction', 'outbound').limit(1).maybeSingle();
      if (eErr) console.warn(`[acc thread] sent email row lookup failed for case ${a.decisionId}: ${eErr.message}`);
      emailRowId = (er && er.id) || null;
    }
    const r = await T.postToThread(supabase, {
      thread_id: th.id, author: { persona: 'annie' },
      body: withoutReferences(a.text, dec).trim(),
      attachments: (a.attachments || []).filter((f) => f && f.storage_path),
      provenance: { source: 'acc_case', kind: a.kind || 'reply', acc_decision_id: dec.id || a.decisionId },
      notify: false, email_message_id: emailRowId,
    });
    if (!r || r.refused || !r.message_id) return { posted: false, reason: (r && r.refused) || 'not_posted', thread_id: th.id };
    return { posted: true, thread_id: th.id, message_id: r.message_id };
  } catch (e) {
    console.warn(`[acc thread] ${a.kind || 'correspondence'} for case ${a.decisionId} not posted to the portal thread: ${e.message}`);
    return { posted: false, reason: 'error', error: e.message };
  }
}

/** Fire-and-forget form for send paths: never awaited by the response, never throws. */
function postCaseCorrespondenceSoon(supabase, a, deps) {
  Promise.resolve().then(() => postCaseCorrespondence(supabase, a, deps)).catch((e) => console.warn('[acc thread] post failed:', e.message));
}

let _client = null;
function defaultClient() {
  if (!_client) _client = require('@supabase/supabase-js').createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  return _client;
}

// ---- homeowner replies in the portal thread -> the case ----------------------
const MIME_PDF = /^application\/pdf$/i;
const MIME_IMG = /^image\//i;

async function onHomeownerReply({ thread, message, files }, deps = {}) {
  const supabase = deps.supabase || defaultClient();
  const PI = deps.pendingIntake || require('./pending_intake');
  const decisionId = thread && thread.related_id;
  if (!decisionId) return { status: 'no_case' };
  const { data: dec, error } = await supabase.from('acc_decisions').select('id, status, created_at, community_id').eq('id', decisionId).maybeSingle();
  if (error) throw new Error(`case lookup failed: ${error.message}`);
  if (!dec) return { status: 'case_not_found' };
  // Former clients (Ed 2026-12-04): the message stays on the thread; no case work follows.
  if (dec.community_id && !(await (deps.lifecycle || require('../community/lifecycle')).canDo('arc', dec.community_id)).allowed) return { status: 'former_client' };
  if (require('./backlog_hold').isBacklogHeld(dec)) return { status: 'held' };
  const wanted = (files || []).filter((f) => f && f.storage_path && (MIME_PDF.test(f.mime || '') || MIME_IMG.test(f.mime || '')));
  if (wanted.length) {
    const engineFiles = [];
    for (const f of wanted) {
      const { data: blob, error: dErr } = await supabase.storage.from(deps.bucket || 'documents').download(f.storage_path);
      if (dErr || !blob) { console.warn(`[acc thread] reply file not loaded for case ${decisionId}: ${f.filename} (${dErr ? dErr.message : 'empty'})`); continue; }
      engineFiles.push({ fieldname: MIME_PDF.test(f.mime) ? 'pdf' : 'images', buffer: Buffer.from(await blob.arrayBuffer()), mimetype: f.mime, originalname: f.filename || 'upload' });
    }
    if (engineFiles.length) {
      return PI.attachDocsToApplication({ applicationId: decisionId, files: engineFiles, sourceRef: message && message.id ? `portal_thread:${message.id}` : 'portal_thread' });
    }
  }
  if (['pending_review', 'awaiting_info'].includes(dec.status)) return PI.reassessCase(decisionId, 'homeowner_reply');
  return { status: 'noted' };
}

let _registered = false;
function registerAccThreadHook(deps = {}) {
  if (_registered) return true;
  const T = threadsModule(deps);
  if (!T || typeof T.registerThreadHook !== 'function') return false;
  T.registerThreadHook('acc_decision', (ctx) => onHomeownerReply(ctx, deps));
  _registered = true;
  return true;
}

module.exports = { postCaseCorrespondence, postCaseCorrespondenceSoon, registerAccThreadHook, onHomeownerReply, threadSubject, withoutReferences };
