// ============================================================================
// lib/authorization/owner_chat.js  (Ed 2026-11-28: authenticated chat is an owner channel)
// ----------------------------------------------------------------------------
// Ed: "Authenticated chat should be a valid channel for my executive instructions
// and approvals ... Preserve the audit trail, including my instruction,
// timestamp, authorization scope and source. AI-generated statements must never
// be treated as owner authorization."
//
// SOURCE OF TRUTH: the Claude Code session transcript the harness writes on the
// owner's machine (~/.claude/projects/<project>/<session-id>.jsonl), one JSON line
// per turn. A GENUINE OWNER TURN is a line with
//   type 'user', isSidechain false, userType 'external', message.role 'user',
//   origin.kind 'human' (the harness's own marking; task notifications and subagent
//   hand-backs are user-role lines with another origin), not isMeta, human text content (string or text blocks; <pasted_content> is his),
//   a uuid, a timestamp and the session id,
// and NOTHING ELSE is ever owner authorization:
//   assistant lines, tool_result content (a user line carrying a tool result is not
//   an instruction), sidechain / subagent lines, meta lines, system reminders (cut
//   out of the text before the quote is searched), and any line carrying a
//   <task-notification>, <agent-message>, <cross-session-message> or
//   [SYSTEM NOTIFICATION (refused whole), text the assistant wrote earlier in the
//   session (a long quote that the assistant produced first is refused), anything
//   inside a tool result or a file.
//
// verifyLine() is PURE: transcript lines in, a verdict out. The recorder script
// (scripts/record_owner_chat_authorization.js) then creates the request through the
// module's own request function (exact items, fingerprints built in the database)
// and records the authorization with owner_authorization_record_chat (migration
// 596), which re-checks the evidence shape, the age and duplicates. Executors run
// unchanged (status authorized, scope, fingerprints, revalidation).
//
// THREAT NOTE (also in the PR): the transcript is a file under the owner's Windows
// account. Anything running as that account (an agent included) could in principle
// write a line into it. Mitigations: the uuid/parentUuid chain must be intact back to
// the session root with non-decreasing timestamps; the line and the line before it
// are hashed when recorded (later edits are detectable against the stored hashes);
// only lines the harness marks as the external human are accepted; content the
// assistant produced earlier in the session is refused; the age limit is short. The
// residual risk is a process with write access to the owner's profile forging a
// complete, well-formed human line before the recorder reads it. That is the same
// trust boundary as the owner's signed-in browser session on that machine.
// ============================================================================
const crypto = require('crypto');

const CHAIN_SKEW_MS = 15 * 60 * 1000;   // mid-turn delivery skew allowed in the chain check (owner-approved 2026-11-28)
const sha = (s) => crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FOREIGN = /<task-notification|<agent-message|<cross-session-message|\[SYSTEM NOTIFICATION|<subagent|<teammate-message/i;
const REMINDER = /<system-reminder[^>]*>[\s\S]*?<\/system-reminder>/gi;
// Claude Code's fixed opening for the summary it writes when a conversation is compacted.
const COMPACT_PREAMBLE = 'This session is being continued from a previous conversation that ran out of context.';
// The harness lines Claude Code writes when a compacted session resumes, between the compact_boundary root and the summary.
const RESUME_ATTACHMENTS = new Set(['date', 'session_context', 'instructions']);
const BARE_APPROVAL = /^\s*(approved?|yes|yep|ok(ay)?|go( ahead)?|do it|proceed|confirmed?|agreed|sounds good)[\s.!]*$/i;

/** PURE: parse a transcript (string) into [{ raw, json, index }], skipping blank lines. Bad JSON is kept with json=null. */
function parseTranscript(text) {
  return String(text || '').split(/\r?\n/).map((raw, index) => ({ raw, index })).filter((l) => l.raw.trim())
    .map((l) => { let json = null; try { json = JSON.parse(l.raw); } catch (_) { json = null; } return { ...l, json }; });
}

/** PURE: the human-authored text of a line, or { error } when the line is not a genuine owner turn. */
function humanText(j) {
  if (!j || typeof j !== 'object') return { error: 'not a JSON transcript line' };
  if (j.type !== 'user') return { error: `a ${j.type || 'non-user'} line is never owner authorization` };
  if (j.isSidechain !== false) return { error: 'a sidechain (subagent) line is never owner authorization' };
  if (j.userType !== 'external') return { error: 'only the external human user can authorize' };
  if (j.isMeta) return { error: 'a meta line is never owner authorization' };
  // Ed 2026-12-01: a compaction summary is AI-written (the harness marks it turnOrigin 'human' because it opens
  // the resumed turn): never the owner's words, whatever it quotes.
  if (j.isCompactSummary || j.isVisibleInTranscriptOnly) return { error: 'a compaction summary is AI-written and never owner authorization' };
  // The harness marks who produced a user-role line: origin.kind 'human' / turnOrigin 'human'. Task
  // notifications, peer and subagent hand-backs arrive as user-role lines with another origin: never the owner.
  const ok = j.origin && typeof j.origin === 'object' ? j.origin.kind === 'human' && (!j.turnOrigin || j.turnOrigin === 'human') : j.turnOrigin === 'human';
  if (!ok) return { error: `a ${(j.origin && j.origin.kind) || j.turnOrigin || 'unmarked'} line is not the owner's own message` };
  if (j.promptSource && j.promptSource === 'system') return { error: 'a system-sourced line is never owner authorization' };
  if (!j.message || j.message.role !== 'user') return { error: 'the message is not the user\'s' };
  if (!UUID.test(String(j.uuid || '')) || !j.timestamp || !j.sessionId) return { error: 'the line has no uuid, timestamp or session id' };
  if (j.toolUseResult !== undefined || j.sourceToolUseID || j.sourceToolAssistantUUID) return { error: 'a tool result is never owner authorization' };
  const c = j.message.content;
  let text;
  if (typeof c === 'string') text = c;
  else if (Array.isArray(c)) {
    if (c.some((b) => b && b.type === 'tool_result')) return { error: 'a tool result is never owner authorization' };
    if (c.some((b) => b && b.type !== 'text')) return { error: 'only plain human text can authorize' };
    text = c.map((b) => String(b.text || '')).join('\n');
  } else return { error: 'the line has no text' };
  if (text.trimStart().startsWith(COMPACT_PREAMBLE)) return { error: 'a compaction summary is AI-written and never owner authorization' };
  if (FOREIGN.test(text)) return { error: 'the line carries a task, agent or system notification: not the owner\'s own words' };
  const own = text.replace(REMINDER, '').trim();
  if (!own) return { error: 'the line has no human text' };
  return { text: own };
}

function textOfAssistant(j) {
  const c = j && j.message && j.message.content;
  if (typeof c === 'string') return c;
  return Array.isArray(c) ? c.filter((b) => b && b.type === 'text').map((b) => String(b.text || '')).join('\n') : '';
}


// PURE. Ed 2026-11-29: a queued message (an agent hand-back or notice that waited while the session was busy,
// or across a session restart) is written into the chain when it is DELIVERED but stamped with the time it was
// QUEUED, so it can read hours earlier than the line before it. That is accepted only when the harness's own
// queue records prove it, independently of the line itself:
//   - the child is an attachment of type queued_command (never a user line: it can never be the authorization);
//   - an 'enqueue' queue-operation with exactly the same content appears EARLIER in the file, stamped within 5 s
//     of the child's own timestamp (the queue time);
//   - a 'remove' queue-operation (the delivery) appears AFTER the parent in the file, stamped no earlier than the
//     parent and within the normal skew window of it (the delivery time).
// Anything else is unverifiable and the 15-minute rule applies, so a fresh approval is required.
function queuedDelivery(lines, childLine, parentLine) {
  const c = childLine && childLine.json; const a = c && c.attachment;
  if (!c || c.type !== 'attachment' || !a || a.type !== 'queued_command' || typeof a.prompt !== 'string' || !a.prompt) return false;
  const cts = Date.parse(c.timestamp); const pts = Date.parse(parentLine.json.timestamp);
  if (!Number.isFinite(cts) || !Number.isFinite(pts)) return false;
  const qop = (l) => l.json && l.json.type === 'queue-operation' && l.json.sessionId === c.sessionId;
  const enq = lines.some((l) => l.index < childLine.index && qop(l) && l.json.operation === 'enqueue' && l.json.content === a.prompt
    && Math.abs(Date.parse(l.json.timestamp) - cts) <= 5000);
  if (!enq) return false;
  return lines.some((l) => l.index > parentLine.index && qop(l) && l.json.operation === 'remove'
    && Date.parse(l.json.timestamp) >= pts && Date.parse(l.json.timestamp) - pts <= CHAIN_SKEW_MS);
}

// PURE. Ed 2026-12-01: Claude Code stamps a compaction summary with the time the summary was written, but the
// resume lines the harness writes before it (a system compact_boundary that starts a new chain root, then the
// instructions, session_context and date attachments) carry the RESUME time, which can be hours later. So the
// chain legitimately reads backward at that one step. Accepted only when ALL hold:
//   - the child is a genuine compaction summary: type 'user', isCompactSummary true, isSidechain false, the
//     session being verified, string content opening with Claude Code's fixed continuation preamble;
//   - the parent is a harness resume line: an attachment of type date / session_context / instructions, or the
//     system compact_boundary itself, same session, not a sidechain, earlier in the file;
//   - from the parent up to the root there is nothing else: only resume attachments, ending at a system
//     compact_boundary with no parent (the root of the compacted segment).
// The summary is never owner words (humanText refuses it). Every other backward step keeps the 15-minute rule.
function isResumeLine(j, sessionId) {
  if (!j || j.sessionId !== sessionId || j.isSidechain !== false) return false;
  if (j.type === 'system') return j.subtype === 'compact_boundary';
  return j.type === 'attachment' && !!j.attachment && RESUME_ATTACHMENTS.has(j.attachment.type);
}
function isCompactSummaryLine(j, sessionId) {
  if (!j || j.type !== 'user' || j.isCompactSummary !== true || j.isSidechain !== false || !sessionId || j.sessionId !== sessionId) return false;
  const c = j.message && j.message.content;
  return j.message.role === 'user' && typeof c === 'string' && c.startsWith(COMPACT_PREAMBLE);
}
function compactionResume(byUuid, childLine, parentLine, sessionId) {
  const c = childLine && childLine.json; const p = parentLine && parentLine.json;
  if (!isCompactSummaryLine(c, sessionId) || !isResumeLine(p, sessionId)) return false;
  if (parentLine.index >= childLine.index) return false;
  let cur = parentLine; let guard = 0;
  while (cur && guard++ < 10) {
    if (!isResumeLine(cur.json, sessionId) || cur.index >= childLine.index) return false;
    if (cur.json.type === 'system') return !cur.json.parentUuid;
    cur = byUuid.get(cur.json.parentUuid);
  }
  return false;
}

/**
 * PURE: verify that `quote` is the owner's own words in the line `messageUuid` of the transcript.
 *   lines        parseTranscript output
 *   scope        { items: [ids], policy?: { id, version } } the explicit referents
 *   now, maxAgeHours
 * -> { ok, problems, evidence? } evidence = the owner_chat record (instruction verbatim, hashes, context).
 */
function verifyLine(lines, { sessionId, messageUuid, quote, scope = {}, now = new Date(), maxAgeHours = 24 } = {}) {
  const problems = [];
  const at = lines.findIndex((l) => l.json && l.json.uuid === messageUuid);
  if (at < 0) return { ok: false, problems: ['the message is not in the transcript'] };
  const line = lines[at]; const j = line.json;
  if (sessionId && j.sessionId !== sessionId) problems.push('the message belongs to another session');
  const h = humanText(j);
  if (h.error) return { ok: false, problems: [h.error] };
  const q = String(quote || '');
  if (q.trim().length < 2) problems.push('the quote is required');
  else if (!h.text.includes(q)) problems.push('the quote does not appear verbatim in the owner\'s message');
  // Age.
  const ts = Date.parse(j.timestamp);
  if (!Number.isFinite(ts)) problems.push('the message timestamp is unreadable');
  else {
    const age = (now.getTime() - ts) / 3600e3;
    if (age > maxAgeHours) problems.push(`the message is ${age.toFixed(1)} hours old; the limit is ${maxAgeHours}`);
    if (age < -0.1) problems.push('the message is dated in the future');
  }
  // The uuid chain: intact back to the root, timestamps never going backwards.
  const byUuid = new Map(lines.filter((l) => l.json && l.json.uuid).map((l) => [l.json.uuid, l]));
  let cur = j; let curLine = line; let guard = 0; let prevTs = ts;
  while (cur && cur.parentUuid && guard++ < 100000) {
    const p = byUuid.get(cur.parentUuid);
    if (!p) { problems.push('the message chain is broken (a parent line is missing)'); break; }
    const pts = Date.parse(p.json.timestamp);
    // Owner-approved (Ed 2026-11-28): the harness stamps a line delivered mid-turn (a queued message, a task
    // notice) when it arrives, so a parent can read up to a few minutes later than its child. Beyond the
    // window it is still refused, unless the child is a verified queued delivery (Ed 2026-11-29, below).
    // The chain itself (every parent present) and the line hashes are unchanged.
    // Ed 2026-12-01: or a genuine compaction summary under its harness resume lines (compactionResume, above).
    if (Number.isFinite(pts) && Number.isFinite(prevTs) && pts > prevTs + CHAIN_SKEW_MS && !queuedDelivery(lines, curLine, p)
      && !compactionResume(byUuid, curLine, p, j.sessionId)) { problems.push('the message chain goes back in time'); break; }
    if (p.index >= line.index) { problems.push('the message chain is out of order'); break; }
    prevTs = pts; cur = p.json; curLine = p;
  }
  // Assistant content: a long quote the assistant wrote earlier in the session is not the owner's words.
  // A compaction summary is AI-written too (Ed 2026-12-01), so its text counts the same way.
  const earlierAssistant = lines.slice(0, at).filter((l) => l.json && (l.json.type === 'assistant' || (l.json.type === 'user' && l.json.isCompactSummary)))
    .map((l) => (l.json.type === 'user' && typeof (l.json.message || {}).content === 'string' ? l.json.message.content : textOfAssistant(l.json)));
  if (q.trim().length >= 20 && earlierAssistant.some((t) => t.includes(q))) problems.push('the quoted words were written by the assistant earlier in the session');
  // The question this turn answers (context only, never authority): the nearest assistant ancestor's text.
  let question = null; cur = j; guard = 0;
  while (cur && cur.parentUuid && guard++ < 200) { const p = byUuid.get(cur.parentUuid); if (!p) break; if (p.json.type === 'assistant') { const t = textOfAssistant(p.json); if (t.trim()) { question = t; break; } } cur = p.json; }
  // Scope: explicit items or a policy version; a bare "approved" needs its referents in the question it answers.
  const items = (scope.items || []).map(String).filter(Boolean);
  const policyRef = scope.policy && scope.policy.id ? `${scope.policy.id}` : null;
  if (!items.length && !policyRef) problems.push('the authorization must name explicit items or a policy version');
  const refs = [...items, ...(policyRef ? [policyRef] : [])];
  const named = (t) => refs.every((r) => t.includes(r) || t.includes(r.slice(0, 8)));
  if (refs.length && !named(h.text) && !(question && named(question))) problems.push('the items are not identifiable from the owner\'s words or the question his message answers');
  if (BARE_APPROVAL.test(h.text) && !(question && refs.length && named(question))) problems.push('a bare approval with no clear referent is refused');
  if (problems.length) return { ok: false, problems };
  const prev = at > 0 ? lines[at - 1].raw : '';
  return { ok: true, problems: [], evidence: {
    channel: 'owner_chat', source: 'claude_code', session_id: j.sessionId, message_uuid: j.uuid, parent_uuid: j.parentUuid || null, message_timestamp: new Date(ts).toISOString(),
    instruction_text: h.text, quote: q, line_sha256: sha(line.raw), prev_line_sha256: sha(prev), line_index: line.index,
    preceding_question: question ? question.slice(0, 4000) : null, preceding_question_is_context_only: true, scope: { items, policy: scope.policy || null } } };
}

/** The approver text for a module executor, true to the channel (the owner is named only for his own authorization). */
function ownerAuthLabel(authorization, executedBy) {
  const a = authorization || {}; const e = a.evidence || {};
  if (e.channel === 'owner_chat') return `${a.authorized_by_email} (owner, authorized in chat ${e.message_timestamp}, message ${e.message_uuid}, owner authorization ${a.id}; executed by ${executedBy})`;
  return `${a.authorized_by_email} (owner, authorized by email reply, owner authorization ${a.id}; executed by ${executedBy})`;
}

module.exports = { parseTranscript, humanText, verifyLine, queuedDelivery, compactionResume, COMPACT_PREAMBLE, ownerAuthLabel, sha, BARE_APPROVAL, CHAIN_SKEW_MS };
