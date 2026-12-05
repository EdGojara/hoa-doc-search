// ============================================================================
// tests/test_acc_case_thread.js  (Ed 2026-12-04)
// Annie's correspondence on an application also appears on that application's
// portal thread through the shared messaging layer (lib/acc/case_thread):
//   * one thread per case (ensureThread keyed on the case), Annie as author,
//     notify:false + the sent email's id (one email per event, Annie's own);
//   * no reference or case numbers in the subject or body the homeowner sees;
//   * no messaging layer yet / no contact: nothing posted, nothing thrown;
//   * a homeowner reply with documents joins the case; text alone re-reviews;
//     a held or closed case is not reopened;
//   * the re-review reads portal replies alongside email, de-duplicated;
//   * every Annie send point posts (receipt, reply, request/decision, reconsideration).
// Synthetic data only. Run: node tests/test_acc_case_thread.js
// ============================================================================
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost:54321';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'test-key';
const fs = require('fs');
const path = require('path');
const CT = require('../lib/acc/case_thread');
const C = require('../lib/acc/correspondence');

let failures = 0;
const check = (name, cond, detail) => { if (cond) console.log(`  ok  ${name}`); else { failures++; console.log(`  FAIL  ${name}${detail ? '\n        ' + detail : ''}`); } };

function fakeThreads({ ensure = { id: 'th-1', created: true } } = {}) {
  const calls = { ensure: [], post: [], hooks: {} };
  return { calls, mod: {
    ensureThread: async (sb, a) => { calls.ensure.push(a); calls.sb = sb; return ensure; },
    postToThread: async (sb, a) => { calls.post.push(a); return { message_id: 'm-1', notification: null }; },
    registerThreadHook: (type, fn) => { calls.hooks[type] = fn; },
  } };
}
const OPEN = { canDo: async () => ({ allowed: true }) };
const ENDED = { canDo: async () => ({ allowed: false, reason: 'Bedrock stopped managing Sample Creek.' }) };
const DEC = { id: 'case-1', community_id: 'comm-1', property_id: 'prop-1', reference_number: 'SAM-ARC-2026-0042', project_summary: 'Cedar fence, rear yard' };

(async () => {
  console.log('posting Annie\'s correspondence');
  {
    const { calls, mod } = fakeThreads();
    const r = await CT.postCaseCorrespondence(null, { decisionId: 'case-1', dec: DEC, kind: 'decision', text: 'Your application (SAM-ARC-2026-0042) is approved. Reference SAM-ARC-2026-0042.', emailMessageId: '<abc@x>', emailRowId: 'row-77',
      attachments: [{ storage_path: 'acc_decisions/case-1/letter.pdf', filename: 'Decision letter.pdf', mime: 'application/pdf' }, { filename: 'no path' }] }, { threads: mod, lifecycle: OPEN });
    const e = calls.ensure[0] || {}; const p = calls.post[0] || {};
    check('posted', r.posted && r.thread_id === 'th-1');
    check('one thread per case, Annie, ARC', e.related_type === 'acc_decision' && e.related_id === 'case-1' && e.assigned_persona === 'annie' && e.topic_tag === 'arc' && e.property_id === 'prop-1');
    check('subject is the project, never the reference', e.subject === 'Architectural application: Cedar fence, rear yard' && !/ARC-\d/.test(e.subject));
    check('body carries no reference number', !/SAM-ARC|ARC-2026/.test(p.body) && /is approved/.test(p.body), p.body);
    check("one email per event: notify false, linked to Annie's own sent-mail row", p.notify === false && p.email_message_id === 'row-77' && p.author.persona === 'annie');
    check('letter attached by storage path; pathless items dropped', p.attachments.length === 1 && p.attachments[0].storage_path === 'acc_decisions/case-1/letter.pdf');
    check('provenance names the case and the kind', p.provenance.acc_decision_id === 'case-1' && p.provenance.kind === 'decision');
  }
  {
    const { calls, mod } = fakeThreads({ ensure: { id: null, reason: 'no_contact' } });
    const r = await CT.postCaseCorrespondence(null, { decisionId: 'case-1', dec: DEC, kind: 'receipt', text: 'Received.' }, { threads: mod, lifecycle: OPEN });
    check('no contact on the lot: skipped, nothing posted', !r.posted && r.reason === 'no_contact' && calls.post.length === 0);
  }
  {
    const r = await CT.postCaseCorrespondence(null, { decisionId: 'case-1', dec: DEC, kind: 'receipt', text: 'Received.' }, { threads: {}, lifecycle: OPEN });
    check('no messaging layer yet: skipped, never thrown', !r.posted && r.reason === 'messaging_layer_unavailable');
    const mod = { ensureThread: async () => { throw new Error('boom'); }, postToThread: async () => ({}) };
    const r2 = await CT.postCaseCorrespondence(null, { decisionId: 'case-1', dec: DEC, kind: 'receipt', text: 'Received.' }, { threads: mod, lifecycle: OPEN });
    check('a posting failure is reported, never thrown into the send', !r2.posted && r2.reason === 'error');
  }
  {
    const { calls, mod } = fakeThreads();
    const r = await CT.postCaseCorrespondence(null, { decisionId: 'case-1', dec: DEC, kind: 'receipt', text: 'Received.' }, { threads: mod, lifecycle: ENDED });
    check('former client: nothing posted, no thread opened', !r.posted && r.reason === 'former_client' && calls.ensure.length === 0 && calls.post.length === 0);
  }
  {
    const mod = { ensureThread: async () => ({ id: 'th-1' }), postToThread: async () => ({ message_id: null, refused: 'former_client' }) };
    const r = await CT.postCaseCorrespondence(null, { decisionId: 'case-1', dec: DEC, kind: 'receipt', text: 'Received.' }, { threads: mod, lifecycle: OPEN });
    check('a refusal from the shared layer is a no-op, not a post', !r.posted && r.reason === 'former_client');
  }
  check('subject without a project', CT.threadSubject({}) === 'Architectural application');

  console.log('homeowner replies in the thread');
  const sbFor = (dec, blobs = {}) => ({
    from() { const q = { select() { return q; }, eq() { return q; }, maybeSingle: async () => ({ data: dec, error: null }) }; return q; },
    storage: { from() { return { download: async (p) => (blobs[p] ? { data: { arrayBuffer: async () => Buffer.from(blobs[p]) }, error: null } : { data: null, error: { message: 'missing' } }) }; } },
  });
  {
    const calls = { attach: [], reassess: [] };
    const PI = { attachDocsToApplication: async (a) => { calls.attach.push(a); return { status: 'attached' }; }, reassessCase: async (id, t) => { calls.reassess.push([id, t]); return { status: 'reviewed' }; } };
    const files = [{ storage_path: 'p/survey.pdf', filename: 'survey.pdf', mime: 'application/pdf' }, { storage_path: 'p/front.jpg', filename: 'front.jpg', mime: 'image/jpeg' }, { storage_path: 'p/a.txt', filename: 'a.txt', mime: 'text/plain' }];
    const r = await CT.onHomeownerReply({ thread: { related_id: 'case-1' }, message: { id: 'msg-9', body: 'Here is the survey.' }, files }, { supabase: sbFor({ id: 'case-1', status: 'awaiting_info', created_at: '2026-12-05T15:00:00Z' }, { 'p/survey.pdf': '%PDF', 'p/front.jpg': 'img' }), pendingIntake: PI, lifecycle: OPEN });
    const a = calls.attach[0] || {};
    check('documents join the case (PDF + image; other files left on the thread)', r.status === 'attached' && a.applicationId === 'case-1' && a.files.length === 2 && a.files[0].fieldname === 'pdf' && a.files[1].fieldname === 'images');
    check('the source names the thread message', a.sourceRef === 'portal_thread:msg-9');
    const r2 = await CT.onHomeownerReply({ thread: { related_id: 'case-1' }, message: { id: 'msg-10', body: 'The color is Sample Gray.' }, files: [] }, { supabase: sbFor({ id: 'case-1', status: 'awaiting_info', created_at: '2026-12-05T15:00:00Z' }), pendingIntake: PI, lifecycle: OPEN });
    check('a text reply re-reviews the open case', calls.reassess[0] && calls.reassess[0][1] === 'homeowner_reply' && r2.status === 'reviewed');
    calls.reassess.length = 0;
    const r3 = await CT.onHomeownerReply({ thread: { related_id: 'case-1' }, message: { id: 'm' }, files: [] }, { supabase: sbFor({ id: 'case-1', status: 'decided', created_at: '2026-12-05T15:00:00Z' }), pendingIntake: PI, lifecycle: OPEN });
    check('a decided case is not reopened by a message', r3.status === 'noted' && calls.reassess.length === 0);
  }
  {
    const PI = { attachDocsToApplication: async () => ({ status: 'attached' }), reassessCase: async () => ({ status: 'reviewed' }) };
    const r = await CT.onHomeownerReply({ thread: { related_id: 'case-1' }, message: { id: 'm' }, files: [] }, { supabase: sbFor({ id: 'case-1', status: 'awaiting_info', created_at: '2026-05-01T00:00:00Z' }), pendingIntake: PI, lifecycle: OPEN });
    check('a backlog-held case is left for staff', r.status === 'held');
  }
  {
    let touched = 0;
    const PI = { attachDocsToApplication: async () => { touched++; }, reassessCase: async () => { touched++; } };
    const r = await CT.onHomeownerReply({ thread: { related_id: 'case-1' }, message: { id: 'm' }, files: [] }, { supabase: sbFor({ id: 'case-1', status: 'awaiting_info', created_at: '2026-12-05T15:00:00Z', community_id: 'comm-x' }), pendingIntake: PI, lifecycle: ENDED });
    check('former client: a thread reply does no case work', r.status === 'former_client' && touched === 0);
  }
  {
    const { calls, mod } = fakeThreads();
    check('hook registers for acc_decision', CT.registerAccThreadHook({ threads: mod, lifecycle: OPEN }) && typeof calls.hooks.acc_decision === 'function');
  }

  console.log('the re-review reads the portal thread');
  {
    const dec = { id: 'case-1', created_at: '2026-12-05T15:00:00Z', submitter_email: 'pat.sample@example.com', decision_type: 'request_more_info', letter_body: 'Please send the paint color.' };
    const portal = C.portalRowsAsEmail(dec, [
      { id: 'pm1', body_text: 'The color is Sample Gray SW-0000.', created_at: '2026-12-06T10:00:00Z', email_message_id: null },
      { id: 'pm2', body_text: 'Copy of my email reply.', created_at: '2026-12-06T11:00:00Z', email_message_id: 'e1' },
    ]);
    const email = [{ id: 'e1', internet_message_id: '<dup@x>', direction: 'inbound', sender_email: 'pat.sample@example.com', received_at: '2026-12-06T11:00:00Z', body_full: 'Copy of my email reply.' }];
    const emailIds = new Set(email.map((m) => m.id));
    const conv = C.buildConversation(dec, [...email, ...portal.filter((p) => !p.email_row_id || !emailIds.has(p.email_row_id))]);
    check('a portal reply counts as the homeowner\'s reply to Annie', conv.replies.some((r) => /Sample Gray/.test(r.text) && r.quotes_annie) && conv.answered_request);
    check('a thread copy of an email is not counted twice', conv.replies.filter((r) => /Copy of my email/.test(r.text)).length === 1);
  }

  console.log('every Annie send point posts to the thread');
  {
    const src = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    check('receipt', /case_thread'\)\.postCaseCorrespondenceSoon\(supabase, \{ decisionId, kind: 'receipt'/.test(src('lib/acc/acknowledge.js')));
    const sv = src('server.js');
    check('reply box (in-thread and new message)', /kind: 'reply'/.test(sv) && /_accPostReply\(threaded\.internet_message_id\)/.test(sv) && /_accPostReply\(_accSent/.test(sv));
    check('information request and decision letter', /kind: isFinal \? 'decision' : 'information_request'/.test(sv));
    check("each post links Annie's own sent-mail row (no second hub row)", /postThread\(lRow && lRow\.id\)/.test(src('lib/acc/acknowledge.js')) && /_accPostCase\(r && r\.data && r\.data\.id\)/.test(sv) && /_accPostReply\(_accSent && _accSent\.internetMessageId, _accRowId\)/.test(sv) && /postRevised\(sentRow && sentRow\.id\)/.test(src('api/acc_reconsideration.js')));
    check('correspondence de-duplicates a thread copy of an email by its row id', /emailIds\.has\(p\.email_row_id\)/.test(src('lib/acc/correspondence.js')));
    check('reply hook registered at startup', /registerAccThreadHook\(\)/.test(sv));
    check('every Annie case email passes the former-client check at the transport', /canDo\('arc', pr\.community_id\)/.test(src('lib/email/graph_send.js')));
    check('reconsideration', /kind: 'reconsideration'/.test(src('api/acc_reconsideration.js')));
    check('no escalation logic of its own (the shared reply core owns it)', !/wants_human|escalat\w*\(/.test(src('lib/acc/case_thread.js').replace(/\/\/.*$/gm, '')));
  }

  if (failures) { console.log(`\n${failures} failed`); process.exit(1); }
  console.log('\nACC case thread: all passed');
})().catch((e) => { console.error(e); process.exit(1); });
