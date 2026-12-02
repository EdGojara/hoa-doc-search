#!/usr/bin/env node
// ============================================================================
// scripts/record_owner_chat_authorization.js  (Ed 2026-11-28, migration 596)
// ----------------------------------------------------------------------------
// Records the owner's explicit authorization, given in his own words in his
// authenticated Claude Code session, through the EXISTING owner-authorization
// architecture (lib/authorization/owner_chat.js explains the rules and the threat note).
//
//   node --env-file=.env scripts/record_owner_chat_authorization.js \
//     --session <session-id> --message <uuid> --quote "<exact words>" \
//     --scope <accounting_runs|check_receipt_records|check_receipt_allocations|ap_autodraft_records|
//              closing_packages|legal_posting_reversals|bedrock_invoice_ap_postings|delegated_authority_policy|ownership_transfers|
//              owner_of_record_corrections> \
//     --items <json array or comma list> [--summary "..."] [--transcript <path>] [--max-age-hours 24]
//   or, for a request that ALREADY exists, however it was delivered (migration 597):
//     --session <id> --message <uuid> --quote "<exact words>" --request <request code, e.g. C509C918>
//     The request is authorized as it stands (same id, scope, items, fingerprints, expiry); nothing is
//     recreated. The owner's words must name the request code. The executor enforces the channel's tier limit.
//     [--as ai-team:claude] [--apply] [--execute]   (ownership_transfers and owner_of_record_corrections always execute once recorded)
//
//   default     verify only: the line, the quote, the age, the chain, the scope; prints the evidence.
//   --apply     creates the request through the module's own request function (exact items and
//               fingerprints built in the database, no email) and records the owner_chat authorization
//               (owner_authorization_record_chat re-checks the evidence, the age and duplicates).
//   --execute   with --apply: runs the authorization through the module's executor (lib/authorization
//               executeAuthorized, channel owner_chat) or, for a policy change, delegated_authority_apply_authorized.
//
// Items per scope:
//   accounting_runs             [{ "run_id": "...", "include": [..] }] or run ids
//   check_receipt_records / check_receipt_allocations   receipt ids
//   ap_autodraft_records        [{ "invoice_id": "...", "bank_transaction_id": "..." }]
//   closing_packages            [community id]
//   legal_posting_reversals     [{ "posting_id": "...", "reason": "...", "reversal_date"?: "YYYY-MM-DD" }]
//   bedrock_invoice_ap_postings [one Bedrock invoice id] (recording in the association's payables only, never payment)
//   delegated_authority_policy  [{ "op": "grant"|"revoke", "persona", "action_class", ...row spec }]
//   ownership_transfers         pending ownership_change_proposals ids (migration 627; at most 25; each item carries
//                               the proposal's fingerprint, so a proposal changed afterwards is not applied)
//   owner_of_record_corrections ONE proposed correction id, or { "set_id": "..." } for one correction set (migrations 626 / 630);
//                               the request carries its fingerprint and the database refuses anything changed since
// The authorized_by email is the owner address from the owner config (lib/auth/owner_email), never typed here.
// ============================================================================
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const OC = require('../lib/authorization/owner_chat');

function args(argv) {
  const out = {}; for (let i = 2; i < argv.length; i++) { const a = argv[i]; if (!a.startsWith('--')) continue; const k = a.slice(2); const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true; out[k] = v; }
  return out;
}
const SCOPES = ['accounting_runs', 'check_receipt_records', 'check_receipt_allocations', 'ap_autodraft_records', 'closing_packages', 'legal_posting_reversals', 'bedrock_invoice_ap_postings', 'delegated_authority_policy', 'ownership_transfers', 'owner_of_record_corrections'];

function parseItems(raw) {
  if (!raw || raw === true) return [];
  const s = String(raw).trim();
  if (s.startsWith('[')) return JSON.parse(s);
  return s.split(',').map((x) => x.trim()).filter(Boolean);
}
/** The identifiers the owner's words (or the question they answer) must name. */
function refsOf(scope, items) {
  if (scope === 'delegated_authority_policy') return items.map((i) => String(i.action_class || ''));
  return items.map((i) => (typeof i === 'string' ? i : i.run_id || i.receipt_id || i.invoice_id || i.posting_id || i.proposal_id || i.set_id || i.correction_id || i.community_id || '')).map(String);
}

/** Locate the transcript file for a session under ~/.claude/projects. */
function findTranscript(sessionId) {
  const root = path.join(os.homedir(), '.claude', 'projects');
  for (const d of fs.readdirSync(root)) { const f = path.join(root, d, `${sessionId}.jsonl`); if (fs.existsSync(f)) return f; }
  return null;
}

/**
 * Stream the transcript (sessions run to gigabytes) into the compact line list verifyLine reads: every line's
 * identity and chain, full JSON only for the target, and assistant text only where it matters (the nearest
 * assistant ancestor, and whether an earlier assistant line contains the quote).
 */
async function loadLines(file, messageUuid, quote) {
  const compact = []; let target = null; let prevRaw = '';
  const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  let index = 0; let lastRaw = '';
  for await (const raw of rl) {
    if (!raw.trim()) { index++; continue; }
    let j = null; try { j = JSON.parse(raw); } catch (_) { j = null; }
    if (j && j.uuid === messageUuid && !target) { target = { raw, index, json: j }; prevRaw = lastRaw; }
    if (j && j.uuid) {
      const c = { type: j.type, uuid: j.uuid, parentUuid: j.parentUuid || null, timestamp: j.timestamp, sessionId: j.sessionId };
      if (j.type === 'assistant' && !target) {
        const t = (Array.isArray(j.message && j.message.content) ? j.message.content : []).filter((b) => b && b.type === 'text').map((b) => String(b.text || '')).join('\n');
        c.message = { content: [{ type: 'text', text: t.length > 8000 ? (t.includes(quote) ? quote : t.slice(0, 8000)) : t }] };
      }
      // A queued delivery is verified from its attachment and the harness's queue records (owner_chat.queuedDelivery).
      if (j.type === 'attachment' && j.attachment && j.attachment.type === 'queued_command') c.attachment = { type: j.attachment.type, prompt: j.attachment.prompt };
      // A compaction boundary is verified from the summary and the harness resume lines (owner_chat.compactionResume).
      if (j.type === 'system' && j.subtype === 'compact_boundary') { c.subtype = j.subtype; c.isSidechain = j.isSidechain; }
      if (j.type === 'attachment' && j.attachment && ['date', 'session_context', 'instructions'].includes(j.attachment.type)) { c.attachment = { type: j.attachment.type }; c.isSidechain = j.isSidechain; }
      if (j.type === 'user' && j.isCompactSummary && !target) {
        const t = j.message && typeof j.message.content === 'string' ? j.message.content : '';
        // The preamble (to recognise it) and the quote if the summary contains it (AI-written text is never the owner's).
        const keep = t.length > 8000 ? (t.slice(0, 200) + (t.includes(quote) ? '\n' + quote : '')) : t;
        Object.assign(c, { isCompactSummary: true, isSidechain: j.isSidechain, message: { role: j.message && j.message.role, content: keep } });
      }
      compact.push({ raw: '', index, json: c });
    } else if (j && j.type === 'queue-operation') {
      compact.push({ raw: '', index, json: { type: j.type, operation: j.operation, timestamp: j.timestamp, sessionId: j.sessionId, content: typeof j.content === 'string' ? j.content : undefined } });
    }
    lastRaw = raw; index++;
  }
  if (!target) return { lines: compact, found: false };
  const lines = compact.map((l) => (l.json.uuid === messageUuid ? target : l));
  // The line before the target, raw, for its hash.
  const at = lines.findIndex((l) => l.json.uuid === messageUuid);
  if (at > 0) lines[at - 1] = { ...lines[at - 1], raw: prevRaw };
  return { lines, found: true };
}

async function createRequest(supabase, rpc, scope, items, { subject, summary, ownerEmail, requestedBy, hours }) {
  if (scope === 'accounting_runs') {
    const list = items.map((i) => (typeof i === 'string' ? { run_id: i } : i));
    const v = await require('../lib/accounting/owner_run_authorization').verifyPackage(supabase, list);
    const bad = v.filter((x) => !x.ok); if (bad.length) throw new Error('runs fail verification: ' + bad.map((x) => `${x.run.id.slice(0, 8)} ${x.problems.join('; ')}`).join(' | '));
    return rpc('owner_authorization_request_runs', { p_subject: subject, p_summary: summary, p_runs: v.map((x) => ({ run_id: x.run.id, include: x.include })), p_owner_email: ownerEmail, p_requested_by: requestedBy, p_hours: hours });
  }
  if (scope === 'check_receipt_records') return rpc('owner_authorization_request_check_records', { p_subject: subject, p_summary: summary, p_receipts: items, p_owner_email: ownerEmail, p_requested_by: requestedBy, p_hours: hours, p_treatments: {} });
  if (scope === 'check_receipt_allocations') return rpc('owner_authorization_request_check_allocations', { p_subject: subject, p_summary: summary, p_receipts: items, p_owner_email: ownerEmail, p_requested_by: requestedBy, p_hours: hours });
  if (scope === 'ap_autodraft_records') return rpc('owner_authorization_request_ap_autodrafts', { p_subject: subject, p_summary: summary, p_items: items, p_owner_email: ownerEmail, p_requested_by: requestedBy, p_hours: hours });
  if (scope === 'legal_posting_reversals') return rpc('owner_authorization_request_legal_reversals', { p_subject: subject, p_summary: summary, p_postings: items, p_owner_email: ownerEmail, p_requested_by: requestedBy, p_hours: hours });
  if (scope === 'closing_packages') {
    const TP = require('../lib/home_sales/transfer_package');
    const pkg = await TP.buildPackage(supabase, { communityId: items[0] });
    if (!pkg.rows.length) throw new Error('no completed builder closings are pending');
    return rpc('owner_authorization_request_closing_package', { p_subject: subject, p_summary: summary, p_community_id: items[0], p_items: TP.authorizationItems(pkg), p_owner_email: ownerEmail, p_requested_by: requestedBy, p_hours: hours });
  }
  if (scope === 'bedrock_invoice_ap_postings') {
    const ids = items.map((i) => (typeof i === 'string' ? i : i.invoice_id));
    if (ids.length !== 1 || !ids[0]) throw new Error('a Bedrock invoice authorization names exactly one invoice');
    return rpc('owner_authorization_request_bedrock_invoice_ap', { p_subject: subject, p_summary: summary, p_invoice_id: ids[0], p_owner_email: ownerEmail, p_requested_by: requestedBy, p_hours: hours });
  }
  if (scope === 'ownership_transfers') {
    const ids = items.map((i) => (typeof i === 'string' ? i : i.proposal_id));
    return rpc('owner_authorization_request_ownership_transfers', { p_subject: subject, p_summary: summary, p_proposal_ids: ids, p_owner_email: ownerEmail, p_requested_by: requestedBy, p_hours: hours });
  }
  if (scope === 'owner_of_record_corrections') {
    if (items.length !== 1) throw new Error('an owner-of-record authorization names exactly one correction or one set');
    const it = items[0];
    const isSet = typeof it === 'object' && it.set_id;
    const id = isSet ? it.set_id : (typeof it === 'string' ? it : it.correction_id);
    return isSet
      ? rpc('owner_authorization_request_owner_of_record_correction_set', { p_set: id, p_subject: subject, p_owner_email: ownerEmail, p_requested_by: requestedBy, p_hours: hours })
      : rpc('owner_authorization_request_owner_of_record_correction', { p_correction: id, p_subject: subject, p_owner_email: ownerEmail, p_requested_by: requestedBy, p_hours: hours });
  }
  if (scope === 'delegated_authority_policy') return rpc('owner_authorization_request_policy', { p_subject: subject, p_summary: summary, p_items: items, p_owner_email: ownerEmail, p_requested_by: requestedBy, p_hours: hours });
  throw new Error(`unknown scope ${scope}`);
}

async function main() {
  const a = args(process.argv);
  const existing = a.request && a.request !== true ? String(a.request).toUpperCase() : null;
  for (const k of ['session', 'message', 'quote', ...(existing ? [] : ['scope'])]) if (!a[k] || a[k] === true) throw new Error(`--${k} is required`);
  let prior = null;
  if (existing) {
    if (!/^[0-9A-F]{8}$/.test(existing)) throw new Error('--request is the 8-character request code');
    const { createClient } = require('@supabase/supabase-js');
    const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
    const { data, error } = await sb.from('owner_authorizations').select('*').ilike('subject', `Owner authorization ${existing}%`).limit(2);
    if (error) throw new Error(error.message);
    if (!data || data.length !== 1) throw new Error(`no single request ${existing}`);
    prior = data[0];
    if (prior.status !== 'requested') throw new Error(`request ${existing} is ${prior.status}; only an open request is authorized`);
    const AC = require('../lib/authorization/actions');
    const act = AC.actionForScope(prior.scope);
    // A policy change is not an executable action; it applies through delegated_authority_apply_authorized,
    // the same path the direct (non-request) mode uses for this scope (Ed 2026-11-28: requests are
    // channel-independent, migration 597).
    if (prior.scope !== 'delegated_authority_policy' && (!act || !act.executable)) throw new Error(`${prior.scope} is not executable through an authorization`);
    a.scope = prior.scope;
  } else if (!SCOPES.includes(a.scope)) throw new Error(`--scope must be one of ${SCOPES.join(', ')}`);
  const items = prior ? prior.items : parseItems(a.items);
  if (!items.length) throw new Error('--items is required: an authorization binds to explicit items');
  const file = a.transcript && a.transcript !== true ? a.transcript : findTranscript(a.session);
  if (!file) throw new Error(`no transcript for session ${a.session} under ~/.claude/projects`);
  const { lines, found } = await loadLines(file, a.message, a.quote);
  if (!found) throw new Error('the message is not in the transcript');
  const maxAge = Number(a['max-age-hours'] || 24);
  const v = OC.verifyLine(lines, { sessionId: a.session, messageUuid: a.message, quote: a.quote, scope: { items: prior ? [existing] : refsOf(a.scope, items) }, maxAgeHours: maxAge });
  if (!v.ok) { console.error('REFUSED:\n- ' + v.problems.join('\n- ')); process.exit(2); }
  const evidence = { ...v.evidence, scope_name: a.scope, scope: { ...v.evidence.scope, items }, os_user: os.userInfo().username, host: os.hostname(), transcript_file: path.basename(file),
    recorded_by: a.as && a.as !== true ? String(a.as) : 'ai-team:claude', recorded_at: new Date().toISOString() };
  console.log(JSON.stringify({ verified: true, evidence: { ...evidence, instruction_text: `${evidence.instruction_text.slice(0, 300)}${evidence.instruction_text.length > 300 ? '...' : ''}` } }, null, 2));
  if (!a.apply) { console.log('\nVerify only. Add --apply to record it.'); return; }

  const { createClient } = require('@supabase/supabase-js');
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const rpc = async (name, args) => { const { data, error } = await supabase.rpc(name, args); if (error) throw new Error(`${name}: ${error.message}`); return data; };
  // Refused when this message is already the owner's authorization of this scope (the database refuses it too).
  const { data: dup, error: dErr } = await supabase.from('owner_authorizations').select('id, status').eq('scope', a.scope).in('status', ['authorized', 'executed']).eq('evidence->>message_uuid', a.message).limit(1);
  if (dErr) throw new Error(dErr.message);
  if ((dup || []).length) { console.error(`REFUSED: message ${a.message} is already recorded as authorization ${dup[0].id}`); process.exit(2); }
  const { OWNER_EMAIL } = require('../lib/auth/owner_email');
  const ownerId = await require('../lib/amanda/context').ownerUserId(supabase);
  if (!ownerId) throw new Error('the owner user profile was not found');
  const code = require('crypto').randomBytes(4).toString('hex').toUpperCase();
  const subject = `Owner authorization ${code} (chat ${String(evidence.message_timestamp).slice(0, 16)}): ${a.scope.replace(/_/g, ' ')}, ${items.length} item${items.length === 1 ? '' : 's'}`;
  const summary = a.summary && a.summary !== true ? String(a.summary) : `Authorized by the owner in chat: "${a.quote.slice(0, 400)}"`;
  const r = prior ? { id: prior.id } : await createRequest(supabase, rpc, a.scope, items, { subject, summary, ownerEmail: OWNER_EMAIL, requestedBy: evidence.recorded_by, hours: 24 });
  await rpc('owner_authorization_record_chat', { p_id: r.id, p_user_id: ownerId, p_email: OWNER_EMAIL, p_evidence: evidence, p_max_age_hours: maxAge });
  // Ed 2026-12-01: "Once I approve, the system should execute the approved transactions without further
  // administrative involvement from me." An ownership transfer authorization is carried out as soon as it is recorded.
  if (['ownership_transfers', 'owner_of_record_corrections'].includes(a.scope)) a.execute = true;
  const AZ = require('../lib/authorization');
  const { data: auth } = await supabase.from('owner_authorizations').select('*').eq('id', r.id).single();
  // The executor records the 'authorized' events when it runs; recorded here only when it does not run now.
  if (!a.execute || a.scope === 'delegated_authority_policy') await AZ.recordEvents(supabase, (auth.items || []).map((i) => ({ community_id: i.community_id || null, authority_kind: 'request', authorization_id: auth.id, action_type: a.scope, target_id: i.run_id || i.receipt_id || i.invoice_id || i.proposal_id || i.posting_id || i.action_class || null,
    fingerprint: i.fingerprint || null, event: 'authorized', channel: 'owner_chat', requested_by: evidence.recorded_by, authorized_by_user_id: ownerId, authorized_by_email: OWNER_EMAIL,
    evidence: { session_id: evidence.session_id, message_uuid: evidence.message_uuid, message_timestamp: evidence.message_timestamp, quote: evidence.quote, line_sha256: evidence.line_sha256 } })));
  console.log(`Recorded owner_chat authorization ${auth.id} (${auth.scope}, ${auth.items.length} items).`);
  if (!a.execute) { console.log('Not executed. Add --execute to carry it out through the module executor.'); return; }
  if (a.scope === 'delegated_authority_policy') { console.log(JSON.stringify(await rpc('delegated_authority_apply_authorized', { p_authorization: auth.id, p_agent: evidence.recorded_by }), null, 2)); return; }
  const out = await AZ.executeAuthorized({ supabase, rpc, approveAndPost: require('../lib/accounting/monthly_runs').approveAndPost }, auth, { channel: 'owner_chat' });
  console.log(out.summary, JSON.stringify(out.results));
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
module.exports = { loadLines, refsOf, parseItems, createRequest, SCOPES };
