// ============================================================================
// lib/team/report_delivery.js  (Ed Gojara 2026-12-02: a teammate delivers a finished report package)
// ----------------------------------------------------------------------------
// Ed: "Once the corrected financial statements, proposed budget and financial summary are ready,
// have Kat review the final documents and email them to me directly from her own mailbox. Attach
// all four files, including the Excel budget. Her email should briefly summarize the financial
// results, significant budget assumptions and any material outstanding accounting issues. Kat owns
// the delivery. Amanda oversees completion ... Verify that Kat's email was actually sent with all
// four attachments. Do not send anything to the board until I authorize it."
//
// deliver_report_package, the production capability:
//   request    requestDelivery(): ONE objective owned by the teammate (Kat), accountable Amanda, with
//              the documents already in trustEd storage (documents bucket, SHA-256 each), the
//              recipient, and who asked (for a request relayed from the owner: "Claude Code on owner
//              instruction" and the owner's words). Recipient: the owner or an active Bedrock staff
//              member, ONE address, never anyone outside Bedrock, never a board member. No cc.
//   pickup     runPending(): the teammate's pipeline, from Amanda's business-day oversight sweep
//              (scheduler builder_arc_deadlines) and once after a server start. Claimed once
//              (compare-and-set on the request state): a delivery is never sent twice.
//   review     the teammate READS the stored files (PDFs as documents, the workbook as text), checks
//              each file's SHA-256 against the request, and drafts the cover note from the documents'
//              own figures: results, significant budget assumptions, material open accounting issues.
//   checks     deterministic: recipient rule, every file present and unchanged, the restricted-topic
//              screen, no tool or vendor names; then the same send check as internal mail
//              (team.amanda_internal_send_check): supported by the documents, no commitments,
//              courteous, responsive to the request. Any doubt -> held for Amanda, nothing sent.
//   send       a new message from the teammate's own mailbox (graph_send.sendAs: mailbox guard,
//              signature), every file attached; a receipt row written BEFORE the send; never resent.
//   verify     the message is found in the teammate's Sent Items and every requested file is on it
//              by name and size; only then is the request verified and closed.
//   audit      audit_events: the teammate under her routine_correspondence authority (migration 631),
//              provenance teammate_independent for the send; the request records its own trigger
//              provenance (claude_code_assisted when Claude Code relayed the owner's instruction).
// ============================================================================
const crypto = require('crypto');
const { route: aiRoute } = require('../ai/router');

const KIND = 'report_delivery';
const OPEN = ['open', 'waiting_resident', 'waiting_third_party', 'waiting_human'];
const MAX_FILES = 4;
const MAX_TOTAL_BYTES = 3 * 1024 * 1024;   // one sendMail request; larger packages are refused, never split
const INTERNAL = /@bedrocktx\.com$/i;
const ATTRIBUTION = (name, title) => `Prepared by ${name} | ${title} / Bedrock Association Management | trustEd`;
const TOOL_NAMES = /\b(claude|anthropic|openai|chatgpt|gpt-?\d|llm|language model)\b/i;
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const norm = (a) => String(a || '').trim().toLowerCase();
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function teammate(persona) {
  const r = require('./roster').get(persona) || {};
  return { name: r.name || persona, first: String(r.name || persona).split(' ')[0], title: r.signature_title || 'AI teammate' };
}

/** Recipient rule (deterministic). -> { ok, why } */
async function recipientAllowed(supabase, to) {
  const a = norm(to);
  if (!a || /[,;\s]/.test(a)) return { ok: false, why: 'exactly one recipient address' };
  if (a === require('../auth/owner_email').OWNER_EMAIL) return { ok: true, why: 'owner' };
  if (!INTERNAL.test(a)) return { ok: false, why: 'recipient is outside Bedrock: a report package goes only to the owner or Bedrock staff' };
  const { data, error } = await supabase.from('user_profiles').select('email, role, is_active').ilike('email', a).limit(1);
  if (error) return { ok: false, why: `staff lookup failed: ${error.message}` };
  const u = (data || [])[0];
  if (!u || u.is_active === false || !['staff', 'admin', 'owner'].includes(norm(u.role))) return { ok: false, why: 'recipient is not an active Bedrock staff member' };
  return { ok: true, why: 'active staff' };
}

/**
 * Record ONE delivery request for a teammate. Never sends. -> { objective_id, created } | { error }
 * documents: [{ storage_path, name, mime, size, sha256 }] already in the documents bucket.
 */
async function requestDelivery(supabase, { persona = 'kat', to, title, documents, context = {}, requestedBy, ownerWords = null, triggerProvenance = 'claude_code_assisted' }) {
  const P = require('../provenance');
  if (!P.isProvenance(triggerProvenance)) return { error: `unknown provenance: ${triggerProvenance}` };
  if (!String(title || '').trim()) return { error: 'title required' };
  if (!String(requestedBy || '').trim()) return { error: 'requestedBy required' };
  const docs = (documents || []).filter((d) => d && d.storage_path && d.name && /^[0-9a-f]{64}$/.test(String(d.sha256 || '')));
  if (!docs.length || docs.length !== (documents || []).length || docs.length > MAX_FILES) return { error: `1 to ${MAX_FILES} stored documents, each with storage_path, name and sha256` };
  const rc = await recipientAllowed(supabase, to);
  if (!rc.ok) return { error: rc.why };
  const subjectKey = `${KIND}:${crypto.createHash('sha256').update(JSON.stringify([persona, norm(to), title, docs.map((d) => d.sha256)])).digest('hex').slice(0, 24)}`;
  const t = teammate(persona);
  const refs = { kind: KIND, delivery: { state: 'requested', persona, to: norm(to), title: short(title, 200), documents: docs, context,
    requested_by: requestedBy, owner_words: ownerWords, trigger_provenance: triggerProvenance, requested_at: new Date().toISOString(), history: [] } };
  const r = await require('../amanda/request').attachOrOpen(supabase, { subjectKey, community: context.community_id ? { id: context.community_id } : null, domain: 'accounting',
    title: `${t.first}: deliver ${short(title, 120)} to ${norm(to)}`, nextAction: `${t.first} reviews the ${docs.length} documents and emails them to ${norm(to)} from her own mailbox with a short summary; Amanda confirms it was sent with every file.`,
    ownerPersona: persona, accountablePersona: 'amanda', wakeReason: 'human_request', refs });
  if (!r.obj) return { error: r.reason || 'not opened' };
  if (r.obj.created) {
    await supabase.from('objective_events').insert({ objective_id: r.obj.id, actor: 'amanda', kind: 'note',
      summary: short(`Requested by ${requestedBy}${ownerWords ? `. The owner's words: "${ownerWords}"` : ''}. Documents: ${docs.map((d) => `${d.name} (${d.size} bytes)`).join(', ')}.`, 2000) });
  }
  return { objective_id: r.obj.id, created: !!r.obj.created };
}

async function setDelivery(supabase, o, patch, { fromState = null, status = null, closedReason = null } = {}) {
  const prev = (o.subject_refs || {}).delivery || {};
  const next = { ...prev, ...patch, history: [...(prev.history || []), { at: new Date().toISOString(), state: patch.state || prev.state, note: patch.note || null }].slice(-20) };
  let q = supabase.from('objectives').update({ subject_refs: { ...(o.subject_refs || {}), delivery: next }, last_activity_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    ...(status ? { status } : {}), ...(closedReason ? { closed_at: new Date().toISOString(), closed_reason: short(closedReason, 500) } : {}) }).eq('id', o.id);
  if (fromState) q = q.eq('subject_refs->delivery->>state', fromState);
  const { data, error } = await q.select('id, subject_refs');
  if (error) throw new Error(`delivery state: ${error.message}`);
  if (!data || !data.length) return null;   // lost the compare-and-set
  o.subject_refs = data[0].subject_refs;
  return o;
}
async function event(supabase, id, actor, kind, summary) {
  const { error } = await supabase.from('objective_events').insert({ objective_id: id, actor, kind, summary: short(summary, 2000) });
  if (error) console.warn('[report_delivery] event failed', error.message);
}

/** Read the stored files and check them against the request. -> { files: [{ name, mime, buf }], problems } */
async function loadFiles(supabase, docs, deps = {}) {
  const files = []; const problems = [];
  for (const d of docs) {
    try {
      const { data: blob, error } = await (deps.storage || supabase.storage).from('documents').download(d.storage_path);
      if (error || !blob) { problems.push(`${d.name}: not in storage`); continue; }
      const buf = Buffer.from(await blob.arrayBuffer());
      if (sha256(buf) !== d.sha256) { problems.push(`${d.name}: changed since it was requested (SHA-256 differs)`); continue; }
      files.push({ name: d.name, mime: d.mime || 'application/octet-stream', buf });
    } catch (e) { problems.push(`${d.name}: ${e.message}`); }
  }
  const total = files.reduce((t, f) => t + f.buf.length, 0);
  if (total > MAX_TOTAL_BYTES) problems.push(`the package is ${total} bytes; over the ${MAX_TOTAL_BYTES}-byte single-message limit`);
  return { files, problems };
}

/** The workbook as text (every sheet, bounded) for the drafter and the send check. */
function workbookText(buf, max = 30000) {
  try {
    const X = require('xlsx');
    const wb = X.read(buf, { type: 'buffer' });
    return wb.SheetNames.map((n) => `SHEET ${n}\n${X.utils.sheet_to_csv(wb.Sheets[n], { blankrows: false })}`).join('\n\n').slice(0, max);
  } catch (e) { return `(workbook not readable: ${e.message})`; }
}

function draftPrompt({ t, d, ownerWords }) {
  return `You are ${t.name}, ${t.title} at Bedrock Association Management. You reviewed the final documents attached here and are emailing them to ${d.to === require('../auth/owner_email').OWNER_EMAIL ? 'Ed Gojara, the owner' : d.to}.
${ownerWords ? `What was asked: "${ownerWords}"\n` : ''}Package: ${d.title}${d.context && d.context.community_name ? ` (${d.context.community_name})` : ''}.
Files attached: ${d.documents.map((x) => x.name).join(', ')}.

Write the email body. Rules:
- Start with "Hi Ed," (or the recipient's first name), then one sentence saying what is attached.
- Briefly summarize, using ONLY figures that appear in the documents: the financial results (income, expenses, net, cash and reserves as stated); the significant budget assumptions (assessment rate and count, major expense changes, reserve contribution); and any material outstanding accounting issues the documents themselves state. If the documents state none, say so.
- Plain text, short paragraphs or a few short lines; at most about 220 words. No em-dashes. No signature or sign-off name (it is added). Never mention software, tools, AI or who generated the files.
- Commit to nothing: no approvals, postings, payments or sending to anyone else. Do not say it went to the board.
Return ONLY JSON: {"subject": "...", "body": "...", "figures_used": ["each figure you cited, with the document it came from"]}`;
}

async function draftCover({ t, d, files, ownerWords }, deps = {}) {
  const c = deps.client || (process.env.ANTHROPIC_API_KEY ? new (require('../ai/anthropic'))({ apiKey: process.env.ANTHROPIC_API_KEY }) : null);
  if (!c) return { error: 'drafter unavailable' };
  const content = [];
  for (const f of files) {
    if (/pdf$/i.test(f.mime) || /\.pdf$/i.test(f.name)) content.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: f.buf.toString('base64') }, title: f.name });
    else if (/\.xlsx?$/i.test(f.name)) content.push({ type: 'text', text: `WORKBOOK ${f.name}:\n${workbookText(f.buf)}` });
  }
  content.push({ type: 'text', text: draftPrompt({ t, d, ownerWords }) });
  try {
    const r = await c.messages.create({ model: aiRoute('team.kat_report_delivery'), max_tokens: 1500, messages: [{ role: 'user', content }] });
    const raw = String((r && r.content && r.content[0] && r.content[0].text) || '');
    const j = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));
    if (!j || !String(j.body || '').trim()) return { error: 'empty draft' };
    return { subject: short(j.subject || d.title, 200), body: require('../tone').stripEmDashes(String(j.body).trim()), figures: Array.isArray(j.figures_used) ? j.figures_used.map(String).slice(0, 40) : [] };
  } catch (e) { return { error: `drafter failed: ${String(e.message).slice(0, 160)}` }; }
}

/** Sent Items proof: the message and its file attachments (inline signature images excluded). */
async function sentProof(mailbox, { internetMessageId, subject, to, since }, deps = {}) {
  const gs = deps.graphSend || require('../email/graph_send');
  const { mailboxUrl } = require('../email/mailbox_guard');
  const token = await gs.getToken();
  const H = { Authorization: `Bearer ${token}` };
  const base = mailboxUrl(mailbox, 'lib/team/report_delivery.js');
  const f = internetMessageId ? `internetMessageId eq '${String(internetMessageId).replace(/'/g, "''")}'` : `sentDateTime ge ${since}`;
  const r = await (deps.fetch || fetch)(`${base}/mailFolders/sentitems/messages?$top=10&$select=id,subject,sentDateTime,toRecipients,ccRecipients,internetMessageId,hasAttachments&$filter=${encodeURIComponent(f)}`, { headers: H });
  if (!r.ok) return { found: false, error: `sent items ${r.status}` };
  const m = ((await r.json()).value || []).find((x) => (!subject || x.subject === subject) && (x.toRecipients || []).some((y) => norm(y.emailAddress && y.emailAddress.address) === norm(to)));
  if (!m) return { found: false };
  const a = await (deps.fetch || fetch)(`${base}/messages/${encodeURIComponent(m.id)}/attachments?$select=name,size,isInline,contentType`, { headers: H });
  const atts = a.ok ? ((await a.json()).value || []).filter((x) => !x.isInline) : null;
  return { found: true, id: m.id, internetMessageId: m.internetMessageId, sentDateTime: m.sentDateTime, subject: m.subject, to: (m.toRecipients || []).map((y) => norm(y.emailAddress.address)), cc: (m.ccRecipients || []).map((y) => norm(y.emailAddress.address)), attachments: atts };
}

/** One delivery, from a claimed request. Never throws; -> { state, ... } */
async function deliver(supabase, o, deps = {}) {
  const d = (o.subject_refs || {}).delivery || {};
  const persona = d.persona || o.owner_persona || 'kat';
  const t = teammate(persona);
  const gs = deps.graphSend || require('../email/graph_send');
  const mailbox = persona === 'amanda' ? gs.AMANDA_MAILBOX : gs.personaMailbox(persona);
  const hold = async (reasons) => {
    await setDelivery(supabase, o, { state: 'held', note: reasons.join('; '), held_reasons: reasons });
    await event(supabase, o.id, persona, 'escalated', `Not sent: ${reasons.join('; ')}. Amanda reviews; nothing went out.`);
    await supabase.from('objectives').update({ status: 'waiting_human', next_action: `Amanda reviews why ${t.first}'s delivery was held: ${short(reasons.join('; '), 300)}`, priority: 'high' }).eq('id', o.id);
    return { state: 'held', reasons };
  };
  try {
    const rc = await recipientAllowed(supabase, d.to);
    if (!rc.ok) return hold([`recipient: ${rc.why}`]);
    const CA = require('./correspondence_authority');
    const authority = deps.authority !== undefined ? deps.authority : await CA.loadAuthority(supabase, persona);
    if (!authority) return hold([`${persona} holds no routine_correspondence authority`]);
    const { files, problems } = await loadFiles(supabase, d.documents || [], deps);
    if (problems.length || files.length !== (d.documents || []).length) return hold(problems.length ? problems : ['a document is missing']);

    const draft = await (deps.draftCover || draftCover)({ t, d, files, ownerWords: d.owner_words }, deps);
    if (draft.error) return hold([draft.error]);
    const subject = draft.subject;
    const body = `${draft.body}\n\n${ATTRIBUTION(t.name, t.title)}`;
    if (TOOL_NAMES.test(`${subject}\n${draft.body}`)) return hold(['the draft names a tool or vendor']);
    const IR = require('../amanda/internal_replies');
    const screened = IR.screenCorrespondence(draft.body, { external: false });
    if (screened.length) return hold(screened.map((x) => 'restricted:' + x));
    const evidence = files.map((f) => (/\.xlsx?$/i.test(f.name) ? `${f.name}:\n${workbookText(f.buf, 8000)}` : `${f.name}: attached PDF, ${f.buf.length} bytes`)).join('\n\n')
      + (draft.figures.length ? `\n\nFIGURES THE DRAFTER CITED, each from the attached documents:\n- ${draft.figures.join('\n- ')}` : '');
    const inbound = { sender_name: 'Ed Gojara', sender_email: d.to, subject: d.title };
    const thread = `REQUEST (${d.requested_by}): ${d.owner_words || d.title}\nAttachments to send: ${d.documents.map((x) => x.name).join(', ')}`;
    const chk = await (deps.sendCheck || IR.sendCheck)({ inbound, thread, draft: draft.body, evidence, name: t.first, role: `the AI ${String(t.title).toLowerCase()}`, workReport: true });
    if (!chk.ok) return hold((chk.issues && chk.issues.length ? chk.issues : ['send check failed']).map((x) => 'send check: ' + x));

    // Write-ahead: the claim moves to 'sending' with its receipt BEFORE Graph is called; from here it is never resent.
    const receipt = {
      draft_kind: KIND, status: 'send_requested', persona, from_mailbox: mailbox, to_email: d.to, subject, body_text: body,
      attachments: d.documents.map((x) => ({ storage_path: x.storage_path, name: x.name, mime: x.mime, size: x.size, sha256: x.sha256 })),
      source_email_ref: `${KIND}:${o.id}`, related_type: 'objective', related_id: o.id, objective_id: o.id, ai_drafted: true,
      created_by: `${persona} (AI teammate, report delivery)`, draft_reason: `Report package delivery requested by ${d.requested_by}.`, send_requested_at: new Date().toISOString(),
      policy: { kind: KIND, authority: CA.authorityRef(authority), screen: 'routine', check: { ok: chk.ok, issues: chk.issues || [] }, figures: draft.figures, trigger: d.requested_by, trigger_provenance: d.trigger_provenance, owner_words: d.owner_words },
      provenance: 'teammate_independent',
    };
    let ins = await supabase.from('outbound_email_drafts').insert(receipt).select('id').single();
    if (ins.error && /provenance/.test(ins.error.message || '')) { const { provenance: _p, ...b } = receipt; ins = await supabase.from('outbound_email_drafts').insert(b).select('id').single(); }
    if (ins.error) return hold([`receipt not written: ${ins.error.message}`]);
    const receiptId = ins.data.id;
    if (!(await setDelivery(supabase, o, { state: 'sending', receipt_id: receiptId, subject, note: 'write-ahead before send' }, { fromState: 'drafting' }))) return { state: 'lost_claim' };

    const since = new Date(Date.now() - 60e3).toISOString();
    let sent = null; let sendError = null;
    try {
      sent = await (deps.sendAs || gs.sendAs)({ from: mailbox, to: d.to, subject, text: body,
        attachments: files.map((f) => ({ '@odata.type': '#microsoft.graph.fileAttachment', name: f.name, contentType: f.mime, contentBytes: f.buf.toString('base64') })) });
    } catch (e) { sendError = String(e.message).slice(0, 300); }
    // Whatever /sendMail said, Sent Items decides (it may have been accepted).
    return verifyDelivery(supabase, o, { receiptId, mailbox, subject, since, internetMessageId: sent && sent.internetMessageId, sendError, authority, persona, chk }, deps);
  } catch (e) { return hold([`delivery failed: ${String(e.message).slice(0, 200)}`]); }
}

async function verifyDelivery(supabase, o, { receiptId, mailbox, subject, since, internetMessageId = null, sendError = null, authority, persona, chk = null }, deps = {}) {
  const d = (o.subject_refs || {}).delivery || {};
  let proof = { found: false };
  for (let i = 0; i < (deps.verifyTries || 4) && !proof.found; i++) {
    if (i) await new Promise((r) => setTimeout(r, deps.verifyDelayMs != null ? deps.verifyDelayMs : 5000));
    try { proof = await (deps.sentProof || sentProof)(mailbox, { internetMessageId, subject, to: d.to, since }, deps); } catch (e) { proof = { found: false, error: e.message }; }
  }
  if (!proof.found) {
    await supabase.from('outbound_email_drafts').update({ status: 'unverified', last_error: sendError || proof.error || 'not found in Sent Items yet' }).eq('id', receiptId);
    await setDelivery(supabase, o, { state: 'unverified', note: sendError || 'not in Sent Items yet; never resent' });
    await event(supabase, o.id, 'amanda', 'escalated', `Sent Items does not show the delivery yet${sendError ? ` (send error: ${sendError})` : ''}. It will not be sent again; Amanda checks.`);
    await supabase.from('objectives').update({ status: 'waiting_human', priority: 'high' }).eq('id', o.id);
    return { state: 'unverified', error: sendError };
  }
  const want = (d.documents || []).map((x) => ({ name: x.name, size: x.size }));
  const got = proof.attachments || [];
  const missing = want.filter((w) => !got.some((g) => g.name === w.name));
  const recordedTo = proof.to.length === 1 && proof.to[0] === d.to && !proof.cc.length;
  await supabase.from('outbound_email_drafts').update({ status: 'sent', sent_at: proof.sentDateTime, sent_from: mailbox, sent_internet_message_id: proof.internetMessageId, verified_at: new Date().toISOString(),
    last_error: missing.length ? `missing on the sent message: ${missing.map((m) => m.name).join(', ')}` : null }).eq('id', receiptId);
  const CA = require('./correspondence_authority');
  await CA.recordSendAudit(supabase, { persona, authority, receiptId, inbound: { id: o.id, subject: d.title, community_id: (d.context || {}).community_id || null }, screenResult: [], check: chk, provenance: 'teammate_independent', to: [d.to], kind: 'reply' }).catch(() => null);
  const summary = `Sent from ${mailbox} to ${d.to} at ${proof.sentDateTime}: "${proof.subject}", message ${proof.internetMessageId}; attachments on the sent message: ${got.map((g) => `${g.name} (${g.size} bytes)`).join(', ')}.`;
  if (missing.length || !recordedTo) {
    await setDelivery(supabase, o, { state: 'sent_incomplete', proof, note: missing.length ? `missing: ${missing.map((m) => m.name).join(', ')}` : 'recipients differ from the request' });
    await event(supabase, o.id, 'amanda', 'escalated', `${summary} NOT complete: ${missing.length ? `missing ${missing.map((m) => m.name).join(', ')}` : 'recipients differ'}. Amanda follows up; it is not resent automatically.`);
    await supabase.from('objectives').update({ status: 'waiting_human', priority: 'high' }).eq('id', o.id);
    return { state: 'sent_incomplete', proof, missing };
  }
  await setDelivery(supabase, o, { state: 'verified', proof, note: 'verified in Sent Items with every file' }, { status: 'resolved', closedReason: `Delivered and verified: ${summary}` });
  await event(supabase, o.id, 'amanda', 'closed', `Verified in ${persona}'s Sent Items: ${summary}`);
  return { state: 'verified', proof, receipt_id: receiptId };
}

/**
 * The teammate's pickup (Amanda's oversight sweep, and once after a server start). A request is claimed
 * once ('requested' -> 'drafting'); a request left in 'sending' is only VERIFIED, never sent again.
 */
async function runPending(supabase, deps = {}) {
  const out = { checked: 0, delivered: 0, held: 0, unverified: 0, errors: [] };
  try {
    const { data, error } = await supabase.from('objectives').select('id, owner_persona, subject_refs, status').like('subject_key', `${KIND}:%`).in('status', OPEN).order('created_at', { ascending: true }).limit(20);
    if (error) throw new Error(error.message);
    for (const o of data || []) {
      const st = ((o.subject_refs || {}).delivery || {}).state;
      out.checked++;
      try {
        let r = null;
        if (st === 'requested') {
          if (!(await setDelivery(supabase, o, { state: 'drafting', note: 'claimed by the teammate pipeline' }, { fromState: 'requested' }))) continue;
          await event(supabase, o.id, o.owner_persona || 'kat', 'note', 'Picked up: reviewing the documents and drafting the cover note.');
          r = await deliver(supabase, o, deps);
        } else if (st === 'sending' || st === 'unverified') {
          const d = o.subject_refs.delivery;
          const gs = deps.graphSend || require('../email/graph_send');
          const mailbox = d.persona === 'amanda' ? gs.AMANDA_MAILBOX : gs.personaMailbox(d.persona || 'kat');
          const authority = await require('./correspondence_authority').loadAuthority(supabase, d.persona || 'kat');
          r = await verifyDelivery(supabase, o, { receiptId: d.receipt_id, mailbox, subject: d.subject, since: d.requested_at, authority, persona: d.persona || 'kat' }, deps);
        } else continue;
        if (r.state === 'verified') out.delivered++; else if (r.state === 'held') out.held++; else if (r.state === 'unverified' || r.state === 'sent_incomplete') out.unverified++;
      } catch (e) { out.errors.push(`${o.id}: ${e.message}`); }
    }
  } catch (e) { out.errors.push(e.message); console.warn('[report_delivery] pickup failed', e.message); }
  return out;
}

function startReportDeliveryPickup(supabase) {
  const t = setTimeout(() => { runPending(supabase).then((r) => { if (r.checked) console.log('[report_delivery] boot pickup', JSON.stringify(r)); }).catch((e) => console.warn('[report_delivery] boot pickup threw:', e.message)); }, 20000);
  if (t.unref) t.unref();
}

module.exports = { KIND, ATTRIBUTION, MAX_FILES, MAX_TOTAL_BYTES, recipientAllowed, requestDelivery, deliver, verifyDelivery, runPending, startReportDeliveryPickup, sentProof, workbookText, draftPrompt, loadFiles };
