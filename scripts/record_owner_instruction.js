#!/usr/bin/env node
// ============================================================================
// scripts/record_owner_instruction.js  (Ed 2026-12-03)
// ----------------------------------------------------------------------------
// Ed: "Establish a standard way for my instructions through Claude Code to become tracked assignments for any AI
// teammate. Preserve the original instruction and its source. Do not fabricate approvals in my name or bypass
// existing authorization requirements."
//
// Verifies Ed's message in his Claude Code transcript (lib/authorization/owner_chat.verifyLine: his genuine line,
// the quote verbatim, its age, the chain; --names must be words that appear in his message or the question it
// answers, so the assignment is identifiable from what he said), then records the assignment through
// lib/team/owner_instructions.record (an objective for the teammate, Amanda accountable; a second instruction on the
// same assignment attaches to it). Writes no approval: there is no approver option, and none is recorded.
//
//   node --env-file=.env scripts/record_owner_instruction.js \
//     --session <session-id> --message <uuid> --quote "<Ed's exact words>" --names "<words of his naming the work>" \
//     --persona kat --action <work_request|policy_fee_correction|charge_correction|portfolio_interest_review> \
//     --target <what the work is about: an id or a short key> --title "..." --request "..." \
//     [--community <uuid>] [--domain accounting] [--priority normal] [--next-action "..."] [--due YYYY-MM-DD]
//     [--depends-on <objective id,...>] [--related <objective id>] [--constraints <json array>] [--params <json>]
//     [--transcript <path>] [--max-age-hours 24] [--apply]
//   default: verify only and print what would be recorded. --apply records it.
// ============================================================================
const os = require('os');
const path = require('path');
const fs = require('fs');
const OC = require('../lib/authorization/owner_chat');
const { loadLines } = require('./record_owner_chat_authorization');

function args(argv) {
  const out = {}; for (let i = 2; i < argv.length; i++) { const a = argv[i]; if (!a.startsWith('--')) continue; const k = a.slice(2); const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true; out[k] = v; }
  return out;
}
const val = (x) => (x && x !== true ? String(x) : null);
const json = (x, d) => (val(x) ? JSON.parse(String(x)) : d);

function findTranscript(sessionId) {
  const root = path.join(os.homedir(), '.claude', 'projects');
  for (const d of fs.readdirSync(root)) { const f = path.join(root, d, `${sessionId}.jsonl`); if (fs.existsSync(f)) return f; }
  return null;
}

/** Verify Ed's line and build the record spec. PURE apart from reading the transcript. */
async function verify(a, { now = new Date() } = {}) {
  for (const k of ['session', 'message', 'quote', 'names', 'persona', 'action', 'target']) if (!val(a[k])) throw new Error(`--${k} is required`);
  for (const k of Object.keys(a)) if (/approv|authori[sz]ed/i.test(k)) throw new Error(`--${k}: an instruction is not an approval; this recorder writes no approver`);
  const file = val(a.transcript) || findTranscript(a.session);
  if (!file) throw new Error(`no transcript for session ${a.session} under ~/.claude/projects`);
  const { lines, found } = await loadLines(file, a.message, a.quote);
  if (!found) return { ok: false, problems: ['the message is not in the transcript'] };
  const names = String(a.names).split('|').map((s) => s.trim()).filter(Boolean);
  const v = OC.verifyLine(lines, { sessionId: a.session, messageUuid: a.message, quote: a.quote, scope: { items: names }, now, maxAgeHours: Number(a['max-age-hours'] || 24) });
  if (!v.ok) return { ok: false, problems: v.problems };
  const spec = { persona: a.persona, action: a.action, target_id: a.target, title: val(a.title), request: val(a.request), evidence: v.evidence,
    community_id: val(a.community), domain: val(a.domain), priority: val(a.priority) || 'normal', next_action: val(a['next-action']), next_action_due: val(a.due),
    depends_on: val(a['depends-on']) ? String(a['depends-on']).split(',').map((s) => s.trim()).filter(Boolean) : [],
    related_objective_id: val(a.related), constraints: json(a.constraints, []), params: json(a.params, null) };
  return { ok: true, spec };
}

async function main() {
  const a = args(process.argv);
  const v = await verify(a);
  if (!v.ok) { console.error('REFUSED:\n- ' + v.problems.join('\n- ')); process.exit(2); }
  const ev = v.spec.evidence;
  console.log(JSON.stringify({ verified: true, persona: v.spec.persona, action: v.spec.action, target: v.spec.target_id, source: { session_id: ev.session_id, message_uuid: ev.message_uuid, message_timestamp: ev.message_timestamp, line_sha256: ev.line_sha256 }, quote: ev.quote }, null, 2));
  if (!a.apply) { console.log('\nVerify only. Add --apply to record it.'); return; }
  const { createClient } = require('@supabase/supabase-js');
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const r = await require('../lib/team/owner_instructions').record(supabase, v.spec);
  console.log(JSON.stringify(r));
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
module.exports = { verify, args };
